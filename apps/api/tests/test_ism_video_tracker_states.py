"""Regression tests for ISM-12: VideoTrackerJob orthogonal execution/review state, partially_reviewed settle, and same-tx AsyncJob sync."""

from __future__ import annotations

from datetime import datetime, timezone
import uuid

import pytest
from sqlalchemy import update
from sqlalchemy.exc import IntegrityError

from app.application.job_terminal import apply_signal_terminal
from app.db.models.async_job import AsyncJob
from app.db.models.video_tracker_job import (
    VideoTrackerExecutionState,
    VideoTrackerJob,
    VideoTrackerJobStatus,
    VideoTrackerReviewState,
)
from app.services.video_tracking import runner, writer
from tests.test_video_tracker_partial_review import _make_video_task, _seed_review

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


async def test_partially_reviewed_supports_batch_accept_and_batch_discard(
    db_session, super_admin, tracker_input_owner_fakes
):
    async def _noop_pub(_channel, _event):
        return None

    _task, ann, job = await _seed_review(db_session, super_admin[0].id)
    job_id = job.id
    expected_versions = {ann.id: int(ann.version)}

    partial = await runner.decide_tracker_job(
        db_session,
        job_id,
        instance_ids=["1"],
        from_frame=1,
        to_frame=2,
        decision="accept",
        expected_source_versions=expected_versions,
        job_revision=job.revision,
        actor_id=super_admin[0].id,
        privileged=True,
        publisher=_noop_pub,
    )
    assert partial.status == VideoTrackerJobStatus.PARTIALLY_REVIEWED.value

    accepted = await runner.accept_tracker_job(
        db_session,
        job_id,
        actor_id=super_admin[0].id,
        privileged=True,
        publisher=_noop_pub,
    )
    assert accepted.status == VideoTrackerJobStatus.ACCEPTED.value
    refreshed = await db_session.get(VideoTrackerJob, job_id, populate_existing=True)
    assert refreshed.status == VideoTrackerJobStatus.ACCEPTED.value
    assert refreshed.review_state == VideoTrackerReviewState.ACCEPTED.value
    assert refreshed.staged_result is None

    _task2, ann2, job2 = await _seed_review(db_session, super_admin[0].id)
    job2_id = job2.id
    partial2 = await runner.decide_tracker_job(
        db_session,
        job2_id,
        instance_ids=["1"],
        from_frame=1,
        to_frame=2,
        decision="accept",
        expected_source_versions={ann2.id: int(ann2.version)},
        job_revision=job2.revision,
        actor_id=super_admin[0].id,
        privileged=True,
        publisher=_noop_pub,
    )
    assert partial2.status == VideoTrackerJobStatus.PARTIALLY_REVIEWED.value

    discarded = await runner.discard_tracker_job(
        db_session,
        job2_id,
        actor_id=super_admin[0].id,
        publisher=_noop_pub,
    )
    assert discarded.status == VideoTrackerJobStatus.DISCARDED.value
    refreshed2 = await db_session.get(VideoTrackerJob, job2_id, populate_existing=True)
    assert refreshed2.status == VideoTrackerJobStatus.DISCARDED.value
    assert refreshed2.review_state == VideoTrackerReviewState.DISCARDED.value
    assert refreshed2.staged_result is None


async def test_same_tx_async_job_sync_and_signal_terminal_projection(
    db_session, super_admin
):
    project_id, item, task = await _seed_video_task(db_session, super_admin[0])
    now = datetime.now(timezone.utc)

    job = VideoTrackerJob(
        id=uuid.uuid4(),
        task_id=task.id,
        dataset_item_id=item.id,
        created_by=super_admin[0].id,
        status=VideoTrackerJobStatus.RUNNING.value,
        model_key="mock_bbox",
        direction="forward",
        from_frame=0,
        to_frame=5,
        prompt={},
        started_at=now,
        event_channel=f"vt:{uuid.uuid4()}",
    )
    async_job = AsyncJob(
        id=uuid.uuid4(),
        kind="video_tracker",
        project_id=project_id,
        user_id=super_admin[0].id,
        status="running",
        started_at=now,
        payload={"tracker_job_id": str(job.id)},
    )
    db_session.add_all([job, async_job])
    await db_session.flush()

    await writer.sync_async_job_in_transaction(
        db_session,
        async_job_id=async_job.id,
        outcome=VideoTrackerJobStatus.PENDING_REVIEW.value,
        error_message=None,
    )
    await db_session.refresh(async_job)
    assert async_job.status == "completed"
    assert async_job.completed_at is not None

    job2 = VideoTrackerJob(
        id=uuid.uuid4(),
        task_id=task.id,
        dataset_item_id=item.id,
        created_by=super_admin[0].id,
        status=VideoTrackerJobStatus.RUNNING.value,
        model_key="mock_bbox",
        direction="forward",
        from_frame=0,
        to_frame=5,
        prompt={},
        started_at=now,
        event_channel=f"vt:{uuid.uuid4()}",
    )
    async_job2 = AsyncJob(
        id=uuid.uuid4(),
        kind="video_tracker",
        project_id=project_id,
        user_id=super_admin[0].id,
        status="running",
        started_at=now,
        payload={
            "video_execution_protocol": "aap-video-execution-data/v1",
            "video_tracker_job_id": str(job2.id),
        },
    )
    db_session.add_all([job2, async_job2])
    await db_session.flush()

    assert (
        await apply_signal_terminal(
            db_session, async_job2, cancelled=False, error="worker_lost"
        )
        is False
    )

    job2.status = VideoTrackerJobStatus.FAILED.value
    job2.completed_at = now
    job2.error_message = "tracker_oom"
    await db_session.flush()

    assert (
        await apply_signal_terminal(
            db_session, async_job2, cancelled=False, error="worker_lost"
        )
        is True
    )
    await db_session.refresh(async_job2)
    assert async_job2.status == "failed"
    assert async_job2.error_message == "tracker_oom"
