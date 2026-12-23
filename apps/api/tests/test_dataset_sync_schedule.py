"""Dataset periodic sync schedule handoff, registration retry state sync, and scan anchor confirmation."""

from __future__ import annotations

from datetime import datetime, timedelta, timezone
import uuid

import pytest
from sqlalchemy import text

from app.db.models.dataset import Dataset
from app.db.models.dataset_asset import StorageLocation
from app.db.models.dataset_source import (
    DatasetRegistrationEntry,
    DatasetRegistrationRun,
    DatasetScanEntry,
    DatasetScanRun,
    DatasetSource,
    DatasetSourceSyncSchedule,
)
from app.services import dataset_registration as reg_svc
from app.services import dataset_registration_data as reg_data
from app.services import dataset_scans as scans
from app.services import dataset_source_sync as sync_svc
from app.services import filesystem_storage as fs
from tests.multimodal_intake_fixtures import _make_jpg_bytes, _setup_fs_location

pytestmark = pytest.mark.asyncio


async def _seed_source(db, actor_id: uuid.UUID):
    location = StorageLocation(
        id=uuid.uuid4(),
        name=f"ism09-loc-{uuid.uuid4().hex[:8]}",
        kind="s3",
        config={"bucket": "b", "endpoint": "http://127.0.0.1:9000"},
        config_revision=1,
        enabled=True,
    )
    dataset = Dataset(
        id=uuid.uuid4(),
        display_id=f"DS-{uuid.uuid4().hex[:8].upper()}",
        name=f"ism09-ds-{uuid.uuid4().hex[:8]}",
        created_by=actor_id,
    )
    db.add_all([location, dataset])
    await db.flush()
    source = DatasetSource(
        id=uuid.uuid4(),
        dataset_id=dataset.id,
        location_id=location.id,
        name=f"src-{uuid.uuid4().hex[:8]}",
        config={"relative_path": "incoming"},
        ownership_mode="managed_copy",
    )
    db.add(source)
    await db.flush()
    return location, dataset, source


@pytest.mark.asyncio
async def test_delayed_24h_sync_handoff_idempotency_and_conflict_safety(
    db_session, super_admin
):
    actor = super_admin[0]
    ds = Dataset(
        id=uuid.uuid4(),
        display_id=f"DS-{uuid.uuid4().hex[:6]}",
        name=f"sync-{uuid.uuid4().hex[:6]}",
        data_type="image",
        created_by=actor.id,
    )
    loc = StorageLocation(
        id=uuid.uuid4(),
        name=f"sync-loc-{uuid.uuid4().hex[:6]}",
        kind="filesystem",
        config_revision=1,
        enabled=True,
        config={"root_handle": "local", "relative_path": "", "scope": "global"},
    )
    db_session.add_all([ds, loc])
    await db_session.flush()

    src = DatasetSource(
        id=uuid.uuid4(),
        dataset_id=ds.id,
        location_id=loc.id,
        name="sync-src",
        config_revision=1,
        enabled=True,
        ownership_mode="reference",
        cache_policy="preview",
        config={
            "relative_path": "",
            "node_id": "celery@scan-1",
            "recursive": True,
            "include_globs": ["*.png"],
            "exclude_globs": [],
        },
    )
    db_session.add(src)
    await db_session.flush()

    now = datetime(2026, 12, 21, 10, 0, 0, tzinfo=timezone.utc)
    manual_scan = DatasetScanRun(
        id=uuid.uuid4(),
        source_id=src.id,
        status="completed",
        phase="validating",
        complete=True,
        generation=1,
        counts={},
        completed_at=now,
        snapshot={
            "node_id": "celery@scan-1",
            "location_revision": 1,
            "source_revision": 1,
            "anchor": {"kind": "filesystem", "root_handle": "local"},
        },
    )
    sched_scan = DatasetScanRun(
        id=uuid.uuid4(),
        source_id=src.id,
        status="completed",
        phase="validating",
        complete=True,
        generation=2,
        counts={},
        completed_at=now,
        snapshot={
            "node_id": "celery@scan-1",
            "location_revision": 1,
            "source_revision": 1,
            "sync_source_id": str(src.id),
        },
    )
    assert manual_scan.initiator == "manual"
    assert sched_scan.initiator == "scheduled"
    db_session.add_all([manual_scan, sched_scan])
    await db_session.flush()

    run = DatasetRegistrationRun(
        id=uuid.uuid4(),
        scan_run_id=manual_scan.id,
        source_id=src.id,
        status="pending",
        phase="registering",
        generation=1,
        counts={"registered_count": 3, "error_count": 0},
        snapshot={
            "actor_id": str(actor.id),
            "node_id": "celery@scan-1",
            "source_revision": 1,
            "maintenance_revision": 1,
            "ownership_mode": "reference",
            "cache_policy": "preview",
            "anchor": {"kind": "filesystem", "root_handle": "local"},
        },
    )
    db_session.add(run)
    await db_session.flush()

    recorded = await reg_data.record_sync_handoff(
        db_session,
        run.id,
        {
            "enabled": True,
            "expected_revision": 0,
            "interval_minutes": 1440,
            "new_file_policy": "pure_additions",
            "timezone": "Asia/Shanghai",
            "actor_id": str(actor.id),
            "api_key_id": None,
            "key_proof": None,
            "handoff_done": False,
        },
    )
    assert recorded is True
    assert await db_session.get(DatasetSourceSyncSchedule, src.id) is None

    run.status = "completed"
    run.completed_at = now
    await db_session.flush()

    res1 = await reg_data.complete_sync_handoff(db_session, run.id, now)
    assert res1["status"] == "enabled"
    assert res1["revision"] == 1

    sched = await db_session.get(DatasetSourceSyncSchedule, src.id)
    assert sched is not None
    assert sched.enabled is True
    assert sched.interval_minutes == 1440
    assert sched.new_file_policy == "pure_additions"
    assert sched.timezone == "Asia/Shanghai"
    assert sched.next_run_at == now + timedelta(hours=24)
    assert sched.next_check_at == now + timedelta(hours=24)

    res2 = await reg_data.complete_sync_handoff(
        db_session, run.id, now + timedelta(hours=2)
    )
    assert res2["status"] == "noop"
    await db_session.refresh(sched)
    assert sched.revision == 1
    assert sched.next_run_at == now + timedelta(hours=24)

    run2 = DatasetRegistrationRun(
        id=uuid.uuid4(),
        scan_run_id=sched_scan.id,
        source_id=src.id,
        status="completed",
        phase="registering",
        generation=1,
        completed_at=now,
        counts={"registered_count": 2, "error_count": 0},
        snapshot={
            "actor_id": str(actor.id),
            "node_id": "celery@scan-1",
            "source_revision": 1,
            "maintenance_revision": 1,
            "periodic_sync_handoff": {
                "enabled": True,
                "expected_revision": 0,
                "interval_minutes": 1440,
                "new_file_policy": "pure_additions",
                "timezone": "UTC",
                "actor_id": str(actor.id),
                "handoff_done": False,
            },
        },
    )
    db_session.add(run2)
    await db_session.flush()
    res_conflict = await reg_data.complete_sync_handoff(db_session, run2.id, now)
    assert res_conflict["status"] == "skipped"
    assert res_conflict["reason"] == "schedule_revision_changed"
    await db_session.refresh(sched)
    assert sched.revision == 1
    assert sched.timezone == "Asia/Shanghai"


async def test_retry_registration_entry_syncs_schedule_state_immediately(
    db_session, super_admin
):
    _, _, source = await _seed_source(db_session, super_admin[0].id)
    now = await scans.now(db_session)

    scan = DatasetScanRun(
        id=uuid.uuid4(),
        source_id=source.id,
        snapshot={},
        status="completed",
        complete=True,
        completed_at=now,
    )
    db_session.add(scan)
    await db_session.flush()

    reg = DatasetRegistrationRun(
        id=uuid.uuid4(),
        scan_run_id=scan.id,
        source_id=source.id,
        phase="registering",
        status="failed",
        generation=1,
        snapshot={
            "actor_id": str(super_admin[0].id),
            "sync_source_id": str(source.id),
            "sync_actor_id": str(super_admin[0].id),
            "api_key_id": None,
            "key_proof": None,
        },
        completed_at=now,
    )
    db_session.add(reg)
    await db_session.flush()

    digest = "a" * 64
    scan_entry = DatasetScanEntry(
        run_id=scan.id,
        path_digest=digest,
        relative_path="incoming/bad.jpg",
        kind="file",
        state="observed",
        observed={},
    )
    entry = DatasetRegistrationEntry(
        run_id=reg.id,
        path_digest=digest,
        state="error",
        error_code="source_unreadable",
        attempts=1,
    )
    schedule = DatasetSourceSyncSchedule(
        source_id=source.id,
        actor_id=super_admin[0].id,
        enabled=True,
        state="registering",
        scan_id=scan.id,
        registration_id=reg.id,
    )
    db_session.add_all([scan_entry, entry, schedule])
    await db_session.flush()

    error_code = await db_session.scalar(
        text(
            "SELECT yoao_assets_v1.retry_directory_registration_entry(:run_id, :gen, :digest)"
        ),
        {"run_id": reg.id, "gen": 1, "digest": digest},
    )
    assert error_code is None
    await db_session.refresh(reg)
    await db_session.refresh(schedule)
    await db_session.refresh(entry)
    assert reg.phase == "preflight"
    assert entry.state == "pending"
    assert entry.error_code is None
    assert schedule.state == "preflighting"

    from app.db.models.async_job import AsyncJob

    active_job = AsyncJob(
        kind="dataset_registration",
        user_id=super_admin[0].id,
        status="pending",
        payload={},
    )
    db_session.add(active_job)
    await db_session.flush()
    reg.async_job_id = active_job.id
    reg.status = "running"
    reg.lease_token = uuid.uuid4()
    reg.lease_expires_at = now + timedelta(minutes=5)
    reg.completed_at = None
    schedule.state = "registering"
    await db_session.flush()
    action, reason, _ = await sync_svc.choose_action(db_session, source, schedule)
    assert action is None and reason == "observe_preflight"


@pytest.mark.asyncio
async def test_confirm_then_finish_enables_24h_sync_with_real_scan_anchor(
    db_session, super_admin, tmp_path, monkeypatch
):
    """P1 #7: Real confirm() -> finish() on preflight run WITHOUT snapshot.anchor records handoff and creates valid 24h sync schedule."""
    actor = super_admin[0]
    loc, anchor = await _setup_fs_location(db_session, tmp_path, monkeypatch, actor.id)

    img_bytes = _make_jpg_bytes()
    img_file = tmp_path / "img1.jpg"
    img_file.write_bytes(img_bytes)
    st = img_file.stat()

    ds = Dataset(
        id=uuid.uuid4(),
        display_id=f"DS-{uuid.uuid4().hex[:6]}",
        name=f"sync-e2e-{uuid.uuid4().hex[:6]}",
        data_type="image",
        created_by=actor.id,
    )
    src = DatasetSource(
        id=uuid.uuid4(),
        dataset_id=ds.id,
        location_id=loc.id,
        name="sync-src",
        ownership_mode="reference",
        cache_policy="preview",
        config={
            "relative_path": "",
            "node_id": "celery@scan-1",
            "recursive": True,
            "include_globs": ["*.[jJ][pP][gG]"],
            "exclude_globs": [],
        },
        config_revision=1,
        root_identity=[st.st_dev, st.st_ino],
    )
    scan = DatasetScanRun(
        id=uuid.uuid4(),
        source_id=src.id,
        status="completed",
        phase="validating",
        complete=True,
        generation=1,
        counts={},
        completed_at=datetime.now(timezone.utc),
        snapshot={
            "node_id": "celery@scan-1",
            "location_revision": 1,
            "source_revision": 1,
            "dataset_lifecycle_revision": 1,
            "anchor": anchor,
            "scan_host_id": fs.host_identity(),
            "config": src.config,
        },
    )
    reg_run = DatasetRegistrationRun(
        id=uuid.uuid4(),
        scan_run_id=scan.id,
        source_id=src.id,
        status="completed",
        phase="preflight",
        generation=1,
        comparison_complete=True,
        completed_at=datetime.now(timezone.utc),
        counts={"ready_count": 1, "registered_count": 0, "error_count": 0},
        snapshot={
            "actor_id": str(actor.id),
            "node_id": "celery@scan-1",
            "source_revision": 1,
            "location_revision": 1,
            "maintenance_revision": 1,
            "dataset_lifecycle_revision": 1,
            "policy_revision": 1,
            "ownership_mode": "reference",
            "cache_policy": "preview",
            "comparison_schema": 1,
        },
    )
    db_session.add(ds)
    await db_session.flush()
    db_session.add(src)
    await db_session.flush()
    db_session.add(scan)
    await db_session.flush()
    db_session.add(reg_run)
    await db_session.flush()

    monkeypatch.setattr(db_session, "commit", db_session.flush)

    confirmed_run, started = await reg_svc.confirm(
        db_session,
        reg_run.id,
        actor,
        scope="all_safe",
        enable_periodic_sync=True,
        expected_schedule_revision=0,
        sync_timezone="Asia/Shanghai",
    )
    assert started is True
    assert confirmed_run.phase == "registering"
    assert confirmed_run.status == "pending"
    handoff = confirmed_run.snapshot.get("periodic_sync_handoff")
    assert handoff is not None and handoff["enabled"] is True

    await db_session.execute(
        text(
            "UPDATE public.dataset_registration_runs "
            "SET counts = counts || '{\"registered_count\": 1}'::jsonb "
            "WHERE id = CAST(:id AS uuid)"
        ),
        {"id": confirmed_run.id},
    )
    await db_session.refresh(confirmed_run)
    job = await reg_svc.lock_job(db_session, confirmed_run.async_job_id)
    assert job is not None
    await reg_svc.finish(db_session, confirmed_run, job, "completed")

    sched = await db_session.get(DatasetSourceSyncSchedule, src.id)
    assert sched is not None
    assert sched.enabled is True
    assert sched.interval_minutes == 1440
    assert sched.new_file_policy == "pure_additions"
    assert sched.snapshot["anchor"] == anchor
    assert sched.next_run_at >= confirmed_run.completed_at + timedelta(
        hours=23, minutes=59
    )

    validated_actor = await sync_svc.authority(db_session, loc, src, sched)
    assert validated_actor.id == actor.id
