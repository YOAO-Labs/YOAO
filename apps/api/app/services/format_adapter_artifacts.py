"""Immutable artifact store and official package resolver for stdio format adapters."""

from __future__ import annotations

from collections.abc import AsyncIterator
from contextlib import asynccontextmanager
import hashlib
import os
from pathlib import Path, PurePosixPath
import shutil
import stat
import tempfile
from typing import Any

from app.modules.labeling.format_adapter_contract import (
    ARTIFACT_SHA256_PATTERN,
    FormatAdapterManifestV1,
    validate_format_id,
)
from app.services.plugin_deploy_operations import plugin_deploy_operations_directory
from app.services.plugin_url_inspector import (
    MAX_MANIFEST_BYTES,
    loads_strict_json,
)

OFFICIAL_FORMAT_ADAPTER_SLUGS: dict[str, str] = {
    "yoao.format.labelme-json": "labelme-json",
    "labelme-json": "labelme-json",
}


class FormatAdapterArtifactError(RuntimeError):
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
        return {"error_code": self.error_code, "message": self.message}


def format_adapter_artifacts_root(base_dir: Path | None = None) -> Path:
    if base_dir is not None:
        root = base_dir
    else:
        env_dir = os.environ.get("FORMAT_ADAPTER_ARTIFACTS_DIR", "").strip()
        if env_dir:
            root = Path(env_dir)
        else:
            root = plugin_deploy_operations_directory() / "format-adapter-artifacts"
    if not root.is_dir():
        root.mkdir(parents=True, exist_ok=True)
    try:
        os.chmod(root, 0o700)
    except OSError:
        pass
    return root.resolve()


def compute_directory_source_digest(source_dir: Path) -> str:
    root = source_dir.resolve()
    if not root.is_dir():
        raise FormatAdapterArtifactError(
            "format_adapter_artifact_missing",
            f"格式插件制品目录不存在：{root}",
            status_code=404,
        )
    files: list[tuple[str, Path]] = []
    for current, dirs, filenames in os.walk(root, followlinks=False):
        dirs.sort()
        cur_path = Path(current)
        for dirname in list(dirs):
            if dirname == "__pycache__":
                dirs.remove(dirname)
                continue
            if (cur_path / dirname).is_symlink():
                raise FormatAdapterArtifactError(
                    "bundle_symlink_forbidden",
                    f"插件制品目录禁止包含符号链接：{dirname}",
                )
        for fname in sorted(filenames):
            fpath = cur_path / fname
            if fpath.is_symlink():
                raise FormatAdapterArtifactError(
                    "bundle_symlink_forbidden",
                    f"插件制品目录禁止包含符号链接：{fname}",
                )
            rel = fpath.relative_to(root).as_posix()
            files.append((rel, fpath))
    files.sort(key=lambda item: item[0])
    hasher = hashlib.sha256()
    for rel, fpath in files:
        data = fpath.read_bytes()
        hasher.update(rel.encode("utf-8"))
        hasher.update(b"\x00")
        hasher.update(str(len(data)).encode("ascii"))
        hasher.update(b"\x00")
        hasher.update(hashlib.sha256(data).digest())
    return f"sha256:{hasher.hexdigest()}"


def _make_tree_writable(path: Path) -> None:
    if not path.exists():
        return
    for current, dirs, files in os.walk(path, topdown=True, followlinks=False):
        cur = Path(current)
        try:
            os.chmod(cur, 0o700)
        except OSError:
            pass
        for fname in files:
            try:
                os.chmod(cur / fname, 0o600)
            except OSError:
                pass


def _make_tree_readonly(path: Path) -> None:
    for current, dirs, files in os.walk(path, topdown=False, followlinks=False):
        cur = Path(current)
        for fname in files:
            fpath = cur / fname
            try:
                mode = fpath.stat().st_mode
                exec_bits = mode & (stat.S_IXUSR | stat.S_IXGRP | stat.S_IXOTH)
                os.chmod(fpath, 0o555 if exec_bits else 0o444)
            except OSError:
                pass
        try:
            os.chmod(cur, 0o555)
        except OSError:
            pass


def load_and_validate_package_manifest(
    source_dir: Path,
) -> tuple[FormatAdapterManifestV1, dict[str, Any], str]:
    manifest_path = source_dir / "manifest.json"
    if not manifest_path.is_file() or manifest_path.is_symlink():
        raise FormatAdapterArtifactError(
            "bundle_missing_manifest",
            "插件包根目录缺少 manifest.json。",
        )
    raw_bytes = manifest_path.read_bytes()
    if len(raw_bytes) > MAX_MANIFEST_BYTES:
        raise FormatAdapterArtifactError(
            "bundle_manifest_too_large",
            f"manifest.json 体积超过 {MAX_MANIFEST_BYTES} 字节上限。",
        )
    try:
        raw_text = raw_bytes.decode("utf-8")
        manifest_obj = loads_strict_json(
            raw_bytes, max_bytes=MAX_MANIFEST_BYTES, label="manifest.json"
        )
    except (UnicodeDecodeError, ValueError) as exc:
        raise FormatAdapterArtifactError(
            "bundle_invalid_manifest_json",
            f"manifest.json 解析失败：{exc}",
        ) from None
    if not isinstance(manifest_obj, dict):
        raise FormatAdapterArtifactError(
            "bundle_invalid_manifest", "manifest.json 必须为 JSON 对象。"
        )
    try:
        parsed = FormatAdapterManifestV1.model_validate(manifest_obj)
        validate_format_id(parsed.extension.format_id)
    except Exception as exc:
        raise FormatAdapterArtifactError(
            "bundle_invalid_format_manifest",
            f"格式插件清单不符合 yoao-format-adapter/stdio-v1 规范：{exc}",
        ) from None
    if parsed.icon is not None:
        from app.services.plugin_icon_store import (
            PluginIconError,
            read_verified_package_icon,
            sanitize_plugin_icon,
        )

        try:
            loaded = read_verified_package_icon(source_dir, parsed.icon)
            assert loaded is not None
            canonical_icon, icon_bytes = loaded
            sanitize_plugin_icon(icon_bytes, canonical_icon)
        except (PluginIconError, ValueError) as exc:
            raise FormatAdapterArtifactError(
                "bundle_invalid_icon",
                f"格式插件图标校验失败：{exc}",
            ) from None
    return parsed, manifest_obj, raw_text


def commit_immutable_artifact(
    source_dir: Path,
    *,
    installation_id: str,
    expected_digest: str,
    base_dir: Path | None = None,
) -> tuple[str, Path]:
    if not ARTIFACT_SHA256_PATTERN.fullmatch(expected_digest):
        raise FormatAdapterArtifactError(
            "format_adapter_invalid_digest",
            f"无效的制品摘要格式：{expected_digest!r}",
        )
    src = source_dir.resolve()
    actual_digest = compute_directory_source_digest(src)
    if actual_digest != expected_digest:
        raise FormatAdapterArtifactError(
            "bundle_digest_mismatch",
            "插件包内容摘要与确认摘要不一致，已拒绝固化。",
            status_code=409,
        )
    digest_hex = expected_digest.split(":", 1)[1]
    rel_path = f"{installation_id}/{digest_hex}"
    root = format_adapter_artifacts_root(base_dir)
    install_parent = (root / installation_id).resolve()
    dest = (install_parent / digest_hex).resolve()
    if root not in dest.parents:
        raise FormatAdapterArtifactError(
            "format_adapter_unsafe_artifact_path",
            "非法制品目标路径。",
        )
    install_parent.mkdir(parents=True, exist_ok=True)
    tmp_dest = install_parent / f".tmp-{digest_hex}-{os.getpid()}"
    if tmp_dest.exists():
        _make_tree_writable(tmp_dest)
        shutil.rmtree(tmp_dest, ignore_errors=True)
    try:
        tmp_dest.mkdir(parents=True, exist_ok=False)
        for current, dirs, filenames in os.walk(src, followlinks=False):
            dirs.sort()
            cur = Path(current)
            if "__pycache__" in dirs:
                dirs.remove("__pycache__")
            for dirname in dirs:
                if (cur / dirname).is_symlink():
                    raise FormatAdapterArtifactError(
                        "bundle_symlink_forbidden",
                        f"插件包禁止包含符号链接：{dirname}",
                    )
            rel_dir = cur.relative_to(src)
            target_dir = tmp_dest / rel_dir
            target_dir.mkdir(parents=True, exist_ok=True)
            for fname in sorted(filenames):
                src_file = cur / fname
                if src_file.is_symlink():
                    raise FormatAdapterArtifactError(
                        "bundle_symlink_forbidden",
                        f"插件包禁止包含符号链接：{fname}",
                    )
                dst_file = target_dir / fname
                shutil.copy2(src_file, dst_file, follow_symlinks=False)
        copied_digest = compute_directory_source_digest(tmp_dest)
        if copied_digest != expected_digest:
            raise FormatAdapterArtifactError(
                "bundle_digest_mismatch",
                "固化制品二次校验失败。",
                status_code=409,
            )
        _make_tree_readonly(tmp_dest)
        if dest.exists():
            _make_tree_writable(dest)
            shutil.rmtree(dest, ignore_errors=True)
        tmp_dest.rename(dest)
        return rel_path, dest.resolve()
    except BaseException:
        if tmp_dest.exists():
            _make_tree_writable(tmp_dest)
            shutil.rmtree(tmp_dest, ignore_errors=True)
        raise


def resolve_installed_artifact_dir(
    artifact_path: str,
    *,
    base_dir: Path | None = None,
) -> Path:
    cleaned = artifact_path.strip()
    if not cleaned or "\x00" in cleaned or "\\" in cleaned or cleaned.startswith("/"):
        raise FormatAdapterArtifactError(
            "format_adapter_unsafe_artifact_path",
            "已安装格式插件制品路径非法。",
            status_code=500,
        )
    posix = PurePosixPath(cleaned)
    if any(part in {"", ".", ".."} for part in posix.parts):
        raise FormatAdapterArtifactError(
            "format_adapter_unsafe_artifact_path",
            "已安装格式插件制品路径包含非法段。",
            status_code=500,
        )
    root = format_adapter_artifacts_root(base_dir)
    resolved = (root / posix).resolve()
    if root not in resolved.parents:
        raise FormatAdapterArtifactError(
            "format_adapter_unsafe_artifact_path",
            "已安装格式插件制品路径越界。",
            status_code=500,
        )
    return resolved


def verify_installed_artifact(
    artifact_path: str,
    *,
    expected_digest: str,
    base_dir: Path | None = None,
) -> Path:
    if not ARTIFACT_SHA256_PATTERN.fullmatch(expected_digest):
        raise FormatAdapterArtifactError(
            "format_adapter_invalid_digest",
            "已记录的格式插件制品摘要非法。",
            status_code=500,
        )
    resolved = resolve_installed_artifact_dir(artifact_path, base_dir=base_dir)
    if not resolved.is_dir():
        raise FormatAdapterArtifactError(
            "format_adapter_artifact_missing",
            "已安装格式插件的不可变制品目录丢失，请重新安装。",
            status_code=503,
        )
    actual_digest = compute_directory_source_digest(resolved)
    if actual_digest != expected_digest:
        raise FormatAdapterArtifactError(
            "format_adapter_artifact_tampered",
            "已安装格式插件制品摘要校验失败，可能已被修改，已拒绝执行。",
            status_code=409,
        )
    return resolved


def remove_installed_artifact(
    artifact_path: str | None,
    *,
    base_dir: Path | None = None,
) -> bool:
    if not artifact_path:
        return False
    try:
        resolved = resolve_installed_artifact_dir(artifact_path, base_dir=base_dir)
    except FormatAdapterArtifactError:
        return False
    if not resolved.exists():
        return False
    _make_tree_writable(resolved)
    shutil.rmtree(resolved, ignore_errors=True)
    parent = resolved.parent
    root = format_adapter_artifacts_root(base_dir)
    if parent != root and parent.is_dir():
        try:
            parent.rmdir()
        except OSError:
            pass
    return True


def _resolve_official_format_adapter_target(
    plugin_id_or_slug: str,
) -> tuple[str, str, str | None, str | None]:
    """Return ``(slug, repo_path, source_repo, pinned_ref)`` for an official format adapter."""
    from app.services.plugin_catalog_sync import get_cached_official_plugin_catalog

    cleaned = plugin_id_or_slug.strip()
    needle = cleaned.lower()
    snapshot = get_cached_official_plugin_catalog()
    matches = [
        item
        for item in snapshot.items
        if needle == item.catalog_id.lower()
        or any(needle == alias.lower() for alias in item.match_plugin_ids)
    ]
    catalog_item = matches[0] if len(matches) == 1 else None
    if (
        catalog_item is not None
        and catalog_item.extension_point == "format_adapter"
        and catalog_item.repo_path.startswith("plugins/format-adapter/")
    ):
        slug = catalog_item.repo_path.rsplit("/", 1)[-1]
        return (
            slug,
            catalog_item.repo_path,
            snapshot.source_repo or None,
            catalog_item.commit_sha or None,
        )

    slug = OFFICIAL_FORMAT_ADAPTER_SLUGS.get(cleaned)
    if slug is None:
        raise FormatAdapterArtifactError(
            "official_format_adapter_not_found",
            f"未知的官方格式插件：{plugin_id_or_slug!r}",
            status_code=404,
        )
    return slug, f"plugins/format-adapter/{slug}", None, None


def _find_local_official_format_adapter_dir(slug: str) -> Path | None:
    candidates: list[Path] = []
    env_dir = os.environ.get("YOAO_OFFICIAL_FORMAT_ADAPTERS_DIR", "").strip()
    if env_dir:
        candidates.append(Path(env_dir) / slug)
    env_plugins = os.environ.get("YOAO_PLUGINS_DIR", "").strip()
    if env_plugins:
        candidates.append(Path(env_plugins) / "plugins" / "format-adapter" / slug)
    candidates.extend(
        [
            Path("/opt/yoao/official_format_adapters") / slug,
            Path("/app/official_format_adapters") / slug,
        ]
    )
    resolved_parents = Path(__file__).resolve().parents
    if len(resolved_parents) > 4:
        repo_root = resolved_parents[4]
        candidates.extend(
            [
                repo_root
                / "third-party"
                / "YOAO-Plugins"
                / "plugins"
                / "format-adapter"
                / slug,
                repo_root.parent.parent
                / "YOAO-plugins"
                / "main"
                / "plugins"
                / "format-adapter"
                / slug,
            ]
        )
    for candidate in candidates:
        if (candidate / "manifest.json").is_file():
            return candidate.resolve()
    return None


def official_format_adapter_source_dir(plugin_id_or_slug: str) -> Path:
    slug, _, _, _ = _resolve_official_format_adapter_target(plugin_id_or_slug)
    local_dir = _find_local_official_format_adapter_dir(slug)
    if local_dir is not None:
        return local_dir
    raise FormatAdapterArtifactError(
        "official_format_adapter_package_unavailable",
        f"当前运行环境未找到官方格式插件 {slug!r} 的本地包，请确认官方插件制品目录可用。",
        status_code=503,
    )


@asynccontextmanager
async def acquire_official_format_adapter_source(
    plugin_id_or_slug: str,
) -> AsyncIterator[tuple[Path, dict[str, Any]]]:
    """Resolve an official format adapter from local override or remote official repo."""
    from app.services.plugin_catalog_sync import (
        PluginCatalogSyncError,
        download_official_format_adapter_tree,
    )

    slug, repo_path, source_repo, pinned_ref = _resolve_official_format_adapter_target(
        plugin_id_or_slug
    )
    local_dir = _find_local_official_format_adapter_dir(slug)
    if local_dir is not None:
        yield (
            local_dir,
            {
                "kind": "official_catalog",
                "source": "local",
                "repo_path": repo_path,
            },
        )
        return

    try:
        (
            files,
            owner_repo,
            resolved_ref,
            commit_sha,
        ) = await download_official_format_adapter_tree(
            repo_path=repo_path,
            source_repo=source_repo,
            ref=pinned_ref,
        )
    except PluginCatalogSyncError as exc:
        raise FormatAdapterArtifactError(
            exc.error_code, exc.message, status_code=exc.status_code
        ) from None

    with tempfile.TemporaryDirectory(prefix=f"yoao-official-fa-{slug}-") as tmp_str:
        staged_root = Path(tmp_str).resolve()
        for rel, (content, mode) in files.items():
            dst = (staged_root / PurePosixPath(rel)).resolve()
            if staged_root not in dst.parents:
                raise FormatAdapterArtifactError(
                    "bundle_path_traversal",
                    f"官方格式插件路径越界：{rel!r}",
                )
            dst.parent.mkdir(parents=True, exist_ok=True)
            dst.write_bytes(content)
            try:
                os.chmod(dst, mode)
            except OSError:
                pass
        yield (
            staged_root,
            {
                "kind": "official_catalog",
                "source": "remote",
                "repo": owner_repo,
                "ref": resolved_ref,
                "commit_sha": commit_sha,
                "repo_path": repo_path,
            },
        )
