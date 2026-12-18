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


@dataclass(frozen=True)
class CredentialMigrationOutcome:
    migrated: int
    skipped_already_encrypted: int
    skipped_retired: int
    skipped_non_plugin: int
    skipped_no_token: int
    cas_conflicts: int
    failed: int
    last_registry_id: UUID | None
    errors: tuple[str, ...]


def is_plugin_registry_row(row: PluginCredentialRow) -> bool:
    return isinstance(row.extra_params, dict) and isinstance(
        row.extra_params.get("plugin"), dict
    )


def migrate_plugin_credentials_batch(
    rows: Sequence[PluginCredentialRow],
    *,
    key: str,
    update_cas: Callable[[UUID, str, str, str], bool],
    rotate: bool = False,
) -> CredentialMigrationOutcome:
    if not key:
        raise InferencePluginKeyNotConfigured(
            "INFERENCE_PLUGIN_ENCRYPTION_KEY is required"
        )

    migrated = 0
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

        updated = update_cas(row.registry_id, row.auth_token, ciphertext, digest)
        if updated:
            migrated += 1
        else:
            cas_conflicts += 1

    return CredentialMigrationOutcome(
        migrated=migrated,
        skipped_already_encrypted=skipped_already_encrypted,
        skipped_retired=skipped_retired,
        skipped_non_plugin=skipped_non_plugin,
        skipped_no_token=skipped_no_token,
        cas_conflicts=cas_conflicts,
        failed=failed,
        last_registry_id=last_id,
        errors=tuple(errors),
    )
