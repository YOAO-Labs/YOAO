from __future__ import annotations

import socket
import sys
from uuid import uuid4

import pytest
from pydantic import ValidationError

from yoao.local_process_inference import (
    LocalProcessInferenceError,
    LocalProcessInferenceRunner,
    check_local_process_node_readiness,
    select_carrier_without_silent_fallback,
)
from yoao_inference_contract.plugin import (
    LocalProcessPackageSpec,
    PluginResourceBinding,
)


def test_carrier_selection_never_silently_converts_container_to_local_process() -> None:
    caps = check_local_process_node_readiness(
        node_id="cpu-node-1",
        runner_id="runner-1",
        local_process_enabled=True,
        isolation_ready=True,
        trusted_wheel_sources=("https://wheels.yoao.internal/official",),
    )
    assert caps.docker_required is False
    assert caps.local_process_enabled is True

    with pytest.raises(LocalProcessInferenceError, match="silent fallback"):
        select_carrier_without_silent_fallback(
            requested_mode="container",
            docker_available=False,
            local_process_ready=True,
        )
    assert (
        select_carrier_without_silent_fallback(
            requested_mode="local_process",
            docker_available=False,
            local_process_ready=True,
        )
        == "local_process"
    )

    with pytest.raises(ValidationError):
        LocalProcessPackageSpec(
            wheel_source="https://wheels.yoao.internal/official",
            artifact_sha256="a" * 64,
            lockfile_sha256="b" * 64,
            entrypoint_module="bash",
        )


def test_local_process_live_lifecycle_env_reuse_idempotency_and_guards(
    tmp_path,
) -> None:
    caps = check_local_process_node_readiness(
        node_id="cpu-node-1",
        runner_id="runner-1",
        local_process_enabled=True,
        isolation_ready=True,
        trusted_wheel_sources=("https://wheels.yoao.internal/official",),
    )
    runner = LocalProcessInferenceRunner(root_dir=tmp_path / "lp", capabilities=caps)
    pkg = LocalProcessPackageSpec(
        wheel_source="https://wheels.yoao.internal/official",
        artifact_sha256="1" * 64,
        lockfile_sha256="2" * 64,
        entrypoint_module="yoao_yolo_plugin.server",
    )
    inst_id = uuid4()
    reg_id = uuid4()

    with pytest.raises(LocalProcessInferenceError, match="super-admin"):
        runner.start_instance(
            start_job_id="job-0",
            installation_id=inst_id,
            registry_id=reg_id,
            package=pkg,
            command=(sys.executable, "-c", "import time; time.sleep(30)"),
            host="127.0.0.1",
            port=0,
            plugin_boot_id="boot-1",
            actor_is_super_admin=False,
        )

    with pytest.raises(LocalProcessInferenceError, match="G12"):
        runner.start_instance(
            start_job_id="job-gpu",
            installation_id=inst_id,
            registry_id=reg_id,
            package=pkg,
            command=(sys.executable, "-c", "import time; time.sleep(30)"),
            host="127.0.0.1",
            port=0,
            plugin_boot_id="boot-1",
            actor_is_super_admin=True,
            resource=PluginResourceBinding(
                gpu_resource_id="node/GPU-1",
                physical_gpu_uuid="GPU-1",
                logical_device="cuda:0",
            ),
        )

    with socket.socket(socket.AF_INET, socket.SOCK_STREAM) as s:
        s.bind(("127.0.0.1", 0))
        free_port = s.getsockname()[1]

    managed = runner.start_instance(
        start_job_id="job-1",
        installation_id=inst_id,
        registry_id=reg_id,
        package=pkg,
        command=(
            sys.executable,
            "-c",
            "import time; print('Authorization: Bearer token_secret_9876543210', flush=True); time.sleep(30)",
        ),
        host="127.0.0.1",
        port=free_port,
        plugin_boot_id="boot-1",
        actor_is_super_admin=True,
    )
    assert managed.env_rebuilt is True

    dup = runner.start_instance(
        start_job_id="job-1",
        installation_id=inst_id,
        registry_id=reg_id,
        package=pkg,
        command=(sys.executable, "-c", "import time; time.sleep(30)"),
        host="127.0.0.1",
        port=free_port,
        plugin_boot_id="boot-1",
        actor_is_super_admin=True,
    )
    assert dup.receipt.pid == managed.receipt.pid
    assert dup.receipt.pgid == managed.receipt.pgid

    import time

    time.sleep(0.15)
    logs = runner.read_redacted_logs(inst_id)
    assert "[REDACTED]" in logs
    assert "token_secret_9876543210" not in logs

    with pytest.raises(LocalProcessInferenceError, match="owning runner"):
        runner.stop_instance(
            installation_id=inst_id,
            caller_runner_id="other-runner",
            expected_receipt=managed.receipt,
        )

    forged = managed.receipt.model_copy(update={"process_start_ticks": "999999999"})
    with pytest.raises(LocalProcessInferenceError, match="mismatch"):
        runner.stop_instance(
            installation_id=inst_id,
            caller_runner_id="runner-1",
            expected_receipt=forged,
        )

    stop_res = runner.stop_instance(
        installation_id=inst_id,
        caller_runner_id="runner-1",
        expected_receipt=managed.receipt,
    )
    assert stop_res["stopped"] is True
    assert stop_res["pid_alive"] is False
    assert stop_res["shared_models_deleted"] is False

    restarted = runner.start_instance(
        start_job_id="job-2",
        installation_id=inst_id,
        registry_id=reg_id,
        package=pkg,
        command=(sys.executable, "-c", "import time; time.sleep(30)"),
        host="127.0.0.1",
        port=free_port,
        plugin_boot_id="boot-2",
        actor_is_super_admin=True,
    )
    assert restarted.env_rebuilt is False
    runner.stop_instance(
        installation_id=inst_id,
        caller_runner_id="runner-1",
        expected_receipt=restarted.receipt,
    )

    assert (
        runner.evaluate_crash_recovery(
            installation_id=inst_id,
            old_pgid_exit_confirmed=False,
            drain_complete=True,
            reactivation_allowed=True,
        )
        == "requires_inspection"
    )
    assert (
        runner.evaluate_crash_recovery(
            installation_id=inst_id,
            old_pgid_exit_confirmed=True,
            drain_complete=True,
            reactivation_allowed=True,
            max_restarts_per_window=1,
            now=100.0,
        )
        == "restart_allowed"
    )
    assert (
        runner.evaluate_crash_recovery(
            installation_id=inst_id,
            old_pgid_exit_confirmed=True,
            drain_complete=True,
            reactivation_allowed=True,
            max_restarts_per_window=1,
            now=110.0,
        )
        == "rate_limited"
    )
