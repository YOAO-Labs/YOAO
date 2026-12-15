"""Direct SQLAlchemy operations for user groups and bulk group assignments."""

from __future__ import annotations

import uuid
from typing import Any

from fastapi import HTTPException, Request
from sqlalchemy import func, or_, select, tuple_, update
from sqlalchemy.exc import DBAPIError, IntegrityError
from sqlalchemy.ext.asyncio import AsyncSession

from app.db.models.group import Group
from app.db.models.project import Project
from app.db.models.project_member import ProjectMember
from app.db.models.user import User
from app.db.pg_errors import is_pg_contention_error, raise_for_pg_contention
from app.services.audit import AuditService
from app.services.identity_contracts import IdentityActorFacts
from app.services.identity_helpers import serialize_user_out


def _serialize_group(group: Group, member_count: int) -> dict[str, Any]:
    return {
        "id": group.id,
        "name": group.name,
        "description": group.description,
        "member_count": int(member_count),
        "created_at": group.created_at,
    }


async def _member_counts_for(
    db: AsyncSession, group_ids: list[uuid.UUID]
) -> dict[uuid.UUID, int]:
    if not group_ids:
        return {}
    rows = (
        await db.execute(
            select(User.group_id, func.count())
            .where(User.group_id.in_(group_ids))
            .group_by(User.group_id)
        )
    ).all()
    return {gid: int(cnt) for gid, cnt in rows if gid is not None}


async def _allowed_group_target_ids(
    db: AsyncSession,
    *,
    actor: IdentityActorFacts,
    target_ids: list[uuid.UUID],
) -> set[uuid.UUID]:
    if not target_ids:
        return set()
    actor_role = getattr(actor.role, "value", actor.role)
    if actor_role == "super_admin":
        rows = (
            await db.execute(select(User.id).where(User.id.in_(target_ids)))
        ).scalars()
        return set(rows)
    if actor_role != "project_admin":
        return set()
    users = (
        (await db.execute(select(User).where(User.id.in_(target_ids)))).scalars().all()
    )
    allowed: set[uuid.UUID] = set()
    needs_workspace: list[uuid.UUID] = []
    for u in users:
        u_role = getattr(u.role, "value", u.role)
        if u.id == actor.id or (u.is_active and u_role == "employee"):
            allowed.add(u.id)
        else:
            needs_workspace.append(u.id)
    if needs_workspace:
        member_ids = (
            await db.execute(
                select(ProjectMember.user_id)
                .join(Project, Project.id == ProjectMember.project_id)
                .where(
                    Project.owner_id == actor.id,
                    ProjectMember.user_id.in_(needs_workspace),
                )
            )
        ).scalars()
        allowed.update(member_ids)
    return allowed


async def list_all_groups(db: AsyncSession) -> list[dict[str, Any]]:
    groups = (
        (await db.execute(select(Group).order_by(Group.name, Group.id))).scalars().all()
    )
    counts = await _member_counts_for(db, [g.id for g in groups])
    return [_serialize_group(g, counts.get(g.id, 0)) for g in groups]


async def query_groups_page(
    db: AsyncSession,
    *,
    limit: int,
    after: tuple[str, uuid.UUID] | None,
    include_total: bool,
    search: str | None,
) -> tuple[list[dict[str, Any]], bool, int | None]:
    filters = []
    if search:
        pattern = f"%{search}%"
        filters.append(or_(Group.name.ilike(pattern), Group.description.ilike(pattern)))
    total = None
    if include_total:
        total = int(
            (
                await db.execute(
                    select(func.count()).select_from(Group).where(*filters)
                )
            ).scalar_one()
        )
    stmt = select(Group).where(*filters)
    if after is not None:
        stmt = stmt.where(tuple_(Group.name, Group.id) > after)
    rows = (
        (await db.execute(stmt.order_by(Group.name, Group.id).limit(limit + 1)))
        .scalars()
        .all()
    )
    has_more = len(rows) > limit
    page = rows[:limit]
    counts = await _member_counts_for(db, [g.id for g in page])
    return [_serialize_group(g, counts.get(g.id, 0)) for g in page], has_more, total


async def _fence_group_manager(
    db: AsyncSession, actor: IdentityActorFacts
) -> IdentityActorFacts:
    """Fence the actor row with FOR KEY SHARE NOWAIT without blocking member updates."""
    try:
        current = (
            await db.execute(
                select(User)
                .where(User.id == actor.id)
                .with_for_update(read=True, key_share=True, nowait=True)
                .execution_options(populate_existing=True)
            )
        ).scalar_one_or_none()
    except DBAPIError as exc:
        raise_for_pg_contention(exc, detail={"reason": "account_busy"})
        raise
    if current is None or not current.is_active:
        raise HTTPException(
            status_code=401,
            detail="无效的认证凭据",
            headers={"WWW-Authenticate": "Bearer"},
        )
    role = getattr(current.role, "value", current.role)
    if role not in ("super_admin", "project_admin"):
        raise HTTPException(status_code=403, detail="当前账号已无管理权限")
    return IdentityActorFacts(
        id=current.id,
        name=current.name,
        email=current.email,
        role=role,
        is_active=current.is_active,
    )


async def create_group_direct(
    db: AsyncSession,
    *,
    actor: IdentityActorFacts,
    request: Request | None,
    name: str,
    description: str | None,
    group_id: uuid.UUID | None = None,
    commit: bool = True,
) -> dict[str, Any]:
    actor = await _fence_group_manager(db, actor)
    clean_name = name.strip()
    if not clean_name:
        raise HTTPException(status_code=400, detail="名称不能为空")
    existing = (
        await db.execute(select(Group.id).where(Group.name == clean_name))
    ).scalar_one_or_none()
    if existing is not None:
        raise HTTPException(status_code=409, detail=f"已存在同名数据组: {clean_name}")
    group = (
        Group(id=group_id, name=clean_name, description=description)
        if group_id is not None
        else Group(name=clean_name, description=description)
    )
    db.add(group)
    try:
        await db.flush()
    except IntegrityError:
        await db.rollback()
        raise HTTPException(
            status_code=409, detail=f"已存在同名数据组: {clean_name}"
        ) from None
    await AuditService.log(
        db,
        actor=actor,
        action="group.create",
        target_type="group",
        target_id=group.id,
        request=request,
        status_code=201,
        detail={"name": clean_name},
    )
    if commit:
        await db.commit()
        await db.refresh(group)
    else:
        await db.flush()
    return _serialize_group(group, 0)


async def update_group_direct(
    db: AsyncSession,
    *,
    actor: IdentityActorFacts,
    request: Request | None,
    group_id: uuid.UUID,
    name: str | None,
    name_present: bool,
    description: str | None,
    description_present: bool,
    commit: bool = True,
) -> dict[str, Any]:
    try:
        group = (
            await db.execute(
                select(Group)
                .where(Group.id == group_id)
                .with_for_update(nowait=True)
                .execution_options(populate_existing=True)
            )
        ).scalar_one_or_none()
    except DBAPIError as exc:
        raise_for_pg_contention(exc, detail={"reason": "group_busy"})
        raise
    if group is None:
        raise HTTPException(status_code=404, detail="数据组不存在")
    actor = await _fence_group_manager(db, actor)

    old_name = group.name
    changed = False
    clean_name = name.strip() if isinstance(name, str) else ""
    if name_present:
        if not clean_name:
            raise HTTPException(status_code=400, detail="名称不能为空")
        if clean_name != old_name:
            conflict = (
                await db.execute(
                    select(Group.id).where(
                        Group.name == clean_name, Group.id != group_id
                    )
                )
            ).scalar_one_or_none()
            if conflict is not None:
                raise HTTPException(status_code=409, detail=f"已存在同名数据组: {name}")
            changed = True
            group.name = clean_name
            try:
                await db.execute(
                    select(User.id)
                    .where(User.group_id == group_id)
                    .order_by(User.id)
                    .with_for_update(key_share=True, nowait=True)
                )
                await db.execute(
                    update(User)
                    .where(User.group_id == group_id)
                    .values(group_name=clean_name)
                )
                await db.flush()
            except IntegrityError:
                await db.rollback()
                raise HTTPException(
                    status_code=409, detail=f"已存在同名数据组: {name}"
                ) from None
            except DBAPIError as exc:
                raise_for_pg_contention(exc, detail={"reason": "group_busy"})
                raise

    if description_present:
        changed = True
        group.description = description

    if changed:
        detail: dict[str, Any] = {
            "name": f"{old_name}→{group.name}" if group.name != old_name else group.name
        }
        if description_present:
            detail["description"] = "updated"
        await AuditService.log(
            db,
            actor=actor,
            action="group.update",
            target_type="group",
            target_id=group.id,
            request=request,
            status_code=200,
            detail=detail,
        )
    if commit:
        await db.commit()
    else:
        await db.flush()
    counts = await _member_counts_for(db, [group.id])
    return _serialize_group(group, counts.get(group.id, 0))


async def delete_group_direct(
    db: AsyncSession,
    *,
    actor: IdentityActorFacts,
    request: Request | None,
    group_id: uuid.UUID,
    commit: bool = True,
) -> None:
    try:
        group = (
            await db.execute(
                select(Group)
                .where(Group.id == group_id)
                .with_for_update(nowait=True)
                .execution_options(populate_existing=True)
            )
        ).scalar_one_or_none()
    except DBAPIError as exc:
        raise_for_pg_contention(exc, detail={"reason": "group_busy"})
        raise
    if group is None:
        raise HTTPException(status_code=404, detail="数据组不存在")
    actor = await _fence_group_manager(db, actor)
    old_name = group.name
    try:
        await db.execute(
            select(User.id)
            .where(User.group_id == group_id)
            .order_by(User.id)
            .with_for_update(key_share=True, nowait=True)
        )
    except DBAPIError as exc:
        raise_for_pg_contention(exc, detail={"reason": "group_busy"})
        raise
    await AuditService.log(
        db,
        actor=actor,
        action="group.delete",
        target_type="group",
        target_id=group.id,
        request=request,
        status_code=204,
        detail={"name": old_name},
    )
    await db.execute(
        update(User)
        .where(User.group_id == group_id)
        .values(group_id=None, group_name=None)
    )
    await db.delete(group)
    if commit:
        await db.commit()
    else:
        await db.flush()


async def assign_user_group_direct(
    db: AsyncSession,
    *,
    actor: IdentityActorFacts,
    request: Request | None,
    target_user_id: uuid.UUID,
    group_id: uuid.UUID | None,
) -> dict[str, Any]:
    group: Group | None = None
    if group_id is not None:
        try:
            group = (
                await db.execute(
                    select(Group)
                    .where(Group.id == group_id)
                    .with_for_update(read=True, nowait=True)
                )
            ).scalar_one_or_none()
        except DBAPIError as exc:
            raise_for_pg_contention(exc, detail={"reason": "group_busy"})
            raise
        if group is None:
            raise HTTPException(status_code=404, detail="数据组不存在")
    actor = await _fence_group_manager(db, actor)
    try:
        target = (
            await db.execute(
                select(User)
                .where(User.id == target_user_id)
                .with_for_update(key_share=True, nowait=True)
                .execution_options(populate_existing=True)
            )
        ).scalar_one_or_none()
    except DBAPIError as exc:
        raise_for_pg_contention(exc, detail="账号正在更新，请刷新后重试")
        raise
    if target is None or not target.is_active:
        raise HTTPException(status_code=404, detail="用户不存在")
    allowed = await _allowed_group_target_ids(
        db, actor=actor, target_ids=[target_user_id]
    )
    if target_user_id not in allowed:
        raise HTTPException(status_code=404, detail="用户不存在")

    old_group_id = target.group_id
    old_group_name = target.group_name
    new_group_name = group.name if group is not None else None
    target.group_id = group_id
    target.group_name = new_group_name
    await AuditService.log(
        db,
        actor=actor,
        action="user.group_change",
        target_type="user",
        target_id=target.id,
        request=request,
        status_code=200,
        detail={
            "email": target.email,
            "old_group_id": str(old_group_id) if old_group_id else None,
            "old_group_name": old_group_name,
            "new_group_id": str(group_id) if group_id else None,
            "new_group_name": new_group_name,
        },
    )
    await db.commit()
    return await serialize_user_out(db, target)


async def preview_bulk_group_assignment_direct(
    db: AsyncSession,
    *,
    actor: IdentityActorFacts,
    user_ids: list[uuid.UUID],
    group_id: uuid.UUID | None,
) -> dict[str, Any]:
    group: Group | None = None
    missing_group = False
    if group_id is not None:
        group = (
            await db.execute(select(Group).where(Group.id == group_id))
        ).scalar_one_or_none()
        missing_group = group is None
    allowed = await _allowed_group_target_ids(db, actor=actor, target_ids=user_ids)
    users_by_id = {
        u.id: u
        for u in (await db.execute(select(User).where(User.id.in_(user_ids))))
        .scalars()
        .all()
    }
    items: list[dict[str, Any]] = []
    applicable = 0
    blocked = 0
    for uid in user_ids:
        target = users_by_id.get(uid)
        if target is None or uid not in allowed:
            blocked += 1
            items.append(
                {
                    "user_id": uid,
                    "email": None,
                    "name": None,
                    "ok": False,
                    "current_group_id": None,
                    "current_group_name": None,
                    "next_group_id": None,
                    "next_group_name": None,
                    "error": "用户不存在或不在管理范围内",
                }
            )
        elif missing_group:
            blocked += 1
            items.append(
                {
                    "user_id": uid,
                    "email": target.email,
                    "name": target.name,
                    "ok": False,
                    "current_group_id": None,
                    "current_group_name": None,
                    "next_group_id": None,
                    "next_group_name": None,
                    "error": "数据组不存在",
                }
            )
        else:
            applicable += 1
            items.append(
                {
                    "user_id": uid,
                    "email": target.email,
                    "name": target.name,
                    "ok": True,
                    "current_group_id": target.group_id,
                    "current_group_name": target.group_name,
                    "next_group_id": group_id,
                    "next_group_name": group.name if group is not None else None,
                    "error": None,
                }
            )
    return {
        "group_id": group_id,
        "group_name": (
            None if missing_group or applicable == 0 or group is None else group.name
        ),
        "items": items,
        "applicable": applicable,
        "blocked": blocked,
    }


async def apply_bulk_group_assignment_direct(
    db: AsyncSession,
    *,
    actor: IdentityActorFacts,
    request: Request | None,
    user_ids: list[uuid.UUID],
    group_id: uuid.UUID | None,
) -> dict[str, Any]:
    group: Group | None = None
    if group_id is not None:
        try:
            group = (
                await db.execute(
                    select(Group)
                    .where(Group.id == group_id)
                    .with_for_update(read=True, nowait=True)
                )
            ).scalar_one_or_none()
        except DBAPIError as exc:
            raise_for_pg_contention(exc, detail={"reason": "group_busy"})
            raise
        if group is None:
            raise HTTPException(status_code=404, detail="数据组不存在")
    actor = await _fence_group_manager(db, actor)
    allowed = await _allowed_group_target_ids(db, actor=actor, target_ids=user_ids)
    items: list[dict[str, Any]] = []
    succeeded = 0
    failed = 0
    new_group_name = group.name if group is not None else None
    for uid in user_ids:
        try:
            async with db.begin_nested():
                target = (
                    await db.execute(
                        select(User)
                        .where(User.id == uid)
                        .with_for_update(key_share=True, nowait=True)
                        .execution_options(populate_existing=True)
                    )
                ).scalar_one_or_none()
                if target is None or uid not in allowed:
                    failed += 1
                    items.append(
                        {
                            "user_id": uid,
                            "ok": False,
                            "retryable": False,
                            "error": "用户不存在或不在管理范围内",
                        }
                    )
                    continue
                old_group_id = target.group_id
                old_group_name = target.group_name
                target.group_id = group_id
                target.group_name = new_group_name
                await AuditService.log(
                    db,
                    actor=actor,
                    action="user.group_change",
                    target_type="user",
                    target_id=target.id,
                    request=request,
                    status_code=200,
                    detail={
                        "email": target.email,
                        "old_group_id": str(old_group_id) if old_group_id else None,
                        "old_group_name": old_group_name,
                        "new_group_id": str(group_id) if group_id else None,
                        "new_group_name": new_group_name,
                    },
                )
            succeeded += 1
            items.append(
                {"user_id": uid, "ok": True, "retryable": False, "error": None}
            )
        except DBAPIError as exc:
            if is_pg_contention_error(exc):
                failed += 1
                items.append(
                    {
                        "user_id": uid,
                        "ok": False,
                        "retryable": True,
                        "error": "账号正在更新，请刷新后重试",
                    }
                )
            else:
                raise
    await db.commit()
    return {"items": items, "succeeded": succeeded, "failed": failed}
