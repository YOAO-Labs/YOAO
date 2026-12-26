from __future__ import annotations

from datetime import UTC, datetime, timedelta

from app.services.remote_sleep_recovery import (
    RemoteAttemptRecord,
    RemoteObservedAttempt,
    evaluate_remote_attempt_continuity,
    reconcile_wake_attempt,
)


def _record(
    *,
    topology: str = "bidirectional_lan",
    lease_delta_s: int = 600,
    status: str = "running",
    generation: int = 2,
) -> RemoteAttemptRecord:
    now = datetime(2026, 12, 26, 12, 0, 0, tzinfo=UTC)
    return RemoteAttemptRecord(
        task_id="task-1",
        attempt_id=f"attempt-g{generation}",
        attempt_generation=generation,
        node_id="dell-4060",
        transport_topology=topology,
        lease_expires_at=now + timedelta(seconds=lease_delta_s),
        dataset_sha256="a" * 64,
        dataset_cached_on_remote=True,
        status=status,
    )


def test_continuity_distinguishes_bidirectional_lan_from_outbound_ssh_and_expired_lease() -> (
    None
):
    now = datetime(2026, 12, 26, 12, 0, 0, tzinfo=UTC)

    lan_ok = evaluate_remote_attempt_continuity(
        _record(topology="bidirectional_lan"), now=now
    )
    assert lan_ok.can_continue_offline is True
    assert lan_ok.blocks_local_annotation is False

    ssh_only = evaluate_remote_attempt_continuity(
        _record(topology="outbound_ssh_only"), now=now
    )
    assert ssh_only.can_continue_offline is False
    assert ssh_only.reason == "desktop_tunnel_required"
    assert ssh_only.preserves_remote_checkpoint is True
    assert ssh_only.preserves_pending_artifacts is True

    return_blocked = evaluate_remote_attempt_continuity(
        _record(topology="return_blocked"), now=now
    )
    assert return_blocked.can_continue_offline is False
    assert return_blocked.reason == "return_path_blocked"

    expired = evaluate_remote_attempt_continuity(
        _record(topology="bidirectional_lan", lease_delta_s=-10), now=now
    )
    assert expired.can_continue_offline is False
    assert expired.reason == "lease_expired"


def test_wake_reconciliation_prevents_retraining_stale_overwrite_and_dataset_retransfer() -> (
    None
):
    now = datetime(2026, 12, 26, 12, 0, 0, tzinfo=UTC)
    rec = _record(topology="outbound_ssh_only", lease_delta_s=300, generation=2)

    stale = reconcile_wake_attempt(
        rec,
        RemoteObservedAttempt(
            attempt_id="attempt-g1",
            attempt_generation=1,
            remote_state="completed",
            lease_expires_at=now + timedelta(seconds=300),
            has_checkpoint=True,
            pending_artifact_bytes=0,
            transferred_artifact_bytes=0,
        ),
        now=now,
    )
    assert stale.action == "ignored_stale_attempt"
    assert stale.auto_restart_training is False

    resume = reconcile_wake_attempt(
        rec,
        RemoteObservedAttempt(
            attempt_id="attempt-g2",
            attempt_generation=2,
            remote_state="completed_pending_artifacts",
            lease_expires_at=now + timedelta(seconds=300),
            has_checkpoint=True,
            pending_artifact_bytes=4096,
            transferred_artifact_bytes=16384,
        ),
        now=now,
    )
    assert resume.action == "resume_artifact_transfer"
    assert resume.auto_restart_training is False
    assert resume.dataset_retransfer_bytes == 0
    assert resume.resume_artifact_offset == 16384

    expired = reconcile_wake_attempt(
        rec,
        RemoteObservedAttempt(
            attempt_id="attempt-g2",
            attempt_generation=2,
            remote_state="expired",
            lease_expires_at=now - timedelta(seconds=60),
            has_checkpoint=True,
            pending_artifact_bytes=0,
            transferred_artifact_bytes=0,
        ),
        now=now,
    )
    assert expired.action == "guide_manual_recovery"
    assert expired.auto_restart_training is False

    cancelled = reconcile_wake_attempt(
        _record(status="cancelled"),
        RemoteObservedAttempt(
            attempt_id="attempt-g2",
            attempt_generation=2,
            remote_state="completed",
            lease_expires_at=now + timedelta(seconds=300),
            has_checkpoint=True,
            pending_artifact_bytes=0,
            transferred_artifact_bytes=0,
        ),
        now=now,
    )
    assert cancelled.action == "ignored_cancelled"
