"""ISM-03 / ISM-05 regression tests for Identity and Online Learning DB CHECK contracts."""

from __future__ import annotations

import uuid
from datetime import datetime, timedelta, timezone

import pytest
from sqlalchemy import text
from sqlalchemy.exc import IntegrityError

from app.db.models.project import Project
from app.db.models.training_dataset import TrainingDatasetVersion
from app.db.models.user import User

pytestmark = pytest.mark.asyncio


async def test_users_account_status_sync_and_cross_column_checks(db_session):
    uid = uuid.uuid4()
    user = User(
        id=uid,
        email=f"ism3-{uid.hex[:8]}@test.local",
        name="ISM3 User",
        password_hash="x" * 60,
        role="employee",
        is_active=True,
    )
    db_session.add(user)
    await db_session.flush()
    await db_session.refresh(user)
    assert user.account_status == "active"

    user.deactivation_scheduled_at = datetime.now(timezone.utc) + timedelta(days=7)
    await db_session.flush()
    await db_session.refresh(user)
    assert user.account_status == "pending_deactivation"

    user.is_active = False
    user.disabled_kind = "suspended"
    user.deactivation_scheduled_at = None
    await db_session.flush()
    await db_session.refresh(user)
    assert user.account_status == "suspended"

    user.disabled_kind = "deleted"
    await db_session.flush()
    await db_session.refresh(user)
    assert user.account_status == "deleted"

    with pytest.raises(IntegrityError):
        async with db_session.begin_nested():
            await db_session.execute(
                text(
                    "UPDATE public.users SET account_status = 'active' WHERE id = :id"
                ),
                {"id": uid},
            )

    with pytest.raises(IntegrityError):
        async with db_session.begin_nested():
            await db_session.execute(
                text(
                    "UPDATE public.users "
                    "SET is_active = true, disabled_kind = 'suspended' WHERE id = :id"
                ),
                {"id": uid},
            )

    with pytest.raises(IntegrityError):
        async with db_session.begin_nested():
            await db_session.execute(
                text(
                    "UPDATE public.users "
                    "SET deactivation_scheduled_at = now() WHERE id = :id"
                ),
                {"id": uid},
            )


async def test_user_invitations_accept_and_revoke_mutually_exclusive(
    db_session, super_admin
):
    admin, _ = super_admin
    inv_id = uuid.uuid4()
    now = datetime.now(timezone.utc)
    await db_session.execute(
        text(
            "INSERT INTO public.user_invitations "
            "(id, email, role, token, expires_at, invited_by, accepted_at) "
            "VALUES (:id, :email, 'employee', :tok, :exp, :inv, :now)"
        ),
        {
            "id": inv_id,
            "email": f"inv-{inv_id.hex[:8]}@test.local",
            "tok": uuid.uuid4().hex + uuid.uuid4().hex[:16],
            "exp": now + timedelta(days=3),
            "inv": admin.id,
            "now": now,
        },
    )
    await db_session.flush()

    with pytest.raises(IntegrityError):
        async with db_session.begin_nested():
            await db_session.execute(
                text(
                    "UPDATE public.user_invitations SET revoked_at = :now WHERE id = :id"
                ),
                {"id": inv_id, "now": now},
            )


async def test_learning_studies_policies_and_triggers_check_constraints(
    db_session, super_admin
):
    admin, _ = super_admin
    suffix = uuid.uuid4().hex[:8]
    project = Project(
        id=uuid.uuid4(),
        display_id=f"P-ISM5-{suffix}",
        name=f"ism5-{suffix}",
        type_label="image-det",
        type_key="image-det",
        owner_id=admin.id,
    )
    db_session.add(project)
    await db_session.flush()
    dataset = TrainingDatasetVersion(
        id=uuid.uuid4(),
        project_id=project.id,
        creator_id=admin.id,
        request_id=uuid.uuid4(),
        request_digest="a" * 64,
        name="ds",
        task="detect",
        status="ready",
        snapshot={},
        snapshot_digest="a" * 64,
        package_key="owned/ds.zip",
        package_sha256="a" * 64,
        size_bytes=1024,
    )
    db_session.add(dataset)
    await db_session.flush()

    with pytest.raises(IntegrityError):
        async with db_session.begin_nested():
            await db_session.execute(
                text(
                    "INSERT INTO public.training_studies "
                    "(id, project_id, creator_id, dataset_id, request_id, request_digest, "
                    'plan_digest, name, status, scheduling, plan, "authorization", completed_at) '
                    "VALUES (:id, :pid, :cid, :did, :rid, :rd, :pd, 'bad', 'completed', true, '{}'::jsonb, '{}'::jsonb, NULL)"
                ),
                {
                    "id": uuid.uuid4(),
                    "pid": project.id,
                    "cid": admin.id,
                    "did": dataset.id,
                    "rid": uuid.uuid4(),
                    "rd": "b" * 64,
                    "pd": "c" * 64,
                },
            )

    with pytest.raises(IntegrityError):
        async with db_session.begin_nested():
            await db_session.execute(
                text(
                    "INSERT INTO public.training_studies "
                    "(id, project_id, creator_id, dataset_id, request_id, request_digest, "
                    'plan_digest, name, status, scheduling, plan, "authorization") '
                    "VALUES (:id, :pid, :cid, :did, :rid, :rd, :pd, 'bad', 'blocked', true, '{}'::jsonb, '{}'::jsonb)"
                ),
                {
                    "id": uuid.uuid4(),
                    "pid": project.id,
                    "cid": admin.id,
                    "did": dataset.id,
                    "rid": uuid.uuid4(),
                    "rd": "d" * 64,
                    "pd": "e" * 64,
                },
            )

    with pytest.raises(IntegrityError):
        async with db_session.begin_nested():
            await db_session.execute(
                text(
                    "INSERT INTO public.learning_policies "
                    '(id, project_id, task, revision, enabled, config, "authorization", baseline, state) '
                    "VALUES (:id, :pid, 'detect', 1, false, '{}'::jsonb, '{}'::jsonb, '{}'::jsonb, 'active')"
                ),
                {"id": uuid.uuid4(), "pid": project.id},
            )

    policy_id = uuid.uuid4()
    await db_session.execute(
        text(
            "INSERT INTO public.learning_policies "
            '(id, project_id, task, revision, enabled, config, "authorization", baseline, state) '
            "VALUES (:id, :pid, 'detect', 1, true, '{}'::jsonb, '{}'::jsonb, '{}'::jsonb, 'waiting')"
        ),
        {"id": policy_id, "pid": project.id},
    )
    await db_session.flush()

    with pytest.raises(IntegrityError):
        async with db_session.begin_nested():
            await db_session.execute(
                text(
                    "INSERT INTO public.learning_triggers "
                    "(id, policy_id, project_id, policy_revision, dataset_id, status, source_digest, changed_samples, completed_at) "
                    "VALUES (:id, :pol, :pid, 1, :did, 'succeeded', :sd, 5, NULL)"
                ),
                {
                    "id": uuid.uuid4(),
                    "pol": policy_id,
                    "pid": project.id,
                    "did": dataset.id,
                    "sd": "f" * 64,
                },
            )
