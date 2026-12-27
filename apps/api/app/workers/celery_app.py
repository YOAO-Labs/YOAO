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
from celery.signals import after_task_publish, celeryd_init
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


celery_app = Celery(
    "annotation_worker",
    broker=settings.effective_celery_broker,
    backend=settings.effective_celery_broker,
    include=collect_celery_includes(),
)

_configured_pool = os.environ.get("CELERY_WORKER_POOL") or None
celery_app.conf.update(
    **load_queue_configuration(),
    **build_worker_runtime_conf(pool=_configured_pool),
    beat_schedule=build_beat_schedule(settings),
)

if (
    sys.platform == "win32"
    and settings.yoao_edition == "personal"
    and settings.yoao_runtime == "desktop"
    and settings.effective_celery_broker.startswith("redis://")
):
    celery_app.conf.broker_transport = "app.workers.windows_queue:Transport"

if os.name == "posix" and settings.yoao_runtime == "desktop":
    from celery import platforms
    from celery.beat import Service

    class _DesktopBeat(celery_app.Beat):
        def install_sync_handler(self, service: Service) -> None:
            stopping = False

            def request_stop(signum, frame):
                nonlocal stopping
                if not stopping:
                    stopping = True
                    service.stop(wait=False)

            platforms.signals.update(SIGTERM=request_stop, SIGINT=request_stop)

    celery_app.Beat = _DesktopBeat
    celery_app.conf.beat_max_loop_interval = 1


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
    if isinstance(options, dict):
        effective_pool = options.get("pool") or options.get("pool_cls")
    if effective_pool is None and conf is not None:
        effective_pool = getattr(conf, "worker_pool", None)

    if (platform or sys.platform) == "win32":
        from app.workers.windows_pool import TaskPool

        if effective_pool is TaskPool:
            if conf is not None:
                conf.worker_proc_alive_timeout = 30
                conf.worker_max_memory_per_child = None
            return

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


@after_task_publish.connect
def _notify_on_demand_worker_on_publish(  # noqa: ARG001
    sender=None,
    headers=None,
    body=None,
    exchange=None,
    routing_key=None,
    **kwargs,
) -> None:
    """Wake dormant on-demand Celery workers automatically when production tasks publish."""
    if not routing_key:
        return
    from app.services.ondemand_worker_wake import notify_on_demand_publish

    notify_on_demand_publish(str(routing_key))


from app.workers.heartbeat import HeartbeatStep  # noqa: E402
from app.workers.ondemand_lifecycle import OnDemandIdleDrainStep  # noqa: E402

celery_app.steps["worker"].add(HeartbeatStep)
celery_app.steps["worker"].add(OnDemandIdleDrainStep)
