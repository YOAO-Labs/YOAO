"""Direct SQLAlchemy reads for project member directory and @mention candidates."""

from __future__ import annotations

import uuid
from typing import Any

from fastapi import HTTPException
from sqlalchemy import select
from sqlalchemy.ext.asyncio import AsyncSession

from app.db.models.project import Project
from app.db.models.project_member import ProjectMember
from app.db.models.user import User


async def _require_accessible_project(
    db: AsyncSession, *, actor_id: uuid.UUID, project_id: uuid.UUID
) -> Project:
    actor = (
        await db.execute(select(User).where(User.id == actor_id))
    ).scalar_one_or_none()
    if actor is None or not actor.is_active:
        raise HTTPException(
            status_code=401,
            detail="无效的认证凭据",
            headers={"WWW-Authenticate": "Bearer"},
        )
    project = (
        await db.execute(select(Project).where(Project.id == project_id))
    ).scalar_one_or_none()
    if project is None:
        raise HTTPException(status_code=404, detail="项目不存在")

    actor_role = getattr(actor.role, "value", actor.role)
    if actor_role == "super_admin" or project.owner_id == actor_id:
        return project

    member_id = (
        await db.execute(
            select(ProjectMember.id).where(
                ProjectMember.project_id == project_id,
                ProjectMember.user_id == actor_id,
            )
        )
    ).scalar_one_or_none()
    if member_id is None:
        raise HTTPException(status_code=403, detail="无权访问此项目")
    return project


async def execute_directory_query(
    db: AsyncSession,
    *,
    operation: str,
    actor_id: uuid.UUID,
    target_id: uuid.UUID,
) -> list[dict[str, Any]]:
    project = await _require_accessible_project(
        db, actor_id=actor_id, project_id=target_id
    )

    if operation == "list_members":
        rows = (
            await db.execute(
                select(ProjectMember, User)
                .join(User, User.id == ProjectMember.user_id)
                .where(ProjectMember.project_id == project.id)
                .order_by(ProjectMember.assigned_at.asc(), ProjectMember.id.asc())
            )
        ).all()
        return [
            {
                "id": member.id,
                "user_id": member.user_id,
                "user_name": user.name,
                "user_email": user.email,
                "role": getattr(member.role, "value", member.role),
                "platform_role": getattr(user.role, "value", user.role),
                "version": member.version,
                "assigned_at": member.assigned_at,
                "updated_at": member.updated_at,
                "avatar_ref": user.avatar_ref,
            }
            for member, user in rows
        ]

    if operation == "mention_candidates":
        seen: set[uuid.UUID] = set()
        result: list[dict[str, Any]] = []

        def add(user_id: uuid.UUID, name: str, email: str, kind: str) -> None:
            if user_id in seen:
                return
            seen.add(user_id)
            result.append(
                {
                    "user_id": user_id,
                    "user_name": name,
                    "user_email": email,
                    "kind": kind,
                }
            )

        if project.owner_id is not None:
            owner = (
                await db.execute(
                    select(User).where(
                        User.id == project.owner_id, User.is_active.is_(True)
                    )
                )
            ).scalar_one_or_none()
            if owner is not None:
                add(owner.id, owner.name, owner.email, "owner")

        superadmins = (
            await db.execute(
                select(User)
                .where(User.role == "super_admin", User.is_active.is_(True))
                .order_by(User.name.asc(), User.id.asc())
            )
        ).scalars()
        for account in superadmins:
            add(account.id, account.name, account.email, "super_admin")

        members = (
            await db.execute(
                select(User)
                .join(ProjectMember, ProjectMember.user_id == User.id)
                .where(
                    ProjectMember.project_id == project.id,
                    User.is_active.is_(True),
                )
                .order_by(ProjectMember.assigned_at.asc(), User.id.asc())
            )
        ).scalars()
        for user in members:
            add(user.id, user.name, user.email, "member")
        return result

    raise HTTPException(status_code=400, detail=f"未知目录查询操作: {operation}")
