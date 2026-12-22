from __future__ import annotations

from datetime import UTC, datetime, timedelta
from types import SimpleNamespace
import uuid

import pytest
from sqlalchemy import text

from app.services import training_runs as runs_svc
from app.services.trainer_plugins import (
    local_artifact_identity_matches,
    verify_local_plugin_matches_runtime,
)
from app.services.trainer_plugins_data import TrainerPluginsPostgresData
from tests.trainer_plugin_fixtures import (
    ultralytics_plugin_capabilities,
    ultralytics_plugin_manifest,
)


def _sample_identity(
    *,
    plugin_id: str,
    node_id: str = "node-alpha",
    resource_id: str = "node-alpha:cpu-0",
    package_dir: str = "/opt/yoao/trainers/local-demo",
    package_digest: str = "1" * 64,
    entrypoint_sha256: str = "2" * 64,
    manifest_sha256: str = "3" * 64,
    lockfile_sha256: str | None = "4" * 64,
) -> dict:
    return {
        "plugin_id": plugin_id,
        "version": "1.0.0",
        "display_name": "Local Demo Trainer",
        "node_id": node_id,
        "resource_id": resource_id,
        "package_dir": package_dir,
        "entrypoint": ["python", "-m", "trainer_main"],
        "entrypoint_file": "trainer_main.py",
        "entrypoint_sha256": entrypoint_sha256,
        "lockfile": "uv.lock",
        "lockfile_sha256": lockfile_sha256,
        "manifest_sha256": manifest_sha256,
        "package_digest": package_digest,
        "resource": {"device": "cpu", "gpu_memory_mb": 0},
    }


def _sample_trial_evidence() -> dict:
    return {
        "validate_config_ok": True,
        "real_train_ok": True,
        "exit_code": 0,
        "events_count": 3,
        "events_sha256": "a" * 64,
        "result_sha256": "b" * 64,
        "trial_published": False,
        "weights": [
            {
                "role": "weights",
                "path": "weights/best.pt",
                "sha256": "c" * 64,
                "size_bytes": 128,
            }
        ],
        "loaded_members": ["img_0001", "img_0002"],
    }


@pytest.mark.asyncio
async def test_manual_register_and_qualify_rest_endpoints_removed(
    httpx_client, super_admin
):
    headers = {"Authorization": f"Bearer {super_admin[1]}"}
    reg = await httpx_client.post(
        "/api/v1/admin/trainer-plugins",
        headers=headers,
        json={},
    )
    assert reg.status_code in {404, 405}

    qual = await httpx_client.post(
        "/api/v1/admin/trainer-plugins/yoao.trainer.demo/qualify",
        headers=headers,
        json={},
    )
    assert qual.status_code in {404, 405}


@pytest.mark.asyncio
async def test_w3b_local_discovery_trial_dedup_heartbeat_sync_drift_cross_node_and_revocation(
    db_session, httpx_client, super_admin, monkeypatch
):
    from app.config import settings

    monkeypatch.setattr(settings, "plugin_security_profile", "default")
    monkeypatch.setattr(settings, "training_enabled", True)
    monkeypatch.setattr(settings, "training_heartbeat_timeout_seconds", 60)

    plugin_id = f"yoao.trainer.w3b-{uuid.uuid4().hex[:8]}"
    res_a = f"node-a-{uuid.uuid4().hex[:6]}:cpu-0"
    res_b = f"node-b-{uuid.uuid4().hex[:6]}:cpu-0"
    id_a = _sample_identity(
        plugin_id=plugin_id,
        node_id="node-a",
        resource_id=res_a,
    )
    id_b_same_files = _sample_identity(
        plugin_id=plugin_id,
        node_id="node-b",
        resource_id=res_b,
    )
    id_a_tampered = _sample_identity(
        plugin_id=plugin_id,
        node_id="node-a",
        resource_id=res_a,
        package_digest="9" * 64,
    )

    monkeypatch.setattr(
        runs_svc,
        "configured_resource_slots",
        lambda *, include_draining=False: [
            {"resource_id": res_a, "device_kind": "cpu", "draining": False},
            {"resource_id": res_b, "device_kind": "cpu", "draining": False},
        ],
    )

    headers = {"Authorization": f"Bearer {super_admin[1]}"}

    stale_time = datetime.now(UTC) - timedelta(seconds=300)
    await db_session.execute(
        text(
            "INSERT INTO public.training_resource_leases "
            "(resource_id, runtime, last_seen_at, fence_epoch) "
            "VALUES (:res, CAST(:rt AS jsonb), :seen, 0) "
            "ON CONFLICT (resource_id) DO UPDATE SET runtime = EXCLUDED.runtime, last_seen_at = EXCLUDED.last_seen_at"
        ),
        {
            "res": res_a,
            "rt": __import__("json").dumps(
                {
                    "executor_protocol": 3,
                    "trainer_protocols": ["yoao-trainer/v1"],
                    "execution_modes": ["local_process"],
                    "node_id": "node-a",
                    "discovered_local_plugins": [id_a],
                }
            ),
            "seen": stale_time,
        },
    )
    await db_session.flush()

    stale_res = await httpx_client.post(
        "/api/v1/admin/trainer-plugins/trials",
        headers=headers,
        json={
            "execution_mode": "local_process",
            "plugin_id": plugin_id,
            "target_resource_id": res_a,
            "auto_enable": True,
        },
    )
    assert stale_res.status_code == 422
    assert (
        stale_res.json()["detail"]["error_code"] == "trainer_executor_heartbeat_expired"
    )

    await db_session.execute(
        text(
            "UPDATE public.training_resource_leases SET last_seen_at = :seen WHERE resource_id = :res"
        ),
        {"res": res_a, "seen": datetime.now(UTC)},
    )
    await db_session.flush()

    bad_path = await httpx_client.post(
        "/api/v1/admin/trainer-plugins/trials",
        headers=headers,
        json={
            "execution_mode": "local_process",
            "plugin_id": plugin_id,
            "package_path": "/tmp/evil",
        },
    )
    assert bad_path.status_code == 422

    enq1 = await httpx_client.post(
        "/api/v1/admin/trainer-plugins/trials",
        headers=headers,
        json={
            "execution_mode": "local_process",
            "plugin_id": plugin_id,
            "target_resource_id": res_a,
            "artifact_digest": id_a["package_digest"],
            "auto_enable": True,
        },
    )
    assert enq1.status_code == 202, enq1.text
    job1 = enq1.json()
    assert job1["artifact_identity"]["package_digest"] == id_a["package_digest"]

    enq2 = await httpx_client.post(
        "/api/v1/admin/trainer-plugins/trials",
        headers=headers,
        json={
            "execution_mode": "local_process",
            "plugin_id": plugin_id,
            "target_resource_id": res_a,
            "artifact_digest": id_a["package_digest"],
            "auto_enable": True,
        },
    )
    assert enq2.status_code == 202
    assert enq2.json()["id"] == job1["id"]

    boot_b = uuid.uuid4()
    claim_b = await runs_svc.claim_trial_for_executor(
        db_session,
        SimpleNamespace(
            resource_id=res_b,
            executor_id="exec-b",
            boot_id=boot_b,
            claim_id=uuid.uuid4(),
            recover_only=False,
            runtime={
                "executor_protocol": 3,
                "trainer_protocols": ["yoao-trainer/v1"],
                "execution_modes": ["local_process"],
                "node_id": "node-b",
                "discovered_local_plugins": [id_b_same_files],
            },
        ),
    )
    assert claim_b is None

    boot_a = uuid.uuid4()
    claim_tampered = await runs_svc.claim_trial_for_executor(
        db_session,
        SimpleNamespace(
            resource_id=res_a,
            executor_id="exec-a",
            boot_id=boot_a,
            claim_id=uuid.uuid4(),
            recover_only=False,
            runtime={
                "executor_protocol": 3,
                "trainer_protocols": ["yoao-trainer/v1"],
                "execution_modes": ["local_process"],
                "node_id": "node-a",
                "discovered_local_plugins": [id_a_tampered],
            },
        ),
    )
    assert claim_tampered is None

    claim_ok = await runs_svc.claim_trial_for_executor(
        db_session,
        SimpleNamespace(
            resource_id=res_a,
            executor_id="exec-a",
            boot_id=boot_a,
            claim_id=uuid.uuid4(),
            recover_only=False,
            runtime={
                "executor_protocol": 3,
                "trainer_protocols": ["yoao-trainer/v1"],
                "execution_modes": ["local_process"],
                "node_id": "node-a",
                "discovered_local_plugins": [id_a],
            },
        ),
    )
    assert claim_ok is not None
    assert claim_ok["trial_id"] == job1["id"]
    assert claim_ok["artifact_identity"]["package_digest"] == id_a["package_digest"]

    fw_id = f"fw-{uuid.uuid4().hex[:8]}"
    manifest = ultralytics_plugin_manifest(
        plugin_id=plugin_id,
        version="1.0.0",
    )
    manifest["extension"]["framework_id"] = fw_id
    manifest["entrypoint"] = ["python", "-m", "trainer_main"]
    manifest["resource"] = {"device": "cpu", "gpu_memory_mb": 0}
    caps = ultralytics_plugin_capabilities()
    caps_dict = caps.model_dump(mode="json")
    caps_dict["framework_id"] = fw_id

    finished = await runs_svc.finish_trial_for_executor(
        db_session,
        uuid.UUID(job1["id"]),
        SimpleNamespace(
            executor_id="exec-a",
            boot_id=boot_a,
            lease_token=claim_ok["lease_token"],
            status="succeeded",
            exit_code=0,
            process_exited=True,
            manifest=manifest,
            capabilities_snapshot=caps_dict,
            artifact_identity=id_a,
            image_id=None,
            trial_evidence=_sample_trial_evidence(),
            error_code=None,
            error_message=None,
            logs=["trial ok"],
            log_start_seq=0,
        ),
    )
    assert finished["status"] == "succeeded", finished
    assert finished["result_plugin"]["status"] == "enabled"
    assert (
        finished["result_plugin"]["approved_artifact"]["package_digest"]
        == id_a["package_digest"]
    )

    store = TrainerPluginsPostgresData(db_session)
    approved_a = await store.list_approved_local_artifacts(
        node_id="node-a", resource_id=res_a
    )
    assert any(item["plugin_id"] == plugin_id for item in approved_a)
    approved_a_preview = await store.list_approved_local_artifacts(
        node_id="node-a", resource_id=None
    )
    assert any(item["plugin_id"] == plugin_id for item in approved_a_preview)
    approved_b = await store.list_approved_local_artifacts(
        node_id="node-b", resource_id=res_b
    )
    assert not any(item["plugin_id"] == plugin_id for item in approved_b)

    plugin_rec = await store.get_plugin(plugin_id)
    assert plugin_rec is not None
    assert verify_local_plugin_matches_runtime(
        plugin_rec,
        {"node_id": "node-a", "discovered_local_plugins": [id_a]},
        resource_id=res_a,
    )
    assert not verify_local_plugin_matches_runtime(
        plugin_rec,
        {"node_id": "node-a", "discovered_local_plugins": [id_a_tampered]},
        resource_id=res_a,
    )
    assert not verify_local_plugin_matches_runtime(
        plugin_rec,
        {"node_id": "node-b", "discovered_local_plugins": [id_b_same_files]},
        resource_id=res_b,
    )
    assert not local_artifact_identity_matches(
        id_a, {**id_a, "entrypoint_sha256": "f" * 64}
    )

    dis_res = await httpx_client.post(
        f"/api/v1/admin/trainer-plugins/{plugin_id}/disable",
        headers=headers,
        json={"expected_revision": plugin_rec.revision},
    )
    assert dis_res.status_code == 200, dis_res.text

    approved_after_revoke = await store.list_approved_local_artifacts(
        node_id="node-a", resource_id=res_a
    )
    assert not any(item["plugin_id"] == plugin_id for item in approved_after_revoke)
