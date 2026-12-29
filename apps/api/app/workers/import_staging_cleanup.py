"""Scheduled cleanup of verified, published direct-upload staging."""

import asyncio

from app.services.import_staging_cleanup import cleanup
from app.workers._db import task_session
from app.workers.celery_app import celery_app


async def _run():
    async with task_session() as db:
        return await cleanup(db)


@celery_app.task(
    name="app.workers.import_staging_cleanup.purge_published_import_staging"
)
def purge_published_import_staging():
    return asyncio.run(_run())
