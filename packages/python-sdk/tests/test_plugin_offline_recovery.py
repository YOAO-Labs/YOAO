"""PR3 SDK tests: offline container takeover, driver-change requalification, and launch_history archiving."""

from __future__ import annotations

import base64
import hashlib
import json
import os
from pathlib import Path
from uuid import uuid4

import pytest

from yoao._plugin_docker import ContainerConfig, InspectedPluginImage
from yoao.container_runtime import ContainerInspection, ContainerStateInfo
from yoao.errors import SDKError
from yoao.plugin_deployment import LocalPluginDeployment
from yoao_inference_contract.plugin import (
    PluginInstallationResponse,
    PluginLaunchReceipt,
    PluginManifest,
    PluginOfflineContainerTermination,
    PluginQuiesceResponse,
    PluginResourceBinding,
)


def _gpu_manifest() -> PluginManifest:
    return PluginManifest.model_validate(
        {
            "plugin_id": "yolo-gpu",
            "version": "1.0.0",
            "publisher": "yoao",
            "license": "MIT",
            "artifact": "127.0.0.1:5050/yoao/yolo@sha256:" + "a" * 64,
            "sdk_compatibility": ">=1",
            "entrypoint": ["python3", "-m", "plugin", "--port", "8000"],
            "capabilities": ["inference", "detection"],
            "models": [
                {
                    "id": "yolo",
                    "task": "detect",
                    "is_interactive": False,
                    "supported_prompts": ["none"],
                    "supported_inputs": ["full_image"],
                    "supported_geometric_outputs": ["bbox"],
                }
            ],
            "pools": {"models": {"cap": 1}},
            "resource": {"device": "cuda", "memory_mb": 2048, "gpu_memory_mb": 2048},
            "asset_manifest_sha256": "b" * 64,
            "allowed_asset_sources": ["https://example.com"],
            "managed_model_compatibility": [],
        }
    )


def _make_qual_report(
    *,
    registry_id: str,
    image_id: str,
    driver_version: str,
    manifest: PluginManifest,
    gpu_uuid: str,
) -> tuple[dict, str, str]:
    report = {
        "schema_version": 1,
        "backend_name": manifest.plugin_id,
        "passed": True,
        "gpu": {
            "uuid": gpu_uuid,
            "driver_version": driver_version,
            "runtime_version": "12.4",
            "total_memory_mb": 24576,
        },
        "deployment": {
            "image_id": image_id,
            "pool_topology": {
                "registry_id": registry_id,
                "gpu_resource_id": "node-1/gpu-0",
                "pools": {
                    name: pool.model_dump(mode="json")
                    for name, pool in manifest.pools.items()
                },
            },
            "runtime_versions": {
                "plugin_id": manifest.plugin_id,
                "plugin_version": manifest.version,
                "artifact": manifest.artifact,
                "asset_manifest_sha256": manifest.asset_manifest_sha256,
                "registry_id": registry_id,
                "gpu_resource_id": "node-1/gpu-0",
                "driver_version": driver_version,
            },
        },
    }
    canonical = json.dumps(
        report,
        sort_keys=True,
        separators=(",", ":"),
        ensure_ascii=True,
        allow_nan=False,
    )
    digest = hashlib.sha256(canonical.encode("utf-8")).hexdigest()
    return report, canonical, digest


class _FakePluginsAPI:
    def __init__(
        self, initial: PluginInstallationResponse, launch: PluginLaunchReceipt
    ):
        self.current = initial
        self.launch = launch
        self.quiesce_calls = []
        self.activate_calls = []

    def get(self, installation_id):
        return self.current

    def quiesce(
        self,
        installation_id,
        expected_revision,
        *,
        process_exit=None,
        offline_termination=None,
    ):
        self.quiesce_calls.append((expected_revision, offline_termination))
        updated_inst = self.current.installation.model_copy(
            update={"status": "disabled", "revision": expected_revision + 1}
        )
        self.current = PluginInstallationResponse(
            registry_id=self.current.registry_id, installation=updated_inst
        )
        return PluginQuiesceResponse(
            registry_id=self.current.registry_id,
            installation=updated_inst,
            safe_to_stop=True,
            termination_kind=(
                offline_termination.termination_kind
                if offline_termination is not None
                else "live_drain"
            ),
            launch=self.launch,
        )

    def activate(self, installation_id, request):
        self.activate_calls.append(request)
        updated_inst = self.current.installation.model_copy(
            update={"status": "active", "revision": request.expected_revision + 1}
        )
        self.current = PluginInstallationResponse(
            registry_id=self.current.registry_id, installation=updated_inst
        )
        return self.current


class _FakeDocker:
    def __init__(
        self,
        *,
        manifest: PluginManifest,
        old_container_id: str,
        image_id: str,
        old_running: bool = False,
        new_driver_version: str = "570.124.06",
        inspected_image_id: str | None = None,
    ):
        self.manifest = manifest
        self.old_container_id = old_container_id
        self.image_id_value = inspected_image_id or image_id
        self.old_running = old_running
        self.new_driver_version = new_driver_version
        self.qualify_runs = 0
        self.removed_ids: list[str] = []
        self.new_container_id = "e" * 64
        self.created_candidate = False
        self.started_candidate = False

    def inspect_image_metadata(self, image: str) -> InspectedPluginImage:
        return InspectedPluginImage(
            manifest=self.manifest,
            image_id=self.image_id_value,
            qualification_command=("python3", "-m", "qualify"),
            prepare_assets_command=None,
        )

    def image_id(self, config: ContainerConfig) -> str:
        return self.image_id_value

    def inspect_state(self, config: ContainerConfig):
        if self.old_container_id in self.removed_ids:
            return None
        return ContainerInspection(
            container_id=self.old_container_id,
            name=config.name,
            image_id=self.image_id_value,
            image_ref=config.image,
            labels={},
            host_config={},
            mounts=(),
            user="1000:1000",
            entrypoint=config.entrypoint,
            cmd=(),
            state=ContainerStateInfo(
                running=self.old_running,
                restarting=False,
                paused=False,
                dead=False,
                exit_code=0 if self.old_running else 255,
                started_at="2026-12-20T01:00:00Z",
                finished_at="0001-01-01T00:00:00Z"
                if self.old_running
                else "2026-12-22T01:00:00Z",
            ),
        )

    def verify_exited_and_remove(
        self, config: ContainerConfig, expected_container_id: str
    ):
        if self.old_running:
            raise SDKError("Container is still running; refusing offline takeover")
        self.removed_ids.append(expected_container_id)
        return {
            "container_id": expected_container_id,
            "image_id": self.image_id_value,
            "running": False,
            "exit_code": 255,
            "started_at": "2026-12-20T01:00:00Z",
            "finished_at": "2026-12-22T01:00:00Z",
        }

    def assert_host_port_free(self, host_port: int) -> None:
        return None

    def run_qualification(self, run_cfg) -> None:
        self.qualify_runs += 1
        ctx = json.loads(run_cfg.context_file.read_text(encoding="utf-8"))
        _, canonical, _ = _make_qual_report(
            registry_id=ctx["registry_id"],
            image_id=self.image_id_value,
            driver_version=self.new_driver_version,
            manifest=self.manifest,
            gpu_uuid=run_cfg.gpu_uuid,
        )
        (run_cfg.output_dir / "report.json").write_text(canonical, encoding="utf-8")

    def create_candidate(self, config: ContainerConfig) -> dict:
        self.created_candidate = True
        return {"id": self.new_container_id}

    def start_candidate(
        self, config: ContainerConfig, container_id: str, *, may_start: bool
    ) -> dict:
        self.started_candidate = True
        return {
            "id": container_id,
            "image_id": self.image_id_value,
            "started_at": "2026-12-22T03:00:00Z",
        }

    def wait_ready(self, config: ContainerConfig, container_id: str) -> None:
        return None

    def verify_running(self, config: ContainerConfig) -> dict:
        return {
            "id": self.new_container_id,
            "image_id": self.image_id_value,
            "started_at": "2026-12-22T03:00:00Z",
        }

    def stop_and_remove(
        self, config: ContainerConfig, proven_id: str, started_at: str | None
    ) -> None:
        if not started_at:
            raise SDKError(
                "Container process identity differs from the quiescence proof"
            )
        if getattr(self, "fail_stop_and_remove", False):
            raise SDKError("Docker daemon unreachable during cleanup")
        self.removed_ids.append(proven_id)
        self.stop_and_remove_calls = getattr(self, "stop_and_remove_calls", [])
        self.stop_and_remove_calls.append((proven_id, started_at))


def _seed_deployment(
    tmp_path: Path,
    monkeypatch,
    *,
    desired_state: str = "running",
    old_running: bool = False,
    old_driver: str = "560.35.03",
    new_driver: str = "560.35.03",
    inspected_image_id: str | None = None,
):
    monkeypatch.setattr(
        LocalPluginDeployment,
        "_lifecycle_validators",
        staticmethod(lambda: lambda raw: raw),
    )
    inst_id = uuid4()
    manifest = _gpu_manifest()
    gpu_uuid = "GPU-12345678-1234-1234-1234-123456789abc"
    image_id = "sha256:" + "d" * 64
    old_cid = "c" * 64
    boot_old = uuid4()
    resource = PluginResourceBinding(
        gpu_resource_id="node-1/gpu-0",
        physical_gpu_uuid=gpu_uuid,
        logical_device="cuda:0",
    )
    launch = PluginLaunchReceipt(
        installation_id=inst_id,
        registry_id=inst_id,
        artifact=manifest.artifact,
        image_id=image_id,
        container_id=old_cid,
        resource=resource,
        host_boot_id=boot_old,
    )
    inst = PluginInstallationResponse.model_validate(
        {
            "registry_id": str(inst_id),
            "installation": {
                "installation_id": str(inst_id),
                "manifest": manifest.model_dump(mode="json"),
                "status": "active",
                "revision": 3,
                "desired_state": desired_state,
                "intent_revision": 2,
                "resource": resource.model_dump(mode="json"),
                "execution_mode": "container",
                "source_tier": "third_party",
            },
        }
    )
    state_dir = tmp_path / str(inst_id)
    state_dir.mkdir(parents=True, mode=0o700)
    os.chmod(state_dir, 0o700)
    _, canonical, digest = _make_qual_report(
        registry_id=str(inst_id),
        image_id=image_id,
        driver_version=old_driver,
        manifest=manifest,
        gpu_uuid=gpu_uuid,
    )
    qual_path = state_dir / "qualification.json"
    qual_path.write_text(canonical, encoding="utf-8")
    os.chmod(qual_path, 0o600)

    pubkey = base64.urlsafe_b64encode(b"\x01" * 32).decode("ascii").rstrip("=")
    receipt = {
        "version": 1,
        "schema_version": 2,
        "operation_id": str(uuid4()),
        "phase": "active",
        "installation_id": str(inst_id),
        "registry_id": str(inst_id),
        "api_origin": "https://api.example",
        "owner": "local-node-owner",
        "token": "t" * 48,
        "host_boot_id": str(boot_old),
        "started_at": "2026-12-20T01:00:00Z",
        "launch": launch.model_dump(mode="json"),
        "qualification": {
            "sha256": digest,
            "image_id": image_id,
            "driver_version": old_driver,
        },
        "config": {
            "name": "YOLO GPU",
            "url": "http://127.0.0.1:18102",
            "manifest": manifest.model_dump(mode="json"),
            "gpu_resource_id": "node-1/gpu-0",
            "physical_gpu_uuid": gpu_uuid,
            "network": "yoao-plugins",
            "host_port": 18102,
            "container_port": 8000,
            "cpus": 2.0,
            "gpu_verify_keyring": {"k1": pubkey},
            "image_hosts": ["registry.example"],
        },
    }
    rpath = state_dir / "receipt.json"
    rpath.write_text(json.dumps(receipt), encoding="utf-8")
    os.chmod(rpath, 0o600)

    plugins_api = _FakePluginsAPI(inst, launch)
    docker = _FakeDocker(
        manifest=manifest,
        old_container_id=old_cid,
        image_id=image_id,
        old_running=old_running,
        new_driver_version=new_driver,
        inspected_image_id=inspected_image_id,
    )
    dep = LocalPluginDeployment(
        plugins_api, "https://api.example", state_dir, docker=docker
    )
    proof = PluginOfflineContainerTermination(
        termination_kind="host_reboot",
        container_id=old_cid,
        previous_host_boot_id=boot_old,
        current_host_boot_id=uuid4(),
        container_running=False,
        container_finished_at="2026-12-22T01:00:00Z",
    )
    return dep, plugins_api, docker, proof, state_dir


def test_offline_takeover_rejects_running_container(tmp_path, monkeypatch):
    dep, plugins_api, docker, proof, _ = _seed_deployment(
        tmp_path, monkeypatch, old_running=True
    )
    with pytest.raises(SDKError, match="still running"):
        dep.recover_offline(offline_termination=proof)
    assert not plugins_api.quiesce_calls
    assert not docker.removed_ids


def test_offline_takeover_skips_qualify_when_driver_unchanged_and_archives_history(
    tmp_path, monkeypatch
):
    dep, plugins_api, docker, proof, state_dir = _seed_deployment(
        tmp_path, monkeypatch, old_driver="560.35.03", new_driver="560.35.03"
    )
    activated = dep.recover_offline(
        offline_termination=proof, current_driver_version="560.35.03"
    )
    assert activated.installation.status == "active"
    assert docker.qualify_runs == 0
    assert docker.removed_ids == [proof.container_id]
    assert len(plugins_api.activate_calls) == 1
    assert plugins_api.activate_calls[0].recovery_mode is True
    saved = json.loads((state_dir / "receipt.json").read_text(encoding="utf-8"))
    assert saved["host_boot_id"] == str(proof.current_host_boot_id)
    assert saved["launch"]["container_id"] == docker.new_container_id
    assert len(saved["launch_history"]) == 1
    assert saved["launch_history"][0]["container_inspect"]["exit_code"] == 255


def test_offline_takeover_requalifies_on_driver_change_and_rejects_image_drift(
    tmp_path, monkeypatch
):
    dep, plugins_api, docker, proof, state_dir = _seed_deployment(
        tmp_path, monkeypatch, old_driver="560.35.03", new_driver="570.124.06"
    )
    initial_receipt = json.loads(
        (state_dir / "receipt.json").read_text(encoding="utf-8")
    )
    old_digest = initial_receipt["qualification"]["sha256"]
    dep._container(initial_receipt, plugins_api.current, provision=True)
    assert f"YOAO_PLUGIN_QUALIFICATION_SHA256={old_digest}" in (
        state_dir / "container.env"
    ).read_text(encoding="utf-8")

    activated = dep.recover_offline(
        offline_termination=proof, current_driver_version="570.124.06"
    )
    assert activated.installation.status == "active"
    assert docker.qualify_runs == 1
    saved = json.loads((state_dir / "receipt.json").read_text(encoding="utf-8"))
    assert saved["qualification"]["driver_version"] == "570.124.06"
    new_digest = saved["qualification"]["sha256"]
    assert new_digest != old_digest
    env_text = (state_dir / "container.env").read_text(encoding="utf-8")
    assert f"YOAO_PLUGIN_QUALIFICATION_SHA256={new_digest}" in env_text
    assert f"YOAO_PLUGIN_QUALIFICATION_SHA256={old_digest}" not in env_text

    dep_drift, _, docker_drift, proof_drift, _ = _seed_deployment(
        tmp_path / "drift",
        monkeypatch,
        old_driver="560.35.03",
        new_driver="570.124.06",
        inspected_image_id="sha256:" + "9" * 64,
    )
    with pytest.raises(SDKError, match="image ID drifted"):
        dep_drift.recover_offline(
            offline_termination=proof_drift, current_driver_version="570.124.06"
        )
    assert docker_drift.qualify_runs == 0


def test_offline_takeover_reconciles_committed_quiescence_after_lost_response(
    tmp_path, monkeypatch
):
    dep, plugins_api, docker, proof, state_dir = _seed_deployment(
        tmp_path, monkeypatch, old_driver="560.35.03", new_driver="560.35.03"
    )
    orig_quiesce = plugins_api.quiesce
    drop_once = {"dropped": False}

    def _flaky_quiesce(
        installation_id,
        expected_revision,
        *,
        process_exit=None,
        offline_termination=None,
    ):
        if not drop_once["dropped"]:
            drop_once["dropped"] = True
            orig_quiesce(
                installation_id,
                expected_revision,
                process_exit=process_exit,
                offline_termination=offline_termination,
            )
            raise SDKError("connection reset after quiesce commit")
        plugins_api.quiesce_calls.append((expected_revision, offline_termination))
        return PluginQuiesceResponse(
            registry_id=plugins_api.current.registry_id,
            installation=plugins_api.current.installation,
            safe_to_stop=True,
            termination_kind=offline_termination.termination_kind,
            launch=plugins_api.launch,
        )

    plugins_api.quiesce = _flaky_quiesce
    initial_rev = plugins_api.current.installation.revision

    with pytest.raises(SDKError, match="connection reset"):
        dep.recover_offline(
            offline_termination=proof,
            expected_revision=initial_rev,
            current_driver_version="560.35.03",
        )
    assert plugins_api.current.installation.status == "disabled"
    assert plugins_api.current.installation.revision == initial_rev + 1
    saved_mid = json.loads((state_dir / "receipt.json").read_text(encoding="utf-8"))
    assert "quiescence" not in saved_mid

    activated = dep.recover_offline(
        offline_termination=proof,
        expected_revision=initial_rev,
        current_driver_version="560.35.03",
    )
    assert activated.installation.status == "active"
    assert len(plugins_api.quiesce_calls) == 2
    assert plugins_api.quiesce_calls[1][0] == initial_rev + 1


def test_fake_docker_matches_production_docker_signatures():
    import inspect
    from yoao._plugin_docker import Docker

    for method_name in (
        "stop_and_remove",
        "verify_exited_and_remove",
        "inspect_state",
        "create_candidate",
        "start_candidate",
        "wait_ready",
        "verify_running",
    ):
        real_params = list(inspect.signature(getattr(Docker, method_name)).parameters)
        fake_params = list(
            inspect.signature(getattr(_FakeDocker, method_name)).parameters
        )
        assert len(fake_params) == len(real_params), (
            f"{method_name}: fake={fake_params} != real={real_params}"
        )


def test_offline_takeover_cancellation_cleans_up_candidate_with_started_at(
    tmp_path, monkeypatch
):
    dep, plugins_api, docker, proof, state_dir = _seed_deployment(
        tmp_path, monkeypatch, old_driver="560.35.03", new_driver="560.35.03"
    )

    def _activate_desired_stopped(installation_id, request):
        plugins_api.current = PluginInstallationResponse(
            registry_id=plugins_api.current.registry_id,
            installation=plugins_api.current.installation.model_copy(
                update={"desired_state": "stopped"}
            ),
        )
        raise SDKError("plugin_installation_conflict: desired_state is not running")

    plugins_api.activate = _activate_desired_stopped

    with pytest.raises(SDKError, match="candidate cleaned up"):
        dep.recover_offline(
            offline_termination=proof, current_driver_version="560.35.03"
        )

    assert docker.stop_and_remove_calls == [
        (docker.new_container_id, "2026-12-22T03:00:00Z")
    ]
    saved = json.loads((state_dir / "receipt.json").read_text(encoding="utf-8"))
    assert "restart_candidate" not in saved
    assert "requires_inspection" not in saved


def test_offline_takeover_retains_candidate_journal_when_cancellation_cleanup_fails(
    tmp_path, monkeypatch
):
    dep, plugins_api, docker, proof, state_dir = _seed_deployment(
        tmp_path, monkeypatch, old_driver="560.35.03", new_driver="560.35.03"
    )
    docker.fail_stop_and_remove = True

    def _activate_desired_stopped(installation_id, request):
        plugins_api.current = PluginInstallationResponse(
            registry_id=plugins_api.current.registry_id,
            installation=plugins_api.current.installation.model_copy(
                update={"desired_state": "stopped"}
            ),
        )
        raise SDKError("plugin_installation_conflict: desired_state is not running")

    plugins_api.activate = _activate_desired_stopped

    with pytest.raises(SDKError, match="Candidate cleanup failed.*requires inspection"):
        dep.recover_offline(
            offline_termination=proof, current_driver_version="560.35.03"
        )

    saved = json.loads((state_dir / "receipt.json").read_text(encoding="utf-8"))
    assert saved.get("requires_inspection") is True
    assert isinstance(saved.get("restart_candidate"), dict)
    assert saved["restart_candidate"]["container_id"] == docker.new_container_id


def test_offline_takeover_aborts_when_desired_state_stopped(tmp_path, monkeypatch):
    dep, plugins_api, docker, proof, _ = _seed_deployment(
        tmp_path, monkeypatch, desired_state="stopped"
    )
    with pytest.raises(SDKError, match="desired_state is stopped"):
        dep.recover_offline(offline_termination=proof)
    assert not plugins_api.quiesce_calls
    assert not docker.created_candidate
