"""Effective DB/environment allowlists and runtime readiness for platform plugins."""

from __future__ import annotations

import ipaddress
import re
from collections.abc import Sequence
from dataclasses import dataclass

from sqlalchemy.ext.asyncio import AsyncSession

from app.config import settings
from app.services.mask_formats.dynamic_registry import format_adapter_encryption_key
from app.services.notification_channel_delivery import channel_encryption_key
from app.services.system_settings_service import (
    PLUGIN_ALLOWLIST_KEYS,
    SystemSettingsService,
)

_DOMAIN_LABEL = re.compile(r"^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$")
_IPV4_THIS_NETWORK = ipaddress.IPv4Network("0.0.0.0/8")
_CLOUD_METADATA_IPV4 = ipaddress.IPv4Address("100.100.100.200")
_MAX_ALLOWLIST_ENTRIES = 256
_MAX_ALLOWLIST_ENTRY_LENGTH = 253


@dataclass(frozen=True)
class PluginAllowlistMeta:
    key: str
    group: str
    label: str
    env_var: str
    description: str


PLUGIN_ALLOWLIST_SPECS: tuple[PluginAllowlistMeta, ...] = (
    PluginAllowlistMeta(
        key="inference_plugin_private_host_allowlist",
        group="inference",
        label="直连推理私网主机白名单",
        env_var="INFERENCE_PLUGIN_PRIVATE_HOST_ALLOWLIST",
        description="放行直连推理服务所在内网域名、单 IP 或 CIDR；留空拒绝全部私网地址。",
    ),
    PluginAllowlistMeta(
        key="inference_plugin_loopback_host_allowlist",
        group="inference",
        label="直连推理本机回环白名单",
        env_var="INFERENCE_PLUGIN_LOOPBACK_HOST_ALLOWLIST",
        description="仅本机裸机 venv/conda 直连调试时显式放行（如 127.0.0.1、::1、localhost）。",
    ),
    PluginAllowlistMeta(
        key="format_adapter_host_allowlist",
        group="format_adapter",
        label="格式适配器私网主机白名单",
        env_var="FORMAT_ADAPTER_HOST_ALLOWLIST",
        description="放行外部格式适配器所在私网域名、IP 或 CIDR；留空仅允许公网 HTTPS。",
    ),
    PluginAllowlistMeta(
        key="format_adapter_loopback_host_allowlist",
        group="format_adapter",
        label="格式适配器本机回环白名单",
        env_var="FORMAT_ADAPTER_LOOPBACK_HOST_ALLOWLIST",
        description="仅本机调试直连格式适配器时显式放行（如 127.0.0.1、::1、localhost）；不自动放行明文 HTTP。",
    ),
    PluginAllowlistMeta(
        key="format_adapter_allow_insecure_http_hosts",
        group="format_adapter",
        label="格式适配器明文 HTTP 主机",
        env_var="FORMAT_ADAPTER_ALLOW_INSECURE_HTTP_HOSTS",
        description="仅对可信内网/容器网主机放行 http://；留空强制 HTTPS。",
    ),
    PluginAllowlistMeta(
        key="notification_channel_host_allowlist",
        group="notification_channel",
        label="通知渠道私网主机白名单",
        env_var="NOTIFICATION_CHANNEL_HOST_ALLOWLIST",
        description="放行外部通知渠道网关所在私网域名、IP 或 CIDR；留空仅允许公网 HTTPS。",
    ),
    PluginAllowlistMeta(
        key="notification_channel_allow_insecure_http_hosts",
        group="notification_channel",
        label="通知渠道明文 HTTP 主机",
        env_var="NOTIFICATION_CHANNEL_ALLOW_INSECURE_HTTP_HOSTS",
        description="仅对可信内网/容器网主机放行 http://；留空强制 HTTPS。",
    ),
    PluginAllowlistMeta(
        key="personal_notification_egress_host_allowlist",
        group="notification_channel",
        label="个人自定义 Webhook 公网域名白名单",
        env_var="PERSONAL_NOTIFICATION_EGRESS_HOST_ALLOWLIST",
        description="放行个人自定义 HTTPS Webhook 与自建 Bark 所指向的公网域名（仅限公网 HTTPS，禁止私网与回环地址）；留空拒绝自定义域名。",
    ),
    PluginAllowlistMeta(
        key="plugin_catalog_source_host_allowlist",
        group="catalog",
        label="URL 第三方插件源白名单",
        env_var="PLUGIN_CATALOG_SOURCE_HOST_ALLOWLIST",
        description="放行内网 GitLab/Gitea 或内部清单服务器用于插件市场 URL 预检；留空仅允许公网 HTTPS。",
    ),
)

PLUGIN_ALLOWLIST_META_BY_KEY: dict[str, PluginAllowlistMeta] = {
    spec.key: spec for spec in PLUGIN_ALLOWLIST_SPECS
}


def _unwrap_ip(
    address: ipaddress.IPv4Address | ipaddress.IPv6Address,
) -> ipaddress.IPv4Address | ipaddress.IPv6Address:
    if isinstance(address, ipaddress.IPv6Address) and address.ipv4_mapped is not None:
        return address.ipv4_mapped
    return address


def _normalize_single_entry(
    entry: str, *, allow_loopback: bool, public_only: bool = False
) -> str:
    value = entry.strip()
    if not value:
        return ""
    if len(value) > _MAX_ALLOWLIST_ENTRY_LENGTH:
        raise ValueError("白名单条目长度不能超过 253 个字符")
    if "://" in value:
        raise ValueError("条目不能包含 URL scheme，请仅填写主机名、IP 或 CIDR")
    if "*" in value:
        raise ValueError("不支持 * 通配符，后缀域名请写成 .example.com")
    try:
        addr = _unwrap_ip(ipaddress.ip_address(value))
        if addr.is_loopback:
            if not allow_loopback:
                raise ValueError("该白名单不允许放行回环地址（127.0.0.1 / ::1）")
            return str(addr)
        if public_only and (addr.is_private or not addr.is_global):
            raise ValueError("个人通知公网白名单禁止放行私网或非公网 IP 地址")
        if (
            (
                isinstance(addr, ipaddress.IPv4Address)
                and (addr in _IPV4_THIS_NETWORK or addr == _CLOUD_METADATA_IPV4)
            )
            or addr.is_link_local
            or addr.is_multicast
            or addr.is_unspecified
            or addr.is_reserved
        ):
            raise ValueError(
                "禁止放行链路本地、云元数据、0.0.0.0/8、多播、未指定或保留网段地址"
            )
        return str(addr)
    except ValueError as exc:
        if "禁止放行" in str(exc) or "不允许放行" in str(exc):
            raise
    if "/" in value:
        if public_only:
            raise ValueError(
                "个人通知公网白名单仅支持公网域名或单个公网 IP，不支持 CIDR 网段"
            )
        try:
            net = ipaddress.ip_network(value, strict=False)
        except ValueError as exc:
            raise ValueError("CIDR 格式无效") from exc
        if net.is_loopback:
            if not allow_loopback:
                raise ValueError("该白名单不允许放行回环网段 CIDR")
            return str(net)
        if (
            (
                isinstance(net, ipaddress.IPv4Network)
                and (net.overlaps(_IPV4_THIS_NETWORK) or _CLOUD_METADATA_IPV4 in net)
            )
            or net.is_link_local
            or net.is_multicast
            or net.is_unspecified
            or net.is_reserved
        ):
            raise ValueError(
                "禁止放行链路本地、云元数据、0.0.0.0/8、多播、未指定或保留网段 CIDR"
            )
        return str(net)
    if ":" in value or "\\" in value:
        raise ValueError("域名条目不能包含端口或路径")
    suffix = value.startswith(".")
    domain = (value[1:] if suffix else value).rstrip(".")
    if not domain:
        raise ValueError("后缀域名不能为空")
    try:
        ascii_domain = domain.encode("idna").decode("ascii").lower()
    except UnicodeError as exc:
        raise ValueError("域名格式无效") from exc
    if len(ascii_domain) > _MAX_ALLOWLIST_ENTRY_LENGTH or any(
        not _DOMAIN_LABEL.fullmatch(label) for label in ascii_domain.split(".")
    ):
        raise ValueError("域名格式无效")
    if (
        ascii_domain == "localhost" or ascii_domain.endswith(".localhost")
    ) and not allow_loopback:
        raise ValueError("该白名单不允许放行 localhost")
    if public_only and "." not in ascii_domain:
        raise ValueError("个人通知公网白名单域名必须包含完整公网后缀")
    return f".{ascii_domain}" if suffix else ascii_domain


def normalize_plugin_allowlist(key: str, entries: Sequence[str]) -> list[str]:
    if key not in PLUGIN_ALLOWLIST_KEYS:
        raise ValueError(f"不支持的插件白名单键: {key}")
    if len(entries) > _MAX_ALLOWLIST_ENTRIES:
        raise ValueError(f"白名单最多允许 {_MAX_ALLOWLIST_ENTRIES} 条")
    allow_loopback = key in {
        "inference_plugin_loopback_host_allowlist",
        "format_adapter_loopback_host_allowlist",
        "format_adapter_allow_insecure_http_hosts",
    }
    public_only = key == "personal_notification_egress_host_allowlist"
    normalized: list[str] = []
    seen: set[str] = set()
    for raw in entries:
        if not isinstance(raw, str):
            raise ValueError("白名单条目必须为字符串")
        item = _normalize_single_entry(
            raw, allow_loopback=allow_loopback, public_only=public_only
        )
        if item and item not in seen:
            seen.add(item)
            normalized.append(item)
    return normalized


async def get_effective_plugin_allowlist(db: AsyncSession, key: str) -> list[str]:
    raw = await SystemSettingsService.get(db, key)
    if not isinstance(raw, list):
        return []
    return normalize_plugin_allowlist(key, [str(entry) for entry in raw])


async def get_plugin_catalog_allowlisted_hosts(db: AsyncSession) -> frozenset[str]:
    entries = await get_effective_plugin_allowlist(
        db, "plugin_catalog_source_host_allowlist"
    )
    return frozenset(entries)


async def get_inference_plugin_allowlists(
    db: AsyncSession,
) -> tuple[list[str], list[str]]:
    private_hosts = await get_effective_plugin_allowlist(
        db, "inference_plugin_private_host_allowlist"
    )
    loopback_hosts = await get_effective_plugin_allowlist(
        db, "inference_plugin_loopback_host_allowlist"
    )
    return private_hosts, loopback_hosts


async def get_format_adapter_allowlists(
    db: AsyncSession,
) -> tuple[list[str], list[str]]:
    hosts = await get_effective_plugin_allowlist(db, "format_adapter_host_allowlist")
    insecure = await get_effective_plugin_allowlist(
        db, "format_adapter_allow_insecure_http_hosts"
    )
    return hosts, insecure


async def get_format_adapter_egress_policy(
    db: AsyncSession,
) -> tuple[list[str], list[str], list[str], str]:
    hosts = await get_effective_plugin_allowlist(db, "format_adapter_host_allowlist")
    loopback = await get_effective_plugin_allowlist(
        db, "format_adapter_loopback_host_allowlist"
    )
    insecure = await get_effective_plugin_allowlist(
        db, "format_adapter_allow_insecure_http_hosts"
    )
    profile = get_effective_format_adapter_security_profile()
    return hosts, loopback, insecure, profile


def get_effective_format_adapter_security_profile() -> str:
    return get_effective_inference_security_profile()


async def get_notification_channel_allowlists(
    db: AsyncSession,
) -> tuple[list[str], list[str]]:
    hosts = await get_effective_plugin_allowlist(
        db, "notification_channel_host_allowlist"
    )
    insecure = await get_effective_plugin_allowlist(
        db, "notification_channel_allow_insecure_http_hosts"
    )
    return hosts, insecure


async def get_personal_notification_egress_allowlist(db: AsyncSession) -> list[str]:
    return await get_effective_plugin_allowlist(
        db, "personal_notification_egress_host_allowlist"
    )


def get_effective_inference_security_profile() -> str:
    from yoao_inference.host_guard import effective_inference_security_profile

    return effective_inference_security_profile(
        settings.plugin_security_profile,
        lan_policy_enabled=settings.plugin_lan_policy_enabled,
    )


def read_plugin_runtime_readiness() -> dict[str, object]:
    from app.config import resolve_optional_secret
    from yoao_inference.plugin_credential_crypto import (
        resolve_runtime_inference_plugin_key,
    )

    def _has_key(loader) -> bool:
        try:
            return bool(loader())
        except Exception:
            return False

    def _inference_key() -> str:
        return (
            resolve_optional_secret(
                settings.inference_plugin_encryption_key,
                settings.inference_plugin_encryption_key_file,
                "INFERENCE_PLUGIN_ENCRYPTION_KEY",
            )
            or resolve_runtime_inference_plugin_key()
        )

    return {
        "format_adapter_encryption_key_configured": _has_key(
            format_adapter_encryption_key
        ),
        "notification_channel_encryption_key_configured": _has_key(
            channel_encryption_key
        ),
        "inference_plugin_encryption_key_configured": _has_key(_inference_key),
        "plugin_security_profile": str(settings.plugin_security_profile),
        "plugin_lan_policy_enabled": bool(settings.plugin_lan_policy_enabled),
        "effective_inference_security_profile": get_effective_inference_security_profile(),
        "effective_format_adapter_security_profile": get_effective_format_adapter_security_profile(),
        "plugin_security_profile_source": "deployment",
        "training_enabled": bool(settings.training_enabled),
        "training_heartbeat_timeout_seconds": int(
            settings.training_heartbeat_timeout_seconds
        ),
        "notification_channel_verify_rate_limit_per_minute": int(
            settings.notification_channel_verify_rate_limit_per_minute
        ),
        "notification_channel_sweep_interval_seconds": int(
            settings.notification_channel_sweep_interval_seconds
        ),
    }
