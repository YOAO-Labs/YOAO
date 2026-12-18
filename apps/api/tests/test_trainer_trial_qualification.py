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

from app.api.v1 import admin_trainer_plugins as trainer_api
from app.db.enums import UserRole
from app.deps import get_current_user, get_db
from app.main import app
from app.schemas.trainer_plugin import (
    QualifyTrainerPluginRequest,
    TrainerPluginRecord,
)
from app.services.identity_contracts import IdentityActorFacts
from app.services.trainer_plugins import (
    entrypoint_digest,
    validate_qualification_report,
)
from training_contract.trainer_plugin import canonical_json_digest
from yoao._trainer_trial import (
    TrainerTrialCancelledError,
    TrainerTrialError,
    TrainerTrialOomError,
    run_trainer_trial_qualification,
    verify_trial_output_directory,
)


def _write_fake_trainer_script(pkg_dir: Path, mode: str) -> Path:
    script = pkg_dir / "trainer_cli.py"
    code = f"""
import hashlib, json, pathlib, sys, time

cmd = sys.argv[1]
if cmd == "validate-config":
    print(json.dumps({{"valid": True}}))
    sys.exit(0)
if cmd == "train":
    out_idx = sys.argv.index("--output") + 1
    out_dir = pathlib.Path(sys.argv[out_idx])
    resume = "--resume" in sys.argv
    mode = {mode!r}
    if mode == "fail_train":
        print("training diverged", file=sys.stderr)
        sys.exit(2)
    if mode == "oom":
        sys.exit(137)
    if mode == "sleep_cancel":
        time.sleep(30)
        sys.exit(0)
    if mode == "missing_weights":
        (out_dir / "events.jsonl").write_text(json.dumps({{"type": "epoch", "epoch": 1, "loss": 0.5}}) + "\\n")
        (out_dir / "result.json").write_text(json.dumps({{"status": "succeeded", "weights": []}}))
        sys.exit(0)
    if mode == "forged_hash":
        (out_dir / "best.pt").write_bytes(b"real-weight-bytes")
        (out_dir / "events.jsonl").write_text(json.dumps({{"type": "epoch", "epoch": 1, "loss": 0.5}}) + "\\n")
        (out_dir / "result.json").write_text(json.dumps({{
            "status": "succeeded",
            "weights": [{{"path": "best.pt", "sha256": "0" * 64}}],
        }}))
        sys.exit(0)
    w_bytes = b"trained-model-weights-v1"
    c_bytes = b"checkpoint-epoch-1"
    (out_dir / "best.pt").write_bytes(w_bytes)
    (out_dir / "last.ckpt").write_bytes(c_bytes)
    (out_dir / "events.jsonl").write_text(json.dumps({{"type": "epoch", "epoch": 1, "loss": 0.25}}) + "\\n")
    (out_dir / "result.json").write_text(json.dumps({{
        "status": "succeeded",
        "resumed_from_checkpoint": resume,
        "loaded_members": ["demo_trainer"],
        "weights": [{{"path": "best.pt", "sha256": hashlib.sha256(w_bytes).hexdigest()}}],
        "checkpoints": [{{"path": "last.ckpt", "sha256": hashlib.sha256(c_bytes).hexdigest()}}],
    }}))
    sys.exit(0)
"""
    script.write_text(code, encoding="utf-8")
    return script


def test_real_trial_success_resume_and_failure_modes(tmp_path: Path) -> None:
    ok_dir = tmp_path / "ok"
    ok_dir.mkdir()
    ok_script = _write_fake_trainer_script(ok_dir, "ok")
    ev = run_trainer_trial_qualification(
        execution_mode="local_process",
        entrypoint=[sys.executable, str(ok_script)],
        framework_id="demo",
        architecture="demo-s",
        task="detect",
        package_dir=ok_dir,
    )
    assert ev["validate_config_ok"] is True
    assert ev["real_train_ok"] is True
    assert ev["exit_code"] == 0
    assert ev["events_count"] == 1
    assert ev["trial_published"] is False
    assert len(ev["weights"]) == 1
    assert len(ev["checkpoints"]) == 1

    resumed = run_trainer_trial_qualification(
        execution_mode="local_process",
        entrypoint=[sys.executable, str(ok_script)],
        framework_id="demo",
        architecture="demo-s",
        task="detect",
        package_dir=ok_dir,
        resume_checkpoint="last.ckpt",
    )
    assert resumed["resumed_from_checkpoint"] is True

    fail_dir = tmp_path / "fail"
    fail_dir.mkdir()
    fail_script = _write_fake_trainer_script(fail_dir, "fail_train")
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
    forged_script = _write_fake_trainer_script(forged_dir, "forged_hash")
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
    missing_script = _write_fake_trainer_script(missing_dir, "missing_weights")
    with pytest.raises(TrainerTrialError, match="未声明任何权重产物"):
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
    oom_script = _write_fake_trainer_script(oom_dir, "oom")
    with pytest.raises(TrainerTrialOomError, match="OOM"):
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
    cancel_script = _write_fake_trainer_script(cancel_dir, "sleep_cancel")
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
        json.dumps({"type": "epoch", "epoch": 1, "loss": 0.1}) + "\n",
        encoding="utf-8",
    )
    (out_dir / "result.json").write_text(
        json.dumps({"status": "succeeded", "weights": [{"path": "best.pt"}]}),
        encoding="utf-8",
    )
    with pytest.raises(TrainerTrialError, match="越界|符号链接"):
        verify_trial_output_directory(out_dir)


def test_validate_qualification_report_requires_real_trial_evidence() -> None:
    now = datetime.now(UTC)
    record = TrainerPluginRecord(
        id=uuid.uuid4(),
        plugin_id="yoao.trainer.demo",
        framework_id="demo",
        version="1.0.0",
        display_name="Demo Trainer",
        description="demo",
        publisher="YOAO Labs",
        license="Apache-2.0",
        protocol_version="yoao-trainer/v1",
        execution_mode="local_process",
        source_tier="official",
        status="registered",
        revision=1,
        entrypoint=["python", "-m", "demo"],
        capabilities=["train"],
        capabilities_digest="a" * 64,
        resource={"device": "cpu", "memory_mb": 1024},
        manifest={},
        capabilities_snapshot={},
        created_at=now,
        updated_at=now,
    )
    base_report = {
        "passed": True,
        "plugin_id": record.plugin_id,
        "version": record.version,
        "execution_mode": record.execution_mode,
        "capabilities_digest": record.capabilities_digest,
        "entrypoint_digest": entrypoint_digest(record.entrypoint),
    }

    with pytest.raises(ValueError, match="trial_run"):
        validate_qualification_report(
            record,
            QualifyTrainerPluginRequest(
                expected_revision=1,
                qualification_report_sha256=canonical_json_digest(base_report),
                qualification_report=base_report,
            ),
        )

    valid_report = {
        **base_report,
        "trial_run": {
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
            "checkpoints": [],
            "trial_published": False,
        },
    }
    validate_qualification_report(
        record,
        QualifyTrainerPluginRequest(
            expected_revision=1,
            qualification_report_sha256=canonical_json_digest(valid_report),
            qualification_report=valid_report,
        ),
    )

    published_trial = {
        **valid_report,
        "trial_run": {**valid_report["trial_run"], "trial_published": True},
    }
    with pytest.raises(ValueError, match="trial_published must be false"):
        validate_qualification_report(
            record,
            QualifyTrainerPluginRequest(
                expected_revision=1,
                qualification_report_sha256=canonical_json_digest(published_trial),
                qualification_report=published_trial,
            ),
        )


def test_trainer_enable_switch_and_retire_block_when_inflight_runs_exist() -> None:
    admin = IdentityActorFacts(
        id=uuid.uuid4(),
        name="Admin",
        email="admin@example.com",
        role=UserRole.SUPER_ADMIN,
        is_active=True,
    )
    fake_db = MagicMock()
    fake_db.commit = AsyncMock()
    fake_db.rollback = AsyncMock()
    app.dependency_overrides[get_current_user] = lambda: admin
    app.dependency_overrides[get_db] = lambda: fake_db

    now = datetime.now(UTC)
    new_rec = TrainerPluginRecord(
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
        source_tier="official",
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
    old_rec = new_rec.model_copy(
        update={
            "plugin_id": "yoao.trainer.demo-v1",
            "version": "1.0.0",
            "status": "enabled",
        }
    )

    fake_store = MagicMock()
    fake_store.get_plugin = AsyncMock(return_value=new_rec)
    fake_store.get_enabled_by_framework = AsyncMock(return_value=old_rec)

    try:
        with (
            patch.object(
                trainer_api, "TrainerPluginsPostgresData", return_value=fake_store
            ),
            patch.object(
                trainer_api,
                "_count_inflight_runs_for_trainer",
                new=AsyncMock(return_value=2),
            ),
        ):
            client = TestClient(app)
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
