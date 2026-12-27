from __future__ import annotations

import json
from pathlib import Path
import threading
import pytest

from app.services.ondemand_worker_wake import (
    ALWAYS_ON_CRITICAL_QUEUES,
    ON_DEMAND_QUEUE_TO_SERVICE,
    OnDemandWakePolicyError,
    OnDemandWorkerWakeClient,
    TrainingExecutorLeaseGuard,
    is_on_demand_celery_group,
    resolve_on_demand_service_for_queue,
)
from app.workers.ondemand_lifecycle import (
    InvalidLifecycleTransitionError,
    OnDemandConsumerLifecycle,
    OnDemandConsumerState,
    OnDemandIdleDrainController,
    PublicationFence,
    SubscriptionNotReadyError,
)


class FakeClock:
    def __init__(self, start: float = 100.0) -> None:
        self.now = start

    def __call__(self) -> float:
        return self.now

    def advance(self, seconds: float) -> None:
        self.now += seconds


def test_lifecycle_happy_path_subscribing_ready_active_draining_exited(
    tmp_path: Path,
) -> None:
    clock = FakeClock()
    state_file = tmp_path / "celery-worker-export.state"
    cancelled: list[bool] = []
    lc = OnDemandConsumerLifecycle(
        service_name="celery-worker-export",
        queues=("export",),
        idle_timeout_secs=30.0,
        state_file=state_file,
        clock=clock,
        cancel_consumer=lambda: cancelled.append(True),
    )

    assert lc.state == OnDemandConsumerState.SUBSCRIBING
    with pytest.raises(SubscriptionNotReadyError):
        lc.on_task_started("task-early")

    with pytest.raises(SubscriptionNotReadyError):
        lc.confirm_subscriptions_ready({"default"})

    lc.confirm_subscriptions_ready({"export"})
    assert lc.state == OnDemandConsumerState.READY
    assert state_file.read_text(encoding="utf-8").strip() == "active"

    lc.on_task_prefetched("task-1")
    assert lc.state == OnDemandConsumerState.ACTIVE
    assert lc.in_flight_count == 1

    lc.on_task_started("task-1")
    clock.advance(45.0)
    assert lc.poll_idle().action == "busy"
    assert cancelled == []

    lc.on_task_finished("task-1", acked=False)
    assert lc.state == OnDemandConsumerState.ACTIVE
    assert lc.in_flight_count == 1

    lc.on_task_acked("task-1")
    assert lc.state == OnDemandConsumerState.READY
    assert lc.in_flight_count == 0

    clock.advance(29.0)
    assert lc.poll_idle().action == "idle_waiting"
    assert lc.state == OnDemandConsumerState.READY

    clock.advance(2.0)
    decision = lc.poll_idle()
    assert decision.action == "exited_clean"
    assert decision.state == OnDemandConsumerState.EXITED
    assert cancelled == [True]
    assert state_file.read_text(encoding="utf-8").strip() == "dormant"
    assert lc.transition_history == (
        OnDemandConsumerState.SUBSCRIBING,
        OnDemandConsumerState.READY,
        OnDemandConsumerState.ACTIVE,
        OnDemandConsumerState.READY,
        OnDemandConsumerState.DRAINING,
        OnDemandConsumerState.EXITED,
    )

    with pytest.raises(InvalidLifecycleTransitionError):
        lc.on_task_started("task-after-exit")


def test_drain_race_resumes_when_new_task_or_wake_arrives(tmp_path: Path) -> None:
    clock = FakeClock()
    state_file = tmp_path / "celery-worker-image-pyramid.state"
    wake_file = tmp_path / "celery-worker-image-pyramid.wake"
    events: list[str] = []
    pending = {"count": 0}

    lc = OnDemandConsumerLifecycle(
        service_name="celery-worker-image-pyramid",
        queues=("image-pyramid",),
        idle_timeout_secs=10.0,
        state_file=state_file,
        wake_file=wake_file,
        clock=clock,
        cancel_consumer=lambda: events.append("cancel"),
        resume_consumer=lambda: events.append("resume"),
        pending_backlog_probe=lambda: pending["count"],
        allow_resume_from_drain=True,
    )
    lc.confirm_subscriptions_ready({"image-pyramid"})
    clock.advance(11.0)
    wake_file.write_text("wake-token\n", encoding="utf-8")

    decision = lc.poll_idle()
    assert decision.action == "resumed_from_drain"
    assert decision.state == OnDemandConsumerState.READY
    assert events == ["cancel", "resume"]
    assert not wake_file.exists()
    assert state_file.read_text(encoding="utf-8").strip() == "active"

    clock.advance(11.0)
    pending["count"] = 2
    decision2 = lc.poll_idle()
    assert decision2.action == "resumed_from_drain"
    assert decision2.pending_detected == 2
    assert lc.state == OnDemandConsumerState.READY


def test_drain_race_emits_re_wake_when_resume_disabled(tmp_path: Path) -> None:
    clock = FakeClock()
    re_woken: list[str] = []
    lc = OnDemandConsumerLifecycle(
        service_name="celery-worker-export",
        queues=("export",),
        idle_timeout_secs=10.0,
        state_file=tmp_path / "export.state",
        clock=clock,
        cancel_consumer=lambda: None,
        pending_backlog_probe=lambda: 1,
        re_wake_callback=lambda svc: re_woken.append(svc),
        allow_resume_from_drain=False,
    )
    lc.confirm_subscriptions_ready({"export"})
    clock.advance(12.0)

    decision = lc.poll_idle()
    assert decision.action == "exited_with_re_wake"
    assert decision.re_wake_emitted is True
    assert decision.state == OnDemandConsumerState.EXITED
    assert re_woken == ["celery-worker-export"]
    assert lc.re_wake_count == 1


def test_publication_fence_prevents_duplicate_publish_under_crash_and_race() -> None:
    fence = PublicationFence()
    winners: list[str] = []
    lock = threading.Lock()

    def attempt(token: str) -> None:
        if fence.try_publish("export-job-42:artifact", token):
            with lock:
                winners.append(token)

    threads = [
        threading.Thread(target=attempt, args=(f"attempt-{idx}",)) for idx in range(8)
    ]
    for t in threads:
        t.start()
    for t in threads:
        t.join()

    assert len(winners) == 1
    assert fence.owner_of("export-job-42:artifact") == winners[0]
    assert (
        fence.try_publish("export-job-42:artifact", "redelivered-after-crash") is False
    )


def test_idle_drain_controller_stops_on_exit() -> None:
    clock = FakeClock()
    lc = OnDemandConsumerLifecycle(
        service_name="celery-worker-export",
        queues=("export",),
        idle_timeout_secs=5.0,
        clock=clock,
    )
    lc.confirm_subscriptions_ready({"export"})
    exited = threading.Event()
    decisions: list[str] = []
    controller = OnDemandIdleDrainController(
        lc,
        poll_interval_secs=0.05,
        on_exit=lambda d: (decisions.append(d.action), exited.set()),
    )
    controller.start()
    try:
        clock.advance(6.0)
        assert exited.wait(timeout=2.0)
        assert decisions == ["exited_clean"]
    finally:
        controller.stop()


def test_wake_client_scope_reconcile_and_training_executor_separation(
    tmp_path: Path,
) -> None:
    calls: list[list[str]] = []

    def fake_runner(argv: list[str], timeout_secs: float) -> tuple[int, str, str]:
        calls.append(list(argv))
        if "reconcile" in argv:
            idx = argv.index("--pending")
            pending = int(argv[idx + 1])
            svc = argv[argv.index("--service") + 1]
            return (
                0,
                json.dumps(
                    {
                        "ok": True,
                        "service": svc,
                        "pending": pending,
                        "action": "started" if pending > 0 else "dormant",
                        "state": "active" if pending > 0 else "dormant",
                        "pid": 1234 if pending > 0 else None,
                    }
                ),
                "",
            )
        svc = argv[argv.index("--service") + 1]
        return (
            0,
            json.dumps(
                {
                    "ok": True,
                    "service": svc,
                    "action": "started",
                    "state": "active",
                    "pid": 4321,
                }
            ),
            "",
        )

    clock = FakeClock()
    client = OnDemandWorkerWakeClient(
        host_bin=tmp_path / "yoao-host",
        state_dir=tmp_path / "state",
        service_slot="desktop",
        cooldown_secs=5.0,
        runner=fake_runner,
        clock=clock,
    )

    for always_on_q in ALWAYS_ON_CRITICAL_QUEUES:
        assert not is_on_demand_celery_group(always_on_q)
        assert client.notify_enqueue(always_on_q) is None

    assert (
        resolve_on_demand_service_for_queue("export")
        == ON_DEMAND_QUEUE_TO_SERVICE["export"]
    )
    assert (
        resolve_on_demand_service_for_queue("image-pyramid")
        == ON_DEMAND_QUEUE_TO_SERVICE["image-pyramid"]
    )

    with pytest.raises(OnDemandWakePolicyError):
        client.notify_enqueue("training-executor")

    first = client.notify_enqueue("export")
    assert (
        first is not None
        and first.ok
        and first.action == "started"
        and first.pid == 4321
    )

    second = client.notify_enqueue("export")
    assert second is not None and second.debounced is True

    forced = client.notify_enqueue("export", force=True)
    assert (
        forced is not None and forced.debounced is False and forced.action == "started"
    )

    reconciled = client.reconcile_pending_queues(
        broker_depth_probe=lambda q: 2 if q == "image-pyramid" else 0,
        pending_jobs_probe=lambda q: 0,
    )
    assert reconciled["celery-worker-export"].state == "dormant"
    assert reconciled["celery-worker-image-pyramid"].state == "active"
    assert reconciled["celery-worker-image-pyramid"].pending == 2

    with pytest.raises(OnDemandWakePolicyError):
        TrainingExecutorLeaseGuard(
            slot_id="slot-0",
            attempt_log_verified=False,
            lease_recovery_completed=True,
        ).require_ready_for_transition()
    with pytest.raises(OnDemandWakePolicyError):
        TrainingExecutorLeaseGuard(
            slot_id="slot-0",
            attempt_log_verified=True,
            lease_recovery_completed=False,
        ).require_ready_for_transition()
    TrainingExecutorLeaseGuard(
        slot_id="slot-0",
        attempt_log_verified=True,
        lease_recovery_completed=True,
    ).require_ready_for_transition()


def test_publisher_dispatcher_coalesces_retries_failed_wake_and_ignores_always_on(
    tmp_path: Path,
) -> None:
    from app.services.ondemand_worker_wake import OnDemandPublisherWakeDispatcher

    calls: list[list[str]] = []
    done = threading.Event()
    fail_first = {"remaining": 1}

    def fake_runner(argv, _timeout):
        calls.append(list(argv))
        service = argv[argv.index("--service") + 1]
        if fail_first["remaining"] > 0:
            fail_first["remaining"] -= 1
            return 1, "", "supervisor busy"
        if len(calls) >= 2:
            done.set()
        return (
            0,
            json.dumps(
                {
                    "ok": True,
                    "service": service,
                    "action": "started",
                    "state": "active",
                    "pid": 8888,
                }
            ),
            "",
        )

    client = OnDemandWorkerWakeClient(
        host_bin=tmp_path / "yoao-host",
        state_dir=tmp_path / "state",
        cooldown_secs=30.0,
        runner=fake_runner,
    )
    dispatcher = OnDemandPublisherWakeDispatcher(
        client, allowed_services=("celery-worker-export",)
    )
    try:
        assert dispatcher.notify_queue_published("default") is False
        assert dispatcher.notify_queue_published("jobs.recovery") is False
        assert dispatcher.notify_queue_published("image-pyramid") is False
        assert dispatcher.notify_queue_published("export") is True
        deadline = 2.0
        while not calls and deadline > 0:
            threading.Event().wait(0.02)
            deadline -= 0.02
        assert len(calls) == 1
        assert dispatcher.notify_queue_published("export") is True
        assert done.wait(timeout=2.0)
        assert len(calls) == 2
    finally:
        dispatcher.stop()


def test_queue_reconciler_skips_idle_and_wakes_on_backlog(tmp_path: Path) -> None:
    from app.services.ondemand_worker_wake import OnDemandQueueReconciler

    reconcile_calls: list[tuple[str, int]] = []

    def fake_runner(argv, _timeout):
        service = argv[argv.index("--service") + 1]
        pending = int(argv[argv.index("--pending") + 1])
        reconcile_calls.append((service, pending))
        return (
            0,
            json.dumps(
                {
                    "ok": True,
                    "service": service,
                    "pending": pending,
                    "action": "started",
                    "state": "active",
                    "pid": 5555,
                }
            ),
            "",
        )

    depths = {"export": 0, "image-pyramid": 0}
    client = OnDemandWorkerWakeClient(
        host_bin=tmp_path / "yoao-host",
        state_dir=tmp_path / "state",
        runner=fake_runner,
    )
    reconciler = OnDemandQueueReconciler(
        client,
        broker_url="redis://127.0.0.1:6379/0",
        broker_depth_probe=lambda q: depths[q],
    )

    assert reconciler.reconcile_once() == {}
    assert reconcile_calls == []

    depths["image-pyramid"] = 3
    res = reconciler.reconcile_once()
    assert "celery-worker-image-pyramid" in res
    assert res["celery-worker-image-pyramid"].ok is True
    assert reconcile_calls == [("celery-worker-image-pyramid", 3)]


def test_lifecycle_in_flight_probe_tracks_prefork_main_process_requests(
    tmp_path: Path,
) -> None:
    clock = FakeClock()
    state_file = tmp_path / "slots" / "celery-worker-export" / "state"
    in_flight = {"count": 0}
    cancelled: list[bool] = []
    lc = OnDemandConsumerLifecycle(
        service_name="celery-worker-export",
        queues=("export",),
        idle_timeout_secs=10.0,
        state_file=state_file,
        clock=clock,
        cancel_consumer=lambda: cancelled.append(True),
        in_flight_probe=lambda: in_flight["count"],
    )
    lc.confirm_subscriptions_ready({"export"})
    assert lc.state == OnDemandConsumerState.READY

    in_flight["count"] = 1
    assert lc.poll_idle().action == "busy"
    assert lc.state == OnDemandConsumerState.ACTIVE

    clock.advance(25.0)
    assert lc.poll_idle().action == "busy"
    assert cancelled == []

    in_flight["count"] = 0
    assert lc.poll_idle().action == "idle_waiting"
    assert lc.state == OnDemandConsumerState.READY

    clock.advance(11.0)
    decision = lc.poll_idle()
    assert decision.action == "exited_clean"
    assert decision.state == OnDemandConsumerState.EXITED
    assert state_file.read_text(encoding="utf-8").strip() == "dormant"


def test_celery_after_task_publish_hook_wakes_only_on_demand_queues(
    tmp_path: Path,
    monkeypatch,
) -> None:
    from celery.signals import after_task_publish
    import app.workers.celery_app  # noqa: F401
    from app.services import ondemand_worker_wake

    woken: list[str] = []
    done = threading.Event()

    def fake_runner(argv, _timeout):
        service = argv[argv.index("--service") + 1]
        woken.append(service)
        if len(woken) >= 2:
            done.set()
        return (
            0,
            json.dumps(
                {
                    "ok": True,
                    "service": service,
                    "action": "started",
                    "state": "active",
                    "pid": 7777,
                }
            ),
            "",
        )

    client = OnDemandWorkerWakeClient(
        host_bin=tmp_path / "yoao-host",
        state_dir=tmp_path / "state",
        runner=fake_runner,
    )
    dispatcher = ondemand_worker_wake.OnDemandPublisherWakeDispatcher(
        client,
        allowed_services=("celery-worker-export", "celery-worker-image-pyramid"),
    )
    monkeypatch.setattr(
        ondemand_worker_wake,
        "get_publisher_wake_dispatcher",
        lambda env=None: dispatcher,
    )
    try:
        after_task_publish.send(
            sender="app.workers.jobs_dispatch.recover_job_dispatches",
            routing_key="jobs.recovery",
        )
        after_task_publish.send(
            sender="app.workers.tasks.example",
            routing_key="default",
        )
        after_task_publish.send(
            sender="app.workers.export.run_project_export",
            routing_key="export",
        )
        after_task_publish.send(
            sender="app.workers.image_pyramid.generate_image_pyramid",
            routing_key="image-pyramid",
        )
        assert done.wait(timeout=2.0)
        assert sorted(woken) == [
            "celery-worker-export",
            "celery-worker-image-pyramid",
        ]
    finally:
        dispatcher.stop()
