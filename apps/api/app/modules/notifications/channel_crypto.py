"""Fail-closed Fernet encryption for external notification channel Bearer tokens."""

from __future__ import annotations

import hashlib
import json
from collections.abc import Mapping

from cryptography.fernet import Fernet, InvalidToken, MultiFernet


class NotificationChannelKeyNotConfigured(RuntimeError):
    """NOTIFICATION_CHANNEL_ENCRYPTION_KEY is absent or invalid."""


class NotificationChannelCryptoError(RuntimeError):
    """Notification channel token ciphertext is malformed or cannot be decrypted."""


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


def reencrypt_channel_token(ciphertext: str, key: str | bytes) -> str:
    plaintext = decrypt_channel_token(ciphertext, key)
    return encrypt_channel_token(plaintext, key)


def reencrypt_personal_secrets(ciphertext: str, key: str | bytes) -> str:
    secrets = decrypt_personal_secrets(ciphertext, key)
    return encrypt_personal_secrets(secrets, key)


def validate_channel_token_plaintext(token: str) -> str:
    if (
        type(token) is not str
        or not token
        or len(token) > 4096
        or token != token.strip()
        or any(ord(ch) < 0x21 or ord(ch) > 0x7E for ch in token)
    ):
        raise ValueError(
            "channel auth_token must be 1..4096 printable ASCII characters"
        )
    return token


def encrypt_channel_token(plaintext: str, key: str | bytes) -> str:
    validated = validate_channel_token_plaintext(plaintext)
    return _fernet(key).encrypt(validated.encode("ascii")).decode("ascii")


def decrypt_channel_token(ciphertext: str, key: str | bytes) -> str:
    if type(ciphertext) is not str or not ciphertext:
        raise NotificationChannelCryptoError("channel auth token ciphertext is empty")
    try:
        raw = ciphertext.encode("ascii")
        plaintext = _fernet(key).decrypt(raw).decode("ascii")
    except NotificationChannelKeyNotConfigured:
        raise
    except (InvalidToken, UnicodeError, ValueError) as exc:
        raise NotificationChannelCryptoError(
            "channel auth token could not be decrypted"
        ) from exc
    try:
        return validate_channel_token_plaintext(plaintext)
    except ValueError as exc:
        raise NotificationChannelCryptoError(
            "decrypted channel auth token is malformed"
        ) from exc


def channel_token_sha256(plaintext: str) -> str:
    validated = validate_channel_token_plaintext(plaintext)
    return hashlib.sha256(validated.encode("ascii")).hexdigest()


def encrypt_personal_secrets(secrets: Mapping[str, str], key: str | bytes) -> str:
    payload = json.dumps(
        {str(k): str(v) for k, v in secrets.items()},
        separators=(",", ":"),
        ensure_ascii=False,
    ).encode("utf-8")
    if len(payload) > 4096:
        raise ValueError("personal notification secrets exceed size limit")
    return _fernet(key).encrypt(payload).decode("ascii")


def decrypt_personal_secrets(ciphertext: str, key: str | bytes) -> dict[str, str]:
    if type(ciphertext) is not str or not ciphertext:
        raise NotificationChannelCryptoError(
            "personal channel secret ciphertext is empty"
        )
    try:
        raw = _fernet(key).decrypt(ciphertext.encode("ascii"))
        parsed = json.loads(raw.decode("utf-8"))
    except NotificationChannelKeyNotConfigured:
        raise
    except (InvalidToken, UnicodeError, ValueError) as exc:
        raise NotificationChannelCryptoError(
            "personal channel secrets could not be decrypted"
        ) from exc
    if not isinstance(parsed, dict) or not all(
        isinstance(k, str) and isinstance(v, str) for k, v in parsed.items()
    ):
        raise NotificationChannelCryptoError(
            "decrypted personal channel secrets are malformed"
        )
    return parsed
