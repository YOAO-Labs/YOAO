"""Bounded dataset transfers. Only the caller thread coordinates API writes."""

from __future__ import annotations

import hashlib
import json
import os
import tempfile
import time
from collections import deque
from concurrent.futures import Future, ThreadPoolExecutor
from dataclasses import dataclass, field
from pathlib import Path
from typing import Callable, Sequence, TypeVar
from uuid import UUID, uuid4

from pydantic import BaseModel, ConfigDict, Field, ValidationError, model_validator

from yoao._http import HttpTransport
from yoao.dataset_operation_models import DatasetUploadPart
from yoao.errors import ConflictError, DatasetUploadError, SDKError
from yoao.models import UploadedItem

PART_BYTES = 8 * 1024**2
MULTIPART_THRESHOLD = 32 * 1024**2
MAX_BYTES = 5 * 1024**3
MAX_CONCURRENCY = 8

T = TypeVar("T")


def submit_stage(send: Callable[[], T]) -> T:
    """Only retry an explicit rejection before the dataset write was admitted."""
    attempt = 0
    while True:
        try:
            return send()
        except ConflictError as exc:
            if (
                attempt == 5
                or exc.status_code != 409
                or not isinstance(exc.detail, dict)
                or exc.detail.get("reason") != "dataset_busy"
            ):
                raise
            time.sleep(0.25 * 2**attempt)
            attempt += 1


class _Checkpoint(BaseModel):
    model_config = ConfigDict(strict=True, extra="forbid")

    init_key: UUID
    complete_key: UUID
    item_id: UUID | None = None
    upload_id: str | None = Field(default=None, repr=False, min_length=1)
    ready: bool = False

    @model_validator(mode="after")
    def validate_phase(self) -> _Checkpoint:
        if (self.upload_id and not self.item_id) or (self.ready and not self.upload_id):
            raise ValueError("Invalid checkpoint phase")
        return self


@dataclass
class Transfer:
    path: Path
    size: int
    digests: list[str]
    checkpoint: Path | None = None
    state: _Checkpoint = field(
        default_factory=lambda: _Checkpoint(init_key=uuid4(), complete_key=uuid4())
    )
    puts: list[Future[None]] = field(default_factory=list)

    @classmethod
    def open(
        cls, path: Path, directory: Path | None, scope: str, dataset_id: str
    ) -> Transfer:
        size = path.stat().st_size
        if size > MAX_BYTES:
            raise SDKError("数据集单文件上限为 5 GiB")
        if size < MULTIPART_THRESHOLD:
            return cls(path, size, [])
        with path.open("rb") as stream:
            digests = [
                hashlib.sha256(chunk).hexdigest()
                for chunk in iter(lambda: stream.read(PART_BYTES), b"")
            ]
            if stream.tell() != size:
                raise SDKError("文件大小在计算分片摘要期间已改变")
        transfer = cls(path, size, digests)
        if directory is None:
            return transfer

        directory.mkdir(mode=0o700, parents=True, exist_ok=True)
        identity = json.dumps(
            [scope, dataset_id, str(path.resolve()), path.name, size, digests]
        )
        key = hashlib.sha256(identity.encode()).hexdigest()
        transfer.checkpoint = directory / f"{key}.json"
        try:
            data = transfer.checkpoint.read_bytes()
        except FileNotFoundError:
            transfer.save()
        else:
            try:
                transfer.state = _Checkpoint.model_validate_json(data)
            except ValidationError:
                raise SDKError("分片上传断点文件无效") from None
        return transfer

    def save(self) -> None:
        if self.checkpoint is None:
            return
        fd, name = tempfile.mkstemp(dir=self.checkpoint.parent)
        try:
            with os.fdopen(fd, "w", encoding="utf-8") as stream:
                stream.write(self.state.model_dump_json())
                stream.flush()
                os.fsync(stream.fileno())
            os.replace(name, self.checkpoint)
        finally:
            Path(name).unlink(missing_ok=True)

    def put_part(self, http: HttpTransport, part: DatasetUploadPart) -> None:
        offset = (part.number - 1) * PART_BYTES
        with self.path.open("rb") as stream:
            stream.seek(offset)
            data = stream.read(PART_BYTES)
        digest = hashlib.sha256(data).digest()
        if digest.hex() != self.digests[part.number - 1]:
            raise SDKError("文件内容在上传期间已改变")
        http.put_presigned_part(part.url, data, digest)

    def wait(self) -> None:
        """Drain active PUTs before the caller can finish or abort an upload."""
        for future in self.puts:
            try:
                future.result()
            except Exception:
                for other in self.puts:
                    other.cancel()
                for other in self.puts:
                    if not other.cancelled():
                        other.exception()
                raise


def upload_batch(
    paths: Sequence[str | Path],
    concurrency: int,
    start: Callable[[Path, ThreadPoolExecutor], Transfer],
    finish: Callable[[Transfer], UploadedItem],
    on_progress: Callable[[int, int, str], None] | None,
) -> list[UploadedItem]:
    if type(concurrency) is not int or not 1 <= concurrency <= MAX_CONCURRENCY:
        raise ValueError(f"concurrency must be in 1..{MAX_CONCURRENCY}")
    active: deque[Transfer] = deque()
    uploaded: list[UploadedItem] = []
    failures: list[tuple[Path, Exception]] = []
    files = [Path(path) for path in paths]
    remaining = iter(files)
    pool = ThreadPoolExecutor(max_workers=concurrency)
    try:
        while True:
            while not failures and len(active) < concurrency:
                path = next(remaining, None)
                if path is None:
                    break
                try:
                    active.append(start(path, pool))
                except Exception as exc:
                    failures.append((path, exc))
            if not active:
                break
            transfer = active.popleft()
            try:
                uploaded.append(finish(transfer))
            except Exception as exc:
                failures.append((transfer.path, exc))
            else:
                if on_progress is not None:
                    on_progress(len(uploaded), len(files), transfer.path.name)
    finally:
        pool.shutdown(wait=True, cancel_futures=True)

    if failures:
        first_error = failures[0][1]
        if len(files) == 1:
            raise first_error
        raise DatasetUploadError(uploaded, failures, list(remaining)) from first_error
    return uploaded
