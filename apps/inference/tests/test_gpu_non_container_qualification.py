from __future__ import annotations

from datetime import datetime, timezone
import json
from pathlib import Path
import subprocess
import time
from typing import Any

import pytest
from yoao_lifecycle_contract import (
    memory_cycle_evidence,
    validate_managed_lifecycle_evidence,
    validate_non_container_gpu_qualification,
)
from yoao_protocol_v2.lifecycle import (
    AdmissionScope,
    AdmissionTokenClaims,
    AdmissionTokenError,
    ManagedLifecycleCapabilities,
)

from yoao_inference.gpu.non_container_qualification import (
    AdmissionTokenGate,
    CycleProbeObservation,
    NonContainerQualificationRunner,
    QualificationError,
    QualificationTargetIdentity,
    VerifyKeyringRotationManager,
    ensure_verify_keyring_matches_signer,
    verify_keyring_sha256,
    verify_non_container_qualification_binding,
)
from yoao_inference.gpu.signing import (
    export_verify_keyring_json,
    generate_ed25519_private_seed_b64,
    write_private_keyring_file,
)


def _probe_live_nvidia_gpu() -> tuple[str, int, str]:
    try:
        proc = subprocess.run(
            [
                "nvidia-smi",
                "--query-gpu=uuid,memory.total,driver_version",
                "--format=csv,noheader,nounits",
            ],
            capture_output=True,
            text=True,
            timeout=5,
            check=False,
        )
        if proc.returncode == 0 and proc.stdout.strip():
            first = proc.stdout.strip().splitlines()[0]
            uuid_val, mem_mb, driver = [part.strip() for part in first.split(",")]
            return uuid_val, int(mem_mb), driver
    except Exception:
        pass
    return "GPU-0d0ff398-3fa6-778c-8611-a45fbadecabb", 24576, "550.54.14"


class _LiveSimulatedBackendAdapter:
    def __init__(
        self,
        *,
        target: QualificationTargetIdentity,
        verify_keyring_json: str,
        now_fn: Any,
        simulate_cpu_only: bool = False,
        simulate_busy_unload_leak: bool = False,
        tampered_verify_keyring_json: str | None = None,
    ) -> None:
        self.target = target
        self._gate = AdmissionTokenGate(
            verify_keyring_json=tampered_verify_keyring_json or verify_keyring_json,
            backend_registry_id=target.backend_registry_id,
            gpu_resource_id=target.gpu_resource_id,
            boot_id=target.boot_id,
            control_epoch=target.control_epoch,
            now_fn=now_fn,
        )
        self._simulate_cpu_only = simulate_cpu_only
        self._simulate_busy_unload_leak = simulate_busy_unload_leak

    def get_managed_lifecycle_capabilities(self) -> dict[str, Any]:
        return ManagedLifecycleCapabilities().model_dump(mode="json")

    def get_plugin_verify_keyring_json(self) -> str:
        return self._gate.verify_keyring_json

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
            generation_header_values=[generation],
            token_header_values=[predict_token],
        )

        replay_rejected = False
        try:
            self._gate.verify_request(
                token=predict_token,
                expected_scope=AdmissionScope.PREDICT,
                expected_generation=generation,
            )
        except AdmissionTokenError:
            replay_rejected = True

        expired_rejected = False
        try:
            self._gate.verify_request(
                token=expired_token,
                expected_scope=AdmissionScope.PREDICT,
                expected_generation=generation,
            )
        except AdmissionTokenError:
            expired_rejected = True

        stale_rejected = False
        try:
            self._gate.verify_request(
                token=stale_generation_token,
                expected_scope=AdmissionScope.PREDICT,
                expected_generation=generation,
            )
        except AdmissionTokenError:
            stale_rejected = True

        partial_rejected = False
        try:
            self._gate.verify_request(
                token=predict_token,
                expected_scope=AdmissionScope.PREDICT,
                expected_generation=generation,
                generation_header_values=[generation],
                token_header_values=[],
            )
        except (AdmissionTokenError, ValueError):
            partial_rejected = True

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

        if self._simulate_cpu_only:
            context = [0, 0, 0, 0, 0]
            loaded = [0, 0, 0, 0, 0]
            unloaded = [0, 0, 0, 0, 0]
        else:
            context = [320, 322, 320, 321, 320]
            loaded = [2140, 2144, 2142, 2140, 2141]
            unloaded = [324, 322, 325, 323, 322]

        final_residency = {
            "state": "unloaded",
            "gpu_loaded": False,
            "active_requests": 0,
            "builders": 0,
            "borrowers": 0,
            "draining": False,
            "evictable": False,
            "generation": None,
            "pools": {
                "detect": {
                    "resident": False,
                    "device": None,
                    "provider": None,
                }
            },
            "boot_id": self.target.boot_id,
            "lifecycle_gate": "enforce",
            "control_epoch": self.target.control_epoch,
            "identity": {
                "audience": "aap-gpu-lifecycle",
                "backend_registry_id": self.target.backend_registry_id,
                "gpu_resource_id": self.target.gpu_resource_id,
            },
        }
        return CycleProbeObservation(
            context_samples_mb=context,
            loaded_samples_mb=loaded,
            unloaded_samples_mb=unloaded,
            load_ms=410.5,
            drain_ms=12.4,
            unload_ms=88.2,
            active_users=2,
            pools_drained=1,
            tracker_sessions=1,
            native_ops=1,
            cuda_synchronized=not self._simulate_cpu_only,
            unaccounted_occupancy_treated_as_free=1
            if self._simulate_busy_unload_leak
            else 0,
            provider_or_device_gpu=not self._simulate_cpu_only,
            real_inference=True,
            busy_unload_rejected=not self._simulate_busy_unload_leak,
            cancel_accounting=True,
            stale_generation_rejected=stale_rejected and expired_rejected,
            token_replay_rejected=replay_rejected,
            partial_headers_rejected=partial_rejected,
            idle_timer_not_substituted=True,
            final_residency=final_residency,
            runtime_ephemera_clean=True,
        )


def _sample_target(
    *,
    carrier: str = "local_process",
    trust_source: str = "managed_node_agent",
    physical_uuid: str | None = None,
    total_memory_mb: int | None = None,
    driver_version: str | None = None,
    visible_device_count: int = 1,
) -> QualificationTargetIdentity:
    live_uuid, live_mem, live_driver = _probe_live_nvidia_gpu()
    return QualificationTargetIdentity(
        carrier=carrier,
        backend_name="yolo-detect-local",
        node_id="node-gpu-01",
        verified_host="gpu-host-01.internal",
        trust_source=trust_source,
        backend_registry_id="inst-local-01",
        gpu_resource_id=f"node-gpu-01/{physical_uuid or live_uuid}",
        boot_id="boot-aaa-111",
        control_epoch="7",
        physical_uuid=physical_uuid if physical_uuid is not None else live_uuid,
        partition_id=None,
        logical_device_mapping="cuda:0",
        total_memory_mb=total_memory_mb if total_memory_mb is not None else live_mem,
        driver_version=driver_version if driver_version is not None else live_driver,
        runtime_version="12.4",
        visible_device_count=visible_device_count,
        artifact_sha256="a" * 64,
        runtime_fingerprint_sha256="b" * 64,
        runtime_versions={"python": "3.14.10", "torch": "2.6.0+cu124"},
        pool_topology={"pools": {"detect": {"max_size": 2}}},
        artifacts=[
            {
                "kind": "weight",
                "name": "yolo11n.pt",
                "size_bytes": 5400000,
                "sha256": "c" * 64,
                "approval_ref": "appr-weight-1",
            },
            {
                "kind": "fixture",
                "name": "sample_640.jpg",
                "size_bytes": 42000,
                "sha256": "d" * 64,
                "approval_ref": "appr-fixture-1",
            },
        ],
    )


def test_ed25519_key_rotation_keeps_private_keys_signer_only(tmp_path: Path) -> None:
    key_file = tmp_path / "gpu_signing_keys.json"
    mgr = VerifyKeyringRotationManager(str(key_file))
    now_ts = int(time.time())

    init = mgr.initialize("k1")
    raw_private = json.loads(key_file.read_text(encoding="utf-8"))
    assert raw_private["k1"] not in init.verify_keyring_json
    assert (key_file.stat().st_mode & 0o777) == 0o600

    gate = AdmissionTokenGate(
        verify_keyring_json=init.verify_keyring_json,
        backend_registry_id="inst-1",
        gpu_resource_id="node/GPU-1",
        boot_id="boot-1",
        control_epoch="1",
        now_fn=lambda: now_ts,
    )

    stage = mgr.stage_new_public_key(current_active_kid="k1", new_kid="k2")
    assert stage.active_kid == "k1"
    gate.update_verify_keyring(stage.verify_keyring_json)

    signer_k1 = mgr.signer("k1")
    tok1 = signer_k1.sign(
        AdmissionTokenClaims(
            backend_registry_id="inst-1",
            gpu_resource_id="node/GPU-1",
            boot_id="boot-1",
            generation="1",
            control_epoch="1",
            scope=AdmissionScope.PREDICT,
            jti="jti-1",
            exp=now_ts + 60,
        )
    )
    assert (
        gate.verify_request(
            token=tok1, expected_scope=AdmissionScope.PREDICT, expected_generation="1"
        ).jti
        == "jti-1"
    )

    activated = mgr.activate_new_kid(previous_kid="k1", new_kid="k2")
    assert activated.active_kid == "k2"
    signer_k2 = mgr.signer("k2")
    tok2 = signer_k2.sign(
        AdmissionTokenClaims(
            backend_registry_id="inst-1",
            gpu_resource_id="node/GPU-1",
            boot_id="boot-1",
            generation="2",
            control_epoch="1",
            scope=AdmissionScope.PREDICT,
            jti="jti-2",
            exp=now_ts + 60,
        )
    )
    assert (
        gate.verify_request(
            token=tok2, expected_scope=AdmissionScope.PREDICT, expected_generation="2"
        ).jti
        == "jti-2"
    )

    retired = mgr.retire_old_kid(old_kid="k1", active_kid="k2")
    gate.update_verify_keyring(retired.verify_keyring_json)
    tok1_late = signer_k1.sign(
        AdmissionTokenClaims(
            backend_registry_id="inst-1",
            gpu_resource_id="node/GPU-1",
            boot_id="boot-1",
            generation="3",
            control_epoch="1",
            scope=AdmissionScope.PREDICT,
            jti="jti-3",
            exp=now_ts + 60,
        )
    )
    with pytest.raises(AdmissionTokenError, match="kid is unknown"):
        gate.verify_request(
            token=tok1_late,
            expected_scope=AdmissionScope.PREDICT,
            expected_generation="3",
        )

    attacker_file = tmp_path / "self_signed.json"
    write_private_keyring_file(
        attacker_file, {"k2": generate_ed25519_private_seed_b64()}
    )
    self_signed_pub = export_verify_keyring_json(str(attacker_file))
    with pytest.raises(QualificationError, match="self-signed or tampered"):
        ensure_verify_keyring_matches_signer(
            plugin_verify_keyring_json=self_signed_pub,
            authoritative_verify_keyring_json=retired.verify_keyring_json,
        )


def test_non_container_qualification_multi_generation_and_binding_checks(
    tmp_path: Path,
) -> None:
    key_file = tmp_path / "signer.json"
    mgr = VerifyKeyringRotationManager(str(key_file))
    init = mgr.initialize("kid-2026")
    signer = mgr.signer("kid-2026")
    now_ts = int(time.time())

    for carrier, trust in (
        ("local_process", "managed_node_agent"),
        ("direct_d2", "verified_d2_direct"),
    ):
        target = _sample_target(carrier=carrier, trust_source=trust)
        adapter = _LiveSimulatedBackendAdapter(
            target=target,
            verify_keyring_json=init.verify_keyring_json,
            now_fn=lambda: now_ts,
        )
        runner = NonContainerQualificationRunner(
            signer=signer,
            authoritative_verify_keyring_json=init.verify_keyring_json,
            now_fn=lambda: now_ts,
        )
        result = runner.run(target, adapter, cycles=2)
        assert result.report["passed"] is True
        assert result.shared_gpu_unlocked is False
        assert len(result.report["cycles"]) == 2
        assert (
            result.report["cycles"][0]["generation"]
            != result.report["cycles"][1]["generation"]
        )

        verified = verify_non_container_qualification_binding(
            report=result.report,
            expected_report_sha256=result.report_sha256,
            live_carrier=carrier,
            live_node_id=target.node_id,
            live_verified_host=target.verified_host,
            live_physical_uuid=target.physical_uuid,
            live_partition_id=target.partition_id,
            live_artifact_sha256=target.artifact_sha256,
            live_runtime_fingerprint_sha256=target.runtime_fingerprint_sha256,
            live_weight_sha256="c" * 64,
            live_boot_id=target.boot_id,
            live_control_epoch=target.control_epoch,
            live_verify_keyring_sha256=verify_keyring_sha256(init.verify_keyring_json),
        )
        assert verified["passed"] is True

        with pytest.raises(
            QualificationError, match="GPU device or partition mismatch"
        ):
            verify_non_container_qualification_binding(
                report=result.report,
                expected_report_sha256=result.report_sha256,
                live_carrier=carrier,
                live_node_id=target.node_id,
                live_verified_host=target.verified_host,
                live_physical_uuid="GPU-swapped-other-card",
                live_partition_id=target.partition_id,
                live_artifact_sha256=target.artifact_sha256,
                live_runtime_fingerprint_sha256=target.runtime_fingerprint_sha256,
                live_weight_sha256="c" * 64,
                live_boot_id=target.boot_id,
                live_control_epoch=target.control_epoch,
                live_verify_keyring_sha256=verify_keyring_sha256(
                    init.verify_keyring_json
                ),
            )

        with pytest.raises(QualificationError, match="boot_id"):
            verify_non_container_qualification_binding(
                report=result.report,
                expected_report_sha256=result.report_sha256,
                live_carrier=carrier,
                live_node_id=target.node_id,
                live_verified_host=target.verified_host,
                live_physical_uuid=target.physical_uuid,
                live_partition_id=target.partition_id,
                live_artifact_sha256=target.artifact_sha256,
                live_runtime_fingerprint_sha256=target.runtime_fingerprint_sha256,
                live_weight_sha256="c" * 64,
                live_boot_id="boot-restarted-999",
                live_control_epoch=target.control_epoch,
                live_verify_keyring_sha256=verify_keyring_sha256(
                    init.verify_keyring_json
                ),
            )

        with pytest.raises(QualificationError, match="fingerprint drift"):
            verify_non_container_qualification_binding(
                report=result.report,
                expected_report_sha256=result.report_sha256,
                live_carrier=carrier,
                live_node_id=target.node_id,
                live_verified_host=target.verified_host,
                live_physical_uuid=target.physical_uuid,
                live_partition_id=target.partition_id,
                live_artifact_sha256="f" * 64,
                live_runtime_fingerprint_sha256=target.runtime_fingerprint_sha256,
                live_weight_sha256="c" * 64,
                live_boot_id=target.boot_id,
                live_control_epoch=target.control_epoch,
                live_verify_keyring_sha256=verify_keyring_sha256(
                    init.verify_keyring_json
                ),
            )


def test_cpu_only_d1_self_signed_and_busy_leak_cannot_qualify(tmp_path: Path) -> None:
    key_file = tmp_path / "signer.json"
    mgr = VerifyKeyringRotationManager(str(key_file))
    init = mgr.initialize("kid-1")
    signer = mgr.signer("kid-1")
    now_ts = int(time.time())
    runner = NonContainerQualificationRunner(
        signer=signer,
        authoritative_verify_keyring_json=init.verify_keyring_json,
        now_fn=lambda: now_ts,
    )

    with pytest.raises(QualificationError, match="D1"):
        runner.run(
            _sample_target(carrier="direct_d1"),
            _LiveSimulatedBackendAdapter(
                target=_sample_target(),
                verify_keyring_json=init.verify_keyring_json,
                now_fn=lambda: now_ts,
            ),
        )

    with pytest.raises(QualificationError, match="self-reported"):
        runner.run(
            _sample_target(trust_source="self_reported"),
            _LiveSimulatedBackendAdapter(
                target=_sample_target(),
                verify_keyring_json=init.verify_keyring_json,
                now_fn=lambda: now_ts,
            ),
        )

    cpu_target = _sample_target()
    cpu_res = runner.run(
        cpu_target,
        _LiveSimulatedBackendAdapter(
            target=cpu_target,
            verify_keyring_json=init.verify_keyring_json,
            now_fn=lambda: now_ts,
            simulate_cpu_only=True,
        ),
    )
    assert cpu_res.report["passed"] is False
    assert any(
        b["code"] == "cpu_only_or_gpu_unverified" for b in cpu_res.report["blockers"]
    )

    leak_res = runner.run(
        cpu_target,
        _LiveSimulatedBackendAdapter(
            target=cpu_target,
            verify_keyring_json=init.verify_keyring_json,
            now_fn=lambda: now_ts,
            simulate_busy_unload_leak=True,
        ),
    )
    assert leak_res.report["passed"] is False
    assert any(
        b["code"] == "unaccounted_occupancy_treated_as_free"
        for b in leak_res.report["blockers"]
    )

    rogue_file = tmp_path / "rogue.json"
    write_private_keyring_file(
        rogue_file, {"kid-1": generate_ed25519_private_seed_b64()}
    )
    rogue_pub = export_verify_keyring_json(str(rogue_file))
    with pytest.raises(AdmissionTokenError):
        runner.run(
            cpu_target,
            _LiveSimulatedBackendAdapter(
                target=cpu_target,
                verify_keyring_json=init.verify_keyring_json,
                now_fn=lambda: now_ts,
                tampered_verify_keyring_json=rogue_pub,
            ),
        )

    with pytest.raises(ValueError, match="at least two generations"):
        forged = dict(cpu_res.report)
        forged["passed"] = True
        forged["blockers"] = []
        forged["cycles"] = [forged["cycles"][0]]
        validate_non_container_gpu_qualification(forged)


def test_existing_container_lifecycle_evidence_remains_valid() -> None:
    container_evidence = {
        "schema_version": "1",
        "backend_name": "yolo-container",
        "generated_at": datetime.now(timezone.utc).isoformat(),
        "passed": True,
        "blockers": [],
        "deployment": {
            "git_commit": "abc1234",
            "image_id": "sha256:" + "1" * 64,
            "runtime_versions": {"python": "3.12"},
            "pool_topology": {"pools": {"detect": {"max_size": 1}}},
        },
        "artifacts": [
            {
                "kind": "weight",
                "name": "yolo.pt",
                "size_bytes": 1024,
                "sha256": "a" * 64,
                "approval_ref": "ref-1",
            },
            {
                "kind": "fixture",
                "name": "img.jpg",
                "size_bytes": 256,
                "sha256": "b" * 64,
                "approval_ref": "ref-2",
            },
        ],
        "gpu": {
            "uuid": "GPU-0d0ff398-3fa6-778c-8611-a45fbadecabb",
            "total_memory_mb": 24576,
            "driver_version": "550.54.14",
            "runtime_version": "12.4",
            "visible_device_count": 1,
        },
        "cycles": [
            memory_cycle_evidence(
                cycle=1,
                generation="1",
                context_samples_mb=[300, 302, 300, 301, 300],
                loaded_samples_mb=[2000, 2002, 2001],
                unloaded_samples_mb=[305, 303, 304, 302, 304],
            ),
            memory_cycle_evidence(
                cycle=2,
                generation="2",
                context_samples_mb=[301, 302, 300, 301, 300],
                loaded_samples_mb=[2005, 2002, 2004],
                unloaded_samples_mb=[304, 303, 302, 305, 303],
            ),
        ],
        "contract_checks": {
            "managed_lifecycle_advertised": True,
            "real_inference": True,
            "provider_or_device_gpu": True,
            "busy_unload_rejected": True,
            "cancel_accounting": True,
            "stale_generation_rejected": True,
            "token_replay_rejected": True,
            "partial_headers_rejected": True,
            "full_cleanup": True,
        },
        "final_residency": {
            "state": "unloaded",
            "gpu_loaded": False,
            "active_requests": 0,
            "builders": 0,
            "borrowers": 0,
            "evictable": False,
            "pools": {"detect": {"resident": False}},
        },
        "runtime_ephemera_clean": True,
    }
    validated = validate_managed_lifecycle_evidence(container_evidence)
    assert validated["passed"] is True
