"""Concrete FormatExportHost, ZipExportSink, and adapter runner for image exports."""

from __future__ import annotations

import asyncio
import sys
import tempfile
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

from botocore.exceptions import ClientError

from app.config import settings
from app.db.models.annotation import Annotation
from app.db.models.task import Task
from app.modules.assets_catalog.axis_convention import AxisFrame
from app.modules.assets_catalog.spatial_contract import SpatialItem
from app.services.mask_formats.stdio_runner import StdioFormatAdapterError
from app.services import raster_mask_storage, storage_access
from app.services.content_snapshot import MAX_BYTES, ContentError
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
    ExportMediaRef,
    ExportRenderContext,
    FormatExportHost,
    MaskFormatAdapter,
)
from app.services.raster_mask_references import collect_mask_references
from app.services.reference_keys import is_reference
from app.services.storage import require_unowned_legacy_original, storage_service

_STDIO_UNAVAILABLE = (StdioFormatAdapterError,)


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
        self._tasks_by_id: dict[uuid.UUID, Task] = (
            {task.id: task for task in image_media.tasks}
            if image_media is not None and hasattr(image_media, "tasks")
            else {}
        )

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
                self._tasks_by_id[task.id] = task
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

    async def copy_task_media(
        self, ref: ExportMediaRef, sink: ExportArchiveSink
    ) -> None:
        sink.validate_path(ref.path)
        await self.check_cancel()
        task = self._tasks_by_id.get(ref.task_id)
        if task is None:
            raise ContentError("image_export_delivery_scope_unknown", 422)
        if is_reference(task.file_path):
            if (
                self._reference_media is None
                or task.id not in self._reference_media.paths
            ):
                raise ValueError("reference_export_authority_missing")
            sink.check_media_budget(
                self._reference_media.bindings[task.id]["reference"]["size"],
                extra_temp_bytes=MAX_BYTES,
            )
            snapshot = await self._reference_media.snapshot(task)
            try:
                sink.write_stream(
                    ref.path,
                    snapshot.file,
                    snapshot.size,
                    extra_temp_bytes=snapshot.size,
                )
            finally:
                primary = sys.exception()
                try:
                    storage_access.close_registered(snapshot)
                except BaseException as closing:
                    if primary is None:
                        raise
                    raise BaseExceptionGroup(
                        "Export archive and snapshot close failed",
                        [primary, closing],
                    ) from None
            return
        if self._image_media is not None:
            size = self._image_media.media_size(ref.task_id)
            sink.check_media_budget(size, extra_temp_bytes=size)
            await self._image_media.read_media(
                ref.task_id,
                lambda stream, read_size: sink.write_stream(
                    ref.path, stream, read_size, extra_temp_bytes=read_size
                ),
            )
            return
        await require_unowned_legacy_original(
            self._svc.db, task.file_path, storage_service.datasets_bucket
        )

        def _stream_legacy() -> None:
            try:
                response = storage_service.client.get_object(
                    Bucket=storage_service.datasets_bucket, Key=task.file_path
                )
            except ClientError:
                raise ContentError("image_export_original_unavailable", 503) from None
            body = response["Body"]
            with storage_access.closing_registered(body) as stream:
                content_length = response.get("ContentLength")
                if isinstance(content_length, int):
                    sink.check_media_budget(
                        content_length, extra_temp_bytes=content_length
                    )
                with storage_access.closing_registered(tempfile.TemporaryFile()) as tmp:
                    written = 0
                    try:
                        while chunk := stream.read(256 * 1024):
                            written += len(chunk)
                            sink.check_media_budget(written, extra_temp_bytes=written)
                            tmp.write(chunk)
                    except ClientError:
                        raise ContentError(
                            "image_export_original_unavailable", 503
                        ) from None
                    sink.write_stream(ref.path, tmp, written, extra_temp_bytes=written)

        await asyncio.to_thread(_stream_legacy)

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

    async def copy_task_media(
        self, ref: ExportMediaRef, sink: ExportArchiveSink
    ) -> None:
        del ref, sink
        raise NotImplementedError("in-memory host does not copy task media")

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

    def _check_strict_member(self, member: str) -> tuple[str, set[str]]:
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
        return key, parents

    def validate_path(self, path: str) -> None:
        if self._strict_collision:
            self._check_strict_member(f"{self._prefix}{path}")

    def validate_entries(self, paths: Sequence[str]) -> None:
        if not self._strict_collision:
            return
        if (
            len(self._zf.filelist) + self._pending_zip_count + len(paths)
            > settings.mask_format_max_archive_files
        ):
            raise ContentError("resource_budget_exceeded:max_archive_files", 422)
        seen_names = set(self._names)
        seen_dirs = set(self._directories)
        for path in paths:
            member = f"{self._prefix}{path}"
            key = member.casefold()
            parents = _parents(key)
            if (
                key in seen_names
                or key in seen_dirs
                or not seen_names.isdisjoint(parents)
            ):
                raise ContentError("image_export_archive_path_conflict", 422)
            seen_names.add(key)
            seen_dirs.update(parents)

    def check_media_budget(self, size_bytes: int, *, extra_temp_bytes: int = 0) -> None:
        if hasattr(self._zf, "_check_entry") and hasattr(self._zf, "_check_temporary"):
            try:
                self._zf._check_entry(size_bytes)
                self._zf._check_temporary(extra_temp_bytes)
            except ValueError as exc:
                if str(exc).startswith("resource_budget_exceeded:"):
                    raise ContentError(str(exc), 422) from None
                raise
            return
        if size_bytes > settings.mask_format_max_entry_bytes:
            raise ContentError("resource_budget_exceeded:max_entry_bytes", 422)
        if extra_temp_bytes > settings.mask_format_temp_quota_bytes:
            raise ContentError("resource_budget_exceeded:temp_quota_bytes", 422)

    def write_file(self, entry: ExportFileEntry) -> None:
        member = f"{self._prefix}{entry.path}"
        if self._strict_collision:
            key, parents = self._check_strict_member(member)
            self._zf.writestr(member, entry.content)
            self._names.add(key)
            self._directories.update(parents)
        else:
            self._zf.writestr(member, entry.content)
        self.file_count += entry.label_count
        self.written_members.add(member)

    def write_stream(
        self,
        path: str,
        source: Any,
        size_bytes: int,
        *,
        extra_temp_bytes: int = 0,
        label_count: int = 0,
    ) -> None:
        member = f"{self._prefix}{path}"
        strict_entry = (
            self._check_strict_member(member) if self._strict_collision else None
        )
        if hasattr(self._zf, "write_stream"):
            try:
                self._zf.write_stream(
                    member, source, size_bytes, extra_temp_bytes=extra_temp_bytes
                )
            except ValueError as exc:
                if str(exc).startswith("resource_budget_exceeded:"):
                    raise ContentError(str(exc), 422) from None
                raise
        else:
            source.seek(0)
            copied = 0
            with self._zf.open(member, "w", force_zip64=True) as destination:
                while chunk := source.read(256 * 1024):
                    copied += len(chunk)
                    if copied > size_bytes:
                        raise ContentError(
                            "resource_budget_exceeded:max_entry_bytes", 422
                        )
                    destination.write(chunk)
            if copied != size_bytes:
                raise ValueError("export_snapshot_size_mismatch")
        if strict_entry is not None:
            key, parents = strict_entry
            self._names.add(key)
            self._directories.update(parents)
        self.file_count += label_count
        self.written_members.add(member)

    def record_format_metadata(self, metadata: Mapping[str, Any]) -> None:
        self.format_metadata.update(metadata)


async def resolve_frozen_remote_adapter(
    db: Any, record: Mapping[str, Any]
) -> MaskFormatAdapter:
    """Resolve and verify the exact frozen plugin installation bound at freeze time."""
    from app.services.mask_formats.dynamic_registry import resolve_format_adapter

    expected_installation_id = record.get("installation_id")
    expected_revision = record.get("revision")
    expected_artifact_sha256 = record.get("artifact_sha256")
    if (
        not isinstance(expected_installation_id, str)
        or not expected_installation_id
        or type(expected_revision) is not int
        or expected_revision < 1
        or not isinstance(expected_artifact_sha256, str)
        or not expected_artifact_sha256
    ):
        raise ContentError("image_export_format_adapter_installation_missing")
    try:
        adapter = await resolve_format_adapter(db, record["format_id"])
    except (ValueError, *_STDIO_UNAVAILABLE):
        raise ContentError("image_export_format_adapter_unavailable") from None
    descriptor = adapter.descriptor
    if "image" not in descriptor.media_types or descriptor.export_capability is None:
        raise ContentError("image_export_format_adapter_unavailable")
    if (descriptor.adapter_version, descriptor.manifest_version) != (
        record["adapter_version"],
        record["manifest_version"],
    ):
        raise ContentError("image_export_format_adapter_changed")
    identity = (
        adapter.execution_identity() if hasattr(adapter, "execution_identity") else None
    )
    if (
        identity is None
        or identity.installation_id != expected_installation_id
        or identity.installation_revision != expected_revision
        or identity.artifact_sha256 != expected_artifact_sha256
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
    """Invoke an adapter's render_export with boundary error translation for stdio plugins."""
    if adapter.descriptor.runtime != "stdio":
        await adapter.render_export(host, context, sink)
        return
    try:
        await adapter.render_export(host, context, sink)
    except ContentError:
        raise
    except StdioFormatAdapterError as exc:
        if exc.error_code == "format_adapter_isolation_unavailable":
            raise ContentError("format_adapter_isolation_unavailable", 503) from None
        if exc.error_code in {
            "format_adapter_budget_exceeded",
            "resource_budget_exceeded:max_external_import_bytes",
        }:
            raise ContentError(exc.error_code, 422) from None
        raise ContentError(
            "image_export_format_adapter_failed", exc.status_code
        ) from None
    except ValueError as exc:
        if str(exc).startswith("resource_budget_exceeded:"):
            raise ContentError(str(exc), 422) from None
        raise ContentError("image_export_format_adapter_failed", 502) from None
