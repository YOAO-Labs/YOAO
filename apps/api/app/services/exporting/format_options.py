from __future__ import annotations

from collections.abc import Mapping, Sequence
from typing import Any

from sqlalchemy.ext.asyncio import AsyncSession

from app.modules.labeling.format_adapter_contract import validate_option_values
from app.services.mask_formats.contracts import FormatDescriptor
from app.services.mask_formats.dynamic_registry import list_format_descriptors


async def resolve_export_format_options(
    db: AsyncSession,
    *,
    media_type: str | None,
    targets: Sequence[str],
    format_options: Mapping[str, Any] | None,
    descriptors: Mapping[str, FormatDescriptor] | None = None,
) -> dict[str, dict[str, Any]]:
    provided_map: Mapping[str, Any] = {} if format_options is None else format_options
    if not isinstance(provided_map, Mapping):
        raise ValueError("format_options must be an object")

    extra_targets = sorted(set(provided_map) - set(targets))
    if extra_targets:
        raise ValueError(f"format_options contains unselected targets: {extra_targets}")

    if descriptors is None:
        descriptor_map: Mapping[str, FormatDescriptor] = {
            descriptor.format_id: descriptor
            for descriptor in await list_format_descriptors(
                db, media_type=media_type, direction="export"
            )
        }
    else:
        descriptor_map = descriptors

    resolved: dict[str, dict[str, Any]] = {}
    for target in targets:
        descriptor = descriptor_map.get(target)
        schema = (
            descriptor.export_capability.options
            if descriptor is not None and descriptor.export_capability is not None
            else {}
        )
        has_required = bool(schema.get("required"))
        if target not in provided_map and not has_required:
            continue
        raw_values = provided_map[target] if target in provided_map else {}
        validated = validate_option_values(schema, raw_values)
        if validated:
            resolved[target] = validated
    return resolved
