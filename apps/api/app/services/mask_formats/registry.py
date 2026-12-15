from __future__ import annotations

from collections.abc import Iterable

from app.schemas.mask_format import FormatImportTarget, MaskFormatDirection
from app.services.mask_formats.contracts import MaskFormatAdapter


class MaskFormatRegistry:
    def __init__(self) -> None:
        self._adapters: dict[str, MaskFormatAdapter] = {}

    def register(self, adapter: MaskFormatAdapter) -> None:
        format_id = adapter.descriptor.format_id
        if format_id in self._adapters:
            raise RuntimeError(f"duplicate mask format adapter: {format_id}")
        self._adapters[format_id] = adapter

    def get(self, format_id: str) -> MaskFormatAdapter:
        try:
            return self._adapters[format_id]
        except KeyError as exc:
            raise ValueError(f"unsupported format adapter: {format_id}") from exc

    def list(
        self,
        *,
        media_type: str | None = None,
        direction: MaskFormatDirection | None = None,
        target: FormatImportTarget | None = None,
        ui_only: bool = False,
    ) -> list[MaskFormatAdapter]:
        if direction == "export" and target is not None:
            raise ValueError("target filter only applies to import formats")
        rows: Iterable[MaskFormatAdapter] = self._adapters.values()
        if media_type is not None:
            rows = (row for row in rows if media_type in row.descriptor.media_types)
        if direction == "export":
            rows = (
                row
                for row in rows
                if row.descriptor.export_capability is not None
                and (not ui_only or row.descriptor.export_capability.ui_visible)
            )
        elif direction == "import" or target is not None:
            rows = (
                row
                for row in rows
                if row.descriptor.import_capability is not None
                and (
                    target is None or target in row.descriptor.import_capability.targets
                )
            )
        return list(rows)

    def versions(self, format_ids: Iterable[str]) -> dict[str, dict[str, str]]:
        return {
            format_id: {
                "adapter_version": self.get(format_id).descriptor.adapter_version,
                "manifest_version": self.get(format_id).descriptor.manifest_version,
            }
            for format_id in sorted(set(format_ids))
        }
