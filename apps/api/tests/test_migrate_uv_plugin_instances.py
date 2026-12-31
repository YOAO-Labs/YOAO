"""Exercise the migration CLI against a private queue and an in-process admin API."""

from __future__ import annotations

import json
from pathlib import Path
import sys
from uuid import UUID, uuid4

import httpx
import pytest
from yoao.contracts.inference.plugin_assets import PluginAssetDescriptor

OPS = Path(__file__).resolve().parents[3] / "scripts/ops"
if str(OPS) not in sys.path:
    sys.path.insert(0, str(OPS))

from migrate_uv_plugin_instances import main  # noqa: E402

DEPLOY = "/api/v1/admin/plugin-deployments"
INSTALL = "/api/v1/admin/ml-integrations/plugins/installations"
OLD, NEW, REG, NEW_REG, PROJECT, REMOTE = (str(UUID(int=n)) for n in range(1, 7))
GIT = {
    "repo": "https://github.com/yoao-labs/YOAO-Plugins.git",
    "ref": "main",
    "subdir": "plugins/inference/rapidocr",
    "commit_sha": "a" * 40,
}
LOCAL = {"path": "/controlled/ocr", "source_tree_sha256": "b" * 64}
CONFIRMED = {"cutover_strategy": "blue_green", "confirm_interruption": True}
RESOURCE = {"logical_device": "cpu", "physical_gpu_uuid": None, "gpu_resource_id": None}
BINDINGS = {"enabled": [PROJECT], "primary": [PROJECT]}
SSH = {
    "remote_node_id": REMOTE,
    "ssh_host": "node.internal",
    "ssh_port": 22,
    "ssh_username": "runner",
    "expected_host_key_fingerprint": "SHA256:known",
    "runtime_mode": "uv_venv",
}


def _write(path: Path, data: dict) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_text(json.dumps(data), encoding="utf-8")
    path.chmod(0o600)


def _assets(registry_id: str) -> dict:
    asset = {"sha256": "7" * 64, "size_bytes": 1234, "path": "models/ocr"}
    key = {"model_id": "ocr", "variants": {}}
    descriptor = PluginAssetDescriptor(
        schema_version=1,
        plugin_id="ocr",
        plugin_version="1.0" if registry_id == NEW_REG else "0.9",
        artifact=None,
        asset_manifest_sha256="8" * 64,
        selections=[{**key, "asset_free": False, "assets": [asset]}],
    )
    return {
        "revision": 2,
        "decision": {
            "runtime_instance_id": registry_id,
            "expected_revision": 1,
            "expected_installation_revision": 1,
            "descriptor": descriptor.model_dump(mode="json"),
            "descriptor_sha256": descriptor.sha256(),
            "approved": [key],
            "inventory": [asset],
            "weight_job_id": str(uuid4()),
        },
    }


class Platform:
    def __init__(self, root: Path):
        self.root = root
        self.state = root / "runner"
        self.queue = root / "operations"
        self.backups = root / "backups"
        for directory in (self.state, self.queue, self.backups):
            directory.mkdir(mode=0o700)
        self.original = self.state / "uv-original" / "receipt.json"
        self.replacement = self.state / "uv-new" / "receipt.json"
        self.kind = "local_source"
        self.source = LOCAL
        self.source_tier = "third_party"
        self.ssh = False
        self.active = OLD
        self.runner_id = "runner"
        self.phase = "active"
        self.failure = None
        self.job = None
        self.submissions = []
        self.queued_update = {}
        self.mapping = root / "mappings.json"
        self.save_original()

    def save_original(self, **options):
        _write(self.original, self.receipt(OLD))
        (self.original.parent / "data").mkdir(exist_ok=True)
        (self.original.parent / "data" / "token").write_text("instance-secret")
        mapping = {"approved_by_admin": True, self.kind: self.source, **options}
        _write(self.mapping, {OLD: mapping})

    def installation(self, iid):
        return {
            "registry_id": REG if iid == OLD else NEW_REG,
            "installation": {
                "installation_id": iid,
                "execution_mode": "uv_venv",
                "resource": RESOURCE,
                "revision": 3,
                "source_tier": "third_party",
                "status": self.phase if self.active == iid else "retired",
                "manifest": {
                    "plugin_id": "ocr",
                    "version": "0.9" if iid == OLD else "1.0",
                    "resource": {"device": "cpu"},
                },
            },
        }

    def identity(self):
        return {
            "source_kind": self.kind,
            self.kind: self.source,
            "source_tree_sha256": "b" * 64,
            "lockfile_sha256": "c" * 64,
            "selected_extras": [],
            "source_tier": self.source_tier,
            "device": "cpu",
        }

    def receipt(self, iid):
        launch = {
            "installation_id": iid,
            "registry_id": self.installation(iid)["registry_id"],
            "entrypoint": ["python", "server.py"],
            "lockfile_sha256": "c" * 64,
            "entrypoint_sha256": "d" * 64,
            "resource": RESOURCE,
        }
        receipt = {
            **launch,
            "launch": {
                **launch,
                "pid": 12,
                "python_executable": "/v/python",
                "venv_path": "/v",
            },
            "phase": self.phase,
            "execution_mode": "uv_venv",
            "host_port": 18310,
            "token": "instance-secret",
        }
        if self.ssh:
            receipt.update(
                delivery_mode="ssh",
                ssh_target={**SSH, "installation_id": iid},
                package_path=(
                    "/opt/yoao/plugins/ocr"
                    if iid == OLD
                    else f"/home/runner/.local/share/yoao/plugins/instances/{iid}/source"
                ),
            )
        if iid == OLD:
            receipt["package_sha256"] = None if self.ssh else "f" * 64
        else:
            receipt.update(self.identity())
        return receipt

    def smoke(self, iid):
        return {
            "ok": True,
            "liveness_ok": True,
            "fixed_sample_ok": self.failure != "smoke",
            "installation_id": iid,
            "registry_id": self.installation(iid)["registry_id"],
        }

    def finish(self):
        if self.job["action"] != "update_inference_plugin":
            self.phase = "active"
            _write(self.original, self.receipt(OLD))
            return "succeeded", {
                "installation_id": OLD,
                "status": "active",
                "revision": 3,
            }
        if self.failure == "busy":
            return "succeeded", {
                "outcome": "deferred_busy",
                "previous_installation_id": OLD,
                "active_installation_id": OLD,
                "candidate_installation_id": None,
            }
        if self.failure in {"rollback", "halted"}:
            halted = self.failure == "halted"
            if halted:
                self.phase = "disabled"
                _write(self.original, self.receipt(OLD))
            return "failed", {
                "outcome": "rollback_failed_halted" if halted else "rolled_back",
                "previous_installation_id": OLD,
                "active_installation_id": None if halted else OLD,
                "traffic_halted": halted,
                "rolled_back": not halted,
            }
        self.active = NEW
        self.original.unlink()
        receipt = self.receipt(NEW)
        if self.failure == "digest":
            receipt["source_tree_sha256"] = "9" * 64
        if self.failure == "ssh_target":
            receipt["ssh_target"]["ssh_host"] = "other.internal"
        if self.failure != "receipt":
            _write(self.replacement, receipt)
        return "succeeded", {
            **self.identity(),
            "outcome": "succeeded",
            "installation_id": NEW,
            "previous_installation_id": OLD,
            "candidate_installation_id": NEW,
            "active_installation_id": NEW,
            "execution_mode": "uv_venv",
            "routing_switches": 1,
            "smoke_test": self.smoke(NEW),
            "migrated_project_ids": [PROJECT],
            "previous_retired": True,
        }

    def request(self, request):
        assert request.headers["authorization"] == "Bearer admin-secret"
        path = request.url.path
        body = json.loads(request.content or b"{}")
        if path == DEPLOY + "/updates/status":
            installed = {
                "installation_id": NEW,
                "installed_source_tree_sha256": "b" * 64,
                "tracked_source": {
                    self.kind: self.source,
                    "source_tier": self.source_tier,
                },
            }
            return {"items": [installed] if self.active == NEW else []}
        if path == DEPLOY + "/status":
            return {
                "requires_inspection": False,
                "jobs": [],
                "nodes": [
                    {
                        "runner_id": self.runner_id,
                        "deployment": "test",
                        "online": True,
                        "owned_installations": [] if self.ssh else [self.active],
                        "allowed_git_hosts": ["github.com"],
                        "ssh_targets": [{**SSH, "installation_id": self.active}]
                        if self.ssh
                        else [],
                    }
                ],
            }
        if path == INSTALL:
            return [self.installation(OLD)] + (
                [self.installation(NEW)] if self.active == NEW else []
            )
        if path == DEPLOY + "/runners/installations/cutover-status":
            identity = {
                "job_id": self.job["id"],
                "previous_installation_id": OLD,
                "candidate_installation_id": NEW,
            }
            assert dict(request.url.params) == identity
            return {
                **identity,
                "committed": True,
                "evidence_consistent": self.failure != "cutover",
                "candidate_status": "active",
                "previous_status": "retired",
                "previous_referenced_project_ids": [],
                "candidate_referenced_project_ids": [PROJECT],
                "cutover_result": {**identity, "migrated_project_ids": [PROJECT]},
            }
        for iid in (OLD, NEW):
            inst = self.installation(iid)
            if path == f"{INSTALL}/{iid}":
                return inst
            if path == f"{INSTALL}/{iid}/assets":
                approval = _assets(inst["registry_id"])
                if iid == NEW and self.failure == "approval":
                    approval["decision"]["approved"] = []
                return approval
            if path == f"{DEPLOY}/updates/{iid}/bindings":
                if iid == NEW and self.failure == "binding":
                    return {**BINDINGS, "primary": []}
                return BINDINGS
            if path == f"{INSTALL}/{iid}/probe":
                assert request.method == "POST"
                return {
                    "installation_id": iid,
                    "registry_id": inst["registry_id"],
                    "healthy": self.failure != "probe",
                    "matches_manifest": True,
                    "execution_mode": "uv_venv",
                    "device": "cpu",
                    "status": self.phase,
                }
            if path == f"{DEPLOY}/runners/installations/{iid}/fixed-sample-smoke":
                return self.smoke(iid)
        if path in (f"{DEPLOY}/updates/{OLD}/apply", DEPLOY + "/jobs"):
            assert request.method == "POST"
            self.submissions.append(body)
            action = body.get("action", "update_inference_plugin")
            payload = (
                body.get("manage_ssh")
                or body.get("manage_inference")
                or {
                    "cutover_strategy": "blue_green",
                    **body,
                    "installation_id": OLD,
                    "expected_revision": 3,
                    **self.queued_update,
                }
            )
            self.job = {
                "id": str(uuid4()),
                "deployment": "test",
                "action": action,
                "requires_inspection": False,
                "status": "queued",
                "runner_id": self.runner_id,
                "payload": payload,
            }
        elif self.job and path == f"{DEPLOY}/jobs/{self.job['id']}":
            if self.failure == "timeout":
                raise httpx.ReadTimeout("disconnected", request=request)
            if self.job["status"] == "queued":
                self.job["status"], self.job["result"] = self.finish()
        else:
            raise AssertionError(path)
        _write(self.queue / f"{self.job['id']}.json", self.job)
        return self.job


@pytest.fixture
def platform(tmp_path, monkeypatch, capsys):
    api = Platform(tmp_path)
    monkeypatch.setenv("YOAO_API_TOKEN", "admin-secret")
    monkeypatch.setattr(
        httpx.HTTPTransport,
        "handle_request",
        lambda _, req: httpx.Response(200, json=api.request(req)),
    )

    def run(command, *args, expected=2):
        code = main(
            [
                command,
                "--api-url",
                "https://platform.test",
                "--state-root",
                str(api.state),
                "--operations-dir",
                str(api.queue),
                "--backup-root",
                str(api.backups),
                "--timeout-seconds",
                "1",
                *args,
            ]
        )
        out = capsys.readouterr().out
        assert "admin-secret" not in out and "instance-secret" not in out
        assert code == expected, out
        doc = json.loads(out)
        if code:
            assert doc["cutover_ready"] is False
        return doc

    api.run = run
    return api


def test_queue_and_real_runner_inventory(platform):
    api = platform
    api.ssh = True
    api.save_original()
    _write(
        api.state / "inst-container/receipt.json",
        {
            "installation_id": str(uuid4()),
            "phase": "active",
            "launch": {"container_id": "abc"},
        },
    )
    _write(
        api.state / "uv-retired/receipt.json",
        {"phase": "retired", "execution_mode": "uv_venv"},
    )
    _write(
        api.state / "artifact-cache/plugin/receipt.json", {"execution_mode": "uv_venv"}
    )
    for status, inspection, key in [
        ("running", False, "candidate_package_sha256"),
        ("interrupted", True, "candidate_package_path"),
        ("succeeded", False, "package_url"),
    ]:
        job_id = str(uuid4())
        _write(
            api.queue / f"{job_id}.json",
            {
                "id": job_id,
                "action": "update_inference_plugin",
                "status": status,
                "requires_inspection": inspection,
                "payload": {key: "old"},
            },
        )
    report = api.run("migrate", "--mapping-file", str(api.mapping))
    assert [row["installation_id"] for row in report["instances"]] == [OLD]
    assert report["instances"][0]["plugin_id"] == "ocr"
    assert report["instances"][0]["ssh_target"]["remote_node_id"] == REMOTE
    assert {job["status"] for job in report["legacy_jobs"]} == {
        "running",
        "interrupted",
    }
    assert all(
        job["action"] == "update_inference_plugin" and UUID(job["id"])
        for job in report["legacy_jobs"]
    )
    assert not api.submissions


def test_inventory_checks_installed_git_identity_not_registry_default(platform):
    api = platform
    api.kind, api.source, api.source_tier = "git_source", GIT, "official"
    api.active = NEW
    api.original.unlink()
    receipt = api.receipt(NEW)
    _write(api.replacement, receipt)
    (instance,) = api.run("inventory", expected=0)["instances"]
    assert instance["installed_source"]["source_tier"] == "official"

    for mismatch in (
        {"git_source": {**GIT, "ref": "other"}},
        {"source_tree_sha256": "9" * 64},
        {"source_tier": "third_party"},
    ):
        _write(api.replacement, {**receipt, **mismatch})
        assert not api.run("inventory")["cutover_ready"]


def test_ssh_inventory_checks_the_pinned_source_not_the_snapshot_path(platform):
    api = platform
    api.ssh = True
    api.active = NEW
    api.original.unlink()
    receipt = api.receipt(NEW)
    _write(api.replacement, receipt)
    (instance,) = api.run("inventory", expected=0)["instances"]
    assert instance["classification"] == "source_native"
    assert instance["installed_source"] == api.identity()

    receipt["source_tree_sha256"] = "9" * 64
    _write(api.replacement, receipt)
    assert api.run("inventory")["error"]


@pytest.mark.parametrize(
    ("ssh", "package"),
    [
        (True, {"package_sha256": "f" * 64}),
        (True, {"package_url": "https://example.org/ocr.tar.gz"}),
        (False, {"package_path": "/opt/yoao/plugins/ocr"}),
    ],
)
def test_inventory_does_not_override_legacy_package_identity(platform, ssh, package):
    api = platform
    api.ssh = ssh
    api.active = NEW
    api.original.unlink()
    _write(api.replacement, {**api.receipt(NEW), **package})
    (instance,) = api.run("inventory")["instances"]
    assert instance["classification"] == "legacy_unmappable"
    assert instance["installed_source"] is None


@pytest.mark.parametrize(
    "fault",
    [
        "missing_state",
        "missing_queue",
        "missing_receipt",
        "invalid_receipt",
        "invalid_job",
    ],
)
def test_inventory_refuses_incomplete_state(platform, fault):
    api = platform
    if fault == "missing_state":
        api.state.rename(api.root / "hidden")
    elif fault == "missing_queue":
        api.queue.rmdir()
    elif fault == "missing_receipt":
        api.original.unlink()
    elif fault == "invalid_receipt":
        api.original.write_text("{")
    else:
        _write(api.queue / f"{uuid4()}.json", {})
    assert api.run("inventory")["error"]


@pytest.mark.parametrize(
    "mapping",
    [
        {"git_source": GIT},
        {"approved_by_admin": "true", "git_source": GIT},
        {"approved_by_admin": True, "git_source": {**GIT, "commit_sha": "main"}},
        {"approved_by_admin": True, "git_source": {**GIT, "repo": "file:///tmp/git"}},
        {"approved_by_admin": True, "local_source": {"path": "/controlled/ocr"}},
        {"approved_by_admin": True, "git_source": GIT, "local_source": LOCAL},
    ],
)
def test_unauthorized_or_unpinned_mapping_never_submits(platform, mapping):
    api = platform
    _write(api.mapping, {OLD: mapping})
    api.run("migrate", "--mapping-file", str(api.mapping))
    assert not api.submissions
    assert json.loads(api.original.read_text())["package_sha256"] == "f" * 64


@pytest.mark.parametrize("ssh", [True, False])
def test_platform_update_and_retry_keep_verified_original(platform, ssh):
    api = platform
    api.ssh = ssh
    if ssh:
        api.kind, api.source = "git_source", GIT
    api.save_original()
    original = api.original.read_bytes()
    args = ("migrate", "--mapping-file", str(api.mapping))
    api.failure = "rollback"
    failed = api.run(*args)
    assert failed["outcomes"][0]["status"] == "failed_restored"
    backup = Path(failed["outcomes"][0]["backup_manifest"]).parent / "state"
    assert (backup / "receipt.json").read_bytes() == original
    assert (backup / "data/token").read_text() == "instance-secret"
    assert api.original.read_bytes() == original
    api.failure = None
    passed = api.run(*args, expected=0)
    assert (
        passed["cutover_ready"]
        and passed["outcomes"][0]["candidate_installation_id"] == NEW
    )
    assert passed["instances"][0]["installed_source"] == api.identity()
    assert api.submissions[-1] == {
        "approved_source_snapshot": True,
        "migrate_legacy": True,
        f"candidate_{api.kind}": api.source,
    }
    assert not api.original.exists()
    assert (backup / "receipt.json").read_bytes() == original
    assert api.run(*args, expected=0)["cutover_ready"]
    assert len(api.submissions) == 2


@pytest.mark.parametrize(
    "fault",
    [
        "digest",
        "receipt",
        "probe",
        "binding",
        "approval",
        "smoke",
        "cutover",
        "ssh_target",
    ],
)
def test_job_success_alone_cannot_open_cutover_gate(platform, fault):
    api = platform
    api.ssh = fault == "ssh_target"
    api.save_original()
    api.failure = fault
    api.run("migrate", "--mapping-file", str(api.mapping))
    assert api.job["status"] == "succeeded"
    api.run("inventory")
    assert len(api.submissions) == 1


def test_deferred_job_can_retry_without_claiming_a_replacement(platform):
    api = platform
    args = ("migrate", "--mapping-file", str(api.mapping))
    api.failure = "busy"
    assert api.run(*args)["outcomes"][0]["status"] == "unchanged"
    api.failure = None
    assert api.run(*args, expected=0)["cutover_ready"]
    assert len(api.submissions) == 2


@pytest.mark.parametrize("resume", [False, True])
def test_confirmed_cutover_fallback_verifies_same_job(platform, resume):
    api = platform
    api.save_original(**CONFIRMED)
    api.queued_update = {"cutover_strategy": "drain_and_replace"}
    args = ("migrate", "--mapping-file", str(api.mapping))
    if resume:
        api.failure = "cutover"
        api.run(*args)
        assert api.job["status"] == "succeeded"
        api.failure = None
        args = ("migrate",)
    report = api.run(*args, expected=0)
    (outcome,) = report["outcomes"]
    assert report["cutover_ready"] and outcome["status"] == "migrated"
    assert outcome["job_id"] == api.job["id"]
    assert outcome["candidate_installation_id"] == NEW
    (request,) = api.submissions
    assert request["cutover_strategy"] == "blue_green"
    manifest = json.loads(Path(outcome["backup_manifest"]).read_text())
    assert manifest["request"] == request


@pytest.mark.parametrize(
    ("requested", "queued"),
    [
        ({"cutover_strategy": "blue_green"}, {}),
        ({"cutover_strategy": "drain_and_replace"}, {}),
        ({"confirm_interruption": False}, {}),
        ({}, {"confirm_interruption": True}),
        (CONFIRMED, {"confirm_interruption": False}),
        (CONFIRMED, {"confirm_interruption": 1}),
        (CONFIRMED, {"cutover_strategy": "unknown"}),
        (
            {**CONFIRMED, "cutover_strategy": "drain_and_replace"},
            {"cutover_strategy": "blue_green"},
        ),
        (CONFIRMED, {"expected_revision": 4}),
        (CONFIRMED, {"approved_source_snapshot": 1}),
        (CONFIRMED, {"candidate_local_source": {**LOCAL, "path": "/other"}}),
        (CONFIRMED, {"confirm_permission_expansion": True}),
    ],
)
def test_cutover_rejects_unapproved_job_on_apply_and_resume(
    platform, requested, queued
):
    api = platform
    api.save_original(**requested)
    api.queued_update = {"cutover_strategy": "drain_and_replace", **queued}
    args = ("migrate", "--mapping-file", str(api.mapping))
    assert api.run(*args)["error"]
    assert api.run("migrate")["error"]
    assert api.job["status"] == "queued"
    assert len(api.submissions) == 1


def test_lost_poll_resumes_same_job(platform):
    api = platform
    api.failure = "timeout"
    args = ("migrate", "--mapping-file", str(api.mapping))
    api.run(*args)
    api.failure = None
    assert api.run(*args, expected=0)["cutover_ready"]
    assert len(api.submissions) == 1


def test_halted_restore_requires_explicit_new_session_on_same_deployment(platform):
    api = platform
    api.failure = "halted"
    api.run("migrate", "--mapping-file", str(api.mapping))
    (manifest,) = api.backups.glob("*/backup-manifest.json")
    args = ("restore", "--backup-manifest", str(manifest))
    api.runner_id = str(uuid4())
    assert api.run(*args)["error"]
    assert api.run(*args, "--restart-runner-id", str(uuid4()))["error"]
    assert api.phase == "disabled" and len(api.submissions) == 1
    report = api.run(*args, "--restart-runner-id", api.runner_id, expected=0)
    assert report["outcomes"][0]["status"] == "failed_restored"
    assert api.submissions[-1]["expected_runner_id"] == api.runner_id
    assert api.phase == "active"


@pytest.mark.parametrize(
    ("corrupt", "ssh"), [(False, False), (False, True), (True, False)]
)
def test_halted_requires_verified_runner_restart_not_receipt_copy(
    platform, corrupt, ssh
):
    api = platform
    api.ssh = ssh
    api.save_original()
    api.failure = "halted"
    api.run("migrate", "--mapping-file", str(api.mapping))
    (manifest,) = api.backups.glob("*/backup-manifest.json")
    if corrupt:
        (manifest.parent / "state/data/token").write_text("modified")
    result = api.run(
        "restore", "--backup-manifest", str(manifest), expected=2 if corrupt else 0
    )
    assert result["cutover_ready"] is False
    if corrupt:
        assert len(api.submissions) == 1
        assert api.phase == "disabled"
    else:
        if ssh:
            assert api.submissions[-1]["action"] == "manage_inference_ssh"
            assert api.submissions[-1]["manage_ssh"]["remote_node_id"] == REMOTE
            assert api.submissions[-1]["manage_ssh"]["operation"] == "restart"
        else:
            assert api.submissions[-1]["action"] == "start_inference_container"
            assert api.submissions[-1]["manage_inference"]["installation_id"] == OLD
        assert api.phase == "active"
