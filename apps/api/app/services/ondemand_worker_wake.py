from __future__ import annotations

from collections.abc import Callable, Mapping, Sequence
from dataclasses import dataclass, field
import json
import logging
import os
from pathlib import Path
import subprocess
import threading
import time
from typing import Any

log = logging.getLogger(__name__)

ON_DEMAND_QUEUE_TO_SERVICE: Mapping[str, str] = {
    "export": "celery-worker-export",
    "image-pyramid": "celery-worker-image-pyramid",
}

ON_DEMAND_SERVICE_TO_QUEUES: Mapping[str, tuple[str, ...]] = {
    "celery-worker-export": ("export",),
    "celery-worker-image-pyramid": ("image-pyramid",),
}

ALWAYS_ON_CRITICAL_QUEUES: frozenset[str] = frozenset(
    {
        "default",
        "media",
        "cleanup",
        "audit",
        "maintenance",
        "gpu.control",
        "jobs.recovery",
    }
)

TRAINING_EXECUTOR_NON_CELERY_MARKERS: frozenset[str] = frozenset(
    {
        "training",
        "trainer",
        "training-executor",
        "online-learning-executor",
    }
)


class OnDemandWakePolicyError(ValueError):
    pass


@dataclass(frozen=True)
class TrainingExecutorLeaseGuard:
    slot_id: str
    attempt_log_verified: bool
    lease_recovery_completed: bool

    def require_ready_for_transition(self) -> None:
        if not self.slot_id.strip():
            raise OnDemandWakePolicyError("training executor slot_id is required")
        if not self.attempt_log_verified:
            raise OnDemandWakePolicyError(
                "training executor attempt log check must complete before start/stop"
            )
        if not self.lease_recovery_completed:
            raise OnDemandWakePolicyError(
                "training executor lease recovery check must complete before start/stop"
            )


@dataclass(frozen=True)
class WakeCommandResult:
    ok: bool
    service: str
    action: str
    state: str
    pid: int | None = None
    pending: int | None = None
    error: str | None = None
    debounced: bool = False


def resolve_on_demand_service_for_queue(queue_or_service: str) -> str | None:
    cleaned = queue_or_service.strip()
    if cleaned in TRAINING_EXECUTOR_NON_CELERY_MARKERS:
        return None
    if cleaned in ON_DEMAND_QUEUE_TO_SERVICE:
        return ON_DEMAND_QUEUE_TO_SERVICE[cleaned]
    if cleaned in ON_DEMAND_SERVICE_TO_QUEUES:
        return cleaned
    return None


def is_on_demand_celery_group(queue_or_service: str) -> bool:
    return resolve_on_demand_service_for_queue(queue_or_service) is not None


def _default_host_command_runner(
    argv: Sequence[str], timeout_secs: float
) -> tuple[int, str, str]:
    proc = subprocess.run(
        list(argv),
        capture_output=True,
        text=True,
        timeout=timeout_secs,
        check=False,
    )
    return proc.returncode, proc.stdout, proc.stderr


def query_redis_queue_depth(
    redis_url: str, queue_name: str, *, timeout_secs: float = 2.0
) -> int:
    import redis

    client = redis.Redis.from_url(
        redis_url,
        socket_connect_timeout=timeout_secs,
        socket_timeout=timeout_secs,
    )
    try:
        return int(client.llen(queue_name))
    finally:
        client.close()


@dataclass
class OnDemandWorkerWakeClient:
    host_bin: Path
    state_dir: Path
    service_slot: str = "default"
    startup_grace_ms: int = 250
    command_timeout_secs: float = 15.0
    cooldown_secs: float = 0.0
    runner: Callable[[Sequence[str], float], tuple[int, str, str]] = (
        _default_host_command_runner
    )
    clock: Callable[[], float] = time.monotonic
    _lock: threading.Lock = field(
        default_factory=threading.Lock, init=False, repr=False
    )
    _last_wake_at: dict[str, float] = field(
        default_factory=dict, init=False, repr=False
    )

    @classmethod
    def from_env(
        cls, env: Mapping[str, str] | None = None
    ) -> OnDemandWorkerWakeClient | None:
        source = os.environ if env is None else env
        raw_bin = source.get("YOAO_HOST_BIN", "").strip()
        raw_state = source.get("YOAO_HOST_STATE_DIR", "").strip()
        if not raw_bin or not raw_state:
            return None
        slot = source.get("YOAO_HOST_SERVICE_SLOT", "default").strip() or "default"
        return cls(
            host_bin=Path(raw_bin),
            state_dir=Path(raw_state),
            service_slot=slot,
        )

    def _run_host_json(
        self, args: Sequence[str], service: str, pending: int | None = None
    ) -> WakeCommandResult:
        argv = [
            str(self.host_bin),
            "--state-dir",
            str(self.state_dir),
            "--service-slot",
            self.service_slot,
            *args,
        ]
        try:
            rc, stdout, stderr = self.runner(argv, self.command_timeout_secs)
        except Exception as exc:
            return WakeCommandResult(
                ok=False,
                service=service,
                action="error",
                state="unknown",
                pending=pending,
                error=str(exc),
            )
        payload: dict[str, Any] = {}
        raw = stdout.strip() or stderr.strip()
        if raw:
            try:
                parsed = json.loads(raw)
                if isinstance(parsed, dict):
                    payload = parsed
            except json.JSONDecodeError:
                payload = {"error": raw}
        ok = rc == 0 and bool(payload.get("ok", rc == 0))
        return WakeCommandResult(
            ok=ok,
            service=str(payload.get("service") or service),
            action=str(payload.get("action") or ("ok" if ok else "error")),
            state=str(payload.get("state") or ("active" if ok else "unknown")),
            pid=int(payload["pid"]) if payload.get("pid") is not None else None,
            pending=int(payload["pending"])
            if payload.get("pending") is not None
            else pending,
            error=str(payload.get("error"))
            if payload.get("error")
            else (None if ok else stderr.strip() or f"exit={rc}"),
        )

    def notify_enqueue(
        self,
        queue_or_service: str,
        *,
        force: bool = False,
    ) -> WakeCommandResult | None:
        cleaned = queue_or_service.strip()
        if cleaned in TRAINING_EXECUTOR_NON_CELERY_MARKERS:
            raise OnDemandWakePolicyError(
                "training executor is not a Celery worker and must use slot/attempt/lease lifecycle"
            )
        service = resolve_on_demand_service_for_queue(cleaned)
        if service is None:
            return None

        now = self.clock()
        if not force and self.cooldown_secs > 0.0:
            with self._lock:
                prev = self._last_wake_at.get(service)
                if prev is not None and (now - prev) < self.cooldown_secs:
                    return WakeCommandResult(
                        ok=True,
                        service=service,
                        action="debounced",
                        state="active",
                        debounced=True,
                    )
                self._last_wake_at[service] = now
        else:
            with self._lock:
                self._last_wake_at[service] = now

        result = self._run_host_json(
            [
                "wake",
                "--service",
                service,
                "--startup-grace-ms",
                str(self.startup_grace_ms),
            ],
            service=service,
        )
        if not result.ok:
            with self._lock:
                self._last_wake_at.pop(service, None)
        return result

    def reconcile_service(
        self,
        queue_or_service: str,
        *,
        pending: int,
    ) -> WakeCommandResult:
        service = resolve_on_demand_service_for_queue(queue_or_service)
        if service is None:
            raise OnDemandWakePolicyError(
                f"{queue_or_service!r} is not an allowed on-demand Celery service group"
            )
        bounded_pending = max(0, int(pending))
        return self._run_host_json(
            [
                "reconcile",
                "--service",
                service,
                "--pending",
                str(bounded_pending),
                "--startup-grace-ms",
                str(self.startup_grace_ms),
            ],
            service=service,
            pending=bounded_pending,
        )

    def reconcile_pending_queues(
        self,
        *,
        broker_depth_probe: Callable[[str], int],
        pending_jobs_probe: Callable[[str], int] | None = None,
        groups: Sequence[str] = ("export", "image-pyramid"),
    ) -> dict[str, WakeCommandResult]:
        results: dict[str, WakeCommandResult] = {}
        for group in groups:
            service = resolve_on_demand_service_for_queue(group)
            if service is None:
                raise OnDemandWakePolicyError(
                    f"{group!r} is not an allowed on-demand Celery service group"
                )
            total_pending = 0
            for queue_name in ON_DEMAND_SERVICE_TO_QUEUES[service]:
                total_pending += max(0, int(broker_depth_probe(queue_name)))
                if pending_jobs_probe is not None:
                    total_pending += max(0, int(pending_jobs_probe(queue_name)))
            results[service] = self.reconcile_service(service, pending=total_pending)
        return results


def configured_on_demand_services(
    env: Mapping[str, str] | None = None,
) -> tuple[str, ...]:
    source = os.environ if env is None else env
    raw = source.get("YOAO_ONDEMAND_SERVICES", "").strip()
    if not raw:
        return ()
    resolved: list[str] = []
    for item in raw.split(","):
        service = resolve_on_demand_service_for_queue(item)
        if service and service not in resolved:
            resolved.append(service)
    return tuple(resolved)


class OnDemandPublisherWakeDispatcher:
    """Non-blocking, coalescing wake dispatcher for production Celery publishers."""

    def __init__(
        self,
        client: OnDemandWorkerWakeClient,
        *,
        allowed_services: Sequence[str] | None = None,
    ) -> None:
        self.client = client
        self.allowed_services: frozenset[str] = (
            frozenset(allowed_services)
            if allowed_services is not None
            else frozenset(ON_DEMAND_SERVICE_TO_QUEUES.keys())
        )
        self._cond = threading.Condition()
        self._pending: set[str] = set()
        self._stopped = False
        self._thread: threading.Thread | None = None

    def _ensure_thread_locked(self) -> None:
        if self._thread is not None and self._thread.is_alive():
            return
        self._stopped = False
        self._thread = threading.Thread(
            target=self._run_loop,
            name="yoao-ondemand-wake",
            daemon=True,
        )
        self._thread.start()

    def notify_queue_published(self, queue_or_service: str) -> bool:
        service = resolve_on_demand_service_for_queue(queue_or_service)
        if service is None or service not in self.allowed_services:
            return False
        with self._cond:
            if self._stopped:
                return False
            self._pending.add(service)
            self._ensure_thread_locked()
            self._cond.notify()
        return True

    def stop(self, *, timeout_secs: float = 2.0) -> None:
        with self._cond:
            self._stopped = True
            self._pending.clear()
            self._cond.notify_all()
            thread = self._thread
        if thread is not None and thread.is_alive():
            thread.join(timeout=timeout_secs)

    def _run_loop(self) -> None:
        while True:
            with self._cond:
                while not self._pending and not self._stopped:
                    self._cond.wait(timeout=1.0)
                if self._stopped:
                    return
                batch = sorted(self._pending)
                self._pending.clear()
            for service in batch:
                result = self.client.notify_enqueue(service)
                if result is not None and not result.ok:
                    log.warning(
                        "on-demand wake failed for %s: %s",
                        service,
                        result.error or result.action,
                    )


_DISPATCHER_LOCK = threading.Lock()
_DISPATCHER_KEY: tuple[str, str, str, str] | None = None
_DISPATCHER: OnDemandPublisherWakeDispatcher | None = None


def get_publisher_wake_dispatcher(
    env: Mapping[str, str] | None = None,
) -> OnDemandPublisherWakeDispatcher | None:
    global _DISPATCHER, _DISPATCHER_KEY
    source = os.environ if env is None else env
    raw_bin = source.get("YOAO_HOST_BIN", "").strip()
    raw_state = source.get("YOAO_HOST_STATE_DIR", "").strip()
    if not raw_bin or not raw_state:
        return None
    slot = source.get("YOAO_HOST_SERVICE_SLOT", "default").strip() or "default"
    raw_services = source.get("YOAO_ONDEMAND_SERVICES", "").strip()
    key = (raw_bin, raw_state, slot, raw_services)
    with _DISPATCHER_LOCK:
        if _DISPATCHER is not None and _DISPATCHER_KEY == key:
            return _DISPATCHER
        if _DISPATCHER is not None:
            _DISPATCHER.stop(timeout_secs=0.5)
        client = OnDemandWorkerWakeClient(
            host_bin=Path(raw_bin),
            state_dir=Path(raw_state),
            service_slot=slot,
            cooldown_secs=0.5,
        )
        services = configured_on_demand_services(source)
        _DISPATCHER = OnDemandPublisherWakeDispatcher(
            client,
            allowed_services=services if services else None,
        )
        _DISPATCHER_KEY = key
        return _DISPATCHER


def reset_publisher_wake_dispatcher() -> None:
    global _DISPATCHER, _DISPATCHER_KEY
    with _DISPATCHER_LOCK:
        if _DISPATCHER is not None:
            _DISPATCHER.stop(timeout_secs=1.0)
        _DISPATCHER = None
        _DISPATCHER_KEY = None


def notify_on_demand_publish(
    queue_or_service: str | None,
    *,
    env: Mapping[str, str] | None = None,
) -> bool:
    if not queue_or_service:
        return False
    if resolve_on_demand_service_for_queue(queue_or_service) is None:
        return False
    dispatcher = get_publisher_wake_dispatcher(env)
    if dispatcher is None:
        return False
    return dispatcher.notify_queue_published(queue_or_service)


class OnDemandQueueReconciler:
    """Periodic broker-depth reconciler covering startup backlog, missed wakes, and redelivery."""

    def __init__(
        self,
        client: OnDemandWorkerWakeClient,
        *,
        broker_url: str,
        services: Sequence[str] = (
            "celery-worker-export",
            "celery-worker-image-pyramid",
        ),
        interval_secs: float = 1.0,
        broker_depth_probe: Callable[[str], int] | None = None,
    ) -> None:
        self.client = client
        self.broker_url = broker_url
        self.services = tuple(
            s
            for s in (resolve_on_demand_service_for_queue(item) for item in services)
            if s is not None
        )
        self.interval_secs = max(0.2, min(30.0, float(interval_secs)))
        self._custom_probe = broker_depth_probe
        self._redis = None
        self._stop_event = threading.Event()
        self._thread: threading.Thread | None = None

    @classmethod
    def from_env(
        cls,
        *,
        broker_url: str,
        env: Mapping[str, str] | None = None,
    ) -> OnDemandQueueReconciler | None:
        source = os.environ if env is None else env
        client = OnDemandWorkerWakeClient.from_env(source)
        services = configured_on_demand_services(source)
        if client is None or not services:
            return None
        raw_interval = source.get(
            "YOAO_ONDEMAND_RECONCILE_INTERVAL_SECS", "1.0"
        ).strip()
        try:
            interval = float(raw_interval)
        except ValueError:
            interval = 1.0
        return cls(
            client,
            broker_url=broker_url,
            services=services,
            interval_secs=interval,
        )

    def _probe_queue_depth(self, queue_name: str) -> int:
        if self._custom_probe is not None:
            return max(0, int(self._custom_probe(queue_name)))
        import redis  # noqa: PLC0415

        if self._redis is None:
            self._redis = redis.Redis.from_url(
                self.broker_url,
                socket_connect_timeout=1.5,
                socket_timeout=1.5,
            )
        return max(0, int(self._redis.llen(queue_name)))

    def reconcile_once(self) -> dict[str, WakeCommandResult]:
        results: dict[str, WakeCommandResult] = {}
        for service in self.services:
            queues = ON_DEMAND_SERVICE_TO_QUEUES.get(service, ())
            depth = 0
            for queue_name in queues:
                try:
                    depth += self._probe_queue_depth(queue_name)
                except Exception as exc:
                    log.debug(
                        "on-demand queue depth probe failed for %s: %s", queue_name, exc
                    )
                    if self._redis is not None:
                        try:
                            self._redis.close()
                        except Exception:
                            pass
                        self._redis = None
                    depth = -1
                    break
            if depth > 0:
                res = self.client.reconcile_service(service, pending=depth)
                results[service] = res
                if not res.ok:
                    log.warning(
                        "on-demand reconcile failed for %s (pending=%d): %s",
                        service,
                        depth,
                        res.error or res.action,
                    )
        return results

    def start(self) -> None:
        if not self.services:
            return
        if self._thread is not None and self._thread.is_alive():
            return
        self._stop_event.clear()
        self._thread = threading.Thread(
            target=self._run_loop,
            name="yoao-ondemand-reconciler",
            daemon=True,
        )
        self._thread.start()

    def stop(self, *, timeout_secs: float = 2.0) -> None:
        self._stop_event.set()
        if self._thread is not None and self._thread.is_alive():
            self._thread.join(timeout=timeout_secs)
        if self._redis is not None:
            try:
                self._redis.close()
            except Exception:
                pass
            self._redis = None

    def _run_loop(self) -> None:
        if not self._stop_event.wait(0.2):
            self.reconcile_once()
        while not self._stop_event.wait(self.interval_secs):
            self.reconcile_once()
