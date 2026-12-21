"""Slices 2E & 2F tests: downstream consumer boundaries & first-intake delayed 24h periodic sync handoff."""

from __future__ import annotations

from datetime import datetime, timedelta, timezone
import uuid

import pytest

from app.db.models.dataset import Dataset
from app.db.models.dataset_asset import StorageLocation
from app.db.models.dataset_source import (
    DatasetRegistrationRun,
    DatasetScanRun,
    DatasetSource,
    DatasetSourceSyncSchedule,
)
from app.db.models.project import Project
from app.services import dataset_registration_data as reg_data
from app.services.training_datasets import TrainingDatasetError


@pytest.mark.asyncio
async def test_slice2e_training_freeze_rejects_non_image_projects_explicitly(
    db_session, super_admin
):
    """Per plan pending decision: keep existing image-only training contract and explicitly reject non-image."""
    from app.services import training_datasets

    actor = super_admin[0]
    for dtype in ("video", "lidar"):
        proj = Project(
            id=uuid.uuid4(),
            display_id=f"PRJ-{uuid.uuid4().hex[:6]}",
            name=f"train-{dtype}-{uuid.uuid4().hex[:6]}",
            type_label=dtype,
            type_key=dtype,
            data_type=dtype,
            scene_mode=False,
            owner_id=actor.id,
        )
        db_session.add(proj)
        await db_session.flush()
        with pytest.raises(TrainingDatasetError) as exc:
            await training_datasets._freeze_selection(
                db_session,
                proj,
                training_datasets.TrainingDatasetSelection(),
                actor_id=actor.id,
                authority=None,
            )
        assert exc.value.code == "unsupported_project"


@pytest.mark.asyncio
async def test_slice2f_delayed_24h_sync_handoff_idempotency_and_conflict_safety(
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
