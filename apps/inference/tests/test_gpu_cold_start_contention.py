"""Deterministic behavioral tests for concurrent cold-start contention in GPU dispatch."""

from __future__ import annotations

import asyncio
from contextlib import asynccontextmanager
from dataclasses import dataclass, field
from datetime import UTC, datetime
import uuid

from cryptography.hazmat.primitives.asymmetric.ed25519 import Ed25519PrivateKey
import pytest
from yoao.contracts.protocol_v2.lifecycle import AdmissionScope

from yoao_inference.gpu import dispatch as gpu_dispatch
from yoao_inference.gpu.contracts import (
    GPUArbiterDispatchError,
    GPUArbiterErrorCode,
    GPUDispatchRequest,
)
from yoao_inference.gpu.dispatch import build_gpu_dispatch_context_factory
from yoao_inference.gpu.ledger import (
    GPUAdmissionResult,
    GPUAllocation,
    GPUAllocationState,
    GPUCardSnapshot,
    GPULeaseMutationResult,
    GPUQueueResult,
    GPURequestLease,
    GPURequestLeaseState,
    GPUTransitionOwnerResult,
    GPUTransitionResult,
)
from yoao_inference.gpu.proofs import (
    GPUColdRuntimeSubject,
    GPUColdRuntimeSubjectError,
    GPUColdTerminalCommitResult,
    GPUPreparedColdRuntimeSubject,
    GPUResidentRuntimeSubject,
    GPUResidentRuntimeSubjectError,
)
from yoao_inference.gpu.settings import (
    GPUArbiterMode,
    GPUAuthoritySettings,
    GPUResourceSettings,
)
from yoao_inference.gpu.signing import GPUAdmissionTokenSigner

_RESOURCE = "node-unit/GPU-0"


class _Clock:
    def monotonic(self) -> float:
        return asyncio.get_running_loop().time()

    def time(self) -> float:
        return datetime.now(UTC).timestamp()

    async def sleep(self, delay: float) -> None:
        await asyncio.sleep(delay)


class _UnusedEndpointSource:
    async def open_owned(self, *args, **kwargs):
        raise AssertionError("unexpected endpoint lookup")

    async def readiness(self) -> bool:
        return True


class _UnusedTransport:
    @asynccontextmanager
    async def control_binding(self, *args, **kwargs):
        yield None


@dataclass
class _StubAuthorityState:
    backend_id: uuid.UUID
    resource_id: str = _RESOURCE
    budget_mb: int = 1024
    membership_epoch: int = 1
    generation_high_water: int = 0
    control_epoch: str = "1"
    runtime_epoch: int = 0
    residency_state: str = "unloaded"
    residency_generation: str | None = None
    lock: asyncio.Lock = field(default_factory=asyncio.Lock)

    def read_resident(self) -> GPUResidentRuntimeSubject:
        if self.residency_state != "resident" or self.residency_generation is None:
            raise GPUResidentRuntimeSubjectError("resident_runtime_not_ready")
        return GPUResidentRuntimeSubject(
            backend_registry_id=self.backend_id,
            gpu_resource_id=self.resource_id,
            membership_epoch=self.membership_epoch,
            budget_mb=self.budget_mb,
            eviction_priority=0,
            max_concurrency=4,
            boot_id=f"boot-{self.backend_id}",
            generation=self.residency_generation,
            control_epoch=self.control_epoch,
            runtime_epoch=self.runtime_epoch,
            db_now=datetime.now(UTC),
        )

    def read_cold(self) -> GPUColdRuntimeSubject:
        if self.residency_state != "unloaded":
            raise GPUColdRuntimeSubjectError("cold_runtime_not_ready")
        return GPUColdRuntimeSubject(
            backend_registry_id=self.backend_id,
            gpu_resource_id=self.resource_id,
            membership_epoch=self.membership_epoch,
            budget_mb=self.budget_mb,
            eviction_priority=0,
            max_concurrency=4,
            boot_id=f"boot-{self.backend_id}",
            observed_generation=None,
            generation_high_water=self.generation_high_water,
            control_epoch=self.control_epoch,
            runtime_epoch=self.runtime_epoch,
            db_now=datetime.now(UTC),
        )

    async def prepare_cold(
        self, subject: GPUColdRuntimeSubject, *, token_expires_at: datetime
    ) -> GPUPreparedColdRuntimeSubject:
        async with self.lock:
            if self.residency_state != "unloaded":
                raise GPUColdRuntimeSubjectError("cold_runtime_not_ready")
            if self.generation_high_water != subject.generation_high_water:
                raise GPUColdRuntimeSubjectError("runtime_subject_changed")
            self.generation_high_water += 1
            return GPUPreparedColdRuntimeSubject(
                backend_registry_id=self.backend_id,
                gpu_resource_id=self.resource_id,
                membership_epoch=self.membership_epoch,
                budget_mb=self.budget_mb,
                eviction_priority=0,
                max_concurrency=4,
                boot_id=subject.boot_id,
                observed_generation=subject.observed_generation,
                generation=str(self.generation_high_water),
                control_epoch=subject.control_epoch,
                runtime_epoch=subject.runtime_epoch,
                token_expires_at=token_expires_at,
                db_now=datetime.now(UTC),
            )


class _InMemoryArbiterStore:
    """In-memory GPU arbiter store implementing card FIFO, cold load, and resident leases."""

    def __init__(self, backend_id: uuid.UUID, resource_id: str = _RESOURCE) -> None:
        self.backend_id = str(backend_id)
        self.resource_id = resource_id
        self.card_queue: list[str] = []
        self.cancelled_card_tickets: list[str] = []
        self.cold_owner: tuple[str, str] | None = None
        self.allocation_state = GPUAllocationState.UNLOADED
        self.generation: str | None = None
        self.reservation_lease_id: str | None = None
        self.reservation_owner_id: str | None = None
        self.leases: dict[str, tuple[str, str, GPURequestLeaseState]] = {}

    async def ping(self) -> bool:
        return True

    async def aclose(self) -> None:
        return None

    async def snapshot(self, resource_id: str) -> GPUCardSnapshot:
        now_ms = int(datetime.now(UTC).timestamp() * 1000)
        allocations: tuple[GPUAllocation, ...] = ()
        committed = 0
        if self.allocation_state is not GPUAllocationState.UNLOADED:
            committed = 1024
            allocations = (
                GPUAllocation(
                    backend_id=self.backend_id,
                    state=self.allocation_state,
                    budget_mb=1024,
                    generation=self.generation,
                    eviction_priority=0,
                    evictable=self.allocation_state is GPUAllocationState.RESIDENT,
                    max_concurrency=4,
                    reservation_lease_id=self.reservation_lease_id,
                    reservation_owner_id=self.reservation_owner_id,
                    last_used_at_ms=now_ms,
                    not_evict_before_ms=0,
                ),
            )
        leases = tuple(
            GPURequestLease(
                lease_id=lease_id,
                backend_id=self.backend_id,
                owner_id=owner_id,
                generation=generation,
                operation="predict",
                state=lease_state,
                created_at_ms=now_ms,
                heartbeat_deadline_ms=now_ms + 15_000,
                hard_deadline_ms=now_ms + 45_000,
            )
            for lease_id, (owner_id, generation, lease_state) in self.leases.items()
        )
        return GPUCardSnapshot(
            resource_id=resource_id,
            observed_at_ms=now_ms,
            allocatable_mb=8192,
            ready=True,
            reconcile_deadline_ms=now_ms + 120_000,
            ledger_revision=1,
            ledger_incarnation="inc-1",
            committed_mb=committed,
            backend_ids=(self.backend_id,),
            active_backend_ids=(self.backend_id,),
            backend_memberships=(),
            allocations=allocations,
            leases=leases,
            not_ready_reason=None,
            card_queue_count=len(self.card_queue),
            backend_queue_count=0,
            transition_present=self.cold_owner is not None,
            card_queue=(),
            backend_queues=(),
            transition=None,
        )

    async def enqueue_card(
        self,
        resource_id: str,
        *,
        backend_id: str,
        membership_epoch: int,
        ticket_id: str,
        owner_id: str,
        ttl_ms: int,
    ) -> GPUQueueResult:
        if ticket_id not in self.card_queue:
            self.card_queue.append(ticket_id)
        now_ms = int(datetime.now(UTC).timestamp() * 1000)
        return GPUQueueResult(
            status="queued",
            ticket_id=ticket_id,
            position=self.card_queue.index(ticket_id) + 1,
            expires_at_ms=now_ms + ttl_ms,
        )

    async def queue_position(
        self,
        resource_id: str,
        *,
        backend_id: str,
        ticket_id: str,
        card_queue: bool,
    ) -> GPUQueueResult:
        if ticket_id not in self.card_queue:
            return GPUQueueResult(
                status="missing",
                ticket_id=ticket_id,
                position=None,
                expires_at_ms=None,
            )
        return GPUQueueResult(
            status="queued",
            ticket_id=ticket_id,
            position=self.card_queue.index(ticket_id) + 1,
            expires_at_ms=int(datetime.now(UTC).timestamp() * 1000) + 30_000,
        )

    async def cancel_queue_ticket(
        self,
        resource_id: str,
        *,
        backend_id: str,
        ticket_id: str,
        owner_id: str,
        card_queue: bool,
    ) -> GPUQueueResult:
        if ticket_id in self.card_queue:
            self.card_queue.remove(ticket_id)
            self.cancelled_card_tickets.append(ticket_id)
            return GPUQueueResult(
                status="cancelled",
                ticket_id=ticket_id,
                position=None,
                expires_at_ms=None,
            )
        return GPUQueueResult(
            status="missing",
            ticket_id=ticket_id,
            position=None,
            expires_at_ms=None,
        )

    async def acquire_cold_admission_owner(
        self,
        resource_id: str,
        *,
        backend_id: str,
        membership_epoch: int,
        owner_id: str,
        generation: str,
        ttl_ms: int,
    ) -> GPUTransitionOwnerResult:
        now_ms = int(datetime.now(UTC).timestamp() * 1000)
        if self.cold_owner is not None:
            return GPUTransitionOwnerResult(
                status="busy",
                owner_id=self.cold_owner[0],
                generation=self.cold_owner[1],
                expires_at_ms=now_ms + ttl_ms,
                idempotent=False,
            )
        self.cold_owner = (owner_id, generation)
        return GPUTransitionOwnerResult(
            status="acquired",
            owner_id=owner_id,
            generation=generation,
            expires_at_ms=now_ms + ttl_ms,
            idempotent=False,
        )

    async def revalidate_cold_admission_owner(
        self,
        resource_id: str,
        *,
        backend_id: str,
        membership_epoch: int,
        owner_id: str,
        generation: str,
        ttl_ms: int,
    ) -> GPUTransitionOwnerResult:
        now_ms = int(datetime.now(UTC).timestamp() * 1000)
        if self.cold_owner != (owner_id, generation):
            return GPUTransitionOwnerResult(
                status="owner_mismatch",
                owner_id=None,
                generation=None,
                expires_at_ms=None,
                idempotent=False,
            )
        return GPUTransitionOwnerResult(
            status="renewed",
            owner_id=owner_id,
            generation=generation,
            expires_at_ms=now_ms + ttl_ms,
            idempotent=False,
        )

    async def release_cold_admission_owner(
        self,
        resource_id: str,
        *,
        backend_id: str,
        owner_id: str,
        generation: str,
    ) -> GPUTransitionOwnerResult:
        if self.cold_owner == (owner_id, generation):
            self.cold_owner = None
            return GPUTransitionOwnerResult(
                status="released",
                owner_id=owner_id,
                generation=generation,
                expires_at_ms=None,
                idempotent=False,
            )
        return GPUTransitionOwnerResult(
            status="missing",
            owner_id=None,
            generation=None,
            expires_at_ms=None,
            idempotent=False,
        )

    async def admit(self, resource_id: str, **kwargs) -> GPUAdmissionResult:
        now_ms = int(datetime.now(UTC).timestamp() * 1000)
        lease_id = kwargs["lease_id"]
        owner_id = kwargs["owner_id"]
        generation = kwargs["generation"]
        heartbeat_deadline_ms = now_ms + kwargs["heartbeat_ttl_ms"]
        hard_deadline_ms = now_ms + kwargs["hard_ttl_ms"]
        if kwargs.get("require_resident"):
            if self.allocation_state is not GPUAllocationState.RESIDENT:
                return GPUAdmissionResult(
                    status="not_ready",
                    reason="not_resident",
                    committed_mb=0,
                    lease_count=len(self.leases),
                    allocation_state=self.allocation_state,
                    heartbeat_deadline_ms=None,
                    hard_deadline_ms=None,
                    idempotent=False,
                )
            if self.generation != generation:
                return GPUAdmissionResult(
                    status="stale_generation",
                    reason="stale_generation",
                    committed_mb=1024,
                    lease_count=len(self.leases),
                    allocation_state=self.allocation_state,
                    heartbeat_deadline_ms=None,
                    hard_deadline_ms=None,
                    idempotent=False,
                )
            self.leases[lease_id] = (owner_id, generation, GPURequestLeaseState.ACTIVE)
            return GPUAdmissionResult(
                status="admitted",
                reason=None,
                committed_mb=1024,
                lease_count=len(self.leases),
                allocation_state=GPUAllocationState.RESIDENT,
                heartbeat_deadline_ms=heartbeat_deadline_ms,
                hard_deadline_ms=hard_deadline_ms,
                idempotent=False,
            )
        if kwargs.get("require_cold_owner"):
            card_ticket_id = kwargs.get("card_ticket_id")
            if card_ticket_id in self.card_queue:
                self.card_queue.remove(card_ticket_id)
            self.cold_owner = None
            self.allocation_state = GPUAllocationState.RESERVING
            self.generation = generation
            self.reservation_lease_id = lease_id
            self.reservation_owner_id = owner_id
            self.leases[lease_id] = (owner_id, generation, GPURequestLeaseState.ACTIVE)
            return GPUAdmissionResult(
                status="admitted",
                reason=None,
                committed_mb=1024,
                lease_count=len(self.leases),
                allocation_state=GPUAllocationState.RESERVING,
                heartbeat_deadline_ms=heartbeat_deadline_ms,
                hard_deadline_ms=hard_deadline_ms,
                idempotent=False,
            )
        return GPUAdmissionResult(
            status="not_ready",
            reason="unsupported",
            committed_mb=0,
            lease_count=0,
            allocation_state=self.allocation_state,
            heartbeat_deadline_ms=None,
            hard_deadline_ms=None,
            idempotent=False,
        )

    async def heartbeat_lease(
        self,
        resource_id: str,
        *,
        backend_id: str,
        lease_id: str,
        owner_id: str,
        generation: str,
        heartbeat_ttl_ms: int,
    ) -> GPULeaseMutationResult:
        now_ms = int(datetime.now(UTC).timestamp() * 1000)
        if lease_id not in self.leases:
            return GPULeaseMutationResult(
                status="missing",
                lease_state=None,
                heartbeat_deadline_ms=None,
                hard_deadline_ms=None,
            )
        return GPULeaseMutationResult(
            status="heartbeated",
            lease_state=GPURequestLeaseState.ACTIVE,
            heartbeat_deadline_ms=now_ms + heartbeat_ttl_ms,
            hard_deadline_ms=now_ms + heartbeat_ttl_ms + 30_000,
        )

    async def transition_allocation(
        self,
        resource_id: str,
        *,
        backend_id: str,
        expected_generation: str,
        target_state: GPUAllocationState,
        request_lease_id: str,
        request_owner_id: str,
    ) -> GPUTransitionResult:
        self.allocation_state = target_state
        return GPUTransitionResult(
            status="transitioned",
            state=target_state,
            generation=expected_generation,
            committed_mb=1024,
            idempotent=False,
        )

    async def finalize_cold_allocation(
        self,
        resource_id: str,
        *,
        backend_id: str,
        expected_generation: str,
        request_lease_id: str,
        request_owner_id: str,
        target_state: GPUAllocationState,
        target_evictable: bool,
        resident_cooldown_ms: int,
    ) -> GPUTransitionResult:
        self.allocation_state = target_state
        if target_state is GPUAllocationState.UNLOADED:
            self.generation = None
        self.reservation_lease_id = None
        self.reservation_owner_id = None
        return GPUTransitionResult(
            status="transitioned",
            state=target_state,
            generation=self.generation,
            committed_mb=0 if target_state is GPUAllocationState.UNLOADED else 1024,
            idempotent=False,
        )

    async def release_lease(
        self,
        resource_id: str,
        *,
        backend_id: str,
        lease_id: str,
        owner_id: str,
        generation: str,
    ) -> GPULeaseMutationResult:
        self.leases.pop(lease_id, None)
        return GPULeaseMutationResult(
            status="released",
            lease_state=None,
            heartbeat_deadline_ms=None,
            hard_deadline_ms=None,
        )

    async def mark_lease_uncertain(
        self,
        resource_id: str,
        *,
        backend_id: str,
        lease_id: str,
        owner_id: str,
        generation: str,
    ) -> GPULeaseMutationResult:
        if lease_id in self.leases:
            owner, gen, _ = self.leases[lease_id]
            self.leases[lease_id] = (owner, gen, GPURequestLeaseState.UNCERTAIN)
        return GPULeaseMutationResult(
            status="uncertain",
            lease_state=GPURequestLeaseState.UNCERTAIN,
            heartbeat_deadline_ms=None,
            hard_deadline_ms=None,
        )


def _wire_stub_proofs(
    monkeypatch,
    state: _StubAuthorityState,
    store: _InMemoryArbiterStore,
) -> None:
    async def read_resident(_data, *, backend_id, gpu_resource_id):
        return state.read_resident()

    async def read_cold(_data, *, backend_id, gpu_resource_id, **_kwargs):
        return state.read_cold()

    async def prepare_cold(_provider, subject, *, token_expires_at):
        return await state.prepare_cold(subject, token_expires_at=token_expires_at)

    async def record_expiry(_provider, _subject, *, token_expires_at):
        return token_expires_at

    async def commit_terminal(
        _provider,
        target_store,
        prepared,
        *,
        challenge,
        lease_id,
        owner_id,
        resident_cooldown_ms,
    ):
        target_state = (
            GPUAllocationState.RESIDENT
            if state.residency_state == "resident"
            else GPUAllocationState.UNKNOWN
        )
        await target_store.finalize_cold_allocation(
            prepared.gpu_resource_id,
            backend_id=str(prepared.backend_registry_id),
            expected_generation=prepared.generation,
            request_lease_id=lease_id,
            request_owner_id=owner_id,
            target_state=target_state,
            target_evictable=target_state is GPUAllocationState.RESIDENT,
            resident_cooldown_ms=resident_cooldown_ms,
        )
        return GPUColdTerminalCommitResult(
            status="finalized",
            state=target_state,
            reason=target_state.value,
            idempotent=False,
        )

    monkeypatch.setattr(
        gpu_dispatch, "read_gpu_resident_runtime_subject", read_resident
    )
    monkeypatch.setattr(gpu_dispatch, "read_gpu_cold_runtime_subject", read_cold)
    monkeypatch.setattr(
        gpu_dispatch, "prepare_gpu_cold_runtime_generation", prepare_cold
    )
    monkeypatch.setattr(
        gpu_dispatch, "record_gpu_resident_runtime_token_expiry", record_expiry
    )
    monkeypatch.setattr(
        gpu_dispatch, "commit_gpu_cold_terminal_from_health", commit_terminal
    )


class _DummyProvider:
    @asynccontextmanager
    async def transaction(self):
        yield self


def _settings() -> GPUAuthoritySettings:
    return GPUAuthoritySettings(
        gpu_arbiter_mode=GPUArbiterMode.OFF,
        gpu_arbiter_resources={
            _RESOURCE: GPUResourceSettings(
                resource_id=_RESOURCE,
                node_id="node-unit",
                physical_device_token="GPU-0",
                allocatable_mb=8192,
                mode=GPUArbiterMode.OFF,
            )
        },
    )


def _request(backend_id: uuid.UUID) -> GPUDispatchRequest:
    return GPUDispatchRequest(
        request_id=uuid.uuid4(),
        backend_id=str(backend_id),
        gpu_resource_id=_RESOURCE,
        operation="predict",
        scope=AdmissionScope.PREDICT,
    )


@pytest.mark.asyncio
async def test_concurrent_cold_start_followers_release_card_ticket_and_run_resident(
    monkeypatch,
):
    backend_id = uuid.uuid4()
    state = _StubAuthorityState(backend_id=backend_id)
    store = _InMemoryArbiterStore(backend_id=backend_id)
    _wire_stub_proofs(monkeypatch, state, store)
    signer = GPUAdmissionTokenSigner(
        active_kid="unit", _private_key=Ed25519PrivateKey.generate()
    )

    async def health_refresher(_backend_id: uuid.UUID, _challenge: str) -> bool:
        state.residency_state = "resident"
        state.residency_generation = str(state.generation_high_water)
        return True

    dispatch = build_gpu_dispatch_context_factory(
        _DummyProvider(),
        _UnusedEndpointSource(),
        _UnusedTransport(),
        config=_settings(),
        store_factory=lambda: store,
        signer_factory=lambda: signer,
        health_refresher=health_refresher,
        clock=_Clock(),
        queue_poll_interval_seconds=0.01,
        admission_timeout_seconds=2.0,
    )

    first_loading = asyncio.Event()
    finish_first = asyncio.Event()

    async def leader() -> str:
        async with dispatch(_request(backend_id)) as grant:
            first_loading.set()
            await finish_first.wait()
            grant.report_response(200)
            return grant.generation

    async def follower() -> str:
        await first_loading.wait()
        async with dispatch(_request(backend_id)) as grant:
            grant.report_response(200)
            return grant.generation

    t1 = asyncio.create_task(leader())
    t2 = asyncio.create_task(follower())
    t3 = asyncio.create_task(follower())
    await asyncio.wait_for(first_loading.wait(), timeout=2.0)
    await asyncio.sleep(0.05)

    assert store.card_queue == []
    assert len(store.cancelled_card_tickets) == 2

    finish_first.set()
    gens = await asyncio.gather(t1, t2, t3)
    assert gens == ["1", "1", "1"]
    assert store.allocation_state is GPUAllocationState.RESIDENT
    assert store.leases == {}


@pytest.mark.asyncio
async def test_concurrent_cold_start_follower_takes_over_when_leader_aborts_not_sent(
    monkeypatch,
):
    backend_id = uuid.uuid4()
    state = _StubAuthorityState(backend_id=backend_id)
    store = _InMemoryArbiterStore(backend_id=backend_id)
    _wire_stub_proofs(monkeypatch, state, store)
    signer = GPUAdmissionTokenSigner(
        active_kid="unit", _private_key=Ed25519PrivateKey.generate()
    )

    async def health_refresher(_backend_id: uuid.UUID, _challenge: str) -> bool:
        state.residency_state = "resident"
        state.residency_generation = str(state.generation_high_water)
        return True

    dispatch = build_gpu_dispatch_context_factory(
        _DummyProvider(),
        _UnusedEndpointSource(),
        _UnusedTransport(),
        config=_settings(),
        store_factory=lambda: store,
        signer_factory=lambda: signer,
        health_refresher=health_refresher,
        clock=_Clock(),
        queue_poll_interval_seconds=0.01,
        admission_timeout_seconds=2.0,
    )

    first_loading = asyncio.Event()
    abort_first = asyncio.Event()

    async def leader() -> str:
        async with dispatch(_request(backend_id)) as grant:
            first_loading.set()
            await abort_first.wait()
            grant.report_not_sent()
            return grant.generation

    async def follower() -> str:
        await first_loading.wait()
        async with dispatch(_request(backend_id)) as grant:
            grant.report_response(200)
            return grant.generation

    t1 = asyncio.create_task(leader())
    t2 = asyncio.create_task(follower())
    await asyncio.wait_for(first_loading.wait(), timeout=2.0)
    await asyncio.sleep(0.05)
    abort_first.set()

    g1, g2 = await asyncio.gather(t1, t2)
    assert (g1, g2) == ("1", "2")
    assert store.allocation_state is GPUAllocationState.RESIDENT
    assert store.generation == "2"


@pytest.mark.asyncio
async def test_concurrent_cold_start_fails_closed_on_unknown_and_timeout(monkeypatch):
    backend_id = uuid.uuid4()
    state = _StubAuthorityState(backend_id=backend_id)
    store = _InMemoryArbiterStore(backend_id=backend_id)
    _wire_stub_proofs(monkeypatch, state, store)
    signer = GPUAdmissionTokenSigner(
        active_kid="unit", _private_key=Ed25519PrivateKey.generate()
    )

    async def noop_refresh(_backend_id: uuid.UUID, _challenge: str) -> bool:
        return True

    dispatch_long = build_gpu_dispatch_context_factory(
        _DummyProvider(),
        _UnusedEndpointSource(),
        _UnusedTransport(),
        config=_settings(),
        store_factory=lambda: store,
        signer_factory=lambda: signer,
        health_refresher=noop_refresh,
        clock=_Clock(),
        queue_poll_interval_seconds=0.01,
        admission_timeout_seconds=2.0,
    )
    dispatch_short = build_gpu_dispatch_context_factory(
        _DummyProvider(),
        _UnusedEndpointSource(),
        _UnusedTransport(),
        config=_settings(),
        store_factory=lambda: store,
        signer_factory=lambda: signer,
        health_refresher=noop_refresh,
        clock=_Clock(),
        queue_poll_interval_seconds=0.01,
        admission_timeout_seconds=0.08,
    )

    first_loading = asyncio.Event()
    abort_uncertain = asyncio.Event()

    async def leader() -> None:
        async with dispatch_long(_request(backend_id)) as grant:
            first_loading.set()
            await abort_uncertain.wait()
            grant.report_uncertain_if_missing("request_aborted")

    leader_task = asyncio.create_task(leader())
    await asyncio.wait_for(first_loading.wait(), timeout=2.0)

    with pytest.raises(GPUArbiterDispatchError) as timeout_exc:
        async with dispatch_short(_request(backend_id)):
            pass
    assert (
        timeout_exc.value.error_code == GPUArbiterErrorCode.CAPACITY_UNAVAILABLE.value
    )
    assert timeout_exc.value.status_code == 503
    assert timeout_exc.value.retry_after_s == 1
    assert store.card_queue == []

    async def waiter() -> None:
        async with dispatch_long(_request(backend_id)):
            pass

    waiter_task = asyncio.create_task(waiter())
    await asyncio.sleep(0.04)
    abort_uncertain.set()
    await leader_task

    with pytest.raises(GPUArbiterDispatchError) as unknown_exc:
        await waiter_task
    assert unknown_exc.value.error_code == GPUArbiterErrorCode.NOT_READY.value
    assert unknown_exc.value.status_code == 503


@pytest.mark.asyncio
async def test_follower_arriving_while_db_shows_loading_waits_for_resident(monkeypatch):
    backend_id = uuid.uuid4()
    state = _StubAuthorityState(backend_id=backend_id)
    store = _InMemoryArbiterStore(backend_id=backend_id)
    _wire_stub_proofs(monkeypatch, state, store)
    signer = GPUAdmissionTokenSigner(
        active_kid="unit", _private_key=Ed25519PrivateKey.generate()
    )

    state.generation_high_water = 1
    state.residency_state = "loading"
    state.residency_generation = "1"
    store.allocation_state = GPUAllocationState.LOADING
    store.generation = "1"

    async def health_refresher(_backend_id: uuid.UUID, _challenge: str) -> bool:
        if store.allocation_state is GPUAllocationState.RESIDENT:
            state.residency_state = "resident"
            state.residency_generation = "1"
        return True

    dispatch = build_gpu_dispatch_context_factory(
        _DummyProvider(),
        _UnusedEndpointSource(),
        _UnusedTransport(),
        config=_settings(),
        store_factory=lambda: store,
        signer_factory=lambda: signer,
        health_refresher=health_refresher,
        clock=_Clock(),
        queue_poll_interval_seconds=0.01,
        admission_timeout_seconds=2.0,
    )

    async def complete_leader_soon() -> None:
        await asyncio.sleep(0.05)
        state.residency_state = "resident"
        state.residency_generation = "1"
        store.allocation_state = GPUAllocationState.RESIDENT

    bg = asyncio.create_task(complete_leader_soon())
    async with dispatch(_request(backend_id)) as grant:
        grant.report_response(200)
        assert grant.generation == "1"
    await bg
