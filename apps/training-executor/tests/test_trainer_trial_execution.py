from __future__ import annotations

import hashlib
import json
from pathlib import Path
import sys
from typing import Any
import uuid

import pytest
from yoao.container_runtime import (
    ContainerImageInfo,
    ContainerInspection,
    ContainerStateInfo,
    DetachedContainerSpec,
    OneShotContainerSpec,
)
from yoao.errors import SDKError

from training_executor.plugin_runner import (
    LeaseRetainedError,
    LocalPluginTrustError,
    verify_local_trainer_artifact,
)
from training_executor.worker import Supervisor


def _make_supervisor(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
    *,
    container_runtime: Any = None,
    plugin_roots: list[Path] | None = None,
) -> tuple[Supervisor, list[tuple[str, dict[str, Any]]]]:
    state_dir = tmp_path / "state"
    monkeypatch.setenv("TRAINING_DEVICE_KIND", "cpu")
    monkeypatch.setenv("TRAINING_CPU_SLOT", "0")
    monkeypatch.setenv("TRAINING_NODE_ID", "node-a")
    monkeypatch.setenv("TRAINING_STATE_DIR", str(state_dir))
    token_file = tmp_path / "slot.token"
    token_file.write_text("yoao_tn_" + "t" * 40)
    monkeypatch.setenv("TRAINING_EXECUTOR_TOKEN_FILE", str(token_file))
    monkeypatch.setenv(
        "TRAINING_API_URL", "http://127.0.0.1:9999/api/v1/internal/training"
    )
    monkeypatch.setenv("XDG_DATA_HOME", str(tmp_path / "xdg"))
    monkeypatch.delenv("YOAO_DATA_DIR", raising=False)
    if plugin_roots is not None:
        monkeypatch.setenv(
            "TRAINING_LOCAL_PLUGIN_ROOTS",
            ":".join(str(p) for p in plugin_roots),
        )
    else:
        monkeypatch.delenv("TRAINING_LOCAL_PLUGIN_ROOTS", raising=False)

    sup = Supervisor(container_runtime=container_runtime)
    api_calls: list[tuple[str, dict[str, Any]]] = []

    def fake_api(endpoint: str, payload: dict[str, Any]) -> dict[str, Any]:
        api_calls.append((endpoint, payload))
        return {"ok": True, "recovered": True}

    sup.api = fake_api  # type: ignore[method-assign]
    return sup, api_calls


def test_executor_supervisor_runs_container_trial_via_v1_train_spec_without_s3_upload(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    image = f"ghcr.io/yoao-labs/trainer-libreyolo@sha256:{'2' * 64}"
    manifest = {
        "manifest_schema": "yoao-extension-manifest/v1",
        "extension_point": "trainer",
        "protocol_version": "yoao-trainer/v1",
        "plugin_id": "yoao.trainer.libreyolo",
        "version": "1.2.0",
        "display_name": "LibreYOLO Trainer",
        "entrypoint": ["python", "-m", "libreyolo_trainer"],
        "capabilities": ["train"],
        "resource": {"memory_mb": 1024, "cpus": 1},
        "extension": {"framework_id": "libreyolo", "requires_gpu": False},
    }
    caps = {
        "protocol_version": "yoao-trainer/v1",
        "framework_id": "libreyolo",
        "framework_version": "1.2.0",
        "supported_tasks": ["detect"],
        "supported_dataset_contracts": ["ultralytics-bbox-1"],
        "architectures": [
            {"id": "libreyolo9t", "family": "yolo9", "tasks": ["detect"]}
        ],
    }

    detached_specs: list[DetachedContainerSpec] = []
    oneshot_specs: list[OneShotContainerSpec] = []

    class FakeDockerRuntime:
        def __init__(self) -> None:
            self._exited = False

        def inspect_image(self, ref: str) -> ContainerImageInfo:
            assert ref == image
            return ContainerImageInfo(
                image_id=f"sha256:{'3' * 64}",
                repo_digests=(image,),
                labels={"io.yoao.plugin.manifest": json.dumps(manifest)},
            )

        def run_oneshot(self, spec: OneShotContainerSpec) -> str:
            oneshot_specs.append(spec)
            assert spec.network == "none"
            if spec.command[-1] == "describe":
                return json.dumps(caps)
            if "validate-config" in spec.command:
                assert spec.command[-2:] == (
                    "--spec",
                    "/work/input/validate-config.json",
                )
                in_mount = next(m for m in spec.mounts if m.target == "/work/input")
                assert in_mount.readonly is True
                return json.dumps(
                    {
                        "protocol_version": "yoao-trainer/v1",
                        "valid": True,
                        "schema_id": "libre-v1",
                        "schema_digest": "4" * 64,
                    }
                )
            raise AssertionError(f"unexpected oneshot: {spec.command}")

        def run_detached(
            self, spec: DetachedContainerSpec, *, start: bool = True
        ) -> str:
            assert start is True
            assert spec.network == "none"
            assert spec.command[-4:] == (
                "--spec",
                "/work/input/spec.json",
                "--output",
                "/work/output",
            )
            in_mount = next(m for m in spec.mounts if m.target == "/work/input")
            out_mount = next(m for m in spec.mounts if m.target == "/work/output")
            assert in_mount.readonly is True
            assert out_mount.readonly is False
            detached_specs.append(spec)

            spec_doc = json.loads((in_mount.source / "spec.json").read_text())
            ident = json.loads((in_mount.source / "dataset-identity.json").read_text())
            ds_manifest = json.loads(
                (in_mount.source / "dataset" / "manifest.json").read_text()
            )
            from yoao.contracts.training.input_membership import (
                contract_for,
                member_records,
                observed_members,
                receipt_for,
            )

            records = member_records(ds_manifest)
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
                "validation_digest": ds_manifest["validation_digest"],
                "classes": ds_manifest["classes"],
                "parameters": spec_doc["parameters"],
                "input_contract": contract_for(ds_manifest),
            }
            mem_doc = receipt_for(
                trial_cfg, spec_doc["run_id"], spec_doc["attempt_id"], members
            )
            mem_bytes = json.dumps(mem_doc).encode("utf-8")
            (out_mount.source / "input-membership.json").write_bytes(mem_bytes)
            w_bytes = b"verified-weights"
            (out_mount.source / "best.pt").write_bytes(w_bytes)
            (out_mount.source / "events.jsonl").write_text(
                json.dumps(
                    {"seq": 1, "kind": "epoch", "epoch": 1, "metrics": {"loss": 0.2}}
                )
                + "\n"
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
                )
            )
            self._exited = True
            return "c" * 64

        def open_log_stream(self, container_id: str) -> None:
            return None

        def inspect_container(
            self, *, container_id: str | None = None, name: str | None = None
        ) -> ContainerInspection:
            return ContainerInspection(
                container_id=container_id or ("c" * 64),
                name=name or "trial",
                image_id=f"sha256:{'3' * 64}",
                image_ref=image,
                labels={},
                host_config={},
                mounts=(),
                user="1000:1000",
                entrypoint=None,
                cmd=None,
                state=ContainerStateInfo(
                    running=False,
                    restarting=False,
                    paused=False,
                    dead=False,
                    started_at="2026-12-18T12:00:00Z",
                    finished_at="2026-12-18T12:00:01Z",
                    exit_code=0,
                ),
            )

        def wait_container(
            self, container_id: str, *, timeout: float | None = None
        ) -> int:
            return 0

        def remove_container(self, container_id: str, *, force: bool = False) -> None:
            return None

    sup, api_calls = _make_supervisor(
        tmp_path, monkeypatch, container_runtime=FakeDockerRuntime()
    )
    try:
        trial_id = str(uuid.uuid4())
        journal = {
            "claim": {
                "executor_id": sup.executor_id,
                "boot_id": sup.boot,
                "claim_id": str(uuid.uuid4()),
                "resource_id": sup.resource,
                "runtime": sup.runtime,
            },
            "trial_assignment": {
                "trial_id": trial_id,
                "lease_token": "l" * 64,
                "execution_mode": "container",
                "image": image,
            },
            "phase": "preparing",
        }
        sup.save(journal)
        sup.execute_trial(journal)

        assert len(oneshot_specs) == 2
        assert len(detached_specs) == 1
        assert not any("uploads" in ep for ep, _ in api_calls)
        finish_ep, finish_body = api_calls[-1]
        assert finish_ep == f"trials/{trial_id}/finish"
        assert finish_body["status"] == "succeeded"
        assert finish_body["trial_evidence"]["trial_published"] is False
        assert not sup.journal_path.exists()
    finally:
        sup.close()


def test_executor_trial_recovery_retains_lease_when_container_exit_unconfirmed(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    class BrokenRuntime:
        def inspect_container(self, **_kwargs: Any) -> ContainerInspection:
            raise SDKError("docker daemon unreachable")

    sup, api_calls = _make_supervisor(
        tmp_path, monkeypatch, container_runtime=BrokenRuntime()
    )
    try:
        trial_id = str(uuid.uuid4())
        journal = {
            "claim": {
                "executor_id": sup.executor_id,
                "boot_id": str(uuid.uuid4()),
                "claim_id": str(uuid.uuid4()),
                "resource_id": sup.resource,
                "runtime": sup.runtime,
            },
            "trial_assignment": {
                "trial_id": trial_id,
                "lease_token": "l" * 64,
                "execution_mode": "container",
                "image": f"ghcr.io/yoao-labs/demo@sha256:{'5' * 64}",
            },
            "phase": "training",
            "container_id": "d" * 64,
            "container_name": "yoao-trainer-trial",
        }
        sup.save(journal)
        with pytest.raises(LeaseRetainedError):
            sup.execute_trial(journal, recovery=True)
        assert api_calls == []
    finally:
        sup.close()


def test_executor_local_process_trial_describe_pass_train_fail_and_recovery(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    plugin_root = tmp_path / "plugins"
    pkg_dir = plugin_root / "trusted_pkg"
    pkg_dir.mkdir(parents=True)
    script = pkg_dir / "cli.py"
    script.write_text(
        """
import json, sys
cmd = sys.argv[1]
if cmd == "describe":
    print(json.dumps({
        "protocol_version": "yoao-trainer/v1",
        "framework_id": "demo",
        "framework_version": "1.0.0",
        "supported_tasks": ["detect"],
        "supported_dataset_contracts": ["ultralytics-bbox-1"],
        "architectures": [{"id": "demo-s", "family": "demo", "tasks": ["detect"]}],
    }))
    sys.exit(0)
if cmd == "validate-config":
    assert sys.argv[2] == "--spec"
    with open(sys.argv[3], encoding="utf-8") as fp:
        assert json.load(fp)["framework_id"] == "demo"
    print(json.dumps({
        "protocol_version": "yoao-trainer/v1",
        "valid": True,
        "schema_id": "s1",
        "schema_digest": "a" * 64,
    }))
    sys.exit(0)
if cmd == "train":
    sys.exit(137)
""",
        encoding="utf-8",
    )
    (pkg_dir / "manifest.json").write_text(
        json.dumps(
            {
                "manifest_schema": "yoao-extension-manifest/v1",
                "extension_point": "trainer",
                "protocol_version": "yoao-trainer/v1",
                "plugin_id": "yoao.trainer.local-demo",
                "version": "1.0.0",
                "display_name": "Local Demo",
                "entrypoint": [sys.executable, str(script)],
                "capabilities": ["train"],
                "resource": {"memory_mb": 512},
                "extension": {"framework_id": "demo", "requires_gpu": False},
            }
        ),
        encoding="utf-8",
    )

    sup, api_calls = _make_supervisor(
        tmp_path, monkeypatch, container_runtime=None, plugin_roots=[plugin_root]
    )
    try:
        discovered = sup.discovered_local_plugins
        assert len(discovered) == 1
        frozen_identity = discovered[0]
        assert frozen_identity["plugin_id"] == "yoao.trainer.local-demo"
        trial_id = str(uuid.uuid4())
        journal = {
            "claim": {
                "executor_id": sup.executor_id,
                "boot_id": sup.boot,
                "claim_id": str(uuid.uuid4()),
                "resource_id": sup.resource,
                "runtime": sup.runtime,
            },
            "trial_assignment": {
                "trial_id": trial_id,
                "lease_token": "l" * 64,
                "execution_mode": "local_process",
                "artifact_identity": frozen_identity,
            },
            "phase": "preparing",
        }
        sup.save(journal)
        sup.execute_trial(journal)

        finish_ep, finish_body = api_calls[-1]
        assert finish_ep == f"trials/{trial_id}/finish"
        assert finish_body["status"] == "failed"
        assert finish_body["exit_code"] == 137
        assert finish_body["error_code"] == "trial_oom"
    finally:
        sup.close()


@pytest.mark.parametrize("total_lines", [499, 500, 501, 1205])
def test_r10_trial_chunked_sequence_logs_never_exceed_500_and_never_duplicate(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, total_lines: int
) -> None:
    """R10: Trial log flush chunks <=500 with monotonic log_start_seq across 499/500/501/1205 lines with zero duplication."""
    sup, api_calls = _make_supervisor(tmp_path, monkeypatch, container_runtime=None)
    try:
        trial_id = str(uuid.uuid4())
        journal = {
            "claim": {
                "executor_id": sup.executor_id,
                "boot_id": sup.boot,
                "claim_id": str(uuid.uuid4()),
                "resource_id": sup.resource,
                "runtime": sup.runtime,
            },
            "trial_assignment": {
                "trial_id": trial_id,
                "lease_token": "m" * 64,
                "execution_mode": "local_process",
            },
            "phase": "training",
        }
        sup.save(journal)
        lines = [f"line-{i}" for i in range(total_lines)]
        pre_acked = min(40, total_lines)
        state_box = {"phase": "training", "logs": lines, "acked_log_seq": pre_acked}

        server_logs: list[str] = list(lines[:pre_acked])
        server_seq = pre_acked
        recorded_batches: list[tuple[int, int]] = []

        def fake_api(endpoint: str, body: dict):
            nonlocal server_seq
            assert endpoint == f"trials/{trial_id}/heartbeat"
            batch = body["logs"]
            start = body["log_start_seq"]
            assert len(batch) <= 500
            recorded_batches.append((start, len(batch)))
            skip = max(0, server_seq - start)
            if skip < len(batch):
                server_logs.extend(batch[skip:])
                server_seq = max(server_seq, start + len(batch))
            return {"stop": False, "reason": None, "acked_log_seq": server_seq}

        monkeypatch.setattr(sup, "api", fake_api)
        tail_start, tail_logs = sup._flush_trial_logs_chunked(
            journal, state_box, max_batch=500
        )
        assert len(tail_logs) <= 500
        skip = max(0, server_seq - tail_start)
        if skip < len(tail_logs):
            server_logs.extend(tail_logs[skip:])
            server_seq = max(server_seq, tail_start + len(tail_logs))
        assert server_seq == total_lines
        assert server_logs == lines
    finally:
        sup.close()


def test_r10_trial_finish_422_retains_journal_and_local_artifact_integrity(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    """R10: HTTP 422 on trial /finish must NOT mark finished or delete journal; local artifact verification catches lockfile, helper, and symlink tampering."""
    import httpx
    from training_executor.plugin_runner import discover_local_trainer_plugins

    plugin_root = tmp_path / "plugins"
    pkg_dir = plugin_root / "pkg"
    pkg_dir.mkdir(parents=True)
    (pkg_dir / "uv.lock").write_text("lock-v1\n", encoding="utf-8")
    (pkg_dir / "helper.py").write_text("VALUE = 1\n", encoding="utf-8")
    (pkg_dir / "cli.py").write_text("import helper\n", encoding="utf-8")
    (pkg_dir / "manifest.json").write_text(
        json.dumps(
            {
                "manifest_schema": "yoao-extension-manifest/v1",
                "extension_point": "trainer",
                "protocol_version": "yoao-trainer/v1",
                "plugin_id": "yoao.trainer.demo",
                "version": "1.0.0",
                "display_name": "Demo",
                "entrypoint": [sys.executable, "cli.py"],
            }
        ),
        encoding="utf-8",
    )

    discovered = discover_local_trainer_plugins([plugin_root])
    assert len(discovered) == 1
    expected = discovered[0]
    assert (
        verify_local_trainer_artifact(expected, roots=[plugin_root])["package_digest"]
        == expected["package_digest"]
    )

    (pkg_dir / "uv.lock").write_text("tampered\n", encoding="utf-8")
    with pytest.raises(LocalPluginTrustError, match="lockfile_sha256 mismatch"):
        verify_local_trainer_artifact(expected, roots=[plugin_root])

    (pkg_dir / "uv.lock").write_text("lock-v1\n", encoding="utf-8")
    (pkg_dir / "helper.py").write_text("VALUE = 2\n", encoding="utf-8")
    with pytest.raises(LocalPluginTrustError, match="package_digest mismatch"):
        verify_local_trainer_artifact(expected, roots=[plugin_root])

    (pkg_dir / "helper.py").write_text("VALUE = 1\n", encoding="utf-8")
    outside = tmp_path / "outside.txt"
    outside.write_text("secret", encoding="utf-8")
    (pkg_dir / "escape_link").symlink_to(outside)
    with pytest.raises(LocalPluginTrustError, match="escaping package_dir"):
        verify_local_trainer_artifact(expected, roots=[plugin_root])
    (pkg_dir / "escape_link").unlink()

    sym_pkg = plugin_root / "sym_pkg"
    sym_pkg.symlink_to(pkg_dir)
    with pytest.raises(LocalPluginTrustError, match="symlink"):
        verify_local_trainer_artifact({**expected, "package_dir": str(sym_pkg)})

    sup, _ = _make_supervisor(tmp_path, monkeypatch, container_runtime=None)
    try:
        trial_id = str(uuid.uuid4())
        journal = {
            "claim": {
                "executor_id": sup.executor_id,
                "boot_id": sup.boot,
                "claim_id": str(uuid.uuid4()),
                "resource_id": sup.resource,
                "runtime": sup.runtime,
            },
            "trial_assignment": {
                "trial_id": trial_id,
                "lease_token": "n" * 64,
                "execution_mode": "local_process",
            },
            "stage": "Finishing",
            "trial_finish_body": {
                "executor_id": sup.executor_id,
                "boot_id": sup.boot,
                "lease_token": "n" * 64,
                "status": "succeeded",
                "exit_code": 0,
                "process_exited": True,
                "logs": ["ok"],
                "log_start_seq": 0,
            },
        }
        sup.save(journal)

        def fail_422(endpoint: str, body: dict):
            req = httpx.Request("POST", f"http://test/{endpoint}")
            resp = httpx.Response(422, request=req, json={"detail": "validation error"})
            raise httpx.HTTPStatusError("422", request=req, response=resp)

        monkeypatch.setattr(sup, "api", fail_422)
        sup.execute_trial(journal, recovery=True)

        assert sup.journal_path.is_file(), (
            "Journal must be retained when trial /finish returns HTTP 422"
        )
        saved = json.loads(sup.journal_path.read_text(encoding="utf-8"))
        assert saved["stage"] == "PublicationBlocked"
        assert saved["publication_blocked"] is True
        assert saved["trial_finish_blocked"] is True
        assert saved["blocked_status_code"] == 422
    finally:
        sup.close()


def test_executor_trial_resolves_or_blocks_missing_controlled_base_weights(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    models_dir = tmp_path / "models"
    models_dir.mkdir()
    monkeypatch.setenv("TRAINING_MODELS_DIR", str(models_dir))

    weight_bytes = b"controlled-ultralytics-base-weights-v1"
    weight_sha = hashlib.sha256(weight_bytes).hexdigest()

    image = f"ghcr.io/yoao-labs/trainer-ultralytics@sha256:{'5' * 64}"
    manifest = {
        "manifest_schema": "yoao-extension-manifest/v1",
        "extension_point": "trainer",
        "protocol_version": "yoao-trainer/v1",
        "plugin_id": "yoao.trainer.ultralytics",
        "version": "1.0.0",
        "display_name": "Ultralytics YOLO Trainer",
        "entrypoint": ["yoao-trainer-ultralytics"],
        "capabilities": ["train"],
        "resource": {"memory_mb": 1024, "cpus": 1},
        "extension": {"framework_id": "ultralytics", "requires_gpu": False},
    }
    caps = {
        "protocol_version": "yoao-trainer/v1",
        "framework_id": "ultralytics",
        "framework_version": "8.4.183",
        "supported_tasks": ["detect"],
        "supported_dataset_contracts": ["ultralytics-bbox-1"],
        "architectures": [
            {
                "id": "yolov8n",
                "family": "yolov8",
                "tasks": ["detect"],
                "base_asset_filename": "yolov8n.pt",
                "base_asset_sha256": weight_sha,
            }
        ],
    }
    observed_specs: list[dict[str, Any]] = []

    class FakeRuntime:
        def inspect_image(self, ref: str) -> ContainerImageInfo:
            return ContainerImageInfo(
                image_id=f"sha256:{'6' * 64}",
                repo_digests=(image,),
                labels={"io.yoao.plugin.manifest": json.dumps(manifest)},
            )

        def run_oneshot(self, spec: OneShotContainerSpec) -> str:
            if spec.command[-1] == "describe":
                return json.dumps(caps)
            if "validate-config" in spec.command:
                return json.dumps(
                    {
                        "protocol_version": "yoao-trainer/v1",
                        "valid": True,
                        "schema_id": "ultra-v1",
                        "schema_digest": "7" * 64,
                        "effective_values": {"pretrained": True},
                    }
                )
            raise AssertionError(f"unexpected oneshot: {spec.command}")

        def run_detached(
            self, spec: DetachedContainerSpec, *, start: bool = True
        ) -> str:
            from yoao.contracts.training.input_membership import (
                contract_for,
                member_records,
                observed_members,
                receipt_for,
            )

            in_mount = next(m for m in spec.mounts if m.target == "/work/input")
            out_mount = next(m for m in spec.mounts if m.target == "/work/output")
            train_spec = json.loads(
                (Path(in_mount.source) / "spec.json").read_text(encoding="utf-8")
            )
            observed_specs.append(train_spec)
            ds_manifest = json.loads(
                (Path(in_mount.source) / "dataset" / "manifest.json").read_text(
                    encoding="utf-8"
                )
            )
            ident = json.loads(
                (Path(in_mount.source) / "dataset-identity.json").read_text(
                    encoding="utf-8"
                )
            )
            records = member_records(ds_manifest)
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
                "framework": train_spec["framework_id"],
                "architecture_id": train_spec["architecture_id"],
                "task": train_spec["task"],
                "dataset_contract": train_spec["dataset_contract"],
                "dataset_id": ident["dataset_id"],
                "dataset_sha256": ident["dataset_sha256"],
                "dataset_digest": train_spec["dataset_snapshot_digest"],
                "validation_digest": ds_manifest["validation_digest"],
                "classes": ds_manifest["classes"],
                "parameters": train_spec["parameters"],
                "input_contract": contract_for(ds_manifest),
            }
            mem_doc = receipt_for(
                trial_cfg, train_spec["run_id"], train_spec["attempt_id"], members
            )
            mem_doc["config_digest"] = train_spec["config_digest"]
            mem_bytes = json.dumps(mem_doc).encode("utf-8")
            out_dir = Path(out_mount.source)
            (out_dir / "input-membership.json").write_bytes(mem_bytes)
            w_bytes = b"trial-weights-ok"
            (out_dir / "best.pt").write_bytes(w_bytes)
            (out_dir / "events.jsonl").write_text(
                json.dumps(
                    {"seq": 1, "kind": "epoch", "epoch": 1, "metrics": {"loss": 0.2}}
                )
                + "\n",
                encoding="utf-8",
            )
            (out_dir / "result.json").write_text(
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
            return "c" * 64

        def inspect_container(
            self,
            *,
            container_id: str | None = None,
            name: str | None = None,
        ) -> ContainerInspection:
            return ContainerInspection(
                container_id=container_id or ("c" * 64),
                name=name or "trial-c",
                image_id=f"sha256:{'6' * 64}",
                image_ref=image,
                labels={},
                host_config={},
                mounts=(),
                user="1000:1000",
                entrypoint=None,
                cmd=None,
                state=ContainerStateInfo(
                    running=False,
                    restarting=False,
                    paused=False,
                    dead=False,
                    started_at="2026-12-25T00:00:00Z",
                    finished_at="2026-12-25T00:00:01Z",
                    exit_code=0,
                ),
            )

        def wait_container(
            self, container_id: str, *, timeout: float | None = None
        ) -> int:
            return 0

        def open_log_stream(self, container_id: str):
            return None

        def remove_container(self, container_id: str, *, force: bool = False) -> None:
            return None

        def list_containers(self, *, labels=None, include_stopped=True):
            return []

    sup, calls = _make_supervisor(
        tmp_path, monkeypatch, container_runtime=FakeRuntime()
    )
    try:
        journal_missing = {
            "claim": {
                "executor_id": sup.executor_id,
                "boot_id": sup.boot,
                "claim_id": str(uuid.uuid4()),
                "resource_id": sup.resource,
                "runtime": sup.runtime,
            },
            "trial_assignment": {
                "trial_id": str(uuid.uuid4()),
                "lease_token": "a" * 64,
                "execution_mode": "container",
                "image": image,
                "plugin_id": "yoao.trainer.ultralytics",
            },
        }
        sup.execute_trial(journal_missing)
        finish_missing = [c for c in calls if c[0].endswith("/finish")][-1][1]
        assert finish_missing["status"] == "failed"
        assert "yolov8n.pt" in (finish_missing.get("error_message") or "")
        assert weight_sha in (finish_missing.get("error_message") or "")
        assert observed_specs == []

        (models_dir / f"{weight_sha}.pt").write_bytes(weight_bytes)
        journal_ok = {
            "claim": {
                "executor_id": sup.executor_id,
                "boot_id": sup.boot,
                "claim_id": str(uuid.uuid4()),
                "resource_id": sup.resource,
                "runtime": sup.runtime,
            },
            "trial_assignment": {
                "trial_id": str(uuid.uuid4()),
                "lease_token": "b" * 64,
                "execution_mode": "container",
                "image": image,
                "plugin_id": "yoao.trainer.ultralytics",
            },
        }
        sup.execute_trial(journal_ok)
        finish_ok = [c for c in calls if c[0].endswith("/finish")][-1][1]
        assert finish_ok["status"] == "succeeded", finish_ok
        assert len(observed_specs) == 1
        assert observed_specs[0]["base_weights_path"] == f"/models/{weight_sha}.pt"
        assert observed_specs[0]["parameters"].get("pretrained") is True
    finally:
        sup.close()
