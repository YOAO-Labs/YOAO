"""覆盖预标队列、批量清理和按项目汇总的管理员端到端测试。"""

from __future__ import annotations
from datetime import datetime, timezone

import uuid

import pytest
from sqlalchemy import select

from tests.factory import create_batch, create_project


@pytest.mark.asyncio
async def test_preannotate_queue_empty(httpx_client, super_admin):
    _, token = super_admin
    res = await httpx_client.get(
        "/api/v1/admin/preannotate-queue",
        headers={"Authorization": f"Bearer {token}"},
    )
    assert res.status_code == 200
    assert res.json() == {
        "items": [],
        "next_cursor": None,
        "has_more": False,
        "total": 0,
    }


@pytest.mark.asyncio
async def test_preannotate_queue_requires_admin(httpx_client, annotator):
    _, token = annotator
    res = await httpx_client.get(
        "/api/v1/admin/preannotate-queue",
        headers={"Authorization": f"Bearer {token}"},
    )
    assert res.status_code == 403


@pytest.mark.asyncio
async def test_preannotate_queue_returns_pre_annotated_batches(
    httpx_client, db_session, super_admin
):
    user, token = super_admin
    proj = await create_project(db_session, owner_id=user.id, name="Q1")

    await create_batch(
        db_session, project_id=proj.id, name="batch-pre", status="pre_annotated"
    )
    await create_batch(
        db_session, project_id=proj.id, name="batch-active", status="active"
    )

    res = await httpx_client.get(
        "/api/v1/admin/preannotate-queue",
        headers={"Authorization": f"Bearer {token}"},
    )
    assert res.status_code == 200
    items = res.json()["items"]
    assert len(items) == 1
    item = items[0]
    assert item["batch_name"] == "batch-pre"
    assert item["batch_status"] == "pre_annotated"
    assert item["project_name"] == "Q1"
    assert item["prediction_count"] == 0
    assert item["failed_count"] == 0
    assert item["can_retry"] is False


@pytest.mark.asyncio
async def test_preannotate_queue_project_filter_and_offset_cover_all_batches(
    httpx_client, db_session, super_admin
):
    user, token = super_admin
    project = await create_project(db_session, owner_id=user.id, name="Paged queue")
    other = await create_project(db_session, owner_id=user.id, name="Other queue")
    expected = set()
    for index in range(53):
        batch = await create_batch(
            db_session,
            project_id=project.id,
            name=f"ready-{index}",
            status="pre_annotated",
        )
        expected.add(str(batch.id))
    await create_batch(db_session, project_id=other.id, status="pre_annotated")
    headers = {"Authorization": f"Bearer {token}"}
    pages = []
    cursor = None
    for page_index in range(2):
        params = {"project_id": str(project.id), "limit": 50}
        if cursor is not None:
            params["cursor"] = cursor
        response = await httpx_client.get(
            "/api/v1/admin/preannotate-queue",
            params=params,
            headers=headers,
        )
        assert response.status_code == 200
        body = response.json()
        assert body["total"] == (53 if page_index == 0 else None)
        assert body["has_more"] is (page_index == 0)
        pages.append(body["items"])
        cursor = body["next_cursor"]
    assert cursor is None
    assert [len(page) for page in pages] == [50, 3]
    assert {item["batch_id"] for page in pages for item in page} == expected
    assert all(item["project_id"] == str(project.id) for page in pages for item in page)
    invalid = await httpx_client.get(
        "/api/v1/admin/preannotate-queue",
        params={"cursor": "not-a-valid-cursor"},
        headers=headers,
    )
    assert invalid.status_code == 422


async def _seed_batch_with_predictions(
    db, project_id, *, status: str = "pre_annotated"
):
    from app.db.models.async_job import AsyncJob
    from app.db.models.ml_backend_registry import ProjectMLBackendPool
    from app.db.models.prediction import Prediction
    from tests.conftest import create_registry_with_pool

    batch = await create_batch(db, project_id=project_id, status=status)
    task = await _create_task(db, project_id=project_id, batch_id=batch.id)
    backend, pool = await create_registry_with_pool(
        db, name="bk", url=f"http://x-{uuid.uuid4().hex[:8]}/", state="disconnected"
    )
    db.add(ProjectMLBackendPool(project_id=project_id, pool_id=pool.id, enabled=True))
    db.add(
        Prediction(
            task_id=task.id,
            project_id=project_id,
            ml_backend_id=backend.id,
            result={"shapes": []},
        )
    )
    db.add(
        AsyncJob(
            kind="batch_predict",
            project_id=project_id,
            status="completed",
            payload={
                "batch_id": str(batch.id),
                "ml_backend_id": str(backend.id),
                "prompt": "x",
                "output_mode": "mask",
                "total_tasks": 1,
            },
            result={"success_count": 1},
            completed_at=datetime.now(timezone.utc),
        )
    )
    await db.flush()
    return batch, backend


async def _create_task(db, *, project_id, batch_id):
    import secrets
    from app.db.models.task import Task

    suffix = secrets.token_hex(3)
    task = Task(
        project_id=project_id,
        batch_id=batch_id,
        display_id=f"T-{suffix}",
        status="pending",
        file_name=f"{suffix}.jpg",
        file_path=f"/{suffix}.jpg",
        file_type="image",
    )
    db.add(task)
    await db.flush()
    return task


@pytest.mark.asyncio
async def test_bulk_clear_predictions_only_resets_to_active(
    httpx_client, db_session, super_admin
):
    user, token = super_admin
    proj = await create_project(db_session, owner_id=user.id, name="bulk-clear-test")
    b1, _ = await _seed_batch_with_predictions(db_session, proj.id)
    b2, _ = await _seed_batch_with_predictions(db_session, proj.id)
    await db_session.commit()

    res = await httpx_client.post(
        "/api/v1/admin/preannotate-queue/bulk-clear",
        json={
            "batch_ids": [str(b1.id), str(b2.id)],
            "mode": "predictions_only",
            "reason": "B-16 bulk clear test",
        },
        headers={"Authorization": f"Bearer {token}"},
    )
    assert res.status_code == 200, res.text
    body = res.json()
    assert len(body["succeeded"]) == 2
    assert body["skipped"] == []
    assert body["failed"] == []

    from app.db.models.task_batch import TaskBatch

    batches = (
        (
            await db_session.execute(
                select(TaskBatch).where(TaskBatch.id.in_([b1.id, b2.id]))
            )
        )
        .scalars()
        .all()
    )
    assert all(b.status == "active" for b in batches)

    from app.db.models.async_job import AsyncJob
    from app.db.models.prediction import Prediction

    preds = (await db_session.execute(select(Prediction))).scalars().all()
    jobs = (
        (
            await db_session.execute(
                select(AsyncJob).where(AsyncJob.kind == "batch_predict")
            )
        )
        .scalars()
        .all()
    )
    assert preds == []
    assert jobs == []


@pytest.mark.asyncio
async def test_bulk_clear_predictions_only_preserves_manual_work(
    httpx_client, db_session, super_admin
):
    from datetime import datetime, timedelta, timezone

    from sqlalchemy import or_

    from app.db.models.annotation import Annotation
    from app.db.models.async_job import AsyncJob
    from app.db.models.audit_log import AuditLog
    from app.db.models.prediction import (
        FailedPrediction,
        Prediction,
        PredictionMeta,
    )
    from app.db.models.task import Task
    from app.db.models.task_batch import TaskBatch
    from app.db.models.task_lock import TaskLock
    from app.services.audit import AuditAction

    user, token = super_admin
    project = await create_project(
        db_session, owner_id=user.id, name="bulk-clear-preservation"
    )
    batch, backend = await _seed_batch_with_predictions(db_session, project.id)
    task = (
        await db_session.execute(select(Task).where(Task.batch_id == batch.id))
    ).scalar_one()
    prediction = (
        await db_session.execute(
            select(Prediction).where(Prediction.task_id == task.id)
        )
    ).scalar_one()
    task.status = "in_progress"
    task.total_predictions = 1
    manual = Annotation(
        id=uuid.uuid4(),
        task_id=task.id,
        project_id=project.id,
        user_id=user.id,
        source="manual",
        class_name="cat",
        geometry={"type": "bbox", "x": 1, "y": 1, "w": 2, "h": 2},
        parent_prediction_id=prediction.id,
        is_active=True,
    )
    failed = FailedPrediction(
        id=uuid.uuid4(),
        task_id=task.id,
        project_id=project.id,
        ml_backend_id=backend.id,
        error_type="TIMEOUT",
        message="boom",
    )
    db_session.add_all(
        [
            manual,
            failed,
            TaskLock(
                task_id=task.id,
                user_id=user.id,
                expire_at=datetime.now(timezone.utc) + timedelta(minutes=5),
            ),
        ]
    )
    await db_session.flush()
    db_session.add_all(
        [
            PredictionMeta(
                id=uuid.uuid4(),
                prediction_id=prediction.id,
                prediction_created_at=prediction.created_at,
            ),
            PredictionMeta(
                id=uuid.uuid4(),
                failed_prediction_id=failed.id,
            ),
        ]
    )
    await db_session.commit()

    response = await httpx_client.post(
        "/api/v1/admin/preannotate-queue/bulk-clear",
        json={
            "batch_ids": [str(batch.id), str(batch.id)],
            "mode": "predictions_only",
            "reason": "Preserve manual task work",
        },
        headers={"Authorization": f"Bearer {token}"},
    )

    assert response.status_code == 200, response.text
    body = response.json()
    assert body["succeeded"] == [str(batch.id), str(batch.id)]
    assert body["skipped"] == []
    assert body["failed"] == []

    await db_session.refresh(task)
    await db_session.refresh(manual)
    stored_batch = await db_session.get(TaskBatch, batch.id)
    stored_lock = (
        await db_session.execute(select(TaskLock).where(TaskLock.task_id == task.id))
    ).scalar_one_or_none()
    assert stored_batch.status == "active"
    assert task.status == "in_progress"
    assert task.total_predictions == 1
    assert stored_lock is not None
    assert manual.source == "manual"
    assert manual.is_active is True
    assert manual.parent_prediction_id is None

    predictions = (
        (
            await db_session.execute(
                select(Prediction).where(Prediction.id == prediction.id)
            )
        )
        .scalars()
        .all()
    )
    failed_predictions = (
        (
            await db_session.execute(
                select(FailedPrediction).where(FailedPrediction.id == failed.id)
            )
        )
        .scalars()
        .all()
    )
    metas = (
        (
            await db_session.execute(
                select(PredictionMeta).where(
                    or_(
                        PredictionMeta.prediction_id == prediction.id,
                        PredictionMeta.failed_prediction_id == failed.id,
                    )
                )
            )
        )
        .scalars()
        .all()
    )
    jobs = (
        (
            await db_session.execute(
                select(AsyncJob).where(
                    AsyncJob.kind == "batch_predict",
                    AsyncJob.payload["batch_id"].astext == str(batch.id),
                )
            )
        )
        .scalars()
        .all()
    )
    assert predictions == []
    assert failed_predictions == []
    assert metas == []
    assert jobs == []

    audit = (
        await db_session.execute(
            select(AuditLog).where(
                AuditLog.action == AuditAction.PREANNOTATE_BULK_CLEAR.value,
                AuditLog.target_id == str(batch.id),
            )
        )
    ).scalar_one()
    assert audit.detail_json["succeeded_ids"] == [str(batch.id), str(batch.id)]
    assert audit.detail_json["cascade"] == {
        "predictions": 1,
        "failed_predictions": 1,
        "prediction_jobs": 1,
    }


@pytest.mark.asyncio
async def test_bulk_clear_skips_other_owners_batches_for_project_admin(
    httpx_client, db_session, super_admin, project_admin
):
    """project_admin 越权清别人项目的 batch → skipped[reason=forbidden]."""
    super_user, _ = super_admin
    pa_user, pa_token = project_admin

    proj = await create_project(db_session, owner_id=super_user.id, name="other-owned")
    b1, _ = await _seed_batch_with_predictions(db_session, proj.id)
    await db_session.commit()

    res = await httpx_client.post(
        "/api/v1/admin/preannotate-queue/bulk-clear",
        json={
            "batch_ids": [str(b1.id)],
            "mode": "predictions_only",
            "reason": "尝试越权清理 - 验证 forbidden",
        },
        headers={"Authorization": f"Bearer {pa_token}"},
    )
    assert res.status_code == 200, res.text
    body = res.json()
    assert body["succeeded"] == []
    assert len(body["skipped"]) == 1
    assert body["skipped"][0]["reason"] == "forbidden"


@pytest.mark.asyncio
async def test_bulk_clear_rechecks_current_project_owner(
    httpx_client, db_session, super_admin, project_admin
):
    from sqlalchemy import update

    from app.db.models.prediction import Prediction
    from app.db.models.project import Project

    owner, token = project_admin
    receiver, _ = super_admin
    project = await create_project(db_session, owner_id=owner.id)
    batch, _ = await _seed_batch_with_predictions(db_session, project.id)
    await db_session.commit()
    prediction_id = (await db_session.execute(select(Prediction.id))).scalar_one()
    batch_id = batch.id
    await db_session.execute(
        update(Project)
        .where(Project.id == project.id)
        .values(owner_id=receiver.id)
        .execution_options(synchronize_session=False)
    )
    await db_session.commit()

    response = await httpx_client.post(
        "/api/v1/admin/preannotate-queue/bulk-clear",
        json={
            "batch_ids": [str(batch_id)],
            "mode": "predictions_only",
            "reason": "Refuse stale project ownership",
        },
        headers={"Authorization": f"Bearer {token}"},
    )

    assert response.status_code == 200, response.text
    assert response.json() == {
        "succeeded": [],
        "skipped": [{"batch_id": str(batch_id), "reason": "forbidden"}],
        "failed": [],
    }
    assert (await db_session.execute(select(Prediction.id))).scalars().all() == [
        prediction_id
    ]


async def test_preannotate_reads_are_scoped_to_project_admin_owner(
    httpx_client, db_session, super_admin, project_admin
):
    super_user, super_token = super_admin
    owner, owner_token = project_admin
    owned = await create_project(
        db_session, owner_id=owner.id, name="owned-preannotate"
    )
    foreign = await create_project(
        db_session, owner_id=super_user.id, name="foreign-preannotate"
    )
    owned_batch, _ = await _seed_batch_with_predictions(
        db_session, owned.id, status="pre_annotated"
    )
    foreign_batch, _ = await _seed_batch_with_predictions(
        db_session, foreign.id, status="pre_annotated"
    )
    await db_session.commit()

    queue = await httpx_client.get(
        "/api/v1/admin/preannotate-queue",
        headers={"Authorization": f"Bearer {owner_token}"},
    )
    assert queue.status_code == 200, queue.text
    assert [item["batch_id"] for item in queue.json()["items"]] == [str(owned_batch.id)]

    summary = await httpx_client.get(
        "/api/v1/admin/preannotate-summary",
        headers={"Authorization": f"Bearer {owner_token}"},
    )
    assert summary.status_code == 200, summary.text
    assert {item["project_id"] for item in summary.json()["items"]} == {str(owned.id)}

    global_summary = await httpx_client.get(
        "/api/v1/admin/preannotate-summary",
        headers={"Authorization": f"Bearer {super_token}"},
    )
    assert global_summary.status_code == 200, global_summary.text
    assert {item["project_id"] for item in global_summary.json()["items"]} >= {
        str(owned.id),
        str(foreign.id),
    }
    assert foreign_batch.id != owned_batch.id


@pytest.mark.asyncio
async def test_preannotate_summary_filters_to_projects_with_ml_backend(
    httpx_client, db_session, super_admin
):
    user, token = super_admin
    p_with_bk = await create_project(db_session, owner_id=user.id, name="with-ml")
    p_without = await create_project(db_session, owner_id=user.id, name="no-ml")
    await _seed_batch_with_predictions(db_session, p_with_bk.id, status="pre_annotated")
    await create_batch(db_session, project_id=p_without.id, status="active")
    await db_session.commit()

    res = await httpx_client.get(
        "/api/v1/admin/preannotate-summary",
        headers={"Authorization": f"Bearer {token}"},
    )
    assert res.status_code == 200, res.text
    items = res.json()["items"]
    names = [it["project_name"] for it in items]
    assert "with-ml" in names
    assert "no-ml" not in names
    item = next(it for it in items if it["project_name"] == "with-ml")
    assert item["ready_batches"] == 1
    assert item["ml_backend_state"] in ("disconnected", "ready", "mismatch")
    assert item["ml_backend_max_concurrency"] is None


@pytest.mark.asyncio
async def test_preannotate_summary_includes_all_modalities_with_data_type(
    httpx_client, db_session, super_admin
):
    """图像和视频项目均可出现，data_type 供前端选择入口。"""
    from app.db.models.ml_backend_registry import ProjectMLBackendPool
    from tests.conftest import create_registry_with_pool

    user, token = super_admin
    p_img = await create_project(db_session, owner_id=user.id, name="img-proj")
    p_video = await create_project(
        db_session, owner_id=user.id, name="video-proj", type_key="video-track"
    )
    p_video.data_type = "video"
    for proj in (p_img, p_video):
        _reg, pool = await create_registry_with_pool(
            db_session, name="bk", url=f"http://x-{uuid.uuid4().hex[:8]}/"
        )
        db_session.add(
            ProjectMLBackendPool(project_id=proj.id, pool_id=pool.id, enabled=True)
        )
    await db_session.commit()

    res = await httpx_client.get(
        "/api/v1/admin/preannotate-summary",
        headers={"Authorization": f"Bearer {token}"},
    )
    assert res.status_code == 200, res.text
    items = res.json()["items"]
    by_name = {it["project_name"]: it for it in items}
    assert "img-proj" in by_name
    assert "video-proj" in by_name
    assert by_name["img-proj"]["data_type"] == "image"
    assert by_name["video-proj"]["data_type"] == "video"


@pytest.mark.asyncio
async def test_preannotate_summary_counts_active_and_unassigned_draft(
    httpx_client, db_session, super_admin
):
    """issue #124 · 卡片「可预标」要与详情页准入同源: active + 未分派人员的 draft.

    已分派人员的 draft 与其它状态不计入; 否则卡片会显示 0 而详情页仍列有草稿。
    """
    from app.db.models.ml_backend_registry import ProjectMLBackendPool
    from tests.conftest import create_registry_with_pool

    user, token = super_admin
    proj = await create_project(db_session, owner_id=user.id, name="eligible-proj")
    _reg, pool = await create_registry_with_pool(
        db_session, name="bk", url=f"http://x-{uuid.uuid4().hex[:8]}/"
    )
    db_session.add(
        ProjectMLBackendPool(project_id=proj.id, pool_id=pool.id, enabled=True)
    )
    await create_batch(db_session, project_id=proj.id, name="act", status="active")
    await create_batch(
        db_session, project_id=proj.id, name="draft-free", status="draft"
    )
    await create_batch(
        db_session, project_id=proj.id, name="draft-free-2", status="draft"
    )
    assigned = await create_batch(
        db_session, project_id=proj.id, name="draft-assigned", status="draft"
    )
    assigned.annotator_id = user.id
    await create_batch(db_session, project_id=proj.id, name="arch", status="archived")
    await db_session.commit()

    res = await httpx_client.get(
        "/api/v1/admin/preannotate-summary",
        headers={"Authorization": f"Bearer {token}"},
    )
    assert res.status_code == 200, res.text
    item = next(
        it for it in res.json()["items"] if it["project_name"] == "eligible-proj"
    )
    assert item["active_batches"] == 3


@pytest.mark.asyncio
async def test_preannotate_summary_keeps_latest_batch_time_and_project_order(
    httpx_client, db_session, super_admin
):
    from datetime import datetime, timezone
    from app.db.models.async_job import AsyncJob
    from app.db.models.ml_backend_registry import ProjectMLBackendPool
    from tests.conftest import create_registry_with_pool

    actor, token = super_admin
    first = await create_project(db_session, owner_id=actor.id, name="Time first")
    second = await create_project(db_session, owner_id=actor.id, name="Time second")
    _, pool = await create_registry_with_pool(
        db_session, name="summary times", url=f"http://summary-{uuid.uuid4().hex}/"
    )
    db_session.add_all(
        [
            ProjectMLBackendPool(project_id=first.id, pool_id=pool.id, enabled=True),
            ProjectMLBackendPool(project_id=second.id, pool_id=pool.id, enabled=True),
        ]
    )
    times = [datetime(2026, 1, day, tzinfo=timezone.utc) for day in [1, 3, 2, 8]]
    for project_id, kind, timestamp in [
        (first.id, "batch_predict", times[0]),
        (first.id, "batch_predict", times[1]),
        (second.id, "batch_predict", times[2]),
        (second.id, "future_kind", times[3]),
    ]:
        db_session.add(
            AsyncJob(
                kind=kind,
                project_id=project_id,
                user_id=actor.id,
                created_at=timestamp,
            )
        )
    await db_session.flush()
    response = await httpx_client.get(
        "/api/v1/admin/preannotate-summary",
        headers={"Authorization": f"Bearer {token}"},
    )
    assert response.status_code == 200, response.text
    rows = [
        r
        for r in response.json()["items"]
        if r["project_id"] in {str(first.id), str(second.id)}
    ]
    assert [r["project_id"] for r in rows] == [str(first.id), str(second.id)]
    assert [
        datetime.fromisoformat(r["last_job_at"].replace("Z", "+00:00")) for r in rows
    ] == [times[1], times[2]]


@pytest.mark.asyncio
async def test_preannotate_remote_backend_rejects_missing_return_path_without_leaking_local_locator(
    db_session, super_admin, tmp_path, monkeypatch
):
    from yoao.contracts.inference.execution import (
        FrozenModelOperation,
        ModelExecutionError,
    )
    from app.config import settings
    from app.services.inference_data_channel import (
        InferenceDataChannelStore,
        TargetAwareModelExecutionPort,
    )
    from tests.conftest import create_registry_with_pool

    monkeypatch.setattr(settings, "ml_backend_storage_host", "")

    actor, _token = super_admin
    project = await create_project(db_session, owner_id=actor.id, name="Remote D0c")
    reg, _pool = await create_registry_with_pool(
        db_session,
        name="remote-no-return",
        url=f"http://10.99.88.{uuid.uuid4().int % 200 + 10}:18101",
    )
    store = InferenceDataChannelStore(tmp_path / "d0c-channels")
    dispatched = False

    class _NeverReachedPort:
        async def execute(self, request, *, before_dispatch=None):
            nonlocal dispatched
            dispatched = True
            raise AssertionError("Remote backend must not receive 127.0.0.1 input")

    port = TargetAwareModelExecutionPort(db_session, _NeverReachedPort(), store=store)
    op = FrozenModelOperation(
        request_id=uuid.uuid4(),
        operation="batch_predict",
        task_inputs=(
            {
                "id": str(uuid.uuid4()),
                "file_path": "http://127.0.0.1:9000/datasets/sample.jpg?Signature=s",
            },
        ),
        context=None,
        project_id=project.id,
        requested_registry_id=reg.id,
        requested_pool_id=None,
        endpoint_registry_id=None,
        required_instance_id=None,
        route_owner="batch:d0c-test:stage:0",
        route_operation="batch_predict",
    )

    with pytest.raises(ModelExecutionError) as exc_info:
        await port.execute(op)
    assert dispatched is False
    assert exc_info.value.failure.code == "remote_input_return_path_unavailable"
    assert "127.0.0.1" in exc_info.value.failure.detail["message"]


@pytest.mark.asyncio
async def test_preannotate_summary_personal_default_disable_drift_and_team_isolation(
    httpx_client, db_session, super_admin, monkeypatch
):
    """Preannotate summary honors personal default, explicit disable, upgrade drift, and team isolation."""
    from sqlalchemy import text

    from app.config import settings
    from app.services.ml_backend import MLBackendService
    from tests.conftest import create_registry_with_pool

    actor, token = super_admin
    headers = {"Authorization": f"Bearer {token}"}

    proj_old_img = await create_project(
        db_session, owner_id=actor.id, name="d2c-old-img"
    )
    proj_pc = await create_project(
        db_session,
        owner_id=actor.id,
        name="d2c-pc",
        type_key="point_cloud_3d_bbox",
    )
    proj_pc.data_type = "point_cloud"

    reg, pool = await create_registry_with_pool(
        db_session,
        name="d2c-img-bk",
        url=f"http://127.0.0.1:{29400 + (uuid.uuid4().int % 400)}",
        enabled_pool=True,
        health_meta={
            "capabilities": {
                "models": [
                    {
                        "id": "yolo11s",
                        "task": "detect",
                        "supported_inputs": ["full_image"],
                    }
                ]
            }
        },
    )

    proj_new_img = await create_project(
        db_session, owner_id=actor.id, name="d2c-new-img"
    )
    await db_session.flush()

    monkeypatch.setattr(settings, "yoao_edition", "personal")
    monkeypatch.setattr(settings, "yoao_runtime", "desktop")
    binding_count = await db_session.scalar(
        text(
            "SELECT count(*) FROM public.project_ml_backend_pool "
            "WHERE pool_id = :pool_id"
        ),
        {"pool_id": pool.id},
    )
    assert binding_count == 0

    personal_headers = {**headers, "Host": "127.0.0.1"}
    res_personal = await httpx_client.get(
        "/api/v1/admin/preannotate-summary", headers=personal_headers
    )
    assert res_personal.status_code == 200, res_personal.text
    personal_ids = {it["project_id"] for it in res_personal.json()["items"]}
    assert str(proj_old_img.id) in personal_ids
    assert str(proj_new_img.id) in personal_ids
    assert str(proj_pc.id) not in personal_ids

    ml_svc = MLBackendService(db_session)
    await ml_svc.set_pool_enabled(proj_new_img.id, pool.id, False)
    res_disabled = await httpx_client.get(
        "/api/v1/admin/preannotate-summary", headers=personal_headers
    )
    assert res_disabled.status_code == 200
    disabled_ids = {it["project_id"] for it in res_disabled.json()["items"]}
    assert str(proj_old_img.id) in disabled_ids
    assert str(proj_new_img.id) not in disabled_ids

    monkeypatch.setattr(settings, "yoao_edition", "team")
    await ml_svc.set_pool_enabled(proj_old_img.id, pool.id, True)
    res_team = await httpx_client.get(
        "/api/v1/admin/preannotate-summary", headers=personal_headers
    )
    assert res_team.status_code == 200
    team_ids = {it["project_id"] for it in res_team.json()["items"]}
    assert str(proj_old_img.id) in team_ids
    assert str(proj_new_img.id) not in team_ids

    await db_session.execute(
        text(
            "UPDATE public.ml_backend_registry "
            "SET health_meta = CAST(:hm AS jsonb) WHERE id = :rid"
        ),
        {
            "rid": reg.id,
            "hm": '{"capabilities":{"models":[{"id":"lidar3d","task":"3d_detect","supported_inputs":["point_cloud"]}]}}',
        },
    )
    await db_session.flush()
    res_team_drift = await httpx_client.get(
        "/api/v1/admin/preannotate-summary", headers=personal_headers
    )
    assert res_team_drift.status_code == 200
    assert str(proj_old_img.id) not in {
        it["project_id"] for it in res_team_drift.json()["items"]
    }

    monkeypatch.setattr(settings, "yoao_edition", "personal")
    res_personal_drift = await httpx_client.get(
        "/api/v1/admin/preannotate-summary", headers=personal_headers
    )
    assert res_personal_drift.status_code == 200
    personal_drift_ids = {it["project_id"] for it in res_personal_drift.json()["items"]}
    assert str(proj_old_img.id) not in personal_drift_ids
    assert str(proj_pc.id) in personal_drift_ids
