"""Keep existing fake-provider lifecycle tests at the transport boundary."""

import asyncio
from unittest.mock import AsyncMock

from app.services import training_storage_io
from app.services.dataset_assets import LEGACY_LOCATION_ID
from app.services.storage import storage_service


def mock_legacy_transport(monkeypatch):
    async def run(
        db,
        owner,
        purpose,
        callback,
        *args,
        target=None,
        on_acquired=None,
        expected_revision=None,
        node_id=None,
        timeout=None,
        accounting=None,
        source_attempt=None,
        source_boot=None,
        source_deletion=None,
        source_key=None,
        **kwargs,
    ):
        assert owner.location_id == LEGACY_LOCATION_ID
        if on_acquired is not None:
            await on_acquired(None)
        return await asyncio.to_thread(callback, storage_service, *args, **kwargs)

    async def prepare(db, owner, **kwargs):
        return owner

    def physical(target, callback, *args, accounting=None, source=None, **kwargs):
        return callback(storage_service, *args, **kwargs)

    monkeypatch.setattr(training_storage_io, "run", run)
    monkeypatch.setattr(training_storage_io, "prepare", prepare)
    monkeypatch.setattr(training_storage_io, "physical", physical)
    monkeypatch.setattr(
        training_storage_io.artifact_reads, "resolve", AsyncMock(return_value=None)
    )
