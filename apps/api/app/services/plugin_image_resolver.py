"""OCI image digest/manifest resolver and deployer node readiness diagnostics."""

from __future__ import annotations

from collections.abc import Mapping, Sequence
from dataclasses import dataclass
import hashlib
import ipaddress
import json
from pathlib import Path
import re
from typing import Any
from urllib.parse import urlparse
import uuid

import httpx
from sqlalchemy.ext.asyncio import AsyncSession

from app.config import settings
from app.services.inference_topology_data import InferenceTopologyData
from app.services.plugin_catalog_sync import (
    PluginCatalogSyncError,
    RemoteCatalogPluginItemOut,
    RemotePluginCatalogResponse,
    get_cached_official_plugin_catalog,
    parse_github_repo,
    validate_catalog_ref,
)
from app.services.plugin_egress_settings import (
    get_inference_security_profile,
    get_trusted_internal_networks,
)
from yoao.plugin_artifact_cache import (
    ArtifactCacheError,
    TargetArtifactSpec,
    TargetMachineSpec,
    UnsupportedTargetError,
    normalize_target_arch,
    normalize_target_device,
    normalize_target_os,
    python_version_satisfies,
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

    def available_devices(self) -> list[str]:
        target_os = (
            normalize_target_os(self.target.get("os"))
            if self.target.get("os")
            else None
        )
        target_arch = (
            normalize_target_arch(self.target.get("arch"))
            if self.target.get("arch")
            else None
        )
        target_mode = (
            str(self.target.get("execution_mode")).strip().lower()
            if self.target.get("execution_mode")
            else None
        )
        matching = [
            normalize_target_device(str(item.get("device")))
            for item in self.supported_targets
            if item.get("device")
            and (
                not target_os
                or not item.get("os")
                or normalize_target_os(str(item.get("os"))) == target_os
            )
            and (
                not target_arch
                or not item.get("arch")
                or normalize_target_arch(str(item.get("arch"))) == target_arch
            )
            and (
                not target_mode
                or not item.get("execution_mode")
                or str(item.get("execution_mode")).strip().lower() == target_mode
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
        requested = (
            normalize_target_device(str(self.target.get("device")))
            if self.target.get("device")
            else None
        )
        return {
            "error_code": self.error_code,
            "plugin_id": self.plugin_id,
            "reason": self.reason,
            "target": dict(self.target),
            "requested_device": requested,
            "available_devices": devices,
            "requires_explicit_fallback_consent": bool(
                requested and requested != "cpu" and "cpu" in devices
            ),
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
        "icon": str(manifest.get("icon")).strip()
        if isinstance(manifest.get("icon"), str) and str(manifest.get("icon")).strip()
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
        **(
            {"ui": manifest.get("ui")}
            if isinstance(plugin_id, str)
            and plugin_id.strip()
            and isinstance(version, str)
            and version.strip()
            else {}
        ),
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
    if not isinstance(body, Mapping):
        raise ImageResolveError("镜像仓库认证响应不是 JSON 对象")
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
    selected = None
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
        if not platform.get("os") or not platform.get("architecture"):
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
            if selected is not None and selected != digest.strip():
                raise ImageResolveError(
                    f"镜像包含多个 {wanted_os}/{wanted_arch} 子清单"
                )
            selected = digest.strip()
    return selected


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
            item.get("image") == expected_digest_ref
            if expected_digest_ref
            else expected_tag and item.get("repo_tag") == expected_tag
        )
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
            if manifest_resp.status_code != 200:
                last_error = f"镜像仓库返回 HTTP {manifest_resp.status_code}"
                continue

            manifest_digest = (
                f"sha256:{hashlib.sha256(manifest_resp.content).hexdigest()}"
            )
            header_digest = (
                manifest_resp.headers.get("docker-content-digest") or ""
            ).strip()
            resolved_digest = (
                header_digest
                if _DIGEST_RE.fullmatch(header_digest)
                else manifest_digest
            )
            ui_digest_verified = resolved_digest == manifest_digest

            if parsed.digest and resolved_digest != parsed.digest:
                raise ImageResolveError("镜像仓库返回的摘要与请求的摘要不一致")
            try:
                manifest_doc = manifest_resp.json()
            except ValueError as exc:
                raise ImageResolveError(f"镜像清单 JSON 解析失败: {exc}") from None

            if not isinstance(manifest_doc, Mapping):
                raise ImageResolveError("镜像清单不是 JSON 对象")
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
                if not isinstance(manifest_doc, Mapping):
                    raise ImageResolveError("子镜像清单不是 JSON 对象")
                child_header = child_resp.headers.get("docker-content-digest")
                if child_header and child_header.strip() != child_digest:
                    raise ImageResolveError("子镜像摘要与镜像索引不一致")
                ui_digest_verified = ui_digest_verified and (
                    hashlib.sha256(child_resp.content).hexdigest() == child_digest[7:]
                )
                resolved_digest = child_digest

            config_obj = manifest_doc.get("config")
            config_digest = (
                config_obj.get("digest") if isinstance(config_obj, Mapping) else None
            )
            if not isinstance(config_digest, str) or not _DIGEST_RE.fullmatch(
                config_digest
            ):
                raise ImageResolveError("镜像清单缺少有效的配置摘要")
            blob_resp, _ = await _registry_get(
                client,
                f"{base}/blobs/{config_digest}",
                headers={"Accept": "application/vnd.oci.image.config.v1+json"},
                auth_token=token,
            )
            if blob_resp.status_code != 200:
                raise ImageResolveError(
                    f"拉取镜像配置失败（HTTP {blob_resp.status_code}）"
                )
            try:
                config_doc = blob_resp.json()
            except ValueError as exc:
                raise ImageResolveError(f"镜像配置 JSON 解析失败: {exc}") from None
            if not isinstance(config_doc, Mapping):
                raise ImageResolveError("镜像配置不是 JSON 对象")
            raw_os = config_doc.get("os")
            raw_arch = config_doc.get("architecture")
            if not supported_platforms and (
                not isinstance(raw_os, str)
                or not raw_os.strip()
                or not isinstance(raw_arch, str)
                or not raw_arch.strip()
            ):
                raise ImageResolveError("镜像未声明操作系统或架构")
            config_os = normalize_target_os(str(raw_os or effective_os))
            config_arch = normalize_target_arch(str(raw_arch or effective_arch))
            if config_os != effective_os or (
                target_arch and config_arch != effective_arch
            ):
                raise TargetUnsupportedImageError(
                    f"镜像平台 {config_os}/{config_arch} 与目标机 {effective_os}/{effective_arch} 不匹配。",
                    target={
                        "os": effective_os,
                        "arch": effective_arch,
                        "device": effective_device or "cpu",
                        "execution_mode": "container",
                    },
                    supported_targets=[
                        {
                            "os": config_os,
                            "arch": config_arch,
                            "execution_mode": "container",
                        }
                    ],
                    reason="unsupported_os"
                    if config_os != effective_os
                    else "unsupported_arch",
                )
            cfg = config_doc.get("config")
            raw_labels = cfg.get("Labels") if isinstance(cfg, Mapping) else None
            labels = raw_labels if isinstance(raw_labels, Mapping) else {}
            meta = extract_plugin_metadata_from_labels(labels)
            if "ui" in meta and (
                not ui_digest_verified
                or hashlib.sha256(blob_resp.content).hexdigest() != config_digest[7:]
            ):
                del meta["ui"]
            img_device = meta.get("device")
            if (
                effective_device is not None
                and img_device
                and normalize_target_device(img_device) != effective_device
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
                            "os": config_os,
                            "arch": config_arch,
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
                "target_os": config_os,
                "target_arch": config_arch,
                "verified_architecture": config_arch,
                "supported_targets": supported_platforms
                or [{"os": config_os, "arch": config_arch}],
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
            digest = cached.get("digest")
            if (
                not isinstance(digest, str)
                or not _DIGEST_RE.fullmatch(digest)
                or cached.get("image")
                != f"{parsed.registry_host}/{parsed.repository}@{digest}"
            ):
                raise ImageResolveError("缓存镜像与请求仓库或摘要不一致")
            return {
                "resolved_image": cached["image"],
                "digest": digest,
                "registry_host": parsed.registry_host,
                "repository": parsed.repository,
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


@dataclass(frozen=True)
class _OfficialRelease:
    entry: RemoteCatalogPluginItemOut
    source_repo: str
    ref: str
    plugin_ids: list[str]
    targets: list[TargetArtifactSpec]

    @classmethod
    def from_catalog(
        cls, catalog: RemotePluginCatalogResponse, entry: RemoteCatalogPluginItemOut
    ) -> _OfficialRelease:
        try:
            repo = "/".join(parse_github_repo(settings.plugin_official_catalog_repo))
            ref = validate_catalog_ref(catalog.ref)
        except (PluginCatalogSyncError, ValueError) as exc:
            raise ImageResolveError("官方插件目录仓库或引用无效") from exc
        if (
            catalog.source_repo.lower() != repo.lower()
            or entry.source_tier != "official"
            or entry.extension_point != "inference"
            or entry.category != "inference"
            or not re.fullmatch("[0-9a-f]{40}", entry.commit_sha)
            or entry.commit_sha != catalog.commit_sha
            or (re.fullmatch("[0-9a-f]{40}", ref) and entry.commit_sha != ref)
            or not re.fullmatch("[0-9a-f]{64}", entry.content_hash)
            or not entry.version.strip()
        ):
            raise ImageResolveError("官方目录仓库、提交、内容摘要或插件版本无效")
        plugin_ids = sorted({entry.catalog_id, *entry.match_plugin_ids})
        aliases = {pid.strip().lower() for pid in plugin_ids}
        matches = [
            item
            for item in catalog.items
            if item.extension_point == "inference"
            and any(
                pid.strip().lower() in aliases
                for pid in (item.catalog_id, *item.match_plugin_ids)
            )
        ]
        if "" in aliases or len(matches) != 1 or matches[0] != entry:
            raise ImageResolveError("官方目录中未找到唯一匹配的插件发布记录")

        specs = []
        for item in entry.target_artifacts:
            if any(
                field.strip().lower() in {"", "unknown"}
                for field in (item.os, item.arch, item.device)
            ):
                raise ImageResolveError("官方制品缺少目标系统、架构或设备")
            if item.entrypoint and any(
                not arg.strip() or any(c in arg for c in "\x00\r\n")
                for arg in item.entrypoint
            ):
                raise ImageResolveError("官方制品启动入口无效")
            try:
                specs.append(TargetArtifactSpec.from_mapping(item.model_dump()))
            except ArtifactCacheError as exc:
                raise ImageResolveError(str(exc)) from exc
        return cls(entry, catalog.source_repo, ref, plugin_ids, specs)

    def select(self, target: TargetMachineSpec) -> TargetArtifactSpec:
        norm = target.normalized()
        if not norm.execution_mode or any(
            value.strip().lower() in {"", "unknown"}
            for value in (target.os, target.arch, target.device)
        ):
            raise ImageResolveError("缺少目标机器系统、架构、设备或运行方式")
        try:
            selected = select_target_artifact(
                self.targets, norm, plugin_id=self.entry.catalog_id
            )
        except UnsupportedTargetError as exc:
            raise TargetUnsupportedImageError(
                str(exc),
                plugin_id=exc.plugin_id,
                target=exc.target,
                supported_targets=exc.supported_targets,
                reason=exc.reason,
            ) from None
        if any(
            spec is not selected
            and spec.execution_mode == norm.execution_mode
            and spec.os == norm.os
            and spec.arch == norm.arch
            and spec.device == norm.device
            and (
                norm.execution_mode == "uv_venv"
                or python_version_satisfies(norm.python_version, spec.python_version)
            )
            for spec in self.targets
        ):
            raise ImageResolveError("官方目录中存在多个适用于目标机器的制品")
        return selected

    async def identity_for(
        self,
        spec: TargetArtifactSpec,
        *,
        allowed_image_hosts: Sequence[str],
        cached_images: Sequence[Mapping[str, Any]] = (),
        http_client: httpx.AsyncClient | None = None,
    ) -> dict[str, Any]:
        if not spec.entrypoint:
            raise ImageResolveError("官方目标制品缺少启动入口 entrypoint")
        capabilities = (
            spec.capabilities
            if spec.capabilities is not None
            else self.entry.capabilities
        )
        proof: dict[str, Any] = {
            "catalog_id": self.entry.catalog_id,
            "expected_plugin_ids": self.plugin_ids,
            "expected_version": self.entry.version,
            "expected_target_os": spec.os,
            "expected_target_arch": spec.arch,
            "expected_target_device": spec.device,
            "expected_execution_mode": spec.execution_mode,
            "expected_entrypoint": list(spec.entrypoint),
            "source_repo": self.source_repo,
            "commit_sha": self.entry.commit_sha,
            "content_hash": self.entry.content_hash,
        }
        if spec.python_version:
            proof["expected_python_version"] = spec.python_version
        if spec.lockfile_sha256:
            proof["expected_lockfile_sha256"] = spec.lockfile_sha256

        if spec.execution_mode == "uv_venv":
            if (
                not re.fullmatch(
                    r"plugins/inference/[a-z0-9]+(?:[._-][a-z0-9]+)*",
                    self.entry.repo_path,
                )
                or not re.fullmatch("[0-9a-f]{64}", self.entry.source_tree_sha256 or "")
                or spec.lockfile != "uv.lock"
                or not spec.lockfile_sha256
                or self.entry.lockfile_sha256 not in (None, spec.lockfile_sha256)
            ):
                raise ImageResolveError(
                    "官方目标的源码路径、源码摘要或 uv.lock 摘要无效"
                )
            proof["expected_git_source"] = {
                "repo": self.source_repo,
                "ref": self.ref,
                "subdir": self.entry.repo_path,
                "commit_sha": self.entry.commit_sha,
            }
            proof["expected_source_tree_sha256"] = self.entry.source_tree_sha256
            proof["expected_extras"] = list(spec.extras)
            proof["permissions"] = list(capabilities)
            if self.entry.raw_manifest_json is not None:
                try:
                    manifest = json.loads(self.entry.raw_manifest_json)
                except ValueError:
                    manifest = None
                if (
                    isinstance(manifest, Mapping)
                    and manifest.get("manifest_schema") == "yoao-extension-manifest/v1"
                    and manifest.get("extension_point") == "inference"
                    and manifest.get("plugin_id") == self.entry.catalog_id
                    and manifest.get("version") == self.entry.version
                ):
                    proof["ui"] = manifest.get("ui")
            if spec.system_dependencies:
                proof["expected_system_dependencies"] = list(spec.system_dependencies)
            return proof

        if not spec.artifact:
            raise ImageResolveError("官方容器制品缺少镜像地址")
        parsed = parse_oci_image_reference(
            spec.artifact, allowed_image_hosts=allowed_image_hosts
        )
        try:
            oci = await resolve_oci_image_reference(
                spec.artifact,
                allowed_image_hosts=allowed_image_hosts,
                cached_images=cached_images if parsed.digest else (),
                target_os=spec.os,
                target_arch=spec.arch,
                target_device=spec.device,
                http_client=http_client,
            )
        except (httpx.HTTPError, httpx.InvalidURL, json.JSONDecodeError) as exc:
            raise ImageResolveError("无法读取官方镜像清单或配置") from exc
        image = oci.get("resolved_image")
        if not isinstance(image, str):
            raise ImageResolveError("官方镜像未解析到不可变摘要")
        name, _, digest = image.partition("@")
        if (
            name != f"{parsed.registry_host}/{parsed.repository}"
            or not _DIGEST_RE.fullmatch(digest)
        ):
            raise ImageResolveError("官方镜像解析结果与目录仓库或摘要不符")
        if oci.get("plugin_id") and oci["plugin_id"] not in self.plugin_ids:
            raise ImageResolveError("镜像中的插件 ID 与官方目录不符")
        if oci.get("version") and oci["version"] != self.entry.version:
            raise ImageResolveError("镜像中的插件版本与官方目录不符")
        proof["expected_image"] = image
        proof["image_ref"] = spec.artifact
        proof["permissions"] = sorted(
            set(capabilities).union(oci.get("permissions") or [])
        )
        for field in ("models", "asset_manifest_sha256"):
            if oci.get(field) is not None:
                proof[field] = oci[field]
        if "ui" in oci:
            proof["ui"] = oci["ui"]
        return proof


async def resolve_official_candidate(
    *,
    catalog: RemotePluginCatalogResponse,
    entry: RemoteCatalogPluginItemOut,
    target: TargetMachineSpec,
    allowed_image_hosts: Sequence[str],
    cached_images: Sequence[Mapping[str, Any]] = (),
    http_client: httpx.AsyncClient | None = None,
) -> dict[str, Any]:
    release = _OfficialRelease.from_catalog(catalog, entry)
    proof = await release.identity_for(
        release.select(target),
        allowed_image_hosts=allowed_image_hosts,
        cached_images=cached_images,
        http_client=http_client,
    )
    proof["supported_targets"] = [spec.summary_dict() for spec in release.targets]
    return proof


async def resolve_ssh_install_candidates(
    *,
    catalog: RemotePluginCatalogResponse,
    entry: RemoteCatalogPluginItemOut,
    device: str,
    execution_mode: str,
    allowed_image_hosts: Sequence[str],
) -> list[dict[str, Any]]:
    release = _OfficialRelease.from_catalog(catalog, entry)
    if not device.strip():
        raise ImageResolveError("未指定远端目标设备")
    device = normalize_target_device(device)
    selected = [
        spec
        for spec in release.targets
        if spec.device == device and spec.execution_mode == execution_mode
    ]
    if not selected:
        raise TargetUnsupportedImageError(
            f"官方目录未发布 {execution_mode}/{device} 制品",
            plugin_id=entry.catalog_id,
            target={"device": device, "execution_mode": execution_mode},
            supported_targets=[spec.summary_dict() for spec in release.targets],
            reason="no_matching_target",
        )
    keys = {
        (
            spec.os,
            spec.arch,
            None if execution_mode == "uv_venv" else spec.python_version,
        )
        for spec in selected
    }
    if len(keys) != len(selected):
        raise ImageResolveError("官方目录包含重复的远端目标制品")
    return [
        await release.identity_for(spec, allowed_image_hosts=allowed_image_hosts)
        for spec in selected
    ]


async def resolve_plugin_target_artifact(
    *,
    plugin_id: str,
    target: TargetMachineSpec,
    image_ref: str | None = None,
    allowed_image_hosts: Sequence[str] = (),
    cached_images: Sequence[Mapping[str, Any]] = (),
    catalog_cache_dir: Path | None = None,
    http_client: httpx.AsyncClient | None = None,
) -> dict[str, Any]:
    norm = target.normalized()
    if image_ref:
        if norm.execution_mode != "container":
            raise ImageResolveError("自定义镜像仅适用于容器运行方式")
        oci = await resolve_oci_image_reference(
            image_ref,
            allowed_image_hosts=allowed_image_hosts,
            cached_images=cached_images,
            target_os=norm.os,
            target_arch=norm.arch,
            target_device=norm.device,
            http_client=http_client,
        )
        return {
            "plugin_id": oci.get("plugin_id") or plugin_id,
            "version": oci.get("version"),
            "target": norm.to_dict(),
            "execution_mode": "container",
            "supported_targets": oci["supported_targets"],
            "resolved_image": oci["resolved_image"],
            "digest": oci["digest"],
            "oci_resolution": oci,
        }

    catalog = get_cached_official_plugin_catalog(cache_dir=catalog_cache_dir)
    needle = plugin_id.strip().lower()
    entry = next(
        (
            item
            for item in catalog.items
            if item.extension_point == "inference"
            and any(
                needle == pid.lower()
                for pid in (item.catalog_id, *item.match_plugin_ids)
            )
        ),
        None,
    )
    if not entry:
        raise TargetUnsupportedImageError(
            f"当前官方目录中没有插件 {plugin_id} 的发布记录，请同步目录。",
            plugin_id=plugin_id,
            target=norm,
            reason="no_target_artifacts_published",
        )
    release = _OfficialRelease.from_catalog(catalog, entry)
    selected = release.select(target)
    proof = await release.identity_for(
        selected,
        allowed_image_hosts=allowed_image_hosts,
        cached_images=cached_images,
        http_client=http_client,
    )
    image = proof.get("expected_image")
    return {
        "plugin_id": plugin_id,
        "version": entry.version,
        "license": entry.license,
        "repo_path": entry.repo_path,
        "target": norm.to_dict(),
        "execution_mode": selected.execution_mode,
        "supported_targets": [spec.summary_dict() for spec in release.targets],
        "resolved_image": image,
        "digest": image.partition("@")[2] if image else None,
        "git_source": proof.get("expected_git_source"),
        "source_tree_sha256": proof.get("expected_source_tree_sha256"),
        "extras": list(selected.extras),
        "system_dependencies": list(selected.system_dependencies),
        "lockfile": selected.lockfile,
        "lockfile_sha256": selected.lockfile_sha256,
        "python_version": selected.python_version,
        "entrypoint": proof["expected_entrypoint"],
        "weights": [w.to_dict() for w in selected.weights]
        if selected.weights or selected.execution_mode == "uv_venv"
        else [w.model_dump() for w in entry.weights],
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

    security_profile = get_inference_security_profile()
    trusted_networks = get_trusted_internal_networks()

    checks: list[dict[str, Any]] = []
    can_auto_onboard = False

    if not is_remote:
        checks.append(
            {
                "key": "endpoint_allowlist",
                "label": "平台内网访问策略",
                "status": "ok",
                "message": "本机节点默认允许回环与内网访问，无需配置名单。",
                "remediation": None,
            }
        )
    elif security_profile == "default":
        checks.append(
            {
                "key": "endpoint_allowlist",
                "label": "平台内网访问策略",
                "status": "ok",
                "message": f"默认模式允许访问 RFC1918 内网节点 {endpoint_host or ''}，无需维护白名单。",
                "remediation": None,
            }
        )
    elif endpoint_host and _host_matches_allowlist(endpoint_host, trusted_networks):
        checks.append(
            {
                "key": "endpoint_allowlist",
                "label": "受限内网目标策略",
                "status": "ok",
                "message": f"远端节点 {endpoint_host} 已在 TRUSTED_INTERNAL_NETWORKS 中放行。",
                "remediation": None,
            }
        )
    elif endpoint_host:
        checks.append(
            {
                "key": "endpoint_allowlist",
                "label": "受限内网目标策略",
                "status": "action_required",
                "message": f"严格部署模式下远端节点 {endpoint_host} 不在 TRUSTED_INTERNAL_NETWORKS 中。",
                "remediation": "请由运维在部署环境配置 TRUSTED_INTERNAL_NETWORKS 后重启服务。",
            }
        )
    else:
        checks.append(
            {
                "key": "endpoint_allowlist",
                "label": "平台内网访问策略",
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
        or _host_without_port(storage_host) in {"172.17.0.1", "rustfs", "minio"}
    ):
        checks.append(
            {
                "key": "storage_host",
                "label": "跨主机图片存储可达性",
                "status": "ok",
                "message": "远端实例将按执行位置自动选路：直连预签名不可达时由已配对节点自动建立受限反向通道。",
                "remediation": None,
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
    }


async def onboard_deployer_node(
    db: AsyncSession,
    *,
    actor_id: uuid.UUID,
    node: Mapping[str, Any],
) -> tuple[list[str], dict[str, Any]]:
    _ = actor_id
    readiness = await inspect_node_readiness(db, node)
    return [], readiness
