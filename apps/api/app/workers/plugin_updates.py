"""Ask the API to check plugin updates and apply eligible idle updates."""

from __future__ import annotations

import logging
import os
import secrets
from typing import Any

import redis as redis_sync

from app.config import settings
from app.services.plugin_control_access import control_request
from app.workers.celery_app import celery_app

log = logging.getLogger(__name__)

_PLUGIN_UPDATES_LOCK_KEY = "celery-lock:check-plugin-updates"
_PLUGIN_UPDATES_LOCK_SECONDS = 300
_RELEASE_TASK_LOCK_LUA = """
if redis.call('GET', KEYS[1]) == ARGV[1] then
  return redis.call('DEL', KEYS[1])
end
return 0
"""


@celery_app.task(
    name="app.workers.plugin_updates.check_and_apply_idle_plugin_updates",
    soft_time_limit=240,
    time_limit=270,
)
def check_and_apply_idle_plugin_updates() -> dict[str, Any]:
    if not os.environ.get("PLUGIN_CONTROL_API_URL"):
        return {"skipped": True, "reason": "plugin_control_api_unconfigured"}
    owner = secrets.token_hex(32)
    redis = redis_sync.from_url(
        settings.redis_url,
        decode_responses=True,
        socket_connect_timeout=2,
        socket_timeout=2,
    )
    try:
        acquired = redis.set(
            _PLUGIN_UPDATES_LOCK_KEY,
            owner,
            nx=True,
            ex=_PLUGIN_UPDATES_LOCK_SECONDS,
        )
    except Exception as exc:  # noqa: BLE001
        log.warning("plugin_updates_task_lock_failed: %s", exc)
        redis.close()
        return {"skipped": True, "reason": "plugin_updates_lock_unavailable"}
    if not acquired:
        redis.close()
        return {"skipped": True, "reason": "plugin_updates_already_running"}
    try:
        return control_request(
            "schedule", "/api/v1/admin/plugin-deployments/updates/scheduled"
        )
    finally:
        try:
            redis.eval(_RELEASE_TASK_LOCK_LUA, 1, _PLUGIN_UPDATES_LOCK_KEY, owner)
        except Exception as exc:  # noqa: BLE001
            log.warning("plugin_updates_task_lock_release_failed: %s", exc)
        redis.close()
