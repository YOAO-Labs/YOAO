from __future__ import annotations

import importlib.util
import json
import os
from pathlib import Path
import secrets
from types import SimpleNamespace
from unittest.mock import AsyncMock, MagicMock, patch
import uuid

from fastapi.testclient import TestClient
import httpx
import pytest
from sqlalchemy import text

from app.api.v1 import admin_plugin_deployments as deployments_api
from app.db.enums import UserRole
from app.deps import get_current_user, get_db
from app.main import app
from app.services import plugin_update_service
from app.services.identity_contracts import IdentityActorFacts
from app.services.plugin_deploy_operations import PluginDeployJobStore
from app.services.plugin_update_service import (
    PluginUpdateStateStore,
    evaluate_installation_update_status,
)
from yoao_inference_contract.plugin import (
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

REPO_ROOT = Path(__file__).resolve().parents[3]
RUNNER_PATH = REPO_ROOT / "scripts/ops/plugin-deployer-runner.py"
OPS_DIR = REPO_ROOT / "scripts/ops"


def _load_runner_module():
    import sys

    if str(OPS_DIR) not in sys.path:
        sys.path.insert(0, str(OPS_DIR))
    spec = importlib.util.spec_from_file_location("plugin_deployer_runner", RUNNER_PATH)
    assert spec is not None and spec.loader is not None
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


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


def _sample_installation(
    *,
    inst_id: uuid.UUID | None = None,
    execution_mode: str = "container",
    version: str = "1.0.0",
    digest_char: str = "a",
    device: str = "cpu",
    capabilities: list[str] | None = None,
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
        asset_manifest_sha256="0" * 64 if execution_mode == "container" else None,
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
        {"is_ssh_managed": True, "has_remote_ssh_auth": False},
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
            security_profile=kwargs.get("security_profile", "lan"),
            is_ssh_managed=kwargs.get("is_ssh_managed", False),
            has_remote_ssh_auth=kwargs.get("has_remote_ssh_auth", False),
            recommended_strategy=kwargs.get("recommended_strategy", "blue_green"),
        )
        assert ev.can_auto_execute is False
        assert ev.requires_approval is (kwargs.get("security_profile") == "strict")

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
                    "io.yoao.plugin.manifest": json.dumps(
                        {k: v for k, v in manifests[image].items() if k != "artifact"}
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

    deployments_api._sync_update_state_on_job_progress(store, rb_done)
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
    deployments_api._sync_update_state_on_job_progress(store, halt_done)
    halted_state = state_store.read(old_id)
    assert halted_state["traffic_halted"] is True
    assert halted_state["last_result"]["status"] == "rollback_failed_halted"


def test_runner_uv_venv_and_ssh_update_paths_and_interrupted_cutover_recovery(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    import plugin_ssh_deployer

    runner_mod = _load_runner_module()
    plugins_api = _InMemoryPluginsApi()
    store = PluginDeployJobStore(tmp_path / "queue")
    state_root = tmp_path / "state"
    pkg_root = tmp_path / "packages"
    pkg_v1 = pkg_root / "ocr-v1"
    pkg_v2 = pkg_root / "ocr-v2"
    for pdir, ver, lock_body in (
        (pkg_v1, "1.0.0", "pkg==1.0.0\n"),
        (pkg_v2, "1.1.0", "pkg==1.1.0\n"),
    ):
        pdir.mkdir(parents=True, exist_ok=True)
        (pdir / "uv.lock").write_text(lock_body, encoding="utf-8")
        (pdir / "server.py").write_text(f"VERSION = {ver!r}\n", encoding="utf-8")
        (pdir / "yoao-plugin.json").write_text(
            json.dumps(
                {
                    "plugin_id": "rapidocr-uv",
                    "version": ver,
                    "display_name": "RapidOCR UV",
                    "publisher": "YOAO Labs",
                    "license": "Apache-2.0",
                    "execution_mode": "uv_venv",
                    "entrypoint": ["python", "server.py", "--port", "18100"],
                    "capabilities": ["inference"],
                    "pools": {"default": {"cap": 1}},
                    "resource": {"device": "cpu", "memory_mb": 512, "gpu_memory_mb": 0},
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
            ),
            encoding="utf-8",
        )

    import yoao._plugin_uv as uv_mod

    live_pids: set[int] = {41001}
    pid_seq = {"n": 42000}

    def _fake_ensure_venv(
        venv_dir: Path, pkg_dir: Path, lock_path: Path, lock_sha: str
    ):
        (venv_dir / "bin").mkdir(parents=True, exist_ok=True)
        py = venv_dir / "bin" / "python"
        py.write_text("#!/bin/sh\n", encoding="utf-8")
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

    validated_v1 = uv_mod.validate_uv_package_source(
        pkg_v1, source_tier="official", allowed_roots=[pkg_root]
    )
    uv_old_id = uuid.uuid4()
    uv_old_resp = PluginInstallationResponse(
        registry_id=uv_old_id,
        installation=PluginInstallation(
            installation_id=uv_old_id,
            status="active",
            revision=2,
            execution_mode="uv_venv",
            source_tier="official",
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

    uv_old_dir = state_root / "uv-old"
    uv_old_dir.mkdir(parents=True, exist_ok=True)
    __import__("os").chmod(state_root, 0o700)
    __import__("os").chmod(uv_old_dir, 0o700)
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
                "package_dir": str(pkg_v1),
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
        "ssh_host": "10.20.0.15",
        "ssh_port": 22,
        "ssh_username": "yoao",
        "expected_host_key_fingerprint": "SHA256:AbCdEfGhIjKlMnOpQrStUvWxYz0123456789abcdefg",
        "auth_method": "password",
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

    def _consume_ssh_cred(cid: str, **kw) -> dict[str, str]:
        return {"auth_method": "password", "password": f"ephemeral-secret-{cid}"}

    def _open_ssh_client(**kw) -> _TrackableSshClient:
        c = _TrackableSshClient()
        ssh_clients.append(c)
        return c

    runner = runner_mod.PluginDeployerRunner(
        deployment="local",
        api_url="http://127.0.0.1:8000",
        store=store,
        state_root=state_root,
        allowed_image_hosts=["ghcr.io"],
        docker_network="yoao-plugins",
        allowed_ports=[18100, 18101],
        allowed_build_roots=[str(pkg_root)],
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

    uv_job = store.reserve(
        action="update_inference_plugin",
        payload={
            "installation_id": str(uv_old_id),
            "expected_revision": 2,
            "candidate_package_path": str(pkg_v2),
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
    assert uv_done is not None and uv_done["status"] == "succeeded"
    assert uv_done["result"]["outcome"] == "succeeded"
    assert uv_done["result"]["candidate_installation_id"] != str(uv_old_id)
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
            "ephemeral_credential_id": "cred-ephemeral-1",
            "defer_when_busy": True,
        },
        requested_by_id=str(uuid.uuid4()),
        requested_by_role="super_admin",
        expected_deployment="local",
        expected_runner_id="runner-all-modes",
    )
    store.publish(ssh_job["id"])
    ssh_done = runner.poll_once()
    assert ssh_done is not None and ssh_done["status"] == "succeeded"
    assert ssh_done["result"]["outcome"] == "succeeded"
    assert ssh_done["result"]["ssh_disconnected"] is True
    assert ssh_done["result"]["ssh_bytes_transferred"] == 0
    assert ssh_done["result"]["candidate_installation_id"] != str(ssh_old_id)
    assert len(ssh_clients) == 1 and ssh_clients[0].closed is True
    assert ssh_creds[0] == {}
    ssh_cand_id = ssh_done["result"]["candidate_installation_id"]

    ssh_uv_id = uuid.uuid4()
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
        entrypoint=["python", "plugin_main.py"],
        lockfile_sha256="7" * 64,
        entrypoint_sha256="8" * 64,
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
        "ssh_host": "10.20.0.15",
        "ssh_port": 22,
        "ssh_username": "yoao",
        "expected_host_key_fingerprint": "SHA256:AbCdEfGhIjKlMnOpQrStUvWxYz0123456789abcdefg",
        "auth_method": "password",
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
                "package_path": "/opt/yoao/plugins/rapidocr-uv",
                "lockfile_sha256": "7" * 64,
                "entrypoint_sha256": "8" * 64,
                "resource": {"logical_device": "cpu"},
                "launch": plugins_api.launches[str(ssh_uv_id)],
                "ssh_target": ssh_uv_target,
            }
        ),
        encoding="utf-8",
    )
    monkeypatch.setattr(
        plugin_ssh_deployer,
        "inspect_remote_uv_package",
        lambda *a, **kw: SimpleNamespace(
            package_path="/opt/yoao/plugins/rapidocr-uv",
            lockfile_sha256="7" * 64,
            entrypoint=["python", "plugin_main.py"],
            entrypoint_sha256="8" * 64,
            manifest=ssh_uv_manifest,
        ),
    )
    runner.write_heartbeat()
    ssh_uv_noop_job = store.reserve(
        action="update_inference_plugin",
        payload={
            "installation_id": str(ssh_uv_id),
            "expected_revision": 2,
            "candidate_package_path": "/opt/yoao/plugins/rapidocr-uv",
            "cutover_strategy": "blue_green",
            "is_ssh_managed": True,
            "runtime_mode": "uv_venv",
            "ephemeral_credential_id": "cred-uv-noop",
            "defer_when_busy": True,
        },
        requested_by_id=str(uuid.uuid4()),
        requested_by_role="super_admin",
        expected_deployment="local",
        expected_runner_id="runner-all-modes",
    )
    store.publish(ssh_uv_noop_job["id"])
    ssh_uv_noop_done = runner.poll_once()
    assert ssh_uv_noop_done is not None and ssh_uv_noop_done["status"] == "succeeded"
    assert ssh_uv_noop_done["result"]["outcome"] == "no_change"
    assert ssh_uv_noop_done["result"]["ssh_disconnected"] is True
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
            "ephemeral_credential_id": "cred-rb-1",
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
            "ephemeral_credential_id": "cred-ephemeral-2",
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
    assert any("switching_routing" in ev["message"] for ev in after_crash["events"])


def test_http_update_routes_shared_job_lock_confirmations_and_scheduled_auto_apply(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    cpu_id = uuid.uuid4()
    gpu_id = uuid.uuid4()
    ssh_id = uuid.uuid4()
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
                    "ssh_host": "10.20.0.15",
                    "ssh_port": 22,
                    "ssh_username": "yoao",
                    "expected_host_key_fingerprint": "SHA256:AbCdEfGhIjKlMnOpQrStUvWxYz0123456789abcdefg",
                    "auth_method": "password",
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
                new=AsyncMock(return_value=MagicMock(items=[])),
            ),
            patch(
                "app.api.v1.admin_plugin_deployments.resolve_oci_image_reference",
                new=AsyncMock(
                    return_value={
                        "resolved_image": f"ghcr.io/yoao-labs/rapidocr-cpu@sha256:{'c' * 64}",
                        "version": "1.2.0",
                        "models": ["rapidocr-v4"],
                        "permissions": ["inference"],
                    }
                ),
            ),
            patch(
                "app.api.v1.admin_plugin_deployments.AuditService.log",
                new=AsyncMock(),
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
                "app.services.plugin_egress_settings.get_effective_inference_security_profile",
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
                "app.services.plugin_egress_settings.get_effective_inference_security_profile",
                return_value="lan",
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

                ssh_no_reauth = client.post(
                    f"/api/v1/admin/plugin-deployments/updates/{ssh_id}/apply",
                    json={},
                )
                assert ssh_no_reauth.status_code == 422
                assert (
                    ssh_no_reauth.json()["detail"]["error_code"]
                    == "plugin_update_ssh_reauth_required"
                )

                ssh_with_reauth = client.post(
                    f"/api/v1/admin/plugin-deployments/updates/{ssh_id}/apply",
                    json={
                        "ssh_reauth": {
                            "auth_method": "password",
                            "ssh_password": "one-time-secret-value",
                        }
                    },
                )
                assert ssh_with_reauth.status_code == 202
                ssh_job_id = ssh_with_reauth.json()["id"]
                assert ssh_with_reauth.json()["deployment"] == "ssh-gateway"
                stored_ssh_job = store.read(f"{ssh_job_id}.json")
                cred_id = stored_ssh_job["payload"]["ephemeral_credential_id"]
                assert isinstance(cred_id, str) and cred_id
                for disk_file in store.directory.rglob("*"):
                    if disk_file.is_file():
                        assert "one-time-secret-value" not in disk_file.read_text(
                            encoding="utf-8"
                        )
                from app.services.ssh_ephemeral_credentials import ssh_ephemeral_vault

                consumed = ssh_ephemeral_vault.consume(
                    cred_id,
                    deployment="ssh-gateway",
                    action="update_inference_plugin",
                    installation_id=str(ssh_id),
                )
                assert consumed is not None
                assert consumed.password == "one-time-secret-value"
                assert (
                    ssh_ephemeral_vault.consume(
                        cred_id,
                        deployment="ssh-gateway",
                        action="update_inference_plugin",
                        installation_id=str(ssh_id),
                    )
                    is None
                )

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
    finally:
        app.dependency_overrides.pop(get_current_user, None)
        app.dependency_overrides.pop(get_db, None)


@pytest.mark.asyncio
async def test_postgres_fixed_sample_smoke_and_project_pool_cutover_migration(
    db_session,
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

    cand_prep = await topo.prepare_plugin_installation(
        PreparePluginInstallation(
            installation_id=cand_id,
            name="p4-cutover-v2",
            url=f"http://127.0.0.1:18302/{cand_id.hex[:6]}",
            auth_token="n" * 40,
            manifest=PluginManifest.model_validate(
                _container_manifest_dict(version="1.1.0", artifact=art_cand)
            ),
            resource=cpu_res,
        )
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
    await topo.patch_pool(new_pool.id, {"enabled": True})
    await topo.set_project_pool_enablement(
        project.id,
        old_pool.id,
        True,
        {"default_variants": {"lang": "zh"}},
    )
    project.ml_backend_pool_id = old_pool.id
    await db_session.flush()

    bad_transport = httpx.MockTransport(
        lambda req: httpx.Response(
            200, json={"results": [{"task": "x", "result": "bad"}]}
        )
    )
    good_transport = httpx.MockTransport(
        lambda req: httpx.Response(
            200,
            json={
                "results": [
                    {
                        "task": json.loads(req.content.decode("utf-8"))["tasks"][0][
                            "id"
                        ],
                        "result": [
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
                            }
                        ],
                        "score": 0.95,
                        "model_version": "rapidocr-1.1.0",
                    }
                ]
            },
        )
    )
    fake_ctrl = MagicMock()
    fake_ctrl.check_health = AsyncMock(return_value=True)
    fake_subject = MagicMock()
    fake_subject.reveal_endpoint.return_value = SimpleNamespace(
        url=f"http://127.0.0.1:18302/{cand_id.hex[:6]}",
        auth_method="token",
        auth_token="n" * 40,
    )

    real_async_client = httpx.AsyncClient
    with (
        patch(
            "app.services.inference_backend_control.backend_control_service",
            return_value=fake_ctrl,
        ),
        patch(
            "app.services.inference_backend_control.capture_backend_endpoint_subject",
            new=AsyncMock(return_value=fake_subject),
        ),
    ):
        with patch(
            "httpx.AsyncClient",
            side_effect=lambda **kw: real_async_client(transport=bad_transport),
        ):
            with pytest.raises(deployments_api.HTTPException) as bad_exc:
                await deployments_api.run_runner_installation_fixed_sample_smoke(
                    cand_id,
                    deployments_api.RunnerCandidateSmokeIn(
                        previous_installation_id=old_id
                    ),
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
            "httpx.AsyncClient",
            side_effect=lambda **kw: real_async_client(transport=good_transport),
        ):
            smoke_ok = await deployments_api.run_runner_installation_fixed_sample_smoke(
                cand_id,
                deployments_api.RunnerCandidateSmokeIn(previous_installation_id=old_id),
                db=db_session,
                _admin=IdentityActorFacts(
                    id=user.id,
                    name=user.name,
                    email=user.email,
                    role=UserRole.SUPER_ADMIN,
                    is_active=True,
                ),
            )
            assert smoke_ok.ok is True
            assert smoke_ok.fixed_sample_ok is True
            assert smoke_ok.shape_count == 1

    with (
        patch("app.api.v1.admin_plugin_deployments.AuditService.log", new=AsyncMock()),
        patch(
            "app.api.v1.admin_plugin_deployments._inspect_installation_in_flight",
            new=AsyncMock(
                return_value=deployments_api.RunnerInstallationInFlightOut(
                    installation_id=str(old_id),
                    registry_id=str(old_prep.registry_id),
                    status="active",
                    revision=3,
                    in_flight_jobs=1,
                    idle=False,
                )
            ),
        ),
    ):
        cut_busy = await deployments_api.cutover_runner_plugin_installation(
            deployments_api.RunnerCutoverIn(
                previous_installation_id=old_id,
                candidate_installation_id=cand_id,
                retire_previous_when_quiescent=False,
            ),
            request=MagicMock(),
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

    with patch("app.api.v1.admin_plugin_deployments.AuditService.log", new=AsyncMock()):
        cut = await deployments_api.cutover_runner_plugin_installation(
            deployments_api.RunnerCutoverIn(
                previous_installation_id=old_id,
                candidate_installation_id=cand_id,
                retire_previous_when_quiescent=False,
            ),
            request=MagicMock(),
            db=db_session,
            admin=IdentityActorFacts(
                id=user.id,
                name=user.name,
                email=user.email,
                role=UserRole.SUPER_ADMIN,
                is_active=True,
            ),
        )
    assert cut.previous_status == "disabled"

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
