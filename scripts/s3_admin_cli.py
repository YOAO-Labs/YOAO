"""Unified S3 admin IAM CLI helper supporting RustFS ``rc`` (preferred) and ``mc``."""

from __future__ import annotations

import json
import os
from pathlib import Path
import secrets
import shutil
import subprocess
import urllib.parse


def generate_secret() -> str:
    """Return a high-entropy S3 secret key that cannot start with '-' for CLI positional args."""
    return secrets.token_hex(24)


def find_cli(path_env: str | None = None) -> tuple[str, str] | None:
    search = os.environ.get("PATH", "") if path_env is None else path_env
    for kind in ("rc", "mc"):
        found = shutil.which(kind, path=search)
        if found:
            return kind, found
    return None


def make_env(
    *,
    config_dir: Path,
    alias: str,
    endpoint: str,
    access_key: str,
    secret_key: str,
    path_env: str | None = None,
) -> dict[str, str]:
    search = os.environ.get("PATH", "") if path_env is None else path_env
    cli = find_cli(search)
    kind = cli[0] if cli else "mc"
    config_dir.mkdir(parents=True, exist_ok=True, mode=0o700)
    parsed = urllib.parse.urlsplit(endpoint)
    scheme = parsed.scheme or "http"
    netloc = parsed.netloc or parsed.path
    if kind == "rc":
        env = {
            "PATH": search,
            "HOME": str(config_dir),
            "XDG_CONFIG_HOME": str(config_dir),
            "S3_ADMIN_CLI_KIND": "rc",
            "S3_ADMIN_CLI_ALIAS": alias,
        }
        subprocess.run(
            [
                cli[1],
                "alias",
                "set",
                alias,
                f"{scheme}://{netloc}",
                access_key,
                secret_key,
            ],
            env=env,
            capture_output=True,
            timeout=30,
            check=True,
        )
        return env
    return {
        "PATH": search,
        "MC_CONFIG_DIR": str(config_dir),
        f"MC_HOST_{alias}": (
            f"{scheme}://"
            + urllib.parse.quote(access_key, safe="")
            + ":"
            + urllib.parse.quote(secret_key, safe="")
            + "@"
            + netloc
        ),
        "S3_ADMIN_CLI_KIND": "mc",
        "S3_ADMIN_CLI_ALIAS": alias,
    }


def cli_kind(env: dict[str, str]) -> str:
    explicit = env.get("S3_ADMIN_CLI_KIND")
    if explicit in {"rc", "mc"}:
        return explicit
    found = find_cli(env.get("PATH"))
    return found[0] if found else "mc"


def cli_binary(env: dict[str, str]) -> str:
    kind = cli_kind(env)
    return kind


def user_add_args(
    env: dict[str, str], alias: str, access_key: str, secret_key: str
) -> tuple[list[str], bytes | None]:
    if cli_kind(env) == "rc":
        return ["rc", "admin", "user", "add", alias, access_key, secret_key], None
    return (
        ["mc", "admin", "user", "add", alias],
        f"{access_key}\n{secret_key}\n".encode(),
    )


def policy_create_args(
    env: dict[str, str], alias: str, name: str, policy_file: Path | str
) -> list[str]:
    return [cli_binary(env), "admin", "policy", "create", alias, name, str(policy_file)]


def policy_attach_args(
    env: dict[str, str], alias: str, name: str, user: str
) -> list[str]:
    return [cli_binary(env), "admin", "policy", "attach", alias, name, "--user", user]


def user_disable_args(env: dict[str, str], alias: str, access_key: str) -> list[str]:
    return [cli_binary(env), "admin", "user", "disable", alias, access_key]


def remove_args(env: dict[str, str], kind: str, alias: str, name: str) -> list[str]:
    if cli_kind(env) == "rc":
        return ["rc", "--json", "admin", kind, "rm", alias, name]
    return ["mc", "--json", "admin", kind, "remove", alias, name]


def unwrap_policy_document(payload: dict) -> dict | None:
    if not isinstance(payload, dict):
        return None
    if "Version" in payload and "Statement" in payload:
        return payload
    if isinstance(payload.get("policyInfo"), dict):
        inner = payload["policyInfo"].get("Policy")
        if isinstance(inner, dict):
            if "Statement" in inner:
                return inner
            if isinstance(inner.get("policy"), dict):
                return inner["policy"]
    if isinstance(payload.get("policy"), dict):
        inner = payload["policy"]
        if "Statement" in inner:
            return inner
        if isinstance(inner.get("policy"), dict):
            return inner["policy"]
    return None


def normalize_user_info(payload: dict) -> dict | None:
    if not isinstance(payload, dict):
        return None
    access_key = payload.get("accessKey")
    status = payload.get("userStatus") or payload.get("status")
    if not isinstance(access_key, str) or not isinstance(status, str):
        return None
    policies = payload.get("policies")
    if isinstance(policies, list):
        policy_name = ",".join(str(p) for p in policies)
    else:
        policy_name = payload.get("policyName") or ""
    return {
        "status": "success",
        "accessKey": access_key,
        "userStatus": status,
        "policyName": policy_name,
        "memberOf": payload.get("memberOf") or [],
    }


def is_not_found_result(
    env: dict[str, str],
    kind: str,
    returncode: int,
    stdout: bytes | str,
    stderr: bytes | str,
) -> bool:
    if cli_kind(env) == "rc":
        if returncode != 5:
            return False
        raw = stderr if isinstance(stderr, str) else stderr.decode(errors="replace")
        try:
            doc = json.loads(raw)
        except ValueError:
            return False
        details = doc.get("details") if isinstance(doc, dict) else None
        return isinstance(details, dict) and details.get("type") == "not_found"
    if returncode != 1:
        return False
    raw = stdout if isinstance(stdout, str) else stdout.decode(errors="replace")
    try:
        doc = json.loads(raw)
    except ValueError:
        return False
    if not isinstance(doc, dict) or doc.get("status") != "error":
        return False
    error = doc.get("error")
    cause = error.get("cause") if isinstance(error, dict) else None
    detail = cause.get("error") if isinstance(cause, dict) else None
    code = detail.get("Code") if isinstance(detail, dict) else None
    expected_codes = (
        {"XMinioAdminNoSuchUser", "NoSuchResource"}
        if kind == "user"
        else {"XMinioAdminNoSuchPolicy", "NoSuchResource"}
    )
    return code in expected_codes


def admin_info_denied(env: dict[str, str], alias: str) -> bool:
    if cli_kind(env) == "rc":
        result = subprocess.run(
            ["rc", "--json", "admin", "info", "server", alias],
            env=env,
            capture_output=True,
            timeout=30,
        )
        if result.returncode == 0:
            return False
        text = (result.stderr + result.stdout).decode(errors="replace").lower()
        return "accessdenied" in text.replace(" ", "")
    result = subprocess.run(
        ["mc", "--json", "admin", "info", alias],
        env=env,
        capture_output=True,
        timeout=30,
    )
    try:
        denial = json.loads(result.stdout)
    except (ValueError, UnicodeError):
        return False
    return (
        isinstance(denial, dict)
        and denial.get("status") == "error"
        and isinstance(denial.get("error"), str)
        and denial["error"].lower().replace(" ", "").rstrip(".") == "accessdenied"
    )
