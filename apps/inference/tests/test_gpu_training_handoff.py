"""Behavioral tests for single-device GPU training handoff and conditional inference restore."""

from __future__ import annotations

import asyncio
from datetime import UTC, datetime, timedelta
import importlib.util
from pathlib import Path
import sys
import uuid

from cryptography.hazmat.primitives.asymmetric.ed25519 import Ed25519PrivateKey
import pytest
from yoao.contracts.protocol_v2.lifecycle import AdmissionScope

from yoao_inference.gpu.contracts import (
    GPUArbiterDispatchError,
    GPUArbiterErrorCode,
    GPUDispatchRequest,
)
from yoao_inference.gpu.dispatch import build_gpu_dispatch_context_factory
from yoao_inference.gpu.policy import (
    MPSUnifiedMemorySnapshot,
    evaluate_mps_memory_pressure,
)
from yoao_inference.gpu.resource import (
    canonical_physical_device_id,
    physical_device_kind,
    validate_gpu_resource_id,
)
from yoao_inference.gpu.settings import (
    GPUArbiterMode,
    GPUAuthoritySettings,
    GPUResourceSettings,
)
from yoao_inference.gpu.signing import GPUAdmissionTokenSigner
from yoao_inference.gpu.training_handoff import (
    ExternalDeviceConflict,
    GPUTrainingHandoffCoordinator,
    InstanceRestoreEligibility,
    JsonFileHandoffStateStore,
    ManagedInferenceInstance,
    ResourceReclaimProof,
    TrainingExitProof,
    TrainingHandoffPhase,
)

GPU0 = "node-a/GPU-00000000-0000-0000-0000-000000000000"
GPU1 = "node-a/GPU-11111111-1111-1111-1111-111111111111"
MPS0_COLON = "mac-a/mps:0"
MPS0_DASH = "mac-a/mps-0"


def _managed_instance(
    backend_id: str,
    *,
    resource_id: str = GPU0,
    revision: str = "rev-1",
    generation: str = "1",
    execution_mode: str = "uv",
    active: bool = True,
    enabled: bool = True,
) -> ManagedInferenceInstance:
    return ManagedInferenceInstance(
        backend_id=backend_id,
        installation_id=f"inst-{backend_id}",
        resource_id=resource_id,
        revision=revision,
        generation=generation,
        execution_mode=execution_mode,  # type: ignore[arg-type]
        active=active,
        enabled=enabled,
    )


def test_physical_device_identity_supports_cuda_and_canonical_mps() -> None:
    assert validate_gpu_resource_id(GPU0) == GPU0
    assert validate_gpu_resource_id(MPS0_COLON) == MPS0_COLON
    assert validate_gpu_resource_id(MPS0_DASH) == MPS0_DASH
    assert physical_device_kind(GPU0) == "cuda"
    assert physical_device_kind(MPS0_COLON) == "mps"
    assert physical_device_kind(MPS0_DASH) == "mps"
    assert canonical_physical_device_id(MPS0_DASH) == MPS0_COLON
    assert canonical_physical_device_id(MPS0_COLON) == MPS0_COLON


@pytest.mark.asyncio
async def test_training_vs_cold_load_race_has_zero_physical_overlap(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """Concurrent cold-load inference and training preemption on GPU0 never overlap physically."""

    spec = importlib.util.spec_from_file_location(
        "_cold_start_helpers",
        Path(__file__).with_name("test_gpu_cold_start_contention.py"),
    )
    assert spec is not None and spec.loader is not None
    helpers = importlib.util.module_from_spec(spec)
    sys.modules[spec.name] = helpers
    spec.loader.exec_module(helpers)

    backend_id = uuid.uuid4()
    authority = helpers._StubAuthorityState(backend_id=backend_id, resource_id=GPU0)
    store = helpers._InMemoryArbiterStore(backend_id=backend_id, resource_id=GPU0)
    helpers._wire_stub_proofs(monkeypatch, authority, store)

    handoff = GPUTrainingHandoffCoordinator(
        list_managed_instances=lambda _rid: asyncio.sleep(
            0, result=[_managed_instance(str(backend_id), resource_id=GPU0)]
        ),
        unload_instance=lambda _inst: asyncio.sleep(0, result=True),
        verify_reclaim=lambda _rid, _insts: asyncio.sleep(
            0,
            result=ResourceReclaimProof(
                reclaimed=True,
                reason="vram_reclaimed",
                device_kind="cuda",
                free_vram_mb=7800,
            ),
        ),
        drain_poll_interval_seconds=0.002,
    )

    signer = GPUAdmissionTokenSigner(
        active_kid="kid-test",
        _private_key=Ed25519PrivateKey.generate(),
    )

    async def _health_refresher(_bid: uuid.UUID, _ch: str) -> bool:
        authority.residency_state = "resident"
        authority.residency_generation = str(authority.generation_high_water)
        return True

    config = GPUAuthoritySettings(
        gpu_arbiter_mode=GPUArbiterMode.ENFORCE,
        gpu_arbiter_resources={
            GPU0: GPUResourceSettings(
                resource_id=GPU0,
                node_id="node-a",
                physical_device_token="GPU-00000000-0000-0000-0000-000000000000",
                allocatable_mb=8192,
                mode=GPUArbiterMode.ENFORCE,
            )
        },
        gpu_arbiter_admission_timeout_seconds=5,
        gpu_arbiter_residency_cooldown_seconds=1,
    )
    dispatch_factory = build_gpu_dispatch_context_factory(
        data_provider=helpers._DummyProvider(),
        endpoint_source=helpers._UnusedEndpointSource(),
        backend_transport=helpers._UnusedTransport(),
        config=config,
        store_factory=lambda: store,
        signer_factory=lambda: signer,
        health_refresher=_health_refresher,
        clock=helpers._Clock(),
        heartbeat_ttl_ms=5000,
        heartbeat_interval_seconds=1.0,
        admission_timeout_seconds=5.0,
        residency_cooldown_seconds=1.0,
        queue_poll_interval_seconds=0.005,
        training_handoff=handoff,
    )

    inference_active = False
    training_active = False
    overlap_detected = False
    cold_entered = asyncio.Event()

    async def run_cold_inference(req_num: int) -> str:
        nonlocal inference_active, overlap_detected
        req = GPUDispatchRequest(
            request_id=uuid.uuid4(),
            backend_id=str(backend_id),
            gpu_resource_id=GPU0,
            operation="predict",
            scope=AdmissionScope.PREDICT,
        )
        try:
            async with dispatch_factory(req) as grant:
                if training_active:
                    overlap_detected = True
                inference_active = True
                cold_entered.set()
                await asyncio.sleep(0.03)
                grant.report_response(200)
                inference_active = False
                return f"admitted-{req_num}"
        except GPUArbiterDispatchError as exc:
            assert exc.error_code == GPUArbiterErrorCode.TRAINING_PREEMPTED.value
            assert exc.retry_after_s is not None and exc.retry_after_s >= 1
            return f"blocked-{req_num}"

    async def run_training() -> str:
        nonlocal training_active, overlap_detected
        await cold_entered.wait()
        preempt = await handoff.preempt_for_training(
            GPU0,
            training_attempt_id="attempt-race-1",
            drain_timeout_seconds=2.0,
        )
        assert preempt.status == "granted"
        if inference_active:
            overlap_detected = True
        training_active = True
        late_status = await run_cold_inference(2)
        assert late_status == "blocked-2"
        await asyncio.sleep(0.02)
        training_active = False
        release = await handoff.release_training_handoff(
            GPU0,
            training_attempt_id="attempt-race-1",
            handoff_generation=preempt.handoff_generation or 0,
            exit_proof=TrainingExitProof(
                proven=True,
                reason="exited",
                attempt_id="attempt-race-1",
                handoff_generation=preempt.handoff_generation or 0,
            ),
        )
        assert release.status == "restored"
        return "trained"

    first_result, train_result = await asyncio.gather(
        run_cold_inference(1),
        run_training(),
    )
    assert first_result == "admitted-1"
    assert train_result == "trained"
    assert overlap_detected is False
    assert handoff.get_state(GPU0).phase is TrainingHandoffPhase.IDLE


@pytest.mark.asyncio
async def test_lease_expiry_stale_generation_and_idempotent_duplicate_restore() -> None:
    current_time = datetime(2026, 12, 25, 12, 0, 0, tzinfo=UTC)
    restored_calls: list[str] = []
    exit_proven = False

    async def _list(_rid: str):
        return [_managed_instance("b-1", resource_id=GPU0, revision="rev-1")]

    async def _unload(_inst: ManagedInferenceInstance) -> bool:
        return True

    async def _restore(inst: ManagedInferenceInstance) -> bool:
        restored_calls.append(inst.backend_id)
        return True

    async def _verify_exit(rid: str, attempt_id: str, gen: int) -> TrainingExitProof:
        return TrainingExitProof(
            proven=exit_proven,
            reason="verified" if exit_proven else "pid_alive",
            attempt_id=attempt_id,
            handoff_generation=gen,
        )

    handoff = GPUTrainingHandoffCoordinator(
        list_managed_instances=_list,
        unload_instance=_unload,
        restore_instance=_restore,
        verify_training_exit=_verify_exit,
        now_fn=lambda: current_time,
    )

    preempt = await handoff.preempt_for_training(
        GPU0, training_attempt_id="att-1", lease_ttl_seconds=30
    )
    assert preempt.status == "granted"
    gen1 = preempt.handoff_generation
    assert gen1 == 1

    current_time += timedelta(seconds=60)
    expired_unverified = await handoff.recover_training_handoff(GPU0)
    assert expired_unverified.status == "exit_unverified"
    assert expired_unverified.operator_action_required is True
    assert handoff.get_state(GPU0).phase is TrainingHandoffPhase.EXIT_UNVERIFIED

    exit_proven = True
    recovered = await handoff.recover_training_handoff(GPU0)
    assert recovered.status == "restored"
    assert recovered.restored_backend_ids == ("b-1",)
    assert restored_calls == ["b-1"]

    duplicate = await handoff.release_training_handoff(
        GPU0,
        training_attempt_id="att-1",
        handoff_generation=gen1,
        exit_proof=TrainingExitProof(
            proven=True, reason="dup", attempt_id="att-1", handoff_generation=gen1
        ),
    )
    assert duplicate.status == "idempotent"
    assert restored_calls == ["b-1"]

    preempt2 = await handoff.preempt_for_training(
        GPU0, training_attempt_id="att-2", lease_ttl_seconds=30
    )
    assert preempt2.status == "granted"
    assert preempt2.handoff_generation == 2

    stale = await handoff.release_training_handoff(
        GPU0,
        training_attempt_id="att-1",
        handoff_generation=gen1,
        exit_proof=TrainingExitProof(
            proven=True, reason="stale", attempt_id="att-1", handoff_generation=gen1
        ),
    )
    assert stale.status == "stale_generation"
    assert handoff.get_state(GPU0).phase is TrainingHandoffPhase.TRAINING_EXCLUSIVE


@pytest.mark.asyncio
async def test_unload_failure_blocks_training_and_mid_restore_crash_recovers_idempotently(
    tmp_path: Path,
) -> None:
    store = JsonFileHandoffStateStore(tmp_path)
    instances = [
        _managed_instance("b-1", resource_id=GPU0, revision="r1"),
        _managed_instance("b-2", resource_id=GPU0, revision="r1"),
    ]
    unload_should_fail = True

    async def _unload(inst: ManagedInferenceInstance) -> bool:
        if unload_should_fail and inst.backend_id == "b-2":
            return False
        return True

    restored_log: list[str] = []
    fail_second_restore = True

    async def _restore(inst: ManagedInferenceInstance) -> bool:
        if fail_second_restore and inst.backend_id == "b-2":
            raise RuntimeError("simulated power loss mid-restore")
        restored_log.append(inst.backend_id)
        return True

    handoff1 = GPUTrainingHandoffCoordinator(
        state_store=store,
        list_managed_instances=lambda _rid: asyncio.sleep(0, result=instances),
        unload_instance=_unload,
        restore_instance=_restore,
    )

    blocked = await handoff1.preempt_for_training(GPU0, training_attempt_id="att-fail")
    assert blocked.status == "unload_failed"
    assert blocked.failed_backend_ids == ("b-2",)
    assert handoff1.get_state(GPU0).phase is TrainingHandoffPhase.IDLE

    unload_should_fail = False
    granted = await handoff1.preempt_for_training(GPU0, training_attempt_id="att-ok")
    assert granted.status == "granted"
    gen = granted.handoff_generation or 0

    interrupted = await handoff1.release_training_handoff(
        GPU0,
        training_attempt_id="att-ok",
        handoff_generation=gen,
        exit_proof=TrainingExitProof(
            proven=True, reason="exited", attempt_id="att-ok", handoff_generation=gen
        ),
    )
    assert interrupted.status == "restore_incomplete"
    assert interrupted.restored_backend_ids == ("b-1",)
    assert interrupted.failed_restore_backend_ids == ("b-2",)
    assert restored_log == ["b-1"]

    fail_second_restore = False
    handoff2 = GPUTrainingHandoffCoordinator(
        state_store=store,
        list_managed_instances=lambda _rid: asyncio.sleep(0, result=instances),
        unload_instance=_unload,
        restore_instance=_restore,
    )
    assert handoff2.get_state(GPU0).phase is TrainingHandoffPhase.RESTORING

    resumed = await handoff2.recover_training_handoff(GPU0)
    assert resumed.status == "restored"
    assert resumed.restored_backend_ids == ("b-1", "b-2")
    assert restored_log == ["b-1", "b-2"]
    assert handoff2.get_state(GPU0).phase is TrainingHandoffPhase.IDLE


@pytest.mark.asyncio
async def test_unverifiable_exit_retains_occupancy_on_gpu0_without_blocking_gpu1() -> (
    None
):
    handoff = GPUTrainingHandoffCoordinator()
    preempt0 = await handoff.preempt_for_training(GPU0, training_attempt_id="att-gpu0")
    assert preempt0.status == "granted"
    gen0 = preempt0.handoff_generation or 0

    unverified = await handoff.release_training_handoff(
        GPU0,
        training_attempt_id="att-gpu0",
        handoff_generation=gen0,
        exit_proof=TrainingExitProof(
            proven=False,
            reason="pid_unverifiable",
            attempt_id="att-gpu0",
            handoff_generation=gen0,
            operator_prompt="请核实 PID 9999 已退出",
        ),
    )
    assert unverified.status == "exit_unverified"
    assert unverified.operator_action_required is True
    assert "9999" in unverified.message

    with pytest.raises(GPUArbiterDispatchError) as exc_info:
        handoff.assert_inference_admissible(GPU0)
    assert (
        exc_info.value.error_code == GPUArbiterErrorCode.TRAINING_EXIT_UNVERIFIED.value
    )

    blocked_next_train = await handoff.preempt_for_training(
        GPU0, training_attempt_id="att-gpu0-next"
    )
    assert blocked_next_train.status == "exit_unverified"

    handoff.assert_inference_admissible(GPU1)
    async with handoff.track_inference_execution(GPU1, "exec-gpu1"):
        assert handoff.inflight_inference_count(GPU1) == 1
    preempt1 = await handoff.preempt_for_training(GPU1, training_attempt_id="att-gpu1")
    assert preempt1.status == "granted"


@pytest.mark.asyncio
async def test_disabled_or_upgraded_instance_during_training_is_not_resurrected() -> (
    None
):
    instances = [
        _managed_instance("b-keep", resource_id=GPU0, revision="rev-1"),
        _managed_instance("b-disabled", resource_id=GPU0, revision="rev-1"),
        _managed_instance("b-upgraded", resource_id=GPU0, revision="rev-1"),
        _managed_instance("b-retired", resource_id=GPU0, revision="rev-1"),
    ]
    restored: list[str] = []

    async def _check(inst: ManagedInferenceInstance) -> InstanceRestoreEligibility:
        if inst.backend_id == "b-disabled":
            return InstanceRestoreEligibility(eligible=False, reason="disabled")
        if inst.backend_id == "b-upgraded":
            return InstanceRestoreEligibility(
                eligible=True, reason="eligible", current_revision="rev-2"
            )
        if inst.backend_id == "b-retired":
            return InstanceRestoreEligibility(eligible=False, reason="retired")
        return InstanceRestoreEligibility(
            eligible=True, reason="eligible", current_revision="rev-1"
        )

    async def _restore(inst: ManagedInferenceInstance) -> bool:
        restored.append(inst.backend_id)
        return True

    handoff = GPUTrainingHandoffCoordinator(
        list_managed_instances=lambda _rid: asyncio.sleep(0, result=instances),
        unload_instance=lambda _inst: asyncio.sleep(0, result=True),
        check_restore_eligibility=_check,
        restore_instance=_restore,
    )

    preempt = await handoff.preempt_for_training(GPU0, training_attempt_id="att-elig")
    assert preempt.status == "granted"
    gen = preempt.handoff_generation or 0

    release = await handoff.release_training_handoff(
        GPU0,
        training_attempt_id="att-elig",
        handoff_generation=gen,
        exit_proof=TrainingExitProof(
            proven=True, reason="exited", attempt_id="att-elig", handoff_generation=gen
        ),
    )
    assert release.status == "restored"
    assert release.restored_backend_ids == ("b-keep",)
    assert restored == ["b-keep"]
    assert release.skipped_instances == {
        "b-disabled": "disabled",
        "b-upgraded": "upgraded",
        "b-retired": "retired",
    }


@pytest.mark.asyncio
async def test_external_unmanaged_conflict_returns_actionable_conflict_without_killing() -> (
    None
):
    unload_called = False

    async def _unload(_inst: ManagedInferenceInstance) -> bool:
        nonlocal unload_called
        unload_called = True
        return True

    conflict = ExternalDeviceConflict(
        resource_id=GPU0,
        conflict_kind="user_process",
        subject="python train_manual.py (pid=4242)",
        message="检测到用户自行启动的 GPU 进程",
        pid=4242,
    )
    handoff = GPUTrainingHandoffCoordinator(
        list_managed_instances=lambda _rid: asyncio.sleep(
            0, result=[_managed_instance("b-1", resource_id=GPU0)]
        ),
        detect_external_conflicts=lambda _rid: asyncio.sleep(0, result=[conflict]),
        unload_instance=_unload,
    )

    result = await handoff.preempt_for_training(GPU0, training_attempt_id="att-ext")
    assert result.status == "external_conflict"
    assert result.operator_action_required is True
    assert result.external_conflicts == (conflict,)
    assert "4242" in result.message
    assert unload_called is False
    assert handoff.get_state(GPU0).phase is TrainingHandoffPhase.IDLE


@pytest.mark.asyncio
async def test_mps_unified_memory_pressure_guard_is_separate_from_cuda_vram() -> None:
    critical = evaluate_mps_memory_pressure(
        MPSUnifiedMemorySnapshot(
            total_mb=24576,
            available_mb=8192,
            pressure_level="critical",
        ),
        required_headroom_mb=2048,
    )
    assert critical.admitted is False
    assert critical.reason == "mps_unified_memory_pressure_critical"

    low_headroom = evaluate_mps_memory_pressure(
        MPSUnifiedMemorySnapshot(
            total_mb=24576,
            available_mb=1024,
            pressure_level="normal",
        ),
        required_headroom_mb=2048,
    )
    assert low_headroom.admitted is False
    assert low_headroom.reason == "mps_unified_memory_headroom_insufficient"

    pressure_state = MPSUnifiedMemorySnapshot(
        total_mb=24576,
        available_mb=1536,
        pressure_level="critical",
    )
    handoff = GPUTrainingHandoffCoordinator(
        read_mps_memory=lambda _rid: asyncio.sleep(0, result=pressure_state),
    )

    blocked = await handoff.preempt_for_training(
        MPS0_DASH,
        training_attempt_id="att-mps-1",
        mps_required_headroom_mb=2048,
    )
    assert blocked.status == "mps_pressure_blocked"
    assert blocked.resource_id == MPS0_COLON
    assert blocked.mps_decision is not None
    assert blocked.mps_decision.pressure_level == "critical"
    assert handoff.get_state(MPS0_COLON).phase is TrainingHandoffPhase.IDLE

    pressure_state = MPSUnifiedMemorySnapshot(
        total_mb=24576,
        available_mb=10240,
        pressure_level="normal",
    )
    granted = await handoff.preempt_for_training(
        MPS0_COLON,
        training_attempt_id="att-mps-2",
        mps_required_headroom_mb=2048,
    )
    assert granted.status == "granted"
    assert handoff.is_inference_blocked(MPS0_DASH) is True
