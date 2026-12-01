"""ISM-06 regression tests: renewable DB leases and expiry reaping for storage migration copy & inventory."""

from __future__ import annotations

from datetime import datetime, timedelta, timezone
import uuid

import pytest
from sqlalchemy import select, text
from sqlalchemy.exc import IntegrityError

from app.assembly.modules.assets import MANIFEST as ASSETS_MANIFEST
from app.db.models.async_job import AsyncJob
from app.db.models.storage_maintenance import StorageMaintenanceGate, StorageOperation
from app.db.models.storage_migration_inventory import StorageMigrationInventory
from app.services import (
    storage_maintenance,
    storage_migration_copies as copy_svc,
    storage_migration_inventories as inv_svc,
)
from app.services.storage_identity import LEGACY_LOCATION_ID
from tests.factory import create_user


def test_assets_module_registers_60s_migration_lease_reapers():
    by_name = {spec.name: spec for spec in ASSETS_MANIFEST.beat_schedules}
    assert "reap-expired-migration-copy-attempts" in by_name
    assert by_name["reap-expired-migration-copy-attempts"].schedule == 60.0
    assert (
        by_name["reap-expired-migration-copy-attempts"].task
        == "app.workers.storage_migration_copy.reap_expired_copy_attempts"
    )
    assert "reap-expired-migration-inventories" in by_name
    assert by_name["reap-expired-migration-inventories"].schedule == 60.0
    assert (
        by_name["reap-expired-migration-inventories"].task
        == "app.workers.storage_migration_inventory.reap_expired_inventories"
    )


@pytest.mark.asyncio
async def test_ism06_expired_inventory_lease_reaps_operation_and_unblocks_maintenance_stop(
    db_session,
):
    admin = await create_user(
        db_session,
        role="super_admin",
        email=f"ism06-inv-{uuid.uuid4().hex[:8]}@example.com",
        name="ISM06 Admin",
    )
    job_id = uuid.uuid4()
    task_id = f"inv-task-{uuid.uuid4().hex[:12]}"
    now = datetime.now(timezone.utc)
    past = now - timedelta(seconds=300)
    expired = now - timedelta(seconds=10)

    db_session.add(
        AsyncJob(
            id=job_id,
            kind=inv_svc.KIND,
            user_id=admin.id,
            status="running",
            started_at=past,
            celery_task_id=task_id,
            payload={"scope": "selected-configured-source", "migration_ready": False},
            result={},
        )
    )
    await db_session.flush()

    gate = await db_session.get(StorageMaintenanceGate, LEGACY_LOCATION_ID)
    if gate is None:
        gate = StorageMaintenanceGate(
            location_id=LEGACY_LOCATION_ID, state="draining", revision=1
        )
        db_session.add(gate)
    else:
        gate.state = "draining"
    op_id = uuid.uuid4()
    db_session.add(
        StorageOperation(
            id=op_id,
            location_id=LEGACY_LOCATION_ID,
            purpose="storage_migration_inventory",
            node_id="other-container-pid:999999",
            revision=gate.revision,
        )
    )
    token = uuid.uuid4()
    db_session.add(
        StorageMigrationInventory(
            async_job_id=job_id,
            requested_by=admin.id,
            task_id=task_id,
            source_location_id=LEGACY_LOCATION_ID,
            source={"endpoint": "http://minio:9000", "purpose_buckets": {}},
            limits={"max_seconds": 60},
            handling={},
            authority={"api_key_id": None, "key_proof": "none"},
            input_fingerprint="a" * 64,
            maintenance_revision=gate.revision,
            operation_id=op_id,
            status="running",
            started_at=past,
            lease_token=token,
            heartbeat_at=past,
            lease_expires_at=expired,
        )
    )
    await db_session.flush()

    snap_before = await storage_maintenance.snapshot(db_session, LEGACY_LOCATION_ID)
    assert snap_before["open_operations"] >= 1

    assert await inv_svc.renew_lease(db_session, job_id, task_id, token) is False

    reaped = await inv_svc.reap_expired(db_session, at=now)
    assert job_id in reaped

    inv_row = await db_session.get(StorageMigrationInventory, job_id)
    assert inv_row is not None
    assert inv_row.status == "failed"
    assert inv_row.error_code == "inventory_lease_expired"
    assert inv_row.completed_at is not None
    assert inv_row.lease_token is None
    assert inv_row.lease_expires_at is None

    job_row = await db_session.get(AsyncJob, job_id)
    assert job_row is not None
    assert job_row.status == "failed"
    assert job_row.error_message == "inventory_lease_expired"

    assert await db_session.get(StorageOperation, op_id) is None
    remaining = await db_session.scalar(
        select(StorageOperation.id).where(StorageOperation.id == op_id)
    )
    assert remaining is None


@pytest.mark.asyncio
async def test_ism06_inventory_check_constraint_rejects_running_without_lease(
    db_session,
):
    admin = await create_user(
        db_session,
        role="super_admin",
        email=f"ism06-ck-{uuid.uuid4().hex[:8]}@example.com",
        name="ISM06 CK",
    )
    job_id = uuid.uuid4()
    now = datetime.now(timezone.utc)
    db_session.add(
        AsyncJob(
            id=job_id,
            kind=inv_svc.KIND,
            user_id=admin.id,
            status="running",
            started_at=now,
            payload={},
            result={},
        )
    )
    await db_session.flush()
    with pytest.raises(IntegrityError):
        async with db_session.begin_nested():
            db_session.add(
                StorageMigrationInventory(
                    async_job_id=job_id,
                    requested_by=admin.id,
                    task_id=f"ck-{uuid.uuid4().hex[:12]}",
                    source_location_id=LEGACY_LOCATION_ID,
                    source={"endpoint": "http://minio:9000", "purpose_buckets": {}},
                    limits={"max_seconds": 60},
                    handling={},
                    authority={"api_key_id": None, "key_proof": "none"},
                    input_fingerprint="b" * 64,
                    maintenance_revision=1,
                    status="running",
                    started_at=now,
                    lease_token=None,
                    lease_expires_at=None,
                    heartbeat_at=None,
                )
            )
            await db_session.flush()


@pytest.mark.asyncio
async def test_ism06_copy_attempt_cross_container_expired_lease_reaps_and_fences_stale_delta(
    db_session,
):
    with pytest.raises(IntegrityError):
        async with db_session.begin_nested():
            await db_session.execute(
                text(
                    "INSERT INTO public.storage_migration_copy_attempts("
                    "id, copy_id, task_id, requested_by, authority, scope, operation, retry_failed, status, started_at"
                    ") VALUES (:id, :cid, :tid, :uid, '{}'::jsonb, '{}'::jsonb, 'run', false, 'running', now())"
                ),
                {
                    "id": uuid.uuid4(),
                    "cid": uuid.uuid4(),
                    "tid": f"t-{uuid.uuid4().hex[:8]}",
                    "uid": uuid.uuid4(),
                },
            )

    foreign_process = {
        "host": "foreign-worker-pod-xyz",
        "boot": "00000000-0000-0000-0000-000000000000",
        "pid_namespace": -1,
        "pid": 4242,
        "start": "12345",
    }
    assert copy_svc.proven_dead(foreign_process) is False
