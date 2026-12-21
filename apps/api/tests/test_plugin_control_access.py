import json
from pathlib import Path
import stat
from unittest.mock import Mock

from fastapi import HTTPException
import httpx
import pytest
from yoao_protocol_v2.managed_credential import CredentialFileError

from app.config import Settings
from app.services.plugin_control_access import (
    control_request,
    initialize_control_capabilities,
    require_channel_capability,
    require_schedule_capability,
)
from app.workers import plugin_updates


def test_stripped_queue_path_uses_private_default_not_worker_source(monkeypatch):
    monkeypatch.delenv("PLUGIN_DEPLOY_OPERATIONS_DIR", raising=False)
    default = Settings(_env_file=None).plugin_deploy_operations_dir
    monkeypatch.setenv("PLUGIN_DEPLOY_OPERATIONS_DIR", "")
    assert Settings(_env_file=None).plugin_deploy_operations_dir == default


@pytest.fixture
def grants(tmp_path, monkeypatch) -> dict[str, Path]:
    directories = {name: tmp_path / name for name in ("schedule", "channel")}
    for name, directory in directories.items():
        monkeypatch.setenv(f"PLUGIN_{name.upper()}_CAPABILITY_DIR", str(directory))
    initialize_control_capabilities()
    return {name: path / "token" for name, path in directories.items()}


def test_api_preserves_private_grants_and_rejects_cross_scope_use(grants):
    schedule = grants["schedule"].read_text().strip()
    channel = grants["channel"].read_text().strip()
    initialize_control_capabilities()
    for path in grants.values():
        assert stat.S_IMODE(path.parent.stat().st_mode) == 0o700
        assert stat.S_IMODE(path.stat().st_mode) == 0o600
    for require, valid, other in (
        (require_schedule_capability, schedule, channel),
        (require_channel_capability, channel, schedule),
    ):
        require(f"Bearer {valid}")
        for invalid in (None, f"Bearer {other}", "Bearer \xff", "Bearer runner-token"):
            with pytest.raises(HTTPException) as denied:
                require(invalid)
            assert denied.value.status_code == 403


def test_api_refuses_shared_or_public_capabilities(grants, monkeypatch):
    schedule = grants["schedule"]
    with monkeypatch.context() as scoped:
        scoped.setenv("PLUGIN_CHANNEL_CAPABILITY_DIR", str(schedule.parent / "child"))
        with pytest.raises(RuntimeError):
            initialize_control_capabilities()
    schedule.write_bytes(grants["channel"].read_bytes())
    with pytest.raises(RuntimeError):
        initialize_control_capabilities()
    schedule.chmod(0o644)
    with pytest.raises(CredentialFileError):
        initialize_control_capabilities()
    with pytest.raises(HTTPException) as denied:
        require_schedule_capability(f"Bearer {schedule.read_text().strip()}")
    assert denied.value.status_code == 503


def test_absent_capability_is_not_created_by_workers(tmp_path, monkeypatch):
    for scope in ("SCHEDULE", "CHANNEL"):
        monkeypatch.delenv(f"PLUGIN_{scope}_CAPABILITY_DIR", raising=False)
    monkeypatch.delenv("PLUGIN_CONTROL_API_URL", raising=False)
    initialize_control_capabilities()
    with pytest.raises(HTTPException) as disabled:
        require_schedule_capability(None)
    assert disabled.value.status_code == 503
    assert plugin_updates.check_and_apply_idle_plugin_updates()["skipped"]
    monkeypatch.setenv("PLUGIN_CONTROL_API_URL", "http://api:8000")
    monkeypatch.setenv("PLUGIN_SCHEDULE_CAPABILITY_DIR", str(tmp_path / "missing"))
    monkeypatch.setenv("PLUGIN_DEPLOYER_RUNNER_TOKEN", "a" * 64)
    with pytest.raises(RuntimeError):
        control_request(
            "schedule", "/api/v1/admin/plugin-deployments/updates/scheduled"
        )
    assert not (tmp_path / "missing").exists()


def test_channel_posts_only_to_control_api_with_its_grant(grants, monkeypatch):
    monkeypatch.delenv("PLUGIN_SCHEDULE_CAPABILITY_DIR")
    monkeypatch.setenv("PLUGIN_CONTROL_API_URL", "http://api:8000")
    token = grants["channel"].read_text().strip()

    def respond(self, request):
        assert request.url == "http://api:8000/api/v1/internal/channel"
        assert request.method == "POST"
        assert request.headers["Authorization"] == f"Bearer {token}"
        assert json.loads(request.content) == {"lease": "abc"}
        return httpx.Response(403)

    monkeypatch.setattr(httpx.HTTPTransport, "handle_request", respond)
    with pytest.raises(RuntimeError):
        control_request("channel", "https://other/api/v1/internal/channel")
    with pytest.raises(httpx.HTTPStatusError) as rejected:
        control_request("channel", "/api/v1/internal/channel", {"lease": "abc"})
    assert rejected.value.response.status_code == 403


def test_scheduled_task_sends_only_a_locked_bodyless_request(grants, monkeypatch):
    monkeypatch.setenv("PLUGIN_CONTROL_API_URL", "http://api:8000")
    monkeypatch.setenv("HTTP_PROXY", "invalid-proxy://not-allowed")
    monkeypatch.delenv("PLUGIN_CHANNEL_CAPABILITY_DIR")
    redis = Mock()
    redis.set.side_effect = [False, True, True]
    monkeypatch.setattr(plugin_updates.redis_sync, "from_url", lambda *a, **kw: redis)
    requests = []

    def respond(self, request):
        requests.append(request)
        if len(requests) == 1:
            return httpx.Response(307, headers={"Location": "http://other/"})
        return httpx.Response(200, json={"checked_count": 2, "dispatched_count": 1})

    monkeypatch.setattr(httpx.HTTPTransport, "handle_request", respond)
    run = plugin_updates.check_and_apply_idle_plugin_updates
    assert run()["reason"] == "plugin_updates_already_running"
    assert not requests
    with pytest.raises(httpx.HTTPStatusError) as rejected:
        run()
    assert rejected.value.response.status_code == 307
    assert run() == {"checked_count": 2, "dispatched_count": 1}
    assert len(requests) == 2
    token = grants["schedule"].read_text().strip()
    for request in requests:
        assert request.method == "POST"
        assert request.url == (
            "http://api:8000/api/v1/admin/plugin-deployments/updates/scheduled"
        )
        assert request.content == b""
        assert request.headers["Authorization"] == f"Bearer {token}"
    assert [call.args[-1] for call in redis.eval.call_args_list] == [
        call.args[1] for call in redis.set.call_args_list[1:]
    ]
