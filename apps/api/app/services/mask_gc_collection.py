"""Select the durable Labeling collector and its independently owned byte port."""

from __future__ import annotations

from contextlib import contextmanager

from yoao_assets_mask_content.gc_client import MaskGcClient
from yoao_assets_mask_content.gc_storage import S3MaskGcStore

from app.config import settings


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
