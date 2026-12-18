from __future__ import annotations

from concurrent.futures import ThreadPoolExecutor
from pathlib import Path
import sys
import threading
import time
from typing import Any, Mapping
from uuid import uuid4

import pytest
from yoao.local_process_inference import (
    LocalProcessInferenceError,
    LocalProcessInferenceRunner,
    LocalProcessNodeCapabilities,
)
from yoao_inference_contract.plugin import (
    LocalProcessPackageSpec,
    PluginResourceBinding,
)
from yoao_protocol_v2.lifecycle import ManagedLifecycleCapabilities

from yoao_inference.gpu.cross_carrier_arbiter import (
    CarrierBackendBinding,
    CrossCarrierGPUArbiter,
    CrossCarrierGPUError,
    GPUCapacityRetryableError,
    GPUResourceIsolatedError,
    ManagedGPUResourceSpec,
    NonContainerQualificationAttachment,
    UnloadProof,
)
from yoao_inference.gpu.non_container_qualification import (
    AdmissionTokenGate,
    CycleProbeObservation,
    NonContainerQualificationRunner,
    QualificationTargetIdentity,
    VerifyKeyringRotationManager,
    verify_keyring_sha256,
)
from yoao_protocol_v2.lifecycle import AdmissionScope


class _QualAdapter:
    def __init__(self, target: QualificationTargetIdentity, pub_json: str) -> None:
        self._target = target
        self._pub = pub_json
        self._gate = AdmissionTokenGate(
            verify_keyring_json=pub_json,
            backend_registry_id=target.backend_registry_id,
            gpu_resource_id=target.gpu_resource_id,
            boot_id=target.boot_id,
            control_epoch=target.control_epoch,
        )

    def get_managed_lifecycle_capabilities(self) -> dict[str, Any]:
        return ManagedLifecycleCapabilities().model_dump(mode="json")

    def get_plugin_verify_keyring_json(self) -> str:
        return self._pub

    def run_generation_cycle(
        self,
        *,
        cycle_index: int,
        generation: str,
        predict_token: str,
        drain_token: str,
        drain_cancel_token: str,
        unload_token: str,
        expired_token: str,
        stale_generation_token: str,
    ) -> CycleProbeObservation:
        self._gate.verify_request(
            token=predict_token,
            expected_scope=AdmissionScope.PREDICT,
            expected_generation=generation,
        )
        self._gate.verify_request(
            token=drain_token,
            expected_scope=AdmissionScope.DRAIN,
            expected_generation=generation,
        )
        self._gate.verify_request(
            token=drain_cancel_token,
            expected_scope=AdmissionScope.RESUME,
            expected_generation=generation,
        )
        self._gate.verify_request(
            token=unload_token,
            expected_scope=AdmissionScope.UNLOAD,
            expected_generation=generation,
        )
        return CycleProbeObservation(
            context_samples_mb=[300, 300, 301, 300, 302],
            loaded_samples_mb=[2300, 2305, 2301],
            unloaded_samples_mb=[304, 302, 303, 301, 303],
            load_ms=220.0,
            drain_ms=8.0,
            unload_ms=45.0,
            active_users=1,
            pools_drained=1,
            tracker_sessions=0,
            native_ops=0,
            cuda_synchronized=True,
            unaccounted_occupancy_treated_as_free=0,
            provider_or_device_gpu=True,
            real_inference=True,
            busy_unload_rejected=True,
            cancel_accounting=True,
            stale_generation_rejected=True,
            token_replay_rejected=True,
            partial_headers_rejected=True,
            idle_timer_not_substituted=True,
            final_residency={
                "state": "unloaded",
                "gpu_loaded": False,
                "active_requests": 0,
                "builders": 0,
                "borrowers": 0,
                "draining": False,
                "evictable": False,
                "generation": None,
                "pools": {
                    "default": {"resident": False, "device": None, "provider": None}
                },
                "boot_id": self._target.boot_id,
                "lifecycle_gate": "enforce",
                "control_epoch": self._target.control_epoch,
                "identity": {
                    "audience": "aap-gpu-lifecycle",
                    "backend_registry_id": self._target.backend_registry_id,
                    "gpu_resource_id": self._target.gpu_resource_id,
                },
            },
            runtime_ephemera_clean=True,
        )


def _make_qualified_attachment(
    *,
    signer: Any,
    verify_keyring_json: str,
    carrier: str,
    backend_id: str,
    resource_id: str,
    node_id: str,
    verified_host: str,
    physical_uuid: str,
    boot_id: str,
    control_epoch: str = "1",
) -> NonContainerQualificationAttachment:
    target = QualificationTargetIdentity(
        carrier=carrier,
        backend_name=backend_id,
        node_id=node_id,
        verified_host=verified_host,
        trust_source=(
            "managed_node_agent" if carrier == "local_process" else "verified_d2_direct"
        ),
        backend_registry_id=backend_id,
        gpu_resource_id=resource_id,
        boot_id=boot_id,
        control_epoch=control_epoch,
        physical_uuid=physical_uuid,
        partition_id=None,
        logical_device_mapping="cuda:0",
        total_memory_mb=24576,
        driver_version="550.54.14",
        runtime_version="12.4",
        visible_device_count=1,
        artifact_sha256="a" * 64,
        runtime_fingerprint_sha256="b" * 64,
        runtime_versions={"python": "3.14.10"},
        pool_topology={"pools": {"default": {"max_size": 1}}},
        artifacts=[
            {
                "kind": "weight",
                "name": "model.pt",
                "size_bytes": 1024,
                "sha256": "c" * 64,
                "approval_ref": "appr-1",
            },
            {
                "kind": "fixture",
                "name": "sample.jpg",
                "size_bytes": 256,
                "sha256": "d" * 64,
                "approval_ref": "appr-2",
            },
        ],
    )
    res = NonContainerQualificationRunner(
        signer=signer,
        authoritative_verify_keyring_json=verify_keyring_json,
    ).run(target, _QualAdapter(target, verify_keyring_json), cycles=2)
    assert res.report["passed"] is True
    return NonContainerQualificationAttachment(
        report=res.report,
        report_sha256=res.report_sha256,
        artifact_sha256="a" * 64,
        runtime_fingerprint_sha256="b" * 64,
        weight_sha256="c" * 64,
        verify_keyring_sha256=verify_keyring_sha256(verify_keyring_json),
    )


class _SimulatedCarrierPlane:
    def __init__(
        self,
        *,
        boot_ids: dict[str, str],
        budgets: dict[str, int],
        refuse_unload_ids: set[str] | None = None,
        stale_proof_ids: set[str] | None = None,
        infer_delay_seconds: float = 0.0,
    ) -> None:
        self._boot_ids = boot_ids
        self._budgets = budgets
        self._refuse_unload_ids = refuse_unload_ids or set()
        self._stale_proof_ids = stale_proof_ids or set()
        self._infer_delay = infer_delay_seconds
        self._lock = threading.Lock()
        self.calls: list[tuple[str, str, str]] = []

    def drain_and_unload(
        self,
        *,
        backend_id: str,
        generation: str,
        drain_token: str,
        unload_token: str,
    ) -> UnloadProof:
        if backend_id in self._refuse_unload_ids:
            raise TimeoutError(f"{backend_id} refused unload or timed out")
        if backend_id in self._stale_proof_ids:
            return UnloadProof(
                backend_id=backend_id,
                generation="99999",
                boot_id=self._boot_ids[backend_id],
                unloaded=True,
                gpu_loaded=False,
                reclaimed_mb=self._budgets[backend_id],
            )
        return UnloadProof(
            backend_id=backend_id,
            generation=generation,
            boot_id=self._boot_ids[backend_id],
            unloaded=True,
            gpu_loaded=False,
            reclaimed_mb=self._budgets[backend_id],
        )

    def execute_inference(
        self,
        *,
        backend_id: str,
        generation: str,
        predict_token: str,
        payload: Mapping[str, Any],
    ) -> Mapping[str, Any]:
        if self._infer_delay:
            time.sleep(self._infer_delay)
        with self._lock:
            self.calls.append((backend_id, generation, str(payload.get("task", ""))))
        return {"backend_id": backend_id, "generation": generation, "ok": True}


def test_cross_carrier_sharing_direct_process_container_and_zero_oom(
    tmp_path: Path,
) -> None:
    mgr = VerifyKeyringRotationManager(str(tmp_path / "keys.json"))
    init = mgr.initialize("k1")
    signer = mgr.signer("k1")

    arbiter = CrossCarrierGPUArbiter(control_plane_id="cp-primary", signer=signer)
    res_card0 = ManagedGPUResourceSpec(
        resource_id="node-1/GPU-card0",
        node_id="node-1",
        verified_host="gpu-host-1.internal",
        physical_uuid="GPU-0d0ff398-3fa6-778c-8611-a45fbadecabb",
        partition_id=None,
        allocatable_mb=16384,
        control_plane_id="cp-primary",
    )
    res_card1 = ManagedGPUResourceSpec(
        resource_id="node-1/GPU-card1",
        node_id="node-1",
        verified_host="gpu-host-1.internal",
        physical_uuid="GPU-ac5e7f45-7a36-c3f8-1f65-a54f28bfcd31",
        partition_id=None,
        allocatable_mb=16384,
        control_plane_id="cp-primary",
    )
    arbiter.register_resource(res_card0)
    arbiter.register_resource(res_card1)

    q_d2_a = _make_qualified_attachment(
        signer=signer,
        verify_keyring_json=init.verify_keyring_json,
        carrier="direct_d2",
        backend_id="d2-detect",
        resource_id=res_card0.resource_id,
        node_id="node-1",
        verified_host="gpu-host-1.internal",
        physical_uuid=res_card0.physical_uuid,
        boot_id="boot-d2-a",
    )
    q_d2_b = _make_qualified_attachment(
        signer=signer,
        verify_keyring_json=init.verify_keyring_json,
        carrier="direct_d2",
        backend_id="d2-seg",
        resource_id=res_card0.resource_id,
        node_id="node-1",
        verified_host="gpu-host-1.internal",
        physical_uuid=res_card0.physical_uuid,
        boot_id="boot-d2-b",
    )
    q_proc = _make_qualified_attachment(
        signer=signer,
        verify_keyring_json=init.verify_keyring_json,
        carrier="local_process",
        backend_id="proc-seg",
        resource_id=res_card0.resource_id,
        node_id="node-1",
        verified_host="gpu-host-1.internal",
        physical_uuid=res_card0.physical_uuid,
        boot_id="boot-proc",
    )

    arbiter.bind_backend(
        CarrierBackendBinding(
            backend_id="d2-detect",
            carrier="direct_d2",
            resource_id=res_card0.resource_id,
            node_id="node-1",
            verified_host="gpu-host-1.internal",
            physical_uuid=res_card0.physical_uuid,
            partition_id=None,
            control_plane_id="cp-primary",
            vram_budget_mb=10240,
            boot_id="boot-d2-a",
            control_epoch="1",
            qualification=q_d2_a,
        ),
        actor_is_admin=True,
    )
    arbiter.bind_backend(
        CarrierBackendBinding(
            backend_id="d2-seg",
            carrier="direct_d2",
            resource_id=res_card0.resource_id,
            node_id="node-1",
            verified_host="gpu-host-1.internal",
            physical_uuid=res_card0.physical_uuid,
            partition_id=None,
            control_plane_id="cp-primary",
            vram_budget_mb=10240,
            boot_id="boot-d2-b",
            control_epoch="1",
            qualification=q_d2_b,
        ),
        actor_is_admin=True,
    )
    arbiter.bind_backend(
        CarrierBackendBinding(
            backend_id="proc-seg",
            carrier="local_process",
            resource_id=res_card0.resource_id,
            node_id="node-1",
            verified_host="gpu-host-1.internal",
            physical_uuid=res_card0.physical_uuid,
            partition_id=None,
            control_plane_id="cp-primary",
            vram_budget_mb=10240,
            boot_id="boot-proc",
            control_epoch="1",
            qualification=q_proc,
        ),
        actor_is_admin=True,
    )
    arbiter.bind_backend(
        CarrierBackendBinding(
            backend_id="ctr-det",
            carrier="container",
            resource_id=res_card0.resource_id,
            node_id="node-1",
            verified_host="gpu-host-1.internal",
            physical_uuid=res_card0.physical_uuid,
            partition_id=None,
            control_plane_id="cp-primary",
            vram_budget_mb=10240,
            boot_id="boot-ctr",
            control_epoch="1",
            container_receipt_verified=True,
        ),
        actor_is_admin=True,
    )
    arbiter.bind_backend(
        CarrierBackendBinding(
            backend_id="card1-ctr",
            carrier="container",
            resource_id=res_card1.resource_id,
            node_id="node-1",
            verified_host="gpu-host-1.internal",
            physical_uuid=res_card1.physical_uuid,
            partition_id=None,
            control_plane_id="cp-primary",
            vram_budget_mb=8192,
            boot_id="boot-c1",
            control_epoch="1",
            container_receipt_verified=True,
        ),
        actor_is_admin=True,
    )

    plane = _SimulatedCarrierPlane(
        boot_ids={
            "d2-detect": "boot-d2-a",
            "d2-seg": "boot-d2-b",
            "proc-seg": "boot-proc",
            "ctr-det": "boot-ctr",
            "card1-ctr": "boot-c1",
        },
        budgets={
            "d2-detect": 10240,
            "d2-seg": 10240,
            "proc-seg": 10240,
            "ctr-det": 10240,
            "card1-ctr": 8192,
        },
    )

    out1 = arbiter.dispatch_inference(
        resource_id=res_card0.resource_id,
        backend_id="d2-detect",
        payload={"task": "d2-vs-d2-1"},
        control_plane=plane,
    )
    assert out1.evicted_backends == ()

    out2 = arbiter.dispatch_inference(
        resource_id=res_card0.resource_id,
        backend_id="d2-seg",
        payload={"task": "d2-vs-d2-2"},
        control_plane=plane,
    )
    assert out2.evicted_backends == ("d2-detect",)

    out3 = arbiter.dispatch_inference(
        resource_id=res_card0.resource_id,
        backend_id="ctr-det",
        payload={"task": "d2-vs-ctr"},
        control_plane=plane,
    )
    assert out3.evicted_backends == ("d2-seg",)

    out4 = arbiter.dispatch_inference(
        resource_id=res_card0.resource_id,
        backend_id="proc-seg",
        payload={"task": "proc-vs-ctr"},
        control_plane=plane,
    )
    assert out4.evicted_backends == ("ctr-det",)

    assert (
        arbiter.reclaim_idle_backend(res_card0.resource_id, "proc-seg", plane) is True
    )
    assert arbiter.snapshot_resource(res_card0.resource_id)["committed_mb"] == 0

    with ThreadPoolExecutor(max_workers=4) as pool:
        futs = [
            pool.submit(
                arbiter.dispatch_inference,
                resource_id=res_card0.resource_id,
                backend_id="proc-seg",
                payload={"task": "concurrent-1"},
                control_plane=plane,
            ),
            pool.submit(
                arbiter.dispatch_inference,
                resource_id=res_card0.resource_id,
                backend_id="ctr-det",
                payload={"task": "concurrent-2"},
                control_plane=plane,
            ),
            pool.submit(
                arbiter.dispatch_inference,
                resource_id=res_card1.resource_id,
                backend_id="card1-ctr",
                payload={"task": "other-card-parallel"},
                control_plane=plane,
            ),
        ]
        results = [f.result() for f in futs]
    assert len(results) == 3
    snap0 = arbiter.snapshot_resource(res_card0.resource_id)
    assert snap0["peak_committed_mb"] <= res_card0.allocatable_mb


def test_security_boundaries_and_failure_isolation(tmp_path: Path) -> None:
    mgr = VerifyKeyringRotationManager(str(tmp_path / "keys.json"))
    mgr.initialize("k1")
    signer = mgr.signer("k1")
    arbiter = CrossCarrierGPUArbiter(control_plane_id="cp-primary", signer=signer)
    spec = ManagedGPUResourceSpec(
        resource_id="node-1/GPU-0",
        node_id="node-1",
        verified_host="host-a.internal",
        physical_uuid="GPU-shared-uuid",
        partition_id=None,
        allocatable_mb=16384,
        control_plane_id="cp-primary",
    )
    arbiter.register_resource(spec)

    with pytest.raises(CrossCarrierGPUError, match="dual control planes"):
        arbiter.register_resource(
            ManagedGPUResourceSpec(
                resource_id="node-1/GPU-dup",
                node_id="node-1",
                verified_host="host-a.internal",
                physical_uuid="GPU-shared-uuid",
                partition_id=None,
                allocatable_mb=16384,
                control_plane_id="cp-other",
            )
        )

    with pytest.raises(CrossCarrierGPUError, match="D1 collision"):
        arbiter.bind_backend(
            CarrierBackendBinding(
                backend_id="d1-unverified",
                carrier="direct_d1",
                resource_id=spec.resource_id,
                node_id="node-1",
                verified_host="host-a.internal",
                physical_uuid=spec.physical_uuid,
                partition_id=None,
                control_plane_id="cp-primary",
                vram_budget_mb=4096,
                boot_id="b1",
                control_epoch="1",
            ),
            actor_is_admin=True,
        )

    with pytest.raises(CrossCarrierGPUError, match="cross-host pooling"):
        arbiter.bind_backend(
            CarrierBackendBinding(
                backend_id="fake-other-host",
                carrier="container",
                resource_id=spec.resource_id,
                node_id="node-2",
                verified_host="host-b.internal",
                physical_uuid=spec.physical_uuid,
                partition_id=None,
                control_plane_id="cp-primary",
                vram_budget_mb=4096,
                boot_id="b2",
                control_epoch="1",
                container_receipt_verified=True,
            ),
            actor_is_admin=True,
        )

    with pytest.raises(CrossCarrierGPUError, match="requires G16"):
        arbiter.bind_backend(
            CarrierBackendBinding(
                backend_id="train-job",
                carrier="container",
                resource_id=spec.resource_id,
                node_id="node-1",
                verified_host="host-a.internal",
                physical_uuid=spec.physical_uuid,
                partition_id=None,
                control_plane_id="cp-primary",
                vram_budget_mb=8192,
                boot_id="bt",
                control_epoch="1",
                container_receipt_verified=True,
                workload_kind="training",
            ),
            actor_is_admin=True,
        )

    arbiter.bind_backend(
        CarrierBackendBinding(
            backend_id="ctr-a",
            carrier="container",
            resource_id=spec.resource_id,
            node_id="node-1",
            verified_host="host-a.internal",
            physical_uuid=spec.physical_uuid,
            partition_id=None,
            control_plane_id="cp-primary",
            vram_budget_mb=10240,
            boot_id="boot-a",
            control_epoch="1",
            container_receipt_verified=True,
        ),
        actor_is_admin=True,
    )
    arbiter.bind_backend(
        CarrierBackendBinding(
            backend_id="ctr-b",
            carrier="container",
            resource_id=spec.resource_id,
            node_id="node-1",
            verified_host="host-a.internal",
            physical_uuid=spec.physical_uuid,
            partition_id=None,
            control_plane_id="cp-primary",
            vram_budget_mb=10240,
            boot_id="boot-b",
            control_epoch="1",
            container_receipt_verified=True,
        ),
        actor_is_admin=True,
    )

    plane = _SimulatedCarrierPlane(
        boot_ids={"ctr-a": "boot-a", "ctr-b": "boot-b"},
        budgets={"ctr-a": 10240, "ctr-b": 10240},
    )
    arbiter.dispatch_inference(
        resource_id=spec.resource_id,
        backend_id="ctr-a",
        payload={"task": "load-a"},
        control_plane=plane,
    )

    arbiter.set_active_trackers(spec.resource_id, "ctr-a", 1)
    with pytest.raises(GPUCapacityRetryableError) as exc_info:
        arbiter.dispatch_inference(
            resource_id=spec.resource_id,
            backend_id="ctr-b",
            payload={"task": "blocked-by-tracker"},
            control_plane=plane,
        )
    assert exc_info.value.status_code == 503
    arbiter.set_active_trackers(spec.resource_id, "ctr-a", 0)

    refusing_plane = _SimulatedCarrierPlane(
        boot_ids={"ctr-a": "boot-a", "ctr-b": "boot-b"},
        budgets={"ctr-a": 10240, "ctr-b": 10240},
        refuse_unload_ids={"ctr-a"},
    )
    with pytest.raises(GPUCapacityRetryableError):
        arbiter.dispatch_inference(
            resource_id=spec.resource_id,
            backend_id="ctr-b",
            payload={"task": "blocked-by-refusal"},
            control_plane=refusing_plane,
        )
    assert (
        arbiter.snapshot_resource(spec.resource_id)["backends"]["ctr-a"]["isolated"]
        is True
    )

    arbiter.set_redis_available(False)
    with pytest.raises(GPUResourceIsolatedError):
        arbiter.dispatch_inference(
            resource_id=spec.resource_id,
            backend_id="ctr-b",
            payload={"task": "redis-lost"},
            control_plane=plane,
        )

    arbiter.set_redis_available(True)
    assert (
        arbiter.reconcile_resource(
            spec.resource_id,
            verified_backend_states={"ctr-a": ("boot-a", False, 0)},
            complete_evidence=True,
        )
        is False
    )
    assert (
        arbiter.snapshot_resource(spec.resource_id)["requires_manual_inspection"]
        is True
    )

    assert (
        arbiter.reconcile_resource(
            spec.resource_id,
            verified_backend_states={
                "ctr-a": ("boot-a", False, 0),
                "ctr-b": ("boot-b", False, 0),
            },
            external_vram_mb=9000,
            complete_evidence=True,
        )
        is True
    )
    with pytest.raises(GPUCapacityRetryableError):
        arbiter.dispatch_inference(
            resource_id=spec.resource_id,
            backend_id="ctr-b",
            payload={"task": "blocked-by-external-vram"},
            control_plane=plane,
        )

    assert (
        arbiter.reconcile_resource(
            spec.resource_id,
            verified_backend_states={
                "ctr-a": ("boot-a", False, 0),
                "ctr-b": ("boot-b", False, 0),
            },
            external_vram_mb=0,
            complete_evidence=True,
        )
        is True
    )
    recovered = arbiter.dispatch_inference(
        resource_id=spec.resource_id,
        backend_id="ctr-b",
        payload={"task": "after-clean-reconcile"},
        control_plane=plane,
    )
    assert recovered.output["ok"] is True


def test_local_process_runner_unlocks_gpu_only_when_g12_qualified(
    tmp_path: Path,
) -> None:
    runner = LocalProcessInferenceRunner(
        root_dir=tmp_path / "runner",
        capabilities=LocalProcessNodeCapabilities(
            node_id="node-1",
            runner_id="runner-1",
            local_process_enabled=True,
            docker_required=False,
            isolation_ready=True,
            trusted_wheel_sources=("https://wheels.internal/official",),
        ),
    )
    pkg = LocalProcessPackageSpec(
        wheel_source="https://wheels.internal/official",
        artifact_sha256="a" * 64,
        lockfile_sha256="b" * 64,
        entrypoint_module="yoao_yolo.server",
    )
    gpu_binding = PluginResourceBinding(
        gpu_resource_id="node-1/GPU-0",
        physical_gpu_uuid="GPU-0d0ff398-3fa6-778c-8611-a45fbadecabb",
        logical_device="cuda:0",
    )
    with pytest.raises(LocalProcessInferenceError, match="G11/G12 qualification"):
        runner.start_instance(
            start_job_id="job-1",
            installation_id=uuid4(),
            registry_id=uuid4(),
            package=pkg,
            command=(sys.executable, "-c", "import time; time.sleep(10)"),
            host="127.0.0.1",
            port=49152,
            plugin_boot_id="boot-1",
            actor_is_super_admin=True,
            resource=gpu_binding,
            gpu_qualification_verified=False,
        )

    inst_id = uuid4()
    inst = runner.start_instance(
        start_job_id="job-gpu-ok",
        installation_id=inst_id,
        registry_id=uuid4(),
        package=pkg,
        command=(
            sys.executable,
            "-c",
            "import os, time; print('GPU=' + os.environ['CUDA_VISIBLE_DEVICES'], flush=True); time.sleep(10)",
        ),
        host="127.0.0.1",
        port=49153,
        plugin_boot_id="boot-gpu-1",
        actor_is_super_admin=True,
        resource=gpu_binding,
        gpu_qualification_verified=True,
    )
    try:
        assert inst.receipt.resource.physical_gpu_uuid == gpu_binding.physical_gpu_uuid
        time.sleep(0.15)
        logs = runner.read_redacted_logs(inst_id)
        assert gpu_binding.physical_gpu_uuid in logs
    finally:
        runner.stop_instance(
            installation_id=inst_id,
            caller_runner_id="runner-1",
            expected_receipt=inst.receipt,
        )
