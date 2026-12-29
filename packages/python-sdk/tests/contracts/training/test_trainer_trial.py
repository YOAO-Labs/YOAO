from __future__ import annotations

import hashlib
import json
import os
from pathlib import Path
import sys
import threading

import pytest
from yoao.contracts.training.trainer_plugin import (
    TRAINER_PROTOCOL_VERSION,
    canonical_json_digest,
    trainer_entrypoint_digest,
)
from yoao._trainer_trial import (
    TrainerTrialCancelledError,
    TrainerTrialError,
    TrainerTrialOomError,
    run_trainer_trial_qualification,
    verify_trial_output_directory,
    write_fixed_trial_fixture,
)
from yoao.container_runtime import OneShotContainerSpec


def _write_v1_trainer_script(pkg_dir: Path, mode: str) -> Path:
    script = pkg_dir / "trainer_v1_cli.py"
    code = f"""
import hashlib, json, os, pathlib, subprocess, sys, time
from yoao.contracts.training.input_membership import member_records, observed_members, receipt_for
from yoao.contracts.training.trainer_plugin import (
    TRAINER_PROTOCOL_VERSION,
    TrainArtifactV1,
    TrainEventV1,
    TrainReceiptV1,
    TrainSpecV1,
    ValidateConfigResultV1,
    ValidationIssueV1,
    atomic_write_json,
    canonical_json_digest,
    write_event_jsonl,
)

mode = {mode!r}
cmd = sys.argv[1]

if cmd == "validate-config":
    cfg_path = pathlib.Path(sys.argv[sys.argv.index("--spec") + 1])
    cfg = json.loads(cfg_path.read_text(encoding="utf-8"))
    if mode == "invalid_config":
        res = ValidateConfigResultV1(
            protocol_version=TRAINER_PROTOCOL_VERSION,
            valid=False,
            issues=[ValidationIssueV1(code="bad_param", message="invalid trial config")],
        )
    else:
        schema_doc = {{"framework_id": cfg["framework_id"], "task": cfg["task"]}}
        res = ValidateConfigResultV1(
            protocol_version=TRAINER_PROTOCOL_VERSION,
            valid=True,
            schema_id="trial-schema-v1",
            schema_digest=canonical_json_digest(schema_doc),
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

    # Verify input tree is read-only for local_process
    if mode == "verify_readonly":
        try:
            (spec_path.parent / "illegal_write.txt").write_bytes(b"nope")
            sys.exit(99)
        except PermissionError:
            pass

    if mode == "spawn_orphan_and_sleep":
        subprocess.Popen([sys.executable, "-c", "import time; time.sleep(60)"])
        time.sleep(30)
        sys.exit(0)
    if mode == "fail_train":
        sys.exit(2)
    if mode == "oom":
        sys.exit(137)

    dataset_dir = pathlib.Path(spec.dataset_dir)
    manifest = json.loads((dataset_dir / "manifest.json").read_text(encoding="utf-8"))
    ident = json.loads((spec_path.parent / "dataset-identity.json").read_text(encoding="utf-8"))
    records = member_records(manifest)
    members = {{
        "train": observed_members(records, "train", ["images/train/sample_1.png"]),
        "val": observed_members(records, "val", ["images/val/sample_2.png"]),
    }}
    # Reconstruct trial_config matching fixture for verify_receipt
    from yoao.contracts.training.input_membership import contract_for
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
        "validation_digest": manifest["validation_digest"],
        "classes": manifest["classes"],
        "parameters": spec.parameters,
        "input_contract": contract_for(manifest),
    }}
    membership = receipt_for(trial_cfg, spec.run_id, spec.attempt_id, members)
    mem_path = out_dir / "input-membership.json"
    atomic_write_json(mem_path, membership)
    mem_bytes = mem_path.read_bytes()

    resumed = spec.resume_checkpoint_path is not None
    if resumed:
        assert pathlib.Path(spec.resume_checkpoint_path).is_file()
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

    w_bytes = b"yoao-trainer-v1-weights"
    c_bytes = b"yoao-trainer-v1-ckpt"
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


def test_unified_trainer_entrypoint_digest() -> None:
    ep = ["python", "-m", "yoao_trainer.cli"]
    assert trainer_entrypoint_digest(ep) == canonical_json_digest({"entrypoint": ep})


def test_local_v1_trial_readonly_resume_oom_cancel_and_forged_digest(
    tmp_path: Path,
) -> None:
    pkg_dir = tmp_path / "pkg"
    pkg_dir.mkdir()
    script = _write_v1_trainer_script(pkg_dir, "verify_readonly")

    ev = run_trainer_trial_qualification(
        execution_mode="local_process",
        entrypoint=[sys.executable, str(script)],
        framework_id="demo",
        architecture="demo-s",
        task="detect",
        package_dir=pkg_dir,
    )
    assert ev["protocol_version"] == TRAINER_PROTOCOL_VERSION
    assert ev["validate_config_ok"] is True
    assert ev["real_train_ok"] is True
    assert ev["trial_published"] is False
    assert ev["input_readonly"] is True
    assert len(ev["weights"]) == 1
    assert len(ev["checkpoints"]) == 1
    assert len(ev["loaded_members"]) == 2

    ckpt_file = tmp_path / "seed.ckpt"
    ckpt_file.write_bytes(b"seed-checkpoint")
    resumed = run_trainer_trial_qualification(
        execution_mode="local_process",
        entrypoint=[sys.executable, str(script)],
        framework_id="demo",
        architecture="demo-s",
        task="detect",
        package_dir=pkg_dir,
        resume_checkpoint=ckpt_file,
    )
    assert resumed["resumed_from_checkpoint"] is True

    forged_script = _write_v1_trainer_script(pkg_dir, "forged_hash")
    with pytest.raises(TrainerTrialError, match="疑似伪造结果"):
        run_trainer_trial_qualification(
            execution_mode="local_process",
            entrypoint=[sys.executable, str(forged_script)],
            framework_id="demo",
            architecture="demo-s",
            task="detect",
            package_dir=pkg_dir,
        )

    oom_script = _write_v1_trainer_script(pkg_dir, "oom")
    with pytest.raises(TrainerTrialOomError, match="137"):
        run_trainer_trial_qualification(
            execution_mode="local_process",
            entrypoint=[sys.executable, str(oom_script)],
            framework_id="demo",
            architecture="demo-s",
            task="detect",
            package_dir=pkg_dir,
        )

    cancel_script = _write_v1_trainer_script(pkg_dir, "spawn_orphan_and_sleep")
    cancel_ev = threading.Event()
    timer = threading.Timer(0.25, cancel_ev.set)
    timer.start()
    try:
        with pytest.raises(TrainerTrialCancelledError, match="已被取消"):
            run_trainer_trial_qualification(
                execution_mode="local_process",
                entrypoint=[sys.executable, str(cancel_script)],
                framework_id="demo",
                architecture="demo-s",
                task="detect",
                package_dir=pkg_dir,
                cancel_event=cancel_ev,
            )
    finally:
        timer.cancel()


def test_container_v1_trial_enforces_network_none_and_train_spec_cli(
    tmp_path: Path,
) -> None:
    seen_specs: list[OneShotContainerSpec] = []

    class FakeContainerRuntime:
        def run_oneshot(self, spec: OneShotContainerSpec) -> str:
            seen_specs.append(spec)
            assert spec.network == "none"
            assert spec.user == f"{os.getuid()}:{os.getgid()}"
            in_mount = next(m for m in spec.mounts if m.target == "/work/input")
            out_mount = next(m for m in spec.mounts if m.target == "/work/output")
            assert in_mount.readonly is True
            assert out_mount.readonly is False
            if "validate-config" in spec.command:
                assert spec.command[-2:] == (
                    "--spec",
                    "/work/input/validate-config.json",
                )
                return json.dumps(
                    {
                        "protocol_version": "yoao-trainer/v1",
                        "valid": True,
                        "schema_id": "s1",
                        "schema_digest": "a" * 64,
                    }
                )
            assert spec.command[-4:] == (
                "--spec",
                "/work/input/spec.json",
                "--output",
                "/work/output",
            )
            spec_doc = json.loads(
                (in_mount.source / "spec.json").read_text(encoding="utf-8")
            )
            ident = json.loads(
                (in_mount.source / "dataset-identity.json").read_text(encoding="utf-8")
            )
            manifest = json.loads(
                (in_mount.source / "dataset" / "manifest.json").read_text(
                    encoding="utf-8"
                )
            )
            from yoao.contracts.training.input_membership import (
                contract_for,
                member_records,
                observed_members,
                receipt_for,
            )

            records = member_records(manifest)
            members = {
                "train": observed_members(
                    records, "train", ["images/train/sample_1.png"]
                ),
                "val": observed_members(records, "val", ["images/val/sample_2.png"]),
            }
            trial_cfg = {
                "adapter_revision": 3,
                "trainer_protocol": "yoao-trainer/v1",
                "trial_mode": True,
                "publish_allowed": False,
                "run_purpose": "trainer_trial",
                "framework": spec_doc["framework_id"],
                "architecture_id": spec_doc["architecture_id"],
                "task": spec_doc["task"],
                "dataset_contract": spec_doc["dataset_contract"],
                "dataset_id": ident["dataset_id"],
                "dataset_sha256": ident["dataset_sha256"],
                "dataset_digest": spec_doc["dataset_snapshot_digest"],
                "validation_digest": manifest["validation_digest"],
                "classes": manifest["classes"],
                "parameters": spec_doc["parameters"],
                "input_contract": contract_for(manifest),
            }
            mem_doc = receipt_for(
                trial_cfg, spec_doc["run_id"], spec_doc["attempt_id"], members
            )
            mem_bytes = json.dumps(mem_doc).encode("utf-8")
            (out_mount.source / "input-membership.json").write_bytes(mem_bytes)
            w_bytes = b"container-weights"
            (out_mount.source / "best.pt").write_bytes(w_bytes)
            (out_mount.source / "events.jsonl").write_text(
                json.dumps(
                    {"seq": 1, "kind": "epoch", "epoch": 1, "metrics": {"loss": 0.1}}
                )
                + "\n",
                encoding="utf-8",
            )
            (out_mount.source / "result.json").write_text(
                json.dumps(
                    {
                        "protocol_version": "yoao-trainer/v1",
                        "status": "succeeded",
                        "artifacts": [
                            {
                                "role": "weights",
                                "filename": "best.pt",
                                "sha256": hashlib.sha256(w_bytes).hexdigest(),
                                "size_bytes": len(w_bytes),
                            },
                            {
                                "role": "input_membership",
                                "filename": "input-membership.json",
                                "sha256": hashlib.sha256(mem_bytes).hexdigest(),
                                "size_bytes": len(mem_bytes),
                            },
                        ],
                    }
                ),
                encoding="utf-8",
            )
            return ""

    ev = run_trainer_trial_qualification(
        execution_mode="container",
        entrypoint=["python", "-m", "trainer"],
        framework_id="libreyolo",
        architecture="libreyolo9t",
        task="detect",
        runtime=FakeContainerRuntime(),
        image=f"ghcr.io/yoao-labs/trainer-libreyolo@sha256:{'1' * 64}",
    )
    assert len(seen_specs) == 2
    assert ev["network_mode"] == "none"
    assert ev["trial_published"] is False


def test_verify_trial_output_rejects_legacy_type_events_and_symlink_escape(
    tmp_path: Path,
) -> None:
    legacy_dir = tmp_path / "legacy"
    legacy_dir.mkdir()
    (legacy_dir / "events.jsonl").write_text(
        json.dumps({"type": "epoch", "epoch": 1}) + "\n", encoding="utf-8"
    )
    with pytest.raises(TrainerTrialError, match="TrainEventV1"):
        verify_trial_output_directory(legacy_dir)

    outside = tmp_path / "secret.bin"
    outside.write_bytes(b"secret")
    esc_dir = tmp_path / "esc"
    esc_dir.mkdir()
    (esc_dir / "best.pt").symlink_to(outside)
    (esc_dir / "events.jsonl").write_text(
        json.dumps({"seq": 1, "kind": "epoch", "epoch": 1}) + "\n", encoding="utf-8"
    )
    (esc_dir / "result.json").write_text(
        json.dumps(
            {
                "protocol_version": "yoao-trainer/v1",
                "status": "succeeded",
                "artifacts": [
                    {
                        "role": "weights",
                        "filename": "best.pt",
                        "sha256": hashlib.sha256(b"secret").hexdigest(),
                        "size_bytes": 6,
                    }
                ],
            }
        ),
        encoding="utf-8",
    )
    with pytest.raises(TrainerTrialError, match="符号链接"):
        verify_trial_output_directory(esc_dir)


def test_fixed_trial_fixture_satisfies_frozen_dataset_and_min_imgsz_contract(
    tmp_path: Path,
) -> None:
    fixture = write_fixed_trial_fixture(
        tmp_path,
        framework_id="ultralytics",
        architecture="yolo11n",
        task="detect",
        dataset_contract="ultralytics-bbox-1",
    )

    assert fixture.trial_config["parameters"]["imgsz"] >= 128
    validate_cfg = json.loads(fixture.validate_config_path.read_text(encoding="utf-8"))
    assert validate_cfg["parameters"]["imgsz"] >= 128

    classes_path = fixture.dataset_dir / "classes.json"
    assert classes_path.is_file()
    classes = json.loads(classes_path.read_text(encoding="utf-8"))
    assert classes == ["object"]
    assert fixture.classes_digest == canonical_json_digest(classes)

    yaml_keys = {
        line.split(":", 1)[0].strip()
        for line in (fixture.dataset_dir / "data.yaml")
        .read_text(encoding="utf-8")
        .splitlines()
        if line.strip() and not line.lstrip().startswith("#")
    }
    assert yaml_keys == {"train", "val", "names"}
