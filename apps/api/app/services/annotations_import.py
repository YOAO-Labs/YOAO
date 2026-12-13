"""通过 Labeling 导入原生 JSON 中的正式标注，不读取 predictions[]。

标注归本次操作者，attributes._imported 标记其导入来源。
默认追加；覆盖模式只替换匹配任务中此前导入的标注（ADR-0028）。
"""

from __future__ import annotations

import logging
import uuid
from typing import Any

from pydantic import TypeAdapter, ValidationError
from sqlalchemy.ext.asyncio import AsyncSession
from app.modules.assets_catalog.axis_convention import apply_to_psr
from app.modules.assets_catalog.spatial_values import LidarAxisConvention

from app.services.project_access import get_workspace_project
from app.schemas.native_json import (
    ImportErrorEntry,
    ImportResult,
    NativeJsonEnvelope,
    read_native_json_upload,
)
from app.schemas._jsonb_types import Geometry
from app.services.annotation_track_identity import prepare_compact_track_identity
from app.services.annotation_propagation import _new_track_id
from app.services.scene_track_domain import SceneTrackIntegrityError
from app.services.labeling_scene import resolve_task_scene_frames
from app.modules.labeling.cross_frame_write_policy import (
    SCENE_TRACK_2D_GEOMETRY_TYPES,
    SCENE_TRACK_GEOMETRY_TYPES,
)
from app.modules.labeling.annotation_transfer_contract import (
    ANNOTATION_TRANSFER_PROTOCOL,
    CreateImportedAnnotation,
    ImportedInterval,
    PurgeImportedAnnotations,
    ReadImportCameraFacts,
    ReplaceImportedSceneTrack,
)
from app.services.labeling_annotation_transfer import (
    AnnotationTransferRejected,
    annotation_transfer_command,
)
from app.services.raster_mask_storage import (
    assert_raster_mask_write_enabled,
    resolve_mask_reference_objects,
    store_mask_reference_objects,
)
from app.services.raster_mask_validation import validate_mask_geometry_for_task
from app.services.task_matcher import resolve_task
from app.utils.raster_mask_rle import coco_rle_area

logger = logging.getLogger(__name__)

_ALLOWED_SOURCES = {"manual", "prediction_based", "interpolated"}

_GEOMETRY_TO_TOOL_UNIT: dict[str, str] = {
    "polyline": "polyline",
    "rotated_bbox": "rotated_bbox",
    "keypoint": "keypoint",
    "polygon": "region",
    "multi_polygon": "region",
    "raster_mask": "region",
    "video_mask": "region",
    "video_track_mask": "region",
    "video_polygon": "region",
    "video_polyline": "polyline",
    "video_rotated_bbox": "rotated_bbox",
    "video_keypoint": "keypoint",
}

_GEOMETRY_ADAPTER = TypeAdapter(Geometry)
_AXIS_CONVENTION_ADAPTER = TypeAdapter(LidarAxisConvention)


def _derive_tool_unit(geometry_type: str | None) -> str:
    """按 geometry.type 派生 tool_unit_id; 其余 kind（含 bbox）→ bbox."""
    if geometry_type is None:
        return "bbox"
    return _GEOMETRY_TO_TOOL_UNIT.get(geometry_type, "bbox")


async def _purge_imported_annotations(db: AsyncSession, task_id: uuid.UUID) -> None:
    """overwrite=true 时: 删除该 task 下 attributes._imported == 'true' 的标注行。

    只删导入子集，绝不碰人工标注。
    """
    await annotation_transfer_command(
        db,
        PurgeImportedAnnotations(
            schema=ANNOTATION_TRANSFER_PROTOCOL,
            operation="purge_imported_annotations",
            task_id=task_id,
        ),
    )


async def _apply_imported_scene_tracks(
    db: AsyncSession,
    *,
    project_id: uuid.UUID,
    envelope: NativeJsonEnvelope,
    operator_user_id: uuid.UUID,
    result: ImportResult,
) -> None:
    """Replace member-derived envelopes with exported authoritative intervals."""
    for entry in envelope.scene_tracks:
        data = await annotation_transfer_command(
            db,
            ReplaceImportedSceneTrack(
                schema=ANNOTATION_TRANSFER_PROTOCOL,
                operation="replace_imported_scene_track",
                project_id=project_id,
                actor_id=operator_user_id,
                track_id=entry.track_id,
                scene_name=entry.scene_name,
                class_name=entry.class_name,
                intervals=[
                    ImportedInterval(
                        interval_id=uuid.uuid4(),
                        start_frame=interval.start_frame,
                        end_frame=interval.end_frame,
                    )
                    for interval in entry.intervals
                ],
                attributes=dict(entry.attributes or {}),
                attributes_meta=dict(entry.attributes_meta or {}),
                presence_mode=entry.presence_mode,
                owner_sensor_role=entry.owner_sensor_role,
            ),
        )
        assert data.scene_track is not None
        if not data.scene_track.updated:
            result.errors.append(
                ImportErrorEntry(
                    task_match={
                        "scene_name": entry.scene_name,
                        "track_id": entry.track_id,
                    },
                    reason=data.scene_track.reason or "scene track import failed",
                )
            )


async def import_native_json_annotations(
    db: AsyncSession,
    project_id: uuid.UUID,
    file_bytes: bytes,
    *,
    operator_user_id: uuid.UUID,
    overwrite: bool = False,
    dry_run: bool = False,
) -> ImportResult:
    """导入原生 JSON 中的 annotations[]。

    语义决策见 ADR-0028:
    - D1 · user_id 归操作者, 原 user_id 转存 attributes._imported_user_id
    - D2 · 保留原始 source（允许集合内）, attributes._imported=true 标记
    - D3 · 默认 append; overwrite 时仅清理 _imported==true 子集
    - D5 · created_at 保留原值（若有）, was_cancelled=False, lead_time 不设
    - D6 · 循环结束后批量更新 task 统计, 抑制 batch 自动流转
    """
    envelope = read_native_json_upload(file_bytes)

    result = ImportResult(dry_run=dry_run)
    purged_tasks: set[uuid.UUID] = set()
    affected_tasks: set[uuid.UUID] = set()
    stored_mask_keys: set[str] = set()
    dry_run_primary_tracks: set[tuple[uuid.UUID, str]] = set()
    dry_run_camera_members: set[tuple[uuid.UUID, str, str, str]] = set()
    task_scene_cache: dict[uuid.UUID, Any] = {}

    camera_track_owners: dict[tuple[str | None, str], str] = {}
    camera_track_owners_by_id: dict[str, set[str]] = {}
    for st_entry in envelope.scene_tracks:
        if st_entry.owner_sensor_role is not None:
            camera_track_owners[(st_entry.scene_name, st_entry.track_id)] = (
                st_entry.owner_sensor_role
            )
            camera_track_owners_by_id.setdefault(st_entry.track_id, set()).add(
                st_entry.owner_sensor_role
            )

    def _declared_camera_owner(
        scene_name: str | None,
        track_id_value: str | None,
        sensor_role_value: str | None,
    ) -> str | None:
        if track_id_value is None or sensor_role_value is None:
            return None
        if (scene_name, track_id_value) in camera_track_owners:
            owner = camera_track_owners[(scene_name, track_id_value)]
            return owner if owner == sensor_role_value else None
        if (None, track_id_value) in camera_track_owners:
            owner = camera_track_owners[(None, track_id_value)]
            return owner if owner == sensor_role_value else None
        candidates = camera_track_owners_by_id.get(track_id_value)
        if scene_name is None and candidates == {sensor_role_value}:
            return sensor_role_value
        return None

    async def _task_scene_frame(task_id_value: uuid.UUID):
        if task_id_value not in task_scene_cache:
            task_scene_cache[task_id_value] = (
                await resolve_task_scene_frames(db, [task_id_value])
            )[task_id_value]
        return task_scene_cache[task_id_value]

    project = await get_workspace_project(db, project_id=project_id)
    project_tool_bindings: dict[str, Any] = (
        project.tool_bindings or {} if project else {}
    )

    from app.modules.workspace.configuration_policy import lookup_classes_for_tool_unit

    for block in envelope.tasks:
        match_dict = block.task_match.model_dump(exclude_none=True)
        if "file_path" not in match_dict and block.file_path:
            match_dict["file_path"] = block.file_path

        if not block.annotations:
            continue

        task = await resolve_task(db, project_id, match_dict)
        if task is None:
            for _ in block.annotations:
                result.errors.append(
                    ImportErrorEntry(
                        task_match=match_dict,
                        reason="task not found in project",
                    )
                )
                result.skipped += 1
            continue

        if not dry_run:
            from app.services.annotation_evidence import lock_tasks_for_evidence

            await lock_tasks_for_evidence(db, [task.id], nowait=True)

        for entry in sorted(
            block.annotations, key=lambda item: item.sensor_role is not None
        ):
            if not entry.class_name:
                result.errors.append(
                    ImportErrorEntry(
                        task_match=match_dict,
                        reason="missing class_name",
                    )
                )
                result.skipped += 1
                continue

            if not isinstance(entry.geometry, dict) or not entry.geometry.get("type"):
                result.errors.append(
                    ImportErrorEntry(
                        task_match=match_dict,
                        reason="invalid geometry: must be dict with 'type' field",
                    )
                )
                result.skipped += 1
                continue

            try:
                validated_geometry = _GEOMETRY_ADAPTER.validate_python(entry.geometry)
                entry.geometry = validated_geometry.model_dump(
                    mode="json", by_alias=True, exclude_unset=True
                )
                if (
                    entry.geometry["type"] == "box_3d"
                    and "axis_frame" in entry.geometry
                ):
                    frame = entry.geometry.pop("axis_frame")
                    if frame == "source":
                        convention = _AXIS_CONVENTION_ADAPTER.validate_python(
                            entry.geometry.pop("axis_convention", None)
                        )
                        entry.geometry.update(apply_to_psr(entry.geometry, convention))
                    elif frame != "iso":
                        raise ValueError("invalid box_3d axis_frame")
                mask_objects = resolve_mask_reference_objects(
                    entry.geometry, envelope.mask_objects
                )
                await validate_mask_geometry_for_task(db, task, entry.geometry)
                if entry.geometry.get("type") == "raster_mask" and any(
                    coco_rle_area(rle) == 0 for _, rle in mask_objects
                ):
                    raise ValueError("raster mask must contain foreground pixels")
                if entry.geometry.get("type") == "raster_mask":
                    assert_raster_mask_write_enabled(project)
            except ValidationError as exc:
                result.errors.append(
                    ImportErrorEntry(
                        task_match=match_dict,
                        reason=f"invalid geometry: {exc.errors()[:2]}",
                    )
                )
                result.skipped += 1
                continue
            except ValueError as exc:
                result.errors.append(
                    ImportErrorEntry(
                        task_match=match_dict, reason=f"invalid geometry: {exc}"
                    )
                )
                result.skipped += 1
                continue

            tool_unit_id = entry.tool_unit_id or _derive_tool_unit(
                entry.geometry.get("type")
            )
            geom_type = str(entry.geometry.get("type") or "")

            geometry, track_id = prepare_compact_track_identity(
                entry.geometry, entry.track_id
            )
            if geometry.get("type") == "box_3d" and track_id is None:
                track_id = _new_track_id()

            scene_frame_info = None
            declared_owner_sensor_role: str | None = None
            if entry.sensor_role is not None and track_id is not None:
                scene_frame_info = await _task_scene_frame(task.id)
                declared_owner_sensor_role = _declared_camera_owner(
                    scene_frame_info.scene_name, track_id, entry.sensor_role
                )

            allowed = set(
                lookup_classes_for_tool_unit(project_tool_bindings, tool_unit_id)
            )
            if (
                entry.sensor_role is not None
                and track_id is not None
                and declared_owner_sensor_role is None
            ):
                allowed |= set(
                    lookup_classes_for_tool_unit(project_tool_bindings, "lidar_box_3d")
                )
            if (
                allowed
                and entry.class_name != "__unknown"
                and entry.class_name not in allowed
            ):
                result.errors.append(
                    ImportErrorEntry(
                        task_match=match_dict,
                        reason=(
                            f"class_name '{entry.class_name}' 不在工具单位 "
                            f"'{tool_unit_id}' 的类别集合内"
                        ),
                    )
                )
                result.skipped += 1
                continue

            source = entry.source if entry.source in _ALLOWED_SOURCES else "manual"

            attributes: dict[str, Any] = dict(entry.attributes or {})
            attributes["_imported"] = True
            if entry.user_id is not None:
                attributes["_imported_user_id"] = str(entry.user_id)

            if not dry_run:
                if overwrite and task.id not in purged_tasks:
                    await _purge_imported_annotations(db, task.id)
                    purged_tasks.add(task.id)

                if mask_objects:
                    unstored = [
                        item
                        for item in mask_objects
                        if str(item[0]["object_key"]) not in stored_mask_keys
                    ]
                    await store_mask_reference_objects(
                        db,
                        entry.geometry,
                        unstored,
                        task_id=task.id,
                    )
                    stored_mask_keys.update(
                        str(reference["object_key"]) for reference, _ in unstored
                    )

            temporal_role = entry.temporal_role or (
                "derived" if source == "interpolated" else "sample"
            )
            sensor_item_id = None
            scene_track_id = None
            owner_sensor_role: str | None = None
            if entry.sensor_role is not None:
                if (
                    declared_owner_sensor_role is not None
                    and geom_type not in SCENE_TRACK_2D_GEOMETRY_TYPES
                ):
                    result.errors.append(
                        ImportErrorEntry(
                            task_match=match_dict,
                            reason=f"geometry type '{geom_type}' cannot belong to a camera SceneTrack",
                        )
                    )
                    result.skipped += 1
                    continue
                camera_data = await annotation_transfer_command(
                    db,
                    ReadImportCameraFacts(
                        schema=ANNOTATION_TRANSFER_PROTOCOL,
                        operation="read_import_camera_facts",
                        task_id=task.id,
                        track_id=track_id,
                        sensor_role=entry.sensor_role,
                        overwrite=dry_run and overwrite,
                        annotation_type=geom_type,
                        owner_sensor_role=declared_owner_sensor_role,
                    ),
                )
                assert camera_data.camera_facts is not None
                facts = camera_data.camera_facts
                sensor_item_id = facts.sensor_dataset_item_id
                if sensor_item_id is None:
                    result.errors.append(
                        ImportErrorEntry(
                            task_match=match_dict,
                            reason=f"camera role '{entry.sensor_role}' is not linked to task",
                        )
                    )
                    result.skipped += 1
                    continue
                scene_track_id = facts.scene_track_id
                if track_id is not None:
                    if declared_owner_sensor_role is not None:
                        owner_sensor_role = declared_owner_sensor_role
                        assert scene_frame_info is not None
                        if (
                            scene_frame_info.scene_id is None
                            or scene_frame_info.frame_index is None
                        ):
                            result.errors.append(
                                ImportErrorEntry(
                                    task_match=match_dict,
                                    reason=(
                                        f"camera track '{track_id}' requires a scene task"
                                    ),
                                )
                            )
                            result.skipped += 1
                            continue
                    elif (
                        scene_track_id is None
                        and (task.id, track_id) not in dry_run_primary_tracks
                    ):
                        result.errors.append(
                            ImportErrorEntry(
                                task_match=match_dict,
                                reason=(
                                    f"camera member track '{track_id}' has no primary 3D annotation"
                                ),
                            )
                        )
                        result.skipped += 1
                        continue
                    camera_member_key = (
                        task.id,
                        track_id,
                        entry.sensor_role,
                        geom_type,
                    )
                    if dry_run and camera_member_key in dry_run_camera_members:
                        result.errors.append(
                            ImportErrorEntry(
                                task_match=match_dict,
                                reason=(
                                    f"camera member for role '{entry.sensor_role}' already exists"
                                ),
                            )
                        )
                        result.skipped += 1
                        continue
                    if facts.member_exists:
                        result.errors.append(
                            ImportErrorEntry(
                                task_match=match_dict,
                                reason=f"camera member for role '{entry.sensor_role}' already exists",
                            )
                        )
                        result.skipped += 1
                        continue

            if dry_run:
                if entry.sensor_role is not None and track_id is not None:
                    dry_run_camera_members.add(
                        (task.id, track_id, entry.sensor_role, geom_type)
                    )
                elif geometry.get("type") == "box_3d" and track_id is not None:
                    dry_run_primary_tracks.add((task.id, track_id))
                result.imported += 1
                continue

            scene_id = None
            frame_index = None
            if (
                entry.sensor_role is None
                and geom_type in SCENE_TRACK_GEOMETRY_TYPES
                and track_id is not None
            ):
                frame = await _task_scene_frame(task.id)
                scene_id, frame_index = frame.scene_id, frame.frame_index
            elif owner_sensor_role is not None and scene_track_id is None:
                frame = scene_frame_info or await _task_scene_frame(task.id)
                scene_id, frame_index = frame.scene_id, frame.frame_index
            annotation_id = uuid.uuid4()
            try:
                async with db.begin_nested():
                    await annotation_transfer_command(
                        db,
                        CreateImportedAnnotation(
                            schema=ANNOTATION_TRANSFER_PROTOCOL,
                            operation="create_imported_annotation",
                            annotation_id=annotation_id,
                            task_id=task.id,
                            project_id=project_id,
                            actor_id=operator_user_id,
                            source=source,
                            annotation_type=entry.geometry["type"],
                            tool_unit_id=tool_unit_id,
                            class_name=entry.class_name,
                            geometry=geometry,
                            track_id=track_id,
                            confidence=entry.confidence,
                            attributes=attributes,
                            temporal_role=temporal_role,
                            created_at=entry.created_at,
                            scene_track_id=scene_track_id,
                            sensor_dataset_item_id=sensor_item_id,
                            sensor_role=entry.sensor_role,
                            sensor_visibility=entry.sensor_visibility,
                            calibration_revision=entry.calibration_revision,
                            calibration_digest=entry.calibration_digest,
                            scene_id=scene_id,
                            frame_index=frame_index,
                            owner_sensor_role=owner_sensor_role,
                        ),
                    )
            except AnnotationTransferRejected as exc:
                if scene_id is not None or exc.reason in {
                    "camera_member_duplicate",
                    "scene_track_missing",
                    "camera_role_not_linked",
                    "track_sensor_scope_conflict",
                }:
                    result.errors.append(
                        ImportErrorEntry(
                            task_match=match_dict,
                            reason=f"scene track conflict ({exc.reason}): {exc}",
                        )
                    )
                    result.skipped += 1
                    continue
                raise
            except SceneTrackIntegrityError as exc:
                result.errors.append(
                    ImportErrorEntry(
                        task_match=match_dict,
                        reason=f"scene track conflict ({exc.code}): {exc}",
                    )
                )
                result.skipped += 1
                continue
            affected_tasks.add(task.id)
            result.imported += 1

    if affected_tasks and not dry_run:
        await db.flush()
        await _apply_imported_scene_tracks(
            db,
            project_id=project_id,
            envelope=envelope,
            operator_user_id=operator_user_id,
            result=result,
        )
        from app.services.annotation import AnnotationService
        from app.services.annotation_evidence import record_annotation_actors_for_tasks

        await record_annotation_actors_for_tasks(
            db, affected_tasks, operator_user_id, nowait=True
        )

        svc = AnnotationService(db)
        for task_id in affected_tasks:
            await svc._update_task_stats(task_id, trigger_batch_transitions=False)

    return result
