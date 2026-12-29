"""Regression tests for PlaybackResponse with in-memory and file-backed stages."""

import asyncio
import hashlib
import io
import os
import tempfile
from types import SimpleNamespace

import pytest

from app.services.managed_original_reader import BinaryStage
from app.services.original_playback_response import PlaybackResponse


async def _collect(response: PlaybackResponse) -> tuple[int, dict[bytes, bytes], bytes]:
    status = 0
    headers: dict[bytes, bytes] = {}
    body = bytearray()
    disconnected = asyncio.Event()

    async def receive():
        await disconnected.wait()
        return {"type": "http.disconnect"}

    async def send(message):
        nonlocal status, headers
        if message["type"] == "http.response.start":
            status = message["status"]
            headers = dict(message.get("headers", []))
        elif message["type"] == "http.response.body":
            body.extend(message.get("body", b""))

    await response({"type": "http"}, receive, send)
    return status, headers, bytes(body)


@pytest.mark.asyncio
async def test_playback_response_reads_in_memory_bytesio_stage():
    payload = bytes(range(256)) * 2048
    sha = hashlib.sha256(payload).hexdigest()
    stage = SimpleNamespace(file=io.BytesIO(payload), size=len(payload), sha256=sha)
    releases = 0

    async def release():
        nonlocal releases
        releases += 1

    full_resp = PlaybackResponse(
        stage, media_type="application/octet-stream", release=release
    )
    head_resp = PlaybackResponse(
        stage,
        media_type="application/octet-stream",
        request_method="HEAD",
        release=release,
    )
    range_a = PlaybackResponse(
        stage,
        media_type="application/octet-stream",
        range_header="bytes=0-1023",
        release=release,
    )
    range_b = PlaybackResponse(
        stage,
        media_type="application/octet-stream",
        range_header="bytes=500-299999",
        release=release,
    )

    (
        (full_status, _, full_body),
        (head_status, head_headers, head_body),
        (status_a, headers_a, body_a),
        (status_b, headers_b, body_b),
    ) = await asyncio.gather(
        _collect(full_resp),
        _collect(head_resp),
        _collect(range_a),
        _collect(range_b),
    )

    assert full_status == 200
    assert full_body == payload
    assert head_status == 200
    assert head_body == b""
    assert head_headers[b"content-length"] == str(len(payload)).encode()
    assert status_a == 206
    assert body_a == payload[:1024]
    assert headers_a[b"content-range"] == f"bytes 0-1023/{len(payload)}".encode()
    assert status_b == 206
    assert body_b == payload[500:300000]
    assert headers_b[b"content-range"] == f"bytes 500-299999/{len(payload)}".encode()
    assert releases == 4
    stage.file.close()


@pytest.mark.asyncio
@pytest.mark.parametrize(
    "without_pread", [False, True] if hasattr(os, "pread") else [True]
)
async def test_playback_response_reads_file_backed_stage(monkeypatch, without_pread):
    if without_pread:
        monkeypatch.delattr(os, "pread", raising=False)
    payload = bytes(range(251)) * 3000
    sha = hashlib.sha256(payload).hexdigest()
    releases = 0

    async def release():
        nonlocal releases
        releases += 1

    with tempfile.TemporaryFile() as fh:
        fh.write(payload)
        fh.flush()
        fh.seek(27)
        stage = BinaryStage(fh, sha, len(payload), {})
        resp = PlaybackResponse(
            stage,
            media_type="application/octet-stream",
            range_header="bytes=100-1099",
            release=release,
        )
        other = PlaybackResponse(
            stage,
            media_type="video/mp4",
            range_header="bytes=240000-670000",
            release=release,
        )
        (status, headers, body), (other_status, _, other_body) = await asyncio.gather(
            _collect(resp), _collect(other)
        )
        assert fh.tell() == 27
        assert other_status == 206
        assert other_body == payload[240000:670001]

    assert status == 206
    assert body == payload[100:1100]
    assert headers[b"content-range"] == f"bytes 100-1099/{len(payload)}".encode()
    assert releases == 2
