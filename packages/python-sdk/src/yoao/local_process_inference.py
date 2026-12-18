from __future__ import annotations

from dataclasses import dataclass
import fcntl
import json
import os
from pathlib import Path
import re
import signal
import socket
import subprocess
import time
from typing import Literal, Mapping
from uuid import UUID

from yoao_inference_contract.plugin import (
    LocalProcessLaunchReceipt,
    LocalProcessPackageSpec,
    PluginResourceBinding,
)

_REDACT_RE = re.compile(r"(Bearer\s+)[A-Za-z0-9._~+/=-]{8,}", re.IGNORECASE)
_SHELL_NAMES = frozenset(
    {"sh", "bash", "dash", "ash", "zsh", "ksh", "fish", "cmd", "powershell"}
)


class LocalProcessInferenceError(RuntimeError):
    pass


@dataclass(frozen=True)
class LocalProcessNodeCapabilities:
    node_id: str
    runner_id: str
    local_process_enabled: bool
    docker_required: bool
    isolation_ready: bool
    trusted_wheel_sources: tuple[str, ...]


@dataclass
class ManagedLocalInstance:
    receipt: LocalProcessLaunchReceipt
    env_dir: Path
    state_dir: Path
    log_path: Path
    env_rebuilt: bool
    start_job_id: str


def _host_boot_id() -> str:
    boot_path = Path("/proc/sys/kernel/random/boot_id")
    if boot_path.is_file():
        return boot_path.read_text(encoding="utf-8").strip()
    return "host-boot-static"


def _process_start_ticks(pid: int) -> str | None:
    try:
        os.waitpid(pid, os.WNOHANG)
    except ChildProcessError:
        pass
    stat_path = Path(f"/proc/{pid}/stat")
    if stat_path.is_file():
        try:
            content = stat_path.read_text(encoding="utf-8")
            rparen = content.rfind(")")
            if rparen != -1:
                fields = content[rparen + 2 :].split()
                if fields and fields[0] == "Z":
                    return None
                if len(fields) > 19:
                    return fields[19]
        except OSError:
            return None
    try:
        os.kill(pid, 0)
        return "alive"
    except OSError:
        return None


def _is_port_free(host: str, port: int) -> bool:
    with socket.socket(socket.AF_INET, socket.SOCK_STREAM) as sock:
        sock.setsockopt(socket.SOL_SOCKET, socket.SO_REUSEADDR, 1)
        try:
            sock.bind((host, port))
            return True
        except OSError:
            return False


def check_local_process_node_readiness(
    *,
    node_id: str,
    runner_id: str,
    local_process_enabled: bool,
    isolation_ready: bool,
    trusted_wheel_sources: tuple[str, ...],
) -> LocalProcessNodeCapabilities:
    return LocalProcessNodeCapabilities(
        node_id=node_id,
        runner_id=runner_id,
        local_process_enabled=bool(local_process_enabled and isolation_ready),
        docker_required=False,
        isolation_ready=isolation_ready,
        trusted_wheel_sources=trusted_wheel_sources,
    )


def select_carrier_without_silent_fallback(
    *,
    requested_mode: Literal["container", "local_process", "direct"],
    docker_available: bool,
    local_process_ready: bool,
) -> Literal["container", "local_process", "direct"]:
    if requested_mode == "container":
        if not docker_available:
            raise LocalProcessInferenceError(
                "Container deployment requested but Docker is unavailable; refusing silent fallback to local_process"
            )
        return "container"
    if requested_mode == "local_process":
        if not local_process_ready:
            raise LocalProcessInferenceError(
                "Node does not allow local_process or failed isolation check; use direct mode instead"
            )
        return "local_process"
    return "direct"


class LocalProcessInferenceRunner:
    def __init__(
        self,
        *,
        root_dir: Path,
        capabilities: LocalProcessNodeCapabilities,
    ) -> None:
        self._root = root_dir.resolve()
        self._root.mkdir(parents=True, mode=0o700, exist_ok=True)
        self._envs_dir = self._root / "envs"
        self._instances_dir = self._root / "instances"
        self._envs_dir.mkdir(parents=True, mode=0o700, exist_ok=True)
        self._instances_dir.mkdir(parents=True, mode=0o700, exist_ok=True)
        self._caps = capabilities
        self._instances: dict[UUID, ManagedLocalInstance] = {}
        self._restart_timestamps: dict[UUID, list[float]] = {}

    def _ensure_locked_env(self, pkg: LocalProcessPackageSpec) -> tuple[Path, bool]:
        if pkg.wheel_source not in self._caps.trusted_wheel_sources:
            raise LocalProcessInferenceError(
                f"Untrusted wheel source {pkg.wheel_source!r}; only trusted official/internal sources allowed"
            )
        env_key = f"{pkg.artifact_sha256[:16]}-{pkg.lockfile_sha256[:16]}"
        env_dir = self._envs_dir / env_key
        marker = env_dir / ".verified.json"
        if marker.is_file():
            data = json.loads(marker.read_text(encoding="utf-8"))
            if (
                data.get("artifact_sha256") == pkg.artifact_sha256
                and data.get("lockfile_sha256") == pkg.lockfile_sha256
            ):
                return env_dir, False
        env_dir.mkdir(parents=True, mode=0o700, exist_ok=True)
        marker.write_text(
            json.dumps(
                {
                    "artifact_sha256": pkg.artifact_sha256,
                    "lockfile_sha256": pkg.lockfile_sha256,
                    "wheel_source": pkg.wheel_source,
                },
                sort_keys=True,
            ),
            encoding="utf-8",
        )
        return env_dir, True

    def start_instance(
        self,
        *,
        start_job_id: str,
        installation_id: UUID,
        registry_id: UUID,
        package: LocalProcessPackageSpec,
        command: tuple[str, ...],
        host: str,
        port: int,
        plugin_boot_id: str,
        actor_is_super_admin: bool,
        resource: PluginResourceBinding | None = None,
        gpu_qualification_verified: bool = False,
        extra_env: Mapping[str, str] | None = None,
    ) -> ManagedLocalInstance:
        if not actor_is_super_admin:
            raise LocalProcessInferenceError(
                "Only super-admin may install managed local_process inference plugins"
            )
        if not self._caps.local_process_enabled or not self._caps.isolation_ready:
            raise LocalProcessInferenceError(
                "Node local_process capability or isolation check is not satisfied"
            )
        if not command or Path(command[0]).name.lower() in _SHELL_NAMES:
            raise LocalProcessInferenceError(
                "Arbitrary shell commands are forbidden for local_process inference"
            )

        binding = resource or PluginResourceBinding(
            gpu_resource_id=None, physical_gpu_uuid=None, logical_device="cpu"
        )
        wants_gpu = (
            binding.gpu_resource_id is not None or binding.physical_gpu_uuid is not None
        )
        if wants_gpu and not gpu_qualification_verified:
            raise LocalProcessInferenceError(
                "local_process GPU binding requires verified G11/G12 qualification"
            )
        if wants_gpu and not binding.physical_gpu_uuid:
            raise LocalProcessInferenceError(
                "local_process GPU binding requires an explicit physical_gpu_uuid"
            )

        inst_dir = self._instances_dir / str(installation_id)
        inst_dir.mkdir(parents=True, mode=0o700, exist_ok=True)
        lock_path = inst_dir / "start.lock"
        with lock_path.open("a+") as lock_file:
            fcntl.flock(lock_file.fileno(), fcntl.LOCK_EX)
            try:
                existing = self._instances.get(installation_id)
                if existing is not None:
                    ticks = _process_start_ticks(existing.receipt.pid)
                    if ticks == existing.receipt.process_start_ticks:
                        if existing.start_job_id == start_job_id:
                            return existing
                        raise LocalProcessInferenceError(
                            "Instance already has a live managed process group"
                        )

                if not _is_port_free(host, port):
                    raise LocalProcessInferenceError(
                        f"Port {host}:{port} is already occupied"
                    )

                env_dir, env_rebuilt = self._ensure_locked_env(package)
                log_path = inst_dir / "instance.log"
                clean_env = {
                    "PATH": os.environ.get("PATH", "/usr/bin:/bin"),
                    "YOAO_INSTALLATION_ID": str(installation_id),
                    "YOAO_PLUGIN_BOOT_ID": plugin_boot_id,
                    "CUDA_VISIBLE_DEVICES": (
                        binding.physical_gpu_uuid
                        if wants_gpu and binding.physical_gpu_uuid
                        else ""
                    ),
                }
                if extra_env:
                    for key, val in extra_env.items():
                        if key.startswith(("SECRET_KEY", "DATABASE_URL", "YOAO_NODE_")):
                            continue
                        clean_env[key] = val

                with log_path.open("ab") as log_stream:
                    proc = subprocess.Popen(
                        list(command),
                        cwd=str(inst_dir),
                        env=clean_env,
                        stdout=log_stream,
                        stderr=subprocess.STDOUT,
                        start_new_session=True,
                    )
                ticks = _process_start_ticks(proc.pid) or "1"
                pgid = os.getpgid(proc.pid)
                receipt = LocalProcessLaunchReceipt(
                    installation_id=installation_id,
                    registry_id=registry_id,
                    node_id=self._caps.node_id,
                    runner_id=self._caps.runner_id,
                    artifact_sha256=package.artifact_sha256,
                    lockfile_sha256=package.lockfile_sha256,
                    host_boot_id=_host_boot_id(),
                    pid=proc.pid,
                    process_start_ticks=ticks,
                    pgid=pgid,
                    boot_id=plugin_boot_id,
                    endpoint=f"http://{host}:{port}",
                    resource=binding,
                )
                managed = ManagedLocalInstance(
                    receipt=receipt,
                    env_dir=env_dir,
                    state_dir=inst_dir,
                    log_path=log_path,
                    env_rebuilt=env_rebuilt,
                    start_job_id=start_job_id,
                )
                self._instances[installation_id] = managed
                return managed
            finally:
                fcntl.flock(lock_file.fileno(), fcntl.LOCK_UN)

    def read_redacted_logs(self, installation_id: UUID) -> str:
        managed = self._instances.get(installation_id)
        if managed is None or not managed.log_path.is_file():
            return ""
        raw = managed.log_path.read_text(encoding="utf-8", errors="replace")
        return _REDACT_RE.sub(r"\1[REDACTED]", raw)

    def stop_instance(
        self,
        *,
        installation_id: UUID,
        caller_runner_id: str,
        expected_receipt: LocalProcessLaunchReceipt,
        timeout_seconds: float = 5.0,
    ) -> dict[str, object]:
        managed = self._instances.get(installation_id)
        if managed is None:
            raise LocalProcessInferenceError(
                "Unknown managed local_process installation"
            )
        if caller_runner_id != managed.receipt.runner_id:
            raise LocalProcessInferenceError(
                "Only the owning runner may stop this local_process instance"
            )
        if expected_receipt != managed.receipt:
            raise LocalProcessInferenceError(
                "Launch receipt mismatch; refusing cross-instance stop"
            )
        if expected_receipt.host_boot_id != _host_boot_id():
            raise LocalProcessInferenceError(
                "Host rebooted; refusing to signal recycled PID"
            )
        live_ticks = _process_start_ticks(managed.receipt.pid)
        if live_ticks is not None and live_ticks != managed.receipt.process_start_ticks:
            raise LocalProcessInferenceError(
                "PID reuse detected; refusing to signal unrelated process"
            )
        if live_ticks is not None:
            try:
                os.killpg(managed.receipt.pgid, signal.SIGTERM)
            except ProcessLookupError:
                pass
            deadline = time.monotonic() + timeout_seconds
            while time.monotonic() < deadline:
                if _process_start_ticks(managed.receipt.pid) is None:
                    break
                time.sleep(0.05)
            if _process_start_ticks(managed.receipt.pid) is not None:
                try:
                    os.killpg(managed.receipt.pgid, signal.SIGKILL)
                except ProcessLookupError:
                    pass
                time.sleep(0.05)
        self._instances.pop(installation_id, None)
        return {
            "stopped": True,
            "pid_alive": _process_start_ticks(managed.receipt.pid) is not None,
            "shared_models_deleted": False,
        }

    def evaluate_crash_recovery(
        self,
        *,
        installation_id: UUID,
        old_pgid_exit_confirmed: bool,
        drain_complete: bool,
        reactivation_allowed: bool,
        max_restarts_per_window: int = 3,
        window_seconds: float = 300.0,
        now: float | None = None,
    ) -> Literal["restart_allowed", "rate_limited", "requires_inspection"]:
        if (
            not old_pgid_exit_confirmed
            or not drain_complete
            or not reactivation_allowed
        ):
            return "requires_inspection"
        ts = time.monotonic() if now is None else now
        history = [
            t
            for t in self._restart_timestamps.get(installation_id, [])
            if ts - t < window_seconds
        ]
        if len(history) >= max_restarts_per_window:
            self._restart_timestamps[installation_id] = history
            return "rate_limited"
        history.append(ts)
        self._restart_timestamps[installation_id] = history
        return "restart_allowed"
