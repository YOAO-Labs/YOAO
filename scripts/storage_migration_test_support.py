"""Local inventory, reference catalog and versioned S3 fixtures for migration CLI tests."""

import hashlib
import io

from storage_migration_inventory import PURPOSES, SCHEMA, _Writer
from storage_migration_references import Writer, SCHEMA as REF_SCHEMA


BODY = b"abc"
SHA = hashlib.sha256(BODY).hexdigest()
TARGET = {
    "endpoint_url": "http://target:9000",
    "bucket": "target",
    "key_prefix": "copy/",
    "access_key_id": "private-access",
    "secret_access_key": "private-secret",
}


def inputs(root, rows=None, *, complete=True, handling=None):
    source = root / "source.jsonl"
    writer = _Writer(source)
    try:
        writer.emit(
            {
                "type": "header",
                "schema": SCHEMA,
                "source": {"endpoint": "http://source:9000"},
                "purpose_buckets": dict.fromkeys(PURPOSES, "source"),
                "handling": handling or dict.fromkeys(PURPOSES, "migrate"),
            }
        )
        for row in rows if rows is not None else [{}]:
            writer.emit(
                {
                    "type": "object",
                    "bucket": "source",
                    "key": "raw/%2F/../图 %.bin",
                    "version_id": "v1",
                    "size_bytes": len(BODY),
                    "etag": '"opaque"',
                    "verification": {"status": "verified", "sha256": SHA},
                    **row,
                }
            )
        writer.finish({"complete": complete, "migration_ready": False})
    finally:
        writer.stream.close()
    return source, catalog(root, source, complete=complete)


def catalog(root, source, *, complete=True):
    path = root / "references.jsonl"
    writer = Writer(path, 65536)
    try:
        writer.emit(
            {
                "type": "header",
                "schema": REF_SCHEMA,
                "source_report": {
                    "endpoint": "http://source:9000",
                    "complete": complete,
                    "file_sha256": hashlib.sha256(source.read_bytes()).hexdigest(),
                },
            }
        )
        writer.emit({"type": "unexpanded", "document": "legacy_document"})
        writer.finish(
            {
                "complete": False,
                "enumeration_complete": True,
                "resolution_complete": False,
                "counts": {"unexpanded": 1},
                "migration_ready": False,
            }
        )
    finally:
        writer.stream.close()
    return path


class S3Error(Exception):
    def __init__(self, code):
        self.response = {"Error": {"Code": code}}


class Body(io.BytesIO):
    def __init__(self, value, *, fail_close=False):
        super().__init__(value)
        self.was_closed = False
        self.fail_close = fail_close

    def close(self):
        self.was_closed = True
        super().close()
        if self.fail_close:
            raise OSError("private failure")


class Client:
    def __init__(self, *, source=False):
        self.source, self.objects, self.bodies, self.puts = source, {}, [], 0
        self.fail_get = self.fail_close = self.lose_ack = False
        self.versioning = "Enabled"
        self.calls = []

    def get_bucket_versioning(self, **kwargs):
        return {"Status": self.versioning}

    def response(self, kwargs, *, body=False):
        self.calls.append(dict(kwargs))
        key = kwargs["Key"]
        if self.source:
            value, metadata, version = (
                BODY,
                {"source": "actual value"},
                kwargs.get("VersionId"),
            )
        else:
            candidates = self.objects.get(key, [])
            candidates = [
                v
                for v in candidates
                if kwargs.get("VersionId", v["version"]) == v["version"]
            ]
            if not candidates:
                raise S3Error("NoSuchKey")
            latest = candidates[-1]
            value, metadata, version = (
                latest["body"],
                latest["metadata"],
                latest["version"],
            )
        response = {
            "ResponseMetadata": {"HTTPStatusCode": 200},
            "ContentLength": len(value),
            "ETag": '"opaque"',
            "VersionId": version,
            "ContentType": "application/octet-stream",
            "CacheControl": "max-age=17",
            "Metadata": metadata,
            "LastModified": "stable",
        }
        if body:
            response["Body"] = Body(value, fail_close=self.fail_close)
            self.bodies.append(response["Body"])
        return response

    def head_object(self, **kwargs):
        return self.response(kwargs)

    def get_object(self, **kwargs):
        if self.fail_get:
            raise S3Error("AccessDenied")
        return self.response(kwargs, body=True)

    def put_object(self, **kwargs):
        self.puts += 1
        if kwargs["Key"] in self.objects:
            raise S3Error("PreconditionFailed")
        assert kwargs["IfNoneMatch"] == "*"
        stream = kwargs["Body"]
        chunks = []
        while part := stream.read(2):
            chunks.append(part)
        value = {
            "body": b"".join(chunks),
            "metadata": kwargs["Metadata"],
            "version": "actual-target-" + str(self.puts),
        }
        self.objects[kwargs["Key"]] = [value]
        if self.lose_ack:
            raise OSError("private secret error")
        return {"VersionId": value["version"]}

    def list_object_versions(self, **kwargs):
        return {
            "Versions": [
                {"Key": key, "VersionId": value["version"]}
                for key, values in self.objects.items()
                for value in values
                if key.startswith(kwargs["Prefix"])
            ]
        }
