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


@pytest.mark.asyncio
async def test_p5a_stale_generation_heartbeats_late_receipts_and_revoked_slot_fencing(
    db_session,
    httpx_client,
    super_admin,
    training_config,  # noqa: F811
    tmp_path,
    monkeypatch,
):
    from app.services.training_node_registry import TrainingNodeRegistry, gpu_slot_id

    monkeypatch.setattr(
        "app.services.training_node_registry.training_nodes_registry_path",
        lambda base_dir=None: (
            (base_dir or tmp_path) / "training-nodes" / "registry.json"
        ),
    )

    reg = TrainingNodeRegistry(tmp_path)
    prov = reg.provision_node(
        node_id="test",
        host="127.0.0.1",
        install_mode="manual",
        api_base_url="http://127.0.0.1:8000",
        gpus=[{"physical_gpu_uuid": GPU}],
        include_raw_tokens=True,
    )
    scoped_gpu_tok = next(
        s["token"] for s in prov["_issued_slots"] if s["purpose"] == "training"
    )

    admin, admin_token = super_admin
    project, dataset = await ready_dataset(db_session, admin)
    run_payload, _ = await create_run(httpx_client, admin_token, project, dataset)
    claim_body = executor_claim()

    claim_resp = await httpx_client.post(
        "/api/v1/internal/training/claim",
        headers={"X-Training-Executor-Token": scoped_gpu_tok},
        json=claim_body.model_dump(mode="json"),
    )
    assert claim_resp.status_code == 200, claim_resp.text
    assigned = claim_resp.json()["assignment"]
    assert assigned is not None and assigned["run_id"] == run_payload["id"]
    attempt_id = assigned["attempt_id"]
    fence_payload = {
        "executor_id": claim_body.executor_id,
        "boot_id": str(claim_body.boot_id),
        "lease_token": assigned["lease_token"],
    }

    finish_resp = await httpx_client.post(
        f"/api/v1/internal/training/attempts/{attempt_id}/finish",
        headers={"X-Training-Executor-Token": scoped_gpu_tok},
        json={
            **fence_payload,
            "status": "failed",
            "process_exited": True,
            "error_message": "first terminal receipt",
        },
    )
    assert finish_resp.status_code == 200, finish_resp.text

    stale_hb = await httpx_client.post(
        f"/api/v1/internal/training/attempts/{attempt_id}/heartbeat",
        headers={"X-Training-Executor-Token": scoped_gpu_tok},
        json={**fence_payload, "events": []},
    )
    assert stale_hb.status_code == 409
    assert stale_hb.json()["detail"]["code"] == "stale_attempt"

    late_conflicting_finish = await httpx_client.post(
        f"/api/v1/internal/training/attempts/{attempt_id}/finish",
        headers={"X-Training-Executor-Token": scoped_gpu_tok},
        json={
            **fence_payload,
            "status": "cancelled",
            "process_exited": True,
            "error_message": "late conflicting receipt",
        },
    )
    assert late_conflicting_finish.status_code == 409

    late_recover = await httpx_client.post(
        f"/api/v1/internal/training/attempts/{attempt_id}/recover",
        headers={"X-Training-Executor-Token": scoped_gpu_tok},
        json={
            **fence_payload,
            "new_boot_id": str(uuid.uuid4()),
            "exclusive_resource_lock": True,
            "process_exited": True,
        },
    )
    assert late_recover.status_code == 409
    assert late_recover.json()["detail"]["code"] == "stale_attempt"

    run2_payload, _ = await create_run(httpx_client, admin_token, project, dataset)
    claim2_body = executor_claim()
    claim2_resp = await httpx_client.post(
        "/api/v1/internal/training/claim",
        headers={"X-Training-Executor-Token": scoped_gpu_tok},
        json=claim2_body.model_dump(mode="json"),
    )
    assert claim2_resp.status_code == 200
    assigned2 = claim2_resp.json()["assignment"]
    assert assigned2 is not None and assigned2["run_id"] == run2_payload["id"]
    attempt2_id = assigned2["attempt_id"]
    fence2_payload = {
        "executor_id": claim2_body.executor_id,
        "boot_id": str(claim2_body.boot_id),
        "lease_token": assigned2["lease_token"],
    }

    reg.revoke_node("test", slot_id=gpu_slot_id(GPU))
    for path_suffix, body in (
        ("heartbeat", {**fence2_payload, "events": []}),
        (
            "uploads",
            {
                **fence2_payload,
                "artifacts": [
                    {
                        "name": "train.log",
                        "role": "log",
                        "sha256": "a" * 64,
                        "size_bytes": 16,
                    }
                ],
            },
        ),
        (
            "finish",
            {
                **fence2_payload,
                "status": "failed",
                "process_exited": True,
                "error_message": "revoked",
            },
        ),
        (
            "recover",
            {
                **fence2_payload,
                "new_boot_id": str(uuid.uuid4()),
                "exclusive_resource_lock": True,
                "process_exited": True,
            },
        ),
    ):
        revoked_write = await httpx_client.post(
            f"/api/v1/internal/training/attempts/{attempt2_id}/{path_suffix}",
            headers={"X-Training-Executor-Token": scoped_gpu_tok},
            json=body,
        )
        assert revoked_write.status_code == 403, (
            f"revoked token must be blocked on {path_suffix}"
        )


@pytest.mark.asyncio
async def test_d0d_stale_attempt_cannot_authorize_or_publish_checkpoint_after_lease_bump(
    db_session,
    httpx_client,
    super_admin,
    training_config,  # noqa: F811
):
    admin, admin_token = super_admin
    project, dataset = await ready_dataset(db_session, admin)
    run_payload, _ = await create_run(httpx_client, admin_token, project, dataset)
    _ = run_payload
    claim_body = executor_claim()
    assigned = await service.claim(
        db_session, claim_body, training_authority=bind_training_authority(db_session)
    )
    assert assigned is not None
    attempt_id = assigned["attempt_id"]
    lease = await db_session.get(TrainingResourceLease, f"test/{GPU}")
    assert lease is not None
    await db_session.commit()

    rel = await httpx_client.post(
        "/api/v1/admin/training/leases/force-release",
        headers={"Authorization": f"Bearer {admin_token}"},
        json={
            "resource_id": f"test/{GPU}",
            "expected_attempt_id": attempt_id,
            "expected_fence_epoch": lease.fence_epoch,
            "reason": "remote lease expired while disconnected",
        },
    )
    assert rel.status_code == 200, rel.text

    from tests.test_training_runs import TOKEN

    late_cp = await httpx_client.post(
        f"/api/v1/internal/training/attempts/{attempt_id}/checkpoints",
        headers={"X-Training-Executor-Token": TOKEN},
        json={
            "executor_id": claim_body.executor_id,
            "boot_id": str(claim_body.boot_id),
            "lease_token": assigned["lease_token"],
            "artifacts": [
                {
                    "name": "checkpoint-0001.pt",
                    "role": "checkpoint",
                    "sha256": "a" * 64,
                    "size_bytes": 64,
                    "epoch": 1,
                }
            ],
        },
    )
    assert late_cp.status_code == 409
    assert late_cp.json()["detail"]["code"] == "stale_attempt"
