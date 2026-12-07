"""Select the durable Labeling collector and its independently owned byte port."""

from __future__ import annotations

from contextlib import contextmanager
from uuid import uuid4

from yoao_assets_mask_content import gc_contract as byte
from yoao_assets_mask_content.gc_client import MaskGcClient
from yoao_assets_mask_content.gc_storage import S3MaskGcStore

from app.config import settings
from app.services.mask_gc import IndependentMaskGcDatabase
from app.services.mask_gc_core import contract as c
from app.services.mask_gc_core.coordinator import run_cycle
from app.services.raster_mask_contract import RasterMaskContractError
from app.services.storage import storage_service


@contextmanager
def mask_gc_storage_owner(storage):
    """Remote byte configuration is authoritative, including missing cleanup data."""
    if not (settings.assets_mask_content_url or settings.assets_mask_cleanup_url):
        yield S3MaskGcStore(storage.client, storage.bucket)
        return
    with MaskGcClient(
        settings.assets_mask_cleanup_url,
        settings.assets_mask_cleanup_token,
        timeout_seconds=settings.assets_mask_content_timeout_seconds,
    ) as owner:
        yield owner


async def collect_raster_masks(session_factory, request: c.RunRequest) -> c.CycleStats:
    """Run the raster mask GC coordinator in-process against the configured byte store."""
    if type(request) is not c.RunRequest:
        raise c.MaskGcFailure("invalid_request")
    request = c.RunRequest.model_validate(request.model_dump(mode="python"))
    try:
        with mask_gc_storage_owner(storage_service) as storage:
            return await run_cycle(
                IndependentMaskGcDatabase(session_factory),
                storage,
                worker_id=uuid4(),
                **request.model_dump(mode="python"),
            )
    except (c.MaskGcFailure, byte.MaskGcFailure):
        raise RasterMaskContractError(
            status_code=503,
            reason="mask_gc_unavailable",
            message="Mask collection authority is unavailable",
            retryable=True,
        ) from None
