"""Catalog identity must hold at the last local and SSH boundaries, even for no_change."""

from __future__ import annotations

import hashlib
import importlib.util
import json
from pathlib import Path
import shutil
from types import SimpleNamespace
from unittest.mock import MagicMock
from uuid import uuid4

import pytest
from yoao import _plugin_uv as uv
from yoao.container_runtime import LocalDockerRuntime
from yoao.contracts.inference.plugin import PluginManifest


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
GIT = {
    "repo": "YOAO-Labs/YOAO-Plugins",
    "ref": "main",
    "subdir": "plugins/inference/rapidocr",
    "commit_sha": "d" * 40,
}
PROJECT = """[project]
name = "rapidocr"
version = "1.0.0"
requires-python = ">=3.13"
dependencies = []
"""
LOCK = b"""version = 1
revision = 3
requires-python = ">=3.13"

[[package]]
name = "rapidocr"
version = "1.0.0"
source = { virtual = "." }
"""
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
        **({"asset_manifest_sha256": "0" * 64} if mode == "container" else {}),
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
    workspace = tmp_path / "workspace"
    remote_root = tmp_path / "remote"
    remote_root.mkdir()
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
        pytest.fail(f"unexpected remote action {cmd}")

    monkeypatch.setattr(ssh, "verify_remote_instance_identity", verify)
    monkeypatch.setattr(ssh, "_exec_fixed", execute)
    staged = []

    def fetch(git_source, destination, *, allowed_git_hosts):
        assert git_source == uv.GitPluginSource(**GIT)
        assert "github.com" in allowed_git_hosts
        staged.append(destination)
        return uv.materialize_local_source_snapshot(
            workspace, destination, allowed_roots=[tmp_path]
        )

    def stage(
        _client,
        *,
        installation_id,
        git_source=None,
        local_source=None,
        allowed_git_hosts,
        allowed_build_roots,
        target,
    ):
        destination = remote_root / installation_id / "source"
        if git_source is not None:
            path, tree = fetch(
                uv.GitPluginSource(**git_source),
                destination,
                allowed_git_hosts=allowed_git_hosts,
            )
        else:
            staged.append(destination)
            path, tree = uv.materialize_local_source_snapshot(
                Path(local_source["path"]),
                destination,
                allowed_roots=allowed_build_roots,
                expected_source_tree_sha256=local_source["source_tree_sha256"],
            )
        return str(path), tree

    def inspect(_client, *, package_path, source_tier, target):
        path = Path(package_path)
        checked = uv.validate_uv_package_source(
            path,
            allowed_roots=[remote_root],
            target=target,
            source_tier=source_tier,
            allow_authorized_third_party=source_tier != "official",
        )
        return SimpleNamespace(
            package_path=package_path,
            manifest=checked.manifest,
            source_tree_sha256=uv.compute_source_tree_sha256(path),
            selected_extras=checked.selected_extras,
            system_dependencies=checked.system_dependencies,
            declared_execution_mode=checked.declared_execution_mode,
            entrypoint_sha256=checked.entrypoint_sha256,
            lockfile_sha256=checked.lockfile_sha256,
            python_requirement=checked.python_requirement,
        )

    monkeypatch.setattr(uv, "materialize_git_source_snapshot", fetch)
    monkeypatch.setattr(ssh, "stage_remote_uv_source_snapshot", stage)
    monkeypatch.setattr(ssh, "inspect_remote_uv_package", inspect)
    monkeypatch.setattr(
        ssh,
        "remove_remote_uv_snapshot",
        lambda _client, *, installation_id: shutil.rmtree(
            remote_root / installation_id
        ),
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
    monkeypatch.setattr(
        runner_module,
        "_resolve_fastest_pip_index_url",
        lambda: pytest.fail("mirror probed before source verification"),
    )
    installed = (remote_root / inst_id if remote else receipt_path.parent) / "source"

    def invoke(mode, *, install=False):
        payload["runtime_mode"] = receipt["execution_mode"] = mode
        receipt_path.write_text(json.dumps(receipt))
        raw = _manifest(mode)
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
        workspace.mkdir()
        doc = _layered_manifest("uv_venv", **changes)
        doc["extension"]["runtime_targets"] = [
            {
                "os": "linux",
                "arch": arch,
                "device": "cpu",
                "execution_mode": doc["extension"]["execution_mode"],
                "entrypoint": doc["entrypoint"],
            }
        ]
        (workspace / "manifest.json").write_text(json.dumps(doc))
        (workspace / "pyproject.toml").write_text(PROJECT)
        (workspace / "uv.lock").write_bytes(LOCK)
        (workspace / "server.py").write_text("import model\n")
        (workspace / "model.py").write_text("VERSION = 1\n")
        digest = uv.compute_source_tree_sha256(workspace)
        shutil.copytree(workspace, installed)
        payload["catalog_expected_identity"] = {
            **_proof("uv_venv", arch),
            "expected_python_version": ">=3.13",
            "expected_lockfile_sha256": hashlib.sha256(LOCK).hexdigest(),
            "expected_git_source": dict(GIT),
            "expected_source_tree_sha256": digest,
            "expected_extras": [],
            "permissions": ["inference"],
        }
        payload.update(git_source=dict(GIT), candidate_git_source=dict(GIT))
        receipt.update(
            source_kind="git_source",
            git_source=dict(GIT),
            source_tree_sha256=digest,
            source_tier="official",
            selected_extras=[],
            device="cpu",
            entrypoint=ENTRY,
            lockfile_sha256=hashlib.sha256(LOCK).hexdigest(),
            entrypoint_sha256=hashlib.sha256(
                json.dumps(ENTRY, separators=(",", ":")).encode()
            ).hexdigest(),
            lockfile_path=str(installed / "uv.lock"),
            package_path=str(installed),
            package_dir=str(installed),
            venv_path=str(installed.parent / "venv"),
        )
        return digest

    def approve_local():
        local = {
            "path": str(workspace),
            "source_tree_sha256": uv.compute_source_tree_sha256(workspace),
        }
        payload.update(
            git_source=None,
            candidate_git_source=None,
            local_source=local,
            candidate_local_source=local,
            source_tier="third_party",
            approved_source_snapshot=True,
            catalog_verified_official=False,
            catalog_expected_identity={
                "expected_plugin_ids": [PLUGIN],
                "expected_execution_mode": "uv_venv",
                "expected_target_device": "cpu",
            },
        )
        receipt.update(
            source_kind="local_source", local_source=local, source_tier="third_party"
        )
        receipt.pop("git_source")
        return local

    return SimpleNamespace(
        remote=remote,
        arch=arch,
        payload=payload,
        receipt=receipt,
        image=image,
        installed=installed,
        workspace=workspace,
        staged=staged,
        approve_local=approve_local,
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
        {"entrypoint": ["python", "-m", "other"]},
    ],
)
def test_rejects_uv_manifest_before_install_or_stop(deployment, install, changes):
    deployment.prepare_uv(**changes)
    with pytest.raises(deployment.error):
        deployment.invoke("uv_venv", install=install)


@pytest.mark.parametrize("install", [False, True])
@pytest.mark.parametrize(
    ("field", "value"),
    [
        ("expected_git_source", {**GIT, "subdir": "other"}),
        ("expected_source_tree_sha256", "a" * 64),
        ("expected_lockfile_sha256", "f" * 64),
        ("expected_target_arch", "riscv64"),
        ("expected_extras", ["cpu"]),
        ("expected_python_version", ">=3.12"),
        ("permissions", ["inference", "ocr"]),
    ],
)
def test_rejects_mismatched_snapshot_proof(deployment, install, field, value):
    deployment.prepare_uv()
    deployment.payload["catalog_expected_identity"][field] = value
    with pytest.raises(deployment.error):
        deployment.invoke("uv_venv", install=install)
    assert not any(path.exists() for path in deployment.staged)


def test_rejects_substitution_before_fetch(deployment):
    deployment.prepare_uv()
    deployment.payload["candidate_git_source"]["commit_sha"] = "0" * 40
    with pytest.raises(deployment.error):
        deployment.invoke("uv_venv")
    deployment.payload["candidate_git_source"] = dict(GIT)
    deployment.runner.allowed_git_hosts = ()
    with pytest.raises(deployment.error):
        deployment.invoke("uv_venv")
    assert not deployment.staged


def test_offline_mode_never_fetches_git(deployment):
    deployment.prepare_uv()
    deployment.payload["offline"] = True
    with pytest.raises(deployment.error, match="离线"):
        deployment.invoke("uv_venv", install=True)
    assert not deployment.staged


def test_nonofficial_git_update_is_bound_to_approved_tree(deployment):
    digest = deployment.prepare_uv()
    deployment.payload.update(
        source_tier="third_party",
        catalog_verified_official=False,
        approved_source_snapshot=True,
        catalog_expected_identity={
            "expected_plugin_ids": [PLUGIN],
            "expected_execution_mode": "uv_venv",
            "expected_target_device": "cpu",
        },
    )
    deployment.receipt["source_tier"] = "third_party"
    proof = deployment.payload["catalog_expected_identity"]
    with pytest.raises(deployment.error, match="摘要"):
        deployment.invoke("uv_venv")
    proof["expected_source_tree_sha256"] = "1" * 64
    with pytest.raises(deployment.error, match="摘要"):
        deployment.invoke("uv_venv")
    proof["expected_source_tree_sha256"] = digest
    assert deployment.invoke("uv_venv")["outcome"] == "no_change"


@pytest.mark.parametrize("deployment", ["local"], indirect=True)
@pytest.mark.parametrize("drift", ["source", "extras"])
def test_restart_rejects_drift_before_disabling_active_instance(deployment, drift):
    deployment.prepare_uv()
    deployment.invoke("uv_venv")
    if drift == "source":
        (deployment.installed / "model.py").write_text("VERSION = 2\n")
    else:
        deployment.receipt["selected_extras"] = ["cuda"]
    with pytest.raises(deployment.error, match="漂移"):
        deployment.runner._start_uv_inference(
            deployment.receipt["installation_id"],
            deployment.installed.parent,
            deployment.receipt,
            MagicMock(),
        )


def test_uv_no_change_requires_verified_source_and_unmodified_snapshot(deployment):
    digest = deployment.prepare_uv()
    result = deployment.invoke("uv_venv")
    assert result["outcome"] == "no_change"
    assert result["source_tree_sha256"] == digest
    assert result["git_source"] == GIT
    assert result["source_kind"] == "git_source"
    assert deployment.staged and not deployment.staged[-1].exists()
    if deployment.remote:
        (target,) = deployment.runner.discover_owned_ssh_targets()
        assert (target["host_os"], target["host_arch"], target["python_version"]) == (
            "linux",
            "arm64",
            "3.12.3",
        )
    (deployment.installed / "model.py").write_text("VERSION = 2\n")
    with pytest.raises(deployment.error, match="漂移"):
        deployment.invoke("uv_venv")
    assert not any(path.exists() for path in deployment.staged)


@pytest.mark.parametrize("install", [False, True])
def test_manual_source_requires_approval_and_exact_tree(deployment, install):
    deployment.prepare_uv()
    local = deployment.approve_local()
    deployment.payload["approved_source_snapshot"] = False
    with pytest.raises(deployment.error, match="授权"):
        deployment.invoke("uv_venv", install=install)
    deployment.payload["approved_source_snapshot"] = True
    local.pop("source_tree_sha256")
    with pytest.raises(deployment.error, match="摘要"):
        deployment.invoke("uv_venv", install=install)
    local["source_tree_sha256"] = "b" * 64
    with pytest.raises(deployment.error, match="摘要"):
        deployment.invoke("uv_venv", install=install)


def test_manual_candidate_cannot_change_plugin_or_inherit_catalog_proof(deployment):
    deployment.prepare_uv(plugin_id="different")
    deployment.payload.update(
        candidate_local_source={
            "path": str(deployment.workspace),
            "source_tree_sha256": deployment.receipt["source_tree_sha256"],
        },
        candidate_git_source=None,
    )
    with pytest.raises(deployment.error, match="来源"):
        deployment.invoke("uv_venv")
    deployment.approve_local()
    with pytest.raises(deployment.error, match="plugin_id"):
        deployment.invoke("uv_venv")


def test_changed_code_requires_update_despite_identical_version_lock_and_entrypoint(
    deployment,
):
    deployment.prepare_uv()
    (deployment.workspace / "model.py").write_text("VERSION = 2\n")
    deployment.payload["catalog_expected_identity"]["expected_source_tree_sha256"] = (
        uv.compute_source_tree_sha256(deployment.workspace)
    )
    deployment.payload["confirm_interruption"] = False
    with pytest.raises(deployment.error, match="confirm_interruption"):
        deployment.invoke("uv_venv")
    assert not any(path.exists() for path in deployment.staged)


def test_manual_local_no_change_rechecks_controlled_source(deployment):
    digest = deployment.prepare_uv()
    source = deployment.approve_local()
    result = deployment.invoke("uv_venv")
    assert result["outcome"] == "no_change"
    assert result["source_tree_sha256"] == digest
    assert result["local_source"] == source
    assert "git_source" not in result
    (deployment.workspace / "model.py").write_text("VERSION = 2\n")
    with pytest.raises(deployment.error, match="摘要"):
        deployment.invoke("uv_venv")


@pytest.mark.parametrize("deployment", ["ssh"], indirect=True)
def test_ssh_selects_uv_proof_by_remote_platform_not_worker_python(deployment):
    deployment.prepare_uv()
    proof = deployment.payload.pop("catalog_expected_identity")
    deployment.payload["catalog_expected_identities"] = [
        {**proof, "expected_target_arch": "amd64", "expected_extras": ["cuda"]},
        proof,
    ]
    assert deployment.invoke("uv_venv")["outcome"] == "no_change"
    deployment.payload["catalog_expected_identities"].append(proof)
    with pytest.raises(deployment.error, match="唯一"):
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
