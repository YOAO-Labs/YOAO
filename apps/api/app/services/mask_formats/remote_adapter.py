from __future__ import annotations

import base64
import json
import uuid
from collections.abc import Mapping
from pathlib import Path
from typing import Any

from app.modules.labeling.format_adapter_contract import (
    FORMAT_ADAPTER_PROTOCOL_V1,
    FORMAT_ADAPTER_PROTOCOL_V2,
    FormatAdapterExportRenderRequest,
    FormatAdapterImportParseRequest,
    FormatAdapterParsedItem,
    MAX_IMPORT_PAYLOAD_BYTES,
    validate_option_values,
)
from app.modules.labeling.format_adapter_security import FormatAdapterHttpClient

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
    ExportFileEntry,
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


def _remote_item_identity(item: FormatAdapterParsedItem) -> str:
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


class RemoteFormatAdapter:
    needs_dataset_items_cache: bool = False

    def __init__(
        self,
        descriptor: FormatDescriptor,
        *,
        endpoint_url: str,
        auth_token: str | None,
        client: FormatAdapterHttpClient,
        protocol_version: str = FORMAT_ADAPTER_PROTOCOL_V1,
        installation_id: str | None = None,
        installation_revision: int | None = None,
    ) -> None:
        self.descriptor = descriptor
        self._endpoint_url = endpoint_url
        self._auth_token = auth_token
        self._client = client
        self._protocol_version = protocol_version
        self._installation_id = installation_id
        self._installation_revision = installation_revision

    def execution_identity(self) -> AdapterExecutionIdentity:
        return AdapterExecutionIdentity(
            format_id=self.descriptor.format_id,
            protocol_version=self._protocol_version,
            adapter_version=self.descriptor.adapter_version,
            manifest_version=self.descriptor.manifest_version,
            endpoint_url=self._endpoint_url,
            installation_id=self._installation_id,
            installation_revision=self._installation_revision,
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
            endpoint_url=self._endpoint_url,
            installation_id=self._installation_id,
            installation_revision=self._installation_revision,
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
        if staged.size_bytes > MAX_IMPORT_PAYLOAD_BYTES:
            raise ValueError("resource_budget_exceeded:max_external_import_bytes")
        raw = Path(staged.local_path).read_bytes()
        if len(raw) > MAX_IMPORT_PAYLOAD_BYTES:
            raise ValueError("resource_budget_exceeded:max_external_import_bytes")
        if (
            self._protocol_version == FORMAT_ADAPTER_PROTOCOL_V2
            and self.descriptor.import_capability is not None
        ):
            plugin_options = {
                key: value for key, value in options.items() if key != "overwrite"
            }
            wire_options = validate_option_values(
                self.descriptor.import_capability.options,
                plugin_options,
            )
        else:
            wire_options = options
        request = FormatAdapterImportParseRequest(
            protocol_version=self._protocol_version,
            format_id=self.descriptor.format_id,
            media_type=project.data_type or "image",
            staged_sha256=staged.sha256,
            content_base64=base64.b64encode(raw).decode("ascii"),
            mapping=mapping,
            options=wire_options,
        )
        response = await self._client.parse_import(
            self._endpoint_url, self._auth_token, request
        )
        return response.items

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
                    item_id=_remote_item_identity(item),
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
        if plan_item.source_index is None or plan_item.source_index >= len(
            parsed_items
        ):
            raise ValueError("format_plan_source_index_conflict")
        item = parsed_items[plan_item.source_index]
        if _remote_item_identity(item) != plan_item.item_id:
            raise ValueError("format_plan_item_digest_conflict")
        task = await self._resolve_task(
            host, media_type=media_type, media_path=item.media_path
        )
        if task is None or task.task_id != plan_item.task_id:
            raise ValueError("format_plan_task_conflict")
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
        if result.errors or result.skipped:
            raise ValueError("format_execute_diverged_from_preflight")
        return {
            "status": "committed",
            "task_id": str(task.task_id),
            "imported": result.imported,
            "skipped": 0,
        }

    async def parse_import(
        self,
        host: FormatHostPort,
        *,
        project: FormatProjectContext,
        staged: StagedObject,
        options: Mapping[str, Any],
        target: FormatImportTarget = "predictions",
    ) -> ParsedImportBatch:
        del host, project, staged, options
        raise ValueError(
            f"format_import_target_unsupported:{self.descriptor.format_id}:{target}"
        )

    async def render_export(
        self,
        host: FormatExportHost,
        context: ExportRenderContext,
        sink: ExportArchiveSink,
    ) -> None:
        tasks: list[dict[str, Any]] = []
        sent_task_ids: set[uuid.UUID] = set()
        skipped = 0
        is_v2 = self._protocol_version == FORMAT_ADAPTER_PROTOCOL_V2
        async for chunk in host.iter_image_tasks():
            for task in chunk:
                sent_task_ids.add(task.task_id)
                rows: list[dict[str, Any]] = []
                for annotation in task.annotations:
                    geometry = annotation.geometry or {}
                    if (
                        geometry.get("type") == "raster_mask"
                        or annotation.has_mask_reference
                    ):
                        skipped += 1
                        continue
                    row: dict[str, Any] = {
                        "class_name": annotation.class_name,
                        "tool_unit_id": annotation.tool_unit_id or "bbox",
                        "geometry": dict(geometry),
                        "source_id": str(annotation.id),
                    }
                    if context.include_attributes:
                        row["attributes"] = dict(annotation.attributes or {})
                    rows.append(row)
                task_payload: dict[str, Any] = {
                    "file_path": task.file_path,
                    "width": task.width,
                    "height": task.height,
                    "annotations": rows,
                }
                if is_v2:
                    task_payload["task_id"] = str(task.task_id)
                tasks.append(task_payload)
        await host.check_cancel()
        if (
            self._protocol_version == FORMAT_ADAPTER_PROTOCOL_V2
            and self.descriptor.export_capability is not None
        ):
            wire_options = validate_option_values(
                self.descriptor.export_capability.options,
                dict(context.options),
            )
        else:
            wire_options = dict(context.options)
        request = FormatAdapterExportRenderRequest(
            protocol_version=self._protocol_version,
            format_id=self.descriptor.format_id,
            media_type=context.media_type,
            options=wire_options,
            classes=list(context.classes),
            tasks=tasks,
        )
        response = await self._client.render_export(
            self._endpoint_url, self._auth_token, request
        )
        media_layout = list(getattr(response, "media_layout", ()))
        media_refs: list[ExportMediaRef] = []
        for entry in media_layout:
            task_uuid = uuid.UUID(entry.task_id)
            if task_uuid not in sent_task_ids:
                raise ValueError(f"unknown media_layout task_id: {entry.task_id}")
            media_refs.append(ExportMediaRef(path=entry.path, task_id=task_uuid))
        files = [(entry.path, entry.decoded_bytes()) for entry in response.files]
        sink.validate_entries(
            [*(path for path, _ in files), *(ref.path for ref in media_refs)]
        )
        for path, data in files:
            sink.write_file(ExportFileEntry(path=path, content=data, label_count=1))
        for ref in media_refs:
            await host.check_cancel()
            await host.copy_task_media(ref, sink)
        meta: dict[str, Any] = {"skipped_mask_annotations": skipped}
        if media_refs:
            meta["embedded_media_files"] = len(media_refs)
        sink.record_format_metadata(meta)

    async def preflight_export(
        self,
        host: FormatHostPort,
        *,
        project: FormatProjectContext,
        scope: dict[str, Any],
        options: dict[str, Any],
    ) -> MaskFormatPlan:
        return await LegacyPackagingAdapter(
            self.descriptor, unsupported_geometry=frozenset({"raster_mask"})
        ).preflight_export(
            host,
            project=project,
            scope=scope,
            options=options,
        )
