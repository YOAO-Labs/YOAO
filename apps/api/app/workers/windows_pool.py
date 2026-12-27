"""Opt-in Celery pool for the Windows personal desktop runtime."""

from __future__ import annotations

from dataclasses import dataclass, field
import importlib
import logging
import multiprocessing
import os
import signal
import sys
from concurrent.futures import ThreadPoolExecutor
from multiprocessing.connection import Connection
from threading import Lock, RLock, Timer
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
_WARM_IDLE_TTL_SECONDS = 20.0
_MAX_TASKS_PER_WARM_CHILD = 64


def _run_with_soft_limit(app, hostname, name, target, args, kwargs, seconds, channel):
    task = app.tasks[name]
    orig_run = task.run
    orig_trace = getattr(task, "__trace__", None)
    soft_triggered = False

    def limited_run(*run_args, **run_kwargs):
        nonlocal soft_triggered
        guard = Lock()
        cancelled = False
        pending = False

        def expire():
            nonlocal pending, soft_triggered
            with guard:
                if cancelled:
                    return
                soft_triggered = True
                pending = True
                channel.send(None)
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
            return orig_run(*run_args, **run_kwargs)
        except SoftTimeLimitExceeded:
            soft_triggered = True
            raise
        finally:
            with guard:
                cancelled = True
                pending = False
            timer.cancel()
            timer.join()
            signal.signal(signal.SIGINT, previous)

    task.run = limited_run
    task.__trace__ = build_tracer(name, task, app.loader, hostname, app=app)
    try:
        outcome = target(*args, **kwargs)
    finally:
        task.run = orig_run
        task.__trace__ = orig_trace
    return outcome, soft_triggered


def _execute(channel: Connection) -> None:
    with channel:
        hostname, includes = channel.recv()
        os.environ.setdefault("OPENBLAS_NUM_THREADS", "1")
        from app.workers.celery_app import celery_app

        celery_app.conf.include = includes
        process_initializer(celery_app, hostname)
        setup_worker_optimizations(celery_app, hostname)
        loaded_modules = set(includes)
        channel.send(None)

        while True:
            try:
                message = channel.recv()
            except (EOFError, OSError):
                break
            if message is None:
                break
            module, (target, args, kwargs), soft_timeout = message
            if module and module not in loaded_modules:
                importlib.import_module(module)
                loaded_modules.add(module)
            task_name = args[0]
            task = celery_app.tasks.get(task_name)
            if task is not None and getattr(task, "__trace__", None) is None:
                task.__trace__ = build_tracer(
                    task_name, task, celery_app.loader, hostname, app=celery_app
                )
            if soft_timeout:
                outcome, soft_triggered = _run_with_soft_limit(
                    celery_app,
                    hostname,
                    task_name,
                    target,
                    args,
                    kwargs,
                    soft_timeout,
                    channel,
                )
            else:
                outcome = target(*args, **kwargs)
                soft_triggered = False
            channel.send(("result", outcome, soft_triggered))
            if soft_triggered:
                break


@dataclass
class _WarmSlot:
    process: object
    channel: Connection
    job: object
    tasks_run: int = 0
    last_used: float = field(default_factory=monotonic)


def _outcome_is_clean(outcome: object) -> bool:
    if isinstance(outcome, ExceptionInfo):
        return False
    if isinstance(outcome, tuple) and outcome:
        return outcome[0] == 0
    return True


class TaskPool(BasePool):
    """Control threads supervise Job-Object-isolated Windows task workers.

    Cleanly completed tasks with zero leftover descendant processes may reuse a
    warm Job-isolated child up to ``_MAX_TASKS_PER_WARM_CHILD`` runs or
    ``_WARM_IDLE_TTL_SECONDS`` idle time; any failure, timeout, cancellation,
    uncaught soft timeout, or leftover descendant immediately kills the entire
    Job Object process tree.
    """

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
        self._reap_lock = Lock()
        self._lock = RLock()
        self._active = {}
        self._idle: list[_WarmSlot] = []
        self._idle_timer: Timer | None = None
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

    def _spawn_slot(self, hostname: str, module: str) -> _WarmSlot:
        from app.workers.windows_job import ProcessJob

        if os.environ.get("YOAO_SUPERVISOR_SERVICE"):
            from multiprocessing.connection import PipeConnection
            from yoao_native import windows_task_pipe

            parent, child = map(PipeConnection, windows_task_pipe())
        else:
            parent, child = _spawn.Pipe()
        process = _spawn.Process(target=_execute, args=(child,))
        try:
            process.start()
        except Exception:
            parent.close()
            child.close()
            raise
        child.close()
        job = None
        try:
            job = ProcessJob(process.sentinel, self.memory_kib)
            parent.send((hostname, (module, *self._hooks)))
            if not parent.poll(self.app.conf.worker_proc_alive_timeout):
                raise WorkerLostError(
                    "Windows task process failed to initialize in time"
                )
            parent.recv()
            return _WarmSlot(process=process, channel=parent, job=job)
        except Exception:
            if job is not None:
                try:
                    job.stop()
                except Exception:
                    pass
                try:
                    job.close()
                except Exception:
                    pass
            try:
                parent.close()
            except Exception:
                pass
            if process.is_alive():
                process.kill()
            process.join()
            process.close()
            raise

    @staticmethod
    def _retire_slot(slot: _WarmSlot, *, graceful: bool = False) -> None:
        if graceful and slot.process.is_alive():
            try:
                slot.channel.send(None)
                slot.process.join(timeout=2.0)
            except Exception:
                pass
        try:
            if slot.process.is_alive() or slot.job.active_process_count() > 0:
                slot.job.stop()
        except Exception:
            pass
        try:
            slot.channel.close()
        except Exception:
            pass
        try:
            slot.job.close()
        except Exception:
            pass
        try:
            if slot.process.is_alive():
                slot.process.kill()
            slot.process.join(timeout=5.0)
            slot.process.close()
        except Exception:
            pass

    def _acquire_slot(self, hostname: str, module: str) -> _WarmSlot:
        stale: list[_WarmSlot] = []
        chosen: _WarmSlot | None = None
        now = monotonic()
        with self._lock:
            while self._idle:
                candidate = self._idle.pop()
                if (
                    now - candidate.last_used <= _WARM_IDLE_TTL_SECONDS
                    and candidate.process.is_alive()
                    and candidate.job.active_process_count() == 1
                ):
                    chosen = candidate
                    break
                stale.append(candidate)
        for slot in stale:
            self._retire_slot(slot, graceful=False)
        if chosen is not None:
            return chosen
        return self._spawn_slot(hostname, module)

    def _schedule_idle_reap_locked(self) -> None:
        if self._idle_timer is not None or not self._idle:
            return
        oldest = min(slot.last_used for slot in self._idle)
        delay = max(0.05, _WARM_IDLE_TTL_SECONDS - (monotonic() - oldest))
        timer = Timer(delay, self._reap_expired_idle)
        timer.daemon = True
        self._idle_timer = timer
        timer.start()

    def _reap_expired_idle(self) -> None:
        with self._reap_lock:
            expired: list[_WarmSlot] = []
            now = monotonic()
            with self._lock:
                self._idle_timer = None
                kept: list[_WarmSlot] = []
                for slot in self._idle:
                    if (
                        now - slot.last_used >= _WARM_IDLE_TTL_SECONDS
                        or not slot.process.is_alive()
                    ):
                        expired.append(slot)
                    else:
                        kept.append(slot)
                self._idle = kept
                if self._idle:
                    self._schedule_idle_reap_locked()
            for slot in expired:
                self._retire_slot(slot, graceful=True)

    def _run(self, task, accept, timeout, soft_timeout, timeout_callback):
        hostname = self.options["initargs"][1]
        name = task[1][0]
        module = type(self.app.tasks[name]).__module__
        slot = self._acquire_slot(hostname, module)
        pid = slot.process.pid
        channel = slot.channel
        job = slot.job
        reusable = False
        try:
            with self._lock:
                if self._state == self.TERMINATE:
                    return None
                self._active[pid] = job
                accept(pid, monotonic())
                if pid not in self._active:
                    return None
            if timeout and soft_timeout and soft_timeout >= timeout:
                soft_timeout = None
            channel.send((module, task, soft_timeout))
            deadline = monotonic() + timeout if timeout else None
            while channel.poll(
                None if deadline is None else max(0, deadline - monotonic())
            ):
                payload = channel.recv()
                if payload is None:
                    timeout_callback(soft=True, timeout=soft_timeout)
                    continue
                _, outcome, soft_triggered = payload
                slot.tasks_run += 1
                with self._lock:
                    still_active = pid in self._active
                    shutting_down = self._state == self.TERMINATE
                if (
                    still_active
                    and not shutting_down
                    and not soft_triggered
                    and _outcome_is_clean(outcome)
                    and slot.tasks_run < _MAX_TASKS_PER_WARM_CHILD
                    and slot.process.is_alive()
                    and job.active_process_count() == 1
                ):
                    reusable = True
                return outcome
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
            returned = False
            with self._lock:
                self._active.pop(pid, None)
                if (
                    reusable
                    and self._state != self.TERMINATE
                    and len(self._idle) < self.limit
                ):
                    slot.last_used = monotonic()
                    self._idle.append(slot)
                    self._schedule_idle_reap_locked()
                    returned = True
            if not returned:
                self._retire_slot(slot, graceful=False)

    def terminate_job(self, pid, signal=None):
        with self._lock:
            job = self._active.get(pid)
            if job is not None:
                job.stop()
                del self._active[pid]

    def _drain_idle_slots(self, *, graceful: bool) -> None:
        with self._reap_lock:
            with self._lock:
                if self._idle_timer is not None:
                    self._idle_timer.cancel()
                    self._idle_timer = None
                slots = list(self._idle)
                self._idle.clear()
            for slot in slots:
                self._retire_slot(slot, graceful=graceful)

    def on_stop(self):
        self._executor.shutdown()
        self._drain_idle_slots(graceful=True)

    def on_terminate(self):
        errors: list[Exception] = []
        try:
            with self._lock:
                active_pids = list(self._active)
            for pid in active_pids:
                try:
                    self.terminate_job(pid)
                except Exception as exc:
                    errors.append(exc)
        finally:
            self._drain_idle_slots(graceful=False)
            self._executor.shutdown(cancel_futures=True)
        if errors:
            raise errors[0]


def _report_callback_error(future):
    if not future.cancelled() and (error := future.exception()):
        log.error("Windows task completion callback failed", exc_info=error)
