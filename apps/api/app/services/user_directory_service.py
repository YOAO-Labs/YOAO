"""Direct SQLAlchemy user directory reads, stats, cursor pagination, and export."""

from __future__ import annotations

import uuid
from datetime import datetime, timedelta, timezone
from typing import Any

from fastapi import Request
from sqlalchemy import func, or_, select, text
from sqlalchemy.ext.asyncio import AsyncSession

from app.core.cursor import keyset_after
from app.db.models.project import Project
from app.db.models.project_member import ProjectMember
from app.db.models.user import User
from app.middleware.request_id import request_id_var
from app.services.audit import AuditAction, AuditService
from app.services.identity_contracts import IdentityActorFacts
from app.services.identity_helpers import serialize_users_batch


def _directory_conditions(
    *,
    actor: IdentityActorFacts,
    status_filter: str,
    project_id: uuid.UUID | None,
    group_id: uuid.UUID | None,
    role: str | None,
    search: str | None,
    allow_all_employees_for_pa: bool = False,
) -> list[Any]:
    conds: list[Any] = []
    if status_filter == "active":
        conds.append(User.is_active.is_(True))
    elif status_filter == "inactive":
        conds.append(User.is_active.is_(False))

    actor_role = getattr(actor.role, "value", actor.role)
    if actor_role == "project_admin":
        if not (allow_all_employees_for_pa and role == "employee"):
            managed_member_ids = (
                select(ProjectMember.user_id)
                .join(Project, Project.id == ProjectMember.project_id)
                .where(Project.owner_id == actor.id)
            )
            conds.append(or_(User.id == actor.id, User.id.in_(managed_member_ids)))
    elif project_id is not None:
        project_member_ids = select(ProjectMember.user_id).where(
            ProjectMember.project_id == project_id
        )
        conds.append(User.id.in_(project_member_ids))

    if group_id is not None:
        conds.append(User.group_id == group_id)
    if role:
        conds.append(User.role == role)
    if search:
        pattern = f"%{search}%"
        conds.append(or_(User.name.ilike(pattern), User.email.ilike(pattern)))
    return conds


async def user_directory_stats_direct(
    db: AsyncSession,
    *,
    actor: IdentityActorFacts,
    status_filter: str,
    project_id: uuid.UUID | None,
    group_id: uuid.UUID | None,
    role: str | None,
    search: str | None,
) -> dict[str, int]:
    conds = _directory_conditions(
        actor=actor,
        status_filter=status_filter,
        project_id=project_id,
        group_id=group_id,
        role=role,
        search=search,
    )
    user_rows = (
        await db.execute(
            select(User.id, User.is_active, User.last_login_at).where(*conds)
        )
    ).all()
    if not user_rows:
        return {"total": 0, "online": 0, "weekly_active": 0}
    ids = [row[0] for row in user_rows]
    presence_rows = (
        await db.execute(
            text(
                "SELECT user_id, status, last_seen_at "
                "FROM public.identity_account_presence "
                "WHERE user_id = ANY(:ids)"
            ),
            {"ids": ids},
        )
    ).all()
    presence_map = {row[0]: (row[1], row[2]) for row in presence_rows}
    week_ago = datetime.now(timezone.utc) - timedelta(days=7)
    online = 0
    weekly_active = 0
    for uid, is_active, last_login_at in user_rows:
        pres = presence_map.get(uid)
        if is_active and pres and pres[0] == "online":
            online += 1
        last_seen_at = pres[1] if pres else None
        if (last_login_at is not None and last_login_at >= week_ago) or (
            last_seen_at is not None and last_seen_at >= week_ago
        ):
            weekly_active += 1
    return {"total": len(user_rows), "online": online, "weekly_active": weekly_active}


async def query_users_direct(
    db: AsyncSession,
    *,
    actor: IdentityActorFacts,
    limit: int,
    after: tuple[datetime, uuid.UUID] | None,
    include_total: bool,
    status_filter: str,
    project_id: uuid.UUID | None,
    group_id: uuid.UUID | None,
    role: str | None,
    search: str | None,
) -> tuple[list[dict[str, Any]], bool, int | None]:
    conds = _directory_conditions(
        actor=actor,
        status_filter=status_filter,
        project_id=project_id,
        group_id=group_id,
        role=role,
        search=search,
    )
    total = None
    if include_total:
        total = int(
            (
                await db.execute(select(func.count()).select_from(User).where(*conds))
            ).scalar_one()
        )
    stmt = select(User).where(*conds)
    if after is not None:
        cur_ts, cur_id = after
        stmt = stmt.where(
            keyset_after(
                [(User.created_at, cur_ts, "desc", False)],
                User.id,
                cur_id,
                tie_direction="desc",
            )
        )
    rows = (
        (
            await db.execute(
                stmt.order_by(User.created_at.desc(), User.id.desc()).limit(limit + 1)
            )
        )
        .scalars()
        .all()
    )
    has_more = len(rows) > limit
    page = rows[:limit]
    items = await serialize_users_batch(db, list(page))
    return items, has_more, total


async def list_users_direct(
    db: AsyncSession,
    *,
    actor: IdentityActorFacts,
    status_filter: str,
    project_id: uuid.UUID | None,
    role: str | None,
) -> list[dict[str, Any]]:
    conds = _directory_conditions(
        actor=actor,
        status_filter=status_filter,
        project_id=project_id,
        group_id=None,
        role=role,
        search=None,
        allow_all_employees_for_pa=True,
    )
    rows = (
        (
            await db.execute(
                select(User)
                .where(*conds)
                .order_by(User.created_at.desc(), User.id.desc())
            )
        )
        .scalars()
        .all()
    )
    return await serialize_users_batch(db, list(rows))


async def export_users_direct(
    db: AsyncSession,
    *,
    actor: IdentityActorFacts,
    request: Request,
    fmt: str,
    status_filter: str,
    project_id: uuid.UUID | None,
    group_id: uuid.UUID | None,
    role: str | None,
    search: str | None,
) -> dict[str, Any]:
    conds = _directory_conditions(
        actor=actor,
        status_filter=status_filter,
        project_id=project_id,
        group_id=group_id,
        role=role,
        search=search,
    )
    rows = (
        (
            await db.execute(
                select(User)
                .where(*conds)
                .order_by(User.created_at.desc(), User.id.desc())
            )
        )
        .scalars()
        .all()
    )
    users = await serialize_users_batch(db, list(rows))
    exported_at = datetime.now(timezone.utc)
    rid = request_id_var.get() or None
    await AuditService.log(
        db,
        actor=actor,
        action=AuditAction.USER_EXPORT,
        target_type="users",
        request=request,
        status_code=200,
        detail={"format": fmt, "count": len(users)},
    )
    await db.commit()
    return {
        "users": users,
        "exported_at": exported_at,
        "exported_by": actor.email,
        "request_id": rid,
    }
