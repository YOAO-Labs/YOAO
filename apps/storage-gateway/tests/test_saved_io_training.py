from contextlib import asynccontextmanager
from hashlib import sha256
from io import BytesIO
from tempfile import TemporaryFile
from uuid import uuid4

import pytest
from botocore.exceptions import ClientError

from yoao_storage_gateway.saved_io import SavedIOError
from yoao_storage_gateway_runtime import saved_io_training
from yoao_storage_gateway_runtime.saved_io import Registry
from yoao_storage_gateway_runtime.saved_io_storage import PinnedS3, physical_thread

pytestmark = pytest.mark.asyncio


class _TrainingStore:
    """One authorized SQL object and a versioned S3 provider."""

    bucket = "training"
    run = staticmethod(physical_thread)

    def __init__(self, scope, member, payload):
        self.registry = Registry()
        saved_io_training.register(self.registry)
        owner, boot = str(uuid4()), str(uuid4())
        attempt = str(uuid4()) if scope == "run" else None
        self.subject = {
            "permit": str(uuid4()),
            "scope": scope,
            "owner": owner,
            "attempt": attempt,
            "boot": boot,
            "member": member,
            "evidence": {
                "sha256": sha256(payload).hexdigest(),
                "size_bytes": len(payload),
                "content_type": "application/octet-stream",
                "multipart": False,
            },
        }
        self.fact = {
            "location_id": str(uuid4()),
            "bucket": self.bucket,
            "key": f"training/{owner}/{member}",
            "config_revision": 1,
            "connection_revision": 1,
            "version": None,
            "etag": None,
            "meta": (
                {"preview-id": owner, "input-digest": "a" * 64}
                if scope == "preview"
                else {"attempt-id": attempt}
            ),
            "execution": [owner, boot],
            "sha256": sha256(payload).hexdigest(),
            "size_bytes": len(payload),
        }
        self.versions = {}
        self.reads = []
        self.writes = 0
        self.loss = None

    async def fetch(
        self, capability, permit, scope, owner, attempt, member, action, evidence, *args
    ):
        if action != "upload" or evidence["boot"] != self.fact["execution"][1]:
            return None
        if args and args[0] is not None:
            receipt = args[0]
            self.fact.update(etag=receipt["etag"], version=receipt["version"])
            if self.loss == "record":
                self.loss = None
                raise ConnectionResetError("commit acknowledgement lost")
        return self.fact.copy()

    async def s3(self, *position, version):
        return PinnedS3(self, position[-1], version)

    @asynccontextmanager
    async def client(self):
        yield self

    def open(self):
        return self

    def close(self):
        pass

    def put_object(self, *, Body, Metadata, IfNoneMatch, **params):
        self.writes += 1
        assert IfNoneMatch == "*"
        if self.versions:
            raise ClientError({"Error": {"Code": "PreconditionFailed"}}, "PutObject")
        self.versions["original"] = Body.read(), Metadata
        if self.loss == "put":
            raise ConnectionResetError("provider acknowledgement lost")
        return self.head_object()

    def head_object(self, *, VersionId=None, **params):
        version = VersionId or next(reversed(self.versions))
        data, meta = self.versions[version]
        return {
            "ResponseMetadata": {"HTTPStatusCode": 200},
            "ContentLength": len(data),
            "Metadata": meta,
            "VersionId": version,
            "ETag": '"stable"',
        }

    def get_object(self, *, VersionId, IfMatch, **params):
        self.reads.append((VersionId, IfMatch))
        if self.loss == "fence":
            self.fact["execution"] = [str(uuid4()), str(uuid4())]
        return {
            **self.head_object(VersionId=VersionId),
            "Body": BytesIO(self.versions[VersionId][0]),
        }

    async def upload(self, payload):
        with TemporaryFile() as stream:
            stream.write(payload)
            stream.seek(0)
            return await self.registry.actions["training", "upload"].handler(
                self, self.subject, stream
            )

    async def verify(self):
        return await self.registry.actions["training", "verify_upload"].handler(
            self, self.subject
        )


@pytest.mark.parametrize(
    "scope,member",
    [
        ("preview", "preview-0.png"),
        ("preview", "report.json"),
        ("run", "checkpoint-1.pt"),
    ],
)
async def test_channel_upload_binds_verified_digest_to_owner(scope, member):
    payload = b"artifact"
    store = _TrainingStore(scope, member, payload)
    with pytest.raises(SavedIOError):
        await store.upload(b"impostor")
    assert store.writes == 0
    await store.upload(payload)
    expected = (
        {"preview-id": store.subject["owner"], "input-digest": "a" * 64}
        if scope == "preview"
        else {"attempt-id": store.subject["attempt"]}
    )
    assert store.versions["original"] == (
        payload,
        {**expected, "sha256": sha256(payload).hexdigest()},
    )
    assert store.reads == [("original", '"stable"')]


async def test_lost_commit_reply_recovers_original_receipt_and_bytes_without_republishing():
    payload = b"artifact"
    store = _TrainingStore("preview", "report.json", payload)
    store.loss = "record"
    with pytest.raises(SavedIOError) as failure:
        await store.upload(payload)
    assert failure.value.unsettled
    store.versions["newer"] = b"impostor", store.versions["original"][1]
    receipt = await store.verify()
    assert receipt == {
        "version": "original",
        "etag": '"stable"',
        "size_bytes": len(payload),
        "sha256": sha256(payload).hexdigest(),
    }
    assert not (await store.upload(payload))["created"]
    assert store.writes == 1
    assert store.reads == [("original", '"stable"')] * 3


@pytest.mark.parametrize("change", ["body", "metadata", "fence", "version", "boot"])
async def test_confirmation_rejects_drift_even_when_head_matches(change):
    store = _TrainingStore("preview", "preview-0.png", b"artifact")
    await store.upload(b"artifact")
    _, meta = store.versions["original"]
    if change == "body":
        store.versions["original"] = b"impostor", meta
    elif change == "metadata":
        meta.pop("sha256")
    elif change == "version":
        store.fact["version"] = None
    elif change == "boot":
        store.subject["boot"] = str(uuid4())
    else:
        store.loss = "fence"
    with pytest.raises(SavedIOError):
        await store.verify()


async def test_lost_put_reply_cannot_promote_an_unreceipted_object():
    store = _TrainingStore("run", "checkpoint-1.pt", b"artifact")
    store.loss = "put"
    with pytest.raises(SavedIOError) as failure:
        await store.upload(b"artifact")
    assert failure.value.unsettled
    with pytest.raises(SavedIOError):
        await store.verify()
    assert store.fact["etag"] is None
    assert store.writes == 1
