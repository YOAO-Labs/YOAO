from __future__ import annotations

import uuid

import pytest
from pydantic import ValidationError

from yoao.plugin_artifact_cache import (
    TargetMachineSpec,
    UnsupportedTargetError,
    select_target_artifact,
)
from yoao_inference_contract.plugin import (
    InferenceComputeV1,
    ManagedModelCompatibility,
    PluginInstallation,
    PluginInstallationResponse,
    PluginManifest,
    PluginResourceBinding,
)


def _hex64(ch: str = "a") -> str:
    return ch * 64


def test_inference_contract_separates_cpu_cuda_and_mps() -> None:
    assert InferenceComputeV1(device="mps", gpu_memory_mb=0).device == "mps"
    with pytest.raises(ValidationError):
        InferenceComputeV1(device="mps", gpu_memory_mb=1024)

    compat = ManagedModelCompatibility(
        framework="ultralytics", format="pt", runtime_device="mps"
    )
    assert compat.runtime_device == "mps"

    manifest = PluginManifest.model_validate(
        {
            "manifest_schema": "yoao-extension-manifest/v1",
            "plugin_id": "yoao-ultralytics",
            "version": "1.0.0",
            "publisher": "YOAO",
            "license": "Apache-2.0",
            "protocol_version": "yoao-inference/v2",
            "execution_mode": "uv_venv",
            "entrypoint": ["python", "-m", "yoao_ultralytics"],
            "capabilities": ["inference", "detection", "managed_models"],
            "models": [
                {
                    "id": "yolo11n",
                    "task": "detect",
                    "is_interactive": False,
                    "supported_prompts": ["none"],
                    "supported_inputs": ["image"],
                    "supported_geometric_outputs": ["bbox"],
                }
            ],
            "pools": {"default": {"cap": 1}},
            "resource": {"device": "mps", "memory_mb": 2048, "gpu_memory_mb": 0},
            "lockfile_sha256": _hex64("1"),
            "managed_model_compatibility": [
                {"framework": "ultralytics", "format": "pt", "runtime_device": "mps"}
            ],
        }
    )
    inst = PluginInstallation(
        installation_id=uuid.uuid4(),
        manifest=manifest,
        status="active",
        revision=1,
        resource=PluginResourceBinding(
            gpu_resource_id=None,
            physical_gpu_uuid=None,
            logical_device="mps:0",
        ),
        execution_mode="uv_venv",
    )
    resp = PluginInstallationResponse(registry_id=uuid.uuid4(), installation=inst)
    assert resp.summary is not None
    assert resp.summary.device == "mps"
    assert resp.summary.configured_device == "mps:0"
    assert resp.summary.locally_arbitrated_gpu is False


def test_unsupported_target_error_lists_available_devices_and_consent_flag() -> None:
    artifacts = [
        {
            "os": "darwin",
            "arch": "arm64",
            "device": "cpu",
            "execution_mode": "uv_venv",
            "python_version": ">=3.11,<3.13",
            "package_url": "https://example.com/cpu.tar.gz",
            "package_sha256": _hex64("a"),
            "lockfile_sha256": _hex64("b"),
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
            plugin_id="demo",
        )
    detail = exc_info.value.to_detail()
    assert detail["available_devices"] == ["cpu"]
    assert detail["requested_device"] == "mps"
    assert detail["requires_explicit_fallback_consent"] is True
