"""Target-machine plugin artifact selector and reference-counted verified weight cache."""

from __future__ import annotations

from collections.abc import Callable, Iterator, Mapping, Sequence
from contextlib import contextmanager
from dataclasses import dataclass, field
from datetime import datetime, timezone
import errno
import hashlib
import ipaddress
import json
import os
from pathlib import Path, PurePosixPath
import platform
import re
import shutil
import stat
import sys
import tempfile
import threading
from typing import Any
from urllib.parse import urlparse

import httpx

try:
    from yoao.contracts.inference.os_primitives import exclusive_file_lock
except ImportError:  # pragma: no cover - standalone remote SSH execution without SDK
    import fcntl as _fcntl

    @contextmanager
    def exclusive_file_lock(
        path: Path | str, *, blocking: bool = True
    ) -> Iterator[None]:
        target = Path(path)
        target.parent.mkdir(parents=True, exist_ok=True)
        fd = os.open(target, os.O_CREAT | os.O_RDWR, 0o600)
        try:
            flags = _fcntl.LOCK_EX | (0 if blocking else _fcntl.LOCK_NB)
            _fcntl.flock(fd, flags)
            try:
                yield
            finally:
                _fcntl.flock(fd, _fcntl.LOCK_UN)
        finally:
            os.close(fd)


_SHA256_RE = re.compile(r"^[0-9a-f]{64}$")
_PY_SPEC_PART_RE = re.compile(
    r"^(==|!=|<=|>=|~=|==|<|>)?\s*([0-9]+(?:\.[0-9]+)*(?:\.\*)?)$"
)
_DEFAULT_CHUNK_BYTES = 64 * 1024
_DEFAULT_DISK_SAFETY_MARGIN_BYTES = 16 * 1024 * 1024
_RESTRICTED_LICENSES = frozenset({"unverified", "restricted", "proprietary"})

_DIGEST_LOCKS_GUARD = threading.Lock()
_DIGEST_LOCKS: dict[tuple[str, str], threading.Lock] = {}
_INDEX_LOCKS: dict[str, threading.Lock] = {}


class ArtifactCacheError(RuntimeError):
    """Base error for target resolution and artifact/weight cache operations."""

    error_code: str = "plugin_artifact_cache_error"


class UnsupportedTargetError(ArtifactCacheError):
    """Raised when no published plugin artifact matches the target machine."""

    error_code = "plugin_target_unsupported"

    def __init__(
        self,
        message: str,
        *,
        plugin_id: str,
        target: TargetMachineSpec,
        supported_targets: Sequence[Mapping[str, Any]] = (),
        reason: str = "no_matching_target",
    ) -> None:
        super().__init__(message)
        self.plugin_id = plugin_id
        self.target = target
        self.supported_targets = [dict(item) for item in supported_targets]
        self.reason = reason

    def available_devices(self) -> list[str]:
        norm = self.target.normalized()
        matching = [
            normalize_target_device(str(item.get("device")))
            for item in self.supported_targets
            if item.get("device")
            and (
                not item.get("os")
                or normalize_target_os(str(item.get("os"))) == norm.os
            )
            and (
                not item.get("arch")
                or normalize_target_arch(str(item.get("arch"))) == norm.arch
            )
            and (
                not norm.execution_mode
                or not item.get("execution_mode")
                or str(item.get("execution_mode")).strip().lower()
                == norm.execution_mode
            )
        ]
        if not matching:
            matching = [
                normalize_target_device(str(item.get("device")))
                for item in self.supported_targets
                if item.get("device")
            ]
        return sorted(set(matching))

    def to_detail(self) -> dict[str, Any]:
        devices = self.available_devices()
        target_dict = self.target.to_dict()
        return {
            "error_code": self.error_code,
            "plugin_id": self.plugin_id,
            "reason": self.reason,
            "target": target_dict,
            "requested_device": target_dict["device"],
            "available_devices": devices,
            "requires_explicit_fallback_consent": (
                target_dict["device"] != "cpu" and "cpu" in devices
            ),
            "supported_targets": list(self.supported_targets),
            "message": str(self),
        }


class InsufficientDiskSpaceError(ArtifactCacheError):
    """Raised when disk precheck determines insufficient free bytes for download."""

    error_code = "artifact_insufficient_disk_space"

    def __init__(
        self,
        message: str,
        *,
        required_bytes: int,
        available_bytes: int,
        path: Path,
    ) -> None:
        super().__init__(message)
        self.required_bytes = required_bytes
        self.available_bytes = available_bytes
        self.path = path


class ArtifactDownloadCancelledError(ArtifactCacheError):
    """Raised when an in-flight download is cancelled by caller."""

    error_code = "artifact_download_cancelled"


class ArtifactIntegrityError(ArtifactCacheError):
    """Raised when a downloaded or cached artifact fails size or SHA-256 verification."""

    error_code = "artifact_integrity_mismatch"

    def __init__(
        self,
        message: str,
        *,
        expected_sha256: str,
        actual_sha256: str | None = None,
        expected_size: int | None = None,
        actual_size: int | None = None,
    ) -> None:
        super().__init__(message)
        self.expected_sha256 = expected_sha256
        self.actual_sha256 = actual_sha256
        self.expected_size = expected_size
        self.actual_size = actual_size


class ArtifactAuthorizationError(ArtifactCacheError):
    """Raised when caller lacks permission or license terms to read/use a weight."""

    error_code = "artifact_authorization_denied"

    def __init__(
        self,
        message: str,
        *,
        weight_id: str,
        required_scope: str | None = None,
        reason: str = "authorization_required",
    ) -> None:
        super().__init__(message)
        self.weight_id = weight_id
        self.required_scope = required_scope
        self.reason = reason


class ArtifactRedistributionDeniedError(ArtifactAuthorizationError):
    """Raised when a weight is not redistributable for offline bundle export."""

    error_code = "artifact_redistribution_denied"


class ArtifactOfflineMissError(ArtifactCacheError):
    """Raised when an artifact is required offline and is not present in verified cache."""

    error_code = "artifact_offline_cache_miss"


def normalize_target_os(raw: str | None) -> str:
    cleaned = (raw or "").strip().lower()
    if not cleaned:
        return "linux"
    if cleaned in {"macos", "osx", "darwin"}:
        return "darwin"
    if cleaned in {"win", "win32", "windows"}:
        return "windows"
    if cleaned.startswith("linux"):
        return "linux"
    return cleaned


def normalize_target_arch(raw: str | None) -> str:
    cleaned = (raw or "").strip().lower()
    if cleaned in {"x86_64", "amd64", "x64"}:
        return "amd64"
    if cleaned in {"aarch64", "arm64", "armv8l", "armv8"}:
        return "arm64"
    return cleaned or "unknown"


def normalize_target_device(raw: str | None) -> str:
    cleaned = (raw or "").strip().lower()
    if not cleaned:
        return "cpu"
    if cleaned in {"gpu", "nvidia", "cuda"} or cleaned.startswith("cuda:"):
        return "cuda"
    if cleaned in {"mps", "metal", "apple"}:
        return "mps"
    if cleaned in {"rocm", "hip"}:
        return "rocm"
    return cleaned


def normalize_sha256(raw: str | None, *, label: str = "sha256") -> str:
    if not isinstance(raw, str):
        raise ArtifactCacheError(f"{label} 必须为 64 位小写十六进制 SHA-256 摘要")
    cleaned = raw.strip().lower()
    if cleaned.startswith("sha256:"):
        cleaned = cleaned.split(":", 1)[1]
    if not _SHA256_RE.fullmatch(cleaned):
        raise ArtifactCacheError(f"{label} 格式无效：{raw!r}")
    return cleaned


def validate_safe_artifact_relpath(raw: str) -> str:
    if not isinstance(raw, str):
        raise ArtifactCacheError(f"非法制品相对路径：{raw!r}")
    cleaned = raw.strip()
    if not cleaned or "\x00" in cleaned or "\\" in cleaned:
        raise ArtifactCacheError(f"非法制品相对路径：{raw!r}")
    if cleaned.startswith("/") or cleaned.startswith("~"):
        raise ArtifactCacheError(f"制品路径禁止使用绝对路径：{raw!r}")
    posix = PurePosixPath(cleaned)
    if posix.is_absolute() or any(part in {"..", "", "."} for part in posix.parts):
        raise ArtifactCacheError(f"制品路径包含目录穿越片段：{raw!r}")
    return posix.as_posix()


def _parse_version_tuple(raw: str) -> tuple[int, ...]:
    cleaned = raw.strip().lstrip("vV")
    parts: list[int] = []
    for seg in cleaned.split("."):
        match = re.match(r"^(\d+)", seg)
        if not match:
            break
        parts.append(int(match.group(1)))
    if not parts:
        raise ValueError(f"invalid version: {raw!r}")
    while len(parts) < 3:
        parts.append(0)
    return tuple(parts[:3])


def python_version_satisfies(
    target_python: str | None,
    requirement: str | None,
) -> bool:
    """Return True when target_python satisfies a PEP-440-like version specifier."""
    if not requirement or not requirement.strip():
        return True
    if not target_python or not target_python.strip():
        return True
    try:
        actual = _parse_version_tuple(target_python)
    except ValueError:
        return False

    for raw_clause in requirement.split(","):
        clause = raw_clause.strip()
        if not clause:
            continue
        match = _PY_SPEC_PART_RE.fullmatch(clause)
        if not match:
            return False
        op = match.group(1) or "=="
        ver_str = match.group(2)
        is_wildcard = ver_str.endswith(".*")
        raw_nums = [
            int(p) for p in ver_str.removesuffix(".*").split(".") if p.isdigit()
        ]
        if not raw_nums:
            return False
        if is_wildcard or (op == "==" and len(raw_nums) < 3):
            prefix = tuple(raw_nums)
            if op == "==":
                if actual[: len(prefix)] != prefix:
                    return False
                continue
            if op == "!=":
                if actual[: len(prefix)] == prefix:
                    return False
                continue
        target_tuple = tuple(raw_nums + [0] * max(0, 3 - len(raw_nums)))[:3]
        if op == "==":
            if actual != target_tuple:
                return False
        elif op == "!=":
            if actual == target_tuple:
                return False
        elif op == ">=":
            if actual < target_tuple:
                return False
        elif op == "<=":
            if actual > target_tuple:
                return False
        elif op == ">":
            if actual <= target_tuple:
                return False
        elif op == "<":
            if actual >= target_tuple:
                return False
        elif op == "~=":
            upper = (
                (raw_nums[0] + 1, 0, 0)
                if len(raw_nums) <= 2
                else (raw_nums[0], raw_nums[1] + 1, 0)
            )
            if actual < target_tuple or actual >= upper:
                return False
    return True


@dataclass(frozen=True)
class TargetMachineSpec:
    os: str = "linux"
    arch: str = "amd64"
    device: str = "cpu"
    python_version: str | None = None
    execution_mode: str | None = None

    def normalized(self) -> TargetMachineSpec:
        py = (
            self.python_version.strip()
            if isinstance(self.python_version, str) and self.python_version.strip()
            else None
        )
        mode = (
            self.execution_mode.strip().lower()
            if isinstance(self.execution_mode, str) and self.execution_mode.strip()
            else None
        )
        return TargetMachineSpec(
            os=normalize_target_os(self.os),
            arch=normalize_target_arch(self.arch),
            device=normalize_target_device(self.device),
            python_version=py,
            execution_mode=mode,
        )

    def to_dict(self) -> dict[str, Any]:
        norm = self.normalized()
        return {
            "os": norm.os,
            "arch": norm.arch,
            "device": norm.device,
            "python_version": norm.python_version,
            "execution_mode": norm.execution_mode,
        }


def detect_local_target_machine(
    *,
    device: str = "cpu",
    execution_mode: str | None = None,
) -> TargetMachineSpec:
    """Detect the current host's target machine spec (for Runner heartbeats, never browser)."""
    py_ver = (
        f"{sys.version_info.major}.{sys.version_info.minor}.{sys.version_info.micro}"
    )
    return TargetMachineSpec(
        os=normalize_target_os(platform.system()),
        arch=normalize_target_arch(platform.machine()),
        device=normalize_target_device(device),
        python_version=py_ver,
        execution_mode=execution_mode,
    )


@dataclass(frozen=True)
class WeightArtifactSpec:
    id: str
    path: str
    sha256: str
    size_bytes: int | None = None
    license: str = "Apache-2.0"
    redistributable: bool = True
    auth_scope: str | None = None
    license_terms: str | None = None
    source_url: str | None = None
    acquisition_instructions: str | None = None

    @classmethod
    def from_mapping(cls, data: Mapping[str, Any]) -> WeightArtifactSpec:
        raw_path = str(
            data.get("path") or data.get("filename") or data.get("id") or ""
        ).strip()
        rel_path = validate_safe_artifact_relpath(raw_path)
        raw_id = str(data.get("id") or rel_path).strip() or rel_path
        digest = normalize_sha256(
            str(data.get("sha256") or ""), label=f"权重 {rel_path} sha256"
        )
        raw_size = data.get("size_bytes")
        size_val = (
            int(raw_size)
            if isinstance(raw_size, int)
            and not isinstance(raw_size, bool)
            and raw_size >= 0
            else None
        )
        raw_license = data.get("license")
        if isinstance(raw_license, Mapping):
            lic_id = (
                raw_license.get("identifier")
                or raw_license.get("status")
                or "unverified"
            )
            license_str = str(lic_id).strip() or "unverified"
        else:
            license_str = str(raw_license or "Apache-2.0").strip() or "Apache-2.0"
        redistributable = bool(
            data.get("redistributable", license_str.lower() not in _RESTRICTED_LICENSES)
        )
        raw_scope = data.get("auth_scope")
        auth_scope = (
            str(raw_scope).strip()
            if isinstance(raw_scope, str) and raw_scope.strip()
            else None
        )
        raw_terms = data.get("license_terms")
        license_terms = (
            str(raw_terms).strip()
            if isinstance(raw_terms, str) and raw_terms.strip()
            else None
        )
        raw_url = data.get("source_url") or data.get("source")
        source_url = (
            str(raw_url).strip()
            if isinstance(raw_url, str) and raw_url.strip()
            else None
        )
        raw_acq = data.get("acquisition_instructions") or data.get("preparation_hint")
        acq = (
            str(raw_acq).strip()
            if isinstance(raw_acq, str) and raw_acq.strip()
            else None
        )
        return cls(
            id=raw_id,
            path=rel_path,
            sha256=digest,
            size_bytes=size_val,
            license=license_str,
            redistributable=redistributable,
            auth_scope=auth_scope,
            license_terms=license_terms,
            source_url=source_url,
            acquisition_instructions=acq,
        )

    def to_dict(self) -> dict[str, Any]:
        return {
            "id": self.id,
            "path": self.path,
            "sha256": self.sha256,
            "size_bytes": self.size_bytes,
            "license": self.license,
            "redistributable": self.redistributable,
            "auth_scope": self.auth_scope,
            "license_terms": self.license_terms,
            "source_url": self.source_url,
            "acquisition_instructions": self.acquisition_instructions,
        }


@dataclass(frozen=True)
class TargetArtifactSpec:
    os: str
    arch: str
    device: str
    execution_mode: str = "container"
    python_version: str | None = None
    artifact: str | None = None
    lockfile: str | None = None
    lockfile_sha256: str | None = None
    entrypoint: tuple[str, ...] | None = None
    weights: tuple[WeightArtifactSpec, ...] = ()
    extras: tuple[str, ...] = ()
    system_dependencies: tuple[str, ...] = ()
    capabilities: tuple[str, ...] | None = None

    @classmethod
    def from_mapping(cls, data: Mapping[str, Any]) -> TargetArtifactSpec:
        raw_entry = data.get("entrypoint")
        entrypoint: tuple[str, ...] | None = None
        if isinstance(raw_entry, Sequence) and not isinstance(raw_entry, (str, bytes)):
            cleaned_entry = tuple(
                str(tok).strip() for tok in raw_entry if str(tok).strip()
            )
            if cleaned_entry:
                entrypoint = cleaned_entry
        raw_weights = data.get("weights") or ()
        weights: list[WeightArtifactSpec] = []
        if isinstance(raw_weights, Sequence) and not isinstance(
            raw_weights, (str, bytes)
        ):
            for item in raw_weights:
                if isinstance(item, WeightArtifactSpec):
                    weights.append(item)
                elif isinstance(item, Mapping) and item.get("sha256"):
                    weights.append(WeightArtifactSpec.from_mapping(item))
        raw_extras = data.get("extras") or ()
        extras: tuple[str, ...] = (
            tuple(str(tok).strip() for tok in raw_extras if str(tok).strip())
            if isinstance(raw_extras, Sequence)
            and not isinstance(raw_extras, (str, bytes))
            else ()
        )
        raw_sys_deps = data.get("system_dependencies") or ()
        system_dependencies: tuple[str, ...] = (
            tuple(str(tok).strip() for tok in raw_sys_deps if str(tok).strip())
            if isinstance(raw_sys_deps, Sequence)
            and not isinstance(raw_sys_deps, (str, bytes))
            else ()
        )
        capabilities = data.get("capabilities")
        if capabilities is not None and (
            not isinstance(capabilities, (list, tuple))
            or not capabilities
            or not all(isinstance(cap, str) and cap.strip() for cap in capabilities)
        ):
            raise ArtifactCacheError("运行目标的能力声明无效")
        lock_sha = data.get("lockfile_sha256")
        return cls(
            os=normalize_target_os(str(data.get("os") or "linux")),
            arch=normalize_target_arch(
                str(data.get("arch") or data.get("target_arch") or "amd64")
            ),
            device=normalize_target_device(str(data.get("device") or "cpu")),
            execution_mode=str(data.get("execution_mode") or "container")
            .strip()
            .lower(),
            python_version=(
                str(data["python_version"]).strip()
                if isinstance(data.get("python_version"), str)
                and data["python_version"].strip()
                else None
            ),
            artifact=(
                str(data["artifact"]).strip()
                if isinstance(data.get("artifact"), str) and data["artifact"].strip()
                else None
            ),
            lockfile=(
                str(data["lockfile"]).strip()
                if isinstance(data.get("lockfile"), str) and data["lockfile"].strip()
                else None
            ),
            lockfile_sha256=(
                normalize_sha256(str(lock_sha), label="lockfile_sha256")
                if isinstance(lock_sha, str) and lock_sha.strip()
                else None
            ),
            entrypoint=entrypoint,
            weights=tuple(weights),
            extras=extras,
            system_dependencies=system_dependencies,
            capabilities=tuple(capabilities) if capabilities is not None else None,
        )

    def summary_dict(self) -> dict[str, Any]:
        return {
            "os": self.os,
            "arch": self.arch,
            "device": self.device,
            "execution_mode": self.execution_mode,
            "python_version": self.python_version,
        }

    def to_dict(self) -> dict[str, Any]:
        return {
            "os": self.os,
            "arch": self.arch,
            "device": self.device,
            "execution_mode": self.execution_mode,
            "python_version": self.python_version,
            "artifact": self.artifact,
            "lockfile": self.lockfile,
            "lockfile_sha256": self.lockfile_sha256,
            "entrypoint": list(self.entrypoint)
            if self.entrypoint is not None
            else None,
            "weights": [w.to_dict() for w in self.weights],
            **({"capabilities": list(self.capabilities)} if self.capabilities else {}),
            **({"extras": list(self.extras)} if self.extras else {}),
            **(
                {"system_dependencies": list(self.system_dependencies)}
                if self.system_dependencies
                else {}
            ),
        }


def select_target_artifact(
    artifacts: Sequence[TargetArtifactSpec | Mapping[str, Any]],
    target: TargetMachineSpec,
    *,
    plugin_id: str,
) -> TargetArtifactSpec:
    """Match runtime targets; uv selects the project's Python independently of the host."""
    norm = target.normalized()
    specs: list[TargetArtifactSpec] = [
        item
        if isinstance(item, TargetArtifactSpec)
        else TargetArtifactSpec.from_mapping(item)
        for item in artifacts
    ]
    supported_summaries = [spec.summary_dict() for spec in specs]
    if not specs:
        raise UnsupportedTargetError(
            f"插件 {plugin_id} 未发布任何目标机器制品矩阵，无法为 {norm.os}/{norm.arch}/{norm.device} 解析安装包。",
            plugin_id=plugin_id,
            target=norm,
            supported_targets=[],
            reason="no_target_artifacts_published",
        )

    by_mode = (
        [s for s in specs if s.execution_mode == norm.execution_mode]
        if norm.execution_mode
        else specs
    )
    if not by_mode:
        raise UnsupportedTargetError(
            f"插件 {plugin_id} 不支持交付方式 {norm.execution_mode}（当前仅支持：{_format_supported_targets(specs)}）。",
            plugin_id=plugin_id,
            target=norm,
            supported_targets=supported_summaries,
            reason="unsupported_execution_mode",
        )

    by_os = [s for s in by_mode if s.os == norm.os]
    if not by_os:
        raise UnsupportedTargetError(
            f"插件 {plugin_id} 不支持目标操作系统 {norm.os}（已发布目标：{_format_supported_targets(by_mode)}）。",
            plugin_id=plugin_id,
            target=norm,
            supported_targets=supported_summaries,
            reason="unsupported_os",
        )

    by_arch = [s for s in by_os if s.arch == norm.arch]
    if not by_arch:
        raise UnsupportedTargetError(
            f"插件 {plugin_id} 不支持目标架构 {norm.os}/{norm.arch}（已发布目标：{_format_supported_targets(by_os)}）。",
            plugin_id=plugin_id,
            target=norm,
            supported_targets=supported_summaries,
            reason="unsupported_arch",
        )

    by_device = [s for s in by_arch if s.device == norm.device]
    if not by_device:
        raise UnsupportedTargetError(
            f"插件 {plugin_id} 在 {norm.os}/{norm.arch} 上不支持目标设备 {norm.device}（已发布目标：{_format_supported_targets(by_arch)}）。",
            plugin_id=plugin_id,
            target=norm,
            supported_targets=supported_summaries,
            reason="unsupported_device",
        )

    by_python = [
        s
        for s in by_device
        if s.execution_mode == "uv_venv"
        or python_version_satisfies(norm.python_version, s.python_version)
    ]
    if not by_python:
        req_list = ", ".join(sorted({s.python_version or "*" for s in by_device}))
        raise UnsupportedTargetError(
            f"插件 {plugin_id} 在 {norm.os}/{norm.arch}/{norm.device} 上不支持目标机 Python {norm.python_version}（要求：{req_list}）。",
            plugin_id=plugin_id,
            target=norm,
            supported_targets=supported_summaries,
            reason="unsupported_python_version",
        )

    return by_python[0]


def _format_supported_targets(specs: Sequence[TargetArtifactSpec]) -> str:
    labels: list[str] = []
    for s in specs:
        base = f"{s.execution_mode}:{s.os}/{s.arch}/{s.device}"
        if s.python_version:
            base += f" (Python {s.python_version})"
        if base not in labels:
            labels.append(base)
    return "、".join(labels) if labels else "无"


@dataclass(frozen=True)
class DownloadStreamResponse:
    status_code: int
    chunks: Iterator[bytes]
    content_length: int | None = None
    etag: str | None = None
    close: Callable[[], None] | None = None

    def close_stream(self) -> None:
        if self.close is not None:
            self.close()


DownloadOpener = Callable[[str, int], DownloadStreamResponse]


@dataclass(frozen=True)
class CachedWeightResult:
    weight_id: str
    path: str
    sha256: str
    size_bytes: int
    blob_path: Path
    cache_hit: bool
    downloaded: bool
    resumed_from_bytes: int
    license: str
    redistributable: bool
    auth_scope: str | None


@dataclass(frozen=True)
class MaterializedWeight:
    weight_id: str
    rel_path: str
    destination_path: Path
    blob_path: Path
    sha256: str
    size_bytes: int
    cache_hit: bool
    downloaded: bool
    linked: bool


@dataclass(frozen=True)
class CleanupReport:
    removed_owner: str
    deleted_digests: tuple[str, ...] = field(default_factory=tuple)
    retained_digests: tuple[str, ...] = field(default_factory=tuple)


def _get_inproc_digest_lock(cache_root_key: str, digest: str) -> threading.Lock:
    with _DIGEST_LOCKS_GUARD:
        lock = _DIGEST_LOCKS.get((cache_root_key, digest))
        if lock is None:
            lock = threading.Lock()
            _DIGEST_LOCKS[(cache_root_key, digest)] = lock
        return lock


def _get_inproc_index_lock(cache_root_key: str) -> threading.Lock:
    with _DIGEST_LOCKS_GUARD:
        lock = _INDEX_LOCKS.get(cache_root_key)
        if lock is None:
            lock = threading.Lock()
            _INDEX_LOCKS[cache_root_key] = lock
        return lock


def _hash_file_streaming(
    path: Path, *, chunk_size: int = _DEFAULT_CHUNK_BYTES
) -> tuple[str, int]:
    st = path.lstat()
    if stat.S_ISLNK(st.st_mode) or not stat.S_ISREG(st.st_mode):
        raise ArtifactIntegrityError(
            f"缓存文件必须为非符号链接普通文件：{path}",
            expected_sha256="",
        )
    hasher = hashlib.sha256()
    total = 0
    fd = os.open(path, os.O_RDONLY | getattr(os, "O_NOFOLLOW", 0))
    with os.fdopen(fd, "rb") as handle:
        while True:
            chunk = handle.read(chunk_size)
            if not chunk:
                break
            hasher.update(chunk)
            total += len(chunk)
    return hasher.hexdigest(), total


def _is_private_or_loopback_url(url: str) -> bool:
    host = (urlparse(url).hostname or "").strip().lower()
    if not host:
        return False
    if host in {"127.0.0.1", "localhost", "::1"} or host.endswith(
        (".local", ".internal")
    ):
        return True
    try:
        addr = ipaddress.ip_address(host)
    except ValueError:
        return False
    return addr.is_loopback or addr.is_private


def _default_http_download_opener(
    url: str,
    resume_offset: int,
    *,
    timeout_seconds: float = 120.0,
) -> DownloadStreamResponse:
    headers = {"User-Agent": "YOAO-Plugin-Artifact-Cache/1.0"}
    if resume_offset > 0:
        headers["Range"] = f"bytes={resume_offset}-"

    client = httpx.Client(
        timeout=timeout_seconds,
        follow_redirects=True,
        trust_env=not _is_private_or_loopback_url(url),
    )
    req = client.build_request("GET", url, headers=headers)
    try:
        resp = client.send(req, stream=True)
    except Exception:
        client.close()
        raise
    if resp.status_code not in {200, 206, 416}:
        status = resp.status_code
        resp.close()
        client.close()
        raise ArtifactCacheError(f"下载权重失败（HTTP {status}）：{url}")

    raw_len = resp.headers.get("content-length")
    content_length = int(raw_len) if raw_len and raw_len.isdigit() else None
    etag = resp.headers.get("etag")
    closed = False

    def _close_once() -> None:
        nonlocal closed
        if closed:
            return
        closed = True
        try:
            resp.close()
        finally:
            client.close()

    def _iter_and_close() -> Iterator[bytes]:
        try:
            yield from resp.iter_bytes(chunk_size=_DEFAULT_CHUNK_BYTES)
        finally:
            _close_once()

    return DownloadStreamResponse(
        status_code=resp.status_code,
        chunks=_iter_and_close(),
        content_length=content_length,
        etag=etag,
        close=_close_once,
    )


class PluginArtifactCache:
    """Reference-counted, concurrency-safe, resumable verified weight & artifact cache."""

    def __init__(
        self,
        cache_root: Path,
        *,
        statvfs_fn: Callable[[os.PathLike[str] | str], Any] | None = None,
        disk_safety_margin_bytes: int = _DEFAULT_DISK_SAFETY_MARGIN_BYTES,
        chunk_size: int = _DEFAULT_CHUNK_BYTES,
    ) -> None:
        self.cache_root = Path(cache_root).expanduser().absolute()
        self.blobs_dir = self.cache_root / "blobs" / "sha256"
        self.staging_dir = self.cache_root / "staging"
        self.locks_dir = self.cache_root / "locks"
        self.index_path = self.cache_root / "index.json"
        self._statvfs_fn = statvfs_fn
        self._disk_safety_margin_bytes = max(0, int(disk_safety_margin_bytes))
        self._chunk_size = max(1024, int(chunk_size))
        self._root_key = str(self.cache_root)

    def _ensure_layout(self) -> None:
        for directory in (
            self.cache_root,
            self.blobs_dir,
            self.staging_dir,
            self.locks_dir,
        ):
            directory.mkdir(mode=0o700, parents=True, exist_ok=True)

    def blob_path(self, sha256: str) -> Path:
        digest = normalize_sha256(sha256)
        return self.blobs_dir / digest

    def part_path(self, sha256: str) -> Path:
        digest = normalize_sha256(sha256)
        return self.staging_dir / f"{digest}.part"

    @contextmanager
    def _lock_digest(self, digest: str) -> Iterator[None]:
        self._ensure_layout()
        inproc = _get_inproc_digest_lock(self._root_key, digest)
        lock_file = self.locks_dir / f"{digest}.lock"
        with inproc:
            with exclusive_file_lock(lock_file, blocking=True):
                yield

    @contextmanager
    def _lock_index(self) -> Iterator[None]:
        self._ensure_layout()
        inproc = _get_inproc_index_lock(self._root_key)
        lock_file = self.locks_dir / "index.lock"
        with inproc:
            with exclusive_file_lock(lock_file, blocking=True):
                yield

    def _read_index_unlocked(self) -> dict[str, Any]:
        if not self.index_path.is_file():
            return {"version": 1, "blobs": {}, "refs": {}}
        try:
            raw = json.loads(self.index_path.read_text(encoding="utf-8"))
        except (OSError, ValueError):
            return {"version": 1, "blobs": {}, "refs": {}}
        if not isinstance(raw, dict):
            return {"version": 1, "blobs": {}, "refs": {}}
        raw.setdefault("version", 1)
        if not isinstance(raw.get("blobs"), dict):
            raw["blobs"] = {}
        if not isinstance(raw.get("refs"), dict):
            raw["refs"] = {}
        return raw

    def _write_index_unlocked(self, data: Mapping[str, Any]) -> None:
        self._ensure_layout()
        fd, tmp_name = tempfile.mkstemp(
            dir=self.cache_root, prefix=".index-", suffix=".tmp"
        )
        tmp_path = Path(tmp_name)
        try:
            with os.fdopen(fd, "w", encoding="utf-8") as handle:
                json.dump(
                    dict(data), handle, indent=2, sort_keys=True, ensure_ascii=False
                )
                handle.write("\n")
                handle.flush()
                os.fsync(handle.fileno())
            os.chmod(tmp_path, 0o600)
            os.replace(tmp_path, self.index_path)
        finally:
            tmp_path.unlink(missing_ok=True)

    def check_disk_space(
        self,
        required_bytes: int,
        *,
        existing_part_bytes: int = 0,
    ) -> int:
        """Verify free space on the cache filesystem before starting/resuming download."""
        self._ensure_layout()
        remaining = max(0, int(required_bytes) - max(0, int(existing_part_bytes)))
        needed = remaining + self._disk_safety_margin_bytes
        if self._statvfs_fn is None:
            available = shutil.disk_usage(self.staging_dir).free
        else:
            st = self._statvfs_fn(self.staging_dir)
            available = int(st.f_bavail) * int(st.f_frsize)
        if available < needed:
            raise InsufficientDiskSpaceError(
                f"缓存目录可用磁盘空间不足：需要 {needed} 字节（含预留安全余量），当前仅剩 {available} 字节。",
                required_bytes=needed,
                available_bytes=available,
                path=self.staging_dir,
            )
        return available

    @staticmethod
    def verify_weight_access(
        spec: WeightArtifactSpec,
        *,
        caller_auth_scopes: Sequence[str] = (),
        accepted_licenses: Sequence[str] = (),
        require_redistribution: bool = False,
        enforce_license_acceptance: bool = False,
    ) -> None:
        """Enforce authorization & redistribution policy independently of cache presence."""
        validate_safe_artifact_relpath(spec.path)
        normalize_sha256(spec.sha256, label=f"权重 {spec.path} sha256")

        granted = {str(s).strip() for s in caller_auth_scopes if str(s).strip()}
        if spec.auth_scope and spec.auth_scope.lower() != "public":
            if spec.auth_scope not in granted:
                raise ArtifactAuthorizationError(
                    f"权重 {spec.path} 需要授权范围 {spec.auth_scope!r}，缓存中存在相同 SHA-256 摘要不代表拥有读取或分发权限。",
                    weight_id=spec.id,
                    required_scope=spec.auth_scope,
                    reason="missing_auth_scope",
                )

        if require_redistribution and not spec.redistributable:
            raise ArtifactRedistributionDeniedError(
                f"权重 {spec.path}（许可：{spec.license}）当前不可再分发，即使本地缓存已命中相同摘要也禁止随离线包再分发。",
                weight_id=spec.id,
                required_scope=spec.auth_scope,
                reason="redistribution_forbidden",
            )

        accepted = {
            str(lic).strip().lower() for lic in accepted_licenses if str(lic).strip()
        }
        lic_lower = spec.license.strip().lower()
        if enforce_license_acceptance and (
            bool(accepted)
            or not spec.redistributable
            or lic_lower in _RESTRICTED_LICENSES
        ):
            if lic_lower not in accepted:
                raise ArtifactAuthorizationError(
                    f"权重 {spec.path} 许可协议（{spec.license}）尚未获批准，拒绝使用缓存或下载权重。",
                    weight_id=spec.id,
                    required_scope=spec.auth_scope,
                    reason="license_not_accepted",
                )

    def _verify_blob_on_disk(
        self,
        digest: str,
        *,
        expected_size: int | None = None,
    ) -> int | None:
        target = self.blob_path(digest)
        if not target.exists():
            return None
        actual_sha, actual_size = _hash_file_streaming(
            target, chunk_size=self._chunk_size
        )
        if actual_sha != digest or (
            expected_size is not None and actual_size != expected_size
        ):
            target.unlink(missing_ok=True)
            return None
        return actual_size

    def _download_and_commit_unlocked(
        self,
        spec: WeightArtifactSpec,
        *,
        downloader: DownloadOpener | None = None,
        cancel_check: Callable[[], bool] | None = None,
    ) -> tuple[int, int]:
        if not spec.source_url:
            raise ArtifactCacheError(f"权重 {spec.path} 未声明下载地址 source_url")

        digest = normalize_sha256(spec.sha256, label=f"权重 {spec.path} sha256")
        part = self.part_path(digest)
        opener = downloader or _default_http_download_opener

        existing_bytes = 0
        if part.is_file() and not part.is_symlink():
            existing_bytes = part.stat().st_size
            if spec.size_bytes is not None and existing_bytes > spec.size_bytes:
                part.unlink(missing_ok=True)
                existing_bytes = 0
        elif part.is_symlink():
            part.unlink(missing_ok=True)

        if spec.size_bytes is not None:
            self.check_disk_space(spec.size_bytes, existing_part_bytes=existing_bytes)

        if cancel_check is not None and cancel_check():
            raise ArtifactDownloadCancelledError(f"权重 {spec.path} 下载已取消")

        resumed_from = 0
        if (
            not part.is_file()
            or spec.size_bytes is None
            or existing_bytes < spec.size_bytes
        ):
            resp = opener(spec.source_url, existing_bytes)
            try:
                if resp.status_code == 416:
                    resp.close_stream()
                    if (
                        spec.size_bytes is not None
                        and existing_bytes == spec.size_bytes
                    ):
                        resumed_from = existing_bytes
                    else:
                        part.unlink(missing_ok=True)
                        existing_bytes = 0
                        resp = opener(spec.source_url, 0)
                        if resp.status_code not in {200, 206}:
                            raise ArtifactCacheError(
                                f"下载权重 {spec.path} 重试返回意外状态码 HTTP {resp.status_code}"
                            )
                if resp.status_code == 206 and existing_bytes > 0:
                    open_mode = "ab"
                    resumed_from = existing_bytes
                elif resp.status_code == 200:
                    open_mode = "wb"
                    existing_bytes = 0
                    resumed_from = 0
                elif resp.status_code != 416:
                    raise ArtifactCacheError(
                        f"下载权重 {spec.path} 返回意外状态码 HTTP {resp.status_code}"
                    )

                if resp.status_code in {200, 206}:
                    if spec.size_bytes is None and resp.content_length is not None:
                        self.check_disk_space(
                            existing_bytes + resp.content_length,
                            existing_part_bytes=existing_bytes,
                        )
                    written = existing_bytes
                    with part.open(open_mode) as out:
                        for chunk in resp.chunks:
                            if cancel_check is not None and cancel_check():
                                out.flush()
                                os.fsync(out.fileno())
                                raise ArtifactDownloadCancelledError(
                                    f"权重 {spec.path} 下载已在 {written} 字节处取消（保留 .part 断点）"
                                )
                            if not chunk:
                                continue
                            out.write(chunk)
                            written += len(chunk)
                        out.flush()
                        os.fsync(out.fileno())
            finally:
                resp.close_stream()
        else:
            resumed_from = existing_bytes

        actual_sha, actual_size = _hash_file_streaming(
            part, chunk_size=self._chunk_size
        )
        if spec.size_bytes is not None and actual_size != spec.size_bytes:
            part.unlink(missing_ok=True)
            raise ArtifactIntegrityError(
                f"权重 {spec.path} 下载大小不匹配：期望 {spec.size_bytes} 字节，实际 {actual_size} 字节（已拒绝入缓存并清理损坏文件）。",
                expected_sha256=digest,
                actual_sha256=actual_sha,
                expected_size=spec.size_bytes,
                actual_size=actual_size,
            )
        if actual_sha != digest:
            part.unlink(missing_ok=True)
            raise ArtifactIntegrityError(
                f"权重 {spec.path} SHA-256 校验失败：期望 {digest[:16]}...，实际 {actual_sha[:16]}...（已拒绝入缓存并清理损坏文件）。",
                expected_sha256=digest,
                actual_sha256=actual_sha,
                expected_size=spec.size_bytes,
                actual_size=actual_size,
            )

        os.chmod(part, 0o644)
        os.replace(part, self.blob_path(digest))
        return actual_size, resumed_from

    def _register_owner_ref(
        self,
        *,
        owner_ref: str,
        plugin_id: str,
        plugin_version: str,
        spec: WeightArtifactSpec,
        actual_size: int,
    ) -> None:
        digest = normalize_sha256(spec.sha256)
        now = datetime.now(timezone.utc).isoformat()
        with self._lock_index():
            idx = self._read_index_unlocked()
            blobs = idx["blobs"]
            blob_entry = blobs.get(digest)
            if not isinstance(blob_entry, dict):
                blob_entry = {
                    "size_bytes": actual_size,
                    "committed_at": now,
                    "source_url": spec.source_url,
                }
                blobs[digest] = blob_entry
            else:
                blob_entry["size_bytes"] = actual_size

            refs = idx["refs"]
            owner_entry = refs.get(owner_ref)
            if not isinstance(owner_entry, dict):
                owner_entry = {
                    "plugin_id": plugin_id,
                    "version": plugin_version,
                    "digests": {},
                    "updated_at": now,
                }
                refs[owner_ref] = owner_entry
            owner_entry["plugin_id"] = plugin_id
            owner_entry["version"] = plugin_version
            owner_entry["updated_at"] = now
            digests_map = owner_entry.setdefault("digests", {})
            digests_map[digest] = {
                "weight_id": spec.id,
                "path": spec.path,
                "license": spec.license,
                "redistributable": spec.redistributable,
                "auth_scope": spec.auth_scope,
            }
            self._write_index_unlocked(idx)

    def ensure_weight(
        self,
        spec: WeightArtifactSpec,
        *,
        owner_ref: str,
        plugin_id: str,
        plugin_version: str,
        caller_auth_scopes: Sequence[str] = (),
        accepted_licenses: Sequence[str] = (),
        downloader: DownloadOpener | None = None,
        cancel_check: Callable[[], bool] | None = None,
        require_redistribution: bool = False,
        enforce_license_acceptance: bool = False,
        offline: bool = False,
    ) -> CachedWeightResult:
        """Authorize, deduplicate concurrent downloads, verify, commit, and ref-count a weight."""
        self.verify_weight_access(
            spec,
            caller_auth_scopes=caller_auth_scopes,
            accepted_licenses=accepted_licenses,
            require_redistribution=require_redistribution,
            enforce_license_acceptance=enforce_license_acceptance,
        )
        digest = normalize_sha256(spec.sha256, label=f"权重 {spec.path} sha256")
        with self._lock_digest(digest):
            cached_size = self._verify_blob_on_disk(
                digest, expected_size=spec.size_bytes
            )
            if cached_size is not None:
                self._register_owner_ref(
                    owner_ref=owner_ref,
                    plugin_id=plugin_id,
                    plugin_version=plugin_version,
                    spec=spec,
                    actual_size=cached_size,
                )
                return CachedWeightResult(
                    weight_id=spec.id,
                    path=spec.path,
                    sha256=digest,
                    size_bytes=cached_size,
                    blob_path=self.blob_path(digest),
                    cache_hit=True,
                    downloaded=False,
                    resumed_from_bytes=0,
                    license=spec.license,
                    redistributable=spec.redistributable,
                    auth_scope=spec.auth_scope,
                )

            if offline:
                raise ArtifactOfflineMissError(
                    f"当前处于离线模式，缓存中缺少已校验的权重文件：{spec.path}（sha256={digest[:12]}...）。"
                )

            actual_size, resumed_from = self._download_and_commit_unlocked(
                spec,
                downloader=downloader,
                cancel_check=cancel_check,
            )
            self._register_owner_ref(
                owner_ref=owner_ref,
                plugin_id=plugin_id,
                plugin_version=plugin_version,
                spec=spec,
                actual_size=actual_size,
            )
            return CachedWeightResult(
                weight_id=spec.id,
                path=spec.path,
                sha256=digest,
                size_bytes=actual_size,
                blob_path=self.blob_path(digest),
                cache_hit=False,
                downloaded=True,
                resumed_from_bytes=resumed_from,
                license=spec.license,
                redistributable=spec.redistributable,
                auth_scope=spec.auth_scope,
            )

    def materialize_weights_for_owner(
        self,
        weights: Sequence[WeightArtifactSpec],
        *,
        target_data_dir: Path,
        owner_ref: str,
        plugin_id: str,
        plugin_version: str,
        caller_auth_scopes: Sequence[str] = (),
        accepted_licenses: Sequence[str] = (),
        downloader: DownloadOpener | None = None,
        cancel_check: Callable[[], bool] | None = None,
        enforce_license_acceptance: bool = False,
        offline: bool = False,
        bundle_data_dir: Path | None = None,
    ) -> list[MaterializedWeight]:
        """Ensure and hardlink/copy all verified weights into an installation's data dir."""
        resolved_data = Path(target_data_dir).expanduser().absolute()
        if resolved_data.resolve() != resolved_data:
            raise ArtifactCacheError("权重目录不得使用符号链接")
        resolved_data.mkdir(mode=0o700, parents=True, exist_ok=True)
        results: list[MaterializedWeight] = []
        for spec in weights:
            rel = validate_safe_artifact_relpath(spec.path)
            dest = resolved_data / rel
            if dest.resolve() != dest:
                raise ArtifactCacheError(f"权重落盘路径不得使用符号链接：{rel}")
            local_only = spec.auth_scope == "gated:huggingface"
            local_source = None
            if local_only:
                if dest.is_file() and not self.blob_path(spec.sha256).exists():
                    local_source = dest
            elif offline and bundle_data_dir and spec.redistributable:
                local_source = bundle_data_dir / rel
            if local_source is not None and local_source.is_file():
                if local_source.resolve() != local_source:
                    raise ArtifactIntegrityError(
                        f"离线权重路径不得使用符号链接：{rel}",
                        expected_sha256=spec.sha256,
                    )
                cached = self.ingest_verified_local_file(
                    spec,
                    local_source,
                    owner_ref=owner_ref,
                    plugin_id=plugin_id,
                    plugin_version=plugin_version,
                    caller_auth_scopes=caller_auth_scopes,
                    accepted_licenses=accepted_licenses,
                    enforce_license_acceptance=enforce_license_acceptance,
                )
            else:
                cached = self.ensure_weight(
                    spec,
                    owner_ref=owner_ref,
                    plugin_id=plugin_id,
                    plugin_version=plugin_version,
                    caller_auth_scopes=caller_auth_scopes,
                    accepted_licenses=accepted_licenses,
                    downloader=downloader,
                    cancel_check=cancel_check,
                    enforce_license_acceptance=enforce_license_acceptance,
                    offline=offline or local_only,
                )
            linked = dest.exists() and dest.samefile(cached.blob_path)
            if not linked:
                dest.parent.mkdir(mode=0o755, parents=True, exist_ok=True)
                with tempfile.TemporaryDirectory(dir=dest.parent) as staging:
                    staged = Path(staging) / dest.name
                    try:
                        os.link(cached.blob_path, staged)
                        linked = True
                    except OSError as exc:
                        if exc.errno not in {
                            errno.EXDEV,
                            errno.EPERM,
                            errno.EACCES,
                            errno.EOPNOTSUPP,
                        }:
                            raise
                        shutil.copy2(cached.blob_path, staged)
                    os.replace(staged, dest)
            results.append(
                MaterializedWeight(
                    weight_id=cached.weight_id,
                    rel_path=rel,
                    destination_path=dest,
                    blob_path=cached.blob_path,
                    sha256=cached.sha256,
                    size_bytes=cached.size_bytes,
                    cache_hit=local_only or cached.cache_hit,
                    downloaded=cached.downloaded,
                    linked=linked,
                )
            )
        return results

    def ingest_verified_local_file(
        self,
        spec: WeightArtifactSpec,
        source_file: Path,
        *,
        owner_ref: str,
        plugin_id: str = "container",
        plugin_version: str = "0.0.0",
        caller_auth_scopes: Sequence[str] = (),
        accepted_licenses: Sequence[str] = (),
        enforce_license_acceptance: bool = False,
    ) -> CachedWeightResult:
        """Verify and ingest an existing local weight file (e.g. from inst-*/data) into the shared ref-counted cache."""
        self.verify_weight_access(
            spec,
            caller_auth_scopes=caller_auth_scopes,
            accepted_licenses=accepted_licenses,
            require_redistribution=False,
            enforce_license_acceptance=enforce_license_acceptance,
        )
        src = Path(source_file)
        if not src.exists() and not src.is_symlink():
            raise ArtifactOfflineMissError(f"待入库权重文件不存在：{src}")
        st = src.lstat()
        if stat.S_ISLNK(st.st_mode) or not stat.S_ISREG(st.st_mode):
            raise ArtifactIntegrityError(
                f"权重源文件必须为普通文件且禁止符号链接：{src}",
                expected_sha256=spec.sha256,
            )
        digest = normalize_sha256(spec.sha256, label=f"权重 {spec.path} sha256")
        actual_sha, actual_size = _hash_file_streaming(src, chunk_size=self._chunk_size)
        if actual_sha != digest or (
            spec.size_bytes is not None and actual_size != spec.size_bytes
        ):
            raise ArtifactIntegrityError(
                f"本地权重 {spec.path} 大小或 SHA-256 摘要校验失败",
                expected_sha256=digest,
                actual_sha256=actual_sha,
                expected_size=spec.size_bytes,
                actual_size=actual_size,
            )

        with self._lock_digest(digest):
            existing_size = self._verify_blob_on_disk(digest, expected_size=actual_size)
            cache_hit = existing_size is not None
            blob_target = self.blob_path(digest)
            if not cache_hit:
                self.blobs_dir.mkdir(mode=0o700, parents=True, exist_ok=True)
                tmp_target = self.blobs_dir / f".ingest-{digest}-{os.getpid()}.tmp"
                try:
                    shutil.copy2(src, tmp_target)
                    os.chmod(tmp_target, 0o600)
                    os.replace(tmp_target, blob_target)
                finally:
                    tmp_target.unlink(missing_ok=True)
            self._register_owner_ref(
                owner_ref=owner_ref,
                plugin_id=plugin_id,
                plugin_version=plugin_version,
                spec=spec,
                actual_size=actual_size,
            )
            return CachedWeightResult(
                weight_id=spec.id,
                path=spec.path,
                sha256=digest,
                size_bytes=actual_size,
                blob_path=blob_target,
                cache_hit=cache_hit,
                downloaded=False,
                resumed_from_bytes=0,
                license=spec.license,
                redistributable=spec.redistributable,
                auth_scope=spec.auth_scope,
            )

    def resolve_cached_weight_for_bundle(
        self,
        spec: WeightArtifactSpec,
        *,
        caller_auth_scopes: Sequence[str] = (),
        accepted_licenses: Sequence[str] = (),
    ) -> Path:
        """Resolve a verified cached blob for offline bundle export with strict license/auth checks."""
        self.verify_weight_access(
            spec,
            caller_auth_scopes=caller_auth_scopes,
            accepted_licenses=accepted_licenses,
            require_redistribution=True,
            enforce_license_acceptance=True,
        )
        digest = normalize_sha256(spec.sha256, label=f"权重 {spec.path} sha256")
        with self._lock_digest(digest):
            size = self._verify_blob_on_disk(digest, expected_size=spec.size_bytes)
            if size is None:
                raise ArtifactOfflineMissError(
                    f"离线导出未在已校验缓存中找到权重 {spec.path}（sha256={digest[:12]}...）。"
                )
            return self.blob_path(digest)

    def release_owner_refs(
        self,
        owner_ref: str,
        *,
        gc: bool = True,
    ) -> CleanupReport:
        """Release all weight references held by owner_ref and delete only unreferenced blobs."""
        if not self.index_path.is_file():
            return CleanupReport(removed_owner=owner_ref)
        with self._lock_index():
            idx = self._read_index_unlocked()
            refs = idx["refs"]
            removed = refs.pop(owner_ref, None)
            candidate_digests: list[str] = []
            if isinstance(removed, dict) and isinstance(removed.get("digests"), dict):
                candidate_digests = sorted(str(d) for d in removed["digests"].keys())
            still_referenced = {
                str(d)
                for entry in refs.values()
                if isinstance(entry, dict) and isinstance(entry.get("digests"), dict)
                for d in entry["digests"].keys()
            }
            self._write_index_unlocked(idx)

        deleted: list[str] = []
        retained: list[str] = []
        for digest in candidate_digests:
            if digest in still_referenced:
                retained.append(digest)
                continue
            if not gc:
                retained.append(digest)
                continue
            with self._lock_digest(digest):
                with self._lock_index():
                    idx_now = self._read_index_unlocked()
                    now_referenced = any(
                        isinstance(entry, dict)
                        and isinstance(entry.get("digests"), dict)
                        and digest in entry["digests"]
                        for entry in idx_now["refs"].values()
                    )
                    if now_referenced:
                        retained.append(digest)
                        continue
                    idx_now["blobs"].pop(digest, None)
                    self._write_index_unlocked(idx_now)
                self.blob_path(digest).unlink(missing_ok=True)
                deleted.append(digest)

        return CleanupReport(
            removed_owner=owner_ref,
            deleted_digests=tuple(deleted),
            retained_digests=tuple(retained),
        )

    def ref_count(self, sha256: str) -> int:
        digest = normalize_sha256(sha256)
        with self._lock_index():
            idx = self._read_index_unlocked()
            return sum(
                1
                for entry in idx["refs"].values()
                if isinstance(entry, dict)
                and isinstance(entry.get("digests"), dict)
                and digest in entry["digests"]
            )

    def list_owner_refs(self) -> dict[str, Any]:
        with self._lock_index():
            idx = self._read_index_unlocked()
            return dict(idx["refs"])
