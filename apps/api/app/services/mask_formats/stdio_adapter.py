"""Stdio NDJSON format adapter executing immutable official/third-party packages."""

from __future__ import annotations

import json
from collections.abc import Mapping
from pathlib import Path
from typing import Any, Literal
import uuid

from app.modules.labeling.format_adapter_contract import (
    FORMAT_ADAPTER_PROTOCOL_STDIO_V1,
    FormatAdapterParsedItem,
    validate_option_values,
)
from app.schemas.mask_format import (
    FormatImportTarget,
    MaskFormatPlan,
    MaskFormatPlanItem,
)
from app.services.mask_formats.adapters import (
    LegacyPackagingAdapter,
    _native_import_error_code,
)
from app.services.mask_formats.contracts import (
    AdapterExecutionIdentity,
    ExportArchiveSink,
    ExportMediaRef,
    ExportRenderContext,
    FormatDescriptor,
    FormatExportHost,
    FormatHostPort,
    FormatProjectContext,
    ImportExecutionParseKey,
    ParsedImportBatch,
    PreparedImportExecution,
    ResolvedTaskInfo,
    StagedObject,
    canonical_digest,
)
from app.services.mask_formats.planning import _code, _plan, _worst_loss
from app.services.mask_formats.stdio_runner import (
    run_stdio_parse_import,
    run_stdio_render_export,
)


def _stdio_item_identity(item: FormatAdapterParsedItem) -> str:
    return canonical_digest(item.model_dump(mode="json"))


def _build_native_payload_bytes(
    *,
    format_id: str,
    media_type: str,
    task: ResolvedTaskInfo,
    item: FormatAdapterParsedItem,
) -> bytes:
    annotations: list[dict[str, Any]] = []
    for entry in item.annotations:
        attrs = dict(entry.attributes)
        attrs["_import_format"] = format_id
        if entry.source_id is not None:
            attrs["_import_source_id"] = entry.source_id
        annotations.append(
            {
                "geometry": entry.geometry,
                "class_name": entry.class_name,
                "tool_unit_id": entry.tool_unit_id,
                "source": "manual",
                "attributes": attrs,
            }
        )
    payload = {
        "schema_version": "2.0",
        "format": "yoao",
        "exported_from": {"platform": "yoao"},
        "mask_objects": item.mask_objects,
        "tasks": [
            {
                "task_match": {"display_id": task.display_id},
                "file_path": task.file_path,
                "media_type": media_type,
                "annotations": annotations,
            }
        ],
    }
    return json.dumps(payload, ensure_ascii=False, separators=(",", ":")).encode(
        "utf-8"
    )


class StdioFormatAdapter:
    needs_dataset_items_cache: bool = False

    def __init__(
        self,
        descriptor: FormatDescriptor,
        *,
        source_tier: Literal["official", "third_party"],
        installation_id: str,
        installation_revision: int,
        artifact_path: str,
        artifact_sha256: str,
        entrypoint: list[str],
        protocol_version: str = FORMAT_ADAPTER_PROTOCOL_STDIO_V1,
    ) -> None:
        self.descriptor = descriptor
        self._source_tier = source_tier
        self._installation_id = installation_id
        self._installation_revision = installation_revision
        self._artifact_path = artifact_path
        self._artifact_sha256 = artifact_sha256
        self._entrypoint = list(entrypoint)
        self._protocol_version = protocol_version

    def execution_identity(self) -> AdapterExecutionIdentity:
        return AdapterExecutionIdentity(
            format_id=self.descriptor.format_id,
            protocol_version=self._protocol_version,
            adapter_version=self.descriptor.adapter_version,
            manifest_version=self.descriptor.manifest_version,
            installation_id=self._installation_id,
            installation_revision=self._installation_revision,
            artifact_sha256=self._artifact_sha256,
        )

    def build_execution_parse_key(
        self,
        *,
        batch_id: uuid.UUID,
        staged_sha256: str,
        media_type: str,
        mapping_digest: str,
        options_digest: str,
    ) -> ImportExecutionParseKey:
        return ImportExecutionParseKey(
            batch_id=batch_id,
            staged_sha256=staged_sha256,
            format_id=self.descriptor.format_id,
            protocol_version=self._protocol_version,
            adapter_version=self.descriptor.adapter_version,
            manifest_version=self.descriptor.manifest_version,
            media_type=media_type,
            mapping_digest=mapping_digest,
            options_digest=options_digest,
            installation_id=self._installation_id,
            installation_revision=self._installation_revision,
            artifact_sha256=self._artifact_sha256,
        )

    async def prepare_import_execution(
        self,
        *,
        batch_id: uuid.UUID,
        project: FormatProjectContext,
        staged: StagedObject,
        mapping: dict[str, Any],
        options: dict[str, Any],
    ) -> PreparedImportExecution:
        media_type = project.data_type or "image"
        key = self.build_execution_parse_key(
            batch_id=batch_id,
            staged_sha256=staged.sha256,
            media_type=media_type,
            mapping_digest=canonical_digest(mapping),
            options_digest=canonical_digest(options),
        )
        parsed_items = await self._parse(
            project=project,
            staged=staged,
            mapping=mapping,
            options=options,
        )
        return PreparedImportExecution(key=key, items=tuple(parsed_items))

    async def _parse(
        self,
        *,
        project: FormatProjectContext,
        staged: StagedObject,
        mapping: dict[str, Any],
        options: dict[str, Any],
    ) -> list[FormatAdapterParsedItem]:
        if self.descriptor.import_capability is not None:
            plugin_options = {
                key: value for key, value in options.items() if key != "overwrite"
            }
            wire_options = validate_option_values(
                self.descriptor.import_capability.options,
                plugin_options,
            )
        else:
            wire_options = options
        return await run_stdio_parse_import(
            source_tier=self._source_tier,
            installation_id=self._installation_id,
            artifact_path=self._artifact_path,
            artifact_sha256=self._artifact_sha256,
            entrypoint=self._entrypoint,
            format_id=self.descriptor.format_id,
            media_type=project.data_type or "image",
            staged_local_path=Path(staged.local_path),
            staged_sha256=staged.sha256,
            mapping=mapping,
            options=wire_options,
        )

    async def _resolve_task(
        self,
        host: FormatHostPort,
        *,
        media_type: str,
        media_path: str,
    ) -> ResolvedTaskInfo | None:
        if media_type == "video":
            return await host.resolve_video_task(media_path)
        return await host.resolve_image_task(media_path)

    async def preflight_import(
        self,
        host: FormatHostPort,
        *,
        project: FormatProjectContext,
        staged: StagedObject,
        mapping: dict[str, Any],
        options: dict[str, Any],
    ) -> MaskFormatPlan:
        media_type = project.data_type or "image"
        parsed_items = await self._parse(
            project=project,
            staged=staged,
            mapping=mapping,
            options=options,
        )
        plan_items: list[MaskFormatPlanItem] = []
        unknown_labels: set[str] = set()
        size_conflicts: list[dict[str, Any]] = []
        for index, item in enumerate(parsed_items):
            skips = []
            warnings = [
                _code(
                    str(row.get("code") or "warning"),
                    **{k: v for k, v in row.items() if k != "code"},
                )
                for row in item.warnings
                if isinstance(row, dict)
            ]
            task = await self._resolve_task(
                host, media_type=media_type, media_path=item.media_path
            )
            if task is None:
                skips.append(_code("task_not_found", media_path=item.media_path))
            elif (
                item.width is not None
                and item.height is not None
                and task.width is not None
                and task.height is not None
                and (task.width, task.height) != (item.width, item.height)
            ):
                conflict = {
                    "media_path": item.media_path,
                    "expected": [task.width, task.height],
                    "observed": [item.width, item.height],
                }
                size_conflicts.append(conflict)
                skips.append(_code("image_size_mismatch", **conflict))

            if not item.annotations:
                skips.append(_code("not_selected"))
            elif task is not None and not skips:
                payload_bytes = _build_native_payload_bytes(
                    format_id=self.descriptor.format_id,
                    media_type=media_type,
                    task=task,
                    item=item,
                )
                preview = await host.preview_native_json(
                    payload_bytes,
                    overwrite=bool(options.get("overwrite")),
                )
                for reason in preview.errors:
                    code = _native_import_error_code(reason)
                    skips.append(_code(code, reason=reason))
                    if code == "unknown_label":
                        matched = [
                            entry.class_name
                            for entry in item.annotations
                            if entry.class_name in reason
                        ]
                        unknown_labels.update(
                            matched or [entry.class_name for entry in item.annotations]
                        )

            loss_class = (
                "unsupported" if skips else ("lossy" if item.losses else "lossless")
            )
            plan_items.append(
                MaskFormatPlanItem(
                    item_id=_stdio_item_identity(item),
                    task_id=task.task_id if task is not None else None,
                    media_path=item.media_path,
                    source_index=index,
                    loss_class=loss_class,
                    estimated_objects=len(item.annotations),
                    estimated_files=1,
                    estimated_bytes=max(128, len(item.annotations) * 256),
                    losses=[_code(code) for code in item.losses],
                    skips=skips,
                    warnings=warnings,
                )
            )

        return _plan(
            {
                "format_id": self.descriptor.format_id,
                "direction": "import",
                "adapter_version": self.descriptor.adapter_version,
                "manifest_version": self.descriptor.manifest_version,
                "adapter_installation_id": self._installation_id,
                "adapter_revision": self._installation_revision,
                "adapter_artifact_sha256": self._artifact_sha256,
                "media_type": media_type,
                "staged_object_key": staged.object_key,
                "staged_sha256": staged.sha256,
                "mapping_digest": canonical_digest(mapping),
                "options_digest": canonical_digest(options),
                "items": [item.model_dump(mode="json") for item in plan_items],
                "loss_class": _worst_loss([item.loss_class for item in plan_items]),
                "unknown_labels": sorted(unknown_labels),
                "size_conflicts": size_conflicts,
                "estimated_objects": sum(item.estimated_objects for item in plan_items),
                "estimated_files": sum(item.estimated_files for item in plan_items),
                "estimated_bytes": staged.size_bytes,
                "losses": [
                    loss.model_dump(mode="json")
                    for item in plan_items
                    for loss in item.losses
                ],
                "skips": [
                    skip.model_dump(mode="json")
                    for item in plan_items
                    for skip in item.skips
                ],
                "warnings": [
                    warning.model_dump(mode="json")
                    for item in plan_items
                    for warning in item.warnings
                ],
            }
        )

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
        prepared_execution: PreparedImportExecution | None = None,
        batch_id: uuid.UUID | None = None,
    ) -> dict[str, Any]:
        plan_item = plan.items[item_index]
        if plan_item.loss_class == "unsupported" or plan_item.task_id is None:
            return {
                "status": "skipped",
                "skip_code": plan_item.skips[0].code
                if plan_item.skips
                else "not_selected",
            }
        media_type = project.data_type or "image"
        if prepared_execution is not None:
            expected_key = self.build_execution_parse_key(
                batch_id=batch_id
                if batch_id is not None
                else prepared_execution.key.batch_id,
                staged_sha256=staged.sha256,
                media_type=media_type,
                mapping_digest=canonical_digest(mapping),
                options_digest=canonical_digest(options),
            )
            if prepared_execution.key != expected_key:
                raise ValueError("format_adapter_execution_context_mismatch")
            parsed_items: (
                tuple[FormatAdapterParsedItem, ...] | list[FormatAdapterParsedItem]
            ) = prepared_execution.items
        else:
            parsed_items = await self._parse(
                project=project,
                staged=staged,
                mapping=mapping,
                options=options,
            )
        source_index = (
            plan_item.source_index if plan_item.source_index is not None else item_index
        )
        if source_index < 0 or source_index >= len(parsed_items):
            raise ValueError("format_adapter_item_missing")
        item = parsed_items[source_index]
        if _stdio_item_identity(item) != plan_item.item_id:
            raise ValueError("format_adapter_plan_drift")
        task = await self._resolve_task(
            host, media_type=media_type, media_path=item.media_path
        )
        if task is None or task.task_id != plan_item.task_id:
            raise ValueError("task_not_found")
        payload_bytes = _build_native_payload_bytes(
            format_id=self.descriptor.format_id,
            media_type=media_type,
            task=task,
            item=item,
        )
        result = await host.commit_native_json(
            payload_bytes,
            operator_user_id=operator_user_id,
            overwrite=bool(options.get("overwrite")),
        )
        if result.errors:
            raise ValueError(result.errors[0])
        return {
            "status": "committed",
            "task_id": str(task.task_id),
            "imported": result.imported,
            "skipped": result.skipped,
        }

    async def parse_import(
        self,
        host: FormatHostPort,
        *,
        project: FormatProjectContext,
        target: FormatImportTarget,
        payload: bytes,
        mapping: Mapping[str, Any] | None = None,
        options: Mapping[str, Any] | None = None,
    ) -> ParsedImportBatch:
        raise NotImplementedError(
            "stdio format adapters only support staged annotation import"
        )

    async def preflight_export(
        self,
        host: FormatHostPort,
        *,
        project: FormatProjectContext,
        scope: dict[str, Any],
        options: dict[str, Any],
    ) -> MaskFormatPlan:
        media_type = project.data_type or "image"
        if media_type != "image" or self.descriptor.export_capability is None:
            raise ValueError(
                f"format adapter {self.descriptor.format_id} does not support {media_type} export"
            )
        export_schema = self.descriptor.export_capability.options
        plugin_options = {
            key: value
            for key, value in options.items()
            if key not in {"include_attributes", "video_frame_mode", "axis_frame"}
        }
        if export_schema:
            validate_option_values(export_schema, plugin_options)
        tasks = await host.list_image_tasks()
        items = [
            MaskFormatPlanItem(
                item_id=str(task.task_id),
                task_id=task.task_id,
                media_path=task.file_path,
                loss_class="lossless",
                estimated_objects=0,
                estimated_files=1,
                estimated_bytes=1024,
            )
            for task in tasks
        ]
        return _plan(
            {
                "format_id": self.descriptor.format_id,
                "direction": "export",
                "adapter_version": self.descriptor.adapter_version,
                "manifest_version": self.descriptor.manifest_version,
                "adapter_installation_id": self._installation_id,
                "adapter_revision": self._installation_revision,
                "adapter_artifact_sha256": self._artifact_sha256,
                "media_type": media_type,
                "mapping_digest": canonical_digest({}),
                "options_digest": canonical_digest(options),
                "items": [item.model_dump(mode="json") for item in items],
                "loss_class": "lossless",
                "estimated_objects": 0,
                "estimated_files": len(items),
                "estimated_bytes": len(items) * 1024,
                "losses": [],
                "skips": [],
                "warnings": [],
            }
        )

    async def render_export(
        self,
        host: FormatExportHost,
        context: ExportRenderContext,
        sink: ExportArchiveSink,
    ) -> None:
        if context.media_type != "image" or self.descriptor.export_capability is None:
            raise ValueError(
                f"format adapter {self.descriptor.format_id} does not support {context.media_type} export"
            )
        option_schema = self.descriptor.export_capability.options
        validated_options = (
            validate_option_values(option_schema, dict(context.options))
            if option_schema
            else {}
        )
        wire_tasks: list[dict[str, Any]] = []
        valid_task_ids: set[str] = set()
        skipped_mask_annotations = 0
        async for batch in host.iter_image_tasks():
            await host.check_cancel()
            for task in batch:
                task_id_str = str(task.task_id)
                valid_task_ids.add(task_id_str)
                wire_annotations: list[dict[str, Any]] = []
                for ann in task.annotations:
                    geom_type = str(ann.geometry.get("type") or "")
                    if ann.has_mask_reference or geom_type == "raster_mask":
                        skipped_mask_annotations += 1
                        continue
                    wire_annotations.append(
                        {
                            "id": str(ann.id),
                            "class_name": ann.class_name,
                            "tool_unit_id": ann.tool_unit_id,
                            "geometry": dict(ann.geometry),
                            "attributes": dict(ann.attributes)
                            if context.include_attributes
                            else {},
                        }
                    )
                wire_tasks.append(
                    {
                        "task_id": task_id_str,
                        "display_id": task.display_id,
                        "file_path": task.file_path,
                        "width": task.width,
                        "height": task.height,
                        "media_handle": None,
                        "annotations": wire_annotations,
                        "mask_objects": {},
                    }
                )

        staged_output = await run_stdio_render_export(
            source_tier=self._source_tier,
            installation_id=self._installation_id,
            artifact_path=self._artifact_path,
            artifact_sha256=self._artifact_sha256,
            entrypoint=self._entrypoint,
            format_id=self.descriptor.format_id,
            media_type="image",
            options=validated_options,
            tasks=wire_tasks,
        )
        try:
            for media_entry in staged_output.media_refs:
                if media_entry.task_id not in valid_task_ids:
                    raise ValueError(
                        f"unknown media_ref task_id: {media_entry.task_id}"
                    )
            sink.validate_entries(
                [
                    *(rel_path for rel_path, _ in staged_output.files),
                    *(media_entry.path for media_entry in staged_output.media_refs),
                ]
            )
            for rel_path, disk_file in staged_output.files:
                file_size = disk_file.stat().st_size
                with disk_file.open("rb") as fh:
                    sink.write_stream(
                        rel_path,
                        fh,
                        file_size,
                        label_count=1,
                    )
            for media_entry in staged_output.media_refs:
                await host.copy_task_media(
                    ExportMediaRef(
                        task_id=uuid.UUID(media_entry.task_id),
                        path=media_entry.path,
                    ),
                    sink,
                )
            sink.record_format_metadata(
                {
                    "format_id": self.descriptor.format_id,
                    "protocol_version": self._protocol_version,
                    "adapter_version": self.descriptor.adapter_version,
                    "manifest_version": self.descriptor.manifest_version,
                    "installation_id": self._installation_id,
                    "revision": self._installation_revision,
                    "artifact_sha256": self._artifact_sha256,
                    "skipped_mask_annotations": skipped_mask_annotations,
                }
            )
        finally:
            staged_output.cleanup()

    def build_export_archive(
        self,
        *,
        media_type: str,
        project_name: str,
        classes: list[str],
        tasks_data: list[dict[str, Any]],
        include_attributes: bool = True,
        mask_objects_by_task: dict[str, dict[str, Any]] | None = None,
        video_frame_mode: str = "keyframes",
        axis_frame: str = "iso",
    ) -> bytes:
        raise NotImplementedError(
            "stdio format adapters only support render_export via ExportArchiveSink"
        )


__all__ = ["StdioFormatAdapter", "LegacyPackagingAdapter"]
