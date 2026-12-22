"""Fail-closed Fernet encryption for built-in organization and personal notification credentials."""

from __future__ import annotations

import json
from collections.abc import Mapping

from cryptography.fernet import Fernet, InvalidToken, MultiFernet


class NotificationChannelKeyNotConfigured(RuntimeError):
    """NOTIFICATION_CHANNEL_ENCRYPTION_KEY is absent or invalid."""


class NotificationChannelCryptoError(RuntimeError):
    """Notification channel credential ciphertext is malformed or cannot be decrypted."""


def _fernet(key: str | bytes) -> MultiFernet:
    if not key:
        raise NotificationChannelKeyNotConfigured(
            "NOTIFICATION_CHANNEL_ENCRYPTION_KEY is required"
        )
    try:
        raw_text = key.decode("ascii") if isinstance(key, bytes) else key
        parts = [item.strip() for item in raw_text.split(",") if item.strip()]
        if not parts:
            raise NotificationChannelKeyNotConfigured(
                "NOTIFICATION_CHANNEL_ENCRYPTION_KEY is required"
            )
        return MultiFernet([Fernet(part.encode("ascii")) for part in parts])
    except NotificationChannelKeyNotConfigured:
        raise
    except (ValueError, TypeError, UnicodeError) as exc:
        raise NotificationChannelKeyNotConfigured(
            "NOTIFICATION_CHANNEL_ENCRYPTION_KEY is invalid"
        ) from exc


def _encrypt_secret_map(
    secrets: Mapping[str, str], key: str | bytes, *, label: str
) -> str:
    payload = json.dumps(
        {str(k): str(v) for k, v in secrets.items()},
        separators=(",", ":"),
        ensure_ascii=False,
    ).encode("utf-8")
    if len(payload) > 4096:
        raise ValueError(f"{label} exceed size limit")
    return _fernet(key).encrypt(payload).decode("ascii")


def _decrypt_secret_map(
    ciphertext: str, key: str | bytes, *, label: str
) -> dict[str, str]:
    if type(ciphertext) is not str or not ciphertext:
        raise NotificationChannelCryptoError(f"{label} ciphertext is empty")
    try:
        raw = _fernet(key).decrypt(ciphertext.encode("ascii"))
        parsed = json.loads(raw.decode("utf-8"))
    except NotificationChannelKeyNotConfigured:
        raise
    except (InvalidToken, UnicodeError, ValueError) as exc:
        raise NotificationChannelCryptoError(f"{label} could not be decrypted") from exc
    if not isinstance(parsed, dict) or not all(
        isinstance(k, str) and isinstance(v, str) for k, v in parsed.items()
    ):
        raise NotificationChannelCryptoError(f"decrypted {label} are malformed")
    return parsed


def encrypt_channel_config(config: Mapping[str, str], key: str | bytes) -> str:
    return _encrypt_secret_map(config, key, label="organization channel credentials")


def decrypt_channel_config(ciphertext: str, key: str | bytes) -> dict[str, str]:
    return _decrypt_secret_map(
        ciphertext, key, label="organization channel credentials"
    )


def reencrypt_channel_config(ciphertext: str, key: str | bytes) -> str:
    return encrypt_channel_config(decrypt_channel_config(ciphertext, key), key)


def encrypt_personal_secrets(secrets: Mapping[str, str], key: str | bytes) -> str:
    return _encrypt_secret_map(secrets, key, label="personal notification secrets")


def decrypt_personal_secrets(ciphertext: str, key: str | bytes) -> dict[str, str]:
    return _decrypt_secret_map(ciphertext, key, label="personal channel secrets")


def reencrypt_personal_secrets(ciphertext: str, key: str | bytes) -> str:
    return encrypt_personal_secrets(decrypt_personal_secrets(ciphertext, key), key)
