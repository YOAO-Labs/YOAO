"""Inference-to-training exclusive GPU handoff arbiter and node slot guard."""

from __future__ import annotations

from dataclasses import dataclass, field
import secrets
import threading
import time
from typing import Any, Callable, Literal, Protocol

from yoao_protocol_v2.lifecycle import AdmissionScope, AdmissionTokenClaims

from yoao_inference.gpu.signing import GPUAdmissionTokenSigner


HandoffPurpose = Literal["train", "trial_train", "resume"]
HandoffPhase = Literal[
    "idle",
    "draining",
    "exclusive_granted",
    "isolated",
]


class TrainingHandoffError(RuntimeError):
    """Raised when exclusive GPU handoff or restoration fails safely."""

    def __init__(
        self,
        message: str,
        *,
        code: str = "gpu_handoff_rejected",
        status_code: int = 409,
        blockers: tuple[str, ...] = (),
    ) -> None:
        super().__init__(message)
        self.code = code
        self.status_code = status_code
        self.blockers = blockers


@dataclass(frozen=True)
class SharedGPUResourceDescriptor:
    resource_id: str
    node_id: str
    verified_host: str
    physical_uuid: str
    partition_id: str | None
    allocatable_mb: int
    control_plane_id: str
    arbiter_mode: Literal["off", "observe", "enforce"] = "enforce"
    partition_ambiguous: bool = False
    allow_non_container_inference: bool = True


@dataclass
class ManagedInferenceOccupant:
    backend_id: str
    carrier: Literal["container", "local_process", "direct_d2", "direct_d1"]
    boot_id: str
    control_epoch: str
    original_weight_sha256: str
    generation: int = 1
    resident: bool = True
    healthy: bool = True
    authorized: bool = True
    active_requests: int = 0
    active_trackers: int = 0
    active_native_ops: int = 0
    g12_qualified: bool = False


@dataclass(frozen=True)
class DrainUnloadReceipt:
    backend_id: str
    generation: str
    boot_id: str
    unloaded: bool
    gpu_loaded: bool
    cuda_synchronized: bool
    free_vram_mb: int


class InferenceDrainController(Protocol):
    def drain_and_unload_for_training(
        self,
        *,
        backend_id: str,
        generation: str,
        drain_token: str,
        unload_token: str,
    ) -> DrainUnloadReceipt: ...


@dataclass(frozen=True)
class TrainingSlotLeaseRef:
    resource_id: str
    attempt_id: str
    slot_fence: str
    executor_boot_gen: int
    operation_id: str
    purpose: HandoffPurpose
    cancelled: bool = False
    lease_active: bool = True


@dataclass(frozen=True)
class TrainingExclusivePermit:
    permit_id: str
    resource_id: str
    handoff_generation: int
    attempt_id: str
    slot_fence: str
    executor_boot_gen: int
    operation_id: str
    purpose: HandoffPurpose
    issued_at: int
    expires_at: int


@dataclass(frozen=True)
class TrainingExitProof:
    attempt_id: str
    slot_fence: str
    executor_boot_gen: int
    handoff_generation: int
    exit_status: Literal["succeeded", "failed", "cancelled", "oom"]
    process_exited: bool
    descendants_exited: bool
    vram_reclaimed: bool
    live_used_vram_mb: int


@dataclass
class _HandoffResourceState:
    spec: SharedGPUResourceDescriptor
    lock: threading.Lock = field(default_factory=threading.Lock)
    occupants: dict[str, ManagedInferenceOccupant] = field(default_factory=dict)
    phase: HandoffPhase = "idle"
    handoff_generation: int = 0
    active_intent: TrainingSlotLeaseRef | None = None
    active_permit: TrainingExclusivePermit | None = None
    used_operation_ids: set[str] = field(default_factory=set)
    unknown_external_vram_mb: int = 0
    has_d1_collision: bool = False
    pending_unload_backends: set[str] = field(default_factory=set)
    isolation_reason: str | None = None
    audit_events: list[dict[str, Any]] = field(default_factory=list)


class NodeTrainingSlotGuard:
    """Node-side slot lock serializing permit verification, spawn_intent persistence, and revocation."""

    def __init__(self, *, now_fn: Callable[[], int] | None = None) -> None:
        self._lock = threading.Lock()
        self._now_fn = now_fn or (lambda: int(time.time()))
        self._revoked_permits: set[str] = set()
        self._persisted_spawn_intents: dict[str, dict[str, Any]] = {}

    def revoke_permit(self, permit_id: str) -> bool:
        """Revoke permit before launch; returns False if spawn_intent was already persisted."""

        with self._lock:
            if permit_id in self._persisted_spawn_intents:
                return False
            self._revoked_permits.add(permit_id)
            return True

    def has_spawn_intent(self, permit_id: str) -> bool:
        with self._lock:
            return permit_id in self._persisted_spawn_intents

    def authorize_and_persist_spawn_intent(
        self,
        *,
        lease: TrainingSlotLeaseRef,
        permit: TrainingExclusivePermit,
    ) -> dict[str, Any]:
        with self._lock:
            if not lease.lease_active or lease.cancelled:
                raise TrainingHandoffError(
                    "training lease is inactive or cancelled; refusing launch",
                    code="lease_inactive_or_cancelled",
                )
            if permit.permit_id in self._revoked_permits:
                raise TrainingHandoffError(
                    "exclusive permit was already revoked; late launch blocked",
                    code="permit_revoked",
                )
            if self._now_fn() >= permit.expires_at:
                raise TrainingHandoffError(
                    "exclusive permit expired before launch",
                    code="permit_expired",
                )
            if (
                permit.resource_id != lease.resource_id
                or permit.attempt_id != lease.attempt_id
                or permit.slot_fence != lease.slot_fence
                or permit.executor_boot_gen != lease.executor_boot_gen
                or permit.operation_id != lease.operation_id
            ):
                raise TrainingHandoffError(
                    "permit does not match current training lease fence",
                    code="permit_fence_mismatch",
                )
            record = {
                "permit_id": permit.permit_id,
                "handoff_generation": permit.handoff_generation,
                "attempt_id": lease.attempt_id,
                "slot_fence": lease.slot_fence,
                "executor_boot_gen": lease.executor_boot_gen,
                "purpose": permit.purpose,
                "persisted_at": self._now_fn(),
            }
            self._persisted_spawn_intents[permit.permit_id] = record
            return dict(record)


class TrainingGPUHandoffArbiter:
    """Authoritative physical GPU admission barrier shared between inference and training."""

    def __init__(
        self,
        *,
        control_plane_id: str,
        signer: GPUAdmissionTokenSigner,
        now_fn: Callable[[], int] | None = None,
        vram_baseline_tolerance_mb: int = 512,
    ) -> None:
        self._control_plane_id = control_plane_id
        self._signer = signer
        self._now_fn = now_fn or (lambda: int(time.time()))
        self._vram_tol_mb = vram_baseline_tolerance_mb
        self._global_lock = threading.Lock()
        self._resources: dict[str, _HandoffResourceState] = {}
        self._physical_map: dict[tuple[str, str, str | None], str] = {}
        self._redis_available: bool = True

    def register_resource(self, spec: SharedGPUResourceDescriptor) -> None:
        if spec.control_plane_id != self._control_plane_id:
            raise TrainingHandoffError(
                "cannot share GPU controlled by a second control plane",
                code="dual_control_plane",
            )
        physical_key = (spec.verified_host, spec.physical_uuid, spec.partition_id)
        with self._global_lock:
            existing = self._physical_map.get(physical_key)
            if existing is not None and existing != spec.resource_id:
                raise TrainingHandoffError(
                    f"duplicate physical GPU mapping for {physical_key}",
                    code="duplicate_physical_mapping",
                )
            self._resources[spec.resource_id] = _HandoffResourceState(spec=spec)
            self._physical_map[physical_key] = spec.resource_id

    def register_inference_occupant(
        self, resource_id: str, occupant: ManagedInferenceOccupant
    ) -> None:
        st = self._require(resource_id)
        with st.lock:
            if occupant.carrier == "direct_d1":
                st.has_d1_collision = True
                return
            if (
                occupant.carrier in ("local_process", "direct_d2")
                and not occupant.g12_qualified
            ):
                raise TrainingHandoffError(
                    f"non-container carrier {occupant.carrier} must be G12-qualified before sharing",
                    code="g12_qualification_required",
                )
            st.occupants[occupant.backend_id] = occupant

    def _require(self, resource_id: str) -> _HandoffResourceState:
        st = self._resources.get(resource_id)
        if st is None:
            raise TrainingHandoffError(
                f"unknown GPU resource {resource_id!r}",
                code="resource_unknown",
                status_code=404,
            )
        return st

    def set_unknown_external_vram(self, resource_id: str, vram_mb: int) -> None:
        st = self._require(resource_id)
        with st.lock:
            st.unknown_external_vram_mb = max(0, vram_mb)

    def simulate_redis_loss(self) -> None:
        self._redis_available = False
        for st in self._resources.values():
            with st.lock:
                st.phase = "isolated"
                st.isolation_reason = "redis_loss"

    def restore_redis_connection(self) -> None:
        self._redis_available = True

    def simulate_arbiter_restart(self, resource_id: str) -> None:
        """On restart during exclusivity, restore admission barrier until physical reconciliation."""

        st = self._require(resource_id)
        with st.lock:
            if st.phase in ("draining", "exclusive_granted"):
                st.phase = "isolated"
                st.isolation_reason = "restarted_during_exclusivity"

    def force_release_training_lease_without_physical_proof(
        self, resource_id: str
    ) -> None:
        """Manual lease force-release NEVER lifts physical GPU isolation."""

        st = self._require(resource_id)
        with st.lock:
            st.phase = "isolated"
            st.isolation_reason = "manual_lease_force_release_unverified_device"

    def mark_agent_disconnected(self, resource_id: str) -> None:
        st = self._require(resource_id)
        with st.lock:
            if st.phase in ("draining", "exclusive_granted"):
                st.phase = "isolated"
                st.isolation_reason = "agent_disconnected_during_exclusivity"

    def _mint(
        self,
        spec: SharedGPUResourceDescriptor,
        occ: ManagedInferenceOccupant,
        *,
        scope: AdmissionScope,
        operation: str,
    ) -> str:
        return self._signer.sign(
            AdmissionTokenClaims(
                backend_registry_id=occ.backend_id,
                gpu_resource_id=spec.resource_id,
                boot_id=occ.boot_id,
                generation=str(occ.generation),
                control_epoch=occ.control_epoch,
                scope=scope,
                jti=secrets.token_hex(16),
                exp=self._now_fn() + 60,
                owner=self._control_plane_id,
                operation=operation,
            )
        )

    def admit_inference_request(
        self,
        resource_id: str,
        backend_id: str,
    ) -> dict[str, Any]:
        """Admit inference on demand, honoring exclusive training fences and preserving original weights."""

        if not self._redis_available:
            raise TrainingHandoffError(
                "Redis unavailable; inference admission fenced",
                code="redis_unavailable",
                status_code=503,
            )
        st = self._require(resource_id)
        with st.lock:
            if st.phase != "idle":
                raise TrainingHandoffError(
                    f"resource {resource_id} is {st.phase} ({st.isolation_reason or 'training_exclusive'}); wait or route to another GPU",
                    code="gpu_fenced_for_training_or_isolated",
                    status_code=503,
                )
            occ = st.occupants.get(backend_id)
            if occ is None or not occ.authorized or not occ.healthy:
                raise TrainingHandoffError(
                    f"inference backend {backend_id!r} is unauthorized or unhealthy",
                    code="inference_backend_unavailable",
                    status_code=503,
                )
            reloaded = False
            if not occ.resident:
                occ.generation += 1
                occ.resident = True
                reloaded = True
            return {
                "resource_id": resource_id,
                "backend_id": backend_id,
                "generation": occ.generation,
                "weight_sha256": occ.original_weight_sha256,
                "reloaded_on_demand": reloaded,
            }

    def request_exclusive_handoff(
        self,
        *,
        lease: TrainingSlotLeaseRef,
        drain_controller: InferenceDrainController,
        slot_guard: NodeTrainingSlotGuard,
        permit_ttl_seconds: int = 300,
    ) -> TrainingExclusivePermit:
        if not self._redis_available:
            raise TrainingHandoffError(
                "Redis unavailable; refusing handoff",
                code="redis_unavailable",
                status_code=503,
            )
        st = self._require(lease.resource_id)
        with st.lock:
            if st.spec.arbiter_mode != "enforce":
                raise TrainingHandoffError(
                    f"shared GPU handoff requires enforce mode (got {st.spec.arbiter_mode!r})",
                    code="arbiter_not_enforcing",
                )
            if st.spec.partition_ambiguous:
                raise TrainingHandoffError(
                    "GPU partition relationship is ambiguous; refusing sharing",
                    code="partition_ambiguous",
                )
            if st.has_d1_collision:
                raise TrainingHandoffError(
                    "D1 unverified direct endpoint present on GPU; refusing sharing",
                    code="d1_collision",
                )
            if st.unknown_external_vram_mb > 0:
                raise TrainingHandoffError(
                    "unknown external GPU occupancy detected; refusing sharing",
                    code="unknown_external_occupancy",
                )
            if not lease.lease_active or lease.cancelled:
                raise TrainingHandoffError(
                    "training slot lease is inactive or cancelled",
                    code="lease_invalid",
                )
            if lease.operation_id in st.used_operation_ids:
                raise TrainingHandoffError(
                    "each train, trial_train, and resume requires a fresh handoff permit and operation_id",
                    code="permit_reuse_forbidden",
                )
            if st.phase != "idle":
                raise TrainingHandoffError(
                    f"resource {lease.resource_id} is already {st.phase}; refusing concurrent training claim",
                    code="resource_not_idle",
                    status_code=503,
                )

            for occ in st.occupants.values():
                if (
                    occ.carrier in ("local_process", "direct_d2")
                    and not st.spec.allow_non_container_inference
                ):
                    raise TrainingHandoffError(
                        f"non-container carrier {occ.carrier} is not yet enabled for training handoff on this resource",
                        code="non_container_handoff_disabled",
                    )

            st.phase = "draining"
            st.handoff_generation += 1
            gen = st.handoff_generation
            st.active_intent = lease
            st.audit_events.append(
                {
                    "event": "handoff_intent_persisted",
                    "handoff_generation": gen,
                    "attempt_id": lease.attempt_id,
                    "slot_fence": lease.slot_fence,
                    "purpose": lease.purpose,
                }
            )

            blockers: list[str] = []
            for occ in st.occupants.values():
                if not occ.resident:
                    continue
                if occ.active_requests > 0:
                    blockers.append(f"active_requests:{occ.backend_id}")
                if occ.active_trackers > 0:
                    blockers.append(f"active_trackers:{occ.backend_id}")
                if occ.active_native_ops > 0:
                    blockers.append(f"active_native_ops:{occ.backend_id}")

            if blockers:
                st.phase = "idle"
                st.active_intent = None
                raise TrainingHandoffError(
                    "inference occupants are still busy; bounded drain wait timed out",
                    code="drain_blocked",
                    status_code=503,
                    blockers=tuple(blockers),
                )

            for occ in st.occupants.values():
                if not occ.resident:
                    continue
                st.pending_unload_backends.add(occ.backend_id)
                drain_tok = self._mint(
                    st.spec,
                    occ,
                    scope=AdmissionScope.DRAIN,
                    operation=f"handoff-drain-{gen}",
                )
                unload_tok = self._mint(
                    st.spec,
                    occ,
                    scope=AdmissionScope.UNLOAD,
                    operation=f"handoff-unload-{gen}",
                )
                try:
                    receipt = drain_controller.drain_and_unload_for_training(
                        backend_id=occ.backend_id,
                        generation=str(occ.generation),
                        drain_token=drain_tok,
                        unload_token=unload_tok,
                    )
                except Exception as exc:
                    st.phase = "isolated"
                    st.isolation_reason = (
                        f"unload_timeout_or_error:{occ.backend_id}:{type(exc).__name__}"
                    )
                    raise TrainingHandoffError(
                        f"unload failed for {occ.backend_id}; resource isolated",
                        code="unload_failed_isolated",
                        status_code=503,
                        blockers=(f"unload_failed:{occ.backend_id}",),
                    ) from exc

                valid = (
                    receipt.backend_id == occ.backend_id
                    and receipt.generation == str(occ.generation)
                    and receipt.boot_id == occ.boot_id
                    and receipt.unloaded is True
                    and receipt.gpu_loaded is False
                    and receipt.cuda_synchronized is True
                    and receipt.free_vram_mb
                    >= st.spec.allocatable_mb - self._vram_tol_mb
                )
                if not valid:
                    st.phase = "isolated"
                    st.isolation_reason = f"invalid_unload_receipt:{occ.backend_id}"
                    raise TrainingHandoffError(
                        f"unload receipt invalid or stale for {occ.backend_id}; resource isolated",
                        code="invalid_unload_receipt",
                        status_code=503,
                        blockers=(f"invalid_receipt:{occ.backend_id}",),
                    )
                occ.resident = False
                st.pending_unload_backends.discard(occ.backend_id)

            now = self._now_fn()
            permit = TrainingExclusivePermit(
                permit_id=f"permit-{gen}-{secrets.token_hex(8)}",
                resource_id=lease.resource_id,
                handoff_generation=gen,
                attempt_id=lease.attempt_id,
                slot_fence=lease.slot_fence,
                executor_boot_gen=lease.executor_boot_gen,
                operation_id=lease.operation_id,
                purpose=lease.purpose,
                issued_at=now,
                expires_at=now + permit_ttl_seconds,
            )
            st.used_operation_ids.add(lease.operation_id)
            st.active_permit = permit
            st.phase = "exclusive_granted"
            st.audit_events.append(
                {
                    "event": "exclusive_permit_granted",
                    "permit_id": permit.permit_id,
                    "handoff_generation": gen,
                    "purpose": lease.purpose,
                }
            )
            return permit

    def cancel_handoff_before_launch(
        self,
        *,
        resource_id: str,
        permit: TrainingExclusivePermit,
        slot_guard: NodeTrainingSlotGuard,
    ) -> bool:
        """Withdraw intent and restore inference ONLY if permit revoked, no late launch, and no pending unload."""

        st = self._require(resource_id)
        with st.lock:
            if st.pending_unload_backends:
                st.phase = "isolated"
                st.isolation_reason = "pending_unload_during_cancel"
                return False
            revoked = slot_guard.revoke_permit(permit.permit_id)
            if not revoked or slot_guard.has_spawn_intent(permit.permit_id):
                st.phase = "isolated"
                st.isolation_reason = "spawn_intent_already_persisted"
                return False
            st.active_permit = None
            st.active_intent = None
            st.phase = "idle"
            st.isolation_reason = None
            return True

    def return_exclusive_permit(
        self,
        *,
        resource_id: str,
        proof: TrainingExitProof,
    ) -> dict[str, Any]:
        """Verify process + descendant exit and VRAM reclaim under matching fence, then reopen inference."""

        if not self._redis_available:
            raise TrainingHandoffError(
                "Redis unavailable; keeping physical isolation",
                code="redis_unavailable",
                status_code=503,
            )
        st = self._require(resource_id)
        with st.lock:
            if st.phase == "isolated":
                raise TrainingHandoffError(
                    f"resource is isolated ({st.isolation_reason}); explicit physical reconciliation required",
                    code="isolated_requires_reconciliation",
                    status_code=409,
                )
            permit = st.active_permit
            if permit is None or st.phase != "exclusive_granted":
                raise TrainingHandoffError(
                    "no active exclusive permit to return (late or duplicate return rejected)",
                    code="no_active_permit",
                )
            if (
                proof.handoff_generation != permit.handoff_generation
                or proof.attempt_id != permit.attempt_id
                or proof.slot_fence != permit.slot_fence
                or proof.executor_boot_gen != permit.executor_boot_gen
            ):
                raise TrainingHandoffError(
                    "stale generation or mismatched fence on permit return",
                    code="stale_permit_return",
                )
            if (
                not proof.process_exited
                or not proof.descendants_exited
                or not proof.vram_reclaimed
                or proof.live_used_vram_mb > self._vram_tol_mb
            ):
                st.phase = "isolated"
                st.isolation_reason = "surviving_process_or_unreclaimed_vram"
                raise TrainingHandoffError(
                    "training process/descendants still alive or VRAM not reclaimed; resource isolated",
                    code="exit_proof_incomplete_isolated",
                    status_code=409,
                )

            st.active_permit = None
            st.active_intent = None
            st.phase = "idle"
            st.isolation_reason = None
            restorable = [
                {
                    "backend_id": occ.backend_id,
                    "original_weight_sha256": occ.original_weight_sha256,
                }
                for occ in st.occupants.values()
                if occ.authorized and occ.healthy
            ]
            st.audit_events.append(
                {
                    "event": "exclusive_permit_returned",
                    "handoff_generation": proof.handoff_generation,
                    "exit_status": proof.exit_status,
                    "restorable_inference_backends": [
                        item["backend_id"] for item in restorable
                    ],
                }
            )
            return {
                "resource_id": resource_id,
                "phase": st.phase,
                "restorable_backends": restorable,
            }

    def reconcile_isolated_resource(
        self,
        *,
        resource_id: str,
        local_log_verified: bool,
        runtime_processes_alive: int,
        device_used_vram_mb: int,
    ) -> bool:
        """Lift physical isolation ONLY after local log, runtime, and device reconciliation."""

        if not self._redis_available:
            return False
        st = self._require(resource_id)
        with st.lock:
            if (
                not local_log_verified
                or runtime_processes_alive != 0
                or device_used_vram_mb > self._vram_tol_mb
            ):
                st.phase = "isolated"
                return False
            st.pending_unload_backends.clear()
            st.active_permit = None
            st.active_intent = None
            st.phase = "idle"
            st.isolation_reason = None
            return True

    def resource_phase(self, resource_id: str) -> HandoffPhase:
        st = self._require(resource_id)
        with st.lock:
            return st.phase


__all__ = [
    "DrainUnloadReceipt",
    "HandoffPhase",
    "HandoffPurpose",
    "InferenceDrainController",
    "ManagedInferenceOccupant",
    "NodeTrainingSlotGuard",
    "SharedGPUResourceDescriptor",
    "TrainingExclusivePermit",
    "TrainingExitProof",
    "TrainingGPUHandoffArbiter",
    "TrainingHandoffError",
    "TrainingSlotLeaseRef",
]
