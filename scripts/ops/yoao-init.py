#!/usr/bin/env python3
from __future__ import annotations

import argparse
from collections.abc import Mapping
from dataclasses import asdict
import hashlib
import json
from pathlib import Path
import secrets
import sys

SCRIPT_DIR = Path(__file__).resolve().parent
if str(SCRIPT_DIR) not in sys.path:
    sys.path.insert(0, str(SCRIPT_DIR))

_SDK_SRC = Path(__file__).resolve().parents[2] / "packages" / "python-sdk" / "src"
if _SDK_SRC.is_dir() and str(_SDK_SRC) not in sys.path:
    sys.path.insert(0, str(_SDK_SRC))

from yoao_credentials import (  # noqa: E402
    ALL_CAPABILITIES,
    CredentialInitError,
    backup_credentials,
    check_credentials,
    grants_plan,
    initialize_credentials,
    parse_env_file,
    resolve_offline_master_key,
    restore_credentials,
    rotate_credential,
    write_env_file_atomic,
)
from yoao.contracts.inference.master_key import (  # noqa: E402
    MasterKeyError,
    MasterKeyMismatchError,
    compute_master_key_fingerprint,
    derive_fernet_key,
    write_derived_credential_file,
)
from yoao_runtime_config import (  # noqa: E402
    RuntimeConfigError,
    bootstrap_runner_imports,
    load_optional_runtime_config,
)


def _parse_capabilities(raw: str) -> tuple[str, ...]:
    return tuple(item.strip() for item in raw.split(",") if item.strip())


def build_parser() -> argparse.ArgumentParser:
    parser = argparse.ArgumentParser(
        prog="yoao-init",
        description="Unified credential initialization, inspection, backup/restore, and rotation for YOAO Compose and bare-metal deployments.",
    )
    parser.add_argument("--config", type=Path, default=None, dest="top_config")
    sub = parser.add_subparsers(dest="command", required=True)

    def add_paths(p: argparse.ArgumentParser) -> None:
        p.add_argument("--config", type=Path)
        p.add_argument("--env-file", type=Path)
        p.add_argument("--secrets-dir", type=Path)
        p.add_argument("--mode", choices=("compose", "bare-metal"))
        p.add_argument("--json", action="store_true", dest="as_json")

    def add_common(p: argparse.ArgumentParser) -> None:
        add_paths(p)
        p.add_argument("--program-dir", type=Path, default=None)
        p.add_argument(
            "--capabilities",
            default="core,format,notifications,connectors",
            help=f"Comma-separated capabilities ({','.join(ALL_CAPABILITIES)} or all)",
        )

    init_p = sub.add_parser("init", help="Initialize missing credentials idempotently")
    add_common(init_p)
    init_p.add_argument("--profile", choices=("default", "strict"), default="default")
    init_p.add_argument("--existing-data", action="store_true")
    init_p.add_argument("--dry-run", action="store_true")
    init_p.add_argument(
        "--runner-user",
        default=None,
        help="Authorized non-root host user for yoao-plugin-deployer.service",
    )
    init_p.add_argument(
        "--enable-runner-service",
        action="store_true",
        help="Verify preflight and install/enable user systemd service for host plugin deployer runner",
    )
    init_p.add_argument(
        "--allow-no-docker",
        action="store_true",
        help="Configure host plugin deployer for uv_venv-only operation when Docker is unavailable",
    )
    init_p.add_argument(
        "--node-credential-file",
        type=Path,
        help="Install a private JSON identity issued by the deployment node pairing API",
    )

    check_p = sub.add_parser(
        "check", help="Read-only credential, permission, and consumer verification"
    )
    add_common(check_p)
    check_p.add_argument("--existing-data", action="store_true")

    rotate_p = sub.add_parser(
        "rotate", help="Rotate a single-purpose credential safely"
    )
    add_paths(rotate_p)
    rotate_p.add_argument("--key", required=True, dest="spec_id")
    rotate_p.add_argument(
        "--phase", choices=("stage", "activate", "finalize"), default="stage"
    )

    for command, description in (
        (
            "backup",
            "Snapshot credentials and bind an offline database and artifact export",
        ),
        ("restore", "Verify the complete snapshot before restoring credentials"),
    ):
        snapshot = sub.add_parser(command, help=description)
        add_paths(snapshot)
        snapshot.add_argument("--backup-dir", type=Path, required=True)
        if command == "restore":
            snapshot.add_argument("--runner-user")
        snapshot.add_argument(
            "--database-dump",
            type=Path,
            required=True,
            help="Plain pg_dump using COPY, not --inserts",
        )
        snapshot.add_argument(
            "--artifacts-archive",
            type=Path,
            required=True,
            help="Artifact archive paired with the dump",
        )

    grants_p = sub.add_parser(
        "grants-plan", help="List restricted PostgreSQL accounts and grant SQL files"
    )
    grants_p.add_argument("--capabilities", default="all")
    grants_p.add_argument("--json", action="store_true", dest="as_json")

    cutover_p = sub.add_parser(
        "w2-cutover",
        help="Offline W2 master key cutover for inference and notification credentials",
    )
    add_paths(cutover_p)
    cutover_p.add_argument("--dsn", required=True)
    cutover_p.add_argument("--master-key", default=None)
    cutover_p.add_argument("--master-key-file", type=Path, default=None)
    cutover_p.add_argument("--legacy-inference-key", default=None)
    cutover_p.add_argument("--legacy-inference-key-file", type=Path, default=None)
    cutover_p.add_argument("--legacy-notification-key", default=None)
    cutover_p.add_argument("--legacy-notification-key-file", type=Path, default=None)

    return parser


_ENC_V1_PREFIX = "enc:v1:"
_RETIRED_PREFIX = "retired-sha256:"
_FINGERPRINT_SETTING_KEY = "master_key_fingerprint"


def _build_fernet(raw_key: str, *, label: str):
    from cryptography.fernet import Fernet, MultiFernet

    parts = [item.strip() for item in raw_key.split(",") if item.strip()]
    if not parts:
        raise CredentialInitError(f"{label} must not be empty")
    try:
        return MultiFernet([Fernet(part.encode("ascii")) for part in parts])
    except Exception as exc:
        raise CredentialInitError(f"{label} is not a valid Fernet key") from exc


def _resolve_optional_legacy_key(
    *,
    inline_value: str | None,
    file_path: Path | None,
    label: str,
) -> str | None:
    inline = (inline_value or "").strip()
    if inline and file_path is not None:
        raise CredentialInitError(
            f"Provide at most one of --{label} and --{label}-file"
        )
    if file_path is not None:
        try:
            content = file_path.read_text(encoding="utf-8").strip()
        except OSError as exc:
            raise CredentialInitError(
                f"Cannot read --{label}-file: {file_path}"
            ) from exc
        if not content:
            raise CredentialInitError(f"--{label}-file is empty: {file_path}")
        return content
    return inline or None


def _validate_plugin_token_plaintext(token: str) -> str:
    if (
        type(token) is not str
        or not token
        or len(token) > 4096
        or token != token.strip()
        or any(ord(ch) < 0x21 or ord(ch) > 0x7E for ch in token)
    ):
        raise ValueError("invalid inference plugin auth_token plaintext")
    if token.startswith(_ENC_V1_PREFIX) or token.startswith(_RETIRED_PREFIX):
        raise ValueError("unexpected prefix in inference plugin auth_token plaintext")
    return token


def _decrypt_inference_token(ciphertext: str, fernet) -> str:
    from cryptography.fernet import InvalidToken

    if not ciphertext.startswith(_ENC_V1_PREFIX):
        raise ValueError("missing enc:v1 prefix")
    body = ciphertext[len(_ENC_V1_PREFIX) :]
    if not body:
        raise ValueError("empty ciphertext")
    try:
        plaintext = fernet.decrypt(body.encode("ascii")).decode("ascii")
    except (InvalidToken, UnicodeError, ValueError) as exc:
        raise ValueError("decryption failed") from exc
    return _validate_plugin_token_plaintext(plaintext)


def _encrypt_inference_token(plaintext: str, fernet) -> str:
    validated = _validate_plugin_token_plaintext(plaintext)
    token = fernet.encrypt(validated.encode("ascii")).decode("ascii")
    return f"{_ENC_V1_PREFIX}{token}"


def _decrypt_secret_map(ciphertext: str, fernet) -> dict[str, str]:
    from cryptography.fernet import InvalidToken

    try:
        raw = fernet.decrypt(ciphertext.encode("ascii"))
        parsed = json.loads(raw.decode("utf-8"))
    except (InvalidToken, UnicodeError, ValueError) as exc:
        raise ValueError("decryption failed") from exc
    if not isinstance(parsed, dict) or not all(
        isinstance(k, str) and isinstance(v, str) for k, v in parsed.items()
    ):
        raise ValueError("malformed secret map")
    return parsed


def _encrypt_secret_map(secrets_map: Mapping[str, str], fernet) -> str:
    payload = json.dumps(
        {str(k): str(v) for k, v in secrets_map.items()},
        separators=(",", ":"),
        ensure_ascii=False,
    ).encode("utf-8")
    if len(payload) > 4096:
        raise ValueError("secret payload exceeds size limit")
    return fernet.encrypt(payload).decode("ascii")


def _parse_json_value(raw: object) -> object:
    if isinstance(raw, str):
        try:
            return json.loads(raw)
        except ValueError:
            return raw
    return raw


def _parse_json_object(raw: object) -> dict[str, object]:
    if raw is None:
        return {}
    parsed = _parse_json_value(raw)
    if not isinstance(parsed, Mapping):
        raise CredentialInitError("Invalid registry extra_params; refusing cutover")
    return dict(parsed)


def _installation_extra(raw: object, *, digest: str | None) -> dict[str, object]:
    from yoao.contracts.inference.plugin import PluginInstallation

    extra = _parse_json_object(raw)
    extra.pop("needs_reauth", None)
    if "plugin" not in extra:
        return extra
    plugin = extra["plugin"]
    if not isinstance(plugin, dict):
        raise CredentialInitError("Invalid plugin installation; refusing cutover")
    installation = dict(plugin)
    installation.pop("needs_reauth", None)
    installation.pop("auth_token_sha256", None)
    if digest is None:
        installation["status"] = "needs_reauth"
        installation["desired_state"] = "stopped"
        extra.pop("plugin_auth_token_sha256", None)
    else:
        extra["plugin_auth_token_sha256"] = digest
    try:
        PluginInstallation.model_validate(installation)
    except ValueError:
        raise CredentialInitError(
            "Invalid plugin installation; refusing cutover"
        ) from None
    extra["plugin"] = installation
    return extra


def run_w2_cutover_on_connection(
    conn,
    *,
    master_key_bytes: bytes,
    legacy_inference_key: str | None = None,
    legacy_notification_key: str | None = None,
) -> dict[str, object]:
    from sqlalchemy import text

    new_inf_fernet = _build_fernet(
        derive_fernet_key(master_key_bytes, "inference_credentials"),
        label="derived inference key",
    )
    new_notif_fernet = _build_fernet(
        derive_fernet_key(master_key_bytes, "notification_credentials"),
        label="derived notification key",
    )
    legacy_inf_fernet = (
        _build_fernet(legacy_inference_key, label="legacy-inference-key")
        if legacy_inference_key
        else None
    )
    legacy_notif_fernet = (
        _build_fernet(legacy_notification_key, label="legacy-notification-key")
        if legacy_notification_key
        else None
    )

    new_fp = compute_master_key_fingerprint(master_key_bytes)
    is_pg = conn.dialect.name == "postgresql"

    stored = conn.execute(
        text("SELECT value_json FROM public.system_settings WHERE key = :key"),
        {"key": _FINGERPRINT_SETTING_KEY},
    ).one_or_none()
    if stored is not None and _parse_json_value(stored[0]) != new_fp:
        raise MasterKeyMismatchError(
            "Configured YOAO_MASTER_KEY does not match stored master_key_fingerprint; refusing cutover."
        )

    inf_summary: dict[str, object] = {
        "migrated": 0,
        "verified_readback": 0,
        "already_migrated": 0,
        "skipped_no_secret": 0,
        "skipped_retired": 0,
        "marked_needs_reauth": 0,
        "marked_needs_reauth_ids": [],
    }
    inf_rows = conn.execute(
        text(
            "SELECT id, auth_method, auth_token, extra_params "
            "FROM public.ml_backend_registry ORDER BY id"
        )
    ).all()
    extra_expr = "CAST(:extra_params AS jsonb)" if is_pg else ":extra_params"
    for row_id, auth_method, auth_token, raw_extra in inf_rows:
        if not auth_token or auth_method == "none":
            extra = _parse_json_object(raw_extra)
            plugin = extra.get("plugin")
            if isinstance(plugin, dict) and (
                plugin.get("needs_reauth") or extra.get("needs_reauth")
            ):
                repaired = _installation_extra(extra, digest=None)
                conn.execute(
                    text(
                        f"UPDATE public.ml_backend_registry SET extra_params = {extra_expr}, "
                        "state = 'disconnected', error_message = 'w2_cutover_needs_reauth', "
                        "updated_at = CURRENT_TIMESTAMP WHERE id = :id"
                    ),
                    {"id": row_id, "extra_params": json.dumps(repaired)},
                )
            inf_summary["skipped_no_secret"] += 1
            continue
        if isinstance(auth_token, str) and auth_token.startswith(_RETIRED_PREFIX):
            inf_summary["skipped_retired"] += 1
            continue

        plaintext: str | None = None
        if isinstance(auth_token, str) and auth_token.startswith(_ENC_V1_PREFIX):
            try:
                _decrypt_inference_token(auth_token, new_inf_fernet)
                inf_summary["already_migrated"] += 1
                continue
            except ValueError:
                pass
            if legacy_inf_fernet is not None:
                try:
                    plaintext = _decrypt_inference_token(auth_token, legacy_inf_fernet)
                except ValueError:
                    plaintext = None
        elif isinstance(auth_token, str):
            try:
                plaintext = _validate_plugin_token_plaintext(auth_token)
            except ValueError:
                plaintext = None

        if plaintext is not None:
            new_ct = _encrypt_inference_token(plaintext, new_inf_fernet)
            digest = hashlib.sha256(plaintext.encode("ascii")).hexdigest()
            extra = _installation_extra(raw_extra, digest=digest)
            conn.execute(
                text(
                    f"UPDATE public.ml_backend_registry "
                    f"SET auth_token = :new_ct, extra_params = {extra_expr}, updated_at = CURRENT_TIMESTAMP "
                    f"WHERE id = :id"
                ),
                {
                    "id": row_id,
                    "new_ct": new_ct,
                    "extra_params": json.dumps(extra),
                },
            )
            readback = conn.execute(
                text(
                    "SELECT auth_token FROM public.ml_backend_registry WHERE id = :id"
                ),
                {"id": row_id},
            ).scalar_one_or_none()
            if not isinstance(readback, str):
                raise RuntimeError(
                    f"Read-back verification failed for ml_backend_registry row {row_id}"
                )
            readback_plain = _decrypt_inference_token(readback, new_inf_fernet)
            if not secrets.compare_digest(readback_plain, plaintext):
                raise RuntimeError(
                    f"Read-back mismatch for ml_backend_registry row {row_id}"
                )
            inf_summary["migrated"] += 1
            inf_summary["verified_readback"] += 1
        else:
            extra = _installation_extra(raw_extra, digest=None)
            conn.execute(
                text(
                    f"UPDATE public.ml_backend_registry "
                    f"SET state = 'disconnected', "
                    f"    error_message = 'w2_cutover_needs_reauth', "
                    f"    auth_token = NULL, "
                    f"    extra_params = {extra_expr}, "
                    f"    updated_at = CURRENT_TIMESTAMP "
                    f"WHERE id = :id"
                ),
                {"id": row_id, "extra_params": json.dumps(extra)},
            )
            inf_summary["marked_needs_reauth"] += 1
            inf_summary["marked_needs_reauth_ids"].append(str(row_id))

    chan_summary: dict[str, object] = {
        "migrated": 0,
        "verified_readback": 0,
        "already_migrated": 0,
        "skipped_no_secret": 0,
        "marked_needs_reauth": 0,
        "marked_needs_reauth_ids": [],
    }
    chan_rows = conn.execute(
        text(
            "SELECT id, channel_id, config_ciphertext "
            "FROM yoao_notifications_v1.notification_channels ORDER BY id"
        )
    ).all()
    for row_id, channel_id, config_ct in chan_rows:
        if not config_ct:
            chan_summary["skipped_no_secret"] += 1
            continue
        if isinstance(config_ct, str):
            try:
                _decrypt_secret_map(config_ct, new_notif_fernet)
                chan_summary["already_migrated"] += 1
                continue
            except ValueError:
                pass
        decrypted_cfg: dict[str, str] | None = None
        if legacy_notif_fernet is not None and isinstance(config_ct, str):
            try:
                decrypted_cfg = _decrypt_secret_map(config_ct, legacy_notif_fernet)
            except ValueError:
                decrypted_cfg = None
        if decrypted_cfg is not None:
            new_ct = _encrypt_secret_map(decrypted_cfg, new_notif_fernet)
            conn.execute(
                text(
                    "UPDATE yoao_notifications_v1.notification_channels "
                    "SET config_ciphertext = :new_ct, updated_at = CURRENT_TIMESTAMP "
                    "WHERE id = :id"
                ),
                {"id": row_id, "new_ct": new_ct},
            )
            readback = conn.execute(
                text(
                    "SELECT config_ciphertext FROM yoao_notifications_v1.notification_channels "
                    "WHERE id = :id"
                ),
                {"id": row_id},
            ).scalar_one_or_none()
            if (
                not isinstance(readback, str)
                or _decrypt_secret_map(readback, new_notif_fernet) != decrypted_cfg
            ):
                raise RuntimeError(
                    f"Read-back verification failed for notification_channels row {channel_id}"
                )
            chan_summary["migrated"] += 1
            chan_summary["verified_readback"] += 1
        else:
            conn.execute(
                text(
                    "UPDATE yoao_notifications_v1.notification_channels "
                    "SET status = 'disabled', "
                    "    needs_reauth = true, "
                    "    config_ciphertext = NULL, "
                    "    disabled_at = COALESCE(disabled_at, CURRENT_TIMESTAMP), "
                    "    updated_at = CURRENT_TIMESTAMP "
                    "WHERE id = :id"
                ),
                {"id": row_id},
            )
            chan_summary["marked_needs_reauth"] += 1
            chan_summary["marked_needs_reauth_ids"].append(str(channel_id))

    binding_summary: dict[str, object] = {
        "migrated": 0,
        "verified_readback": 0,
        "already_migrated": 0,
        "skipped_no_secret": 0,
        "marked_needs_reauth": 0,
        "marked_needs_reauth_ids": [],
    }
    binding_rows = conn.execute(
        text(
            "SELECT id, secret_ciphertext "
            "FROM yoao_notifications_v1.user_notification_channel_bindings ORDER BY id"
        )
    ).all()
    for row_id, secret_ct in binding_rows:
        if not secret_ct:
            binding_summary["skipped_no_secret"] += 1
            continue
        if isinstance(secret_ct, str):
            try:
                _decrypt_secret_map(secret_ct, new_notif_fernet)
                binding_summary["already_migrated"] += 1
                continue
            except ValueError:
                pass
        decrypted_sec: dict[str, str] | None = None
        if legacy_notif_fernet is not None and isinstance(secret_ct, str):
            try:
                decrypted_sec = _decrypt_secret_map(secret_ct, legacy_notif_fernet)
            except ValueError:
                decrypted_sec = None
        if decrypted_sec is not None:
            new_ct = _encrypt_secret_map(decrypted_sec, new_notif_fernet)
            conn.execute(
                text(
                    "UPDATE yoao_notifications_v1.user_notification_channel_bindings "
                    "SET secret_ciphertext = :new_ct, updated_at = CURRENT_TIMESTAMP "
                    "WHERE id = :id"
                ),
                {"id": row_id, "new_ct": new_ct},
            )
            readback = conn.execute(
                text(
                    "SELECT secret_ciphertext FROM yoao_notifications_v1.user_notification_channel_bindings "
                    "WHERE id = :id"
                ),
                {"id": row_id},
            ).scalar_one_or_none()
            if (
                not isinstance(readback, str)
                or _decrypt_secret_map(readback, new_notif_fernet) != decrypted_sec
            ):
                raise RuntimeError(
                    f"Read-back verification failed for user_notification_channel_bindings row {row_id}"
                )
            binding_summary["migrated"] += 1
            binding_summary["verified_readback"] += 1
        else:
            conn.execute(
                text(
                    "UPDATE yoao_notifications_v1.user_notification_channel_bindings "
                    "SET secret_ciphertext = NULL, "
                    "    secret_hint = NULL, "
                    "    verified_at = NULL, "
                    "    updated_at = CURRENT_TIMESTAMP "
                    "WHERE id = :id"
                ),
                {"id": row_id},
            )
            binding_summary["marked_needs_reauth"] += 1
            binding_summary["marked_needs_reauth_ids"].append(str(row_id))

    if is_pg:
        conn.execute(
            text(
                "INSERT INTO public.system_settings (key, value_type, value_json, updated_at) "
                "VALUES (:key, 'str', to_jsonb(CAST(:fp AS text)), CURRENT_TIMESTAMP) "
                "ON CONFLICT (key) DO NOTHING"
            ),
            {"key": _FINGERPRINT_SETTING_KEY, "fp": new_fp},
        )
    else:
        conn.execute(
            text(
                "INSERT INTO public.system_settings (key, value_json, updated_at) "
                "VALUES (:key, :fp_json, CURRENT_TIMESTAMP) "
                "ON CONFLICT (key) DO NOTHING"
            ),
            {"key": _FINGERPRINT_SETTING_KEY, "fp_json": json.dumps(new_fp)},
        )

    persisted_raw = conn.execute(
        text("SELECT value_json FROM public.system_settings WHERE key = :key"),
        {"key": _FINGERPRINT_SETTING_KEY},
    ).scalar_one_or_none()
    persisted_val = _parse_json_value(persisted_raw)
    if not isinstance(persisted_val, str) or not secrets.compare_digest(
        persisted_val, new_fp
    ):
        raise RuntimeError("Failed to verify persisted master_key_fingerprint")

    return {
        "ok": True,
        "master_key_fingerprint": new_fp,
        "fingerprint_persisted": True,
        "ml_backend_registry": inf_summary,
        "notification_channels": chan_summary,
        "user_notification_channel_bindings": binding_summary,
    }


def _run_w2_cutover(
    *,
    dsn: str,
    master_key_bytes: bytes,
    legacy_inference_key: str | None = None,
    legacy_inference_key_file: Path | None = None,
    legacy_notification_key: str | None = None,
    legacy_notification_key_file: Path | None = None,
) -> dict[str, object]:
    resolved_legacy_inf = _resolve_optional_legacy_key(
        inline_value=legacy_inference_key,
        file_path=legacy_inference_key_file,
        label="legacy-inference-key",
    )
    resolved_legacy_notif = _resolve_optional_legacy_key(
        inline_value=legacy_notification_key,
        file_path=legacy_notification_key_file,
        label="legacy-notification-key",
    )

    if dsn.startswith("postgresql+asyncpg://") or dsn.startswith("postgresql://"):
        import asyncio
        from sqlalchemy.ext.asyncio import create_async_engine

        async_dsn = (
            dsn.replace("postgresql://", "postgresql+asyncpg://", 1)
            if dsn.startswith("postgresql://")
            else dsn
        )

        async def _run() -> dict[str, object]:
            engine = create_async_engine(async_dsn)
            try:
                async with engine.begin() as async_conn:
                    return await async_conn.run_sync(
                        lambda sync_conn: run_w2_cutover_on_connection(
                            sync_conn,
                            master_key_bytes=master_key_bytes,
                            legacy_inference_key=resolved_legacy_inf,
                            legacy_notification_key=resolved_legacy_notif,
                        )
                    )
            finally:
                await engine.dispose()

        return asyncio.run(_run())

    from sqlalchemy import create_engine

    engine = create_engine(dsn)
    try:
        with engine.begin() as conn:
            return run_w2_cutover_on_connection(
                conn,
                master_key_bytes=master_key_bytes,
                legacy_inference_key=resolved_legacy_inf,
                legacy_notification_key=resolved_legacy_notif,
            )
    finally:
        engine.dispose()


def main(argv: list[str] | None = None) -> int:
    parser = build_parser()
    args = parser.parse_args(argv)
    try:
        cfg_arg = getattr(args, "config", None) or getattr(args, "top_config", None)
        runtime_cfg = load_optional_runtime_config(cfg_arg)
        env_file = getattr(args, "env_file", None) or (
            runtime_cfg.env_file if runtime_cfg is not None else Path(".env")
        )
        secrets_dir = getattr(args, "secrets_dir", None)
        if args.command == "init":
            configured = parse_env_file(env_file)
            node_file = configured.get(
                "PLUGIN_DEPLOYER_NODE_CREDENTIAL_FILE", ""
            ).strip()
            paired_node = None
            if args.node_credential_file is not None:
                from yoao_host import read_paired_deployer_node

                try:
                    paired_node = read_paired_deployer_node(
                        args.node_credential_file,
                        deployment=configured.get("PLUGIN_DEPLOYER_DEPLOYMENT_NAME"),
                    )
                except ValueError as exc:
                    raise CredentialInitError(str(exc)) from None
            result = initialize_credentials(
                env_file=env_file,
                secrets_dir=secrets_dir,
                mode=args.mode,
                security_profile=args.profile,
                capabilities=_parse_capabilities(args.capabilities),
                existing_data=args.existing_data,
                dry_run=args.dry_run,
                runner_user=args.runner_user,
                allow_no_docker=args.allow_no_docker,
                program_dir=args.program_dir,
                runtime_config=runtime_cfg,
            )
            host_runner = result.get("host_runner")
            runner_blockers: list[str] = []
            if isinstance(host_runner, dict):
                if paired_node is not None and not args.dry_run and result["ok"]:
                    cap = Path(host_runner["deployer_cap_file"])
                    installed = write_derived_credential_file(
                        cap.with_name("node-credential.json"),
                        json.dumps(asdict(paired_node)),
                        owner_uid=cap.stat().st_uid,
                    )
                    node_file = str(installed)
                    write_env_file_atomic(
                        env_file,
                        {
                            "PLUGIN_DEPLOYER_DEPLOYMENT_NAME": paired_node.deployment,
                            "PLUGIN_DEPLOYER_NODE_CREDENTIAL_FILE": node_file,
                        },
                    )
                    host_runner["deployment_name"] = paired_node.deployment
                if node_file:
                    node_args = [
                        "--deployment-name",
                        host_runner["deployment_name"],
                        "--node-credential-file",
                        node_file,
                    ]
                    for key in ("preflight_argv", "exec_argv"):
                        if key in host_runner:
                            host_runner[key].extend(node_args)
                host_runner.setdefault(
                    "config_ready", bool(host_runner.get("user_unit_path"))
                )
                host_runner.setdefault("service_installed", False)
                host_runner.setdefault("runner_online", False)
            if args.enable_runner_service and not args.dry_run and result["ok"]:
                import shutil
                import subprocess
                from yoao_host import (
                    build_service_env,
                    verify_plugin_deployer_preflight,
                )

                if runtime_cfg is None:
                    bootstrap_runner_imports(Path(__file__))
                env_map = build_service_env(
                    "plugin-deployer",
                    parse_env_file(env_file),
                    runtime_config=runtime_cfg,
                )
                if isinstance(host_runner, dict):
                    env_map["YOAO_DEPLOYER_CAP_FILE"] = str(
                        host_runner["deployer_cap_file"]
                    )
                allow_no_docker = bool(
                    args.allow_no_docker
                    or env_map.get("PLUGIN_DEPLOYER_ALLOW_NO_DOCKER", "")
                    .strip()
                    .lower()
                    in {"1", "true", "yes"}
                )
                preflight = verify_plugin_deployer_preflight(
                    env_map=env_map,
                    require_non_root=True,
                    require_docker=not allow_no_docker,
                    ensure_network=not allow_no_docker,
                    runtime_config=runtime_cfg,
                )
                result["runner_preflight"] = preflight
                if not preflight["ok"]:
                    runner_blockers.append(
                        f"Host plugin deployer preflight failed: {preflight['failed_components']}"
                    )
                elif not (
                    isinstance(host_runner, dict) and host_runner.get("user_unit_path")
                ):
                    runner_blockers.append(
                        "未生成宿主机 Runner user systemd 单元文件（请检查 program_dir 与模板路径）。"
                    )
                else:
                    user_systemd_dir = Path.home() / ".config" / "systemd" / "user"
                    user_systemd_dir.mkdir(parents=True, exist_ok=True)
                    dest_unit = user_systemd_dir / "yoao-plugin-deployer.service"
                    shutil.copyfile(str(host_runner["user_unit_path"]), dest_unit)
                    host_runner["installed_unit_path"] = str(dest_unit)
                    try:
                        subprocess.run(
                            ["systemctl", "--user", "daemon-reload"],
                            check=True,
                            capture_output=True,
                            text=True,
                        )
                        subprocess.run(
                            [
                                "systemctl",
                                "--user",
                                "enable",
                                "--now",
                                "yoao-plugin-deployer.service",
                            ],
                            check=True,
                            capture_output=True,
                            text=True,
                        )
                        host_runner["service_installed"] = True
                        result["runner_service_enabled"] = str(dest_unit)
                        active_proc = subprocess.run(
                            [
                                "systemctl",
                                "--user",
                                "is-active",
                                "yoao-plugin-deployer.service",
                            ],
                            check=False,
                            capture_output=True,
                            text=True,
                        )
                        host_runner["runner_online"] = (
                            active_proc.returncode == 0
                            and active_proc.stdout.strip() == "active"
                        )
                        if not host_runner["runner_online"]:
                            runner_blockers.append(
                                f"systemd 服务已安装但当前状态为 {active_proc.stdout.strip() or 'inactive'}，"
                                "请查看 journalctl --user -u yoao-plugin-deployer.service。"
                            )
                    except FileNotFoundError:
                        runner_blockers.append(
                            "当前环境未安装 systemctl，无法启用宿主机 user systemd 服务；"
                            "请手动运行 host_runner.exec_argv 启动宿主机 Runner。"
                        )
                    except subprocess.CalledProcessError as exc:
                        stderr_msg = (exc.stderr or exc.stdout or str(exc)).strip()
                        runner_blockers.append(
                            f"systemctl --user 启用宿主机 Runner 服务失败：{stderr_msg}。"
                            "（若处于无用户总线会话，请先配置 loginctl enable-linger 或手动执行 host_runner.exec_argv）"
                        )
                if runner_blockers:
                    if isinstance(host_runner, dict):
                        host_runner["blockers"] = runner_blockers
                    result["runner_blockers"] = runner_blockers
                    result["ok"] = False
                    result["errors"] = [
                        *(result.get("errors") or []),
                        *runner_blockers,
                    ]
            elif isinstance(host_runner, dict):
                host_runner.setdefault("blockers", [])
                if host_runner.get("config_ready") and not host_runner.get(
                    "service_installed"
                ):
                    host_runner["next_steps"] = [
                        "配置已就绪但宿主机 Runner 尚未启动；请加 --enable-runner-service 启用 systemd 服务，或手动执行 host_runner.exec_argv。"
                    ]
            exit_code = 0 if result["ok"] else 1
        elif args.command == "check":
            result = check_credentials(
                env_file=env_file,
                secrets_dir=secrets_dir,
                mode=args.mode,
                capabilities=_parse_capabilities(args.capabilities),
                existing_data=args.existing_data,
                runtime_config=runtime_cfg,
            )
            exit_code = 0 if result["ok"] else 1
        elif args.command == "rotate":
            result = rotate_credential(
                env_file=env_file,
                secrets_dir=secrets_dir,
                spec_id=args.spec_id,
                phase=args.phase,
                runtime_config=runtime_cfg,
                mode=args.mode,
            )
            exit_code = 0
        elif args.command in {"backup", "restore"}:
            operation = (
                backup_credentials if args.command == "backup" else restore_credentials
            )
            result = operation(
                env_file=env_file,
                secrets_dir=secrets_dir,
                backup_dir=args.backup_dir,
                database_dump=args.database_dump,
                artifacts_archive=args.artifacts_archive,
                runtime_config=runtime_cfg,
                mode=args.mode,
                **(
                    {"runner_user": args.runner_user}
                    if args.command == "restore"
                    else {}
                ),
            )
            exit_code = 0
        elif args.command == "grants-plan":
            result = grants_plan(capabilities=_parse_capabilities(args.capabilities))
            exit_code = 0
        elif args.command == "w2-cutover":
            result = _run_w2_cutover(
                dsn=args.dsn,
                master_key_bytes=resolve_offline_master_key(
                    env_file=env_file,
                    secrets_dir=secrets_dir,
                    runtime_config=runtime_cfg,
                    mode=args.mode,
                    master_key=args.master_key,
                    master_key_file=args.master_key_file,
                ),
                legacy_inference_key=args.legacy_inference_key,
                legacy_inference_key_file=args.legacy_inference_key_file,
                legacy_notification_key=args.legacy_notification_key,
                legacy_notification_key_file=args.legacy_notification_key_file,
            )
            exit_code = 0 if result["ok"] else 1
        else:
            parser.error(f"Unknown command: {args.command}")
            return 2
    except (CredentialInitError, RuntimeConfigError, MasterKeyError, OSError) as exc:
        if getattr(args, "as_json", False):
            print(
                json.dumps(
                    {"ok": False, "error": str(exc)}, ensure_ascii=False, indent=2
                )
            )
        else:
            print(f"ERROR: {exc}", file=sys.stderr)
        return 1

    print(json.dumps(result, ensure_ascii=False, indent=2))
    return exit_code


if __name__ == "__main__":
    raise SystemExit(main())
