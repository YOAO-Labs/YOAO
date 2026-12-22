"""PR5 tests: legacy no-host_boot_id read-only preflight and super_admin one-shot audited takeover."""

from __future__ import annotations

import hashlib
from pathlib import Path
from uuid import uuid4

from httpx import AsyncClient
import pytest
from sqlalchemy.ext.asyncio import AsyncSession

from app.api.v1 import admin_plugin_deployments as deploy_api
from app.services.inference_topology_data import InferenceTopologyData
from app.services.plugin_deploy_operations import PluginDeployJobStore
from yoao_inference_contract.plugin import (
    PluginManifest,
    PluginResourceBinding,
    PreparePluginInstallation,
)

pytestmark = pytest.mark.asyncio


def _legacy_manifest() -> PluginManifest:
    return PluginManifest.model_validate(
        {
            "plugin_id": "legacy-yolo",
            "version": "1.0.0",
            "publisher": "yoao",
            "license": "Apache-2.0",
            "artifact": "ghcr.io/yoao/yolo@sha256:" + "a" * 64,
            "sdk_compatibility": ">=1",
            "entrypoint": ["python3", "-m", "plugin"],
            "capabilities": ["inference", "detection"],
            "models": [
                {
                    "id": "detect",
                    "task": "detect",
                    "is_interactive": False,
                    "supported_prompts": ["none"],
                    "supported_inputs": ["full_image"],
                    "supported_geometric_outputs": ["bbox"],
                }
            ],
            "pools": {"models": {"cap": 1}},
            "resource": {"device": "cpu", "memory_mb": 512, "gpu_memory_mb": 0},
            "asset_manifest_sha256": "b" * 64,
            "allowed_asset_sources": ["https://example.com"],
            "managed_model_compatibility": [],
        }
    )


async def _seed_legacy_offline_installation(
    db_session: AsyncSession,
    store: PluginDeployJobStore,
    *,
    started_at: str = "2026-12-22T05:00:00Z",
    finished_at: str = "2026-12-22T05:55:00Z",
    kernel_boot_time: str = "2026-12-22T06:00:00Z",
    has_live_pids: bool = False,
    container_running: bool = False,
    occupied_ports: list[int] | None = None,
    recorded_host_boot_id: str | None = None,
):
    topology = InferenceTopologyData(db_session)
    node_id = uuid4()
    deployment = f"legacy-node-{uuid4().hex[:6]}"
    await topology.register_plugin_deploy_node(
        node_id=node_id,
        deployment=deployment,
        token_sha256=hashlib.sha256(b"legacy-secret").hexdigest(),
    )
    inst_id = uuid4()
    port = 18250
    prep = PreparePluginInstallation(
        installation_id=inst_id,
        name=f"Legacy-{inst_id.hex[:6]}",
        url=f"http://127.0.0.1:{port}/{inst_id.hex[:8]}",
        auth_token="s" * 48,
        manifest=_legacy_manifest(),
        resource=PluginResourceBinding(logical_device="cpu"),
    )
    prepared = await topology.prepare_plugin_installation(prep)
    cid = "c" * 64
    img_id = "sha256:" + "d" * 64
    launch = {
        "installation_id": str(inst_id),
        "registry_id": str(inst_id),
        "artifact": prep.manifest.artifact,
        "image_id": img_id,
        "container_id": cid,
        "resource": prep.resource.model_dump(mode="json"),
        **({"host_boot_id": recorded_host_boot_id} if recorded_host_boot_id else {}),
    }
    rec = await topology.command_plugin_installation(
        inst_id, prepared.installation.revision, "record_launch", launch
    )
    act = await topology.command_plugin_installation(
        inst_id,
        rec.installation.revision,
        "activate",
        {
            **launch,
            "endpoint": prep.url,
            "boot_id": "old-boot",
            "control_epoch": None,
            "owner_node_id": str(node_id),
        },
    )
    await db_session.commit()

    cur_boot_id = str(uuid4())
    store.record_node_heartbeat(
        {
            "deployment": deployment,
            "node_id": str(node_id),
            "runner_id": "runner-legacy",
            "runner_session_id": "runner-legacy",
            "host_boot_id": cur_boot_id,
            "kernel_boot_time": kernel_boot_time,
            "allowed_image_hosts": ["ghcr.io"],
            "docker_network": "yoao-plugins",
            "allowed_ports": [port],
            "occupied_ports": occupied_ports or [],
            "available_gpus": [],
            "owned_installations": [str(inst_id)],
            "observed_containers": [
                {
                    "installation_id": str(inst_id),
                    "container_id": cid,
                    "image_id": img_id,
                    "running": container_running,
                    "status": "running" if container_running else "exited",
                    "exit_code": None if container_running else 255,
                    "started_at": started_at,
                    "finished_at": finished_at,
                    "recorded_host_boot_id": recorded_host_boot_id,
                    "current_host_boot_id": cur_boot_id,
                    "host_boot_changed": False,
                    "has_live_pids": has_live_pids,
                }
            ],
            "docker_available": True,
        }
    )
    return {
        "inst_id": str(inst_id),
        "node_id": str(node_id),
        "deployment": deployment,
        "container_id": cid,
        "cur_boot_id": cur_boot_id,
        "revision": act.installation.revision,
        "intent_revision": act.installation.intent_revision,
    }


async def test_legacy_takeover_preflight_is_readonly_and_super_admin_only(
    httpx_client: AsyncClient,
    db_session: AsyncSession,
    super_admin,
    project_admin,
    tmp_path: Path,
    monkeypatch,
):
    _, admin_token = super_admin
    _, proj_token = project_admin
    store = PluginDeployJobStore(tmp_path / "queue")
    monkeypatch.setattr(deploy_api, "get_plugin_deploy_store", lambda: store)

    seeded = await _seed_legacy_offline_installation(db_session, store)

    r_pref_403 = await httpx_client.get(
        f"/api/v1/admin/plugin-deployments/installations/{seeded['inst_id']}/legacy-takeover-preflight",
        headers={"Authorization": f"Bearer {proj_token}"},
    )
    assert r_pref_403.status_code == 403

    takeover_body = {
        "expected_revision": seeded["revision"],
        "expected_intent_revision": seeded["intent_revision"],
        "container_id": seeded["container_id"],
        "owner_node_id": seeded["node_id"],
        "current_host_boot_id": seeded["cur_boot_id"],
        "deployment": seeded["deployment"],
        "reason": "verified pre-reboot exited container",
    }
    r_take_403 = await httpx_client.post(
        f"/api/v1/admin/plugin-deployments/installations/{seeded['inst_id']}/legacy-host-reboot-takeover",
        json=takeover_body,
        headers={"Authorization": f"Bearer {proj_token}"},
    )
    assert r_take_403.status_code == 403

    r_pref = await httpx_client.get(
        f"/api/v1/admin/plugin-deployments/installations/{seeded['inst_id']}/legacy-takeover-preflight",
        headers={"Authorization": f"Bearer {admin_token}"},
    )
    assert r_pref.status_code == 200
    body = r_pref.json()
    assert body["eligible"] is True
    assert body["blocking_reasons"] == []
    assert store.jobs() == []

    monkeypatch.setenv("PLUGIN_DEPLOYER_LEGACY_TAKEOVER_ENABLED", "0")
    r_disabled = await httpx_client.post(
        f"/api/v1/admin/plugin-deployments/installations/{seeded['inst_id']}/legacy-host-reboot-takeover",
        json=takeover_body,
        headers={"Authorization": f"Bearer {admin_token}"},
    )
    assert r_disabled.status_code == 403
    monkeypatch.setenv("PLUGIN_DEPLOYER_LEGACY_TAKEOVER_ENABLED", "1")

    r_bad_cid = await httpx_client.post(
        f"/api/v1/admin/plugin-deployments/installations/{seeded['inst_id']}/legacy-host-reboot-takeover",
        json={**takeover_body, "container_id": "f" * 64},
        headers={"Authorization": f"Bearer {admin_token}"},
    )
    assert r_bad_cid.status_code == 409

    r_bad_node = await httpx_client.post(
        f"/api/v1/admin/plugin-deployments/installations/{seeded['inst_id']}/legacy-host-reboot-takeover",
        json={**takeover_body, "owner_node_id": str(uuid4())},
        headers={"Authorization": f"Bearer {admin_token}"},
    )
    assert r_bad_node.status_code == 409

    r_ok = await httpx_client.post(
        f"/api/v1/admin/plugin-deployments/installations/{seeded['inst_id']}/legacy-host-reboot-takeover",
        json=takeover_body,
        headers={"Authorization": f"Bearer {admin_token}"},
    )
    assert r_ok.status_code == 202
    job_out = r_ok.json()
    assert job_out["action"] == "recover_inference_container"
    assert (
        job_out["request_summary"]["termination_kind"] == "legacy_host_reboot_takeover"
    )
    saved = store.read(f"{job_out['id']}.json")
    assert saved["payload"]["termination_kind"] == "legacy_host_reboot_takeover"
    assert saved["payload"]["current_host_boot_id"] == seeded["cur_boot_id"]

    pair_resp = await httpx_client.post(
        "/api/v1/admin/plugin-deployments/nodes/pair",
        json={"deployment": seeded["deployment"]},
        headers={"Authorization": f"Bearer {admin_token}"},
    )
    assert pair_resp.status_code == 200
    node_token = pair_resp.json()["token"]
    r_forged_quiesce = await httpx_client.post(
        f"/api/v1/admin/ml-integrations/plugins/installations/{seeded['inst_id']}/quiesce",
        json={
            "expected_revision": seeded["revision"],
            "offline_termination": {
                "termination_kind": "legacy_host_reboot_takeover",
                "container_id": seeded["container_id"],
                "current_host_boot_id": seeded["cur_boot_id"],
                "takeover_job_id": str(uuid4()),
            },
        },
        headers={"Authorization": f"Bearer {node_token}"},
    )
    assert r_forged_quiesce.status_code == 403
    assert (
        r_forged_quiesce.json()["detail"]["error_code"] == "legacy_takeover_unapproved"
    )


@pytest.mark.parametrize(
    ("override_kwargs", "expected_failed_key"),
    [
        ({"started_at": "2026-12-22T06:05:00Z"}, "exited_before_kernel_boot"),
        ({"has_live_pids": True}, "cgroup_zero_live_pids"),
        ({"container_running": True}, "container_not_running"),
        ({"occupied_ports": [18250]}, "host_port_free"),
        ({"recorded_host_boot_id": str(uuid4())}, "missing_host_boot_id"),
    ],
)
async def test_legacy_takeover_rejects_unsafe_preconditions(
    httpx_client: AsyncClient,
    db_session: AsyncSession,
    super_admin,
    tmp_path: Path,
    monkeypatch,
    override_kwargs,
    expected_failed_key,
):
    _, admin_token = super_admin
    store = PluginDeployJobStore(tmp_path / "queue")
    monkeypatch.setattr(deploy_api, "get_plugin_deploy_store", lambda: store)

    seeded = await _seed_legacy_offline_installation(
        db_session, store, **override_kwargs
    )

    r_pref = await httpx_client.get(
        f"/api/v1/admin/plugin-deployments/installations/{seeded['inst_id']}/legacy-takeover-preflight",
        headers={"Authorization": f"Bearer {admin_token}"},
    )
    assert r_pref.status_code == 200
    pref = r_pref.json()
    assert pref["eligible"] is False
    failed_keys = {c["key"] for c in pref["checks"] if not c["passed"]}
    assert expected_failed_key in failed_keys

    r_take = await httpx_client.post(
        f"/api/v1/admin/plugin-deployments/installations/{seeded['inst_id']}/legacy-host-reboot-takeover",
        json={
            "expected_revision": seeded["revision"],
            "expected_intent_revision": seeded["intent_revision"],
            "container_id": seeded["container_id"],
            "owner_node_id": seeded["node_id"],
            "current_host_boot_id": seeded["cur_boot_id"],
            "deployment": seeded["deployment"],
            "reason": "should be rejected",
        },
        headers={"Authorization": f"Bearer {admin_token}"},
    )
    assert r_take.status_code == 409
