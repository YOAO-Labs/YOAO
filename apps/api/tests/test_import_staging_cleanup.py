from contextlib import contextmanager
from types import SimpleNamespace

import pytest
from botocore.exceptions import ClientError

from app.services import import_staging_cleanup as cleanup


def error(code, status):
    return ClientError(
        {"Error": {"Code": code}, "ResponseMetadata": {"HTTPStatusCode": status}},
        "Test",
    )


class Store:
    def __init__(self, *, conditional=True, version=None):
        self.objects = {
            ("import", "stage/id/payload"): b"data",
            ("datasets", "original"): b"data",
        }
        self.conditional = conditional
        self.version = version
        self.deletes = []

    @contextmanager
    def client(self, **kwargs):
        yield self

    def head_object(self, Bucket, Key):
        if (Bucket, Key) not in self.objects:
            raise error("404", 404)
        return {}

    def put_object(self, Bucket, Key, Body, IfNoneMatch):
        assert IfNoneMatch == "*" and (Bucket, Key) not in self.objects
        self.objects[Bucket, Key] = Body
        return {"ETag": '"probe"'}

    def delete_object(self, Bucket, Key, **kwargs):
        if kwargs.get("IfMatch") == '"yoao-invalid-etag"' and self.conditional:
            raise error("PreconditionFailed", 412)
        self.deletes.append((Bucket, Key, kwargs))
        self.objects.pop((Bucket, Key), None)
        return {"ResponseMetadata": {"HTTPStatusCode": 204}}


def run_retire(
    monkeypatch, store, *, stage_sha="sha", final_sha="sha", final_tag='"final"'
):
    store.bucket = "import"
    original = SimpleNamespace(bucket="datasets", object_key="original")
    row = {
        "staging_key": "stage/id/payload",
        "sha256": "sha",
        "size_bytes": 4,
        "timeout_seconds": 60,
        "etag": '"final"',
        "version_id": None,
    }

    def inspect(client, bucket, key, **kwargs):
        return SimpleNamespace(
            sha256=stage_sha if bucket == "import" else final_sha,
            size_bytes=4,
            etag='"stage"' if bucket == "import" else final_tag,
            version_id=store.version if bucket == "import" else None,
        )

    monkeypatch.setattr(cleanup.writer, "inspect_staging", inspect)
    return cleanup._retire(store, store, original, row, {})


@pytest.mark.parametrize(
    "changes",
    [
        {"stage_sha": "different"},
        {"final_sha": "different"},
        {"final_tag": '"changed"'},
    ],
)
def test_never_deletes_when_either_copy_changed(monkeypatch, changes):
    store = Store()
    assert run_retire(monkeypatch, store, **changes) == "changed"
    assert not store.deletes


def test_unversioned_delete_requires_enforced_condition(monkeypatch):
    store = Store(conditional=False)
    assert run_retire(monkeypatch, store) == "retained"
    assert ("import", "stage/id/payload") in store.objects
    store = Store()
    assert run_retire(monkeypatch, store) == "deleted"
    assert store.deletes[-1] == ("import", "stage/id/payload", {"IfMatch": '"stage"'})


def test_versioned_delete_pins_exact_version(monkeypatch):
    store = Store(version="version-1")
    assert run_retire(monkeypatch, store) == "deleted"
    assert store.deletes == [("import", "stage/id/payload", {"VersionId": "version-1"})]


def test_only_exact_upload_keys_are_candidates():
    item = "12345678-1234-1234-1234-123456789abc"
    assert str(cleanup._candidate(f"dataset-uploads/{item}/source")) == item
    assert str(cleanup._candidate(f"__aap_upload_staging__/{item}/payload")) == item
    for key in (
        f"dataset-uploads/{item}/payload",
        f"mask-formats/{item}/source",
        f"dataset-uploads/{item}/source/other",
        "dataset-uploads/no-id/source",
    ):
        assert cleanup._candidate(key) is None


def test_completed_upload_needs_matching_saved_storage_and_age():
    from datetime import datetime, timedelta, timezone

    cutoff = datetime.now(timezone.utc) - cleanup.MIN_AGE
    key = "dataset-uploads/12345678-1234-1234-1234-123456789abc/source"
    source = SimpleNamespace(
        location_id=cleanup.LEGACY_LOCATION_ID,
        config_revision=1,
        endpoint_url="http://127.0.0.1:19000",
        bucket="import",
    )
    binding = {
        "location_id": str(source.location_id),
        "config_revision": 1,
        "binding_generation": 1,
        "endpoint_url": source.endpoint_url,
        "bucket": source.bucket,
        "storage_identity": cleanup.managed_storage_identity(
            source.endpoint_url, source.bucket
        ),
    }
    row = {
        "status": "verified",
        "origin": "direct",
        "owner_kind": "dataset",
        "completed_at": cutoff,
        "location_id": source.location_id,
        "staging_bucket": "import",
        "staging_key": key,
        "bucket": "datasets",
        "object_key": "final",
        "configuration": {"staging_binding": binding},
    }
    assert cleanup._matches(row, source, key, cutoff)
    assert not cleanup._matches(None, source, key, cutoff)
    for changes in (
        {"status": "allocated"},
        {"completed_at": None},
        {"completed_at": cutoff + timedelta(seconds=1)},
        {"staging_key": "unrelated"},
        {"bucket": "import", "object_key": key},
        {"configuration": {"staging_binding": {**binding, "binding_generation": 2}}},
        {
            "configuration": {
                "staging_binding": {**binding, "endpoint_url": "http://other"}
            }
        },
    ):
        assert not cleanup._matches({**row, **changes}, source, key, cutoff)


@pytest.mark.asyncio
async def test_skips_external_import_without_creating_an_s3_client(monkeypatch):
    from uuid import uuid4

    async def external(db, purpose):
        return SimpleNamespace(location_id=uuid4(), generation=2)

    monkeypatch.setattr(cleanup.storage_registry_data, "get_binding", external)
    assert not any((await cleanup.cleanup(None)).values())
