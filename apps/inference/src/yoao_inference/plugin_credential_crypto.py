from __future__ import annotations

import hashlib
import os
from collections.abc import Mapping
from pathlib import Path

from cryptography.fernet import Fernet, InvalidToken, MultiFernet

ENC_V1_PREFIX = "enc:v1:"
RETIRED_PREFIX = "retired-sha256:"
KEY_ENV_VAR = "INFERENCE_PLUGIN_ENCRYPTION_KEY"
KEY_FILE_ENV_VAR = "INFERENCE_PLUGIN_ENCRYPTION_KEY_FILE"


class InferencePluginKeyNotConfigured(RuntimeError):
    pass


class InferencePluginCredentialError(RuntimeError):
    pass


class InferencePluginCredentialRetiredError(InferencePluginCredentialError):
    pass


def is_encrypted_plugin_token(value: str | None) -> bool:
    return isinstance(value, str) and value.startswith(ENC_V1_PREFIX)


def is_retired_plugin_token(value: str | None) -> bool:
    return isinstance(value, str) and value.startswith(RETIRED_PREFIX)


def validate_plugin_token_plaintext(token: str) -> str:
    if (
        type(token) is not str
        or not token
        or len(token) > 4096
        or token != token.strip()
        or any(ord(ch) < 0x21 or ord(ch) > 0x7E for ch in token)
    ):
        raise ValueError(
            "inference plugin auth_token must be 1..4096 printable ASCII characters"
        )
    if token.startswith(ENC_V1_PREFIX) or token.startswith(RETIRED_PREFIX):
        raise ValueError(
            "inference plugin auth_token must be plaintext, not ciphertext or retired digest"
        )
    return token


def plugin_token_sha256(plaintext: str) -> str:
    validated = validate_plugin_token_plaintext(plaintext)
    return hashlib.sha256(validated.encode("ascii")).hexdigest()


def _fernet(key: str | bytes | None) -> MultiFernet:
    if not key:
        raise InferencePluginKeyNotConfigured(
            f"{KEY_ENV_VAR} is required for inference plugin credentials"
        )
    try:
        raw_text = key.decode("ascii") if isinstance(key, bytes) else str(key)
        parts = [item.strip() for item in raw_text.split(",") if item.strip()]
        if not parts:
            raise InferencePluginKeyNotConfigured(f"{KEY_ENV_VAR} is required")
        return MultiFernet([Fernet(part.encode("ascii")) for part in parts])
    except InferencePluginKeyNotConfigured:
        raise
    except (ValueError, TypeError, UnicodeError) as exc:
        raise InferencePluginKeyNotConfigured(f"{KEY_ENV_VAR} is invalid") from exc


def resolve_runtime_inference_plugin_key(
    environ: Mapping[str, str] | None = None,
) -> str:
    source = os.environ if environ is None else environ
    direct = (source.get(KEY_ENV_VAR) or "").strip()
    file_path = (source.get(KEY_FILE_ENV_VAR) or "").strip()
    if direct and file_path:
        raise InferencePluginKeyNotConfigured(
            f"Set only one of {KEY_ENV_VAR} and {KEY_FILE_ENV_VAR}"
        )
    if direct:
        return direct
    if not file_path:
        return ""
    try:
        with Path(file_path).open("rb") as stream:
            raw = stream.read(8193)
        if len(raw) > 8192:
            raise InferencePluginKeyNotConfigured(
                f"{KEY_FILE_ENV_VAR} exceeds maximum size"
            )
        resolved = raw.decode("utf-8").strip()
    except InferencePluginKeyNotConfigured:
        raise
    except (OSError, UnicodeError) as exc:
        raise InferencePluginKeyNotConfigured(
            f"Cannot read {KEY_FILE_ENV_VAR}"
        ) from exc
    if not resolved:
        raise InferencePluginKeyNotConfigured(f"{KEY_FILE_ENV_VAR} must not be empty")
    return resolved


def encrypt_plugin_token(plaintext: str, key: str | bytes) -> str:
    validated = validate_plugin_token_plaintext(plaintext)
    token = _fernet(key).encrypt(validated.encode("ascii")).decode("ascii")
    return f"{ENC_V1_PREFIX}{token}"


def decrypt_plugin_token(
    stored: str | None,
    key: str | bytes | None = None,
    *,
    allow_legacy_plaintext: bool = True,
) -> str | None:
    if stored is None or stored == "":
        return None
    if not isinstance(stored, str):
        raise InferencePluginCredentialError(
            "inference plugin auth token must be a string"
        )
    if is_retired_plugin_token(stored):
        raise InferencePluginCredentialRetiredError(
            "inference plugin auth token has been retired and cannot authorize requests"
        )
    if is_encrypted_plugin_token(stored):
        resolved_key = (
            key if key is not None else resolve_runtime_inference_plugin_key()
        )
        cipher_body = stored[len(ENC_V1_PREFIX) :]
        if not cipher_body:
            raise InferencePluginCredentialError("inference plugin ciphertext is empty")
        try:
            plaintext = (
                _fernet(resolved_key)
                .decrypt(cipher_body.encode("ascii"))
                .decode("ascii")
            )
        except InferencePluginKeyNotConfigured:
            raise
        except (InvalidToken, UnicodeError, ValueError) as exc:
            raise InferencePluginCredentialError(
                "inference plugin auth token could not be decrypted"
            ) from exc
        try:
            return validate_plugin_token_plaintext(plaintext)
        except ValueError as exc:
            raise InferencePluginCredentialError(
                "decrypted inference plugin auth token is malformed"
            ) from exc
    if not allow_legacy_plaintext:
        raise InferencePluginCredentialError(
            "plaintext inference plugin auth token is not permitted"
        )
    return stored


def reencrypt_plugin_token(stored: str, key: str | bytes) -> str:
    plaintext = decrypt_plugin_token(stored, key, allow_legacy_plaintext=True)
    if not plaintext:
        raise InferencePluginCredentialError(
            "cannot re-encrypt empty plugin auth token"
        )
    return encrypt_plugin_token(plaintext, key)


def resolve_endpoint_auth_token(
    stored: str | None,
    *,
    auth_method: str | None,
    key: str | bytes | None = None,
) -> str | None:
    if auth_method == "none" or not stored:
        return None
    return decrypt_plugin_token(stored, key, allow_legacy_plaintext=True)
