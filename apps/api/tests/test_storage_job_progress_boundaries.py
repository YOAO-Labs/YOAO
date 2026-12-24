"""Independent transactions fence concurrent observations and retained schema."""

import asyncio
import copy
from pathlib import Path
import uuid

import pytest
from sqlalchemy import delete, text
from sqlalchemy.ext.asyncio import async_sessionmaker

from app.db.models.async_job import AsyncJob
from app.services import storage_job_progress as progress
from tests.grant_script import apply_grant_script, isolated_login
from tests.test_storage_job_progress import observe, public_job, running

ROOT = Path(__file__).resolve().parents[3]


async def test_independent_concurrent_transactions_increment_under_job_lock(
    test_engine,
):
    maker = async_sessionmaker(test_engine, expire_on_commit=False)
    async with maker() as db:
        job = await running(db)
        job_id, task_id = job.id, job.celery_task_id
        await db.commit()

    async def callback(marker):
        async with maker() as db:
            current = await db.get(AsyncJob, job_id)
            changed = await observe(db, current, marker=marker)
            await db.commit()
            return changed

    try:
        assert await asyncio.gather(callback("a"), callback("b")) == [True, True]
        async with maker() as db:
            current = await db.get(AsyncJob, job_id)
            assert current.progress_observation["sequence"] == 2
            assert current.progress_observation["execution_id"] == str(
                progress.execution_id(job_id, task_id)
            )
    finally:
        async with maker() as db:
            await db.execute(delete(AsyncJob).where(AsyncJob.id == job_id))
            await db.commit()


async def test_new_task_does_not_inherit_or_accept_previous_execution(db_session):
    job = await running(db_session)
    old_task = job.celery_task_id
    assert await observe(db_session, job, sequence=10)
    old = copy.deepcopy(job.progress_observation)
    job.celery_task_id = str(uuid.uuid4())
    await db_session.flush()
    assert progress.public(
        job.id,
        job.kind,
        job.celery_task_id,
        job.last_progress_at,
        old,
        observed_at=job.last_progress_at,
    ) == (None, None)
    assert not await observe(
        db_session, job, task_id=old_task, marker="late", sequence=11
    )
    assert await observe(db_session, job, marker="new-task", sequence=1)
    assert job.progress_observation["sequence"] == 1
    assert job.progress_observation["execution_id"] != old["execution_id"]


def test_other_job_cannot_reuse_even_same_task_observation():
    job = public_job()
    assert not progress.valid(
        job.progress_observation, uuid.uuid4(), job.kind, job.celery_task_id
    )


async def test_restricted_api_records_progress_without_private_relation_rights(
    grant_engine,
):
    maker = async_sessionmaker(grant_engine, expire_on_commit=False)
    job_id = None
    async with (
        isolated_login(grant_engine, "progress_api") as (role, _password),
        isolated_login(grant_engine, "progress_gc") as (cleanup_role, _gc_password),
    ):
        applied = await apply_grant_script(
            grant_engine.url,
            ROOT / "infra/docker/pg-lan-production-grants.sql",
            {"application_role": role, "asset_cleanup_role": cleanup_role},
        )
        assert applied.returncode == 0, applied.stderr
        try:
            async with maker() as db:
                job = await running(db)
                job_id, task_id = job.id, job.celery_task_id
                await db.commit()

            async with maker() as db:
                grants = (
                    await db.execute(
                        text(
                            "SELECT pg_catalog.has_function_privilege("
                            ":role, "
                            "'yoao_jobs_v1.read_job_progress_for_update(uuid,text,text)'"
                            "::regprocedure, 'EXECUTE'), "
                            "pg_catalog.has_function_privilege("
                            ":role, "
                            "'yoao_jobs_v1.record_job_progress(uuid,text,text,"
                            "timestamp with time zone,jsonb)'::regprocedure, 'EXECUTE')"
                        ),
                        {"role": role},
                    )
                ).one()
                assert grants == (True, True)

                await db.execute(
                    text(f'REVOKE SELECT, UPDATE ON public.async_jobs FROM "{role}"')
                )
                await db.execute(text(f'SET LOCAL ROLE "{role}"'))
                try:
                    rights = (
                        await db.execute(
                            text(
                                "SELECT pg_catalog.has_any_column_privilege(current_user, "
                                "'public.async_jobs', 'SELECT'), "
                                "pg_catalog.has_any_column_privilege(current_user, "
                                "'public.async_jobs', 'UPDATE')"
                            )
                        )
                    ).one()
                    assert rights == (False, False)
                    assert await progress.record(
                        db,
                        job,
                        task_id=task_id,
                        stage="enumerating",
                        unit="pages",
                        completed=3,
                        marker="restricted-page",
                        sequence=1,
                    )
                finally:
                    await db.execute(text("RESET ROLE"))

                last_at, observation = (
                    await db.execute(
                        text(
                            "SELECT last_progress_at, progress_observation "
                            "FROM yoao_jobs_v1.read_job_progress("
                            "CAST(:job_id AS pg_catalog.uuid))"
                        ),
                        {"job_id": job_id},
                    )
                ).one()
                assert last_at is not None
                assert observation["completed"] == 3 and observation["sequence"] == 1
        finally:
            if job_id is not None:
                async with maker() as db:
                    await db.execute(delete(AsyncJob).where(AsyncJob.id == job_id))
                    await db.commit()


@pytest.mark.parametrize(
    ("signature", "returns_set"),
    [
        ("yoao_jobs_v1.read_job_progress_for_update(uuid,text,text)", True),
        (
            "yoao_jobs_v1.record_job_progress(uuid,text,text,"
            "timestamp with time zone,jsonb)",
            False,
        ),
    ],
)
async def test_progress_owner_functions_keep_fixed_definer_and_signature(
    db_session, signature, returns_set
):
    metadata = (
        (
            await db_session.execute(
                text(
                    "SELECT p.prosecdef AS security_definer, "
                    "p.provolatile::text AS volatility, "
                    "p.proconfig AS settings, "
                    "p.proretset AS returns_set, "
                    "EXISTS (SELECT 1 FROM pg_catalog.aclexplode("
                    "COALESCE(p.proacl, pg_catalog.acldefault('f', p.proowner))) acl "
                    "WHERE acl.grantee = 0 AND acl.privilege_type = 'EXECUTE') "
                    "AS public_execute "
                    "FROM pg_catalog.pg_proc AS p "
                    "WHERE p.oid = pg_catalog.to_regprocedure("
                    "CAST(:signature AS pg_catalog.text))"
                ),
                {"signature": signature},
            )
        )
        .mappings()
        .one()
    )
    assert metadata["security_definer"] is True
    assert metadata["volatility"] == "v"
    assert metadata["settings"] == ["search_path=pg_catalog, pg_temp"]
    assert metadata["returns_set"] is returns_set
    assert metadata["public_execute"] is False
