import asyncio
from contextlib import closing
from datetime import UTC, datetime, timedelta
import os
from pathlib import Path
from runpy import run_path
import secrets
import threading
from unittest.mock import AsyncMock, Mock
from uuid import uuid4

import asyncpg
import httpx
import pytest
from sqlalchemy import text
from sqlalchemy.ext.asyncio import async_sessionmaker
from yoao_media_images.contract import ClaimedNativePyramidRetirement

from app.modules.assets_cleanup.config import load_config
from app.modules.assets_cleanup.contract import AssetStorageDeletion, ImageGarbageClaim
from app.modules.assets_cleanup.data import DataContractError, StorageDeletionData
from app.modules.assets_cleanup.object_store import S3PrefixDeleter
from app.modules.assets_cleanup.worker import (
    CleanupDataPort,
    drain_pending,
    run_cleanup_round,
)
from tests import test_dataset_source_deletion as source
from tests.disposable_service import disposable_service
from tests.grant_script import apply_grant_script, isolated_login

ROOT = Path(__file__).resolve().parents[3]
_ACK = "yoao_assets_v1.complete_storage_deletion(uuid, uuid)"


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


@pytest.fixture
async def cleanup_login(grant_engine):
    async with (
        isolated_login(grant_engine, "cleanup_worker") as (role, password),
        isolated_login(grant_engine, "cleanup_app") as (application_role, _),
    ):
        installed = await apply_grant_script(
            grant_engine.url,
            ROOT / "infra/docker/pg-lan-production-grants.sql",
            {"application_role": application_role, "asset_cleanup_role": role},
        )
        assert installed.returncode == 0, installed.stderr
        yield grant_engine.url.set(
            drivername="postgresql", username=role, password=password
        )


@pytest.fixture
async def cleanup_storage(cleanup_login):
    image = (
        os.environ.get("YOAO_TEST_S3_IMAGE_ID")
        or run_path(str(ROOT / "scripts/ci_s3_image.py"))["REGISTRY_IMAGE"]
    )
    access, secret = secrets.token_hex(8), secrets.token_hex(24)
    with disposable_service(
        image,
        9000,
        {"RUSTFS_ACCESS_KEY": access, "RUSTFS_SECRET_KEY": secret},
        "/data",
        "--address",
        ":9000",
    ) as port:
        endpoint = f"http://127.0.0.1:{port}"
        async with httpx.AsyncClient(trust_env=False) as client, asyncio.timeout(20):
            while True:
                try:
                    ready = await client.get(f"{endpoint}/health")
                    if ready.status_code == 200:
                        break
                except httpx.TransportError:
                    pass
                await asyncio.sleep(0.1)
        config = load_config(
            {
                "ASSET_CLEANUP_DATABASE_URL": cleanup_login.render_as_string(
                    hide_password=False
                ),
                "ASSET_CLEANUP_S3_ENDPOINT": endpoint,
                "ASSET_CLEANUP_S3_ACCESS_KEY": access,
                "ASSET_CLEANUP_S3_SECRET_KEY": secret,
                "ASSET_CLEANUP_BUCKET": "media-cache-test",
                "ASSET_CLEANUP_INPUTS_BUCKET": "inputs-test",
                "ASSET_CLEANUP_NATIVE_STORAGE_URL": endpoint,
                "ASSET_CLEANUP_NATIVE_STORAGE_TOKEN": secrets.token_hex(24),
            }
        )
        storage = S3PrefixDeleter(config)
        with closing(storage.client):
            storage.client.create_bucket(Bucket=storage.bucket)
            yield storage


@pytest.mark.asyncio
async def test_source_lease_blocks_deletion_and_lost_ack_recovers_after_restart(
    grant_engine, cleanup_login, cleanup_storage
):
    lease = datetime.now(UTC) + timedelta(hours=1)
    case = await source._seed(
        grant_engine, item_count=2, with_pyramid=True, lease_expires_at=lease
    )
    asset = case["asset_id"]
    operation = uuid4()
    bucket = cleanup_storage.bucket
    prefix = f"image-pyramids/{asset}/"
    target = {prefix + "manifest.json", prefix + "tiles/0.webp"}
    retained = {case["file_paths"][0], f"image-pyramids/{uuid4()}/tile.webp"}
    client = cleanup_storage.client
    dsn = cleanup_login.render_as_string(hide_password=False)
    owner = async_sessionmaker(grant_engine)
    row = text(
        "SELECT not_before, completed_at FROM public.asset_storage_deletions "
        "WHERE operation_id=:op AND asset_id=:asset"
    )
    params = {"op": operation, "asset": asset}

    def keys():
        return {
            item["Key"]
            for item in client.list_objects_v2(Bucket=bucket).get("Contents", [])
        }

    async def drain(data):
        return await drain_pending(
            data,
            cleanup_storage,
            bucket=bucket,
            page_size=1,
            stop=asyncio.Event(),
            storage_stop=threading.Event(),
        )

    try:
        for key in target | retained:
            client.put_object(Bucket=bucket, Key=key, Body=key.encode())
        async with owner.begin() as db:
            result = await source._delete(
                db, case, operation, item_id=case["item_ids"][0], bucket=bucket
            )
            assert result["data"]["queued_storage_deletions"] == 1
            assert (await db.execute(row, params)).one().not_before >= lease

        async with asyncpg.create_pool(dsn, min_size=1, max_size=1) as pool:
            data = StorageDeletionData(pool)
            await data.verify_role_scope()
            assert (await drain(data))["pages"] == 0
            with pytest.raises(DataContractError, match="did not acknowledge"):
                await data.complete(
                    AssetStorageDeletion(
                        operation_id=operation,
                        asset_id=asset,
                        bucket=bucket,
                        prefix=prefix,
                    )
                )
            assert keys() == target | retained
            async with owner.begin() as db:
                assert (await db.execute(row, params)).one().completed_at is None
                await db.execute(
                    text(
                        "UPDATE public.asset_storage_deletions SET not_before=now() "
                        "WHERE operation_id=:op AND asset_id=:asset"
                    ),
                    params,
                )
                await db.execute(
                    text(
                        f'REVOKE EXECUTE ON FUNCTION {_ACK} FROM "{cleanup_login.username}"'
                    )
                )
            assert await drain(data) == {"completed": 0, "failed": 1, "pages": 1}
            assert keys() == retained

        async with owner.begin() as db:
            assert (await db.execute(row, params)).one().completed_at is None
            await db.execute(
                text(f'GRANT EXECUTE ON FUNCTION {_ACK} TO "{cleanup_login.username}"')
            )
        async with asyncpg.create_pool(dsn, min_size=1, max_size=1) as pool:
            restarted = StorageDeletionData(pool)
            assert await drain(restarted) == {"completed": 1, "failed": 0, "pages": 1}
            assert (await drain(restarted))["pages"] == 0
        async with owner() as db:
            assert (await db.execute(row, params)).one().completed_at is not None
        assert keys() == retained
        for key in retained:
            assert (
                client.get_object(Bucket=bucket, Key=key)["Body"].read() == key.encode()
            )
    finally:
        await source._cleanup(grant_engine, case)
