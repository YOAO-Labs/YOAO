"""PR1 tests: persistent deploy node identity, desired_state/intent_revision, and host_boot_id capture."""

from __future__ import annotations

import hashlib
import json
from uuid import uuid4

import httpx
import pytest
from sqlalchemy import event, text
from sqlalchemy.ext.asyncio import AsyncEngine, AsyncSession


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

pytestmark = pytest.mark.asyncio


def _cpu_manifest() -> PluginManifest:
    return PluginManifest.model_validate(
        {
            "plugin_id": "test-detect-cpu",
            "version": "1.0.0",
            "publisher": "yoao",
            "license": "MIT",
            "artifact": "registry.example/test-detect@sha256:" + "a" * 64,
            "sdk_compatibility": ">=1",
            "entrypoint": ["python3", "-m", "plugin"],
            "capabilities": ["inference", "detection"],
            "models": [
                {
                    "id": "detect",
                    "task": "detect",
                    "is_interactive": False,
                    "supported_prompts": ["none"],
                    "supported_inputs": ["full_image"],
                    "supported_geometric_outputs": ["bbox"],
                }
            ],
            "pools": {"models": {"cap": 1}},
            "resource": {"device": "cpu", "memory_mb": 512, "gpu_memory_mb": 0},
            "asset_manifest_sha256": "b" * 64,
            "allowed_asset_sources": ["https://example.com"],
            "managed_model_compatibility": [],
        }
    )


def test_controlled_path_cannot_change_plugin_or_inherit_catalog_proof(deployment):
    deployment.prepare_uv()
    path = deployment.cache / "manual"
    path.mkdir()
    (path / "requirements.lock").write_bytes(LOCK)
    (path / "manifest.json").write_text(
        json.dumps(_layered_manifest("uv_venv", plugin_id="different"))
    )
    _, admin_token = super_admin
    admin_headers = {"Authorization": f"Bearer {admin_token}"}

    pair_resp = await httpx_client.post(
        "/api/v1/admin/plugin-deployments/nodes/pair",
        headers=admin_headers,
        json={
            "deployment": "gpu-node-alpha",
            "hostname": "alpha-host",
            "endpoint_host": "127.0.0.1",
        },
    )
    assert pair_resp.status_code == 200, pair_resp.text
    paired = pair_resp.json()
    node_id = paired["node_id"]
    token_1 = paired["token"]
    assert paired["deployment"] == "gpu-node-alpha"
    assert paired["status"] == "active"
    assert len(token_1) >= 32

    list_resp = await httpx_client.get(
        "/api/v1/admin/plugin-deployments/nodes", headers=admin_headers
    )
    assert list_resp.status_code == 200
    listed = list_resp.json()
    matched = [item for item in listed if item["node_id"] == node_id]
    assert len(matched) == 1
    assert "token" not in matched[0]
    assert "token_sha256" not in matched[0]

    current_boot = read_host_boot_id() or str(uuid4())
    hb_body = {
        "deployment": "gpu-node-alpha",
        "node_id": node_id,
        "runner_id": "session-1",
        "runner_session_id": "session-1",
        "host_boot_id": current_boot,
        "endpoint_host": "127.0.0.1",
        "hostname": "alpha-host",
        "allowed_image_hosts": ["127.0.0.1:5050"],
        "docker_network": "yoao-plugins",
        "allowed_ports": [18101, 18102],
        "available_gpus": [],
        "owned_installations": [],
        "observed_containers": [],
    }
    ok_hb = await httpx_client.post(
        "/api/v1/admin/plugin-deployments/runners/heartbeat",
        headers={"Authorization": f"Bearer {token_1}"},
        json=hb_body,
    )
    assert ok_hb.status_code == 200, ok_hb.text
    assert ok_hb.json()["node_id"] == node_id
    assert ok_hb.json()["runner_session_id"] == "session-1"

    wrong_dep = await httpx_client.post(
        "/api/v1/admin/plugin-deployments/runners/heartbeat",
        headers={"Authorization": f"Bearer {token_1}"},
        json={**hb_body, "deployment": "gpu-node-beta"},
    )
    assert wrong_dep.status_code == 403
    assert (
        wrong_dep.json()["detail"]["error_code"]
        == "plugin_deployer_node_deployment_mismatch"
    )

    wrong_node = await httpx_client.post(
        "/api/v1/admin/plugin-deployments/runners/heartbeat",
        headers={"Authorization": f"Bearer {token_1}"},
        json={**hb_body, "node_id": str(uuid4())},
    )
    assert wrong_node.status_code == 403
    assert (
        wrong_node.json()["detail"]["error_code"]
        == "plugin_deployer_node_identity_mismatch"
    )

    legacy_claim = await httpx_client.post(
        "/api/v1/admin/plugin-deployments/runners/heartbeat",
        headers={"Authorization": f"Bearer {settings.plugin_deployer_runner_token}"},
        json=hb_body,
    )
    assert legacy_claim.status_code == 403
    assert (
        legacy_claim.json()["detail"]["error_code"]
        == "plugin_deployer_node_identity_unverified"
    )

    forged = await httpx_client.post(
        "/api/v1/admin/plugin-deployments/runners/heartbeat",
        headers={"Authorization": "Bearer forged-token-" + "z" * 40},
        json=hb_body,
    )
    assert forged.status_code == 401

    rotate_resp = await httpx_client.post(
        "/api/v1/admin/plugin-deployments/nodes/pair",
        headers=admin_headers,
        json={"deployment": "gpu-node-alpha"},
    )
    assert rotate_resp.status_code == 200
    rotated = rotate_resp.json()
    assert rotated["node_id"] == node_id
    assert rotated["token"] != token_1

    old_after_rotate = await httpx_client.post(
        "/api/v1/admin/plugin-deployments/runners/heartbeat",
        headers={"Authorization": f"Bearer {token_1}"},
        json=hb_body,
    )
    assert old_after_rotate.status_code == 401

    revoke_resp = await httpx_client.post(
        f"/api/v1/admin/plugin-deployments/nodes/{node_id}/revoke",
        headers=admin_headers,
    )
    assert revoke_resp.status_code == 200
    assert revoke_resp.json()["status"] == "revoked"
    after_revoke = await httpx_client.post(
        "/api/v1/admin/plugin-deployments/runners/heartbeat",
        headers={"Authorization": f"Bearer {rotated['token']}"},
        json=hb_body,
    )
    assert after_revoke.status_code == 401


async def test_desired_state_intent_revision_and_host_boot_id_persistence(
    db_session: AsyncSession,
):
    topology = InferenceTopologyData(db_session)
    node_id = uuid4()
    token_sha = hashlib.sha256(b"node-secret-for-intent-test").hexdigest()
    await topology.register_plugin_deploy_node(
        node_id=node_id,
        deployment="local-intent-node",
        token_sha256=token_sha,
    )

    inst_id = uuid4()
    prep = PreparePluginInstallation(
        installation_id=inst_id,
        name="Intent Test Plugin",
        url=f"http://127.0.0.1:18199/{inst_id.hex[:8]}",
        auth_token="s" * 48,
        manifest=_cpu_manifest(),
        resource=PluginResourceBinding(logical_device="cpu"),
    )
    prepared = await topology.prepare_plugin_installation(prep)
    assert prepared.installation.status == "prepared"
    assert prepared.installation.desired_state == "stopped"
    assert prepared.installation.intent_revision == 1
    assert prepared.installation.owner_node_id is None

    host_boot = read_host_boot_id() or str(uuid4())
    launch_receipt = {
        "installation_id": str(inst_id),
        "registry_id": str(inst_id),
        "artifact": prep.manifest.artifact,
        "image_id": "sha256:" + "1" * 64,
        "container_id": "2" * 64,
        "resource": prep.resource.model_dump(mode="json"),
        "host_boot_id": host_boot,
    }
    recorded = await topology.command_plugin_installation(
        inst_id, prepared.installation.revision, "record_launch", launch_receipt
    )
    assert recorded.installation.revision == 2

    activated = await topology.command_plugin_installation(
        inst_id,
        recorded.installation.revision,
        "activate",
        {
            **launch_receipt,
            "endpoint": prep.url,
            "boot_id": "plugin-boot-1",
            "control_epoch": None,
            "owner_node_id": str(node_id),
        },
    )
    assert activated.installation.status == "active"
    assert activated.installation.desired_state == "running"
    assert activated.installation.intent_revision == 2
    assert activated.installation.owner_node_id == node_id

    evidence = await topology.get_plugin_installation_evidence(inst_id)
    assert evidence is not None
    assert evidence["launch"]["host_boot_id"] == host_boot
    assert evidence["activation"]["host_boot_id"] == host_boot

    disabled_keep = await topology.command_plugin_installation(
        inst_id, activated.installation.revision, "disable"
    )
    assert disabled_keep.installation.status == "disabled"
    assert disabled_keep.installation.desired_state == "running"
    assert disabled_keep.installation.intent_revision == 2

    stopped_intent = await topology.command_plugin_installation(
        inst_id,
        disabled_keep.installation.revision,
        "set_desired_state",
        {"desired_state": "stopped", "expected_intent_revision": 2},
    )
    assert stopped_intent.installation.status == "disabled"
    assert stopped_intent.installation.revision == disabled_keep.installation.revision
    assert stopped_intent.installation.desired_state == "stopped"
    assert stopped_intent.installation.intent_revision == 3

    with pytest.raises(ValueError):
        await topology.command_plugin_installation(
            inst_id,
            stopped_intent.installation.revision,
            "set_desired_state",
            {"desired_state": "running", "expected_intent_revision": 2},
        )


async def test_heartbeat_payload_size_and_constant_query_bound_for_32_instances(
    httpx_client: httpx.AsyncClient,
    test_engine: AsyncEngine,
    super_admin,
    monkeypatch,
    tmp_path,
):
    monkeypatch.setattr(
        settings, "plugin_deploy_operations_dir", str(tmp_path / "ops-perf")
    )
    _, admin_token = super_admin
    admin_headers = {"Authorization": f"Bearer {admin_token}"}
    pair_resp = await httpx_client.post(
        "/api/v1/admin/plugin-deployments/nodes/pair",
        headers=admin_headers,
        json={"deployment": "perf-node"},
    )
    assert pair_resp.status_code == 200
    paired = pair_resp.json()
    node_headers = {"Authorization": f"Bearer {paired['token']}"}

    boot_prev = str(uuid4())
    boot_curr = read_host_boot_id() or str(uuid4())
    owned_ids = [str(uuid4()) for _ in range(32)]
    observed = [
        {
            "installation_id": inst_id,
            "container_id": f"{idx:064x}",
            "image_id": f"sha256:{idx:064x}",
            "running": False,
            "status": "exited",
            "exit_code": 255,
            "started_at": "2026-12-22T01:00:00Z",
            "finished_at": "2026-12-22T02:00:00Z",
            "recorded_host_boot_id": boot_prev,
            "current_host_boot_id": boot_curr,
            "host_boot_changed": True,
            "driver_version": "570.124.06",
            "has_live_pids": False,
        }
        for idx, inst_id in enumerate(owned_ids, start=1)
    ]
    payload = {
        "deployment": "perf-node",
        "node_id": paired["node_id"],
        "runner_id": "perf-session-1",
        "runner_session_id": "perf-session-1",
        "host_boot_id": boot_curr,
        "endpoint_host": "127.0.0.1",
        "hostname": "perf-host",
        "allowed_image_hosts": ["127.0.0.1:5050"],
        "docker_network": "yoao-plugins",
        "allowed_ports": list(range(18100, 18140)),
        "available_gpus": [],
        "owned_installations": owned_ids,
        "observed_containers": observed,
    }
    raw_bytes = len(json.dumps(payload, separators=(",", ":")).encode("utf-8"))
    assert raw_bytes < 64 * 1024, f"Heartbeat payload {raw_bytes} bytes exceeded 64 KiB"

    queries: list[str] = []

    def _on_execute(_conn, _cursor, statement, _params, _ctx, _executemany):
        queries.append(statement)

    event.listen(test_engine.sync_engine, "before_cursor_execute", _on_execute)
    try:
        r = await httpx_client.post(
            "/api/v1/admin/plugin-deployments/runners/heartbeat",
            headers=node_headers,
            json=payload,
        )
    finally:
        event.remove(test_engine.sync_engine, "before_cursor_execute", _on_execute)

    assert r.status_code == 200
    assert r.json()["enqueued_recovery_jobs"] == []
    assert len(queries) <= 4, (
        f"Expected O(1) SQL queries for 32 instances, got {len(queries)}"
    )
