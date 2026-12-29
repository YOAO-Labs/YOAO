from __future__ import annotations

import json
import os
from pathlib import Path
import shutil
import sys
from typing import Any
import uuid

import httpx
import pytest

from training_executor.plugin_runner import (
    LocalPluginTrustError,
    discover_local_trainer_plugins,
    launch_local_process,
)
from training_executor.preview_worker import PreviewSupervisor
from training_executor.worker import Supervisor

_CANONICAL_KEYS = {
    "plugin_id",
    "version",
    "display_name",
    "node_id",
    "resource_id",
    "package_dir",
    "entrypoint",
    "entrypoint_file",
    "entrypoint_sha256",
    "lockfile",
    "lockfile_sha256",
    "manifest_sha256",
    "package_digest",
    "resource",
}


def _create_trainer_package(
    root: Path,
    dirname: str,
    *,
    plugin_id: str = "yoao.trainer.local-auto",
    version: str = "1.0.0",
    display_name: str = "Local Auto Trainer",
    script_code: str | None = None,
    helper_code: str = "HELPER_TAG = 'v1'\n",
    lockfile_name: str | None = "uv.lock",
    lockfile_content: str = "version = 1\n",
    entrypoint: list[str] | None = None,
    resource: dict[str, Any] | None = None,
) -> Path:
    pkg_dir = root / dirname
    pkg_dir.mkdir(parents=True, exist_ok=True)
    helper = pkg_dir / "helper.py"
    helper.write_text(helper_code, encoding="utf-8")
    script = pkg_dir / "cli.py"
    if script_code is None:
        script_code = (
            "import json, sys\n"
            "import helper\n"
            "print(json.dumps({'ok': True, 'tag': helper.HELPER_TAG, 'args': sys.argv[1:]}))\n"
        )
    script.write_text(script_code, encoding="utf-8")
    if lockfile_name is not None:
        (pkg_dir / lockfile_name).write_text(lockfile_content, encoding="utf-8")
    ep = entrypoint if entrypoint is not None else [sys.executable, "cli.py"]
    manifest = {
        "manifest_schema": "yoao-extension-manifest/v1",
        "extension_point": "trainer",
        "protocol_version": "yoao-trainer/v1",
        "plugin_id": plugin_id,
        "version": version,
        "display_name": display_name,
        "entrypoint": ep,
        "capabilities": ["train"],
        "resource": resource if resource is not None else {"memory_mb": 512},
        "extension": {"framework_id": "demo", "requires_gpu": False},
    }
    (pkg_dir / "manifest.json").write_text(json.dumps(manifest), encoding="utf-8")
    return pkg_dir


def _configure_local_only_env(
    monkeypatch: pytest.MonkeyPatch,
    tmp_path: Path,
    *,
    roots: list[Path],
    node_id: str = "personal-node",
) -> None:
    monkeypatch.setenv("TRAINING_DEVICE_KIND", "cpu")
    monkeypatch.setenv("TRAINING_CPU_SLOT", "0")
    monkeypatch.setenv("TRAINING_NODE_ID", node_id)
    monkeypatch.setenv("TRAINING_STATE_DIR", str(tmp_path / "state"))
    token_file = tmp_path / "slot.token"
    token_file.write_text("yoao_tn_" + "k" * 40)
    monkeypatch.setenv("TRAINING_EXECUTOR_TOKEN_FILE", str(token_file))
    monkeypatch.setenv(
        "TRAINING_API_URL", "http://127.0.0.1:9999/api/v1/internal/training"
    )
    monkeypatch.setenv("TRAINING_CONTAINER_RUNTIME", "none")
    monkeypatch.setenv(
        "TRAINING_LOCAL_PLUGIN_ROOTS",
        os.pathsep.join(str(p) for p in roots),
    )
    monkeypatch.setenv("XDG_DATA_HOME", str(tmp_path / "xdg"))
    monkeypatch.delenv("YOAO_DATA_DIR", raising=False)


def test_dynamic_discovery_without_allowlist_and_without_restart(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    plugin_root = tmp_path / "plugins"
    plugin_root.mkdir()
    _configure_local_only_env(monkeypatch, tmp_path, roots=[plugin_root])
    monkeypatch.setattr(shutil, "which", lambda _cmd: None)

    sup = Supervisor()
    try:
        assert sup.container_runtime is None
        assert sup.runtime["execution_modes"] == ["local_process"]
        assert "allowed_local_plugins" not in sup.runtime
        assert sup.runtime["discovered_local_plugins"] == []

        claim_payloads: list[dict[str, Any]] = []
        approved_from_server: list[dict[str, Any]] = []

        def _handler(request: httpx.Request) -> httpx.Response:
            body = json.loads(request.read().decode("utf-8"))
            claim_payloads.append(body)
            return httpx.Response(
                200,
                json={
                    "assignment": None,
                    "approved_local_plugins": approved_from_server,
                },
            )

        sup.client.close()
        sup.client = httpx.Client(
            base_url="http://127.0.0.1:9999/api/v1/internal/training/",
            headers={"X-Training-Executor-Token": sup.executor_token},
            transport=httpx.MockTransport(_handler),
        )

        pkg_dir = _create_trainer_package(plugin_root, "trainer_alpha")
        (pkg_dir / ".venv").mkdir()
        (pkg_dir / ".venv" / "python").symlink_to(Path(sys.executable))
        (pkg_dir / "__pycache__").mkdir()
        (pkg_dir / "__pycache__" / "cli.cpython-313.pyc").write_bytes(b"pyc-bytes")

        journal = {
            "claim": {
                "executor_id": sup.executor_id,
                "boot_id": sup.boot,
                "claim_id": str(uuid.uuid4()),
                "resource_id": sup.resource,
                "runtime": sup.runtime,
            },
            "phase": "claiming",
        }
        assert sup.claim(journal) is None
        first_discovered = claim_payloads[-1]["runtime"]["discovered_local_plugins"]
        assert len(first_discovered) == 1
        item = first_discovered[0]
        assert set(item.keys()) == _CANONICAL_KEYS
        assert item["plugin_id"] == "yoao.trainer.local-auto"
        assert item["node_id"] == "personal-node"
        assert item["resource_id"] == "personal-node/cpu-0"
        assert item["entrypoint_file"] == "cli.py"
        assert item["lockfile"] == "uv.lock"
        assert len(item["manifest_sha256"]) == 64
        assert len(item["entrypoint_sha256"]) == 64
        assert len(item["lockfile_sha256"]) == 64
        assert len(item["package_digest"]) == 64

        approved_from_server.append(item)
        assert sup.claim(journal) is None
        assert sup.approved_local_plugins["yoao.trainer.local-auto"] == item

        (pkg_dir / "helper.py").write_text("HELPER_TAG = 'v2'\n", encoding="utf-8")
        assert sup.claim(journal) is None
        updated_discovered = claim_payloads[-1]["runtime"]["discovered_local_plugins"]
        assert updated_discovered[0]["package_digest"] != item["package_digest"]
        assert updated_discovered[0]["manifest_sha256"] == item["manifest_sha256"]

        shutil.rmtree(pkg_dir)
        approved_from_server.clear()
        assert sup.claim(journal) is None
        assert claim_payloads[-1]["runtime"]["discovered_local_plugins"] == []
        assert sup.approved_local_plugins == {}
    finally:
        sup.close()


def test_discovery_module_uv_binary_roots_and_legacy_env_ignored(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    yoao_data = tmp_path / "yoao-data"
    xdg_data = tmp_path / "xdg-data"
    root_a = yoao_data / "trainer-plugins"
    root_b = xdg_data / "yoao" / "trainer-plugins"
    root_a.mkdir(parents=True)
    root_b.mkdir(parents=True)

    mod_pkg = root_a / "mod_trainer"
    (mod_pkg / "my_trainer").mkdir(parents=True)
    (mod_pkg / "my_trainer" / "__init__.py").write_text("", encoding="utf-8")
    (mod_pkg / "my_trainer" / "cli.py").write_text("print('mod')\n", encoding="utf-8")
    (mod_pkg / "pyproject.toml").write_text("[project]\nname='m'\n", encoding="utf-8")
    (mod_pkg / "manifest.json").write_text(
        json.dumps(
            {
                "manifest_schema": "yoao-extension-manifest/v1",
                "extension_point": "trainer",
                "protocol_version": "yoao-trainer/v1",
                "plugin_id": "yoao.trainer.module",
                "version": "2.0.0",
                "display_name": "Module Trainer",
                "entrypoint": [
                    "uv",
                    "run",
                    "--frozen",
                    "python",
                    "-m",
                    "my_trainer.cli",
                ],
            }
        ),
        encoding="utf-8",
    )

    bin_pkg = root_b / "bin_trainer"
    bin_pkg.mkdir(parents=True)
    (bin_pkg / "manifest.json").write_text(
        json.dumps(
            {
                "manifest_schema": "yoao-extension-manifest/v1",
                "extension_point": "trainer",
                "protocol_version": "yoao-trainer/v1",
                "plugin_id": "yoao.trainer.binary",
                "version": "1.0.0",
                "display_name": "Binary Trainer",
                "entrypoint": ["custom-trainer-bin"],
            }
        ),
        encoding="utf-8",
    )

    escaped_target = tmp_path / "outside_trainer"
    _create_trainer_package(
        tmp_path, "outside_trainer", plugin_id="yoao.trainer.escaped"
    )
    (root_a / "escaped_symlink").symlink_to(escaped_target)

    discovered = discover_local_trainer_plugins(
        node_id="n1",
        resource_id="n1/cpu-0",
        env={
            "YOAO_DATA_DIR": str(yoao_data),
            "XDG_DATA_HOME": str(xdg_data),
            "TRAINING_LOCAL_PLUGINS_JSON": json.dumps(
                {
                    "yoao.trainer.legacy": {
                        "package_dir": str(escaped_target),
                        "entrypoint": [sys.executable, str(escaped_target / "cli.py")],
                    }
                }
            ),
        },
    )
    by_id = {d["plugin_id"]: d for d in discovered}
    assert set(by_id.keys()) == {"yoao.trainer.module", "yoao.trainer.binary"}
    assert by_id["yoao.trainer.module"]["entrypoint_file"] == "my_trainer/cli.py"
    assert by_id["yoao.trainer.module"]["lockfile"] == "pyproject.toml"
    assert by_id["yoao.trainer.binary"]["entrypoint_file"] is None
    assert len(by_id["yoao.trainer.binary"]["entrypoint_sha256"]) == 64
    assert by_id["yoao.trainer.binary"]["lockfile"] is None
    assert by_id["yoao.trainer.binary"]["lockfile_sha256"] is None

    monkeypatch.setenv(
        "TRAINING_LOCAL_PLUGINS_JSON",
        json.dumps(
            {
                "yoao.trainer.escaped": {
                    "package_dir": str(escaped_target),
                    "entrypoint": [sys.executable, str(escaped_target / "cli.py")],
                }
            }
        ),
    )
    _configure_local_only_env(monkeypatch, tmp_path, roots=[])
    sup = Supervisor(container_runtime=None)
    try:
        assert sup.approved_local_plugins == {}
        with pytest.raises(LocalPluginTrustError):
            launch_local_process(
                plugin_id="yoao.trainer.escaped",
                approved_identity=sup.approved_local_plugins,
                args=["describe"],
            )
    finally:
        sup.close()


def test_post_approval_tampering_refused_before_launch(tmp_path: Path) -> None:
    plugin_root = tmp_path / "plugins"
    plugin_root.mkdir()
    marker = tmp_path / "executed.txt"
    pkg_dir = _create_trainer_package(
        plugin_root,
        "tamper_target",
        plugin_id="yoao.trainer.tamper",
        script_code=(
            "import pathlib\n"
            f"pathlib.Path({str(marker)!r}).write_text('ran', encoding='utf-8')\n"
        ),
    )
    discovered = discover_local_trainer_plugins([plugin_root])
    assert len(discovered) == 1
    approved = discovered[0]

    (pkg_dir / "helper.py").write_text("HELPER_TAG = 'tampered'\n", encoding="utf-8")
    with pytest.raises(LocalPluginTrustError, match="package_digest mismatch"):
        launch_local_process(
            plugin_id="yoao.trainer.tamper",
            approved_identity=approved,
            args=["train"],
        )
    assert not marker.exists()

    (pkg_dir / "helper.py").write_text("HELPER_TAG = 'v1'\n", encoding="utf-8")
    (pkg_dir / "cli.py").write_text("print('tampered-entrypoint')\n", encoding="utf-8")
    with pytest.raises(LocalPluginTrustError, match="entrypoint_sha256 mismatch"):
        launch_local_process(
            plugin_id="yoao.trainer.tamper",
            approved_identity=approved,
            args=["train"],
        )
    assert not marker.exists()

    (pkg_dir / "cli.py").write_text(
        "import pathlib\n"
        f"pathlib.Path({str(marker)!r}).write_text('ran', encoding='utf-8')\n",
        encoding="utf-8",
    )
    handle = launch_local_process(
        plugin_id="yoao.trainer.tamper",
        approved_identity=approved,
        args=[],
    )
    assert handle.wait(timeout=10) == 0
    assert marker.read_text(encoding="utf-8") == "ran"


def test_preview_supervisor_heartbeat_sync_and_revocation_guard(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    plugin_root = tmp_path / "plugins"
    plugin_root.mkdir()
    marker = tmp_path / "preview_ran.txt"
    pkg_dir = _create_trainer_package(
        plugin_root,
        "preview_pkg",
        plugin_id="yoao.trainer.preview-local",
        script_code=(
            "import pathlib\n"
            f"pathlib.Path({str(marker)!r}).write_text('ran', encoding='utf-8')\n"
        ),
    )
    _configure_local_only_env(monkeypatch, tmp_path, roots=[plugin_root])
    base = Supervisor(container_runtime=None, role="preview")
    preview = PreviewSupervisor(base)
    try:
        assert preview.runtime["execution_modes"] == ["local_process"]
        assert "allowed_local_plugins" not in preview.runtime
        seen_claims: list[dict[str, Any]] = []
        server_approved: list[dict[str, Any]] = []

        def _handler(request: httpx.Request) -> httpx.Response:
            body = json.loads(request.read().decode("utf-8"))
            seen_claims.append(body)
            return httpx.Response(
                200,
                json={
                    "assignment": None,
                    "approved_local_plugins": server_approved,
                },
            )

        preview.client.close()
        preview.client = httpx.Client(
            base_url="http://127.0.0.1:9999/api/v1/internal/training/",
            headers={"X-Training-Executor-Token": base.executor_token},
            transport=httpx.MockTransport(_handler),
        )
        journal = {
            "claim": {
                "purpose": "augmentation-preview",
                "executor_id": preview.executor_id,
                "boot_id": preview.boot,
                "claim_id": str(uuid.uuid4()),
                "resource_id": preview.resource,
                "runtime": preview.runtime,
            },
            "phase": "claiming",
        }
        assert preview.claim(journal) is None
        published = seen_claims[-1]["runtime"]["discovered_local_plugins"]
        assert len(published) == 1
        identity = published[0]
        assert identity["resource_id"] == "personal-node/augmentation-preview/cpu-0"

        server_approved.append(identity)
        assert preview.claim(journal) is None
        assert preview.approved_local_plugins["yoao.trainer.preview-local"] == identity

        server_approved.clear()
        assert preview.claim(journal) is None
        assert preview.approved_local_plugins == {}

        revoked_journal = {
            "claim": journal["claim"],
            "assignment": {
                "preview_id": str(uuid.uuid4()),
                "lease_token": "l" * 40,
                "input_digest": "a" * 64,
                "approved_artifact": identity,
                "spec": {
                    "count": 1,
                    "seed": 1,
                    "epoch": 1,
                    "config_digest": "b" * 64,
                    "dataset_snapshot_digest": "c" * 64,
                    "policy_digest": "d" * 64,
                    "sources": [],
                    "trainer_plugin": {
                        "plugin_id": "yoao.trainer.preview-local",
                        "execution_mode": "local_process",
                        "entrypoint": identity["entrypoint"],
                    },
                },
            },
        }
        with pytest.raises(
            LocalPluginTrustError, match="not in approved_local_plugins"
        ):
            preview._run_plugin_preview(revoked_journal, tmp_path / "prev_dir")
        assert not marker.exists()

        server_approved.append(identity)
        assert preview.claim(journal) is None
        (pkg_dir / "helper.py").write_text("HELPER_TAG = 'dirty'\n", encoding="utf-8")
        with pytest.raises(LocalPluginTrustError, match="package_digest mismatch"):
            preview._run_plugin_preview(revoked_journal, tmp_path / "prev_dir_2")
        assert not marker.exists()
    finally:
        preview.client.close()
        base.close()


def test_execute_trial_local_process_reports_verified_artifact_identity_and_rejects_unverified(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    plugin_root = tmp_path / "plugins"
    plugin_root.mkdir()
    script_code = """
import hashlib, json, pathlib, sys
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
    print(json.dumps({
        "protocol_version": "yoao-trainer/v1",
        "valid": True,
        "schema_id": "demo-schema",
        "schema_digest": "a" * 64,
    }))
    sys.exit(0)
if cmd == "train":
    args = sys.argv[2:]
    spec_path = pathlib.Path(args[args.index("--spec") + 1])
    out_dir = pathlib.Path(args[args.index("--output") + 1])
    in_dir = spec_path.parent
    spec_doc = json.loads(spec_path.read_text(encoding="utf-8"))
    ident = json.loads((in_dir / "dataset-identity.json").read_text(encoding="utf-8"))
    ds_manifest = json.loads((in_dir / "dataset" / "manifest.json").read_text(encoding="utf-8"))
    from yoao.contracts.training.input_membership import (
        contract_for,
        member_records,
        observed_members,
        receipt_for,
    )
    records = member_records(ds_manifest)
    members = {
        "train": observed_members(records, "train", ["images/train/sample_1.png"]),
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
    mem_doc = receipt_for(trial_cfg, spec_doc["run_id"], spec_doc["attempt_id"], members)
    mem_bytes = json.dumps(mem_doc).encode("utf-8")
    (out_dir / "input-membership.json").write_bytes(mem_bytes)
    w_bytes = b"local-verified-weights"
    (out_dir / "best.pt").write_bytes(w_bytes)
    (out_dir / "events.jsonl").write_text(
        json.dumps({"seq": 1, "kind": "epoch", "epoch": 1, "metrics": {"loss": 0.1}}) + "\\n",
        encoding="utf-8",
    )
    (out_dir / "result.json").write_text(
        json.dumps({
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
        }),
        encoding="utf-8",
    )
    sys.exit(0)
"""
    pkg_dir = _create_trainer_package(
        plugin_root,
        "good_local_trial",
        plugin_id="yoao.trainer.local-trial-ok",
        script_code=script_code,
    )
    _configure_local_only_env(monkeypatch, tmp_path, roots=[plugin_root])
    sup = Supervisor(container_runtime=None)
    api_calls: list[tuple[str, dict[str, Any]]] = []
    sup.api = lambda ep, body: (api_calls.append((ep, body)), {"ok": True})[1]
    try:
        discovered = sup.refresh_local_plugins()
        assert len(discovered) == 1
        frozen = discovered[0]

        trial_id_ok = str(uuid.uuid4())
        journal_ok = {
            "claim": {
                "executor_id": sup.executor_id,
                "boot_id": sup.boot,
                "claim_id": str(uuid.uuid4()),
                "resource_id": sup.resource,
                "runtime": sup.runtime,
            },
            "trial_assignment": {
                "trial_id": trial_id_ok,
                "lease_token": "l" * 64,
                "execution_mode": "local_process",
                "artifact_identity": frozen,
            },
            "phase": "preparing",
        }
        sup.save(journal_ok)
        sup.execute_trial(journal_ok)

        finish_ep, finish_body = api_calls[-1]
        assert finish_ep == f"trials/{trial_id_ok}/finish"
        assert finish_body["status"] == "succeeded"
        assert finish_body["artifact_identity"] == frozen
        assert finish_body["trial_evidence"]["trial_published"] is False

        trial_id_unverified = str(uuid.uuid4())
        journal_bad = {
            "claim": journal_ok["claim"],
            "trial_assignment": {
                "trial_id": trial_id_unverified,
                "lease_token": "l" * 64,
                "execution_mode": "local_process",
                "package_path": str(pkg_dir),
            },
            "phase": "preparing",
        }
        sup.save(journal_bad)
        sup.execute_trial(journal_bad)

        bad_ep, bad_body = api_calls[-1]
        assert bad_ep == f"trials/{trial_id_unverified}/finish"
        assert bad_body["status"] == "failed"
        assert bad_body["error_code"] == "trial_input_mismatch"
        assert "artifact_identity" not in bad_body

        (pkg_dir / "helper.py").write_text(
            "HELPER_TAG = 'tampered'\n", encoding="utf-8"
        )
        trial_id_tampered = str(uuid.uuid4())
        journal_tampered = {
            "claim": journal_ok["claim"],
            "trial_assignment": {
                "trial_id": trial_id_tampered,
                "lease_token": "l" * 64,
                "execution_mode": "local_process",
                "artifact_identity": frozen,
            },
            "phase": "preparing",
        }
        sup.save(journal_tampered)
        sup.execute_trial(journal_tampered)
        tampered_ep, tampered_body = api_calls[-1]
        assert tampered_ep == f"trials/{trial_id_tampered}/finish"
        assert tampered_body["status"] == "failed"
        assert tampered_body["error_code"] == "trial_input_mismatch"
        assert "package_digest" in tampered_body["error_message"]
    finally:
        sup.close()


def test_supervisor_run_plugin_attempt_blocks_revoked_and_tampered_local_plugin(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    plugin_root = tmp_path / "plugins"
    plugin_root.mkdir()
    marker = tmp_path / "train_ran.txt"
    pkg_dir = _create_trainer_package(
        plugin_root,
        "train_pkg",
        plugin_id="yoao.trainer.train-local",
        script_code=(
            "import pathlib\n"
            f"pathlib.Path({str(marker)!r}).write_text('ran', encoding='utf-8')\n"
        ),
    )
    _configure_local_only_env(monkeypatch, tmp_path, roots=[plugin_root])
    sup = Supervisor(container_runtime=None)
    try:
        identity = sup.discovered_local_plugins[0]
        sup.sync_approved_local_plugins([identity])
        sup.sync_approved_local_plugins([])

        journal = {
            "claim": {
                "executor_id": sup.executor_id,
                "boot_id": sup.boot,
                "claim_id": str(uuid.uuid4()),
                "resource_id": sup.resource,
                "runtime": sup.runtime,
            },
            "assignment": {
                "run_id": str(uuid.uuid4()),
                "attempt_id": str(uuid.uuid4()),
                "lease_token": "l" * 40,
                "config_digest": "a" * 64,
                "approved_artifact": identity,
                "config": {
                    "framework": "demo",
                    "trainer_protocol": "yoao-trainer/v1",
                    "adapter_revision": 3,
                    "trainer_plugin": {
                        "plugin_id": "yoao.trainer.train-local",
                        "execution_mode": "local_process",
                        "entrypoint": identity["entrypoint"],
                        "requires_gpu": False,
                    },
                },
            },
            "phase": "preparing",
        }
        with pytest.raises(
            LocalPluginTrustError, match="not in approved_local_plugins"
        ):
            sup._run_plugin_attempt(
                journal,
                tmp_path / "attempt_revoked",
                capture=None,
                observation=None,
                config_digest="a" * 64,
                secrets=(),
            )
        assert not marker.exists()

        sup.sync_approved_local_plugins([identity])
        (pkg_dir / "helper.py").write_text(
            "HELPER_TAG = 'tampered'\n", encoding="utf-8"
        )
        with pytest.raises(LocalPluginTrustError, match="package_digest mismatch"):
            sup._run_plugin_attempt(
                journal,
                tmp_path / "attempt_tampered",
                capture=None,
                observation=None,
                config_digest="a" * 64,
                secrets=(),
            )
        assert not marker.exists()
    finally:
        sup.close()


def test_index_approved_local_plugins_unwraps_claim_response_entries() -> None:
    from training_executor.plugin_runner import (
        index_approved_local_plugins,
        resolve_approved_local_identity,
    )

    flat_artifact = {
        "plugin_id": "yoao.trainer.local-demo",
        "package_dir": "/opt/trainers/local-demo",
        "entrypoint": ["python", "-m", "demo"],
        "manifest_sha256": "a" * 64,
        "entrypoint_sha256": "b" * 64,
        "lockfile_sha256": "c" * 64,
        "package_digest": "d" * 64,
    }
    claim_entries = [
        {
            "plugin_id": "yoao.trainer.local-demo",
            "version": "1.0.0",
            "framework_id": "demo",
            "revision": 2,
            "approved_artifact": dict(flat_artifact),
        }
    ]
    indexed = index_approved_local_plugins(claim_entries)
    resolved = resolve_approved_local_identity(
        "yoao.trainer.local-demo",
        synced_approved=indexed,
        claim_approved_artifact=flat_artifact,
        has_synced_approved=True,
    )
    assert resolved == flat_artifact


def test_launch_local_process_resolves_package_venv_console_script(
    tmp_path: Path,
) -> None:
    plugin_root = tmp_path / "plugins"
    pkg_dir = _create_trainer_package(
        plugin_root,
        "ultralytics_like",
        plugin_id="yoao.trainer.venv-script",
        display_name="Venv Script Trainer",
        entrypoint=["yoao-trainer-venv-demo"],
    )
    venv_bin = pkg_dir / ".venv" / "bin"
    venv_bin.mkdir(parents=True)
    script = venv_bin / "yoao-trainer-venv-demo"
    script.write_text(
        f"#!{sys.executable}\n"
        "import os, sys\n"
        'print(f\'VENV={os.environ.get("VIRTUAL_ENV", "")}|ARGV={sys.argv[1:]}\')\n',
        encoding="utf-8",
    )
    script.chmod(0o755)

    discovered = discover_local_trainer_plugins([plugin_root])
    assert len(discovered) == 1
    approved = discovered[0]

    handle = launch_local_process(
        plugin_id="yoao.trainer.venv-script",
        approved_identity=approved,
        args=["describe"],
        roots=[plugin_root],
    )
    out = handle.stdout.read().decode("utf-8") if handle.stdout else ""
    assert handle.wait(timeout=10) == 0
    assert f"VENV={pkg_dir / '.venv'}" in out
    assert "ARGV=['describe']" in out
