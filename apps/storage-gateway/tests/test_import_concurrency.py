"""Bound importer work by active leases, memory and the Source copy budget."""

import asyncio
from contextlib import asynccontextmanager
from datetime import datetime, timedelta, timezone
from types import SimpleNamespace
from unittest.mock import AsyncMock
from uuid import uuid4

import pytest

from yoao_storage_gateway.import_contract import (
    ImportEntry,
    ImportEntryCompletion,
    ImportFailure,
    ImportState,
)
from yoao_storage_gateway_import import __main__ as worker
from yoao_storage_gateway_import.workflow import ImportWorkflow
from yoao_storage_gateway_runtime import saved_io_import
from yoao_storage_gateway_runtime.saved_io import Registry


@pytest.mark.parametrize(
    "pool,once,slots", [(2, False, 1), (4, False, 2), (32, False, 2), (4, True, 1)]
)
async def test_worker_uses_free_slots_only_and_drains_before_close(
    monkeypatch, pool, once, slots
):
    shutdown = None
    claims = []
    events = []
    ready, release = asyncio.Event(), asyncio.Event()

    def capture_shutdown(signum, callback):
        nonlocal shutdown
        shutdown = callback

    async def claim(database, config):
        state = SimpleNamespace(job_id=uuid4())
        claims.append(state.job_id)
        return state

    async def process(self, state):
        events.append("start")
        if len(events) == slots:
            ready.set()
        try:
            await release.wait()
        finally:
            events.append("drained")

    async def close():
        events.append("close")

    config = SimpleNamespace(pool_max_size=pool)
    db = SimpleNamespace(close=close)
    monkeypatch.setattr(
        asyncio.get_running_loop(), "add_signal_handler", capture_shutdown
    )
    monkeypatch.setattr(worker, "load_config", lambda: config)
    monkeypatch.setattr(worker.ImportDatabase, "connect", AsyncMock(return_value=db))
    monkeypatch.setattr(worker, "DestinationStorage", lambda _: None)
    monkeypatch.setattr(worker, "claim_next", claim)
    monkeypatch.setattr(ImportWorkflow, "run_claimed", process)
    async with asyncio.timeout(3), asyncio.TaskGroup() as group:
        group.create_task(worker._run(healthcheck=False, once=once))
        await ready.wait()
        assert len(claims) == slots
        if not once:
            shutdown()
        release.set()
    assert len(claims) == slots
    assert events == ["start"] * slots + ["drained"] * slots + ["close"]


def _claim(dataset_id, size):
    return ImportState(
        job_id=uuid4(),
        actor_id=uuid4(),
        dataset_id=dataset_id,
        connection_id=uuid4(),
        source_path="",
        recursive=True,
        include_globs=[],
        settings_snapshot=dict(
            dataset_import_max_files=2,
            dataset_import_max_total_bytes=2 * size,
            version="test",
        ),
        stage="importing",
        cursor=0,
        total=2,
        total_bytes=2 * size,
        added=0,
        skipped=0,
        error_count=0,
        errors=[],
        linked_tasks=0,
        committed_bytes=0,
        lease_token=uuid4(),
        lease_expires_at=datetime.now(timezone.utc) + timedelta(minutes=1),
    )


@pytest.mark.parametrize("size,parallel", [(1024, True), (100 * 1024**3, False)])
async def test_jobs_share_stream_budget_but_keep_independent_ordered_cursors(
    monkeypatch, size, parallel
):
    dataset = uuid4()
    first, second = _claim(dataset, size), _claim(dataset, size)
    states = {job.job_id: job for job in (first, second)}
    attempts = []
    pending = {}
    transfers = []
    heartbeats = set()
    renewed = asyncio.Event()
    ready, release = asyncio.Event(), asyncio.Event()

    @asynccontextmanager
    async def transaction():
        yield SimpleNamespace(
            next_entry=next_entry,
            complete_entry=complete,
            finish=finish,
            heartbeat=heartbeat,
        )

    async def heartbeat(job, token, seconds):
        assert token == states[job].lease_token
        heartbeats.add(token)
        if len(heartbeats) == 2:
            renewed.set()
        return states[job]

    async def next_entry(job, token, publication):
        state = states[job]
        assert state.lease_token == token and job not in pending
        if job == first.job_id and not state.cursor:
            attempts.append(publication)
            if len(attempts) == 1:
                raise ImportFailure("dataset_busy")
        pending[job] = publication
        item = uuid4()
        if len(pending) == 2 and not parallel:
            ready.set()
        return ImportEntry(
            job_id=job,
            lease_token=token,
            publication_id=publication,
            index=state.cursor,
            item_id=item,
            file_name="test.mp4",
            file_type="video",
            file_path=f"dataset-sources/{dataset}/{item}/{publication}/test.mp4",
            source=dict(relpath="test.mp4", size=size, etag=None, mtime=None),
        )

    async def transfer(entry, keeper, *, state, byte_budget):
        keeper.check()
        transfers.append((entry.job_id, entry.index))
        if len(transfers) == 2 and parallel:
            ready.set()
        await release.wait()
        return (
            ImportEntryCompletion(
                status="copied",
                verification_operation_id=uuid4(),
                file_size=size,
                content_hash="0" * 32,
            ),
            size,
            None,
        )

    async def complete(job, token, index, publication, completion):
        state = states[job]
        assert state.lease_token == token and index == state.cursor
        assert pending.pop(job) == publication
        states[job] = state.model_copy(
            update=dict(
                cursor=index + 1,
                added=index + 1,
                committed_bytes=(index + 1) * size,
            )
        )
        return states[job]

    async def finish(job, token, failure):
        state = states[job]
        assert state.cursor == 2 and state.lease_token == token and failure is None
        states[job] = state.model_copy(
            update=dict(stage="completed", lease_token=None, lease_expires_at=None)
        )
        return states[job]

    workflow = ImportWorkflow(
        SimpleNamespace(transaction=transaction),
        None,
        SimpleNamespace(heartbeat_seconds=0.02, lease_seconds=60),
    )
    monkeypatch.setattr(workflow, "_transfer_entry", transfer)
    async with asyncio.timeout(3), asyncio.TaskGroup() as group:
        group.create_task(workflow.run_claimed(first))
        group.create_task(workflow.run_claimed(second))
        await ready.wait()
        await renewed.wait()
        assert len(transfers) == (2 if parallel else 1)
        release.set()

    assert len(attempts) == 2 and attempts[0] == attempts[1]
    for job, state in states.items():
        assert [index for key, index in transfers if key == job] == [0, 1]
        assert state.stage == "completed"


async def test_shutdown_during_contention_prevents_reclaim_or_transfer():
    shutdown = asyncio.Event()
    attempts = []

    async def busy(job, token, publication):
        attempts.append(publication)
        shutdown.set()
        raise ImportFailure("dataset_busy")

    @asynccontextmanager
    async def transaction():
        yield SimpleNamespace(next_entry=busy)

    workflow = ImportWorkflow(
        SimpleNamespace(transaction=transaction),
        None,
        SimpleNamespace(heartbeat_seconds=20),
        shutdown=shutdown,
    )
    with pytest.raises(worker.WorkerStopping):
        await workflow.run_claimed(_claim(uuid4(), 1024))
    assert len(attempts) == 1


async def test_registered_copies_release_slots_on_cancellation(monkeypatch):
    started = []
    full, resumed, release = asyncio.Event(), asyncio.Event(), asyncio.Event()

    async def copy(context, subject, body):
        started.append(subject)
        if len(started) == 2:
            full.set()
        if subject == 3:
            resumed.set()
        await release.wait()

    monkeypatch.setattr(saved_io_import, "_copy", copy)
    registry = Registry()
    saved_io_import.register(registry)
    handler = registry.actions["import", "copy"].handler
    async with asyncio.timeout(3), asyncio.TaskGroup() as group:
        tasks = [group.create_task(handler(None, n)) for n in range(4)]
        await full.wait()
        assert started == [0, 1]
        tasks[2].cancel()
        tasks[0].cancel()
        await resumed.wait()
        release.set()

    assert started == [0, 1, 3]
    assert tasks[0].cancelled() and tasks[2].cancelled()
