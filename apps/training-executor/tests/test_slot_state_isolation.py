from __future__ import annotations

import os
from pathlib import Path
from unittest.mock import patch

import httpx
import pytest

from training_executor import preview_worker, worker


def _write_token_file(tmp_path: Path, name: str, token: str) -> Path:
    path = tmp_path / f"{name}.token"
    path.write_text(token + "\n", encoding="utf-8")
    path.chmod(0o600)
    return path


def _patch_slot_env(
    monkeypatch: pytest.MonkeyPatch,
    *,
    node_id: str,
    role: str,
    device_kind: str,
    token_file: Path,
    gpu_uuid: str | None = None,
    cpu_slot: int = 0,
) -> None:
    monkeypatch.setenv("TRAINING_NODE_ID", node_id)
    monkeypatch.setenv("TRAINING_EXECUTOR_ROLE", role)
    monkeypatch.setenv("TRAINING_DEVICE_KIND", device_kind)
    monkeypatch.setenv("TRAINING_EXECUTOR_TOKEN_FILE", str(token_file))
    monkeypatch.delenv("TRAINING_EXECUTOR_TOKEN", raising=False)
    monkeypatch.setenv(
        "TRAINING_API_URL", "http://127.0.0.1:8000/api/v1/internal/training"
    )
    monkeypatch.setenv("TRAINING_ENABLE_EMBEDDED_PREVIEW", "0")
    monkeypatch.delenv("TRAINING_STATE_DIR", raising=False)
    if gpu_uuid is not None:
        monkeypatch.setenv("TRAINING_GPU_UUID", gpu_uuid)
        monkeypatch.setattr(
            worker,
            "_probe_nvidia_gpu",
            lambda configured: ("NVIDIA RTX", "570.00"),
        )
    else:
        monkeypatch.delenv("TRAINING_GPU_UUID", raising=False)
        monkeypatch.setenv("TRAINING_CPU_SLOT", str(cpu_slot))


def test_raw_executor_token_cannot_replace_slot_file(monkeypatch, tmp_path):
    monkeypatch.setenv("TRAINING_STATE_ROOT", str(tmp_path))
    monkeypatch.setenv("TRAINING_EXECUTOR_TOKEN", "yoao_tn_" + "x" * 40)
    monkeypatch.delenv("TRAINING_EXECUTOR_TOKEN_FILE", raising=False)
    with pytest.raises(ValueError, match="slot credential file"):
        worker.Supervisor(container_runtime=None)
    monkeypatch.setenv("TRAINING_EXECUTOR_TOKEN_FILE", str(tmp_path / "missing"))
    with pytest.raises(FileNotFoundError):
        worker.Supervisor(container_runtime=None)
    assert not list(tmp_path.iterdir())


@pytest.mark.parametrize("role", ["training", "preview"])
def test_live_slot_switches_authenticated_claims_and_lease_renewals_to_new_channel(
    monkeypatch: pytest.MonkeyPatch, tmp_path: Path, role: str
) -> None:
    slot_id = "preview-cpu" if role == "preview" else "cpu-0"
    slot_dir = tmp_path / ".local/share/yoao/training/slots/node"
    slot_dir.mkdir(parents=True)
    token = "yoao_tn_" + "x" * 40
    token_file = _write_token_file(slot_dir, f"node-{slot_id}", token)
    env_file = token_file.with_suffix(".env")
    _patch_slot_env(
        monkeypatch, node_id="node", role=role, device_kind="cpu", token_file=token_file
    )
    monkeypatch.setenv("TRAINING_STATE_ROOT", str(tmp_path / "state"))
    monkeypatch.setenv(
        "TRAINING_DIRECT_API_URL", "https://platform.example/api/v1/internal/training"
    )

    def set_url(address):
        content = f"TRAINING_API_URL={address}/api/v1/internal/training\n"
        if os.name == "nt":
            from yoao.contracts.inference import os_primitives

            os_primitives.atomic_write_text(env_file, content, private=True)
        else:
            pending = env_file.with_suffix(".new")
            pending.write_text(content)
            pending.chmod(0o600)
            pending.replace(env_file)

    calls = []

    def receive(transport, request):
        calls.append((str(request.url), request.headers["X-Training-Executor-Token"]))
        return httpx.Response(200, json={"assignment": None, "stop": False})

    monkeypatch.setattr(httpx.HTTPTransport, "handle_request", receive)
    set_url("http://127.0.0.1:19501")
    base = worker.Supervisor(container_runtime=None)
    sup = preview_worker.PreviewSupervisor(base) if role == "preview" else base
    try:
        journal = {
            "claim": {"executor_id": sup.executor_id, "boot_id": sup.boot},
            "assignment": {
                "attempt_id": "a",
                "preview_id": "p",
                "lease_token": "lease",
            },
        }
        assert sup.claim(journal) is None
        ticks = 0

        def rotate(_timeout):
            nonlocal ticks
            ticks += 1
            if ticks == 1:
                set_url("http://127.0.0.1:19502")
            else:
                sup.heartbeat_done.set()

        monkeypatch.setattr(sup.heartbeat_done, "wait", rotate)
        if role == "preview":
            sup.heartbeat(journal)
        else:
            sup.heartbeat(journal, tmp_path)
        assert not sup.stop_training.is_set()
        set_url("https://other.example")
        with pytest.raises(ValueError):
            sup.claim(journal)
        claim = "previews/claim" if role == "preview" else "claim"
        heartbeat = (
            "previews/p/heartbeat" if role == "preview" else "attempts/a/heartbeat"
        )
        assert calls == [
            (f"http://127.0.0.1:19501/api/v1/internal/training/{claim}", token),
            (f"http://127.0.0.1:19501/api/v1/internal/training/{heartbeat}", token),
            (f"http://127.0.0.1:19502/api/v1/internal/training/{heartbeat}", token),
        ]
    finally:
        if role == "preview":
            sup.client.close()
        base.close()


def test_multi_slot_supervisors_isolate_default_state_dirs_and_reject_sharing(
    monkeypatch: pytest.MonkeyPatch, tmp_path: Path
) -> None:
    token_file = _write_token_file(tmp_path, "cpu", "yoao_tn_slot_token_" + "x" * 32)
    monkeypatch.setenv("TRAINING_STATE_ROOT", str(tmp_path / "state-root"))

    _patch_slot_env(
        monkeypatch,
        node_id="host-a",
        role="training",
        device_kind="cpu",
        token_file=token_file,
        cpu_slot=0,
    )
    sup0 = worker.Supervisor(container_runtime=None)
    try:
        assert sup0.resource == "host-a/cpu-0"
        _patch_slot_env(
            monkeypatch,
            node_id="host-a",
            role="training",
            device_kind="cpu",
            token_file=token_file,
            cpu_slot=1,
        )
        sup1 = worker.Supervisor(container_runtime=None)
        try:
            assert sup1.resource == "host-a/cpu-1"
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
    _patch_slot_env(
        monkeypatch,
        node_id="host-a",
        role="training",
        device_kind="cpu",
        token_file=token_file,
        cpu_slot=0,
    )
    monkeypatch.setenv("TRAINING_STATE_DIR", str(shared_dir))
    live = worker.Supervisor(container_runtime=None)
    try:
        with pytest.raises(RuntimeError, match="already locked"):
            worker.Supervisor(container_runtime=None)
    finally:
        live.close()

    _patch_slot_env(
        monkeypatch,
        node_id="host-a",
        role="training",
        device_kind="cpu",
        token_file=token_file,
        cpu_slot=1,
    )
    monkeypatch.setenv("TRAINING_STATE_DIR", str(shared_dir))
    with pytest.raises(RuntimeError, match="belongs to resource"):
        worker.Supervisor(container_runtime=None)


def test_gpu_uuid_and_dedicated_preview_supervisors_use_canonical_resources(
    monkeypatch: pytest.MonkeyPatch, tmp_path: Path
) -> None:
    gpu_uuid = "GPU-11111111-2222-3333-4444-555555555555"
    gpu_tok = _write_token_file(tmp_path, "gpu", "yoao_tn_gpu_token_" + "g" * 32)
    prev_tok = _write_token_file(tmp_path, "prev", "yoao_tn_prev_token_" + "p" * 32)
    monkeypatch.setenv("TRAINING_STATE_ROOT", str(tmp_path / "state-root"))

    _patch_slot_env(
        monkeypatch,
        node_id="node-1",
        role="training",
        device_kind="gpu",
        token_file=gpu_tok,
        gpu_uuid=gpu_uuid,
    )
    gpu_sup = worker.Supervisor(container_runtime=None)
    try:
        assert gpu_sup.resource == f"node-1/{gpu_uuid}"
        assert gpu_sup.role == "training"

        _patch_slot_env(
            monkeypatch,
            node_id="node-1",
            role="preview",
            device_kind="cpu",
            token_file=prev_tok,
        )
        prev_sup = worker.Supervisor(container_runtime=None)
        try:
            assert prev_sup.resource == "node-1/augmentation-preview/cpu-0"
            assert prev_sup.role == "preview"
            assert prev_sup.state != gpu_sup.state

            ran_preview: list[str] = []
            with (
                patch.object(
                    preview_worker.PreviewSupervisor,
                    "run",
                    autospec=True,
                    side_effect=lambda self_p: ran_preview.append(self_p.resource),
                ),
                patch.object(
                    worker.Supervisor,
                    "run_training",
                    side_effect=AssertionError("preview role must not run_training"),
                ),
            ):
                prev_sup.run()
            assert ran_preview == ["node-1/augmentation-preview/cpu-0"]
        finally:
            prev_sup.close()
    finally:
        gpu_sup.close()

    _patch_slot_env(
        monkeypatch,
        node_id="node-1",
        role="preview",
        device_kind="gpu",
        token_file=prev_tok,
        gpu_uuid=gpu_uuid,
    )
    with pytest.raises(ValueError, match="TRAINING_DEVICE_KIND=cpu"):
        worker.Supervisor(container_runtime=None)
