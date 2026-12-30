"""Remote official plugin catalog synchronization and atomic local cache store."""

from __future__ import annotations

import asyncio
import configparser
import hashlib
import io
import json
import os
import re
import stat
import tarfile
import tempfile
import tomllib
from collections.abc import Awaitable, Callable, Iterator, Mapping
from contextlib import contextmanager
from dataclasses import dataclass
from datetime import UTC, datetime
from pathlib import Path
from typing import Any, Literal, TextIO
from urllib.parse import quote, unquote, urlparse

import httpx
from pydantic import BaseModel, ConfigDict, Field, ValidationError
from sqlalchemy.ext.asyncio import AsyncSession
from yoao._plugin_uv import is_source_tree_input, update_source_tree_digest
from yoao.contracts.inference.os_primitives import acquire_file_lock, lock_fd
from yoao.plugin_artifact_cache import normalize_target_arch

from app.modules.identity.preference_models import validate_theme_tokens_map
from app.services.plugin_icon_store import (
    PluginIconError,
    PluginIconStore,
    SanitizedPluginIcon,
    migrate_official_catalog_snapshot_icons,
    sanitize_plugin_icon,
)
from app.services.plugin_url_inspector import (
    MAX_ICON_BYTES,
    MAX_LICENSE_BYTES,
    MAX_MANIFEST_BYTES,
    MAX_README_BYTES,
    MAX_TOKENS_BYTES,
    PLUGIN_DOC_SPECS,
    DetectedPluginFileOut,
    append_detected_doc_files,
    contrast_ratio_hex,
    decode_plugin_docs,
    loads_strict_json,
    validate_extension_manifest_v1,
    validate_safe_relative_path,
)

CACHE_FILENAME = "official-catalog.json"
MAX_CONCURRENT_PLUGIN_FETCHES = 8
MAX_GITHUB_API_JSON_BYTES = 16 * 1024 * 1024
MAX_GIT_REFS_BYTES = 4 * 1024 * 1024
MAX_CATALOG_ARCHIVE_BYTES = 32 * 1024 * 1024
MAX_PYPROJECT_BYTES = 262_144
MAX_PLUGIN_INPUT_BYTES = 32 * 1024 * 1024
_TARGET_ARTIFACTS_SOURCE = "source-v3"
_CACHE_LOCK_FILENAME = ".official-catalog.lock"
_HAS_DIR_FD = os.name == "posix"

_CATALOG_REF_RE = re.compile(r"^[A-Za-z0-9._/-]{1,64}$")
_COMMIT_SHA_RE = re.compile(r"^[0-9a-f]{40}$")
_REPO_SEGMENT_RE = re.compile(r"^[A-Za-z0-9_.-]{1,100}$")
_SLUG_RE = re.compile(r"^[a-z0-9]+(?:[._-][a-z0-9]+)*$")

ExtensionPointKind = Literal["theme", "inference", "trainer", "format_adapter"]
CatalogCategoryKind = Literal["ui_theme", "inference", "trainer", "format_adapter"]
ScopeTierKind = Literal["personal", "project", "platform"]

JsonFetcher = Callable[[str], Awaitable[tuple[int, Any]]]
BytesFetcher = Callable[[str, int], Awaitable[tuple[int, bytes]]]


@dataclass(frozen=True)
class PluginDirKindSpec:
    dir_kind: str
    extension_point: ExtensionPointKind
    category: CatalogCategoryKind
    scope_tier: ScopeTierKind


_DIR_KIND_SPECS: dict[str, PluginDirKindSpec] = {
    "theme": PluginDirKindSpec(
        dir_kind="theme",
        extension_point="theme",
        category="ui_theme",
        scope_tier="personal",
    ),
    "inference": PluginDirKindSpec(
        dir_kind="inference",
        extension_point="inference",
        category="inference",
        scope_tier="project",
    ),
    "trainer": PluginDirKindSpec(
        dir_kind="trainer",
        extension_point="trainer",
        category="trainer",
        scope_tier="project",
    ),
    "format-adapter": PluginDirKindSpec(
        dir_kind="format-adapter",
        extension_point="format_adapter",
        category="format_adapter",
        scope_tier="project",
    ),
}


class PluginCatalogSyncError(Exception):
    """Structured error raised when official remote plugin catalog sync fails."""

    def __init__(self, status_code: int, error_code: str, message: str) -> None:
        super().__init__(message)
        self.status_code = status_code
        self.error_code = error_code
        self.message = message


class CatalogWeightAssetOut(BaseModel):
    id: str
    path: str
    size_bytes: int | None = None
    sha256: str | None = None
    license: str = "Apache-2.0"
    redistributable: bool = True
    auth_scope: str | None = None
    license_terms: str | None = None
    source_url: str | None = None
    acquisition_instructions: str | None = None


class CatalogTargetArtifactOut(BaseModel):
    os: str = "linux"
    arch: str
    device: str
    execution_mode: Literal["container", "uv_venv"] = "container"
    python_version: str | None = None
    artifact: str | None = None
    lockfile: str | None = None
    lockfile_sha256: str | None = None
    entrypoint: list[str] | None = None
    capabilities: list[str] | None = Field(default=None, min_length=1)
    weights: list[CatalogWeightAssetOut] = Field(default_factory=list)
    extras: list[str] = Field(default_factory=list)
    system_dependencies: list[str] = Field(default_factory=list)


class _ContainerMetadata(BaseModel, extra="forbid"):
    schema_version: Literal[1] = 1
    python_version: str | None = None
    lockfile: str | None = None
    lockfile_sha256: str | None = Field(default=None, pattern="^[0-9a-f]{64}$")
    artifact: str | None = None
    entrypoint: list[str] | None = None
    weights: list[dict[str, Any]] = Field(default_factory=list)
    target_artifacts: list[dict[str, Any]]
    models: list[Any] = Field(default_factory=list)


class RemoteCatalogPluginItemOut(BaseModel):
    model_config = ConfigDict(extra="ignore")

    catalog_id: str
    category: CatalogCategoryKind
    extension_point: ExtensionPointKind
    scope_tier: ScopeTierKind
    display_name: str
    version: str
    publisher: str
    license: str
    source_tier: Literal["official"] = "official"
    summary: str
    capabilities: list[str]
    homepage: str
    source_url: str
    repo_path: str
    commit_sha: str
    content_hash: str
    source_tree_sha256: str | None = None
    icon_url: str | None = None
    readme_markdown: str = ""
    readme_markdown_zh_cn: str | None = None
    readme_markdown_en: str | None = None
    install_markdown: str = ""
    install_markdown_zh_cn: str | None = None
    install_markdown_en: str | None = None
    raw_manifest_json: str | None = None
    artifact: str | None = None
    lockfile: str | None = None
    lockfile_sha256: str | None = None
    python_version: str | None = None
    entrypoint: list[str] | None = None
    target_artifacts: list[CatalogTargetArtifactOut] = Field(default_factory=list)
    weights: list[CatalogWeightAssetOut] = Field(default_factory=list)
    models: list[str] = Field(default_factory=list)
    files: list[DetectedPluginFileOut] = Field(default_factory=list)
    theme_tokens: dict[str, dict[str, str]] | None = None
    match_plugin_ids: list[str] = Field(default_factory=list)


class RemotePluginCatalogResponse(BaseModel):
    source_repo: str
    ref: str
    commit_sha: str | None = None
    synced_at: str | None = None
    cached: bool = False
    items: list[RemoteCatalogPluginItemOut] = Field(default_factory=list)
    warnings: list[str] = Field(default_factory=list)


class RemotePluginCatalogSyncResponse(RemotePluginCatalogResponse):
    added_ids: list[str] = Field(default_factory=list)
    updated_ids: list[str] = Field(default_factory=list)
    removed_ids: list[str] = Field(default_factory=list)
    unchanged_count: int = 0


_SYNC_LOCK = asyncio.Lock()

_SHA256_HEX_RE = re.compile(r"^[0-9a-f]{64}$")
_NON_REDISTRIBUTABLE_LICENSES = frozenset({"unverified", "restricted", "proprietary"})

OFFICIAL_PLUGIN_ALIASES = {
    "rapidocr": ("yoao.rapidocr", "yoao-rapidocr-plugin"),
    "ultralytics-yolo": (
        "yoao.ultralytics-yolo",
        "yoao-ultralytics-yolo-plugin",
        "yolo",
        "yoao.yolo",
        "yolo-backend",
        "ultralytics-inference",
        "yoao-yolo-plugin",
    ),
}


def _normalize_catalog_sha256(raw: Any) -> str | None:
    if not isinstance(raw, str):
        return None
    cleaned = raw.strip().lower()
    if cleaned.startswith("sha256:"):
        cleaned = cleaned.split(":", 1)[1]
    return cleaned if _SHA256_HEX_RE.fullmatch(cleaned) else None


def _parse_catalog_weight_list(
    raw_weights: Any,
    *,
    default_license: str = "Apache-2.0",
) -> list[CatalogWeightAssetOut]:
    if not isinstance(raw_weights, list):
        return []
    out: list[CatalogWeightAssetOut] = []
    seen_paths: set[str] = set()
    for item in raw_weights:
        if not isinstance(item, dict):
            continue
        raw_path = item.get("path") or item.get("filename") or item.get("id")
        if not isinstance(raw_path, str) or not raw_path.strip():
            continue
        try:
            rel_path = validate_safe_relative_path(raw_path.strip())
        except ValueError:
            continue
        if rel_path in seen_paths:
            continue
        seen_paths.add(rel_path)

        raw_id = item.get("id") or item.get("base_model") or rel_path
        weight_id = str(raw_id).strip() or rel_path
        raw_size = item.get("size_bytes")
        size_bytes = (
            int(raw_size)
            if isinstance(raw_size, int)
            and not isinstance(raw_size, bool)
            and raw_size >= 0
            else None
        )
        sha256 = _normalize_catalog_sha256(item.get("sha256"))
        raw_lic = item.get("license")
        license_terms = (
            str(item["license_terms"]).strip()
            if isinstance(item.get("license_terms"), str)
            and item["license_terms"].strip()
            else None
        )
        if isinstance(raw_lic, dict):
            lic_id = raw_lic.get("identifier") or raw_lic.get("status") or "unverified"
            license_str = str(lic_id).strip() or "unverified"
            if (
                license_terms is None
                and isinstance(raw_lic.get("evidence"), str)
                and raw_lic["evidence"].strip()
            ):
                license_terms = raw_lic["evidence"].strip()
        elif isinstance(raw_lic, str) and raw_lic.strip():
            license_str = raw_lic.strip()
        else:
            license_str = default_license

        default_redist = license_str.lower() not in _NON_REDISTRIBUTABLE_LICENSES
        redistributable = bool(item.get("redistributable", default_redist))
        raw_scope = item.get("auth_scope")
        auth_scope = (
            str(raw_scope).strip()
            if isinstance(raw_scope, str) and raw_scope.strip()
            else ("public" if redistributable else f"license:{license_str.lower()}")
        )
        raw_url = item.get("source_url") or item.get("source")
        source_url = (
            str(raw_url).strip()
            if isinstance(raw_url, str) and raw_url.strip()
            else None
        )
        raw_acq = item.get("acquisition_instructions") or item.get("preparation_hint")
        acq = (
            str(raw_acq).strip()
            if isinstance(raw_acq, str) and raw_acq.strip()
            else None
        )

        out.append(
            CatalogWeightAssetOut(
                id=weight_id,
                path=rel_path,
                size_bytes=size_bytes,
                sha256=sha256,
                license=license_str,
                redistributable=redistributable,
                auth_scope=auth_scope,
                license_terms=license_terms,
                source_url=source_url,
                acquisition_instructions=acq,
            )
        )
    return out


def _catalog_model_ids(models: Any) -> list[str]:
    if not isinstance(models, list):
        return []
    ids: list[str] = []
    for model in models[:32]:
        if isinstance(model, dict):
            model = model.get("id") or model.get("model_id") or model.get("name")
        if isinstance(model, str) and model.strip():
            ids.append(model.strip())
    return ids


def _parse_catalog_target_artifacts(
    raw_targets: Any,
    *,
    source_manifest: bool,
    default_license: str,
) -> list[CatalogTargetArtifactOut]:
    if not isinstance(raw_targets, list):
        return []
    out: list[CatalogTargetArtifactOut] = []
    for item in raw_targets:
        if not isinstance(item, dict):
            continue
        raw_arch = item.get("arch", item.get("target_arch"))
        raw_os = item.get("os", "linux" if source_manifest else None)
        raw_dev = item.get("device")
        raw_mode = item.get("execution_mode")
        if not all(
            isinstance(field, str) and field.strip()
            for field in (raw_os, raw_arch, raw_dev, raw_mode)
        ):
            continue
        raw_mode = raw_mode.strip().lower()
        if raw_mode != "container" and not (source_manifest and raw_mode == "uv_venv"):
            continue
        raw_entry = item.get("entrypoint")
        entrypoint = (
            raw_entry
            if isinstance(raw_entry, list)
            and all(isinstance(arg, str) and arg.strip() for arg in raw_entry)
            else None
        )
        lock_sha = _normalize_catalog_sha256(item.get("lockfile_sha256"))
        if "lockfile_sha256" in item and not lock_sha:
            continue
        raw_extras = item.get("extras")
        extras = (
            [tok.strip() for tok in raw_extras if isinstance(tok, str) and tok.strip()]
            if isinstance(raw_extras, list)
            else []
        )
        raw_sys_deps = item.get("system_dependencies")
        system_dependencies = (
            [
                str(tok).strip()
                for tok in raw_sys_deps
                if isinstance(tok, str) and tok.strip()
            ]
            if isinstance(raw_sys_deps, list)
            else []
        )
        weights = _parse_catalog_weight_list(
            item.get("weights")
            or (
                item.get("weight_plan", {}).get("weights")
                if isinstance(item.get("weight_plan"), dict)
                else None
            ),
            default_license=default_license,
        )
        out.append(
            CatalogTargetArtifactOut(
                os=raw_os.strip().lower(),
                arch=normalize_target_arch(raw_arch),
                device=raw_dev.strip().lower(),
                execution_mode="uv_venv" if raw_mode == "uv_venv" else "container",
                python_version=(
                    item["python_version"].strip()
                    if isinstance(item.get("python_version"), str)
                    else None
                ),
                artifact=(
                    str(item["artifact"]).strip()
                    if isinstance(item.get("artifact"), str)
                    and item["artifact"].strip()
                    else None
                ),
                lockfile=(
                    item["lockfile"].strip()
                    if isinstance(item.get("lockfile"), str)
                    else None
                ),
                lockfile_sha256=lock_sha,
                entrypoint=entrypoint,
                capabilities=item.get("capabilities") if source_manifest else None,
                weights=weights,
                extras=extras,
                system_dependencies=system_dependencies,
            )
        )
    return out


def get_official_catalog_item(
    plugin_id: str,
    *,
    catalog_cache_dir: Path | None = None,
) -> RemoteCatalogPluginItemOut | None:
    """Return the unique synced plugin matching the requested ID or alias."""
    needle = (plugin_id or "").strip().lower()
    if not needle:
        return None
    snapshot = get_cached_official_plugin_catalog(cache_dir=catalog_cache_dir)
    matches = [
        item
        for item in snapshot.items
        if needle == item.catalog_id.lower()
        or any(needle == alias.lower() for alias in item.match_plugin_ids)
    ]
    return matches[0] if len(matches) == 1 else None


def plugin_catalog_cache_directory() -> Path:
    """Resolve the configured local cache directory for official plugin catalog snapshots."""
    from app.config import settings

    return Path(settings.plugin_catalog_cache_dir)


def parse_github_repo(raw: str) -> tuple[str, str]:
    """Parse owner/repo or https://github.com/owner/repo(.git) into validated (owner, repo)."""
    if not isinstance(raw, str):
        raise PluginCatalogSyncError(
            422, "invalid_catalog_repo", "官方插件目录仓库地址必须为字符串。"
        )
    cleaned = raw.strip()
    if not cleaned:
        raise PluginCatalogSyncError(
            422, "invalid_catalog_repo", "官方插件目录仓库地址不能为空。"
        )

    if "://" in cleaned:
        parsed = urlparse(cleaned)
        if parsed.scheme != "https" or not parsed.hostname:
            raise PluginCatalogSyncError(
                422,
                "invalid_catalog_repo",
                "官方插件目录仓库 URL 仅允许 https://github.com/<owner>/<repo> 格式。",
            )
        if parsed.username is not None or parsed.password is not None:
            raise PluginCatalogSyncError(
                422,
                "invalid_catalog_repo",
                "官方插件目录仓库 URL 禁止内嵌凭据。",
            )
        if parsed.hostname.lower().rstrip(".") != "github.com":
            raise PluginCatalogSyncError(
                422,
                "invalid_catalog_repo",
                "官方插件目录仅支持 github.com 仓库地址。",
            )
        if parsed.query or parsed.fragment:
            raise PluginCatalogSyncError(
                422,
                "invalid_catalog_repo",
                "官方插件目录仓库 URL 不能包含查询参数或锚点。",
            )
        parts = [part for part in parsed.path.split("/") if part]
    else:
        parts = cleaned.rstrip("/").split("/")

    if len(parts) != 2:
        raise PluginCatalogSyncError(
            422,
            "invalid_catalog_repo",
            "官方插件目录仓库格式必须为 owner/repo 或 https://github.com/owner/repo。",
        )
    owner, repo = parts[0], parts[1]
    if repo.endswith(".git"):
        repo = repo[:-4]
    if (
        not owner
        or not repo
        or owner in {".", ".."}
        or repo in {".", ".."}
        or not _REPO_SEGMENT_RE.fullmatch(owner)
        or not _REPO_SEGMENT_RE.fullmatch(repo)
    ):
        raise PluginCatalogSyncError(
            422,
            "invalid_catalog_repo",
            f"官方插件目录仓库标识无效：{raw!r}。",
        )
    return owner, repo


def validate_catalog_ref(raw: str) -> str:
    """Validate Git branch, tag, or commit SHA ref strictly."""
    if (
        not isinstance(raw, str)
        or not _CATALOG_REF_RE.fullmatch(raw)
        or ".." in raw
        or raw.startswith(("/", "-"))
        or raw.endswith("/")
        or "//" in raw
        or raw in {".", ".."}
    ):
        raise PluginCatalogSyncError(
            422,
            "invalid_catalog_ref",
            "分支或标签引用仅允许 1..64 位字母、数字及 ._/-，且不能包含 ..、空格或首尾斜杠。",
        )
    return raw


def _build_github_headers(
    *, token: str | None, accept: str, api_version: bool
) -> dict[str, str]:
    headers = {
        "User-Agent": "YOAO-Plugin-Catalog-Sync/1.0",
        "Accept": accept,
    }
    if api_version:
        headers["X-GitHub-Api-Version"] = "2022-11-28"
    cleaned_token = (token or "").strip()
    if cleaned_token:
        headers["Authorization"] = f"Bearer {cleaned_token}"
    return headers


def _dedupe_strings(values: list[str]) -> list[str]:
    out: list[str] = []
    seen: set[str] = set()
    for val in values:
        cleaned = val.strip()
        if cleaned and cleaned not in seen:
            seen.add(cleaned)
            out.append(cleaned)
    return out


def _compute_content_hash(hashed_files: dict[str, bytes]) -> str:
    hasher = hashlib.sha256()
    for rel_path in sorted(hashed_files):
        hasher.update(rel_path.encode("utf-8") + b"\0")
        hasher.update(hashed_files[rel_path])
    return hasher.hexdigest()


def _map_github_api_error(
    status_code: int, payload: Any, *, ref: str
) -> PluginCatalogSyncError:
    api_msg = ""
    if isinstance(payload, dict) and isinstance(payload.get("message"), str):
        api_msg = payload["message"].strip()
    lowered = api_msg.lower()
    if status_code == 429 or (status_code == 403 and "rate limit" in lowered):
        return PluginCatalogSyncError(
            429,
            "github_rate_limited",
            "GitHub API 访问频率已达上限，请配置 PLUGIN_CATALOG_GITHUB_TOKEN 或稍后重试。",
        )
    if status_code in (401, 403):
        return PluginCatalogSyncError(
            502,
            "github_auth_failed",
            "访问官方插件目录仓库鉴权失败，请检查 PLUGIN_CATALOG_GITHUB_TOKEN 配置。",
        )
    if status_code in (404, 422):
        return PluginCatalogSyncError(
            404,
            "catalog_ref_not_found",
            f"未在官方插件仓库中找到指定引用 {ref!r}。",
        )
    return PluginCatalogSyncError(
        502,
        "catalog_upstream_unavailable",
        f"拉取官方插件目录远端元数据失败（GitHub HTTP {status_code}）。",
    )


async def _fetch_commit_and_tree(
    *,
    owner: str,
    repo: str,
    ref: str,
    json_fetcher: JsonFetcher,
) -> tuple[str, dict[str, Any]]:
    commits_url = f"https://api.github.com/repos/{owner}/{repo}/commits/{ref}"
    try:
        commit_status, commit_payload = await json_fetcher(commits_url)
    except httpx.TimeoutException:
        raise PluginCatalogSyncError(
            504,
            "catalog_upstream_timeout",
            "连接 GitHub API 拉取官方插件目录超时，请稍后重试。",
        ) from None
    except httpx.HTTPError:
        raise PluginCatalogSyncError(
            502,
            "catalog_upstream_unavailable",
            "无法连接 GitHub API 拉取官方插件目录，请检查网络连通性。",
        ) from None

    commit_sha: str | None = None
    tree_sha: str | None = None
    if commit_status == 200 and isinstance(commit_payload, dict):
        raw_sha = commit_payload.get("sha")
        commit_obj = commit_payload.get("commit")
        tree_obj = commit_obj.get("tree") if isinstance(commit_obj, dict) else None
        raw_tree_sha = tree_obj.get("sha") if isinstance(tree_obj, dict) else None
        if isinstance(raw_sha, str) and raw_sha.strip():
            commit_sha = raw_sha.strip()
        if isinstance(raw_tree_sha, str) and raw_tree_sha.strip():
            tree_sha = raw_tree_sha.strip()

    if not commit_sha or not re.fullmatch("[0-9a-f]{40}", commit_sha):
        raise _map_github_api_error(commit_status, commit_payload, ref=ref)
    tree_target = tree_sha or commit_sha
    tree_url = f"https://api.github.com/repos/{owner}/{repo}/git/trees/{tree_target}?recursive=1"
    try:
        tree_status, tree_payload = await json_fetcher(tree_url)
    except httpx.TimeoutException:
        raise PluginCatalogSyncError(
            504,
            "catalog_upstream_timeout",
            "拉取官方插件目录仓库文件树超时，请稍后重试。",
        ) from None
    except httpx.HTTPError:
        raise PluginCatalogSyncError(
            502,
            "catalog_upstream_unavailable",
            "无法连接 GitHub API 拉取官方插件目录文件树。",
        ) from None

    if (
        tree_status != 200
        or not isinstance(tree_payload, dict)
        or not isinstance(tree_payload.get("tree"), list)
    ):
        raise _map_github_api_error(tree_status, tree_payload, ref=ref)

    return commit_sha, tree_payload


@dataclass(frozen=True)
class _CatalogBlob:
    executable: bool
    size: int | None


def _plugin_path(path: str) -> tuple[str, str, str] | None:
    parts = path.split("/", 3)
    if len(parts) != 4 or parts[0] != "plugins":
        return None
    _, kind, slug, rel = parts
    if kind not in _DIR_KIND_SPECS or not _SLUG_RE.fullmatch(slug):
        return None
    try:
        validate_safe_relative_path(rel)
    except ValueError as exc:
        raise PluginCatalogSyncError(
            502, "catalog_upstream_unavailable", f"官方插件目录路径非法：{path}"
        ) from exc
    return kind, slug, rel


class _SubmoduleSnapshot(BaseModel):
    gitlinks: dict[str, str]
    base_sha256: str = Field(pattern=r"^[0-9a-f]{64}$")
    source_tree_sha256: str = Field(pattern=r"^[0-9a-f]{64}$")


async def _submodule_snapshots(
    entries: list[dict[str, Any]], raw_base: str, fetch: BytesFetcher
) -> dict[str, _SubmoduleSnapshot]:
    links: dict[str, dict[str, str | None]] = {}
    for entry in entries:
        if entry.get("type") != "commit" or entry.get("mode") != "160000":
            continue
        parsed = _plugin_path(entry["path"])
        if parsed and parsed[0] == "inference":
            kind, slug, rel = parsed
            links.setdefault(f"plugins/{kind}/{slug}", {})[rel] = entry.get("sha")
    if not links:
        return {}
    status, body = await _safe_fetch_bytes(
        fetch, f"{raw_base}/catalog-index.json", MAX_PLUGIN_INPUT_BYTES
    )
    try:
        if status != 200:
            raise ValueError(f"catalog-index.json HTTP {status}")
        index = json.loads(body)
        snapshots = {
            item["repo_path"]: _SubmoduleSnapshot.model_validate(
                item["submodule_snapshot"]
            )
            for item in index["plugins"]
            if item["repo_path"] in links
        }
        for path, commits in links.items():
            published = snapshots[path].gitlinks
            if published.keys() != commits.keys() or any(
                not re.fullmatch("[0-9a-f]{40}", published[name])
                or (sha is not None and sha != published[name])
                for name, sha in commits.items()
            ):
                raise ValueError(path)
    except (ValueError, KeyError, TypeError) as exc:
        raise PluginCatalogSyncError(
            502,
            "catalog_upstream_unavailable",
            "官方目录缺少匹配的 Git 子模块快照证明。",
        ) from exc
    return snapshots


def _discover_plugin_directories(
    tree_entries: list[Any],
) -> dict[tuple[str, str], dict[str, _CatalogBlob]]:
    discovered: dict[tuple[str, str], dict[str, _CatalogBlob]] = {}
    for entry in tree_entries:
        if not isinstance(entry, dict) or not isinstance(entry.get("path"), str):
            raise PluginCatalogSyncError(
                502, "catalog_upstream_unavailable", "官方插件目录文件树不完整。"
            )
        if entry.get("type") == "tree" or (
            entry.get("type") == "commit" and entry.get("mode") == "160000"
        ):
            continue
        path = entry["path"]
        parsed = _plugin_path(path)
        if parsed is None:
            continue
        kind, slug, rel = parsed
        files = discovered.setdefault((kind, slug), {})
        mode = entry.get("mode")
        if entry.get("type") != "blob" or mode not in ("100644", "100755"):
            if kind == "inference":
                raise PluginCatalogSyncError(
                    502, "catalog_upstream_unavailable", f"插件源码文件权限无效：{path}"
                )
            if entry.get("type") != "blob" or mode is not None:
                continue
        if rel in files:
            raise PluginCatalogSyncError(
                502, "catalog_upstream_unavailable", f"插件文件重复：{path}"
            )
        files[rel] = _CatalogBlob(mode == "100755", entry.get("size"))
    return discovered


async def _safe_fetch_bytes(
    bytes_fetcher: BytesFetcher, url: str, max_bytes: int
) -> tuple[int, bytes]:
    try:
        return await bytes_fetcher(url, max_bytes)
    except httpx.HTTPError:
        return 502, b""


async def _fetch_docs_and_license(
    *,
    raw_base: str,
    rel_files: Mapping[str, _CatalogBlob],
    bytes_fetcher: BytesFetcher,
) -> tuple[dict[str, bytes], bytes | None]:
    docs_bytes: dict[str, bytes] = {}
    for doc_spec in PLUGIN_DOC_SPECS:
        if doc_spec.filename not in rel_files:
            continue
        code, body = await _safe_fetch_bytes(
            bytes_fetcher, f"{raw_base}/{doc_spec.filename}", MAX_README_BYTES
        )
        if code == 200 and body:
            docs_bytes[doc_spec.filename] = body

    license_bytes: bytes | None = None
    if "LICENSE" in rel_files:
        l_code, l_body = await _safe_fetch_bytes(
            bytes_fetcher, f"{raw_base}/LICENSE", MAX_LICENSE_BYTES
        )
        if l_code == 200 and l_body:
            license_bytes = l_body

    return docs_bytes, license_bytes


async def _fetch_and_sanitize_icon(
    *,
    raw_base: str,
    rel_files: Mapping[str, _CatalogBlob],
    declared_icon: str | None,
    bytes_fetcher: BytesFetcher,
    files: list[DetectedPluginFileOut],
    hashed_files: dict[str, bytes],
) -> SanitizedPluginIcon | None:
    if declared_icon is None:
        return None
    try:
        canonical = validate_safe_relative_path(declared_icon)
    except ValueError:
        files.append(
            DetectedPluginFileOut(
                path=declared_icon[:120],
                role_label="插件品牌图标",
                required=False,
                status="invalid",
                size_bytes=0,
                detail="manifest.icon 必须为不含 .. 的规范相对路径，已回退默认图标",
            )
        )
        return None
    if canonical not in rel_files:
        files.append(
            DetectedPluginFileOut(
                path=canonical,
                role_label="插件品牌图标",
                required=False,
                status="missing",
                size_bytes=0,
                detail=f"仓库目录缺少清单声明的图标 {canonical}，已回退默认图标",
            )
        )
        return None

    i_code, i_body = await _safe_fetch_bytes(
        bytes_fetcher, f"{raw_base}/{quote(canonical)}", MAX_ICON_BYTES + 1
    )
    if i_code == 200 and i_body:
        try:
            sanitized = sanitize_plugin_icon(i_body, canonical)
        except PluginIconError as exc:
            files.append(
                DetectedPluginFileOut(
                    path=canonical,
                    role_label="插件品牌图标",
                    required=False,
                    status="invalid",
                    size_bytes=len(i_body),
                    detail=f"{exc.message}，已回退默认图标",
                )
            )
            return None
        hashed_files[canonical] = i_body
        files.append(
            DetectedPluginFileOut(
                path=canonical,
                role_label="插件品牌图标",
                required=False,
                status="valid",
                size_bytes=len(i_body),
                detail=sanitized.detail,
            )
        )
        return sanitized
    return None


async def _source_tree_sha256(
    raw_base: str,
    rel_files: Mapping[str, _CatalogBlob],
    fetched: Mapping[str, bytes],
    bytes_fetcher: BytesFetcher,
) -> str:
    digest = hashlib.sha256()
    remaining = MAX_PLUGIN_INPUT_BYTES
    for rel in sorted(rel_files):
        if not is_source_tree_input(rel):
            continue
        blob = rel_files[rel]
        body = fetched.get(rel)
        if body is None:
            status, body = await _safe_fetch_bytes(
                bytes_fetcher, f"{raw_base}/{quote(rel)}", remaining
            )
            if status != 200:
                raise PluginCatalogSyncError(
                    502,
                    "catalog_upstream_unavailable",
                    f"拉取插件源码 {rel} 失败（HTTP {status}）。",
                )
        remaining -= len(body)
        if remaining < 0 or (blob.size is not None and len(body) != blob.size):
            raise PluginCatalogSyncError(
                502,
                "catalog_upstream_unavailable",
                f"插件源码超出安全上限或文件长度不符：{rel}",
            )
        update_source_tree_digest(digest, rel, blob.executable, (body,))
    return digest.hexdigest()


async def _sync_single_plugin(
    *,
    owner: str,
    repo: str,
    ref: str,
    commit_sha: str,
    dir_kind: str,
    slug: str,
    rel_files: Mapping[str, _CatalogBlob],
    bytes_fetcher: BytesFetcher,
    semaphore: asyncio.Semaphore,
) -> tuple[RemoteCatalogPluginItemOut | None, str | None, SanitizedPluginIcon | None]:
    spec = _DIR_KIND_SPECS[dir_kind]
    repo_path = f"plugins/{dir_kind}/{slug}"
    raw_base = (
        f"https://raw.githubusercontent.com/{owner}/{repo}/{commit_sha}/{repo_path}"
    )
    source_url = f"https://github.com/{owner}/{repo}/tree/{commit_sha}/{repo_path}"
    default_homepage = f"https://github.com/{owner}/{repo}/tree/{ref}/{repo_path}"

    async with semaphore:
        if "manifest.json" not in rel_files:
            return None, f"{repo_path}: 缺少 manifest.json，已跳过", None

        files: list[DetectedPluginFileOut] = []
        hashed_files: dict[str, bytes] = {}
        theme_tokens: dict[str, dict[str, str]] | None = None
        declared_icon: str | None = None
        raw_manifest_json: str | None = None
        artifact: str | None = None
        lockfile_name: str | None = None
        lockfile_sha256: str | None = None
        python_version: str | None = None
        entrypoint: list[str] | None = None
        target_artifacts: list[CatalogTargetArtifactOut] = []
        catalog_weights: list[CatalogWeightAssetOut] = []
        catalog_models: list[str] = []
        aux_parse_warnings: list[str] = []

        docs_bytes, license_bytes = await _fetch_docs_and_license(
            raw_base=raw_base, rel_files=rel_files, bytes_fetcher=bytes_fetcher
        )
        docs = decode_plugin_docs(docs_bytes)
        readme_markdown = docs.primary_readme

        m_code, manifest_bytes = await _safe_fetch_bytes(
            bytes_fetcher, f"{raw_base}/manifest.json", MAX_MANIFEST_BYTES
        )
        if m_code != 200 or not manifest_bytes:
            return None, f"{repo_path}: 拉取 manifest.json 失败（HTTP {m_code}）", None
        try:
            parsed_manifest = loads_strict_json(
                manifest_bytes, max_bytes=MAX_MANIFEST_BYTES, label="manifest.json"
            )
            manifest = validate_extension_manifest_v1(parsed_manifest)
        except (ValueError, UnicodeDecodeError) as exc:
            return None, f"{repo_path}: manifest.json 校验失败（{exc}）", None

        if manifest.extension_point != spec.extension_point:
            return (
                None,
                f"{repo_path}: manifest extension_point={manifest.extension_point!r} 与目录分类 {spec.extension_point!r} 不一致",
                None,
            )

        hashed_files["manifest.json"] = manifest_bytes
        files.append(
            DetectedPluginFileOut(
                path="manifest.json",
                role_label="扩展主清单",
                required=True,
                status="valid",
                size_bytes=len(manifest_bytes),
                detail=f"通过 {manifest.manifest_schema} 校验（{manifest.extension_point} / {manifest.protocol_version}）",
            )
        )
        catalog_id = manifest.plugin_id
        display_name = manifest.display_name
        version = manifest.version
        publisher = manifest.publisher
        license_name = manifest.license
        summary = manifest.description
        capabilities = list(manifest.capabilities)
        homepage = manifest.homepage or default_homepage
        raw_manifest_json = json.dumps(parsed_manifest, indent=2, ensure_ascii=False)
        artifact = manifest.artifact
        declared_icon = manifest.icon
        raw_py = manifest.extension.get("python_version") or manifest.extension.get(
            "requires_python"
        )
        if isinstance(raw_py, str) and raw_py.strip():
            python_version = raw_py.strip()
        raw_lock = manifest.extension.get("lockfile")
        if isinstance(raw_lock, str) and raw_lock.strip():
            lockfile_name = raw_lock.strip()
        raw_lock_sha = _normalize_catalog_sha256(
            manifest.extension.get("lockfile_sha256")
        )
        if raw_lock_sha:
            lockfile_sha256 = raw_lock_sha
        raw_entry = manifest.extension.get("entrypoint") or parsed_manifest.get(
            "entrypoint"
        )
        if isinstance(raw_entry, list):
            cleaned_entry = [str(tok).strip() for tok in raw_entry if str(tok).strip()]
            if cleaned_entry:
                entrypoint = cleaned_entry
        raw_weight_plan = manifest.extension.get("weight_plan")
        catalog_weights = _parse_catalog_weight_list(
            manifest.extension.get("weights")
            or (
                raw_weight_plan.get("weights")
                if isinstance(raw_weight_plan, dict)
                else None
            ),
            default_license=license_name,
        )
        target_artifacts = _parse_catalog_target_artifacts(
            manifest.extension.get("runtime_targets"),
            source_manifest=True,
            default_license=license_name,
        )
        uv_targets = [t for t in target_artifacts if t.execution_mode == "uv_venv"]
        for target in uv_targets:
            if not target.weights:
                target.weights = catalog_weights
        if not catalog_weights:
            catalog_weights = next((t.weights for t in uv_targets if t.weights), [])
        project: dict[str, Any] = {}
        if "pyproject.toml" in rel_files:
            py_code, py_body = await _safe_fetch_bytes(
                bytes_fetcher, f"{raw_base}/pyproject.toml", MAX_PYPROJECT_BYTES
            )
            if py_code == 200 and py_body:
                hashed_files["pyproject.toml"] = py_body
                try:
                    raw_project = tomllib.loads(py_body.decode("utf-8")).get("project")
                    if isinstance(raw_project, dict):
                        project = raw_project
                    req_py = project.get("requires-python")
                    if isinstance(req_py, str) and req_py.strip():
                        python_version = req_py.strip()
                except (UnicodeDecodeError, tomllib.TOMLDecodeError) as exc:
                    aux_parse_warnings.append(
                        f"{repo_path}/pyproject.toml: 解析失败（{exc}）"
                    )
        catalog_models = _catalog_model_ids(manifest.extension.get("models"))

        match_ids = [manifest.plugin_id]
        if spec.extension_point == "inference":
            match_ids.extend(OFFICIAL_PLUGIN_ALIASES.get(catalog_id, ()))
        if spec.extension_point == "format_adapter":
            fmt_id = manifest.extension.get("format_id")
            if isinstance(fmt_id, str):
                match_ids.append(fmt_id)
        match_plugin_ids = _dedupe_strings(match_ids)

        if spec.extension_point == "theme":
            raw_tokens_file = manifest.extension.get("tokens_file", "tokens.json")
            try:
                tokens_file = validate_safe_relative_path(str(raw_tokens_file))
            except ValueError as exc:
                return None, f"{repo_path}: 主题令牌路径非法（{exc}）", None
            if tokens_file not in rel_files:
                return None, f"{repo_path}: 缺少主题令牌文件 {tokens_file}", None
            t_code, tokens_bytes = await _safe_fetch_bytes(
                bytes_fetcher, f"{raw_base}/{quote(tokens_file)}", MAX_TOKENS_BYTES
            )
            if t_code != 200 or not tokens_bytes:
                return (
                    None,
                    f"{repo_path}: 拉取主题令牌文件 {tokens_file} 失败（HTTP {t_code}）",
                    None,
                )
            try:
                parsed_tokens = loads_strict_json(
                    tokens_bytes, max_bytes=MAX_TOKENS_BYTES, label=tokens_file
                )
                validated_tokens = validate_theme_tokens_map(parsed_tokens)
            except (ValueError, UnicodeDecodeError) as exc:
                return None, f"{repo_path}: {tokens_file} 安全校验失败（{exc}）", None

            for mode_name, mode_tokens in validated_tokens.items():
                card = mode_tokens.get("--sc-card") or mode_tokens.get(
                    "--sc-background"
                )
                fg = mode_tokens.get("--sc-foreground")
                if card and fg:
                    ratio = contrast_ratio_hex(fg, card)
                    if ratio is not None and ratio < 4.5:
                        return (
                            None,
                            f"{repo_path}: 主题 {mode_name} 模式正文对比度 {ratio:.2f}:1 低于 WCAG 2.2 AA 4.5:1 要求",
                            None,
                        )
            theme_tokens = validated_tokens
            hashed_files[tokens_file] = tokens_bytes
            files.append(
                DetectedPluginFileOut(
                    path=tokens_file,
                    role_label="声明式色板令牌",
                    required=True,
                    status="valid",
                    size_bytes=len(tokens_bytes),
                    detail=f"通过 yoao-theme/v1 白名单与禁注入校验（覆盖模式：{', '.join(validated_tokens.keys())}）",
                )
            )

        if (
            spec.extension_point == "inference"
            and "catalog-artifacts.json" in rel_files
        ):
            name = "catalog-artifacts.json"
            code, body = await _safe_fetch_bytes(
                bytes_fetcher, f"{raw_base}/{name}", MAX_MANIFEST_BYTES
            )
            if code != 200 or not body:
                aux_parse_warnings.append(
                    f"{repo_path}/{name}: 制品清单读取失败（HTTP {code}）"
                )
            else:
                hashed_files[name] = body
                try:
                    release = _ContainerMetadata.model_validate(
                        loads_strict_json(
                            body, max_bytes=MAX_MANIFEST_BYTES, label=name
                        )
                    )
                except ValueError as exc:
                    aux_parse_warnings.append(
                        f"{repo_path}/{name}: 清单 JSON 解析失败（{exc}）"
                    )
                else:
                    containers = _parse_catalog_target_artifacts(
                        release.target_artifacts,
                        source_manifest=False,
                        default_license=license_name,
                    )
                    if containers:
                        artifact = release.artifact or artifact
                        image_weights = _parse_catalog_weight_list(
                            release.weights, default_license=license_name
                        )
                        if not uv_targets:
                            python_version = release.python_version or python_version
                            lockfile_name = release.lockfile
                            lockfile_sha256 = release.lockfile_sha256
                            entrypoint = release.entrypoint or entrypoint
                            catalog_weights = image_weights or catalog_weights
                        declared = {
                            (t.os, t.arch, t.device): t
                            for t in target_artifacts
                            if t.execution_mode == "container"
                        }
                        for image in containers:
                            runtime = declared.get((image.os, image.arch, image.device))
                            if not image.weights:
                                image.weights = image_weights
                            if runtime is None:
                                target_artifacts.append(image)
                            else:
                                runtime.artifact = image.artifact
                                runtime.weights = image.weights
                                runtime.python_version = image.python_version
                                runtime.lockfile = image.lockfile
                                runtime.lockfile_sha256 = image.lockfile_sha256

        lock_digests: dict[str, str] = {}
        for name in dict.fromkeys(
            (
                lockfile_name,
                "uv.lock",
                *(t.lockfile for t in target_artifacts),
            )
        ):
            if not name or name not in rel_files:
                continue
            status, body = await _safe_fetch_bytes(
                bytes_fetcher, f"{raw_base}/{quote(name)}", MAX_PLUGIN_INPUT_BYTES
            )
            if status != 200 or not body:
                continue
            hashed_files[name] = body
            lock_digests[name] = hashlib.sha256(body).hexdigest()
            if lockfile_name is None:
                lockfile_name = name
            if name == lockfile_name and not lockfile_sha256:
                lockfile_sha256 = lock_digests[name]
        if uv_targets:
            extras = project.get("optional-dependencies", {})
            if (
                not project.get("name")
                or project.get("version") != version
                or not python_version
                or not isinstance(extras, dict)
                or any(extra not in extras for t in uv_targets for extra in t.extras)
                or "uv.lock" not in lock_digests
            ):
                aux_parse_warnings.append(
                    f"{repo_path}: uv 目标缺少有效的 pyproject.toml、设备依赖或 uv.lock"
                )
                target_artifacts = [
                    t for t in target_artifacts if t.execution_mode == "container"
                ]
            else:
                lockfile_name = "uv.lock"
                lockfile_sha256 = lock_digests[lockfile_name]
                for target in uv_targets:
                    target.python_version = python_version
                    target.lockfile = lockfile_name
        for target in target_artifacts:
            if not target.lockfile or target.lockfile not in lock_digests:
                continue
            digest = lock_digests[target.lockfile]
            if target.lockfile_sha256 and target.lockfile_sha256 != digest:
                aux_parse_warnings.append(
                    f"{repo_path}/{target.lockfile}: 依赖锁文件与目标制品声明的摘要不符"
                )
                target.lockfile_sha256 = None
            else:
                target.lockfile_sha256 = digest

        for doc_spec in PLUGIN_DOC_SPECS:
            doc_bytes = docs_bytes.get(doc_spec.filename)
            if doc_bytes is not None:
                hashed_files[doc_spec.filename] = doc_bytes
        append_detected_doc_files(files, docs_bytes)

        if license_bytes is not None:
            hashed_files["LICENSE"] = license_bytes
            files.append(
                DetectedPluginFileOut(
                    path="LICENSE",
                    role_label="许可证声明",
                    required=False,
                    status="valid",
                    size_bytes=len(license_bytes),
                    detail=f"许可证标识 {license_name}",
                )
            )

        sanitized_icon = await _fetch_and_sanitize_icon(
            raw_base=raw_base,
            rel_files=rel_files,
            declared_icon=declared_icon,
            bytes_fetcher=bytes_fetcher,
            files=files,
            hashed_files=hashed_files,
        )

        content_hash = _compute_content_hash(hashed_files)
        source_tree_sha256 = None
        if spec.extension_point == "inference":
            source_tree_sha256 = await _source_tree_sha256(
                raw_base, rel_files, hashed_files, bytes_fetcher
            )
        return (
            RemoteCatalogPluginItemOut(
                catalog_id=catalog_id,
                category=spec.category,
                extension_point=spec.extension_point,
                scope_tier=spec.scope_tier,
                display_name=display_name,
                version=version,
                publisher=publisher,
                license=license_name,
                source_tier="official",
                summary=summary,
                capabilities=capabilities,
                homepage=homepage,
                source_url=source_url,
                repo_path=repo_path,
                commit_sha=commit_sha,
                content_hash=content_hash,
                source_tree_sha256=source_tree_sha256,
                icon_url=sanitized_icon.icon_url
                if sanitized_icon is not None
                else None,
                readme_markdown=readme_markdown,
                readme_markdown_zh_cn=docs.readme_zh_cn,
                readme_markdown_en=docs.readme_en,
                install_markdown=docs.primary_install or "",
                install_markdown_zh_cn=docs.install_zh_cn,
                install_markdown_en=docs.install_en,
                raw_manifest_json=raw_manifest_json,
                artifact=artifact,
                lockfile=lockfile_name,
                lockfile_sha256=lockfile_sha256,
                python_version=python_version,
                entrypoint=entrypoint,
                target_artifacts=target_artifacts,
                weights=catalog_weights,
                models=catalog_models,
                files=files,
                theme_tokens=theme_tokens,
                match_plugin_ids=match_plugin_ids,
            ),
            " ; ".join(aux_parse_warnings) if aux_parse_warnings else None,
            sanitized_icon,
        )


def _is_link(info: os.stat_result) -> bool:
    return stat.S_ISLNK(info.st_mode) or (
        os.name == "nt"
        and bool(info.st_file_attributes & stat.FILE_ATTRIBUTE_REPARSE_POINT)
    )


def _path_is_link(path: Path) -> bool:
    try:
        return _is_link(path.lstat())
    except FileNotFoundError:
        return False


def _path_has_symlink(path: Path) -> bool:
    return any(_path_is_link(part) for part in (path, *path.parents))


class PluginCatalogCacheStore:
    """Atomic filesystem snapshot cache for the synced official plugin catalog."""

    def __init__(self, cache_dir: Path) -> None:
        self.cache_dir = Path(cache_dir).absolute()
        self.snapshot_path = self.cache_dir / CACHE_FILENAME

    def _empty_response(
        self, *, source_repo: str | None = None, ref: str | None = None
    ) -> RemotePluginCatalogResponse:
        from app.config import settings

        return RemotePluginCatalogResponse(
            source_repo=source_repo or settings.plugin_official_catalog_repo,
            ref=ref or settings.plugin_official_catalog_ref,
            commit_sha=None,
            synced_at=None,
            cached=False,
            items=[],
            warnings=[],
        )

    def _open_snapshot(self) -> TextIO | None:
        flags = (
            os.O_RDONLY | getattr(os, "O_NOFOLLOW", 0) | getattr(os, "O_NONBLOCK", 0)
        )
        try:
            if _path_has_symlink(self.snapshot_path):
                return None
            fd = os.open(self.snapshot_path, flags)
        except OSError:
            return None
        try:
            if stat.S_ISREG(os.fstat(fd).st_mode):
                return os.fdopen(fd, "r", encoding="utf-8")
        except OSError:
            pass
        os.close(fd)
        return None

    @staticmethod
    def _read_text(handle: TextIO) -> str | None:
        try:
            return handle.read()
        except (OSError, UnicodeDecodeError):
            return None

    @staticmethod
    def _decode_document(text: str | None) -> dict[str, Any] | None:
        if text is None:
            return None
        try:
            raw_data = json.loads(text)
        except json.JSONDecodeError:
            return None
        return raw_data if isinstance(raw_data, dict) else None

    def _parse_document(
        self,
        raw_data: dict[str, Any] | None,
        *,
        source_repo: str | None = None,
        ref: str | None = None,
    ) -> RemotePluginCatalogResponse:
        if raw_data is None:
            return self._empty_response(source_repo=source_repo, ref=ref)
        try:
            parsed = RemotePluginCatalogResponse.model_validate(raw_data)
        except ValidationError:
            return self._empty_response(source_repo=source_repo, ref=ref)
        if raw_data.get("_target_artifacts_source") != _TARGET_ARTIFACTS_SOURCE:
            parsed.items = [
                item for item in parsed.items if item.extension_point != "inference"
            ]
            parsed.warnings.append("推理目录需要重新同步插件源码和运行目标")
        parsed.cached = True
        return parsed

    def read(
        self, *, source_repo: str | None = None, ref: str | None = None
    ) -> RemotePluginCatalogResponse:
        """Read cached snapshot; returns uncached empty response if missing, corrupt, or symlinked."""
        handle = self._open_snapshot()
        if handle is None:
            return self._empty_response(source_repo=source_repo, ref=ref)
        with handle:
            text = self._read_text(handle)
        return self._parse_document(
            self._decode_document(text), source_repo=source_repo, ref=ref
        )

    async def read_with_icon_migration(
        self, db: AsyncSession
    ) -> RemotePluginCatalogResponse:
        """Migrate icons only if the inspected snapshot is still current."""
        handle = self._open_snapshot()
        if handle is None:
            return self._empty_response()
        with handle:
            text = self._read_text(handle)
            raw_data = self._decode_document(text)
            if not _HAS_DIR_FD:
                handle.close()
            if (
                raw_data is not None
                and isinstance(items := raw_data.get("items"), list)
                and await migrate_official_catalog_snapshot_icons(db, items)
            ):
                await db.commit()
                if not self._write_document_atomic(
                    raw_data,
                    expected=os.fstat(handle.fileno()) if _HAS_DIR_FD else text,
                ):
                    return self.read()
        return self._parse_document(raw_data)

    def _write_atomic(self, snapshot: RemotePluginCatalogResponse) -> None:
        document = snapshot.model_dump(mode="json")
        document["_target_artifacts_source"] = _TARGET_ARTIFACTS_SOURCE
        self._write_document_atomic(document)

    def _write_document_atomic(
        self, document: dict[str, Any], *, expected: os.stat_result | str | None = None
    ) -> bool:
        """Serialize the snapshot check and replacement across all API writers."""
        try:
            self._check_cache_directory()
            self.cache_dir.mkdir(parents=True, exist_ok=True)
        except OSError as exc:
            raise PluginCatalogSyncError(
                500,
                "catalog_cache_write_failed",
                f"创建官方插件目录本地缓存目录失败：{exc.strerror or exc}。",
            ) from None
        dir_fd: int | None = None
        tmp_path: str | None = None
        try:
            self._check_cache_directory()
            if _HAS_DIR_FD:
                try:
                    dir_fd = os.open(
                        self.cache_dir, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW
                    )
                except OSError:
                    raise PluginCatalogSyncError(
                        500,
                        "catalog_cache_unsafe",
                        "官方插件目录缓存目录不可安全打开，已拒绝写入。",
                    ) from None
            with tempfile.NamedTemporaryFile(
                mode="w",
                encoding="utf-8",
                dir=self.cache_dir,
                prefix=".official-catalog.",
                suffix=".tmp",
                delete=False,
            ) as tmp_file:
                tmp_path = tmp_file.name
                tmp_file.write(json.dumps(document, ensure_ascii=False, indent=2))
                tmp_file.flush()
                if dir_fd is not None:
                    os.fchmod(tmp_file.fileno(), 0o600)
                os.fsync(tmp_file.fileno())
            with self._write_lock(dir_fd):
                try:
                    current = (
                        self.snapshot_path.lstat()
                        if dir_fd is None
                        else os.stat(
                            CACHE_FILENAME, dir_fd=dir_fd, follow_symlinks=False
                        )
                    )
                except FileNotFoundError:
                    current = None
                if current is not None and (
                    _is_link(current) or not stat.S_ISREG(current.st_mode)
                ):
                    raise self._unsafe_cache_target()
                if isinstance(expected, str):
                    handle = self._open_snapshot()
                    if handle is None:
                        return False
                    with handle:
                        if self._read_text(handle) != expected:
                            return False
                elif expected is not None and (
                    current is None or not os.path.samestat(expected, current)
                ):
                    return False
                if dir_fd is None:
                    os.replace(tmp_path, self.snapshot_path)
                else:
                    os.replace(
                        os.path.basename(tmp_path),
                        CACHE_FILENAME,
                        src_dir_fd=dir_fd,
                        dst_dir_fd=dir_fd,
                    )
                tmp_path = None
            return True
        except OSError as exc:
            raise PluginCatalogSyncError(
                500,
                "catalog_cache_write_failed",
                f"写入官方插件目录本地缓存失败：{exc.strerror or exc}。",
            ) from None
        finally:
            if dir_fd is not None:
                os.close(dir_fd)
            if tmp_path is not None:
                try:
                    os.unlink(tmp_path)
                except OSError:
                    pass

    @contextmanager
    def _write_lock(self, dir_fd: int | None) -> Iterator[None]:
        if dir_fd is None:
            lock_path = self.cache_dir / _CACHE_LOCK_FILENAME
            if _path_is_link(lock_path):
                raise self._unsafe_cache_target()
            with acquire_file_lock(lock_path):
                self._check_cache_directory()
                info = lock_path.lstat()
                if _is_link(info) or not stat.S_ISREG(info.st_mode):
                    raise self._unsafe_cache_target()
                yield
            return

        fd = os.open(
            _CACHE_LOCK_FILENAME,
            os.O_RDWR | os.O_CREAT | os.O_NOFOLLOW | os.O_NONBLOCK,
            0o600,
            dir_fd=dir_fd,
        )
        try:
            if not stat.S_ISREG(os.fstat(fd).st_mode):
                raise self._unsafe_cache_target()
            lock_fd(fd)
            yield
        finally:
            os.close(fd)

    def _check_cache_directory(self) -> None:
        if _path_has_symlink(self.cache_dir):
            raise self._unsafe_cache_target()

    @staticmethod
    def _unsafe_cache_target() -> PluginCatalogSyncError:
        return PluginCatalogSyncError(
            500,
            "catalog_cache_unsafe",
            "官方插件目录缓存路径包含符号链接或非普通文件，已拒绝写入。",
        )

    async def sync(
        self,
        *,
        repo: str | None = None,
        ref: str | None = None,
        github_token: str | None = None,
        json_fetcher: JsonFetcher | None = None,
        bytes_fetcher: BytesFetcher | None = None,
        db: AsyncSession | None = None,
        icon_publisher: Callable[[SanitizedPluginIcon], Awaitable[str]] | None = None,
    ) -> RemotePluginCatalogSyncResponse:
        """Synchronize the official catalog remotely, diff against cache, and persist atomically."""
        from app.config import settings

        raw_repo = repo if repo is not None else settings.plugin_official_catalog_repo
        raw_ref = ref if ref is not None else settings.plugin_official_catalog_ref
        token = (
            github_token
            if github_token is not None
            else settings.plugin_catalog_github_token
        )

        owner, repo_name = parse_github_repo(raw_repo)
        validated_ref = validate_catalog_ref(raw_ref)
        canonical_repo = f"{owner}/{repo_name}"

        async with _SYNC_LOCK:
            previous = self.read(source_repo=canonical_repo, ref=validated_ref)
            items, warnings, commit_sha, sanitized_icons = await _fetch_remote_catalog(
                owner=owner,
                repo=repo_name,
                ref=validated_ref,
                github_token=token,
                json_fetcher=json_fetcher,
                bytes_fetcher=bytes_fetcher,
            )

            if icon_publisher is not None:
                for item in items:
                    icon = sanitized_icons.get(item.catalog_id)
                    if icon is not None:
                        item.icon_url = await icon_publisher(icon)
            elif db is not None:
                published_urls: list[str] = []
                for item in items:
                    icon = sanitized_icons.get(item.catalog_id)
                    if icon is not None:
                        published = await PluginIconStore.publish(db, icon)
                        item.icon_url = published.icon_url
                        published_urls.append(published.icon_url)
                for url in published_urls:
                    if not await PluginIconStore.exists_by_url(db, url):
                        raise PluginCatalogSyncError(
                            500,
                            "catalog_icon_publish_unreadable",
                            f"官方目录图标发布后校验不可读，已中止切换快照：{url}",
                        )
                await db.commit()

            prev_by_id = (
                {item.catalog_id: item for item in previous.items}
                if previous.cached
                else {}
            )
            curr_by_id = {item.catalog_id: item for item in items}

            added_ids = sorted(cid for cid in curr_by_id if cid not in prev_by_id)
            removed_ids = sorted(cid for cid in prev_by_id if cid not in curr_by_id)
            updated_ids: list[str] = []
            unchanged_count = 0
            for cid in sorted(curr_by_id):
                if cid not in prev_by_id:
                    continue
                prev_item = prev_by_id[cid]
                curr_item = curr_by_id[cid]
                if (
                    prev_item.version != curr_item.version
                    or prev_item.content_hash != curr_item.content_hash
                    or prev_item.source_tree_sha256 != curr_item.source_tree_sha256
                ):
                    updated_ids.append(cid)
                else:
                    unchanged_count += 1

            synced_at = datetime.now(UTC).isoformat()
            snapshot = RemotePluginCatalogResponse(
                source_repo=canonical_repo,
                ref=validated_ref,
                commit_sha=commit_sha,
                synced_at=synced_at,
                cached=True,
                items=items,
                warnings=warnings,
            )
            self._write_atomic(snapshot)

            return RemotePluginCatalogSyncResponse(
                **snapshot.model_dump(),
                added_ids=added_ids,
                updated_ids=updated_ids,
                removed_ids=removed_ids,
                unchanged_count=unchanged_count,
            )


def _parse_git_smart_http_refs(payload: bytes) -> dict[str, str]:
    """Parse advertised refs from a Git Smart HTTP git-upload-pack response."""
    refs: dict[str, str] = {}
    offset = 0
    total = len(payload)
    while offset + 4 <= total:
        length_hex = payload[offset : offset + 4]
        try:
            pkt_len = int(length_hex, 16)
        except ValueError:
            break
        if pkt_len == 0:
            offset += 4
            continue
        if pkt_len < 4 or offset + pkt_len > total:
            break
        line = payload[offset + 4 : offset + pkt_len].decode("utf-8", errors="replace")
        offset += pkt_len
        line = line.rstrip("\r\n")
        if not line or line.startswith("#"):
            continue
        head = line.split("\0", 1)[0]
        sha, sep, ref_name = head.partition(" ")
        if sep and _COMMIT_SHA_RE.fullmatch(sha) and ref_name:
            refs[ref_name] = sha
    return refs


def _select_commit_sha_from_refs(refs: dict[str, str], ref: str) -> str | None:
    """Resolve a branch, tag, or full ref name from advertised Git refs."""
    for candidate in (
        ref,
        f"refs/heads/{ref}",
        f"refs/tags/{ref}^{{}}",
        f"refs/tags/{ref}",
    ):
        sha = refs.get(candidate)
        if sha and _COMMIT_SHA_RE.fullmatch(sha):
            return sha
    return None


def _read_catalog_archive(
    archive_bytes: bytes,
) -> tuple[list[dict[str, Any]], dict[str, bytes]]:
    tree: list[dict[str, Any]] = []
    blobs: dict[str, bytes] = {}
    remaining = MAX_PLUGIN_INPUT_BYTES
    try:
        with tarfile.open(fileobj=io.BytesIO(archive_bytes), mode="r:gz") as tf:
            for member in tf:
                if member.isdir():
                    continue
                prefix, _, path = member.name.removeprefix("./").partition("/")
                parsed = _plugin_path(path)
                if parsed is None and path not in {".gitmodules", "catalog-index.json"}:
                    continue
                kind, _, rel = parsed or ("index", "", path)
                if not member.isfile() and kind != "inference":
                    continue
                if prefix in ("", ".", "..") or not member.isfile() or path in blobs:
                    raise PluginCatalogSyncError(
                        502,
                        "catalog_upstream_unavailable",
                        f"插件压缩包中包含重复或非法文件：{path}",
                    )
                if kind == "inference" and not is_source_tree_input(rel):
                    continue
                remaining -= member.size
                if remaining < 0 or member.size < 0:
                    raise PluginCatalogSyncError(
                        502,
                        "catalog_upstream_unavailable",
                        "官方插件目录压缩包体积超出安全上限。",
                    )
                extracted = tf.extractfile(member)
                if extracted is None:
                    raise tarfile.ReadError(path)
                with extracted:
                    blobs[path] = extracted.read()
                tree.append(
                    {
                        "type": "blob",
                        "path": path,
                        "mode": "100755" if member.mode & 0o111 else "100644",
                        "size": member.size,
                    }
                )
    except (tarfile.TarError, EOFError, OSError):
        raise PluginCatalogSyncError(
            502,
            "catalog_upstream_unavailable",
            "解析官方插件目录压缩包失败。",
        ) from None
    if ".gitmodules" in blobs:
        modules = configparser.ConfigParser(interpolation=None)
        try:
            modules.read_string(blobs[".gitmodules"].decode())
            for section in modules.sections():
                tree.append(
                    {
                        "type": "commit",
                        "mode": "160000",
                        "path": modules.get(section, "path"),
                    }
                )
        except (UnicodeError, configparser.Error) as exc:
            raise PluginCatalogSyncError(
                502, "catalog_upstream_unavailable", "无法解析 Git 子模块路径。"
            ) from exc
    return tree, blobs


async def _stream_bounded_bytes(
    client: httpx.AsyncClient,
    url: str,
    *,
    headers: dict[str, str],
    max_bytes: int,
    timeout_message: str,
    network_message: str,
    oversize_message: str,
) -> tuple[int, bytes]:
    try:
        async with client.stream("GET", url, headers=headers) as resp:
            if resp.status_code != 200:
                return resp.status_code, b""
            chunks: list[bytes] = []
            total = 0
            async for chunk in resp.aiter_bytes():
                total += len(chunk)
                if total > max_bytes:
                    raise PluginCatalogSyncError(
                        502,
                        "catalog_upstream_unavailable",
                        oversize_message,
                    )
                chunks.append(chunk)
            return 200, b"".join(chunks)
    except PluginCatalogSyncError:
        raise
    except httpx.TimeoutException:
        raise PluginCatalogSyncError(
            504,
            "catalog_upstream_timeout",
            timeout_message,
        ) from None
    except httpx.HTTPError:
        raise PluginCatalogSyncError(
            502,
            "catalog_upstream_unavailable",
            network_message,
        ) from None


async def _resolve_commit_sha_via_git_smart_http(
    *,
    client: httpx.AsyncClient,
    owner: str,
    repo: str,
    ref: str,
) -> str:
    if _COMMIT_SHA_RE.fullmatch(ref):
        return ref
    url = f"https://github.com/{owner}/{repo}.git/info/refs?service=git-upload-pack"
    status_code, payload = await _stream_bounded_bytes(
        client,
        url,
        headers={"User-Agent": "YOAO-Plugin-Catalog-Sync/1.0"},
        max_bytes=MAX_GIT_REFS_BYTES,
        timeout_message="连接 GitHub 解析官方插件目录版本超时，请稍后重试。",
        network_message="无法连接 GitHub 解析官方插件目录版本，请检查网络连通性。",
        oversize_message="官方插件目录引用列表超出安全上限。",
    )
    if status_code != 200:
        raise _map_github_api_error(status_code, None, ref=ref)
    refs = _parse_git_smart_http_refs(payload)
    commit_sha = _select_commit_sha_from_refs(refs, ref)
    if not commit_sha:
        raise PluginCatalogSyncError(
            404,
            "catalog_ref_not_found",
            f"未在官方插件仓库中找到指定引用 {ref!r}。",
        )
    return commit_sha


async def _fetch_remote_catalog_via_archive(
    *,
    client: httpx.AsyncClient,
    owner: str,
    repo: str,
    ref: str,
) -> tuple[
    list[RemoteCatalogPluginItemOut],
    list[str],
    str,
    dict[str, SanitizedPluginIcon],
]:
    commit_sha = await _resolve_commit_sha_via_git_smart_http(
        client=client, owner=owner, repo=repo, ref=ref
    )
    archive_url = f"https://codeload.github.com/{owner}/{repo}/tar.gz/{commit_sha}"
    status_code, archive_bytes = await _stream_bounded_bytes(
        client,
        archive_url,
        headers={"User-Agent": "YOAO-Plugin-Catalog-Sync/1.0"},
        max_bytes=MAX_CATALOG_ARCHIVE_BYTES,
        timeout_message="下载官方插件目录压缩包超时，请稍后重试。",
        network_message="无法连接 GitHub 下载官方插件目录压缩包，请检查网络连通性。",
        oversize_message="官方插件目录压缩包体积超出安全上限。",
    )
    if status_code != 200:
        raise _map_github_api_error(status_code, None, ref=ref)

    tree, blobs = await asyncio.to_thread(_read_catalog_archive, archive_bytes)
    raw_prefix = f"https://raw.githubusercontent.com/{owner}/{repo}/{commit_sha}/"

    async def _archive_bytes_fetcher(url: str, max_bytes: int) -> tuple[int, bytes]:
        if not url.startswith(raw_prefix):
            return 404, b""
        data = blobs.get(unquote(url[len(raw_prefix) :]))
        if data is None:
            return 404, b""
        if len(data) > max_bytes:
            return 413, b""
        return 200, data

    return await _build_catalog_from_tree(
        owner=owner,
        repo=repo,
        ref=ref,
        commit_sha=commit_sha,
        tree_payload={"tree": tree},
        bytes_fetcher=_archive_bytes_fetcher,
    )


async def _fetch_remote_catalog(
    *,
    owner: str,
    repo: str,
    ref: str,
    github_token: str | None,
    json_fetcher: JsonFetcher | None,
    bytes_fetcher: BytesFetcher | None,
) -> tuple[
    list[RemoteCatalogPluginItemOut],
    list[str],
    str,
    dict[str, SanitizedPluginIcon],
]:
    if json_fetcher is not None and bytes_fetcher is not None:
        return await _fetch_remote_catalog_with_fetchers(
            owner=owner,
            repo=repo,
            ref=ref,
            json_fetcher=json_fetcher,
            bytes_fetcher=bytes_fetcher,
        )

    cleaned_token = (github_token or "").strip()
    timeout = httpx.Timeout(30.0, connect=5.0)
    async with httpx.AsyncClient(timeout=timeout, follow_redirects=False) as client:
        if json_fetcher is None and bytes_fetcher is None and not cleaned_token:
            return await _fetch_remote_catalog_via_archive(
                client=client,
                owner=owner,
                repo=repo,
                ref=ref,
            )

        api_headers = _build_github_headers(
            token=cleaned_token or None,
            accept="application/vnd.github+json",
            api_version=True,
        )
        raw_headers = _build_github_headers(
            token=cleaned_token or None,
            accept="application/json, text/plain, text/markdown, image/png, image/webp, image/svg+xml;q=0.9, */*;q=0.5",
            api_version=False,
        )

        async def _default_json_fetcher(url: str) -> tuple[int, Any]:
            resp = await client.get(url, headers=api_headers)
            if (
                resp.status_code == 403
                and resp.headers.get("X-RateLimit-Remaining") == "0"
            ):
                return 429, {"message": "API rate limit exceeded"}
            if len(resp.content) > MAX_GITHUB_API_JSON_BYTES:
                return 413, {"message": "GitHub API payload too large"}
            try:
                body = resp.json()
            except ValueError:
                body = None
            return resp.status_code, body

        async def _default_bytes_fetcher(url: str, max_bytes: int) -> tuple[int, bytes]:
            async with client.stream("GET", url, headers=raw_headers) as resp:
                if resp.status_code != 200:
                    return resp.status_code, b""
                chunks: list[bytes] = []
                total = 0
                async for chunk in resp.aiter_bytes():
                    total += len(chunk)
                    if total > max_bytes:
                        return 413, b""
                    chunks.append(chunk)
                return 200, b"".join(chunks)

        try:
            return await _fetch_remote_catalog_with_fetchers(
                owner=owner,
                repo=repo,
                ref=ref,
                json_fetcher=json_fetcher or _default_json_fetcher,
                bytes_fetcher=bytes_fetcher or _default_bytes_fetcher,
            )
        except PluginCatalogSyncError as exc:
            if (
                json_fetcher is None
                and bytes_fetcher is None
                and exc.error_code == "github_rate_limited"
            ):
                return await _fetch_remote_catalog_via_archive(
                    client=client,
                    owner=owner,
                    repo=repo,
                    ref=ref,
                )
            raise


async def _fetch_remote_catalog_with_fetchers(
    *,
    owner: str,
    repo: str,
    ref: str,
    json_fetcher: JsonFetcher,
    bytes_fetcher: BytesFetcher,
) -> tuple[
    list[RemoteCatalogPluginItemOut],
    list[str],
    str,
    dict[str, SanitizedPluginIcon],
]:
    commit_sha, tree_payload = await _fetch_commit_and_tree(
        owner=owner, repo=repo, ref=ref, json_fetcher=json_fetcher
    )
    return await _build_catalog_from_tree(
        owner=owner,
        repo=repo,
        ref=ref,
        commit_sha=commit_sha,
        tree_payload=tree_payload,
        bytes_fetcher=bytes_fetcher,
    )


async def _build_catalog_from_tree(
    *,
    owner: str,
    repo: str,
    ref: str,
    commit_sha: str,
    tree_payload: dict[str, Any],
    bytes_fetcher: BytesFetcher,
) -> tuple[
    list[RemoteCatalogPluginItemOut],
    list[str],
    str,
    dict[str, SanitizedPluginIcon],
]:
    warnings: list[str] = []
    if tree_payload.get("truncated") is True:
        raise PluginCatalogSyncError(
            502,
            "catalog_upstream_unavailable",
            "GitHub 仓库文件树已截断，无法核验插件源码。",
        )

    entries = tree_payload.get("tree") or []
    discovered = _discover_plugin_directories(entries)
    snapshots = await _submodule_snapshots(
        entries,
        f"https://raw.githubusercontent.com/{owner}/{repo}/{commit_sha}",
        bytes_fetcher,
    )
    semaphore = asyncio.Semaphore(MAX_CONCURRENT_PLUGIN_FETCHES)
    tasks = [
        _sync_single_plugin(
            owner=owner,
            repo=repo,
            ref=ref,
            commit_sha=commit_sha,
            dir_kind=dir_kind,
            slug=slug,
            rel_files=discovered[(dir_kind, slug)],
            bytes_fetcher=bytes_fetcher,
            semaphore=semaphore,
        )
        for dir_kind, slug in sorted(discovered)
    ]
    results = await asyncio.gather(*tasks)

    items: list[RemoteCatalogPluginItemOut] = []
    sanitized_icons: dict[str, SanitizedPluginIcon] = {}
    seen_catalog_ids: set[str] = set()
    duplicate_ids: set[str] = set()
    for item, warning, sanitized_icon in results:
        if warning is not None:
            warnings.append(warning)
        if item is None:
            continue
        if snapshot := snapshots.get(item.repo_path):
            if item.source_tree_sha256 != snapshot.base_sha256:
                raise PluginCatalogSyncError(
                    502,
                    "catalog_upstream_unavailable",
                    f"{item.repo_path} 的子模块快照证明与源码不符。",
                )
            item.source_tree_sha256 = snapshot.source_tree_sha256
        key = item.catalog_id.lower()
        if key in seen_catalog_ids:
            duplicate_ids.add(key)
            warnings.append(
                f"{item.repo_path}: catalog_id {item.catalog_id!r} 与其他插件重复，已跳过所有同名项"
            )
            continue
        seen_catalog_ids.add(key)
        items.append(item)
        if sanitized_icon is not None:
            sanitized_icons[item.catalog_id] = sanitized_icon

    if duplicate_ids:
        items = [item for item in items if item.catalog_id.lower() not in duplicate_ids]
        sanitized_icons = {
            cid: icon
            for cid, icon in sanitized_icons.items()
            if cid.lower() not in duplicate_ids
        }
    return items, warnings, commit_sha, sanitized_icons


def get_cached_official_plugin_catalog(
    *, cache_dir: Path | None = None
) -> RemotePluginCatalogResponse:
    """Read the locally cached official plugin catalog snapshot."""
    store = PluginCatalogCacheStore(
        cache_dir if cache_dir is not None else plugin_catalog_cache_directory()
    )
    return store.read()


async def download_official_format_adapter_tree(
    *,
    repo_path: str,
    source_repo: str | None = None,
    ref: str | None = None,
    github_token: str | None = None,
    archive_bytes: bytes | None = None,
) -> tuple[dict[str, tuple[bytes, int]], str, str, str]:
    """Download one official format-adapter package tree from the official catalog repo.

    Returns ``(files_by_rel_path, owner_repo, resolved_ref, commit_sha)`` where each
    entry maps a validated relative path (excluding ``test/``) to ``(content_bytes, mode)``.
    """
    from app.config import settings

    cleaned_path = repo_path.strip().strip("/")
    parts = cleaned_path.split("/")
    if (
        len(parts) != 3
        or parts[0] != "plugins"
        or parts[1] != "format-adapter"
        or not _SLUG_RE.fullmatch(parts[2])
    ):
        raise PluginCatalogSyncError(
            404,
            "official_format_adapter_not_found",
            f"非法的官方格式插件目录路径：{repo_path!r}",
        )

    raw_repo = (
        source_repo
        if source_repo is not None
        else settings.plugin_official_catalog_repo
    )
    raw_ref = ref if ref is not None else settings.plugin_official_catalog_ref
    owner, repo_name = parse_github_repo(raw_repo)
    resolved_ref = validate_catalog_ref(raw_ref)
    token = (
        github_token
        if github_token is not None
        else settings.plugin_catalog_github_token
    )
    cleaned_token = (token or "").strip()

    if archive_bytes is None:
        headers: dict[str, str] = {"User-Agent": "YOAO-Plugin-Catalog-Sync/1.0"}
        if cleaned_token:
            headers["Authorization"] = f"Bearer {cleaned_token}"
        timeout = httpx.Timeout(30.0, connect=10.0)
        async with httpx.AsyncClient(timeout=timeout, follow_redirects=False) as client:
            commit_sha = await _resolve_commit_sha_via_git_smart_http(
                client=client, owner=owner, repo=repo_name, ref=resolved_ref
            )
            archive_url = (
                f"https://codeload.github.com/{owner}/{repo_name}/tar.gz/{commit_sha}"
            )
            status_code, archive_bytes = await _stream_bounded_bytes(
                client,
                archive_url,
                headers=headers,
                max_bytes=MAX_CATALOG_ARCHIVE_BYTES,
                timeout_message="下载官方格式插件压缩包超时，请稍后重试。",
                network_message="无法连接 GitHub 下载官方格式插件，请检查网络连通性或配置本地镜像目录。",
                oversize_message="官方插件目录压缩包体积超出安全上限。",
            )
            if status_code != 200:
                raise _map_github_api_error(status_code, None, ref=resolved_ref)
    else:
        commit_sha = (
            resolved_ref if _COMMIT_SHA_RE.fullmatch(resolved_ref) else "0" * 40
        )

    tree, blobs = await asyncio.to_thread(_read_catalog_archive, archive_bytes)
    prefix = f"{cleaned_path}/"
    modes = {
        entry["path"]: 0o755 if entry.get("mode") == "100755" else 0o644
        for entry in tree
        if entry.get("type") == "blob"
    }
    files: dict[str, tuple[bytes, int]] = {}
    for full_path, data in blobs.items():
        if not full_path.startswith(prefix):
            continue
        rel = full_path[len(prefix) :]
        top_segment = rel.split("/", 1)[0]
        if top_segment in {"test", "tests", "__pycache__"}:
            continue
        files[rel] = (data, modes.get(full_path, 0o644))

    if "manifest.json" not in files:
        raise PluginCatalogSyncError(
            404,
            "official_format_adapter_not_found",
            f"官方插件仓库 {owner}/{repo_name}@{resolved_ref} 中未找到 {cleaned_path}/manifest.json。",
        )
    return files, f"{owner}/{repo_name}", resolved_ref, commit_sha


async def sync_official_plugin_catalog(
    *,
    repo: str | None = None,
    ref: str | None = None,
    github_token: str | None = None,
    cache_dir: Path | None = None,
    json_fetcher: JsonFetcher | None = None,
    bytes_fetcher: BytesFetcher | None = None,
    db: AsyncSession | None = None,
    icon_publisher: Callable[[SanitizedPluginIcon], Awaitable[str]] | None = None,
) -> RemotePluginCatalogSyncResponse:
    """Sync the official remote plugin catalog and update the local atomic cache."""
    store = PluginCatalogCacheStore(
        cache_dir if cache_dir is not None else plugin_catalog_cache_directory()
    )
    return await store.sync(
        repo=repo,
        ref=ref,
        github_token=github_token,
        json_fetcher=json_fetcher,
        bytes_fetcher=bytes_fetcher,
        db=db,
        icon_publisher=icon_publisher,
    )
