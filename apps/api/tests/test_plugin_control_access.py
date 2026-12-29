import json
import stat
from pathlib import Path
from unittest.mock import Mock

import httpx
import pytest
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
from fastapi import HTTPException
from yoao.contracts.inference.master_key import (
    MASTER_KEY_ENV_VAR,
    MASTER_KEY_FILE_ENV_VAR,
    NOTIFICATION_KEY_FILE_ENV_VAR,
    MasterKeyConfigError,
    derive_capability_token,
    generate_master_key,
    resolve_master_key_bytes,
)


def test_stripped_queue_path_uses_private_default_not_worker_source(monkeypatch):
    monkeypatch.delenv("PLUGIN_DEPLOY_OPERATIONS_DIR", raising=False)
    default = Settings(_env_file=None).plugin_deploy_operations_dir
    monkeypatch.setenv("PLUGIN_DEPLOY_OPERATIONS_DIR", "")
    assert Settings(_env_file=None).plugin_deploy_operations_dir == default


def test_platform_directories_follow_dotenv_roots_and_explicit_overrides(
    tmp_path, monkeypatch
):
    for name in (
        "YOAO_DISABLE_DOTENV",
        "YOAO_DATA_DIR",
        "YOAO_CACHE_DIR",
        "ML_BACKEND_OPERATIONS_DIR",
        "PLUGIN_DEPLOY_OPERATIONS_DIR",
        "PLUGIN_CATALOG_CACHE_DIR",
        "DUCKDB_PATH",
    ):
        monkeypatch.delenv(name, raising=False)
    env_file = tmp_path / ".env"
    data = tmp_path / "data"
    cache = tmp_path / "cache"
    env_file.write_text(
        f"YOAO_DATA_DIR={data}\nYOAO_CACHE_DIR={cache}\n"
        "ML_BACKEND_OPERATIONS_DIR=\nPLUGIN_DEPLOY_OPERATIONS_DIR=\n"
    )
    database = "postgresql+asyncpg://localhost/annotation"
    cfg = Settings(_env_file=env_file, database_url=database)
    assert Path(cfg.ml_backend_operations_dir) == data / "control/backend-manager"
    assert Path(cfg.plugin_deploy_operations_dir) == data / "control/plugin-deployer"
    assert Path(cfg.duckdb_path) == data / "analytics/analytics.duckdb"
    assert Path(cfg.plugin_catalog_cache_dir) == cache / "plugin-catalog"
    for suffix in ("_test", "_e2e"):
        isolated = Settings(_env_file=env_file, database_url=database + suffix)
        assert not Path(isolated.duckdb_path).is_relative_to(data)

    monkeypatch.setenv("ML_BACKEND_OPERATIONS_DIR", str(tmp_path / "backend"))
    monkeypatch.setenv("PLUGIN_DEPLOY_OPERATIONS_DIR", str(tmp_path / "deploy"))
    monkeypatch.setenv("DUCKDB_PATH", str(tmp_path / "custom.duckdb"))
    override = Settings(_env_file=env_file, database_url=database)
    assert Path(override.ml_backend_operations_dir) == tmp_path / "backend"
    assert Path(override.plugin_deploy_operations_dir) == tmp_path / "deploy"
    assert Path(override.duckdb_path) == tmp_path / "custom.duckdb"


@pytest.fixture
def grants(tmp_path, monkeypatch) -> dict[str, Path]:
    master_key = generate_master_key()
    monkeypatch.setattr(settings, "yoao_data_dir", str(tmp_path / "data"))
    monkeypatch.setattr(settings, "yoao_master_key", "")
    monkeypatch.setattr(settings, "yoao_master_key_file", "")
    monkeypatch.setenv(MASTER_KEY_ENV_VAR, master_key)
    monkeypatch.delenv(MASTER_KEY_FILE_ENV_VAR, raising=False)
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


def test_worker_cannot_derive_or_discover_unassigned_credentials(grants, monkeypatch):
    from app.core.master_key import (
        inference_credential_fernet_key,
        internal_capability_token,
        node_ssh_key_wrap_fernet_key,
        training_lease_hmac_key,
        training_preview_lease_hmac_key,
    )
    from app.services.notification_channel_delivery import channel_encryption_key
    from cryptography.fernet import Fernet

    ciphertext = Fernet(channel_encryption_key()).encrypt(b"vendor-auth")
    monkeypatch.setenv("YOAO_SUPERVISOR_SERVICE", "celery-worker")
    monkeypatch.setenv("PLUGIN_CONTROL_API_URL", "http://api:8000")
    monkeypatch.setenv("YOAO_SCHEDULE_CAP_FILE", str(grants["schedule"]))
    monkeypatch.delenv("YOAO_CHANNEL_CAP_FILE", raising=False)
    monkeypatch.delenv(NOTIFICATION_KEY_FILE_ENV_VAR, raising=False)
    with pytest.raises(MasterKeyConfigError):
        channel_encryption_key()
    notification_file = (
        Path(settings.yoao_data_dir) / "capabilities/notification/notification.key"
    )
    monkeypatch.setenv(NOTIFICATION_KEY_FILE_ENV_VAR, str(notification_file))
    assert Fernet(channel_encryption_key()).decrypt(ciphertext) == b"vendor-auth"
    for read_key in (
        inference_credential_fernet_key,
        node_ssh_key_wrap_fernet_key,
        training_lease_hmac_key,
        training_preview_lease_hmac_key,
        lambda: internal_capability_token("deployer_runner"),
    ):
        with pytest.raises(MasterKeyConfigError):
            read_key()
    with pytest.raises(RuntimeError, match="channel capability unavailable"):
        control_request("channel", "/api/v1/internal/channel")
    monkeypatch.setenv("YOAO_CHANNEL_CAP_FILE", str(grants["schedule"]))
    with pytest.raises(RuntimeError, match="Invalid plugin channel capability"):
        control_request("channel", "/api/v1/internal/channel")


def test_absent_capability_is_not_created_by_workers(tmp_path, monkeypatch):
    monkeypatch.setattr(settings, "yoao_data_dir", str(tmp_path / "data"))
    monkeypatch.setattr(settings, "yoao_master_key", "")
    monkeypatch.setattr(settings, "yoao_master_key_file", "")
    monkeypatch.delenv(MASTER_KEY_ENV_VAR, raising=False)
    monkeypatch.setenv(MASTER_KEY_FILE_ENV_VAR, str(tmp_path / "missing-master.key"))
    monkeypatch.delenv("PLUGIN_CONTROL_API_URL", raising=False)
    with pytest.raises(HTTPException) as disabled:
        require_schedule_capability(None)
    assert disabled.value.status_code == 503
    assert plugin_updates.check_and_apply_idle_plugin_updates()["skipped"]
    monkeypatch.setenv("PLUGIN_CONTROL_API_URL", "http://api:8000")
    missing_cap = tmp_path / "missing" / "schedule.cap"
    monkeypatch.setenv("YOAO_SCHEDULE_CAP_FILE", str(missing_cap))
    with pytest.raises(RuntimeError):
        control_request(
            "schedule", "/api/v1/admin/plugin-deployments/updates/scheduled"
        )
    assert not missing_cap.exists()
    assert not missing_cap.parent.exists()


def test_channel_posts_only_to_control_api_with_its_grant(grants, monkeypatch):
    monkeypatch.setenv("YOAO_CHANNEL_CAP_FILE", str(grants["channel"]))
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
    monkeypatch.setenv("YOAO_SCHEDULE_CAP_FILE", str(grants["schedule"]))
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
