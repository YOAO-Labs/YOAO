from __future__ import annotations

from collections.abc import Callable, Sequence
from dataclasses import dataclass
from typing import Any
from uuid import UUID

from yoao_inference.plugin_credential_crypto import (
    InferencePluginCredentialError,
    InferencePluginKeyNotConfigured,
    decrypt_plugin_token,
    encrypt_plugin_token,
    is_encrypted_plugin_token,
    is_retired_plugin_token,
    plugin_token_sha256,
)


@dataclass(frozen=True)
class PluginCredentialRow:
    registry_id: UUID
    auth_method: str
    auth_token: str | None
    extra_params: dict[str, Any] | None
    auth_revision: int = 0


@dataclass(frozen=True)
class CredentialMigrationOutcome:
    migrated: int
    verified_readback: int
    skipped_already_encrypted: int
    skipped_retired: int
    skipped_non_plugin: int
    skipped_no_token: int
    cas_conflicts: int
    failed: int
    last_registry_id: UUID | None
    errors: tuple[str, ...]
    remaining_unmigrated: int = 0

    @property
    def safe_to_retire_old_key(self) -> bool:
        return (
            self.failed == 0
            and self.cas_conflicts == 0
            and self.verified_readback == self.migrated
            and self.remaining_unmigrated == 0
        )


def count_unmigrated_plugin_rows(
    rows: Sequence[PluginCredentialRow],
    *,
    primary_key: str,
) -> int:
    remaining = 0
    for row in rows:
        if not is_plugin_registry_row(row):
            continue
        if row.auth_method != "token" or not row.auth_token:
            continue
        if is_retired_plugin_token(row.auth_token):
            continue
        if not is_encrypted_plugin_token(row.auth_token):
            remaining += 1
            continue
        try:
            plaintext = decrypt_plugin_token(row.auth_token, primary_key)
        except (
            InferencePluginKeyNotConfigured,
            InferencePluginCredentialError,
            ValueError,
        ):
            remaining += 1
            continue
        if not plaintext:
            remaining += 1
    return remaining


def is_plugin_registry_row(row: PluginCredentialRow) -> bool:
    return isinstance(row.extra_params, dict) and isinstance(
        row.extra_params.get("plugin"), dict
    )


def migrate_plugin_credentials_batch(
    rows: Sequence[PluginCredentialRow],
    *,
    key: str,
    update_cas: Callable[[UUID, int, str, str, str], bool],
    readback_token: Callable[[UUID], str | None],
    rotate: bool = False,
) -> CredentialMigrationOutcome:
    if not key:
        raise InferencePluginKeyNotConfigured(
            "INFERENCE_PLUGIN_ENCRYPTION_KEY is required"
        )

    primary_key = key.split(",", 1)[0].strip()
    migrated = 0
    verified_readback = 0
    skipped_already_encrypted = 0
    skipped_retired = 0
    skipped_non_plugin = 0
    skipped_no_token = 0
    cas_conflicts = 0
    failed = 0
    last_id: UUID | None = None
    errors: list[str] = []

    for row in rows:
        last_id = row.registry_id
        if not is_plugin_registry_row(row):
            skipped_non_plugin += 1
            continue
        if row.auth_method != "token" or not row.auth_token:
            skipped_no_token += 1
            continue
        if is_retired_plugin_token(row.auth_token):
            skipped_retired += 1
            continue
        if is_encrypted_plugin_token(row.auth_token) and not rotate:
            skipped_already_encrypted += 1
            continue

        try:
            plaintext = decrypt_plugin_token(
                row.auth_token, key, allow_legacy_plaintext=True
            )
            if not plaintext:
                skipped_no_token += 1
                continue
            ciphertext = encrypt_plugin_token(plaintext, key)
            digest = plugin_token_sha256(plaintext)
        except (
            InferencePluginKeyNotConfigured,
            InferencePluginCredentialError,
            ValueError,
        ) as exc:
            failed += 1
            errors.append(f"{row.registry_id}: {type(exc).__name__}")
            continue

        updated = update_cas(
            row.registry_id,
            row.auth_revision,
            row.auth_token,
            ciphertext,
            digest,
        )
        if not updated:
            cas_conflicts += 1
            continue

        migrated += 1
        persisted = readback_token(row.registry_id)
        try:
            if (
                persisted is None
                or not is_encrypted_plugin_token(persisted)
                or decrypt_plugin_token(persisted, primary_key) != plaintext
            ):
                failed += 1
                errors.append(f"{row.registry_id}: readback_verification_failed")
                continue
        except (
            InferencePluginKeyNotConfigured,
            InferencePluginCredentialError,
            ValueError,
        ):
            failed += 1
            errors.append(f"{row.registry_id}: readback_decrypt_failed")
            continue
        verified_readback += 1

    return CredentialMigrationOutcome(
        migrated=migrated,
        verified_readback=verified_readback,
        skipped_already_encrypted=skipped_already_encrypted,
        skipped_retired=skipped_retired,
        skipped_non_plugin=skipped_non_plugin,
        skipped_no_token=skipped_no_token,
        cas_conflicts=cas_conflicts,
        failed=failed,
        last_registry_id=last_id,
        errors=tuple(errors),
    )
