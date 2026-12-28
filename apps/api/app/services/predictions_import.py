"""将外部预测导入为待审候选，来源记为 external_import。

原生 JSON、COCO 与 YOLO 等格式均通过统一格式注册表解析为标准批次，再由宿主
执行掩码校验、对象落库、权限校验与预测写入。所有格式均支持只校验不写入的预览。
"""

from __future__ import annotations

import hashlib
import math
import tempfile
import uuid
from collections.abc import Mapping
from pathlib import Path
from typing import Any

from pydantic import TypeAdapter, ValidationError
from sqlalchemy import select
from sqlalchemy.ext.asyncio import AsyncSession

from app.modules.labeling.format_adapter_contract import validate_option_values
from app.schemas._jsonb_types import Geometry
from app.schemas.native_json import ImportErrorEntry, ImportResult
from app.services.labeling_core_read_relations import (
    get_core_row,
    prediction_row,
    task_row,
)
from app.services.labeling_prediction_contract import (
    ApplyPredictionResultPort,
    ApplyPredictionResultRequest,
)
from app.services.labeling_prediction_records import purge_imported_prediction_records
from app.services.labeling_write_scope import capture_labeling_write_scope
from app.services.mask_formats.adapters import VIDEO_PREDICTION_UNITS
from app.services.mask_formats.contracts import ParsedImportShape, StagedObject
from app.services.mask_formats.dynamic_registry import resolve_format_adapter
from app.services.mask_formats.runtime import format_host
from app.services.prediction import PredictionService, derive_tool_unit_from_result
from app.services.project_access import get_workspace_project
from app.services.raster_mask_storage import (
    assert_raster_mask_write_enabled,
    resolve_mask_reference_objects,
    store_mask_reference_objects,
)
from app.services.raster_mask_validation import validate_mask_geometry_for_task
from app.utils.raster_mask_rle import coco_rle_area

_GEOMETRY_ADAPTER = TypeAdapter(Geometry)


def internal_geometry_to_ls_shape(
    geometry: dict[str, Any],
    class_name: str,
    confidence: float | None,
) -> dict[str, Any] | None:
    """把内部 Geometry 反向适配为 LabelStudio shape.

    平台 prediction.result JSONB 列存的是 LS 标准格式 (apps/api/app/services/
    prediction.py:to_internal_shape 是读路径的反向). 这里走"导入端 -> LS shape"
    适配, 之后复用 labeling prediction-result port 写入.

    返回 None 表示不支持的 kind, 调用方应把 errors[] 累计.

    几何归一化坐标 [0, 1]; LabelStudio 历史用 [0, 100] 表示百分比, 所以 *100.
    """
    kind = geometry.get("type")
    score = confidence if confidence is not None else None

    if kind == "bbox":
        try:
            return {
                "type": "rectanglelabels",
                "value": {
                    "x": float(geometry["x"]) * 100,
                    "y": float(geometry["y"]) * 100,
                    "width": float(geometry["w"]) * 100,
                    "height": float(geometry["h"]) * 100,
                    "rectanglelabels": [class_name],
                },
                "score": score,
            }
        except (KeyError, TypeError, ValueError):
            return None

    if kind == "polygon":
        points = geometry.get("points") or []
        if len(points) < 3:
            return None
        ls_points = [
            [float(pt[0]) * 100, float(pt[1]) * 100] for pt in points if len(pt) == 2
        ]
        if len(ls_points) < 3:
            return None
        value: dict[str, Any] = {
            "points": ls_points,
            "polygonlabels": [class_name],
        }
        holes = geometry.get("holes") or []
        if holes:
            value["holes"] = [
                [
                    [float(pt[0]) * 100, float(pt[1]) * 100]
                    for pt in hole
                    if len(pt) == 2
                ]
                for hole in holes
            ]
        return {"type": "polygonlabels", "value": value, "score": score}

    if kind == "multi_polygon":
        polygons = geometry.get("polygons") or []
        if not polygons:
            return None
        ls_polys: list[dict[str, Any]] = []
        for poly in polygons:
            pts = poly.get("points") or []
            if len(pts) < 3:
                continue
            entry: dict[str, Any] = {
                "points": [
                    [float(pt[0]) * 100, float(pt[1]) * 100]
                    for pt in pts
                    if len(pt) == 2
                ]
            }
            holes = poly.get("holes") or []
            if holes:
                entry["holes"] = [
                    [
                        [float(pt[0]) * 100, float(pt[1]) * 100]
                        for pt in hole
                        if len(pt) == 2
                    ]
                    for hole in holes
                ]
            ls_polys.append(entry)
        if not ls_polys:
            return None
        return {
            "type": "polygonlabels",
            "value": {"polygons": ls_polys, "polygonlabels": [class_name]},
            "score": score,
        }

    if kind == "polyline":
        points = geometry.get("points") or []
        if len(points) < 2:
            return None
        ls_points = [
            [float(pt[0]) * 100, float(pt[1]) * 100] for pt in points if len(pt) == 2
        ]
        if len(ls_points) < 2:
            return None
        return {
            "type": "polylinelabels",
            "value": {"points": ls_points, "polylinelabels": [class_name]},
            "score": score,
        }

    if kind == "rotated_bbox":
        try:
            cx = float(geometry["cx"])
            cy = float(geometry["cy"])
            w = float(geometry["w"])
            h = float(geometry["h"])
            angle = float(geometry["angle"]) % 360
        except (KeyError, TypeError, ValueError):
            return None
        if w <= 0 or h <= 0:
            return None

        rad = math.radians(angle)
        cos_a = math.cos(rad)
        sin_a = math.sin(rad)
        x = cx + (-w / 2) * cos_a - (-h / 2) * sin_a
        y = cy + (-w / 2) * sin_a + (-h / 2) * cos_a
        return {
            "type": "rectanglelabels",
            "value": {
                "x": x * 100,
                "y": y * 100,
                "width": w * 100,
                "height": h * 100,
                "rotation": angle,
                "rectanglelabels": [class_name],
            },
            "score": score,
        }

    if kind == "keypoint":
        points = geometry.get("points") or []
        if not points:
            return None
        ls_points: list[dict[str, Any]] = []
        for pt in points:
            try:
                if isinstance(pt, dict):
                    x = float(pt["x"])
                    y = float(pt["y"])
                    v = int(pt.get("v", 2))
                elif isinstance(pt, (list, tuple)) and len(pt) >= 2:
                    x = float(pt[0])
                    y = float(pt[1])
                    v = int(pt[2]) if len(pt) >= 3 else 2
                else:
                    continue
            except (KeyError, TypeError, ValueError):
                continue
            ls_points.append({"x": x * 100, "y": y * 100, "v": v})
        if not ls_points:
            return None
        return {
            "type": "keypointlabels",
            "value": {"points": ls_points, "keypointlabels": [class_name]},
            "score": score,
        }

    if kind == "raster_mask":
        return {
            "type": "raster_mask",
            "class_name": class_name,
            "geometry": geometry,
            "confidence": score,
            "tool_unit_id": "region",
            "attributes": {},
        }

    if kind in VIDEO_PREDICTION_UNITS:
        return {
            "type": kind,
            "class_name": class_name,
            "geometry": geometry,
            "confidence": score,
            "tool_unit_id": VIDEO_PREDICTION_UNITS[kind],
            "attributes": {},
        }

    return None


def _empty_purge_counts() -> dict[str, int]:
    return {"ml_backend": 0, "external_import": 0, "unknown": 0, "total": 0}


async def _purge_predictions(
    db: AsyncSession,
    *,
    project_id: uuid.UUID,
    task_ids: list[uuid.UUID] | set[uuid.UUID] | None = None,
    source_scope: str = "external_import",
    dry_run: bool = False,
) -> dict[str, int]:
    """Count and optionally delete predictions by project, task scope, and source.

    PredictionMeta 通过 FK 引用 predictions.id (无 CASCADE), 必须先删 meta 再删 prediction.
    """
    if source_scope not in {"ml_backend", "external_import", "all"}:
        raise ValueError(
            "source_scope must be one of: ml_backend, external_import, all"
        )

    normalized_task_ids = None
    if task_ids is not None:
        normalized_task_ids = list(dict.fromkeys(task_ids))
        if not normalized_task_ids:
            return _empty_purge_counts()

    if not dry_run:
        data = await purge_imported_prediction_records(
            db,
            project_id=project_id,
            task_ids=normalized_task_ids,
            source_scope=source_scope,
        )
        return {
            "ml_backend": data.ml_backend,
            "external_import": data.external_import,
            "unknown": data.unknown,
            "total": data.total,
        }

    filters = [prediction_row.project_id == project_id]
    if normalized_task_ids is not None:
        filters.append(prediction_row.task_id.in_(normalized_task_ids))
    if source_scope != "all":
        filters.append(prediction_row.source == source_scope)

    target_rows = (
        await db.execute(
            select(prediction_row.id, prediction_row.source).where(*filters)
        )
    ).all()
    target_ids = [row[0] for row in target_rows]
    counts = _empty_purge_counts()
    for _, source in target_rows:
        key = source if source in {"ml_backend", "external_import"} else "unknown"
        counts[key] += 1
        counts["total"] += 1
    if not target_ids:
        return counts

    return counts


async def _hold_import_authority(
    db: AsyncSession, *, actor_id: uuid.UUID | None, project_id: uuid.UUID
) -> None:
    from fastapi import HTTPException

    from app.services.project_access import (
        bind_project_write_policy_resolver,
        restore_project_write_policy_failure,
    )
    from yoao_server_core.workspace.access import (
        ProjectWritePolicyFailure,
        ProjectWritePolicyRequest,
    )

    if actor_id is None:
        raise HTTPException(status_code=401, detail="Authentication required")
    resolver = bind_project_write_policy_resolver(db)
    try:
        access = await resolver.resolve(
            ProjectWritePolicyRequest(actor_id=actor_id, project_id=project_id)
        )
    except ProjectWritePolicyFailure as exc:
        restore_project_write_policy_failure(exc)
    if not access.is_manager:
        raise HTTPException(status_code=403, detail="项目管理权限已变化")


def _safe_stage_filename(filename: str) -> str:
    candidate = Path(filename or "file").name
    if not candidate or candidate in {".", ".."} or "\x00" in candidate:
        return "file"
    return candidate


async def import_predictions(
    db: AsyncSession,
    project_id: uuid.UUID,
    file_bytes: bytes,
    *,
    format_id: str,
    filename: str = "file",
    actor_id: uuid.UUID | None,
    job_id: uuid.UUID | None,
    options: Mapping[str, Any] | None = None,
    model_version_fallback: str | None = None,
    overwrite_existing: bool = False,
    dry_run: bool = False,
    purged_tasks: set[uuid.UUID] | None = None,
) -> ImportResult:
    """Resolve format adapter from the unified registry and persist prediction candidates."""
    project = await get_workspace_project(db, project_id=project_id)
    if project is None:
        raise ValueError("project not found")
    adapter = await resolve_format_adapter(db, format_id, target="predictions")
    capability = adapter.descriptor.import_capability
    media_type = project.data_type or "image"
    if (
        capability is None
        or "predictions" not in capability.targets
        or media_type not in adapter.descriptor.media_types
    ):
        raise ValueError(
            f"format {format_id!r} does not support prediction import for {media_type} projects"
        )

    raw_options = dict(options or {})
    image_size_hint = raw_options.pop("image_size_hint", None)
    if (
        image_size_hint is not None
        and "prediction_default_image_size" not in capability.host_panels
    ):
        raise ValueError(f"format {format_id!r} does not accept image_size_hint")
    validated_options = validate_option_values(capability.options, raw_options)
    adapter_options: dict[str, Any] = dict(validated_options)
    if image_size_hint is not None:
        adapter_options["image_size_hint"] = image_size_hint

    if not dry_run:
        await _hold_import_authority(db, actor_id=actor_id, project_id=project_id)

    safe_name = _safe_stage_filename(filename)
    sha256 = hashlib.sha256(file_bytes).hexdigest()
    host, project_ctx = format_host(db, project)
    with tempfile.TemporaryDirectory(prefix="prediction-import-") as temp_dir:
        local_path = Path(temp_dir) / safe_name
        local_path.write_bytes(file_bytes)
        staged = StagedObject(
            object_key=f"prediction-import/{project_id}/{sha256}/{safe_name}",
            sha256=sha256,
            local_path=str(local_path),
            size_bytes=len(file_bytes),
        )
        batch = await adapter.parse_import(
            host,
            project=project_ctx,
            staged=staged,
            options=adapter_options,
            target="predictions",
        )

    result = ImportResult(dry_run=dry_run)
    result.errors.extend(
        ImportErrorEntry(task_match=dict(err.task_match), reason=err.reason)
        for err in batch.errors
    )
    result.skipped += batch.skipped

    svc: ApplyPredictionResultPort = PredictionService(db)
    stored_mask_keys: set[str] = set()
    task_cache: dict[uuid.UUID, Any] = {}
    purged_tasks = purged_tasks if purged_tasks is not None else set()

    for record in batch.records:
        match_dict = dict(record.task_match)
        if record.task_id not in task_cache:
            task_cache[record.task_id] = await get_core_row(
                db, task_row, record.task_id
            )
        task = task_cache[record.task_id]
        if task is None:
            result.errors.append(
                ImportErrorEntry(
                    task_match=match_dict,
                    reason="task not found in project",
                )
            )
            result.skipped += 1
            continue

        mask_geometries: list[dict[str, Any]] = []
        normalized_shapes: list[tuple[ParsedImportShape, dict[str, Any]]] = []
        resolved_masks: list[tuple[dict[str, Any], dict[str, Any]]] = []
        try:
            for shape in record.shapes:
                geometry = dict(shape.geometry)
                if geometry.get("type") in {"raster_mask", "video_track_mask"}:
                    validated = _GEOMETRY_ADAPTER.validate_python(geometry)
                    normalized = validated.model_dump(
                        mode="json", by_alias=True, exclude_unset=True
                    )
                    await validate_mask_geometry_for_task(db, task, normalized)
                    mask_geometries.append(normalized)
                    normalized_shapes.append((shape, normalized))
                else:
                    normalized_shapes.append((shape, geometry))
            if mask_geometries:
                resolved_masks = resolve_mask_reference_objects(
                    mask_geometries,
                    {key: dict(val) for key, val in record.mask_objects.items()},
                )
                if any(coco_rle_area(rle) == 0 for _, rle in resolved_masks):
                    raise ValueError("raster mask must contain foreground pixels")
                assert_raster_mask_write_enabled(project)
        except (ValidationError, ValueError) as exc:
            result.errors.append(
                ImportErrorEntry(
                    task_match=match_dict,
                    reason=f"invalid geometry: {exc}",
                )
            )
            result.skipped += 1
            continue

        ls_shapes: list[dict[str, Any]] = []
        shape_errors: list[str] = []
        for shape, geometry in normalized_shapes:
            ls_shape = internal_geometry_to_ls_shape(
                geometry, shape.class_name, shape.confidence
            )
            if ls_shape is None:
                kind = geometry.get("type")
                shape_errors.append(f"unsupported geometry kind: {kind!r}")
                continue
            ls_shapes.append(ls_shape)

        units = {derive_tool_unit_from_result([shape]) for shape in ls_shapes}
        if len(units) > 1:
            ls_shapes = []
            shape_errors.append("prediction entry shapes must use one tool unit")

        for reason in shape_errors:
            result.errors.append(ImportErrorEntry(task_match=match_dict, reason=reason))
            result.skipped += 1

        if not ls_shapes:
            continue

        if dry_run:
            result.imported += 1
            continue

        if overwrite_existing and task.id not in purged_tasks:
            await _purge_predictions(
                db,
                project_id=project_id,
                task_ids=[task.id],
                source_scope="external_import",
            )
            purged_tasks.add(task.id)

        if resolved_masks:
            unstored = [
                item
                for item in resolved_masks
                if str(item[0]["object_key"]) not in stored_mask_keys
            ]
            await store_mask_reference_objects(
                db,
                mask_geometries,
                unstored,
                task_id=task.id,
            )
            stored_mask_keys.update(
                str(reference["object_key"]) for reference, _ in unstored
            )

        await svc.apply_prediction_result(
            ApplyPredictionResultRequest(
                task_id=task.id,
                project_id=project_id,
                ml_backend_id=None,
                result=ls_shapes,
                score=record.score,
                model_version=record.model_version or model_version_fallback,
                source="external_import",
                write_scope=capture_labeling_write_scope(
                    task,
                    actor_id=actor_id,
                    actor_known=actor_id is not None,
                    operation="prediction_import",
                    execution_scope=None,
                    execution_scope_known=True,
                    job_id=job_id,
                    job_id_known=True,
                ),
            ),
        )
        result.imported += 1

    return result
