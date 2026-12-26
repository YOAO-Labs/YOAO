from __future__ import annotations

from collections.abc import Callable
from dataclasses import dataclass, field
from enum import Enum
import os
from pathlib import Path
import signal
import threading
import time
from typing import Any


class OnDemandConsumerState(str, Enum):
    SUBSCRIBING = "subscribing"
    READY = "ready"
    ACTIVE = "active"
    DRAINING = "draining"
    EXITED = "exited"


ALLOWED_TRANSITIONS: dict[OnDemandConsumerState, frozenset[OnDemandConsumerState]] = {
    OnDemandConsumerState.SUBSCRIBING: frozenset(
        {OnDemandConsumerState.READY, OnDemandConsumerState.EXITED}
    ),
    OnDemandConsumerState.READY: frozenset(
        {
            OnDemandConsumerState.ACTIVE,
            OnDemandConsumerState.DRAINING,
            OnDemandConsumerState.EXITED,
        }
    ),
    OnDemandConsumerState.ACTIVE: frozenset(
        {
            OnDemandConsumerState.READY,
            OnDemandConsumerState.DRAINING,
            OnDemandConsumerState.EXITED,
        }
    ),
    OnDemandConsumerState.DRAINING: frozenset(
        {
            OnDemandConsumerState.READY,
            OnDemandConsumerState.ACTIVE,
            OnDemandConsumerState.EXITED,
        }
    ),
    OnDemandConsumerState.EXITED: frozenset(),
}


class InvalidLifecycleTransitionError(RuntimeError):
    pass


class SubscriptionNotReadyError(RuntimeError):
    pass


@dataclass(frozen=True)
class DrainDecision:
    action: str
    state: OnDemandConsumerState
    re_wake_emitted: bool = False
    pending_detected: int = 0


@dataclass
class PublicationFence:
    _lock: threading.Lock = field(
        default_factory=threading.Lock, init=False, repr=False
    )
    _published: dict[str, str] = field(default_factory=dict, init=False, repr=False)

    def try_publish(self, artifact_key: str, attempt_token: str) -> bool:
        with self._lock:
            existing = self._published.get(artifact_key)
            if existing is not None:
                return False
            self._published[artifact_key] = attempt_token
            return True

    def owner_of(self, artifact_key: str) -> str | None:
        with self._lock:
            return self._published.get(artifact_key)


def _atomic_write_state(path: Path | None, label: str) -> None:
    if path is None:
        return
    try:
        path.parent.mkdir(parents=True, exist_ok=True)
        tmp = path.with_suffix(".tmp")
        tmp.write_text(f"{label}\n", encoding="utf-8")
        os.replace(tmp, path)
    except OSError:
        pass


class OnDemandConsumerLifecycle:
    def __init__(
        self,
        *,
        service_name: str,
        queues: tuple[str, ...],
        idle_timeout_secs: float = 120.0,
        state_file: Path | None = None,
        wake_file: Path | None = None,
        clock: Callable[[], float] = time.monotonic,
        cancel_consumer: Callable[[], None] | None = None,
        resume_consumer: Callable[[], None] | None = None,
        pending_backlog_probe: Callable[[], int] | None = None,
        re_wake_callback: Callable[[str], Any] | None = None,
        allow_resume_from_drain: bool = True,
    ) -> None:
        if idle_timeout_secs <= 0:
            raise ValueError("idle_timeout_secs must be > 0")
        self.service_name = service_name
        self.queues = tuple(queues)
        self.idle_timeout_secs = float(idle_timeout_secs)
        self.state_file = state_file
        self.wake_file = wake_file
        self._clock = clock
        self._cancel_consumer = cancel_consumer
        self._resume_consumer = resume_consumer
        self._pending_backlog_probe = pending_backlog_probe
        self._re_wake_callback = re_wake_callback
        self._allow_resume_from_drain = allow_resume_from_drain

        self._lock = threading.RLock()
        self._state = OnDemandConsumerState.SUBSCRIBING
        self._subscribed_queues: set[str] = set()
        self._active_tasks: set[str] = set()
        self._prefetched_tasks: set[str] = set()
        self._unacked_tasks: set[str] = set()
        self._idle_since: float | None = None
        self._consumer_cancelled = False
        self._re_wake_count = 0
        self._transition_history: list[OnDemandConsumerState] = [self._state]

    @property
    def state(self) -> OnDemandConsumerState:
        with self._lock:
            return self._state

    @property
    def transition_history(self) -> tuple[OnDemandConsumerState, ...]:
        with self._lock:
            return tuple(self._transition_history)

    @property
    def in_flight_count(self) -> int:
        with self._lock:
            return len(
                self._active_tasks | self._prefetched_tasks | self._unacked_tasks
            )

    @property
    def re_wake_count(self) -> int:
        with self._lock:
            return self._re_wake_count

    def _transition(self, target: OnDemandConsumerState) -> None:
        if target == self._state:
            return
        allowed = ALLOWED_TRANSITIONS.get(self._state, frozenset())
        if target not in allowed:
            raise InvalidLifecycleTransitionError(
                f"illegal lifecycle transition {self._state.value} -> {target.value}"
            )
        self._state = target
        self._transition_history.append(target)
        if target in {OnDemandConsumerState.READY, OnDemandConsumerState.ACTIVE}:
            _atomic_write_state(self.state_file, "active")
        elif target == OnDemandConsumerState.DRAINING:
            _atomic_write_state(self.state_file, "draining")
        elif target == OnDemandConsumerState.EXITED:
            _atomic_write_state(self.state_file, "dormant")

    def confirm_subscriptions_ready(
        self, subscribed_queues: set[str] | tuple[str, ...]
    ) -> None:
        with self._lock:
            if self._state != OnDemandConsumerState.SUBSCRIBING:
                raise InvalidLifecycleTransitionError(
                    f"cannot confirm subscriptions from state {self._state.value}"
                )
            observed = set(subscribed_queues)
            missing = set(self.queues) - observed
            if missing:
                raise SubscriptionNotReadyError(
                    f"missing required queue subscriptions for {self.service_name}: {sorted(missing)}"
                )
            self._subscribed_queues = observed
            self._idle_since = self._clock()
            self._transition(OnDemandConsumerState.READY)

    def on_task_prefetched(self, task_id: str) -> None:
        with self._lock:
            if self._state == OnDemandConsumerState.SUBSCRIBING:
                raise SubscriptionNotReadyError(
                    f"consumer {self.service_name} cannot accept task {task_id!r} before subscription readiness"
                )
            if self._state == OnDemandConsumerState.EXITED:
                raise InvalidLifecycleTransitionError(
                    f"consumer {self.service_name} already exited"
                )
            self._prefetched_tasks.add(task_id)
            self._unacked_tasks.add(task_id)
            self._idle_since = None
            if self._state == OnDemandConsumerState.READY:
                self._transition(OnDemandConsumerState.ACTIVE)

    def on_task_started(self, task_id: str) -> None:
        with self._lock:
            if self._state == OnDemandConsumerState.SUBSCRIBING:
                raise SubscriptionNotReadyError(
                    f"consumer {self.service_name} cannot start task {task_id!r} before subscription readiness"
                )
            if self._state == OnDemandConsumerState.EXITED:
                raise InvalidLifecycleTransitionError(
                    f"consumer {self.service_name} already exited"
                )
            self._prefetched_tasks.discard(task_id)
            self._active_tasks.add(task_id)
            self._unacked_tasks.add(task_id)
            self._idle_since = None
            if self._state == OnDemandConsumerState.READY:
                self._transition(OnDemandConsumerState.ACTIVE)

    def on_task_finished(self, task_id: str, *, acked: bool = True) -> None:
        with self._lock:
            self._active_tasks.discard(task_id)
            self._prefetched_tasks.discard(task_id)
            if acked:
                self._unacked_tasks.discard(task_id)
            if (
                self.in_flight_count == 0
                and self._state == OnDemandConsumerState.ACTIVE
            ):
                self._idle_since = self._clock()
                self._transition(OnDemandConsumerState.READY)

    def on_task_acked(self, task_id: str) -> None:
        with self._lock:
            self._unacked_tasks.discard(task_id)
            if (
                self.in_flight_count == 0
                and self._state == OnDemandConsumerState.ACTIVE
            ):
                self._idle_since = self._clock()
                self._transition(OnDemandConsumerState.READY)

    def _wake_signal_present(self) -> bool:
        return self.wake_file is not None and self.wake_file.is_file()

    def _clear_wake_signal(self) -> None:
        if self.wake_file is not None:
            try:
                self.wake_file.unlink(missing_ok=True)
            except OSError:
                pass

    def _probe_pending(self) -> int:
        if self._pending_backlog_probe is None:
            return 0
        try:
            return max(0, int(self._pending_backlog_probe()))
        except Exception:
            return 0

    def poll_idle(self) -> DrainDecision:
        with self._lock:
            if self._state == OnDemandConsumerState.SUBSCRIBING:
                return DrainDecision(action="subscribing", state=self._state)
            if self._state == OnDemandConsumerState.EXITED:
                return DrainDecision(action="exited", state=self._state)
            if self._state == OnDemandConsumerState.ACTIVE:
                return DrainDecision(action="busy", state=self._state)

            if self._state == OnDemandConsumerState.READY:
                if self.in_flight_count > 0:
                    self._transition(OnDemandConsumerState.ACTIVE)
                    return DrainDecision(action="busy", state=self._state)
                if self._idle_since is None:
                    self._idle_since = self._clock()
                    return DrainDecision(action="idle_waiting", state=self._state)
                elapsed = self._clock() - self._idle_since
                if elapsed < self.idle_timeout_secs:
                    return DrainDecision(action="idle_waiting", state=self._state)
                self._transition(OnDemandConsumerState.DRAINING)
                if not self._consumer_cancelled:
                    self._consumer_cancelled = True
                    if self._cancel_consumer is not None:
                        self._cancel_consumer()
                return self._evaluate_draining_locked()

            return self._evaluate_draining_locked()

    def _evaluate_draining_locked(self) -> DrainDecision:
        if self.in_flight_count > 0:
            return DrainDecision(action="draining_in_flight", state=self._state)

        wake_present = self._wake_signal_present()
        pending = self._probe_pending()
        if wake_present or pending > 0:
            self._clear_wake_signal()
            if self._allow_resume_from_drain and self._resume_consumer is not None:
                self._resume_consumer()
                self._consumer_cancelled = False
                self._idle_since = self._clock()
                self._transition(OnDemandConsumerState.READY)
                return DrainDecision(
                    action="resumed_from_drain",
                    state=self._state,
                    pending_detected=pending,
                )
            self._transition(OnDemandConsumerState.EXITED)
            re_woken = False
            if self._re_wake_callback is not None:
                self._re_wake_callback(self.service_name)
                self._re_wake_count += 1
                re_woken = True
            return DrainDecision(
                action="exited_with_re_wake",
                state=self._state,
                re_wake_emitted=re_woken,
                pending_detected=pending,
            )

        self._transition(OnDemandConsumerState.EXITED)
        return DrainDecision(action="exited_clean", state=self._state)


class OnDemandIdleDrainController:
    def __init__(
        self,
        lifecycle: OnDemandConsumerLifecycle,
        *,
        poll_interval_secs: float = 0.5,
        on_exit: Callable[[DrainDecision], None] | None = None,
    ) -> None:
        self.lifecycle = lifecycle
        self.poll_interval_secs = max(0.05, float(poll_interval_secs))
        self._on_exit = on_exit
        self._stop_event = threading.Event()
        self._thread: threading.Thread | None = None

    def start(self) -> None:
        if self._thread is not None and self._thread.is_alive():
            return
        self._stop_event.clear()
        self._thread = threading.Thread(
            target=self._run_loop,
            name=f"ondemand-idle-{self.lifecycle.service_name}",
            daemon=True,
        )
        self._thread.start()

    def stop(self) -> None:
        self._stop_event.set()
        if self._thread is not None and self._thread.is_alive():
            self._thread.join(timeout=2.0)

    def _run_loop(self) -> None:
        while not self._stop_event.wait(self.poll_interval_secs):
            decision = self.lifecycle.poll_idle()
            if decision.state == OnDemandConsumerState.EXITED:
                if self._on_exit is not None:
                    self._on_exit(decision)
                return


def build_lifecycle_from_env(
    *,
    queues: tuple[str, ...],
    cancel_consumer: Callable[[], None] | None = None,
    resume_consumer: Callable[[], None] | None = None,
    pending_backlog_probe: Callable[[], int] | None = None,
    re_wake_callback: Callable[[str], Any] | None = None,
    allow_resume_from_drain: bool = True,
) -> OnDemandConsumerLifecycle | None:
    raw_timeout = os.environ.get("YOAO_ONDEMAND_IDLE_TIMEOUT_SECS", "").strip()
    if not raw_timeout:
        return None
    timeout_secs = float(raw_timeout)
    service_name = os.environ.get(
        "YOAO_ONDEMAND_SERVICE_NAME", "celery-worker-export"
    ).strip()
    raw_state = os.environ.get("YOAO_ONDEMAND_STATE_FILE", "").strip()
    raw_wake = os.environ.get("YOAO_ONDEMAND_WAKE_FILE", "").strip()
    return OnDemandConsumerLifecycle(
        service_name=service_name,
        queues=queues,
        idle_timeout_secs=timeout_secs,
        state_file=Path(raw_state) if raw_state else None,
        wake_file=Path(raw_wake) if raw_wake else None,
        cancel_consumer=cancel_consumer,
        resume_consumer=resume_consumer,
        pending_backlog_probe=pending_backlog_probe,
        re_wake_callback=re_wake_callback,
        allow_resume_from_drain=allow_resume_from_drain,
    )


def request_warm_worker_shutdown() -> None:
    os.kill(os.getpid(), signal.SIGTERM)
