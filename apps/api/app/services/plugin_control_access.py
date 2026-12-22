"""Scoped internal API capabilities derived from YOAO_MASTER_KEY via HKDF-SHA256."""

from __future__ import annotations

import os
from pathlib import Path
import secrets
from typing import Any, Literal

from fastapi import Header, HTTPException
import httpx
from yoao_inference_contract.master_key import (
    DERIVED_CREDENTIAL_FILE_ENV_VAR,
    MasterKeyError,
    read_derived_credential_file,
    write_derived_credential_file,
)

from app.config import settings
from app.core.master_key import internal_capability_token

Scope = Literal["schedule", "channel", "deployer_runner"]

_DERIVED_SCOPE_FILENAMES: dict[Scope, str] = {
    "schedule": "schedule.cap",
    "channel": "channel.cap",
    "deployer_runner": "deployer-runner.cap",
}


def derived_capability_file(scope: Scope) -> Path:
    return (
        Path(settings.yoao_data_dir)
        / "derived-capabilities"
        / _DERIVED_SCOPE_FILENAMES[scope]
    )


def initialize_control_capabilities() -> None:
    """Materialize per-scope derived capability files (0600) from the root master key."""
    for scope in ("schedule", "channel", "deployer_runner"):
        token = internal_capability_token(scope)
        write_derived_credential_file(derived_capability_file(scope), token)


def _expected_token(scope: Scope) -> str:
    try:
        return internal_capability_token(scope)
    except MasterKeyError as exc:
        raise RuntimeError(f"Plugin {scope} capability unavailable") from exc


def _caller_token(scope: Scope) -> str:
    explicit_file = os.environ.get(DERIVED_CREDENTIAL_FILE_ENV_VAR, "").strip()
    if explicit_file:
        try:
            return read_derived_credential_file(explicit_file)
        except MasterKeyError as exc:
            raise RuntimeError(f"Plugin {scope} capability unavailable") from exc
    local_file = derived_capability_file(scope)
    if local_file.exists():
        try:
            return read_derived_credential_file(local_file)
        except MasterKeyError as exc:
            raise RuntimeError(f"Plugin {scope} capability unavailable") from exc
    return _expected_token(scope)


def _require(scope: Scope, authorization: str | None) -> None:
    try:
        expected = f"Bearer {_expected_token(scope)}"
    except RuntimeError as exc:
        raise HTTPException(503, "Plugin control capability unavailable") from exc
    if (
        not authorization
        or not authorization.isascii()
        or not secrets.compare_digest(authorization, expected)
    ):
        raise HTTPException(403, "Invalid plugin control capability")


def require_schedule_capability(authorization: str | None = Header(None)) -> None:
    _require("schedule", authorization)


def require_channel_capability(authorization: str | None = Header(None)) -> None:
    _require("channel", authorization)


def require_deployer_runner_capability(
    authorization: str | None = Header(None),
) -> None:
    _require("deployer_runner", authorization)


def control_request(
    scope: Literal["schedule", "channel"],
    path: str,
    payload: dict[str, Any] | None = None,
) -> dict[str, Any]:
    base = httpx.URL(os.environ.get("PLUGIN_CONTROL_API_URL", "").strip())
    if (
        base.scheme not in {"http", "https"}
        or not base.host
        or base.userinfo
        or base.raw_path != b"/"
        or base.fragment
        or not path.startswith("/api/v1/")
    ):
        raise RuntimeError("Invalid plugin control API address")
    response = httpx.post(
        base.copy_with(path=path),
        headers={"Authorization": f"Bearer {_caller_token(scope)}"},
        json=payload,
        timeout=httpx.Timeout(5, read=225 if scope == "schedule" else 30),
        trust_env=False,
        follow_redirects=False,
    )
    response.raise_for_status()
    result = response.json()
    if not isinstance(result, dict):
        raise ValueError("Expected a plugin control API object")
    return result
