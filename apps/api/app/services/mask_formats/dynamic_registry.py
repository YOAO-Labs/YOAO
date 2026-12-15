from __future__ import annotations

from collections.abc import Sequence
from pathlib import Path
from typing import cast

from sqlalchemy.ext.asyncio import AsyncSession

from app.modules.labeling.format_adapter_contract import (
    FormatAdapterPluginRecord,
    FormatAdapterPluginSecret,
)
from app.modules.labeling.format_adapter_security import (
    FormatAdapterHttpClient,
    decrypt_adapter_token,
)
from app.modules.labeling.format_adapter_store_postgres import (
    FormatAdapterStorePostgresData,
)

from app.config import settings
from app.schemas.mask_format import (
    FormatExportCapability,
    FormatImportCapability,
    FormatImportTarget,
    FormatMediaType,
    FormatSourceTier,
    MaskFormatDirection,
)
from app.services.mask_formats.catalog import registry
from app.services.mask_formats.contracts import (
    FormatDescriptor,
    MaskFormatAdapter,
)
from app.services.mask_formats.remote_adapter import RemoteFormatAdapter


def format_adapter_encryption_key() -> str:
    if settings.format_adapter_encryption_key:
        return settings.format_adapter_encryption_key.strip()
    if settings.format_adapter_encryption_key_file:
        return (
            Path(settings.format_adapter_encryption_key_file)
            .read_text(encoding="utf-8")
            .strip()
        )
    return ""


def build_format_adapter_http_client(
    *,
    host_allowlist: Sequence[str] | None = None,
    allow_insecure_http_hosts: Sequence[str] | None = None,
) -> FormatAdapterHttpClient:
    return FormatAdapterHttpClient(
        host_allowlist=(
            settings.format_adapter_host_allowlist
            if host_allowlist is None
            else host_allowlist
        ),
        allow_insecure_http_hosts=(
            settings.format_adapter_allow_insecure_http_hosts
            if allow_insecure_http_hosts is None
            else allow_insecure_http_hosts
        ),
    )


def descriptor_from_plugin(
    plugin: FormatAdapterPluginRecord | FormatAdapterPluginSecret,
    *,
    allow_export: bool = True,
) -> FormatDescriptor:
    caps = set(plugin.capabilities)
    options = dict(plugin.option_schema or {})
    source_tier: FormatSourceTier = (
        plugin.source_tier
        if isinstance(plugin, FormatAdapterPluginRecord)
        else "third_party"
    )
    description = (
        plugin.description if isinstance(plugin, FormatAdapterPluginRecord) else None
    )
    media_types = frozenset(cast(Sequence[FormatMediaType], plugin.media_types))
    return FormatDescriptor(
        format_id=plugin.format_id,
        label=plugin.display_name,
        description=description,
        source_tier=source_tier,
        runtime="remote",
        adapter_version=plugin.adapter_version,
        manifest_version=plugin.manifest_version,
        media_types=media_types,
        import_capability=(
            FormatImportCapability(
                targets=["annotations"],
                accept=[],
                options=dict(options),
            )
            if "import" in caps
            else None
        ),
        export_capability=(
            FormatExportCapability(
                options=dict(options),
            )
            if allow_export and "export" in caps
            else None
        ),
    )


def _matches_filters(
    descriptor: FormatDescriptor,
    *,
    direction: MaskFormatDirection | None = None,
    target: FormatImportTarget | None = None,
) -> bool:
    if direction == "export":
        return descriptor.export_capability is not None
    if direction == "import" or target is not None:
        return descriptor.import_capability is not None and (
            target is None or target in descriptor.import_capability.targets
        )
    return True


async def list_format_descriptors(
    db: AsyncSession,
    *,
    media_type: str | None = None,
    direction: MaskFormatDirection | None = None,
    target: FormatImportTarget | None = None,
) -> list[FormatDescriptor]:
    if direction == "export" and target is not None:
        raise ValueError("target filter only applies to import formats")
    builtins = [
        adapter.descriptor
        for adapter in registry.list(
            media_type=media_type,
            direction=direction,
            target=target,
        )
    ]
    builtin_ids = {adapter.descriptor.format_id for adapter in registry.list()}
    seen = {descriptor.format_id for descriptor in builtins}
    plugins = await FormatAdapterStorePostgresData(db).list_plugins(
        include_retired=False
    )
    plugin_descriptors: list[FormatDescriptor] = []
    for plugin in plugins:
        if plugin.status != "active":
            continue
        if media_type is not None and media_type not in plugin.media_types:
            continue
        if plugin.format_id in builtin_ids or plugin.format_id in seen:
            continue
        allow_export = (
            media_type == "image"
            if media_type is not None
            else "image" in plugin.media_types
        )
        has_import = "import" in plugin.capabilities
        has_export = allow_export and "export" in plugin.capabilities
        if not has_import and not has_export:
            continue
        descriptor = descriptor_from_plugin(plugin, allow_export=allow_export)
        if not _matches_filters(descriptor, direction=direction, target=target):
            continue
        seen.add(descriptor.format_id)
        plugin_descriptors.append(descriptor)
    plugin_descriptors.sort(key=lambda descriptor: descriptor.format_id)
    return [*builtins, *plugin_descriptors]


async def is_active_export_plugin(
    db: AsyncSession,
    format_id: str,
    *,
    media_type: str | None = None,
) -> bool:
    plugin = await FormatAdapterStorePostgresData(db).get_plugin(format_id)
    if plugin is None or plugin.status != "active":
        return False
    if "export" not in plugin.capabilities:
        return False
    return media_type is None or media_type in plugin.media_types


async def resolve_format_adapter(
    db: AsyncSession,
    format_id: str,
    *,
    target: FormatImportTarget | None = None,
) -> MaskFormatAdapter:
    try:
        adapter = registry.get(format_id)
    except ValueError:
        adapter = None
    if adapter is not None:
        if target is not None and (
            adapter.descriptor.import_capability is None
            or target not in adapter.descriptor.import_capability.targets
        ):
            raise ValueError(f"format_import_target_unsupported:{format_id}:{target}")
        return adapter

    store = FormatAdapterStorePostgresData(db)
    plugin = await store.get_plugin(format_id)
    if plugin is None or plugin.status != "active":
        raise ValueError(f"unsupported format adapter: {format_id}")
    descriptor = descriptor_from_plugin(plugin)
    if target is not None and (
        descriptor.import_capability is None
        or target not in descriptor.import_capability.targets
    ):
        raise ValueError(f"format_import_target_unsupported:{format_id}:{target}")

    secret = await store.open_secret(format_id)
    if secret is None or secret.status != "active":
        raise ValueError(f"unsupported format adapter: {format_id}")
    if not secret.auth_token_ciphertext:
        raise ValueError(f"format adapter credentials unavailable: {format_id}")
    auth_token = decrypt_adapter_token(
        secret.auth_token_ciphertext,
        format_adapter_encryption_key(),
    )
    from app.services.plugin_egress_settings import get_format_adapter_allowlists

    host_allowlist, insecure_hosts = await get_format_adapter_allowlists(db)
    return RemoteFormatAdapter(
        descriptor_from_plugin(secret),
        endpoint_url=secret.endpoint_url,
        auth_token=auth_token,
        client=build_format_adapter_http_client(
            host_allowlist=host_allowlist,
            allow_insecure_http_hosts=insecure_hosts,
        ),
    )
