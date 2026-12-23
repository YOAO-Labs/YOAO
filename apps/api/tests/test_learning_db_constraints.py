"""Online learning study, policy, and trigger PostgreSQL CHECK constraint regressions."""

from __future__ import annotations

import uuid

import pytest
from sqlalchemy import text
from sqlalchemy.exc import IntegrityError

from app.db.models.project import Project
from app.db.models.training_dataset import TrainingDatasetVersion

pytestmark = pytest.mark.asyncio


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
