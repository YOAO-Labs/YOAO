"""Integration tests for expanded advanced system settings and runtime consumers."""

from __future__ import annotations

import pytest
from sqlalchemy.ext.asyncio import AsyncSession

from app.config import settings
from app.services.system_settings_service import SystemSettingsService


pytestmark = pytest.mark.asyncio

_NEW_EDITABLE_KEYS = (
    "access_token_expire_minutes",
    "require_email_verification",
    "login_captcha_threshold",
    "login_failed_window_seconds",
    "turnstile_enabled",
    "notification_channel_verify_rate_limit_per_minute",
    "image_pyramid_auto_generate",
    "image_pyramid_retry_cooldown_seconds",
    "image_pyramid_url_expiry_seconds",
    "image_pyramid_asset_url_batch_max",
    "image_pyramid_gc_grace_hours",
    "video_frame_cache_ttl_days",
    "video_chunk_cache_ttl_days",
    "video_segment_lock_ttl_seconds",
    "tracker_soft_time_limit_seconds",
    "frame_preannotate_max_frames",
    "frame_preannotate_chunk_size",
    "frame_preannotate_max_boxes_per_frame",
    "frame_preannotate_segment_soft_time_limit_seconds",
    "ml_health_timeout",
    "training_heartbeat_timeout_seconds",
    "audit_retention_months",
    "task_events_async",
)


async def test_get_system_settings_includes_expanded_keys_and_non_secret_baseline(
    httpx_client, auth_headers
):
    res = await httpx_client.get("/api/v1/settings/system", headers=auth_headers)
    assert res.status_code == 200, res.text
    body = res.json()

    metadata = body["metadata"]
    for key in _NEW_EDITABLE_KEYS:
        assert key in body, f"missing field {key}"
        assert key in metadata, f"missing metadata {key}"
        assert metadata[key]["source"] in ("deployment", "override")

    baseline = body["runtime_baseline"]
    assert len(baseline) >= 35
    baseline_keys = {item["key"] for item in baseline}
    assert "gpu_arbiter_mode" in baseline_keys
    assert "ml_backend_router_mode" in baseline_keys
    assert "video_chunk_size_frames" in baseline_keys
    assert "audit_async" in baseline_keys
    for item in baseline:
        lower_key = item["key"].lower()
        assert not lower_key.endswith("_password")
        assert not lower_key.endswith("_secret_key")
        assert not lower_key.endswith("_token")
        if "key" in lower_key or "secret" in lower_key:
            assert isinstance(item["value"], bool), (
                f"{item['key']} must be boolean status"
            )


async def test_patch_reset_conflict_and_runtime_reads_for_expanded_settings(
    httpx_client, auth_headers, db_session: AsyncSession
):
    initial = await httpx_client.get("/api/v1/settings/system", headers=auth_headers)
    assert initial.status_code == 200, initial.text
    v0 = initial.json()["version"]

    patch_payload = {
        "expected_version": v0,
        "access_token_expire_minutes": 720,
        "require_email_verification": True,
        "login_captcha_threshold": 8,
        "login_failed_window_seconds": 1800,
        "notification_channel_verify_rate_limit_per_minute": 12,
        "image_pyramid_auto_generate": True,
        "image_pyramid_retry_cooldown_seconds": 120,
        "image_pyramid_url_expiry_seconds": 1200,
        "image_pyramid_asset_url_batch_max": 64,
        "image_pyramid_gc_grace_hours": 48,
        "video_frame_cache_ttl_days": 21,
        "video_chunk_cache_ttl_days": 45,
        "video_segment_lock_ttl_seconds": 600,
        "tracker_soft_time_limit_seconds": 2400,
        "frame_preannotate_max_frames": 1500,
        "frame_preannotate_chunk_size": 45,
        "frame_preannotate_max_boxes_per_frame": 150,
        "frame_preannotate_segment_soft_time_limit_seconds": 1200,
        "ml_health_timeout": 18,
        "training_heartbeat_timeout_seconds": 90,
        "audit_retention_months": 24,
        "task_events_async": False,
    }
    updated = await httpx_client.patch(
        "/api/v1/settings/system", json=patch_payload, headers=auth_headers
    )
    assert updated.status_code == 200, updated.text
    body = updated.json()
    v1 = body["version"]
    assert v1 != v0

    for key, expected in patch_payload.items():
        if key == "expected_version":
            continue
        assert body[key] == expected, f"GET mismatch for {key}"
        assert body["metadata"][key]["source"] == "override"
        actual = await SystemSettingsService.get(db_session, key)
        assert actual == expected, f"SystemSettingsService.get mismatch for {key}"

    plugins_res = await httpx_client.get(
        "/api/v1/settings/plugins", headers=auth_headers
    )
    assert plugins_res.status_code == 200, plugins_res.text
    readiness = plugins_res.json()["readiness"]
    assert readiness["training_heartbeat_timeout_seconds"] == 90
    assert readiness["notification_channel_verify_rate_limit_per_minute"] == 12

    stale = await httpx_client.patch(
        "/api/v1/settings/system",
        json={"expected_version": v0, "ml_health_timeout": 25},
        headers=auth_headers,
    )
    assert stale.status_code == 409, stale.text

    reset_keys = [
        "access_token_expire_minutes",
        "ml_health_timeout",
        "task_events_async",
    ]
    reset_res = await httpx_client.post(
        "/api/v1/settings/system/reset",
        json={"expected_version": v1, "keys": reset_keys},
        headers=auth_headers,
    )
    assert reset_res.status_code == 200, reset_res.text
    reset_body = reset_res.json()
    for key in reset_keys:
        assert reset_body["metadata"][key]["source"] == "deployment"
        assert await SystemSettingsService.get(db_session, key) == getattr(
            settings, key
        )


async def test_turnstile_requires_secret_key_and_non_super_admin_is_forbidden(
    httpx_client, auth_headers, project_admin, monkeypatch
):
    _, pm_token = project_admin
    forbidden = await httpx_client.get(
        "/api/v1/settings/system", headers={"Authorization": f"Bearer {pm_token}"}
    )
    assert forbidden.status_code == 403

    monkeypatch.setattr(settings, "turnstile_secret_key", None)
    rejected = await httpx_client.patch(
        "/api/v1/settings/system",
        json={"turnstile_enabled": True},
        headers=auth_headers,
    )
    assert rejected.status_code == 422
    assert "TURNSTILE_SECRET_KEY" in rejected.text


async def test_out_of_bounds_setting_is_rejected(httpx_client, auth_headers):
    invalid_bounds = await httpx_client.patch(
        "/api/v1/settings/system",
        json={"access_token_expire_minutes": 5},
        headers=auth_headers,
    )
    assert invalid_bounds.status_code == 422


async def test_login_token_expiry_honors_runtime_setting(
    httpx_client, auth_headers, db_session: AsyncSession
):
    from datetime import datetime, timezone
    from app.core.security import decode_access_token, hash_password
    from app.db.models.user import User

    res = await httpx_client.patch(
        "/api/v1/settings/system",
        json={"access_token_expire_minutes": 30},
        headers=auth_headers,
    )
    assert res.status_code == 200, res.text

    user = User(
        email="token-ttl@test.local",
        name="TTL User",
        password_hash=hash_password("Test1234"),
        role="employee",
        is_active=True,
    )
    db_session.add(user)
    await db_session.flush()

    login_res = await httpx_client.post(
        "/api/v1/auth/login",
        json={"email": user.email, "password": "Test1234"},
    )
    assert login_res.status_code == 200, login_res.text
    payload = decode_access_token(login_res.json()["access_token"])
    ttl_seconds = payload["exp"] - int(datetime.now(timezone.utc).timestamp())
    assert 1700 <= ttl_seconds <= 1860
