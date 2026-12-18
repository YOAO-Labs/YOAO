from __future__ import annotations

import base64
import hashlib
import io
import json
from pathlib import Path
import sys
import time
from unittest.mock import AsyncMock, MagicMock, patch
import uuid

from fastapi.testclient import TestClient
import paramiko
import pytest

from app.api.v1 import admin_plugin_deployments as deployments_api
from app.db.enums import UserRole
from app.deps import get_current_user, get_db
from app.main import app
from app.services.identity_contracts import IdentityActorFacts
from app.services.plugin_deploy_operations import (
    DeployerValidationError,
    PluginDeployJobStore,
)
from app.services.ssh_ephemeral_credentials import (
    EphemeralSshCredential,
    EphemeralSshVault,
    ssh_ephemeral_vault,
)

import importlib.util

OPS_DIR = Path(__file__).resolve().parents[3] / "scripts/ops"
_SPEC = importlib.util.spec_from_file_location(
    "plugin_ssh_deployer", OPS_DIR / "plugin_ssh_deployer.py"
)
assert _SPEC is not None and _SPEC.loader is not None
plugin_ssh_deployer = importlib.util.module_from_spec(_SPEC)
sys.modules["plugin_ssh_deployer"] = plugin_ssh_deployer
_SPEC.loader.exec_module(plugin_ssh_deployer)


class _FakeChannel:
    def __init__(self, exit_code: int = 0) -> None:
        self._exit_code = exit_code
        self.write_shutdown = False

    def recv_exit_status(self) -> int:
        return self._exit_code

    def shutdown_write(self) -> None:
        self.write_shutdown = True


class _FakeStream:
    def __init__(self, data: bytes = b"", exit_code: int = 0) -> None:
        self._buf = io.BytesIO(data)
        self.channel = _FakeChannel(exit_code)
        self.written = bytearray()
        self.closed = False

    def read(self) -> bytes:
        return self._buf.read()

    def write(self, chunk: bytes) -> None:
        self.written.extend(chunk)

    def flush(self) -> None:
        return None

    def close(self) -> None:
        self.closed = True


class _FakeSshClient:
    def __init__(self, handler) -> None:
        self._handler = handler
        self.commands: list[str] = []
        self.closed = False

    def exec_command(self, cmd: str, timeout: float = 60.0):
        self.commands.append(cmd)
        rc, out, err = self._handler(cmd)
        stdin = _FakeStream(exit_code=rc)
        stdout = _FakeStream(out.encode("utf-8"), exit_code=rc)
        stderr = _FakeStream(err.encode("utf-8"), exit_code=rc)
        return stdin, stdout, stderr

    def close(self) -> None:
        self.closed = True


def _make_ed25519_key() -> tuple[paramiko.PKey, str]:
    key = paramiko.RSAKey.generate(2048)
    digest = hashlib.sha256(key.asbytes()).digest()
    fp = f"SHA256:{base64.b64encode(digest).decode('ascii').rstrip('=')}"
    return key, fp


def test_ephemeral_vault_single_consume_ttl_and_redaction() -> None:
    vault = EphemeralSshVault(default_ttl_seconds=60.0)
    cred = EphemeralSshCredential(
        auth_method="password", password="super-secret-password"
    )
    assert "super-secret-password" not in repr(cred)

    cid = vault.put(cred, deployment="local")
    assert vault.consume(cid, deployment="other-node") is None
    consumed = vault.consume(cid, deployment="local")
    assert consumed is not None
    assert consumed.password == "super-secret-password"
    assert vault.consume(cid, deployment="local") is None

    short_cid = vault.put(cred, deployment="local", ttl_seconds=1.0)
    with patch(
        "app.services.ssh_ephemeral_credentials.time.monotonic",
        return_value=time.monotonic() + 5.0,
    ):
        assert vault.consume(short_cid, deployment="local") is None


def test_strict_host_key_policy_rejects_changed_fingerprint() -> None:
    key1, fp1 = _make_ed25519_key()
    key2, _fp2 = _make_ed25519_key()
    policy = plugin_ssh_deployer.StrictPinnedHostKeyPolicy(fp1)
    dummy_client = MagicMock()
    policy.missing_host_key(dummy_client, "192.168.1.50", key1)
    with pytest.raises(plugin_ssh_deployer.SshHostKeyMismatchError):
        policy.missing_host_key(dummy_client, "192.168.1.50", key2)


def test_ensure_remote_image_reuses_pulls_and_pushes_with_byte_accounting() -> None:
    image_ref = f"ghcr.io/yoao-labs/rapidocr-cpu@sha256:{'a' * 64}"

    reuse_client = _FakeSshClient(
        lambda cmd: (
            (0, "sha256:existing123\n", "")
            if "docker image inspect" in cmd
            else (1, "", "unexpected")
        )
    )
    reuse_facts = plugin_ssh_deployer.RemoteHostFacts(
        arch="x86_64",
        docker_available=True,
        uv_available=False,
        free_disk_mb=50000,
        gpus=[],
        port_in_use=False,
        existing_container_id=None,
        existing_container_running=False,
        remote_has_image=True,
        remote_can_pull=True,
    )
    reuse_report = plugin_ssh_deployer.ensure_remote_image(
        reuse_client, image_ref=image_ref, facts=reuse_facts
    )
    assert reuse_report.strategy == "reused_existing"
    assert reuse_report.ssh_bytes_transferred == 0
    assert not any(
        "docker pull" in c or "docker load" in c for c in reuse_client.commands
    )

    pull_client = _FakeSshClient(
        lambda cmd: (
            (0, "sha256:pulled456\n", "")
            if "docker image inspect" in cmd
            else (0, "pulled\n", "")
        )
    )
    pull_facts = plugin_ssh_deployer.RemoteHostFacts(
        arch="x86_64",
        docker_available=True,
        uv_available=False,
        free_disk_mb=50000,
        gpus=[],
        port_in_use=False,
        existing_container_id=None,
        existing_container_running=False,
        remote_has_image=False,
        remote_can_pull=True,
    )
    pull_report = plugin_ssh_deployer.ensure_remote_image(
        pull_client, image_ref=image_ref, facts=pull_facts
    )
    assert pull_report.strategy == "remote_pull"
    assert pull_report.ssh_bytes_transferred == 0
    assert any("docker pull" in c for c in pull_client.commands)
    assert not any("docker load" in c for c in pull_client.commands)

    push_client = _FakeSshClient(
        lambda cmd: (
            (0, "sha256:pushed789\n", "")
            if "docker image inspect" in cmd
            else (0, "Loaded\n", "")
        )
    )
    push_facts = plugin_ssh_deployer.RemoteHostFacts(
        arch="x86_64",
        docker_available=True,
        uv_available=False,
        free_disk_mb=50000,
        gpus=[],
        port_in_use=False,
        existing_container_id=None,
        existing_container_running=False,
        remote_has_image=False,
        remote_can_pull=False,
    )
    push_report = plugin_ssh_deployer.ensure_remote_image(
        push_client,
        image_ref=image_ref,
        facts=push_facts,
        local_image_streamer=lambda _ref: [b"chunk1-", b"chunk2-data"],
    )
    assert push_report.strategy == "ssh_push"
    assert push_report.ssh_bytes_transferred == len(b"chunk1-chunk2-data")
    assert push_report.verified_image_id == "sha256:pushed789"

    def _broken_stream(_ref: str):
        yield b"partial"
        raise OSError("broken pipe")

    with pytest.raises(plugin_ssh_deployer.SshTransferInterruptedError):
        plugin_ssh_deployer.ensure_remote_image(
            push_client,
            image_ref=image_ref,
            facts=push_facts,
            local_image_streamer=_broken_stream,
        )


def test_deploy_remote_container_adopts_existing_on_retry_without_duplicate() -> None:
    image_ref = f"ghcr.io/yoao-labs/rapidocr-cpu@sha256:{'a' * 64}"
    client = _FakeSshClient(lambda _cmd: (0, "", ""))
    running_facts = plugin_ssh_deployer.RemoteHostFacts(
        arch="x86_64",
        docker_available=True,
        uv_available=False,
        free_disk_mb=50000,
        gpus=[],
        port_in_use=True,
        existing_container_id="cid-already-running",
        existing_container_running=True,
        remote_has_image=True,
        remote_can_pull=False,
    )
    res = plugin_ssh_deployer.deploy_remote_container(
        client,
        installation_id="ssh-abc123",
        image_ref=image_ref,
        host_port=8005,
        facts=running_facts,
    )
    assert res["adopted_existing"] is True
    assert res["container_id"] == "cid-already-running"
    assert client.commands == []

    stopped_client = _FakeSshClient(
        lambda cmd: (
            (0, "yoao-plugin-ssh-abc123\n", "")
            if "docker start" in cmd
            else (1, "", "err")
        )
    )
    stopped_facts = plugin_ssh_deployer.RemoteHostFacts(
        arch="x86_64",
        docker_available=True,
        uv_available=False,
        free_disk_mb=50000,
        gpus=[],
        port_in_use=False,
        existing_container_id="cid-stopped",
        existing_container_running=False,
        remote_has_image=True,
        remote_can_pull=False,
    )
    res2 = plugin_ssh_deployer.deploy_remote_container(
        stopped_client,
        installation_id="ssh-abc123",
        image_ref=image_ref,
        host_port=8005,
        facts=stopped_facts,
    )
    assert res2["adopted_existing"] is True
    assert any("docker start" in c for c in stopped_client.commands)
    assert not any("docker run" in c for c in stopped_client.commands)


def test_deploy_remote_uv_and_manage_remote_instance() -> None:
    def _uv_handler(cmd: str) -> tuple[int, str, str]:
        if "mkdir -p" in cmd:
            return 0, "/home/u/.local/state/yoao-remote-plugins/ssh-uv1\n", ""
        if "kill -0" in cmd:
            return 1, "", ""
        if "uv.lock" in cmd and "test -f" in cmd and "uv venv" not in cmd:
            return 0, "", ""
        if "uv venv" in cmd:
            return 0, "", ""
        if "nohup" in cmd:
            return 0, "43210\n", ""
        if "tail -n" in cmd:
            return 0, "ready on 8005\n", ""
        return 0, "", ""

    client = _FakeSshClient(_uv_handler)
    facts = plugin_ssh_deployer.RemoteHostFacts(
        arch="x86_64",
        docker_available=False,
        uv_available=True,
        free_disk_mb=20000,
        gpus=[],
        port_in_use=False,
        existing_container_id=None,
        existing_container_running=False,
        remote_has_image=False,
        remote_can_pull=False,
    )
    res = plugin_ssh_deployer.deploy_remote_uv(
        client,
        installation_id="ssh-uv1",
        package_path="/opt/yoao-plugins/rapidocr",
        host_port=8005,
        facts=facts,
    )
    assert res == {"pid": 43210, "adopted_existing": False}

    logs = plugin_ssh_deployer.manage_remote_instance(
        client,
        installation_id="ssh-uv1",
        runtime_mode="uv_venv",
        operation="logs",
    )
    assert logs["lines"] == ["ready on 8005"]
    uninstalled = plugin_ssh_deployer.manage_remote_instance(
        client,
        installation_id="ssh-uv1",
        runtime_mode="uv_venv",
        operation="uninstall",
    )
    assert uninstalled == {"operation": "uninstall", "ok": True}


def test_ssh_http_routes_keep_secrets_off_disk_and_block_metadata(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    queue_dir = tmp_path / "queue"
    store = PluginDeployJobStore(queue_dir)
    store.record_node_heartbeat(
        {
            "deployment": "local",
            "runner_id": "runner-local-1",
            "endpoint_host": "127.0.0.1",
            "allowed_image_hosts": ["ghcr.io"],
            "docker_network": "yoao-plugins",
            "allowed_ports": [18100],
            "available_gpus": [],
            "owned_installations": [],
        }
    )

    monkeypatch.setattr(deployments_api, "get_plugin_deploy_store", lambda: store)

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

    try:
        with (
            patch(
                "app.api.v1.admin_plugin_deployments.AuditService.log",
                new=AsyncMock(),
            ),
            patch(
                "app.services.ssh_ephemeral_credentials.probe_ssh_host_fingerprint",
                return_value={
                    "host": "192.168.1.90",
                    "port": 22,
                    "key_type": "ssh-ed25519",
                    "fingerprint": "SHA256:" + "A" * 43,
                },
            ),
        ):
            client = TestClient(app)

            meta_resp = client.post(
                "/api/v1/admin/plugin-deployments/ssh/fingerprint",
                json={"host": "169.254.169.254", "port": 22},
            )
            assert meta_resp.status_code == 422

            fp_resp = client.post(
                "/api/v1/admin/plugin-deployments/ssh/fingerprint",
                json={"host": "192.168.1.90", "port": 22},
            )
            assert fp_resp.status_code == 200
            fp_value = fp_resp.json()["fingerprint"]
            assert fp_value.startswith("SHA256:")

            secret_pw = "Temp-Ssh-Pass-987654!"
            submit_resp = client.post(
                "/api/v1/admin/plugin-deployments/jobs",
                json={
                    "action": "deploy_inference_ssh",
                    "expected_deployment": "local",
                    "expected_runner_id": "runner-local-1",
                    "deploy_ssh": {
                        "name": "remote-ocr",
                        "ssh_host": "192.168.1.90",
                        "ssh_port": 22,
                        "ssh_username": "ubuntu",
                        "expected_host_key_fingerprint": fp_value,
                        "auth_method": "password",
                        "ssh_password": secret_pw,
                        "runtime_mode": "container",
                        "image": f"ghcr.io/yoao-labs/rapidocr-cpu@sha256:{'b' * 64}",
                        "host_port": 8005,
                        "source_tier": "official",
                    },
                },
            )
            assert submit_resp.status_code == 202
            job_data = submit_resp.json()
            assert secret_pw not in json.dumps(job_data)

            job_file = queue_dir / f"{job_data['id']}.json"
            raw_disk = job_file.read_text(encoding="utf-8")
            assert secret_pw not in raw_disk
            assert "ssh_password" not in raw_disk
            persisted = json.loads(raw_disk)
            cred_id = persisted["payload"]["ephemeral_credential_id"]

            consume_wrong = client.post(
                f"/api/v1/admin/plugin-deployments/runners/ephemeral-credentials/{cred_id}/consume",
                json={"deployment": "wrong-node"},
            )
            assert consume_wrong.status_code == 404

            consume_ok = client.post(
                f"/api/v1/admin/plugin-deployments/runners/ephemeral-credentials/{cred_id}/consume",
                json={"deployment": "local"},
            )
            assert consume_ok.status_code == 200
            assert consume_ok.json()["password"] == secret_pw

            consume_twice = client.post(
                f"/api/v1/admin/plugin-deployments/runners/ephemeral-credentials/{cred_id}/consume",
                json={"deployment": "local"},
            )
            assert consume_twice.status_code == 404
    finally:
        app.dependency_overrides.pop(get_current_user, None)
        app.dependency_overrides.pop(get_db, None)
        ssh_ephemeral_vault._entries.clear()


def test_store_rejects_raw_ssh_secret_in_queue_payload(tmp_path: Path) -> None:
    store = PluginDeployJobStore(tmp_path)
    store.record_node_heartbeat(
        {
            "deployment": "local",
            "runner_id": "runner-1",
            "allowed_image_hosts": ["ghcr.io"],
            "docker_network": "yoao-plugins",
            "allowed_ports": [18100],
            "available_gpus": [],
            "owned_installations": [],
        }
    )
    with pytest.raises(DeployerValidationError, match="禁止写入持久化任务队列"):
        store.reserve(
            action="deploy_inference_ssh",
            payload={
                "name": "bad",
                "ssh_host": "192.168.1.90",
                "ssh_port": 22,
                "ssh_username": "ubuntu",
                "expected_host_key_fingerprint": "SHA256:" + "A" * 43,
                "auth_method": "password",
                "ssh_password": "leaked-password",
                "ephemeral_credential_id": str(uuid.uuid4()),
                "runtime_mode": "container",
                "image": f"ghcr.io/yoao-labs/rapidocr-cpu@sha256:{'a' * 64}",
                "host_port": 8005,
            },
            requested_by_id=str(uuid.uuid4()),
            requested_by_role="super_admin",
            expected_deployment="local",
            expected_runner_id="runner-1",
        )
