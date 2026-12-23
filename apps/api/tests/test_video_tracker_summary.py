"""PostgreSQL concurrency and replacement-safety tests for video tracker summary projection."""

from __future__ import annotations

import asyncio
from datetime import datetime, timezone
import uuid
from uuid import uuid4

import pytest
from sqlalchemy import delete, func, select, update
from sqlalchemy.ext.asyncio import async_sessionmaker

from app.application.job_terminal import apply_signal_terminal
from app.db.models.async_job import AsyncJob
from app.db.models.video_tracker_job import VideoTrackerJob, VideoTrackerJobStatus
from app.services.async_job import ensure_video_tracker_summary
from app.services.jobs_lifecycle_data import JobsLifecyclePostgresData
from app.services.video_tracking import writer
from tests.test_video_tracker_partial_review import _make_video_task

pytestmark = [pytest.mark.asyncio]


async def test_concurrent_redelivery_keeps_one_summary_and_never_resets_terminal_progress(
    test_engine,
):
    job_id = uuid4()
    sessions = async_sessionmaker(test_engine, expire_on_commit=False)

    async def ensure(kind="video_tracker"):
        async with sessions() as db:
            summary = await ensure_video_tracker_summary(
                JobsLifecyclePostgresData(db),
                tracker_job_id=job_id,
                kind=kind,
                user_id=None,
                project_id=None,
                payload={"video_tracker_job_id": str(job_id)},
                celery_task_id="owned-video-summary",
            )
            await db.commit()
            return summary.id, summary.status

    try:
        deliveries = await asyncio.gather(ensure(), ensure())
        assert deliveries == [(job_id, "pending")] * 2
        async with sessions() as db:
            assert (
                await db.scalar(
                    select(func.count())
                    .select_from(AsyncJob)
                    .where(AsyncJob.id == job_id)
                )
                == 1
            )
            await db.execute(
                update(AsyncJob)
                .where(AsyncJob.id == job_id)
                .values(status="completed", progress_pct=100, completed_at=func.now())
            )
            await db.commit()
        assert await ensure() == (job_id, "completed")
        with pytest.raises(ValueError, match="identity conflict"):
            await ensure("video_correction")
        async with sessions() as db:
            summary = await db.get(AsyncJob, job_id)
            assert summary.kind == "video_tracker"
            assert summary.status == "completed"
            assert summary.progress_pct == 100
    finally:
        async with sessions() as db:
            await db.execute(delete(AsyncJob).where(AsyncJob.id == job_id))
            await db.commit()


async def test_running_replacement_preserves_summary_after_worker_failure(db_session):
    from app.db.models.video_tracker_job import VideoTrackerJob
    from app.workers.video_tracker import _sync_terminal_summary
    from tests.video_input_fixtures import _seed_tracker_job

    _, _, _, _, job = await _seed_tracker_job(db_session)
    job.status = "running"
    job.staged_result = {"replacement": True}
    job_id = job.id
    summary = await ensure_video_tracker_summary(
        JobsLifecyclePostgresData(db_session),
        tracker_job_id=job_id,
        kind="video_tracker",
        user_id=None,
        project_id=None,
        payload={"video_tracker_job_id": str(job_id)},
        celery_task_id="replacement-worker",
    )
    await db_session.commit()
    original = (
        summary.status,
        summary.progress_pct,
        summary.started_at,
        summary.completed_at,
        summary.error_message,
        summary.result,
    )
    await _sync_terminal_summary(
        db_session,
        tracker_job_id=job_id,
        async_job_id=summary.id,
        gpu_arbiter_error={"reason": "previous_worker_failed"},
    )
    current = await db_session.get(AsyncJob, job_id)
    assert (
        current.status,
        current.progress_pct,
        current.started_at,
        current.completed_at,
        current.error_message,
        current.result,
    ) == original
    canonical = await db_session.get(VideoTrackerJob, job_id)
    assert canonical.status == "running"
    assert canonical.staged_result == {"replacement": True}


async def test_same_tx_async_job_sync_and_signal_terminal_projection(
    db_session, super_admin
):
    task, item = await _make_video_task(db_session, super_admin[0].id)
    project_id = task.project_id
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
