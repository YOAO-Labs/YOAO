"""Remote official plugin catalog synchronization and atomic local cache store."""

from __future__ import annotations

import asyncio
from collections.abc import Awaitable, Callable
from dataclasses import dataclass
from datetime import UTC, datetime
import hashlib
import json
import os
from pathlib import Path
import re
import stat
import tempfile
import tomllib
from typing import Any, Literal
from urllib.parse import urlparse

import httpx
from pydantic import BaseModel, Field, ValidationError

from app.modules.identity.preference_models import validate_theme_tokens_map
from app.services.plugin_url_inspector import (
    DetectedPluginFileOut,
    MAX_ICON_BYTES,
    MAX_LICENSE_BYTES,
    MAX_MANIFEST_BYTES,
    MAX_README_BYTES,
    MAX_TOKENS_BYTES,
    PLUGIN_DOC_SPECS,
    append_detected_doc_files,
    contrast_ratio_hex,
    decode_plugin_docs,
    loads_strict_json,
    sanitize_and_encode_icon,
    validate_extension_manifest_v1,
    validate_safe_relative_path,
)

CACHE_FILENAME = "official-catalog.json"
MAX_CONCURRENT_PLUGIN_FETCHES = 8
MAX_GITHUB_API_JSON_BYTES = 16 * 1024 * 1024

_CATALOG_REF_RE = re.compile(r"^[A-Za-z0-9._/-]{1,64}$")
_REPO_SEGMENT_RE = re.compile(r"^[A-Za-z0-9_.-]{1,100}$")
_SLUG_RE = re.compile(r"^[a-z0-9]+(?:[._-][a-z0-9]+)*$")
_MD_LINK_RE = re.compile(r"\[([^\]]+)\]\([^)]+\)")
_LANG_SWITCHER_RE = re.compile(r"\[[^\]]+\]\([^)]*README[^)]*\)", re.IGNORECASE)

ExtensionPointKind = Literal[
    "theme", "notification_channel", "inference", "trainer", "format_adapter"
]
CatalogCategoryKind = Literal[
    "ui_theme", "notification_channel", "inference", "trainer", "format_adapter"
]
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
    "notification-channel": PluginDirKindSpec(
        dir_kind="notification-channel",
        extension_point="notification_channel",
        category="notification_channel",
        scope_tier="personal",
    ),
}

_INFERENCE_CAPABILITY_SIGNALS: tuple[tuple[str, re.Pattern[str]], ...] = (
    (
        "detection",
        re.compile(
            r"`detect`|目标检测|开放词汇检测|车辆检测|\bobject detection\b|\bdetection\b",
            re.IGNORECASE,
        ),
    ),
    (
        "segmentation",
        re.compile(
            r"`segment`|实例分割|图像分割|掩码分割|\bsegmentation\b",
            re.IGNORECASE,
        ),
    ),
    (
        "interactive",
        re.compile(r"交互式|\binteractive\b|\bpvs\b", re.IGNORECASE),
    ),
    (
        "video_tracking",
        re.compile(
            r"视频跟踪|视频时序|视频目标跟踪|\bvideo tracking\b",
            re.IGNORECASE,
        ),
    ),
    (
        "ocr",
        re.compile(r"\bocr\b|文本识别|文字识别", re.IGNORECASE),
    ),
    (
        "classification",
        re.compile(r"属性分类|车辆属性|\bclassification\b", re.IGNORECASE),
    ),
    (
        "obb",
        re.compile(r"`obb`|旋转框", re.IGNORECASE),
    ),
    (
        "pose",
        re.compile(r"`pose`|姿态估计", re.IGNORECASE),
    ),
    (
        "doc_layout",
        re.compile(r"版面分析|\bdoc_layout\b", re.IGNORECASE),
    ),
    (
        "managed_models",
        re.compile(r"受管训练|受管模型|\bmanaged_models\b", re.IGNORECASE),
    ),
)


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
    package_url: str | None = None
    package_sha256: str | None = None
    lockfile: str | None = None
    lockfile_sha256: str | None = None
    entrypoint: list[str] | None = None
    weights: list[CatalogWeightAssetOut] = Field(default_factory=list)


class RemoteCatalogPluginItemOut(BaseModel):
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
    icon_data_url: str | None = None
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

BUILTIN_OFFICIAL_PLUGIN_TARGET_MANIFESTS: dict[str, dict[str, Any]] = {
    "rapidocr": {
        "catalog_id": "rapidocr",
        "display_name": "RapidOCR",
        "version": "0.1.0",
        "publisher": "YOAO Official",
        "license": "Apache-2.0",
        "summary": "YOAO RapidOCR inference plugin for OCR detection, recognition and end-to-end composition.",
        "capabilities": ["inference", "ocr", "detection"],
        "repo_path": "plugins/inference/rapidocr",
        "python_version": ">=3.10",
        "lockfile": "uv.lock",
        "entrypoint": ["python", "-m", "uvicorn", "main:app", "--host", "0.0.0.0"],
        "models": ["ocr-det", "ocr-rec", "ocr-e2e"],
        "match_plugin_ids": ["rapidocr", "yoao.rapidocr", "yoao-rapidocr-plugin"],
        "weights": [
            {
                "id": "v5/det/ch_PP-OCRv5_mobile_det.onnx",
                "path": "models/v5/det/ch_PP-OCRv5_mobile_det.onnx",
                "size_bytes": 4819576,
                "sha256": "4d97c44a20d30a81aad087d6a396b08f786c4635742afc391f6621f5c6ae78ae",
                "license": "Apache-2.0",
                "redistributable": True,
                "auth_scope": "public",
                "license_terms": "https://rapidai.github.io/RapidOCRDocs/main/en/model_licenses/",
                "source_url": "https://www.modelscope.cn/models/RapidAI/RapidOCR/resolve/v3.4.0/onnx/PP-OCRv5/det/ch_PP-OCRv5_mobile_det.onnx",
            },
            {
                "id": "v4/cls/ch_ppocr_mobile_v2.0_cls_infer.onnx",
                "path": "models/v4/cls/ch_ppocr_mobile_v2.0_cls_infer.onnx",
                "size_bytes": 9929594,
                "sha256": "090f04abcd9d9a7498bc4ebf677e4cb9bdce1fe4197ddb7e529f1ef44e1ff94f",
                "license": "Apache-2.0",
                "redistributable": True,
                "auth_scope": "public",
                "license_terms": "https://rapidai.github.io/RapidOCRDocs/main/en/model_licenses/",
                "source_url": "https://www.modelscope.cn/models/RapidAI/RapidOCR/resolve/v3.4.0/onnx/PP-OCRv4/cls/ch_ppocr_mobile_v2.0_cls_infer.onnx",
            },
            {
                "id": "v5/rec/ch_PP-OCRv5_rec_mobile_infer.onnx",
                "path": "models/v5/rec/ch_PP-OCRv5_rec_mobile_infer.onnx",
                "size_bytes": 16631306,
                "sha256": "5825fc7ebf84ae7a412be049820b4d86d77620f204a041697b0494669b1742c5",
                "license": "Apache-2.0",
                "redistributable": True,
                "auth_scope": "public",
                "license_terms": "https://rapidai.github.io/RapidOCRDocs/main/en/model_licenses/",
                "source_url": "https://www.modelscope.cn/models/RapidAI/RapidOCR/resolve/v3.4.0/onnx/PP-OCRv5/rec/ch_PP-OCRv5_rec_mobile_infer.onnx",
            },
        ],
        "target_artifacts": [
            {
                "os": "linux",
                "arch": "amd64",
                "device": "cpu",
                "execution_mode": "container",
                "python_version": ">=3.10",
                "artifact": "ghcr.io/yoao-labs/plugin-rapidocr:cpu",
                "lockfile": "uv.lock",
                "entrypoint": [
                    "python",
                    "-m",
                    "uvicorn",
                    "main:app",
                    "--host",
                    "0.0.0.0",
                ],
            },
            {
                "os": "linux",
                "arch": "amd64",
                "device": "cuda",
                "execution_mode": "container",
                "python_version": ">=3.10",
                "artifact": "ghcr.io/yoao-labs/plugin-rapidocr:cuda",
                "lockfile": "uv.lock",
                "entrypoint": [
                    "python",
                    "-m",
                    "uvicorn",
                    "main:app",
                    "--host",
                    "0.0.0.0",
                ],
            },
            {
                "os": "linux",
                "arch": "arm64",
                "device": "cpu",
                "execution_mode": "container",
                "python_version": ">=3.10",
                "artifact": "ghcr.io/yoao-labs/plugin-rapidocr:cpu",
                "lockfile": "uv.lock",
                "entrypoint": [
                    "python",
                    "-m",
                    "uvicorn",
                    "main:app",
                    "--host",
                    "0.0.0.0",
                ],
            },
            {
                "os": "linux",
                "arch": "amd64",
                "device": "cpu",
                "execution_mode": "uv_venv",
                "python_version": ">=3.10",
                "lockfile": "uv.lock",
                "entrypoint": [
                    "python",
                    "-m",
                    "uvicorn",
                    "main:app",
                    "--host",
                    "0.0.0.0",
                ],
            },
            {
                "os": "linux",
                "arch": "amd64",
                "device": "cuda",
                "execution_mode": "uv_venv",
                "python_version": ">=3.10",
                "lockfile": "uv.lock",
                "entrypoint": [
                    "python",
                    "-m",
                    "uvicorn",
                    "main:app",
                    "--host",
                    "0.0.0.0",
                ],
            },
            {
                "os": "linux",
                "arch": "arm64",
                "device": "cpu",
                "execution_mode": "uv_venv",
                "python_version": ">=3.10",
                "lockfile": "uv.lock",
                "entrypoint": [
                    "python",
                    "-m",
                    "uvicorn",
                    "main:app",
                    "--host",
                    "0.0.0.0",
                ],
            },
        ],
    },
    "yolo": {
        "catalog_id": "yolo",
        "display_name": "Ultralytics YOLO",
        "version": "0.1.0",
        "publisher": "YOAO Official",
        "license": "AGPL-3.0-only",
        "summary": "YOLO (Ultralytics) inference plugin for YOAO — det/seg/pose/obb multi-task, multi-series.",
        "capabilities": [
            "inference",
            "detection",
            "segmentation",
            "pose",
            "obb",
            "managed_models",
        ],
        "repo_path": "plugins/inference/yolo",
        "python_version": ">=3.11,<3.14",
        "lockfile": "uv.lock",
        "entrypoint": ["python", "-m", "uvicorn", "main:app", "--host", "0.0.0.0"],
        "models": ["yolov8n", "yolov8n-seg", "yolov8s"],
        "match_plugin_ids": [
            "yolo",
            "yoao.yolo",
            "yolo-backend",
            "ultralytics-inference",
            "yoao-yolo-plugin",
        ],
        "weights": [
            {
                "id": "yolov8n.pt",
                "path": "models/yolov8n.pt",
                "size_bytes": 6549796,
                "sha256": "f59b3d833e2ff32e194b5bb8e08d211dc7c5bdf144b90d2c8412c47ccfc83b36",
                "license": "AGPL-3.0-only",
                "redistributable": False,
                "auth_scope": "license:agpl-3.0",
                "license_terms": "Ultralytics AGPL-3.0-only; verify commercial or AGPL compliance before use or redistribution.",
                "source_url": "https://github.com/ultralytics/assets/releases/download/v8.4.0/yolov8n.pt",
                "acquisition_instructions": "按 Ultralytics AGPL-3.0 或商业授权条款获取 yolov8n.pt 并放入 data/models/yolov8n.pt，启动前将核验 SHA-256。",
            },
            {
                "id": "yolov8n-seg.pt",
                "path": "models/yolov8n-seg.pt",
                "size_bytes": 7071756,
                "sha256": "a7cd8f929e1903d78a12a48efecab430209f18dc46cb96c3599a5980c63c423c",
                "license": "AGPL-3.0-only",
                "redistributable": False,
                "auth_scope": "license:agpl-3.0",
                "license_terms": "Ultralytics AGPL-3.0-only; verify commercial or AGPL compliance before use or redistribution.",
                "source_url": "https://github.com/ultralytics/assets/releases/download/v8.4.0/yolov8n-seg.pt",
                "acquisition_instructions": "按 Ultralytics AGPL-3.0 或商业授权条款获取 yolov8n-seg.pt 并放入 data/models/yolov8n-seg.pt，启动前将核验 SHA-256。",
            },
        ],
        "target_artifacts": [
            {
                "os": "linux",
                "arch": "amd64",
                "device": "cuda",
                "execution_mode": "container",
                "python_version": ">=3.11,<3.14",
                "artifact": "ghcr.io/yoao-labs/plugin-yolo:cuda",
                "lockfile": "uv.lock",
                "entrypoint": [
                    "python",
                    "-m",
                    "uvicorn",
                    "main:app",
                    "--host",
                    "0.0.0.0",
                ],
            },
            {
                "os": "linux",
                "arch": "amd64",
                "device": "cpu",
                "execution_mode": "container",
                "python_version": ">=3.11,<3.14",
                "artifact": "ghcr.io/yoao-labs/plugin-yolo:cpu",
                "lockfile": "uv.lock",
                "entrypoint": [
                    "python",
                    "-m",
                    "uvicorn",
                    "main:app",
                    "--host",
                    "0.0.0.0",
                ],
            },
            {
                "os": "linux",
                "arch": "amd64",
                "device": "cuda",
                "execution_mode": "uv_venv",
                "python_version": ">=3.11,<3.14",
                "lockfile": "uv.lock",
                "entrypoint": [
                    "python",
                    "-m",
                    "uvicorn",
                    "main:app",
                    "--host",
                    "0.0.0.0",
                ],
            },
        ],
    },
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


def _parse_catalog_target_artifacts(
    raw_targets: Any,
    *,
    default_license: str = "Apache-2.0",
    default_python_version: str | None = None,
    default_lockfile: str | None = None,
    default_lockfile_sha256: str | None = None,
    default_entrypoint: list[str] | None = None,
) -> list[CatalogTargetArtifactOut]:
    if not isinstance(raw_targets, list):
        return []
    out: list[CatalogTargetArtifactOut] = []
    for item in raw_targets:
        if not isinstance(item, dict):
            continue
        raw_os = str(item.get("os") or "linux").strip().lower()
        raw_arch = (
            str(item.get("arch") or item.get("target_arch") or "").strip().lower()
        )
        raw_dev = str(item.get("device") or "cpu").strip().lower()
        if not raw_arch:
            continue
        if raw_arch == "x86_64":
            raw_arch = "amd64"
        elif raw_arch == "aarch64":
            raw_arch = "arm64"
        raw_mode = str(item.get("execution_mode") or "container").strip().lower()
        if raw_mode not in {"container", "uv_venv"}:
            continue
        raw_entry = item.get("entrypoint")
        entrypoint: list[str] | None = None
        if isinstance(raw_entry, list):
            cleaned_entry = [str(tok).strip() for tok in raw_entry if str(tok).strip()]
            if cleaned_entry:
                entrypoint = cleaned_entry
        if entrypoint is None and default_entrypoint is not None:
            entrypoint = list(default_entrypoint)

        py_ver = (
            str(item["python_version"]).strip()
            if isinstance(item.get("python_version"), str)
            and item["python_version"].strip()
            else default_python_version
        )
        lockfile_val = (
            str(item["lockfile"]).strip()
            if isinstance(item.get("lockfile"), str) and item["lockfile"].strip()
            else default_lockfile
        )
        lock_sha = (
            _normalize_catalog_sha256(item.get("lockfile_sha256"))
            or default_lockfile_sha256
        )
        weights = _parse_catalog_weight_list(
            item.get("weights"),
            default_license=default_license,
        )
        out.append(
            CatalogTargetArtifactOut(
                os=raw_os,
                arch=raw_arch,
                device=raw_dev,
                execution_mode="uv_venv" if raw_mode == "uv_venv" else "container",
                python_version=py_ver,
                artifact=(
                    str(item["artifact"]).strip()
                    if isinstance(item.get("artifact"), str)
                    and item["artifact"].strip()
                    else None
                ),
                package_url=(
                    str(item["package_url"]).strip()
                    if isinstance(item.get("package_url"), str)
                    and item["package_url"].strip()
                    else None
                ),
                package_sha256=_normalize_catalog_sha256(item.get("package_sha256")),
                lockfile=lockfile_val,
                lockfile_sha256=lock_sha,
                entrypoint=entrypoint,
                weights=weights,
            )
        )
    return out


def get_builtin_official_catalog_item(
    plugin_id: str,
) -> RemoteCatalogPluginItemOut | None:
    """Return built-in official target/weight catalog item for known official plugins."""
    needle = (plugin_id or "").strip().lower()
    if not needle:
        return None
    for spec in BUILTIN_OFFICIAL_PLUGIN_TARGET_MANIFESTS.values():
        cid = str(spec["catalog_id"]).lower()
        matches = {str(m).lower() for m in spec.get("match_plugin_ids") or ()}
        if needle != cid and needle not in matches:
            continue
        weights = _parse_catalog_weight_list(
            spec.get("weights"),
            default_license=str(spec.get("license") or "Apache-2.0"),
        )
        targets = _parse_catalog_target_artifacts(
            spec.get("target_artifacts"),
            default_license=str(spec.get("license") or "Apache-2.0"),
            default_python_version=spec.get("python_version"),
            default_lockfile=spec.get("lockfile"),
            default_entrypoint=spec.get("entrypoint"),
        )
        payload_hash = hashlib.sha256(
            json.dumps(spec, sort_keys=True, ensure_ascii=False).encode("utf-8")
        ).hexdigest()
        repo_path = str(spec["repo_path"])
        return RemoteCatalogPluginItemOut(
            catalog_id=str(spec["catalog_id"]),
            category="inference",
            extension_point="inference",
            scope_tier="project",
            display_name=str(spec["display_name"]),
            version=str(spec["version"]),
            publisher=str(spec["publisher"]),
            license=str(spec["license"]),
            source_tier="official",
            summary=str(spec["summary"]),
            capabilities=list(spec["capabilities"]),
            homepage=f"https://github.com/YOAO-Labs/YOAO-Plugins/tree/main/{repo_path}",
            source_url=f"https://github.com/YOAO-Labs/YOAO-Plugins/tree/main/{repo_path}",
            repo_path=repo_path,
            commit_sha="builtin",
            content_hash=payload_hash,
            artifact=targets[0].artifact if targets else None,
            lockfile=spec.get("lockfile"),
            python_version=spec.get("python_version"),
            entrypoint=list(spec["entrypoint"]) if spec.get("entrypoint") else None,
            target_artifacts=targets,
            weights=weights,
            models=list(spec.get("models") or ()),
            match_plugin_ids=list(spec.get("match_plugin_ids") or ()),
        )
    return None


def get_official_catalog_item(
    plugin_id: str,
    *,
    catalog_cache_dir: Path | None = None,
) -> RemoteCatalogPluginItemOut | None:
    """Resolve official catalog item from local synced cache first, falling back to built-in manifests."""
    needle = (plugin_id or "").strip().lower()
    if not needle:
        return None
    cache_root = (
        catalog_cache_dir
        if catalog_cache_dir is not None
        else plugin_catalog_cache_directory()
    )
    snapshot = PluginCatalogCacheStore(cache_root).read()
    if snapshot.cached:
        for item in snapshot.items:
            cid = item.catalog_id.strip().lower()
            matches = {m.strip().lower() for m in item.match_plugin_ids if m.strip()}
            if needle == cid or needle in matches:
                if not item.target_artifacts or not item.weights:
                    builtin = get_builtin_official_catalog_item(cid)
                    if builtin is not None:
                        updates: dict[str, Any] = {}
                        if not item.target_artifacts:
                            updates["target_artifacts"] = builtin.target_artifacts
                        if not item.weights:
                            updates["weights"] = builtin.weights
                        if item.python_version is None and builtin.python_version:
                            updates["python_version"] = builtin.python_version
                        if item.entrypoint is None and builtin.entrypoint:
                            updates["entrypoint"] = builtin.entrypoint
                        if updates:
                            return item.model_copy(update=updates)
                return item
    return get_builtin_official_catalog_item(needle)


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
        or raw.startswith("/")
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


def _extract_readme_title_and_intro(markdown: str) -> tuple[str | None, str | None]:
    """Extract clean H1 heading and first intro paragraph from README Markdown."""
    title: str | None = None
    intro_lines: list[str] = []
    in_html_comment = False

    for raw_line in markdown.splitlines():
        line = raw_line.strip()
        if in_html_comment:
            if "-->" in line:
                in_html_comment = False
            continue
        if line.startswith("<!--"):
            if "-->" not in line:
                in_html_comment = True
            continue
        if not line:
            if intro_lines:
                break
            continue
        if line.startswith("#"):
            if title is None and line.startswith("# "):
                candidate = line[2:].strip()
                if candidate:
                    title = candidate
            elif intro_lines:
                break
            continue
        if intro_lines and (
            line.startswith(("|", "```", "~~~", "---", "***", "- ", "* ", "> "))
        ):
            break
        if not intro_lines:
            if line.startswith(("|", "```", "~~~", "---", "***", "[![", "![")):
                continue
            if _LANG_SWITCHER_RE.search(line) and "|" in line:
                continue
        intro_lines.append(line)

    if not intro_lines:
        return title, None
    joined = " ".join(intro_lines)
    cleaned = _MD_LINK_RE.sub(r"\1", joined).replace("`", "").strip()
    return title, cleaned or None


def _detect_pyproject_license(
    project: dict[str, Any], rel_files: set[str], license_bytes: bytes | None
) -> str:
    if "AGPL-3.0.txt" in rel_files:
        return "AGPL-3.0-only"

    raw_license = project.get("license")
    if isinstance(raw_license, str) and raw_license.strip():
        return raw_license.strip()
    if isinstance(raw_license, dict):
        text_val = raw_license.get("text")
        if isinstance(text_val, str) and text_val.strip():
            return text_val.strip()

    if license_bytes:
        head = license_bytes[:1024].decode("utf-8", errors="replace").lower()
        if "gnu affero general public license" in head or "agpl" in head:
            return "AGPL-3.0-only"
        if "apache license" in head:
            return "Apache-2.0"
        if "mit license" in head:
            return "MIT"
        if "bsd 3-clause" in head:
            return "BSD-3-Clause"
        if "bsd 2-clause" in head:
            return "BSD-2-Clause"
    return "MIT"


def _infer_inference_capabilities(readme_markdown: str, description: str) -> list[str]:
    haystack = f"{description}\n{readme_markdown[:8196]}"
    capabilities: list[str] = ["inference"]
    for capability, pattern in _INFERENCE_CAPABILITY_SIGNALS:
        if pattern.search(haystack):
            capabilities.append(capability)
    return capabilities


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
    elif commit_status not in (404, 422):
        raise _map_github_api_error(commit_status, commit_payload, ref=ref)

    tree_target = tree_sha or ref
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

    resolved_commit = commit_sha or str(tree_payload.get("sha") or ref)
    return resolved_commit, tree_payload


def _discover_plugin_directories(
    tree_entries: list[Any],
) -> dict[tuple[str, str], set[str]]:
    discovered: dict[tuple[str, str], set[str]] = {}
    for entry in tree_entries:
        if not isinstance(entry, dict) or entry.get("type") != "blob":
            continue
        raw_path = entry.get("path")
        if not isinstance(raw_path, str):
            continue
        parts = raw_path.split("/")
        if len(parts) < 4 or parts[0] != "plugins":
            continue
        dir_kind, slug = parts[1], parts[2]
        if dir_kind not in _DIR_KIND_SPECS or not _SLUG_RE.fullmatch(slug):
            continue
        rel_path = "/".join(parts[3:])
        try:
            canonical_rel = validate_safe_relative_path(rel_path)
        except ValueError:
            continue
        discovered.setdefault((dir_kind, slug), set()).add(canonical_rel)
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
    rel_files: set[str],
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
    rel_files: set[str],
    declared_icon: str | None,
    bytes_fetcher: BytesFetcher,
    files: list[DetectedPluginFileOut],
    hashed_files: dict[str, bytes],
) -> str | None:
    icon_candidates: list[str] = []
    if declared_icon is not None:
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
        else:
            if canonical in rel_files:
                icon_candidates.append(canonical)
    else:
        for fallback in ("icon.svg", "icon.png", "icon.webp"):
            if fallback in rel_files:
                icon_candidates.append(fallback)
                break

    for icon_path in icon_candidates:
        i_code, i_body = await _safe_fetch_bytes(
            bytes_fetcher, f"{raw_base}/{icon_path}", MAX_ICON_BYTES + 1
        )
        if i_code == 200 and i_body:
            encoded, detail = sanitize_and_encode_icon(i_body, icon_path)
            if encoded:
                hashed_files[icon_path] = i_body
                files.append(
                    DetectedPluginFileOut(
                        path=icon_path,
                        role_label="插件品牌图标",
                        required=False,
                        status="valid",
                        size_bytes=len(i_body),
                        detail=detail,
                    )
                )
                return encoded
            files.append(
                DetectedPluginFileOut(
                    path=icon_path,
                    role_label="插件品牌图标",
                    required=False,
                    status="invalid",
                    size_bytes=len(i_body),
                    detail=f"{detail}，已回退默认图标",
                )
            )
            return None
    return None


async def _sync_single_plugin(
    *,
    owner: str,
    repo: str,
    ref: str,
    commit_sha: str,
    dir_kind: str,
    slug: str,
    rel_files: set[str],
    bytes_fetcher: BytesFetcher,
    semaphore: asyncio.Semaphore,
) -> tuple[RemoteCatalogPluginItemOut | None, str | None]:
    spec = _DIR_KIND_SPECS[dir_kind]
    repo_path = f"plugins/{dir_kind}/{slug}"
    raw_base = (
        f"https://raw.githubusercontent.com/{owner}/{repo}/{commit_sha}/{repo_path}"
    )
    source_url = f"https://github.com/{owner}/{repo}/tree/{commit_sha}/{repo_path}"
    default_homepage = f"https://github.com/{owner}/{repo}/tree/{ref}/{repo_path}"

    async with semaphore:
        has_manifest = "manifest.json" in rel_files
        has_inference_pyproject = (
            dir_kind == "inference" and "pyproject.toml" in rel_files
        )
        if not has_manifest and not has_inference_pyproject:
            return None, f"{repo_path}: 缺少 manifest.json，已跳过"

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

        if has_manifest:
            m_code, manifest_bytes = await _safe_fetch_bytes(
                bytes_fetcher, f"{raw_base}/manifest.json", MAX_MANIFEST_BYTES
            )
            if m_code != 200 or not manifest_bytes:
                return None, f"{repo_path}: 拉取 manifest.json 失败（HTTP {m_code}）"
            try:
                parsed_manifest = loads_strict_json(
                    manifest_bytes, max_bytes=MAX_MANIFEST_BYTES, label="manifest.json"
                )
                manifest = validate_extension_manifest_v1(parsed_manifest)
            except (ValueError, UnicodeDecodeError) as exc:
                return None, f"{repo_path}: manifest.json 校验失败（{exc}）"

            if manifest.extension_point != spec.extension_point:
                return (
                    None,
                    f"{repo_path}: manifest extension_point={manifest.extension_point!r} 与目录分类 {spec.extension_point!r} 不一致",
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
            raw_manifest_json = json.dumps(
                parsed_manifest, indent=2, ensure_ascii=False
            )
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
            raw_entry = manifest.extension.get("entrypoint")
            if isinstance(raw_entry, list):
                cleaned_entry = [
                    str(tok).strip() for tok in raw_entry if str(tok).strip()
                ]
                if cleaned_entry:
                    entrypoint = cleaned_entry
            catalog_weights = _parse_catalog_weight_list(
                manifest.extension.get("weights"),
                default_license=license_name,
            )
            target_artifacts = _parse_catalog_target_artifacts(
                manifest.extension.get("target_artifacts")
                or manifest.extension.get("targets"),
                default_license=license_name,
                default_python_version=python_version,
                default_lockfile=lockfile_name,
                default_lockfile_sha256=lockfile_sha256,
                default_entrypoint=entrypoint,
            )
            for lock_candidate in (
                lockfile_name,
                "uv.lock",
                "requirements.lock",
                *(t.lockfile for t in target_artifacts if t.lockfile),
            ):
                if (
                    lock_candidate
                    and lock_candidate in rel_files
                    and lock_candidate not in hashed_files
                ):
                    l_code, lock_bytes = await _safe_fetch_bytes(
                        bytes_fetcher, f"{raw_base}/{lock_candidate}", MAX_README_BYTES
                    )
                    if l_code == 200 and lock_bytes:
                        hashed_files[lock_candidate] = lock_bytes
                        computed_sha = hashlib.sha256(lock_bytes).hexdigest()
                        if lockfile_name is None:
                            lockfile_name = lock_candidate
                        if lockfile_sha256 is None and lock_candidate == lockfile_name:
                            lockfile_sha256 = computed_sha
                        for idx, target_item in enumerate(target_artifacts):
                            if (
                                target_item.lockfile == lock_candidate
                                and target_item.lockfile_sha256 is None
                            ):
                                target_artifacts[idx] = target_item.model_copy(
                                    update={"lockfile_sha256": computed_sha}
                                )
            raw_ext_models = manifest.extension.get("models")
            if isinstance(raw_ext_models, list):
                for entry in raw_ext_models[:32]:
                    if isinstance(entry, str) and entry.strip():
                        catalog_models.append(entry.strip())
                    elif isinstance(entry, dict):
                        mid = (
                            entry.get("id")
                            or entry.get("model_id")
                            or entry.get("name")
                        )
                        if isinstance(mid, str) and mid.strip():
                            catalog_models.append(mid.strip())

            match_ids = [manifest.plugin_id]
            if spec.extension_point == "format_adapter":
                fmt_id = manifest.extension.get("format_id")
                if isinstance(fmt_id, str):
                    match_ids.append(fmt_id)
            elif spec.extension_point == "notification_channel":
                ch_id = manifest.extension.get("channel_id")
                if isinstance(ch_id, str):
                    match_ids.append(ch_id)
            elif spec.extension_point == "inference":
                match_ids.extend([slug, f"yoao.{slug}"])
            match_plugin_ids = _dedupe_strings(match_ids)

            if spec.extension_point == "theme":
                raw_tokens_file = manifest.extension.get("tokens_file", "tokens.json")
                try:
                    tokens_file = validate_safe_relative_path(str(raw_tokens_file))
                except ValueError as exc:
                    return None, f"{repo_path}: 主题令牌路径非法（{exc}）"
                if tokens_file not in rel_files:
                    return None, f"{repo_path}: 缺少主题令牌文件 {tokens_file}"
                t_code, tokens_bytes = await _safe_fetch_bytes(
                    bytes_fetcher, f"{raw_base}/{tokens_file}", MAX_TOKENS_BYTES
                )
                if t_code != 200 or not tokens_bytes:
                    return (
                        None,
                        f"{repo_path}: 拉取主题令牌文件 {tokens_file} 失败（HTTP {t_code}）",
                    )
                try:
                    parsed_tokens = loads_strict_json(
                        tokens_bytes, max_bytes=MAX_TOKENS_BYTES, label=tokens_file
                    )
                    validated_tokens = validate_theme_tokens_map(parsed_tokens)
                except (ValueError, UnicodeDecodeError) as exc:
                    return None, f"{repo_path}: {tokens_file} 安全校验失败（{exc}）"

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
        else:
            p_code, pyproject_bytes = await _safe_fetch_bytes(
                bytes_fetcher, f"{raw_base}/pyproject.toml", MAX_MANIFEST_BYTES
            )
            if p_code != 200 or not pyproject_bytes:
                return None, f"{repo_path}: 拉取 pyproject.toml 失败（HTTP {p_code}）"
            try:
                parsed_toml = tomllib.loads(pyproject_bytes.decode("utf-8"))
            except (UnicodeDecodeError, tomllib.TOMLDecodeError) as exc:
                return None, f"{repo_path}: pyproject.toml 解析失败（{exc}）"
            project = parsed_toml.get("project")
            if not isinstance(project, dict):
                return None, f"{repo_path}: pyproject.toml 缺少 [project] 段"

            pkg_name = str(project.get("name") or slug).strip() or slug
            version = str(project.get("version") or "0.1.0").strip() or "0.1.0"
            pyproject_desc = str(project.get("description") or "").strip()
            raw_req_py = project.get("requires-python")
            if isinstance(raw_req_py, str) and raw_req_py.strip():
                python_version = raw_req_py.strip()
            license_name = _detect_pyproject_license(project, rel_files, license_bytes)
            readme_title, readme_intro = _extract_readme_title_and_intro(
                readme_markdown
            )

            catalog_id = slug
            display_name = readme_title or pkg_name
            publisher = "YOAO Official"
            summary = readme_intro or pyproject_desc or display_name
            capability_readme = (
                f"{readme_markdown[:4096]}\n{docs.readme_en[:4096]}"
                if docs.readme_en and docs.readme_en != readme_markdown
                else readme_markdown[:4096]
            )
            capabilities = _infer_inference_capabilities(
                capability_readme, pyproject_desc
            )
            homepage = default_homepage
            match_plugin_ids = _dedupe_strings([slug, f"yoao.{slug}"])

            hashed_files["pyproject.toml"] = pyproject_bytes
            files.append(
                DetectedPluginFileOut(
                    path="pyproject.toml",
                    role_label="Python 项目清单",
                    required=True,
                    status="valid",
                    size_bytes=len(pyproject_bytes),
                    detail=f"Python 包 {pkg_name}（版本 {version}）",
                )
            )

            for lock_name in ("uv.lock", "requirements.lock"):
                if lock_name in rel_files:
                    l_code, lock_bytes = await _safe_fetch_bytes(
                        bytes_fetcher, f"{raw_base}/{lock_name}", MAX_README_BYTES
                    )
                    if l_code == 200 and lock_bytes:
                        lockfile_name = lock_name
                        lockfile_sha256 = hashlib.sha256(lock_bytes).hexdigest()
                        hashed_files[lock_name] = lock_bytes
                    break

            for aux_name in (
                "catalog-artifacts.json",
                "yoao-plugin.json",
                "pretrained-assets.json",
                f"{slug}_plugin/pretrained-assets.json",
            ):
                if aux_name not in rel_files:
                    continue
                a_code, aux_bytes = await _safe_fetch_bytes(
                    bytes_fetcher, f"{raw_base}/{aux_name}", MAX_MANIFEST_BYTES
                )
                if a_code != 200 or not aux_bytes:
                    continue
                try:
                    aux_doc = loads_strict_json(
                        aux_bytes, max_bytes=MAX_MANIFEST_BYTES, label=aux_name
                    )
                except (ValueError, UnicodeDecodeError) as exc:
                    aux_parse_warnings.append(
                        f"{repo_path}/{aux_name}: 清单 JSON 解析失败（{exc}），拒绝回退内置清单"
                    )
                    files.append(
                        DetectedPluginFileOut(
                            path=aux_name,
                            role_label="制品与权重清单",
                            required=False,
                            status="invalid",
                            size_bytes=len(aux_bytes),
                            detail=f"JSON 解析失败：{exc}",
                        )
                    )
                    continue
                hashed_files[aux_name] = aux_bytes
                if (
                    isinstance(aux_doc.get("python_version"), str)
                    and aux_doc["python_version"].strip()
                ):
                    python_version = aux_doc["python_version"].strip()
                if isinstance(aux_doc.get("entrypoint"), list) and entrypoint is None:
                    cleaned_ep = [
                        str(tok).strip()
                        for tok in aux_doc["entrypoint"]
                        if str(tok).strip()
                    ]
                    if cleaned_ep:
                        entrypoint = cleaned_ep
                if (
                    isinstance(aux_doc.get("artifact"), str)
                    and aux_doc["artifact"].strip()
                    and artifact is None
                ):
                    artifact = aux_doc["artifact"].strip()
                if not catalog_weights:
                    catalog_weights = _parse_catalog_weight_list(
                        aux_doc.get("weights") or aux_doc.get("assets"),
                        default_license=license_name,
                    )
                if not target_artifacts:
                    target_artifacts = _parse_catalog_target_artifacts(
                        aux_doc.get("target_artifacts") or aux_doc.get("targets"),
                        default_license=license_name,
                        default_python_version=python_version,
                        default_lockfile=lockfile_name,
                        default_lockfile_sha256=lockfile_sha256,
                        default_entrypoint=entrypoint,
                    )

            for idx, target_item in enumerate(target_artifacts):
                if (
                    target_item.lockfile
                    and target_item.lockfile in rel_files
                    and target_item.lockfile_sha256 is None
                ):
                    if target_item.lockfile in hashed_files:
                        t_sha = hashlib.sha256(
                            hashed_files[target_item.lockfile]
                        ).hexdigest()
                        target_artifacts[idx] = target_item.model_copy(
                            update={"lockfile_sha256": t_sha}
                        )
                    else:
                        tl_code, tl_bytes = await _safe_fetch_bytes(
                            bytes_fetcher,
                            f"{raw_base}/{target_item.lockfile}",
                            MAX_README_BYTES,
                        )
                        if tl_code == 200 and tl_bytes:
                            hashed_files[target_item.lockfile] = tl_bytes
                            t_sha = hashlib.sha256(tl_bytes).hexdigest()
                            target_artifacts[idx] = target_item.model_copy(
                                update={"lockfile_sha256": t_sha}
                            )

            builtin_fallback = (
                None if aux_parse_warnings else get_builtin_official_catalog_item(slug)
            )
            if builtin_fallback is not None:
                if not target_artifacts:
                    target_artifacts = [
                        t.model_copy(
                            update={
                                "lockfile": t.lockfile or lockfile_name,
                                "lockfile_sha256": t.lockfile_sha256 or lockfile_sha256,
                                "python_version": t.python_version or python_version,
                            }
                        )
                        for t in builtin_fallback.target_artifacts
                    ]
                if not catalog_weights:
                    catalog_weights = list(builtin_fallback.weights)
                if entrypoint is None:
                    entrypoint = builtin_fallback.entrypoint
                if artifact is None:
                    artifact = builtin_fallback.artifact
                if not catalog_models:
                    catalog_models = list(builtin_fallback.models)
                match_plugin_ids = _dedupe_strings(
                    [*match_plugin_ids, *builtin_fallback.match_plugin_ids]
                )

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

        icon_data_url = await _fetch_and_sanitize_icon(
            raw_base=raw_base,
            rel_files=rel_files,
            declared_icon=declared_icon,
            bytes_fetcher=bytes_fetcher,
            files=files,
            hashed_files=hashed_files,
        )

        content_hash = _compute_content_hash(hashed_files)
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
                icon_data_url=icon_data_url,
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
        )


def _path_has_symlink(path: Path) -> bool:
    if path.is_symlink():
        return True
    for parent in path.parents:
        if parent.is_symlink():
            return True
    return False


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

    def read(
        self, *, source_repo: str | None = None, ref: str | None = None
    ) -> RemotePluginCatalogResponse:
        """Read cached snapshot; returns uncached empty response if missing, corrupt, or symlinked."""
        if _path_has_symlink(self.cache_dir) or self.snapshot_path.is_symlink():
            return self._empty_response(source_repo=source_repo, ref=ref)
        flags = (
            os.O_RDONLY | getattr(os, "O_NOFOLLOW", 0) | getattr(os, "O_NONBLOCK", 0)
        )
        try:
            fd = os.open(self.snapshot_path, flags)
        except OSError:
            return self._empty_response(source_repo=source_repo, ref=ref)
        try:
            if not stat.S_ISREG(os.fstat(fd).st_mode):
                os.close(fd)
                return self._empty_response(source_repo=source_repo, ref=ref)
            with os.fdopen(fd, "r", encoding="utf-8") as handle:
                raw_data = json.load(handle)
        except (OSError, UnicodeDecodeError, json.JSONDecodeError):
            return self._empty_response(source_repo=source_repo, ref=ref)

        try:
            parsed = RemotePluginCatalogResponse.model_validate(raw_data)
        except ValidationError:
            return self._empty_response(source_repo=source_repo, ref=ref)
        return parsed.model_copy(update={"cached": True})

    def _write_atomic(self, snapshot: RemotePluginCatalogResponse) -> None:
        if _path_has_symlink(self.cache_dir):
            raise PluginCatalogSyncError(
                500,
                "catalog_cache_unsafe",
                "官方插件目录缓存路径包含符号链接，已拒绝写入。",
            )
        try:
            self.cache_dir.mkdir(parents=True, exist_ok=True)
        except OSError as exc:
            raise PluginCatalogSyncError(
                500,
                "catalog_cache_write_failed",
                f"创建官方插件目录本地缓存目录失败：{exc.strerror or exc}。",
            ) from None
        if _path_has_symlink(self.cache_dir) or self.snapshot_path.is_symlink():
            raise PluginCatalogSyncError(
                500,
                "catalog_cache_unsafe",
                "官方插件目录缓存目标为符号链接，已拒绝写入。",
            )
        try:
            dir_fd = os.open(
                self.cache_dir,
                os.O_RDONLY
                | getattr(os, "O_DIRECTORY", 0)
                | getattr(os, "O_NOFOLLOW", 0),
            )
        except OSError:
            raise PluginCatalogSyncError(
                500,
                "catalog_cache_unsafe",
                "官方插件目录缓存目录不可安全打开，已拒绝写入。",
            ) from None
        os.close(dir_fd)

        serialized = json.dumps(
            snapshot.model_dump(mode="json"),
            ensure_ascii=False,
            indent=2,
        )
        tmp_path: str | None = None
        try:
            with tempfile.NamedTemporaryFile(
                mode="w",
                encoding="utf-8",
                dir=self.cache_dir,
                prefix=".official-catalog.",
                suffix=".tmp",
                delete=False,
            ) as tmp_file:
                tmp_path = tmp_file.name
                tmp_file.write(serialized)
                tmp_file.flush()
                os.fsync(tmp_file.fileno())
            os.chmod(tmp_path, 0o600)
            os.replace(tmp_path, self.snapshot_path)
            tmp_path = None
        except OSError as exc:
            raise PluginCatalogSyncError(
                500,
                "catalog_cache_write_failed",
                f"写入官方插件目录本地缓存失败：{exc.strerror or exc}。",
            ) from None
        finally:
            if tmp_path is not None:
                try:
                    os.unlink(tmp_path)
                except OSError:
                    pass

    async def sync(
        self,
        *,
        repo: str | None = None,
        ref: str | None = None,
        github_token: str | None = None,
        json_fetcher: JsonFetcher | None = None,
        bytes_fetcher: BytesFetcher | None = None,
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
            items, warnings, commit_sha = await _fetch_remote_catalog(
                owner=owner,
                repo=repo_name,
                ref=validated_ref,
                github_token=token,
                json_fetcher=json_fetcher,
                bytes_fetcher=bytes_fetcher,
            )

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


async def _fetch_remote_catalog(
    *,
    owner: str,
    repo: str,
    ref: str,
    github_token: str | None,
    json_fetcher: JsonFetcher | None,
    bytes_fetcher: BytesFetcher | None,
) -> tuple[list[RemoteCatalogPluginItemOut], list[str], str]:
    api_headers = _build_github_headers(
        token=github_token,
        accept="application/vnd.github+json",
        api_version=True,
    )
    raw_headers = _build_github_headers(
        token=github_token,
        accept="application/json, text/plain, text/markdown, image/png, image/webp, image/svg+xml;q=0.9, */*;q=0.5",
        api_version=False,
    )

    if json_fetcher is not None and bytes_fetcher is not None:
        return await _fetch_remote_catalog_with_fetchers(
            owner=owner,
            repo=repo,
            ref=ref,
            json_fetcher=json_fetcher,
            bytes_fetcher=bytes_fetcher,
        )

    timeout = httpx.Timeout(15.0, connect=5.0)
    async with httpx.AsyncClient(timeout=timeout, follow_redirects=False) as client:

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

        return await _fetch_remote_catalog_with_fetchers(
            owner=owner,
            repo=repo,
            ref=ref,
            json_fetcher=json_fetcher or _default_json_fetcher,
            bytes_fetcher=bytes_fetcher or _default_bytes_fetcher,
        )


async def _fetch_remote_catalog_with_fetchers(
    *,
    owner: str,
    repo: str,
    ref: str,
    json_fetcher: JsonFetcher,
    bytes_fetcher: BytesFetcher,
) -> tuple[list[RemoteCatalogPluginItemOut], list[str], str]:
    commit_sha, tree_payload = await _fetch_commit_and_tree(
        owner=owner, repo=repo, ref=ref, json_fetcher=json_fetcher
    )
    warnings: list[str] = []
    if tree_payload.get("truncated") is True:
        warnings.append("GitHub 仓库文件树返回已截断，部分插件目录可能未被发现。")

    discovered = _discover_plugin_directories(tree_payload.get("tree") or [])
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
    seen_catalog_ids: set[str] = set()
    for item, warning in results:
        if warning is not None:
            warnings.append(warning)
        if item is None:
            continue
        if item.catalog_id in seen_catalog_ids:
            warnings.append(
                f"{item.repo_path}: catalog_id {item.catalog_id!r} 与其他插件重复，已跳过"
            )
            continue
        seen_catalog_ids.add(item.catalog_id)
        items.append(item)

    return items, warnings, commit_sha


def get_cached_official_plugin_catalog(
    *, cache_dir: Path | None = None
) -> RemotePluginCatalogResponse:
    """Read the locally cached official plugin catalog snapshot."""
    store = PluginCatalogCacheStore(
        cache_dir if cache_dir is not None else plugin_catalog_cache_directory()
    )
    return store.read()


async def sync_official_plugin_catalog(
    *,
    repo: str | None = None,
    ref: str | None = None,
    github_token: str | None = None,
    cache_dir: Path | None = None,
    json_fetcher: JsonFetcher | None = None,
    bytes_fetcher: BytesFetcher | None = None,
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
    )
