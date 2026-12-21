"""Unit tests for yoao_filesystem_read.stage bounded reads and extended budgets."""

from __future__ import annotations

from contextlib import contextmanager
import hashlib
import io
import threading

import pytest

from yoao_filesystem_read.roots import FilesystemStorageError
from yoao_filesystem_read.stage import (
    HARD_MAX_BYTES,
    HARD_MAX_SECONDS,
    MAX_BYTES,
    MAX_SECONDS,
    stage_content,
)


def _memory_factory(payload: bytes, *, reported_size: int | None = None):
    size = len(payload) if reported_size is None else reported_size

    @contextmanager
    def _open():
        yield io.BytesIO(payload), {"size": size}

    return _open


def test_default_limits_stay_strict_for_images(tmp_path):
    with pytest.raises(FilesystemStorageError) as exc:
        stage_content(
            _memory_factory(b"x"),
            max_bytes=MAX_BYTES + 1,
            directory=tmp_path,
        )
    assert exc.value.code == "content_read_invalid"

    with pytest.raises(FilesystemStorageError) as exc:
        stage_content(
            _memory_factory(b"x"),
            timeout_seconds=MAX_SECONDS + 1,
            directory=tmp_path,
        )
    assert exc.value.code == "content_read_invalid"


def test_extended_budget_allows_large_bounded_reads_and_enforces_exact_plus_one(
    tmp_path,
):
    payload = b"ABCD" * (1024 * 256)
    seen_chunks: list[int] = []
    stage = stage_content(
        _memory_factory(payload),
        expected_sha256=hashlib.sha256(payload).hexdigest(),
        expected_size=len(payload),
        max_bytes=len(payload),
        timeout_seconds=30,
        directory=tmp_path,
        budget_max_bytes=128 * 1024 * 1024,
        budget_max_seconds=60,
        on_chunk=seen_chunks.append,
    )
    try:
        assert stage.size == len(payload)
        assert stage.sha256 == hashlib.sha256(payload).hexdigest()
        assert seen_chunks and seen_chunks[-1] == len(payload)
    finally:
        stage.close()

    with pytest.raises(FilesystemStorageError) as exc:
        stage_content(
            _memory_factory(payload + b"Z"),
            max_bytes=len(payload),
            timeout_seconds=30,
            directory=tmp_path,
            budget_max_bytes=len(payload),
            budget_max_seconds=60,
        )
    assert exc.value.code == "content_too_large"

    with pytest.raises(FilesystemStorageError) as exc:
        stage_content(
            _memory_factory(b"x"),
            max_bytes=HARD_MAX_BYTES + 1,
            directory=tmp_path,
            budget_max_bytes=HARD_MAX_BYTES + 1,
        )
    assert exc.value.code == "content_read_invalid"

    with pytest.raises(FilesystemStorageError) as exc:
        stage_content(
            _memory_factory(b"x"),
            timeout_seconds=HARD_MAX_SECONDS + 1,
            directory=tmp_path,
            budget_max_seconds=HARD_MAX_SECONDS + 1,
        )
    assert exc.value.code == "content_read_invalid"


def test_stop_event_aborts_and_closes_stage(tmp_path):
    stop = threading.Event()
    stop.set()
    with pytest.raises(FilesystemStorageError) as exc:
        stage_content(
            _memory_factory(b"hello"),
            stop=stop,
            directory=tmp_path,
        )
    assert exc.value.code == "content_read_timeout"
