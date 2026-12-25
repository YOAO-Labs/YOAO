"""Single-device training preemption, exit verification, and conditional inference restore."""

from __future__ import annotations

import asyncio
from collections.abc import Awaitable, Callable, Mapping, Sequence
from contextlib import asynccontextmanager
from dataclasses import dataclass, field, replace
from datetime import UTC, datetime, timedelta
from enum import Enum
import json
from pathlib import Path
from typing import Any, Literal, Protocol

from yoao_inference.gpu.contracts import GPUArbiterDispatchError, GPUArbiterErrorCode
from yoao_inference.gpu.policy import (
    MPSMemoryPressureDecision,
    MPSUnifiedMemorySnapshot,
    evaluate_mps_memory_pressure,
)
from yoao_inference.gpu.resource import (
    PhysicalDeviceKind,
    canonical_physical_device_id,
    physical_device_kind,
)


class TrainingHandoffPhase(str, Enum):
    IDLE = "idle"
    PREEMPTING = "preempting"
    TRAINING_EXCLUSIVE = "training_exclusive"
    EXIT_UNVERIFIED = "exit_unverified"
    RESTORING = "restoring"


ManagedExecutionMode = Literal["managed", "uv", "container"]
ExternalConflictKind = Literal["direct_endpoint", "user_process", "unverified_owner"]
IneligibleReason = Literal[
    "disabled", "retired", "removed", "upgraded", "device_changed"
]


@dataclass(frozen=True)
class ManagedInferenceInstance:
    """Identity-verifiable managed inference instance bound to one physical device."""

    backend_id: str
    installation_id: str
    resource_id: str
    revision: str
    generation: str
    execution_mode: ManagedExecutionMode
    active: bool = True
    enabled: bool = True
    process_identity: Mapping[str, Any] | None = None
    container_id: str | None = None

    def to_dict(self) -> dict[str, Any]:
        return {
            "backend_id": self.backend_id,
            "installation_id": self.installation_id,
            "resource_id": self.resource_id,
            "revision": self.revision,
            "generation": self.generation,
            "execution_mode": self.execution_mode,
            "active": self.active,
            "enabled": self.enabled,
            "process_identity": (
                dict(self.process_identity)
                if self.process_identity is not None
                else None
            ),
            "container_id": self.container_id,
        }

    @classmethod
    def from_dict(cls, raw: Mapping[str, Any]) -> ManagedInferenceInstance:
        return cls(
            backend_id=str(raw["backend_id"]),
            installation_id=str(raw["installation_id"]),
            resource_id=str(raw["resource_id"]),
            revision=str(raw["revision"]),
            generation=str(raw["generation"]),
            execution_mode=raw["execution_mode"],
            active=bool(raw.get("active", True)),
            enabled=bool(raw.get("enabled", True)),
            process_identity=(
                dict(raw["process_identity"])
                if isinstance(raw.get("process_identity"), Mapping)
                else None
            ),
            container_id=(
                str(raw["container_id"])
                if raw.get("container_id") is not None
                else None
            ),
        )


@dataclass(frozen=True)
class ExternalDeviceConflict:
    """Unmanaged process or direct endpoint sharing a physical device; never killed."""

    resource_id: str
    conflict_kind: ExternalConflictKind
    subject: str
    message: str
    pid: int | None = None


@dataclass(frozen=True)
class ResourceReclaimProof:
    """Evidence that inference unloaded or exited and device resources were reclaimed."""

    reclaimed: bool
    reason: str
    device_kind: PhysicalDeviceKind
    free_vram_mb: int | None = None
    mps_decision: MPSMemoryPressureDecision | None = None


@dataclass(frozen=True)
class TrainingExitProof:
    """Evidence that a training attempt's physical process/container has actually exited."""

    proven: bool
    reason: str
    attempt_id: str
    handoff_generation: int
    verification_state: str = "exited_or_reused"
    operator_prompt: str | None = None


@dataclass(frozen=True)
class InstanceRestoreEligibility:
    """Fresh eligibility check before restoring a preempted inference instance."""

    eligible: bool
    reason: IneligibleReason | Literal["eligible"] = "eligible"
    current_revision: str | None = None


@dataclass(frozen=True)
class TrainingHandoffPreemptResult:
    status: Literal[
        "granted",
        "already_granted",
        "external_conflict",
        "drain_timeout",
        "unload_failed",
        "reclaim_unverified",
        "mps_pressure_blocked",
        "exit_unverified",
        "busy",
    ]
    resource_id: str
    handoff_generation: int | None = None
    training_attempt_id: str | None = None
    snapshot: tuple[ManagedInferenceInstance, ...] = ()
    external_conflicts: tuple[ExternalDeviceConflict, ...] = ()
    failed_backend_ids: tuple[str, ...] = ()
    mps_decision: MPSMemoryPressureDecision | None = None
    message: str = ""
    operator_action_required: bool = False


@dataclass(frozen=True)
class TrainingHandoffReleaseResult:
    status: Literal[
        "restored",
        "idempotent",
        "stale_generation",
        "exit_unverified",
        "restore_incomplete",
        "not_held",
    ]
    resource_id: str
    handoff_generation: int | None = None
    restored_backend_ids: tuple[str, ...] = ()
    skipped_instances: Mapping[str, str] = field(default_factory=dict)
    failed_restore_backend_ids: tuple[str, ...] = ()
    message: str = ""
    operator_action_required: bool = False


@dataclass(frozen=True)
class DeviceHandoffRecord:
    """Durable per-device handoff state persisted across crashes and restarts."""

    resource_id: str
    device_kind: PhysicalDeviceKind
    phase: TrainingHandoffPhase = TrainingHandoffPhase.IDLE
    handoff_generation: int = 0
    completed_generation: int = 0
    training_attempt_id: str | None = None
    lease_token: str | None = None
    lease_expires_at: str | None = None
    preempted_instances: tuple[ManagedInferenceInstance, ...] = ()
    restored_backend_ids: tuple[str, ...] = ()
    skipped_instances: dict[str, str] = field(default_factory=dict)
    operator_prompt: str | None = None
    updated_at: str | None = None

    def to_dict(self) -> dict[str, Any]:
        return {
            "resource_id": self.resource_id,
            "device_kind": self.device_kind,
            "phase": self.phase.value,
            "handoff_generation": self.handoff_generation,
            "completed_generation": self.completed_generation,
            "training_attempt_id": self.training_attempt_id,
            "lease_token": self.lease_token,
            "lease_expires_at": self.lease_expires_at,
            "preempted_instances": [
                item.to_dict() for item in self.preempted_instances
            ],
            "restored_backend_ids": list(self.restored_backend_ids),
            "skipped_instances": dict(self.skipped_instances),
            "operator_prompt": self.operator_prompt,
            "updated_at": self.updated_at,
        }

    @classmethod
    def from_dict(cls, raw: Mapping[str, Any]) -> DeviceHandoffRecord:
        return cls(
            resource_id=str(raw["resource_id"]),
            device_kind=raw["device_kind"],
            phase=TrainingHandoffPhase(raw["phase"]),
            handoff_generation=int(raw.get("handoff_generation", 0)),
            completed_generation=int(raw.get("completed_generation", 0)),
            training_attempt_id=(
                str(raw["training_attempt_id"])
                if raw.get("training_attempt_id") is not None
                else None
            ),
            lease_token=(
                str(raw["lease_token"]) if raw.get("lease_token") is not None else None
            ),
            lease_expires_at=(
                str(raw["lease_expires_at"])
                if raw.get("lease_expires_at") is not None
                else None
            ),
            preempted_instances=tuple(
                ManagedInferenceInstance.from_dict(item)
                for item in (raw.get("preempted_instances") or ())
            ),
            restored_backend_ids=tuple(
                str(item) for item in (raw.get("restored_backend_ids") or ())
            ),
            skipped_instances={
                str(k): str(v) for k, v in (raw.get("skipped_instances") or {}).items()
            },
            operator_prompt=(
                str(raw["operator_prompt"])
                if raw.get("operator_prompt") is not None
                else None
            ),
            updated_at=(
                str(raw["updated_at"]) if raw.get("updated_at") is not None else None
            ),
        )


class HandoffStateStore(Protocol):
    def load(self, resource_id: str) -> DeviceHandoffRecord | None: ...

    def save(self, record: DeviceHandoffRecord) -> None: ...


class InMemoryHandoffStateStore:
    def __init__(self) -> None:
        self._records: dict[str, DeviceHandoffRecord] = {}

    def load(self, resource_id: str) -> DeviceHandoffRecord | None:
        return self._records.get(resource_id)

    def save(self, record: DeviceHandoffRecord) -> None:
        self._records[record.resource_id] = record


class JsonFileHandoffStateStore:
    """Atomic per-device JSON persistence for crash and power-loss restore recovery."""

    def __init__(self, root: Path) -> None:
        self._root = Path(root)
        self._root.mkdir(parents=True, exist_ok=True)

    def _path_for(self, resource_id: str) -> Path:
        safe = resource_id.replace("/", "__").replace(":", "_")
        return self._root / f"{safe}.handoff.json"

    def load(self, resource_id: str) -> DeviceHandoffRecord | None:
        path = self._path_for(resource_id)
        if not path.is_file():
            return None
        return DeviceHandoffRecord.from_dict(
            json.loads(path.read_text(encoding="utf-8"))
        )

    def save(self, record: DeviceHandoffRecord) -> None:
        path = self._path_for(record.resource_id)
        tmp = path.with_suffix(".tmp")
        tmp.write_text(
            json.dumps(record.to_dict(), sort_keys=True, ensure_ascii=False),
            encoding="utf-8",
        )
        tmp.replace(path)


InstanceLister = Callable[[str], Awaitable[Sequence[ManagedInferenceInstance]]]
ExternalConflictDetector = Callable[[str], Awaitable[Sequence[ExternalDeviceConflict]]]
InstanceUnloader = Callable[[ManagedInferenceInstance], Awaitable[bool]]
ReclaimVerifier = Callable[
    [str, Sequence[ManagedInferenceInstance]], Awaitable[ResourceReclaimProof]
]
EligibilityChecker = Callable[
    [ManagedInferenceInstance], Awaitable[InstanceRestoreEligibility]
]
InstanceRestorer = Callable[[ManagedInferenceInstance], Awaitable[bool]]
ExitVerifier = Callable[[str, str, int], Awaitable[TrainingExitProof]]
MPSMemoryReader = Callable[[str], Awaitable[MPSUnifiedMemorySnapshot]]


def _utc_now(now_fn: Callable[[], datetime] | None) -> datetime:
    current = now_fn() if now_fn is not None else datetime.now(UTC)
    return current.astimezone(UTC)


class GPUTrainingHandoffCoordinator:
    """Enforce single-device mutual exclusion between inference and training.

    Uses per-device locks and durable handoff state so multi-GPU hosts remain
    independent while a single physical device (CUDA UUID or Apple Silicon MPS)
    never overlaps inference and training execution.
    """

    def __init__(
        self,
        *,
        state_store: HandoffStateStore | None = None,
        list_managed_instances: InstanceLister | None = None,
        detect_external_conflicts: ExternalConflictDetector | None = None,
        unload_instance: InstanceUnloader | None = None,
        verify_reclaim: ReclaimVerifier | None = None,
        check_restore_eligibility: EligibilityChecker | None = None,
        restore_instance: InstanceRestorer | None = None,
        verify_training_exit: ExitVerifier | None = None,
        read_mps_memory: MPSMemoryReader | None = None,
        now_fn: Callable[[], datetime] | None = None,
        drain_poll_interval_seconds: float = 0.01,
    ) -> None:
        self._store: HandoffStateStore = state_store or InMemoryHandoffStateStore()
        self._list_managed_instances = list_managed_instances
        self._detect_external_conflicts = detect_external_conflicts
        self._unload_instance = unload_instance
        self._verify_reclaim = verify_reclaim
        self._check_restore_eligibility = check_restore_eligibility
        self._restore_instance = restore_instance
        self._verify_training_exit = verify_training_exit
        self._read_mps_memory = read_mps_memory
        self._now_fn = now_fn
        self._drain_poll_interval_seconds = max(
            0.001, float(drain_poll_interval_seconds)
        )
        self._device_locks: dict[str, asyncio.Lock] = {}
        self._inflight_inference: dict[str, set[str]] = {}
        self._inflight_events: dict[str, asyncio.Event] = {}

    def _canonical(self, resource_id: str) -> str:
        return canonical_physical_device_id(resource_id)

    def _lock_for(self, canonical_id: str) -> asyncio.Lock:
        lock = self._device_locks.get(canonical_id)
        if lock is None:
            lock = asyncio.Lock()
            self._device_locks[canonical_id] = lock
        return lock

    def _record_for(self, canonical_id: str) -> DeviceHandoffRecord:
        existing = self._store.load(canonical_id)
        if existing is not None:
            return existing
        return DeviceHandoffRecord(
            resource_id=canonical_id,
            device_kind=physical_device_kind(canonical_id),
            phase=TrainingHandoffPhase.IDLE,
        )

    def _save(self, record: DeviceHandoffRecord) -> DeviceHandoffRecord:
        stamped = replace(record, updated_at=_utc_now(self._now_fn).isoformat())
        self._store.save(stamped)
        return stamped

    def get_state(self, resource_id: str) -> DeviceHandoffRecord:
        return self._record_for(self._canonical(resource_id))

    def is_inference_blocked(self, resource_id: str) -> bool:
        record = self._record_for(self._canonical(resource_id))
        return record.phase is not TrainingHandoffPhase.IDLE

    def assert_inference_admissible(self, resource_id: str) -> None:
        canonical_id = self._canonical(resource_id)
        record = self._record_for(canonical_id)
        if record.phase is TrainingHandoffPhase.IDLE:
            return
        if record.phase is TrainingHandoffPhase.EXIT_UNVERIFIED:
            raise GPUArbiterDispatchError(
                GPUArbiterErrorCode.TRAINING_EXIT_UNVERIFIED,
                message=(
                    record.operator_prompt
                    or f"设备 {canonical_id} 上旧训练进程退出未获证实，已保留占用，请核实后恢复"
                ),
            )
        raise GPUArbiterDispatchError(
            GPUArbiterErrorCode.TRAINING_PREEMPTED,
            message=f"设备 {canonical_id} 当前处于训练交接阶段（{record.phase.value}），暂不接纳新推理",
            retry_after_s=2,
        )

    @asynccontextmanager
    async def track_inference_execution(self, resource_id: str, execution_id: str):
        """Serialize admission against preemption and track in-flight executions."""

        canonical_id = self._canonical(resource_id)
        lock = self._lock_for(canonical_id)
        async with lock:
            self.assert_inference_admissible(canonical_id)
            active = self._inflight_inference.setdefault(canonical_id, set())
            active.add(execution_id)
            event = self._inflight_events.setdefault(canonical_id, asyncio.Event())
            event.clear()
        try:
            yield
        finally:
            active = self._inflight_inference.get(canonical_id)
            if active is not None:
                active.discard(execution_id)
                if not active:
                    event = self._inflight_events.get(canonical_id)
                    if event is not None:
                        event.set()

    def inflight_inference_count(self, resource_id: str) -> int:
        canonical_id = self._canonical(resource_id)
        return len(self._inflight_inference.get(canonical_id, ()))

    async def _drain_inflight(
        self,
        canonical_id: str,
        *,
        timeout_seconds: float,
    ) -> bool:
        deadline = asyncio.get_running_loop().time() + max(0.0, timeout_seconds)
        while True:
            if not self._inflight_inference.get(canonical_id):
                return True
            remaining = deadline - asyncio.get_running_loop().time()
            if remaining <= 0:
                return False
            event = self._inflight_events.setdefault(canonical_id, asyncio.Event())
            try:
                await asyncio.wait_for(
                    event.wait(),
                    timeout=min(self._drain_poll_interval_seconds, remaining),
                )
            except TimeoutError:
                continue

    async def preempt_for_training(
        self,
        resource_id: str,
        *,
        training_attempt_id: str,
        lease_token: str | None = None,
        lease_ttl_seconds: int = 45,
        drain_timeout_seconds: float = 30.0,
        mps_required_headroom_mb: int = 2048,
        mps_min_free_ratio: float = 0.15,
        mps_block_on_warn: bool = False,
    ) -> TrainingHandoffPreemptResult:
        """Preempt -> Drain -> Unload -> Verify Reclaim -> Exclusive Train."""

        canonical_id = self._canonical(resource_id)
        device_kind = physical_device_kind(canonical_id)
        lock = self._lock_for(canonical_id)

        async with lock:
            record = self._record_for(canonical_id)
            if record.phase is TrainingHandoffPhase.EXIT_UNVERIFIED:
                return TrainingHandoffPreemptResult(
                    status="exit_unverified",
                    resource_id=canonical_id,
                    handoff_generation=record.handoff_generation,
                    training_attempt_id=record.training_attempt_id,
                    message=(
                        record.operator_prompt
                        or f"设备 {canonical_id} 上旧训练进程退出未证实，拒绝新训练准入"
                    ),
                    operator_action_required=True,
                )
            if record.phase is TrainingHandoffPhase.TRAINING_EXCLUSIVE:
                if record.training_attempt_id == training_attempt_id:
                    return TrainingHandoffPreemptResult(
                        status="already_granted",
                        resource_id=canonical_id,
                        handoff_generation=record.handoff_generation,
                        training_attempt_id=training_attempt_id,
                        snapshot=record.preempted_instances,
                        message="训练独占准入已生效",
                    )
                return TrainingHandoffPreemptResult(
                    status="busy",
                    resource_id=canonical_id,
                    handoff_generation=record.handoff_generation,
                    training_attempt_id=record.training_attempt_id,
                    message=f"设备 {canonical_id} 正被训练尝试 {record.training_attempt_id} 独占",
                )
            if record.phase in {
                TrainingHandoffPhase.PREEMPTING,
                TrainingHandoffPhase.RESTORING,
            }:
                return TrainingHandoffPreemptResult(
                    status="busy",
                    resource_id=canonical_id,
                    handoff_generation=record.handoff_generation,
                    training_attempt_id=record.training_attempt_id,
                    message=f"设备 {canonical_id} 正在执行交接阶段 {record.phase.value}",
                )

            if self._detect_external_conflicts is not None:
                conflicts = tuple(await self._detect_external_conflicts(canonical_id))
                if conflicts:
                    return TrainingHandoffPreemptResult(
                        status="external_conflict",
                        resource_id=canonical_id,
                        external_conflicts=conflicts,
                        message=(
                            f"检测到设备 {canonical_id} 存在未受管的外部进程或直连实例"
                            f"（{conflicts[0].subject}），平台不会强杀未知进程，请先手动停止后重试"
                        ),
                        operator_action_required=True,
                    )

            next_generation = (
                max(record.handoff_generation, record.completed_generation) + 1
            )
            lease_expires_at = (
                _utc_now(self._now_fn)
                + timedelta(seconds=max(1, int(lease_ttl_seconds)))
            ).isoformat()
            snapshot: tuple[ManagedInferenceInstance, ...] = ()
            if self._list_managed_instances is not None:
                all_instances = await self._list_managed_instances(canonical_id)
                snapshot = tuple(
                    inst
                    for inst in all_instances
                    if inst.active
                    and inst.enabled
                    and self._canonical(inst.resource_id) == canonical_id
                )

            record = self._save(
                DeviceHandoffRecord(
                    resource_id=canonical_id,
                    device_kind=device_kind,
                    phase=TrainingHandoffPhase.PREEMPTING,
                    handoff_generation=next_generation,
                    completed_generation=record.completed_generation,
                    training_attempt_id=training_attempt_id,
                    lease_token=lease_token,
                    lease_expires_at=lease_expires_at,
                    preempted_instances=snapshot,
                )
            )

        drained = await self._drain_inflight(
            canonical_id, timeout_seconds=drain_timeout_seconds
        )
        if not drained:
            async with lock:
                self._rollback_preemption(canonical_id, next_generation)
            return TrainingHandoffPreemptResult(
                status="drain_timeout",
                resource_id=canonical_id,
                handoff_generation=next_generation,
                training_attempt_id=training_attempt_id,
                snapshot=snapshot,
                message=f"设备 {canonical_id} 在途推理排空超时，已阻止训练准入",
            )

        async with lock:
            if self._inflight_inference.get(canonical_id):
                self._rollback_preemption(canonical_id, next_generation)
                return TrainingHandoffPreemptResult(
                    status="drain_timeout",
                    resource_id=canonical_id,
                    handoff_generation=next_generation,
                    training_attempt_id=training_attempt_id,
                    snapshot=snapshot,
                    message=f"设备 {canonical_id} 仍有活跃推理执行，已阻止训练准入",
                )

            failed_unloads: list[str] = []
            if self._unload_instance is not None:
                for instance in snapshot:
                    try:
                        ok = await self._unload_instance(instance)
                    except Exception:
                        ok = False
                    if not ok:
                        failed_unloads.append(instance.backend_id)
            if failed_unloads:
                self._rollback_preemption(canonical_id, next_generation)
                return TrainingHandoffPreemptResult(
                    status="unload_failed",
                    resource_id=canonical_id,
                    handoff_generation=next_generation,
                    training_attempt_id=training_attempt_id,
                    snapshot=snapshot,
                    failed_backend_ids=tuple(failed_unloads),
                    message=(
                        f"设备 {canonical_id} 受管推理实例卸载失败"
                        f"（{', '.join(failed_unloads)}），已阻止训练避免物理重叠"
                    ),
                )

            if device_kind == "mps" and self._read_mps_memory is not None:
                mps_snapshot = await self._read_mps_memory(canonical_id)
                mps_decision = evaluate_mps_memory_pressure(
                    mps_snapshot,
                    required_headroom_mb=mps_required_headroom_mb,
                    min_free_ratio=mps_min_free_ratio,
                    block_on_warn=mps_block_on_warn,
                )
                if not mps_decision.admitted:
                    self._rollback_preemption(canonical_id, next_generation)
                    return TrainingHandoffPreemptResult(
                        status="mps_pressure_blocked",
                        resource_id=canonical_id,
                        handoff_generation=next_generation,
                        training_attempt_id=training_attempt_id,
                        snapshot=snapshot,
                        mps_decision=mps_decision,
                        message=(
                            f"Apple Silicon MPS 统一内存压力拦截训练准入：{mps_decision.reason} "
                            f"（可用 {mps_decision.available_mb} MiB / 总计 {mps_decision.total_mb} MiB）"
                        ),
                    )

            if self._verify_reclaim is not None:
                reclaim = await self._verify_reclaim(canonical_id, snapshot)
                if not reclaim.reclaimed:
                    self._rollback_preemption(canonical_id, next_generation)
                    return TrainingHandoffPreemptResult(
                        status="reclaim_unverified",
                        resource_id=canonical_id,
                        handoff_generation=next_generation,
                        training_attempt_id=training_attempt_id,
                        snapshot=snapshot,
                        mps_decision=reclaim.mps_decision,
                        message=f"设备 {canonical_id} 资源回收未获证实（{reclaim.reason}），已阻止训练准入",
                    )

            self._save(
                replace(
                    self._record_for(canonical_id),
                    phase=TrainingHandoffPhase.TRAINING_EXCLUSIVE,
                )
            )
            return TrainingHandoffPreemptResult(
                status="granted",
                resource_id=canonical_id,
                handoff_generation=next_generation,
                training_attempt_id=training_attempt_id,
                snapshot=snapshot,
                message=f"设备 {canonical_id} 已完成推理排空与资源回收，授予训练独占准入",
            )

    def _rollback_preemption(self, canonical_id: str, expected_generation: int) -> None:
        current = self._record_for(canonical_id)
        if (
            current.phase is TrainingHandoffPhase.PREEMPTING
            and current.handoff_generation == expected_generation
        ):
            self._save(
                DeviceHandoffRecord(
                    resource_id=canonical_id,
                    device_kind=current.device_kind,
                    phase=TrainingHandoffPhase.IDLE,
                    handoff_generation=current.handoff_generation,
                    completed_generation=current.completed_generation,
                )
            )

    async def release_training_handoff(
        self,
        resource_id: str,
        *,
        training_attempt_id: str,
        handoff_generation: int,
        exit_proof: TrainingExitProof | None = None,
    ) -> TrainingHandoffReleaseResult:
        """Verify training exit, reject stale receipts, and conditionally restore inference."""

        canonical_id = self._canonical(resource_id)
        lock = self._lock_for(canonical_id)

        async with lock:
            record = self._record_for(canonical_id)
            if handoff_generation <= 0:
                return TrainingHandoffReleaseResult(
                    status="stale_generation",
                    resource_id=canonical_id,
                    handoff_generation=handoff_generation,
                    message="无效的训练交接代次",
                )
            if (
                record.phase is TrainingHandoffPhase.IDLE
                and handoff_generation == record.completed_generation
                and record.completed_generation > 0
            ):
                return TrainingHandoffReleaseResult(
                    status="idempotent",
                    resource_id=canonical_id,
                    handoff_generation=handoff_generation,
                    restored_backend_ids=record.restored_backend_ids,
                    skipped_instances=dict(record.skipped_instances),
                    message="该代次训练交接已完成恢复（幂等跳过）",
                )
            if handoff_generation < record.handoff_generation or (
                record.phase is TrainingHandoffPhase.IDLE
                and handoff_generation < record.completed_generation
            ):
                return TrainingHandoffReleaseResult(
                    status="stale_generation",
                    resource_id=canonical_id,
                    handoff_generation=handoff_generation,
                    message=(
                        f"拒绝旧代次交接回执：收到代次 {handoff_generation}，"
                        f"当前代次 {max(record.handoff_generation, record.completed_generation)}"
                    ),
                )
            if record.phase is TrainingHandoffPhase.IDLE:
                return TrainingHandoffReleaseResult(
                    status="not_held",
                    resource_id=canonical_id,
                    handoff_generation=handoff_generation,
                    message=f"设备 {canonical_id} 当前未被训练占用",
                )
            if record.handoff_generation != handoff_generation or (
                record.training_attempt_id is not None
                and record.training_attempt_id != training_attempt_id
            ):
                return TrainingHandoffReleaseResult(
                    status="stale_generation",
                    resource_id=canonical_id,
                    handoff_generation=handoff_generation,
                    message="训练尝试或交接代次与当前设备占用不匹配",
                )

            if record.phase is not TrainingHandoffPhase.RESTORING:
                proof = exit_proof
                if proof is None and self._verify_training_exit is not None:
                    proof = await self._verify_training_exit(
                        canonical_id, training_attempt_id, handoff_generation
                    )
                if (
                    proof is None
                    or not proof.proven
                    or proof.attempt_id != training_attempt_id
                    or proof.handoff_generation != handoff_generation
                ):
                    prompt = (
                        proof.operator_prompt
                        if proof is not None and proof.operator_prompt
                        else (
                            f"无法证实设备 {canonical_id} 上的训练尝试 {training_attempt_id} "
                            "已物理退出；已保留设备占用，请人工核实进程退出后再执行恢复"
                        )
                    )
                    self._save(
                        replace(
                            record,
                            phase=TrainingHandoffPhase.EXIT_UNVERIFIED,
                            operator_prompt=prompt,
                        )
                    )
                    return TrainingHandoffReleaseResult(
                        status="exit_unverified",
                        resource_id=canonical_id,
                        handoff_generation=handoff_generation,
                        message=prompt,
                        operator_action_required=True,
                    )

                record = self._save(
                    replace(
                        record,
                        phase=TrainingHandoffPhase.RESTORING,
                        operator_prompt=None,
                    )
                )

            return await self._continue_restore_locked(record)

    async def recover_training_handoff(
        self,
        resource_id: str,
        *,
        exit_proof: TrainingExitProof | None = None,
        force_on_lease_expiry: bool = True,
    ) -> TrainingHandoffReleaseResult:
        """Recover from lease expiry, process crash, or crash/power-loss mid-restore."""

        canonical_id = self._canonical(resource_id)
        lock = self._lock_for(canonical_id)

        async with lock:
            record = self._record_for(canonical_id)
            if record.phase is TrainingHandoffPhase.IDLE:
                return TrainingHandoffReleaseResult(
                    status="idempotent"
                    if record.completed_generation > 0
                    else "not_held",
                    resource_id=canonical_id,
                    handoff_generation=record.completed_generation or None,
                    restored_backend_ids=record.restored_backend_ids,
                    skipped_instances=dict(record.skipped_instances),
                    message="设备已处于空闲状态",
                )
            if record.phase is TrainingHandoffPhase.RESTORING:
                return await self._continue_restore_locked(record)
            if record.phase is TrainingHandoffPhase.PREEMPTING:
                self._rollback_preemption(canonical_id, record.handoff_generation)
                return TrainingHandoffReleaseResult(
                    status="restored",
                    resource_id=canonical_id,
                    handoff_generation=record.handoff_generation,
                    message="已回滚中断的抢占阶段并恢复空闲",
                )
            if (
                record.phase is TrainingHandoffPhase.TRAINING_EXCLUSIVE
                and force_on_lease_expiry
                and record.lease_expires_at is not None
            ):
                expires_at = datetime.fromisoformat(
                    record.lease_expires_at.replace("Z", "+00:00")
                )
                if _utc_now(self._now_fn) < expires_at and exit_proof is None:
                    return TrainingHandoffReleaseResult(
                        status="exit_unverified",
                        resource_id=canonical_id,
                        handoff_generation=record.handoff_generation,
                        message=f"设备 {canonical_id} 训练租约尚未过期且未提供退出证明",
                        operator_action_required=False,
                    )

            attempt_id = record.training_attempt_id or ""
            generation = record.handoff_generation
            proof = exit_proof
            if proof is None and self._verify_training_exit is not None:
                proof = await self._verify_training_exit(
                    canonical_id, attempt_id, generation
                )
            if (
                proof is None
                or not proof.proven
                or proof.attempt_id != attempt_id
                or proof.handoff_generation != generation
            ):
                prompt = (
                    proof.operator_prompt
                    if proof is not None and proof.operator_prompt
                    else (
                        f"租约过期或恢复检查时无法证实设备 {canonical_id} 上训练进程"
                        f"（{attempt_id}）已退出；保留占用并等待人工核实"
                    )
                )
                self._save(
                    replace(
                        record,
                        phase=TrainingHandoffPhase.EXIT_UNVERIFIED,
                        operator_prompt=prompt,
                    )
                )
                return TrainingHandoffReleaseResult(
                    status="exit_unverified",
                    resource_id=canonical_id,
                    handoff_generation=generation,
                    message=prompt,
                    operator_action_required=True,
                )

            record = self._save(
                replace(
                    record,
                    phase=TrainingHandoffPhase.RESTORING,
                    operator_prompt=None,
                )
            )
            return await self._continue_restore_locked(record)

    async def _continue_restore_locked(
        self,
        record: DeviceHandoffRecord,
    ) -> TrainingHandoffReleaseResult:
        restored = list(record.restored_backend_ids)
        restored_set = set(restored)
        skipped = dict(record.skipped_instances)
        failed: list[str] = []

        for instance in record.preempted_instances:
            if instance.backend_id in restored_set or instance.backend_id in skipped:
                continue
            if self._check_restore_eligibility is not None:
                eligibility = await self._check_restore_eligibility(instance)
                if not eligibility.eligible:
                    skipped[instance.backend_id] = eligibility.reason
                    record = self._save(
                        replace(
                            record,
                            restored_backend_ids=tuple(restored),
                            skipped_instances=dict(skipped),
                        )
                    )
                    continue
                if (
                    eligibility.current_revision is not None
                    and eligibility.current_revision != instance.revision
                ):
                    skipped[instance.backend_id] = "upgraded"
                    record = self._save(
                        replace(
                            record,
                            restored_backend_ids=tuple(restored),
                            skipped_instances=dict(skipped),
                        )
                    )
                    continue

            if self._restore_instance is not None:
                try:
                    ok = await self._restore_instance(instance)
                except Exception:
                    ok = False
                if not ok:
                    failed.append(instance.backend_id)
                    continue

            restored.append(instance.backend_id)
            restored_set.add(instance.backend_id)
            record = self._save(
                replace(
                    record,
                    restored_backend_ids=tuple(restored),
                    skipped_instances=dict(skipped),
                )
            )

        if failed:
            self._save(
                replace(
                    record,
                    phase=TrainingHandoffPhase.RESTORING,
                    restored_backend_ids=tuple(restored),
                    skipped_instances=dict(skipped),
                )
            )
            return TrainingHandoffReleaseResult(
                status="restore_incomplete",
                resource_id=record.resource_id,
                handoff_generation=record.handoff_generation,
                restored_backend_ids=tuple(restored),
                skipped_instances=dict(skipped),
                failed_restore_backend_ids=tuple(failed),
                message=(
                    f"设备 {record.resource_id} 推理恢复中断或部分失败"
                    f"（{', '.join(failed)}），保留恢复进度等待幂等重试"
                ),
            )

        self._save(
            DeviceHandoffRecord(
                resource_id=record.resource_id,
                device_kind=record.device_kind,
                phase=TrainingHandoffPhase.IDLE,
                handoff_generation=record.handoff_generation,
                completed_generation=record.handoff_generation,
                restored_backend_ids=tuple(restored),
                skipped_instances=dict(skipped),
            )
        )
        return TrainingHandoffReleaseResult(
            status="restored",
            resource_id=record.resource_id,
            handoff_generation=record.handoff_generation,
            restored_backend_ids=tuple(restored),
            skipped_instances=dict(skipped),
            message=f"设备 {record.resource_id} 已证实训练退出并完成条件恢复",
        )


__all__ = [
    "DeviceHandoffRecord",
    "ExternalConflictKind",
    "ExternalDeviceConflict",
    "GPUTrainingHandoffCoordinator",
    "HandoffStateStore",
    "InMemoryHandoffStateStore",
    "IneligibleReason",
    "InstanceRestoreEligibility",
    "JsonFileHandoffStateStore",
    "ManagedExecutionMode",
    "ManagedInferenceInstance",
    "ResourceReclaimProof",
    "TrainingExitProof",
    "TrainingHandoffPhase",
    "TrainingHandoffPreemptResult",
    "TrainingHandoffReleaseResult",
]
