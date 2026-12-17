from __future__ import annotations
from datetime import datetime, timezone

from types import SimpleNamespace
import uuid

import pytest
from sqlalchemy import delete
from sqlalchemy import select

from app.db.models.async_job import AsyncJob
from app.db.models.notification import Notification
from app.db.models.project_member import ProjectMember
from app.services.notification import NotificationService
from tests.factory import create_membership, create_project


@pytest.mark.asyncio
async def test_delivery_scope_reader_flushes_pending_and_dirty_jobs_by_default(
    db_session, annotator
):
    user, _ = annotator
    service = NotificationService(db_session)

    pending_id = uuid.uuid4()
    pending = AsyncJob(
        id=pending_id,
        kind="dataset_import",
        user_id=user.id,
        status="completed",
        payload={},
        result={},
        completed_at=datetime.now(timezone.utc),
    )
    db_session.add(pending)
    row = SimpleNamespace(
        target_type="async_job", target_id=pending_id, payload={}, user_id=user.id
    )

    assert await service._resolve_delivery_scopes([row]) == [(False, None, False)]
    assert pending not in db_session.new

    dirty = AsyncJob(
        id=uuid.uuid4(),
        kind="dataset_import",
        user_id=user.id,
        status="completed",
        payload={},
        result={},
        completed_at=datetime.now(timezone.utc),
    )
    db_session.add(dirty)
    await db_session.flush()
    dirty_id = dirty.id
    dirty.kind = "batch_predict"
    dirty_row = SimpleNamespace(
        target_type="async_job", target_id=dirty_id, payload={}, user_id=user.id
    )

    assert await service._resolve_delivery_scopes([dirty_row]) == [(True, None, False)]
    assert dirty.kind == "batch_predict"
    assert dirty not in db_session.dirty


@pytest.mark.asyncio
async def test_delivery_scope_reader_observes_database_only_under_no_autoflush(
    db_session, annotator
):
    user, _ = annotator
    service = NotificationService(db_session)

    pending_id = uuid.uuid4()
    pending = AsyncJob(
        id=pending_id,
        kind="dataset_import",
        user_id=user.id,
        status="completed",
        payload={},
        result={},
        completed_at=datetime.now(timezone.utc),
    )
    db_session.add(pending)
    row = SimpleNamespace(
        target_type="async_job", target_id=pending_id, payload={}, user_id=user.id
    )

    with db_session.no_autoflush:
        assert await service._resolve_delivery_scopes([row]) == [(True, None, False)]
    assert pending in db_session.new
    await db_session.flush()

    dirty = AsyncJob(
        id=uuid.uuid4(),
        kind="dataset_import",
        user_id=user.id,
        status="completed",
        payload={},
        result={},
        completed_at=datetime.now(timezone.utc),
    )
    db_session.add(dirty)
    await db_session.flush()
    dirty_id = dirty.id
    dirty.kind = "batch_predict"
    dirty_row = SimpleNamespace(
        target_type="async_job", target_id=dirty_id, payload={}, user_id=user.id
    )

    with db_session.no_autoflush:
        assert await service._resolve_delivery_scopes([dirty_row]) == [
            (False, None, False)
        ]
    assert dirty in db_session.dirty


@pytest.mark.asyncio
async def test_delivery_scope_autoflush_remains_inside_callers_rollback(
    db_session, annotator
):
    user, _ = annotator
    job_id = uuid.uuid4()
    db_session.add(
        AsyncJob(
            id=job_id,
            kind="dataset_import",
            user_id=user.id,
            status="completed",
            payload={},
            result={},
            completed_at=datetime.now(timezone.utc),
        )
    )
    row = SimpleNamespace(
        target_type="async_job", target_id=job_id, payload={}, user_id=user.id
    )

    assert await NotificationService(db_session)._resolve_delivery_scopes([row]) == [
        (False, None, False)
    ]
    await db_session.rollback()

    assert (
        await db_session.scalar(select(AsyncJob.id).where(AsyncJob.id == job_id))
        is None
    )


@pytest.mark.asyncio
async def test_inbox_fails_closed_for_missing_and_unknown_job_kinds(
    db_session, annotator
):
    user, _ = annotator
    global_job = AsyncJob(
        id=uuid.uuid4(),
        kind="dataset_import",
        user_id=user.id,
        status="completed",
        payload={},
        result={},
        completed_at=datetime.now(timezone.utc),
    )
    unknown_job = AsyncJob(
        id=uuid.uuid4(),
        kind="future_unrecognized_job_kind",
        user_id=user.id,
        status="completed",
        payload={},
        result={},
        completed_at=datetime.now(timezone.utc),
    )
    missing_job_id = uuid.uuid4()
    notifications = [
        Notification(
            user_id=user.id,
            type="job.completed",
            target_type="async_job",
            target_id=job_id,
            payload={"project_id": str(uuid.uuid4())},
        )
        for job_id in (global_job.id, unknown_job.id, missing_job_id)
    ]
    db_session.add_all([global_job, unknown_job, *notifications])
    await db_session.flush()

    service = NotificationService(db_session)
    inbox = await service.list_for_user(user.id)

    assert inbox.total == inbox.unread == 1
    assert [row.target_id for row in inbox.items] == [global_job.id]
    assert await service.notification_deliverable(notifications[0].id, user.id)
    assert not await service.notification_deliverable(notifications[1].id, user.id)
    assert not await service.notification_deliverable(notifications[2].id, user.id)


@pytest.mark.asyncio
async def test_delivery_rechecks_current_project_membership(
    db_session, super_admin, annotator
):
    owner, _ = super_admin
    user, _ = annotator
    project = await create_project(
        db_session, owner_id=owner.id, name="Notification scope membership"
    )
    membership = await create_membership(
        db_session,
        project_id=project.id,
        user_id=user.id,
        role="reviewer",
        assigned_by=owner.id,
    )
    job = AsyncJob(
        id=uuid.uuid4(),
        kind="batch_predict",
        project_id=project.id,
        user_id=user.id,
        status="completed",
        payload={},
        result={},
        completed_at=datetime.now(timezone.utc),
    )
    notice = Notification(
        user_id=user.id,
        type="job.completed",
        target_type="async_job",
        target_id=job.id,
        payload={},
    )
    db_session.add_all([job, notice])
    await db_session.flush()

    service = NotificationService(db_session)
    assert await service.notification_deliverable(notice.id, user.id)

    await db_session.execute(
        delete(ProjectMember).where(ProjectMember.id == membership.id)
    )
    assert not await service.notification_deliverable(notice.id, user.id)


@pytest.mark.asyncio
async def test_frame_preannotate_settle_completed_emits_notification_with_summary_counts(
    db_session, super_admin, annotator
):
    from app.workers.frame_preannotate import _settle_frame_receipts

    owner, _ = super_admin
    user, _ = annotator
    project = await create_project(
        db_session, owner_id=owner.id, name="Frame preannotate terminal notice"
    )
    await create_membership(
        db_session,
        project_id=project.id,
        user_id=user.id,
        role="annotator",
        assigned_by=owner.id,
    )
    job = AsyncJob(
        id=uuid.uuid4(),
        kind="batch_predict",
        project_id=project.id,
        user_id=user.id,
        status="running",
        started_at=datetime.now(timezone.utc),
        payload={"ml_backend_name": "Detector-v1", "execution_unit": "frame"},
        result={
            "frame_dispatch": {
                "segment_ids": ["seg-1", "seg-2"],
                "total_frames": 8,
            }
        },
    )
    db_session.add(job)
    await db_session.flush()

    receipts = {
        "seg-1": {
            "task_id": str(uuid.uuid4()),
            "frames_done": 3,
            "boxes": 7,
            "failed": 1,
            "skipped": 0,
            "failed_prediction_ids": ["fp-1"],
        },
        "seg-2": {
            "task_id": str(uuid.uuid4()),
            "frames_done": 2,
            "boxes": 5,
            "failed": 0,
            "skipped": 2,
            "failed_prediction_ids": [],
        },
    }
    status = await _settle_frame_receipts(
        db_session,
        job,
        ["seg-1", "seg-2"],
        receipts,
        done=8,
        total=8,
    )
    await db_session.flush()

    assert status == "completed"
    assert job.status == "completed"
    assert job.result["frames_done"] == 5
    assert job.result["boxes"] == 12
    assert job.result["failed"] == 1
    assert job.result["frame_failed_count"] == 1
    assert job.result["skipped"] == 2
    assert job.result["success_count"] == 5
    assert job.result["failed_count"] == 1
    assert job.result["skipped_count"] == 2
    assert job.result["execution_unit"] == "frame"

    notice = await db_session.scalar(
        select(Notification).where(
            Notification.user_id == user.id,
            Notification.target_type == "async_job",
            Notification.target_id == job.id,
        )
    )
    assert notice is not None
    assert notice.type == "job.completed"
    assert notice.payload["kind"] == "batch_predict"
    assert notice.payload["project_id"] == str(project.id)
    assert notice.payload["ml_backend_name"] == "Detector-v1"
    assert notice.payload["success_count"] == 5
    assert notice.payload["failed_count"] == 1
    assert notice.payload["skipped_count"] == 2


@pytest.mark.asyncio
async def test_new_terminal_notify_kinds_emit_terminal_notifications_and_reconcile(
    db_session, super_admin, annotator
):
    from app.application.job_terminal import apply_signal_terminal
    from app.db.models.async_job import AsyncJobKind
    from app.services.async_job_notify import TERMINAL_NOTIFY_KINDS, notify_job_terminal

    assert {kind.value for kind in AsyncJobKind} - {"export"} == set(
        TERMINAL_NOTIFY_KINDS
    )

    owner, _ = super_admin
    user, _ = annotator
    project = await create_project(
        db_session, owner_id=owner.id, name="New terminal notify kinds"
    )
    await create_membership(
        db_session,
        project_id=project.id,
        user_id=user.id,
        role="reviewer",
        assigned_by=owner.id,
    )

    preview_id = str(uuid.uuid4())
    run_id = str(uuid.uuid4())
    dataset_id = str(uuid.uuid4())
    jobs_to_create = [
        AsyncJob(
            id=uuid.uuid4(),
            kind="create_tasks",
            project_id=project.id,
            user_id=user.id,
            status="completed",
            payload={"dataset_id": dataset_id},
            result={"created_tasks": 42, "total": 50},
            completed_at=datetime.now(timezone.utc),
        ),
        AsyncJob(
            id=uuid.uuid4(),
            kind="media_backfill",
            project_id=None,
            user_id=user.id,
            status="completed",
            payload={"dataset_id": dataset_id, "purpose": "thumbnail"},
            result={"dataset_id": dataset_id, "purpose": "thumbnail"},
            completed_at=datetime.now(timezone.utc),
        ),
        AsyncJob(
            id=uuid.uuid4(),
            kind="training_preview",
            project_id=project.id,
            user_id=user.id,
            status="completed",
            payload={"preview_id": preview_id, "dataset_id": dataset_id},
            result={"preview_id": preview_id},
            completed_at=datetime.now(timezone.utc),
        ),
        AsyncJob(
            id=uuid.uuid4(),
            kind="video_track_quality",
            project_id=project.id,
            user_id=user.id,
            status="completed",
            payload={"task_id": str(uuid.uuid4())},
            result={"run_id": run_id, "status": "completed"},
            completed_at=datetime.now(timezone.utc),
        ),
    ]
    db_session.add_all(jobs_to_create)
    await db_session.flush()

    for job in jobs_to_create:
        await notify_job_terminal(db_session, job_id=job.id)
        await notify_job_terminal(db_session, job_id=job.id)

    crashed_vtq = AsyncJob(
        id=uuid.uuid4(),
        kind="video_track_quality",
        project_id=project.id,
        user_id=user.id,
        status="running",
        started_at=datetime.now(timezone.utc),
        payload={"task_id": str(uuid.uuid4())},
        result={},
    )
    db_session.add(crashed_vtq)
    await db_session.flush()
    assert await apply_signal_terminal(
        db_session, crashed_vtq, cancelled=False, error="worker_lost"
    )

    service = NotificationService(db_session)
    inbox = await service.list_for_user(user.id)
    by_target = {row.target_id: row for row in inbox.items}

    assert inbox.total == inbox.unread == 5
    assert by_target[jobs_to_create[0].id].payload["created_tasks"] == 42
    assert by_target[jobs_to_create[0].id].payload["total"] == 50
    assert by_target[jobs_to_create[1].id].payload["purpose"] == "thumbnail"
    assert by_target[jobs_to_create[2].id].payload["preview_id"] == preview_id
    assert by_target[jobs_to_create[3].id].payload["run_id"] == run_id
    assert by_target[crashed_vtq.id].type == "job.failed"
    assert by_target[crashed_vtq.id].payload["error_message"] == "worker_lost"


@pytest.mark.asyncio
async def test_projectless_user_owned_job_notifications_visible_only_to_owner(
    db_session, super_admin, annotator, reviewer
):
    from app.services.async_job_notify import notify_job_terminal

    admin, _ = super_admin
    user, _ = annotator
    other_user, _ = reviewer

    projectless_user_kinds = (
        "dataset_scan",
        "dataset_registration",
        "dataset_quality",
        "dataset_quality_review",
        "media_backfill",
        "storage_usage",
        "video_asset_retry",
        "managed_original_verification",
        "managed_original_reclaim",
        "managed_reference_reconciliation",
    )
    created_jobs = [
        AsyncJob(
            id=uuid.uuid4(),
            kind=kind,
            project_id=None,
            user_id=user.id,
            status="completed",
            payload={},
            result={},
            completed_at=datetime.now(timezone.utc),
        )
        for kind in projectless_user_kinds
    ]
    private_non_admin_job = AsyncJob(
        id=uuid.uuid4(),
        kind="storage_migration_inventory",
        project_id=None,
        user_id=user.id,
        status="completed",
        payload={},
        result={},
        completed_at=datetime.now(timezone.utc),
    )
    private_admin_job = AsyncJob(
        id=uuid.uuid4(),
        kind="storage_migration_copy",
        project_id=None,
        user_id=admin.id,
        status="completed",
        payload={},
        result={},
        completed_at=datetime.now(timezone.utc),
    )
    db_session.add_all([*created_jobs, private_non_admin_job, private_admin_job])
    await db_session.flush()

    for job in (*created_jobs, private_non_admin_job, private_admin_job):
        await notify_job_terminal(db_session, job_id=job.id)

    service = NotificationService(db_session)
    user_inbox = await service.list_for_user(user.id)
    assert user_inbox.total == user_inbox.unread == len(projectless_user_kinds)
    assert {row.target_id for row in user_inbox.items} == {
        job.id for job in created_jobs
    }
    for row in user_inbox.items:
        assert await service.notification_deliverable(row.id, user.id)
        assert not await service.notification_deliverable(row.id, other_user.id)
        assert not await service.notification_deliverable(row.id, admin.id)

    other_inbox = await service.list_for_user(other_user.id)
    assert other_inbox.total == other_inbox.unread == 0

    admin_inbox_with_migration = await service.list_for_user(
        admin.id, include_migration_inventory=True
    )
    assert [row.target_id for row in admin_inbox_with_migration.items] == [
        private_admin_job.id
    ]
    admin_inbox_without_migration = await service.list_for_user(
        admin.id, include_migration_inventory=False
    )
    assert admin_inbox_without_migration.items == []


@pytest.mark.asyncio
async def test_purged_async_jobs_retain_authorized_notifications_and_enforce_revocation(
    db_session, super_admin, annotator
):
    from sqlalchemy import update
    from app.db.models.project import Project
    from app.services.async_job_notify import notify_job_terminal

    owner, _ = super_admin
    user, _ = annotator
    owner_id = owner.id
    user_id = user.id
    allowed_project = await create_project(
        db_session, owner_id=owner_id, name="Purged job allowed project"
    )
    denied_project = await create_project(
        db_session, owner_id=owner_id, name="Purged job denied project"
    )
    allowed_project_id = allowed_project.id
    denied_project_id = denied_project.id
    membership = await create_membership(
        db_session,
        project_id=allowed_project_id,
        user_id=user_id,
        role="reviewer",
        assigned_by=owner_id,
    )
    membership_id = membership.id

    predict_job = AsyncJob(
        id=uuid.uuid4(),
        kind="batch_predict",
        project_id=allowed_project_id,
        user_id=user_id,
        status="completed",
        payload={},
        result={"success_count": 4, "failed_count": 0},
        completed_at=datetime.now(timezone.utc),
    )
    export_job = AsyncJob(
        id=uuid.uuid4(),
        kind="export",
        project_id=allowed_project_id,
        user_id=user_id,
        status="completed",
        payload={"format": "yolo-det"},
        result={"file_count": 4},
        completed_at=datetime.now(timezone.utc),
    )
    denied_job = AsyncJob(
        id=uuid.uuid4(),
        kind="create_tasks",
        project_id=denied_project_id,
        user_id=user_id,
        status="failed",
        error_message="denied",
        payload={},
        result={},
        completed_at=datetime.now(timezone.utc),
    )
    scan_job = AsyncJob(
        id=uuid.uuid4(),
        kind="dataset_scan",
        project_id=None,
        user_id=user_id,
        status="completed",
        payload={},
        result={"processed_count": 10, "complete": True},
        completed_at=datetime.now(timezone.utc),
    )
    admin_job = AsyncJob(
        id=uuid.uuid4(),
        kind="batch_predict",
        project_id=allowed_project_id,
        user_id=owner_id,
        status="completed",
        payload={},
        result={},
        completed_at=datetime.now(timezone.utc),
    )
    predict_job_id = predict_job.id
    export_job_id = export_job.id
    denied_job_id = denied_job.id
    scan_job_id = scan_job.id
    admin_job_id = admin_job.id
    all_jobs = [predict_job, export_job, denied_job, scan_job, admin_job]
    db_session.add_all(all_jobs)
    await db_session.flush()

    for job_id in (predict_job_id, denied_job_id, scan_job_id, admin_job_id):
        await notify_job_terminal(db_session, job_id=job_id)

    service = NotificationService(db_session)
    export_notice = await service.notify(
        user_id=user_id,
        type="export.ready",
        target_type="export",
        target_id=export_job_id,
        payload={"project_id": str(allowed_project_id), "format": "yolo-det"},
        project_id=allowed_project_id,
    )
    assert export_notice is not None
    export_notice_id = export_notice.id
    await db_session.flush()

    purged_ids = [
        predict_job_id,
        export_job_id,
        denied_job_id,
        scan_job_id,
        admin_job_id,
    ]
    await db_session.execute(delete(AsyncJob).where(AsyncJob.id.in_(purged_ids)))
    db_session.expire_all()

    inbox = await service.list_for_user(user_id)
    assert inbox.total == inbox.unread == 3
    assert {row.target_id for row in inbox.items} == {
        predict_job_id,
        export_job_id,
        scan_job_id,
    }
    assert await service.unread_count(user_id) == 3

    by_target = {row.target_id: row.id for row in inbox.items}
    assert await service.notification_deliverable(by_target[predict_job_id], user_id)
    assert await service.notification_deliverable(by_target[export_job_id], user_id)
    assert await service.notification_deliverable(by_target[scan_job_id], user_id)

    denied_notice_id = await db_session.scalar(
        select(Notification.id).where(
            Notification.user_id == user_id,
            Notification.target_id == denied_job_id,
        )
    )
    assert denied_notice_id is not None
    assert not await service.notification_deliverable(denied_notice_id, user_id)

    await db_session.execute(
        update(ProjectMember)
        .where(ProjectMember.id == membership_id)
        .values(role="annotator")
    )
    db_session.expire_all()
    downgraded_inbox = await service.list_for_user(user_id)
    assert {row.target_id for row in downgraded_inbox.items} == {
        predict_job_id,
        scan_job_id,
    }
    assert not await service.notification_deliverable(export_notice_id, user_id)

    await db_session.execute(
        delete(ProjectMember).where(ProjectMember.id == membership_id)
    )
    db_session.expire_all()
    revoked_inbox = await service.list_for_user(user_id)
    assert [row.target_id for row in revoked_inbox.items] == [scan_job_id]
    assert not await service.notification_deliverable(
        by_target[predict_job_id], user_id
    )

    scan_notice_id = revoked_inbox.items[0].id
    assert await service.mark_read(user_id, scan_notice_id)
    assert await service.unread_count(user_id) == 0
    assert await service.delete_for_user(user_id, scan_notice_id)
    assert (await service.list_for_user(user_id)).items == []

    assert len((await service.list_for_user(owner_id)).items) == 1
    await db_session.execute(delete(Project).where(Project.id == allowed_project_id))
    db_session.expire_all()
    assert (await service.list_for_user(owner_id)).items == []
