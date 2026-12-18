from __future__ import annotations

import importlib.util
import io
from pathlib import Path
import sys
from unittest.mock import AsyncMock, MagicMock, patch
import uuid

from fastapi.testclient import TestClient
import pytest

from app.config import settings
from app.db.enums import UserRole
from app.deps import get_current_user, get_db, get_training_authority
from app.main import app
from app.services.identity_contracts import IdentityActorFacts
from app.services.training_node_registry import TrainingNodeRegistry

OPS_DIR = Path(__file__).resolve().parents[3] / "scripts/ops"
_SPEC = importlib.util.spec_from_file_location(
    "plugin_ssh_deployer_tn", OPS_DIR / "plugin_ssh_deployer.py"
)
assert _SPEC is not None and _SPEC.loader is not None
plugin_ssh_deployer = importlib.util.module_from_spec(_SPEC)
sys.modules["plugin_ssh_deployer_tn"] = plugin_ssh_deployer
_SPEC.loader.exec_module(plugin_ssh_deployer)


def _extract_tokens_from_setup_command(cmd: str) -> dict[str, str]:
    tokens: dict[str, str] = {}
    current_slot: str | None = None
    for line in cmd.splitlines():
        if line.startswith("TRAINING_EXECUTOR_SLOT_ID="):
            current_slot = line.split("=", 1)[1].strip()
        elif line.startswith("TRAINING_EXECUTOR_TOKEN=") and current_slot:
            tokens[current_slot] = line.split("=", 1)[1].strip()
    return tokens


def test_training_node_idempotent_provisioning_unique_preview_and_revocation(
    tmp_path: Path,
) -> None:
    reg = TrainingNodeRegistry(tmp_path)
    gpu_uuid = "GPU-11111111-2222-3333-4444-555555555555"

    first = reg.provision_node(
        node_id="gpu-node-1",
        host="192.168.1.50",
        install_mode="manual",
        api_base_url="http://192.168.1.10:8000",
        gpus=[{"physical_gpu_uuid": gpu_uuid}],
    )
    assert first["reused_existing"] is False
    assert first["newly_issued_slots"] == 2
    assert first["contains_lease_signing_key"] is False
    assert "LEASE_SIGNING_KEY" not in first["manual_setup_command"]
    assert "docker" not in first["manual_setup_command"].lower()

    slots = first["node"]["slots"]
    assert len([s for s in slots if s["purpose"] == "preview"]) == 1
    assert len({s["state_dir"] for s in slots}) == len(slots)

    second = reg.provision_node(
        node_id="gpu-node-1",
        host="192.168.1.50",
        install_mode="manual",
        api_base_url="http://192.168.1.10:8000",
        gpus=[{"physical_gpu_uuid": gpu_uuid}],
    )
    assert second["reused_existing"] is True
    assert second["newly_issued_slots"] == 0
    assert len(second["node"]["slots"]) == 2
    assert len([s for s in second["node"]["slots"] if s["purpose"] == "preview"]) == 1

    tokens = _extract_tokens_from_setup_command(first["manual_setup_command"])
    train_tok = tokens["gpu-0"]
    preview_tok = tokens["preview-cpu"]

    train_id = reg.verify_scoped_token(train_tok, expected_purpose="training")
    assert train_id is not None
    assert train_id.allows_resource("gpu-node-1:gpu:0") is True
    assert train_id.allows_resource("gpu-node-1:gpu:1") is False
    assert reg.verify_scoped_token(train_tok, expected_purpose="preview") is None

    prev_id = reg.verify_scoped_token(preview_tok, expected_purpose="preview")
    assert prev_id is not None
    assert prev_id.allows_resource("gpu-node-1:preview:cpu") is True
    assert prev_id.allows_resource("gpu-node-1:gpu:0") is False
    assert reg.verify_scoped_token(preview_tok, expected_purpose="training") is None

    reg.revoke_node("gpu-node-1", slot_id="gpu-0")
    assert reg.verify_scoped_token(train_tok, expected_purpose="training") is None
    assert reg.verify_scoped_token(preview_tok, expected_purpose="preview") is not None

    reg.revoke_node("gpu-node-1")
    assert reg.verify_scoped_token(preview_tok, expected_purpose="preview") is None


def test_http_scoped_training_and_preview_claims_block_cross_slot_and_revoked(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    monkeypatch.setattr(settings, "training_enabled", True)
    monkeypatch.setattr(
        "app.services.training_node_registry.training_nodes_registry_path",
        lambda base_dir=None: (
            (base_dir or tmp_path) / "training-nodes" / "registry.json"
        ),
    )

    admin = IdentityActorFacts(
        id=uuid.uuid4(),
        name="Admin",
        email="admin@example.com",
        role=UserRole.SUPER_ADMIN,
        is_active=True,
    )
    fake_db = MagicMock()
    fake_db.commit = AsyncMock()
    fake_db.rollback = AsyncMock()
    app.dependency_overrides[get_current_user] = lambda: admin
    app.dependency_overrides[get_db] = lambda: fake_db
    app.dependency_overrides[get_training_authority] = lambda: MagicMock()

    try:
        with (
            patch(
                "app.api.v1.training_runs.service.claim",
                new=AsyncMock(return_value=None),
            ),
            patch(
                "app.api.v1.training_previews.service.claim",
                new=AsyncMock(return_value=None),
            ),
        ):
            client = TestClient(app)
            prov = client.post(
                "/api/v1/admin/training/nodes/provision",
                json={
                    "node_id": "train-a",
                    "host": "192.168.1.60",
                    "install_mode": "local",
                    "api_base_url": "http://192.168.1.10:8000",
                    "gpus": [
                        {
                            "physical_gpu_uuid": "GPU-aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee"
                        }
                    ],
                },
            )
            assert prov.status_code == 200
            tokens = _extract_tokens_from_setup_command(
                prov.json()["manual_setup_command"]
            )
            train_tok = tokens["gpu-0"]
            preview_tok = tokens["preview-cpu"]

            claim_body = {
                "executor_id": "train-a-gpu-0",
                "boot_id": str(uuid.uuid4()),
                "claim_id": str(uuid.uuid4()),
                "resource_id": "train-a:gpu:0",
                "runtime": {},
            }
            ok_train = client.post(
                "/api/v1/internal/training/claim",
                headers={"X-Training-Executor-Token": train_tok},
                json=claim_body,
            )
            assert ok_train.status_code == 200

            cross_slot = client.post(
                "/api/v1/internal/training/claim",
                headers={"X-Training-Executor-Token": train_tok},
                json={**claim_body, "resource_id": "train-a:gpu:1"},
            )
            assert cross_slot.status_code == 403

            wrong_purpose = client.post(
                "/api/v1/internal/training/claim",
                headers={"X-Training-Executor-Token": preview_tok},
                json=claim_body,
            )
            assert wrong_purpose.status_code == 403

            preview_claim_body = {
                "purpose": "augmentation-preview",
                "executor_id": "train-a-preview",
                "boot_id": str(uuid.uuid4()),
                "claim_id": str(uuid.uuid4()),
                "resource_id": "train-a:preview:cpu",
                "runtime": {},
            }
            ok_prev = client.post(
                "/api/v1/internal/training/previews/claim",
                headers={"X-Training-Executor-Token": preview_tok},
                json=preview_claim_body,
            )
            assert ok_prev.status_code == 200

            cross_prev = client.post(
                "/api/v1/internal/training/previews/claim",
                headers={"X-Training-Executor-Token": preview_tok},
                json={**preview_claim_body, "resource_id": "other-node:preview:cpu"},
            )
            assert cross_prev.status_code == 403

            rev = client.post("/api/v1/admin/training/nodes/train-a/revoke", json={})
            assert rev.status_code == 200
            after_rev = client.post(
                "/api/v1/internal/training/claim",
                headers={"X-Training-Executor-Token": train_tok},
                json=claim_body,
            )
            assert after_rev.status_code == 403
    finally:
        app.dependency_overrides.pop(get_current_user, None)
        app.dependency_overrides.pop(get_db, None)
        app.dependency_overrides.pop(get_training_authority, None)


def test_ssh_training_node_provision_is_idempotent_and_uses_sftp_0600() -> None:
    written_files: dict[str, bytes] = {}
    chmods: dict[str, int] = {}
    active_units: set[str] = {"yoao-training-executor@n1-preview-cpu.service"}

    class _FakeSftpHandle:
        def __init__(self, path: str) -> None:
            self._path = path
            self._buf = bytearray()

        def write(self, data: bytes) -> None:
            self._buf.extend(data)

        def __enter__(self):
            return self

        def __exit__(self, *args):
            written_files[self._path] = bytes(self._buf)

    class _FakeSftp:
        def open(self, path: str, mode: str):
            return _FakeSftpHandle(path)

        def chmod(self, path: str, mode: int) -> None:
            chmods[path] = mode

        def close(self) -> None:
            return None

    class _FakeChan:
        def __init__(self, rc: int) -> None:
            self._rc = rc

        def recv_exit_status(self) -> int:
            return self._rc

    class _FakeOut:
        def __init__(self, text: str, rc: int) -> None:
            self._buf = io.BytesIO(text.encode("utf-8"))
            self.channel = _FakeChan(rc)

        def read(self) -> bytes:
            return self._buf.read()

    class _FakeClient:
        def open_sftp(self):
            return _FakeSftp()

        def exec_command(self, cmd: str, timeout: float = 60.0):
            if "realpath" in cmd:
                return (
                    _FakeOut("", 0),
                    _FakeOut("/home/u/.config/yoao-training-slots/n1\n", 0),
                    _FakeOut("", 0),
                )
            if "is-active" in cmd:
                is_active = any(u in cmd for u in active_units)
                return (
                    _FakeOut("", 0),
                    _FakeOut("", 0 if is_active else 3),
                    _FakeOut("", 0),
                )
            return _FakeOut("", 0), _FakeOut("", 0), _FakeOut("", 0)

    res = plugin_ssh_deployer.provision_remote_training_node(
        _FakeClient(),
        node_id="n1",
        api_base_url="http://192.168.1.10:8000",
        issued_slots=[
            {
                "slot_id": "gpu-0",
                "purpose": "training",
                "resource_id": "n1:gpu:0",
                "state_dir": "/var/lib/yoao-training-executor/n1/gpu-0",
                "physical_gpu_uuid": "GPU-11111111-2222-3333-4444-555555555555",
                "token": "yoao_tn_secret_gpu0",
            },
            {
                "slot_id": "preview-cpu",
                "purpose": "preview",
                "resource_id": "n1:preview:cpu",
                "state_dir": "/var/lib/yoao-training-executor/n1/preview-cpu",
                "physical_gpu_uuid": None,
                "token": "yoao_tn_secret_prev",
            },
        ],
    )
    assert res["uses_docker_bridge"] is False
    assert res["configured_units"] == ["yoao-training-executor@n1-gpu-0.service"]
    assert res["skipped_existing"] == ["yoao-training-executor@n1-preview-cpu.service"]
    env_file = "/home/u/.config/yoao-training-slots/n1/gpu-0.env"
    assert env_file in written_files
    assert chmods[env_file] == 0o600
    assert b"TRAINING_ENABLE_EMBEDDED_PREVIEW=0" in written_files[env_file]
    assert b"LEASE_SIGNING" not in written_files[env_file]
