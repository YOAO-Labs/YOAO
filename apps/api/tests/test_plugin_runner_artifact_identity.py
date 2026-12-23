"""Catalog identity must hold at the last local and SSH boundaries, even for no_change."""

from __future__ import annotations

import hashlib
import importlib.util
import json
import os
from pathlib import Path
import shlex
import shutil
import subprocess
import sys
from types import SimpleNamespace
from unittest.mock import MagicMock
from uuid import uuid4
import zipfile

import pytest
from yoao.container_runtime import LocalDockerRuntime
from yoao_inference_contract.plugin import PluginManifest


@pytest.fixture
def runner_module():
    source = (
        Path(__file__).resolve().parents[3] / "scripts/ops/plugin-deployer-runner.py"
    )
    spec = importlib.util.spec_from_file_location("plugin_runner_identity", source)
    assert spec and spec.loader
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


IMAGE = f"ghcr.io/yoao-labs/rapidocr@sha256:{'a' * 64}"
IMAGE_ID = f"sha256:{'b' * 64}"
URL = "https://plugins.example.org/rapidocr.zip"
LOCK = b"httpx==0.28.1\n"
ENTRY = ["python", "-m", "server", "--port", "8000"]
PLUGIN = "yoao.infer.rapidocr"


def _manifest(mode: str) -> dict:
    return {
        "manifest_schema": "yoao-extension-manifest/v1",
        "plugin_id": PLUGIN,
        "version": "1.0.0",
        "display_name": "RapidOCR",
        "publisher": "YOAO Labs",
        "license": "Apache-2.0",
        "protocol_version": "yoao-inference/v2",
        "execution_mode": mode,
        "entrypoint": ENTRY,
        "capabilities": ["inference"],
        "pools": {"default": {"cap": 1}},
        "resource": {"device": "cpu", "memory_mb": 512},
        "models": [
            {
                "id": "rapidocr-v4",
                "task": "ocr",
                "is_interactive": False,
                "supported_prompts": ["none"],
                "supported_inputs": ["full_image"],
                "supported_geometric_outputs": ["bbox"],
            }
        ],
        **(
            {"asset_manifest_sha256": "0" * 64}
            if mode == "container"
            else {"requires_python": ">=3.11"}
        ),
    }


def _layered_manifest(mode: str, **changes) -> dict:
    ext: dict = {
        "execution_mode": mode,
        "compute": {"device": "cpu", "gpu_memory_mb": 0},
        "pools": {"default": {"cap": 1}},
        "models": [
            {
                "id": "rapidocr-v4",
                "task": "ocr",
                "is_interactive": False,
                "supported_prompts": ["none"],
                "supported_inputs": ["full_image"],
                "supported_geometric_outputs": ["bbox"],
            }
        ],
    }
    if mode == "container":
        ext["asset_manifest_sha256"] = "0" * 64
    doc: dict = {
        "manifest_schema": "yoao-extension-manifest/v1",
        "extension_point": "inference",
        "plugin_id": PLUGIN,
        "version": "1.0.0",
        "display_name": "RapidOCR",
        "publisher": "YOAO Labs",
        "license": "Apache-2.0",
        "protocol_version": "yoao-inference/v2",
        "entrypoint": ENTRY,
        "capabilities": ["inference"],
        "resource": {"memory_mb": 512},
        "extension": ext,
    }
    if mode == "uv_venv":
        doc["requires_python"] = ">=3.11"
    for key, value in changes.items():
        if key == "execution_mode":
            doc["extension"]["execution_mode"] = value
            if value == "container":
                doc["extension"]["asset_manifest_sha256"] = "0" * 64
        else:
            doc[key] = value
    return doc


def _proof(mode: str, arch: str) -> dict:
    return {
        "catalog_id": "rapidocr",
        "source_repo": "YOAO-Labs/YOAO-Plugins",
        "commit_sha": "d" * 40,
        "content_hash": "e" * 64,
        "expected_plugin_ids": [PLUGIN],
        "expected_version": "1.0.0",
        "expected_target_os": "linux",
        "expected_target_device": "cpu",
        "expected_target_arch": arch,
        "expected_execution_mode": mode,
        "expected_entrypoint": ENTRY,
    }


@pytest.fixture(params=["local", "ssh"])
def deployment(request, runner_module, tmp_path: Path, monkeypatch):
    import plugin_ssh_deployer as ssh

    remote = request.param == "ssh"
    archive_cache = tmp_path / "state/artifact-cache/uv-packages"
    remote_cache = tmp_path / "remote"
    remote_cache.mkdir()
    arch = "arm64" if remote else "amd64"
    plugins = MagicMock()
    plugins.prepare.side_effect = lambda *a, **kw: pytest.fail(
        "unverified plugin prepared"
    )
    plugins.disable.side_effect = lambda *a, **kw: pytest.fail(
        "old installation disabled"
    )
    plugins.retire.side_effect = lambda *a, **kw: pytest.fail(
        "old installation retired"
    )
    client = MagicMock()
    client.open_sftp.return_value.put.side_effect = shutil.copyfile
    client.open_sftp.return_value.posix_rename.side_effect = os.replace
    runtime = LocalDockerRuntime()
    remote_commands = []
    image = {
        "Id": IMAGE_ID,
        "Architecture": arch,
        "Os": "linux",
        "RepoDigests": [IMAGE],
        "Config": {
            "Labels": {
                "io.yoao.plugin.manifest": json.dumps(_layered_manifest("container"))
            }
        },
    }
    monkeypatch.setattr(runtime, "_run", lambda *args: json.dumps(image))
    runner = runner_module.PluginDeployerRunner(
        deployment="test",
        api_url="http://127.0.0.1:8000",
        transport=MagicMock(),
        state_root=tmp_path / "state",
        allowed_image_hosts=["ghcr.io"],
        docker_network="yoao-plugins",
        allowed_ports=[18100, 18101],
        runtime=runtime,
        api_client=SimpleNamespace(plugins=plugins),
        allowed_build_roots=[str(tmp_path)],
        ssh_credential_consumer=lambda nid, **kw: {
            "auth_method": "private_key",
            "remote_node_id": nid,
            "ssh_private_key": "node-key",
        },
        ssh_client_factory=lambda **kw: client,
        in_flight_checker=lambda _: {"in_flight_jobs": 0},
    )
    runner.host_os, runner.host_arch, runner.python_version = "linux", "amd64", "3.11.4"
    archive_cache.mkdir(parents=True, exist_ok=True)
    facts = ssh.RemoteHostFacts(
        arch="aarch64",
        python_version="3.12.3",
        docker_available=True,
        uv_available=True,
        free_disk_mb=4096,
        gpus=[],
        port_in_use=False,
        remote_has_image=True,
    )
    monkeypatch.setattr(ssh, "inspect_remote_host", lambda *a, **kw: facts)
    monkeypatch.setattr(
        ssh, "probe_remote_platform", lambda _: ("linux", "aarch64", "3.12.3")
    )

    def verify(client, *, installation_id, runtime_mode, **kwargs):
        assert installation_id == inst_id
        assert runtime_mode == receipt["execution_mode"]
        return {"ok": True}

    def execute(_client, cmd, **kwargs):
        remote_commands.append(cmd)
        if cmd.startswith("docker image inspect --format"):
            return (
                0,
                f"{image['Id']}|{image['Architecture']}|linux|{json.dumps(image['RepoDigests'])}",
                "",
            )
        if cmd.startswith("docker image inspect "):
            return 0, json.dumps([image]), ""
        if cmd.startswith("mkdir -p -m 0700") and "plugins/packages" in cmd:
            return 0, str(remote_cache), ""
        if "sha256sum" in cmd:
            return 1, "", ""
        argv = shlex.split(cmd)
        if argv[0] != "python3" or "-c" not in argv:
            pytest.fail(f"unexpected remote action {cmd}")
        result = subprocess.run(
            [sys.executable, *argv[1:]], capture_output=True, text=True
        )
        return result.returncode, result.stdout, result.stderr

    monkeypatch.setattr(ssh, "verify_remote_instance_identity", verify)
    monkeypatch.setattr(ssh, "_exec_fixed", execute)
    monkeypatch.setattr(
        "httpx.Client.stream", lambda *a, **kw: pytest.fail("unverified download")
    )
    monkeypatch.setattr(
        "yoao._plugin_uv.ensure_isolated_venv",
        lambda *a, **kw: pytest.fail("installer invoked"),
    )
    monkeypatch.setattr(
        ssh,
        "deploy_remote_uv",
        lambda *a, **kw: pytest.fail("remote installer invoked"),
    )
    monkeypatch.setattr(
        runner,
        "_stop_uv_inference",
        lambda *a, **kw: pytest.fail("old process stopped"),
    )
    inst_id = str(uuid4())
    receipt_path = runner.state_root / inst_id / "receipt.json"
    receipt_path.parent.mkdir(mode=0o700)
    target = {
        "remote_node_id": str(uuid4()),
        "ssh_host": "example.org",
        "ssh_username": "runner",
        "ssh_port": 22,
        "expected_host_key_fingerprint": f"SHA256:{'a' * 43}",
    }
    payload = {
        "installation_id": inst_id,
        "expected_revision": 1,
        "catalog_verified_official": True,
        "source_tier": "official",
        "host_port": 18100,
        "cpus": 2,
        "name": "RapidOCR",
        "cutover_strategy": "drain_and_replace",
        "confirm_interruption": True,
        "remote_node_id": target["remote_node_id"],
        **target,
    }
    receipt = {
        "installation_id": inst_id,
        "phase": "active",
        "host_port": 18100,
        "resource": {"logical_device": "cpu"},
        "ssh_target": target,
        "delivery_mode": request.param,
        "image": IMAGE,
        "launch": {"image_id": IMAGE_ID},
        "config": {
            "name": "RapidOCR",
            "url": "http://127.0.0.1:18100",
            "host_port": 18100,
            "network": "yoao-plugins",
            "cpus": 2,
            "image_hosts": ["ghcr.io"],
            "manifest": {**_manifest("container"), "artifact": IMAGE},
        },
    }
    cache = remote_cache if remote else archive_cache

    def invoke(mode, *, install=False):
        payload["runtime_mode"] = receipt["execution_mode"] = mode
        receipt_path.write_text(json.dumps(receipt))
        raw = _manifest(mode)
        raw.pop("requires_python", None)
        if mode == "uv_venv":
            raw["lockfile_sha256"] = receipt["lockfile_sha256"]
        else:
            raw["artifact"] = IMAGE
        current = PluginManifest.model_validate(raw)
        plugins.get.return_value = SimpleNamespace(
            installation=SimpleNamespace(
                manifest=current,
                revision=1,
                status="active",
            )
        )
        job = {"id": str(uuid4()), "payload": payload}
        if not install:
            return runner._update_inference_plugin(job, MagicMock())
        if remote:
            return runner._deploy_inference_ssh(job, MagicMock())
        method = (
            runner._deploy_inference_uv
            if mode == "uv_venv"
            else runner._deploy_inference_container
        )
        return method(job, MagicMock())

    def prepare_uv(**changes):
        archive = tmp_path / "candidate.zip"
        with zipfile.ZipFile(archive, "w") as zf:
            zf.writestr(
                "plugin/manifest.json",
                json.dumps(_layered_manifest("uv_venv", **changes)),
            )
            zf.writestr("plugin/requirements.lock", LOCK)
            zf.writestr("plugin/server.py", "import model\n")
            zf.writestr("plugin/model.py", "VERSION = 1\n")
        digest = hashlib.sha256(archive.read_bytes()).hexdigest()
        archive.rename(archive_cache / f"{digest}.archive")
        payload["catalog_expected_identity"] = {
            **_proof("uv_venv", arch),
            "expected_python_version": ">=3.11",
            "expected_lockfile_sha256": hashlib.sha256(LOCK).hexdigest(),
            "expected_package_url": URL,
            "expected_package_sha256": digest,
        }
        payload.update(
            package_url=URL,
            package_sha256=digest,
            candidate_package_url=URL,
            candidate_package_sha256=digest,
        )
        receipt.update(
            package_sha256=digest,
            lockfile_sha256=hashlib.sha256(LOCK).hexdigest(),
            entrypoint_sha256=hashlib.sha256(
                json.dumps(ENTRY, separators=(",", ":")).encode()
            ).hexdigest(),
            package_path=str(cache / f"{digest}.unpacked"),
            package_dir=str(cache / f"{digest}.unpacked"),
        )
        return digest

    return SimpleNamespace(
        remote=remote,
        arch=arch,
        payload=payload,
        receipt=receipt,
        image=image,
        cache=cache,
        error=runner_module.DeployerRunnerError,
        invoke=invoke,
        prepare_uv=prepare_uv,
        commands=remote_commands,
        runner=runner,
    )


@pytest.mark.parametrize("install", [False, True])
@pytest.mark.parametrize(
    "changes",
    [
        {"version": "2.0.0"},
        {"plugin_id": "wrong-plugin"},
        {"execution_mode": "container"},
        {"requires_python": ">=3.10"},
        {"entrypoint": ["python", "-m", "other"]},
    ],
)
def test_rejects_uv_manifest_before_install_or_stop(deployment, install, changes):
    deployment.prepare_uv(**changes)
    with pytest.raises(deployment.error):
        deployment.invoke("uv_venv", install=install)


def test_rejects_substitution_even_for_cached_uv_bytes(deployment):
    digest = deployment.prepare_uv()
    payload = deployment.payload
    payload["candidate_package_url"] = "https://untrusted.example.org/repacked.zip"
    with pytest.raises(deployment.error):
        deployment.invoke("uv_venv")
    payload["candidate_package_url"] = URL
    payload["candidate_package_sha256"] = "0" * 64
    with pytest.raises(deployment.error):
        deployment.invoke("uv_venv")
    payload["candidate_package_sha256"] = digest
    payload["catalog_expected_identity"].pop("expected_lockfile_sha256")
    with pytest.raises(deployment.error):
        deployment.invoke("uv_venv")
    assert not deployment.commands


def test_uv_no_change_requires_verified_archive_and_unmodified_extraction(deployment):
    digest = deployment.prepare_uv()
    result = deployment.invoke("uv_venv")
    assert result["outcome"] == "no_change" and result["package_sha256"] == digest
    if deployment.remote:
        (target,) = deployment.runner.discover_owned_ssh_targets()
        assert (target["host_os"], target["host_arch"], target["python_version"]) == (
            "linux",
            "arm64",
            "3.12.3",
        )
    unpacked = deployment.cache / f"{digest}.unpacked"
    (unpacked / "model.py").write_text("VERSION = 2\n")
    with pytest.raises(deployment.error):
        deployment.invoke("uv_venv")
    (unpacked / "model.py").write_text("VERSION = 1\n")
    local_archive = (
        deployment.runner.state_root
        / "artifact-cache/uv-packages"
        / f"{digest}.archive"
    )
    local_archive.write_bytes(b"replaced archive")
    with pytest.raises(deployment.error):
        deployment.invoke("uv_venv")


def test_controlled_path_cannot_change_plugin_or_inherit_catalog_proof(deployment):
    deployment.prepare_uv()
    path = deployment.cache / "manual"
    path.mkdir()
    (path / "requirements.lock").write_bytes(LOCK)
    (path / "manifest.json").write_text(
        json.dumps(_layered_manifest("uv_venv", plugin_id="different"))
    )
    deployment.payload.update(
        candidate_package_path=str(path),
        candidate_package_url=None,
        candidate_package_sha256=None,
    )
    with pytest.raises(deployment.error, match="来源"):
        deployment.invoke("uv_venv")
    deployment.payload.update(
        catalog_verified_official=False,
        catalog_expected_identity={
            "expected_plugin_ids": [PLUGIN],
            "expected_execution_mode": "uv_venv",
            "expected_target_device": "cpu",
        },
    )
    with pytest.raises(deployment.error, match="plugin_id"):
        deployment.invoke("uv_venv")


def test_identical_uv_lock_entrypoint_and_version_do_not_skip_a_new_package(deployment):
    deployment.prepare_uv()
    deployment.receipt["package_sha256"] = "9" * 64
    deployment.payload["confirm_interruption"] = False
    with pytest.raises(deployment.error, match="confirm_interruption"):
        deployment.invoke("uv_venv")


@pytest.mark.parametrize("install", [False, True])
def test_same_oci_digest_still_checks_host_and_image_and_manifest(deployment, install):
    proof = {**_proof("container", deployment.arch), "expected_image": IMAGE}
    deployment.payload.update(
        image=IMAGE, candidate_image=IMAGE, catalog_expected_identity=proof
    )
    if not install:
        assert deployment.invoke("container")["outcome"] == "no_change"
    proof["expected_target_arch"] = "amd64" if deployment.remote else "arm64"
    with pytest.raises(deployment.error):
        deployment.invoke("container", install=install)
    deployment.image["Architecture"] = proof["expected_target_arch"]
    proof["expected_target_arch"] = deployment.arch
    with pytest.raises(deployment.error):
        deployment.invoke("container", install=install)
    deployment.image["Architecture"] = deployment.arch
    proof["expected_version"] = "2.0.0"
    with pytest.raises(deployment.error):
        deployment.invoke("container", install=install)
    proof["expected_version"] = "1.0.0"
    proof["expected_image"] = IMAGE.replace("rapidocr@", "other@")
    with pytest.raises(deployment.error):
        deployment.invoke("container", install=install)


@pytest.mark.parametrize("deployment", ["ssh"], indirect=True)
def test_ssh_chooses_fresh_remote_facts_and_requires_repo_digest(deployment):
    relay_image = IMAGE.replace("a" * 64, "f" * 64)
    deployment.payload.update(
        image=relay_image,
        catalog_expected_identities=[
            {**_proof("container", "amd64"), "expected_image": relay_image},
            {**_proof("container", "arm64"), "expected_image": IMAGE},
        ],
    )
    deployment.image["RepoDigests"] = [IMAGE.replace("rapidocr@", "different@")]
    with pytest.raises(deployment.error, match="摘要"):
        deployment.invoke("container", install=True)
    assert any(IMAGE in cmd for cmd in deployment.commands)
    assert all(relay_image not in cmd for cmd in deployment.commands)
