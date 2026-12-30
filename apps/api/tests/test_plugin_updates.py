from __future__ import annotations

import base64
import hashlib
import importlib.util
import json
import os
import secrets
import sys
import uuid
from io import BytesIO
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import AsyncMock, MagicMock, patch

import pytest
from app.api.v1 import admin_plugin_deployments as deployments_api
from app.core.master_key import internal_capability_token
from app.db.enums import UserRole
from app.deps import get_current_user, get_db
from app.main import app
from app.services import plugin_update_service
from app.services.identity_contracts import IdentityActorFacts
from app.services.plugin_cutover import CutoverIdentity
from app.services.plugin_deploy_operations import DeployerConflict, PluginDeployJobStore
from app.services.plugin_image_resolver import resolve_oci_image_reference
from app.services.plugin_update_service import (
    PluginUpdateStateStore,
    evaluate_installation_update_status,
)
from fastapi.testclient import TestClient
from PIL import Image
from sqlalchemy import text
from yoao.plugin_artifact_cache import detect_local_target_machine
from yoao.contracts.inference.master_key import generate_master_key
from yoao.contracts.inference.os_primitives import ensure_private_dir
from yoao.contracts.inference.plugin import (
    PluginActivateRequest,
    PluginInstallation,
    PluginInstallationResponse,
    PluginLaunchReceipt,
    PluginManifest,
    PluginModelCapability,
    PluginPoolTopology,
    PluginProcessLaunchReceipt,
    PluginQuiesceResponse,
    PluginResourceBinding,
    PluginResourceRequirements,
    PreparePluginInstallation,
)
from yoao.contracts.inference.plugin_assets import (
    PluginAssetApprovalState,
    PluginAssetApprovalUpdate,
    PluginWeightPlan,
)

from tests.plugin_catalog_fixtures import (
    inference_manifest_bytes,
    inference_source_files,
)

REPO_ROOT = Path(__file__).resolve().parents[3]
RUNNER_PATH = REPO_ROOT / "scripts/ops/plugin-deployer-runner.py"
OPS_DIR = REPO_ROOT / "scripts/ops"


def _load_runner_module():
    if str(OPS_DIR) not in sys.path:
        sys.path.insert(0, str(OPS_DIR))
    spec = importlib.util.spec_from_file_location("plugin_deployer_runner", RUNNER_PATH)
    assert spec is not None and spec.loader is not None
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


def _pending_cutover_job(tmp_path, monkeypatch, old_id, cand_id, revision):
    directory = tmp_path / "cutover-queue"
    monkeypatch.setattr(
        deployments_api, "plugin_deploy_operations_directory", lambda: directory
    )
    store = PluginDeployJobStore(directory)
    node = {"deployment": "local", "runner_id": "cutover-runner"}
    store.record_node_heartbeat(
        {
            **node,
            "docker_network": "yoao-plugins",
            "allowed_image_hosts": ["ghcr.io"],
            "allowed_ports": [18401, 18402],
            "occupied_ports": [18401, 18402],
            "available_gpus": [],
            "owned_installations": [str(old_id), str(cand_id)],
        }
    )
    job = store.reserve(
        action="update_inference_plugin",
        payload={
            "installation_id": str(old_id),
            "expected_revision": 3,
            "candidate_image": f"ghcr.io/yoao-labs/rapidocr@sha256:{'b' * 64}",
        },
        requested_by_id=str(uuid.uuid4()),
        requested_by_role="super_admin",
        expected_deployment=node["deployment"],
        expected_runner_id=node["runner_id"],
    )
    store.publish(job["id"])
    store.claim_next_job(**node)
    identity = CutoverIdentity(
        job_id=job["id"],
        previous_installation_id=old_id,
        candidate_installation_id=cand_id,
    )
    store.append_progress(
        **node,
        job_id=job["id"],
        phase="activating",
        result={
            **identity.model_dump(mode="json"),
            "outcome": "switching_routing",
            "candidate_expected_revision": revision,
        },
    )
    return identity


def _container_manifest_dict(
    *,
    plugin_id: str = "yoao.infer.rapidocr",
    version: str = "1.0.0",
    artifact: str,
    device: str = "cpu",
    memory_mb: int = 512,
    gpu_memory_mb: int = 0,
    capabilities: list[str] | None = None,
) -> dict:
    return {
        "plugin_id": plugin_id,
        "version": version,
        "display_name": "RapidOCR",
        "publisher": "YOAO Labs",
        "license": "Apache-2.0",
        "execution_mode": "container",
        "entrypoint": ["python", "-m", "server", "--port", "8000"],
        "artifact": artifact,
        "asset_manifest_sha256": "0" * 64,
        "capabilities": capabilities or ["inference"],
        "pools": {"default": {"cap": 1}},
        "resource": {
            "device": device,
            "memory_mb": memory_mb,
            "gpu_memory_mb": gpu_memory_mb,
        },
        "models": [
            {
                "id": "rapidocr-v4",
                "task": "ocr",
                "is_interactive": False,
                "supported_prompts": ["none"],
                "supported_inputs": ["full_image"],
                "supported_geometric_outputs": ["bbox"],
            }
        ],
    }


def _to_oci_manifest_label(manifest: dict) -> str:
    res = manifest["resource"]
    return json.dumps(
        {
            "manifest_schema": "yoao-extension-manifest/v1",
            "extension_point": "inference",
            "plugin_id": manifest["plugin_id"],
            "version": manifest["version"],
            "display_name": manifest.get("display_name"),
            "publisher": manifest["publisher"],
            "license": manifest["license"],
            "protocol_version": "yoao-inference/v2",
            "entrypoint": manifest["entrypoint"],
            "capabilities": manifest["capabilities"],
            "resource": {"memory_mb": res["memory_mb"]},
            "extension": {
                "execution_mode": manifest["execution_mode"],
                "compute": {
                    "device": res["device"],
                    "gpu_memory_mb": res.get("gpu_memory_mb", 0),
                },
                "pools": manifest["pools"],
                "models": manifest["models"],
                "asset_manifest_sha256": manifest["asset_manifest_sha256"],
            },
        }
    )


def _sample_installation(
    *,
    inst_id: uuid.UUID | None = None,
    execution_mode: str = "container",
    version: str = "1.0.0",
    digest_char: str = "a",
    device: str = "cpu",
    capabilities: list[str] | None = None,
    weight_plan: PluginWeightPlan | None = None,
) -> PluginInstallationResponse:
    iid = inst_id or uuid.uuid4()
    artifact = (
        f"ghcr.io/yoao-labs/rapidocr-cpu@sha256:{digest_char * 64}"
        if execution_mode == "container"
        else None
    )
    gpu_uuid = "GPU-11111111-2222-3333-4444-555555555555" if device == "cuda" else None
    gpu_res_id = "local/gpu-0" if device == "cuda" else None
    manifest = PluginManifest(
        plugin_id="rapidocr",
        version=version,
        display_name="RapidOCR",
        publisher="YOAO Labs",
        license="Apache-2.0",
        execution_mode=execution_mode,
        entrypoint=["python", "server.py", "--port", "8000"]
        if execution_mode in {"container", "uv_venv"}
        else None,
        artifact=artifact,
        lockfile_sha256=(digest_char * 64) if execution_mode == "uv_venv" else None,
        weight_plan=weight_plan,
        asset_manifest_sha256=(
            weight_plan.descriptor("rapidocr", version).asset_manifest_sha256
            if weight_plan
            else "0" * 64
            if execution_mode == "container"
            else None
        ),
        capabilities=capabilities or ["inference"],
        pools={"default": PluginPoolTopology(cap=1)},
        resource=PluginResourceRequirements(
            device=device,
            memory_mb=512,
            gpu_memory_mb=2048 if device == "cuda" else 0,
        ),
        models=[
            PluginModelCapability(
                id="rapidocr-v4",
                task="ocr",
                is_interactive=False,
                supported_prompts=["none"],
                supported_inputs=["full_image"],
                supported_geometric_outputs=["bbox"],
            )
        ],
    )
    inst = PluginInstallation(
        installation_id=iid,
        status="active",
        revision=2,
        execution_mode=execution_mode,
        source_tier="official",
        manifest=manifest,
        resource=PluginResourceBinding(
            gpu_resource_id=gpu_res_id,
            physical_gpu_uuid=gpu_uuid,
            logical_device="cuda:0" if device == "cuda" else "cpu",
        ),
    )
    return PluginInstallationResponse(registry_id=iid, installation=inst)


class _InMemoryPluginsApi:
    """In-memory Registry state machine enforcing disable -> quiesce -> retire ordering."""

    def __init__(self) -> None:
        self.rows: dict[str, PluginInstallationResponse] = {}
        self.launches: dict[str, dict] = {}
        self.proofs: dict[str, int] = {}
        self.calls: list[tuple[str, str]] = []

    def seed_active(
        self,
        resp: PluginInstallationResponse,
        *,
        container_id: str | None = None,
        image_id: str | None = None,
    ) -> None:
        iid = str(resp.installation.installation_id)
        self.rows[iid] = resp
        if resp.installation.execution_mode == "container":
            self.launches[iid] = {
                "installation_id": iid,
                "registry_id": str(resp.registry_id),
                "artifact": resp.installation.manifest.artifact,
                "image_id": image_id or f"sha256:{'1' * 64}",
                "container_id": container_id or ("a" * 64),
                "resource": resp.installation.resource.model_dump(mode="json"),
            }

    def prepare(self, req: PreparePluginInstallation) -> PluginInstallationResponse:
        iid = str(req.installation_id)
        self.calls.append(("prepare", iid))
        inst = PluginInstallation(
            installation_id=req.installation_id,
            status="prepared",
            revision=1,
            execution_mode=req.manifest.execution_mode,
            source_tier="official",
            manifest=req.manifest,
            resource=req.resource,
        )
        resp = PluginInstallationResponse(
            registry_id=req.installation_id, installation=inst
        )
        self.rows[iid] = resp
        return resp

    def get(self, installation_id: str | uuid.UUID) -> PluginInstallationResponse:
        return self.rows[str(installation_id)]

    def activate(
        self, installation_id: str | uuid.UUID, req: PluginActivateRequest
    ) -> PluginInstallationResponse:
        iid = str(installation_id)
        self.calls.append(("activate", iid))
        cur = self.rows[iid]
        assert cur.installation.revision == req.expected_revision
        assert cur.installation.status in {"prepared", "disabled"}
        if req.receipt is not None:
            self.launches[iid] = req.receipt.model_dump(mode="json")
        elif req.process_receipt is not None:
            self.launches[iid] = req.process_receipt.model_dump(mode="json")
        updated = cur.model_copy(
            update={
                "installation": cur.installation.model_copy(
                    update={
                        "status": "active",
                        "revision": cur.installation.revision + 1,
                    }
                )
            }
        )
        self.rows[iid] = updated
        return updated

    def disable(
        self, installation_id: str | uuid.UUID, expected_revision: int
    ) -> PluginInstallationResponse:
        iid = str(installation_id)
        self.calls.append(("disable", iid))
        cur = self.rows[iid]
        if (
            cur.installation.revision != expected_revision
            or cur.installation.status != "active"
        ):
            raise RuntimeError("409 conflict: disable requires active installation")
        updated = cur.model_copy(
            update={
                "installation": cur.installation.model_copy(
                    update={"status": "disabled", "revision": expected_revision + 1}
                )
            }
        )
        self.rows[iid] = updated
        return updated

    def quiesce(
        self, installation_id: str | uuid.UUID, expected_revision: int
    ) -> PluginQuiesceResponse:
        iid = str(installation_id)
        self.calls.append(("quiesce", iid))
        cur = self.rows[iid]
        if (
            cur.installation.revision != expected_revision
            or cur.installation.status
            not in {
                "prepared",
                "disabled",
            }
        ):
            raise RuntimeError(
                "409 conflict: quiesce requires disabled/prepared status"
            )
        new_rev = expected_revision + 1
        updated = cur.model_copy(
            update={
                "installation": cur.installation.model_copy(
                    update={"status": "disabled", "revision": new_rev}
                )
            }
        )
        self.rows[iid] = updated
        self.proofs[iid] = new_rev
        is_uv = cur.installation.execution_mode == "uv_venv"
        launch_raw = self.launches.get(iid)
        return PluginQuiesceResponse(
            registry_id=updated.registry_id,
            installation=updated.installation,
            safe_to_stop=True,
            launch=(
                PluginLaunchReceipt.model_validate(launch_raw)
                if (launch_raw and not is_uv)
                else None
            ),
            process_launch=(
                PluginProcessLaunchReceipt.model_validate(launch_raw)
                if (launch_raw and is_uv)
                else None
            ),
        )

    def retire(
        self, installation_id: str | uuid.UUID, expected_revision: int
    ) -> PluginInstallationResponse:
        iid = str(installation_id)
        self.calls.append(("retire", iid))
        cur = self.rows[iid]
        if (
            cur.installation.revision != expected_revision
            or cur.installation.status != "disabled"
            or self.proofs.get(iid) != expected_revision
        ):
            raise RuntimeError(
                "409 conflict: retire requires matching quiescence proof"
            )
        updated = cur.model_copy(
            update={
                "installation": cur.installation.model_copy(
                    update={"status": "retired", "revision": expected_revision + 1}
                )
            }
        )
        self.rows[iid] = updated
        return updated

    def cancel_prepared(
        self, installation_id: str | uuid.UUID, expected_revision: int
    ) -> PluginInstallationResponse:
        iid = str(installation_id)
        self.calls.append(("cancel_prepared", iid))
        cur = self.rows[iid]
        assert cur.installation.status == "prepared"
        assert cur.installation.revision == expected_revision
        updated = cur.model_copy(
            update={
                "installation": cur.installation.model_copy(
                    update={"status": "retired", "revision": expected_revision + 1}
                )
            }
        )
        self.rows[iid] = updated
        return updated


def test_dead_coordinator_deleted_and_policy_semantics() -> None:
    assert not hasattr(plugin_update_service, "PluginUpdateCoordinator")
    assert not hasattr(plugin_update_service, "plugin_update_coordinator")

    artifact_a = f"ghcr.io/yoao-labs/rapidocr-cpu@sha256:{'a' * 64}"
    artifact_b = f"ghcr.io/yoao-labs/rapidocr-cpu@sha256:{'b' * 64}"

    meta_only = evaluate_installation_update_status(
        installation_id="inst-1",
        plugin_id="rapidocr",
        execution_mode="container",
        policy="notify_only",
        installed_version="1.0.0",
        installed_artifact=artifact_a,
        running_version="0.9.9-hotfix",
        running_artifact=artifact_a,
        upstream_version="1.0.0",
        upstream_artifact=artifact_a,
        installed_content_hash="hash-old-readme",
        upstream_content_hash="hash-new-readme",
    )
    assert meta_only.update_available is False
    assert meta_only.change_classification == "metadata_only"
    assert meta_only.installed_version == "1.0.0"
    assert meta_only.running_version == "0.9.9-hotfix"

    tag_drift = evaluate_installation_update_status(
        installation_id="inst-1",
        plugin_id="rapidocr",
        execution_mode="container",
        policy="auto_compatible_idle",
        installed_version="1.0.0",
        installed_artifact=artifact_a,
        upstream_version="1.0.0",
        upstream_artifact=artifact_b,
        tracked_image_ref="ghcr.io/yoao-labs/rapidocr-cpu:v1",
    )
    assert tag_drift.update_available is True
    assert tag_drift.change_classification == "tag_digest_drift"
    assert tag_drift.can_auto_execute is True

    custom_image = evaluate_installation_update_status(
        installation_id="custom",
        plugin_id="rapidocr",
        execution_mode="container",
        policy="auto_compatible_idle",
        installed_version="1.0.0",
        installed_artifact=artifact_a,
        upstream_version="1.0.0",
        upstream_artifact=artifact_b,
        installed_source_tier="third_party",
        upstream_source_tier="third_party",
    )
    assert custom_image.can_auto_execute
    assert not custom_image.requires_reconfirmation

    follow_dev = evaluate_installation_update_status(
        installation_id="inst-1",
        plugin_id="rapidocr",
        execution_mode="container",
        policy="follow_dev",
        installed_version="1.0.0",
        installed_artifact=artifact_a,
        upstream_version="1.1.0-dev",
        upstream_artifact=artifact_b,
    )
    assert follow_dev.update_available is True
    assert follow_dev.can_auto_execute is False
    assert any("follow_dev" in reason for reason in follow_dev.blocked_reasons)

    pinned = evaluate_installation_update_status(
        installation_id="inst-1",
        plugin_id="rapidocr",
        execution_mode="container",
        policy="pinned",
        installed_version="1.0.0",
        installed_artifact=artifact_a,
        upstream_version="1.2.0",
        upstream_artifact=artifact_b,
    )
    assert pinned.update_available is False
    assert pinned.can_auto_execute is False

    offline_ev = evaluate_installation_update_status(
        installation_id="inst-1",
        plugin_id="rapidocr",
        execution_mode="container",
        policy="auto_compatible_idle",
        installed_version="1.0.0",
        installed_artifact=artifact_a,
        upstream_version="1.1.0",
        upstream_artifact=artifact_b,
        offline=True,
        last_successful_check_at="2026-12-18T08:00:00+00:00",
        last_check_error="upstream timeout",
    )
    assert offline_ev.offline is True
    assert offline_ev.last_successful_check_at == "2026-12-18T08:00:00+00:00"
    assert offline_ev.can_auto_execute is False

    for kwargs in (
        {
            "installed_permissions": ["inference"],
            "upstream_permissions": ["inference", "ocr"],
        },
        {"installed_version": "1.2.0", "upstream_version": "2.0.0"},
        {"security_profile": "strict"},
        {"execution_mode": "direct", "installed_artifact": None},
        {"recommended_strategy": "drain_and_replace"},
    ):
        ev = evaluate_installation_update_status(
            installation_id="inst-gate",
            plugin_id="rapidocr",
            execution_mode=kwargs.get("execution_mode", "container"),
            policy="auto_compatible_idle",
            installed_version=kwargs.get("installed_version", "1.0.0"),
            installed_artifact=kwargs.get("installed_artifact", artifact_a),
            upstream_version=kwargs.get("upstream_version", "1.1.0"),
            upstream_artifact=artifact_b,
            installed_permissions=kwargs.get("installed_permissions", ("inference",)),
            upstream_permissions=kwargs.get("upstream_permissions", ("inference",)),
            security_profile=kwargs.get("security_profile", "default"),
            is_ssh_managed=kwargs.get("is_ssh_managed", False),
            has_remote_ssh_auth=kwargs.get("has_remote_ssh_auth", False),
            recommended_strategy=kwargs.get("recommended_strategy", "blue_green"),
        )
        assert not hasattr(ev, "requires_reauth")
        assert ev.can_auto_execute is False
        assert ev.requires_approval is (kwargs.get("security_profile") == "strict")

    paired_ssh_ev = evaluate_installation_update_status(
        installation_id="inst-ssh-paired",
        plugin_id="rapidocr",
        execution_mode="container",
        policy="auto_compatible_idle",
        installed_version="1.0.0",
        installed_artifact=artifact_a,
        upstream_version="1.1.0",
        upstream_artifact=artifact_b,
        is_ssh_managed=True,
        recommended_strategy="blue_green",
    )
    assert paired_ssh_ev.can_auto_execute is True
    assert not hasattr(paired_ssh_ev, "requires_reauth")

    fake_jobs_store = SimpleNamespace(
        jobs=lambda: [
            {
                "id": "job-newer-terminal",
                "action": "update_inference_plugin",
                "status": "failed",
                "phase": "complete",
                "requires_inspection": False,
                "payload": {"installation_id": "inst-1"},
                "result": {"outcome": "rolled_back"},
            },
            {
                "id": "job-older-inspection",
                "action": "update_inference_plugin",
                "status": "interrupted",
                "phase": "activating",
                "requires_inspection": True,
                "payload": {"installation_id": "inst-1"},
                "result": None,
            },
        ]
    )
    found_active, found_terminal = plugin_update_service.find_installation_update_jobs(
        fake_jobs_store, "inst-1"
    )
    assert found_active is not None and found_active["id"] == "job-older-inspection"
    assert found_terminal is not None and found_terminal["id"] == "job-newer-terminal"


def test_beat_schedule_registers_idle_plugin_update_check() -> None:
    from app.workers.celery_app import celery_app

    schedule = celery_app.conf.beat_schedule
    assert "check-and-apply-idle-plugin-updates" in schedule
    entry = schedule["check-and-apply-idle-plugin-updates"]
    assert (
        entry["task"]
        == "app.workers.plugin_updates.check_and_apply_idle_plugin_updates"
    )


def _setup_local_container_runner(
    tmp_path: Path,
    *,
    plugins_api: _InMemoryPluginsApi,
    device: str = "cpu",
    allowed_ports: list[int] | None = None,
    in_flight_map: dict[str, int] | None = None,
    smoke_fn=None,
    cutover_calls: list[tuple[str, str, bool]] | None = None,
    pull_calls: list[str] | None = None,
    cached_digests: set[str] | None = None,
    container_configs_seen: list[object] | None = None,
):
    from yoao._plugin_docker import InspectedPluginImage
    from yoao.plugin_deployment import LocalPluginConfig, LocalPluginDeployment

    runner_mod = _load_runner_module()
    store = PluginDeployJobStore(tmp_path / "queue")
    state_root = tmp_path / "runner-state"
    state_root.mkdir(parents=True, exist_ok=True)
    os.chmod(state_root, 0o700)

    art_a = f"ghcr.io/yoao-labs/rapidocr@sha256:{'a' * 64}"
    art_b = f"ghcr.io/yoao-labs/rapidocr@sha256:{'b' * 64}"
    manifests = {
        art_a: _container_manifest_dict(
            version="1.0.0",
            artifact=art_a,
            device=device,
            gpu_memory_mb=2048 if device == "cuda" else 0,
        ),
        art_b: _container_manifest_dict(
            version="1.1.0",
            artifact=art_b,
            device=device,
            gpu_memory_mb=2048 if device == "cuda" else 0,
        ),
    }
    present_images = set(cached_digests if cached_digests is not None else {art_a})
    live_containers: dict[str, dict] = {}
    seq = {"n": 0}

    class FakeRuntime:
        def inspect_image(self, image: str):
            if image not in present_images:
                raise RuntimeError(f"image not cached: {image}")
            ch = "1" if image == art_a else "2"
            return SimpleNamespace(
                image_id=f"sha256:{ch * 64}",
                repo_digests=(image,),
                labels={
                    "io.yoao.plugin.manifest": _to_oci_manifest_label(manifests[image])
                },
            )

    class FakeDocker:
        def __init__(self) -> None:
            self.runtime = FakeRuntime()

        def inspect_image_metadata(self, image: str) -> InspectedPluginImage:
            info = self.runtime.inspect_image(image)
            return InspectedPluginImage(
                manifest=PluginManifest.model_validate(manifests[image]),
                image_id=info.image_id,
                qualification_command=None,
                prepare_assets_command=None,
            )

        def exists(self, container) -> bool:
            return container.name in live_containers

        def ensure_started(self, container) -> dict:
            if container_configs_seen is not None:
                container_configs_seen.append(container)
            seq["n"] += 1
            cid = f"{seq['n']:064x}"
            img_id = self.runtime.inspect_image(container.image).image_id
            rec = {
                "id": cid,
                "image_id": img_id,
                "started_at": f"2026-12-18T10:00:{seq['n']:02d}Z",
                "port": container.host_port,
            }
            live_containers[container.name] = rec
            return rec

        def verify_running(self, container) -> dict:
            if container.name not in live_containers:
                raise RuntimeError(f"container not running: {container.name}")
            return live_containers[container.name]

        def wait_ready(self, container, container_id: str) -> None:
            assert live_containers[container.name]["id"] == container_id

        def stop_and_remove(
            self, container, expected_id: str, expected_started_at: str | None
        ) -> None:
            rec = live_containers.get(container.name)
            if rec and rec["id"] == expected_id:
                live_containers.pop(container.name, None)

        def create_candidate(self, container) -> dict:
            if container_configs_seen is not None:
                container_configs_seen.append(container)
            seq["n"] += 1
            cid = f"{seq['n']:064x}"
            img_id = self.runtime.inspect_image(container.image).image_id
            rec = {
                "id": cid,
                "image_id": img_id,
                "started_at": f"2026-12-18T10:05:{seq['n']:02d}Z",
                "port": container.host_port,
            }
            live_containers[container.name] = rec
            return rec

        def start_candidate(
            self, container, container_id: str, *, may_start: bool = True
        ) -> dict:
            return live_containers[container.name]

    fake_docker = FakeDocker()
    gpu_uuid = "GPU-11111111-2222-3333-4444-555555555555" if device == "cuda" else None
    gpu_res = "local/gpu-0" if device == "cuda" else None
    keyring = (
        {"k1": "AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA="}
        if device == "cuda"
        else {}
    )

    old_inst = _sample_installation(version="1.0.0", digest_char="a", device=device)
    old_inst = old_inst.model_copy(
        update={
            "installation": old_inst.installation.model_copy(
                update={
                    "manifest": PluginManifest.model_validate(manifests[art_a]),
                    "status": "prepared",
                    "revision": 1,
                }
            )
        }
    )
    old_dir = state_root / f"inst-{old_inst.installation.installation_id.hex[:12]}"
    old_dir.mkdir(parents=True, exist_ok=True)
    os.chmod(old_dir, 0o700)
    old_data = old_dir / "data"
    old_data.mkdir(mode=0o700, exist_ok=True)
    (old_data / "custom-weight.bin").write_bytes(b"pinned-weight-v1")

    old_cfg = LocalPluginConfig(
        name="rapidocr-prod",
        url="http://127.0.0.1:18100",
        manifest=PluginManifest.model_validate(manifests[art_a]),
        gpu_resource_id=gpu_res,
        physical_gpu_uuid=gpu_uuid,
        network="yoao-plugins",
        host_port=18100,
        container_port=8000,
        cpus=2.0,
        gpu_verify_keyring=keyring,
        image_hosts=["ghcr.io"],
    )
    old_dep = LocalPluginDeployment(
        plugins_api,
        "http://127.0.0.1:8000",
        old_dir,
        docker=fake_docker,
    )
    if device == "cuda":
        old_id = str(old_inst.installation.installation_id)
        old_token = secrets.token_urlsafe(48)
        old_cid = f"{99:064x}"
        old_img_id = f"sha256:{'1' * 64}"
        old_launch = PluginLaunchReceipt(
            installation_id=old_inst.installation.installation_id,
            registry_id=old_inst.registry_id,
            artifact=art_a,
            image_id=old_img_id,
            container_id=old_cid,
            resource=old_inst.installation.resource,
        )
        live_containers[f"yoao-plugin-{old_id}"] = {
            "id": old_cid,
            "image_id": old_img_id,
            "started_at": "2026-12-18T09:00:00Z",
            "port": 18100,
        }
        old_dep.store.save(
            {
                "version": 1,
                "api_origin": "http://127.0.0.1:8000",
                "installation_id": old_id,
                "registry_id": str(old_inst.registry_id),
                "token": old_token,
                "owner": secrets.token_hex(32),
                "config": old_cfg.model_dump(mode="json"),
                "qualification": {
                    "report": {"ok": True},
                    "sha256": "e" * 64,
                    "image_id": old_img_id,
                },
                "launch": old_launch.model_dump(mode="json"),
                "started_at": "2026-12-18T09:00:00Z",
                "phase": "active",
            }
        )
        (old_dir / "qualification.json").write_text("{}", encoding="utf-8")
        os.chmod(old_dir / "qualification.json", 0o600)
        active_cuda = old_inst.model_copy(
            update={
                "installation": old_inst.installation.model_copy(
                    update={"status": "active", "revision": 2}
                )
            }
        )
        plugins_api.seed_active(active_cuda, container_id=old_cid, image_id=old_img_id)
        old_active = active_cuda
    else:
        old_dep.prepare(old_cfg)
        old_active = old_dep.install(qualify=False)

    def _puller(img: str, on_log=None) -> None:
        if pull_calls is not None:
            pull_calls.append(img)
        present_images.add(img)

    def _make_dep(sd: Path):
        if device == "cuda":

            class _CudaBypassQualDep(LocalPluginDeployment):
                def _qualification_for_device(
                    self, receipt, result, qualification_path
                ):
                    return None

            return _CudaBypassQualDep(
                plugins_api, "http://127.0.0.1:8000", sd, docker=fake_docker
            )
        return LocalPluginDeployment(
            plugins_api, "http://127.0.0.1:8000", sd, docker=fake_docker
        )

    def _check_inflight(iid: str) -> dict:
        cnt = (in_flight_map or {}).get(iid, 0)
        return {"installation_id": iid, "idle": cnt == 0, "in_flight_jobs": cnt}

    def _cutover(prev_id: str, cand_id: str, retire_prev: bool) -> dict:
        if cutover_calls is not None:
            cutover_calls.append((prev_id, cand_id, retire_prev))
        should_disable_prev = True
        if not retire_prev:
            should_disable_prev = bool(_check_inflight(prev_id)["idle"])
        cur_prev = plugins_api.get(prev_id)
        if should_disable_prev and cur_prev.installation.status == "active":
            cur_prev = plugins_api.disable(prev_id, cur_prev.installation.revision)
        retired = False
        if (
            retire_prev
            and cur_prev.installation.status == "disabled"
            and plugins_api.proofs.get(prev_id) == cur_prev.installation.revision
        ):
            cur_prev = plugins_api.retire(prev_id, cur_prev.installation.revision)
            retired = True
        return {
            "previous_installation_id": prev_id,
            "candidate_installation_id": cand_id,
            "migrated_project_ids": ["proj-alpha"],
            "replaced_primary_bindings": 1,
            "previous_status": cur_prev.installation.status,
            "previous_revision": cur_prev.installation.revision,
            "previous_retired": retired,
        }

    runner = runner_mod.PluginDeployerRunner(
        deployment="local",
        api_url="http://127.0.0.1:8000",
        store=store,
        state_root=state_root,
        allowed_image_hosts=["ghcr.io"],
        docker_network="yoao-plugins",
        allowed_ports=allowed_ports or [18100, 18101],
        available_gpus=(
            [{"gpu_resource_id": gpu_res, "physical_gpu_uuid": gpu_uuid}]
            if device == "cuda"
            else []
        ),
        gpu_verify_keyring=keyring,
        api_client=SimpleNamespace(plugins=plugins_api),
        runtime=fake_docker.runtime,
        deployment_factory=_make_dep,
        image_puller=_puller,
        port_prober=lambda ports: sorted(
            {rec["port"] for rec in live_containers.values() if rec["port"] in ports}
        ),
        endpoint_prober=lambda port, token: (
            {
                "ready": True,
                "weights_ready": True,
                "device": device,
                "gpu_info": {"device_uuid": gpu_uuid} if gpu_uuid else {},
                "models": [{"id": "rapidocr-v4", "task": "ocr", "ready": True}],
            },
            {"models": [{"id": "rapidocr-v4", "task": "ocr", "ready": True}]},
        ),
        in_flight_checker=_check_inflight,
        fixed_sample_runner=smoke_fn
        or (
            lambda iid, prev=None: {
                "ok": True,
                "installation_id": iid,
                "liveness_ok": True,
                "fixed_sample_ok": True,
                "shape_count": 2,
            }
        ),
        cutover_executor=_cutover,
        runner_id="runner-local-1",
    )
    runner.write_heartbeat()
    return runner, store, old_active, art_a, art_b, live_containers


def test_runner_blue_green_new_identity_cache_reuse_single_cutover_and_old_task_preservation(
    tmp_path: Path,
) -> None:
    plugins_api = _InMemoryPluginsApi()
    pulls: list[str] = []
    cutovers: list[tuple[str, str, bool]] = []
    configs_seen: list[object] = []
    art_b = f"ghcr.io/yoao-labs/rapidocr@sha256:{'b' * 64}"
    art_a = f"ghcr.io/yoao-labs/rapidocr@sha256:{'a' * 64}"

    in_flight: dict[str, int] = {}
    runner, store, old_active, _, _, live_containers = _setup_local_container_runner(
        tmp_path,
        plugins_api=plugins_api,
        in_flight_map=in_flight,
        cutover_calls=cutovers,
        pull_calls=pulls,
        cached_digests={art_a, art_b},
        container_configs_seen=configs_seen,
    )
    old_id = str(old_active.installation.installation_id)

    in_flight[old_id] = 2
    busy_job = store.reserve(
        action="update_inference_plugin",
        payload={
            "installation_id": old_id,
            "expected_revision": old_active.installation.revision,
            "candidate_image": art_b,
            "cutover_strategy": "blue_green",
            "defer_when_busy": True,
        },
        requested_by_id=str(uuid.uuid4()),
        requested_by_role="super_admin",
        expected_deployment="local",
        expected_runner_id="runner-local-1",
    )
    store.publish(busy_job["id"])
    busy_done = runner.poll_once()
    assert busy_done is not None and busy_done["status"] == "succeeded"
    assert busy_done["result"]["outcome"] == "deferred_busy"
    assert cutovers == []

    in_flight[old_id] = 0
    smoke_gate_calls: list[str] = []

    def _smoke_and_start_late_inflight(iid: str, prev: str | None = None) -> dict:
        smoke_gate_calls.append(iid)
        assert f"yoao-plugin-{old_id}" in live_containers
        assert plugins_api.get(old_id).installation.status == "active"
        in_flight[old_id] = 1
        return {
            "ok": True,
            "installation_id": iid,
            "liveness_ok": True,
            "fixed_sample_ok": True,
            "shape_count": 2,
        }

    runner._fixed_sample_runner = _smoke_and_start_late_inflight
    upd_job = store.reserve(
        action="update_inference_plugin",
        payload={
            "installation_id": old_id,
            "expected_revision": old_active.installation.revision,
            "candidate_image": art_b,
            "cutover_strategy": "blue_green",
            "candidate_host_port": 18101,
            "defer_when_busy": False,
        },
        requested_by_id=str(uuid.uuid4()),
        requested_by_role="super_admin",
        expected_deployment="local",
        expected_runner_id="runner-local-1",
    )
    store.publish(upd_job["id"])
    done = runner.poll_once()
    assert done is not None and done["status"] == "succeeded"
    res = done["result"]
    cand_id = res["candidate_installation_id"]
    assert cand_id and cand_id != old_id
    assert pulls == [], "Cached digest must never be re-pulled/re-transferred"
    assert len(cutovers) == 1, "Routing must switch exactly once per update"
    assert cutovers[0] == (old_id, cand_id, False)
    assert res["routing_switches"] == 1
    assert res["migrated_project_ids"] == ["proj-alpha"]
    assert res["previous_retired"] is False
    assert plugins_api.get(old_id).installation.status == "active", (
        "Previous installation must remain active while an accepted pinned request is in flight"
    )
    assert f"yoao-plugin-{old_id}" in live_containers, (
        "Dual-instance mode must not drop an in-flight request accepted on the old version"
    )
    assert f"yoao-plugin-{cand_id}" in live_containers
    updates = PluginUpdateStateStore(store.directory)
    assert updates.read(old_id)["superseded_by_installation_id"] == cand_id
    assert updates.read(cand_id)["supersedes_installation_id"] == old_id

    cand_cfg = configs_seen[-1]
    assert cand_cfg.cpus == 2.0
    assert cand_cfg.memory_mb == 512
    assert cand_cfg.network == "yoao-plugins"
    assert cand_cfg.host_port == 18101
    assert (cand_cfg.data_dir / "custom-weight.bin").read_bytes() == b"pinned-weight-v1"

    noop_job = store.reserve(
        action="update_inference_plugin",
        payload={
            "installation_id": cand_id,
            "expected_revision": plugins_api.get(cand_id).installation.revision,
            "candidate_image": art_b,
            "cutover_strategy": "blue_green",
            "defer_when_busy": True,
        },
        requested_by_id=str(uuid.uuid4()),
        requested_by_role="super_admin",
        expected_deployment="local",
        expected_runner_id="runner-local-1",
    )
    store.publish(noop_job["id"])
    noop_done = runner.poll_once()
    assert noop_done is not None and noop_done["result"]["outcome"] == "no_change"
    assert pulls == []
    assert len(cutovers) == 1


@pytest.mark.parametrize(
    "interruption",
    ["before_report", "after_retire", "conflicting_status", "live_receipt"],
)
def test_runner_recovers_blue_green_retirement_without_repeating_cleanup(
    tmp_path: Path, interruption: str
) -> None:
    plugins = _InMemoryPluginsApi()
    in_flight: dict[str, int] = {}
    cutovers = []
    runner, store, old, _, image, live = _setup_local_container_runner(
        tmp_path, plugins_api=plugins, in_flight_map=in_flight, cutover_calls=cutovers
    )
    old_id = str(old.installation.installation_id)
    old_dir = runner.discover_owned_installations()[old_id]
    if interruption == "live_receipt":
        in_flight[old_id] = 1
    job = store.reserve(
        action="update_inference_plugin",
        payload={
            "installation_id": old_id,
            "expected_revision": old.installation.revision,
            "candidate_image": image,
            "cutover_strategy": "blue_green",
            "defer_when_busy": False,
        },
        requested_by_id=str(uuid.uuid4()),
        requested_by_role="super_admin",
        expected_deployment="local",
        expected_runner_id=runner.runner_id,
    )
    store.publish(job["id"])
    report = runner.transport.report_progress

    def interrupt_report(*args, **kwargs):
        if kwargs.get("status") == "succeeded":
            raise SystemExit
        return report(*args, **kwargs)

    crash = (
        patch.object(
            runner.artifact_cache, "release_owner_refs", side_effect=SystemExit
        )
        if interruption == "after_retire"
        else patch.object(
            runner.transport, "report_progress", side_effect=interrupt_report
        )
    )
    with crash, pytest.raises(SystemExit):
        runner.poll_once()

    cand_id = cutovers[0][1]
    revision = plugins.get(old_id).installation.revision
    identity = {
        "job_id": job["id"],
        "previous_installation_id": old_id,
        "candidate_installation_id": cand_id,
    }
    status = {
        **identity,
        "committed": True,
        "abandoned": False,
        "evidence_consistent": True,
        "previous_status": "retired",
        "previous_revision": revision,
        "previous_referenced_project_ids": [],
        "candidate_referenced_project_ids": ["proj-alpha"],
        "cutover_result": {
            **identity,
            "previous_status": "retired",
            "previous_revision": revision,
            "previous_retired": True,
            "migrated_project_ids": ["proj-alpha"],
        },
    }
    if interruption == "conflicting_status":
        status["previous_status"] = "disabled"
    with (
        patch.object(runner.transport, "get_cutover_status", return_value=status),
        patch.object(
            runner.artifact_cache,
            "release_owner_refs",
            wraps=runner.artifact_cache.release_owner_refs,
        ) as release,
    ):
        runner.recover()
        runner.recover()
    recovered = store.read(f"{job['id']}.json")
    assert cutovers == [(old_id, cand_id, False)]
    assert f"yoao-plugin-{cand_id}" in live
    release.assert_not_called()
    if interruption in {"conflicting_status", "live_receipt"}:
        assert recovered["requires_inspection"]
        if interruption == "live_receipt":
            assert f"yoao-plugin-{old_id}" in live and old_dir.is_dir()
        return
    assert not recovered["requires_inspection"]
    assert recovered["status"] == "succeeded"
    assert recovered["result"]["previous_retired"]
    assert recovered["result"]["active_installation_id"] == cand_id
    assert plugins.calls.count(("retire", old_id)) == 1
    assert not old_dir.exists()
    assert not (runner.state_root / "update-jobs" / f"{job['id']}.json").exists()


@pytest.mark.parametrize("rollback_fails", [False, True])
def test_runner_reconciles_interrupted_smoke_without_publishing_candidate(
    tmp_path: Path, rollback_fails: bool
) -> None:
    plugins = _InMemoryPluginsApi()
    cutovers = []
    runner, store, old, _, image, live = _setup_local_container_runner(
        tmp_path, plugins_api=plugins, cutover_calls=cutovers
    )
    old_id = str(old.installation.installation_id)
    job = store.reserve(
        action="update_inference_plugin",
        payload={
            "installation_id": old_id,
            "expected_revision": old.installation.revision,
            "candidate_image": image,
            "cutover_strategy": "blue_green",
        },
        requested_by_id=str(uuid.uuid4()),
        requested_by_role="super_admin",
        expected_deployment="local",
        expected_runner_id=runner.runner_id,
    )
    store.publish(job["id"])
    candidate_id = None

    def interrupted(iid, previous=None):
        nonlocal candidate_id
        assert previous == old_id
        candidate_id = iid
        raise SystemExit

    runner._fixed_sample_runner = interrupted
    with pytest.raises(SystemExit):
        runner.poll_once()
    assert candidate_id is not None and candidate_id != old_id
    assert f"yoao-plugin-{candidate_id}" in live
    assert plugins.get(candidate_id).installation.status == "active"

    def retest(iid, previous=None):
        assert iid == old_id and previous is None
        assert f"yoao-plugin-{candidate_id}" not in live
        return {"ok": not rollback_fails, "liveness_ok": True, "fixed_sample_ok": True}

    runner._fixed_sample_runner = retest
    status = {
        "committed": False,
        "abandoned": True,
        "evidence_consistent": True,
        "cutover_result": None,
        "candidate_referenced_project_ids": [],
        "previous_revision": old.installation.revision,
        "candidate_revision": plugins.get(candidate_id).installation.revision,
    }
    disable = plugins.disable

    def lose_first_halt_response(iid, revision):
        if iid == old_id:
            raise TimeoutError("halt did not reach the platform")
        return disable(iid, revision)

    with (
        patch.object(
            runner.transport, "get_cutover_status", return_value=status
        ) as resolve,
        patch.object(plugins, "disable", side_effect=lose_first_halt_response),
    ):
        runner.recover()
    resolve.assert_called_once_with(
        previous_installation_id=old_id,
        candidate_installation_id=candidate_id,
        job_id=job["id"],
        abandon=True,
    )
    assert cutovers == []
    assert plugins.get(candidate_id).installation.status == "retired"
    record = store.read(f"{job['id']}.json")
    if rollback_fails:
        assert record["requires_inspection"]
        runner.recover()
        outcome = "rollback_failed_halted"
        assert plugins.get(old_id).installation.status == "disabled"
    else:
        outcome = "rolled_back"
        assert plugins.get(old_id).installation.status == "active"
    record = store.read(f"{job['id']}.json")
    assert record["status"] == "failed"
    assert record["result"]["outcome"] == outcome
    assert not record["requires_inspection"]
    assert cutovers == []


def test_runner_single_gpu_disable_quiesce_exit_order_and_rollback_plus_halted(
    tmp_path: Path,
) -> None:
    plugins_api = _InMemoryPluginsApi()
    cutovers: list[tuple[str, str, bool]] = []
    configs_seen: list[object] = []

    def _failing_candidate_smoke(iid: str, prev: str | None = None) -> dict:
        if prev is not None:
            return {
                "ok": False,
                "installation_id": iid,
                "liveness_ok": True,
                "fixed_sample_ok": False,
                "message": "健康检查通过但固定样本推理输出为空/格式非法",
            }
        return {
            "ok": True,
            "installation_id": iid,
            "liveness_ok": True,
            "fixed_sample_ok": True,
            "shape_count": 1,
        }

    runner, store, old_active, _, art_b, live_containers = (
        _setup_local_container_runner(
            tmp_path,
            plugins_api=plugins_api,
            device="cuda",
            allowed_ports=[18100],
            smoke_fn=_failing_candidate_smoke,
            cutover_calls=cutovers,
            container_configs_seen=configs_seen,
        )
    )
    old_id = str(old_active.installation.installation_id)
    plugins_api.calls.clear()

    rb_job = store.reserve(
        action="update_inference_plugin",
        payload={
            "installation_id": old_id,
            "expected_revision": old_active.installation.revision,
            "candidate_image": art_b,
            "cutover_strategy": "drain_and_replace",
            "confirm_interruption": True,
            "defer_when_busy": False,
        },
        requested_by_id=str(uuid.uuid4()),
        requested_by_role="super_admin",
        expected_deployment="local",
        expected_runner_id="runner-local-1",
    )
    store.publish(rb_job["id"])
    rb_done = runner.poll_once()
    assert rb_done is not None and rb_done["status"] == "failed"
    assert rb_done["requires_inspection"] is False
    assert rb_done["result"]["outcome"] == "rolled_back"
    assert rb_done["result"]["active_installation_id"] == old_id
    assert cutovers == [], (
        "Candidate failing fixed-sample inference must never switch routing"
    )

    old_lifecycle_ops = [op for op, iid in plugins_api.calls if iid == old_id]
    assert old_lifecycle_ops[:2] == ["disable", "quiesce"], (
        "Single-GPU replacement must execute disable BEFORE quiesce (no 409)"
    )
    assert "activate" in old_lifecycle_ops[2:], (
        "Rolled-back previous instance must reactivate"
    )
    assert configs_seen[0].gpu_uuid == "GPU-11111111-2222-3333-4444-555555555555"

    state_store = PluginUpdateStateStore(store.directory)
    assert state_store.read(old_id)["last_result"]["status"] == "rolled_back"
    assert state_store.read(old_id)["traffic_halted"] is False

    def _both_fail_smoke(iid: str, prev: str | None = None) -> dict:
        return {
            "ok": False,
            "installation_id": iid,
            "liveness_ok": True,
            "fixed_sample_ok": False,
            "message": "固定样本复测失败",
        }

    runner._fixed_sample_runner = _both_fail_smoke
    halt_job = store.reserve(
        action="update_inference_plugin",
        payload={
            "installation_id": old_id,
            "expected_revision": plugins_api.get(old_id).installation.revision,
            "candidate_image": art_b,
            "cutover_strategy": "drain_and_replace",
            "confirm_interruption": True,
            "defer_when_busy": False,
        },
        requested_by_id=str(uuid.uuid4()),
        requested_by_role="super_admin",
        expected_deployment="local",
        expected_runner_id="runner-local-1",
    )
    store.publish(halt_job["id"])
    halt_done = runner.poll_once()
    assert halt_done is not None and halt_done["status"] == "failed"
    assert halt_done["result"]["outcome"] == "rollback_failed_halted"
    assert halt_done["result"]["traffic_halted"] is True
    assert halt_done["result"]["alert_required"] is True
    assert plugins_api.get(old_id).installation.status == "disabled", (
        "Traffic must be halted (disabled) when rollback re-test fails"
    )
    halted_state = state_store.read(old_id)
    assert halted_state["traffic_halted"] is True
    assert halted_state["last_result"]["status"] == "rollback_failed_halted"


def _ocr_plan():
    asset = {
        "path": "models/rec.onnx",
        "size_bytes": 3,
        "sha256": hashlib.sha256(b"ocr").hexdigest(),
    }
    return PluginWeightPlan(
        weights=[
            dict(
                asset,
                id="ocr",
                license="Apache-2.0",
                auth_scope="public",
                redistributable=True,
                source_url="https://www.modelscope.cn/models/RapidAI/RapidOCR/resolve/v1.0.0/onnx/rec.onnx",
            )
        ],
        selections=[
            dict(
                model_id="rapidocr-v4",
                variants={"lang": lang},
                asset_free=False,
                assets=[asset],
            )
            for lang in ("zh", "en")
        ],
    )


def _ocr_assets(version, *, approved):
    plan = _ocr_plan()
    descriptor = plan.descriptor("rapidocr", version)
    return PluginAssetApprovalState(
        revision=2 if approved else 1,
        decision=PluginAssetApprovalUpdate(
            expected_revision=int(approved),
            expected_installation_revision=2,
            descriptor=descriptor,
            descriptor_sha256=descriptor.sha256(),
            approved=[{"model_id": "rapidocr-v4", "variants": {"lang": "en"}}]
            if approved
            else [],
            inventory=[plan.weights[0].asset()] if approved else [],
            runtime_instance_id=f"boot-{version}",
            weight_job_id=uuid.uuid4() if approved else None,
        ),
    )


def _manual_uv_update() -> dict:
    return {
        "source_tier": "third_party",
        "catalog_verified_official": False,
        "approved_source_snapshot": True,
        "confirm_permission_expansion": True,
        "catalog_expected_identity": {
            "expected_plugin_ids": ["rapidocr"],
            "expected_target_device": "cpu",
            "expected_execution_mode": "uv_venv",
        },
    }


@pytest.mark.parametrize(
    "lose_ssh_response,planned", [(False, False), (True, False), (False, True)]
)
def test_runner_uv_venv_and_ssh_update_paths_and_interrupted_cutover_recovery(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
    lose_ssh_response: bool,
    planned: bool,
) -> None:
    runner_mod = _load_runner_module()
    import plugin_ssh_deployer

    plugins_api = _InMemoryPluginsApi()
    store = PluginDeployJobStore(tmp_path / "queue")
    state_root = tmp_path / "state"
    pkg_root = tmp_path / "packages"
    pkg_v1 = pkg_root / "ocr-v1"
    pkg_v2 = pkg_root / "ocr-v2"
    plan = _ocr_plan() if planned else None
    monkeypatch.setenv("YOAO_AUTO_PIP_MIRROR", "0")
    target = detect_local_target_machine(execution_mode="uv_venv")
    runtime_targets = [
        {
            "execution_mode": "uv_venv",
            "os": target.os,
            "arch": target.arch,
            "device": "cpu",
            "gpu_memory_mb": 0,
            "entrypoint": ["python", "server.py", "--port", "18100"],
        }
    ]
    for pdir, ver in ((pkg_v1, "1.0.0"), (pkg_v2, "1.1.0")):
        pdir.mkdir(parents=True, exist_ok=True)
        project = inference_source_files("rapidocr", ver, runtime_targets)
        for name in ("pyproject.toml", "uv.lock"):
            (pdir / name).write_bytes(project[name])
        (pdir / "server.py").write_text(f"VERSION = {ver!r}\n", encoding="utf-8")
        (pdir / "manifest.json").write_text(
            json.dumps(
                {
                    "manifest_schema": "yoao-extension-manifest/v1",
                    "extension_point": "inference",
                    "plugin_id": "rapidocr",
                    "version": ver,
                    "display_name": "RapidOCR UV",
                    "publisher": "YOAO Labs",
                    "license": "Apache-2.0",
                    "protocol_version": "yoao-inference/v2",
                    "entrypoint": ["python", "server.py", "--port", "18100"],
                    "capabilities": ["inference"],
                    "resource": {"memory_mb": 512},
                    "extension": {
                        "execution_mode": "uv_venv",
                        "runtime_targets": runtime_targets,
                        "compute": {"device": "cpu", "gpu_memory_mb": 0},
                        "pools": {"default": {"cap": 1}},
                        "models": [
                            {
                                "id": "rapidocr-v4",
                                "task": "ocr",
                                "is_interactive": False,
                                "supported_prompts": ["none"],
                                "supported_inputs": ["full_image"],
                                "supported_geometric_outputs": ["bbox"],
                            }
                        ],
                        **(
                            {
                                "weight_plan": plan.model_dump(mode="json"),
                                "asset_manifest_sha256": plan.descriptor(
                                    "rapidocr", ver
                                ).asset_manifest_sha256,
                            }
                            if plan
                            else {}
                        ),
                    },
                }
            ),
            encoding="utf-8",
        )

    import yoao._plugin_uv as uv_mod

    live_pids: set[int] = {41001}
    pid_seq = {"n": 42000}

    def _fake_ensure_venv(
        venv_dir: Path, pkg_dir: Path, lock_path: Path, lock_sha: str, **_kwargs
    ):
        (venv_dir / "bin").mkdir(parents=True, exist_ok=True)
        py = venv_dir / "bin" / "python"
        py.symlink_to(sys.executable)
        return py, True

    def _fake_spawn_uv(**kwargs):
        pid_seq["n"] += 1
        pid = pid_seq["n"]
        live_pids.add(pid)
        rec = PluginProcessLaunchReceipt(
            installation_id=kwargs["installation_id"],
            registry_id=kwargs["registry_id"],
            pid=pid,
            pgid=pid,
            start_ticks=str(900000 + pid),
            launch_generation=kwargs["launch_generation"],
            python_executable=str(kwargs["venv_dir"] / "bin" / "python"),
            venv_path=str(kwargs["venv_dir"]),
            entrypoint=list(kwargs["entrypoint"]),
            lockfile_sha256=kwargs["lockfile_sha256"],
            entrypoint_sha256=kwargs["entrypoint_sha256"],
            resource=kwargs["resource"],
        )
        return rec, "boot-test-1"

    def _fake_stop_uv(**kwargs) -> str:
        live_pids.discard(int(kwargs["pid"]))
        return "stopped"

    def _fake_verify_proc(**kwargs):
        alive = int(kwargs["pid"]) in live_pids
        return alive, ("running" if alive else "exited")

    monkeypatch.setattr(uv_mod, "ensure_isolated_venv", _fake_ensure_venv)
    monkeypatch.setattr(uv_mod, "spawn_uv_plugin_process", _fake_spawn_uv)
    monkeypatch.setattr(uv_mod, "stop_uv_plugin_process", _fake_stop_uv)
    monkeypatch.setattr(uv_mod, "verify_process_identity", _fake_verify_proc)
    monkeypatch.setattr(
        uv_mod,
        "find_process_tree_members",
        lambda pid, pgid=None: [pid] if pid in live_pids else [],
    )

    uv_old_dir = state_root / "uv-old"
    ensure_private_dir(state_root)
    ensure_private_dir(uv_old_dir)
    v1_digest = uv_mod.compute_source_tree_sha256(pkg_v1)
    v2_digest = uv_mod.compute_source_tree_sha256(pkg_v2)
    installed_dir, _ = uv_mod.materialize_local_source_snapshot(
        pkg_v1,
        uv_old_dir / "source",
        allowed_roots=[pkg_root],
        expected_source_tree_sha256=v1_digest,
    )
    validated_v1 = uv_mod.validate_uv_package_source(
        installed_dir,
        source_tier="third_party",
        allow_authorized_third_party=True,
        allowed_roots=[uv_old_dir],
        target=target,
    )
    validated_v2 = uv_mod.validate_uv_package_source(
        pkg_v2,
        source_tier="third_party",
        allow_authorized_third_party=True,
        allowed_roots=[pkg_root],
        target=target,
    )
    local_v1 = {"path": str(pkg_v1), "source_tree_sha256": v1_digest}
    local_v2 = {"path": str(pkg_v2), "source_tree_sha256": v2_digest}
    states = PluginUpdateStateStore(store.directory)
    uv_old_id = uuid.uuid4()
    uv_candidate_id = str(uuid.uuid4())
    ssh_uv_candidate_id = str(uuid.uuid4())
    approvals = {
        str(uv_old_id): _ocr_assets("1.0.0", approved=True),
        uv_candidate_id: _ocr_assets("1.1.0", approved=False),
        ssh_uv_candidate_id: _ocr_assets("1.1.0", approved=False),
    }
    remote_weights = {}

    def set_approval(iid, decision):
        approvals[iid] = PluginAssetApprovalState(revision=2, decision=decision)
        return approvals[iid]

    plugins_api.asset_approval = approvals.__getitem__
    plugins_api.set_asset_approval = set_approval
    uv_old_resp = PluginInstallationResponse(
        registry_id=uv_old_id,
        installation=PluginInstallation(
            installation_id=uv_old_id,
            status="active",
            revision=2,
            execution_mode="uv_venv",
            source_tier="third_party",
            manifest=validated_v1.manifest,
            resource=PluginResourceBinding(logical_device="cpu"),
        ),
    )
    uv_old_launch = PluginProcessLaunchReceipt(
        installation_id=uv_old_id,
        registry_id=uv_old_id,
        pid=41001,
        pgid=41001,
        start_ticks="941001",
        launch_generation=1,
        python_executable=str(state_root / "uv-old/venv/bin/python"),
        venv_path=str(state_root / "uv-old/venv"),
        entrypoint=list(validated_v1.manifest.entrypoint or []),
        lockfile_sha256=validated_v1.lockfile_sha256,
        entrypoint_sha256=validated_v1.entrypoint_sha256,
        resource=PluginResourceBinding(logical_device="cpu"),
    )
    plugins_api.rows[str(uv_old_id)] = uv_old_resp
    plugins_api.launches[str(uv_old_id)] = uv_old_launch.model_dump(mode="json")

    states.record_installed_source_snapshot(
        str(uv_old_id),
        source_tree_sha256=v1_digest,
        tracked_source={"local_source": local_v1, "source_tier": "third_party"},
    )
    (uv_old_dir / "receipt.json").write_text(
        json.dumps(
            {
                "version": 1,
                "execution_mode": "uv_venv",
                "api_origin": "http://127.0.0.1:8000",
                "installation_id": str(uv_old_id),
                "registry_id": str(uv_old_id),
                "name": "rapidocr-uv",
                "token": "t" * 48,
                "phase": "active",
                "launch_generation": 1,
                "package_dir": str(installed_dir),
                "source_kind": "local_source",
                "local_source": local_v1,
                "source_tree_sha256": v1_digest,
                "source_tier": "third_party",
                "device": "cpu",
                "selected_extras": [],
                "venv_path": str(uv_old_dir / "venv"),
                "host_port": 18100,
                "entrypoint": list(validated_v1.manifest.entrypoint or []),
                "lockfile_path": str(validated_v1.lockfile_path),
                "lockfile_sha256": validated_v1.lockfile_sha256,
                "entrypoint_sha256": validated_v1.entrypoint_sha256,
                "resource": {"logical_device": "cpu"},
                "launch": uv_old_launch.model_dump(mode="json"),
                "host_boot_id": "boot-test-1",
            }
        ),
        encoding="utf-8",
    )

    ssh_old_id = uuid.uuid4()
    ssh_remote_node_id = str(uuid.uuid4())
    ssh_art_a = f"ghcr.io/yoao-labs/rapidocr-ssh@sha256:{'1' * 64}"
    ssh_art_b = f"ghcr.io/yoao-labs/rapidocr-ssh@sha256:{'2' * 64}"
    ssh_old_resp = PluginInstallationResponse(
        registry_id=ssh_old_id,
        installation=PluginInstallation(
            installation_id=ssh_old_id,
            status="active",
            revision=2,
            execution_mode="container",
            source_tier="official",
            manifest=PluginManifest.model_validate(
                _container_manifest_dict(version="1.0.0", artifact=ssh_art_a)
            ),
            resource=PluginResourceBinding(logical_device="cpu"),
        ),
    )
    plugins_api.seed_active(
        ssh_old_resp, container_id="c" * 64, image_id=f"sha256:{'3' * 64}"
    )
    ssh_old_dir = state_root / str(ssh_old_id)
    ssh_old_dir.mkdir(parents=True, exist_ok=True)
    __import__("os").chmod(ssh_old_dir, 0o700)
    ssh_target_rec = {
        "installation_id": str(ssh_old_id),
        "remote_node_id": ssh_remote_node_id,
        "ssh_host": "10.20.0.15",
        "ssh_port": 22,
        "ssh_username": "yoao",
        "expected_host_key_fingerprint": "SHA256:AbCdEfGhIjKlMnOpQrStUvWxYz0123456789abcdefg",
        "auth_method": "private_key",
        "runtime_mode": "container",
        "host_port": 18200,
        "container_port": 8000,
    }
    (ssh_old_dir / "receipt.json").write_text(
        json.dumps(
            {
                "delivery_mode": "ssh",
                "execution_mode": "container",
                "installation_id": str(ssh_old_id),
                "registry_id": str(ssh_old_id),
                "phase": "active",
                "name": "rapidocr-ssh",
                "host_port": 18200,
                "container_port": 8000,
                "cpus": 2.0,
                "token": "s" * 48,
                "image": ssh_art_a,
                "verified_image_id": f"sha256:{'3' * 64}",
                "resource": {"logical_device": "cpu"},
                "launch": plugins_api.launches[str(ssh_old_id)],
                "ssh_target": ssh_target_rec,
            }
        ),
        encoding="utf-8",
    )

    monkeypatch.setattr(
        plugin_ssh_deployer,
        "manage_remote_instance",
        lambda *a, **kw: {"ok": True},
    )
    monkeypatch.setattr(
        plugin_ssh_deployer,
        "verify_remote_instance_identity",
        lambda *a, **kw: {"ok": True},
    )
    monkeypatch.setattr(
        plugin_ssh_deployer,
        "inspect_remote_host",
        lambda *a, **kw: plugin_ssh_deployer.RemoteHostFacts(
            os_name="linux",
            arch="x86_64",
            host_boot_id="remote-boot-1",
            docker_available=True,
            uv_available=True,
            nvidia_driver_version=None,
            nvidia_container_runtime_available=False,
            free_disk_mb=20480,
            gpus=[],
            port_in_use=False,
            remote_has_image=True,
            remote_can_pull=False,
            remote_image_arch="amd64",
            remote_image_id=f"sha256:{'4' * 64}",
            remote_image_digests=(ssh_art_b,),
        ),
    )
    monkeypatch.setattr(
        plugin_ssh_deployer,
        "ensure_remote_image",
        lambda *a, **kw: plugin_ssh_deployer.ImageTransferReport(
            strategy="remote_cache",
            ssh_bytes_transferred=0,
            verified_image_id=f"sha256:{'4' * 64}",
            image_target=ssh_art_b,
        ),
    )
    monkeypatch.setattr(
        plugin_ssh_deployer,
        "inspect_remote_plugin_image",
        lambda *a, **kw: {
            "manifest": PluginManifest.model_validate(
                _container_manifest_dict(version="1.1.0", artifact=ssh_art_b)
            ),
            "image_id": f"sha256:{'4' * 64}",
        },
    )
    monkeypatch.setattr(
        plugin_ssh_deployer,
        "deploy_remote_container",
        lambda *a, **kw: {
            "container_id": "d" * 64,
            "image_id": f"sha256:{'4' * 64}",
        },
    )

    class _TrackableSshClient:
        def __init__(self) -> None:
            self.closed = False

        def close(self) -> None:
            self.closed = True

    ssh_clients: list[_TrackableSshClient] = []
    ssh_creds: list[dict[str, str]] = []

    def _consume_ssh_cred(nid: str, **kw) -> dict[str, str]:
        return {
            "remote_node_id": nid,
            "auth_method": "private_key",
            "ssh_private_key": f"paired-private-key-{nid}",
        }

    def _open_ssh_client(**kw) -> _TrackableSshClient:
        c = _TrackableSshClient()
        ssh_clients.append(c)
        return c

    import httpx

    ssh_cutovers = []

    def _control_mock_handler(request: httpx.Request) -> httpx.Response:
        path = request.url.path
        if path.endswith("/in-flight"):
            inst_id = path.split("/")[-2]
            return httpx.Response(
                200,
                json={
                    "installation_id": inst_id,
                    "idle": True,
                    "in_flight_jobs": 0,
                },
            )
        if path.endswith("/retirement-check"):
            inst_id = path.split("/")[-2]
            return httpx.Response(
                200,
                json={"eligible": True, "installation_id": inst_id},
            )
        if path.endswith("/fixed-sample-smoke"):
            inst_id = path.split("/")[-2]
            if plan and inst_id in {uv_candidate_id, ssh_uv_candidate_id}:
                remote = inst_id == ssh_uv_candidate_id
                update_job = ssh_uv_job if remote else uv_job
                grant = approvals[inst_id].decision
                assert grant.weight_job_id == uuid.UUID(update_job["id"])
                assert grant.runtime_instance_id == "boot-1.1.0"
                assert (
                    grant.approved
                    == approvals[
                        update_job["payload"]["installation_id"]
                    ].decision.approved
                )
                assert grant.inventory == [plan.weights[0].asset()]
                if remote:
                    assert (
                        remote_weights[inst_id][0]["sha256"] == plan.weights[0].sha256
                    )
                else:
                    _, state, _ = runner._require_owned_state(inst_id)
                    assert (state / "data/models/rec.onnx").read_bytes() == b"ocr"
            return httpx.Response(
                200,
                json={
                    "ok": True,
                    "installation_id": inst_id,
                    "liveness_ok": True,
                    "fixed_sample_ok": True,
                    "shape_count": 1,
                },
            )
        if path == "/api/v1/admin/plugin-deployments/runners/installations/cutover":
            body = json.loads(request.content.decode("utf-8"))
            prev_id = str(body["previous_installation_id"])
            cand_id = str(body["candidate_installation_id"])
            retire_prev = bool(body.get("retire_previous_when_quiescent"))
            if prev_id == str(ssh_old_id):
                ssh_cutovers.append(body)
                if lose_ssh_response:
                    raise httpx.ReadTimeout("SSH update response lost", request=request)
            return httpx.Response(
                200,
                json={
                    "job_id": body["job_id"],
                    "previous_installation_id": prev_id,
                    "candidate_installation_id": cand_id,
                    "migrated_project_ids": ["proj-uv-ssh"],
                    "replaced_primary_bindings": 1,
                    "previous_status": "retired" if retire_prev else "disabled",
                    "previous_revision": 3,
                    "previous_retired": retire_prev,
                },
            )
        if path.endswith("/cutover-abandon"):
            raise httpx.ReadTimeout("control plane timeout", request=request)
        return httpx.Response(404, json={"detail": "not found"})

    mock_control_client = httpx.Client(
        base_url="http://127.0.0.1:8000",
        transport=httpx.MockTransport(_control_mock_handler),
    )

    runner = runner_mod.PluginDeployerRunner(
        deployment="local",
        api_url="http://127.0.0.1:8000",
        store=store,
        transport=runner_mod.LocalFileJobTransport(
            store,
            api_url="http://127.0.0.1:8000",
            api_token="test-runner-token",
            http_client=mock_control_client,
        ),
        state_root=state_root,
        allowed_image_hosts=["ghcr.io"],
        docker_network="yoao-plugins",
        allowed_ports=[18100, 18101],
        allowed_build_roots=[str(pkg_root), "/opt/yoao/plugins"],
        api_client=SimpleNamespace(plugins=plugins_api),
        runtime=SimpleNamespace(),
        docker_prober=lambda: True,
        uv_prober=lambda: True,
        port_prober=lambda ports: [18100] if 41001 in live_pids else [],
        endpoint_prober=lambda port, tok: ({"ready": True, "device": "cpu"}, {}),
        remote_endpoint_prober=lambda h, p, tok: ({"ready": True, "device": "cpu"}, {}),
        ssh_credential_consumer=_consume_ssh_cred,
        ssh_client_factory=_open_ssh_client,
        runner_id="runner-all-modes",
    )
    orig_open_pinned = runner._open_pinned_ssh_client

    def _spy_open_pinned(**kw):
        ssh_creds.append(kw["cred"])
        return orig_open_pinned(**kw)

    monkeypatch.setattr(runner, "_open_pinned_ssh_client", _spy_open_pinned)
    monkeypatch.setattr(runner, "_wait_local_http_ready", lambda *a, **kw: None)
    runner.write_heartbeat()

    if plan:
        blob = runner.artifact_cache.blob_path(plan.weights[0].sha256)
        blob.parent.mkdir(parents=True, exist_ok=True)
        blob.write_bytes(b"ocr")
    uv_job = store.reserve(
        action="update_inference_plugin",
        payload={
            "installation_id": str(uv_old_id),
            **(
                {
                    "candidate_installation_id": uv_candidate_id,
                    "expected_asset_revision": 2,
                }
                if planned
                else {}
            ),
            "expected_revision": 2,
            **_manual_uv_update(),
            "candidate_local_source": local_v2,
            "cutover_strategy": "drain_and_replace",
            "confirm_interruption": True,
            "defer_when_busy": True,
        },
        requested_by_id=str(uuid.uuid4()),
        requested_by_role="super_admin",
        expected_deployment="local",
        expected_runner_id="runner-all-modes",
    )
    store.publish(uv_job["id"])
    uv_done = runner.poll_once()
    assert uv_done is not None and uv_done["status"] == "succeeded", uv_done
    assert uv_done["result"]["outcome"] == "succeeded"
    new_id = uv_done["result"]["candidate_installation_id"]
    assert new_id != str(uv_old_id)
    _, new_dir, receipt = runner._require_owned_state(new_id)
    assert Path(receipt["package_dir"]).is_relative_to(new_dir)
    for evidence in (receipt, uv_done["result"]):
        assert evidence["source_kind"] == "local_source"
        assert evidence["source_tree_sha256"] == v2_digest
        assert evidence["local_source"] == local_v2
        assert evidence["lockfile_sha256"] == validated_v2.lockfile_sha256
    installed = states.read(new_id)
    assert installed["installed_source_tree_sha256"] == v2_digest
    assert installed["installed_commit_sha"] is None
    assert installed["tracked_source"] == {
        "local_source": local_v2,
        "source_tier": "third_party",
    }
    assert states.read(str(uv_old_id))["installed_source_tree_sha256"] == v1_digest
    if planned:
        assert uv_done["result"]["candidate_installation_id"] == uv_candidate_id
    assert 41001 not in live_pids

    ssh_job = store.reserve(
        action="update_inference_plugin",
        payload={
            "installation_id": str(ssh_old_id),
            "expected_revision": 2,
            "candidate_image": ssh_art_b,
            "cutover_strategy": "blue_green",
            "candidate_host_port": 18201,
            "is_ssh_managed": True,
            "remote_node_id": ssh_remote_node_id,
            "defer_when_busy": True,
        },
        requested_by_id=str(uuid.uuid4()),
        requested_by_role="super_admin",
        expected_deployment="local",
        expected_runner_id="runner-all-modes",
    )
    store.publish(ssh_job["id"])
    ssh_done = runner.poll_once()
    if lose_ssh_response:
        assert ssh_done["result"]["outcome"] == "cutover_uncertain"
        assert ssh_done["result"]["traffic_halted"] is False
        assert ssh_done["requires_inspection"] is True
        assert ssh_clients[0].closed and ssh_creds[0] == {}
        candidate = ssh_done["result"]["candidate_installation_id"]
        for iid in (str(ssh_old_id), candidate):
            assert plugins_api.get(iid).installation.status == "active"
            assert iid in runner.discover_owned_installations()
        runner.recover()
        assert len(ssh_cutovers) == 1
        assert store.read(f"{ssh_job['id']}.json")["requires_inspection"] is True
        return
    assert ssh_done is not None and ssh_done["status"] == "succeeded"
    assert ssh_done["result"]["outcome"] == "succeeded"
    assert ssh_done["result"]["ssh_disconnected"] is True
    assert ssh_done["result"]["ssh_bytes_transferred"] == 0
    assert ssh_done["result"]["candidate_installation_id"] != str(ssh_old_id)
    assert len(ssh_clients) == 1 and ssh_clients[0].closed is True
    assert ssh_creds[0] == {}
    ssh_cand_id = ssh_done["result"]["candidate_installation_id"]

    ssh_uv_id = uuid.uuid4()
    remote_root = "/home/yoao/.local/share/yoao/plugins/instances"
    old_snapshot = f"{remote_root}/{ssh_uv_id}/source"
    remote_v1 = {
        "path": "/opt/yoao/plugins/rapidocr-uv",
        "source_tree_sha256": v1_digest,
    }
    remote_v2 = {**remote_v1, "source_tree_sha256": v2_digest}
    states.record_installed_source_snapshot(
        str(ssh_uv_id),
        source_tree_sha256=v1_digest,
        tracked_source={"local_source": remote_v1, "source_tier": "third_party"},
    )
    ssh_uv_manifest = validated_v1.manifest
    ssh_uv_prep = plugins_api.prepare(
        PreparePluginInstallation(
            installation_id=ssh_uv_id,
            name="rapidocr-ssh-uv",
            url="http://10.20.0.15:18250",
            auth_token="w" * 40,
            manifest=ssh_uv_manifest,
            resource=PluginResourceBinding(logical_device="cpu"),
        )
    )
    ssh_uv_proc = PluginProcessLaunchReceipt(
        installation_id=ssh_uv_id,
        registry_id=ssh_uv_prep.registry_id,
        pid=51001,
        pgid=51001,
        start_ticks="998877",
        launch_generation=1,
        python_executable="/opt/yoao/uv/bin/python",
        venv_path="/opt/yoao/uv",
        entrypoint=ssh_uv_manifest.entrypoint,
        lockfile_sha256=validated_v1.lockfile_sha256,
        entrypoint_sha256=validated_v1.entrypoint_sha256,
        resource=PluginResourceBinding(logical_device="cpu"),
    )
    plugins_api.activate(
        ssh_uv_id,
        PluginActivateRequest(
            expected_revision=ssh_uv_prep.installation.revision,
            process_receipt=ssh_uv_proc,
        ),
    )
    ssh_uv_target = {
        "installation_id": str(ssh_uv_id),
        "remote_node_id": ssh_remote_node_id,
        "ssh_host": "10.20.0.15",
        "ssh_port": 22,
        "ssh_username": "yoao",
        "expected_host_key_fingerprint": "SHA256:AbCdEfGhIjKlMnOpQrStUvWxYz0123456789abcdefg",
        "auth_method": "private_key",
        "runtime_mode": "uv_venv",
        "host_port": 18250,
    }
    runner._save_ssh_target_mapping(str(ssh_uv_id), ssh_uv_target)
    ssh_uv_dir = state_root / str(ssh_uv_id)
    ssh_uv_dir.mkdir(parents=True)
    os.chmod(ssh_uv_dir, 0o700)
    (ssh_uv_dir / "receipt.json").write_text(
        json.dumps(
            {
                "delivery_mode": "ssh",
                "execution_mode": "uv_venv",
                "installation_id": str(ssh_uv_id),
                "registry_id": str(ssh_uv_prep.registry_id),
                "phase": "active",
                "name": "rapidocr-ssh-uv",
                "host_port": 18250,
                "cpus": 2.0,
                "token": "w" * 40,
                "package_path": old_snapshot,
                "source_kind": "local_source",
                "local_source": remote_v1,
                "source_tree_sha256": v1_digest,
                "source_tier": "third_party",
                "device": "cpu",
                "selected_extras": [],
                "entrypoint": ssh_uv_manifest.entrypoint,
                "lockfile_sha256": validated_v1.lockfile_sha256,
                "entrypoint_sha256": validated_v1.entrypoint_sha256,
                "resource": {"logical_device": "cpu"},
                "launch": plugins_api.launches[str(ssh_uv_id)],
                "ssh_target": ssh_uv_target,
            }
        ),
        encoding="utf-8",
    )

    def stage_remote(client, *, installation_id, local_source, **kwargs):
        assert local_source == remote_v2
        return f"{remote_root}/{installation_id}/source", v2_digest

    def inspect_remote(client, *, package_path, **kwargs):
        old = package_path == old_snapshot
        source = validated_v1 if old else validated_v2
        return SimpleNamespace(
            package_path=package_path,
            source_tree_sha256=v1_digest if old else v2_digest,
            selected_extras=source.selected_extras,
            offline_bundle_sha256=None,
            python_requirement=source.python_requirement,
            declared_execution_mode="uv_venv",
            system_dependencies=source.system_dependencies,
            lockfile_name="uv.lock",
            lockfile_path=f"{package_path}/uv.lock",
            lockfile_sha256=source.lockfile_sha256,
            entrypoint=source.manifest.entrypoint,
            entrypoint_sha256=source.entrypoint_sha256,
            manifest=source.manifest,
        )

    monkeypatch.setattr(
        plugin_ssh_deployer, "stage_remote_uv_source_snapshot", stage_remote
    )
    monkeypatch.setattr(
        plugin_ssh_deployer, "inspect_remote_uv_package", inspect_remote
    )
    monkeypatch.setattr(
        plugin_ssh_deployer, "remove_remote_uv_snapshot", lambda *a, **kw: None
    )
    if planned:
        approvals[str(ssh_uv_id)] = _ocr_assets("1.0.0", approved=True)
        monkeypatch.setattr(
            plugin_ssh_deployer,
            "deploy_remote_uv",
            lambda client, **kw: (
                ssh_uv_proc.model_dump(mode="json")
                | {
                    "installation_id": kw["installation_id"],
                    "registry_id": kw["registry_id"],
                    "pid": 51002,
                    "pgid": 51002,
                    "lockfile_sha256": validated_v2.lockfile_sha256,
                    "entrypoint_sha256": validated_v2.entrypoint_sha256,
                }
            ),
        )

        def prepare_remote(client, *, installation_id, weights, **kw):
            remote_weights[installation_id] = weights
            return 1

        monkeypatch.setattr(
            plugin_ssh_deployer, "prepare_remote_uv_weights", prepare_remote
        )
    runner.write_heartbeat()
    ssh_uv_job = store.reserve(
        action="update_inference_plugin",
        payload={
            "installation_id": str(ssh_uv_id),
            "expected_revision": 2,
            **(
                {
                    "candidate_installation_id": ssh_uv_candidate_id,
                    "expected_asset_revision": 2,
                    "confirm_interruption": True,
                }
                if planned
                else {}
            ),
            **_manual_uv_update(),
            "candidate_local_source": remote_v2,
            "cutover_strategy": "drain_and_replace",
            "is_ssh_managed": True,
            "runtime_mode": "uv_venv",
            "remote_node_id": ssh_remote_node_id,
            "defer_when_busy": True,
        },
        requested_by_id=str(uuid.uuid4()),
        requested_by_role="super_admin",
        expected_deployment="local",
        expected_runner_id="runner-all-modes",
    )
    store.publish(ssh_uv_job["id"])
    ssh_uv_done = runner.poll_once()
    if planned:
        assert ssh_uv_done["status"] == "succeeded", ssh_uv_done["error"]
        assert ssh_uv_done["result"]["active_installation_id"] == ssh_uv_candidate_id
        assert ssh_uv_done["result"]["source_tree_sha256"] == v2_digest
        assert states.read(ssh_uv_candidate_id)["tracked_source"] == {
            "local_source": remote_v2,
            "source_tier": "third_party",
        }
    else:
        assert ssh_uv_done is not None and ssh_uv_done["status"] == "failed"
        assert "confirm_interruption" in ssh_uv_done["error"]
        assert plugins_api.get(ssh_uv_id).installation.status == "active"
    assert len(ssh_clients) == 2 and ssh_clients[1].closed is True
    assert ssh_creds[1] == {}

    runner._fixed_sample_runner = lambda iid, prev=None: (
        {
            "ok": False,
            "installation_id": iid,
            "liveness_ok": True,
            "fixed_sample_ok": False,
            "message": "remote candidate smoke failed",
        }
        if prev is not None
        else {
            "ok": True,
            "installation_id": iid,
            "liveness_ok": True,
            "fixed_sample_ok": True,
            "shape_count": 1,
        }
    )
    ssh_fail_art = f"ghcr.io/yoao-labs/rapidocr-ssh@sha256:{'e' * 64}"
    ssh_rb_job = store.reserve(
        action="update_inference_plugin",
        payload={
            "installation_id": ssh_cand_id,
            "expected_revision": plugins_api.get(ssh_cand_id).installation.revision,
            "candidate_image": ssh_fail_art,
            "cutover_strategy": "blue_green",
            "candidate_host_port": 18202,
            "is_ssh_managed": True,
            "remote_node_id": ssh_remote_node_id,
            "defer_when_busy": True,
        },
        requested_by_id=str(uuid.uuid4()),
        requested_by_role="super_admin",
        expected_deployment="local",
        expected_runner_id="runner-all-modes",
    )
    store.publish(ssh_rb_job["id"])
    ssh_rb_done = runner.poll_once()
    assert ssh_rb_done is not None and ssh_rb_done["status"] == "failed"
    assert ssh_rb_done["result"]["outcome"] == "rolled_back"
    assert ssh_rb_done["result"]["ssh_disconnected"] is True
    assert len(ssh_clients) == 3 and ssh_clients[2].closed is True
    assert ssh_creds[2] == {}

    crashed_job = store.reserve(
        action="update_inference_plugin",
        payload={
            "installation_id": ssh_cand_id,
            "expected_revision": plugins_api.get(ssh_cand_id).installation.revision,
            "candidate_image": f"ghcr.io/yoao-labs/rapidocr-ssh@sha256:{'9' * 64}",
            "cutover_strategy": "blue_green",
            "is_ssh_managed": True,
            "remote_node_id": ssh_remote_node_id,
        },
        requested_by_id=str(uuid.uuid4()),
        requested_by_role="super_admin",
        expected_deployment="local",
        expected_runner_id="runner-all-modes",
    )
    store.publish(crashed_job["id"])
    claimed = store.claim_next_job(deployment="local", runner_id="runner-all-modes")
    assert claimed is not None
    store.append_progress(
        job_id=claimed["id"],
        deployment="local",
        runner_id="runner-all-modes",
        phase="activating",
        message="simulating crash mid-cutover",
    )
    runner._write_update_job_ledger(
        claimed["id"],
        {
            "previous_installation_id": ssh_cand_id,
            "candidate_installation_id": str(uuid.uuid4()),
            "cutover_phase": "switching_routing",
        },
    )

    runner.recover()
    after_crash = store.read(f"{claimed['id']}.json")
    assert after_crash["status"] == "interrupted"
    assert after_crash["requires_inspection"] is True
    assert store.status()["available"] is False


def test_http_update_routes_shared_job_lock_confirmations_and_scheduled_auto_apply(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    cpu_id = uuid.uuid4()
    gpu_id = uuid.uuid4()
    ssh_id = uuid.uuid4()
    ssh_remote_node_id = uuid.uuid4()
    cpu_sample = _sample_installation(inst_id=cpu_id, version="1.0.0", digest_char="a")
    gpu_sample = _sample_installation(
        inst_id=gpu_id, version="1.0.0", digest_char="a", device="cuda"
    )
    ssh_sample = _sample_installation(inst_id=ssh_id, version="1.0.0", digest_char="a")

    store = PluginDeployJobStore(tmp_path / "queue")
    store.record_node_heartbeat(
        {
            "deployment": "local",
            "runner_id": "runner-local-1",
            "host_os": "linux",
            "host_arch": "amd64",
            "allowed_image_hosts": ["ghcr.io"],
            "docker_network": "yoao-plugins",
            "allowed_ports": [18100, 18101],
            "occupied_ports": [18100],
            "available_gpus": [
                {
                    "gpu_resource_id": "local/gpu-0",
                    "physical_gpu_uuid": "GPU-11111111-2222-3333-4444-555555555555",
                }
            ],
            "owned_installations": [str(cpu_id), str(gpu_id)],
            "ssh_targets": [],
        }
    )
    store.record_node_heartbeat(
        {
            "deployment": "ssh-gateway",
            "runner_id": "runner-ssh-1",
            "allowed_image_hosts": ["ghcr.io"],
            "docker_network": "yoao-plugins",
            "allowed_ports": [18200, 18201],
            "occupied_ports": [18200],
            "available_gpus": [],
            "owned_installations": [],
            "ssh_targets": [
                {
                    "installation_id": str(ssh_id),
                    "remote_node_id": str(ssh_remote_node_id),
                    "host_os": "linux",
                    "host_arch": "arm64",
                    "ssh_host": "10.20.0.15",
                    "ssh_port": 22,
                    "ssh_username": "yoao",
                    "expected_host_key_fingerprint": "SHA256:AbCdEfGhIjKlMnOpQrStUvWxYz0123456789abcdefg",
                    "auth_method": "private_key",
                    "runtime_mode": "container",
                    "host_port": 18200,
                }
            ],
        }
    )
    state_store = PluginUpdateStateStore(store.directory)
    art_b = f"ghcr.io/yoao-labs/rapidocr-cpu@sha256:{'b' * 64}"
    for iid in (cpu_id, gpu_id, ssh_id):
        state_store.write(
            str(iid),
            {
                "policy": "auto_compatible_idle",
                "tracked_image_ref": "ghcr.io/yoao-labs/rapidocr-cpu:v1",
                "upstream_version": "1.1.0",
                "upstream_artifact": art_b,
                "upstream_ui": None,
                "upstream_ui_digest": art_b.split("@", 1)[1],
            },
        )

    monkeypatch.setattr(deployments_api, "get_plugin_deploy_store", lambda: store)

    admin = IdentityActorFacts(
        id=uuid.uuid4(),
        name="Admin",
        email="admin@example.com",
        role=UserRole.SUPER_ADMIN,
        is_active=True,
    )
    fake_db = MagicMock()
    fake_db.commit = AsyncMock()
    fake_db.rollback = AsyncMock()
    fake_db.scalar = AsyncMock(return_value=0)
    app.dependency_overrides[get_current_user] = lambda: admin
    app.dependency_overrides[get_db] = lambda: fake_db

    by_id = {cpu_id: cpu_sample, gpu_id: gpu_sample, ssh_id: ssh_sample}
    fake_topology = MagicMock()
    fake_topology.list_plugin_installations = AsyncMock(
        return_value=[cpu_sample, gpu_sample, ssh_sample]
    )
    fake_topology.get_plugin_installation = AsyncMock(
        side_effect=lambda k: by_id.get(k)
    )
    fake_topology.registry_facts = AsyncMock(return_value=None)
    fake_topology.get_plugin_installation_evidence = AsyncMock(
        return_value={
            "observation": {
                "version": "1.0.0",
                "artifact": cpu_sample.installation.manifest.artifact,
            }
        }
    )

    try:
        with (
            patch(
                "app.services.inference_topology_data.InferenceTopologyData",
                return_value=fake_topology,
            ),
            patch(
                "app.services.plugin_catalog_sync.get_cached_official_plugin_catalog",
                return_value=MagicMock(items=[]),
            ),
            patch(
                "app.services.plugin_catalog_sync.sync_official_plugin_catalog",
                new=AsyncMock(
                    spec=deployments_api.sync_official_plugin_catalog
                    if hasattr(deployments_api, "sync_official_plugin_catalog")
                    else __import__(
                        "app.services.plugin_catalog_sync",
                        fromlist=["sync_official_plugin_catalog"],
                    ).sync_official_plugin_catalog,
                    return_value=MagicMock(items=[], warnings=[]),
                ),
            ),
            patch(
                "app.services.plugin_image_resolver.resolve_oci_image_reference",
                new=AsyncMock(
                    return_value={
                        "resolved_image": f"ghcr.io/yoao-labs/rapidocr-cpu@sha256:{'c' * 64}",
                        "version": "1.2.0",
                        "models": ["rapidocr-v4"],
                        "permissions": ["inference"],
                        "ui": None,
                    }
                ),
            ),
            patch(
                "app.api.v1.admin_plugin_deployments.AuditService.log",
                new=AsyncMock(),
            ),
            patch(
                "app.services.learning_registry_usage.registry_usage",
                new=AsyncMock(
                    return_value=SimpleNamespace(active_releases=0, frozen_executions=0)
                ),
            ),
            patch(
                "app.middleware.audit._enqueue_audit",
                return_value=True,
            ),
        ):
            client = TestClient(app)

            raw_submit = client.post(
                "/api/v1/admin/plugin-deployments/jobs",
                json={
                    "action": "update_inference_plugin",
                    "expected_deployment": "local",
                    "expected_runner_id": "runner-local-1",
                    "update_inference": {
                        "installation_id": str(cpu_id),
                        "expected_revision": 2,
                    },
                },
            )
            assert raw_submit.status_code == 422

            import asyncio as _aio

            with patch(
                "app.services.plugin_egress_settings.get_inference_security_profile",
                return_value="strict",
            ):
                strict_unconfirmed = client.post(
                    f"/api/v1/admin/plugin-deployments/updates/{cpu_id}/apply",
                    json={},
                )
                assert strict_unconfirmed.status_code == 422
                assert (
                    strict_unconfirmed.json()["detail"]["error_code"]
                    == "plugin_update_strict_approval_required"
                )
                _, strict_dispatched = _aio.run(
                    deployments_api.run_shared_plugin_update_check_and_auto_apply(
                        fake_db,
                        sync_catalog=True,
                        auto_apply_idle=True,
                        trigger="scheduled",
                    )
                )
                assert strict_dispatched == []

            with patch(
                "app.services.plugin_egress_settings.get_inference_security_profile",
                return_value="default",
            ):
                gpu_unconfirmed = client.post(
                    f"/api/v1/admin/plugin-deployments/updates/{gpu_id}/apply",
                    json={"confirm_interruption": False},
                )
                assert gpu_unconfirmed.status_code == 422
                assert (
                    gpu_unconfirmed.json()["detail"]["error_code"]
                    == "plugin_update_interruption_unconfirmed"
                )

                ssh_legacy_reauth = client.post(
                    f"/api/v1/admin/plugin-deployments/updates/{ssh_id}/apply",
                    json={
                        "ssh_reauth": {
                            "auth_method": "password",
                            "ssh_password": "one-time-secret-value",
                        }
                    },
                )
                assert ssh_legacy_reauth.status_code == 422

                with (
                    patch(
                        "app.services.remote_compute_nodes.get_remote_compute_node",
                        new=AsyncMock(return_value=None),
                    ),
                    patch(
                        "app.services.remote_compute_nodes.list_remote_compute_nodes",
                        new=AsyncMock(return_value=[]),
                    ),
                ):
                    ssh_unpaired = client.post(
                        f"/api/v1/admin/plugin-deployments/updates/{ssh_id}/apply",
                        json={},
                    )
                    assert ssh_unpaired.status_code == 409
                    assert (
                        ssh_unpaired.json()["detail"]["error_code"]
                        == "remote_node_not_paired"
                    )

                paired_node_doc = {
                    "id": str(ssh_remote_node_id),
                    "status": "paired",
                    "ssh_host": "10.20.0.15",
                    "ssh_port": 22,
                    "ssh_username": "yoao",
                    "host_key_fingerprint": "SHA256:AbCdEfGhIjKlMnOpQrStUvWxYz0123456789abcdefg",
                }
                with patch(
                    "app.services.remote_compute_nodes.get_remote_compute_node",
                    new=AsyncMock(return_value=paired_node_doc),
                ):
                    ssh_paired_apply = client.post(
                        f"/api/v1/admin/plugin-deployments/updates/{ssh_id}/apply",
                        json={},
                    )
                    assert ssh_paired_apply.status_code == 202
                    ssh_job_id = ssh_paired_apply.json()["id"]
                    assert ssh_paired_apply.json()["deployment"] == "ssh-gateway"
                    stored_ssh_job = store.read(f"{ssh_job_id}.json")
                    assert stored_ssh_job["payload"]["remote_node_id"] == str(
                        ssh_remote_node_id
                    )
                    for disk_file in store.directory.rglob("*"):
                        if disk_file.is_file():
                            text_on_disk = disk_file.read_text(encoding="utf-8")
                            assert "ssh_private_key" not in text_on_disk
                            assert "ssh_password" not in text_on_disk
                            assert "ephemeral_credential_id" not in text_on_disk

                items, dispatched = _aio.run(
                    deployments_api.run_shared_plugin_update_check_and_auto_apply(
                        fake_db,
                        sync_catalog=True,
                        auto_apply_idle=True,
                        trigger="scheduled",
                    )
                )
                assert len(dispatched) == 1
                scheduled_job_id = dispatched[0]["id"]
                assert dispatched[0]["request_summary"]["installation_id"] == str(
                    cpu_id
                )
                assert dispatched[0]["request_summary"]["trigger"] == "scheduled"
                stored_scheduled = store.read(f"{scheduled_job_id}.json")
                assert stored_scheduled is not None
                assert stored_scheduled["payload"]["installation_id"] == str(cpu_id)
                assert stored_scheduled["payload"]["trigger"] == "scheduled"
                assert (
                    stored_scheduled["payload"]["candidate_image"]
                    == f"ghcr.io/yoao-labs/rapidocr-cpu@sha256:{'c' * 64}"
                )

                dup_apply = client.post(
                    f"/api/v1/admin/plugin-deployments/updates/{cpu_id}/apply",
                    json={},
                )
                assert dup_apply.status_code == 202
                assert dup_apply.json()["id"] == scheduled_job_id

                st = client.get("/api/v1/admin/plugin-deployments/updates/status")
                assert st.status_code == 200
                cpu_st = next(
                    x for x in st.json()["items"] if x["installation_id"] == str(cpu_id)
                )
                assert cpu_st["active_job"]["id"] == scheduled_job_id
                assert cpu_st["active_job"]["trigger"] == "scheduled"

                successor = uuid.uuid4()
                by_id[successor] = _sample_installation(
                    inst_id=successor, version="1.2.0", digest_char="c"
                )
                fake_topology.list_plugin_installations.return_value = list(
                    by_id.values()
                )
                updates = "/api/v1/admin/plugin-deployments/updates"

                def statuses():
                    response = client.get(f"{updates}/status")
                    assert response.status_code == 200
                    return {
                        item["installation_id"]: item
                        for item in response.json()["items"]
                    }

                operation = {
                    "job_id": ssh_job_id,
                    "deployment": "ssh-gateway",
                    "runner_id": "runner-ssh-1",
                }
                pair = {
                    "job_id": ssh_job_id,
                    "previous_installation_id": str(ssh_id),
                    "candidate_installation_id": str(successor),
                }
                store.append_progress(
                    **operation,
                    status="failed",
                    message="lost response",
                    uncertain=True,
                    result={**pair, "outcome": "cutover_uncertain"},
                )
                store.reconcile_job(
                    **operation,
                    verified_clean=False,
                    message="manual retirement required",
                    result={
                        **pair,
                        "outcome": "cutover_committed",
                        "active_installation_id": str(successor),
                        "requires_inspection": True,
                    },
                )
                pending = statuses()[str(successor)]
                assert pending["active_job"]["phase"] == "requires_inspection"
                assert pending["last_result"] is None
                original = store.acknowledge(ssh_job_id)
                assert original["status"] == "failed"
                assert original["error"] == "lost response"
                store.delete_job(ssh_job_id)
                settled = statuses()
                assert settled[str(ssh_id)]["superseded_by_installation_id"] == str(
                    successor
                )
                assert settled[str(successor)]["last_result"]["status"] == "succeeded"
                assert settled[str(successor)]["last_result"]["job_id"] == ssh_job_id
                assert settled[str(successor)]["active_job"] is None
                assert (
                    client.put(
                        f"{updates}/{ssh_id}/policy", json={"policy": "pinned"}
                    ).status_code
                    == 422
                )

                ssh_sample = ssh_sample.model_copy(
                    update={
                        "installation": ssh_sample.installation.model_copy(
                            update={"status": "retired"}
                        )
                    }
                )
                by_id[ssh_id] = ssh_sample
                fake_topology.list_plugin_installations.return_value = list(
                    by_id.values()
                )
                retired = statuses()[str(ssh_id)]
                assert retired["can_platform_update"] is False
                assert retired["superseded_by_installation_id"] == str(successor)
                assert (
                    client.put(
                        f"{updates}/{ssh_id}/policy", json={"policy": "pinned"}
                    ).status_code
                    == 404
                )
                assert (
                    client.post(f"{updates}/{ssh_id}/apply", json={}).status_code == 404
                )
                assert state_store.read(str(ssh_id))["policy"] == "auto_compatible_idle"
    finally:
        app.dependency_overrides.pop(get_current_user, None)
        app.dependency_overrides.pop(get_db, None)


@pytest.mark.asyncio
async def test_postgres_fixed_sample_smoke_and_project_pool_cutover_migration(
    db_session,
    tmp_path,
    monkeypatch,
) -> None:
    from app.db.models.project import Project
    from app.db.models.user import User
    from app.services.inference_topology_data import InferenceTopologyData

    user = User(
        email=f"p4-{uuid.uuid4().hex[:8]}@example.com",
        password_hash="x",
        name="P4 Owner",
        role=UserRole.SUPER_ADMIN,
        is_active=True,
    )
    db_session.add(user)
    await db_session.flush()

    project = Project(
        display_id=f"P4-{uuid.uuid4().hex[:6].upper()}",
        name="P4 Real Cutover Project",
        type_label="目标检测",
        type_key="detection",
        data_type="image",
        owner_id=user.id,
        ai_enabled=True,
    )
    db_session.add(project)
    await db_session.flush()

    topo = InferenceTopologyData(db_session)
    old_id = uuid.uuid4()
    cand_id = uuid.uuid4()
    art_old = f"ghcr.io/yoao-labs/p4-cutover@sha256:{'1' * 64}"
    art_cand = f"ghcr.io/yoao-labs/p4-cutover@sha256:{'2' * 64}"
    cpu_res = PluginResourceBinding(logical_device="cpu")

    old_prep = await topo.prepare_plugin_installation(
        PreparePluginInstallation(
            installation_id=old_id,
            name="p4-cutover-v1",
            url=f"http://127.0.0.1:18301/{old_id.hex[:6]}",
            auth_token="o" * 40,
            manifest=PluginManifest.model_validate(
                _container_manifest_dict(version="1.0.0", artifact=art_old)
            ),
            resource=cpu_res,
        )
    )
    old_launch = PluginLaunchReceipt(
        installation_id=old_id,
        registry_id=old_prep.registry_id,
        artifact=art_old,
        image_id=f"sha256:{'3' * 64}",
        container_id="a" * 64,
        resource=cpu_res,
    )
    old_rec = await topo.command_plugin_installation(
        old_id,
        old_prep.installation.revision,
        "record_launch",
        old_launch.model_dump(mode="json"),
    )
    await topo.command_plugin_installation(
        old_id,
        old_rec.installation.revision,
        "activate",
        {
            **old_launch.model_dump(mode="json"),
            "endpoint": f"http://127.0.0.1:18301/{old_id.hex[:6]}",
            "boot_id": "boot-old-1",
            "control_epoch": None,
        },
    )

    identity = _pending_cutover_job(tmp_path, monkeypatch, old_id, cand_id, 3)
    from tests.test_plugin_ui_rpc_and_upgrades import _sample_ui, _valid_view

    cand_prep = await topo.prepare_plugin_installation(
        PreparePluginInstallation(
            installation_id=cand_id,
            name="p4-cutover-v2",
            url=f"http://127.0.0.1:18302/{cand_id.hex[:6]}",
            auth_token="n" * 40,
            manifest=PluginManifest.model_validate(
                {
                    **_container_manifest_dict(version="1.1.0", artifact=art_cand),
                    "ui": _sample_ui(),
                }
            ),
            resource=cpu_res,
        )
    )
    assert await identity.change_candidate(
        db_session, "reserve", cand_prep.installation.revision
    )
    cand_launch = PluginLaunchReceipt(
        installation_id=cand_id,
        registry_id=cand_prep.registry_id,
        artifact=art_cand,
        image_id=f"sha256:{'4' * 64}",
        container_id="b" * 64,
        resource=cpu_res,
    )
    cand_rec = await topo.command_plugin_installation(
        cand_id,
        cand_prep.installation.revision,
        "record_launch",
        cand_launch.model_dump(mode="json"),
    )
    await topo.command_plugin_installation(
        cand_id,
        cand_rec.installation.revision,
        "activate",
        {
            **cand_launch.model_dump(mode="json"),
            "endpoint": f"http://127.0.0.1:18302/{cand_id.hex[:6]}",
            "boot_id": "boot-cand-1",
            "control_epoch": None,
        },
    )

    old_pool = await topo.pool_for_registry(old_id)
    new_pool = await topo.pool_for_registry(cand_id)
    assert old_pool is not None and new_pool is not None
    from app.db.models.ml_backend_pool import MLBackendServicePool

    old_pool_row = await db_session.get(MLBackendServicePool, old_pool.id)
    new_pool_row = await db_session.get(MLBackendServicePool, new_pool.id)
    assert old_pool_row is not None and new_pool_row is not None
    old_pool_row.capability_fingerprint = "fp-v1"
    old_pool_row.capability_snapshot = {"models": ["rapidocr-v4"]}
    new_pool_row.capability_fingerprint = "fp-v2"
    new_pool_row.capability_snapshot = {"models": ["rapidocr-v4"]}
    await db_session.flush()
    await topo.patch_pool(old_pool.id, {"enabled": True})
    await topo.set_project_pool_enablement(
        project.id,
        old_pool.id,
        True,
        {"default_variants": {"lang": "zh"}},
    )
    project.ml_backend_pool_id = old_pool.id
    await db_session.flush()

    from app.config import settings
    from app.services.ml_backend import MLBackendService
    from app.services.ml_routing.authority import RoutingAuthority
    from app.services.plugin_rpc_proxy import list_project_plugin_ui_panels

    monkeypatch.setattr(settings, "yoao_edition", "personal")
    assert not new_pool.enabled
    await topo.patch_pool(new_pool.id, {"enabled": True})
    service = MLBackendService(db_session)
    assert not await service.is_enabled(project.id, cand_id)
    assert cand_id not in {
        row.id for row, _ in await service.list_available_for_project(project.id)
    }
    assert new_pool.id not in {
        pool.id
        for pool, _, _ in await service.list_pools_available_for_project(project.id)
    }

    assert (await list_project_plugin_ui_panels(db_session, project.id)).panels == []

    fake_ctrl = MagicMock()
    fake_ctrl.check_health = AsyncMock(return_value=True)
    fake_ctrl.plugin_ui_rpc = AsyncMock(
        side_effect=[
            {"view": {"protocol": "yoao-ui-view/v1", "nodes": [{"type": "unknown"}]}},
            {"view": _valid_view()},
        ]
    )
    bad_port = MagicMock()
    bad_port.execute = AsyncMock(
        return_value=SimpleNamespace(results=(SimpleNamespace(result="bad"),))
    )
    good_port = MagicMock()
    good_port.execute = AsyncMock(
        return_value=SimpleNamespace(
            results=(
                SimpleNamespace(
                    result=(
                        {
                            "type": "rectanglelabels",
                            "value": {
                                "x": 10,
                                "y": 10,
                                "width": 30,
                                "height": 12,
                                "rectanglelabels": ["text"],
                            },
                            "score": 0.95,
                        },
                    ),
                    score=0.95,
                    model_version="1.1.0",
                ),
            )
        )
    )

    from starlette.requests import Request

    request = Request(
        {"type": "http", "method": "POST", "path": "/runners/cutover", "headers": []}
    )
    monkeypatch.setattr(
        deployments_api, "_assert_runner_node_binding", AsyncMock(return_value=None)
    )
    with (
        patch(
            "app.services.inference_backend_control.backend_control_service",
            return_value=fake_ctrl,
        ),
        patch(
            "app.services.plugin_rpc_proxy.backend_control_service",
            return_value=fake_ctrl,
        ),
        patch(
            "app.services.storage.storage_service.client.put_object",
            side_effect=OSError,
        ),
    ):
        with patch(
            "app.services.inference_model_execution.candidate_trial_model_execution_port",
            return_value=bad_port,
        ):
            with pytest.raises(deployments_api.HTTPException) as bad_exc:
                await deployments_api.run_runner_installation_fixed_sample_smoke(
                    cand_id,
                    deployments_api.RunnerCandidateSmokeIn(
                        previous_installation_id=old_id
                    ),
                    request=request,
                    db=db_session,
                    _admin=IdentityActorFacts(
                        id=user.id,
                        name=user.name,
                        email=user.email,
                        role=UserRole.SUPER_ADMIN,
                        is_active=True,
                    ),
                )
            assert bad_exc.value.status_code == 422

        with patch(
            "app.services.inference_model_execution.candidate_trial_model_execution_port",
            return_value=good_port,
        ):
            actor = IdentityActorFacts(
                id=user.id,
                name=user.name,
                email=user.email,
                role=UserRole.SUPER_ADMIN,
                is_active=True,
            )
            smoke_args = deployments_api.RunnerCandidateSmokeIn(
                previous_installation_id=old_id
            )
            with pytest.raises(deployments_api.HTTPException) as invalid_ui:
                await deployments_api.run_runner_installation_fixed_sample_smoke(
                    cand_id, smoke_args, request=request, db=db_session, _admin=actor
                )
            assert (
                invalid_ui.value.detail["error_code"]
                == "plugin_candidate_ui_trial_failed"
            )
            assert not await service.is_enabled(project.id, cand_id)
            assert not await identity.change_candidate(db_session, "publish", 3)
            smoke_ok = await deployments_api.run_runner_installation_fixed_sample_smoke(
                cand_id, smoke_args, request=request, db=db_session, _admin=actor
            )
            assert not smoke_ok.ui_trial_skipped
            assert (
                await list_project_plugin_ui_panels(db_session, project.id)
            ).panels == []
            assert smoke_ok.ok is True
            assert smoke_ok.fixed_sample_ok is True
            assert smoke_ok.shape_count == 1
            sample = good_port.execute.await_args.args[0].task_inputs[0]["file_path"]
            header, encoded = sample.split(",", 1)
            assert header == "data:image/png;base64"
            with Image.open(BytesIO(base64.b64decode(encoded, validate=True))) as image:
                image.load()
                assert image.format == "PNG"

    monkeypatch.setattr(settings, "inference_routing_url", "http://routing.invalid")
    with patch.object(RoutingAuthority, "runtime_snapshot") as runtime:
        runtime.return_value = SimpleNamespace(registries=[])
        with pytest.raises(deployments_api.HTTPException) as missing:
            await deployments_api._inspect_installation_in_flight(db_session, old_id)
        assert missing.value.status_code == 503

        runtime.return_value = SimpleNamespace(
            registries=[SimpleNamespace(open_scopes=1)]
        )
        cut_busy = await deployments_api.cutover_runner_plugin_installation(
            deployments_api.RunnerCutoverIn(
                **identity.model_dump(),
                retire_previous_when_quiescent=False,
            ),
            request=request,
            db=db_session,
            admin=IdentityActorFacts(
                id=user.id,
                name=user.name,
                email=user.email,
                role=UserRole.SUPER_ADMIN,
                is_active=True,
            ),
        )
    assert cut_busy.migrated_project_ids == [str(project.id)]
    assert cut_busy.replaced_primary_bindings == 1
    assert cut_busy.previous_status == "active"

    assert await service.is_enabled(project.id, cand_id)
    assert not await service.is_enabled(project.id, old_id)
    panels = (await list_project_plugin_ui_panels(db_session, project.id)).panels
    assert [(panel.installation_id, panel.panel_id) for panel in panels] == [
        (cand_id, "inspect")
    ]

    new_assoc = await db_session.scalar(
        text(
            "SELECT enabled FROM public.project_ml_backend_pool "
            "WHERE project_id = :pid AND pool_id = :pool"
        ),
        {"pid": project.id, "pool": new_pool.id},
    )
    old_assoc = await db_session.scalar(
        text(
            "SELECT enabled FROM public.project_ml_backend_pool "
            "WHERE project_id = :pid AND pool_id = :pool"
        ),
        {"pid": project.id, "pool": old_pool.id},
    )
    primary_now = await db_session.scalar(
        text("SELECT ml_backend_pool_id FROM public.projects WHERE id = :pid"),
        {"pid": project.id},
    )
    assert new_assoc is True
    assert old_assoc is False
    assert primary_now == new_pool.id


@pytest.mark.parametrize("transport_mode", ["local", "auto_with_ops_dir", "http"])
def test_cli_local_auto_and_http_transports_enforce_real_control_endpoints(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
    transport_mode: str,
) -> None:
    import http.server
    import threading
    from urllib.parse import urlparse

    runner_mod = _load_runner_module()
    from yoao.plugin_deployment import (
        InspectedPluginImage,
        LocalPluginConfig,
        LocalPluginDeployment,
    )

    ops_dir = tmp_path / "ops"
    state_root = tmp_path / "state"
    state_root.mkdir(mode=0o700, exist_ok=True)
    token = "r1-runner-secret-token"
    token_file = tmp_path / "runner.token"
    token_file.write_text(token + "\n", encoding="utf-8")
    os.chmod(token_file, 0o600)

    store = PluginDeployJobStore(ops_dir)
    plugins_api = _InMemoryPluginsApi()
    art_a = f"ghcr.io/yoao-labs/rapidocr@sha256:{'a' * 64}"
    art_b = f"ghcr.io/yoao-labs/rapidocr@sha256:{'b' * 64}"
    manifests = {
        art_a: _container_manifest_dict(version="1.0.0", artifact=art_a, device="cpu"),
        art_b: _container_manifest_dict(version="1.1.0", artifact=art_b, device="cpu"),
    }
    present_images = {art_a, art_b}
    live_containers: dict[str, dict] = {}
    seq = {"n": 0}
    uninstall_calls: list[str] = []

    class FakeRuntime:
        def inspect_image(self, image: str):
            if image not in present_images:
                raise RuntimeError("image not cached")
            ch = "1" if image == art_a else "2"
            return SimpleNamespace(
                image_id=f"sha256:{ch * 64}",
                repo_digests=(image,),
                labels={
                    "io.yoao.plugin.manifest": _to_oci_manifest_label(manifests[image])
                },
            )

    class FakeDocker:
        def __init__(self) -> None:
            self.runtime = FakeRuntime()

        def inspect_image_metadata(self, image: str) -> InspectedPluginImage:
            info = self.runtime.inspect_image(image)
            return InspectedPluginImage(
                manifest=PluginManifest.model_validate(manifests[image]),
                image_id=info.image_id,
                qualification_command=None,
                prepare_assets_command=None,
            )

        def exists(self, container) -> bool:
            return container.name in live_containers

        def ensure_started(self, container) -> dict:
            seq["n"] += 1
            cid = f"{seq['n']:064x}"
            img_id = self.runtime.inspect_image(container.image).image_id
            rec = {
                "id": cid,
                "image_id": img_id,
                "started_at": f"2026-12-18T10:00:{seq['n']:02d}Z",
                "port": container.host_port,
            }
            live_containers[container.name] = rec
            return rec

        def verify_running(self, container) -> dict:
            if container.name not in live_containers:
                raise RuntimeError(f"container not running: {container.name}")
            return live_containers[container.name]

        def wait_ready(self, container, container_id: str) -> None:
            assert live_containers[container.name]["id"] == container_id

        def stop_and_remove(
            self, container, expected_id: str, expected_started_at: str | None
        ) -> None:
            rec = live_containers.get(container.name)
            if rec and rec["id"] == expected_id:
                uninstall_calls.append(container.name)
                live_containers.pop(container.name, None)

        def remove(
            self,
            container,
            *,
            expected_id: str | None = None,
            expected_image_id: str | None = None,
            expected_started_at: str | None = None,
        ) -> None:
            rec = live_containers.get(container.name)
            if rec and (expected_id is None or rec["id"] == expected_id):
                uninstall_calls.append(container.name)
                live_containers.pop(container.name, None)

        def create_candidate(self, container) -> dict:
            seq["n"] += 1
            cid = f"{seq['n']:064x}"
            img_id = self.runtime.inspect_image(container.image).image_id
            rec = {
                "id": cid,
                "image_id": img_id,
                "started_at": f"2026-12-18T10:05:{seq['n']:02d}Z",
                "port": container.host_port,
            }
            live_containers[container.name] = rec
            return rec

        def start_candidate(
            self, container, container_id: str, *, may_start: bool = True
        ) -> dict:
            return live_containers[container.name]

    fake_docker = FakeDocker()
    old_inst = _sample_installation(version="1.0.0", digest_char="a", device="cpu")
    old_inst = old_inst.model_copy(
        update={
            "installation": old_inst.installation.model_copy(
                update={
                    "manifest": PluginManifest.model_validate(manifests[art_a]),
                    "status": "prepared",
                    "revision": 1,
                }
            )
        }
    )
    old_dir = state_root / f"inst-{old_inst.installation.installation_id.hex[:12]}"
    old_dir.mkdir(mode=0o700, parents=True, exist_ok=True)
    old_cfg = LocalPluginConfig(
        name="rapidocr-prod",
        url="http://127.0.0.1:18100",
        manifest=PluginManifest.model_validate(manifests[art_a]),
        network="yoao-plugins",
        host_port=18100,
        container_port=8000,
        cpus=2.0,
        gpu_verify_keyring={},
        image_hosts=["ghcr.io"],
    )
    old_id_holder: dict[str, str] = {"id": ""}

    control_state: dict[str, object] = {
        "in_flight": {},
        "smoke_mode": "ok",
        "cutover_mode": "ok",
        "calls": [],
        "migrated_to": None,
    }

    class _ControlHandler(http.server.BaseHTTPRequestHandler):
        def log_message(self, format: str, *args: object) -> None:
            return

        def _send_json(self, code: int, payload: dict) -> None:
            body = json.dumps(payload).encode("utf-8")
            self.send_response(code)
            self.send_header("Content-Type", "application/json")
            self.send_header("Content-Length", str(len(body)))
            self.end_headers()
            self.wfile.write(body)

        def _check_auth(self) -> bool:
            if self.headers.get("Authorization") != f"Bearer {token}":
                self._send_json(401, {"detail": "unauthorized"})
                return False
            return True

        def _read_json(self) -> dict:
            length = int(self.headers.get("Content-Length") or "0")
            if length <= 0:
                return {}
            return json.loads(self.rfile.read(length).decode("utf-8"))

        def do_GET(self) -> None:
            if not self._check_auth():
                return
            parsed = urlparse(self.path)
            path = parsed.path
            if path == "/api/v1/admin/plugin-deployments/runners/pending-inspection":
                self._send_json(200, {"jobs": []})
                return
            if path.endswith("/in-flight"):
                inst_id = path.split("/")[-2]
                control_state["calls"].append(("in_flight", inst_id))  # type: ignore[union-attr]
                cnt = int(control_state["in_flight"].get(inst_id, 0))  # type: ignore[union-attr]
                self._send_json(
                    200,
                    {
                        "installation_id": inst_id,
                        "registry_id": inst_id,
                        "status": plugins_api.get(inst_id).installation.status,
                        "revision": plugins_api.get(inst_id).installation.revision,
                        "idle": cnt == 0,
                        "in_flight_jobs": cnt,
                    },
                )
                return
            if path.endswith("/retirement-check"):
                inst_id = path.split("/")[-2]
                control_state["calls"].append(("retirement_check", inst_id))  # type: ignore[union-attr]
                cnt = int(control_state["in_flight"].get(inst_id, 0))  # type: ignore[union-attr]
                if cnt > 0:
                    self._send_json(
                        409, {"detail": {"error_code": "plugin_installation_in_use"}}
                    )
                    return
                self._send_json(
                    200,
                    {
                        "eligible": True,
                        "installation_id": inst_id,
                        "registry_id": inst_id,
                    },
                )
                return
            self._send_json(404, {"detail": "not found"})

        def do_POST(self) -> None:
            if not self._check_auth():
                return
            path = urlparse(self.path).path
            body = self._read_json()
            if path == "/api/v1/admin/plugin-deployments/runners/heartbeat":
                store.record_node_heartbeat(
                    dict(body),
                    recover=bool(body.get("recover")),
                    acknowledge_jobs=body.get("acknowledge_jobs") or (),
                )
                self._send_json(200, {"ok": True})
                return
            if path == "/api/v1/admin/plugin-deployments/runners/claim":
                claimed = store.claim_next_job(
                    deployment=str(body["deployment"]),
                    runner_id=str(body["runner_id"]),
                )
                self._send_json(200, {"job": claimed})
                return
            if path == "/api/v1/admin/plugin-bundles/runners/claim":
                self._send_json(200, {"job": None})
                return
            if "/runners/jobs/" in path and path.endswith("/progress"):
                job_id = path.split("/")[-2]
                updated = store.append_progress(
                    job_id=job_id,
                    deployment=str(body["deployment"]),
                    runner_id=str(body["runner_id"]),
                    phase=body.get("phase"),
                    message=body.get("message"),
                    kind=str(body.get("kind") or "info"),
                    status=body.get("status"),
                    result=body.get("result"),
                    error=body.get("error"),
                    uncertain=bool(body.get("uncertain", False)),
                    log_lines=body.get("log_lines") or (),
                )
                self._send_json(200, updated)
                return
            if path.endswith("/fixed-sample-smoke"):
                inst_id = path.split("/")[-2]
                control_state["calls"].append(("smoke", inst_id))  # type: ignore[union-attr]
                if (
                    control_state["smoke_mode"] == "candidate_fail_health_only"
                    and inst_id != old_id_holder["id"]
                ):
                    self._send_json(
                        200,
                        {
                            "ok": False,
                            "installation_id": inst_id,
                            "liveness_ok": True,
                            "fixed_sample_ok": False,
                            "message": "候选仅通过健康检查，固定样本推理失败",
                        },
                    )
                    return
                self._send_json(
                    200,
                    {
                        "ok": True,
                        "installation_id": inst_id,
                        "liveness_ok": True,
                        "fixed_sample_ok": True,
                        "shape_count": 2,
                    },
                )
                return
            if path.endswith("/cutover-abandon"):
                self._send_json(
                    200,
                    {
                        **body,
                        "committed": False,
                        "abandoned": True,
                        "evidence_consistent": True,
                        "candidate_referenced_project_ids": [],
                        "previous_referenced_project_ids": ["proj-r1"],
                    },
                )
                return
            if path == "/api/v1/admin/plugin-deployments/runners/installations/cutover":
                prev_id = str(body["previous_installation_id"])
                cand_id = str(body["candidate_installation_id"])
                control_state["calls"].append(("cutover", prev_id, cand_id))  # type: ignore[union-attr]
                if control_state["cutover_mode"] == "reject":
                    self._send_json(
                        409,
                        {
                            "detail": {
                                "error_code": "cutover_rejected",
                                "message": "控制端拒绝切流",
                            }
                        },
                    )
                    return
                retire_prev = bool(body.get("retire_previous_when_quiescent"))
                cur_prev = plugins_api.get(prev_id)
                idle_now = int(control_state["in_flight"].get(prev_id, 0)) == 0  # type: ignore[union-attr]
                if (
                    retire_prev or idle_now
                ) and cur_prev.installation.status == "active":
                    cur_prev = plugins_api.disable(
                        prev_id, cur_prev.installation.revision
                    )
                control_state["migrated_to"] = cand_id
                self._send_json(
                    200,
                    {
                        "job_id": body["job_id"],
                        "previous_installation_id": prev_id,
                        "candidate_installation_id": cand_id,
                        "migrated_project_ids": ["proj-r1"],
                        "replaced_primary_bindings": 1,
                        "previous_status": cur_prev.installation.status,
                        "previous_revision": cur_prev.installation.revision,
                        "previous_retired": False,
                    },
                )
                return
            self._send_json(404, {"detail": "not found"})

    server = http.server.ThreadingHTTPServer(("127.0.0.1", 0), _ControlHandler)
    thread = threading.Thread(target=server.serve_forever, daemon=True)
    thread.start()
    base_url = f"http://127.0.0.1:{server.server_port}"

    old_dep = LocalPluginDeployment(plugins_api, base_url, old_dir, docker=fake_docker)
    old_dep.prepare(old_cfg)
    old_active = old_dep.install(qualify=False)
    old_id = str(old_active.installation.installation_id)
    old_id_holder["id"] = old_id
    control_state["in_flight"] = {old_id: 2}

    orig_init = runner_mod.PluginDeployerRunner.__init__
    created_transports: list[str] = []

    def _patched_init(self, *args, **kwargs):
        kwargs["runtime"] = fake_docker.runtime
        kwargs["deployment_factory"] = lambda sd: LocalPluginDeployment(
            plugins_api, base_url, sd, docker=fake_docker
        )
        kwargs["image_puller"] = lambda img, on_log=None: present_images.add(img)
        kwargs["port_prober"] = lambda ports: sorted(
            {rec["port"] for rec in live_containers.values() if rec["port"] in ports}
        )
        kwargs["endpoint_prober"] = lambda port, tok: (
            {
                "ready": True,
                "weights_ready": True,
                "device": "cpu",
                "gpu_info": {},
                "models": [{"id": "rapidocr-v4", "task": "ocr", "ready": True}],
            },
            {"models": [{"id": "rapidocr-v4", "task": "ocr", "ready": True}]},
        )
        kwargs["runner_id"] = "runner-r1-cli"
        assert kwargs.get("in_flight_checker") is None
        assert kwargs.get("fixed_sample_runner") is None
        assert kwargs.get("cutover_executor") is None
        orig_init(self, *args, **kwargs)
        created_transports.append(getattr(self.transport, "transport_kind", "unknown"))

    monkeypatch.setattr(runner_mod.PluginDeployerRunner, "__init__", _patched_init)
    monkeypatch.setattr(
        runner_mod,
        "_build_api_client",
        lambda _url, _tok: SimpleNamespace(plugins=plugins_api),
    )
    import yoao_host

    monkeypatch.setattr(
        yoao_host,
        "verify_plugin_deployer_preflight",
        lambda **_kw: {"ok": True},
    )

    stop_event = threading.Event()
    orig_run_forever = runner_mod.PluginDeployerRunner.run_forever

    def _run_forever_stoppable(
        self, *, poll_interval: float = 2.0, stop_event_arg=None
    ):
        orig_run_forever(self, poll_interval=0.02, stop_event=stop_event)

    monkeypatch.setattr(
        runner_mod.PluginDeployerRunner, "run_forever", _run_forever_stoppable
    )

    cli_errors: list[BaseException] = []

    def _run_cli_daemon() -> None:
        argv = [
            "--deployment-name",
            "local",
            "--api-url",
            base_url,
            "--token-file",
            str(token_file),
            "--state-root",
            str(state_root),
            "--allowed-image-hosts",
            "ghcr.io",
            "--docker-network",
            "yoao-plugins",
            "--allowed-ports",
            "18100-18102",
            "--poll-interval",
            "0.02",
        ]
        if transport_mode == "local":
            argv.extend(["--transport", "local", "--operations-dir", str(ops_dir)])
        elif transport_mode == "auto_with_ops_dir":
            argv.extend(["--transport", "auto", "--operations-dir", str(ops_dir)])
        else:
            argv.extend(["--transport", "http"])
        try:
            with patch.dict(os.environ):
                rc = runner_mod.main(argv)
            assert rc == 0
        except BaseException as exc:
            cli_errors.append(exc)

    def _wait_for_node_online() -> None:
        import time

        deadline = time.monotonic() + 10.0
        while time.monotonic() < deadline:
            if cli_errors:
                raise cli_errors[0]
            if store.heartbeat("local") is not None:
                return
            time.sleep(0.02)
        raise AssertionError("CLI runner did not publish heartbeat in time")

    def _wait_for_job_terminal(jid: str) -> dict:
        import time

        deadline = time.monotonic() + 10.0
        while time.monotonic() < deadline:
            if cli_errors:
                raise cli_errors[0]
            found = next((j for j in store.jobs() if j["id"] == jid), None)
            if found is not None and found["status"] in {
                "succeeded",
                "failed",
                "interrupted",
            }:
                return found
            time.sleep(0.02)
        raise AssertionError(f"CLI runner did not complete job {jid} in time")

    def _enqueue_update(*, defer_when_busy: bool) -> str:
        j = store.reserve(
            action="update_inference_plugin",
            payload={
                "installation_id": old_id,
                "expected_revision": plugins_api.get(old_id).installation.revision,
                "candidate_image": art_b,
                "cutover_strategy": "blue_green",
                "defer_when_busy": defer_when_busy,
            },
            requested_by_id=str(uuid.uuid4()),
            requested_by_role="super_admin",
            expected_deployment="local",
            expected_runner_id="runner-r1-cli",
        )
        store.publish(j["id"])
        return str(j["id"])

    cli_thread = threading.Thread(target=_run_cli_daemon, daemon=True)
    cli_thread.start()
    try:
        _wait_for_node_online()

        job1 = _enqueue_update(defer_when_busy=True)
        res1 = _wait_for_job_terminal(job1)
        assert res1["status"] == "succeeded"
        assert res1["result"]["outcome"] == "deferred_busy"
        assert ("in_flight", old_id) in control_state["calls"]  # type: ignore[operator]
        assert not any(c[0] in {"smoke", "cutover"} for c in control_state["calls"])  # type: ignore[union-attr]
        assert f"yoao-plugin-{old_id}" in live_containers
        assert uninstall_calls.count(f"yoao-plugin-{old_id}") == 0

        control_state["in_flight"] = {old_id: 0}
        control_state["smoke_mode"] = "candidate_fail_health_only"
        control_state["calls"] = []
        job2 = _enqueue_update(defer_when_busy=False)
        res2 = _wait_for_job_terminal(job2)
        assert res2["status"] == "failed"
        assert res2["result"]["outcome"] == "rolled_back"
        assert not any(c[0] == "cutover" for c in control_state["calls"])  # type: ignore[union-attr]
        assert f"yoao-plugin-{old_id}" in live_containers
        assert uninstall_calls.count(f"yoao-plugin-{old_id}") == 0

        control_state["smoke_mode"] = "ok"
        control_state["cutover_mode"] = "reject"
        control_state["calls"] = []
        job3 = _enqueue_update(defer_when_busy=False)
        res3 = _wait_for_job_terminal(job3)
        assert res3["status"] == "failed"
        assert res3["result"]["outcome"] == "rolled_back"
        assert any(c[0] == "cutover" for c in control_state["calls"])  # type: ignore[union-attr]
        assert f"yoao-plugin-{old_id}" in live_containers
        assert uninstall_calls.count(f"yoao-plugin-{old_id}") == 0

        control_state["cutover_mode"] = "ok"
        control_state["calls"] = []
        job4 = _enqueue_update(defer_when_busy=False)
        res4 = _wait_for_job_terminal(job4)
        assert res4["status"] == "succeeded"
        assert res4["result"]["outcome"] == "succeeded"
        cand_id = res4["result"]["candidate_installation_id"]
        assert cand_id and cand_id != old_id
        assert control_state["migrated_to"] == cand_id
        assert f"yoao-plugin-{cand_id}" in live_containers
        assert uninstall_calls.count(f"yoao-plugin-{old_id}") == 1

        expected_kind = "http" if transport_mode == "http" else "local"
        assert created_transports and all(
            k == expected_kind for k in created_transports
        )
    finally:
        stop_event.set()
        cli_thread.join(timeout=5.0)
        server.shutdown()
        server.server_close()


def test_local_transport_fails_closed_on_missing_credentials_unreachable_or_incomplete_control_responses(
    tmp_path: Path,
) -> None:
    import httpx

    runner_mod = _load_runner_module()
    store = PluginDeployJobStore(tmp_path / "ops")

    bare_transport = runner_mod.LocalFileJobTransport(store)
    inst_a = str(uuid.uuid4())
    inst_b = str(uuid.uuid4())
    for fn in (
        lambda: bare_transport.check_retirement_eligibility(installation_id=inst_a),
        lambda: bare_transport.check_installation_in_flight(installation_id=inst_a),
        lambda: bare_transport.run_candidate_fixed_sample_smoke(
            installation_id=inst_b, previous_installation_id=inst_a
        ),
        lambda: bare_transport.cutover_plugin_installation(
            job_id=str(uuid.uuid4()),
            previous_installation_id=inst_a,
            candidate_installation_id=inst_b,
            retire_previous_when_quiescent=False,
        ),
    ):
        with pytest.raises(runner_mod.DeployerRunnerError):
            fn()

    def _incomplete_handler(request: httpx.Request) -> httpx.Response:
        if request.url.path.endswith("/retirement-check"):
            return httpx.Response(200, json={"installation_id": inst_a})
        if request.url.path.endswith("/in-flight"):
            return httpx.Response(
                200, json={"installation_id": inst_a, "in_flight_jobs": 0}
            )
        if request.url.path.endswith("/fixed-sample-smoke"):
            return httpx.Response(200, json={"installation_id": inst_b, "ok": True})
        if request.url.path.endswith("/cutover"):
            return httpx.Response(200, json={"previous_installation_id": inst_a})
        return httpx.Response(503, json={"detail": "unavailable"})

    incomplete_client = httpx.Client(
        base_url="http://control.local",
        transport=httpx.MockTransport(_incomplete_handler),
    )
    incomplete_transport = runner_mod.LocalFileJobTransport(
        store,
        api_url="http://control.local",
        api_token="tok",
        http_client=incomplete_client,
    )
    try:
        with pytest.raises(runner_mod.DeployerRunnerError):
            incomplete_transport.check_retirement_eligibility(installation_id=inst_a)
        with pytest.raises(runner_mod.DeployerRunnerError):
            incomplete_transport.check_installation_in_flight(installation_id=inst_a)
        with pytest.raises(runner_mod.DeployerRunnerError):
            incomplete_transport.run_candidate_fixed_sample_smoke(
                installation_id=inst_b, previous_installation_id=inst_a
            )
        with pytest.raises(runner_mod.DeployerRunnerError):
            incomplete_transport.cutover_plugin_installation(
                job_id=str(uuid.uuid4()),
                previous_installation_id=inst_a,
                candidate_installation_id=inst_b,
                retire_previous_when_quiescent=False,
            )
    finally:
        incomplete_client.close()

    def _unreachable_handler(request: httpx.Request) -> httpx.Response:
        raise httpx.ConnectError("connection refused", request=request)

    unreachable_client = httpx.Client(
        base_url="http://control.local",
        transport=httpx.MockTransport(_unreachable_handler),
    )
    unreachable_transport = runner_mod.LocalFileJobTransport(
        store,
        api_url="http://control.local",
        api_token="tok",
        http_client=unreachable_client,
    )
    try:
        with pytest.raises(runner_mod.DeployerRunnerError):
            unreachable_transport.check_installation_in_flight(installation_id=inst_a)
    finally:
        unreachable_client.close()


def test_runner_lost_cutover_response_reconciles_committed_uncommitted_and_inconsistent_states(
    tmp_path: Path,
) -> None:
    import httpx

    runner_mod = _load_runner_module()
    from yoao.plugin_deployment import (
        InspectedPluginImage,
        LocalPluginConfig,
        LocalPluginDeployment,
    )

    def _run_scenario(mode: str):
        case_dir = tmp_path / mode
        ops_dir = case_dir / "ops"
        state_root = case_dir / "state"
        state_root.mkdir(mode=0o700, parents=True, exist_ok=True)
        store = PluginDeployJobStore(ops_dir)
        plugins_api = _InMemoryPluginsApi()
        art_a = f"ghcr.io/yoao-labs/rapidocr@sha256:{'a' * 64}"
        art_b = f"ghcr.io/yoao-labs/rapidocr@sha256:{'b' * 64}"
        manifests = {
            art_a: _container_manifest_dict(
                version="1.0.0", artifact=art_a, device="cpu"
            ),
            art_b: _container_manifest_dict(
                version="1.1.0", artifact=art_b, device="cpu"
            ),
        }
        present_images = {art_a, art_b}
        live_containers: dict[str, dict] = {}
        seq = {"n": 0}
        removed: list[str] = []

        class FakeRuntime:
            def inspect_image(self, image: str):
                ch = "1" if image == art_a else "2"
                return SimpleNamespace(
                    image_id=f"sha256:{ch * 64}",
                    repo_digests=(image,),
                    labels={
                        "io.yoao.plugin.manifest": _to_oci_manifest_label(
                            manifests[image]
                        )
                    },
                )

        class FakeDocker:
            def __init__(self) -> None:
                self.runtime = FakeRuntime()

            def inspect_image_metadata(self, image: str) -> InspectedPluginImage:
                info = self.runtime.inspect_image(image)
                return InspectedPluginImage(
                    manifest=PluginManifest.model_validate(manifests[image]),
                    image_id=info.image_id,
                    qualification_command=None,
                    prepare_assets_command=None,
                )

            def exists(self, container) -> bool:
                return container.name in live_containers

            def ensure_started(self, container) -> dict:
                seq["n"] += 1
                rec = {
                    "id": f"{seq['n']:064x}",
                    "image_id": self.runtime.inspect_image(container.image).image_id,
                    "started_at": f"2026-12-18T10:00:{seq['n']:02d}Z",
                    "port": container.host_port,
                }
                live_containers[container.name] = rec
                return rec

            def verify_running(self, container) -> dict:
                return live_containers[container.name]

            def wait_ready(self, container, container_id: str) -> None:
                assert live_containers[container.name]["id"] == container_id

            def stop_and_remove(
                self, container, expected_id: str, expected_started_at: str | None
            ) -> None:
                rec = live_containers.get(container.name)
                if rec and rec["id"] == expected_id:
                    removed.append(container.name)
                    live_containers.pop(container.name, None)

            def remove(self, container, **kw) -> None:
                if container.name in live_containers:
                    removed.append(container.name)
                    live_containers.pop(container.name, None)

            def create_candidate(self, container) -> dict:
                return self.ensure_started(container)

            def start_candidate(
                self, container, container_id: str, *, may_start: bool = True
            ) -> dict:
                return live_containers[container.name]

        fake_docker = FakeDocker()
        old_dir = state_root / "inst-old"
        old_dir.mkdir(mode=0o700, parents=True, exist_ok=True)
        old_cfg = LocalPluginConfig(
            name="rapidocr-r2",
            url="http://127.0.0.1:18100",
            manifest=PluginManifest.model_validate(manifests[art_a]),
            network="yoao-plugins",
            host_port=18100,
            container_port=8000,
            cpus=2.0,
            gpu_verify_keyring={},
            image_hosts=["ghcr.io"],
        )
        old_dep = LocalPluginDeployment(
            plugins_api, "http://127.0.0.1:8000", old_dir, docker=fake_docker
        )
        old_dep.prepare(old_cfg)
        old_active = old_dep.install(qualify=False)
        old_id = str(old_active.installation.installation_id)
        seen_cutover_payloads: list[dict] = []

        def _handler(request: httpx.Request) -> httpx.Response:
            path = request.url.path
            if path.endswith("/in-flight"):
                iid = path.split("/")[-2]
                return httpx.Response(
                    200,
                    json={"installation_id": iid, "idle": True, "in_flight_jobs": 0},
                )
            if path.endswith("/fixed-sample-smoke"):
                iid = path.split("/")[-2]
                return httpx.Response(
                    200,
                    json={
                        "ok": True,
                        "installation_id": iid,
                        "liveness_ok": True,
                        "fixed_sample_ok": True,
                        "shape_count": 2,
                    },
                )
            if path.endswith("/retirement-check"):
                iid = path.split("/")[-2]
                return httpx.Response(
                    200, json={"eligible": True, "installation_id": iid}
                )
            if path == "/api/v1/admin/plugin-deployments/runners/installations/cutover":
                body = json.loads(request.content.decode("utf-8"))
                seen_cutover_payloads.append(body)
                if mode == "crash":
                    raise SystemExit("runner stopped before receiving a response")
                raise httpx.ReadTimeout(
                    "connection dropped after commit", request=request
                )
            if path.endswith("/cutover-abandon"):
                identity = json.loads(request.content)
                prev_q = identity["previous_installation_id"]
                cand_q = identity["candidate_installation_id"]
                job_q = identity["job_id"]
                if mode in {"committed", "wrong_pair", "restart", "crash"}:
                    if mode == "restart" and not store.pending_inspection_jobs(
                        deployment="local"
                    ):
                        raise httpx.ReadTimeout("status timeout", request=request)
                    if mode in {"restart", "crash"}:
                        current = plugins_api.get(prev_q)
                        revision = plugins_api.disable(
                            prev_q, current.installation.revision
                        ).installation.revision
                    else:
                        revision = 3
                    return httpx.Response(
                        200,
                        json={
                            **identity,
                            "abandoned": False,
                            "committed": True,
                            "evidence_consistent": True,
                            "previous_status": "disabled",
                            "previous_revision": revision,
                            "cutover_result": {
                                "previous_installation_id": prev_q,
                                "candidate_installation_id": prev_q
                                if mode == "wrong_pair"
                                else cand_q,
                                "migrated_project_ids": ["proj-r2"],
                                "replaced_primary_bindings": 1,
                                "previous_status": "disabled",
                                "previous_revision": revision,
                                "previous_retired": False,
                                "job_id": job_q,
                                "already_committed": True,
                            },
                            "candidate_referenced_project_ids": ["proj-r2"],
                            "previous_referenced_project_ids": [],
                        },
                    )
                if mode in {"uncommitted", "no_decision"}:
                    return httpx.Response(
                        200,
                        json={
                            **identity,
                            "abandoned": mode == "uncommitted",
                            "committed": False,
                            "evidence_consistent": True,
                            "cutover_result": None,
                            "candidate_referenced_project_ids": [],
                            "previous_referenced_project_ids": ["proj-r2"],
                        },
                    )
                if mode == "inconsistent":
                    return httpx.Response(
                        200,
                        json={
                            **identity,
                            "abandoned": False,
                            "committed": False,
                            "evidence_consistent": False,
                            "cutover_result": None,
                            "candidate_referenced_project_ids": ["proj-r2"],
                            "previous_referenced_project_ids": [],
                        },
                    )
                raise httpx.ConnectError("control plane unreachable", request=request)
            return httpx.Response(404, json={"detail": "not found"})

        client = httpx.Client(
            base_url="http://127.0.0.1:8000",
            transport=httpx.MockTransport(_handler),
        )
        runner = runner_mod.PluginDeployerRunner(
            deployment="local",
            api_url="http://127.0.0.1:8000",
            store=store,
            transport=runner_mod.LocalFileJobTransport(
                store,
                api_url="http://127.0.0.1:8000",
                api_token="tok-r2",
                http_client=client,
            ),
            state_root=state_root,
            allowed_image_hosts=["ghcr.io"],
            docker_network="yoao-plugins",
            allowed_ports=[18100, 18101],
            api_client=SimpleNamespace(plugins=plugins_api),
            runtime=fake_docker.runtime,
            deployment_factory=lambda sd: LocalPluginDeployment(
                plugins_api, "http://127.0.0.1:8000", sd, docker=fake_docker
            ),
            image_puller=lambda img, on_log=None: present_images.add(img),
            port_prober=lambda ports: sorted(
                {
                    rec["port"]
                    for rec in live_containers.values()
                    if rec["port"] in ports
                }
            ),
            endpoint_prober=lambda port, tok: (
                {
                    "ready": True,
                    "weights_ready": True,
                    "device": "cpu",
                    "gpu_info": {},
                    "models": [{"id": "rapidocr-v4", "task": "ocr", "ready": True}],
                },
                {"models": [{"id": "rapidocr-v4", "task": "ocr", "ready": True}]},
            ),
            runner_id=f"runner-r2-{mode}",
        )
        runner.write_heartbeat()
        job = store.reserve(
            action="update_inference_plugin",
            payload={
                "installation_id": old_id,
                "expected_revision": old_active.installation.revision,
                "candidate_image": art_b,
                "cutover_strategy": "blue_green",
                "defer_when_busy": False,
            },
            requested_by_id=str(uuid.uuid4()),
            requested_by_role="super_admin",
            expected_deployment="local",
            expected_runner_id=f"runner-r2-{mode}",
        )
        store.publish(job["id"])
        if mode == "crash":
            with pytest.raises(SystemExit):
                runner.poll_once()
            done = store.append_progress(
                job_id=job["id"],
                runner_id=f"runner-r2-{mode}",
                deployment="local",
                phase="pulling",
                message="delayed image progress",
            )
            assert done["result"]["outcome"] == "switching_routing"
        else:
            done = runner.poll_once()
        return (
            done,
            old_id,
            live_containers,
            removed,
            state_root,
            runner,
            store,
            client,
            seen_cutover_payloads,
        )

    done_a, old_a, live_a, removed_a, root_a, _r_a, _s_a, cli_a, payloads_a = (
        _run_scenario("committed")
    )
    try:
        assert done_a is not None and done_a["status"] == "succeeded"
        cand_a = done_a["result"]["candidate_installation_id"]
        assert cand_a and cand_a != old_a
        assert f"yoao-plugin-{cand_a}" in live_a
        assert f"yoao-plugin-{old_a}" in removed_a
        assert len(payloads_a) == 1 and payloads_a[0]["job_id"] == done_a["id"]
    finally:
        cli_a.close()

    done_b, old_b, live_b, removed_b, root_b, _r_b, _s_b, cli_b, _p_b = _run_scenario(
        "uncommitted"
    )
    try:
        assert done_b is not None and done_b["status"] == "failed"
        assert done_b["result"]["outcome"] == "rolled_back"
        assert f"yoao-plugin-{old_b}" in live_b
        assert f"yoao-plugin-{old_b}" not in removed_b
        cand_b = done_b["result"]["candidate_installation_id"]
        assert f"yoao-plugin-{cand_b}" not in live_b
    finally:
        cli_b.close()

    for mode in ("no_decision", "wrong_pair", "restart", "crash"):
        done, old, live, removed, root, runner, store, client, attempts = _run_scenario(
            mode
        )
        try:
            assert len(live) == 2 and removed == []
            if mode != "crash":
                assert done["requires_inspection"]
            job_id = done["id"]
            with pytest.raises(DeployerConflict):
                store.acknowledge(job_id)
            runner.recover()
            recovered = store.read(f"{job_id}.json")
            assert len(attempts) == 1
            if mode in {"restart", "crash"}:
                assert recovered["status"] == "succeeded", recovered["events"][-1]
                assert recovered["requires_inspection"] is False
                assert (
                    recovered["result"]["active_installation_id"]
                    == attempts[0]["candidate_installation_id"]
                )
                assert removed == [f"yoao-plugin-{old}"]
                assert not (root / "update-jobs" / f"{job_id}.json").exists()
            else:
                assert (
                    recovered["requires_inspection"]
                    and len(live) == 2
                    and removed == []
                )
                for action in ("update_inference_plugin", "retire_inference_container"):
                    with pytest.raises(DeployerConflict):
                        store.reserve(
                            action=action,
                            payload={
                                "installation_id": old,
                                **(
                                    {
                                        "candidate_image": f"ghcr.io/yoao-labs/rapidocr@sha256:{'b' * 64}"
                                    }
                                    if action == "update_inference_plugin"
                                    else {}
                                ),
                            },
                            requested_by_id=str(uuid.uuid4()),
                            requested_by_role="super_admin",
                            expected_deployment="local",
                            expected_runner_id=f"runner-r2-{mode}",
                        )
        finally:
            client.close()

    done_c, old_c, live_c, removed_c, root_c, runner_c, store_c, cli_c, _p_c = (
        _run_scenario("inconsistent")
    )
    try:
        assert done_c is not None and done_c["status"] == "failed"
        assert done_c["result"]["outcome"] == "cutover_uncertain"
        assert done_c["requires_inspection"] is True
        cand_c = done_c["result"]["candidate_installation_id"]
        assert f"yoao-plugin-{old_c}" in live_c
        assert f"yoao-plugin-{cand_c}" in live_c
        assert removed_c == []
        ledger_c = root_c / "update-jobs" / f"{done_c['id']}.json"
        assert ledger_c.is_file()
        assert (
            json.loads(ledger_c.read_text(encoding="utf-8"))["cutover_phase"]
            == "cutover_uncertain"
        )
        reconciled = runner_c.reconcile_pending_jobs()
        assert len(reconciled) == 1
        assert reconciled[0]["requires_inspection"] is True
        assert f"yoao-plugin-{old_c}" in live_c and f"yoao-plugin-{cand_c}" in live_c
    finally:
        cli_c.close()

    done_d, old_d, live_d, removed_d, root_d, _r_d, _s_d, cli_d, _p_d = _run_scenario(
        "unreachable"
    )
    try:
        assert done_d is not None and done_d["status"] == "failed"
        assert done_d["result"]["outcome"] == "cutover_uncertain"
        assert done_d["requires_inspection"] is True
        assert removed_d == []
        assert len(live_d) == 2
        assert (root_d / "update-jobs" / f"{done_d['id']}.json").is_file()
    finally:
        cli_d.close()


def test_rollback_failure_with_unreachable_halt_api_never_reports_halted_or_rolled_back(
    tmp_path: Path,
) -> None:
    plugins_api = _InMemoryPluginsApi()
    art_b = f"ghcr.io/yoao-labs/rapidocr@sha256:{'b' * 64}"
    runner, store, old_active, _, _, _live = _setup_local_container_runner(
        tmp_path,
        plugins_api=plugins_api,
        device="cpu",
        cached_digests={
            f"ghcr.io/yoao-labs/rapidocr@sha256:{'a' * 64}",
            art_b,
        },
        smoke_fn=lambda iid, prev=None: {
            "ok": False,
            "installation_id": iid,
            "liveness_ok": True,
            "fixed_sample_ok": False,
            "message": "smoke failed on both versions",
        },
    )
    old_id = str(old_active.installation.installation_id)

    orig_disable = plugins_api.disable

    def _failing_disable(inst_id: str, rev: int):
        if inst_id == old_id:
            raise RuntimeError("control API unreachable during halt")
        return orig_disable(inst_id, rev)

    plugins_api.disable = _failing_disable  # type: ignore[method-assign]

    job = store.reserve(
        action="update_inference_plugin",
        payload={
            "installation_id": old_id,
            "expected_revision": old_active.installation.revision,
            "candidate_image": art_b,
            "cutover_strategy": "blue_green",
            "defer_when_busy": False,
        },
        requested_by_id=str(uuid.uuid4()),
        requested_by_role="super_admin",
        expected_deployment="local",
        expected_runner_id="runner-local-1",
    )
    store.publish(job["id"])
    done = runner.poll_once()
    assert done is not None and done["status"] == "failed"
    assert done["requires_inspection"] is True
    res = done["result"]
    assert res["outcome"] == "rollback_and_halt_failed"
    assert res["traffic_halted"] is False
    assert res["rolled_back"] is False
    assert res["alert_required"] is True
    assert "control API unreachable" in (res.get("halt_error") or "")
    ledger = runner.state_root / "update-jobs" / f"{done['id']}.json"
    assert ledger.is_file()
    assert (
        json.loads(ledger.read_text(encoding="utf-8"))["cutover_phase"]
        == "halt_failed_pending"
    )


def test_single_gpu_drain_and_replace_requires_confirm_interruption(
    tmp_path: Path,
) -> None:
    plugins_api = _InMemoryPluginsApi()
    art_a = f"ghcr.io/yoao-labs/rapidocr@sha256:{'a' * 64}"
    art_b = f"ghcr.io/yoao-labs/rapidocr@sha256:{'b' * 64}"
    runner, store, old_active, _, _, live_containers = _setup_local_container_runner(
        tmp_path,
        plugins_api=plugins_api,
        device="cuda",
        cached_digests={art_a, art_b},
    )
    old_id = str(old_active.installation.installation_id)
    job = store.reserve(
        action="update_inference_plugin",
        payload={
            "installation_id": old_id,
            "expected_revision": old_active.installation.revision,
            "candidate_image": art_b,
            "cutover_strategy": "blue_green",
            "confirm_interruption": False,
            "defer_when_busy": False,
        },
        requested_by_id=str(uuid.uuid4()),
        requested_by_role="super_admin",
        expected_deployment="local",
        expected_runner_id="runner-local-1",
    )
    store.publish(job["id"])
    done = runner.poll_once()
    assert done is not None and done["status"] == "failed"
    assert "confirm_interruption" in (done.get("error") or "")
    assert f"yoao-plugin-{old_id}" in live_containers
    assert plugins_api.get(old_id).installation.status == "active"


@pytest.mark.asyncio
@pytest.mark.parametrize(
    "ordering",
    [
        "commit",
        "rollback",
        "abandon_first",
        "lost_response",
        "retire_idle",
        "retire_busy",
    ],
)
async def test_postgres_cutover_transaction_atomicity_idempotency_and_in_flight_failures(
    test_engine,
    tmp_path,
    monkeypatch,
    ordering,
    record_testsuite_property,
) -> None:
    from sqlalchemy.ext.asyncio import async_sessionmaker
    from app.db.models.ml_backend_pool import MLBackendServicePool
    from app.services.inference_topology_data import InferenceTopologyData
    from tests.factory import create_project, create_user

    async_session_factory = async_sessionmaker(test_engine, expire_on_commit=False)
    old_id = uuid.uuid4()
    cand_id = uuid.uuid4()
    identity = _pending_cutover_job(tmp_path, monkeypatch, old_id, cand_id, 3)
    art_a = f"ghcr.io/yoao-labs/rapidocr@sha256:{'a' * 64}"
    art_b = f"ghcr.io/yoao-labs/rapidocr@sha256:{'b' * 64}"
    cpu_res = PluginResourceBinding(logical_device="cpu")

    async with async_session_factory() as setup_db:
        user = await create_user(
            setup_db,
            "super_admin",
            f"r2-cutover-{uuid.uuid4().hex[:8]}@example.com",
            "R2 Cutover Admin",
        )
        project = await create_project(
            setup_db, name="R2 Cutover Project", owner_id=user.id
        )
        project_id = project.id
        actor = IdentityActorFacts(
            id=user.id,
            name=user.name,
            email=user.email,
            role=UserRole.SUPER_ADMIN,
            is_active=True,
        )
        topo = InferenceTopologyData(setup_db)
        for iid, ver, art, port, boot in (
            (old_id, "1.0.0", art_a, 18401, "boot-r2-old"),
            (cand_id, "1.1.0", art_b, 18402, "boot-r2-cand"),
        ):
            prep = await topo.prepare_plugin_installation(
                PreparePluginInstallation(
                    installation_id=iid,
                    name=f"r2-rapidocr-{ver}",
                    url=f"http://127.0.0.1:{port}/{iid.hex[:6]}",
                    auth_token=secrets.token_urlsafe(32),
                    manifest=PluginManifest.model_validate(
                        _container_manifest_dict(
                            version=ver, artifact=art, device="cpu"
                        )
                    ),
                    resource=cpu_res,
                )
            )
            if iid == cand_id:
                assert await identity.change_candidate(
                    setup_db, "reserve", prep.installation.revision
                )
            launch = PluginLaunchReceipt(
                installation_id=iid,
                registry_id=prep.registry_id,
                artifact=art,
                image_id=f"sha256:{('1' if ver == '1.0.0' else '2') * 64}",
                container_id=("1" if ver == "1.0.0" else "2") * 64,
                resource=cpu_res,
            )
            rec = await topo.command_plugin_installation(
                iid,
                prep.installation.revision,
                "record_launch",
                launch.model_dump(mode="json"),
            )
            activated = await topo.command_plugin_installation(
                iid,
                rec.installation.revision,
                "activate",
                {
                    **launch.model_dump(mode="json"),
                    "endpoint": f"http://127.0.0.1:{port}/{iid.hex[:6]}",
                    "boot_id": boot,
                    "control_epoch": None,
                },
            )
            if iid == cand_id:
                assert await identity.change_candidate(
                    setup_db, "record_smoke", activated.installation.revision
                )

        old_pool = await topo.pool_for_registry(old_id)
        new_pool = await topo.pool_for_registry(cand_id)
        assert old_pool is not None and new_pool is not None
        old_pool_id = old_pool.id
        old_pool_row = await setup_db.get(MLBackendServicePool, old_pool.id)
        new_pool_row = await setup_db.get(MLBackendServicePool, new_pool.id)
        assert old_pool_row is not None and new_pool_row is not None
        old_pool_row.capability_fingerprint = "fp-r2-v1"
        old_pool_row.capability_snapshot = {"models": ["rapidocr-v4"]}
        new_pool_row.capability_fingerprint = "fp-r2-v2"
        new_pool_row.capability_snapshot = {"models": ["rapidocr-v4"]}
        await setup_db.flush()
        await topo.patch_pool(old_pool.id, {"enabled": True})
        await topo.set_project_pool_enablement(project_id, old_pool.id, True, {})
        project.ml_backend_pool_id = old_pool.id
        await setup_db.commit()

    async with async_session_factory() as check_db:
        with patch(
            "app.services.learning_registry_usage.registry_usage",
            new=AsyncMock(side_effect=RuntimeError("learning usage db error")),
        ):
            with pytest.raises(deployments_api.HTTPException) as exc_usage:
                await deployments_api._inspect_installation_in_flight(check_db, old_id)
            assert exc_usage.value.status_code == 503

    fake_req = SimpleNamespace(
        method="POST",
        url=SimpleNamespace(
            path="/api/v1/admin/plugin-deployments/runners/installations/cutover"
        ),
        headers={},
        client=SimpleNamespace(host="127.0.0.1"),
        state=SimpleNamespace(request_id="req-r2"),
    )

    monkeypatch.setattr(
        deployments_api, "_assert_runner_node_binding", AsyncMock(return_value=None)
    )
    cutover_job_id = identity.job_id
    record_testsuite_property(f"cutover_{ordering}", str(cutover_job_id))
    cutover = deployments_api.RunnerCutoverIn(
        **identity.model_dump(), retire_previous_when_quiescent=False
    )

    async def resolve(*, abandon=False, target=identity):
        async with async_session_factory() as reader:
            if abandon:
                return await deployments_api.abandon_runner_plugin_cutover(
                    target, request=fake_req, db=reader, admin=actor
                )
            return await deployments_api.get_runner_plugin_cutover_status(
                **target.model_dump(), db=reader, _admin=actor
            )

    before = await resolve()
    assert (
        not before.committed and not before.abandoned and not before.evidence_consistent
    )
    wrong_pair = identity.model_copy(
        update={
            "candidate_installation_id": old_id,
            "previous_installation_id": cand_id,
        }
    )
    assert not (await resolve(abandon=True, target=wrong_pair)).evidence_consistent
    missing = identity.model_copy(update={"candidate_installation_id": uuid.uuid4()})
    assert not (await resolve(abandon=True, target=missing)).evidence_consistent
    if ordering == "lost_response":
        import httpx
        from fastapi import FastAPI

        from app.config import settings

        monkeypatch.setenv("YOAO_MASTER_KEY", generate_master_key())
        token = internal_capability_token("deployer_runner")
        server = FastAPI()
        server.include_router(deployments_api.router, prefix="/api/v1")

        async def isolated_db():
            async with async_session_factory() as session:
                yield session

        server.dependency_overrides[get_db] = isolated_db
        prefix = "/api/v1/admin/plugin-deployments/runners/installations"

        async def drop_response(response):
            if response.request.url.path.endswith("/cutover"):
                response.raise_for_status()
                raise httpx.ReadTimeout(
                    "lost response after commit", request=response.request
                )

        async with httpx.AsyncClient(
            transport=httpx.ASGITransport(app=server),
            base_url="http://127.0.0.1",
            event_hooks={"response": [drop_response]},
        ) as client:
            ids = identity.model_dump(mode="json")
            denied = await client.post(f"{prefix}/cutover-abandon", json=ids)
            assert denied.status_code == 401
            client.headers["Authorization"] = f"Bearer {token}"
            with pytest.raises(httpx.ReadTimeout):
                await client.post(
                    f"{prefix}/cutover", json=cutover.model_dump(mode="json")
                )
            recovered = await client.post(f"{prefix}/cutover-abandon", json=ids)
            recovered.raise_for_status()
            result = recovered.json()
            assert result["committed"] and not result["abandoned"]
            assert result["cutover_result"]["job_id"] == str(cutover_job_id)
            assert result["candidate_referenced_project_ids"] == [str(project_id)]
            assert result["previous_referenced_project_ids"] == []
            readback = await client.get(f"{prefix}/cutover-status", params=ids)
            assert readback.json() == result
        async with async_session_factory() as reader:
            assert (
                await reader.scalar(
                    text(
                        "SELECT ml_backend_pool_id FROM public.projects WHERE id = :pid"
                    ),
                    {"pid": project_id},
                )
                == new_pool.id
            )
            assert (
                await reader.scalar(
                    text(
                        "SELECT count(*) FROM public.audit_logs WHERE detail_json->>'job_id' = :job"
                    ),
                    {"job": str(cutover_job_id)},
                )
                == 1
            )
        return

    if ordering == "abandon_first":
        async with (
            async_session_factory() as blocker,
            async_session_factory() as reader,
        ):
            await blocker.execute(
                text("LOCK TABLE public.audit_logs IN ACCESS EXCLUSIVE MODE")
            )
            await reader.execute(text("SET LOCAL lock_timeout = '100ms'"))
            timeout = await deployments_api.abandon_runner_plugin_cutover(
                identity, request=fake_req, db=reader, admin=actor
            )
            assert not timeout.evidence_consistent and not timeout.abandoned
        assert not (await resolve()).abandoned
        aborted = await resolve(abandon=True)
        assert aborted.abandoned and aborted.evidence_consistent
        assert (await resolve()).abandoned
        async with async_session_factory() as late_db:
            with pytest.raises(deployments_api.HTTPException) as late:
                await deployments_api.cutover_runner_plugin_installation(
                    cutover, request=fake_req, db=late_db, admin=actor
                )
            assert late.value.detail["error_code"] == "plugin_cutover_abandoned"
        assert (await resolve()).previous_referenced_project_ids == [str(project_id)]
        return

    async with async_session_factory() as rev_db:
        with pytest.raises(deployments_api.HTTPException) as exc_rev:
            await deployments_api.cutover_runner_plugin_installation(
                deployments_api.RunnerCutoverIn(
                    previous_installation_id=old_id,
                    candidate_installation_id=cand_id,
                    retire_previous_when_quiescent=False,
                    job_id=cutover_job_id,
                    previous_expected_revision=999,
                ),
                request=fake_req,
                db=rev_db,
                admin=actor,
            )
        assert exc_rev.value.status_code == 409

    async with async_session_factory() as boom_db:
        with patch(
            "app.api.v1.admin_plugin_deployments.AuditService.log",
            new=AsyncMock(side_effect=RuntimeError("audit write boom")),
        ):
            with pytest.raises(RuntimeError, match="audit write boom"):
                await deployments_api.cutover_runner_plugin_installation(
                    deployments_api.RunnerCutoverIn(
                        previous_installation_id=old_id,
                        candidate_installation_id=cand_id,
                        retire_previous_when_quiescent=False,
                        job_id=cutover_job_id,
                    ),
                    request=fake_req,
                    db=boom_db,
                    admin=actor,
                )
    async with async_session_factory() as verify_db:
        prim_before = await verify_db.scalar(
            text("SELECT ml_backend_pool_id FROM public.projects WHERE id = :pid"),
            {"pid": project_id},
        )
        assert prim_before == old_pool_id

    if ordering == "retire_busy":
        from app.config import settings
        from app.services.ml_routing.authority import RoutingAuthority

        monkeypatch.setattr(settings, "inference_routing_url", "http://routing.invalid")
        monkeypatch.setattr(
            RoutingAuthority,
            "runtime_snapshot",
            AsyncMock(
                return_value=SimpleNamespace(
                    registries=[SimpleNamespace(open_scopes=1)]
                )
            ),
        )

    async with test_engine.connect() as writer:
        transaction = await writer.begin()
        async with async_session_factory(
            bind=writer, join_transaction_mode="create_savepoint"
        ) as cut_db:
            first_cut = await deployments_api.cutover_runner_plugin_installation(
                cutover, request=fake_req, db=cut_db, admin=actor
            )
        assert first_cut.already_committed is False
        assert first_cut.migrated_project_ids == [str(project_id)]
        assert first_cut.replaced_primary_bindings == 1
        assert (
            await writer.scalar(
                text("SELECT ml_backend_pool_id FROM public.projects WHERE id = :pid"),
                {"pid": project_id},
            )
            == new_pool.id
        )
        for abandon in (False, True):
            in_flight = await resolve(abandon=abandon)
            assert not in_flight.evidence_consistent and not in_flight.abandoned
        if ordering == "rollback":
            await transaction.rollback()
            rolled_back = await resolve()
            assert not rolled_back.evidence_consistent
            assert rolled_back.previous_referenced_project_ids == [str(project_id)]
            assert (await resolve(abandon=True)).abandoned
            assert (await resolve()).abandoned
            return
        await transaction.commit()

    assert (await resolve(abandon=True)).committed
    assert not (await resolve(target=wrong_pair)).evidence_consistent

    async with async_session_factory() as dup_db:
        dup_cut = await deployments_api.cutover_runner_plugin_installation(
            deployments_api.RunnerCutoverIn(
                previous_installation_id=old_id,
                candidate_installation_id=cand_id,
                retire_previous_when_quiescent=False,
                job_id=cutover_job_id,
            ),
            request=fake_req,
            db=dup_db,
            admin=actor,
        )
        assert dup_cut.already_committed is True
        assert dup_cut.migrated_project_ids == [str(project_id)]
        assert dup_cut.replaced_primary_bindings == 1

    async with async_session_factory() as verify_db:
        status_out = await deployments_api.get_runner_plugin_cutover_status(
            previous_installation_id=old_id,
            candidate_installation_id=cand_id,
            job_id=cutover_job_id,
            db=verify_db,
            _admin=actor,
        )
        assert status_out.committed is True
        assert status_out.evidence_consistent is True
        assert status_out.cutover_result is not None
        assert status_out.cutover_result.migrated_project_ids == [str(project_id)]
        assert status_out.candidate_referenced_project_ids == [str(project_id)]
        assert status_out.previous_referenced_project_ids == []

    if ordering in {"retire_idle", "retire_busy"}:
        from app.api.v1 import admin_plugin_installations as installations_api

        revision = first_cut.previous_revision
        async with async_session_factory() as retire_db:
            topology = InferenceTopologyData(retire_db)
            if ordering == "retire_busy":
                assert first_cut.previous_status == "active"
                disabled = await topology.command_plugin_installation(
                    old_id, revision, "disable"
                )
                revision = disabled.installation.revision
            else:
                assert first_cut.previous_status == "disabled"
            lifecycle = await topology.get_plugin_installation_evidence(old_id)
            quiesced = await topology.command_plugin_installation(
                old_id,
                revision,
                "quiesce",
                {
                    **lifecycle["activation"],
                    "generation": None,
                    "operation_id": str(uuid.uuid4()),
                    "pool_ids": ["default"],
                },
            )
            await retire_db.commit()
            assert not (await resolve()).evidence_consistent
            retired = await installations_api.retire(
                old_id,
                installations_api.PluginInstallationCommand(
                    expected_revision=quiesced.installation.revision
                ),
                request=fake_req,
                db=retire_db,
                admin=actor,
            )
        recovered = await resolve()
        assert recovered.committed and recovered.evidence_consistent
        assert recovered.previous_status == "retired"
        assert recovered.previous_revision == retired.installation.revision
        result = recovered.cutover_result
        assert result is not None and result.previous_retired
        assert result.previous_status == "retired"
        assert result.previous_revision == retired.installation.revision
        assert result.migrated_project_ids == [str(project_id)]
        assert (await resolve(abandon=True)).cutover_result == result
        async with async_session_factory() as replay_db:
            replayed = await deployments_api.cutover_runner_plugin_installation(
                cutover, request=fake_req, db=replay_db, admin=actor
            )
            assert replayed == result
        with patch.object(
            InferenceTopologyData,
            "get_plugin_installation_evidence",
            return_value=lifecycle,
        ):
            assert not (await resolve()).evidence_consistent

    async with async_session_factory() as drift_db:
        await drift_db.execute(
            text(
                "UPDATE public.projects SET ml_backend_pool_id = NULL WHERE id = :pid"
            ),
            {"pid": project_id},
        )
        await drift_db.commit()
    drift = await resolve(abandon=True)
    assert not drift.evidence_consistent and not drift.abandoned
    async with async_session_factory() as replay_db:
        with pytest.raises(deployments_api.HTTPException) as replay:
            await deployments_api.cutover_runner_plugin_installation(
                cutover, request=fake_req, db=replay_db, admin=actor
            )
        assert (
            replay.value.detail["error_code"] == "plugin_cutover_evidence_inconsistent"
        )


@pytest.mark.asyncio
async def test_catalog_refresh_signature_target_artifacts_offline_and_identity_binding(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    """R5: Keyword-only sync_official_plugin_catalog, unset tracked_image_ref tag resolution, offline/unsupported non-advancement, invalid manifest surfacing, and catalog_id↔artifact identity binding."""
    from types import SimpleNamespace
    from unittest.mock import AsyncMock, MagicMock, patch

    from fastapi import FastAPI
    from httpx import ASGITransport, AsyncClient

    from app.deps import get_current_user, get_db
    from app.api.v1 import admin_plugin_deployments as deployments_api
    from app.services.plugin_catalog_sync import (
        CatalogTargetArtifactOut,
        PluginCatalogSyncError,
        RemoteCatalogPluginItemOut,
        RemotePluginCatalogResponse,
        sync_official_plugin_catalog,
    )
    from app.services.plugin_image_resolver import TargetUnsupportedImageError
    from app.services.plugin_update_service import PluginUpdateStateStore

    ops_dir = tmp_path / "ops"
    store = PluginDeployJobStore(ops_dir)
    inst_id = uuid.uuid4()
    old_digest = "a" * 64
    new_digest = "b" * 64
    other_digest = "c" * 64
    old_img = f"ghcr.io/yoao-labs/libreyolo@sha256:{old_digest}"
    tag_img = "ghcr.io/yoao-labs/libreyolo:1.1.0-cpu"
    new_img = f"ghcr.io/yoao-labs/libreyolo@sha256:{new_digest}"
    other_img = f"ghcr.io/yoao-labs/rapidocr@sha256:{other_digest}"

    base_inst = _sample_installation(inst_id=inst_id, version="1.0.0", digest_char="a")
    inst_resp = base_inst.model_copy(
        update={
            "installation": base_inst.installation.model_copy(
                update={
                    "manifest": base_inst.installation.manifest.model_copy(
                        update={"plugin_id": "libreyolo", "artifact": old_img}
                    )
                }
            )
        }
    )
    store.record_node_heartbeat(
        {
            "deployment": "local",
            "runner_id": "runner-r5",
            "host_os": "linux",
            "host_arch": "amd64",
            "python_version": "3.11",
            "docker_network": "yoao-plugins",
            "allowed_image_hosts": ["ghcr.io"],
            "allowed_ports": [18210, 18211],
            "occupied_ports": [],
            "available_gpus": [],
            "owned_installations": [str(inst_id)],
            "ssh_targets": [],
        }
    )

    def _make_catalog(
        *, warnings: list[str] | None = None, synced_at: str = "2026-12-19T00:00:00Z"
    ):
        item_a = RemoteCatalogPluginItemOut(
            catalog_id="rapidocr",
            category="inference",
            extension_point="inference",
            scope_tier="platform",
            display_name="RapidOCR",
            version="2.0.0",
            publisher="YOAO",
            license="Apache-2.0",
            source_tier="official",
            summary="OCR",
            capabilities=["inference"],
            homepage="https://example.com/rapidocr",
            source_url="https://example.com/rapidocr",
            repo_path="plugins/inference/rapidocr",
            commit_sha="1" * 40,
            content_hash="1" * 64,
            target_artifacts=[
                CatalogTargetArtifactOut(
                    os="linux",
                    arch="amd64",
                    device="cpu",
                    execution_mode="container",
                    artifact=other_img,
                    entrypoint=["python", "-m", "rapidocr.server"],
                )
            ],
            match_plugin_ids=["rapidocr", "yoao.rapidocr"],
        )
        item_b = RemoteCatalogPluginItemOut(
            catalog_id="libreyolo",
            category="inference",
            extension_point="inference",
            scope_tier="platform",
            display_name="LibreYOLO",
            version="1.1.0",
            publisher="YOAO",
            license="Apache-2.0",
            source_tier="official",
            summary="YOLO",
            capabilities=["inference"],
            homepage="https://example.com/libreyolo",
            source_url="https://example.com/libreyolo",
            repo_path="plugins/inference/libreyolo",
            commit_sha="2" * 40,
            content_hash="2" * 64,
            target_artifacts=[
                CatalogTargetArtifactOut(
                    os="linux",
                    arch="amd64",
                    device="cpu",
                    execution_mode="container",
                    artifact=tag_img,
                    entrypoint=["python", "-m", "libreyolo.server"],
                )
            ],
            match_plugin_ids=["libreyolo", "yoao.libreyolo"],
        )
        return RemotePluginCatalogResponse(
            source_repo="YOAO-Labs/YOAO-Plugins",
            ref="main",
            commit_sha="2" * 40,
            synced_at=synced_at,
            cached=True,
            items=[item_a, item_b],
            warnings=list(warnings or []),
        )

    fake_topology = SimpleNamespace(
        list_plugin_installations=AsyncMock(return_value=[inst_resp]),
        get_plugin_installation=AsyncMock(return_value=inst_resp),
        get_plugin_installation_evidence=AsyncMock(return_value={}),
    )

    sync_calls: list[dict] = []

    async def strict_keyword_only_sync(
        *,
        repo=None,
        ref=None,
        github_token=None,
        cache_dir=None,
        json_fetcher=None,
        bytes_fetcher=None,
    ):
        sync_calls.append({"repo": repo, "ref": ref})
        return _make_catalog()

    monkeypatch.setattr(deployments_api, "get_plugin_deploy_store", lambda: store)
    with (
        patch(
            "app.services.plugin_egress_settings.get_inference_security_profile",
            return_value="default",
        ),
        patch(
            "app.services.inference_topology_data.InferenceTopologyData",
            return_value=fake_topology,
        ),
        patch(
            "app.services.plugin_catalog_sync.sync_official_plugin_catalog",
            new=strict_keyword_only_sync,
        ),
        patch(
            "app.services.plugin_catalog_sync.get_cached_official_plugin_catalog",
            return_value=_make_catalog(),
        ),
        patch(
            "app.services.plugin_image_resolver.resolve_oci_image_reference",
            new=AsyncMock(
                return_value={
                    "resolved_image": new_img,
                    "digest": f"sha256:{new_digest}",
                    "version": "1.1.0",
                    "models": ["yolo11n"],
                    "permissions": ["inference"],
                }
            ),
        ) as resolve_mock,
    ):
        items = await deployments_api._build_installation_update_evaluations(
            MagicMock(),
            installation_id=inst_id,
            refresh_upstream=True,
            sync_catalog=True,
        )
    assert len(sync_calls) == 1
    assert resolve_mock.await_count == 1
    assert len(items) == 1
    assert items[0].offline is False
    assert items[0].update_available is True
    assert items[0].upstream_digest == f"sha256:{new_digest}"
    assert items[0].last_successful_check_at is not None
    first_ok_ts = items[0].last_successful_check_at

    changed_catalog = _make_catalog()
    changed_catalog.items[1].target_artifacts[
        0
    ].artifact = "ghcr.io/yoao-labs/libreyolo:next"
    with (
        patch(
            "app.services.inference_topology_data.InferenceTopologyData",
            return_value=fake_topology,
        ),
        patch(
            "app.services.plugin_catalog_sync.get_cached_official_plugin_catalog",
            return_value=changed_catalog,
        ),
    ):
        status = await deployments_api.list_plugin_update_statuses(db=MagicMock())
    assert status.items[0].candidate_artifact == new_img
    assert status.items[0].last_checked_at == first_ok_ts

    async def offline_sync(**_kw):
        raise PluginCatalogSyncError(502, "catalog_offline", "github unreachable")

    with (
        patch(
            "app.services.plugin_egress_settings.get_inference_security_profile",
            return_value="default",
        ),
        patch(
            "app.services.inference_topology_data.InferenceTopologyData",
            return_value=fake_topology,
        ),
        patch(
            "app.services.plugin_catalog_sync.sync_official_plugin_catalog",
            new=offline_sync,
        ),
        patch(
            "app.services.plugin_catalog_sync.get_cached_official_plugin_catalog",
            return_value=_make_catalog(synced_at="2026-12-18T12:00:00Z"),
        ),
        patch(
            "app.services.plugin_image_resolver.resolve_oci_image_reference",
            new=AsyncMock(side_effect=RuntimeError("registry offline")),
        ),
    ):
        offline_items = await deployments_api._build_installation_update_evaluations(
            MagicMock(),
            installation_id=inst_id,
            refresh_upstream=True,
            sync_catalog=True,
        )
    assert offline_items[0].offline is True
    assert offline_items[0].can_auto_execute is False
    assert offline_items[0].last_successful_check_at == first_ok_ts
    assert offline_items[0].last_check_error is not None

    PluginUpdateStateStore(ops_dir).write(
        str(inst_id),
        {
            "policy": "notify_only",
            "tracked_image_ref": tag_img,
            "last_successful_check_at": first_ok_ts,
        },
    )
    with (
        patch(
            "app.services.plugin_egress_settings.get_inference_security_profile",
            return_value="default",
        ),
        patch(
            "app.services.inference_topology_data.InferenceTopologyData",
            return_value=fake_topology,
        ),
        patch(
            "app.services.plugin_catalog_sync.get_cached_official_plugin_catalog",
            return_value=_make_catalog(),
        ),
        patch(
            "app.services.plugin_image_resolver.resolve_oci_image_reference",
            new=AsyncMock(
                side_effect=TargetUnsupportedImageError(
                    "arm64 not supported",
                    plugin_id="libreyolo",
                    supported_targets=[
                        {"os": "linux", "arch": "amd64", "device": "cpu"}
                    ],
                )
            ),
        ),
    ):
        unsup_items = await deployments_api._build_installation_update_evaluations(
            MagicMock(),
            installation_id=inst_id,
            refresh_upstream=True,
            sync_catalog=False,
        )
    assert unsup_items[0].target_supported is False
    assert unsup_items[0].last_successful_check_at == first_ok_ts
    assert unsup_items[0].can_auto_execute is False

    async def broken_json_fetcher(url: str):
        if "/commits/" in url:
            return 200, {"sha": "a" * 40}
        if "/git/trees/" in url:
            return 200, {
                "tree": [
                    {
                        "type": "blob",
                        "mode": "100644",
                        "path": "plugins/inference/libreyolo/manifest.json",
                    },
                    {
                        "type": "blob",
                        "mode": "100644",
                        "path": "plugins/inference/libreyolo/catalog-artifacts.json",
                    },
                ]
            }
        return 404, {}

    async def broken_bytes_fetcher(url: str, _max: int):
        if url.endswith("manifest.json"):
            return 200, inference_manifest_bytes("libreyolo", "1.2.3")
        if url.endswith("catalog-artifacts.json"):
            return 200, b"{not valid json"
        return 404, b""

    sync_res = await sync_official_plugin_catalog(
        cache_dir=tmp_path / "cat-cache",
        json_fetcher=broken_json_fetcher,
        bytes_fetcher=broken_bytes_fetcher,
    )
    assert any("catalog-artifacts.json" in w and "JSON" in w for w in sync_res.warnings)
    matched_entry = next(i for i in sync_res.items if i.catalog_id == "libreyolo")
    assert matched_entry.target_artifacts == [], (
        "Invalid aux JSON must not silently fall back to builtin target_artifacts"
    )

    async def fake_db():
        yield AsyncMock()

    async def fake_user():
        return SimpleNamespace(
            id=uuid.uuid4(),
            role="super_admin",
            username="admin",
            is_active=True,
        )

    app = FastAPI()
    app.include_router(deployments_api.router, prefix="/api/v1")
    app.dependency_overrides[get_db] = fake_db
    app.dependency_overrides[get_current_user] = fake_user

    with (
        patch(
            "app.services.plugin_catalog_sync.get_cached_official_plugin_catalog",
            return_value=_make_catalog(),
        ),
        patch(
            "app.services.plugin_image_resolver.resolve_oci_image_reference",
            new=AsyncMock(
                return_value={
                    "resolved_image": new_img,
                    "digest": f"sha256:{new_digest}",
                    "version": "1.1.0",
                }
            ),
        ),
        patch(
            "app.api.v1.admin_plugin_deployments.AuditService.log",
            new=AsyncMock(),
        ),
    ):
        async with AsyncClient(
            transport=ASGITransport(app=app), base_url="http://test"
        ) as client:
            mismatch_resp = await client.post(
                "/api/v1/admin/plugin-deployments/jobs",
                json={
                    "action": "deploy_inference_container",
                    "expected_deployment": "local",
                    "expected_runner_id": "runner-r5",
                    "deploy_inference": {
                        "catalog_id": "libreyolo",
                        "name": "wrong-plugin-image",
                        "image": other_img,
                        "host_port": 18210,
                        "cpus": 2,
                        "source_tier": "official",
                    },
                },
            )
            assert mismatch_resp.status_code == 422
            assert (
                mismatch_resp.json()["detail"]["error_code"]
                == "plugin_catalog_artifact_mismatch"
            )

            ok_resp = await client.post(
                "/api/v1/admin/plugin-deployments/jobs",
                json={
                    "action": "deploy_inference_container",
                    "expected_deployment": "local",
                    "expected_runner_id": "runner-r5",
                    "deploy_inference": {
                        "catalog_id": "libreyolo",
                        "name": "valid-libreyolo",
                        "image": tag_img,
                        "host_port": 18210,
                        "cpus": 2,
                        "source_tier": "third_party",
                    },
                },
            )
            assert ok_resp.status_code == 202
            ok_job = store.read(f"{ok_resp.json()['id']}.json")
            assert ok_job["payload"]["catalog_verified_official"] is True
            assert ok_job["payload"]["source_tier"] == "official"
            assert (
                ok_job["payload"]["catalog_expected_identity"]["catalog_id"]
                == "libreyolo"
            )
            assert (
                "libreyolo"
                in ok_job["payload"]["catalog_expected_identity"]["expected_plugin_ids"]
            )

            identity = ok_job["payload"]["catalog_expected_identity"]
            assert identity["expected_image"] == new_img
            assert identity["expected_version"] == "1.1.0"
            assert identity["commit_sha"] == "2" * 40


async def _apply_uv_update(iid: uuid.UUID, **kwargs):
    return await deployments_api.enqueue_plugin_installation_update_job(
        AsyncMock(),
        installation_id=iid,
        actor=IdentityActorFacts(
            id=uuid.uuid4(),
            name="Admin",
            role=UserRole.SUPER_ADMIN,
            email="admin@example.com",
            is_active=True,
        ),
        request=None,
        apply_in=deployments_api.PluginUpdateApplyIn(
            confirm_interruption=True,
            **kwargs,
        ),
    )


@pytest.mark.asyncio
async def test_legacy_git_migration_binds_pinned_commit_and_inspected_tree(
    f08_updates, monkeypatch
):
    from fastapi import HTTPException

    store, _, topology, flight = f08_updates
    iid = uuid.UUID(flight.installation_id)
    inst = _sample_installation(inst_id=iid, execution_mode="uv_venv")
    topology.list_plugin_installations.return_value = [inst]
    topology.get_plugin_installation.return_value = inst
    git = {
        "repo": "team/plugins",
        "ref": "main",
        "subdir": "plugins/rapidocr",
        "commit_sha": "a" * 40,
    }
    preview = deployments_api.InspectedPluginSourceOut(
        plugin_id="rapidocr",
        version="1.1.0",
        source_tree_sha256="1" * 64,
        lockfile_sha256="2" * 64,
        models=[],
        permissions=[],
        git_source={**git, "commit_sha": "b" * 40},
        ui=None,
    )
    monkeypatch.setattr(
        deployments_api, "_inspect_source", AsyncMock(return_value=preview)
    )

    async def apply():
        return await _apply_uv_update(
            iid,
            candidate_git_source=git,
            migrate_legacy=True,
            approved_source_snapshot=True,
            confirm_permission_expansion=True,
            allow_incompatible=True,
        )

    with pytest.raises(HTTPException, match="提交或插件标识"):
        await apply()
    assert not store.jobs()
    preview.git_source = deployments_api.GitPluginSourceIn(**git)
    queued = await apply()
    payload = store.read(f"{queued.id}.json")["payload"]
    assert payload["candidate_git_source"] == git
    assert not payload.get("candidate_local_source")
    assert (
        payload["catalog_expected_identity"]["expected_source_tree_sha256"]
        == preview.source_tree_sha256
    )
    assert (
        payload["catalog_expected_identity"]["expected_lockfile_sha256"]
        == preview.lockfile_sha256
    )


@pytest.mark.asyncio
async def test_checked_local_source_requires_approval_of_current_snapshot(
    f08_updates, tmp_path
):
    from fastapi import HTTPException

    store, _, topology, flight = f08_updates
    iid = uuid.UUID(flight.installation_id)
    inst = _sample_installation(inst_id=iid, execution_mode="uv_venv")
    inst = inst.model_copy(
        update={
            "installation": inst.installation.model_copy(
                update={"source_tier": "third_party"}
            )
        }
    )
    topology.list_plugin_installations.return_value = [inst]
    topology.get_plugin_installation.return_value = inst
    store.record_node_heartbeat(
        {**store.heartbeat("local"), "allowed_build_roots": [str(tmp_path)]}
    )
    states = PluginUpdateStateStore(store.directory)
    installed = {"path": str(tmp_path / "rapidocr"), "source_tree_sha256": "a" * 64}
    states.record_installed_source_snapshot(
        str(iid),
        source_tree_sha256=installed["source_tree_sha256"],
        tracked_source={"local_source": installed, "source_tier": "third_party"},
    )
    states.set_policy(str(iid), policy="auto_compatible_idle")
    candidate = {**installed, "source_tree_sha256": "b" * 64}
    checked_at = "2026-12-28T11:00:00+00:00"
    states.merge_check_state(
        str(iid),
        {
            "last_checked_at": checked_at,
            "last_successful_check_at": checked_at,
            "upstream_local_source": candidate,
            "upstream_source_tier": "third_party",
            "upstream_source_tree_sha256": candidate["source_tree_sha256"],
            "upstream_lockfile_sha256": "c" * 64,
            "upstream_ui": None,
            "upstream_ui_digest": candidate["source_tree_sha256"],
            "upstream_version": "1.0.0",
            "upstream_device": "cpu",
        },
    )
    status = (await deployments_api.list_plugin_update_statuses(AsyncMock())).items[0]
    assert status.update_available and not status.can_auto_execute
    assert status.requires_reconfirmation
    with pytest.raises(HTTPException) as unapproved:
        await _apply_uv_update(
            iid, checked_at=checked_at, confirm_permission_expansion=True
        )
    assert unapproved.value.status_code == 422
    with pytest.raises(HTTPException) as stale:
        await _apply_uv_update(
            iid,
            checked_at="2026-12-28T10:00:00+00:00",
            approved_source_snapshot=True,
            confirm_permission_expansion=True,
        )
    assert stale.value.status_code == 409
    assert not store.jobs()
    queued = await _apply_uv_update(
        iid,
        checked_at=checked_at,
        approved_source_snapshot=True,
        confirm_permission_expansion=True,
    )
    payload = store.read(f"{queued.id}.json")["payload"]
    assert payload["candidate_local_source"] == candidate
    assert payload["approved_source_snapshot"] is True
    assert payload["source_tier"] == "third_party"
    assert not payload["catalog_verified_official"]
    assert not payload["auto_approve_official_assets"]
    assert states.read(str(iid))["tracked_source"]["local_source"] == installed


@pytest.mark.asyncio
@pytest.mark.parametrize(
    ("installed", "override", "added"),
    [
        (["inference", "detection"], ["inference", "ocr"], "ocr"),
        (["inference"], None, "detection"),
        (["inference"], ["inference"], None),
    ],
)
async def test_official_uv_update_approves_only_selected_runtime_capabilities(
    f08_updates, tmp_path, monkeypatch, installed, override, added
):
    from fastapi import HTTPException
    from app.services import plugin_catalog_sync as catalog

    store, _, topology, flight = f08_updates
    iid = uuid.UUID(flight.installation_id)
    inst = _sample_installation(
        inst_id=iid, execution_mode="uv_venv", capabilities=installed
    )
    topology.get_plugin_installation.return_value = inst
    topology.list_plugin_installations.return_value = [inst]
    target = {
        "arch": "amd64",
        "device": "cpu",
        "execution_mode": "uv_venv",
        "entrypoint": inst.installation.manifest.entrypoint,
    }
    if override is not None:
        target["capabilities"] = override
    files = inference_source_files(
        "rapidocr",
        "1.1.0",
        [
            {**target, "arch": "arm64", "capabilities": ["inference", "pose"]},
            target,
        ],
    )
    subdir = "plugins/inference/rapidocr"

    async def fetch_json(url):
        if "/commits/" in url:
            return 200, {"sha": "1" * 40}
        return 200, {
            "tree": [
                {"type": "blob", "mode": "100644", "path": f"{subdir}/{name}"}
                for name in files
            ]
        }

    async def fetch_bytes(url, _limit):
        return 200, files[url.rsplit("/", 1)[1]]

    cache = catalog.PluginCatalogCacheStore(tmp_path / "catalog")
    synced = await cache.sync(json_fetcher=fetch_json, bytes_fetcher=fetch_bytes)
    monkeypatch.setattr(catalog, "get_cached_official_plugin_catalog", cache.read)
    git = {
        "repo": synced.source_repo,
        "ref": synced.ref,
        "subdir": subdir,
        "commit_sha": "0" * 40,
    }
    states = PluginUpdateStateStore(store.directory)
    states.record_installed_source_snapshot(
        str(iid),
        source_tree_sha256="e" * 64,
        commit_sha=git["commit_sha"],
        tracked_source={"git_source": git, "source_tier": "official"},
    )
    states.set_policy(str(iid), policy="auto_compatible_idle")

    (status,), jobs = await _f08_beat()
    if added:
        assert not jobs
        assert status.update_available and status.compatible
        assert not status.can_auto_execute
        assert status.reconfirmation_reasons == [f"新增权限或能力范围：{added}"]
        with pytest.raises(HTTPException) as denied:
            await _apply_uv_update(iid, checked_at=status.last_checked_at)
        assert (
            denied.value.detail["error_code"]
            == "plugin_update_permission_reconfirm_required"
        )
        queued = await _apply_uv_update(
            iid, checked_at=status.last_checked_at, confirm_permission_expansion=True
        )
        job_id = queued.id
    else:
        assert not status.requires_reconfirmation
        (job,) = jobs
        job_id = job["id"]
    proof = store.read(f"{job_id}.json")["payload"]["catalog_expected_identity"]
    assert proof["permissions"] == (override or ["inference", "detection"])


@pytest.mark.asyncio
@pytest.mark.parametrize("ssh", [False, True])
async def test_checked_uv_source_rejects_substitution_and_invalidates_incomplete_successor(
    f08_updates, monkeypatch, ssh
):
    from fastapi import HTTPException
    from app.services import plugin_catalog_sync as catalog

    store, _, topology, flight = f08_updates
    iid = uuid.UUID(flight.installation_id)
    inst = _sample_installation(
        inst_id=iid, execution_mode="uv_venv", weight_plan=_ocr_plan()
    )
    topology.get_plugin_asset_approval = AsyncMock(
        return_value=_ocr_assets("1.0.0", approved=True)
    )
    topology.list_plugin_installations.return_value = [inst]
    topology.get_plugin_installation.return_value = inst
    hb = store.heartbeat("local")
    hb["python_version"] = "3.12"
    ssh_remote_node_id = uuid.uuid4()
    if ssh:
        hb["ssh_targets"] = [
            {
                "installation_id": str(iid),
                "remote_node_id": str(ssh_remote_node_id),
                "host_os": "linux",
                "host_arch": "arm64",
                "python_version": "3.11",
                "ssh_host": "10.20.0.15",
                "ssh_port": 22,
                "ssh_username": "yoao",
                "auth_method": "private_key",
                "runtime_mode": "uv_venv",
                "expected_host_key_fingerprint": "SHA256:AbCdEfGhIjKlMnOpQrStUvWxYz0123456789abcdefg",
                "host_port": 18210,
            }
        ]
        monkeypatch.setattr(
            "app.services.remote_compute_nodes.get_remote_compute_node",
            AsyncMock(
                return_value={
                    "id": str(ssh_remote_node_id),
                    "status": "paired",
                    "ssh_host": "10.20.0.15",
                    "ssh_port": 22,
                    "ssh_username": "yoao",
                    "host_key_fingerprint": "SHA256:AbCdEfGhIjKlMnOpQrStUvWxYz0123456789abcdefg",
                }
            ),
        )
    store.record_node_heartbeat(hb)
    targets = [
        catalog.CatalogTargetArtifactOut(
            os="linux",
            arch=arch,
            device="cpu",
            execution_mode="uv_venv",
            python_version=">=3.10",
            entrypoint=inst.installation.manifest.entrypoint,
            lockfile="uv.lock",
            lockfile_sha256="a" * 64,
        )
        for arch in ("amd64", "arm64")
    ]
    entry = catalog.RemoteCatalogPluginItemOut(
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
        content_hash="d" * 64,
        source_tree_sha256="9" * 64,
        raw_manifest_json=inference_manifest_bytes("rapidocr", "1.0.0").decode(),
        lockfile="uv.lock",
        lockfile_sha256="a" * 64,
        python_version=">=3.10",
        target_artifacts=targets,
    )
    snapshot = catalog.RemotePluginCatalogResponse(
        source_repo="YOAO-Labs/YOAO-Plugins",
        ref="main",
        commit_sha=entry.commit_sha,
        cached=True,
        items=[entry],
    )
    monkeypatch.setattr(catalog, "get_cached_official_plugin_catalog", lambda: snapshot)
    git_source = {
        "repo": snapshot.source_repo,
        "ref": snapshot.ref,
        "subdir": entry.repo_path,
        "commit_sha": entry.commit_sha,
    }
    installed_git = {**git_source, "commit_sha": "0" * 40}
    states = PluginUpdateStateStore(store.directory)
    states.record_installed_source_snapshot(
        str(iid),
        source_tree_sha256="e" * 64,
        commit_sha=installed_git["commit_sha"],
        tracked_source={"git_source": installed_git, "source_tier": "official"},
    )
    states.set_policy(str(iid), policy="auto_compatible_idle")
    db = AsyncMock()

    async def check():
        return (
            await deployments_api._build_installation_update_evaluations(
                db,
                installation_id=iid,
                refresh_upstream=True,
            )
        )[0]

    valid = await check()
    assert valid.update_available and valid.upstream_digest == "9" * 64
    assert valid.installed_digest == "e" * 64
    assert valid.can_auto_execute
    legacy = states.read(str(iid))
    legacy["upstream_identity"].pop("permissions", None)
    states.write(str(iid), legacy)
    with pytest.raises(HTTPException) as stale_proof:
        await _apply_uv_update(iid, checked_at=valid.last_checked_at)
    assert stale_proof.value.status_code == 409
    valid = await check()
    with pytest.raises(HTTPException) as substituted:
        await _apply_uv_update(
            iid,
            checked_at=valid.last_checked_at,
            candidate_git_source={**git_source, "commit_sha": "f" * 40},
        )
    assert substituted.value.status_code == 422
    assert not store.jobs()

    entry.source_tree_sha256 = None
    entry.version = "1.1.0"
    incomplete = await check()
    assert not incomplete.can_auto_execute
    assert incomplete.last_check_error
    assert incomplete.last_successful_check_at == valid.last_successful_check_at
    assert incomplete.installed_digest == "e" * 64
    assert not store.jobs()

    entry.source_tree_sha256 = "9" * 64
    entry.raw_manifest_json = inference_manifest_bytes(
        "rapidocr", entry.version
    ).decode()
    checked = await check()
    assert checked.upstream_available_version == "1.1.0"
    with pytest.raises(HTTPException) as stale:
        await _apply_uv_update(iid, checked_at=valid.last_checked_at)
    assert stale.value.status_code == 409
    topology.get_plugin_asset_approval.return_value = _ocr_assets(
        "1.0.0", approved=False
    )
    with pytest.raises(HTTPException) as unapproved:
        await _apply_uv_update(iid, checked_at=checked.last_checked_at)
    assert unapproved.value.status_code == 422
    assert not store.jobs()
    topology.get_plugin_asset_approval.return_value = _ocr_assets(
        "1.0.0", approved=True
    )
    queued = await _apply_uv_update(iid, checked_at=checked.last_checked_at)
    payload = store.read(f"{queued.id}.json")["payload"]
    assert uuid.UUID(payload["candidate_installation_id"]) != iid
    assert payload["expected_asset_revision"] == 2
    assert payload["candidate_version"] == "1.1.0"
    assert payload["candidate_git_source"] == git_source
    assert payload["catalog_verified_official"] is True
    proof = payload["catalog_expected_identity"]
    assert proof["expected_git_source"] == git_source
    assert proof["expected_source_tree_sha256"] == "9" * 64
    assert proof["expected_lockfile_sha256"] == "a" * 64
    assert proof["expected_target_arch"] == ("arm64" if ssh else "amd64")
    if ssh:
        assert payload["remote_node_id"] == str(ssh_remote_node_id)
        assert "ephemeral_credential_id" not in payload
        assert "ssh_private_key" not in payload
        assert "ssh_password" not in payload


@pytest.mark.asyncio
async def test_uv_candidate_approval_is_job_scoped_and_smoke_uses_approved_variant(
    f08_updates, monkeypatch
):
    from app.api.v1 import admin_plugin_installations as installations
    from fastapi import HTTPException

    store, _, topology, flight = f08_updates
    source = uuid.UUID(flight.installation_id)
    target = uuid.uuid4()
    plan = _ocr_plan()
    topology.get_plugin_installation.return_value = _sample_installation(
        inst_id=target, execution_mode="uv_venv", version="1.1.0", weight_plan=plan
    )
    states = {
        source: _ocr_assets("1.0.0", approved=True),
        target: _ocr_assets("1.1.0", approved=False),
    }
    topology.get_plugin_asset_approval = AsyncMock(side_effect=states.__getitem__)
    monkeypatch.setattr(installations, "InferenceTopologyData", lambda db: topology)
    monkeypatch.setattr(
        installations, "plugin_deploy_operations_directory", lambda: store.directory
    )
    job = store.reserve(
        action="update_inference_plugin",
        payload={
            "installation_id": str(source),
            "expected_revision": 2,
            "candidate_installation_id": str(target),
            "expected_asset_revision": 2,
            **_manual_uv_update(),
            "candidate_git_source": {
                "repo": "team/plugins",
                "ref": "main",
                "subdir": "plugins/inference/rapidocr",
                "commit_sha": "a" * 40,
            },
        },
        requested_by_id=str(uuid.uuid4()),
        requested_by_role="super_admin",
        expected_deployment="local",
        expected_runner_id="runner-f08",
    )
    store.publish(job["id"])
    store.claim_next_job(deployment="local", runner_id="runner-f08")
    actor = SimpleNamespace(role=installations.PLUGIN_DEPLOYER_ROLE)
    db = AsyncMock()
    grant = _ocr_assets("1.1.0", approved=True).decision.model_copy(
        update={"weight_job_id": uuid.UUID(job["id"])}
    )
    written = PluginAssetApprovalState(revision=2, decision=grant)
    topology.set_plugin_asset_approval = AsyncMock(
        return_value=written.model_dump(mode="json")
    )

    for iid, data in (
        (source, grant),
        (target, grant.model_copy(update={"approved": []})),
    ):
        with pytest.raises(HTTPException) as rejected:
            await installations.set_asset_approval(iid, data, None, db, actor)
        assert rejected.value.status_code == 409
    result = await installations.set_asset_approval(target, grant, None, db, actor)
    states[target] = PluginAssetApprovalState.model_validate(result)
    topology.registry_facts = AsyncMock(
        return_value=SimpleNamespace(
            extra_params={
                "plugin_update_candidate": {
                    "job_id": job["id"],
                    "previous_installation_id": str(source),
                }
            }
        )
    )
    monkeypatch.setattr(deployments_api, "_assert_runner_node_binding", AsyncMock())
    monkeypatch.setattr(
        deployments_api.plugin_cutover, "lock_identity", AsyncMock(return_value=True)
    )
    monkeypatch.setattr(
        deployments_api.plugin_cutover, "decision", AsyncMock(return_value=None)
    )
    db.scalar.return_value = True
    port = AsyncMock()
    port.execute.return_value = SimpleNamespace(
        results=(SimpleNamespace(result=(), score=None, model_version="1.1.0"),)
    )
    with (
        patch(
            "app.services.inference_backend_control.backend_control_service",
            return_value=AsyncMock(),
        ),
        patch(
            "app.services.storage.storage_service.client.put_object",
            side_effect=OSError,
        ),
        patch(
            "app.services.inference_model_execution.candidate_trial_model_execution_port",
            return_value=port,
        ),
    ):
        await deployments_api.run_runner_installation_fixed_sample_smoke(
            target,
            deployments_api.RunnerCandidateSmokeIn(previous_installation_id=source),
            request=MagicMock(),
            db=db,
            _admin=actor,
        )
    request = port.execute.await_args.args[0]
    assert request.required_instance_id == target
    assert request.context["model_variants"] == {"lang": "en"}
    assert request.context["model_id"] == "rapidocr-v4"


@pytest.mark.asyncio
async def test_device_and_asset_manifest_reconfirm_deferred_busy_and_superseded_links(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    """R7: Device change and asset_manifest_sha256 drift require reconfirmation; busy scheduled auto-apply records deferred_busy; superseded links surface."""
    from types import SimpleNamespace
    from unittest.mock import AsyncMock, MagicMock, patch

    from app.api.v1 import admin_plugin_deployments as deployments_api
    from app.services.plugin_update_service import (
        PluginUpdateStateStore,
        evaluate_installation_update_status,
    )

    ev_dev = evaluate_installation_update_status(
        installation_id=str(uuid.uuid4()),
        plugin_id="rapidocr",
        execution_mode="container",
        policy="auto_compatible_idle",
        installed_version="1.0.0",
        installed_artifact=f"ghcr.io/yoao-labs/rapidocr@sha256:{'a' * 64}",
        upstream_version="1.0.1",
        upstream_artifact=f"ghcr.io/yoao-labs/rapidocr@sha256:{'b' * 64}",
        installed_device="cpu",
        upstream_device="cuda",
        installed_asset_manifest_sha256="1" * 64,
        upstream_asset_manifest_sha256="2" * 64,
    )
    assert ev_dev.requires_reconfirmation is True
    assert ev_dev.can_auto_execute is False
    assert any("设备类型" in r for r in ev_dev.reconfirmation_reasons)
    assert any("asset_manifest_sha256" in r for r in ev_dev.reconfirmation_reasons)

    ops_dir = tmp_path / "ops-r7"
    store = PluginDeployJobStore(ops_dir)
    inst_id = uuid.uuid4()
    inst_resp = _sample_installation(inst_id=inst_id, version="1.0.0", digest_char="a")
    store.record_node_heartbeat(
        {
            "deployment": "local",
            "runner_id": "runner-r7",
            "host_os": "linux",
            "host_arch": "amd64",
            "python_version": "3.11",
            "docker_network": "yoao-plugins",
            "allowed_image_hosts": ["ghcr.io"],
            "allowed_ports": [18210, 18211],
            "occupied_ports": [18210],
            "available_gpus": [],
            "owned_installations": [str(inst_id)],
            "ssh_targets": [],
        }
    )
    state_store = PluginUpdateStateStore(ops_dir)
    state_store.write(
        str(inst_id),
        {
            "policy": "auto_compatible_idle",
            "tracked_image_ref": "ghcr.io/yoao-labs/rapidocr-cpu:v1",
            "supersedes_installation_id": str(uuid.uuid4()),
        },
    )
    fake_topology = SimpleNamespace(
        list_plugin_installations=AsyncMock(return_value=[inst_resp]),
        get_plugin_installation=AsyncMock(return_value=inst_resp),
        get_plugin_installation_evidence=AsyncMock(return_value={}),
    )
    monkeypatch.setattr(deployments_api, "get_plugin_deploy_store", lambda: store)
    with (
        patch(
            "app.services.plugin_egress_settings.get_inference_security_profile",
            return_value="default",
        ),
        patch(
            "app.services.inference_topology_data.InferenceTopologyData",
            return_value=fake_topology,
        ),
        patch(
            "app.services.plugin_catalog_sync.get_cached_official_plugin_catalog",
            return_value=MagicMock(items=[], warnings=[]),
        ),
        patch(
            "app.services.plugin_image_resolver.resolve_oci_image_reference",
            new=AsyncMock(
                return_value={
                    "resolved_image": f"ghcr.io/yoao-labs/rapidocr-cpu@sha256:{'b' * 64}",
                    "version": "1.0.1",
                    "ui": None,
                }
            ),
        ),
        patch.object(
            deployments_api,
            "_inspect_installation_in_flight",
            new=AsyncMock(
                return_value=deployments_api.RunnerInstallationInFlightOut(
                    installation_id=str(inst_id),
                    registry_id=str(inst_resp.registry_id),
                    status="active",
                    revision=1,
                    in_flight_jobs=2,
                    idle=False,
                )
            ),
        ),
    ):
        with patch(
            "app.services.plugin_catalog_sync.sync_official_plugin_catalog",
            new=AsyncMock(return_value=SimpleNamespace(items=[], warnings=[])),
        ):
            result = await deployments_api.scheduled_plugin_updates(MagicMock())
        items = (await deployments_api.list_plugin_update_statuses(MagicMock())).items
    assert result["checked_count"] == 1
    assert result["dispatched_job_ids"] == []
    assert len(items) == 1
    assert items[0].last_result is not None
    assert items[0].last_result.status == "deferred_busy"
    assert items[0].supersedes_installation_id is not None


@pytest.fixture
def f08_updates(tmp_path: Path, monkeypatch: pytest.MonkeyPatch):
    store = PluginDeployJobStore(tmp_path / "queue")
    previous_id = str(uuid.uuid4())
    inst = _sample_installation(version="1.1.0", digest_char="b")
    current_id = str(inst.installation.installation_id)
    store.record_node_heartbeat(
        {
            "deployment": "local",
            "runner_id": "runner-f08",
            "host_os": "linux",
            "host_arch": "amd64",
            "docker_network": "yoao-plugins",
            "allowed_image_hosts": ["ghcr.io"],
            "allowed_git_hosts": ["github.com"],
            "uv_available": True,
            "execution_modes": ["container", "uv_venv"],
            "allowed_ports": [18210, 18211],
            "occupied_ports": [18210],
            "available_gpus": [],
            "owned_installations": [previous_id, current_id],
            "ssh_targets": [],
        }
    )
    topology = SimpleNamespace(
        list_plugin_installations=AsyncMock(return_value=[inst]),
        get_plugin_installation=AsyncMock(return_value=inst),
        get_plugin_installation_evidence=AsyncMock(return_value={}),
    )
    inflight = deployments_api.RunnerInstallationInFlightOut(
        installation_id=current_id,
        registry_id=str(inst.registry_id),
        status="active",
        revision=inst.installation.revision,
        in_flight_jobs=0,
        idle=True,
    )
    monkeypatch.setattr(deployments_api, "get_plugin_deploy_store", lambda: store)
    monkeypatch.setattr(
        "app.services.inference_topology_data.InferenceTopologyData",
        lambda db: topology,
    )
    monkeypatch.setattr(
        "app.services.plugin_egress_settings.get_inference_security_profile",
        lambda: "default",
    )
    monkeypatch.setattr(
        "app.services.plugin_catalog_sync.get_cached_official_plugin_catalog",
        lambda: SimpleNamespace(items=[], warnings=[]),
    )
    monkeypatch.setattr(
        "app.services.plugin_image_resolver.resolve_oci_image_reference",
        AsyncMock(
            return_value={
                "resolved_image": f"ghcr.io/yoao-labs/rapidocr-cpu@sha256:{'c' * 64}",
                "version": "1.2.0",
                "ui": None,
            }
        ),
    )
    monkeypatch.setattr(
        deployments_api,
        "_inspect_installation_in_flight",
        AsyncMock(return_value=inflight),
    )
    monkeypatch.setattr(deployments_api.AuditService, "log", AsyncMock())
    return store, previous_id, topology, inflight


async def _f08_beat():
    return await deployments_api.run_shared_plugin_update_check_and_auto_apply(
        AsyncMock(), sync_catalog=False, auto_apply_idle=True, trigger="scheduled"
    )


def _candidate_ui(*, title="Inspection", propose=False):
    method = {
        "name": "inspect",
        "read_only": True,
        "output_kind": "ui_view",
        "timeout_ms": 1000,
        "input_schema": {"type": "object", "additionalProperties": False},
    }
    panel = {
        "id": "inspect",
        "title": title,
        "slot": "workbench.inspector",
        "renderer": "declarative",
        "contexts": ["annotate:image"],
        "methods": ["inspect"],
        "initial_method": "inspect",
    }
    methods = [method]
    if propose:
        panel["proposal_methods"] = ["propose"]
        methods.append(
            {
                **method,
                "name": "propose",
                "read_only": False,
                "output_kind": "proposal_bundle",
            }
        )
    return {"panels": [panel], "rpc_methods": methods}


def _approval_installation(topology, iid, *, uv=False, ui=None, tier="official"):
    sample = _sample_installation(
        inst_id=iid, execution_mode="uv_venv" if uv else "container"
    )
    installed = sample.installation
    manifest = installed.manifest.model_dump(mode="json")
    manifest["ui"] = ui
    installation = installed.model_copy(
        update={
            "manifest": PluginManifest.model_validate(manifest),
            "source_tier": tier,
        }
    )
    prepared = sample.model_copy(update={"installation": installation})
    topology.list_plugin_installations.return_value = [prepared]
    topology.get_plugin_installation.return_value = prepared


@pytest.mark.parametrize(
    "change", ["added", "proposal", "copy", "absent", "unverified"]
)
async def test_official_uv_ui_approval_uses_serialized_catalog_manifest(
    f08_updates, monkeypatch, change
):
    from fastapi import HTTPException
    from app.services import plugin_catalog_sync as catalogs

    store, _, topology, flight = f08_updates
    iid = uuid.UUID(flight.installation_id)
    installed_ui = _candidate_ui() if change in {"proposal", "copy"} else None
    _approval_installation(topology, iid, uv=True, ui=installed_ui)
    candidate_ui = {
        "added": _candidate_ui(),
        "proposal": _candidate_ui(propose=True),
        "copy": _candidate_ui(title="Copy edit only"),
    }.get(change)
    raw = (
        None
        if change == "unverified"
        else inference_manifest_bytes(
            "rapidocr", "1.1.0", **({"ui": candidate_ui} if candidate_ui else {})
        ).decode()
    )
    candidate_tree = "b" * 64
    commit = "a" * 40
    entry = catalogs.RemoteCatalogPluginItemOut.model_validate(
        {
            "catalog_id": "rapidocr",
            "category": "inference",
            "extension_point": "inference",
            "scope_tier": "platform",
            "display_name": "RapidOCR",
            "version": "1.1.0",
            "publisher": "YOAO",
            "license": "Apache-2.0",
            "summary": "OCR",
            "homepage": "https://example.com/rapidocr",
            "source_url": "https://example.com/rapidocr",
            "repo_path": "plugins/inference/rapidocr",
            "commit_sha": commit,
            "content_hash": "c" * 64,
            "source_tree_sha256": candidate_tree,
            "lockfile_sha256": "d" * 64,
            "capabilities": ["inference"],
            "raw_manifest_json": raw,
            "target_artifacts": [
                {
                    "os": "linux",
                    "arch": "amd64",
                    "device": "cpu",
                    "execution_mode": "uv_venv",
                    "entrypoint": ["python", "serve.py"],
                    "lockfile": "uv.lock",
                    "lockfile_sha256": "d" * 64,
                }
            ],
        }
    )
    snapshot = catalogs.RemotePluginCatalogResponse(
        source_repo="YOAO-Labs/YOAO-Plugins",
        ref="main",
        commit_sha=commit,
        cached=True,
        items=[entry],
    )
    serialized = snapshot.model_dump_json()
    monkeypatch.setattr(
        catalogs,
        "get_cached_official_plugin_catalog",
        lambda: catalogs.RemotePluginCatalogResponse.model_validate_json(serialized),
    )
    states = PluginUpdateStateStore(store.directory)
    states.record_installed_source_snapshot(str(iid), source_tree_sha256="e" * 64)
    states.set_policy(str(iid), policy="auto_compatible_idle")

    (status,), jobs = await _f08_beat()
    assert status.upstream_digest == candidate_tree
    diff = status.ui_approval_diff
    if change in {"copy", "absent"}:
        assert not status.requires_reconfirmation
        assert len(jobs) == 1
        if change == "copy":
            assert diff.panels_changed[0].copy_only
        else:
            assert diff is None
        queued_id = jobs[0]["id"]
    else:
        assert not jobs
        assert status.requires_reconfirmation
        assert diff.candidate_artifact_digest == candidate_tree
        assert diff.missing_capabilities == (
            ["ui_manifest_unverified"] if change == "unverified" else []
        )
        if change == "proposal":
            assert diff.panels_changed[0].proposal_methods_added == ["propose"]
        if change == "added":
            assert diff.panels_added[0].id == "inspect"
        with pytest.raises(HTTPException) as denied:
            await _apply_uv_update(iid, checked_at=status.last_checked_at)
        assert denied.value.status_code == 422
        with pytest.raises(HTTPException) as unbound:
            await _apply_uv_update(
                iid, confirm_permission_expansion=True, allow_incompatible=True
            )
        assert unbound.value.status_code == 409
        queued = await _apply_uv_update(
            iid,
            checked_at=status.last_checked_at,
            confirm_permission_expansion=True,
            allow_incompatible=True,
        )
        queued_id = queued.id
    payload = store.read(f"{queued_id}.json")["payload"]
    assert payload["candidate_git_source"]["commit_sha"] == commit
    assert (
        payload["catalog_expected_identity"]["expected_source_tree_sha256"]
        == candidate_tree
    )


@pytest.mark.parametrize(
    "source",
    ["registry-ui", "registry-absent", "malformed-ui", "unbound-config", "cache"],
)
async def test_oci_ui_approval_requires_digest_bound_registry_manifest(
    f08_updates, monkeypatch, source
):
    import httpx

    from fastapi import HTTPException
    from app.services import plugin_image_resolver as images

    store, _, topology, flight = f08_updates
    iid = uuid.UUID(flight.installation_id)
    installed_ui = _candidate_ui() if source in {"cache", "registry-absent"} else None
    _approval_installation(topology, iid, ui=installed_ui)
    ref = "ghcr.io/yoao-labs/rapidocr-cpu"
    tag = f"{ref}:next"
    raw = {
        "plugin_id": "rapidocr",
        "version": "1.1.0",
        "device": "cpu",
        **({"ui": _candidate_ui()} if source == "registry-ui" else {}),
    }
    if source == "malformed-ui":
        raw["ui"] = []
    cfg = json.dumps(
        {
            "os": "linux",
            "architecture": "amd64",
            "config": {"Labels": {"io.yoao.plugin.manifest": json.dumps(raw)}},
        }
    ).encode()
    sha = f"sha256:{hashlib.sha256(cfg).hexdigest()}"
    manifest_doc = json.dumps(
        {
            "config": {
                "digest": "sha256:" + "f" * 64 if source == "unbound-config" else sha
            }
        }
    ).encode()
    digest = f"sha256:{hashlib.sha256(manifest_doc).hexdigest()}"
    image = f"{ref}@{digest}"
    heartbeat_row = deployments_api.RunnerCatalogImageIn.model_validate(
        {
            "image": image,
            "repo_tag": tag,
            "registry_host": "ghcr.io",
            "repository": "yoao-labs/rapidocr-cpu",
            "digest": digest,
            "source": "local",
            "plugin_id": "rapidocr",
            "version": "1.1.0",
        }
    )
    store.record_node_heartbeat(
        {
            **store.heartbeat("local"),
            "catalog_images": [json.loads(heartbeat_row.model_dump_json())],
        }
    )

    def registry(request):
        if source == "cache":
            raise httpx.ConnectError("registry is unavailable", request=request)
        if "/manifests/" in request.url.path:
            return httpx.Response(200, content=manifest_doc)
        return httpx.Response(200, content=cfg)

    async def resolve_http(*args, **kwargs):
        async with httpx.AsyncClient(transport=httpx.MockTransport(registry)) as client:
            return await resolve_oci_image_reference(
                *args, **kwargs, http_client=client
            )

    monkeypatch.setattr(images, "resolve_oci_image_reference", resolve_http)
    states = PluginUpdateStateStore(store.directory)
    states.set_policy(str(iid), policy="auto_compatible_idle", tracked_image_ref=tag)
    (status,), jobs = await _f08_beat()
    assert status.candidate_artifact == image
    if source == "registry-absent":
        assert status.ui_approval_diff.panels_removed[0].id == "inspect"
        assert status.compatible and len(jobs) == 1
    else:
        assert not jobs
        assert status.requires_reconfirmation
        diff = status.ui_approval_diff
        assert diff.candidate_artifact_digest == digest
        if source == "registry-ui":
            assert diff.panels_added[0].id == "inspect"
        elif source == "malformed-ui":
            assert diff.compatibility_errors == ["ui must be an object"]
        else:
            assert diff.missing_capabilities == ["ui_manifest_unverified"]
            assert not diff.panels_removed
        if source == "cache":
            with pytest.raises(HTTPException) as denied:
                await _apply_uv_update(iid, checked_at=status.last_checked_at)
            assert denied.value.detail["error_code"] == "plugin_update_incompatible"
            queued = await _apply_uv_update(
                iid,
                checked_at=status.last_checked_at,
                confirm_permission_expansion=True,
                allow_incompatible=True,
            )
            assert (
                store.read(f"{queued.id}.json")["payload"]["candidate_image"] == image
            )


@pytest.mark.parametrize("source_kind", ["git", "offline", "tracked"])
async def test_manual_uv_candidate_approval_uses_submitted_source_not_old_check(
    f08_updates, tmp_path, monkeypatch, source_kind
):
    from fastapi import HTTPException
    from app.services.plugin_offline_bundle import (
        BundleDiskFileSpec,
        write_offline_bundle_tar_gz_to_path,
    )
    from scripts.ops import plugin_source_inspection
    from yoao._plugin_uv import (
        compute_source_tree_sha256,
        materialize_local_source_snapshot,
    )

    store, _, topology, flight = f08_updates
    iid = uuid.UUID(flight.installation_id)
    _approval_installation(
        topology, iid, uv=True, ui=_candidate_ui(), tier="third_party"
    )
    store.record_node_heartbeat(
        {**store.heartbeat("local"), "allowed_build_roots": [str(tmp_path)]}
    )
    source_dir = tmp_path / "candidate"
    source_dir.mkdir()
    target = {
        "arch": "amd64",
        "device": "cpu",
        "execution_mode": "uv_venv",
        "entrypoint": ["python", "serve.py"],
    }
    files = inference_source_files("rapidocr", "1.1.0", [target])
    candidate_manifest = json.loads(files["manifest.json"])
    candidate_manifest.update(
        ui=_candidate_ui(propose=True), capabilities=["inference"]
    )
    files["manifest.json"] = json.dumps(candidate_manifest).encode()
    for name, content in files.items():
        (source_dir / name).write_bytes(content)

    runner = SimpleNamespace(
        state_root=tmp_path,
        host_os="linux",
        host_arch="amd64",
        allowed_build_roots=[str(tmp_path)],
        allowed_git_hosts=["github.com"],
    )
    tree = compute_source_tree_sha256(source_dir)
    if source_kind == "git":

        def materialize_git(_git, dest, *, allowed_git_hosts):
            assert allowed_git_hosts == ["github.com"]
            return materialize_local_source_snapshot(
                source_dir, dest, allowed_roots=[tmp_path]
            )

        monkeypatch.setattr(
            plugin_source_inspection, "materialize_git_source_snapshot", materialize_git
        )
        descriptor = {
            "repo": "example/plugins",
            "ref": "main",
            "subdir": "plugins/rapidocr",
            "commit_sha": "a" * 40,
        }
        inspect_payload = {"git_source": descriptor, "offline_bundle": False}
    else:
        archive = tmp_path / "rapidocr.tar.gz"
        write_offline_bundle_tar_gz_to_path(
            archive,
            plan={
                "execution_mode": "uv_venv",
                "plugin_id": "rapidocr",
                "plugin_version": "1.1.0",
                "target_os": "linux",
                "target_arch": "amd64",
                "target_python_version": "3.12.12",
                "device": "cpu",
                "host_port": 18000,
                "container_port": 8000,
                "complete": True,
                "restricted_weights": [],
                "uv_source_dir": str(source_dir),
                "uv_entrypoint": target["entrypoint"],
                "uv_lockfile_sha256": hashlib.sha256(files["uv.lock"]).hexdigest(),
                "source_tree_sha256": tree,
                "selected_extras": [],
                "python_requirement": ">=3.11,<3.13",
                "runtime_prerequisites": {
                    "os": "linux",
                    "target_arch": "amd64",
                    "device": "cpu",
                    "execution_mode": "uv_venv",
                    "network_access_required": False,
                    "required_commands": ["uv"],
                },
            },
            artifact_files=[
                BundleDiskFileSpec(f"package/{name}", source_dir / name, "Apache-2.0")
                for name in files
            ],
        )
        descriptor = {
            "path": str(archive),
            "source_tree_sha256": tree,
            "offline_bundle_sha256": hashlib.sha256(archive.read_bytes()).hexdigest(),
        }
        inspect_payload = {
            "local_source": {"path": str(archive)},
            "offline_bundle": True,
        }

    inspected = plugin_source_inspection.inspect_source(
        runner, {"payload": {"device": "cpu", **inspect_payload}}
    )
    snapshot = deployments_api.InspectedPluginSourceOut.model_validate_json(
        json.dumps(inspected)
    )
    inspect = AsyncMock(return_value=snapshot)
    monkeypatch.setattr(deployments_api, "_inspect_source", inspect)
    states = PluginUpdateStateStore(store.directory)
    states.record_installed_source_snapshot(str(iid), source_tree_sha256="e" * 64)
    earlier = {"path": str(tmp_path / "earlier"), "source_tree_sha256": "e" * 64}
    states.merge_check_state(
        str(iid),
        {
            "last_checked_at": "2026-12-27T11:00:00+00:00",
            "upstream_source_tree_sha256": earlier["source_tree_sha256"],
            "upstream_local_source": earlier,
            "upstream_ui": None,
            "upstream_ui_digest": earlier["source_tree_sha256"],
        },
    )

    request_field = (
        "candidate_git_source" if source_kind == "git" else "candidate_local_source"
    )
    if source_kind == "tracked":
        states.record_installed_source_snapshot(
            str(iid),
            source_tree_sha256=earlier["source_tree_sha256"],
            tracked_source={"local_source": descriptor, "source_tier": "third_party"},
        )
        states.set_policy(str(iid), policy="auto_compatible_idle")
        (status,), jobs = await _f08_beat()
        assert not jobs
        assert status.ui_approval_diff.candidate_artifact_digest == tree
        assert status.ui_approval_diff.panels_changed[0].proposal_methods_added == [
            "propose"
        ]
        apply_args = {"checked_at": status.last_checked_at}
    else:
        apply_args = {request_field: descriptor}
    with pytest.raises(HTTPException) as denied:
        await _apply_uv_update(iid, approved_source_snapshot=True, **apply_args)
    assert (
        denied.value.detail["error_code"]
        == "plugin_update_permission_reconfirm_required"
    )
    diff = denied.value.detail["ui_approval_diff"]
    assert diff["candidate_artifact_digest"] == tree
    assert diff["panels_changed"][0]["proposal_methods_added"] == ["propose"]
    assert not store.jobs()
    inspection = inspect.await_args.args[0]
    assert inspection.offline_bundle == (source_kind != "git")
    if source_kind == "offline":
        stale = {**descriptor, "offline_bundle_sha256": "f" * 64}
        with pytest.raises(HTTPException) as mismatched:
            await _apply_uv_update(
                iid,
                approved_source_snapshot=True,
                confirm_permission_expansion=True,
                **{request_field: stale},
            )
        assert mismatched.value.status_code == 422
        assert not store.jobs()
    queued = await _apply_uv_update(
        iid,
        approved_source_snapshot=True,
        confirm_permission_expansion=True,
        **apply_args,
    )
    payload = store.read(f"{queued.id}.json")["payload"]
    assert payload[request_field] == descriptor
    assert payload["catalog_expected_identity"]["expected_source_tree_sha256"] == tree
    assert (
        payload["catalog_expected_identity"]["expected_lockfile_sha256"]
        == inspected["lockfile_sha256"]
    )


@pytest.mark.asyncio
@pytest.mark.parametrize("prior_status", ["succeeded", "failed"])
async def test_f08_busy_after_terminal_job_survives_replay_pruning_and_idle_retry(
    f08_updates, prior_status: str
) -> None:
    store, previous_id, _, inflight = f08_updates
    current_id = inflight.installation_id
    source_id = previous_id if prior_status == "succeeded" else current_id
    states = PluginUpdateStateStore(store.directory)
    states.set_policy(
        source_id,
        policy="auto_compatible_idle",
        tracked_image_ref="ghcr.io/yoao-labs/rapidocr-cpu:v1",
    )
    job = store.reserve(
        action="update_inference_plugin",
        payload={
            "installation_id": source_id,
            "expected_revision": 2,
            "candidate_image": f"ghcr.io/yoao-labs/rapidocr-cpu@sha256:{'b' * 64}",
        },
        requested_by_id=str(uuid.uuid4()),
        requested_by_role="super_admin",
        expected_deployment="local",
        expected_runner_id="runner-f08",
    )
    store.publish(job["id"])
    progress = deployments_api.RunnerProgressIn(
        deployment="local",
        runner_id="runner-f08",
        status=prior_status,
        phase="complete",
        message="previous update",
        result={
            "outcome": prior_status,
            "candidate_installation_id": current_id
            if prior_status == "succeeded"
            else None,
        },
    )
    completed = await deployments_api.report_plugin_deploy_job_progress(
        uuid.UUID(job["id"]), progress, SimpleNamespace(state=SimpleNamespace())
    )

    async def status():
        return (await deployments_api.list_plugin_update_statuses(AsyncMock())).items[0]

    prior = (await status()).last_result
    assert prior.job_id == job["id"]
    assert prior.status == prior_status
    assert prior.at == completed.updated_at
    after_late_busy = states.record_cutover_outcome(
        current_id,
        job_id="sched-defer-late",
        status="deferred_busy",
        message="older busy observation",
        trigger="scheduled",
        at=job["created_at"],
    )
    assert after_late_busy["last_result"]["job_id"] == job["id"]
    inflight.idle = False
    for count in (2, 3):
        inflight.in_flight_jobs = count
        items, dispatched = await _f08_beat()
        assert dispatched == []
        assert items[0].active_job is None
        deferred = items[0].last_result
        assert deferred.status == "deferred_busy"
        assert deferred.trigger == "scheduled"
        assert deferred.job_id.startswith("sched-defer-")
        assert deferred.job_id != prior.job_id
        assert str(count) in deferred.message
        assert deferred.at == states.read(current_id)["last_result"]["at"]
        assert (await status()).last_result == deferred
        prior = deferred
    assert [j["id"] for j in store.jobs()] == [job["id"]]

    await deployments_api.report_plugin_deploy_job_progress(
        uuid.UUID(job["id"]), progress, SimpleNamespace(state=SimpleNamespace())
    )
    store.prune_jobs(statuses=[prior_status])
    assert store.jobs() == []
    assert (await status()).last_result == deferred

    inflight.idle = True
    inflight.in_flight_jobs = 0
    idle, dispatched = await _f08_beat()
    assert len(dispatched) == 1
    assert idle[0].active_job.id == dispatched[0]["id"]
    assert idle[0].active_job.trigger == "scheduled"
    again, duplicates = await _f08_beat()
    assert duplicates == []
    assert again[0].active_job == idle[0].active_job
    assert again[0].last_result == deferred
    assert [j["id"] for j in store.jobs()] == [dispatched[0]["id"]]

    await deployments_api.report_plugin_deploy_job_progress(
        uuid.UUID(dispatched[0]["id"]),
        deployments_api.RunnerProgressIn(
            deployment="local",
            runner_id="runner-f08",
            status="failed",
            phase="complete",
            message="candidate failed",
        ),
        SimpleNamespace(state=SimpleNamespace()),
    )
    store.prune_jobs(statuses=["failed"])
    final = await status()
    assert final.active_job is None
    assert final.last_result.job_id == dispatched[0]["id"]
    assert final.last_result.status == "failed"


@pytest.mark.asyncio
async def test_f08_concurrent_manual_and_scheduled_apply_share_one_job(
    f08_updates,
) -> None:
    import asyncio

    store, _, topology, inflight = f08_updates
    PluginUpdateStateStore(store.directory).set_policy(
        inflight.installation_id,
        policy="auto_compatible_idle",
        tracked_image_ref="ghcr.io/yoao-labs/rapidocr-cpu:v1",
    )
    scheduler_submitting = asyncio.Event()
    manual_submitted = asyncio.Event()

    async def get_installation(_installation_id):
        if not scheduler_submitting.is_set():
            scheduler_submitting.set()
            await manual_submitted.wait()
        return topology.get_plugin_installation.return_value

    topology.get_plugin_installation.side_effect = get_installation
    async with asyncio.timeout(5), asyncio.TaskGroup() as tasks:
        scheduled = tasks.create_task(_f08_beat())
        await scheduler_submitting.wait()
        applied = await deployments_api.enqueue_plugin_installation_update_job(
            AsyncMock(),
            installation_id=uuid.UUID(inflight.installation_id),
            apply_in=deployments_api.PluginUpdateApplyIn(),
            actor=IdentityActorFacts(
                id=uuid.uuid4(),
                name="Admin",
                email="admin@example.com",
                role=UserRole.SUPER_ADMIN,
                is_active=True,
            ),
            request=None,
        )
        manual_submitted.set()
    items, dispatched = scheduled.result()
    assert dispatched == []
    assert items[0].active_job.id == applied.id
    assert [job["id"] for job in store.jobs()] == [applied.id]
    current = (await deployments_api.list_plugin_update_statuses(AsyncMock())).items[0]
    assert current.active_job.id == applied.id
    assert current.active_job.trigger == "manual"


def test_f08_terminal_order_uses_completion_time_even_with_an_active_job() -> None:
    update = {
        "action": "update_inference_plugin",
        "payload": {"installation_id": "a"},
    }
    jobs = [
        {**update, "id": "active", "status": "running"},
        {
            **update,
            "id": "short",
            "status": "failed",
            "created_at": "2026-12-20T09:05:00+08:00",
            "updated_at": "2026-12-20T09:30:00+08:00",
        },
        {
            **update,
            "id": "long",
            "status": "succeeded",
            "created_at": "2026-12-20T01:00:00Z",
            "updated_at": "2026-12-20T02:00:00Z",
        },
    ]
    active, terminal = plugin_update_service.find_installation_update_jobs(
        SimpleNamespace(jobs=lambda: jobs), "a"
    )
    assert active["id"] == "active"
    assert terminal["id"] == "long"
    stale = {"job_id": "long", "status": "failed", "at": "2026-12-20T01:59:00Z"}
    latest = plugin_update_service.derive_last_result_from_job(terminal, stale)
    assert latest["status"] == "succeeded"
    assert latest["at"] == "2026-12-20T02:00:00Z"
    assert plugin_update_service.derive_last_result_from_job(jobs[1], latest) == latest


def test_f08_committed_cutover_stays_pending_until_acknowledged() -> None:
    job = {
        "id": "recovered",
        "status": "interrupted",
        "requires_inspection": True,
        "updated_at": "2026-12-20T02:00:00Z",
        "payload": {"installation_id": "a"},
        "result": {
            "outcome": "cutover_committed",
            "candidate_installation_id": "b",
            "active_installation_id": "b",
            "requires_inspection": True,
        },
    }
    assert plugin_update_service.derive_last_result_from_job(job, None) is None
    job["requires_inspection"] = False
    result = plugin_update_service.derive_last_result_from_job(job, None)
    assert result["status"] == "succeeded"
    assert result["candidate_installation_id"] == "b"
    assert "已核查" in result["message"]
    assert job["status"] == "interrupted"
    job["result"]["active_installation_id"] = "a"
    assert (
        plugin_update_service.derive_last_result_from_job(job, None)["status"]
        == "failed"
    )


def test_f08_checks_and_outcomes_have_independent_clocks(tmp_path: Path) -> None:
    states = PluginUpdateStateStore(tmp_path)
    states.set_policy("a", policy="pinned")
    states.record_cutover_outcome(
        "a",
        job_id="halt",
        status="rollback_failed_halted",
        message="rollback failed",
        traffic_halted=True,
        at="2026-12-20T01:00:00Z",
    )
    checked = states.merge_check_state(
        "a",
        {
            "last_checked_at": "2026-12-20T02:00:00Z",
            "last_successful_check_at": "2026-12-20T02:00:00Z",
            "upstream_artifact": "image@sha256:" + "a" * 64,
            "policy": "notify_only",
            "traffic_halted": False,
            "last_result": None,
        },
    )
    assert checked["policy"] == "pinned"
    assert checked["traffic_halted"] is True
    assert checked["last_result"]["job_id"] == "halt"
    late_check = states.merge_check_state(
        "a",
        {
            "last_checked_at": "2026-12-20T09:59:00+08:00",
            "last_check_error": "late failure",
            "upstream_artifact": None,
        },
    )
    assert late_check == checked
    deferred = states.record_cutover_outcome(
        "a",
        job_id="sched-defer-1",
        status="deferred_busy",
        message="busy",
        trigger="scheduled",
        at="2026-12-20T01:30:00Z",
    )
    assert deferred["traffic_halted"] is True
    assert deferred["last_result"]["job_id"] == "sched-defer-1"
    assert deferred["last_checked_at"] == "2026-12-20T02:00:00Z"
    late_result = states.record_cutover_outcome(
        "a",
        job_id="halt",
        status="succeeded",
        message="late",
        at="2026-12-20T01:15:00Z",
        candidate_installation_id="b",
        carry_to_candidate=True,
    )
    assert late_result == deferred
    assert states.read("b")["supersedes_installation_id"] is None
    assert states.read("a") == deferred


def test_f08_successor_keeps_newer_outcome_and_check_during_carry(
    tmp_path: Path,
) -> None:
    states = PluginUpdateStateStore(tmp_path)
    target = {"arch": "amd64", "device": "cpu", "os": "linux"}
    states.set_policy("a", policy="auto_compatible_idle")
    states.merge_check_state(
        "a",
        {
            "last_checked_at": "2026-12-20T01:00:00Z",
            "upstream_version": "1.1.0",
            "upstream_device": "cpu",
            "supported_targets": [target],
        },
    )
    states.merge_check_state(
        "b",
        {"last_checked_at": "2026-12-20T03:00:00Z", "upstream_version": "1.2.0"},
    )
    halted = states.record_cutover_outcome(
        "b",
        job_id="later",
        status="rollback_failed_halted",
        message="rollback failed",
        traffic_halted=True,
        at="2026-12-20T04:00:00Z",
    )
    states.record_cutover_outcome(
        "a",
        job_id="first",
        status="succeeded",
        message="updated",
        candidate_installation_id="b",
        carry_to_candidate=True,
        at="2026-12-20T02:00:00Z",
    )
    successor = states.read("b")
    assert successor["supersedes_installation_id"] == "a"
    assert successor["policy"] == "auto_compatible_idle"
    assert successor["last_result"] == halted["last_result"]
    assert successor["traffic_halted"] is True
    assert successor["upstream_version"] == "1.2.0"
    previous = states.read("a")
    assert previous["superseded_by_installation_id"] == "b"
    with pytest.raises(plugin_update_service.PluginUpdateRejectedError):
        states.set_policy("a", policy="pinned")
    updated = states.merge_check_state("a", {"last_checked_at": "2026-12-20T05:00:00Z"})
    assert updated == previous
    states.merge_check_state(
        "b",
        {
            "last_checked_at": "2026-12-20T05:00:00Z",
            "upstream_device": "cpu",
            "supported_targets": [target],
        },
    )
    states.record_cutover_outcome(
        "b",
        job_id="recovered",
        status="succeeded",
        message="updated",
        candidate_installation_id="c",
        carry_to_candidate=True,
        at="2026-12-20T06:00:00Z",
    )
    assert states.read("c")["upstream_device"] == "cpu"
    assert states.read("c")["supported_targets"] == [target]


@pytest.mark.parametrize(
    "installed,upstream,version,tier,available,automatic",
    [
        ("a", "a", "1.0.0", "official", False, False),
        ("a", "a", "2.0.0", "official", False, False),
        ("a", "b", "1.0.0", "official", True, True),
        ("a", "b", "1.0.0", "third_party", True, False),
        (None, "b", "1.1.0", "official", False, False),
        ("a", None, "1.1.0", "official", False, False),
    ],
)
def test_uv_updates_compare_only_installed_and_checked_trees(
    installed, upstream, version, tier, available, automatic
):
    status = evaluate_installation_update_status(
        installation_id="inst-rapidocr",
        plugin_id="rapidocr",
        execution_mode="uv_venv",
        policy="auto_compatible_idle",
        installed_version="1.0.0",
        installed_artifact=None,
        installed_source_tree_sha256=installed and installed * 64,
        installed_commit_sha="1" * 40 if installed else None,
        installed_content_hash="a" * 64,
        installed_source_tier=tier,
        upstream_version=version,
        upstream_source_tree_sha256=upstream and upstream * 64,
        upstream_commit_sha="2" * 40,
        upstream_content_hash="b" * 64,
        upstream_source_tier=tier,
    )
    assert status.update_available is available
    assert status.can_auto_execute is automatic
    assert status.change_classification == ("tag_digest_drift" if available else "none")
    assert status.requires_reconfirmation is (tier == "third_party")
    if not installed:
        assert not status.can_platform_update
        assert any("迁移" in reason for reason in status.blocked_reasons)


@pytest.mark.parametrize("has_receipt", [True, False])
def test_uv_cutover_uses_candidate_receipt_not_latest_check(tmp_path, has_receipt):
    states = PluginUpdateStateStore(tmp_path)
    git = {
        "repo": "YOAO-Labs/YOAO-Plugins",
        "ref": "main",
        "subdir": "plugins/inference/rapidocr",
        "commit_sha": "1" * 40,
    }
    old = {"git_source": git, "source_tier": "official"}
    deployed = {
        "git_source": {**git, "commit_sha": "2" * 40},
        "source_tier": "official",
    }
    states.set_policy("old", policy="auto_compatible_idle")
    states.record_installed_source_snapshot(
        "old", source_tree_sha256="a" * 64, commit_sha="1" * 40, tracked_source=old
    )
    states.merge_check_state(
        "old",
        {
            "last_checked_at": "2026-12-28T11:00:00Z",
            "upstream_source_tree_sha256": "c" * 64,
            "upstream_commit_sha": "3" * 40,
        },
    )
    if has_receipt:
        states.record_installed_source_snapshot(
            "new",
            source_tree_sha256="b" * 64,
            commit_sha="2" * 40,
            tracked_source=deployed,
        )
    states.record_cutover_outcome(
        "old",
        job_id="cutover",
        status="succeeded",
        message="updated",
        candidate_installation_id="new",
        carry_to_candidate=True,
        at="2026-12-28T12:00:00Z",
    )
    successor = states.read("new")
    assert successor["policy"] == "auto_compatible_idle"
    assert successor["installed_source_tree_sha256"] == (
        "b" * 64 if has_receipt else None
    )
    assert successor["installed_commit_sha"] == ("2" * 40 if has_receipt else None)
    assert successor["tracked_source"] == (deployed if has_receipt else None)
    assert successor["last_checked_at"] is None
    assert states.read("old")["tracked_source"] == old


def test_uv_rebind_discards_stale_checks_and_preserves_receipt_on_failure(tmp_path):
    states = PluginUpdateStateStore(tmp_path)
    old = {
        "source_tier": "third_party",
        "git_source": {
            "repo": "team/plugins",
            "ref": "main",
            "subdir": "plugins/inference/rapidocr",
            "commit_sha": "a" * 40,
        },
    }
    states.record_installed_source_snapshot(
        "one", source_tree_sha256="1" * 64, commit_sha="a" * 40, tracked_source=old
    )
    pending = {
        "tracked_source": old,
        "installed_source_tree_sha256": "1" * 64,
        "installed_commit_sha": "a" * 40,
        "upstream_source_tree_sha256": "2" * 64,
        "upstream_commit_sha": "b" * 40,
    }
    states.merge_check_state(
        "one", {**pending, "last_checked_at": "2026-12-28T09:00:00Z"}
    )
    local = {
        "source_tier": "third_party",
        "local_source": {"path": "/opt/ocr", "source_tree_sha256": "3" * 64},
    }
    rebound = states.record_installed_source_snapshot(
        "one", source_tree_sha256="3" * 64, tracked_source=local
    )
    assert rebound["installed_commit_sha"] is None
    assert rebound["upstream_source_tree_sha256"] is None
    assert rebound["last_checked_at"] is None
    assert (
        states.merge_check_state(
            "one", {**pending, "last_checked_at": "2026-12-28T11:00:00Z"}
        )
        == rebound
    )
    failed = states.merge_check_state(
        "one",
        {
            "tracked_source": local,
            "last_checked_at": "2026-12-28T12:00:00Z",
            "last_check_error": "upstream timeout",
            "offline": True,
        },
    )
    assert failed["installed_source_tree_sha256"] == "3" * 64
    assert failed["tracked_source"] == local
    assert failed["offline"] is True
    assert failed["last_check_error"] == "upstream timeout"
    assert (
        states.record_installed_source_snapshot(
            "one", source_tree_sha256="3" * 64, tracked_source=local
        )
        == failed
    )
