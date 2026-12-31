#!/usr/bin/env python3
"""Audit and migrate runner-owned uv installations through the admin update API.

Run with apps/api/.venv/bin/python. Mount the platform operations directory and
all runner state roots, including those managing SSH nodes. Use the same private
backup directory on every run. Only the runner can change live process state.
"""

from __future__ import annotations

import argparse
from collections.abc import Sequence
from datetime import datetime, timezone
import hashlib
import json
import os
from pathlib import Path
import re
import shutil
import sys
import time
from typing import Any
from urllib.parse import urlsplit
from uuid import UUID, uuid4

SDK = Path(__file__).resolve().parents[2] / "packages/python-sdk/src"
if str(SDK) not in sys.path:
    sys.path.insert(0, str(SDK))

try:
    import httpx
    from yoao._plugin_uv import GitPluginSource, UvPluginError, validate_git_source
    from yoao.contracts.inference.os_primitives import (
        atomic_write_text,
        check_private_path,
        exclusive_file_lock,
        read_private_bytes,
    )
    from yoao.contracts.inference.plugin import PluginProcessLaunchReceipt
    from yoao.contracts.inference.plugin_assets import PluginAssetApprovalState
except ModuleNotFoundError as exc:
    raise SystemExit(f"{exc}. Run with apps/api/.venv/bin/python.") from None

DEPLOY = "/api/v1/admin/plugin-deployments"
INSTALL = "/api/v1/admin/ml-integrations/plugins/installations"
PACKAGE_KEYS = {"package_url", "package_path", "package_sha256"}
SOURCE_KEYS = {"git_source", "local_source"}
CONFIRMATIONS = {
    "confirm_interruption",
    "confirm_permission_expansion",
    "allow_incompatible",
    "confirm_strict_approval",
}
SSH_KEYS = ("ssh_host", "ssh_port", "ssh_username", "expected_host_key_fingerprint")
Doc = dict[str, Any]


class Blocked(Exception):
    """The available evidence is insufficient to authorize or confirm cutover."""


def _require(condition: object, message: str) -> None:
    if not condition:
        raise Blocked(message)


def _uuid(value: Any) -> str:
    _require(isinstance(value, str) and str(UUID(value)) == value, "Invalid UUID")
    return value


def _object(value: Any) -> Doc:
    _require(isinstance(value, dict), "Expected a JSON object")
    return value


def _read(path: Path) -> Doc:
    _require(
        not path.is_symlink() and path.is_file(), f"Missing or unsafe file: {path}"
    )
    try:
        return _object(json.loads(path.read_bytes()))
    except (ValueError, Blocked):
        raise Blocked(f"Invalid JSON object: {path}") from None


def _sha256(value: Any) -> bool:
    return isinstance(value, str) and re.fullmatch("[0-9a-f]{64}", value) is not None


def _source(doc: Doc, allowed_hosts: list[str]) -> Doc:
    keys = SOURCE_KEYS.intersection(doc)
    _require(len(keys) == 1, "Specify exactly one git_source or local_source")
    kind = keys.pop()
    source = _object(doc[kind])
    _require(
        all(isinstance(v, str) and v and v == v.strip() for v in source.values()),
        f"Invalid {kind} fields",
    )
    if kind == "git_source":
        _require(
            set(source) == {"repo", "ref", "subdir", "commit_sha"}
            and urlsplit(source["repo"]).scheme in ("", "https")
            and re.fullmatch("[0-9a-f]{40}", source["commit_sha"]),
            "Git requires an allowed repository, ref, subdir and full commit_sha",
        )
        try:
            validate_git_source(
                GitPluginSource(**source), allowed_git_hosts=allowed_hosts
            )
        except UvPluginError:
            raise Blocked(
                "Git source rejected by the runner's host or path policy"
            ) from None
    else:
        _require(
            set(source) <= {"path", "source_tree_sha256", "offline_bundle_sha256"}
            and Path(source.get("path", "")).is_absolute()
            and ".." not in Path(source["path"]).parts
            and _sha256(source.get("source_tree_sha256"))
            and (
                "offline_bundle_sha256" not in source
                or _sha256(source["offline_bundle_sha256"])
            ),
            "Local sources require an absolute node path and a pinned source_tree_sha256",
        )
    return {kind: source}


def _request(mapping: Doc, allowed_hosts: list[str]) -> Doc:
    _require(
        mapping.get("approved_by_admin") is True,
        "Missing admin approval for the snapshot",
    )
    _require(
        not mapping.keys()
        - SOURCE_KEYS
        - CONFIRMATIONS
        - {"approved_by_admin", "cutover_strategy"},
        "Unexpected migration mapping field",
    )
    source = _source(mapping, allowed_hosts)
    kind, value = next(iter(source.items()))
    body = {
        "migrate_legacy": True,
        "approved_source_snapshot": True,
        f"candidate_{kind}": value,
    }
    for name in CONFIRMATIONS.intersection(mapping):
        _require(isinstance(mapping[name], bool), f"{name} must be a boolean")
        body[name] = mapping[name]
    if "cutover_strategy" in mapping:
        _require(
            mapping["cutover_strategy"] in ("blue_green", "drain_and_replace"),
            "Invalid cutover strategy",
        )
        body["cutover_strategy"] = mapping["cutover_strategy"]
    return body


def _approved_cutover(request: Doc, payload: Doc) -> bool:
    if any(
        payload.get(key, False) is not request.get(key, False) for key in CONFIRMATIONS
    ):
        return False
    requested = request.get("cutover_strategy", "blue_green")
    accepted = payload.get("cutover_strategy")
    if accepted == "blue_green":
        return requested == "blue_green"
    return (
        accepted == "drain_and_replace"
        and requested in ("blue_green", "drain_and_replace")
        and request.get("confirm_interruption") is True
    )


def _installed_source(receipt: Doc, hosts: list[str]) -> Doc | None:
    if (
        not receipt.get("source_kind")
        or receipt.get("package_url")
        or receipt.get("package_sha256")
        or (receipt.get("package_path") and receipt.get("delivery_mode") != "ssh")
    ):
        return None
    source = _source(receipt, hosts)
    kind = receipt["source_kind"]
    digest = receipt.get("source_tree_sha256")
    extras = receipt.get("selected_extras")
    _require(
        kind in source
        and _sha256(digest)
        and (kind != "local_source" or source[kind]["source_tree_sha256"] == digest)
        and receipt.get("source_tier") in ("official", "third_party")
        and isinstance(extras, list)
        and all(isinstance(extra, str) for extra in extras),
        "Incomplete or inconsistent source identity in runner receipt",
    )
    return {
        **source,
        **{
            k: receipt[k]
            for k in (
                "source_kind",
                "source_tree_sha256",
                "lockfile_sha256",
                "device",
                "selected_extras",
                "source_tier",
            )
        },
    }


def _queue(directory: Path) -> tuple[list[Doc], list[str], set[str]]:
    legacy, pending = [], []
    completed = set()
    for path in sorted(directory.iterdir()):
        if path.suffix != ".json" or path.name == "heartbeat.json":
            continue
        doc = _read(path)
        payload = _object(doc["payload"])
        status, action = doc["status"], doc["action"]
        inspection = doc.get("requires_inspection", False)
        _require(
            _uuid(doc["id"]) == path.stem
            and isinstance(action, str)
            and action
            and status in ("queued", "running", "succeeded", "failed", "interrupted")
            and isinstance(inspection, bool),
            f"Invalid deployment job: {path}",
        )
        if not inspection and status not in ("queued", "running"):
            if status == "succeeded" and payload.get("migrate_legacy") is True:
                completed.add(doc["id"])
            continue
        fields = sorted(
            k
            for k, v in payload.items()
            if (k in PACKAGE_KEYS or k.startswith("candidate_package_"))
            and v not in (None, "")
        )
        if fields:
            legacy.append(
                {
                    "id": doc["id"],
                    "action": action,
                    "status": status,
                    "requires_inspection": inspection,
                    "legacy_fields": fields,
                }
            )
        if (
            inspection
            or fields
            or action in ("update_inference_plugin", "deploy_inference_uv")
            or payload.get("runtime_mode") == "uv_venv"
        ):
            pending.append(doc["id"])
    return legacy, pending, completed


def _receipts(roots: Sequence[Path]) -> dict[str, Path]:
    paths = {}
    for root in roots:
        for child in root.iterdir():
            path = child / "receipt.json"
            if not child.is_dir() or not (path.exists() or path.is_symlink()):
                continue
            _require(not child.is_symlink(), f"Unsafe runner state: {child}")
            doc = _read(path)
            if doc.get("phase") == "retired":
                continue
            locator = _object(doc.get("ssh_target", {}))
            mode = locator.get("runtime_mode", doc.get("execution_mode"))
            if mode == "container" or (
                mode is None
                and (
                    _object(doc.get("launch") or {}).get("container_id")
                    or (doc.get("schema_version") == 2 and doc.get("operation_id"))
                )
            ):
                continue
            _require(
                mode == "uv_venv" and doc.get("execution_mode", mode) == mode,
                f"Unknown receipt mode: {path}",
            )
            iid = _uuid(doc["installation_id"])
            _require(iid not in paths, f"Multiple runner receipts for {iid}")
            paths[iid] = path
    return paths


def _owners(nodes: list[Doc], iid: str) -> list[Doc]:
    return [
        node
        for node in nodes
        if iid in node["owned_installations"]
        or any(target["installation_id"] == iid for target in node["ssh_targets"])
    ]


def _tree_digest(directory: Path) -> str:
    """Include the environment and data. Never follow interpreter or cache links."""
    digest = hashlib.sha256()
    for path in sorted(directory.iterdir()):
        digest.update(f"{path.name}\0{path.lstat().st_mode}\0".encode())
        if path.is_symlink():
            digest.update(os.fsencode(os.readlink(path)) + b"\0")
        elif path.is_dir():
            digest.update(_tree_digest(path).encode())
        else:
            _require(path.is_file(), f"Cannot back up special file: {path}")
            with path.open("rb") as stream:
                digest.update(hashlib.file_digest(stream, "sha256").digest())
    return digest.hexdigest()


def _save(path: Path, doc: Doc) -> None:
    atomic_write_text(path, json.dumps(doc, indent=2, sort_keys=True) + "\n")


def _backup(root: Path, instance: Doc, request: Doc) -> Path:
    name = f"{instance['installation_id']}-{uuid4().hex}"
    directory = root / f".preparing-{name}"
    directory.mkdir(mode=0o700)
    original = Path(instance["receipt_path"]).parent
    snapshot = directory / "state"
    shutil.copytree(original, snapshot, symlinks=True)
    digest = _tree_digest(snapshot)
    _require(
        digest == _tree_digest(original), f"Backup verification failed: {snapshot}"
    )
    manifest = directory / "backup-manifest.json"
    _save(
        manifest,
        {
            "created_at": datetime.now(timezone.utc).isoformat(),
            "before": instance,
            "request": request,
            "state_sha256": digest,
        },
    )
    _save(directory / "attempt.json", {"status": "prepared"})
    directory.rename(root / name)
    return root / name / manifest.name


def _smoke(doc: Doc, instance: Doc) -> None:
    _require(
        all(doc.get(key) is True for key in ("ok", "liveness_ok", "fixed_sample_ok"))
        and doc.get("installation_id") == instance["installation_id"]
        and doc.get("registry_id") == instance["registry_id"],
        "Missing or mismatched fixed-sample inference evidence",
    )


class Migration:
    def __init__(self, client: httpx.Client, args: argparse.Namespace):
        self.client = client
        self.roots = args.state_root
        self.operations = args.operations_dir
        self.backups = args.backup_root
        self.timeout = args.timeout_seconds
        self.mappings = _read(args.mapping_file) if args.mapping_file else {}
        for iid in self.mappings:
            _uuid(iid)
            _object(self.mappings[iid])

    def api(
        self, path: str, body: Doc | None = None, *, params: Doc | None = None
    ) -> Any:
        response = self.client.request(
            "GET" if body is None else "POST", path, json=body, params=params
        )
        response.raise_for_status()
        data = response.json()
        return data if path == INSTALL else _object(data)

    def tracked_sources(self) -> dict[str, Doc]:
        return {
            _uuid(item["installation_id"]): item
            for item in self.api(f"{DEPLOY}/updates/status")["items"]
            if item.get("tracked_source")
        }

    def instance(
        self, record: Doc, receipt_path: Path, nodes: list[Doc], tracked: dict[str, Doc]
    ) -> Doc:
        inst = record["installation"]
        iid = _uuid(inst["installation_id"])
        owners = _owners(nodes, iid)
        _require(
            len(owners) == 1 and owners[0]["online"] is True,
            f"No unique online runner for {iid}",
        )
        node = owners[0]
        receipt = _read(receipt_path)
        launch = PluginProcessLaunchReceipt.model_validate(receipt["launch"])
        device = inst["manifest"]["resource"]["device"]
        _require(
            receipt["installation_id"] == iid == str(launch.installation_id)
            and receipt["registry_id"]
            == record["registry_id"]
            == str(launch.registry_id)
            and receipt["lockfile_sha256"] == launch.lockfile_sha256
            and receipt["resource"]
            == inst["resource"]
            == launch.resource.model_dump(mode="json")
            and receipt.get("device", device) == device
            and device in ("cpu", "cuda", "mps")
            and (
                receipt["phase"] == inst["status"]
                or (receipt["phase"] == "active" and inst["status"] == "disabled")
            )
            and inst["status"] in ("active", "disabled")
            and isinstance(inst["manifest"]["plugin_id"], str)
            and inst["manifest"]["plugin_id"]
            and type(inst["revision"]) is int
            and inst["revision"] > 0
            and not receipt.get("requires_inspection")
            and type(receipt["host_port"]) is int
            and 0 < receipt["host_port"] <= 65535,
            f"Runner launch and platform installation disagree for {iid}",
        )
        targets = [t for t in node["ssh_targets"] if t["installation_id"] == iid]
        ssh = None
        if receipt.get("delivery_mode") == "ssh":
            locator = receipt["ssh_target"]
            ssh = {k: locator[k] for k in SSH_KEYS}
            if locator.get("remote_node_id"):
                ssh["remote_node_id"] = _uuid(locator["remote_node_id"])
            _require(
                len(targets) == 1
                and targets[0]["runtime_mode"] == "uv_venv"
                and all(v and targets[0].get(k) == v for k, v in ssh.items()),
                f"SSH target changed for {iid}",
            )
        else:
            _require(
                not targets and not receipt.get("ssh_target"),
                f"SSH ownership mismatch for {iid}",
            )
        hosts = node.get("allowed_git_hosts", ["github.com"])
        source = _installed_source(receipt, hosts)
        if source:
            installed = tracked.get(iid)
            kind = source["source_kind"]
            _require(
                installed is not None
                and installed["installed_source_tree_sha256"]
                == source["source_tree_sha256"]
                and installed["tracked_source"]
                == {kind: source[kind], "source_tier": source["source_tier"]},
                f"Installed source mismatch for {iid}",
            )
        bindings = self.api(f"{DEPLOY}/updates/{iid}/bindings")
        _require(
            all(isinstance(bindings[k], list) for k in ("enabled", "primary")),
            f"Malformed project bindings for {iid}",
        )
        projects = {
            k: sorted(_uuid(p) for p in bindings[k]) for k in ("enabled", "primary")
        }
        assets = PluginAssetApprovalState.model_validate(
            self.api(f"{INSTALL}/{iid}/assets")
        )
        approval = None
        if assets.decision is not None:
            decision = assets.decision
            descriptor = decision.descriptor
            _require(
                descriptor.plugin_id == inst["manifest"]["plugin_id"]
                and descriptor.plugin_version == inst["manifest"]["version"],
                f"Asset identity mismatch for {iid}",
            )
            approved = {
                (item.model_id, tuple(sorted(item.variants.items())))
                for item in decision.approved
            }
            required = {
                asset.path
                for selection in descriptor.selections
                if (selection.model_id, tuple(sorted(selection.variants.items())))
                in approved
                for asset in selection.assets
            }
            _require(
                required <= {asset.path for asset in decision.inventory},
                f"Missing approved weights for {iid}",
            )
            approval = {
                "asset_manifest_sha256": descriptor.asset_manifest_sha256,
                "approved": [
                    {"model_id": model, "variants": dict(variants)}
                    for model, variants in sorted(approved)
                ],
            }
        return {
            "installation_id": iid,
            "registry_id": record["registry_id"],
            "plugin_id": inst["manifest"]["plugin_id"],
            "plugin_version": inst["manifest"]["version"],
            "revision": inst["revision"],
            "status": inst["status"],
            "device": device,
            "resource": inst["resource"],
            "host_port": receipt["host_port"],
            "deployment": node["deployment"],
            "runner_id": node["runner_id"],
            "ssh_target": ssh,
            "receipt_path": str(receipt_path),
            "installed_source": source,
            "project_bindings": projects,
            "weight_approvals": approval,
        }

    def probe(self, instance: Doc) -> None:
        iid = instance["installation_id"]
        probe = self.api(f"{INSTALL}/{iid}/probe", {})
        _require(
            probe["healthy"] is True
            and probe["matches_manifest"] is True
            and probe["execution_mode"] == "uv_venv"
            and probe["status"] == "active"
            and all(
                probe[k] == instance[k]
                for k in ("installation_id", "registry_id", "device")
            ),
            f"Platform health, device or manifest check failed for {iid}",
        )

    def attempts(self) -> tuple[list[Path], set[str]]:
        result, verified = [], set()
        for directory in sorted(self.backups.iterdir()):
            if directory.name == ".migration.lock" or directory.name.startswith(
                ".preparing-"
            ):
                continue
            check_private_path(directory, expect_dir=True)
            manifest = directory / "backup-manifest.json"
            attempt = _read(directory / "attempt.json")
            state = attempt["status"]
            _require(
                manifest.is_file()
                and state
                in (
                    "prepared",
                    "pending",
                    "migrated",
                    "failed_restored",
                    "rejected",
                    "unchanged",
                ),
                f"Incomplete backup: {directory}",
            )
            if state == "pending":
                result.append(manifest)
            elif state in ("migrated", "unchanged"):
                verified.add(_uuid(attempt["job_id"]))
        return result, verified

    def inventory(self) -> Doc:
        legacy, pending_jobs, completed = _queue(self.operations)
        receipts = _receipts(self.roots)
        status = self.api(f"{DEPLOY}/status")
        _require(
            isinstance(status["requires_inspection"], bool), "Invalid runner status"
        )
        for job in status["jobs"]:
            if job["status"] in ("running", "queued") or job.get("requires_inspection"):
                _require(
                    (self.operations / f"{_uuid(job['id'])}.json").is_file(),
                    "Active platform job missing from --operations-dir",
                )
        installations = self.api(INSTALL)
        _require(isinstance(installations, list), "Invalid platform inventory")
        tracked = self.tracked_sources()
        for node in status["nodes"]:
            for target in node["ssh_targets"]:
                if target["runtime_mode"] == "uv_venv":
                    _require(
                        target["installation_id"] in receipts,
                        "SSH runner target missing from mounted receipts",
                    )
        instances = []
        for record in installations:
            inst = record["installation"]
            if inst["execution_mode"] != "uv_venv" or inst["status"] == "retired":
                continue
            iid = _uuid(inst["installation_id"])
            _require(
                iid in receipts,
                f"Missing runner receipt for live uv installation {iid}",
            )
            item = self.instance(record, receipts.pop(iid), status["nodes"], tracked)
            if item["installed_source"]:
                item["classification"] = "source_native"
                if item["status"] == "active":
                    self.probe(item)
            else:
                try:
                    _require(
                        item["status"] == "active",
                        "Start the legacy instance before migration",
                    )
                    node = _owners(status["nodes"], iid)[0]
                    item["request"] = _request(
                        self.mappings.get(iid, {}),
                        node.get("allowed_git_hosts", ["github.com"]),
                    )
                    item["classification"] = "legacy_mappable"
                except Blocked as exc:
                    item["classification"] = "legacy_unmappable"
                    item["legacy_reason"] = str(exc)
            instances.append(item)
        _require(not receipts, f"Unmatched live runner receipts: {sorted(receipts)}")
        unresolved, verified = self.attempts()
        unverified = sorted(completed - verified)
        unmigrated = sum(item["installed_source"] is None for item in instances)
        return {
            "instances": instances,
            "legacy_jobs": legacy,
            "legacy_package_job_count": len(legacy),
            "unmigrated_legacy_count": unmigrated,
            "pending_jobs": pending_jobs,
            "requires_inspection": status["requires_inspection"],
            "pending_migrations": [str(p) for p in unresolved],
            "unverified_migration_jobs": unverified,
            "cutover_ready": not (
                unmigrated
                or unresolved
                or unverified
                or pending_jobs
                or status["requires_inspection"]
            ),
        }

    def wait(self, job_id: str, before: Doc, action: str, request: Doc) -> Doc:
        raw = _read(self.operations / f"{_uuid(job_id)}.json")
        payload = _object(raw["payload"])
        update = action == "update_inference_plugin"
        _require(
            raw["id"] == job_id
            and raw["action"] == action
            and raw["runner_id"] == before["runner_id"]
            and raw["deployment"] == before["deployment"]
            and payload["installation_id"] == before["installation_id"]
            and (not update or _approved_cutover(request, payload))
            and all(
                type(payload.get(k)) is type(v) and payload[k] == v
                for k, v in request.items()
                if not (update and k == "cutover_strategy")
            ),
            f"Deployment job {job_id} is not the approved operation",
        )
        deadline = time.monotonic() + self.timeout
        while True:
            job = self.api(f"{DEPLOY}/jobs/{job_id}")
            _require(
                job["id"] == job_id
                and job["action"] == action
                and job["deployment"] == before["deployment"]
                and job["requires_inspection"] is False,
                f"Job {job_id} changed target or requires inspection",
            )
            if job["status"] in ("succeeded", "failed"):
                return job
            _require(
                job["status"] in ("queued", "running"),
                f"Unexpected status for {job_id}",
            )
            _require(
                time.monotonic() < deadline,
                f"Job {job_id} still pending; rerun migrate to resume",
            )
            time.sleep(1)

    def current(self, iid: str, before: Doc) -> Doc:
        record = self.api(f"{INSTALL}/{_uuid(iid)}")
        _require(
            record["installation"]["execution_mode"] == "uv_venv"
            and record["installation"]["installation_id"] == iid,
            f"Unexpected installation {iid}",
        )
        paths = _receipts(self.roots)
        _require(iid in paths, f"Missing runner receipt for {iid}")
        nodes = self.api(f"{DEPLOY}/status")["nodes"]
        deadline = time.monotonic() + min(self.timeout, 30)
        while (
            iid != before["installation_id"]
            and not _owners(nodes, iid)
            and time.monotonic() < deadline
        ):
            time.sleep(1)
            nodes = self.api(f"{DEPLOY}/status")["nodes"]
        current = self.instance(record, paths[iid], nodes, self.tracked_sources())
        for key in (
            "deployment",
            "runner_id",
            "plugin_id",
            "device",
            "resource",
            "project_bindings",
            "weight_approvals",
        ):
            _require(current[key] == before[key], f"{key} changed for {iid}")
        ssh = before["ssh_target"]
        _require(
            bool(ssh) == bool(current["ssh_target"])
            and all(current["ssh_target"].get(k) == v for k, v in (ssh or {}).items()),
            f"SSH target changed for {iid}",
        )
        return current

    def verify_cutover(self, job: Doc, before: Doc, request: Doc) -> str:
        result = job["result"]
        iid = before["installation_id"]
        candidate = _uuid(result["candidate_installation_id"])
        _require(
            result["outcome"] == "succeeded"
            and result["execution_mode"] == "uv_venv"
            and result["previous_installation_id"] == iid != candidate
            and result["active_installation_id"]
            == result["installation_id"]
            == candidate
            and result["routing_switches"] == 1
            and not result.get("traffic_halted"),
            "Runner did not report a successful replacement",
        )
        identity = {
            "job_id": job["id"],
            "previous_installation_id": iid,
            "candidate_installation_id": candidate,
        }
        deadline = time.monotonic() + min(self.timeout, 30)
        while True:
            evidence = self.api(
                f"{DEPLOY}/runners/installations/cutover-status", params=identity
            )
            if (
                evidence["committed"]
                or evidence.get("abandoned")
                or time.monotonic() >= deadline
            ):
                break
            time.sleep(1)
        projects = sorted(set().union(*before["project_bindings"].values()))
        _require(
            all(evidence[k] == v for k, v in identity.items())
            and evidence["committed"] is True
            and evidence["evidence_consistent"] is True
            and evidence["candidate_status"] == "active"
            and evidence["previous_status"] == "retired"
            and evidence["previous_referenced_project_ids"] == []
            and sorted(evidence["candidate_referenced_project_ids"]) == projects
            and sorted(evidence["cutover_result"]["migrated_project_ids"])
            == sorted(result["migrated_project_ids"]),
            f"Pending retirement or inconsistent platform cutover for {job['id']}",
        )
        current = self.current(candidate, before)
        source = current["installed_source"]
        _require(
            current["status"] == "active"
            and current["registry_id"] != before["registry_id"]
            and current["receipt_path"] != before["receipt_path"]
            and source
            and all(result.get(k) == v for k, v in source.items())
            and request.get("candidate_" + source["source_kind"])
            == source[source["source_kind"]],
            "Candidate receipt, runner result and approved snapshot do not match",
        )
        _smoke(result["smoke_test"], current)
        self.probe(current)
        return candidate

    def recover(
        self,
        manifest: Path,
        attempt: Doc,
        before: Doc,
        job: Doc,
        *,
        restore: bool,
        restart_job_id: str | None,
    ) -> str:
        result = job.get("result") or {}
        iid = before["installation_id"]
        current = self.current(iid, before)
        _require(
            all(
                current[k] == before[k]
                for k in (
                    "registry_id",
                    "plugin_version",
                    "host_port",
                    "receipt_path",
                    "installed_source",
                )
            ),
            "Original installation identity changed; refusing recovery",
        )
        original = _read(manifest.parent / "state/receipt.json")
        receipt = _read(Path(current["receipt_path"]))
        _require(
            all(
                receipt.get(k) == original.get(k)
                for k in (
                    "lockfile_sha256",
                    "entrypoint",
                    "venv_path",
                    "package_dir",
                    *PACKAGE_KEYS,
                )
            ),
            "Original runtime changed",
        )
        unchanged = not result or result.get("outcome") in (
            "deferred_busy",
            "no_change",
        )
        if unchanged:
            _require(
                receipt == original
                and current["revision"] == before["revision"]
                and (
                    not result
                    or (
                        result["active_installation_id"]
                        == result["previous_installation_id"]
                        == iid
                        and result["candidate_installation_id"] is None
                    )
                ),
                "Unconfirmed original installation",
            )
        elif result.get("outcome") == "rollback_failed_halted":
            _require(
                restore
                and result["traffic_halted"] is True
                and result["previous_installation_id"] == iid,
                f"Traffic halted; inspect the runner and use restore --backup-manifest {manifest}",
            )
            ssh = current["ssh_target"]
            action = "manage_inference_ssh" if ssh else "start_inference_container"
            if "restart_request" not in attempt:
                _require(
                    not restart_job_id and current["status"] == "disabled",
                    "Only a disabled original can be restarted",
                )
                payload = {
                    "installation_id": iid,
                    "expected_revision": current["revision"],
                }
                if ssh:
                    payload.update(
                        operation="restart",
                        runtime_mode="uv_venv",
                        remote_node_id=ssh["remote_node_id"],
                    )
                attempt["restart_request"] = payload
                _save(manifest.parent / "attempt.json", attempt)
                restart = self.api(
                    f"{DEPLOY}/jobs",
                    {
                        "action": action,
                        "expected_deployment": before["deployment"],
                        "expected_runner_id": before["runner_id"],
                        "manage_ssh" if ssh else "manage_inference": payload,
                    },
                )
                attempt["restart_id"] = _uuid(restart["id"])
                _save(manifest.parent / "attempt.json", attempt)
            restart_id = attempt.get("restart_id") or restart_job_id
            _require(
                restart_id,
                "Restart submission uncertain; inspect the queue and supply --restart-job-id",
            )
            restart = self.wait(restart_id, before, action, attempt["restart_request"])
            _require(
                restart["status"] == "succeeded"
                and restart["result"]["installation_id"] == iid
                and restart["result"]["status"] == "active",
                "Runner restart failed",
            )
            current = self.current(iid, before)
            _require(
                current["registry_id"] == before["registry_id"]
                and current["installed_source"] is None
                and current["plugin_version"] == before["plugin_version"],
                "Restart did not restore the original installation",
            )
        else:
            _require(
                result.get("outcome") == "rolled_back"
                and result["rolled_back"] is True
                and result["traffic_halted"] is False
                and result["active_installation_id"]
                == result["previous_installation_id"]
                == iid,
                "Runner did not confirm rollback; inspect the original job",
            )
        _require(current["status"] == "active", "Original is not active")
        self.probe(current)
        _smoke(
            self.api(f"{DEPLOY}/runners/installations/{iid}/fixed-sample-smoke", {}),
            current,
        )
        return "unchanged" if unchanged else "failed_restored"

    def finish(
        self,
        manifest: Path,
        *,
        submit: bool = False,
        restore: bool = False,
        job_id: str | None = None,
        restart_job_id: str | None = None,
        restart_runner_id: str | None = None,
    ) -> Doc:
        check_private_path(manifest.parent, expect_dir=True)
        snapshot = _read(manifest)
        before, request = snapshot["before"], snapshot["request"]
        iid = _uuid(before["installation_id"])
        state = manifest.parent / "attempt.json"
        attempt = _read(state)
        _require(
            attempt["status"] == ("prepared" if submit else "pending"),
            "Unexpected migration state",
        )
        if submit:
            current = self.current(iid, before)
            _require(
                current["status"] == "active"
                and current["revision"] == before["revision"]
                and _read(Path(current["receipt_path"]))
                == _read(manifest.parent / "state/receipt.json"),
                "Original installation changed during backup",
            )
            attempt["status"] = "pending"
            _save(state, attempt)
            try:
                accepted = self.api(f"{DEPLOY}/updates/{iid}/apply", request)
            except httpx.HTTPStatusError as exc:
                if exc.response.status_code in (400, 401, 403, 404, 409, 422):
                    _save(state, {"status": "rejected"})
                raise
            attempt["job_id"] = _uuid(accepted["id"])
            _save(state, attempt)
        else:
            _require(
                _tree_digest(manifest.parent / "state") == snapshot["state_sha256"],
                "Backup verification failed",
            )
        identifier = attempt.get("job_id") or job_id
        _require(
            identifier,
            f"Submission uncertain for {iid}. Inspect the queue and supply --job-id; do not resubmit",
        )
        job = self.wait(
            identifier,
            before,
            "update_inference_plugin",
            {**request, "expected_revision": before["revision"]},
        )
        if "job_id" not in attempt:
            attempt["job_id"] = identifier
            _save(state, attempt)
        outcome = {
            "installation_id": iid,
            "job_id": identifier,
            "backup_manifest": str(manifest),
        }
        if job["status"] == "succeeded" and job["result"]["outcome"] not in (
            "deferred_busy",
            "no_change",
        ):
            _require(
                not restore,
                "Cannot restore a committed update; migrate resumes verification",
            )
            candidate = self.verify_cutover(job, before, request)
            outcome.update(status="migrated", candidate_installation_id=candidate)
        else:
            if restart_runner_id:
                _require(
                    restore
                    and (job.get("result") or {}).get("outcome")
                    == "rollback_failed_halted",
                    "A new runner session is only valid for a halted restore",
                )
                before = {**before, "runner_id": restart_runner_id}
            outcome["status"] = self.recover(
                manifest,
                attempt,
                before,
                job,
                restore=restore,
                restart_job_id=restart_job_id,
            )
        _save(state, outcome)
        return outcome

    def migrate(self, job_id: str | None) -> Doc:
        outcomes = []
        pending, _ = self.attempts()
        _require(
            len(pending) <= 1 and (not job_id or pending),
            "Expected one pending migration for --job-id",
        )
        if pending:
            outcomes.append(self.finish(pending[0], job_id=job_id))
        report = self.inventory()
        if not (
            report["pending_jobs"]
            or report["requires_inspection"]
            or report["unverified_migration_jobs"]
        ) and all(item["status"] == "migrated" for item in outcomes):
            for item in report["instances"]:
                if item["classification"] != "legacy_mappable":
                    continue
                manifest = _backup(self.backups, item, item["request"])
                outcomes.append(self.finish(manifest, submit=True))
                if outcomes[-1]["status"] != "migrated":
                    break
            if outcomes:
                report = self.inventory()
        return {**report, "outcomes": outcomes}


def main(argv: Sequence[str] | None = None) -> int:
    parser = argparse.ArgumentParser(
        description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter
    )
    commands = parser.add_subparsers(dest="command", required=True)
    common = argparse.ArgumentParser(add_help=False)
    common.add_argument(
        "--state-root",
        type=Path,
        action="append",
        required=True,
        help="runner state directory; repeat for each runner",
    )
    common.add_argument(
        "--operations-dir",
        type=Path,
        required=True,
        help="platform deployment queue directory",
    )
    common.add_argument(
        "--backup-root",
        type=Path,
        required=True,
        help="dedicated private directory (mkdir -m 700); reuse across runs",
    )
    common.add_argument(
        "--api-url",
        required=True,
        help="platform origin, e.g. https://platform.example",
    )
    common.add_argument(
        "--api-token-file",
        type=Path,
        help="private super-admin bearer token file; defaults to YOAO_API_TOKEN",
    )
    common.add_argument(
        "--timeout-seconds",
        type=int,
        default=3600,
        help="maximum wait per job; rerun migrate to resume",
    )
    common.add_argument(
        "--mapping-file",
        type=Path,
        help='JSON keyed by installation UUID: {"<id>": {"approved_by_admin": true, "local_source": {"path": "/node/source", "source_tree_sha256": "..."}}}; or git_source with repo/ref/subdir/commit_sha. Set confirm_interruption, confirm_permission_expansion, confirm_strict_approval or allow_incompatible explicitly if needed.',
    )
    commands.add_parser(
        "inventory",
        parents=[common],
        help="audit receipts, platform installations, approvals and pending jobs",
    )
    migrate = commands.add_parser(
        "migrate",
        parents=[common],
        help="resume a prior job or apply approved mappings, one at a time",
    )
    migrate.add_argument(
        "--job-id", help="attach a verified queue job after a lost submission response"
    )
    restore = commands.add_parser(
        "restore",
        parents=[common],
        help="verify runner rollback or restart a halted original; never overwrite receipts",
    )
    restore.add_argument("--backup-manifest", type=Path, required=True)
    restore.add_argument(
        "--restart-runner-id",
        help="explicitly approve the new session of the same deployment after a runner restart",
    )
    restore.add_argument(
        "--restart-job-id", help="attach the runner restart job after a lost response"
    )
    args = parser.parse_args(argv)
    try:
        origin = urlsplit(args.api_url)
        _require(
            origin.hostname
            and not origin.username
            and not origin.password
            and not origin.query
            and not origin.fragment
            and origin.path in ("", "/")
            and (
                origin.scheme == "https"
                or (
                    origin.scheme == "http"
                    and origin.hostname in ("127.0.0.1", "::1", "localhost")
                )
            ),
            "Use a platform HTTPS origin or loopback HTTP URL",
        )
        token = (
            read_private_bytes(args.api_token_file).decode()
            if args.api_token_file
            else os.getenv("YOAO_API_TOKEN", "")
        ).strip()
        _require(
            token and not any(c.isspace() for c in token),
            "Supply a super-admin token via YOAO_API_TOKEN or --api-token-file",
        )
        _require(args.timeout_seconds > 0, "--timeout-seconds must be positive")
        for directory in [*args.state_root, args.operations_dir, args.backup_root]:
            _require(
                directory.is_dir() and not directory.is_symlink(),
                f"Missing or unsafe directory: {directory}",
            )
        check_private_path(args.backup_root, expect_dir=True)
        args.backup_root = args.backup_root.resolve()
        args.state_root = [root.resolve() for root in args.state_root]
        _require(
            not any(
                args.backup_root.is_relative_to(root)
                for root in (*args.state_root, args.operations_dir.resolve())
            ),
            "Backups must be outside runner state and queue directories",
        )
        with httpx.Client(
            base_url=args.api_url,
            headers={"Authorization": f"Bearer {token}"},
            trust_env=False,
            timeout=min(120, args.timeout_seconds),
        ) as client:
            migration = Migration(client, args)
            if args.command == "inventory":
                report = migration.inventory()
            else:
                with exclusive_file_lock(
                    args.backup_root / ".migration.lock", blocking=False
                ):
                    if args.command == "restore":
                        manifest = args.backup_manifest.resolve()
                        pending, _ = migration.attempts()
                        _require(
                            manifest in pending,
                            "Restore requires a pending migration in --backup-root",
                        )
                        outcome = migration.finish(
                            manifest,
                            restore=True,
                            restart_job_id=args.restart_job_id,
                            restart_runner_id=args.restart_runner_id,
                        )
                        report = {"outcomes": [outcome], "cutover_ready": False}
                    else:
                        report = migration.migrate(args.job_id)
        code = 0 if report["cutover_ready"] or args.command == "restore" else 2
    except (
        Blocked,
        OSError,
        httpx.HTTPError,
        httpx.InvalidURL,
        ValueError,
        KeyError,
        TypeError,
    ) as exc:
        if isinstance(exc, (Blocked, OSError, httpx.HTTPStatusError)):
            error = str(exc)
        elif isinstance(exc, httpx.RequestError):
            error = f"Platform request failed ({type(exc).__name__}); inspect pending jobs before resuming"
        elif isinstance(exc, KeyError):
            error = f"Missing required evidence field {exc}"
        else:
            error = f"Invalid or unavailable migration evidence ({type(exc).__name__})"
        report = {"cutover_ready": False, "error": error}
        code = 2
    print(json.dumps(report, indent=2, ensure_ascii=False))
    return code


if __name__ == "__main__":
    raise SystemExit(main())
