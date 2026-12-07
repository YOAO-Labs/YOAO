from __future__ import annotations

import asyncio
from uuid import UUID

from app.modules.mask_gc_runtime.config import ConfigurationError, load_config
from app.modules.mask_gc_runtime.database import AsyncpgMaskGcData

import httpx
import pytest
from fastapi.testclient import TestClient

from yoao_assets_mask_content.gc_contract import GcScanPage
from app.services.mask_gc_core import contract as c
from app.modules.mask_gc_runtime.api import create_app

TOKEN = "t" * 48
WORKER = UUID("00000000-0000-0000-0000-000000000031")


class FakeData:
    def __init__(self):
        self.entered = asyncio.Event()
        self.release = asyncio.Event()
        self.calls = []

    async def call(self, operation, request):
        self.calls.append((operation, request))
        if operation == "inspect_mask_gc_page":
            return c.InspectMaskGcPageResult(
                scanned=len(request.page.items),
                eligible=len(request.page.items),
                retained=0,
                referenced=2 if request.include_reference_count else None,
            )
        if operation == "claim_mask_gc_sweep":
            self.entered.set()
            await self.release.wait()
            return c.ClaimMaskGcSweepResult(sweep=None)
        if operation == "claim_mask_gc_deletes":
            return c.ClaimMaskGcDeletesResult(items=())
        if operation == "read_mask_gc_progress":
            return c.ReadMaskGcProgressResult(
                active_intents=0,
                indeterminate_intents=0,
                completed_intents=0,
                sweep=None,
            )
        raise AssertionError(operation)


class FakeStorage:
    def scan(self, _request):
        return GcScanPage(items=(), after_key=None, complete=True)

    def execute(self, _request):
        raise AssertionError("no delete claims are expected")

    def status(self, _request):
        raise AssertionError("no delete claims are expected")

    def check_ready(self):
        return None


def test_api_authenticates_and_returns_only_closed_progress():
    data = FakeData()
    app = create_app(data, FakeStorage(), TOKEN, worker_id=WORKER)
    with TestClient(app) as client:
        denied = client.post("/v1/mask-gc/progress", json={})
        assert denied.status_code == 401
        assert denied.json() == {
            "schema": c.SCHEMA,
            "ok": False,
            "error": {"code": "permission_denied"},
        }

        assert client.post("/v1/mask-gc/run", json={}).status_code == 401
        assert not data.calls

        response = client.post(
            "/v1/mask-gc/progress",
            json={},
            headers={"Authorization": f"Bearer {TOKEN}"},
        )
    assert response.status_code == 200
    assert response.json()["schema"] == c.SCHEMA
    assert response.json()["data"]["active_intents"] == 0


def test_run_rejects_unexpected_fields_and_oversized_body():
    app = create_app(FakeData(), FakeStorage(), TOKEN, worker_id=WORKER)
    headers = {"Authorization": f"Bearer {TOKEN}"}
    with TestClient(app) as client:
        invalid = client.post(
            "/v1/mask-gc/run",
            json={"scan_pages": 1, "provider": "secret"},
            headers=headers,
        )
        assert invalid.status_code == 422
        assert invalid.json()["error"]["code"] == "invalid_request"

        invalid_cursor = client.post(
            "/v1/mask-gc/run",
            json={"after_key": "raster-masks/sha256/a0/a0/key"},
            headers=headers,
        )
        assert invalid_cursor.status_code == 422
        assert invalid_cursor.json()["error"]["code"] == "invalid_request"

        oversized = client.post(
            "/v1/mask-gc/run",
            content=b" " * (c.MAX_REQUEST_BYTES + 1),
            headers={**headers, "Content-Type": "application/json"},
        )
        assert oversized.status_code == 413


def test_run_dry_run_returns_preview_without_mutating_native_calls():
    data = FakeData()
    app = create_app(data, FakeStorage(), TOKEN, worker_id=WORKER)
    with TestClient(app) as client:
        response = client.post(
            "/v1/mask-gc/run",
            json={"dry_run": True, "scan_pages": 1, "delete_limit": 1},
            headers={"Authorization": f"Bearer {TOKEN}"},
        )

    assert response.status_code == 200
    stats = response.json()["data"]
    assert stats["dry_run"] is True
    assert stats["referenced"] == 2
    assert [name for name, _request in data.calls] == ["inspect_mask_gc_page"]
    assert data.calls[0][1].include_reference_count is True


@pytest.mark.asyncio
async def test_only_one_run_is_admitted_per_process():
    data = FakeData()
    app = create_app(data, FakeStorage(), TOKEN, worker_id=WORKER)
    headers = {"Authorization": f"Bearer {TOKEN}"}
    transport = httpx.ASGITransport(app=app)
    async with httpx.AsyncClient(transport=transport, base_url="http://test") as client:
        first = asyncio.create_task(
            client.post("/v1/mask-gc/run", json={}, headers=headers)
        )
        await asyncio.wait_for(data.entered.wait(), timeout=2)
        second = await client.post("/v1/mask-gc/run", json={}, headers=headers)
        assert second.status_code == 503
        assert second.json()["error"]["code"] == "storage_unavailable"
        data.release.set()
        completed = await asyncio.wait_for(first, timeout=2)
    assert completed.status_code == 200


def test_operator_rejects_a_reply_that_exceeds_the_requested_scan_budget(monkeypatch):
    async def over_budget(*args, **kwargs):
        return c.CycleStats(dry_run=True, scan_pages=2)

    monkeypatch.setattr("app.modules.mask_gc_runtime.api.run_cycle", over_budget)
    app = create_app(FakeData(), FakeStorage(), TOKEN)
    with TestClient(app) as client:
        response = client.post(
            "/v1/mask-gc/run",
            json={"dry_run": True, "scan_pages": 1},
            headers={"Authorization": f"Bearer {TOKEN}"},
        )
    assert response.status_code == 502
    assert response.json()["error"]["code"] == "invalid_response"


def test_manual_start_uses_only_dedicated_secret_files_and_disables_polling(tmp_path):
    credentials = {
        "MASK_GC_DATABASE_URL": "postgresql://gc:secret@database/gc_test",
        "MASK_GC_TOKEN": TOKEN,
        "MASK_GC_CONTENT_TOKEN": "c" * 48,
    }
    environment = {"MASK_GC_CONTENT_URL": "http://assets-mask-cleanup:8770"}
    for name, value in credentials.items():
        path = tmp_path / name
        path.write_text(value + "\n", encoding="utf-8")
        environment[name + "_FILE"] = str(path)

    config = load_config(environment)
    assert (config.host, config.port, config.poll_enabled) == ("127.0.0.1", 8771, False)
    assert (
        config.token == TOKEN
        and config.content_token == credentials["MASK_GC_CONTENT_TOKEN"]
    )
    assert all(value not in repr(config) for value in credentials.values())
    with pytest.raises(ConfigurationError):
        load_config(environment | {"MASK_GC_TOKEN": TOKEN})
    with pytest.raises(ConfigurationError):
        load_config(environment | {"MASK_GC_CONTENT_URL": "http://user:pass@peer:8770"})


@pytest.mark.asyncio
async def test_operator_adapter_rejects_write_gates_before_opening_a_transaction():
    database = AsyncpgMaskGcData(None)
    with pytest.raises(c.MaskGcFailure) as denied:
        await database.call(
            "begin_mask_content_write",
            c.BeginMaskContentWriteRequest(
                object_keys=["raster-masks/sha256/aa/aa/" + "a" * 64 + ".json"]
            ),
        )
    assert denied.value.code == "invalid_request"


async def test_operator_preserves_annotation_and_recovers_lost_delete_receipt(
    db_session,
):
    from datetime import datetime, timedelta, timezone
    from uuid import uuid4

    from sqlalchemy import text
    from yoao_assets_mask_content import gc_contract as byte

    from app.db.models.annotation import Annotation
    from app.services.mask_gc import SqlAlchemyMaskGcDatabase, begin_mask_content_write
    from tests.factory import create_project, create_task, create_user

    actor = await create_user(db_session, "employee", f"{uuid4()}@example.test", "GC")
    project = await create_project(db_session, owner_id=actor.id)
    task = await create_task(db_session, project_id=project.id)
    candidates = []
    for _ in range(2):
        digest = uuid4().hex * 2
        key = f"raster-masks/sha256/{digest[:2]}/{digest[2:4]}/{digest}.json"
        candidates.append(
            byte.GcCandidate(
                object_key=key,
                etag=digest,
                byte_size=42,
                last_modified=datetime.now(timezone.utc) - timedelta(days=2),
            )
        )
    protected, orphan = candidates
    await begin_mask_content_write(db_session, [protected.object_key])
    db_session.add(
        Annotation(
            project_id=project.id,
            task_id=task.id,
            user_id=actor.id,
            source="manual",
            annotation_type="bbox",
            tool_unit_id="region",
            class_name="car",
            is_active=True,
            was_cancelled=False,
            version=1,
            geometry={
                "type": "bbox",
                "mask_sources": [{"object_key": protected.object_key}],
            },
        )
    )
    await db_session.flush()

    class LostReplyPeer:
        def __init__(self):
            self.objects = {item.object_key for item in candidates}
            self.receipt = None
            self.read_receipts = []

        def scan(self, request):
            items = sorted(candidates, key=lambda item: item.object_key)
            return byte.GcScanPage(
                items=tuple(items), after_key=items[-1].object_key, complete=True
            )

        def execute(self, request):
            assert request.object_key == orphan.object_key
            self.objects.remove(request.object_key)
            self.receipt = byte.DeleteOperationStatus(
                operation_id=request.operation_id,
                request=request,
                state="completed",
                outcome="deleted",
            )
            raise TimeoutError("byte owner committed before its reply arrived")

        def status(self, request):
            self.read_receipts.append(request.operation_id)
            assert request.operation_id == self.receipt.operation_id
            return self.receipt

    peer = LostReplyPeer()
    db = SqlAlchemyMaskGcDatabase(db_session, commit=False)
    async with httpx.AsyncClient(
        transport=httpx.ASGITransport(app=create_app(db, peer, TOKEN)),
        base_url="http://gc",
        headers={"Authorization": f"Bearer {TOKEN}"},
    ) as client:
        preview = (await client.post("/v1/mask-gc/run", json={"dry_run": True})).json()[
            "data"
        ]
        assert (
            preview["scanned"],
            preview["eligible"],
            preview["skipped"],
            preview["delete_claims"],
        ) == (2, 1, 1, 0)
        assert (
            peer.objects == {protected.object_key, orphan.object_key}
            and peer.receipt is None
        )
        result = (
            await client.post("/v1/mask-gc/run", json={"delete_limit": 1})
        ).json()["data"]
        assert (
            result["staged"],
            result["deleted"],
            result["skipped"],
            result["finish_errors"],
        ) == (1, 1, 1, 0)
    assert peer.objects == {protected.object_key}
    assert peer.read_receipts == [peer.receipt.operation_id]
    stored = (
        await db_session.execute(
            text(
                "SELECT object_key, state, outcome FROM mask_gc_intents WHERE operation_id=:id"
            ),
            {"id": peer.receipt.operation_id},
        )
    ).one()
    assert stored == (orphan.object_key, "completed", "deleted")
