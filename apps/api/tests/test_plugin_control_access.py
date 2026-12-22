import json
from pathlib import Path
import stat
from unittest.mock import Mock

from fastapi import HTTPException
import httpx
import pytest
from yoao_inference_contract.master_key import (
    DERIVED_CREDENTIAL_FILE_ENV_VAR,
    MASTER_KEY_ENV_VAR,
    MASTER_KEY_FILE_ENV_VAR,
    MasterKeyConfigError,
    derive_capability_token,
    generate_master_key,
    resolve_master_key_bytes,
)

from app.config import Settings, settings
from app.services.plugin_control_access import (
    control_request,
    derived_capability_file,
    initialize_control_capabilities,
    require_channel_capability,
    require_deployer_runner_capability,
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
    master_key = generate_master_key()
    monkeypatch.setattr(settings, "yoao_data_dir", str(tmp_path / "data"))
    monkeypatch.setattr(settings, "yoao_master_key", "")
    monkeypatch.setattr(settings, "yoao_master_key_file", "")
    monkeypatch.setenv(MASTER_KEY_ENV_VAR, master_key)
    monkeypatch.delenv(MASTER_KEY_FILE_ENV_VAR, raising=False)
    monkeypatch.delenv(DERIVED_CREDENTIAL_FILE_ENV_VAR, raising=False)
    initialize_control_capabilities()
    return {
        name: derived_capability_file(name)
        for name in ("schedule", "channel", "deployer_runner")
    }


def test_api_preserves_private_grants_and_rejects_cross_scope_use(grants):
    schedule = grants["schedule"].read_text().strip()
    channel = grants["channel"].read_text().strip()
    deployer_runner = grants["deployer_runner"].read_text().strip()
    raw_master = resolve_master_key_bytes()
    assert schedule == derive_capability_token(raw_master, "schedule")
    assert channel == derive_capability_token(raw_master, "channel")
    assert deployer_runner == derive_capability_token(raw_master, "deployer_runner")
    assert len({schedule, channel, deployer_runner}) == 3
    initialize_control_capabilities()
    assert grants["schedule"].read_text().strip() == schedule
    assert grants["channel"].read_text().strip() == channel
    assert grants["deployer_runner"].read_text().strip() == deployer_runner
    for path in grants.values():
        assert stat.S_IMODE(path.stat().st_mode) == 0o600
    for require, valid, others in (
        (require_schedule_capability, schedule, (channel, deployer_runner)),
        (require_channel_capability, channel, (schedule, deployer_runner)),
        (require_deployer_runner_capability, deployer_runner, (schedule, channel)),
    ):
        require(f"Bearer {valid}")
        for invalid in (
            None,
            *(f"Bearer {other}" for other in others),
            "Bearer \xff",
            "Bearer runner-token",
        ):
            with pytest.raises(HTTPException) as denied:
                require(invalid)
            assert denied.value.status_code == 403


def test_api_refuses_shared_or_public_capabilities(grants, tmp_path, monkeypatch):
    schedule = grants["schedule"]
    channel = grants["channel"]
    schedule.write_bytes(channel.read_bytes())
    with pytest.raises(HTTPException) as cross_denied:
        require_schedule_capability(f"Bearer {schedule.read_text().strip()}")
    assert cross_denied.value.status_code == 403
    initialize_control_capabilities()
    require_schedule_capability(f"Bearer {schedule.read_text().strip()}")
    assert stat.S_IMODE(schedule.stat().st_mode) == 0o600

    with monkeypatch.context() as scoped:
        scoped.setenv(MASTER_KEY_FILE_ENV_VAR, str(tmp_path / "extra.key"))
        with pytest.raises(MasterKeyConfigError):
            initialize_control_capabilities()
        with pytest.raises(HTTPException) as unavailable:
            require_schedule_capability(f"Bearer {schedule.read_text().strip()}")
        assert unavailable.value.status_code == 503

    with monkeypatch.context() as scoped:
        scoped.setenv(MASTER_KEY_ENV_VAR, "short")
        with pytest.raises(MasterKeyConfigError):
            initialize_control_capabilities()
        with pytest.raises(HTTPException) as unavailable:
            require_channel_capability(f"Bearer {channel.read_text().strip()}")
        assert unavailable.value.status_code == 503


def test_absent_capability_is_not_created_by_workers(tmp_path, monkeypatch):
    monkeypatch.setattr(settings, "yoao_data_dir", str(tmp_path / "data"))
    monkeypatch.setattr(settings, "yoao_master_key", "")
    monkeypatch.setattr(settings, "yoao_master_key_file", "")
    monkeypatch.delenv(MASTER_KEY_ENV_VAR, raising=False)
    monkeypatch.setenv(MASTER_KEY_FILE_ENV_VAR, str(tmp_path / "missing-master.key"))
    monkeypatch.delenv(DERIVED_CREDENTIAL_FILE_ENV_VAR, raising=False)
    monkeypatch.delenv("PLUGIN_CONTROL_API_URL", raising=False)
    with pytest.raises(HTTPException) as disabled:
        require_schedule_capability(None)
    assert disabled.value.status_code == 503
    assert plugin_updates.check_and_apply_idle_plugin_updates()["skipped"]
    monkeypatch.setenv("PLUGIN_CONTROL_API_URL", "http://api:8000")
    missing_cap = tmp_path / "missing" / "schedule.cap"
    monkeypatch.setenv(DERIVED_CREDENTIAL_FILE_ENV_VAR, str(missing_cap))
    with pytest.raises(RuntimeError):
        control_request(
            "schedule", "/api/v1/admin/plugin-deployments/updates/scheduled"
        )
    assert not missing_cap.exists()
    assert not missing_cap.parent.exists()


def test_channel_posts_only_to_control_api_with_its_grant(grants, monkeypatch):
    monkeypatch.setenv(DERIVED_CREDENTIAL_FILE_ENV_VAR, str(grants["channel"]))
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
    monkeypatch.setenv(DERIVED_CREDENTIAL_FILE_ENV_VAR, str(grants["schedule"]))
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
