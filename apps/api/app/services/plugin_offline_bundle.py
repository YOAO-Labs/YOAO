"""Shared target-aware manual install planner, streaming disk offline bundle builder, and export job store."""

from __future__ import annotations

from collections.abc import Callable, Iterator, Mapping, Sequence
from contextlib import contextmanager
from dataclasses import dataclass
from datetime import UTC, datetime
import fcntl
import hashlib
import json
import os
from pathlib import Path, PurePosixPath
import re
import shlex
import shutil
import stat
import tarfile
import tempfile
from typing import Any, Literal
import uuid

import httpx

from app.services.plugin_image_resolver import (
    ImageResolveError,
    ParsedOciReference,
    _DIGEST_RE,
    _OCI_MANIFEST_ACCEPT,
    _is_private_or_loopback_host,
    _registry_api_host,
    _registry_get,
    extract_plugin_metadata_from_labels,
    parse_oci_image_reference,
)

TargetArch = Literal["amd64", "arm64"]
InstallDevice = Literal["cpu", "cuda"]
BundleExecutionMode = Literal["container", "uv_venv"]
CompletenessStatus = Literal["complete", "incomplete_restricted_weights"]
ExportJobStatus = Literal["queued", "running", "succeeded", "failed", "cancelled"]
ExportJobPhase = Literal[
    "queued",
    "validating",
    "pulling",
    "exporting_artifacts",
    "packaging",
    "uploading",
    "verifying",
    "complete",
    "cancelled",
    "failed",
]

STREAM_CHUNK_BYTES = 256 * 1024
_SECRET_SCAN_OVERLAP_BYTES = 512
_MAX_METADATA_MEMBER_BYTES = 4 * 1024 * 1024
_MAX_EXPORT_EVENTS = 60

_PLUGIN_ID_RE = re.compile(r"^[a-z0-9][a-z0-9._-]{0,127}$")
_IMAGE_REF_RE = re.compile(r"^[a-zA-Z0-9][a-zA-Z0-9._:/@-]{1,511}$")
_PINNED_IMAGE_REF_RE = re.compile(
    r"^[a-zA-Z0-9][a-zA-Z0-9._:/-]{1,440}@sha256:[0-9a-f]{64}$"
)
_SHA256_HEX_RE = re.compile(r"^[0-9a-f]{64}$")
_SHELL_EXECUTABLES = frozenset({"sh", "bash", "dash", "ash", "zsh", "ksh", "fish"})
_EXECUTABLE_TOKEN_RE = re.compile(r"^[a-zA-Z0-9][a-zA-Z0-9_./-]{0,127}$")

_ARCH_UNAME_MAP: dict[TargetArch, tuple[str, ...]] = {
    "amd64": ("x86_64", "amd64"),
    "arm64": ("aarch64", "arm64"),
}

_FORBIDDEN_SECRET_PATTERNS: tuple[re.Pattern[str], ...] = (
    re.compile(r"PLUGIN_DEPLOYER_RUNNER_TOKEN\s*=\s*\S+"),
    re.compile(r"TRAINING_EXECUTOR_TOKEN\s*=\s*\S+"),
    re.compile(r"YOAO_PLUGIN_AUTH_TOKEN\s*=\s*\S+"),
    re.compile(r"ROUTE_CONTROL_TOKEN\s*=\s*\S+"),
    re.compile(r"SECRET_KEY\s*=\s*\S+"),
    re.compile(r"DATABASE_URL\s*=\s*postgresql"),
    re.compile(r"Bearer\s+[A-Za-z0-9._~+/=-]{16,}"),
    re.compile(r"yoao_tn_[A-Za-z0-9_-]{16,}"),
)


class OfflineBundleError(ValueError):
    """Raised when offline bundle parameters, contents, or security invariants fail."""


class BundleExportCancelledError(OfflineBundleError):
    """Raised when an in-flight offline bundle export is cancelled."""


@dataclass(frozen=True)
class BundleWeightSpec:
    path: str
    sha256: str | None = None
    size_bytes: int | None = None
    license: str = "Apache-2.0"
    redistributable: bool = True
    preparation_hint: str | None = None
    acquisition_instructions: str | None = None
    source_file: Path | None = None


@dataclass(frozen=True)
class BundleDiskFileSpec:
    bundle_path: str
    source_path: Path
    license: str
    mode: int = 0o644
    expected_sha256: str | None = None


def utc_now_iso() -> str:
    return datetime.now(UTC).isoformat()


def normalize_oci_architecture(raw: str | None) -> TargetArch | None:
    if not isinstance(raw, str):
        return None
    cleaned = raw.strip().lower()
    if cleaned in {"amd64", "x86_64"}:
        return "amd64"
    if cleaned in {"arm64", "aarch64"}:
        return "arm64"
    return None


def validate_bundle_relpath(raw: str) -> str:
    if not isinstance(raw, str):
        raise OfflineBundleError(f"非法离线包路径：{raw!r}")
    cleaned = raw.strip()
    if not cleaned or "\x00" in cleaned or "\\" in cleaned:
        raise OfflineBundleError(f"非法离线包路径：{raw!r}")
    if cleaned.startswith("/") or cleaned.startswith("~"):
        raise OfflineBundleError(f"离线包路径禁止使用绝对路径：{raw!r}")
    posix = PurePosixPath(cleaned)
    if posix.is_absolute() or any(part in {"..", "", "."} for part in posix.parts):
        raise OfflineBundleError(f"离线包路径包含路径穿越片段：{raw!r}")
    return posix.as_posix()


def _validate_plugin_id(plugin_id: str) -> str:
    if not isinstance(plugin_id, str):
        raise OfflineBundleError(f"无效的插件标识：{plugin_id!r}")
    cleaned = plugin_id.strip().lower()
    if not _PLUGIN_ID_RE.fullmatch(cleaned):
        raise OfflineBundleError(f"无效的插件标识：{plugin_id!r}")
    return cleaned


def _validate_pinned_image_ref(image_ref: str) -> str:
    if not isinstance(image_ref, str):
        raise OfflineBundleError(f"无效的容器镜像引用：{image_ref!r}")
    cleaned = image_ref.strip()
    if (
        not cleaned
        or not _IMAGE_REF_RE.fullmatch(cleaned)
        or any(ch in cleaned for ch in ("\n", "\r", "\x00", ";", "|", "&", "$", "`"))
    ):
        raise OfflineBundleError(f"无效的容器镜像引用：{image_ref!r}")
    if not _PINNED_IMAGE_REF_RE.fullmatch(cleaned):
        raise OfflineBundleError(
            f"容器安装命令与离线包必须使用已解析的 @sha256 不可变摘要引用：{image_ref!r}"
        )
    return cleaned


def _validate_optional_sha256(raw: str | None, *, label: str) -> str | None:
    if raw is None:
        return None
    cleaned = raw.strip().lower()
    if not cleaned:
        return None
    if cleaned.startswith("sha256:"):
        cleaned = cleaned.split(":", 1)[1]
    if not _SHA256_HEX_RE.fullmatch(cleaned):
        raise OfflineBundleError(f"{label} 必须为 64 位小写十六进制 SHA-256 摘要")
    return cleaned


def _validate_license_label(raw: str | None, *, fallback: str = "Apache-2.0") -> str:
    cleaned = (raw or "").strip()
    if not cleaned:
        cleaned = fallback
    if any(ch in cleaned for ch in ("\x00", "\r", "\n")):
        raise OfflineBundleError("许可协议标识包含非法控制字符")
    return cleaned[:128]


def validate_manifest_entrypoint(
    entrypoint: Sequence[str],
    *,
    package_dir: Path | None = None,
) -> list[str]:
    if not isinstance(entrypoint, Sequence) or isinstance(entrypoint, (str, bytes)):
        raise OfflineBundleError("uv_venv 启动入口必须为非空参数数组")
    tokens = [str(item).strip() for item in entrypoint if str(item).strip()]
    if not tokens or len(tokens) > 64:
        raise OfflineBundleError("uv_venv 插件清单必须声明 1..64 个启动入口参数")
    first = tokens[0]
    exe_name = PurePosixPath(first).name.lower()
    if exe_name in _SHELL_EXECUTABLES or not _EXECUTABLE_TOKEN_RE.fullmatch(first):
        raise OfflineBundleError(
            f"uv_venv 启动入口禁止调用 shell 或非法可执行名：{first!r}"
        )
    if any(arg in {"-c", "-e", "--eval"} for arg in tokens[1:]):
        raise OfflineBundleError("uv_venv 启动入口禁止使用内联脚本执行参数")
    if exe_name.startswith("python") and any(
        arg.startswith("-") and not arg.startswith("--") and "c" in arg[1:]
        for arg in tokens[1:]
    ):
        raise OfflineBundleError("uv_venv 启动入口禁止使用 python -c")

    resolved_root = package_dir.resolve() if package_dir is not None else None
    for token in tokens:
        if any(ch in token for ch in ("\x00", "\n", "\r")) or any(
            ord(ch) > 0x7E for ch in token
        ):
            raise OfflineBundleError(
                f"uv_venv 启动入口参数必须为单行 ASCII 字符：{token!r}"
            )
        if token.startswith("/"):
            raise OfflineBundleError(
                f"uv_venv 离线启动入口禁止硬编码绝对路径：{token!r}"
            )
        if ".." in PurePosixPath(token).parts or "\\" in token:
            raise OfflineBundleError(f"uv_venv 启动入口禁止包含路径逃逸片段：{token!r}")
        if resolved_root is not None and not token.startswith("-"):
            candidate = package_dir / token  # type: ignore[operator]
            if candidate.exists() or candidate.is_symlink():
                if candidate.is_symlink():
                    raise OfflineBundleError(
                        f"uv_venv 启动入口禁止指向符号链接：{token!r}"
                    )
                resolved_target = candidate.resolve()
                if (
                    resolved_target != resolved_root
                    and resolved_root not in resolved_target.parents
                ):
                    raise OfflineBundleError(
                        f"uv_venv 启动入口越出包目录边界：{token!r}"
                    )
    return tokens


def _scan_text_for_secrets(text: str, *, relpath_label: str) -> None:
    for pattern in _FORBIDDEN_SECRET_PATTERNS:
        if pattern.search(text):
            raise OfflineBundleError(
                f"检测到离线包文件 {relpath_label} 包含敏感平台凭据或密钥，已拒绝导出"
            )


def stream_hash_and_scan_file(
    file_path: Path,
    *,
    relpath_label: str,
    cancel_check: Callable[[], bool] | None = None,
    check_secrets: bool = True,
) -> tuple[str, int]:
    """Stream a disk file in fixed chunks to compute (sha256, size_bytes) and forbid secrets."""
    try:
        st = file_path.lstat()
    except OSError as exc:
        raise OfflineBundleError(
            f"无法读取离线包源文件 {relpath_label}：{exc}"
        ) from exc
    if stat.S_ISLNK(st.st_mode) or not stat.S_ISREG(st.st_mode):
        raise OfflineBundleError(
            f"离线包源文件必须为非符号链接的普通文件：{relpath_label}"
        )

    hasher = hashlib.sha256()
    total_bytes = 0
    tail = b""
    fd = os.open(file_path, os.O_RDONLY | os.O_NOFOLLOW)
    with os.fdopen(fd, "rb") as handle:
        while True:
            if cancel_check is not None and cancel_check():
                raise BundleExportCancelledError("离线包导出已取消")
            chunk = handle.read(STREAM_CHUNK_BYTES)
            if not chunk:
                break
            hasher.update(chunk)
            total_bytes += len(chunk)
            if check_secrets:
                window = tail + chunk
                preview = window.decode("utf-8", errors="ignore")
                _scan_text_for_secrets(preview, relpath_label=relpath_label)
                tail = chunk[-_SECRET_SCAN_OVERLAP_BYTES:]
    return hasher.hexdigest(), total_bytes


def iter_disk_file_chunks(
    file_path: Path,
    *,
    chunk_size: int = STREAM_CHUNK_BYTES,
) -> Iterator[bytes]:
    """Stream a verified disk file in fixed-size chunks for HTTP responses or uploads."""
    fd = os.open(file_path, os.O_RDONLY | os.O_NOFOLLOW)
    with os.fdopen(fd, "rb") as handle:
        while True:
            chunk = handle.read(chunk_size)
            if not chunk:
                break
            yield chunk


def build_runtime_prerequisites(
    *,
    execution_mode: BundleExecutionMode,
    target_arch: TargetArch,
    device: InstallDevice,
    python_requirement: str | None = None,
) -> dict[str, Any]:
    required_commands = ["bash", "sha256sum"]
    if execution_mode == "container":
        required_commands.append("docker")
    else:
        required_commands.extend(["uv", "python3"])
    if device == "cuda":
        required_commands.append("nvidia-smi")

    return {
        "os": "linux",
        "target_arch": target_arch,
        "expected_uname_m": list(_ARCH_UNAME_MAP[target_arch]),
        "execution_mode": execution_mode,
        "device": device,
        "required_commands": required_commands,
        "container_runtime": (
            {
                "docker": ">=24.0",
                "compose_plugin_optional": ">=2.20",
                "nvidia_container_toolkit": device == "cuda",
                "pull_policy": "never",
            }
            if execution_mode == "container"
            else None
        ),
        "python_runtime": (
            {
                "uv": ">=0.4",
                "python": (python_requirement or ">=3.11").strip(),
                "offline_wheelhouse": "wheels/",
                "index_policy": "offline_no_index",
            }
            if execution_mode == "uv_venv"
            else None
        ),
        "gpu_driver_required": device == "cuda",
        "network_access_required": False,
    }


def _extract_manifest_details_from_labels(
    labels: Mapping[str, Any] | None,
) -> dict[str, Any]:
    if not isinstance(labels, Mapping):
        return {"entrypoint": None, "license": None, "weights": []}
    raw_manifest = labels.get("io.yoao.plugin.manifest")
    if not isinstance(raw_manifest, str) or not raw_manifest.strip():
        return {"entrypoint": None, "license": None, "weights": []}
    try:
        parsed = json.loads(raw_manifest)
    except ValueError:
        return {"entrypoint": None, "license": None, "weights": []}
    if not isinstance(parsed, Mapping):
        return {"entrypoint": None, "license": None, "weights": []}
    return _extract_manifest_details_from_doc(parsed)


def _extract_manifest_details_from_doc(doc: Mapping[str, Any]) -> dict[str, Any]:
    extension = (
        doc.get("extension") if isinstance(doc.get("extension"), Mapping) else {}
    )
    raw_entrypoint = doc.get("entrypoint") or extension.get("entrypoint")
    entrypoint: list[str] | None = None
    if isinstance(raw_entrypoint, Sequence) and not isinstance(
        raw_entrypoint, (str, bytes)
    ):
        try:
            entrypoint = validate_manifest_entrypoint(list(raw_entrypoint))
        except OfflineBundleError:
            entrypoint = None

    raw_license = doc.get("license")
    license_name = (
        str(raw_license).strip()
        if isinstance(raw_license, str) and raw_license.strip()
        else None
    )

    python_req = (
        doc.get("requires_python")
        or doc.get("python_requirement")
        or extension.get("requires_python")
    )
    python_requirement = (
        str(python_req).strip()
        if isinstance(python_req, str) and python_req.strip()
        else None
    )

    lockfile_sha = doc.get("lockfile_sha256") or extension.get("lockfile_sha256")
    lockfile_sha256 = (
        str(lockfile_sha).strip().lower()
        if isinstance(lockfile_sha, str)
        and _SHA256_HEX_RE.fullmatch(lockfile_sha.strip().lower())
        else None
    )

    assets_obj = doc.get("assets") if isinstance(doc.get("assets"), Mapping) else {}
    raw_weights = (
        doc.get("weights")
        or extension.get("weights")
        or assets_obj.get("weights")
        or assets_obj.get("files")
        or []
    )
    weights: list[BundleWeightSpec] = []
    if isinstance(raw_weights, Sequence) and not isinstance(raw_weights, (str, bytes)):
        for item in raw_weights:
            if not isinstance(item, Mapping):
                continue
            raw_path = item.get("path")
            if not isinstance(raw_path, str) or not raw_path.strip():
                continue
            try:
                rel_path = validate_bundle_relpath(raw_path)
            except OfflineBundleError:
                continue
            raw_sha = item.get("sha256")
            sha_val = (
                str(raw_sha).strip().lower()
                if isinstance(raw_sha, str)
                and _SHA256_HEX_RE.fullmatch(raw_sha.strip().lower())
                else None
            )
            raw_size = item.get("size_bytes")
            size_val = (
                int(raw_size)
                if isinstance(raw_size, int)
                and not isinstance(raw_size, bool)
                and raw_size >= 0
                else None
            )
            redistributable = bool(item.get("redistributable", True))
            hint = item.get("acquisition_instructions") or item.get("preparation_hint")
            hint_str = (
                str(hint).strip() if isinstance(hint, str) and hint.strip() else None
            )
            weights.append(
                BundleWeightSpec(
                    path=rel_path,
                    sha256=sha_val,
                    size_bytes=size_val,
                    license=_validate_license_label(
                        str(item["license"])
                        if isinstance(item.get("license"), str)
                        else license_name
                    ),
                    redistributable=redistributable,
                    preparation_hint=hint_str,
                    acquisition_instructions=hint_str,
                )
            )

    return {
        "entrypoint": entrypoint,
        "license": license_name,
        "python_requirement": python_requirement,
        "lockfile_sha256": lockfile_sha256,
        "weights": weights,
    }


def _pick_target_child_manifest_digest(
    manifests: Sequence[Mapping[str, Any]],
    *,
    target_arch: TargetArch,
) -> str | None:
    for item in manifests:
        if not isinstance(item, Mapping):
            continue
        annotations = item.get("annotations")
        if (
            isinstance(annotations, Mapping)
            and annotations.get("vnd.docker.reference.type") == "attestation-manifest"
        ):
            continue
        platform = item.get("platform")
        if not isinstance(platform, Mapping):
            continue
        if str(platform.get("os") or "").lower() != "linux":
            continue
        arch = normalize_oci_architecture(str(platform.get("architecture") or ""))
        digest = item.get("digest")
        if (
            arch == target_arch
            and isinstance(digest, str)
            and _DIGEST_RE.fullmatch(digest.strip())
        ):
            return digest.strip()
    return None


def _match_target_cached_image(
    parsed: ParsedOciReference,
    cached_images: Sequence[Mapping[str, Any]],
    *,
    target_arch: TargetArch,
    device: InstallDevice,
) -> dict[str, Any] | None:
    expected_tag = (
        f"{parsed.registry_host}/{parsed.repository}:{parsed.tag}"
        if parsed.tag
        else None
    )
    expected_digest_ref = (
        f"{parsed.registry_host}/{parsed.repository}@{parsed.digest}"
        if parsed.digest
        else None
    )
    for item in cached_images:
        if not isinstance(item, Mapping):
            continue
        image_val = str(item.get("image") or "").strip()
        if not _PINNED_IMAGE_REF_RE.fullmatch(image_val):
            continue
        matched = (expected_digest_ref and image_val == expected_digest_ref) or (
            expected_tag and item.get("repo_tag") == expected_tag
        )
        if not matched:
            continue
        raw_arch = item.get("architecture") or item.get("target_arch")
        if isinstance(raw_arch, str) and raw_arch.strip():
            cached_arch = normalize_oci_architecture(raw_arch)
            if cached_arch is not None and cached_arch != target_arch:
                raise ImageResolveError(
                    f"缓存镜像架构为 {cached_arch}，与请求的目标架构 {target_arch} 不匹配"
                )
        raw_dev = item.get("device")
        if isinstance(raw_dev, str) and raw_dev.strip():
            cached_dev = raw_dev.strip().lower()
            if cached_dev in {"cpu", "cuda"} and cached_dev != device:
                raise ImageResolveError(
                    f"镜像声明运行设备为 {cached_dev}，与请求的目标设备 {device} 不匹配"
                )
        return dict(item)
    return None


async def resolve_oci_image_for_target(
    image_ref: str,
    *,
    target_arch: TargetArch,
    device: InstallDevice,
    allowed_image_hosts: Sequence[str],
    cached_images: Sequence[Mapping[str, Any]] = (),
    timeout_seconds: float = 12.0,
    http_client: httpx.AsyncClient | None = None,
) -> dict[str, Any]:
    """Resolve an OCI image tag or digest strictly for (linux/target_arch, device) to @sha256."""
    parsed = parse_oci_image_reference(
        image_ref, allowed_image_hosts=allowed_image_hosts
    )
    api_host = _registry_api_host(parsed.registry_host)
    private_registry = _is_private_or_loopback_host(parsed.registry_host)
    schemes = ("http", "https") if private_registry else ("https",)

    async def _query_with_client(client: httpx.AsyncClient) -> dict[str, Any]:
        last_error: str | None = None
        for scheme in schemes:
            base = f"{scheme}://{api_host}/v2/{parsed.repository}"
            try:
                manifest_resp, token = await _registry_get(
                    client,
                    f"{base}/manifests/{parsed.reference}",
                    headers={"Accept": _OCI_MANIFEST_ACCEPT},
                    auth_token=None,
                )
            except httpx.HTTPError as exc:
                last_error = f"{scheme}://{api_host} 连接失败: {exc}"
                continue

            if manifest_resp.status_code == 404:
                raise ImageResolveError(
                    f"镜像仓库中未找到 {parsed.registry_host}/{parsed.repository}:{parsed.reference}"
                )
            if manifest_resp.status_code >= 400:
                last_error = f"镜像仓库返回 HTTP {manifest_resp.status_code}"
                continue

            raw_bytes = manifest_resp.content
            header_digest = (
                manifest_resp.headers.get("docker-content-digest") or ""
            ).strip()
            resolved_digest = (
                header_digest
                if _DIGEST_RE.fullmatch(header_digest)
                else f"sha256:{hashlib.sha256(raw_bytes).hexdigest()}"
            )

            try:
                manifest_doc = manifest_resp.json()
            except ValueError as exc:
                raise ImageResolveError(f"镜像清单 JSON 解析失败: {exc}") from None

            if isinstance(manifest_doc.get("manifests"), list):
                child_digest = _pick_target_child_manifest_digest(
                    manifest_doc["manifests"],
                    target_arch=target_arch,
                )
                if child_digest is None:
                    raise ImageResolveError(
                        f"镜像 {parsed.registry_host}/{parsed.repository}:{parsed.reference} "
                        f"未提供目标架构 linux/{target_arch} 的制品清单"
                    )
                child_resp, token = await _registry_get(
                    client,
                    f"{base}/manifests/{child_digest}",
                    headers={"Accept": _OCI_MANIFEST_ACCEPT},
                    auth_token=token,
                )
                if child_resp.status_code != 200:
                    raise ImageResolveError(
                        f"拉取目标架构 linux/{target_arch} 子清单失败（HTTP {child_resp.status_code}）"
                    )
                try:
                    manifest_doc = child_resp.json()
                except ValueError as exc:
                    raise ImageResolveError(
                        f"子镜像清单 JSON 解析失败: {exc}"
                    ) from None
                resolved_digest = child_digest

            labels: Mapping[str, Any] = {}
            config_arch: TargetArch | None = None
            config_obj = manifest_doc.get("config")
            config_digest = (
                config_obj.get("digest") if isinstance(config_obj, Mapping) else None
            )
            if isinstance(config_digest, str) and _DIGEST_RE.fullmatch(config_digest):
                blob_resp, _ = await _registry_get(
                    client,
                    f"{base}/blobs/{config_digest}",
                    headers={"Accept": "application/vnd.oci.image.config.v1+json"},
                    auth_token=token,
                )
                if blob_resp.status_code == 200:
                    try:
                        config_doc = blob_resp.json()
                    except ValueError:
                        config_doc = {}
                    if isinstance(config_doc, Mapping):
                        raw_cfg_arch = config_doc.get("architecture")
                        if isinstance(raw_cfg_arch, str) and raw_cfg_arch.strip():
                            config_arch = normalize_oci_architecture(raw_cfg_arch)
                            if config_arch != target_arch:
                                raise ImageResolveError(
                                    f"镜像实际架构为 {raw_cfg_arch!r}，与请求的目标架构 {target_arch!r} 不匹配"
                                )
                        cfg = config_doc.get("config")
                        if isinstance(cfg, Mapping) and isinstance(
                            cfg.get("Labels"), Mapping
                        ):
                            labels = cfg["Labels"]

            meta = extract_plugin_metadata_from_labels(labels)
            extra_details = _extract_manifest_details_from_labels(labels)
            img_device = meta.get("device")
            if img_device in {"cpu", "cuda"} and img_device != device:
                raise ImageResolveError(
                    f"镜像清单声明运行设备为 {img_device}，与请求的目标设备 {device} 不匹配"
                )

            return {
                "resolved_image": f"{parsed.registry_host}/{parsed.repository}@{resolved_digest}",
                "digest": resolved_digest,
                "registry_host": parsed.registry_host,
                "repository": parsed.repository,
                "tag": parsed.tag,
                "target_arch": target_arch,
                "verified_architecture": config_arch or target_arch,
                "source": "registry",
                **meta,
                **extra_details,
            }

        cached = _match_target_cached_image(
            parsed,
            cached_images,
            target_arch=target_arch,
            device=device,
        )
        if cached is not None:
            return {
                "resolved_image": cached["image"],
                "digest": cached["digest"],
                "registry_host": cached["registry_host"],
                "repository": cached["repository"],
                "tag": cached.get("tag") or parsed.tag,
                "target_arch": target_arch,
                "verified_architecture": target_arch,
                "source": "runner_cache",
                "plugin_id": cached.get("plugin_id"),
                "version": cached.get("version"),
                "display_name": cached.get("display_name"),
                "device": cached.get("device"),
                "memory_mb": cached.get("memory_mb"),
                "gpu_memory_mb": cached.get("gpu_memory_mb"),
                "models": list(cached.get("models") or []),
                "has_prepare_assets": bool(cached.get("has_prepare_assets", False)),
                "has_qualification": bool(cached.get("has_qualification", False)),
                "asset_manifest_sha256": cached.get("asset_manifest_sha256"),
                "entrypoint": None,
                "license": None,
                "python_requirement": None,
                "lockfile_sha256": None,
                "weights": [],
            }

        raise ImageResolveError(
            last_error
            or f"无法连接到镜像仓库 {parsed.registry_host} 解析目标架构镜像摘要"
        )

    if http_client is not None:
        return await _query_with_client(http_client)

    async with httpx.AsyncClient(
        timeout=timeout_seconds,
        follow_redirects=True,
        trust_env=not private_registry,
    ) as client:
        return await _query_with_client(client)


def load_catalog_plugin_metadata(
    plugin_id: str,
    *,
    catalog_cache_dir: Path | None = None,
) -> dict[str, Any] | None:
    """Load verified official catalog entry metadata for plugin_id when local cache exists."""
    from app.services.plugin_catalog_sync import (
        CACHE_FILENAME,
        plugin_catalog_cache_directory,
    )

    safe_id = _validate_plugin_id(plugin_id)
    cache_root = (
        catalog_cache_dir
        if catalog_cache_dir is not None
        else plugin_catalog_cache_directory()
    )
    cache_file = cache_root / CACHE_FILENAME
    if not cache_file.is_file() or cache_file.is_symlink():
        return None
    try:
        raw_doc = json.loads(cache_file.read_text(encoding="utf-8"))
    except (OSError, ValueError):
        return None
    if not isinstance(raw_doc, Mapping) or not isinstance(raw_doc.get("items"), list):
        return None

    for entry in raw_doc["items"]:
        if not isinstance(entry, Mapping):
            continue
        catalog_id = str(entry.get("catalog_id") or "").strip().lower()
        match_ids = {
            str(m).strip().lower()
            for m in (entry.get("match_plugin_ids") or [])
            if isinstance(m, str) and m.strip()
        }
        if safe_id != catalog_id and safe_id not in match_ids:
            continue

        manifest_details: dict[str, Any] = {
            "entrypoint": None,
            "license": None,
            "python_requirement": None,
            "lockfile_sha256": None,
            "weights": [],
        }
        raw_manifest_str = entry.get("raw_manifest_json")
        if isinstance(raw_manifest_str, str) and raw_manifest_str.strip():
            try:
                parsed_manifest = json.loads(raw_manifest_str)
                if isinstance(parsed_manifest, Mapping):
                    manifest_details = _extract_manifest_details_from_doc(
                        parsed_manifest
                    )
            except ValueError:
                pass

        artifact = entry.get("artifact")
        return {
            "catalog_id": catalog_id or safe_id,
            "version": str(entry["version"]).strip()
            if isinstance(entry.get("version"), str) and entry["version"].strip()
            else None,
            "license": _validate_license_label(
                str(entry["license"])
                if isinstance(entry.get("license"), str)
                else manifest_details.get("license")
            ),
            "source_tier": str(entry.get("source_tier") or "official"),
            "artifact": str(artifact).strip()
            if isinstance(artifact, str) and artifact.strip()
            else None,
            "repo_path": str(entry["repo_path"]).strip()
            if isinstance(entry.get("repo_path"), str) and entry["repo_path"].strip()
            else None,
            **manifest_details,
        }
    return None


def candidate_uv_package_relpaths(
    plugin_id: str,
    *,
    explicit_uv_package_dir: str | None = None,
    catalog_repo_path: str | None = None,
) -> list[str]:
    """Return prioritized relative directory candidates for locating an official uv package."""
    safe_id = _validate_plugin_id(plugin_id)
    candidates: list[str] = []

    def _add(raw_val: str | None) -> None:
        if not raw_val or not raw_val.strip():
            return
        cleaned = raw_val.strip()
        if cleaned.startswith("/") or cleaned.startswith("~"):
            return
        try:
            rel = validate_bundle_relpath(cleaned)
        except OfflineBundleError:
            return
        if rel not in candidates:
            candidates.append(rel)

    _add(explicit_uv_package_dir)
    _add(catalog_repo_path)
    _add(safe_id)
    _add(f"plugins/{safe_id}")
    _add(f"plugins/inference/{safe_id}")

    slug = safe_id
    for prefix in ("yoao.inference.", "yoao.infer.", "yoao."):
        if slug.startswith(prefix) and len(slug) > len(prefix):
            slug = slug[len(prefix) :]
            break
    else:
        if "." in slug:
            slug = slug.rsplit(".", 1)[-1]
    if slug and slug != safe_id:
        _add(slug)
        _add(f"plugins/{slug}")
        _add(f"plugins/inference/{slug}")

    return candidates


def resolve_uv_package_metadata(
    package_dir: Path,
    *,
    allowed_roots: Sequence[str | Path],
) -> dict[str, Any]:
    """Validate an official uv plugin directory and extract its real entrypoint, lockfile, and weights."""
    from yoao._plugin_uv import UvPluginError, validate_uv_package_source

    try:
        validated = validate_uv_package_source(
            package_dir,
            source_tier="official",
            allowed_roots=allowed_roots,
        )
    except UvPluginError as exc:
        raise OfflineBundleError(str(exc)) from exc

    manifest_doc: dict[str, Any] = {}
    for candidate_name in ("yoao-plugin.json", "plugin-manifest.json"):
        candidate = validated.package_dir / candidate_name
        if candidate.is_file() and not candidate.is_symlink():
            try:
                loaded = json.loads(candidate.read_text(encoding="utf-8"))
                if isinstance(loaded, dict):
                    manifest_doc = loaded
            except (OSError, ValueError):
                pass
            break

    details = _extract_manifest_details_from_doc(manifest_doc)
    assert validated.manifest.entrypoint is not None
    entrypoint = validate_manifest_entrypoint(
        validated.manifest.entrypoint,
        package_dir=validated.package_dir,
    )
    return {
        "plugin_id": validated.manifest.plugin_id,
        "version": validated.manifest.version,
        "device": validated.manifest.resource.device,
        "license": _validate_license_label(details.get("license")),
        "entrypoint": entrypoint,
        "entrypoint_sha256": validated.entrypoint_sha256,
        "lockfile_name": validated.lockfile_path.name,
        "lockfile_sha256": validated.lockfile_sha256,
        "python_requirement": details.get("python_requirement"),
        "weights": details.get("weights") or [],
        "package_dir": validated.package_dir,
    }


def _build_uv_runtime_argv(
    entrypoint: Sequence[str],
    *,
    venv_bin_prefix: str,
    host_port: int,
) -> list[str]:
    tokens = validate_manifest_entrypoint(entrypoint)
    first = tokens[0]
    rest = list(tokens[1:])
    if first in {"python", "python3"}:
        argv = [f"{venv_bin_prefix}/python", *rest]
    else:
        argv = [f"{venv_bin_prefix}/{PurePosixPath(first).name}", *rest]
    if "--host" not in argv:
        argv.extend(["--host", "0.0.0.0"])
    if "--port" not in argv:
        argv.extend(["--port", str(host_port)])
    return argv


def _serialize_weight_spec(weight: BundleWeightSpec) -> dict[str, Any]:
    rel = validate_bundle_relpath(weight.path)
    sha = _validate_optional_sha256(weight.sha256, label=f"权重 {rel} sha256")
    if weight.size_bytes is not None and (
        isinstance(weight.size_bytes, bool)
        or not isinstance(weight.size_bytes, int)
        or weight.size_bytes < 0
    ):
        raise OfflineBundleError(f"权重 {rel} size_bytes 必须为非负整数")
    license_label = _validate_license_label(weight.license)
    raw_instructions = weight.acquisition_instructions or weight.preparation_hint
    default_restricted_hint = (
        f"该权重受许可协议（{license_label}）限制不可随包再分发；"
        f"请按上游合法授权渠道下载后放置于目标机离线包解压目录 data/{rel}，"
        "start-offline.sh 启动前将强制核验其字节大小与 SHA-256 摘要。"
    )
    instructions = (
        raw_instructions.strip()
        if isinstance(raw_instructions, str) and raw_instructions.strip()
        else (None if weight.redistributable else default_restricted_hint)
    )
    return {
        "path": rel,
        "target_path": f"data/{rel}",
        "sha256": sha,
        "size_bytes": weight.size_bytes,
        "license": license_label,
        "redistributable": bool(weight.redistributable),
        "preparation_hint": instructions,
        "acquisition_instructions": instructions,
    }


def build_manual_install_plan(
    *,
    plugin_id: str,
    image_ref: str | None = None,
    execution_mode: BundleExecutionMode = "container",
    device: InstallDevice = "cpu",
    target_arch: TargetArch = "amd64",
    host_port: int = 8005,
    container_port: int = 8000,
    uv_package_dir: str | None = None,
    uv_entrypoint: Sequence[str] | None = None,
    uv_lockfile_name: str | None = None,
    uv_lockfile_sha256: str | None = None,
    python_requirement: str | None = None,
    plugin_version: str | None = None,
    plugin_license: str = "Apache-2.0",
    weights: Sequence[BundleWeightSpec] = (),
) -> dict[str, Any]:
    """Build shared target-aware online commands and offline startup specification."""
    safe_id = _validate_plugin_id(plugin_id)
    if execution_mode not in {"container", "uv_venv"}:
        raise OfflineBundleError(f"不支持的执行交付方式：{execution_mode!r}")
    if device not in {"cpu", "cuda"}:
        raise OfflineBundleError(f"不支持的设备类型：{device!r}")
    if target_arch not in {"amd64", "arm64"}:
        raise OfflineBundleError(f"不支持的目标架构：{target_arch!r}")
    if (
        isinstance(host_port, bool)
        or not isinstance(host_port, int)
        or not (1 <= host_port <= 65535)
    ):
        raise OfflineBundleError("host_port 必须为 1..65535 的整数")
    if (
        isinstance(container_port, bool)
        or not isinstance(container_port, int)
        or not (1 <= container_port <= 65535)
    ):
        raise OfflineBundleError("container_port 必须为 1..65535 的整数")

    normalized_license = _validate_license_label(plugin_license)
    validated_lock_sha = _validate_optional_sha256(
        uv_lockfile_sha256, label="uv 依赖锁文件 sha256"
    )
    normalized_lock_name: str | None = None
    if uv_lockfile_name is not None and uv_lockfile_name.strip():
        cleaned_lock = uv_lockfile_name.strip()
        if cleaned_lock not in {"uv.lock", "requirements.lock"}:
            raise OfflineBundleError(f"不支持的 uv 锁文件名：{cleaned_lock!r}")
        normalized_lock_name = cleaned_lock

    resolved_image: str | None = None
    if image_ref is not None and image_ref.strip():
        resolved_image = _validate_pinned_image_ref(image_ref)
    elif execution_mode == "container":
        raise OfflineBundleError(
            "容器交付必须提供已按目标架构解析的 @sha256 不可变镜像摘要"
        )

    validated_entrypoint: list[str] | None = None
    if uv_entrypoint is not None:
        validated_entrypoint = validate_manifest_entrypoint(uv_entrypoint)
    elif execution_mode == "uv_venv":
        raise OfflineBundleError(
            "uv_venv 交付必须使用插件清单解析的真实启动入口 entrypoint，禁止回退到硬编码默认命令"
        )

    container_name = f"yoao-manual-{safe_id.replace('.', '-')}"
    docker_command: str | None = None
    compose_yaml: str | None = None
    if resolved_image is not None:
        docker_parts = [
            "docker",
            "run",
            "-d",
            "--name",
            container_name,
            "--restart",
            "unless-stopped",
            "--platform",
            f"linux/{target_arch}",
            "--cap-drop",
            "ALL",
            "--security-opt",
            "no-new-privileges:true",
            "-p",
            f"{host_port}:{container_port}",
            "-e",
            "YOAO_PLUGIN_DATA_DIR=/var/lib/yoao-plugin",
            "-e",
            f"YOAO_PLUGIN_DEVICE={device}",
            "-v",
            "./data:/var/lib/yoao-plugin",
        ]
        if device == "cuda":
            docker_parts.extend(["--gpus", "all"])
        docker_parts.append(resolved_image)
        docker_command = " ".join(shlex.quote(part) for part in docker_parts)

        gpu_block = ""
        if device == "cuda":
            gpu_block = (
                "    deploy:\n"
                "      resources:\n"
                "        reservations:\n"
                "          devices:\n"
                "            - driver: nvidia\n"
                "              count: 1\n"
                "              capabilities: [gpu]\n"
            )
        compose_yaml = (
            "services:\n"
            f"  {container_name}:\n"
            f"    image: {resolved_image}\n"
            f"    platform: linux/{target_arch}\n"
            "    pull_policy: never\n"
            "    restart: unless-stopped\n"
            "    cap_drop:\n"
            "      - ALL\n"
            "    security_opt:\n"
            "      - no-new-privileges:true\n"
            "    ports:\n"
            f'      - "{host_port}:{container_port}"\n'
            "    environment:\n"
            "      YOAO_PLUGIN_DATA_DIR: /var/lib/yoao-plugin\n"
            f"      YOAO_PLUGIN_DEVICE: {device}\n"
            "    volumes:\n"
            "      - ./data:/var/lib/yoao-plugin\n"
            f"{gpu_block}"
        )

    pkg_dir_label = (
        validate_bundle_relpath(uv_package_dir)
        if uv_package_dir and uv_package_dir.strip()
        else f"plugins/{safe_id}"
    )
    uv_command: str | None = None
    if validated_entrypoint is not None:
        lock_name = normalized_lock_name or "uv.lock"
        if lock_name == "requirements.lock":
            install_step = (
                "uv pip install --python .venv/bin/python -r requirements.lock"
            )
        else:
            install_step = "uv sync --frozen --no-dev"
        lock_verify_step = (
            f"echo {shlex.quote(f'{validated_lock_sha}  {lock_name}')} | sha256sum -c - && "
            if validated_lock_sha
            else ""
        )
        cuda_prefix = (
            ""
            if device == "cuda"
            else "CUDA_VISIBLE_DEVICES='' NVIDIA_VISIBLE_DEVICES=void "
        )
        runtime_argv = _build_uv_runtime_argv(
            validated_entrypoint,
            venv_bin_prefix=".venv/bin",
            host_port=host_port,
        )
        quoted_argv = " ".join(shlex.quote(part) for part in runtime_argv)
        uv_command = (
            f"cd {shlex.quote(pkg_dir_label)} && "
            f"{lock_verify_step}"
            "UV_PROJECT_ENVIRONMENT=.venv uv venv --no-project .venv && "
            f"UV_PROJECT_ENVIRONMENT=.venv {install_step} && "
            f"{cuda_prefix}YOAO_PLUGIN_DATA_DIR=./data YOAO_PLUGIN_DEVICE={device} "
            f"YOAO_PLUGIN_PORT={host_port} {quoted_argv}"
        )

    restricted_weights: list[dict[str, Any]] = []
    redistributable_weights: list[dict[str, Any]] = []
    for weight in weights:
        serialized = _serialize_weight_spec(weight)
        if serialized["redistributable"]:
            redistributable_weights.append(serialized)
        else:
            restricted_weights.append(serialized)

    complete = len(restricted_weights) == 0
    completeness_status: CompletenessStatus = (
        "complete" if complete else "incomplete_restricted_weights"
    )
    runtime_prerequisites = build_runtime_prerequisites(
        execution_mode=execution_mode,
        target_arch=target_arch,
        device=device,
        python_requirement=python_requirement,
    )

    planned_files: list[dict[str, Any]] = []
    if execution_mode == "container":
        image_digest_hex = (
            resolved_image.split("@sha256:", 1)[1]
            if resolved_image and "@sha256:" in resolved_image
            else None
        )
        planned_files.append(
            {
                "path": "image.tar",
                "role": "container_image_archive",
                "size_bytes": None,
                "sha256": image_digest_hex,
                "license": normalized_license,
                "included": True,
            }
        )
        planned_files.append(
            {
                "path": "docker-compose.yml",
                "role": "startup_config",
                "size_bytes": len(compose_yaml.encode("utf-8"))
                if compose_yaml
                else None,
                "sha256": hashlib.sha256(compose_yaml.encode("utf-8")).hexdigest()
                if compose_yaml
                else None,
                "license": normalized_license,
                "included": True,
            }
        )
    else:
        lock_rel = f"package/{normalized_lock_name or 'uv.lock'}"
        planned_files.append(
            {
                "path": "package/yoao-plugin.json",
                "role": "uv_plugin_manifest",
                "size_bytes": None,
                "sha256": None,
                "license": normalized_license,
                "included": True,
            }
        )
        planned_files.append(
            {
                "path": lock_rel,
                "role": "uv_lockfile",
                "size_bytes": None,
                "sha256": validated_lock_sha,
                "license": normalized_license,
                "included": True,
            }
        )
        planned_files.append(
            {
                "path": "wheels/",
                "role": "offline_wheelhouse",
                "size_bytes": None,
                "sha256": None,
                "license": normalized_license,
                "included": True,
            }
        )

    for item in redistributable_weights:
        planned_files.append(
            {
                "path": item["target_path"],
                "role": "redistributable_weight",
                "size_bytes": item["size_bytes"],
                "sha256": item["sha256"],
                "license": item["license"],
                "included": True,
            }
        )
    for item in restricted_weights:
        planned_files.append(
            {
                "path": item["target_path"],
                "role": "restricted_weight_external",
                "size_bytes": item["size_bytes"],
                "sha256": item["sha256"],
                "license": item["license"],
                "included": False,
            }
        )
    planned_files.extend(
        [
            {
                "path": "start-offline.sh",
                "role": "offline_startup_script",
                "size_bytes": None,
                "sha256": None,
                "license": normalized_license,
                "included": True,
            },
            {
                "path": "README-OFFLINE.md",
                "role": "offline_guide",
                "size_bytes": None,
                "sha256": None,
                "license": normalized_license,
                "included": True,
            },
            {
                "path": "SHA256SUMS",
                "role": "checksum_manifest",
                "size_bytes": None,
                "sha256": None,
                "license": normalized_license,
                "included": True,
            },
        ]
    )

    return {
        "plugin_id": safe_id,
        "plugin_version": plugin_version,
        "plugin_license": normalized_license,
        "execution_mode": execution_mode,
        "resolved_image": resolved_image,
        "device": device,
        "target_arch": target_arch,
        "host_port": host_port,
        "container_port": container_port,
        "uv_package_dir": pkg_dir_label,
        "uv_entrypoint": validated_entrypoint,
        "uv_lockfile_name": normalized_lock_name,
        "uv_lockfile_sha256": validated_lock_sha,
        "python_requirement": python_requirement,
        "runtime_prerequisites": runtime_prerequisites,
        "docker_command": docker_command,
        "compose_yaml": compose_yaml,
        "uv_command": uv_command,
        "redistributable_weights": redistributable_weights,
        "restricted_weights": restricted_weights,
        "planned_files": planned_files,
        "complete": complete,
        "completeness_status": completeness_status,
        "contains_platform_secrets": False,
        "next_step_hint": (
            f"在目标机启动服务后，回到 YOAO「连接已有服务」直接填写 <目标机IP>:{host_port} 即可完成接入与预标注。"
        ),
    }


async def resolve_plugin_delivery_target(
    *,
    plugin_id: str,
    execution_mode: BundleExecutionMode = "container",
    image_ref: str | None = None,
    device: InstallDevice = "cpu",
    target_arch: TargetArch = "amd64",
    host_port: int = 8005,
    container_port: int = 8000,
    uv_package_dir: str | None = None,
    uv_entrypoint: Sequence[str] | None = None,
    uv_lockfile_name: str | None = None,
    uv_lockfile_sha256: str | None = None,
    python_requirement: str | None = None,
    weights: Sequence[BundleWeightSpec] = (),
    online_nodes: Sequence[Mapping[str, Any]] = (),
    catalog_cache_dir: Path | None = None,
    oci_http_client: httpx.AsyncClient | None = None,
) -> dict[str, Any]:
    """Single resolution engine shared by manual commands and Runner-built offline bundles."""
    safe_id = _validate_plugin_id(plugin_id)
    catalog_meta = load_catalog_plugin_metadata(
        safe_id, catalog_cache_dir=catalog_cache_dir
    )

    plugin_version: str | None = (
        catalog_meta.get("version") if catalog_meta is not None else None
    )
    plugin_license: str = (
        catalog_meta.get("license")
        if catalog_meta is not None and catalog_meta.get("license")
        else "Apache-2.0"
    )
    resolved_entrypoint: list[str] | None = (
        validate_manifest_entrypoint(uv_entrypoint)
        if uv_entrypoint is not None
        else (catalog_meta.get("entrypoint") if catalog_meta is not None else None)
    )
    resolved_lock_name: str | None = uv_lockfile_name
    resolved_lock_sha: str | None = uv_lockfile_sha256 or (
        catalog_meta.get("lockfile_sha256") if catalog_meta is not None else None
    )
    resolved_python_req: str | None = python_requirement or (
        catalog_meta.get("python_requirement") if catalog_meta is not None else None
    )
    merged_weights: list[BundleWeightSpec] = list(weights) or list(
        (catalog_meta.get("weights") or []) if catalog_meta is not None else []
    )
    resolved_uv_dir_label: str | None = uv_package_dir

    allowed_hosts = sorted(
        {
            str(h).strip().lower()
            for node in online_nodes
            for h in (node.get("allowed_image_hosts") or [])
            if isinstance(h, str) and h.strip()
        }
    )
    cached_images = [
        item
        for node in online_nodes
        for item in (node.get("catalog_images") or [])
        if isinstance(item, Mapping)
    ]
    allowed_build_roots = sorted(
        {
            str(r).strip()
            for node in online_nodes
            for r in (node.get("allowed_build_roots") or [])
            if isinstance(r, str) and r.strip()
        }
    )

    candidate_image = (
        image_ref.strip()
        if isinstance(image_ref, str) and image_ref.strip()
        else (
            str(catalog_meta["artifact"]).strip()
            if catalog_meta is not None and catalog_meta.get("artifact")
            else None
        )
    )

    resolved_image: str | None = None
    if execution_mode == "container" or (
        candidate_image is not None and execution_mode != "uv_venv"
    ):
        if not candidate_image:
            raise OfflineBundleError(
                f"插件 {safe_id} 未声明可用容器镜像制品，无法生成容器启动命令或离线镜像包"
            )
        if _PINNED_IMAGE_REF_RE.fullmatch(candidate_image) and not allowed_hosts:
            resolved_image = candidate_image
        else:
            if not allowed_hosts:
                raise ImageResolveError(
                    "当前无在线部署节点提供允许镜像源白名单，无法将未固定标签解析为 @sha256 摘要"
                )
            resolved_doc = await resolve_oci_image_for_target(
                candidate_image,
                target_arch=target_arch,
                device=device,
                allowed_image_hosts=allowed_hosts,
                cached_images=cached_images,
                http_client=oci_http_client,
            )
            resolved_image = str(resolved_doc["resolved_image"])
            if not plugin_version and resolved_doc.get("version"):
                plugin_version = str(resolved_doc["version"])
            if resolved_doc.get("license"):
                plugin_license = _validate_license_label(str(resolved_doc["license"]))
            if resolved_entrypoint is None and resolved_doc.get("entrypoint"):
                resolved_entrypoint = list(resolved_doc["entrypoint"])
            if not merged_weights and resolved_doc.get("weights"):
                merged_weights = list(resolved_doc["weights"])

    catalog_repo_path = (
        str(catalog_meta["repo_path"]).strip()
        if catalog_meta is not None and catalog_meta.get("repo_path")
        else None
    )
    uv_candidates = candidate_uv_package_relpaths(
        safe_id,
        explicit_uv_package_dir=uv_package_dir,
        catalog_repo_path=catalog_repo_path,
    )

    if execution_mode == "uv_venv" or (
        uv_package_dir and allowed_build_roots and resolved_entrypoint is None
    ):
        matched_pkg_path: Path | None = None
        if uv_package_dir and Path(uv_package_dir.strip()).is_absolute():
            matched_pkg_path = Path(uv_package_dir.strip())
        elif uv_package_dir and uv_package_dir.strip():
            rel_pkg = validate_bundle_relpath(uv_package_dir)
            resolved_uv_dir_label = rel_pkg
            for root in allowed_build_roots:
                cand = Path(root) / rel_pkg
                if cand.is_dir():
                    matched_pkg_path = cand
                    break
        else:
            for root in allowed_build_roots:
                for rel_cand in uv_candidates:
                    cand = Path(root) / rel_cand
                    if (cand / "yoao-plugin.json").is_file() or (
                        cand / "plugin-manifest.json"
                    ).is_file():
                        matched_pkg_path = cand
                        resolved_uv_dir_label = rel_cand
                        break
                if matched_pkg_path is not None:
                    break
            if matched_pkg_path is None:
                for root in allowed_build_roots:
                    for rel_cand in uv_candidates:
                        cand = Path(root) / rel_cand
                        if cand.is_dir():
                            matched_pkg_path = cand
                            resolved_uv_dir_label = rel_cand
                            break
                    if matched_pkg_path is not None:
                        break

        if matched_pkg_path is not None and allowed_build_roots:
            uv_meta = resolve_uv_package_metadata(
                matched_pkg_path,
                allowed_roots=allowed_build_roots,
            )
            if uv_meta["device"] in {"cpu", "cuda"} and uv_meta["device"] != device:
                raise OfflineBundleError(
                    f"uv 插件包清单声明运行设备为 {uv_meta['device']}，与请求的目标设备 {device} 不匹配"
                )
            resolved_entrypoint = list(uv_meta["entrypoint"])
            resolved_lock_name = str(uv_meta["lockfile_name"])
            resolved_lock_sha = str(uv_meta["lockfile_sha256"])
            plugin_version = plugin_version or uv_meta.get("version")
            plugin_license = uv_meta.get("license") or plugin_license
            resolved_python_req = resolved_python_req or uv_meta.get(
                "python_requirement"
            )
            if not merged_weights and uv_meta.get("weights"):
                merged_weights = list(uv_meta["weights"])
            if (
                resolved_uv_dir_label is None
                or Path(resolved_uv_dir_label).is_absolute()
            ):
                resolved_uv_dir_label = (
                    catalog_repo_path or uv_candidates[0]
                    if uv_candidates
                    else f"plugins/{safe_id}"
                )
        elif resolved_uv_dir_label is None:
            resolved_uv_dir_label = catalog_repo_path or f"plugins/{safe_id}"

        if execution_mode == "uv_venv" and resolved_entrypoint is None:
            raise OfflineBundleError(
                f"无法为插件 {safe_id} 解析已验证的 uv_venv 清单启动入口（entrypoint），拒绝回退硬编码命令"
            )
        if (
            execution_mode == "container"
            and candidate_image
            and resolved_image is None
            and _PINNED_IMAGE_REF_RE.fullmatch(candidate_image)
        ):
            resolved_image = candidate_image
    elif (
        execution_mode == "uv_venv"
        and candidate_image
        and _PINNED_IMAGE_REF_RE.fullmatch(candidate_image)
    ):
        resolved_image = candidate_image

    plan = build_manual_install_plan(
        plugin_id=safe_id,
        image_ref=resolved_image,
        execution_mode=execution_mode,
        device=device,
        target_arch=target_arch,
        host_port=host_port,
        container_port=container_port,
        uv_package_dir=resolved_uv_dir_label,
        uv_entrypoint=resolved_entrypoint,
        uv_lockfile_name=resolved_lock_name,
        uv_lockfile_sha256=resolved_lock_sha,
        python_requirement=resolved_python_req,
        plugin_version=plugin_version,
        plugin_license=plugin_license,
        weights=merged_weights,
    )
    plan["explicit_uv_package_dir"] = (
        uv_package_dir.strip()
        if isinstance(uv_package_dir, str) and uv_package_dir.strip()
        else None
    )
    plan["catalog_repo_path"] = catalog_repo_path
    plan["uv_package_candidates"] = uv_candidates
    if matched_abs := (
        str(matched_pkg_path)
        if "matched_pkg_path" in locals() and matched_pkg_path is not None
        else None
    ):
        plan["resolved_uv_source_path"] = matched_abs
    return plan


def render_start_offline_script(plan: Mapping[str, Any]) -> str:
    """Render target-host offline startup script verifying arch, SHA256SUMS, and restricted weights."""
    target_arch: TargetArch = plan["target_arch"]
    device: InstallDevice = plan["device"]
    execution_mode: BundleExecutionMode = plan["execution_mode"]
    host_port = int(plan["host_port"])
    container_port = int(plan["container_port"])
    plugin_id = str(plan["plugin_id"])
    expected_unames = " ".join(_ARCH_UNAME_MAP[target_arch])

    lines: list[str] = [
        "#!/usr/bin/env bash",
        "set -euo pipefail",
        'BUNDLE_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"',
        'cd "$BUNDLE_DIR"',
        "",
        "FOREGROUND=0",
        'for arg in "$@"; do',
        '  case "$arg" in',
        "    --foreground) FOREGROUND=1 ;;",
        '    *) echo "未知参数: $arg（仅支持 --foreground）" >&2; exit 2 ;;',
        "  esac",
        "done",
        "",
        'HOST_ARCH="$(uname -m)"',
        f'EXPECTED_ARCHES="{expected_unames}"',
        'case " $EXPECTED_ARCHES " in',
        '  *" $HOST_ARCH "*) ;;',
        (
            f'  *) echo "架构不匹配：离线包目标架构为 {target_arch}（{expected_unames}），'
            '当前主机为 $HOST_ARCH" >&2; exit 1 ;;'
        ),
        "esac",
        "",
        "if ! command -v sha256sum >/dev/null 2>&1; then",
        '  echo "缺少必需工具 sha256sum，无法离线核验交付包完整性" >&2',
        "  exit 1",
        "fi",
        "sha256sum -c SHA256SUMS",
        "mkdir -p data",
    ]

    if device == "cuda":
        lines.extend(
            [
                "if ! command -v nvidia-smi >/dev/null 2>&1; then",
                '  echo "当前离线包需要 CUDA GPU 驱动，目标机未检测到 nvidia-smi" >&2',
                "  exit 1",
                "fi",
            ]
        )

    for weight in plan.get("redistributable_weights") or []:
        target_rel = validate_bundle_relpath(str(weight["target_path"]))
        q_path = shlex.quote(target_rel)
        lines.extend(
            [
                f"if [ ! -f {q_path} ] || [ -L {q_path} ]; then",
                f'  echo "离线包缺少必需权重文件或检测到非法符号链接：{target_rel}" >&2',
                "  exit 1",
                "fi",
            ]
        )

    for weight in plan.get("restricted_weights") or []:
        target_rel = validate_bundle_relpath(str(weight["target_path"]))
        q_path = shlex.quote(target_rel)
        lic = str(weight.get("license") or "Restricted")
        instructions = str(
            weight.get("acquisition_instructions")
            or weight.get("preparation_hint")
            or f"请按许可协议获取后放入 {target_rel}"
        ).replace('"', "'")
        lines.extend(
            [
                f"if [ ! -f {q_path} ] || [ -L {q_path} ]; then",
                f'  echo "受限许可权重缺失（{target_rel}，许可：{lic}）：{instructions}" >&2',
                "  exit 1",
                "fi",
            ]
        )
        expected_size = weight.get("size_bytes")
        if isinstance(expected_size, int) and expected_size >= 0:
            lines.extend(
                [
                    f'ACTUAL_SIZE="$(wc -c < {q_path} | tr -d "[:space:]")"',
                    f'if [ "$ACTUAL_SIZE" != "{expected_size}" ]; then',
                    f'  echo "受限权重字节大小不匹配（{target_rel}）：期望 {expected_size} 字节，实际 $ACTUAL_SIZE 字节" >&2',
                    "  exit 1",
                    "fi",
                ]
            )
        expected_sha = weight.get("sha256")
        if isinstance(expected_sha, str) and _SHA256_HEX_RE.fullmatch(expected_sha):
            checksum_line = shlex.quote(f"{expected_sha}  {target_rel}")
            lines.extend(
                [
                    f"if ! printf '%s\\n' {checksum_line} | sha256sum -c - >/dev/null 2>&1; then",
                    f'  echo "受限权重 SHA-256 摘要核验失败（{target_rel}）：期望 {expected_sha}" >&2',
                    "  exit 1",
                    "fi",
                ]
            )

    if execution_mode == "container":
        resolved_image = _validate_pinned_image_ref(str(plan["resolved_image"]))
        container_name = f"yoao-manual-{plugin_id.replace('.', '-')}"
        q_img = shlex.quote(resolved_image)
        q_cname = shlex.quote(container_name)
        gpu_args = "--gpus all " if device == "cuda" else ""
        lines.extend(
            [
                "if ! command -v docker >/dev/null 2>&1; then",
                '  echo "目标机未检测到 docker 客户端，无法启动容器离线包" >&2',
                "  exit 1",
                "fi",
                'if [ ! -f "image.tar" ] || [ -L "image.tar" ]; then',
                '  echo "离线包缺少容器镜像归档 image.tar" >&2',
                "  exit 1",
                "fi",
                'LOAD_OUT="$(docker load -i image.tar)"',
                'printf "%s\\n" "$LOAD_OUT"',
                f"if ! docker image inspect {q_img} >/dev/null 2>&1; then",
                '  LOADED_REF="$(printf "%s\\n" "$LOAD_OUT" | sed -n "s/^Loaded image\\( ID\\)\\?: //p" | tail -n 1)"',
                '  if [ -n "$LOADED_REF" ]; then',
                f'    docker tag "$LOADED_REF" {q_img} 2>/dev/null || true',
                "  fi",
                "fi",
                "if docker compose version >/dev/null 2>&1; then",
                "  docker compose --file docker-compose.yml up -d --no-build --pull never",
                "else",
                f"  docker rm -f {q_cname} >/dev/null 2>&1 || true",
                (
                    f"  docker run -d --pull=never --name {q_cname} --restart unless-stopped "
                    f"--platform linux/{target_arch} --cap-drop ALL "
                    f"--security-opt no-new-privileges:true -p {host_port}:{container_port} "
                    f"-e YOAO_PLUGIN_DATA_DIR=/var/lib/yoao-plugin -e YOAO_PLUGIN_DEVICE={device} "
                    f'-v "$BUNDLE_DIR/data:/var/lib/yoao-plugin" {gpu_args}{q_img}'
                ),
                "fi",
            ]
        )
    else:
        entrypoint = validate_manifest_entrypoint(plan["uv_entrypoint"])
        lock_name = str(plan.get("uv_lockfile_name") or "uv.lock")
        lock_rel = f"package/{lock_name}"
        lock_sha = plan.get("uv_lockfile_sha256")
        runtime_argv = _build_uv_runtime_argv(
            entrypoint,
            venv_bin_prefix="$BUNDLE_DIR/.venv/bin",
            host_port=host_port,
        )
        quoted_exec = " ".join(
            f'"{part}"' if part.startswith("$BUNDLE_DIR/") else shlex.quote(part)
            for part in runtime_argv
        )
        lines.extend(
            [
                "if ! command -v uv >/dev/null 2>&1; then",
                '  echo "目标机未检测到 uv，无法构建离线虚拟环境" >&2',
                "  exit 1",
                "fi",
                'if [ ! -d "package" ] || [ ! -d "wheels" ]; then',
                '  echo "离线包缺少 package/ 或 wheels/ 离线依赖目录" >&2',
                "  exit 1",
                "fi",
                f"if [ ! -f {shlex.quote(lock_rel)} ] || [ -L {shlex.quote(lock_rel)} ]; then",
                f'  echo "离线包缺少锁定依赖文件 {lock_rel}" >&2',
                "  exit 1",
                "fi",
            ]
        )
        if isinstance(lock_sha, str) and _SHA256_HEX_RE.fullmatch(lock_sha):
            lock_check = shlex.quote(f"{lock_sha}  {lock_rel}")
            lines.extend(
                [
                    f"printf '%s\\n' {lock_check} | sha256sum -c - >/dev/null",
                ]
            )
        lines.extend(
            [
                "export UV_OFFLINE=1",
                "export UV_NO_INDEX=1",
                "export PIP_NO_INDEX=1",
                "export HF_HUB_OFFLINE=1",
                "export TRANSFORMERS_OFFLINE=1",
                "export PYTHONNOUSERSITE=1",
                'export UV_PROJECT_ENVIRONMENT="$BUNDLE_DIR/.venv"',
                'uv venv --offline --no-project --allow-existing "$BUNDLE_DIR/.venv"',
            ]
        )
        if lock_name == "uv.lock":
            lines.append(
                'if [ -f "wheels/requirements.offline.txt" ]; then\n'
                '  uv pip install --offline --no-index --find-links "$BUNDLE_DIR/wheels" '
                '--python "$BUNDLE_DIR/.venv/bin/python" -r "$BUNDLE_DIR/wheels/requirements.offline.txt"\n'
                "else\n"
                '  uv sync --frozen --no-dev --offline --no-index --find-links "$BUNDLE_DIR/wheels" '
                '--project "$BUNDLE_DIR/package"\n'
                "fi"
            )
        else:
            lines.append(
                'if [ -f "wheels/requirements.offline.txt" ]; then\n'
                '  uv pip install --offline --no-index --find-links "$BUNDLE_DIR/wheels" '
                '--python "$BUNDLE_DIR/.venv/bin/python" -r "$BUNDLE_DIR/wheels/requirements.offline.txt"\n'
                "else\n"
                '  uv pip install --offline --no-index --find-links "$BUNDLE_DIR/wheels" '
                f'--python "$BUNDLE_DIR/.venv/bin/python" -r "$BUNDLE_DIR/{lock_rel}"\n'
                "fi"
            )

        if device == "cpu":
            lines.extend(
                [
                    "export CUDA_VISIBLE_DEVICES=''",
                    "export NVIDIA_VISIBLE_DEVICES=void",
                ]
            )
        lines.extend(
            [
                'export YOAO_PLUGIN_DATA_DIR="$BUNDLE_DIR/data"',
                f"export YOAO_PLUGIN_DEVICE={shlex.quote(device)}",
                "export YOAO_PLUGIN_HOST=0.0.0.0",
                f"export YOAO_PLUGIN_PORT={host_port}",
                "mkdir -p logs",
                'if [ "$FOREGROUND" = "1" ]; then',
                '  cd "$BUNDLE_DIR/package"',
                f"  exec {quoted_exec}",
                "fi",
                "(",
                '  cd "$BUNDLE_DIR/package"',
                f'  nohup {quoted_exec} >"$BUNDLE_DIR/logs/plugin.log" 2>&1 &',
                '  echo $! >"$BUNDLE_DIR/.yoao-offline.pid"',
                ")",
                'STARTED_PID="$(cat "$BUNDLE_DIR/.yoao-offline.pid")"',
                "sleep 0.2",
                'if ! kill -0 "$STARTED_PID" 2>/dev/null; then',
                '  echo "离线 uv_venv 插件进程启动失败，最近日志：" >&2',
                '  tail -n 40 "$BUNDLE_DIR/logs/plugin.log" >&2 || true',
                "  exit 1",
                "fi",
            ]
        )

    lines.append(
        f'echo "插件服务已严格离线启动。请回到 YOAO「连接已有服务」直接填写 <目标机IP>:{host_port} 完成接入。"'
    )
    return "\n".join(lines) + "\n"


def render_offline_readme(plan: Mapping[str, Any]) -> str:
    """Render target-host offline guide without requiring manual JSON pasting or secrets."""
    execution_mode: BundleExecutionMode = plan["execution_mode"]
    target_arch: TargetArch = plan["target_arch"]
    device: InstallDevice = plan["device"]
    host_port = int(plan["host_port"])
    complete = bool(plan["complete"])
    prereqs = plan["runtime_prerequisites"]
    required_cmds = ", ".join(f"`{cmd}`" for cmd in prereqs["required_commands"])

    restricted_section = ""
    if plan["restricted_weights"]:
        items = []
        for w in plan["restricted_weights"]:
            sha_note = f"，SHA-256: `{w['sha256']}`" if w.get("sha256") else ""
            size_note = (
                f"，大小: `{w['size_bytes']}` 字节"
                if isinstance(w.get("size_bytes"), int)
                else ""
            )
            items.append(
                f"- `{w['target_path']}`（许可：`{w['license']}`{size_note}{sha_note}）："
                f"{w['acquisition_instructions']}"
            )
        restricted_section = (
            "\n## 需另行准备的受限许可权重（本包标记为不完整包）\n\n"
            + "\n".join(items)
            + "\n"
        )

    artifact_line = (
        f"- 容器镜像摘要：`{plan['resolved_image']}`（包内附 `image.tar`）\n"
        if execution_mode == "container"
        else (
            f"- uv 启动入口：`{' '.join(plan['uv_entrypoint'] or [])}`"
            f"（包内附 `package/`、锁文件与 `wheels/` 离线轮子库）\n"
        )
    )
    completeness_line = (
        "- 包完整度：`complete=true`（已包含运行制品与全部可分发必需权重）\n"
        if complete
        else "- 包完整度：`complete=false`（`incomplete_restricted_weights`，受限许可权重需按下方合法说明放置并在启动时自动校验）\n"
    )

    sections = [
        f"# YOAO 离线插件交付包：{plan['plugin_id']}\n",
        f"- 交付模式：`{execution_mode}`\n"
        f"- 目标架构：`linux/{target_arch}`\n"
        f"- 目标设备：`{device}`\n"
        f"{artifact_line}"
        f"- 默认监听端口：`{host_port}`\n"
        f"- 运行时前提命令：{required_cmds}（全程 `0` 外网请求）\n"
        f"{completeness_line}"
        "- 安全保证：包内不含任何平台密钥、部署令牌或数据库凭据，启动无需粘贴任何 JSON。\n",
        "## 离线启动步骤\n\n"
        "1. 通过 SCP 或移动介质将本压缩包传至无外网目标机并解压。\n"
        "2. 若包含受限许可权重，请按下方说明将对应权重放入解压目录下的 `data/` 对应路径。\n"
        "3. 执行 `bash start-offline.sh`（自动核验 CPU 架构、`SHA256SUMS` 与权重摘要，禁止任何隐式外网拉取）。\n"
        f"4. 回到 YOAO 网页端「连接已有服务」，只填 `<目标机IP>:{host_port}` 即可试跑与预标注。\n",
    ]
    if restricted_section:
        sections.append(restricted_section)
    if plan.get("docker_command"):
        sections.append(
            f"## 等价在线 Docker 命令\n\n```bash\n{plan['docker_command']}\n```\n"
        )
    if plan.get("uv_command"):
        sections.append(
            f"## 等价在线独立 uv 命令\n\n```bash\n{plan['uv_command']}\n```\n"
        )
    return "\n".join(sections)


def _add_disk_file_to_tar(
    tar: tarfile.TarFile,
    *,
    bundle_path: str,
    source_path: Path,
    size_bytes: int,
    mode: int = 0o644,
    cancel_check: Callable[[], bool] | None = None,
) -> None:
    if cancel_check is not None and cancel_check():
        raise BundleExportCancelledError("离线包导出已取消")
    safe_path = validate_bundle_relpath(bundle_path)
    info = tarfile.TarInfo(name=safe_path)
    info.size = size_bytes
    info.mode = mode
    info.mtime = 0
    info.uid = 0
    info.gid = 0
    info.uname = ""
    info.gname = ""
    info.type = tarfile.REGTYPE
    fd = os.open(source_path, os.O_RDONLY | os.O_NOFOLLOW)
    with os.fdopen(fd, "rb") as handle:
        tar.addfile(info, fileobj=handle)
    if cancel_check is not None and cancel_check():
        raise BundleExportCancelledError("离线包导出已取消")


def write_offline_bundle_tar_gz_to_path(
    output_path: Path,
    *,
    plan: Mapping[str, Any],
    artifact_files: Sequence[BundleDiskFileSpec],
    weight_files: Sequence[BundleWeightSpec] = (),
    acknowledge_restricted_weights: bool = False,
    cancel_check: Callable[[], bool] | None = None,
    on_progress: Callable[[int, str], None] | None = None,
) -> dict[str, Any]:
    """Stream-assemble a verifiable tar.gz offline bundle on disk without in-memory archive buffering."""
    restricted_list = list(plan.get("restricted_weights") or [])
    if restricted_list and not acknowledge_restricted_weights:
        names = ", ".join(str(item["path"]) for item in restricted_list)
        raise OfflineBundleError(
            f"离线包包含受许可限制不可再分发的权重（{names}），请先显式确认将在目标机按许可另行准备后再导出"
        )

    execution_mode: BundleExecutionMode = plan["execution_mode"]
    target_arch: TargetArch = plan["target_arch"]
    device: InstallDevice = plan["device"]
    plugin_license = _validate_license_label(
        str(plan.get("plugin_license") or "Apache-2.0")
    )

    output_abs = output_path.expanduser().absolute()
    output_abs.parent.mkdir(mode=0o700, parents=True, exist_ok=True)
    meta_stage_dir = Path(
        tempfile.mkdtemp(prefix=".bundle-meta-", dir=output_abs.parent)
    )
    fd_tmp, raw_tmp_tar = tempfile.mkstemp(
        prefix=".bundle-archive-",
        suffix=".tar.gz.part",
        dir=output_abs.parent,
    )
    os.close(fd_tmp)
    tmp_tar_path = Path(raw_tmp_tar)

    try:
        os.chmod(tmp_tar_path, 0o600)
        staged_specs: dict[str, BundleDiskFileSpec] = {}

        forbidden_restricted_paths: set[str] = set()
        for r_item in restricted_list:
            r_rel = validate_bundle_relpath(str(r_item["path"]))
            forbidden_restricted_paths.update(
                {
                    r_rel,
                    f"data/{r_rel}",
                    f"package/{r_rel}",
                    f"package/data/{r_rel}",
                }
            )
        forbidden_duplicate_weight_paths: set[str] = set()
        for d_item in plan.get("redistributable_weights") or []:
            d_rel = validate_bundle_relpath(str(d_item["path"]))
            forbidden_duplicate_weight_paths.update(
                {
                    f"package/{d_rel}",
                    f"package/data/{d_rel}",
                }
            )

        for spec in artifact_files:
            rel = validate_bundle_relpath(spec.bundle_path)
            if rel in {"bundle-manifest.json", "SHA256SUMS"}:
                raise OfflineBundleError(f"禁止覆盖保留清单文件：{rel}")
            if rel in forbidden_restricted_paths:
                raise OfflineBundleError(f"受限许可权重严禁随离线包打包分发：{rel}")
            if rel in forbidden_duplicate_weight_paths:
                raise OfflineBundleError(
                    f"权重文件必须统一打包在 data/ 目录，禁止重复打入 package/：{rel}"
                )
            if rel in staged_specs:
                raise OfflineBundleError(f"离线包成员路径重复：{rel}")
            staged_specs[rel] = BundleDiskFileSpec(
                bundle_path=rel,
                source_path=spec.source_path,
                license=_validate_license_label(spec.license, fallback=plugin_license),
                mode=spec.mode,
                expected_sha256=_validate_optional_sha256(
                    spec.expected_sha256, label=f"{rel} sha256"
                ),
            )

        if execution_mode == "container":
            if "image.tar" not in staged_specs:
                raise OfflineBundleError("容器离线包缺少必需的镜像归档文件 image.tar")
            compose_text = str(plan.get("compose_yaml") or "")
            if not compose_text.strip():
                raise OfflineBundleError("容器离线包缺少 docker-compose.yml 配置")
            compose_file = meta_stage_dir / "docker-compose.yml"
            compose_file.write_text(compose_text, encoding="utf-8")
            staged_specs["docker-compose.yml"] = BundleDiskFileSpec(
                bundle_path="docker-compose.yml",
                source_path=compose_file,
                license=plugin_license,
                mode=0o644,
            )
        else:
            has_manifest_file = any(
                p in staged_specs
                for p in ("package/yoao-plugin.json", "package/plugin-manifest.json")
            )
            has_lock_file = any(
                p in staged_specs
                for p in ("package/uv.lock", "package/requirements.lock")
            )
            has_wheelhouse = any(p.startswith("wheels/") for p in staged_specs)
            if not (has_manifest_file and has_lock_file and has_wheelhouse):
                raise OfflineBundleError(
                    "uv_venv 离线包必须包含受信任 package 清单、锁定依赖文件（uv.lock/requirements.lock）及 wheels/ 离线依赖"
                )

        weight_by_rel: dict[str, BundleWeightSpec] = {}
        for w in weight_files:
            if not w.redistributable:
                continue
            weight_by_rel[validate_bundle_relpath(w.path)] = w

        for declared in plan.get("redistributable_weights") or []:
            w_rel = validate_bundle_relpath(str(declared["path"]))
            bundle_w_path = validate_bundle_relpath(f"data/{w_rel}")
            if bundle_w_path in staged_specs:
                continue
            matched_w = weight_by_rel.get(w_rel)
            if matched_w is None or matched_w.source_file is None:
                raise OfflineBundleError(f"离线包缺少必需的可分发权重文件：{w_rel}")
            staged_specs[bundle_w_path] = BundleDiskFileSpec(
                bundle_path=bundle_w_path,
                source_path=matched_w.source_file,
                license=_validate_license_label(
                    matched_w.license or str(declared.get("license") or plugin_license)
                ),
                mode=0o644,
                expected_sha256=_validate_optional_sha256(
                    matched_w.sha256 or declared.get("sha256"),
                    label=f"权重 {w_rel} sha256",
                ),
            )

        for w_rel, w in weight_by_rel.items():
            bundle_w_path = validate_bundle_relpath(f"data/{w_rel}")
            if bundle_w_path in staged_specs:
                continue
            if w.source_file is None:
                raise OfflineBundleError(f"可分发权重 {w_rel} 未提供磁盘源文件")
            staged_specs[bundle_w_path] = BundleDiskFileSpec(
                bundle_path=bundle_w_path,
                source_path=w.source_file,
                license=_validate_license_label(w.license, fallback=plugin_license),
                mode=0o644,
                expected_sha256=_validate_optional_sha256(
                    w.sha256, label=f"权重 {w_rel} sha256"
                ),
            )

        start_script_path = meta_stage_dir / "start-offline.sh"
        start_script_path.write_text(
            render_start_offline_script(plan), encoding="utf-8"
        )
        staged_specs["start-offline.sh"] = BundleDiskFileSpec(
            bundle_path="start-offline.sh",
            source_path=start_script_path,
            license=plugin_license,
            mode=0o755,
        )

        readme_path = meta_stage_dir / "README-OFFLINE.md"
        readme_path.write_text(render_offline_readme(plan), encoding="utf-8")
        staged_specs["README-OFFLINE.md"] = BundleDiskFileSpec(
            bundle_path="README-OFFLINE.md",
            source_path=readme_path,
            license=plugin_license,
            mode=0o644,
        )

        sorted_paths = sorted(staged_specs)
        included_files: list[dict[str, Any]] = []
        measured_sizes: dict[str, int] = {}
        sha_entries: list[tuple[str, str]] = []

        total_items = max(1, len(sorted_paths))
        for idx, rel in enumerate(sorted_paths, start=1):
            spec = staged_specs[rel]
            digest, size_bytes = stream_hash_and_scan_file(
                spec.source_path,
                relpath_label=rel,
                cancel_check=cancel_check,
                check_secrets=True,
            )
            if rel == "image.tar" and size_bytes <= 0:
                raise OfflineBundleError("容器镜像归档 image.tar 不能为空文件")
            if spec.expected_sha256 and digest != spec.expected_sha256:
                raise OfflineBundleError(
                    f"离线包文件 {rel} 摘要校验失败（期望 {spec.expected_sha256}，实际 {digest}）"
                )
            measured_sizes[rel] = size_bytes
            included_files.append(
                {
                    "path": rel,
                    "size_bytes": size_bytes,
                    "sha256": digest,
                    "license": spec.license,
                }
            )
            sha_entries.append((digest, rel))
            if on_progress is not None:
                pct = 60 + int((idx / total_items) * 20)
                on_progress(pct, f"已校验离线包成员摘要：{rel}")

        complete = len(restricted_list) == 0
        completeness_status: CompletenessStatus = (
            "complete" if complete else "incomplete_restricted_weights"
        )
        lock_rel = (
            f"package/{plan.get('uv_lockfile_name') or 'uv.lock'}"
            if execution_mode == "uv_venv"
            else None
        )
        manifest_doc: dict[str, Any] = {
            "schema_version": 1,
            "plugin_id": plan["plugin_id"],
            "plugin_version": plan.get("plugin_version"),
            "plugin_license": plugin_license,
            "execution_mode": execution_mode,
            "target_arch": target_arch,
            "device": device,
            "resolved_image": plan.get("resolved_image"),
            "uv_entrypoint": plan.get("uv_entrypoint"),
            "uv_lockfile": lock_rel,
            "uv_lockfile_sha256": plan.get("uv_lockfile_sha256"),
            "host_port": int(plan["host_port"]),
            "container_port": int(plan["container_port"]),
            "complete": complete,
            "completeness_status": completeness_status,
            "contains_platform_secrets": False,
            "runtime_prerequisites": plan["runtime_prerequisites"],
            "included_files": included_files,
            "redistributable_weights": list(plan.get("redistributable_weights") or []),
            "restricted_weights": restricted_list,
        }

        manifest_file = meta_stage_dir / "bundle-manifest.json"
        manifest_text = (
            json.dumps(manifest_doc, ensure_ascii=False, indent=2, sort_keys=True)
            + "\n"
        )
        _scan_text_for_secrets(manifest_text, relpath_label="bundle-manifest.json")
        manifest_file.write_text(manifest_text, encoding="utf-8")
        manifest_sha, manifest_size = stream_hash_and_scan_file(
            manifest_file,
            relpath_label="bundle-manifest.json",
            cancel_check=cancel_check,
            check_secrets=False,
        )

        all_sha_lines = [f"{manifest_sha}  bundle-manifest.json"] + [
            f"{digest}  {rel}" for digest, rel in sha_entries
        ]
        sha_file = meta_stage_dir / "SHA256SUMS"
        sha_file.write_text("\n".join(all_sha_lines) + "\n", encoding="utf-8")
        _, sha_size = stream_hash_and_scan_file(
            sha_file,
            relpath_label="SHA256SUMS",
            cancel_check=cancel_check,
            check_secrets=False,
        )

        with tarfile.open(name=str(tmp_tar_path), mode="w:gz") as tar:
            _add_disk_file_to_tar(
                tar,
                bundle_path="bundle-manifest.json",
                source_path=manifest_file,
                size_bytes=manifest_size,
                mode=0o644,
                cancel_check=cancel_check,
            )
            _add_disk_file_to_tar(
                tar,
                bundle_path="SHA256SUMS",
                source_path=sha_file,
                size_bytes=sha_size,
                mode=0o644,
                cancel_check=cancel_check,
            )
            for idx, rel in enumerate(sorted_paths, start=1):
                spec = staged_specs[rel]
                _add_disk_file_to_tar(
                    tar,
                    bundle_path=rel,
                    source_path=spec.source_path,
                    size_bytes=measured_sizes[rel],
                    mode=spec.mode,
                    cancel_check=cancel_check,
                )
                if on_progress is not None:
                    pct = 80 + int((idx / total_items) * 15)
                    on_progress(pct, f"正在流式写入归档：{rel}")

        if cancel_check is not None and cancel_check():
            raise BundleExportCancelledError("离线包导出已取消")
        os.replace(tmp_tar_path, output_abs)
        return manifest_doc
    except Exception:
        tmp_tar_path.unlink(missing_ok=True)
        output_abs.unlink(missing_ok=True)
        raise
    finally:
        tmp_tar_path.unlink(missing_ok=True)
        shutil.rmtree(meta_stage_dir, ignore_errors=True)


def verify_offline_bundle_tar_gz_path(
    archive_path: Path,
    *,
    expected_arch: TargetArch | None = None,
) -> dict[str, Any]:
    """Stream-verify a disk tar.gz offline bundle without buffering payloads in RAM."""
    try:
        st = archive_path.lstat()
    except OSError as exc:
        raise OfflineBundleError(f"离线包文件不存在或不可读：{archive_path}") from exc
    if stat.S_ISLNK(st.st_mode) or not stat.S_ISREG(st.st_mode):
        raise OfflineBundleError(
            f"离线包路径必须为非符号链接的普通文件：{archive_path}"
        )

    member_digests: dict[str, tuple[str, int]] = {}
    small_meta_texts: dict[str, str] = {}

    with tarfile.open(name=str(archive_path), mode="r:gz") as tar:
        for member in tar:
            if (
                member.issym()
                or member.islnk()
                or member.isdev()
                or member.isfifo()
                or member.ischr()
                or member.isblk()
            ):
                raise OfflineBundleError(
                    f"离线包禁止包含符号链接或特殊设备节点：{member.name}"
                )
            if member.isdir():
                validate_bundle_relpath(member.name.rstrip("/"))
                continue
            if not member.isfile():
                raise OfflineBundleError(f"离线包包含不支持的成员类型：{member.name}")
            safe_name = validate_bundle_relpath(member.name)
            if safe_name in member_digests:
                raise OfflineBundleError(f"离线包存在重复成员路径：{safe_name}")

            extracted = tar.extractfile(member)
            if extracted is None:
                raise OfflineBundleError(f"无法读取离线包成员：{safe_name}")

            hasher = hashlib.sha256()
            size_bytes = 0
            tail = b""
            meta_chunks: list[bytes] | None = (
                [] if safe_name in {"bundle-manifest.json", "SHA256SUMS"} else None
            )
            while True:
                chunk = extracted.read(STREAM_CHUNK_BYTES)
                if not chunk:
                    break
                hasher.update(chunk)
                size_bytes += len(chunk)
                window = tail + chunk
                _scan_text_for_secrets(
                    window.decode("utf-8", errors="ignore"),
                    relpath_label=safe_name,
                )
                tail = chunk[-_SECRET_SCAN_OVERLAP_BYTES:]
                if meta_chunks is not None:
                    if size_bytes > _MAX_METADATA_MEMBER_BYTES:
                        raise OfflineBundleError(f"离线包清单文件过大：{safe_name}")
                    meta_chunks.append(chunk)

            member_digests[safe_name] = (hasher.hexdigest(), size_bytes)
            if meta_chunks is not None:
                small_meta_texts[safe_name] = b"".join(meta_chunks).decode("utf-8")

    if "bundle-manifest.json" not in small_meta_texts:
        raise OfflineBundleError("离线包缺少 bundle-manifest.json")
    if "SHA256SUMS" not in small_meta_texts:
        raise OfflineBundleError("离线包缺少 SHA256SUMS 校验清单")

    try:
        manifest = json.loads(small_meta_texts["bundle-manifest.json"])
    except ValueError as exc:
        raise OfflineBundleError(f"无效的 bundle-manifest.json JSON：{exc}") from exc
    if not isinstance(manifest, dict) or manifest.get("schema_version") != 1:
        raise OfflineBundleError("无效的 bundle-manifest.json 格式")
    if manifest.get("contains_platform_secrets") is not False:
        raise OfflineBundleError("离线包清单必须声明 contains_platform_secrets=false")

    bundle_arch = manifest.get("target_arch")
    if bundle_arch not in {"amd64", "arm64"}:
        raise OfflineBundleError(f"离线包清单 target_arch 无效：{bundle_arch!r}")
    if expected_arch is not None and bundle_arch != expected_arch:
        raise OfflineBundleError(
            f"目标架构不匹配：离线包为 {bundle_arch}，目标机为 {expected_arch}"
        )

    execution_mode = manifest.get("execution_mode")
    if execution_mode not in {"container", "uv_venv"}:
        raise OfflineBundleError(f"离线包清单 execution_mode 无效：{execution_mode!r}")

    prereqs = manifest.get("runtime_prerequisites")
    if (
        not isinstance(prereqs, Mapping)
        or prereqs.get("target_arch") != bundle_arch
        or prereqs.get("execution_mode") != execution_mode
        or prereqs.get("network_access_required") is not False
    ):
        raise OfflineBundleError("离线包清单缺少有效的 runtime_prerequisites")

    restricted_weights = manifest.get("restricted_weights")
    if not isinstance(restricted_weights, list):
        raise OfflineBundleError("离线包清单缺少 restricted_weights 列表")
    complete_flag = manifest.get("complete")
    if not isinstance(complete_flag, bool):
        raise OfflineBundleError("离线包清单缺少布尔字段 complete")
    if restricted_weights and complete_flag is True:
        raise OfflineBundleError(
            "包含未随包分发的受限许可权重时，离线包严禁标记为完整包（complete=true）"
        )
    expected_status = "complete" if complete_flag else "incomplete_restricted_weights"
    if manifest.get("completeness_status") != expected_status:
        raise OfflineBundleError(
            "离线包清单 completeness_status 与 complete 标记不一致"
        )

    sha_map: dict[str, str] = {}
    for line in small_meta_texts["SHA256SUMS"].splitlines():
        cleaned = line.strip()
        if not cleaned:
            continue
        parts = cleaned.split(None, 1)
        if len(parts) != 2:
            raise OfflineBundleError(f"SHA256SUMS 格式无效：{line}")
        rel_key = validate_bundle_relpath(parts[1])
        digest_val = parts[0].strip().lower()
        if not _SHA256_HEX_RE.fullmatch(digest_val):
            raise OfflineBundleError(f"SHA256SUMS 摘要格式无效：{line}")
        sha_map[rel_key] = digest_val

    if "bundle-manifest.json" in sha_map:
        actual_manifest_sha, _ = member_digests["bundle-manifest.json"]
        if sha_map["bundle-manifest.json"] != actual_manifest_sha:
            raise OfflineBundleError(
                "离线包文件校验失败（疑似被篡改）：bundle-manifest.json"
            )

    included = manifest.get("included_files")
    if not isinstance(included, list) or not included:
        raise OfflineBundleError("离线包清单缺少 included_files")

    listed_paths: set[str] = set()
    for entry in included:
        if not isinstance(entry, Mapping):
            raise OfflineBundleError("离线包 included_files 条目格式无效")
        rel = validate_bundle_relpath(str(entry.get("path") or ""))
        expected_sha = str(entry.get("sha256") or "").strip().lower()
        expected_size = entry.get("size_bytes")
        lic = entry.get("license")
        if not _SHA256_HEX_RE.fullmatch(expected_sha):
            raise OfflineBundleError(f"离线包清单文件缺少合法 sha256：{rel}")
        if (
            isinstance(expected_size, bool)
            or not isinstance(expected_size, int)
            or expected_size < 0
        ):
            raise OfflineBundleError(f"离线包清单文件缺少合法 size_bytes：{rel}")
        if not isinstance(lic, str) or not lic.strip():
            raise OfflineBundleError(f"离线包清单文件缺少许可声明 license：{rel}")
        if rel not in member_digests:
            raise OfflineBundleError(f"离线包缺件：{rel}")
        actual_sha, actual_size = member_digests[rel]
        if (
            actual_sha != expected_sha
            or actual_size != expected_size
            or sha_map.get(rel) != actual_sha
        ):
            raise OfflineBundleError(f"离线包文件校验失败（疑似被篡改）：{rel}")
        listed_paths.add(rel)

    extra_unlisted = (
        set(member_digests) - listed_paths - {"bundle-manifest.json", "SHA256SUMS"}
    )
    if extra_unlisted:
        raise OfflineBundleError(
            f"离线包存在未登记到清单的未知文件：{', '.join(sorted(extra_unlisted))}"
        )

    for required_common in ("start-offline.sh", "README-OFFLINE.md"):
        if required_common not in listed_paths:
            raise OfflineBundleError(f"离线包缺件：{required_common}")

    if execution_mode == "container":
        for required_container in ("image.tar", "docker-compose.yml"):
            if required_container not in listed_paths:
                raise OfflineBundleError(f"容器离线包缺件：{required_container}")
    else:
        has_pkg_manifest = any(
            p in listed_paths
            for p in ("package/yoao-plugin.json", "package/plugin-manifest.json")
        )
        has_lock = any(
            p in listed_paths for p in ("package/uv.lock", "package/requirements.lock")
        )
        has_wheels = any(p.startswith("wheels/") for p in listed_paths)
        if not (has_pkg_manifest and has_lock and has_wheels):
            raise OfflineBundleError(
                "uv_venv 离线包缺件：必须包含 package 清单、依赖锁与 wheels/ 离线依赖"
            )

    for r_weight in restricted_weights:
        if not isinstance(r_weight, Mapping) or not r_weight.get("path"):
            continue
        r_rel = validate_bundle_relpath(str(r_weight["path"]))
        for bad_candidate in (
            r_rel,
            f"data/{r_rel}",
            f"package/{r_rel}",
            f"package/data/{r_rel}",
        ):
            if bad_candidate in listed_paths:
                raise OfflineBundleError(
                    f"受限许可权重严禁包含在离线包内：{bad_candidate}"
                )

    for declared_weight in manifest.get("redistributable_weights") or []:
        if not isinstance(declared_weight, Mapping):
            continue
        raw_w_rel = declared_weight.get("path")
        target_rel = validate_bundle_relpath(
            str(declared_weight.get("target_path") or f"data/{raw_w_rel or ''}")
        )
        if target_rel not in listed_paths:
            raise OfflineBundleError(f"离线包缺少声明的可分发权重文件：{target_rel}")
        if isinstance(raw_w_rel, str) and raw_w_rel.strip():
            clean_w_rel = validate_bundle_relpath(raw_w_rel)
            for dup_candidate in (
                f"package/{clean_w_rel}",
                f"package/data/{clean_w_rel}",
            ):
                if dup_candidate in listed_paths:
                    raise OfflineBundleError(
                        f"离线包权重文件重复打包在 package/ 下：{dup_candidate}"
                    )

    return manifest


class ExportJobNotFoundError(OfflineBundleError):
    pass


class ExportRunnerMismatchError(OfflineBundleError):
    pass


class OfflineBundleExportStore:
    """0700 flock-serialized disk store for Runner-delegated offline bundle export jobs & archives."""

    def __init__(self, operations_root: str | Path) -> None:
        self.operations_root = Path(operations_root).expanduser().absolute()
        self.root = self.operations_root / "offline-bundles"
        self.jobs_dir = self.root / "jobs"
        self.staging_dir = self.root / "staging"
        self.archives_dir = self.root / "archives"

    def _ensure_private_dir(self, target: Path) -> None:
        if target.exists() and target.is_symlink():
            raise PermissionError(f"离线导出私有目录禁止为符号链接：{target}")
        target.mkdir(mode=0o700, parents=True, exist_ok=True)
        fd = os.open(target, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW)
        try:
            os.fchmod(fd, 0o700)
        finally:
            os.close(fd)

    def prepare(self) -> None:
        self._ensure_private_dir(self.operations_root)
        self._ensure_private_dir(self.root)
        self._ensure_private_dir(self.jobs_dir)
        self._ensure_private_dir(self.staging_dir)
        self._ensure_private_dir(self.archives_dir)

    @contextmanager
    def lock(self) -> Iterator[None]:
        self.prepare()
        fd = os.open(
            self.root / "exports.lock",
            os.O_RDWR | os.O_CREAT | os.O_NOFOLLOW,
            0o600,
        )
        try:
            if not stat.S_ISREG(os.fstat(fd).st_mode):
                raise PermissionError("Export lock must be a regular file")
            fcntl.flock(fd, fcntl.LOCK_EX)
            yield
        finally:
            os.close(fd)

    def _normalize_id(self, export_id: str) -> str:
        try:
            return str(uuid.UUID(str(export_id)))
        except ValueError as exc:
            raise ExportJobNotFoundError(
                f"无效的离线包导出任务 ID：{export_id!r}"
            ) from exc

    def _job_path(self, normalized_id: str) -> Path:
        return self.jobs_dir / f"{normalized_id}.json"

    def staging_path(self, export_id: str) -> Path:
        normalized = self._normalize_id(export_id)
        self.prepare()
        return self.staging_dir / f"{normalized}.tar.gz.part"

    def _archive_path(self, normalized_id: str) -> Path:
        return self.archives_dir / f"{normalized_id}.tar.gz"

    def _cleanup_job_files_unlocked(self, normalized_id: str) -> None:
        (self.staging_dir / f"{normalized_id}.tar.gz.part").unlink(missing_ok=True)
        self._archive_path(normalized_id).unlink(missing_ok=True)
        for stray in self.staging_dir.glob(f"{normalized_id}.*"):
            stray.unlink(missing_ok=True)

    def _read_job_unlocked(self, normalized_id: str) -> dict[str, Any]:
        target = self._job_path(normalized_id)
        if not target.exists():
            raise ExportJobNotFoundError(f"离线包导出任务不存在：{normalized_id}")
        fd = os.open(target, os.O_RDONLY | os.O_NOFOLLOW)
        with os.fdopen(fd, "rb") as handle:
            info = os.fstat(handle.fileno())
            if not stat.S_ISREG(info.st_mode) or (info.st_mode & 0o077):
                raise PermissionError("Unsafe offline export job file permissions")
            raw = handle.read(2 * 1024 * 1024)
        doc = json.loads(raw.decode("utf-8"))
        if not isinstance(doc, dict) or doc.get("id") != normalized_id:
            raise ValueError("Corrupted offline bundle export job document")
        return doc

    def _write_job_unlocked(self, normalized_id: str, doc: Mapping[str, Any]) -> None:
        self.prepare()
        target = self._job_path(normalized_id)
        fd, tmp_name = tempfile.mkstemp(prefix=".job-", dir=self.jobs_dir)
        tmp_path = Path(tmp_name)
        try:
            with os.fdopen(fd, "w", encoding="utf-8") as handle:
                os.fchmod(handle.fileno(), 0o600)
                json.dump(dict(doc), handle, ensure_ascii=False)
                handle.flush()
                os.fsync(handle.fileno())
            os.replace(tmp_path, target)
        finally:
            tmp_path.unlink(missing_ok=True)

    def create_job(
        self,
        *,
        plan: Mapping[str, Any],
        deployment: str,
        runner_id: str,
        acknowledge_restricted_weights: bool,
        requested_by_id: str | None = None,
    ) -> dict[str, Any]:
        restricted_list = list(plan.get("restricted_weights") or [])
        if restricted_list and not acknowledge_restricted_weights:
            names = ", ".join(str(item["path"]) for item in restricted_list)
            raise OfflineBundleError(
                f"离线包包含受许可限制不可再分发的权重（{names}），请显式确认将在目标机按许可另行准备"
            )
        export_id = str(uuid.uuid4())
        now_iso = utc_now_iso()
        plugin_id = str(plan["plugin_id"])
        target_arch = str(plan["target_arch"])
        execution_mode = str(plan["execution_mode"])
        filename = f"yoao-offline-{plugin_id}-{execution_mode}-{target_arch}.tar.gz"
        doc: dict[str, Any] = {
            "id": export_id,
            "status": "queued",
            "phase": "queued",
            "progress_percent": 0,
            "created_at": now_iso,
            "updated_at": now_iso,
            "deployment": deployment,
            "runner_id": runner_id,
            "plugin_id": plugin_id,
            "execution_mode": execution_mode,
            "target_arch": target_arch,
            "device": str(plan["device"]),
            "host_port": int(plan["host_port"]),
            "container_port": int(plan["container_port"]),
            "acknowledge_restricted_weights": bool(acknowledge_restricted_weights),
            "complete": bool(plan["complete"]),
            "completeness_status": str(plan["completeness_status"]),
            "cancel_requested": False,
            "archive_filename": filename,
            "archive_size_bytes": None,
            "archive_sha256": None,
            "resolved_plan": dict(plan),
            "manifest": None,
            "error": None,
            "requested_by_id": requested_by_id,
            "events": [
                {
                    "at": now_iso,
                    "phase": "queued",
                    "message": f"已向受权部署节点 {deployment} 提交离线交付包导出作业（{execution_mode} / linux/{target_arch}）",
                    "kind": "info",
                }
            ],
        }
        with self.lock():
            self._write_job_unlocked(export_id, doc)
        return doc

    def get_job(self, export_id: str) -> dict[str, Any]:
        normalized = self._normalize_id(export_id)
        with self.lock():
            return self._read_job_unlocked(normalized)

    def is_cancel_requested(self, export_id: str) -> bool:
        normalized = self._normalize_id(export_id)
        with self.lock():
            try:
                job = self._read_job_unlocked(normalized)
            except ExportJobNotFoundError:
                return True
            return bool(job.get("cancel_requested") or job.get("status") == "cancelled")

    def claim_next_job(
        self, *, deployment: str, runner_id: str
    ) -> dict[str, Any] | None:
        self.prepare()
        with self.lock():
            candidates: list[dict[str, Any]] = []
            for job_file in self.jobs_dir.glob("*.json"):
                try:
                    jid = str(uuid.UUID(job_file.stem))
                    job = self._read_job_unlocked(jid)
                except (ValueError, ExportJobNotFoundError, OSError):
                    continue
                if job.get("deployment") != deployment:
                    continue
                if job.get("status") == "running" and not job.get("cancel_requested"):
                    return None
                if (
                    job.get("status") == "queued"
                    and not job.get("cancel_requested")
                    and job.get("runner_id") == runner_id
                ):
                    candidates.append(job)

            if not candidates:
                return None
            candidates.sort(key=lambda item: str(item["created_at"]))
            chosen = candidates[0]
            now_iso = utc_now_iso()
            chosen["status"] = "running"
            chosen["phase"] = "validating"
            chosen["progress_percent"] = 5
            chosen["updated_at"] = now_iso
            chosen["events"] = [
                *chosen["events"][-(_MAX_EXPORT_EVENTS - 1) :],
                {
                    "at": now_iso,
                    "phase": "validating",
                    "message": f"节点 {deployment} 已领取离线包导出任务，正在核验目标架构与制品",
                    "kind": "info",
                },
            ]
            self._write_job_unlocked(chosen["id"], chosen)
            return chosen

    def record_progress(
        self,
        export_id: str,
        *,
        deployment: str,
        runner_id: str,
        phase: ExportJobPhase,
        progress_percent: int,
        message: str | None = None,
    ) -> dict[str, Any]:
        normalized = self._normalize_id(export_id)
        with self.lock():
            job = self._read_job_unlocked(normalized)
            if job["deployment"] != deployment or job["runner_id"] != runner_id:
                raise ExportRunnerMismatchError("离线导出作业归属节点不匹配")
            if job.get("cancel_requested") or job["status"] in {
                "cancelled",
                "succeeded",
                "failed",
            }:
                if job.get("cancel_requested") or job["status"] == "cancelled":
                    self._cleanup_job_files_unlocked(normalized)
                return job

            now_iso = utc_now_iso()
            job["phase"] = phase
            job["progress_percent"] = max(
                int(job.get("progress_percent") or 0),
                min(99, max(0, int(progress_percent))),
            )
            job["updated_at"] = now_iso
            if message and message.strip():
                job["events"] = [
                    *job["events"][-(_MAX_EXPORT_EVENTS - 1) :],
                    {
                        "at": now_iso,
                        "phase": phase,
                        "message": message.strip(),
                        "kind": "info",
                    },
                ]
            self._write_job_unlocked(normalized, job)
            return job

    def cancel_job(
        self,
        export_id: str,
        *,
        reason: str = "用户已取消离线包导出并回收临时文件",
    ) -> dict[str, Any]:
        normalized = self._normalize_id(export_id)
        with self.lock():
            job = self._read_job_unlocked(normalized)
            self._cleanup_job_files_unlocked(normalized)
            if job["status"] in {"cancelled", "failed"}:
                job["cancel_requested"] = True
                self._write_job_unlocked(normalized, job)
                return job
            now_iso = utc_now_iso()
            job["cancel_requested"] = True
            job["status"] = "cancelled"
            job["phase"] = "cancelled"
            job["archive_size_bytes"] = None
            job["archive_sha256"] = None
            job["updated_at"] = now_iso
            job["error"] = reason
            job["events"] = [
                *job["events"][-(_MAX_EXPORT_EVENTS - 1) :],
                {
                    "at": now_iso,
                    "phase": "cancelled",
                    "message": reason,
                    "kind": "error",
                },
            ]
            self._write_job_unlocked(normalized, job)
            return job

    def fail_job(
        self,
        export_id: str,
        *,
        deployment: str,
        runner_id: str,
        error: str,
    ) -> dict[str, Any]:
        normalized = self._normalize_id(export_id)
        with self.lock():
            job = self._read_job_unlocked(normalized)
            if job["deployment"] != deployment or job["runner_id"] != runner_id:
                raise ExportRunnerMismatchError("离线导出作业归属节点不匹配")
            self._cleanup_job_files_unlocked(normalized)
            if job["status"] == "cancelled" or job.get("cancel_requested"):
                job["status"] = "cancelled"
                job["phase"] = "cancelled"
                self._write_job_unlocked(normalized, job)
                return job
            now_iso = utc_now_iso()
            cleaned_err = error.strip() or "离线包导出失败"
            job["status"] = "failed"
            job["phase"] = "failed"
            job["updated_at"] = now_iso
            job["error"] = cleaned_err
            job["events"] = [
                *job["events"][-(_MAX_EXPORT_EVENTS - 1) :],
                {
                    "at": now_iso,
                    "phase": "failed",
                    "message": cleaned_err,
                    "kind": "error",
                },
            ]
            self._write_job_unlocked(normalized, job)
            return job

    def complete_job_from_staged_file(
        self,
        export_id: str,
        *,
        deployment: str,
        runner_id: str,
        staged_path: Path,
        expected_sha256: str | None = None,
    ) -> dict[str, Any]:
        normalized = self._normalize_id(export_id)
        job_snapshot = self.get_job(normalized)
        if (
            job_snapshot["deployment"] != deployment
            or job_snapshot["runner_id"] != runner_id
        ):
            staged_path.unlink(missing_ok=True)
            raise ExportRunnerMismatchError("离线导出作业归属节点不匹配")
        if (
            job_snapshot.get("cancel_requested")
            or job_snapshot["status"] == "cancelled"
        ):
            staged_path.unlink(missing_ok=True)
            with self.lock():
                self._cleanup_job_files_unlocked(normalized)
            raise BundleExportCancelledError("离线包导出已取消")

        try:
            actual_sha, actual_size = stream_hash_and_scan_file(
                staged_path,
                relpath_label=staged_path.name,
                cancel_check=lambda: self.is_cancel_requested(normalized),
                check_secrets=False,
            )
            cleaned_expected = _validate_optional_sha256(
                expected_sha256, label="上传归档 X-Bundle-SHA256"
            )
            if cleaned_expected and actual_sha != cleaned_expected:
                raise OfflineBundleError(
                    f"上传的离线包 SHA-256 不匹配（期望 {cleaned_expected}，实际 {actual_sha}）"
                )
            manifest = verify_offline_bundle_tar_gz_path(
                staged_path,
                expected_arch=job_snapshot["target_arch"],
            )
        except BundleExportCancelledError:
            staged_path.unlink(missing_ok=True)
            with self.lock():
                self._cleanup_job_files_unlocked(normalized)
            raise
        except Exception as exc:
            staged_path.unlink(missing_ok=True)
            self.fail_job(
                normalized,
                deployment=deployment,
                runner_id=runner_id,
                error=str(exc),
            )
            raise

        with self.lock():
            job = self._read_job_unlocked(normalized)
            if job.get("cancel_requested") or job["status"] == "cancelled":
                staged_path.unlink(missing_ok=True)
                self._cleanup_job_files_unlocked(normalized)
                raise BundleExportCancelledError("离线包导出已取消")

            final_archive = self._archive_path(normalized)
            os.chmod(staged_path, 0o600)
            os.replace(staged_path, final_archive)

            now_iso = utc_now_iso()
            job["status"] = "succeeded"
            job["phase"] = "complete"
            job["progress_percent"] = 100
            job["updated_at"] = now_iso
            job["archive_size_bytes"] = actual_size
            job["archive_sha256"] = actual_sha
            job["complete"] = bool(manifest["complete"])
            job["completeness_status"] = str(manifest["completeness_status"])
            job["manifest"] = manifest
            job["error"] = None
            job["events"] = [
                *job["events"][-(_MAX_EXPORT_EVENTS - 1) :],
                {
                    "at": now_iso,
                    "phase": "complete",
                    "message": (
                        f"离线交付包已通过完整性校验（{actual_size} 字节，SHA-256={actual_sha[:12]}…）"
                    ),
                    "kind": "success",
                },
            ]
            self._write_job_unlocked(normalized, job)
            return job

    def archive_path_for_download(self, export_id: str) -> tuple[dict[str, Any], Path]:
        normalized = self._normalize_id(export_id)
        with self.lock():
            job = self._read_job_unlocked(normalized)
            if job["status"] != "succeeded":
                raise OfflineBundleError(f"离线包尚未就绪（当前状态：{job['status']}）")
            archive = self._archive_path(normalized)
            try:
                st = archive.lstat()
            except OSError as exc:
                raise ExportJobNotFoundError("离线包归档文件已被清理或不存在") from exc
            if stat.S_ISLNK(st.st_mode) or not stat.S_ISREG(st.st_mode):
                raise OfflineBundleError("离线包归档文件类型非法")
            return job, archive

    def delete_job(self, export_id: str) -> bool:
        normalized = self._normalize_id(export_id)
        with self.lock():
            self._cleanup_job_files_unlocked(normalized)
            target = self._job_path(normalized)
            if not target.exists():
                return False
            target.unlink(missing_ok=True)
            return True
