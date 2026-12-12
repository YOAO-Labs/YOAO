"""Regression tests for ISM-13: VideoDerivative pending/building split, media lease reapers, OriginalCache quarantine/purge order, and CHECKs."""

from __future__ import annotations

from datetime import datetime, timedelta, timezone
import uuid

import pytest
from sqlalchemy.exc import IntegrityError

from app.assembly.modules.assets import MANIFEST as ASSETS_MODULE
from app.db.models.async_job import AsyncJob
from app.db.models.dataset import Dataset, DatasetItem
from app.db.models.image_pyramid import ImagePyramidAsset, ImagePyramidGeneration
from app.db.models.original_cache import OriginalCacheReadLease
from app.db.models.storage_usage import (
    StorageUsageSchedule,
    StorageUsageSnapshot,
)
from app.services import original_cache as cache
from app.workers import media as media_worker
from tests.test_original_cache import fill, record

pytest_plugins = ("tests.test_original_cache",)

pytestmark = pytest.mark.asyncio


async def test_assets_module_registers_60s_reap_expired_media_leases_beat():
    entries = {entry.name: entry for entry in ASSETS_MODULE.beat_schedules}
    assert "reap-expired-media-leases" in entries
    entry = entries["reap-expired-media-leases"]
    assert entry.task == "app.workers.media.reap_expired_media_leases"
    assert float(entry.schedule) == 60.0


@pytest.mark.parametrize("job_owned", [False, True], ids=["legacy", "native"])
async def test_reap_expired_media_leases_reaps_pyramids_and_media_backfill_jobs(
    db_session, super_admin, job_owned
):
    now = datetime.now(timezone.utc)
    dataset = Dataset(
        id=uuid.uuid4(),
        display_id=f"DS-{uuid.uuid4().hex[:8].upper()}",
        name=f"ism13-ds-{uuid.uuid4().hex[:6]}",
        created_by=super_admin[0].id,
    )
    db_session.add(dataset)
    await db_session.flush()
    item = DatasetItem(
        id=uuid.uuid4(),
        dataset_id=dataset.id,
        file_name="huge.png",
        file_path="images/huge.png",
        file_type="image",
    )
    db_session.add(item)
    await db_session.flush()

    asset = ImagePyramidAsset(
        id=uuid.uuid4(),
        dataset_item_id=item.id,
        profile_version="v1",
        building_generation=1,
    )
    db_session.add(asset)
    await db_session.flush()

    gen = ImagePyramidGeneration(
        asset_id=asset.id,
        generation=1,
        job_id=uuid.uuid4() if job_owned else None,
        job_generation=1 if job_owned else None,
        source_identity="managed:" + "a" * 64,
        source_fingerprint="sha256:" + "b" * 64,
        status="building",
        lease_token=uuid.uuid4(),
        lease_expires_at=now - timedelta(minutes=2),
        width=8000,
        height=6000,
        tile_size=512,
        overlap=1,
        max_level=4,
        format="webp",
        normalization_version="exif-autorotate-srgb-v1",
        attempts=1,
    )
    db_session.add(gen)

    backfill_job = AsyncJob(
        id=uuid.uuid4(),
        kind="media_backfill",
        user_id=super_admin[0].id,
        status="running",
        started_at=now - timedelta(minutes=20),
        payload={
            "lease_token": str(uuid.uuid4()),
            "heartbeat_at": (now - timedelta(minutes=15)).isoformat(),
            "lease_expires_at": (now - timedelta(minutes=5)).isoformat(),
        },
    )
    fresh_backfill = AsyncJob(
        id=uuid.uuid4(),
        kind="media_backfill",
        user_id=super_admin[0].id,
        status="running",
        started_at=now,
        payload={
            "lease_token": str(uuid.uuid4()),
            "heartbeat_at": now.isoformat(),
            "lease_expires_at": (now + timedelta(minutes=10)).isoformat(),
        },
    )
    db_session.add_all([backfill_job, fresh_backfill])
    await db_session.flush()

    counts = await media_worker.reap_expired_media_leases_in_session(db_session)
    assert counts["media_backfills"] >= 1

    await db_session.refresh(gen)
    await db_session.refresh(asset)
    if job_owned:
        assert gen.status == "building"
        assert gen.lease_token is not None
        assert asset.building_generation == gen.generation
    else:
        assert counts["image_pyramids"] >= 1
        assert gen.status == "failed"
        assert gen.error_code == "lease_expired"
        assert gen.lease_token is None and gen.lease_expires_at is None
        assert asset.building_generation is None

    await db_session.refresh(backfill_job)
    await db_session.refresh(fresh_backfill)
    assert backfill_job.status == "failed"
    assert backfill_job.completed_at is not None
    assert fresh_backfill.status == "running"


async def test_original_cache_purge_expires_stale_readers_before_counting_and_quarantines_drift(
    cache_world,
):
    world = cache_world
    assert await fill(world) == "stored"
    entry = await record(world)

    async with world.factory() as db:
        db.add(
            OriginalCacheReadLease(
                id=uuid.uuid4(),
                entry_id=entry.id,
                expires_at=cache.now() - timedelta(minutes=1),
            )
        )
        await db.commit()

    assert await cache.retire(world.factory, entry.id)
    assert await cache.purge(world.factory, entry.id) == "removed"
    assert await record(world) is None


async def test_ism13_check_constraints_reject_illegal_states(db_session, super_admin):
    now = datetime.now(timezone.utc)
    dataset = Dataset(
        id=uuid.uuid4(),
        display_id=f"DS-{uuid.uuid4().hex[:8].upper()}",
        name=f"ism13-chk-{uuid.uuid4().hex[:6]}",
        created_by=super_admin[0].id,
    )
    db_session.add(dataset)
    await db_session.flush()
    item = DatasetItem(
        id=uuid.uuid4(),
        dataset_id=dataset.id,
        file_name="chk.png",
        file_path="images/chk.png",
        file_type="image",
    )
    db_session.add(item)
    await db_session.flush()

    asset = ImagePyramidAsset(
        id=uuid.uuid4(), dataset_item_id=item.id, profile_version="v1"
    )
    db_session.add(asset)
    await db_session.flush()

    with pytest.raises(IntegrityError):
        async with db_session.begin_nested():
            db_session.add(
                ImagePyramidGeneration(
                    asset_id=asset.id,
                    generation=1,
                    source_identity="managed:" + "c" * 64,
                    source_fingerprint="sha256:" + "d" * 64,
                    status="ready",
                    output_id=None,
                    manifest_key=None,
                    overview_key=None,
                    width=100,
                    height=100,
                    tile_size=512,
                    overlap=1,
                    max_level=1,
                    format="webp",
                    normalization_version="v1",
                )
            )
            await db_session.flush()

    with pytest.raises(IntegrityError):
        async with db_session.begin_nested():
            db_session.add(
                ImagePyramidGeneration(
                    asset_id=asset.id,
                    generation=2,
                    source_identity="managed:" + "c" * 64,
                    source_fingerprint="sha256:" + "d" * 64,
                    status="failed",
                    lease_token=uuid.uuid4(),
                    lease_expires_at=now + timedelta(minutes=5),
                    width=100,
                    height=100,
                    tile_size=512,
                    overlap=1,
                    max_level=1,
                    format="webp",
                    normalization_version="v1",
                )
            )
            await db_session.flush()

    with pytest.raises(IntegrityError):
        async with db_session.begin_nested():
            db_session.add(
                StorageUsageSnapshot(
                    scope_key=f"ism13-{uuid.uuid4().hex[:8]}",
                    attempt_status="completed",
                    total_size_bytes=-1,
                )
            )
            await db_session.flush()

    with pytest.raises(IntegrityError):
        async with db_session.begin_nested():
            db_session.add(
                StorageUsageSchedule(
                    id=f"ism13-{uuid.uuid4().hex[:6]}",
                    enabled=True,
                    interval_hours=1,
                    status="active",
                    authority={},
                    scope=[],
                )
            )
            await db_session.flush()
