"""Tests for controlled plugin container deployment queue, API RBAC, and host runner."""

from __future__ import annotations

import hashlib
import importlib.util
import json
import os
from pathlib import Path
import stat
import subprocess
import sys
import time
from types import SimpleNamespace
from unittest.mock import AsyncMock
import uuid
from uuid import uuid4

import pytest

from app.core.master_key import internal_capability_token
from app.services.plugin_deploy_operations import (
    DeployerConflict,
    DeployerTargetChanged,
    DeployerValidationError,
    PluginDeployJobStore,
    validate_digest_pinned_image,
)
from app.services.plugin_update_service import PluginUpdateStateStore
from tests.plugin_catalog_fixtures import inference_source_files
from yoao._plugin_uv import compute_source_tree_sha256
from yoao.plugin_artifact_cache import detect_local_target_machine
from yoao.contracts.inference.master_key import generate_master_key

REPO_ROOT = Path(__file__).resolve().parents[3]
RUNNER_PATH = REPO_ROOT / "scripts/ops/plugin-deployer-runner.py"


def _load_runner_module():
    spec = importlib.util.spec_from_file_location("plugin_deployer_runner", RUNNER_PATH)
    assert spec is not None and spec.loader is not None
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


def _write_heartbeat(
    store: PluginDeployJobStore,
    *,
    deployment: str = "host-a",
    runner_id: str = "runner-1",
    docker_network: str = "yoao-plugins",
    allowed_image_hosts: list[str] | None = None,
    allowed_ports: list[int] | None = None,
    available_gpus: list[dict] | None = None,
    owned_installations: list[str] | None = None,
    timestamp: float | None = None,
):
    store.write(
        "heartbeat.json",
        {
            "timestamp": time.time() if timestamp is None else timestamp,
            "deployment": deployment,
            "runner_id": runner_id,
            "allowed_image_hosts": allowed_image_hosts or ["ghcr.io"],
            "docker_network": docker_network,
            "allowed_ports": allowed_ports or [18100, 18101],
            "available_gpus": available_gpus
            or [
                {
                    "gpu_resource_id": "node0/gpu-0",
                    "physical_gpu_uuid": "GPU-11111111-2222-3333-4444-555555555555",
                    "name": "NVIDIA L40S",
                    "memory_mb": 46068,
                }
            ],
            "owned_installations": owned_installations or [],
        },
    )


def test_queue_security_permissions_symlink_cas_conflict_and_acknowledge(tmp_path):
    queue_dir = tmp_path / "queue"
    store = PluginDeployJobStore(queue_dir)
    store.prepare()
    symlink_dir = tmp_path / "queue-link"
    if os.name == "nt":
        from yoao.contracts.inference.os_primitives import check_private_path

        check_private_path(queue_dir, expect_dir=True)
        subprocess.run(
            ["cmd.exe", "/d", "/c", "mklink", "/J", symlink_dir, queue_dir],
            check=True,
        )
    else:
        assert stat.S_IMODE(os.lstat(queue_dir).st_mode) == 0o700
        symlink_dir.symlink_to(queue_dir)
    with pytest.raises(ValueError, match="symlinks"):
        PluginDeployJobStore(symlink_dir).prepare()

    _write_heartbeat(store, docker_network="host")
    assert store.heartbeat() is None

    _write_heartbeat(store, timestamp=time.time() - 60)
    assert store.heartbeat() is None

    inst_id = str(uuid4())
    _write_heartbeat(store, owned_installations=[inst_id])
    assert store.heartbeat() is not None

    valid_img = f"ghcr.io/yoao-labs/infer@sha256:{'a' * 64}"
    assert validate_digest_pinned_image(valid_img, ["ghcr.io"]) == valid_img
    with pytest.raises(ValueError, match="@sha256"):
        validate_digest_pinned_image("ghcr.io/yoao-labs/infer:latest", ["ghcr.io"])
    with pytest.raises(ValueError, match="白名单"):
        validate_digest_pinned_image(
            f"evil.example/infer@sha256:{'a' * 64}", ["ghcr.io"]
        )

    with pytest.raises(DeployerTargetChanged):
        store.reserve(
            action="deploy_inference_container",
            payload={
                "name": "infer-a",
                "image": valid_img,
                "host_port": 18100,
                "cpus": 2,
            },
            requested_by_id=str(uuid4()),
            requested_by_role="super_admin",
            expected_deployment="wrong-host",
            expected_runner_id="runner-1",
        )

    with pytest.raises(DeployerValidationError):
        store.reserve(
            action="onboard_trainer_container",
            payload={
                "image": valid_img,
                "source_tier": "official",
                "auto_enable": False,
            },
            requested_by_id=str(uuid4()),
            requested_by_role="super_admin",
            expected_deployment="host-a",
            expected_runner_id="runner-1",
        )

    with pytest.raises(DeployerValidationError, match="端口"):
        store.reserve(
            action="deploy_inference_container",
            payload={
                "name": "bad-port",
                "image": valid_img,
                "host_port": 9999,
                "cpus": 2,
            },
            requested_by_id=str(uuid4()),
            requested_by_role="super_admin",
            expected_deployment="host-a",
            expected_runner_id="runner-1",
        )

    job = store.reserve(
        action="deploy_inference_container",
        payload={
            "name": "infer-a",
            "image": valid_img,
            "host_port": 18100,
            "cpus": 2,
        },
        requested_by_id=str(uuid4()),
        requested_by_role="super_admin",
        expected_deployment="host-a",
        expected_runner_id="runner-1",
    )
    store.publish(job["id"])

    with pytest.raises(DeployerConflict) as exc_info:
        store.reserve(
            action="deploy_inference_container",
            payload={
                "name": "infer-b",
                "image": valid_img,
                "host_port": 18101,
                "cpus": 2,
            },
            requested_by_id=str(uuid4()),
            requested_by_role="super_admin",
            expected_deployment="host-a",
            expected_runner_id="runner-1",
        )
    assert exc_info.value.job_id == job["id"]

    store.event(
        job,
        "preparing",
        "runner crashed",
        status="interrupted",
        kind="error",
        uncertain=True,
    )
    assert store.status()["requires_inspection"] is True
    assert store.status()["available"] is False
    with pytest.raises(DeployerConflict):
        store.reserve(
            action="deploy_inference_container",
            payload={
                "name": "infer-b",
                "image": valid_img,
                "host_port": 18101,
                "cpus": 2,
            },
            requested_by_id=str(uuid4()),
            requested_by_role="super_admin",
            expected_deployment="host-a",
            expected_runner_id="runner-1",
        )

    store.acknowledge(job["id"])
    assert store.status()["requires_inspection"] is False
    assert store.status()["available"] is True


@pytest.mark.asyncio
async def test_plugin_deployments_api_rbac_and_project_admin_container_start(
    tmp_path, monkeypatch
):
    from httpx import ASGITransport, AsyncClient

    from app.api.v1 import admin_plugin_deployments as deploy_api
    from app.api.v1 import plugins as plugins_api
    from app.config import settings
    from app.deps import get_current_user, get_db
    from app.main import app
    from app.services import plugin_deploy_operations as ops_mod
    from app.services.audit import AuditService
    from app.services.identity_contracts import IdentityActorFacts

    monkeypatch.setattr(settings, "audit_async", False)

    queue_dir = tmp_path / "deploy-queue"
    store = PluginDeployJobStore(queue_dir)
    inst_id = uuid4()
    _write_heartbeat(store, owned_installations=[str(inst_id)])

    monkeypatch.setattr(
        ops_mod, "plugin_deploy_operations_directory", lambda: queue_dir
    )
    monkeypatch.setattr(deploy_api, "get_plugin_deploy_store", lambda: store)

    audit_calls: list[dict] = []

    async def fake_audit_log(_db, **kwargs):
        audit_calls.append(kwargs)

    monkeypatch.setattr(AuditService, "log", fake_audit_log)

    container_inst = SimpleNamespace(
        registry_id=inst_id,
        installation=SimpleNamespace(
            installation_id=inst_id,
            execution_mode="container",
            status="disabled",
            revision=3,
            source_tier="official",
            owner_node_id=None,
            desired_state="stopped",
            manifest=SimpleNamespace(
                plugin_id="yoao.infer.libreyolo",
                version="1.0.0",
                display_name="LibreYOLO 容器",
                description=None,
                homepage=None,
                capabilities=["detect"],
                asset_manifest_sha256="b" * 64,
            ),
        ),
    )

    class FakeTopology:
        def __init__(self, _db):
            pass

        async def get_plugin_deploy_node_by_deployment(self, deployment):
            return {"node_id": revoked_node_id, "status": "revoked"}

        async def list_plugin_installations(self):
            return [container_inst]

        async def get_plugin_installation(self, uid):
            return container_inst if uid == inst_id else None

        async def set_plugin_run_intent(self, installation, desired):
            installation.desired_state = desired

        async def get_plugin_installation_evidence(self, uid):
            return {
                "launch": {"container_id": "a" * 64, "image_id": "sha256:" + "b" * 64}
            }

        async def get_plugin_asset_approval(self, uid):
            return {
                "revision": 1,
                "decision": {
                    "descriptor": {"asset_manifest_sha256": "b" * 64},
                    "descriptor_sha256": "c" * 64,
                    "approved": [{"model_id": "m1", "variants": {}}],
                },
            }

    monkeypatch.setattr(plugins_api, "InferenceTopologyData", FakeTopology)

    class FakeDB:
        autoflush = False

        async def scalar(self, *_args, **_kwargs):
            return []

        async def commit(self):
            return None

        async def rollback(self):
            return None

    pm_user_id = uuid4()
    other_pm_id = uuid4()
    admin_user_id = uuid4()
    actor_state = {"id": pm_user_id, "role": "project_admin"}

    async def fake_user():
        return IdentityActorFacts(
            id=actor_state["id"],
            name="actor",
            email="actor@example.com",
            role=actor_state["role"],
            is_active=True,
        )

    async def fake_db():
        yield FakeDB()

    app.dependency_overrides[get_current_user] = fake_user
    app.dependency_overrides[get_db] = fake_db
    try:
        async with AsyncClient(
            transport=ASGITransport(app=app), base_url="http://test"
        ) as client:
            assert (
                await client.get("/api/v1/admin/plugin-deployments/status")
            ).status_code == 403
            assert (
                await client.post(
                    "/api/v1/admin/plugin-deployments/jobs",
                    json={
                        "action": "deploy_inference_container",
                        "expected_deployment": "host-a",
                        "expected_runner_id": "runner-1",
                        "deploy_inference": {
                            "name": "infer-pm",
                            "image": f"ghcr.io/yoao/infer@sha256:{'a' * 64}",
                            "host_port": 18100,
                            "cpus": 2,
                        },
                    },
                )
            ).status_code == 403

            revoked_node_id = str(uuid4())
            heartbeat = store.heartbeat("host-a")
            store.record_node_heartbeat(
                {**heartbeat, "transport": "http", "node_id": revoked_node_id}
            )
            unavailable = await client.post(
                f"/api/v1/plugins/instances/inference/{inst_id}/start",
                json={"expected_revision": 3},
            )
            assert unavailable.status_code == 503
            assert (
                unavailable.json()["detail"]["error_code"] == "host_runner_unavailable"
            )
            assert revoked_node_id not in unavailable.text
            assert "host-a" not in unavailable.text
            assert store.jobs() == []
            store.record_node_heartbeat(heartbeat)

            r_start = await client.post(
                f"/api/v1/plugins/instances/inference/{inst_id}/start",
                json={"expected_revision": 3},
            )
            assert r_start.status_code == 202
            body = r_start.json()
            assert body["status"] == "queued"
            assert container_inst.installation.desired_state == "running"
            job_id = body["job_id"]
            assert job_id is not None

            r_own = await client.get(f"/api/v1/admin/plugin-deployments/jobs/{job_id}")
            assert r_own.status_code == 200
            assert r_own.json()["deployment"] == "managed-host"

            actor_state["id"] = other_pm_id
            assert (
                await client.get(f"/api/v1/admin/plugin-deployments/jobs/{job_id}")
            ).status_code == 403

            job_doc = store.read(f"{job_id}.json")
            assert (
                job_doc["payload"]["expected_launch_identity"]["container_id"]
                == "a" * 64
            )
            store.event(job_doc, "complete", "ok", status="succeeded", kind="success")

            actor_state["id"] = admin_user_id
            actor_state["role"] = "super_admin"
            r_status = await client.get("/api/v1/admin/plugin-deployments/status")
            assert r_status.status_code == 200
            assert r_status.json()["available"] is True
            assert str(inst_id) in r_status.json()["owned_installations"]

            r_removed_trainer = await client.post(
                "/api/v1/admin/plugin-deployments/jobs",
                json={
                    "action": "onboard_trainer_container",
                    "expected_deployment": "host-a",
                    "expected_runner_id": "runner-1",
                },
            )
            assert r_removed_trainer.status_code == 422

            r_bad_img = await client.post(
                "/api/v1/admin/plugin-deployments/jobs",
                json={
                    "action": "deploy_inference_container",
                    "expected_deployment": "host-a",
                    "expected_runner_id": "runner-1",
                    "deploy_inference": {
                        "name": "infer-bad",
                        "image": "ghcr.io/yoao/infer:latest",
                        "host_port": 18100,
                        "cpus": 2,
                    },
                },
            )
            assert r_bad_img.status_code == 422

            r_ok = await client.post(
                "/api/v1/admin/plugin-deployments/jobs",
                json={
                    "action": "deploy_inference_container",
                    "expected_deployment": "host-a",
                    "expected_runner_id": "runner-1",
                    "deploy_inference": {
                        "name": "infer-ok",
                        "image": f"ghcr.io/yoao/infer@sha256:{'c' * 64}",
                        "host_port": 18100,
                        "cpus": 2,
                    },
                },
            )
            assert r_ok.status_code == 202
            admin_job_id = r_ok.json()["id"]

            actor_state["id"] = pm_user_id
            actor_state["role"] = "project_admin"
            assert (
                await client.get(
                    f"/api/v1/admin/plugin-deployments/jobs/{admin_job_id}"
                )
            ).status_code == 403
    finally:
        app.dependency_overrides.pop(get_current_user, None)
        app.dependency_overrides.pop(get_db, None)


def test_runner_executes_inference_lifecycle_and_trainer_onboarding(tmp_path):
    runner_mod = _load_runner_module()
    store = PluginDeployJobStore(tmp_path / "ops")
    state_root = tmp_path / "state"

    with pytest.raises(ValueError, match="non-host"):
        runner_mod.PluginDeployerRunner(
            deployment="local",
            api_url="http://127.0.0.1:8000",
            store=store,
            state_root=state_root,
            allowed_image_hosts=["ghcr.io"],
            docker_network="host",
            allowed_ports=[18100],
        )

    from yoao.container_runtime import ContainerImageInfo

    infer_img = f"ghcr.io/yoao-labs/infer-libreyolo@sha256:{'e' * 64}"

    infer_manifest = {
        "manifest_schema": "yoao-extension-manifest/v1",
        "extension_point": "inference",
        "plugin_id": "yoao.infer.libreyolo",
        "version": "1.0.0",
        "display_name": "LibreYOLO Infer",
        "publisher": "YOAO",
        "license": "Apache-2.0",
        "protocol_version": "yoao-inference/v2",
        "entrypoint": ["uvicorn", "main:app", "--host", "0.0.0.0", "--port", "8000"],
        "capabilities": ["inference", "detection"],
        "resource": {"memory_mb": 1024},
        "extension": {
            "execution_mode": "container",
            "sdk_compatibility": ">=1",
            "compute": {"device": "cpu", "gpu_memory_mb": 0},
            "models": [
                {
                    "id": "yolo9t",
                    "task": "detect",
                    "is_interactive": False,
                    "supported_prompts": ["none"],
                    "supported_inputs": ["full_image"],
                    "supported_geometric_outputs": ["bbox"],
                }
            ],
            "pools": {"models": {"cap": 1}},
            "asset_manifest_sha256": "a" * 64,
            "allowed_asset_sources": [],
        },
    }

    class FakeRuntime:
        def inspect_image(self, image: str):
            if image == infer_img:
                return ContainerImageInfo(
                    image_id=f"sha256:{'2' * 64}",
                    repo_digests=(infer_img,),
                    labels={"io.yoao.plugin.manifest": json.dumps(infer_manifest)},
                )
            raise RuntimeError("image not found")

    deployed_inst_id = uuid4()
    deployment_calls: list[str] = []

    class FakeDeployment:
        def __init__(self, state_dir: Path):
            self.state_dir = state_dir

        def _resp(self, status: str, rev: int):
            return SimpleNamespace(
                installation=SimpleNamespace(
                    installation_id=deployed_inst_id,
                    status=status,
                    revision=rev,
                    manifest=SimpleNamespace(
                        plugin_id="yoao.infer.libreyolo",
                        asset_manifest_sha256=None,
                    ),
                )
            )

        def prepare(self, config):
            deployment_calls.append("prepare")
            (self.state_dir / "receipt.json").write_text(
                json.dumps(
                    {"installation_id": str(deployed_inst_id), "phase": "prepared"}
                ),
                encoding="utf-8",
            )
            return self._resp("prepared", 1)

        def prepare_assets(self):
            deployment_calls.append("prepare_assets")

        def install(self, *, qualify=False):
            deployment_calls.append(f"install:qualify={qualify}")
            (self.state_dir / "receipt.json").write_text(
                json.dumps(
                    {"installation_id": str(deployed_inst_id), "phase": "active"}
                ),
                encoding="utf-8",
            )
            return self._resp("active", 2)

        def disable(self):
            deployment_calls.append("disable")
            return self._resp("disabled", 3)

        def restart(self):
            deployment_calls.append("restart")
            return self._resp("active", 4)

        def uninstall(self):
            deployment_calls.append("uninstall")
            (self.state_dir / "receipt.json").write_text(
                json.dumps(
                    {"installation_id": str(deployed_inst_id), "phase": "retired"}
                ),
                encoding="utf-8",
            )
            return self._resp("retired", 5)

    runner = runner_mod.PluginDeployerRunner(
        deployment="local-host",
        api_url="http://127.0.0.1:8000",
        store=store,
        state_root=state_root,
        allowed_image_hosts=["ghcr.io"],
        docker_network="yoao-plugins",
        allowed_ports=[18100],
        api_client=SimpleNamespace(),
        runtime=FakeRuntime(),
        deployment_factory=lambda sd: FakeDeployment(sd),
        retirement_checker=lambda _id: None,
        runner_id="runner-unit",
    )
    runner.write_heartbeat()

    j_dep = store.reserve(
        action="deploy_inference_container",
        payload={
            "name": "libreyolo-cpu",
            "image": infer_img,
            "host_port": 18100,
            "cpus": 2,
            "prepare_assets": True,
            "run_qualify": False,
        },
        requested_by_id=str(uuid4()),
        requested_by_role="super_admin",
        expected_deployment="local-host",
        expected_runner_id="runner-unit",
    )
    store.publish(j_dep["id"])
    done_dep = runner.poll_once()
    assert done_dep is not None and done_dep["status"] == "succeeded", (
        done_dep.get("error") if done_dep else None
    )
    assert done_dep["result"]["installation_id"] == str(deployed_inst_id)

    assert str(deployed_inst_id) in store.heartbeat()["owned_installations"]

    for action, expected_status in (
        ("stop_inference_container", "disabled"),
        ("start_inference_container", "active"),
        ("retire_inference_container", "retired"),
    ):
        j = store.reserve(
            action=action,
            payload={"installation_id": str(deployed_inst_id), "expected_revision": 2},
            requested_by_id=str(uuid4()),
            requested_by_role="super_admin",
            expected_deployment="local-host",
            expected_runner_id="runner-unit",
        )
        store.publish(j["id"])
        res = runner.poll_once()
        assert res is not None and res["status"] == "succeeded"
        assert res["result"]["status"] == expected_status

    assert deployment_calls == [
        "prepare",
        "install:qualify=False",
        "disable",
        "restart",
        "uninstall",
    ]
    assert str(deployed_inst_id) not in store.heartbeat()["owned_installations"]


@pytest.mark.asyncio
async def test_multi_node_http_runner_heartbeat_claim_progress_and_isolation(
    tmp_path, monkeypatch
):
    """Multi-node remote HTTP runners report heartbeats, isolate conflicts per node, and stream logs."""
    from httpx import ASGITransport, AsyncClient

    from app.api.v1 import admin_plugin_deployments as deploy_api
    from app.config import settings
    from app.deps import get_current_user, get_db
    from app.main import app
    from app.services import plugin_deploy_operations as ops_mod
    from app.services.audit import AuditService
    from app.services.identity_contracts import IdentityActorFacts
    from app.services.inference_topology_data import InferenceTopologyData

    monkeypatch.setattr(settings, "audit_async", False)
    monkeypatch.setattr(
        InferenceTopologyData,
        "get_plugin_deploy_node_by_deployment",
        AsyncMock(return_value=None),
    )
    queue_dir = tmp_path / "multi-node-queue"
    store = PluginDeployJobStore(queue_dir)
    monkeypatch.setattr(
        ops_mod, "plugin_deploy_operations_directory", lambda: queue_dir
    )
    monkeypatch.setattr(deploy_api, "get_plugin_deploy_store", lambda: store)

    async def fake_audit_log(_db, **_kwargs):
        return None

    monkeypatch.setattr(AuditService, "log", fake_audit_log)

    class FakeDB:
        autoflush = False

        async def scalar(self, *_args, **_kwargs):
            return []

        async def commit(self):
            return None

        async def rollback(self):
            return None

    admin_id = uuid4()
    actor_role = {"role": "super_admin"}

    async def fake_user():
        return IdentityActorFacts(
            id=admin_id,
            name="super",
            email="super@example.com",
            role=actor_role["role"],
            is_active=True,
        )

    async def fake_db():
        yield FakeDB()

    app.dependency_overrides[get_current_user] = fake_user
    app.dependency_overrides[get_db] = fake_db
    try:
        async with AsyncClient(
            transport=ASGITransport(app=app), base_url="http://test"
        ) as client:
            actor_role["role"] = "project_admin"
            r_forbid = await client.post(
                "/api/v1/admin/plugin-deployments/runners/heartbeat",
                json={
                    "deployment": "remote-17",
                    "runner_id": "runner-17",
                    "endpoint_host": "172.26.1.17",
                    "allowed_image_hosts": ["ghcr.io"],
                    "docker_network": "yoao-plugins",
                    "allowed_ports": [8005],
                },
            )
            assert r_forbid.status_code == 403

            actor_role["role"] = "super_admin"
            r_hb1 = await client.post(
                "/api/v1/admin/plugin-deployments/runners/heartbeat",
                json={
                    "deployment": "local-host",
                    "runner_id": "runner-local",
                    "endpoint_host": "172.17.0.1",
                    "hostname": "host-23",
                    "allowed_image_hosts": ["ghcr.io", "127.0.0.1:5050"],
                    "docker_network": "yoao-plugins",
                    "allowed_ports": [18100, 18101],
                    "available_gpus": [],
                    "owned_installations": [],
                    "recover": True,
                },
            )
            assert r_hb1.status_code == 200
            assert r_hb1.json()["online_nodes"] == 1

            r_hb2 = await client.post(
                "/api/v1/admin/plugin-deployments/runners/heartbeat",
                json={
                    "deployment": "remote-17",
                    "runner_id": "runner-17",
                    "endpoint_host": "172.26.1.17",
                    "hostname": "gpu-node-17",
                    "allowed_image_hosts": ["ghcr.io", "172.26.1.23:5050"],
                    "docker_network": "yoao-plugins",
                    "allowed_ports": [8005, 18105],
                    "available_gpus": [],
                    "owned_installations": [],
                    "recover": True,
                },
            )
            assert r_hb2.status_code == 200
            assert r_hb2.json()["online_nodes"] == 2

            r_status = await client.get("/api/v1/admin/plugin-deployments/status")
            assert r_status.status_code == 200
            status_body = r_status.json()
            assert status_body["available"] is True
            node_map = {n["deployment"]: n for n in status_body["nodes"]}
            assert set(node_map.keys()) == {"local-host", "remote-17"}
            assert node_map["remote-17"]["endpoint_host"] == "172.26.1.17"
            assert node_map["remote-17"]["transport"] == "http"
            assert node_map["remote-17"]["allowed_ports"] == [8005, 18105]

            rapidocr_img = f"172.26.1.23:5050/aap/rapidocr@sha256:{'f' * 64}"
            r_sub17 = await client.post(
                "/api/v1/admin/plugin-deployments/jobs",
                json={
                    "action": "deploy_inference_container",
                    "expected_deployment": "remote-17",
                    "expected_runner_id": "runner-17",
                    "deploy_inference": {
                        "catalog_id": "rapidocr",
                        "name": "rapidocr-17",
                        "image": rapidocr_img,
                        "host_port": 8005,
                        "cpus": 2,
                        "prepare_assets": True,
                        "run_qualify": False,
                        "source_tier": "third_party",
                    },
                },
            )
            assert r_sub17.status_code == 202
            job17_id = r_sub17.json()["id"]
            assert r_sub17.json()["deployment"] == "remote-17"
            assert r_sub17.json()["endpoint_host"] == "172.26.1.17"

            r_sub_local = await client.post(
                "/api/v1/admin/plugin-deployments/jobs",
                json={
                    "action": "deploy_inference_container",
                    "expected_deployment": "local-host",
                    "expected_runner_id": "runner-local",
                    "deploy_inference": {
                        "name": "infer-local",
                        "image": f"ghcr.io/yoao-labs/infer@sha256:{'a' * 64}",
                        "host_port": 18100,
                        "cpus": 2,
                    },
                },
            )
            assert r_sub_local.status_code == 202

            r_conflict = await client.post(
                "/api/v1/admin/plugin-deployments/jobs",
                json={
                    "action": "deploy_inference_container",
                    "expected_deployment": "remote-17",
                    "expected_runner_id": "runner-17",
                    "deploy_inference": {
                        "name": "infer-17-conflict",
                        "image": f"ghcr.io/yoao-labs/infer@sha256:{'b' * 64}",
                        "host_port": 18105,
                        "cpus": 2,
                    },
                },
            )
            assert r_conflict.status_code == 409

            r_claim = await client.post(
                "/api/v1/admin/plugin-deployments/runners/claim",
                json={"deployment": "remote-17", "runner_id": "runner-17"},
            )
            assert r_claim.status_code == 200
            claimed = r_claim.json()["job"]
            assert claimed is not None
            assert claimed["id"] == job17_id
            assert claimed["status"] == "running"
            assert claimed["phase"] == "validating"

            r_prog = await client.post(
                f"/api/v1/admin/plugin-deployments/runners/jobs/{job17_id}/progress",
                json={
                    "deployment": "remote-17",
                    "runner_id": "runner-17",
                    "phase": "pulling",
                    "message": "正在拉取 RapidOCR 镜像",
                    "log_lines": [
                        {"stream": "stdout", "line": "Pulling from aap/rapidocr"},
                        {"stream": "stdout", "line": "Digest: sha256:" + "f" * 64},
                    ],
                },
            )
            assert r_prog.status_code == 200
            prog_body = r_prog.json()
            assert "payload" not in prog_body
            assert prog_body["phase"] == "pulling"
            assert any(
                "Pulling from aap/rapidocr" in item["line"]
                for item in prog_body["logs"]
            )

            r_spoof = await client.post(
                f"/api/v1/admin/plugin-deployments/runners/jobs/{job17_id}/progress",
                json={
                    "deployment": "local-host",
                    "runner_id": "runner-local",
                    "phase": "complete",
                    "status": "succeeded",
                },
            )
            assert r_spoof.status_code == 409

            r_done = await client.post(
                f"/api/v1/admin/plugin-deployments/runners/jobs/{job17_id}/progress",
                json={
                    "deployment": "remote-17",
                    "runner_id": "runner-17",
                    "phase": "complete",
                    "status": "succeeded",
                    "kind": "success",
                    "message": "部署完成",
                    "result": {"installation_id": str(uuid4()), "status": "active"},
                },
            )
            assert r_done.status_code == 200
            assert r_done.json()["status"] == "succeeded"
            assert len(r_done.json()["logs"]) >= 4

            responses = iter((r_prog, r_done))
            transport = _load_runner_module().HttpApiJobTransport(
                "http://test",
                "runner-secret",
                http_client=SimpleNamespace(post=lambda path, json: next(responses)),
            )
            runner = {"deployment": "remote-17", "runner_id": "runner-17"}
            image = claimed["payload"]["image"]
            transport.report_progress(claimed, phase="pulling", **runner)
            assert claimed["payload"]["image"] == image
            assert claimed["phase"] == "pulling"
            finished = transport.report_progress(claimed, status="succeeded", **runner)
            assert finished == r_done.json()
    finally:
        app.dependency_overrides.pop(get_current_user, None)
        app.dependency_overrides.pop(get_db, None)


@pytest.mark.asyncio
async def test_image_resolve_build_job_node_check_onboard_and_occupied_ports(
    tmp_path, monkeypatch
):
    from httpx import ASGITransport, AsyncClient

    from app.api.v1 import admin_plugin_deployments as deploy_api
    from app.config import settings
    from app.deps import get_current_user, get_db
    from app.main import app
    from app.services import plugin_deploy_operations as ops_mod
    from app.services import plugin_image_resolver as resolver_mod
    from app.services.audit import AuditService
    from app.services.identity_contracts import IdentityActorFacts
    from app.services.inference_topology_data import InferenceTopologyData

    monkeypatch.setattr(settings, "audit_async", False)
    monkeypatch.setattr(
        InferenceTopologyData,
        "get_plugin_deploy_node_by_deployment",
        AsyncMock(return_value=None),
    )
    queue_dir = tmp_path / "p012-queue"
    store = PluginDeployJobStore(queue_dir)
    monkeypatch.setattr(
        ops_mod, "plugin_deploy_operations_directory", lambda: queue_dir
    )
    monkeypatch.setattr(deploy_api, "get_plugin_deploy_store", lambda: store)

    async def fake_audit_log(_db, **_kwargs):
        return None

    monkeypatch.setattr(AuditService, "log", fake_audit_log)

    active_rows = [
        SimpleNamespace(
            url="http://172.26.1.17:18105",
            extra_params={"plugin": {"status": "active"}},
        ),
        SimpleNamespace(
            url="http://172.26.1.17:8005",
            extra_params={"plugin": {"status": "retired"}},
        ),
    ]

    class FakeTopology:
        def __init__(self, _db):
            pass

        async def registry_catalog(self):
            return active_rows

    monkeypatch.setattr(resolver_mod, "InferenceTopologyData", FakeTopology)

    policy_state: dict[str, object] = {
        "profile": "strict",
        "trusted_networks": [],
    }

    monkeypatch.setattr(
        resolver_mod, "get_inference_security_profile", lambda: policy_state["profile"]
    )
    monkeypatch.setattr(
        resolver_mod,
        "get_trusted_internal_networks",
        lambda: list(policy_state["trusted_networks"]),
    )

    async def fake_resolve(image_ref, *, allowed_image_hosts, cached_images=()):
        parsed = resolver_mod.parse_oci_image_reference(
            image_ref, allowed_image_hosts=allowed_image_hosts
        )
        digest = parsed.digest or f"sha256:{'e' * 64}"
        return {
            "resolved_image": f"{parsed.registry_host}/{parsed.repository}@{digest}",
            "digest": digest,
            "registry_host": parsed.registry_host,
            "repository": parsed.repository,
            "tag": parsed.tag,
            "source": "registry",
            "plugin_id": "rapidocr",
            "version": "0.1.0",
            "display_name": "RapidOCR",
            "device": "cuda",
            "memory_mb": 4096,
            "gpu_memory_mb": 3072,
            "models": ["ocr-det", "ocr-rec"],
            "has_prepare_assets": True,
            "has_qualification": True,
            "asset_manifest_sha256": "d" * 64,
        }

    monkeypatch.setattr(deploy_api, "resolve_oci_image_reference", fake_resolve)

    class FakeDB:
        autoflush = False

        async def commit(self):
            return None

        async def rollback(self):
            return None

    admin_id = uuid4()

    async def fake_user():
        return IdentityActorFacts(
            id=admin_id,
            name="super",
            email="super@example.com",
            role="super_admin",
            is_active=True,
        )

    async def fake_db():
        yield FakeDB()

    app.dependency_overrides[get_current_user] = fake_user
    app.dependency_overrides[get_db] = fake_db
    try:
        async with AsyncClient(
            transport=ASGITransport(app=app), base_url="http://test"
        ) as client:
            r_hb = await client.post(
                "/api/v1/admin/plugin-deployments/runners/heartbeat",
                json={
                    "deployment": "gpu-node-17",
                    "runner_id": "runner-17",
                    "endpoint_host": "172.26.1.17",
                    "hostname": "gpu-17",
                    "allowed_image_hosts": ["ghcr.io", "172.26.1.23:5050"],
                    "docker_network": "yoao-plugins",
                    "allowed_ports": [8005, 18100, 18101, 18105],
                    "occupied_ports": [18100],
                    "available_gpus": [
                        {
                            "gpu_resource_id": "gpu-node-17/GPU-58863733-f399-e302-3980-de3a0ead6df1",
                            "physical_gpu_uuid": "GPU-58863733-f399-e302-3980-de3a0ead6df1",
                            "name": "RTX 4060",
                            "memory_mb": 8188,
                        }
                    ],
                    "owned_installations": [],
                    "docker_insecure_registries": ["172.26.1.23:5050"],
                    "build_enabled": True,
                    "allowed_build_roots": ["/opt/yoao-plugins"],
                    "allowed_git_hosts": ["github.com"],
                    "build_push_registries": ["172.26.1.23:5050"],
                    "catalog_images": [
                        {
                            "image": f"172.26.1.23:5050/aap/rapidocr@sha256:{'e' * 64}",
                            "repo_tag": "172.26.1.23:5050/aap/rapidocr:plugin-cuda-v1",
                            "registry_host": "172.26.1.23:5050",
                            "repository": "aap/rapidocr",
                            "tag": "plugin-cuda-v1",
                            "digest": f"sha256:{'e' * 64}",
                            "plugin_id": "rapidocr",
                            "version": "0.1.0",
                            "device": "cuda",
                            "gpu_memory_mb": 3072,
                            "models": ["ocr-det"],
                            "has_prepare_assets": True,
                            "has_qualification": True,
                            "source": "registry",
                        }
                    ],
                    "recover": True,
                },
            )
            assert r_hb.status_code == 200

            r_status = await client.get("/api/v1/admin/plugin-deployments/status")
            assert r_status.status_code == 200
            node17 = r_status.json()["nodes"][0]
            assert node17["occupied_ports"] == [18100, 18105]
            assert node17["free_ports"] == [8005, 18101]
            assert node17["build_enabled"] is True
            assert len(node17["catalog_images"]) == 1

            r_res = await client.post(
                "/api/v1/admin/plugin-deployments/resolve-image",
                json={
                    "image_ref": "172.26.1.23:5050/aap/rapidocr:plugin-cuda-v1",
                    "deployment": "gpu-node-17",
                },
            )
            assert r_res.status_code == 200
            assert r_res.json()["resolved_image"].endswith(f"@sha256:{'e' * 64}")
            assert r_res.json()["plugin_id"] == "rapidocr"

            r_res_bad = await client.post(
                "/api/v1/admin/plugin-deployments/resolve-image",
                json={
                    "image_ref": "evil.example.com/aap/rapidocr:latest",
                    "deployment": "gpu-node-17",
                },
            )
            assert r_res_bad.status_code == 422

            r_check1 = await client.post(
                "/api/v1/admin/plugin-deployments/nodes/gpu-node-17/check"
            )
            assert r_check1.status_code == 200
            check1 = r_check1.json()
            assert check1["can_auto_onboard"] is False
            endpoint_check1 = next(
                c for c in check1["checks"] if c["key"] == "endpoint_allowlist"
            )
            assert endpoint_check1["status"] == "action_required"
            assert check1["occupied_ports"] == [18100, 18105]
            assert check1["free_ports"] == [8005, 18101]

            policy_state["trusted_networks"] = ["172.26.1.17/32"]
            r_onboard = await client.post(
                "/api/v1/admin/plugin-deployments/nodes/gpu-node-17/onboard"
            )
            assert r_onboard.status_code == 200
            assert r_onboard.json()["readiness"]["can_auto_onboard"] is False
            endpoint_check2 = next(
                c
                for c in r_onboard.json()["readiness"]["checks"]
                if c["key"] == "endpoint_allowlist"
            )
            assert endpoint_check2["status"] == "ok"

            r_bad_build = await client.post(
                "/api/v1/admin/plugin-deployments/jobs",
                json={
                    "action": "build_plugin_image",
                    "expected_deployment": "gpu-node-17",
                    "expected_runner_id": "runner-17",
                    "build_image": {
                        "source_mode": "local_source",
                        "source_path": "/etc/passwd",
                        "target_registry": "172.26.1.23:5050",
                        "image_repo": "aap/rapidocr",
                        "image_tag": "v1",
                        "device": "cuda",
                    },
                },
            )
            assert r_bad_build.status_code == 422

            for url in (
                "https://user:private-token@github.com/example/plugin",
                "https://github.com/example/plugin?token=private-token",
                "https://github.com/example/plugin#private-token",
            ):
                rejected = await client.post(
                    "/api/v1/admin/plugin-deployments/jobs",
                    json={
                        "action": "build_plugin_image",
                        "expected_deployment": "gpu-node-17",
                        "expected_runner_id": "runner-17",
                        "build_image": {
                            "source_mode": "git_url",
                            "git_url": url,
                            "target_registry": "172.26.1.23:5050",
                            "image_repo": "aap/rapidocr",
                            "image_tag": "v1",
                        },
                    },
                )
                assert rejected.status_code == 422
                assert "private-token" not in rejected.text
            assert store.jobs() == []

            r_build = await client.post(
                "/api/v1/admin/plugin-deployments/jobs",
                json={
                    "action": "build_plugin_image",
                    "expected_deployment": "gpu-node-17",
                    "expected_runner_id": "runner-17",
                    "build_image": {
                        "catalog_id": "rapidocr",
                        "source_mode": "official_catalog",
                        "target_registry": "172.26.1.23:5050",
                        "image_repo": "aap/rapidocr",
                        "image_tag": "plugin-cuda-v2",
                        "device": "cuda",
                        "push": True,
                        "inject_sdk": True,
                    },
                },
            )
            assert r_build.status_code == 202
            build_job = r_build.json()
            assert build_job["request_summary"]["image_tag"] == "plugin-cuda-v2"
            assert build_job["request_summary"]["catalog_id"] == "rapidocr"
            sanitized = ops_mod.sanitize_job_for_project_admin(build_job)
            assert sanitized["request_summary"] is None
    finally:
        app.dependency_overrides.pop(get_current_user, None)
        app.dependency_overrides.pop(get_db, None)


def test_runner_auto_rollback_and_build_plugin_image_action(tmp_path, monkeypatch):
    runner_mod = _load_runner_module()
    queue_dir = tmp_path / "rb-queue"
    state_root = tmp_path / "rb-state"
    store = PluginDeployJobStore(queue_dir)

    prepared_id = str(uuid4())
    cancelled_calls: list[tuple[str, int]] = []
    qualify_called: list[bool] = []

    class FakePluginsApi:
        def get(self, inst_id: str):
            return SimpleNamespace(
                installation=SimpleNamespace(
                    installation_id=inst_id, status="prepared", revision=1
                )
            )

        def cancel_prepared(self, inst_id: str, expected_revision: int):
            cancelled_calls.append((inst_id, expected_revision))
            return SimpleNamespace(
                installation=SimpleNamespace(
                    installation_id=inst_id, status="retired", revision=2
                )
            )

    class FakeFailingDeployment:
        def __init__(self, state_dir: Path) -> None:
            self.state_dir = state_dir

        def prepare(self, _cfg):
            return SimpleNamespace(
                installation=SimpleNamespace(
                    installation_id=prepared_id, status="prepared", revision=1
                )
            )

        def qualify(self):
            qualify_called.append(True)
            return SimpleNamespace(sha256="a" * 64)

        def install(self, *, qualify: bool = False):
            raise RuntimeError("port bind failed: address already in use")

    class FakeRuntime:
        def inspect_image(self, _image: str):
            return SimpleNamespace(image_id="sha256:" + "1" * 64, labels={})

    import yoao.plugin_deployment as pd_mod

    monkeypatch.setattr(
        pd_mod,
        "resolve_local_plugin_config",
        lambda _spec, runtime=None: SimpleNamespace(
            config=SimpleNamespace(
                manifest=SimpleNamespace(
                    plugin_id="rapidocr",
                    version="0.1.0",
                    resource=SimpleNamespace(device="cuda"),
                )
            )
        ),
    )
    monkeypatch.setattr(pd_mod, "inspect_image", lambda _img, runtime=None: {})

    built_ref = f"127.0.0.1:5050/aap/rapidocr@sha256:{'9' * 64}"

    def fake_builder(job, reporter):
        reporter.event("building", "正在构建 RapidOCR 测试镜像")
        reporter.event("pushing", "正在推送至受控仓库")
        return {
            "image": built_ref,
            "repo_tag": "127.0.0.1:5050/aap/rapidocr:plugin-cuda-v2",
            "digest": f"sha256:{'9' * 64}",
            "plugin_id": "rapidocr",
            "device": "cuda",
        }

    runner = runner_mod.PluginDeployerRunner(
        deployment="gpu-17",
        api_url="http://127.0.0.1:8000",
        store=store,
        state_root=state_root,
        allowed_image_hosts=["127.0.0.1:5050"],
        docker_network="yoao-plugins",
        allowed_ports=[18105, 18106],
        available_gpus=[
            {
                "gpu_resource_id": "gpu-17/gpu-0",
                "physical_gpu_uuid": "GPU-11111111-2222-3333-4444-555555555555",
                "name": "RTX 4060",
                "memory_mb": 8188,
            }
        ],
        api_client=SimpleNamespace(plugins=FakePluginsApi()),
        runtime=FakeRuntime(),
        deployment_factory=lambda sd: FakeFailingDeployment(sd),
        allowed_build_roots=[str(tmp_path)],
        build_push_registries=["127.0.0.1:5050"],
        image_builder=fake_builder,
    )
    runner.write_heartbeat()

    fail_job = store.reserve(
        action="deploy_inference_container",
        payload={
            "catalog_id": "rapidocr",
            "name": "rapidocr-fail",
            "image": f"127.0.0.1:5050/aap/rapidocr@sha256:{'a' * 64}",
            "host_port": 18105,
            "cpus": 2,
            "gpu_resource_id": "gpu-17/gpu-0",
            "physical_gpu_uuid": "GPU-11111111-2222-3333-4444-555555555555",
            "prepare_assets": False,
            "run_qualify": True,
            "source_tier": "official",
        },
        requested_by_id=str(uuid4()),
        requested_by_role="super_admin",
        expected_deployment="gpu-17",
        expected_runner_id=runner.runner_id,
    )
    store.publish(fail_job["id"])
    ran_fail = runner.poll_once()
    assert ran_fail is not None
    assert ran_fail["status"] == "failed"
    assert ran_fail["requires_inspection"] is False
    assert qualify_called == [True]
    assert cancelled_calls == [(prepared_id, 1)]
    assert list(state_root.iterdir()) == []

    build_job = store.reserve(
        action="build_plugin_image",
        payload={
            "catalog_id": "rapidocr",
            "source_mode": "official_catalog",
            "target_registry": "127.0.0.1:5050",
            "image_repo": "aap/rapidocr",
            "image_tag": "plugin-cuda-v2",
            "device": "cuda",
            "push": True,
            "inject_sdk": True,
        },
        requested_by_id=str(uuid4()),
        requested_by_role="super_admin",
        expected_deployment="gpu-17",
        expected_runner_id=runner.runner_id,
    )
    store.publish(build_job["id"])
    ran_build = runner.poll_once()
    assert ran_build is not None
    assert ran_build["status"] == "succeeded"
    assert ran_build["result"]["image"] == built_ref


@pytest.mark.asyncio
async def test_delete_and_prune_plugin_deploy_jobs(tmp_path: Path, monkeypatch):
    from fastapi import FastAPI
    from httpx import ASGITransport, AsyncClient

    from app.api.v1 import admin_plugin_deployments as deploy_api
    from app.deps import get_current_user, get_db
    from app.services.identity_contracts import IdentityActorFacts

    store = PluginDeployJobStore(tmp_path / "ops")
    store.prepare()
    _write_heartbeat(store, deployment="local-host", runner_id="runner-1")
    monkeypatch.setattr(deploy_api, "get_plugin_deploy_store", lambda: store)

    payload = {
        "name": "rapidocr",
        "image": f"ghcr.io/yoao/rapidocr@sha256:{'a' * 64}",
        "host_port": 18100,
        "cpus": 2,
        "gpu_resource_id": "node0/gpu-0",
        "physical_gpu_uuid": "GPU-11111111-2222-3333-4444-555555555555",
        "prepare_assets": False,
        "run_qualify": True,
        "source_tier": "official",
    }

    failed_job = store.reserve(
        action="deploy_inference_container",
        payload=payload,
        requested_by_id=str(uuid4()),
        requested_by_role="super_admin",
        expected_deployment="local-host",
        expected_runner_id="runner-1",
    )
    store.publish(failed_job["id"])
    store.event(failed_job, "qualifying", "failed", status="failed", kind="error")

    succeeded_job = store.reserve(
        action="deploy_inference_container",
        payload=payload,
        requested_by_id=str(uuid4()),
        requested_by_role="super_admin",
        expected_deployment="local-host",
        expected_runner_id="runner-1",
    )
    store.publish(succeeded_job["id"])
    store.event(succeeded_job, "complete", "done", status="succeeded", kind="success")

    locked_job = store.reserve(
        action="deploy_inference_container",
        payload=payload,
        requested_by_id=str(uuid4()),
        requested_by_role="super_admin",
        expected_deployment="local-host",
        expected_runner_id="runner-1",
    )
    store.publish(locked_job["id"])
    store.event(
        locked_job,
        "activating",
        "interrupted",
        status="interrupted",
        kind="error",
        uncertain=True,
    )

    logged: list[dict] = []

    async def fake_audit(*_args, **kwargs):
        logged.append(kwargs)

    monkeypatch.setattr(deploy_api.AuditService, "log", fake_audit)

    class FakeDB:
        async def commit(self):
            return None

        async def rollback(self):
            return None

    async def fake_db():
        yield FakeDB()

    async def fake_user():
        return IdentityActorFacts(
            id=uuid4(),
            name="admin",
            email="admin@example.com",
            role="super_admin",
            is_active=True,
        )

    app = FastAPI()
    app.include_router(deploy_api.router, prefix="/api/v1")
    app.dependency_overrides[get_db] = fake_db
    app.dependency_overrides[get_current_user] = fake_user

    async with AsyncClient(
        transport=ASGITransport(app=app), base_url="http://test"
    ) as client:
        locked_resp = await client.delete(
            f"/api/v1/admin/plugin-deployments/jobs/{locked_job['id']}"
        )
        assert locked_resp.status_code == 409

        prune_resp = await client.post(
            "/api/v1/admin/plugin-deployments/jobs/prune",
            json={"statuses": ["failed", "interrupted"]},
        )
        assert prune_resp.status_code == 200
        prune_body = prune_resp.json()
        assert prune_body["deleted_ids"] == [failed_job["id"]]
        assert prune_body["deleted_count"] == 1
        assert prune_body["skipped_count"] == 1

        selected = await client.post(
            "/api/v1/admin/plugin-deployments/jobs/prune",
            json={
                "statuses": ["failed", "interrupted"],
                "job_ids": [
                    job["id"] for job in (failed_job, locked_job, succeeded_job)
                ],
            },
        )
        assert selected.status_code == 200
        assert selected.json() == {
            "deleted_ids": [],
            "deleted_count": 0,
            "skipped_count": 3,
        }
        stale_ack = await client.post(
            f"/api/v1/admin/plugin-deployments/jobs/{succeeded_job['id']}/acknowledge"
        )
        assert stale_ack.status_code == 409

        del_ok = await client.delete(
            f"/api/v1/admin/plugin-deployments/jobs/{succeeded_job['id']}"
        )
        assert del_ok.status_code == 200
        assert del_ok.json() == {"deleted": True, "job_id": succeeded_job["id"]}

        missing = await client.delete(
            f"/api/v1/admin/plugin-deployments/jobs/{succeeded_job['id']}"
        )
        assert missing.status_code == 404

    remaining_ids = [job["id"] for job in store.jobs()]
    assert remaining_ids == [locked_job["id"]]


def test_notification_channel_container_actions_removed_and_legacy_reclaim_works(
    tmp_path, monkeypatch
):
    import subprocess

    queue_dir = tmp_path / "notif-removed-queue"
    store = PluginDeployJobStore(queue_dir)
    _write_heartbeat(
        store, deployment="node-notif", runner_id="runner-n1", allowed_ports=[18120]
    )

    with pytest.raises(DeployerValidationError):
        store.reserve(
            action="deploy_notification_channel_container",  # type: ignore[arg-type]
            payload={
                "channel_id": "feishu_dm",
                "image": "ghcr.io/yoao-labs/x@sha256:" + "a" * 64,
                "host_port": 18120,
            },
            requested_by_id=str(uuid4()),
            requested_by_role="super_admin",
            expected_deployment="node-notif",
            expected_runner_id="runner-n1",
        )

    runner_mod = _load_runner_module()
    state_root = tmp_path / "runner-state"
    legacy_dir = state_root / "notification-channels" / "feishu_dm"
    secrets_dir = legacy_dir / "secrets"
    secrets_dir.mkdir(parents=True)
    (secrets_dir / "YOAO_CHANNEL_AUTH_TOKEN").write_text("old-token", encoding="utf-8")
    (legacy_dir / "receipt.json").write_text(
        json.dumps(
            {
                "channel_id": "feishu_dm",
                "container_name": "yoao-notif-feishu-dm",
                "deployment": "node-a",
                "phase": "active",
            }
        ),
        encoding="utf-8",
    )

    other_dir = state_root / "notification-channels" / "other_node_dm"
    other_dir.mkdir(parents=True)
    (other_dir / "receipt.json").write_text(
        json.dumps(
            {
                "channel_id": "other_node_dm",
                "container_name": "yoao-notif-other",
                "deployment": "node-b",
                "phase": "active",
            }
        ),
        encoding="utf-8",
    )

    docker_cmds: list[list[str]] = []
    monkeypatch.setattr(
        subprocess,
        "run",
        lambda cmd, **_kwargs: (
            docker_cmds.append(list(cmd)),
            SimpleNamespace(returncode=0, stdout="", stderr=""),
        )[1],
    )

    runner = runner_mod.PluginDeployerRunner(
        deployment="node-a",
        api_url="http://127.0.0.1:8000",
        store=store,
        state_root=state_root,
        allowed_image_hosts=["ghcr.io"],
        docker_network="yoao-plugins",
        allowed_ports=[18140],
        endpoint_host="10.10.10.5",
        available_gpus=[],
    )

    reclaimed = runner.reclaim_legacy_notification_containers()
    assert reclaimed == [
        {"channel_id": "feishu_dm", "container_name": "yoao-notif-feishu-dm"}
    ]
    assert [
        "docker",
        "--context",
        "default",
        "rm",
        "-f",
        "yoao-notif-feishu-dm",
    ] in docker_cmds
    assert not secrets_dir.exists()
    updated_receipt = json.loads(
        (legacy_dir / "receipt.json").read_text(encoding="utf-8")
    )
    assert updated_receipt["phase"] == "retired"
    assert runner.reclaim_legacy_notification_containers() == []


@pytest.mark.asyncio
async def test_scoped_deployer_token_grants_runner_routes_and_rejects_general_routes(
    tmp_path, monkeypatch
):
    from fastapi import FastAPI
    import httpx
    from app.api.v1.admin_plugin_deployments import router as deploy_router
    from app.api.v1.system_settings import router as settings_router
    from app.config import settings
    from app.deps import get_db

    queue_dir = tmp_path / "queue"
    monkeypatch.setattr(settings, "plugin_deploy_operations_dir", str(queue_dir))
    monkeypatch.setenv("YOAO_MASTER_KEY", generate_master_key())
    scoped_token = internal_capability_token("deployer_runner")

    app = FastAPI()
    app.include_router(deploy_router, prefix="/api/v1")
    app.include_router(settings_router, prefix="/api/v1/settings")

    async def fake_db():
        yield SimpleNamespace(autoflush=False, scalar=AsyncMock(return_value=None))

    app.dependency_overrides[get_db] = fake_db

    transport = httpx.ASGITransport(app=app)
    async with httpx.AsyncClient(transport=transport, base_url="http://test") as client:
        hb_resp = await client.post(
            "/api/v1/admin/plugin-deployments/runners/heartbeat",
            headers={"Authorization": f"Bearer {scoped_token}"},
            json={
                "deployment": "local",
                "runner_id": "runner-scoped-1",
                "endpoint_host": "127.0.0.1",
                "allowed_image_hosts": ["ghcr.io"],
                "docker_network": "yoao-plugins",
                "allowed_ports": [18100, 18101],
            },
        )
        assert hb_resp.status_code == 200
        assert hb_resp.json()["deployment"] == "local"

        claim_resp = await client.post(
            "/api/v1/admin/plugin-deployments/runners/claim",
            headers={"Authorization": f"Bearer {scoped_token}"},
            json={"deployment": "local", "runner_id": "runner-scoped-1"},
        )
        assert claim_resp.status_code == 200
        assert claim_resp.json()["job"] is None

        status_resp = await client.get(
            "/api/v1/admin/plugin-deployments/status",
            headers={"Authorization": f"Bearer {scoped_token}"},
        )
        assert status_resp.status_code == 401

        settings_resp = await client.get(
            "/api/v1/settings/plugins",
            headers={"Authorization": f"Bearer {scoped_token}"},
        )
        assert settings_resp.status_code == 401


def _ocr_image_manifest(image: str, device: str) -> dict:
    return {
        "plugin_id": "rapidocr",
        "version": "1.0.0",
        "publisher": "YOAO",
        "license": "Apache-2.0",
        "artifact": image,
        "entrypoint": ["python", "-m", "server", "--port", "8000"],
        "capabilities": ["inference", "ocr"],
        "resource": {
            "device": device,
            "memory_mb": 2048,
            "gpu_memory_mb": 2048 if device == "cuda" else 0,
        },
        "models": [
            {
                "id": "ocr-det",
                "task": "ocr",
                "is_interactive": False,
                "supported_prompts": ["none"],
                "supported_inputs": ["full_image"],
                "supported_geometric_outputs": ["bbox"],
            }
        ],
        "pools": {"ocr": {"cap": 1}},
        "asset_manifest_sha256": "b" * 64,
    }


def test_cuda_without_gpu_refused_port_conflict_and_failure_cleanup(
    tmp_path, monkeypatch
):
    import yoao.plugin_deployment as pd

    runner_mod = _load_runner_module()
    store = PluginDeployJobStore(tmp_path / "queue")
    state_root = tmp_path / "state"
    state_root.mkdir(mode=0o700)

    sibling_dir = state_root / "inst-existing"
    sibling_dir.mkdir(mode=0o700)
    (sibling_dir / "receipt.json").write_text(
        json.dumps({"installation_id": str(uuid4())}), encoding="utf-8"
    )
    shared_weights = tmp_path / "shared-weights.onnx"
    shared_weights.write_bytes(b"weights-data")

    image = f"ghcr.io/yoao-labs/rapidocr-cuda@sha256:{'a' * 64}"
    cuda_manifest = _ocr_image_manifest(image, "cuda")
    cpu_manifest = _ocr_image_manifest(image, "cpu")

    fake_runtime = SimpleNamespace(
        inspect_image=lambda _img: SimpleNamespace(image_id=f"sha256:{'c' * 64}")
    )
    runner = runner_mod.PluginDeployerRunner(
        deployment="local",
        api_url="http://127.0.0.1:8000",
        store=store,
        state_root=state_root,
        allowed_image_hosts=["ghcr.io"],
        docker_network="yoao-plugins",
        allowed_ports=[18100, 18101],
        endpoint_host="127.0.0.1",
        available_gpus=[],
        runtime=fake_runtime,
    )
    monkeypatch.setattr(runner, "_current_occupied_ports", lambda: [18101])
    monkeypatch.setattr(
        pd,
        "inspect_image",
        lambda _img, runtime=None: {
            "image_id": f"sha256:{'c' * 64}",
            "manifest": cuda_manifest,
            "prepare_assets_command": ["python", "/app/prepare_assets.py"],
            "qualification_command": None,
        },
    )

    class _NoopReporter:
        def event(self, *_args, **_kwargs):
            return None

        def log(self, *_args, **_kwargs):
            return None

        def flush(self):
            return None

    reporter = _NoopReporter()

    with pytest.raises(runner_mod.DeployerRunnerError, match="CUDA GPU") as cuda_exc:
        runner._deploy_inference_container(
            {
                "id": str(uuid4()),
                "action": "deploy_inference_container",
                "payload": {
                    "name": "ocr-gpu",
                    "image": image,
                    "host_port": 18100,
                    "cpus": 2,
                    "source_tier": "official",
                },
            },
            reporter,
        )
    assert cuda_exc.value.rolled_back is True

    with pytest.raises(runner_mod.DeployerRunnerError, match="已被.*占用") as port_exc:
        runner._deploy_inference_container(
            {
                "id": str(uuid4()),
                "action": "deploy_inference_container",
                "payload": {
                    "name": "ocr-busy",
                    "image": image,
                    "host_port": 18101,
                    "cpus": 2,
                    "source_tier": "official",
                },
            },
            reporter,
        )
    assert port_exc.value.rolled_back is True

    prepared_id = uuid4()
    cancelled_ids: list[str] = []

    class _FailingDeployment:
        def prepare(self, _cfg):
            return SimpleNamespace(
                installation=SimpleNamespace(
                    installation_id=prepared_id, status="prepared", revision=1
                )
            )

        def prepare_assets(self):
            raise RuntimeError("download interrupted")

    monkeypatch.setattr(
        pd,
        "inspect_image",
        lambda _img, runtime=None: {
            "image_id": f"sha256:{'c' * 64}",
            "manifest": cpu_manifest,
            "prepare_assets_command": ["python", "/app/prepare_assets.py"],
            "qualification_command": None,
        },
    )
    monkeypatch.setattr(
        pd,
        "resolve_local_plugin_config",
        lambda _spec, runtime=None: SimpleNamespace(
            config=SimpleNamespace(
                manifest=SimpleNamespace(
                    plugin_id="rapidocr",
                    version="1.0.0",
                    resource=SimpleNamespace(device="cpu"),
                )
            )
        ),
    )
    monkeypatch.setattr(runner, "_make_deployment", lambda _d: _FailingDeployment())
    monkeypatch.setattr(
        runner,
        "_cancel_prepared_installation",
        lambda inst_id, _rep: (cancelled_ids.append(inst_id), True)[1],
    )

    with pytest.raises(
        runner_mod.DeployerRunnerError, match="download interrupted"
    ) as fail_exc:
        runner._deploy_inference_container(
            {
                "id": str(uuid4()),
                "action": "deploy_inference_container",
                "payload": {
                    "name": "ocr-cpu",
                    "image": image,
                    "host_port": 18100,
                    "cpus": 2,
                    "prepare_assets": True,
                    "source_tier": "official",
                },
            },
            reporter,
        )
    assert fail_exc.value.rolled_back is True
    assert cancelled_ids == [str(prepared_id)]
    assert [p.name for p in state_root.iterdir()] == ["inst-existing"]
    assert shared_weights.is_file()


def test_lan_official_auto_approves_assets_and_rejects_tampered_weights(
    tmp_path,
):
    import hashlib

    runner_mod = _load_runner_module()
    store = PluginDeployJobStore(tmp_path / "queue")
    state_root = tmp_path / "state"
    state_dir = state_root / "inst-1"
    data_dir = state_dir / "data"
    model_file = data_dir / "models" / "v5" / "det.onnx"
    model_file.parent.mkdir(parents=True)
    model_bytes = b"verified-onnx-weights"
    model_file.write_bytes(model_bytes)
    file_sha = hashlib.sha256(model_bytes).hexdigest()

    assets_bytes = (
        json.dumps(
            {"files": [{"path": "v5/det.onnx", "sha256": file_sha}]},
            sort_keys=True,
            separators=(",", ":"),
        )
        + "\n"
    ).encode("utf-8")
    (data_dir / "assets.json").write_bytes(assets_bytes)
    manifest_sha = hashlib.sha256(assets_bytes).hexdigest()

    approved_calls: list[tuple] = []

    class _FakeDeployment:
        def approve_assets(self, descriptor, approved, expected_revision):
            approved_calls.append((descriptor, approved, expected_revision))

    class _NoopReporter:
        def log(self, *_args, **_kwargs):
            return None

    inst = SimpleNamespace(
        installation_id=uuid4(),
        status="active",
        revision=2,
        manifest=SimpleNamespace(
            plugin_id="rapidocr",
            version="1.0.0",
            artifact=f"ghcr.io/yoao-labs/rapidocr@sha256:{'a' * 64}",
            asset_manifest_sha256=manifest_sha,
            models=[SimpleNamespace(id="rapidocr-v5")],
        ),
    )

    runner = runner_mod.PluginDeployerRunner(
        deployment="local",
        api_url="http://127.0.0.1:8000",
        store=store,
        state_root=state_root,
        allowed_image_hosts=["ghcr.io"],
        docker_network="yoao-plugins",
        allowed_ports=[18100],
        endpoint_host="127.0.0.1",
        available_gpus=[],
    )

    ok = runner._auto_approve_official_assets(
        _FakeDeployment(), state_dir, inst, _NoopReporter()
    )
    assert ok is True
    assert len(approved_calls) == 1
    descriptor, approved, expected_rev = approved_calls[0]
    assert descriptor.asset_manifest_sha256 == manifest_sha
    assert len(approved) == 1 and approved[0].model_id == "rapidocr-v5"
    assert expected_rev == 0

    model_file.write_bytes(b"tampered-bytes")
    with pytest.raises(runner_mod.DeployerRunnerError, match="摘要不匹配"):
        runner._auto_approve_official_assets(
            _FakeDeployment(), state_dir, inst, _NoopReporter()
        )


@pytest.mark.parametrize("uv_available", [False, True])
def test_docker_probe_timeout_preserves_heartbeat_and_recovers(
    tmp_path, monkeypatch, uv_available
):
    runner_mod = _load_runner_module()
    store = PluginDeployJobStore(tmp_path / "queue")
    runner = runner_mod.PluginDeployerRunner(
        deployment="local",
        api_url="http://127.0.0.1:8000",
        store=store,
        state_root=tmp_path / "state",
        allowed_image_hosts=["ghcr.io"],
        docker_network="yoao-plugins",
        allowed_ports=[18100],
        allowed_git_hosts=["github.com"],
        uv_prober=lambda: uv_available,
        port_prober=lambda _: [],
        catalog_prober=lambda _: [],
    )

    def probe(cmd, *, timeout, **kwargs):
        assert cmd[:4] == ["docker", "--context", "default", "info"]
        if cmd[-1] == "{{json .RegistryConfig}}" or outcome == "timeout":
            raise subprocess.TimeoutExpired(cmd, timeout)
        return subprocess.CompletedProcess(
            cmd, returncode=int(outcome == "offline"), stdout="27.0.0"
        )

    monkeypatch.setattr(runner_mod.shutil, "which", lambda name: name)
    monkeypatch.setattr(subprocess, "run", probe)
    for outcome in ("online", "timeout", "offline", "online"):
        runner.write_heartbeat()
        (node,) = store.status()["nodes"]
        docker_available = outcome == "online"
        assert node["online"] is True
        assert node["available"] is (docker_available or uv_available)
        assert node["docker_available"] is docker_available
        assert node["build_enabled"] is docker_available
        assert node["uv_available"] is uv_available
        assert node["execution_modes"] == (
            ["container"] if docker_available else []
        ) + (["uv_venv"] if uv_available else [])


def test_logs_redacts_secrets_and_uninstall_failure_marks_requires_inspection(
    tmp_path, monkeypatch
):
    runner_mod = _load_runner_module()
    store = PluginDeployJobStore(tmp_path / "queue")
    state_root = tmp_path / "state"
    inst_id = str(uuid4())
    inst_dir = state_root / "inst-abc"
    inst_dir.mkdir(parents=True, mode=0o700)
    (inst_dir / "receipt.json").write_text(
        json.dumps({"installation_id": inst_id, "token": "super-secret-plugin-token"}),
        encoding="utf-8",
    )

    runner = runner_mod.PluginDeployerRunner(
        deployment="local",
        api_url="http://127.0.0.1:8000",
        store=store,
        state_root=state_root,
        allowed_image_hosts=["ghcr.io"],
        docker_network="yoao-plugins",
        allowed_ports=[18100],
        endpoint_host="127.0.0.1",
        available_gpus=[],
        api_token="runner-api-secret-token",
        runtime=SimpleNamespace(),
        uv_prober=lambda: False,
        retirement_checker=lambda _id: None,
    )

    def read_logs(cmd, **kwargs):
        assert cmd[:4] == ["docker", "--context", "default", "logs"]
        return subprocess.CompletedProcess(
            cmd,
            returncode=0,
            stdout="started ok\nAuthorization: Bearer super-secret-plugin-token\nkey=runner-api-secret-token\n",
            stderr="",
        )

    monkeypatch.setattr(subprocess, "run", read_logs)
    runner.write_heartbeat()

    log_job = store.reserve(
        action="logs_inference_container",
        payload={"installation_id": inst_id, "expected_revision": 1, "tail": 50},
        requested_by_id=str(uuid4()),
        requested_by_role="super_admin",
        expected_deployment="local",
        expected_runner_id=runner.runner_id,
    )
    store.publish(log_job["id"])
    done_logs = runner.poll_once()
    assert done_logs is not None
    assert done_logs["status"] == "succeeded"
    joined = "\n".join(done_logs["result"]["lines"])
    assert "super-secret-plugin-token" not in joined
    assert "runner-api-secret-token" not in joined
    assert "[REDACTED]" in joined

    class _StuckUninstallDeployment:
        def uninstall(self):
            raise RuntimeError("Owned container still exists after stop_and_remove")

    monkeypatch.setattr(
        runner, "_make_deployment", lambda _d: _StuckUninstallDeployment()
    )
    retire_job = store.reserve(
        action="retire_inference_container",
        payload={"installation_id": inst_id, "expected_revision": 1},
        requested_by_id=str(uuid4()),
        requested_by_role="super_admin",
        expected_deployment="local",
        expected_runner_id=runner.runner_id,
    )
    store.publish(retire_job["id"])
    failed_retire = runner.poll_once()
    assert failed_retire is not None
    assert failed_retire["status"] == "failed"
    assert failed_retire["requires_inspection"] is True
    assert store.status()["requires_inspection"] is True


def _local_uv_deployment(
    directory: Path, plugin_id: str, version: str = "1.0.0"
) -> dict:
    target = detect_local_target_machine()
    files = inference_source_files(
        plugin_id,
        version,
        [
            {
                "execution_mode": "uv_venv",
                "os": target.os,
                "arch": target.arch,
                "device": "cpu",
                "entrypoint": ["python", "serve.py"],
                "gpu_memory_mb": 0,
            }
        ],
    )
    directory.mkdir(parents=True)
    for name, data in files.items():
        (directory / name).write_bytes(data)
    return {
        "local_source": {
            "path": str(directory),
            "source_tree_sha256": compute_source_tree_sha256(directory),
        },
        "approved_source_snapshot": True,
        "source_tier": "third_party",
        "catalog_verified_official": False,
        "catalog_expected_identity": {
            "expected_plugin_ids": [plugin_id],
            "expected_target_device": "cpu",
            "expected_execution_mode": "uv_venv",
        },
    }


@pytest.mark.parametrize("change_before_start", [False, True])
def test_uv_venv_queue_validation_and_runner_lifecycle(
    tmp_path, monkeypatch, change_before_start
):
    import yoao._plugin_uv as uv_mod

    runner_mod = _load_runner_module()
    store = PluginDeployJobStore(tmp_path / "queue")
    state_root = tmp_path / "state"
    pkg_root = tmp_path / "plugins"
    pkg_dir = pkg_root / "uv-ocr"
    source = _local_uv_deployment(pkg_dir, "yoao.infer.uvocr")
    monkeypatch.setenv("YOAO_AUTO_PIP_MIRROR", "0")

    api_state: dict[str, object] = {"status": "prepared", "rev": 1, "inst_id": None}
    api_calls: list[str] = []

    class _FakePluginsClient:
        def prepare(self, req):
            api_calls.append("prepare")
            api_state["inst_id"] = req.installation_id
            api_state["manifest"] = req.manifest
            api_state["status"] = "prepared"
            api_state["rev"] = 1
            return SimpleNamespace(
                registry_id=req.installation_id,
                installation=SimpleNamespace(
                    installation_id=req.installation_id,
                    status="prepared",
                    revision=1,
                    manifest=req.manifest,
                ),
            )

        def get(self, _inst_id):
            return SimpleNamespace(
                registry_id=api_state["inst_id"],
                installation=SimpleNamespace(
                    installation_id=api_state["inst_id"],
                    status=api_state["status"],
                    revision=api_state["rev"],
                    manifest=api_state["manifest"],
                ),
            )

        def activate(self, _inst_id, req):
            assert req.process_receipt is not None and req.receipt is None
            api_calls.append("activate")
            api_state["status"] = "active"
            api_state["rev"] = int(api_state["rev"]) + 1
            return self.get(_inst_id)

        def disable(self, _inst_id, _rev):
            api_calls.append("disable")
            api_state["status"] = "disabled"
            api_state["rev"] = int(api_state["rev"]) + 1
            return self.get(_inst_id)

        def quiesce(self, _inst_id, _rev):
            api_calls.append("quiesce")
            api_state["rev"] = int(api_state["rev"]) + 1
            return self.get(_inst_id)

        def retire(self, _inst_id, _rev):
            api_calls.append("retire")
            api_state["status"] = "retired"
            api_state["rev"] = int(api_state["rev"]) + 1
            return self.get(_inst_id)

    venv_builds: list[str] = []

    def fake_ensure_venv(venv_dir, _pkg, _lock_path, lock_sha, **_kwargs):
        marker = venv_dir / ".yoao-lock-sha256"
        py = venv_dir / "bin" / "python"
        if py.is_file() and marker.is_file() and marker.read_text().strip() == lock_sha:
            return py, False
        venv_builds.append(lock_sha)
        py.parent.mkdir(parents=True, exist_ok=True)
        py.symlink_to(sys.executable)
        marker.write_text(lock_sha + "\n", encoding="utf-8")
        return py, True

    def fake_spawn(**kwargs):
        from yoao.contracts.inference.plugin import PluginProcessLaunchReceipt

        log_dir = kwargs["state_dir"] / "logs"
        log_dir.mkdir(parents=True, exist_ok=True)
        (log_dir / "plugin.log").write_text(
            f"uv plugin up\nBearer {kwargs['auth_token']}\n", encoding="utf-8"
        )
        return (
            PluginProcessLaunchReceipt(
                installation_id=kwargs["installation_id"],
                registry_id=kwargs["registry_id"],
                pid=43210,
                pgid=43210,
                start_ticks="777888",
                launch_generation=int(kwargs.get("launch_generation", 1)),
                python_executable=str(kwargs["venv_dir"] / "bin" / "python"),
                venv_path=str(kwargs["venv_dir"]),
                entrypoint=list(kwargs["entrypoint"]),
                lockfile_sha256=kwargs["lockfile_sha256"],
                entrypoint_sha256=kwargs["entrypoint_sha256"],
                resource=kwargs["resource"],
            ),
            "boot-abc",
        )

    stopped_pids: list[int] = []
    monkeypatch.setattr(uv_mod, "ensure_isolated_venv", fake_ensure_venv)
    monkeypatch.setattr(uv_mod, "spawn_uv_plugin_process", fake_spawn)
    monkeypatch.setattr(
        uv_mod,
        "stop_uv_plugin_process",
        lambda **kw: (stopped_pids.append(kw["pid"]), "stopped")[1],
    )

    runner = runner_mod.PluginDeployerRunner(
        deployment="uv-node",
        api_url="http://127.0.0.1:8000",
        store=store,
        state_root=state_root,
        allowed_image_hosts=["ghcr.io"],
        docker_network="yoao-plugins",
        allowed_ports=[18105],
        endpoint_host="127.0.0.1",
        available_gpus=[],
        allowed_build_roots=[str(pkg_root)],
        api_client=SimpleNamespace(plugins=_FakePluginsClient()),
        docker_prober=lambda: False,
        uv_prober=lambda: True,
        port_prober=lambda _: [],
        retirement_checker=lambda _id: None,
    )
    monkeypatch.setattr(runner, "_wait_local_http_ready", lambda *_a, **_kw: None)
    runner.write_heartbeat()

    status_doc = store.status()
    assert status_doc["available"] is True
    assert status_doc["nodes"][0]["docker_available"] is False
    assert status_doc["nodes"][0]["uv_available"] is True
    assert status_doc["nodes"][0]["execution_modes"] == ["uv_venv"]

    def reserve(**overrides):
        return store.reserve(
            action="deploy_inference_uv",
            payload={"name": "uv-ocr-1", "host_port": 18105, **source, **overrides},
            requested_by_id=str(uuid4()),
            requested_by_role="super_admin",
            expected_deployment="uv-node",
            expected_runner_id=runner.runner_id,
        )

    with pytest.raises(DeployerValidationError):
        reserve(local_source={"path": str(pkg_dir)})
    with pytest.raises(DeployerValidationError):
        reserve(approved_source_snapshot=False)
    j_dep = reserve()
    store.publish(j_dep["id"])
    if change_before_start:
        (pkg_dir / "serve.py").write_text("print('changed')\n", encoding="utf-8")
    done_dep = runner.poll_once()
    if change_before_start:
        assert done_dep["status"] == "failed"
        assert not api_calls
        assert not venv_builds
        assert not runner.discover_owned_installations()
        return
    assert done_dep is not None and done_dep["status"] == "succeeded", (
        done_dep.get("error") if done_dep else None
    )
    assert done_dep["result"]["execution_mode"] == "uv_venv"
    assert len(venv_builds) == 1
    inst_id = done_dep["result"]["installation_id"]
    _, state_dir, receipt = runner._require_owned_state(inst_id)
    local = source["local_source"]
    lock_sha = hashlib.sha256((pkg_dir / "uv.lock").read_bytes()).hexdigest()
    for evidence in (receipt, done_dep["result"]):
        assert evidence["source_kind"] == "local_source"
        assert evidence["local_source"] == local
        assert evidence["source_tree_sha256"] == local["source_tree_sha256"]
        assert evidence["source_tier"] == "third_party"
        assert evidence["device"] == "cpu"
        assert evidence["selected_extras"] == []
        assert evidence["lockfile_sha256"] == lock_sha
    snapshot = Path(receipt["package_dir"])
    assert snapshot.is_relative_to(state_dir)
    assert compute_source_tree_sha256(snapshot) == local["source_tree_sha256"]
    saved = PluginUpdateStateStore(store.directory).read(inst_id)
    assert saved["installed_source_tree_sha256"] == local["source_tree_sha256"]
    assert saved["installed_commit_sha"] is None
    assert saved["tracked_source"] == {
        "local_source": local,
        "source_tier": "third_party",
    }
    pkg_dir.rename(pkg_root / "moved")

    j_logs = store.reserve(
        action="logs_inference_container",
        payload={"installation_id": inst_id, "expected_revision": 2, "tail": 20},
        requested_by_id=str(uuid4()),
        requested_by_role="super_admin",
        expected_deployment="uv-node",
        expected_runner_id=runner.runner_id,
    )
    store.publish(j_logs["id"])
    done_logs = runner.poll_once()
    assert done_logs is not None and done_logs["status"] == "succeeded"
    assert "[REDACTED]" in "\n".join(done_logs["result"]["lines"])

    j_stop = store.reserve(
        action="stop_inference_container",
        payload={"installation_id": inst_id, "expected_revision": 2},
        requested_by_id=str(uuid4()),
        requested_by_role="super_admin",
        expected_deployment="uv-node",
        expected_runner_id=runner.runner_id,
    )
    store.publish(j_stop["id"])
    done_stop = runner.poll_once()
    assert done_stop is not None and done_stop["status"] == "succeeded"
    assert stopped_pids == [43210]

    j_start = store.reserve(
        action="start_inference_container",
        payload={"installation_id": inst_id, "expected_revision": 4},
        requested_by_id=str(uuid4()),
        requested_by_role="super_admin",
        expected_deployment="uv-node",
        expected_runner_id=runner.runner_id,
    )
    store.publish(j_start["id"])
    done_start = runner.poll_once()
    assert done_start is not None and done_start["status"] == "succeeded"
    assert done_start["result"]["rebuilt_venv"] is False
    assert len(venv_builds) == 1

    j_retire = store.reserve(
        action="retire_inference_container",
        payload={"installation_id": inst_id, "expected_revision": 5},
        requested_by_id=str(uuid4()),
        requested_by_role="super_admin",
        expected_deployment="uv-node",
        expected_runner_id=runner.runner_id,
    )
    store.publish(j_retire["id"])
    done_retire = runner.poll_once()
    assert done_retire is not None and done_retire["status"] == "succeeded"
    assert api_calls == [
        "prepare",
        "activate",
        "disable",
        "quiesce",
        "activate",
        "disable",
        "quiesce",
        "retire",
    ]


@pytest.mark.asyncio
async def test_submit_job_resolves_tag_to_digest_and_rejects_spoofed_official_tier(
    tmp_path, monkeypatch
):
    from fastapi import FastAPI
    from httpx import ASGITransport, AsyncClient

    from app.api.v1 import admin_plugin_deployments as deploy_api
    from app.deps import get_current_user, get_db
    from app.services import plugin_catalog_sync as catalog_mod
    from app.services import plugin_egress_settings as egress_mod
    from app.services.identity_contracts import IdentityActorFacts

    store = PluginDeployJobStore(tmp_path / "ops")
    _write_heartbeat(
        store,
        deployment="local",
        runner_id="runner-1",
        allowed_image_hosts=["ghcr.io"],
        allowed_ports=[18100, 18101],
    )
    monkeypatch.setattr(deploy_api, "get_plugin_deploy_store", lambda: store)
    monkeypatch.setattr(egress_mod, "get_inference_security_profile", lambda: "default")

    async def fake_audit(*_args, **_kwargs):
        return None

    async def fake_active_ports(_db):
        return {}

    monkeypatch.setattr(deploy_api.AuditService, "log", fake_audit)
    monkeypatch.setattr(
        deploy_api, "collect_active_registry_ports_by_host", fake_active_ports
    )

    official_digest = f"sha256:{'a' * 64}"
    spoof_digest = f"sha256:{'b' * 64}"
    official_pinned = f"ghcr.io/yoao-labs/rapidocr@{official_digest}"
    spoof_pinned = f"ghcr.io/custom/spoofed-ocr@{spoof_digest}"

    store.record_node_heartbeat(
        {**store.heartbeat("local"), "host_os": "linux", "host_arch": "amd64"}
    )

    async def fake_resolve(image_ref, **kwargs):
        if "rapidocr:v1" in image_ref:
            return {
                "resolved_image": official_pinned,
                "digest": official_digest,
                "version": "1.0.0",
            }
        return {"resolved_image": spoof_pinned, "digest": spoof_digest}

    monkeypatch.setattr(
        "app.services.plugin_image_resolver.resolve_oci_image_reference", fake_resolve
    )
    monkeypatch.setattr(
        catalog_mod,
        "get_cached_official_plugin_catalog",
        lambda: catalog_mod.RemotePluginCatalogResponse(
            source_repo="YOAO-Labs/YOAO-Plugins",
            ref="main",
            commit_sha="a" * 40,
            cached=True,
            synced_at="2026-12-19T00:00:00Z",
            items=[
                catalog_mod.RemoteCatalogPluginItemOut(
                    catalog_id="rapidocr",
                    category="inference",
                    extension_point="inference",
                    scope_tier="platform",
                    display_name="RapidOCR",
                    version="1.0.0",
                    publisher="YOAO",
                    license="Apache-2.0",
                    summary="OCR",
                    capabilities=["inference"],
                    homepage="https://example.com/rapidocr",
                    source_url="https://example.com/rapidocr",
                    repo_path="plugins/inference/rapidocr",
                    commit_sha="a" * 40,
                    content_hash="b" * 64,
                    target_artifacts=[
                        catalog_mod.CatalogTargetArtifactOut(
                            arch="amd64",
                            device="cpu",
                            artifact="ghcr.io/yoao-labs/rapidocr:v1",
                            entrypoint=["python", "-m", "rapidocr.server"],
                        )
                    ],
                )
            ],
        ),
    )

    class FakeDB:
        async def commit(self):
            return None

        async def rollback(self):
            return None

    async def fake_db():
        yield FakeDB()

    async def fake_user():
        return IdentityActorFacts(
            id=uuid4(),
            name="admin",
            email="admin@example.com",
            role="super_admin",
            is_active=True,
        )

    app = FastAPI()
    app.include_router(deploy_api.router, prefix="/api/v1")
    app.dependency_overrides[get_db] = fake_db
    app.dependency_overrides[get_current_user] = fake_user

    async with AsyncClient(
        transport=ASGITransport(app=app), base_url="http://test"
    ) as client:
        spoof_resp = await client.post(
            "/api/v1/admin/plugin-deployments/jobs",
            json={
                "action": "deploy_inference_container",
                "expected_deployment": "local",
                "expected_runner_id": "runner-1",
                "deploy_inference": {
                    "catalog_id": "rapidocr",
                    "name": "spoofed-official",
                    "image": "ghcr.io/custom/spoofed-ocr:latest",
                    "host_port": 18100,
                    "cpus": 2,
                    "source_tier": "official",
                },
            },
        )
        assert spoof_resp.status_code == 202
        spoof_job = store.read(f"{spoof_resp.json()['id']}.json")
        assert spoof_job["payload"]["image"] == spoof_pinned
        assert spoof_job["payload"]["source_tier"] == "third_party"
        assert spoof_job["payload"]["catalog_verified_official"] is False
        assert spoof_job["payload"]["auto_approve_official_assets"] is False
        store.event(spoof_job, "complete", "done", status="succeeded", kind="success")

        official_resp = await client.post(
            "/api/v1/admin/plugin-deployments/jobs",
            json={
                "action": "deploy_inference_container",
                "expected_deployment": "local",
                "expected_runner_id": "runner-1",
                "deploy_inference": {
                    "catalog_id": "rapidocr",
                    "name": "verified-official",
                    "image": "ghcr.io/yoao-labs/rapidocr:v1",
                    "host_port": 18101,
                    "cpus": 2,
                    "source_tier": "third_party",
                },
            },
        )
        assert official_resp.status_code == 202
        official_job = store.read(f"{official_resp.json()['id']}.json")
        assert official_job["payload"]["image"] == official_pinned
        assert official_job["payload"]["source_tier"] == "official"
        assert official_job["payload"]["catalog_verified_official"] is True
        assert official_job["payload"]["auto_approve_official_assets"] is True


def test_runner_tag_resolution_post_activation_verification_and_restart_reconcile(
    tmp_path, monkeypatch
):
    import yoao.plugin_deployment as pd_mod

    runner_mod = _load_runner_module()
    store = PluginDeployJobStore(tmp_path / "queue")
    state_root = tmp_path / "state"
    pinned_img = f"ghcr.io/yoao-labs/rapidocr-cuda@sha256:{'7' * 64}"
    gpu_uuid = "GPU-11111111-2222-3333-4444-555555555555"

    probe_state: dict[str, object] = {
        "health": {
            "status": "ok",
            "ready": True,
            "weights_ready": True,
            "compute": {
                "configured_device": "cuda:0",
                "effective_device": "cuda:0",
                "cpu_fallback_supported": False,
            },
            "gpu_info": {"device_uuid": gpu_uuid},
        },
        "setup": {"models": [{"id": "ocr-det", "task": "ocr", "ready": True}]},
    }
    uninstalled_ids: list[str] = []

    class _VerifyingDeployment:
        def __init__(self, state_dir: Path) -> None:
            self.state_dir = state_dir
            self.inst_id = uuid4()

        def _resp(self, status: str, rev: int):
            return SimpleNamespace(
                installation=SimpleNamespace(
                    installation_id=self.inst_id,
                    status=status,
                    revision=rev,
                    manifest=SimpleNamespace(
                        plugin_id="rapidocr",
                        version="1.0.0",
                        artifact=pinned_img,
                        asset_manifest_sha256=None,
                        resource=SimpleNamespace(device="cuda"),
                        models=[SimpleNamespace(id="ocr-det", task="ocr")],
                    ),
                )
            )

        def prepare(self, _cfg):
            (self.state_dir / "receipt.json").write_text(
                json.dumps({"installation_id": str(self.inst_id), "phase": "prepared"}),
                encoding="utf-8",
            )
            return self._resp("prepared", 1)

        def install(self, *, qualify: bool = False):
            (self.state_dir / "receipt.json").write_text(
                json.dumps(
                    {
                        "installation_id": str(self.inst_id),
                        "token": "plugin-secret-tok",
                        "phase": "active",
                        "launch": {
                            "installation_id": str(self.inst_id),
                            "registry_id": str(self.inst_id),
                            "artifact": pinned_img,
                            "image_id": f"sha256:{'8' * 64}",
                            "container_id": "9" * 64,
                            "resource": {
                                "logical_device": "cuda:0",
                                "gpu_resource_id": "local/gpu-0",
                                "physical_gpu_uuid": gpu_uuid,
                            },
                        },
                    }
                ),
                encoding="utf-8",
            )
            return self._resp("active", 2)

        def uninstall(self):
            uninstalled_ids.append(str(self.inst_id))
            return self._resp("retired", 3)

    monkeypatch.setattr(
        pd_mod,
        "inspect_image",
        lambda _img, runtime=None: {
            "image_id": f"sha256:{'8' * 64}",
            "manifest": _ocr_image_manifest(pinned_img, "cuda"),
            "prepare_assets_command": None,
            "qualification_command": None,
        },
    )
    monkeypatch.setattr(
        pd_mod,
        "resolve_local_plugin_config",
        lambda _spec, runtime=None: SimpleNamespace(
            config=SimpleNamespace(
                manifest=SimpleNamespace(
                    plugin_id="rapidocr",
                    version="1.0.0",
                    resource=SimpleNamespace(device="cuda"),
                )
            )
        ),
    )

    runner = runner_mod.PluginDeployerRunner(
        deployment="local",
        api_url="http://127.0.0.1:8000",
        store=store,
        state_root=state_root,
        allowed_image_hosts=["ghcr.io"],
        docker_network="yoao-plugins",
        allowed_ports=[18100, 18101],
        available_gpus=[
            {
                "gpu_resource_id": "local/gpu-0",
                "physical_gpu_uuid": gpu_uuid,
                "name": "RTX 4090",
                "memory_mb": 24564,
            }
        ],
        runtime=SimpleNamespace(
            inspect_image=lambda _img: SimpleNamespace(
                image_id=f"sha256:{'8' * 64}", labels={}
            )
        ),
        deployment_factory=lambda sd: _VerifyingDeployment(sd),
        image_resolver=lambda tag_ref: (
            pinned_img if tag_ref == "ghcr.io/yoao-labs/rapidocr-cuda:v1" else tag_ref
        ),
        endpoint_prober=lambda _port, _tok: (
            probe_state["health"],
            probe_state["setup"],
        ),
        runner_id="runner-p2a",
    )
    runner.write_heartbeat()

    with pytest.raises(runner_mod.DeployerRunnerError, match="白名单"):
        runner.resolve_image_reference("evil.example/rapidocr:v1")
    assert (
        runner.resolve_image_reference("ghcr.io/yoao-labs/rapidocr-cuda:v1")
        == pinned_img
    )

    class _NoopReporter:
        def event(self, *_args, **_kwargs):
            return None

        def log(self, *_args, **_kwargs):
            return None

        def flush(self):
            return None

    probe_state["health"] = {
        "status": "ok",
        "ready": True,
        "weights_ready": True,
        "compute": {"effective_device": "cuda:0", "cpu_fallback_supported": False},
        "gpu_info": {"device_uuid": gpu_uuid},
    }
    tag_direct_res = runner._deploy_inference_container(
        {
            "id": str(uuid4()),
            "action": "deploy_inference_container",
            "payload": {
                "name": "ocr-tag-direct",
                "image": "ghcr.io/yoao-labs/rapidocr-cuda:v1",
                "host_port": 18100,
                "cpus": 2,
                "gpu_resource_id": "local/gpu-0",
                "physical_gpu_uuid": gpu_uuid,
                "run_qualify": False,
            },
        },
        _NoopReporter(),
    )
    assert tag_direct_res["artifact"] == pinned_img
    assert tag_direct_res["trial_ready"] is True

    probe_state["health"] = {
        "status": "ok",
        "ready": True,
        "compute": {"effective_device": "cpu"},
    }
    bad_dev_job = store.reserve(
        action="deploy_inference_container",
        payload={
            "name": "ocr-bad-dev",
            "image": pinned_img,
            "host_port": 18100,
            "cpus": 2,
            "gpu_resource_id": "local/gpu-0",
            "physical_gpu_uuid": gpu_uuid,
            "run_qualify": False,
        },
        requested_by_id=str(uuid4()),
        requested_by_role="super_admin",
        expected_deployment="local",
        expected_runner_id="runner-p2a",
    )
    store.publish(bad_dev_job["id"])
    ran_bad_dev = runner.poll_once()
    assert ran_bad_dev is not None and ran_bad_dev["status"] == "failed"
    assert "CPU" in (ran_bad_dev["error"] or "")
    assert len(uninstalled_ids) == 1
    assert ran_bad_dev["requires_inspection"] is False

    probe_state["health"] = {
        "status": "ok",
        "ready": True,
        "weights_ready": True,
        "compute": {"effective_device": "cuda:0", "cpu_fallback_supported": False},
        "gpu_info": {"device_uuid": gpu_uuid},
    }
    probe_state["setup"] = {"models": [{"id": "wrong-model", "task": "ocr"}]}
    bad_cap_job = store.reserve(
        action="deploy_inference_container",
        payload={
            "name": "ocr-bad-cap",
            "image": pinned_img,
            "host_port": 18100,
            "cpus": 2,
            "gpu_resource_id": "local/gpu-0",
            "physical_gpu_uuid": gpu_uuid,
            "run_qualify": False,
        },
        requested_by_id=str(uuid4()),
        requested_by_role="super_admin",
        expected_deployment="local",
        expected_runner_id="runner-p2a",
    )
    store.publish(bad_cap_job["id"])
    ran_bad_cap = runner.poll_once()
    assert ran_bad_cap is not None and ran_bad_cap["status"] == "failed"
    assert "ocr-det" in (ran_bad_cap["error"] or "")
    assert len(uninstalled_ids) == 2

    probe_state["setup"] = {"models": [{"id": "ocr-det", "task": "ocr", "ready": True}]}
    good_job = store.reserve(
        action="deploy_inference_container",
        payload={
            "name": "ocr-good",
            "image": pinned_img,
            "host_port": 18100,
            "cpus": 2,
            "gpu_resource_id": "local/gpu-0",
            "physical_gpu_uuid": gpu_uuid,
            "run_qualify": False,
        },
        requested_by_id=str(uuid4()),
        requested_by_role="super_admin",
        expected_deployment="local",
        expected_runner_id="runner-p2a",
    )
    store.publish(good_job["id"])
    ran_good = runner.poll_once()
    assert ran_good is not None and ran_good["status"] == "succeeded"
    assert ran_good["result"]["artifact"] == pinned_img
    assert ran_good["result"]["trial_ready"] is True
    assert ran_good["result"]["verified_device"] == "cuda"
    assert ran_good["result"]["verified_models"] == ["ocr-det"]

    prelaunch_job = store.reserve(
        action="deploy_inference_container",
        payload={
            "name": "interrupted-pull",
            "image": pinned_img,
            "host_port": 18101,
            "cpus": 2,
            "gpu_resource_id": "local/gpu-0",
            "physical_gpu_uuid": gpu_uuid,
        },
        requested_by_id=str(uuid4()),
        requested_by_role="super_admin",
        expected_deployment="local",
        expected_runner_id="runner-p2a",
    )
    store.publish(prelaunch_job["id"])
    claimed_pull = store.claim_next_job(deployment="local", runner_id="runner-p2a")
    assert claimed_pull is not None
    store.append_progress(
        job_id=claimed_pull["id"],
        deployment="local",
        runner_id="runner-p2a",
        phase="pulling",
        message="pulling before crash",
    )
    runner.recover()
    reconciled_pull = store.read(f"{prelaunch_job['id']}.json")
    assert reconciled_pull["status"] == "interrupted"
    assert reconciled_pull["requires_inspection"] is False
    assert store.status()["available"] is True

    midlaunch_job = store.reserve(
        action="deploy_inference_container",
        payload={
            "name": "interrupted-activating",
            "image": pinned_img,
            "host_port": 18101,
            "cpus": 2,
            "gpu_resource_id": "local/gpu-0",
            "physical_gpu_uuid": gpu_uuid,
        },
        requested_by_id=str(uuid4()),
        requested_by_role="super_admin",
        expected_deployment="local",
        expected_runner_id="runner-p2a",
    )
    store.publish(midlaunch_job["id"])
    claimed_act = store.claim_next_job(deployment="local", runner_id="runner-p2a")
    assert claimed_act is not None
    store.append_progress(
        job_id=claimed_act["id"],
        deployment="local",
        runner_id="runner-p2a",
        phase="activating",
        message="activating before crash",
    )
    runner.recover()
    reconciled_act = store.read(f"{midlaunch_job['id']}.json")
    assert reconciled_act["status"] == "interrupted"
    assert reconciled_act["requires_inspection"] is True
    assert store.status()["available"] is False


@pytest.fixture
def active_local_container(tmp_path):
    from yoao.errors import SDKError
    from yoao.plugin_deployment import LocalPluginConfig, LocalPluginDeployment
    from yoao.contracts.inference.plugin import (
        PluginInstallation,
        PluginInstallationResponse,
        PluginLaunchReceipt,
        PluginManifest,
        PluginQuiesceResponse,
        PluginResourceBinding,
    )

    state_root = tmp_path / "state"
    state_root.mkdir(mode=0o700)
    state_dir = state_root / "inst-state"

    artifact = f"ghcr.io/yoao-labs/rapidocr@sha256:{'a' * 64}"
    manifest = PluginManifest.model_validate(
        {
            "plugin_id": "yoao.infer.rapidocr",
            "version": "1.0.0",
            "display_name": "RapidOCR",
            "publisher": "YOAO",
            "license": "Apache-2.0",
            "sdk_compatibility": ">=1",
            "artifact": artifact,
            "entrypoint": ["python", "-m", "server", "--port", "8000"],
            "capabilities": ["inference", "ocr"],
            "models": [
                {
                    "id": "ocr-v1",
                    "task": "ocr",
                    "is_interactive": False,
                    "supported_prompts": ["none"],
                    "supported_inputs": ["full_image"],
                    "supported_geometric_outputs": ["bbox"],
                }
            ],
            "pools": {"ocr": {"cap": 1}},
            "resource": {"device": "cpu", "memory_mb": 1024},
            "asset_manifest_sha256": "b" * 64,
            "allowed_asset_sources": [],
        }
    )
    cfg = LocalPluginConfig(
        name="rapidocr-local",
        url="http://127.0.0.1:18100",
        manifest=manifest,
        network="yoao-plugins",
        host_port=18100,
        container_port=8000,
        cpus=2.0,
        image_hosts=["ghcr.io"],
    )

    call_log: list[str] = []
    docker_state = {
        "running": False,
        "exists": False,
        "fail_stop": False,
        "block_dependency": False,
        "container_id": "c" * 64,
        "image_id": f"sha256:{'d' * 64}",
        "started_at": "2026-12-18T10:00:00Z",
    }

    class _FakeDocker:
        def inspect_image_metadata(self, _image):
            return SimpleNamespace(
                manifest=manifest,
                image_id=docker_state["image_id"],
                qualification_command=None,
                prepare_assets_command=None,
            )

        def ensure_started(self, _container):
            docker_state["running"] = True
            docker_state["exists"] = True
            return {
                "id": docker_state["container_id"],
                "image_id": docker_state["image_id"],
                "started_at": docker_state["started_at"],
            }

        def wait_ready(self, _container, _cid):
            return None

        def verify_running(self, _container):
            assert docker_state["running"] is True
            return {
                "id": docker_state["container_id"],
                "image_id": docker_state["image_id"],
                "started_at": docker_state["started_at"],
            }

        def exists(self, _container):
            return bool(docker_state["exists"])

        def create_candidate(self, _container):
            call_log.append("create_candidate")
            docker_state["container_id"] = "e" * 64
            return {"id": docker_state["container_id"]}

        def start_candidate(self, container, container_id, *, may_start):
            assert container_id == docker_state["container_id"]
            if may_start:
                call_log.append("start_candidate")
                docker_state["started_at"] = "2026-12-18T10:01:00Z"
                return self.ensure_started(container)
            return self.verify_running(container)

        def stop_and_remove(self, _container, cid, started_at):
            call_log.append(f"stop_and_remove:{cid[:8]}:{started_at}")
            if docker_state["fail_stop"]:
                raise SDKError("docker stop timed out; container exit uncertain")
            docker_state["running"] = False
            docker_state["exists"] = False

    class _FakePluginsApi:
        def __init__(self) -> None:
            self.inst_id = None
            self.reg_id = uuid4()
            self.status = "prepared"
            self.rev = 0
            self.launch = None
            self.binding = PluginResourceBinding(logical_device="cpu")

        def _record(self) -> PluginInstallation:
            return PluginInstallation(
                installation_id=self.inst_id,
                status=self.status,
                revision=self.rev,
                manifest=manifest,
                resource=self.binding,
            )

        def _resp(self) -> PluginInstallationResponse:
            return PluginInstallationResponse(
                registry_id=self.reg_id,
                installation=self._record(),
            )

        def verify_retire_ready(self, _inst_id, _rev):
            call_log.append("verify_retire_ready")
            if docker_state["block_dependency"]:
                raise SDKError("installation still referenced by active release")

        def prepare(self, req):
            call_log.append("prepare")
            self.inst_id = req.installation_id
            self.binding = req.resource
            self.status = "prepared"
            self.rev = 1
            return self._resp()

        def get(self, _inst_id):
            return self._resp()

        def activate(self, _inst_id, req):
            assert req.expected_revision == self.rev
            if self.status == "active":
                if req.receipt != self.launch:
                    raise SDKError("another launch is active")
                return self._resp()
            call_log.append("activate")
            self.status = "active"
            self.rev += 1
            self.launch = req.receipt
            return self._resp()

        def disable(self, _inst_id, expected_rev):
            assert expected_rev == self.rev
            call_log.append("disable")
            self.status = "disabled"
            self.rev += 1
            return self._resp()

        def quiesce(self, _inst_id, expected_rev):
            assert expected_rev == self.rev
            call_log.append("quiesce")
            self.rev += 1
            assert self.launch is not None
            return PluginQuiesceResponse(
                registry_id=self.reg_id,
                installation=self._record(),
                launch=PluginLaunchReceipt.model_validate(self.launch),
                safe_to_stop=True,
            )

        def retire(self, _inst_id, expected_rev):
            assert expected_rev == self.rev
            call_log.append("retire")
            self.status = "retired"
            self.rev += 1
            return self._resp()

    plugins_api = _FakePluginsApi()
    dep = LocalPluginDeployment(
        plugins_api,
        "http://127.0.0.1:8000",
        state_dir,
        docker=_FakeDocker(),
    )
    dep.prepare(cfg)
    dep.install()
    return dep, plugins_api, docker_state, call_log


@pytest.mark.parametrize(
    ("fresh_job", "outcome"),
    [
        (False, "committed"),
        (True, "committed"),
        (False, "runtime_changed"),
        (True, "runtime_changed"),
        (False, "not_committed"),
    ],
)
def test_runner_recovers_only_confirmed_local_container_restart(
    tmp_path, monkeypatch, active_local_container, fresh_job, outcome
):
    from yoao.plugin_deployment import LocalPluginDeployment

    dep, plugins_api, docker_state, call_log = active_local_container
    store = PluginDeployJobStore(tmp_path / "ops")
    runner = _load_runner_module().PluginDeployerRunner(
        deployment="local",
        api_url=dep.api_origin,
        store=store,
        state_root=dep.store.directory.parent,
        allowed_image_hosts=["ghcr.io"],
        docker_network="yoao-plugins",
        allowed_ports=[18100],
        runtime=dep.docker,
        deployment_factory=lambda path: LocalPluginDeployment(
            plugins_api, dep.api_origin, path, docker=dep.docker
        ),
    )
    runner.write_heartbeat()

    def start():
        job = store.reserve(
            action="start_inference_container",
            payload={
                "installation_id": str(plugins_api.inst_id),
                "expected_revision": plugins_api.rev,
                "expected_launch_identity": {
                    "container_id": plugins_api.launch.container_id,
                    "image_id": plugins_api.launch.image_id,
                },
            },
            requested_by_id=str(uuid4()),
            requested_by_role="super_admin",
            expected_deployment="local",
            expected_runner_id=runner.runner_id,
        )
        store.publish(job["id"])
        return runner.poll_once()

    activate = plugins_api.activate

    def lose_response(installation_id, request):
        if outcome != "not_committed":
            activate(installation_id, request)
        raise TimeoutError("activation result unknown")

    with monkeypatch.context() as patch:
        patch.setattr(plugins_api, "activate", lose_response)
        if fresh_job:
            with pytest.raises(TimeoutError):
                dep.restart()
        else:
            failed = start()
            assert failed["status"] == "failed"
            assert failed["requires_inspection"]

    candidate = dep.store.load()["restart_candidate"]
    revision = plugins_api.rev
    if outcome == "runtime_changed":
        docker_state["started_at"] = "2026-12-18T10:02:00Z"
    call_log.clear()
    if fresh_job:
        result = start()
        assert result["status"] == ("succeeded" if outcome == "committed" else "failed")
    else:
        runner.recover()
        result = store.read(f"{failed['id']}.json")

    assert plugins_api.rev == revision
    assert call_log == []
    assert result["requires_inspection"] == (outcome != "committed")
    assert store.status()["available"] == (outcome == "committed")
    receipt = dep.store.load()
    if outcome == "committed":
        assert receipt["launch"] == plugins_api.launch.model_dump(mode="json")
        assert receipt["started_at"] == docker_state["started_at"]
        assert "restart_candidate" not in receipt
    else:
        assert receipt["restart_candidate"] == candidate
        assert receipt["requires_inspection"]


def test_local_plugin_deployment_uninstall_order_preserves_inspection_and_shared_weights(
    tmp_path, active_local_container
):
    from yoao.errors import SDKError

    dep, plugins_api, docker_state, call_log = active_local_container
    state_dir = dep.store.directory
    shared_weights_dir = tmp_path / "shared-weights"
    shared_weights_dir.mkdir()
    shared_weight_file = shared_weights_dir / "rapidocr-v5.onnx"
    shared_weight_file.write_bytes(b"shared-immutable-weights")
    local_asset = state_dir / "data" / "assets" / "cached.onnx"
    local_asset.parent.mkdir(parents=True, exist_ok=True)
    local_asset.write_bytes(b"cached-model-asset")
    call_log.clear()

    docker_state["block_dependency"] = True
    with pytest.raises(SDKError, match="active release"):
        dep.uninstall()
    assert call_log == ["verify_retire_ready"]
    assert plugins_api.status == "active"
    docker_state["block_dependency"] = False
    call_log.clear()

    docker_state["fail_stop"] = True
    with pytest.raises(SDKError, match="timed out"):
        dep.uninstall()
    assert call_log == [
        "verify_retire_ready",
        "disable",
        "quiesce",
        "verify_retire_ready",
        f"stop_and_remove:{'c' * 8}:2026-12-18T10:00:00Z",
    ]
    assert "retire" not in call_log
    assert plugins_api.status == "disabled"
    receipt_mid = json.loads((state_dir / "receipt.json").read_text(encoding="utf-8"))
    assert receipt_mid["requires_inspection"] is True
    assert receipt_mid["phase"] == "disabling"
    assert (state_dir / "data" / "token").is_file()

    docker_state["fail_stop"] = False
    call_log.clear()
    retired_resp = dep.uninstall()
    assert retired_resp.installation.status == "retired"
    assert call_log == [
        "verify_retire_ready",
        "quiesce",
        "verify_retire_ready",
        f"stop_and_remove:{'c' * 8}:2026-12-18T10:00:00Z",
        "retire",
    ]
    receipt_final = json.loads((state_dir / "receipt.json").read_text(encoding="utf-8"))
    assert receipt_final["phase"] == "retired"
    assert "requires_inspection" not in receipt_final
    assert "token" not in receipt_final
    assert not (state_dir / "data" / "token").exists()
    assert local_asset.is_file()
    assert shared_weight_file.read_bytes() == b"shared-immutable-weights"


@pytest.mark.asyncio
async def test_docker_free_runner_http_heartbeat_capabilities_and_controlled_roots_end_to_end(
    tmp_path, monkeypatch
):
    from fastapi import FastAPI
    from httpx import ASGITransport, AsyncClient

    from app.api.v1 import admin_plugin_deployments as deploy_api
    from app.deps import get_current_user, get_db
    from app.services.identity_contracts import IdentityActorFacts

    runner_mod = _load_runner_module()
    store = PluginDeployJobStore(tmp_path / "ops")
    controlled_root = tmp_path / "controlled-sources"
    controlled_root.mkdir(mode=0o700)
    local = _local_uv_deployment(controlled_root / "rapidocr", "rapidocr")[
        "local_source"
    ]
    outside = _local_uv_deployment(tmp_path / "uncontrolled" / "rapidocr", "rapidocr")[
        "local_source"
    ]

    monkeypatch.setenv("YOAO_MASTER_KEY", generate_master_key())
    runner_token = internal_capability_token("deployer_runner")
    monkeypatch.setattr(deploy_api, "get_plugin_deploy_store", lambda: store)

    async def fake_audit(*_args, **_kwargs):
        return None

    async def fake_active_ports(_db):
        return {}

    monkeypatch.setattr(deploy_api.AuditService, "log", fake_audit)
    monkeypatch.setattr(
        deploy_api, "collect_active_registry_ports_by_host", fake_active_ports
    )

    async def fake_db():
        yield SimpleNamespace(
            autoflush=False,
            scalar=AsyncMock(return_value=None),
            commit=AsyncMock(),
            rollback=AsyncMock(),
        )

    async def fake_user():
        return IdentityActorFacts(
            id=uuid4(),
            name="admin",
            email="admin@example.com",
            role="super_admin",
            is_active=True,
        )

    app = FastAPI()
    app.include_router(deploy_api.router, prefix="/api/v1")
    app.dependency_overrides[get_db] = fake_db
    app.dependency_overrides[get_current_user] = fake_user

    async with AsyncClient(
        transport=ASGITransport(app=app),
        base_url="http://test",
        headers={"Authorization": f"Bearer {runner_token}"},
    ) as async_client:
        posted_bodies: list[dict] = []

        class _SyncBridgeClient:
            def __init__(self) -> None:
                self.pending_responses: list[tuple[str, dict]] = []

            def post(self, path: str, *, json: dict):
                posted_bodies.append({"path": path, "json": dict(json)})
                return SimpleNamespace(
                    status_code=200, text="{}", json=lambda: {"ok": True}
                )

        bridge = _SyncBridgeClient()
        http_transport = runner_mod.HttpApiJobTransport(
            "http://test", runner_token, http_client=bridge
        )

        bare_empty_runner = runner_mod.PluginDeployerRunner(
            deployment="neither-node",
            api_url="http://test",
            transport=http_transport,
            state_root=tmp_path / "state-neither",
            allowed_image_hosts=["ghcr.io"],
            docker_network="yoao-plugins",
            allowed_ports=[18105],
            docker_prober=lambda: False,
            uv_prober=lambda: False,
            port_prober=lambda _ports: [],
        )
        assert bare_empty_runner._detect_execution_capabilities() == (False, False, [])
        bare_empty_runner.write_heartbeat()
        hb_neither = posted_bodies[-1]["json"]
        assert hb_neither["docker_available"] is False
        assert hb_neither["uv_available"] is False
        assert hb_neither["execution_modes"] == []

        resp_neither = await async_client.post(
            "/api/v1/admin/plugin-deployments/runners/heartbeat", json=hb_neither
        )
        assert resp_neither.status_code == 200
        status_neither = (
            await async_client.get("/api/v1/admin/plugin-deployments/status")
        ).json()
        assert status_neither["available"] is False
        assert status_neither["execution_modes"] == []
        assert status_neither["nodes"][0]["available"] is False
        assert status_neither["nodes"][0]["execution_modes"] == []

        uv_only_runner = runner_mod.PluginDeployerRunner(
            deployment="uv-only-node",
            api_url="http://test",
            transport=http_transport,
            state_root=tmp_path / "state-uv-only",
            allowed_image_hosts=["ghcr.io"],
            docker_network="yoao-plugins",
            allowed_ports=[18105],
            allowed_build_roots=[str(controlled_root)],
            build_push_registries=["ghcr.io"],
            docker_prober=lambda: False,
            uv_prober=lambda: True,
            port_prober=lambda _ports: [],
        )
        assert uv_only_runner._detect_execution_capabilities() == (
            False,
            True,
            ["uv_venv"],
        )
        uv_only_runner.write_heartbeat()
        hb_uv = posted_bodies[-1]["json"]
        assert hb_uv["docker_available"] is False
        assert hb_uv["uv_available"] is True
        assert hb_uv["execution_modes"] == ["uv_venv"]
        assert hb_uv["build_enabled"] is False
        assert hb_uv["allowed_build_roots"] == [str(controlled_root.resolve())]

        resp_uv = await async_client.post(
            "/api/v1/admin/plugin-deployments/runners/heartbeat", json=hb_uv
        )
        assert resp_uv.status_code == 200
        status_uv = (
            await async_client.get("/api/v1/admin/plugin-deployments/status")
        ).json()
        assert status_uv["available"] is True
        uv_node = next(
            n for n in status_uv["nodes"] if n["deployment"] == "uv-only-node"
        )
        assert uv_node["available"] is True
        assert uv_node["docker_available"] is False
        assert uv_node["uv_available"] is True
        assert uv_node["execution_modes"] == ["uv_venv"]
        assert uv_node["build_enabled"] is False
        assert uv_node["allowed_build_roots"] == [str(controlled_root.resolve())]

        reject_container = await async_client.post(
            "/api/v1/admin/plugin-deployments/jobs",
            json={
                "action": "deploy_inference_container",
                "expected_deployment": "uv-only-node",
                "expected_runner_id": uv_only_runner.runner_id,
                "deploy_inference": {
                    "name": "no-docker-here",
                    "image": f"ghcr.io/yoao-labs/rapidocr@sha256:{'a' * 64}",
                    "host_port": 18105,
                    "cpus": 2,
                },
            },
        )
        assert reject_container.status_code == 422
        assert "Docker" in reject_container.text

        _install_uv_catalog(monkeypatch)
        reject_unverified_catalog = await async_client.post(
            "/api/v1/admin/plugin-deployments/jobs",
            json={
                "action": "deploy_inference_uv",
                "expected_deployment": "uv-only-node",
                "expected_runner_id": uv_only_runner.runner_id,
                "deploy_uv": {
                    "catalog_id": "unverified-third-party",
                    "name": "untrusted-uv",
                    "local_source": local,
                    "approved_source_snapshot": False,
                    "host_port": 18105,
                    "source_tier": "official",
                },
            },
        )
        assert reject_unverified_catalog.status_code == 422
        assert "授权" in reject_unverified_catalog.text

        reject_outside = await async_client.post(
            "/api/v1/admin/plugin-deployments/jobs",
            json={
                "action": "deploy_inference_uv",
                "expected_deployment": "uv-only-node",
                "expected_runner_id": uv_only_runner.runner_id,
                "deploy_uv": {
                    "catalog_id": "rapidocr",
                    "name": "outside-uv",
                    "local_source": outside,
                    "approved_source_snapshot": True,
                    "host_port": 18105,
                    "source_tier": "official",
                },
            },
        )
        assert reject_outside.status_code == 422
        assert "白名单" in reject_outside.text

        hb_empty_roots = {
            **hb_uv,
            "deployment": "uv-empty-roots",
            "allowed_build_roots": [],
        }
        await async_client.post(
            "/api/v1/admin/plugin-deployments/runners/heartbeat", json=hb_empty_roots
        )
        reject_empty_roots = await async_client.post(
            "/api/v1/admin/plugin-deployments/jobs",
            json={
                "action": "deploy_inference_uv",
                "expected_deployment": "uv-empty-roots",
                "expected_runner_id": uv_only_runner.runner_id,
                "deploy_uv": {
                    "catalog_id": "rapidocr",
                    "name": "empty-roots-uv",
                    "local_source": local,
                    "approved_source_snapshot": True,
                    "host_port": 18105,
                    "source_tier": "official",
                },
            },
        )
        assert reject_empty_roots.status_code == 422
        assert "allowed-build-roots" in reject_empty_roots.text

        accept_uv = await async_client.post(
            "/api/v1/admin/plugin-deployments/jobs",
            json={
                "action": "deploy_inference_uv",
                "expected_deployment": "uv-only-node",
                "expected_runner_id": uv_only_runner.runner_id,
                "deploy_uv": {
                    "catalog_id": "rapidocr",
                    "name": "valid-uv-ocr",
                    "local_source": local,
                    "approved_source_snapshot": True,
                    "host_port": 18105,
                    "source_tier": "official",
                },
            },
        )
        assert accept_uv.status_code == 202
        accepted = store.read(f"{accept_uv.json()['id']}.json")["payload"]
        assert not accepted["catalog_verified_official"]
        assert not accepted["auto_approve_official_assets"]
        assert accepted["source_tier"] == "third_party"
        assert accepted["local_source"] == local
        assert accepted["approved_source_snapshot"] is True


def test_uv_restart_reuses_venv_increments_generation_rejects_stale_stop_and_preserves_inspection_on_retire(
    tmp_path, monkeypatch
):
    import yoao._plugin_uv as uv_mod

    runner_mod = _load_runner_module()
    store = PluginDeployJobStore(tmp_path / "queue")
    state_root = tmp_path / "state"
    pkg_root = tmp_path / "packages"
    pkg_dir = pkg_root / "rapidocr"
    source = _local_uv_deployment(pkg_dir, "yoao.infer.rapidocr")
    monkeypatch.setenv("YOAO_AUTO_PIP_MIRROR", "0")
    shared_weight = tmp_path / "shared-weights" / "ocr.onnx"
    shared_weight.parent.mkdir(parents=True)
    shared_weight.write_bytes(b"immutable-shared-weights")

    api_state: dict[str, object] = {
        "status": "prepared",
        "rev": 1,
        "inst_id": None,
        "manifest": None,
        "active_launch": None,
    }
    api_calls: list[str] = []

    class _FakePluginsClient:
        def prepare(self, req):
            api_calls.append("prepare")
            api_state["inst_id"] = req.installation_id
            api_state["manifest"] = req.manifest
            api_state["status"] = "prepared"
            api_state["rev"] = 1
            return self.get(req.installation_id)

        def get(self, _inst_id):
            return SimpleNamespace(
                registry_id=api_state["inst_id"],
                installation=SimpleNamespace(
                    installation_id=api_state["inst_id"],
                    status=api_state["status"],
                    revision=api_state["rev"],
                    manifest=api_state["manifest"],
                ),
            )

        def activate(self, _inst_id, req):
            assert req.process_receipt is not None and req.receipt is None
            api_calls.append(f"activate:gen={req.process_receipt.launch_generation}")
            api_state["status"] = "active"
            api_state["rev"] = int(api_state["rev"]) + 1
            api_state["active_launch"] = req.process_receipt
            return self.get(_inst_id)

        def disable(self, _inst_id, _rev):
            api_calls.append("disable")
            api_state["status"] = "disabled"
            api_state["rev"] = int(api_state["rev"]) + 1
            return self.get(_inst_id)

        def quiesce(self, _inst_id, _rev):
            api_calls.append("quiesce")
            api_state["rev"] = int(api_state["rev"]) + 1
            base = self.get(_inst_id)
            return SimpleNamespace(
                registry_id=base.registry_id,
                installation=base.installation,
                safe_to_stop=True,
                process_launch=api_state["active_launch"],
            )

        def retire(self, _inst_id, _rev):
            api_calls.append("retire")
            api_state["status"] = "retired"
            api_state["rev"] = int(api_state["rev"]) + 1
            return self.get(_inst_id)

    uv_subprocess_calls: list[list[str]] = []

    def fake_uv_run(cmd, **kwargs):
        uv_subprocess_calls.append(list(cmd))
        if cmd[1] == "venv":
            target = Path(cmd[-1])
            (target / "bin").mkdir(parents=True, exist_ok=True)
            (target / "bin" / "python").symlink_to(sys.executable)
            (target / "pyvenv.cfg").write_text(
                f"home = {Path(sys.executable).parent}\n"
            )
        if cmd[1] == "sync":
            assert "UV_PROJECT_ENVIRONMENT" in kwargs["env"]
            assert "--locked" in cmd and "--no-dev" in cmd
        return SimpleNamespace(returncode=0, stdout="", stderr="")

    orig_ensure = uv_mod.ensure_isolated_venv
    monkeypatch.setattr(
        uv_mod,
        "ensure_isolated_venv",
        lambda venv_dir, pkg, lock_p, lock_sha, **kw: orig_ensure(
            venv_dir,
            pkg,
            lock_p,
            lock_sha,
            uv_bin="/usr/bin/uv",
            run_fn=fake_uv_run,
            **kw,
        ),
    )

    spawn_counter = {"pid": 50000}

    def fake_spawn(**kwargs):
        from yoao.contracts.inference.plugin import PluginProcessLaunchReceipt

        spawn_counter["pid"] += 1
        pid = spawn_counter["pid"]
        data_dir = kwargs["state_dir"] / "data"
        data_dir.mkdir(parents=True, exist_ok=True)
        (data_dir / "token").write_text(kwargs["auth_token"], encoding="utf-8")
        return (
            PluginProcessLaunchReceipt(
                installation_id=kwargs["installation_id"],
                registry_id=kwargs["registry_id"],
                pid=pid,
                pgid=pid,
                start_ticks=str(900000 + pid),
                launch_generation=int(kwargs["launch_generation"]),
                python_executable=str(kwargs["venv_dir"] / "bin" / "python"),
                venv_path=str(kwargs["venv_dir"]),
                entrypoint=list(kwargs["entrypoint"]),
                lockfile_sha256=kwargs["lockfile_sha256"],
                entrypoint_sha256=kwargs["entrypoint_sha256"],
                resource=kwargs["resource"],
            ),
            "boot-p2b",
        )

    stop_state = {"fail": False, "stopped": []}

    def fake_stop(**kwargs):
        if (
            kwargs.get("expected_launch_generation") is not None
            and kwargs.get("active_launch_generation") is not None
            and kwargs["expected_launch_generation"]
            != kwargs["active_launch_generation"]
        ):
            raise uv_mod.UvProcessIdentityMismatch("stale_generation")
        if stop_state["fail"]:
            raise uv_mod.UvPluginError("lingering child in process group")
        stop_state["stopped"].append(
            (kwargs["pid"], kwargs.get("expected_launch_generation"))
        )
        return "stopped"

    monkeypatch.setattr(uv_mod, "spawn_uv_plugin_process", fake_spawn)
    monkeypatch.setattr(uv_mod, "stop_uv_plugin_process", fake_stop)

    runner = runner_mod.PluginDeployerRunner(
        deployment="uv-p2b",
        api_url="http://127.0.0.1:8000",
        store=store,
        state_root=state_root,
        allowed_image_hosts=["ghcr.io"],
        docker_network="yoao-plugins",
        allowed_ports=[18105],
        allowed_build_roots=[str(pkg_root)],
        api_client=SimpleNamespace(plugins=_FakePluginsClient()),
        docker_prober=lambda: False,
        uv_prober=lambda: True,
        port_prober=lambda _p: [],
        retirement_checker=lambda _id: None,
    )
    monkeypatch.setattr(runner, "_wait_local_http_ready", lambda *_a, **_kw: None)
    runner.write_heartbeat()

    dep_job = store.reserve(
        action="deploy_inference_uv",
        payload={
            "name": "rapidocr-uv",
            "host_port": 18105,
            **source,
        },
        requested_by_id=str(uuid4()),
        requested_by_role="super_admin",
        expected_deployment="uv-p2b",
        expected_runner_id=runner.runner_id,
    )
    store.publish(dep_job["id"])
    ran_dep = runner.poll_once()
    assert ran_dep is not None and ran_dep["status"] == "succeeded"
    assert ran_dep["result"]["launch_generation"] == 1
    assert ran_dep["result"]["rebuilt_venv"] is True
    assert [cmd[1] for cmd in uv_subprocess_calls] == ["venv", "sync"]
    inst_id = ran_dep["result"]["installation_id"]
    (pkg_dir / "serve.py").write_text("print('new version')\n", encoding="utf-8")

    restart_job = store.reserve(
        action="start_inference_container",
        payload={"installation_id": inst_id, "expected_revision": 2},
        requested_by_id=str(uuid4()),
        requested_by_role="super_admin",
        expected_deployment="uv-p2b",
        expected_runner_id=runner.runner_id,
    )
    store.publish(restart_job["id"])
    ran_restart = runner.poll_once()
    assert ran_restart is not None and ran_restart["status"] == "succeeded"
    assert ran_restart["result"]["launch_generation"] == 2
    assert ran_restart["result"]["rebuilt_venv"] is False
    assert len(uv_subprocess_calls) == 2
    assert stop_state["stopped"] == [(50001, 1)]

    _norm, inst_state_dir, inst_receipt = runner._require_owned_state(inst_id)
    with pytest.raises(runner_mod.DeployerRunnerError, match="过期进程代次"):
        runner._stop_uv_inference(
            inst_id,
            inst_state_dir,
            inst_receipt,
            SimpleNamespace(log=lambda *_a, **_kw: None, event=lambda *_a, **_kw: None),
            retire=False,
            expected_launch_generation=1,
        )
    assert stop_state["stopped"] == [(50001, 1)]
    assert api_state["status"] == "active"

    stop_state["fail"] = True
    api_calls.clear()
    retire_fail_job = store.reserve(
        action="retire_inference_container",
        payload={"installation_id": inst_id, "expected_revision": 5},
        requested_by_id=str(uuid4()),
        requested_by_role="super_admin",
        expected_deployment="uv-p2b",
        expected_runner_id=runner.runner_id,
    )
    store.publish(retire_fail_job["id"])
    ran_retire_fail = runner.poll_once()
    assert ran_retire_fail is not None and ran_retire_fail["status"] == "failed"
    assert api_calls == ["disable", "quiesce"]
    assert "retire" not in api_calls
    saved_mid = json.loads(
        (inst_state_dir / "receipt.json").read_text(encoding="utf-8")
    )
    assert saved_mid["requires_inspection"] is True
    assert saved_mid["phase"] == "requires_inspection"
    assert (inst_state_dir / "venv").is_dir()
    assert (inst_state_dir / "data" / "token").is_file()

    stop_state["fail"] = False
    api_calls.clear()
    saved_mid.pop("requires_inspection", None)
    runner._save_uv_receipt(inst_state_dir, saved_mid)
    runner.recover(acknowledged=[ran_retire_fail["id"]])

    retire_ok_job = store.reserve(
        action="retire_inference_container",
        payload={"installation_id": inst_id, "expected_revision": 7},
        requested_by_id=str(uuid4()),
        requested_by_role="super_admin",
        expected_deployment="uv-p2b",
        expected_runner_id=runner.runner_id,
    )
    store.publish(retire_ok_job["id"])
    ran_retire_ok = runner.poll_once()
    assert ran_retire_ok is not None and ran_retire_ok["status"] == "succeeded"
    assert api_calls == ["quiesce", "retire"]
    saved_final = json.loads(
        (inst_state_dir / "receipt.json").read_text(encoding="utf-8")
    )
    assert saved_final["phase"] == "retired"
    assert "requires_inspection" not in saved_final
    assert "token" not in saved_final
    assert not (inst_state_dir / "venv").exists()
    assert not (inst_state_dir / "data" / "token").exists()
    assert (pkg_dir / "serve.py").read_text(
        encoding="utf-8"
    ) == "print('new version')\n"
    assert shared_weight.read_bytes() == b"immutable-shared-weights"


@pytest.mark.asyncio
async def test_postgres_typed_uv_process_identity_and_strict_64_hex_container_id(
    db_session,
    httpx_client,
    super_admin,
    tmp_path,
    monkeypatch,
):
    from uuid import uuid5

    from sqlalchemy import text
    from sqlalchemy.exc import DBAPIError

    from app.services.inference_topology_data import InferenceTopologyData
    from yoao.contracts.inference.gpu import GPUProcessLaunchIdentity
    from yoao.contracts.inference.plugin import (
        PluginLaunchReceipt,
        PluginManifest,
        PluginProcessLaunchReceipt,
        PluginResourceBinding,
        PreparePluginInstallation,
    )

    inst_id = uuid4()
    container_inst_id = uuid4()
    uv_url = f"http://127.0.0.1:18109/{inst_id.hex[:8]}"
    ct_url = f"http://127.0.0.1:18110/{container_inst_id.hex[:8]}"
    cpu_resource = PluginResourceBinding(
        gpu_resource_id=None,
        physical_gpu_uuid=None,
        logical_device="cpu",
    )
    uv_manifest = PluginManifest.model_validate(
        {
            "plugin_id": "yoao.infer.uvpg",
            "version": "1.0.0",
            "publisher": "YOAO",
            "license": "Apache-2.0",
            "execution_mode": "uv_venv",
            "entrypoint": ["python", "server.py", "--port", "18109"],
            "lockfile_sha256": "a" * 64,
            "artifact": None,
            "capabilities": ["inference", "ocr"],
            "models": [
                {
                    "id": "ocr-pg",
                    "task": "ocr",
                    "is_interactive": False,
                    "supported_prompts": ["none"],
                    "supported_inputs": ["full_image"],
                    "supported_geometric_outputs": ["bbox"],
                }
            ],
            "pools": {"ocr": {"cap": 1}},
            "resource": {"device": "cpu", "memory_mb": 1024, "gpu_memory_mb": 0},
            "allowed_asset_sources": [],
            "managed_model_compatibility": [],
        }
    )
    ct_artifact = f"ghcr.io/yoao-labs/ctpg@sha256:{'c' * 64}"
    ct_manifest = PluginManifest.model_validate(
        {
            "plugin_id": "yoao.infer.ctpg",
            "version": "1.0.0",
            "publisher": "YOAO",
            "license": "Apache-2.0",
            "execution_mode": "container",
            "entrypoint": ["python", "server.py", "--port", "18110"],
            "asset_manifest_sha256": "e" * 64,
            "lockfile_sha256": None,
            "artifact": ct_artifact,
            "capabilities": ["inference", "ocr"],
            "models": [
                {
                    "id": "ocr-ct",
                    "task": "ocr",
                    "is_interactive": False,
                    "supported_prompts": ["none"],
                    "supported_inputs": ["full_image"],
                    "supported_geometric_outputs": ["bbox"],
                }
            ],
            "pools": {"ocr": {"cap": 1}},
            "resource": {"device": "cpu", "memory_mb": 1024, "gpu_memory_mb": 0},
            "allowed_asset_sources": [],
            "managed_model_compatibility": [],
        }
    )

    topo = InferenceTopologyData(db_session)
    uv_prepared = await topo.prepare_plugin_installation(
        PreparePluginInstallation(
            installation_id=inst_id,
            name=f"uv-pg-{inst_id.hex[:8]}",
            url=uv_url,
            auth_token="t" * 40,
            manifest=uv_manifest,
            resource=cpu_resource,
        )
    )
    ct_prepared = await topo.prepare_plugin_installation(
        PreparePluginInstallation(
            installation_id=container_inst_id,
            name=f"ct-pg-{container_inst_id.hex[:8]}",
            url=ct_url,
            auth_token="c" * 40,
            manifest=ct_manifest,
            resource=cpu_resource,
        )
    )

    receipt_gen1 = PluginProcessLaunchReceipt(
        installation_id=inst_id,
        registry_id=uv_prepared.registry_id,
        pid=31001,
        pgid=31001,
        start_ticks="555111",
        launch_generation=1,
        python_executable="/srv/yoao/uv/venv/bin/python",
        venv_path="/srv/yoao/uv/venv",
        entrypoint=["python", "server.py", "--port", "18109"],
        lockfile_sha256="a" * 64,
        entrypoint_sha256="b" * 64,
        source_tree_sha256="c" * 64,
        resource=cpu_resource,
    )
    proc_gen1: GPUProcessLaunchIdentity = receipt_gen1.to_gpu_process_identity()
    receipt_gen1_dict = receipt_gen1.model_dump(mode="json")

    for invalid in (
        {"start_ticks": "alive"},
        {"source_tree_sha256": "bad"},
        {"source_tree_sha256": None},
        {"unknown_field": "c" * 64},
    ):
        with pytest.raises(DBAPIError, match="invalid plugin process launch receipt"):
            async with db_session.begin_nested():
                await db_session.execute(
                    text(
                        "SELECT yoao_inference_topology_v1.command_plugin_installation("
                        "CAST(:id AS uuid), :rev, 'record_launch', CAST(:evidence AS text))"
                    ),
                    {
                        "id": str(inst_id),
                        "rev": uv_prepared.installation.revision,
                        "evidence": json.dumps({**receipt_gen1_dict, **invalid}),
                    },
                )

    ct_receipt = PluginLaunchReceipt(
        installation_id=container_inst_id,
        registry_id=ct_prepared.registry_id,
        artifact=ct_artifact,
        image_id=f"sha256:{'e' * 64}",
        container_id="f" * 64,
        resource=cpu_resource,
    )
    ct_recorded = await topo.command_plugin_installation(
        container_inst_id,
        ct_prepared.installation.revision,
        "record_launch",
        ct_receipt.model_dump(mode="json"),
    )
    with pytest.raises(ValueError, match="invalid_identity"):
        await topo.authorize_plugin_routing_replacement(
            container_inst_id,
            ct_recorded.installation.revision,
            uuid4(),
            endpoint=ct_url,
            container_id="proc:31001:555111",
            boot_id="boot-ct-1",
        )
    raw_ct_reject = (
        await db_session.execute(
            text(
                "SELECT yoao_inference_topology_v1.authorize_plugin_routing_replacement("
                "CAST(:id AS uuid), :rev, CAST(:ctrl AS uuid), :endpoint, 'proc:31001:555111', 'boot-ct-1')"
            ),
            {
                "id": str(container_inst_id),
                "rev": ct_recorded.installation.revision,
                "ctrl": str(uuid4()),
                "endpoint": ct_url,
            },
        )
    ).scalar_one()
    assert raw_ct_reject["status"] == "rejected"
    assert raw_ct_reject["reason"] == "invalid_identity"

    uv_recorded = await topo.command_plugin_installation(
        inst_id,
        uv_prepared.installation.revision,
        "record_launch",
        receipt_gen1_dict,
    )
    with pytest.raises(ValueError, match="control_identity"):
        await topo.authorize_plugin_routing_replacement(
            inst_id,
            uv_recorded.installation.revision,
            uuid4(),
            endpoint=uv_url,
            process_identity=proc_gen1,
            boot_id="boot-uv-1",
        )
    ctrl_id_1 = uuid5(
        inst_id,
        f"plugin:bind-routing:{proc_gen1.control_operation_token()}:boot-uv-1",
    )
    await topo.authorize_plugin_routing_replacement(
        inst_id,
        uv_recorded.installation.revision,
        ctrl_id_1,
        endpoint=uv_url,
        process_identity=proc_gen1,
        boot_id="boot-uv-1",
    )
    activate_ev_1 = {
        **receipt_gen1_dict,
        "endpoint": uv_url,
        "boot_id": "boot-uv-1",
        "control_epoch": None,
    }
    uv_active_1 = await topo.command_plugin_installation(
        inst_id,
        uv_recorded.installation.revision,
        "activate",
        activate_ev_1,
    )
    assert uv_active_1.installation.status == "active"

    from app.config import settings

    monkeypatch.setattr(settings, "plugin_deploy_operations_dir", str(tmp_path))
    store = PluginDeployJobStore(tmp_path)
    _write_heartbeat(store, owned_installations=[str(inst_id), str(container_inst_id)])
    for item, identity in (
        (
            uv_active_1,
            {
                "pid": 31001,
                "pgid": 31001,
                "start_ticks": "555111",
                "launch_generation": 1,
            },
        ),
        (ct_recorded, {"container_id": "f" * 64, "image_id": "sha256:" + "e" * 64}),
    ):

        async def submit(**extra):
            return await httpx_client.post(
                "/api/v1/admin/plugin-deployments/jobs",
                headers={"Authorization": f"Bearer {super_admin[1]}"},
                json={
                    "action": "stop_inference_container",
                    "expected_deployment": "host-a",
                    "expected_runner_id": "runner-1",
                    "manage_inference": {
                        "installation_id": str(item.installation.installation_id),
                        "expected_revision": item.installation.revision,
                        **extra,
                    },
                },
            )

        stale = {next(iter(identity)): "stale"}
        assert (await submit(expected_launch_identity=stale)).status_code == 409
        accepted = await submit()
        assert accepted.status_code == 202, accepted.text
        claimed = store.claim_next_job(deployment="host-a", runner_id="runner-1")
        assert claimed["payload"]["expected_launch_identity"] == identity
        if item is uv_active_1:
            exit_job = claimed
        store.event(claimed, "complete", "ok", status="succeeded", kind="success")

    uv_disabled_1 = await topo.command_plugin_installation(
        inst_id,
        uv_active_1.installation.revision,
        "disable",
    )
    assert uv_disabled_1.installation.status == "disabled"

    monkeypatch.setenv("YOAO_MASTER_KEY", generate_master_key())
    token = internal_capability_token("deployer_runner")
    observation = {
        "job_id": exit_job["id"],
        "runner_id": "runner-1",
        "host_boot_id": str(uuid4()),
        "launch": receipt_gen1_dict,
    }

    async def quiesce_exited(bearer=token, **changes):
        return await httpx_client.post(
            f"/api/v1/admin/ml-integrations/plugins/installations/{inst_id}/quiesce",
            headers={"Authorization": f"Bearer {bearer}"},
            json={
                "expected_revision": uv_disabled_1.installation.revision,
                "process_exit": {**observation, **changes},
            },
        )

    assert (await quiesce_exited(super_admin[1])).status_code == 403
    assert (await quiesce_exited()).status_code == 409
    retry = store.reserve(
        action="start_inference_container",
        payload={
            **exit_job["payload"],
            "expected_revision": uv_disabled_1.installation.revision,
        },
        requested_by_id=str(uuid4()),
        requested_by_role="super_admin",
        expected_deployment="host-a",
        expected_runner_id="runner-1",
    )
    store.publish(retry["id"])
    store.claim_next_job(deployment="host-a", runner_id="runner-1")
    observation["job_id"] = retry["id"]
    assert (await quiesce_exited(runner_id="other")).status_code == 409
    wrong = {**receipt_gen1_dict, "start_ticks": "555112"}
    assert (await quiesce_exited(launch=wrong)).status_code == 409
    response = await quiesce_exited()
    assert response.status_code == 200, response.text
    assert response.json()["safe_to_stop"] is True
    assert response.json()["process_launch"] == receipt_gen1_dict
    uv_quiesced_1 = await topo.get_plugin_installation(inst_id)
    assert (
        uv_quiesced_1.installation.revision == uv_disabled_1.installation.revision + 1
    )

    stale_receipt_dict = {
        **receipt_gen1_dict,
        "pid": 31002,
        "pgid": 31002,
        "start_ticks": "555222",
        "launch_generation": 1,
    }
    with pytest.raises(ValueError, match="stopped launch cannot be reactivated"):
        async with db_session.begin_nested():
            await topo.command_plugin_installation(
                inst_id,
                uv_quiesced_1.installation.revision,
                "record_launch",
                stale_receipt_dict,
            )

    receipt_gen2_dict = {
        **stale_receipt_dict,
        "start_ticks": None,
        "launch_generation": 2,
    }
    del receipt_gen2_dict["source_tree_sha256"]
    uv_recorded_2 = await topo.command_plugin_installation(
        inst_id,
        uv_quiesced_1.installation.revision,
        "record_launch",
        receipt_gen2_dict,
    )
    proc_gen2 = GPUProcessLaunchIdentity.model_validate(
        {
            k: v
            for k, v in receipt_gen2_dict.items()
            if k not in {"installation_id", "registry_id", "resource"}
        }
    )
    ctrl_id_2 = uuid5(
        inst_id,
        f"plugin:bind-routing:{proc_gen2.control_operation_token()}:boot-uv-2",
    )
    await topo.authorize_plugin_routing_replacement(
        inst_id,
        uv_recorded_2.installation.revision,
        ctrl_id_2,
        endpoint=uv_url,
        process_identity=proc_gen2.model_dump(mode="json"),
        boot_id="boot-uv-2",
    )
    activate_ev_2 = {
        **receipt_gen2_dict,
        "endpoint": uv_url,
        "boot_id": "boot-uv-2",
        "control_epoch": None,
    }
    uv_active_2 = await topo.command_plugin_installation(
        inst_id,
        uv_recorded_2.installation.revision,
        "activate",
        activate_ev_2,
    )
    assert uv_active_2.installation.status == "active"

    uv_disabled_2 = await topo.command_plugin_installation(
        inst_id,
        uv_active_2.installation.revision,
        "disable",
    )
    uv_quiesced_2 = await topo.command_plugin_installation(
        inst_id,
        uv_disabled_2.installation.revision,
        "quiesce",
        {
            **activate_ev_2,
            "generation": None,
            "operation_id": str(uuid4()),
            "pool_ids": ["ocr"],
        },
    )
    uv_retired = await topo.command_plugin_installation(
        inst_id,
        uv_quiesced_2.installation.revision,
        "retire",
    )
    assert uv_retired.installation.status == "retired"

    with pytest.raises(
        DBAPIError, match="ck_plugin_replacement_bindings_typed_identity"
    ):
        async with db_session.begin_nested():
            await db_session.execute(
                text(
                    "INSERT INTO yoao_inference_routing_v1.plugin_replacement_bindings "
                    "(control_id, registry_id, revision, endpoint, container_id, process_identity, boot_id) "
                    "VALUES (CAST(:cid AS uuid), CAST(:rid AS uuid), 1, :ep, 'proc:31001:555111', NULL, 'boot-bad')"
                ),
                {
                    "cid": str(uuid4()),
                    "rid": str(container_inst_id),
                    "ep": ct_url,
                },
            )

    with pytest.raises(
        DBAPIError, match="ck_plugin_replacement_bindings_typed_identity"
    ):
        async with db_session.begin_nested():
            await db_session.execute(
                text(
                    "INSERT INTO yoao_inference_routing_v1.plugin_replacement_bindings "
                    "(control_id, registry_id, revision, endpoint, container_id, process_identity, boot_id) "
                    "VALUES (CAST(:cid AS uuid), CAST(:rid AS uuid), 1, :ep, :ctid, CAST(:proc AS jsonb), 'boot-both')"
                ),
                {
                    "cid": str(uuid4()),
                    "rid": str(container_inst_id),
                    "ep": ct_url,
                    "ctid": "f" * 64,
                    "proc": json.dumps(proc_gen1.model_dump(mode="json")),
                },
            )

    with pytest.raises(DBAPIError, match="plugin_replacement_bindings_control_id_fkey"):
        async with db_session.begin_nested():
            await db_session.execute(
                text(
                    "INSERT INTO yoao_inference_routing_v1.plugin_replacement_bindings "
                    "(control_id, registry_id, revision, endpoint, container_id, process_identity, boot_id) "
                    "VALUES (CAST(:cid AS uuid), CAST(:rid AS uuid), 1, :ep, NULL, CAST(:proc AS jsonb), 'boot-typed-uv')"
                ),
                {
                    "cid": str(uuid4()),
                    "rid": str(inst_id),
                    "ep": uv_url,
                    "proc": json.dumps(proc_gen1.model_dump(mode="json")),
                },
            )


def test_stale_queued_stop_and_retire_rejected_after_session_restart_for_uv_and_container_and_pid_reuse(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    """R3: Stale queued stop/retire jobs from an older session cannot disable or signal a restarted process."""
    import yoao._plugin_uv as uv_mod
    from yoao.plugin_deployment import LocalPluginConfig, LocalPluginDeployment
    from yoao.contracts.inference.plugin import (
        PluginInstallation,
        PluginInstallationResponse,
        PluginManifest,
        PluginModelCapability,
        PluginPoolTopology,
        PluginProcessLaunchReceipt,
        PluginQuiesceResponse,
        PluginResourceBinding,
        PluginResourceRequirements,
    )

    runner_mod = _load_runner_module()
    ops_dir = tmp_path / "ops"
    state_root = tmp_path / "state"
    state_root.mkdir(mode=0o700, exist_ok=True)
    pkg_root = tmp_path / "packages"
    pkg_dir = pkg_root / "rapidocr-uv"
    source = _local_uv_deployment(pkg_dir, "yoao.ocr.rapidocr", "1.2.0")
    monkeypatch.setenv("YOAO_AUTO_PIP_MIRROR", "0")

    store = PluginDeployJobStore(ops_dir)
    api_calls: list[tuple[str, int]] = []
    stop_signals: list[dict] = []

    class _StatefulPluginsClient:
        def __init__(self) -> None:
            self.by_id: dict[str, PluginInstallationResponse] = {}

        def _make(
            self, iid: uuid.UUID, manifest: PluginManifest, status: str, rev: int
        ):
            return PluginInstallationResponse(
                registry_id=iid,
                installation=PluginInstallation(
                    installation_id=iid,
                    execution_mode=manifest.execution_mode,
                    status=status,  # type: ignore[arg-type]
                    revision=rev,
                    manifest=manifest,
                    resource=PluginResourceBinding(logical_device="cpu"),
                ),
            )

        def prepare(self, req):
            iid = req.installation_id
            resp = self._make(iid, req.manifest, "prepared", 1)
            self.by_id[str(iid)] = resp
            return resp

        def record_launch(self, iid: str, req):
            cur = self.by_id[iid]
            assert req.expected_revision == cur.installation.revision
            resp = self._make(
                cur.installation.installation_id,
                cur.installation.manifest,
                cur.installation.status,
                cur.installation.revision + 1,
            )
            self.by_id[iid] = resp
            return resp

        def activate(self, iid: str, req):
            cur = self.by_id[iid]
            assert req.expected_revision == cur.installation.revision
            resp = self._make(
                cur.installation.installation_id,
                cur.installation.manifest,
                "active",
                cur.installation.revision + 1,
            )
            self.by_id[iid] = resp
            return resp

        def get(self, iid: str):
            return self.by_id[iid]

        def disable(self, iid: str, expected_revision: int):
            api_calls.append(("disable", expected_revision))
            cur = self.by_id[iid]
            assert expected_revision == cur.installation.revision
            resp = self._make(
                cur.installation.installation_id,
                cur.installation.manifest,
                "disabled",
                cur.installation.revision + 1,
            )
            self.by_id[iid] = resp
            return resp

        def quiesce(self, iid: str, expected_revision: int):
            api_calls.append(("quiesce", expected_revision))
            cur = self.by_id[iid]
            assert expected_revision == cur.installation.revision
            resp = self._make(
                cur.installation.installation_id,
                cur.installation.manifest,
                cur.installation.status,
                cur.installation.revision + 1,
            )
            self.by_id[iid] = resp
            return PluginQuiesceResponse(
                registry_id=resp.registry_id,
                installation=resp.installation,
                safe_to_stop=True,
                launch=None,
                process_launch=None,
            )

        def retire(self, iid: str, expected_revision: int):
            api_calls.append(("retire", expected_revision))
            cur = self.by_id[iid]
            assert expected_revision == cur.installation.revision
            resp = self._make(
                cur.installation.installation_id,
                cur.installation.manifest,
                "retired",
                cur.installation.revision + 1,
            )
            self.by_id[iid] = resp
            return resp

    plugins_api = _StatefulPluginsClient()
    spawn_seq = {"n": 0}

    def fake_ensure_venv(venv_dir: Path, *_a, **_k):
        (venv_dir / "bin").mkdir(parents=True, exist_ok=True)
        py = venv_dir / "bin" / "python"
        if not py.exists():
            py.symlink_to(sys.executable)
        return py, False

    def fake_spawn(**kw):
        spawn_seq["n"] += 1
        gen = int(kw.get("launch_generation") or spawn_seq["n"])
        pid = 55100 + spawn_seq["n"] * 10
        ticks = str(11111 * spawn_seq["n"])
        return (
            PluginProcessLaunchReceipt(
                installation_id=kw["installation_id"],
                registry_id=kw["registry_id"],
                pid=pid,
                pgid=pid,
                start_ticks=ticks,
                launch_generation=gen,
                python_executable=str(kw["venv_dir"] / "bin" / "python"),
                venv_path=str(kw["venv_dir"]),
                entrypoint=list(kw["entrypoint"]),
                lockfile_sha256=str(kw["lockfile_sha256"]),
                entrypoint_sha256=str(kw["entrypoint_sha256"]),
                resource=kw["resource"],
            ),
            "host-boot-r3-1",
        )

    def fake_stop(**kw):
        stop_signals.append(dict(kw))
        return "stopped"

    monkeypatch.setattr(uv_mod, "ensure_isolated_venv", fake_ensure_venv)
    monkeypatch.setattr(uv_mod, "spawn_uv_plugin_process", fake_spawn)
    monkeypatch.setattr(uv_mod, "stop_uv_plugin_process", fake_stop)

    runner = runner_mod.PluginDeployerRunner(
        deployment="r3-node",
        api_url="http://127.0.0.1:8000",
        store=store,
        state_root=state_root,
        allowed_image_hosts=["ghcr.io"],
        docker_network="yoao-plugins",
        allowed_ports=[18120, 18121],
        allowed_build_roots=[str(pkg_root)],
        api_client=SimpleNamespace(plugins=plugins_api),
        runtime=SimpleNamespace(),
        uv_prober=lambda: True,
        retirement_checker=lambda _id: None,
    )
    monkeypatch.setattr(runner, "_wait_local_http_ready", lambda *a, **k: None)
    runner.write_heartbeat()

    dep_job = store.reserve(
        action="deploy_inference_uv",
        payload={
            "name": "rapidocr-uv-r3",
            "host_port": 18120,
            **source,
        },
        requested_by_id=str(uuid4()),
        requested_by_role="super_admin",
        expected_deployment="r3-node",
        expected_runner_id=runner.runner_id,
    )
    store.publish(dep_job["id"])
    done_dep = runner.poll_once()
    assert done_dep is not None and done_dep["status"] == "succeeded", (
        done_dep.get("error") if done_dep else None
    )
    uv_inst_id = done_dep["result"]["installation_id"]
    rev_gen1 = plugins_api.get(uv_inst_id).installation.revision
    assert rev_gen1 == 2
    gen1_identity = {
        "pid": 55110,
        "pgid": 55110,
        "start_ticks": "11111",
        "launch_generation": 1,
        "host_boot_id": "host-boot-r3-1",
    }

    restart_job = store.reserve(
        action="start_inference_container",
        payload={
            "installation_id": uv_inst_id,
            "expected_revision": rev_gen1,
            "expected_launch_identity": gen1_identity,
        },
        requested_by_id=str(uuid4()),
        requested_by_role="super_admin",
        expected_deployment="r3-node",
        expected_runner_id=runner.runner_id,
    )
    store.publish(restart_job["id"])
    done_restart = runner.poll_once()
    assert done_restart is not None and done_restart["status"] == "succeeded"
    assert done_restart["result"]["launch_generation"] == 2
    rev_gen2 = plugins_api.get(uv_inst_id).installation.revision
    assert rev_gen2 > rev_gen1

    api_calls.clear()
    stop_signals.clear()
    for stale_action in ("stop_inference_container", "retire_inference_container"):
        stale_job = store.reserve(
            action=stale_action,
            payload={
                "installation_id": uv_inst_id,
                "expected_revision": rev_gen1,
                "expected_launch_identity": gen1_identity,
            },
            requested_by_id=str(uuid4()),
            requested_by_role="super_admin",
            expected_deployment="r3-node",
            expected_runner_id=runner.runner_id,
        )
        store.publish(stale_job["id"])
        stale_res = runner.poll_once()
        assert stale_res is not None and stale_res["status"] == "failed"
        assert api_calls == [], (
            f"Stale {stale_action} must not disable/quiesce/retire newer gen"
        )
        assert stop_signals == [], f"Stale {stale_action} must not signal newer process"
        assert plugins_api.get(uv_inst_id).installation.status == "active"

    pid_reuse_job = store.reserve(
        action="stop_inference_container",
        payload={
            "installation_id": uv_inst_id,
            "expected_revision": rev_gen2,
            "expected_launch_identity": {
                "pid": 55120,
                "pgid": 55120,
                "start_ticks": "99999-reused",
                "launch_generation": 2,
                "host_boot_id": "host-boot-r3-1",
            },
        },
        requested_by_id=str(uuid4()),
        requested_by_role="super_admin",
        expected_deployment="r3-node",
        expected_runner_id=runner.runner_id,
    )
    store.publish(pid_reuse_job["id"])
    reuse_res = runner.poll_once()
    assert reuse_res is not None and reuse_res["status"] == "failed"
    assert "start_ticks" in (reuse_res.get("error") or "")
    assert api_calls == [] and stop_signals == []
    assert plugins_api.get(uv_inst_id).installation.status == "active"

    ct_art = f"ghcr.io/yoao-labs/rapidocr@sha256:{'a' * 64}"
    ct_manifest = PluginManifest(
        plugin_id="yoao.ocr.rapidocr",
        version="1.2.0",
        display_name="RapidOCR CT R3",
        publisher="YOAO Official",
        license="Apache-2.0",
        execution_mode="container",
        entrypoint=["python", "-m", "server"],
        artifact=ct_art,
        asset_manifest_sha256="0" * 64,
        capabilities=["inference"],
        pools={"default": PluginPoolTopology(cap=1)},
        resource=PluginResourceRequirements(
            device="cpu", memory_mb=512, gpu_memory_mb=0
        ),
        models=[
            PluginModelCapability(
                id="rapidocr-v4",
                task="ocr",
                is_interactive=False,
                supported_prompts=["auto"],
                supported_inputs=["image"],
                supported_geometric_outputs=["bbox"],
            )
        ],
    )
    ct_live: dict[str, dict] = {}
    ct_seq = {"n": 0}
    ct_stopped: list[str] = []

    class _FakeCtDocker:
        def exists(self, container) -> bool:
            return container.name in ct_live

        def ensure_started(self, container) -> dict:
            ct_seq["n"] += 1
            rec = {
                "id": f"{ct_seq['n']:064x}",
                "image_id": f"sha256:{'1' * 64}",
                "started_at": f"2026-12-19T01:00:0{ct_seq['n']}Z",
            }
            ct_live[container.name] = rec
            return rec

        def verify_running(self, container) -> dict:
            return ct_live[container.name]

        def wait_ready(self, container, container_id: str) -> None:
            assert ct_live[container.name]["id"] == container_id

        def stop_and_remove(
            self, container, expected_id: str, expected_started_at: str | None
        ) -> None:
            ct_stopped.append(expected_id)
            ct_live.pop(container.name, None)

        def create_candidate(self, container) -> dict:
            return self.ensure_started(container)

        def start_candidate(
            self, container, container_id: str, *, may_start: bool = True
        ) -> dict:
            return ct_live[container.name]

    ct_docker = _FakeCtDocker()
    ct_dir = state_root / "inst-ct-r3"
    ct_dir.mkdir(mode=0o700, exist_ok=True)
    ct_cfg = LocalPluginConfig(
        name="rapidocr-ct-r3",
        url="http://127.0.0.1:18121",
        manifest=ct_manifest,
        network="yoao-plugins",
        host_port=18121,
        container_port=8000,
        cpus=1.0,
        gpu_verify_keyring={},
        image_hosts=["ghcr.io"],
    )
    ct_dep = LocalPluginDeployment(
        plugins_api, "http://127.0.0.1:8000", ct_dir, docker=ct_docker
    )
    ct_dep.prepare(ct_cfg)
    ct_active = ct_dep.install(qualify=False)
    ct_inst_id = str(ct_active.installation.installation_id)
    ct_receipt_v1 = ct_dep.store.load()
    ct_v1_rev = ct_active.installation.revision
    ct_v1_cid = ct_receipt_v1["launch"]["container_id"]
    runner._deployment_factory = lambda sd: LocalPluginDeployment(
        plugins_api, "http://127.0.0.1:8000", sd, docker=ct_docker
    )
    runner.write_heartbeat()

    ct_receipt_v2 = dict(ct_receipt_v1)
    ct_receipt_v2["launch"] = {**ct_receipt_v1["launch"], "container_id": "2" * 64}
    ct_receipt_v2["started_at"] = "2026-12-19T02:00:00Z"
    ct_dep.store.save(ct_receipt_v2)
    ct_cur = plugins_api.get(ct_inst_id)
    plugins_api.by_id[ct_inst_id] = plugins_api._make(
        ct_cur.installation.installation_id,
        ct_cur.installation.manifest,
        "active",
        ct_v1_rev + 3,
    )

    api_calls.clear()
    ct_stopped.clear()
    for stale_action in ("stop_inference_container", "retire_inference_container"):
        stale_ct_job = store.reserve(
            action=stale_action,
            payload={
                "installation_id": ct_inst_id,
                "expected_revision": ct_v1_rev,
                "expected_launch_identity": {"container_id": ct_v1_cid},
            },
            requested_by_id=str(uuid4()),
            requested_by_role="super_admin",
            expected_deployment="r3-node",
            expected_runner_id=runner.runner_id,
        )
        store.publish(stale_ct_job["id"])
        stale_ct_res = runner.poll_once()
        assert stale_ct_res is not None and stale_ct_res["status"] == "failed"
        assert api_calls == []
        assert ct_stopped == []
        assert plugins_api.get(ct_inst_id).installation.status == "active"


@pytest.mark.asyncio
async def test_server_frozen_project_scope_enable_retry_and_revocation(
    db_session, super_admin, httpx_client, tmp_path, monkeypatch
) -> None:
    from sqlalchemy import select
    from app.api.v1 import admin_plugin_deployments as deploy_api
    from app.config import settings
    from app.db.models.project import Project
    from app.services import plugin_deploy_operations as ops_mod
    from app.services.ml_backend import MLBackendService
    from tests.test_plugin_availability_and_removal import _seed_active_direct_plugin

    monkeypatch.setattr(settings, "yoao_edition", "team")
    monkeypatch.setattr(settings, "audit_async", False)

    queue_dir = tmp_path / "deploy-queue-p1-10"
    store = PluginDeployJobStore(queue_dir)
    _write_heartbeat(store)
    monkeypatch.setattr(
        ops_mod, "plugin_deploy_operations_directory", lambda: queue_dir
    )
    monkeypatch.setattr(deploy_api, "get_plugin_deploy_store", lambda: store)

    owner, token = super_admin
    headers = {"Authorization": f"Bearer {token}"}

    proj_ok = Project(
        display_id=f"P10-{uuid4().hex[:6]}",
        name="P1-10 Image OK",
        type_label="Object Detection",
        type_key="object_detection",
        data_type="image",
        owner_id=owner.id,
        label_config={},
    )
    proj_disabled = Project(
        display_id=f"P10-{uuid4().hex[:6]}",
        name="P1-10 Image Disabled",
        type_label="Object Detection",
        type_key="object_detection",
        data_type="image",
        owner_id=owner.id,
        label_config={},
    )
    proj_pc = Project(
        display_id=f"P10-{uuid4().hex[:6]}",
        name="P1-10 PointCloud",
        type_label="3D Point Cloud",
        type_key="point_cloud",
        data_type="point_cloud",
        owner_id=owner.id,
        label_config={},
    )
    db_session.add_all([proj_ok, proj_disabled, proj_pc])
    await db_session.flush()

    activated, pool = await _seed_active_direct_plugin(
        db_session,
        name="P1-10 OCR",
        url=f"http://127.0.0.1:19{uuid4().int % 800 + 100}",
        supported_inputs=["full_image"],
    )
    ml_svc = MLBackendService(db_session)
    await ml_svc.set_pool_enabled(proj_disabled.id, pool.id, False)
    await db_session.commit()

    reserved = store.reserve(
        action="deploy_inference_container",
        payload={
            "catalog_id": "rapidocr",
            "name": "p1-10-ocr",
            "image": f"ghcr.io/yoao-labs/rapidocr-cpu@sha256:{'a' * 64}",
            "host_port": 18100,
            "cpus": 2.0,
            "source_tier": "official",
        },
        requested_by_id=str(owner.id),
        requested_by_role="super_admin",
        expected_deployment="host-a",
        expected_runner_id="runner-1",
        target_project_ids=[str(proj_ok.id), str(proj_disabled.id), str(proj_pc.id)],
    )
    job_id = reserved["id"]
    store.publish(job_id)
    claimed = store.claim_next_job(deployment="host-a", runner_id="runner-1")
    assert claimed is not None and claimed["id"] == job_id
    store.append_progress(
        job_id=job_id,
        deployment="host-a",
        runner_id="runner-1",
        phase="complete",
        status="succeeded",
        result={
            "installation_id": str(activated.registry_id),
            "registry_id": str(activated.registry_id),
            "pool_id": str(pool.id),
        },
    )

    resp1 = await httpx_client.post(
        f"/api/v1/admin/plugin-deployments/jobs/{job_id}/enable-projects",
        headers=headers,
    )
    assert resp1.status_code == 200, resp1.text
    scope1 = resp1.json()["project_authorization_scope"]
    assert scope1["target_project_ids"] == [
        str(proj_ok.id),
        str(proj_disabled.id),
        str(proj_pc.id),
    ]
    by_pid1 = {it["project_id"]: it for it in scope1["items"]}
    assert by_pid1[str(proj_ok.id)]["status"] == "succeeded"
    assert by_pid1[str(proj_disabled.id)]["status"] == "failed"
    assert "禁用" in (by_pid1[str(proj_disabled.id)]["error"] or "")
    assert by_pid1[str(proj_pc.id)]["status"] == "failed"

    reloaded = store.read(f"{job_id}.json")
    assert reloaded is not None
    assert reloaded["project_authorization_scope"]["installation_id"] == str(
        activated.registry_id
    )
    assert len(reloaded["project_authorization_scope"]["target_project_ids"]) == 3

    await ml_svc.set_pool_enabled(proj_disabled.id, pool.id, True)
    await db_session.commit()
    resp2 = await httpx_client.post(
        f"/api/v1/admin/plugin-deployments/jobs/{job_id}/enable-projects",
        headers=headers,
    )
    assert resp2.status_code == 200, resp2.text
    by_pid2 = {
        it["project_id"]: it
        for it in resp2.json()["project_authorization_scope"]["items"]
    }
    assert by_pid2[str(proj_ok.id)]["status"] == "succeeded"
    assert by_pid2[str(proj_disabled.id)]["status"] == "succeeded"
    assert by_pid2[str(proj_pc.id)]["status"] == "failed"
    assert (
        await db_session.scalar(select(Project.id).where(Project.id == proj_ok.id))
        == proj_ok.id
    )


def _install_uv_catalog(monkeypatch):
    from app.services import plugin_catalog_sync as catalogs

    commit_sha = "e" * 40
    snapshot = catalogs.RemotePluginCatalogResponse(
        source_repo="YOAO-Labs/YOAO-Plugins",
        ref="main",
        commit_sha=commit_sha,
        synced_at="2026-12-28T00:00:00Z",
        cached=True,
        items=[
            catalogs.RemoteCatalogPluginItemOut(
                catalog_id="rapidocr",
                category="inference",
                extension_point="inference",
                scope_tier="project",
                display_name="RapidOCR",
                version="1.0.0",
                publisher="YOAO Official",
                license="Apache-2.0",
                source_tier="official",
                summary="RapidOCR",
                capabilities=["inference", "ocr"],
                homepage="https://github.com/YOAO-Labs/YOAO-Plugins",
                source_url=f"https://github.com/YOAO-Labs/YOAO-Plugins/tree/{commit_sha}/plugins/inference/rapidocr",
                repo_path="plugins/inference/rapidocr",
                commit_sha=commit_sha,
                content_hash="f" * 64,
                source_tree_sha256="9" * 64,
                python_version=">=3.10,<3.14",
                lockfile="uv.lock",
                lockfile_sha256="1" * 64,
                target_artifacts=[
                    catalogs.CatalogTargetArtifactOut(
                        os="linux",
                        arch="amd64",
                        device="cpu",
                        execution_mode="uv_venv",
                        python_version=">=3.10,<3.14",
                        lockfile="uv.lock",
                        lockfile_sha256="1" * 64,
                        entrypoint=["python", "-m", "uvicorn", "main:app"],
                        extras=["cpu"],
                    )
                ],
            )
        ],
    )
    monkeypatch.setattr(
        catalogs, "get_cached_official_plugin_catalog", lambda *a, **kw: snapshot
    )
    monkeypatch.setattr(
        catalogs,
        "get_official_catalog_item",
        lambda pid, **kw: snapshot.items[0] if pid == "rapidocr" else None,
    )
    return snapshot


@pytest.mark.asyncio
async def test_uv_source_mutual_exclusivity_trust_and_queue_validation(
    tmp_path, monkeypatch
):
    from app.services.plugin_deployment_candidates import bind_install_source
    from app.services.plugin_image_resolver import ImageResolveError

    snapshot = _install_uv_catalog(monkeypatch)
    commit_sha = snapshot.commit_sha
    allowed_root = tmp_path / "allowed"
    local = _local_uv_deployment(allowed_root / "custom-plugin", "rapidocr")[
        "local_source"
    ]
    node = {
        "allowed_build_roots": [str(allowed_root)],
        "allowed_git_hosts": ["github.com", "git.example.org"],
        "host_os": "linux",
        "host_arch": "amd64",
        "python_version": "3.13.18",
        "allowed_image_hosts": ["ghcr.io"],
    }

    official_payload: dict = {
        "catalog_id": "rapidocr",
        "name": "RapidOCR CPU",
        "host_port": 18005,
        "device": "cpu",
        "source_tier": "third_party",
    }
    await bind_install_source(official_payload, mode="uv_venv", ssh=False, node=node)
    assert official_payload["source_tier"] == "official"
    assert official_payload["catalog_verified_official"] is True
    assert official_payload["git_source"] == {
        "repo": "YOAO-Labs/YOAO-Plugins",
        "ref": "main",
        "subdir": "plugins/inference/rapidocr",
        "commit_sha": commit_sha,
    }

    identity = official_payload["catalog_expected_identity"]
    assert identity["expected_git_source"] == official_payload["git_source"]
    assert identity["expected_source_tree_sha256"] == "9" * 64
    assert identity["expected_lockfile_sha256"] == "1" * 64
    assert identity["expected_extras"] == ["cpu"]

    with pytest.raises(ImageResolveError, match="授权"):
        await bind_install_source(
            {
                "name": "Custom Local",
                "local_source": local,
                "source_tier": "official",
            },
            mode="uv_venv",
            ssh=False,
            node=node,
        )

    with pytest.raises(ImageResolveError, match="插件 ID"):
        await bind_install_source(
            {"local_source": local, "approved_source_snapshot": True},
            mode="uv_venv",
            ssh=False,
            node=node,
        )

    local_payload: dict = {
        "name": "Custom Local",
        "catalog_id": "rapidocr",
        "local_source": local,
        "approved_source_snapshot": True,
        "source_tier": "official",
    }
    await bind_install_source(local_payload, mode="uv_venv", ssh=False, node=node)
    assert local_payload["source_tier"] == "third_party"
    assert local_payload["catalog_verified_official"] is False

    with pytest.raises(ImageResolveError):
        await bind_install_source(
            {
                "name": "Both Sources",
                "git_source": official_payload["git_source"],
                "local_source": local,
                "approved_source_snapshot": True,
            },
            mode="uv_venv",
            ssh=False,
            node=node,
        )

    store = PluginDeployJobStore(tmp_path / "ops")
    store.write(
        "heartbeat.json",
        {
            "timestamp": time.time(),
            "deployment": "local-test",
            "runner_id": "runner-1",
            "docker_network": "yoao-plugins",
            "docker_available": False,
            "uv_available": True,
            "execution_modes": ["uv_venv"],
            "allowed_ports": [18005, 18006],
            "allowed_image_hosts": ["ghcr.io"],
            "allowed_git_hosts": node["allowed_git_hosts"],
            "allowed_build_roots": [str(allowed_root)],
            "available_gpus": [],
            "owned_installations": [],
            "host_os": "linux",
            "host_arch": "amd64",
        },
    )

    def reserve(payload):
        return store.reserve(
            action="deploy_inference_uv",
            payload=payload,
            requested_by_id="admin-1",
            requested_by_role="super_admin",
            expected_deployment="local-test",
            expected_runner_id="runner-1",
        )

    outside = tmp_path / "outside"
    outside.mkdir()
    with pytest.raises(DeployerValidationError):
        reserve(
            {
                **local_payload,
                "host_port": 18005,
                "local_source": {**local, "path": str(outside)},
            }
        )

    manual_git = {
        "name": "Custom Git",
        "host_port": 18006,
        "git_source": {
            **official_payload["git_source"],
            "repo": "https://git.example.org/team/plugins",
        },
        "source_tier": "third_party",
        "approved_source_snapshot": True,
        "catalog_verified_official": False,
        "catalog_expected_identity": local_payload["catalog_expected_identity"],
    }
    for repo in ("file:///tmp/plugins", "https://untrusted.example.org/team/plugins"):
        with pytest.raises(DeployerValidationError):
            reserve(
                {
                    **manual_git,
                    "git_source": {**manual_git["git_source"], "repo": repo},
                }
            )

    manual_job = reserve(manual_git)
    assert manual_job["payload"]["git_source"] == manual_git["git_source"]
    store.abort_reservation(manual_job["id"])
    job = reserve(official_payload)
    assert job["payload"]["git_source"]["commit_sha"] == commit_sha

    store.publish(job["id"])
    runner = {"deployment": "local-test", "runner_id": "runner-1"}
    assert store.claim_next_job(**runner)["id"] == job["id"]
    installation_id = str(uuid4())
    receipt = {
        "installation_id": installation_id,
        "execution_mode": "uv_venv",
        "source_kind": "git_source",
        "git_source": job["payload"]["git_source"],
        "source_tier": "official",
        "source_tree_sha256": "9" * 64,
        "lockfile_sha256": "1" * 64,
        "device": "cpu",
        "selected_extras": ["cpu"],
    }
    states = PluginUpdateStateStore(store.directory)
    store.append_progress(job_id=job["id"], **runner, status="running", result=receipt)
    assert states.read(installation_id)["installed_source_tree_sha256"] is None
    store.append_progress(
        job_id=job["id"], **runner, phase="complete", status="succeeded", result=receipt
    )
    installed = states.read(installation_id)
    assert installed["installed_commit_sha"] == commit_sha
    assert installed["installed_source_tree_sha256"] == "9" * 64
    assert installed["tracked_source"] == {
        "source_tier": "official",
        "git_source": official_payload["git_source"],
    }


def test_store_query_jobs_pagination_attribution_and_status_counts(tmp_path):
    from datetime import UTC, datetime, timedelta
    from fastapi import HTTPException
    from app.api.v1.admin_plugin_deployments import PluginDeployNodePairIn
    from app.services.plugin_deploy_operations import PluginDeployJobStore

    store = PluginDeployJobStore(tmp_path / "ops-unit-query")
    ssh_pending_job_id = str(uuid4())
    ssh_inst_id = str(uuid4())
    db_inst_id = str(uuid4())
    conflict_inst_id = str(uuid4())

    store.record_node_heartbeat(
        {
            "deployment": "node-a",
            "runner_id": "runner-a",
            "endpoint_host": "10.0.0.1",
            "docker_available": True,
            "docker_network": "yoao-plugins",
            "allowed_image_hosts": ["ghcr.io"],
            "allowed_ports": [18100],
            "occupied_ports": [],
            "available_gpus": [],
            "owned_installations": [],
            "ssh_targets": [
                {
                    "installation_id": ssh_inst_id,
                    "pending_start_job_id": ssh_pending_job_id,
                    "ssh_host": "10.0.0.99",
                    "ssh_port": 22,
                    "ssh_username": "yoao",
                    "expected_host_key_fingerprint": "SHA256:" + "A" * 43,
                    "runtime_mode": "container",
                    "host_port": 18100,
                }
            ],
            "catalog_images": [],
            "execution_modes": ["container"],
        }
    )

    base_ts = datetime(2026, 12, 29, 10, 0, 0, tzinfo=UTC)

    def _write_job(
        *,
        job_id: str,
        created_at: datetime,
        deployment: str,
        action: str = "deploy_inference_container",
        status: str = "succeeded",
        phase: str = "complete",
        requires_inspection: bool = False,
        catalog_id: str | None = "rapidocr",
        installation_id: str | None = None,
        result: dict | None = None,
    ) -> None:
        ts_iso = created_at.isoformat()
        payload: dict = {"name": "demo"}
        if catalog_id:
            payload["catalog_id"] = catalog_id
        if installation_id:
            payload["installation_id"] = installation_id
        doc = {
            "id": job_id,
            "action": action,
            "status": status,
            "phase": phase,
            "created_at": ts_iso,
            "updated_at": ts_iso,
            "deployment": deployment,
            "runner_id": "runner-a" if deployment == "node-a" else "runner-b",
            "submitted": True,
            "endpoint_host": "10.0.0.1",
            "requested_by_id": str(uuid4()),
            "requested_by_role": "super_admin",
            "payload": payload,
            "request_summary": dict(payload),
            "events": [{"at": ts_iso, "phase": phase, "message": "ok", "kind": "info"}],
            "logs": [
                {
                    "seq": 1,
                    "at": ts_iso,
                    "phase": phase,
                    "stream": "stdout",
                    "line": "log",
                }
            ],
            "error": None,
            "result": result,
            "requires_inspection": requires_inspection,
        }
        store.write(f"{job_id}.json", doc)

    same_ts = base_ts + timedelta(seconds=10)
    for idx in range(32):
        ts = same_ts if idx in {5, 6, 7} else base_ts + timedelta(seconds=idx)
        _write_job(
            job_id=str(uuid4()),
            created_at=ts,
            deployment="node-a" if idx % 2 == 0 else "node-b",
            catalog_id="rapidocr" if idx < 20 else "libreyolo",
        )
    inst_job_id = str(uuid4())
    _write_job(
        job_id=inst_job_id,
        created_at=base_ts + timedelta(seconds=33),
        deployment="node-a",
        action="start_inference_container",
        catalog_id=None,
        installation_id=db_inst_id,
    )
    conflict_job_id = str(uuid4())
    _write_job(
        job_id=conflict_job_id,
        created_at=base_ts + timedelta(seconds=34),
        deployment="node-a",
        catalog_id="rapidocr",
        installation_id=conflict_inst_id,
    )
    _write_job(
        job_id=str(uuid4()),
        created_at=base_ts + timedelta(seconds=35),
        deployment="node-a",
        status="queued",
        phase="queued",
    )
    _write_job(
        job_id=str(uuid4()),
        created_at=base_ts + timedelta(seconds=36),
        deployment="node-b",
        status="running",
        phase="pulling",
    )
    manual_id = str(uuid4())
    _write_job(
        job_id=manual_id,
        created_at=base_ts + timedelta(seconds=37),
        deployment="node-a",
        status="interrupted",
        phase="activating",
        requires_inspection=True,
    )
    _write_job(
        job_id=ssh_pending_job_id,
        created_at=base_ts + timedelta(seconds=38),
        deployment="node-a",
        action="deploy_inference_ssh",
        status="interrupted",
        phase="activating",
        requires_inspection=True,
    )
    cutover_id = str(uuid4())
    _write_job(
        job_id=cutover_id,
        created_at=base_ts + timedelta(seconds=39),
        deployment="node-a",
        action="update_inference_plugin",
        status="interrupted",
        phase="activating",
        requires_inspection=True,
        result={"outcome": "switching_routing"},
    )
    recovery_id = str(uuid4())
    _write_job(
        job_id=recovery_id,
        created_at=base_ts + timedelta(seconds=40),
        deployment="node-a",
        action="recover_inference_container",
        status="interrupted",
        phase="recovering",
        requires_inspection=True,
    )

    st = store.status()
    assert st["queued_jobs_count"] == 1
    assert st["running_jobs_count"] == 1
    assert st["in_progress_jobs_count"] == 2
    assert st["requires_inspection_jobs_count"] == 4

    with pytest.raises(HTTPException) as exc_info:
        store.query_jobs(cursor="bad-cursor")
    assert exc_info.value.status_code == 422

    inst_map = {db_inst_id: "yoao.libreyolo", conflict_inst_id: "libreyolo"}

    seen: list[str] = []
    cur: str | None = None
    for page_idx in range(10):
        page = store.query_jobs(
            limit=12,
            cursor=cur,
            include_total=(page_idx == 0),
            installation_plugin_ids=inst_map,
        )
        if page_idx == 0:
            assert page["total"] == 40
            _write_job(
                job_id=str(uuid4()),
                created_at=base_ts + timedelta(seconds=99),
                deployment="node-a",
            )
        seen.extend(item["id"] for item in page["items"])
        if not page["has_more"]:
            break
        cur = page["next_cursor"]
    assert len(seen) == 40
    assert len(set(seen)) == 40

    libreyolo_page = store.query_jobs(
        catalog_id="libreyolo", installation_plugin_ids=inst_map, limit=50
    )
    libreyolo_ids = {item["id"] for item in libreyolo_page["items"]}
    assert inst_job_id in libreyolo_ids
    assert conflict_job_id not in libreyolo_ids

    insp_page = store.query_jobs(requires_inspection=True, limit=20)
    insp_by_id = {item["id"]: item for item in insp_page["items"]}
    assert insp_by_id[manual_id]["inspection_kind"] == "manual_acknowledge"
    assert insp_by_id[manual_id]["can_acknowledge"] is True
    assert insp_by_id[ssh_pending_job_id]["inspection_kind"] == "ssh_launch_pending"
    assert insp_by_id[ssh_pending_job_id]["installation_id"] == ssh_inst_id
    assert insp_by_id[ssh_pending_job_id]["can_acknowledge"] is False
    assert insp_by_id[cutover_id]["inspection_kind"] == "cutover_pending"
    assert insp_by_id[cutover_id]["can_acknowledge"] is False
    assert insp_by_id[recovery_id]["inspection_kind"] == "recovery_governance"
    assert insp_by_id[recovery_id]["can_acknowledge"] is False

    with pytest.raises(ValueError):
        PluginDeployNodePairIn(deployment="n1", mode="rotate")
    with pytest.raises(ValueError):
        PluginDeployNodePairIn(
            deployment="n1", mode="create_only", expected_node_id=uuid4()
        )
    valid_create = PluginDeployNodePairIn(deployment="n1", mode="create_only")
    assert valid_create.mode == "create_only"
    valid_rotate = PluginDeployNodePairIn(
        deployment="n1", mode="rotate", expected_node_id=uuid4()
    )
    assert valid_rotate.mode == "rotate"


def test_deployment_history_keeps_conflicting_provenance_out_of_plugin_cleanup(
    tmp_path,
):
    store = PluginDeployJobStore(tmp_path / "history")
    installation_id = str(uuid4())
    now = "2026-12-29T10:00:00+00:00"

    def add(action, payload, *, result=None, summary=None):
        job_id = str(uuid4())
        store.write(
            f"{job_id}.json",
            {
                "id": job_id,
                "action": action,
                "status": "succeeded",
                "phase": "complete",
                "created_at": now,
                "updated_at": now,
                "deployment": "host-a",
                "runner_id": "runner-1",
                "submitted": True,
                "payload": payload,
                "request_summary": summary,
                "events": [],
                "result": result,
            },
        )
        return job_id

    inference = add("build_plugin_image", {"catalog_id": "libreyolo"})
    trainer = add("build_plugin_image", {"catalog_id": "libreyolo-trainer"})
    legacy = add("build_plugin_image", {"catalog_id": "yolo"})
    alias = add(
        "deploy_inference_uv",
        {"manual_catalog_id": "yoao-yolo-plugin"},
        result={"plugin_id": "yoao.ultralytics-yolo"},
    )
    conflict = add(
        "deploy_inference_container",
        {"catalog_id": "libreyolo"},
        result={
            "plugin_id": "yoao.trainer.libreyolo",
            "installation_id": installation_id,
        },
    )
    inconsistent = add(
        "build_plugin_image",
        {"catalog_id": "rapidocr"},
        summary={"catalog_id": "libreyolo"},
    )
    other_installation = str(uuid4())
    mixed_installations = add(
        "update_inference_plugin",
        {"installation_id": installation_id},
        result={"candidate_installation_id": other_installation},
    )

    def matching(catalog_id):
        page = store.query_jobs(
            catalog_id=catalog_id,
            installation_plugin_ids={
                installation_id: "yoao.libreyolo",
                other_installation: "rapidocr",
            },
        )
        return {row["id"] for row in page["items"]}

    assert matching("yoao.libreyolo") == {inference}
    assert matching("yoao.trainer.libreyolo") == {trainer}
    assert matching("libreyolo-trainer") == {trainer}
    assert matching("ultralytics-yolo") == {legacy, alias}
    assert matching("rapidocr") == set()
    assert {conflict, inconsistent, mixed_installations} <= matching(None)


@pytest.mark.asyncio
async def test_job_queries_redact_historical_credentials_and_preserve_retry(
    httpx_client, super_admin, db_session, tmp_path, monkeypatch
):
    from app.config import settings
    from tests.test_plugin_availability_and_removal import _seed_active_direct_plugin

    installation, _ = await _seed_active_direct_plugin(
        db_session,
        name="Job history",
        url="http://127.0.0.1:19983",
        supported_inputs=["full_image"],
    )
    inst = installation.installation
    queue_dir = tmp_path / "deploy-queue"
    monkeypatch.setattr(settings, "plugin_deploy_operations_dir", str(queue_dir))
    store = PluginDeployJobStore(queue_dir)
    _write_heartbeat(store, owned_installations=[str(inst.installation_id)])
    store.record_node_heartbeat(
        {
            **store.heartbeat(),
            "build_enabled": True,
            "allowed_git_hosts": ["github.com"],
        }
    )
    requester = {
        "requested_by_id": str(super_admin[0].id),
        "requested_by_role": "super_admin",
        "expected_deployment": "host-a",
        "expected_runner_id": "runner-1",
    }
    managed = store.reserve(
        action="logs_inference_container",
        payload={"installation_id": str(inst.installation_id), "tail": 10},
        **requester,
    )
    managed = store.publish(managed["id"])
    store.event(managed, "complete", "done", status="succeeded")
    git_url = "https://github.com/example/plugin.git"
    build = store.reserve(
        action="build_plugin_image",
        payload={
            "source_mode": "git_url",
            "git_url": git_url,
            "git_ref": "main",
            "target_registry": "ghcr.io",
            "image_repo": "example/plugin",
            "image_tag": "v1",
            "push": False,
        },
        **requester,
    )
    assert build["request_summary"]["git_url"] == git_url
    build = store.publish(build["id"])
    build["request_summary"].update(
        git_url="https://token:secret-value@github.com/example/plugin.git",
        ssh_password="secret-value",
    )
    store.write(f"{build['id']}.json", build)
    legacy_id = str(uuid4())
    store.write(
        f"{legacy_id}.json",
        {
            **build,
            "id": legacy_id,
            "request_summary": None,
            "payload": {**build["payload"], "git_url": git_url + "?auth=secret-value"},
        },
    )

    source_id = str(uuid4())
    store.write(
        f"{source_id}.json",
        {
            **build,
            "id": source_id,
            "action": "deploy_inference_uv",
            "request_summary": {
                "git_source": {
                    "repo": git_url + "?token=secret-value",
                    "ref": "release",
                    "password": "secret-value",
                },
            },
        },
    )
    headers = {"Authorization": f"Bearer {super_admin[1]}"}
    base = "/api/v1/admin/plugin-deployments"
    filtered = await httpx_client.get(
        f"{base}/jobs", headers=headers, params={"catalog_id": inst.manifest.plugin_id}
    )
    assert filtered.status_code == 200, filtered.text
    assert filtered.json()["total"] == 1
    item = filtered.json()["items"][0]
    assert item["id"] == managed["id"]
    assert item["plugin_id"] == inst.manifest.plugin_id
    assert item["installation_id"] == str(inst.installation_id)

    for path in ("jobs", "status", f"jobs/{build['id']}", f"jobs/{legacy_id}"):
        response = await httpx_client.get(f"{base}/{path}", headers=headers)
        assert response.status_code == 200, response.text
        assert "secret-value" not in response.text
        if path.startswith("jobs/"):
            assert response.json()["request_summary"]["git_ref"] == "main"
    source = await httpx_client.get(f"{base}/jobs/{source_id}", headers=headers)
    assert source.json()["request_summary"]["git_source"] == {"ref": "release"}


@pytest.mark.asyncio
async def test_submit_rechecks_cached_http_identity_but_allows_local_runner(
    httpx_client, super_admin, db_session, tmp_path, monkeypatch
):
    from app.config import settings
    from app.services.inference_topology_data import InferenceTopologyData

    directory = tmp_path / "ops"
    monkeypatch.setattr(settings, "plugin_deploy_operations_dir", str(directory))
    store = PluginDeployJobStore(directory)
    _write_heartbeat(store)
    heartbeat = {**store.heartbeat(), "transport": "http"}
    topology = InferenceTopologyData(db_session)
    node_id = uuid4()

    async def register():
        await topology.register_plugin_deploy_node(
            node_id=node_id,
            deployment="host-a",
            token_sha256=hashlib.sha256(uuid4().bytes).hexdigest(),
        )

    async def submit():
        return await httpx_client.post(
            "/api/v1/admin/plugin-deployments/jobs",
            headers={"Authorization": f"Bearer {super_admin[1]}"},
            json={
                "action": "deploy_inference_container",
                "expected_deployment": "host-a",
                "expected_runner_id": "runner-1",
                "deploy_inference": {
                    "name": "test",
                    "image": f"ghcr.io/example/plugin@sha256:{'a' * 64}",
                    "host_port": 18100,
                    "cpus": 2,
                },
            },
        )

    await register()
    for wrong_id in (None, str(uuid4())):
        store.record_node_heartbeat({**heartbeat, "node_id": wrong_id})
        assert (await submit()).status_code == 409

    store.record_node_heartbeat({**heartbeat, "node_id": str(node_id)})
    await register()
    assert (await submit()).status_code == 409
    store.record_node_heartbeat({**heartbeat, "node_id": str(node_id)})
    active = await submit()
    assert active.status_code == 202, active.text
    job = store.claim_next_job(deployment="host-a", runner_id="runner-1")
    store.event(job, "complete", "done", status="succeeded")

    await topology.revoke_plugin_deploy_node(node_id)
    rejected = await submit()
    assert rejected.status_code == 409
    assert rejected.json()["detail"]["error_code"] == "plugin_deployer_target_changed"
    assert [job["id"] for job in store.jobs()] == [active.json()["id"]]
    store.record_node_heartbeat({**heartbeat, "transport": "local"})
    local = await submit()
    assert local.status_code == 202, local.text


@pytest.mark.asyncio
async def test_list_plugin_deploy_jobs_pagination_filtering_and_global_counts(
    httpx_client,
    super_admin,
    project_admin,
    monkeypatch,
    tmp_path,
):
    from datetime import UTC, datetime, timedelta
    from app.config import settings
    from app.services.plugin_deploy_operations import PluginDeployJobStore

    ops_dir = tmp_path / "ops-jobs-query"
    monkeypatch.setattr(settings, "plugin_deploy_operations_dir", str(ops_dir))
    store = PluginDeployJobStore(ops_dir)
    ssh_pending_job_id = str(uuid4())
    ssh_inst_id = str(uuid4())
    store.record_node_heartbeat(
        {
            "deployment": "node-a",
            "runner_id": "runner-a",
            "endpoint_host": "10.0.0.1",
            "docker_available": True,
            "docker_network": "yoao-plugins",
            "allowed_image_hosts": ["ghcr.io"],
            "allowed_ports": [18100, 18101],
            "occupied_ports": [],
            "available_gpus": [],
            "owned_installations": [],
            "ssh_targets": [
                {
                    "installation_id": ssh_inst_id,
                    "pending_start_job_id": ssh_pending_job_id,
                    "ssh_host": "10.0.0.99",
                    "ssh_port": 22,
                    "ssh_username": "yoao",
                    "expected_host_key_fingerprint": "SHA256:" + "A" * 43,
                    "runtime_mode": "container",
                    "host_port": 18100,
                }
            ],
            "catalog_images": [],
            "execution_modes": ["container"],
        }
    )

    base_ts = datetime(2026, 12, 29, 10, 0, 0, tzinfo=UTC)

    def _write_job(
        *,
        job_id: str,
        created_at: datetime,
        deployment: str,
        action: str = "deploy_inference_container",
        status: str = "succeeded",
        phase: str = "complete",
        requires_inspection: bool = False,
        catalog_id: str | None = "rapidocr",
        result: dict | None = None,
    ) -> None:
        ts_iso = created_at.isoformat()
        doc = {
            "id": job_id,
            "action": action,
            "status": status,
            "phase": phase,
            "created_at": ts_iso,
            "updated_at": ts_iso,
            "deployment": deployment,
            "runner_id": "runner-a" if deployment == "node-a" else "runner-b",
            "submitted": True,
            "endpoint_host": "10.0.0.1" if deployment == "node-a" else "10.0.0.2",
            "requested_by_id": str(uuid4()),
            "requested_by_role": "super_admin",
            "payload": {"catalog_id": catalog_id, "name": "demo"}
            if catalog_id
            else {"name": "demo"},
            "request_summary": {"catalog_id": catalog_id, "name": "demo"}
            if catalog_id
            else {"name": "demo"},
            "events": [{"at": ts_iso, "phase": phase, "message": "ok", "kind": "info"}],
            "logs": [
                {
                    "seq": 1,
                    "at": ts_iso,
                    "phase": phase,
                    "stream": "stdout",
                    "line": "secret-not-in-list",
                }
            ],
            "error": "boom" if status in {"failed", "interrupted"} else None,
            "result": result,
            "requires_inspection": requires_inspection,
        }
        store.write(f"{job_id}.json", doc)

    same_ts = base_ts + timedelta(seconds=10)
    for idx in range(32):
        ts = same_ts if idx in {5, 6, 7} else base_ts + timedelta(seconds=idx)
        _write_job(
            job_id=str(uuid4()),
            created_at=ts,
            deployment="node-a" if idx % 2 == 0 else "node-b",
            catalog_id="rapidocr" if idx < 20 else "libreyolo",
            status="succeeded",
        )

    _write_job(
        job_id=str(uuid4()),
        created_at=base_ts + timedelta(seconds=40),
        deployment="node-a",
        status="queued",
        phase="queued",
        catalog_id="rapidocr",
    )
    _write_job(
        job_id=str(uuid4()),
        created_at=base_ts + timedelta(seconds=41),
        deployment="node-b",
        status="running",
        phase="pulling",
        catalog_id="libreyolo",
    )

    manual_job_id = str(uuid4())
    _write_job(
        job_id=manual_job_id,
        created_at=base_ts + timedelta(seconds=42),
        deployment="node-a",
        action="deploy_inference_container",
        status="interrupted",
        phase="activating",
        requires_inspection=True,
        catalog_id="rapidocr",
    )
    _write_job(
        job_id=ssh_pending_job_id,
        created_at=base_ts + timedelta(seconds=43),
        deployment="node-a",
        action="deploy_inference_ssh",
        status="interrupted",
        phase="activating",
        requires_inspection=True,
        catalog_id="rapidocr",
    )
    cutover_job_id = str(uuid4())
    _write_job(
        job_id=cutover_job_id,
        created_at=base_ts + timedelta(seconds=44),
        deployment="node-a",
        action="update_inference_plugin",
        status="interrupted",
        phase="activating",
        requires_inspection=True,
        catalog_id="rapidocr",
        result={"outcome": "cutover_uncertain"},
    )
    recovery_job_id = str(uuid4())
    _write_job(
        job_id=recovery_job_id,
        created_at=base_ts + timedelta(seconds=45),
        deployment="node-a",
        action="recover_inference_container",
        status="interrupted",
        phase="recovering",
        requires_inspection=True,
        catalog_id="rapidocr",
    )

    _, admin_token = super_admin
    admin_headers = {"Authorization": f"Bearer {admin_token}"}
    _, pa_token = project_admin
    pa_headers = {"Authorization": f"Bearer {pa_token}"}

    denied = await httpx_client.get(
        "/api/v1/admin/plugin-deployments/jobs",
        headers=pa_headers,
    )
    assert denied.status_code == 403

    status_resp = await httpx_client.get(
        "/api/v1/admin/plugin-deployments/status",
        headers=admin_headers,
    )
    assert status_resp.status_code == 200, status_resp.text
    status_body = status_resp.json()
    assert status_body["queued_jobs_count"] == 1
    assert status_body["running_jobs_count"] == 1
    assert status_body["in_progress_jobs_count"] == 2
    assert status_body["requires_inspection_jobs_count"] == 4

    bad_cursor = await httpx_client.get(
        "/api/v1/admin/plugin-deployments/jobs",
        headers=admin_headers,
        params={"cursor": "not-valid-base64"},
    )
    assert bad_cursor.status_code == 422

    seen_ids: list[str] = []
    cursor: str | None = None
    page_num = 0
    while True:
        params: dict[str, object] = {"limit": 10}
        if cursor is not None:
            params["cursor"] = cursor
        resp = await httpx_client.get(
            "/api/v1/admin/plugin-deployments/jobs",
            headers=admin_headers,
            params=params,
        )
        assert resp.status_code == 200, resp.text
        page = resp.json()
        if page_num == 0:
            assert page["total"] == 38
            _write_job(
                job_id=str(uuid4()),
                created_at=base_ts + timedelta(seconds=99),
                deployment="node-a",
                status="succeeded",
                catalog_id="rapidocr",
            )
        else:
            assert page["total"] is None
        for item in page["items"]:
            assert "logs" not in item
            assert "payload" not in item
            seen_ids.append(item["id"])
        page_num += 1
        if not page["has_more"]:
            assert page["next_cursor"] is None
            break
        cursor = page["next_cursor"]
        assert cursor is not None

    assert len(seen_ids) == 38
    assert len(set(seen_ids)) == 38

    insp_resp = await httpx_client.get(
        "/api/v1/admin/plugin-deployments/jobs",
        headers=admin_headers,
        params={"requires_inspection": "true"},
    )
    assert insp_resp.status_code == 200
    insp_by_id = {item["id"]: item for item in insp_resp.json()["items"]}
    assert insp_resp.json()["total"] == 4
    assert insp_by_id[manual_job_id]["inspection_kind"] == "manual_acknowledge"
    assert insp_by_id[manual_job_id]["can_acknowledge"] is True
    assert insp_by_id[manual_job_id]["can_delete"] is False
    assert insp_by_id[ssh_pending_job_id]["inspection_kind"] == "ssh_launch_pending"
    assert insp_by_id[ssh_pending_job_id]["can_acknowledge"] is False
    assert insp_by_id[cutover_job_id]["inspection_kind"] == "cutover_pending"
    assert insp_by_id[cutover_job_id]["can_acknowledge"] is False
    assert insp_by_id[recovery_job_id]["inspection_kind"] == "recovery_governance"
    assert insp_by_id[recovery_job_id]["can_acknowledge"] is False

    libreyolo_resp = await httpx_client.get(
        "/api/v1/admin/plugin-deployments/jobs",
        headers=admin_headers,
        params={"catalog_id": "yoao.libreyolo"},
    )
    assert libreyolo_resp.status_code == 200
    assert libreyolo_resp.json()["total"] == 13
    assert all(
        item["catalog_id"] == "libreyolo" for item in libreyolo_resp.json()["items"]
    )
