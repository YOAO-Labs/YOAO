"""One independent CPU preview slot inside the existing executor process."""

from __future__ import annotations

from collections.abc import Mapping
from yoao.contracts.inference.os_primitives import lock_fd
import hashlib
import json
import os
from pathlib import Path
import shutil
import threading
import time
from typing import Any
import uuid

import httpx
from yoao.contracts.training.observability import redact_text
from yoao.contracts.training.preview import LIMITS
from yoao.contracts.training.trainer_plugin import (
    TRAINER_PROTOCOL_VERSION,
    PreviewReportV1,
    PreviewSourceV1,
    PreviewSpecV1,
    atomic_write_json,
)

from .dataset_cache import sync_preview_sources
from .files import (
    atomic_json,
    digest_file,
    immutable_copy,
    resumable_download,
    resumable_upload,
)
from .process_identity import (
    capture_process_identity,
    terminate_verified_process,
    verify_physical_process,
)
from .plugin_runner import (
    JobHandle,
    LeaseRetainedError,
    LocalPluginTrustError,
    build_preview_container_spec,
    discover_local_trainer_plugins,
    index_approved_local_plugins,
    launch_container_job,
    launch_local_process,
    preview_container_labels,
    preview_container_name,
    reconcile_container_by_id_or_name,
    reconcile_orphan_containers,
    resolve_approved_local_identity,
    resolve_local_plugin_entrypoint,
)
from .worker import (
    RetiredAttempt,
    StopTraining,
    Supervisor,
    control_client,
    live_group,
    require_upload_response,
    retryable_publication_response,
    stop_process,
)

_LOCAL_CPU_PREVIEW_ENV = {
    "NVIDIA_VISIBLE_DEVICES": "void",
    "CUDA_VISIBLE_DEVICES": "",
    "OMP_NUM_THREADS": "1",
    "OPENBLAS_NUM_THREADS": "1",
    "MKL_NUM_THREADS": "1",
    "POLARS_MAX_THREADS": "1",
    "NUMEXPR_MAX_THREADS": "1",
}


def _extract_preview_image(plugin: Mapping[str, Any]) -> str | None:
    for candidate in (plugin.get("image"), plugin.get("artifact")):
        if isinstance(candidate, str) and candidate.strip():
            return candidate.strip()
        if isinstance(candidate, Mapping):
            for key in ("image", "reference", "oci_reference"):
                value = candidate.get(key)
                if isinstance(value, str) and value.strip():
                    return value.strip()
    return None


def _build_plugin_preview_report(
    assignment: Mapping[str, Any],
    spec: Mapping[str, Any],
    report: PreviewReportV1,
) -> dict[str, Any]:
    details = report.details
    if "mosaic_closed" in details and "policy" in details:
        outputs = []
        for index, item in enumerate(report.outputs):
            meta = item.metadata
            outputs.append(
                {
                    "index": index,
                    "image": f"preview-{index}.png",
                    "sha256": item.sha256,
                    "width": item.width,
                    "height": item.height,
                    "boxes": meta.get("boxes", []),
                    "source_draws": meta.get("source_draws", []),
                    "sources_read": meta.get("sources_read", []),
                    "operations": meta.get("operations", []),
                    "filtered": meta.get("filtered", 0),
                    "clipped": meta.get("clipped", 0),
                }
            )
        return {
            "revision": 1,
            "preview_id": str(assignment["preview_id"]),
            "input_digest": report.input_digest,
            "config_digest": spec["config_digest"],
            "policy": details["policy"],
            "policy_digest": report.policy_digest,
            "seed": spec["seed"],
            "epoch": spec["epoch"],
            "mosaic_closed": bool(details["mosaic_closed"]),
            "native_parameters": details.get("native_parameters")
            or spec.get("native_values")
            or {},
            "transform_parameters": details.get("transform_parameters") or {},
            "source_pool": spec["sources"],
            "pool_summary": spec.get("pool_summary") or {},
            "outputs": outputs,
            "runtime": {
                **report.runtime,
                **(
                    {"image_digest": spec["config"]["image_digest"]}
                    if isinstance(spec.get("config"), Mapping)
                    and spec["config"].get("image_digest") is not None
                    and "image_digest" not in report.runtime
                    else {}
                ),
                "cuda_initialized": False,
            },
        }
    dumped = report.model_dump(mode="json")
    for index, item in enumerate(dumped["outputs"]):
        item["filename"] = f"preview-{index}.png"
    return dumped


class PreviewSupervisor:
    def __init__(self, training):
        self.state = training.state
        self.models = training.models
        self.runtime = dict(training.runtime)
        self.container_runtime = getattr(training, "container_runtime", None)
        self.executor_id, self.boot = training.executor_id, training.boot
        node_id = (
            getattr(training, "node_id", None)
            or os.environ.get("TRAINING_NODE_ID", "local").strip()
            or "local"
        )
        self.node_id = node_id
        self.resource = f"{node_id}/augmentation-preview/cpu-0"
        self.local_plugin_roots = getattr(training, "local_plugin_roots", None)
        self.discovered_local_plugins: list[dict[str, Any]] = []
        self.approved_local_plugins: dict[str, dict[str, Any]] = dict(
            getattr(training, "approved_local_plugins", {}) or {}
        )
        self._has_synced_approved_local_plugins = bool(
            getattr(training, "_has_synced_approved_local_plugins", False)
        )
        self._local_plugins_lock = threading.RLock()
        self.refresh_local_plugins()
        self.redaction_secrets = getattr(training, "redaction_secrets", ())
        self.executor_token = getattr(training, "executor_token", None)
        self.dataset_cache_dir = getattr(
            training, "dataset_cache_dir", self.state / "dataset_cache"
        )
        self.shutdown = training.shutdown
        self.stop_training = threading.Event()
        self.heartbeat_done = threading.Event()
        self.stop_reason = None
        self.journal_path = self.state / "preview-assignment.json"
        self.control_url = training.control_url
        self.client = control_client(
            base_url=training.client.base_url,
            headers=training.client.headers,
            timeout=15,
        )
        self.lock = None
        self.process = None
        self.process_exited = True
        self.publication_blocked = False
        self.preview_deadline_seconds = LIMITS["child_seconds"]

    def api(self, endpoint, payload):
        response = self.client.post(
            self.control_url("previews/" + endpoint), json=payload
        )
        if response.status_code in {404, 409}:
            detail = response.json().get("detail")
            if (
                response.status_code == 404
                or isinstance(detail, dict)
                and detail.get("code") == "stale_preview"
            ):
                raise RetiredAttempt("CPU preview was retired")
        response.raise_for_status()
        return response.json()

    def save(self, journal):
        atomic_json(self.journal_path, journal)
        self.journal_path.chmod(0o600)

    def fence(self, journal):
        return {
            "executor_id": journal["claim"]["executor_id"],
            "boot_id": journal["claim"]["boot_id"],
            "lease_token": journal["assignment"]["lease_token"],
        }

    def endpoint(self, journal, suffix):
        return journal["assignment"]["preview_id"] + "/" + suffix

    def refresh_local_plugins(self) -> list[dict[str, Any]]:
        roots = getattr(self, "local_plugin_roots", None)
        node_id = getattr(self, "node_id", None)
        resource_id = getattr(self, "resource", None)
        discovered = discover_local_trainer_plugins(
            roots, node_id=node_id, resource_id=resource_id
        )
        lock = getattr(self, "_local_plugins_lock", None)
        if lock is not None:
            with lock:
                self.discovered_local_plugins = [dict(item) for item in discovered]
                if isinstance(getattr(self, "runtime", None), dict):
                    self.runtime["discovered_local_plugins"] = [
                        dict(item) for item in discovered
                    ]
        else:
            self.discovered_local_plugins = [dict(item) for item in discovered]
            if isinstance(getattr(self, "runtime", None), dict):
                self.runtime["discovered_local_plugins"] = [
                    dict(item) for item in discovered
                ]
        return discovered

    def sync_approved_local_plugins(
        self, raw_approved: Any
    ) -> dict[str, dict[str, Any]]:
        indexed = index_approved_local_plugins(raw_approved)
        lock = getattr(self, "_local_plugins_lock", None)
        if lock is not None:
            with lock:
                self.approved_local_plugins = indexed
                self._has_synced_approved_local_plugins = True
        else:
            self.approved_local_plugins = indexed
            self._has_synced_approved_local_plugins = True
        return dict(indexed)

    def _approved_local_plugins_snapshot(
        self,
    ) -> tuple[dict[str, dict[str, Any]], bool]:
        lock = getattr(self, "_local_plugins_lock", None)
        if lock is not None:
            with lock:
                return (
                    dict(getattr(self, "approved_local_plugins", {}) or {}),
                    bool(getattr(self, "_has_synced_approved_local_plugins", False)),
                )
        return (
            dict(getattr(self, "approved_local_plugins", {}) or {}),
            bool(getattr(self, "_has_synced_approved_local_plugins", False)),
        )

    def claim(self, journal):
        self.refresh_local_plugins()
        if isinstance(journal.get("claim"), dict):
            journal["claim"]["runtime"] = dict(self.runtime)
        body = self.api("claim", journal["claim"])
        if isinstance(body, Mapping) and "approved_local_plugins" in body:
            self.sync_approved_local_plugins(body["approved_local_plugins"])
        assignment = body.get("assignment")
        if assignment:
            journal["assignment"], journal["phase"] = assignment, "preparing"
            self.save(journal)
        return assignment

    def heartbeat(self, journal):
        assignment = journal.get("assignment") or {}
        lease_ttl = Supervisor._bounded_lease_ttl(
            assignment.get("lease_ttl_seconds"), default=15.0
        )
        lease_deadline = time.monotonic() + lease_ttl
        with control_client(
            base_url=self.client.base_url,
            headers=self.client.headers,
            timeout=min(10.0, max(2.0, lease_ttl * 0.5)),
        ) as client:
            while not self.heartbeat_done.is_set():
                try:
                    response = client.post(
                        self.control_url(
                            "previews/" + self.endpoint(journal, "heartbeat")
                        ),
                        json=self.fence(journal),
                    )
                    if response.status_code in {403, 404}:
                        self.stop_reason = "原生预览执行权限已失效"
                        self.stop_training.set()
                        return
                    if response.status_code == 409:
                        try:
                            detail = response.json().get("detail")
                        except ValueError:
                            detail = None
                        if (
                            isinstance(detail, Mapping)
                            and detail.get("code") == "stale_preview"
                        ):
                            self.stop_reason = "CPU 预览租约已变化，已停止执行"
                            self.stop_training.set()
                            return
                    response.raise_for_status()
                    payload = response.json()
                    if payload["stop"]:
                        self.stop_reason = payload.get("reason") or "已请求取消原生预览"
                        self.stop_training.set()
                    else:
                        lease_ttl = Supervisor._bounded_lease_ttl(
                            payload.get("lease_ttl_seconds"), default=lease_ttl
                        )
                        lease_deadline = time.monotonic() + lease_ttl
                except Exception:
                    if time.monotonic() >= lease_deadline:
                        self.stop_reason = "CPU 预览心跳不可用，已停止执行"
                        self.stop_training.set()
                        return
                self.heartbeat_done.wait(min(2.0, max(0.25, lease_ttl * 0.25)))

    def inventory(self, journal, directory):
        names = [
            f"preview-{index}.png"
            for index in range(journal["assignment"]["spec"]["count"])
        ] + ["report.json"]
        artifacts = []
        for name in names:
            path = directory / name
            bound = (
                LIMITS["report_bytes"]
                if name == "report.json"
                else LIMITS["output_bytes"]
            )
            if not path.is_file() or not 0 < path.stat().st_size <= bound:
                raise ValueError(
                    "Native preview output is missing or exceeds its bound"
                )
            artifacts.append(
                {
                    "name": name,
                    "sha256": digest_file(path),
                    "size_bytes": path.stat().st_size,
                }
            )
        return artifacts

    def finish_body(self, journal):
        return {
            **self.fence(journal),
            "status": journal["outcome"],
            "process_exited": True,
            "error_message": journal.get("error"),
        }

    def reject_publication(self, journal, stage, status=None):
        journal["outcome"] = "failed"
        journal["error"] = f"原生预览产物发布失败：{stage}" + (
            f" 返回 HTTP {status}" if status is not None else " 产物校验未通过"
        )
        journal["publication_rejection"] = {"stage": stage, "status_code": status}
        journal["finish_body"] = self.finish_body(journal)
        journal["phase"] = "finishing"
        self.save(journal)

    def publish(self, journal, directory):
        while not self.shutdown.is_set() and not self.publication_blocked:
            stage = "finish" if "finish_body" in journal else "inventory"
            try:
                if "finish_body" in journal:
                    self.save(journal)
                    self.api(self.endpoint(journal, "finish"), journal["finish_body"])
                    return True
                if self.stop_training.is_set() and journal["outcome"] == "succeeded":
                    journal["outcome"], journal["error"] = (
                        "cancelled",
                        self.stop_reason,
                    )
                if journal["outcome"] == "succeeded":
                    if "artifacts" not in journal:
                        journal["artifacts"] = self.inventory(journal, directory)
                        self.save(journal)
                    stage = "uploads"
                    urls = self.api(
                        self.endpoint(journal, "uploads"),
                        {**self.fence(journal), "artifacts": journal["artifacts"]},
                    )
                    uploaded_map = journal.setdefault("uploaded_artifacts", {})
                    token = getattr(self, "executor_token", None)
                    if not token:
                        secrets = getattr(self, "redaction_secrets", ())
                        token = secrets[0] if secrets else None
                    for artifact in journal["artifacts"]:
                        if self.stop_training.is_set() or self.shutdown.is_set():
                            raise StopTraining()
                        stage = "artifact"
                        name = artifact["name"]
                        prev = uploaded_map.get(name)
                        if (
                            isinstance(prev, Mapping)
                            and prev.get("confirmed") is True
                            and prev.get("sha256") == artifact["sha256"]
                            and prev.get("size_bytes") == artifact["size_bytes"]
                        ):
                            continue
                        path = directory / name
                        if digest_file(path) != artifact["sha256"]:
                            raise ValueError("Local preview output changed")
                        target = urls[name]
                        stage = "storage"
                        response, _ = resumable_upload(
                            path,
                            artifact,
                            target,
                            executor_token=token,
                            timeout=15.0,
                        )
                        require_upload_response(response, target)
                        uploaded_map[name] = {
                            "sha256": artifact["sha256"],
                            "size_bytes": artifact["size_bytes"],
                            "confirmed": True,
                        }
                        self.save(journal)
                journal["finish_body"] = self.finish_body(journal)
                self.save(journal)
                stage = "finish"
                self.api(self.endpoint(journal, "finish"), journal["finish_body"])
                return True
            except RetiredAttempt:
                return True
            except StopTraining:
                journal["outcome"], journal["error"] = (
                    "cancelled",
                    self.stop_reason or "已取消原生预览",
                )
                self.save(journal)
                continue
            except httpx.HTTPStatusError as exc:
                status = exc.response.status_code
                transient = retryable_publication_response(
                    exc.response, storage=stage == "storage"
                )
                if 400 <= status < 500 and not transient:
                    if (
                        stage == "finish"
                        and journal["claim"]["boot_id"] != self.boot
                        and journal.get("outcome") in {"failed", "cancelled"}
                    ):
                        try:
                            self.api(
                                self.endpoint(journal, "recover"),
                                {
                                    **self.fence(journal),
                                    "recovery_boot_id": self.boot,
                                    "exclusive_resource_confirmed": True,
                                    "process_exited": True,
                                    "status": journal["outcome"],
                                    "error_message": journal.get("error")
                                    or "执行器重启后确认旧 CPU 预览进程退出",
                                },
                            )
                            return True
                        except RetiredAttempt:
                            return True
                        except httpx.HTTPStatusError:
                            pass
                    if stage == "finish" and "publication_rejection" in journal:
                        print(
                            f"Failed CPU preview terminal publication rejected (HTTP {status}); "
                            "stopping CPU preview supervisor and retaining its journal "
                            "and lease for operator repair.",
                            flush=True,
                        )
                        self.publication_blocked = True
                        return False
                    self.reject_publication(journal, stage, status)
                    continue
            except (ValueError, FileNotFoundError):
                if stage in {"inventory", "artifact"}:
                    self.reject_publication(journal, stage)
                    continue
            except Exception:
                pass
            self.shutdown.wait(2)
        return False

    def confirm_exit(self):
        if self.process is not None:
            if isinstance(self.process, JobHandle):
                if self.process.is_alive():
                    self.process.stop()
                if self.process.is_alive():
                    raise LeaseRetainedError(
                        "CPU preview job is still alive; retaining lease"
                    )
                self.process.wait()
            else:
                if live_group(self.process.pid):
                    stop_process(self.process)
                if live_group(self.process.pid):
                    raise LeaseRetainedError(
                        "CPU preview group is still alive; retaining lease"
                    )
                self.process.wait()
            self.process = None
            self.process_exited = True
        if not self.process_exited:
            raise LeaseRetainedError("CPU preview exit is unconfirmed; retaining lease")

    def execute(self, journal, *, recovery=False):
        self.confirm_exit()
        effective_recovery = bool(
            recovery
            or journal.get("preview_executed_once")
            or "outcome" in journal
            or "artifacts" in journal
            or "finish_body" in journal
        )
        if effective_recovery:
            container_id = journal.get("container_id")
            container_name = journal.get("container_name")
            if container_id or container_name:
                container_runtime = getattr(self, "container_runtime", None)
                if container_runtime is None:
                    raise LeaseRetainedError(
                        "Container runtime unavailable during preview recovery; retaining lease"
                    )
                reconcile_container_by_id_or_name(
                    container_runtime,
                    container_id=container_id,
                    name=container_name,
                )
            elif (
                isinstance(journal.get("process"), Mapping)
                and "pid" in journal["process"]
            ):
                expected_preview = str(
                    (journal.get("assignment") or {}).get("preview_id") or ""
                )
                if (
                    verify_physical_process(
                        journal["process"],
                        expected_attempt_id=expected_preview or None,
                    )
                    == "alive_same_process"
                ):
                    if not terminate_verified_process(
                        journal["process"],
                        expected_attempt_id=expected_preview or None,
                    ):
                        raise LeaseRetainedError(
                            "Previous CPU preview group is alive; retaining lease"
                        )
        assignment = journal["assignment"]
        directory = self.state / "previews" / assignment["preview_id"]
        directory.mkdir(parents=True, exist_ok=True, mode=0o700)
        self.stop_training.clear()
        self.stop_reason = None
        self.heartbeat_done.clear()
        heartbeat = threading.Thread(
            target=self.heartbeat, args=(journal,), daemon=True
        )
        heartbeat.start()
        try:
            self.execute_owned(journal, directory, recovery=effective_recovery)
        finally:
            self.heartbeat_done.set()
            heartbeat.join(timeout=15)

    def _run_plugin_preview(self, journal: dict[str, Any], directory: Path) -> None:
        assignment = journal["assignment"]
        spec = assignment["spec"]
        plugin = spec["trainer_plugin"]
        if not isinstance(plugin, Mapping):
            raise ValueError("Preview trainer_plugin descriptor must be a mapping")
        plugin_id = plugin.get("plugin_id")
        if not isinstance(plugin_id, str) or not plugin_id.strip():
            raise ValueError("Preview trainer_plugin is missing plugin_id")
        plugin_id = plugin_id.strip()
        execution_mode = plugin.get("execution_mode")
        if execution_mode not in {"container", "local_process"}:
            raise ValueError(
                "Preview execution_mode must be container or local_process"
            )
        container_runtime = getattr(self, "container_runtime", None)
        if execution_mode == "container" and container_runtime is None:
            raise ValueError("Container runtime is unavailable for plugin preview")
        approved_local_identity: dict[str, Any] | None = None
        if execution_mode == "local_process":
            raw_claim_approved = (
                assignment.get("approved_artifact")
                or spec.get("approved_artifact")
                or plugin.get("approved_artifact")
                or assignment.get("artifact_identity")
                or plugin.get("artifact_identity")
            )
            if raw_claim_approved is not None and not isinstance(
                raw_claim_approved, Mapping
            ):
                raise LocalPluginTrustError(
                    "Preview approved_artifact must be a mapping"
                )
            synced_approved, has_synced = self._approved_local_plugins_snapshot()
            approved_local_identity = resolve_approved_local_identity(
                plugin_id,
                synced_approved=synced_approved,
                claim_approved_artifact=raw_claim_approved,
                has_synced_approved=has_synced,
            )
            resolve_local_plugin_entrypoint(
                plugin_id,
                approved_local_identity,
                requested_entrypoint=plugin.get("entrypoint"),
            )
        input_dir = directory / "input"
        output_dir = directory / "output"
        output_dir.mkdir(parents=True, exist_ok=True)
        token = getattr(self, "executor_token", None)
        if not token:
            secrets = getattr(self, "redaction_secrets", ())
            token = secrets[0] if secrets else None
        cache_dir = getattr(self, "dataset_cache_dir", self.state / "dataset_cache")

        def _abort_check() -> None:
            if self.shutdown.is_set() or self.stop_training.is_set():
                raise StopTraining()

        raw_sources, sync_stats = sync_preview_sources(
            cache_root=Path(cache_dir),
            assignment=assignment,
            spec=spec,
            input_dir=input_dir,
            max_source_bytes=LIMITS["source_bytes"],
            downloader=lambda url, dst, sha, limit, exact: resumable_download(
                url,
                dst,
                sha,
                limit,
                exact_size=exact,
                executor_token=token,
                on_abort_check=_abort_check,
            ),
        )
        journal["dataset_sync_stats"] = sync_stats.to_dict()
        preview_sources: list[PreviewSourceV1] = [
            PreviewSourceV1(**item) for item in raw_sources
        ]
        config = spec.get("config") or {}
        base_model = config.get("base_model")
        architecture_id = (
            spec.get("architecture_id")
            or (base_model.get("id") if isinstance(base_model, Mapping) else None)
            or "default"
        )
        preview_spec = PreviewSpecV1(
            protocol_version=TRAINER_PROTOCOL_VERSION,
            preview_id=str(assignment["preview_id"]),
            framework_id=str(
                spec.get("framework_id")
                or config.get("framework_id")
                or config.get("framework")
                or plugin.get("framework_id")
                or plugin_id
            ),
            task=str(spec.get("task") or config.get("task") or "detect"),
            architecture_id=str(architecture_id),
            input_digest=str(assignment["input_digest"]),
            config_digest=str(spec["config_digest"]),
            dataset_snapshot_digest=str(spec["dataset_snapshot_digest"]),
            policy_digest=str(spec["policy_digest"]),
            seed=spec["seed"],
            epoch=spec["epoch"],
            count=spec["count"],
            sources=preview_sources,
            parameters=dict(spec.get("parameters") or config.get("parameters") or {}),
            native_values=dict(spec.get("native_values") or {}),
            pool_summary=dict(spec.get("pool_summary") or {}),
        )
        atomic_write_json(input_dir / "preview-spec.json", preview_spec)
        container_spec = None
        if execution_mode == "container":
            image = _extract_preview_image(plugin)
            if not image:
                raise ValueError("Container preview plugin is missing pinned image")
            entrypoint = plugin.get("entrypoint")
            if not entrypoint:
                raise ValueError("Container preview plugin is missing entrypoint")
            container_spec = build_preview_container_spec(
                resource_id=self.resource,
                preview_id=str(assignment["preview_id"]),
                plugin_id=plugin_id,
                image=image,
                entrypoint=entrypoint,
                input_dir=input_dir,
                output_dir=output_dir,
                models_dir=self.models,
            )
        journal["phase"] = "transforming"
        journal["execution_mode"] = execution_mode
        journal["preview_executed_once"] = True
        if execution_mode == "container":
            journal["container_name"] = preview_container_name(
                self.resource, str(assignment["preview_id"])
            )
            journal["container_labels"] = preview_container_labels(
                resource_id=self.resource,
                preview_id=str(assignment["preview_id"]),
                plugin_id=plugin_id,
            )
        self.save(journal)
        if self.shutdown.is_set() or self.stop_training.is_set():
            raise StopTraining()
        deadline = time.monotonic() + getattr(
            self, "preview_deadline_seconds", LIMITS["child_seconds"]
        )
        handle: JobHandle
        if execution_mode == "container":
            self.process_exited = False
            try:
                handle = self.process = launch_container_job(
                    container_runtime, container_spec, open_logs=False
                )
            except LeaseRetainedError:
                raise
            except Exception:
                reconcile_container_by_id_or_name(
                    container_runtime,
                    container_id=journal.get("container_id"),
                    name=journal.get("container_name"),
                )
                self.process_exited = True
                raise
            journal["container_id"] = handle.container_id
            journal["process"] = {
                "container_id": handle.container_id,
                "container_name": handle.name,
            }
            self.save(journal)
            while handle.poll() is None:
                if (
                    self.shutdown.is_set()
                    or self.stop_training.is_set()
                    or time.monotonic() > deadline
                ):
                    self.stop_reason = (
                        self.stop_reason or "原生预览已停止或超过执行时限"
                    )
                    self.stop_training.set()
                    handle.stop()
                    break
                self.shutdown.wait(0.05)
            if handle.is_alive():
                handle.stop()
            handle.wait()
            self.process = None
            self.process_exited = True
        else:
            with (directory / "preview.log").open("ab") as log:
                self.process_exited = False
                try:
                    assert approved_local_identity is not None
                    handle = self.process = launch_local_process(
                        plugin_id=plugin_id,
                        approved_identity=approved_local_identity,
                        requested_entrypoint=plugin.get("entrypoint"),
                        args=[
                            "preview",
                            "--spec",
                            str((input_dir / "preview-spec.json").resolve()),
                            "--output",
                            str(output_dir.resolve()),
                        ],
                        requires_gpu=False,
                        gpu_uuid=None,
                        lock_fd=self.lock.fileno() if self.lock is not None else None,
                        stdout=log,
                        env_overrides=_LOCAL_CPU_PREVIEW_ENV,
                    )
                except Exception:
                    self.process_exited = True
                    raise
                journal["process"] = capture_process_identity(
                    handle.pid, attempt_id=str(assignment["preview_id"])
                )
                self.save(journal)
                while handle.poll() is None:
                    if (
                        self.shutdown.is_set()
                        or self.stop_training.is_set()
                        or time.monotonic() > deadline
                    ):
                        self.stop_reason = (
                            self.stop_reason or "原生预览已停止或超过执行时限"
                        )
                        self.stop_training.set()
                        handle.stop()
                        break
                    self.shutdown.wait(0.05)
                if handle.is_alive():
                    handle.stop()
                handle.wait()
                self.process = None
                self.process_exited = True
        if self.stop_training.is_set():
            journal["outcome"] = "cancelled"
            journal["error"] = self.stop_reason or "已取消原生预览"
            return
        if handle.returncode != 0:
            journal["outcome"] = "failed"
            journal["error"] = (
                f"原生预览进程退出码 {handle.returncode}；请检查冻结素材与配置"
            )
            return
        report_path = output_dir / "report.json"
        if (
            report_path.is_symlink()
            or not report_path.is_file()
            or not 0 < report_path.stat().st_size <= LIMITS["report_bytes"]
        ):
            raise ValueError("Plugin preview report.json is missing or exceeds bound")
        report = PreviewReportV1.model_validate(json.loads(report_path.read_text()))
        if report.status != "succeeded":
            journal["outcome"] = "failed"
            journal["error"] = redact_text(
                report.failure_message or report.failure_code or "插件预览失败",
                getattr(self, "redaction_secrets", ()),
            )[:1000]
            return
        if report.cuda_initialized is not False:
            raise ValueError("Plugin preview unexpectedly initialized CUDA")
        if report.input_digest != assignment["input_digest"]:
            raise ValueError("Plugin preview report input_digest mismatch")
        if report.policy_digest != spec["policy_digest"]:
            raise ValueError("Plugin preview report policy_digest mismatch")
        if len(report.outputs) != spec["count"]:
            raise ValueError("Plugin preview report output count mismatch")
        resolved_output = output_dir.resolve()
        for index, item in enumerate(report.outputs):
            src = output_dir / item.filename
            if (
                src.is_symlink()
                or not src.is_file()
                or not src.resolve().is_relative_to(resolved_output)
            ):
                raise ValueError(
                    f"Plugin preview output is missing or unsafe: {item.filename}"
                )
            if src.stat().st_size != item.size_bytes or digest_file(src) != item.sha256:
                raise ValueError(
                    f"Plugin preview output digest or size mismatch: {item.filename}"
                )
            immutable_copy(src, directory / f"preview-{index}.png")
        projected = _build_plugin_preview_report(assignment, spec, report)
        atomic_json(directory / "report.json", projected)
        if (directory / "report.json").stat().st_size > LIMITS["report_bytes"]:
            raise ValueError("Projected preview report exceeds its bound")
        journal["outcome"] = "succeeded"

    def execute_owned(self, journal, directory, *, recovery):
        assignment = journal["assignment"]
        try:
            if recovery:
                journal.setdefault("outcome", "failed")
                journal.setdefault("error", "执行器重启；已确认旧 CPU 预览进程退出")
            else:
                if assignment["stop"]:
                    raise StopTraining()
                spec = assignment["spec"]
                if "trainer_plugin" not in spec:
                    raise ValueError(
                        "Preview assignment is missing trainer_plugin descriptor"
                    )
                self._run_plugin_preview(journal, directory)
        except StopTraining:
            journal["outcome"], journal["error"] = (
                "cancelled",
                self.stop_reason or "已取消原生预览",
            )
        except LeaseRetainedError:
            raise
        except Exception as exc:
            self.confirm_exit()
            journal["outcome"], journal["error"] = (
                "failed",
                f"原生预览准备失败：{type(exc).__name__}",
            )
        self.confirm_exit()
        self.save(journal)
        if (
            recovery
            and journal["claim"]["boot_id"] != self.boot
            and journal.get("outcome") in {"failed", "cancelled"}
        ):
            published = self.recover_publication(journal)
        else:
            published = self.publish(journal, directory)
        if published:
            shutil.rmtree(directory)
            self.journal_path.unlink(missing_ok=True)

    def recover_publication(self, journal):
        while not self.shutdown.is_set():
            try:
                self.api(
                    self.endpoint(journal, "recover"),
                    {
                        **self.fence(journal),
                        "recovery_boot_id": self.boot,
                        "exclusive_resource_confirmed": True,
                        "process_exited": True,
                        "status": journal["outcome"],
                        "error_message": journal.get("error")
                        or "执行器重启后确认旧 CPU 预览进程退出",
                    },
                )
                return True
            except RetiredAttempt:
                return True
            except httpx.HTTPStatusError as exc:
                status = exc.response.status_code
                if 400 <= status < 500 and not retryable_publication_response(
                    exc.response, storage=False
                ):
                    self.publication_blocked = True
                    return False
            except Exception:
                pass
            self.shutdown.wait(2)
        return False

    def run(self):
        lock_path = self.state / (
            "preview-cpu-"
            + hashlib.sha256(self.resource.encode()).hexdigest()[:24]
            + ".lock"
        )
        with lock_path.open("a+") as self.lock:
            while not self.shutdown.is_set():
                try:
                    lock_fd(self.lock.fileno(), exclusive=True, blocking=False)
                    break
                except BlockingIOError:
                    self.shutdown.wait(2)
            if not self.shutdown.is_set():
                container_runtime = getattr(self, "container_runtime", None)
                if container_runtime is not None:
                    reconcile_orphan_containers(
                        container_runtime,
                        self.resource,
                        extra_labels={"yoao.trainer.preview": "true"},
                    )
            while not self.shutdown.is_set() and not self.publication_blocked:
                if self.journal_path.exists():
                    journal = json.loads(self.journal_path.read_text())
                    try:
                        if "assignment" not in journal:
                            journal["claim"]["recover_only"] = True
                            if not self.claim(journal):
                                self.journal_path.unlink(missing_ok=True)
                                continue
                        self.execute(
                            journal,
                            recovery=journal["claim"]["boot_id"] != self.boot
                            or journal["phase"] != "preparing",
                        )
                    except RetiredAttempt:
                        self.journal_path.unlink(missing_ok=True)
                    except Exception:
                        self.shutdown.wait(2)
                    continue
                journal = {
                    "claim": {
                        "purpose": "augmentation-preview",
                        "executor_id": self.executor_id,
                        "boot_id": self.boot,
                        "claim_id": str(uuid.uuid4()),
                        "resource_id": self.resource,
                        "runtime": self.runtime,
                    },
                    "phase": "claiming",
                }
                self.save(journal)
                try:
                    if self.claim(journal):
                        self.execute(journal)
                    else:
                        self.journal_path.unlink(missing_ok=True)
                        self.shutdown.wait(2)
                except Exception:
                    self.shutdown.wait(2)
        self.client.close()


def main() -> None:
    Supervisor(role="preview").run()


if __name__ == "__main__":
    main()
