from celery import Celery
from app.modules.jobs.queue_contract import load_queue_configuration

from app.assembly.builders import build_beat_schedule, collect_celery_includes
from app.config import settings
from yoao_media_runtime.additional_original import (
    load_additional_original_config,
)

load_additional_original_config()

_PLUGIN_UPDATE_WORKER_INCLUDE = "app.workers.plugin_updates"
_PLUGIN_UPDATE_TASK_NAME = (
    "app.workers.plugin_updates.check_and_apply_idle_plugin_updates"
)
_PLUGIN_UPDATE_BEAT_NAME = "check-and-apply-idle-plugin-updates"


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

celery_app.conf.update(
    **_queue_conf,
    timezone="UTC",
    task_track_started=True,
    worker_max_memory_per_child=512_000,
    worker_direct=True,
    beat_schedule=_build_beat_schedule(),
)

from app.workers.heartbeat import HeartbeatStep  # noqa: E402

celery_app.steps["worker"].add(HeartbeatStep)
