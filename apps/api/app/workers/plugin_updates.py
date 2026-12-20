"""Beat-scheduled plugin upstream update check and idle auto-execution worker."""

from __future__ import annotations

import asyncio
import logging
import secrets
from typing import Any

import redis as redis_sync

from app.config import settings
from app.workers._db import task_session_factory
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


async def _run_scheduled_plugin_updates_once() -> dict[str, Any]:
    from app.api.v1.admin_plugin_deployments import (
        run_shared_plugin_update_check_and_auto_apply,
    )

    factory = task_session_factory()
    async with factory() as db:
        items, dispatched = await run_shared_plugin_update_check_and_auto_apply(
            db,
            installation_id=None,
            sync_catalog=True,
            auto_apply_idle=True,
            trigger="scheduled",
        )
    return {
        "checked_count": len(items),
        "dispatched_count": len(dispatched),
        "dispatched_job_ids": [str(item["id"]) for item in dispatched],
    }


@celery_app.task(
    name="app.workers.plugin_updates.check_and_apply_idle_plugin_updates",
    soft_time_limit=240,
    time_limit=270,
)
def check_and_apply_idle_plugin_updates() -> dict[str, Any]:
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
        return asyncio.run(_run_scheduled_plugin_updates_once())
    finally:
        try:
            redis.eval(_RELEASE_TASK_LOCK_LUA, 1, _PLUGIN_UPDATES_LOCK_KEY, owner)
        except Exception as exc:  # noqa: BLE001
            log.warning("plugin_updates_task_lock_release_failed: %s", exc)
        redis.close()
