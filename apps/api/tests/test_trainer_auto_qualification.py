from __future__ import annotations

from typing import Any

import pytest
from training_contract.trainer_plugin import (
    ServingCompatibilityV1,
    TrainerArchitectureV1,
    TrainerCapabilitiesV1,
)

from app.services.trainer_auto_qualification import (
    PreAuthorizedEnableGrant,
    SignedNodeQualificationReceipt,
    TrainerAutoOnboardingService,
    TrainerOnboardingError,
    TrialStepResult,
    TrialTrainEvidence,
    TrustedLocalPackageEntry,
    assert_artifact_publishable_as_project_model,
    discover_and_normalize_trainer,
    evaluate_trial_train_evidence,
    sign_node_qualification_receipt,
)
from app.services.trainer_plugins import entrypoint_digest


def _capabilities(*, with_preview: bool = False) -> TrainerCapabilitiesV1:
    return TrainerCapabilitiesV1(
        protocol_version="yoao-trainer/v1",
        framework_id="ultralytics",
        framework_version="8.4.183",
        runtime_versions={"python": "3.14.10", "ultralytics": "8.4.183"},
        supported_tasks=["detect"],
        supported_dataset_contracts=["yoao-yolo-detect/v1"],
        architectures=[
            TrainerArchitectureV1(
                id="yolo11n",
                family="yolo11",
                tasks=["detect"],
                base_asset_filename="yolo11n.pt",
                base_asset_sha256="3" * 64,
            )
        ],
        serving_compatibility=[
            ServingCompatibilityV1(
                framework="ultralytics",
                format="onnx",
            )
        ],
    )


def _manifest(
    *,
    plugin_id: str = "yoao-trainer-yolo",
    version: str = "1.2.0",
    with_preview: bool = False,
    entrypoint: list[str] | None = None,
) -> dict[str, Any]:
    caps = ["train", "evaluate", "export_weights"]
    if with_preview:
        caps.append("preview")
    return {
        "manifest_schema": "yoao-extension-manifest/v1",
        "extension_point": "trainer",
        "protocol_version": "yoao-trainer/v1",
        "plugin_id": plugin_id,
        "version": version,
        "display_name": "YOLO Trainer",
        "entrypoint": entrypoint or ["python3", "-m", "yoao_trainer_yolo"],
        "capabilities": caps,
        "resource": {"memory_mb": 4096, "cpus": 2, "pids_limit": 256},
        "extension": {
            "framework_id": "ultralytics",
            "framework_version": "8.4.183",
            "requires_gpu": False,
        },
    }


def _trial_evidence(
    *,
    operation_id: str = "op-1",
    node_id: str = "node-1",
    plugin_id: str = "yoao-trainer-yolo",
    version: str = "1.2.0",
    execution_mode: str = "container",
    artifact: str | None = "ghcr.io/yoao/trainer-yolo@sha256:" + "1" * 64,
    ep: list[str] | None = None,
    env_digest: str = "2" * 64,
    capabilities_digest: str = "",
    base_weights_sha256: str = "3" * 64,
    device_kind: str = "cpu",
    exclusive_gpu_slot_used: bool = False,
    declared_preview: bool = False,
    train_status: str = "passed",
    loaded_members: tuple[str, ...] = ("train/img_001.jpg", "val/img_002.jpg"),
    input_after: str = "4" * 64,
) -> TrialTrainEvidence:
    steps = [
        TrialStepResult("describe", "passed", 120.0),
        TrialStepResult("validate_config", "passed", 40.0),
        TrialStepResult("train", train_status, 980.0),
        TrialStepResult("cancel_cleanup", "passed", 55.0),
    ]
    if declared_preview:
        steps.append(TrialStepResult("preview", "passed", 80.0))
    return TrialTrainEvidence(
        operation_id=operation_id,
        node_id=node_id,
        plugin_id=plugin_id,
        version=version,
        execution_mode=execution_mode,
        artifact=artifact,
        entrypoint_digest=entrypoint_digest(
            ep or ["python3", "-m", "yoao_trainer_yolo"]
        ),
        env_digest=env_digest,
        capabilities_digest=capabilities_digest,
        base_weights_sha256=base_weights_sha256,
        device_kind=device_kind,
        exclusive_gpu_slot_used=exclusive_gpu_slot_used,
        fixture_sha256="5" * 64,
        expected_fixture_members=("train/img_001.jpg", "val/img_002.jpg"),
        loaded_members=loaded_members,
        input_sha256_before="4" * 64,
        input_sha256_after=input_after,
        events_jsonl_valid=True,
        result_json_valid=True,
        output_weights_sha256="6" * 64,
        checkpoint_sha256="7" * 64,
        cancel_verified=True,
        process_cleaned_up=True,
        declared_preview=declared_preview,
        steps=tuple(steps),
        trial_only=True,
    )


def test_discovery_rejects_host_paths_shell_and_self_declared_official() -> None:
    caps = _capabilities()
    pinned = "ghcr.io/yoao/trainer-yolo@sha256:" + "1" * 64

    with pytest.raises(TrainerOnboardingError, match="arbitrary host paths"):
        discover_and_normalize_trainer(
            node_id="node-1",
            execution_mode="local_process",
            source_ref="/opt/custom/trainer.sh",
            requested_source_tier="third_party",
            platform_official_catalog_refs=(),
            resolved_oci_digest_ref=None,
            oci_label_manifest=None,
            trusted_local_packages={},
            offline_describe_capabilities=caps,
            base_weights_sha256="3" * 64,
            offline_base_weights_verified=True,
            env_digest="2" * 64,
        )

    with pytest.raises(TrainerOnboardingError, match="official source_tier"):
        discover_and_normalize_trainer(
            node_id="node-1",
            execution_mode="container",
            source_ref="ghcr.io/rogue/trainer:latest",
            requested_source_tier="official",
            platform_official_catalog_refs=(),
            resolved_oci_digest_ref=pinned,
            oci_label_manifest=_manifest(),
            trusted_local_packages={},
            offline_describe_capabilities=caps,
            base_weights_sha256="3" * 64,
            offline_base_weights_verified=True,
            env_digest="2" * 64,
        )

    with pytest.raises(ValueError, match="shell interpreter"):
        discover_and_normalize_trainer(
            node_id="node-1",
            execution_mode="container",
            source_ref="ghcr.io/yoao/trainer-yolo:v1",
            requested_source_tier="third_party",
            platform_official_catalog_refs=(),
            resolved_oci_digest_ref=pinned,
            oci_label_manifest=_manifest(entrypoint=["bash", "-c", "id"]),
            trusted_local_packages={},
            offline_describe_capabilities=caps,
            base_weights_sha256="3" * 64,
            offline_base_weights_verified=True,
            env_digest="2" * 64,
        )


def test_trial_train_gates_and_trial_artifact_publish_block() -> None:
    caps_no_preview = _capabilities(with_preview=False)
    pinned = "ghcr.io/yoao/trainer-yolo@sha256:" + "1" * 64
    resolved = discover_and_normalize_trainer(
        node_id="node-1",
        execution_mode="container",
        source_ref="ghcr.io/yoao/trainer-yolo:1.2.0",
        requested_source_tier="official",
        platform_official_catalog_refs=(pinned,),
        resolved_oci_digest_ref=pinned,
        oci_label_manifest=_manifest(with_preview=False),
        trusted_local_packages={},
        offline_describe_capabilities=caps_no_preview,
        base_weights_sha256="3" * 64,
        offline_base_weights_verified=True,
        env_digest="2" * 64,
    )

    train_fail = evaluate_trial_train_evidence(
        _trial_evidence(
            capabilities_digest=resolved.capabilities_digest, train_status="failed"
        ),
        offline_base_weights_verified=True,
    )
    assert train_fail["passed"] is False
    assert "step_not_passed:train:failed" in train_fail["failures"]

    skipped_fail = evaluate_trial_train_evidence(
        _trial_evidence(
            capabilities_digest=resolved.capabilities_digest, train_status="skipped"
        ),
        offline_base_weights_verified=True,
    )
    assert skipped_fail["passed"] is False

    bad_members = evaluate_trial_train_evidence(
        _trial_evidence(
            capabilities_digest=resolved.capabilities_digest,
            loaded_members=("train/fake_999.jpg",),
        ),
        offline_base_weights_verified=True,
    )
    assert bad_members["passed"] is False
    assert "native_loaded_members_mismatch" in bad_members["failures"]

    missing_weights = evaluate_trial_train_evidence(
        _trial_evidence(capabilities_digest=resolved.capabilities_digest),
        offline_base_weights_verified=False,
    )
    assert missing_weights["passed"] is False
    assert "offline_base_weights_missing_or_unverified" in missing_weights["failures"]

    mutated_input = evaluate_trial_train_evidence(
        _trial_evidence(
            capabilities_digest=resolved.capabilities_digest, input_after="f" * 64
        ),
        offline_base_weights_verified=True,
    )
    assert mutated_input["passed"] is False
    assert "trial_inputs_mutated" in mutated_input["failures"]

    gpu_no_slot = evaluate_trial_train_evidence(
        _trial_evidence(
            capabilities_digest=resolved.capabilities_digest,
            device_kind="cuda",
            exclusive_gpu_slot_used=False,
        ),
        offline_base_weights_verified=True,
        g16_shared_gpu_enabled=False,
    )
    assert gpu_no_slot["passed"] is False
    assert "gpu_trial_requires_exclusive_slot_until_g16" in gpu_no_slot["failures"]

    cpu_ok = evaluate_trial_train_evidence(
        _trial_evidence(capabilities_digest=resolved.capabilities_digest),
        offline_base_weights_verified=True,
    )
    assert cpu_ok["passed"] is True
    assert cpu_ok["qualified_devices"] == ["cpu"]

    with pytest.raises(TrainerOnboardingError, match="trial-train"):
        assert_artifact_publishable_as_project_model(
            {"trial_only": True, "sha256": cpu_ok["output_weights_sha256"]}
        )


def test_strict_vs_lan_onboarding_receipt_security_uniqueness_and_drift() -> None:
    node_secret = b"trusted-node-1-secret-material-32b"
    pinned = "ghcr.io/yoao/trainer-yolo@sha256:" + "1" * 64
    caps = _capabilities(with_preview=True)
    resolved = discover_and_normalize_trainer(
        node_id="node-1",
        execution_mode="container",
        source_ref="ghcr.io/yoao/trainer-yolo:1.2.0",
        requested_source_tier="official",
        platform_official_catalog_refs=(pinned,),
        resolved_oci_digest_ref=pinned,
        oci_label_manifest=_manifest(with_preview=True),
        trusted_local_packages={},
        offline_describe_capabilities=caps,
        base_weights_sha256="3" * 64,
        offline_base_weights_verified=True,
        env_digest="2" * 64,
    )

    strict_svc = TrainerAutoOnboardingService(
        security_profile="strict",
        trusted_node_secrets={"node-1": node_secret},
    )
    rec = strict_svc.register_discovered(
        resolved, source_tier="official", operation_id="op-reg-1"
    )
    same = strict_svc.register_discovered(
        resolved, source_tier="official", operation_id="op-reg-2"
    )
    assert same is rec

    report = evaluate_trial_train_evidence(
        _trial_evidence(
            operation_id="op-qual-1",
            capabilities_digest=resolved.capabilities_digest,
            declared_preview=True,
            device_kind="cpu",
        ),
        offline_base_weights_verified=True,
    )
    forged_browser = SignedNodeQualificationReceipt(
        evidence=report,
        report_sha256="0" * 64,
        node_id="node-1",
        node_signature="deadbeef",
    )
    with pytest.raises(TrainerOnboardingError, match="SHA-256"):
        strict_svc.submit_qualification_receipt(
            plugin_id=rec.plugin_id,
            expected_revision=rec.revision,
            receipt=forged_browser,
        )

    wrong_sig = SignedNodeQualificationReceipt(
        evidence=report,
        report_sha256=sign_node_qualification_receipt(
            evidence=report, node_id="node-1", node_secret=b"wrong"
        ).report_sha256,
        node_id="node-1",
        node_signature="0" * 64,
    )
    with pytest.raises(TrainerOnboardingError, match="browser-uploaded"):
        strict_svc.submit_qualification_receipt(
            plugin_id=rec.plugin_id,
            expected_revision=rec.revision,
            receipt=wrong_sig,
        )

    valid_receipt = sign_node_qualification_receipt(
        evidence=report, node_id="node-1", node_secret=node_secret
    )
    with pytest.raises(TrainerOnboardingError, match="strict"):
        strict_svc.submit_qualification_receipt(
            plugin_id=rec.plugin_id,
            expected_revision=rec.revision,
            receipt=valid_receipt,
            auto_enable=True,
        )
    assert rec.status == "qualified"

    with pytest.raises(TrainerOnboardingError, match="replay"):
        strict_svc.submit_qualification_receipt(
            plugin_id=rec.plugin_id,
            expected_revision=rec.revision,
            receipt=valid_receipt,
        )

    strict_svc.enable_plugin(plugin_id=rec.plugin_id, expected_revision=rec.revision)
    assert rec.status == "enabled"

    with pytest.raises(TrainerOnboardingError, match="not 'cuda'"):
        strict_svc.freeze_training_job(
            job_id="job-gpu-denied", plugin_id=rec.plugin_id, requested_device="cuda"
        )
    frozen = strict_svc.freeze_training_job(
        job_id="job-cpu-ok", plugin_id=rec.plugin_id, requested_device="cpu"
    )
    assert frozen["artifact"] == pinned

    drifted_artifact = "ghcr.io/yoao/trainer-yolo@sha256:" + "9" * 64
    strict_svc.record_drift_and_require_requalification(
        plugin_id=rec.plugin_id, new_artifact=drifted_artifact
    )
    assert rec.status == "registered"
    assert strict_svc.get_frozen_job("job-cpu-ok")["artifact"] == pinned

    lan_svc = TrainerAutoOnboardingService(
        security_profile="lan",
        trusted_node_secrets={"node-1": node_secret},
    )
    local_pkg = TrustedLocalPackageEntry(
        package_id="yoao-local-yolo-1.2.0",
        node_id="node-1",
        artifact_sha256="a" * 64,
        env_digest="b" * 64,
        entrypoint=("python3", "-m", "yoao_trainer_yolo"),
        manifest=_manifest(plugin_id="yoao-local-yolo", with_preview=False),
        approved_source_tier="official",
    )
    resolved_local = discover_and_normalize_trainer(
        node_id="node-1",
        execution_mode="local_process",
        source_ref="yoao-local-yolo-1.2.0",
        requested_source_tier="official",
        platform_official_catalog_refs=(),
        resolved_oci_digest_ref=None,
        oci_label_manifest=None,
        trusted_local_packages={"yoao-local-yolo-1.2.0": local_pkg},
        offline_describe_capabilities=_capabilities(with_preview=False),
        base_weights_sha256="3" * 64,
        offline_base_weights_verified=True,
        env_digest="b" * 64,
    )
    local_rec = lan_svc.register_discovered(
        resolved_local, source_tier="official", operation_id="op-local-1"
    )
    grant = PreAuthorizedEnableGrant(
        grant_id="grant-1",
        node_id="node-1",
        plugin_id="yoao-local-yolo",
        version="1.2.0",
        artifact_or_entrypoint_digest=local_rec.entrypoint_digest,
        capabilities_digest=local_rec.capabilities_digest,
    )
    lan_svc.add_preauth_grant(grant)
    local_report = evaluate_trial_train_evidence(
        _trial_evidence(
            operation_id="op-local-qual",
            plugin_id="yoao-local-yolo",
            execution_mode="local_process",
            artifact=None,
            env_digest="b" * 64,
            capabilities_digest=resolved_local.capabilities_digest,
            declared_preview=False,
            device_kind="cuda",
            exclusive_gpu_slot_used=True,
        ),
        offline_base_weights_verified=True,
    )
    local_receipt = sign_node_qualification_receipt(
        evidence=local_report, node_id="node-1", node_secret=node_secret
    )
    enabled_local = lan_svc.submit_qualification_receipt(
        plugin_id="yoao-local-yolo",
        expected_revision=local_rec.revision,
        receipt=local_receipt,
        auto_enable=True,
        preauth_grant_id="grant-1",
    )
    assert enabled_local.status == "enabled"
    assert "cuda" in enabled_local.qualified_devices

    candidate = discover_and_normalize_trainer(
        node_id="node-1",
        execution_mode="container",
        source_ref="ghcr.io/yoao/trainer-yolo:1.3.0",
        requested_source_tier="official",
        platform_official_catalog_refs=(pinned,),
        resolved_oci_digest_ref=pinned,
        oci_label_manifest=_manifest(plugin_id="yoao-trainer-yolo-v2", version="1.3.0"),
        trusted_local_packages={},
        offline_describe_capabilities=_capabilities(with_preview=False),
        base_weights_sha256="3" * 64,
        offline_base_weights_verified=True,
        env_digest="2" * 64,
    )
    cand_rec = lan_svc.register_discovered(
        candidate, source_tier="official", operation_id="op-cand"
    )
    cand_report = evaluate_trial_train_evidence(
        _trial_evidence(
            operation_id="op-cand-qual",
            plugin_id="yoao-trainer-yolo-v2",
            version="1.3.0",
            capabilities_digest=candidate.capabilities_digest,
        ),
        offline_base_weights_verified=True,
    )
    lan_svc.submit_qualification_receipt(
        plugin_id=cand_rec.plugin_id,
        expected_revision=cand_rec.revision,
        receipt=sign_node_qualification_receipt(
            evidence=cand_report, node_id="node-1", node_secret=node_secret
        ),
    )
    with pytest.raises(TrainerOnboardingError, match="retire it first"):
        lan_svc.enable_plugin(
            plugin_id=cand_rec.plugin_id, expected_revision=cand_rec.revision
        )
    lan_svc.retire_plugin(
        plugin_id=enabled_local.plugin_id, expected_revision=enabled_local.revision
    )
    lan_svc.enable_plugin(
        plugin_id=cand_rec.plugin_id, expected_revision=cand_rec.revision
    )
    assert cand_rec.status == "enabled"
