"""Shared target-aware manual install planner, streaming disk offline bundle builder, and export job store."""

from __future__ import annotations

from collections.abc import Callable, Iterator, Mapping, Sequence
from dataclasses import dataclass
from datetime import UTC, datetime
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
    TargetUnsupportedImageError,
    resolve_oci_image_reference,
)
from app.services.private_queue import PrivateJobStore
from yoao._plugin_offline import (
    STREAM_CHUNK_BYTES,
    _SECRET_SCAN_OVERLAP_BYTES,
    _scan_text_for_secrets,
    OfflineBundleError,
    validate_bundle_relpath,
    verify_offline_bundle_tar_gz_path,
)
from yoao.plugin_artifact_cache import (
    WeightArtifactSpec,
    python_version_satisfies,
    TargetMachineSpec,
    UnsupportedTargetError,
    normalize_target_os,
    select_target_artifact,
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
    auth_scope: str | None = None
    source_url: str | None = None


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


def bundle_file_opener(path: str, flags: int) -> int:
    """Open a bundle input or staging file without following the final link."""
    if os.name != "nt":
        return os.open(path, flags | os.O_NOFOLLOW, 0o600)

    import _winapi
    import msvcrt
    import yoao_native

    write = bool(flags & os.O_WRONLY)
    handle = yoao_native.open_regular_handle(path, write)
    try:
        return msvcrt.open_osfhandle(
            handle, os.O_BINARY | (os.O_WRONLY if write else os.O_RDONLY)
        )
    except OSError:
        _winapi.CloseHandle(handle)
        raise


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
    with open(file_path, "rb", opener=bundle_file_opener) as handle:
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
    with open(file_path, "rb", opener=bundle_file_opener) as handle:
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
        required_commands.extend(["uv", "python3 (>=3.11)"])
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
                "uv": ">=0.11",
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


async def resolve_oci_image_for_target(
    image_ref: str,
    *,
    target_arch: TargetArch,
    device: InstallDevice,
    allowed_image_hosts: Sequence[str],
    cached_images: Sequence[Mapping[str, Any]] = (),
    target_os: str = "linux",
    timeout_seconds: float = 12.0,
    http_client: httpx.AsyncClient | None = None,
) -> dict[str, Any]:
    """Resolve an OCI image tag or digest strictly for (target_os/target_arch, device) to @sha256."""
    resolved = await resolve_oci_image_reference(
        image_ref,
        allowed_image_hosts=allowed_image_hosts,
        cached_images=cached_images,
        target_os=target_os,
        target_arch=target_arch,
        target_device=device,
        timeout_seconds=timeout_seconds,
        http_client=http_client,
    )
    extra_details = _extract_manifest_details_from_labels(resolved.get("labels"))
    return {
        **resolved,
        "entrypoint": extra_details.get("entrypoint"),
        "license": extra_details.get("license"),
        "python_requirement": extra_details.get("python_requirement"),
        "lockfile_sha256": extra_details.get("lockfile_sha256"),
        "weights": list(extra_details.get("weights") or []),
    }


def load_catalog_plugin_metadata(
    plugin_id: str,
    *,
    catalog_cache_dir: Path | None = None,
) -> dict[str, Any] | None:
    """Read the same validated, synced snapshot as the marketplace."""
    from app.services.plugin_catalog_sync import (
        PluginCatalogCacheStore,
        plugin_catalog_cache_directory,
    )

    snapshot = PluginCatalogCacheStore(
        catalog_cache_dir or plugin_catalog_cache_directory()
    ).read()
    matches = [
        item
        for item in snapshot.items
        if plugin_id == item.catalog_id.lower()
        or any(plugin_id == alias.lower() for alias in item.match_plugin_ids)
    ]
    if len(matches) != 1:
        return None
    entry = matches[0]
    metadata = entry.model_dump(mode="json")
    metadata["python_requirement"] = entry.python_version
    metadata["weights"] = [_weight_spec(weight) for weight in entry.weights]
    metadata["source_repo"] = snapshot.source_repo
    metadata["ref"] = snapshot.ref
    return metadata


def _weight_spec(weight: WeightArtifactSpec) -> BundleWeightSpec:
    return BundleWeightSpec(
        path=weight.path,
        sha256=weight.sha256,
        size_bytes=weight.size_bytes,
        license=weight.license,
        redistributable=weight.redistributable,
        preparation_hint=weight.acquisition_instructions,
        acquisition_instructions=weight.acquisition_instructions,
        auth_scope=weight.auth_scope,
        source_url=weight.source_url,
    )


def merge_source_weights(
    declared: Sequence[BundleWeightSpec],
    requested: Sequence[BundleWeightSpec],
) -> list[BundleWeightSpec]:
    by_path = {weight.path: weight for weight in declared}
    restricted = {
        weight.sha256
        for weight in declared
        if not weight.redistributable and weight.sha256
    }
    for weight in requested:
        if weight.redistributable and weight.sha256 in restricted:
            raise OfflineBundleError(f"权重 {weight.path} 不允许按该许可再分发")
        original = by_path.get(weight.path)
        if original is None:
            by_path[weight.path] = weight
        elif (
            weight.redistributable != original.redistributable
            or weight.license != original.license
            or weight.auth_scope != original.auth_scope
            or weight.sha256 not in (None, original.sha256)
            or weight.size_bytes not in (None, original.size_bytes)
        ):
            raise OfflineBundleError(
                f"权重 {weight.path} 授权、许可或摘要与源码清单不一致"
            )
    return list(by_path.values())


def candidate_uv_source_relpaths(
    plugin_id: str,
    *,
    explicit_uv_source_dir: str | None = None,
    catalog_repo_path: str | None = None,
) -> list[str]:
    """Locate a controlled checkout by catalog subdirectory or plugin id."""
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

    _add(explicit_uv_source_dir)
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


def resolve_uv_source_metadata(
    package_dir: Path,
    *,
    allowed_roots: Sequence[str | Path],
    target: TargetMachineSpec,
) -> dict[str, Any]:
    """Validate a controlled checkout and project it onto the requested target."""
    from yoao._plugin_uv import (
        UvPluginError,
        compute_source_tree_sha256,
        validate_uv_package_source,
    )

    try:
        validated = validate_uv_package_source(
            package_dir,
            source_tier="manual",
            allow_authorized_third_party=True,
            allowed_roots=allowed_roots,
            target=target,
        )
        tree = compute_source_tree_sha256(validated.package_dir)
    except (UvPluginError, UnsupportedTargetError) as exc:
        raise OfflineBundleError(str(exc)) from exc
    if not python_version_satisfies(
        target.python_version, validated.python_requirement
    ):
        raise OfflineBundleError(
            f"目标 Python {target.python_version} 不满足项目要求 {validated.python_requirement}"
        )
    manifest_doc = json.loads(
        (validated.package_dir / "manifest.json").read_text(encoding="utf-8")
    )
    assert validated.manifest.entrypoint is not None
    entrypoint = validate_manifest_entrypoint(
        validated.manifest.entrypoint,
        package_dir=validated.package_dir,
    )
    weight_plan = validated.manifest.weight_plan
    weights = (
        [
            _weight_spec(WeightArtifactSpec.from_mapping(w.model_dump()))
            for w in weight_plan.weights
        ]
        if weight_plan is not None
        else [_weight_spec(weight) for weight in validated.weights]
    )
    return {
        "plugin_id": validated.manifest.plugin_id,
        "version": validated.manifest.version,
        "device": validated.manifest.resource.device,
        "license": _validate_license_label(manifest_doc.get("license")),
        "entrypoint": entrypoint,
        "entrypoint_sha256": validated.entrypoint_sha256,
        "lockfile_name": validated.lockfile_path.name,
        "lockfile_sha256": validated.lockfile_sha256,
        "source_tree_sha256": tree,
        "selected_extras": list(validated.selected_extras),
        "system_dependencies": list(validated.system_dependencies),
        "python_requirement": validated.python_requirement,
        "weights": weights,
        "package_dir": validated.package_dir,
        "icon": validated.manifest.icon,
        "icon_path": validated.icon_path,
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
        "auth_scope": weight.auth_scope,
        "source_url": weight.source_url,
        "preparation_hint": instructions,
        "acquisition_instructions": instructions,
    }


_MANUAL_UV_SYNC = r"""(
  export UV_PROJECT_ENVIRONMENT=.venv
  indexes="${UV_INDEX:-}${UV_DEFAULT_INDEX:-}${UV_INDEX_URL:-}${UV_EXTRA_INDEX_URL:-}"
  if [ -z "$indexes" ] && [ -n "${YOAO_PIP_INDEX_URL:-${PIP_INDEX_URL:-}}" ]; then
    export UV_INDEX="${YOAO_PIP_INDEX_URL:-$PIP_INDEX_URL}"
    indexes=$UV_INDEX
  fi
  case "${YOAO_AUTO_PIP_MIRROR:-1}" in 0|false|off|no) indexes=disabled ;; esac
  if [ -z "$indexes${PIP_EXTRA_INDEX_URL:-}${UV_OFFLINE:-}${UV_NO_INDEX:-}${PIP_NO_INDEX:-}" ]; then
    tmp=$(mktemp -d) || exit
    trap 'rm -rf -- "$tmp"' EXIT
    uv export --locked %(options)s --no-emit-local --no-build --no-header --format pylock.toml >"$tmp/plan" || exit
    python=$(uv python find) || exit
    for src in torch pypi; do
      awk -v src="$src" '
        BEGIN { RS=""; ORS="\n\n" }
        NR == 1 { print; next }
        !/\nwheels = / || !/sha256 = "/ || /[?#]/ { next }
        { sub(/\nsdist = [^\n]*/, "") }
        src=="torch" && /\nindex = "https:\/\/download(-r2)?[.]pytorch[.]org\/whl\/(cu[0-9]+|cpu)\/?"/ &&
          gsub(/url = "https:\/\/download(-r2)?[.]pytorch[.]org\/whl\//, "url = \"https://mirror.nju.edu.cn/pytorch/whl/")
        src=="pypi" && /\nindex = "https:\/\/pypi[.]org\/simple\/?"/ &&
          gsub(/url = "https:\/\/files[.]pythonhosted[.]org\/packages\//, "url = \"https://mirrors.tuna.tsinghua.edu.cn/pypi/web/packages/")
      ' "$tmp/plan" >"$tmp/pylock.toml" || exit
      grep -q '^wheels = ' "$tmp/pylock.toml" || continue
      UV_HTTP_RETRIES=0 UV_HTTP_TIMEOUT=15 uv pip install --require-hashes --no-build --no-deps \
        --no-index --python "$python" --link-mode symlink --target "$tmp/$src" -r "$tmp/pylock.toml" -q 2>"$tmp/log" || {
        rc=$?
        cat "$tmp/log" >&2
        [ "$rc" -lt 128 ] && grep -Eiq 'Failed to (download|fetch)|hash mismatch|no binary distribution' "$tmp/log" || exit "$rc"
      }
    done
  fi
  uv sync --locked %(options)s
)"""


def build_manual_install_plan(
    *,
    plugin_id: str,
    image_ref: str | None = None,
    execution_mode: BundleExecutionMode = "container",
    device: InstallDevice = "cpu",
    target_arch: TargetArch = "amd64",
    host_port: int = 8005,
    container_port: int = 8000,
    uv_source_dir: str | None = None,
    uv_entrypoint: Sequence[str] | None = None,
    uv_lockfile_name: str | None = None,
    uv_lockfile_sha256: str | None = None,
    uv_icon_rel: str | None = None,
    python_requirement: str | None = None,
    plugin_version: str | None = None,
    selected_extras: Sequence[str] = (),
    system_dependencies: Sequence[str] = (),
    target_python_version: str | None = None,
    source_tree_sha256: str | None = None,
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
    normalized_lock_name = "uv.lock" if execution_mode == "uv_venv" else None
    if uv_lockfile_name is not None and uv_lockfile_name.strip():
        cleaned_lock = uv_lockfile_name.strip()
        if cleaned_lock != "uv.lock":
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
        validate_bundle_relpath(uv_source_dir)
        if uv_source_dir and uv_source_dir.strip()
        else f"plugins/{safe_id}"
    )
    uv_command: str | None = None
    if validated_entrypoint is not None:
        lock_name = "uv.lock"
        options = "--no-dev --no-default-groups" + "".join(
            f" --extra {shlex.quote(extra)}" for extra in selected_extras
        )
        install_step = _MANUAL_UV_SYNC % {"options": options}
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
            f"{install_step} && "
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

    if execution_mode == "uv_venv":
        runtime_prerequisites["python_runtime"]["target_python_version"] = (
            target_python_version
        )
        runtime_prerequisites["system_dependencies"] = list(system_dependencies)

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
        lock_rel = "package/uv.lock"
        planned_files.append(
            {
                "path": "package/pyproject.toml",
                "role": "uv_project",
                "size_bytes": None,
                "sha256": None,
                "license": normalized_license,
                "included": True,
            }
        )
        planned_files.append(
            {
                "path": "package/manifest.json",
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
        if uv_icon_rel:
            from yoao.contracts.inference.plugin import validate_plugin_icon_path

            validated_icon_rel = validate_plugin_icon_path(uv_icon_rel)
            if validated_icon_rel:
                planned_files.append(
                    {
                        "path": f"package/{validated_icon_rel}",
                        "role": "plugin_icon",
                        "size_bytes": None,
                        "sha256": None,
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
        "uv_source_dir": pkg_dir_label,
        "source_tree_sha256": source_tree_sha256,
        "selected_extras": list(selected_extras),
        "system_dependencies": list(system_dependencies),
        "target_python_version": target_python_version,
        "target_os": "linux",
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
    target_os: str = "linux",
    target_arch: TargetArch = "amd64",
    target_python_version: str | None = None,
    host_port: int = 8005,
    container_port: int = 8000,
    uv_source_dir: str | None = None,
    uv_entrypoint: Sequence[str] | None = None,
    uv_lockfile_name: str | None = None,
    uv_lockfile_sha256: str | None = None,
    uv_icon_rel: str | None = None,
    python_requirement: str | None = None,
    weights: Sequence[BundleWeightSpec] = (),
    online_nodes: Sequence[Mapping[str, Any]] = (),
    catalog_cache_dir: Path | None = None,
    oci_http_client: httpx.AsyncClient | None = None,
) -> dict[str, Any]:
    """Single resolution engine shared by manual commands and Runner-built offline bundles."""
    safe_id = _validate_plugin_id(plugin_id)
    normalized_os = normalize_target_os(target_os)
    catalog_meta = load_catalog_plugin_metadata(
        safe_id, catalog_cache_dir=catalog_cache_dir
    )

    if execution_mode == "uv_venv" and uv_source_dir:
        catalog_meta = None
    target = TargetMachineSpec(
        os=normalized_os,
        arch=target_arch,
        device=device,
        python_version=target_python_version,
        execution_mode=execution_mode,
    )
    if (
        execution_mode == "uv_venv"
        and target_python_version is not None
        and not re.fullmatch(r"3\.\d+(?:\.\d+)?", target_python_version)
    ):
        raise OfflineBundleError("目标 Python 版本必须为 3.x 或 3.x.y")
    selected_catalog_target = None
    catalog_targets = (catalog_meta or {}).get("target_artifacts")
    if catalog_targets:
        try:
            selected_catalog_target = select_target_artifact(
                catalog_targets, target, plugin_id=safe_id
            )
        except UnsupportedTargetError as exc:
            raise TargetUnsupportedImageError(
                str(exc),
                plugin_id=safe_id,
                target=exc.target,
                supported_targets=exc.supported_targets,
                reason=exc.reason,
            ) from None
    if normalized_os != "linux":
        raise TargetUnsupportedImageError(
            f"插件 {safe_id} 当前不支持目标操作系统 {normalized_os}（已发布目标：linux/{target_arch}）。",
            plugin_id=safe_id,
            target={
                "os": normalized_os,
                "arch": target_arch,
                "device": device,
                "python_version": target_python_version,
                "execution_mode": execution_mode,
            },
            supported_targets=[
                {
                    "os": "linux",
                    "arch": target_arch,
                    "device": device,
                    "execution_mode": execution_mode,
                }
            ],
            reason="unsupported_os",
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
        else (
            validate_manifest_entrypoint(list(selected_catalog_target.entrypoint))
            if selected_catalog_target is not None
            and selected_catalog_target.entrypoint is not None
            else (catalog_meta.get("entrypoint") if catalog_meta is not None else None)
        )
    )
    resolved_lock_name: str | None = uv_lockfile_name or (
        selected_catalog_target.lockfile
        if selected_catalog_target is not None and selected_catalog_target.lockfile
        else (catalog_meta.get("lockfile") if catalog_meta is not None else None)
    )
    resolved_lock_sha: str | None = uv_lockfile_sha256 or (
        selected_catalog_target.lockfile_sha256
        if selected_catalog_target is not None
        and selected_catalog_target.lockfile_sha256
        else (catalog_meta.get("lockfile_sha256") if catalog_meta is not None else None)
    )
    resolved_python_req: str | None = python_requirement or (
        selected_catalog_target.python_version
        if selected_catalog_target is not None
        and selected_catalog_target.python_version
        else (
            catalog_meta.get("python_requirement") if catalog_meta is not None else None
        )
    )
    declared_weights = (
        [_weight_spec(weight) for weight in selected_catalog_target.weights]
        if selected_catalog_target and selected_catalog_target.weights
        else (catalog_meta or {}).get("weights", [])
    )
    merged_weights = list(weights) or declared_weights
    resolved_uv_dir_label: str | None = uv_source_dir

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
            selected_catalog_target.artifact
            if selected_catalog_target is not None and selected_catalog_target.artifact
            else (
                str(catalog_meta["artifact"]).strip()
                if catalog_meta is not None and catalog_meta.get("artifact")
                else None
            )
        )
    )

    resolved_image: str | None = None
    if execution_mode == "container":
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
                target_os=normalized_os,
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
            if resolved_doc.get("entrypoint") and not resolved_entrypoint:
                resolved_entrypoint = list(resolved_doc["entrypoint"])
            if resolved_doc.get("weights") and not merged_weights:
                merged_weights = list(resolved_doc["weights"])

    catalog_repo_path = (
        str(catalog_meta["repo_path"]).strip()
        if catalog_meta is not None and catalog_meta.get("repo_path")
        else None
    )
    uv_candidates = candidate_uv_source_relpaths(
        safe_id,
        explicit_uv_source_dir=uv_source_dir,
        catalog_repo_path=catalog_repo_path,
    )

    resolved_icon_rel = uv_icon_rel
    matched_pkg_path: Path | None = None
    tree = None
    extras: Sequence[str] = ()
    dependencies: Sequence[str] = ()
    if execution_mode == "uv_venv":
        if uv_lockfile_name not in (None, "uv.lock"):
            raise OfflineBundleError("uv_venv 仅支持 uv.lock")
        if uv_source_dir:
            path = Path(uv_source_dir)
            if path.is_absolute():
                matched_pkg_path = path if path.is_dir() else None
                resolved_uv_dir_label = path.name
            else:
                uv_candidates = [validate_bundle_relpath(uv_source_dir)]
        if matched_pkg_path is None and not (
            uv_source_dir and Path(uv_source_dir).is_absolute()
        ):
            for root in allowed_build_roots:
                for rel in uv_candidates:
                    candidate = Path(root) / rel
                    if (candidate / "manifest.json").is_file():
                        matched_pkg_path = candidate
                        resolved_uv_dir_label = rel
                        break
                if matched_pkg_path is not None:
                    break
        if catalog_meta:
            tree = catalog_meta.get("source_tree_sha256")
            if not selected_catalog_target or not tree or not resolved_lock_sha:
                raise OfflineBundleError(
                    "插件目录缺少 uv 源码目标或摘要，请先重新同步目录"
                )
            safe_id = (catalog_meta.get("match_plugin_ids") or [safe_id])[0]
            resolved_lock_sha = (
                selected_catalog_target.lockfile_sha256
                or catalog_meta.get("lockfile_sha256")
            )
            resolved_python_req = (
                catalog_meta.get("python_requirement")
                or selected_catalog_target.python_version
            )
            extras = selected_catalog_target.extras
            dependencies = selected_catalog_target.system_dependencies
            resolved_entrypoint = list(selected_catalog_target.entrypoint or ())
            resolved_uv_dir_label = resolved_uv_dir_label or catalog_repo_path
        if matched_pkg_path is not None and allowed_build_roots:
            meta = resolve_uv_source_metadata(
                matched_pkg_path, allowed_roots=allowed_build_roots, target=target
            )
            if meta["plugin_id"] != safe_id or meta["device"] != device:
                raise OfflineBundleError("请求的插件或设备与源码清单不一致")
            if tree and tree != meta["source_tree_sha256"]:
                raise OfflineBundleError("受控目录与已同步目录的源码快照摘要不一致")
            tree = meta["source_tree_sha256"]
            resolved_entrypoint = meta["entrypoint"]
            resolved_lock_sha = meta["lockfile_sha256"]
            resolved_icon_rel = meta["icon"]
            plugin_version = meta["version"]
            plugin_license = meta["license"]
            resolved_python_req = meta["python_requirement"]
            extras = meta["selected_extras"]
            dependencies = meta["system_dependencies"]
            declared_weights = merge_source_weights(meta["weights"], declared_weights)
        if not tree or not resolved_entrypoint:
            raise OfflineBundleError(
                "未找到可核验的受控源码目录或已同步的 uv 目标，请检查源码路径和目录同步状态"
            )
        if uv_entrypoint is not None and list(uv_entrypoint) != resolved_entrypoint:
            raise OfflineBundleError("启动入口与目标源码清单不一致")
        if uv_lockfile_sha256 and uv_lockfile_sha256 != resolved_lock_sha:
            raise OfflineBundleError("uv.lock 摘要与目标源码不一致")
        resolved_lock_name = "uv.lock"
        merged_weights = merge_source_weights(declared_weights, weights)

    plan = build_manual_install_plan(
        plugin_id=safe_id,
        image_ref=resolved_image,
        execution_mode=execution_mode,
        device=device,
        target_arch=target_arch,
        host_port=host_port,
        container_port=container_port,
        uv_source_dir=resolved_uv_dir_label,
        uv_entrypoint=resolved_entrypoint,
        uv_lockfile_name=resolved_lock_name,
        uv_lockfile_sha256=resolved_lock_sha,
        uv_icon_rel=resolved_icon_rel,
        selected_extras=extras,
        system_dependencies=dependencies,
        target_python_version=target_python_version,
        source_tree_sha256=tree,
        python_requirement=resolved_python_req,
        plugin_version=plugin_version,
        plugin_license=plugin_license,
        weights=merged_weights,
    )
    plan["explicit_uv_source_dir"] = (
        uv_source_dir.strip()
        if isinstance(uv_source_dir, str) and uv_source_dir.strip()
        else None
    )
    plan["catalog_repo_path"] = catalog_repo_path
    plan["uv_source_candidates"] = uv_candidates
    if execution_mode == "uv_venv":
        from app.services.plugin_egress_settings import get_inference_security_profile

        strict = get_inference_security_profile() == "strict"
        plan["offline_export_only"] = strict
        if matched_pkg_path is not None:
            plan["resolved_uv_source_path"] = str(matched_pkg_path)
        elif catalog_meta and not strict:
            plan["git_source"] = {
                "repo": catalog_meta["source_repo"],
                "ref": catalog_meta["ref"],
                "commit_sha": catalog_meta["commit_sha"],
                "subdir": catalog_meta["repo_path"],
            }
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
                "python3 -I - <<'PY'",
                "import json, sys",
                "from pathlib import Path",
                "root = Path.cwd()",
                "sys.path.insert(0, str(root / 'runtime'))",
                "from _plugin_uv_source import ensure_isolated_venv",
                "manifest = json.loads((root / 'bundle-manifest.json').read_text(encoding='utf-8'))",
                "source = root / 'package'",
                "ensure_isolated_venv(",
                "    root / '.venv', source, source / 'uv.lock', manifest['uv_lockfile_sha256'],",
                "    extras=manifest['selected_extras'], device=manifest['device'],",
                "    source_tree_sha256=manifest['source_tree_sha256'],",
                "    offline=True, wheels_dir=root / 'wheels',",
                ")",
                "PY",
            ]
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
            f"- 目标 Python：`{plan.get('target_python_version')}`（项目要求 `{plan.get('python_requirement')}`）\n"
            f"- 系统依赖：{', '.join(plan.get('system_dependencies') or []) or '无'}\n"
            f"- 选定 extras：{', '.join(plan.get('selected_extras') or []) or '无'}\n"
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
    with open(source_path, "rb", opener=bundle_file_opener) as handle:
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
            from yoao import _plugin_uv_source

            for required in (
                "package/manifest.json",
                "package/pyproject.toml",
                "package/uv.lock",
            ):
                if required not in staged_specs:
                    raise OfflineBundleError(f"uv_venv 离线包缺少源码文件：{required}")
            if not plan.get("source_tree_sha256") or not plan.get("uv_lockfile_sha256"):
                raise OfflineBundleError("uv_venv 离线包必须固定源码与 uv.lock 摘要")
            if not plan.get("target_python_version"):
                raise OfflineBundleError("uv_venv 离线包必须固定目标 Python 版本")
            if any(
                path.startswith("wheels/") and not path.endswith(".whl")
                for path in staged_specs
            ):
                raise OfflineBundleError("wheelhouse 仅接受锁定的 wheel 文件")
            runtime = "runtime/_plugin_uv_source.py"
            staged_specs[runtime] = BundleDiskFileSpec(
                bundle_path=runtime,
                source_path=Path(_plugin_uv_source.__file__),
                license="Apache-2.0",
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

        if execution_mode == "uv_venv":
            metadata_path = meta_stage_dir / "metadata.json"
            metadata = {
                key: plan[key]
                for key in (
                    "target_os",
                    "target_arch",
                    "device",
                    "target_python_version",
                    "selected_extras",
                    "uv_lockfile_sha256",
                    "source_tree_sha256",
                )
            }
            metadata["wheels"] = {
                path.removeprefix("wheels/"): digest
                for digest, path in sha_entries
                if path.startswith("wheels/")
            }
            metadata_path.write_text(
                json.dumps(metadata, sort_keys=True), encoding="utf-8"
            )
            name = "wheels/metadata.json"
            digest, size = stream_hash_and_scan_file(metadata_path, relpath_label=name)
            staged_specs[name] = BundleDiskFileSpec(name, metadata_path, plugin_license)
            measured_sizes[name] = size
            included_files.append(
                {
                    "path": name,
                    "sha256": digest,
                    "size_bytes": size,
                    "license": plugin_license,
                }
            )
            sha_entries.append((digest, name))
            sorted_paths.append(name)
            total_items += 1

        complete = len(restricted_list) == 0
        completeness_status: CompletenessStatus = (
            "complete" if complete else "incomplete_restricted_weights"
        )
        lock_rel = "package/uv.lock" if execution_mode == "uv_venv" else None
        manifest_doc: dict[str, Any] = {
            "schema_version": 1,
            "plugin_id": plan["plugin_id"],
            "plugin_version": plan.get("plugin_version"),
            "plugin_license": plugin_license,
            "target_os": plan.get("target_os", "linux"),
            "target_python_version": plan.get("target_python_version"),
            "execution_mode": execution_mode,
            "target_arch": target_arch,
            "device": device,
            "resolved_image": plan.get("resolved_image"),
            "uv_entrypoint": plan.get("uv_entrypoint"),
            "uv_lockfile": lock_rel,
            "uv_lockfile_sha256": plan.get("uv_lockfile_sha256"),
            "source_tree_sha256": plan.get("source_tree_sha256")
            if execution_mode == "uv_venv"
            else None,
            "selected_extras": list(plan.get("selected_extras") or [])
            if execution_mode == "uv_venv"
            else [],
            "python_requirement": plan.get("python_requirement")
            if execution_mode == "uv_venv"
            else None,
            "system_dependencies": list(plan.get("system_dependencies") or [])
            if execution_mode == "uv_venv"
            else [],
            "source_origin": (
                plan.get("source_origin")
                or {
                    "local_source": {
                        "path": plan["uv_source_dir"],
                        "source_tree_sha256": plan["source_tree_sha256"],
                    }
                }
            )
            if execution_mode == "uv_venv"
            else None,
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


class ExportJobNotFoundError(OfflineBundleError):
    pass


class ExportRunnerMismatchError(OfflineBundleError):
    pass


class OfflineBundleExportStore(PrivateJobStore):
    """Private queue and archives for Runner-delegated offline exports."""

    _lock_name = "exports.lock"
    _max_document_bytes = 2 << 20

    def __init__(self, operations_root: str | Path) -> None:
        self.operations_root = Path(operations_root).expanduser().absolute()
        super().__init__(self.operations_root / "offline-bundles")
        self.jobs_dir = self.directory / "jobs"
        self.staging_dir = self.directory / "staging"
        self.archives_dir = self.directory / "archives"

    def prepare(self) -> None:
        self._ensure_private_dir(self.operations_root)
        super().prepare()
        self._ensure_private_dir(self.jobs_dir)
        self._ensure_private_dir(self.staging_dir)
        self._ensure_private_dir(self.archives_dir)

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
        try:
            doc = self._read_path(self._job_path(normalized_id))
        except FileNotFoundError:
            raise ExportJobNotFoundError(
                f"离线包导出任务不存在：{normalized_id}"
            ) from None
        if doc.get("id") != normalized_id:
            raise ValueError("Corrupted offline bundle export job document")
        return doc

    def _write_job_unlocked(self, normalized_id: str, doc: Mapping[str, Any]) -> None:
        self._write_path(self._job_path(normalized_id), doc)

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
            plan = job_snapshot["resolved_plan"]
            if plan["execution_mode"] == "uv_venv":
                for key in (
                    "plugin_id",
                    "plugin_version",
                    "execution_mode",
                    "target_os",
                    "device",
                    "source_tree_sha256",
                    "uv_lockfile_sha256",
                    "uv_entrypoint",
                    "selected_extras",
                    "system_dependencies",
                    "python_requirement",
                    "restricted_weights",
                    "redistributable_weights",
                ):
                    if plan.get(key) is not None and plan[key] != manifest.get(key):
                        raise OfflineBundleError(f"离线包与已选源码目标不匹配：{key}")
                version = plan.get("target_python_version")
                if version and not (manifest["target_python_version"] + ".").startswith(
                    version + "."
                ):
                    raise OfflineBundleError("离线包目标 Python 版本与导出请求不一致")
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
