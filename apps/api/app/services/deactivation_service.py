"""Direct SQLAlchemy service for self-deactivation requests and due processing."""

from __future__ import annotations

import uuid
from datetime import datetime, timedelta, timezone
from typing import Any

from fastapi import HTTPException, Request
from sqlalchemy import select, text
from sqlalchemy.exc import DBAPIError
from sqlalchemy.ext.asyncio import AsyncSession

from app.db.models.audit_log import AuditLog
from app.db.models.user import User
from app.db.pg_errors import is_pg_contention_error
from app.middleware.request_id import request_id_var
from app.services.audit import audit_origin_from_request
from app.services.identity_contracts import IdentityActorFacts
from app.services.identity_helpers import (
    other_unreserved_super_admin_count,
    retire_account_credentials,
    serialize_user_out,
)

_COOLDOWN_DAYS = 7


async def request_self_deactivation_direct(
    db: AsyncSession,
    actor: IdentityActorFacts,
    reason: str | None,
    request: Request,
) -> dict[str, Any]:
    try:
        user = (
            await db.execute(
                select(User).where(User.id == actor.id).with_for_update(nowait=True)
            )
        ).scalar_one_or_none()
    except DBAPIError as exc:
        if is_pg_contention_error(exc):
            raise HTTPException(
                status_code=409, detail="账号正在更新，请刷新后重试"
            ) from None
        raise
    if user is None or not user.is_active:
        raise HTTPException(status_code=401, detail="无效的认证凭据")
    if user.deactivation_scheduled_at is not None:
        raise HTTPException(
            status_code=409, detail="您已提交注销申请，当前正处于冷静期"
        )

    user_role = getattr(user.role, "value", user.role)
    if user_role == "super_admin":
        other = await other_unreserved_super_admin_count(db, user.id)
        if other == 0:
            raise HTTPException(
                status_code=400, detail="不能注销最后一名超级管理员账号"
            )

    now = datetime.now(timezone.utc)
    scheduled_at = now + timedelta(days=_COOLDOWN_DAYS)
    clean_reason = (reason or "").strip()[:500] or None

    user.account_status = "pending_deactivation"
    user.deactivation_requested_at = now
    user.deactivation_scheduled_at = scheduled_at
    user.deactivation_reason = clean_reason
    user.updated_at = now

    await db.execute(
        text(
            "INSERT INTO public.identity_deactivation_requests "
            "(request_id, user_id, requested_at, scheduled_at, state, origin) "
            "VALUES (:req_id, :uid, :now, :scheduled, 'pending', 'native')"
        ),
        {
            "req_id": uuid.uuid4(),
            "uid": user.id,
            "now": now,
            "scheduled": scheduled_at,
        },
    )

    origin = audit_origin_from_request(request)
    db.add(
        AuditLog(
            actor_id=user.id,
            actor_email=user.email,
            actor_role=user_role,
            action="user.deactivation_request",
            target_type="user",
            target_id=str(user.id),
            method=origin.method,
            path=origin.path,
            status_code=200,
            ip=origin.ip,
            request_id=request_id_var.get() or None,
            detail_json={
                "scheduled_at": scheduled_at.isoformat(),
                "reason_present": bool(clean_reason),
            },
        )
    )
    out = await serialize_user_out(db, user)
    await db.commit()
    return out


async def cancel_self_deactivation_direct(
    db: AsyncSession,
    actor: IdentityActorFacts,
    request: Request,
) -> dict[str, Any]:
    try:
        user = (
            await db.execute(
                select(User).where(User.id == actor.id).with_for_update(nowait=True)
            )
        ).scalar_one_or_none()
    except DBAPIError as exc:
        if is_pg_contention_error(exc):
            raise HTTPException(
                status_code=409, detail="账号正在更新，请刷新后重试"
            ) from None
        raise
    if user is None or not user.is_active:
        raise HTTPException(status_code=401, detail="无效的认证凭据")
    if user.deactivation_scheduled_at is None:
        raise HTTPException(status_code=400, detail="当前没有待执行的注销申请")

    now = datetime.now(timezone.utc)
    user.account_status = "active"
    user.deactivation_requested_at = None
    user.deactivation_scheduled_at = None
    user.deactivation_reason = None
    user.updated_at = now

    await db.execute(
        text(
            "UPDATE public.identity_deactivation_requests "
            "SET state = 'cancelled', updated_at = :now "
            "WHERE user_id = :uid AND state = 'pending'"
        ),
        {"now": now, "uid": user.id},
    )

    user_role = getattr(user.role, "value", user.role)
    origin = audit_origin_from_request(request)
    db.add(
        AuditLog(
            actor_id=user.id,
            actor_email=user.email,
            actor_role=user_role,
            action="user.deactivation_cancel",
            target_type="user",
            target_id=str(user.id),
            method=origin.method,
            path=origin.path,
            status_code=200,
            ip=origin.ip,
            request_id=request_id_var.get() or None,
            detail_json={},
        )
    )
    out = await serialize_user_out(db, user)
    await db.commit()
    return out


async def process_due_deactivations_direct(
    db: AsyncSession, *, limit: int = 256
) -> tuple[int, int]:
    now = datetime.now(timezone.utc)
    users = list(
        (
            await db.execute(
                select(User)
                .where(
                    User.is_active.is_(True),
                    User.deactivation_scheduled_at.is_not(None),
                    User.deactivation_scheduled_at <= now,
                )
                .order_by(User.deactivation_scheduled_at, User.id)
                .limit(limit)
                .with_for_update(skip_locked=True)
            )
        )
        .scalars()
        .all()
    )
    processed = 0
    blocked = 0
    for user in users:
        user_role = getattr(user.role, "value", user.role)
        if user_role == "super_admin":
            other = await other_unreserved_super_admin_count(db, user.id)
            if other == 0:
                blocked += 1
                continue
        user.is_active = False
        user.account_status = "disabled"
        user.disabled_kind = "manual"
        user.disabled_at = now
        user.disabled_by = user.id
        user.disabled_reason = user.deactivation_reason or "自助注销到期"
        user.deactivation_requested_at = None
        user.deactivation_scheduled_at = None
        user.deactivation_reason = None
        user.updated_at = now

        await db.execute(
            text(
                "UPDATE public.identity_deactivation_requests "
                "SET state = 'completed', updated_at = :now "
                "WHERE user_id = :uid AND state = 'pending'"
            ),
            {"now": now, "uid": user.id},
        )
        await retire_account_credentials(db, user.id)
        db.add(
            AuditLog(
                actor_id=user.id,
                actor_email=user.email,
                actor_role=user_role,
                action="user.deactivation_complete",
                target_type="user",
                target_id=str(user.id),
                method="WORKER",
                path="celery:process_deactivation_requests",
                status_code=200,
                ip=None,
                request_id=None,
                detail_json={},
            )
        )
        processed += 1
    await db.commit()
    return processed, blocked
