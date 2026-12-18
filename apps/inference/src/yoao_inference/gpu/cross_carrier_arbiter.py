"""Cross-carrier managed GPU binding, budget arbitration, eviction, and recovery."""

from __future__ import annotations

from dataclasses import dataclass, field
import secrets
import threading
import time
from typing import Any, Callable, Literal, Mapping, Protocol

from yoao_protocol_v2.lifecycle import (
    AdmissionScope,
    AdmissionTokenClaims,
    LifecycleState,
)

from yoao_inference.gpu.non_container_qualification import (
    QualificationError,
    verify_non_container_qualification_binding,
)
from yoao_inference.gpu.signing import GPUAdmissionTokenSigner


CarrierKind = Literal["container", "local_process", "direct_d2", "direct_d1"]
_MANAGED_SHARED_CARRIERS = frozenset({"container", "local_process", "direct_d2"})


class CrossCarrierGPUError(RuntimeError):
    """Base error for cross-carrier managed GPU arbitration."""

    status_code: int = 403
    error_code: str = "gpu_binding_rejected"

    def __init__(
        self,
        message: str,
        *,
        status_code: int | None = None,
        error_code: str | None = None,
        retry_after_seconds: int | None = None,
    ) -> None:
        super().__init__(message)
        if status_code is not None:
            self.status_code = status_code
        if error_code is not None:
            self.error_code = error_code
        self.retry_after_seconds = retry_after_seconds


class GPUCapacityRetryableError(CrossCarrierGPUError):
    """Retryable 503 when managed GPU capacity cannot be freed safely."""

    status_code = 503
    error_code = "gpu_capacity_unavailable"


class GPUResourceIsolatedError(CrossCarrierGPUError):
    """Fail-closed error when resource or backend state is uncertain or isolated."""

    status_code = 503
    error_code = "gpu_resource_isolated"


@dataclass(frozen=True)
class ManagedGPUResourceSpec:
    """Authoritative physical GPU resource owned by exactly one control plane."""

    resource_id: str
    node_id: str
    verified_host: str
    physical_uuid: str
    partition_id: str | None
    allocatable_mb: int
    control_plane_id: str
    mode: Literal["off", "observe", "enforce"] = "enforce"
    allow_training_handoff: bool = False


@dataclass(frozen=True)
class NonContainerQualificationAttachment:
    report: Mapping[str, Any]
    report_sha256: str
    artifact_sha256: str
    runtime_fingerprint_sha256: str
    weight_sha256: str
    verify_keyring_sha256: str


@dataclass(frozen=True)
class CarrierBackendBinding:
    """Admin-approved binding of one inference backend onto a managed GPU resource."""

    backend_id: str
    carrier: CarrierKind
    resource_id: str
    node_id: str
    verified_host: str
    physical_uuid: str
    partition_id: str | None
    control_plane_id: str
    vram_budget_mb: int
    boot_id: str
    control_epoch: str
    eviction_priority: int = 100
    qualification: NonContainerQualificationAttachment | None = None
    container_receipt_verified: bool = False
    workload_kind: Literal["inference", "training"] = "inference"


@dataclass(frozen=True)
class UnloadProof:
    backend_id: str
    generation: str
    boot_id: str
    unloaded: bool
    gpu_loaded: bool
    reclaimed_mb: int
    active_requests: int = 0
    active_trackers: int = 0


class CarrierControlPlane(Protocol):
    def drain_and_unload(
        self,
        *,
        backend_id: str,
        generation: str,
        drain_token: str,
        unload_token: str,
    ) -> UnloadProof: ...

    def execute_inference(
        self,
        *,
        backend_id: str,
        generation: str,
        predict_token: str,
        payload: Mapping[str, Any],
    ) -> Mapping[str, Any]: ...


@dataclass
class _BackendRuntimeState:
    binding: CarrierBackendBinding
    state: LifecycleState = LifecycleState.UNLOADED
    generation: int = 0
    committed_mb: int = 0
    active_requests: int = 0
    active_trackers: int = 0
    isolated: bool = False
    requires_manual_inspection: bool = False
    isolation_reason: str | None = None


@dataclass
class _ResourceLedger:
    spec: ManagedGPUResourceSpec
    lock: threading.Lock = field(default_factory=threading.Lock)
    backends: dict[str, _BackendRuntimeState] = field(default_factory=dict)
    unknown_external_vram_mb: int = 0
    isolated: bool = False
    isolation_reason: str | None = None
    requires_manual_inspection: bool = False
    peak_committed_mb: int = 0
    eviction_log: list[dict[str, Any]] = field(default_factory=list)


@dataclass(frozen=True)
class AdmissionOutcome:
    backend_id: str
    resource_id: str
    generation: str
    evicted_backends: tuple[str, ...]
    committed_mb_after: int
    output: Mapping[str, Any]


class CrossCarrierGPUArbiter:
    """Enforces inference-to-inference GPU sharing across containers, processes, and D2 direct."""

    def __init__(
        self,
        *,
        control_plane_id: str,
        signer: GPUAdmissionTokenSigner,
        now_fn: Callable[[], int] | None = None,
    ) -> None:
        self._control_plane_id = control_plane_id
        self._signer = signer
        self._now_fn = now_fn or (lambda: int(time.time()))
        self._global_lock = threading.Lock()
        self._resources: dict[str, _ResourceLedger] = {}
        self._physical_owners: dict[tuple[str, str, str | None], str] = {}
        self._redis_available: bool = True

    def register_resource(self, spec: ManagedGPUResourceSpec) -> None:
        if spec.allocatable_mb <= 0:
            raise CrossCarrierGPUError("allocatable_mb must be positive")
        if spec.control_plane_id != self._control_plane_id:
            raise CrossCarrierGPUError(
                f"resource {spec.resource_id} belongs to another control plane {spec.control_plane_id!r}; dual control planes forbidden",
                error_code="dual_control_plane_forbidden",
            )
        physical_key = (spec.verified_host, spec.physical_uuid, spec.partition_id)
        with self._global_lock:
            existing_owner = self._physical_owners.get(physical_key)
            if existing_owner is not None and existing_owner != spec.resource_id:
                raise CrossCarrierGPUError(
                    f"physical GPU {physical_key} is already bound to resource {existing_owner}",
                    error_code="duplicate_physical_resource_mapping",
                )
            self._resources[spec.resource_id] = _ResourceLedger(spec=spec)
            self._physical_owners[physical_key] = spec.resource_id

    def _verify_binding_eligibility(
        self,
        spec: ManagedGPUResourceSpec,
        binding: CarrierBackendBinding,
    ) -> None:
        if binding.workload_kind != "inference" and not spec.allow_training_handoff:
            raise CrossCarrierGPUError(
                "G12 authorizes inference-to-inference GPU sharing only; training co-residency requires G16",
                error_code="training_sharing_requires_g16",
            )
        if binding.carrier == "direct_d1":
            raise CrossCarrierGPUError(
                "D1 unverified direct endpoint cannot share a managed GPU resource (D1 collision rejected)",
                error_code="d1_collision_rejected",
            )
        if binding.carrier not in _MANAGED_SHARED_CARRIERS:
            raise CrossCarrierGPUError(
                f"unsupported carrier {binding.carrier!r}",
                error_code="unsupported_carrier",
            )
        if binding.control_plane_id != spec.control_plane_id:
            raise CrossCarrierGPUError(
                "dual control plane enforcement on the same physical GPU is forbidden",
                error_code="dual_control_plane_forbidden",
            )
        if (
            binding.verified_host != spec.verified_host
            or binding.node_id != spec.node_id
        ):
            raise CrossCarrierGPUError(
                "cross-host pooling by device_uuid alone is forbidden; verified_host and node_id must match",
                error_code="cross_host_uuid_pooling_forbidden",
            )
        if (
            binding.physical_uuid != spec.physical_uuid
            or binding.partition_id != spec.partition_id
        ):
            raise CrossCarrierGPUError(
                "backend physical_uuid or partition_id does not match managed resource",
                error_code="physical_mapping_mismatch",
            )
        if binding.vram_budget_mb <= 0 or binding.vram_budget_mb > spec.allocatable_mb:
            raise CrossCarrierGPUError(
                f"vram_budget_mb {binding.vram_budget_mb} exceeds allocatable {spec.allocatable_mb} MB",
                error_code="vram_budget_invalid",
            )
        if binding.carrier == "container":
            if not binding.container_receipt_verified:
                raise CrossCarrierGPUError(
                    "managed container requires verified container receipt",
                    error_code="container_receipt_unverified",
                )
        else:
            if binding.qualification is None:
                raise CrossCarrierGPUError(
                    f"carrier {binding.carrier} requires G11 non-container GPU qualification",
                    error_code="qualification_missing",
                )
            try:
                verify_non_container_qualification_binding(
                    report=binding.qualification.report,
                    expected_report_sha256=binding.qualification.report_sha256,
                    live_carrier=binding.carrier,
                    live_node_id=binding.node_id,
                    live_verified_host=binding.verified_host,
                    live_physical_uuid=binding.physical_uuid,
                    live_partition_id=binding.partition_id,
                    live_artifact_sha256=binding.qualification.artifact_sha256,
                    live_runtime_fingerprint_sha256=binding.qualification.runtime_fingerprint_sha256,
                    live_weight_sha256=binding.qualification.weight_sha256,
                    live_boot_id=binding.boot_id,
                    live_control_epoch=binding.control_epoch,
                    live_verify_keyring_sha256=binding.qualification.verify_keyring_sha256,
                )
            except (QualificationError, ValueError) as exc:
                raise CrossCarrierGPUError(
                    f"qualification binding verification failed: {exc}",
                    error_code="qualification_mismatch",
                ) from exc

    def bind_backend(
        self,
        binding: CarrierBackendBinding,
        *,
        actor_is_admin: bool,
    ) -> None:
        if not actor_is_admin:
            raise CrossCarrierGPUError(
                "only an administrator may bind instances to a managed GPU resource",
                error_code="admin_required",
            )
        ledger = self._resources.get(binding.resource_id)
        if ledger is None:
            raise CrossCarrierGPUError(
                f"unknown managed GPU resource {binding.resource_id!r}",
                error_code="gpu_resource_unknown",
            )
        with ledger.lock:
            self._verify_binding_eligibility(ledger.spec, binding)
            ledger.backends[binding.backend_id] = _BackendRuntimeState(binding=binding)

    def reactivate_backend(
        self,
        resource_id: str,
        updated_binding: CarrierBackendBinding,
    ) -> None:
        ledger = self._require_ledger(resource_id)
        with ledger.lock:
            self._verify_binding_eligibility(ledger.spec, updated_binding)
            existing = ledger.backends.get(updated_binding.backend_id)
            if existing is None:
                ledger.backends[updated_binding.backend_id] = _BackendRuntimeState(
                    binding=updated_binding
                )
                return
            if existing.binding.boot_id != updated_binding.boot_id:
                existing.isolated = True
                existing.requires_manual_inspection = True
                existing.isolation_reason = "boot_id_changed_during_reactivation"
                existing.binding = updated_binding
                raise GPUResourceIsolatedError(
                    "backend boot_id changed; isolated pending complete reconciliation",
                    error_code="boot_id_changed",
                )
            existing.binding = updated_binding

    def _require_ledger(self, resource_id: str) -> _ResourceLedger:
        ledger = self._resources.get(resource_id)
        if ledger is None:
            raise CrossCarrierGPUError(
                f"unknown managed GPU resource {resource_id!r}",
                error_code="gpu_resource_unknown",
            )
        return ledger

    def set_redis_available(self, available: bool) -> None:
        self._redis_available = available
        if not available:
            for ledger in self._resources.values():
                with ledger.lock:
                    ledger.isolated = True
                    ledger.requires_manual_inspection = True
                    ledger.isolation_reason = "redis_ledger_unavailable"

    def set_unknown_external_vram(self, resource_id: str, vram_mb: int) -> None:
        if vram_mb < 0:
            raise ValueError("vram_mb must be non-negative")
        ledger = self._require_ledger(resource_id)
        with ledger.lock:
            ledger.unknown_external_vram_mb = vram_mb

    def set_active_trackers(
        self, resource_id: str, backend_id: str, count: int
    ) -> None:
        ledger = self._require_ledger(resource_id)
        with ledger.lock:
            ledger.backends[backend_id].active_trackers = count

    def mark_backend_offline_or_boot_changed(
        self,
        resource_id: str,
        backend_id: str,
        *,
        reason: str,
    ) -> None:
        ledger = self._require_ledger(resource_id)
        with ledger.lock:
            state = ledger.backends[backend_id]
            state.isolated = True
            state.requires_manual_inspection = True
            state.isolation_reason = reason
            state.state = LifecycleState.UNKNOWN

    def reconcile_resource(
        self,
        resource_id: str,
        *,
        verified_backend_states: Mapping[str, tuple[str, bool, int]],
        external_vram_mb: int = 0,
        complete_evidence: bool = True,
    ) -> bool:
        """Reconcile isolated state; auto-recovers only with complete fresh proof."""

        if not self._redis_available:
            raise GPUResourceIsolatedError(
                "cannot reconcile while Redis ledger is unavailable"
            )
        ledger = self._require_ledger(resource_id)
        with ledger.lock:
            if not complete_evidence:
                ledger.isolated = True
                ledger.requires_manual_inspection = True
                return False
            for backend_id, rt in ledger.backends.items():
                if backend_id not in verified_backend_states:
                    rt.isolated = True
                    rt.requires_manual_inspection = True
                    ledger.requires_manual_inspection = True
                    return False
                live_boot, gpu_loaded, live_mb = verified_backend_states[backend_id]
                if live_boot != rt.binding.boot_id:
                    rt.isolated = True
                    rt.requires_manual_inspection = True
                    ledger.requires_manual_inspection = True
                    return False
                rt.state = (
                    LifecycleState.RESIDENT if gpu_loaded else LifecycleState.UNLOADED
                )
                rt.committed_mb = rt.binding.vram_budget_mb if gpu_loaded else 0
                if gpu_loaded and live_mb > rt.binding.vram_budget_mb:
                    rt.committed_mb = live_mb
                rt.isolated = False
                rt.requires_manual_inspection = False
                rt.isolation_reason = None
            ledger.unknown_external_vram_mb = external_vram_mb
            ledger.isolated = False
            ledger.requires_manual_inspection = False
            ledger.isolation_reason = None
            return True

    def _mint_token(
        self,
        binding: CarrierBackendBinding,
        *,
        scope: AdmissionScope,
        generation: str,
        owner: str | None = None,
        operation: str | None = None,
    ) -> str:
        claims = AdmissionTokenClaims(
            backend_registry_id=binding.backend_id,
            gpu_resource_id=binding.resource_id,
            boot_id=binding.boot_id,
            generation=generation,
            control_epoch=binding.control_epoch,
            scope=scope,
            jti=secrets.token_hex(16),
            exp=self._now_fn() + 60,
            owner=owner,
            operation=operation,
        )
        return self._signer.sign(claims)

    def _committed_total_locked(self, ledger: _ResourceLedger) -> int:
        backend_sum = sum(rt.committed_mb for rt in ledger.backends.values())
        return backend_sum + ledger.unknown_external_vram_mb

    def _evict_backend_locked(
        self,
        ledger: _ResourceLedger,
        victim: _BackendRuntimeState,
        control_plane: CarrierControlPlane,
        *,
        reason: str,
    ) -> bool:
        if victim.active_requests > 0 or victim.active_trackers > 0:
            return False
        if victim.isolated or victim.state is not LifecycleState.RESIDENT:
            return False
        gen_str = str(victim.generation)
        drain_tok = self._mint_token(
            victim.binding,
            scope=AdmissionScope.DRAIN,
            generation=gen_str,
            owner=self._control_plane_id,
            operation=f"evict-drain-{reason}",
        )
        unload_tok = self._mint_token(
            victim.binding,
            scope=AdmissionScope.UNLOAD,
            generation=gen_str,
            owner=self._control_plane_id,
            operation=f"evict-unload-{reason}",
        )
        try:
            proof = control_plane.drain_and_unload(
                backend_id=victim.binding.backend_id,
                generation=gen_str,
                drain_token=drain_tok,
                unload_token=unload_tok,
            )
        except Exception as exc:
            victim.isolated = True
            victim.requires_manual_inspection = True
            victim.isolation_reason = f"unload_failed:{type(exc).__name__}"
            victim.state = LifecycleState.UNKNOWN
            return False

        proof_valid = (
            proof.backend_id == victim.binding.backend_id
            and proof.generation == gen_str
            and proof.boot_id == victim.binding.boot_id
            and proof.unloaded is True
            and proof.gpu_loaded is False
            and proof.active_requests == 0
            and proof.active_trackers == 0
        )
        if not proof_valid:
            victim.isolated = True
            victim.requires_manual_inspection = True
            victim.isolation_reason = "unload_proof_invalid_or_stale"
            victim.state = LifecycleState.UNKNOWN
            return False

        victim.state = LifecycleState.UNLOADED
        victim.committed_mb = 0
        ledger.eviction_log.append(
            {
                "backend_id": victim.binding.backend_id,
                "carrier": victim.binding.carrier,
                "generation": gen_str,
                "reason": reason,
                "reclaimed_mb": proof.reclaimed_mb,
            }
        )
        return True

    def reclaim_idle_backend(
        self,
        resource_id: str,
        backend_id: str,
        control_plane: CarrierControlPlane,
    ) -> bool:
        """Reclaim an idle backend using the same drain -> generational unload -> proof flow."""

        if not self._redis_available:
            raise GPUResourceIsolatedError("Redis ledger unavailable")
        ledger = self._require_ledger(resource_id)
        with ledger.lock:
            if ledger.isolated:
                raise GPUResourceIsolatedError(
                    ledger.isolation_reason or "resource isolated"
                )
            victim = ledger.backends[backend_id]
            return self._evict_backend_locked(
                ledger, victim, control_plane, reason="idle_reclaim"
            )

    def dispatch_inference(
        self,
        *,
        resource_id: str,
        backend_id: str,
        payload: Mapping[str, Any],
        control_plane: CarrierControlPlane,
        live_boot_id: str | None = None,
        retry_after_seconds: int = 3,
    ) -> AdmissionOutcome:
        if not self._redis_available:
            raise GPUResourceIsolatedError(
                "Redis ledger unavailable; refusing admission without clearing ledger"
            )
        ledger = self._require_ledger(resource_id)
        evicted: list[str] = []

        with ledger.lock:
            if ledger.isolated:
                raise GPUResourceIsolatedError(
                    f"resource {resource_id} is isolated ({ledger.isolation_reason}); reconcile before admitting"
                )
            rt = ledger.backends.get(backend_id)
            if rt is None:
                raise CrossCarrierGPUError(
                    f"backend {backend_id!r} is not bound to {resource_id!r}",
                    error_code="backend_unbound",
                )
            if live_boot_id is not None and live_boot_id != rt.binding.boot_id:
                rt.isolated = True
                rt.requires_manual_inspection = True
                rt.isolation_reason = "boot_id_drift"
                rt.state = LifecycleState.UNKNOWN
                raise GPUResourceIsolatedError(
                    "backend boot_id drifted; isolated for reconciliation",
                    error_code="boot_id_changed",
                )
            if rt.isolated:
                raise GPUResourceIsolatedError(
                    f"backend {backend_id} is isolated ({rt.isolation_reason})"
                )

            self._verify_binding_eligibility(ledger.spec, rt.binding)

            if rt.state is not LifecycleState.RESIDENT:
                needed = rt.binding.vram_budget_mb
                committed = self._committed_total_locked(ledger)
                if committed + needed > ledger.spec.allocatable_mb:
                    candidates = sorted(
                        (
                            item
                            for bid, item in ledger.backends.items()
                            if bid != backend_id
                            and item.state is LifecycleState.RESIDENT
                            and not item.isolated
                            and item.active_requests == 0
                            and item.active_trackers == 0
                        ),
                        key=lambda item: (
                            item.binding.eviction_priority,
                            item.binding.backend_id,
                        ),
                    )
                    for victim in candidates:
                        if self._evict_backend_locked(
                            ledger, victim, control_plane, reason=f"admit:{backend_id}"
                        ):
                            evicted.append(victim.binding.backend_id)
                        if (
                            self._committed_total_locked(ledger) + needed
                            <= ledger.spec.allocatable_mb
                        ):
                            break

                projected = self._committed_total_locked(ledger) + needed
                if projected > ledger.spec.allocatable_mb:
                    raise GPUCapacityRetryableError(
                        f"insufficient GPU capacity on {resource_id}: projected {projected} MB > allocatable {ledger.spec.allocatable_mb} MB",
                        retry_after_seconds=retry_after_seconds,
                    )
                rt.generation += 1
                rt.committed_mb = needed
                rt.state = LifecycleState.RESIDENT

            committed_after = self._committed_total_locked(ledger)
            if committed_after > ledger.peak_committed_mb:
                ledger.peak_committed_mb = committed_after
            rt.active_requests += 1
            gen_str = str(rt.generation)
            predict_token = self._mint_token(
                rt.binding,
                scope=AdmissionScope.PREDICT,
                generation=gen_str,
            )

        try:
            output = control_plane.execute_inference(
                backend_id=backend_id,
                generation=gen_str,
                predict_token=predict_token,
                payload=payload,
            )
        finally:
            with ledger.lock:
                rt.active_requests = max(0, rt.active_requests - 1)

        return AdmissionOutcome(
            backend_id=backend_id,
            resource_id=resource_id,
            generation=gen_str,
            evicted_backends=tuple(evicted),
            committed_mb_after=committed_after,
            output=output,
        )

    def snapshot_resource(self, resource_id: str) -> dict[str, Any]:
        ledger = self._require_ledger(resource_id)
        with ledger.lock:
            return {
                "resource_id": resource_id,
                "allocatable_mb": ledger.spec.allocatable_mb,
                "committed_mb": self._committed_total_locked(ledger),
                "peak_committed_mb": ledger.peak_committed_mb,
                "unknown_external_vram_mb": ledger.unknown_external_vram_mb,
                "isolated": ledger.isolated,
                "requires_manual_inspection": ledger.requires_manual_inspection,
                "evictions": list(ledger.eviction_log),
                "backends": {
                    bid: {
                        "carrier": rt.binding.carrier,
                        "state": rt.state.value,
                        "generation": rt.generation,
                        "committed_mb": rt.committed_mb,
                        "isolated": rt.isolated,
                        "requires_manual_inspection": rt.requires_manual_inspection,
                    }
                    for bid, rt in ledger.backends.items()
                },
            }


__all__ = [
    "AdmissionOutcome",
    "CarrierBackendBinding",
    "CarrierControlPlane",
    "CarrierKind",
    "CrossCarrierGPUArbiter",
    "CrossCarrierGPUError",
    "GPUCapacityRetryableError",
    "GPUResourceIsolatedError",
    "ManagedGPUResourceSpec",
    "NonContainerQualificationAttachment",
    "UnloadProof",
]
