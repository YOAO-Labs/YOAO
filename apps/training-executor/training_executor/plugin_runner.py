"""Dual-mode plugin job runners for isolated containers and local process groups."""

from __future__ import annotations

from collections.abc import Mapping, Sequence
import hashlib
import json
import math
import os
from pathlib import Path
import re
from yoao.contracts.inference.os_primitives import (
    apply_posix_rlimit,
    current_uid_gid_spec,
    terminate_process_group,
)
import shutil
import signal
import stat
import subprocess
import threading
import time
from typing import Any, Protocol, runtime_checkable

import psutil
from yoao.contracts.training.observability import InputMismatchError
from yoao.container_runtime import (
    ContainerInspection,
    ContainerMount,
    ContainerRuntimePort,
    DetachedContainerSpec,
    LocalDockerRuntime,
    OneShotContainerSpec,
)
from yoao.errors import SDKError
from yoao.contracts.plugin.manifest import validate_oci_digest_reference

_EXECUTABLE_NAME = re.compile(r"^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,127}$")
_SHELL_EXECUTABLES = frozenset(
    {
        "sh",
        "bash",
        "dash",
        "ash",
        "zsh",
        "ksh",
        "fish",
        "csh",
        "tcsh",
        "cmd",
        "cmd.exe",
        "powershell",
        "pwsh",
        "env",
        "busybox",
        "toybox",
        "xargs",
        "sudo",
        "su",
        "doas",
        "nohup",
        "timeout",
        "setsid",
    }
)
_SAFE_PYTHON_FLAGS = frozenset({"-u", "-B", "-I", "-s", "-S", "-E", "-O", "-OO"})
_VALUE_PYTHON_FLAGS = frozenset({"-W", "-X"})
_FORBIDDEN_NODE_FLAGS = frozenset({"-e", "--eval", "-p", "--print"})
_SAFE_LOCAL_ENV_KEYS = (
    "PATH",
    "HOME",
    "TMPDIR",
    "LANG",
    "LC_ALL",
    "CUDA_VISIBLE_DEVICES",
)
_CPU_PREVIEW_ENV = (
    ("NVIDIA_VISIBLE_DEVICES", "void"),
    ("CUDA_VISIBLE_DEVICES", ""),
    ("OMP_NUM_THREADS", "1"),
    ("OPENBLAS_NUM_THREADS", "1"),
    ("MKL_NUM_THREADS", "1"),
    ("POLARS_MAX_THREADS", "1"),
    ("NUMEXPR_MAX_THREADS", "1"),
)

DEFAULT_MEMORY_MB = 4096
MIN_MEMORY_MB = 16
MAX_MEMORY_MB = 65536
DEFAULT_CPUS = 2.0
DEFAULT_PIDS_LIMIT = 256
MIN_PIDS_LIMIT = 16
MAX_PIDS_LIMIT = 4096
DEFAULT_SHM_SIZE_MB = 512
MIN_SHM_SIZE_MB = 16
MAX_SHM_SIZE_MB = 16384

PREVIEW_MEMORY_MB = 16384
PREVIEW_CPUS = 1.0
PREVIEW_PIDS_LIMIT = 128
PREVIEW_SHM_SIZE_MB = 256


class LeaseRetainedError(RuntimeError):
    """Raised when a managed job fails to confirm exit so its lease must remain held."""


class LocalPluginTrustError(InputMismatchError):
    """Raised when a local trainer artifact fails discovery, approval, or on-disk integrity checks."""


@runtime_checkable
class JobHandle(Protocol):
    pid: int | str
    stdout: Any

    @property
    def returncode(self) -> int | None: ...

    def poll(self) -> int | None: ...

    def wait(self, timeout: float | None = None) -> int: ...

    def is_alive(self) -> bool: ...

    def stop(self) -> None: ...


def live_group(pgid: int) -> list[int]:
    found: list[int] = []
    for process in psutil.process_iter(["pid", "status"]):
        try:
            if (
                process.info["status"] != psutil.STATUS_ZOMBIE
                and os.getpgid(process.pid) == pgid
            ):
                found.append(process.pid)
        except (ProcessLookupError, PermissionError, psutil.NoSuchProcess):
            continue
    return found


def stop_process_group(
    process: subprocess.Popen[Any],
    *,
    grace_seconds: tuple[float, float, float] = (10.0, 10.0, 10.0),
) -> None:
    pgid = process.pid
    signals = (
        signal.SIGINT,
        signal.SIGTERM,
        getattr(signal, "SIGKILL", signal.SIGTERM),
    )
    for sig, grace in zip(signals, grace_seconds, strict=True):
        if not live_group(pgid):
            process.wait()
            return
        terminate_process_group(pgid, pgid=pgid, sig=sig)
        deadline = time.monotonic() + grace
        while time.monotonic() < deadline:
            process.poll()
            if not live_group(pgid):
                process.wait()
                return
            time.sleep(0.05)
    if not live_group(pgid):
        process.wait()
        return
    raise LeaseRetainedError(
        "Training process group did not stop; lease must remain held"
    )


def validate_plugin_entrypoint(
    entrypoint: Sequence[str],
    *,
    allow_absolute_head: bool = True,
) -> tuple[str, ...]:
    if (
        isinstance(entrypoint, (str, bytes))
        or not isinstance(entrypoint, Sequence)
        or not 1 <= len(entrypoint) <= 64
    ):
        raise InputMismatchError("Plugin entrypoint must contain 1..64 arguments")
    items: list[str] = []
    for arg in entrypoint:
        if (
            not isinstance(arg, str)
            or not arg
            or not arg.strip()
            or any(ch in arg for ch in "\x00\r\n")
        ):
            raise InputMismatchError(
                "Plugin entrypoint arguments must be non-empty single-line strings"
            )
        items.append(arg)
    head = items[0]
    if os.path.isabs(head):
        if not allow_absolute_head:
            raise InputMismatchError(
                "Plugin entrypoint executable must not be an absolute path"
            )
        head_path = Path(head)
        if ".." in head_path.parts or not _EXECUTABLE_NAME.fullmatch(head_path.name):
            raise InputMismatchError("Plugin entrypoint executable path is invalid")
        head_name = head_path.name.lower()
    else:
        if _EXECUTABLE_NAME.fullmatch(head) is None:
            raise InputMismatchError("Plugin entrypoint executable is invalid")
        head_name = head.lower()
    if head_name in _SHELL_EXECUTABLES:
        raise InputMismatchError(
            "Plugin entrypoint must not invoke a shell or wrapper interpreter"
        )
    if head_name.startswith("python") or head_name.startswith("pypy"):
        args = items[1:]
        idx = 0
        while idx < len(args):
            arg = args[idx]
            if arg == "--" or not arg.startswith("-"):
                break
            if arg == "-m":
                if idx + 1 >= len(args) or args[idx + 1].startswith("-"):
                    raise InputMismatchError(
                        "Plugin entrypoint python -m requires a module name"
                    )
                break
            if arg in _VALUE_PYTHON_FLAGS:
                if idx + 1 >= len(args):
                    raise InputMismatchError(
                        f"Plugin entrypoint option {arg} requires a value"
                    )
                idx += 2
                continue
            if arg in _SAFE_PYTHON_FLAGS:
                idx += 1
                continue
            raise InputMismatchError(
                "Plugin entrypoint must not invoke python -c or unsupported interpreter options"
            )
    elif head_name in {"node", "nodejs"}:
        for arg in items[1:]:
            if arg == "--" or not arg.startswith("-"):
                break
            if arg.split("=", 1)[0] in _FORBIDDEN_NODE_FLAGS:
                raise InputMismatchError(
                    "Plugin entrypoint must not invoke inline node evaluation"
                )
    return tuple(items)


_TRAINER_MANIFEST_SCHEMA = "yoao-extension-manifest/v1"
_TRAINER_EXTENSION_POINT = "trainer"
_TRAINER_PROTOCOL_VERSION = "yoao-trainer/v1"
_LOCKFILE_CANDIDATES = (
    "uv.lock",
    "poetry.lock",
    "requirements.lock",
    "requirements.txt",
    "pyproject.toml",
)
_PACKAGE_DIGEST_SKIP_DIRS = frozenset(
    {".git", ".venv", "venv", "__pycache__", ".pytest_cache"}
)
_HEX64_RE = re.compile(r"^[0-9a-f]{64}$")
_UV_VALUE_FLAGS = frozenset(
    {
        "--directory",
        "--project",
        "--python",
        "-p",
        "--with",
        "--with-editable",
        "--with-requirements",
        "--group",
        "--only-group",
        "--no-group",
        "--extra",
        "--package",
        "--index-url",
        "--extra-index-url",
        "--cache-dir",
        "--config-file",
        "--env-file",
    }
)
_IDENTITY_COMPARE_FIELDS = (
    "plugin_id",
    "package_dir",
    "entrypoint",
    "manifest_sha256",
    "entrypoint_sha256",
    "lockfile_sha256",
    "package_digest",
)


def _sha256_file(path: Path) -> str:
    hasher = hashlib.sha256()
    with path.open("rb") as handle:
        while True:
            chunk = handle.read(65536)
            if not chunk:
                break
            hasher.update(chunk)
    return hasher.hexdigest()


def _validate_plugin_id(raw: Any) -> str:
    if (
        not isinstance(raw, str)
        or not raw.strip()
        or raw != raw.strip()
        or len(raw) > 128
        or any(ord(ch) < 0x20 or ord(ch) == 0x7F for ch in raw)
        or "/" in raw
        or "\\" in raw
        or ".." in raw
    ):
        raise LocalPluginTrustError("Local trainer plugin_id is invalid")
    return raw


def _normalize_hex64(
    raw: Any, field_name: str, *, allow_none: bool = False
) -> str | None:
    if raw is None:
        if allow_none:
            return None
        raise LocalPluginTrustError(f"Local trainer {field_name} is required")
    if not isinstance(raw, str):
        raise LocalPluginTrustError(
            f"Local trainer {field_name} must be a 64-hex sha256 string"
        )
    cleaned = raw.strip().lower()
    if _HEX64_RE.fullmatch(cleaned) is None:
        raise LocalPluginTrustError(
            f"Local trainer {field_name} must be a 64-hex sha256 string"
        )
    return cleaned


def _validate_entrypoint_paths(entrypoint: Sequence[str], package_dir: Path) -> None:
    for arg in entrypoint:
        if ".." in Path(arg).parts:
            raise LocalPluginTrustError(
                f"Local trainer entrypoint must not contain upward path traversal: {arg}"
            )
    if not package_dir.is_dir():
        raise LocalPluginTrustError(
            f"Local trainer package_dir does not exist: {package_dir}"
        )


def _resolve_module_file(module_name: str, package_dir: Path) -> Path | None:
    parts = module_name.split(".")
    if not parts or any(not part.isidentifier() for part in parts):
        raise LocalPluginTrustError(
            f"Local trainer python -m target is invalid: {module_name!r}"
        )
    candidates = (
        package_dir.joinpath(*parts).with_suffix(".py"),
        package_dir.joinpath(*parts, "__main__.py"),
        package_dir.joinpath(*parts, "__init__.py"),
        package_dir.joinpath("src", *parts).with_suffix(".py"),
        package_dir.joinpath("src", *parts, "__main__.py"),
        package_dir.joinpath("src", *parts, "__init__.py"),
    )
    for candidate in candidates:
        if candidate.is_symlink():
            raise LocalPluginTrustError(
                f"Local trainer entrypoint module must not be a symlink: {candidate}"
            )
        if candidate.is_file():
            resolved = candidate.resolve()
            if not resolved.is_relative_to(package_dir):
                raise LocalPluginTrustError(
                    f"Local trainer entrypoint module escapes package_dir: {candidate}"
                )
            return resolved
    return None


def _resolve_script_file(raw_path: str, package_dir: Path) -> Path | None:
    parsed = Path(raw_path)
    if ".." in parsed.parts:
        raise LocalPluginTrustError(
            f"Local trainer entrypoint path must not traverse upward: {raw_path}"
        )
    candidate = parsed if parsed.is_absolute() else (package_dir / parsed)
    if candidate.is_symlink():
        target = candidate.resolve()
        if (
            not parsed.is_absolute()
            or candidate.parent.resolve().is_relative_to(package_dir)
            or target.is_relative_to(package_dir)
        ):
            raise LocalPluginTrustError(
                f"Local trainer entrypoint script must not be a symlink: {candidate}"
            )
        return None
    if candidate.is_file():
        resolved = candidate.resolve()
        if resolved.is_relative_to(package_dir):
            return resolved
    return None


def _resolve_entrypoint_file(
    entrypoint: Sequence[str], package_dir: Path
) -> Path | None:
    if not entrypoint:
        return None
    head = entrypoint[0]
    head_name = Path(head).name.lower()
    if head_name == "uv":
        idx = 1
        while idx < len(entrypoint):
            arg = entrypoint[idx]
            if arg == "run":
                idx += 1
                break
            if arg in _UV_VALUE_FLAGS:
                idx += 2
                continue
            if arg.startswith("-"):
                idx += 1
                continue
            return None
        else:
            return None
        while idx < len(entrypoint):
            arg = entrypoint[idx]
            if arg == "--":
                idx += 1
                break
            if arg in _UV_VALUE_FLAGS:
                idx += 2
                continue
            if arg.startswith("-"):
                idx += 1
                continue
            break
        rest = entrypoint[idx:]
        if not rest:
            return None
        direct = _resolve_script_file(rest[0], package_dir)
        if direct is not None:
            return direct
        validate_plugin_entrypoint(rest, allow_absolute_head=True)
        return _resolve_entrypoint_file(rest, package_dir)
    if head_name.startswith("python") or head_name.startswith("pypy"):
        args = entrypoint[1:]
        idx = 0
        while idx < len(args):
            arg = args[idx]
            if arg == "-m":
                if idx + 1 >= len(args):
                    return None
                return _resolve_module_file(args[idx + 1], package_dir)
            if arg == "--":
                if idx + 1 < len(args):
                    return _resolve_script_file(args[idx + 1], package_dir)
                return None
            if arg in _VALUE_PYTHON_FLAGS:
                idx += 2
                continue
            if arg in _SAFE_PYTHON_FLAGS:
                idx += 1
                continue
            if arg.startswith("-"):
                return None
            return _resolve_script_file(arg, package_dir)
        return None
    if head_name in {"node", "nodejs"}:
        for arg in entrypoint[1:]:
            if arg == "--":
                continue
            if not arg.startswith("-"):
                return _resolve_script_file(arg, package_dir)
        return None
    return _resolve_script_file(head, package_dir)


def _canonical_entrypoint_fallback_sha256(
    entrypoint: Sequence[str], manifest_sha256: str
) -> str:
    payload = json.dumps(
        {"entrypoint": list(entrypoint), "manifest_sha256": manifest_sha256},
        sort_keys=True,
        separators=(",", ":"),
        ensure_ascii=False,
    ).encode("utf-8")
    return hashlib.sha256(payload).hexdigest()


def _detect_lockfile(package_dir: Path) -> tuple[str | None, str | None]:
    for candidate_name in _LOCKFILE_CANDIDATES:
        candidate = package_dir / candidate_name
        if candidate.is_symlink():
            raise LocalPluginTrustError(
                f"Local trainer lockfile must not be a symlink: {candidate}"
            )
        if candidate.is_file():
            resolved = candidate.resolve()
            if not resolved.is_relative_to(package_dir):
                raise LocalPluginTrustError(
                    f"Local trainer lockfile escapes package_dir: {candidate}"
                )
            return candidate_name, _sha256_file(resolved)
    return None, None


def _compute_package_digest(package_dir: Path) -> str:
    root_resolved = package_dir.resolve()
    file_entries: list[tuple[str, str]] = []
    for dirpath, dirnames, filenames in os.walk(
        root_resolved, topdown=True, followlinks=False
    ):
        kept_dirs: list[str] = []
        for dirname in sorted(dirnames):
            if dirname in _PACKAGE_DIGEST_SKIP_DIRS:
                continue
            full_dir = Path(dirpath) / dirname
            if full_dir.is_symlink():
                target = full_dir.resolve()
                if not target.is_relative_to(root_resolved):
                    raise LocalPluginTrustError(
                        f"Local trainer package contains symlink escaping package_dir: {full_dir}"
                    )
                continue
            kept_dirs.append(dirname)
        dirnames[:] = kept_dirs
        for filename in sorted(filenames):
            if filename.endswith(".pyc"):
                continue
            full_path = Path(dirpath) / filename
            if full_path.is_symlink():
                target = full_path.resolve()
                if not target.is_relative_to(root_resolved):
                    raise LocalPluginTrustError(
                        f"Local trainer package contains symlink escaping package_dir: {full_path}"
                    )
                continue
            st = full_path.lstat()
            if not stat.S_ISREG(st.st_mode):
                continue
            rel_posix = full_path.relative_to(root_resolved).as_posix()
            file_entries.append((rel_posix, _sha256_file(full_path)))
    file_entries.sort(key=lambda item: item[0])
    hasher = hashlib.sha256()
    for rel_posix, file_sha in file_entries:
        hasher.update(rel_posix.encode("utf-8"))
        hasher.update(b"\x00")
        hasher.update(file_sha.encode("ascii"))
        hasher.update(b"\n")
    return hasher.hexdigest()


def inspect_local_trainer_package(
    package_dir: Path,
    *,
    node_id: str | None = None,
    resource_id: str | None = None,
) -> dict[str, Any]:
    raw_dir = Path(package_dir)
    if raw_dir.is_symlink():
        raise LocalPluginTrustError(
            f"Local trainer package_dir must not be a symlink: {raw_dir}"
        )
    if not raw_dir.is_dir():
        raise LocalPluginTrustError(
            f"Local trainer package_dir does not exist: {raw_dir}"
        )
    resolved_dir = raw_dir.resolve()
    manifest_path = resolved_dir / "manifest.json"
    if manifest_path.is_symlink():
        raise LocalPluginTrustError(
            f"Local trainer manifest.json must not be a symlink: {manifest_path}"
        )
    if not manifest_path.is_file():
        raise LocalPluginTrustError(
            f"Local trainer manifest.json is missing: {manifest_path}"
        )
    if not manifest_path.resolve().is_relative_to(resolved_dir):
        raise LocalPluginTrustError(
            f"Local trainer manifest.json escapes package_dir: {manifest_path}"
        )
    if manifest_path.stat().st_size > 1024 * 1024:
        raise LocalPluginTrustError(
            f"Local trainer manifest.json exceeds size bound: {manifest_path}"
        )
    raw_manifest_bytes = manifest_path.read_bytes()
    manifest_sha256 = hashlib.sha256(raw_manifest_bytes).hexdigest()
    try:
        manifest = json.loads(raw_manifest_bytes.decode("utf-8"))
    except (UnicodeDecodeError, ValueError) as exc:
        raise LocalPluginTrustError(
            f"Local trainer manifest.json is not valid JSON: {manifest_path}"
        ) from exc
    if not isinstance(manifest, dict):
        raise LocalPluginTrustError("Local trainer manifest.json must be a JSON object")
    if (
        manifest.get("manifest_schema") != _TRAINER_MANIFEST_SCHEMA
        or manifest.get("extension_point") != _TRAINER_EXTENSION_POINT
        or manifest.get("protocol_version") != _TRAINER_PROTOCOL_VERSION
    ):
        raise LocalPluginTrustError(
            "Local trainer manifest.json does not match yoao-extension-manifest/v1 trainer yoao-trainer/v1"
        )
    plugin_id = _validate_plugin_id(manifest.get("plugin_id"))
    raw_version = manifest.get("version")
    if not isinstance(raw_version, str) or not raw_version.strip():
        raise LocalPluginTrustError(
            f"Local trainer {plugin_id!r} manifest is missing version"
        )
    version = raw_version.strip()
    raw_display = manifest.get("display_name")
    display_name = (
        raw_display.strip()
        if isinstance(raw_display, str) and raw_display.strip()
        else plugin_id
    )
    raw_entrypoint = manifest.get("entrypoint")
    if raw_entrypoint is None:
        raise LocalPluginTrustError(
            f"Local trainer {plugin_id!r} manifest is missing entrypoint"
        )
    try:
        validated_entrypoint = validate_plugin_entrypoint(
            raw_entrypoint, allow_absolute_head=True
        )
    except InputMismatchError as exc:
        raise LocalPluginTrustError(str(exc)) from exc
    _validate_entrypoint_paths(validated_entrypoint, resolved_dir)
    raw_resource = manifest.get("resource")
    if raw_resource is None:
        resource_cfg: dict[str, Any] = {}
    elif isinstance(raw_resource, Mapping):
        resource_cfg = dict(raw_resource)
    else:
        raise LocalPluginTrustError(
            f"Local trainer {plugin_id!r} manifest resource must be an object"
        )
    resolved_ep_file = _resolve_entrypoint_file(validated_entrypoint, resolved_dir)
    if resolved_ep_file is not None:
        entrypoint_file: str | None = resolved_ep_file.relative_to(
            resolved_dir
        ).as_posix()
        entrypoint_sha256 = _sha256_file(resolved_ep_file)
    else:
        entrypoint_file = None
        entrypoint_sha256 = _canonical_entrypoint_fallback_sha256(
            validated_entrypoint, manifest_sha256
        )
    lockfile, lockfile_sha256 = _detect_lockfile(resolved_dir)
    package_digest = _compute_package_digest(resolved_dir)
    return {
        "plugin_id": plugin_id,
        "version": version,
        "display_name": display_name,
        "node_id": node_id,
        "resource_id": resource_id,
        "package_dir": str(resolved_dir),
        "entrypoint": list(validated_entrypoint),
        "entrypoint_file": entrypoint_file,
        "entrypoint_sha256": entrypoint_sha256,
        "lockfile": lockfile,
        "lockfile_sha256": lockfile_sha256,
        "manifest_sha256": manifest_sha256,
        "package_digest": package_digest,
        "resource": resource_cfg,
    }


def resolve_local_plugin_roots(
    roots: Sequence[Path] | None = None,
    *,
    env: Mapping[str, str] | None = None,
) -> list[Path]:
    candidates: list[Path] = []
    if roots is not None:
        for item in roots:
            candidates.append(Path(item))
    else:
        source = os.environ if env is None else env
        raw_roots = source.get("TRAINING_LOCAL_PLUGIN_ROOTS", "").strip()
        if raw_roots:
            for part in raw_roots.split(os.pathsep):
                cleaned = part.strip()
                if cleaned:
                    candidates.append(Path(cleaned).expanduser())
        yoao_data_dir = source.get("YOAO_DATA_DIR", "").strip()
        if yoao_data_dir:
            candidates.append(Path(yoao_data_dir).expanduser() / "trainer-plugins")
        xdg_data_home = source.get("XDG_DATA_HOME", "").strip()
        if xdg_data_home:
            candidates.append(
                Path(xdg_data_home).expanduser() / "yoao" / "trainer-plugins"
            )
        else:
            home_raw = source.get("HOME", "").strip()
            home_path = Path(home_raw) if home_raw else Path.home()
            candidates.append(
                home_path / ".local" / "share" / "yoao" / "trainer-plugins"
            )
    deduped: list[Path] = []
    seen: set[str] = set()
    for candidate in candidates:
        key = os.path.normpath(str(candidate))
        if key not in seen:
            seen.add(key)
            deduped.append(candidate)
    return deduped


def discover_local_trainer_plugins(
    roots: Sequence[Path] | None = None,
    *,
    node_id: str | None = None,
    resource_id: str | None = None,
    env: Mapping[str, str] | None = None,
) -> list[dict[str, Any]]:
    discovered: list[dict[str, Any]] = []
    seen_plugin_ids: set[str] = set()
    for root in resolve_local_plugin_roots(roots, env=env):
        if root.is_symlink() or not root.is_dir():
            continue
        root_resolved = root.resolve()
        try:
            children = sorted(root_resolved.iterdir(), key=lambda p: p.name)
        except OSError:
            continue
        for child in children:
            if child.is_symlink() or not child.is_dir():
                continue
            try:
                child_resolved = child.resolve()
                child_resolved.relative_to(root_resolved)
            except (OSError, ValueError):
                continue
            manifest_path = child_resolved / "manifest.json"
            if manifest_path.is_symlink() or not manifest_path.is_file():
                continue
            try:
                descriptor = inspect_local_trainer_package(
                    child_resolved, node_id=node_id, resource_id=resource_id
                )
            except (LocalPluginTrustError, InputMismatchError, OSError, ValueError):
                continue
            plugin_id = descriptor["plugin_id"]
            if plugin_id in seen_plugin_ids:
                continue
            seen_plugin_ids.add(plugin_id)
            discovered.append(descriptor)
    return discovered


def index_approved_local_plugins(raw_approved: Any) -> dict[str, dict[str, Any]]:
    indexed: dict[str, dict[str, Any]] = {}
    if isinstance(raw_approved, Mapping):
        items: Sequence[Any] = list(raw_approved.values())
    elif isinstance(raw_approved, Sequence) and not isinstance(
        raw_approved, (str, bytes)
    ):
        items = raw_approved
    else:
        return indexed
    for item in items:
        if not isinstance(item, Mapping):
            continue
        raw_pid = item.get("plugin_id")
        nested = item.get("approved_artifact")
        if isinstance(nested, Mapping):
            entry = dict(nested)
            if not isinstance(raw_pid, str) or not raw_pid.strip():
                raw_pid = entry.get("plugin_id")
            if isinstance(raw_pid, str) and raw_pid.strip():
                entry.setdefault("plugin_id", raw_pid.strip())
        else:
            entry = dict(item)
        if not isinstance(raw_pid, str) or not raw_pid.strip():
            continue
        indexed[raw_pid.strip()] = entry
    return indexed


def _identities_match(left: Mapping[str, Any], right: Mapping[str, Any]) -> bool:
    for field in _IDENTITY_COMPARE_FIELDS:
        if left.get(field) != right.get(field):
            return False
    return True


def resolve_approved_local_identity(
    plugin_id: str,
    *,
    synced_approved: Mapping[str, Mapping[str, Any]],
    claim_approved_artifact: Mapping[str, Any] | None = None,
    has_synced_approved: bool = False,
) -> dict[str, Any]:
    cleaned_id = _validate_plugin_id(plugin_id)
    synced = synced_approved.get(cleaned_id)
    if has_synced_approved:
        if not isinstance(synced, Mapping):
            raise LocalPluginTrustError(
                f"Local plugin {cleaned_id!r} is not in approved_local_plugins"
            )
        if claim_approved_artifact is not None:
            if not isinstance(claim_approved_artifact, Mapping):
                raise LocalPluginTrustError(
                    f"Local plugin {cleaned_id!r} claim approved_artifact must be a mapping"
                )
            if not _identities_match(synced, claim_approved_artifact):
                raise LocalPluginTrustError(
                    f"Local plugin {cleaned_id!r} claim approved_artifact disagrees with synced approval"
                )
        return dict(synced)
    if isinstance(synced, Mapping):
        if claim_approved_artifact is not None and not _identities_match(
            synced, claim_approved_artifact
        ):
            raise LocalPluginTrustError(
                f"Local plugin {cleaned_id!r} claim approved_artifact disagrees with approved_local_plugins"
            )
        return dict(synced)
    if isinstance(claim_approved_artifact, Mapping):
        if claim_approved_artifact.get("plugin_id") != cleaned_id:
            raise LocalPluginTrustError(
                f"Local plugin {cleaned_id!r} does not match claim approved_artifact plugin_id"
            )
        return dict(claim_approved_artifact)
    raise LocalPluginTrustError(
        f"Local plugin {cleaned_id!r} has no approved artifact identity"
    )


def _select_approved_identity(
    plugin_id: str, approved_identity: Mapping[str, Any]
) -> Mapping[str, Any]:
    cleaned_id = _validate_plugin_id(plugin_id)
    if "plugin_id" in approved_identity and "package_digest" in approved_identity:
        if approved_identity.get("plugin_id") != cleaned_id:
            raise LocalPluginTrustError(
                f"Approved identity plugin_id {approved_identity.get('plugin_id')!r} does not match {cleaned_id!r}"
            )
        return approved_identity
    entry = approved_identity.get(cleaned_id)
    if not isinstance(entry, Mapping):
        raise LocalPluginTrustError(
            f"Local plugin {cleaned_id!r} is not approved for execution"
        )
    return entry


def verify_local_trainer_artifact(
    expected_identity: Mapping[str, Any],
    *,
    discovered: Sequence[Mapping[str, Any]] | None = None,
    roots: Sequence[Path] | None = None,
) -> dict[str, Any]:
    if not isinstance(expected_identity, Mapping):
        raise LocalPluginTrustError("Expected local trainer identity must be a mapping")
    expected_plugin_id = _validate_plugin_id(expected_identity.get("plugin_id"))
    raw_pkg_dir = expected_identity.get("package_dir")
    if not isinstance(raw_pkg_dir, str) or not raw_pkg_dir.strip():
        raise LocalPluginTrustError(
            f"Local trainer {expected_plugin_id!r} expected identity is missing package_dir"
        )
    expected_pkg_dir = raw_pkg_dir.strip()
    pkg_path = Path(expected_pkg_dir)
    if not pkg_path.is_absolute():
        raise LocalPluginTrustError(
            f"Local trainer {expected_plugin_id!r} package_dir must be an absolute path"
        )
    if pkg_path.is_symlink():
        raise LocalPluginTrustError(
            f"Local trainer {expected_plugin_id!r} package_dir must not be a symlink"
        )
    if not pkg_path.is_dir():
        raise LocalPluginTrustError(
            f"Local trainer {expected_plugin_id!r} package_dir does not exist: {pkg_path}"
        )
    resolved_dir = pkg_path.resolve()
    if str(resolved_dir) != expected_pkg_dir:
        raise LocalPluginTrustError(
            f"Local trainer {expected_plugin_id!r} package_dir resolved path mismatch: "
            f"expected {expected_pkg_dir!r}, got {str(resolved_dir)!r}"
        )
    if roots is not None:
        in_roots = False
        for root in roots:
            if root.is_symlink() or not root.is_dir():
                continue
            root_resolved = root.resolve()
            if resolved_dir != root_resolved and resolved_dir.is_relative_to(
                root_resolved
            ):
                in_roots = True
                break
        if not in_roots:
            raise LocalPluginTrustError(
                f"Local trainer {expected_plugin_id!r} package_dir is outside allowed discovery roots"
            )
    if discovered is not None:
        matched_discovered = any(
            isinstance(item, Mapping)
            and item.get("plugin_id") == expected_plugin_id
            and item.get("package_dir") == expected_pkg_dir
            for item in discovered
        )
        if not matched_discovered:
            raise LocalPluginTrustError(
                f"Local trainer {expected_plugin_id!r} does not match any live discovered artifact"
            )
    raw_expected_ep = expected_identity.get("entrypoint")
    if raw_expected_ep is None:
        raise LocalPluginTrustError(
            f"Local trainer {expected_plugin_id!r} expected identity is missing entrypoint"
        )
    try:
        expected_entrypoint = list(
            validate_plugin_entrypoint(raw_expected_ep, allow_absolute_head=True)
        )
    except InputMismatchError as exc:
        raise LocalPluginTrustError(str(exc)) from exc
    expected_manifest_sha = _normalize_hex64(
        expected_identity.get("manifest_sha256"), "manifest_sha256"
    )
    expected_entrypoint_sha = _normalize_hex64(
        expected_identity.get("entrypoint_sha256"), "entrypoint_sha256"
    )
    expected_lockfile_sha = _normalize_hex64(
        expected_identity.get("lockfile_sha256"), "lockfile_sha256", allow_none=True
    )
    expected_package_digest = _normalize_hex64(
        expected_identity.get("package_digest"), "package_digest"
    )

    actual = inspect_local_trainer_package(
        resolved_dir,
        node_id=expected_identity.get("node_id"),
        resource_id=expected_identity.get("resource_id"),
    )
    if actual["plugin_id"] != expected_plugin_id:
        raise LocalPluginTrustError(
            f"Local trainer plugin_id mismatch on disk: expected {expected_plugin_id!r}, got {actual['plugin_id']!r}"
        )
    if actual["package_dir"] != expected_pkg_dir:
        raise LocalPluginTrustError(
            f"Local trainer {expected_plugin_id!r} package_dir mismatch on disk"
        )
    if actual["entrypoint"] != expected_entrypoint:
        raise LocalPluginTrustError(
            f"Local trainer {expected_plugin_id!r} entrypoint mismatch on disk"
        )
    if actual["manifest_sha256"] != expected_manifest_sha:
        raise LocalPluginTrustError(
            f"Local trainer {expected_plugin_id!r} manifest_sha256 mismatch on disk"
        )
    if actual["entrypoint_sha256"] != expected_entrypoint_sha:
        raise LocalPluginTrustError(
            f"Local trainer {expected_plugin_id!r} entrypoint_sha256 mismatch on disk"
        )
    if actual["lockfile_sha256"] != expected_lockfile_sha:
        raise LocalPluginTrustError(
            f"Local trainer {expected_plugin_id!r} lockfile_sha256 mismatch on disk"
        )
    if actual["package_digest"] != expected_package_digest:
        raise LocalPluginTrustError(
            f"Local trainer {expected_plugin_id!r} package_digest mismatch on disk"
        )
    if "entrypoint_file" in expected_identity and actual[
        "entrypoint_file"
    ] != expected_identity.get("entrypoint_file"):
        raise LocalPluginTrustError(
            f"Local trainer {expected_plugin_id!r} entrypoint_file mismatch on disk"
        )
    if "lockfile" in expected_identity and actual["lockfile"] != expected_identity.get(
        "lockfile"
    ):
        raise LocalPluginTrustError(
            f"Local trainer {expected_plugin_id!r} lockfile mismatch on disk"
        )
    return actual


def resolve_local_plugin_entrypoint(
    plugin_id: str,
    approved_identity: Mapping[str, Any],
    *,
    requested_entrypoint: Sequence[str] | None = None,
    roots: Sequence[Path] | None = None,
) -> tuple[str, ...]:
    identity = _select_approved_identity(plugin_id, approved_identity)
    verified = verify_local_trainer_artifact(identity, roots=roots)
    allowed = validate_plugin_entrypoint(
        verified["entrypoint"], allow_absolute_head=True
    )
    if requested_entrypoint is not None:
        requested = validate_plugin_entrypoint(
            requested_entrypoint, allow_absolute_head=True
        )
        if requested != allowed:
            raise LocalPluginTrustError(
                f"Local plugin {plugin_id!r} entrypoint differs from verified artifact identity"
            )
    return allowed


def resolve_local_plugin_package_dir(
    plugin_id: str,
    approved_identity: Mapping[str, Any],
    *,
    requested_package_dir: str | Path | None = None,
    roots: Sequence[Path] | None = None,
) -> Path:
    identity = _select_approved_identity(plugin_id, approved_identity)
    verified = verify_local_trainer_artifact(identity, roots=roots)
    allowed_dir = Path(verified["package_dir"])
    if requested_package_dir is not None and str(requested_package_dir).strip():
        req_raw = Path(str(requested_package_dir).strip())
        if req_raw.is_symlink():
            raise LocalPluginTrustError(
                f"Requested local plugin {plugin_id!r} package_dir must not be a symlink"
            )
        req_resolved = req_raw.resolve()
        if req_resolved != allowed_dir:
            raise LocalPluginTrustError(
                f"Local plugin {plugin_id!r} package_dir differs from verified artifact identity"
            )
    return allowed_dir


_REMOTE_DOCKER_HOST_PREFIXES = ("tcp://", "ssh://", "http://", "https://")


def resolve_container_runtime(
    env: Mapping[str, str] | None = None,
) -> ContainerRuntimePort | None:
    source = os.environ if env is None else env
    raw = source.get("TRAINING_CONTAINER_RUNTIME")
    cleaned = raw.strip() if raw is not None else ""
    if cleaned.lower() == "none":
        return None
    docker_host = source.get("DOCKER_HOST", "").strip().lower()
    if any(docker_host.startswith(prefix) for prefix in _REMOTE_DOCKER_HOST_PREFIXES):
        raise InputMismatchError(
            "Remote DOCKER_HOST is forbidden for host training container mounts"
        )
    if not cleaned:
        return (
            LocalDockerRuntime(executable="docker") if shutil.which("docker") else None
        )
    return LocalDockerRuntime(executable=cleaned)


_FORBIDDEN_CHILD_ENV_PREFIXES = (
    "SECRET_KEY",
    "DATABASE_URL",
    "YOAO_MASTER_KEY",
    "YOAO_SCHEDULE_CAP_FILE",
    "YOAO_CHANNEL_CAP_FILE",
    "YOAO_DEPLOYER_CAP_FILE",
    "YOAO_INFERENCE_KEY_FILE",
    "YOAO_NOTIFICATION_KEY_FILE",
    "TRAINING_EXECUTOR_TOKEN",
    "YOAO_NODE_",
    "YOAO_API_KEY",
    "AWS_SECRET_",
    "S3_ACCESS_KEY",
    "S3_SECRET_KEY",
    "RUSTFS_",
    "MINIO_ROOT_",
)


def scrubbed_local_env(
    *,
    requires_gpu: bool,
    gpu_uuid: str | None = None,
    device_kind: str | None = None,
    extra: Mapping[str, str] | None = None,
    base_env: Mapping[str, str] | None = None,
) -> dict[str, str]:
    source = os.environ if base_env is None else base_env
    env = {key: source[key] for key in _SAFE_LOCAL_ENV_KEYS if key in source}
    normalized_kind = (device_kind or "").strip().lower()
    if normalized_kind == "mps":
        env["CUDA_VISIBLE_DEVICES"] = ""
        env["NVIDIA_VISIBLE_DEVICES"] = "void"
        env["YOAO_TRAINING_DEVICE"] = "mps"
        env["PYTORCH_ENABLE_MPS_FALLBACK"] = "0"
    elif requires_gpu:
        if gpu_uuid:
            env["CUDA_VISIBLE_DEVICES"] = gpu_uuid
        env["YOAO_TRAINING_DEVICE"] = "cuda"
    else:
        env["CUDA_VISIBLE_DEVICES"] = ""
        env["NVIDIA_VISIBLE_DEVICES"] = "void"
        env["YOAO_TRAINING_DEVICE"] = "cpu"
    if extra:
        for key, value in extra.items():
            upper = key.upper()
            if any(
                upper.startswith(prefix) for prefix in _FORBIDDEN_CHILD_ENV_PREFIXES
            ):
                continue
            env[key] = value
    return env


def trainer_container_name(resource_id: str, attempt_id: str) -> str:
    digest = hashlib.sha256(f"{resource_id}:{attempt_id}".encode()).hexdigest()[:16]
    return f"yoao-trainer-{digest}"


def trainer_container_labels(
    *,
    resource_id: str,
    attempt_id: str,
    run_id: str,
    plugin_id: str,
) -> dict[str, str]:
    return {
        "yoao.trainer.managed": "true",
        "yoao.trainer.gpu_resource_id": resource_id,
        "yoao.trainer.attempt_id": attempt_id,
        "yoao.trainer.run_id": run_id,
        "yoao.trainer.plugin_id": plugin_id,
    }


def preview_container_name(resource_id: str, preview_id: str) -> str:
    digest = hashlib.sha256(f"{resource_id}:{preview_id}".encode()).hexdigest()[:16]
    return f"yoao-trainer-preview-{digest}"


def preview_container_labels(
    *,
    resource_id: str,
    preview_id: str,
    plugin_id: str,
) -> dict[str, str]:
    return {
        "yoao.trainer.managed": "true",
        "yoao.trainer.preview": "true",
        "yoao.trainer.gpu_resource_id": resource_id,
        "yoao.trainer.preview_id": preview_id,
        "yoao.trainer.plugin_id": plugin_id,
    }


def _bounded_memory_mb(resource: Mapping[str, Any] | None) -> int:
    raw = (
        DEFAULT_MEMORY_MB
        if not resource
        else resource.get("memory_mb", DEFAULT_MEMORY_MB)
    )
    if type(raw) is not int or not MIN_MEMORY_MB <= raw <= MAX_MEMORY_MB:
        raise InputMismatchError(
            "Plugin container memory_mb must be an integer in 16..65536"
        )
    return raw


def _bounded_cpus(resource: Mapping[str, Any] | None) -> float:
    raw = DEFAULT_CPUS if not resource else resource.get("cpus", DEFAULT_CPUS)
    if (
        isinstance(raw, bool)
        or not isinstance(raw, (int, float))
        or not math.isfinite(raw)
        or not 0 < float(raw) <= 256
    ):
        raise InputMismatchError("Plugin container cpus must be finite in (0, 256]")
    return float(raw)


def _bounded_positive_int(
    resource: Mapping[str, Any] | None,
    key: str,
    default: int,
    *,
    minimum: int = 1,
    maximum: int,
) -> int:
    raw = default if not resource else resource.get(key, default)
    if type(raw) is not int or not (minimum <= raw <= maximum):
        raise InputMismatchError(
            f"Plugin container {key} must be an integer in {minimum}..{maximum}"
        )
    return raw


def _current_uid_gid() -> str:
    return current_uid_gid_spec() or "1000:1000"


def build_train_container_spec(
    *,
    resource_id: str,
    attempt_id: str,
    run_id: str,
    plugin_id: str,
    image: str,
    entrypoint: Sequence[str],
    input_dir: Path,
    output_dir: Path,
    models_dir: Path | None = None,
    resource: Mapping[str, Any] | None = None,
    requires_gpu: bool = True,
    slot_gpu_uuid: str | None = None,
    device_kind: str | None = None,
) -> DetachedContainerSpec:
    if (device_kind or "").strip().lower() == "mps":
        raise InputMismatchError(
            "Apple Silicon MPS is only supported in local_process mode, not container mode"
        )
    try:
        validate_oci_digest_reference(image)
    except ValueError as exc:
        raise InputMismatchError(
            "Plugin container image must be pinned to a sha256 digest"
        ) from exc
    validated_entrypoint = validate_plugin_entrypoint(
        entrypoint, allow_absolute_head=True
    )
    if requires_gpu and not slot_gpu_uuid:
        raise InputMismatchError(
            "Plugin requires a GPU slot but executor has no physical GPU"
        )
    mounts = [
        ContainerMount(input_dir.resolve(), "/work/input", readonly=True),
        ContainerMount(output_dir.resolve(), "/work/output", readonly=False),
    ]
    if models_dir is not None and models_dir.is_dir():
        mounts.append(ContainerMount(models_dir.resolve(), "/models", readonly=True))
    env = (
        ()
        if requires_gpu
        else (("NVIDIA_VISIBLE_DEVICES", "void"), ("CUDA_VISIBLE_DEVICES", ""))
    )
    labels = trainer_container_labels(
        resource_id=resource_id,
        attempt_id=attempt_id,
        run_id=run_id,
        plugin_id=plugin_id,
    )
    spec = DetachedContainerSpec(
        name=trainer_container_name(resource_id, attempt_id),
        image=image,
        network="none",
        memory_mb=_bounded_memory_mb(resource),
        cpus=_bounded_cpus(resource),
        user=_current_uid_gid(),
        labels=tuple(sorted(labels.items())),
        gpu_uuid=slot_gpu_uuid if requires_gpu else None,
        env=env,
        mounts=tuple(mounts),
        command=(
            *validated_entrypoint,
            "train",
            "--spec",
            "/work/input/spec.json",
            "--output",
            "/work/output",
        ),
        pids_limit=_bounded_positive_int(
            resource,
            "pids_limit",
            DEFAULT_PIDS_LIMIT,
            minimum=MIN_PIDS_LIMIT,
            maximum=MAX_PIDS_LIMIT,
        ),
        shm_size_mb=_bounded_positive_int(
            resource,
            "shm_size_mb",
            DEFAULT_SHM_SIZE_MB,
            minimum=MIN_SHM_SIZE_MB,
            maximum=MAX_SHM_SIZE_MB,
        ),
    )
    spec.validate()
    return spec


def build_oneshot_trainer_container_spec(
    *,
    image: str,
    entrypoint: Sequence[str],
    args: Sequence[str],
    input_dir: Path | None = None,
    resource: Mapping[str, Any] | None = None,
    requires_gpu: bool = False,
    slot_gpu_uuid: str | None = None,
    device_kind: str | None = None,
) -> OneShotContainerSpec:
    if (device_kind or "").strip().lower() == "mps":
        raise InputMismatchError(
            "Apple Silicon MPS is only supported in local_process mode, not container mode"
        )
    try:
        validate_oci_digest_reference(image)
    except ValueError as exc:
        raise InputMismatchError(
            "Plugin container image must be pinned to a sha256 digest"
        ) from exc
    validated_entrypoint = validate_plugin_entrypoint(
        entrypoint, allow_absolute_head=True
    )
    if requires_gpu and not slot_gpu_uuid:
        raise InputMismatchError(
            "Plugin requires a GPU slot but executor has no physical GPU"
        )
    mounts: list[ContainerMount] = []
    if input_dir is not None:
        mounts.append(ContainerMount(input_dir.resolve(), "/work/input", readonly=True))
    env = (
        ()
        if requires_gpu
        else (("NVIDIA_VISIBLE_DEVICES", "void"), ("CUDA_VISIBLE_DEVICES", ""))
    )
    spec = OneShotContainerSpec(
        image=image,
        command=(*validated_entrypoint, *(str(a) for a in args)),
        network="none",
        memory_mb=_bounded_memory_mb(resource),
        cpus=_bounded_cpus(resource),
        user=_current_uid_gid(),
        gpu_uuid=slot_gpu_uuid if requires_gpu else None,
        env=env,
        mounts=tuple(mounts),
        pids_limit=_bounded_positive_int(
            resource,
            "pids_limit",
            DEFAULT_PIDS_LIMIT,
            minimum=MIN_PIDS_LIMIT,
            maximum=MAX_PIDS_LIMIT,
        ),
        shm_size_mb=_bounded_positive_int(
            resource,
            "shm_size_mb",
            DEFAULT_SHM_SIZE_MB,
            minimum=MIN_SHM_SIZE_MB,
            maximum=MAX_SHM_SIZE_MB,
        ),
    )
    spec.validate()
    return spec


def build_preview_container_spec(
    *,
    resource_id: str,
    preview_id: str,
    plugin_id: str,
    image: str,
    entrypoint: Sequence[str],
    input_dir: Path,
    output_dir: Path,
    models_dir: Path | None = None,
) -> DetachedContainerSpec:
    try:
        validate_oci_digest_reference(image)
    except ValueError as exc:
        raise InputMismatchError(
            "Preview plugin image must be pinned to a sha256 digest"
        ) from exc
    validated_entrypoint = validate_plugin_entrypoint(
        entrypoint, allow_absolute_head=True
    )
    mounts = [
        ContainerMount(input_dir.resolve(), "/work/input", readonly=True),
        ContainerMount(output_dir.resolve(), "/work/output", readonly=False),
    ]
    if models_dir is not None and models_dir.is_dir():
        mounts.append(ContainerMount(models_dir.resolve(), "/models", readonly=True))
    labels = preview_container_labels(
        resource_id=resource_id,
        preview_id=preview_id,
        plugin_id=plugin_id,
    )
    spec = DetachedContainerSpec(
        name=preview_container_name(resource_id, preview_id),
        image=image,
        network="none",
        memory_mb=PREVIEW_MEMORY_MB,
        cpus=PREVIEW_CPUS,
        user=_current_uid_gid(),
        labels=tuple(sorted(labels.items())),
        gpu_uuid=None,
        env=_CPU_PREVIEW_ENV,
        mounts=tuple(mounts),
        command=(
            *validated_entrypoint,
            "preview",
            "--spec",
            "/work/input/preview-spec.json",
            "--output",
            "/work/output",
        ),
        pids_limit=PREVIEW_PIDS_LIMIT,
        shm_size_mb=PREVIEW_SHM_SIZE_MB,
    )
    spec.validate()
    return spec


def _container_state_active(info: ContainerInspection | None) -> bool:
    return bool(
        info is not None
        and (
            info.state.running
            or info.state.restarting
            or info.state.paused
            or info.state.dead
        )
    )


def _stop_and_verify_container(
    runtime: ContainerRuntimePort,
    container_id: str,
    *,
    term_grace_seconds: float = 10.0,
    kill_grace_seconds: float = 10.0,
    poll_interval_seconds: float = 0.2,
) -> ContainerInspection | None:
    try:
        info = runtime.inspect_container(container_id=container_id)
        if not _container_state_active(info):
            return info
        for sig, grace in (("TERM", term_grace_seconds), ("KILL", kill_grace_seconds)):
            runtime.kill_container(container_id, signal=sig)
            deadline = time.monotonic() + grace
            while True:
                info = runtime.inspect_container(container_id=container_id)
                if not _container_state_active(info):
                    return info
                remaining = deadline - time.monotonic()
                if remaining <= 0:
                    break
                time.sleep(min(poll_interval_seconds, remaining))
        info = runtime.inspect_container(container_id=container_id)
    except SDKError as exc:
        raise LeaseRetainedError(
            "Unable to verify managed trainer container exit; lease must remain held"
        ) from exc
    if _container_state_active(info):
        raise LeaseRetainedError(
            "Managed trainer container did not stop; lease must remain held"
        )
    return info


def reconcile_orphan_containers(
    runtime: ContainerRuntimePort,
    resource_id: str,
    *,
    extra_labels: Mapping[str, str] | None = None,
    term_grace_seconds: float = 10.0,
    kill_grace_seconds: float = 10.0,
    poll_interval_seconds: float = 0.2,
) -> list[str]:
    labels = {
        "yoao.trainer.managed": "true",
        "yoao.trainer.gpu_resource_id": resource_id,
    }
    if extra_labels:
        labels.update(extra_labels)
    try:
        containers = runtime.list_containers(labels=labels)
    except SDKError as exc:
        raise LeaseRetainedError(
            "Unable to enumerate managed trainer containers; lease must remain held"
        ) from exc
    reaped: list[str] = []
    for item in containers:
        _stop_and_verify_container(
            runtime,
            item.container_id,
            term_grace_seconds=term_grace_seconds,
            kill_grace_seconds=kill_grace_seconds,
            poll_interval_seconds=poll_interval_seconds,
        )
        try:
            runtime.remove_container(item.container_id, force=True)
        except SDKError as exc:
            raise LeaseRetainedError(
                "Unable to remove stopped trainer container; lease must remain held"
            ) from exc
        reaped.append(item.container_id)
    return reaped


def reconcile_container_by_id_or_name(
    runtime: ContainerRuntimePort,
    *,
    container_id: str | None = None,
    name: str | None = None,
    term_grace_seconds: float = 10.0,
    kill_grace_seconds: float = 10.0,
    poll_interval_seconds: float = 0.2,
) -> bool:
    info: ContainerInspection | None = None
    try:
        if container_id:
            info = runtime.inspect_container(container_id=container_id)
        if info is None and name:
            info = runtime.inspect_container(name=name)
    except SDKError as exc:
        raise LeaseRetainedError(
            "Unable to inspect managed trainer container; lease must remain held"
        ) from exc
    if info is None:
        return False
    _stop_and_verify_container(
        runtime,
        info.container_id,
        term_grace_seconds=term_grace_seconds,
        kill_grace_seconds=kill_grace_seconds,
        poll_interval_seconds=poll_interval_seconds,
    )
    try:
        runtime.remove_container(info.container_id, force=True)
    except SDKError as exc:
        raise LeaseRetainedError(
            "Unable to remove reconciled trainer container; lease must remain held"
        ) from exc
    return True


class LocalProcessJobHandle:
    def __init__(
        self,
        process: subprocess.Popen[Any],
        *,
        grace_seconds: tuple[float, float, float] = (10.0, 10.0, 10.0),
    ) -> None:
        self._process = process
        self.pid: int = process.pid
        self.stdout = process.stdout
        self._grace_seconds = grace_seconds

    @property
    def returncode(self) -> int | None:
        return self._process.returncode

    def poll(self) -> int | None:
        return self._process.poll()

    def is_alive(self) -> bool:
        return bool(live_group(self.pid))

    def wait(self, timeout: float | None = None) -> int:
        return self._process.wait(timeout=timeout)

    def stop(self) -> None:
        stop_process_group(self._process, grace_seconds=self._grace_seconds)


def _resolve_package_venv_command(
    verified_dir: Path,
    entrypoint: Sequence[str],
    env: dict[str, str],
) -> tuple[str, ...]:
    """Bind a local trainer invocation to its own `.venv` when present inside `verified_dir`."""
    venv_dir = verified_dir / ".venv"
    if venv_dir.is_symlink() or not venv_dir.is_dir():
        return tuple(entrypoint)
    try:
        resolved_venv = venv_dir.resolve()
    except OSError:
        return tuple(entrypoint)
    if not resolved_venv.is_relative_to(verified_dir):
        return tuple(entrypoint)
    bin_name = "Scripts" if os.name == "nt" else "bin"
    venv_bin = venv_dir / bin_name
    if venv_bin.is_symlink() or not venv_bin.is_dir():
        return tuple(entrypoint)
    env["VIRTUAL_ENV"] = str(venv_dir)
    existing_path = env.get("PATH", "")
    env["PATH"] = (
        f"{venv_bin}{os.pathsep}{existing_path}" if existing_path else str(venv_bin)
    )
    head = entrypoint[0]
    if os.path.isabs(head):
        return tuple(entrypoint)
    candidates = [venv_bin / head]
    if os.name == "nt" and not head.lower().endswith(".exe"):
        candidates.append(venv_bin / f"{head}.exe")
    for candidate in candidates:
        if candidate.is_file():
            return (str(candidate), *entrypoint[1:])
    return tuple(entrypoint)


def launch_local_process(
    *,
    plugin_id: str,
    approved_identity: Mapping[str, Any],
    args: Sequence[str],
    requested_entrypoint: Sequence[str] | None = None,
    requires_gpu: bool = False,
    gpu_uuid: str | None = None,
    device_kind: str | None = None,
    lock_fd: int | None = None,
    cwd: Path | None = None,
    memory_mb: int | None = None,
    stdout: Any = subprocess.PIPE,
    env_overrides: Mapping[str, str] | None = None,
    grace_seconds: tuple[float, float, float] = (10.0, 10.0, 10.0),
    roots: Sequence[Path] | None = None,
) -> LocalProcessJobHandle:
    identity = _select_approved_identity(plugin_id, approved_identity)
    verified = verify_local_trainer_artifact(identity, roots=roots)
    entrypoint = validate_plugin_entrypoint(
        verified["entrypoint"], allow_absolute_head=True
    )
    if requested_entrypoint is not None:
        requested = validate_plugin_entrypoint(
            requested_entrypoint, allow_absolute_head=True
        )
        if requested != entrypoint:
            raise LocalPluginTrustError(
                f"Local plugin {plugin_id!r} entrypoint differs from verified artifact identity"
            )
    verified_dir = Path(verified["package_dir"])
    if cwd is not None:
        cwd_path = Path(cwd)
        if cwd_path.is_symlink() or cwd_path.resolve() != verified_dir:
            raise LocalPluginTrustError(
                f"Local plugin {plugin_id!r} working directory differs from verified package_dir"
            )
    resolved_cwd = verified_dir
    normalized_kind = (device_kind or "").strip().lower()
    if normalized_kind == "mps":
        if gpu_uuid is not None:
            raise InputMismatchError("MPS execution must not bind a CUDA GPU UUID")
    elif requires_gpu and not gpu_uuid:
        raise InputMismatchError(
            "Plugin requires a GPU slot but executor has no physical GPU"
        )
    env = scrubbed_local_env(
        requires_gpu=requires_gpu,
        gpu_uuid=gpu_uuid,
        device_kind=normalized_kind or None,
        extra=env_overrides,
    )
    exec_entrypoint = _resolve_package_venv_command(verified_dir, entrypoint, env)
    pass_fds = (lock_fd,) if (lock_fd is not None and os.name == "posix") else ()

    def _preexec() -> None:
        if memory_mb is not None and memory_mb >= MIN_MEMORY_MB:
            limit_bytes = max(int(memory_mb) * 8, 2048) * 1024 * 1024
            try:
                import resource as _resource

                _soft, hard = _resource.getrlimit(_resource.RLIMIT_AS)
                if hard == _resource.RLIM_INFINITY or limit_bytes <= hard:
                    apply_posix_rlimit("RLIMIT_AS", limit_bytes, hard)
            except (ImportError, OSError, ValueError):
                pass

    popen_kwargs: dict[str, Any] = {
        "cwd": str(resolved_cwd),
        "stdout": stdout,
        "stderr": subprocess.STDOUT,
        "start_new_session": True,
        "env": env,
    }
    if os.name == "posix":
        popen_kwargs["pass_fds"] = pass_fds
        if memory_mb is not None:
            popen_kwargs["preexec_fn"] = _preexec
    process = subprocess.Popen(
        [*exec_entrypoint, *args],
        **popen_kwargs,
    )
    return LocalProcessJobHandle(process, grace_seconds=grace_seconds)


class ContainerJobHandle:
    def __init__(
        self,
        runtime: ContainerRuntimePort,
        container_id: str,
        *,
        name: str,
        log_proc: subprocess.Popen[bytes] | None = None,
        term_grace_seconds: float = 10.0,
        kill_grace_seconds: float = 10.0,
        poll_interval_seconds: float = 0.2,
    ) -> None:
        self.runtime = runtime
        self.container_id = container_id
        self.pid: str = container_id
        self.name = name
        self._log_proc = log_proc
        self.stdout = log_proc.stdout if log_proc is not None else None
        self._term_grace_seconds = term_grace_seconds
        self._kill_grace_seconds = kill_grace_seconds
        self._poll_interval_seconds = poll_interval_seconds
        self._returncode: int | None = None
        self._removed = False
        self._lock = threading.RLock()

    @property
    def returncode(self) -> int | None:
        return self._returncode

    def _close_log_stream(self) -> None:
        log_proc = self._log_proc
        if log_proc is None:
            return
        try:
            if log_proc.poll() is None:
                try:
                    log_proc.wait(timeout=5)
                except subprocess.TimeoutExpired:
                    log_proc.terminate()
                    try:
                        log_proc.wait(timeout=2)
                    except subprocess.TimeoutExpired:
                        log_proc.kill()
                        log_proc.wait(timeout=2)
        except OSError:
            pass

    def _remove_once(self) -> None:
        if not self._removed:
            self.runtime.remove_container(self.container_id, force=True)
            self._removed = True

    def is_alive(self) -> bool:
        info = self.runtime.inspect_container(container_id=self.container_id)
        if _container_state_active(info):
            return True
        if info is not None and self._returncode is None:
            self._returncode = info.state.exit_code
        return False

    def poll(self) -> int | None:
        if self._returncode is not None:
            return self._returncode
        info = self.runtime.inspect_container(container_id=self.container_id)
        if info is None:
            return self._returncode
        if _container_state_active(info):
            return None
        self._returncode = info.state.exit_code
        return self._returncode

    def stop(self) -> None:
        with self._lock:
            final = _stop_and_verify_container(
                self.runtime,
                self.container_id,
                term_grace_seconds=self._term_grace_seconds,
                kill_grace_seconds=self._kill_grace_seconds,
                poll_interval_seconds=self._poll_interval_seconds,
            )
            if final is not None:
                self._returncode = final.state.exit_code
            elif self._returncode is None:
                self._returncode = -9
            self._close_log_stream()
            if final is not None:
                self._remove_once()
            else:
                self._removed = True

    def wait(self, timeout: float | None = None) -> int:
        with self._lock:
            cid = self.container_id
            already_removed = self._removed
            cached = self._returncode
        if already_removed and cached is not None:
            return int(cached)
        try:
            info = self.runtime.inspect_container(container_id=cid)
            waited_code: int | None = None
            if _container_state_active(info):
                waited_code = self.runtime.wait_container(cid, timeout=timeout)
            after = self.runtime.inspect_container(container_id=cid)
        except SDKError as exc:
            raise LeaseRetainedError(
                "Unable to confirm trainer container exit; lease must remain held"
            ) from exc
        if _container_state_active(after):
            raise LeaseRetainedError(
                "Managed trainer container is still running; lease must remain held"
            )
        with self._lock:
            if after is not None:
                self._returncode = after.state.exit_code
            elif waited_code is not None:
                self._returncode = waited_code
            elif info is not None:
                self._returncode = info.state.exit_code
            elif self._returncode is None:
                self._returncode = -1
            self._close_log_stream()
            if after is not None:
                try:
                    self._remove_once()
                except SDKError as exc:
                    raise LeaseRetainedError(
                        "Unable to remove exited trainer container; lease must remain held"
                    ) from exc
            else:
                self._removed = True
            return int(self._returncode)


def launch_container_job(
    runtime: ContainerRuntimePort,
    spec: DetachedContainerSpec,
    *,
    open_logs: bool = True,
    term_grace_seconds: float = 10.0,
    kill_grace_seconds: float = 10.0,
    poll_interval_seconds: float = 0.2,
) -> ContainerJobHandle:
    container_id: str | None = None
    try:
        container_id = runtime.run_detached(spec, start=True)
        log_proc: subprocess.Popen[bytes] | None = None
        if open_logs:
            log_proc = runtime.open_log_stream(container_id)
    except Exception:
        reconcile_container_by_id_or_name(
            runtime,
            container_id=container_id,
            name=spec.name,
            term_grace_seconds=term_grace_seconds,
            kill_grace_seconds=kill_grace_seconds,
            poll_interval_seconds=poll_interval_seconds,
        )
        raise
    return ContainerJobHandle(
        runtime,
        container_id,
        name=spec.name,
        log_proc=log_proc,
        term_grace_seconds=term_grace_seconds,
        kill_grace_seconds=kill_grace_seconds,
        poll_interval_seconds=poll_interval_seconds,
    )
