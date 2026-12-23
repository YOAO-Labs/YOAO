"""Managed training authority, exclusive claims, fences and durable artifacts."""

import hashlib
import io
import uuid
from datetime import timedelta

import pytest
from fastapi import HTTPException
from sqlalchemy import select

from app.config import settings
from app.db.models.async_job import AsyncJob
from app.db.models.training_dataset import TrainingDatasetVersion
from app.db.models.training_run import (
    TrainingAttempt,
    TrainingEvent,
    TrainingResourceLease,
    TrainingRun,
)
from app.schemas.training_run import (
    ExecutorFinish,
    ExecutorHeartbeat,
    ExecutorRecovery,
    ExecutorUpload,
)
from app.services import training_runs as service
from app.services import training_adapters as adapters
from app.services import training_artifacts as artifact_service
from app.services.storage import StorageService
from app.services.training_datasets import bind_training_authority
from tests.factory import create_membership, create_project

TOKEN = "yoao_tn_" + "a" * 40
PREVIEW_TOKEN = "yoao_tn_" + "b" * 40
GPU = "GPU-11111111-2222-3333-4444-555555555555"
IMAGE = "sha256:" + "1" * 64
TRAINER_VERSION = "8.4.177"


@pytest.fixture
async def training_config(request, db_session, monkeypatch, tmp_path):
    import inspect
    from app.services import training_node_registry as node_registry_mod
    from tests.trainer_plugin_fixtures import (
        ULTRALYTICS_VERSION,
        seed_enabled_trainer_plugin,
    )
    from tests.training_consumer_fixtures import mock_legacy_transport

    mock_legacy_transport(monkeypatch)
    monkeypatch.setattr(settings, "training_enabled", True)
    monkeypatch.setattr(settings, "training_gpu_uuid", GPU)
    monkeypatch.setattr(settings, "training_node_id", "test")
    reg_path = tmp_path / "training_nodes.json"
    monkeypatch.setattr(
        node_registry_mod,
        "training_nodes_registry_path",
        lambda base_dir=None: reg_path,
    )
    reg = node_registry_mod.TrainingNodeRegistry()
    reg.provision_node(
        node_id="test",
        host="127.0.0.1",
        install_mode="local",
        api_base_url="http://127.0.0.1:8000",
        gpus=[{"physical_gpu_uuid": GPU, "name": "Test GPU"}],
        cpu_slots=0,
        state_root=str(tmp_path / "state"),
    )
    state = reg._read_raw()
    test_node = state["nodes"]["test"]
    for slot in test_node["slots"]:
        token = {"training": TOKEN, "preview": PREVIEW_TOKEN}[slot["purpose"]]
        slot["token_sha256"] = hashlib.sha256(token.encode("ascii")).hexdigest()
        slot["installed"] = True
    reg._write_raw(state)
    monkeypatch.setattr(
        service,
        "internal_download",
        lambda key, **kwargs: "http://owned-storage/" + key,
    )
    direct = set(inspect.signature(request.function).parameters)
    if (
        "test_engine" in direct
        and "db_session" not in direct
        and "httpx_client" not in direct
    ):
        return
    await seed_enabled_trainer_plugin(
        db_session,
        framework_id="ultralytics",
        framework_version=ULTRALYTICS_VERSION,
        image_digest=IMAGE,
        base_models={
            "yolo11n": {"sha256": "2" * 64, "filename": "yolo11n.pt"},
            "yolo11n-seg": {
                "sha256": "55ed65c56c91713d23e8402371c6c49a6fd84f257f7dce452e8d70e41dcbe152",
                "filename": "yolo11n-seg.pt",
            },
        },
    )
    await db_session.merge(
        TrainingResourceLease(
            resource_id="test/" + GPU,
            executor_id="owned-executor",
            last_seen_at=service.now(),
            runtime=executor_claim().runtime,
        )
    )
    await db_session.flush()


async def ready_dataset(db, owner):
    project = await create_project(db, owner_id=owner.id)
    dataset = TrainingDatasetVersion(
        project_id=project.id,
        creator_id=owner.id,
        request_id=uuid.uuid4(),
        request_digest="a" * 64,
        snapshot_digest="b" * 64,
        name="Frozen",
        snapshot={"schema": 1},
        status="pending",
        manifest={
            "schema": 1,
            "content_digest": "c" * 64,
            "validation_digest": "d" * 64,
            "classes": ["car"],
        },
        package_key="owned/dataset.zip",
        package_sha256="e" * 64,
        size_bytes=1024,
    )
    db.add(dataset)
    await db.flush()
    from app.services.training_dataset_storage import allocate

    ref = await allocate(db, dataset)
    dataset.status = "ready"
    dataset.package_key = ref["prefix"] + "dataset.zip"
    return project, dataset


async def create_run(client, owner_token, project, dataset, **extra):
    payload = {
        "name": "Round one",
        "dataset_id": str(dataset.id),
        "request_id": str(uuid.uuid4()),
        "parameters": {"epochs": 3},
        **extra,
    }
    preflight = await client.post(
        f"/api/v1/projects/{project.id}/training-runs:preflight",
        headers={"Authorization": f"Bearer {owner_token}"},
        json=payload,
    )
    assert preflight.status_code == 200, preflight.text
    payload["preflight_digest"] = preflight.json()["config_digest"]
    response = await client.post(
        f"/api/v1/projects/{project.id}/training-runs",
        headers={"Authorization": f"Bearer {owner_token}"},
        json=payload,
    )
    assert response.status_code == 202, response.text
    return response.json(), payload


def executor_claim():
    from tests.trainer_plugin_fixtures import plugin_executor_claim

    return plugin_executor_claim(
        resource_id="test/" + GPU,
        gpu_uuid=GPU,
        image_digest=IMAGE,
    )


def fence(claim, assignment):
    return {
        "executor_id": claim.executor_id,
        "boot_id": claim.boot_id,
        "lease_token": assignment["lease_token"],
    }


async def claimed_run(db, client, owner_token, project, dataset):
    data, _ = await create_run(client, owner_token, project, dataset)
    claim = executor_claim()
    assignment = await service.claim(
        db, claim, training_authority=bind_training_authority(db)
    )
    assert assignment["run_id"] == data["id"]
    await db.flush()
    return await db.get(TrainingRun, uuid.UUID(data["id"])), claim, assignment


async def test_manager_creation_is_frozen_idempotent_and_blocks_dataset_deletion(
    db_session, super_admin, httpx_client, training_config, monkeypatch
):
    from tests.trainer_plugin_fixtures import disable_trainer_plugin

    owner, token = super_admin
    project, dataset = await ready_dataset(db_session, owner)
    data, payload = await create_run(httpx_client, token, project, dataset)
    path = f"/api/v1/projects/{project.id}/training-runs"
    await disable_trainer_plugin(db_session, "yoao.trainer.ultralytics")
    repeated = await httpx_client.post(
        path, headers={"Authorization": f"Bearer {token}"}, json=payload
    )
    assert repeated.status_code == 202 and repeated.json()["id"] == data["id"]
    assert repeated.json()["config"] == data["config"]
    changed = await httpx_client.post(
        path,
        headers={"Authorization": f"Bearer {token}"},
        json={**payload, "name": "Changed"},
    )
    assert changed.status_code == 409
    deleted = await httpx_client.delete(
        f"/api/v1/projects/{project.id}/training-datasets/{dataset.id}",
        headers={"Authorization": f"Bearer {token}"},
    )
    assert deleted.status_code == 409
    assert await db_session.get(TrainingDatasetVersion, dataset.id)


async def test_stale_preflight_rejects_admission_without_persisting_a_run(
    db_session, super_admin, httpx_client, training_config, monkeypatch
):
    owner, token = super_admin
    project, dataset = await ready_dataset(db_session, owner)
    payload = {
        "name": "Stale preflight",
        "dataset_id": str(dataset.id),
        "request_id": str(uuid.uuid4()),
        "parameters": {"epochs": 3},
    }
    headers = {"Authorization": f"Bearer {token}"}
    preflight = await httpx_client.post(
        f"/api/v1/projects/{project.id}/training-runs:preflight",
        headers=headers,
        json=payload,
    )
    assert preflight.status_code == 200
    from tests.trainer_plugin_fixtures import (
        retire_trainer_plugin,
        seed_enabled_trainer_plugin,
    )

    payload["preflight_digest"] = preflight.json()["config_digest"]
    await retire_trainer_plugin(db_session, "yoao.trainer.ultralytics")
    await seed_enabled_trainer_plugin(
        db_session,
        framework_id="ultralytics",
        plugin_id="yoao.trainer.ultralytics.v2",
        image_digest="sha256:" + "4" * 64,
        base_models={"yolo11n": {"sha256": "2" * 64, "filename": "yolo11n.pt"}},
    )

    rejected = await httpx_client.post(
        f"/api/v1/projects/{project.id}/training-runs",
        headers=headers,
        json=payload,
    )

    assert rejected.status_code == 409
    assert not await db_session.scalar(
        select(TrainingRun.id).where(
            TrainingRun.project_id == project.id,
            TrainingRun.request_id == uuid.UUID(payload["request_id"]),
        )
    )


async def test_members_and_unauthenticated_executor_cannot_run_training(
    db_session, super_admin, annotator, httpx_client, training_config
):
    owner, _ = super_admin
    member, member_token = annotator
    project, dataset = await ready_dataset(db_session, owner)
    await create_membership(
        db_session, project_id=project.id, user_id=member.id, role="annotator"
    )
    response = await httpx_client.get(
        f"/api/v1/projects/{project.id}/training-runs",
        headers={"Authorization": f"Bearer {member_token}"},
    )
    assert response.status_code == 403
    response = await httpx_client.post(
        "/api/v1/internal/training/claim", json=executor_claim().model_dump(mode="json")
    )
    assert response.status_code == 403


async def test_executor_http_responses_match_worker_contract(
    db_session, super_admin, httpx_client, training_config, monkeypatch
):
    owner, token = super_admin
    executor_headers = {"x-training-executor-token": TOKEN}
    claim = executor_claim()
    claim_body = claim.model_dump(mode="json")

    idle = await httpx_client.post(
        "/api/v1/internal/training/claim",
        headers=executor_headers,
        json=claim_body,
    )
    assert idle.status_code == 200
    assert idle.json() == {
        "assignment": None,
        "approved_local_plugins": [],
    }

    project, dataset = await ready_dataset(db_session, owner)
    run_data, _ = await create_run(httpx_client, token, project, dataset)
    claimed = await httpx_client.post(
        "/api/v1/internal/training/claim",
        headers=executor_headers,
        json=claim_body,
    )
    assert claimed.status_code == 200, claimed.text
    assignment = claimed.json()["assignment"]
    assert assignment["run_id"] == run_data["id"]
    assert assignment["attempt_id"] == run_data["current_attempt_id"]
    assert assignment["lease_token"]
    assert assignment["config_digest"] == run_data["config_digest"]
    assert assignment["dataset_url"] == ("http://owned-storage/" + dataset.package_key)
    assert assignment["resume"] is None
    assert "native_budget" not in assignment
    assert "initialization" not in assignment

    attempt_id = uuid.UUID(assignment["attempt_id"])
    executor_fence = fence(claim, assignment)
    heartbeat = await httpx_client.post(
        f"/api/v1/internal/training/attempts/{attempt_id}/heartbeat",
        headers=executor_headers,
        json=ExecutorHeartbeat(**executor_fence).model_dump(mode="json"),
    )
    assert heartbeat.status_code == 200
    assert heartbeat.json() == {
        "stop": False,
        "reason": None,
        "lease_ttl_seconds": assignment["lease_ttl_seconds"],
        "acked_log_seq": None,
    }

    monkeypatch.setattr(
        service.storage.client,
        "generate_presigned_url",
        lambda *args, **kwargs: "https://storage.test/signed-upload",
    )
    upload = await httpx_client.post(
        f"/api/v1/internal/training/attempts/{attempt_id}/uploads",
        headers=executor_headers,
        json=ExecutorUpload(
            **executor_fence,
            artifacts=[
                {
                    "name": "metrics.json",
                    "role": "metrics",
                    "sha256": "a" * 64,
                    "size_bytes": 32,
                }
            ],
        ).model_dump(mode="json"),
    )
    assert upload.status_code == 200
    assert upload.json() == {
        "metrics.json": {
            "url": "https://storage.test/signed-upload",
            "headers": {
                "x-amz-meta-sha256": "a" * 64,
                "x-amz-meta-attempt-id": str(attempt_id),
            },
        }
    }

    recovery = await httpx_client.post(
        f"/api/v1/internal/training/attempts/{attempt_id}/recover",
        headers=executor_headers,
        json=ExecutorRecovery(
            **executor_fence,
            new_boot_id=uuid.uuid4(),
            exclusive_resource_lock=True,
            process_exited=True,
        ).model_dump(mode="json"),
    )
    assert recovery.status_code == 200
    assert recovery.json() == {"recovered": True}


async def test_undelivered_training_claim_fails_attempt_and_job_and_frees_slot(
    db_session, super_admin, httpx_client, training_config, monkeypatch
):
    owner, token = super_admin
    project, dataset = await ready_dataset(db_session, owner)
    created, _ = await create_run(httpx_client, token, project, dataset)
    claim = executor_claim()

    def disconnected(*args, **kwargs):
        raise OSError(f"signing unavailable token={TOKEN}")

    with monkeypatch.context() as patch:
        patch.setattr(service, "internal_download", disconnected)
        with pytest.raises(OSError, match="signing unavailable"):
            await service.claim(
                db_session,
                claim,
                training_authority=bind_training_authority(db_session),
            )

    db_session.expunge_all()
    run = await db_session.get(TrainingRun, uuid.UUID(created["id"]))
    attempt = await db_session.get(
        TrainingAttempt, uuid.UUID(created["current_attempt_id"])
    )
    job = await db_session.get(AsyncJob, uuid.UUID(created["async_job_id"]))
    lease = await db_session.get(TrainingResourceLease, claim.resource_id)
    assert run.current_attempt_id == attempt.id
    assert (run.status, attempt.status, job.status) == ("failed", "failed", "failed")
    assert attempt.failure["code"] == "preparation_failed"
    assert attempt.failure["stage"] == "preparing"
    assert attempt.failure["source"] == "platform"
    assert attempt.failure["config_digest"] == run.config_digest
    assert attempt.finish_request_digest and attempt.completed_at == run.completed_at
    assert job.completed_at and job.error_message == run.error_message
    assert run.error_message == attempt.error_message
    assert "signing unavailable" in job.error_message
    assert TOKEN not in str(attempt.failure) + job.error_message
    assert lease.attempt_id is None
    assert lease.fence_epoch == attempt.lease_fence_epoch

    next_run, _ = await create_run(httpx_client, token, project, dataset)
    assigned = await service.claim(
        db_session,
        executor_claim(),
        training_authority=bind_training_authority(db_session),
    )
    assert assigned["run_id"] == next_run["id"]


async def test_claim_response_replay_is_identical_and_resource_stays_exclusive(
    db_session, super_admin, httpx_client, training_config
):
    owner, token = super_admin
    project, dataset = await ready_dataset(db_session, owner)
    run, claim, assignment = await claimed_run(
        db_session, httpx_client, token, project, dataset
    )
    replay = await service.claim(
        db_session, claim, training_authority=bind_training_authority(db_session)
    )
    assert replay == assignment
    assert (
        await service.claim(
            db_session,
            executor_claim(),
            training_authority=bind_training_authority(db_session),
        )
        is None
    )
    assert (
        await db_session.get(TrainingResourceLease, "test/" + GPU)
    ).attempt_id == run.current_attempt_id
    unknown = executor_claim().model_copy(update={"recover_only": True})
    assert (
        await service.claim(
            db_session, unknown, training_authority=bind_training_authority(db_session)
        )
        is None
    )


async def test_events_replay_identically_and_reject_changed_or_skipped_sequence(
    db_session, super_admin, httpx_client, training_config
):
    owner, token = super_admin
    project, dataset = await ready_dataset(db_session, owner)
    run, claim, assignment = await claimed_run(
        db_session, httpx_client, token, project, dataset
    )
    event = {
        "sequence": 1,
        "kind": "epoch",
        "epoch": 1,
        "metrics": {"metrics/mAP50(B)": 0.1},
    }
    body = ExecutorHeartbeat(**fence(claim, assignment), events=[event])
    assert not (
        await service.heartbeat(
            db_session,
            run.current_attempt_id,
            body,
            training_authority=bind_training_authority(db_session),
        )
    )["stop"]
    await service.heartbeat(
        db_session,
        run.current_attempt_id,
        body,
        training_authority=bind_training_authority(db_session),
    )
    assert len((await db_session.scalars(select(TrainingEvent))).all()) == 1
    for bad in [{**event, "epoch": 2}, {**event, "sequence": 3}]:
        with pytest.raises(HTTPException) as error:
            await service.heartbeat(
                db_session,
                run.current_attempt_id,
                ExecutorHeartbeat(**fence(claim, assignment), events=[bad]),
                training_authority=bind_training_authority(db_session),
            )
        assert error.value.status_code == 409


async def test_cancel_retains_lease_until_exit_and_completion_ack_replays(
    db_session, super_admin, httpx_client, training_config
):
    owner, token = super_admin
    project, dataset = await ready_dataset(db_session, owner)
    run, claim, assignment = await claimed_run(
        db_session, httpx_client, token, project, dataset
    )
    response = await httpx_client.post(
        f"/api/v1/projects/{project.id}/training-runs/{run.id}/cancel",
        headers={"Authorization": f"Bearer {token}"},
    )
    assert response.status_code == 200 and response.json()["status"] == "cancelling"
    lease = await db_session.get(TrainingResourceLease, "test/" + GPU)
    assert lease.attempt_id == run.current_attempt_id
    attempt = await db_session.get(TrainingAttempt, run.current_attempt_id)
    attempt.heartbeat_at = service.now() - timedelta(hours=1)
    await db_session.flush()
    await service.observe_lost(db_session, lease)
    await db_session.refresh(run)
    assert run.status == "cancelling"
    body = ExecutorFinish(
        **fence(claim, assignment), status="succeeded", process_exited=True
    )
    done = await service.finish(
        db_session,
        attempt.id,
        body,
        training_authority=bind_training_authority(db_session),
    )
    await db_session.refresh(lease)
    assert done.status == "cancelled" and lease.attempt_id is None
    repeated = await service.finish(
        db_session,
        attempt.id,
        body,
        training_authority=bind_training_authority(db_session),
    )
    assert repeated.status == "cancelled"


async def test_queued_cancel_is_immediately_terminal(
    db_session, super_admin, httpx_client, training_config
):
    owner, token = super_admin
    project, dataset = await ready_dataset(db_session, owner)
    data, _ = await create_run(httpx_client, token, project, dataset)

    response = await httpx_client.post(
        f"/api/v1/projects/{project.id}/training-runs/{data['id']}/cancel",
        headers={"Authorization": f"Bearer {token}"},
    )

    assert response.status_code == 200 and response.json()["status"] == "cancelled"
    attempt = await db_session.get(
        TrainingAttempt, uuid.UUID(data["current_attempt_id"])
    )
    assert attempt.status == "cancelled"


async def test_executor_recovery_rechecks_boot_fence_and_preserves_cancel_precedence(
    db_session, super_admin, httpx_client, training_config
):
    owner, token = super_admin
    project, dataset = await ready_dataset(db_session, owner)
    run, claim, assignment = await claimed_run(
        db_session, httpx_client, token, project, dataset
    )
    attempt = await db_session.get(TrainingAttempt, run.current_attempt_id)
    lease = await db_session.get(TrainingResourceLease, "test/" + GPU)
    path = f"/api/v1/internal/training/attempts/{attempt.id}/recover"
    executor_headers = {"x-training-executor-token": TOKEN}

    stale = ExecutorRecovery(
        **{**fence(claim, assignment), "boot_id": uuid.uuid4()},
        new_boot_id=uuid.uuid4(),
        exclusive_resource_lock=True,
        process_exited=True,
    )
    rejected = await httpx_client.post(
        path, headers=executor_headers, json=stale.model_dump(mode="json")
    )
    assert rejected.status_code == 409
    assert run.status == attempt.status == "preparing"
    assert lease.attempt_id == attempt.id and attempt.failure is None

    cancelled = await httpx_client.post(
        f"/api/v1/projects/{project.id}/training-runs/{run.id}/cancel",
        headers={"Authorization": f"Bearer {token}"},
    )
    assert cancelled.status_code == 200 and cancelled.json()["status"] == "cancelling"
    recovery = ExecutorRecovery(
        **fence(claim, assignment),
        new_boot_id=uuid.uuid4(),
        exclusive_resource_lock=True,
        process_exited=True,
    )
    recovered = await httpx_client.post(
        path, headers=executor_headers, json=recovery.model_dump(mode="json")
    )

    assert recovered.status_code == 200 and recovered.json() == {"recovered": True}
    await db_session.refresh(run)
    await db_session.refresh(attempt)
    await db_session.refresh(lease)
    assert run.status == attempt.status == "cancelled"
    assert attempt.failure["code"] == "execution_lost"
    assert attempt.runtime["recovery_boot_id"] == str(recovery.new_boot_id)
    assert lease.attempt_id is None


async def test_lost_heartbeat_does_not_release_gpu_or_allow_new_claim(
    db_session, super_admin, httpx_client, training_config
):
    owner, token = super_admin
    project, dataset = await ready_dataset(db_session, owner)
    run, claim, assignment = await claimed_run(
        db_session, httpx_client, token, project, dataset
    )
    attempt = await db_session.get(TrainingAttempt, run.current_attempt_id)
    attempt.heartbeat_at = service.now() - timedelta(hours=1)
    await db_session.flush()
    assert (
        await service.claim(
            db_session,
            executor_claim(),
            training_authority=bind_training_authority(db_session),
        )
        is None
    )
    await db_session.refresh(run)
    assert run.status == "lost"
    lease = await db_session.get(TrainingResourceLease, "test/" + GPU)
    assert lease.attempt_id == attempt.id
    result = await service.heartbeat(
        db_session,
        attempt.id,
        ExecutorHeartbeat(
            **fence(claim, assignment),
            events=[
                {
                    "sequence": 1,
                    "kind": "epoch",
                    "epoch": 1,
                    "metrics": {"metrics/mAP50(B)": 0.5},
                }
            ],
        ),
        training_authority=bind_training_authority(db_session),
    )
    assert result == {
        "stop": True,
        "reason": "heartbeat_expired",
        "lease_ttl_seconds": assignment["lease_ttl_seconds"],
    }
    await db_session.refresh(run)
    assert run.status == "lost"
    assert run.metrics["epoch"] == 1
    with pytest.raises(HTTPException) as error:
        await service.fenced(
            db_session,
            attempt.id,
            ExecutorHeartbeat(**{**fence(claim, assignment), "boot_id": uuid.uuid4()}),
        )
    assert error.value.status_code == 409


async def test_upload_inventory_is_immutable_and_reports_uploading(
    db_session, super_admin, httpx_client, training_config, monkeypatch
):
    owner, token = super_admin
    project, dataset = await ready_dataset(db_session, owner)
    run, claim, assignment = await claimed_run(
        db_session, httpx_client, token, project, dataset
    )
    attempt = await db_session.get(TrainingAttempt, run.current_attempt_id)
    monkeypatch.setattr(
        service.storage.client,
        "generate_presigned_url",
        lambda *args, **kwargs: "https://storage.test/signed",
    )
    artifact = {"name": "train.log", "role": "log", "sha256": "a" * 64, "size_bytes": 1}
    request = ExecutorUpload(**fence(claim, assignment), artifacts=[artifact])
    first = await service.authorize_upload(db_session, attempt.id, request)
    await db_session.refresh(run)
    await db_session.refresh(attempt)
    assert run.status == attempt.status == "uploading"
    assert first == await service.authorize_upload(db_session, attempt.id, request)
    run.status = attempt.status = "cancelling"
    await service.authorize_upload(db_session, attempt.id, request)
    assert run.status == "cancelling"
    with pytest.raises(HTTPException) as changed:
        await service.authorize_upload(
            db_session,
            attempt.id,
            ExecutorUpload(
                **fence(claim, assignment), artifacts=[{**artifact, "sha256": "b" * 64}]
            ),
        )
    assert changed.value.status_code == 409


async def test_project_busy_is_retryable_and_not_revocation(
    db_session, super_admin, httpx_client, training_config, monkeypatch
):
    owner, token = super_admin
    project, dataset = await ready_dataset(db_session, owner)
    data, _ = await create_run(httpx_client, token, project, dataset)

    async def busy(_training_authority, *, project_id, actor_id, api_key_id):
        raise HTTPException(status_code=409, detail="project_busy")

    original = service.authority
    monkeypatch.setattr(service, "authority", busy)
    with pytest.raises(HTTPException) as error:
        await service.claim(
            db_session,
            executor_claim(),
            training_authority=bind_training_authority(db_session),
        )
    assert error.value.status_code == 409
    run = await db_session.get(TrainingRun, uuid.UUID(data["id"]))
    assert run.status == "queued"
    monkeypatch.setattr(service, "authority", original)
    claim = executor_claim()
    assignment = await service.claim(
        db_session, claim, training_authority=bind_training_authority(db_session)
    )
    await db_session.refresh(run)
    monkeypatch.setattr(service, "authority", busy)
    with pytest.raises(HTTPException) as error:
        await service.heartbeat(
            db_session,
            run.current_attempt_id,
            ExecutorHeartbeat(**fence(claim, assignment)),
            training_authority=bind_training_authority(db_session),
        )
    assert error.value.status_code == 409 and run.status == "preparing"


async def test_resume_requires_committed_checkpoint_and_fences_old_attempt(
    db_session, super_admin, httpx_client, training_config, monkeypatch
):
    owner, token = super_admin
    project, dataset = await ready_dataset(db_session, owner)
    run, claim, assignment = await claimed_run(
        db_session, httpx_client, token, project, dataset
    )
    old_id = run.current_attempt_id
    attempt = await service.finish(
        db_session,
        old_id,
        ExecutorFinish(
            **fence(claim, assignment), status="failed", process_exited=True
        ),
        training_authority=bind_training_authority(db_session),
    )
    path = f"/api/v1/projects/{project.id}/training-runs/{run.id}/resume"
    headers = {"Authorization": f"Bearer {token}"}
    assert (await httpx_client.post(path, headers=headers)).status_code == 409
    attempt = await db_session.get(TrainingAttempt, attempt.id)
    attempt.artifacts = {
        "checkpoint.pt": {
            "role": "checkpoint",
            "epoch": 1,
            "key": f"projects/{project.id}/runs/{run.id}/attempts/{attempt.id}/checkpoint.pt",
            "sha256": "1" * 64,
            "size_bytes": 10,
        }
    }
    await db_session.flush()
    monkeypatch.setattr(
        service.storage.client,
        "head_object",
        lambda **kwargs: {
            "ContentLength": 10,
            "Metadata": {"attempt-id": str(attempt.id), "sha256": "1" * 64},
        },
    )
    run.metrics = {"epoch": 1}
    await db_session.flush()
    response = await httpx_client.post(path, headers=headers)
    assert response.status_code == 202, response.text
    assert response.json()["config_digest"] == run.config_digest
    assert response.json()["current_attempt_id"] != str(old_id)
    assert response.json()["metrics"] == {}
    with pytest.raises(HTTPException) as error:
        await service.heartbeat(
            db_session,
            old_id,
            ExecutorHeartbeat(**fence(claim, assignment)),
            training_authority=bind_training_authority(db_session),
        )
    assert error.value.status_code == 409

    resumed_claim = executor_claim()
    resumed_response = await httpx_client.post(
        "/api/v1/internal/training/claim",
        headers={"x-training-executor-token": TOKEN},
        json=resumed_claim.model_dump(mode="json"),
    )
    assert resumed_response.status_code == 200, resumed_response.text
    resumed_assignment = resumed_response.json()["assignment"]
    resume = resumed_assignment["resume"]
    assert resume["key"].endswith("/checkpoint.pt")
    assert resume["sha256"] == "1" * 64 and resume["size_bytes"] == 10
    assert resume["epoch"] == 1
    assert "name" not in resume


async def test_artifact_digest_failure_cannot_publish_success_and_failure_frees_lease(
    db_session, super_admin, httpx_client, training_config, monkeypatch
):
    owner, token = super_admin
    project, dataset = await ready_dataset(db_session, owner)
    run, claim, assignment = await claimed_run(
        db_session, httpx_client, token, project, dataset
    )
    attempt = await db_session.get(TrainingAttempt, run.current_attempt_id)
    attempt.upload_inventory = {
        "best.pt": {
            "name": "best.pt",
            "role": "weights",
            "sha256": "0" * 64,
            "size_bytes": 3,
        }
    }

    def invalid(*args):
        raise ValueError("Artifact mismatch")

    monkeypatch.setattr(artifact_service, "verify_artifact", invalid)
    with pytest.raises(HTTPException) as error:
        await service.finish(
            db_session,
            attempt.id,
            ExecutorFinish(
                **fence(claim, assignment), status="succeeded", process_exited=True
            ),
            training_authority=bind_training_authority(db_session),
        )
    assert error.value.status_code == 422 and run.status == "preparing"
    failed = await service.finish(
        db_session,
        attempt.id,
        ExecutorFinish(
            **fence(claim, assignment), status="failed", process_exited=True
        ),
        training_authority=bind_training_authority(db_session),
    )
    assert failed.artifacts == {} and failed.status == "failed"
    assert (
        await db_session.get(TrainingResourceLease, "test/" + GPU)
    ).attempt_id is None


def test_real_artifact_stream_digest_and_partial_delete_errors(monkeypatch):
    class Client:
        def get_object(self, **kwargs):
            return {
                "ContentLength": 3,
                "Metadata": {"attempt-id": str(attempt_id)},
                "Body": io.BytesIO(b"abc"),
            }

        def list_objects_v2(self, **kwargs):
            return {"Contents": [{"Key": "owned/a"}]}

        def delete_objects(self, **kwargs):
            return {"Errors": [{"Key": "owned/a", "Code": "AccessDenied"}]}

    attempt_id = uuid.uuid4()
    client = Client()
    monkeypatch.setattr(artifact_service.storage, "client", client)
    artifact_service.verify_artifact(
        "owned/a",
        {"sha256": hashlib.sha256(b"abc").hexdigest(), "size_bytes": 3},
        attempt_id,
    )
    with pytest.raises(ValueError):
        artifact_service.verify_artifact(
            "owned/a", {"sha256": "0" * 64, "size_bytes": 3}, attempt_id
        )
    storage = StorageService.__new__(StorageService)
    storage.client, storage.bucket = client, "owned"
    with pytest.raises(RuntimeError, match="未能删除"):
        storage.delete_prefix("owned")


async def test_libreyolo_catalog_freezes_native_options_and_return_capability(
    db_session, super_admin, httpx_client, training_config, monkeypatch
):
    from tests.trainer_plugin_fixtures import (
        disable_trainer_plugin,
        seed_enabled_trainer_plugin,
    )

    owner, token = super_admin
    project, dataset = await ready_dataset(db_session, owner)
    await seed_enabled_trainer_plugin(
        db_session,
        framework_id="libreyolo",
        image_digest=IMAGE,
        base_models={"libreyolo9t": {"sha256": "3" * 64, "filename": "LibreYOLO9t.pt"}},
    )
    options = (await adapters.resolve_catalog(db_session))["items"]
    libre = next(x for x in options if x["framework"] == "libreyolo")
    assert (
        libre["capabilities"]["model_registration"] is True
        and libre["capabilities"]["resume"] is True
    )
    run, _ = await create_run(
        httpx_client,
        token,
        project,
        dataset,
        framework="libreyolo",
        base_model="libreyolo9t",
    )
    assert run["config"]["framework_version"] == "1.6.0"
    assert run["config"]["adapter_revision"] == 3
    assert run["config"]["base_model"]["sha256"] == "3" * 64
    await disable_trainer_plugin(db_session, "yoao.trainer.libreyolo")
    assert [
        x["framework"] for x in (await adapters.resolve_catalog(db_session))["items"]
    ] == ["ultralytics"]
    retained = await httpx_client.get(
        f"/api/v1/projects/{project.id}/training-runs/{run['id']}",
        headers={"Authorization": "Bearer " + token},
    )
    assert (
        retained.status_code == 200
        and retained.json()["run"]["config"] == run["config"]
    )
    assert retained.json()["registration_eligibility"]["qualified"] is True
    assert (
        retained.json()["registration_eligibility"]["qualification"]["model_size"]
        == "t"
    )
    assert (
        retained.json()["registration_eligibility"]["qualification"]["model_family"]
        == "yolo9"
    )


async def test_inflight_and_resumable_runs_block_trainer_switch_and_stay_pinned_to_v1_artifact(
    db_session, super_admin, httpx_client, training_config
):
    from app.services.trainer_plugins import build_verified_qualification_report
    from tests.trainer_plugin_fixtures import (
        ULTRALYTICS_VERSION,
        ultralytics_plugin_capabilities,
        ultralytics_plugin_manifest,
    )

    owner, token = super_admin
    auth = {"Authorization": f"Bearer {token}"}
    project, dataset = await ready_dataset(db_session, owner)
    run, claim, assignment = await claimed_run(
        db_session, httpx_client, token, project, dataset
    )
    pinned_plugin = dict(run.config["trainer_plugin"])
    assert pinned_plugin["plugin_id"] == "yoao.trainer.ultralytics"
    assert pinned_plugin["artifact"].endswith(IMAGE)

    v2_artifact = "ghcr.io/yoao-labs/trainer-ultralytics@sha256:" + "7" * 64
    v2_manifest = ultralytics_plugin_manifest(
        plugin_id="yoao.trainer.ultralytics-v2",
        version="2.0.0",
        framework_version=ULTRALYTICS_VERSION,
    )
    v2_caps = ultralytics_plugin_capabilities(
        framework_version=ULTRALYTICS_VERSION,
        base_models={
            "yolo11n": {"sha256": "2" * 64, "filename": "yolo11n.pt"},
            "yolo11n-seg": {
                "sha256": "55ed65c56c91713d23e8402371c6c49a6fd84f257f7dce452e8d70e41dcbe152",
                "filename": "yolo11n-seg.pt",
            },
        },
    )
    from app.schemas.trainer_plugin import RegisterTrainerPluginRequest
    from app.services.trainer_plugins import validate_registration_payload
    from app.services.trainer_plugins_data import TrainerPluginsPostgresData

    store = TrainerPluginsPostgresData(db_session)
    v2_payload = validate_registration_payload(
        RegisterTrainerPluginRequest(
            execution_mode="container",
            source_tier="official",
            artifact=v2_artifact,
            manifest=v2_manifest,
            capabilities_snapshot=v2_caps,
        )
    )
    v2_record = await store.register_plugin(v2_payload)
    v2_report, v2_sha = build_verified_qualification_report(
        v2_record,
        trial_evidence={
            "validate_config_ok": True,
            "real_train_ok": True,
            "exit_code": 0,
            "events_count": 4,
            "events_sha256": "a" * 64,
            "result_sha256": "b" * 64,
            "trial_published": False,
            "weights": [
                {
                    "role": "weights",
                    "path": "weights/best.pt",
                    "sha256": "8" * 64,
                    "size_bytes": 128,
                }
            ],
            "loaded_members": ["img_0001", "img_0002"],
        },
    )
    v2_qualified_rec = await store.qualify_plugin(
        {
            "plugin_id": v2_record.plugin_id,
            "expected_revision": v2_record.revision,
            "qualification_report_sha256": v2_sha,
            "qualification_report": v2_report,
        }
    )
    v2_qualified = v2_qualified_rec.model_dump(mode="json")

    switch_inflight = await httpx_client.post(
        "/api/v1/admin/trainer-plugins/yoao.trainer.ultralytics-v2/enable",
        headers=auth,
        json={"expected_revision": v2_qualified["revision"]},
    )
    assert switch_inflight.status_code == 409
    assert (
        switch_inflight.json()["detail"]["error_code"]
        == "trainer_plugin_update_deferred_inflight"
    )

    v1_get = await httpx_client.get(
        "/api/v1/admin/trainer-plugins/yoao.trainer.ultralytics",
        headers=auth,
    )
    assert v1_get.status_code == 200
    retire_inflight = await httpx_client.post(
        "/api/v1/admin/trainer-plugins/yoao.trainer.ultralytics/retire",
        headers=auth,
        json={"expected_revision": v1_get.json()["revision"]},
    )
    assert retire_inflight.status_code == 409
    assert (
        retire_inflight.json()["detail"]["error_code"]
        == "trainer_plugin_retire_blocked_inflight"
    )

    attempt_uuid = uuid.UUID(assignment["attempt_id"])
    await service.finish(
        db_session,
        attempt_uuid,
        ExecutorFinish(
            **fence(claim, assignment), status="failed", process_exited=True
        ),
        training_authority=bind_training_authority(db_session),
    )
    attempt_row = await db_session.get(TrainingAttempt, attempt_uuid)
    assert attempt_row is not None
    attempt_row.artifacts = {
        "checkpoint": {
            "role": "checkpoint",
            "key": "owned/checkpoint.pt",
            "sha256": "9" * 64,
            "size_bytes": 64,
            "epoch": 1,
        }
    }
    await db_session.flush()

    switch_resumable = await httpx_client.post(
        "/api/v1/admin/trainer-plugins/yoao.trainer.ultralytics-v2/enable",
        headers=auth,
        json={"expected_revision": v2_qualified["revision"]},
    )
    assert switch_resumable.status_code == 409
    assert (
        switch_resumable.json()["detail"]["error_code"]
        == "trainer_plugin_update_deferred_inflight"
    )

    attempt_row.artifacts = {}
    await db_session.flush()

    disable_v1 = await httpx_client.post(
        "/api/v1/admin/trainer-plugins/yoao.trainer.ultralytics/disable",
        headers=auth,
        json={"expected_revision": v1_get.json()["revision"]},
    )
    assert disable_v1.status_code == 200, disable_v1.text

    enable_v2 = await httpx_client.post(
        "/api/v1/admin/trainer-plugins/yoao.trainer.ultralytics-v2/enable",
        headers=auth,
        json={"expected_revision": v2_qualified["revision"]},
    )
    assert enable_v2.status_code == 200, enable_v2.text
    assert enable_v2.json()["status"] == "enabled"

    retire_v1 = await httpx_client.post(
        "/api/v1/admin/trainer-plugins/yoao.trainer.ultralytics/retire",
        headers=auth,
        json={"expected_revision": disable_v1.json()["revision"]},
    )
    assert retire_v1.status_code == 200, retire_v1.text

    historical = await httpx_client.get(
        f"/api/v1/projects/{project.id}/training-runs/{run.id}",
        headers=auth,
    )
    assert historical.status_code == 200
    assert historical.json()["run"]["config"]["trainer_plugin"] == pinned_plugin


async def test_d0d_assignment_emits_bounded_lease_ttl_and_recovers_confirmed_mid_run_checkpoint(
    db_session,
    super_admin,
    httpx_client,
    training_config,
    monkeypatch,
    tmp_path,
):
    from app.services import training_remote_channel as remote_channel

    owner, token = super_admin
    store = remote_channel.TrainingRemoteChannelStore(tmp_path / "d0d-channels")
    remote_channel.set_training_channel_store_override(store)
    stored_objects: dict[tuple[str, str], tuple[bytes, dict[str, str]]] = {}

    def get_object(**kwargs):
        raw, meta = stored_objects[(kwargs["Bucket"], kwargs["Key"])]
        return {
            "ContentLength": len(raw),
            "Metadata": dict(meta),
            "Body": io.BytesIO(raw),
        }

    monkeypatch.setattr(service.storage.client, "get_object", get_object)
    monkeypatch.setattr(service.storage.client, "head_object", get_object)
    try:
        project, dataset = await ready_dataset(db_session, owner)
        run, claim, assignment = await claimed_run(
            db_session, httpx_client, token, project, dataset
        )
        assert 5 <= assignment["lease_ttl_seconds"] <= 300
        assert assignment["dataset_ownership"]["project_id"] == str(project.id)
        assert assignment["dataset_ownership"]["dataset_id"] == str(dataset.id)

        attempt_id = uuid.UUID(assignment["attempt_id"])
        cp_bytes = b"confirmed-epoch-1-checkpoint"
        cp_sha = hashlib.sha256(cp_bytes).hexdigest()
        cp_urls = await service.authorize_checkpoint_upload(
            db_session,
            attempt_id,
            ExecutorUpload(
                **fence(claim, assignment),
                artifacts=[
                    {
                        "name": "checkpoint-0001.pt",
                        "role": "checkpoint",
                        "sha256": cp_sha,
                        "size_bytes": len(cp_bytes),
                        "epoch": 1,
                    }
                ],
            ),
        )
        assert "checkpoint-0001.pt" in cp_urls
        attempt_row = await db_session.get(TrainingAttempt, attempt_id)
        assert attempt_row is not None
        run_owner = service.attempt_storage_owner(run, attempt_row)
        cp_key = service.artifact_key(run_owner, attempt_id, "checkpoint-0001.pt")
        stored_objects[(run_owner.bucket, cp_key)] = (
            cp_bytes,
            {"sha256": cp_sha, "attempt-id": str(attempt_id)},
        )

        await service.recover(
            db_session,
            attempt_id,
            ExecutorRecovery(
                **fence(claim, assignment),
                new_boot_id=uuid.uuid4(),
                exclusive_resource_lock=True,
                process_exited=True,
            ),
        )
        await db_session.commit()
        await db_session.refresh(attempt_row)
        assert attempt_row.status == "failed"
        assert "checkpoint-0001.pt" in attempt_row.artifacts
        assert attempt_row.artifacts["checkpoint-0001.pt"]["sha256"] == cp_sha

        resumed = await httpx_client.post(
            f"/api/v1/projects/{project.id}/training-runs/{run.id}/resume",
            headers={"Authorization": f"Bearer {token}"},
        )
        assert resumed.status_code == 202, resumed.text
        claim2 = executor_claim()
        assignment2 = await service.claim(
            db_session, claim2, training_authority=bind_training_authority(db_session)
        )
        assert assignment2 is not None
        assert assignment2["attempt_id"] != str(attempt_id)
        assert assignment2["resume"]["sha256"] == cp_sha
        assert assignment2["resume"]["epoch"] == 1
    finally:
        remote_channel.set_training_channel_store_override(None)
