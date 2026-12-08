"""Process due self-deactivation requests on schedule."""

from __future__ import annotations

import asyncio
import logging

from app.services.deactivation_service import process_due_deactivations_direct
from app.workers._db import task_session
from app.workers.celery_app import celery_app

log = logging.getLogger(__name__)


@celery_app.task(
    bind=True,
    name="app.workers.deactivation.process_deactivation_requests",
    retry_backoff=True,
    retry_jitter=True,
)
def process_deactivation_requests(self) -> dict:
    return asyncio.run(_process_async())


async def _process_async() -> dict:
    total_processed = 0
    total_blocked = 0
    async with task_session() as db:
        while True:
            processed, blocked = await process_due_deactivations_direct(db, limit=256)
            total_processed += processed
            total_blocked += blocked
            if processed == 0:
                break
    log.info(
        "process_deactivation_requests done: processed=%d blocked_last_super_admin=%d",
        total_processed,
        total_blocked,
    )
    return {"processed": total_processed}
