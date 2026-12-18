from __future__ import annotations

from pathlib import Path

import pytest

from yoao_inference.gpu.non_container_qualification import VerifyKeyringRotationManager
from yoao_inference.gpu.training_handoff import (
    DrainUnloadReceipt,
    ManagedInferenceOccupant,
    NodeTrainingSlotGuard,
    SharedGPUResourceDescriptor,
    TrainingExitProof,
    TrainingGPUHandoffArbiter,
    TrainingHandoffError,
    TrainingSlotLeaseRef,
)


class _DrainController:
    def __init__(
        self,
        *,
        boot_ids: dict[str, str],
        free_vram_mb: int = 24400,
        fail_backends: set[str] | None = None,
        stale_backends: set[str] | None = None,
    ) -> None:
        self._boot_ids = boot_ids
        self._free_vram_mb = free_vram_mb
        self._fail_backends = fail_backends or set()
        self._stale_backends = stale_backends or set()
        self.unloaded: list[tuple[str, str]] = []

    def drain_and_unload_for_training(
        self,
        *,
        backend_id: str,
        generation: str,
        drain_token: str,
        unload_token: str,
    ) -> DrainUnloadReceipt:
        if backend_id in self._fail_backends:
            raise TimeoutError(f"unload timeout on {backend_id}")
        self.unloaded.append((backend_id, generation))
        return DrainUnloadReceipt(
            backend_id=backend_id,
            generation="999" if backend_id in self._stale_backends else generation,
            boot_id=self._boot_ids[backend_id],
            unloaded=True,
            gpu_loaded=False,
            cuda_synchronized=True,
            free_vram_mb=self._free_vram_mb,
        )


def _setup_arbiter(tmp_path: Path) -> TrainingGPUHandoffArbiter:
    mgr = VerifyKeyringRotationManager(str(tmp_path / "keys.json"))
    mgr.initialize("k1")
    signer = mgr.signer("k1")
    arbiter = TrainingGPUHandoffArbiter(control_plane_id="cp-1", signer=signer)
    arbiter.register_resource(
        SharedGPUResourceDescriptor(
            resource_id="node-1/GPU-0",
            node_id="node-1",
            verified_host="gpu-host-1.internal",
            physical_uuid="GPU-0d0ff398-3fa6-778c-8611-a45fbadecabb",
            partition_id=None,
            allocatable_mb=24576,
            control_plane_id="cp-1",
        )
    )
    arbiter.register_resource(
        SharedGPUResourceDescriptor(
            resource_id="node-1/GPU-1",
            node_id="node-1",
            verified_host="gpu-host-1.internal",
            physical_uuid="GPU-ac5e7f45-7a36-c3f8-1f65-a54f28bfcd31",
            partition_id=None,
            allocatable_mb=24576,
            control_plane_id="cp-1",
        )
    )
    return arbiter


def test_full_handoff_train_cancel_resume_trial_restore_and_cross_card_isolation(
    tmp_path: Path,
) -> None:
    arbiter = _setup_arbiter(tmp_path)
    orig_det_sha = "a" * 64
    orig_seg_sha = "b" * 64

    det = ManagedInferenceOccupant(
        backend_id="det-ctr",
        carrier="container",
        boot_id="boot-det",
        control_epoch="1",
        original_weight_sha256=orig_det_sha,
    )
    seg = ManagedInferenceOccupant(
        backend_id="seg-d2",
        carrier="direct_d2",
        boot_id="boot-seg",
        control_epoch="1",
        original_weight_sha256=orig_seg_sha,
        g12_qualified=True,
    )
    card1_det = ManagedInferenceOccupant(
        backend_id="card1-det",
        carrier="container",
        boot_id="boot-c1",
        control_epoch="1",
        original_weight_sha256="c" * 64,
    )
    arbiter.register_inference_occupant("node-1/GPU-0", det)
    arbiter.register_inference_occupant("node-1/GPU-0", seg)
    arbiter.register_inference_occupant("node-1/GPU-1", card1_det)

    ctrl = _DrainController(
        boot_ids={"det-ctr": "boot-det", "seg-d2": "boot-seg", "card1-det": "boot-c1"}
    )
    slot_guard = NodeTrainingSlotGuard()

    lease_train = TrainingSlotLeaseRef(
        resource_id="node-1/GPU-0",
        attempt_id="att-1",
        slot_fence="fence-1",
        executor_boot_gen=1,
        operation_id="op-train-1",
        purpose="train",
    )
    permit = arbiter.request_exclusive_handoff(
        lease=lease_train, drain_controller=ctrl, slot_guard=slot_guard
    )
    assert arbiter.resource_phase("node-1/GPU-0") == "exclusive_granted"
    assert ("det-ctr", "1") in ctrl.unloaded
    assert ("seg-d2", "1") in ctrl.unloaded
    assert ("card1-det", "1") not in ctrl.unloaded

    with pytest.raises(TrainingHandoffError, match="wait or route"):
        arbiter.admit_inference_request("node-1/GPU-0", "det-ctr")

    c1_out = arbiter.admit_inference_request("node-1/GPU-1", "card1-det")
    assert c1_out["weight_sha256"] == "c" * 64

    intent = slot_guard.authorize_and_persist_spawn_intent(
        lease=lease_train, permit=permit
    )
    assert intent["handoff_generation"] == permit.handoff_generation

    with pytest.raises(TrainingHandoffError, match="stale generation"):
        arbiter.return_exclusive_permit(
            resource_id="node-1/GPU-0",
            proof=TrainingExitProof(
                attempt_id="att-1",
                slot_fence="fence-1",
                executor_boot_gen=1,
                handoff_generation=999,
                exit_status="succeeded",
                process_exited=True,
                descendants_exited=True,
                vram_reclaimed=True,
                live_used_vram_mb=120,
            ),
        )

    returned = arbiter.return_exclusive_permit(
        resource_id="node-1/GPU-0",
        proof=TrainingExitProof(
            attempt_id="att-1",
            slot_fence="fence-1",
            executor_boot_gen=1,
            handoff_generation=permit.handoff_generation,
            exit_status="succeeded",
            process_exited=True,
            descendants_exited=True,
            vram_reclaimed=True,
            live_used_vram_mb=120,
        ),
    )
    assert returned["phase"] == "idle"

    restored_det = arbiter.admit_inference_request("node-1/GPU-0", "det-ctr")
    assert restored_det["reloaded_on_demand"] is True
    assert restored_det["weight_sha256"] == orig_det_sha

    with pytest.raises(TrainingHandoffError, match="fresh handoff permit"):
        arbiter.request_exclusive_handoff(
            lease=lease_train, drain_controller=ctrl, slot_guard=slot_guard
        )

    for purpose, op_id in (("resume", "op-resume-2"), ("trial_train", "op-trial-3")):
        lease_next = TrainingSlotLeaseRef(
            resource_id="node-1/GPU-0",
            attempt_id=f"att-{purpose}",
            slot_fence=f"fence-{purpose}",
            executor_boot_gen=2,
            operation_id=op_id,
            purpose=purpose,
        )
        p_next = arbiter.request_exclusive_handoff(
            lease=lease_next, drain_controller=ctrl, slot_guard=slot_guard
        )
        if purpose == "resume":
            assert (
                arbiter.cancel_handoff_before_launch(
                    resource_id="node-1/GPU-0", permit=p_next, slot_guard=slot_guard
                )
                is True
            )
            with pytest.raises(TrainingHandoffError, match="revoked"):
                slot_guard.authorize_and_persist_spawn_intent(
                    lease=lease_next, permit=p_next
                )
        else:
            slot_guard.authorize_and_persist_spawn_intent(
                lease=lease_next, permit=p_next
            )
            arbiter.return_exclusive_permit(
                resource_id="node-1/GPU-0",
                proof=TrainingExitProof(
                    attempt_id=lease_next.attempt_id,
                    slot_fence=lease_next.slot_fence,
                    executor_boot_gen=2,
                    handoff_generation=p_next.handoff_generation,
                    exit_status="oom",
                    process_exited=True,
                    descendants_exited=True,
                    vram_reclaimed=True,
                    live_used_vram_mb=100,
                ),
            )
    assert arbiter.resource_phase("node-1/GPU-0") == "idle"


def test_busy_tracker_unload_timeout_disconnect_force_release_and_restart_isolation(
    tmp_path: Path,
) -> None:
    arbiter = _setup_arbiter(tmp_path)
    occ = ManagedInferenceOccupant(
        backend_id="seg-busy",
        carrier="container",
        boot_id="boot-1",
        control_epoch="1",
        original_weight_sha256="a" * 64,
        active_trackers=1,
    )
    arbiter.register_inference_occupant("node-1/GPU-0", occ)
    slot_guard = NodeTrainingSlotGuard()
    ctrl_ok = _DrainController(boot_ids={"seg-busy": "boot-1"})

    lease1 = TrainingSlotLeaseRef(
        resource_id="node-1/GPU-0",
        attempt_id="att-busy",
        slot_fence="f-1",
        executor_boot_gen=1,
        operation_id="op-busy",
        purpose="train",
    )
    with pytest.raises(TrainingHandoffError) as exc:
        arbiter.request_exclusive_handoff(
            lease=lease1, drain_controller=ctrl_ok, slot_guard=slot_guard
        )
    assert "active_trackers:seg-busy" in exc.value.blockers

    occ.active_trackers = 0
    ctrl_timeout = _DrainController(
        boot_ids={"seg-busy": "boot-1"}, fail_backends={"seg-busy"}
    )
    with pytest.raises(TrainingHandoffError, match="isolated"):
        arbiter.request_exclusive_handoff(
            lease=lease1, drain_controller=ctrl_timeout, slot_guard=slot_guard
        )
    assert arbiter.resource_phase("node-1/GPU-0") == "isolated"
    assert (
        arbiter.reconcile_isolated_resource(
            resource_id="node-1/GPU-0",
            local_log_verified=True,
            runtime_processes_alive=0,
            device_used_vram_mb=80,
        )
        is True
    )

    lease2 = TrainingSlotLeaseRef(
        resource_id="node-1/GPU-0",
        attempt_id="att-disc",
        slot_fence="f-2",
        executor_boot_gen=1,
        operation_id="op-disc",
        purpose="train",
    )
    permit2 = arbiter.request_exclusive_handoff(
        lease=lease2, drain_controller=ctrl_ok, slot_guard=slot_guard
    )
    slot_guard.authorize_and_persist_spawn_intent(lease=lease2, permit=permit2)

    arbiter.force_release_training_lease_without_physical_proof("node-1/GPU-0")
    assert arbiter.resource_phase("node-1/GPU-0") == "isolated"
    with pytest.raises(TrainingHandoffError):
        arbiter.admit_inference_request("node-1/GPU-0", "seg-busy")

    assert (
        arbiter.reconcile_isolated_resource(
            resource_id="node-1/GPU-0",
            local_log_verified=True,
            runtime_processes_alive=1,
            device_used_vram_mb=6000,
        )
        is False
    )
    assert arbiter.resource_phase("node-1/GPU-0") == "isolated"

    assert (
        arbiter.reconcile_isolated_resource(
            resource_id="node-1/GPU-0",
            local_log_verified=True,
            runtime_processes_alive=0,
            device_used_vram_mb=100,
        )
        is True
    )

    lease3 = TrainingSlotLeaseRef(
        resource_id="node-1/GPU-0",
        attempt_id="att-restart",
        slot_fence="f-3",
        executor_boot_gen=1,
        operation_id="op-restart",
        purpose="train",
    )
    arbiter.request_exclusive_handoff(
        lease=lease3, drain_controller=ctrl_ok, slot_guard=slot_guard
    )
    arbiter.simulate_arbiter_restart("node-1/GPU-0")
    assert arbiter.resource_phase("node-1/GPU-0") == "isolated"


def test_refuses_sharing_on_observe_d1_unknown_occupancy_and_ambiguous_partition(
    tmp_path: Path,
) -> None:
    mgr = VerifyKeyringRotationManager(str(tmp_path / "keys.json"))
    mgr.initialize("k1")
    signer = mgr.signer("k1")
    arbiter = TrainingGPUHandoffArbiter(control_plane_id="cp-1", signer=signer)
    arbiter.register_resource(
        SharedGPUResourceDescriptor(
            resource_id="node-1/GPU-obs",
            node_id="node-1",
            verified_host="h1",
            physical_uuid="GPU-obs",
            partition_id=None,
            allocatable_mb=16384,
            control_plane_id="cp-1",
            arbiter_mode="observe",
        )
    )
    arbiter.register_resource(
        SharedGPUResourceDescriptor(
            resource_id="node-1/GPU-enf",
            node_id="node-1",
            verified_host="h1",
            physical_uuid="GPU-enf",
            partition_id=None,
            allocatable_mb=16384,
            control_plane_id="cp-1",
            arbiter_mode="enforce",
        )
    )
    ctrl = _DrainController(boot_ids={})
    guard = NodeTrainingSlotGuard()

    with pytest.raises(TrainingHandoffError, match="enforce mode"):
        arbiter.request_exclusive_handoff(
            lease=TrainingSlotLeaseRef(
                resource_id="node-1/GPU-obs",
                attempt_id="a1",
                slot_fence="s1",
                executor_boot_gen=1,
                operation_id="o1",
                purpose="train",
            ),
            drain_controller=ctrl,
            slot_guard=guard,
        )

    arbiter.set_unknown_external_vram("node-1/GPU-enf", 2048)
    with pytest.raises(TrainingHandoffError, match="unknown external"):
        arbiter.request_exclusive_handoff(
            lease=TrainingSlotLeaseRef(
                resource_id="node-1/GPU-enf",
                attempt_id="a2",
                slot_fence="s2",
                executor_boot_gen=1,
                operation_id="o2",
                purpose="train",
            ),
            drain_controller=ctrl,
            slot_guard=guard,
        )

    arbiter.set_unknown_external_vram("node-1/GPU-enf", 0)
    arbiter.register_inference_occupant(
        "node-1/GPU-enf",
        ManagedInferenceOccupant(
            backend_id="d1",
            carrier="direct_d1",
            boot_id="b1",
            control_epoch="1",
            original_weight_sha256="a" * 64,
        ),
    )
    with pytest.raises(TrainingHandoffError, match="D1"):
        arbiter.request_exclusive_handoff(
            lease=TrainingSlotLeaseRef(
                resource_id="node-1/GPU-enf",
                attempt_id="a3",
                slot_fence="s3",
                executor_boot_gen=1,
                operation_id="o3",
                purpose="train",
            ),
            drain_controller=ctrl,
            slot_guard=guard,
        )
