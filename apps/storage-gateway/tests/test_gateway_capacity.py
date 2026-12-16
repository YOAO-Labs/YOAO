"""Bounded admission and independent ledger commits under contention."""

import asyncio
from contextlib import asynccontextmanager
import json
from types import SimpleNamespace
from uuid import uuid4

from fastapi import Request
import pytest

from yoao_storage_gateway.connections_contract import BeginConnectionProbeRequest
from yoao_storage_gateway_runtime.config import SavedIOSettings
from yoao_storage_gateway_runtime.database import SourceDatabase
from yoao_storage_gateway_runtime.saved_io import Registry, SavedIOService


_TOKEN = "w" * 40


def _service(spool_dir, handler, *, pool_size=8, budget=64):
    async def command(context, subject):
        return {"ok": True}

    registry = Registry()
    registry.add("test", "upload", "upload", handler, access="write")
    registry.add("test", "command", "command", command, access="write")
    config = SimpleNamespace(
        saved_io=SavedIOSettings("", {"write": _TOKEN}, str(spool_dir), budget),
        pool_max_size=pool_size,
        pool_timeout_seconds=0.05,
        s3_read_timeout_seconds=1,
        max_request_bytes=4096,
        max_response_bytes=4096,
    )
    return SavedIOService(config, registry, None)


async def _invoke(service, body=None):
    if body is None:
        action, mime, data = "command", b"application/json", b"{}"
    else:
        action, mime = "upload", b"application/octet-stream"
        data = (2).to_bytes(4, "big") + b"{}" + body

    async def receive():
        return {"type": "http.request", "body": data, "more_body": False}

    request = Request(
        {
            "type": "http",
            "headers": [
                (b"authorization", f"Bearer {_TOKEN}".encode()),
                (b"content-type", mime),
                (b"content-length", str(len(data)).encode()),
            ],
        },
        receive,
    )
    return await service.invoke(request, "test", action)


@pytest.mark.parametrize(("pool_size", "parallel"), [(1, 1), (5, 4), (64, 4)])
async def test_uploads_overlap_but_queue_before_using_shared_slots(
    tmp_path, pool_size, parallel
):
    ready, release = asyncio.Event(), asyncio.Event()
    spools = []

    async def upload(context, subject, spool):
        spools.append(spool)
        if len(spools) == parallel:
            ready.set()
        await release.wait()
        return {"data": spool.read().decode()}

    service = _service(tmp_path, upload, pool_size=pool_size)
    async with asyncio.timeout(2), asyncio.TaskGroup() as group:
        tasks = [
            group.create_task(_invoke(service, str(i).encode()))
            for i in range(parallel)
        ]
        await ready.wait()
        waiting = group.create_task(_invoke(service, b"extra"))
        await asyncio.sleep(0)
        if pool_size > parallel:
            assert (await _invoke(service)).status_code == 200
        response = await waiting
        assert response.status_code == 503
        assert json.loads(response.body)["unsettled"] is False
        assert len(spools) == parallel
        release.set()

    assert all(spool.closed for spool in spools)
    assert [json.loads(t.result().body)["data"] for t in tasks] == [
        str(i) for i in range(parallel)
    ]


async def test_uploads_share_one_scratch_budget_and_release_it_on_cancel(tmp_path):
    started = asyncio.Event()
    spools = []

    async def upload(context, subject, spool):
        spools.append(spool)
        if spool.read() == b"12345":
            started.set()
            await asyncio.Future()
        return {}

    service = _service(tmp_path, upload, budget=8)
    async with asyncio.timeout(2), asyncio.TaskGroup() as group:
        first = group.create_task(_invoke(service, b"12345"))
        await started.wait()
        response = await _invoke(service, b"6789")
        assert response.status_code == 503
        assert json.loads(response.body)["unsettled"] is False
        assert len(spools) == 1
        assert (await _invoke(service, b"678")).status_code == 200
        first.cancel()

    assert first.cancelled() and all(spool.closed for spool in spools)
    assert (await _invoke(service, b"12345678")).status_code == 200
    assert (await _invoke(service, b"123456789")).status_code == 413


async def test_only_dispatched_writes_can_have_uncertain_outcomes(tmp_path):
    async def upload(context, subject, spool):
        raise TimeoutError

    spool_dir = tmp_path / "scratch"
    service = _service(spool_dir, upload, pool_size=1, budget=1)
    response = await _invoke(service, b"x")
    assert response.status_code == 503
    assert json.loads(response.body)["unsettled"] is False
    spool_dir.mkdir()
    response = await _invoke(service, b"x")
    assert response.status_code == 503
    assert json.loads(response.body)["unsettled"] is True


class _LimitedPool:
    def __init__(self, size):
        self.available = asyncio.Semaphore(size)
        self.transactions = self.writes = 0

    @asynccontextmanager
    async def acquire(self, *, timeout):
        async with asyncio.timeout(timeout):
            await self.available.acquire()
        in_transaction = False

        @asynccontextmanager
        async def transaction():
            nonlocal in_transaction
            in_transaction = True
            self.transactions += 1
            try:
                yield
            finally:
                self.transactions -= 1

        async def fetchval(statement, *args):
            assert not in_transaction
            self.writes += 1
            await asyncio.sleep(0)
            return {"schema": "aap-managed-original/v1", "ok": True, "data": {}}

        try:
            yield SimpleNamespace(transaction=transaction, fetchval=fetchval)
        finally:
            self.available.release()


def _database(size, timeout=1):
    pool = _LimitedPool(size)
    config = SimpleNamespace(
        pool_max_size=size, pool_timeout_seconds=timeout, max_response_bytes=4096
    )
    return pool, SourceDatabase(pool, config)


@pytest.mark.parametrize("size", [2, 8, 64])
async def test_saturated_transactions_can_still_commit_independent_ledger_entries(size):
    pool, database = _database(size)
    full = asyncio.Event()

    async def operation():
        async with database.transaction() as ports:
            if pool.transactions == size - 1:
                full.set()
            await full.wait()
            await ports.uploads.original_writing(uuid4())
            await ports.ingest.original_writing(uuid4())

    async with asyncio.timeout(2), asyncio.TaskGroup() as group:
        for _ in range(size):
            group.create_task(operation())
    assert pool.writes == size * 2
    assert pool.transactions == 0


async def test_single_connection_never_borrows_from_itself_or_weakens_durability():
    pool, database = _database(1)
    async with asyncio.timeout(0.5), database.transaction() as ports:
        with pytest.raises(TimeoutError):
            await ports.uploads.original_writing(uuid4())
        with pytest.raises(TimeoutError):
            await ports.connections.begin_connection_probe(
                BeginConnectionProbeRequest(connection_id=uuid4(), actor_id=uuid4())
            )
    assert pool.transactions == pool.writes == 0


async def test_transaction_and_ledger_timeouts_leave_capacity_reusable():
    pool, database = _database(2, timeout=0.03)
    async with asyncio.timeout(2):
        async with database.transaction() as ports:
            with pytest.raises(TimeoutError):
                async with database.transaction():
                    pytest.fail("Outer transaction occupied the last connection")
            async with pool.acquire(timeout=1):
                with pytest.raises(TimeoutError):
                    await ports.ingest.original_writing(uuid4())
        async with database.transaction() as ports:
            await ports.uploads.original_writing(uuid4())
    assert pool.writes == 1
