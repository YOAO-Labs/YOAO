"""Application-level accessors for the root YOAO_MASTER_KEY and HKDF-SHA256 subkeys."""

from __future__ import annotations

import os
from pathlib import Path

from sqlalchemy import text
from sqlalchemy.ext.asyncio import AsyncSession
from yoao.contracts.inference.master_key import (
    MASTER_KEY_ENV_VAR,
    MASTER_KEY_FILE_ENV_VAR,
    NOTIFICATION_KEY_FILE_ENV_VAR,
    CapabilityScope,
    MasterKeyConfigError,
    MasterKeyError,
    MasterKeyMismatchError,
    compute_master_key_fingerprint,
    default_master_key_path,
    derive_capability_token,
    derive_fernet_key,
    derive_hmac_secret,
    read_derived_credential_file,
    resolve_master_key_bytes,
)

from yoao.contracts.inference.paths import YoaoPaths

from app.config import settings


def _empty_key_directory(directory: Path) -> bool:
    if not directory.exists():
        return True
    paths = YoaoPaths(directory)
    for entry in directory.iterdir():
        if paths.is_empty_mount(entry):
            continue
        if entry != paths.keys_dir or entry.is_symlink() or not entry.is_dir():
            return False
        if not all(
            child.match(".master.key.*.tmp")
            and not child.is_symlink()
            and child.is_file()
            for child in entry.iterdir()
        ):
            return False
    return True


def resolve_app_master_key(
    *,
    auto_create: bool = False,
    existing_fingerprint: str | None = None,
) -> bytes:
    if os.environ.get("YOAO_SUPERVISOR_SERVICE", "api") != "api":
        raise MasterKeyConfigError("Only the API can access the platform master key")
    source = {
        MASTER_KEY_ENV_VAR: os.environ.get(
            MASTER_KEY_ENV_VAR, settings.yoao_master_key
        ),
        MASTER_KEY_FILE_ENV_VAR: os.environ.get(
            MASTER_KEY_FILE_ENV_VAR, settings.yoao_master_key_file
        ),
    }
    directory = Path(settings.yoao_data_dir)
    if (
        auto_create
        and not any(value.strip() for value in source.values())
        and not _empty_key_directory(directory)
        and not default_master_key_path(data_dir=directory).exists()
    ):
        raise MasterKeyMismatchError(
            "Existing data directory has no master key. Restore the matching backup."
        )
    return resolve_master_key_bytes(
        environ=source,
        data_dir=directory,
        auto_create=auto_create,
        existing_fingerprint=existing_fingerprint,
    )


def inference_credential_fernet_key() -> str:
    return derive_fernet_key(resolve_app_master_key(), "inference_credentials")


def notification_credential_fernet_key() -> str:
    if os.environ.get("YOAO_SUPERVISOR_SERVICE", "api") != "api":
        return read_derived_credential_file(NOTIFICATION_KEY_FILE_ENV_VAR)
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
    if stored is not None:
        if not isinstance(stored, str) or not stored.strip():
            raise MasterKeyMismatchError("Invalid stored master key fingerprint")
        resolve_app_master_key(existing_fingerprint=stored)
        return stored

    has_ciphertext = await db.scalar(
        text(
            "SELECT yoao_inference_topology_v1.has_encrypted_plugin_credentials() "
            "OR yoao_notifications_v1.has_encrypted_notification_credentials() "
            "OR yoao_inference_topology_v1.has_encrypted_remote_node_keys()"
        )
    )
    if has_ciphertext:
        raise MasterKeyMismatchError(
            "Encrypted data has no verified master key fingerprint. "
            "Restore the matching backup or run offline cutover."
        )
    fp = compute_master_key_fingerprint(resolve_app_master_key(auto_create=True))
    persisted = await db.scalar(
        text("SELECT yoao_settings_v1.set_master_key_fingerprint_if_absent(:fp)"),
        {"fp": fp},
    )
    if persisted != fp:
        raise MasterKeyMismatchError(
            "The database was initialized with another master key. "
            "Restore the matching key before starting."
        )
    await db.commit()
    return fp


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
