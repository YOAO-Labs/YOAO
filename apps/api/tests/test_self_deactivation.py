"""自助注销冷静期 + Celery beat 处理路径验证。"""

from __future__ import annotations

from datetime import datetime, timedelta, timezone
import uuid

import pytest
from sqlalchemy import select, update
from sqlalchemy.ext.asyncio import AsyncSession

from app.db.enums import UserRole
from app.db.models.audit_log import AuditLog
from app.db.models.user import User
from app.modules.identity.deactivation_contract import decode_deactivation_due_request
from app.services.identity_deactivation_data import IdentityDeactivationDueData


pytestmark = pytest.mark.asyncio


async def test_request_sets_scheduled_7d_out(
    httpx_client, annotator, db_session: AsyncSession
):
    user, token = annotator
    res = await httpx_client.post(
        "/api/v1/auth/me/deactivation-request",
        headers={"Authorization": f"Bearer {token}"},
        json={"reason": "我不需要这个账号了"},
    )
    assert res.status_code == 200, res.text
    body = res.json()
    assert body["deactivation_requested_at"] is not None
    assert body["deactivation_scheduled_at"] is not None

    refreshed = await db_session.get(User, user.id)
    await db_session.refresh(refreshed)
    assert refreshed.deactivation_reason == "我不需要这个账号了"
    delta = refreshed.deactivation_scheduled_at - refreshed.deactivation_requested_at
    assert timedelta(days=6, hours=12) < delta < timedelta(days=7, hours=12)


async def test_double_request_returns_400(httpx_client, annotator):
    _, token = annotator
    headers = {"Authorization": f"Bearer {token}"}
    r1 = await httpx_client.post(
        "/api/v1/auth/me/deactivation-request", headers=headers, json={}
    )
    assert r1.status_code == 200
    r2 = await httpx_client.post(
        "/api/v1/auth/me/deactivation-request", headers=headers, json={}
    )
    assert r2.status_code == 400


async def test_cancel_clears_fields(httpx_client, annotator, db_session: AsyncSession):
    user, token = annotator
    headers = {"Authorization": f"Bearer {token}"}
    await httpx_client.post(
        "/api/v1/auth/me/deactivation-request", headers=headers, json={"reason": "test"}
    )
    res = await httpx_client.delete(
        "/api/v1/auth/me/deactivation-request", headers=headers
    )
    assert res.status_code == 200
    refreshed = await db_session.get(User, user.id)
    await db_session.refresh(refreshed)
    assert refreshed.deactivation_requested_at is None
    assert refreshed.deactivation_scheduled_at is None
    assert refreshed.deactivation_reason is None


async def test_last_super_admin_cannot_self_deactivate(
    httpx_client, super_admin, db_session: AsyncSession
):
    user, token = super_admin
    await db_session.execute(
        update(User)
        .where(
            User.role == UserRole.SUPER_ADMIN.value,
            User.id != user.id,
            User.is_active.is_(True),
        )
        .values(is_active=False)
    )
    await db_session.flush()

    res = await httpx_client.post(
        "/api/v1/auth/me/deactivation-request",
        headers={"Authorization": f"Bearer {token}"},
        json={},
    )
    assert res.status_code == 400


async def test_execute_due_processes_overdue_users(db_session: AsyncSession, annotator):
    """The operator adopts an existing pending request and commits its deletion."""
    user, _ = annotator
    user.deactivation_requested_at = datetime.now(timezone.utc) - timedelta(days=8)
    user.deactivation_reason = "stale"
    user.deactivation_scheduled_at = datetime.now(timezone.utc) - timedelta(seconds=10)
    await db_session.flush()

    result = await IdentityDeactivationDueData(db_session).process_due_deactivations(
        decode_deactivation_due_request(
            {
                "schema": "aap-identity-deactivation-due/v1",
                "operation_id": str(uuid.uuid4()),
                "limit": 256,
            }
        )
    )
    assert result.processed == 1

    refreshed = await db_session.get(User, user.id)
    await db_session.refresh(refreshed)
    assert refreshed.is_active is False
    assert refreshed.deactivation_scheduled_at is None
    assert refreshed.deactivation_requested_at is None

    rows = (
        (
            await db_session.execute(
                select(AuditLog)
                .where(AuditLog.action == "user.deactivation_approve")
                .where(AuditLog.target_id == str(user.id))
            )
        )
        .scalars()
        .all()
    )
    assert len(rows) >= 1


async def test_execute_due_skips_not_yet_due(db_session: AsyncSession, annotator):
    """scheduled_at 还在未来 → 不处理。"""
    user, _ = annotator
    user.deactivation_requested_at = datetime.now(timezone.utc)
    user.deactivation_scheduled_at = datetime.now(timezone.utc) + timedelta(days=3)
    await db_session.flush()

    result = await IdentityDeactivationDueData(db_session).process_due_deactivations(
        decode_deactivation_due_request(
            {
                "schema": "aap-identity-deactivation-due/v1",
                "operation_id": str(uuid.uuid4()),
                "limit": 256,
            }
        )
    )
    assert result.processed == 0
    refreshed = await db_session.get(User, user.id)
    await db_session.refresh(refreshed)
    assert refreshed.is_active is True


async def test_admin_suspend_and_reactivate_clears_pending_self_deactivation(
    httpx_client, super_admin, annotator, db_session: AsyncSession
):
    from sqlalchemy import text

    _, admin_token = super_admin
    user, user_token = annotator
    req = await httpx_client.post(
        "/api/v1/auth/me/deactivation-request",
        headers={"Authorization": f"Bearer {user_token}"},
        json={"reason": "leave"},
    )
    assert req.status_code == 200, req.text

    suspend = await httpx_client.post(
        f"/api/v1/users/{user.id}/deactivate",
        headers={"Authorization": f"Bearer {admin_token}"},
    )
    assert suspend.status_code == 200, suspend.text

    refreshed = await db_session.get(User, user.id)
    await db_session.refresh(refreshed)
    assert refreshed.is_active is False
    assert refreshed.deactivation_requested_at is None
    assert refreshed.deactivation_scheduled_at is None
    assert refreshed.deactivation_reason is None
    req_states = (
        (
            await db_session.execute(
                text(
                    "SELECT state FROM public.identity_deactivation_requests "
                    "WHERE user_id = :uid"
                ),
                {"uid": user.id},
            )
        )
        .scalars()
        .all()
    )
    assert req_states and set(req_states) == {"cancelled"}

    reactivate = await httpx_client.post(
        f"/api/v1/users/{user.id}/reactivate",
        headers={"Authorization": f"Bearer {admin_token}"},
        json={},
    )
    assert reactivate.status_code == 200, reactivate.text

    result = await IdentityDeactivationDueData(db_session).process_due_deactivations(
        decode_deactivation_due_request(
            {
                "schema": "aap-identity-deactivation-due/v1",
                "operation_id": str(uuid.uuid4()),
                "limit": 256,
            }
        )
    )
    assert result.processed == 0
    await db_session.refresh(refreshed)
    assert refreshed.is_active is True
    assert refreshed.disabled_kind is None


async def test_execute_due_retires_account_credentials_and_api_keys(
    db_session: AsyncSession, annotator
):
    from app.db.models.api_key import ApiKey

    user, _ = annotator
    initial_generation = user.credential_generation
    key = ApiKey(
        user_id=user.id,
        name="due-deactivation-key",
        key_prefix="ak_due",
        key_hash="h" * 64,
        scopes=["annotations:read"],
    )
    db_session.add(key)
    user.deactivation_requested_at = datetime.now(timezone.utc) - timedelta(days=8)
    user.deactivation_reason = "retire creds"
    user.deactivation_scheduled_at = datetime.now(timezone.utc) - timedelta(seconds=10)
    await db_session.flush()

    result = await IdentityDeactivationDueData(db_session).process_due_deactivations(
        decode_deactivation_due_request(
            {
                "schema": "aap-identity-deactivation-due/v1",
                "operation_id": str(uuid.uuid4()),
                "limit": 256,
            }
        )
    )
    assert result.processed == 1
    await db_session.refresh(user)
    await db_session.refresh(key)
    assert user.is_active is False
    assert user.credential_generation == initial_generation + 1
    assert key.revoked_at is not None


async def test_due_processing_does_not_starve_users_behind_last_super_admin(
    db_session: AsyncSession, super_admin, annotator, monkeypatch
):
    from contextlib import asynccontextmanager
    from types import SimpleNamespace

    from app.workers import deactivation as deactivation_worker

    admin, _ = super_admin
    employee, _ = annotator
    await db_session.execute(
        update(User)
        .where(
            User.role == UserRole.SUPER_ADMIN.value,
            User.id != admin.id,
            User.is_active.is_(True),
        )
        .values(is_active=False)
    )
    overdue = datetime.now(timezone.utc) - timedelta(seconds=30)
    admin.deactivation_requested_at = overdue - timedelta(days=7)
    admin.deactivation_scheduled_at = overdue
    employee.deactivation_requested_at = overdue - timedelta(days=7)
    employee.deactivation_scheduled_at = overdue
    await db_session.flush()

    first_page = await IdentityDeactivationDueData(
        db_session
    ).process_due_deactivations(
        decode_deactivation_due_request(
            {
                "schema": "aap-identity-deactivation-due/v1",
                "operation_id": str(uuid.uuid4()),
                "limit": 1,
            }
        )
    )
    await db_session.refresh(admin)
    await db_session.refresh(employee)
    assert first_page.processed == 1
    assert employee.is_active is False
    assert admin.is_active is True

    pages = [
        SimpleNamespace(processed=0, blocked_last_super_admin=1, has_more=True),
        SimpleNamespace(processed=2, blocked_last_super_admin=0, has_more=False),
    ]
    calls: list[uuid.UUID] = []

    class FakeOperator:
        def __init__(self, _db, _gateway):
            pass

        async def process_due_deactivations(self, req):
            calls.append(req.operation_id)
            return pages[len(calls) - 1]

    @asynccontextmanager
    async def fake_session():
        yield object()

    monkeypatch.setattr(deactivation_worker, "task_session", fake_session)
    monkeypatch.setattr(deactivation_worker, "get_identity_gateway", lambda: object())
    monkeypatch.setattr(
        deactivation_worker, "IdentityDeactivationDueCommands", FakeOperator
    )

    summary = await deactivation_worker._process_async(uuid.uuid4())
    assert summary == {"processed": 2}
    assert len(calls) == 2
