from __future__ import annotations

import logging


from sqlalchemy.ext.asyncio import AsyncSession
from app.modules.labeling.quality_data_contract import (
    CheckRasterMaskReference,
    QUALITY_DATA_PROTOCOL,
    ReadRasterMaskReferences,
)

from app.services.labeling_quality_data import quality_data_command

log = logging.getLogger(__name__)


async def referenced_raster_mask_keys(db: AsyncSession) -> set[str]:
    """Return the complete live cross-domain root set for content-addressed masks."""
    rows = await quality_data_command(
        db,
        ReadRasterMaskReferences(
            schema=QUALITY_DATA_PROTOCOL,
            operation="read_all_references",
        ),
    )
    return {str(key) for key in rows if key} if isinstance(rows, list) else set()


async def is_raster_mask_key_referenced(db: AsyncSession, key: str) -> bool:
    value = await quality_data_command(
        db,
        CheckRasterMaskReference(
            schema=QUALITY_DATA_PROTOCOL,
            operation="check_reference",
            object_key=key,
        ),
    )
    return value is True
