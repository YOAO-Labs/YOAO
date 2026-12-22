"""Application-level accessors for the root YOAO_MASTER_KEY and HKDF-SHA256 subkeys."""

from __future__ import annotations

import os
from pathlib import Path

from sqlalchemy import text
from sqlalchemy.ext.asyncio import AsyncSession

from yoao_inference_contract.master_key import (
    CapabilityScope,
    DERIVED_CREDENTIAL_FILE_ENV_VAR,
    MASTER_KEY_ENV_VAR,
    MASTER_KEY_FILE_ENV_VAR,
    MasterKeyConfigError,
    MasterKeyError,
    MasterKeyMismatchError,
    compute_master_key_fingerprint,
    derive_capability_token,
    derive_fernet_key,
    derive_hmac_secret,
    read_derived_credential_file,
    resolve_master_key_bytes,
)

from app.config import settings

_FINGERPRINT_KEY = "master_key_fingerprint"


def _effective_environ() -> dict[str, str]:
    env = dict(os.environ)
    if settings.yoao_master_key and MASTER_KEY_ENV_VAR not in env:
        env[MASTER_KEY_ENV_VAR] = settings.yoao_master_key
    if settings.yoao_master_key_file and MASTER_KEY_FILE_ENV_VAR not in env:
        env[MASTER_KEY_FILE_ENV_VAR] = settings.yoao_master_key_file
    return env


def resolve_app_master_key(
    *,
    auto_create: bool = True,
    existing_fingerprint: str | None = None,
) -> bytes:
    data_dir = Path(settings.yoao_data_dir) if settings.yoao_data_dir else None
    return resolve_master_key_bytes(
        environ=_effective_environ(),
        data_dir=data_dir,
        auto_create=auto_create,
        existing_fingerprint=existing_fingerprint,
    )


def inference_credential_fernet_key() -> str:
    derived = os.environ.get(DERIVED_CREDENTIAL_FILE_ENV_VAR, "").strip()
    if derived:
        return read_derived_credential_file(derived)
    return derive_fernet_key(resolve_app_master_key(), "inference_credentials")


def notification_credential_fernet_key() -> str:
    derived = os.environ.get(DERIVED_CREDENTIAL_FILE_ENV_VAR, "").strip()
    if derived:
        return read_derived_credential_file(derived)
    return derive_fernet_key(resolve_app_master_key(), "notification_credentials")


def training_lease_hmac_key() -> str:
    return derive_hmac_secret(resolve_app_master_key(), "training_lease_hmac")


def training_preview_lease_hmac_key() -> str:
    return derive_hmac_secret(resolve_app_master_key(), "training_preview_lease_hmac")


def node_ssh_key_wrap_fernet_key() -> str:
    return derive_fernet_key(resolve_app_master_key(), "node_ssh_key_wrap")


def internal_capability_token(scope: CapabilityScope) -> str:
    return derive_capability_token(resolve_app_master_key(), scope)


async def verify_or_initialize_master_key_in_db(db: AsyncSession) -> str:
    stored = await db.scalar(
        text("SELECT yoao_settings_v1.get_master_key_fingerprint()")
    )
    existing_fp = (
        str(stored).strip() if isinstance(stored, str) and stored.strip() else None
    )

    if existing_fp is None:
        has_inf = bool(
            await db.scalar(
                text(
                    "SELECT yoao_inference_topology_v1.has_encrypted_plugin_credentials()"
                )
            )
        )
        has_notif = bool(
            await db.scalar(
                text(
                    "SELECT yoao_notifications_v1.has_encrypted_notification_credentials()"
                )
            )
        )
        has_remote_nodes = bool(
            await db.scalar(
                text(
                    "SELECT yoao_inference_topology_v1.has_encrypted_remote_node_keys()"
                )
            )
        )
        has_encrypted = has_inf or has_notif or has_remote_nodes
        if has_encrypted:
            try:
                key_bytes = resolve_app_master_key(auto_create=False)
            except MasterKeyError as exc:
                raise MasterKeyMismatchError(
                    "Existing database contains encrypted plugin credentials, but no "
                    "YOAO_MASTER_KEY is configured. Refusing to generate a new key; "
                    "restore the original master key or run offline cutover."
                ) from exc
            fp = compute_master_key_fingerprint(key_bytes)
        else:
            key_bytes = resolve_app_master_key(auto_create=True)
            fp = compute_master_key_fingerprint(key_bytes)
        persisted = await db.scalar(
            text("SELECT yoao_settings_v1.set_master_key_fingerprint_if_absent(:fp)"),
            {"fp": fp},
        )
        await db.commit()
        if isinstance(persisted, str) and persisted.strip() and persisted.strip() != fp:
            resolve_app_master_key(
                auto_create=False,
                existing_fingerprint=persisted.strip(),
            )
        return fp

    key_bytes = resolve_app_master_key(
        auto_create=False,
        existing_fingerprint=existing_fp,
    )
    return compute_master_key_fingerprint(key_bytes)


__all__ = [
    "MasterKeyConfigError",
    "MasterKeyError",
    "MasterKeyMismatchError",
    "inference_credential_fernet_key",
    "internal_capability_token",
    "node_ssh_key_wrap_fernet_key",
    "notification_credential_fernet_key",
    "resolve_app_master_key",
    "training_lease_hmac_key",
    "training_preview_lease_hmac_key",
    "verify_or_initialize_master_key_in_db",
]
