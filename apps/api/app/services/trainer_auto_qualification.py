"""Zero-manual-JSON trainer onboarding, isolated trial-train qualification, and receipt verification."""

from __future__ import annotations

from dataclasses import dataclass, field
from datetime import datetime, timezone
import hashlib
import hmac
import json
from typing import Any, Literal, Mapping, Sequence

from training_contract.trainer_plugin import (
    TrainerCapabilitiesV1,
    canonical_json_digest,
)

from app.schemas.trainer_plugin import (
    RegisterTrainerPluginRequest,
)
from app.services.trainer_plugins import (
    entrypoint_digest,
    validate_entrypoint,
    validate_registration_payload,
)


StepStatus = Literal["passed", "failed", "skipped", "blocked", "timeout"]
SecurityProfile = Literal["strict", "lan"]
ExecutionMode = Literal["container", "local_process"]
DeviceKind = Literal["cpu", "cuda"]


class TrainerOnboardingError(ValueError):
    """Raised when trainer discovery, trial-train qualification, or state transition fails."""

    def __init__(
        self, message: str, *, code: str = "trainer_onboarding_failed"
    ) -> None:
        super().__init__(message)
        self.code = code


@dataclass(frozen=True)
class TrustedLocalPackageEntry:
    """Node-listed trusted local trainer package (never an arbitrary host path)."""

    package_id: str
    node_id: str
    artifact_sha256: str
    env_digest: str
    entrypoint: tuple[str, ...]
    manifest: Mapping[str, Any]
    approved_source_tier: Literal["official", "third_party"] = "third_party"


@dataclass(frozen=True)
class ResolvedTrainerArtifact:
    node_id: str
    execution_mode: ExecutionMode
    source_ref: str
    pinned_artifact: str | None
    entrypoint: tuple[str, ...]
    env_digest: str
    manifest: dict[str, Any]
    capabilities_snapshot: TrainerCapabilitiesV1
    capabilities_digest: str
    base_weights_sha256: str
    offline_base_weights_verified: bool
    provenance: dict[str, Any]


@dataclass(frozen=True)
class TrialStepResult:
    step: Literal["describe", "validate_config", "train", "preview", "cancel_cleanup"]
    status: StepStatus
    duration_ms: float
    detail: str = ""


@dataclass(frozen=True)
class TrialTrainEvidence:
    operation_id: str
    node_id: str
    plugin_id: str
    version: str
    execution_mode: ExecutionMode
    artifact: str | None
    entrypoint_digest: str
    env_digest: str
    capabilities_digest: str
    base_weights_sha256: str
    device_kind: DeviceKind
    exclusive_gpu_slot_used: bool
    fixture_sha256: str
    expected_fixture_members: tuple[str, ...]
    loaded_members: tuple[str, ...]
    input_sha256_before: str
    input_sha256_after: str
    events_jsonl_valid: bool
    result_json_valid: bool
    output_weights_sha256: str
    checkpoint_sha256: str
    cancel_verified: bool
    process_cleaned_up: bool
    declared_preview: bool
    steps: tuple[TrialStepResult, ...]
    trial_only: bool = True
    generated_at: str = field(
        default_factory=lambda: datetime.now(timezone.utc).isoformat()
    )


@dataclass(frozen=True)
class SignedNodeQualificationReceipt:
    evidence: dict[str, Any]
    report_sha256: str
    node_id: str
    node_signature: str


@dataclass(frozen=True)
class PreAuthorizedEnableGrant:
    grant_id: str
    node_id: str
    plugin_id: str
    version: str
    artifact_or_entrypoint_digest: str
    capabilities_digest: str
    revoked: bool = False


@dataclass
class ManagedTrainerRecord:
    plugin_id: str
    version: str
    framework_id: str
    execution_mode: ExecutionMode
    source_tier: Literal["official", "third_party"]
    node_id: str
    artifact: str | None
    entrypoint: tuple[str, ...]
    entrypoint_digest: str
    env_digest: str
    capabilities_digest: str
    capabilities: tuple[str, ...]
    base_weights_sha256: str
    status: Literal["registered", "qualified", "enabled", "disabled", "retired"] = (
        "registered"
    )
    revision: int = 1
    qualified_devices: frozenset[DeviceKind] = frozenset()
    qualification_report_sha256: str | None = None
    last_operation_id: str | None = None
    verified_steps: set[str] = field(default_factory=set)
    last_failure_reason: str | None = None


def _canonical_bytes(payload: Mapping[str, Any]) -> bytes:
    return json.dumps(
        payload,
        sort_keys=True,
        separators=(",", ":"),
        ensure_ascii=True,
        allow_nan=False,
    ).encode("utf-8")


def sign_node_qualification_receipt(
    *,
    evidence: Mapping[str, Any],
    node_id: str,
    node_secret: bytes,
) -> SignedNodeQualificationReceipt:
    report_sha256 = canonical_json_digest(dict(evidence))
    mac = hmac.new(
        node_secret,
        f"{node_id}:{report_sha256}".encode("utf-8"),
        hashlib.sha256,
    ).hexdigest()
    return SignedNodeQualificationReceipt(
        evidence=dict(evidence),
        report_sha256=report_sha256,
        node_id=node_id,
        node_signature=mac,
    )


def verify_node_qualification_receipt(
    receipt: SignedNodeQualificationReceipt,
    *,
    trusted_node_secrets: Mapping[str, bytes],
) -> str:
    secret = trusted_node_secrets.get(receipt.node_id)
    if secret is None:
        raise TrainerOnboardingError(
            f"untrusted or unknown node_id {receipt.node_id!r}",
            code="untrusted_node",
        )
    computed_sha256 = canonical_json_digest(receipt.evidence)
    if computed_sha256 != receipt.report_sha256:
        raise TrainerOnboardingError(
            "qualification report SHA-256 does not match canonical payload",
            code="report_digest_mismatch",
        )
    expected_mac = hmac.new(
        secret,
        f"{receipt.node_id}:{computed_sha256}".encode("utf-8"),
        hashlib.sha256,
    ).hexdigest()
    if not hmac.compare_digest(expected_mac, receipt.node_signature):
        raise TrainerOnboardingError(
            "invalid node receipt signature; browser-uploaded passed=true cannot elevate qualification",
            code="invalid_node_signature",
        )
    return computed_sha256


def assert_artifact_publishable_as_project_model(
    artifact_metadata: Mapping[str, Any],
) -> None:
    """Reject trial-train outputs from ever being published as project models."""

    if artifact_metadata.get("trial_only") is True or (
        artifact_metadata.get("origin") == "trainer_qualification_trial"
    ):
        raise TrainerOnboardingError(
            "trial-train qualification artifacts cannot be published as project models",
            code="trial_artifact_publish_forbidden",
        )


def _require_sha256_hex(value: object, name: str) -> str:
    if (
        not isinstance(value, str)
        or len(value) != 64
        or any(ch not in "0123456789abcdef" for ch in value)
    ):
        raise TrainerOnboardingError(
            f"{name} must be a 64-character lowercase SHA-256 hex string",
            code="invalid_digest",
        )
    return value


def discover_and_normalize_trainer(
    *,
    node_id: str,
    execution_mode: ExecutionMode,
    source_ref: str,
    requested_source_tier: Literal["official", "third_party"],
    platform_official_catalog_refs: Sequence[str],
    resolved_oci_digest_ref: str | None,
    oci_label_manifest: Mapping[str, Any] | None,
    trusted_local_packages: Mapping[str, TrustedLocalPackageEntry],
    offline_describe_capabilities: TrainerCapabilitiesV1,
    base_weights_sha256: str,
    offline_base_weights_verified: bool,
    env_digest: str,
) -> ResolvedTrainerArtifact:
    """Resolve and normalize a trainer artifact from OCI or node-listed local package."""

    if ".." in source_ref or source_ref.startswith(("/", "~", "./")):
        raise TrainerOnboardingError(
            "arbitrary host paths are forbidden; use OCI reference or node-listed package_id",
            code="arbitrary_host_path_forbidden",
        )

    _require_sha256_hex(base_weights_sha256, "base_weights_sha256")
    _require_sha256_hex(env_digest, "env_digest")

    if execution_mode == "container":
        if not resolved_oci_digest_ref or "@sha256:" not in resolved_oci_digest_ref:
            raise TrainerOnboardingError(
                "container trainer must be resolved to a pinned @sha256:... digest",
                code="unpinned_container_image",
            )
        if not isinstance(oci_label_manifest, Mapping):
            raise TrainerOnboardingError(
                "container trainer manifest must be extracted from OCI image label",
                code="missing_oci_manifest",
            )
        manifest_raw = dict(oci_label_manifest)
        pinned_artifact: str | None = resolved_oci_digest_ref
        effective_env_digest = env_digest
        if (
            requested_source_tier == "official"
            and resolved_oci_digest_ref not in platform_official_catalog_refs
        ):
            raise TrainerOnboardingError(
                "cannot self-declare official source_tier for an uncatalogued image",
                code="self_declared_official_forbidden",
            )
    else:
        entry = trusted_local_packages.get(source_ref)
        if entry is None or entry.node_id != node_id:
            raise TrainerOnboardingError(
                "local_process trainer must reference a node-listed trusted package_id",
                code="unlisted_local_package",
            )
        if (
            requested_source_tier == "official"
            and entry.approved_source_tier != "official"
        ):
            raise TrainerOnboardingError(
                "cannot self-declare official source_tier for a non-official local package",
                code="self_declared_official_forbidden",
            )
        manifest_raw = dict(entry.manifest)
        manifest_raw["entrypoint"] = list(entry.entrypoint)
        pinned_artifact = None
        effective_env_digest = entry.env_digest

    if "source_tier" in manifest_raw:
        raise TrainerOnboardingError(
            "trainer manifest must not self-declare source_tier",
            code="manifest_source_tier_forbidden",
        )

    validate_entrypoint(manifest_raw.get("entrypoint"))
    body = RegisterTrainerPluginRequest(
        source_tier=requested_source_tier,
        execution_mode=execution_mode,
        artifact=pinned_artifact,
        manifest=manifest_raw,
        capabilities_snapshot=offline_describe_capabilities,
    )
    normalized = validate_registration_payload(body)

    return ResolvedTrainerArtifact(
        node_id=node_id,
        execution_mode=execution_mode,
        source_ref=source_ref,
        pinned_artifact=normalized["artifact"],
        entrypoint=tuple(normalized["entrypoint"]),
        env_digest=effective_env_digest,
        manifest=normalized["manifest"],
        capabilities_snapshot=offline_describe_capabilities,
        capabilities_digest=normalized["capabilities_digest"],
        base_weights_sha256=base_weights_sha256,
        offline_base_weights_verified=offline_base_weights_verified,
        provenance={
            "source_ref": source_ref,
            "pinned_artifact": normalized["artifact"],
            "manifest_source": (
                "oci_label"
                if execution_mode == "container"
                else "trusted_local_package"
            ),
            "describe_mode": "offline_network_none",
            "capabilities_digest": normalized["capabilities_digest"],
        },
    )


def evaluate_trial_train_evidence(
    evidence: TrialTrainEvidence,
    *,
    offline_base_weights_verified: bool,
    g16_shared_gpu_enabled: bool = False,
) -> dict[str, Any]:
    """Evaluate isolated trial-train execution evidence into a canonical qualification report."""

    failures: list[str] = []
    if not offline_base_weights_verified:
        failures.append("offline_base_weights_missing_or_unverified")

    _require_sha256_hex(evidence.base_weights_sha256, "base_weights_sha256")
    _require_sha256_hex(evidence.fixture_sha256, "fixture_sha256")
    _require_sha256_hex(evidence.input_sha256_before, "input_sha256_before")
    _require_sha256_hex(evidence.input_sha256_after, "input_sha256_after")
    _require_sha256_hex(evidence.env_digest, "env_digest")

    if evidence.input_sha256_before != evidence.input_sha256_after:
        failures.append("trial_inputs_mutated")

    if not evidence.expected_fixture_members or set(evidence.loaded_members) != set(
        evidence.expected_fixture_members
    ):
        failures.append("native_loaded_members_mismatch")

    if not evidence.events_jsonl_valid:
        failures.append("events_jsonl_invalid")
    if not evidence.result_json_valid:
        failures.append("result_json_invalid")
    if not evidence.output_weights_sha256 or len(evidence.output_weights_sha256) != 64:
        failures.append("output_weights_sha256_missing")
    if not evidence.checkpoint_sha256 or len(evidence.checkpoint_sha256) != 64:
        failures.append("checkpoint_sha256_missing")
    if not evidence.cancel_verified or not evidence.process_cleaned_up:
        failures.append("cancel_or_process_cleanup_failed")
    if not evidence.trial_only:
        failures.append("trial_only_isolation_flag_missing")

    required_steps = {"describe", "validate_config", "train", "cancel_cleanup"}
    if evidence.declared_preview:
        required_steps.add("preview")

    step_map = {s.step: s for s in evidence.steps}
    for req in sorted(required_steps):
        res = step_map.get(req)
        if res is None:
            failures.append(f"missing_step:{req}")
        elif res.status != "passed":
            failures.append(f"step_not_passed:{req}:{res.status}")

    if not evidence.declared_preview and "preview" in step_map:
        failures.append("undeclared_preview_fabricated")

    if (
        evidence.device_kind == "cuda"
        and not evidence.exclusive_gpu_slot_used
        and not g16_shared_gpu_enabled
    ):
        failures.append("gpu_trial_requires_exclusive_slot_until_g16")

    passed = not failures
    qualified_devices = [evidence.device_kind] if passed else []

    return {
        "schema_version": "yoao-trainer-qualification/v2",
        "operation_id": evidence.operation_id,
        "node_id": evidence.node_id,
        "plugin_id": evidence.plugin_id,
        "version": evidence.version,
        "execution_mode": evidence.execution_mode,
        "artifact": evidence.artifact,
        "entrypoint_digest": evidence.entrypoint_digest,
        "env_digest": evidence.env_digest,
        "capabilities_digest": evidence.capabilities_digest,
        "base_weights_sha256": evidence.base_weights_sha256,
        "device_kind": evidence.device_kind,
        "qualified_devices": qualified_devices,
        "fixture_sha256": evidence.fixture_sha256,
        "loaded_members": sorted(evidence.loaded_members),
        "output_weights_sha256": evidence.output_weights_sha256,
        "checkpoint_sha256": evidence.checkpoint_sha256,
        "trial_only": True,
        "passed": passed,
        "failures": failures,
        "steps": [
            {
                "step": s.step,
                "status": s.status,
                "duration_ms": round(float(s.duration_ms), 3),
                "detail": s.detail,
            }
            for s in evidence.steps
        ],
        "generated_at": evidence.generated_at,
    }


class TrainerAutoOnboardingService:
    """Manages zero-manual-JSON registration, trial-train verification, uniqueness, and profile-gated enable."""

    def __init__(
        self,
        *,
        security_profile: SecurityProfile,
        trusted_node_secrets: Mapping[str, bytes],
    ) -> None:
        if security_profile not in ("strict", "lan"):
            raise ValueError("security_profile must be 'strict' or 'lan'")
        self._profile = security_profile
        self._node_secrets = dict(trusted_node_secrets)
        self._records: dict[str, ManagedTrainerRecord] = {}
        self._seen_receipts: set[tuple[str, str]] = set()
        self._grants: dict[str, PreAuthorizedEnableGrant] = {}
        self._frozen_jobs: dict[str, dict[str, Any]] = {}

    def add_preauth_grant(self, grant: PreAuthorizedEnableGrant) -> None:
        self._grants[grant.grant_id] = grant

    def revoke_preauth_grant(self, grant_id: str) -> None:
        existing = self._grants.get(grant_id)
        if existing is not None:
            self._grants[grant_id] = PreAuthorizedEnableGrant(
                grant_id=existing.grant_id,
                node_id=existing.node_id,
                plugin_id=existing.plugin_id,
                version=existing.version,
                artifact_or_entrypoint_digest=existing.artifact_or_entrypoint_digest,
                capabilities_digest=existing.capabilities_digest,
                revoked=True,
            )

    def _identity_digest(self, record: ManagedTrainerRecord) -> str:
        return (
            record.artifact
            if record.execution_mode == "container" and record.artifact
            else record.entrypoint_digest
        )

    def register_discovered(
        self,
        resolved: ResolvedTrainerArtifact,
        *,
        source_tier: Literal["official", "third_party"],
        operation_id: str,
    ) -> ManagedTrainerRecord:
        plugin_id = str(resolved.manifest["plugin_id"])
        version = str(resolved.manifest["version"])
        framework_id = resolved.capabilities_snapshot.framework_id
        ep_digest = entrypoint_digest(list(resolved.entrypoint))
        capabilities = tuple(resolved.manifest["capabilities"])

        existing = self._records.get(plugin_id)
        if existing is not None:
            same_intent = (
                existing.version == version
                and existing.execution_mode == resolved.execution_mode
                and existing.artifact == resolved.pinned_artifact
                and existing.entrypoint_digest == ep_digest
                and existing.capabilities_digest == resolved.capabilities_digest
                and existing.env_digest == resolved.env_digest
                and existing.base_weights_sha256 == resolved.base_weights_sha256
            )
            if same_intent:
                return existing
            raise TrainerOnboardingError(
                f"plugin_id {plugin_id!r} already exists with a different artifact or digest; refusing overwrite",
                code="plugin_id_conflict",
            )

        record = ManagedTrainerRecord(
            plugin_id=plugin_id,
            version=version,
            framework_id=framework_id,
            execution_mode=resolved.execution_mode,
            source_tier=source_tier,
            node_id=resolved.node_id,
            artifact=resolved.pinned_artifact,
            entrypoint=resolved.entrypoint,
            entrypoint_digest=ep_digest,
            env_digest=resolved.env_digest,
            capabilities_digest=resolved.capabilities_digest,
            capabilities=capabilities,
            base_weights_sha256=resolved.base_weights_sha256,
            last_operation_id=operation_id,
            verified_steps={"describe"},
        )
        self._records[plugin_id] = record
        return record

    def submit_qualification_receipt(
        self,
        *,
        plugin_id: str,
        expected_revision: int,
        receipt: SignedNodeQualificationReceipt,
        auto_enable: bool = False,
        preauth_grant_id: str | None = None,
    ) -> ManagedTrainerRecord:
        record = self._records.get(plugin_id)
        if record is None:
            raise TrainerOnboardingError("trainer plugin not found", code="not_found")
        if record.revision != expected_revision:
            raise TrainerOnboardingError(
                f"revision mismatch: expected {expected_revision}, actual {record.revision}",
                code="revision_conflict",
            )

        computed_sha256 = verify_node_qualification_receipt(
            receipt, trusted_node_secrets=self._node_secrets
        )
        ev = receipt.evidence
        op_id = str(ev.get("operation_id") or "")
        replay_key = (receipt.node_id, f"{op_id}:{computed_sha256}")
        if replay_key in self._seen_receipts:
            raise TrainerOnboardingError(
                "qualification receipt replay rejected",
                code="receipt_replay",
            )

        if (
            ev.get("plugin_id") != record.plugin_id
            or ev.get("version") != record.version
        ):
            raise TrainerOnboardingError(
                "receipt plugin_id or version mismatch", code="identity_mismatch"
            )
        if ev.get("node_id") != record.node_id or receipt.node_id != record.node_id:
            raise TrainerOnboardingError(
                "receipt node_id does not match registered node", code="node_mismatch"
            )
        if ev.get("execution_mode") != record.execution_mode:
            raise TrainerOnboardingError(
                "receipt execution_mode mismatch", code="mode_mismatch"
            )
        if record.execution_mode == "container":
            if ev.get("artifact") != record.artifact:
                raise TrainerOnboardingError(
                    "receipt artifact mismatch (tag moved or artifact drift)",
                    code="artifact_mismatch",
                )
        else:
            if (
                ev.get("entrypoint_digest") != record.entrypoint_digest
                or ev.get("env_digest") != record.env_digest
            ):
                raise TrainerOnboardingError(
                    "receipt entrypoint or env digest mismatch",
                    code="entrypoint_or_env_mismatch",
                )
        if ev.get("capabilities_digest") != record.capabilities_digest:
            raise TrainerOnboardingError(
                "receipt capabilities_digest mismatch", code="capabilities_mismatch"
            )
        if ev.get("base_weights_sha256") != record.base_weights_sha256:
            raise TrainerOnboardingError(
                "receipt base_weights_sha256 mismatch", code="base_weights_mismatch"
            )

        for step_entry in ev.get("steps", []):
            if step_entry.get("status") == "passed" and isinstance(
                step_entry.get("step"), str
            ):
                record.verified_steps.add(step_entry["step"])

        if ev.get("passed") is not True:
            failures = ev.get("failures") or ["trial_train_failed"]
            record.last_failure_reason = "; ".join(str(x) for x in failures)
            raise TrainerOnboardingError(
                f"trial-train qualification did not pass: {record.last_failure_reason}",
                code="trial_failed",
            )

        devices = set(ev.get("qualified_devices") or [])
        if not devices or not devices.issubset({"cpu", "cuda"}):
            raise TrainerOnboardingError(
                "qualification receipt must declare valid qualified_devices",
                code="invalid_qualified_devices",
            )
        if ev.get("device_kind") == "cpu" and "cuda" in devices:
            raise TrainerOnboardingError(
                "CPU-only trial pass cannot grant CUDA GPU qualification",
                code="cpu_cannot_grant_gpu",
            )

        self._seen_receipts.add(replay_key)
        record.qualified_devices = frozenset(devices)
        record.qualification_report_sha256 = computed_sha256
        record.status = "qualified"
        record.revision += 1
        record.last_failure_reason = None

        if auto_enable:
            if self._profile == "strict":
                raise TrainerOnboardingError(
                    "auto_enable is forbidden under PLUGIN_SECURITY_PROFILE=strict; super-admin must explicitly enable",
                    code="strict_requires_explicit_enable",
                )
            if not preauth_grant_id or preauth_grant_id not in self._grants:
                raise TrainerOnboardingError(
                    "lan auto_enable requires a matching pre-authorization grant",
                    code="missing_preauth_grant",
                )
            grant = self._grants[preauth_grant_id]
            if grant.revoked:
                raise TrainerOnboardingError(
                    "pre-authorization grant has been revoked",
                    code="preauth_revoked",
                )
            expected_id = self._identity_digest(record)
            if (
                grant.node_id != record.node_id
                or grant.plugin_id != record.plugin_id
                or grant.version != record.version
                or grant.artifact_or_entrypoint_digest != expected_id
                or grant.capabilities_digest != record.capabilities_digest
            ):
                raise TrainerOnboardingError(
                    "pre-authorization grant identity does not match verified trainer",
                    code="preauth_identity_mismatch",
                )
            return self.enable_plugin(
                plugin_id=plugin_id, expected_revision=record.revision
            )

        return record

    def _assert_unique_active_framework(self, candidate: ManagedTrainerRecord) -> None:
        for other in self._records.values():
            if other.plugin_id == candidate.plugin_id:
                continue
            if (
                other.framework_id == candidate.framework_id
                and other.status != "retired"
            ):
                raise TrainerOnboardingError(
                    f"active framework_id {candidate.framework_id!r} is already owned by non-retired plugin {other.plugin_id!r}; retire it first",
                    code="active_framework_conflict",
                )

    def enable_plugin(
        self, *, plugin_id: str, expected_revision: int
    ) -> ManagedTrainerRecord:
        record = self._records.get(plugin_id)
        if record is None:
            raise TrainerOnboardingError("trainer plugin not found", code="not_found")
        if record.revision != expected_revision:
            raise TrainerOnboardingError("revision mismatch", code="revision_conflict")
        if record.status not in ("qualified", "disabled"):
            raise TrainerOnboardingError(
                f"cannot enable trainer from status {record.status!r}",
                code="invalid_status_transition",
            )
        if not record.qualification_report_sha256 or not record.qualified_devices:
            raise TrainerOnboardingError(
                "trainer must have valid qualification before enabling",
                code="unqualified_trainer",
            )
        self._assert_unique_active_framework(record)
        record.status = "enabled"
        record.revision += 1
        return record

    def retire_plugin(
        self, *, plugin_id: str, expected_revision: int
    ) -> ManagedTrainerRecord:
        record = self._records.get(plugin_id)
        if record is None:
            raise TrainerOnboardingError("trainer plugin not found", code="not_found")
        if record.revision != expected_revision:
            raise TrainerOnboardingError("revision mismatch", code="revision_conflict")
        record.status = "retired"
        record.revision += 1
        return record

    def record_drift_and_require_requalification(
        self,
        *,
        plugin_id: str,
        new_artifact: str | None = None,
        new_base_weights_sha256: str | None = None,
    ) -> ManagedTrainerRecord:
        record = self._records.get(plugin_id)
        if record is None:
            raise TrainerOnboardingError("trainer plugin not found", code="not_found")
        drifted = False
        if new_artifact is not None and new_artifact != record.artifact:
            record.artifact = new_artifact
            drifted = True
        if (
            new_base_weights_sha256 is not None
            and new_base_weights_sha256 != record.base_weights_sha256
        ):
            record.base_weights_sha256 = new_base_weights_sha256
            drifted = True
        if drifted:
            record.status = "registered"
            record.qualified_devices = frozenset()
            record.qualification_report_sha256 = None
            record.revision += 1
        return record

    def freeze_training_job(
        self,
        *,
        job_id: str,
        plugin_id: str,
        requested_device: DeviceKind,
    ) -> dict[str, Any]:
        record = self._records.get(plugin_id)
        if record is None or record.status != "enabled":
            raise TrainerOnboardingError(
                "training job requires an enabled, qualified trainer plugin",
                code="trainer_not_enabled",
            )
        if requested_device not in record.qualified_devices:
            raise TrainerOnboardingError(
                f"trainer {plugin_id!r} is qualified for {sorted(record.qualified_devices)}, not {requested_device!r}",
                code="device_not_qualified",
            )
        frozen = {
            "job_id": job_id,
            "plugin_id": record.plugin_id,
            "artifact": record.artifact,
            "entrypoint": list(record.entrypoint),
            "base_weights_sha256": record.base_weights_sha256,
            "device": requested_device,
        }
        self._frozen_jobs[job_id] = frozen
        return dict(frozen)

    def get_frozen_job(self, job_id: str) -> dict[str, Any]:
        return dict(self._frozen_jobs[job_id])


__all__ = [
    "DeviceKind",
    "ExecutionMode",
    "ManagedTrainerRecord",
    "PreAuthorizedEnableGrant",
    "ResolvedTrainerArtifact",
    "SecurityProfile",
    "SignedNodeQualificationReceipt",
    "StepStatus",
    "TrainerAutoOnboardingService",
    "TrainerOnboardingError",
    "TrialStepResult",
    "TrialTrainEvidence",
    "TrustedLocalPackageEntry",
    "assert_artifact_publishable_as_project_model",
    "discover_and_normalize_trainer",
    "evaluate_trial_train_evidence",
    "sign_node_qualification_receipt",
    "verify_node_qualification_receipt",
]
