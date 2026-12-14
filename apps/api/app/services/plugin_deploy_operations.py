"""Private queue & multi-node coordinator shared by the API and plugin-deployer runners."""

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

LogStream = Literal["stdout", "stderr", "system"]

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

LOG_STREAMS: frozenset[str] = frozenset({"stdout", "stderr", "system"})

TERMINAL_STATUSES: frozenset[str] = frozenset({"succeeded", "failed", "interrupted"})
_OCI_DIGEST_RE = re.compile(r"^[^@\s]+@sha256:[0-9a-f]{64}$")
_NETWORK_NAME_RE = re.compile(r"^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,127}$")
_DEPLOYMENT_NAME_RE = re.compile(r"^[a-z0-9][a-z0-9_-]{0,63}$")
_ENDPOINT_HOST_RE = re.compile(r"^[a-zA-Z0-9][a-zA-Z0-9._:-]{0,254}$")
_GPU_UUID_RE = re.compile(
    r"^GPU-[a-fA-F0-9]{8}-[a-fA-F0-9]{4}-[a-fA-F0-9]{4}-[a-fA-F0-9]{4}-[a-fA-F0-9]{12}$"
)
HEARTBEAT_TTL_SECONDS = 30.0
MAX_JOB_EVENTS = 60
MAX_JOB_LOG_LINES = 400
MAX_LOG_LINE_CHARS = 1000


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
        raise ValueError(f"镜像仓库主机 {host!r} 不在部署节点允许的镜像源白名单中")
    return cleaned


def _validate_heartbeat_payload(hb: Mapping[str, Any]) -> dict[str, Any] | None:
    if not isinstance(hb, Mapping):
        return None
    deployment = hb.get("deployment")
    runner_id = hb.get("runner_id")
    timestamp = hb.get("timestamp")
    allowed_image_hosts = hb.get("allowed_image_hosts")
    net = hb.get("docker_network")
    allowed_ports = hb.get("allowed_ports")
    available_gpus = hb.get("available_gpus")
    owned_installations = hb.get("owned_installations")
    if (
        not isinstance(deployment, str)
        or not _DEPLOYMENT_NAME_RE.fullmatch(deployment)
        or not isinstance(runner_id, str)
        or not runner_id.strip()
        or len(runner_id) > 128
        or not isinstance(timestamp, (int, float))
        or not isinstance(allowed_image_hosts, list)
        or not isinstance(net, str)
        or not _NETWORK_NAME_RE.fullmatch(net)
        or net == "host"
        or not isinstance(allowed_ports, list)
        or not isinstance(available_gpus, list)
        or not isinstance(owned_installations, list)
    ):
        return None

    endpoint_host = hb.get("endpoint_host")
    if endpoint_host is not None:
        if not isinstance(endpoint_host, str) or not _ENDPOINT_HOST_RE.fullmatch(
            endpoint_host.strip()
        ):
            return None
        endpoint_host = endpoint_host.strip()

    hostname = hb.get("hostname")
    if hostname is not None:
        if not isinstance(hostname, str) or len(hostname.strip()) > 255:
            return None
        hostname = hostname.strip() or None

    transport = hb.get("transport", "local")
    if transport not in {"local", "http"}:
        return None

    ports: list[int] = []
    for raw_port in allowed_ports:
        if isinstance(raw_port, bool) or not isinstance(raw_port, int):
            return None
        if not (1 <= raw_port <= 65535):
            return None
        ports.append(raw_port)

    hosts = [
        h.strip().lower()
        for h in allowed_image_hosts
        if isinstance(h, str) and h.strip()
    ]
    owned = [
        str(x).strip() for x in owned_installations if isinstance(x, str) and x.strip()
    ]
    gpus: list[dict[str, Any]] = []
    for slot in available_gpus:
        if not isinstance(slot, Mapping):
            return None
        gpu_id = slot.get("gpu_resource_id")
        gpu_uuid = slot.get("physical_gpu_uuid")
        if (
            not isinstance(gpu_id, str)
            or not gpu_id.strip()
            or not isinstance(gpu_uuid, str)
            or not _GPU_UUID_RE.fullmatch(gpu_uuid)
        ):
            return None
        gpus.append(
            {
                "gpu_resource_id": gpu_id.strip(),
                "physical_gpu_uuid": gpu_uuid,
                "name": str(slot["name"]).strip()
                if isinstance(slot.get("name"), str) and slot["name"].strip()
                else None,
                "memory_mb": int(slot["memory_mb"])
                if isinstance(slot.get("memory_mb"), int)
                and not isinstance(slot.get("memory_mb"), bool)
                else None,
            }
        )

    return {
        "timestamp": float(timestamp),
        "deployment": deployment,
        "runner_id": runner_id.strip(),
        "endpoint_host": endpoint_host,
        "hostname": hostname,
        "transport": transport,
        "allowed_image_hosts": hosts,
        "docker_network": net,
        "allowed_ports": sorted(set(ports)),
        "available_gpus": gpus,
        "owned_installations": sorted(set(owned)),
    }


def _is_heartbeat_fresh(hb: Mapping[str, Any], now: float | None = None) -> bool:
    ref = time.time() if now is None else now
    age = ref - float(hb["timestamp"])
    return -2.0 <= age < HEARTBEAT_TTL_SECONDS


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
    """0700 no-symlink flock-serialized private queue supporting local and remote HTTP runners."""

    def __init__(self, directory: str | Path) -> None:
        self.directory = Path(directory).absolute()

    @property
    def nodes_directory(self) -> Path:
        return self.directory / "nodes"

    def _ensure_private_dir(self, target: Path) -> None:
        if target.resolve() != target:
            raise ValueError("Private plugin deploy queue must not use symlinks")
        target.mkdir(mode=0o700, parents=True, exist_ok=True)
        fd = os.open(target, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW)
        try:
            info = os.fstat(fd)
            if os.geteuid() not in {0, info.st_uid}:
                raise PermissionError("Private queue owner mismatch")
            os.fchmod(fd, 0o700)
        finally:
            os.close(fd)

    def prepare(self) -> None:
        self._ensure_private_dir(self.directory)
        self._ensure_private_dir(self.nodes_directory)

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

    def _read_path(self, target: Path) -> dict[str, Any]:
        fd = os.open(target, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK)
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

    def _write_path(self, target: Path, value: Mapping[str, Any]) -> None:
        self.prepare()
        parent = target.parent
        fd, path = tempfile.mkstemp(prefix=".write-", dir=parent)
        try:
            with os.fdopen(fd, "w", encoding="utf-8") as stream:
                if os.geteuid() == 0:
                    info = self.directory.stat()
                    os.fchown(stream.fileno(), info.st_uid, info.st_gid)
                json.dump(value, stream, ensure_ascii=False)
                stream.flush()
                os.fsync(stream.fileno())
            os.replace(path, target)
            directory_fd = os.open(parent, os.O_RDONLY | os.O_DIRECTORY)
            try:
                os.fsync(directory_fd)
            finally:
                os.close(directory_fd)
        finally:
            Path(path).unlink(missing_ok=True)

    def read(self, name: str) -> dict[str, Any]:
        return self._read_path(self.directory / name)

    def write(self, name: str, value: Mapping[str, Any]) -> None:
        self._write_path(self.directory / name, value)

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
            or (
                job.get("endpoint_host") is not None
                and not isinstance(job["endpoint_host"], str)
            )
        ):
            raise ValueError("Invalid plugin deploy job metadata")
        for event in job["events"]:
            if (
                not isinstance(event, Mapping)
                or not isinstance(event.get("message"), str)
                or not isinstance(event.get("at"), str)
                or event.get("kind") not in {"info", "success", "error"}
                or (
                    event.get("phase") is not None
                    and event.get("phase") not in DEPLOY_PHASES
                )
            ):
                raise ValueError("Invalid plugin deploy job event")
        logs = job.get("logs")
        if logs is not None:
            if not isinstance(logs, list):
                raise ValueError("Invalid plugin deploy job logs")
            for entry in logs:
                if (
                    not isinstance(entry, Mapping)
                    or not isinstance(entry.get("seq"), int)
                    or not isinstance(entry.get("at"), str)
                    or entry.get("phase") not in DEPLOY_PHASES
                    or entry.get("stream") not in LOG_STREAMS
                    or not isinstance(entry.get("line"), str)
                ):
                    raise ValueError("Invalid plugin deploy job log entry")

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
                job.setdefault("logs", [])
                job.setdefault("endpoint_host", None)
                jobs.append(job)
            except (KeyError, TypeError) as exc:
                raise ValueError("Invalid plugin deploy queue document") from exc
        return sorted(jobs, key=lambda j: j["created_at"], reverse=True)

    def _all_heartbeats_map(self) -> dict[str, dict[str, Any]]:
        by_name: dict[str, dict[str, Any]] = {}
        if self.nodes_directory.is_dir():
            for path in sorted(self.nodes_directory.glob("*.json")):
                if not _DEPLOYMENT_NAME_RE.fullmatch(path.stem):
                    continue
                try:
                    raw = self._read_path(path)
                except (OSError, ValueError, PermissionError):
                    continue
                validated = _validate_heartbeat_payload(raw)
                if validated is None or validated["deployment"] != path.stem:
                    continue
                by_name[validated["deployment"]] = validated

        legacy_path = self.directory / "heartbeat.json"
        if legacy_path.exists():
            try:
                raw_legacy = self._read_path(legacy_path)
            except (OSError, ValueError, PermissionError):
                raw_legacy = None
            if raw_legacy is not None:
                validated = _validate_heartbeat_payload(raw_legacy)
                if validated is not None:
                    existing = by_name.get(validated["deployment"])
                    if (
                        existing is None
                        or validated["timestamp"] > existing["timestamp"]
                    ):
                        by_name[validated["deployment"]] = validated
        return by_name

    def online_nodes(self) -> list[dict[str, Any]]:
        now = time.time()
        fresh = [
            hb
            for hb in self._all_heartbeats_map().values()
            if _is_heartbeat_fresh(hb, now)
        ]
        return sorted(fresh, key=lambda item: item["deployment"])

    def heartbeat(self, deployment: str | None = None) -> dict[str, Any] | None:
        online = self.online_nodes()
        if not online:
            return None
        if deployment is not None:
            for item in online:
                if item["deployment"] == deployment:
                    return item
            return None
        return online[0]

    def node_for_installation(self, installation_id: str) -> dict[str, Any] | None:
        normalized = str(installation_id)
        for node in self.online_nodes():
            if normalized in node["owned_installations"]:
                return node
        return None

    def record_node_heartbeat(
        self,
        heartbeat: Mapping[str, Any],
        *,
        recover: bool = False,
        acknowledge_jobs: Sequence[str] = (),
    ) -> dict[str, Any]:
        stamped = dict(heartbeat)
        stamped["timestamp"] = time.time()
        validated = _validate_heartbeat_payload(stamped)
        if validated is None:
            raise DeployerValidationError("无效的部署节点心跳上报负载")
        ack_set = {str(uuid.UUID(x)) for x in acknowledge_jobs}
        deployment = validated["deployment"]
        with self.lock():
            self._write_path(self.nodes_directory / f"{deployment}.json", validated)
            if recover or ack_set:
                for job in self.jobs():
                    if job["deployment"] != deployment:
                        continue
                    if recover and job["status"] not in TERMINAL_STATUSES:
                        uncertain = job["status"] == "running"
                        self._record_event_unlocked(
                            job,
                            job["phase"],
                            "部署节点进程曾中断；未自动重试，请核查目标宿主机容器状态后再恢复。"
                            if uncertain
                            else "未执行的部署任务已安全取消，可重新提交。",
                            status="interrupted",
                            kind="error",
                            uncertain=uncertain,
                        )
                    if job["id"] in ack_set and job.get("requires_inspection"):
                        job["requires_inspection"] = False
                        job["updated_at"] = utc_now_iso()
                        self.write(f"{job['id']}.json", job)
        return validated

    def claim_next_job(
        self, *, deployment: str, runner_id: str
    ) -> dict[str, Any] | None:
        if not _DEPLOYMENT_NAME_RE.fullmatch(deployment):
            raise DeployerValidationError("无效的部署节点标识")
        with self.lock():
            hb = self.heartbeat(deployment)
            if hb is None or hb["runner_id"] != runner_id:
                raise DeployerTargetChanged()
            node_jobs = [j for j in self.jobs() if j["deployment"] == deployment]
            if any(
                j["status"] == "running" or j.get("requires_inspection")
                for j in node_jobs
            ):
                return None
            queued = [
                j
                for j in node_jobs
                if j["status"] == "queued"
                and j.get("submitted")
                and j["runner_id"] == runner_id
            ]
            if not queued:
                return None
            queued.sort(key=lambda j: j["created_at"])
            chosen = queued[0]
            return self._record_event_unlocked(
                chosen,
                "validating",
                f"部署节点 {deployment} 已领取任务并开始参数校验",
                status="running",
                kind="info",
            )

    def _append_logs_to_job(
        self,
        job: dict[str, Any],
        lines: Sequence[Mapping[str, Any]],
        default_phase: DeployPhase,
    ) -> None:
        if not lines:
            return
        existing: list[dict[str, Any]] = list(job.get("logs") or [])
        next_seq = (existing[-1]["seq"] + 1) if existing else 1
        for raw in lines:
            text = str(raw.get("line") or "").rstrip("\r\n")
            if not text:
                continue
            if len(text) > MAX_LOG_LINE_CHARS:
                text = text[: MAX_LOG_LINE_CHARS - 3] + "..."
            stream = raw.get("stream", "stdout")
            if stream not in LOG_STREAMS:
                stream = "stdout"
            phase = raw.get("phase") or default_phase
            if phase not in DEPLOY_PHASES:
                phase = default_phase
            at = raw.get("at")
            if not isinstance(at, str) or not at:
                at = utc_now_iso()
            existing.append(
                {
                    "seq": next_seq,
                    "at": at,
                    "phase": phase,
                    "stream": stream,
                    "line": text,
                }
            )
            next_seq += 1
        job["logs"] = existing[-MAX_JOB_LOG_LINES:]

    def _record_event_unlocked(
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
        log_lines: Sequence[Mapping[str, Any]] = (),
    ) -> dict[str, Any]:
        now_iso = utc_now_iso()
        job.update(phase=phase, status=status, updated_at=now_iso)
        job["events"] = [
            *job["events"][-(MAX_JOB_EVENTS - 1) :],
            {"at": now_iso, "phase": phase, "message": message, "kind": kind},
        ]
        stream: LogStream = "stderr" if kind == "error" else "system"
        combined_logs: list[Mapping[str, Any]] = [
            *log_lines,
            {"at": now_iso, "phase": phase, "stream": stream, "line": message},
        ]
        self._append_logs_to_job(job, combined_logs, phase)
        if status in {"failed", "interrupted"}:
            job["error"] = message
        if uncertain:
            job["requires_inspection"] = True
        if result is not None:
            job["result"] = result
        self.write(f"{job['id']}.json", job)
        return job

    def append_progress(
        self,
        *,
        job_id: str,
        deployment: str,
        runner_id: str,
        phase: DeployPhase | None = None,
        message: str | None = None,
        kind: Literal["info", "success", "error"] = "info",
        status: Literal["queued", "running", "succeeded", "failed", "interrupted"]
        | None = None,
        result: dict[str, Any] | None = None,
        error: str | None = None,
        uncertain: bool = False,
        log_lines: Sequence[Mapping[str, Any]] = (),
    ) -> dict[str, Any]:
        normalized = str(uuid.UUID(job_id))
        with self.lock():
            job = self.read(f"{normalized}.json")
            self.validate_job(job, normalized)
            if job["deployment"] != deployment or job["runner_id"] != runner_id:
                raise DeployerTargetChanged()
            if job["status"] in TERMINAL_STATUSES:
                return job

            next_phase: DeployPhase = phase or job["phase"]
            next_status = status or job["status"]
            if next_status == "queued":
                next_status = "running"

            if message:
                return self._record_event_unlocked(
                    job,
                    next_phase,
                    message,
                    status=next_status,
                    kind=kind,
                    uncertain=uncertain,
                    result=result,
                    log_lines=log_lines,
                )

            now_iso = utc_now_iso()
            job.update(phase=next_phase, status=next_status, updated_at=now_iso)
            self._append_logs_to_job(job, log_lines, next_phase)
            if error is not None:
                job["error"] = error
            if uncertain:
                job["requires_inspection"] = True
            if result is not None:
                job["result"] = result
            self.write(f"{job['id']}.json", job)
            return job

    def status(self) -> dict[str, Any]:
        now = time.time()
        all_heartbeats = self._all_heartbeats_map()
        try:
            jobs = self.jobs()
        except (OSError, ValueError, KeyError, TypeError):
            return {
                "available": False,
                "reason": "插件部署队列损坏或权限异常，请部署管理员检查私有目录。",
                "deployment": None,
                "runner_id": None,
                "endpoint_host": None,
                "allowed_image_hosts": [],
                "docker_network": None,
                "allowed_ports": [],
                "available_gpus": [],
                "owned_installations": [],
                "requires_inspection": True,
                "nodes": [],
                "jobs": [],
            }

        node_views: list[dict[str, Any]] = []
        for deployment in sorted(all_heartbeats.keys()):
            hb = all_heartbeats[deployment]
            online = _is_heartbeat_fresh(hb, now)
            node_jobs = [j for j in jobs if j["deployment"] == deployment]
            uncertain = next(
                (j for j in node_jobs if j.get("requires_inspection")), None
            )
            active = next(
                (j for j in node_jobs if j["status"] not in TERMINAL_STATUSES), None
            )
            if not online and uncertain is None and active is None:
                continue
            node_reason: str | None = None
            if not online:
                node_reason = f"部署节点 {deployment} 离线或心跳已过期。"
            elif uncertain is not None:
                node_reason = (
                    "存在待核查的中断部署任务，请在核实宿主机容器状态后执行恢复确认。"
                )
            elif active is not None:
                node_reason = "该节点已有插件部署或启停任务正在执行。"

            node_views.append(
                {
                    "deployment": hb["deployment"],
                    "runner_id": hb["runner_id"],
                    "endpoint_host": hb.get("endpoint_host"),
                    "hostname": hb.get("hostname"),
                    "transport": hb.get("transport", "local"),
                    "online": online,
                    "available": online and uncertain is None,
                    "reason": node_reason,
                    "allowed_image_hosts": list(hb["allowed_image_hosts"]),
                    "docker_network": hb["docker_network"],
                    "allowed_ports": [int(p) for p in hb["allowed_ports"]],
                    "available_gpus": list(hb["available_gpus"]),
                    "owned_installations": list(hb["owned_installations"]),
                    "requires_inspection": uncertain is not None,
                    "active_job_id": active["id"] if active else None,
                    "last_seen_at": datetime.fromtimestamp(
                        hb["timestamp"], tz=UTC
                    ).isoformat(),
                }
            )

        online_views = [n for n in node_views if n["online"]]
        available_views = [n for n in node_views if n["available"]]
        primary = (
            available_views[0]
            if available_views
            else (online_views[0] if online_views else None)
        )
        any_uncertain = any(j.get("requires_inspection") for j in jobs)
        any_active = any(j["status"] not in TERMINAL_STATUSES for j in jobs)

        if not online_views:
            reason = "宿主机插件部署器未运行或心跳已过期；请部署管理员在宿主机启动 scripts/ops/plugin-deployer-runner.py。"
        elif not available_views and any_uncertain:
            reason = "存在待核查的中断部署任务，请在核实宿主机容器状态后执行恢复确认。"
        elif primary is not None and primary["reason"] is not None:
            reason = primary["reason"]
        elif any_active and len(online_views) == 1:
            reason = "已有插件部署或启停任务正在执行。"
        else:
            reason = None

        all_owned = sorted(
            {inst for node in online_views for inst in node["owned_installations"]}
        )

        return {
            "available": len(available_views) > 0,
            "reason": reason,
            "deployment": primary["deployment"] if primary else None,
            "runner_id": primary["runner_id"] if primary else None,
            "endpoint_host": primary["endpoint_host"] if primary else None,
            "allowed_image_hosts": list(primary["allowed_image_hosts"])
            if primary
            else [],
            "docker_network": primary["docker_network"] if primary else None,
            "allowed_ports": list(primary["allowed_ports"]) if primary else [],
            "available_gpus": list(primary["available_gpus"]) if primary else [],
            "owned_installations": all_owned,
            "requires_inspection": any_uncertain,
            "nodes": node_views,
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
                    f"宿主端口 {host_port} 不在部署节点 {hb['deployment']} 允许的端口白名单内"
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
                        f"所选 GPU 槽位不在部署节点 {hb['deployment']} 上报的可用 GPU 列表中"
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
                    f"目标推理容器收据不由部署节点 {hb['deployment']} 纳管"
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
            online = self.online_nodes()
            if not online:
                raise DeployerUnavailable()
            hb = next(
                (item for item in online if item["deployment"] == expected_deployment),
                None,
            )
            if hb is None or hb["runner_id"] != expected_runner_id:
                raise DeployerTargetChanged()
            for existing in self.jobs():
                if existing["deployment"] != hb["deployment"]:
                    continue
                if existing["status"] not in TERMINAL_STATUSES or existing.get(
                    "requires_inspection"
                ):
                    raise DeployerConflict(existing["id"])
            self._validate_against_heartbeat(action, payload, hb)
            now_iso = utc_now_iso()
            job = {
                "id": str(uuid.uuid4()),
                "action": action,
                "status": "queued",
                "phase": "queued",
                "created_at": now_iso,
                "updated_at": now_iso,
                "deployment": hb["deployment"],
                "runner_id": hb["runner_id"],
                "endpoint_host": hb.get("endpoint_host"),
                "requested_by_id": requested_by_id,
                "requested_by_role": requested_by_role,
                "payload": dict(payload),
                "events": [],
                "logs": [],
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
            now_iso = utc_now_iso()
            job["requires_inspection"] = False
            job["updated_at"] = now_iso
            job["events"] = [
                *job["events"][-(MAX_JOB_EVENTS - 1) :],
                {
                    "at": now_iso,
                    "phase": job["phase"],
                    "message": "超级管理员已核查宿主机状态并解除任务队列锁定。",
                    "kind": "info",
                },
            ]
            self._append_logs_to_job(
                job,
                [
                    {
                        "at": now_iso,
                        "phase": job["phase"],
                        "stream": "system",
                        "line": "超级管理员已核查宿主机状态并解除任务队列锁定。",
                    }
                ],
                job["phase"],
            )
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
        return self._record_event_unlocked(
            job,
            phase,
            message,
            status=status,
            kind=kind,
            uncertain=uncertain,
            result=result,
        )

    def append_logs(
        self,
        job: dict[str, Any],
        lines: Sequence[Mapping[str, Any]],
        *,
        phase: DeployPhase | None = None,
    ) -> dict[str, Any]:
        if not lines:
            return job
        job["updated_at"] = utc_now_iso()
        self._append_logs_to_job(job, lines, phase or job["phase"])
        self.write(f"{job['id']}.json", job)
        return job


def sanitize_job_for_project_admin(job: Mapping[str, Any]) -> dict[str, Any]:
    """Strip infrastructure details (ports, GPUs, deployment names, host logs) for project_admin."""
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
        "endpoint_host": None,
        "events": list(job.get("events") or []),
        "logs": [],
        "error": job.get("error"),
        "result": safe_result,
        "requires_inspection": bool(job.get("requires_inspection", False)),
    }
