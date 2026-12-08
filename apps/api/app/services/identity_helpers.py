"""Shared direct-SQLAlchemy helpers for Identity lifecycle and serialization."""

from __future__ import annotations

import uuid
from datetime import datetime, timezone
from typing import Any

from sqlalchemy import func, select, text, update
from sqlalchemy.ext.asyncio import AsyncSession

from app.db.models.api_key import ApiKey
from app.db.models.group import Group
from app.db.models.project import Project
from app.db.models.project_member import ProjectMember
from app.db.models.user import User


async def retire_account_credentials(db: AsyncSession, user_id: uuid.UUID) -> int:
    """Revoke active API keys + password reset tokens and bump credential_generation."""
    now = datetime.now(timezone.utc)
    await db.execute(
        update(ApiKey)
        .where(ApiKey.user_id == user_id, ApiKey.revoked_at.is_(None))
        .values(revoked_at=now)
    )
    await db.execute(
        text(
            "UPDATE public.password_reset_tokens "
            "SET used_at = :now "
            "WHERE user_id = :user_id AND used_at IS NULL"
        ),
        {"now": now, "user_id": user_id},
    )
    generation = (
        await db.execute(
            update(User)
            .where(User.id == user_id)
            .values(credential_generation=User.credential_generation + 1)
            .returning(User.credential_generation)
        )
    ).scalar_one()
    return int(generation)


async def other_unreserved_super_admin_count(
    db: AsyncSession, exclude_user_id: uuid.UUID
) -> int:
    """Count active super_admins (excluding pending deactivation) other than exclude_user_id."""
    count = (
        await db.execute(
            select(func.count())
            .select_from(User)
            .where(
                User.id != exclude_user_id,
                User.role == "super_admin",
                User.is_active.is_(True),
                User.deactivation_scheduled_at.is_(None),
            )
        )
    ).scalar_one()
    return int(count)


async def target_project_ownership_scope(
    db: AsyncSession, *, actor_id: uuid.UUID, target_user_id: uuid.UUID
) -> tuple[bool, bool]:
    """Return (has_projects, all_projects_owned_by_actor) for a target user."""
    owner_ids = (
        (
            await db.execute(
                select(Project.owner_id)
                .join(ProjectMember, ProjectMember.project_id == Project.id)
                .where(ProjectMember.user_id == target_user_id)
            )
        )
        .scalars()
        .all()
    )
    if not owner_ids:
        return False, True
    return True, all(owner_id == actor_id for owner_id in owner_ids)


async def serialize_user_out(db: AsyncSession, user: User) -> dict[str, Any]:
    """Serialize a User ORM row into the UserOut response shape."""
    group_name = user.group_name
    if user.group_id is not None and group_name is None:
        group_name = (
            await db.execute(select(Group.name).where(Group.id == user.group_id))
        ).scalar_one_or_none()
    presence = (
        await db.execute(
            text(
                "SELECT status, last_seen_at "
                "FROM public.identity_account_presence "
                "WHERE user_id = :user_id"
            ),
            {"user_id": user.id},
        )
    ).first()
    status_value = presence[0] if presence and presence[0] else "offline"
    last_seen_at = presence[1] if presence else None
    pref_row = (
        await db.execute(
            text(
                "SELECT preferences "
                "FROM public.identity_user_preferences "
                "WHERE user_id = :user_id"
            ),
            {"user_id": user.id},
        )
    ).scalar_one_or_none()
    return {
        "id": user.id,
        "email": user.email,
        "name": user.name,
        "role": getattr(user.role, "value", user.role),
        "group_name": group_name,
        "group_id": user.group_id,
        "status": status_value if user.is_active else "offline",
        "is_active": user.is_active,
        "disabled_kind": user.disabled_kind,
        "disabled_at": user.disabled_at,
        "disabled_by": user.disabled_by,
        "disabled_reason": user.disabled_reason,
        "email_verified_at": user.email_verified_at,
        "last_login_at": user.last_login_at,
        "last_seen_at": last_seen_at,
        "password_admin_reset_at": user.password_admin_reset_at,
        "deactivation_requested_at": user.deactivation_requested_at,
        "deactivation_scheduled_at": user.deactivation_scheduled_at,
        "preferences": dict(pref_row) if isinstance(pref_row, dict) else {},
        "avatar_ref": user.avatar_ref,
        "created_at": user.created_at,
    }
