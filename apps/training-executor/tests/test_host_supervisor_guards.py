from __future__ import annotations

from unittest.mock import patch

import pytest
from yoao.contracts.training.observability import InputMismatchError

from training_executor.plugin_runner import (
    resolve_container_runtime,
    scrubbed_local_env,
)
from training_executor.worker import _probe_nvidia_gpu


def test_resolve_container_runtime_rejects_remote_docker_host_and_allows_none() -> None:
    assert resolve_container_runtime({"TRAINING_CONTAINER_RUNTIME": "none"}) is None
    for remote in (
        "tcp://10.0.0.5:2375",
        "ssh://ops@10.0.0.5",
        "https://docker.internal:2376",
    ):
        with pytest.raises(InputMismatchError, match="Remote DOCKER_HOST"):
            resolve_container_runtime({"DOCKER_HOST": remote})


def test_scrubbed_local_env_strips_control_secrets_and_pins_gpu() -> None:
    env = scrubbed_local_env(
        requires_gpu=True,
        gpu_uuid="GPU-0d0ff398-3fa6-778c-8611-a45fbadecabb",
        extra={
            "SECRET_KEY": "leaked",
            "TRAINING_EXECUTOR_TOKEN": "leaked",
            "YOAO_MASTER_KEY": "leaked",
            "YOAO_DEPLOYER_CAP_FILE": "/tmp/leaked.cap",
            "YOAO_NOTIFICATION_KEY_FILE": "/tmp/leaked.key",
            "YOAO_SCHEDULE_CAP_FILE": "/tmp/schedule.cap",
            "YOAO_CHANNEL_CAP_FILE": "/tmp/channel.cap",
            "YOAO_INFERENCE_KEY_FILE": "/tmp/inference.key",
            "CUSTOM_SAFE": "ok",
        },
        base_env={"PATH": "/usr/bin", "DATABASE_URL": "postgres://secret"},
    )
    assert env["CUDA_VISIBLE_DEVICES"] == "GPU-0d0ff398-3fa6-778c-8611-a45fbadecabb"
    assert env["CUSTOM_SAFE"] == "ok"
    for forbidden in (
        "SECRET_KEY",
        "DATABASE_URL",
        "TRAINING_EXECUTOR_TOKEN",
        "YOAO_MASTER_KEY",
        "YOAO_DEPLOYER_CAP_FILE",
        "YOAO_NOTIFICATION_KEY_FILE",
        "YOAO_SCHEDULE_CAP_FILE",
        "YOAO_CHANNEL_CAP_FILE",
        "YOAO_INFERENCE_KEY_FILE",
    ):
        assert forbidden not in env

    cpu_env = scrubbed_local_env(requires_gpu=False, base_env={"PATH": "/usr/bin"})
    assert cpu_env["CUDA_VISIBLE_DEVICES"] == ""
    assert cpu_env["NVIDIA_VISIBLE_DEVICES"] == "void"


def test_probe_nvidia_gpu_selects_unique_uuid_on_multi_gpu_host() -> None:
    fake_output = (
        "GPU-1111, NVIDIA GeForce RTX 3090, 550.54\n"
        "GPU-2222, NVIDIA GeForce RTX 3090, 550.54\n"
    )
    with patch("subprocess.check_output", return_value=fake_output):
        name, driver = _probe_nvidia_gpu("GPU-2222")
        assert name == "NVIDIA GeForce RTX 3090"
        assert driver == "550.54"
        with pytest.raises(RuntimeError, match="exactly one physical GPU"):
            _probe_nvidia_gpu("GPU-9999")
