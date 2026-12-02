"""Phase 3 ISM-19 & ISM-20 backend boundary state-machine regression tests."""

from __future__ import annotations

from datetime import datetime, timedelta, timezone
from types import SimpleNamespace
from unittest.mock import AsyncMock
import uuid

import pytest
from fastapi import HTTPException
from sqlalchemy import text
from sqlalchemy.exc import IntegrityError
from sqlalchemy.ext.asyncio import AsyncSession

from app.application.annotation_comment import AnnotationCommentWorkflow
from app.assembly.modules.learning import MANIFEST as LEARNING_MANIFEST
from app.db.models.active_learning import ActiveLearningCandidate, ActiveLearningRound
from app.db.models.annotation import Annotation
from app.db.models.annotation_comment import AnnotationComment
from app.db.models.ml_backend_registry import MLBackendRegistry
from app.db.models.sample_evaluation import SampleEvaluationRun
from app.db.models.trained_model import ModelDeployment, TrainedModelVersion
from app.db.models.training_dataset import TrainingDatasetVersion
from app.db.models.training_run import TrainingAttempt, TrainingRun
from app.schemas.annotation_comment import (
    AnnotationCommentCreate,
    AnnotationCommentUpdate,
)
from app.schemas.bug_report import BugReportCreate, BugReportUpdate
from app.services import (
    evaluation_data,
    jobs_lifecycle_data as jobs,
    sample_evaluations as eval_service,
    training_datasets as ds_service,
)
from app.services.audit_origin_contract import AuditOriginContext
from app.services.bug_report import BugReportService
from app.services.feedback import (
    FeedbackService,
    annotation_comment_mirror_feedback_id,
    bug_report_mirror_feedback_id,
)
from tests.factory import create_project, create_task


def _bearer(token: str) -> dict[str, str]:
    return {"Authorization": f"Bearer {token}"}


async def _seed_model_and_deployment(db: AsyncSession, project, owner):
    now = datetime.now(timezone.utc)
    ds = TrainingDatasetVersion(
        project_id=project.id,
        creator_id=owner.id,
        request_id=uuid.uuid4(),
        request_digest=uuid.uuid4().hex * 2,
        snapshot_digest=uuid.uuid4().hex * 2,
        name=f"seed-ds-{uuid.uuid4().hex[:6]}",
        snapshot={"classes": ["car"], "samples": [], "task": "detect"},
        status="ready",
        manifest={"samples": []},
        package_key=f"projects/{project.id}/datasets/{uuid.uuid4()}/dataset.zip",
        package_sha256="a" * 64,
        size_bytes=512,
        completed_at=now,
    )
    db.add(ds)
    await db.flush()
    run = TrainingRun(
        id=uuid.uuid4(),
        project_id=project.id,
        creator_id=owner.id,
        dataset_id=ds.id,
        request_id=uuid.uuid4(),
        request_digest=uuid.uuid4().hex * 2,
        name="Seed Run",
        status="succeeded",
        config={"framework": "ultralytics", "classes": ["car"]},
        config_digest="e" * 64,
        authorization={},
        metrics={},
        completed_at=now,
    )
    db.add(run)
    await db.flush()
    attempt = TrainingAttempt(
        id=uuid.uuid4(),
        run_id=run.id,
        ordinal=1,
        status="succeeded",
        artifacts={},
        completed_at=now,
    )
    db.add(attempt)
    await db.flush()
    model = TrainedModelVersion(
        id=uuid.uuid4(),
        project_id=project.id,
        run_id=run.id,
        attempt_id=attempt.id,
        creator_id=owner.id,
        request_id=uuid.uuid4(),
        request_digest=uuid.uuid4().hex * 2,
        name="Seed Model",
        framework="ultralytics",
        framework_version="8.4.177",
        artifact={"key": "weights/best.pt", "sha256": "b" * 64, "size_bytes": 1024},
        classes=["car"],
        bindings=[],
        binding_digest="2" * 64,
        provenance={},
    )
    db.add(model)
    registry = MLBackendRegistry(
        id=uuid.uuid4(),
        name=f"seed-backend-{uuid.uuid4().hex[:6]}",
        url=f"http://127.0.0.1:9{uuid.uuid4().int % 900 + 100}",
        source="manual",
        state="connected",
        auth_token="a" * 40,
        last_checked_at=now,
        health_meta={"capabilities": {}, "compute": {"effective_device": "cpu"}},
    )
    db.add(registry)
    await db.flush()
    deployment = ModelDeployment(
        id=uuid.uuid4(),
        model_version_id=model.id,
        registry_id=registry.id,
        status="ready",
        receipt={"ok": True},
        trial={"ok": True},
        last_ready_receipt={"ok": True},
        last_ready_trial={"ok": True},
    )
    db.add(deployment)
    await db.flush()
    return model, deployment


def test_learning_manifest_registers_training_dataset_dispatch_recovery_beat() -> None:
    by_name = {spec.name: spec for spec in LEARNING_MANIFEST.beat_schedules}
    assert "recover-pending-training-datasets" in by_name
    assert (
        by_name["recover-pending-training-datasets"].task
        == "app.workers.training_dataset.recover_pending_datasets"
    )


@pytest.mark.asyncio
async def test_training_dataset_ready_requires_package_artifacts(
    db_session: AsyncSession, super_admin
) -> None:
    owner, _ = super_admin
    project = await create_project(db_session, owner_id=owner.id, type_key="image-det")
    await db_session.flush()

    bad = TrainingDatasetVersion(
        project_id=project.id,
        creator_id=owner.id,
        request_id=uuid.uuid4(),
        request_digest="a" * 64,
        name="Incomplete ready",
        status="ready",
        snapshot={"classes": [], "samples": [], "task": "detect"},
        snapshot_digest="b" * 64,
        package_key=None,
        package_sha256=None,
        size_bytes=None,
    )
    with pytest.raises(IntegrityError):
        async with db_session.begin_nested():
            db_session.add(bad)
            await db_session.flush()

    good = TrainingDatasetVersion(
        project_id=project.id,
        creator_id=owner.id,
        request_id=uuid.uuid4(),
        request_digest="c" * 64,
        name="Complete ready",
        status="ready",
        snapshot={"classes": [], "samples": [], "task": "detect"},
        snapshot_digest="d" * 64,
        package_key=f"projects/{project.id}/datasets/test/dataset.zip",
        package_sha256="e" * 64,
        size_bytes=1024,
        completed_at=datetime.now(timezone.utc),
    )
    db_session.add(good)
    await db_session.flush()
    assert good.status == "ready"


@pytest.mark.asyncio
async def test_active_learning_candidate_disposition_requires_succeeded_and_decision(
    db_session: AsyncSession, super_admin
) -> None:
    owner, _ = super_admin
    project = await create_project(db_session, owner_id=owner.id, type_key="image-det")
    task = await create_task(db_session, project_id=project.id)
    model, deployment = await _seed_model_and_deployment(db_session, project, owner)
    round_row = ActiveLearningRound(
        project_id=project.id,
        creator_id=owner.id,
        model_version_id=model.id,
        deployment_id=deployment.id,
        request_id=uuid.uuid4(),
        request_digest="a" * 64,
        name="AL round",
        status="queued",
        spec={},
        spec_digest="b" * 64,
    )
    db_session.add(round_row)
    await db_session.flush()

    with pytest.raises(IntegrityError):
        async with db_session.begin_nested():
            db_session.add(
                ActiveLearningCandidate(
                    round_id=round_row.id,
                    ordinal=0,
                    task_id=task.id,
                    request_id=uuid.uuid4(),
                    status="pending",
                    disposition="accepted",
                    decision_id=uuid.uuid4(),
                )
            )
            await db_session.flush()

    with pytest.raises(IntegrityError):
        async with db_session.begin_nested():
            db_session.add(
                ActiveLearningCandidate(
                    round_id=round_row.id,
                    ordinal=1,
                    task_id=task.id,
                    request_id=uuid.uuid4(),
                    status="succeeded",
                    disposition="rejected",
                    decision_id=None,
                )
            )
            await db_session.flush()

    valid = ActiveLearningCandidate(
        round_id=round_row.id,
        ordinal=2,
        task_id=task.id,
        request_id=uuid.uuid4(),
        status="succeeded",
        disposition="accepted",
        decision_id=uuid.uuid4(),
    )
    db_session.add(valid)
    await db_session.flush()
    assert valid.disposition == "accepted"


@pytest.mark.asyncio
async def test_sample_evaluation_lost_deletion_deadlock_blocked_and_retry_no_double_fail(
    db_session: AsyncSession, super_admin, monkeypatch
) -> None:
    owner, _ = super_admin
    project = await create_project(db_session, owner_id=owner.id, type_key="image-det")
    model, deployment = await _seed_model_and_deployment(db_session, project, owner)
    dataset = TrainingDatasetVersion(
        project_id=project.id,
        creator_id=owner.id,
        request_id=uuid.uuid4(),
        request_digest="1" * 64,
        name="Eval dataset",
        status="ready",
        snapshot={"classes": [], "samples": [], "task": "detect"},
        snapshot_digest="2" * 64,
        package_key=f"projects/{project.id}/datasets/eval/dataset.zip",
        package_sha256="3" * 64,
        size_bytes=256,
        completed_at=datetime.now(timezone.utc),
    )
    db_session.add(dataset)
    await db_session.flush()

    with pytest.raises(IntegrityError):
        async with db_session.begin_nested():
            db_session.add(
                SampleEvaluationRun(
                    project_id=project.id,
                    creator_id=owner.id,
                    dataset_id=dataset.id,
                    model_version_id=model.id,
                    deployment_id=deployment.id,
                    request_id=uuid.uuid4(),
                    request_digest="4" * 64,
                    name="Deadlocked lost run",
                    status="lost",
                    spec={},
                    spec_digest="5" * 64,
                    deletion_requested_at=datetime.now(timezone.utc),
                )
            )
            await db_session.flush()

    run = SampleEvaluationRun(
        project_id=project.id,
        creator_id=owner.id,
        dataset_id=dataset.id,
        model_version_id=model.id,
        deployment_id=deployment.id,
        request_id=uuid.uuid4(),
        request_digest="6" * 64,
        name="Recoverable lost run",
        status="lost",
        spec={"expires_at": int(datetime.now(timezone.utc).timestamp()) + 3600},
        spec_digest="7" * 64,
    )
    db_session.add(run)
    await db_session.flush()
    assert not await evaluation_data.request_deletion(
        db_session, run, at=datetime.now(timezone.utc)
    )

    run.status = "cancelled"
    run.completed_at = datetime.now(timezone.utc)
    await db_session.flush()
    assert await evaluation_data.request_deletion(
        db_session, run, at=datetime.now(timezone.utc)
    )

    prev_job = await jobs.create_job(
        db_session,
        kind="sample_evaluation",
        user_id=owner.id,
        project_id=project.id,
        payload={"evaluation_id": str(run.id)},
    )
    await jobs.mark_failed(db_session, prev_job.id, error="first lost reason")
    await db_session.flush()

    prev_attempt = SimpleNamespace(
        id=uuid.uuid4(), status="lost", async_job_id=prev_job.id
    )
    mark_failed_spy = AsyncMock(wraps=jobs.mark_failed)
    monkeypatch.setattr(eval_service.jobs, "mark_failed", mark_failed_spy)
    monkeypatch.setattr(
        eval_service.data, "get_attempt", AsyncMock(return_value=prev_attempt)
    )
    monkeypatch.setattr(eval_service, "new_attempt", AsyncMock(return_value=None))
    monkeypatch.setattr(eval_service, "load_run", AsyncMock(return_value=run))

    await eval_service.retry_run(db_session, run)
    assert mark_failed_spy.await_count == 0
    reloaded = await jobs.get_job(db_session, prev_job.id, populate_existing=True)
    assert reloaded is not None
    assert reloaded.error_message == "first lost reason"


@pytest.mark.asyncio
async def test_recover_stalled_training_dataset_dispatches_after_bind_crash(
    db_session: AsyncSession, super_admin
) -> None:
    owner, _ = super_admin
    project = await create_project(db_session, owner_id=owner.id, type_key="image-det")
    version = TrainingDatasetVersion(
        project_id=project.id,
        creator_id=owner.id,
        request_id=uuid.uuid4(),
        request_digest="a" * 64,
        name="Stranded pending build",
        status="pending",
        snapshot={"classes": [], "samples": [], "task": "detect"},
        snapshot_digest="b" * 64,
    )
    db_session.add(version)
    await db_session.flush()

    job = await jobs.create_job(
        db_session,
        kind="training_dataset",
        user_id=owner.id,
        project_id=project.id,
        payload={
            "training_dataset_id": str(version.id),
            "dispatch_state": "dispatching",
            "dispatch_requested_at": (
                datetime.now(timezone.utc) - timedelta(minutes=5)
            ).isoformat(),
        },
    )
    jobs.bind_execution_id(job, "crashed-before-celery-send")
    version.async_job_id = job.id
    await db_session.commit()

    dispatched: list[tuple] = []

    async def fake_dispatch(version_id, job_id, attempt_id, *, execution_id):
        dispatched.append((version_id, job_id, attempt_id, execution_id))

    dispatcher = SimpleNamespace(dispatch_dataset=fake_dispatch)
    recovered = await ds_service.recover_stalled_dispatches(
        db_session, dispatcher=dispatcher, stale_after=timedelta(seconds=30)
    )
    assert recovered == 1
    assert len(dispatched) == 1
    assert dispatched[0][0] == version.id
    assert dispatched[0][3] != "crashed-before-celery-send"

    refreshed_job = await jobs.get_job(db_session, job.id, populate_existing=True)
    assert refreshed_job is not None
    assert refreshed_job.celery_task_id == dispatched[0][3]
    assert (refreshed_job.payload or {}).get("dispatch_state") == "dispatched"

    assert (
        await ds_service.recover_stalled_dispatches(
            db_session, dispatcher=dispatcher, stale_after=timedelta(seconds=30)
        )
        == 0
    )


@pytest.mark.asyncio
async def test_bug_report_duplicate_guard_reopen_clears_terminal_fields_and_mirror_sync(
    db_session: AsyncSession, super_admin, annotator
) -> None:
    admin, _ = super_admin
    reporter, _ = annotator
    project = await create_project(db_session, owner_id=admin.id, type_key="image-det")
    task = await create_task(db_session, project_id=project.id)
    await db_session.flush()

    svc = BugReportService(db_session)
    fb_svc = FeedbackService(db_session)

    other = await svc.create(
        reporter.id,
        BugReportCreate(
            project_id=project.id,
            task_id=task.id,
            title="Primary bug",
            description="root bug",
            severity="medium",
        ),
        route="/workbench",
    )
    report = await svc.create(
        reporter.id,
        BugReportCreate(
            project_id=project.id,
            task_id=task.id,
            title="Duplicate bug",
            description="dup desc",
            severity="high",
        ),
        route="/workbench",
    )
    mirror_id = bug_report_mirror_feedback_id(report.id)
    mirror = await fb_svc.get(mirror_id, populate_existing=True)
    assert mirror is not None and mirror.status == "open" and mirror.is_active is True

    with pytest.raises(HTTPException) as missing_dup:
        await svc.update(report.id, admin.id, BugReportUpdate(status="duplicate"))
    assert missing_dup.value.status_code == 422

    with pytest.raises(HTTPException) as self_dup:
        await svc.update(
            report.id,
            admin.id,
            BugReportUpdate(status="duplicate", duplicate_of_id=report.id),
        )
    assert self_dup.value.status_code == 422

    with pytest.raises(IntegrityError):
        async with db_session.begin_nested():
            await db_session.execute(
                text(
                    "UPDATE public.bug_reports SET status = 'duplicate', duplicate_of_id = NULL WHERE id = :id"
                ),
                {"id": report.id},
            )

    dup_out, _ = await svc.update(
        report.id,
        admin.id,
        BugReportUpdate(
            status="duplicate",
            duplicate_of_id=other.id,
            resolution="duplicate of primary",
            fixed_in_version="1.2.3",
        ),
    )
    assert dup_out.status == "duplicate"
    assert dup_out.duplicate_of_id == other.id
    mirror = await fb_svc.get(mirror_id, populate_existing=True)
    assert mirror is not None and mirror.status == "wont_fix"

    reopened_admin, _ = await svc.update(
        report.id, admin.id, BugReportUpdate(status="in_progress")
    )
    assert reopened_admin.status == "in_progress"
    assert reopened_admin.fixed_at is None
    assert reopened_admin.fixed_in_version is None
    assert reopened_admin.resolution is None
    assert reopened_admin.duplicate_of_id is None
    mirror = await fb_svc.get(mirror_id, populate_existing=True)
    assert mirror is not None and mirror.status == "open"

    fixed_out, _ = await svc.update(
        report.id,
        admin.id,
        BugReportUpdate(
            status="fixed",
            fixed_in_version="2.0.0",
            resolution="patched",
        ),
    )
    assert fixed_out.status == "fixed" and fixed_out.fixed_at is not None
    mirror = await fb_svc.get(mirror_id, populate_existing=True)
    assert mirror is not None and mirror.status == "resolved"

    _, was_reopened, ctx = await svc.add_comment(
        report.id, reporter.id, "still reproducible"
    )
    assert was_reopened is True and ctx.status == "triaged"
    detail = await svc.get_with_comments(report.id, reporter.id)
    assert detail.status == "triaged"
    assert detail.fixed_at is None
    assert detail.fixed_in_version is None
    assert detail.resolution is None
    assert detail.duplicate_of_id is None
    mirror = await fb_svc.get(mirror_id, populate_existing=True)
    assert mirror is not None and mirror.status == "open"

    counts_before = await fb_svc.status_counts(project_id=project.id, task_id=task.id)
    assert counts_before["open"] == 2
    await svc.delete(report.id, admin.id)
    mirror = await fb_svc.get(mirror_id, populate_existing=True)
    assert mirror is not None and mirror.is_active is False
    counts_after = await fb_svc.status_counts(project_id=project.id, task_id=task.id)
    assert counts_after["open"] == 1


@pytest.mark.asyncio
async def test_bug_reopen_redis_quota_not_consumed_when_commit_fails(
    httpx_client, db_session: AsyncSession, annotator, monkeypatch
) -> None:
    from app.api.v1 import bug_reports as bug_reports_api
    from tests.test_bug_reports import _seed_bug

    reporter, token = annotator
    report = await _seed_bug(db_session, reporter.id, status="fixed")
    await db_session.commit()

    store: dict[str, int] = {}
    incr_calls: list[str] = []

    class _FakeRedis:
        async def get(self, key: str):
            val = store.get(key)
            return str(val) if val is not None else None

        async def incr(self, key: str) -> int:
            incr_calls.append(key)
            store[key] = store.get(key, 0) + 1
            return store[key]

        async def expire(self, key: str, ttl: int) -> bool:
            return True

        async def aclose(self, **_kwargs) -> None:
            return None

    monkeypatch.setattr(bug_reports_api, "_get_bug_reopen_redis", lambda: _FakeRedis())

    async def boom(*_args, **_kwargs):
        raise HTTPException(status_code=503, detail="simulated db write error")

    monkeypatch.setattr(BugReportService, "add_comment", boom)
    failed = await httpx_client.post(
        f"/api/v1/bug_reports/{report.id}/comments",
        json={"body": "should not burn quota"},
        headers=_bearer(token),
    )
    assert failed.status_code == 503
    assert incr_calls == []
    assert store == {}

    monkeypatch.undo()
    monkeypatch.setattr(bug_reports_api, "_get_bug_reopen_redis", lambda: _FakeRedis())
    rkey = f"bug:reopen:{reporter.id}:{report.id}:day"
    store[rkey] = 5
    limited = await httpx_client.post(
        f"/api/v1/bug_reports/{report.id}/comments",
        json={"body": "over daily limit"},
        headers=_bearer(token),
    )
    assert limited.status_code == 429
    assert incr_calls == []
    assert store[rkey] == 5

    store[rkey] = 4
    ok = await httpx_client.post(
        f"/api/v1/bug_reports/{report.id}/comments",
        json={"body": "fifth reopen"},
        headers=_bearer(token),
    )
    assert ok.status_code == 201
    assert len(incr_calls) == 1
    assert store[rkey] == 5


@pytest.mark.asyncio
async def test_annotation_comment_check_and_feedback_mirror_sync(
    db_session: AsyncSession, super_admin
) -> None:
    admin, _ = super_admin
    project = await create_project(db_session, owner_id=admin.id, type_key="image-det")
    task = await create_task(db_session, project_id=project.id)
    annotation = Annotation(
        task_id=task.id,
        project_id=project.id,
        user_id=admin.id,
        annotation_type="bbox",
        class_name="car",
        geometry={"x": 0.1, "y": 0.1, "width": 0.2, "height": 0.2},
    )
    db_session.add(annotation)
    await db_session.commit()

    with pytest.raises(IntegrityError):
        async with db_session.begin_nested():
            db_session.add(
                AnnotationComment(
                    annotation_id=annotation.id,
                    project_id=project.id,
                    author_id=admin.id,
                    body="illegal inactive resolved",
                    is_active=False,
                    is_resolved=True,
                )
            )
            await db_session.flush()

    workflow = AnnotationCommentWorkflow(db_session)
    fb_svc = FeedbackService(db_session)
    origin = AuditOriginContext(method="POST", path="/test", ip="127.0.0.1")

    comment, _ = await workflow.create(
        annotation.id,
        admin.id,
        AnnotationCommentCreate(body="initial comment"),
        origin=origin,
    )
    mirror_id = annotation_comment_mirror_feedback_id(comment.id)
    mirror = await fb_svc.get(mirror_id, populate_existing=True)
    assert mirror is not None and mirror.status == "open" and mirror.is_active is True

    updated = await workflow.update(
        comment.id,
        admin.id,
        AnnotationCommentUpdate(body="edited comment", is_resolved=True),
    )
    assert updated.is_resolved is True
    mirror = await fb_svc.get(mirror_id, populate_existing=True)
    assert mirror is not None
    assert mirror.status == "resolved"
    assert mirror.body == "edited comment"
    assert (await fb_svc.status_counts(project_id=project.id, task_id=task.id))[
        "open"
    ] == 0

    await workflow.delete(comment.id, admin.id, origin=origin)
    raw = await db_session.get(AnnotationComment, comment.id, populate_existing=True)
    assert raw is not None
    assert raw.is_active is False
    assert raw.is_resolved is False
    mirror = await fb_svc.get(mirror_id, populate_existing=True)
    assert mirror is not None and mirror.is_active is False
    counts = await fb_svc.status_counts(project_id=project.id, task_id=task.id)
    assert counts == {"open": 0, "resolved": 0, "wont_fix": 0}
