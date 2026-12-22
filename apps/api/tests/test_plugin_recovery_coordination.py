"""PR4 tests: per-installation concurrency, non-blocking backoff, crash-resume, concurrent stop, and idle heartbeat."""

from __future__ import annotations

import importlib.util
from pathlib import Path
import time
from types import SimpleNamespace
from unittest.mock import MagicMock
from uuid import uuid4

import pytest

from app.services.plugin_deploy_operations import (
    DeployerConflict,
    PluginDeployJobStore,
    RECOVERY_BACKOFF_INITIAL_SECONDS,
    RECOVERY_BACKOFF_MAX_SECONDS,
    RECOVERY_MAX_ATTEMPTS_IN_WINDOW,
    compute_recovery_backoff_seconds,
    sanitize_job_for_project_admin,
)


def _load_runner_module():
    runner_path = (
        Path(__file__).resolve().parents[3]
        / "scripts"
        / "ops"
        / "plugin-deployer-runner.py"
    )
    spec = importlib.util.spec_from_file_location(
        "plugin_deployer_runner_pr4", runner_path
    )
    assert spec is not None and spec.loader is not None
    mod = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(mod)
    return mod


def _heartbeat(
    store: PluginDeployJobStore,
    *,
    deployment: str = "gpu-host",
    runner_id: str = "runner-pr4",
    owned: list[str],
    recover: bool = False,
):
    return store.record_node_heartbeat(
        {
            "deployment": deployment,
            "runner_id": runner_id,
            "runner_session_id": runner_id,
            "host_boot_id": str(uuid4()),
            "allowed_image_hosts": ["ghcr.io"],
            "docker_network": "yoao-plugins",
            "allowed_ports": [18100, 18101, 18102],
            "available_gpus": [
                {
                    "gpu_resource_id": "gpu-0",
                    "physical_gpu_uuid": "GPU-11111111-1111-1111-1111-111111111111",
                },
                {
                    "gpu_resource_id": "gpu-1",
                    "physical_gpu_uuid": "GPU-22222222-2222-2222-2222-222222222222",
                },
            ],
            "owned_installations": owned,
            "docker_available": True,
        },
        recover=recover,
    )


def test_backoff_and_installation_inspection_do_not_block_other_gpu_or_logs(tmp_path):
    store = PluginDeployJobStore(tmp_path / "queue")
    inst_a = str(uuid4())
    inst_b = str(uuid4())
    boot_prev = str(uuid4())
    boot_cur = str(uuid4())
    _heartbeat(store, owned=[inst_a, inst_b])

    job_a, created_a = store.enqueue_recovery_job(
        deployment="gpu-host",
        runner_id="runner-pr4",
        installation_id=inst_a,
        previous_host_boot_id=boot_prev,
        current_host_boot_id=boot_cur,
        intent_revision=1,
        expected_revision=2,
        gpu_resource_id="gpu-0",
        host_port=18100,
    )
    assert created_a is True and job_a is not None
    job_a_dup, created_dup = store.enqueue_recovery_job(
        deployment="gpu-host",
        runner_id="runner-pr4",
        installation_id=inst_a,
        previous_host_boot_id=boot_prev,
        current_host_boot_id=boot_cur,
        intent_revision=1,
        expected_revision=2,
        gpu_resource_id="gpu-0",
        host_port=18100,
    )
    assert created_dup is False
    assert job_a_dup is not None and job_a_dup["id"] == job_a["id"]

    base_now = time.time()
    claimed_a = store.claim_next_job(
        deployment="gpu-host", runner_id="runner-pr4", now=base_now
    )
    assert claimed_a is not None and claimed_a["id"] == job_a["id"]
    deferred_a = store.append_progress(
        job_id=job_a["id"],
        deployment="gpu-host",
        runner_id="runner-pr4",
        phase="recovering",
        message="transient failure",
        kind="error",
        requeue=True,
        consume_attempt=True,
        delay_seconds=300,
        now=base_now,
    )
    assert deferred_a["status"] == "queued"
    assert deferred_a["attempt_count"] == 1
    assert deferred_a["next_attempt_at"] is not None

    job_b, created_b = store.enqueue_recovery_job(
        deployment="gpu-host",
        runner_id="runner-pr4",
        installation_id=inst_b,
        previous_host_boot_id=boot_prev,
        current_host_boot_id=boot_cur,
        intent_revision=1,
        expected_revision=2,
        gpu_resource_id="gpu-1",
        host_port=18101,
    )
    assert created_b is True and job_b is not None
    claimed_b = store.claim_next_job(
        deployment="gpu-host", runner_id="runner-pr4", now=base_now + 1
    )
    assert claimed_b is not None and claimed_b["id"] == job_b["id"]
    store.append_progress(
        job_id=job_b["id"],
        deployment="gpu-host",
        runner_id="runner-pr4",
        phase="complete",
        message="recovered B",
        status="succeeded",
        kind="success",
    )

    claimed_a2 = store.claim_next_job(
        deployment="gpu-host", runner_id="runner-pr4", now=base_now + 301
    )
    assert claimed_a2 is not None and claimed_a2["id"] == job_a["id"]
    blocked_a = store.append_progress(
        job_id=job_a["id"],
        deployment="gpu-host",
        runner_id="runner-pr4",
        phase="recovering",
        message="image drift",
        status="failed",
        kind="error",
        uncertain=True,
        blocker_code="evidence_conflict",
        recovery_stage="requires_inspection",
    )
    assert blocked_a["requires_inspection"] is True

    logs_a = store.reserve(
        action="logs_inference_container",
        payload={"installation_id": inst_a, "expected_revision": 2, "tail": 100},
        requested_by_id=str(uuid4()),
        requested_by_role="super_admin",
        expected_deployment="gpu-host",
        expected_runner_id="runner-pr4",
    )
    store.publish(logs_a["id"])
    claimed_logs = store.claim_next_job(
        deployment="gpu-host", runner_id="runner-pr4", now=base_now + 302
    )
    assert claimed_logs is not None and claimed_logs["id"] == logs_a["id"]
    store.append_progress(
        job_id=logs_a["id"],
        deployment="gpu-host",
        runner_id="runner-pr4",
        phase="complete",
        message="logs ok",
        status="succeeded",
        kind="success",
    )

    inst_c = str(uuid4())
    inst_d = str(uuid4())
    _heartbeat(store, owned=[inst_a, inst_b, inst_c, inst_d])
    job_c, created_c = store.enqueue_recovery_job(
        deployment="gpu-host",
        runner_id="runner-pr4",
        installation_id=inst_c,
        previous_host_boot_id=boot_prev,
        current_host_boot_id=boot_cur,
        intent_revision=1,
        expected_revision=1,
        gpu_resource_id="gpu-1",
        host_port=18101,
    )
    assert created_c is True and job_c is not None
    claimed_c = store.claim_next_job(
        deployment="gpu-host", runner_id="runner-pr4", now=base_now + 303
    )
    assert claimed_c is not None and claimed_c["id"] == job_c["id"]

    with pytest.raises(DeployerConflict):
        store.enqueue_recovery_job(
            deployment="gpu-host",
            runner_id="runner-pr4",
            installation_id=inst_d,
            previous_host_boot_id=boot_prev,
            current_host_boot_id=boot_cur,
            intent_revision=1,
            expected_revision=1,
            gpu_resource_id="gpu-0",
            host_port=18102,
            raise_on_conflict=True,
        )


def test_backoff_bounds_dependency_waits_do_not_consume_budget_and_5th_failure_halts(
    tmp_path,
):
    assert compute_recovery_backoff_seconds(1) == RECOVERY_BACKOFF_INITIAL_SECONDS
    assert compute_recovery_backoff_seconds(2) == 10
    assert compute_recovery_backoff_seconds(3) == 20
    assert compute_recovery_backoff_seconds(10) == RECOVERY_BACKOFF_MAX_SECONDS

    store = PluginDeployJobStore(tmp_path / "queue")
    inst_a = str(uuid4())
    _heartbeat(store, owned=[inst_a])
    job, created = store.enqueue_recovery_job(
        deployment="gpu-host",
        runner_id="runner-pr4",
        installation_id=inst_a,
        previous_host_boot_id=str(uuid4()),
        current_host_boot_id=str(uuid4()),
        intent_revision=1,
        expected_revision=1,
        gpu_resource_id="gpu-0",
        host_port=18100,
    )
    assert created and job is not None

    now = time.time()
    for i in range(7):
        claimed = store.claim_next_job(
            deployment="gpu-host", runner_id="runner-pr4", now=now
        )
        assert claimed is not None
        updated = store.append_progress(
            job_id=job["id"],
            deployment="gpu-host",
            runner_id="runner-pr4",
            phase="recovering",
            message="waiting for nvidia driver",
            requeue=True,
            consume_attempt=False,
            delay_seconds=5,
            waiting_for=["nvidia_gpu"],
            now=now,
        )
        assert updated["status"] == "queued"
        assert updated["attempt_count"] == 0
        assert updated["waiting_for"] == ["nvidia_gpu"]
        assert updated["requires_inspection"] is False
        now += 6

    for attempt in range(1, RECOVERY_MAX_ATTEMPTS_IN_WINDOW + 1):
        claimed = store.claim_next_job(
            deployment="gpu-host", runner_id="runner-pr4", now=now
        )
        assert claimed is not None
        updated = store.append_progress(
            job_id=job["id"],
            deployment="gpu-host",
            runner_id="runner-pr4",
            phase="recovering",
            message=f"attempt {attempt} failed",
            kind="error",
            requeue=True,
            consume_attempt=True,
            now=now,
        )
        assert updated["attempt_count"] == attempt
        if attempt < RECOVERY_MAX_ATTEMPTS_IN_WINDOW:
            assert updated["status"] == "queued"
            assert updated["requires_inspection"] is False
            now += compute_recovery_backoff_seconds(attempt) + 1
        else:
            assert updated["status"] == "failed"
            assert updated["requires_inspection"] is True
            assert updated["blocker_code"] == "max_attempts_exceeded"

    sanitized = sanitize_job_for_project_admin(updated)
    assert sanitized["attempt_count"] == RECOVERY_MAX_ATTEMPTS_IN_WINDOW
    assert sanitized["blocker_code"] == "max_attempts_exceeded"
    assert sanitized["logs"] == []
    assert sanitized["request_summary"] is None


def test_crash_resume_requeues_recovery_and_concurrent_stop_cancels_backoff(tmp_path):
    store = PluginDeployJobStore(tmp_path / "queue")
    inst_a = str(uuid4())
    _heartbeat(store, owned=[inst_a])
    job, _ = store.enqueue_recovery_job(
        deployment="gpu-host",
        runner_id="runner-pr4",
        installation_id=inst_a,
        previous_host_boot_id=str(uuid4()),
        current_host_boot_id=str(uuid4()),
        intent_revision=1,
        expected_revision=2,
        gpu_resource_id="gpu-0",
        host_port=18100,
    )
    assert job is not None
    claimed = store.claim_next_job(deployment="gpu-host", runner_id="runner-pr4")
    assert claimed is not None and claimed["status"] == "running"

    _heartbeat(store, owned=[inst_a], recover=True)
    reloaded = store.read(f"{job['id']}.json")
    assert reloaded["status"] == "queued"
    assert reloaded["requires_inspection"] is False
    assert reloaded["recovery_stage"] == "resuming_after_crash"

    runner_session_2 = "runner-pr4-restarted"
    store.record_node_heartbeat(
        {
            "deployment": "gpu-host",
            "runner_id": runner_session_2,
            "endpoint_host": "127.0.0.1",
            "allowed_image_hosts": ["ghcr.io"],
            "docker_network": "yoao-plugins",
            "allowed_ports": [18100, 18101],
            "available_gpus": [{"gpu_resource_id": "gpu-0"}],
            "owned_installations": [inst_a],
            "docker_available": True,
        },
        recover=True,
    )
    rebound = store.read(f"{job['id']}.json")
    assert rebound["runner_id"] == runner_session_2
    claimed_after_restart = store.claim_next_job(
        deployment="gpu-host", runner_id=runner_session_2, now=time.time()
    )
    assert claimed_after_restart is not None
    assert claimed_after_restart["id"] == job["id"]
    assert claimed_after_restart["runner_id"] == runner_session_2

    now = time.time()
    store.append_progress(
        job_id=job["id"],
        deployment="gpu-host",
        runner_id=runner_session_2,
        phase="recovering",
        message="backing off",
        requeue=True,
        consume_attempt=True,
        delay_seconds=60,
        now=now,
    )
    stop_job = store.reserve(
        action="stop_inference_container",
        payload={"installation_id": inst_a, "expected_revision": 2},
        requested_by_id=str(uuid4()),
        requested_by_role="super_admin",
        expected_deployment="gpu-host",
        expected_runner_id=runner_session_2,
    )
    store.publish(stop_job["id"])
    cancelled_recovery = store.read(f"{job['id']}.json")
    assert cancelled_recovery["status"] == "failed"
    assert cancelled_recovery["blocker_code"] == "desired_stopped"
    assert cancelled_recovery["requires_inspection"] is False


def test_runner_executes_recovery_and_handles_token_horizon_and_concurrent_stop(
    tmp_path,
):
    runner_mod = _load_runner_module()
    store = PluginDeployJobStore(tmp_path / "queue")
    state_root = tmp_path / "state"
    inst_id = str(uuid4())
    prev_boot = str(uuid4())
    cur_boot = str(uuid4())
    inst_dir = state_root / inst_id
    inst_dir.mkdir(parents=True)
    receipt_path = inst_dir / "receipt.json"
    receipt_path.write_text(
        __import__("json").dumps(
            {
                "installation_id": inst_id,
                "host_boot_id": prev_boot,
                "execution_mode": "container",
                "launch": {
                    "installation_id": inst_id,
                    "registry_id": inst_id,
                    "artifact": "ghcr.io/yoao/yolo@sha256:" + "a" * 64,
                    "image_id": "sha256:" + "1" * 64,
                    "container_id": "2" * 64,
                    "host_boot_id": prev_boot,
                },
                "resource": {
                    "logical_device": "cuda:0",
                    "gpu_resource_id": "gpu-0",
                    "physical_gpu_uuid": "GPU-11111111-1111-1111-1111-111111111111",
                },
            }
        ),
        encoding="utf-8",
    )
    receipt_path.chmod(0o600)
    inst_dir.chmod(0o700)

    calls = {"count": 0}

    class _FakeDeployment:
        def recover_offline(self, **kwargs):
            calls["count"] += 1
            if calls["count"] == 1:
                raise RuntimeError("gpu_offline_token_horizon_pending: wait_seconds=5")
            return SimpleNamespace(
                installation=SimpleNamespace(
                    installation_id=inst_id,
                    status="active",
                    revision=3,
                )
            )

    runner = runner_mod.PluginDeployerRunner(
        deployment="gpu-host",
        store=store,
        state_root=state_root,
        allowed_image_hosts=["ghcr.io"],
        docker_network="yoao-plugins",
        allowed_ports=[18100],
        available_gpus=[
            {
                "gpu_resource_id": "gpu-0",
                "physical_gpu_uuid": "GPU-11111111-1111-1111-1111-111111111111",
            }
        ],
        api_url="http://127.0.0.1:8000",
        api_client=MagicMock(),
        deployment_factory=lambda _dir: _FakeDeployment(),
        docker_prober=lambda: True,
        uv_prober=lambda: False,
        driver_version_prober=lambda: "550.54.15",
        host_boot_id_provider=lambda: cur_boot,
        container_observer=lambda: [],
    )
    runner.write_heartbeat()
    job, created = store.enqueue_recovery_job(
        deployment="gpu-host",
        runner_id=runner.runner_id,
        installation_id=inst_id,
        previous_host_boot_id=prev_boot,
        current_host_boot_id=cur_boot,
        intent_revision=1,
        expected_revision=2,
        gpu_resource_id="gpu-0",
        host_port=18100,
    )
    assert created and job is not None

    ran1 = runner.poll_once()
    assert ran1 is not None
    assert ran1["status"] == "queued"
    assert ran1["attempt_count"] == 0
    assert ran1["waiting_for"] == ["token_expiry_high_water"]

    raw = store.read(f"{job['id']}.json")
    raw["next_attempt_at"] = None
    store.write(f"{job['id']}.json", raw)

    ran2 = runner.poll_once()
    assert ran2 is not None
    assert ran2["status"] == "succeeded"
    assert ran2["result"]["outcome"] == "recovered"
    assert ran2["result"]["host_boot_id"] == cur_boot
    assert calls["count"] == 2


def test_runner_refreshes_gpus_accepts_paired_node_proof_and_token_horizon_response(
    tmp_path,
):
    import json
    from yoao.errors import APIStatusError

    runner_mod = _load_runner_module()
    store = PluginDeployJobStore(tmp_path / "queue")
    state_root = tmp_path / "state"
    inst_id = str(uuid4())
    node_id = str(uuid4())
    prev_boot = str(uuid4())
    cur_boot = str(uuid4())
    gpu_uuid = "GPU-22222222-2222-2222-2222-222222222222"
    inst_dir = state_root / inst_id
    inst_dir.mkdir(parents=True)
    receipt_path = inst_dir / "receipt.json"
    receipt_path.write_text(
        json.dumps(
            {
                "installation_id": inst_id,
                "host_boot_id": prev_boot,
                "execution_mode": "container",
                "launch": {
                    "installation_id": inst_id,
                    "registry_id": inst_id,
                    "artifact": "ghcr.io/yoao/yolo@sha256:" + "a" * 64,
                    "image_id": "sha256:" + "1" * 64,
                    "container_id": "3" * 64,
                    "host_boot_id": prev_boot,
                },
                "resource": {
                    "logical_device": "cuda:0",
                    "gpu_resource_id": "gpu-0",
                    "physical_gpu_uuid": gpu_uuid,
                },
            }
        ),
        encoding="utf-8",
    )
    receipt_path.chmod(0o600)
    inst_dir.chmod(0o700)

    gpu_state = {"ready": False}
    recover_calls = {"count": 0, "proofs": []}

    class _FakeDeployment:
        def recover_offline(self, **kwargs):
            recover_calls["count"] += 1
            recover_calls["proofs"].append(kwargs["offline_termination"])
            if recover_calls["count"] == 1:
                raise APIStatusError(
                    503,
                    {
                        "error_code": "gpu_capacity_unavailable",
                        "message": "token_horizon_not_passed",
                    },
                )
            return SimpleNamespace(
                installation=SimpleNamespace(
                    installation_id=inst_id,
                    status="active",
                    revision=3,
                )
            )

    runner = runner_mod.PluginDeployerRunner(
        deployment="gpu-host",
        node_id=node_id,
        store=store,
        state_root=state_root,
        allowed_image_hosts=["ghcr.io"],
        docker_network="yoao-plugins",
        allowed_ports=[18100],
        available_gpus=[],
        gpu_prober=lambda: (
            [{"gpu_resource_id": "gpu-0", "physical_gpu_uuid": gpu_uuid}]
            if gpu_state["ready"]
            else []
        ),
        api_url="http://127.0.0.1:8000",
        api_client=MagicMock(),
        deployment_factory=lambda _dir: _FakeDeployment(),
        docker_prober=lambda: True,
        uv_prober=lambda: False,
        driver_version_prober=lambda: "550.54.15",
        host_boot_id_provider=lambda: cur_boot,
        container_observer=lambda: [],
    )
    runner.write_heartbeat()
    job, created = store.enqueue_recovery_job(
        deployment="gpu-host",
        runner_id=runner.runner_id,
        installation_id=inst_id,
        previous_host_boot_id=prev_boot,
        current_host_boot_id=cur_boot,
        intent_revision=1,
        expected_revision=2,
        gpu_resource_id="gpu-0",
        host_port=18100,
    )
    assert created and job is not None

    wait_gpu = runner.poll_once()
    assert wait_gpu is not None
    assert wait_gpu["status"] == "queued"
    assert wait_gpu["attempt_count"] == 0
    assert wait_gpu["waiting_for"] == ["nvidia_gpu"]
    assert recover_calls["count"] == 0

    gpu_state["ready"] = True
    raw = store.read(f"{job['id']}.json")
    raw["next_attempt_at"] = None
    store.write(f"{job['id']}.json", raw)

    wait_horizon = runner.poll_once()
    assert wait_horizon is not None
    assert wait_horizon["status"] == "queued"
    assert wait_horizon["attempt_count"] == 0
    assert wait_horizon["waiting_for"] == ["token_expiry_high_water"]
    assert recover_calls["count"] == 1
    assert recover_calls["proofs"][0].termination_kind == "host_reboot"

    raw = store.read(f"{job['id']}.json")
    raw["next_attempt_at"] = None
    store.write(f"{job['id']}.json", raw)

    succeeded = runner.poll_once()
    assert succeeded is not None
    assert succeeded["status"] == "succeeded"
    assert succeeded["result"]["outcome"] == "recovered"
    assert recover_calls["count"] == 2


def test_runner_legacy_takeover_builds_valid_wire_proof_with_legacy_evidence(tmp_path):
    import json

    runner_mod = _load_runner_module()
    store = PluginDeployJobStore(tmp_path / "queue")
    state_root = tmp_path / "state"
    inst_id = str(uuid4())
    node_id = str(uuid4())
    cur_boot = str(uuid4())
    takeover_job_id = str(uuid4())
    cid = "4" * 64
    inst_dir = state_root / inst_id
    inst_dir.mkdir(parents=True)
    receipt_path = inst_dir / "receipt.json"
    receipt_path.write_text(
        json.dumps(
            {
                "installation_id": inst_id,
                "execution_mode": "container",
                "launch": {
                    "installation_id": inst_id,
                    "registry_id": inst_id,
                    "artifact": "ghcr.io/yoao/yolo@sha256:" + "a" * 64,
                    "image_id": "sha256:" + "1" * 64,
                    "container_id": cid,
                },
            }
        ),
        encoding="utf-8",
    )
    receipt_path.chmod(0o600)
    inst_dir.chmod(0o700)

    captured_proofs = []

    class _FakeDeployment:
        def recover_offline(self, **kwargs):
            captured_proofs.append(kwargs["offline_termination"])
            return SimpleNamespace(
                installation=SimpleNamespace(
                    installation_id=inst_id,
                    status="active",
                    revision=3,
                )
            )

    runner = runner_mod.PluginDeployerRunner(
        deployment="gpu-host",
        node_id=node_id,
        store=store,
        state_root=state_root,
        allowed_image_hosts=["ghcr.io"],
        docker_network="yoao-plugins",
        allowed_ports=[18100],
        available_gpus=[],
        api_url="http://127.0.0.1:8000",
        api_client=MagicMock(),
        deployment_factory=lambda _dir: _FakeDeployment(),
        docker_prober=lambda: True,
        uv_prober=lambda: False,
        driver_version_prober=lambda: "550.54.15",
        host_boot_id_provider=lambda: cur_boot,
        kernel_boot_time_provider=lambda: "2026-12-22T02:00:00Z",
        container_observer=lambda: [],
    )
    runner.write_heartbeat()
    job, created = store.enqueue_recovery_job(
        deployment="gpu-host",
        runner_id=runner.runner_id,
        installation_id=inst_id,
        previous_host_boot_id=None,
        current_host_boot_id=cur_boot,
        intent_revision=1,
        expected_revision=2,
        termination_kind="legacy_host_reboot_takeover",
        extra_payload={
            "container_id": cid,
            "takeover_job_id": takeover_job_id,
            "legacy_evidence": {
                "kernel_boot_time": "2026-12-22T02:00:00Z",
                "container_started_at": "2026-12-21T10:00:00Z",
            },
        },
    )
    assert created and job is not None

    done = runner.poll_once()
    assert done is not None
    assert done["status"] == "succeeded"
    assert len(captured_proofs) == 1
    assert captured_proofs[0].termination_kind == "legacy_host_reboot_takeover"
    assert str(captured_proofs[0].takeover_job_id) == takeover_job_id


def test_preflight_accepts_node_credential_file_without_legacy_token(tmp_path):
    import json
    import sys

    ops_dir = Path(__file__).resolve().parents[3] / "scripts" / "ops"
    if str(ops_dir) not in sys.path:
        sys.path.insert(0, str(ops_dir))
    import yoao_host

    cred_path = tmp_path / "node_cred.json"
    cred_path.write_text(
        json.dumps(
            {
                "node_id": str(uuid4()),
                "deployment": "gpu-host",
                "token": "n" * 48,
            }
        ),
        encoding="utf-8",
    )
    cred_path.chmod(0o600)

    ok_res = yoao_host.verify_plugin_deployer_preflight(
        env_map={
            "PLUGIN_DEPLOYER_NODE_CREDENTIAL_FILE": str(cred_path),
            "PLUGIN_DEPLOYER_DEPLOYMENT_NAME": "gpu-host",
            "PLUGIN_DEPLOYER_ALLOWED_PORTS": "18100",
        },
        require_non_root=False,
        require_docker=False,
        ensure_network=False,
        port_checker=lambda _h, _p: True,
        which_fn=lambda name: f"/usr/bin/{name}",
    )
    assert ok_res["ok"] is True
    token_check = next(
        c for c in ok_res["checks"] if c["component"] == "deployer_token"
    )
    assert token_check["ok"] is True

    mismatch_res = yoao_host.verify_plugin_deployer_preflight(
        env_map={
            "PLUGIN_DEPLOYER_NODE_CREDENTIAL_FILE": str(cred_path),
            "PLUGIN_DEPLOYER_DEPLOYMENT_NAME": "other-host",
            "PLUGIN_DEPLOYER_ALLOWED_PORTS": "18100",
        },
        require_non_root=False,
        require_docker=False,
        ensure_network=False,
        port_checker=lambda _h, _p: True,
        which_fn=lambda name: f"/usr/bin/{name}",
    )
    assert mismatch_res["ok"] is False

    cred_path.chmod(0o644)
    perm_res = yoao_host.verify_plugin_deployer_preflight(
        env_map={
            "PLUGIN_DEPLOYER_NODE_CREDENTIAL_FILE": str(cred_path),
            "PLUGIN_DEPLOYER_DEPLOYMENT_NAME": "gpu-host",
            "PLUGIN_DEPLOYER_ALLOWED_PORTS": "18100",
        },
        require_non_root=False,
        require_docker=False,
        ensure_network=False,
        port_checker=lambda _h, _p: True,
        which_fn=lambda name: f"/usr/bin/{name}",
    )
    assert perm_res["ok"] is False
