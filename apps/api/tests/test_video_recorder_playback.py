"""Recorder playback, integrity checks and safe dataset backfill receipts."""

from contextlib import nullcontext
from hashlib import sha256
from io import BytesIO
from tempfile import TemporaryFile
from types import SimpleNamespace
from unittest.mock import AsyncMock
from uuid import uuid4

import pytest
from fastapi import HTTPException

from app.api.v1 import datasets
from app.services import media_item_reads, media_process, saved_media_io
from app.workers import media, media_derivatives


PACK = bytes.fromhex("000001ba")
RECORDER = b"IMKH" + bytes(76) + PACK


@pytest.mark.parametrize(
    "header", [b"IMKH", PACK, b"IMKH" + bytes(75) + PACK, bytes(80) + PACK]
)
def test_decoder_rejects_incomplete_or_misaligned_recorder_headers(header):
    with TemporaryFile() as source:
        source.write(header)
        source.flush()
        with pytest.raises(ValueError, match="video_decoder_format_unsupported"):
            media_process._demuxer(source.fileno())


def test_recorder_is_confined_to_verified_file_and_forced_mpeg_demuxer():
    with TemporaryFile() as source:
        source.write(RECORDER)
        source.flush()
        fd = source.fileno()
        path = f"/proc/self/fd/{fd}"
        for command in (["ffprobe", path], ["ffmpeg", "-i", path, "out.mp4"]):
            args = media_process._decoder_args(command, (fd,))
            assert args[args.index("-protocol_whitelist") + 1] == "file"
            assert args[args.index("-format_whitelist") + 1] == "mpeg"
            assert args[args.index("-f") + 1] == "mpeg"
        assert source.tell() == len(RECORDER)
        with pytest.raises(ValueError):
            media_process._decoder_args(["ffprobe", "unverified.mp4"], (fd,))


def test_recorder_uses_relative_timestamps_and_requires_mp4_even_for_h264(
    monkeypatch, tmp_path
):
    monkeypatch.setattr(
        media_derivatives.physical, "resolve", lambda _: SimpleNamespace(key=str)
    )
    monkeypatch.setattr(
        media,
        "probe_video_file",
        lambda *a, **k: dict(
            width=1920, height=1080, codec="h264", fps=25, frame_count=2
        ),
    )
    monkeypatch.setattr(
        media,
        "probe_video_frame_timetable",
        lambda *a, **k: [
            dict(
                frame_index=i,
                pts_ms=73410173 + i * 41,
                pict_type=None,
                is_keyframe=i == 0,
                byte_offset=None,
            )
            for i in range(2)
        ],
    )
    monkeypatch.setattr(media, "extract_video_poster", lambda *a, **k: None)
    monkeypatch.setattr(media, "transcode_video_for_browser", lambda *a, **k: None)
    with TemporaryFile() as source:
        source.write(RECORDER)
        source.flush()
        result, _ = media_derivatives._metadata(
            None, None, (source.fileno(),), tmp_path
        )
        assert [row["pts_ms"] for row in result["frames"]] == [0, 41]
        assert result["video"]["playback_path"] == "playback.mp4"

        def broken(*args, **kwargs):
            raise RuntimeError("transcode failed")

        monkeypatch.setattr(media, "transcode_video_for_browser", broken)
        with pytest.raises(RuntimeError, match="transcode failed"):
            media_derivatives._metadata(None, None, (source.fileno(),), tmp_path)


@pytest.mark.parametrize("data", [b"mp4", b"mp", b"mp4x", b"bad"])
def test_registered_playback_checks_full_length_and_digest(monkeypatch, data):
    monkeypatch.setattr(
        saved_media_io, "download", lambda *a, **k: nullcontext(BytesIO(data))
    )
    reader = saved_media_io.Derivative(
        "video", SimpleNamespace(id=uuid4()), SimpleNamespace(id=uuid4())
    )
    receipt = {"size_bytes": 3, "sha256": sha256(b"mp4").hexdigest()}
    sink = BytesIO()
    args = (SimpleNamespace(prefix="a/"), "a/playback.mp4", receipt, sink)
    if data == b"mp4":
        reader.copy_checked(*args)
        assert sink.getvalue() == data
    else:
        with pytest.raises(saved_media_io.SavedIOError):
            reader.copy_checked(*args)


async def test_backfill_finishes_other_items_before_reporting_decoder_failure(
    monkeypatch,
):
    items = [
        SimpleNamespace(id=uuid4(), file_path="clip", file_type="video", metadata={})
        for _ in range(2)
    ]
    monkeypatch.setattr(
        media_item_reads, "read_dataset_items", AsyncMock(return_value=items)
    )
    monkeypatch.setattr(
        media_item_reads, "read_video_derivative_links", AsyncMock(return_value={})
    )
    generate = AsyncMock(side_effect=["video_decoder_format_unsupported", None])
    monkeypatch.setattr(media, "_generate_video_metadata", generate)
    with pytest.raises(RuntimeError, match="video_decoder_format_unsupported"):
        await media._backfill_media(str(uuid4()))
    assert [call.args[0] for call in generate.await_args_list] == [
        str(item.id) for item in items
    ]


async def test_backfill_status_scopes_receipt_and_excludes_job_payload(monkeypatch):
    dataset_id, actor = uuid4(), SimpleNamespace(id=uuid4())
    job = SimpleNamespace(
        id=uuid4(),
        user_id=actor.id,
        kind="media_backfill",
        status="failed",
        error_message="location_unavailable",
        payload={
            "dataset_id": str(dataset_id),
            "purpose": "thumbnail",
            "operation_id": str(uuid4()),
            "accepted_before": "2026-12-16T10:00:00+00:00",
            "video_delegations": {"private": True},
        },
    )
    monkeypatch.setattr(
        "app.services.dataset_source_access.assert_dataset_manage", AsyncMock()
    )
    monkeypatch.setattr(
        "app.services.jobs_lifecycle_data.get_job", AsyncMock(return_value=job)
    )
    receipt = await datasets.get_media_backfill_status(dataset_id, job.id, None, actor)
    assert receipt.status == "failed" and receipt.error_code == "location_unavailable"
    assert "private" not in receipt.model_dump_json()
    job.error_message = "private decoder log"
    assert datasets._media_backfill_response(job).error_code == "media_backfill_failed"
    for wrong_dataset, wrong_actor in [
        (uuid4(), actor),
        (dataset_id, SimpleNamespace(id=uuid4())),
    ]:
        with pytest.raises(HTTPException) as caught:
            await datasets.get_media_backfill_status(
                wrong_dataset, job.id, None, wrong_actor
            )
        assert caught.value.status_code == 404
