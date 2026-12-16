"""A real ZIP and the public workflow with in-memory owner and storage ports."""

import asyncio
import hashlib
from io import BytesIO
from types import SimpleNamespace
from uuid import uuid4
from zipfile import ZIP_DEFLATED, ZipFile

import pytest

from yoao_storage_gateway.ingest_contract import (
    IngestBatchPlan,
    IngestCommand,
    IngestContext,
    IngestFailure,
    IngestPlannedEntry,
    IngestProgress,
)
from yoao_storage_gateway_runtime.ingest_storage import (
    IngestEntryFailure,
    IngestStorageFacts,
)
from yoao_storage_gateway_runtime.ingest_workflow import IngestWorkflow


def _archive():
    source = BytesIO()
    with ZipFile(source, "w", compression=ZIP_DEFLATED) as archive:
        for name in ("a", "b", "c", "d", "e", "f"):
            archive.writestr(name, name.encode() * 100)
    source.seek(0)
    return source


class _Data:
    def __init__(self):
        self.scope = dict(operation_id=uuid4(), actor_id=uuid4(), dataset_id=uuid4())
        self.command = IngestCommand(
            **self.scope,
            authority=dict(
                credential_type="api_key",
                credential_id=uuid4(),
                generation=None,
                expires_at=None,
                api_key_revision="a" * 64,
                api_key_scopes=["datasets:write"],
                dataset_lifecycle_revision=1,
                directory_protected=False,
            ),
        )
        self.calls = []
        self.active = 0
        self.peak = 0
        self.staged = None
        self.failed = {}

    async def begin(self, command, descriptor):
        return IngestContext(
            **self.scope,
            descriptor=descriptor,
            state="preparing",
            dataset_name="zip",
            is_temporal=False,
            source_prefix="zip/",
            next_index=0,
            result=None,
        )

    async def prepare_batch(self, command, batch_id, entries):
        self.names = {}
        planned = []
        for index, entry in enumerate(entries):
            item_id, publication_id, entry_id = uuid4(), uuid4(), uuid4()
            self.names[entry_id] = entry.relpath
            planned.append(
                IngestPlannedEntry(
                    **entry.model_dump(),
                    index=index,
                    entry_id=entry_id,
                    item_id=item_id,
                    publication_id=publication_id,
                    status="deduped" if entry.relpath == "d" else "pending",
                    file_name=entry.relpath,
                    file_path=f"dataset-sources/{command.dataset_id}/{item_id}/{publication_id}/{entry.relpath}",
                )
            )
        return IngestBatchPlan(
            **self.scope,
            batch_id=batch_id,
            entries=planned,
            progress=IngestProgress(
                **self.scope,
                staged=6,
                settled=1,
                added=0,
                skipped=0,
                error_count=0,
                linked_tasks=0,
                deduped=1,
            ),
        )

    async def stage_batch(self, command, batch_id, entries):
        self.staged = [(self.names[e.entry_id], e.status) for e in entries]
        raise IngestFailure("access_revoked")

    async def _record(self, key, action):
        self.active += 1
        self.peak = max(self.active, self.peak)
        await asyncio.sleep(0)
        self.calls.append((key, action))
        self.active -= 1

    async def allocate(self, allocation):
        key = allocation["logical_path"]
        await self._record(key, "allocate")
        return SimpleNamespace(creation_id=key, sha256=None, size_bytes=100)

    async def open_operation(self, key):
        await self._record(key, "open")
        return SimpleNamespace(mode="read" if key == "c" else "write", operation_id=key)

    async def close_operation(self, key, operation, settled):
        await self._record(key, "close")

    async def original_prepared(self, key, prepared):
        await self._record(key, "prepared")

    async def original_writing(self, key):
        await self._record(key, "writing")

    async def original_written(self, key, receipt):
        await self._record(key, "written")

    async def original_verified(self, key, verification):
        await self._record(key, "verified")

    async def fail_original(self, key, outcome, code, evidence):
        await self._record(key, "fail")
        self.failed[key] = evidence


class _Storage:
    def __init__(self):
        self.started = asyncio.Event()
        self.release = asyncio.Event()
        self.last_started = asyncio.Event()
        self.active = set()
        self.peak = 0
        self.finished = []
        self.streams = {}

    async def _transfer(self, key):
        self.active.add(key)
        self.peak = max(self.peak, len(self.active))
        if len(self.active) == 3:
            self.started.set()
        try:
            await self.release.wait()
            if key == "a":
                await self.last_started.wait()
            elif key == "f":
                self.last_started.set()
        finally:
            self.active.remove(key)
            self.finished.append(key)

    async def verify_managed(self, target, **kwargs):
        await self._transfer(target.creation_id)
        return _facts(b"c" * 100)

    async def publish(self, member, target, **kwargs):
        key = target.creation_id
        self.streams[key] = member
        payload = member.read(32)
        await self._transfer(key)
        payload += member.read()
        proof = SimpleNamespace(
            evidence=lambda: {"receipt": key},
            sha256=hashlib.sha256(payload).hexdigest(),
            md5=hashlib.md5(payload).hexdigest(),
            size_bytes=len(payload),
            etag=key,
            version_id=None,
            verification=None,
        )
        await kwargs["on_prepared"](proof)
        await kwargs["on_writing"]()
        await kwargs["on_written"](proof)
        if key == "b":
            raise IngestEntryFailure("storage_write_failed")
        return _facts(payload), proof


def _facts(payload):
    return IngestStorageFacts(
        len(payload), hashlib.md5(payload).hexdigest(), None, None
    )


@pytest.mark.parametrize("cancel", [False, True])
async def test_parallel_members_preserve_the_single_transaction_and_drain_on_exit(
    cancel,
):
    data, storage = _Data(), _Storage()
    workflow = IngestWorkflow(data=data, storage=storage, image_admission=None)
    task = asyncio.create_task(workflow.upload_zip(data.command, _archive()))
    try:
        await asyncio.wait_for(storage.started.wait(), timeout=3)
        assert storage.active == {"a", "b", "c"}
        if cancel:
            task.cancel()
            with pytest.raises(asyncio.CancelledError):
                await task
            assert data.staged is None
            assert set(data.failed) == {"a", "b"}
            assert set(storage.finished) == {"a", "b", "c"}
        else:
            storage.release.set()
            with pytest.raises(IngestFailure, match="access_revoked"):
                await asyncio.wait_for(task, timeout=3)
            assert storage.finished.index("f") < storage.finished.index("a")
            assert data.staged == [
                ("a", "ready"),
                ("b", "error"),
                ("c", "ready"),
                ("e", "ready"),
                ("f", "ready"),
            ]
            assert data.failed["b"]["receipt"] == {"receipt": "b"}
            assert {key for key, op in data.calls if op == "verified"} == {
                "a",
                "e",
                "f",
            }
        assert ("c", "close") in data.calls
        assert storage.peak == 3
        assert data.peak == 1
        assert not storage.active
        assert all(member.closed for member in storage.streams.values())
    finally:
        if not task.done():
            task.cancel()
            await asyncio.gather(task, return_exceptions=True)


async def test_transaction_failure_cancels_in_flight_members_and_keeps_error_code():
    class Revoked(_Data):
        async def allocate(self, allocation):
            if allocation["logical_path"] == "b":
                raise IngestFailure("access_revoked")
            return await super().allocate(allocation)

    data, storage = Revoked(), _Storage()
    workflow = IngestWorkflow(data=data, storage=storage, image_admission=None)
    with pytest.raises(IngestFailure, match="access_revoked"):
        await asyncio.wait_for(workflow.upload_zip(data.command, _archive()), timeout=3)
    assert data.staged is None
    assert "a" in data.failed
    assert not storage.active
    assert storage.streams["a"].closed


async def test_rejected_preparation_closes_its_own_permit_only():
    from yoao_storage_gateway.managed_original_contract import ManagedOriginalFailure

    class Refused(_Data):
        async def original_prepared(self, key, prepared):
            if key == "b":
                raise ManagedOriginalFailure("creation_budget_exceeded")
            await super().original_prepared(key, prepared)

    data, storage = Refused(), _Storage()
    storage.release.set()
    workflow = IngestWorkflow(data=data, storage=storage, image_admission=None)
    with pytest.raises(IngestFailure, match="access_revoked"):
        await asyncio.wait_for(workflow.upload_zip(data.command, _archive()), timeout=3)
    assert set(data.failed) == {"b"}
    assert data.failed["b"]["physical_outcome"] == "not_written"
    assert ("b", "error") in data.staged
    assert ("c", "close") in data.calls
