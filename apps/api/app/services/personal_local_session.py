"""Personal local user bootstrap and one-time per-launch session exchange.

Invariants:
- YOAO_RUNTIME=desktop NEVER grants personal edition or super_admin by itself.
- Personal edition maintains a single persistent local super_admin user
  reusing ``users.id`` and all business foreign keys.
- Repeated initialization creates zero extra users.
- An existing team or populated database is NEVER auto-converted into a
  personal database or treated as empty.
- Launch bootstrap tokens are short-lived, single-use, HMAC-signed, scoped to
  edition+runtime, and NEVER logged or accepted in URL query parameters.
"""

from __future__ import annotations

import base64
from datetime import datetime, timedelta, timezone
import hashlib
import hmac
import json
import secrets
import uuid

from fastapi import HTTPException, Request, status
from sqlalchemy import select, text
from sqlalchemy.ext.asyncio import AsyncSession

from app.config import resolve_optional_secret, settings
from app.core.security import create_access_token, hash_password
from app.db.enums import UserRole
from app.db.models.audit_log import AuditLog
from app.db.models.user import User
from app.middleware.request_id import request_id_var
from app.services.audit import audit_origin_from_request
from app.services.system_settings_service import SystemSettingsService

PERSONAL_LOCAL_USER_EMAIL = "local@yoao.personal"
PERSONAL_LOCAL_USER_NAME = "本地用户"

_BOOTSTRAP_TOKEN_PREFIX = "yoao_lbt"
_BOOTSTRAP_TOKEN_VERSION = 1
_BOOTSTRAP_TOKEN_PURPOSE = "local_session_bootstrap"
_MAX_CLOCK_SKEW_SECONDS = 30
_MAX_BOOTSTRAP_TTL_SECONDS = 600
_BOOTSTRAP_ADVISORY_LOCK_KEY = 730_211_901

_EPHEMERAL_LAUNCH_SECRET: str | None = None


class PersonalBootstrapError(RuntimeError):
    """Raised when personal local user initialization violates DB/edition guards."""

    def __init__(self, code: str, message: str, *, status_code: int = 409) -> None:
        self.code = code
        self.message = message
        self.status_code = status_code
        super().__init__(message)


def _b64url_encode(raw: bytes) -> str:
    return base64.urlsafe_b64encode(raw).rstrip(b"=").decode("ascii")


def _b64url_decode(encoded: str) -> bytes:
    padding = "=" * (-len(encoded) % 4)
    return base64.urlsafe_b64decode(encoded + padding)


def _resolve_bootstrap_signing_key() -> bytes:
    """Resolve the HMAC key used to sign/verify per-launch bootstrap tokens."""
    global _EPHEMERAL_LAUNCH_SECRET
    configured = resolve_optional_secret(
        settings.local_session_bootstrap_secret,
        settings.local_session_bootstrap_secret_file,
        "LOCAL_SESSION_BOOTSTRAP_SECRET",
    )
    if configured:
        secret = configured
    else:
        if _EPHEMERAL_LAUNCH_SECRET is None:
            _EPHEMERAL_LAUNCH_SECRET = secrets.token_urlsafe(48)
        secret = _EPHEMERAL_LAUNCH_SECRET
    return hashlib.sha256(f"yoao-local-bootstrap-v1:{secret}".encode("utf-8")).digest()


async def _database_has_existing_business_rows(db: AsyncSession) -> bool:
    """Detect populated team/business databases even if the users table is empty."""
    for table in ("projects", "datasets", "groups", "tasks"):
        present = await db.scalar(
            text(f"SELECT EXISTS (SELECT 1 FROM public.{table} LIMIT 1)")
        )
        if present:
            return True
    return False


async def ensure_personal_local_user(
    db: AsyncSession,
    *,
    now: datetime | None = None,
) -> tuple[User, bool]:
    """Ensure the single persistent personal local super_admin user exists.

    Returns ``(user, created)``. Raises :class:`PersonalBootstrapError` if:
    - ``YOAO_EDITION`` is not ``personal``;
    - the database already contains team/other users or non-personal business data;
    - the existing personal local user is inactive or no longer ``super_admin``.
    """
    if settings.yoao_edition != "personal":
        raise PersonalBootstrapError(
            "personal_edition_required",
            "仅个人版支持初始化本地用户",
            status_code=status.HTTP_403_FORBIDDEN,
        )

    await db.execute(
        text("SELECT pg_advisory_xact_lock(:lock_key)"),
        {"lock_key": _BOOTSTRAP_ADVISORY_LOCK_KEY},
    )

    users = list(
        (await db.execute(select(User).order_by(User.created_at.asc(), User.id.asc())))
        .scalars()
        .all()
    )
    if len(users) == 1:
        existing = users[0]
        if (
            existing.email == PERSONAL_LOCAL_USER_EMAIL
            and existing.role == UserRole.SUPER_ADMIN.value
            and existing.is_active
            and existing.account_status == "active"
        ):
            return existing, False
        raise PersonalBootstrapError(
            "team_or_incompatible_database",
            "检测到现有团队或非个人版数据库，拒绝自动转换为个人版或创建额外用户",
            status_code=status.HTTP_409_CONFLICT,
        )

    if len(users) > 1:
        raise PersonalBootstrapError(
            "team_or_incompatible_database",
            "检测到多用户团队数据库，拒绝在个人版下自动初始化本地用户",
            status_code=status.HTTP_409_CONFLICT,
        )

    if await _database_has_existing_business_rows(db):
        raise PersonalBootstrapError(
            "populated_database_without_personal_user",
            "检测到非空业务数据库且缺少个人本地用户，拒绝按空库重新初始化",
            status_code=status.HTTP_409_CONFLICT,
        )

    ts = now or datetime.now(timezone.utc)
    local_user = User(
        id=uuid.uuid4(),
        email=PERSONAL_LOCAL_USER_EMAIL,
        name=PERSONAL_LOCAL_USER_NAME,
        password_hash=hash_password(secrets.token_urlsafe(32)),
        role=UserRole.SUPER_ADMIN.value,
        is_active=True,
        account_status="active",
        email_verified_at=ts,
    )
    db.add(local_user)
    await db.flush()
    return local_user, True


def issue_launch_bootstrap_token(
    *,
    runtime: str | None = None,
    edition: str | None = None,
    ttl_seconds: int | None = None,
    now: datetime | None = None,
) -> str:
    """Mint a short-lived, single-use, HMAC-signed launch bootstrap credential."""
    effective_edition = edition or settings.yoao_edition
    effective_runtime = runtime or settings.yoao_runtime
    ttl = (
        settings.local_session_bootstrap_ttl_seconds
        if ttl_seconds is None
        else int(ttl_seconds)
    )
    if ttl <= 0 or ttl > _MAX_BOOTSTRAP_TTL_SECONDS:
        raise ValueError(
            f"Bootstrap token TTL must be in 1..{_MAX_BOOTSTRAP_TTL_SECONDS}"
        )
    ts = now or datetime.now(timezone.utc)
    iat = int(ts.timestamp())
    payload = {
        "v": _BOOTSTRAP_TOKEN_VERSION,
        "purpose": _BOOTSTRAP_TOKEN_PURPOSE,
        "jti": str(uuid.uuid4()),
        "edition": effective_edition,
        "runtime": effective_runtime,
        "iat": iat,
        "exp": iat + ttl,
    }
    encoded_payload = _b64url_encode(
        json.dumps(payload, separators=(",", ":"), sort_keys=True).encode("utf-8")
    )
    signing_input = f"{_BOOTSTRAP_TOKEN_PREFIX}.{encoded_payload}".encode("ascii")
    sig = hmac.new(
        _resolve_bootstrap_signing_key(), signing_input, hashlib.sha256
    ).digest()
    return f"{_BOOTSTRAP_TOKEN_PREFIX}.{encoded_payload}.{_b64url_encode(sig)}"


def _verify_bootstrap_token_claims(
    bootstrap_token: str,
    *,
    now: datetime,
) -> tuple[uuid.UUID, datetime]:
    parts = (bootstrap_token or "").strip().split(".")
    if len(parts) != 3 or parts[0] != _BOOTSTRAP_TOKEN_PREFIX:
        raise HTTPException(
            status_code=status.HTTP_401_UNAUTHORIZED,
            detail={"code": "bootstrap_token_invalid", "message": "本地启动凭据无效"},
        )
    encoded_payload, encoded_sig = parts[1], parts[2]
    signing_input = f"{_BOOTSTRAP_TOKEN_PREFIX}.{encoded_payload}".encode("ascii")
    expected_sig = hmac.new(
        _resolve_bootstrap_signing_key(), signing_input, hashlib.sha256
    ).digest()
    try:
        provided_sig = _b64url_decode(encoded_sig)
    except Exception:
        raise HTTPException(
            status_code=status.HTTP_401_UNAUTHORIZED,
            detail={"code": "bootstrap_token_invalid", "message": "本地启动凭据无效"},
        ) from None
    if not hmac.compare_digest(expected_sig, provided_sig):
        raise HTTPException(
            status_code=status.HTTP_401_UNAUTHORIZED,
            detail={"code": "bootstrap_token_invalid", "message": "本地启动凭据无效"},
        )

    try:
        payload = json.loads(_b64url_decode(encoded_payload).decode("utf-8"))
    except Exception:
        raise HTTPException(
            status_code=status.HTTP_401_UNAUTHORIZED,
            detail={"code": "bootstrap_token_invalid", "message": "本地启动凭据无效"},
        ) from None
    if not isinstance(payload, dict):
        raise HTTPException(
            status_code=status.HTTP_401_UNAUTHORIZED,
            detail={"code": "bootstrap_token_invalid", "message": "本地启动凭据无效"},
        )
    if (
        payload.get("v") != _BOOTSTRAP_TOKEN_VERSION
        or payload.get("purpose") != _BOOTSTRAP_TOKEN_PURPOSE
    ):
        raise HTTPException(
            status_code=status.HTTP_401_UNAUTHORIZED,
            detail={"code": "bootstrap_token_invalid", "message": "本地启动凭据无效"},
        )
    if (
        payload.get("edition") != settings.yoao_edition
        or payload.get("edition") != "personal"
        or payload.get("runtime") != settings.yoao_runtime
    ):
        raise HTTPException(
            status_code=status.HTTP_401_UNAUTHORIZED,
            detail={
                "code": "bootstrap_token_scope_mismatch",
                "message": "本地启动凭据与当前运行模式不匹配",
            },
        )
    raw_jti = payload.get("jti")
    raw_iat = payload.get("iat")
    raw_exp = payload.get("exp")
    if (
        not isinstance(raw_jti, str)
        or not isinstance(raw_iat, int)
        or isinstance(raw_iat, bool)
        or not isinstance(raw_exp, int)
        or isinstance(raw_exp, bool)
    ):
        raise HTTPException(
            status_code=status.HTTP_401_UNAUTHORIZED,
            detail={"code": "bootstrap_token_invalid", "message": "本地启动凭据无效"},
        )
    try:
        jti = uuid.UUID(raw_jti)
    except ValueError:
        raise HTTPException(
            status_code=status.HTTP_401_UNAUTHORIZED,
            detail={"code": "bootstrap_token_invalid", "message": "本地启动凭据无效"},
        ) from None

    now_ts = int(now.timestamp())
    if raw_exp <= now_ts or raw_iat > now_ts + _MAX_CLOCK_SKEW_SECONDS:
        raise HTTPException(
            status_code=status.HTTP_401_UNAUTHORIZED,
            detail={"code": "bootstrap_token_expired", "message": "本地启动凭据已过期"},
        )
    if raw_exp - raw_iat > _MAX_BOOTSTRAP_TTL_SECONDS:
        raise HTTPException(
            status_code=status.HTTP_401_UNAUTHORIZED,
            detail={"code": "bootstrap_token_invalid", "message": "本地启动凭据无效"},
        )
    return jti, datetime.fromtimestamp(raw_exp, tz=timezone.utc)


async def exchange_launch_bootstrap_token(
    db: AsyncSession,
    *,
    bootstrap_token: str,
    request: Request,
    now: datetime | None = None,
) -> str:
    """Exchange a single-use launch credential for a normal authenticated JWT."""
    if not settings.local_session_enabled:
        raise HTTPException(
            status_code=status.HTTP_403_FORBIDDEN,
            detail={
                "code": "local_session_disabled",
                "message": "当前运行模式未启用本地自动会话",
            },
        )

    ts = now or datetime.now(timezone.utc)
    jti, exp_at = _verify_bootstrap_token_claims(bootstrap_token, now=ts)

    consumed = await db.scalar(
        text(
            "INSERT INTO public.identity_revoked_jtis (jti, expires_at) "
            "VALUES (:jti, :expires_at) ON CONFLICT (jti) DO NOTHING RETURNING jti"
        ),
        {
            "jti": jti,
            "expires_at": exp_at + timedelta(days=1),
        },
    )
    if consumed is None:
        raise HTTPException(
            status_code=status.HTTP_401_UNAUTHORIZED,
            detail={
                "code": "bootstrap_token_replayed",
                "message": "本地启动凭据已被使用，请重新启动应用",
            },
        )

    try:
        user, created = await ensure_personal_local_user(db, now=ts)
    except PersonalBootstrapError as exc:
        await db.rollback()
        raise HTTPException(
            status_code=exc.status_code,
            detail={"code": exc.code, "message": exc.message},
        ) from None

    user.last_login_at = ts
    await db.execute(
        text(
            "INSERT INTO public.identity_account_presence (user_id, status, last_seen_at) "
            "VALUES (:uid, 'online', :now) "
            "ON CONFLICT (user_id) DO UPDATE SET status = 'online', last_seen_at = :now"
        ),
        {"uid": user.id, "now": ts},
    )
    origin = audit_origin_from_request(request)
    db.add(
        AuditLog(
            actor_id=user.id,
            actor_email=user.email,
            actor_role=getattr(user.role, "value", user.role),
            action="auth.local_session_exchange",
            target_type="user",
            target_id=str(user.id),
            method=origin.method,
            path=origin.path,
            status_code=200,
            ip=origin.ip,
            request_id=request_id_var.get() or None,
            detail_json={
                "runtime": settings.yoao_runtime,
                "edition": settings.yoao_edition,
                "user_created": created,
            },
        )
    )
    expire_minutes = await SystemSettingsService.get(db, "access_token_expire_minutes")
    access_token = create_access_token(
        str(user.id),
        user.role,
        expires_delta=timedelta(minutes=expire_minutes),
        gen=user.credential_generation,
    )
    await db.commit()
    return access_token
