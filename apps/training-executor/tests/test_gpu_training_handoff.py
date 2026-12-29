"""Executor-side tests for exit-proof retention and Apple Silicon MPS unified-memory guard."""

from __future__ import annotations

from types import SimpleNamespace

import pytest

from training_executor import observability, worker
from training_executor.plugin_runner import LeaseRetainedError


from yoao.container_runtime import ContainerInspection, ContainerStateInfo


class _FakeContainerRuntime:
    def __init__(
        self,
        *,
        running: bool = False,
        missing: bool = False,
        raise_error: bool = False,
    ) -> None:
        self._running = running
        self._missing = missing
        self._raise_error = raise_error
        self.calls: list[tuple[str | None, str | None]] = []

    def inspect_container(
        self,
        *,
        name: str | None = None,
        container_id: str | None = None,
    ) -> ContainerInspection | None:
        self.calls.append((name, container_id))
        if self._raise_error:
            raise RuntimeError("docker daemon unreachable")
        if self._missing:
            return None
        return ContainerInspection(
            container_id=container_id or ("0" * 64),
            name=name or "yoao-trainer-test",
            image_id="sha256:" + ("a" * 64),
            image_ref="registry.example/trainer@sha256:" + ("a" * 64),
            labels={},
            host_config={},
            mounts=(),
            user="1000:1000",
            entrypoint=None,
            cmd=None,
            state=ContainerStateInfo(
                running=self._running,
                restarting=False,
                paused=False,
                dead=False,
                started_at="2026-12-29T00:00:00Z",
                finished_at="" if self._running else "2026-12-29T00:01:00Z",
                exit_code=0,
            ),
        )


def test_verify_training_exit_proof_handles_container_and_process_states(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    rt_running = _FakeContainerRuntime(running=True)
    running_proof = worker.verify_training_exit_proof(
        {"container_id": "a" * 64, "assignment": {"attempt_id": "att-1"}},
        container_runtime=rt_running,
    )
    assert running_proof["proven"] is False
    assert running_proof["reason"] == "container_still_running"
    assert rt_running.calls == [(None, "a" * 64)]

    unavailable_proof = worker.verify_training_exit_proof(
        {"container_id": "a" * 64, "assignment": {"attempt_id": "att-1"}},
        container_runtime=None,
    )
    assert unavailable_proof["proven"] is False
    assert unavailable_proof["reason"] == "container_runtime_unavailable"

    error_proof = worker.verify_training_exit_proof(
        {"container_id": "a" * 64, "assignment": {"attempt_id": "att-1"}},
        container_runtime=_FakeContainerRuntime(raise_error=True),
    )
    assert error_proof["proven"] is False
    assert error_proof["reason"] == "container_inspect_failed"

    exited_proof = worker.verify_training_exit_proof(
        {"container_id": "a" * 64, "assignment": {"attempt_id": "att-1"}},
        container_runtime=_FakeContainerRuntime(running=False),
    )
    assert exited_proof["proven"] is True
    assert exited_proof["verification_state"] == "container_exited"

    rt_missing = _FakeContainerRuntime(missing=True)
    removed_proof = worker.verify_training_exit_proof(
        {"container_name": "yoao-trainer-gone", "assignment": {"attempt_id": "att-1"}},
        container_runtime=rt_missing,
    )
    assert removed_proof["proven"] is True
    assert removed_proof["verification_state"] == "container_exited"
    assert rt_missing.calls == [("yoao-trainer-gone", None)]

    monkeypatch.setattr(
        worker, "verify_physical_process", lambda *_a, **_kw: "alive_same_process"
    )
    alive_proc = worker.verify_training_exit_proof(
        {"process": {"pid": 1234}, "assignment": {"attempt_id": "att-2"}}
    )
    assert alive_proc["proven"] is False

    monkeypatch.setattr(
        worker, "verify_physical_process", lambda *_a, **_kw: "exited_or_reused"
    )
    exited_proc = worker.verify_training_exit_proof(
        {"process": {"pid": 1234}, "assignment": {"attempt_id": "att-2"}}
    )
    assert exited_proc["proven"] is True


def test_ensure_process_exited_before_publish_retains_lease_when_unverifiable() -> None:
    sup = object.__new__(worker.Supervisor)
    sup.container_runtime = None
    journal = {
        "container_id": "cid-unverifiable",
        "assignment": {"attempt_id": "att-retain"},
    }
    with pytest.raises(LeaseRetainedError):
        sup._ensure_process_exited_before_publish(journal)


def test_mps_unified_memory_pressure_sampling_and_guard(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    gib = 1024 * 1024 * 1024
    monkeypatch.setattr(
        observability.psutil,
        "virtual_memory",
        lambda: SimpleNamespace(
            total=24 * gib,
            available=10 * gib,
            used=14 * gib,
            wired=3 * gib,
        ),
    )
    monkeypatch.setattr(
        observability.psutil,
        "swap_memory",
        lambda: SimpleNamespace(used=256 * 1024 * 1024),
    )
    normal = observability.sample_mps_unified_memory_pressure()
    assert normal["device_kind"] == "mps"
    assert normal["pressure_level"] == "normal"
    ok, reason = worker.evaluate_mps_unified_memory_guard(normal)
    assert ok is True
    assert reason == "mps_unified_memory_ok"

    monkeypatch.setattr(
        observability.psutil,
        "virtual_memory",
        lambda: SimpleNamespace(
            total=24 * gib,
            available=1 * gib,
            used=23 * gib,
            wired=6 * gib,
        ),
    )
    monkeypatch.setattr(
        observability.psutil,
        "swap_memory",
        lambda: SimpleNamespace(used=8 * gib),
    )
    critical = observability.sample_mps_unified_memory_pressure()
    assert critical["pressure_level"] == "critical"
    ok_crit, reason_crit = worker.evaluate_mps_unified_memory_guard(critical)
    assert ok_crit is False
    assert reason_crit == "mps_unified_memory_pressure_critical"

    warn_ok, _ = worker.evaluate_mps_unified_memory_guard(
        {"total_mb": 24576, "available_mb": 4096, "pressure_level": "warn"},
        block_on_warn=False,
    )
    assert warn_ok is True
    warn_blocked, warn_reason = worker.evaluate_mps_unified_memory_guard(
        {"total_mb": 24576, "available_mb": 4096, "pressure_level": "warn"},
        block_on_warn=True,
    )
    assert warn_blocked is False
    assert warn_reason == "mps_unified_memory_pressure_warn"
