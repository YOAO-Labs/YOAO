from __future__ import annotations

import asyncio
from pathlib import Path

from fastapi import HTTPException
import pytest
from pydantic import ValidationError

from app.api.v1 import admin_plugin_deployments as api
from app.services.plugin_deploy_operations import PluginDeployJobStore
from tests.plugin_catalog_fixtures import inference_source_files
from tests.test_plugin_deployments import _load_runner_module
from yoao._plugin_uv import compute_source_tree_sha256


@pytest.mark.asyncio
async def test_local_preview_and_update_check_hash_the_controlled_tree(
    tmp_path: Path, monkeypatch
):
    store = PluginDeployJobStore(tmp_path / "jobs")
    store.prepare()
    monkeypatch.setattr(api, "get_plugin_deploy_store", lambda: store)
    root = tmp_path / "inputs"
    source = root / "plugin"
    source.mkdir(parents=True)
    runner = _load_runner_module().PluginDeployerRunner(
        deployment="inspect-test",
        runner_id="runner-a",
        state_root=tmp_path / "state",
        store=store,
        api_url="http://127.0.0.1:8000",
        allowed_image_hosts=["ghcr.io"],
        docker_network="yoao-plugins",
        allowed_build_roots=[str(root)],
        allowed_ports=[18201],
        docker_prober=lambda: False,
        uv_prober=lambda: True,
        port_prober=lambda ports: [],
    )
    files = inference_source_files(
        "demo",
        "1.0.0",
        [
            {
                "execution_mode": "uv_venv",
                "device": "cpu",
                "arch": runner.host_arch,
                "os": runner.host_os,
                "entrypoint": ["python", "serve.py"],
            }
        ],
    )
    for name, content in files.items():
        (source / name).write_bytes(content)
    runner.write_heartbeat()
    data = api.InspectPluginSourceIn(
        expected_deployment=runner.deployment,
        expected_runner_id=runner.runner_id,
        device="cpu",
        local_source=api.LocalPluginLocationIn(path=str(source)),
    )
    pending = asyncio.create_task(
        api._inspect_source(data, None, requested_by_id="admin", role="super_admin")
    )
    await asyncio.sleep(0)
    runner.poll_once()
    inspected = await asyncio.wait_for(pending, 3)
    assert inspected.plugin_id == "demo"
    assert inspected.source_tree_sha256 == compute_source_tree_sha256(source)
    assert inspected.local_source.source_tree_sha256 == inspected.source_tree_sha256
    assert inspected.local_source.path == str(source)
    assert inspected.git_source is None
    assert not (source / ".venv").exists()

    (source / "serve.py").write_text(
        'raise RuntimeError("preview must not execute code")\n'
    )
    check = asyncio.create_task(
        api._check_tracked_source(
            None,
            source={"local_source": inspected.local_source.model_dump()},
            plugin_id="demo",
            device="cpu",
            node=store.heartbeat(runner.deployment),
            remote=False,
            ssh_target=None,
            checked_at="2026-12-28T12:00:00+00:00",
        )
    )
    await asyncio.sleep(0)
    runner.poll_once()
    candidate = await asyncio.wait_for(check, 3)
    assert candidate["upstream_version"] == inspected.version
    assert candidate["upstream_source_tree_sha256"] != inspected.source_tree_sha256
    assert candidate["upstream_local_source"][
        "source_tree_sha256"
    ] == compute_source_tree_sha256(source)
    assert candidate["upstream_git_source"] is None
    assert candidate["upstream_source_tier"] == "third_party"


@pytest.mark.asyncio
async def test_strict_preview_blocks_git_before_dispatch(monkeypatch):
    from app.services import plugin_egress_settings

    monkeypatch.setattr(
        plugin_egress_settings, "get_inference_security_profile", lambda: "strict"
    )
    data = api.InspectPluginSourceIn(
        expected_deployment="host",
        expected_runner_id="runner-a",
        device="cpu",
        git_source=api.InspectGitSourceIn(repo="org/repo", ref="main", subdir="plugin"),
    )
    with pytest.raises(HTTPException) as error:
        await api._inspect_source(
            data, None, requested_by_id="admin", role="super_admin"
        )
    assert error.value.status_code == 422
    with pytest.raises(ValidationError):
        api.LocalPluginSourceIn(path="/allowed/plugin")
