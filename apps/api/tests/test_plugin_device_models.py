from __future__ import annotations

import hashlib
import json
from pathlib import Path
import uuid

import pytest
from pydantic import ValidationError

from app.services.plugin_deployment_candidates import bind_install_source
from app.services.plugin_image_resolver import (
    ImageResolveError,
    TargetUnsupportedImageError,
)
from app.services.plugin_installation_observation import (
    PluginObservationRejected,
    derive_direct_plugin_observation,
    verify_endpoint_observation,
)
from app.services.training_node_registry import (
    TrainingNodeError,
    TrainingNodeRegistry,
    build_slot_supervisor_env_lines,
)
from app.services.training_runs import runtime_compatible
from yoao_training_contract.budget import POLICY_DIGEST as BUDGET_POLICY_DIGEST
from yoao_training_contract.input_membership import POLICY_DIGEST as INPUT_POLICY_DIGEST
from yoao_training_contract.trainer_plugin import TRAINER_PROTOCOL_VERSION
from yoao.plugin_artifact_cache import (
    TargetMachineSpec,
    UnsupportedTargetError,
    select_target_artifact,
)
from yoao_inference.backend_transport import GPU_HEALTH_CHALLENGE_ECHO_MARKER
from yoao_inference_contract.plugin import (
    PluginInstallation,
    PluginInstallationResponse,
    PluginLifecycleQualification,
    PluginManifest,
    PluginProcessLaunchReceipt,
    PluginResourceBinding,
    RegisterDirectPluginRequest,
)
from yoao_protocol_v2.version import PROTOCOL_VERSION


def _hex64(ch: str = "a") -> str:
    return ch * 64


def _uv_manifest(*, device: str, gpu_memory_mb: int = 0) -> PluginManifest:
    return PluginManifest.model_validate(
        {
            "manifest_schema": "yoao-extension-manifest/v1",
            "plugin_id": "yoao-ultralytics",
            "version": "1.0.0",
            "publisher": "YOAO",
            "license": "Apache-2.0",
            "protocol_version": "yoao-inference/v2",
            "execution_mode": "uv_venv",
            "entrypoint": ["python", "-m", "yoao_ultralytics"],
            "capabilities": ["inference", "detection"],
            "models": [
                {
                    "id": "yolo11n",
                    "task": "detect",
                    "is_interactive": False,
                    "supported_prompts": ["none"],
                    "supported_inputs": ["full_image"],
                    "supported_geometric_outputs": ["bbox"],
                }
            ],
            "pools": {"default": {"cap": 1}},
            "resource": {
                "device": device,
                "memory_mb": 2048,
                "gpu_memory_mb": gpu_memory_mb,
            },
            "lockfile_sha256": _hex64("b"),
        }
    )


def _mps_installation() -> tuple[
    PluginInstallationResponse, PluginProcessLaunchReceipt
]:
    inst_id = uuid.uuid4()
    reg_id = uuid.uuid4()
    manifest = _uv_manifest(device="mps", gpu_memory_mb=0)
    resource = PluginResourceBinding(
        gpu_resource_id=None,
        physical_gpu_uuid=None,
        logical_device="mps",
    )
    inst = PluginInstallation(
        installation_id=inst_id,
        manifest=manifest,
        status="prepared",
        revision=1,
        resource=resource,
        execution_mode="uv_venv",
    )
    resp = PluginInstallationResponse(registry_id=reg_id, installation=inst)
    receipt = PluginProcessLaunchReceipt(
        installation_id=inst_id,
        registry_id=reg_id,
        pid=4242,
        pgid=4242,
        launch_generation=1,
        python_executable="/opt/yoao/venv/bin/python",
        venv_path="/opt/yoao/venv",
        entrypoint=["python", "-m", "yoao_ultralytics"],
        lockfile_sha256=_hex64("b"),
        entrypoint_sha256=_hex64("c"),
        resource=resource,
    )
    return resp, receipt


def _valid_mps_health_and_setup(
    inst_resp: PluginInstallationResponse,
    *,
    challenge: str,
    effective_device: str | None = "mps",
    cpu_fallback_supported: bool = False,
    runtime_device: str = "mps",
    gpu_info: object = None,
    gpu_loaded: bool = False,
    profile_device: str = "mps",
) -> tuple[dict, dict]:
    health = {
        GPU_HEALTH_CHALLENGE_ECHO_MARKER: challenge,
        "gpu_info": gpu_info,
        "compute": {
            "configured_device": "mps",
            "effective_device": effective_device,
            "cpu_fallback_supported": cpu_fallback_supported,
            "available_devices": ["mps", "cpu"],
        },
        "pool_topology": {"default": {"cap": 1}},
        "residency": {
            "state": "unloaded",
            "boot_id": "boot-mps-1",
            "active_requests": 0,
            "builders": 0,
            "borrowers": 0,
            "draining": False,
            "evictable": False,
            "gpu_loaded": gpu_loaded,
            "generation": None,
            "lifecycle_gate": "legacy",
            "control_epoch": None,
            "identity": None,
            "pools": {
                "default": {"resident": False, "device": "mps", "provider": None}
            },
        },
    }
    setup = {
        "protocol_version": PROTOCOL_VERSION,
        "plugin_identity": {"plugin_id": "yoao-ultralytics", "version": "1.0.0"},
        "registry_id": str(inst_resp.registry_id),
        "gpu_resource_id": None,
        "physical_gpu_uuid": None,
        "runtime_info": {"device": runtime_device},
        "managed_model_compatibility": [],
        "models": [
            {
                "id": "yolo11n",
                "task": "detect",
                "is_interactive": False,
                "supported_prompts": ["none"],
                "supported_inputs": ["full_image"],
                "supported_geometric_outputs": ["bbox"],
                "resource_profile": {"device": profile_device},
            }
        ],
        "pool_topology": {"default": {"cap": 1}},
        "terminal_lifecycle": {"terminal_drain_endpoint": "/lifecycle/terminal-drain"},
    }
    return health, setup


def test_mps_installation_rejects_cuda_uuid_and_vram_spoofing() -> None:
    manifest = _uv_manifest(device="mps", gpu_memory_mb=0)
    with pytest.raises(ValidationError):
        PluginInstallation(
            installation_id=uuid.uuid4(),
            manifest=manifest,
            status="prepared",
            revision=1,
            resource=PluginResourceBinding(
                gpu_resource_id="local/gpu-0",
                physical_gpu_uuid="GPU-11111111-2222-3333-4444-555555555555",
                logical_device="mps",
            ),
            execution_mode="uv_venv",
        )
    with pytest.raises(ValidationError):
        _uv_manifest(device="mps", gpu_memory_mb=4096)


def test_verify_endpoint_observation_accepts_valid_mps_and_rejects_silent_cpu_downgrade() -> (
    None
):
    inst_resp, receipt = _mps_installation()
    challenge = "a" * 64
    health, setup = _valid_mps_health_and_setup(inst_resp, challenge=challenge)
    observed = verify_endpoint_observation(
        inst_resp,
        receipt,
        endpoint="http://127.0.0.1:8123",
        challenge=challenge,
        healthy=True,
        health=health,
        setup=setup,
    )
    assert observed["boot_id"] == "boot-mps-1"

    bad_health, bad_setup = _valid_mps_health_and_setup(
        inst_resp, challenge=challenge, effective_device="cpu"
    )
    with pytest.raises(PluginObservationRejected, match="runtime device"):
        verify_endpoint_observation(
            inst_resp,
            receipt,
            endpoint="http://127.0.0.1:8123",
            challenge=challenge,
            healthy=True,
            health=bad_health,
            setup=bad_setup,
        )

    fallback_health, fallback_setup = _valid_mps_health_and_setup(
        inst_resp, challenge=challenge, cpu_fallback_supported=True
    )
    with pytest.raises(PluginObservationRejected, match="runtime device"):
        verify_endpoint_observation(
            inst_resp,
            receipt,
            endpoint="http://127.0.0.1:8123",
            challenge=challenge,
            healthy=True,
            health=fallback_health,
            setup=fallback_setup,
        )

    spoof_health, spoof_setup = _valid_mps_health_and_setup(
        inst_resp,
        challenge=challenge,
        gpu_info={"device_uuid": "GPU-11111111-2222-3333-4444-555555555555"},
    )
    with pytest.raises(PluginObservationRejected, match="GPU identity"):
        verify_endpoint_observation(
            inst_resp,
            receipt,
            endpoint="http://127.0.0.1:8123",
            challenge=challenge,
            healthy=True,
            health=spoof_health,
            setup=spoof_setup,
        )

    fake_report = {"passed": True}
    fake_sha = hashlib.sha256(
        json.dumps(fake_report, sort_keys=True, separators=(",", ":")).encode("utf-8")
    ).hexdigest()
    with pytest.raises(PluginObservationRejected, match="not applicable"):
        verify_endpoint_observation(
            inst_resp,
            receipt,
            endpoint="http://127.0.0.1:8123",
            challenge=challenge,
            healthy=True,
            health=health,
            setup=setup,
            qualification=PluginLifecycleQualification(
                report=fake_report, sha256=fake_sha
            ),
        )


def test_direct_mps_observation_rejects_cuda_gpu_info_and_mismatch() -> None:
    challenge = "b" * 64
    req = RegisterDirectPluginRequest(name="local-mps", url="http://127.0.0.1:8124")
    inst_resp, _ = _mps_installation()
    health, setup = _valid_mps_health_and_setup(inst_resp, challenge=challenge)
    setup["registry_id"] = None
    observed = derive_direct_plugin_observation(
        req,
        endpoint="http://127.0.0.1:8124",
        challenge=challenge,
        healthy=True,
        health=health,
        setup=setup,
    )
    assert observed["manifest"]["resource"]["device"] == "mps"
    assert observed["resource"]["logical_device"] == "mps"
    assert observed["resource"]["physical_gpu_uuid"] is None

    health["gpu_info"] = {"device_uuid": "GPU-11111111-2222-3333-4444-555555555555"}
    with pytest.raises(PluginObservationRejected, match="MPS direct plugin"):
        derive_direct_plugin_observation(
            req,
            endpoint="http://127.0.0.1:8124",
            challenge=challenge,
            healthy=True,
            health=health,
            setup=setup,
        )


def test_preinstall_compatibility_reports_alternatives_and_requires_consent() -> None:
    artifacts = [
        {
            "os": "darwin",
            "arch": "arm64",
            "device": "cpu",
            "execution_mode": "uv_venv",
            "python_version": ">=3.11,<3.13",
            "package_url": "https://example.com/pkg-cpu.tar.gz",
            "package_sha256": _hex64("1"),
            "lockfile_sha256": _hex64("2"),
            "entrypoint": ["python", "-m", "demo"],
        },
        {
            "os": "linux",
            "arch": "amd64",
            "device": "cuda",
            "execution_mode": "container",
            "artifact": f"ghcr.io/yoao-labs/demo@sha256:{_hex64('3')}",
            "entrypoint": ["python", "-m", "demo"],
        },
    ]
    with pytest.raises(UnsupportedTargetError) as exc_info:
        select_target_artifact(
            artifacts,
            TargetMachineSpec(
                os="darwin",
                arch="arm64",
                device="mps",
                python_version="3.12.12",
                execution_mode="uv_venv",
            ),
            plugin_id="demo-plugin",
        )
    detail = exc_info.value.to_detail()
    assert detail["reason"] == "unsupported_device"
    assert detail["requested_device"] == "mps"
    assert detail["available_devices"] == ["cpu"]
    assert detail["requires_explicit_fallback_consent"] is True

    wrapped = TargetUnsupportedImageError(
        str(exc_info.value),
        plugin_id="demo-plugin",
        target=exc_info.value.target,
        supported_targets=exc_info.value.supported_targets,
        reason=exc_info.value.reason,
    ).to_detail()
    assert wrapped["available_devices"] == ["cpu"]
    assert wrapped["requires_explicit_fallback_consent"] is True


@pytest.mark.asyncio
async def test_bind_install_source_rejects_mps_with_cuda_binding_or_container() -> None:
    node = {
        "host_os": "darwin",
        "host_arch": "arm64",
        "python_version": "3.12.12",
        "allowed_image_hosts": ["ghcr.io"],
    }
    with pytest.raises(ImageResolveError, match="CUDA"):
        await bind_install_source(
            {
                "catalog_id": "yoao-ultralytics",
                "device": "mps",
                "physical_gpu_uuid": "GPU-11111111-2222-3333-4444-555555555555",
            },
            mode="uv_venv",
            ssh=False,
            node=node,
        )
    with pytest.raises(ImageResolveError, match="容器模式不支持"):
        await bind_install_source(
            {
                "catalog_id": "yoao-ultralytics",
                "device": "mps",
                "image": f"ghcr.io/yoao-labs/demo@sha256:{_hex64('4')}",
            },
            mode="container",
            ssh=False,
            node=node,
        )


def test_training_node_registry_provisions_mps_slot_without_cuda_uuid(
    tmp_path: Path,
) -> None:
    reg = TrainingNodeRegistry(tmp_path)
    res = reg.provision_node(
        node_id="mac-m4",
        host="127.0.0.1",
        install_mode="local",
        api_base_url="http://127.0.0.1:8000",
        gpus=[],
        cpu_slots=1,
        mps_slots=1,
        state_root=str(tmp_path / "state"),
        include_raw_tokens=True,
    )
    training_slots = [s for s in res["node"]["slots"] if s["purpose"] == "training"]
    assert len(training_slots) == 1
    mps_slot = training_slots[0]
    assert mps_slot["device_kind"] == "mps"
    assert mps_slot["resource_id"] == "mac-m4/mps-0"
    assert mps_slot["physical_gpu_uuid"] is None
    assert mps_slot["configured_device"] == "mps"

    env_lines = build_slot_supervisor_env_lines(
        node_id="mac-m4",
        api_base_url="http://127.0.0.1:8000",
        slot=mps_slot,
        token_file_path=str(tmp_path / "mps.token"),
    )
    assert "TRAINING_DEVICE_KIND=mps" in env_lines
    assert not any(line.startswith("TRAINING_GPU_UUID=") for line in env_lines)

    with pytest.raises(TrainingNodeError):
        reg.provision_node(
            node_id="bad-mix",
            host="127.0.0.1",
            install_mode="local",
            api_base_url="http://127.0.0.1:8000",
            gpus=[{"physical_gpu_uuid": "GPU-11111111-2222-3333-4444-555555555555"}],
            mps_slots=1,
            state_root=str(tmp_path / "state"),
        )


def test_frozen_training_run_device_identity_is_strict_and_immutable() -> None:
    base_sha = _hex64("e")
    frozen_mps_config = {
        "adapter_revision": 3,
        "trainer_protocol": TRAINER_PROTOCOL_VERSION,
        "device": "mps",
        "base_model": {"id": "yolo11n", "sha256": base_sha},
        "study_budget": {"policy_digest": BUDGET_POLICY_DIGEST},
        "trainer_plugin": {
            "plugin_id": "yoao-ultralytics",
            "execution_mode": "local_process",
            "requires_gpu": True,
            "device": "mps",
        },
    }
    base_runtime = {
        "executor_protocol": 3,
        "trainer_protocols": [TRAINER_PROTOCOL_VERSION],
        "execution_modes": ["local_process"],
        "discovered_local_plugins": [{"plugin_id": "yoao-ultralytics"}],
        "training_saved_prefix_schema": 2,
        "native_budget_policy_digest": BUDGET_POLICY_DIGEST,
        "input_receipt_policy_digest": INPUT_POLICY_DIGEST,
        "base_asset_sha256": [base_sha],
    }

    mps_runtime = {
        **base_runtime,
        "device_kind": "mps",
        "configured_device": "mps",
        "effective_device": "mps",
        "available_devices": ["mps", "cpu"],
        "gpu_uuid": None,
        "mps_device_id": "mps:0",
    }
    cpu_runtime = {
        **base_runtime,
        "device_kind": "cpu",
        "configured_device": "cpu",
        "effective_device": "cpu",
        "available_devices": ["cpu"],
        "gpu_uuid": None,
    }
    cuda_runtime = {
        **base_runtime,
        "device_kind": "gpu",
        "configured_device": "cuda",
        "effective_device": "cuda",
        "available_devices": ["cuda", "cpu"],
        "gpu_uuid": "GPU-11111111-2222-3333-4444-555555555555",
    }
    spoofed_mps_runtime = {
        **mps_runtime,
        "gpu_uuid": "GPU-11111111-2222-3333-4444-555555555555",
    }

    assert runtime_compatible(frozen_mps_config, mps_runtime) is True
    assert runtime_compatible(frozen_mps_config, cpu_runtime) is False
    assert runtime_compatible(frozen_mps_config, cuda_runtime) is False
    assert runtime_compatible(frozen_mps_config, spoofed_mps_runtime) is False
    assert frozen_mps_config["device"] == "mps"
    assert frozen_mps_config["trainer_plugin"]["device"] == "mps"

    missing_asset_runtime = {**mps_runtime, "base_asset_sha256": []}
    assert runtime_compatible(frozen_mps_config, missing_asset_runtime) is False

    frozen_cuda_config = {
        **frozen_mps_config,
        "device": "cuda",
        "trainer_plugin": {
            **frozen_mps_config["trainer_plugin"],
            "device": "cuda",
        },
    }
    assert runtime_compatible(frozen_cuda_config, cuda_runtime) is True
    assert runtime_compatible(frozen_cuda_config, mps_runtime) is False
    assert runtime_compatible(frozen_cuda_config, cpu_runtime) is False
