"""Regressions for fixture video derivative cleanup budget, client reuse and guards.

Exercises the real PostgreSQL locking, StorageOperation permits, foreign-key
checks, and scope guards on the verified disposable test database.
"""

from __future__ import annotations

import asyncio
import importlib.util
import io
import logging
from datetime import datetime, timedelta, timezone
from pathlib import Path
from types import SimpleNamespace
import time
import uuid

from fastapi import HTTPException
import pytest
from sqlalchemy import delete, select, text
from sqlalchemy.ext.asyncio import async_sessionmaker

from app.api.v1 import _test_seed as seed
from app.api.v1 import _test_seed_attachments as attachments
from app.api.v1._test_seed_attachments import FixtureScope
from app.db.models.dataset import Dataset, DatasetItem
from app.db.models.storage_maintenance import StorageOperation
from app.db.models.user import User
from app.db.models.video_derivative import VideoDerivativeOutput
from app.services import (
    dataset_assets,
    media_cache_storage,
    storage as storage_module,
    storage_access,
    video_derivative_objects as objects,
    video_derivative_storage as physical,
)
from app.services.storage_identity import LEGACY_LOCATION_ID, managed_storage_identity
from tests.factory import create_project, create_user


pytestmark = pytest.mark.asyncio
_ROOT = Path(__file__).resolve().parents[3]


def _storage_ref(output_id: uuid.UUID) -> dict:
    endpoint = media_cache_storage._runtime_endpoint()
    bucket = storage_module.storage_service.media_cache_bucket
    return {
        "schema": 2,
        "purpose": "media-cache",
        "location_id": str(LEGACY_LOCATION_ID),
        "config_revision": 1,
        "binding_generation": 1,
        "endpoint_url": endpoint,
        "bucket": bucket,
        "key_prefix": "",
        "prefix": f"video-derivatives/objects/{output_id}/",
        "storage_identity": managed_storage_identity(endpoint, bucket),
    }


def _inventory(storage_ref: dict, kind: str) -> dict:
    prefix = storage_ref["prefix"]
    objs = {prefix + "metadata.json": {"sha256": "c" * 64, "size_bytes": 17}}
    if kind == "chunk":
        objs[prefix + "chunk.mp4"] = {"sha256": "d" * 64, "size_bytes": 64}
    return {"schema": 1, "objects": objs}


async def _seed_video_namespace(
    maker,
    *,
    video_specs: list[tuple[str, int]],
    store: dict[tuple[str, str], bytes] | None = None,
):
    """Create one isolated dataset + video items + ready VideoDerivativeOutput rows."""
    suffix = uuid.uuid4().hex[:10]
    output_ids: list[uuid.UUID] = []
    item_ids: list[uuid.UUID] = []
    async with maker.begin() as db:
        await dataset_assets.ensure_legacy_bindings(db)
        await storage_access.ensure(db, LEGACY_LOCATION_ID)
        user = await create_user(
            db, "super_admin", f"vidclean-{suffix}@e2e.test", f"VidClean {suffix}"
        )
        project = await create_project(
            db,
            owner_id=user.id,
            name=f"VidClean {suffix}",
            type_key="video-track",
        )
        dataset = Dataset(
            display_id=f"DS-VC-{suffix}",
            name=f"VidClean DS {suffix}",
            data_type="video",
            created_by=user.id,
        )
        db.add(dataset)
        await db.flush()

        for file_name, chunk_count in video_specs:
            item = DatasetItem(
                dataset_id=dataset.id,
                file_name=file_name,
                file_path=f"e2e/vidclean/{suffix}/{file_name}",
                file_type="video",
                file_size=1024,
            )
            db.add(item)
            await db.flush()
            item_ids.append(item.id)

            meta_id = uuid.uuid4()
            meta_ref = _storage_ref(meta_id)
            meta_row = VideoDerivativeOutput(
                id=meta_id,
                dataset_item_id=item.id,
                kind="metadata",
                spec={"profile": "bench"},
                original_ref={
                    "schema": 1,
                    "location_id": str(LEGACY_LOCATION_ID),
                    "sha256": "b" * 64,
                },
                auth_ref={"schema": 1, "mode": "system"},
                metadata_output_id=None,
                storage_ref=meta_ref,
                state="pending",
            )
            db.add(meta_row)
            await db.flush()
            meta_row.state = "building"
            meta_row.lease_token = uuid.uuid4()
            meta_row.lease_expires_at = datetime.now(timezone.utc) + timedelta(
                minutes=10
            )
            await db.flush()
            meta_row.inventory = _inventory(meta_ref, "metadata")
            meta_row.result = {"video": {"fps": 30, "frame_count": 30}}
            meta_row.state = "ready"
            await db.flush()
            item.video_output_id = meta_id
            output_ids.append(meta_id)
            if store is not None:
                for key in meta_row.inventory["objects"]:
                    store[(meta_ref["bucket"], key)] = b"x" * 17

            chunk_rows = []
            for chunk_idx in range(chunk_count):
                chunk_id = uuid.uuid4()
                chunk_ref = _storage_ref(chunk_id)
                chunk_row = VideoDerivativeOutput(
                    id=chunk_id,
                    dataset_item_id=item.id,
                    kind="chunk",
                    spec={"chunk_id": chunk_idx},
                    original_ref={
                        "schema": 1,
                        "location_id": str(LEGACY_LOCATION_ID),
                        "sha256": "b" * 64,
                    },
                    auth_ref={"schema": 1, "mode": "system"},
                    metadata_output_id=meta_id,
                    storage_ref=chunk_ref,
                    state="pending",
                )
                chunk_rows.append((chunk_row, chunk_ref))
                output_ids.append(chunk_id)
            db.add_all([row for row, _ in chunk_rows])
            await db.flush()
            expires = datetime.now(timezone.utc) + timedelta(minutes=10)
            for chunk_row, _ in chunk_rows:
                chunk_row.state = "building"
                chunk_row.lease_token = uuid.uuid4()
                chunk_row.lease_expires_at = expires
            await db.flush()
            for chunk_row, chunk_ref in chunk_rows:
                chunk_row.inventory = _inventory(chunk_ref, "chunk")
                chunk_row.result = {"chunk_id": chunk_row.spec["chunk_id"]}
                chunk_row.state = "ready"
                if store is not None:
                    for key in chunk_row.inventory["objects"]:
                        store[(chunk_ref["bucket"], key)] = b"y" * 17
            await db.flush()

        scope = FixtureScope(
            project_ids=(project.id,),
            user_ids=(user.id,),
            annotation_ids=(),
            task_ids=(),
            dataset_ids=(dataset.id,),
        )
        return {
            "scope": scope,
            "user_id": user.id,
            "project_id": project.id,
            "dataset_id": dataset.id,
            "item_ids": tuple(sorted(item_ids)),
            "output_ids": tuple(output_ids),
        }


async def _drop_video_namespace(maker, ns: dict) -> None:
    async with maker.begin() as db:
        await db.execute(
            text(
                "UPDATE dataset_items SET video_output_id = NULL, "
                "video_building_output_id = NULL WHERE dataset_id = :ds"
            ),
            {"ds": ns["dataset_id"]},
        )
        await db.execute(
            text(
                "UPDATE video_derivative_outputs SET state = 'retiring' "
                "WHERE dataset_item_id = ANY(:items) AND state NOT IN ('retiring', 'deleted')"
            ),
            {"items": list(ns["item_ids"])},
        )
        await db.execute(
            text(
                "UPDATE video_derivative_outputs SET state = 'deleted' "
                "WHERE dataset_item_id = ANY(:items) AND state = 'retiring'"
            ),
            {"items": list(ns["item_ids"])},
        )
        await db.execute(
            delete(VideoDerivativeOutput).where(
                VideoDerivativeOutput.dataset_item_id.in_(ns["item_ids"])
            )
        )
        await db.execute(
            delete(DatasetItem).where(DatasetItem.dataset_id == ns["dataset_id"])
        )
        await db.execute(delete(Dataset).where(Dataset.id == ns["dataset_id"]))
        await db.execute(
            text("DELETE FROM projects WHERE id = :pid"), {"pid": ns["project_id"]}
        )
        await db.execute(delete(User).where(User.id == ns["user_id"]))


class _FakeS3Client:
    def __init__(self, endpoint_url: str, store: dict[tuple[str, str], bytes], events):
        self.meta = SimpleNamespace(
            endpoint_url=endpoint_url,
            config=SimpleNamespace(retries={"total_max_attempts": 1}),
        )
        self._store = store
        self._events = events
        self.closed = False

    def list_objects_v2(self, *, Bucket, Prefix, MaxKeys=1000, ContinuationToken=None):
        contents = [
            {"Key": key, "Size": len(data)}
            for (bucket, key), data in sorted(self._store.items())
            if bucket == Bucket and key.startswith(Prefix)
        ]
        return {
            "ResponseMetadata": {"HTTPStatusCode": 200},
            "Contents": contents,
            "IsTruncated": False,
        }

    def delete_object(self, *, Bucket, Key):
        self._store.pop((Bucket, Key), None)
        return {"ResponseMetadata": {"HTTPStatusCode": 204}}

    def close(self):
        self.closed = True
        self._events.append("client_closed")


def _install_fake_direct_storage(
    monkeypatch,
    store: dict[tuple[str, str], bytes],
    *,
    per_delete_delay: float = 0.0,
):
    endpoint = media_cache_storage._runtime_endpoint()
    events: list[str] = []
    created_configs: list[object] = []
    created_clients: list[_FakeS3Client] = []

    class _FakeStorageService:
        def __init__(self, *, client_config=None):
            created_configs.append(client_config)
            events.append("client_created")
            self.client = _FakeS3Client(endpoint, store, events)
            created_clients.append(self.client)
            self.media_cache_bucket = storage_module.storage_service.media_cache_bucket

    monkeypatch.setattr(storage_module, "StorageService", _FakeStorageService)
    real_delete_output = physical.delete_output
    if per_delete_delay > 0:

        def delayed_delete(storage, output, **kwargs):
            time.sleep(per_delete_delay)
            return real_delete_output(storage, output, **kwargs)

        monkeypatch.setattr(physical, "delete_output", delayed_delete)

    real_settle = storage_access.Permit._settle

    async def tracked_settle(self):
        result = await real_settle(self)
        events.append(f"permit_settled:{self.id}")
        return result

    monkeypatch.setattr(storage_access.Permit, "_settle", tracked_settle)
    return events, created_configs, created_clients


async def test_126_outputs_slow_physical_delete_exceeding_5s_succeeds_and_reuses_client(
    test_engine, monkeypatch
):
    """126 outputs with >5s total physical delete succeed under zero contention and reuse 1 client."""
    maker = async_sessionmaker(test_engine, expire_on_commit=False)
    store: dict[tuple[str, str], bytes] = {}
    ns = await _seed_video_namespace(
        maker,
        video_specs=[("1080p-30.mp4", 31), ("1080p-60.mp4", 61), ("4k-30.mp4", 31)],
        store=store,
    )
    assert len(ns["output_ids"]) == 126
    assert len(store) == 3 + 123 * 2

    events, created_configs, created_clients = _install_fake_direct_storage(
        monkeypatch, store, per_delete_delay=0.045
    )

    async def resolve(_session):
        return ns["scope"]

    try:
        t0 = time.monotonic()
        async with maker() as db:
            plan = await seed._prepare_fixture_video_cleanup(db, ns["scope"])
            assert len(plan.receipts) == 126
            await seed._delete_fixture_video_objects(db, plan, resolve)
            await seed._finalize_fixture_video_cleanup(db, plan, resolve)
            await db.commit()
        elapsed = time.monotonic() - t0
        assert elapsed > seed.FIXTURE_VIDEO_DRAIN_SECONDS

        assert len(created_clients) == 1
        assert created_clients[0].closed is True
        assert getattr(created_configs[0], "retries", None) == {
            "total_max_attempts": 1,
            "mode": "standard",
        }
        assert events.index("client_closed") < len(events) - 1
        assert events[-1].startswith("permit_settled:")

        assert store == {}
        async with maker() as check_db:
            remaining = await check_db.scalar(
                select(text("count(*)"))
                .select_from(VideoDerivativeOutput)
                .where(VideoDerivativeOutput.dataset_item_id.in_(ns["item_ids"]))
            )
            assert remaining == 0
            open_ops = await check_db.scalar(
                select(text("count(*)"))
                .select_from(StorageOperation)
                .where(
                    StorageOperation.purpose.like("video_derivative_%"),
                )
            )
            assert open_ops == 0
    finally:
        await _drop_video_namespace(maker, ns)


@pytest.mark.parametrize("kind", ["source", "output"])
async def test_active_storage_operation_fails_closed_within_bounded_budget(
    test_engine, monkeypatch, kind
):
    maker = async_sessionmaker(test_engine, expire_on_commit=False)
    ns = await _seed_video_namespace(maker, video_specs=[("active-op.mp4", 1)])
    monkeypatch.setattr(seed, "FIXTURE_VIDEO_DRAIN_SECONDS", 0.25)
    purpose = (
        seed.FIXTURE_VIDEO_SOURCE_PURPOSE
        if kind == "source"
        else objects.purpose(ns["output_ids"][0])
    )
    try:
        async with maker() as permit_db:
            permit = await storage_access.acquire(
                permit_db, LEGACY_LOCATION_ID, purpose
            )
        async with permit:
            t0 = time.monotonic()
            async with maker() as db:
                with pytest.raises(HTTPException) as exc_info:
                    await seed._prepare_fixture_video_cleanup(db, ns["scope"])
            elapsed = time.monotonic() - t0
            assert exc_info.value.status_code == 409
            assert exc_info.value.detail == {
                "code": "e2e_seed_video_operation_unsettled"
            }
            assert 0.2 <= elapsed < 2.0
    finally:
        await _drop_video_namespace(maker, ns)


async def test_external_for_update_lock_fails_closed_with_sanitized_pg_lock_timeout_log(
    test_engine, monkeypatch, caplog
):
    maker = async_sessionmaker(test_engine, expire_on_commit=False)
    store: dict[tuple[str, str], bytes] = {}
    ns = await _seed_video_namespace(
        maker, video_specs=[("locked.mp4", 1)], store=store
    )
    _install_fake_direct_storage(monkeypatch, store)
    monkeypatch.setattr(seed, "FIXTURE_VIDEO_DRAIN_SECONDS", 0.25)

    async def resolve(_session):
        return ns["scope"]

    try:
        async with maker() as db:
            plan = await seed._prepare_fixture_video_cleanup(db, ns["scope"])
            locked_id = plan.receipts[0].id
            async with maker() as holder:
                await holder.execute(
                    text(
                        "SELECT set_config('application_name', 'yoao-lock-holder', true)"
                    )
                )
                await holder.execute(
                    select(VideoDerivativeOutput.id)
                    .where(VideoDerivativeOutput.id == locked_id)
                    .with_for_update()
                )
                with caplog.at_level(logging.WARNING, logger="anno-api.seed_cleanup"):
                    t0 = time.monotonic()
                    with pytest.raises(HTTPException) as exc_info:
                        await seed._delete_fixture_video_objects(db, plan, resolve)
                    elapsed = time.monotonic() - t0
                await holder.rollback()

        assert exc_info.value.status_code == 409
        assert exc_info.value.detail == {"code": "e2e_seed_video_cleanup_busy"}
        assert 0.2 <= elapsed < 2.5
        messages = [
            record.getMessage()
            for record in caplog.records
            if record.name == "anno-api.seed_cleanup"
        ]
        assert any(
            "phase=delete_pre_guard" in msg
            and "reason=pg_lock_timeout" in msg
            and "sqlstate=55P03" in msg
            and "blocking_pid_count=1" in msg
            and "blocking_states=idle_in_transaction" in msg
            and "blocking_app_names=yoao-lock-holder" in msg
            for msg in messages
        ), messages
        assert all("SELECT" not in msg and "FOR UPDATE" not in msg for msg in messages)
    finally:
        await _drop_video_namespace(maker, ns)


async def test_finalize_lock_conflict_keeps_video_busy_code_under_attachments_finalize(
    test_engine, monkeypatch, caplog
):
    """55P03 in _finalize_fixture_video_cleanup must not be remapped to attachment busy."""
    maker = async_sessionmaker(test_engine, expire_on_commit=False)
    store: dict[tuple[str, str], bytes] = {}
    ns = await _seed_video_namespace(
        maker, video_specs=[("finalize-lock.mp4", 1)], store=store
    )
    _install_fake_direct_storage(monkeypatch, store)
    monkeypatch.setattr(seed, "FIXTURE_VIDEO_DRAIN_SECONDS", 0.25)

    async def resolve(_session):
        return ns["scope"]

    try:
        async with maker() as db:
            att_plan = await attachments.prepare(db, ns["scope"])
            video_plan = await seed._prepare_fixture_video_cleanup(db, ns["scope"])
            await seed._delete_fixture_video_objects(db, video_plan, resolve)
            await db.commit()

            locked_id = video_plan.receipts[0].id
            async with maker() as holder:
                await holder.execute(
                    select(VideoDerivativeOutput.id)
                    .where(VideoDerivativeOutput.id == locked_id)
                    .with_for_update()
                )
                with caplog.at_level(logging.WARNING, logger="anno-api.seed_cleanup"):
                    with pytest.raises(HTTPException) as exc_info:
                        await attachments.finalize(
                            db,
                            att_plan,
                            resolve,
                            before_gate=lambda: seed._finalize_fixture_video_cleanup(
                                db, video_plan, resolve
                            ),
                        )
                await holder.rollback()
            await db.rollback()

        assert exc_info.value.status_code == 409
        assert exc_info.value.detail == {"code": "e2e_seed_video_cleanup_busy"}
        assert any(
            "phase=finalize" in r.getMessage()
            and "reason=pg_lock_timeout" in r.getMessage()
            and "sqlstate=55P03" in r.getMessage()
            for r in caplog.records
            if r.name == "anno-api.seed_cleanup"
        )
    finally:
        await _drop_video_namespace(maker, ns)


async def test_foreign_reference_scope_owner_and_state_mutations_fail_closed(
    test_engine, monkeypatch
):
    maker = async_sessionmaker(test_engine, expire_on_commit=False)
    store: dict[tuple[str, str], bytes] = {}
    ns = await _seed_video_namespace(
        maker, video_specs=[("guards.mp4", 1)], store=store
    )
    other = await _seed_video_namespace(maker, video_specs=[("foreign.mp4", 0)])
    _install_fake_direct_storage(monkeypatch, store)

    try:
        async with maker.begin() as db:
            await db.execute(
                text(
                    "UPDATE dataset_items SET video_output_id = :oid WHERE id = :item"
                ),
                {"oid": ns["output_ids"][0], "item": other["item_ids"][0]},
            )
        async with maker() as db:
            with pytest.raises(HTTPException) as exc_info:
                await seed._prepare_fixture_video_cleanup(db, ns["scope"])
            assert exc_info.value.status_code == 409
            assert exc_info.value.detail == {"code": "e2e_seed_video_foreign_reference"}
        async with maker.begin() as db:
            await db.execute(
                text(
                    "UPDATE dataset_items SET video_output_id = NULL WHERE id = :item"
                ),
                {"item": other["item_ids"][0]},
            )

        async with maker() as db:
            plan = await seed._prepare_fixture_video_cleanup(db, ns["scope"])
            with pytest.raises(HTTPException) as exc_info:
                await seed._delete_fixture_video_objects(
                    db, plan, lambda _s: asyncio.sleep(0, result=FixtureScope())
                )
            assert exc_info.value.status_code == 409
            assert exc_info.value.detail == {"code": "e2e_seed_video_scope_changed"}

        chunk_receipt = next(r for r in plan.receipts if r.kind == "chunk")
        async with maker.begin() as db:
            await db.execute(
                text(
                    "UPDATE video_derivative_outputs SET state = 'deleted' WHERE id = :oid"
                ),
                {"oid": chunk_receipt.id},
            )
        async with maker() as db:
            with pytest.raises(HTTPException) as exc_info:
                await seed._delete_fixture_video_objects(
                    db, plan, lambda _s: asyncio.sleep(0, result=ns["scope"])
                )
            assert exc_info.value.status_code == 409
            assert exc_info.value.detail == {"code": "e2e_seed_video_owner_changed"}

        extra_id = uuid.uuid4()
        extra_ref = _storage_ref(extra_id)
        async with maker.begin() as db:
            extra = VideoDerivativeOutput(
                id=extra_id,
                dataset_item_id=ns["item_ids"][0],
                kind="chunk",
                spec={"chunk_id": 999},
                original_ref={
                    "schema": 1,
                    "location_id": str(LEGACY_LOCATION_ID),
                    "sha256": "b" * 64,
                },
                auth_ref={"schema": 1, "mode": "system"},
                metadata_output_id=ns["output_ids"][0],
                storage_ref=extra_ref,
                state="pending",
            )
            db.add(extra)
            await db.flush()
            extra.state = "building"
            extra.lease_token = uuid.uuid4()
            extra.lease_expires_at = datetime.now(timezone.utc) + timedelta(minutes=10)
            await db.flush()
            await db.execute(
                text(
                    "UPDATE video_derivative_outputs SET state = 'deleted' WHERE id = :oid"
                ),
                {"oid": chunk_receipt.id},
            )
            await db.execute(
                delete(VideoDerivativeOutput).where(
                    VideoDerivativeOutput.id == chunk_receipt.id
                )
            )
        async with maker() as db:
            subset_plan = seed._FixtureVideoCleanup(
                scope=ns["scope"],
                item_ids=ns["item_ids"],
                receipts=tuple(r for r in plan.receipts if r.id != chunk_receipt.id),
                exact=False,
            )
            with pytest.raises(HTTPException) as exc_info:
                await seed._finalize_fixture_video_cleanup(
                    db, subset_plan, lambda _s: asyncio.sleep(0, result=ns["scope"])
                )
            assert exc_info.value.status_code == 409
            assert exc_info.value.detail == {"code": "e2e_seed_video_owner_changed"}
    finally:
        await _drop_video_namespace(maker, other)
        await _drop_video_namespace(maker, ns)


async def test_physical_budget_exhausted_fails_closed_without_hanging(
    test_engine, monkeypatch, caplog
):
    maker = async_sessionmaker(test_engine, expire_on_commit=False)
    store: dict[tuple[str, str], bytes] = {}
    ns = await _seed_video_namespace(
        maker, video_specs=[("phys-limit.mp4", 1)], store=store
    )
    _install_fake_direct_storage(monkeypatch, store)
    try:
        async with maker() as db:
            plan = await seed._prepare_fixture_video_cleanup(db, ns["scope"])
            plan.physical_deadline = asyncio.get_running_loop().time() - 1.0
            with caplog.at_level(logging.WARNING, logger="anno-api.seed_cleanup"):
                with pytest.raises(HTTPException) as exc_info:
                    await seed._delete_fixture_video_objects(
                        db, plan, lambda _s: asyncio.sleep(0, result=ns["scope"])
                    )
        assert exc_info.value.status_code == 409
        assert exc_info.value.detail == {"code": "e2e_seed_video_cleanup_busy"}
        assert any(
            "phase=delete_physical" in r.getMessage()
            and "reason=physical_budget_exhausted" in r.getMessage()
            and "sqlstate=none" in r.getMessage()
            for r in caplog.records
            if r.name == "anno-api.seed_cleanup"
        )
    finally:
        await _drop_video_namespace(maker, ns)


async def test_neighbor_namespace_database_and_objects_remain_untouched(
    test_engine, monkeypatch
):
    maker = async_sessionmaker(test_engine, expire_on_commit=False)
    store: dict[tuple[str, str], bytes] = {}
    ns_a = await _seed_video_namespace(
        maker, video_specs=[("ns-a.mp4", 3)], store=store
    )
    ns_b = await _seed_video_namespace(
        maker, video_specs=[("ns-b.mp4", 3)], store=store
    )
    b_keys_before = {
        key: bytes(val)
        for key, val in store.items()
        if any(str(oid) in key[1] for oid in ns_b["output_ids"])
    }
    assert len(b_keys_before) == 1 + 3 * 2
    _install_fake_direct_storage(monkeypatch, store)

    try:
        async with maker() as db:
            plan_a = await seed._prepare_fixture_video_cleanup(db, ns_a["scope"])
            await seed._delete_fixture_video_objects(
                db, plan_a, lambda _s: asyncio.sleep(0, result=ns_a["scope"])
            )
            await seed._finalize_fixture_video_cleanup(
                db, plan_a, lambda _s: asyncio.sleep(0, result=ns_a["scope"])
            )
            await db.commit()

        async with maker() as check_db:
            a_left = await check_db.scalar(
                select(text("count(*)"))
                .select_from(VideoDerivativeOutput)
                .where(VideoDerivativeOutput.dataset_item_id.in_(ns_a["item_ids"]))
            )
            b_rows = list(
                await check_db.scalars(
                    select(VideoDerivativeOutput).where(
                        VideoDerivativeOutput.dataset_item_id.in_(ns_b["item_ids"])
                    )
                )
            )
            assert a_left == 0
            assert len(b_rows) == 4
            assert all(row.state == "ready" for row in b_rows)

        assert store == b_keys_before
    finally:
        await _drop_video_namespace(maker, ns_a)
        await _drop_video_namespace(maker, ns_b)


async def test_seed_request_configures_stderr_handler_even_when_root_uses_stdout(
    monkeypatch,
):
    import sys

    spec = importlib.util.spec_from_file_location(
        "seed_request_logging_check",
        _ROOT / "apps/web/e2e/fixtures/seed-request.py",
    )
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)

    fake_stderr = io.StringIO()
    fake_stdout = io.StringIO()
    logger = logging.getLogger("anno-api.seed_cleanup")
    old_handlers = list(logger.handlers)
    old_level = logger.level
    old_propagate = logger.propagate
    root = logging.getLogger()
    old_root_handlers = list(root.handlers)
    try:
        logger.handlers.clear()
        root.handlers[:] = [logging.StreamHandler(fake_stdout)]
        monkeypatch.setattr(sys, "stderr", fake_stderr)
        module._configure_seed_cleanup_logging()
        logger.warning(
            "fixture_video_cleanup_busy phase=finalize reason=pg_lock_timeout"
        )
        assert (
            "fixture_video_cleanup_busy phase=finalize reason=pg_lock_timeout"
            in fake_stderr.getvalue()
        )
        assert fake_stdout.getvalue() == ""
    finally:
        logger.handlers[:] = old_handlers
        logger.setLevel(old_level)
        logger.propagate = old_propagate
        root.handlers[:] = old_root_handlers
