from __future__ import annotations

from collections.abc import Sequence
from datetime import datetime, timezone
from typing import Any, cast
import uuid

from sqlalchemy.ext.asyncio import AsyncSession

from app.modules.labeling.format_adapter_contract import (
    BUILTIN_FORMAT_GROUPS,
    BuiltinFormatState,
    BuiltinFormatVariant,
    FORMAT_ADAPTER_PROTOCOL_V2,
    FormatAdapterPluginRecord,
    FormatAdapterPluginSecret,
    builtin_format_disable_blocker_reason,
)
from app.modules.labeling.format_adapter_security import (
    FormatAdapterHostDenied,
    FormatAdapterHttpClient,
    decrypt_adapter_token,
    endpoint_allows_unauthenticated_lan,
)
from app.modules.labeling.format_adapter_store_postgres import (
    FormatAdapterStoreError,
    FormatAdapterStorePostgresData,
)

from app.config import resolve_optional_secret, settings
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
    return resolve_optional_secret(
        settings.format_adapter_encryption_key,
        settings.format_adapter_encryption_key_file,
        "FORMAT_ADAPTER_ENCRYPTION_KEY",
    )


def build_format_adapter_http_client(
    *,
    host_allowlist: Sequence[str] | None = None,
    loopback_host_allowlist: Sequence[str] | None = None,
    allow_insecure_http_hosts: Sequence[str] | None = None,
    security_profile: str | None = None,
) -> FormatAdapterHttpClient:
    from app.services.plugin_egress_settings import (
        get_effective_format_adapter_security_profile,
    )

    return FormatAdapterHttpClient(
        host_allowlist=(
            settings.format_adapter_host_allowlist
            if host_allowlist is None
            else host_allowlist
        ),
        loopback_host_allowlist=(
            settings.format_adapter_loopback_host_allowlist
            if loopback_host_allowlist is None
            else loopback_host_allowlist
        ),
        allow_insecure_http_hosts=(
            settings.format_adapter_allow_insecure_http_hosts
            if allow_insecure_http_hosts is None
            else allow_insecure_http_hosts
        ),
        security_profile=(
            get_effective_format_adapter_security_profile()
            if security_profile is None
            else security_profile
        ),
    )


def descriptor_from_plugin(
    plugin: FormatAdapterPluginRecord | FormatAdapterPluginSecret,
    *,
    allow_export: bool = True,
) -> FormatDescriptor:
    caps = set(plugin.capabilities)
    source_tier: FormatSourceTier = (
        plugin.source_tier
        if isinstance(plugin, FormatAdapterPluginRecord)
        else "third_party"
    )
    description = (
        plugin.description if isinstance(plugin, FormatAdapterPluginRecord) else None
    )
    media_types = frozenset(cast(Sequence[FormatMediaType], plugin.media_types))
    if plugin.protocol_version == FORMAT_ADAPTER_PROTOCOL_V2:
        import_spec = plugin.import_spec or {}
        export_spec = plugin.export_spec or {}
        group = None if plugin.group in BUILTIN_FORMAT_GROUPS else plugin.group
        group_label = (plugin.group_label or plugin.group) if group else None
        group_description = plugin.group_description if group else None
        import_capability = (
            FormatImportCapability(
                targets=["annotations"],
                accept=list(import_spec.get("accept") or []),
                options=dict(import_spec.get("options") or {}),
            )
            if "import" in caps
            else None
        )
        export_capability = (
            FormatExportCapability(
                options=dict(export_spec.get("options") or {}),
                includes_media=bool(export_spec.get("includes_media", False)),
            )
            if allow_export and "export" in caps
            else None
        )
    else:
        options = dict(plugin.option_schema or {})
        group = None
        group_label = None
        group_description = None
        import_capability = (
            FormatImportCapability(
                targets=["annotations"],
                accept=[],
                options=dict(options),
            )
            if "import" in caps
            else None
        )
        export_capability = (
            FormatExportCapability(
                options=dict(options),
            )
            if allow_export and "export" in caps
            else None
        )
    return FormatDescriptor(
        format_id=plugin.format_id,
        label=plugin.display_name,
        description=description,
        group=group,
        group_label=group_label,
        group_description=group_description,
        source_tier=source_tier,
        runtime="remote",
        adapter_version=plugin.adapter_version,
        manifest_version=plugin.manifest_version,
        media_types=media_types,
        import_capability=import_capability,
        export_capability=export_capability,
    )


_BUILTIN_EPOCH = datetime(1970, 1, 1, tzinfo=timezone.utc)


def _builtin_option_schema(descriptor: FormatDescriptor) -> dict[str, Any]:
    merged_properties: dict[str, Any] = {}
    merged_required: list[str] = []
    for capability in (descriptor.import_capability, descriptor.export_capability):
        if capability is None or not capability.options:
            continue
        props = capability.options.get("properties")
        if isinstance(props, dict):
            for key, spec in props.items():
                if key not in merged_properties:
                    merged_properties[key] = dict(spec)
        req = capability.options.get("required")
        if isinstance(req, list):
            for key in req:
                if key not in merged_required:
                    merged_required.append(key)
    if not merged_properties:
        return {}
    schema: dict[str, Any] = {
        "type": "object",
        "additionalProperties": False,
        "properties": merged_properties,
    }
    if merged_required:
        schema["required"] = merged_required
    return schema


_REPRESENTATIVES = {"png-mask": "indexed-png", "native-json": "native_json"}


def _family_id(descriptor: FormatDescriptor) -> str:
    key = descriptor.group or descriptor.format_id
    return _REPRESENTATIVES.get(key, key)


_FAMILIES: dict[str, list[FormatDescriptor]] = {}
for _adapter in registry.list():
    _descriptor = _adapter.descriptor
    _FAMILIES.setdefault(_family_id(_descriptor), []).append(_descriptor)


def _capabilities(descriptor: FormatDescriptor) -> list[str]:
    return [
        *(["import"] if descriptor.import_capability is not None else []),
        *(["export"] if descriptor.export_capability is not None else []),
    ]


def _family_state(
    members: list[FormatDescriptor], states: dict[str, BuiltinFormatState]
) -> BuiltinFormatState | None:
    rows = [states[d.format_id] for d in members if d.format_id in states]
    if any(d.required_by for d in members):
        rows = [row for row in rows if row.status == "active"]
    return max(
        rows,
        key=lambda row: (row.status == "disabled", row.revision, row.updated_at),
        default=None,
    )


def builtin_format_record(
    descriptor: FormatDescriptor,
    states: dict[str, BuiltinFormatState],
) -> FormatAdapterPluginRecord:
    members = _FAMILIES[_family_id(descriptor)]
    state = _family_state(members, states)
    required_by = sorted({item for d in members for item in d.required_by})
    variants = [
        BuiltinFormatVariant(
            format_id=d.format_id,
            label=d.label,
            media_types=sorted(d.media_types),
            capabilities=_capabilities(d),
        )
        for d in members
        if len(members) > 1 and d.format_id != "yolo"
    ]
    capabilities = sorted(
        {cap for d in members for cap in _capabilities(d)}, reverse=True
    )
    updated_at = state.updated_at if state is not None else _BUILTIN_EPOCH
    return FormatAdapterPluginRecord(
        id=uuid.uuid5(
            uuid.NAMESPACE_URL, f"yoao:builtin-format:{descriptor.format_id}"
        ),
        format_id=descriptor.format_id,
        display_name="Ultralytics YOLO"
        if descriptor.group == "yolo"
        else descriptor.group_label or descriptor.label,
        description=descriptor.group_description or descriptor.description,
        homepage=None,
        source_tier="builtin",
        mode="builtin",
        status=state.status if state is not None else "active",
        revision=state.revision if state is not None else 1,
        endpoint_url="",
        protocol_version="yoao-format-adapter/builtin",
        adapter_version=descriptor.adapter_version,
        manifest_version=descriptor.manifest_version,
        media_types=sorted({m for d in members for m in d.media_types}),
        variants=variants,
        capabilities=capabilities,
        option_schema=_builtin_option_schema(descriptor),
        manifest=None,
        required_by=required_by,
        can_disable=not bool(required_by),
        disable_blocker_reason=builtin_format_disable_blocker_reason(required_by),
        created_at=_BUILTIN_EPOCH,
        updated_at=updated_at,
        disabled_at=state.disabled_at if state is not None else None,
        retired_at=None,
    )


async def _builtin_states(
    store: FormatAdapterStorePostgresData,
) -> dict[str, BuiltinFormatState]:
    return {row.format_id: row for row in await store.list_builtin_states()}


async def list_disabled_builtin_format_ids(db: AsyncSession) -> frozenset[str]:
    states = await _builtin_states(FormatAdapterStorePostgresData(db))
    return frozenset(
        d.format_id
        for members in _FAMILIES.values()
        if (state := _family_state(members, states)) and state.status == "disabled"
        for d in members
    )


async def is_builtin_format_disabled(db: AsyncSession, format_id: str) -> bool:
    return format_id in await list_disabled_builtin_format_ids(db)


async def list_builtin_format_records(
    db: AsyncSession,
    *,
    store: FormatAdapterStorePostgresData | None = None,
) -> list[FormatAdapterPluginRecord]:
    resolved_store = store or FormatAdapterStorePostgresData(db)
    states = await _builtin_states(resolved_store)
    return [
        builtin_format_record(registry.get(key).descriptor, states)
        for key in _FAMILIES
        if key != "voc"
    ]


async def get_builtin_record(
    store: FormatAdapterStorePostgresData,
    descriptor: FormatDescriptor,
) -> FormatAdapterPluginRecord:
    return builtin_format_record(descriptor, await _builtin_states(store))


async def transition_builtin_family(
    store: FormatAdapterStorePostgresData,
    descriptor: FormatDescriptor,
    expected_revision: int,
    target_status: str,
) -> FormatAdapterPluginRecord:
    states = await _builtin_states(store)
    current = builtin_format_record(descriptor, states)
    if target_status == "disabled" and not current.can_disable:
        raise FormatAdapterStoreError("builtin_format_required")
    if current.revision != expected_revision:
        raise FormatAdapterStoreError("format_adapter_revision_conflict")
    if current.status == target_status:
        raise FormatAdapterStoreError("format_adapter_status_unchanged")
    for member in _FAMILIES[_family_id(descriptor)]:
        key = member.format_id
        previous = states.get(key)
        if (previous.status if previous else "active") == target_status:
            continue
        states[key] = await store.transition_builtin_state(
            {
                "format_id": key,
                "expected_revision": previous.revision if previous else 1,
                "target_status": target_status,
            }
        )
    return builtin_format_record(descriptor, states)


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
    disabled_builtin_ids = await list_disabled_builtin_format_ids(db)
    builtins = [
        adapter.descriptor
        for adapter in registry.list(
            media_type=media_type,
            direction=direction,
            target=target,
        )
        if adapter.descriptor.format_id not in disabled_builtin_ids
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
        if await is_builtin_format_disabled(db, format_id):
            raise ValueError(f"format adapter disabled: {format_id}")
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
    from app.services.plugin_egress_settings import get_format_adapter_egress_policy

    (
        host_allowlist,
        loopback_allowlist,
        insecure_hosts,
        security_profile,
    ) = await get_format_adapter_egress_policy(db)
    if secret.auth_method == "none":
        lan_exempt = endpoint_allows_unauthenticated_lan(
            secret.endpoint_url,
            host_allowlist=host_allowlist,
            loopback_host_allowlist=loopback_allowlist,
            allow_insecure_http_hosts=insecure_hosts,
            security_profile=security_profile,
        )
        if not lan_exempt:
            raise FormatAdapterHostDenied(
                "strict_mode_requires_auth: 当前处于严格安全模式或目标非局域网地址，原免令牌格式适配器已阻止调用，请重新配置访问令牌"
            )
        auth_token: str | None = None
    else:
        if not secret.auth_token_ciphertext:
            raise ValueError(f"format adapter credentials unavailable: {format_id}")
        auth_token = decrypt_adapter_token(
            secret.auth_token_ciphertext,
            format_adapter_encryption_key(),
        )
    installation_id = str(secret.installation_id or plugin.installation_id or plugin.id)
    return RemoteFormatAdapter(
        descriptor_from_plugin(secret),
        endpoint_url=secret.endpoint_url,
        auth_token=auth_token,
        client=build_format_adapter_http_client(
            host_allowlist=host_allowlist,
            loopback_host_allowlist=loopback_allowlist,
            allow_insecure_http_hosts=insecure_hosts,
            security_profile=security_profile,
        ),
        protocol_version=secret.protocol_version,
        installation_id=installation_id,
        installation_revision=secret.revision,
    )
