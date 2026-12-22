"""Batch-level single-parse reuse tests for run_mask_format_import (PR-04b)."""

from __future__ import annotations

import base64
import hashlib
import json
import threading
import uuid
from contextlib import asynccontextmanager
from datetime import datetime, timedelta, timezone
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from typing import Any

import pytest
from cryptography.fernet import Fernet
from sqlalchemy import delete, func, select, text
from sqlalchemy.ext.asyncio import AsyncSession, async_sessionmaker

from app.application import mask_format_import as import_app
from app.application.mask_format_import import run_mask_format_import
from app.config import settings
from app.db.models.annotation import Annotation
from app.db.models.async_job import AsyncJob
from app.db.models.mask_format_import import MaskFormatImport
from app.db.models.task import Task
from app.db.models.user import User
from app.modules.labeling.format_adapter_contract import (
    FORMAT_ADAPTER_PROTOCOL_V2,
    FormatAdapterParsedItem,
)
from app.modules.labeling.format_adapter_security import encrypt_adapter_token
from app.modules.labeling.format_adapter_store_postgres import (
    FormatAdapterStorePostgresData,
)
from app.services.mask_formats.contracts import (
    FormatProjectContext,
    ImportExecutionParseKey,
    PreparedImportExecution,
    StagedObject,
    canonical_digest,
)
from app.services.mask_formats.dynamic_registry import resolve_format_adapter
from app.services.mask_formats.runtime import format_host
from tests.factory import create_project

LAN_BIND_IP = "172.26.1.23"


class _CountingFormatServer:
    def __init__(self, token: str, *, fail_parse: bool = False) -> None:
        self.token = token
        self.fail_parse = fail_parse
        self.parse_requests: list[dict[str, Any]] = []
        self._lock = threading.Lock()
        self._server: ThreadingHTTPServer | None = None
        self._thread: threading.Thread | None = None

    def reset(self) -> None:
        with self._lock:
            self.parse_requests.clear()

    def start(self) -> str:
        outer = self

        class Handler(BaseHTTPRequestHandler):
            def log_message(self, format, *args):
                return

            def _send(self, code: int, body: dict[str, Any]) -> None:
                raw = json.dumps(body).encode("utf-8")
                self.send_response(code)
                self.send_header("Content-Type", "application/json")
                self.send_header("Content-Length", str(len(raw)))
                self.end_headers()
                self.wfile.write(raw)

            def do_POST(self) -> None:
                length = int(self.headers.get("Content-Length", "0"))
                raw = self.rfile.read(length) if length > 0 else b""
                if self.headers.get("Authorization") != f"Bearer {outer.token}":
                    self._send(401, {"detail": "unauthorized"})
                    return
                if self.path != "/import/parse":
                    self._send(404, {"detail": "not found"})
                    return
                payload = json.loads(raw.decode("utf-8"))
                decoded = json.loads(
                    base64.b64decode(payload["content_base64"]).decode("utf-8")
                )
                with outer._lock:
                    outer.parse_requests.append(
                        {
                            "bytes": len(raw),
                            "media_type": payload["media_type"],
                            "mapping": payload["mapping"],
                            "options": payload["options"],
                        }
                    )
                if outer.fail_parse:
                    self._send(500, {"detail": "adapter parse exploded"})
                    return
                self._send(
                    200,
                    {
                        "protocol_version": FORMAT_ADAPTER_PROTOCOL_V2,
                        "items": decoded["items"],
                    },
                )

        self._server = ThreadingHTTPServer((LAN_BIND_IP, 0), Handler)
        port = self._server.server_address[1]
        self._thread = threading.Thread(target=self._server.serve_forever, daemon=True)
        self._thread.start()
        return f"http://{LAN_BIND_IP}:{port}"

    def stop(self) -> None:
        if self._server is not None:
            self._server.shutdown()
            self._server.server_close()


def _make_items(
    tag: str,
    count: int,
    *,
    class_name: str = "car",
    empty_annotations: bool = False,
) -> list[dict[str, Any]]:
    rows: list[dict[str, Any]] = []
    for idx in range(count):
        rows.append(
            {
                "media_path": f"{tag}_{idx:04d}.jpg",
                "width": 640,
                "height": 480,
                "annotations": []
                if empty_annotations
                else [
                    {
                        "class_name": class_name,
                        "tool_unit_id": "bbox",
                        "geometry": {
                            "type": "bbox",
                            "x": 0.1 + (idx % 5) * 0.05,
                            "y": 0.15,
                            "w": 0.2,
                            "h": 0.2,
                        },
                        "attributes": {"idx": idx},
                        "source_id": f"{tag}-src-{idx}",
                    }
                ],
                "mask_objects": {},
                "losses": [],
                "warnings": [],
            }
        )
    return rows


async def _register_active_adapter(
    db: AsyncSession,
    *,
    format_id: str,
    endpoint_url: str,
    token: str,
    fernet_key: str,
    actor_id: uuid.UUID,
    media_types: list[str] | None = None,
    adapter_version: str = "1.0.0",
    manifest_version: str = "1",
) -> None:
    store = FormatAdapterStorePostgresData(db)
    await store.register_plugin(
        {
            "format_id": format_id,
            "display_name": f"Test {format_id}",
            "description": "PR-04b test adapter",
            "homepage": None,
            "source_tier": "third_party",
            "mode": "direct",
            "endpoint_url": endpoint_url,
            "auth_token_ciphertext": encrypt_adapter_token(token, fernet_key),
            "auth_token_sha256": hashlib.sha256(token.encode()).hexdigest(),
            "protocol_version": FORMAT_ADAPTER_PROTOCOL_V2,
            "adapter_version": adapter_version,
            "manifest_version": manifest_version,
            "media_types": media_types or ["image"],
            "capabilities": ["import"],
            "option_schema": {},
            "import_spec": {"accept": [".json"], "options": {}},
            "export_spec": None,
            "artifact": None,
            "manifest": None,
            "actor_id": str(actor_id),
        }
    )


async def _setup_batch(
    session_factory: async_sessionmaker[AsyncSession],
    *,
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
    endpoint_url: str,
    token: str,
    fernet_key: str,
    item_count: int,
    mapping: dict[str, Any] | None = None,
    options: dict[str, Any] | None = None,
    empty_annotations: bool = False,
    pre_commit_count: int = 0,
    pre_cancel: bool = False,
) -> tuple[uuid.UUID, uuid.UUID, uuid.UUID, uuid.UUID, str, list[uuid.UUID]]:
    tag = uuid.uuid4().hex[:8]
    format_id = f"batch-fmt-{tag}"
    user_id = uuid.uuid4()
    mapping = dict(mapping or {})
    options = dict(options or {"overwrite": False})
    items = _make_items(tag, item_count, empty_annotations=empty_annotations)
    raw = json.dumps({"items": items}).encode("utf-8")
    staged_sha = hashlib.sha256(raw).hexdigest()
    staged_file = tmp_path / f"{tag}.json"
    staged_file.write_bytes(raw)

    @asynccontextmanager
    async def _fake_materialize(db, *, object_key, expected_sha256, staging_ref=None):
        del db, staging_ref
        assert expected_sha256 == staged_sha
        yield StagedObject(
            object_key=object_key,
            sha256=staged_sha,
            local_path=str(staged_file),
            size_bytes=len(raw),
        )

    monkeypatch.setattr(import_app, "materialize_staged_object", _fake_materialize)

    task_ids: list[uuid.UUID] = []
    async with session_factory() as db:
        db.add(
            User(
                id=user_id,
                email=f"pr04b-{tag}@example.com",
                name="PR04b",
                password_hash="!",
                role="super_admin",
                is_active=True,
            )
        )
        await db.flush()
        project = await create_project(
            db,
            owner_id=user_id,
            name=f"PR04b {tag}",
            classes=["car"],
        )
        project_id = project.id
        for idx in range(item_count):
            tid = uuid.uuid4()
            task_ids.append(tid)
            db.add(
                Task(
                    id=tid,
                    project_id=project_id,
                    display_id=f"T-{tag}-{idx:04d}",
                    file_name=f"{tag}_{idx:04d}.jpg",
                    file_path=f"datasets/{tag}/{tag}_{idx:04d}.jpg",
                    file_type="image",
                    status="pending",
                )
            )
        await _register_active_adapter(
            db,
            format_id=format_id,
            endpoint_url=endpoint_url,
            token=token,
            fernet_key=fernet_key,
            actor_id=user_id,
        )
        await db.commit()

    async with session_factory() as db:
        project = await db.get((await db.get(Task, task_ids[0])).__class__, task_ids[0])
        del project
        from app.db.models.project import Project

        proj = await db.get(Project, project_id)
        assert proj is not None
        host, proj_ctx = format_host(db, proj)
        adapter = await resolve_format_adapter(db, format_id)
        staged = StagedObject(
            object_key=f"staged/{tag}.json",
            sha256=staged_sha,
            local_path=str(staged_file),
            size_bytes=len(raw),
        )
        plan = await adapter.preflight_import(
            host,
            project=proj_ctx,
            staged=staged,
            mapping=mapping,
            options=options,
        )

    batch_id = uuid.uuid4()
    job_id = uuid.uuid4()
    initial_items: dict[str, Any] = {}
    async with session_factory() as db:
        if pre_commit_count > 0:
            for idx in range(pre_commit_count):
                db.add(
                    Annotation(
                        id=uuid.uuid4(),
                        task_id=task_ids[idx],
                        class_name="car",
                        tool_unit_id="bbox",
                        geometry={
                            "type": "bbox",
                            "x": 0.1,
                            "y": 0.15,
                            "w": 0.2,
                            "h": 0.2,
                        },
                        source="manual",
                        attributes={
                            "_import_format": format_id,
                            "_import_source_id": f"{tag}-src-{idx}",
                        },
                        user_id=user_id,
                    )
                )
                initial_items[str(idx)] = {
                    "status": "committed",
                    "task_id": str(task_ids[idx]),
                    "imported": 1,
                    "skipped": 0,
                }
        db.add(
            AsyncJob(
                id=job_id,
                kind="mask_format_import",
                project_id=project_id,
                user_id=user_id,
                status="pending",
                progress_pct=0,
                payload={"batch_id": str(batch_id), "cancel_requested": pre_cancel},
            )
        )
        db.add(
            MaskFormatImport(
                id=batch_id,
                project_id=project_id,
                requested_by_id=user_id,
                async_job_id=job_id,
                format_id=format_id,
                status="pending",
                staged_object_key=f"staged/{tag}.json",
                staged_sha256=staged_sha,
                adapter_version="1.0.0",
                manifest_version="1",
                plan_digest=plan.plan_digest,
                mapping_digest=plan.mapping_digest,
                options_digest=plan.options_digest,
                plan_json=plan.model_dump(mode="json"),
                mapping_json=mapping,
                options_json=options,
                token_hash=hashlib.sha256(f"tok-{tag}".encode()).hexdigest(),
                receipt_expires_at=datetime.now(timezone.utc) + timedelta(hours=1),
                result_json={"items": initial_items},
            )
        )
        await db.commit()
    return batch_id, job_id, project_id, user_id, format_id, task_ids


@pytest.fixture()
def test_session_factory(test_engine) -> async_sessionmaker[AsyncSession]:
    return async_sessionmaker(test_engine, class_=AsyncSession, expire_on_commit=False)


@pytest.fixture()
def format_server(monkeypatch: pytest.MonkeyPatch):
    token = "pr04b-test-token-0123456789abcdef0123456789abcdef"
    fernet_key = Fernet.generate_key().decode("ascii")
    monkeypatch.setattr(settings, "format_adapter_encryption_key", fernet_key)
    monkeypatch.setattr(settings, "format_adapter_host_allowlist", [LAN_BIND_IP])
    monkeypatch.setattr(
        settings, "format_adapter_allow_insecure_http_hosts", [LAN_BIND_IP]
    )
    server = _CountingFormatServer(token)
    endpoint = server.start()
    try:
        yield server, endpoint, token, fernet_key
    finally:
        server.stop()


@pytest.mark.asyncio
async def test_100_items_parses_once_in_worker_and_commits_all_annotations(
    test_session_factory: async_sessionmaker[AsyncSession],
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
    format_server: tuple[_CountingFormatServer, str, str, str],
) -> None:
    server, endpoint, token, fernet_key = format_server
    batch_id, job_id, project_id, _user_id, _format_id, _task_ids = await _setup_batch(
        test_session_factory,
        tmp_path=tmp_path,
        monkeypatch=monkeypatch,
        endpoint_url=endpoint,
        token=token,
        fernet_key=fernet_key,
        item_count=100,
        mapping={"vehicle": "car"},
    )
    assert len(server.parse_requests) == 1
    assert server.parse_requests[0]["mapping"] == {"vehicle": "car"}

    server.reset()
    await run_mask_format_import(
        str(batch_id), "celery-100", session_factory=test_session_factory
    )
    assert len(server.parse_requests) == 1
    assert server.parse_requests[0]["mapping"] == {"vehicle": "car"}
    assert server.parse_requests[0]["media_type"] == "image"

    async with test_session_factory() as db:
        batch = await db.get(MaskFormatImport, batch_id)
        job = await db.get(AsyncJob, job_id)
        ann_count = (
            await db.execute(
                select(func.count(Annotation.id))
                .join(Task)
                .where(Task.project_id == project_id)
            )
        ).scalar_one()
    assert batch is not None and batch.status == "completed"
    assert job is not None and job.status == "completed"
    assert ann_count == 100
    assert len(batch.result_json["items"]) == 100
    assert all(
        row["status"] == "committed" for row in batch.result_json["items"].values()
    )


@pytest.mark.asyncio
@pytest.mark.parametrize(
    "mode", ["all_skipped", "all_already_committed", "pre_cancelled"]
)
async def test_zero_worker_parse_calls_when_no_item_needs_commit(
    mode: str,
    test_session_factory: async_sessionmaker[AsyncSession],
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
    format_server: tuple[_CountingFormatServer, str, str, str],
) -> None:
    server, endpoint, token, fernet_key = format_server
    batch_id, job_id, _project_id, _user_id, _format_id, _task_ids = await _setup_batch(
        test_session_factory,
        tmp_path=tmp_path,
        monkeypatch=monkeypatch,
        endpoint_url=endpoint,
        token=token,
        fernet_key=fernet_key,
        item_count=5,
        empty_annotations=(mode == "all_skipped"),
        pre_commit_count=(5 if mode == "all_already_committed" else 0),
        pre_cancel=(mode == "pre_cancelled"),
    )
    server.reset()
    await run_mask_format_import(
        str(batch_id), f"celery-{mode}", session_factory=test_session_factory
    )
    assert len(server.parse_requests) == 0

    async with test_session_factory() as db:
        batch = await db.get(MaskFormatImport, batch_id)
        job = await db.get(AsyncJob, job_id)
    assert batch is not None and job is not None
    if mode == "pre_cancelled":
        assert batch.status == "cancelled"
        assert job.status == "cancelled"
    else:
        assert batch.status == "completed"


@pytest.mark.asyncio
async def test_parse_failure_aborts_batch_after_single_attempt(
    test_session_factory: async_sessionmaker[AsyncSession],
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
    format_server: tuple[_CountingFormatServer, str, str, str],
) -> None:
    server, endpoint, token, fernet_key = format_server
    batch_id, job_id, project_id, _user_id, _format_id, _task_ids = await _setup_batch(
        test_session_factory,
        tmp_path=tmp_path,
        monkeypatch=monkeypatch,
        endpoint_url=endpoint,
        token=token,
        fernet_key=fernet_key,
        item_count=10,
    )
    server.reset()
    server.fail_parse = True

    with pytest.raises(RuntimeError, match="format_adapter_parse_failed"):
        await run_mask_format_import(
            str(batch_id), "celery-parse-fail", session_factory=test_session_factory
        )

    assert len(server.parse_requests) == 1
    async with test_session_factory() as db:
        batch = await db.get(MaskFormatImport, batch_id)
        job = await db.get(AsyncJob, job_id)
        ann_count = (
            await db.execute(
                select(func.count(Annotation.id))
                .join(Task)
                .where(Task.project_id == project_id)
            )
        ).scalar_one()
    assert batch is not None and batch.status == "failed"
    assert job is not None and job.status == "failed"
    assert ann_count == 0


@pytest.mark.asyncio
async def test_per_item_failure_keeps_single_parse_and_commits_other_items(
    test_session_factory: async_sessionmaker[AsyncSession],
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
    format_server: tuple[_CountingFormatServer, str, str, str],
) -> None:
    server, endpoint, token, fernet_key = format_server
    batch_id, job_id, project_id, _user_id, _format_id, task_ids = await _setup_batch(
        test_session_factory,
        tmp_path=tmp_path,
        monkeypatch=monkeypatch,
        endpoint_url=endpoint,
        token=token,
        fernet_key=fernet_key,
        item_count=8,
    )
    async with test_session_factory() as db:
        await db.execute(delete(Task).where(Task.id == task_ids[3]))
        await db.commit()

    server.reset()
    await run_mask_format_import(
        str(batch_id), "celery-item-fail", session_factory=test_session_factory
    )
    assert len(server.parse_requests) == 1

    async with test_session_factory() as db:
        batch = await db.get(MaskFormatImport, batch_id)
        job = await db.get(AsyncJob, job_id)
        ann_count = (
            await db.execute(
                select(func.count(Annotation.id))
                .join(Task)
                .where(Task.project_id == project_id)
            )
        ).scalar_one()
    assert batch is not None and batch.status == "partial"
    assert job is not None and job.status == "completed"
    assert ann_count == 7
    assert batch.result_json["items"]["3"]["status"] == "failed"


@pytest.mark.asyncio
async def test_mid_batch_cancel_stops_without_reparse(
    test_session_factory: async_sessionmaker[AsyncSession],
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
    format_server: tuple[_CountingFormatServer, str, str, str],
) -> None:
    server, endpoint, token, fernet_key = format_server
    batch_id, job_id, project_id, _user_id, _format_id, _task_ids = await _setup_batch(
        test_session_factory,
        tmp_path=tmp_path,
        monkeypatch=monkeypatch,
        endpoint_url=endpoint,
        token=token,
        fernet_key=fernet_key,
        item_count=10,
    )
    orig_record = import_app.record_import_item_result
    recorded = 0

    async def _cancel_after_3(db, batch, key, item_result):
        nonlocal recorded
        await orig_record(db, batch, key, item_result)
        recorded += 1
        if recorded == 3:
            job = await db.get(AsyncJob, job_id)
            assert job is not None
            job.payload = {**(job.payload or {}), "cancel_requested": True}

    monkeypatch.setattr(import_app, "record_import_item_result", _cancel_after_3)
    server.reset()
    await run_mask_format_import(
        str(batch_id), "celery-cancel", session_factory=test_session_factory
    )
    assert len(server.parse_requests) == 1

    async with test_session_factory() as db:
        batch = await db.get(MaskFormatImport, batch_id)
        job = await db.get(AsyncJob, job_id)
        ann_count = (
            await db.execute(
                select(func.count(Annotation.id))
                .join(Task)
                .where(Task.project_id == project_id)
            )
        ).scalar_one()
    assert batch is not None and batch.status == "partial"
    assert job is not None and job.status == "cancelled"
    assert ann_count == 3


@pytest.mark.asyncio
async def test_mid_batch_disable_aborts_immediately_without_committing_more_items(
    test_session_factory: async_sessionmaker[AsyncSession],
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
    format_server: tuple[_CountingFormatServer, str, str, str],
) -> None:
    server, endpoint, token, fernet_key = format_server
    batch_id, _job_id, project_id, user_id, format_id, _task_ids = await _setup_batch(
        test_session_factory,
        tmp_path=tmp_path,
        monkeypatch=monkeypatch,
        endpoint_url=endpoint,
        token=token,
        fernet_key=fernet_key,
        item_count=8,
    )
    orig_record = import_app.record_import_item_result
    recorded = 0

    async def _disable_after_2(db, batch, key, item_result):
        nonlocal recorded
        await orig_record(db, batch, key, item_result)
        recorded += 1
        if recorded == 2:
            store = FormatAdapterStorePostgresData(db)
            await store.transition_plugin(
                {
                    "format_id": format_id,
                    "expected_revision": 1,
                    "target_status": "disabled",
                    "actor_id": str(user_id),
                }
            )

    monkeypatch.setattr(import_app, "record_import_item_result", _disable_after_2)
    server.reset()
    with pytest.raises(RuntimeError, match="unsupported format adapter"):
        await run_mask_format_import(
            str(batch_id), "celery-disable", session_factory=test_session_factory
        )

    assert len(server.parse_requests) == 1
    async with test_session_factory() as db:
        batch = await db.get(MaskFormatImport, batch_id)
        ann_count = (
            await db.execute(
                select(func.count(Annotation.id))
                .join(Task)
                .where(Task.project_id == project_id)
            )
        ).scalar_one()
    assert batch is not None and batch.status == "failed"
    assert ann_count == 2


@pytest.mark.asyncio
async def test_mid_batch_same_version_swap_aborts_and_never_calls_new_endpoint(
    test_session_factory: async_sessionmaker[AsyncSession],
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
    format_server: tuple[_CountingFormatServer, str, str, str],
) -> None:
    server, endpoint, token, fernet_key = format_server
    replacement = _CountingFormatServer(token)
    replacement_url = replacement.start()
    try:
        (
            batch_id,
            _job_id,
            project_id,
            user_id,
            format_id,
            _task_ids,
        ) = await _setup_batch(
            test_session_factory,
            tmp_path=tmp_path,
            monkeypatch=monkeypatch,
            endpoint_url=endpoint,
            token=token,
            fernet_key=fernet_key,
            item_count=8,
        )
        orig_progress = import_app.async_job_svc.update_progress
        swapped = False

        async def _swap_same_version_after_2(db, job_id_arg, pct):
            nonlocal swapped
            await orig_progress(db, job_id_arg, pct)
            if not swapped and pct >= 25:
                swapped = True
                async with test_session_factory() as admin_db:
                    await admin_db.execute(
                        text(
                            "UPDATE yoao_labeling_v1.format_adapter_plugins "
                            "SET endpoint_url = :endpoint, revision = revision + 1 "
                            "WHERE format_id = :fid"
                        ),
                        {"endpoint": replacement_url, "fid": format_id},
                    )
                    await admin_db.commit()

        monkeypatch.setattr(
            import_app.async_job_svc, "update_progress", _swap_same_version_after_2
        )
        server.reset()
        with pytest.raises(RuntimeError, match="format_adapter_installation_changed"):
            await run_mask_format_import(
                str(batch_id), "celery-swap", session_factory=test_session_factory
            )

        assert swapped is True
        assert len(server.parse_requests) == 1
        assert len(replacement.parse_requests) == 0
        async with test_session_factory() as db:
            batch = await db.get(MaskFormatImport, batch_id)
            ann_count = (
                await db.execute(
                    select(func.count(Annotation.id))
                    .join(Task)
                    .where(Task.project_id == project_id)
                )
            ).scalar_one()
        assert batch is not None and batch.status == "failed"
        assert ann_count == 2
    finally:
        replacement.stop()


@pytest.mark.asyncio
async def test_resume_after_interruption_parses_once_and_does_not_duplicate_committed_items(
    test_session_factory: async_sessionmaker[AsyncSession],
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
    format_server: tuple[_CountingFormatServer, str, str, str],
) -> None:
    server, endpoint, token, fernet_key = format_server
    batch_id, _job_id, project_id, _user_id, _format_id, _task_ids = await _setup_batch(
        test_session_factory,
        tmp_path=tmp_path,
        monkeypatch=monkeypatch,
        endpoint_url=endpoint,
        token=token,
        fernet_key=fernet_key,
        item_count=20,
        pre_commit_count=10,
    )
    server.reset()
    await run_mask_format_import(
        str(batch_id), "celery-resume", session_factory=test_session_factory
    )
    assert len(server.parse_requests) == 1

    async with test_session_factory() as db:
        batch = await db.get(MaskFormatImport, batch_id)
        ann_count = (
            await db.execute(
                select(func.count(Annotation.id))
                .join(Task)
                .where(Task.project_id == project_id)
            )
        ).scalar_one()
    assert batch is not None and batch.status == "completed"
    assert ann_count == 20


@pytest.mark.asyncio
async def test_prepared_execution_rejects_mismatched_media_type_or_mapping_key(
    test_session_factory: async_sessionmaker[AsyncSession],
    tmp_path: Path,
    format_server: tuple[_CountingFormatServer, str, str, str],
) -> None:
    _server, endpoint, token, fernet_key = format_server
    tag = uuid.uuid4().hex[:8]
    format_id = f"key-fmt-{tag}"
    user_id = uuid.uuid4()
    async with test_session_factory() as db:
        db.add(
            User(
                id=user_id,
                email=f"key-{tag}@example.com",
                name="KeyCheck",
                password_hash="!",
                role="super_admin",
                is_active=True,
            )
        )
        await db.flush()
        await _register_active_adapter(
            db,
            format_id=format_id,
            endpoint_url=endpoint,
            token=token,
            fernet_key=fernet_key,
            actor_id=user_id,
            media_types=["image", "video"],
        )
        await db.commit()
        adapter = await resolve_format_adapter(db, format_id)

    batch_id = uuid.uuid4()
    staged_file = tmp_path / f"{tag}.json"
    staged_file.write_bytes(b"{}")
    staged = StagedObject(
        object_key=f"staged/{tag}.json",
        sha256="a" * 64,
        local_path=str(staged_file),
        size_bytes=2,
    )
    wrong_key = ImportExecutionParseKey(
        batch_id=batch_id,
        staged_sha256="a" * 64,
        format_id=format_id,
        protocol_version=FORMAT_ADAPTER_PROTOCOL_V2,
        adapter_version="1.0.0",
        manifest_version="1",
        media_type="video",
        mapping_digest=canonical_digest({"a": "b"}),
        options_digest=canonical_digest({}),
        endpoint_url=endpoint,
        installation_id=adapter.execution_identity().installation_id,
        installation_revision=adapter.execution_identity().installation_revision,
    )
    prepared = PreparedImportExecution(
        key=wrong_key,
        items=(
            FormatAdapterParsedItem(
                media_path="frame.jpg",
                annotations=[],
            ),
        ),
    )
    from app.schemas.mask_format import MaskFormatPlan, MaskFormatPlanItem

    plan = MaskFormatPlan(
        format_id=format_id,
        direction="import",
        adapter_version="1.0.0",
        manifest_version="1",
        media_type="image",
        staged_object_key=staged.object_key,
        staged_sha256=staged.sha256,
        mapping_digest=canonical_digest({}),
        options_digest=canonical_digest({}),
        plan_digest="b" * 64,
        items=[
            MaskFormatPlanItem(
                item_id="c" * 64,
                task_id=uuid.uuid4(),
                media_path="frame.jpg",
                source_index=0,
                loss_class="lossless",
                estimated_objects=1,
                estimated_files=1,
                estimated_bytes=128,
            )
        ],
        loss_class="lossless",
        estimated_objects=1,
        estimated_files=1,
        estimated_bytes=128,
    )
    with pytest.raises(ValueError, match="format_adapter_execution_context_mismatch"):
        await adapter.execute_import_item(
            None,  # type: ignore[arg-type]
            project=FormatProjectContext(project_id=uuid.uuid4(), data_type="image"),
            staged=staged,
            plan=plan,
            item_index=0,
            operator_user_id=user_id,
            mapping={},
            options={},
            prepared_execution=prepared,
            batch_id=batch_id,
        )
