"""Regression tests for ISM-11: ModelDeployment check lease/last_ready isolation & TrainingPreview recovery/force-release."""

from __future__ import annotations

from datetime import datetime, timedelta, timezone
import uuid

import pytest
from sqlalchemy.exc import IntegrityError

from app.db.models.ml_backend_registry import MLBackendRegistry
from app.db.models.trained_model import ModelDeployment, TrainedModelVersion
from app.db.models.training_dataset import TrainingDatasetVersion
from app.db.models.training_preview import (
    TrainingPreview,
    TrainingPreviewResourceLease,
)
from app.db.models.training_run import TrainingAttempt, TrainingRun
from app.schemas.training_preview import PreviewRecovery
from app.services import learning_models_data as models_data
from app.services import trained_models
from app.services import training_previews as preview_svc
from tests.factory import create_project
from tests.test_training_previews import (
    PREVIEW_TOKEN,
    claim_body,
    fence,
    preview as create_preview_world,
)

pytest_plugins = ("tests.test_training_previews",)

pytestmark = pytest.mark.asyncio


async def _seed_model_version_and_backend(db, actor):
    now = datetime.now(timezone.utc)
    project = await create_project(db, owner_id=actor.id)
    ds = TrainingDatasetVersion(
        project_id=project.id,
        creator_id=actor.id,
        request_id=uuid.uuid4(),
        request_digest="a" * 64,
        snapshot_digest="b" * 64,
        name=f"ism11-ds-{uuid.uuid4().hex[:6]}",
        snapshot={},
        status="ready",
        manifest={"samples": []},
        package_key="owned/dataset.zip",
        package_sha256="c" * 64,
        size_bytes=1024,
    )
    db.add(ds)
    await db.flush()
    run = TrainingRun(
        id=uuid.uuid4(),
        project_id=project.id,
        creator_id=actor.id,
        dataset_id=ds.id,
        request_id=uuid.uuid4(),
        request_digest="d" * 64,
        name="ISM11 Run",
        status="succeeded",
        config={"framework": "ultralytics", "classes": ["car"]},
        config_digest="e" * 64,
        authorization={},
        metrics={},
        completed_at=now,
    )
    db.add(run)
    await db.flush()
    attempt = TrainingAttempt(
        id=uuid.uuid4(),
        run_id=run.id,
        ordinal=1,
        status="succeeded",
        artifacts={},
        completed_at=now,
    )
    db.add(attempt)
    await db.flush()
    version = TrainedModelVersion(
        id=uuid.uuid4(),
        project_id=project.id,
        run_id=run.id,
        attempt_id=attempt.id,
        creator_id=actor.id,
        request_id=uuid.uuid4(),
        request_digest="f" * 64,
        name="ISM11 Model",
        framework="ultralytics",
        framework_version="8.4.177",
        artifact={"key": "weights/best.pt", "sha256": "1" * 64, "size_bytes": 1234},
        classes=["car"],
        bindings=[],
        binding_digest="2" * 64,
        provenance={},
    )
    backend = MLBackendRegistry(
        id=uuid.uuid4(),
        name=f"ism11-be-{uuid.uuid4().hex[:6]}",
        url=f"http://127.0.0.1:9{uuid.uuid4().int % 900 + 100}",
        source="manual",
        state="connected",
        auth_token="a" * 40,
        last_checked_at=now,
        health_meta={"capabilities": {}, "compute": {"effective_device": "cpu"}},
    )
    db.add_all([version, backend])
    await db.flush()
    return project, version, backend


async def test_model_deployment_check_lease_exclusivity_expiry_takeover_and_last_ready_isolation(
    db_session, super_admin
):
    project, version, backend = await _seed_model_version_and_backend(
        db_session, super_admin[0]
    )
    now = trained_models.now()

    check1 = uuid.uuid4()
    dep = await models_data.start_deployment_check(
        db_session, project.id, version.id, backend.id, check1
    )
    assert dep is not None
    assert dep.status == "checking"
    assert dep.check_expires_at is not None and dep.check_expires_at > now

    check2 = uuid.uuid4()
    concurrent = await models_data.start_deployment_check(
        db_session, project.id, version.id, backend.id, check2
    )
    assert concurrent is None

    row = await db_session.get(ModelDeployment, dep.id)
    row.check_expires_at = now - timedelta(seconds=10)
    await db_session.flush()

    check3 = uuid.uuid4()
    taken_over = await models_data.start_deployment_check(
        db_session, project.id, version.id, backend.id, check3
    )
    assert taken_over is not None
    assert taken_over.check_id == check3
    assert taken_over.check_expires_at > now

    good_receipt = {"model_version_id": str(version.id), "sha256": "1" * 64}
    good_trial = {"ok": True}
    done = await models_data.finish_deployment_check(
        db_session,
        project.id,
        dep.id,
        check3,
        receipt=good_receipt,
        trial=good_trial,
        error=None,
        at=now,
    )
    assert done.status == "ready"
    assert done.check_expires_at is None
    assert done.receipt == good_receipt
    assert done.last_ready_receipt == good_receipt
    assert done.last_ready_trial == good_trial

    check4 = uuid.uuid4()
    rechecking = await models_data.start_deployment_check(
        db_session, project.id, version.id, backend.id, check4
    )
    assert rechecking is not None and rechecking.status == "checking"
    failed = await models_data.finish_deployment_check(
        db_session,
        project.id,
        dep.id,
        check4,
        receipt={},
        trial={},
        error="backend_probe_failed",
        at=now + timedelta(seconds=5),
    )
    assert failed.status == "failed"
    assert failed.error_message == "backend_probe_failed"
    assert failed.receipt == {}
    assert failed.trial == {}
    assert failed.last_ready_receipt == good_receipt
    assert failed.last_ready_trial == good_trial

    check5 = uuid.uuid4()
    rechecking2 = await models_data.start_deployment_check(
        db_session, project.id, version.id, backend.id, check5
    )
    assert rechecking2 is not None
    row = await db_session.get(ModelDeployment, dep.id)
    row.check_expires_at = now - timedelta(seconds=5)
    await db_session.flush()
    draining_res = await models_data.advance_deployment_retirement(
        db_session, project.id, rechecking2, terminal=False
    )
    assert draining_res is not None and draining_res.advanced is True
    await db_session.refresh(row)
    assert row.status == "draining" and row.check_expires_at is None
    reloaded = await models_data.get_deployment(
        db_session, project.id, version.id, dep.id
    )
    retired_res = await models_data.advance_deployment_retirement(
        db_session, project.id, reloaded, terminal=True
    )
    assert retired_res is not None and retired_res.advanced is True
    await db_session.refresh(row)
    assert row.status == "retired"
    assert row.check_expires_at is None


async def test_model_deployment_check_constraints(db_session, super_admin):
    _, version, backend = await _seed_model_version_and_backend(
        db_session, super_admin[0]
    )
    with pytest.raises(IntegrityError):
        async with db_session.begin_nested():
            db_session.add(
                ModelDeployment(
                    model_version_id=version.id,
                    registry_id=backend.id,
                    status="checking",
                    check_id=uuid.uuid4(),
                    check_expires_at=None,
                )
            )
            await db_session.flush()

    with pytest.raises(IntegrityError):
        async with db_session.begin_nested():
            db_session.add(
                ModelDeployment(
                    model_version_id=version.id,
                    registry_id=backend.id,
                    status="failed",
                    error_message="probe_failed",
                    receipt={"stale": True},
                    trial={},
                )
            )
            await db_session.flush()

    with pytest.raises(IntegrityError):
        async with db_session.begin_nested():
            db_session.add(
                ModelDeployment(
                    model_version_id=version.id,
                    registry_id=backend.id,
                    status="ready",
                    error_message="stale_error",
                    receipt={"ok": True},
                )
            )
            await db_session.flush()


async def test_training_preview_persists_lost_forbids_lost_to_cancelling_and_supports_recover_and_force_release(
    db_session, super_admin, httpx_client, training_config, preview_objects
):
    _project, _dataset, path, headers, body = await create_preview_world(
        db_session, httpx_client, super_admin, create=False
    )
    executor_headers = {"x-training-executor-token": PREVIEW_TOKEN}
    claim = claim_body()

    created = await httpx_client.post(path, headers=headers, json=body)
    assert created.status_code == 202, created.text
    preview_id = uuid.UUID(created.json()["id"])
    claimed = await httpx_client.post(
        "/api/v1/internal/training/previews/claim",
        headers=executor_headers,
        json=claim.model_dump(mode="json"),
    )
    assert claimed.status_code == 200 and claimed.json()["assignment"] is not None
    assignment = claimed.json()["assignment"]

    row = await db_session.get(TrainingPreview, preview_id)
    row.heartbeat_at = preview_svc.now() - timedelta(minutes=5)
    await db_session.flush()

    resp = await httpx_client.get(f"{path}/{preview_id}", headers=headers)
    assert resp.status_code == 200 and resp.json()["status"] == "lost"
    await db_session.refresh(row)
    assert row.status == "lost"

    cancel_resp = await httpx_client.post(
        f"{path}/{preview_id}/cancel", headers=headers
    )
    assert cancel_resp.status_code == 200
    await db_session.refresh(row)
    assert row.status == "lost"

    recovery_boot = uuid.uuid4()
    recover_payload = PreviewRecovery(
        **fence(claim, assignment),
        recovery_boot_id=recovery_boot,
        exclusive_resource_confirmed=True,
        process_exited=True,
        status="failed",
        error_message="executor rebooted after lost preview",
    ).model_dump(mode="json")
    rec_resp = await httpx_client.post(
        f"/api/v1/internal/training/previews/{preview_id}/recover",
        headers=executor_headers,
        json=recover_payload,
    )
    assert rec_resp.status_code == 200, rec_resp.text
    assert rec_resp.json()["recovered"] is True
    await db_session.refresh(row)
    assert row.status == "cancelled"
    assert row.completed_at is not None

    lease = await db_session.get(
        TrainingPreviewResourceLease, preview_svc.resource_id()
    )
    assert lease.preview_id is None
    epoch_before = lease.fence_epoch

    body2 = {**body, "request_id": str(uuid.uuid4())}
    created2 = await httpx_client.post(path, headers=headers, json=body2)
    assert created2.status_code == 202, created2.text
    preview2_id = uuid.UUID(created2.json()["id"])
    claim2 = claim_body()
    claimed2 = await httpx_client.post(
        "/api/v1/internal/training/previews/claim",
        headers=executor_headers,
        json=claim2.model_dump(mode="json"),
    )
    assert claimed2.status_code == 200 and claimed2.json()["assignment"] is not None
    await db_session.refresh(lease)
    assert lease.preview_id == preview2_id
    assert lease.fence_epoch == epoch_before + 1

    stale = await httpx_client.post(
        "/api/v1/admin/training/preview-leases/force-release",
        headers=headers,
        json={
            "resource_id": preview_svc.resource_id(),
            "expected_preview_id": str(preview2_id),
            "expected_fence_epoch": lease.fence_epoch - 1,
            "reason": "stale epoch check",
        },
    )
    assert stale.status_code == 409

    forced = await httpx_client.post(
        "/api/v1/admin/training/preview-leases/force-release",
        headers=headers,
        json={
            "resource_id": preview_svc.resource_id(),
            "expected_preview_id": str(preview2_id),
            "expected_fence_epoch": lease.fence_epoch,
            "reason": "operator cleared wedged CPU slot",
        },
    )
    assert forced.status_code == 200, forced.text
    data = forced.json()
    assert data["released_preview_id"] == str(preview2_id)
    assert data["fence_epoch"] == epoch_before + 2
    await db_session.refresh(lease)
    assert lease.preview_id is None
    row2 = await db_session.get(TrainingPreview, preview2_id)
    assert row2.status == "failed"
    assert row2.completed_at is not None
