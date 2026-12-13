"""3D Scene 跨帧任务的快照、单飞与结果对账 helper。"""

from __future__ import annotations

from dataclasses import dataclass
import hashlib
import json
import uuid
from typing import Any, Iterable, Mapping

from fastapi import HTTPException
from sqlalchemy import select
from sqlalchemy.ext.asyncio import AsyncSession

from app.db.models.annotation import Annotation
from app.modules.labeling.cross_frame_write_policy import SCENE_TRACK_GEOMETRY_TYPES
from app.services.labeling_core_read_relations import annotation_row
from app.services.labeling_cross_frame_writes import CrossFrameOverwriteSpec


CONTRACT_VERSION = 1
JOB_KIND = "point_cloud_cross_frame"
SCENE_JOB_KIND = "scene_cross_frame"
CROSS_FRAME_JOB_KINDS = frozenset({JOB_KIND, SCENE_JOB_KIND})
ACTIVE_STATUSES = ("pending", "running")
RETRYABLE_ITEM_STATUSES = frozenset({"failed", "stale"})
CONFLICT_POLICIES = frozenset({"skip_existing", "overwrite_derived", "overwrite"})
MAX_SOURCE_ANNOTATIONS = 500


def cross_frame_job_kind_for_project(data_type: str | None) -> str:
    return JOB_KIND if data_type == "lidar" else SCENE_JOB_KIND


@dataclass(frozen=True)
class CrossFrameTargetPlan:
    create_source_ids: list[uuid.UUID]
    overwrite_specs: list[CrossFrameOverwriteSpec]
    skipped_count: int
    locked_skipped_count: int
    keyframe_skipped_count: int
    sample_skipped_count: int
    duplicate_track_ids: list[str]


def plan_frame_conflicts(
    *,
    source_ids: list[uuid.UUID],
    source_by_id: Mapping[uuid.UUID, Annotation],
    existing_by_track: Mapping[str, list[Annotation]],
    conflict_policy: str,
) -> CrossFrameTargetPlan:
    if conflict_policy not in CONFLICT_POLICIES:
        raise ValueError(f"unsupported conflict_policy: {conflict_policy}")
    create_source_ids: list[uuid.UUID] = []
    overwrite_specs: list[CrossFrameOverwriteSpec] = []
    seen_overwrite_targets: set[uuid.UUID] = set()
    duplicate_track_ids: list[str] = []
    skipped_count = 0
    locked_skipped_count = 0
    keyframe_skipped_count = 0
    sample_skipped_count = 0

    for source_id in source_ids:
        src = source_by_id[source_id]
        track_id = src.track_id
        matches = existing_by_track.get(track_id, []) if track_id else []
        if not matches:
            create_source_ids.append(source_id)
            continue
        if conflict_policy == "skip_existing":
            skipped_count += 1
            continue
        if len(matches) > 1:
            assert track_id is not None
            if track_id not in duplicate_track_ids:
                duplicate_track_ids.append(track_id)
            continue
        target = matches[0]
        if target.id in seen_overwrite_targets:
            assert track_id is not None
            if track_id not in duplicate_track_ids:
                duplicate_track_ids.append(track_id)
            continue
        if target.is_locked:
            skipped_count += 1
            locked_skipped_count += 1
            continue
        role = str(target.temporal_role or "sample")
        if conflict_policy == "overwrite_derived":
            if role == "keyframe":
                skipped_count += 1
                keyframe_skipped_count += 1
                continue
            if role != "derived":
                skipped_count += 1
                sample_skipped_count += 1
                continue
        seen_overwrite_targets.add(target.id)
        overwrite_specs.append(
            CrossFrameOverwriteSpec(
                source_annotation_id=source_id,
                target_annotation_id=target.id,
                expected_version=int(target.version or 1),
                expected_temporal_role=role,
            )
        )

    return CrossFrameTargetPlan(
        create_source_ids=create_source_ids,
        overwrite_specs=overwrite_specs,
        skipped_count=skipped_count,
        locked_skipped_count=locked_skipped_count,
        keyframe_skipped_count=keyframe_skipped_count,
        sample_skipped_count=sample_skipped_count,
        duplicate_track_ids=duplicate_track_ids,
    )


async def load_source_annotations(
    db: AsyncSession,
    *,
    source_task_id: uuid.UUID,
    scope: str,
    annotation_ids: list[uuid.UUID],
) -> list[Annotation]:
    stmt = (
        select(annotation_row)
        .where(annotation_row.task_id == source_task_id)
        .where(annotation_row.is_active.is_(True))
        .where(annotation_row.was_cancelled.is_(False))
        .where(annotation_row.sensor_role.is_(None))
        .where(annotation_row.geometry["type"].astext.in_(SCENE_TRACK_GEOMETRY_TYPES))
    )
    if scope == "selected":
        stmt = stmt.where(annotation_row.id.in_(annotation_ids))
    rows = list(
        (
            await db.execute(
                stmt.order_by(annotation_row.created_at, annotation_row.id).limit(
                    MAX_SOURCE_ANNOTATIONS + 1
                )
            )
        ).scalars()
    )
    if len(rows) > MAX_SOURCE_ANNOTATIONS:
        raise HTTPException(
            status_code=422,
            detail=f"cross-frame job cannot exceed {MAX_SOURCE_ANNOTATIONS} source annotations",
        )
    if scope == "selected":
        by_id = {row.id: row for row in rows}
        missing = [
            str(annotation_id)
            for annotation_id in annotation_ids
            if annotation_id not in by_id
        ]
        if missing:
            raise HTTPException(
                status_code=404,
                detail=f"propagatable scene annotations not found in source task: {', '.join(missing)}",
            )
        rows = [by_id[annotation_id] for annotation_id in annotation_ids]
    if not rows:
        raise HTTPException(
            status_code=422,
            detail="source task has no active propagatable scene annotations",
        )
    return rows


def snapshot_sources(rows: Iterable[Annotation]) -> list[dict[str, Any]]:
    return [
        {
            "annotation_id": str(row.id),
            "version": int(row.version or 1),
            "track_id": row.track_id,
        }
        for row in rows
    ]


def singleflight_key(payload: dict[str, Any]) -> str:
    frozen = {
        key: payload.get(key)
        for key in (
            "contract_version",
            "source_task_id",
            "scene_id",
            "operation",
            "scope",
            "direction",
            "start_frame",
            "end_frame",
            "conflict_policy",
            "sources",
            "targets",
            "parent_job_id",
        )
    }
    encoded = json.dumps(
        frozen, sort_keys=True, separators=(",", ":"), ensure_ascii=True
    )
    return hashlib.sha256(encoded.encode()).hexdigest()


def summarize_items(
    items: list[dict[str, Any]],
    *,
    effective_source_versions: Mapping[uuid.UUID | str, int] | None = None,
) -> dict[str, Any]:
    counts = {
        "success": 0,
        "skipped": 0,
        "failed": 0,
        "stale": 0,
        "cancelled": 0,
    }
    created_annotation_count = 0
    updated_annotation_count = 0
    locked_skipped_count = 0
    keyframe_skipped_count = 0
    sample_skipped_count = 0
    for item in items:
        status = str(item.get("status") or "")
        if status in counts:
            counts[status] += 1
        created_annotation_count += int(item.get("created_count") or 0)
        updated_annotation_count += int(item.get("updated_count") or 0)
        locked_skipped_count += int(item.get("locked_skipped_count") or 0)
        keyframe_skipped_count += int(item.get("keyframe_skipped_count") or 0)
        sample_skipped_count += int(item.get("sample_skipped_count") or 0)
    summary: dict[str, Any] = {
        "contract_version": CONTRACT_VERSION,
        "total_count": len(items),
        "success_count": counts["success"],
        "skipped_count": counts["skipped"],
        "failed_count": counts["failed"],
        "stale_count": counts["stale"],
        "cancelled_count": counts["cancelled"],
        "created_annotation_count": created_annotation_count,
        "updated_annotation_count": updated_annotation_count,
        "locked_skipped_count": locked_skipped_count,
        "keyframe_skipped_count": keyframe_skipped_count,
        "sample_skipped_count": sample_skipped_count,
        "items": items,
    }
    if effective_source_versions is not None:
        summary["effective_source_versions"] = {
            str(key): int(val) for key, val in effective_source_versions.items()
        }
    return summary


def cancelled_result(payload: dict[str, Any]) -> dict[str, Any]:
    """Retain each frozen target in the result of a pending cancellation."""
    targets = payload.get("targets") or []
    items = [
        {
            "frame_index": int(target.get("frame_index") or 0),
            "task_id": target.get("task_id"),
            "status": "cancelled",
            "created_count": 0,
            "updated_count": 0,
            "skipped_count": 0,
            "locked_skipped_count": 0,
            "keyframe_skipped_count": 0,
            "sample_skipped_count": 0,
            "reason": "cancelled_by_user",
        }
        for target in targets
        if isinstance(target, dict)
    ]
    return summarize_items(items)


def retryable_targets(result: dict[str, Any]) -> list[dict[str, Any]]:
    items = result.get("items")
    if not isinstance(items, list):
        return []
    targets: list[dict[str, Any]] = []
    for item in items:
        if (
            not isinstance(item, dict)
            or item.get("status") not in RETRYABLE_ITEM_STATUSES
        ):
            continue
        task_id = item.get("task_id")
        frame_index = item.get("frame_index")
        if not isinstance(task_id, str) or not isinstance(frame_index, int):
            continue
        try:
            uuid.UUID(task_id)
        except ValueError:
            continue
        targets.append(
            {
                "frame_index": frame_index,
                "task_id": task_id,
                "preflight_state": "ready",
            }
        )
    return targets
