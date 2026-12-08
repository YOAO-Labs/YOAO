"""Batched direct-SQLAlchemy UserBrief resolution for authorized user IDs."""

from __future__ import annotations

import uuid
from typing import Iterable

from sqlalchemy import select
from sqlalchemy.ext.asyncio import AsyncSession

from app.db.models.project import Project
from app.db.models.project_member import ProjectMember
from app.db.models.user import User
from app.schemas.user import UserBrief


def _avatar_initial(name: str, email: str) -> str:
    source = (name or email or "?").strip()
    return source[:1].upper() if source else "?"


async def _resolve(
    db: AsyncSession,
    user_ids: Iterable[uuid.UUID | str],
    project_id: uuid.UUID | None = None,
) -> dict[str, UserBrief]:
    ids = list({uuid.UUID(str(value)) for value in user_ids if value is not None})
    if not ids:
        return {}
    users = (await db.execute(select(User).where(User.id.in_(ids)))).scalars().all()
    member_roles: dict[uuid.UUID, str] = {}
    project_owner_id: uuid.UUID | None = None
    if project_id is not None:
        rows = (
            await db.execute(
                select(ProjectMember.user_id, ProjectMember.role).where(
                    ProjectMember.project_id == project_id,
                    ProjectMember.user_id.in_(ids),
                )
            )
        ).all()
        member_roles = {uid: getattr(role, "value", role) for uid, role in rows}
        project_owner_id = (
            await db.execute(select(Project.owner_id).where(Project.id == project_id))
        ).scalar_one_or_none()

    out: dict[str, UserBrief] = {}
    for user in users:
        platform_role = getattr(user.role, "value", user.role)
        if project_id is not None:
            if user.id in member_roles:
                role = member_roles[user.id]
            elif project_owner_id == user.id:
                role = platform_role
            else:
                role = platform_role
        else:
            role = platform_role
        out[str(user.id)] = UserBrief(
            id=user.id,
            name=user.name,
            email=user.email,
            role=role,
            avatar_initial=_avatar_initial(user.name, user.email),
            avatar_ref=user.avatar_ref,
        )
    return out


async def resolve_briefs(
    db: AsyncSession,
    user_ids: Iterable[uuid.UUID | str],
) -> dict[str, UserBrief]:
    return await _resolve(db, user_ids)


async def resolve_briefs_with_project_role(
    db: AsyncSession,
    project_id: uuid.UUID,
    user_ids: Iterable[uuid.UUID | str],
) -> dict[str, UserBrief]:
    return await _resolve(db, user_ids, project_id)
