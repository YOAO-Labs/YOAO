"""Direct SQLAlchemy service for login, logout, refresh, and logout-all."""

from __future__ import annotations

import uuid
from datetime import datetime, timedelta, timezone
from typing import Any

from fastapi import HTTPException, Request
from jose import JWTError
from sqlalchemy import select, text
from sqlalchemy.exc import DBAPIError
from sqlalchemy.ext.asyncio import AsyncSession

from app.core.security import create_access_token, decode_access_token, verify_password
from app.db.models.audit_log import AuditLog
from app.db.models.user import User
from app.db.pg_errors import is_pg_contention_error
from app.middleware.request_id import request_id_var
from app.modules.identity.authenticator import CredentialDecodeFailure
from app.modules.identity.contract import (
    REFRESH_GRACE_SECONDS,
    IdentityFailure,
    IdentityUnavailable,
)
from app.services import login_failed_counter
from app.services.system_settings_service import SystemSettingsService
from app.services.audit import AuditAction, AuditService, audit_origin_from_request
from app.services.identity_contracts import IdentityGatewayUnavailable
from app.services.identity_gateway import get_identity_gateway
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
        window_seconds = await SystemSettingsService.get(
            db, "login_failed_window_seconds"
        )
        failed = await login_failed_counter.increment(
            client_ip, window_seconds=window_seconds
        )
        await AuditService.log(
            db,
            actor=None,
            action=AuditAction.AUTH_LOGIN,
            target_type="user",
            target_id=normalized[:64],
            status_code=401,
            request=request,
            detail={
                "email": normalized,
                "result": "invalid_credentials",
                "user_agent": request.headers.get("user-agent", "")[:256],
                "ip_failed_count": failed,
            },
        )
        await db.commit()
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
    require_verification = await SystemSettingsService.get(
        db, "require_email_verification"
    )
    if require_verification and user.email_verified_at is None:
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
        action=AuditAction.AUTH_LOGIN.value,
        user=user,
        request=request,
        detail={"email": user.email, "result": "success"},
    )
    expire_minutes = await SystemSettingsService.get(db, "access_token_expire_minutes")
    token = create_access_token(
        str(user.id),
        user.role,
        expires_delta=timedelta(minutes=expire_minutes),
        gen=user.credential_generation,
    )
    await db.commit()
    await login_failed_counter.reset(client_ip)
    return token


async def _lock_session_user(
    db: AsyncSession, actor_id: uuid.UUID, *, read: bool = False
) -> User | None:
    try:
        return await db.scalar(
            select(User)
            .where(User.id == actor_id)
            .with_for_update(nowait=True, read=read)
            .execution_options(populate_existing=True)
        )
    except DBAPIError as exc:
        if is_pg_contention_error(exc):
            raise HTTPException(
                status_code=409, detail="账号正在更新，请刷新后重试"
            ) from None
        raise


async def logout_direct(
    db: AsyncSession,
    *,
    token: str,
    request: Request,
) -> None:
    try:
        claims = decode_access_token(token)
    except JWTError:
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
    user = await _lock_session_user(db, uuid.UUID(sub))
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
        authenticator = get_identity_gateway().embedded_authenticator(db)
        verified = await authenticator.authenticate_bound(token, for_refresh=True)
    except CredentialDecodeFailure as exc:
        raise HTTPException(
            status_code=401,
            detail=exc.reason,
            headers={"WWW-Authenticate": "Bearer"}
            if exc.reason == "invalid_token"
            else None,
        ) from None
    except IdentityFailure as exc:
        if exc.code == "credential_busy":
            raise HTTPException(status_code=503, detail=exc.code) from None
        reason = {
            "credential_invalid": "user_inactive",
            "credential_revoked": "token_revoked",
            "token_expired": "grace_expired",
        }.get(exc.code, exc.code)
        raise HTTPException(status_code=401, detail=reason) from None
    except (IdentityGatewayUnavailable, IdentityUnavailable):
        raise HTTPException(status_code=503, detail="identity_unavailable") from None

    principal = verified.principal
    assert principal.expires_at is not None and principal.generation is not None
    user = await _lock_session_user(db, principal.actor_id, read=True)
    if user is None or not user.is_active:
        raise HTTPException(status_code=401, detail="user_inactive")
    if user.credential_generation != principal.generation:
        raise HTTPException(status_code=401, detail="generation_outdated")
    revoked = await db.scalar(
        text(
            "INSERT INTO public.identity_revoked_jtis (jti, expires_at) "
            "VALUES (:jti, :expires_at) ON CONFLICT (jti) DO NOTHING RETURNING jti"
        ),
        {
            "jti": principal.credential_id,
            "expires_at": principal.expires_at
            + timedelta(seconds=REFRESH_GRACE_SECONDS),
        },
    )
    if revoked is None:
        raise HTTPException(status_code=401, detail="token_revoked")
    expire_minutes = await SystemSettingsService.get(db, "access_token_expire_minutes")
    replacement = create_access_token(
        str(user.id),
        user.role,
        expires_delta=timedelta(minutes=expire_minutes),
        gen=user.credential_generation,
    )
    await db.commit()
    return replacement


async def logout_all_direct(
    db: AsyncSession,
    *,
    actor_id: uuid.UUID,
    request: Request,
) -> str:
    user = await _lock_session_user(db, actor_id)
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
    expire_minutes = await SystemSettingsService.get(db, "access_token_expire_minutes")
    token = create_access_token(
        str(user.id),
        user.role,
        expires_delta=timedelta(minutes=expire_minutes),
        gen=new_gen,
    )
    await db.commit()
    return token
