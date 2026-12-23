"""VideoTrackerJob orthogonal execution/review state trigger and DB CHECK constraints."""

from __future__ import annotations

from datetime import datetime, timezone
import uuid

import pytest
from sqlalchemy import update
from sqlalchemy.exc import IntegrityError

from app.db.models.video_tracker_job import (
    VideoTrackerExecutionState,
    VideoTrackerJob,
    VideoTrackerJobStatus,
    VideoTrackerReviewState,
)
from tests.test_video_tracker_partial_review import _make_video_task

pytestmark = pytest.mark.asyncio


async def _seed_video_task(db, actor):
    task, item = await _make_video_task(db, actor.id)
    return task.project_id, item, task


async def test_video_tracker_orthogonal_trigger_and_check_constraints(
    db_session, super_admin
):
    _, item, task = await _seed_video_task(db_session, super_admin[0])

    job = VideoTrackerJob(
        id=uuid.uuid4(),
        task_id=task.id,
        dataset_item_id=item.id,
        created_by=super_admin[0].id,
        status=VideoTrackerJobStatus.QUEUED.value,
        model_key="mock_bbox",
        direction="forward",
        from_frame=0,
        to_frame=10,
        prompt={},
        event_channel=f"vt:{uuid.uuid4()}",
    )
    db_session.add(job)
    await db_session.flush()
    await db_session.refresh(job)
    assert job.execution_state == VideoTrackerExecutionState.QUEUED.value
    assert job.review_state == VideoTrackerReviewState.NONE.value

    job.status = VideoTrackerJobStatus.CANCELLED.value
    job.cancel_requested_at = datetime.now(timezone.utc)
    job.staged_result = {
        "results": [
            {
                "frame_index": 1,
                "instance_id": "A",
                "geometry": {"type": "bbox", "x": 1, "y": 2, "w": 10, "h": 10},
            }
        ]
    }
    await db_session.flush()
    await db_session.refresh(job)
    assert job.execution_state == VideoTrackerExecutionState.CANCELLED.value
    assert job.review_state == VideoTrackerReviewState.PENDING_REVIEW.value

    job.status = VideoTrackerJobStatus.PARTIALLY_REVIEWED.value
    await db_session.flush()
    await db_session.refresh(job)
    assert job.execution_state == VideoTrackerExecutionState.CANCELLED.value
    assert job.review_state == VideoTrackerReviewState.PARTIALLY_REVIEWED.value

    with pytest.raises(IntegrityError):
        async with db_session.begin_nested():
            await db_session.execute(
                update(VideoTrackerJob)
                .where(VideoTrackerJob.id == job.id)
                .values(status=VideoTrackerJobStatus.ACCEPTED.value)
            )

    job.status = VideoTrackerJobStatus.ACCEPTED.value
    job.staged_result = None
    await db_session.flush()
    await db_session.refresh(job)
    assert job.execution_state == VideoTrackerExecutionState.CANCELLED.value
    assert job.review_state == VideoTrackerReviewState.ACCEPTED.value

    with pytest.raises(IntegrityError):
        async with db_session.begin_nested():
            db_session.add(
                VideoTrackerJob(
                    id=uuid.uuid4(),
                    task_id=task.id,
                    dataset_item_id=item.id,
                    created_by=super_admin[0].id,
                    status=VideoTrackerJobStatus.QUEUED.value,
                    model_key="mock_bbox",
                    direction="forward",
                    from_frame=10,
                    to_frame=5,
                    prompt={},
                    event_channel=f"vt:{uuid.uuid4()}",
                )
            )
            await db_session.flush()
