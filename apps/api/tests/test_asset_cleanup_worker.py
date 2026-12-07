import asyncio
import threading
from unittest.mock import AsyncMock, Mock
from uuid import uuid4

import pytest
from yoao_assets_images.contract import ClaimedNativePyramidRetirement

from app.modules.assets_cleanup.contract import ImageGarbageClaim
from app.modules.assets_cleanup.worker import CleanupDataPort, run_cleanup_round


@pytest.mark.asyncio
async def test_large_outbox_scan_still_deletes_and_acknowledges_image_garbage():
    claim = ImageGarbageClaim(
        garbage_id=uuid4(), lease_token=uuid4(), prefix=f"image-pyramids/{uuid4()}/g3/"
    )
    data = AsyncMock(spec=CleanupDataPort)
    data.pending.return_value = ()
    pending = [(claim,), ()]

    async def claim_image_garbage(*, worker_id, lease_seconds, batch_size):
        assert 1 <= batch_size <= 100
        return pending.pop(0)

    data.claim_image_garbage.side_effect = claim_image_garbage
    data.claim_native_pyramid_retirement.return_value = ClaimedNativePyramidRetirement(
        claim=None
    )
    inputs = AsyncMock()
    inputs.collect_once.return_value = 0
    storage = Mock()
    storage_stop = threading.Event()
    result = await run_cleanup_round(
        data,
        storage,
        bucket="media-cache",
        page_size=1000,
        worker_id=uuid4(),
        input_collector=inputs,
        video_collector=inputs,
        native_storage=Mock(),
        stop=asyncio.Event(),
        storage_stop=storage_stop,
    )

    assert result == {"completed": 1, "failed": 0, "lane_failures": 0}
    data.pending.assert_awaited_once_with(bucket="media-cache", cursor=None, limit=1000)
    storage.delete_prefix.assert_called_once_with(claim.prefix, storage_stop)
    data.complete_image_garbage.assert_awaited_once_with(claim)
