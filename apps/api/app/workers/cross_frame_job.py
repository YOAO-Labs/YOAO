"""3D Scene 跨帧传播 worker。"""

from __future__ import annotations

import asyncio
import json
import logging
import uuid
from typing import Any

from fastapi import HTTPException
from sqlalchemy import or_, select, text
from sqlalchemy.ext.asyncio import AsyncSession, async_sessionmaker, create_async_engine

from app.config import settings
from app.application.annotation_cross_frame import bind_cross_frame_batch_stager
from app.db.enums import ProjectRole
from app.db.models.async_job import AsyncJobStatus
from app.db.models.task import Task
from app.modules.labeling.annotation_transfer_contract import (
    ANNOTATION_TRANSFER_PROTOCOL,
    ReadCameraLinks,
)
from app.services.identity_contracts import IdentityActorFacts
from app.services import task_access
from app.services import jobs_lifecycle_data as async_job_svc
from app.services.async_job_notify import notify_job_terminal
from app.services.annotation_mutation_contract import AnnotationMutationError
from app.services.audit import AuditAction, AuditService
from app.modules.labeling.cross_frame_write_policy import (
    SCENE_TRACK_2D_GEOMETRY_TYPES,
    SCENE_TRACK_GEOMETRY_TYPES,
)
from app.services.cross_frame_job import (
    CONFLICT_POLICIES,
    CROSS_FRAME_JOB_KINDS,
    CrossFrameConflictKey,
    SENSOR_SCOPES,
    conflict_key_for_annotation,
    plan_frame_conflicts,
    source_matches_sensor_scope,
    summarize_items,
)
from app.services.labeling_annotation_transfer import annotation_transfer_command
from app.services.labeling_core_read_relations import (
    annotation_row,
    lock_annotation_rows_for_core_read,
    lock_task_rows_for_core_read,
    task_row,
)
from app.services.task_lock import TaskLockService
from app.workers.celery_app import celery_app


log = logging.getLogger(__name__)


async def _resolve_task_access(
    db: AsyncSession, task: Task, actor: IdentityActorFacts, *, lock: bool = False
):
    """Resolve current project access for a task's actual project, fail closed."""
    from app.services.project_access import get_workspace_project

    from app.services.project_access import resolve_project_access

    project = await get_workspace_project(db, project_id=task.project_id)
    if project is None:
        raise HTTPException(status_code=404, detail="task_missing")
    try:
        return await resolve_project_access(
            db, actor_id=actor.id, project=project, lock_membership=lock
        )
    except HTTPException as exc:
        raise HTTPException(status_code=403, detail="permission_changed") from exc


async def _review_task_authority(
    db: AsyncSession, task: Task, actor: IdentityActorFacts
) -> None:
    """Assert current project manager/reviewer authority for review-state work."""

    access = await _resolve_task_access(db, task, actor)
    if access.is_manager or access.project_role == ProjectRole.REVIEWER.value:
        return
    raise HTTPException(status_code=403, detail="permission_changed")


@celery_app.task(
    tracks_async_job=True,
    bind=True,
    name="app.workers.cross_frame_job.run_cross_frame_job",
)
def run_cross_frame_job(self, job_id: str) -> None:
    asyncio.run(
        _run_cross_frame_job(
            job_id=job_id,
            celery_task_id=getattr(self.request, "id", None),
        )
    )


def _preflight_item(target: dict[str, Any]) -> dict[str, Any] | None:
    state = str(target.get("preflight_state") or "")
    if state == "ready":
        return None
    return {
        "frame_index": int(target.get("frame_index") or 0),
        "task_id": None,
        "status": "skipped",
        "created_count": 0,
        "updated_count": 0,
        "skipped_count": 0,
        "locked_skipped_count": 0,
        "keyframe_skipped_count": 0,
        "sample_skipped_count": 0,
        "reason": state
        if state in {"missing", "unavailable", "not_editable"}
        else "invalid_target",
    }


def _terminal_item(
    target: dict[str, Any],
    *,
    status: str,
    reason: str | None,
    created_count: int = 0,
    updated_count: int = 0,
    skipped_count: int = 0,
    locked_skipped_count: int = 0,
    keyframe_skipped_count: int = 0,
    sample_skipped_count: int = 0,
) -> dict[str, Any]:
    return {
        "frame_index": int(target["frame_index"]),
        "task_id": target.get("task_id"),
        "status": status,
        "created_count": created_count,
        "updated_count": updated_count,
        "skipped_count": skipped_count,
        "locked_skipped_count": locked_skipped_count,
        "keyframe_skipped_count": keyframe_skipped_count,
        "sample_skipped_count": sample_skipped_count,
        "reason": reason,
    }


def _failure_reason(exc: Exception) -> str:
    if isinstance(exc, HTTPException):
        detail = exc.detail
        if isinstance(detail, dict) and isinstance(detail.get("reason"), str):
            return detail["reason"][:80]
        if isinstance(detail, str):
            if "跨 scene" in detail:
                return "scene_mismatch"
            if "不存在" in detail or "not found" in detail:
                return "source_or_target_missing"
            if "不支持" in detail:
                return "unsupported_geometry"
    return "propagate_failed"


def _scope_changed_items(targets: list[Any]) -> list[dict[str, Any]]:
    items: list[dict[str, Any]] = []
    for target in targets:
        if not isinstance(target, dict):
            continue
        try:
            frame_index = int(target["frame_index"])
        except (KeyError, TypeError, ValueError):
            continue
        items.append(
            {
                "frame_index": frame_index,
                "task_id": target.get("task_id"),
                "status": "failed",
                "created_count": 0,
                "updated_count": 0,
                "skipped_count": 0,
                "locked_skipped_count": 0,
                "keyframe_skipped_count": 0,
                "sample_skipped_count": 0,
                "reason": "dataset_scope_changed",
            }
        )
    return items


async def _born_dataset_scope_matches(
    db: AsyncSession,
    job_id: uuid.UUID,
) -> bool:
    """Refuse to write once owner facts no longer derive the born Dataset set.

    A historical or otherwise unproven Job keeps its prior executor behavior;
    its Dataset cleanup remains blocked by the fixture classifier. Any proven
    Job must still match exactly, including source/source-less Task,
    primary_lidar and Scene remaps performed after birth.
    """
    job = await async_job_svc.get_job(db, job_id, populate_existing=True)
    if job is None or job.kind not in CROSS_FRAME_JOB_KINDS:
        return False
    payload = job.payload or {}
    return bool(
        await db.scalar(
            text(
                "SELECT yoao_assets_v1.fence_cross_frame_job_dataset_scope("
                ":job, :project, :actor, CAST(:payload AS jsonb))"
            ),
            {
                "job": job.id,
                "project": job.project_id,
                "actor": job.user_id,
                "payload": json.dumps(
                    payload, ensure_ascii=False, separators=(",", ":")
                ),
            },
        )
    )


async def _cancel_requested(db: AsyncSession, job_id: uuid.UUID) -> bool:
    job = await async_job_svc.get_job(db, job_id, populate_existing=True)
    if job is None:
        return True
    return (
        job.status == AsyncJobStatus.CANCELLED.value
        or job.cancel_requested_at is not None
        or bool((job.payload or {}).get("cancel_requested"))
    )


_SETTLED_REDELIVERY_STATUSES = frozenset({"success", "skipped", "failed", "stale"})
_KNOWN_FAILURE_REASONS = frozenset(
    {
        "task_missing",
        "source_task_locked",
        "target_task_locked",
        "target_task_locked_by_other",
        "target_task_busy",
        "permission_changed",
        "dataset_scope_changed",
        "duplicate_frame_member",
        "track_class_conflict",
        "annotation_locked",
        "annotation_version_conflict",
        "target_annotation_changed",
        "camera_role_not_linked",
    }
)


async def _stage_progress_in_tx(
    db: AsyncSession,
    *,
    job_id: uuid.UUID,
    ordered_items: list[dict[str, Any]],
    total: int,
    effective_source_versions: dict[uuid.UUID, int],
) -> None:
    result = summarize_items(
        ordered_items, effective_source_versions=effective_source_versions
    )
    pct = round((len(ordered_items) / max(1, total)) * 100)
    job = await async_job_svc.get_job(db, job_id)
    if job is None:
        return
    if job.status != AsyncJobStatus.CANCELLED.value:
        await async_job_svc.update_progress(db, job_id, pct, result=result)


async def _persist_progress(
    db: AsyncSession,
    *,
    job_id: uuid.UUID,
    ordered_items: list[dict[str, Any]],
    total: int,
    effective_source_versions: dict[uuid.UUID, int],
) -> None:
    await _stage_progress_in_tx(
        db,
        job_id=job_id,
        ordered_items=ordered_items,
        total=total,
        effective_source_versions=effective_source_versions,
    )
    await db.commit()


async def _finish_cancelled(
    db: AsyncSession,
    *,
    job_id: uuid.UUID,
    result: dict[str, Any],
) -> None:
    job = await async_job_svc.mark_cancelled(
        db,
        job_id,
        result=result,
        allowed_statuses=None,
        progress_pct=100,
    )
    if job is None:
        return
    await notify_job_terminal(db, job_id=job.id)
    await db.commit()


async def execute_cross_frame_job(
    db: AsyncSession,
    *,
    job_id: uuid.UUID,
    celery_task_id: str | None = None,
) -> None:
    job = await async_job_svc.get_job(db, job_id, populate_existing=True)
    if (
        job is None
        or job.kind not in CROSS_FRAME_JOB_KINDS
        or job.status
        not in {
            AsyncJobStatus.PENDING.value,
            AsyncJobStatus.RUNNING.value,
        }
    ):
        return
    await async_job_svc.mark_running(db, job_id, celery_task_id=celery_task_id)
    await db.commit()
    job = await async_job_svc.get_job(db, job_id, populate_existing=True)
    if (
        job is None
        or job.kind not in CROSS_FRAME_JOB_KINDS
        or job.status != AsyncJobStatus.RUNNING.value
    ):
        return
    payload = job.payload or {}
    targets = payload.get("targets")
    sources = payload.get("sources")
    if not isinstance(targets, list) or not isinstance(sources, list):
        raise ValueError("invalid cross-frame job snapshot")
    if not await _born_dataset_scope_matches(db, job_id):
        result = summarize_items(_scope_changed_items(targets))
        await async_job_svc.update_progress(db, job_id, 100)
        await async_job_svc.mark_failed(
            db,
            job_id,
            error="cross-frame dataset scope changed",
            result=result,
        )
        await notify_job_terminal(db, job_id=job_id)
        await db.commit()
        return
    source_task_id = uuid.UUID(str(payload["source_task_id"]))
    conflict_policy = str(payload.get("conflict_policy") or "skip_existing")
    if conflict_policy not in CONFLICT_POLICIES:
        raise ValueError(f"unsupported cross-frame conflict_policy: {conflict_policy}")
    sensor_scope = str(payload.get("sensor_scope") or "primary")
    if sensor_scope not in SENSOR_SCOPES:
        raise ValueError(f"unsupported cross-frame sensor_scope: {sensor_scope}")
    sensor_role = payload.get("sensor_role")
    if sensor_role is not None and not isinstance(sensor_role, str):
        raise ValueError("invalid cross-frame sensor_role")
    source_ids = [uuid.UUID(str(source["annotation_id"])) for source in sources]
    expected_versions = {
        uuid.UUID(str(source["annotation_id"])): int(source["version"])
        for source in sources
    }
    prior_result = job.result if isinstance(job.result, dict) else {}
    prior_versions = prior_result.get("effective_source_versions")
    if isinstance(prior_versions, dict):
        for source_id in source_ids:
            saved_version = prior_versions.get(str(source_id))
            if isinstance(saved_version, int) and saved_version >= 1:
                expected_versions[source_id] = saved_version
    actor_user_id = job.user_id
    if actor_user_id is None:
        raise ValueError("cross-frame job actor not found")
    from app.services.identity_account_lock_data import IdentityAccountLockData

    actor_status = await IdentityAccountLockData(db).read_actor_status(actor_user_id)
    if actor_status is None or not actor_status.is_active:
        raise ValueError("cross-frame job actor not found")

    target_frame_set = {int(target["frame_index"]) for target in targets}
    completed_by_frame: dict[int, dict[str, Any]] = {}
    prior_items = prior_result.get("items")
    if isinstance(prior_items, list):
        for item in prior_items:
            if not isinstance(item, dict):
                continue
            item_frame = item.get("frame_index")
            item_status = str(item.get("status") or "")
            if (
                isinstance(item_frame, int)
                and item_frame in target_frame_set
                and item_status in _SETTLED_REDELIVERY_STATUSES
            ):
                completed_by_frame[item_frame] = dict(item)
    had_new_preflight = False
    for target in targets:
        frame_index = int(target["frame_index"])
        if frame_index in completed_by_frame:
            continue
        item = _preflight_item(target)
        if item is not None:
            completed_by_frame[frame_index] = item
            had_new_preflight = True
    ordered_items = [
        completed_by_frame[int(target["frame_index"])]
        for target in targets
        if int(target["frame_index"]) in completed_by_frame
    ]
    if had_new_preflight and ordered_items:
        await _persist_progress(
            db,
            job_id=job_id,
            ordered_items=ordered_items,
            total=len(targets),
            effective_source_versions=expected_versions,
        )

    source_stale = any(
        item.get("status") == "stale" for item in completed_by_frame.values()
    )
    cross_frame_batch_stager = bind_cross_frame_batch_stager(db)
    for target_index, target in enumerate(targets):
        frame_index = int(target["frame_index"])
        if frame_index in completed_by_frame:
            continue
        if await _cancel_requested(db, job_id):
            for remaining in targets[target_index:]:
                remaining_frame = int(remaining["frame_index"])
                if remaining_frame in completed_by_frame:
                    continue
                completed_by_frame[remaining_frame] = _terminal_item(
                    remaining,
                    status="cancelled",
                    reason="cancelled_by_user",
                )
            final_items = [
                completed_by_frame[int(row["frame_index"])] for row in targets
            ]
            await _finish_cancelled(
                db,
                job_id=job_id,
                result=summarize_items(
                    final_items, effective_source_versions=expected_versions
                ),
            )
            return
        if source_stale:
            completed_by_frame[frame_index] = _terminal_item(
                target, status="stale", reason="source_version_changed"
            )
            ordered_items = [
                completed_by_frame[int(row["frame_index"])]
                for row in targets
                if int(row["frame_index"]) in completed_by_frame
            ]
            await _persist_progress(
                db,
                job_id=job_id,
                ordered_items=ordered_items,
                total=len(targets),
                effective_source_versions=expected_versions,
            )
            continue

        target_task_id = uuid.UUID(str(target["task_id"]))
        progress_committed = False
        try:
            from app.services.project_write_guard import (
                lock_actor_account_facts,
                lock_actor_scope,
            )

            try:
                actor = await lock_actor_account_facts(db, actor_user_id)
            except HTTPException as exc:
                if exc.status_code == 409 and exc.detail == {"reason": "account_busy"}:
                    raise RuntimeError("permission_changed") from exc
                raise
            if actor is None:
                raise ValueError("cross-frame job actor not found")
            if not actor.is_active:
                raise RuntimeError("permission_changed")
            lock_ids = sorted({source_task_id, target_task_id}, key=str)

            member_project_ids = set(
                (
                    await db.execute(
                        select(task_row.project_id).where(task_row.id.in_(lock_ids))
                    )
                ).scalars()
            )
            for member_project_id in member_project_ids:
                await lock_actor_scope(db, actor.id, member_project_id)
            locked_tasks = await lock_task_rows_for_core_read(
                db, lock_ids, populate_existing=True
            )
            tasks_by_id = {row.id: row for row in locked_tasks}
            source_task = tasks_by_id.get(source_task_id)
            target_task = tasks_by_id.get(target_task_id)
            if source_task is None or target_task is None:
                raise RuntimeError("task_missing")
            if (
                job.project_id is None
                or source_task.project_id != job.project_id
                or target_task.project_id != job.project_id
            ):
                raise RuntimeError("permission_changed")
            if not await _born_dataset_scope_matches(db, job_id):
                raise RuntimeError("dataset_scope_changed")
            try:
                await task_access.assert_task_visible(db, source_task, actor.id)
                await task_access.assert_task_visible(db, target_task, actor.id)
            except HTTPException as exc:
                raise RuntimeError("permission_changed") from exc
            if source_task.status == "completed":
                raise RuntimeError("source_task_locked")
            if source_task.status == "review":
                try:
                    await _review_task_authority(db, source_task, actor)
                except HTTPException as exc:
                    raise RuntimeError("source_task_locked") from exc
            if target_task.status == "completed":
                raise RuntimeError("target_task_locked")
            try:
                from app.services.project_write_guard import (
                    assert_phase_write_allowed,
                )

                await assert_phase_write_allowed(
                    db, target_task, actor, action="propagate"
                )
            except HTTPException as exc:
                raise RuntimeError("target_task_locked") from exc
            try:
                await TaskLockService(db).assert_final_write_available(
                    target_task_id, actor.id, allow_own=True
                )
            except HTTPException as exc:
                detail = exc.detail if isinstance(exc.detail, dict) else {}
                if detail.get("reason") == "task_locked_for_editing":
                    raise RuntimeError("target_task_locked_by_other") from exc
                raise RuntimeError("target_task_busy") from exc

            source_rows = list(
                (
                    await lock_annotation_rows_for_core_read(
                        db,
                        source_ids,
                        task_id=source_task_id,
                        lock_mode="update",
                    )
                )
            )
            source_by_id = {row.id: row for row in source_rows}
            stale_ids = [
                source_id
                for source_id in source_ids
                if source_id not in source_by_id
                or not source_by_id[source_id].is_active
                or source_by_id[source_id].was_cancelled
                or source_by_id[source_id].task_id != source_task_id
                or not source_matches_sensor_scope(
                    source_by_id[source_id],
                    sensor_scope=sensor_scope,
                    sensor_role=sensor_role,
                )
                or int(source_by_id[source_id].version or 1)
                != expected_versions[source_id]
            ]
            if stale_ids:
                source_stale = True
                await db.rollback()
                completed_by_frame[frame_index] = _terminal_item(
                    target, status="stale", reason="source_version_changed"
                )
            else:
                camera_roles_needed = {
                    source_by_id[source_id].sensor_role
                    for source_id in source_ids
                    if source_by_id[source_id].sensor_role is not None
                }
                linked_camera_roles: set[str] = set()
                if camera_roles_needed:
                    link_data = await annotation_transfer_command(
                        db,
                        ReadCameraLinks(
                            schema=ANNOTATION_TRANSFER_PROTOCOL,
                            operation="read_camera_links",
                            task_id=target_task_id,
                            roles=sorted(camera_roles_needed),
                        ),
                    )
                    linked_camera_roles = {row.role for row in link_data.camera_links}
                eligible_source_ids = [
                    source_id
                    for source_id in source_ids
                    if source_by_id[source_id].sensor_role is None
                    or source_by_id[source_id].sensor_role in linked_camera_roles
                ]
                unlinked_camera_skipped = len(source_ids) - len(eligible_source_ids)
                if not eligible_source_ids:
                    completed_by_frame[frame_index] = _terminal_item(
                        target,
                        status="skipped",
                        reason="camera_role_not_linked",
                        skipped_count=unlinked_camera_skipped,
                    )
                    ordered_items = [
                        completed_by_frame[int(row["frame_index"])]
                        for row in targets
                        if int(row["frame_index"]) in completed_by_frame
                    ]
                    await _stage_progress_in_tx(
                        db,
                        job_id=job_id,
                        ordered_items=ordered_items,
                        total=len(targets),
                        effective_source_versions=expected_versions,
                    )
                    await db.commit()
                    progress_committed = True
                    continue

                track_ids = [
                    source_by_id[source_id].track_id
                    for source_id in eligible_source_ids
                    if source_by_id[source_id].track_id
                ]
                existing_by_track: dict[CrossFrameConflictKey, list[Any]] = {}
                if track_ids:
                    existing_stmt = (
                        select(annotation_row)
                        .where(annotation_row.task_id == target_task_id)
                        .where(annotation_row.is_active.is_(True))
                        .where(annotation_row.was_cancelled.is_(False))
                        .where(annotation_row.track_id.in_(track_ids))
                    )
                    if sensor_scope == "primary":
                        existing_stmt = existing_stmt.where(
                            annotation_row.sensor_role.is_(None)
                        ).where(
                            annotation_row.geometry["type"].astext.in_(
                                SCENE_TRACK_GEOMETRY_TYPES
                            )
                        )
                    elif sensor_scope == "camera":
                        existing_stmt = existing_stmt.where(
                            annotation_row.sensor_role == sensor_role
                            if sensor_role is not None
                            else annotation_row.sensor_role.in_(linked_camera_roles)
                        ).where(
                            annotation_row.geometry["type"].astext.in_(
                                SCENE_TRACK_2D_GEOMETRY_TYPES
                            )
                        )
                    else:
                        if linked_camera_roles:
                            existing_stmt = existing_stmt.where(
                                or_(
                                    annotation_row.sensor_role.is_(None)
                                    & annotation_row.geometry["type"].astext.in_(
                                        SCENE_TRACK_GEOMETRY_TYPES
                                    ),
                                    annotation_row.sensor_role.in_(linked_camera_roles)
                                    & annotation_row.geometry["type"].astext.in_(
                                        SCENE_TRACK_2D_GEOMETRY_TYPES
                                    ),
                                )
                            )
                        else:
                            existing_stmt = existing_stmt.where(
                                annotation_row.sensor_role.is_(None)
                            ).where(
                                annotation_row.geometry["type"].astext.in_(
                                    SCENE_TRACK_GEOMETRY_TYPES
                                )
                            )
                    existing_rows = list(
                        (
                            await db.execute(
                                existing_stmt.order_by(
                                    annotation_row.created_at, annotation_row.id
                                )
                            )
                        ).scalars()
                    )
                    for row in existing_rows:
                        key = conflict_key_for_annotation(row)
                        if key is not None:
                            existing_by_track.setdefault(key, []).append(row)
                plan = plan_frame_conflicts(
                    source_ids=eligible_source_ids,
                    source_by_id=source_by_id,
                    existing_by_track=existing_by_track,
                    conflict_policy=conflict_policy,
                )
                total_skipped = plan.skipped_count + unlinked_camera_skipped
                if plan.duplicate_track_ids:
                    raise RuntimeError("duplicate_frame_member")
                if not plan.create_source_ids and not plan.overwrite_specs:
                    skip_reason = (
                        "all_tracks_exist"
                        if conflict_policy == "skip_existing"
                        else "all_tracks_protected"
                    )
                    completed_by_frame[frame_index] = _terminal_item(
                        target,
                        status="skipped",
                        reason=skip_reason,
                        skipped_count=total_skipped,
                        locked_skipped_count=plan.locked_skipped_count,
                        keyframe_skipped_count=plan.keyframe_skipped_count,
                        sample_skipped_count=plan.sample_skipped_count,
                    )
                    ordered_items = [
                        completed_by_frame[int(row["frame_index"])]
                        for row in targets
                        if int(row["frame_index"]) in completed_by_frame
                    ]
                    await _stage_progress_in_tx(
                        db,
                        job_id=job_id,
                        ordered_items=ordered_items,
                        total=len(targets),
                        effective_source_versions=expected_versions,
                    )
                    await db.commit()
                    progress_committed = True
                else:
                    try:
                        stage_result = await cross_frame_batch_stager.stage_batch(
                            source_task_id=source_task_id,
                            target_task_id=target_task_id,
                            create_source_ids=plan.create_source_ids,
                            overwrite_specs=plan.overwrite_specs,
                            actor_id=actor.id,
                        )
                    except AnnotationMutationError as exc:
                        raise HTTPException(
                            status_code=exc.status_code,
                            detail=exc.detail,
                            headers=exc.headers,
                        ) from exc
                    if stage_result.created:
                        await AuditService.log_many(
                            db,
                            actor=actor,
                            action=AuditAction.ANNOTATION_CREATE,
                            target_type="annotation",
                            items=[
                                {
                                    "target_id": str(ann.id),
                                    "detail": {
                                        "task_id": str(target_task_id),
                                        "source_task_id": str(source_task_id),
                                        "source_annotation_id": str(src_id),
                                        "cross_frame_job_id": str(job_id),
                                        "conflict_policy": conflict_policy,
                                        "track_id": ann.track_id,
                                        "class_name": ann.class_name,
                                        "propagated": True,
                                        **(
                                            {"sensor_role": ann.sensor_role}
                                            if ann.sensor_role is not None
                                            else {}
                                        ),
                                    },
                                }
                                for src_id, ann in stage_result.created
                            ],
                        )
                    if stage_result.overwritten:
                        await AuditService.log_many(
                            db,
                            actor=actor,
                            action=AuditAction.ANNOTATION_UPDATE,
                            target_type="annotation",
                            items=[
                                {
                                    "target_id": str(ann.id),
                                    "detail": {
                                        "task_id": str(target_task_id),
                                        "source_task_id": str(source_task_id),
                                        "source_annotation_id": str(src_id),
                                        "cross_frame_job_id": str(job_id),
                                        "conflict_policy": conflict_policy,
                                        "track_id": ann.track_id,
                                        "class_name": ann.class_name,
                                        "overwritten": True,
                                        "previous_temporal_role": prev_role,
                                        **(
                                            {"sensor_role": ann.sensor_role}
                                            if ann.sensor_role is not None
                                            else {}
                                        ),
                                    },
                                }
                                for src_id, ann, prev_role in stage_result.overwritten
                            ],
                        )
                    for source_id in source_ids:
                        expected_versions[source_id] = int(
                            source_by_id[source_id].version or 1
                        )
                    completed_by_frame[frame_index] = _terminal_item(
                        target,
                        status="success",
                        reason=None,
                        created_count=len(stage_result.created),
                        updated_count=len(stage_result.overwritten),
                        skipped_count=total_skipped,
                        locked_skipped_count=plan.locked_skipped_count,
                        keyframe_skipped_count=plan.keyframe_skipped_count,
                        sample_skipped_count=plan.sample_skipped_count,
                    )
                    ordered_items = [
                        completed_by_frame[int(row["frame_index"])]
                        for row in targets
                        if int(row["frame_index"]) in completed_by_frame
                    ]
                    await _stage_progress_in_tx(
                        db,
                        job_id=job_id,
                        ordered_items=ordered_items,
                        total=len(targets),
                        effective_source_versions=expected_versions,
                    )
                    await db.commit()
                    progress_committed = True
        except Exception as exc:  # noqa: BLE001
            await db.rollback()
            reason = (
                str(exc) if str(exc) in _KNOWN_FAILURE_REASONS else _failure_reason(exc)
            )
            log.exception(
                "cross-frame target failed job=%s frame=%s", job_id, frame_index
            )
            completed_by_frame[frame_index] = _terminal_item(
                target, status="failed", reason=reason
            )

        if not progress_committed:
            ordered_items = [
                completed_by_frame[int(row["frame_index"])]
                for row in targets
                if int(row["frame_index"]) in completed_by_frame
            ]
            await _persist_progress(
                db,
                job_id=job_id,
                ordered_items=ordered_items,
                total=len(targets),
                effective_source_versions=expected_versions,
            )

    final_items = [completed_by_frame[int(target["frame_index"])] for target in targets]
    result = summarize_items(final_items, effective_source_versions=expected_versions)
    await async_job_svc.update_progress(db, job_id, 100)
    if result["failed_count"] or result["stale_count"]:
        await async_job_svc.mark_failed(
            db,
            job_id,
            error="one or more cross-frame targets require attention",
            result=result,
        )
    else:
        await async_job_svc.mark_complete(db, job_id, result=result)
    await notify_job_terminal(db, job_id=job_id)
    await db.commit()


async def _run_cross_frame_job(*, job_id: str, celery_task_id: str | None) -> None:
    job_uuid = uuid.UUID(job_id)
    engine = create_async_engine(settings.database_url, echo=False)
    SessionLocal = async_sessionmaker(
        engine, class_=AsyncSession, expire_on_commit=False
    )
    try:
        async with SessionLocal() as db:
            try:
                await execute_cross_frame_job(
                    db, job_id=job_uuid, celery_task_id=celery_task_id
                )
            except Exception:  # noqa: BLE001
                await db.rollback()
                log.exception("cross-frame worker failed job=%s", job_uuid)
                await async_job_svc.mark_failed(
                    db, job_uuid, error="cross-frame worker failed"
                )
                await notify_job_terminal(db, job_id=job_uuid)
                await db.commit()
                raise
    finally:
        await engine.dispose()
