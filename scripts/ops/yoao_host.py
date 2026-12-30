from __future__ import annotations

from collections.abc import Callable, Mapping, Sequence
from dataclasses import asdict, dataclass, field
import json
import os
from pathlib import Path
import platform
import re
import shutil
import signal
import stat
import subprocess
import sys
import time
from typing import Literal
import uuid

if str(Path(__file__).resolve().parent) not in sys.path:
    sys.path.insert(0, str(Path(__file__).resolve().parent))

_SDK_SRC = Path(__file__).resolve().parents[2] / "packages" / "python-sdk" / "src"
if _SDK_SRC.is_dir() and str(_SDK_SRC) not in sys.path:
    sys.path.insert(0, str(_SDK_SRC))

try:
    from yoao.contracts.inference.macos_sandbox import (  # noqa: E402
        probe_macos_sandbox,
        wrap_macos_deny_secrets,
    )
    from yoao.contracts.inference.os_primitives import (  # noqa: E402
        FileLockHandle,
        acquire_file_lock,
        atomic_write_text,
        check_owner_matches_current_user,
        current_uid,
        find_launch_descendants,
        is_unix_root,
        parse_start_ticks_int,
        process_identity,
        terminate_process_group,
    )
except ImportError:
    probe_macos_sandbox = None  # type: ignore[assignment]
    wrap_macos_deny_secrets = None  # type: ignore[assignment]

    class FileLockHandle:  # type: ignore[no-redef]
        def __init__(self, fd: int) -> None:
            self._fd = fd

        def close(self) -> None:
            import fcntl as _fcntl

            try:
                _fcntl.flock(self._fd, _fcntl.LOCK_UN)
            finally:
                os.close(self._fd)

    def acquire_file_lock(
        path: Path | str,
        *,
        exclusive: bool = True,
        blocking: bool = True,
        inheritable: bool = False,
    ) -> FileLockHandle:  # type: ignore[misc]
        import fcntl as _fcntl

        target = Path(path)
        target.parent.mkdir(parents=True, exist_ok=True)
        fd = os.open(target, os.O_CREAT | os.O_RDWR, 0o600)
        try:
            op = (_fcntl.LOCK_EX if exclusive else _fcntl.LOCK_SH) | (
                0 if blocking else _fcntl.LOCK_NB
            )
            _fcntl.flock(fd, op)
        except BaseException:
            os.close(fd)
            raise
        return FileLockHandle(fd)

    def atomic_write_text(path: Path | str, text: str, *, private: bool = True) -> None:  # type: ignore[misc]
        target = Path(path)
        tmp = target.with_suffix(".tmp")
        tmp.write_text(text, encoding="utf-8")
        if os.name == "posix":
            os.chmod(tmp, 0o600 if private else 0o644)
        os.replace(tmp, target)

    def current_uid() -> int | None:  # type: ignore[misc]
        geteuid = getattr(os, "geteuid", None)
        return int(geteuid()) if geteuid is not None else None

    def is_unix_root() -> bool:  # type: ignore[misc]
        return current_uid() == 0

    def check_owner_matches_current_user(
        st: os.stat_result, *, allow_root: bool = False
    ) -> bool:  # type: ignore[misc]
        uid = current_uid()
        if uid is None:
            return True
        return (allow_root and uid == 0) or st.st_uid == uid

    def process_identity(pid: int) -> dict[str, object]:  # type: ignore[misc]
        return {"pid": pid, "alive": False, "start_ticks": None}

    def parse_start_ticks_int(raw: str | None) -> int | None:  # type: ignore[misc]
        return int(raw) if raw and raw.isdigit() else None

    def find_launch_descendants(
        launch_id: str, min_start_ticks: int | None = None
    ) -> list[int]:  # type: ignore[misc]
        return []

    def terminate_process_group(
        pid: int, *, pgid: int | None = None, sig: int | None = None
    ) -> None:  # type: ignore[misc]
        target_sig = sig if sig is not None else signal.SIGTERM
        killpg = getattr(os, "killpg", None)
        if killpg is not None:
            try:
                killpg(pgid if (pgid is not None and pgid > 0) else pid, target_sig)
                return
            except ProcessLookupError:
                return
        try:
            os.kill(pid, target_sig)
        except ProcessLookupError:
            pass


from yoao_credentials import (  # noqa: E402
    check_secret_file_permissions,
    parse_env_file,
    render_plugin_deployer_systemd_units,
    resolve_non_root_runner_identity,
)
from yoao_runtime_config import (  # noqa: E402
    OPTIONAL_SERVICES,
    RuntimeConfig,
    RuntimeConfigError,
    build_minimal_role_env,
    deployer_cap_path,
    ensure_runtime_dirs,
    load_optional_runtime_config,
    load_runtime_manifest,
    port_is_free,
    render_unit_template,
)

_DOCKER_NETWORK_RE = re.compile(r"^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,127}$")

SupervisorKind = Literal["foreground", "systemd"]
ActivationKind = Literal["always", "on_demand"]
OPTIONAL_STANDALONE_SERVICES: tuple[str, ...] = OPTIONAL_SERVICES
DEFAULT_ON_DEMAND_GROUPS: tuple[str, ...] = ("export", "image-pyramid")
DEFAULT_ON_DEMAND_IDLE_TIMEOUT_SECS: int = 120
ALLOWED_ON_DEMAND_SERVICES: frozenset[str] = frozenset(
    {"celery-worker-export", "celery-worker-image-pyramid"}
)


def normalize_on_demand_services(
    on_demand_groups: Sequence[str] | None,
) -> frozenset[str]:
    if not on_demand_groups:
        return frozenset()
    resolved: set[str] = set()
    for raw in on_demand_groups:
        cleaned = raw.strip()
        if not cleaned:
            continue
        candidate = (
            cleaned
            if cleaned.startswith("celery-worker-")
            else f"celery-worker-{cleaned}"
        )
        if candidate not in ALLOWED_ON_DEMAND_SERVICES:
            raise HostSupervisorError(
                "plan",
                f"Service {raw!r} cannot use on_demand activation; only {sorted(ALLOWED_ON_DEMAND_SERVICES)} are permitted",
            )
        resolved.add(candidate)
    return frozenset(resolved)


_REDACT_PATTERNS: tuple[tuple[re.Pattern[str], str], ...] = (
    (re.compile(r"(Bearer\s+)[A-Za-z0-9._~+/=-]{8,}", re.IGNORECASE), r"\1[REDACTED]"),
    (re.compile(r"(postgresql(?:\+\w+)?://[^:\s]+:)[^@\s]+(@)"), r"\1[REDACTED]\2"),
    (re.compile(r"(redis://:?)[^@\s]+(@)"), r"\1[REDACTED]\2"),
    (re.compile(r"(enc:v1:)[A-Za-z0-9_-]{12,}"), r"\1[REDACTED]"),
)

_FORBIDDEN_DEV_SECRET_KEYS: frozenset[str] = frozenset(
    {
        "dev-secret-change-in-production",
        "change-this-to-a-random-string-in-production",
    }
)


def check_no_dev_defaults(env_map: Mapping[str, str]) -> list[str]:
    violations: list[str] = []
    secret_key = env_map.get("SECRET_KEY", "").strip()
    if secret_key in _FORBIDDEN_DEV_SECRET_KEYS:
        violations.append("SECRET_KEY uses forbidden development default")
    if (
        env_map.get("S3_ACCESS_KEY", "").strip() == "minioadmin"
        and env_map.get("S3_SECRET_KEY", "").strip() == "minioadmin"
    ):
        violations.append(
            "S3_ACCESS_KEY/S3_SECRET_KEY use development minioadmin defaults"
        )
    for key in ("DATABASE_URL", "MIGRATION_DATABASE_URL"):
        dsn = env_map.get(key, "").strip()
        if "://user:pass@" in dsn:
            violations.append(f"{key} uses development user:pass credentials")
    if env_map.get("BOOTSTRAP_ADMIN_PASSWORD", "").strip() == "123456":
        violations.append("BOOTSTRAP_ADMIN_PASSWORD uses development default 123456")
    return violations


def verify_workspace_ownership(
    data_dir: Path, expected_edition: str
) -> tuple[bool, str]:
    marker_path = data_dir / ".yoao-workspace-owner.json"
    if marker_path.is_file():
        try:
            payload = json.loads(marker_path.read_text(encoding="utf-8"))
        except (OSError, json.JSONDecodeError) as exc:
            return False, f"corrupt workspace ownership marker {marker_path}: {exc}"
        owner_edition = str(payload.get("edition", "")).strip()
        if owner_edition != expected_edition:
            return (
                False,
                f"workspace {data_dir} is owned by edition {owner_edition!r}, refusing {expected_edition!r}",
            )
        return True, f"owned by edition={owner_edition}"
    pg_version = data_dir / "infra" / "postgres" / "PG_VERSION"
    if expected_edition == "personal" and pg_version.is_file():
        return (
            False,
            f"refusing to adopt existing unowned PostgreSQL data directory at {pg_version}",
        )
    return True, f"clean workspace for edition={expected_edition}"


def _windows_desktop(cfg: RuntimeConfig) -> bool:
    infra = cfg.managed_infra
    return (
        sys.platform == "win32"
        and infra.enabled
        and infra.edition == "personal"
        and infra.runtime_mode == "desktop"
    )


def _managed_queue(
    cfg: RuntimeConfig, host: str, port: int, redis_url: str, env: dict[str, str]
) -> dict[str, object]:
    from urllib.parse import unquote, urlsplit

    try:
        endpoint = urlsplit(redis_url)
        matches = (
            endpoint.scheme == "redis"
            and endpoint.hostname == host
            and endpoint.port == port
            and not endpoint.username
            and endpoint.path in ("", "/", "/0")
            and not endpoint.query
            and not endpoint.fragment
        )
        password = unquote(endpoint.password or "", errors="strict")
    except ValueError:
        raise HostSupervisorError("queue", "Malformed managed REDIS_URL") from None
    if not matches or not password or not password.isprintable():
        raise HostSupervisorError(
            "queue",
            "Managed REDIS_URL must use a password and the allocated loopback endpoint on database 0",
        )
    infra = cfg.managed_infra
    if infra.queue_bin is None:
        raise HostSupervisorError("queue", "Managed queue requires queue_bin")
    common = ["--bind", host, "--port", str(port)]
    if _windows_desktop(cfg):
        if infra.queue_dotnet_root is None:
            raise HostSupervisorError(
                "queue", "Garnet requires a private queue_dotnet_root"
            )
        env["DOTNET_ROOT_X64"] = env["DOTNET_ROOT"] = str(infra.queue_dotnet_root)
        backend = "garnet"
        args = [
            "--config-import-path",
            "queue-auth.conf",
            *common,
            "--checkpointdir",
            str(cfg.queue_data_dir),
            "--aof",
            "--aof-commit-freq",
            "0",
            "--aof-commit-wait",
            "--recover",
            "--fail-on-recovery-error",
            "--lua",
            "--lua-transaction-mode",
            "--memory",
            "128m",
            "--index",
            "8m",
            "--aof-segment-size",
            "128m",
        ]
    else:
        backend = "valkey"
        args = [
            "queue-auth.conf",
            *common,
            "--dir",
            str(cfg.queue_data_dir),
            "--save",
            "",
            "--appendonly",
            "yes",
            "--appendfsync",
            "always",
        ]
    return {
        "name": "queue",
        "queue_backend": backend,
        "argv": [str(infra.queue_bin), *args],
        "cwd": str(cfg.queue_data_dir),
        "port": port,
        "singleton": True,
        "phase": "infra",
        "readiness_probe": {
            "kind": "redis",
            "host": host,
            "port": port,
            "password": password,
        },
        "readiness_timeout_ms": 30_000,
        "env": env,
    }


def build_native_launch_plan(
    cfg: RuntimeConfig,
    *,
    base_env: Mapping[str, str],
    compact: bool | None = None,
    standalone_services: tuple[str, ...] | None = None,
    service_slot: str = "default",
    selected_services: set[str] | None = None,
    include_infra: bool | None = None,
    include_init_steps: bool | None = None,
    bind_host: str | None = None,
    on_demand: bool = False,
    on_demand_groups: Sequence[str] | None = None,
    on_demand_idle_timeout_secs: int = DEFAULT_ON_DEMAND_IDLE_TIMEOUT_SECS,
) -> dict[str, object]:
    import ipaddress

    ensure_runtime_dirs(cfg)
    manifest = load_runtime_manifest(cfg)
    queue_routes_path = cfg.resolve_queue_routes_path()
    if queue_routes_path is None or not queue_routes_path.is_file():
        raise HostSupervisorError(
            "export-plan",
            "apps/api/app/modules/jobs/queue_routes.json not found in program_dir or python_paths",
        )

    effective_bind_host = bind_host or cfg.bind_host
    connect_host = (
        "::1"
        if effective_bind_host == "::"
        else ("127.0.0.1" if effective_bind_host == "0.0.0.0" else effective_bind_host)
    )
    use_infra = cfg.managed_infra.enabled if include_infra is None else include_infra
    use_init = use_infra if include_init_steps is None else include_init_steps
    edition = (
        cfg.managed_infra.edition
        if cfg.managed_infra.enabled
        else base_env.get("YOAO_EDITION", "team").strip() or "team"
    )
    runtime_mode = (
        cfg.managed_infra.runtime_mode
        if cfg.managed_infra.enabled
        else base_env.get("YOAO_RUNTIME", "host").strip() or "host"
    )
    loopback_only = bool(
        use_infra or edition == "personal" or runtime_mode == "desktop"
    )
    if loopback_only and not ipaddress.ip_address(effective_bind_host).is_loopback:
        raise HostSupervisorError(
            "export-plan",
            f"Loopback-only runtime refuses non-loopback bind_host {effective_bind_host!r}",
        )

    if use_infra:
        dev_violations = check_no_dev_defaults(base_env)
        if dev_violations:
            raise HostSupervisorError(
                "export-plan",
                "Refusing development default credentials: "
                + "; ".join(dev_violations),
            )
        own_ok, own_detail = verify_workspace_ownership(cfg.data_dir, edition)
        if not own_ok:
            raise HostSupervisorError("export-plan", own_detail)

    sub_plan = manifest.export_subscription_and_privilege_plan(
        queue_routes_path, edition=edition
    )
    if not sub_plan["ok"]:
        raise HostSupervisorError(
            "export-plan",
            f"Queue/Beat coverage gap: uncovered={sub_plan['uncovered_queues']} beat_uncovered={sub_plan['beat_uncovered_queues']}",
        )

    infra_entries: list[dict[str, object]] = []
    last_infra_name: str | None = None
    if use_infra:
        infra = cfg.managed_infra
        minimal_base = build_minimal_role_env(base_env)
        if infra.postgres_port is not None:
            if infra.postgres_bin_dir is None:
                raise HostSupervisorError(
                    "export-plan", "Managed postgres requires postgres_bin_dir"
                )
            pg_args = [
                "-h",
                effective_bind_host,
                "-p",
                str(infra.postgres_port),
                "-c",
                "unix_socket_directories=",
            ]
            pg_env = dict(minimal_base)
            if sys.platform == "win32":
                pg_env["PGDATA"] = str(cfg.postgres_data_dir)
                pg_argv = [
                    str(infra.postgres_bin_dir / "pg_ctl.exe"),
                    "start",
                    "-w",
                    "-t",
                    "25",
                    "-o",
                    " ".join(pg_args),
                ]
            else:
                pg_argv = [
                    str(infra.postgres_bin_dir / "postgres"),
                    "-D",
                    str(cfg.postgres_data_dir),
                    *pg_args,
                ]
            infra_entries.append(
                {
                    "name": "postgres",
                    "argv": pg_argv,
                    "cwd": str(cfg.data_dir),
                    "port": infra.postgres_port,
                    "singleton": True,
                    "phase": "infra",
                    "depends_on": [],
                    "readiness_probe": {
                        "kind": "postgres",
                        "host": connect_host,
                        "port": infra.postgres_port,
                    },
                    "readiness_timeout_ms": 30_000,
                    "env": pg_env,
                }
            )
            last_infra_name = "postgres"

        if infra.s3_port is not None:
            if infra.s3_bin is None:
                raise HostSupervisorError(
                    "object-storage", "Managed storage requires s3_bin"
                )
            address = f"[{connect_host}]" if ":" in connect_host else connect_host
            endpoint = f"{address}:{infra.s3_port}"
            api_env = build_service_env("api", base_env, runtime_config=cfg)
            if api_env.get("S3_ENDPOINT") != endpoint or api_env.get(
                "S3_USE_SSL", "false"
            ).lower() not in {"0", "false", "no", "off"}:
                raise HostSupervisorError(
                    "object-storage",
                    "S3_ENDPOINT must match the allocated loopback HTTP endpoint",
                )
            access = api_env.get("S3_ACCESS_KEY", "")
            secret = api_env.get("S3_SECRET_KEY", "")
            if any(
                key.strip() in {"", "minioadmin", "rustfsadmin"}
                for key in (access, secret)
            ):
                raise HostSupervisorError(
                    "object-storage", "Managed storage requires private S3 credentials"
                )
            s3_env = {
                **minimal_base,
                "RUSTFS_ACCESS_KEY": access,
                "RUSTFS_SECRET_KEY": secret,
                "RUSTFS_CONSOLE_ENABLE": "false",
            }
            infra_entries.append(
                {
                    "name": "object-storage",
                    "argv": [
                        str(infra.s3_bin),
                        "server",
                        "--address",
                        endpoint,
                        "--region",
                        "us-east-1",
                        ".",
                    ],
                    "cwd": str(cfg.s3_data_dir),
                    "port": infra.s3_port,
                    "singleton": True,
                    "phase": "infra",
                    "depends_on": [last_infra_name] if last_infra_name else [],
                    "readiness_probe": {
                        "kind": "http",
                        "host": connect_host,
                        "port": infra.s3_port,
                        "path": "/health",
                        "expected_statuses": [200],
                    },
                    "readiness_timeout_ms": 30_000,
                    "env": s3_env,
                }
            )
            last_infra_name = "object-storage"

        if infra.queue_port is not None:
            broker = cfg.dependencies.redis_url or base_env.get("REDIS_URL", "")
            queue = _managed_queue(
                cfg, connect_host, infra.queue_port, broker, dict(minimal_base)
            )
            queue["depends_on"] = [last_infra_name] if last_infra_name else []
            infra_entries.append(queue)
            last_infra_name = "queue"

    init_steps: list[dict[str, object]] = []
    if use_init:
        py = str(cfg.python)
        init_script = str(cfg.resolve_init_script())
        host_script = str(cfg.resolve_host_script())
        api_scoped_env = build_service_env("api", base_env, runtime_config=cfg)
        mig_scoped_env = build_service_env("migrate", base_env, runtime_config=cfg)
        init_steps.extend(
            [
                {
                    "name": "init-credentials",
                    "argv": [
                        py,
                        init_script,
                        "--config",
                        str(cfg.path),
                        "init",
                        "--mode",
                        "bare-metal",
                        "--allow-no-docker",
                    ],
                    "cwd": str(cfg.data_dir),
                    "env": build_minimal_role_env(
                        api_scoped_env,
                        {"YOAO_RUNTIME_CONFIG": str(cfg.path)},
                        allow_keys=("PYTHONPATH",),
                    ),
                    "timeout_ms": 60_000,
                },
                {
                    "name": "migrate",
                    "argv": [
                        py,
                        host_script,
                        "--config",
                        str(cfg.path),
                        "migrate",
                    ],
                    "cwd": str(cfg.data_dir),
                    "env": mig_scoped_env,
                    "timeout_ms": 120_000,
                },
                {
                    "name": "storage-check",
                    "argv": [
                        py,
                        host_script,
                        "--config",
                        str(cfg.path),
                        "check-storage",
                    ],
                    "cwd": str(cfg.data_dir),
                    "env": api_scoped_env,
                    "timeout_ms": 60_000,
                },
            ]
        )
        if edition == "personal":
            bootstrap_env = {
                **api_scoped_env,
                "YOAO_EDITION": "personal",
                "YOAO_RUNTIME": runtime_mode,
            }
            init_steps.append(
                {
                    "name": "personal-bootstrap",
                    "argv": [
                        py,
                        "-m",
                        "scripts.bootstrap_personal_local",
                        "--token-file",
                        str(cfg.launch_token_file),
                    ],
                    "cwd": str(cfg.resolve_alembic_ini().parent),
                    "env": bootstrap_env,
                    "timeout_ms": 60_000,
                }
            )

    effective_on_demand_groups = (
        tuple(on_demand_groups)
        if on_demand_groups is not None
        else (DEFAULT_ON_DEMAND_GROUPS if on_demand else ())
    )
    raw_plan = build_host_service_plan(
        cfg,
        compact=compact,
        standalone_services=standalone_services,
        on_demand_groups=effective_on_demand_groups,
        on_demand_idle_timeout_secs=on_demand_idle_timeout_secs,
    )
    standalone_cmds = [
        cmd for cmd in raw_plan if cmd.name in set(manifest.STANDALONE_SERVICE_SPECS)
    ]
    api_cmds = [cmd for cmd in raw_plan if cmd.name == "api"]
    worker_cmds = [cmd for cmd in raw_plan if cmd.name.startswith("celery-worker")]
    beat_cmds = [cmd for cmd in raw_plan if cmd.name == "celery-beat"]
    runner_cmds = [cmd for cmd in raw_plan if cmd.name == "plugin-deployer"]
    ordered_cmds = [
        *standalone_cmds,
        *api_cmds,
        *worker_cmds,
        *beat_cmds,
        *runner_cmds,
    ]

    included_names = (
        {cmd.name for cmd in ordered_cmds if cmd.name in selected_services}
        if selected_services is not None
        else {cmd.name for cmd in ordered_cmds}
    )

    service_entries: list[dict[str, object]] = []
    for cmd in ordered_cmds:
        if cmd.name not in included_names:
            continue
        effective_base = dict(base_env)
        if use_infra:
            effective_base["YOAO_EDITION"] = edition
            effective_base["YOAO_RUNTIME"] = runtime_mode
            if cmd.name == "api":
                effective_base.setdefault(
                    "S3_PUBLIC_URL", cfg.managed_infra.s3_proxy_prefix
                )
                effective_base["YOAO_S3_PROXY_PREFIX"] = (
                    cfg.managed_infra.s3_proxy_prefix
                )
                if cfg.managed_infra.spa_dist_dir is not None:
                    effective_base["YOAO_SPA_DIST_DIR"] = str(
                        cfg.managed_infra.spa_dist_dir
                    )
        scoped_env = build_service_env(cmd.name, effective_base, runtime_config=cfg)
        if cmd.activation == "on_demand" and cmd.idle_timeout_secs is not None:
            scoped_env["YOAO_ONDEMAND_IDLE_TIMEOUT_SECS"] = str(cmd.idle_timeout_secs)
        argv = service_argv(cmd, cfg, effective_base, scoped_env, detached=True)

        deps: list[str] = []
        probe: dict[str, object] | None = None
        if cmd.name in set(manifest.STANDALONE_SERVICE_SPECS):
            if last_infra_name:
                deps.append(last_infra_name)
            if cmd.port is not None:
                probe = {"kind": "tcp", "host": connect_host, "port": cmd.port}
        elif cmd.name == "api":
            for sc in standalone_cmds:
                if sc.name in included_names:
                    deps.append(sc.name)
            if not deps and last_infra_name:
                deps.append(last_infra_name)
            if cmd.port is not None:
                probe = {
                    "kind": "http",
                    "host": connect_host,
                    "port": cmd.port,
                    "path": "/health/db",
                    "expected_statuses": [200],
                }
        else:
            if "api" in included_names:
                deps.append("api")
            elif last_infra_name:
                deps.append(last_infra_name)

        readiness_timeout_ms = (
            90_000 if (_windows_desktop(cfg) and cmd.name == "api") else 30_000
        )
        service_entries.append(
            {
                "name": cmd.name,
                "argv": list(argv),
                "cwd": cmd.cwd,
                "port": cmd.port,
                "singleton": cmd.singleton,
                "phase": "app",
                "depends_on": deps,
                "readiness_probe": probe,
                "readiness_timeout_ms": readiness_timeout_ms,
                "activation": cmd.activation,
                "idle_timeout_secs": cmd.idle_timeout_secs,
                "queues": list(cmd.queues),
                "env": scoped_env,
            }
        )

    return {
        "schema_version": 1,
        "service_slot": service_slot,
        "state_dir": str(cfg.state_dir),
        "bind_host": effective_bind_host,
        "config_path": str(cfg.path),
        "allow_custom_service_names": False,
        "loopback_only": loopback_only,
        "data_ownership": {
            "edition": edition,
            "data_dir": str(cfg.data_dir),
            "marker_file": str(cfg.workspace_owner_marker),
            "reject_dev_defaults": bool(use_infra or edition == "personal"),
        },
        "privilege_manifest": sub_plan["privilege_manifest"],
        "subscription_manifest": {
            "worker_queues": sub_plan["worker_queues"],
            "routed_queues": sub_plan["routed_queues"],
            "subscribed_queues": sub_plan["subscribed_queues"],
            "beat_schedule": sub_plan["beat_schedule"],
            "restricted_db_roles": sub_plan["restricted_db_roles"],
            "role_credentials": sub_plan["role_credentials"],
        },
        "infra_services": infra_entries,
        "init_steps": init_steps,
        "services": service_entries,
    }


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
    activation: ActivationKind = "always"
    idle_timeout_secs: int | None = None
    queues: tuple[str, ...] = ()


@dataclass
class ManagedProcessRecord:
    name: str
    pid: int
    pgid: int
    start_ticks: str
    argv: list[str]
    log_path: str
    port: int | None = None
    launch_id: str = ""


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
    if stat_path.is_file():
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
    if not Path("/proc").is_dir():
        info = process_identity(pid)
        if not info.get("alive"):
            return None
        ticks = info.get("start_ticks")
        return str(ticks) if ticks is not None and str(ticks) else None
    return None


def _process_launch_id(pid: int) -> tuple[bool, str | None]:
    env_path = Path(f"/proc/{pid}/environ")
    try:
        raw = env_path.read_bytes()
    except OSError:
        return False, None
    if not raw.strip(b"\x00"):
        return False, None
    prefix = b"YOAO_SUPERVISOR_LAUNCH_ID="
    for entry in raw.split(b"\x00"):
        if entry.startswith(prefix):
            return True, entry[len(prefix) :].decode("utf-8", errors="replace")
    return True, None


def is_owned_process_alive(
    record: ManagedProcessRecord,
    *,
    expected_launch_id: str | None = None,
) -> bool:
    if record.pid < 1:
        return False
    if expected_launch_id is not None and record.launch_id != expected_launch_id:
        return False
    if Path("/proc").is_dir():
        if not record.start_ticks:
            return False
        ticks = _process_start_ticks(record.pid)
        if ticks is None or ticks != record.start_ticks:
            return False
        if record.launch_id:
            readable, proc_launch = _process_launch_id(record.pid)
            if readable and proc_launch != record.launch_id:
                return False
        return True
    if not Path("/proc").is_dir():
        info = process_identity(record.pid)
        if not info.get("alive"):
            return False
        if not record.start_ticks or not info.get("start_ticks"):
            return False
        if str(info["start_ticks"]) != record.start_ticks:
            return False
        if record.launch_id and info.get("launch_id"):
            if str(info["launch_id"]) != record.launch_id:
                return False
        return True


def _owned_launch_descendant_pids(
    records: Sequence[ManagedProcessRecord],
    *,
    expected_launch_id: str | None = None,
) -> list[int]:
    min_ticks_by_launch: dict[str, int] = {}
    for rec in records:
        if not rec.launch_id:
            continue
        if expected_launch_id is not None and rec.launch_id != expected_launch_id:
            continue
        ticks_val = parse_start_ticks_int(rec.start_ticks)
        if ticks_val is None:
            continue
        prev = min_ticks_by_launch.get(rec.launch_id)
        if prev is None or ticks_val < prev:
            min_ticks_by_launch[rec.launch_id] = ticks_val
    if not min_ticks_by_launch:
        return []
    proc_root = Path("/proc")
    if not proc_root.is_dir():
        found_set: set[int] = set()
        for lid, min_t in min_ticks_by_launch.items():
            found_set.update(find_launch_descendants(lid, min_start_ticks=min_t))
        return sorted(found_set)
    self_pid = os.getpid()
    found: list[int] = []
    try:
        entries = list(proc_root.iterdir())
    except OSError:
        return []
    for entry in entries:
        if not entry.name.isascii() or not entry.name.isdigit():
            continue
        pid = int(entry.name)
        if pid == self_pid:
            continue
        ticks = _process_start_ticks(pid)
        if ticks is None or not ticks.isdigit():
            continue
        readable, proc_launch = _process_launch_id(pid)
        if not readable or proc_launch not in min_ticks_by_launch:
            continue
        if int(ticks) >= min_ticks_by_launch[proc_launch]:
            found.append(pid)
    return found


def is_port_available(host: str, port: int) -> bool:
    return port_is_free(host, port)


def resolve_worker_service_name(
    name: str,
    *,
    runtime_config: RuntimeConfig | None = None,
) -> str:
    manifest = load_runtime_manifest(runtime_config)
    cleaned = name.strip()
    known = {group.service_name for group in manifest.RUNTIME_WORKER_GROUPS}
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
        for g in manifest.RUNTIME_WORKER_GROUPS
    ]
    raise HostSupervisorError(
        "run-worker",
        f"Unknown worker group {name!r}; expected one of {', '.join(valid_instances)} or {', '.join(sorted(known))}",
    )


def build_service_env(
    service_name: str,
    base_env: Mapping[str, str],
    *,
    runtime_config: RuntimeConfig | None = None,
    launch_id: str | None = None,
) -> dict[str, str]:
    manifest = load_runtime_manifest(runtime_config)
    env = manifest.build_manifest_service_env(
        service_name,
        base_env,
        runtime_config=runtime_config,
        launch_id=launch_id,
    )
    if runtime_config and runtime_config.managed_infra.enabled:
        env["YOAO_EDITION"] = runtime_config.managed_infra.edition
        env["YOAO_RUNTIME"] = runtime_config.managed_infra.runtime_mode
        managed_keys = {
            "CELERY_CUSTOM_WORKER_POOL",
            "CELERY_WORKER_POOL",
            "POSTGRES_PASSWORD",
            "YOAO_MANAGED_REDIS_PASSWORD",
        }
        if (
            service_name == "api"
            and runtime_config.managed_infra.edition == "personal"
            and runtime_config.managed_infra.runtime_mode == "desktop"
        ):
            from urllib.parse import urlsplit

            origin = runtime_config.api_url
            local = {
                "CORS_ALLOW_ORIGINS": origin,
                "FRONTEND_BASE_URL": origin,
                "LOCAL_SESSION_ALLOWED_ORIGINS": origin,
                "LOCAL_SESSION_ALLOWED_HOSTS": urlsplit(origin).netloc,
            }
            for key in tuple(env):
                if key.upper() in local:
                    del env[key]
            env.update(local)
            if _windows_desktop(runtime_config):
                env.setdefault("AUDIT_ASYNC", "false")
        if runtime_config.managed_infra.queue_port is not None:
            managed_keys.update(("CELERY_BROKER_URL", "CELERY_RESULT_BACKEND"))
            if "REDIS_URL" in env:
                env["REDIS_URL"] = (
                    runtime_config.dependencies.redis_url
                    or base_env.get("REDIS_URL", "")
                )
        for key in tuple(env):
            if key.upper() in managed_keys:
                del env[key]
        if _windows_desktop(runtime_config) and service_name.startswith(
            "celery-worker"
        ):
            env["CELERY_CUSTOM_WORKER_POOL"] = "app.workers.windows_pool:TaskPool"
    return env


def _private_home_dirs(env: Mapping[str, str]) -> set[Path]:
    homes = {Path.home(), Path(env.get("HOME") or Path.home())}
    names = (
        (".ssh", ".docker", ".orbstack", ".colima", ".rd")
        if sys.platform == "darwin"
        else (".ssh", ".docker")
    )
    return {home / name for home in homes for name in names}


def _needs_private_mounts(cfg: RuntimeConfig, env: Mapping[str, str]) -> bool:
    if "plugin-deployer" in cfg.services or any(
        env.get(key)
        for key in (
            "YOAO_MASTER_KEY",
            "YOAO_MASTER_KEY_FILE",
            "YOAO_DEPLOYER_CAP_FILE",
            "PLUGIN_DEPLOYER_NODE_CREDENTIAL_FILE",
            "DOCKER_HOST",
        )
    ):
        return True
    return any(
        os.access(path, os.R_OK)
        for path in (
            cfg.env_file,
            cfg.data_dir / "keys",
            cfg.data_dir / "control" / "plugin-deployer",
            cfg.derived_capabilities_dir,
            cfg.secrets_dir,
            *_private_home_dirs(env),
            Path("/run/docker.sock"),
            Path("/var/run/docker.sock"),
        )
    )


def _bubblewrap() -> list[str]:
    binary = shutil.which("bwrap") if sys.platform == "linux" else None
    if not binary:
        raise HostSupervisorError(
            "host_isolation",
            "Shared Host credentials require Linux bubblewrap (bwrap) and user namespaces.",
        )
    return [binary, "--unshare-user", "--cap-drop", "ALL"]


def _worker_mounts(
    args: list[str],
    cfg: RuntimeConfig,
    command: HostServiceCommand,
    env: Mapping[str, str],
) -> None:
    args.extend(("--unshare-pid", "--ro-bind", "/", "/", "--proc", "/proc"))
    args.extend(("--dev-bind", "/dev", "/dev", "--tmpfs", "/run"))
    for resolver in ("/run/systemd/resolve", "/run/resolvconf", "/run/NetworkManager"):
        args.extend(("--ro-bind-try", resolver, resolver))
    for private in _private_home_dirs(env):
        if private.is_dir():
            args.extend(("--tmpfs", str(private.resolve())))
    for parent in (cfg.cache_dir, cfg.tmp_dir):
        private_dir = parent / command.name
        private_dir.mkdir(mode=0o700, parents=True, exist_ok=True)
        args.extend(("--bind", str(private_dir), str(parent)))

    data_dir = cfg.data_dir
    args.extend(("--tmpfs", str(data_dir)))
    args.extend(("--ro-bind", str(cfg.tool_shim_dir), str(cfg.tool_shim_dir)))
    if command.name == "celery-beat":
        schedule_dir = cfg.beat_schedule.parent
        if schedule_dir.is_symlink() or cfg.state_dir.is_symlink():
            raise HostSupervisorError(command.name, "Invalid Beat schedule directory")
        args.extend(("--bind", str(schedule_dir), str(schedule_dir)))
    if command.activation == "on_demand":
        slots_root = cfg.state_dir / "slots"
        slot_dir = slots_root / command.name
        if (
            cfg.state_dir.is_symlink()
            or slots_root.is_symlink()
            or slot_dir.is_symlink()
        ):
            raise HostSupervisorError(command.name, "Invalid on-demand slot directory")
        slots_root.mkdir(mode=0o700, parents=True, exist_ok=True)
        slot_dir.mkdir(mode=0o700, parents=True, exist_ok=True)
        args.extend(("--bind", str(slot_dir), str(slot_dir)))
    for name in ("analytics", "control/backend-manager", "media"):
        path = data_dir / name
        if path.parent.is_symlink() or path.is_symlink():
            raise HostSupervisorError(command.name, f"Invalid worker directory: {path}")
        if name == "media" and not path.is_dir():
            continue
        path.mkdir(mode=0o700, parents=True, exist_ok=True)
        args.extend(("--bind", str(path), str(path)))

    for key, value in env.items():
        if not key.endswith("_FILE") or not value:
            continue
        path = Path(value)
        if path.parent == cfg.secrets_dir and path.is_file() and not path.is_symlink():
            args.extend(("--ro-bind", str(path), str(path)))


def _macos_service_argv(
    command: HostServiceCommand,
    cfg: RuntimeConfig,
    base_env: Mapping[str, str],
    scoped_env: Mapping[str, str],
) -> tuple[str, ...]:
    if wrap_macos_deny_secrets is None:
        raise HostSupervisorError(
            "host_isolation",
            "Shared Host credentials on macOS require yoao.contracts.inference.macos_sandbox.",
        )

    hidden: set[Path] = {
        cfg.env_file,
        cfg.data_dir / "keys" / "master.key",
        cfg.program_dir / ".env",
        cfg.program_dir / ".env.local",
    }
    if selected := base_env.get("YOAO_MASTER_KEY_FILE", "").strip():
        hidden.add(Path(command.cwd) / selected)

    manifest = load_runtime_manifest(cfg)
    allow_read: list[Path] = []
    allow_write: list[Path] = []
    deny_rw: list[Path] = [*hidden]
    deny_write: list[Path] = []
    hard_deny: list[Path] = [cfg.data_dir / "keys", *hidden]

    for key in manifest.ROLE_CREDENTIALS.keys() & scoped_env.keys():
        path = Path(scoped_env[key])
        if (
            cfg.derived_capabilities_dir.is_symlink()
            or path.parent.is_symlink()
            or path.is_symlink()
        ):
            raise HostSupervisorError(command.name, f"Invalid role credential: {path}")
        allow_read.append(path.parent)

    is_deployer = command.name == "plugin-deployer"
    if is_deployer:
        deny_rw.append(cfg.derived_capabilities_dir)
        for private in ("keys", "training", "infra", "host/celery"):
            deny_rw.append(cfg.data_dir / private)
    else:
        private_homes = list(_private_home_dirs(base_env))
        docker_sockets = [
            Path("/run/docker.sock"),
            Path("/var/run/docker.sock"),
        ]
        deny_rw.extend(private_homes)
        hard_deny.extend(private_homes)
        deny_rw.extend(docker_sockets)
        hard_deny.extend(docker_sockets)
        deny_rw.extend(
            (
                cfg.path,
                cfg.data_dir / "keys",
                cfg.data_dir / "control" / "plugin-deployer",
                cfg.derived_capabilities_dir,
                cfg.secrets_dir,
            )
        )
        docker_host = base_env.get("DOCKER_HOST", "")
        if docker_host.startswith("unix:///"):
            sock = Path(docker_host.removeprefix("unix://"))
            deny_rw.append(sock)
            hard_deny.append(sock)
        for key in ("YOAO_DEPLOYER_CAP_FILE", "PLUGIN_DEPLOYER_NODE_CREDENTIAL_FILE"):
            if selected := base_env.get(key, "").strip():
                p = Path(command.cwd) / selected
                deny_rw.append(p)
                hard_deny.append(p)

        deny_write.extend((cfg.data_dir, cfg.derived_capabilities_dir, cfg.secrets_dir))
        allow_read.append(cfg.tool_shim_dir)

        for parent in (cfg.cache_dir, cfg.tmp_dir):
            private_dir = parent / command.name
            private_dir.mkdir(mode=0o700, parents=True, exist_ok=True)
            allow_write.append(private_dir)

        if command.name == "celery-beat":
            schedule_dir = cfg.beat_schedule.parent
            if schedule_dir.is_symlink() or cfg.state_dir.is_symlink():
                raise HostSupervisorError(
                    command.name, "Invalid Beat schedule directory"
                )
            schedule_dir.mkdir(mode=0o700, parents=True, exist_ok=True)
            allow_write.append(schedule_dir)
        if command.activation == "on_demand":
            slots_root = cfg.state_dir / "slots"
            slot_dir = slots_root / command.name
            if (
                cfg.state_dir.is_symlink()
                or slots_root.is_symlink()
                or slot_dir.is_symlink()
            ):
                raise HostSupervisorError(
                    command.name, "Invalid on-demand slot directory"
                )
            slots_root.mkdir(mode=0o700, parents=True, exist_ok=True)
            slot_dir.mkdir(mode=0o700, parents=True, exist_ok=True)
            allow_write.append(slot_dir)

        for name in ("analytics", "control/backend-manager", "media"):
            path = cfg.data_dir / name
            if path.parent.is_symlink() or path.is_symlink():
                raise HostSupervisorError(
                    command.name, f"Invalid worker directory: {path}"
                )
            if name == "media" and not path.is_dir():
                continue
            path.mkdir(mode=0o700, parents=True, exist_ok=True)
            allow_write.append(path)

        for key, value in scoped_env.items():
            if not key.endswith("_FILE") or not value:
                continue
            path = Path(value)
            if (
                path.parent == cfg.secrets_dir
                and path.is_file()
                and not path.is_symlink()
            ):
                allow_read.append(path)

    inner_argv = list(command.argv)
    if (
        scoped_env.get("YOAO_DYLD_FALLBACK_LIBRARY_PATH", "").strip()
        and cfg.python.is_file()
    ):
        inner_argv = [
            str(cfg.python),
            "-S",
            "-c",
            (
                "import os, sys; "
                "v = os.environ.pop('YOAO_DYLD_FALLBACK_LIBRARY_PATH', '').strip(); "
                "v and os.environ.setdefault('DYLD_FALLBACK_LIBRARY_PATH', v); "
                "os.execvp(sys.argv[1], sys.argv[1:])"
            ),
            *inner_argv,
        ]

    try:
        wrapped = wrap_macos_deny_secrets(
            inner_argv,
            deny_read_write_paths=deny_rw,
            deny_write_paths=deny_write,
            allow_read_paths=allow_read,
            allow_write_paths=allow_write,
            hard_deny_paths=hard_deny,
            network="allow",
            read_only_root=not is_deployer,
        )
    except (RuntimeError, ValueError) as exc:
        raise HostSupervisorError(
            "host_isolation", f"macOS Seatbelt isolation failed: {exc}"
        ) from None
    return tuple(wrapped)


def service_argv(
    command: HostServiceCommand,
    cfg: RuntimeConfig | None,
    base_env: Mapping[str, str],
    scoped_env: Mapping[str, str],
    *,
    detached: bool = False,
) -> tuple[str, ...]:
    if cfg is None:
        return command.argv
    if command.name == "api":
        if _windows_desktop(cfg) and cfg.python.parent == cfg.program_dir:
            return (command.argv[0], "-IB", "-X", "utf8", *command.argv[1:])
        return command.argv
    if _windows_desktop(cfg):
        manifest = load_runtime_manifest(cfg)
        supported = {"migrate", "celery-beat", "plugin-deployer", "storage-gateway"}
        supported.update(group.service_name for group in manifest.RUNTIME_WORKER_GROUPS)
        if command.name not in supported or command.argv[0] != str(cfg.python):
            raise HostSupervisorError(
                command.name, "No Windows isolation for this service"
            )
        launcher = Path(__file__).with_name("yoao_windows_role.py")
        return (
            str(cfg.python),
            "-IB",
            str(launcher),
            str(cfg.path),
            command.name,
            *command.argv[1:],
        )
    if not _needs_private_mounts(cfg, base_env):
        return command.argv
    if sys.platform == "darwin":
        return _macos_service_argv(command, cfg, base_env, scoped_env)

    args = _bubblewrap()
    if not detached:
        args.append("--die-with-parent")
    hidden = {
        cfg.env_file,
        cfg.data_dir / "keys" / "master.key",
        cfg.program_dir / ".env",
        cfg.program_dir / ".env.local",
    }
    if command.name == "plugin-deployer":
        args.extend(
            (
                "--bind",
                "/",
                "/",
                "--proc",
                "/proc",
                "--dev-bind",
                "/dev",
                "/dev",
                "--tmpfs",
                str(cfg.derived_capabilities_dir),
            )
        )
        for private in ("keys", "training", "infra", "host/celery"):
            path = cfg.data_dir / private
            if path.is_dir():
                args.extend(("--tmpfs", str(path)))
        protected_dir = cfg.derived_capabilities_dir
    else:
        _worker_mounts(args, cfg, command, scoped_env)
        protected_dir = cfg.data_dir
        hidden.add(cfg.path)
        docker_host = base_env.get("DOCKER_HOST", "")
        if docker_host.startswith("unix:///"):
            socket = Path(docker_host.removeprefix("unix://"))
            if socket.is_socket() and not socket.resolve().is_relative_to("/run"):
                hidden.add(socket)
        for key in ("YOAO_DEPLOYER_CAP_FILE", "PLUGIN_DEPLOYER_NODE_CREDENTIAL_FILE"):
            if selected := base_env.get(key, "").strip():
                hidden.add(Path(command.cwd) / selected)

    if selected := base_env.get("YOAO_MASTER_KEY_FILE", "").strip():
        hidden.add(Path(command.cwd) / selected)
    manifest = load_runtime_manifest(cfg)
    for key in manifest.ROLE_CREDENTIALS.keys() & scoped_env.keys():
        path = Path(scoped_env[key])
        if (
            cfg.derived_capabilities_dir.is_symlink()
            or path.parent.is_symlink()
            or path.is_symlink()
        ):
            raise HostSupervisorError(command.name, f"Invalid role credential: {path}")
        args.extend(("--ro-bind-try", str(path.parent), str(path.parent)))

    denied = cfg.state_dir / ".inaccessible"
    denied.touch(mode=0)
    for path in hidden:
        if path.is_file() or path.is_socket():
            args.extend(("--ro-bind", str(denied), str(path.resolve())))
    args.extend(("--remount-ro", str(protected_dir)))
    return (*args, "--chdir", command.cwd, "--", *command.argv)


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


@dataclass(frozen=True)
class PairedDeployerNode:
    node_id: str
    deployment: str
    token: str = field(repr=False)


def read_paired_deployer_node(
    path: Path, *, deployment: str | None = None
) -> PairedDeployerNode:
    path = path.expanduser().absolute()
    if error := check_secret_file_permissions(path):
        raise ValueError(error)
    if not check_owner_matches_current_user(path.stat()):
        raise ValueError("Node credential must be owned by the current user")
    raw = json.loads(path.read_text(encoding="utf-8"))
    if not isinstance(raw, dict):
        raise ValueError("Node credential must be a JSON object")
    node_id = str(uuid.UUID(str(raw.get("node_id") or "")))
    name = raw.get("deployment")
    token = raw.get("token")
    if not isinstance(name, str) or not re.fullmatch(r"[a-z0-9][a-z0-9_-]{0,63}", name):
        raise ValueError("Invalid node credential deployment")
    if deployment and name != deployment:
        raise ValueError("Node credential does not match the configured deployment")
    if not isinstance(token, str) or len(token.strip()) < 32:
        raise ValueError("Node credential token is too short or empty")
    return PairedDeployerNode(node_id, name, token.strip())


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
    runtime_config: RuntimeConfig | None = None,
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
            env=build_service_env(
                "plugin-deployer", os.environ, runtime_config=runtime_config
            ),
            capture_output=True,
            text=True,
            timeout=timeout,
            check=False,
        )

    effective_uid = current_uid() if euid is None else euid
    if require_non_root:
        is_root_user = (
            (effective_uid == 0) if effective_uid is not None else is_unix_root()
        )
        record(
            "runner_non_root",
            not is_root_user,
            f"euid={effective_uid}"
            if not is_root_user
            else "Plugin deployer runner must run as a non-root host user (euid=0 rejected)",
        )

    node_file = env_map.get("PLUGIN_DEPLOYER_NODE_CREDENTIAL_FILE", "").strip()
    try:
        if node_file:
            read_paired_deployer_node(
                Path(node_file),
                deployment=env_map.get("PLUGIN_DEPLOYER_DEPLOYMENT_NAME", "local"),
            )
            record("deployer_token", True, f"node_credential={node_file}")
        else:
            cap_file = deployer_cap_path(env_map, runtime_config)
            if os.name == "nt":
                from yoao.contracts.inference.os_primitives import read_private_bytes

                capability = read_private_bytes(cap_file).decode("utf-8")
            else:
                if perm_err := check_secret_file_permissions(cap_file):
                    raise ValueError(perm_err)
                capability = cap_file.read_text(encoding="utf-8")
            if len(capability.strip()) < 16:
                raise ValueError(f"Deployer capability too short or empty: {cap_file}")
            record("deployer_token", True, f"file={cap_file}")
    except (OSError, ValueError) as exc:
        record("deployer_token", False, str(exc))

    raw_state_root = env_map.get("PLUGIN_DEPLOYER_STATE_ROOT", "").strip()
    if raw_state_root:
        sr_path = Path(raw_state_root)
        if sr_path.exists():
            if os.name == "nt":
                from yoao.contracts.inference.os_primitives import check_private_path

                try:
                    check_private_path(sr_path, expect_dir=True)
                except OSError:
                    sr_ok = False
                else:
                    sr_ok = True
            else:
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
                else f"State root {sr_path} must be a private non-symlink directory",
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

    raw_ports = env_map.get(
        "PLUGIN_DEPLOYER_ALLOWED_PORTS",
        runtime_config.runner_allowed_ports
        if runtime_config is not None
        else "18100-18120",
    ).strip()
    probe_host = runtime_config.bind_host if runtime_config is not None else "0.0.0.0"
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
            free_ports = [p for p in allowed_ports if port_checker(probe_host, p)]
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
        explicit_uv = (
            str(runtime_config.uv)
            if runtime_config is not None and runtime_config.uv is not None
            else env_map.get("YOAO_UV_BIN", "").strip()
        )
        if explicit_uv:
            uv_ok = Path(explicit_uv).is_file() and os.access(explicit_uv, os.X_OK)
            uv_bin = explicit_uv if uv_ok else None
        elif runtime_config is not None:
            uv_bin = None
        else:
            uv_bin = which_fn("uv")
        record(
            "uv_cli",
            uv_bin is not None,
            uv_bin
            or "uv CLI binary not configured or not executable (required when Docker is unavailable)",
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


def _require_runtime_config(runtime_config: RuntimeConfig | None) -> RuntimeConfig:
    try:
        cfg = runtime_config or load_optional_runtime_config()
    except RuntimeConfigError as exc:
        raise HostSupervisorError("config", str(exc)) from exc
    if cfg is None:
        raise HostSupervisorError(
            "config",
            "RuntimeConfig is required; pass runtime_config or set YOAO_RUNTIME_CONFIG",
        )
    return cfg


def build_host_service_plan(
    runtime_config: RuntimeConfig | None = None,
    *,
    compact: bool | None = None,
    standalone_services: tuple[str, ...] | None = None,
    include_plugin_deployer: bool | None = None,
    on_demand_groups: Sequence[str] | None = None,
    on_demand_idle_timeout_secs: int = DEFAULT_ON_DEMAND_IDLE_TIMEOUT_SECS,
) -> list[HostServiceCommand]:
    cfg = _require_runtime_config(runtime_config)
    manifest = load_runtime_manifest(cfg)
    use_compact = cfg.compact if compact is None else compact
    on_demand_services = normalize_on_demand_services(on_demand_groups)
    if on_demand_services and on_demand_idle_timeout_secs < 1:
        raise HostSupervisorError("plan", "on_demand_idle_timeout_secs must be >= 1")
    py = str(cfg.python)
    work_dir = str(cfg.data_dir)
    api_port = cfg.ports["api"]

    plan: list[HostServiceCommand] = [
        HostServiceCommand(
            name="api",
            argv=(
                py,
                "-m",
                "uvicorn",
                "app.main:app",
                "--host",
                cfg.bind_host,
                "--port",
                str(api_port),
            ),
            cwd=work_dir,
            port=api_port,
            singleton=True,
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
                "--schedule",
                str(cfg.beat_schedule),
            ),
            cwd=work_dir,
            singleton=True,
        ),
    ]
    for group in manifest.RUNTIME_WORKER_GROUPS:
        concurrency = (
            group.compact_concurrency if use_compact else group.default_concurrency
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
            "-n",
            f"{group.service_name}@%h",
            "-Q",
            ",".join(group.queues),
            f"--concurrency={concurrency}",
        ]
        if group.prefetch_multiplier is not None:
            argv.append(f"--prefetch-multiplier={group.prefetch_multiplier}")
        memory_limit = group.max_memory_per_child_kb
        if _windows_desktop(cfg):
            argv.append("--pool=custom")
            memory_limit = memory_limit or cfg.managed_infra.windows_task_memory_kib
        if memory_limit is not None:
            argv.append(f"--max-memory-per-child={memory_limit}")
        is_on_demand = group.service_name in on_demand_services
        plan.append(
            HostServiceCommand(
                name=group.service_name,
                argv=tuple(argv),
                cwd=work_dir,
                activation="on_demand" if is_on_demand else "always",
                idle_timeout_secs=(
                    on_demand_idle_timeout_secs if is_on_demand else None
                ),
                queues=tuple(group.queues),
            )
        )

    selected_optional = (
        standalone_services if standalone_services is not None else cfg.services
    )
    unknown_standalone = sorted(
        set(selected_optional) - set(OPTIONAL_STANDALONE_SERVICES)
    )
    if unknown_standalone:
        raise HostSupervisorError(
            "plan", f"Unsupported standalone services: {', '.join(unknown_standalone)}"
        )

    want_deployer = (
        include_plugin_deployer
        if include_plugin_deployer is not None
        else (
            "plugin-deployer" in cfg.services or "plugin-deployer" in selected_optional
        )
    )
    if want_deployer:
        plan.append(
            HostServiceCommand(
                name="plugin-deployer",
                argv=(
                    py,
                    str(cfg.resolve_runner_script()),
                    "--transport",
                    "http",
                    "--api-url",
                    cfg.api_url,
                ),
                cwd=work_dir,
                singleton=True,
            )
        )

    seen_standalone: set[str] = set()
    for svc in selected_optional:
        if svc == "plugin-deployer" or svc in seen_standalone:
            continue
        seen_standalone.add(svc)
        if svc not in cfg.ports:
            raise HostSupervisorError(
                "plan",
                f"Standalone service {svc!r} requires an explicit allocated port in runtime config",
            )
        spec = manifest.STANDALONE_SERVICE_SPECS[svc]
        port = cfg.ports[svc]
        svc_argv = (
            (py, *spec.argv_prefix, "--host", cfg.bind_host, "--port", str(port))
            if spec.passes_cli_bind
            else (py, *spec.argv_prefix)
        )
        plan.append(
            HostServiceCommand(
                name=svc,
                argv=svc_argv,
                cwd=work_dir,
                port=port,
                singleton=True,
            )
        )
    return plan


def check_host_environment(
    *,
    runtime_config: RuntimeConfig | None = None,
    env_file: Path | None = None,
    secrets_dir: Path | None = None,
    api_host: str | None = None,
    api_port: int | None = None,
    verify_docker: bool = False,
) -> dict[str, object]:
    cfg = runtime_config or load_optional_runtime_config()
    resolved_env_file = env_file or (cfg.env_file if cfg is not None else None)
    resolved_secrets = secrets_dir or (cfg.secrets_dir if cfg is not None else None)
    if resolved_env_file is None or resolved_secrets is None:
        raise HostSupervisorError(
            "check", "runtime_config (or both env_file and secrets_dir) is required"
        )

    checks: list[dict[str, object]] = []
    env_map = parse_env_file(resolved_env_file)
    if cfg is not None:
        if cfg.dependencies.database_url:
            env_map.setdefault("DATABASE_URL", cfg.dependencies.database_url)
        if cfg.dependencies.redis_url:
            env_map.setdefault("REDIS_URL", cfg.dependencies.redis_url)
        if cfg.dependencies.s3_endpoint:
            env_map.setdefault("S3_ENDPOINT", cfg.dependencies.s3_endpoint)

    def record(component: str, ok: bool, detail: str, *, required: bool = True) -> None:
        checks.append(
            {
                "component": component,
                "ok": ok,
                "required": required,
                "detail": detail,
            }
        )

    if cfg is not None:
        record(
            "runtime_dirs",
            cfg.program_dir.is_dir(),
            f"program={cfg.program_dir} data={cfg.data_dir} cache={cfg.cache_dir} tmp={cfg.tmp_dir}",
        )
        if _needs_private_mounts(cfg, env_map):
            if sys.platform == "darwin":
                macos_ok = probe_macos_sandbox is not None and probe_macos_sandbox()
                record(
                    "host_isolation",
                    macos_ok,
                    "macOS Seatbelt (/usr/bin/sandbox-exec) role-scoped sandbox"
                    if macos_ok
                    else "macOS Seatbelt sandbox (/usr/bin/sandbox-exec) unavailable or failed enforcement probe",
                )
            else:
                try:
                    sandbox = subprocess.run(
                        [
                            *_bubblewrap(),
                            "--unshare-pid",
                            "--ro-bind",
                            "/",
                            "/",
                            "--proc",
                            "/proc",
                            "--",
                            "/bin/true",
                        ],
                        capture_output=True,
                        text=True,
                        timeout=5,
                        check=False,
                    )
                    record(
                        "host_isolation",
                        sandbox.returncode == 0,
                        sandbox.stderr.strip()
                        or "bubblewrap user, PID and mount namespaces",
                    )
                except (HostSupervisorError, OSError, subprocess.TimeoutExpired) as exc:
                    record("host_isolation", False, str(exc))
        py_ok = cfg.python.is_file() and os.access(cfg.python, os.X_OK)
        record("python_bin", py_ok, str(cfg.python))
        uv_ok = cfg.uv is not None and cfg.uv.is_file() and os.access(cfg.uv, os.X_OK)
        record("uv", uv_ok, str(cfg.uv) if cfg.uv else "tools.uv not configured")
        ff_ok = (
            cfg.ffmpeg is not None
            and cfg.ffmpeg.is_file()
            and os.access(cfg.ffmpeg, os.X_OK)
        )
        record(
            "ffmpeg",
            ff_ok,
            str(cfg.ffmpeg) if cfg.ffmpeg else "not configured",
            required=False,
        )
        fp_ok = (
            cfg.ffprobe is not None
            and cfg.ffprobe.is_file()
            and os.access(cfg.ffprobe, os.X_OK)
        )
        record(
            "ffprobe",
            fp_ok,
            str(cfg.ffprobe) if cfg.ffprobe else "not configured",
            required=False,
        )
    else:
        py_path = Path(sys.executable)
        record("python_bin", py_path.is_file(), str(py_path))
        uv_bin = shutil.which("uv")
        record("uv", uv_bin is not None, uv_bin or "uv not found in PATH")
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
    minio_ep = env_map.get("S3_ENDPOINT", "").strip()
    record(
        "object_storage",
        bool(minio_ep),
        "configured" if minio_ep else "missing S3_ENDPOINT",
    )

    if resolved_secrets.exists():
        mode = stat.S_IMODE(resolved_secrets.stat().st_mode)
        record(
            "secrets_dir",
            resolved_secrets.is_dir() and (mode & 0o077) == 0,
            f"{resolved_secrets} mode={oct(mode)}",
        )
    else:
        record("secrets_dir", False, f"missing {resolved_secrets}")

    bind_host = api_host or (cfg.bind_host if cfg is not None else "127.0.0.1")
    port_targets: dict[str, int] = (
        dict(cfg.ports)
        if cfg is not None and api_port is None
        else {"api": 0 if api_port is None else api_port}
    )
    if api_port is not None:
        port_targets["api"] = api_port
    for svc_name, port_val in sorted(port_targets.items()):
        comp = "api_port" if svc_name == "api" else f"{svc_name}_port"
        record(
            comp,
            is_port_available(bind_host, port_val),
            f"{bind_host}:{port_val}",
        )

    sys_name = platform.system().lower()
    if sys_name == "linux":
        if cfg is not None:
            for py_root in cfg.python_paths:
                if str(py_root) not in sys.path:
                    sys.path.insert(0, str(py_root))
        try:
            from yoao_site_storage.roots import _open_beneath

            probe_target = (
                resolved_secrets
                if resolved_secrets.is_dir()
                else resolved_env_file.resolve().parent
            )
            dir_fd = os.open(str(probe_target), os.O_RDONLY | os.O_DIRECTORY)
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
    if cfg is not None:
        preflight_env = build_service_env(
            "plugin-deployer", env_map, runtime_config=cfg
        )
    else:
        preflight_env = dict(env_map)
        preflight_env.setdefault("YOAO_DATA_DIR", str(resolved_secrets.parent))
    cap_file = deployer_cap_path(preflight_env, cfg)
    deployer_enabled = cfg is not None and "plugin-deployer" in cfg.services
    if (
        verify_docker
        or deployer_enabled
        or preflight_env.get("PLUGIN_DEPLOYER_NODE_CREDENTIAL_FILE", "").strip()
        or cap_file.is_file()
    ):
        deployer_preflight = verify_plugin_deployer_preflight(
            env_map=preflight_env,
            require_non_root=True,
            require_docker=verify_docker,
            ensure_network=False,
            runtime_config=cfg,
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


def render_host_systemd_units(
    runtime_config: RuntimeConfig,
    *,
    output_dir: Path | None = None,
    runner_user: str | None = None,
    runner_group: str | None = None,
    docker_group: str = "docker",
) -> dict[str, object]:
    manifest = load_runtime_manifest(runtime_config)
    dest_dir = (
        (output_dir or (runtime_config.data_dir / "systemd")).expanduser().resolve()
    )
    dest_dir.mkdir(parents=True, exist_ok=True)
    written: dict[str, str] = {}
    host_identity = resolve_non_root_runner_identity()

    for unit_name, svc_name in (
        ("yoao-host-api.service", "api"),
        ("yoao-host-beat.service", "celery-beat"),
        ("yoao-host-worker@.service", "celery-worker"),
    ):
        unset = (
            sorted(manifest.PRIVILEGED_ENV_KEYS)
            if unit_name == "yoao-host-worker@.service"
            else manifest.service_unset_env_keys(svc_name)
        )
        extra = {
            "@HOST_USER@": host_identity["runner_user"],
            "@HOST_GROUP@": host_identity["runner_group"],
            "@UNSET_ENV@": " ".join(unset),
        }
        rendered = render_unit_template(runtime_config, f"{unit_name}.in", extra=extra)
        target = dest_dir / unit_name
        target.write_text(rendered, encoding="utf-8")
        os.chmod(target, 0o644)
        written[unit_name] = str(target)

    target_src = runtime_config.resolve_systemd_template_dir() / "yoao-host.target"
    if target_src.is_file():
        target_dst = dest_dir / "yoao-host.target"
        target_dst.write_text(target_src.read_text(encoding="utf-8"), encoding="utf-8")
        os.chmod(target_dst, 0o644)
        written["yoao-host.target"] = str(target_dst)

    deployer_info = render_plugin_deployer_systemd_units(
        runtime_config=runtime_config,
        env_file=runtime_config.env_file,
        runtime_dir=dest_dir.parent,
        runner_user=runner_user,
        runner_group=runner_group,
        docker_group=docker_group,
        write_files=True,
    )
    if dest_dir != (
        runtime_config.data_dir / "systemd"
    ).resolve() and deployer_info.get("system_unit_path"):
        src_sys = Path(str(deployer_info["system_unit_path"]))
        dst_sys = dest_dir / "yoao-plugin-deployer.service"
        shutil.copyfile(src_sys, dst_sys)
        written["yoao-plugin-deployer.service"] = str(dst_sys)
    elif deployer_info.get("system_unit_path"):
        written["yoao-plugin-deployer.service"] = str(deployer_info["system_unit_path"])
    return {
        "output_dir": str(dest_dir),
        "units": written,
        "plugin_deployer": deployer_info,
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

    @classmethod
    def from_runtime_config(
        cls,
        runtime_config: RuntimeConfig,
        *,
        supervisor_kind: SupervisorKind = "foreground",
    ) -> HostSupervisor:
        ensure_runtime_dirs(runtime_config)
        return cls(
            state_dir=runtime_config.state_dir,
            supervisor_kind=supervisor_kind,
        )

    def _acquire_exclusive_lock(self) -> FileLockHandle:
        try:
            return acquire_file_lock(self._lock_file, exclusive=True, blocking=False)
        except BlockingIOError:
            raise HostSupervisorError(
                "supervisor",
                f"Another supervisor already holds {self._lock_file}; only one supervisor may run at a time.",
            ) from None

    def _read_state(self) -> dict[str, object]:
        if not self._state_file.is_file():
            return {"supervisor": None, "launch_id": None, "processes": {}}
        return json.loads(self._state_file.read_text(encoding="utf-8"))

    def _write_state(self, state: dict[str, object]) -> None:
        atomic_write_text(
            self._state_file,
            json.dumps(state, indent=2, sort_keys=True) + "\n",
            private=True,
        )

    @staticmethod
    def _expected_launch_id(state: Mapping[str, object]) -> str | None:
        raw = state.get("launch_id")
        return raw if isinstance(raw, str) and raw else None

    def up(
        self,
        commands: list[HostServiceCommand],
        *,
        base_env: Mapping[str, str],
        host: str | None = None,
        runtime_config: RuntimeConfig | None = None,
        startup_grace_seconds: float = 0.25,
    ) -> dict[str, object]:
        if runtime_config is not None:
            ensure_runtime_dirs(runtime_config)
        bind_host = host or (
            runtime_config.bind_host if runtime_config is not None else "127.0.0.1"
        )
        lock_handle = self._acquire_exclusive_lock()
        try:
            current = self._read_state()
            cur_launch = self._expected_launch_id(current)
            existing_supervisor = current.get("supervisor")
            raw_procs = current.get("processes", {})
            assert isinstance(raw_procs, Mapping)
            alive_existing = {
                name: ManagedProcessRecord(**rec)
                for name, rec in raw_procs.items()
                if is_owned_process_alive(
                    ManagedProcessRecord(**rec), expected_launch_id=cur_launch
                )
            }
            if (
                existing_supervisor
                and existing_supervisor != self._supervisor_kind
                and alive_existing
            ):
                raise HostSupervisorError(
                    "supervisor",
                    f"Stack is already managed by {existing_supervisor}; stop it before starting {self._supervisor_kind}.",
                )
            if alive_existing:
                raise HostSupervisorError(
                    "supervisor",
                    f"Services already running: {', '.join(sorted(alive_existing))}. Stop them first.",
                )

            beat_count = sum(
                1
                for cmd in commands
                if cmd.name.startswith("celery-beat")
                or (
                    cmd.singleton and cmd.name != "plugin-deployer" and cmd.port is None
                )
            )
            if beat_count > 1:
                raise HostSupervisorError(
                    "celery-beat",
                    "Refusing to launch more than one singleton celery-beat.",
                )
            runner_count = sum(
                1
                for cmd in commands
                if cmd.name == "plugin-deployer"
                or any("plugin-deployer-runner.py" in part for part in cmd.argv)
            )
            if runner_count > 1:
                raise HostSupervisorError(
                    "plugin-deployer",
                    "Refusing to launch more than one singleton plugin-deployer.",
                )
            seen_names: set[str] = set()
            seen_ports: set[int] = set()
            for cmd in commands:
                if cmd.name in seen_names:
                    raise HostSupervisorError(
                        cmd.name, f"Duplicate service {cmd.name!r} in launch plan."
                    )
                seen_names.add(cmd.name)
                if cmd.port is not None:
                    if cmd.port in seen_ports:
                        raise HostSupervisorError(
                            cmd.name,
                            f"Port {bind_host}:{cmd.port} is assigned to multiple services.",
                        )
                    seen_ports.add(cmd.port)
                    if not is_port_available(bind_host, cmd.port):
                        raise HostSupervisorError(
                            cmd.name, f"Port {bind_host}:{cmd.port} is already in use."
                        )
                if cmd.name == "plugin-deployer" and any(
                    "plugin-deployer-runner.py" in part for part in cmd.argv
                ):
                    deployer_env = build_service_env(
                        "plugin-deployer",
                        base_env,
                        runtime_config=runtime_config,
                    )
                    require_docker = deployer_env.get(
                        "PLUGIN_DEPLOYER_REQUIRE_DOCKER", ""
                    ).strip().lower() in {"1", "true", "yes"}
                    preflight = verify_plugin_deployer_preflight(
                        env_map=deployer_env,
                        require_non_root=True,
                        require_docker=require_docker,
                        ensure_network=require_docker,
                        runtime_config=runtime_config,
                    )
                    if not preflight["ok"]:
                        failed_str = ", ".join(preflight["failed_components"])
                        raise HostSupervisorError(
                            "plugin-deployer",
                            f"Plugin deployer preflight failed ({failed_str}): {preflight['checks']}",
                        )

            launch_id = uuid.uuid4().hex
            started: dict[str, ManagedProcessRecord] = {}
            procs: dict[str, subprocess.Popen[bytes]] = {}
            try:
                for cmd in commands:
                    Path(cmd.cwd).mkdir(parents=True, exist_ok=True)
                    log_path = self._logs_dir / f"{cmd.name}.log"
                    svc_env = build_service_env(
                        cmd.name,
                        base_env,
                        runtime_config=runtime_config,
                        launch_id=launch_id,
                    )
                    with log_path.open("ab") as log_stream:
                        proc = subprocess.Popen(
                            service_argv(
                                cmd, runtime_config, base_env, svc_env, detached=True
                            ),
                            cwd=cmd.cwd,
                            env=svc_env,
                            stdout=log_stream,
                            stderr=subprocess.STDOUT,
                            start_new_session=True,
                        )
                    ticks = _process_start_ticks(proc.pid) or ""
                    try:
                        pgid = os.getpgid(proc.pid)
                    except ProcessLookupError:
                        pgid = proc.pid
                    procs[cmd.name] = proc
                    started[cmd.name] = ManagedProcessRecord(
                        name=cmd.name,
                        pid=proc.pid,
                        pgid=pgid,
                        start_ticks=ticks,
                        argv=list(cmd.argv),
                        log_path=str(log_path),
                        port=cmd.port,
                        launch_id=launch_id,
                    )

                deadline = time.monotonic() + max(0.05, startup_grace_seconds)
                while True:
                    for name, rec in started.items():
                        exit_code = procs[name].poll()
                        if exit_code is not None or not is_owned_process_alive(
                            rec, expected_launch_id=launch_id
                        ):
                            raise HostSupervisorError(
                                name,
                                f"Process exited immediately during startup (rc={exit_code}, log: {rec.log_path})",
                            )
                    if time.monotonic() >= deadline:
                        break
                    time.sleep(0.05)
            except Exception:
                self._terminate_records(
                    list(started.values()),
                    timeout_seconds=3.0,
                    expected_launch_id=launch_id,
                )
                for proc in procs.values():
                    try:
                        proc.wait(timeout=0.5)
                    except subprocess.TimeoutExpired:
                        pass
                raise

            self._write_state(
                {
                    "supervisor": self._supervisor_kind,
                    "launch_id": launch_id,
                    "bind_host": bind_host,
                    "config_path": str(runtime_config.path) if runtime_config else None,
                    "processes": {name: asdict(rec) for name, rec in started.items()},
                }
            )
            return {
                "ok": True,
                "supervisor": self._supervisor_kind,
                "launch_id": launch_id,
                "docker_invocations": 0,
                "started": sorted(started.keys()),
                "beat_count": beat_count,
                "runner_count": runner_count,
            }
        finally:
            lock_handle.close()

    def restart(
        self,
        commands: list[HostServiceCommand],
        *,
        base_env: Mapping[str, str],
        host: str | None = None,
        runtime_config: RuntimeConfig | None = None,
        timeout_seconds: float = 10.0,
        startup_grace_seconds: float = 0.25,
    ) -> dict[str, object]:
        down_res = self.down(timeout_seconds=timeout_seconds)
        if not down_res["ok"]:
            raise HostSupervisorError(
                "supervisor",
                f"Failed to stop previous launch cleanly: {down_res['leftover_owned_processes']}",
            )
        up_res = self.up(
            commands,
            base_env=base_env,
            host=host,
            runtime_config=runtime_config,
            startup_grace_seconds=startup_grace_seconds,
        )
        return {**up_res, "stopped_previous": down_res["stopped"]}

    def supervise(
        self,
        *,
        poll_interval: float = 0.1,
        max_duration: float | None = None,
    ) -> dict[str, object]:
        start_time = time.monotonic()
        while True:
            state = self._read_state()
            expected_launch = self._expected_launch_id(state)
            raw_procs = state.get("processes", {})
            if not isinstance(raw_procs, Mapping) or not raw_procs:
                return {"ok": True, "launch_id": expected_launch, "alive_count": 0}
            for name, raw in raw_procs.items():
                rec = ManagedProcessRecord(**raw)
                if not is_owned_process_alive(rec, expected_launch_id=expected_launch):
                    self.down(timeout_seconds=5.0)
                    raise HostSupervisorError(
                        name,
                        f"Supervised child {name!r} (pid={rec.pid}) exited unexpectedly (log: {rec.log_path})",
                    )
            if (
                max_duration is not None
                and time.monotonic() - start_time >= max_duration
            ):
                return {
                    "ok": True,
                    "launch_id": expected_launch,
                    "alive_count": len(raw_procs),
                }
            time.sleep(poll_interval)

    def status(self) -> dict[str, object]:
        state = self._read_state()
        expected_launch = self._expected_launch_id(state)
        services: dict[str, dict[str, object]] = {}
        raw_procs = state.get("processes", {})
        assert isinstance(raw_procs, Mapping)
        for name, raw in raw_procs.items():
            rec = ManagedProcessRecord(**raw)
            alive = is_owned_process_alive(rec, expected_launch_id=expected_launch)
            services[name] = {
                "pid": rec.pid,
                "pgid": rec.pgid,
                "launch_id": rec.launch_id,
                "alive": alive,
                "stale_pid": not alive,
                "port": rec.port,
                "log_path": rec.log_path,
            }
        return {
            "supervisor": state.get("supervisor"),
            "launch_id": expected_launch,
            "bind_host": state.get("bind_host"),
            "config_path": state.get("config_path"),
            "services": services,
            "alive_count": sum(1 for item in services.values() if item["alive"]),
        }

    def logs(self, service_name: str, *, tail_lines: int = 200) -> str:
        log_path = self._logs_dir / f"{service_name}.log"
        if not log_path.is_file():
            raise HostSupervisorError(service_name, f"Log file not found: {log_path}")
        lines = log_path.read_text(encoding="utf-8", errors="replace").splitlines()
        return redact_log_text("\n".join(lines[-tail_lines:]))

    def _terminate_records(
        self,
        records: Sequence[ManagedProcessRecord],
        *,
        timeout_seconds: float,
        expected_launch_id: str | None = None,
    ) -> list[str]:
        eligible = [
            rec
            for rec in records
            if expected_launch_id is None or rec.launch_id == expected_launch_id
        ]
        target_records = [
            rec
            for rec in eligible
            if is_owned_process_alive(rec, expected_launch_id=expected_launch_id)
        ]
        for rec in target_records:
            terminate_process_group(rec.pid, pgid=rec.pgid, sig=signal.SIGTERM)
        for pid in _owned_launch_descendant_pids(
            eligible, expected_launch_id=expected_launch_id
        ):
            try:
                os.kill(pid, signal.SIGTERM)
            except (ProcessLookupError, OSError):
                pass

        deadline = time.monotonic() + timeout_seconds
        while time.monotonic() < deadline:
            any_leader = any(
                is_owned_process_alive(rec, expected_launch_id=expected_launch_id)
                for rec in target_records
            )
            descendants = _owned_launch_descendant_pids(
                eligible, expected_launch_id=expected_launch_id
            )
            if not any_leader and not descendants:
                break
            time.sleep(0.05)

        kill_sig = getattr(signal, "SIGKILL", signal.SIGTERM)
        for rec in target_records:
            if is_owned_process_alive(rec, expected_launch_id=expected_launch_id):
                terminate_process_group(rec.pid, pgid=rec.pgid, sig=kill_sig)
        for pid in _owned_launch_descendant_pids(
            eligible, expected_launch_id=expected_launch_id
        ):
            try:
                os.kill(pid, kill_sig)
            except (ProcessLookupError, OSError):
                pass
            waitpid = getattr(os, "waitpid", None)
            if waitpid is not None:
                try:
                    waitpid(pid, os.WNOHANG)
                except (ChildProcessError, PermissionError, OSError):
                    pass
        if _owned_launch_descendant_pids(
            eligible, expected_launch_id=expected_launch_id
        ):
            time.sleep(0.05)
        return [rec.name for rec in target_records]

    def down(self, *, timeout_seconds: float = 10.0) -> dict[str, object]:
        lock_handle = self._acquire_exclusive_lock()
        try:
            state = self._read_state()
            expected_launch = self._expected_launch_id(state)
            raw_procs = state.get("processes", {})
            assert isinstance(raw_procs, Mapping)
            records = [ManagedProcessRecord(**raw) for raw in raw_procs.values()]
            stopped = self._terminate_records(
                records,
                timeout_seconds=timeout_seconds,
                expected_launch_id=expected_launch,
            )
            remaining = [
                rec.name
                for rec in records
                if is_owned_process_alive(rec, expected_launch_id=expected_launch)
            ]
            leftover_descendants = _owned_launch_descendant_pids(
                records, expected_launch_id=expected_launch
            )
            self._write_state({"supervisor": None, "launch_id": None, "processes": {}})
            return {
                "ok": len(remaining) == 0 and len(leftover_descendants) == 0,
                "stopped": sorted(stopped),
                "leftover_owned_processes": remaining,
                "leftover_descendant_pids": leftover_descendants,
                "docker_invocations": 0,
            }
        finally:
            lock_handle.close()
