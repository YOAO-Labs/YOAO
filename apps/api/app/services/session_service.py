"""Direct SQLAlchemy service for login, logout, refresh, and logout-all."""

from __future__ import annotations

import uuid
from datetime import datetime, timedelta, timezone
from typing import Any

import jwt
from fastapi import HTTPException, Request
from sqlalchemy import select, text
from sqlalchemy.exc import DBAPIError
from sqlalchemy.ext.asyncio import AsyncSession

from app.config import settings
from app.db.models.audit_log import AuditLog
from app.db.models.user import User
from app.db.pg_errors import is_pg_contention_error
from app.middleware.request_id import request_id_var
from app.modules.identity.contract import REFRESH_GRACE_SECONDS
from app.modules.identity.security import (
    create_access_token,
    decode_access_token,
    verify_password,
)
from app.services import login_failed_counter
from app.services.audit import audit_origin_from_request
from app.services.identity_helpers import retire_account_credentials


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


async def login_direct(
    db: AsyncSession,
    *,
    email: str,
    password: str,
    client_ip: str,
    request: Request,
) -> str:
    normalized = (email or "").strip().lower()
    user = (
        await db.execute(select(User).where(User.email == normalized))
    ).scalar_one_or_none()
    if user is None or not verify_password(password, user.password_hash):
        failed = await login_failed_counter.record_failure(client_ip)
        raise HTTPException(
            status_code=401,
            detail="邮箱或密码错误",
            headers={
                "WWW-Authenticate": "Bearer",
                "X-Login-Failed-Count": str(failed),
            },
        )
    if not user.is_active:
        raise HTTPException(status_code=403, detail="账户已被停用")
    if settings.email_verification_required and user.email_verified_at is None:
        raise HTTPException(
            status_code=400,
            detail={
                "code": "email_not_verified",
                "message": "邮箱未验证，请查收验证邮件后再登录",
            },
        )
    now = datetime.now(timezone.utc)
    user.last_login_at = now
    user.updated_at = now
    await db.execute(
        text(
            "INSERT INTO public.identity_account_presence (user_id, status, last_seen_at) "
            "VALUES (:uid, 'online', :now) "
            "ON CONFLICT (user_id) DO UPDATE SET status = 'online', last_seen_at = :now"
        ),
        {"uid": user.id, "now": now},
    )
    _record_audit(
        db,
        action="user.login",
        user=user,
        request=request,
        detail={"email": user.email},
    )
    user_role = getattr(user.role, "value", user.role)
    gen = int(user.credential_generation or 0)
    user_id_str = str(user.id)
    await db.commit()
    await login_failed_counter.reset(client_ip)
    return create_access_token(
        user_id_str,
        user_role,
        secret=settings.secret_key,
        expire_minutes=settings.access_token_expire_minutes,
        gen=gen,
    )


async def logout_direct(
    db: AsyncSession,
    *,
    token: str,
    request: Request,
) -> None:
    try:
        claims = decode_access_token(token, secret=settings.secret_key, verify_exp=True)
    except jwt.PyJWTError:
        raise HTTPException(
            status_code=401,
            detail="无效的认证凭据",
            headers={"WWW-Authenticate": "Bearer"},
        ) from None
    jti = claims.get("jti")
    sub = claims.get("sub")
    exp = claims.get("exp")
    if not jti or not sub or not exp:
        raise HTTPException(
            status_code=401,
            detail="无效的认证凭据",
            headers={"WWW-Authenticate": "Bearer"},
        )
    retain_until = datetime.fromtimestamp(float(exp), tz=timezone.utc) + timedelta(
        seconds=REFRESH_GRACE_SECONDS
    )
    await db.execute(
        text(
            "INSERT INTO public.identity_revoked_jtis (jti, expires_at) "
            "VALUES (:jti, :expires_at) ON CONFLICT (jti) DO NOTHING"
        ),
        {"jti": uuid.UUID(str(jti)), "expires_at": retain_until},
    )
    user = (
        await db.execute(select(User).where(User.id == uuid.UUID(str(sub))))
    ).scalar_one_or_none()
    if user is not None:
        now = datetime.now(timezone.utc)
        await db.execute(
            text(
                "UPDATE public.identity_account_presence "
                "SET status = 'offline', last_seen_at = :now "
                "WHERE user_id = :uid"
            ),
            {"uid": user.id, "now": now},
        )
        _record_audit(
            db,
            action="user.logout",
            user=user,
            request=request,
            status_code=204,
            detail={},
        )
    await db.commit()


async def refresh_token_direct(
    db: AsyncSession,
    *,
    token: str,
    request: Request,
) -> str:
    try:
        claims = decode_access_token(
            token, secret=settings.secret_key, verify_exp=False
        )
    except jwt.PyJWTError:
        raise HTTPException(
            status_code=401,
            detail="invalid_token",
            headers={"WWW-Authenticate": "Bearer"},
        ) from None
    jti_raw = claims.get("jti")
    sub_raw = claims.get("sub")
    exp_raw = claims.get("exp")
    gen_raw = claims.get("gen", 0)
    if not jti_raw or not sub_raw or exp_raw is None:
        raise HTTPException(
            status_code=401,
            detail="invalid_token",
            headers={"WWW-Authenticate": "Bearer"},
        )
    try:
        jti_uuid = uuid.UUID(str(jti_raw))
        user_uuid = uuid.UUID(str(sub_raw))
        exp_dt = datetime.fromtimestamp(float(exp_raw), tz=timezone.utc)
        token_gen = int(gen_raw)
    except (ValueError, TypeError):
        raise HTTPException(
            status_code=401,
            detail="invalid_token",
            headers={"WWW-Authenticate": "Bearer"},
        ) from None

    now = datetime.now(timezone.utc)
    if exp_dt + timedelta(seconds=REFRESH_GRACE_SECONDS) <= now:
        raise HTTPException(status_code=401, detail="grace_expired")

    revoked = (
        await db.execute(
            text("SELECT 1 FROM public.identity_revoked_jtis WHERE jti = :jti LIMIT 1"),
            {"jti": jti_uuid},
        )
    ).scalar_one_or_none()
    if revoked is not None:
        raise HTTPException(status_code=401, detail="token_revoked")

    user = (
        await db.execute(select(User).where(User.id == user_uuid))
    ).scalar_one_or_none()
    if user is None or not user.is_active:
        raise HTTPException(status_code=401, detail="user_inactive")
    current_gen = int(user.credential_generation or 0)
    if token_gen != current_gen:
        raise HTTPException(status_code=401, detail="generation_outdated")

    retain_until = exp_dt + timedelta(seconds=REFRESH_GRACE_SECONDS)
    await db.execute(
        text(
            "INSERT INTO public.identity_revoked_jtis (jti, expires_at) "
            "VALUES (:jti, :expires_at) ON CONFLICT (jti) DO NOTHING"
        ),
        {"jti": jti_uuid, "expires_at": retain_until},
    )
    user_role = getattr(user.role, "value", user.role)
    await db.commit()
    return create_access_token(
        str(user.id),
        user_role,
        secret=settings.secret_key,
        expire_minutes=settings.access_token_expire_minutes,
        gen=current_gen,
    )


async def logout_all_direct(
    db: AsyncSession,
    *,
    actor_id: uuid.UUID,
    request: Request,
) -> str:
    try:
        user = (
            await db.execute(
                select(User).where(User.id == actor_id).with_for_update(nowait=True)
            )
        ).scalar_one_or_none()
    except DBAPIError as exc:
        if is_pg_contention_error(exc):
            raise HTTPException(
                status_code=409, detail="账号正在更新，请刷新后重试"
            ) from None
        raise
    if user is None or not user.is_active:
        raise HTTPException(
            status_code=401,
            detail="无效的认证凭据",
            headers={"WWW-Authenticate": "Bearer"},
        )
    new_gen = await retire_account_credentials(db, user.id)
    _record_audit(
        db,
        action="user.logout_all",
        user=user,
        request=request,
        detail={"credential_generation": new_gen},
    )
    user_role = getattr(user.role, "value", user.role)
    user_id_str = str(user.id)
    await db.commit()
    return create_access_token(
        user_id_str,
        user_role,
        secret=settings.secret_key,
        expire_minutes=settings.access_token_expire_minutes,
        gen=new_gen,
    )
