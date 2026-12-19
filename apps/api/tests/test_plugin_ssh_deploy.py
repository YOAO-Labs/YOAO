from __future__ import annotations

import base64
import hashlib
import io
import json
from pathlib import Path
import sys
import time
from types import SimpleNamespace
from unittest.mock import AsyncMock, MagicMock, patch
import uuid

from fastapi import FastAPI
from fastapi.testclient import TestClient
import paramiko
import pytest

from yoao_inference_contract.plugin import (
    PluginInstallation,
    PluginInstallationResponse,
    PluginManifest,
    PluginQuiesceResponse,
)

from app.api.v1 import admin_plugin_deployments as deployments_api
from app.db.enums import UserRole
from app.deps import get_current_user, get_db, require_plugin_deployer_auth
from app.services.identity_contracts import IdentityActorFacts
from app.services.plugin_deploy_operations import (
    DeployerConflict,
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
_SSH_SPEC = importlib.util.spec_from_file_location(
    "plugin_ssh_deployer", OPS_DIR / "plugin_ssh_deployer.py"
)
assert _SSH_SPEC is not None and _SSH_SPEC.loader is not None
plugin_ssh_deployer = importlib.util.module_from_spec(_SSH_SPEC)
sys.modules["plugin_ssh_deployer"] = plugin_ssh_deployer
_SSH_SPEC.loader.exec_module(plugin_ssh_deployer)

_RUNNER_SPEC = importlib.util.spec_from_file_location(
    "plugin_deployer_runner_ssh_test", OPS_DIR / "plugin-deployer-runner.py"
)
assert _RUNNER_SPEC is not None and _RUNNER_SPEC.loader is not None
runner_mod = importlib.util.module_from_spec(_RUNNER_SPEC)
sys.modules["plugin_deployer_runner_ssh_test"] = runner_mod
_RUNNER_SPEC.loader.exec_module(runner_mod)


class _FakeChannel:
    def __init__(self, exit_code: int = 0) -> None:
        self._exit_code = exit_code
        self.write_shutdown = False

    def recv_exit_status(self) -> int:
        return self._exit_code

    def shutdown_write(self) -> None:
        self.write_shutdown = True


class _FakeStream:
    def __init__(
        self,
        data: bytes = b"",
        exit_code: int = 0,
        sink: bytearray | None = None,
    ) -> None:
        self._buf = io.BytesIO(data)
        self.channel = _FakeChannel(exit_code)
        self.written = sink if sink is not None else bytearray()
        self.closed = False

    def read(self) -> bytes:
        return self._buf.read()

    def write(self, chunk: bytes) -> None:
        self.written.extend(chunk)

    def flush(self) -> None:
        return None

    def close(self) -> None:
        self.closed = True


class _FakeSftpFile:
    def __init__(self, store: dict[str, bytes], path: str) -> None:
        self._store = store
        self._path = path
        self._buf = bytearray()

    def write(self, data: bytes | str) -> None:
        raw = data.encode("utf-8") if isinstance(data, str) else data
        self._buf.extend(raw)

    def __enter__(self) -> _FakeSftpFile:
        return self

    def __exit__(self, exc_type, exc, tb) -> None:
        if exc_type is None:
            self._store[self._path] = bytes(self._buf)


class _FakeSftp:
    def __init__(self, files: dict[str, bytes], modes: dict[str, int]) -> None:
        self._files = files
        self._modes = modes
        self.closed = False

    def open(self, path: str, mode: str = "wb") -> _FakeSftpFile:
        return _FakeSftpFile(self._files, path)

    def chmod(self, path: str, mode: int) -> None:
        self._modes[path] = mode

    def close(self) -> None:
        self.closed = True


class _FakeSshClient:
    def __init__(self, handler) -> None:
        self._handler = handler
        self.commands: list[str] = []
        self.stdin_payloads: list[bytes] = []
        self.sftp_files: dict[str, bytes] = {}
        self.sftp_modes: dict[str, int] = {}
        self.closed = False

    def open_sftp(self) -> _FakeSftp:
        return _FakeSftp(self.sftp_files, self.sftp_modes)

    def exec_command(self, cmd: str, timeout: float = 60.0):
        self.commands.append(cmd)
        sink = bytearray()
        self.stdin_payloads.append(sink)
        rc, out, err = self._handler(cmd, self)
        stdin = _FakeStream(exit_code=rc, sink=sink)
        stdout = _FakeStream(out.encode("utf-8"), exit_code=rc)
        stderr = _FakeStream(err.encode("utf-8"), exit_code=rc)
        return stdin, stdout, stderr

    def close(self) -> None:
        self.closed = True


def _sample_manifest_dict(
    *,
    execution_mode: str = "container",
    device: str = "cpu",
    artifact: str | None = None,
    embed_artifact: bool = True,
    lockfile_sha256: str | None = None,
    entrypoint: list[str] | None = None,
) -> dict[str, object]:
    doc: dict[str, object] = {
        "plugin_id": "yoao.ocr.rapidocr",
        "version": "1.2.0",
        "display_name": "RapidOCR Remote",
        "description": "Remote managed OCR",
        "publisher": "YOAO Official",
        "license": "Apache-2.0",
        "protocol_version": "yoao-inference/v2",
        "execution_mode": execution_mode,
        "entrypoint": entrypoint or ["python3", "-m", "rapidocr_plugin"],
        "capabilities": ["inference", "ocr"],
        "models": [
            {
                "id": "rapidocr-ppv4",
                "task": "ocr",
                "is_interactive": False,
                "supported_prompts": ["none"],
                "supported_inputs": ["full_image"],
                "supported_geometric_outputs": ["bbox"],
            }
        ],
        "pools": {"ocr": {"cap": 2}},
        "resource": {
            "device": device,
            "memory_mb": 1024,
            "gpu_memory_mb": 2048 if device == "cuda" else 0,
        },
        "asset_manifest_sha256": "1" * 64 if execution_mode == "container" else None,
        "allowed_asset_sources": [],
        "managed_model_compatibility": [],
    }
    if execution_mode == "container":
        if embed_artifact:
            doc["artifact"] = artifact
    else:
        doc["artifact"] = None
        doc["lockfile_sha256"] = lockfile_sha256
    return doc


class _FakePluginsApi:
    def __init__(self) -> None:
        self.calls: list[tuple[str, object]] = []
        self.records: dict[str, PluginInstallationResponse] = {}
        self.stopped_containers: dict[str, set[str]] = {}
        self.stopped_generations: dict[str, int] = {}
        self.active_launch: dict[str, dict[str, object]] = {}

    def _build_response(
        self,
        *,
        installation_id: uuid.UUID,
        registry_id: uuid.UUID,
        status: str,
        revision: int,
        manifest: PluginManifest,
        resource,
        source_tier: str,
    ) -> PluginInstallationResponse:
        rec = PluginInstallation(
            installation_id=installation_id,
            execution_mode=manifest.execution_mode,
            source_tier=source_tier,
            status=status,
            revision=revision,
            manifest=manifest,
            resource=resource,
        )
        return PluginInstallationResponse(
            registry_id=registry_id,
            installation=rec,
        )

    def prepare(self, req) -> PluginInstallationResponse:
        inst_id = req.installation_id or uuid.uuid4()
        reg_id = uuid.uuid5(inst_id, "registry")
        resp = self._build_response(
            installation_id=inst_id,
            registry_id=reg_id,
            status="prepared",
            revision=1,
            manifest=req.manifest,
            resource=req.resource,
            source_tier=getattr(req, "source_tier", "official"),
        )
        key = str(inst_id)
        self.records[key] = resp
        self.stopped_containers.setdefault(key, set())
        self.calls.append(("prepare", key))
        return resp

    def get(self, installation_id: str) -> PluginInstallationResponse:
        return self.records[str(installation_id)]

    def activate(self, installation_id: str, req) -> PluginInstallationResponse:
        key = str(installation_id)
        cur = self.records[key]
        assert req.expected_revision == cur.installation.revision
        if cur.installation.execution_mode == "container":
            assert req.receipt is not None
            cid = req.receipt.container_id
            if cid in self.stopped_containers.get(key, set()):
                raise RuntimeError("stopped container_id cannot be reactivated")
            self.active_launch[key] = req.receipt.model_dump(mode="json")
        else:
            assert req.process_receipt is not None
            prev_stopped_gen = self.stopped_generations.get(key, 0)
            if req.process_receipt.launch_generation <= prev_stopped_gen:
                raise RuntimeError(
                    "launch_generation must advance past stopped generation"
                )
            self.active_launch[key] = req.process_receipt.model_dump(mode="json")
        nxt = self._build_response(
            installation_id=cur.installation.installation_id,
            registry_id=cur.registry_id,
            status="active",
            revision=cur.installation.revision + 1,
            manifest=cur.installation.manifest,
            resource=cur.installation.resource,
            source_tier=cur.installation.source_tier,
        )
        self.records[key] = nxt
        self.calls.append(("activate", key))
        return nxt

    def disable(
        self, installation_id: str, expected_revision: int
    ) -> PluginInstallationResponse:
        key = str(installation_id)
        cur = self.records[key]
        assert expected_revision == cur.installation.revision
        nxt = self._build_response(
            installation_id=cur.installation.installation_id,
            registry_id=cur.registry_id,
            status="disabled",
            revision=cur.installation.revision + 1,
            manifest=cur.installation.manifest,
            resource=cur.installation.resource,
            source_tier=cur.installation.source_tier,
        )
        self.records[key] = nxt
        self.calls.append(("disable", key))
        return nxt

    def quiesce(
        self, installation_id: str, expected_revision: int
    ) -> PluginQuiesceResponse:
        key = str(installation_id)
        cur = self.records[key]
        assert expected_revision == cur.installation.revision
        launch = self.active_launch.get(key) or {}
        if cur.installation.execution_mode == "container" and launch.get(
            "container_id"
        ):
            self.stopped_containers.setdefault(key, set()).add(
                str(launch["container_id"])
            )
        elif cur.installation.execution_mode == "uv_venv" and launch.get(
            "launch_generation"
        ):
            self.stopped_generations[key] = int(launch["launch_generation"])
        nxt = self._build_response(
            installation_id=cur.installation.installation_id,
            registry_id=cur.registry_id,
            status=cur.installation.status,
            revision=cur.installation.revision + 1,
            manifest=cur.installation.manifest,
            resource=cur.installation.resource,
            source_tier=cur.installation.source_tier,
        )
        self.records[key] = nxt
        self.calls.append(("quiesce", key))
        return PluginQuiesceResponse(
            **nxt.model_dump(),
            safe_to_stop=True,
            launch=None,
            process_launch=None,
        )

    def retire(
        self, installation_id: str, expected_revision: int
    ) -> PluginInstallationResponse:
        key = str(installation_id)
        cur = self.records[key]
        assert expected_revision == cur.installation.revision
        nxt = self._build_response(
            installation_id=cur.installation.installation_id,
            registry_id=cur.registry_id,
            status="retired",
            revision=cur.installation.revision + 1,
            manifest=cur.installation.manifest,
            resource=cur.installation.resource,
            source_tier=cur.installation.source_tier,
        )
        self.records[key] = nxt
        self.calls.append(("retire", key))
        return nxt

    def cancel_prepared(
        self, installation_id: str, expected_revision: int
    ) -> PluginInstallationResponse:
        key = str(installation_id)
        cur = self.records[key]
        assert expected_revision == cur.installation.revision
        nxt = self._build_response(
            installation_id=cur.installation.installation_id,
            registry_id=cur.registry_id,
            status="retired",
            revision=cur.installation.revision + 1,
            manifest=cur.installation.manifest,
            resource=cur.installation.resource,
            source_tier=cur.installation.source_tier,
        )
        self.records[key] = nxt
        self.calls.append(("cancel_prepared", key))
        return nxt


def _make_rsa_key() -> tuple[paramiko.PKey, str]:
    key = paramiko.RSAKey.generate(2048)
    digest = hashlib.sha256(key.asbytes()).digest()
    fp = f"SHA256:{base64.b64encode(digest).decode('ascii').rstrip('=')}"
    return key, fp


def test_ephemeral_vault_scoping_single_consume_ttl_and_redaction() -> None:
    vault = EphemeralSshVault(default_ttl_seconds=60.0)
    cred = EphemeralSshCredential(
        auth_method="password", password="super-secret-password"
    )
    assert "super-secret-password" not in repr(cred)
    assert "super-secret-password" not in str(cred)

    inst_id = str(uuid.uuid4())
    cid = vault.put(
        cred,
        deployment="local",
        action="manage_inference_ssh",
        installation_id=inst_id,
    )
    assert vault.consume(cid, deployment="local") is None
    assert vault.consume(cid, deployment="other-node") is None
    assert vault.consume(cid, deployment="local", action="deploy_inference_ssh") is None
    assert (
        vault.consume(
            cid,
            deployment="local",
            action="manage_inference_ssh",
        )
        is None
    )
    assert (
        vault.consume(
            cid,
            deployment="local",
            action="manage_inference_ssh",
            installation_id=str(uuid.uuid4()),
        )
        is None
    )
    consumed = vault.consume(
        cid,
        deployment="local",
        action="manage_inference_ssh",
        installation_id=inst_id,
    )
    assert consumed is not None
    assert consumed.password == "super-secret-password"
    assert (
        vault.consume(
            cid,
            deployment="local",
            action="manage_inference_ssh",
            installation_id=inst_id,
        )
        is None
    )

    short_cid = vault.put(cred, deployment="local", ttl_seconds=1.0)
    with patch(
        "app.services.ssh_ephemeral_credentials.time.monotonic",
        return_value=time.monotonic() + 5.0,
    ):
        assert vault.consume(short_cid, deployment="local") is None


def test_strict_host_key_policy_rejects_changed_fingerprint() -> None:
    key1, fp1 = _make_rsa_key()
    key2, _fp2 = _make_rsa_key()
    policy = plugin_ssh_deployer.StrictPinnedHostKeyPolicy(fp1)
    dummy_client = MagicMock()
    policy.missing_host_key(dummy_client, "192.168.1.50", key1)
    with pytest.raises(plugin_ssh_deployer.SshHostKeyMismatchError):
        policy.missing_host_key(dummy_client, "192.168.1.50", key2)


def test_remote_preflight_blocks_arch_mismatch_disk_port_and_missing_gpu_runtime() -> (
    None
):
    arm_facts = plugin_ssh_deployer.RemoteHostFacts(
        os_name="linux",
        arch="aarch64",
        docker_available=True,
        nvidia_container_runtime_available=False,
        uv_available=True,
        free_disk_mb=50000,
        gpus=[],
        nvidia_driver_version=None,
        port_in_use=False,
    )
    with pytest.raises(plugin_ssh_deployer.SshPreflightError, match="CPU 架构不匹配"):
        plugin_ssh_deployer.validate_remote_host_preflight(
            arm_facts,
            runtime_mode="container",
            target_port=8005,
            expected_arch="amd64",
        )

    low_disk = plugin_ssh_deployer.RemoteHostFacts(
        os_name="linux",
        arch="x86_64",
        docker_available=True,
        uv_available=False,
        free_disk_mb=512,
        gpus=[],
        port_in_use=False,
    )
    with pytest.raises(plugin_ssh_deployer.SshPreflightError, match="可用磁盘空间不足"):
        plugin_ssh_deployer.validate_remote_host_preflight(
            low_disk,
            runtime_mode="container",
            target_port=8005,
            required_disk_mb=2048,
        )

    port_busy = plugin_ssh_deployer.RemoteHostFacts(
        os_name="linux",
        arch="x86_64",
        docker_available=True,
        uv_available=False,
        free_disk_mb=20000,
        gpus=[],
        port_in_use=True,
    )
    with pytest.raises(plugin_ssh_deployer.SshPreflightError, match="已被其他服务占用"):
        plugin_ssh_deployer.validate_remote_host_preflight(
            port_busy,
            runtime_mode="container",
            target_port=8005,
        )

    no_nvidia_rt = plugin_ssh_deployer.RemoteHostFacts(
        os_name="linux",
        arch="x86_64",
        docker_available=True,
        nvidia_container_runtime_available=False,
        uv_available=False,
        free_disk_mb=20000,
        gpus=[
            {
                "physical_gpu_uuid": "GPU-11111111-2222-3333-4444-555555555555",
                "name": "RTX 4090",
                "memory_mb": 24576,
                "driver_version": "550.54.14",
            }
        ],
        nvidia_driver_version="550.54.14",
        port_in_use=False,
    )
    with pytest.raises(plugin_ssh_deployer.SshPreflightError, match="NVIDIA Container"):
        plugin_ssh_deployer.validate_remote_host_preflight(
            no_nvidia_rt,
            runtime_mode="container",
            target_port=8005,
            require_gpu=True,
            requested_gpu_uuid="GPU-11111111-2222-3333-4444-555555555555",
        )


def test_ensure_remote_image_reuses_pulls_and_pushes_with_digest_and_byte_accounting() -> (
    None
):
    digest = f"sha256:{'a' * 64}"
    image_ref = f"ghcr.io/yoao-labs/rapidocr-cpu@{digest}"
    img_id = f"sha256:{'1' * 64}"

    reuse_client = _FakeSshClient(
        lambda cmd, _c: (
            (0, f"{img_id}|amd64|linux|{json.dumps([image_ref])}\n", "")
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
        remote_has_image=True,
        remote_image_id=img_id,
        remote_image_arch="amd64",
        remote_image_digests=[image_ref],
        remote_can_pull=True,
    )
    reuse_report = plugin_ssh_deployer.ensure_remote_image(
        reuse_client, image_ref=image_ref, facts=reuse_facts
    )
    assert reuse_report.strategy == "reused_existing"
    assert reuse_report.ssh_bytes_transferred == 0
    assert reuse_report.verified_image_id == img_id
    assert not any(
        "docker pull" in c or "docker load" in c for c in reuse_client.commands
    )

    pull_client = _FakeSshClient(
        lambda cmd, _c: (
            (0, f"{img_id}|amd64|linux|{json.dumps([image_ref])}\n", "")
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
        lambda cmd, _c: (
            (0, f"{img_id}|amd64|linux|[]\n", "")
            if "docker image inspect" in cmd
            else (0, f"Loaded image ID: {img_id}\n", "")
        )
    )
    push_facts = plugin_ssh_deployer.RemoteHostFacts(
        arch="x86_64",
        docker_available=True,
        uv_available=False,
        free_disk_mb=50000,
        gpus=[],
        port_in_use=False,
        remote_has_image=False,
        remote_can_pull=False,
    )
    push_report = plugin_ssh_deployer.ensure_remote_image(
        push_client,
        image_ref=image_ref,
        facts=push_facts,
        expected_arch="amd64",
        local_image_streamer=lambda _ref: [b"chunk1-", b"chunk2-data"],
    )
    assert push_report.strategy == "ssh_push"
    assert push_report.ssh_bytes_transferred == len(b"chunk1-chunk2-data")
    assert push_report.verified_image_id == img_id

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


def test_runner_ssh_container_deploy_registers_real_installation_disconnects_and_supports_reauth_lifecycle(
    tmp_path: Path,
) -> None:
    store = PluginDeployJobStore(tmp_path / "queue")
    plugins_api = _FakePluginsApi()
    fp = f"SHA256:{'B' * 43}"
    image_ref = f"ghcr.io/yoao-labs/rapidocr-cpu@sha256:{'c' * 64}"
    img_id = f"sha256:{'2' * 64}"
    cid_gen1 = "a" * 64
    cid_gen2 = "b" * 64
    manifest_json = json.dumps(
        _sample_manifest_dict(
            execution_mode="container", artifact=image_ref, embed_artifact=False
        )
    )

    remote_state: dict[str, object] = {
        "container_id": None,
        "running": False,
        "next_cids": [cid_gen1, cid_gen2],
        "fail_remove": False,
        "foreign_replace_cid": None,
    }
    opened_clients: list[_FakeSshClient] = []

    def _ssh_handler(cmd: str, client: _FakeSshClient) -> tuple[int, str, str]:
        if cmd == "uname -sm":
            return 0, "Linux x86_64\n", ""
        if cmd.startswith("cat /proc/sys/kernel/random/boot_id"):
            return 0, "boot-node-1\n", ""
        if "docker info --format" in cmd:
            return 0, "27.1.1|{}|runc\n", ""
        if "command -v uv" in cmd:
            return 0, "/usr/local/bin/uv\n", ""
        if "df -Pm ." in cmd:
            return 0, "64000\n", ""
        if "nvidia-smi" in cmd:
            return 1, "", ""
        if "in_use=(c.connect_ex" in cmd:
            return (0 if remote_state["running"] else 1), "", ""
        if "docker image inspect --format" in cmd:
            return 0, f"{img_id}|amd64|linux|{json.dumps([image_ref])}\n", ""
        if cmd.startswith("docker image inspect "):
            payload = [
                {
                    "Id": img_id,
                    "Architecture": "amd64",
                    "Config": {"Labels": {"io.yoao.plugin.manifest": manifest_json}},
                }
            ]
            return 0, json.dumps(payload) + "\n", ""
        if "docker inspect --format '{{.Id}}'" in cmd:
            if remote_state["container_id"]:
                return 0, str(remote_state["container_id"]) + "\n", ""
            return 1, "", "No such container"
        if (
            "docker inspect --format '{{.Id}}|{{.Image}}|{{.State.Running}}|{{.State.StartedAt}}'"
            in cmd
        ):
            active_cid = remote_state["container_id"]
            if not active_cid:
                return 1, "", "No such container"
            return 0, f"{active_cid}|{img_id}|true|2026-12-18T00:00:00Z\n", ""
        if "docker inspect --format" in cmd and "io.yoao.plugin.installation" in cmd:
            active_cid = (
                remote_state["foreign_replace_cid"] or remote_state["container_id"]
            )
            if not active_cid:
                return 1, "", "No such container"
            inst_lbl = str(remote_state.get("inst_id") or "")
            job_lbl = str(remote_state.get("job_id") or "")
            reg_lbl = str(remote_state.get("reg_id") or "")
            if "io.yoao.plugin.deploy_job" in cmd:
                return (
                    0,
                    f"{active_cid}|{img_id}|true|{job_lbl}|{inst_lbl}|{reg_lbl}\n",
                    "",
                )
            return 0, f"{active_cid}|{img_id}|true|{inst_lbl}\n", ""
        if "mkdir -p -m 0700" in cmd and "realpath" in cmd:
            return 0, "/home/ubuntu/.local/state/yoao-remote-plugins/inst\n", ""
        if "docker run -d" in cmd:
            assert "YOAO_PLUGIN_AUTH_TOKEN=" not in cmd
            cids = list(remote_state["next_cids"])  # type: ignore[arg-type]
            chosen = cids.pop(0)
            remote_state["next_cids"] = cids
            remote_state["container_id"] = chosen
            remote_state["running"] = True
            for part in cmd.split():
                if part.startswith("io.yoao.plugin.installation="):
                    remote_state["inst_id"] = part.split("=", 1)[1]
                elif part.startswith("io.yoao.plugin.deploy_job="):
                    remote_state["job_id"] = part.split("=", 1)[1]
                elif part.startswith("io.yoao.plugin.registry="):
                    remote_state["reg_id"] = part.split("=", 1)[1]
            return 0, f"{chosen}\n", ""
        if "connect_ex" in cmd:
            return 0, "", ""
        if "docker logs --tail" in cmd:
            tok = str(remote_state.get("observed_token") or "")
            return (
                0,
                f"Authorization: Bearer {tok}\npassword=OneTimePw123!\nready on 8005\n",
                "",
            )
        if "docker rm -f" in cmd:
            if remote_state["fail_remove"]:
                return 1, "", "device or resource busy"
            remote_state["container_id"] = None
            remote_state["running"] = False
            return 0, "removed\n", ""
        if cmd.startswith("rm -rf "):
            return 0, "", ""
        return 0, "", ""

    vault = EphemeralSshVault(default_ttl_seconds=60.0)

    def _open_client(**kwargs):
        assert kwargs["expected_fingerprint"] == fp
        c = _FakeSshClient(_ssh_handler)
        opened_clients.append(c)
        return c

    probed_tokens: list[str] = []

    def _probe_remote(host: str, port: int, token: str | None):
        assert opened_clients and opened_clients[-1].closed is True
        assert host == "192.168.10.50" and port == 8005
        assert token and len(token) == 64
        probed_tokens.append(token)
        remote_state["observed_token"] = token
        return {"ready": True, "compute": {"effective_device": "cpu"}}, {}

    runner = runner_mod.PluginDeployerRunner(
        deployment="local",
        api_url="http://192.168.10.1:8000",
        state_root=tmp_path / "runner-state",
        allowed_image_hosts=["ghcr.io"],
        docker_network="yoao-plugins",
        allowed_ports=[18100],
        store=store,
        api_client=SimpleNamespace(plugins=plugins_api),
        api_token="runner-secret-api-token",
        runtime=MagicMock(),
        retirement_checker=lambda _id: None,
        ssh_credential_consumer=lambda cid, **kw: (
            vault.consume(cid, **kw).__dict__  # type: ignore[union-attr]
        ),
        ssh_client_factory=_open_client,
        remote_endpoint_prober=_probe_remote,
    )
    runner.write_heartbeat()

    cred_deploy = vault.put(
        EphemeralSshCredential(auth_method="password", password="OneTimePw123!"),
        deployment="local",
        action="deploy_inference_ssh",
    )
    deploy_job = store.reserve(
        action="deploy_inference_ssh",
        payload={
            "catalog_id": "rapidocr",
            "name": "remote-ocr-ssh",
            "ssh_host": "192.168.10.50",
            "ssh_port": 22,
            "ssh_username": "ubuntu",
            "expected_host_key_fingerprint": fp,
            "auth_method": "password",
            "ephemeral_credential_id": cred_deploy,
            "runtime_mode": "container",
            "image": image_ref,
            "host_port": 8005,
            "source_tier": "official",
        },
        requested_by_id=str(uuid.uuid4()),
        requested_by_role="super_admin",
        expected_deployment="local",
        expected_runner_id=runner.runner_id,
    )
    store.publish(deploy_job["id"])
    finished = runner.poll_once()
    assert finished is not None and finished["status"] == "succeeded", finished
    res = finished["result"]
    inst_id = str(uuid.UUID(res["installation_id"]))
    assert not inst_id.startswith("ssh-")
    assert res["ssh_disconnected"] is True
    assert res["adopted_existing"] is False
    assert res["transfer_strategy"] == "reused_existing"
    assert res["ssh_bytes_transferred"] == 0
    assert res["container_id"] == cid_gen1
    assert res["trial_ready"] is True
    assert res["failed_direction"] is None
    assert opened_clients[-1].closed is True
    assert plugins_api.calls == [("prepare", inst_id), ("activate", inst_id)]
    for sftp_content in opened_clients[-1].sftp_files.values():
        assert b"OneTimePw123!" not in sftp_content

    hb = store.heartbeat("local")
    assert hb is not None
    assert inst_id in hb["owned_installations"]
    assert len(hb["ssh_targets"]) == 1
    assert hb["ssh_targets"][0]["installation_id"] == inst_id
    assert "OneTimePw123!" not in json.dumps(hb)

    local_stop_job = store.reserve(
        action="stop_inference_container",
        payload={"installation_id": inst_id, "expected_revision": 2},
        requested_by_id=str(uuid.uuid4()),
        requested_by_role="super_admin",
        expected_deployment="local",
        expected_runner_id=runner.runner_id,
    )
    store.publish(local_stop_job["id"])
    rejected_local = runner.poll_once()
    assert rejected_local is not None and rejected_local["status"] == "failed"
    assert "SSH 重新授权" in (rejected_local["error"] or "")
    assert rejected_local["requires_inspection"] is False

    cred_logs = vault.put(
        EphemeralSshCredential(auth_method="password", password="OneTimePw123!"),
        deployment="local",
        action="manage_inference_ssh",
        installation_id=inst_id,
    )
    logs_job = store.reserve(
        action="manage_inference_ssh",
        payload={
            "installation_id": inst_id,
            "expected_revision": 2,
            "ssh_host": "192.168.10.50",
            "ssh_port": 22,
            "ssh_username": "ubuntu",
            "expected_host_key_fingerprint": fp,
            "auth_method": "password",
            "ephemeral_credential_id": cred_logs,
            "runtime_mode": "container",
            "operation": "logs",
            "tail": 50,
        },
        requested_by_id=str(uuid.uuid4()),
        requested_by_role="super_admin",
        expected_deployment="local",
        expected_runner_id=runner.runner_id,
    )
    store.publish(logs_job["id"])
    done_logs = runner.poll_once()
    assert done_logs is not None and done_logs["status"] == "succeeded"
    joined_logs = "\n".join(done_logs["result"]["lines"])
    assert "OneTimePw123!" not in joined_logs
    assert probed_tokens[0] not in joined_logs
    assert "[REDACTED]" in joined_logs
    assert opened_clients[-1].closed is True

    cred_restart = vault.put(
        EphemeralSshCredential(auth_method="password", password="OneTimePw123!"),
        deployment="local",
        action="manage_inference_ssh",
        installation_id=inst_id,
    )
    restart_job = store.reserve(
        action="manage_inference_ssh",
        payload={
            "installation_id": inst_id,
            "expected_revision": 2,
            "ssh_host": "192.168.10.50",
            "ssh_port": 22,
            "ssh_username": "ubuntu",
            "expected_host_key_fingerprint": fp,
            "auth_method": "password",
            "ephemeral_credential_id": cred_restart,
            "runtime_mode": "container",
            "operation": "restart",
        },
        requested_by_id=str(uuid.uuid4()),
        requested_by_role="super_admin",
        expected_deployment="local",
        expected_runner_id=runner.runner_id,
    )
    store.publish(restart_job["id"])
    done_restart = runner.poll_once()
    assert done_restart is not None and done_restart["status"] == "succeeded", (
        done_restart
    )
    assert done_restart["result"]["container_id"] == cid_gen2
    assert done_restart["result"]["status"] == "active"
    assert done_restart["result"]["revision"] == 5

    remote_state["foreign_replace_cid"] = "f" * 64
    cred_tampered = vault.put(
        EphemeralSshCredential(auth_method="password", password="OneTimePw123!"),
        deployment="local",
        action="manage_inference_ssh",
        installation_id=inst_id,
    )
    tampered_job = store.reserve(
        action="manage_inference_ssh",
        payload={
            "installation_id": inst_id,
            "expected_revision": 5,
            "ssh_host": "192.168.10.50",
            "ssh_port": 22,
            "ssh_username": "ubuntu",
            "expected_host_key_fingerprint": fp,
            "auth_method": "password",
            "ephemeral_credential_id": cred_tampered,
            "runtime_mode": "container",
            "operation": "uninstall",
        },
        requested_by_id=str(uuid.uuid4()),
        requested_by_role="super_admin",
        expected_deployment="local",
        expected_runner_id=runner.runner_id,
    )
    store.publish(tampered_job["id"])
    tampered_res = runner.poll_once()
    assert tampered_res is not None and tampered_res["status"] == "failed"
    assert "身份已被替换" in (tampered_res["error"] or "")
    assert tampered_res["requires_inspection"] is False
    assert plugins_api.get(inst_id).installation.status == "active"
    remote_state["foreign_replace_cid"] = None

    remote_state["fail_remove"] = True
    cred_stuck = vault.put(
        EphemeralSshCredential(auth_method="password", password="OneTimePw123!"),
        deployment="local",
        action="manage_inference_ssh",
        installation_id=inst_id,
    )
    stuck_job = store.reserve(
        action="manage_inference_ssh",
        payload={
            "installation_id": inst_id,
            "expected_revision": 5,
            "ssh_host": "192.168.10.50",
            "ssh_port": 22,
            "ssh_username": "ubuntu",
            "expected_host_key_fingerprint": fp,
            "auth_method": "password",
            "ephemeral_credential_id": cred_stuck,
            "runtime_mode": "container",
            "operation": "uninstall",
        },
        requested_by_id=str(uuid.uuid4()),
        requested_by_role="super_admin",
        expected_deployment="local",
        expected_runner_id=runner.runner_id,
    )
    store.publish(stuck_job["id"])
    stuck_res = runner.poll_once()
    assert stuck_res is not None and stuck_res["status"] == "failed"
    assert stuck_res["requires_inspection"] is True
    assert plugins_api.get(inst_id).installation.status == "disabled"

    remote_state["fail_remove"] = False
    store.acknowledge(stuck_job["id"])
    cur_rev = plugins_api.get(inst_id).installation.revision
    cred_uninstall = vault.put(
        EphemeralSshCredential(auth_method="password", password="OneTimePw123!"),
        deployment="local",
        action="manage_inference_ssh",
        installation_id=inst_id,
    )
    uninstall_job = store.reserve(
        action="manage_inference_ssh",
        payload={
            "installation_id": inst_id,
            "expected_revision": cur_rev,
            "ssh_host": "192.168.10.50",
            "ssh_port": 22,
            "ssh_username": "ubuntu",
            "expected_host_key_fingerprint": fp,
            "auth_method": "password",
            "ephemeral_credential_id": cred_uninstall,
            "runtime_mode": "container",
            "operation": "uninstall",
        },
        requested_by_id=str(uuid.uuid4()),
        requested_by_role="super_admin",
        expected_deployment="local",
        expected_runner_id=runner.runner_id,
    )
    store.publish(uninstall_job["id"])
    done_uninstall = runner.poll_once()
    assert done_uninstall is not None and done_uninstall["status"] == "succeeded"
    assert done_uninstall["result"]["status"] == "retired"
    assert plugins_api.get(inst_id).installation.status == "retired"
    assert not (runner.state_root / "ssh-targets" / f"{inst_id}.json").exists()


def test_runner_ssh_uv_venv_real_entrypoint_venv_reuse_pid_guard_and_directional_return_probe(
    tmp_path: Path,
) -> None:
    store = PluginDeployJobStore(tmp_path / "queue")
    plugins_api = _FakePluginsApi()
    fp = f"SHA256:{'D' * 43}"
    lock_sha = "e" * 64
    ep_sha = "f" * 64
    uv_manifest = _sample_manifest_dict(
        execution_mode="uv_venv",
        lockfile_sha256=lock_sha,
        entrypoint=["serve_ocr.py", "--workers", "1"],
    )

    uv_remote: dict[str, object] = {
        "venv_builds": 0,
        "recorded_lock_sha": None,
        "pid": 41001,
        "pgid": 41001,
        "start_ticks": "987654",
        "alive": False,
        "reused_pid_ticks": None,
    }

    def _uv_ssh_handler(cmd: str, client: _FakeSshClient) -> tuple[int, str, str]:
        if cmd == "uname -sm":
            return 0, "Linux x86_64\n", ""
        if cmd.startswith("cat /proc/sys/kernel/random/boot_id"):
            return 0, "boot-uv-1\n", ""
        if "docker info --format" in cmd:
            return 1, "", ""
        if "command -v uv" in cmd:
            return 0, "/usr/local/bin/uv\n", ""
        if "df -Pm ." in cmd:
            return 0, "40000\n", ""
        if "nvidia-smi" in cmd:
            return 1, "", ""
        if "in_use=(c.connect_ex" in cmd:
            return 1, "", ""
        if "python3 -c" in cmd and "entrypoint_sha256" in cmd:
            return (
                0,
                json.dumps(
                    {
                        "real_pkg": "/opt/yoao-plugins/rapidocr",
                        "lock_name": "uv.lock",
                        "lock_sha256": lock_sha,
                        "entrypoint_sha256": ep_sha,
                        "manifest": uv_manifest,
                    }
                )
                + "\n",
                "",
            )
        if "mkdir -p -m 0700" in cmd and "realpath" in cmd:
            return 0, "/home/ubuntu/.local/state/yoao-remote-plugins/uv-inst\n", ""
        if ".yoao-lock-sha256" in cmd and "cat " in cmd:
            cur = uv_remote["recorded_lock_sha"]
            return (0, f"{cur}\n", "") if cur else (0, "\n", "")
        if "uv venv" in cmd:
            uv_remote["venv_builds"] = int(uv_remote["venv_builds"]) + 1  # type: ignore[arg-type]
            uv_remote["recorded_lock_sha"] = lock_sha
            return 0, "built\n", ""
        if "test -x " in cmd:
            return 0, "", ""
        if "start_new_session=True" in cmd:
            assert "python -m server" not in cmd
            next_pid = int(uv_remote["pid"]) + 1  # type: ignore[arg-type]
            uv_remote["pid"] = next_pid
            uv_remote["pgid"] = next_pid
            uv_remote["start_ticks"] = str(int(str(uv_remote["start_ticks"])) + 100)
            uv_remote["alive"] = True
            return (
                0,
                json.dumps(
                    {
                        "pid": next_pid,
                        "pgid": next_pid,
                        "start_ticks": uv_remote["start_ticks"],
                        "host_boot_id": "boot-uv-1",
                    }
                )
                + "\n",
                "",
            )
        if "scan_tree" in cmd:
            if uv_remote["reused_pid_ticks"] is not None:
                return (
                    1,
                    "",
                    f"mismatch:pid_reused:{uv_remote['reused_pid_ticks']}!={uv_remote['start_ticks']}",
                )
            if not uv_remote["alive"]:
                return 0, json.dumps({"status": "exited", "alive": False}) + "\n", ""
            if '"stop": true' in cmd or '"stop":true' in cmd:
                uv_remote["alive"] = False
                return 0, json.dumps({"status": "stopped", "alive": False}) + "\n", ""
            return 0, json.dumps({"status": "running", "alive": True}) + "\n", ""
        if "tail -n" in cmd:
            return 0, "uv worker listening on 8006\n", ""
        if cmd.startswith("rm -rf "):
            return 0, "", ""
        return 0, "", ""

    vault = EphemeralSshVault(default_ttl_seconds=60.0)
    runner = runner_mod.PluginDeployerRunner(
        deployment="local",
        api_url="http://127.0.0.1:8000",
        state_root=tmp_path / "runner-uv-state",
        allowed_image_hosts=["ghcr.io"],
        docker_network="yoao-plugins",
        allowed_ports=[18100],
        store=store,
        api_client=SimpleNamespace(plugins=plugins_api),
        api_token="runner-api-tok",
        runtime=MagicMock(),
        retirement_checker=lambda _id: None,
        ssh_credential_consumer=lambda cid, **kw: (
            vault.consume(cid, **kw).__dict__  # type: ignore[union-attr]
        ),
        ssh_client_factory=lambda **_kw: _FakeSshClient(_uv_ssh_handler),
        remote_endpoint_prober=lambda _h, _p, _t: (
            {"ready": True, "compute": {"effective_device": "cpu"}},
            {},
        ),
    )
    runner.write_heartbeat()

    c1 = vault.put(
        EphemeralSshCredential(auth_method="password", password="UvPass!"),
        deployment="local",
        action="deploy_inference_ssh",
    )
    j_uv = store.reserve(
        action="deploy_inference_ssh",
        payload={
            "catalog_id": "rapidocr",
            "name": "remote-uv-ocr",
            "ssh_host": "192.168.10.60",
            "ssh_port": 22,
            "ssh_username": "ubuntu",
            "expected_host_key_fingerprint": fp,
            "auth_method": "password",
            "ephemeral_credential_id": c1,
            "runtime_mode": "uv_venv",
            "package_path": "/opt/yoao-plugins/rapidocr",
            "host_port": 8006,
            "source_tier": "official",
        },
        requested_by_id=str(uuid.uuid4()),
        requested_by_role="super_admin",
        expected_deployment="local",
        expected_runner_id=runner.runner_id,
    )
    store.publish(j_uv["id"])
    done_uv = runner.poll_once()
    assert done_uv is not None and done_uv["status"] == "succeeded", done_uv
    uv_res = done_uv["result"]
    inst_id = uv_res["installation_id"]
    assert uv_res["rebuilt_venv"] is True
    assert uv_res["launch_generation"] == 1
    assert uv_res["entrypoint"] == ["serve_ocr.py", "--workers", "1"]
    assert uv_res["trial_ready"] is False
    assert uv_res["failed_direction"] == "remote_to_platform"
    assert uv_remote["venv_builds"] == 1

    c_restart = vault.put(
        EphemeralSshCredential(auth_method="password", password="UvPass!"),
        deployment="local",
        action="manage_inference_ssh",
        installation_id=inst_id,
    )
    j_restart = store.reserve(
        action="manage_inference_ssh",
        payload={
            "installation_id": inst_id,
            "expected_revision": 2,
            "ssh_host": "192.168.10.60",
            "ssh_port": 22,
            "ssh_username": "ubuntu",
            "expected_host_key_fingerprint": fp,
            "auth_method": "password",
            "ephemeral_credential_id": c_restart,
            "runtime_mode": "uv_venv",
            "operation": "restart",
        },
        requested_by_id=str(uuid.uuid4()),
        requested_by_role="super_admin",
        expected_deployment="local",
        expected_runner_id=runner.runner_id,
    )
    store.publish(j_restart["id"])
    done_restart = runner.poll_once()
    assert done_restart is not None and done_restart["status"] == "succeeded", (
        done_restart
    )
    assert done_restart["result"]["launch_generation"] == 2
    assert done_restart["result"]["rebuilt_venv"] is False
    assert uv_remote["venv_builds"] == 1

    uv_remote["reused_pid_ticks"] = "111111"
    c_pid_reuse = vault.put(
        EphemeralSshCredential(auth_method="password", password="UvPass!"),
        deployment="local",
        action="manage_inference_ssh",
        installation_id=inst_id,
    )
    j_pid_reuse = store.reserve(
        action="manage_inference_ssh",
        payload={
            "installation_id": inst_id,
            "expected_revision": 5,
            "ssh_host": "192.168.10.60",
            "ssh_port": 22,
            "ssh_username": "ubuntu",
            "expected_host_key_fingerprint": fp,
            "auth_method": "password",
            "ephemeral_credential_id": c_pid_reuse,
            "runtime_mode": "uv_venv",
            "operation": "uninstall",
        },
        requested_by_id=str(uuid.uuid4()),
        requested_by_role="super_admin",
        expected_deployment="local",
        expected_runner_id=runner.runner_id,
    )
    store.publish(j_pid_reuse["id"])
    reuse_fail = runner.poll_once()
    assert reuse_fail is not None and reuse_fail["status"] == "failed"
    assert "pid_reused" in (reuse_fail["error"] or "")
    assert "拒绝误杀无关进程" in (reuse_fail["error"] or "")
    assert uv_remote["alive"] is True

    uv_remote["reused_pid_ticks"] = None
    c_uv_uninst = vault.put(
        EphemeralSshCredential(auth_method="password", password="UvPass4!"),
        deployment="local",
        action="manage_inference_ssh",
        installation_id=inst_id,
    )
    j_uv_uninst = store.reserve(
        action="manage_inference_ssh",
        payload={
            "installation_id": inst_id,
            "ssh_host": "192.168.10.60",
            "ssh_port": 22,
            "ssh_username": "ubuntu",
            "expected_host_key_fingerprint": fp,
            "auth_method": "password",
            "ephemeral_credential_id": c_uv_uninst,
            "runtime_mode": "uv_venv",
            "operation": "uninstall",
        },
        requested_by_id=str(uuid.uuid4()),
        requested_by_role="super_admin",
        expected_deployment="local",
        expected_runner_id=runner.runner_id,
    )
    store.publish(j_uv_uninst["id"])
    done_uv_uninst = runner.poll_once()
    assert done_uv_uninst is not None and done_uv_uninst["status"] == "succeeded", (
        done_uv_uninst
    )
    assert done_uv_uninst["result"]["status"] == "retired"
    assert uv_remote["alive"] is False
    assert plugins_api.get(inst_id).installation.status == "retired"


def test_reconcile_lost_ssh_receipt_strictly_by_job_id_and_launch_identity(
    tmp_path: Path,
) -> None:
    store = PluginDeployJobStore(tmp_path / "queue")
    plugins_api = _FakePluginsApi()
    fp = f"SHA256:{'E' * 43}"
    image_ref = f"ghcr.io/yoao-labs/rapidocr-cpu@sha256:{'d' * 64}"
    img_id = f"sha256:{'3' * 64}"
    real_cid = "9" * 64
    manifest = PluginManifest.model_validate(
        _sample_manifest_dict(execution_mode="container", artifact=image_ref)
    )
    from yoao_inference_contract.plugin import (
        PluginResourceBinding,
        PreparePluginInstallation,
    )

    binding = PluginResourceBinding(
        gpu_resource_id=None,
        physical_gpu_uuid=None,
        logical_device="cpu",
    )
    prepared = plugins_api.prepare(
        PreparePluginInstallation(
            installation_id=uuid.uuid4(),
            name="lost-receipt-ocr",
            url="http://192.168.10.70:8007",
            auth_token="t" * 64,
            manifest=manifest,
            resource=binding,
        )
    )
    inst_id = str(prepared.installation.installation_id)
    reg_id = str(prepared.registry_id)

    remote_meta = {
        "job_id": "wrong-foreign-job",
        "installation_id": inst_id,
        "registry_id": reg_id,
        "runtime_mode": "container",
        "container_id": real_cid,
        "image_id": img_id,
        "image_ref": image_ref,
    }

    def _reconcile_ssh_handler(cmd: str, _c: _FakeSshClient) -> tuple[int, str, str]:
        if "cat " in cmd and "launch-meta.json" in cmd:
            return 0, json.dumps(remote_meta) + "\n", ""
        if "docker inspect --format" in cmd:
            return (
                0,
                f"{remote_meta['container_id']}|{img_id}|true|{remote_meta['job_id']}|{inst_id}|{reg_id}\n",
                "",
            )
        return 0, "", ""

    vault = EphemeralSshVault(default_ttl_seconds=60.0)
    runner = runner_mod.PluginDeployerRunner(
        deployment="local",
        api_url="http://192.168.10.1:8000",
        state_root=tmp_path / "runner-reconcile",
        allowed_image_hosts=["ghcr.io"],
        docker_network="yoao-plugins",
        allowed_ports=[18100],
        store=store,
        api_client=SimpleNamespace(plugins=plugins_api),
        api_token="runner-tok",
        runtime=MagicMock(),
        ssh_credential_consumer=lambda cid, **kw: (
            vault.consume(cid, **kw).__dict__  # type: ignore[union-attr]
        ),
        ssh_client_factory=lambda **_kw: _FakeSshClient(_reconcile_ssh_handler),
        remote_endpoint_prober=lambda _h, _p, _t: (
            {"ready": True, "compute": {"effective_device": "cpu"}},
            {},
        ),
    )
    runner.write_heartbeat()

    orig_job = store.reserve(
        action="deploy_inference_ssh",
        payload={
            "name": "lost-receipt-ocr",
            "ssh_host": "192.168.10.70",
            "ssh_port": 22,
            "ssh_username": "ubuntu",
            "expected_host_key_fingerprint": fp,
            "auth_method": "password",
            "ephemeral_credential_id": str(uuid.uuid4()),
            "runtime_mode": "container",
            "image": image_ref,
            "host_port": 8007,
        },
        requested_by_id=str(uuid.uuid4()),
        requested_by_role="super_admin",
        expected_deployment="local",
        expected_runner_id=runner.runner_id,
    )
    store.publish(orig_job["id"])
    claimed = store.claim_next_job(deployment="local", runner_id=runner.runner_id)
    assert claimed is not None
    store.append_progress(
        job_id=orig_job["id"],
        deployment="local",
        runner_id=runner.runner_id,
        phase="activating",
        message="Runner interrupted after remote launch",
        kind="error",
        status="interrupted",
        uncertain=True,
    )

    state_dir = runner.state_root / inst_id
    state_dir.mkdir(mode=0o700, parents=True)
    ssh_target = {
        "installation_id": inst_id,
        "ssh_host": "192.168.10.70",
        "ssh_port": 22,
        "ssh_username": "ubuntu",
        "expected_host_key_fingerprint": fp,
        "auth_method": "password",
        "runtime_mode": "container",
        "host_port": 8007,
    }
    runner._save_uv_receipt(
        state_dir,
        {
            "delivery_mode": "ssh",
            "execution_mode": "container",
            "job_id": orig_job["id"],
            "installation_id": inst_id,
            "registry_id": reg_id,
            "phase": "requires_inspection",
            "launch_attempted": True,
            "requires_inspection": True,
            "host_port": 8007,
            "token": "t" * 64,
            "image": image_ref,
            "resource": binding.model_dump(mode="json"),
            "ssh_target": ssh_target,
        },
    )
    runner._save_ssh_target_mapping(inst_id, ssh_target)
    runner.write_heartbeat()

    c_bad = vault.put(
        EphemeralSshCredential(auth_method="password", password="RecPass!"),
        deployment="local",
        action="manage_inference_ssh",
        installation_id=inst_id,
    )
    j_bad = store.reserve(
        action="manage_inference_ssh",
        payload={
            "installation_id": inst_id,
            "reconcile_job_id": orig_job["id"],
            "ssh_host": "192.168.10.70",
            "ssh_port": 22,
            "ssh_username": "ubuntu",
            "expected_host_key_fingerprint": fp,
            "auth_method": "password",
            "ephemeral_credential_id": c_bad,
            "runtime_mode": "container",
            "operation": "reauth_preflight",
        },
        requested_by_id=str(uuid.uuid4()),
        requested_by_role="super_admin",
        expected_deployment="local",
        expected_runner_id=runner.runner_id,
    )
    store.publish(j_bad["id"])
    rejected_foreign = runner.poll_once()
    assert rejected_foreign is not None and rejected_foreign["status"] == "failed"
    assert "拒绝接管" in (rejected_foreign["error"] or "")
    assert plugins_api.get(inst_id).installation.status == "prepared"
    assert store.read(f"{orig_job['id']}.json")["requires_inspection"] is True

    remote_meta["job_id"] = orig_job["id"]
    c_good = vault.put(
        EphemeralSshCredential(auth_method="password", password="RecPass!"),
        deployment="local",
        action="manage_inference_ssh",
        installation_id=inst_id,
    )
    j_good = store.reserve(
        action="manage_inference_ssh",
        payload={
            "installation_id": inst_id,
            "reconcile_job_id": orig_job["id"],
            "ssh_host": "192.168.10.70",
            "ssh_port": 22,
            "ssh_username": "ubuntu",
            "expected_host_key_fingerprint": fp,
            "auth_method": "password",
            "ephemeral_credential_id": c_good,
            "runtime_mode": "container",
            "operation": "reauth_preflight",
        },
        requested_by_id=str(uuid.uuid4()),
        requested_by_role="super_admin",
        expected_deployment="local",
        expected_runner_id=runner.runner_id,
    )
    store.publish(j_good["id"])
    reconciled_done = runner.poll_once()
    assert reconciled_done is not None and reconciled_done["status"] == "succeeded"
    assert plugins_api.get(inst_id).installation.status == "active"
    assert store.read(f"{orig_job['id']}.json")["requires_inspection"] is False


def test_ssh_http_routes_keep_secrets_off_disk_reject_fabricated_ids_and_block_metadata(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    queue_dir = tmp_path / "queue"
    store = PluginDeployJobStore(queue_dir)
    managed_inst_id = str(uuid.uuid4())
    fp_value = "SHA256:" + "A" * 43
    store.record_node_heartbeat(
        {
            "deployment": "local",
            "runner_id": "runner-local-1",
            "endpoint_host": "127.0.0.1",
            "allowed_image_hosts": ["ghcr.io"],
            "docker_network": "yoao-plugins",
            "allowed_ports": [18100],
            "available_gpus": [],
            "owned_installations": [managed_inst_id],
            "ssh_targets": [
                {
                    "installation_id": managed_inst_id,
                    "ssh_host": "192.168.1.90",
                    "ssh_port": 22,
                    "ssh_username": "ubuntu",
                    "expected_host_key_fingerprint": fp_value,
                    "auth_method": "password",
                    "runtime_mode": "container",
                    "host_port": 8005,
                }
            ],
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

    test_app = FastAPI()
    test_app.include_router(deployments_api.router, prefix="/api/v1")
    test_app.dependency_overrides[get_current_user] = lambda: admin
    test_app.dependency_overrides[require_plugin_deployer_auth] = lambda: admin
    test_app.dependency_overrides[get_db] = lambda: fake_db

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
                    "fingerprint": fp_value,
                },
            ),
        ):
            client = TestClient(test_app)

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
            assert fp_resp.json()["fingerprint"] == fp_value

            meta_job_resp = client.post(
                "/api/v1/admin/plugin-deployments/jobs",
                json={
                    "action": "deploy_inference_ssh",
                    "expected_deployment": "local",
                    "expected_runner_id": "runner-local-1",
                    "deploy_ssh": {
                        "name": "meta-blocked",
                        "ssh_host": "169.254.169.254",
                        "ssh_port": 22,
                        "ssh_username": "ubuntu",
                        "expected_host_key_fingerprint": fp_value,
                        "auth_method": "password",
                        "ssh_password": "pw",
                        "runtime_mode": "container",
                        "image": f"ghcr.io/yoao-labs/rapidocr-cpu@sha256:{'b' * 64}",
                        "host_port": 8005,
                    },
                },
            )
            assert meta_job_resp.status_code == 422

            fake_id_resp = client.post(
                "/api/v1/admin/plugin-deployments/jobs",
                json={
                    "action": "manage_inference_ssh",
                    "expected_deployment": "local",
                    "expected_runner_id": "runner-local-1",
                    "manage_ssh": {
                        "installation_id": "ssh-abc123",
                        "ssh_host": "192.168.1.90",
                        "ssh_port": 22,
                        "ssh_username": "ubuntu",
                        "expected_host_key_fingerprint": fp_value,
                        "auth_method": "password",
                        "ssh_password": "pw",
                        "runtime_mode": "container",
                        "operation": "logs",
                    },
                },
            )
            assert fake_id_resp.status_code == 422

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
                json={"deployment": "local", "action": "deploy_inference_ssh"},
            )
            assert consume_ok.status_code == 200
            assert consume_ok.json()["password"] == secret_pw

            consume_twice = client.post(
                f"/api/v1/admin/plugin-deployments/runners/ephemeral-credentials/{cred_id}/consume",
                json={"deployment": "local"},
            )
            assert consume_twice.status_code == 404
    finally:
        ssh_ephemeral_vault._entries.clear()


def test_store_rejects_raw_ssh_secret_and_unowned_manage_target(tmp_path: Path) -> None:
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

    with pytest.raises(DeployerValidationError, match="不由部署节点 local 纳管"):
        store.reserve(
            action="manage_inference_ssh",
            payload={
                "installation_id": str(uuid.uuid4()),
                "expected_revision": 1,
                "ssh_host": "192.168.1.90",
                "ssh_port": 22,
                "ssh_username": "ubuntu",
                "expected_host_key_fingerprint": "SHA256:" + "A" * 43,
                "auth_method": "password",
                "ephemeral_credential_id": str(uuid.uuid4()),
                "runtime_mode": "container",
                "operation": "logs",
            },
            requested_by_id=str(uuid.uuid4()),
            requested_by_role="super_admin",
            expected_deployment="local",
            expected_runner_id="runner-1",
        )


def test_mid_launch_ssh_drop_preserves_requires_inspection_blocks_duplicate_retry_and_supports_prepared_uninstall(
    tmp_path: Path,
) -> None:
    store = PluginDeployJobStore(tmp_path / "queue")
    plugins_api = _FakePluginsApi()
    fp = f"SHA256:{'9' * 43}"
    image_ref = f"ghcr.io/yoao-labs/rapidocr-cpu@sha256:{'e' * 64}"
    img_id = f"sha256:{'8' * 64}"
    orphan_cid = "7" * 64
    manifest_json = json.dumps(
        _sample_manifest_dict(
            execution_mode="container", artifact=image_ref, embed_artifact=False
        )
    )

    remote_box: dict[str, object] = {
        "containers_started": 0,
        "container_id": None,
        "drop_ssh": False,
        "inst_id": None,
        "job_id": None,
        "reg_id": None,
    }

    def _drop_handler(cmd: str, _client: _FakeSshClient) -> tuple[int, str, str]:
        if remote_box["drop_ssh"]:
            raise RuntimeError("SSH session dropped mid-launch")
        if cmd == "uname -sm":
            return 0, "Linux x86_64\n", ""
        if cmd.startswith("cat /proc/sys/kernel/random/boot_id"):
            return 0, "boot-drop-1\n", ""
        if "docker info --format" in cmd:
            return 0, "27.1.1|{}|runc\n", ""
        if "command -v uv" in cmd:
            return 0, "/usr/local/bin/uv\n", ""
        if "df -Pm ." in cmd:
            return 0, "64000\n", ""
        if "nvidia-smi" in cmd:
            return 1, "", ""
        if "in_use=(c.connect_ex" in cmd:
            return (0 if remote_box["container_id"] else 1), "", ""
        if "docker image inspect --format" in cmd:
            return 0, f"{img_id}|amd64|linux|{json.dumps([image_ref])}\n", ""
        if cmd.startswith("docker image inspect "):
            payload = [
                {
                    "Id": img_id,
                    "Architecture": "amd64",
                    "Config": {"Labels": {"io.yoao.plugin.manifest": manifest_json}},
                }
            ]
            return 0, json.dumps(payload) + "\n", ""
        if "docker inspect --format '{{.Id}}'" in cmd:
            if remote_box["container_id"]:
                return 0, str(remote_box["container_id"]) + "\n", ""
            return 1, "", "No such container"
        if "mkdir -p -m 0700" in cmd and "realpath" in cmd:
            return 0, "/home/ubuntu/.local/state/yoao-remote-plugins/drop-inst\n", ""
        if cmd.startswith("docker run -d "):
            remote_box["containers_started"] = int(remote_box["containers_started"]) + 1  # type: ignore[arg-type]
            remote_box["container_id"] = orphan_cid
            for token in cmd.split():
                clean = token.strip("'")
                if clean.startswith("io.yoao.plugin.installation="):
                    remote_box["inst_id"] = clean.split("=", 1)[1]
                elif clean.startswith("io.yoao.plugin.deploy_job="):
                    remote_box["job_id"] = clean.split("=", 1)[1]
                elif clean.startswith("io.yoao.plugin.registry="):
                    remote_box["reg_id"] = clean.split("=", 1)[1]
            remote_box["drop_ssh"] = True
            return 0, orphan_cid + "\n", ""
        if "docker inspect --format" in cmd and "io.yoao.plugin.installation" in cmd:
            if not remote_box["container_id"]:
                return 1, "", "No such container"
            return (
                0,
                f"{remote_box['container_id']}|{img_id}|true|{remote_box['inst_id']}\n",
                "",
            )
        if cmd.startswith("docker rm -f "):
            remote_box["container_id"] = None
            return 0, "removed\n", ""
        if cmd.startswith("rm -rf "):
            return 0, "", ""
        return 0, "", ""

    vault = EphemeralSshVault(default_ttl_seconds=60.0)
    runner = runner_mod.PluginDeployerRunner(
        deployment="local",
        api_url="http://127.0.0.1:8000",
        state_root=tmp_path / "runner-drop-state",
        allowed_image_hosts=["ghcr.io"],
        docker_network="yoao-plugins",
        allowed_ports=[18100],
        store=store,
        api_client=SimpleNamespace(plugins=plugins_api),
        api_token="runner-api-tok",
        runtime=MagicMock(),
        retirement_checker=lambda _id: None,
        ssh_credential_consumer=lambda cid, **kw: (
            vault.consume(cid, **kw).__dict__  # type: ignore[union-attr]
        ),
        ssh_client_factory=lambda **_kw: _FakeSshClient(_drop_handler),
        remote_endpoint_prober=lambda _h, _p, _t: (
            {"ready": True, "compute": {"effective_device": "cpu"}},
            {},
        ),
    )
    runner.write_heartbeat()

    c1 = vault.put(
        EphemeralSshCredential(auth_method="password", password="DropPass1!"),
        deployment="local",
        action="deploy_inference_ssh",
    )
    j1 = store.reserve(
        action="deploy_inference_ssh",
        payload={
            "catalog_id": "rapidocr",
            "name": "remote-drop-ocr",
            "ssh_host": "192.168.10.95",
            "ssh_port": 22,
            "ssh_username": "ubuntu",
            "expected_host_key_fingerprint": fp,
            "auth_method": "password",
            "ephemeral_credential_id": c1,
            "runtime_mode": "container",
            "image": image_ref,
            "host_port": 8015,
            "source_tier": "official",
        },
        requested_by_id=str(uuid.uuid4()),
        requested_by_role="super_admin",
        expected_deployment="local",
        expected_runner_id=runner.runner_id,
    )
    store.publish(j1["id"])
    failed_drop = runner.poll_once()
    assert failed_drop is not None
    assert failed_drop["status"] == "failed"
    assert failed_drop["requires_inspection"] is True
    assert remote_box["containers_started"] == 1
    assert remote_box["container_id"] == orphan_cid
    prepared_inst_id = str(remote_box["inst_id"])
    assert plugins_api.get(prepared_inst_id).installation.status == "prepared"
    assert ("cancel_prepared", prepared_inst_id) not in plugins_api.calls

    c_dup = vault.put(
        EphemeralSshCredential(auth_method="password", password="DropPass2!"),
        deployment="local",
        action="deploy_inference_ssh",
    )
    with pytest.raises(DeployerConflict):
        store.reserve(
            action="deploy_inference_ssh",
            payload={
                "catalog_id": "rapidocr",
                "name": "remote-drop-ocr",
                "ssh_host": "192.168.10.95",
                "ssh_port": 22,
                "ssh_username": "ubuntu",
                "expected_host_key_fingerprint": fp,
                "auth_method": "password",
                "ephemeral_credential_id": c_dup,
                "runtime_mode": "container",
                "image": image_ref,
                "host_port": 8015,
                "source_tier": "official",
            },
            requested_by_id=str(uuid.uuid4()),
            requested_by_role="super_admin",
            expected_deployment="local",
            expected_runner_id=runner.runner_id,
        )
    assert remote_box["containers_started"] == 1

    remote_box["drop_ssh"] = False
    runner.write_heartbeat()
    c_cleanup = vault.put(
        EphemeralSshCredential(auth_method="password", password="DropPass3!"),
        deployment="local",
        action="manage_inference_ssh",
        installation_id=prepared_inst_id,
    )
    j_cleanup = store.reserve(
        action="manage_inference_ssh",
        payload={
            "installation_id": prepared_inst_id,
            "expected_revision": 1,
            "reconcile_job_id": j1["id"],
            "ssh_host": "192.168.10.95",
            "ssh_port": 22,
            "ssh_username": "ubuntu",
            "expected_host_key_fingerprint": fp,
            "auth_method": "password",
            "ephemeral_credential_id": c_cleanup,
            "runtime_mode": "container",
            "operation": "uninstall",
        },
        requested_by_id=str(uuid.uuid4()),
        requested_by_role="super_admin",
        expected_deployment="local",
        expected_runner_id=runner.runner_id,
    )
    store.publish(j_cleanup["id"])
    cleaned = runner.poll_once()
    assert cleaned is not None and cleaned["status"] == "succeeded", cleaned
    assert remote_box["container_id"] is None
    assert ("cancel_prepared", prepared_inst_id) in plugins_api.calls
    assert ("quiesce", prepared_inst_id) not in plugins_api.calls
    assert ("retire", prepared_inst_id) not in plugins_api.calls
    assert store.read(f"{j1['id']}.json")["requires_inspection"] is False
    assert store.pending_inspection_jobs(deployment="local") == []


def test_ssh_preflight_uv_path_and_nonroot_container_user(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    ssh_mod = plugin_ssh_deployer
    seen_cmds: list[str] = []

    def fake_exec(client, cmd: str, *, timeout: float = 30.0):
        seen_cmds.append(cmd)
        if "uname -s" in cmd:
            return 0, "Linux\n", ""
        if "uname -m" in cmd:
            return 0, "x86_64\n", ""
        if "docker info" in cmd:
            return 0, "Server Version: 29.1.0\n", ""
        if "command -v uv" in cmd:
            assert "$HOME/.local/bin" in cmd
            return 0, "/home/ubuntu/.local/bin/uv\n", ""
        if "connect_ex" in cmd:
            return 1, "", ""
        if "python3 -c" in cmd:
            return 0, "3.12.4\n", ""
        if "df -Pm" in cmd:
            return 0, "50000\n", ""
        if "nvidia-smi" in cmd:
            return 1, "", "no gpu"
        if "docker inspect --format '{{.Id}}'" in cmd:
            return 1, "", "No such container"
        if "mkdir -p -m 0700" in cmd and "realpath" in cmd:
            return 0, "/home/ubuntu/.local/state/yoao-remote-plugins/inst-1\n", ""
        if cmd == "id -u && id -g":
            return 0, "1000\n1000\n", ""
        if "docker run -d" in cmd:
            assert "--user 1000:1000" in cmd
            return 0, "a" * 64 + "\n", ""
        if (
            "docker inspect --format '{{.Id}}|{{.Image}}|{{.State.Running}}|{{.State.StartedAt}}'"
            in cmd
        ):
            return 0, f"{'a' * 64}|sha256:{'b' * 64}|true|2026-12-19T00:00:00Z\n", ""
        return 0, "", ""

    monkeypatch.setattr(ssh_mod, "_exec_fixed", fake_exec)
    monkeypatch.setattr(ssh_mod, "_write_remote_private_file", lambda *a, **k: None)

    facts = ssh_mod.inspect_remote_host(object(), target_port=18900)
    assert facts.uv_available is True

    launched = ssh_mod.deploy_remote_container(
        object(),
        installation_id="inst-1",
        registry_id="inst-1",
        image_ref=f"ghcr.io/yoao-labs/yolo@sha256:{'c' * 64}",
        host_port=18900,
        container_port=8000,
        cpus=1,
        auth_token="tok-123",
        facts=facts,
    )
    assert launched["container_id"] == "a" * 64
    assert any("--user 1000:1000" in c for c in seen_cmds)


def test_ssh_docker_load_image_id_cache_reuse_zero_bytes(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    ssh_mod = plugin_ssh_deployer
    expected_id = f"sha256:{'d' * 64}"
    image_ref = f"127.0.0.1:41550/yoao/xh-pushonly@sha256:{'e' * 64}"
    seen_cmds: list[str] = []

    def fake_exec(client, cmd: str, *, timeout: float = 30.0):
        seen_cmds.append(cmd)
        if "uname -s" in cmd:
            return 0, "Linux\n", ""
        if "uname -m" in cmd:
            return 0, "x86_64\n", ""
        if "docker info" in cmd:
            return 0, "Server Version: 29.10.2\n", ""
        if "command -v uv" in cmd:
            return 0, "/home/tyjt/.local/bin/uv\n", ""
        if "connect_ex" in cmd:
            return 1, "", ""
        if "python3 -c" in cmd:
            return 0, "3.10.12\n", ""
        if "df -Pm" in cmd:
            return 0, "50000\n", ""
        if "nvidia-smi" in cmd:
            return 1, "", ""
        if "docker image inspect" in cmd and image_ref in cmd:
            return 1, "", "Error: No such image"
        if "docker image inspect" in cmd and expected_id in cmd:
            if ".Os" in cmd:
                return 0, f"{expected_id}|amd64|linux\n", ""
            return 0, f"{expected_id}|amd64|[]\n", ""
        return 0, "", ""

    monkeypatch.setattr(ssh_mod, "_exec_fixed", fake_exec)

    facts = ssh_mod.inspect_remote_host(
        object(),
        target_port=18900,
        image_ref=image_ref,
        expected_image_id=expected_id,
    )
    assert facts.remote_has_image is True
    assert facts.remote_image_id == expected_id

    transfer = ssh_mod.ensure_remote_image(
        object(),
        image_ref=image_ref,
        facts=facts,
        expected_arch="amd64",
        expected_image_id=expected_id,
    )
    assert transfer.strategy == "reused_existing"
    assert transfer.ssh_bytes_transferred == 0
    assert transfer.verified_image_id == expected_id
    assert transfer.image_target == expected_id
    assert not any("docker pull" in c for c in seen_cmds)


def test_ssh_update_carries_forward_identical_asset_approval(tmp_path: Path) -> None:
    from yoao_inference_contract.plugin_assets import (
        PluginAssetApprovalState,
        PluginAssetApprovalUpdate,
        PluginAssetDescriptor,
        PluginAssetSelection,
    )

    asset_sha = hashlib.sha256(b'{"files":[]}').hexdigest()
    old_id = str(uuid.uuid4())
    cand_id = str(uuid.uuid4())
    old_art = f"127.0.0.1:41550/yoao/xh-infer@sha256:{'1' * 64}"
    cand_art = f"127.0.0.1:41550/yoao/xh-infer@sha256:{'2' * 64}"
    prev_desc = PluginAssetDescriptor(
        schema_version=1,
        plugin_id="yoao.infer.xhdemo",
        plugin_version="1.0.0",
        artifact=old_art,
        asset_manifest_sha256=asset_sha,
        selections=[
            PluginAssetSelection(
                model_id="xh-detector", variants={}, asset_free=True, assets=[]
            )
        ],
    )
    prev_state = PluginAssetApprovalState.model_validate(
        {
            "revision": 1,
            "decision": {
                "expected_revision": 0,
                "expected_installation_revision": 3,
                "descriptor": prev_desc.model_dump(mode="json"),
                "descriptor_sha256": prev_desc.sha256(),
                "approved": [{"model_id": "xh-detector", "variants": {}}],
                "inventory": [],
                "container_id": "1" * 64,
                "image_id": f"sha256:{'a' * 64}",
            },
        }
    )

    recorded: list[tuple[str, PluginAssetApprovalUpdate]] = []

    class _FakePlugins:
        def asset_approval(self, inst_id: str) -> PluginAssetApprovalState:
            assert inst_id == old_id
            return prev_state

        def set_asset_approval(
            self, inst_id: str, upd: PluginAssetApprovalUpdate
        ) -> PluginAssetApprovalState:
            recorded.append((inst_id, upd))
            return prev_state

    class _FakeApiClient:
        plugins = _FakePlugins()

    class _FakeModel:
        id = "xh-detector"

    class _FakeManifest:
        plugin_id = "yoao.infer.xhdemo"
        version = "1.1.0"
        asset_manifest_sha256 = asset_sha
        models = [_FakeModel()]

    class _FakeInst:
        revision = 3
        manifest = _FakeManifest()

    class _FakeResp:
        installation = _FakeInst()

    class _FakeReporter:
        def log(self, *_a, **_k) -> None:
            pass

    runner = object.__new__(runner_mod.PluginDeployerRunner)
    runner.api_client = _FakeApiClient()
    carried = runner._carry_forward_ssh_candidate_asset_approval(
        previous_installation_id=old_id,
        candidate_installation_id=cand_id,
        candidate_resp=_FakeResp(),
        pinned_image=cand_art,
        container_id="2" * 64,
        image_id=f"sha256:{'b' * 64}",
        reporter=_FakeReporter(),
    )
    assert carried is True
    assert len(recorded) == 1
    target_id, upd = recorded[0]
    assert target_id == cand_id
    assert upd.container_id == "2" * 64
    assert upd.image_id == f"sha256:{'b' * 64}"
    assert upd.descriptor.plugin_version == "1.1.0"
    assert upd.descriptor.artifact == cand_art
    assert upd.descriptor.asset_manifest_sha256 == asset_sha
    assert upd.expected_installation_revision == 3
