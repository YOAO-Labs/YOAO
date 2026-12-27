"""Run explicitly on a private native broker and disposable PostgreSQL only."""

from __future__ import annotations

import asyncio
import json
import os
import time
from uuid import uuid4

import pytest
from celery.signals import task_postrun
from redis import Redis
from sqlalchemy import text

from app.workers.create_tasks import run_create_tasks
from tests.native_task_pool import RECOVERY_VISIBILITY_SECONDS, _marker, _until, _worker
from tests.test_task_creation_durability import (
    _ACCEPT,
    _CREATE_JOB,
    _PREPARE,
    _cleanup,
    _database_facts,
    _seed,
    _success,
)


@task_postrun.connect
def _after_commit(sender, task_id, state, **kwargs):
    if sender.name != run_create_tasks.name or state != "SUCCESS":
        return
    if sender.request.delivery_info.get("redelivered"):
        with _marker(task_id).open("a") as log:
            print(os.getpid(), file=log)
    if _marker("hold-ack").exists():
        _until(lambda: not _marker("hold-ack").exists(), "ACK not released", timeout=90)


async def _await_expiry(broker, queue, task_id):
    assert not broker.llen(queue)
    (delivery,) = broker.hgetall("unacked").items()
    tag, payload = delivery
    assert json.loads(payload)[0]["headers"]["id"] == task_id
    assert broker.zcard("unacked_index") == 1
    reserved = broker.zscore("unacked_index", tag)
    await asyncio.sleep(max(0, reserved + RECOVERY_VISIBILITY_SECONDS - time.time()))


async def _snapshot(engine, fixture, job_id):
    async with engine.connect() as db:
        params = {"id": job_id, "project": fixture["project_id"]}
        job = (
            await db.execute(
                text(
                    "SELECT status, celery_task_id, completed_at, result "
                    "FROM async_jobs WHERE id = :id"
                ),
                params,
            )
        ).one()
        tasks = (
            await db.execute(
                text(
                    "SELECT dataset_item_id, id FROM tasks WHERE project_id = :project"
                ),
                params,
            )
        ).all()
        notices = (
            await db.execute(
                text(
                    "SELECT n.id, n.type, o.operation_id FROM notifications n "
                    "LEFT JOIN notification_delivery_outbox o ON o.notification_id = n.id "
                    "WHERE n.target_id = :id"
                ),
                params,
            )
        ).all()
    assert len(tasks) == len(dict(tasks))
    return job, dict(tasks), notices


@pytest.mark.asyncio
async def test_resume_creation_after_worker_loss(test_engine, test_db_url, tmp_path):
    queue = f"resume-{uuid4().hex}"
    job_id = uuid4()
    fixture = await _seed(test_engine, item_count=5)
    params = {**fixture, "operation_id": job_id, "job_id": job_id}
    try:
        async with test_engine.begin() as db:
            _success(await db.scalar(_CREATE_JOB, params))
            _success(await db.scalar(_ACCEPT, params))
            _success(await db.scalar(_PREPARE, params))
            third = await db.scalar(
                text(
                    "SELECT manifest->2->>'item_id' FROM task_creation_operations "
                    "WHERE id = :job_id"
                ),
                params,
            )
        with Redis.from_url(os.environ["TEST_REDIS_URL"]) as broker:
            async with test_engine.begin() as lock:
                await lock.execute(
                    text("SELECT id FROM dataset_items WHERE id = :id FOR UPDATE"),
                    {"id": third},
                )
                with _worker(tmp_path, queue, test_db_url, recovery="crash"):
                    result = run_create_tasks.apply_async(
                        args=[str(job_id)], queue=queue
                    )
                    async with asyncio.timeout(40):
                        while not await lock.scalar(
                            text(
                                "SELECT EXISTS (SELECT FROM pg_locks WHERE NOT granted "
                                "AND pg_backend_pid() = ANY(pg_blocking_pids(pid)))"
                            )
                        ):
                            assert not result.ready(), (result.state, result.result)
                            await asyncio.sleep(0.1)
                job, partial, notices = await _snapshot(test_engine, fixture, job_id)
                assert job.status == "running" and job.celery_task_id == result.id
                assert len(partial) == 2 and not notices
                print("first crash: 2 tasks committed, running, no terminal notice")

            await _await_expiry(broker, queue, result.id)
            marker = tmp_path / result.id
            hold = tmp_path / "hold-ack"
            hold.touch()
            with _worker(tmp_path, queue, test_db_url, recovery="crash"):
                _until(
                    lambda: marker.exists() and marker.stat().st_size,
                    "resume",
                    timeout=65,
                )
                assert result.state == "SUCCESS"
            hold.unlink()
            job, tasks, notices = await _snapshot(test_engine, fixture, job_id)
            assert job.status == "completed" and job.completed_at is not None
            assert job.celery_task_id == result.id
            assert job.result == {"created_tasks": 5, "total": 5}
            assert partial.items() <= tasks.items() and set(tasks) == set(
                fixture["item_ids"]
            )
            assert [(row.type, row.operation_id) for row in notices] == [
                ("job.completed", job_id)
            ]
            print("second crash: 5 tasks, 1 notification and outbox row, ACK pending")

            await _await_expiry(broker, queue, result.id)
            with _worker(tmp_path, queue, test_db_url, recovery="resume"):
                _until(
                    lambda: (
                        len(marker.read_text().splitlines()) >= 2
                        and not broker.hlen("unacked")
                        and not broker.zcard("unacked_index")
                    ),
                    "terminal replay and ACK",
                    timeout=65,
                )
            assert len(marker.read_text().splitlines()) == 2
            assert not broker.llen(queue)
            assert await _snapshot(test_engine, fixture, job_id) == (
                job,
                tasks,
                notices,
            )
            facts = await _database_facts(test_engine, fixture, job_id)
            assert facts == {
                "task_count": 5,
                "distinct_items": 5,
                "state": "completed",
                "total": 5,
                "next_chunk": 3,
                "processed": 5,
                "created": 5,
                "total_tasks": 5,
                "chunk_count": 3,
            }
            print(
                "terminal redelivery: IDs and completion time unchanged, 3 chunks, ACK cleared"
            )
    finally:
        await _cleanup(test_engine, fixture, [job_id])
