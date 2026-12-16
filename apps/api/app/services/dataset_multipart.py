"""Resumable S3 multipart transfer to a preallocated dataset staging key."""

from __future__ import annotations

import base64
import hashlib
import hmac
import json
import secrets
from typing import Annotated, Literal

from botocore.exceptions import BotoCoreError, ClientError
from fastapi import HTTPException
from pydantic import BaseModel, Field, model_validator
from yoao_storage_gateway.upload_contract import DatasetUploadIntent
from yoao_storage_gateway_runtime.workflow import MAX_DIRECT_UPLOAD_BYTES

from app.config import settings
from app.services import storage_presigning
from app.services.storage_io_settlement import settled_io

PART_BYTES = 8 * 1024 * 1024
MAX_PARTS = MAX_DIRECT_UPLOAD_BYTES // PART_BYTES


class DatasetUploadPartsRequest(BaseModel):
    action: Literal["prepare", "finish", "abort"]
    size_bytes: int = Field(gt=0, le=MAX_DIRECT_UPLOAD_BYTES, strict=True)
    sha256: list[Annotated[str, Field(pattern="^[0-9a-f]{64}$")]] = Field(
        min_length=1,
        max_length=MAX_PARTS,
        description="Lowercase SHA-256 digests for consecutive 8 MiB parts.",
    )
    upload_id: str | None = Field(default=None, min_length=1, max_length=2048)

    @model_validator(mode="after")
    def validate_manifest(self):
        if len(self.sha256) != (self.size_bytes + PART_BYTES - 1) // PART_BYTES:
            raise ValueError("分片数量与文件大小不一致")
        if self.action != "prepare" and not self.upload_id:
            raise ValueError("缺少分片上传凭据")
        return self


class DatasetPartUrl(BaseModel):
    number: int
    url: str


class DatasetUploadPartsResponse(BaseModel):
    upload_id: str
    parts: list[DatasetPartUrl]
    ready: bool


def _encoded(value: bytes) -> str:
    return base64.b64encode(value).decode("ascii")


def _conflict():
    return HTTPException(
        409, {"code": "upload_parts_mismatch", "message": "分片与本次上传不匹配"}
    )


def _transfer(
    client, bucket: str, intent: DatasetUploadIntent, data: DatasetUploadPartsRequest
):
    target = {"Bucket": bucket, "Key": intent.staging_key}
    hashes = [bytes.fromhex(value) for value in data.sha256]
    checksums = [_encoded(value) for value in hashes]
    root = _encoded(hashlib.sha256(b"".join(hashes)).digest()) + f"-{len(hashes)}"

    def token_for(nonce: str, provider_id: str) -> str:
        scope = json.dumps(
            [
                "dataset-parts",
                str(intent.actor_id),
                str(intent.dataset_id),
                str(intent.item_id),
                str(intent.publication_id),
                client.meta.endpoint_url,
                bucket,
                intent.staging_key,
                data.size_bytes,
                root,
                nonce,
                provider_id,
            ]
        ).encode()
        signature = hmac.digest(settings.secret_key.encode(), scope, "sha256").hex()
        return f"{signature}.{nonce}.{provider_id}"

    if data.upload_id:
        fields = data.upload_id.split(".", 2)
        if len(fields) != 3 or not hmac.compare_digest(
            data.upload_id.encode(), token_for(fields[1], fields[2]).encode()
        ):
            raise _conflict()
        token = data.upload_id
        _, nonce, provider_id = fields
    else:
        if intent.state != "pending":
            raise _conflict()
        nonce = secrets.token_hex(16)
        created = client.create_multipart_upload(
            **target,
            ContentType=intent.content_type,
            ChecksumAlgorithm="SHA256",
            Metadata={"upload-nonce": nonce},
        )
        provider_id = created["UploadId"]
        token = token_for(nonce, provider_id)

    def reply(*, ready=False, parts=None):
        return DatasetUploadPartsResponse(
            upload_id=token, ready=ready, parts=parts or []
        )

    operation = dict(**target, UploadId=provider_id)
    if intent.state == "completed":
        return reply(ready=True)
    if data.action == "abort":
        try:
            client.abort_multipart_upload(**operation)
        except ClientError as exc:
            if exc.response["Error"]["Code"] != "NoSuchUpload":
                raise
        return reply()
    if intent.state != "pending":
        raise _conflict()

    existing = {}
    if data.upload_id:
        try:
            listed = client.list_parts(**operation, MaxParts=MAX_PARTS)
        except ClientError as exc:
            if exc.response["Error"]["Code"] != "NoSuchUpload":
                raise
            try:
                head = client.head_object(**target, ChecksumMode="ENABLED")
            except ClientError as missing:
                if missing.response["Error"]["Code"] in (
                    "404",
                    "NotFound",
                    "NoSuchKey",
                ):
                    raise HTTPException(
                        410,
                        {
                            "code": "upload_parts_expired",
                            "message": "分片已过期，请重新上传",
                        },
                    ) from None
                raise
            if (
                head["ContentLength"] != data.size_bytes
                or head.get("Metadata", {}).get("upload-nonce") != nonce
                or head.get("ChecksumSHA256") != root
            ):
                raise _conflict()
            return reply(ready=True)
        if listed.get("IsTruncated"):
            raise _conflict()
        for part in listed.get("Parts", []):
            number = part["PartNumber"]
            if (
                not 1 <= number <= len(hashes)
                or part["Size"]
                != min(PART_BYTES, data.size_bytes - (number - 1) * PART_BYTES)
                or part.get("ChecksumSHA256") != checksums[number - 1]
            ):
                raise _conflict()
            existing[number] = {
                key: part[key] for key in ("PartNumber", "ETag", "ChecksumSHA256")
            }

    if data.action == "finish":
        if len(existing) != len(hashes):
            raise HTTPException(
                409, {"code": "upload_parts_incomplete", "message": "仍有分片未上传"}
            )
        client.complete_multipart_upload(
            **operation,
            MultipartUpload={"Parts": [existing[i] for i in sorted(existing)]},
            IfNoneMatch="*",
        )
        return reply(ready=True)

    return reply(
        parts=[
            DatasetPartUrl(
                number=i,
                url=storage_presigning.generate_url(
                    client,
                    "upload_part",
                    params=dict(**operation, PartNumber=i, ChecksumSHA256=checksum),
                    expires_in=900,
                    audience="browser",
                ),
            )
            for i, checksum in enumerate(checksums, 1)
            if i not in existing
        ]
    )


async def transfer_parts(client, bucket, intent, data):
    try:
        return await settled_io(_transfer, client, bucket, intent, data)
    except ClientError as exc:
        if exc.response["Error"]["Code"] in (
            "PreconditionFailed",
            "ConditionalRequestConflict",
            "InvalidPart",
        ):
            raise _conflict() from None
        raise HTTPException(503, "分片存储暂不可用，请稍后续传") from None
    except (BotoCoreError, OSError):
        raise HTTPException(503, "分片存储暂不可用，请稍后续传") from None
