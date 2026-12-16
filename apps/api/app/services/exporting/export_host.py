"""Concrete FormatExportHost, ZipExportSink, and adapter runner for image exports."""

from __future__ import annotations

import uuid
import zipfile
from collections.abc import (
    AsyncIterator,
    Awaitable,
    Callable,
    Collection,
    Mapping,
    Sequence,
)
from posixpath import splitext
from typing import Any

from app.config import settings
from app.db.models.annotation import Annotation
from app.db.models.task import Task
from app.modules.assets_catalog.axis_convention import AxisFrame
from app.modules.assets_catalog.spatial_contract import SpatialItem
from app.modules.labeling.format_adapter_security import (
    FormatAdapterCryptoError,
    FormatAdapterHostDenied,
    FormatAdapterHttpError,
    FormatAdapterKeyNotConfigured,
)
from app.services import raster_mask_storage
from app.services.content_snapshot import ContentError
from app.services.exporting.service import (
    ExportService,
    IMG_H,
    IMG_W,
    UnsupportedExportError,
)
from app.services.mask_formats.catalog import registry
from app.services.mask_formats.contracts import (
    ExportAnnotationRecord,
    ExportArchiveSink,
    ExportFileEntry,
    ExportImageTask,
    ExportRenderContext,
    FormatExportHost,
    MaskFormatAdapter,
)
from app.services.raster_mask_references import collect_mask_references

_REMOTE_UNAVAILABLE = (
    FormatAdapterCryptoError,
    FormatAdapterHostDenied,
    FormatAdapterKeyNotConfigured,
)


def _parents(path: str) -> set[str]:
    parts = path.split("/")
    return {"/".join(parts[:index]) for index in range(1, len(parts))}


def _annotation_record(annotation: Annotation) -> ExportAnnotationRecord:
    geometry = annotation.geometry or {}
    raw_version = getattr(annotation, "version", None)
    return ExportAnnotationRecord(
        id=annotation.id,
        class_name=annotation.class_name,
        tool_unit_id=getattr(annotation, "tool_unit_id", None) or "bbox",
        geometry=geometry,
        attributes=annotation.attributes or {},
        z_order=int(getattr(annotation, "z_order", 0) or 0),
        version=int(raw_version) if raw_version is not None else 1,
        has_mask_reference=bool(collect_mask_references(geometry)),
    )


class SqlAlchemyExportHost:
    """FormatExportHost backed by ExportService / FrozenExportService and mask storage."""

    def __init__(
        self,
        svc: ExportService,
        *,
        project_id: uuid.UUID,
        batch_id: uuid.UUID | None,
        include_attributes: bool,
        video_frame_mode: str,
        axis_frame: AxisFrame,
        paths: Mapping[uuid.UUID, str],
        image_media: Any = None,
        reference_media: Any = None,
        label_rel_fn: Callable[[Task, SpatialItem | None], str] | None = None,
        check_cancel: Callable[[], Awaitable[object]] | None = None,
        cache_dataset_items: bool = False,
    ) -> None:
        self._svc = svc
        self._project_id = project_id
        self._batch_id = batch_id
        self._include_attributes = include_attributes
        self._video_frame_mode = video_frame_mode
        self._axis_frame = axis_frame
        self._paths = paths
        self._image_media = image_media
        self._reference_media = reference_media
        self._label_rel_fn = label_rel_fn
        self._check_cancel = check_cancel
        self._cache_dataset_items = cache_dataset_items
        self._dataset_items_cache: dict[uuid.UUID, SpatialItem] = {}
        self._total_tasks: int | None = None

    def record_manifest_chunk(
        self,
        task_count: int,
        dataset_items: Mapping[uuid.UUID, SpatialItem],
    ) -> None:
        self._total_tasks = (self._total_tasks or 0) + task_count
        if self._cache_dataset_items:
            self._dataset_items_cache.update(dataset_items)

    def _task_label_rel(self, task: Task, item: SpatialItem | None) -> str:
        if self._image_media is not None:
            return splitext(self._image_media.paths[task.id])[0]
        if task.id in self._paths and self._reference_media is not None:
            return splitext(self._reference_media.paths[task.id])[0]
        if self._label_rel_fn is not None:
            return self._label_rel_fn(task, item)
        return splitext(task.file_name)[0]

    async def iter_image_tasks(self) -> AsyncIterator[list[ExportImageTask]]:
        async for tasks, ann_by_task, dataset_items in self._svc.iter_export_chunks(
            self._project_id, self._batch_id, with_annotations=True
        ):
            chunk: list[ExportImageTask] = []
            for task in tasks:
                item = self._svc.item_for_task(task, dataset_items)
                dimensions_known = bool(item and item.width and item.height)
                width = int(item.width) if item and item.width else IMG_W
                height = int(item.height) if item and item.height else IMG_H
                chunk.append(
                    ExportImageTask(
                        task_id=task.id,
                        display_id=task.display_id,
                        file_name=task.file_name,
                        file_path=self._paths.get(task.id, task.file_path),
                        label_rel=self._task_label_rel(task, item),
                        uses_managed_paths=task.id in self._paths,
                        dataset_id=str(item.dataset_id) if item else "unknown",
                        width=width,
                        height=height,
                        annotations=tuple(
                            _annotation_record(ann)
                            for ann in ann_by_task.get(task.id, [])
                        ),
                        dimensions_known=dimensions_known,
                    )
                )
            yield chunk

    async def total_tasks(self) -> int:
        if self._total_tasks is not None:
            return self._total_tasks
        count = 0
        async for tasks, _ann, _items in self._svc.iter_export_chunks(
            self._project_id, self._batch_id, with_annotations=False
        ):
            count += len(tasks)
        self._total_tasks = count
        return count

    async def load_coco_rle(self, reference: Mapping[str, Any]) -> dict[str, Any]:
        return await raster_mask_storage.load_coco_rle(dict(reference))

    async def render_coco_json(self) -> bytes:
        cached_items = (
            self._dataset_items_cache
            if self._cache_dataset_items and self._total_tasks is not None
            else None
        )
        content = await self._svc.export_coco(
            self._project_id,
            batch_id=self._batch_id,
            include_attributes=self._include_attributes,
            video_frame_mode=self._video_frame_mode,
            dataset_items=cached_items,
            axis_frame=self._axis_frame,
        )
        return content.encode("utf-8")

    async def render_native_json(self) -> bytes:
        content = await self._svc.export_native_json(
            self._project_id,
            batch_id=self._batch_id,
            axis_frame=self._axis_frame,
        )
        return content.encode("utf-8")

    async def check_cancel(self) -> None:
        if self._check_cancel is not None:
            await self._check_cancel()


class InMemoryImageExportHost:
    """FormatExportHost over preloaded tasks and annotations (used by sync VOC)."""

    def __init__(
        self,
        tasks: Sequence[Task],
        ann_by_task: Mapping[uuid.UUID, Sequence[Annotation]],
        *,
        width: int = IMG_W,
        height: int = IMG_H,
        check_cancel: Callable[[], Awaitable[object]] | None = None,
    ) -> None:
        self._tasks = [
            ExportImageTask(
                task_id=task.id,
                display_id=task.display_id,
                file_name=task.file_name,
                file_path=task.file_path,
                label_rel=splitext(task.file_name)[0],
                uses_managed_paths=False,
                dataset_id="unknown",
                width=width,
                height=height,
                annotations=tuple(
                    _annotation_record(ann) for ann in ann_by_task.get(task.id, ())
                ),
                dimensions_known=False,
            )
            for task in tasks
        ]
        self._check_cancel = check_cancel

    async def iter_image_tasks(self) -> AsyncIterator[list[ExportImageTask]]:
        if self._tasks:
            yield list(self._tasks)

    async def total_tasks(self) -> int:
        return len(self._tasks)

    async def load_coco_rle(self, reference: Mapping[str, Any]) -> dict[str, Any]:
        return await raster_mask_storage.load_coco_rle(dict(reference))

    async def render_coco_json(self) -> bytes:
        raise NotImplementedError("in-memory host does not render COCO JSON")

    async def render_native_json(self) -> bytes:
        raise NotImplementedError("in-memory host does not render native JSON")

    async def check_cancel(self) -> None:
        if self._check_cancel is not None:
            await self._check_cancel()


class ZipExportSink:
    """ExportArchiveSink writing target-prefixed entries into a ZipFile."""

    def __init__(
        self,
        zf: zipfile.ZipFile,
        *,
        target: str,
        multi_target: bool,
        strict_collision: bool = False,
        reserved_zip_members: Collection[str] = (),
        deferred_media_paths: Collection[str] = (),
    ) -> None:
        self._zf = zf
        self._prefix = f"{target}/" if multi_target else ""
        self._strict_collision = strict_collision
        self.file_count = 0
        self.format_metadata: dict[str, Any] = {}
        self.written_members: set[str] = set()
        if strict_collision:
            self._pending_zip_count = sum(
                1 for name in reserved_zip_members if name not in zf.NameToInfo
            )
            self._names = {
                name.casefold()
                for name in (
                    *zf.NameToInfo,
                    *reserved_zip_members,
                    *deferred_media_paths,
                )
            }
            self._directories = (
                set().union(*(_parents(name) for name in self._names))
                if self._names
                else set()
            )
        else:
            self._pending_zip_count = 0
            self._names = set()
            self._directories = set()

    def write_file(self, entry: ExportFileEntry) -> None:
        member = f"{self._prefix}{entry.path}"
        if self._strict_collision:
            if (
                len(self._zf.filelist) + self._pending_zip_count + 1
                > settings.mask_format_max_archive_files
            ):
                raise ContentError("resource_budget_exceeded:max_archive_files", 422)
            key = member.casefold()
            parents = _parents(key)
            if (
                key in self._names
                or key in self._directories
                or not self._names.isdisjoint(parents)
            ):
                raise ContentError("image_export_archive_path_conflict", 422)
            self._zf.writestr(member, entry.content)
            self._names.add(key)
            self._directories.update(parents)
        else:
            self._zf.writestr(member, entry.content)
        self.file_count += entry.label_count
        self.written_members.add(member)

    def record_format_metadata(self, metadata: Mapping[str, Any]) -> None:
        self.format_metadata.update(metadata)


async def resolve_frozen_remote_adapter(
    db: Any, record: Mapping[str, Any]
) -> MaskFormatAdapter:
    """Resolve and verify the exact frozen plugin version bound at freeze time."""
    from app.services.mask_formats.dynamic_registry import resolve_format_adapter

    try:
        adapter = await resolve_format_adapter(db, record["format_id"])
    except (ValueError, *_REMOTE_UNAVAILABLE):
        raise ContentError("image_export_format_adapter_unavailable") from None
    descriptor = adapter.descriptor
    if "image" not in descriptor.media_types or descriptor.export_capability is None:
        raise ContentError("image_export_format_adapter_unavailable")
    if (descriptor.adapter_version, descriptor.manifest_version) != (
        record["adapter_version"],
        record["manifest_version"],
    ):
        raise ContentError("image_export_format_adapter_changed")
    return adapter


async def resolve_image_export_adapters(
    db: Any,
    targets: Sequence[str],
    *,
    image_media: Any = None,
) -> dict[str, MaskFormatAdapter]:
    """Resolve every requested image export target to its adapter."""
    resolved: dict[str, MaskFormatAdapter] = {}
    for target in targets:
        if image_media is not None and target in image_media.format_adapters:
            resolved[target] = await resolve_frozen_remote_adapter(
                db, image_media.format_adapters[target]
            )
            continue
        try:
            adapter = registry.get(target)
        except ValueError:
            raise UnsupportedExportError(
                f"unsupported export target: {target}"
            ) from None
        if db is not None and hasattr(db, "scalar"):
            from app.services.mask_formats.dynamic_registry import (
                is_builtin_format_disabled,
            )

            if await is_builtin_format_disabled(db, target):
                raise UnsupportedExportError(f"format adapter disabled: {target}")
        descriptor = adapter.descriptor
        if (
            "image" not in descriptor.media_types
            or descriptor.export_capability is None
            or descriptor.export_capability.delivery != "async_zip"
        ):
            raise UnsupportedExportError(f"unsupported export target: {target}")
        resolved[target] = adapter
    return resolved


async def run_export_adapter(
    adapter: MaskFormatAdapter,
    host: FormatExportHost,
    context: ExportRenderContext,
    sink: ExportArchiveSink,
) -> None:
    """Invoke an adapter's render_export with boundary error translation for remote plugins."""
    if adapter.descriptor.runtime != "remote":
        await adapter.render_export(host, context, sink)
        return
    try:
        await adapter.render_export(host, context, sink)
    except ContentError:
        raise
    except _REMOTE_UNAVAILABLE:
        raise ContentError("image_export_format_adapter_unavailable") from None
    except FormatAdapterHttpError:
        raise ContentError("image_export_format_adapter_failed", 502) from None
    except ValueError as exc:
        if str(exc).startswith("resource_budget_exceeded:"):
            raise ContentError(str(exc), 422) from None
        raise ContentError("image_export_format_adapter_failed", 502) from None
