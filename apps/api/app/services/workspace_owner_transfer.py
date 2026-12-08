"""Direct SQLAlchemy implementation for project ownership transfer."""

from __future__ import annotations

from dataclasses import dataclass
from datetime import UTC, datetime
import uuid

from fastapi import HTTPException
from sqlalchemy import select
from sqlalchemy.exc import DBAPIError
from sqlalchemy.ext.asyncio import AsyncSession

from app.db.models.project import Project
from app.db.models.user import User

_BUSY_SQLSTATES = frozenset({"55P03", "40001", "40P01"})


@dataclass(frozen=True, slots=True)
class OwnerTransferResult:
    previous_owner_id: uuid.UUID | None
    updated_at: datetime
    changed: bool


@dataclass(frozen=True, slots=True)
class OwnerTransferSuccess:
    operation_id: uuid.UUID
    actor_id: uuid.UUID
    project_id: uuid.UUID
    new_owner_id: uuid.UUID
    data: OwnerTransferResult
    ok: bool = True


def _sqlstate(error: DBAPIError) -> str | None:
    current: BaseException | None = error
    visited: set[int] = set()
    while current is not None and id(current) not in visited:
        visited.add(id(current))
        state = getattr(current, "sqlstate", None) or getattr(current, "pgcode", None)
        if state:
            return str(state)
        current = getattr(current, "orig", None) or current.__cause__
    return None


async def transfer_project_owner(
    db: AsyncSession,
    *,
    actor_id: uuid.UUID,
    project_id: uuid.UUID,
    new_owner_id: uuid.UUID,
) -> OwnerTransferSuccess:
    """Transfer project ownership to an active project_admin account."""
    operation_id = uuid.uuid4()
    account_ids = sorted({actor_id, new_owner_id})
    try:
        rows = (
            (
                await db.execute(
                    select(User)
                    .where(User.id.in_(account_ids))
                    .order_by(User.id.asc())
                    .with_for_update(nowait=True)
                )
            )
            .scalars()
            .all()
        )
    except DBAPIError as error:
        await db.rollback()
        if _sqlstate(error) in _BUSY_SQLSTATES:
            raise HTTPException(
                status_code=409, detail="账号正在更新，请刷新后重试"
            ) from error
        raise

    users = {user.id: user for user in rows}
    actor = users.get(actor_id)
    actor_role = getattr(actor.role, "value", actor.role) if actor is not None else None
    if actor is None or not actor.is_active or actor_role != "super_admin":
        raise HTTPException(status_code=403, detail="当前账号已无管理权限")

    target = users.get(new_owner_id)
    if target is None or not target.is_active:
        raise HTTPException(status_code=404, detail="目标用户不存在")

    try:
        project = (
            await db.execute(
                select(Project)
                .where(Project.id == project_id)
                .with_for_update(nowait=True)
            )
        ).scalar_one_or_none()
    except DBAPIError as error:
        if _sqlstate(error) in _BUSY_SQLSTATES:
            raise HTTPException(
                status_code=409, detail={"reason": "project_busy"}
            ) from error
        raise

    if project is None:
        raise HTTPException(status_code=404, detail="项目不存在")

    target_role = getattr(target.role, "value", target.role)
    if target_role != "project_admin":
        raise HTTPException(status_code=400, detail="仅可转移给 project_admin")

    previous_owner_id = project.owner_id
    changed = previous_owner_id != new_owner_id
    if changed:
        now = datetime.now(UTC)
        project.owner_id = new_owner_id
        project.updated_at = now
        await db.flush()
        updated_at = project.updated_at or now
    else:
        updated_at = project.updated_at

    return OwnerTransferSuccess(
        operation_id=operation_id,
        actor_id=actor_id,
        project_id=project_id,
        new_owner_id=new_owner_id,
        data=OwnerTransferResult(
            previous_owner_id=previous_owner_id,
            updated_at=updated_at,
            changed=changed,
        ),
    )
