"""Automated non-container GPU lifecycle qualification and key-rotation verification."""

from __future__ import annotations

from dataclasses import dataclass
from datetime import datetime, timezone
import hashlib
import json
import secrets
import time
from typing import Any, Callable, Mapping, Protocol, Sequence

from yoao_lifecycle_contract import (
    MAX_UNLOADED_SPREAD_MB,
    MIN_WORKING_SET_RECOVERY_RATIO,
    NON_CONTAINER_QUALIFICATION_CARRIERS,
    NON_CONTAINER_QUALIFICATION_SCHEMA_VERSION,
    NON_CONTAINER_TRUST_SOURCES,
    canonical_non_container_qualification_sha256,
    is_unloaded_residency,
    memory_cycle_evidence,
    validate_non_container_gpu_qualification,
)
from yoao_protocol_v2.lifecycle import (
    AdmissionScope,
    AdmissionTokenClaims,
    AdmissionTokenError,
    canonical_managed_lifecycle_capabilities,
    load_verify_keyring,
    parse_gpu_admission_header_values,
    verify_admission_token,
)

from yoao_inference.gpu.signing import (
    GPUAdmissionSignerConfigError,
    GPUAdmissionTokenSigner,
    export_verify_keyring_json,
    generate_ed25519_private_seed_b64,
    write_private_keyring_file,
)


class QualificationError(ValueError):
    """Non-container GPU qualification or binding verification failed."""


def verify_keyring_sha256(raw_verify_keyring_json: str) -> str:
    """Compute canonical SHA-256 of a verified public-only verify keyring JSON."""

    load_verify_keyring(raw_verify_keyring_json)
    canonical = json.dumps(
        json.loads(raw_verify_keyring_json),
        sort_keys=True,
        separators=(",", ":"),
    ).encode("utf-8")
    return hashlib.sha256(canonical).hexdigest()


def ensure_verify_keyring_matches_signer(
    *,
    plugin_verify_keyring_json: str,
    authoritative_verify_keyring_json: str,
    private_seeds_for_leak_check: Mapping[str, str] | None = None,
) -> str:
    """Ensure a plugin holds only the platform signer's public verification keys."""

    plugin_keys = load_verify_keyring(plugin_verify_keyring_json)
    expected_keys = load_verify_keyring(authoritative_verify_keyring_json)
    if set(plugin_keys.keys()) != set(expected_keys.keys()):
        raise QualificationError(
            "plugin verify keyring kids do not match platform signer public keys"
        )
    plugin_raw = json.loads(plugin_verify_keyring_json)
    expected_raw = json.loads(authoritative_verify_keyring_json)
    for kid, pub_b64 in plugin_raw.items():
        if pub_b64 != expected_raw[kid]:
            raise QualificationError(
                f"plugin verify key for {kid!r} does not match platform signer (self-signed or tampered)"
            )
    if private_seeds_for_leak_check:
        for seed in private_seeds_for_leak_check.values():
            if seed and seed in plugin_verify_keyring_json:
                raise QualificationError(
                    "private signing seed must never appear in plugin verify keyring"
                )
    return verify_keyring_sha256(plugin_verify_keyring_json)


@dataclass(frozen=True)
class KeyRotationPhaseResult:
    phase: str
    active_kid: str
    verify_keyring_json: str
    verify_keyring_sha256: str


class VerifyKeyringRotationManager:
    """Manages staged Ed25519 key rotation keeping private keys signer-only."""

    def __init__(self, private_keyring_path: str) -> None:
        self._path = private_keyring_path

    def _read_seeds(self) -> dict[str, str]:
        with open(self._path, "r", encoding="utf-8") as stream:
            payload = json.load(stream)
        if not isinstance(payload, dict) or not payload:
            raise GPUAdmissionSignerConfigError("private keyring file is empty")
        return {str(k): str(v) for k, v in payload.items()}

    def initialize(self, initial_kid: str) -> KeyRotationPhaseResult:
        seeds = {initial_kid: generate_ed25519_private_seed_b64()}
        write_private_keyring_file(self._path, seeds)
        pub_json = export_verify_keyring_json(self._path)
        return KeyRotationPhaseResult(
            phase="initialized",
            active_kid=initial_kid,
            verify_keyring_json=pub_json,
            verify_keyring_sha256=verify_keyring_sha256(pub_json),
        )

    def stage_new_public_key(
        self,
        *,
        current_active_kid: str,
        new_kid: str,
    ) -> KeyRotationPhaseResult:
        seeds = self._read_seeds()
        if current_active_kid not in seeds:
            raise GPUAdmissionSignerConfigError(
                f"current active kid {current_active_kid!r} not found"
            )
        if new_kid in seeds:
            raise GPUAdmissionSignerConfigError(f"kid {new_kid!r} already exists")
        seeds[new_kid] = generate_ed25519_private_seed_b64()
        write_private_keyring_file(self._path, seeds)
        pub_json = export_verify_keyring_json(
            self._path, include_kids=[current_active_kid, new_kid]
        )
        return KeyRotationPhaseResult(
            phase="distribute_new_pubkey",
            active_kid=current_active_kid,
            verify_keyring_json=pub_json,
            verify_keyring_sha256=verify_keyring_sha256(pub_json),
        )

    def activate_new_kid(
        self,
        *,
        previous_kid: str,
        new_kid: str,
    ) -> KeyRotationPhaseResult:
        seeds = self._read_seeds()
        if previous_kid not in seeds or new_kid not in seeds:
            raise GPUAdmissionSignerConfigError(
                "both previous and new kids must exist before switching signer"
            )
        pub_json = export_verify_keyring_json(
            self._path, include_kids=[previous_kid, new_kid]
        )
        return KeyRotationPhaseResult(
            phase="activate_new_kid",
            active_kid=new_kid,
            verify_keyring_json=pub_json,
            verify_keyring_sha256=verify_keyring_sha256(pub_json),
        )

    def retire_old_kid(
        self,
        *,
        old_kid: str,
        active_kid: str,
    ) -> KeyRotationPhaseResult:
        if old_kid == active_kid:
            raise GPUAdmissionSignerConfigError("cannot retire the active signing kid")
        seeds = self._read_seeds()
        if active_kid not in seeds:
            raise GPUAdmissionSignerConfigError(f"active kid {active_kid!r} not found")
        seeds.pop(old_kid, None)
        write_private_keyring_file(self._path, seeds)
        pub_json = export_verify_keyring_json(self._path, include_kids=[active_kid])
        return KeyRotationPhaseResult(
            phase="retire_old_kid",
            active_kid=active_kid,
            verify_keyring_json=pub_json,
            verify_keyring_sha256=verify_keyring_sha256(pub_json),
        )

    def signer(self, active_kid: str) -> GPUAdmissionTokenSigner:
        return GPUAdmissionTokenSigner.from_file(self._path, active_kid)


class AdmissionTokenGate:
    """Backend-side verification gate enforcing signature, identity, generation, epoch, and anti-replay."""

    def __init__(
        self,
        *,
        verify_keyring_json: str,
        backend_registry_id: str,
        gpu_resource_id: str,
        boot_id: str,
        control_epoch: str,
        now_fn: Callable[[], int] | None = None,
    ) -> None:
        self._keyring = load_verify_keyring(verify_keyring_json)
        self._verify_keyring_json = verify_keyring_json
        self.backend_registry_id = backend_registry_id
        self.gpu_resource_id = gpu_resource_id
        self.boot_id = boot_id
        self.control_epoch = control_epoch
        self._seen_jti: set[str] = set()
        self._now_fn = now_fn or (lambda: int(time.time()))

    @property
    def verify_keyring_json(self) -> str:
        return self._verify_keyring_json

    def update_verify_keyring(self, verify_keyring_json: str) -> None:
        self._keyring = load_verify_keyring(verify_keyring_json)
        self._verify_keyring_json = verify_keyring_json

    def verify_request(
        self,
        *,
        token: str,
        expected_scope: AdmissionScope,
        expected_generation: str | None = None,
        generation_header_values: Sequence[str] | None = None,
        token_header_values: Sequence[str] | None = None,
    ) -> AdmissionTokenClaims:
        if generation_header_values is not None or token_header_values is not None:
            parsed = parse_gpu_admission_header_values(
                list(generation_header_values or ()),
                list(token_header_values or ()),
            )
            if parsed is None:
                raise AdmissionTokenError("managed lifecycle headers are required")
            hdr_gen, hdr_token = parsed
            if hdr_token != token:
                raise AdmissionTokenError("token header mismatch")
            if expected_generation is not None and hdr_gen != expected_generation:
                raise AdmissionTokenError("generation header mismatch")

        claims = verify_admission_token(token, keyring=self._keyring)
        if claims.exp <= self._now_fn():
            raise AdmissionTokenError("admission token is expired")
        if claims.jti in self._seen_jti:
            raise AdmissionTokenError("admission token replay detected")
        if claims.backend_registry_id != self.backend_registry_id:
            raise AdmissionTokenError("backend_registry_id mismatch")
        if claims.gpu_resource_id != self.gpu_resource_id:
            raise AdmissionTokenError("gpu_resource_id mismatch")
        if claims.boot_id != self.boot_id:
            raise AdmissionTokenError("boot_id mismatch")
        if claims.control_epoch != self.control_epoch:
            raise AdmissionTokenError("control_epoch mismatch")
        if claims.scope is not expected_scope:
            raise AdmissionTokenError("admission scope mismatch")
        if expected_generation is not None and claims.generation != expected_generation:
            raise AdmissionTokenError("generation mismatch")
        self._seen_jti.add(claims.jti)
        return claims


@dataclass(frozen=True)
class QualificationTargetIdentity:
    carrier: str
    backend_name: str
    node_id: str
    verified_host: str
    trust_source: str
    backend_registry_id: str
    gpu_resource_id: str
    boot_id: str
    control_epoch: str
    physical_uuid: str
    partition_id: str | None
    logical_device_mapping: str
    total_memory_mb: int
    driver_version: str
    runtime_version: str
    visible_device_count: int
    artifact_sha256: str
    runtime_fingerprint_sha256: str
    runtime_versions: dict[str, str]
    pool_topology: dict[str, Any]
    artifacts: list[dict[str, Any]]


@dataclass(frozen=True)
class CycleProbeObservation:
    context_samples_mb: list[int]
    loaded_samples_mb: list[int]
    unloaded_samples_mb: list[int]
    load_ms: float
    drain_ms: float
    unload_ms: float
    active_users: int
    pools_drained: int
    tracker_sessions: int
    native_ops: int
    cuda_synchronized: bool
    unaccounted_occupancy_treated_as_free: int
    provider_or_device_gpu: bool
    real_inference: bool
    busy_unload_rejected: bool
    cancel_accounting: bool
    stale_generation_rejected: bool
    token_replay_rejected: bool
    partial_headers_rejected: bool
    idle_timer_not_substituted: bool
    final_residency: dict[str, Any]
    runtime_ephemera_clean: bool


class NonContainerQualificationAdapter(Protocol):
    def get_managed_lifecycle_capabilities(self) -> dict[str, Any]: ...

    def get_plugin_verify_keyring_json(self) -> str: ...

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
    ) -> CycleProbeObservation: ...


@dataclass(frozen=True)
class QualificationRunResult:
    report: dict[str, Any]
    report_sha256: str
    shared_gpu_unlocked: bool


class NonContainerQualificationRunner:
    """Executes automated >=2 generation GPU qualification without unlocking shared GPU."""

    def __init__(
        self,
        *,
        signer: GPUAdmissionTokenSigner,
        authoritative_verify_keyring_json: str,
        now_fn: Callable[[], int] | None = None,
    ) -> None:
        self._signer = signer
        self._authoritative_verify_keyring_json = authoritative_verify_keyring_json
        self._now_fn = now_fn or (lambda: int(time.time()))

    def _mint(
        self,
        target: QualificationTargetIdentity,
        *,
        scope: AdmissionScope,
        generation: str | None,
        ttl_seconds: int,
        owner: str | None = None,
        operation: str | None = None,
    ) -> str:
        claims = AdmissionTokenClaims(
            backend_registry_id=target.backend_registry_id,
            gpu_resource_id=target.gpu_resource_id,
            boot_id=target.boot_id,
            generation=generation,
            control_epoch=target.control_epoch,
            scope=scope,
            jti=secrets.token_hex(16),
            exp=self._now_fn() + ttl_seconds,
            owner=owner,
            operation=operation,
        )
        return self._signer.sign(claims)

    def run(
        self,
        target: QualificationTargetIdentity,
        adapter: NonContainerQualificationAdapter,
        *,
        cycles: int = 2,
    ) -> QualificationRunResult:
        if cycles < 2:
            raise QualificationError(
                "non-container GPU qualification requires at least two generations"
            )
        if target.carrier not in NON_CONTAINER_QUALIFICATION_CARRIERS:
            raise QualificationError(
                "carrier must be 'direct_d2' or 'local_process'; unverified external endpoints stay D1"
            )
        if target.trust_source not in NON_CONTAINER_TRUST_SOURCES:
            raise QualificationError(
                "self-reported or untrusted nodes cannot qualify for managed GPU"
            )

        blockers: list[dict[str, str]] = []
        checks: dict[str, bool] = {
            "managed_lifecycle_advertised": False,
            "real_inference": False,
            "provider_or_device_gpu": False,
            "busy_unload_rejected": False,
            "cancel_accounting": False,
            "stale_generation_rejected": False,
            "token_replay_rejected": False,
            "partial_headers_rejected": False,
            "full_cleanup": False,
            "cuda_sync_verified": False,
            "idle_timer_not_substituted": False,
            "signer_public_key_only": False,
        }

        try:
            canonical_managed_lifecycle_capabilities(
                adapter.get_managed_lifecycle_capabilities()
            )
            checks["managed_lifecycle_advertised"] = True
        except ValueError as exc:
            blockers.append(
                {"code": "lifecycle_capability_invalid", "message": str(exc)}
            )

        plugin_keyring_json = adapter.get_plugin_verify_keyring_json()
        try:
            keyring_digest = ensure_verify_keyring_matches_signer(
                plugin_verify_keyring_json=plugin_keyring_json,
                authoritative_verify_keyring_json=self._authoritative_verify_keyring_json,
            )
            checks["signer_public_key_only"] = True
        except (QualificationError, ValueError) as exc:
            keyring_digest = verify_keyring_sha256(
                self._authoritative_verify_keyring_json
            )
            blockers.append({"code": "verify_keyring_mismatch", "message": str(exc)})

        cycle_records: list[dict[str, Any]] = []
        final_residency: dict[str, Any] | None = None
        runtime_ephemera_clean = True

        all_real_inf = True
        all_gpu_device = True
        all_busy_rejected = True
        all_cancel = True
        all_stale = True
        all_replay = True
        all_partial = True
        all_cuda = True
        all_no_idle_timer = True

        for idx in range(1, cycles + 1):
            generation = str(idx)
            stale_gen = str(max(1, idx - 1)) if idx > 1 else "999999"
            predict_tok = self._mint(
                target,
                scope=AdmissionScope.PREDICT,
                generation=generation,
                ttl_seconds=60,
            )
            drain_tok = self._mint(
                target,
                scope=AdmissionScope.DRAIN,
                generation=generation,
                ttl_seconds=60,
                owner="qualification-runner",
                operation=f"qual-drain-{idx}",
            )
            cancel_tok = self._mint(
                target,
                scope=AdmissionScope.RESUME,
                generation=generation,
                ttl_seconds=60,
                owner="qualification-runner",
                operation=f"qual-cancel-{idx}",
            )
            unload_tok = self._mint(
                target,
                scope=AdmissionScope.UNLOAD,
                generation=generation,
                ttl_seconds=60,
                owner="qualification-runner",
                operation=f"qual-unload-{idx}",
            )
            expired_tok = self._mint(
                target,
                scope=AdmissionScope.PREDICT,
                generation=generation,
                ttl_seconds=-10,
            )
            stale_tok = self._mint(
                target,
                scope=AdmissionScope.PREDICT,
                generation=stale_gen,
                ttl_seconds=60,
            )
            obs = adapter.run_generation_cycle(
                cycle_index=idx,
                generation=generation,
                predict_token=predict_tok,
                drain_token=drain_tok,
                drain_cancel_token=cancel_tok,
                unload_token=unload_tok,
                expired_token=expired_tok,
                stale_generation_token=stale_tok,
            )
            mem = memory_cycle_evidence(
                cycle=idx,
                generation=generation,
                context_samples_mb=obs.context_samples_mb,
                loaded_samples_mb=obs.loaded_samples_mb,
                unloaded_samples_mb=obs.unloaded_samples_mb,
            )
            mem["timings_ms"] = {
                "load_ms": round(float(obs.load_ms), 3),
                "drain_ms": round(float(obs.drain_ms), 3),
                "unload_ms": round(float(obs.unload_ms), 3),
            }
            mem["observed_activity"] = {
                "active_users": obs.active_users,
                "pools_drained": obs.pools_drained,
                "tracker_sessions": obs.tracker_sessions,
                "native_ops": obs.native_ops,
                "cuda_synchronized": obs.cuda_synchronized,
                "unaccounted_occupancy_treated_as_free": obs.unaccounted_occupancy_treated_as_free,
            }
            cycle_records.append(mem)
            final_residency = obs.final_residency
            runtime_ephemera_clean = (
                runtime_ephemera_clean and obs.runtime_ephemera_clean
            )

            all_real_inf = all_real_inf and obs.real_inference
            all_gpu_device = all_gpu_device and obs.provider_or_device_gpu
            all_busy_rejected = all_busy_rejected and obs.busy_unload_rejected
            all_cancel = all_cancel and obs.cancel_accounting
            all_stale = all_stale and obs.stale_generation_rejected
            all_replay = all_replay and obs.token_replay_rejected
            all_partial = all_partial and obs.partial_headers_rejected
            all_cuda = all_cuda and obs.cuda_synchronized
            all_no_idle_timer = all_no_idle_timer and obs.idle_timer_not_substituted

            if mem["unloaded_spread_mb"] > MAX_UNLOADED_SPREAD_MB:
                blockers.append(
                    {
                        "code": "vram_spread_exceeded",
                        "message": f"cycle {idx} unloaded spread {mem['unloaded_spread_mb']} MB exceeds {MAX_UNLOADED_SPREAD_MB} MB",
                    }
                )
            if mem["working_set_recovery_ratio"] < MIN_WORKING_SET_RECOVERY_RATIO:
                blockers.append(
                    {
                        "code": "vram_recovery_insufficient",
                        "message": f"cycle {idx} recovery ratio {mem['working_set_recovery_ratio']} below {MIN_WORKING_SET_RECOVERY_RATIO}",
                    }
                )
            if obs.unaccounted_occupancy_treated_as_free != 0:
                blockers.append(
                    {
                        "code": "unaccounted_occupancy_treated_as_free",
                        "message": f"cycle {idx} treated active occupancy as free",
                    }
                )

        checks["real_inference"] = all_real_inf
        checks["provider_or_device_gpu"] = (
            all_gpu_device
            and bool(target.physical_uuid)
            and target.visible_device_count == 1
        )
        checks["busy_unload_rejected"] = all_busy_rejected
        checks["cancel_accounting"] = all_cancel
        checks["stale_generation_rejected"] = all_stale
        checks["token_replay_rejected"] = all_replay
        checks["partial_headers_rejected"] = all_partial
        checks["cuda_sync_verified"] = all_cuda
        checks["idle_timer_not_substituted"] = all_no_idle_timer
        checks["full_cleanup"] = (
            is_unloaded_residency(final_residency) and runtime_ephemera_clean
        )

        if not checks["provider_or_device_gpu"]:
            blockers.append(
                {
                    "code": "cpu_only_or_gpu_unverified",
                    "message": "CPU-only pass or missing single-GPU identity cannot qualify for managed GPU",
                }
            )
        for check_name, ok in checks.items():
            if not ok and check_name not in {
                "managed_lifecycle_advertised",
                "signer_public_key_only",
                "provider_or_device_gpu",
            }:
                blockers.append(
                    {
                        "code": f"check_failed_{check_name}",
                        "message": f"required qualification check {check_name} failed",
                    }
                )

        report: dict[str, Any] = {
            "schema_version": NON_CONTAINER_QUALIFICATION_SCHEMA_VERSION,
            "carrier": target.carrier,
            "backend_name": target.backend_name,
            "generated_at": datetime.now(timezone.utc).isoformat(),
            "passed": not blockers,
            "blockers": blockers,
            "node_identity": {
                "node_id": target.node_id,
                "verified_host": target.verified_host,
                "trust_source": target.trust_source,
            },
            "device_binding": {
                "physical_uuid": target.physical_uuid,
                "partition_id": target.partition_id,
                "logical_device_mapping": target.logical_device_mapping,
                "total_memory_mb": target.total_memory_mb,
                "driver_version": target.driver_version,
                "runtime_version": target.runtime_version,
                "visible_device_count": target.visible_device_count,
            },
            "artifact_fingerprint": {
                "artifact_sha256": target.artifact_sha256,
                "runtime_fingerprint_sha256": target.runtime_fingerprint_sha256,
                "runtime_versions": dict(target.runtime_versions),
            },
            "pool_topology": dict(target.pool_topology),
            "artifacts": list(target.artifacts),
            "boot_proof": {
                "backend_registry_id": target.backend_registry_id,
                "gpu_resource_id": target.gpu_resource_id,
                "boot_id": target.boot_id,
                "control_epoch": target.control_epoch,
                "signer_kid": self._signer.active_kid,
                "verify_keyring_sha256": keyring_digest,
            },
            "cycles": cycle_records,
            "contract_checks": checks,
            "final_residency": final_residency,
            "runtime_ephemera_clean": runtime_ephemera_clean,
        }
        validated = validate_non_container_gpu_qualification(report)
        digest = canonical_non_container_qualification_sha256(validated)
        return QualificationRunResult(
            report=validated,
            report_sha256=digest,
            shared_gpu_unlocked=False,
        )


def verify_non_container_qualification_binding(
    *,
    report: Mapping[str, Any],
    expected_report_sha256: str,
    live_carrier: str,
    live_node_id: str,
    live_verified_host: str,
    live_physical_uuid: str,
    live_partition_id: str | None,
    live_artifact_sha256: str,
    live_runtime_fingerprint_sha256: str,
    live_weight_sha256: str,
    live_boot_id: str,
    live_control_epoch: str,
    live_verify_keyring_sha256: str,
) -> dict[str, Any]:
    """Verify a passing qualification report matches the exact live backend identity."""

    validated = validate_non_container_gpu_qualification(dict(report))
    if not validated["passed"]:
        raise QualificationError("qualification report did not pass")
    actual_sha256 = canonical_non_container_qualification_sha256(validated)
    if actual_sha256 != expected_report_sha256:
        raise QualificationError("qualification report digest mismatch")

    if validated["carrier"] != live_carrier:
        raise QualificationError("qualification carrier mismatch")
    node = validated["node_identity"]
    if node["node_id"] != live_node_id or node["verified_host"] != live_verified_host:
        raise QualificationError("qualification node binding mismatch")
    device = validated["device_binding"]
    if (
        device["physical_uuid"] != live_physical_uuid
        or device["partition_id"] != live_partition_id
    ):
        raise QualificationError("qualification GPU device or partition mismatch")
    fp = validated["artifact_fingerprint"]
    if (
        fp["artifact_sha256"] != live_artifact_sha256
        or fp["runtime_fingerprint_sha256"] != live_runtime_fingerprint_sha256
    ):
        raise QualificationError("qualification artifact or runtime fingerprint drift")
    weight_digests = {
        item["sha256"] for item in validated["artifacts"] if item["kind"] == "weight"
    }
    if live_weight_sha256 not in weight_digests:
        raise QualificationError("qualification model weight digest mismatch")
    boot = validated["boot_proof"]
    if boot["boot_id"] != live_boot_id or boot["control_epoch"] != live_control_epoch:
        raise QualificationError("qualification boot_id or control_epoch mismatch")
    if boot["verify_keyring_sha256"] != live_verify_keyring_sha256:
        raise QualificationError("qualification verify keyring mismatch")
    return validated


__all__ = [
    "AdmissionTokenGate",
    "CycleProbeObservation",
    "KeyRotationPhaseResult",
    "NonContainerQualificationAdapter",
    "NonContainerQualificationRunner",
    "QualificationError",
    "QualificationRunResult",
    "QualificationTargetIdentity",
    "VerifyKeyringRotationManager",
    "ensure_verify_keyring_matches_signer",
    "verify_keyring_sha256",
    "verify_non_container_qualification_binding",
]
