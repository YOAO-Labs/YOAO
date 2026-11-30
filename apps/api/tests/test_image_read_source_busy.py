"""Real PostgreSQL lock-contention regressions for read-only task image reads."""

from __future__ import annotations

import asyncio
from datetime import datetime, timedelta, timezone
import hashlib
import json
from types import SimpleNamespace
import uuid

from fastapi import HTTPException, Request
import pytest
from sqlalchemy import text
from sqlalchemy.ext.asyncio import AsyncSession, async_sessionmaker

from yoao_assets_images import contract as image_contract
from yoao_assets_images.policy import ImagePolicy
from app.api.v1.tasks import list as tasks_list_api
from app.db.models.dataset import Dataset, DatasetItem
from app.db.models.project_member import ProjectMember
from app.db.models.task import Task
from app.services import assets_images, image_pyramid_originals
from app.services.content_snapshot import ContentError
from app.services.identity_contracts import IdentityActorFacts
from app.services.original_sources import OriginalSource, TaskRelation
from tests.factory import create_project
from tests.test_identity_auth_native import _cleanup, _seed

pytestmark = pytest.mark.asyncio


class _FakeImageStorage:
    """In-memory object-store boundary; all SQL locks and calls hit real Postgres."""

    def __init__(self, identity: image_contract.ObjectIdentity) -> None:
        self.identity = identity
        self.signed: list[str] = []

    def bind_original(self, _permit):
        return self

    async def head_source(self, _source) -> image_contract.ObjectIdentity:
        return self.identity

    async def sign_source(self, source, _expires_in: int = 3600) -> str:
        url = f"https://storage.test/{source.file_path}?sig=ok"
        self.signed.append(url)
        return url

    async def head_cache(self, _key: str) -> image_contract.ObjectIdentity | None:
        return self.identity

    async def sign_cache(self, key: str, _expires_in: int = 3600) -> str:
        return f"https://storage.test/cache/{key}?sig=ok"


def _actor_facts(seeded: dict, *, role: str) -> IdentityActorFacts:
    return IdentityActorFacts(
        id=seeded["actor_id"],
        email=f"issue223-{seeded['actor_id'].hex[:8]}@example.test",
        name="Issue 223 fixture",
        role=role,
        is_active=True,
    )


async def _seed_task_world(
    test_engine,
    *,
    standalone_task: bool = False,
    observed_identity: dict | None = None,
    thumbnail_path: str | None = None,
):
    maker = async_sessionmaker(test_engine, class_=AsyncSession, expire_on_commit=False)
    owner = await _seed(test_engine, create_key=False, role="super_admin")
    annotator = await _seed(test_engine, create_key=False, role="employee")
    stranger = await _seed(test_engine, create_key=False, role="employee")
    dataset_id = None if standalone_task else uuid.uuid4()
    item_id = None if standalone_task else uuid.uuid4()
    task_id = uuid.uuid4()
    file_path = f"issue223/{task_id}.png"
    async with maker.begin() as db:
        project = await create_project(db, owner_id=owner["actor_id"])
        project_id = project.id
        db.add(
            ProjectMember(
                project_id=project_id,
                user_id=annotator["actor_id"],
                role="annotator",
                assigned_by=owner["actor_id"],
            )
        )
        if not standalone_task:
            db.add(
                Dataset(
                    id=dataset_id,
                    display_id=f"DS-223-{dataset_id.hex[:10]}",
                    name="Issue 223 dataset",
                    data_type="image",
                    created_by=owner["actor_id"],
                )
            )
            await db.flush()
            db.add(
                DatasetItem(
                    id=item_id,
                    dataset_id=dataset_id,
                    file_name="sample.png",
                    file_path=file_path,
                    file_type="image",
                    file_size=128,
                    width=64,
                    height=48,
                    media_object_identity=observed_identity,
                    thumbnail_path=thumbnail_path,
                    blurhash="L6PZfSi_.AyE_3t7t7R**0o#DgR4" if thumbnail_path else None,
                    media_materialized_generation=1 if thumbnail_path else 0,
                )
            )
            await db.flush()
        db.add(
            Task(
                id=task_id,
                project_id=project_id,
                display_id=f"T-223-{task_id.hex[:10]}",
                file_name="sample.png",
                file_path=file_path,
                file_type="image",
                status="pending",
                assignee_id=annotator["actor_id"],
                dataset_item_id=item_id,
                media_source_generation=1,
                media_object_identity=observed_identity if standalone_task else None,
                media_source_drifted=False,
                thumbnail_path=thumbnail_path if standalone_task else None,
                blurhash=(
                    "L6PZfSi_.AyE_3t7t7R**0o#DgR4"
                    if standalone_task and thumbnail_path
                    else None
                ),
            )
        )
    return SimpleNamespace(
        maker=maker,
        owner=owner,
        annotator=annotator,
        stranger=stranger,
        project_id=project_id,
        dataset_id=dataset_id,
        item_id=item_id,
        task_id=task_id,
        file_path=file_path,
    )


async def _cleanup_task_world(test_engine, world) -> None:
    maker = world.maker
    async with maker.begin() as db:
        await db.execute(
            text("DELETE FROM public.asset_image_jobs WHERE owner_id = :id"),
            {"id": world.item_id or world.task_id},
        )
        await db.execute(
            text("DELETE FROM public.tasks WHERE id = :id"),
            {"id": world.task_id},
        )
        if world.dataset_id is not None:
            await db.execute(
                text("DELETE FROM public.datasets WHERE id = :id"),
                {"id": world.dataset_id},
            )
        await db.execute(
            text("DELETE FROM public.projects WHERE id = :id"),
            {"id": world.project_id},
        )
    await _cleanup(test_engine, world.stranger)
    await _cleanup(test_engine, world.annotator)
    await _cleanup(test_engine, world.owner)


def _patch_storage(monkeypatch, *, byte_size: int = 128) -> _FakeImageStorage:
    identity = image_contract.ObjectIdentity(etag="etag-223", byte_size=byte_size)
    storage = _FakeImageStorage(identity)
    monkeypatch.setattr(assets_images.settings, "assets_media_url", "")
    monkeypatch.setattr(assets_images.settings, "assets_image_executor", "split")
    monkeypatch.setattr(
        assets_images,
        "image_storage",
        lambda *, control=False, native_writer=False: storage,
    )
    return storage


async def test_get_task_succeeds_while_worker_claims_image_job(
    test_engine, monkeypatch
):
    observed = {"etag": "etag-223", "byte_size": 128, "version_id": None}
    world = await _seed_task_world(test_engine, observed_identity=observed)
    _patch_storage(monkeypatch)
    prepare = text(
        "SELECT yoao_assets_v1.prepare_image_media("
        "CAST(:op AS uuid), CAST(:actor AS uuid), CAST(:task AS uuid), "
        "NULL::uuid, 'thumbnail', NULL::text, CAST(:policy AS jsonb), false)"
    )
    claim = text(
        "SELECT yoao_assets_v1.claim_image_media("
        "CAST(:worker AS uuid), CAST(:job AS uuid), 60, ARRAY['thumbnail']::text[])"
    )
    try:
        async with world.maker.begin() as prep_db:
            accepted = await prep_db.scalar(
                prepare,
                {
                    "op": uuid.uuid4(),
                    "actor": world.annotator["actor_id"],
                    "task": world.task_id,
                    "policy": json.dumps(ImagePolicy().model_dump(mode="json")),
                },
            )
            assert accepted["ok"] is True
            job_id = uuid.UUID(accepted["data"]["work"]["job_id"])

        async with world.maker() as worker_db, world.maker() as api_db:
            claimed = await worker_db.scalar(
                claim, {"worker": uuid.uuid4(), "job": job_id}
            )
            assert claimed["ok"] is True
            assert claimed["data"]["claim"] is not None

            task_out = await tasks_list_api.get_task(
                world.task_id,
                db=api_db,
                current_user=_actor_facts(world.annotator, role="employee"),
            )
            assert task_out.id == world.task_id
            assert task_out.file_url is not None
            assert task_out.file_url.endswith(f"/{world.file_path}?sig=ok")
            assert (task_out.image_width, task_out.image_height) == (64, 48)
            await worker_db.rollback()
    finally:
        await _cleanup_task_world(test_engine, world)


async def test_get_task_and_list_tasks_succeed_during_brief_thumbnail_publish_lock(
    test_engine, monkeypatch
):
    observed = {"etag": "etag-223", "byte_size": 128, "version_id": None}
    world = await _seed_task_world(test_engine, observed_identity=observed)
    _patch_storage(monkeypatch)
    try:
        async with world.maker() as worker_db, world.maker() as api_db:
            await worker_db.execute(
                text(
                    "UPDATE public.dataset_items "
                    "SET thumbnail_path = :thumb, blurhash = 'L6PZfSi_.AyE_3t7t7R**0o#DgR4', "
                    "media_materialized_generation = 1 "
                    "WHERE id = :id"
                ),
                {"thumb": f"thumbnails/{world.item_id}.webp", "id": world.item_id},
            )

            async def commit_soon() -> None:
                await asyncio.sleep(0.15)
                await worker_db.commit()

            committer = asyncio.create_task(commit_soon())
            try:
                task_out = await tasks_list_api.get_task(
                    world.task_id,
                    db=api_db,
                    current_user=_actor_facts(world.annotator, role="employee"),
                )
            finally:
                await committer

            assert task_out.id == world.task_id
            assert task_out.file_url is not None
            assert task_out.file_url.endswith(f"/{world.file_path}?sig=ok")

        async with world.maker() as worker_db, world.maker() as api_db:
            await worker_db.execute(
                text("SELECT id FROM public.dataset_items WHERE id = :id FOR UPDATE"),
                {"id": world.item_id},
            )

            async def release_soon() -> None:
                await asyncio.sleep(0.15)
                await worker_db.commit()

            releaser = asyncio.create_task(release_soon())
            try:
                listed = await tasks_list_api.list_tasks(
                    request=SimpleNamespace(),
                    project_id=world.project_id,
                    status=None,
                    assignee_id=None,
                    batch_id=None,
                    dataset_id=None,
                    dataset_filter=None,
                    unbatched=False,
                    reject_reason_type=None,
                    class_name=None,
                    limit=50,
                    offset=0,
                    cursor=None,
                    db=api_db,
                    user=_actor_facts(world.annotator, role="employee"),
                )
            finally:
                await releaser

            assert len(listed.items) == 1
            assert listed.items[0].id == world.task_id
            assert listed.items[0].file_url is not None
            assert listed.items[0].thumbnail_url is not None
    finally:
        await _cleanup_task_world(test_engine, world)


async def test_first_read_observe_survives_brief_task_lock_and_concurrent_readers(
    test_engine, monkeypatch
):
    world = await _seed_task_world(test_engine, observed_identity=None)
    _patch_storage(monkeypatch)
    try:
        async with world.maker() as task_writer, world.maker() as api_db:
            await task_writer.execute(
                text("UPDATE public.tasks SET status = 'in_progress' WHERE id = :id"),
                {"id": world.task_id},
            )

            async def commit_task() -> None:
                await asyncio.sleep(0.15)
                await task_writer.commit()

            committer = asyncio.create_task(commit_task())
            try:
                first_out = await tasks_list_api.get_task(
                    world.task_id,
                    db=api_db,
                    current_user=_actor_facts(world.annotator, role="employee"),
                )
            finally:
                await committer

            assert first_out.id == world.task_id
            assert first_out.file_url is not None

        async with world.maker.begin() as reset_db:
            await reset_db.execute(
                text(
                    "UPDATE public.dataset_items "
                    "SET media_object_identity = NULL WHERE id = :id"
                ),
                {"id": world.item_id},
            )

        async with world.maker() as reader_a, world.maker() as reader_b:
            out_a, out_b = await asyncio.gather(
                tasks_list_api.get_task(
                    world.task_id,
                    db=reader_a,
                    current_user=_actor_facts(world.annotator, role="employee"),
                ),
                tasks_list_api.get_task(
                    world.task_id,
                    db=reader_b,
                    current_user=_actor_facts(world.annotator, role="employee"),
                ),
            )
            assert out_a.file_url is not None
            assert out_b.file_url is not None
    finally:
        await _cleanup_task_world(test_engine, world)


async def test_standalone_task_image_read_survives_brief_task_thumbnail_publish(
    test_engine, monkeypatch
):
    observed = {"etag": "etag-223", "byte_size": 128, "version_id": None}
    world = await _seed_task_world(
        test_engine, standalone_task=True, observed_identity=observed
    )
    _patch_storage(monkeypatch)
    try:
        async with world.maker() as worker_db, world.maker() as api_db:
            await worker_db.execute(
                text(
                    "UPDATE public.tasks "
                    "SET thumbnail_path = :thumb, blurhash = 'L6PZfSi_.AyE_3t7t7R**0o#DgR4' "
                    "WHERE id = :id"
                ),
                {"thumb": f"thumbnails/{world.task_id}.webp", "id": world.task_id},
            )

            async def commit_soon() -> None:
                await asyncio.sleep(0.15)
                await worker_db.commit()

            committer = asyncio.create_task(commit_soon())
            try:
                task_out = await tasks_list_api.get_task(
                    world.task_id,
                    db=api_db,
                    current_user=_actor_facts(world.annotator, role="employee"),
                )
            finally:
                await committer

            assert task_out.id == world.task_id
            assert task_out.file_url is not None
            assert task_out.file_url.endswith(f"/{world.file_path}?sig=ok")
    finally:
        await _cleanup_task_world(test_engine, world)


async def test_long_lock_still_returns_409_source_busy_and_preserves_caller_timeout(
    test_engine, monkeypatch
):
    observed = {"etag": "etag-223", "byte_size": 128, "version_id": None}
    world = await _seed_task_world(test_engine, observed_identity=observed)
    _patch_storage(monkeypatch)
    try:
        async with world.maker() as blocker_db, world.maker() as direct_db:
            await blocker_db.execute(
                text("SELECT id FROM public.dataset_items WHERE id = :id FOR UPDATE"),
                {"id": world.item_id},
            )
            source_reply = await direct_db.scalar(
                text(
                    "SELECT yoao_assets_v1.read_image_source("
                    "CAST(:actor AS uuid), CAST(:task AS uuid), NULL::uuid)"
                ),
                {"actor": world.annotator["actor_id"], "task": world.task_id},
            )
            snapshot = source_reply["data"]["source_snapshot"]
            await direct_db.execute(text("SET LOCAL lock_timeout = '120ms'"))
            busy = await direct_db.scalar(
                text(
                    "SELECT yoao_assets_v1.begin_image_original_actor("
                    "CAST(:actor AS uuid), CAST(:task AS uuid), NULL::uuid, :snap, :key)"
                ),
                {
                    "actor": world.annotator["actor_id"],
                    "task": world.task_id,
                    "snap": snapshot,
                    "key": world.file_path,
                },
            )
            assert busy["ok"] is False
            assert busy["error"]["code"] == "source_busy"
            restored = await direct_db.scalar(
                text(
                    "SELECT setting FROM pg_catalog.pg_settings WHERE name = 'lock_timeout'"
                )
            )
            assert restored == "120"

            async with world.maker() as api_db:
                with pytest.raises(HTTPException) as exc:
                    await tasks_list_api.get_task(
                        world.task_id,
                        db=api_db,
                        current_user=_actor_facts(world.annotator, role="employee"),
                    )
                assert exc.value.status_code == 409
                assert exc.value.detail == {"reason": "source_busy"}
                assert exc.value.headers == {"Retry-After": "3"}

            await direct_db.rollback()
            await blocker_db.rollback()
    finally:
        await _cleanup_task_world(test_engine, world)


async def test_source_change_during_wait_returns_source_changed(test_engine):
    observed = {"etag": "etag-223", "byte_size": 128, "version_id": None}
    world = await _seed_task_world(test_engine, observed_identity=observed)
    try:
        async with world.maker() as writer_db, world.maker() as reader_db:
            source_reply = await reader_db.scalar(
                text(
                    "SELECT yoao_assets_v1.read_image_source("
                    "CAST(:actor AS uuid), CAST(:task AS uuid), NULL::uuid)"
                ),
                {"actor": world.annotator["actor_id"], "task": world.task_id},
            )
            snapshot = source_reply["data"]["source_snapshot"]
            await writer_db.execute(
                text(
                    "UPDATE public.dataset_items "
                    "SET file_path = :new_path WHERE id = :id"
                ),
                {
                    "new_path": f"issue223/{world.task_id}-replaced.png",
                    "id": world.item_id,
                },
            )

            async def commit_mutation() -> None:
                await asyncio.sleep(0.15)
                await writer_db.commit()

            committer = asyncio.create_task(commit_mutation())
            try:
                reply = await reader_db.scalar(
                    text(
                        "SELECT yoao_assets_v1.begin_image_original_actor("
                        "CAST(:actor AS uuid), CAST(:task AS uuid), NULL::uuid, :snap, :key)"
                    ),
                    {
                        "actor": world.annotator["actor_id"],
                        "task": world.task_id,
                        "snap": snapshot,
                        "key": world.file_path,
                    },
                )
            finally:
                await committer

            assert reply["ok"] is False
            assert reply["error"]["code"] == "source_changed"
            await reader_db.rollback()
    finally:
        await _cleanup_task_world(test_engine, world)


async def test_unauthorized_actor_and_write_admission_fences_remain_strict(
    test_engine, monkeypatch
):
    observed = {"etag": "etag-223", "byte_size": 128, "version_id": None}
    world = await _seed_task_world(test_engine, observed_identity=observed)
    _patch_storage(monkeypatch)
    prepare_item = text(
        "SELECT yoao_assets_v1.prepare_image_media("
        "CAST(:op AS uuid), CAST(:actor AS uuid), NULL::uuid, "
        "CAST(:item AS uuid), 'thumbnail', NULL::text, CAST(:policy AS jsonb), false)"
    )
    prepare_task = text(
        "SELECT yoao_assets_v1.prepare_image_media("
        "CAST(:op AS uuid), CAST(:actor AS uuid), CAST(:task AS uuid), "
        "NULL::uuid, 'thumbnail', NULL::text, CAST(:policy AS jsonb), false)"
    )
    try:
        async with world.maker() as api_db:
            with pytest.raises(HTTPException) as forbidden:
                await tasks_list_api.get_task(
                    world.task_id,
                    db=api_db,
                    current_user=_actor_facts(world.stranger, role="employee"),
                )
            assert forbidden.value.status_code in {403, 404}

            source_reply = await api_db.scalar(
                text(
                    "SELECT yoao_assets_v1.read_image_source("
                    "CAST(:actor AS uuid), CAST(:task AS uuid), NULL::uuid)"
                ),
                {"actor": world.annotator["actor_id"], "task": world.task_id},
            )
            snapshot = source_reply["data"]["source_snapshot"]
            denied_begin = await api_db.scalar(
                text(
                    "SELECT yoao_assets_v1.begin_image_original_actor("
                    "CAST(:actor AS uuid), CAST(:task AS uuid), NULL::uuid, :snap, :key)"
                ),
                {
                    "actor": world.stranger["actor_id"],
                    "task": world.task_id,
                    "snap": snapshot,
                    "key": world.file_path,
                },
            )
            assert denied_begin["ok"] is False
            assert denied_begin["error"]["code"] == "task_not_visible"
            denied_observe = await api_db.scalar(
                text(
                    "SELECT yoao_assets_v1.observe_image_source("
                    "CAST(:actor AS uuid), CAST(:task AS uuid), NULL::uuid, :snap, "
                    "CAST(:identity AS jsonb))"
                ),
                {
                    "actor": world.stranger["actor_id"],
                    "task": world.task_id,
                    "snap": snapshot,
                    "identity": json.dumps(observed),
                },
            )
            assert denied_observe["ok"] is False
            assert denied_observe["error"]["code"] == "task_not_visible"

        async with world.maker() as writer_db, world.maker() as admission_db:
            await writer_db.execute(
                text("SELECT id FROM public.dataset_items WHERE id = :id FOR UPDATE"),
                {"id": world.item_id},
            )
            refused_task = await admission_db.scalar(
                prepare_task,
                {
                    "op": uuid.uuid4(),
                    "actor": world.annotator["actor_id"],
                    "task": world.task_id,
                    "policy": json.dumps(ImagePolicy().model_dump(mode="json")),
                },
            )
            assert refused_task["error"]["code"] == "source_busy"
            refused_item = await admission_db.scalar(
                prepare_item,
                {
                    "op": uuid.uuid4(),
                    "actor": world.owner["actor_id"],
                    "item": world.item_id,
                    "policy": json.dumps(ImagePolicy().model_dump(mode="json")),
                },
            )
            assert refused_item["error"]["code"] == "source_busy"
            await admission_db.rollback()
            await writer_db.rollback()

        async with world.maker() as admission_db, world.maker() as reader_db:
            accepted = await admission_db.scalar(
                prepare_item,
                {
                    "op": uuid.uuid4(),
                    "actor": world.owner["actor_id"],
                    "item": world.item_id,
                    "policy": json.dumps(ImagePolicy().model_dump(mode="json")),
                },
            )
            assert accepted["ok"] is True
            admitted = await reader_db.scalar(
                text(
                    "SELECT yoao_assets_v1.begin_image_original_actor("
                    "CAST(:actor AS uuid), CAST(:task AS uuid), NULL::uuid, :snap, :key)"
                ),
                {
                    "actor": world.annotator["actor_id"],
                    "task": world.task_id,
                    "snap": snapshot,
                    "key": world.file_path,
                },
            )
            assert admitted["ok"] is True
            await reader_db.rollback()
            await admission_db.rollback()
    finally:
        await _cleanup_task_world(test_engine, world)


async def test_image_pyramid_originals_wait_on_brief_task_lock_and_reject_long_lock(
    test_engine, monkeypatch
):
    observed = {"etag": "etag-223", "byte_size": 128, "version_id": None}
    world = await _seed_task_world(test_engine, observed_identity=observed)
    actor = _actor_facts(world.annotator, role="employee")
    key_id = uuid.uuid4()
    key = (
        "hash",
        ("annotations:read",),
        datetime.now(timezone.utc) + timedelta(hours=1),
    )
    proof = SimpleNamespace(actor_id=actor.id, key_id=key_id, key_proof=key)
    source = OriginalSource(
        owner_kind="dataset_asset",
        content_id=uuid.uuid4(),
        sha256=hashlib.sha256(b"issue-223").hexdigest(),
        size_bytes=128,
        media_type="image",
        item_id=world.item_id,
        relation=TaskRelation(
            world.task_id,
            world.project_id,
            None,
            world.file_path,
            "image",
            None,
            world.item_id,
            None,
            None,
            world.item_id,
            (),
        ),
        bucket="annotations",
        object_key=world.file_path,
        endpoint_url="http://127.0.0.1:9000",
        location_id=uuid.uuid4(),
        location_revision=1,
        maintenance_revision=1,
        ownership_facts=("owner",),
        item_facts=None,
        replica_facts=None,
        location_facts=None,
    )

    async def fake_capture(_db, _actor, _request):
        return proof

    async def fake_actor_and_key(_db, _actor_id, _key_id, _scope, _proof=None):
        return actor, key

    async def fake_pin(
        _db, _kind, _identifier, *, lock=False, wait_for_task=False, wait_for_item=False
    ):
        return source

    monkeypatch.setattr(
        image_pyramid_originals.access, "capture_credentials", fake_capture
    )
    monkeypatch.setattr(
        image_pyramid_originals.access, "actor_and_key", fake_actor_and_key
    )
    monkeypatch.setattr(image_pyramid_originals.access, "check_clock", lambda *_: None)
    monkeypatch.setattr(image_pyramid_originals, "pin", fake_pin)

    try:
        async with world.maker() as writer_db, world.maker() as api_db:
            await writer_db.execute(
                text("SELECT id FROM public.tasks WHERE id = :id FOR UPDATE"),
                {"id": world.task_id},
            )

            async def commit_soon() -> None:
                await asyncio.sleep(0.15)
                await writer_db.commit()

            committer = asyncio.create_task(commit_soon())
            try:
                authority = await image_pyramid_originals.authorize(
                    api_db,
                    world.task_id,
                    actor,
                    Request({"type": "http", "headers": []}),
                )
            finally:
                await committer
            await api_db.commit()

        async with world.maker() as writer_db, world.maker() as api_db:
            await writer_db.execute(
                text("SELECT id FROM public.tasks WHERE id = :id FOR UPDATE"),
                {"id": world.task_id},
            )

            async def commit_soon_again() -> None:
                await asyncio.sleep(0.15)
                await writer_db.commit()

            committer = asyncio.create_task(commit_soon_again())
            try:
                checked = await image_pyramid_originals.check(
                    api_db, authority, lock=True
                )
            finally:
                await committer
            assert checked == source
            await api_db.commit()

        async with world.maker() as blocker_db, world.maker() as api_db:
            await blocker_db.execute(
                text("SELECT id FROM public.tasks WHERE id = :id FOR UPDATE"),
                {"id": world.task_id},
            )
            with pytest.raises(ContentError, match="content_busy"):
                await image_pyramid_originals.check(api_db, authority, lock=True)
            await api_db.rollback()
            await blocker_db.rollback()
    finally:
        await _cleanup_task_world(test_engine, world)
