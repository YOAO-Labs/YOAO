"""Behavior tests for video_probe._capture and non-fatal ffprobe stderr handling."""

import json
import sys

import pytest

from app.services.content_snapshot import ContentError
from app.services.exporting import video_probe


def _patch_decoder_args(monkeypatch, python_code: str):
    monkeypatch.setattr(
        video_probe.media_process,
        "_decoder_args",
        lambda _cmd, _fds: [sys.executable, "-c", python_code],
    )


def test_capture_allows_nonfatal_stderr_when_returncode_is_zero(monkeypatch):
    payload = {
        "streams": [
            {
                "codec_type": "video",
                "codec_name": "hevc",
                "width": 1920,
                "height": 1080,
                "avg_frame_rate": "25/1",
                "r_frame_rate": "25/1",
                "nb_read_frames": "363",
                "duration": "49.992000",
            }
        ],
        "format": {"duration": "49.992000"},
    }
    script = (
        "import json, sys; "
        "sys.stderr.write('[hevc] Could not find ref with POC 38\\n' * 3000); "
        "sys.stderr.flush(); "
        f"sys.stdout.write({json.dumps(json.dumps(payload))})"
    )
    _patch_decoder_args(monkeypatch, script)

    raw = video_probe._capture(["ffprobe"], ())
    parsed = video_probe.parse(json.loads(raw))
    assert parsed["video"]["frame_count"] == 363
    assert parsed["video"]["codec"] == "hevc"


def test_capture_rejects_nonzero_returncode(monkeypatch):
    _patch_decoder_args(
        monkeypatch,
        "import sys; sys.stderr.write('fatal'); sys.exit(1)",
    )

    with pytest.raises(ContentError) as exc_info:
        video_probe._capture(["ffprobe"], ())
    assert exc_info.value.code == "video_export_probe_failed"


def test_capture_enforces_stdout_output_budget(monkeypatch):
    _patch_decoder_args(
        monkeypatch,
        f"import sys; sys.stdout.write('x' * ({video_probe.MAX_OUTPUT_BYTES} + 1024))",
    )

    with pytest.raises(ContentError) as exc_info:
        video_probe._capture(["ffprobe"], ())
    assert exc_info.value.code == "video_export_probe_output_budget"
