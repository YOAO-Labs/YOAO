from __future__ import annotations

from collections.abc import Callable, Mapping, Sequence
from dataclasses import dataclass, field
import json
import os
from pathlib import Path
import subprocess
import threading
import time
from typing import Any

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

        return self._run_host_json(
            [
                "wake",
                "--service",
                service,
                "--startup-grace-ms",
                str(self.startup_grace_ms),
            ],
            service=service,
        )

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
