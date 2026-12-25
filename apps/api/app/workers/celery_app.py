"""Celery application entrypoint and cross-platform worker pool guards.

Platform & execution-pool contract (D3a):
- ``worker_max_memory_per_child`` relies on billiard prefork child processes and
  POSIX ``resource.getrusage``; it is only valid under ``prefork`` / ``processes``
  pools on non-Windows platforms and is guarded off for non-prefork pools.
- **Windows execution-pool blocker**: Celery ``prefork`` is not natively
  supported on ``win32`` for physical task termination (``terminate=True``),
  ``soft_time_limit`` / ``time_limit`` enforcement, or per-child memory
  recycling. This module intentionally does **not** silently substitute
  ``--pool=threads`` as equivalent to ``prefork`` and does **not** silently
  enable ``task_always_eager=True`` synchronous execution.
"""

from __future__ import annotations

import logging
import os
import sys
from typing import Any

from celery import Celery
from celery.signals import celeryd_init
from app.modules.jobs.queue_contract import load_queue_configuration

from app.assembly.builders import build_beat_schedule, collect_celery_includes
from app.config import settings
from yoao_media_runtime.additional_original import (
    load_additional_original_config,
)

load_additional_original_config()

log = logging.getLogger(__name__)

DEFAULT_PREFORK_MAX_MEMORY_PER_CHILD_KB = 512_000
PREFORK_POOL_NAMES = frozenset({"prefork", "processes"})

_PLUGIN_UPDATE_WORKER_INCLUDE = "app.workers.plugin_updates"
_PLUGIN_UPDATE_TASK_NAME = (
    "app.workers.plugin_updates.check_and_apply_idle_plugin_updates"
)
_PLUGIN_UPDATE_BEAT_NAME = "check-and-apply-idle-plugin-updates"


def normalize_worker_pool_name(pool: object) -> str | None:
    """Normalize a Celery pool option (alias, dotted path, or class) to a short name."""
    if pool is None:
        return None
    if isinstance(pool, str):
        raw = pool.strip().lower()
        if not raw:
            return None
        if ":" in raw:
            raw = raw.split(":", 1)[0]
        if "." in raw:
            raw = raw.rsplit(".", 1)[-1]
        return raw
    module_name = getattr(pool, "__module__", "")
    if isinstance(module_name, str) and module_name:
        return module_name.rsplit(".", 1)[-1].lower()
    return None


def supports_prefork_memory_limit(
    *,
    platform: str | None = None,
    pool: object = None,
) -> bool:
    """Return True only when prefork-only ``worker_max_memory_per_child`` is valid."""
    effective_platform = (platform or sys.platform).lower()
    if effective_platform == "win32":
        return False
    normalized_pool = normalize_worker_pool_name(pool) or "prefork"
    return normalized_pool in PREFORK_POOL_NAMES


def build_worker_runtime_conf(
    *,
    platform: str | None = None,
    pool: object = None,
) -> dict[str, Any]:
    """Build Celery worker runtime settings without silently degrading the pool."""
    max_memory_per_child = (
        DEFAULT_PREFORK_MAX_MEMORY_PER_CHILD_KB
        if supports_prefork_memory_limit(platform=platform, pool=pool)
        else None
    )
    return {
        "timezone": "UTC",
        "task_track_started": True,
        "worker_max_memory_per_child": max_memory_per_child,
        "worker_direct": True,
    }


def _collect_worker_includes() -> list[str]:
    includes = list(collect_celery_includes())
    if _PLUGIN_UPDATE_WORKER_INCLUDE not in includes:
        includes.append(_PLUGIN_UPDATE_WORKER_INCLUDE)
    return includes


celery_app = Celery(
    "annotation_worker",
    broker=settings.effective_celery_broker,
    backend=settings.effective_celery_broker,
    include=_collect_worker_includes(),
)


def _build_beat_schedule():
    from celery.schedules import crontab

    schedule = dict(build_beat_schedule(settings))
    schedule.setdefault(
        _PLUGIN_UPDATE_BEAT_NAME,
        {
            "task": _PLUGIN_UPDATE_TASK_NAME,
            "schedule": crontab(minute="*/10"),
            "options": {"expires": 290, "queue": "default"},
        },
    )
    return schedule


_queue_conf = dict(load_queue_configuration())
_task_routes = dict(_queue_conf.get("task_routes") or {})
_task_routes.setdefault(_PLUGIN_UPDATE_TASK_NAME, {"queue": "default"})
_queue_conf["task_routes"] = _task_routes

_configured_pool = os.environ.get("CELERY_WORKER_POOL") or None
celery_app.conf.update(
    **_queue_conf,
    **build_worker_runtime_conf(pool=_configured_pool),
    beat_schedule=_build_beat_schedule(),
)


@celeryd_init.connect
def _guard_prefork_only_settings(  # noqa: ARG001
    sender=None,
    instance=None,
    conf=None,
    options=None,
    *,
    platform: str | None = None,
    **kwargs,
) -> None:
    """Disable prefork-only memory limits when a non-prefork pool or win32 is used.

    Does not silently substitute ``--pool=threads`` or synchronous eager execution.
    """
    effective_pool = None
    if isinstance(options, dict) and options.get("pool") is not None:
        effective_pool = options.get("pool")
    elif conf is not None:
        effective_pool = getattr(conf, "worker_pool", None)

    if supports_prefork_memory_limit(platform=platform, pool=effective_pool):
        return

    if conf is not None:
        conf.worker_max_memory_per_child = None
    if isinstance(options, dict) and "max_memory_per_child" in options:
        options["max_memory_per_child"] = None

    effective_platform = (platform or sys.platform).lower()
    normalized_pool = normalize_worker_pool_name(effective_pool) or "prefork"
    log.warning(
        "Disabled prefork-only worker_max_memory_per_child for platform=%s pool=%s; "
        "non-prefork pools are not equivalent to prefork for time limits, "
        "terminate=True revocation, or child memory recycling.",
        effective_platform,
        normalized_pool,
    )


from app.workers.heartbeat import HeartbeatStep  # noqa: E402

celery_app.steps["worker"].add(HeartbeatStep)
