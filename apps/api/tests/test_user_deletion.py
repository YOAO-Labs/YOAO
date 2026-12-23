"""User soft-deletion permissions, self-delete guard, audit logging, and GDPR redaction."""

from __future__ import annotations

import uuid

import pytest
from sqlalchemy import select

from app.db.models.audit_log import AuditLog
from app.db.models.user import User


class TestUserDelete:
    async def test_delete_requires_manager(self, httpx_client, annotator, super_admin):
        """Non-manager cannot delete another user."""
        _, token = annotator
        user, _ = super_admin
        r = await httpx_client.delete(
            f"/api/v1/users/{user.id}",
            headers={"Authorization": f"Bearer {token}"},
        )
        assert r.status_code == 403

    async def test_cannot_delete_self(self, httpx_client, super_admin):
        """User cannot delete themselves."""
        user, token = super_admin
        r = await httpx_client.delete(
            f"/api/v1/users/{user.id}",
            headers={"Authorization": f"Bearer {token}"},
        )
        assert r.status_code == 400

    async def test_delete_without_pending_tasks(
        self, httpx_client, super_admin, db_session
    ):
        """User without pending tasks is soft-deleted and credentials invalidated."""
        _, sa_token = super_admin
        user_data = {
            "id": uuid.uuid4(),
            "email": "temp@test.local",
            "name": "Temp",
            "password_hash": "$2b$12$" + "0" * 53,
            "role": "employee",
            "is_active": True,
        }
        temp = User(**user_data)
        db_session.add(temp)
        await db_session.flush()

        r = await httpx_client.delete(
            f"/api/v1/users/{user_data['id']}",
            headers={"Authorization": f"Bearer {sa_token}"},
        )
        assert r.status_code == 200, r.text
        assert r.json()["is_active"] is False
        assert r.json()["disabled_kind"] == "deleted"
        await db_session.refresh(temp)
        assert temp.is_active is False
        assert temp.disabled_reason == "管理员删除账号"
        assert temp.credential_generation == 1

    async def test_delete_creates_audit_log(
        self, httpx_client, super_admin, db_session
    ):
        """Deleting a user writes a structured user.delete audit log."""
        _, sa_token = super_admin
        uid = uuid.uuid4()
        temp = User(
            id=uid,
            email="todel@test.local",
            name="ToDelete",
            password_hash="$2b$12$" + "0" * 53,
            role="employee",
            is_active=True,
        )
        db_session.add(temp)
        await db_session.flush()

        r = await httpx_client.delete(
            f"/api/v1/users/{uid}",
            headers={"Authorization": f"Bearer {sa_token}"},
        )
        assert r.status_code == 200, r.text

        log = await db_session.scalar(
            select(AuditLog).where(
                AuditLog.action == "user.delete", AuditLog.target_id == str(uid)
            )
        )
        assert log is not None
        assert log.detail_json == {
            "email": "todel@test.local",
            "role": "employee",
            "transferred_to": None,
            "transferred_count": 0,
            "released_locks": 0,
        }


@pytest.mark.asyncio
async def test_delete_user_redacts_audit_email(httpx_client, super_admin, db_session):
    _, sa_token = super_admin

    uid = uuid.uuid4()
    target = User(
        id=uid,
        email="gdpr-target@test.local",
        name="ToRedact",
        password_hash="$2b$12$" + "0" * 53,
        role="employee",
        is_active=True,
    )
    db_session.add(target)
    await db_session.flush()

    for i in range(3):
        db_session.add(
            AuditLog(
                actor_id=uid,
                actor_email="gdpr-target@test.local",
                actor_role="annotator",
                action=f"test.dummy.{i}",
                target_type="task",
                target_id=str(uuid.uuid4()),
            )
        )
    await db_session.flush()

    r = await httpx_client.delete(
        f"/api/v1/users/{uid}",
        headers={"Authorization": f"Bearer {sa_token}"},
    )
    assert r.status_code == 200, r.text

    rows = (
        (
            await db_session.execute(
                select(AuditLog)
                .where(AuditLog.actor_id == uid)
                .where(AuditLog.action.like("test.dummy.%"))
                .execution_options(populate_existing=True)
            )
        )
        .scalars()
        .all()
    )
    assert len(rows) == 3
    for row in rows:
        assert row.actor_email is None
        assert row.actor_role is None
        assert row.actor_id == uid

    delete_audit = (
        await db_session.execute(
            select(AuditLog)
            .where(AuditLog.action == "user.delete")
            .where(AuditLog.target_id == str(uid))
        )
    ).scalar_one_or_none()
    assert delete_audit is not None
    assert (delete_audit.detail_json or {}).get("redacted_audit_rows", 0) == 3
