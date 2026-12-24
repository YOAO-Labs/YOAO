"""Controlled staging, safe unpacking, URL fetching, and manifest verification for stdio format adapter bundles."""

from __future__ import annotations

from collections.abc import Mapping
from datetime import UTC, datetime, timedelta
import hashlib
import io
import json
import os
from pathlib import Path, PurePosixPath
import shutil
import stat
import tarfile
from typing import Any, Literal
from urllib.parse import urlparse
import uuid
import zipfile

import httpx
from pydantic import BaseModel, ConfigDict, Field, ValidationError

from app.modules.labeling.format_adapter_contract import (
    FormatAdapterManifestV1,
    validate_format_id,
)
from app.services.format_adapter_artifacts import (
    FormatAdapterArtifactError,
    compute_directory_source_digest,
)
from app.services.mask_formats.stdio_runner import (
    IsolationBackendKind,
    probe_isolation_environment,
)
from app.services.plugin_deploy_operations import (
    plugin_deploy_operations_directory,
    utc_now_iso,
)
from app.services.plugin_url_inspector import (
    DetectedPluginFileOut,
    MAX_MANIFEST_BYTES,
    loads_strict_json,
    resolve_source_layout,
    validate_extension_manifest_v1,
)

MAX_BUNDLE_ARCHIVE_BYTES = 16 * 1024 * 1024
MAX_BUNDLE_UNPACKED_BYTES = 64 * 1024 * 1024
MAX_BUNDLE_FILES = 500
MAX_BUNDLE_PATH_LENGTH = 240
BUNDLE_TTL_SECONDS = 30 * 60
_ALLOWED_ARCHIVE_SUFFIXES = (".zip", ".tar.gz", ".tgz")


class FormatAdapterBundleError(ValueError):
    def __init__(
        self,
        error_code: str,
        message: str,
        *,
        status_code: int = 422,
    ) -> None:
        super().__init__(message)
        self.error_code = error_code
        self.message = message
        self.status_code = status_code

    def to_http_detail(self) -> dict[str, Any]:
        return {
            "error_code": self.error_code,
            "message": self.message,
        }


class StagedFormatAdapterBundleOut(BaseModel):
    model_config = ConfigDict(extra="forbid")

    bundle_id: str
    source_kind: Literal["uploaded_bundle", "url_bundle"] = "uploaded_bundle"
    source_url: str | None = None
    filename: str
    archive_sha256: str
    source_digest: str
    confirmation_digest: str
    created_at: str
    expires_at: str
    plugin_id: str
    format_id: str
    display_name: str
    version: str
    publisher: str
    license: str
    description: str | None = None
    homepage: str | None = None
    icon_url: str | None = None
    protocol_version: str
    entrypoint: list[str] = Field(default_factory=list)
    capabilities: list[str] = Field(default_factory=list)
    media_types: list[str] = Field(default_factory=list)
    has_uv_lock: bool = False
    isolation_backend: IsolationBackendKind
    isolation_available: bool
    isolation_unavailable_reason: str | None = None
    permissions: list[str] = Field(default_factory=list)
    data_scope: str
    raw_manifest_json: str
    files: list[DetectedPluginFileOut] = Field(default_factory=list)


def bundle_staging_root(base_dir: Path | None = None) -> Path:
    root = (base_dir or plugin_deploy_operations_directory()) / "format-adapter-bundles"
    root.mkdir(parents=True, exist_ok=True)
    try:
        os.chmod(root, 0o700)
    except OSError:
        pass
    return root


def _canonical_sha256(payload: Mapping[str, Any]) -> str:
    raw = json.dumps(
        payload,
        sort_keys=True,
        separators=(",", ":"),
        ensure_ascii=False,
    ).encode("utf-8")
    return hashlib.sha256(raw).hexdigest()


def _validate_member_relpath(raw_name: str) -> PurePosixPath | None:
    cleaned = raw_name.replace("\\", "/")
    if not cleaned or cleaned in {".", "./"}:
        return None
    if "\x00" in cleaned:
        raise FormatAdapterBundleError(
            "bundle_unsafe_path", "压缩包包含非法空字节路径，已拒绝解包。"
        )
    if cleaned.startswith("/") or (len(cleaned) >= 2 and cleaned[1] == ":"):
        raise FormatAdapterBundleError(
            "bundle_unsafe_path", f"压缩包包含绝对路径 {raw_name!r}，已拒绝解包。"
        )
    parts = [part for part in cleaned.split("/") if part not in {"", "."}]
    if not parts:
        return None
    if any(part == ".." for part in parts):
        raise FormatAdapterBundleError(
            "bundle_path_traversal",
            f"压缩包包含路径逃逸条目 {raw_name!r}，已拒绝解包。",
        )
    joined = "/".join(parts)
    if len(joined) > MAX_BUNDLE_PATH_LENGTH:
        raise FormatAdapterBundleError(
            "bundle_path_too_long", "压缩包内文件路径过长，已拒绝解包。"
        )
    return PurePosixPath(*parts)


def _strip_common_root(
    entries: list[tuple[PurePosixPath, bytes]],
    *,
    subdir_prefix: str | None = None,
) -> list[tuple[PurePosixPath, bytes]]:
    if not entries:
        return entries
    top_names = {rel.parts[0] for rel, _ in entries}
    stripped = (
        [(PurePosixPath(*rel.parts[1:]), data) for rel, data in entries]
        if len(top_names) == 1 and all(len(rel.parts) > 1 for rel, _ in entries)
        else entries
    )
    if subdir_prefix:
        prefix_parts = tuple(p for p in subdir_prefix.strip("/").split("/") if p)
        if prefix_parts:
            sub_entries: list[tuple[PurePosixPath, bytes]] = []
            plen = len(prefix_parts)
            for rel, data in stripped:
                if len(rel.parts) > plen and rel.parts[:plen] == prefix_parts:
                    sub_entries.append((PurePosixPath(*rel.parts[plen:]), data))
            if sub_entries:
                return sub_entries
    return stripped


def _extract_zip_entries(
    archive_bytes: bytes, *, subdir_prefix: str | None = None
) -> list[tuple[PurePosixPath, bytes]]:
    entries: list[tuple[PurePosixPath, bytes]] = []
    seen_paths: set[str] = set()
    total_bytes = 0
    try:
        zf = zipfile.ZipFile(io.BytesIO(archive_bytes))
    except zipfile.BadZipFile as exc:
        raise FormatAdapterBundleError(
            "bundle_invalid_archive", f"无法解析 ZIP 归档：{exc}"
        ) from None
    with zf:
        for info in zf.infolist():
            mode = (info.external_attr >> 16) & 0xFFFF
            if stat.S_ISLNK(mode):
                raise FormatAdapterBundleError(
                    "bundle_symlink_forbidden",
                    f"压缩包禁止包含符号链接：{info.filename}",
                )
            if info.is_dir():
                _validate_member_relpath(info.filename)
                continue
            rel = _validate_member_relpath(info.filename)
            if rel is None:
                continue
            if len(entries) >= MAX_BUNDLE_FILES:
                raise FormatAdapterBundleError(
                    "bundle_too_many_files",
                    f"压缩包文件数量超过上限（最多 {MAX_BUNDLE_FILES} 个文件）。",
                )
            key = rel.as_posix().casefold()
            if key in seen_paths:
                raise FormatAdapterBundleError(
                    "bundle_duplicate_path",
                    f"压缩包存在冲突或重复路径：{rel.as_posix()}",
                )
            seen_paths.add(key)
            if info.file_size > MAX_BUNDLE_UNPACKED_BYTES:
                raise FormatAdapterBundleError(
                    "bundle_unpacked_size_exceeded",
                    "压缩包解压后体积超出 64 MiB 限制。",
                    status_code=413,
                )
            with zf.open(info, "r") as handle:
                chunks: list[bytes] = []
                while True:
                    chunk = handle.read(65536)
                    if not chunk:
                        break
                    total_bytes += len(chunk)
                    if total_bytes > MAX_BUNDLE_UNPACKED_BYTES:
                        raise FormatAdapterBundleError(
                            "bundle_unpacked_size_exceeded",
                            "压缩包解压后总体积超出 64 MiB 限制。",
                            status_code=413,
                        )
                    chunks.append(chunk)
            entries.append((rel, b"".join(chunks)))
    return _strip_common_root(entries, subdir_prefix=subdir_prefix)


def _extract_tar_gz_entries(
    archive_bytes: bytes, *, subdir_prefix: str | None = None
) -> list[tuple[PurePosixPath, bytes]]:
    entries: list[tuple[PurePosixPath, bytes]] = []
    seen_paths: set[str] = set()
    total_bytes = 0
    try:
        tf = tarfile.open(fileobj=io.BytesIO(archive_bytes), mode="r:gz")
    except (tarfile.TarError, OSError) as exc:
        raise FormatAdapterBundleError(
            "bundle_invalid_archive", f"无法解析 tar.gz 归档：{exc}"
        ) from None
    with tf:
        for member in tf.getmembers():
            if member.issym() or member.islnk():
                raise FormatAdapterBundleError(
                    "bundle_symlink_forbidden",
                    f"压缩包禁止包含符号链接或硬链接：{member.name}",
                )
            if member.isdir():
                _validate_member_relpath(member.name)
                continue
            if not member.isfile():
                raise FormatAdapterBundleError(
                    "bundle_unsupported_entry",
                    f"压缩包包含不支持的特殊文件条目：{member.name}",
                )
            rel = _validate_member_relpath(member.name)
            if rel is None:
                continue
            if len(entries) >= MAX_BUNDLE_FILES:
                raise FormatAdapterBundleError(
                    "bundle_too_many_files",
                    f"压缩包文件数量超过上限（最多 {MAX_BUNDLE_FILES} 个文件）。",
                )
            key = rel.as_posix().casefold()
            if key in seen_paths:
                raise FormatAdapterBundleError(
                    "bundle_duplicate_path",
                    f"压缩包存在冲突或重复路径：{rel.as_posix()}",
                )
            seen_paths.add(key)
            if member.size > MAX_BUNDLE_UNPACKED_BYTES:
                raise FormatAdapterBundleError(
                    "bundle_unpacked_size_exceeded",
                    "压缩包解压后体积超出 64 MiB 限制。",
                    status_code=413,
                )
            handle = tf.extractfile(member)
            if handle is None:
                continue
            chunks: list[bytes] = []
            with handle:
                while True:
                    chunk = handle.read(65536)
                    if not chunk:
                        break
                    total_bytes += len(chunk)
                    if total_bytes > MAX_BUNDLE_UNPACKED_BYTES:
                        raise FormatAdapterBundleError(
                            "bundle_unpacked_size_exceeded",
                            "压缩包解压后总体积超出 64 MiB 限制。",
                            status_code=413,
                        )
                    chunks.append(chunk)
            entries.append((rel, b"".join(chunks)))
    return _strip_common_root(entries, subdir_prefix=subdir_prefix)


def _format_data_scope(capabilities: list[str], media_types: list[str]) -> str:
    cap_labels = []
    if "import" in capabilities:
        cap_labels.append("解析上传的标注导入文件")
    if "export" in capabilities:
        cap_labels.append("渲染项目标注与受限导出文件")
    media_text = "、".join(media_types) if media_types else "通用"
    action_text = "、".join(cap_labels) if cap_labels else "格式转换"
    return f"仅通过 stdio 访问本次作业的只读输入与受限输出目录（媒体模态：{media_text}；范围：{action_text}）"


def prune_expired_staged_bundles(base_dir: Path | None = None) -> int:
    root = bundle_staging_root(base_dir)
    now = datetime.now(UTC)
    removed = 0
    for child in list(root.iterdir()):
        if not child.is_dir():
            continue
        meta_path = child / "meta.json"
        expired = False
        if not meta_path.is_file():
            expired = True
        else:
            try:
                meta = json.loads(meta_path.read_text(encoding="utf-8"))
                expires_at = datetime.fromisoformat(str(meta.get("expires_at") or ""))
                if expires_at <= now:
                    expired = True
            except Exception:
                expired = True
        if expired:
            shutil.rmtree(child, ignore_errors=True)
            removed += 1
    return removed


def stage_uploaded_format_adapter_bundle(
    *,
    filename: str,
    archive_bytes: bytes,
    uploaded_by_id: str,
    base_dir: Path | None = None,
    source_kind: Literal["uploaded_bundle", "url_bundle"] = "uploaded_bundle",
    source_url: str | None = None,
    subdir_prefix: str | None = None,
) -> StagedFormatAdapterBundleOut:
    prune_expired_staged_bundles(base_dir)
    cleaned_name = Path(filename or "bundle.zip").name
    lower_name = cleaned_name.lower()
    if not any(lower_name.endswith(suffix) for suffix in _ALLOWED_ARCHIVE_SUFFIXES):
        raise FormatAdapterBundleError(
            "bundle_unsupported_format",
            "仅支持 .zip、.tar.gz 或 .tgz 格式的格式插件包。",
        )
    if not archive_bytes:
        raise FormatAdapterBundleError("bundle_empty", "插件包内容为空。")
    if len(archive_bytes) > MAX_BUNDLE_ARCHIVE_BYTES:
        raise FormatAdapterBundleError(
            "bundle_archive_too_large",
            f"插件包体积超过 {MAX_BUNDLE_ARCHIVE_BYTES // (1024 * 1024)} MiB 上限。",
            status_code=413,
        )

    entries = (
        _extract_zip_entries(archive_bytes, subdir_prefix=subdir_prefix)
        if lower_name.endswith(".zip")
        else _extract_tar_gz_entries(archive_bytes, subdir_prefix=subdir_prefix)
    )
    if not entries:
        raise FormatAdapterBundleError("bundle_empty", "插件包内未包含有效文件。")

    entries_map = {rel.as_posix(): data for rel, data in entries}
    manifest_bytes = entries_map.get("manifest.json")
    if manifest_bytes is None:
        raise FormatAdapterBundleError(
            "bundle_missing_manifest",
            "插件包根目录缺少 manifest.json（支持单层顶目录包裹或根目录直接包含 manifest.json）。",
        )
    if len(manifest_bytes) > MAX_MANIFEST_BYTES:
        raise FormatAdapterBundleError(
            "bundle_manifest_too_large",
            f"manifest.json 体积超过 {MAX_MANIFEST_BYTES} 字节上限。",
        )
    try:
        raw_manifest_text = manifest_bytes.decode("utf-8")
        manifest_obj = loads_strict_json(
            manifest_bytes, max_bytes=MAX_MANIFEST_BYTES, label="manifest.json"
        )
    except (UnicodeDecodeError, ValueError) as exc:
        raise FormatAdapterBundleError(
            "bundle_invalid_manifest_json", f"manifest.json 解析失败：{exc}"
        ) from None

    if not isinstance(manifest_obj, dict):
        raise FormatAdapterBundleError(
            "bundle_invalid_manifest", "manifest.json 必须为 JSON 对象。"
        )
    try:
        summary = validate_extension_manifest_v1(manifest_obj)
    except ValueError as exc:
        raise FormatAdapterBundleError("bundle_invalid_manifest", str(exc)) from None
    if summary.extension_point != "format_adapter":
        raise FormatAdapterBundleError(
            "bundle_wrong_extension_point",
            f"该入口仅支持 format_adapter 插件包，当前 manifest.extension_point={summary.extension_point!r}。",
        )
    try:
        parsed_fa = FormatAdapterManifestV1.model_validate(manifest_obj)
        validate_format_id(parsed_fa.extension.format_id)
    except (ValidationError, ValueError) as exc:
        raise FormatAdapterBundleError(
            "bundle_invalid_format_manifest",
            f"格式插件清单不符合 yoao-format-adapter/stdio-v1 规范：{exc}",
        ) from None

    bundle_id = str(uuid.uuid4())
    root = bundle_staging_root(base_dir)
    bundle_dir = root / bundle_id
    source_dir = bundle_dir / "source"
    source_dir.mkdir(parents=True, exist_ok=False)
    try:
        os.chmod(bundle_dir, 0o700)
        os.chmod(source_dir, 0o700)
        resolved_source = source_dir.resolve()
        for rel, data in entries:
            dest = (resolved_source / rel).resolve()
            if resolved_source not in dest.parents:
                raise FormatAdapterBundleError(
                    "bundle_path_traversal",
                    f"检测到路径逃逸：{rel.as_posix()}",
                )
            dest.parent.mkdir(parents=True, exist_ok=True)
            dest.write_bytes(data)

        source_digest = compute_directory_source_digest(resolved_source)
        archive_sha256 = f"sha256:{hashlib.sha256(archive_bytes).hexdigest()}"
        has_uv_lock = (resolved_source / "uv.lock").is_file()
        env_info = probe_isolation_environment()
        permissions = env_info.permissions_for_tier(
            source_tier="third_party",
            capabilities=parsed_fa.capabilities,
        )
        data_scope = _format_data_scope(
            list(parsed_fa.capabilities), list(parsed_fa.extension.media_types)
        )
        confirmation_digest = _canonical_sha256(
            {
                "source_type": source_kind,
                "bundle_id": bundle_id,
                "source_digest": source_digest,
                "plugin_id": parsed_fa.plugin_id,
                "format_id": parsed_fa.extension.format_id,
                "version": parsed_fa.version,
                "protocol_version": parsed_fa.protocol_version,
                "entrypoint": list(parsed_fa.entrypoint),
                "capabilities": sorted(parsed_fa.capabilities),
                "media_types": sorted(parsed_fa.extension.media_types),
                "permissions": sorted(permissions),
                "data_scope": data_scope,
            }
        )
        now = datetime.now(UTC)
        expires_at = (now + timedelta(seconds=BUNDLE_TTL_SECONDS)).isoformat()
        detected_files: list[DetectedPluginFileOut] = []
        for rel_name in (
            "manifest.json",
            "pyproject.toml",
            "uv.lock",
            "package.json",
            "README.md",
            "README.zh-CN.md",
            "INSTALL.md",
            "INSTALL.zh-CN.md",
        ):
            if rel_name in entries_map:
                role_label = (
                    "插件清单"
                    if rel_name == "manifest.json"
                    else "说明文档"
                    if rel_name.startswith("README")
                    else "安装指南"
                    if rel_name.startswith("INSTALL")
                    else "依赖锁"
                    if rel_name == "uv.lock"
                    else "包文件"
                )
                detected_files.append(
                    DetectedPluginFileOut(
                        path=rel_name,
                        role_label=role_label,
                        required=rel_name == "manifest.json",
                        status="valid",
                        size_bytes=len(entries_map[rel_name]),
                        detail=f"已检测到 {rel_name}",
                    )
                )

        icon_preview_url: str | None = None
        if parsed_fa.icon is not None:
            from app.services.plugin_icon_store import (
                PluginIconError,
                read_verified_package_icon,
                sanitize_plugin_icon,
            )

            try:
                loaded_icon = read_verified_package_icon(
                    resolved_source, parsed_fa.icon
                )
                assert loaded_icon is not None
                canonical_icon, icon_bytes = loaded_icon
                sanitized_icon = sanitize_plugin_icon(icon_bytes, canonical_icon)
            except (PluginIconError, ValueError) as exc:
                raise FormatAdapterBundleError(
                    "bundle_invalid_icon",
                    f"格式插件图标校验失败：{exc}",
                ) from None
            icon_preview_url = sanitized_icon.icon_url
            detected_files.append(
                DetectedPluginFileOut(
                    path=canonical_icon,
                    role_label="插件品牌图标",
                    required=False,
                    status="valid",
                    size_bytes=len(icon_bytes),
                    detail=sanitized_icon.detail,
                )
            )

        preview = StagedFormatAdapterBundleOut(
            bundle_id=bundle_id,
            source_kind=source_kind,
            source_url=source_url,
            filename=cleaned_name,
            archive_sha256=archive_sha256,
            source_digest=source_digest,
            confirmation_digest=confirmation_digest,
            created_at=utc_now_iso(),
            expires_at=expires_at,
            plugin_id=parsed_fa.plugin_id,
            format_id=parsed_fa.extension.format_id,
            display_name=parsed_fa.display_name or parsed_fa.extension.format_id,
            version=parsed_fa.version,
            publisher=parsed_fa.publisher,
            license=parsed_fa.license,
            description=parsed_fa.description,
            homepage=parsed_fa.homepage,
            icon_url=icon_preview_url,
            protocol_version=parsed_fa.protocol_version,
            entrypoint=list(parsed_fa.entrypoint),
            capabilities=list(parsed_fa.capabilities),
            media_types=list(parsed_fa.extension.media_types),
            has_uv_lock=has_uv_lock,
            isolation_backend=env_info.third_party_backend,
            isolation_available=env_info.third_party_available,
            isolation_unavailable_reason=env_info.third_party_unavailable_reason,
            permissions=permissions,
            data_scope=data_scope,
            raw_manifest_json=raw_manifest_text,
            files=detected_files,
        )
        meta_doc = {
            **preview.model_dump(mode="json"),
            "uploaded_by_id": uploaded_by_id,
            "source_dir": str(resolved_source),
        }
        (bundle_dir / "meta.json").write_text(
            json.dumps(meta_doc, indent=2, ensure_ascii=False), encoding="utf-8"
        )
        return preview
    except BaseException:
        shutil.rmtree(bundle_dir, ignore_errors=True)
        raise


def _parse_github_archive_target(raw_url: str) -> tuple[str, str, str | None] | None:
    parsed = urlparse(raw_url)
    host = (parsed.hostname or "").lower()
    if host != "github.com":
        return None
    parts = [p for p in parsed.path.strip("/").split("/") if p]
    if len(parts) < 2:
        return None
    owner, repo = parts[0], parts[1]
    if repo.endswith(".git"):
        repo = repo[:-4]
    ref = "main"
    subdir: str | None = None
    if len(parts) >= 4 and parts[2] in {"tree", "blob"}:
        ref = parts[3]
        sub_parts = parts[4:]
        if parts[2] == "blob" and sub_parts and sub_parts[-1] == "manifest.json":
            sub_parts = sub_parts[:-1]
        subdir = "/".join(sub_parts) or None
    elif len(parts) > 2:
        return None
    archive_url = f"https://codeload.github.com/{owner}/{repo}/tar.gz/{ref}"
    return archive_url, f"{repo}-{ref}.tar.gz", subdir


async def stage_url_format_adapter_bundle(
    *,
    url: str,
    uploaded_by_id: str,
    allow_internal: bool = False,
    security_profile: str = "default",
    trusted_internal_networks: tuple[str, ...] = (),
    base_dir: Path | None = None,
) -> StagedFormatAdapterBundleOut:
    cleaned_url = url.strip()
    if not cleaned_url:
        raise FormatAdapterBundleError("bundle_invalid_url", "请填写有效的插件包链接。")
    gh = _parse_github_archive_target(cleaned_url)
    if gh is not None:
        download_url, filename, subdir_prefix = gh
    else:
        parsed = urlparse(cleaned_url)
        leaf = Path(parsed.path).name or "bundle.zip"
        if not any(leaf.lower().endswith(s) for s in _ALLOWED_ARCHIVE_SUFFIXES):
            raise FormatAdapterBundleError(
                "bundle_unsupported_url",
                "链接必须指向 .zip、.tar.gz、.tgz 归档或 GitHub 仓库/目录链接。",
            )
        download_url, filename, subdir_prefix = cleaned_url, leaf, None

    try:
        resolve_source_layout(
            cleaned_url,
            allow_internal=allow_internal,
            security_profile=security_profile,
            trusted_internal_networks=trusted_internal_networks,
        )
        resolve_source_layout(
            download_url,
            allow_internal=allow_internal,
            security_profile=security_profile,
            trusted_internal_networks=trusted_internal_networks,
        )
    except ValueError as exc:
        raise FormatAdapterBundleError(
            f"bundle_{exc}",
            f"插件包链接未通过安全策略校验：{exc}",
            status_code=422,
        ) from None

    chunks: list[bytes] = []
    total = 0
    try:
        async with httpx.AsyncClient(
            timeout=httpx.Timeout(20.0, connect=8.0),
            follow_redirects=False,
        ) as client:
            async with client.stream("GET", download_url) as resp:
                if resp.status_code in {301, 302, 303, 307, 308}:
                    raise FormatAdapterBundleError(
                        "bundle_url_redirect_forbidden",
                        "安全策略禁止插件包下载自动重定向，请提供直达归档链接。",
                        status_code=422,
                    )
                if resp.status_code != 200:
                    raise FormatAdapterBundleError(
                        "bundle_download_failed",
                        f"下载插件包失败（HTTP {resp.status_code}）。",
                        status_code=502,
                    )
                async for chunk in resp.aiter_bytes(65536):
                    total += len(chunk)
                    if total > MAX_BUNDLE_ARCHIVE_BYTES:
                        raise FormatAdapterBundleError(
                            "bundle_archive_too_large",
                            f"远程插件包超过 {MAX_BUNDLE_ARCHIVE_BYTES // (1024 * 1024)} MiB 上限。",
                            status_code=413,
                        )
                    chunks.append(chunk)
    except FormatAdapterBundleError:
        raise
    except httpx.HTTPError as exc:
        raise FormatAdapterBundleError(
            "bundle_download_failed",
            f"下载远程插件包失败：{exc}",
            status_code=502,
        ) from None

    return stage_uploaded_format_adapter_bundle(
        filename=filename,
        archive_bytes=b"".join(chunks),
        uploaded_by_id=uploaded_by_id,
        base_dir=base_dir,
        source_kind="url_bundle",
        source_url=cleaned_url,
        subdir_prefix=subdir_prefix,
    )


def load_staged_format_adapter_bundle(
    bundle_id: str,
    *,
    base_dir: Path | None = None,
) -> tuple[StagedFormatAdapterBundleOut, Path]:
    prune_expired_staged_bundles(base_dir)
    try:
        normalized = str(uuid.UUID(bundle_id.strip()))
    except ValueError:
        raise FormatAdapterBundleError(
            "bundle_not_found", "无效的暂存插件包标识。", status_code=404
        ) from None
    bundle_dir = bundle_staging_root(base_dir) / normalized
    meta_path = bundle_dir / "meta.json"
    source_dir = bundle_dir / "source"
    if not meta_path.is_file() or not source_dir.is_dir():
        raise FormatAdapterBundleError(
            "bundle_not_found",
            "暂存插件包不存在或已过期，请重新上传。",
            status_code=404,
        )
    meta = json.loads(meta_path.read_text(encoding="utf-8"))
    expires_at = datetime.fromisoformat(str(meta.get("expires_at") or ""))
    if expires_at <= datetime.now(UTC):
        shutil.rmtree(bundle_dir, ignore_errors=True)
        raise FormatAdapterBundleError(
            "bundle_expired",
            "暂存插件包已过期并自动清理，请重新上传。",
            status_code=410,
        )
    try:
        actual_digest = compute_directory_source_digest(source_dir)
    except FormatAdapterArtifactError as exc:
        shutil.rmtree(bundle_dir, ignore_errors=True)
        raise FormatAdapterBundleError(
            exc.error_code, exc.message, status_code=exc.status_code
        ) from None
    if actual_digest != meta.get("source_digest"):
        shutil.rmtree(bundle_dir, ignore_errors=True)
        raise FormatAdapterBundleError(
            "bundle_digest_mismatch",
            "暂存插件包内容摘要已变化，已拒绝安装并清理暂存。",
            status_code=409,
        )
    preview_data = {
        k: v for k, v in meta.items() if k not in {"uploaded_by_id", "source_dir"}
    }
    return StagedFormatAdapterBundleOut.model_validate(
        preview_data
    ), source_dir.resolve()


def delete_staged_format_adapter_bundle(
    bundle_id: str,
    *,
    base_dir: Path | None = None,
) -> bool:
    try:
        normalized = str(uuid.UUID(bundle_id.strip()))
    except ValueError:
        return False
    bundle_dir = bundle_staging_root(base_dir) / normalized
    if not bundle_dir.exists():
        return False
    shutil.rmtree(bundle_dir, ignore_errors=True)
    return True
