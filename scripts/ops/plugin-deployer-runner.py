#!/usr/bin/env python3
"""Restricted host/remote runner for YOAO plugin container deployment and lifecycle.

Supports two transports:
- ``http``: Remote HTTP mode (for any LAN/remote host such as 172.26.1.17). Talks only to the
  YOAO Platform API using a super_admin API key; requires no shared filesystem and no apps/api import.
- ``local``: Local 0700 file-queue mode on the API host (backward compatible with existing setups).
"""

from __future__ import annotations

import argparse
from collections.abc import Callable, Mapping, Sequence
from datetime import UTC, datetime
import json
import os
from pathlib import Path
import re
import socket
import stat
import subprocess
import sys
import threading
import time
from typing import Any, Protocol
import uuid

REPO_ROOT = Path(__file__).resolve().parents[2]
for extra_path in (
    REPO_ROOT / "apps/api",
    REPO_ROOT / "packages/python-sdk/src",
):
    if extra_path.is_dir():
        text = str(extra_path)
        if text not in sys.path:
            sys.path.insert(0, text)

_NETWORK_RE = re.compile(r"^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,127}$")
_DEPLOYMENT_RE = re.compile(r"^[a-z0-9][a-z0-9_-]{0,63}$")
_OCI_DIGEST_RE = re.compile(r"^[^@\s]+@sha256:[0-9a-f]{64}$")
_GPU_UUID_RE = re.compile(
    r"^GPU-[a-fA-F0-9]{8}-[a-fA-F0-9]{4}-[a-fA-F0-9]{4}-[a-fA-F0-9]{4}-[a-fA-F0-9]{12}$"
)
TERMINAL_STATUSES: frozenset[str] = frozenset({"succeeded", "failed", "interrupted"})
TRAINER_MANIFEST_LABELS = ("io.yoao.plugin.manifest", "io.yoao.extension.manifest")


def _utc_now_iso() -> str:
    return datetime.now(UTC).isoformat()


def extract_oci_registry_host(image_ref: str) -> str:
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


def _strip_port_from_hosts(hosts: Sequence[str]) -> list[str]:
    """Strip :port from registry hosts because LocalPluginConfig expects bare hostnames."""
    bare: list[str] = []
    seen: set[str] = set()
    for raw in hosts:
        item = raw.strip().lower()
        if not item:
            continue
        if item.startswith("[") and "]" in item:
            host = item[1 : item.index("]")]
        elif item.count(":") == 1:
            host = item.split(":", 1)[0]
        else:
            host = item
        if host and host not in seen:
            seen.add(host)
            bare.append(host)
    return bare


class DeployerRunnerError(RuntimeError):
    """Expected operational or validation failure recorded cleanly on the job."""


LogCallback = Callable[[str, str], None]


class JobTransport(Protocol):
    transport_kind: str

    def report_heartbeat(
        self,
        payload: Mapping[str, Any],
        *,
        recover: bool = False,
        acknowledge_jobs: Sequence[str] = (),
    ) -> dict[str, Any]: ...

    def claim_next_job(
        self, *, deployment: str, runner_id: str
    ) -> dict[str, Any] | None: ...

    def report_progress(
        self,
        job: dict[str, Any],
        *,
        deployment: str,
        runner_id: str,
        phase: str | None = None,
        message: str | None = None,
        kind: str = "info",
        status: str | None = None,
        result: dict[str, Any] | None = None,
        error: str | None = None,
        uncertain: bool = False,
        log_lines: Sequence[Mapping[str, Any]] = (),
    ) -> dict[str, Any]: ...


class LocalFileJobTransport:
    """Adapter around PluginDeployJobStore for local file-queue deployments."""

    transport_kind = "local"

    def __init__(self, store: Any) -> None:
        self.store = store

    def report_heartbeat(
        self,
        payload: Mapping[str, Any],
        *,
        recover: bool = False,
        acknowledge_jobs: Sequence[str] = (),
    ) -> dict[str, Any]:
        full = dict(payload)
        full["transport"] = "local"
        return self.store.record_node_heartbeat(
            full, recover=recover, acknowledge_jobs=acknowledge_jobs
        )

    def claim_next_job(
        self, *, deployment: str, runner_id: str
    ) -> dict[str, Any] | None:
        return self.store.claim_next_job(deployment=deployment, runner_id=runner_id)

    def report_progress(
        self,
        job: dict[str, Any],
        *,
        deployment: str,
        runner_id: str,
        phase: str | None = None,
        message: str | None = None,
        kind: str = "info",
        status: str | None = None,
        result: dict[str, Any] | None = None,
        error: str | None = None,
        uncertain: bool = False,
        log_lines: Sequence[Mapping[str, Any]] = (),
    ) -> dict[str, Any]:
        updated = self.store.append_progress(
            job_id=job["id"],
            deployment=deployment,
            runner_id=runner_id,
            phase=phase,
            message=message,
            kind=kind,
            status=status,
            result=result,
            error=error,
            uncertain=uncertain,
            log_lines=log_lines,
        )
        job.clear()
        job.update(updated)
        return job


class HttpApiJobTransport:
    """HTTP transport allowing runners on remote hosts (e.g. 172.26.1.17) to register & run jobs."""

    transport_kind = "http"

    def __init__(
        self,
        api_url: str,
        api_token: str,
        *,
        timeout: float = 30.0,
        http_client: Any = None,
    ) -> None:
        self.api_url = api_url.rstrip("/")
        self.api_token = api_token
        self.timeout = timeout
        self._external_client = http_client

    def _client(self) -> Any:
        if self._external_client is not None:
            return self._external_client
        import httpx

        return httpx.Client(
            base_url=self.api_url,
            headers={"Authorization": f"Bearer {self.api_token}"},
            timeout=self.timeout,
        )

    def _post(self, path: str, body: Mapping[str, Any]) -> dict[str, Any]:
        if self._external_client is not None:
            resp = self._external_client.post(path, json=dict(body))
        else:
            with self._client() as client:
                resp = client.post(path, json=dict(body))
        if resp.status_code >= 400:
            raise DeployerRunnerError(
                f"平台部署控制接口返回 HTTP {resp.status_code}: {resp.text[:300]}"
            )
        return dict(resp.json())

    def report_heartbeat(
        self,
        payload: Mapping[str, Any],
        *,
        recover: bool = False,
        acknowledge_jobs: Sequence[str] = (),
    ) -> dict[str, Any]:
        body = {
            "deployment": payload["deployment"],
            "runner_id": payload["runner_id"],
            "endpoint_host": payload.get("endpoint_host"),
            "hostname": payload.get("hostname"),
            "allowed_image_hosts": list(payload["allowed_image_hosts"]),
            "docker_network": payload["docker_network"],
            "allowed_ports": list(payload["allowed_ports"]),
            "available_gpus": list(payload["available_gpus"]),
            "owned_installations": list(payload["owned_installations"]),
            "recover": bool(recover),
            "acknowledge_jobs": [str(x) for x in acknowledge_jobs],
        }
        self._post("/api/v1/admin/plugin-deployments/runners/heartbeat", body)
        return dict(payload)

    def claim_next_job(
        self, *, deployment: str, runner_id: str
    ) -> dict[str, Any] | None:
        res = self._post(
            "/api/v1/admin/plugin-deployments/runners/claim",
            {"deployment": deployment, "runner_id": runner_id},
        )
        job = res.get("job")
        return dict(job) if isinstance(job, Mapping) else None

    def report_progress(
        self,
        job: dict[str, Any],
        *,
        deployment: str,
        runner_id: str,
        phase: str | None = None,
        message: str | None = None,
        kind: str = "info",
        status: str | None = None,
        result: dict[str, Any] | None = None,
        error: str | None = None,
        uncertain: bool = False,
        log_lines: Sequence[Mapping[str, Any]] = (),
    ) -> dict[str, Any]:
        body: dict[str, Any] = {
            "deployment": deployment,
            "runner_id": runner_id,
            "kind": kind,
            "uncertain": bool(uncertain),
            "log_lines": list(log_lines),
        }
        if phase is not None:
            body["phase"] = phase
        if message is not None:
            body["message"] = message
        if status is not None:
            body["status"] = status
        if result is not None:
            body["result"] = result
        if error is not None:
            body["error"] = error
        updated = self._post(
            f"/api/v1/admin/plugin-deployments/runners/jobs/{job['id']}/progress",
            body,
        )
        job.clear()
        job.update(updated)
        return job


class _JobProgressReporter:
    """Batches streaming subprocess logs and reports phase milestones cleanly."""

    def __init__(
        self,
        transport: JobTransport,
        job: dict[str, Any],
        *,
        deployment: str,
        runner_id: str,
        flush_interval: float = 0.45,
        flush_batch_size: int = 12,
    ) -> None:
        self.transport = transport
        self.job = job
        self.deployment = deployment
        self.runner_id = runner_id
        self.flush_interval = flush_interval
        self.flush_batch_size = flush_batch_size
        self._buffer: list[dict[str, Any]] = []
        self._last_flush = time.monotonic()
        self._lock = threading.Lock()

    def log(
        self, line: str, *, stream: str = "stdout", phase: str | None = None
    ) -> None:
        cleaned = line.rstrip("\r\n")
        if not cleaned:
            return
        should_flush = False
        with self._lock:
            self._buffer.append(
                {
                    "at": _utc_now_iso(),
                    "phase": phase or self.job.get("phase") or "validating",
                    "stream": stream
                    if stream in {"stdout", "stderr", "system"}
                    else "stdout",
                    "line": cleaned[:1000],
                }
            )
            now = time.monotonic()
            if (
                len(self._buffer) >= self.flush_batch_size
                or (now - self._last_flush) >= self.flush_interval
            ):
                should_flush = True
        if should_flush:
            self.flush()

    def flush(self) -> None:
        with self._lock:
            if not self._buffer:
                return
            batch = list(self._buffer)
            self._buffer.clear()
            self._last_flush = time.monotonic()
        try:
            self.transport.report_progress(
                self.job,
                deployment=self.deployment,
                runner_id=self.runner_id,
                log_lines=batch,
            )
        except Exception:
            pass

    def event(
        self,
        phase: str,
        message: str,
        *,
        status: str = "running",
        kind: str = "info",
        uncertain: bool = False,
        result: dict[str, Any] | None = None,
    ) -> dict[str, Any]:
        with self._lock:
            batch = list(self._buffer)
            self._buffer.clear()
            self._last_flush = time.monotonic()
        return self.transport.report_progress(
            self.job,
            deployment=self.deployment,
            runner_id=self.runner_id,
            phase=phase,
            message=message,
            kind=kind,
            status=status,
            result=result,
            uncertain=uncertain,
            log_lines=batch,
        )


def parse_ports_spec(raw: str) -> list[int]:
    ports: set[int] = set()
    for part in raw.split(","):
        token = part.strip()
        if not token:
            continue
        if "-" in token:
            start_s, end_s = token.split("-", 1)
            start = int(start_s.strip())
            end = int(end_s.strip())
            if not (1 <= start <= end <= 65535) or end - start > 512:
                raise ValueError(f"Invalid port range: {token}")
            ports.update(range(start, end + 1))
        else:
            port = int(token)
            if not (1 <= port <= 65535):
                raise ValueError(f"Invalid port number: {token}")
            ports.add(port)
    if not ports:
        raise ValueError("At least one allowed host port must be configured")
    return sorted(ports)


def detect_nvidia_gpus(node_name: str) -> list[dict[str, Any]]:
    """Best-effort read-only GPU discovery via nvidia-smi when explicitly enabled."""
    try:
        proc = subprocess.run(
            [
                "nvidia-smi",
                "--query-gpu=uuid,name,memory.total",
                "--format=csv,noheader,nounits",
            ],
            capture_output=True,
            text=True,
            timeout=10,
            check=False,
        )
    except OSError:
        return []
    if proc.returncode != 0:
        return []
    slots: list[dict[str, Any]] = []
    for idx, line in enumerate(proc.stdout.splitlines()):
        parts = [p.strip() for p in line.split(",")]
        if len(parts) < 3:
            continue
        gpu_uuid, gpu_name, mem_raw = parts[0], parts[1], parts[2]
        if not _GPU_UUID_RE.fullmatch(gpu_uuid):
            continue
        try:
            mem_mb = int(float(mem_raw))
        except ValueError:
            mem_mb = None
        slots.append(
            {
                "gpu_resource_id": f"{node_name}/gpu-{idx}",
                "physical_gpu_uuid": gpu_uuid,
                "name": gpu_name,
                "memory_mb": mem_mb,
            }
        )
    return slots


def _default_image_puller(image: str, on_log: LogCallback | None = None) -> None:
    proc = subprocess.Popen(
        ["docker", "--context", "default", "pull", image],
        stdout=subprocess.PIPE,
        stderr=subprocess.STDOUT,
        text=True,
        bufsize=1,
    )
    tail_lines: list[str] = []
    last_emitted = ""
    try:
        assert proc.stdout is not None
        for raw_line in proc.stdout:
            parts = [
                seg.strip()
                for seg in raw_line.replace("\r", "\n").splitlines()
                if seg.strip()
            ]
            for seg in parts:
                tail_lines.append(seg)
                if len(tail_lines) > 40:
                    tail_lines.pop(0)
                if seg != last_emitted and on_log is not None:
                    on_log("stdout", seg)
                    last_emitted = seg
        returncode = proc.wait(timeout=900)
    except subprocess.TimeoutExpired:
        proc.kill()
        proc.wait()
        raise DeployerRunnerError("拉取镜像超时（超过 900 秒）") from None
    if returncode != 0:
        stderr = " | ".join(tail_lines[-5:]).strip()
        raise DeployerRunnerError(
            f"拉取镜像失败：{stderr[-300:] or 'docker pull error'}"
        )


def _safe_private_dir(path: Path) -> Path:
    abs_path = path.absolute()
    if abs_path.resolve() != abs_path:
        raise ValueError(f"Directory must not contain symlinks: {abs_path}")
    abs_path.mkdir(mode=0o700, parents=True, exist_ok=True)
    fd = os.open(abs_path, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW)
    try:
        info = os.fstat(fd)
        if os.geteuid() not in {0, info.st_uid}:
            raise PermissionError(f"Owner mismatch on private directory: {abs_path}")
        os.fchmod(fd, 0o700)
    finally:
        os.close(fd)
    return abs_path


class PluginDeployerRunner:
    """Controlled host/remote runner executing allowlisted container plugin actions only."""

    def __init__(
        self,
        *,
        deployment: str,
        api_url: str,
        state_root: Path,
        allowed_image_hosts: Sequence[str],
        docker_network: str,
        allowed_ports: Sequence[int],
        store: Any = None,
        transport: JobTransport | None = None,
        available_gpus: Sequence[Mapping[str, Any]] = (),
        gpu_verify_keyring: Mapping[str, str] | None = None,
        endpoint_host: str = "127.0.0.1",
        hostname: str | None = None,
        api_client: Any = None,
        api_token: str | None = None,
        runtime: Any = None,
        deployment_factory: Callable[[Path], Any] | None = None,
        image_puller: Callable[..., None] | None = None,
        runner_id: str | None = None,
    ) -> None:
        if not _DEPLOYMENT_RE.fullmatch(deployment):
            raise ValueError("Invalid deployment identifier")
        if not _NETWORK_RE.fullmatch(docker_network) or docker_network == "host":
            raise ValueError("An explicit non-host Docker network is required")
        hosts = [h.strip().lower() for h in allowed_image_hosts if h and h.strip()]
        if not hosts:
            raise ValueError("At least one allowed image host is required")
        ports = sorted({int(p) for p in allowed_ports if 1 <= int(p) <= 65535})
        if not ports:
            raise ValueError("At least one allowed port is required")
        if transport is None and store is None:
            raise ValueError("Either store or transport must be configured")

        self.deployment = deployment
        self.api_url = api_url.rstrip("/")
        self.store = store
        self.transport: JobTransport = (
            transport if transport is not None else LocalFileJobTransport(store)
        )
        self.state_root = _safe_private_dir(Path(state_root))
        self.allowed_image_hosts = tuple(hosts)
        self.docker_network = docker_network
        self.allowed_ports = tuple(ports)
        self.available_gpus = [dict(slot) for slot in available_gpus]
        self.gpu_verify_keyring = dict(gpu_verify_keyring or {})
        self.endpoint_host = endpoint_host.strip() or "127.0.0.1"
        self.hostname = (hostname or socket.gethostname()).strip() or None
        self.api_client = api_client
        self.api_token = api_token
        self.runtime = runtime
        self._deployment_factory = deployment_factory
        self._image_puller = image_puller or _default_image_puller
        self.runner_id = runner_id or str(uuid.uuid4())

    def _runtime(self) -> Any:
        if self.runtime is None:
            from yoao.container_runtime import LocalDockerRuntime

            self.runtime = LocalDockerRuntime()
        return self.runtime

    def _make_deployment(self, state_dir: Path) -> Any:
        if self._deployment_factory is not None:
            return self._deployment_factory(state_dir)
        if self.api_client is None:
            raise DeployerRunnerError("未配置平台 API 客户端，无法执行插件部署")
        from yoao.plugin_deployment import LocalPluginDeployment

        return LocalPluginDeployment(
            self.api_client.plugins,
            self.api_url,
            state_dir,
            runtime=self._runtime(),
        )

    def _call_image_puller(self, image: str, reporter: _JobProgressReporter) -> None:
        try:
            self._image_puller(
                image, on_log=lambda s, line: reporter.log(line, stream=s)
            )
        except TypeError:
            self._image_puller(image)

    def _probe_registry_health_once(self, registry_id: str) -> None:
        """Trigger one platform health probe to populate health_meta before CUDA activation retry."""
        if not self.api_token:
            return
        try:
            import httpx

            with httpx.Client(
                base_url=self.api_url,
                headers={"Authorization": f"Bearer {self.api_token}"},
                timeout=15.0,
            ) as client:
                client.post(
                    f"/api/v1/admin/ml-integrations/registry/{registry_id}/health"
                )
        except Exception:
            pass

    def discover_owned_installations(self) -> dict[str, Path]:
        """Scan state_root for private non-symlink plugin receipt directories."""
        owned: dict[str, Path] = {}
        if not self.state_root.exists():
            return owned
        for child in sorted(self.state_root.iterdir()):
            try:
                st = child.lstat()
            except OSError:
                continue
            if stat.S_ISLNK(st.st_mode) or not stat.S_ISDIR(st.st_mode):
                continue
            receipt_path = child / "receipt.json"
            try:
                rst = receipt_path.lstat()
                if stat.S_ISLNK(rst.st_mode) or not stat.S_ISREG(rst.st_mode):
                    continue
                data = json.loads(receipt_path.read_text(encoding="utf-8"))
                inst_id = str(uuid.UUID(str(data.get("installation_id") or "")))
                if data.get("phase") == "retired":
                    continue
                owned[inst_id] = child
            except (OSError, ValueError, TypeError, KeyError):
                continue
        return owned

    def _heartbeat_payload(self) -> dict[str, Any]:
        owned = sorted(self.discover_owned_installations().keys())
        return {
            "timestamp": time.time(),
            "deployment": self.deployment,
            "runner_id": self.runner_id,
            "endpoint_host": self.endpoint_host,
            "hostname": self.hostname,
            "transport": self.transport.transport_kind,
            "allowed_image_hosts": list(self.allowed_image_hosts),
            "docker_network": self.docker_network,
            "allowed_ports": list(self.allowed_ports),
            "available_gpus": list(self.available_gpus),
            "owned_installations": owned,
        }

    def write_heartbeat(
        self, *, recover: bool = False, acknowledge_jobs: Sequence[str] = ()
    ) -> dict[str, Any]:
        payload = self._heartbeat_payload()
        return self.transport.report_heartbeat(
            payload, recover=recover, acknowledge_jobs=acknowledge_jobs
        )

    def recover(self, acknowledged: Sequence[str] = ()) -> None:
        self.write_heartbeat(recover=True, acknowledge_jobs=acknowledged)

    def _deploy_inference_container(
        self, job: dict[str, Any], reporter: _JobProgressReporter
    ) -> dict[str, Any]:
        payload = job["payload"]
        image = validate_digest_pinned_image(
            str(payload.get("image") or ""), self.allowed_image_hosts
        )
        host_port = int(payload["host_port"])
        if host_port not in self.allowed_ports:
            raise DeployerRunnerError(f"宿主端口 {host_port} 未在部署器白名单内")
        cpus = float(payload["cpus"])
        name = str(payload["name"]).strip()
        gpu_resource_id = payload.get("gpu_resource_id")
        physical_gpu_uuid = payload.get("physical_gpu_uuid")
        if gpu_resource_id or physical_gpu_uuid:
            matched = any(
                slot.get("gpu_resource_id") == gpu_resource_id
                and slot.get("physical_gpu_uuid") == physical_gpu_uuid
                for slot in self.available_gpus
            )
            if not matched:
                raise DeployerRunnerError("指定的 GPU 槽位不属于当前部署节点可用列表")

        reporter.log(
            f"[node={self.deployment}] target endpoint=http://{self.endpoint_host}:{host_port}, "
            f"network={self.docker_network}, cpus={cpus}, gpu={gpu_resource_id or 'cpu'}",
            stream="system",
        )
        reporter.event("pulling", f"正在校验并拉取不可变推理镜像：{image}")
        runtime = self._runtime()
        try:
            existing_img = runtime.inspect_image(image)
            reporter.log(
                f"镜像已在节点本地缓存命中：{existing_img.image_id}",
                stream="stdout",
                phase="pulling",
            )
        except Exception:
            reporter.log(f"$ docker pull {image}", stream="system", phase="pulling")
            self._call_image_puller(image, reporter)
            reporter.flush()

        from yoao.plugin_deployment import (
            LocalPluginDeploymentInput,
            inspect_image as inspect_plugin_image,
            resolve_local_plugin_config,
        )

        spec = LocalPluginDeploymentInput(
            name=name,
            url=f"http://{self.endpoint_host}:{host_port}",
            image=image,
            gpu_resource_id=gpu_resource_id,
            physical_gpu_uuid=physical_gpu_uuid,
            network=self.docker_network,
            host_port=host_port,
            cpus=cpus,
            gpu_verify_keyring=self.gpu_verify_keyring if physical_gpu_uuid else {},
            image_hosts=_strip_port_from_hosts(self.allowed_image_hosts),
        )
        resolved = resolve_local_plugin_config(spec, runtime=runtime)
        inspected_meta = inspect_plugin_image(image, runtime=runtime)
        reporter.log(
            f"解析插件清单成功：plugin_id={resolved.config.manifest.plugin_id} "
            f"version={resolved.config.manifest.version} device={resolved.config.manifest.resource.device}",
            stream="stdout",
            phase="pulling",
        )

        reporter.event("preparing", f"正在创建私有收据目录并向平台预留安装：{name}")
        state_dir = _safe_private_dir(self.state_root / f"inst-{uuid.uuid4().hex[:12]}")
        deployment = self._make_deployment(state_dir)
        prepared = deployment.prepare(resolved.config)
        prepared_id = str(prepared.installation.installation_id)
        reporter.log(
            f"已向平台预留安装：installation_id={prepared_id} state_dir={state_dir.name}",
            stream="stdout",
            phase="preparing",
        )

        if payload.get("prepare_assets") and inspected_meta.get(
            "prepare_assets_command"
        ):
            reporter.event("preparing", "正在执行插件镜像声明的受控模型资产准备步骤")
            deployment.prepare_assets()
            reporter.log(
                "模型资产准备命令执行完成。", stream="stdout", phase="preparing"
            )

        run_qualify = bool(
            payload.get("run_qualify")
            and resolved.config.manifest.resource.device == "cuda"
        )
        if run_qualify:
            reporter.event(
                "qualifying", "正在断网隔离容器中运行受控 GPU 生命周期资格测试"
            )
            reporter.log(
                f"启动 CUDA 资格校验容器（GPU={physical_gpu_uuid}，--network=none）...",
                stream="system",
                phase="qualifying",
            )
            try:
                activated = deployment.install(qualify=True)
            except Exception as exc:
                if "gpu_arbiter_not_ready" in str(exc):
                    reporter.event(
                        "activating",
                        "容器已启动，正在触发首次健康快照并重试 GPU 签名激活",
                    )
                    self._probe_registry_health_once(prepared_id)
                    activated = deployment.install(qualify=False)
                else:
                    raise
        else:
            reporter.event("activating", "正在启动推理容器并等待平台健康检查激活")
            try:
                activated = deployment.install(qualify=False)
            except Exception as exc:
                if (
                    resolved.config.manifest.resource.device == "cuda"
                    and "gpu_arbiter_not_ready" in str(exc)
                ):
                    reporter.log(
                        "首次激活等待健康快照，正在探活并重试签名激活...",
                        stream="system",
                        phase="activating",
                    )
                    self._probe_registry_health_once(prepared_id)
                    activated = deployment.install(qualify=False)
                else:
                    raise

        inst = activated.installation
        reporter.log(
            f"容器已成功激活：installation_id={inst.installation_id} status={inst.status} rev={inst.revision}",
            stream="stdout",
            phase="activating",
        )
        return {
            "installation_id": str(inst.installation_id),
            "plugin_id": inst.manifest.plugin_id,
            "status": inst.status,
            "revision": inst.revision,
            "deployment": self.deployment,
            "endpoint_host": self.endpoint_host,
            "needs_asset_approval": bool(inst.manifest.asset_manifest_sha256),
        }

    def _require_owned_deployment(self, installation_id: str) -> Any:
        normalized = str(uuid.UUID(str(installation_id)))
        owned = self.discover_owned_installations()
        state_dir = owned.get(normalized)
        if state_dir is None:
            raise DeployerRunnerError(
                f"当前部署节点 {self.deployment} 未纳管推理实例 {normalized} 的私有收据"
            )
        return self._make_deployment(state_dir)

    def _start_inference_container(
        self, job: dict[str, Any], reporter: _JobProgressReporter
    ) -> dict[str, Any]:
        inst_id = str(job["payload"]["installation_id"])
        deployment = self._require_owned_deployment(inst_id)
        reporter.event("activating", "正在从已验证收据拉起推理容器并执行健康检查")
        res = deployment.restart()
        inst = res.installation
        reporter.log(
            f"推理容器已重新激活：installation_id={inst.installation_id} rev={inst.revision}",
            stream="stdout",
            phase="activating",
        )
        return {
            "installation_id": str(inst.installation_id),
            "status": inst.status,
            "revision": inst.revision,
        }

    def _stop_inference_container(
        self, job: dict[str, Any], reporter: _JobProgressReporter
    ) -> dict[str, Any]:
        inst_id = str(job["payload"]["installation_id"])
        deployment = self._require_owned_deployment(inst_id)
        reporter.event("stopping", "正在排空在途推理请求并停止容器")
        res = deployment.disable()
        inst = res.installation
        reporter.log(
            f"推理容器已安全停止：installation_id={inst.installation_id} rev={inst.revision}",
            stream="stdout",
            phase="stopping",
        )
        return {
            "installation_id": str(inst.installation_id),
            "status": inst.status,
            "revision": inst.revision,
        }

    def _retire_inference_container(
        self, job: dict[str, Any], reporter: _JobProgressReporter
    ) -> dict[str, Any]:
        inst_id = str(job["payload"]["installation_id"])
        deployment = self._require_owned_deployment(inst_id)
        reporter.event("retiring", "正在核验无依赖并退役清理推理容器")
        res = deployment.uninstall()
        inst = res.installation
        reporter.log(
            f"推理容器已退役并清理：installation_id={inst.installation_id} rev={inst.revision}",
            stream="stdout",
            phase="retiring",
        )
        return {
            "installation_id": str(inst.installation_id),
            "status": inst.status,
            "revision": inst.revision,
        }

    def _onboard_trainer_container(
        self, job: dict[str, Any], reporter: _JobProgressReporter
    ) -> dict[str, Any]:
        from training_contract.trainer_plugin import (
            TrainerCapabilitiesV1,
            canonical_json_digest,
        )
        from yoao.container_runtime import OneShotContainerSpec

        if self.api_client is None:
            raise DeployerRunnerError("未配置平台 API 客户端，无法登记训练器")

        payload = job["payload"]
        image = validate_digest_pinned_image(
            str(payload.get("image") or ""), self.allowed_image_hosts
        )
        source_tier = str(payload.get("source_tier") or "third_party")
        auto_enable = bool(payload.get("auto_enable", False))

        reporter.event("pulling", f"正在拉取并检验训练器镜像摘要：{image}")
        runtime = self._runtime()
        try:
            image_info = runtime.inspect_image(image)
            reporter.log(
                f"训练器镜像已命中本地缓存：{image_info.image_id}",
                stream="stdout",
                phase="pulling",
            )
        except Exception:
            reporter.log(f"$ docker pull {image}", stream="system", phase="pulling")
            self._call_image_puller(image, reporter)
            reporter.flush()
            image_info = runtime.inspect_image(image)

        raw_manifest = None
        for label_key in TRAINER_MANIFEST_LABELS:
            if label_key in image_info.labels and image_info.labels[label_key]:
                raw_manifest = image_info.labels[label_key]
                break
        if not raw_manifest:
            raise DeployerRunnerError(
                "训练器镜像缺少 OCI 标签 io.yoao.plugin.manifest，无法自动解析训练器清单"
            )
        try:
            manifest = json.loads(raw_manifest)
        except ValueError as exc:
            raise DeployerRunnerError("训练器镜像 manifest 标签不是合法 JSON") from exc
        if (
            not isinstance(manifest, dict)
            or manifest.get("extension_point") != "trainer"
        ):
            raise DeployerRunnerError("镜像清单不是有效的 yoao-trainer/v1 训练器清单")
        manifest.pop("artifact", None)
        entrypoint = manifest.get("entrypoint")
        if (
            not isinstance(entrypoint, list)
            or not entrypoint
            or not all(isinstance(x, str) and x for x in entrypoint)
        ):
            raise DeployerRunnerError("训练器清单缺少有效的 entrypoint 声明")

        resource = (
            manifest.get("resource")
            if isinstance(manifest.get("resource"), dict)
            else {}
        )
        mem_mb = min(int(resource.get("memory_mb") or 1024), 4096)
        cpus = min(float(resource.get("cpus") or 1.0), 4.0)
        pids = int(resource.get("pids_limit") or 128)

        reporter.event(
            "describing",
            "正在 --network=none 断网容器中执行 describe 提取能力快照",
        )
        describe_spec = OneShotContainerSpec(
            image=image,
            command=tuple([*entrypoint, "describe"]),
            network="none",
            memory_mb=mem_mb,
            cpus=cpus,
            pids_limit=pids,
        )
        describe_out = runtime.run_oneshot(describe_spec)
        try:
            capabilities_raw = json.loads(describe_out)
            capabilities_model = TrainerCapabilitiesV1.model_validate(capabilities_raw)
        except Exception as exc:
            raise DeployerRunnerError(
                f"训练器 describe 输出不符合 yoao-trainer/v1 契约：{exc}"
            ) from exc
        reporter.log(
            f"能力快照提取成功：framework={capabilities_model.framework_id} "
            f"version={capabilities_model.framework_version} "
            f"architectures={len(capabilities_model.architectures)}",
            stream="stdout",
            phase="describing",
        )

        reporter.event(
            "preparing", f"正在向平台登记训练器：{manifest.get('plugin_id')}"
        )
        registered = self.api_client.trainer_plugins.register(
            manifest,
            capabilities_model,
            execution_mode="container",
            source_tier=source_tier,
            artifact=image,
        )

        reporter.event(
            "qualifying",
            "正在 --network=none 隔离环境中运行复验冒烟测试并生成资格报告",
        )
        smoke_out = runtime.run_oneshot(describe_spec)
        smoke_caps = TrainerCapabilitiesV1.model_validate(json.loads(smoke_out))
        smoke_digest = canonical_json_digest(smoke_caps)
        if smoke_digest != registered.capabilities_digest:
            raise DeployerRunnerError(
                "隔离复验 describe 摘要与首次登记不一致，拒绝通过资格核验"
            )

        report = {
            "passed": True,
            "plugin_id": registered.plugin_id,
            "version": registered.version,
            "execution_mode": "container",
            "capabilities_digest": registered.capabilities_digest,
            "artifact": image,
            "image_id": image_info.image_id,
            "network_mode": "none",
            "verified_at": datetime.now(UTC).isoformat(),
            "checks": {
                "digest_pinned": True,
                "offline_describe_ok": True,
                "deterministic_capabilities_digest": True,
                "contract_validated": True,
            },
        }
        report_sha256 = canonical_json_digest(report)
        qualified = self.api_client.trainer_plugins.qualify(
            registered.plugin_id,
            expected_revision=registered.revision,
            qualification_report_sha256=report_sha256,
            qualification_report=report,
        )
        reporter.log(
            f"离线资格核验通过：digest={report_sha256[:16]}...",
            stream="stdout",
            phase="qualifying",
        )

        final_record = qualified
        if auto_enable:
            reporter.event("activating", "资格核验已通过，正在自动启用训练器")
            final_record = self.api_client.trainer_plugins.enable(
                qualified.plugin_id,
                expected_revision=qualified.revision,
            )

        return {
            "plugin_id": final_record.plugin_id,
            "framework_id": final_record.framework_id,
            "status": final_record.status,
            "revision": final_record.revision,
            "deployment": self.deployment,
        }

    def run_job(self, job: dict[str, Any]) -> dict[str, Any]:
        reporter = _JobProgressReporter(
            self.transport,
            job,
            deployment=self.deployment,
            runner_id=self.runner_id,
        )
        action = job["action"]
        try:
            if action == "deploy_inference_container":
                result = self._deploy_inference_container(job, reporter)
            elif action == "start_inference_container":
                result = self._start_inference_container(job, reporter)
            elif action == "stop_inference_container":
                result = self._stop_inference_container(job, reporter)
            elif action == "retire_inference_container":
                result = self._retire_inference_container(job, reporter)
            elif action == "onboard_trainer_container":
                result = self._onboard_trainer_container(job, reporter)
            else:
                raise DeployerRunnerError(f"不支持的部署动作：{action}")
            reporter.event(
                "complete",
                "部署任务执行完成。",
                status="succeeded",
                kind="success",
                result=result,
            )
            self.write_heartbeat()
            return job
        except Exception as exc:
            uncertain = job["phase"] in {
                "preparing",
                "activating",
                "stopping",
                "retiring",
            }
            reporter.event(
                job["phase"],
                f"执行失败：{exc}",
                status="failed",
                kind="error",
                uncertain=uncertain,
            )
            self.write_heartbeat()
            return job

    def poll_once(self) -> dict[str, Any] | None:
        self.write_heartbeat()
        claimed = self.transport.claim_next_job(
            deployment=self.deployment, runner_id=self.runner_id
        )
        if claimed is None:
            return None
        return self.run_job(claimed)

    def run_forever(
        self, *, poll_interval: float = 2.0, stop_event: threading.Event | None = None
    ) -> None:
        stopper = stop_event or threading.Event()
        while not stopper.is_set():
            try:
                self.poll_once()
            except Exception as exc:
                sys.stderr.write(
                    f"[{_utc_now_iso()}] plugin-deployer poll warning: {exc}\n"
                )
                sys.stderr.flush()
            stopper.wait(poll_interval)


def _load_json_file(path: str | None) -> Any:
    if not path:
        return None
    target = Path(path).absolute()
    st = target.lstat()
    if stat.S_ISLNK(st.st_mode) or not stat.S_ISREG(st.st_mode):
        raise ValueError(
            f"Configuration file must be a regular non-symlink file: {target}"
        )
    return json.loads(target.read_text(encoding="utf-8"))


def _read_private_token(token_file: str) -> str:
    target = Path(token_file).absolute()
    st = target.lstat()
    if stat.S_ISLNK(st.st_mode) or not stat.S_ISREG(st.st_mode) or (st.st_mode & 0o077):
        raise PermissionError(
            f"Token file must be a 0600 regular non-symlink file: {target}"
        )
    token = target.read_text(encoding="utf-8").strip()
    if not token:
        raise ValueError("Token file is empty")
    return token


def _build_api_client(api_url: str, token: str) -> Any:
    from yoao import Client

    return Client(base_url=api_url, api_key=token, timeout=180.0)


def main(argv: Sequence[str] | None = None) -> int:
    parser = argparse.ArgumentParser(
        description="Restricted host/remote YOAO plugin container deployer runner"
    )
    parser.add_argument(
        "--deployment-name",
        required=True,
        help="Stable node deployment ID (e.g. gpu-node-17)",
    )
    parser.add_argument(
        "--api-url", required=True, help="YOAO API origin, e.g. http://172.26.1.23:8000"
    )
    parser.add_argument(
        "--token-file", required=True, help="0600 file containing super_admin API key"
    )
    parser.add_argument(
        "--transport",
        choices=("auto", "http", "local"),
        default="auto",
        help="Transport mode: http for remote nodes (no shared dir needed), local for API-host file queue",
    )
    parser.add_argument(
        "--operations-dir",
        default=None,
        help="0700 private queue directory shared with API (local transport only)",
    )
    parser.add_argument(
        "--state-root",
        default=str(Path.home() / ".local/state/yoao-plugin-deployer/state"),
        help="0700 private host directory storing owned plugin receipts",
    )
    parser.add_argument(
        "--allowed-image-hosts",
        required=True,
        help="Comma-separated allowed OCI registry hosts (e.g. ghcr.io,172.26.1.23:5050)",
    )
    parser.add_argument(
        "--docker-network",
        required=True,
        help="Explicit non-host Docker network for inference plugin containers",
    )
    parser.add_argument(
        "--allowed-ports",
        required=True,
        help="Comma-separated allowed host ports or ranges (e.g. 18100-18120)",
    )
    parser.add_argument(
        "--endpoint-host",
        default="127.0.0.1",
        help="Reachable host IP/DNS recorded in plugin endpoint URLs (e.g. 172.26.1.17)",
    )
    parser.add_argument(
        "--gpu-slots-file",
        default=None,
        help="Optional JSON file declaring available GPU slots",
    )
    parser.add_argument(
        "--gpu-node-name",
        default=None,
        help="When set without --gpu-slots-file, auto-discover GPUs via nvidia-smi under this node name",
    )
    parser.add_argument(
        "--gpu-verify-keyring-file",
        default=None,
        help="Optional JSON file mapping kid -> Ed25519 public key for CUDA inference plugins",
    )
    parser.add_argument(
        "--acknowledge-job",
        action="append",
        default=[],
        help="Acknowledge an interrupted job UUID after host inspection",
    )
    parser.add_argument("--poll-interval", type=float, default=2.0)
    parser.add_argument(
        "--once", action="store_true", help="Run a single poll iteration and exit"
    )

    args = parser.parse_args(argv)
    allowed_hosts = [
        h.strip() for h in args.allowed_image_hosts.split(",") if h.strip()
    ]
    allowed_ports = parse_ports_spec(args.allowed_ports)

    if args.gpu_slots_file:
        gpu_slots = _load_json_file(args.gpu_slots_file) or []
    elif args.gpu_node_name:
        gpu_slots = detect_nvidia_gpus(args.gpu_node_name)
    else:
        gpu_slots = []

    keyring = _load_json_file(args.gpu_verify_keyring_file) or {}
    token = _read_private_token(args.token_file)
    client = _build_api_client(args.api_url, token)

    use_http = args.transport == "http" or (
        args.transport == "auto" and not args.operations_dir
    )
    store = None
    transport: JobTransport
    if use_http:
        transport = HttpApiJobTransport(args.api_url, token)
    else:
        from app.services.plugin_deploy_operations import PluginDeployJobStore

        ops_dir = args.operations_dir or str(REPO_ROOT / "data/plugin-deployer")
        store = PluginDeployJobStore(ops_dir)
        transport = LocalFileJobTransport(store)

    runner = PluginDeployerRunner(
        deployment=args.deployment_name,
        api_url=args.api_url,
        store=store,
        transport=transport,
        state_root=Path(args.state_root),
        allowed_image_hosts=allowed_hosts,
        docker_network=args.docker_network,
        allowed_ports=allowed_ports,
        available_gpus=gpu_slots,
        gpu_verify_keyring=keyring,
        endpoint_host=args.endpoint_host,
        api_client=client,
        api_token=token,
    )
    runner.recover(acknowledged=args.acknowledge_job)
    if args.once:
        runner.poll_once()
        return 0
    runner.run_forever(poll_interval=args.poll_interval)
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
