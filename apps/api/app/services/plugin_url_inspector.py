"""Offline-safe URL preflight inspector for YOAO third-party plugin manifests."""

from __future__ import annotations

import asyncio
import base64
import hashlib
import ipaddress
import json
import math
import re
import socket
from collections.abc import Awaitable, Callable
from dataclasses import dataclass
from functools import partial
from pathlib import PurePosixPath
from typing import Any, Literal
from urllib.parse import parse_qsl, quote, urlparse

import httpx
from pydantic import BaseModel, Field
from sqlalchemy.ext.asyncio import AsyncSession
from yoao.contracts.inference.plugin import InferenceExtensionManifestV1
from yoao.contracts.plugin import WorkbenchExtensionManifestV1
from yoao.contracts.plugin.assets import validate_plugin_icon_path
from yoao.contracts.plugin.manifest import EXTENSION_MANIFEST_SCHEMA, MAX_MANIFEST_BYTES
from yoao.contracts.plugin.ui import check_plugin_ui_compatibility
from yoao_inference.host_guard import InferenceHostDenied, build_pinned_http_transport

from app.modules.identity.preference_models import validate_theme_tokens_map
from app.services.plugin_icon_store import (
    PluginIconError,
    PluginIconStore,
    SanitizedPluginIcon,
    sanitize_plugin_icon,
)

MAX_TOKENS_BYTES = 65_536
MAX_README_BYTES = 262_144
MAX_LICENSE_BYTES = 32_768
MAX_ICON_BYTES = 65_536


def sanitize_and_encode_icon(
    raw_bytes: bytes, path_hint: str
) -> tuple[str | None, str]:
    """Validate and sanitize a plugin icon (PNG/WebP/SVG, <= 64 KiB) using XML sanitizer."""
    try:
        sanitized = sanitize_plugin_icon(raw_bytes, path_hint)
    except PluginIconError as exc:
        return None, exc.message
    b64 = base64.b64encode(sanitized.content).decode("ascii")
    return f"data:{sanitized.media_type};base64,{b64}", sanitized.detail


_sanitize_and_encode_icon = sanitize_and_encode_icon


_PLUGIN_ID_RE = re.compile(r"^[a-z0-9]+(?:[._-][a-z0-9]+)*$")
_OCI_DIGEST_RE = re.compile(
    r"^[a-z0-9]+(?:[._-][a-z0-9]+)*(?::[0-9]+)?(?:/[a-z0-9]+(?:[._-][a-z0-9]+)*)*(?::[A-Za-z0-9_][A-Za-z0-9_.-]{0,127})?@sha256:[0-9a-f]{64}$"
)
_CREDENTIAL_URL_RE = re.compile(r"^[a-zA-Z][a-zA-Z0-9+.-]*://[^/\s:@]+(?::[^/\s@]*)?@")
_GITHUB_SHORTHAND_RE = re.compile(
    r"^github:([a-zA-Z0-9_.-]+)/([a-zA-Z0-9_.-]+)(?:@([a-zA-Z0-9_./-]+))?$"
)
_NUMERIC_HOST_RE = re.compile(
    r"^(?:[0-9]+|0[xX][0-9a-fA-F]+)(?:\.(?:[0-9]+|0[xX][0-9a-fA-F]+)){0,3}$"
)
_SENSITIVE_QUERY_KEYS = frozenset(
    {
        "token",
        "access_token",
        "auth",
        "secret",
        "password",
        "passwd",
        "pwd",
        "key",
        "api_key",
        "apikey",
        "signature",
        "sig",
        "x-amz-signature",
        "x-amz-credential",
        "x-amz-security-token",
        "private_token",
        "glpat",
        "ghp",
        "bearer",
        "authorization",
        "jwt",
        "session",
        "cookie",
        "credential",
        "credentials",
        "client_secret",
    }
)
_SHELL_EXECUTABLES = frozenset({"sh", "bash", "dash", "ash", "zsh", "ksh", "fish"})

_PROTOCOLS_BY_POINT: dict[str, tuple[str, ...]] = {
    "inference": ("yoao-inference/v2",),
    "trainer": ("yoao-trainer/v1",),
    "format_adapter": ("yoao-format-adapter/stdio-v1",),
    "theme": ("yoao-theme/v1",),
    "workbench": ("yoao-workbench/v1",),
}

_CAPABILITIES_BY_POINT: dict[str, frozenset[str]] = {
    "inference": frozenset(
        {
            "inference",
            "detection",
            "segmentation",
            "interactive",
            "video_tracking",
            "ocr",
            "classification",
            "obb",
            "pose",
            "doc_layout",
            "managed_models",
            "managed_evaluation",
        }
    ),
    "trainer": frozenset({"train", "evaluate", "preview", "export_weights"}),
    "format_adapter": frozenset({"import", "export"}),
    "theme": frozenset({"light", "dark", "theme.light", "theme.dark", "wcag-aa"}),
    "workbench": frozenset({"workbench_panel"}),
}

_TOP_LEVEL_MANIFEST_KEYS = frozenset(
    {
        "manifest_schema",
        "extension_point",
        "plugin_id",
        "version",
        "display_name",
        "description",
        "homepage",
        "publisher",
        "license",
        "protocol_version",
        "entrypoint",
        "capabilities",
        "resource",
        "extension",
        "ui",
        "artifact",
        "icon",
    }
)


class DetectedPluginFileOut(BaseModel):
    path: str
    role_label: str
    required: bool
    status: Literal["valid", "missing", "invalid"]
    size_bytes: int = 0
    detail: str


@dataclass(frozen=True)
class PluginDocSpec:
    filename: str
    kind: Literal["readme", "install"]
    role_label: str
    detail: str


@dataclass(frozen=True)
class DecodedPluginDocs:
    readme_zh_cn: str | None
    readme_en: str | None
    install_zh_cn: str | None
    install_en: str | None

    @property
    def primary_readme(self) -> str:
        return self.readme_zh_cn or self.readme_en or ""

    @property
    def primary_install(self) -> str | None:
        return self.install_zh_cn or self.install_en or None


PLUGIN_DOC_SPECS: tuple[PluginDocSpec, ...] = (
    PluginDocSpec(
        filename="README.zh-CN.md",
        kind="readme",
        role_label="详情页说明文档（中文）",
        detail="UTF-8 Markdown，将在详情页通过安全 AST 渲染（剥离原始 HTML）",
    ),
    PluginDocSpec(
        filename="README.md",
        kind="readme",
        role_label="详情页说明文档（English）",
        detail="UTF-8 Markdown，将在详情页通过安全 AST 渲染（剥离原始 HTML）",
    ),
    PluginDocSpec(
        filename="INSTALL.zh-CN.md",
        kind="install",
        role_label="安装与部署文档（中文）",
        detail="UTF-8 Markdown，将在安装与部署指引页通过安全 AST 渲染（剥离原始 HTML）",
    ),
    PluginDocSpec(
        filename="INSTALL.md",
        kind="install",
        role_label="安装与部署文档（English）",
        detail="UTF-8 Markdown，将在安装与部署指引页通过安全 AST 渲染（剥离原始 HTML）",
    ),
)


def decode_plugin_docs(docs_bytes: dict[str, bytes]) -> DecodedPluginDocs:
    def _decode(name: str) -> str | None:
        raw = docs_bytes.get(name)
        return raw.decode("utf-8", errors="replace") if raw is not None else None

    return DecodedPluginDocs(
        readme_zh_cn=_decode("README.zh-CN.md"),
        readme_en=_decode("README.md"),
        install_zh_cn=_decode("INSTALL.zh-CN.md"),
        install_en=_decode("INSTALL.md"),
    )


def append_detected_doc_files(
    files: list[DetectedPluginFileOut],
    docs_bytes: dict[str, bytes],
) -> None:
    def _valid_entry(spec: PluginDocSpec, body: bytes) -> DetectedPluginFileOut:
        return DetectedPluginFileOut(
            path=spec.filename,
            role_label=spec.role_label,
            required=False,
            status="valid",
            size_bytes=len(body),
            detail=spec.detail,
        )

    readme_entries = [
        _valid_entry(spec, docs_bytes[spec.filename])
        for spec in PLUGIN_DOC_SPECS
        if spec.kind == "readme" and spec.filename in docs_bytes
    ]
    if readme_entries:
        files.extend(readme_entries)
    else:
        files.append(
            DetectedPluginFileOut(
                path="README.md",
                role_label="详情页说明文档",
                required=False,
                status="missing",
                size_bytes=0,
                detail="仓库未提供 README.zh-CN.md 或 README.md，将使用清单摘要展示",
            )
        )
    files.extend(
        _valid_entry(spec, docs_bytes[spec.filename])
        for spec in PLUGIN_DOC_SPECS
        if spec.kind == "install" and spec.filename in docs_bytes
    )


class InspectedManifestSummaryOut(BaseModel):
    manifest_schema: str
    extension_point: Literal[
        "inference", "trainer", "format_adapter", "theme", "workbench"
    ]
    plugin_id: str
    version: str
    display_name: str
    description: str
    homepage: str | None = None
    publisher: str
    license: str
    protocol_version: str
    capabilities: list[str]
    artifact: str | None = None
    icon: str | None = None
    extension: dict[str, Any] = Field(default_factory=dict)
    ui: dict[str, Any] | None = None


class PluginUrlInspectResponse(BaseModel):
    ok: bool
    error_code: str | None = None
    title: str | None = None
    message: str | None = None
    recovery_hint: str | None = None
    source_url: str
    normalized_source: str | None = None
    pinned_ref: str | None = None
    content_hash: str | None = None
    manifest_sha256: str | None = None
    execution: (
        Literal["data", "container", "direct", "local_process", "stdio"] | None
    ) = None
    needs_approval: bool = True
    approval_fingerprint: str | None = None
    execution_summary: str | None = None
    grants: list[str] = Field(default_factory=list)
    can_install: bool = False
    install_ineligible_reason: str | None = None
    required_permissions: list[str] = Field(default_factory=list)
    artifact_identity: str | None = None
    runtime_format_id: str | None = None
    files: list[DetectedPluginFileOut] = Field(default_factory=list)
    manifest: InspectedManifestSummaryOut | None = None
    raw_manifest_json: str | None = None
    readme_markdown: str | None = None
    readme_markdown_zh_cn: str | None = None
    readme_markdown_en: str | None = None
    install_markdown: str | None = None
    install_markdown_zh_cn: str | None = None
    install_markdown_en: str | None = None
    theme_tokens: dict[str, dict[str, str]] | None = None
    icon_url: str | None = None


@dataclass(frozen=True)
class ResolvedSourceLayout:
    normalized_source: str
    pinned_ref: str
    raw_base_urls: tuple[str, ...]


UrlFetcher = Callable[[str, int], Awaitable[tuple[int, bytes]]]


def is_forbidden_public_host(hostname: str) -> bool:
    """Reject localhost, private/link-local/reserved IPs, and numeric IP aliases."""
    cleaned = hostname.strip().lower().rstrip(".")
    if not cleaned or cleaned == "localhost" or cleaned.endswith(".localhost"):
        return True
    stripped_v6 = (
        cleaned[1:-1] if cleaned.startswith("[") and cleaned.endswith("]") else cleaned
    )
    try:
        ip = ipaddress.ip_address(stripped_v6)
    except ValueError:
        if _NUMERIC_HOST_RE.fullmatch(cleaned):
            return True
        return False
    return not ip.is_global


def _has_sensitive_query_params(query: str) -> bool:
    if not query:
        return False
    for raw_key, _ in parse_qsl(query, keep_blank_values=True):
        key = raw_key.strip().lower()
        if key in _SENSITIVE_QUERY_KEYS or any(
            key.endswith(f"_{suffix}") or key.startswith(f"{suffix}_")
            for suffix in ("token", "secret", "password", "key", "sig", "auth")
        ):
            return True
    return False


def validate_public_https_url(raw_url: str, *, field_name: str = "url") -> str:
    if not isinstance(raw_url, str) or len(raw_url) > 255:
        raise ValueError(f"{field_name} must be a string <= 255 characters")
    cleaned = raw_url.strip()
    if _CREDENTIAL_URL_RE.match(cleaned):
        raise ValueError("url_credentials_refused")
    parsed = urlparse(cleaned)
    if parsed.username is not None or parsed.password is not None:
        raise ValueError("url_credentials_refused")
    if parsed.fragment:
        raise ValueError("url_fragment_refused")
    if _has_sensitive_query_params(parsed.query):
        raise ValueError("url_sensitive_query_refused")
    if (
        parsed.scheme != "https"
        or not parsed.hostname
        or is_forbidden_public_host(parsed.hostname)
    ):
        raise ValueError(f"{field_name} must be a public https:// URL")
    return cleaned


def validate_safe_relative_path(raw: str) -> str:
    if (
        not isinstance(raw, str)
        or not raw
        or "\\" in raw
        or PurePosixPath(raw).is_absolute()
        or any(part in ("", ".", "..") for part in raw.split("/"))
    ):
        raise ValueError(f"Non-canonical relative file path: {raw!r}")
    return raw


_validate_safe_relative_path = validate_safe_relative_path


def loads_strict_json(raw: bytes, *, max_bytes: int, label: str) -> dict[str, Any]:
    if len(raw) > max_bytes:
        raise ValueError(f"{label} exceeds {max_bytes} byte limit")
    text = raw.decode("utf-8")

    def _reject_duplicates(pairs: list[tuple[str, Any]]) -> dict[str, Any]:
        out: dict[str, Any] = {}
        for key, value in pairs:
            if key in out:
                raise ValueError(f"{label} contains duplicate key: {key}")
            out[key] = value
        return out

    def _reject_non_finite(token: str) -> Any:
        raise ValueError(f"{label} contains non-finite number: {token}")

    parsed = json.loads(
        text,
        object_pairs_hook=_reject_duplicates,
        parse_constant=_reject_non_finite,
    )
    if not isinstance(parsed, dict):
        raise ValueError(f"{label} must contain a JSON object")
    return parsed


_loads_strict_json = loads_strict_json


def _check_printable_text(value: Any, *, max_len: int, label: str) -> str:
    if not isinstance(value, str):
        raise ValueError(f"{label} must be a string")
    cleaned = value.strip()
    if (
        not cleaned
        or len(cleaned) > max_len
        or any(ord(c) < 0x20 or ord(c) == 0x7F for c in value)
    ):
        raise ValueError(f"{label} must be 1..{max_len} printable characters")
    return cleaned


def validate_extension_manifest_v1(
    parsed: dict[str, Any],
) -> InspectedManifestSummaryOut:
    """Validate manifest.json strictly against yoao-extension-manifest/v1."""
    extra = set(parsed.keys()) - _TOP_LEVEL_MANIFEST_KEYS
    if extra:
        raise ValueError(
            f"manifest contains unexpected key(s): {', '.join(sorted(extra))}"
        )
    if parsed.get("manifest_schema") != EXTENSION_MANIFEST_SCHEMA:
        raise ValueError(f"manifest_schema must be {EXTENSION_MANIFEST_SCHEMA}")

    point = parsed.get("extension_point")
    if point not in _PROTOCOLS_BY_POINT:
        raise ValueError(f"unsupported extension_point: {point!r}")

    plugin_id = parsed.get("plugin_id")
    if (
        not isinstance(plugin_id, str)
        or len(plugin_id) > 128
        or not _PLUGIN_ID_RE.fullmatch(plugin_id)
    ):
        raise ValueError("plugin_id must match ^[a-z0-9]+(?:[._-][a-z0-9]+)*$ (1..128)")

    version = _check_printable_text(parsed.get("version"), max_len=128, label="version")
    publisher = _check_printable_text(
        parsed.get("publisher"), max_len=255, label="publisher"
    )
    license_name = _check_printable_text(
        parsed.get("license"), max_len=255, label="license"
    )

    raw_display = parsed.get("display_name")
    display_name = (
        _check_printable_text(raw_display, max_len=64, label="display_name")
        if raw_display is not None
        else plugin_id
    )
    raw_desc = parsed.get("description")
    description = (
        _check_printable_text(raw_desc, max_len=280, label="description")
        if raw_desc is not None
        else ""
    )

    homepage = parsed.get("homepage")
    if homepage is not None:
        homepage = validate_public_https_url(homepage, field_name="homepage")

    protocol_version = parsed.get("protocol_version")
    allowed_protocols = _PROTOCOLS_BY_POINT[point]
    if protocol_version not in allowed_protocols:
        expected = " or ".join(allowed_protocols)
        raise ValueError(
            f"extension_point {point} requires protocol_version {expected}"
        )

    artifact = parsed.get("artifact")
    if artifact is not None:
        if not isinstance(artifact, str) or not _OCI_DIGEST_RE.fullmatch(artifact):
            raise ValueError(
                "artifact must be a digest-pinned OCI reference (@sha256:...)"
            )

    capabilities = parsed.get("capabilities")
    if not isinstance(capabilities, list) or not (1 <= len(capabilities) <= 16):
        raise ValueError("capabilities must be a non-empty array (1..16 items)")
    allowed_caps = _CAPABILITIES_BY_POINT[point]
    seen_caps: set[str] = set()
    for cap in capabilities:
        if not isinstance(cap, str) or cap not in allowed_caps:
            raise ValueError(f"unsupported capability {cap!r} for {point}")
        if cap in seen_caps:
            raise ValueError(f"duplicate capability: {cap}")
        seen_caps.add(cap)

    extension = parsed.get("extension")
    if extension is not None:
        if not isinstance(extension, dict):
            raise ValueError("extension must be a JSON object")
        if "source_tier" in extension:
            raise ValueError("manifest must not self-declare source_tier")
    else:
        extension = {}

    entrypoint = parsed.get("entrypoint")
    if entrypoint is not None:
        if (
            not isinstance(entrypoint, list)
            or not (1 <= len(entrypoint) <= 64)
            or not all(isinstance(part, str) and part.strip() for part in entrypoint)
        ):
            raise ValueError("entrypoint must be a non-empty array of strings")
        if entrypoint[0].lower() in _SHELL_EXECUTABLES:
            raise ValueError("entrypoint must not invoke a shell executable")

    raw_ui = parsed.get("ui")
    if raw_ui is not None and point not in ("inference", "workbench"):
        raise ValueError(
            f"manifest ui declaration is only supported for extension_point='inference' or 'workbench', not {point!r}"
        )

    if point in ("inference", "workbench") and raw_ui is not None:
        compat = check_plugin_ui_compatibility(raw_ui)
        if not compat.compatible:
            missing_str = ", ".join(
                compat.missing_capabilities
                or compat.unsupported_features
                or compat.errors
            )
            raise ValueError(
                f"incompatible plugin ui declaration (missing/unsupported: {missing_str})"
            )

    if point == "inference":
        InferenceExtensionManifestV1.model_validate(parsed)
    elif point == "workbench":
        WorkbenchExtensionManifestV1.model_validate(parsed)

    if point not in ("theme", "inference", "workbench") and entrypoint is None:
        raise ValueError(f"{point} manifest requires entrypoint")

    icon = validate_plugin_icon_path(parsed.get("icon"))

    return InspectedManifestSummaryOut(
        manifest_schema=EXTENSION_MANIFEST_SCHEMA,
        extension_point=point,
        plugin_id=plugin_id,
        version=version,
        display_name=display_name,
        description=description,
        homepage=homepage,
        publisher=publisher,
        license=license_name,
        protocol_version=protocol_version,
        capabilities=list(capabilities),
        artifact=artifact,
        icon=icon,
        extension=extension,
        ui=raw_ui if isinstance(raw_ui, dict) else None,
    )


def _is_hard_blocked_url_host(hostname: str) -> bool:
    """Block link-local, multicast, unspecified, loopback, and reserved IPs even if listed."""
    cleaned = hostname.strip().lower().rstrip(".")
    if not cleaned or cleaned == "localhost" or cleaned.endswith(".localhost"):
        return True
    stripped_v6 = (
        cleaned[1:-1] if cleaned.startswith("[") and cleaned.endswith("]") else cleaned
    )
    try:
        ip = ipaddress.ip_address(stripped_v6)
        if isinstance(ip, ipaddress.IPv6Address) and ip.ipv4_mapped is not None:
            ip = ip.ipv4_mapped
    except ValueError:
        return bool(_NUMERIC_HOST_RE.fullmatch(cleaned))
    return (
        ip.is_loopback
        or ip.is_link_local
        or ip.is_multicast
        or ip.is_unspecified
        or ip.is_reserved
    )


def _is_rfc1918_or_loopback_host(hostname: str) -> bool:
    candidate = hostname.strip().lower().rstrip(".")
    stripped_v6 = (
        candidate[1:-1]
        if candidate.startswith("[") and candidate.endswith("]")
        else candidate
    )
    if candidate == "localhost" or candidate.endswith(".localhost"):
        return True
    try:
        addr = ipaddress.ip_address(stripped_v6)
    except ValueError:
        return False
    if isinstance(addr, ipaddress.IPv6Address):
        if addr.is_loopback:
            return True
        return False
    return addr.is_loopback or any(
        addr in net
        for net in (
            ipaddress.IPv4Network("10.0.0.0/8"),
            ipaddress.IPv4Network("172.16.0.0/12"),
            ipaddress.IPv4Network("192.168.0.0/16"),
        )
    )


def _host_in_allowlist(
    hostname: str, allowlisted_hosts: frozenset[str] | tuple[str, ...]
) -> bool:
    if not allowlisted_hosts or _is_hard_blocked_url_host(hostname):
        return False
    candidate = hostname.strip().lower().rstrip(".")
    stripped_v6 = (
        candidate[1:-1]
        if candidate.startswith("[") and candidate.endswith("]")
        else candidate
    )
    try:
        candidate_ip = ipaddress.ip_address(stripped_v6)
        if (
            isinstance(candidate_ip, ipaddress.IPv6Address)
            and candidate_ip.ipv4_mapped is not None
        ):
            candidate_ip = candidate_ip.ipv4_mapped
    except ValueError:
        candidate_ip = None

    for raw_entry in allowlisted_hosts:
        entry = raw_entry.strip().lower()
        if not entry:
            continue
        if candidate_ip is not None:
            try:
                net = ipaddress.ip_network(entry, strict=False)
            except ValueError:
                continue
            if candidate_ip.version == net.version and candidate_ip in net:
                return True
            continue
        if "/" in entry:
            continue
        try:
            ipaddress.ip_address(entry)
            continue
        except ValueError:
            pass
        if entry.startswith("."):
            if candidate == entry[1:] or candidate.endswith(entry):
                return True
        elif candidate == entry:
            return True
    return False


def resolve_source_layout(
    raw_url: str,
    *,
    allow_internal: bool = False,
    security_profile: str = "default",
    trusted_internal_networks: tuple[str, ...] | frozenset[str] = (),
) -> ResolvedSourceLayout:
    """Resolve GitHub shorthand, repo URL, tree subpath URL, or raw manifest.json URL."""
    cleaned = raw_url.strip()
    if not cleaned:
        raise ValueError("empty_source_url")
    if _CREDENTIAL_URL_RE.match(cleaned):
        raise ValueError("url_credentials_refused")

    gh_short = _GITHUB_SHORTHAND_RE.fullmatch(cleaned)
    if gh_short:
        owner, repo, ref = gh_short.group(1), gh_short.group(2), gh_short.group(3)
        repo = repo[:-4] if repo.endswith(".git") else repo
        refs = (ref,) if ref else ("main", "master")
        bases = tuple(
            f"https://raw.githubusercontent.com/{owner}/{repo}/{r}" for r in refs
        )
        return ResolvedSourceLayout(
            normalized_source=f"github:{owner}/{repo}@{refs[0]}",
            pinned_ref=refs[0],
            raw_base_urls=bases,
        )

    ref_override: str | None = None
    at_match = re.search(r"@(v?[0-9A-Za-z][0-9A-Za-z._-]{0,63})$", cleaned)
    url_without_ref = cleaned
    if at_match and "://" in cleaned:
        url_without_ref = cleaned[: at_match.start()]
        ref_override = at_match.group(1)

    parsed = urlparse(url_without_ref)
    if parsed.scheme not in ("https", "http") or not parsed.hostname:
        raise ValueError("invalid_source_url")
    if parsed.username is not None or parsed.password is not None:
        raise ValueError("url_credentials_refused")
    if parsed.fragment:
        raise ValueError("url_fragment_refused")
    if _has_sensitive_query_params(parsed.query):
        raise ValueError("url_sensitive_query_refused")

    host_lower = parsed.hostname.lower().rstrip(".")
    if _is_hard_blocked_url_host(host_lower):
        raise ValueError("host_denied")
    is_trusted_internal = allow_internal and (
        (security_profile == "default" and _is_rfc1918_or_loopback_host(host_lower))
        or (
            security_profile == "strict"
            and _host_in_allowlist(host_lower, trusted_internal_networks)
        )
    )
    if parsed.scheme != "https" and not is_trusted_internal:
        raise ValueError("insecure_http_refused")
    if not is_trusted_internal and is_forbidden_public_host(host_lower):
        raise ValueError("host_denied")

    path_parts = [p for p in parsed.path.split("/") if p]
    if host_lower == "github.com" and len(path_parts) >= 2:
        owner = path_parts[0]
        repo = path_parts[1][:-4] if path_parts[1].endswith(".git") else path_parts[1]
        subpath = ""
        refs: tuple[str, ...]
        if len(path_parts) >= 4 and path_parts[2] in ("tree", "blob"):
            ref = path_parts[3]
            sub_parts = path_parts[4:]
            if (
                path_parts[2] == "blob"
                and sub_parts
                and sub_parts[-1] == "manifest.json"
            ):
                sub_parts = sub_parts[:-1]
            subpath = "/".join(sub_parts)
            refs = (ref,)
        else:
            refs = (ref_override,) if ref_override else ("main", "master")
        suffix = f"/{subpath}" if subpath else ""
        bases = tuple(
            f"https://raw.githubusercontent.com/{owner}/{repo}/{r}{suffix}"
            for r in refs
        )
        norm = f"github:{owner}/{repo}{suffix}@{refs[0]}"
        return ResolvedSourceLayout(
            normalized_source=norm,
            pinned_ref=refs[0],
            raw_base_urls=bases,
        )

    base_url = url_without_ref.rstrip("/")
    if base_url.endswith("/manifest.json"):
        base_url = base_url[: -len("/manifest.json")]
    return ResolvedSourceLayout(
        normalized_source=base_url,
        pinned_ref=ref_override or "direct",
        raw_base_urls=(base_url,),
    )


async def default_http_fetcher(
    url: str,
    max_bytes: int,
    *,
    allow_internal: bool = False,
    security_profile: str = "default",
    trusted_internal_networks: tuple[str, ...] | frozenset[str] = (),
) -> tuple[int, bytes]:
    """Pin the checked addresses for this request; never follow redirects or inflate HTTP bodies."""
    try:
        target = httpx.URL(url)
        host = target.raw_host.decode("ascii")
        if (
            not host
            or target.userinfo
            or target.fragment
            or target.scheme not in ("http", "https")
            or (target.port is not None and not 1 <= target.port <= 65535)
        ):
            return 400, b""
        async with asyncio.timeout(10):
            records = await asyncio.get_running_loop().getaddrinfo(
                host, target.port, type=socket.SOCK_STREAM
            )
            addresses = [str(record[4][0]) for record in records]
            if any(_is_hard_blocked_url_host(ip) for ip in addresses):
                return 403, b""
            allow_lan = (
                allow_internal
                and security_profile == "default"
                and _is_rfc1918_or_loopback_host(host)
            )
            trusted = (
                trusted_internal_networks
                if allow_internal and security_profile == "strict"
                else ()
            )
            transport = build_pinned_http_transport(
                security_profile="default" if allow_lan else "strict",
                trusted_internal_networks=tuple(trusted),
                resolver=lambda _: addresses,
            )
            async with (
                httpx.AsyncClient(
                    timeout=httpx.Timeout(8.0, connect=4.0),
                    follow_redirects=False,
                    trust_env=False,
                    transport=transport,
                ) as client,
                client.stream(
                    "GET",
                    target,
                    headers={
                        "User-Agent": "YOAO-Plugin-Inspector/1.0",
                        "Accept-Encoding": "identity",
                    },
                ) as resp,
            ):
                if resp.status_code != 200:
                    return resp.status_code, b""
                if (
                    resp.headers.get("content-encoding", "identity").lower()
                    != "identity"
                ):
                    return 415, b""
                body = bytearray()
                async for chunk in resp.aiter_raw():
                    if len(body) + len(chunk) > max_bytes:
                        return 413, b""
                    body.extend(chunk)
                return 200, bytes(body)
    except InferenceHostDenied:
        return 403, b""
    except (httpx.InvalidURL, UnicodeError):
        return 400, b""
    except (TimeoutError, OSError, httpx.HTTPError):
        return 502, b""


def contrast_ratio_hex(fg_hex: str, bg_hex: str) -> float | None:
    def _parse(h: str) -> tuple[int, int, int] | None:
        c = h.strip().lstrip("#")
        if len(c) != 6 or not re.fullmatch(r"[0-9a-fA-F]{6}", c):
            return None
        return int(c[0:2], 16), int(c[2:4], 16), int(c[4:6], 16)

    def _lum(rgb: tuple[int, int, int]) -> float:
        vals = []
        for ch in rgb:
            n = ch / 255.0
            vals.append(
                n / 12.92 if n <= 0.04045 else math.pow((n + 0.055) / 1.055, 2.4)
            )
        return 0.2126 * vals[0] + 0.7152 * vals[1] + 0.0722 * vals[2]

    fg, bg = _parse(fg_hex), _parse(bg_hex)
    if fg is None or bg is None:
        return None
    l1, l2 = _lum(fg), _lum(bg)
    hi, lo = max(l1, l2), min(l1, l2)
    return (hi + 0.05) / (lo + 0.05)


_contrast_ratio_hex = contrast_ratio_hex


async def inspect_plugin_url(
    raw_url: str,
    *,
    allow_internal: bool = False,
    security_profile: str = "default",
    trusted_internal_networks: tuple[str, ...] | frozenset[str] = (),
    fetcher: UrlFetcher | None = None,
    db: AsyncSession | None = None,
    icon_publisher: Callable[[SanitizedPluginIcon], Awaitable[str]] | None = None,
) -> PluginUrlInspectResponse:
    """Inspect a third-party plugin URL offline-safely without executing any remote code."""
    try:
        layout = resolve_source_layout(
            raw_url,
            allow_internal=allow_internal,
            security_profile=security_profile,
            trusted_internal_networks=trusted_internal_networks,
        )
    except ValueError as exc:
        code = str(exc)
        if code == "empty_source_url":
            return PluginUrlInspectResponse(
                ok=False,
                error_code=code,
                title="请输入插件仓库或清单 URL",
                message="支持 GitHub / GitLab 仓库地址、子路径链接、github:owner/repo@ref 或 manifest.json 直链。",
                recovery_hint="例如 https://github.com/YOAO-Labs/YOAO-Plugins/tree/main/plugins/format-adapter/labelme-json",
                source_url=raw_url,
            )
        if code == "url_credentials_refused":
            return PluginUrlInspectResponse(
                ok=False,
                error_code=code,
                title="已拒绝携带内嵌凭据的 URL",
                message="检测到链接包含明文用户名或访问令牌。为防止密钥进入日志或注册表，平台严禁在 URL 中内嵌凭据。",
                recovery_hint="请改用公开 Release / Tag 链接，或由宿主机凭据助手托管私有仓库认证。",
                source_url=raw_url,
            )
        if code == "url_sensitive_query_refused":
            return PluginUrlInspectResponse(
                ok=False,
                error_code=code,
                title="已拒绝携带敏感查询参数的 URL",
                message="检测到链接查询参数包含令牌、密钥或签名字段，禁止写入插件目录或日志。",
                recovery_hint="请移除查询参数中的认证或签名字段后重新检测。",
                source_url=raw_url,
            )
        if code == "url_fragment_refused":
            return PluginUrlInspectResponse(
                ok=False,
                error_code=code,
                title="已拒绝携带片段标识（#）的 URL",
                message="插件来源链接不允许携带 # 片段，请提供规范的仓库路径或 manifest.json 链接。",
                recovery_hint="请移除链接末尾的 # 片段后重试。",
                source_url=raw_url,
            )
        if code == "insecure_http_refused":
            return PluginUrlInspectResponse(
                ok=False,
                error_code=code,
                title="仅允许 HTTPS 插件来源地址",
                message="未在管理员白名单中放行的非加密 HTTP 来源被拒绝。",
                recovery_hint="请使用 https:// 协议访问代码仓库或清单文件。",
                source_url=raw_url,
            )
        if code == "host_denied":
            return PluginUrlInspectResponse(
                ok=False,
                error_code=code,
                title="目标主机未在允许的插件来源范围内",
                message="已拦截指向回环地址、内网 IP 或保留网段的插件来源链接，防止服务端 SSRF 探测。",
                recovery_hint="请提供公网 HTTPS 仓库链接，或联系超级管理员在出网白名单中显式放行内网 Git 主机。",
                source_url=raw_url,
            )
        return PluginUrlInspectResponse(
            ok=False,
            error_code="invalid_source_url",
            title="URL 格式无效",
            message="无法解析所输入的插件来源链接。",
            recovery_hint="请以 https:// 或 github:owner/repo@ref 格式输入。",
            source_url=raw_url,
        )

    if fetcher is None:
        fetcher = partial(
            default_http_fetcher,
            allow_internal=allow_internal,
            security_profile=security_profile,
            trusted_internal_networks=trusted_internal_networks,
        )
    manifest_bytes: bytes | None = None
    active_base = layout.raw_base_urls[0]
    manifest_status = 404
    for base in layout.raw_base_urls:
        try:
            code, body = await fetcher(f"{base}/manifest.json", MAX_MANIFEST_BYTES)
        except httpx.HTTPError:
            code, body = 502, b""
        manifest_status = code
        if code == 200:
            manifest_bytes = body
            active_base = base
            break

    if manifest_bytes is None:
        return PluginUrlInspectResponse(
            ok=False,
            error_code="manifest_not_found"
            if manifest_status == 404
            else "manifest_fetch_failed",
            title=(
                "未检测到必需的 manifest.json 清单文件"
                if manifest_status == 404
                else "无法拉取远端 manifest.json"
            ),
            message=(
                "预检器已扫描目标路径根目录，未找到符合 yoao-extension-manifest/v1 的 manifest.json。"
                if manifest_status == 404
                else f"远端返回 HTTP {manifest_status} 或网络不可达，无法完成清单核验。"
            ),
            recovery_hint="请确认仓库根目录或子路径下存在 manifest.json，且分支/标签名称正确。",
            source_url=raw_url,
            normalized_source=layout.normalized_source,
            files=[
                DetectedPluginFileOut(
                    path="manifest.json",
                    role_label="扩展主清单",
                    required=True,
                    status="missing",
                    size_bytes=0,
                    detail="目标路径下未检测到 manifest.json",
                )
            ],
        )

    try:
        parsed_manifest = _loads_strict_json(
            manifest_bytes, max_bytes=MAX_MANIFEST_BYTES, label="manifest.json"
        )
        manifest = validate_extension_manifest_v1(parsed_manifest)
    except (ValueError, UnicodeDecodeError) as exc:
        return PluginUrlInspectResponse(
            ok=False,
            error_code="manifest_invalid",
            title="manifest.json 未通过 yoao-extension-manifest/v1 校验",
            message=str(exc),
            recovery_hint="可在本地运行 yoao-plugin validate ./manifest.json 或 yoao-plugin-js validate ./manifest.json 定位字段问题。",
            source_url=raw_url,
            normalized_source=layout.normalized_source,
            files=[
                DetectedPluginFileOut(
                    path="manifest.json",
                    role_label="扩展主清单",
                    required=True,
                    status="invalid",
                    size_bytes=len(manifest_bytes),
                    detail=str(exc),
                )
            ],
        )

    files: list[DetectedPluginFileOut] = [
        DetectedPluginFileOut(
            path="manifest.json",
            role_label="扩展主清单",
            required=True,
            status="valid",
            size_bytes=len(manifest_bytes),
            detail=f"通过 {manifest.manifest_schema} 校验（{manifest.extension_point} / {manifest.protocol_version}）",
        )
    ]

    hasher = hashlib.sha256()
    hasher.update(b"manifest.json\0")
    hasher.update(manifest_bytes)

    docs_bytes: dict[str, bytes] = {}
    for doc_spec in PLUGIN_DOC_SPECS:
        try:
            d_code, d_body = await fetcher(
                f"{active_base}/{doc_spec.filename}", MAX_README_BYTES
            )
        except httpx.HTTPError:
            d_code, d_body = 502, b""
        if d_code == 200 and d_body:
            docs_bytes[doc_spec.filename] = d_body
            hasher.update(doc_spec.filename.encode("utf-8") + b"\0")
            hasher.update(d_body)
    append_detected_doc_files(files, docs_bytes)
    docs = decode_plugin_docs(docs_bytes)

    try:
        l_code, l_body = await fetcher(f"{active_base}/LICENSE", MAX_LICENSE_BYTES)
    except httpx.HTTPError:
        l_code, l_body = 502, b""
    if l_code == 200 and l_body:
        hasher.update(b"LICENSE\0")
        hasher.update(l_body)
        files.append(
            DetectedPluginFileOut(
                path="LICENSE",
                role_label="许可证声明",
                required=False,
                status="valid",
                size_bytes=len(l_body),
                detail=f"许可证标识 {manifest.license}",
            )
        )

    icon_url: str | None = None
    declared_icon = manifest.icon
    if declared_icon is not None:
        try:
            i_code, i_body = await fetcher(
                f"{active_base}/{quote(declared_icon)}", MAX_ICON_BYTES + 1
            )
        except httpx.HTTPError:
            i_code, i_body = 502, b""
        if i_code == 200 and i_body:
            try:
                sanitized = sanitize_plugin_icon(i_body, declared_icon)
            except PluginIconError as exc:
                files.append(
                    DetectedPluginFileOut(
                        path=declared_icon,
                        role_label="插件品牌图标",
                        required=False,
                        status="invalid",
                        size_bytes=len(i_body),
                        detail=f"{exc.message}，已自动回退用途默认图标",
                    )
                )
            else:
                if icon_publisher is not None:
                    icon_url = await icon_publisher(sanitized)
                elif db is not None:
                    published = await PluginIconStore.publish(db, sanitized)
                    icon_url = published.icon_url
                else:
                    icon_url = sanitized.icon_url
                hasher.update(declared_icon.encode("utf-8") + b"\0")
                hasher.update(i_body)
                files.append(
                    DetectedPluginFileOut(
                        path=declared_icon,
                        role_label="插件品牌图标",
                        required=False,
                        status="valid",
                        size_bytes=len(i_body),
                        detail=sanitized.detail,
                    )
                )
        else:
            files.append(
                DetectedPluginFileOut(
                    path=declared_icon,
                    role_label="插件品牌图标",
                    required=False,
                    status="missing",
                    size_bytes=0,
                    detail=f"未读取到清单声明的图标 {declared_icon}（HTTP {i_code}），已回退用途默认图标",
                )
            )

    validated_tokens: dict[str, dict[str, str]] | None = None
    if manifest.extension_point == "theme":
        raw_tokens_file = manifest.extension.get("tokens_file", "tokens.json")
        try:
            tokens_file = _validate_safe_relative_path(str(raw_tokens_file))
        except ValueError as exc:
            return PluginUrlInspectResponse(
                ok=False,
                error_code="invalid_tokens_path",
                title="主题令牌文件路径不合法",
                message=str(exc),
                recovery_hint="extension.tokens_file 必须为不含 .. 的规范相对路径，例如 tokens.json。",
                source_url=raw_url,
                normalized_source=layout.normalized_source,
                files=files,
            )
        try:
            t_code, t_body = await fetcher(
                f"{active_base}/{tokens_file}", MAX_TOKENS_BYTES
            )
        except httpx.HTTPError:
            t_code, t_body = 502, b""
        if t_code != 200 or not t_body:
            files.append(
                DetectedPluginFileOut(
                    path=tokens_file,
                    role_label="声明式色板令牌",
                    required=True,
                    status="missing",
                    size_bytes=0,
                    detail=f"未读取到清单声明的 {tokens_file}（HTTP {t_code}）",
                )
            )
            return PluginUrlInspectResponse(
                ok=False,
                error_code="tokens_file_missing",
                title=f"缺少声明式主题文件 {tokens_file}",
                message="yoao-theme/v1 主题扩展必须提供有效的 --sc-* 令牌 JSON 文件。",
                recovery_hint="请检查 manifest.json 中的 extension.tokens_file 是否指向仓库内实际文件。",
                source_url=raw_url,
                normalized_source=layout.normalized_source,
                files=files,
            )
        try:
            parsed_tokens = _loads_strict_json(
                t_body, max_bytes=MAX_TOKENS_BYTES, label=tokens_file
            )
            validated_tokens = validate_theme_tokens_map(parsed_tokens)
        except (ValueError, UnicodeDecodeError) as exc:
            files.append(
                DetectedPluginFileOut(
                    path=tokens_file,
                    role_label="声明式色板令牌",
                    required=True,
                    status="invalid",
                    size_bytes=len(t_body),
                    detail=str(exc),
                )
            )
            return PluginUrlInspectResponse(
                ok=False,
                error_code="tokens_invalid",
                title="主题色板未通过 yoao-theme/v1 安全校验",
                message=str(exc),
                recovery_hint="仅允许 --sc-* 语义变量与安全颜色/长度字面量，禁止 url()、@import 或脚本注入。",
                source_url=raw_url,
                normalized_source=layout.normalized_source,
                files=files,
            )

        for mode_name, mode_tokens in validated_tokens.items():
            card = mode_tokens.get("--sc-card") or mode_tokens.get("--sc-background")
            fg = mode_tokens.get("--sc-foreground")
            if card and fg:
                ratio = _contrast_ratio_hex(fg, card)
                if ratio is not None and ratio < 4.5:
                    files.append(
                        DetectedPluginFileOut(
                            path=tokens_file,
                            role_label="声明式色板令牌",
                            required=True,
                            status="invalid",
                            size_bytes=len(t_body),
                            detail=f"{mode_name} 模式正文对比度仅 {ratio:.2f}:1，低于 WCAG AA 4.5:1 要求",
                        )
                    )
                    return PluginUrlInspectResponse(
                        ok=False,
                        error_code="theme_contrast_failed",
                        title="主题色板未通过 WCAG 2.2 AA 对比度门禁",
                        message=f"{mode_name} 模式 --sc-foreground 与基底对比度为 {ratio:.2f}:1，低于 4.5:1 门槛。",
                        recovery_hint="请提高正文与背景之间的明度对比度后重新检测。",
                        source_url=raw_url,
                        normalized_source=layout.normalized_source,
                        files=files,
                    )

        hasher.update(tokens_file.encode("utf-8") + b"\0")
        hasher.update(t_body)
        files.append(
            DetectedPluginFileOut(
                path=tokens_file,
                role_label="声明式色板令牌",
                required=True,
                status="valid",
                size_bytes=len(t_body),
                detail=f"通过 yoao-theme/v1 白名单与禁注入校验（覆盖模式：{', '.join(validated_tokens.keys())}）",
            )
        )

    content_hash = hasher.hexdigest()
    is_data_only = manifest.extension_point == "theme"
    execution: Literal["data", "container", "direct", "local_process", "stdio"] = "data"
    if is_data_only:
        grants = [
            "仅写入当前登录账号 ui.custom_url_plugins 与 active_theme_plugin 偏好，零脚本执行，零网络出站"
        ]
        execution_summary = "纯声明式数据扩展（yoao-theme/v1，execution: data），不运行任何脚本或进程，全角色免超管审批可直接安装启用。"
    elif manifest.extension_point == "workbench":
        execution = "data"
        grants = [
            "纯前端沙箱工作台面板（yoao-workbench/v1），仅在本地隔离 Worker 中运行预构建脚本",
            "安装需核验 Ed25519 分离签名并单次确认权限，不创建推理实例、服务池或 GPU 占用",
            "项目启用后仅读取获准的当前任务摘要字段，不接触原图、媒体地址或凭据",
        ]
        execution_summary = (
            "纯前端沙箱工作台插件（yoao-workbench/v1），无需部署节点、模型或后端服务。"
        )
    elif manifest.extension_point == "format_adapter":
        execution = "stdio"
        from app.services.mask_formats.stdio_runner import probe_isolation_environment

        env_info = probe_isolation_environment()
        grants = [
            "按作业启动无网受限 stdio 子进程/沙箱（yoao-format-adapter/stdio-v1），仅访问本次输入输出",
            f"第三方执行隔离环境：{env_info.third_party_backend}"
            + (
                ""
                if env_info.third_party_available
                else f"（当前不可用：{env_info.third_party_unavailable_reason}）"
            ),
            "目录收录不授予执行权；确认安装后将固化不可变只读制品",
        ]
        execution_summary = "无网 stdio 格式插件（yoao-format-adapter/stdio-v1），无需独立端口、密钥或容器常驻服务。"
    else:
        ext_mode = manifest.extension.get("execution_mode")
        execution = "direct" if ext_mode == "direct" else "container"
        grants = [
            f"扩展点 {manifest.extension_point}（{manifest.protocol_version}）涉及受管容器或独立 HTTP 端点",
            "安装与启用必须由超级管理员核验审批指纹并在平台实例治理台完成准入",
            "核心不授予插件数据库直连或长期高权限用户 Token",
        ]
        execution_summary = f"隔离服务扩展（execution: {execution}），须由超级管理员核验审批指纹后部署，普通成员可先预览 README 与 manifest.json。"

    raw_fmt_id = (
        manifest.extension.get("format_id")
        if manifest.extension_point == "format_adapter"
        and isinstance(manifest.extension, dict)
        else None
    )
    runtime_format_id = (
        raw_fmt_id.strip()
        if isinstance(raw_fmt_id, str) and raw_fmt_id.strip()
        else None
    )
    can_install = False
    install_ineligible_reason: str | None = None
    if is_data_only:
        can_install = True
    elif manifest.artifact:
        can_install = True
    elif manifest.extension_point in ("format_adapter", "workbench"):
        can_install = True
    else:
        install_ineligible_reason = (
            "该清单未提供带 @sha256: 摘要锁定的受管容器制品，仅可作为目录信息展示。"
        )

    return PluginUrlInspectResponse(
        ok=True,
        source_url=raw_url,
        normalized_source=layout.normalized_source,
        pinned_ref=layout.pinned_ref,
        content_hash=content_hash,
        manifest_sha256=hashlib.sha256(manifest_bytes).hexdigest()
        if manifest.extension_point == "workbench"
        else None,
        execution=execution,
        needs_approval=not is_data_only,
        approval_fingerprint=None if is_data_only else f"ap1-{content_hash[:16]}",
        execution_summary=execution_summary,
        grants=grants,
        can_install=can_install,
        install_ineligible_reason=install_ineligible_reason,
        required_permissions=list(grants),
        artifact_identity=manifest.artifact,
        runtime_format_id=runtime_format_id,
        files=files,
        manifest=manifest,
        raw_manifest_json=json.dumps(parsed_manifest, indent=2, ensure_ascii=False),
        readme_markdown=docs.primary_readme,
        readme_markdown_zh_cn=docs.readme_zh_cn,
        readme_markdown_en=docs.readme_en,
        install_markdown=docs.primary_install,
        install_markdown_zh_cn=docs.install_zh_cn,
        install_markdown_en=docs.install_en,
        theme_tokens=validated_tokens,
        icon_url=icon_url,
    )
