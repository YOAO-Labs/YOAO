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


async def serialize_users_batch(
    db: AsyncSession, users: list[User]
) -> list[dict[str, Any]]:
    """Batch-serialize User ORM rows into UserOut dicts without N+1 queries."""
    if not users:
        return []
    user_ids = [u.id for u in users]
    missing_group_ids = [
        u.group_id for u in users if u.group_id is not None and u.group_name is None
    ]
    group_names: dict[uuid.UUID, str] = {}
    if missing_group_ids:
        rows = (
            await db.execute(
                select(Group.id, Group.name).where(Group.id.in_(missing_group_ids))
            )
        ).all()
        group_names = {gid: name for gid, name in rows}
    presence_rows = (
        await db.execute(
            text(
                "SELECT user_id, status, last_seen_at "
                "FROM public.identity_account_presence "
                "WHERE user_id = ANY(:ids)"
            ),
            {"ids": user_ids},
        )
    ).all()
    presence_map = {row[0]: (row[1], row[2]) for row in presence_rows}
    pref_rows = (
        await db.execute(
            text(
                "SELECT user_id, preferences "
                "FROM public.identity_account_preferences "
                "WHERE user_id = ANY(:ids)"
            ),
            {"ids": user_ids},
        )
    ).all()
    pref_map = {
        row[0]: (dict(row[1]) if isinstance(row[1], dict) else {}) for row in pref_rows
    }
    out: list[dict[str, Any]] = []
    for u in users:
        pres = presence_map.get(u.id)
        status_value = pres[0] if pres and pres[0] else "offline"
        last_seen_at = pres[1] if pres else None
        out.append(
            {
                "id": u.id,
                "email": u.email,
                "name": u.name,
                "role": getattr(u.role, "value", u.role),
                "group_name": (
                    u.group_name
                    if u.group_name is not None
                    else (group_names.get(u.group_id) if u.group_id else None)
                ),
                "group_id": u.group_id,
                "status": status_value if u.is_active else "offline",
                "is_active": u.is_active,
                "disabled_kind": u.disabled_kind,
                "disabled_at": u.disabled_at,
                "disabled_by": u.disabled_by,
                "disabled_reason": u.disabled_reason,
                "email_verified_at": u.email_verified_at,
                "last_login_at": u.last_login_at,
                "last_seen_at": last_seen_at,
                "password_admin_reset_at": u.password_admin_reset_at,
                "deactivation_requested_at": u.deactivation_requested_at,
                "deactivation_scheduled_at": u.deactivation_scheduled_at,
                "preferences": pref_map.get(u.id, {}),
                "avatar_ref": u.avatar_ref,
                "created_at": u.created_at,
            }
        )
    return out


async def serialize_user_out(db: AsyncSession, user: User) -> dict[str, Any]:
    """Serialize a User ORM row into the UserOut response shape."""
    return (await serialize_users_batch(db, [user]))[0]
