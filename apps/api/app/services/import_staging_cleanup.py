"""Retire only expired, verified copies of published direct-upload originals."""

import logging
import uuid
from datetime import datetime, timedelta, timezone

from botocore.exceptions import ClientError
from sqlalchemy import text

from app.services import (
    import_storage,
    managed_original_creation as creation,
    managed_original_writer as writer,
    saved_media_io,
    storage_access,
)
from app.services.storage_io_settlement import settled_io

log = logging.getLogger(__name__)
PAGE = 500
MIN_AGE = timedelta(days=1)


async def _pages(db, function, keys):
    cursors = dict.fromkeys(keys)
    arguments = ", ".join(
        f"CAST(:{key} AS {'text' if key == 'bucket' else 'uuid'})" for key in keys
    )
    query = text(
        f"SELECT value FROM yoao_assets_v1.{function}({arguments}, :limit) AS value"
    )
    while True:
        rows = (await db.scalars(query, {**cursors, "limit": PAGE})).all()
        yield rows
        if len(rows) < PAGE:
            return
        cursors = {
            key: rows[-1][
                "id"
                if key == "id"
                else "asset_id"
                if key == "asset"
                else "location_id"
                if key == "location"
                else "bucket"
            ]
            for key in keys
        }


def _missing(exc):
    return (
        isinstance(exc, ClientError)
        and exc.response.get("ResponseMetadata", {}).get("HTTPStatusCode") == 404
        and exc.response.get("Error", {}).get("Code")
        in {"404", "NotFound", "NoSuchKey", "NoSuchVersion"}
    )


def _conditional_delete_supported(client, owner):
    """A disposable, uniquely named probe prevents an ignored IfMatch deleting data."""
    prefix = owner.key_prefix.rsplit("/", 2)[0] + "/"
    key = prefix + str(uuid.uuid4()) + "/payload"
    reply = client.put_object(
        Bucket=owner.bucket, Key=key, Body=b"YOAO", IfNoneMatch="*"
    )
    tag = reply["ETag"]
    try:
        try:
            client.delete_object(
                Bucket=owner.bucket, Key=key, IfMatch='"yoao-invalid-etag"'
            )
        except ClientError as exc:
            return exc.response.get("ResponseMetadata", {}).get(
                "HTTPStatusCode"
            ) == 412 and exc.response.get("Error", {}).get("Code") in {
                "412",
                "PreconditionFailed",
            }
        return False
    finally:
        try:
            client.delete_object(Bucket=owner.bucket, Key=key, IfMatch=tag)
        except ClientError as exc:
            if (
                not _missing(exc)
                and exc.response.get("ResponseMetadata", {}).get("HTTPStatusCode")
                != 412
            ):
                raise


def _retire(source_target, target, owner, original, row, qualified):
    """Read both copies, then remove only the observed staging version or ETag."""
    with (
        source_target.client(single_attempt=True) as source,
        target.client(single_attempt=True) as final,
    ):
        try:
            source.head_object(Bucket=owner.bucket, Key=owner.key("payload"))
        except ClientError as exc:
            if _missing(exc):
                return "absent"
            raise
        stage = writer.inspect_staging(
            source,
            owner.bucket,
            owner.key("payload"),
            max_bytes=row["size_bytes"],
            timeout_seconds=row["timeout_seconds"],
        )
        if (stage.sha256, stage.size_bytes) != (row["sha256"], row["size_bytes"]):
            return "changed"
        published = writer.inspect_staging(
            final,
            original.bucket,
            original.object_key,
            max_bytes=row["size_bytes"],
            timeout_seconds=row["timeout_seconds"],
        )
        if (
            published.sha256,
            published.size_bytes,
            published.etag,
            published.version_id,
        ) != (row["sha256"], row["size_bytes"], row["etag"], row["version_id"]):
            return "changed"
        params = {"Bucket": owner.bucket, "Key": owner.key("payload")}
        if stage.version_id is not None:
            params["VersionId"] = stage.version_id
        else:
            status = source.get_bucket_versioning(Bucket=owner.bucket).get("Status")
            if status is not None:
                return "retained"
            group = (
                owner.location_id,
                owner.bucket,
                owner.key_prefix.rsplit("/", 2)[0],
            )
            if group not in qualified:
                qualified[group] = _conditional_delete_supported(source, owner)
            if not qualified[group]:
                return "retained"
            params["IfMatch"] = stage.etag
        reply = source.delete_object(**params)
        if reply.get("ResponseMetadata", {}).get("HTTPStatusCode") not in {200, 204}:
            raise RuntimeError("staging_delete_unacknowledged")
        return "deleted"


async def _one(db, identifier, asset_id, qualified):
    row = await creation._read(db, identifier)
    if (
        row is None
        or row["origin"] != "direct"
        or row["status"] != "verified"
        or row["allocated_at"] > datetime.now(timezone.utc) - MIN_AGE
        or row["owner_kind"] not in {"dataset", "task"}
        or creation._digest(row["configuration"]) != row["input_fingerprint"]
    ):
        return "retained"
    owner = creation.staging_owner(row)
    original = creation.original_locator(row)
    if any(
        getattr(original, key) != row[key]
        for key in ("location_id", "bucket", "object_key", "storage_identity")
    ):
        return "retained"
    if (owner.location_id, owner.bucket, owner.key("payload")) == (
        original.location_id,
        original.bucket,
        original.object_key,
    ):
        return "retained"
    if row["owner_kind"] == "dataset":
        if asset_id is None:
            return "retained"
        links = (
            (
                await db.execute(
                    text(
                        "SELECT * FROM yoao_assets_v1.managed_original_locations(:asset, false, true)"
                    ),
                    {"asset": uuid.UUID(asset_id)},
                )
            )
            .mappings()
            .all()
        )
        if not any(
            link["creation_id"] == identifier
            and link["location_id"] == row["location_id"]
            and link["bucket"] == row["bucket"]
            and link["object_key"] == row["object_key"]
            and link["etag"] == row["etag"]
            for link in links
        ):
            return "retained"
    else:
        link = (
            (
                await db.execute(
                    text(
                        "SELECT * FROM yoao_assets_v1.task_original_source(:id, false)"
                    ),
                    {"id": identifier},
                )
            )
            .mappings()
            .one_or_none()
        )
        if link is None or any(
            link[key] != row[key]
            for key in (
                "task_id",
                "project_id",
                "location_id",
                "bucket",
                "object_key",
                "etag",
                "sha256",
                "size_bytes",
                "version_id",
            )
        ):
            return "retained"
    source_target = await import_storage.io_target(db, owner)
    target = await creation._original_storage(row).target_for_ref(db, original.ref)
    if saved_media_io.registered(source_target) or saved_media_io.registered(target):
        return "retained"
    await db.commit()
    async with await storage_access.acquire(
        db, owner.location_id, "import_staging_cleanup"
    ):
        async with await storage_access.acquire(
            db, original.location_id, "import_original_check"
        ):
            from app.services.managed_original_reclaim_fence import shared

            from sqlalchemy.ext.asyncio import async_sessionmaker

            async with async_sessionmaker(storage_access.engine(db))() as fence:
                await shared(fence, original.bucket, original.object_key)
                return await settled_io(
                    _retire, source_target, target, owner, original, row, qualified
                )


def _managed_stage(item):
    try:
        identifier = str(uuid.UUID(item["id"]))
        key = item.get("staging_key")
        suffix = f"{creation.STAGING_PREFIX}/{identifier}/payload"
        return (
            item.get("status") == "verified"
            and isinstance(key, str)
            and (key == suffix or key.endswith("/" + suffix))
        )
    except (KeyError, ValueError, TypeError, AttributeError):
        return False


def _listed_keys(target, owner, prefix, wanted):
    with target.client(single_attempt=True) as client:
        pages = client.get_paginator("list_objects_v2").paginate(
            Bucket=owner.bucket, Prefix=prefix
        )
        return {
            item["Key"]
            for page in pages
            for item in page.get("Contents", [])
            if item["Key"] in wanted
        }


async def _present(db, candidates, result):
    groups = {}
    for item in candidates:
        ref = item.get("staging_ref") or {}
        endpoint = ref.get("endpoint_url") or item.get("saved_endpoint")
        key = item["staging_key"]
        prefix = key.rsplit("/", 2)[0] + "/"
        groups.setdefault((endpoint, item["staging_bucket"], prefix), []).append(item)
    present = []
    for (_, _, prefix), group in groups.items():
        try:
            for item in group:
                try:
                    row = await creation._read(db, uuid.UUID(item["id"]))
                    owner = creation.staging_owner(row)
                    target = await import_storage.io_target(db, owner)
                    break
                except Exception as exc:
                    await db.rollback()
                    log.warning(
                        "Import staging owner retained %s (%s)",
                        item["id"],
                        type(exc).__name__,
                    )
            else:
                result["retained"] += len(group)
                continue
            if saved_media_io.registered(target):
                result["retained"] += len(group)
                continue
            await db.commit()
            async with await storage_access.acquire(
                db, owner.location_id, "import_staging_list"
            ):
                keys = await settled_io(
                    _listed_keys,
                    target,
                    owner,
                    prefix,
                    {item["staging_key"] for item in group},
                )
            for item in group:
                if item["staging_key"] in keys:
                    present.append(item)
                else:
                    result["absent"] += 1
        except Exception as exc:
            await db.rollback()
            result["failed"] += len(group)
            log.warning(
                "Import staging listing retained group (%s)", type(exc).__name__
            )
    return present


async def cleanup(db):
    """Scan metadata once per day. Read bytes only for still-present candidates."""
    candidates = []
    async for page in _pages(db, "inventory_managed_original_creations", ("id",)):
        candidates.extend(row for row in page if _managed_stage(row))
    if not candidates:
        return {"deleted": 0, "retained": 0, "absent": 0, "changed": 0, "failed": 0}
    result = dict.fromkeys(("deleted", "retained", "absent", "changed", "failed"), 0)
    candidates = await _present(db, candidates, result)
    if not candidates:
        return result
    wanted = {
        (str(row["location_id"]), row["bucket"], row["object_key"], row["etag"])
        for row in candidates
    }
    assets = {}
    async for page in _pages(
        db, "inventory_dataset_asset_locations", ("asset", "location", "bucket")
    ):
        for link in page:
            key = (
                str(link["location_id"]),
                link["bucket"],
                link["object_key"],
                link.get("etag"),
            )
            if key in wanted and link.get("reference_state") == "present":
                assets[key] = link["asset_id"]
    await db.commit()
    qualified = {}
    for item in candidates:
        key = (
            str(item["location_id"]),
            item["bucket"],
            item["object_key"],
            item["etag"],
        )
        try:
            outcome = await _one(db, uuid.UUID(item["id"]), assets.get(key), qualified)
            result[outcome] += 1
        except Exception as exc:
            await db.rollback()
            result["failed"] += 1
            log.warning(
                "Import staging cleanup retained creation %s (%s)",
                item["id"],
                type(exc).__name__,
            )
    return result
