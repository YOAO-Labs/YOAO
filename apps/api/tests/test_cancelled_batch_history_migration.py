"""Upgrade committed cancellation history without rewriting legacy or frame results."""

import asyncio
import json
import uuid
from datetime import datetime, timezone

import pytest
from alembic import command
from alembic.config import Config
from sqlalchemy import select, text
from sqlalchemy.ext.asyncio import async_sessionmaker

from app.application.preannotation_results import (
    BatchResultExecution,
    restore_write_scope,
)
from app.application.prediction_retry import _recorded_failed_ids
from app.db.models.async_job import AsyncJob
from app.db.models.prediction import PredictionMeta
from app.services import jobs_lifecycle_data as jobs
from app.services.labeling_prediction_contract import ApplyPredictionResultRequest
from app.services.prediction import PredictionService
from tests.batch_result_fixtures import (
    _assert_ok,
    _bundle_digest,
    _native,
    _request_body,
    _start_member,
    _world,
)
from tests.factory import create_user
from tests.managed_image_inference_fixtures import _migrated_database


async def _migrate(engine, action, revision):
    config = Config("alembic.ini")
    config.set_main_option(
        "sqlalchemy.url",
        engine.url.render_as_string(hide_password=False).replace("%", "%%"),
    )
    await asyncio.to_thread(action, config, revision)
    async with engine.connect() as db:
        assert (
            await db.scalar(text("SELECT version_num FROM alembic_version")) == revision
        )


async def _installed_routines(engine):
    async with engine.connect() as db:
        return (
            await db.execute(
                text("""
                SELECT pg_get_functiondef('yoao_jobs_v1.release_batch_result_execution(jsonb)'::regprocedure),
                       ARRAY(SELECT tgname FROM pg_trigger
                             WHERE tgrelid='public.async_jobs'::regclass AND NOT tgisinternal
                             ORDER BY tgname),
                       ARRAY(SELECT p.oid::regprocedure::text
                             FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
                             WHERE n.nspname IN ('yoao_jobs_v1', 'yoao_assets_v1')
                               AND p.proname LIKE '%batch_result%'
                             ORDER BY p.oid::regprocedure::text)
            """)
            )
        ).one()


async def _finish_old_batch(db, lease, detail):
    _assert_ok(
        await _native(
            db,
            "yoao_jobs_v1",
            "finish_batch_result_execution",
            lease
            | {
                "status": "cancelled",
                "error_code": None,
                "result_extra": {
                    "site_detail": {"kind": detail},
                    "total_cost": "0.0000",
                    "pipeline_stages": [],
                },
            },
        )
    )


async def _other_cancelled_results(db, actor):
    controls = {}
    project, _, valid_id, _, valid_lease, _ = await _world(db, actor)
    _assert_ok(
        await _native(
            db,
            "yoao_jobs_v1",
            "skip_batch_result_member",
            valid_lease
            | {
                "ordinal": 1,
                "reason": "already_predicted",
            },
        )
    )
    await _finish_old_batch(db, valid_lease, "retained")
    controls[valid_id] = (
        await jobs.get_job(db, valid_id, populate_existing=True)
    ).result
    for payload, result in (
        (
            {"execution_unit": "frame"},
            {"execution_unit": "frame", "frames_done": 1, "boxes": 2},
        ),
        ({"total_tasks": 7}, {}),
    ):
        control = AsyncJob(
            id=uuid.uuid4(),
            kind="batch_predict",
            project_id=project.id,
            user_id=actor.id,
            status="cancelled",
            completed_at=datetime.now(timezone.utc),
            payload=payload,
            result=result,
        )
        db.add(control)
        controls[control.id] = result

    _, _, extension_id, _, _, _ = await _world(db, actor)
    await jobs.mark_cancelled(
        db,
        extension_id,
        result={
            "site_detail": {"labels": ["keep"]},
            "total_cost": "9.2500",
            "failed_prediction_ids": [str(uuid.uuid4())],
            "pipeline_stages": [{"stage": 7, "candidates": 1}],
        },
    )

    (
        interrupted_project,
        remaining,
        incomplete_id,
        scope,
        incomplete_lease,
        writes,
    ) = await _world(db, actor, member_count=2)
    await _start_member(db, incomplete_lease, 1)
    raw_body = _request_body(
        task_id=remaining[0].id,
        project_id=interrupted_project.id,
        write_scope=writes[0],
        result=[],
    )
    digest, _ = _bundle_digest(
        str(incomplete_id),
        1,
        scope["request_digest"],
        "raw",
        [json.dumps(raw_body, sort_keys=True, separators=(",", ":")).encode()],
    )
    _assert_ok(
        await _native(
            db,
            "yoao_labeling_v1",
            "begin_batch_result",
            incomplete_lease
            | {
                "ordinal": 1,
                "task_id": str(remaining[0].id),
                "stage": "raw",
                "result_count": 1,
                "bundle_digest": digest,
                "context": {},
                "restart_incomplete": False,
            },
        )
    )
    await jobs.request_cancel(db, incomplete_id)
    await db.flush()
    await _finish_old_batch(db, incomplete_lease, "interrupted")
    incomplete = await jobs.get_job(db, incomplete_id, populate_existing=True)
    assert incomplete.result.keys() >= controls[valid_id].keys()
    assert incomplete.result["skipped_count"] == 0
    return extension_id, incomplete_id, controls


async def _legacy_history(sessions, actor):
    async with sessions.begin() as db:
        project, tasks, job_id, scope, lease, write_scopes = await _world(
            db, actor, member_count=4
        )
        job = await jobs.get_job(db, job_id, populate_existing=True)
        await jobs.update_payload(db, job.id, {"batch_id": None})
        _assert_ok(
            await _native(db, "yoao_jobs_v1", "release_batch_result_execution", lease)
        )

    execution = BatchResultExecution(
        None,
        sessions,
        execution_id=str(job_id),
        scope={
            key: uuid.UUID(value) if key.endswith("_id") else value
            for key, value in scope.items()
        },
    )
    await execution.claim()
    try:
        await execution.call("start_batch_result_member", ordinal=1)
        request = ApplyPredictionResultRequest(
            task_id=tasks[0].id,
            project_id=project.id,
            ml_backend_id=None,
            result=[{"type": "choices", "value": {"choices": ["accepted"]}}],
            write_scope=restore_write_scope(write_scopes[0]),
            token_meta={"total_cost": 0.375},
        )
        context = {
            "total_cost": "0.375",
            "pipeline_stages": {"2": {"candidates": 1}},
            "gpu_arbiter_failures": [],
        }
        for stage in ("raw", "prepared"):
            await execution.capture(1, (request,), stage=stage, context=context)
        result, prepared = await execution.load(1, stage="prepared")
        async with sessions.begin() as db:
            predictions = await PredictionService(db).apply_prediction_result_bundle(
                prepared
            )
            identity = {
                "ordinal": 1,
                "result_id": result.result_id,
                "prepared_digest": result.prepared_digest,
            }
            await execution.call("lock_batch_result_write", db=db, **identity)
            applied = await execution.call(
                "finish_batch_result_write", db=db, **identity
            )
            assert applied.result.receipt_count == 1
            prediction_id = predictions[0].id
        second = await execution.call("start_batch_result_member", ordinal=2)
        async with sessions.begin() as db:
            failure = await PredictionService(db).create_failed(
                task_id=tasks[1].id,
                project_id=project.id,
                ml_backend_id=None,
                error_type="inference_failure",
                message="Test backend rejected the item",
                failure_id=second.member.failure_id,
            )
            await execution.call(
                "finish_batch_result_failure",
                db=db,
                ordinal=2,
                failed_prediction_id=failure.id,
                error_code="inference_failure",
                context={
                    "total_cost": "0",
                    "pipeline_stages": {},
                    "gpu_arbiter_failures": [],
                },
            )
        await execution.call(
            "skip_batch_result_member", ordinal=3, reason="already_predicted"
        )
        async with sessions.begin() as db:
            await jobs.request_cancel(db, job_id)
            await jobs.mark_cancelled(db, job_id)
    finally:
        await execution.close()
    return job_id, scope, failure.id, prediction_id


async def _snapshot(sessions, job_id):
    async with sessions() as db:
        job = await jobs.get_job(db, job_id)
        ledger = (
            await db.execute(
                text(
                    "SELECT state, next_ordinal, success_count, failed_count, skipped_count, total_cost "
                    "FROM public.batch_result_executions WHERE job_id=:id"
                ),
                {"id": job_id},
            )
        ).one()
        members = list(
            await db.scalars(
                text(
                    "SELECT state FROM public.batch_result_members WHERE job_id=:id ORDER BY ordinal"
                ),
                {"id": job_id},
            )
        )
        return job.result, job.completed_at, tuple(ledger), members


@pytest.mark.asyncio
async def test_cancelled_batch_history_survives_upgrade_and_downgrade(test_db_url):
    async with _migrated_database(test_db_url, "bo0541", template="template0") as (
        _,
        engine,
        _,
    ):
        original_routines = await _installed_routines(engine)
        sessions = async_sessionmaker(engine, expire_on_commit=False)
        async with sessions.begin() as db:
            actor = await create_user(
                db, "super_admin", "history@example.test", "History"
            )
            extension_id, incomplete_id, controls = await _other_cancelled_results(
                db, actor
            )
        job_id, scope, failure_id, prediction_id = await _legacy_history(
            sessions, actor
        )
        before = await _snapshot(sessions, job_id)
        assert before[0] == {}
        assert before[2][:5] == ("cancelled", 4, 1, 1, 1)
        assert before[3] == ["applied", "failed", "skipped", "planned"]
        await _migrate(engine, command.upgrade, "bo0542")
        repaired = await _snapshot(sessions, job_id)
        result, completed_at, ledger, members = repaired
        assert completed_at == before[1]
        assert ledger[:5] == ("cancelled", 5, 1, 1, 2)
        assert members == ["applied", "failed", "skipped", "skipped"]
        assert result["success_count"] == 1 and result["failed_count"] == 1
        assert result["skipped_count"] == 2 and result["total_cost"] == "0.3750"
        assert result["failed_prediction_ids"] == [str(failure_id)]
        assert result["failed_prediction_ids_truncated"] is False
        assert result["batch_result_scope"] == scope
        assert result["pipeline_stages"] == [{"stage": 2, "candidates": 1}]
        assert result["gpu_arbiter_failures"] == []
        assert result["duration_ms"] >= 0
        async with sessions() as db:
            job = await jobs.get_job(db, job_id)
            assert await _recorded_failed_ids(db, job) == [failure_id]
            assert (
                await db.scalar(
                    select(PredictionMeta.total_cost).where(
                        PredictionMeta.prediction_id == prediction_id
                    )
                )
                == 0.375
            )
            previously_incomplete = (await jobs.get_job(db, incomplete_id)).result
            assert previously_incomplete["skipped_count"] == 2
            assert previously_incomplete["site_detail"] == {"kind": "interrupted"}
            extension = (await jobs.get_job(db, extension_id)).result
            assert extension["site_detail"] == {"labels": ["keep"]}
            assert extension["skipped_count"] == 1
            assert extension["total_cost"] == "0.0000"
            assert extension["failed_prediction_ids"] == []
            assert extension["pipeline_stages"] == []
            for control_id, original in controls.items():
                assert (await jobs.get_job(db, control_id)).result == original
        await _migrate(engine, command.upgrade, "bo0542")
        assert await _snapshot(sessions, job_id) == repaired
        await _migrate(engine, command.downgrade, "bo0541")
        assert await _installed_routines(engine) == original_routines
        assert await _snapshot(sessions, job_id) == repaired
        await _migrate(engine, command.upgrade, "bo0542")
        assert await _snapshot(sessions, job_id) == repaired
