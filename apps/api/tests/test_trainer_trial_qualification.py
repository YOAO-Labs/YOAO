from __future__ import annotations

from datetime import UTC, datetime
import hashlib
import json
from pathlib import Path
import sys
import threading
from unittest.mock import AsyncMock, MagicMock, patch
import uuid

from fastapi.testclient import TestClient
import pytest
from yoao.contracts.training.trainer_plugin import (
    TRAINER_PROTOCOL_VERSION,
    TrainerCapabilitiesV1,
    canonical_json_digest,
    trainer_entrypoint_digest,
)
from yoao._trainer_trial import (
    TrainerTrialCancelledError,
    TrainerTrialError,
    TrainerTrialOomError,
    run_trainer_trial_qualification,
    verify_trial_output_directory,
)

from app.api.v1 import admin_trainer_plugins as trainer_api
from app.api.v1 import plugins as plugins_api
from app.db.enums import UserRole
from app.deps import get_current_user, get_db
from app.main import app
from app.schemas.trainer_plugin import (
    QualifyTrainerPluginRequest,
    RegisterTrainerPluginRequest,
    TrainerPluginRecord,
)
from app.services.identity_contracts import IdentityActorFacts
from app.services.trainer_plugins import (
    build_verified_qualification_report,
    entrypoint_digest,
    validate_qualification_report,
    validate_registration_payload,
)
from app.services.trainer_plugins_data import TrainerPluginsPostgresData


def _write_fake_v1_trainer_script(pkg_dir: Path, mode: str) -> Path:
    script = pkg_dir / "trainer_cli.py"
    code = f"""
import hashlib, json, pathlib, sys, time
from yoao.contracts.training.input_membership import (
    contract_for,
    member_records,
    observed_members,
    receipt_for,
)
from yoao.contracts.training.trainer_plugin import (
    TRAINER_PROTOCOL_VERSION,
    TrainArtifactV1,
    TrainEventV1,
    TrainReceiptV1,
    TrainSpecV1,
    ValidateConfigResultV1,
    atomic_write_json,
    canonical_json_digest,
    write_event_jsonl,
)

cmd = sys.argv[1]
if cmd == "validate-config":
    cfg_path = pathlib.Path(sys.argv[sys.argv.index("--spec") + 1])
    cfg = json.loads(cfg_path.read_text(encoding="utf-8"))
    res = ValidateConfigResultV1(
        protocol_version=TRAINER_PROTOCOL_VERSION,
        valid=True,
        schema_id="demo-schema-v1",
        schema_digest=canonical_json_digest({{"f": cfg["framework_id"], "t": cfg["task"]}}),
        resolved_config=cfg.get("parameters", {{}}),
        effective_values=cfg.get("parameters", {{}}),
    )
    print(json.dumps(res.model_dump(mode="json")))
    sys.exit(0)

if cmd == "train":
    assert "--config" not in sys.argv and "--input" not in sys.argv
    spec_path = pathlib.Path(sys.argv[sys.argv.index("--spec") + 1])
    out_dir = pathlib.Path(sys.argv[sys.argv.index("--output") + 1])
    spec = TrainSpecV1.model_validate(json.loads(spec_path.read_text(encoding="utf-8")))
    mode = {mode!r}
    if mode == "fail_train":
        print("training diverged", file=sys.stderr)
        sys.exit(2)
    if mode == "oom":
        sys.exit(137)
    if mode == "sleep_cancel":
        time.sleep(30)
        sys.exit(0)

    dataset_dir = pathlib.Path(spec.dataset_dir)
    ds_manifest = json.loads((dataset_dir / "manifest.json").read_text(encoding="utf-8"))
    ident = json.loads((spec_path.parent / "dataset-identity.json").read_text(encoding="utf-8"))
    records = member_records(ds_manifest)
    members = {{
        "train": observed_members(records, "train", ["images/train/sample_1.png"]),
        "val": observed_members(records, "val", ["images/val/sample_2.png"]),
    }}
    trial_cfg = {{
        "adapter_revision": 3,
        "trainer_protocol": TRAINER_PROTOCOL_VERSION,
        "trial_mode": True,
        "publish_allowed": False,
        "run_purpose": "trainer_trial",
        "framework": spec.framework_id,
        "architecture_id": spec.architecture_id,
        "task": spec.task,
        "dataset_contract": spec.dataset_contract,
        "dataset_id": ident["dataset_id"],
        "dataset_sha256": ident["dataset_sha256"],
        "dataset_digest": spec.dataset_snapshot_digest,
        "validation_digest": ds_manifest["validation_digest"],
        "classes": ds_manifest["classes"],
        "parameters": spec.parameters,
        "input_contract": contract_for(ds_manifest),
    }}
    membership = receipt_for(trial_cfg, spec.run_id, spec.attempt_id, members)
    mem_path = out_dir / "input-membership.json"
    atomic_write_json(mem_path, membership)
    mem_bytes = mem_path.read_bytes()

    resumed = spec.resume_checkpoint_path is not None
    write_event_jsonl(
        out_dir / "events.jsonl",
        TrainEventV1(
            seq=1,
            kind="epoch",
            epoch=1,
            total_epochs=int(spec.parameters.get("epochs", 1)),
            metrics={{"loss": 0.25}},
            detail={{"resumed_from_checkpoint": resumed}},
        ),
    )

    if mode == "missing_weights":
        receipt = TrainReceiptV1(
            protocol_version=TRAINER_PROTOCOL_VERSION,
            status="succeeded",
            artifacts=[
                TrainArtifactV1(
                    role="input_membership",
                    filename="input-membership.json",
                    sha256=hashlib.sha256(mem_bytes).hexdigest(),
                    size_bytes=len(mem_bytes),
                )
            ],
        )
        atomic_write_json(out_dir / "result.json", receipt)
        sys.exit(0)

    w_bytes = b"trained-model-weights-v1"
    c_bytes = b"checkpoint-epoch-1"
    (out_dir / "best.pt").write_bytes(w_bytes)
    (out_dir / "checkpoint-0001.pt").write_bytes(c_bytes)
    w_sha = "0" * 64 if mode == "forged_hash" else hashlib.sha256(w_bytes).hexdigest()
    receipt = TrainReceiptV1(
        protocol_version=TRAINER_PROTOCOL_VERSION,
        status="succeeded",
        artifacts=[
            TrainArtifactV1(
                role="weights",
                filename="best.pt",
                sha256=w_sha,
                size_bytes=len(w_bytes),
            ),
            TrainArtifactV1(
                role="checkpoint",
                filename="checkpoint-0001.pt",
                sha256=hashlib.sha256(c_bytes).hexdigest(),
                size_bytes=len(c_bytes),
            ),
            TrainArtifactV1(
                role="input_membership",
                filename="input-membership.json",
                sha256=hashlib.sha256(mem_bytes).hexdigest(),
                size_bytes=len(mem_bytes),
            ),
        ],
    )
    atomic_write_json(out_dir / "result.json", receipt)
    sys.exit(0)
"""
    script.write_text(code, encoding="utf-8")
    return script


def _sample_manifest(
    plugin_id: str = "yoao.trainer.demo", version: str = "1.0.0"
) -> dict:
    return {
        "manifest_schema": "yoao-extension-manifest/v1",
        "extension_point": "trainer",
        "protocol_version": TRAINER_PROTOCOL_VERSION,
        "plugin_id": plugin_id,
        "version": version,
        "display_name": f"Demo {version}",
        "entrypoint": ["python", "-m", "demo_trainer"],
        "capabilities": ["train"],
        "resource": {"memory_mb": 1024, "cpus": 1},
        "extension": {"framework_id": "demo", "requires_gpu": False},
    }


def _sample_capabilities(version: str = "1.0.0") -> TrainerCapabilitiesV1:
    return TrainerCapabilitiesV1.model_validate(
        {
            "protocol_version": TRAINER_PROTOCOL_VERSION,
            "framework_id": "demo",
            "framework_version": version,
            "supported_tasks": ["detect"],
            "supported_dataset_contracts": ["ultralytics-bbox-1"],
            "architectures": [{"id": "demo-s", "family": "demo", "tasks": ["detect"]}],
        }
    )


def _sample_trial_evidence(ep: list[str] | None = None) -> dict:
    return {
        "protocol_version": TRAINER_PROTOCOL_VERSION,
        "validate_config_ok": True,
        "real_train_ok": True,
        "exit_code": 0,
        "events_count": 2,
        "events_sha256": hashlib.sha256(b"events").hexdigest(),
        "result_sha256": hashlib.sha256(b"result").hexdigest(),
        "weights": [
            {
                "path": "best.pt",
                "sha256": hashlib.sha256(b"w").hexdigest(),
                "size_bytes": 128,
            }
        ],
        "checkpoints": [
            {
                "path": "checkpoint-0001.pt",
                "sha256": hashlib.sha256(b"c").hexdigest(),
                "size_bytes": 64,
            }
        ],
        "loaded_members": [
            "train:00000000-0000-4000-8000-000000005b11",
            "val:00000000-0000-4000-8000-000000005b12",
        ],
        "trial_published": False,
        "network_mode": "none",
        "entrypoint_digest": entrypoint_digest(ep or ["python", "-m", "demo_trainer"]),
    }


def test_real_v1_trial_success_resume_and_failure_modes(tmp_path: Path) -> None:
    assert entrypoint_digest(["python", "-m", "demo"]) == trainer_entrypoint_digest(
        ["python", "-m", "demo"]
    )
    ok_dir = tmp_path / "ok"
    ok_dir.mkdir()
    ok_script = _write_fake_v1_trainer_script(ok_dir, "ok")
    ev = run_trainer_trial_qualification(
        execution_mode="local_process",
        entrypoint=[sys.executable, str(ok_script)],
        framework_id="demo",
        architecture="demo-s",
        task="detect",
        package_dir=ok_dir,
    )
    assert ev["protocol_version"] == TRAINER_PROTOCOL_VERSION
    assert ev["validate_config_ok"] is True
    assert ev["real_train_ok"] is True
    assert ev["exit_code"] == 0
    assert ev["events_count"] == 1
    assert ev["trial_published"] is False
    assert len(ev["weights"]) == 1
    assert len(ev["checkpoints"]) == 1
    assert len(ev["loaded_members"]) == 2
    assert ev["entrypoint_digest"] == entrypoint_digest(
        [sys.executable, str(ok_script)]
    )

    seed_ckpt = tmp_path / "seed.ckpt"
    seed_ckpt.write_bytes(b"seed-ckpt")
    resumed = run_trainer_trial_qualification(
        execution_mode="local_process",
        entrypoint=[sys.executable, str(ok_script)],
        framework_id="demo",
        architecture="demo-s",
        task="detect",
        package_dir=ok_dir,
        resume_checkpoint=seed_ckpt,
    )
    assert resumed["resumed_from_checkpoint"] is True

    fail_dir = tmp_path / "fail"
    fail_dir.mkdir()
    fail_script = _write_fake_v1_trainer_script(fail_dir, "fail_train")
    with pytest.raises(TrainerTrialError, match="真实试训失败"):
        run_trainer_trial_qualification(
            execution_mode="local_process",
            entrypoint=[sys.executable, str(fail_script)],
            framework_id="demo",
            architecture="demo-s",
            task="detect",
            package_dir=fail_dir,
        )

    forged_dir = tmp_path / "forged"
    forged_dir.mkdir()
    forged_script = _write_fake_v1_trainer_script(forged_dir, "forged_hash")
    with pytest.raises(TrainerTrialError, match="疑似伪造结果"):
        run_trainer_trial_qualification(
            execution_mode="local_process",
            entrypoint=[sys.executable, str(forged_script)],
            framework_id="demo",
            architecture="demo-s",
            task="detect",
            package_dir=forged_dir,
        )

    missing_dir = tmp_path / "missing"
    missing_dir.mkdir()
    missing_script = _write_fake_v1_trainer_script(missing_dir, "missing_weights")
    with pytest.raises(TrainerTrialError, match="未声明任何 weights"):
        run_trainer_trial_qualification(
            execution_mode="local_process",
            entrypoint=[sys.executable, str(missing_script)],
            framework_id="demo",
            architecture="demo-s",
            task="detect",
            package_dir=missing_dir,
        )

    oom_dir = tmp_path / "oom"
    oom_dir.mkdir()
    oom_script = _write_fake_v1_trainer_script(oom_dir, "oom")
    with pytest.raises(TrainerTrialOomError, match="137"):
        run_trainer_trial_qualification(
            execution_mode="local_process",
            entrypoint=[sys.executable, str(oom_script)],
            framework_id="demo",
            architecture="demo-s",
            task="detect",
            package_dir=oom_dir,
        )

    cancel_dir = tmp_path / "cancel"
    cancel_dir.mkdir()
    cancel_script = _write_fake_v1_trainer_script(cancel_dir, "sleep_cancel")
    cancel_ev = threading.Event()
    timer = threading.Timer(0.2, cancel_ev.set)
    timer.start()
    try:
        with pytest.raises(TrainerTrialCancelledError, match="已被取消"):
            run_trainer_trial_qualification(
                execution_mode="local_process",
                entrypoint=[sys.executable, str(cancel_script)],
                framework_id="demo",
                architecture="demo-s",
                task="detect",
                package_dir=cancel_dir,
                cancel_event=cancel_ev,
            )
    finally:
        timer.cancel()


def test_verify_trial_output_blocks_symlink_escape(tmp_path: Path) -> None:
    outside = tmp_path / "secret.txt"
    outside.write_text("do-not-read", encoding="utf-8")
    out_dir = tmp_path / "out"
    out_dir.mkdir()
    (out_dir / "best.pt").symlink_to(outside)
    (out_dir / "events.jsonl").write_text(
        json.dumps({"seq": 1, "kind": "epoch", "epoch": 1, "metrics": {"loss": 0.1}})
        + "\n",
        encoding="utf-8",
    )
    (out_dir / "result.json").write_text(
        json.dumps(
            {
                "protocol_version": TRAINER_PROTOCOL_VERSION,
                "status": "succeeded",
                "artifacts": [
                    {
                        "role": "weights",
                        "filename": "best.pt",
                        "sha256": hashlib.sha256(b"do-not-read").hexdigest(),
                        "size_bytes": 11,
                    }
                ],
            }
        ),
        encoding="utf-8",
    )
    with pytest.raises(TrainerTrialError, match="越界|符号链接"):
        verify_trial_output_directory(out_dir)


def test_validate_qualification_report_rejects_old_report_replay_and_spoofed_tier() -> (
    None
):
    reg_payload = validate_registration_payload(
        RegisterTrainerPluginRequest(
            manifest=_sample_manifest(),
            capabilities_snapshot=_sample_capabilities(),
            execution_mode="container",
            source_tier="official",
            artifact=f"ghcr.io/untrusted/custom-trainer@sha256:{'9' * 64}",
        ),
        enforce_catalog_source_tier=True,
    )
    assert reg_payload["source_tier"] == "third_party"

    now = datetime.now(UTC)
    record = TrainerPluginRecord(
        id=uuid.uuid4(),
        plugin_id="yoao.trainer.demo",
        framework_id="demo",
        version="2.0.0",
        display_name="Demo Trainer",
        description="demo",
        publisher="YOAO Labs",
        license="Apache-2.0",
        protocol_version="yoao-trainer/v1",
        execution_mode="local_process",
        source_tier="official",
        status="registered",
        revision=1,
        entrypoint=["python", "-m", "demo_v2"],
        capabilities=["train", "evaluate"],
        capabilities_digest="a" * 64,
        resource={"device": "cpu", "memory_mb": 1024},
        manifest={},
        capabilities_snapshot={},
        created_at=now,
        updated_at=now,
    )

    valid_report, valid_sha = build_verified_qualification_report(
        record,
        trial_evidence=_sample_trial_evidence(record.entrypoint),
    )
    validate_qualification_report(
        record,
        QualifyTrainerPluginRequest(
            expected_revision=1,
            qualification_report_sha256=valid_sha,
            qualification_report=valid_report,
        ),
    )

    old_version_report = {**valid_report, "version": "1.0.0"}
    with pytest.raises(ValueError, match="version does not match"):
        validate_qualification_report(
            record,
            QualifyTrainerPluginRequest(
                expected_revision=1,
                qualification_report_sha256=canonical_json_digest(old_version_report),
                qualification_report=old_version_report,
            ),
        )

    old_caps_report = {**valid_report, "capabilities": ["train"]}
    with pytest.raises(ValueError, match="capabilities does not match"):
        validate_qualification_report(
            record,
            QualifyTrainerPluginRequest(
                expected_revision=1,
                qualification_report_sha256=canonical_json_digest(old_caps_report),
                qualification_report=old_caps_report,
            ),
        )

    old_ep_report = {
        **valid_report,
        "entrypoint_digest": entrypoint_digest(["python", "-m", "demo_v1"]),
    }
    with pytest.raises(ValueError, match="entrypoint_digest does not match"):
        validate_qualification_report(
            record,
            QualifyTrainerPluginRequest(
                expected_revision=1,
                qualification_report_sha256=canonical_json_digest(old_ep_report),
                qualification_report=old_ep_report,
            ),
        )


def test_shared_enable_gate_blocks_missing_evidence_strict_non_admin_and_inflight_runs() -> (
    None
):
    super_admin_actor = IdentityActorFacts(
        id=uuid.uuid4(),
        name="Admin",
        email="admin@example.com",
        role=UserRole.SUPER_ADMIN,
        is_active=True,
    )
    project_admin_actor = IdentityActorFacts(
        id=uuid.uuid4(),
        name="PM",
        email="pm@example.com",
        role=UserRole.PROJECT_ADMIN,
        is_active=True,
    )
    current_actor = {"actor": super_admin_actor}
    fake_db = MagicMock()
    fake_db.commit = AsyncMock()
    fake_db.rollback = AsyncMock()
    app.dependency_overrides[get_current_user] = lambda: current_actor["actor"]
    app.dependency_overrides[get_db] = lambda: fake_db

    now = datetime.now(UTC)
    base_rec = TrainerPluginRecord(
        id=uuid.uuid4(),
        plugin_id="yoao.trainer.demo-v2",
        framework_id="demo",
        version="2.0.0",
        display_name="Demo v2",
        description="demo",
        publisher="YOAO Labs",
        license="Apache-2.0",
        protocol_version="yoao-trainer/v1",
        execution_mode="container",
        source_tier="third_party",
        status="qualified",
        revision=2,
        artifact=f"ghcr.io/yoao-labs/demo@sha256:{'b' * 64}",
        entrypoint=["python", "-m", "demo"],
        capabilities=["train"],
        capabilities_digest="b" * 64,
        resource={"device": "cpu", "memory_mb": 1024},
        manifest={},
        capabilities_snapshot={},
        created_at=now,
        updated_at=now,
    )
    valid_rep, valid_sha = build_verified_qualification_report(
        base_rec, trial_evidence=_sample_trial_evidence(base_rec.entrypoint)
    )
    qualified_rec = base_rec.model_copy(
        update={
            "qualification_report": valid_rep,
            "qualification_report_sha256": valid_sha,
        }
    )
    disabled_without_evidence = base_rec.model_copy(
        update={
            "status": "disabled",
            "qualification_report": None,
            "qualification_report_sha256": None,
        }
    )
    old_rec = qualified_rec.model_copy(
        update={
            "plugin_id": "yoao.trainer.demo-v1",
            "version": "1.0.0",
            "status": "enabled",
        }
    )

    records_by_id = {
        "yoao.trainer.demo-v2": qualified_rec,
        "yoao.trainer.no-evidence": disabled_without_evidence,
    }
    fake_store = MagicMock()
    fake_store.get_plugin = AsyncMock(side_effect=lambda pid: records_by_id.get(pid))
    fake_store.get_plugin_candidate = AsyncMock(return_value=None)
    fake_store.get_enabled_by_framework = AsyncMock(return_value=old_rec)

    try:
        client = TestClient(app)
        with (
            patch.object(
                trainer_api, "TrainerPluginsPostgresData", return_value=fake_store
            ),
            patch.object(
                plugins_api, "TrainerPluginsPostgresData", return_value=fake_store
            ),
            patch.object(
                trainer_api,
                "_count_inflight_runs_for_trainer",
                new=AsyncMock(return_value=2),
            ),
        ):
            no_ev_admin = client.post(
                "/api/v1/admin/trainer-plugins/yoao.trainer.no-evidence/enable",
                json={"expected_revision": 2},
            )
            assert no_ev_admin.status_code == 422
            assert (
                no_ev_admin.json()["detail"]["error_code"]
                == "trainer_plugin_not_qualified"
            )

            no_ev_mkt = client.post(
                "/api/v1/plugins/instances/trainer/yoao.trainer.no-evidence/start",
                json={"expected_revision": 2},
            )
            assert no_ev_mkt.status_code == 422
            assert (
                no_ev_mkt.json()["detail"]["error_code"]
                == "trainer_plugin_not_qualified"
            )

            current_actor["actor"] = project_admin_actor
            with patch(
                "app.services.plugin_egress_settings.get_inference_security_profile",
                return_value="strict",
            ):
                strict_denied = client.post(
                    "/api/v1/plugins/instances/trainer/yoao.trainer.demo-v2/start",
                    json={"expected_revision": 2},
                )
                assert strict_denied.status_code == 403
                assert (
                    strict_denied.json()["detail"]["error_code"]
                    == "strict_profile_requires_super_admin_approval"
                )

            current_actor["actor"] = super_admin_actor
            en = client.post(
                "/api/v1/admin/trainer-plugins/yoao.trainer.demo-v2/enable",
                json={"expected_revision": 2},
            )
            assert en.status_code == 409
            assert (
                en.json()["detail"]["error_code"]
                == "trainer_plugin_update_deferred_inflight"
            )

            ret = client.post(
                "/api/v1/admin/trainer-plugins/yoao.trainer.demo-v2/retire",
                json={"expected_revision": 2},
            )
            assert ret.status_code == 409
            assert (
                ret.json()["detail"]["error_code"]
                == "trainer_plugin_retire_blocked_inflight"
            )
    finally:
        app.dependency_overrides.pop(get_current_user, None)
        app.dependency_overrides.pop(get_db, None)


async def test_pg_inplace_retry_candidate_upgrade_preservation_and_executor_trial_lifecycle(
    db_session, super_admin, httpx_client, tmp_path, monkeypatch
) -> None:
    from app.config import settings
    from app.db.models.trained_model import TrainedModelVersion
    from app.services.training_node_registry import TrainingNodeRegistry
    from sqlalchemy import func, select

    gpu_uuid = "GPU-11111111-2222-3333-4444-555555555555"
    monkeypatch.setattr(settings, "training_enabled", True)
    monkeypatch.setattr(settings, "training_gpu_uuid", gpu_uuid)
    monkeypatch.setattr(settings, "training_node_id", "test")
    monkeypatch.setattr(
        "app.services.training_node_registry.training_nodes_registry_path",
        lambda base_dir=None: (
            (base_dir or tmp_path) / "training-nodes" / "registry.json"
        ),
    )
    node_registry = TrainingNodeRegistry(tmp_path)
    provisioned = node_registry.provision_node(
        node_id="test",
        host="127.0.0.1",
        install_mode="manual",
        api_base_url="http://127.0.0.1:8000",
        gpus=[{"physical_gpu_uuid": gpu_uuid}],
        include_raw_tokens=True,
    )
    exec_token = next(
        s["token"] for s in provisioned["_issued_slots"] if s["purpose"] == "training"
    )

    _owner, token = super_admin
    headers = {"Authorization": f"Bearer {token}"}
    executor_headers = {"x-training-executor-token": exec_token}

    store = TrainerPluginsPostgresData(db_session)

    v1_artifact_bad = f"ghcr.io/yoao-labs/trainer-demo@sha256:{'1' * 64}"
    v1_artifact_good = f"ghcr.io/yoao-labs/trainer-demo@sha256:{'2' * 64}"
    first_reg = validate_registration_payload(
        RegisterTrainerPluginRequest(
            manifest=_sample_manifest("yoao.trainer.pgdemo", "1.0.0"),
            capabilities_snapshot=_sample_capabilities("1.0.0"),
            execution_mode="container",
            source_tier="third_party",
            artifact=v1_artifact_bad,
        )
    )
    rec1 = await store.register_plugin(first_reg)
    assert rec1.status == "registered" and rec1.revision == 1

    retry_reg = validate_registration_payload(
        RegisterTrainerPluginRequest(
            manifest=_sample_manifest("yoao.trainer.pgdemo", "1.0.1"),
            capabilities_snapshot=_sample_capabilities("1.0.1"),
            execution_mode="container",
            source_tier="third_party",
            artifact=v1_artifact_good,
        )
    )
    rec_retried = await store.register_plugin(retry_reg)
    assert rec_retried.status == "registered"
    assert rec_retried.version == "1.0.1"
    assert rec_retried.artifact == v1_artifact_good
    assert rec_retried.revision == 2

    rep1, sha1 = build_verified_qualification_report(
        rec_retried, trial_evidence=_sample_trial_evidence(rec_retried.entrypoint)
    )
    rec_qual = await store.qualify_plugin(
        {
            "plugin_id": rec_retried.plugin_id,
            "expected_revision": rec_retried.revision,
            "qualification_report_sha256": sha1,
            "qualification_report": rep1,
        }
    )
    rec_enabled = await store.transition_plugin(
        {
            "plugin_id": rec_qual.plugin_id,
            "expected_revision": rec_qual.revision,
            "target_status": "enabled",
        }
    )
    assert rec_enabled.status == "enabled" and rec_enabled.version == "1.0.1"

    v2_bad_artifact = f"ghcr.io/yoao-labs/trainer-demo@sha256:{'3' * 64}"
    start_resp = await httpx_client.post(
        "/api/v1/admin/trainer-plugins/trials",
        headers=headers,
        json={
            "execution_mode": "container",
            "image": v2_bad_artifact,
            "plugin_id": "yoao.trainer.pgdemo",
            "auto_enable": True,
        },
    )
    assert start_resp.status_code == 202, start_resp.text
    bad_trial_id = start_resp.json()["id"]

    dup_resp = await httpx_client.post(
        "/api/v1/admin/trainer-plugins/trials",
        headers=headers,
        json={
            "execution_mode": "container",
            "image": v2_bad_artifact,
            "plugin_id": "yoao.trainer.pgdemo",
            "auto_enable": True,
        },
    )
    assert dup_resp.status_code == 202
    assert dup_resp.json()["id"] == bad_trial_id

    from app.services.training_adapters import configured_resource_slots

    slot = configured_resource_slots()[0]
    boot_id = str(uuid.uuid4())
    claim_resp = await httpx_client.post(
        "/api/v1/internal/training/claim",
        headers=executor_headers,
        json={
            "executor_id": "exec-trial-1",
            "boot_id": boot_id,
            "claim_id": str(uuid.uuid4()),
            "resource_id": slot["resource_id"],
            "runtime": {
                "executor_protocol": 3,
                "trainer_protocols": [TRAINER_PROTOCOL_VERSION],
                "execution_modes": ["container", "local_process"],
                "gpu_uuid": slot["gpu_uuid"],
            },
        },
    )
    assert claim_resp.status_code == 200, claim_resp.text
    claimed_trial = claim_resp.json()["trial_assignment"]
    assert claimed_trial["trial_id"] == bad_trial_id

    fin_fail = await httpx_client.post(
        f"/api/v1/internal/training/trials/{bad_trial_id}/finish",
        headers=executor_headers,
        json={
            "executor_id": "exec-trial-1",
            "boot_id": boot_id,
            "lease_token": claimed_trial["lease_token"],
            "status": "failed",
            "exit_code": 137,
            "process_exited": True,
            "error_code": "trial_oom",
            "error_message": "OOM 137",
        },
    )
    assert fin_fail.status_code == 200
    assert fin_fail.json()["status"] == "failed"

    active_after_fail = await store.get_enabled_by_framework("demo")
    assert active_after_fail is not None
    assert active_after_fail.plugin_id == "yoao.trainer.pgdemo"
    assert active_after_fail.version == "1.0.1"
    assert active_after_fail.artifact == v1_artifact_good

    models_before = int(
        (await db_session.scalar(select(func.count(TrainedModelVersion.id)))) or 0
    )
    v2_good_artifact = f"ghcr.io/yoao-labs/trainer-demo@sha256:{'4' * 64}"
    monkeypatch.setattr(
        "app.services.plugin_egress_settings.get_inference_security_profile",
        lambda: "strict",
    )
    strict_start = await httpx_client.post(
        "/api/v1/admin/trainer-plugins/trials",
        headers=headers,
        json={
            "execution_mode": "container",
            "image": v2_good_artifact,
            "plugin_id": "yoao.trainer.pgdemo",
            "auto_enable": True,
        },
    )
    assert strict_start.status_code == 202
    assert strict_start.json()["security_profile"] == "strict"
    assert strict_start.json()["auto_enable"] is False
    good_trial_id = strict_start.json()["id"]

    claim2 = await httpx_client.post(
        "/api/v1/internal/training/claim",
        headers=executor_headers,
        json={
            "executor_id": "exec-trial-1",
            "boot_id": boot_id,
            "claim_id": str(uuid.uuid4()),
            "resource_id": slot["resource_id"],
            "runtime": {
                "executor_protocol": 3,
                "trainer_protocols": [TRAINER_PROTOCOL_VERSION],
                "execution_modes": ["container"],
                "gpu_uuid": slot["gpu_uuid"],
            },
        },
    )
    claimed2 = claim2.json()["trial_assignment"]
    assert claimed2["trial_id"] == good_trial_id

    fin_ok = await httpx_client.post(
        f"/api/v1/internal/training/trials/{good_trial_id}/finish",
        headers=executor_headers,
        json={
            "executor_id": "exec-trial-1",
            "boot_id": boot_id,
            "lease_token": claimed2["lease_token"],
            "status": "succeeded",
            "exit_code": 0,
            "process_exited": True,
            "manifest": _sample_manifest("yoao.trainer.pgdemo", "2.0.0"),
            "capabilities_snapshot": _sample_capabilities("2.0.0").model_dump(
                mode="json"
            ),
            "trial_evidence": _sample_trial_evidence(),
        },
    )
    assert fin_ok.status_code == 200, fin_ok.text
    assert fin_ok.json()["status"] == "succeeded"
    assert fin_ok.json()["trial_published"] is False

    still_v1 = await store.get_enabled_by_framework("demo")
    assert still_v1 is not None and still_v1.version == "1.0.1"
    staged_cand = await store.get_plugin_candidate("yoao.trainer.pgdemo")
    assert staged_cand is not None
    assert staged_cand.version == "2.0.0" and staged_cand.status == "qualified"

    approve = await httpx_client.post(
        "/api/v1/admin/trainer-plugins/yoao.trainer.pgdemo/enable",
        headers=headers,
        json={"expected_revision": staged_cand.revision},
    )
    assert approve.status_code == 200, approve.text
    assert approve.json()["version"] == "2.0.0"
    assert approve.json()["status"] == "enabled"
    assert approve.json()["artifact"] == v2_good_artifact

    monkeypatch.setattr(
        "app.services.plugin_egress_settings.get_inference_security_profile",
        lambda: "default",
    )
    v3_default_artifact = f"ghcr.io/yoao-labs/trainer-demo@sha256:{'5' * 64}"
    default_start = await httpx_client.post(
        "/api/v1/admin/trainer-plugins/trials",
        headers=headers,
        json={
            "execution_mode": "container",
            "image": v3_default_artifact,
            "plugin_id": "yoao.trainer.pgdemo",
            "auto_enable": True,
        },
    )
    assert default_start.status_code == 202
    assert default_start.json()["security_profile"] == "default"
    assert default_start.json()["auto_enable"] is True
    default_trial_id = default_start.json()["id"]

    claim3 = await httpx_client.post(
        "/api/v1/internal/training/claim",
        headers=executor_headers,
        json={
            "executor_id": "exec-trial-1",
            "boot_id": boot_id,
            "claim_id": str(uuid.uuid4()),
            "resource_id": slot["resource_id"],
            "runtime": {
                "executor_protocol": 3,
                "trainer_protocols": [TRAINER_PROTOCOL_VERSION],
                "execution_modes": ["container"],
                "gpu_uuid": slot["gpu_uuid"],
            },
        },
    )
    claimed3 = claim3.json()["trial_assignment"]
    assert claimed3["trial_id"] == default_trial_id

    fin_default = await httpx_client.post(
        f"/api/v1/internal/training/trials/{default_trial_id}/finish",
        headers=executor_headers,
        json={
            "executor_id": "exec-trial-1",
            "boot_id": boot_id,
            "lease_token": claimed3["lease_token"],
            "status": "succeeded",
            "exit_code": 0,
            "process_exited": True,
            "manifest": _sample_manifest("yoao.trainer.pgdemo", "3.0.0"),
            "capabilities_snapshot": _sample_capabilities("3.0.0").model_dump(
                mode="json"
            ),
            "trial_evidence": _sample_trial_evidence(),
        },
    )
    assert fin_default.status_code == 200, fin_default.text
    assert fin_default.json()["result_plugin"]["status"] == "enabled"
    assert fin_default.json()["result_plugin"]["version"] == "3.0.0"

    models_after = int(
        (await db_session.scalar(select(func.count(TrainedModelVersion.id)))) or 0
    )
    assert models_after == models_before


@pytest.mark.asyncio
async def test_local_process_trial_requires_discovered_plugin_on_online_executor() -> (
    None
):
    from types import SimpleNamespace
    from unittest.mock import MagicMock

    from fastapi import HTTPException
    from pydantic import ValidationError

    from app.api.v1 import admin_trainer_plugins as trainer_api

    StartTrainerTrialRequest = trainer_api.StartTrainerTrialRequest

    admin_actor = SimpleNamespace(
        id=uuid.uuid4(),
        role="super_admin",
        username="admin",
        is_active=True,
    )
    fake_db = MagicMock()
    del fake_db.execute

    with pytest.raises(ValidationError):
        StartTrainerTrialRequest(
            execution_mode="local_process",
            package_path="/opt/untrusted/trainer",
        )

    with pytest.raises(HTTPException) as exc_no_pid:
        await trainer_api.start_trainer_trial_onboarding(
            StartTrainerTrialRequest(
                execution_mode="local_process",
            ),
            request=MagicMock(),
            admin=admin_actor,
            db=fake_db,
        )
    assert exc_no_pid.value.status_code == 422
    assert exc_no_pid.value.detail["error_code"] == "trainer_local_plugin_id_required"

    with pytest.raises(HTTPException) as exc_unlisted:
        await trainer_api.start_trainer_trial_onboarding(
            StartTrainerTrialRequest(
                execution_mode="local_process",
                plugin_id="yoao.trainer.not-on-any-node",
            ),
            request=MagicMock(),
            admin=admin_actor,
            db=fake_db,
        )
    assert exc_unlisted.value.status_code == 422
    assert (
        exc_unlisted.value.detail["error_code"] == "trainer_local_plugin_not_discovered"
    )


@pytest.mark.asyncio
async def test_retry_trainer_trial_package_swap_revokes_prior_qualification(
    db_session, super_admin, httpx_client, tmp_path, monkeypatch
) -> None:
    from app.config import settings
    from app.services.training_node_registry import TrainingNodeRegistry

    gpu_uuid = "GPU-22222222-3333-4444-5555-666666666666"
    monkeypatch.setattr(settings, "training_enabled", True)
    monkeypatch.setattr(settings, "training_gpu_uuid", gpu_uuid)
    monkeypatch.setattr(settings, "training_node_id", "local-p12")
    monkeypatch.setattr(
        "app.services.training_node_registry.training_nodes_registry_path",
        lambda base_dir=None: (
            (base_dir or tmp_path) / "training-nodes" / "registry.json"
        ),
    )
    node_registry = TrainingNodeRegistry(tmp_path)
    provisioned = node_registry.provision_node(
        node_id="local-p12",
        host="127.0.0.1",
        install_mode="manual",
        api_base_url="http://127.0.0.1:8000",
        gpus=[{"physical_gpu_uuid": gpu_uuid}],
        include_raw_tokens=True,
    )
    exec_token = next(
        s["token"] for s in provisioned["_issued_slots"] if s["purpose"] == "training"
    )
    _owner, token = super_admin
    headers = {"Authorization": f"Bearer {token}"}
    executor_headers = {"x-training-executor-token": exec_token}

    pkg_dir = tmp_path / "trainer-swap"
    pkg_dir.mkdir(parents=True)
    plugin_id = f"yoao.trainer.swap_{uuid.uuid4().hex[:8]}"
    (pkg_dir / "manifest.json").write_text(
        json.dumps(_sample_manifest(plugin_id, "2.0.0")), encoding="utf-8"
    )

    store = TrainerPluginsPostgresData(db_session)
    reg = validate_registration_payload(
        RegisterTrainerPluginRequest(
            manifest=_sample_manifest(plugin_id, "1.0.0"),
            capabilities_snapshot=_sample_capabilities("1.0.0"),
            execution_mode="local_process",
            source_tier="official",
            artifact=None,
            approved_artifact={
                "plugin_id": plugin_id,
                "package_dir": str(pkg_dir),
                "entrypoint": ["python", "-m", "demo_trainer"],
                "package_digest": "1" * 64,
                "manifest_sha256": "a" * 64,
                "entrypoint_sha256": "b" * 64,
                "lockfile_sha256": "c" * 64,
                "node_id": "local-p12",
                "resource_id": f"local-p12/{gpu_uuid}",
            },
        )
    )
    rec = await store.register_plugin(reg)
    rep, sha = build_verified_qualification_report(
        rec, trial_evidence=_sample_trial_evidence(rec.entrypoint)
    )
    rec_q = await store.qualify_plugin(
        {
            "plugin_id": rec.plugin_id,
            "expected_revision": rec.revision,
            "qualification_report_sha256": sha,
            "qualification_report": rep,
        }
    )
    rec_en = await store.transition_plugin(
        {
            "plugin_id": rec_q.plugin_id,
            "expected_revision": rec_q.revision,
            "target_status": "enabled",
        }
    )
    assert rec_en.status == "enabled"
    await db_session.commit()

    hb = await httpx_client.post(
        "/api/v1/internal/training/claim",
        headers=executor_headers,
        json={
            "executor_id": "exec-p12",
            "boot_id": str(uuid.uuid4()),
            "claim_id": str(uuid.uuid4()),
            "resource_id": f"local-p12/{gpu_uuid}",
            "runtime": {
                "executor_protocol": 3,
                "trainer_protocols": [TRAINER_PROTOCOL_VERSION],
                "execution_modes": ["local_process"],
                "gpu_uuid": gpu_uuid,
                "discovered_local_plugins": [
                    {
                        "plugin_id": plugin_id,
                        "version": "2.0.0",
                        "display_name": "Swapped Trainer",
                        "package_dir": str(pkg_dir),
                        "package_digest": "2" * 64,
                        "manifest_sha256": "d" * 64,
                        "entrypoint_sha256": "e" * 64,
                        "lockfile_sha256": "f" * 64,
                        "entrypoint": ["python", "-m", "demo_trainer"],
                        "source_tier": "official",
                    }
                ],
            },
        },
    )
    assert hb.status_code == 200, hb.text

    retry_resp = await httpx_client.post(
        f"/api/v1/admin/trainer-plugins/{plugin_id}/trials",
        headers=headers,
        json={},
    )
    assert retry_resp.status_code == 202, retry_resp.text
    job_data = retry_resp.json()
    assert job_data["manifest"]["version"] == "2.0.0"
    assert job_data["artifact_identity"]["package_digest"] == "2" * 64
    after = await store.get_plugin(plugin_id)
    assert after is not None
    assert after.status == "disabled", (
        f"Expected disabled after package swap, got {after.status}"
    )
