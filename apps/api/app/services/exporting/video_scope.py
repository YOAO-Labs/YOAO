from __future__ import annotations

import uuid

from sqlalchemy import select
from sqlalchemy.ext.asyncio import AsyncSession

from app.db.models.project import Project
from app.modules.labeling.video_export_scope import (
    VideoExportScope as VideoExportScope,
    VideoExportSegment as VideoExportSegment,
    clip_video_geometry as clip_video_geometry,
)
from app.schemas.export import (
    VideoExportFrameSelection,
    VideoExportScopeRequest,
    VideoExportSegmentSelection,
)
from app.services.labeling_core_read_relations import (
    get_core_row,
    task_row,
    video_segment_row,
)
from app.services import original_sources
from app.services.content_snapshot import ContentError

MAX_SCOPE_SEGMENTS = 100_000
MAX_SCOPE_LINKS = 50_000


async def normalize_video_export_scope(
    db: AsyncSession,
    *,
    actor_id: uuid.UUID | None = None,
    project: Project,
    request: VideoExportScopeRequest | None,
    batch_id: uuid.UUID | None = None,
) -> VideoExportScope | None:
    if request is None:
        return None
    if project.data_type != "video":
        raise ValueError("video export scope is only supported for video projects")

    task = await get_core_row(db, task_row, request.task_id)
    if task is None or task.project_id != project.id:
        raise ValueError("video export task does not belong to this project")
    if batch_id is not None and task.batch_id != batch_id:
        raise ValueError("video export task does not belong to this batch")

    if task.file_type != "video":
        raise ValueError("video export task is not a video")
    try:
        relation = await original_sources.resolve_task_relation(
            db, task.id, max_links=MAX_SCOPE_LINKS
        )
    except ContentError:
        raise ValueError("video export source relation is unavailable") from None
    item_id = relation.item_id

    selection = request.selection
    if isinstance(selection, VideoExportFrameSelection):
        return VideoExportScope(
            task_id=task.id,
            dataset_item_id=item_id,
            selection_kind="frames",
            from_frame=selection.from_frame,
            to_frame=selection.to_frame,
        )

    assert isinstance(selection, VideoExportSegmentSelection)
    if item_id is None:
        raise ValueError("video export segments require a dataset item")
    endpoints = (
        await db.execute(
            select(
                video_segment_row.id,
                video_segment_row.segment_index,
                video_segment_row.start_frame,
                video_segment_row.end_frame,
            ).where(
                video_segment_row.id.in_(
                    [selection.start_segment_id, selection.end_segment_id]
                ),
                video_segment_row.dataset_item_id == item_id,
            )
        )
    ).all()
    by_id = {segment.id: segment for segment in endpoints}
    start = by_id.get(selection.start_segment_id)
    end = by_id.get(selection.end_segment_id)
    if start is None or end is None:
        raise ValueError("video export segment does not belong to this task")
    if start.segment_index > end.segment_index:
        raise ValueError("video export start segment must not follow end segment")

    span = end.segment_index - start.segment_index + 1
    if span > MAX_SCOPE_SEGMENTS:
        raise ValueError("video export segment range exceeds its budget")
    rows = (
        await db.execute(
            select(
                video_segment_row.id,
                video_segment_row.segment_index,
                video_segment_row.start_frame,
                video_segment_row.end_frame,
            )
            .where(
                video_segment_row.dataset_item_id == item_id,
                video_segment_row.segment_index >= start.segment_index,
                video_segment_row.segment_index <= end.segment_index,
            )
            .order_by(video_segment_row.segment_index)
            .limit(MAX_SCOPE_SEGMENTS + 1)
        )
    ).all()
    if len(rows) != span:
        raise ValueError("video export segment range is not contiguous")
    segments = tuple(
        VideoExportSegment(
            id=row.id,
            segment_index=row.segment_index,
            start_frame=row.start_frame,
            end_frame=row.end_frame,
        )
        for row in rows
    )
    from_frame = min(segment.start_frame for segment in segments)
    to_frame = max(segment.end_frame for segment in segments)
    if from_frame < 0 or to_frame < from_frame:
        raise ValueError("invalid video export segment range")
    return VideoExportScope(
        task_id=task.id,
        dataset_item_id=item_id,
        selection_kind="segments",
        from_frame=from_frame,
        to_frame=to_frame,
        segments=segments,
    )
