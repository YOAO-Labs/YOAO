"""Private file queue shared by the API and the explicitly deployed host plugin-deployer runner."""

from __future__ import annotations

from collections.abc import Mapping, Sequence
from contextlib import contextmanager
from datetime import UTC, datetime
import fcntl
import json
import os
from pathlib import Path
import re
import stat
import tempfile
import time
from typing import Any, Literal
import uuid

DeployAction = Literal[
    "deploy_inference_container",
    "start_inference_container",
    "stop_inference_container",
    "retire_inference_container",
    "onboard_trainer_container",
]

DeployPhase = Literal[
    "queued",
    "validating",
    "pulling",
    "preparing",
    "describing",
    "qualifying",
    "activating",
    "stopping",
    "retiring",
    "complete",
]

DEPLOY_ACTIONS: frozenset[str] = frozenset(
    {
        "deploy_inference_container",
        "start_inference_container",
        "stop_inference_container",
        "retire_inference_container",
        "onboard_trainer_container",
    }
)

DEPLOY_PHASES: frozenset[str] = frozenset(
    {
        "queued",
        "validating",
        "pulling",
        "preparing",
        "describing",
        "qualifying",
        "activating",
        "stopping",
        "retiring",
        "complete",
    }
)

TERMINAL_STATUSES: frozenset[str] = frozenset({"succeeded", "failed", "interrupted"})
_OCI_DIGEST_RE = re.compile(r"^[^@\s]+@sha256:[0-9a-f]{64}$")
_NETWORK_NAME_RE = re.compile(r"^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,127}$")
_GPU_UUID_RE = re.compile(
    r"^GPU-[a-fA-F0-9]{8}-[a-fA-F0-9]{4}-[a-fA-F0-9]{4}-[a-fA-F0-9]{4}-[a-fA-F0-9]{12}$"
)
HEARTBEAT_TTL_SECONDS = 20.0


def utc_now_iso() -> str:
    return datetime.now(UTC).isoformat()


def plugin_deploy_operations_directory() -> Path:
    from app.config import settings

    parents = Path(__file__).resolve().parents
    default = (
        parents[4] / "data/plugin-deployer"
        if len(parents) > 4
        else Path("/run/aap-plugin-deployer")
    )
    return Path(
        getattr(settings, "plugin_deploy_operations_dir", None)
        or os.environ.get("PLUGIN_DEPLOY_OPERATIONS_DIR")
        or default
    )


def extract_oci_registry_host(image_ref: str) -> str:
    """Extract normalized lowercase registry host from a digest-pinned OCI image reference."""
    if not isinstance(image_ref, str) or not _OCI_DIGEST_RE.fullmatch(image_ref):
        raise ValueError("容器镜像必须固定为 @sha256:<64位十六进制摘要> 格式")
    name_part = image_ref.split("@", 1)[0]
    first, sep, rest = name_part.partition("/")
    if not sep or not rest:
        return "docker.io"
    if "." in first or ":" in first or first == "localhost":
        return first.lower()
    return "docker.io"


def validate_digest_pinned_image(
    image_ref: str, allowed_image_hosts: Sequence[str]
) -> str:
    """Validate that an OCI image is digest-pinned and hosted on an allowed registry."""
    cleaned = image_ref.strip()
    host = extract_oci_registry_host(cleaned)
    normalized_allowed = {
        h.strip().lower()
        for h in allowed_image_hosts
        if isinstance(h, str) and h.strip()
    }
    if not normalized_allowed or host not in normalized_allowed:
        raise ValueError(f"镜像仓库主机 {host!r} 不在宿主机部署器允许的镜像源白名单中")
    return cleaned


class DeployerConflict(Exception):
    def __init__(self, job_id: str) -> None:
        self.job_id = job_id
        super().__init__(job_id)


class DeployerUnavailable(Exception):
    pass


class DeployerTargetChanged(Exception):
    pass


class DeployerValidationError(ValueError):
    pass


class PluginDeployJobStore:
    """0700 no-symlink flock-serialized private file queue for plugin deployment jobs."""

    def __init__(self, directory: str | Path) -> None:
        self.directory = Path(directory).absolute()

    def prepare(self) -> None:
        if self.directory.resolve() != self.directory:
            raise ValueError("Private plugin deploy queue must not use symlinks")
        self.directory.mkdir(mode=0o700, parents=True, exist_ok=True)
        fd = os.open(self.directory, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW)
        try:
            info = os.fstat(fd)
            if os.geteuid() not in {0, info.st_uid}:
                raise PermissionError("Private queue owner mismatch")
            os.fchmod(fd, 0o700)
        finally:
            os.close(fd)

    @contextmanager
    def lock(self, name: str = "queue.lock", blocking: bool = True):
        self.prepare()
        fd = os.open(
            self.directory / name,
            os.O_RDWR | os.O_CREAT | os.O_NOFOLLOW | os.O_NONBLOCK,
            0o600,
        )
        try:
            if not stat.S_ISREG(os.fstat(fd).st_mode):
                raise PermissionError("Queue lock must be a regular file")
            if os.geteuid() == 0:
                info = self.directory.stat()
                os.fchown(fd, info.st_uid, info.st_gid)
            fcntl.flock(fd, fcntl.LOCK_EX | (0 if blocking else fcntl.LOCK_NB))
            yield
        finally:
            os.close(fd)

    def read(self, name: str) -> dict[str, Any]:
        fd = os.open(self.directory / name, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK)
        with os.fdopen(fd, "rb") as stream:
            info = os.fstat(stream.fileno())
            if (
                not stat.S_ISREG(info.st_mode)
                or info.st_mode & 0o077
                or info.st_uid != self.directory.stat().st_uid
            ):
                raise PermissionError("Unsafe private queue file")
            raw = stream.read(1048577)
            if len(raw) > 1048576:
                raise ValueError("Queue document exceeds limit")
            data = json.loads(raw)
            if not isinstance(data, dict):
                raise ValueError("Queue document must be a JSON object")
            return data

    def write(self, name: str, value: Mapping[str, Any]) -> None:
        self.prepare()
        fd, path = tempfile.mkstemp(prefix=".write-", dir=self.directory)
        try:
            with os.fdopen(fd, "w", encoding="utf-8") as stream:
                if os.geteuid() == 0:
                    info = self.directory.stat()
                    os.fchown(stream.fileno(), info.st_uid, info.st_gid)
                json.dump(value, stream, ensure_ascii=False)
                stream.flush()
                os.fsync(stream.fileno())
            os.replace(path, self.directory / name)
            directory_fd = os.open(self.directory, os.O_RDONLY | os.O_DIRECTORY)
            try:
                os.fsync(directory_fd)
            finally:
                os.close(directory_fd)
        finally:
            Path(path).unlink(missing_ok=True)

    @staticmethod
    def validate_job(job: Mapping[str, Any], job_id: str) -> None:
        if (
            not isinstance(job, Mapping)
            or job.get("id") != job_id
            or job.get("action") not in DEPLOY_ACTIONS
            or job.get("status") not in TERMINAL_STATUSES | {"queued", "running"}
            or job.get("phase") not in DEPLOY_PHASES
        ):
            raise ValueError("Invalid plugin deploy job document")
        for key in ("created_at", "updated_at"):
            datetime.fromisoformat(str(job[key]))
        if (
            not isinstance(job.get("deployment"), str)
            or not isinstance(job.get("runner_id"), str)
            or not isinstance(job.get("submitted"), bool)
            or not isinstance(job.get("events"), list)
            or not isinstance(job.get("payload"), dict)
            or (job.get("error") is not None and not isinstance(job["error"], str))
            or not isinstance(job.get("requires_inspection", False), bool)
            or (
                job.get("requested_by_id") is not None
                and not isinstance(job["requested_by_id"], str)
            )
            or (
                job.get("requested_by_role") is not None
                and not isinstance(job["requested_by_role"], str)
            )
        ):
            raise ValueError("Invalid plugin deploy job metadata")
        for event in job["events"]:
            if (
                not isinstance(event, Mapping)
                or not isinstance(event.get("message"), str)
                or not isinstance(event.get("at"), str)
                or event.get("kind") not in {"info", "success", "error"}
            ):
                raise ValueError("Invalid plugin deploy job event")

    def jobs(self) -> list[dict[str, Any]]:
        if not self.directory.exists():
            return []
        jobs: list[dict[str, Any]] = []
        for path in self.directory.glob("*.json"):
            if path.stem == "heartbeat":
                continue
            try:
                job_id = str(uuid.UUID(path.stem))
                job = self.read(f"{job_id}.json")
                self.validate_job(job, job_id)
                jobs.append(job)
            except (KeyError, TypeError) as exc:
                raise ValueError("Invalid plugin deploy queue document") from exc
        return sorted(jobs, key=lambda j: j["created_at"], reverse=True)

    def heartbeat(self) -> dict[str, Any] | None:
        try:
            hb = self.read("heartbeat.json")
            if (
                not isinstance(hb.get("deployment"), str)
                or not isinstance(hb.get("runner_id"), str)
                or not isinstance(hb.get("timestamp"), (int, float))
                or not isinstance(hb.get("allowed_image_hosts"), list)
                or not isinstance(hb.get("docker_network"), str)
                or not isinstance(hb.get("allowed_ports"), list)
                or not isinstance(hb.get("available_gpus"), list)
                or not isinstance(hb.get("owned_installations"), list)
            ):
                return None
            net = hb["docker_network"]
            if not _NETWORK_NAME_RE.fullmatch(net) or net == "host":
                return None
            age = time.time() - float(hb["timestamp"])
            if not (-2.0 <= age < HEARTBEAT_TTL_SECONDS):
                return None
            return hb
        except (OSError, ValueError, KeyError, TypeError):
            return None

    def status(self) -> dict[str, Any]:
        hb = self.heartbeat()
        try:
            jobs = self.jobs()
        except (OSError, ValueError, KeyError, TypeError):
            return {
                "available": False,
                "reason": "插件部署队列损坏或权限异常，请部署管理员检查私有目录。",
                "deployment": None,
                "runner_id": None,
                "allowed_image_hosts": [],
                "docker_network": None,
                "allowed_ports": [],
                "available_gpus": [],
                "owned_installations": [],
                "requires_inspection": True,
                "jobs": [],
            }
        uncertain = next((j for j in jobs if j.get("requires_inspection")), None)
        active = next((j for j in jobs if j["status"] not in TERMINAL_STATUSES), None)
        reason = (
            None
            if hb
            else "宿主机插件部署器未运行或心跳已过期；请部署管理员在宿主机启动 scripts/ops/plugin-deployer-runner.py。"
        )
        if reason is None and uncertain is not None:
            reason = "存在待核查的中断部署任务，请在核实宿主机容器状态后执行恢复确认。"
        elif reason is None and active is not None:
            reason = "已有插件部署或启停任务正在执行。"

        return {
            "available": bool(hb) and uncertain is None,
            "reason": reason,
            "deployment": hb["deployment"] if hb else None,
            "runner_id": hb["runner_id"] if hb else None,
            "allowed_image_hosts": list(hb["allowed_image_hosts"]) if hb else [],
            "docker_network": hb["docker_network"] if hb else None,
            "allowed_ports": [int(p) for p in hb["allowed_ports"]] if hb else [],
            "available_gpus": list(hb["available_gpus"]) if hb else [],
            "owned_installations": list(hb["owned_installations"]) if hb else [],
            "requires_inspection": uncertain is not None,
            "jobs": jobs[:30],
        }

    def _validate_against_heartbeat(
        self, action: DeployAction, payload: Mapping[str, Any], hb: Mapping[str, Any]
    ) -> None:
        if action == "deploy_inference_container":
            image = str(payload.get("image") or "")
            try:
                validate_digest_pinned_image(image, hb["allowed_image_hosts"])
            except ValueError as exc:
                raise DeployerValidationError(str(exc)) from None
            host_port = payload.get("host_port")
            allowed_ports = {int(p) for p in hb.get("allowed_ports") or []}
            if not isinstance(host_port, int) or host_port not in allowed_ports:
                raise DeployerValidationError(
                    f"宿主端口 {host_port} 不在宿主机部署器允许的端口白名单内"
                )
            gpu_id = payload.get("gpu_resource_id")
            gpu_uuid = payload.get("physical_gpu_uuid")
            if gpu_id or gpu_uuid:
                if not gpu_id or not gpu_uuid:
                    raise DeployerValidationError(
                        "GPU 部署必须同时提供 gpu_resource_id 与 physical_gpu_uuid"
                    )
                if not _GPU_UUID_RE.fullmatch(str(gpu_uuid)):
                    raise DeployerValidationError("无效的物理 GPU UUID 格式")
                slots = hb.get("available_gpus") or []
                matched = any(
                    isinstance(slot, Mapping)
                    and slot.get("gpu_resource_id") == gpu_id
                    and slot.get("physical_gpu_uuid") == gpu_uuid
                    for slot in slots
                )
                if not matched:
                    raise DeployerValidationError(
                        "所选 GPU 槽位不在当前宿主机部署器上报的可用 GPU 列表中"
                    )
        elif action in {
            "start_inference_container",
            "stop_inference_container",
            "retire_inference_container",
        }:
            inst_id = str(payload.get("installation_id") or "")
            owned = {str(x) for x in hb.get("owned_installations") or []}
            if not inst_id or inst_id not in owned:
                raise DeployerValidationError(
                    "目标推理容器收据不由当前宿主机部署器纳管"
                )
        elif action == "onboard_trainer_container":
            image = str(payload.get("image") or "")
            try:
                validate_digest_pinned_image(image, hb["allowed_image_hosts"])
            except ValueError as exc:
                raise DeployerValidationError(str(exc)) from None
        else:
            raise DeployerValidationError(f"不支持的部署动作: {action}")

    def reserve(
        self,
        *,
        action: DeployAction,
        payload: Mapping[str, Any],
        requested_by_id: str,
        requested_by_role: str,
        expected_deployment: str,
        expected_runner_id: str,
    ) -> dict[str, Any]:
        if action not in DEPLOY_ACTIONS:
            raise DeployerValidationError(f"未知部署动作: {action}")
        with self.lock():
            hb = self.heartbeat()
            if not hb:
                raise DeployerUnavailable()
            if (
                hb["deployment"] != expected_deployment
                or hb["runner_id"] != expected_runner_id
            ):
                raise DeployerTargetChanged()
            for existing in self.jobs():
                if existing["status"] not in TERMINAL_STATUSES or existing.get(
                    "requires_inspection"
                ):
                    raise DeployerConflict(existing["id"])
            self._validate_against_heartbeat(action, payload, hb)
            job = {
                "id": str(uuid.uuid4()),
                "action": action,
                "status": "queued",
                "phase": "queued",
                "created_at": utc_now_iso(),
                "updated_at": utc_now_iso(),
                "deployment": hb["deployment"],
                "runner_id": hb["runner_id"],
                "requested_by_id": requested_by_id,
                "requested_by_role": requested_by_role,
                "payload": dict(payload),
                "events": [],
                "error": None,
                "result": None,
                "requires_inspection": False,
                "submitted": False,
            }
            self.write(f"{job['id']}.json", job)
            return job

    def publish(self, job_id: str) -> dict[str, Any]:
        with self.lock():
            job = self.read(f"{uuid.UUID(job_id)}.json")
            job["submitted"] = True
            self.write(f"{job['id']}.json", job)
            return job

    def abort_reservation(self, job_id: str) -> None:
        with self.lock():
            try:
                job = self.read(f"{uuid.UUID(job_id)}.json")
            except FileNotFoundError:
                return
            if not job.get("submitted"):
                (self.directory / f"{job['id']}.json").unlink(missing_ok=True)

    def acknowledge(self, job_id: str) -> dict[str, Any]:
        with self.lock():
            normalized = str(uuid.UUID(job_id))
            job = self.read(f"{normalized}.json")
            self.validate_job(job, normalized)
            job["requires_inspection"] = False
            job["updated_at"] = utc_now_iso()
            job["events"] = [
                *job["events"][-49:],
                {
                    "at": utc_now_iso(),
                    "message": "超级管理员已核查宿主机状态并解除任务队列锁定。",
                    "kind": "info",
                },
            ]
            self.write(f"{normalized}.json", job)
            return job

    def event(
        self,
        job: dict[str, Any],
        phase: DeployPhase,
        message: str,
        *,
        status: Literal[
            "queued", "running", "succeeded", "failed", "interrupted"
        ] = "running",
        kind: Literal["info", "success", "error"] = "info",
        uncertain: bool = False,
        result: dict[str, Any] | None = None,
    ) -> dict[str, Any]:
        job.update(phase=phase, status=status, updated_at=utc_now_iso())
        job["events"] = [
            *job["events"][-49:],
            {"at": utc_now_iso(), "message": message, "kind": kind},
        ]
        if status in {"failed", "interrupted"}:
            job["error"] = message
        if uncertain:
            job["requires_inspection"] = True
        if result is not None:
            job["result"] = result
        self.write(f"{job['id']}.json", job)
        return job


def sanitize_job_for_project_admin(job: Mapping[str, Any]) -> dict[str, Any]:
    """Strip infrastructure details (ports, GPUs, deployment names, paths) for project_admin."""
    raw_result = job.get("result")
    safe_result: dict[str, Any] | None = None
    if isinstance(raw_result, Mapping):
        safe_result = {
            k: raw_result[k]
            for k in ("installation_id", "status", "revision")
            if k in raw_result
        }
    return {
        "id": job["id"],
        "action": job["action"],
        "status": job["status"],
        "phase": job["phase"],
        "created_at": job["created_at"],
        "updated_at": job["updated_at"],
        "deployment": "managed-host",
        "events": list(job.get("events") or []),
        "error": job.get("error"),
        "result": safe_result,
        "requires_inspection": bool(job.get("requires_inspection", False)),
    }
