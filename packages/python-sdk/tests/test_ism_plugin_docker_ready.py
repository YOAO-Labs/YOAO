"""ISM-04 regression test for SDK Docker.wait_ready rejecting /health ready:false."""

from __future__ import annotations

from pathlib import Path
from types import SimpleNamespace

import httpx

from yoao._plugin_docker import ContainerConfig, Docker
from yoao.container_runtime import ContainerStateInfo


def test_wait_ready_keeps_polling_while_health_reports_ready_false(
    monkeypatch, tmp_path: Path
):
    responses = iter(
        [
            httpx.Response(200, json={"status": "starting", "ready": False}),
            httpx.Response(200, json={"status": "starting", "ready": False}),
            httpx.Response(200, json={"status": "ok", "ready": True}),
        ]
    )
    calls = {"count": 0}

    class _FakeClient:
        def __init__(self, **kwargs):
            pass

        def __enter__(self):
            return self

        def __exit__(self, *args):
            return False

        def get(self, url: str):
            calls["count"] += 1
            return next(responses)

    class _FakeRuntime:
        def inspect_container(self, *, container_id: str):
            return SimpleNamespace(
                state=ContainerStateInfo(
                    running=True,
                    restarting=False,
                    paused=False,
                    dead=False,
                    started_at="2026-01-01T00:00:00Z",
                    finished_at="",
                ),
            )

    monkeypatch.setattr("yoao._plugin_docker.httpx.Client", _FakeClient)
    monkeypatch.setattr("yoao._plugin_docker.time.sleep", lambda _s: None)

    cfg = ContainerConfig(
        name="yoao-plugin-test",
        installation_id="inst-1",
        owner_hash="a" * 64,
        image="example.test/plugin@sha256:" + "b" * 64,
        entrypoint=("plugin-serve", "--port", "8000"),
        gpu_uuid=None,
        network="yoao-net",
        host_port=18080,
        container_port=8000,
        memory_mb=512,
        cpus=1.0,
        env_file=tmp_path / "env",
        data_dir=tmp_path / "data",
        data_target="/var/lib/yoao-plugin",
    )
    Docker(runtime=_FakeRuntime()).wait_ready(cfg, "c" * 64)
    assert calls["count"] == 3
