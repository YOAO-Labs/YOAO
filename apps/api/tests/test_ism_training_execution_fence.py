"""ISM-02 regression tests: lost exit hygiene, cancel/lost guard, and fenced GPU lease release."""

from __future__ import annotations

from datetime import datetime, timedelta, timezone
import uuid

import pytest
from fastapi import HTTPException
from sqlalchemy import text
from sqlalchemy.exc import IntegrityError

from app.db.models.async_job import AsyncJob
from app.db.models.training_run import (
    TrainingAttempt,
    TrainingResourceLease,
    TrainingRun,
)
from app.schemas.training_run import ExecutorHeartbeat
from app.services import training_runs as service
from app.services.training_datasets import bind_training_authority
from tests.test_training_runs import (
    GPU,
    create_run,
    executor_claim,
    ready_dataset,
    training_config,  # noqa: F401
)


@pytest.mark.asyncio
async def test_ism02_lost_cannot_be_cancelled_or_overwritten_by_heartbeat_403_and_admin_force_release_fences_old_executor(
    db_session,
    httpx_client,
    super_admin,
    training_config,  # noqa: F811
):
    admin, admin_token = super_admin
    project, dataset = await ready_dataset(db_session, admin)
    run_payload, _ = await create_run(httpx_client, admin_token, project, dataset)
    run_id = uuid.UUID(run_payload["id"])
    claim_body = executor_claim()
    assigned = await service.claim(
        db_session, claim_body, training_authority=bind_training_authority(db_session)
    )
    assert assigned is not None
    attempt_id = uuid.UUID(assigned["attempt_id"])
    lease_token = assigned["lease_token"]

    attempt = await db_session.get(TrainingAttempt, attempt_id)
    assert attempt is not None
    attempt.heartbeat_at = service.now() - timedelta(seconds=9999)
    await db_session.flush()
    lease = await db_session.get(TrainingResourceLease, f"test/{GPU}")
    assert lease is not None
    initial_epoch = lease.fence_epoch
    assert initial_epoch >= 1

    await service.observe_lost(db_session, lease)
    await db_session.flush()
    await db_session.refresh(attempt)
    run_row = await db_session.get(TrainingRun, run_id)
    assert run_row is not None and run_row.status == "lost"
    assert attempt.status == "lost"

    with pytest.raises(HTTPException) as cancel_exc:
        await service.cancel(db_session, project.id, run_id, admin)
    assert cancel_exc.value.status_code == 409
    await db_session.refresh(attempt)
    assert attempt.status == "lost"

    class _RevokedAuthority:
        async def assert_authority(self, **_kwargs):
            raise HTTPException(status_code=403, detail="revoked")

    hb_reply = await service.heartbeat(
        db_session,
        attempt_id,
        ExecutorHeartbeat(
            executor_id=claim_body.executor_id,
            boot_id=claim_body.boot_id,
            lease_token=lease_token,
            events=[],
        ),
        training_authority=_RevokedAuthority(),
    )
    assert hb_reply["stop"] is True
    await db_session.refresh(attempt)
    assert attempt.status == "lost"
    await db_session.commit()

    resp = await httpx_client.post(
        "/api/v1/admin/training/leases/force-release",
        json={
            "resource_id": f"test/{GPU}",
            "expected_attempt_id": str(attempt_id),
            "expected_fence_epoch": initial_epoch,
            "reason": "executor host OOM crashed and lost assignment.json",
        },
        headers={"Authorization": f"Bearer {admin_token}"},
    )
    assert resp.status_code == 200, resp.text
    body = resp.json()
    assert body["fence_epoch"] == initial_epoch + 1
    assert body["released_attempt_id"] == str(attempt_id)
    assert body["released_run_id"] == str(run_id)

    await db_session.refresh(lease)
    assert lease.attempt_id is None
    assert lease.fence_epoch == initial_epoch + 1
    await db_session.refresh(attempt)
    assert attempt.status == "failed"
    assert attempt.completed_at is not None

    with pytest.raises(HTTPException) as fenced_exc:
        await service.heartbeat(
            db_session,
            attempt_id,
            ExecutorHeartbeat(
                executor_id=claim_body.executor_id,
                boot_id=claim_body.boot_id,
                lease_token=lease_token,
                events=[],
            ),
            training_authority=bind_training_authority(db_session),
        )
    assert fenced_exc.value.status_code == 409

    next_run_payload, _ = await create_run(httpx_client, admin_token, project, dataset)
    next_claim = executor_claim()
    next_assigned = await service.claim(
        db_session, next_claim, training_authority=bind_training_authority(db_session)
    )
    assert next_assigned is not None
    assert next_assigned["run_id"] == next_run_payload["id"]


@pytest.mark.asyncio
async def test_ism02_late_succeeded_from_lost_clears_execution_lost_and_failure_and_pg_check_enforces_clean_succeeded(
    db_session,
    httpx_client,
    super_admin,
    training_config,  # noqa: F811
):
    admin, admin_token = super_admin
    project, dataset = await ready_dataset(db_session, admin)
    run_payload, _ = await create_run(httpx_client, admin_token, project, dataset)
    run_id = uuid.UUID(run_payload["id"])
    claim_body = executor_claim()
    assigned = await service.claim(
        db_session, claim_body, training_authority=bind_training_authority(db_session)
    )
    assert assigned is not None
    attempt_id = uuid.UUID(assigned["attempt_id"])
    lease_token = assigned["lease_token"]

    attempt = await db_session.get(TrainingAttempt, attempt_id)
    assert attempt is not None
    attempt.heartbeat_at = service.now() - timedelta(seconds=9999)
    await db_session.flush()
    lease = await db_session.get(TrainingResourceLease, f"test/{GPU}")
    assert lease is not None
    await service.observe_lost(db_session, lease)
    await db_session.flush()

    run_row = await db_session.get(TrainingRun, run_id)
    assert run_row is not None
    job = await db_session.get(AsyncJob, run_row.async_job_id)
    assert job is not None and (job.payload or {}).get("execution_lost") is True

    import hashlib

    now = datetime.now(timezone.utc)
    finished = await db_session.scalar(
        text(
            "SELECT yoao_learning_v1.training_finish_executor_attempt("
            ":run, :attempt, :executor, :boot, :digest, true, 'succeeded', :at, "
            "'stale error', NULL, NULL, :finish_digest, '{}'::jsonb, NULL, false)"
        ),
        {
            "run": run_id,
            "attempt": attempt_id,
            "executor": claim_body.executor_id,
            "boot": claim_body.boot_id,
            "digest": hashlib.sha256(lease_token.encode()).hexdigest(),
            "at": now,
            "finish_digest": "f" * 64,
        },
    )
    assert finished is True

    await db_session.refresh(attempt)
    await db_session.refresh(run_row)
    await db_session.refresh(job)
    assert attempt.status == "succeeded"
    assert attempt.failure is None
    assert attempt.error_message is None
    assert run_row.status == "succeeded"
    assert run_row.error_message is None
    assert "execution_lost" not in (job.payload or {})

    with pytest.raises(IntegrityError):
        async with db_session.begin_nested():
            await db_session.execute(
                text(
                    'UPDATE public.training_attempts SET failure = \'{"code":"execution_lost"}\'::jsonb '
                    "WHERE id = :id"
                ),
                {"id": attempt_id},
            )
