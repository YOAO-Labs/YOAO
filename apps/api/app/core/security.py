"""Settings-bound compatibility wrappers for Identity credential primitives."""

from __future__ import annotations

from datetime import timedelta

from cryptography.fernet import Fernet

from app.modules.identity.contract import IdentityUnavailable
from app.modules.identity.recovery_crypto import (
    mail_encryption_id,
    mail_key_from_secret,
)
from app.modules.identity.security import (
    ALGORITHM as _ALGORITHM,
    create_access_token as _create_access_token,
    decode_access_token as _decode_access_token,
    hash_password as _hash_password,
    verify_password as _verify_password,
)

from app.config import settings

ALGORITHM = _ALGORITHM
hash_password = _hash_password
verify_password = _verify_password


def embedded_signing_secret() -> str:
    """Resolve the local JWT/receipt secret, never the selected remote issuer's."""
    if settings.identity_url:
        raise IdentityUnavailable()
    secret = settings.identity_embedded_signing_secret or settings.secret_key
    if not secret:
        raise IdentityUnavailable()
    return secret


def encrypt_credential_mail_token(token: str) -> tuple[str, str]:
    key = settings.identity_recovery_mail_key or mail_key_from_secret(
        embedded_signing_secret()
    )
    ciphertext = Fernet(key.encode("ascii")).encrypt(token.encode("utf-8"))
    return ciphertext.decode("ascii"), mail_encryption_id(key)


def create_access_token(
    subject: str,
    role: str,
    expires_delta: timedelta | None = None,
    gen: int = 0,
) -> str:
    return _create_access_token(
        subject,
        role,
        secret=embedded_signing_secret(),
        expire_minutes=settings.access_token_expire_minutes,
        expires_delta=expires_delta,
        gen=gen,
    )


def decode_access_token(token: str, *, verify_exp: bool = True) -> dict:
    return _decode_access_token(
        token, secret=embedded_signing_secret(), verify_exp=verify_exp
    )
