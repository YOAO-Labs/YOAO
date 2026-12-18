from __future__ import annotations

from dataclasses import asdict, dataclass, field
from datetime import datetime, timezone
import hashlib
import json
import os
from pathlib import Path
import tempfile
from typing import Any, Awaitable, Callable, Literal
from uuid import UUID

from app.config import settings

RemovalOperationStatus = Literal[
    "accepted",
    "running",
    "blocked",
    "requires_inspection",
    "completed",
]

BACKGROUND_PROGRESS_THRESHOLD_SECONDS = 5.0


class RemovalIntentConflictError(ValueError):
    pass


@dataclass(frozen=True)
class RemovalBlocker:
    code: str
    message: str
    details: dict[str, Any] = field(default_factory=dict)


@dataclass
class RemovalOperationRecord:
    operation_id: str
    installation_id: str
    actor_id: str
    expected_revision: int
    intent_sha256: str
    status: RemovalOperationStatus
    phase: str
    execution_mode: str
    current_revision: int
    safe_to_stop: bool = False
    stop_dispatched_to_runner: str | None = None
    stop_confirmed: bool = False
    retired: bool = False
    singleton_pool_cleaned: bool = False
    stop_calls: int = 0
    retire_calls: int = 0
    blockers: list[dict[str, Any]] = field(default_factory=list)
    steps: list[dict[str, Any]] = field(default_factory=list)
    updated_at: str = ""
    created_at: str = ""


def _utc_now() -> str:
    return datetime.now(timezone.utc).isoformat()


def removal_intent_sha256(
    *,
    installation_id: UUID,
    expected_revision: int,
    actor_id: UUID,
) -> str:
    raw = json.dumps(
        {
            "installation_id": str(installation_id),
            "expected_revision": int(expected_revision),
            "actor_id": str(actor_id),
        },
        sort_keys=True,
        separators=(",", ":"),
    ).encode("utf-8")
    return hashlib.sha256(raw).hexdigest()


class RemovalOperationStore:
    def __init__(self, root_dir: Path | None = None) -> None:
        base = root_dir or (Path(settings.plugin_deploy_operations_dir) / "removals")
        self._dir = base

    def _path(self, operation_id: UUID | str) -> Path:
        return self._dir / f"{operation_id}.json"

    def get(self, operation_id: UUID | str) -> RemovalOperationRecord | None:
        path = self._path(operation_id)
        if not path.is_file():
            return None
        data = json.loads(path.read_text(encoding="utf-8"))
        return RemovalOperationRecord(**data)

    def save(self, record: RemovalOperationRecord) -> None:
        self._dir.mkdir(parents=True, mode=0o700, exist_ok=True)
        record.updated_at = _utc_now()
        if not record.created_at:
            record.created_at = record.updated_at
        payload = (json.dumps(asdict(record), indent=2, sort_keys=True) + "\n").encode(
            "utf-8"
        )
        target = self._path(record.operation_id)
        fd, tmp_name = tempfile.mkstemp(prefix=f".{target.name}.", dir=str(self._dir))
        tmp_path = Path(tmp_name)
        try:
            os.fchmod(fd, 0o600)
            with os.fdopen(fd, "wb") as stream:
                stream.write(payload)
                stream.flush()
                os.fsync(stream.fileno())
            os.replace(tmp_path, target)
            os.chmod(target, 0o600)
        except Exception:
            tmp_path.unlink(missing_ok=True)
            raise


@dataclass(frozen=True)
class RemovalSnapshot:
    installation_id: UUID
    registry_id: UUID
    status: str
    revision: int
    execution_mode: str
    active_releases: int
    frozen_executions: int
    tracker_scopes_retired: bool
    terminal_drain_supported: bool
    launch_identity: dict[str, Any] | None = None
    owning_runner_id: str | None = None


@dataclass(frozen=True)
class QuiesceStepResult:
    ok: bool
    new_revision: int
    safe_to_stop: bool
    uncertain: bool = False
    reason: str | None = None
    matched_launch_identity: dict[str, Any] | None = None


@dataclass(frozen=True)
class RunnerStopResult:
    ok: bool
    uncertain: bool = False
    reason: str | None = None


@dataclass(frozen=True)
class RemovalCallbacks:
    load_snapshot: Callable[[UUID], Awaitable[RemovalSnapshot]]
    cancel_prepared: Callable[[UUID, int], Awaitable[int]]
    disable: Callable[[UUID, int], Awaitable[int]]
    quiesce: Callable[[UUID, int], Awaitable[QuiesceStepResult]]
    stop_managed_instance: (
        Callable[[str, UUID, dict[str, Any]], Awaitable[RunnerStopResult]] | None
    )
    retire: Callable[[UUID, int], Awaitable[int]]
    cleanup_singleton_pool: Callable[[UUID], Awaitable[bool]]


async def execute_safe_plugin_removal(
    *,
    operation_id: UUID,
    installation_id: UUID,
    expected_revision: int,
    actor_id: UUID,
    callbacks: RemovalCallbacks,
    store: RemovalOperationStore | None = None,
) -> RemovalOperationRecord:
    op_store = store or RemovalOperationStore()
    intent_hash = removal_intent_sha256(
        installation_id=installation_id,
        expected_revision=expected_revision,
        actor_id=actor_id,
    )
    existing = op_store.get(operation_id)
    if existing is not None:
        if existing.intent_sha256 != intent_hash or existing.installation_id != str(
            installation_id
        ):
            raise RemovalIntentConflictError(
                "operation_id was already used for a different removal intent"
            )
        if existing.status == "completed":
            return existing
        record = existing
    else:
        snapshot = await callbacks.load_snapshot(installation_id)
        record = RemovalOperationRecord(
            operation_id=str(operation_id),
            installation_id=str(installation_id),
            actor_id=str(actor_id),
            expected_revision=expected_revision,
            intent_sha256=intent_hash,
            status="accepted",
            phase="preflight",
            execution_mode=snapshot.execution_mode,
            current_revision=snapshot.revision,
        )
        op_store.save(record)

    snapshot = await callbacks.load_snapshot(installation_id)
    record.current_revision = snapshot.revision
    record.execution_mode = snapshot.execution_mode
    record.blockers = []

    if snapshot.status == "retired":
        record.retired = True
        record.status = "completed"
        record.phase = "completed"
        op_store.save(record)
        return record

    if existing is None and snapshot.revision != expected_revision:
        record.status = "blocked"
        record.phase = "preflight"
        record.blockers = [
            asdict(
                RemovalBlocker(
                    code="stale_revision",
                    message="Installation revision changed before removal started.",
                    details={
                        "expected_revision": expected_revision,
                        "current_revision": snapshot.revision,
                    },
                )
            )
        ]
        op_store.save(record)
        return record

    blockers: list[RemovalBlocker] = []
    if snapshot.active_releases > 0 or snapshot.frozen_executions > 0:
        blockers.append(
            RemovalBlocker(
                code="plugin_installation_in_use",
                message="Installation is referenced by active model releases or frozen executions.",
                details={
                    "active_releases": snapshot.active_releases,
                    "frozen_executions": snapshot.frozen_executions,
                },
            )
        )
    if not snapshot.tracker_scopes_retired:
        blockers.append(
            RemovalBlocker(
                code="tracker_scopes_active",
                message="Tracker scopes must be physically retired before disabling or retiring the plugin.",
            )
        )
    if blockers:
        record.status = "blocked"
        record.phase = "preflight"
        record.blockers = [asdict(item) for item in blockers]
        op_store.save(record)
        return record

    record.status = "running"
    op_store.save(record)

    if snapshot.status == "prepared" and snapshot.launch_identity is None:
        record.phase = "cancel_prepared"
        op_store.save(record)
        try:
            next_rev = await callbacks.cancel_prepared(
                installation_id, snapshot.revision
            )
        except Exception as exc:
            record.status = "blocked"
            record.blockers = [
                asdict(RemovalBlocker(code="cancel_prepared_failed", message=str(exc)))
            ]
            op_store.save(record)
            return record
        record.current_revision = next_rev
        record.retired = True
        record.singleton_pool_cleaned = await callbacks.cleanup_singleton_pool(
            snapshot.registry_id
        )
        record.steps.append({"step": "cancel_prepared", "revision": next_rev})
        record.status = "completed"
        record.phase = "completed"
        op_store.save(record)
        return record

    current_rev = snapshot.revision
    if snapshot.status == "active":
        record.phase = "disable"
        op_store.save(record)
        try:
            current_rev = await callbacks.disable(installation_id, current_rev)
        except Exception as exc:
            record.status = "blocked"
            record.blockers = [
                asdict(RemovalBlocker(code="disable_rejected", message=str(exc)))
            ]
            op_store.save(record)
            return record
        record.current_revision = current_rev
        record.steps.append({"step": "disable", "revision": current_rev})
        op_store.save(record)

    if not record.safe_to_stop:
        record.phase = "quiesce"
        op_store.save(record)
        quiesce_res = await callbacks.quiesce(installation_id, current_rev)
        current_rev = quiesce_res.new_revision
        record.current_revision = current_rev
        if not quiesce_res.ok or not quiesce_res.safe_to_stop:
            record.status = (
                "requires_inspection" if quiesce_res.uncertain else "blocked"
            )
            record.blockers = [
                asdict(
                    RemovalBlocker(
                        code="quiesce_incomplete",
                        message=quiesce_res.reason
                        or "Drain proof could not be verified; installation remains isolated for inspection.",
                        details={
                            "terminal_drain_supported": snapshot.terminal_drain_supported,
                            "uncertain": quiesce_res.uncertain,
                        },
                    )
                )
            ]
            op_store.save(record)
            return record
        record.safe_to_stop = True
        record.steps.append(
            {"step": "quiesce", "revision": current_rev, "safe_to_stop": True}
        )
        op_store.save(record)

        if snapshot.execution_mode != "direct":
            if (
                not snapshot.owning_runner_id
                or not snapshot.launch_identity
                or quiesce_res.matched_launch_identity != snapshot.launch_identity
            ):
                record.status = "requires_inspection"
                record.blockers = [
                    asdict(
                        RemovalBlocker(
                            code="launch_identity_mismatch",
                            message="Managed instance stop refused because launch identity or owning runner did not match safe_to_stop proof.",
                        )
                    )
                ]
                op_store.save(record)
                return record

    if snapshot.execution_mode != "direct" and not record.stop_confirmed:
        if callbacks.stop_managed_instance is None or not snapshot.owning_runner_id:
            record.status = "requires_inspection"
            record.blockers = [
                asdict(
                    RemovalBlocker(
                        code="owning_runner_unavailable",
                        message="Owning runner is required to stop managed plugin instance.",
                    )
                )
            ]
            op_store.save(record)
            return record
        record.phase = "stop_managed_instance"
        record.stop_dispatched_to_runner = snapshot.owning_runner_id
        record.stop_calls += 1
        op_store.save(record)
        stop_res = await callbacks.stop_managed_instance(
            snapshot.owning_runner_id,
            installation_id,
            snapshot.launch_identity or {},
        )
        if not stop_res.ok:
            record.status = "requires_inspection" if stop_res.uncertain else "blocked"
            record.blockers = [
                asdict(
                    RemovalBlocker(
                        code="managed_stop_unconfirmed",
                        message=stop_res.reason
                        or "Managed instance stop was not confirmed; keeping isolated record for inspection.",
                    )
                )
            ]
            op_store.save(record)
            return record
        record.stop_confirmed = True
        record.steps.append(
            {
                "step": "stop_managed_instance",
                "runner_id": snapshot.owning_runner_id,
            }
        )
        op_store.save(record)

    if not record.retired:
        record.phase = "retire"
        record.retire_calls += 1
        op_store.save(record)
        try:
            current_rev = await callbacks.retire(installation_id, current_rev)
        except Exception as exc:
            record.status = "requires_inspection"
            record.blockers = [
                asdict(RemovalBlocker(code="retire_failed", message=str(exc)))
            ]
            op_store.save(record)
            return record
        record.current_revision = current_rev
        record.retired = True
        record.steps.append({"step": "retire", "revision": current_rev})
        op_store.save(record)

    if not record.singleton_pool_cleaned:
        record.singleton_pool_cleaned = await callbacks.cleanup_singleton_pool(
            snapshot.registry_id
        )
    record.status = "completed"
    record.phase = "completed"
    op_store.save(record)
    return record
