"""Focused tests for Celery cross-platform pool and prefork-only setting guards."""

from __future__ import annotations

import logging
import os
import subprocess
import sys
from types import SimpleNamespace

import pytest
from celery.concurrency import prefork, solo, thread

from app.workers import celery_app as celery_module


@pytest.mark.parametrize(
    ("platform", "pool", "expected"),
    [
        ("linux", None, True),
        ("linux", "prefork", True),
        ("linux", "processes", True),
        ("linux", "celery.concurrency.prefork:TaskPool", True),
        ("linux", prefork.TaskPool, True),
        ("darwin", None, True),
        ("darwin", "prefork", True),
        ("linux", "solo", False),
        ("linux", "threads", False),
        ("linux", "gevent", False),
        ("linux", "eventlet", False),
        ("linux", solo.TaskPool, False),
        ("linux", thread.TaskPool, False),
        ("win32", None, False),
        ("win32", "prefork", False),
        ("win32", "threads", False),
        ("win32", "solo", False),
    ],
)
def test_supports_prefork_memory_limit_matrix(platform, pool, expected):
    assert (
        celery_module.supports_prefork_memory_limit(platform=platform, pool=pool)
        is expected
    )


def test_build_worker_runtime_conf_preserves_prefork_and_never_silently_degrades():
    linux_prefork = celery_module.build_worker_runtime_conf(
        platform="linux", pool="prefork"
    )
    assert (
        linux_prefork["worker_max_memory_per_child"]
        == celery_module.DEFAULT_PREFORK_MAX_MEMORY_PER_CHILD_KB
    )
    assert linux_prefork["worker_direct"] is True
    assert "worker_pool" not in linux_prefork
    assert "task_always_eager" not in linux_prefork

    win_default = celery_module.build_worker_runtime_conf(platform="win32", pool=None)
    assert win_default["worker_max_memory_per_child"] is None
    assert "worker_pool" not in win_default
    assert "task_always_eager" not in win_default

    solo_conf = celery_module.build_worker_runtime_conf(platform="linux", pool="solo")
    assert solo_conf["worker_max_memory_per_child"] is None
    assert "worker_pool" not in solo_conf
    assert "task_always_eager" not in solo_conf


def test_celeryd_init_guard_clears_prefork_memory_limit_for_non_prefork(caplog):
    conf = SimpleNamespace(
        worker_max_memory_per_child=512_000,
        worker_pool="prefork",
        task_always_eager=False,
    )
    options = {"pool": "solo", "max_memory_per_child": 512_000}

    with caplog.at_level(logging.WARNING, logger=celery_module.__name__):
        celery_module._guard_prefork_only_settings(
            conf=conf,
            options=options,
            platform="linux",
        )

    assert conf.worker_max_memory_per_child is None
    assert options["max_memory_per_child"] is None
    assert conf.worker_pool == "prefork"
    assert conf.task_always_eager is False
    assert "prefork-only worker_max_memory_per_child" in caplog.text


def test_celeryd_init_guard_clears_prefork_memory_limit_on_win32(caplog):
    conf = SimpleNamespace(
        worker_max_memory_per_child=512_000,
        worker_pool="prefork",
        task_always_eager=False,
    )
    options = {"pool": "prefork", "max_memory_per_child": 512_000}

    with caplog.at_level(logging.WARNING, logger=celery_module.__name__):
        celery_module._guard_prefork_only_settings(
            conf=conf,
            options=options,
            platform="win32",
        )

    assert conf.worker_max_memory_per_child is None
    assert options["max_memory_per_child"] is None
    assert conf.worker_pool == "prefork"
    assert conf.task_always_eager is False
    assert "platform=win32" in caplog.text


def test_windows_pool_requires_explicit_job_memory_limit():
    from app.workers.windows_pool import TaskPool

    conf = SimpleNamespace(worker_max_memory_per_child=512_000)
    options = {"pool_cls": TaskPool, "max_memory_per_child": 1_048_576}
    celery_module._guard_prefork_only_settings(
        conf=conf, options=options, platform="win32"
    )
    assert conf.worker_max_memory_per_child is None
    assert options["max_memory_per_child"] == 1_048_576


def test_celeryd_init_guard_keeps_prefork_memory_limit_on_posix_prefork(caplog):
    conf = SimpleNamespace(
        worker_max_memory_per_child=512_000,
        worker_pool="prefork",
        task_always_eager=False,
    )
    options = {"pool": "prefork", "max_memory_per_child": 512_000}

    with caplog.at_level(logging.WARNING, logger=celery_module.__name__):
        celery_module._guard_prefork_only_settings(
            conf=conf,
            options=options,
            platform="linux",
        )

    assert conf.worker_max_memory_per_child == 512_000
    assert options["max_memory_per_child"] == 512_000
    assert caplog.text == ""


def test_celery_app_defaults_are_non_eager_and_include_heartbeat():
    assert not celery_module.celery_app.conf.task_always_eager
    assert celery_module.celery_app.conf.worker_direct is True
    assert celery_module.celery_app.conf.timezone == "UTC"
    assert celery_module.HeartbeatStep in celery_module.celery_app.steps["worker"]


@pytest.mark.skipif(os.name != "posix", reason="POSIX Beat termination signals")
@pytest.mark.parametrize("signal_name", ["SIGTERM", "SIGINT"])
def test_desktop_beat_stop_in_finalizer_preserves_dispatched_entry(
    tmp_path, signal_name
):
    program = """
import shelve
import signal
import sys
from celery.beat import PersistentScheduler, Service
from app.workers.celery_app import celery_app

path, signum = sys.argv[1], getattr(signal, sys.argv[2])
entry = 'recover-job-dispatches'

class Result:
    def __del__(self):
        signal.raise_signal(signum)

class StopDuringTick(PersistentScheduler):
    def tick(self):
        self.reserve(self.schedule[entry])
        result = Result()
        del result
        assert self.schedule[entry].total_run_count == 1
        return 0

service = Service(app=celery_app, schedule_filename=path, scheduler_cls=StopDuringTick)
celery_app.Beat().install_sync_handler(service)
service.start()
with shelve.open(path, flag='r') as db:
    assert db['entries'][entry].total_run_count == 1
"""
    subprocess.run(
        [sys.executable, "-c", program, str(tmp_path / "schedule"), signal_name],
        check=True,
        timeout=10,
        env={
            **os.environ,
            "YOAO_DISABLE_DOTENV": "1",
            "YOAO_EDITION": "personal",
            "YOAO_RUNTIME": "desktop",
            "YOAO_DATA_DIR": str(tmp_path),
        },
    )
