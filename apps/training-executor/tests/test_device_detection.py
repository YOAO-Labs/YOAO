from __future__ import annotations

import platform
import sys
from types import SimpleNamespace

import pytest
from yoao.contracts.training.observability import InputMismatchError
from training_executor import observability, plugin_runner, worker


def test_runtime_identity_mps_uses_real_macos_hardware_probe_and_never_forges_cuda_uuid(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    monkeypatch.setenv("TRAINING_DEVICE_KIND", "mps")
    monkeypatch.delenv("TRAINING_GPU_UUID", raising=False)

    if platform.system() == "Darwin" and platform.machine().lower() in {
        "arm64",
        "aarch64",
    }:
        rt = worker.runtime_identity(
            container_runtime_available=True,
            discovered_local_plugins=[],
        )
        assert rt["device_kind"] == "mps"
        assert rt["configured_device"] == "mps"
        assert rt["effective_device"] == "mps"
        assert rt["available_devices"] == ["mps", "cpu"]
        assert rt["gpu_uuid"] is None
        assert rt["gpu_name"] is None
        assert rt["driver_version"] is None
        assert rt["mps_device_id"] == "mps:0"
        assert isinstance(rt["mps_chip_name"], str) and len(rt["mps_chip_name"]) > 0
        assert isinstance(rt["unified_memory_mb"], int) and rt["unified_memory_mb"] > 0
        assert "local_process" in rt["execution_modes"]
        assert "container" not in rt["execution_modes"]


def test_probe_apple_mps_fails_closed_on_non_darwin_or_unavailable_torch(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    monkeypatch.setattr(worker.platform, "system", lambda: "Linux")
    monkeypatch.setattr(worker.platform, "machine", lambda: "x86_64")
    with pytest.raises(RuntimeError, match="macOS arm64"):
        worker._probe_apple_mps()

    monkeypatch.setattr(worker.platform, "system", lambda: "Darwin")
    monkeypatch.setattr(worker.platform, "machine", lambda: "arm64")
    monkeypatch.setattr(
        worker.subprocess,
        "check_output",
        lambda cmd, **kw: (
            "Apple M4 Pro\n" if "machdep.cpu.brand_string" in cmd else "51539607552\n"
        ),
    )

    fake_torch_ok = SimpleNamespace(
        backends=SimpleNamespace(
            mps=SimpleNamespace(is_built=lambda: True, is_available=lambda: True)
        )
    )
    monkeypatch.setitem(sys.modules, "torch", fake_torch_ok)
    info = worker._probe_apple_mps()
    assert info["mps_device_id"] == "mps:0"
    assert info["mps_chip_name"] == "Apple M4 Pro"
    assert info["unified_memory_mb"] == 49152
    assert info["mps_torch_verified"] is True

    fake_torch_missing = SimpleNamespace(
        backends=SimpleNamespace(
            mps=SimpleNamespace(is_built=lambda: True, is_available=lambda: False)
        )
    )
    monkeypatch.setitem(sys.modules, "torch", fake_torch_missing)
    with pytest.raises(RuntimeError, match="PyTorch MPS backend is not available"):
        worker._probe_apple_mps()


def test_runtime_identity_cuda_cpu_and_preview_guards(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    monkeypatch.setenv("TRAINING_DEVICE_KIND", "cpu")
    monkeypatch.setenv("TRAINING_CPU_SLOT", "0")
    cpu_rt = worker.runtime_identity(
        container_runtime_available=False, discovered_local_plugins=[]
    )
    assert cpu_rt["device_kind"] == "cpu"
    assert cpu_rt["configured_device"] == "cpu"
    assert cpu_rt["effective_device"] == "cpu"
    assert cpu_rt["available_devices"] == ["cpu"]
    assert cpu_rt["gpu_uuid"] is None

    monkeypatch.setenv("TRAINING_DEVICE_KIND", "cuda")
    monkeypatch.setenv("TRAINING_GPU_UUID", "GPU-11111111-2222-3333-4444-555555555555")
    monkeypatch.setattr(
        worker,
        "_probe_nvidia_gpu",
        lambda uuid: ("RTX 4090", "555.42"),
    )
    cuda_rt = worker.runtime_identity(
        container_runtime_available=True, discovered_local_plugins=[]
    )
    assert cuda_rt["device_kind"] == "gpu"
    assert cuda_rt["configured_device"] == "cuda"
    assert cuda_rt["effective_device"] == "cuda"
    assert cuda_rt["available_devices"] == ["cuda", "cpu"]
    assert cuda_rt["gpu_uuid"] == "GPU-11111111-2222-3333-4444-555555555555"
    assert "container" in cuda_rt["execution_modes"]

    monkeypatch.setenv("TRAINING_DEVICE_KIND", "mps")
    with pytest.raises(ValueError, match="Preview-only supervisor"):
        worker.runtime_identity(force_cpu=True, discovered_local_plugins=[])

    monkeypatch.setenv("TRAINING_DEVICE_KIND", "tpu")
    with pytest.raises(ValueError, match="Unsupported TRAINING_DEVICE_KIND"):
        worker.runtime_identity(discovered_local_plugins=[])


def test_mps_local_env_and_container_rejection(tmp_path) -> None:
    mps_env = plugin_runner.scrubbed_local_env(
        requires_gpu=True,
        gpu_uuid=None,
        device_kind="mps",
        base_env={"PATH": "/usr/bin"},
    )
    assert mps_env["YOAO_TRAINING_DEVICE"] == "mps"
    assert mps_env["PYTORCH_ENABLE_MPS_FALLBACK"] == "0"
    assert mps_env["CUDA_VISIBLE_DEVICES"] == ""
    assert mps_env["NVIDIA_VISIBLE_DEVICES"] == "void"

    with pytest.raises(InputMismatchError, match="local_process"):
        plugin_runner.build_train_container_spec(
            resource_id="mac/mps-0",
            attempt_id="att-1",
            run_id="run-1",
            plugin_id="yoao-ultralytics",
            image=f"ghcr.io/yoao-labs/demo@sha256:{'a' * 64}",
            entrypoint=["python", "-m", "demo"],
            input_dir=tmp_path,
            output_dir=tmp_path,
            requires_gpu=True,
            slot_gpu_uuid=None,
            device_kind="mps",
        )


def test_process_sampler_never_calls_nvidia_smi_for_mps_or_non_cuda_uuid(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    def _forbid_nvidia_smi(*args, **kwargs):
        raise AssertionError("nvidia-smi must not be invoked for MPS/CPU slots")

    monkeypatch.setattr(observability.subprocess, "run", _forbid_nvidia_smi)
    for fake_uuid in (None, "mps:0", "apple-m4"):
        sampler = observability.ProcessSampler(fake_uuid)
        values = sampler.sample()
        for key in ("gpu_utilization", "gpu_used_mib", "gpu_total_mib"):
            assert values[key]["value"] is None
            assert values[key]["reason"] == "device_unavailable"
