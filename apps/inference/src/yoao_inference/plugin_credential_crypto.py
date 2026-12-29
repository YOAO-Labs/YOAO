from __future__ import annotations

import hashlib
from collections.abc import Mapping
from functools import lru_cache
import os
from pathlib import Path

from cryptography.fernet import Fernet, InvalidToken
from yoao.contracts.inference.master_key import (
    INFERENCE_KEY_FILE_ENV_VAR,
    MasterKeyError,
    read_derived_credential_file,
)

ENC_V1_PREFIX = "enc:v1:"
RETIRED_PREFIX = "retired-sha256:"

_KEY_FILE_CACHE: dict[str, tuple[int, int, str]] = {}


@lru_cache(maxsize=16)
def _cached_fernet(key_str: str) -> Fernet:
    return Fernet(key_str)


@lru_cache(maxsize=128)
def _decrypt_cipher_cached(key_str: str, cipher_body: str) -> str:
    return _cached_fernet(key_str).decrypt(cipher_body.encode("ascii")).decode("ascii")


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


def _fernet(key: str | bytes | None) -> Fernet:
    if not key:
        raise InferencePluginKeyNotConfigured(
            "The inference credential key is unavailable"
        )
    try:
        if len(key) != 44:
            raise ValueError("Expected one encoded Fernet key")
        return Fernet(key)
    except (ValueError, TypeError, UnicodeError) as exc:
        raise InferencePluginKeyNotConfigured(
            "Derived inference plugin encryption key is invalid"
        ) from exc


def resolve_runtime_inference_plugin_key(
    environ: Mapping[str, str] | None = None,
) -> str:
    env = environ if environ is not None else os.environ
    raw_path = env.get(INFERENCE_KEY_FILE_ENV_VAR)
    if isinstance(raw_path, str) and raw_path.strip():
        clean_path = raw_path.strip()
        try:
            st = Path(clean_path).stat()
            cached = _KEY_FILE_CACHE.get(clean_path)
            if (
                cached is not None
                and cached[0] == st.st_mtime_ns
                and cached[1] == st.st_size
            ):
                return cached[2]
        except OSError:
            _KEY_FILE_CACHE.pop(clean_path, None)
    try:
        key = read_derived_credential_file(INFERENCE_KEY_FILE_ENV_VAR, environ=environ)
    except MasterKeyError as exc:
        raise InferencePluginKeyNotConfigured(str(exc)) from exc
    if isinstance(raw_path, str) and raw_path.strip():
        clean_path = raw_path.strip()
        try:
            st = Path(clean_path).stat()
            _KEY_FILE_CACHE[clean_path] = (st.st_mtime_ns, st.st_size, key)
        except OSError:
            pass
    return key


def encrypt_plugin_token(plaintext: str, key: str | bytes) -> str:
    validated = validate_plugin_token_plaintext(plaintext)
    token = _fernet(key).encrypt(validated.encode("ascii")).decode("ascii")
    return f"{ENC_V1_PREFIX}{token}"


def decrypt_plugin_token(
    stored: str | None,
    key: str | bytes | None = None,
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
    if not is_encrypted_plugin_token(stored):
        raise InferencePluginCredentialError(
            "plaintext inference plugin auth token is not permitted"
        )
    resolved_key = key if key is not None else resolve_runtime_inference_plugin_key()
    cipher_body = stored[len(ENC_V1_PREFIX) :]
    if not cipher_body:
        raise InferencePluginCredentialError("inference plugin ciphertext is empty")
    try:
        if isinstance(resolved_key, str) and len(resolved_key) == 44:
            plaintext = _decrypt_cipher_cached(resolved_key, cipher_body)
        else:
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


def resolve_endpoint_auth_token(
    stored: str | None,
    *,
    auth_method: str | None,
    key: str | bytes | None = None,
) -> str | None:
    if auth_method == "none" or not stored:
        return None
    return decrypt_plugin_token(stored, key)
