"""Retire only expired, verified copies of published direct-upload originals."""

import logging
import uuid
from datetime import datetime, timedelta, timezone

from botocore.exceptions import ClientError
from sqlalchemy import text

from app.services import (
    import_storage_target,
    managed_original_creation as creation,
    managed_original_writer as writer,
    storage_registry_data,
    storage_access,
)
from app.services.managed_original_reclaim_fence import shared
from app.services.storage_identity import LEGACY_LOCATION_ID, managed_storage_identity
from app.services.storage_io_settlement import settled_io

log = logging.getLogger(__name__)
MIN_AGE = timedelta(days=1)
DATASETS = "dataset-uploads"
TASKS = creation.STAGING_PREFIX


def _candidate(key):
    parts = key.split("/")
    if len(parts) != 3 or (parts[0], parts[2]) not in {
        (DATASETS, "source"),
        (TASKS, "payload"),
    }:
        return None
    try:
        identifier = uuid.UUID(parts[1])
    except ValueError:
        return None
    return identifier if str(identifier) == parts[1] else None


_DATASET = text("""
    SELECT c.*
    FROM yoao_assets_v1.original_asset_for_item(:id, false) a
    CROSS JOIN LATERAL yoao_assets_v1.managed_original_locations(a.id, false, true) l
    CROSS JOIN LATERAL yoao_assets_v1.local_original_receipt(l.creation_id) c
    WHERE a.verification_state = 'verified' AND a.checksum_algorithm = 'sha256'
      AND a.checksum_value = c.sha256 AND a.size_bytes = c.size_bytes
      AND l.role = 'managed_original' AND l.reference_state = 'present'
      AND (l.location_id, l.bucket, l.object_key, l.etag) =
          (c.location_id, c.bucket, c.object_key, c.etag)
      AND c.owner_kind = 'dataset' AND c.authority->>'kind' = 'dataset_upload'
      AND c.authority->>'item_id' = CAST(a.dataset_item_id AS text)
      AND c.input_fingerprint = encode(sha256(convert_to(CAST(c.configuration AS text),'UTF8')),'hex')
""")

_TASK = text("""
    SELECT c.*
    FROM yoao_assets_v1.task_original_source(:id, false) t
    CROSS JOIN LATERAL yoao_assets_v1.local_original_receipt(t.creation_id) c
    WHERE c.id = :id AND c.owner_kind = 'task'
      AND (t.task_id,t.project_id,t.location_id,t.storage_identity,t.bucket,t.object_key,
           t.etag,t.sha256,t.size_bytes) =
          (c.task_id,c.project_id,c.location_id,c.storage_identity,c.bucket,c.object_key,
           c.etag,c.sha256,c.size_bytes)
      AND t.version_id IS NOT DISTINCT FROM c.version_id
""")


def _matches(row, source, key, cutoff):
    if (
        not row
        or row["status"] != "verified"
        or row["origin"] != "direct"
        or not row["completed_at"]
        or row["completed_at"] > cutoff
        or row["location_id"] != LEGACY_LOCATION_ID
        or row["staging_bucket"] != source.bucket
        or row["staging_key"] != key
        or (source.bucket, key) == (row["bucket"], row["object_key"])
    ):
        return False
    config = row["configuration"]
    if row["owner_kind"] == "dataset":
        return config.get("staging_binding") == {
            "location_id": str(source.location_id),
            "config_revision": source.config_revision,
            "binding_generation": 1,
            "endpoint_url": source.endpoint_url,
            "bucket": source.bucket,
            "storage_identity": managed_storage_identity(
                source.endpoint_url, source.bucket
            ),
        }
    if creation._digest(config) != row["input_fingerprint"]:
        return False
    owner = creation.staging_owner(row)
    return (
        owner.location_id == source.location_id
        and owner.ref["endpoint_url"] == source.endpoint_url
    )


def _missing(exc):
    return (
        isinstance(exc, ClientError)
        and exc.response.get("ResponseMetadata", {}).get("HTTPStatusCode") == 404
        and exc.response.get("Error", {}).get("Code")
        in {"404", "NotFound", "NoSuchKey", "NoSuchVersion"}
    )


def _conditional_delete_supported(client, owner):
    """A disposable, uniquely named probe prevents an ignored IfMatch deleting data."""
    key = ".yoao-delete-probe/" + str(uuid.uuid4())
    reply = client.put_object(
        Bucket=owner.bucket, Key=key, Body=b"YOAO", IfNoneMatch="*"
    )
    if reply.get("VersionId") is not None:
        client.delete_object(Bucket=owner.bucket, Key=key, VersionId=reply["VersionId"])
        return False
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


def _retire(source_target, target, original, row, qualified):
    """Read both copies, then remove only the observed staging version or ETag."""
    with (
        source_target.client(single_attempt=True) as source,
        target.client(single_attempt=True) as final,
    ):
        try:
            source.head_object(Bucket=source_target.bucket, Key=row["staging_key"])
        except ClientError as exc:
            if _missing(exc):
                return "absent"
            raise
        stage = writer.inspect_staging(
            source,
            source_target.bucket,
            row["staging_key"],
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
        params = {"Bucket": source_target.bucket, "Key": row["staging_key"]}
        recorded = row.get("source") or {}
        if recorded.get("version_id") not in (None, stage.version_id) or recorded.get(
            "etag"
        ) not in (None, stage.etag):
            return "changed"
        if stage.version_id is not None:
            params["VersionId"] = stage.version_id
        else:
            if "conditional" not in qualified:
                qualified["conditional"] = _conditional_delete_supported(
                    source, source_target
                )
            if not qualified["conditional"]:
                return "retained"
            params["IfMatch"] = stage.etag
        reply = source.delete_object(**params)
        if reply.get("ResponseMetadata", {}).get("HTTPStatusCode") not in {200, 204}:
            raise RuntimeError("staging_delete_unacknowledged")
        return "deleted"


async def _one(db, source, key, identifier, cutoff, qualified):
    query = _DATASET if key.startswith(DATASETS + "/") else _TASK
    row = (await db.execute(query, {"id": identifier})).mappings().one_or_none()
    if not _matches(row, source, key, cutoff):
        return "retained"
    original = creation.original_locator(row)
    if any(
        getattr(original, field) != row[field]
        for field in ("location_id", "bucket", "object_key", "storage_identity")
    ):
        return "retained"
    target = await creation._original_storage(row).target_for_ref(db, original.ref)
    if target.endpoint_url != source.endpoint_url:
        return "retained"
    await db.commit()
    async with await storage_access.acquire(
        db, source.location_id, "import_staging_cleanup"
    ):
        async with db.begin():
            await shared(db, original.bucket, original.object_key)
            return await settled_io(_retire, source, target, original, row, qualified)


def _list_page(source, prefix, token):
    with source.client(single_attempt=True) as client:
        return client.list_objects_v2(
            Bucket=source.bucket,
            Prefix=prefix + "/",
            **({"ContinuationToken": token} if token else {}),
        )


async def cleanup(db):
    """Only list the current platform import bucket. Receipts authorize each key."""
    result = dict.fromkeys(("deleted", "retained", "absent", "changed", "failed"), 0)
    binding = await storage_registry_data.get_binding(db, "import")
    if (
        not binding
        or binding.location_id != LEGACY_LOCATION_ID
        or binding.generation != 1
    ):
        return result
    location = await storage_registry_data.get_location(db, LEGACY_LOCATION_ID)
    source = await import_storage_target.target_for(db, location)
    if source.bucket != binding.bucket:
        return result
    await db.commit()
    cutoff = datetime.now(timezone.utc) - MIN_AGE
    qualified = {}
    for prefix in (DATASETS, TASKS):
        token = None
        while True:
            async with await storage_access.acquire(
                db, source.location_id, "import_staging_list"
            ):
                page = await settled_io(_list_page, source, prefix, token)
            for obj in page.get("Contents", []):
                key = obj["Key"]
                identifier = _candidate(key)
                if identifier is None or obj["LastModified"] > cutoff:
                    result["retained"] += 1
                    continue
                try:
                    outcome = await _one(db, source, key, identifier, cutoff, qualified)
                    result[outcome] += 1
                except Exception as exc:
                    result["failed"] += 1
                    log.warning(
                        "Upload staging retained %s (%s)",
                        identifier,
                        type(exc).__name__,
                    )
                finally:
                    await db.rollback()
            token = page.get("NextContinuationToken")
            if not token:
                break
    return result
