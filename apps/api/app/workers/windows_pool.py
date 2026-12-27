"""Opt-in Celery pool for the Windows personal desktop runtime."""

from __future__ import annotations

import logging
import multiprocessing
import os
import signal
import sys
from concurrent.futures import ThreadPoolExecutor
from contextlib import contextmanager
from multiprocessing.connection import Connection
from threading import RLock, Timer
from time import monotonic

from billiard.einfo import ExceptionInfo
from billiard.exceptions import (
    SoftTimeLimitExceeded,
    TimeLimitExceeded,
    WorkerLostError,
)
from celery.app.trace import build_tracer, setup_worker_optimizations
from celery.concurrency.base import BasePool
from celery.concurrency.prefork import process_initializer
from celery.exceptions import ImproperlyConfigured

log = logging.getLogger(__name__)
_spawn = multiprocessing.get_context("spawn")


def _install_soft_limit(app, hostname, name, seconds, channel):
    task = app.tasks[name]
    run = task.run

    def limited_run(*args, **kwargs):
        pending = False

        def expire():
            nonlocal pending
            channel.send(None)
            pending = True
            signal.raise_signal(signal.SIGINT)

        def interrupt(signum, frame):
            nonlocal pending
            if pending:
                pending = False
                raise SoftTimeLimitExceeded()

        timer = Timer(seconds, expire)
        previous = signal.signal(signal.SIGINT, interrupt)
        timer.start()
        try:
            return run(*args, **kwargs)
        finally:
            signal.signal(signal.SIGINT, previous)
            timer.cancel()
            timer.join()

    task.run = limited_run
    task.__trace__ = build_tracer(name, task, app.loader, hostname, app=app)


def _execute(channel: Connection) -> None:
    with channel:
        hostname, includes = channel.recv()
        os.environ.setdefault("OPENBLAS_NUM_THREADS", "1")
        from app.workers.celery_app import celery_app

        celery_app.conf.include = includes
        process_initializer(celery_app, hostname)
        setup_worker_optimizations(celery_app, hostname)
        channel.send(None)
        (target, args, kwargs), soft_timeout = channel.recv()
        if soft_timeout:
            _install_soft_limit(celery_app, hostname, args[0], soft_timeout, channel)
        channel.send(target(*args, **kwargs))


class TaskPool(BasePool):
    """Control threads supervise one disposable, separately killable tree per task."""

    signal_safe = False

    def on_start(self):
        from app.assembly.builders import collect_celery_includes
        from app.config import settings

        if sys.platform != "win32" or not (
            settings.yoao_edition == "personal" and settings.yoao_runtime == "desktop"
        ):
            raise ImproperlyConfigured(
                "Windows task isolation requires personal desktop"
            )
        self.memory_kib = self.options["max_memory_per_child"]
        if not self.memory_kib or not 0 < self.memory_kib <= sys.maxsize // 1024:
            raise ImproperlyConfigured(
                "provide a positive --max-memory-per-child in KiB"
            )
        task_modules = {type(task).__module__ for task in self.app.tasks.values()}
        deferred = task_modules.intersection(collect_celery_includes())
        self._hooks = tuple(m for m in self.app.conf.include if m not in deferred)
        self._lock = RLock()
        self._active = {}
        self._executor = ThreadPoolExecutor(max_workers=self.limit)

    def on_apply(
        self,
        target,
        args,
        kwargs,
        *,
        accept_callback,
        callback,
        error_callback,
        timeout_callback,
        timeout=None,
        soft_timeout=None,
        **options,
    ):
        def supervise():
            try:
                result = self._run(
                    (target, args, kwargs),
                    accept_callback,
                    timeout or self.options.get("timeout"),
                    soft_timeout or self.options.get("soft_timeout"),
                    timeout_callback,
                )
            except TimeLimitExceeded as exc:
                error_callback(ExceptionInfo())
                timeout_callback(soft=False, timeout=exc.args[0])
            except Exception:
                error_callback(ExceptionInfo())
            else:
                if result is not None:
                    callback(result)

        self._executor.submit(supervise).add_done_callback(_report_callback_error)

    @contextmanager
    def _process(self):
        from app.workers.windows_job import ProcessJob

        if os.environ.get("YOAO_SUPERVISOR_SERVICE"):
            from multiprocessing.connection import PipeConnection
            from yoao_native import windows_task_pipe

            parent, child = map(PipeConnection, windows_task_pipe())
        else:
            parent, child = _spawn.Pipe()
        with parent, child:
            process = _spawn.Process(target=_execute, args=(child,))
            process.start()
            child.close()
            try:
                job = ProcessJob(process.sentinel, self.memory_kib)
                try:
                    yield process.pid, parent, job
                finally:
                    job.close()
            finally:
                if process.is_alive():
                    process.kill()
                process.join()
                process.close()

    def _run(self, task, accept, timeout, soft_timeout, timeout_callback):
        with self._process() as (pid, channel, job):
            try:
                with self._lock:
                    if self._state == self.TERMINATE:
                        return None
                    self._active[pid] = job
                    accept(pid, monotonic())
                    if pid not in self._active:
                        return None
                hostname = self.options["initargs"][1]
                name = task[1][0]
                module = type(self.app.tasks[name]).__module__
                channel.send((hostname, (module, *self._hooks)))
                if not channel.poll(self.app.conf.worker_proc_alive_timeout):
                    raise WorkerLostError(
                        "Windows task process failed to initialize in time"
                    )
                channel.recv()
                with self._lock:
                    if pid not in self._active:
                        return None
                if timeout and soft_timeout and soft_timeout >= timeout:
                    soft_timeout = None
                channel.send((task, soft_timeout))
                deadline = monotonic() + timeout if timeout else None
                while channel.poll(
                    None if deadline is None else max(0, deadline - monotonic())
                ):
                    result = channel.recv()
                    if result is not None:
                        return result
                    timeout_callback(soft=True, timeout=soft_timeout)
                with self._lock:
                    if pid not in self._active:
                        return None
                    job.stop()
                raise TimeLimitExceeded(timeout)
            except (EOFError, ConnectionError) as exc:
                with self._lock:
                    if pid not in self._active:
                        return None
                raise WorkerLostError(f"Windows task process {pid} exited") from exc
            finally:
                with self._lock:
                    self._active.pop(pid, None)

    def terminate_job(self, pid, signal=None):
        with self._lock:
            job = self._active.get(pid)
            if job is not None:
                job.stop()
                del self._active[pid]

    def on_stop(self):
        self._executor.shutdown()

    def on_terminate(self):
        with self._lock:
            for pid in list(self._active):
                self.terminate_job(pid)
        self._executor.shutdown(cancel_futures=True)


def _report_callback_error(future):
    if not future.cancelled() and (error := future.exception()):
        log.error("Windows task completion callback failed", exc_info=error)
