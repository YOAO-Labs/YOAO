from __future__ import annotations

from collections.abc import Mapping, Sequence
from dataclasses import dataclass, field, replace
import importlib
import importlib.util
import ipaddress
import json
import os
from pathlib import Path
import random
import re
import shutil
import socket
import subprocess
import sys
from types import ModuleType

SCHEMA_VERSION = 1
CONFIG_ENV_VAR = "YOAO_RUNTIME_CONFIG"

STANDALONE_SERVICES: tuple[str, ...] = (
    "inference",
    "media-probe",
    "media",
    "mask-store",
    "storage-gateway",
)
OPTIONAL_SERVICES: tuple[str, ...] = (*STANDALONE_SERVICES, "plugin-deployer")
DEFAULT_SERVICES: tuple[str, ...] = ("plugin-deployer",)
DEFAULT_RUNNER_ALLOWED_PORTS = "18100-18120"

_TEMPLATE_TOKEN_RE = re.compile(r"@[A-Z_]+@")
_SKIP_SEARCH_DIRS = frozenset(
    {
        ".git",
        ".venv",
        "__pycache__",
        "build",
        "node_modules",
        ".mypy_cache",
        ".pytest_cache",
    }
)


class RuntimeConfigError(ValueError):
    pass


@dataclass(frozen=True)
class ServiceDependencies:
    database_url: str = ""
    redis_url: str = ""
    s3_endpoint: str = ""
    extra_endpoints: Mapping[str, str] = field(default_factory=dict)

    def to_mapping(self) -> dict[str, object]:
        return {
            "database_url": self.database_url,
            "redis_url": self.redis_url,
            "s3_endpoint": self.s3_endpoint,
            "extra_endpoints": dict(sorted(self.extra_endpoints.items())),
        }


@dataclass(frozen=True)
class ManagedInfraConfig:
    enabled: bool = False
    edition: str = "personal"
    runtime_mode: str = "desktop"
    postgres_port: int | None = None
    s3_port: int | None = None
    queue_port: int | None = None
    postgres_bin_dir: Path | None = None
    s3_bin: Path | None = None
    queue_bin: Path | None = None
    queue_dotnet_root: Path | None = None
    windows_task_memory_kib: int = 1_048_576
    spa_dist_dir: Path | None = None
    s3_proxy_prefix: str = "/s3"

    def to_mapping(self) -> dict[str, object]:
        return {
            "enabled": self.enabled,
            "edition": self.edition,
            "runtime_mode": self.runtime_mode,
            "postgres_port": self.postgres_port,
            "s3_port": self.s3_port,
            "queue_port": self.queue_port,
            "postgres_bin_dir": str(self.postgres_bin_dir)
            if self.postgres_bin_dir
            else None,
            "s3_bin": str(self.s3_bin) if self.s3_bin else None,
            "queue_bin": str(self.queue_bin) if self.queue_bin else None,
            "queue_dotnet_root": str(self.queue_dotnet_root)
            if self.queue_dotnet_root
            else None,
            "windows_task_memory_kib": self.windows_task_memory_kib,
            "spa_dist_dir": str(self.spa_dist_dir) if self.spa_dist_dir else None,
            "s3_proxy_prefix": self.s3_proxy_prefix,
        }


def _find_in_tree(
    root: Path,
    suffix: tuple[str, ...],
    *,
    max_depth: int = 4,
) -> Path | None:
    if not root.is_dir():
        return None
    suffix_candidates: list[tuple[str, ...]] = [suffix]
    if os.name == "nt" and suffix and "." not in suffix[-1]:
        for ext in (".exe", ".cmd", ".bat"):
            suffix_candidates.append((*suffix[:-1], f"{suffix[-1]}{ext}"))
    for cand_suffix in suffix_candidates:
        direct = root.joinpath(*cand_suffix)
        if direct.is_file():
            return direct
        for subdir in ("bin", "Scripts"):
            sub_candidate = root.joinpath(subdir, *cand_suffix)
            if sub_candidate.is_file():
                return sub_candidate

    def _walk(current: Path, depth: int) -> Path | None:
        if depth > max_depth:
            return None
        for cand_suffix in suffix_candidates:
            candidate = current.joinpath(*cand_suffix)
            if candidate.is_file():
                return candidate
        try:
            entries = sorted(current.iterdir(), key=lambda p: p.name)
        except OSError:
            return None
        for entry in entries:
            if (
                entry.name in _SKIP_SEARCH_DIRS
                or entry.name.startswith(".")
                or entry.is_symlink()
                or not entry.is_dir()
            ):
                continue
            found = _walk(entry, depth + 1)
            if found is not None:
                return found
        return None

    return _walk(root, 0)


_DISCOVERABLE_PACKAGE_MARKERS: tuple[tuple[str, ...], ...] = (
    ("app", "assembly", "runtime_manifest.py"),
    ("yoao_filesystem_read", "roots.py"),
    ("yoao", "_plugin_uv.py"),
    ("yoao_inference", "__init__.py"),
    ("yoao_media_probe", "__init__.py"),
    ("yoao_media_runtime", "__init__.py"),
    ("yoao_mask_store_runtime", "__init__.py"),
    ("yoao_storage_gateway_runtime", "__init__.py"),
)


def _ancestor(path: Path, levels: int) -> Path:
    cur = path
    for _ in range(levels):
        cur = cur.parent
    return cur


def discover_python_paths(
    program_dir: Path, python_bin: Path | None = None
) -> tuple[Path, ...]:
    paths: list[Path] = []
    for marker in _DISCOVERABLE_PACKAGE_MARKERS:
        found = _find_in_tree(program_dir, marker)
        if found is not None:
            pkg_root = _ancestor(found, len(marker))
            if pkg_root not in paths:
                paths.append(pkg_root)
    if not paths and python_bin is not None and python_bin.is_file():
        probe = subprocess.run(
            [
                str(python_bin),
                "-c",
                "import importlib.util; s = importlib.util.find_spec('app.assembly.runtime_manifest'); print(s.origin if s else '')",
            ],
            capture_output=True,
            text=True,
            check=False,
            timeout=10,
        )
        if probe.returncode == 0 and probe.stdout.strip():
            return ()
    return tuple(paths)


@dataclass(frozen=True)
class RuntimeConfig:
    path: Path
    program_dir: Path
    data_dir: Path
    cache_dir: Path
    tmp_dir: Path
    env_file: Path
    python: Path
    uv: Path | None
    ffmpeg: Path | None
    ffprobe: Path | None
    bind_host: str
    ports: Mapping[str, int]
    services: tuple[str, ...]
    runner_allowed_ports: str = DEFAULT_RUNNER_ALLOWED_PORTS
    dependencies: ServiceDependencies = field(default_factory=ServiceDependencies)
    python_paths: tuple[Path, ...] = ()
    compact: bool = False
    managed_infra: ManagedInfraConfig = field(default_factory=ManagedInfraConfig)

    @property
    def app_dir(self) -> Path:
        return self.program_dir

    @property
    def infra_dir(self) -> Path:
        return self.data_dir / "infra"

    @property
    def postgres_data_dir(self) -> Path:
        return self.infra_dir / "postgres"

    @property
    def s3_data_dir(self) -> Path:
        return self.infra_dir / "s3"

    @property
    def queue_data_dir(self) -> Path:
        return self.infra_dir / "queue"

    @property
    def workspace_owner_marker(self) -> Path:
        return self.data_dir / ".yoao-workspace-owner.json"

    @property
    def launch_token_file(self) -> Path:
        return self.state_dir / "launch-session.token"

    @property
    def state_dir(self) -> Path:
        return self.data_dir / "host"

    @property
    def tool_shim_dir(self) -> Path:
        return self.state_dir / "tool-bin"

    @property
    def secrets_dir(self) -> Path:
        return self.data_dir / "secrets"

    @property
    def derived_capabilities_dir(self) -> Path:
        return self.data_dir / "capabilities"

    @property
    def deployer_cap_file(self) -> Path:
        return self.derived_capabilities_dir / "deployer" / "deployer-runner.cap"

    @property
    def runner_state_root(self) -> Path:
        return self.data_dir / "plugins" / "state"

    @property
    def runner_package_root(self) -> Path:
        return self.data_dir / "plugins" / "packages"

    @property
    def beat_schedule(self) -> Path:
        return self.state_dir / "celery" / "beat-schedule"

    @property
    def connect_host(self) -> str:
        if ipaddress.ip_address(self.bind_host).is_unspecified:
            return "::1" if ":" in self.bind_host else "127.0.0.1"
        return self.bind_host

    def url_for(self, service: str) -> str:
        host = self.connect_host
        if ":" in host:
            host = f"[{host}]"
        return f"http://{host}:{self.ports[service]}"

    @property
    def api_url(self) -> str:
        return self.url_for("api")

    def resolve_host_script(self) -> Path:
        found = _find_in_tree(self.program_dir, ("yoao-host.py",))
        if found is not None:
            return found
        sibling = Path(__file__).resolve().parent / "yoao-host.py"
        if sibling.is_file():
            return sibling
        raise RuntimeConfigError(f"yoao-host.py not found under {self.program_dir}")

    def resolve_runner_script(self) -> Path:
        found = _find_in_tree(self.program_dir, ("plugin-deployer-runner.py",))
        if found is not None:
            return found
        sibling = Path(__file__).resolve().parent / "plugin-deployer-runner.py"
        if sibling.is_file():
            return sibling
        raise RuntimeConfigError(
            f"plugin-deployer-runner.py not found under {self.program_dir}"
        )

    @property
    def ops_dir(self) -> Path:
        return self.resolve_runner_script().parent

    def resolve_systemd_template_dir(self) -> Path:
        found = _find_in_tree(self.program_dir, ("yoao-plugin-deployer.service.in",))
        if found is not None:
            return found.parent
        raise RuntimeConfigError(
            f"Systemd unit templates not found under {self.program_dir}"
        )

    def resolve_alembic_ini(self) -> Path:
        found = _find_in_tree(self.program_dir, ("alembic.ini",))
        if found is not None:
            return found
        raise RuntimeConfigError(f"alembic.ini not found under {self.program_dir}")

    def resolve_init_script(self) -> Path:
        found = _find_in_tree(self.program_dir, ("yoao-init.py",))
        if found is not None:
            return found
        sibling = Path(__file__).resolve().parent / "yoao-init.py"
        if sibling.is_file():
            return sibling
        raise RuntimeConfigError(f"yoao-init.py not found under {self.program_dir}")

    def resolve_queue_routes_path(self) -> Path | None:
        for py_root in self.python_paths:
            candidate = py_root / "app" / "modules" / "jobs" / "queue_routes.json"
            if candidate.is_file():
                return candidate
        return _find_in_tree(
            self.program_dir, ("app", "modules", "jobs", "queue_routes.json")
        )

    def resolve_manifest_path(self) -> Path | None:
        for py_root in self.python_paths:
            candidate = py_root / "app" / "assembly" / "runtime_manifest.py"
            if candidate.is_file():
                return candidate
        return _find_in_tree(
            self.program_dir, ("app", "assembly", "runtime_manifest.py")
        )

    def to_mapping(self) -> dict[str, object]:
        payload: dict[str, object] = {
            "schema_version": SCHEMA_VERSION,
            "program_dir": str(self.program_dir),
            "data_dir": str(self.data_dir),
            "cache_dir": str(self.cache_dir),
            "tmp_dir": str(self.tmp_dir),
            "env_file": str(self.env_file),
            "tools": {
                "python": str(self.python),
                "uv": str(self.uv) if self.uv else None,
                "ffmpeg": str(self.ffmpeg) if self.ffmpeg else None,
                "ffprobe": str(self.ffprobe) if self.ffprobe else None,
            },
            "bind_host": self.bind_host,
            "ports": dict(sorted(self.ports.items())),
            "runner_allowed_ports": self.runner_allowed_ports,
            "services": list(self.services),
            "dependencies": self.dependencies.to_mapping(),
            "python_paths": [str(p) for p in self.python_paths],
            "compact": self.compact,
        }
        if self.managed_infra.enabled:
            payload["managed_infra"] = self.managed_infra.to_mapping()
        return payload


def _absolute(raw: object, field_name: str, *, optional: bool = False) -> Path | None:
    if raw is None and optional:
        return None
    if not isinstance(raw, str) or not raw:
        raise RuntimeConfigError(f"{field_name} must be a non-empty absolute path")
    path = Path(raw)
    if not path.is_absolute():
        raise RuntimeConfigError(f"{field_name} must be absolute, got {raw!r}")
    return Path(os.path.normpath(path))


def _nested(a: Path, b: Path) -> bool:
    return a == b or a in b.parents or b in a.parents


def _parse_dependencies(raw: object) -> ServiceDependencies:
    if raw is None:
        return ServiceDependencies()
    if not isinstance(raw, Mapping):
        raise RuntimeConfigError("dependencies must be an object")
    extra_raw = raw.get("extra_endpoints") or {}
    if not isinstance(extra_raw, Mapping) or not all(
        isinstance(k, str) and isinstance(v, str) for k, v in extra_raw.items()
    ):
        raise RuntimeConfigError(
            "dependencies.extra_endpoints must map string -> string"
        )
    for field_name in ("database_url", "redis_url", "s3_endpoint"):
        val = raw.get(field_name, "")
        if not isinstance(val, str):
            raise RuntimeConfigError(f"dependencies.{field_name} must be a string")
    return ServiceDependencies(
        database_url=str(raw.get("database_url", "")).strip(),
        redis_url=str(raw.get("redis_url", "")).strip(),
        s3_endpoint=str(raw.get("s3_endpoint", "")).strip(),
        extra_endpoints={
            k.strip(): v.strip()
            for k, v in extra_raw.items()
            if k.strip() and v.strip()
        },
    )


def _parse_managed_infra(
    raw: object,
    *,
    bind_host: str,
    app_ports: Mapping[str, int],
) -> ManagedInfraConfig:
    if raw is None:
        return ManagedInfraConfig()
    if not isinstance(raw, Mapping):
        raise RuntimeConfigError("managed_infra must be an object")
    enabled = bool(raw.get("enabled", False))
    edition = str(raw.get("edition", "personal")).strip()
    runtime_mode = str(raw.get("runtime_mode", "desktop")).strip()
    if edition not in {"personal", "team"}:
        raise RuntimeConfigError(
            f"managed_infra.edition must be 'personal' or 'team', got {edition!r}"
        )
    if runtime_mode not in {"desktop", "host"}:
        raise RuntimeConfigError(
            f"managed_infra.runtime_mode must be 'desktop' or 'host', got {runtime_mode!r}"
        )
    memory = raw.get(
        "windows_task_memory_kib", ManagedInfraConfig.windows_task_memory_kib
    )
    if (
        isinstance(memory, bool)
        or not isinstance(memory, int)
        or not 0 < memory <= sys.maxsize // 1024
    ):
        raise RuntimeConfigError(
            "managed_infra.windows_task_memory_kib must be a positive KiB limit"
        )
    parsed_ports: dict[str, int | None] = {}
    for key in ("postgres_port", "s3_port", "queue_port"):
        val = raw.get(key)
        if val is None:
            parsed_ports[key] = None
            continue
        if isinstance(val, bool) or not isinstance(val, int) or not 1 <= val <= 65535:
            raise RuntimeConfigError(
                f"managed_infra.{key} must be an integer in 1..65535"
            )
        parsed_ports[key] = val
    if enabled:
        if not ipaddress.ip_address(bind_host).is_loopback:
            raise RuntimeConfigError(
                f"managed_infra requires a loopback bind_host, got {bind_host!r}"
            )
        non_null_infra = [p for p in parsed_ports.values() if p is not None]
        if len(set(non_null_infra)) != len(non_null_infra):
            raise RuntimeConfigError(
                f"managed_infra ports must be distinct, got {parsed_ports}"
            )
        overlap = set(non_null_infra) & set(app_ports.values())
        if overlap:
            raise RuntimeConfigError(
                f"managed_infra ports collide with service ports: {sorted(overlap)}"
            )
    prefix = str(raw.get("s3_proxy_prefix", "/s3")).strip() or "/s3"
    if not prefix.startswith("/"):
        prefix = "/" + prefix
    return ManagedInfraConfig(
        enabled=enabled,
        edition=edition,
        runtime_mode=runtime_mode,
        postgres_port=parsed_ports["postgres_port"],
        s3_port=parsed_ports["s3_port"],
        queue_port=parsed_ports["queue_port"],
        postgres_bin_dir=_absolute(
            raw.get("postgres_bin_dir"), "managed_infra.postgres_bin_dir", optional=True
        ),
        s3_bin=_absolute(raw.get("s3_bin"), "managed_infra.s3_bin", optional=True),
        queue_bin=_absolute(
            raw.get("queue_bin"), "managed_infra.queue_bin", optional=True
        ),
        queue_dotnet_root=_absolute(
            raw.get("queue_dotnet_root"),
            "managed_infra.queue_dotnet_root",
            optional=True,
        ),
        windows_task_memory_kib=memory,
        spa_dist_dir=_absolute(
            raw.get("spa_dist_dir"), "managed_infra.spa_dist_dir", optional=True
        ),
        s3_proxy_prefix=prefix.rstrip("/") or "/s3",
    )


def runtime_config_from_mapping(path: Path, raw: Mapping[str, object]) -> RuntimeConfig:
    if raw.get("schema_version") != SCHEMA_VERSION:
        raise RuntimeConfigError(
            f"Unsupported runtime config schema_version {raw.get('schema_version')!r}; expected {SCHEMA_VERSION}"
        )
    tools = raw.get("tools")
    if not isinstance(tools, Mapping):
        raise RuntimeConfigError("tools must be an object")
    prog_raw = raw.get("program_dir") if "program_dir" in raw else raw.get("app_dir")
    dirs: dict[str, Path] = {
        "program_dir": _absolute(prog_raw, "program_dir"),  # type: ignore[dict-item]
        "data_dir": _absolute(raw.get("data_dir"), "data_dir"),  # type: ignore[dict-item]
        "cache_dir": _absolute(raw.get("cache_dir"), "cache_dir"),  # type: ignore[dict-item]
        "tmp_dir": _absolute(raw.get("tmp_dir"), "tmp_dir"),  # type: ignore[dict-item]
    }
    names = list(dirs)
    for idx, left in enumerate(names):
        for right in names[idx + 1 :]:
            if _nested(dirs[left], dirs[right]):
                raise RuntimeConfigError(
                    f"{left} ({dirs[left]}) and {right} ({dirs[right]}) must be separate, non-nested directories"
                )
    bind_host = raw.get("bind_host")
    try:
        ipaddress.ip_address(str(bind_host))
    except ValueError:
        raise RuntimeConfigError(
            f"bind_host must be an IP address, got {bind_host!r}"
        ) from None
    services_raw = raw.get("services")
    if not isinstance(services_raw, list) or not all(
        isinstance(s, str) for s in services_raw
    ):
        raise RuntimeConfigError("services must be a list of service names")
    unknown = sorted(set(services_raw) - set(OPTIONAL_SERVICES))
    if unknown or len(set(services_raw)) != len(services_raw):
        raise RuntimeConfigError(
            f"services must be unique members of {', '.join(OPTIONAL_SERVICES)}; got {services_raw}"
        )
    ports_raw = raw.get("ports")
    if not isinstance(ports_raw, Mapping):
        raise RuntimeConfigError("ports must be an object")
    required_ports = {"api", *(s for s in services_raw if s in STANDALONE_SERVICES)}
    ports: dict[str, int] = {}
    for name in sorted(required_ports):
        port = ports_raw.get(name)
        if (
            isinstance(port, bool)
            or not isinstance(port, int)
            or not 1 <= port <= 65535
        ):
            raise RuntimeConfigError(
                f"ports.{name} must be an allocated port in 1..65535"
            )
        ports[name] = port
    if len(set(ports.values())) != len(ports):
        raise RuntimeConfigError(f"ports must be distinct, got {ports}")
    runner_ports = raw.get("runner_allowed_ports", DEFAULT_RUNNER_ALLOWED_PORTS)
    if not isinstance(runner_ports, str) or not runner_ports.strip():
        raise RuntimeConfigError("runner_allowed_ports must be a non-empty port spec")
    py_paths_raw = raw.get("python_paths")
    if py_paths_raw is None:
        py_paths = discover_python_paths(dirs["program_dir"])
    else:
        if not isinstance(py_paths_raw, list):
            raise RuntimeConfigError("python_paths must be a list of absolute paths")
        py_paths = tuple(
            _absolute(item, "python_paths[]")  # type: ignore[misc]
            for item in py_paths_raw
        )
    compact = raw.get("compact", False)
    if not isinstance(compact, bool):
        raise RuntimeConfigError("compact must be a boolean")
    python_path = _absolute(tools.get("python"), "tools.python")
    assert python_path is not None
    env_path = _absolute(raw.get("env_file"), "env_file")
    assert env_path is not None
    managed_infra = _parse_managed_infra(
        raw.get("managed_infra"),
        bind_host=str(bind_host),
        app_ports=ports,
    )
    return RuntimeConfig(
        path=path,
        program_dir=dirs["program_dir"],
        data_dir=dirs["data_dir"],
        cache_dir=dirs["cache_dir"],
        tmp_dir=dirs["tmp_dir"],
        env_file=env_path,
        python=python_path,
        uv=_absolute(tools.get("uv"), "tools.uv", optional=True),
        ffmpeg=_absolute(tools.get("ffmpeg"), "tools.ffmpeg", optional=True),
        ffprobe=_absolute(tools.get("ffprobe"), "tools.ffprobe", optional=True),
        bind_host=str(bind_host),
        ports=ports,
        services=tuple(services_raw),
        runner_allowed_ports=runner_ports.strip(),
        dependencies=_parse_dependencies(raw.get("dependencies")),
        python_paths=py_paths,
        compact=compact,
        managed_infra=managed_infra,
    )


def resolve_runtime_config_path(path: Path | str | None = None) -> Path:
    raw = str(path) if path else os.environ.get(CONFIG_ENV_VAR, "").strip()
    if not raw:
        raise RuntimeConfigError(
            f"No runtime config given; pass --config or set {CONFIG_ENV_VAR}"
        )
    return Path(raw).expanduser().absolute()


def load_runtime_config(path: Path | str | None = None) -> RuntimeConfig:
    resolved = resolve_runtime_config_path(path)
    try:
        raw = json.loads(resolved.read_text(encoding="utf-8"))
    except FileNotFoundError:
        raise RuntimeConfigError(f"Runtime config not found: {resolved}") from None
    except json.JSONDecodeError as exc:
        raise RuntimeConfigError(
            f"Runtime config {resolved} is not valid JSON: {exc}"
        ) from None
    if not isinstance(raw, Mapping):
        raise RuntimeConfigError(f"Runtime config {resolved} must be a JSON object")
    return runtime_config_from_mapping(resolved, raw)


def load_optional_runtime_config(
    path: Path | str | None = None,
) -> RuntimeConfig | None:
    if path is None and not os.environ.get(CONFIG_ENV_VAR, "").strip():
        return None
    return load_runtime_config(path)


def extract_config_arg(
    argv: Sequence[str] | None = None,
) -> tuple[str | None, list[str] | None]:
    if argv is None:
        raw_args = list(sys.argv[1:])
        had_none = True
    else:
        raw_args = list(argv)
        had_none = False
    remaining: list[str] = []
    config_path: str | None = None
    idx = 0
    while idx < len(raw_args):
        token = raw_args[idx]
        if token == "--config":
            if idx + 1 >= len(raw_args):
                raise RuntimeConfigError("--config requires a file path")
            config_path = raw_args[idx + 1]
            idx += 2
            continue
        if token.startswith("--config="):
            config_path = token.split("=", 1)[1]
            idx += 1
            continue
        remaining.append(token)
        idx += 1
    if config_path is None:
        env_val = os.environ.get(CONFIG_ENV_VAR, "").strip()
        config_path = env_val or None
        if had_none:
            return config_path, None
    return config_path, remaining


def write_runtime_config(config: RuntimeConfig) -> Path:
    validated = runtime_config_from_mapping(config.path, config.to_mapping())
    from yoao_inference_contract.os_primitives import atomic_write_text

    atomic_write_text(
        validated.path,
        json.dumps(validated.to_mapping(), indent=2) + "\n",
        private=validated.managed_infra.enabled,
    )
    return validated.path


def _write_executable_shim(shim_path: Path, target: Path, *, windows: bool) -> None:
    tmp = shim_path.with_name(f".{shim_path.name}.{os.getpid()}.tmp")
    if tmp.is_symlink() or tmp.exists():
        tmp.unlink()
    if windows:
        escaped = str(target).replace('"', '""')
        content = f'@echo off\r\n"{escaped}" %*\r\n'
        tmp.write_text(content, encoding="utf-8")
    else:
        escaped = str(target).replace("'", "'\"'\"'")
        content = f"#!/bin/sh\nexec '{escaped}' \"$@\"\n"
        tmp.write_text(content, encoding="utf-8")
        os.chmod(tmp, 0o700)
    os.replace(tmp, shim_path)


def materialize_tool_shims(
    config: RuntimeConfig,
    *,
    allow_symlinks: bool | None = None,
) -> Path:
    shim_dir = config.tool_shim_dir
    shim_dir.mkdir(parents=True, mode=0o700, exist_ok=True)
    use_symlinks = (os.name != "nt") if allow_symlinks is None else allow_symlinks
    is_windows = os.name == "nt"
    mapping: dict[str, Path | None] = {
        "python": config.python,
        "python3": config.python,
        "uv": config.uv,
        "ffmpeg": config.ffmpeg,
        "ffprobe": config.ffprobe,
    }
    for name, target in mapping.items():
        shim_name = f"{name}.cmd" if is_windows else name
        link = shim_dir / shim_name
        if target is None:
            for candidate in (shim_dir / name, shim_dir / f"{name}.cmd"):
                if candidate.is_symlink() or candidate.exists():
                    candidate.unlink()
            continue
        if use_symlinks and not is_windows:
            tmp_link = shim_dir / f".{name}.{os.getpid()}.tmp"
            if tmp_link.is_symlink() or tmp_link.exists():
                tmp_link.unlink()
            try:
                tmp_link.symlink_to(target)
                os.replace(tmp_link, link)
                continue
            except OSError:
                if tmp_link.is_symlink() or tmp_link.exists():
                    tmp_link.unlink()
        _write_executable_shim(link, target, windows=is_windows)
    return shim_dir


_WINDOWS_ESSENTIAL_ENV_KEYS: frozenset[str] = frozenset(
    {
        "PATH",
        "SYSTEMROOT",
        "WINDIR",
        "USERPROFILE",
        "TEMP",
        "TMP",
        "COMSPEC",
        "PATHEXT",
        "LOCALAPPDATA",
        "APPDATA",
        "SYSTEMDRIVE",
        "PROGRAMDATA",
        "NUMBER_OF_PROCESSORS",
        "PROCESSOR_ARCHITECTURE",
        "OS",
        "NO_PROXY",
        "no_proxy",
    }
)
_UNIX_ESSENTIAL_ENV_KEYS: frozenset[str] = frozenset(
    {
        "PATH",
        "HOME",
        "USER",
        "LOGNAME",
        "LANG",
        "LC_ALL",
        "LC_CTYPE",
        "TZ",
        "TMPDIR",
        "XDG_RUNTIME_DIR",
        "SSL_CERT_FILE",
        "SSL_CERT_DIR",
        "NO_PROXY",
        "no_proxy",
    }
)


def build_minimal_role_env(
    base_env: Mapping[str, str],
    role_env: Mapping[str, str] | None = None,
    allow_keys: Sequence[str] = (),
    *,
    platform_name: str | None = None,
) -> dict[str, str]:
    """Build a minimal role-scoped environment cross-platform.

    Preserves OS-required runtime variables (including Windows SYSTEMROOT,
    USERPROFILE, TEMP) while stripping arbitrary ambient credentials.
    """
    is_win = (platform_name or os.name) in {"nt", "windows", "win32"}
    essentials = _WINDOWS_ESSENTIAL_ENV_KEYS if is_win else _UNIX_ESSENTIAL_ENV_KEYS
    allowed = set(essentials) | set(allow_keys)
    allowed_upper = {k.upper() for k in allowed} if is_win else set()
    out: dict[str, str] = {}
    for k, v in base_env.items():
        if k in allowed or (is_win and k.upper() in allowed_upper):
            out[k] = v
    if role_env:
        out.update(role_env)
    return out


def ensure_runtime_dirs(config: RuntimeConfig) -> None:
    for directory in (
        config.data_dir,
        config.cache_dir,
        config.tmp_dir,
        config.state_dir,
        config.beat_schedule.parent,
        config.runner_state_root,
        config.runner_package_root,
    ):
        if os.name == "nt" and not directory.exists():
            from yoao_inference_contract.os_primitives import ensure_private_dir

            ensure_private_dir(directory)
        else:
            directory.mkdir(parents=True, mode=0o700, exist_ok=True)
    materialize_tool_shims(config)


def deployer_cap_path(env: Mapping[str, str], config: RuntimeConfig | None) -> Path:
    from yoao_inference_contract.paths import YoaoPaths

    selected = env.get("YOAO_DEPLOYER_CAP_FILE", "").strip()
    if selected:
        return Path(selected).expanduser()
    if config is not None:
        return config.deployer_cap_file
    return YoaoPaths.default(env).deployer_cap_file


def bootstrap_runner_imports(script_file: Path) -> None:
    resolved_script = Path(script_file).resolve()
    script_dir = str(resolved_script.parent)
    if script_dir not in sys.path:
        sys.path.insert(0, script_dir)
    cfg = load_optional_runtime_config()
    if cfg is not None:
        for py_root in reversed(cfg.python_paths):
            text = str(py_root)
            if text not in sys.path:
                sys.path.insert(0, text)
        return
    if importlib.util.find_spec("app") is not None:
        return
    candidate = resolved_script.parent
    for _ in range(3):
        discovered = discover_python_paths(candidate)
        if discovered:
            for py_root in reversed(discovered):
                text = str(py_root)
                if text not in sys.path:
                    sys.path.insert(0, text)
            return
        if candidate.parent == candidate:
            break
        candidate = candidate.parent


def bootstrap_runner_runtime(
    script_file: Path,
    argv: Sequence[str] | None = None,
) -> tuple[RuntimeConfig | None, list[str] | None]:
    cfg_path, remaining = extract_config_arg(argv)
    cfg = load_runtime_config(cfg_path) if cfg_path else None
    if cfg is not None:
        ensure_runtime_dirs(cfg)
        for py_root in reversed(cfg.python_paths):
            if str(py_root) not in sys.path:
                sys.path.insert(0, str(py_root))
    else:
        bootstrap_runner_imports(script_file)
    manifest = load_runtime_manifest(cfg)
    scoped = manifest.build_manifest_service_env(
        "plugin-deployer", os.environ, runtime_config=cfg
    )
    for key in os.environ.keys() - scoped.keys():
        del os.environ[key]
    os.environ.update(scoped)
    if cfg is not None:
        verify_pub = cfg.secrets_dir / "gpu_lifecycle_verify_public_keys.json"
        if verify_pub.is_file():
            os.environ.setdefault(
                "GPU_LIFECYCLE_VERIFY_PUBLIC_KEYS_FILE", str(verify_pub)
            )
    return cfg, remaining


def port_is_free(host: str, port: int) -> bool:
    family = socket.AF_INET6 if ":" in host else socket.AF_INET
    with socket.socket(family, socket.SOCK_STREAM) as sock:
        sock.setsockopt(socket.SOL_SOCKET, socket.SO_REUSEADDR, 1)
        try:
            sock.bind((host, port))
        except OSError:
            return False
    return True


def allocate_port(host: str, taken: set[int]) -> int:
    rng = random.SystemRandom()
    for _ in range(64):
        candidate = rng.randint(20000, 31999)
        if candidate not in taken and port_is_free(host, candidate):
            return candidate
    family = socket.AF_INET6 if ":" in host else socket.AF_INET
    for _ in range(32):
        with socket.socket(family, socket.SOCK_STREAM) as sock:
            sock.bind((host, 0))
            port = int(sock.getsockname()[1])
        if port not in taken:
            return port
    raise RuntimeConfigError(f"Could not allocate a free port on {host}")


def _tool(explicit: Path | str | None, existing: Path | None, name: str) -> Path | None:
    if explicit:
        return Path(explicit).expanduser().absolute()
    if existing is not None:
        return existing
    found = shutil.which(name)
    return Path(found).absolute() if found else None


def configure_runtime(
    *,
    path: Path,
    program_dir: Path | None = None,
    data_dir: Path | None = None,
    cache_dir: Path | None = None,
    tmp_dir: Path | None = None,
    env_file: Path | None = None,
    python: Path | None = None,
    uv: Path | None = None,
    ffmpeg: Path | None = None,
    ffprobe: Path | None = None,
    bind_host: str | None = None,
    ports: Mapping[str, int] | None = None,
    runner_allowed_ports: str | None = None,
    services: tuple[str, ...] | None = None,
    dependencies: ServiceDependencies | None = None,
    python_paths: tuple[Path, ...] | None = None,
    compact: bool | None = None,
    managed_infra: ManagedInfraConfig | None = None,
) -> RuntimeConfig:
    path = Path(path).expanduser().absolute()
    existing = load_runtime_config(path) if path.is_file() else None

    def pick(value: Path | None, field_name: str) -> Path:
        if value is not None:
            return Path(value).expanduser().absolute()
        if existing is not None:
            return getattr(existing, field_name)
        raise RuntimeConfigError(
            f"--{field_name.replace('_', '-')} is required for a new runtime config"
        )

    resolved_prog = pick(program_dir, "program_dir")
    resolved_data = pick(data_dir, "data_dir")
    resolved_python = pick(python, "python")
    host = bind_host or (existing.bind_host if existing else "127.0.0.1")
    selected = (
        services
        if services is not None
        else (existing.services if existing else DEFAULT_SERVICES)
    )
    requested = dict(ports or {})
    previous = dict(existing.ports) if existing and existing.bind_host == host else {}
    required_port_services = ("api", *(s for s in selected if s in STANDALONE_SERVICES))
    allocated: dict[str, int] = {}
    for name in required_port_services:
        if name in requested:
            allocated[name] = requested[name]
        elif name in previous:
            allocated[name] = previous[name]
    for name in required_port_services:
        if name not in allocated:
            allocated[name] = allocate_port(host, set(allocated.values()))

    resolved_deps = (
        dependencies
        if dependencies is not None
        else (existing.dependencies if existing else ServiceDependencies())
    )
    resolved_py_paths = (
        tuple(Path(p).expanduser().absolute() for p in python_paths)
        if python_paths is not None
        else (
            existing.python_paths
            if existing and program_dir is None
            else discover_python_paths(resolved_prog, resolved_python)
        )
    )
    config = RuntimeConfig(
        path=path,
        program_dir=resolved_prog,
        data_dir=resolved_data,
        cache_dir=pick(cache_dir, "cache_dir"),
        tmp_dir=pick(tmp_dir, "tmp_dir"),
        env_file=(
            Path(env_file).expanduser().absolute()
            if env_file
            else (existing.env_file if existing else resolved_data / "yoao.env")
        ),
        python=resolved_python,
        uv=_tool(uv, existing.uv if existing else None, "uv"),
        ffmpeg=_tool(ffmpeg, existing.ffmpeg if existing else None, "ffmpeg"),
        ffprobe=_tool(ffprobe, existing.ffprobe if existing else None, "ffprobe"),
        bind_host=host,
        ports=allocated,
        services=tuple(selected),
        runner_allowed_ports=(
            runner_allowed_ports.strip()
            if runner_allowed_ports
            else (
                existing.runner_allowed_ports
                if existing
                else DEFAULT_RUNNER_ALLOWED_PORTS
            )
        ),
        dependencies=resolved_deps,
        python_paths=resolved_py_paths,
        compact=(
            compact
            if compact is not None
            else (existing.compact if existing else False)
        ),
        managed_infra=(
            managed_infra
            if managed_infra is not None
            else (existing.managed_infra if existing else ManagedInfraConfig())
        ),
    )
    write_runtime_config(config)
    return load_runtime_config(path)


def with_ports(config: RuntimeConfig, ports: Mapping[str, int]) -> RuntimeConfig:
    updated = replace(config, ports={**config.ports, **ports})
    write_runtime_config(updated)
    return load_runtime_config(config.path)


def load_runtime_manifest(
    config: RuntimeConfig | None = None,
    *,
    program_dir: Path | None = None,
) -> ModuleType:
    manifest_path: Path | None = None
    if config is not None:
        manifest_path = config.resolve_manifest_path()
    elif program_dir is not None:
        manifest_path = _find_in_tree(
            program_dir.expanduser().resolve(),
            ("app", "assembly", "runtime_manifest.py"),
        )
    if manifest_path is not None:
        module_name = "yoao_runtime_manifest"
        loaded = sys.modules.get(module_name)
        if loaded is not None and getattr(loaded, "__file__", None) == str(
            manifest_path
        ):
            return loaded
        spec = importlib.util.spec_from_file_location(module_name, manifest_path)
        if spec is None or spec.loader is None:
            raise RuntimeConfigError(
                f"Runtime manifest not loadable at {manifest_path}"
            )
        module = importlib.util.module_from_spec(spec)
        sys.modules[module_name] = module
        prev_dwb = sys.dont_write_bytecode
        sys.dont_write_bytecode = True
        try:
            spec.loader.exec_module(module)
        finally:
            sys.dont_write_bytecode = prev_dwb
        return module
    try:
        return importlib.import_module("app.assembly.runtime_manifest")
    except ModuleNotFoundError as exc:
        raise RuntimeConfigError(
            "app.assembly.runtime_manifest is not importable; pass a RuntimeConfig with program_dir or install the API package"
        ) from exc


def render_unit_template(
    config: RuntimeConfig,
    template_name: str,
    extra: Mapping[str, str] | None = None,
) -> str:
    template_dir = config.resolve_systemd_template_dir()
    text = (template_dir / template_name).read_text(encoding="utf-8")
    replacements = {
        "@PROGRAM_DIR@": str(config.program_dir),
        "@DATA_DIR@": str(config.data_dir),
        "@PYTHON_BIN@": str(config.python),
        "@OPS_DIR@": str(config.ops_dir),
        "@HOST_SCRIPT@": str(config.resolve_host_script()),
        "@RUNNER_SCRIPT@": str(config.resolve_runner_script()),
        "@RUNTIME_CONFIG@": str(config.path),
        "@ENV_FILE@": str(config.env_file),
        **(extra or {}),
    }
    for token, value in replacements.items():
        text = text.replace(token, value)
    leftover = sorted(set(_TEMPLATE_TOKEN_RE.findall(text)))
    if leftover:
        raise RuntimeConfigError(
            f"Unit template {template_name} has unresolved tokens: {', '.join(leftover)}"
        )
    return text
