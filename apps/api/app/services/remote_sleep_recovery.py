from __future__ import annotations

from dataclasses import dataclass
from datetime import UTC, datetime
from typing import Literal

RemoteTransportTopology = Literal[
    "bidirectional_lan",
    "outbound_ssh_only",
    "return_blocked",
]

WakeReconcileAction = Literal[
    "attach_running",
    "resume_artifact_transfer",
    "already_completed",
    "reauth_required",
    "guide_manual_recovery",
    "ignored_stale_attempt",
    "ignored_cancelled",
]


@dataclass(frozen=True)
class RemoteAttemptRecord:
    task_id: str
    attempt_id: str
    attempt_generation: int
    node_id: str
    transport_topology: RemoteTransportTopology
    lease_expires_at: datetime
    dataset_sha256: str
    dataset_cached_on_remote: bool
    status: Literal["running", "completed", "cancelled", "paused"] = "running"


@dataclass(frozen=True)
class RemoteObservedAttempt:
    attempt_id: str
    attempt_generation: int
    remote_state: Literal[
        "running",
        "completed_pending_artifacts",
        "completed",
        "expired",
        "failed",
        "unreachable",
    ]
    lease_expires_at: datetime | None
    has_checkpoint: bool
    pending_artifact_bytes: int
    transferred_artifact_bytes: int
    credential_expired: bool = False


@dataclass(frozen=True)
class ContinuityAssessment:
    can_continue_offline: bool
    reason: str
    preserves_remote_checkpoint: bool
    preserves_pending_artifacts: bool
    blocks_local_annotation: bool = False


@dataclass(frozen=True)
class WakeReconcileDecision:
    action: WakeReconcileAction
    auto_restart_training: bool
    dataset_retransfer_bytes: int
    resume_artifact_offset: int
    reason: str
    blocks_local_annotation: bool = False


def evaluate_remote_attempt_continuity(
    record: RemoteAttemptRecord,
    *,
    now: datetime | None = None,
) -> ContinuityAssessment:
    current_time = now or datetime.now(UTC)
    lease_valid = record.lease_expires_at > current_time
    if record.transport_topology == "bidirectional_lan" and lease_valid:
        return ContinuityAssessment(
            can_continue_offline=True,
            reason="independent_return_path_and_valid_lease",
            preserves_remote_checkpoint=True,
            preserves_pending_artifacts=True,
        )
    if not lease_valid:
        reason = "lease_expired"
    elif record.transport_topology == "outbound_ssh_only":
        reason = "desktop_tunnel_required"
    else:
        reason = "return_path_blocked"
    return ContinuityAssessment(
        can_continue_offline=False,
        reason=reason,
        preserves_remote_checkpoint=True,
        preserves_pending_artifacts=True,
    )


def reconcile_wake_attempt(
    record: RemoteAttemptRecord,
    observed: RemoteObservedAttempt,
    *,
    now: datetime | None = None,
) -> WakeReconcileDecision:
    current_time = now or datetime.now(UTC)
    if record.status == "cancelled":
        return WakeReconcileDecision(
            action="ignored_cancelled",
            auto_restart_training=False,
            dataset_retransfer_bytes=0,
            resume_artifact_offset=0,
            reason="attempt_already_cancelled",
        )

    if observed.attempt_generation < record.attempt_generation or (
        observed.attempt_generation == record.attempt_generation
        and observed.attempt_id != record.attempt_id
    ):
        return WakeReconcileDecision(
            action="ignored_stale_attempt",
            auto_restart_training=False,
            dataset_retransfer_bytes=0,
            resume_artifact_offset=0,
            reason="stale_attempt_cannot_overwrite_newer_state",
        )

    if observed.credential_expired:
        return WakeReconcileDecision(
            action="reauth_required",
            auto_restart_training=False,
            dataset_retransfer_bytes=0,
            resume_artifact_offset=observed.transferred_artifact_bytes,
            reason="remote_channel_credential_expired",
        )

    if (
        observed.remote_state == "completed_pending_artifacts"
        or observed.pending_artifact_bytes > 0
    ):
        return WakeReconcileDecision(
            action="resume_artifact_transfer",
            auto_restart_training=False,
            dataset_retransfer_bytes=0,
            resume_artifact_offset=observed.transferred_artifact_bytes,
            reason="resume_pending_remote_artifacts_without_retraining",
        )

    effective_lease = observed.lease_expires_at or record.lease_expires_at
    if observed.remote_state == "running" and effective_lease > current_time:
        return WakeReconcileDecision(
            action="attach_running",
            auto_restart_training=False,
            dataset_retransfer_bytes=0,
            resume_artifact_offset=0,
            reason="attach_existing_valid_attempt",
        )

    if observed.remote_state == "completed":
        return WakeReconcileDecision(
            action="already_completed",
            auto_restart_training=False,
            dataset_retransfer_bytes=0,
            resume_artifact_offset=0,
            reason="attempt_completed",
        )

    return WakeReconcileDecision(
        action="guide_manual_recovery",
        auto_restart_training=False,
        dataset_retransfer_bytes=0,
        resume_artifact_offset=observed.transferred_artifact_bytes,
        reason="lease_expired_or_interrupted_preserve_checkpoint",
    )
