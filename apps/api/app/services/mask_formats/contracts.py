from __future__ import annotations

import hashlib
import json
import uuid
from collections.abc import AsyncIterator, Awaitable, Callable, Mapping, Sequence
from dataclasses import dataclass, field
from types import MappingProxyType
from typing import Any, Protocol

from app.modules.labeling.format_adapter_contract import (
    FORMAT_ADAPTER_MEDIA_TYPES,
    FORMAT_ID_PATTERN,
)
from app.schemas.mask_format import (
    FormatDescriptorOut,
    FormatExportCapability,
    FormatHostPanel,
    FormatImportCapability,
    FormatImportTarget,
    FormatMediaType,
    FormatRuntime,
    FormatSourceTier,
    MaskFormatPlan,
)


def canonical_digest(value: Any) -> str:
    encoded = json.dumps(
        value,
        sort_keys=True,
        separators=(",", ":"),
        ensure_ascii=False,
        default=str,
    ).encode("utf-8")
    return hashlib.sha256(encoded).hexdigest()


@dataclass(frozen=True)
class FormatMediaOverride:
    label: str | None = None
    description: str | None = None
    export_host_panels: tuple[FormatHostPanel, ...] | None = None

    def __post_init__(self) -> None:
        if self.export_host_panels is not None and len(
            set(self.export_host_panels)
        ) != len(self.export_host_panels):
            raise ValueError("media override export_host_panels must be unique")


@dataclass(frozen=True)
class FormatDescriptor:
    format_id: str
    label: str
    adapter_version: str
    manifest_version: str
    media_types: frozenset[FormatMediaType]
    source_tier: FormatSourceTier = "builtin"
    runtime: FormatRuntime = "in_process"
    description: str | None = None
    group: str | None = None
    group_label: str | None = None
    group_description: str | None = None
    import_capability: FormatImportCapability | None = None
    export_capability: FormatExportCapability | None = None
    required_by: frozenset[str] = frozenset()
    media_overrides: Mapping[FormatMediaType, FormatMediaOverride] = field(
        default_factory=dict
    )

    def __post_init__(self) -> None:
        if not FORMAT_ID_PATTERN.fullmatch(self.format_id):
            raise ValueError(f"invalid format_id: {self.format_id!r}")
        if not self.media_types or not self.media_types.issubset(
            FORMAT_ADAPTER_MEDIA_TYPES
        ):
            raise ValueError(
                f"invalid media_types for {self.format_id}: {sorted(self.media_types)}"
            )
        if self.import_capability is None and self.export_capability is None:
            raise ValueError(
                f"format {self.format_id} must declare import or export capability"
            )
        if self.group is not None:
            if not self.group.strip() or not (
                self.group_label and self.group_label.strip()
            ):
                raise ValueError(
                    f"format {self.format_id} group requires non-empty group and group_label"
                )
        elif self.group_label is not None or self.group_description is not None:
            raise ValueError(
                f"format {self.format_id} group_label and group_description require group"
            )
        extra_media = set(self.media_overrides) - self.media_types
        if extra_media:
            raise ValueError(
                f"format {self.format_id} media_overrides contain unsupported media types: "
                f"{sorted(extra_media)}"
            )
        if (
            any(
                override.export_host_panels is not None
                for override in self.media_overrides.values()
            )
            and self.export_capability is None
        ):
            raise ValueError(
                f"format {self.format_id} export_host_panels override requires export_capability"
            )
        object.__setattr__(
            self, "media_overrides", MappingProxyType(dict(self.media_overrides))
        )

    def to_out(
        self, *, media_type: FormatMediaType | None = None
    ) -> FormatDescriptorOut:
        override = (
            self.media_overrides.get(media_type) if media_type is not None else None
        )
        label = (
            override.label
            if override is not None and override.label is not None
            else self.label
        )
        description = (
            override.description
            if override is not None and override.description is not None
            else self.description
        )
        export_capability = self.export_capability
        if (
            override is not None
            and override.export_host_panels is not None
            and export_capability is not None
        ):
            export_capability = export_capability.model_copy(
                update={"host_panels": list(override.export_host_panels)}
            )
        return FormatDescriptorOut(
            format_id=self.format_id,
            label=label,
            description=description,
            group=self.group,
            group_label=self.group_label,
            group_description=self.group_description,
            source_tier=self.source_tier,
            runtime=self.runtime,
            adapter_version=self.adapter_version,
            manifest_version=self.manifest_version,
            media_types=sorted(self.media_types),
            import_capability=self.import_capability,
            export_capability=export_capability,
            required_by=sorted(self.required_by),
        )


@dataclass(frozen=True)
class StagedObject:
    object_key: str
    sha256: str
    local_path: str
    size_bytes: int


@dataclass(frozen=True)
class AdapterExecutionIdentity:
    format_id: str
    protocol_version: str
    adapter_version: str
    manifest_version: str
    installation_id: str | None = None
    installation_revision: int | None = None
    artifact_sha256: str | None = None


@dataclass(frozen=True)
class ImportExecutionParseKey:
    batch_id: uuid.UUID
    staged_sha256: str
    format_id: str
    protocol_version: str
    adapter_version: str
    manifest_version: str
    media_type: str
    mapping_digest: str
    options_digest: str
    installation_id: str | None = None
    installation_revision: int | None = None
    artifact_sha256: str | None = None


@dataclass(frozen=True)
class PreparedImportExecution:
    key: ImportExecutionParseKey
    items: tuple[Any, ...]


@dataclass(frozen=True)
class FormatProjectContext:
    project_id: uuid.UUID
    data_type: str
    owner_id: uuid.UUID | None = None
    allowed_region_classes: frozenset[str] = frozenset()
    project_classes: tuple[str, ...] = ()
    box_classes: Mapping[str, frozenset[str]] = field(default_factory=dict)


@dataclass(frozen=True)
class ResolvedTaskInfo:
    task_id: uuid.UUID
    display_id: str
    file_path: str
    width: int | None = None
    height: int | None = None
    frame_count: int | None = None
    file_type: str | None = None


@dataclass(frozen=True)
class ParsedImportError:
    task_match: Mapping[str, Any]
    reason: str


@dataclass(frozen=True)
class ParsedImportShape:
    class_name: str
    geometry: Mapping[str, Any]
    confidence: float | None = None
    source_id: str | None = None


@dataclass(frozen=True)
class ParsedImportRecord:
    task_id: uuid.UUID
    task_match: Mapping[str, Any]
    shapes: tuple[ParsedImportShape, ...]
    score: float | None = None
    model_version: str | None = None
    mask_objects: Mapping[str, Mapping[str, Any]] = field(default_factory=dict)


@dataclass(frozen=True)
class ParsedImportBatch:
    records: tuple[ParsedImportRecord, ...] = ()
    errors: tuple[ParsedImportError, ...] = ()
    skipped: int = 0


@dataclass(frozen=True)
class ExportTaskGeometrySummary:
    task_id: uuid.UUID
    file_path: str
    geometry_counts: dict[str, int]


@dataclass(frozen=True)
class ExportMaskRecord:
    id: uuid.UUID
    task_id: uuid.UUID
    geometry: dict[str, Any]
    z_order: int = 0


@dataclass(frozen=True)
class FormatImportPreviewResult:
    errors: tuple[str, ...] = ()


@dataclass(frozen=True)
class FormatImportCommitResult:
    imported: int
    skipped: int
    errors: tuple[str, ...] = ()


@dataclass(frozen=True)
class ExportAnnotationRecord:
    id: uuid.UUID
    class_name: str
    tool_unit_id: str
    geometry: Mapping[str, Any]
    attributes: Mapping[str, Any]
    z_order: int = 0
    version: int = 1
    has_mask_reference: bool = False


@dataclass(frozen=True)
class ExportImageTask:
    task_id: uuid.UUID
    display_id: str
    file_name: str
    file_path: str
    label_rel: str
    uses_managed_paths: bool
    dataset_id: str
    width: int
    height: int
    annotations: tuple[ExportAnnotationRecord, ...]
    dimensions_known: bool = True


@dataclass(frozen=True)
class ExportFileEntry:
    path: str
    content: bytes
    label_count: int = 0


@dataclass(frozen=True)
class ExportMediaRef:
    path: str
    task_id: uuid.UUID


@dataclass(frozen=True)
class ExportRenderContext:
    project_id: uuid.UUID
    batch_id: uuid.UUID | None
    media_type: FormatMediaType
    classes: tuple[str, ...]
    include_attributes: bool
    video_frame_mode: str
    axis_frame: str
    options: Mapping[str, Any]
    multi_target: bool
    contract_metadata: Mapping[str, Any] = field(default_factory=dict)


class ExportArchiveSink(Protocol):
    def write_file(self, entry: ExportFileEntry) -> None: ...

    def validate_path(self, path: str) -> None: ...

    def validate_entries(self, paths: Sequence[str]) -> None: ...

    def check_media_budget(
        self, size_bytes: int, *, extra_temp_bytes: int = 0
    ) -> None: ...

    def write_stream(
        self,
        path: str,
        source: Any,
        size_bytes: int,
        *,
        extra_temp_bytes: int = 0,
        label_count: int = 0,
    ) -> None: ...

    def record_format_metadata(self, metadata: Mapping[str, Any]) -> None: ...


class FormatExportHost(Protocol):
    def iter_image_tasks(self) -> AsyncIterator[list[ExportImageTask]]: ...

    async def total_tasks(self) -> int: ...

    async def load_coco_rle(self, reference: Mapping[str, Any]) -> dict[str, Any]: ...

    async def render_coco_json(self) -> bytes: ...

    async def render_native_json(self) -> bytes: ...

    async def copy_task_media(
        self, ref: ExportMediaRef, sink: ExportArchiveSink
    ) -> None: ...

    async def check_cancel(self) -> None: ...


ExportRenderer = Callable[
    [FormatExportHost, ExportRenderContext, ExportArchiveSink],
    Awaitable[None],
]


class ImportParser(Protocol):
    async def __call__(
        self,
        host: FormatHostPort,
        *,
        project: FormatProjectContext,
        staged: StagedObject,
        options: Mapping[str, Any],
        target: FormatImportTarget = "predictions",
    ) -> ParsedImportBatch: ...


class FormatHostPort(Protocol):
    async def resolve_task(self, match: dict[str, Any]) -> ResolvedTaskInfo | None: ...

    async def resolve_task_by_stem(
        self, file_path: str
    ) -> tuple[ResolvedTaskInfo | None, str | None]: ...

    async def resolve_image_task(
        self, media_path: str, *, stem_only: bool = False
    ) -> ResolvedTaskInfo | None: ...

    async def resolve_video_task(self, sequence: str) -> ResolvedTaskInfo | None: ...

    async def resolve_video_frame_count(self, task_id: uuid.UUID) -> int | None: ...

    async def list_export_task_geometries(
        self, *, scope: dict[str, Any]
    ) -> list[ExportTaskGeometrySummary]: ...

    async def list_export_raster_masks(
        self, *, task_ids: list[uuid.UUID]
    ) -> dict[uuid.UUID, list[ExportMaskRecord]]: ...

    async def list_export_video_masks(
        self, *, task_ids: list[uuid.UUID]
    ) -> dict[uuid.UUID, list[ExportMaskRecord]]: ...

    async def load_coco_rle(self, reference: Mapping[str, Any]) -> dict[str, Any]: ...

    async def preview_native_json(
        self, payload_bytes: bytes, *, overwrite: bool
    ) -> FormatImportPreviewResult: ...

    async def commit_native_json(
        self,
        payload_bytes: bytes,
        *,
        operator_user_id: uuid.UUID,
        overwrite: bool,
    ) -> FormatImportCommitResult: ...


class MaskFormatAdapter(Protocol):
    descriptor: FormatDescriptor

    async def preflight_import(
        self,
        host: FormatHostPort,
        *,
        project: FormatProjectContext,
        staged: StagedObject,
        mapping: dict[str, Any],
        options: dict[str, Any],
    ) -> MaskFormatPlan: ...

    async def execute_import_item(
        self,
        host: FormatHostPort,
        *,
        project: FormatProjectContext,
        staged: StagedObject,
        plan: MaskFormatPlan,
        item_index: int,
        operator_user_id: uuid.UUID,
        mapping: dict[str, Any],
        options: dict[str, Any],
    ) -> dict[str, Any]: ...

    async def parse_import(
        self,
        host: FormatHostPort,
        *,
        project: FormatProjectContext,
        staged: StagedObject,
        options: Mapping[str, Any],
        target: FormatImportTarget = "predictions",
    ) -> ParsedImportBatch: ...

    async def preflight_export(
        self,
        host: FormatHostPort,
        *,
        project: FormatProjectContext,
        scope: dict[str, Any],
        options: dict[str, Any],
    ) -> MaskFormatPlan: ...

    async def render_export(
        self,
        host: FormatExportHost,
        context: ExportRenderContext,
        sink: ExportArchiveSink,
    ) -> None: ...
