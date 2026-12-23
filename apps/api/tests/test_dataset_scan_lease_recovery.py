"""Dataset scan lease recovery, periodic beat schedule, and scan/registration CHECK constraints."""

from __future__ import annotations

from datetime import datetime, timedelta, timezone
import uuid

import pytest
from sqlalchemy.exc import IntegrityError

from app.assembly.modules.assets import MANIFEST as ASSETS_MODULE
from app.db.models.dataset import Dataset
from app.db.models.dataset_asset import StorageLocation
from app.db.models.dataset_source import (
    DatasetRegistrationEntry,
    DatasetRegistrationRun,
    DatasetScanRun,
    DatasetSource,
    DatasetSourceSyncSchedule,
)
from app.services import dataset_scans as scans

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


async def test_recover_expired_scans_reclaims_expired_running_and_pending_and_unblocks_unique_index(
    db_session, super_admin
):
    _, _, source = await _seed_source(db_session, super_admin[0].id)
    now = await scans.now(db_session)

    expired_running = DatasetScanRun(
        id=uuid.uuid4(),
        source_id=source.id,
        snapshot={},
        status="running",
        generation=1,
        lease_token=uuid.uuid4(),
        lease_expires_at=now - timedelta(seconds=5),
        created_at=now - timedelta(minutes=10),
    )
    db_session.add(expired_running)
    await db_session.flush()

    with pytest.raises(IntegrityError):
        async with db_session.begin_nested():
            db_session.add(
                DatasetScanRun(
                    id=uuid.uuid4(),
                    source_id=source.id,
                    snapshot={},
                    status="pending",
                )
            )
            await db_session.flush()

    recovered = await scans.recover_expired_scans(db_session)
    assert recovered >= 1
    await db_session.refresh(expired_running)
    assert expired_running.status == "failed"
    assert expired_running.error_code == "scan_lease_expired"
    assert expired_running.lease_token is None
    assert expired_running.lease_expires_at is None
    assert expired_running.completed_at is not None

    expired_pending = DatasetScanRun(
        id=uuid.uuid4(),
        source_id=source.id,
        snapshot={},
        status="pending",
        generation=1,
        created_at=now - timedelta(seconds=scans.SCAN_DISPATCH_TTL_SECONDS + 30),
    )
    db_session.add(expired_pending)
    await db_session.flush()

    recovered2 = await scans.recover_expired_scans(db_session)
    assert recovered2 >= 1
    await db_session.refresh(expired_pending)
    assert expired_pending.status == "failed"
    assert expired_pending.error_code == "scan_dispatch_expired"
    assert expired_pending.completed_at is not None

    fresh = DatasetScanRun(
        id=uuid.uuid4(),
        source_id=source.id,
        snapshot={},
        status="running",
        generation=1,
        lease_token=uuid.uuid4(),
        lease_expires_at=now + timedelta(minutes=5),
    )
    db_session.add(fresh)
    await db_session.flush()

    assert await scans.recover_expired_scan(db_session, fresh.id) is False
    await db_session.refresh(fresh)
    assert fresh.status == "running"


async def test_assets_module_registers_30s_recover_dataset_scans_beat():
    entries = {entry.name: entry for entry in ASSETS_MODULE.beat_schedules}
    assert "recover-dataset-scans" in entries
    entry = entries["recover-dataset-scans"]
    assert entry.task == "app.workers.dataset_scan.recover_expired_scans"
    assert float(entry.schedule) == 30.0


async def test_dataset_scan_and_registration_check_constraints_reject_illegal_states(
    db_session, super_admin
):
    _, _, source = await _seed_source(db_session, super_admin[0].id)
    now = datetime.now(timezone.utc)

    with pytest.raises(IntegrityError):
        async with db_session.begin_nested():
            db_session.add(
                DatasetScanRun(
                    id=uuid.uuid4(),
                    source_id=source.id,
                    snapshot={},
                    status="completed",
                    complete=False,
                    completed_at=now,
                )
            )
            await db_session.flush()

    with pytest.raises(IntegrityError):
        async with db_session.begin_nested():
            db_session.add(
                DatasetScanRun(
                    id=uuid.uuid4(),
                    source_id=source.id,
                    snapshot={},
                    status="failed",
                    lease_token=uuid.uuid4(),
                    lease_expires_at=now + timedelta(minutes=5),
                    completed_at=now,
                )
            )
            await db_session.flush()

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

    with pytest.raises(IntegrityError):
        async with db_session.begin_nested():
            db_session.add(
                DatasetRegistrationRun(
                    id=uuid.uuid4(),
                    scan_run_id=scan.id,
                    source_id=source.id,
                    snapshot={},
                    status="running",
                )
            )
            await db_session.flush()

    reg = DatasetRegistrationRun(
        id=uuid.uuid4(),
        scan_run_id=scan.id,
        source_id=source.id,
        snapshot={},
        status="pending",
    )
    db_session.add(reg)
    await db_session.flush()

    with pytest.raises(IntegrityError):
        async with db_session.begin_nested():
            db_session.add(
                DatasetRegistrationEntry(
                    run_id=reg.id,
                    path_digest="b" * 64,
                    state="error",
                    error_code=None,
                )
            )
            await db_session.flush()

    with pytest.raises(IntegrityError):
        async with db_session.begin_nested():
            db_session.add(
                DatasetSourceSyncSchedule(
                    source_id=source.id,
                    actor_id=super_admin[0].id,
                    enabled=True,
                    state="scanning",
                    scan_id=None,
                )
            )
            await db_session.flush()
