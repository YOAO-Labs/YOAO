"""Direct SQLAlchemy service for password reset, email verification, and open registration."""

from __future__ import annotations

import json
import secrets
import uuid
from datetime import datetime, timedelta, timezone
from typing import Any

from cryptography.fernet import Fernet
from fastapi import HTTPException, Request
from sqlalchemy import select, text, update
from sqlalchemy.ext.asyncio import AsyncSession

from app.config import settings
from app.core.password import validate_password_strength
from app.db.models.audit_log import AuditLog
from app.db.models.email_verification_token import EmailVerificationToken
from app.db.models.password_reset_token import PasswordResetToken
from app.db.models.user import User
from app.middleware.request_id import request_id_var
from app.modules.identity.recovery_crypto import (
    mail_encryption_id,
    mail_key_from_secret,
    token_hash,
)
from app.modules.identity.security import create_access_token, hash_password
from app.schemas.invitation import OpenRegisterRequest, RegisterResponse
from app.schemas.user import UserOut
from app.services.audit import audit_origin_from_request
from app.services.identity_helpers import (
    retire_account_credentials,
    serialize_user_out,
)
from app.services.system_settings_service import SystemSettingsService

_RESET_TTL_MINUTES = 60
_VERIFY_TTL_HOURS = 24
_REGISTRATION_STATUS = text(
    "SELECT yoao_identity_recovery_v1.read_registration_status(CAST(:fallbacks AS jsonb))"
)


def get_registration_default() -> bool:
    return bool(settings.allow_open_registration)


async def is_open_registration_enabled(db: AsyncSession) -> bool:
    fallbacks = {
        "allow_open_registration": get_registration_default(),
        "frontend_base_url": settings.frontend_base_url,
    }
    result = await db.scalar(_REGISTRATION_STATUS, {"fallbacks": json.dumps(fallbacks)})
    return result["data"]["allow_open_registration"]


def _mail_key() -> str:
    configured = (settings.identity_mail_encryption_key or "").strip()
    if configured:
        return configured
    return mail_key_from_secret(settings.secret_key)


async def _frontend_base_url(db: AsyncSession) -> str:
    value = await SystemSettingsService.get(db, "frontend_base_url")
    if isinstance(value, str) and value.strip():
        return value.strip()
    return settings.frontend_base_url


async def _queue_credential_mail(
    db: AsyncSession,
    *,
    actor_id: uuid.UUID,
    challenge_id: uuid.UUID,
    purpose: str,
    email: str,
    raw_token: str,
    expires_at: datetime,
) -> None:
    base_url = await _frontend_base_url(db)
    key = _mail_key()
    ciphertext = (
        Fernet(key.encode("ascii")).encrypt(raw_token.encode("utf-8")).decode("ascii")
    )
    await db.execute(
        text(
            "INSERT INTO public.identity_credential_mail_outbox ("
            "id, actor_id, challenge_id, purpose, email, frontend_base_url, "
            "token_hash, token_ciphertext, encryption_id, expires_at"
            ") VALUES ("
            ":id, :actor_id, :challenge_id, :purpose, :email, :base_url, "
            ":token_hash, :ciphertext, :enc_id, :expires_at)"
        ),
        {
            "id": uuid.uuid4(),
            "actor_id": actor_id,
            "challenge_id": challenge_id,
            "purpose": purpose,
            "email": email,
            "base_url": base_url,
            "token_hash": token_hash(raw_token),
            "ciphertext": ciphertext,
            "enc_id": mail_encryption_id(key),
            "expires_at": expires_at,
        },
    )


def _record_audit(
    db: AsyncSession,
    *,
    action: str,
    user: User,
    request: Request,
    detail: dict[str, Any],
    status_code: int = 200,
) -> None:
    origin = audit_origin_from_request(request)
    db.add(
        AuditLog(
            actor_id=user.id,
            actor_email=user.email,
            actor_role=getattr(user.role, "value", user.role),
            action=action,
            target_type="user",
            target_id=str(user.id),
            method=origin.method,
            path=origin.path,
            status_code=status_code,
            ip=origin.ip,
            request_id=request_id_var.get() or None,
            detail_json=detail,
        )
    )


async def request_password_reset_direct(
    db: AsyncSession, email: str, request: Request
) -> None:
    normalized = (email or "").strip().lower()
    user = (
        await db.execute(select(User).where(User.email == normalized))
    ).scalar_one_or_none()
    if user is None or not user.is_active:
        return
    now = datetime.now(timezone.utc)
    expires_at = now + timedelta(minutes=_RESET_TTL_MINUTES)
    raw_token = secrets.token_urlsafe(32)
    await db.execute(
        update(PasswordResetToken)
        .where(
            PasswordResetToken.user_id == user.id,
            PasswordResetToken.used_at.is_(None),
        )
        .values(used_at=now)
    )
    challenge = PasswordResetToken(
        user_id=user.id,
        token_hash=token_hash(raw_token),
        issued_email=user.email,
        expires_at=expires_at,
    )
    db.add(challenge)
    await db.flush()
    await _queue_credential_mail(
        db,
        actor_id=user.id,
        challenge_id=challenge.id,
        purpose="password_reset",
        email=user.email,
        raw_token=raw_token,
        expires_at=expires_at,
    )
    _record_audit(
        db,
        action="user.password_reset_request",
        user=user,
        request=request,
        status_code=202,
        detail={"email": user.email},
    )
    await db.commit()


async def consume_password_reset_direct(
    db: AsyncSession, token: str, new_password: str, request: Request
) -> bool:
    errors = validate_password_strength(new_password)
    if errors:
        raise HTTPException(status_code=422, detail="; ".join(errors))
    hashed = token_hash(token)
    row = (
        await db.execute(
            select(PasswordResetToken)
            .where(PasswordResetToken.token_hash == hashed)
            .with_for_update()
        )
    ).scalar_one_or_none()
    now = datetime.now(timezone.utc)
    if row is None or row.used_at is not None or row.expires_at <= now:
        return False
    user = (
        await db.execute(select(User).where(User.id == row.user_id).with_for_update())
    ).scalar_one_or_none()
    if user is None or not user.is_active or user.email != row.issued_email:
        return False
    row.used_at = now
    user.password_hash = hash_password(new_password)
    user.password_admin_reset_at = None
    user.updated_at = now
    await retire_account_credentials(db, user.id)
    _record_audit(
        db,
        action="user.password_reset_complete",
        user=user,
        request=request,
        detail={"email": user.email},
    )
    await db.commit()
    return True


async def consume_email_verification_direct(
    db: AsyncSession, token: str, request: Request
) -> bool:
    hashed = token_hash(token)
    row = (
        await db.execute(
            select(EmailVerificationToken)
            .where(EmailVerificationToken.token_hash == hashed)
            .with_for_update()
        )
    ).scalar_one_or_none()
    now = datetime.now(timezone.utc)
    if row is None or row.used_at is not None or row.expires_at <= now:
        return False
    user = (
        await db.execute(select(User).where(User.id == row.user_id).with_for_update())
    ).scalar_one_or_none()
    if user is None or not user.is_active or user.email != row.issued_email:
        return False
    row.used_at = now
    if user.email_verified_at is None:
        user.email_verified_at = now
        user.updated_at = now
    _record_audit(
        db,
        action="user.email_verified",
        user=user,
        request=request,
        detail={"email": user.email},
    )
    await db.commit()
    return True


async def resend_email_verification_direct(
    db: AsyncSession, email: str, request: Request
) -> None:
    normalized = (email or "").strip().lower()
    user = (
        await db.execute(select(User).where(User.email == normalized))
    ).scalar_one_or_none()
    if user is None or not user.is_active or user.email_verified_at is not None:
        return
    now = datetime.now(timezone.utc)
    expires_at = now + timedelta(hours=_VERIFY_TTL_HOURS)
    raw_token = secrets.token_urlsafe(32)
    await db.execute(
        update(EmailVerificationToken)
        .where(
            EmailVerificationToken.user_id == user.id,
            EmailVerificationToken.used_at.is_(None),
        )
        .values(used_at=now)
    )
    challenge = EmailVerificationToken(
        user_id=user.id,
        token_hash=token_hash(raw_token),
        issued_email=user.email,
        expires_at=expires_at,
    )
    db.add(challenge)
    await db.flush()
    await _queue_credential_mail(
        db,
        actor_id=user.id,
        challenge_id=challenge.id,
        purpose="email_verification",
        email=user.email,
        raw_token=raw_token,
        expires_at=expires_at,
    )
    _record_audit(
        db,
        action="user.email_verification_resend",
        user=user,
        request=request,
        status_code=202,
        detail={"email": user.email},
    )
    await db.commit()


async def register_open_direct(
    db: AsyncSession,
    payload: OpenRegisterRequest,
    captcha_verified: bool,
    request: Request,
) -> RegisterResponse:
    if not await is_open_registration_enabled(db):
        raise HTTPException(status_code=403, detail="开放注册未启用")
    if not captcha_verified:
        raise HTTPException(status_code=400, detail="captcha_failed")
    existing = (
        await db.execute(select(User.id).where(User.email == payload.email))
    ).scalar_one_or_none()
    if existing is not None:
        raise HTTPException(status_code=409, detail="该邮箱已被注册")

    now = datetime.now(timezone.utc)
    smtp_host = await SystemSettingsService.get(db, "smtp_host")
    smtp_from = await SystemSettingsService.get(db, "smtp_from")
    require_verification = bool(
        isinstance(smtp_host, str)
        and smtp_host.strip()
        and isinstance(smtp_from, str)
        and smtp_from.strip()
    )

    user = User(
        email=payload.email,
        name=payload.name.strip(),
        password_hash=hash_password(payload.password),
        credential_generation=0,
        role="employee",
        is_active=True,
        account_status="active",
        email_verified_at=None if require_verification else now,
    )
    db.add(user)
    await db.flush()
    await db.execute(
        text(
            "INSERT INTO public.identity_account_presence (user_id, status, last_seen_at) "
            "VALUES (:uid, 'online', :now) "
            "ON CONFLICT (user_id) DO UPDATE SET status = 'online', last_seen_at = :now"
        ),
        {"uid": user.id, "now": now},
    )
    if require_verification:
        expires_at = now + timedelta(hours=_VERIFY_TTL_HOURS)
        raw_token = secrets.token_urlsafe(32)
        challenge = EmailVerificationToken(
            user_id=user.id,
            token_hash=token_hash(raw_token),
            issued_email=user.email,
            expires_at=expires_at,
        )
        db.add(challenge)
        await db.flush()
        await _queue_credential_mail(
            db,
            actor_id=user.id,
            challenge_id=challenge.id,
            purpose="email_verification",
            email=user.email,
            raw_token=raw_token,
            expires_at=expires_at,
        )

    _record_audit(
        db,
        action="user.register_open",
        user=user,
        request=request,
        status_code=201,
        detail={
            "email": user.email,
            "email_verification_required": require_verification,
        },
    )
    user_out = await serialize_user_out(db, user)
    await db.commit()
    access_token = (
        None
        if require_verification
        else create_access_token(
            str(user.id),
            "employee",
            secret=settings.secret_key,
            expire_minutes=settings.access_token_expire_minutes,
            gen=0,
        )
    )
    return RegisterResponse(
        access_token=access_token,
        token_type="bearer",
        user=UserOut(**user_out),
        email_verification_required=require_verification,
    )
