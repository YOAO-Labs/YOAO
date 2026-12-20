"""OCI image digest/manifest resolver and deployer node readiness diagnostics."""

from __future__ import annotations

from collections.abc import Mapping, Sequence
from dataclasses import dataclass
import hashlib
import ipaddress
import json
import re
from typing import Any
from urllib.parse import urlparse
import uuid

import httpx
from sqlalchemy.ext.asyncio import AsyncSession

from app.config import settings
from app.services.inference_topology_data import InferenceTopologyData
from app.services.plugin_egress_settings import (
    get_effective_plugin_allowlist,
    normalize_plugin_allowlist,
)
from app.services.system_settings_service import SystemSettingsService
from yoao.plugin_artifact_cache import (
    TargetArtifactSpec,
    TargetMachineSpec,
    UnsupportedTargetError,
    normalize_target_arch,
    normalize_target_device,
    normalize_target_os,
    select_target_artifact,
)

_DIGEST_RE = re.compile(r"^sha256:[0-9a-f]{64}$")
_TAG_RE = re.compile(r"^[a-zA-Z0-9_][a-zA-Z0-9._-]{0,127}$")
_REPO_RE = re.compile(
    r"^[a-z0-9]+(?:[._-][a-z0-9]+)*(?:/[a-z0-9]+(?:[._-][a-z0-9]+)*)*$"
)
_WWW_AUTH_PARAM_RE = re.compile(r'([a-zA-Z0-9_-]+)="([^"]*)"')
_OCI_MANIFEST_ACCEPT = ", ".join(
    (
        "application/vnd.oci.image.index.v1+json",
        "application/vnd.docker.distribution.manifest.list.v2+json",
        "application/vnd.oci.image.manifest.v1+json",
        "application/vnd.docker.distribution.manifest.v2+json",
    )
)
_LOOPBACK_HOSTS = frozenset({"127.0.0.1", "localhost", "::1"})


class ImageResolveError(ValueError):
    """Raised when an OCI image reference cannot be parsed, allowed, or resolved."""


class TargetUnsupportedImageError(ImageResolveError):
    """Structured error raised when no published artifact supports the target machine."""

    error_code = "plugin_target_unsupported"

    def __init__(
        self,
        message: str,
        *,
        plugin_id: str | None = None,
        target: Mapping[str, Any] | TargetMachineSpec | None = None,
        supported_targets: Sequence[Mapping[str, Any]] = (),
        reason: str = "unsupported_target",
    ) -> None:
        super().__init__(message)
        self.plugin_id = plugin_id
        self.target = (
            target.to_dict()
            if isinstance(target, TargetMachineSpec)
            else (dict(target) if isinstance(target, Mapping) else {})
        )
        self.supported_targets = [dict(item) for item in supported_targets]
        self.reason = reason

    def to_detail(self) -> dict[str, Any]:
        return {
            "error_code": self.error_code,
            "plugin_id": self.plugin_id,
            "reason": self.reason,
            "target": dict(self.target),
            "supported_targets": list(self.supported_targets),
            "message": str(self),
        }


@dataclass(frozen=True)
class ParsedOciReference:
    registry_host: str
    repository: str
    tag: str | None
    digest: str | None
    reference: str


def _host_without_port(host_port: str) -> str:
    cleaned = host_port.strip().lower()
    if cleaned.startswith("["):
        end = cleaned.find("]")
        return cleaned[1:end] if end != -1 else cleaned
    if cleaned.count(":") == 1:
        return cleaned.split(":", 1)[0]
    return cleaned


def _is_private_or_loopback_host(host_port: str) -> bool:
    host = _host_without_port(host_port)
    if host in _LOOPBACK_HOSTS or host.endswith(".local") or host.endswith(".internal"):
        return True
    try:
        addr = ipaddress.ip_address(host)
    except ValueError:
        return False
    return addr.is_private or addr.is_loopback


def _is_loopback_host(host_port: str | None) -> bool:
    if not host_port:
        return True
    host = _host_without_port(host_port)
    if host in _LOOPBACK_HOSTS:
        return True
    try:
        return ipaddress.ip_address(host).is_loopback
    except ValueError:
        return False


def parse_oci_image_reference(
    image_ref: str, *, allowed_image_hosts: Sequence[str]
) -> ParsedOciReference:
    """Parse tag-based or digest-pinned OCI image reference and verify registry allowlist."""
    cleaned = image_ref.strip()
    if not cleaned or any(ch.isspace() for ch in cleaned):
        raise ImageResolveError("镜像地址不能为空且不能包含空白字符")

    digest: str | None = None
    name_and_tag = cleaned
    if "@" in cleaned:
        name_and_tag, raw_digest = cleaned.split("@", 1)
        if not _DIGEST_RE.fullmatch(raw_digest):
            raise ImageResolveError("镜像摘要必须为 @sha256:<64位小写十六进制>")
        digest = raw_digest

    first, sep, rest = name_and_tag.partition("/")
    if sep and ("." in first or ":" in first or first == "localhost"):
        registry_host = first.lower()
        repo_and_tag = rest
    else:
        registry_host = "docker.io"
        repo_and_tag = name_and_tag

    tag: str | None = None
    if ":" in repo_and_tag:
        repo_part, raw_tag = repo_and_tag.rsplit(":", 1)
        if not _TAG_RE.fullmatch(raw_tag):
            raise ImageResolveError(f"无效的镜像标签: {raw_tag!r}")
        tag = raw_tag
        repository = repo_part
    else:
        repository = repo_and_tag

    if not repository or not _REPO_RE.fullmatch(repository):
        raise ImageResolveError(f"无效的镜像仓库路径: {repository!r}")
    if registry_host == "docker.io" and "/" not in repository:
        repository = f"library/{repository}"

    normalized_allowed = {
        item.strip().lower()
        for item in allowed_image_hosts
        if isinstance(item, str) and item.strip()
    }
    if not normalized_allowed or registry_host not in normalized_allowed:
        raise ImageResolveError(
            f"镜像仓库主机 {registry_host!r} 不在目标部署节点的允许镜像源白名单内"
        )

    reference = digest or tag or "latest"
    return ParsedOciReference(
        registry_host=registry_host,
        repository=repository,
        tag=tag or ("latest" if digest is None else None),
        digest=digest,
        reference=reference,
    )


def extract_plugin_metadata_from_labels(
    labels: Mapping[str, Any] | None,
) -> dict[str, Any]:
    """Extract normalized plugin manifest fields from OCI image labels."""
    if not isinstance(labels, Mapping):
        return {
            "plugin_id": None,
            "version": None,
            "display_name": None,
            "device": None,
            "memory_mb": None,
            "gpu_memory_mb": None,
            "models": [],
            "has_prepare_assets": False,
            "has_qualification": False,
            "asset_manifest_sha256": None,
        }

    manifest: Mapping[str, Any] = {}
    raw_manifest = labels.get("io.yoao.plugin.manifest")
    if isinstance(raw_manifest, str) and raw_manifest.strip():
        try:
            parsed = json.loads(raw_manifest)
            if isinstance(parsed, Mapping):
                manifest = parsed
        except json.JSONDecodeError:
            manifest = {}

    runtime = (
        manifest.get("runtime") if isinstance(manifest.get("runtime"), Mapping) else {}
    )
    resource = (
        manifest.get("resource")
        if isinstance(manifest.get("resource"), Mapping)
        else {}
    )
    resources = (
        manifest.get("resources")
        if isinstance(manifest.get("resources"), Mapping)
        else {}
    )
    extension = (
        manifest.get("extension")
        if isinstance(manifest.get("extension"), Mapping)
        else {}
    )
    compute = (
        extension.get("compute")
        if isinstance(extension.get("compute"), Mapping)
        else {}
    )
    assets = (
        manifest.get("assets") if isinstance(manifest.get("assets"), Mapping) else {}
    )
    capabilities = (
        manifest.get("capabilities")
        if isinstance(manifest.get("capabilities"), Mapping)
        else {}
    )

    plugin_id = manifest.get("plugin_id") or manifest.get("id")
    version = manifest.get("version")
    display_name = manifest.get("display_name") or manifest.get("name")
    device = (
        compute.get("device")
        or resource.get("device")
        or runtime.get("device")
        or resources.get("device")
        or manifest.get("device")
    )

    def _int_or_none(value: Any) -> int | None:
        if isinstance(value, bool):
            return None
        if isinstance(value, int):
            return value
        if isinstance(value, float):
            return int(value)
        return None

    memory_mb = _int_or_none(
        resource.get("memory_mb")
        or resources.get("memory_mb")
        or runtime.get("memory_mb")
        or manifest.get("memory_mb")
    )
    gpu_memory_mb = _int_or_none(
        compute.get("gpu_memory_mb")
        or compute.get("vram_mb")
        or resource.get("gpu_memory_mb")
        or resources.get("gpu_memory_mb")
        or resources.get("vram_mb")
        or runtime.get("gpu_memory_mb")
        or runtime.get("vram_mb")
        or manifest.get("gpu_memory_mb")
    )

    raw_models = (
        extension.get("models")
        or manifest.get("models")
        or capabilities.get("models")
        or []
    )
    models: list[str] = []
    if isinstance(raw_models, list):
        for item in raw_models[:32]:
            if isinstance(item, str) and item.strip():
                models.append(item.strip())
            elif isinstance(item, Mapping):
                model_label = item.get("id") or item.get("name") or item.get("model_id")
                if isinstance(model_label, str) and model_label.strip():
                    models.append(model_label.strip())

    raw_caps = (
        manifest.get("capabilities")
        if isinstance(manifest.get("capabilities"), list)
        else (
            extension.get("capabilities")
            if isinstance(extension.get("capabilities"), list)
            else []
        )
    )
    permissions = [
        str(item).strip()
        for item in raw_caps[:32]
        if isinstance(item, str) and item.strip()
    ]

    asset_sha = (
        extension.get("asset_manifest_sha256")
        or assets.get("manifest_sha256")
        or labels.get("io.yoao.plugin.asset-manifest-sha256")
    )
    return {
        "plugin_id": str(plugin_id).strip()
        if isinstance(plugin_id, str) and plugin_id.strip()
        else None,
        "version": str(version).strip()
        if isinstance(version, str) and version.strip()
        else None,
        "display_name": str(display_name).strip()
        if isinstance(display_name, str) and display_name.strip()
        else None,
        "device": str(device).strip().lower()
        if isinstance(device, str) and device.strip()
        else None,
        "memory_mb": memory_mb,
        "gpu_memory_mb": gpu_memory_mb,
        "models": models,
        "permissions": permissions,
        "has_prepare_assets": bool(labels.get("io.yoao.plugin.prepare-assets-command")),
        "has_qualification": bool(labels.get("io.yoao.plugin.qualification-command")),
        "asset_manifest_sha256": str(asset_sha).strip()
        if isinstance(asset_sha, str) and asset_sha.strip()
        else None,
    }


def _registry_api_host(registry_host: str) -> str:
    if registry_host == "docker.io":
        return "registry-1.docker.io"
    return registry_host


async def _fetch_bearer_token(
    client: httpx.AsyncClient, www_authenticate: str
) -> str | None:
    if not www_authenticate.lower().startswith("bearer "):
        return None
    params = dict(_WWW_AUTH_PARAM_RE.findall(www_authenticate))
    realm = params.get("realm")
    if not realm:
        return None
    query: dict[str, str] = {}
    if params.get("service"):
        query["service"] = params["service"]
    if params.get("scope"):
        query["scope"] = params["scope"]
    response = await client.get(realm, params=query)
    if response.status_code != 200:
        return None
    body = response.json()
    token = body.get("token") or body.get("access_token")
    return str(token) if isinstance(token, str) and token else None


async def _registry_get(
    client: httpx.AsyncClient,
    url: str,
    *,
    headers: Mapping[str, str],
    auth_token: str | None,
) -> tuple[httpx.Response, str | None]:
    req_headers = dict(headers)
    if auth_token:
        req_headers["Authorization"] = f"Bearer {auth_token}"
    response = await client.get(url, headers=req_headers)
    if response.status_code == 401 and response.headers.get("www-authenticate"):
        new_token = await _fetch_bearer_token(
            client, response.headers["www-authenticate"]
        )
        if new_token:
            req_headers["Authorization"] = f"Bearer {new_token}"
            response = await client.get(url, headers=req_headers)
            return response, new_token
    return response, auth_token


def _list_manifest_platforms(
    manifests: Sequence[Mapping[str, Any]],
) -> list[dict[str, str]]:
    platforms: list[dict[str, str]] = []
    seen: set[tuple[str, str]] = set()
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
        raw_os = str(platform.get("os") or "").strip().lower()
        raw_arch = str(platform.get("architecture") or "").strip().lower()
        if not raw_os or not raw_arch or raw_os == "unknown" or raw_arch == "unknown":
            continue
        norm_os = normalize_target_os(raw_os)
        norm_arch = normalize_target_arch(raw_arch)
        key = (norm_os, norm_arch)
        if key not in seen:
            seen.add(key)
            platforms.append({"os": norm_os, "arch": norm_arch})
    return platforms


def _pick_child_manifest_digest(
    manifests: Sequence[Mapping[str, Any]],
    *,
    target_os: str = "linux",
    target_arch: str = "amd64",
) -> str | None:
    wanted_os = normalize_target_os(target_os)
    wanted_arch = normalize_target_arch(target_arch)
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
        item_os = normalize_target_os(str(platform.get("os") or ""))
        item_arch = normalize_target_arch(str(platform.get("architecture") or ""))
        digest = item.get("digest")
        if (
            item_os == wanted_os
            and item_arch == wanted_arch
            and isinstance(digest, str)
            and _DIGEST_RE.fullmatch(digest.strip())
        ):
            return digest.strip()
    return None


def _match_cached_image(
    parsed: ParsedOciReference,
    cached_images: Sequence[Mapping[str, Any]],
    *,
    target_os: str = "linux",
    target_arch: str | None = None,
    target_device: str | None = None,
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
    wanted_os = normalize_target_os(target_os)
    wanted_arch = normalize_target_arch(target_arch) if target_arch else None
    wanted_device = normalize_target_device(target_device) if target_device else None
    for item in cached_images:
        if not isinstance(item, Mapping):
            continue
        matched = (
            expected_digest_ref and item.get("image") == expected_digest_ref
        ) or (expected_tag and item.get("repo_tag") == expected_tag)
        if not matched:
            continue
        raw_os = item.get("os") or item.get("target_os")
        if isinstance(raw_os, str) and raw_os.strip():
            cached_os = normalize_target_os(raw_os)
            if cached_os != wanted_os:
                raise TargetUnsupportedImageError(
                    f"缓存镜像操作系统为 {cached_os}，与目标机操作系统 {wanted_os} 不匹配。",
                    target={
                        "os": wanted_os,
                        "arch": wanted_arch or "amd64",
                        "device": wanted_device or "cpu",
                    },
                    supported_targets=[
                        {
                            "os": cached_os,
                            "arch": str(
                                item.get("architecture")
                                or item.get("target_arch")
                                or "amd64"
                            ),
                        }
                    ],
                    reason="unsupported_os",
                )
        raw_arch = item.get("architecture") or item.get("target_arch")
        if wanted_arch and isinstance(raw_arch, str) and raw_arch.strip():
            cached_arch = normalize_target_arch(raw_arch)
            if cached_arch != "unknown" and cached_arch != wanted_arch:
                raise TargetUnsupportedImageError(
                    f"缓存镜像架构为 {cached_arch}，与目标机架构 {wanted_arch} 不匹配。",
                    target={
                        "os": wanted_os,
                        "arch": wanted_arch,
                        "device": wanted_device or "cpu",
                    },
                    supported_targets=[{"os": wanted_os, "arch": cached_arch}],
                    reason="unsupported_arch",
                )
        raw_dev = item.get("device")
        if wanted_device and isinstance(raw_dev, str) and raw_dev.strip():
            cached_dev = normalize_target_device(raw_dev)
            if (
                cached_dev in {"cpu", "cuda", "mps", "rocm"}
                and cached_dev != wanted_device
            ):
                raise TargetUnsupportedImageError(
                    f"缓存镜像运行设备为 {cached_dev}，与目标机设备 {wanted_device} 不匹配。",
                    target={
                        "os": wanted_os,
                        "arch": wanted_arch or "amd64",
                        "device": wanted_device,
                    },
                    supported_targets=[
                        {
                            "os": wanted_os,
                            "arch": wanted_arch or "amd64",
                            "device": cached_dev,
                        }
                    ],
                    reason="unsupported_device",
                )
        return dict(item)
    return None


async def resolve_oci_image_reference(
    image_ref: str,
    *,
    allowed_image_hosts: Sequence[str],
    cached_images: Sequence[Mapping[str, Any]] = (),
    target_os: str = "linux",
    target_arch: str | None = None,
    target_device: str | None = None,
    timeout_seconds: float = 12.0,
    http_client: httpx.AsyncClient | None = None,
) -> dict[str, Any]:
    """Resolve an OCI image tag or digest strictly for target (os, arch, device) to @sha256."""
    parsed = parse_oci_image_reference(
        image_ref, allowed_image_hosts=allowed_image_hosts
    )
    effective_os = normalize_target_os(target_os)
    effective_arch = normalize_target_arch(target_arch) if target_arch else "amd64"
    effective_device = normalize_target_device(target_device) if target_device else None
    api_host = _registry_api_host(parsed.registry_host)
    private_registry = _is_private_or_loopback_host(parsed.registry_host)
    schemes = ("http", "https") if private_registry else ("https",)

    async def _query(client: httpx.AsyncClient) -> dict[str, Any]:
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

            supported_platforms: list[dict[str, str]] = []
            if isinstance(manifest_doc.get("manifests"), list):
                supported_platforms = _list_manifest_platforms(
                    manifest_doc["manifests"]
                )
                child_digest = _pick_child_manifest_digest(
                    manifest_doc["manifests"],
                    target_os=effective_os,
                    target_arch=effective_arch,
                )
                if child_digest is None:
                    avail_str = (
                        "、".join(f"{p['os']}/{p['arch']}" for p in supported_platforms)
                        or "无"
                    )
                    raise TargetUnsupportedImageError(
                        f"镜像 {parsed.registry_host}/{parsed.repository}:{parsed.reference} "
                        f"不支持目标机器平台 {effective_os}/{effective_arch}（已发布平台：{avail_str}）。",
                        target={
                            "os": effective_os,
                            "arch": effective_arch,
                            "device": effective_device or "cpu",
                            "execution_mode": "container",
                        },
                        supported_targets=[
                            {**p, "execution_mode": "container"}
                            for p in supported_platforms
                        ],
                        reason="unsupported_arch",
                    )
                child_resp, token = await _registry_get(
                    client,
                    f"{base}/manifests/{child_digest}",
                    headers={"Accept": _OCI_MANIFEST_ACCEPT},
                    auth_token=token,
                )
                if child_resp.status_code != 200:
                    raise ImageResolveError(
                        f"拉取目标架构 {effective_os}/{effective_arch} 子清单失败（HTTP {child_resp.status_code}）"
                    )
                try:
                    manifest_doc = child_resp.json()
                except ValueError as exc:
                    raise ImageResolveError(
                        f"子镜像清单 JSON 解析失败: {exc}"
                    ) from None
                resolved_digest = child_digest

            labels: Mapping[str, Any] = {}
            config_os: str | None = None
            config_arch: str | None = None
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
                        raw_cfg_os = config_doc.get("os")
                        if isinstance(raw_cfg_os, str) and raw_cfg_os.strip():
                            config_os = normalize_target_os(raw_cfg_os)
                            if config_os != effective_os:
                                raise TargetUnsupportedImageError(
                                    f"镜像操作系统为 {raw_cfg_os!r}，与目标机 {effective_os!r} 不匹配。",
                                    target={
                                        "os": effective_os,
                                        "arch": effective_arch,
                                        "device": effective_device or "cpu",
                                        "execution_mode": "container",
                                    },
                                    supported_targets=[
                                        {
                                            "os": config_os,
                                            "arch": normalize_target_arch(
                                                str(
                                                    config_doc.get("architecture")
                                                    or effective_arch
                                                )
                                            ),
                                            "execution_mode": "container",
                                        }
                                    ],
                                    reason="unsupported_os",
                                )
                        raw_cfg_arch = config_doc.get("architecture")
                        if isinstance(raw_cfg_arch, str) and raw_cfg_arch.strip():
                            config_arch = normalize_target_arch(raw_cfg_arch)
                            if (
                                target_arch is not None
                                and config_arch != "unknown"
                                and config_arch != effective_arch
                            ):
                                raise TargetUnsupportedImageError(
                                    f"镜像实际架构为 {raw_cfg_arch!r}，与目标机架构 {effective_arch!r} 不匹配。",
                                    target={
                                        "os": effective_os,
                                        "arch": effective_arch,
                                        "device": effective_device or "cpu",
                                        "execution_mode": "container",
                                    },
                                    supported_targets=[
                                        {
                                            "os": config_os or effective_os,
                                            "arch": config_arch,
                                            "execution_mode": "container",
                                        }
                                    ],
                                    reason="unsupported_arch",
                                )
                        cfg = config_doc.get("config")
                        if isinstance(cfg, Mapping) and isinstance(
                            cfg.get("Labels"), Mapping
                        ):
                            labels = cfg["Labels"]

            meta = extract_plugin_metadata_from_labels(labels)
            img_device = meta.get("device")
            if (
                effective_device is not None
                and isinstance(img_device, str)
                and img_device in {"cpu", "cuda", "mps", "rocm"}
                and img_device != effective_device
            ):
                raise TargetUnsupportedImageError(
                    f"镜像声明运行设备为 {img_device}，与目标机设备 {effective_device} 不匹配。",
                    plugin_id=meta.get("plugin_id"),
                    target={
                        "os": effective_os,
                        "arch": effective_arch,
                        "device": effective_device,
                        "execution_mode": "container",
                    },
                    supported_targets=[
                        {
                            "os": config_os or effective_os,
                            "arch": config_arch or effective_arch,
                            "device": img_device,
                            "execution_mode": "container",
                        }
                    ],
                    reason="unsupported_device",
                )
            return {
                "resolved_image": f"{parsed.registry_host}/{parsed.repository}@{resolved_digest}",
                "digest": resolved_digest,
                "registry_host": parsed.registry_host,
                "repository": parsed.repository,
                "tag": parsed.tag,
                "target_os": config_os or effective_os,
                "target_arch": config_arch or effective_arch,
                "verified_architecture": config_arch or effective_arch,
                "supported_targets": supported_platforms
                or [
                    {
                        "os": config_os or effective_os,
                        "arch": config_arch or effective_arch,
                    }
                ],
                "source": "registry",
                "labels": dict(labels),
                **meta,
            }

        cached = _match_cached_image(
            parsed,
            cached_images,
            target_os=effective_os,
            target_arch=target_arch,
            target_device=effective_device,
        )
        if cached is not None:
            return {
                "resolved_image": cached["image"],
                "digest": cached["digest"],
                "registry_host": cached["registry_host"],
                "repository": cached["repository"],
                "tag": cached.get("tag") or parsed.tag,
                "target_os": effective_os,
                "target_arch": effective_arch,
                "verified_architecture": effective_arch,
                "supported_targets": [{"os": effective_os, "arch": effective_arch}],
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
            }

        raise ImageResolveError(
            last_error or f"无法连接到镜像仓库 {parsed.registry_host} 解析镜像摘要"
        )

    if http_client is not None:
        return await _query(http_client)

    async with httpx.AsyncClient(
        timeout=timeout_seconds,
        follow_redirects=True,
        trust_env=not private_registry,
    ) as client:
        return await _query(client)


async def resolve_plugin_target_artifact(
    *,
    plugin_id: str,
    target: TargetMachineSpec,
    image_ref: str | None = None,
    allowed_image_hosts: Sequence[str] = (),
    cached_images: Sequence[Mapping[str, Any]] = (),
    catalog_item: Any = None,
    catalog_cache_dir: Any = None,
    http_client: httpx.AsyncClient | None = None,
) -> dict[str, Any]:
    """Single target-machine artifact resolver shared by local, SSH, offline, and update flows."""
    from pathlib import Path
    from app.services.plugin_catalog_sync import get_official_catalog_item

    norm_target = target.normalized()
    item = catalog_item
    if item is None:
        item = get_official_catalog_item(
            plugin_id,
            catalog_cache_dir=(
                Path(catalog_cache_dir) if catalog_cache_dir is not None else None
            ),
        )

    raw_targets: list[dict[str, Any]] = []
    item_weights: list[dict[str, Any]] = []
    item_version: str | None = None
    item_license: str = "Apache-2.0"
    item_repo_path: str | None = None
    item_entrypoint: list[str] | None = None
    item_lockfile: str | None = None
    item_lockfile_sha256: str | None = None
    item_python_version: str | None = None
    item_artifact: str | None = None

    if item is not None:
        dump = (
            item.model_dump(mode="json") if hasattr(item, "model_dump") else dict(item)
        )
        raw_targets = list(dump.get("target_artifacts") or [])
        item_weights = list(dump.get("weights") or [])
        item_version = dump.get("version")
        item_license = str(dump.get("license") or "Apache-2.0")
        item_repo_path = dump.get("repo_path")
        item_entrypoint = dump.get("entrypoint")
        item_lockfile = dump.get("lockfile")
        item_lockfile_sha256 = dump.get("lockfile_sha256")
        item_python_version = dump.get("python_version")
        item_artifact = dump.get("artifact")

    selected_spec: TargetArtifactSpec | None = None
    supported_targets: list[dict[str, Any]] = []
    if raw_targets:
        try:
            selected_spec = select_target_artifact(
                raw_targets, norm_target, plugin_id=plugin_id
            )
        except UnsupportedTargetError as exc:
            raise TargetUnsupportedImageError(
                str(exc),
                plugin_id=plugin_id,
                target=exc.target,
                supported_targets=exc.supported_targets,
                reason=exc.reason,
            ) from None
        supported_targets = [
            TargetArtifactSpec.from_mapping(entry).summary_dict()
            for entry in raw_targets
        ]

    effective_mode = norm_target.execution_mode or (
        selected_spec.execution_mode if selected_spec is not None else "container"
    )
    effective_image = (
        image_ref.strip()
        if isinstance(image_ref, str) and image_ref.strip()
        else (
            selected_spec.artifact
            if selected_spec is not None and selected_spec.artifact
            else item_artifact
        )
    )
    effective_weights = (
        [w.to_dict() for w in selected_spec.weights]
        if selected_spec is not None and selected_spec.weights
        else item_weights
    )
    effective_entrypoint = (
        list(selected_spec.entrypoint)
        if selected_spec is not None and selected_spec.entrypoint
        else item_entrypoint
    )
    effective_lockfile = (
        selected_spec.lockfile
        if selected_spec is not None and selected_spec.lockfile
        else item_lockfile
    )
    effective_lockfile_sha256 = (
        selected_spec.lockfile_sha256
        if selected_spec is not None and selected_spec.lockfile_sha256
        else item_lockfile_sha256
    )
    effective_python_version = (
        selected_spec.python_version
        if selected_spec is not None and selected_spec.python_version
        else item_python_version
    )

    resolved_oci: dict[str, Any] | None = None
    if effective_mode == "container" and effective_image:
        if (
            "@sha256:" in effective_image
            and not allowed_image_hosts
            and http_client is None
        ):
            resolved_oci = {
                "resolved_image": effective_image,
                "digest": "sha256:" + effective_image.split("@sha256:", 1)[1],
                "target_os": norm_target.os,
                "target_arch": norm_target.arch,
                "verified_architecture": norm_target.arch,
                "source": "pinned",
            }
        elif allowed_image_hosts:
            resolved_oci = await resolve_oci_image_reference(
                effective_image,
                allowed_image_hosts=allowed_image_hosts,
                cached_images=cached_images,
                target_os=norm_target.os,
                target_arch=norm_target.arch,
                target_device=norm_target.device,
                http_client=http_client,
            )

    return {
        "plugin_id": plugin_id,
        "version": (resolved_oci or {}).get("version") or item_version,
        "license": item_license,
        "repo_path": item_repo_path,
        "target": norm_target.to_dict(),
        "execution_mode": effective_mode,
        "supported_targets": supported_targets
        or (resolved_oci or {}).get("supported_targets")
        or [norm_target.to_dict()],
        "resolved_image": (
            resolved_oci["resolved_image"]
            if resolved_oci is not None
            else (effective_image if effective_mode == "container" else None)
        ),
        "digest": (resolved_oci or {}).get("digest"),
        "package_url": selected_spec.package_url if selected_spec is not None else None,
        "package_sha256": (
            selected_spec.package_sha256 if selected_spec is not None else None
        ),
        "lockfile": effective_lockfile,
        "lockfile_sha256": effective_lockfile_sha256,
        "python_version": effective_python_version,
        "entrypoint": effective_entrypoint,
        "weights": effective_weights,
        "oci_resolution": resolved_oci,
    }


async def collect_active_registry_ports_by_host(
    db: AsyncSession,
) -> dict[str, set[int]]:
    """Return non-retired ML backend registry ports grouped by lowercase hostname."""
    rows = await InferenceTopologyData(db).registry_catalog()
    by_host: dict[str, set[int]] = {}
    for row in rows:
        extra = row.extra_params if isinstance(row.extra_params, Mapping) else {}
        plugin_meta = (
            extra.get("plugin") if isinstance(extra.get("plugin"), Mapping) else {}
        )
        if plugin_meta.get("status") == "retired":
            continue
        raw_url = row.url
        if not isinstance(raw_url, str) or not raw_url.strip():
            continue
        parsed = urlparse(raw_url.strip())
        host = (parsed.hostname or "").strip().lower()
        port = parsed.port
        if not host or port is None:
            continue
        by_host.setdefault(host, set()).add(int(port))
    return by_host


def node_active_db_ports(
    node: Mapping[str, Any], active_ports_by_host: Mapping[str, set[int]]
) -> list[int]:
    """Match active/prepared DB registry ports against a deployer node endpoint host."""
    endpoint_host = node.get("endpoint_host")
    candidates: set[str] = set()
    if isinstance(endpoint_host, str) and endpoint_host.strip():
        candidates.add(_host_without_port(endpoint_host))
    if not candidates or _is_loopback_host(endpoint_host):
        candidates.update(_LOOPBACK_HOSTS)
    ports: set[int] = set()
    for host in candidates:
        ports.update(active_ports_by_host.get(host, set()))
    return sorted(ports)


def _merge_ssh_target_platform(
    item: Mapping[str, Any],
    platform_store: NodeTargetPlatformStore | None,
) -> dict[str, Any]:
    merged = dict(item)
    inst_id = merged.get("installation_id")
    if platform_store is not None and isinstance(inst_id, str) and inst_id.strip():
        plat = platform_store.read_ssh_target_platform(inst_id.strip())
        if plat:
            if not merged.get("host_os") and plat.get("host_os"):
                merged["host_os"] = plat["host_os"]
            if not merged.get("host_arch") and plat.get("host_arch"):
                merged["host_arch"] = plat["host_arch"]
            if not merged.get("python_version") and plat.get("python_version"):
                merged["python_version"] = plat["python_version"]
    return merged


def enrich_deployer_status_with_db_ports(
    status_payload: dict[str, Any],
    active_ports_by_host: Mapping[str, set[int]],
    *,
    platform_store_dir: Any = None,
) -> dict[str, Any]:
    """Merge active DB endpoint ports and node target platform facts into deployer status."""
    enriched = dict(status_payload)
    platform_store = (
        NodeTargetPlatformStore(platform_store_dir)
        if platform_store_dir is not None
        else None
    )
    nodes: list[dict[str, Any]] = []
    for raw_node in status_payload.get("nodes") or []:
        node = dict(raw_node)
        if platform_store is not None and node.get("deployment"):
            plat = platform_store.read(str(node["deployment"]))
            if plat:
                node.setdefault("host_os", plat.get("host_os"))
                node.setdefault("host_arch", plat.get("host_arch"))
                node.setdefault("python_version", plat.get("python_version"))
        if isinstance(node.get("ssh_targets"), list):
            node["ssh_targets"] = [
                _merge_ssh_target_platform(item, platform_store)
                for item in node["ssh_targets"]
                if isinstance(item, Mapping)
            ]
        allowed = [int(p) for p in node.get("allowed_ports") or []]
        runner_occupied = {int(p) for p in node.get("occupied_ports") or []}
        db_occupied = set(node_active_db_ports(node, active_ports_by_host))
        combined_occupied = sorted((runner_occupied | db_occupied) & set(allowed))
        free = [p for p in allowed if p not in combined_occupied]
        node["occupied_ports"] = combined_occupied
        node["free_ports"] = free
        nodes.append(node)
    enriched["nodes"] = nodes
    if isinstance(enriched.get("ssh_targets"), list):
        enriched["ssh_targets"] = [
            _merge_ssh_target_platform(item, platform_store)
            for item in enriched["ssh_targets"]
            if isinstance(item, Mapping)
        ]
    return enriched


class NodeTargetPlatformStore:
    """Atomic JSON sidecar persisting each deployer node and SSH target's (host_os, host_arch, python_version)."""

    def __init__(self, base_dir: Any) -> None:
        from pathlib import Path

        self.directory = Path(base_dir) / "node-platforms"

    def _path(self, deployment: str) -> Any:
        safe = "".join(c for c in deployment if c.isalnum() or c in "-_.")
        if not safe or safe in {".", ".."}:
            raise ValueError(f"invalid deployment: {deployment!r}")
        return self.directory / f"{safe}.json"

    def _ssh_path(self, installation_id: str) -> Any:
        safe = "".join(c for c in installation_id if c.isalnum() or c in "-_.")
        if not safe or safe in {".", ".."}:
            raise ValueError(f"invalid installation_id: {installation_id!r}")
        return self.directory / f"ssh-{safe}.json"

    def _atomic_write_json(self, target: Any, payload: Mapping[str, Any]) -> None:
        import os
        import tempfile

        self.directory.mkdir(parents=True, exist_ok=True)
        fd, tmp = tempfile.mkstemp(dir=self.directory, prefix=".node-plat-")
        try:
            with os.fdopen(fd, "w", encoding="utf-8") as handle:
                json.dump(dict(payload), handle, indent=2, ensure_ascii=False)
                handle.flush()
                os.fsync(handle.fileno())
            os.chmod(tmp, 0o600)
            os.replace(tmp, target)
        finally:
            try:
                os.unlink(tmp)
            except OSError:
                pass

    def write(
        self,
        deployment: str,
        *,
        host_os: str | None = None,
        host_arch: str | None = None,
        python_version: str | None = None,
    ) -> dict[str, Any]:
        if not any((host_os, host_arch, python_version)):
            return {}
        target = self._path(deployment)
        payload = {
            "deployment": deployment,
            "host_os": normalize_target_os(host_os) if host_os else None,
            "host_arch": normalize_target_arch(host_arch) if host_arch else None,
            "python_version": python_version.strip()
            if isinstance(python_version, str) and python_version.strip()
            else None,
        }
        self._atomic_write_json(target, payload)
        return payload

    def read(self, deployment: str) -> dict[str, Any]:
        try:
            target = self._path(deployment)
        except ValueError:
            return {}
        if not target.is_file():
            return {}
        try:
            raw = json.loads(target.read_text(encoding="utf-8"))
        except (OSError, ValueError):
            return {}
        return dict(raw) if isinstance(raw, Mapping) else {}

    def write_ssh_target_platform(
        self,
        installation_id: str,
        *,
        host_os: str | None = None,
        host_arch: str | None = None,
        python_version: str | None = None,
    ) -> dict[str, Any]:
        if not any((host_os, host_arch, python_version)):
            return {}
        target = self._ssh_path(installation_id)
        payload = {
            "installation_id": installation_id,
            "host_os": normalize_target_os(host_os) if host_os else None,
            "host_arch": normalize_target_arch(host_arch) if host_arch else None,
            "python_version": python_version.strip()
            if isinstance(python_version, str) and python_version.strip()
            else None,
        }
        self._atomic_write_json(target, payload)
        return payload

    def read_ssh_target_platform(self, installation_id: str) -> dict[str, Any]:
        try:
            target = self._ssh_path(installation_id)
        except ValueError:
            return {}
        if not target.is_file():
            return {}
        try:
            raw = json.loads(target.read_text(encoding="utf-8"))
        except (OSError, ValueError):
            return {}
        return dict(raw) if isinstance(raw, Mapping) else {}


def attach_node_target_platform(
    node: Mapping[str, Any] | None, base_dir: Any
) -> dict[str, Any] | None:
    if node is None:
        return None
    merged = dict(node)
    dep = merged.get("deployment")
    if base_dir is not None and isinstance(dep, str) and dep.strip():
        plat = NodeTargetPlatformStore(base_dir).read(dep.strip())
        if plat:
            if not merged.get("host_os") and plat.get("host_os"):
                merged["host_os"] = plat["host_os"]
            if not merged.get("host_arch") and plat.get("host_arch"):
                merged["host_arch"] = plat["host_arch"]
            if not merged.get("python_version") and plat.get("python_version"):
                merged["python_version"] = plat["python_version"]
    return merged


def _host_matches_allowlist(host: str, entries: Sequence[str]) -> bool:
    normalized_host = _host_without_port(host)
    addr: ipaddress.IPv4Address | ipaddress.IPv6Address | None = None
    try:
        addr = ipaddress.ip_address(normalized_host)
    except ValueError:
        addr = None

    for entry in entries:
        cleaned = entry.strip().lower()
        if not cleaned:
            continue
        if cleaned == normalized_host:
            return True
        if addr is not None and "/" in cleaned:
            try:
                if addr in ipaddress.ip_network(cleaned, strict=False):
                    return True
            except ValueError:
                continue
        if cleaned.startswith(".") and (
            normalized_host == cleaned[1:] or normalized_host.endswith(cleaned)
        ):
            return True
    return False


def _insecure_registry_covers(host_port: str, configured: Sequence[str]) -> bool:
    target = host_port.strip().lower()
    target_host = _host_without_port(target)
    target_ip: ipaddress.IPv4Address | ipaddress.IPv6Address | None = None
    try:
        target_ip = ipaddress.ip_address(target_host)
    except ValueError:
        target_ip = None

    for item in configured:
        entry = item.strip().lower()
        if not entry:
            continue
        if entry == target or entry == target_host:
            return True
        if target_ip is not None and "/" in entry:
            try:
                if target_ip in ipaddress.ip_network(entry, strict=False):
                    return True
            except ValueError:
                continue
    return False


def _build_suggested_gpu_arbiter_json(
    node: Mapping[str, Any], missing_gpus: Sequence[Mapping[str, Any]]
) -> str | None:
    if not missing_gpus:
        return None
    try:
        current = json.loads(settings.gpu_arbiter_resources_json or "{}")
        if not isinstance(current, dict):
            current = {}
    except json.JSONDecodeError:
        current = {}
    merged = dict(current)
    deployment = str(node.get("deployment") or "remote-node")
    for slot in missing_gpus:
        resource_id = str(slot.get("gpu_resource_id") or "")
        if not resource_id:
            continue
        node_name = resource_id.split("/", 1)[0] if "/" in resource_id else deployment
        total_mb = int(slot.get("memory_mb") or 8192)
        allocatable_mb = max(1024, int(total_mb * 0.8))
        merged[resource_id] = {
            "node_id": node_name,
            "physical_device_token": slot.get("physical_gpu_uuid"),
            "allocatable_mb": allocatable_mb,
            "mode": "observe",
        }
    return json.dumps(merged, ensure_ascii=False, separators=(",", ":"))


async def inspect_node_readiness(
    db: AsyncSession, node: Mapping[str, Any]
) -> dict[str, Any]:
    """Run live readiness diagnostics for a registered deployer node."""
    deployment = str(node.get("deployment") or "")
    endpoint_host = (
        str(node.get("endpoint_host")).strip()
        if isinstance(node.get("endpoint_host"), str)
        and node.get("endpoint_host").strip()
        else None
    )
    transport = str(node.get("transport") or "local")
    online = bool(node.get("online", False))
    is_remote = transport == "http" and not _is_loopback_host(endpoint_host)

    active_ports_by_host = await collect_active_registry_ports_by_host(db)
    db_ports = node_active_db_ports(node, active_ports_by_host)
    allowed_ports = [int(p) for p in node.get("allowed_ports") or []]
    runner_occupied = {int(p) for p in node.get("occupied_ports") or []}
    combined_occupied = sorted((runner_occupied | set(db_ports)) & set(allowed_ports))
    free_ports = [p for p in allowed_ports if p not in combined_occupied]

    private_allowlist = await get_effective_plugin_allowlist(
        db, "inference_plugin_private_host_allowlist"
    )
    loopback_allowlist = await get_effective_plugin_allowlist(
        db, "inference_plugin_loopback_host_allowlist"
    )

    checks: list[dict[str, Any]] = []
    can_auto_onboard = False

    if not is_remote:
        checks.append(
            {
                "key": "endpoint_allowlist",
                "label": "平台私网出站白名单",
                "status": "ok",
                "message": "本机容器网络节点无需额外私网 IP 放行。",
                "remediation": None,
            }
        )
    elif endpoint_host and _host_matches_allowlist(endpoint_host, private_allowlist):
        checks.append(
            {
                "key": "endpoint_allowlist",
                "label": "平台私网出站白名单",
                "status": "ok",
                "message": f"远端节点 {endpoint_host} 已在 inference_plugin_private_host_allowlist 白名单中。",
                "remediation": None,
            }
        )
    elif endpoint_host:
        can_auto_onboard = True
        checks.append(
            {
                "key": "endpoint_allowlist",
                "label": "平台私网出站白名单",
                "status": "action_required",
                "message": f"远端节点 {endpoint_host} 尚未加入平台推理私网白名单，部署健康探活会被拦截。",
                "remediation": "点击「一键放行并接入」将节点地址自动写入平台白名单（立即生效，无需重启）。",
            }
        )
    else:
        checks.append(
            {
                "key": "endpoint_allowlist",
                "label": "平台私网出站白名单",
                "status": "warn",
                "message": "远端节点未上报 --endpoint-host，建议显式指定可达内网 IP。",
                "remediation": "在远端部署器启动参数中补充 --endpoint-host <节点内网IP>。",
            }
        )

    available_gpus = list(node.get("available_gpus") or [])
    registered_resources = settings.gpu_arbiter_resources
    missing_gpus: list[Mapping[str, Any]] = []
    for slot in available_gpus:
        gpu_id = str(slot.get("gpu_resource_id") or "")
        reg = registered_resources.get(gpu_id)
        if reg is None or (
            reg.physical_device_token
            and reg.physical_device_token != slot.get("physical_gpu_uuid")
        ):
            missing_gpus.append(slot)
    suggested_gpu_json = _build_suggested_gpu_arbiter_json(node, missing_gpus)
    if not available_gpus:
        checks.append(
            {
                "key": "gpu_arbiter",
                "label": "GPU Arbiter 显存账本",
                "status": "ok",
                "message": "该节点为纯 CPU 节点（未上报 GPU 槽位）。",
                "remediation": None,
            }
        )
    elif not missing_gpus:
        non_enforce_gpus = [
            str(slot.get("gpu_resource_id") or "")
            for slot in available_gpus
            if (
                registered_resources.get(str(slot.get("gpu_resource_id") or ""))
                is not None
                and registered_resources[
                    str(slot.get("gpu_resource_id") or "")
                ].mode.value
                != "enforce"
            )
        ]
        if (
            settings.gpu_arbiter_mode.value != "enforce"
            or not settings.gpu_arbiter_rollout_enabled
            or non_enforce_gpus
        ):
            checks.append(
                {
                    "key": "gpu_arbiter",
                    "label": "显存自动调度与准入",
                    "status": "action_required",
                    "message": (
                        f"全部 {len(available_gpus)} 张 GPU 已注册，但显存调度未处于「自动调度」模式"
                        "（当前为仅监控或未启用自动切换）；受管 GPU 插件部署后会拒绝无凭证推理请求（403 gpu_admission_denied）。"
                    ),
                    "remediation": (
                        "在 .env 与推理服务配置中设置 GPU_ARBITER_MODE=enforce、"
                        "GPU_ARBITER_ROLLOUT_ENABLED=true 并将对应显卡 mode 设为 enforce，随后重启推理服务与 API。"
                    ),
                }
            )
        else:
            checks.append(
                {
                    "key": "gpu_arbiter",
                    "label": "显存自动调度与准入",
                    "status": "ok",
                    "message": f"全部 {len(available_gpus)} 张 GPU 已注册且已开启显存自动调度。",
                    "remediation": None,
                }
            )
    else:
        missing_ids = ", ".join(
            str(slot.get("gpu_resource_id") or "") for slot in missing_gpus
        )
        checks.append(
            {
                "key": "gpu_arbiter",
                "label": "GPU Arbiter 显存账本",
                "status": "warn",
                "message": f"以下 GPU 槽位尚未注册到平台 GPU_ARBITER_RESOURCES_JSON: {missing_ids}",
                "remediation": "请将下方生成的 GPU_ARBITER_RESOURCES_JSON 合并更新至 API 与 inference 服务配置后刷新。",
            }
        )

    storage_host = (settings.ml_backend_storage_host or "").strip()
    if not is_remote:
        checks.append(
            {
                "key": "storage_host",
                "label": "跨主机图片存储可达性",
                "status": "ok",
                "message": "本机节点可直接通过本机/容器桥接访问对象存储。",
                "remediation": None,
            }
        )
    elif (
        not storage_host
        or _is_loopback_host(storage_host)
        or _host_without_port(storage_host) in {"172.17.0.1", "minio"}
    ):
        checks.append(
            {
                "key": "storage_host",
                "label": "跨主机图片存储可达性",
                "status": "warn",
                "message": f"当前 ML_BACKEND_STORAGE_HOST={storage_host or '(未设置)'}，远端容器可能无法拉取预签名图片。",
                "remediation": "建议在主控端配置 ML_BACKEND_STORAGE_HOST=<主控LAN_IP>:9000 并开放 9000 端口监听。",
            }
        )
    else:
        checks.append(
            {
                "key": "storage_host",
                "label": "跨主机图片存储可达性",
                "status": "ok",
                "message": f"已配置跨主机媒体访问地址 {storage_host}。",
                "remediation": None,
            }
        )

    private_image_hosts = [
        host
        for host in (node.get("allowed_image_hosts") or [])
        if isinstance(host, str) and _is_private_or_loopback_host(host)
    ]
    insecure_registries = [
        str(x) for x in (node.get("docker_insecure_registries") or []) if str(x).strip()
    ]
    missing_insecure = [
        host
        for host in private_image_hosts
        if not _insecure_registry_covers(host, insecure_registries)
    ]
    if not private_image_hosts:
        checks.append(
            {
                "key": "docker_registry",
                "label": "私有镜像仓库配置",
                "status": "ok",
                "message": "当前节点仅使用 HTTPS 镜像仓库。",
                "remediation": None,
            }
        )
    elif not insecure_registries:
        checks.append(
            {
                "key": "docker_registry",
                "label": "私有镜像仓库配置",
                "status": "warn",
                "message": "节点尚未上报 Docker insecure-registries 信息，请确认已升级部署器版本。",
                "remediation": f"确认节点 /etc/docker/daemon.json 的 insecure-registries 包含 {', '.join(private_image_hosts)}。",
            }
        )
    elif not missing_insecure:
        checks.append(
            {
                "key": "docker_registry",
                "label": "私有镜像仓库配置",
                "status": "ok",
                "message": f"Docker 已信任内网镜像仓库：{', '.join(private_image_hosts)}。",
                "remediation": None,
            }
        )
    else:
        checks.append(
            {
                "key": "docker_registry",
                "label": "私有镜像仓库配置",
                "status": "warn",
                "message": f"目标节点 Docker 尚未信任私网 HTTP 镜像仓库：{', '.join(missing_insecure)}。",
                "remediation": f'在目标节点 /etc/docker/daemon.json 中添加 "insecure-registries": {json.dumps(sorted(set(insecure_registries) | set(missing_insecure)))} 并重启 docker。',
            }
        )

    if not online:
        checks.append(
            {
                "key": "ports",
                "label": "节点在线与端口池",
                "status": "action_required",
                "message": "部署节点当前离线或心跳已超时。",
                "remediation": "请检查目标宿主机部署器服务状态与网络连通性。",
            }
        )
    elif not free_ports:
        checks.append(
            {
                "key": "ports",
                "label": "节点在线与端口池",
                "status": "action_required",
                "message": f"允许的 {len(allowed_ports)} 个端口已全部占用（{combined_occupied}）。",
                "remediation": "请释放闲置实例或扩展节点 --allowed-ports 端口范围。",
            }
        )
    else:
        checks.append(
            {
                "key": "ports",
                "label": "节点在线与端口池",
                "status": "ok",
                "message": f"节点在线；可用端口 {len(free_ports)}/{len(allowed_ports)}（已占用 {len(combined_occupied)} 个）。",
                "remediation": None,
            }
        )

    if bool(node.get("build_enabled")):
        push_regs = ", ".join(node.get("build_push_registries") or []) or "本地镜像"
        checks.append(
            {
                "key": "build_capability",
                "label": "前端可控镜像构建",
                "status": "ok",
                "message": f"已启用构建能力，允许推送仓库：{push_regs}。",
                "remediation": None,
            }
        )
    else:
        checks.append(
            {
                "key": "build_capability",
                "label": "前端可控镜像构建",
                "status": "ok",
                "message": "纯部署节点（未启用源码构建，可从已推送仓库直接拉取部署）。",
                "remediation": None,
            }
        )

    statuses = {item["status"] for item in checks}
    if "action_required" in statuses:
        overall = "action_required"
    elif "warn" in statuses:
        overall = "warning"
    else:
        overall = "ready"

    return {
        "deployment": deployment,
        "online": online,
        "overall_status": overall,
        "can_auto_onboard": can_auto_onboard,
        "endpoint_host": endpoint_host,
        "checks": checks,
        "suggested_gpu_arbiter_resources_json": suggested_gpu_json,
        "active_db_ports": db_ports,
        "occupied_ports": combined_occupied,
        "free_ports": free_ports,
        "loopback_allowlist_configured": bool(loopback_allowlist),
    }


async def onboard_deployer_node(
    db: AsyncSession,
    *,
    actor_id: uuid.UUID,
    node: Mapping[str, Any],
) -> tuple[list[str], dict[str, Any]]:
    """Apply safe DB-backed onboarding steps (private host allowlist) for a deployer node."""
    endpoint_host = (
        str(node.get("endpoint_host")).strip()
        if isinstance(node.get("endpoint_host"), str)
        and node.get("endpoint_host").strip()
        else None
    )
    actions_taken: list[str] = []
    if endpoint_host and not _is_loopback_host(endpoint_host):
        host_only = _host_without_port(endpoint_host)
        current = await get_effective_plugin_allowlist(
            db, "inference_plugin_private_host_allowlist"
        )
        if not _host_matches_allowlist(host_only, current):
            updated = normalize_plugin_allowlist(
                "inference_plugin_private_host_allowlist",
                [*current, host_only],
            )
            await SystemSettingsService.set_many(
                db,
                {"inference_plugin_private_host_allowlist": updated},
                actor_id,
            )
            actions_taken.append(
                f"已将 {host_only} 加入平台 inference_plugin_private_host_allowlist 白名单"
            )
    readiness = await inspect_node_readiness(db, node)
    return actions_taken, readiness
