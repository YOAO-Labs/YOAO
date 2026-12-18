from __future__ import annotations

from pathlib import Path

import pytest

from training_executor import worker


def _patch_cpu_slot(monkeypatch, *, node_id: str, cpu_slot: int, token: str) -> None:
    monkeypatch.setenv("TRAINING_NODE_ID", node_id)
    monkeypatch.setenv("TRAINING_EXECUTOR_TOKEN", token)
    monkeypatch.setenv(
        "TRAINING_API_URL", "http://127.0.0.1:8000/api/v1/training/executor"
    )
    monkeypatch.delenv("TRAINING_STATE_DIR", raising=False)
    monkeypatch.setattr(
        worker,
        "runtime_identity",
        lambda **_kwargs: {"device_kind": "cpu", "gpu_uuid": None},
    )
    monkeypatch.setattr(worker, "_cpu_slot", lambda: cpu_slot)


def test_multi_slot_supervisors_isolate_default_state_dirs_and_reject_sharing(
    monkeypatch, tmp_path: Path
) -> None:
    token = "executor-slot-token-" + "x" * 32
    monkeypatch.setenv("TRAINING_STATE_ROOT", str(tmp_path / "state-root"))

    _patch_cpu_slot(monkeypatch, node_id="host-a", cpu_slot=0, token=token)
    sup0 = worker.Supervisor(container_runtime=None)
    try:
        _patch_cpu_slot(monkeypatch, node_id="host-a", cpu_slot=1, token=token)
        sup1 = worker.Supervisor(container_runtime=None)
        try:
            assert sup0.state != sup1.state
            assert sup0.state.parent == tmp_path / "state-root"
            assert sup1.state.parent == tmp_path / "state-root"
            assert sup0.journal_path != sup1.journal_path
            assert sup0.executor_id != sup1.executor_id
        finally:
            sup1.close()
    finally:
        sup0.close()

    shared_dir = tmp_path / "shared-state"
    _patch_cpu_slot(monkeypatch, node_id="host-a", cpu_slot=0, token=token)
    monkeypatch.setenv("TRAINING_STATE_DIR", str(shared_dir))
    live = worker.Supervisor(container_runtime=None)
    try:
        with pytest.raises(RuntimeError, match="already locked"):
            worker.Supervisor(container_runtime=None)
    finally:
        live.close()

    _patch_cpu_slot(monkeypatch, node_id="host-a", cpu_slot=1, token=token)
    monkeypatch.setenv("TRAINING_STATE_DIR", str(shared_dir))
    with pytest.raises(RuntimeError, match="belongs to resource"):
        worker.Supervisor(container_runtime=None)
