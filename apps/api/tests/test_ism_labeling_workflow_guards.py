"""ISM-07 regression tests for Task, TaskBatch, and VideoSegment explicit lifecycles."""

from __future__ import annotations

import uuid
from datetime import datetime, timedelta, timezone

import pytest
from fastapi import HTTPException
from sqlalchemy import text
from sqlalchemy.exc import IntegrityError

from app.db.enums import BatchStatus
from app.db.models.dataset import Dataset, DatasetItem
from app.db.models.project import Project
from app.db.models.task import Task
from app.db.models.task_batch import TaskBatch
from app.services.batch import BatchService
from app.services.labeling_tasks import LabelingTaskService, is_task_currently_skipped
from app.schemas.task import VideoMetadata
from app.services.video_context import VideoContext
from app.services.video_segment_service import (
    claim_segment,
    ensure_segments,
    reopen_segment,
    submit_segment,
)
from tests.factory import create_membership


async def _seed_batch_with_tasks(
    db_session,
    *,
    owner_id: uuid.UUID,
    annotator_id: uuid.UUID,
    reviewer_id: uuid.UUID | None = None,
    batch_status: str = "active",
    n_tasks: int = 2,
) -> tuple[Project, TaskBatch, list[Task]]:
    suffix = uuid.uuid4().hex[:8]
    project = Project(
        id=uuid.uuid4(),
        display_id=f"P-ISM7-{suffix}",
        name=f"ism7-{suffix}",
        type_label="image-det",
        type_key="image-det",
        owner_id=owner_id,
    )
    db_session.add(project)
    await db_session.flush()
    await create_membership(
        db_session, project_id=project.id, user_id=annotator_id, role="annotator"
    )
    if reviewer_id is not None:
        await create_membership(
            db_session, project_id=project.id, user_id=reviewer_id, role="reviewer"
        )
    batch = TaskBatch(
        id=uuid.uuid4(),
        project_id=project.id,
        display_id=f"BT-ISM7-{suffix}",
        name="ism7-batch",
        status=batch_status,
        annotator_id=annotator_id,
        reviewer_id=reviewer_id,
        total_tasks=n_tasks,
    )
    db_session.add(batch)
    await db_session.flush()
    tasks: list[Task] = []
    for idx in range(n_tasks):
        task = Task(
            id=uuid.uuid4(),
            project_id=project.id,
            batch_id=batch.id,
            display_id=f"T-ISM7-{suffix}-{idx}",
            file_name=f"img-{idx}.jpg",
            file_path=f"/tmp/img-{idx}.jpg",
            file_type="image",
            tags=[],
            status="pending",
            assignee_id=annotator_id,
        )
        db_session.add(task)
        tasks.append(task)
    await db_session.flush()
    return project, batch, tasks


@pytest.mark.asyncio
@pytest.mark.parametrize("initial_status", ["active", "pre_annotated"])
async def test_all_tasks_pending_to_review_auto_transitions_batch_to_reviewing(
    db_session, super_admin, annotator, initial_status
):
    owner, _ = super_admin
    actor, _ = annotator
    _, batch, tasks = await _seed_batch_with_tasks(
        db_session,
        owner_id=owner.id,
        annotator_id=actor.id,
        batch_status=initial_status,
        n_tasks=2,
    )
    labeling = LabelingTaskService(db_session)
    batches = BatchService(db_session)
    now = datetime.now(timezone.utc)

    await labeling.submit_task(tasks[0], actor_id=actor.id, now=now)
    assert tasks[0].submission_kind == "annotated"
    assert not is_task_currently_skipped(tasks[0])

    await labeling.skip_task(tasks[1], actor_id=actor.id, reason="no_target", now=now)
    assert tasks[1].submission_kind == "skipped"
    assert is_task_currently_skipped(tasks[1])

    await batches.check_auto_transitions(batch.id)
    await db_session.refresh(batch)
    assert batch.status == BatchStatus.REVIEWING.value


@pytest.mark.asyncio
async def test_reject_batch_clears_skip_review_and_claim_metadata_and_approve_clears_feedback(
    db_session, super_admin, annotator, reviewer
):
    owner, _ = super_admin
    ann, _ = annotator
    rev, _ = reviewer
    _, batch, tasks = await _seed_batch_with_tasks(
        db_session,
        owner_id=owner.id,
        annotator_id=ann.id,
        reviewer_id=rev.id,
        batch_status="active",
        n_tasks=1,
    )
    task = tasks[0]
    labeling = LabelingTaskService(db_session)
    batches = BatchService(db_session)
    now = datetime.now(timezone.utc)

    await labeling.skip_task(task, actor_id=ann.id, reason="unclear", now=now)
    await labeling.freeze_review_contributor_evidence(
        task, submitter_id=ann.id, contributor_ids=[str(ann.id)]
    )
    await labeling.claim_review(task, reviewer_id=rev.id, claimed_at=now)
    await batches.check_auto_transitions(batch.id)
    await db_session.refresh(batch)
    assert batch.status == BatchStatus.REVIEWING.value

    batch, affected = await batches.reject_batch(
        batch.id, feedback="Needs rework", reviewer_id=rev.id, actor_id=rev.id
    )
    assert affected == 1
    await db_session.refresh(task)
    await db_session.refresh(batch)
    assert batch.status == BatchStatus.REJECTED.value
    assert batch.review_feedback == "Needs rework"
    assert task.status == "pending"
    assert task.submitted_at is None
    assert task.submission_kind is None
    assert task.reviewed_at is None
    assert task.review_outcome is None
    assert task.reviewer_id is None
    assert task.reviewer_claimed_at is None
    assert task.review_round_id is None
    assert task.skip_reason is None
    assert task.skipped_at is None

    await batches.transition(batch.id, BatchStatus.REVIEWING.value, actor_id=owner.id)
    await batches.transition(batch.id, BatchStatus.APPROVED.value, actor_id=rev.id)
    await db_session.refresh(batch)
    assert batch.status == BatchStatus.APPROVED.value
    assert batch.review_feedback is None


@pytest.mark.asyncio
async def test_admin_locked_blocks_batch_transitions_and_reject(
    db_session, super_admin, annotator, reviewer
):
    owner, _ = super_admin
    ann, _ = annotator
    rev, _ = reviewer
    project, batch, _ = await _seed_batch_with_tasks(
        db_session,
        owner_id=owner.id,
        annotator_id=ann.id,
        reviewer_id=rev.id,
        batch_status="reviewing",
        n_tasks=1,
    )
    batches = BatchService(db_session)
    await batches.admin_lock(batch.id, reason="frozen for audit", locked_by=owner.id)

    with pytest.raises(HTTPException) as exc:
        await batches.transition(batch.id, BatchStatus.APPROVED.value, actor_id=rev.id)
    assert exc.value.status_code == 409

    with pytest.raises(HTTPException) as exc_rej:
        await batches.reject_batch(
            batch.id, feedback="blocked", reviewer_id=rev.id, actor_id=rev.id
        )
    assert exc_rej.value.status_code == 409

    bulk_rej = await batches.bulk_reject(
        project.id, [batch.id], feedback="blocked", reviewer_id=rev.id, actor_id=rev.id
    )
    assert bulk_rej["succeeded"] == []
    assert bulk_rej["failed"][0]["reason"] == "batch is admin-locked"


@pytest.mark.asyncio
async def test_video_segment_submit_and_reopen_sync_parent_task_and_counters(
    db_session, super_admin, annotator
):
    owner, _ = super_admin
    ann, _ = annotator
    suffix = uuid.uuid4().hex[:8]
    project = Project(
        id=uuid.uuid4(),
        display_id=f"P-VSEG-{suffix}",
        name=f"vseg-{suffix}",
        type_label="video-det",
        type_key="video-det",
        owner_id=owner.id,
        video_collaboration={"enabled": True, "overlap_frames": 5},
    )
    dataset = Dataset(
        id=uuid.uuid4(),
        display_id=f"DS-VSEG-{suffix}",
        name=f"ds-{suffix}",
        created_by=owner.id,
    )
    db_session.add_all([project, dataset])
    await db_session.flush()
    await create_membership(
        db_session, project_id=project.id, user_id=ann.id, role="annotator"
    )
    item = DatasetItem(
        id=uuid.uuid4(),
        dataset_id=dataset.id,
        file_name="clip.mp4",
        file_path=f"datasets/{dataset.id}/clip.mp4",
        file_type="video",
        metadata_={"frame_count": 100, "fps": 25.0},
    )
    batch = TaskBatch(
        id=uuid.uuid4(),
        project_id=project.id,
        display_id=f"BT-VSEG-{suffix}",
        name="video-batch",
        status="annotating",
        annotator_id=ann.id,
        total_tasks=1,
    )
    db_session.add_all([item, batch])
    await db_session.flush()
    task = Task(
        id=uuid.uuid4(),
        project_id=project.id,
        dataset_item_id=item.id,
        batch_id=batch.id,
        display_id=f"T-VSEG-{suffix}",
        file_name="clip.mp4",
        file_path=item.file_path,
        file_type="video",
        tags=[],
        status="in_progress",
        assignee_id=ann.id,
        reviewer_id=owner.id,
    )
    db_session.add(task)
    await db_session.flush()

    ctx = VideoContext(
        metadata=VideoMetadata(
            frame_count=100,
            fps=25.0,
            width=640,
            height=480,
            duration=4.0,
        ),
        dataset_item_id=item.id,
        source_file_path=item.file_path,
        thumbnail_path=None,
        source_width=640,
        source_height=480,
        task_id=task.id,
        project_id=project.id,
        actor_id=owner.id,
    )
    segments = await ensure_segments(db_session, ctx, task=task)
    assert len(segments) >= 1

    for seg in segments:
        await claim_segment(db_session, ctx, seg.id, owner, privileged=True, task=task)
        await submit_segment(db_session, ctx, seg.id, owner, privileged=True, task=task)

    await db_session.refresh(task)
    await db_session.refresh(batch)
    await db_session.refresh(project)
    assert task.status == "review"
    assert task.submission_kind == "annotated"
    assert batch.review_tasks == 1
    assert batch.status == BatchStatus.REVIEWING.value
    assert project.review_tasks == 1

    await reopen_segment(db_session, ctx, segments[0].id, task=task, actor_id=owner.id)
    await db_session.refresh(task)
    await db_session.refresh(batch)
    await db_session.refresh(project)
    assert task.status == "in_progress"
    assert task.submission_kind is None
    assert batch.review_tasks == 0
    assert project.review_tasks == 0


@pytest.mark.asyncio
async def test_labeling_table_check_constraints_reject_illegal_states(
    db_session, super_admin
):
    owner, _ = super_admin
    suffix = uuid.uuid4().hex[:8]
    project = Project(
        id=uuid.uuid4(),
        display_id=f"P-CHK-{suffix}",
        name=f"chk-{suffix}",
        type_label="image-det",
        type_key="image-det",
        owner_id=owner.id,
    )
    dataset = Dataset(
        id=uuid.uuid4(),
        display_id=f"DS-CHK-{suffix}",
        name=f"ds-chk-{suffix}",
        created_by=owner.id,
    )
    db_session.add_all([project, dataset])
    await db_session.flush()
    item = DatasetItem(
        id=uuid.uuid4(),
        dataset_id=dataset.id,
        file_name="clip.mp4",
        file_path=f"datasets/{dataset.id}/clip.mp4",
        file_type="video",
    )
    db_session.add(item)
    await db_session.flush()

    with pytest.raises(IntegrityError):
        async with db_session.begin_nested():
            await db_session.execute(
                text(
                    "INSERT INTO public.tasks "
                    "(id, project_id, display_id, file_name, file_path, file_type, status, submission_kind) "
                    "VALUES (:id, :pid, :did, 'a.jpg', '/a.jpg', 'image', 'pending', 'annotated')"
                ),
                {"id": uuid.uuid4(), "pid": project.id, "did": f"T-BAD1-{suffix}"},
            )

    with pytest.raises(IntegrityError):
        async with db_session.begin_nested():
            await db_session.execute(
                text(
                    "INSERT INTO public.task_batches "
                    "(id, project_id, display_id, name, status, admin_locked, admin_lock_reason) "
                    "VALUES (:id, :pid, :did, 'bad', 'active', false, 'stale')"
                ),
                {"id": uuid.uuid4(), "pid": project.id, "did": f"BT-BAD-{suffix}"},
            )

    with pytest.raises(IntegrityError):
        async with db_session.begin_nested():
            await db_session.execute(
                text(
                    "INSERT INTO public.video_segments "
                    "(id, dataset_item_id, segment_index, start_frame, end_frame, status, locked_by, lock_expires_at) "
                    "VALUES (:id, :iid, 0, 0, 10, 'completed', :uid, :exp)"
                ),
                {
                    "id": uuid.uuid4(),
                    "iid": item.id,
                    "uid": owner.id,
                    "exp": datetime.now(timezone.utc) + timedelta(minutes=5),
                },
            )
