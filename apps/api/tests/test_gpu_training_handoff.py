"""API training_runs service integration tests for single-device GPU training handoff."""

from __future__ import annotations

import asyncio
import uuid

from fastapi import HTTPException
import pytest

from app.services import training_runs as service
from yoao_inference.gpu.training_handoff import (
    ExternalDeviceConflict,
    GPUTrainingHandoffCoordinator,
    InstanceRestoreEligibility,
    ManagedInferenceInstance,
    TrainingHandoffPhase,
)

GPU0 = "test/GPU-11111111-2222-3333-4444-555555555555"
GPU1 = "test/GPU-22222222-3333-4444-5555-666666666666"


@pytest.fixture(autouse=True)
def _reset_handoff_coordinator():
    previous = service.get_gpu_training_handoff_coordinator()
    yield
    service.set_gpu_training_handoff_coordinator(previous)


@pytest.mark.asyncio
async def test_api_preempt_blocks_on_external_conflict_and_unload_failure() -> None:
    conflict = ExternalDeviceConflict(
        resource_id=GPU0,
        conflict_kind="direct_endpoint",
        subject="http://127.0.0.1:9001 (direct)",
        message="检测到同卡外部直连推理服务",
    )
    coordinator = GPUTrainingHandoffCoordinator(
        detect_external_conflicts=lambda _rid: asyncio.sleep(0, result=[conflict]),
    )
    service.set_gpu_training_handoff_coordinator(coordinator)

    with pytest.raises(HTTPException) as exc_info:
        await service._preempt_inference_for_training(
            None,
            resource_id=GPU0,
            device_kind="gpu",
            attempt_id=uuid.uuid4(),
            lease_token="tok-1",
        )
    assert exc_info.value.status_code == 409
    assert exc_info.value.detail["code"] == "external_device_conflict"
    assert exc_info.value.detail["operator_action_required"] is True

    inst = ManagedInferenceInstance(
        backend_id="b-1",
        installation_id="i-1",
        resource_id=GPU0,
        revision="rev-1",
        generation="1",
        execution_mode="uv",
    )
    unload_fail_coordinator = GPUTrainingHandoffCoordinator(
        list_managed_instances=lambda _rid: asyncio.sleep(0, result=[inst]),
        unload_instance=lambda _inst: asyncio.sleep(0, result=False),
    )
    service.set_gpu_training_handoff_coordinator(unload_fail_coordinator)

    with pytest.raises(HTTPException) as unload_exc:
        await service._preempt_inference_for_training(
            None,
            resource_id=GPU0,
            device_kind="gpu",
            attempt_id=uuid.uuid4(),
            lease_token="tok-2",
        )
    assert unload_exc.value.status_code == 409
    assert unload_exc.value.detail["code"] == "gpu_handoff_unload_failed"
    assert unload_exc.value.detail["failed_backend_ids"] == ["b-1"]


@pytest.mark.asyncio
async def test_api_release_retains_occupancy_on_unverified_exit_and_skips_upgraded() -> (
    None
):
    instances = [
        ManagedInferenceInstance(
            backend_id="b-keep",
            installation_id="i-keep",
            resource_id=GPU0,
            revision="rev-1",
            generation="1",
            execution_mode="uv",
        ),
        ManagedInferenceInstance(
            backend_id="b-upgraded",
            installation_id="i-upgraded",
            resource_id=GPU0,
            revision="rev-1",
            generation="1",
            execution_mode="container",
        ),
    ]
    restored: list[str] = []

    async def _eligibility(
        inst: ManagedInferenceInstance,
    ) -> InstanceRestoreEligibility:
        if inst.backend_id == "b-upgraded":
            return InstanceRestoreEligibility(
                eligible=True, reason="eligible", current_revision="rev-2"
            )
        return InstanceRestoreEligibility(
            eligible=True, reason="eligible", current_revision="rev-1"
        )

    async def _restore(inst: ManagedInferenceInstance) -> bool:
        restored.append(inst.backend_id)
        return True

    coordinator = GPUTrainingHandoffCoordinator(
        list_managed_instances=lambda _rid: asyncio.sleep(0, result=instances),
        unload_instance=lambda _inst: asyncio.sleep(0, result=True),
        check_restore_eligibility=_eligibility,
        restore_instance=_restore,
    )
    service.set_gpu_training_handoff_coordinator(coordinator)

    attempt_id = uuid.uuid4()
    gen = await service._preempt_inference_for_training(
        None,
        resource_id=GPU0,
        device_kind="gpu",
        attempt_id=attempt_id,
        lease_token="tok-3",
    )
    assert gen == 1

    unverified = await service._release_inference_after_training(
        resource_id=GPU0,
        attempt_id=attempt_id,
        process_exited=False,
        reason="training_failed",
    )
    assert unverified.status == "exit_unverified"
    assert coordinator.get_state(GPU0).phase is TrainingHandoffPhase.EXIT_UNVERIFIED

    with pytest.raises(HTTPException) as blocked_exc:
        await service._preempt_inference_for_training(
            None,
            resource_id=GPU0,
            device_kind="gpu",
            attempt_id=uuid.uuid4(),
            lease_token="tok-4",
        )
    assert blocked_exc.value.status_code == 409
    assert blocked_exc.value.detail["code"] == "training_exit_unverified"

    gen_gpu1 = await service._preempt_inference_for_training(
        None,
        resource_id=GPU1,
        device_kind="gpu",
        attempt_id=uuid.uuid4(),
        lease_token="tok-gpu1",
    )
    assert gen_gpu1 == 1

    verified = await service._release_inference_after_training(
        resource_id=GPU0,
        attempt_id=attempt_id,
        process_exited=True,
        reason="training_succeeded",
    )
    assert verified.status == "restored"
    assert verified.restored_backend_ids == ("b-keep",)
    assert verified.skipped_instances == {"b-upgraded": "upgraded"}
    assert restored == ["b-keep"]

    replay = await service._release_inference_after_training(
        resource_id=GPU0,
        attempt_id=attempt_id,
        process_exited=True,
        reason="training_succeeded",
        handoff_generation=gen,
    )
    assert replay.status == "idempotent"
    assert restored == ["b-keep"]
