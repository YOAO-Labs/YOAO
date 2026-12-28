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

    def get_bucket_versioning(self, Bucket):
        return {"Status": "Enabled"} if self.version else {}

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
    owner = SimpleNamespace(
        bucket="import",
        location_id="id",
        key_prefix="stage/id/",
        key=lambda _: "stage/id/payload",
    )
    original = SimpleNamespace(bucket="datasets", object_key="original")
    row = {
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
    return cleanup._retire(store, store, owner, original, row, {})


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


def test_only_exact_managed_staging_keys_are_candidates():
    identifier = "12345678-1234-1234-1234-123456789abc"
    base = {"id": identifier, "status": "verified"}
    assert cleanup._managed_stage(
        {**base, "staging_key": f"__aap_upload_staging__/{identifier}/payload"}
    )
    assert cleanup._managed_stage(
        {
            **base,
            "staging_key": f"_aap_managed/import/__aap_upload_staging__/{identifier}/payload",
        }
    )
    assert not cleanup._managed_stage(
        {**base, "staging_key": f"dataset-uploads/{identifier}/source"}
    )
    assert not cleanup._managed_stage(
        {**base, "staging_key": f"__aap_upload_staging__/{identifier}/other"}
    )
    assert not cleanup._managed_stage(
        {
            **base,
            "status": "written",
            "staging_key": f"__aap_upload_staging__/{identifier}/payload",
        }
    )
