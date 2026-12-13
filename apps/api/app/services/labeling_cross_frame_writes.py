"""Execute cross-frame annotation writes through Labeling's native owner."""

from __future__ import annotations

import copy
from dataclasses import dataclass
import json
from typing import Literal
import uuid

from fastapi import HTTPException
from sqlalchemy import func, inspect, or_, select, text
from sqlalchemy.exc import DBAPIError
from sqlalchemy.ext.asyncio import AsyncSession
from sqlalchemy.orm import make_transient_to_detached
from sqlalchemy.orm.attributes import set_committed_value
from sqlalchemy.orm.util import identity_key

from app.modules.assets_catalog.spatial_contract import (
    LockCalibrationFactsRequest,
    SpatialFailure,
    normalize_calibration_record,
)
from app.modules.labeling.annotation_transfer_contract import (
    ANNOTATION_TRANSFER_PROTOCOL,
    ReadCameraLinks,
)
from app.modules.labeling.cross_frame_write_contract import (
    CROSS_FRAME_WRITE_FUNCTION,
    CrossFrameAnnotationSnapshot,
    CrossFrameSceneTrackEnsure,
    CrossFrameSourceFence,
    CrossFrameSourceSnapshot,
    CrossFrameTaskFence,
    CrossFrameTargetOverwrite,
    CrossFrameTargetWrite,
    CrossFrameWriteCommand,
    CrossFrameWriteData,
    CrossFrameWriteUnavailable,
    cross_frame_write_command,
)
from app.modules.labeling.cross_frame_write_data import CrossFrameWriteDataClient
from app.modules.labeling.cross_frame_write_policy import (
    CAMERA_2D_GEOMETRY_TYPES,
    INTERPOLATABLE_GEOMETRY_TYPES,
    PROPAGATABLE_GEOMETRY_TYPES,
    SCENE_TRACK_2D_GEOMETRY_TYPES,
    SCENE_TRACK_GEOMETRY_TYPES,
    compensate_psr,
    interpolate_2d_geometry,
    interpolate_psr,
)

from app.db.models.annotation import Annotation
from app.db.models.task import Task
from app.services.assets_spatial import AssetsSpatialGateway
from app.services.labeling_annotation_transfer import (
    AnnotationTransferRejected,
    annotation_transfer_command,
)
from app.services.labeling_core_read_relations import (
    annotation_row,
    get_core_row,
    scene_track_row,
    task_row,
)
from app.services.annotation_evidence import (
    record_annotation_actor,
    record_annotation_actors_for_tasks,
)
from app.services.annotation_propagation import _PropagateContext, _new_track_id
from app.services.labeling_annotation_statistics import update_annotation_statistics
from app.services.scene_track_domain import _attach_scene_track


_CROSS_FRAME_STEP = text(
    f"SELECT {CROSS_FRAME_WRITE_FUNCTION.partition('(')[0]}(CAST(:request AS jsonb))"
)
_LOCK_FAILURES = {"55P03", "40P01", "40001"}
_SOURCE_SYNC_FIELDS = (
    "track_id",
    "scene_track_id",
    "temporal_role",
    "version",
    "updated_at",
)


def _native_error_fields(error: BaseException):
    pending = [error]
    seen: set[int] = set()
    while pending:
        current = pending.pop()
        if id(current) in seen:
            continue
        seen.add(id(current))
        diagnostic = getattr(current, "diag", None)
        message = getattr(current, "message", None) or getattr(
            diagnostic, "message_primary", None
        )
        detail = getattr(current, "detail", None) or getattr(
            diagnostic, "message_detail", None
        )
        sqlstate = getattr(current, "sqlstate", None) or getattr(
            current, "pgcode", None
        )
        if (
            message == "aap_labeling_cross_frame_write_error"
            or sqlstate in _LOCK_FAILURES
        ):
            return message, detail, sqlstate
        for name in ("orig", "__cause__", "__context__"):
            child = getattr(current, name, None)
            if isinstance(child, BaseException):
                pending.append(child)
    return None, None, None


@dataclass(frozen=True)
class CrossFrameOverwriteSpec:
    source_annotation_id: uuid.UUID
    target_annotation_id: uuid.UUID
    expected_version: int
    expected_temporal_role: str


@dataclass(frozen=True)
class CrossFrameBatchStageResult:
    created: list[tuple[uuid.UUID, Annotation]]
    overwritten: list[tuple[uuid.UUID, Annotation, str]]
    motion_compensated: bool


class LabelingCrossFrameWriteService:
    """Keep the legacy AnnotationService tuple results and caller transaction."""

    def __init__(self, db: AsyncSession) -> None:
        self.db = db

    async def _command(
        self, request: CrossFrameWriteCommand, *, flush_before: bool = False
    ) -> CrossFrameWriteData:
        if flush_before and self.db.autoflush:
            await self.db.flush()

        async def execute(request_json: str):
            with self.db.no_autoflush:
                return await self.db.scalar(
                    _CROSS_FRAME_STEP, {"request": request_json}
                )

        try:
            return await CrossFrameWriteDataClient(execute).command(request)
        except CrossFrameWriteUnavailable as exc:
            raise HTTPException(
                status_code=503,
                detail={"reason": "cross_frame_write_unavailable"},
            ) from exc
        except DBAPIError as exc:
            message, detail, sqlstate = _native_error_fields(exc)
            if message == "aap_labeling_cross_frame_write_error":
                try:
                    payload = json.loads(detail or "{}")
                    raise HTTPException(
                        status_code=int(payload.get("status_code", 409)),
                        detail=payload.get(
                            "detail", {"reason": "cross_frame_write_conflict"}
                        ),
                    ) from exc
                except (TypeError, ValueError, json.JSONDecodeError):
                    raise HTTPException(
                        status_code=409,
                        detail={"reason": "cross_frame_write_conflict"},
                    ) from exc
            if sqlstate in _LOCK_FAILURES:
                raise HTTPException(
                    status_code=409, detail={"reason": "task_busy"}
                ) from exc
            raise

    async def _load_created(
        self, snapshots: list[CrossFrameAnnotationSnapshot]
    ) -> list[Annotation]:
        annotations: list[Annotation] = []
        for snapshot in snapshots:
            annotation = Annotation(**snapshot.model_dump(mode="python"))
            make_transient_to_detached(annotation)
            annotations.append(await self.db.merge(annotation, load=False))
        return annotations

    async def _load_overwritten(
        self, snapshots: list[CrossFrameAnnotationSnapshot]
    ) -> list[Annotation]:
        annotations: list[Annotation] = []
        for snapshot in snapshots:
            data = snapshot.model_dump(mode="python")
            existing = self.db.sync_session.identity_map.get(
                identity_key(Annotation, ident=snapshot.id)
            )
            if existing is not None:
                for field, value in data.items():
                    set_committed_value(existing, field, value)
                annotations.append(existing)
            else:
                annotation = Annotation(**data)
                make_transient_to_detached(annotation)
                annotations.append(await self.db.merge(annotation, load=False))
        return annotations

    def _sync_sources(
        self,
        snapshots: list[CrossFrameSourceSnapshot],
    ) -> None:
        for snapshot in snapshots:
            annotation = self.db.sync_session.identity_map.get(
                identity_key(Annotation, ident=snapshot.annotation_id)
            )
            if annotation is None:
                continue
            state = inspect(annotation)
            written = set(snapshot.written_fields)
            for field in _SOURCE_SYNC_FIELDS:
                value = getattr(snapshot, field)
                if (
                    field in written
                    or field in state.expired_attributes
                    or not state.attrs[field].history.has_changes()
                ):
                    set_committed_value(annotation, field, value)

    def _task_fence(self, task: Task) -> CrossFrameTaskFence:
        return CrossFrameTaskFence(
            task_id=task.id,
            project_id=task.project_id,
            expected_version=int(task.version or 1),
        )

    def _source_fence(
        self, annotation: Annotation, *, target_track_id: str | None
    ) -> CrossFrameSourceFence:
        geometry_type = str((annotation.geometry or {}).get("type") or "")
        return CrossFrameSourceFence(
            annotation_id=annotation.id,
            task_id=annotation.task_id,
            project_id=annotation.project_id,
            expected_version=int(annotation.version or 1),
            geometry_type=geometry_type,
            class_name=annotation.class_name,
            expected_track_id=annotation.track_id,
            target_track_id=target_track_id,
            expected_scene_track_id=annotation.scene_track_id,
            expected_temporal_role=annotation.temporal_role,
            expected_sensor_role=annotation.sensor_role,
        )

    def _target_write(
        self, annotation: Annotation, *, source_annotation_id: uuid.UUID
    ) -> CrossFrameTargetWrite:
        return CrossFrameTargetWrite(
            annotation_id=annotation.id,
            source_annotation_id=source_annotation_id,
            task_id=annotation.task_id,
            project_id=annotation.project_id,
            video_segment_id=annotation.video_segment_id,
            source=annotation.source,
            annotation_type=annotation.annotation_type,
            tool_unit_id=annotation.tool_unit_id,
            class_name=annotation.class_name,
            geometry=copy.deepcopy(annotation.geometry or {}),
            track_id=annotation.track_id,
            attributes=copy.deepcopy(annotation.attributes or {}),
            temporal_role=annotation.temporal_role,
            sensor_role=annotation.sensor_role,
            sensor_dataset_item_id=annotation.sensor_dataset_item_id,
            sensor_visibility=annotation.sensor_visibility,
            calibration_revision=annotation.calibration_revision,
            calibration_digest=annotation.calibration_digest,
        )

    def _scene_track_ensure(
        self,
        *,
        project_id: uuid.UUID,
        scene_id: uuid.UUID,
        track_id: str,
        class_name: str,
        frames: set[int],
        owner_sensor_role: str | None = None,
    ) -> CrossFrameSceneTrackEnsure:
        return CrossFrameSceneTrackEnsure(
            project_id=project_id,
            scene_id=scene_id,
            track_id=track_id,
            class_name=class_name,
            frames=sorted(frames),
            interval_source="derived",
            owner_sensor_role=owner_sensor_role,
        )

    async def _scene_track_owners(
        self, scene_track_ids: set[uuid.UUID]
    ) -> dict[uuid.UUID, str | None]:
        if not scene_track_ids:
            return {}
        rows = (
            await self.db.execute(
                select(scene_track_row.id, scene_track_row.owner_sensor_role).where(
                    scene_track_row.id.in_(scene_track_ids)
                )
            )
        ).all()
        return {track_id: owner_role for track_id, owner_role in rows}

    def _owner_sensor_role_for_source(
        self, src: Annotation, track_owners: dict[uuid.UUID, str | None]
    ) -> str | None:
        if src.sensor_role is None:
            return None
        if src.scene_track_id is not None and src.scene_track_id in track_owners:
            return track_owners[src.scene_track_id]
        return src.sensor_role

    async def _read_camera_links_map(
        self, task_id: uuid.UUID, roles: set[str]
    ) -> dict[str, uuid.UUID]:
        if not roles:
            return {}
        try:
            link_data = await annotation_transfer_command(
                self.db,
                ReadCameraLinks(
                    schema=ANNOTATION_TRANSFER_PROTOCOL,
                    operation="read_camera_links",
                    task_id=task_id,
                    roles=sorted(roles),
                ),
            )
        except AnnotationTransferRejected as exc:
            raise HTTPException(
                status_code=422,
                detail={"reason": exc.reason, "message": str(exc)},
            ) from exc
        return {row.role: row.dataset_item_id for row in link_data.camera_links}

    async def _assert_task_has_camera_role(
        self, task_id: uuid.UUID, sensor_role: str
    ) -> uuid.UUID:
        links = await self._read_camera_links_map(task_id, {sensor_role})
        item_id = links.get(sensor_role)
        if item_id is None:
            raise HTTPException(
                status_code=422,
                detail={
                    "reason": "camera_role_not_linked",
                    "message": f"camera role '{sensor_role}' is not linked to task",
                },
            )
        return item_id

    async def _resolve_camera_contexts_for_task(
        self,
        *,
        task: Task,
        roles: set[str],
        actor_id: uuid.UUID,
    ) -> tuple[dict[str, uuid.UUID], dict[str, tuple[int | None, str | None]]]:
        links = await self._read_camera_links_map(task.id, roles)
        calibrations: dict[str, tuple[int | None, str | None]] = {}
        if not links:
            return links, calibrations
        gateway = AssetsSpatialGateway(self.db)
        records = await gateway.read_calibrations(list(links.values()))
        records_by_item = {record.dataset_item_id: record for record in records}
        for role, item_id in links.items():
            record = records_by_item.get(item_id)
            if record is None:
                calibrations[role] = (None, None)
                continue
            try:
                state = normalize_calibration_record(record)
            except SpatialFailure as exc:
                if exc.code == "camera_calibration_missing":
                    calibrations[role] = (None, None)
                    continue
                raise HTTPException(
                    status_code=422,
                    detail={
                        "reason": exc.code,
                        "message": "camera calibration unavailable",
                    },
                ) from exc
            try:
                locked_record = await gateway.lock_calibration_facts(
                    LockCalibrationFactsRequest(
                        actor_id=actor_id,
                        task_id=task.id,
                        camera_role=role,
                        dataset_item_id=item_id,
                        expected_source_snapshot=state.source_snapshot or {},
                    )
                )
                locked = normalize_calibration_record(locked_record)
            except SpatialFailure as exc:
                if exc.code == "camera_calibration_missing":
                    calibrations[role] = (None, None)
                    continue
                if exc.code in {
                    "source_busy",
                    "source_changed",
                    "calibration_revision_conflict",
                }:
                    raise HTTPException(
                        status_code=409,
                        detail={
                            "reason": exc.code,
                            "message": "camera calibration changed",
                        },
                    ) from exc
                raise HTTPException(
                    status_code=422,
                    detail={
                        "reason": exc.code,
                        "message": "camera calibration unavailable",
                    },
                ) from exc
            calibrations[role] = (locked.revision, locked.digest)
        return links, calibrations

    async def _ensure_target_cameras_on_ctx(
        self,
        ctx: _PropagateContext,
        roles: set[str],
        *,
        actor_id: uuid.UUID,
    ) -> None:
        unresolved = roles - ctx._resolved_camera_roles
        if not unresolved:
            return
        links, calibrations = await self._resolve_camera_contexts_for_task(
            task=ctx.target_task,
            roles=unresolved,
            actor_id=actor_id,
        )
        ctx.target_camera_links.update(links)
        ctx.target_camera_calibrations.update(calibrations)
        ctx._resolved_camera_roles.update(unresolved)

    def _source_matches_scope(
        self,
        src: Annotation,
        *,
        sensor_scope: Literal["primary", "camera", "all"],
        sensor_role: str | None,
    ) -> bool:
        if sensor_scope == "primary":
            return src.sensor_role is None
        if sensor_scope == "camera":
            if src.sensor_role is None:
                return False
            return sensor_role is None or src.sensor_role == sensor_role
        if sensor_role is not None:
            return src.sensor_role is None or src.sensor_role == sensor_role
        return True

    async def _execute_write(
        self,
        *,
        operation: str,
        actor_id: uuid.UUID,
        tasks: list[Task],
        sources: list[CrossFrameSourceFence],
        targets: list[CrossFrameTargetWrite],
        scene_tracks: list[CrossFrameSceneTrackEnsure],
        overwrites: list[CrossFrameTargetOverwrite] | None = None,
    ) -> tuple[list[Annotation], list[Annotation]]:
        unique_tasks = {task.id: task for task in tasks}
        request = cross_frame_write_command(
            operation,
            actor_id=actor_id,
            task_fences=[self._task_fence(task) for task in unique_tasks.values()],
            source_annotations=sources,
            target_annotations=targets,
            target_overwrites=list(overwrites or ()),
            scene_tracks=scene_tracks,
        )
        result = await self._command(request, flush_before=bool(scene_tracks))
        self._sync_sources(result.sources)
        for snapshot in result.scene_tracks:
            await _attach_scene_track(
                self.db,
                snapshot.track,
                changed_fields=("revision", "updated_at") if snapshot.changed else (),
            )
        created = await self._load_created(result.annotations)
        overwritten = await self._load_overwritten(result.overwritten_annotations)
        return created, overwritten

    async def _resolve_axis_convention(self, task: Task) -> str | None:
        """Read the target dataset convention through Assets' public spatial API."""
        from app.services.labeling_scene import read_spatial_item_facts
        from app.services.labeling_scene import resolve_primary_item_id

        primary_item_id = await resolve_primary_item_id(self.db, task)
        if primary_item_id is None:
            return None
        item_facts, _ = await read_spatial_item_facts(self.db, [primary_item_id])
        item = item_facts.get(primary_item_id)
        return item.axis_convention if item is not None else None

    async def _frame_pose(self, scene_id, frame_index):
        """Read one scene pose through Assets' public spatial API."""
        if scene_id is None or frame_index is None:
            return None
        from app.services.assets_spatial import AssetsSpatialGateway

        return await AssetsSpatialGateway(self.db).read_frame_pose(
            scene_id, frame_index
        )

    async def _resolve_propagate_context(
        self, *, src_task: Task, target_task: Task
    ) -> _PropagateContext:
        if target_task.id == src_task.id:
            raise HTTPException(
                status_code=422, detail="propagate 目标不能是源 task 自身"
            )
        if src_task.project_id != target_task.project_id:
            raise HTTPException(status_code=422, detail="跨 project propagate 不被允许")

        from app.services.labeling_scene import read_spatial_item_facts
        from app.services.labeling_scene import resolve_primary_item_id

        src_item_id = await resolve_primary_item_id(self.db, src_task)
        target_item_id = await resolve_primary_item_id(self.db, target_task)
        item_facts, _ = await read_spatial_item_facts(
            self.db,
            [
                item_id
                for item_id in (src_item_id, target_item_id)
                if item_id is not None
            ],
        )
        src_item = item_facts.get(src_item_id) if src_item_id is not None else None
        target_item = (
            item_facts.get(target_item_id) if target_item_id is not None else None
        )
        src_scene_id = src_item.scene_id if src_item is not None else None
        target_scene_id = target_item.scene_id if target_item is not None else None
        src_frame_index = src_item.frame_index if src_item is not None else None
        target_frame_index = (
            target_item.frame_index if target_item is not None else None
        )
        if (
            src_scene_id is None
            or target_scene_id is None
            or src_scene_id != target_scene_id
        ):
            raise HTTPException(status_code=422, detail="跨 scene propagate 不被允许")
        return _PropagateContext(
            src_task=src_task,
            target_task=target_task,
            src_scene_id=src_scene_id,
            src_frame_index=src_frame_index,
            target_scene_id=target_scene_id,
            target_frame_index=target_frame_index,
        )

    async def _ensure_box3d_context(self, ctx: _PropagateContext) -> None:
        if ctx._box3d_resolved:
            return
        ctx.axis_convention = await self._resolve_axis_convention(ctx.target_task)
        ctx.pose_src = await self._frame_pose(ctx.src_scene_id, ctx.src_frame_index)
        ctx.pose_dst = await self._frame_pose(
            ctx.target_scene_id, ctx.target_frame_index
        )
        ctx._box3d_resolved = True

    async def _build_propagated_geometry(
        self,
        *,
        src: Annotation,
        ctx: _PropagateContext,
        override_psr: dict | None = None,
    ) -> tuple[dict, bool]:
        geometry_type = (src.geometry or {}).get("type")
        geometry = copy.deepcopy(src.geometry or {})
        motion_compensated = False
        if geometry_type == "box_3d":
            await self._ensure_box3d_context(ctx)
            geometry["convention_at_create"] = ctx.axis_convention
            if override_psr:
                for key in ("center", "size", "rotation"):
                    if key in override_psr:
                        geometry[key] = override_psr[key]
            elif all(key in geometry for key in ("center", "size", "rotation")):
                psr, motion_compensated = compensate_psr(
                    {
                        "center": geometry["center"],
                        "size": geometry["size"],
                        "rotation": geometry["rotation"],
                    },
                    pose_src=ctx.pose_src,
                    pose_dst=ctx.pose_dst,
                )
                if motion_compensated:
                    geometry.update(psr)
        return geometry, motion_compensated

    async def _propagate_one(
        self,
        *,
        src: Annotation,
        ctx: _PropagateContext,
        user_id: uuid.UUID,
        override_psr: dict | None = None,
    ) -> tuple[Annotation, bool]:
        if src is None or not src.is_active or src.was_cancelled:
            raise HTTPException(status_code=404, detail="source annotation not found")

        geometry_type = (src.geometry or {}).get("type")
        if geometry_type not in PROPAGATABLE_GEOMETRY_TYPES:
            raise HTTPException(
                status_code=422,
                detail=f"geometry type '{geometry_type}' 不支持跨帧 propagate",
            )
        if (
            src.sensor_role is not None
            and geometry_type not in CAMERA_2D_GEOMETRY_TYPES
        ):
            raise HTTPException(
                status_code=422,
                detail=f"camera annotation geometry type '{geometry_type}' 不支持跨帧 propagate",
            )

        sensor_dataset_item_id: uuid.UUID | None = None
        sensor_visibility: str | None = None
        calibration_revision: int | None = None
        calibration_digest: str | None = None
        if src.sensor_role is not None:
            await self._ensure_target_cameras_on_ctx(
                ctx, {src.sensor_role}, actor_id=user_id
            )
            sensor_dataset_item_id = ctx.target_camera_links.get(src.sensor_role)
            if sensor_dataset_item_id is None:
                raise HTTPException(
                    status_code=422,
                    detail={
                        "reason": "camera_role_not_linked",
                        "message": f"target task is not linked to camera role '{src.sensor_role}'",
                    },
                )
            sensor_visibility = src.sensor_visibility or "visible"
            calibration_revision, calibration_digest = (
                ctx.target_camera_calibrations.get(src.sensor_role, (None, None))
            )

        track_id = src.track_id if src.track_id is not None else _new_track_id()
        geometry, motion_compensated = await self._build_propagated_geometry(
            src=src, ctx=ctx, override_psr=override_psr
        )

        return (
            Annotation(
                id=uuid.uuid4(),
                task_id=ctx.target_task.id,
                project_id=ctx.target_task.project_id,
                video_segment_id=src.video_segment_id,
                user_id=user_id,
                source="manual",
                annotation_type=src.annotation_type,
                tool_unit_id=src.tool_unit_id,
                class_name=src.class_name,
                geometry=geometry,
                track_id=track_id,
                attributes=copy.deepcopy(src.attributes or {}),
                temporal_role=(
                    "derived"
                    if geometry_type in SCENE_TRACK_GEOMETRY_TYPES
                    else "sample"
                ),
                sensor_role=src.sensor_role,
                sensor_dataset_item_id=sensor_dataset_item_id,
                sensor_visibility=sensor_visibility,
                calibration_revision=calibration_revision,
                calibration_digest=calibration_digest,
            ),
            motion_compensated,
        )

    async def _propagate(
        self,
        *,
        source_annotation_id: uuid.UUID,
        target_task_id: uuid.UUID,
        user_id: uuid.UUID,
        override_psr: dict | None = None,
        sensor_scope: Literal["primary", "camera", "all"] | None = None,
        sensor_role: str | None = None,
    ) -> tuple[Annotation, bool]:
        src = await get_core_row(
            self.db, annotation_row, source_annotation_id, populate_existing=True
        )
        if src is None or not src.is_active:
            raise HTTPException(status_code=404, detail="source annotation not found")
        if sensor_scope is not None and not self._source_matches_scope(
            src, sensor_scope=sensor_scope, sensor_role=sensor_role
        ):
            raise HTTPException(
                status_code=422,
                detail="source annotation does not match requested sensor_scope/sensor_role",
            )
        if (
            sensor_scope is None
            and sensor_role is not None
            and src.sensor_role != sensor_role
        ):
            raise HTTPException(
                status_code=422,
                detail="source annotation does not match requested sensor_role",
            )
        target_task = await get_core_row(self.db, task_row, target_task_id)
        if target_task is None:
            raise HTTPException(status_code=404, detail="target task not found")
        src_task = await get_core_row(self.db, task_row, src.task_id)
        if src_task is None:
            raise HTTPException(status_code=404, detail="source task not found")

        await record_annotation_actor(self.db, target_task, user_id)
        context = await self._resolve_propagate_context(
            src_task=src_task, target_task=target_task
        )
        new_annotation, motion_compensated = await self._propagate_one(
            src=src, ctx=context, user_id=user_id, override_psr=override_psr
        )
        geometry_type = (src.geometry or {}).get("type")
        source = self._source_fence(src, target_track_id=new_annotation.track_id)
        needs_scene_track = geometry_type in SCENE_TRACK_GEOMETRY_TYPES
        track_owners = (
            await self._scene_track_owners({src.scene_track_id})
            if needs_scene_track and src.scene_track_id is not None
            else {}
        )
        if needs_scene_track:
            assert context.src_frame_index is not None
            assert context.target_frame_index is not None
            assert context.target_scene_id is not None
        scene_tracks = (
            [
                self._scene_track_ensure(
                    project_id=target_task.project_id,
                    scene_id=context.target_scene_id,
                    track_id=new_annotation.track_id,
                    class_name=src.class_name,
                    frames={context.src_frame_index, context.target_frame_index},
                    owner_sensor_role=self._owner_sensor_role_for_source(
                        src, track_owners
                    ),
                )
            ]
            if needs_scene_track
            else []
        )
        created, _ = await self._execute_write(
            operation="propagate",
            actor_id=user_id,
            tasks=[src_task, target_task],
            sources=[source],
            targets=[
                self._target_write(
                    new_annotation, source_annotation_id=source_annotation_id
                )
            ],
            scene_tracks=scene_tracks,
        )
        await self.db.flush()
        await update_annotation_statistics(self.db, target_task_id)
        return created[0], motion_compensated

    async def _propagate_batch(
        self,
        *,
        source_task_id: uuid.UUID,
        target_task_id: uuid.UUID,
        annotation_ids: list[uuid.UUID] | None,
        user_id: uuid.UUID,
        sensor_scope: Literal["primary", "camera", "all"] = "primary",
        sensor_role: str | None = None,
    ) -> tuple[list[tuple[uuid.UUID, Annotation]], bool]:
        if sensor_scope == "primary" and sensor_role is not None:
            raise HTTPException(
                status_code=422,
                detail="sensor_role cannot be set when sensor_scope is 'primary'",
            )
        if sensor_role is not None:
            await self._assert_task_has_camera_role(source_task_id, sensor_role)

        if annotation_ids is None:
            stmt = (
                select(annotation_row)
                .where(annotation_row.task_id == source_task_id)
                .where(annotation_row.is_active.is_(True))
                .where(annotation_row.was_cancelled.is_(False))
            )
            if sensor_scope == "primary":
                stmt = stmt.where(annotation_row.sensor_role.is_(None)).where(
                    annotation_row.geometry["type"].astext.in_(
                        SCENE_TRACK_GEOMETRY_TYPES
                    )
                )
            elif sensor_scope == "camera":
                stmt = stmt.where(
                    annotation_row.sensor_role == sensor_role
                    if sensor_role is not None
                    else annotation_row.sensor_role.is_not(None)
                ).where(
                    annotation_row.geometry["type"].astext.in_(
                        SCENE_TRACK_2D_GEOMETRY_TYPES
                    )
                )
            else:
                camera_filter = (
                    annotation_row.sensor_role == sensor_role
                    if sensor_role is not None
                    else annotation_row.sensor_role.is_not(None)
                )
                stmt = stmt.where(
                    or_(
                        annotation_row.sensor_role.is_(None)
                        & annotation_row.geometry["type"].astext.in_(
                            SCENE_TRACK_GEOMETRY_TYPES
                        ),
                        camera_filter
                        & annotation_row.geometry["type"].astext.in_(
                            SCENE_TRACK_2D_GEOMETRY_TYPES
                        ),
                    )
                )
            rows = list(
                (
                    await self.db.execute(
                        stmt.order_by(
                            annotation_row.created_at, annotation_row.id
                        ).execution_options(populate_existing=True)
                    )
                ).scalars()
            )
            if not rows:
                raise HTTPException(status_code=422, detail="源 task 没有可延续的标注")
        else:
            if not annotation_ids:
                raise HTTPException(status_code=422, detail="annotation_ids 不能为空")
            rows = list(
                (
                    await self.db.execute(
                        select(annotation_row)
                        .where(annotation_row.id.in_(annotation_ids))
                        .execution_options(populate_existing=True)
                    )
                ).scalars()
            )
            by_id = {row.id: row for row in rows}
            missing = [
                str(annotation_id)
                for annotation_id in annotation_ids
                if annotation_id not in by_id
                or not by_id[annotation_id].is_active
                or by_id[annotation_id].was_cancelled
                or by_id[annotation_id].task_id != source_task_id
            ]
            if missing:
                raise HTTPException(
                    status_code=404,
                    detail=f"annotations 不存在/不属于源 task: {', '.join(missing)}",
                )
            rows = [by_id[annotation_id] for annotation_id in annotation_ids]
            mismatched = [
                str(row.id)
                for row in rows
                if not self._source_matches_scope(
                    row, sensor_scope=sensor_scope, sensor_role=sensor_role
                )
            ]
            if mismatched:
                raise HTTPException(
                    status_code=422,
                    detail=f"annotations 不符合 sensor_scope/sensor_role: {', '.join(mismatched)}",
                )

        src_task = await get_core_row(self.db, task_row, source_task_id)
        if src_task is None:
            raise HTTPException(status_code=404, detail="source task not found")
        target_task = await get_core_row(self.db, task_row, target_task_id)
        if target_task is None:
            raise HTTPException(status_code=404, detail="target task not found")
        await record_annotation_actor(self.db, target_task, user_id)
        context = await self._resolve_propagate_context(
            src_task=src_task, target_task=target_task
        )

        needed_roles = {row.sensor_role for row in rows if row.sensor_role is not None}
        if needed_roles:
            await self._ensure_target_cameras_on_ctx(
                context, needed_roles, actor_id=user_id
            )
            if annotation_ids is None:
                rows = [
                    row
                    for row in rows
                    if row.sensor_role is None
                    or row.sensor_role in context.target_camera_links
                ]
                if not rows:
                    raise HTTPException(
                        status_code=422,
                        detail={
                            "reason": "camera_role_not_linked",
                            "message": "target task is missing required camera links",
                        },
                    )

        track_owners = await self._scene_track_owners(
            {row.scene_track_id for row in rows if row.scene_track_id is not None}
        )

        staged: list[tuple[uuid.UUID, Annotation]] = []
        compensated_any = False
        sources_by_id: dict[uuid.UUID, CrossFrameSourceFence] = {}
        track_id_by_source: dict[uuid.UUID, str | None] = {}
        writes: list[CrossFrameTargetWrite] = []
        scene_tracks: list[CrossFrameSceneTrackEnsure] = []
        for src in rows:
            new_annotation, compensated = await self._propagate_one(
                src=src, ctx=context, user_id=user_id
            )
            compensated_any = compensated_any or compensated
            if src.id in track_id_by_source:
                new_annotation.track_id = track_id_by_source[src.id]
            else:
                track_id_by_source[src.id] = new_annotation.track_id
                sources_by_id[src.id] = self._source_fence(
                    src, target_track_id=new_annotation.track_id
                )
            writes.append(
                self._target_write(new_annotation, source_annotation_id=src.id)
            )
            staged.append((src.id, new_annotation))
            if (src.geometry or {}).get("type") in SCENE_TRACK_GEOMETRY_TYPES:
                assert context.src_frame_index is not None
                assert context.target_frame_index is not None
                assert context.target_scene_id is not None
                scene_tracks.append(
                    self._scene_track_ensure(
                        project_id=target_task.project_id,
                        scene_id=context.target_scene_id,
                        track_id=new_annotation.track_id,
                        class_name=src.class_name,
                        frames={context.src_frame_index, context.target_frame_index},
                        owner_sensor_role=self._owner_sensor_role_for_source(
                            src, track_owners
                        ),
                    )
                )

        created, _ = await self._execute_write(
            operation="propagate_batch",
            actor_id=user_id,
            tasks=[src_task, target_task],
            sources=list(sources_by_id.values()),
            targets=writes,
            scene_tracks=scene_tracks,
        )
        await self.db.flush()
        await update_annotation_statistics(self.db, target_task_id)
        return [
            (source_id, annotation)
            for (source_id, _), annotation in zip(staged, created, strict=True)
        ], compensated_any

    async def _propagate_and_overwrite_batch(
        self,
        *,
        source_task_id: uuid.UUID,
        target_task_id: uuid.UUID,
        create_source_ids: list[uuid.UUID],
        overwrite_specs: list[CrossFrameOverwriteSpec],
        user_id: uuid.UUID,
    ) -> CrossFrameBatchStageResult:
        requested_source_ids = list(
            dict.fromkeys(
                [
                    *create_source_ids,
                    *(spec.source_annotation_id for spec in overwrite_specs),
                ]
            )
        )
        if not requested_source_ids:
            raise HTTPException(status_code=422, detail="annotation_ids 不能为空")
        rows = list(
            (
                await self.db.execute(
                    select(annotation_row)
                    .where(annotation_row.id.in_(requested_source_ids))
                    .execution_options(populate_existing=True)
                )
            ).scalars()
        )
        by_id = {row.id: row for row in rows}
        missing = [
            str(annotation_id)
            for annotation_id in requested_source_ids
            if annotation_id not in by_id
            or not by_id[annotation_id].is_active
            or by_id[annotation_id].was_cancelled
            or by_id[annotation_id].task_id != source_task_id
        ]
        if missing:
            raise HTTPException(
                status_code=404,
                detail=f"annotations 不存在/不属于源 task: {', '.join(missing)}",
            )

        src_task = await get_core_row(self.db, task_row, source_task_id)
        if src_task is None:
            raise HTTPException(status_code=404, detail="source task not found")
        target_task = await get_core_row(self.db, task_row, target_task_id)
        if target_task is None:
            raise HTTPException(status_code=404, detail="target task not found")
        await record_annotation_actor(self.db, target_task, user_id)
        context = await self._resolve_propagate_context(
            src_task=src_task, target_task=target_task
        )

        needed_roles = {row.sensor_role for row in rows if row.sensor_role is not None}
        if needed_roles:
            await self._ensure_target_cameras_on_ctx(
                context, needed_roles, actor_id=user_id
            )
        track_owners = await self._scene_track_owners(
            {row.scene_track_id for row in rows if row.scene_track_id is not None}
        )

        staged_creates: list[tuple[uuid.UUID, Annotation]] = []
        staged_overwrites: list[tuple[uuid.UUID, str]] = []
        compensated_any = False
        sources_by_id: dict[uuid.UUID, CrossFrameSourceFence] = {}
        track_id_by_source: dict[uuid.UUID, str | None] = {}
        writes: list[CrossFrameTargetWrite] = []
        overwrites: list[CrossFrameTargetOverwrite] = []
        create_scene_tracks: list[CrossFrameSceneTrackEnsure] = []
        overwrite_scene_tracks: list[CrossFrameSceneTrackEnsure] = []

        for source_id in create_source_ids:
            src = by_id[source_id]
            new_annotation, compensated = await self._propagate_one(
                src=src, ctx=context, user_id=user_id
            )
            compensated_any = compensated_any or compensated
            if src.id in track_id_by_source:
                new_annotation.track_id = track_id_by_source[src.id]
            else:
                track_id_by_source[src.id] = new_annotation.track_id
                sources_by_id[src.id] = self._source_fence(
                    src, target_track_id=new_annotation.track_id
                )
            writes.append(
                self._target_write(new_annotation, source_annotation_id=src.id)
            )
            staged_creates.append((src.id, new_annotation))
            if (src.geometry or {}).get("type") in SCENE_TRACK_GEOMETRY_TYPES:
                assert context.src_frame_index is not None
                assert context.target_frame_index is not None
                assert context.target_scene_id is not None
                assert new_annotation.track_id is not None
                create_scene_tracks.append(
                    self._scene_track_ensure(
                        project_id=target_task.project_id,
                        scene_id=context.target_scene_id,
                        track_id=new_annotation.track_id,
                        class_name=src.class_name,
                        frames={context.src_frame_index, context.target_frame_index},
                        owner_sensor_role=self._owner_sensor_role_for_source(
                            src, track_owners
                        ),
                    )
                )

        for spec in overwrite_specs:
            src = by_id[spec.source_annotation_id]
            geom_type = (src.geometry or {}).get("type")
            if (
                geom_type not in SCENE_TRACK_GEOMETRY_TYPES
                or (
                    src.sensor_role is not None
                    and geom_type not in SCENE_TRACK_2D_GEOMETRY_TYPES
                )
                or not src.track_id
            ):
                raise HTTPException(
                    status_code=422, detail="仅支持带 track_id 的场景轨迹标注覆盖"
                )
            sensor_dataset_item_id: uuid.UUID | None = None
            sensor_visibility: str | None = None
            calibration_revision: int | None = None
            calibration_digest: str | None = None
            if src.sensor_role is not None:
                sensor_dataset_item_id = context.target_camera_links.get(
                    src.sensor_role
                )
                if sensor_dataset_item_id is None:
                    raise HTTPException(
                        status_code=422,
                        detail={
                            "reason": "camera_role_not_linked",
                            "message": f"target task is not linked to camera role '{src.sensor_role}'",
                        },
                    )
                sensor_visibility = src.sensor_visibility or "visible"
                calibration_revision, calibration_digest = (
                    context.target_camera_calibrations.get(
                        src.sensor_role, (None, None)
                    )
                )
            geometry, compensated = await self._build_propagated_geometry(
                src=src, ctx=context
            )
            compensated_any = compensated_any or compensated
            if src.id not in sources_by_id:
                track_id_by_source[src.id] = src.track_id
                sources_by_id[src.id] = self._source_fence(
                    src, target_track_id=src.track_id
                )
            overwrites.append(
                CrossFrameTargetOverwrite(
                    annotation_id=spec.target_annotation_id,
                    source_annotation_id=src.id,
                    task_id=target_task.id,
                    project_id=target_task.project_id,
                    expected_version=spec.expected_version,
                    expected_temporal_role=spec.expected_temporal_role,
                    class_name=src.class_name,
                    geometry=geometry,
                    track_id=src.track_id,
                    temporal_role="derived",
                    sensor_role=src.sensor_role,
                    sensor_dataset_item_id=sensor_dataset_item_id,
                    sensor_visibility=sensor_visibility,
                    calibration_revision=calibration_revision,
                    calibration_digest=calibration_digest,
                )
            )
            staged_overwrites.append((src.id, spec.expected_temporal_role))
            assert context.src_frame_index is not None
            assert context.target_frame_index is not None
            assert context.target_scene_id is not None
            overwrite_scene_tracks.append(
                self._scene_track_ensure(
                    project_id=target_task.project_id,
                    scene_id=context.target_scene_id,
                    track_id=src.track_id,
                    class_name=src.class_name,
                    frames={context.src_frame_index, context.target_frame_index},
                    owner_sensor_role=self._owner_sensor_role_for_source(
                        src, track_owners
                    ),
                )
            )

        created, overwritten = await self._execute_write(
            operation="propagate_batch",
            actor_id=user_id,
            tasks=[src_task, target_task],
            sources=list(sources_by_id.values()),
            targets=writes,
            overwrites=overwrites,
            scene_tracks=[*create_scene_tracks, *overwrite_scene_tracks],
        )
        await self.db.flush()
        await update_annotation_statistics(self.db, target_task_id)
        return CrossFrameBatchStageResult(
            created=[
                (source_id, annotation)
                for (source_id, _), annotation in zip(
                    staged_creates, created, strict=True
                )
            ],
            overwritten=[
                (source_id, annotation, prev_role)
                for (source_id, prev_role), annotation in zip(
                    staged_overwrites, overwritten, strict=True
                )
            ],
            motion_compensated=compensated_any,
        )

    async def _interpolate_range(
        self,
        *,
        track_id: str,
        from_task_id: uuid.UUID,
        to_task_id: uuid.UUID,
        user_id: uuid.UUID,
        sensor_scope: Literal["primary", "camera", "all"] = "primary",
        sensor_role: str | None = None,
        assert_task_editable=None,
        assert_task_visible=None,
        lock_task_for_write=None,
    ) -> tuple[list[Annotation], bool, list[int]]:
        from app.modules.assets_catalog.spatial_contract import ReadPosesRequest
        from app.services.labeling_scene import (
            get_scene_frame_task_map,
            read_spatial_item_facts,
            resolve_primary_item_id,
        )

        if sensor_scope == "primary" and sensor_role is not None:
            raise HTTPException(
                status_code=422,
                detail="sensor_role cannot be set when sensor_scope is 'primary'",
            )
        if from_task_id == to_task_id:
            raise HTTPException(status_code=422, detail="插值区间两端不能是同一 task")
        from_task = await get_core_row(self.db, task_row, from_task_id)
        to_task = await get_core_row(self.db, task_row, to_task_id)
        if from_task is None or to_task is None:
            raise HTTPException(status_code=404, detail="task not found")
        if from_task.project_id != to_task.project_id:
            raise HTTPException(status_code=422, detail="跨 project 插值不被允许")

        if sensor_role is not None:
            await self._assert_task_has_camera_role(from_task.id, sensor_role)
            await self._assert_task_has_camera_role(to_task.id, sensor_role)

        await record_annotation_actors_for_tasks(
            self.db, [from_task.id, to_task.id], user_id, nowait=True
        )

        async def scene_frame(task: Task) -> tuple[uuid.UUID | None, int | None]:
            item_id = await resolve_primary_item_id(self.db, task)
            if item_id is None:
                return None, None
            item_facts, _ = await read_spatial_item_facts(self.db, [item_id])
            item = item_facts.get(item_id)
            if item is None:
                return None, None
            return item.scene_id, item.frame_index

        from_scene, from_frame = await scene_frame(from_task)
        to_scene, to_frame = await scene_frame(to_task)
        if (
            from_scene is None
            or from_scene != to_scene
            or from_frame is None
            or to_frame is None
        ):
            raise HTTPException(status_code=422, detail="插值区间必须在同一 scene 内")
        if abs(to_frame - from_frame) < 2:
            raise HTTPException(
                status_code=422, detail="插值区间无中间帧(两端帧需间隔 ≥ 2)"
            )
        if from_frame > to_frame:
            from_frame, to_frame = to_frame, from_frame
            from_task, to_task = to_task, from_task

        endpoint_types = SCENE_TRACK_GEOMETRY_TYPES | {"polyline"}

        async def load_endpoint_groups(
            task_id: uuid.UUID,
        ) -> dict[tuple[str | None, str], list[Annotation]]:
            stmt = (
                select(annotation_row)
                .where(annotation_row.task_id == task_id)
                .where(annotation_row.track_id == track_id)
                .where(annotation_row.is_active.is_(True))
                .where(annotation_row.was_cancelled.is_(False))
                .where(annotation_row.geometry["type"].astext.in_(endpoint_types))
            )
            if sensor_scope == "primary":
                stmt = stmt.where(annotation_row.sensor_role.is_(None))
            elif sensor_scope == "camera":
                stmt = stmt.where(
                    annotation_row.sensor_role == sensor_role
                    if sensor_role is not None
                    else annotation_row.sensor_role.is_not(None)
                )
            elif sensor_role is not None:
                stmt = stmt.where(
                    or_(
                        annotation_row.sensor_role.is_(None),
                        annotation_row.sensor_role == sensor_role,
                    )
                )
            rows = list(
                (
                    await self.db.execute(
                        stmt.order_by(
                            annotation_row.sensor_role.nullsfirst(),
                            annotation_row.annotation_type,
                            annotation_row.created_at,
                            annotation_row.id,
                        ).execution_options(populate_existing=True)
                    )
                ).scalars()
            )
            grouped: dict[tuple[str | None, str], list[Annotation]] = {}
            for row in rows:
                gtype = str((row.geometry or {}).get("type") or row.annotation_type)
                key = (
                    (None, "") if row.sensor_role is None else (row.sensor_role, gtype)
                )
                grouped.setdefault(key, []).append(row)
            return grouped

        from_groups = await load_endpoint_groups(from_task.id)
        to_groups = await load_endpoint_groups(to_task.id)

        endpoint_pairs: list[tuple[Annotation, Annotation]] = []
        if sensor_scope == "primary":
            from_rows = from_groups.get((None, ""), [])
            to_rows = to_groups.get((None, ""), [])
            if len(from_rows) != 1:
                raise HTTPException(
                    status_code=422,
                    detail=(
                        f"task {from_task.id} 上 track {track_id} 的 active 轨迹标注 "
                        f"数量为 {len(from_rows)},插值要求恰好 1 个"
                    ),
                )
            if len(to_rows) != 1:
                raise HTTPException(
                    status_code=422,
                    detail=(
                        f"task {to_task.id} 上 track {track_id} 的 active 轨迹标注 "
                        f"数量为 {len(to_rows)},插值要求恰好 1 个"
                    ),
                )
            endpoint_pairs.append((from_rows[0], to_rows[0]))
        else:
            common_keys = sorted(
                set(from_groups) & set(to_groups),
                key=lambda k: (k[0] is not None, k[0] or "", k[1]),
            )
            for key in common_keys:
                f_rows = from_groups[key]
                t_rows = to_groups[key]
                if len(f_rows) != 1 or len(t_rows) != 1:
                    raise HTTPException(
                        status_code=422,
                        detail=f"track {track_id} 在 {key[0] or 'primary'} 上存在多个 active 端点标注，无法插值",
                    )
                endpoint_pairs.append((f_rows[0], t_rows[0]))
            if not endpoint_pairs:
                raise HTTPException(
                    status_code=422,
                    detail=f"两端 task 上未找到匹配的 track {track_id} 端点标注",
                )

        for box_from, box_to in endpoint_pairs:
            geom_type = (box_from.geometry or {}).get("type")
            if geom_type != (box_to.geometry or {}).get("type"):
                raise HTTPException(
                    status_code=422,
                    detail="插值两端关键帧的几何类型不一致，无法执行插值",
                )
            if geom_type not in INTERPOLATABLE_GEOMETRY_TYPES:
                raise HTTPException(
                    status_code=422,
                    detail=f"geometry type '{geom_type}' 不支持关键帧插值（仅支持 box_3d / bbox / rotated_bbox / keypoint）",
                )

        frame_to_task = await get_scene_frame_task_map(self.db, from_scene)
        mid_frames = sorted(
            frame for frame in frame_to_task if from_frame < frame < to_frame
        )
        if not mid_frames:
            raise HTTPException(
                status_code=422, detail="插值区间内没有可写的中间帧 task"
            )

        mid_tasks: dict[int, Task] = {}
        for frame in mid_frames:
            task = await get_core_row(self.db, task_row, frame_to_task[frame])
            if task is None:
                continue
            if assert_task_visible is not None:
                await assert_task_visible(task)
            if assert_task_editable is not None:
                assert_task_editable(task)
            mid_tasks[frame] = task

        has_box_3d = any(
            (box_from.geometry or {}).get("type") == "box_3d"
            for box_from, _ in endpoint_pairs
        )
        trajectory = {}
        convention = None
        if has_box_3d:
            trajectory = {
                pose.frame_index: pose
                for pose in await AssetsSpatialGateway(self.db).read_poses(
                    ReadPosesRequest(actor_id=None, scene_id=from_scene)
                )
            }
            convention = await self._resolve_axis_convention(from_task)

        track_owners = await self._scene_track_owners(
            {
                ann.scene_track_id
                for pair in endpoint_pairs
                for ann in pair
                if ann.scene_track_id is not None
            }
        )

        locked_mid_tasks: dict[int, Task] = {}
        mid_camera_cache: dict[
            int,
            tuple[dict[str, uuid.UUID], dict[str, tuple[int | None, str | None]]],
        ] = {}
        needed_camera_roles = {
            box_from.sensor_role
            for box_from, _ in endpoint_pairs
            if box_from.sensor_role is not None
        }

        all_created: list[Annotation] = []
        skipped_set: set[int] = set()
        box3d_created_any = False
        box3d_compensated_all = True

        for box_from, box_to in endpoint_pairs:
            geom_type = str((box_from.geometry or {}).get("type") or "")
            is_box_3d = geom_type == "box_3d"
            pair_sensor_role = box_from.sensor_role
            psr_a = (
                {
                    "center": box_from.geometry["center"],
                    "size": box_from.geometry["size"],
                    "rotation": box_from.geometry["rotation"],
                }
                if is_box_3d
                else None
            )
            psr_b = (
                {
                    "center": box_to.geometry["center"],
                    "size": box_to.geometry["size"],
                    "rotation": box_to.geometry["rotation"],
                }
                if is_box_3d
                else None
            )

            created_writes: list[CrossFrameTargetWrite] = []
            for frame, mid_task in mid_tasks.items():
                existing_stmt = (
                    select(func.count())
                    .select_from(annotation_row)
                    .where(annotation_row.task_id == mid_task.id)
                    .where(annotation_row.track_id == track_id)
                    .where(annotation_row.is_active.is_(True))
                    .where(annotation_row.was_cancelled.is_(False))
                )
                if pair_sensor_role is None:
                    existing_stmt = existing_stmt.where(
                        annotation_row.sensor_role.is_(None)
                    )
                else:
                    existing_stmt = existing_stmt.where(
                        annotation_row.sensor_role == pair_sensor_role
                    ).where(annotation_row.annotation_type == geom_type)
                existing = await self.db.scalar(existing_stmt)
                if existing:
                    skipped_set.add(frame)
                    continue

                sensor_dataset_item_id: uuid.UUID | None = None
                sensor_visibility: str | None = None
                calibration_revision: int | None = None
                calibration_digest: str | None = None
                if pair_sensor_role is not None:
                    if frame not in mid_camera_cache:
                        mid_camera_cache[
                            frame
                        ] = await self._resolve_camera_contexts_for_task(
                            task=mid_task,
                            roles=needed_camera_roles,
                            actor_id=user_id,
                        )
                    frame_links, frame_cals = mid_camera_cache[frame]
                    sensor_dataset_item_id = frame_links.get(pair_sensor_role)
                    if sensor_dataset_item_id is None:
                        skipped_set.add(frame)
                        continue
                    sensor_visibility = box_from.sensor_visibility or "visible"
                    calibration_revision, calibration_digest = frame_cals.get(
                        pair_sensor_role, (None, None)
                    )

                if frame in locked_mid_tasks:
                    mid_task = locked_mid_tasks[frame]
                else:
                    if lock_task_for_write is not None:
                        mid_task = await lock_task_for_write(mid_task)
                    await record_annotation_actor(
                        self.db, mid_task, user_id, nowait=True
                    )
                    locked_mid_tasks[frame] = mid_task
                    mid_tasks[frame] = mid_task

                t = (frame - from_frame) / (to_frame - from_frame)
                if is_box_3d:
                    assert psr_a is not None and psr_b is not None
                    psr, compensated = interpolate_psr(
                        psr_a,
                        psr_b,
                        t,
                        pose_a=trajectory.get(from_frame),
                        pose_b=trajectory.get(to_frame),
                        pose_mid=trajectory.get(frame),
                    )
                    box3d_created_any = True
                    box3d_compensated_all = box3d_compensated_all and compensated
                    geometry = copy.deepcopy(box_from.geometry or {})
                    geometry.update(psr)
                    geometry["convention_at_create"] = convention
                else:
                    try:
                        geometry = interpolate_2d_geometry(
                            box_from.geometry or {}, box_to.geometry or {}, t
                        )
                    except ValueError as exc:
                        raise HTTPException(status_code=422, detail=str(exc)) from exc
                annotation = Annotation(
                    id=uuid.uuid4(),
                    task_id=mid_task.id,
                    project_id=mid_task.project_id,
                    user_id=user_id,
                    source="interpolated",
                    annotation_type=box_from.annotation_type,
                    tool_unit_id=box_from.tool_unit_id,
                    class_name=box_from.class_name,
                    geometry=geometry,
                    track_id=track_id,
                    attributes=copy.deepcopy(box_from.attributes or {}),
                    temporal_role="derived",
                    sensor_role=pair_sensor_role,
                    sensor_dataset_item_id=sensor_dataset_item_id,
                    sensor_visibility=sensor_visibility,
                    calibration_revision=calibration_revision,
                    calibration_digest=calibration_digest,
                )
                created_writes.append(
                    self._target_write(annotation, source_annotation_id=box_from.id)
                )

            sources = [
                self._source_fence(box_from, target_track_id=track_id),
                self._source_fence(box_to, target_track_id=track_id),
            ]
            ensure = self._scene_track_ensure(
                project_id=from_task.project_id,
                scene_id=from_scene,
                track_id=track_id,
                class_name=box_from.class_name,
                frames=set(range(from_frame, to_frame + 1)),
                owner_sensor_role=self._owner_sensor_role_for_source(
                    box_from, track_owners
                ),
            )
            created, _ = await self._execute_write(
                operation="interpolate_range",
                actor_id=user_id,
                tasks=[
                    from_task,
                    to_task,
                    *[
                        task
                        for task in mid_tasks.values()
                        if any(write.task_id == task.id for write in created_writes)
                    ],
                ],
                sources=sources,
                targets=created_writes,
                scene_tracks=[ensure],
            )
            all_created.extend(created)

        await self.db.flush()
        for task_id in dict.fromkeys(ann.task_id for ann in all_created):
            await update_annotation_statistics(self.db, task_id)
        return (
            all_created,
            box3d_created_any and box3d_compensated_all,
            sorted(skipped_set),
        )


__all__ = [
    "CrossFrameBatchStageResult",
    "CrossFrameOverwriteSpec",
    "LabelingCrossFrameWriteService",
]
