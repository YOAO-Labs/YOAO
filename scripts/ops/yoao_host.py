from __future__ import annotations

from collections.abc import Callable, Sequence
from dataclasses import asdict, dataclass
import fcntl
import json
import os
from pathlib import Path
import platform
import re
import shutil
import signal
import socket
import stat
import subprocess
import sys
import time
from typing import Literal, Mapping

ROOT = Path(__file__).resolve().parents[2]
API_DIR = ROOT / "apps" / "api"
if str(API_DIR) not in sys.path:
    sys.path.insert(0, str(API_DIR))
if str(Path(__file__).resolve().parent) not in sys.path:
    sys.path.insert(0, str(Path(__file__).resolve().parent))

from app.assembly.runtime_manifest import RUNTIME_WORKER_GROUPS  # noqa: E402
from yoao_credentials import check_secret_file_permissions, parse_env_file  # noqa: E402

_DOCKER_NETWORK_RE = re.compile(r"^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,127}$")

SupervisorKind = Literal["foreground", "systemd"]

OPTIONAL_STANDALONE_SERVICES: tuple[str, ...] = (
    "inference",
    "media-probe",
    "media",
    "mask-store",
    "storage-gateway",
    "plugin-deployer",
)

_SENSITIVE_PRIVILEGE_KEYS: frozenset[str] = frozenset(
    {
        "MIGRATION_DATABASE_URL",
        "MIGRATION_DATABASE_URL_FILE",
        "INSIGHTS_REFRESH_DATABASE_URL",
        "INSIGHTS_REFRESH_DATABASE_URL_FILE",
        "JOBS_DISPATCH_DATABASE_URL",
        "JOBS_DISPATCH_DATABASE_URL_FILE",
        "JOBS_PUBLICATION_DATABASE_URL",
        "JOBS_PUBLICATION_DATABASE_URL_FILE",
        "EXPORT_EXECUTION_DATABASE_URL",
        "EXPORT_EXECUTION_DATABASE_URL_FILE",
        "FORMAT_ADAPTER_ENCRYPTION_KEY",
        "FORMAT_ADAPTER_ENCRYPTION_KEY_FILE",
        "NOTIFICATION_CHANNEL_ENCRYPTION_KEY",
        "NOTIFICATION_CHANNEL_ENCRYPTION_KEY_FILE",
        "INFERENCE_PLUGIN_ENCRYPTION_KEY",
        "INFERENCE_PLUGIN_ENCRYPTION_KEY_FILE",
        "CONNECTOR_ENCRYPTION_KEY",
        "CONNECTOR_ENCRYPTION_KEY_FILE",
        "GPU_LIFECYCLE_SIGNING_KEYS_FILE",
        "GPU_ARBITER_COLLECTOR_DATABASE_URL",
        "GPU_ARBITER_COLLECTOR_DATABASE_URL_FILE",
        "PLUGIN_DEPLOYER_RUNNER_TOKEN",
        "PLUGIN_DEPLOYER_RUNNER_TOKEN_FILE",
    }
)

_SERVICE_ALLOWED_PRIVILEGE_KEYS: dict[str, frozenset[str]] = {
    "api": frozenset(
        {
            "JOBS_PUBLICATION_DATABASE_URL",
            "JOBS_PUBLICATION_DATABASE_URL_FILE",
            "FORMAT_ADAPTER_ENCRYPTION_KEY",
            "FORMAT_ADAPTER_ENCRYPTION_KEY_FILE",
            "NOTIFICATION_CHANNEL_ENCRYPTION_KEY",
            "NOTIFICATION_CHANNEL_ENCRYPTION_KEY_FILE",
            "INFERENCE_PLUGIN_ENCRYPTION_KEY",
            "INFERENCE_PLUGIN_ENCRYPTION_KEY_FILE",
            "GPU_LIFECYCLE_SIGNING_KEYS_FILE",
            "PLUGIN_DEPLOYER_RUNNER_TOKEN",
            "PLUGIN_DEPLOYER_RUNNER_TOKEN_FILE",
        }
    ),
    "celery-beat": frozenset(),
    "celery-worker": frozenset(
        {
            "JOBS_PUBLICATION_DATABASE_URL",
            "JOBS_PUBLICATION_DATABASE_URL_FILE",
            "FORMAT_ADAPTER_ENCRYPTION_KEY",
            "FORMAT_ADAPTER_ENCRYPTION_KEY_FILE",
            "NOTIFICATION_CHANNEL_ENCRYPTION_KEY",
            "NOTIFICATION_CHANNEL_ENCRYPTION_KEY_FILE",
            "INFERENCE_PLUGIN_ENCRYPTION_KEY",
            "INFERENCE_PLUGIN_ENCRYPTION_KEY_FILE",
            "GPU_LIFECYCLE_SIGNING_KEYS_FILE",
        }
    ),
    "celery-worker-maintenance": frozenset(
        {
            "INSIGHTS_REFRESH_DATABASE_URL",
            "INSIGHTS_REFRESH_DATABASE_URL_FILE",
        }
    ),
    "celery-worker-gpu": frozenset(
        {
            "JOBS_PUBLICATION_DATABASE_URL",
            "JOBS_PUBLICATION_DATABASE_URL_FILE",
            "INFERENCE_PLUGIN_ENCRYPTION_KEY",
            "INFERENCE_PLUGIN_ENCRYPTION_KEY_FILE",
            "GPU_LIFECYCLE_SIGNING_KEYS_FILE",
        }
    ),
    "celery-worker-cpu": frozenset(
        {
            "JOBS_PUBLICATION_DATABASE_URL",
            "JOBS_PUBLICATION_DATABASE_URL_FILE",
            "INFERENCE_PLUGIN_ENCRYPTION_KEY",
            "INFERENCE_PLUGIN_ENCRYPTION_KEY_FILE",
        }
    ),
    "celery-worker-export": frozenset(
        {
            "JOBS_PUBLICATION_DATABASE_URL",
            "JOBS_PUBLICATION_DATABASE_URL_FILE",
            "EXPORT_EXECUTION_DATABASE_URL",
            "EXPORT_EXECUTION_DATABASE_URL_FILE",
            "FORMAT_ADAPTER_ENCRYPTION_KEY",
            "FORMAT_ADAPTER_ENCRYPTION_KEY_FILE",
        }
    ),
    "celery-worker-image-pyramid": frozenset(),
    "celery-worker-gpu-control": frozenset(
        {
            "INFERENCE_PLUGIN_ENCRYPTION_KEY",
            "INFERENCE_PLUGIN_ENCRYPTION_KEY_FILE",
            "GPU_LIFECYCLE_SIGNING_KEYS_FILE",
            "GPU_ARBITER_COLLECTOR_DATABASE_URL",
            "GPU_ARBITER_COLLECTOR_DATABASE_URL_FILE",
        }
    ),
    "celery-worker-jobs-recovery": frozenset(
        {
            "JOBS_DISPATCH_DATABASE_URL",
            "JOBS_DISPATCH_DATABASE_URL_FILE",
            "JOBS_PUBLICATION_DATABASE_URL",
            "JOBS_PUBLICATION_DATABASE_URL_FILE",
        }
    ),
    "inference": frozenset(
        {
            "INFERENCE_PLUGIN_ENCRYPTION_KEY",
            "INFERENCE_PLUGIN_ENCRYPTION_KEY_FILE",
            "GPU_LIFECYCLE_SIGNING_KEYS_FILE",
            "GPU_ARBITER_COLLECTOR_DATABASE_URL",
            "GPU_ARBITER_COLLECTOR_DATABASE_URL_FILE",
        }
    ),
    "storage-gateway": frozenset(),
    "media-probe": frozenset(),
    "media": frozenset(),
    "mask-store": frozenset(),
    "plugin-deployer": frozenset(
        {
            "PLUGIN_DEPLOYER_RUNNER_TOKEN",
            "PLUGIN_DEPLOYER_RUNNER_TOKEN_FILE",
        }
    ),
}

_REDACT_PATTERNS: tuple[tuple[re.Pattern[str], str], ...] = (
    (re.compile(r"(Bearer\s+)[A-Za-z0-9._~+/=-]{8,}", re.IGNORECASE), r"\1[REDACTED]"),
    (re.compile(r"(postgresql(?:\+\w+)?://[^:\s]+:)[^@\s]+(@)"), r"\1[REDACTED]\2"),
    (re.compile(r"(redis://:?)[^@\s]+(@)"), r"\1[REDACTED]\2"),
    (re.compile(r"(enc:v1:)[A-Za-z0-9_-]{12,}"), r"\1[REDACTED]"),
)


class HostSupervisorError(RuntimeError):
    def __init__(self, component: str, message: str) -> None:
        super().__init__(f"[{component}] {message}")
        self.component = component


@dataclass(frozen=True)
class HostServiceCommand:
    name: str
    argv: tuple[str, ...]
    cwd: str
    port: int | None = None
    singleton: bool = False


@dataclass
class ManagedProcessRecord:
    name: str
    pid: int
    pgid: int
    start_ticks: str
    argv: list[str]
    log_path: str
    port: int | None = None


def redact_log_text(raw: str) -> str:
    text = raw
    for pattern, repl in _REDACT_PATTERNS:
        text = pattern.sub(repl, text)
    return text


def _process_start_ticks(pid: int) -> str | None:
    if pid < 1:
        return None
    try:
        os.waitpid(pid, os.WNOHANG)
    except (ChildProcessError, PermissionError, OSError):
        pass
    stat_path = Path(f"/proc/{pid}/stat")
    if not stat_path.is_file():
        return None
    try:
        content = stat_path.read_text(encoding="utf-8")
        rparen = content.rfind(")")
        if rparen != -1:
            fields = content[rparen + 2 :].split()
            if fields and fields[0] == "Z":
                return None
            if len(fields) > 19 and fields[19].isascii() and fields[19].isdigit():
                return fields[19]
    except OSError:
        return None
    return None


def is_owned_process_alive(record: ManagedProcessRecord) -> bool:
    if record.pid < 1:
        return False
    if Path("/proc").is_dir():
        ticks = _process_start_ticks(record.pid)
        if ticks is None:
            return False
        if record.start_ticks:
            return ticks == record.start_ticks
        return True
    try:
        os.waitpid(record.pid, os.WNOHANG)
    except (ChildProcessError, PermissionError, OSError):
        pass
    try:
        os.kill(record.pid, 0)
        return True
    except ProcessLookupError:
        return False
    except PermissionError:
        return True


def is_port_available(host: str, port: int) -> bool:
    with socket.socket(socket.AF_INET, socket.SOCK_STREAM) as sock:
        sock.setsockopt(socket.SOL_SOCKET, socket.SO_REUSEADDR, 1)
        try:
            sock.bind((host, port))
            return True
        except OSError:
            return False


def resolve_worker_service_name(name: str) -> str:
    cleaned = name.strip()
    known = {group.service_name for group in RUNTIME_WORKER_GROUPS}
    if cleaned in known:
        return cleaned
    if cleaned == "default":
        return "celery-worker"
    prefixed = f"celery-worker-{cleaned}"
    if prefixed in known:
        return prefixed
    valid_instances = [
        "default"
        if g.service_name == "celery-worker"
        else g.service_name.removeprefix("celery-worker-")
        for g in RUNTIME_WORKER_GROUPS
    ]
    raise HostSupervisorError(
        "run-worker",
        f"Unknown worker group {name!r}; expected one of {', '.join(valid_instances)} or {', '.join(sorted(known))}",
    )


def build_service_env(
    service_name: str,
    base_env: Mapping[str, str],
) -> dict[str, str]:
    allowed = _SERVICE_ALLOWED_PRIVILEGE_KEYS.get(service_name, frozenset())
    env = dict(base_env)
    for key in _SENSITIVE_PRIVILEGE_KEYS:
        if key not in allowed:
            env.pop(key, None)
    env["ALEMBIC_AUTO_UPGRADE"] = "false"
    env["YOAO_DISABLE_DOTENV"] = "1"
    env.pop("E2E_SEED_ENABLED", None)
    return env


def _parse_allowed_ports(raw: str) -> list[int]:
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


def verify_plugin_deployer_preflight(
    *,
    env_map: Mapping[str, str],
    require_non_root: bool = True,
    require_docker: bool = True,
    ensure_network: bool = False,
    euid: int | None = None,
    which_fn: Callable[[str], str | None] = shutil.which,
    run_cmd: Callable[..., subprocess.CompletedProcess[str]] | None = None,
    port_checker: Callable[[str, int], bool] = is_port_available,
) -> dict[str, object]:
    checks: list[dict[str, object]] = []
    docker_invocations = 0

    def record(component: str, ok: bool, detail: str, *, required: bool = True) -> None:
        checks.append(
            {
                "component": component,
                "ok": ok,
                "required": required,
                "detail": detail,
            }
        )

    def _exec(
        cmd: Sequence[str], timeout: int = 10
    ) -> subprocess.CompletedProcess[str]:
        nonlocal docker_invocations
        docker_invocations += 1
        if run_cmd is not None:
            return run_cmd(list(cmd), timeout=timeout)
        return subprocess.run(
            list(cmd),
            capture_output=True,
            text=True,
            timeout=timeout,
            check=False,
        )

    effective_uid = os.geteuid() if euid is None else euid
    if require_non_root:
        record(
            "runner_non_root",
            effective_uid != 0,
            f"euid={effective_uid}"
            if effective_uid != 0
            else "Plugin deployer runner must run as a non-root host user (euid=0 rejected)",
        )

    direct_token = env_map.get("PLUGIN_DEPLOYER_RUNNER_TOKEN", "").strip()
    token_file = env_map.get("PLUGIN_DEPLOYER_RUNNER_TOKEN_FILE", "").strip()
    if direct_token and token_file:
        record(
            "deployer_token",
            False,
            "Mutual exclusion violation: both PLUGIN_DEPLOYER_RUNNER_TOKEN and PLUGIN_DEPLOYER_RUNNER_TOKEN_FILE are set",
        )
    elif token_file:
        perm_err = check_secret_file_permissions(Path(token_file))
        if perm_err:
            record("deployer_token", False, perm_err)
        else:
            val = Path(token_file).read_text(encoding="utf-8").strip()
            record(
                "deployer_token",
                len(val) >= 16,
                f"file={token_file}"
                if len(val) >= 16
                else f"token file too short or empty: {token_file}",
            )
    elif direct_token:
        record(
            "deployer_token",
            len(direct_token) >= 16,
            "inline token configured"
            if len(direct_token) >= 16
            else "PLUGIN_DEPLOYER_RUNNER_TOKEN is too short",
        )
    else:
        record(
            "deployer_token",
            False,
            "Neither PLUGIN_DEPLOYER_RUNNER_TOKEN_FILE nor PLUGIN_DEPLOYER_RUNNER_TOKEN is configured",
        )

    raw_state_root = env_map.get("PLUGIN_DEPLOYER_STATE_ROOT", "").strip()
    if raw_state_root:
        sr_path = Path(raw_state_root)
        if sr_path.exists():
            sr_ok = (
                sr_path.is_dir()
                and not sr_path.is_symlink()
                and (stat.S_IMODE(sr_path.stat().st_mode) & 0o077) == 0
            )
            record(
                "deployer_state_root",
                sr_ok,
                str(sr_path)
                if sr_ok
                else f"State root {sr_path} must be a 0700 non-symlink directory",
            )

    raw_build_roots = env_map.get("PLUGIN_DEPLOYER_ALLOWED_BUILD_ROOTS", "").strip()
    if raw_build_roots:
        roots_list = [p.strip() for p in raw_build_roots.split(",") if p.strip()]
        root_errors: list[str] = []
        for item in roots_list:
            rp = Path(item).expanduser()
            if not rp.is_absolute():
                root_errors.append(f"relative root rejected: {item}")
            elif rp == Path("/") or (rp.exists() and rp.resolve() == Path("/")):
                root_errors.append("filesystem root '/' is forbidden")
            elif rp.exists() and (rp.is_symlink() or not rp.is_dir()):
                root_errors.append(f"must be a real non-symlink directory: {rp}")
        record(
            "allowed_build_roots",
            len(roots_list) > 0 and not root_errors,
            ",".join(roots_list) if not root_errors else "; ".join(root_errors),
        )

    docker_network = (
        env_map.get("PLUGIN_DEPLOYER_DOCKER_NETWORK", "yoao-plugins").strip()
        or "yoao-plugins"
    )
    net_name_ok = (
        docker_network != "host"
        and _DOCKER_NETWORK_RE.fullmatch(docker_network) is not None
    )
    record(
        "docker_network_name",
        net_name_ok,
        docker_network
        if net_name_ok
        else f"Invalid or forbidden Docker network name: {docker_network!r}",
    )

    raw_ports = env_map.get("PLUGIN_DEPLOYER_ALLOWED_PORTS", "18100-18120").strip()
    free_ports: list[int] = []
    try:
        allowed_ports = _parse_allowed_ports(raw_ports)
        if effective_uid != 0 and any(p < 1024 for p in allowed_ports):
            record(
                "allowed_ports",
                False,
                "Non-root runner cannot bind privileged allowed_ports (< 1024)",
            )
        else:
            free_ports = [p for p in allowed_ports if port_checker("0.0.0.0", p)]
            record(
                "allowed_ports",
                len(free_ports) > 0,
                f"free={len(free_ports)}/{len(allowed_ports)}"
                if free_ports
                else f"All configured allowed_ports ({raw_ports}) are currently occupied",
            )
    except ValueError as exc:
        record("allowed_ports", False, str(exc))

    if not require_docker:
        uv_bin = which_fn("uv")
        record(
            "uv_cli",
            uv_bin is not None,
            uv_bin
            or "uv CLI binary not found in PATH (required when Docker is unavailable)",
            required=True,
        )

    if require_docker or ensure_network:
        docker_bin = which_fn("docker")
        record(
            "docker_cli",
            docker_bin is not None,
            docker_bin or "docker CLI binary not found in PATH",
            required=require_docker,
        )
        if docker_bin is not None:
            info_proc = _exec(
                [
                    docker_bin,
                    "--context",
                    "default",
                    "info",
                    "--format",
                    "{{.ServerVersion}}",
                ]
            )
            daemon_ok = info_proc.returncode == 0 and bool(info_proc.stdout.strip())
            record(
                "docker_permissions",
                daemon_ok,
                f"server={info_proc.stdout.strip()}"
                if daemon_ok
                else f"Docker daemon unreachable or permission denied: {(info_proc.stderr or info_proc.stdout).strip()[:240]}",
                required=require_docker,
            )
            if daemon_ok and net_name_ok:
                net_proc = _exec(
                    [
                        docker_bin,
                        "--context",
                        "default",
                        "network",
                        "inspect",
                        "--format",
                        "{{.Driver}}",
                        docker_network,
                    ]
                )
                if net_proc.returncode != 0 and ensure_network:
                    create_proc = _exec(
                        [
                            docker_bin,
                            "--context",
                            "default",
                            "network",
                            "create",
                            "--driver",
                            "bridge",
                            docker_network,
                        ]
                    )
                    if create_proc.returncode == 0:
                        net_proc = _exec(
                            [
                                docker_bin,
                                "--context",
                                "default",
                                "network",
                                "inspect",
                                "--format",
                                "{{.Driver}}",
                                docker_network,
                            ]
                        )
                driver = (
                    net_proc.stdout.strip().lower() if net_proc.returncode == 0 else ""
                )
                net_ready = net_proc.returncode == 0 and driver not in {
                    "",
                    "host",
                    "null",
                }
                record(
                    "docker_network",
                    net_ready,
                    f"{docker_network} (driver={driver})"
                    if net_ready
                    else f"Docker network {docker_network!r} missing or uses forbidden driver {driver!r}",
                    required=require_docker,
                )

    failed_required = [item for item in checks if item["required"] and not item["ok"]]
    return {
        "ok": len(failed_required) == 0,
        "docker_invocations": docker_invocations,
        "checks": checks,
        "failed_components": [item["component"] for item in failed_required],
        "docker_network": docker_network,
        "free_ports": free_ports,
    }


def build_host_service_plan(
    *,
    repo_root: Path = ROOT,
    python_bin: str | None = None,
    compact: bool = False,
    api_host: str = "127.0.0.1",
    api_port: int = 8000,
    standalone_services: tuple[str, ...] = (),
    include_plugin_deployer: bool = True,
) -> list[HostServiceCommand]:
    py = python_bin or str(repo_root / "apps" / "api" / ".venv" / "bin" / "python")
    api_cwd = str(repo_root / "apps" / "api")
    plan: list[HostServiceCommand] = [
        HostServiceCommand(
            name="api",
            argv=(
                py,
                "-m",
                "uvicorn",
                "app.main:app",
                "--host",
                api_host,
                "--port",
                str(api_port),
            ),
            cwd=api_cwd,
            port=api_port,
        ),
        HostServiceCommand(
            name="celery-beat",
            argv=(
                py,
                "-m",
                "celery",
                "-A",
                "app.workers.celery_app",
                "beat",
                "-l",
                "info",
            ),
            cwd=api_cwd,
            singleton=True,
        ),
    ]
    for group in RUNTIME_WORKER_GROUPS:
        concurrency = (
            group.compact_concurrency if compact else group.default_concurrency
        )
        argv = [
            py,
            "-m",
            "celery",
            "-A",
            "app.workers.celery_app",
            "worker",
            "-l",
            "info",
            "-Q",
            ",".join(group.queues),
            f"--concurrency={concurrency}",
        ]
        if group.prefetch_multiplier is not None:
            argv.append(f"--prefetch-multiplier={group.prefetch_multiplier}")
        if group.max_memory_per_child_kb is not None:
            argv.append(f"--max-memory-per-child={group.max_memory_per_child_kb}")
        plan.append(
            HostServiceCommand(
                name=group.service_name,
                argv=tuple(argv),
                cwd=api_cwd,
            )
        )

    unknown_standalone = sorted(
        set(standalone_services) - set(OPTIONAL_STANDALONE_SERVICES)
    )
    if unknown_standalone:
        raise HostSupervisorError(
            "plan", f"Unsupported standalone services: {', '.join(unknown_standalone)}"
        )
    standalone_modules = {
        "inference": ("yoao_inference", str(repo_root / "apps" / "inference"), 8768),
        "media-probe": (
            "yoao_media_probe",
            str(repo_root / "apps" / "media-probe"),
            8769,
        ),
        "media": ("yoao_media", str(repo_root / "apps" / "media"), 8770),
        "mask-store": ("yoao_mask_store", str(repo_root / "apps" / "mask-store"), 8771),
        "storage-gateway": (
            "yoao_storage_gateway_runtime",
            str(repo_root / "apps" / "storage-gateway"),
            8767,
        ),
    }

    def _plugin_deployer_command() -> HostServiceCommand:
        return HostServiceCommand(
            name="plugin-deployer",
            argv=(
                py,
                str(repo_root / "scripts" / "ops" / "plugin-deployer-runner.py"),
                "--transport",
                "http",
                "--api-url",
                f"http://{api_host}:{api_port}",
            ),
            cwd=str(repo_root),
        )

    added_deployer = False
    if include_plugin_deployer:
        plan.append(_plugin_deployer_command())
        added_deployer = True

    for svc in standalone_services:
        if svc == "plugin-deployer":
            if not added_deployer:
                plan.append(_plugin_deployer_command())
                added_deployer = True
            continue
        module_name, cwd, port = standalone_modules[svc]
        plan.append(
            HostServiceCommand(
                name=svc,
                argv=(py, "-m", module_name),
                cwd=cwd,
                port=port,
            )
        )
    return plan


def check_host_environment(
    *,
    repo_root: Path = ROOT,
    env_file: Path,
    secrets_dir: Path,
    api_host: str = "127.0.0.1",
    api_port: int = 8000,
    verify_docker: bool = False,
) -> dict[str, object]:
    checks: list[dict[str, object]] = []
    env_map = parse_env_file(env_file)

    def record(component: str, ok: bool, detail: str, *, required: bool = True) -> None:
        checks.append(
            {
                "component": component,
                "ok": ok,
                "required": required,
                "detail": detail,
            }
        )

    api_python = repo_root / "apps" / "api" / ".venv" / "bin" / "python"
    record("python_venv", api_python.is_file(), str(api_python))
    uv_bin = shutil.which("uv")
    record("uv", uv_bin is not None, uv_bin or "uv not found in PATH")
    trackeval = repo_root / "apps" / "api" / "vendor" / "TrackEval"
    record("trackeval", trackeval.is_dir(), str(trackeval), required=False)
    record(
        "ffmpeg",
        shutil.which("ffmpeg") is not None,
        shutil.which("ffmpeg") or "missing",
        required=False,
    )
    record(
        "ffprobe",
        shutil.which("ffprobe") is not None,
        shutil.which("ffprobe") or "missing",
        required=False,
    )
    icc_path = Path(
        env_map.get("IMAGE_PYRAMID_SRGB_PROFILE", "/usr/share/color/icc/sRGB.icc")
    )
    record("icc_profile", icc_path.is_file(), str(icc_path), required=False)
    web_dist = repo_root / "apps" / "web" / "dist"
    record(
        "web_build",
        web_dist.is_dir(),
        f"{web_dist} (build check only; gateway not started)",
        required=False,
    )
    gateway = shutil.which("caddy") or shutil.which("nginx")
    record(
        "gateway_binary",
        gateway is not None,
        (
            f"{gateway} (binary installed; reverse proxy not started or verified ready)"
            if gateway
            else "neither caddy nor nginx found"
        ),
        required=False,
    )

    db_url = env_map.get("DATABASE_URL", "").strip()
    record(
        "database_dsn",
        bool(db_url and db_url.startswith("postgresql")),
        "configured"
        if db_url.startswith("postgresql")
        else "missing or invalid DATABASE_URL",
    )
    redis_url = env_map.get("REDIS_URL", "").strip()
    record(
        "redis_url",
        bool(redis_url and redis_url.startswith("redis")),
        "configured"
        if redis_url.startswith("redis")
        else "missing or invalid REDIS_URL",
    )
    minio_ep = env_map.get("MINIO_ENDPOINT", "").strip()
    record(
        "object_storage",
        bool(minio_ep),
        "configured" if minio_ep else "missing MINIO_ENDPOINT",
    )

    if secrets_dir.exists():
        mode = stat.S_IMODE(secrets_dir.stat().st_mode)
        record(
            "secrets_dir",
            secrets_dir.is_dir() and (mode & 0o077) == 0,
            f"{secrets_dir} mode={oct(mode)}",
        )
    else:
        record("secrets_dir", False, f"missing {secrets_dir}")

    record(
        "api_port",
        is_port_available(api_host, api_port),
        f"{api_host}:{api_port}",
    )

    sys_name = platform.system().lower()
    if sys_name == "linux":
        fs_src = repo_root / "packages" / "filesystem-read" / "src"
        if str(fs_src) not in sys.path:
            sys.path.insert(0, str(fs_src))
        try:
            from yoao_filesystem_read.roots import _open_beneath

            dir_fd = os.open(
                str(secrets_dir if secrets_dir.is_dir() else repo_root),
                os.O_RDONLY | os.O_DIRECTORY,
            )
            try:
                probe_fd = _open_beneath(dir_fd, ".", directory=True)
                os.close(probe_fd)
            finally:
                os.close(dir_fd)
            record(
                "linux_openat2", True, f"arch={platform.machine()} openat2=supported"
            )
        except Exception as exc:
            record("linux_openat2", False, str(exc))
    else:
        record(
            "platform_storage_mode",
            True,
            f"platform={sys_name}: trial upload/object-storage mode only (no local root fallback)",
            required=False,
        )

    docker_invocations = 0
    has_deployer_token = bool(
        env_map.get("PLUGIN_DEPLOYER_RUNNER_TOKEN", "").strip()
        or env_map.get("PLUGIN_DEPLOYER_RUNNER_TOKEN_FILE", "").strip()
    )
    if verify_docker or has_deployer_token:
        deployer_preflight = verify_plugin_deployer_preflight(
            env_map=env_map,
            require_non_root=True,
            require_docker=verify_docker,
            ensure_network=False,
        )
        docker_invocations += int(deployer_preflight["docker_invocations"])
        for item in deployer_preflight["checks"]:
            checks.append(item)
    else:
        net_name = (
            env_map.get("PLUGIN_DEPLOYER_DOCKER_NETWORK", "yoao-plugins").strip()
            or "yoao-plugins"
        )
        record(
            "docker_network_name",
            net_name != "host" and _DOCKER_NETWORK_RE.fullmatch(net_name) is not None,
            net_name,
        )

    failed_required = [item for item in checks if item["required"] and not item["ok"]]
    return {
        "ok": len(failed_required) == 0,
        "docker_invocations": docker_invocations,
        "checks": checks,
        "failed_components": [item["component"] for item in failed_required],
    }


class HostSupervisor:
    def __init__(
        self,
        *,
        state_dir: Path,
        supervisor_kind: SupervisorKind = "foreground",
    ) -> None:
        self._state_dir = state_dir.resolve()
        self._state_dir.mkdir(parents=True, mode=0o700, exist_ok=True)
        self._logs_dir = self._state_dir / "logs"
        self._logs_dir.mkdir(parents=True, mode=0o700, exist_ok=True)
        self._state_file = self._state_dir / "state.json"
        self._lock_file = self._state_dir / "supervisor.lock"
        self._supervisor_kind = supervisor_kind

    def _acquire_exclusive_lock(self):
        handle = self._lock_file.open("a+")
        try:
            fcntl.flock(handle.fileno(), fcntl.LOCK_EX | fcntl.LOCK_NB)
        except BlockingIOError:
            handle.close()
            raise HostSupervisorError(
                "supervisor",
                f"Another supervisor already holds {self._lock_file}; only one supervisor may run at a time.",
            ) from None
        return handle

    def _read_state(self) -> dict[str, object]:
        if not self._state_file.is_file():
            return {"supervisor": None, "processes": {}}
        return json.loads(self._state_file.read_text(encoding="utf-8"))

    def _write_state(self, state: dict[str, object]) -> None:
        tmp = self._state_file.with_suffix(".tmp")
        tmp.write_text(
            json.dumps(state, indent=2, sort_keys=True) + "\n", encoding="utf-8"
        )
        os.chmod(tmp, 0o600)
        os.replace(tmp, self._state_file)

    def up(
        self,
        commands: list[HostServiceCommand],
        *,
        base_env: Mapping[str, str],
        host: str = "127.0.0.1",
    ) -> dict[str, object]:
        lock_handle = self._acquire_exclusive_lock()
        try:
            current = self._read_state()
            existing_supervisor = current.get("supervisor")
            if (
                existing_supervisor
                and existing_supervisor != self._supervisor_kind
                and any(
                    is_owned_process_alive(ManagedProcessRecord(**rec))
                    for rec in current.get("processes", {}).values()
                )
            ):
                raise HostSupervisorError(
                    "supervisor",
                    f"Stack is already managed by {existing_supervisor}; stop it before starting {self._supervisor_kind}.",
                )

            beat_count = sum(
                1 for cmd in commands if cmd.singleton or cmd.name == "celery-beat"
            )
            if beat_count > 1:
                raise HostSupervisorError(
                    "celery-beat",
                    "Refusing to launch more than one singleton celery-beat.",
                )

            alive_existing = {
                name: ManagedProcessRecord(**rec)
                for name, rec in current.get("processes", {}).items()
                if is_owned_process_alive(ManagedProcessRecord(**rec))
            }
            if alive_existing:
                raise HostSupervisorError(
                    "supervisor",
                    f"Services already running: {', '.join(sorted(alive_existing))}. Stop them first.",
                )

            for cmd in commands:
                if cmd.port is not None and not is_port_available(host, cmd.port):
                    raise HostSupervisorError(
                        cmd.name, f"Port {host}:{cmd.port} is already in use."
                    )
                if cmd.name == "plugin-deployer" and any(
                    "plugin-deployer-runner.py" in part for part in cmd.argv
                ):
                    deployer_env = build_service_env("plugin-deployer", base_env)
                    require_docker = deployer_env.get(
                        "PLUGIN_DEPLOYER_REQUIRE_DOCKER", ""
                    ).strip().lower() in {"1", "true", "yes"}
                    preflight = verify_plugin_deployer_preflight(
                        env_map=deployer_env,
                        require_non_root=True,
                        require_docker=require_docker,
                        ensure_network=require_docker,
                    )
                    if not preflight["ok"]:
                        failed_str = ", ".join(preflight["failed_components"])
                        raise HostSupervisorError(
                            "plugin-deployer",
                            f"Plugin deployer preflight failed ({failed_str}): {preflight['checks']}",
                        )

            started: dict[str, ManagedProcessRecord] = {}
            try:
                for cmd in commands:
                    log_path = self._logs_dir / f"{cmd.name}.log"
                    svc_env = build_service_env(cmd.name, base_env)
                    with log_path.open("ab") as log_stream:
                        proc = subprocess.Popen(
                            list(cmd.argv),
                            cwd=cmd.cwd,
                            env=svc_env,
                            stdout=log_stream,
                            stderr=subprocess.STDOUT,
                            start_new_session=True,
                        )
                    ticks = _process_start_ticks(proc.pid) or ""
                    pgid = os.getpgid(proc.pid)
                    started[cmd.name] = ManagedProcessRecord(
                        name=cmd.name,
                        pid=proc.pid,
                        pgid=pgid,
                        start_ticks=ticks,
                        argv=list(cmd.argv),
                        log_path=str(log_path),
                        port=cmd.port,
                    )
                time.sleep(0.15)
                for name, rec in started.items():
                    if not is_owned_process_alive(rec):
                        raise HostSupervisorError(
                            name,
                            f"Process exited immediately during startup (log: {rec.log_path})",
                        )
            except Exception:
                self._terminate_records(started.values(), timeout_seconds=3.0)
                raise

            self._write_state(
                {
                    "supervisor": self._supervisor_kind,
                    "processes": {name: asdict(rec) for name, rec in started.items()},
                }
            )
            return {
                "ok": True,
                "supervisor": self._supervisor_kind,
                "docker_invocations": 0,
                "started": sorted(started.keys()),
                "beat_count": beat_count,
            }
        finally:
            fcntl.flock(lock_handle.fileno(), fcntl.LOCK_UN)
            lock_handle.close()

    def status(self) -> dict[str, object]:
        state = self._read_state()
        services: dict[str, dict[str, object]] = {}
        for name, raw in state.get("processes", {}).items():
            rec = ManagedProcessRecord(**raw)
            alive = is_owned_process_alive(rec)
            services[name] = {
                "pid": rec.pid,
                "pgid": rec.pgid,
                "alive": alive,
                "stale_pid": not alive,
                "port": rec.port,
                "log_path": rec.log_path,
            }
        return {
            "supervisor": state.get("supervisor"),
            "services": services,
            "alive_count": sum(1 for item in services.values() if item["alive"]),
        }

    def logs(self, service_name: str, *, tail_lines: int = 200) -> str:
        log_path = self._logs_dir / f"{service_name}.log"
        if not log_path.is_file():
            raise HostSupervisorError(service_name, f"Log file not found: {log_path}")
        lines = log_path.read_text(encoding="utf-8", errors="replace").splitlines()
        return redact_log_text("\n".join(lines[-tail_lines:]))

    def _terminate_records(self, records, *, timeout_seconds: float) -> list[str]:
        stopped: list[str] = []
        target_records = [rec for rec in records if is_owned_process_alive(rec)]
        for rec in target_records:
            try:
                os.killpg(rec.pgid, signal.SIGTERM)
            except ProcessLookupError:
                pass
        deadline = time.monotonic() + timeout_seconds
        while time.monotonic() < deadline:
            if not any(is_owned_process_alive(rec) for rec in target_records):
                break
            time.sleep(0.05)
        for rec in target_records:
            if is_owned_process_alive(rec):
                try:
                    os.killpg(rec.pgid, signal.SIGKILL)
                except ProcessLookupError:
                    pass
            stopped.append(rec.name)
        return stopped

    def down(self, *, timeout_seconds: float = 10.0) -> dict[str, object]:
        lock_handle = self._acquire_exclusive_lock()
        try:
            state = self._read_state()
            records = [
                ManagedProcessRecord(**raw)
                for raw in state.get("processes", {}).values()
            ]
            stopped = self._terminate_records(records, timeout_seconds=timeout_seconds)
            remaining = [rec.name for rec in records if is_owned_process_alive(rec)]
            self._write_state({"supervisor": None, "processes": {}})
            return {
                "ok": len(remaining) == 0,
                "stopped": sorted(stopped),
                "leftover_owned_processes": remaining,
                "docker_invocations": 0,
            }
        finally:
            fcntl.flock(lock_handle.fileno(), fcntl.LOCK_UN)
            lock_handle.close()
