"""Video chunk extraction from a path or an inherited verified descriptor.

The media module re-exports these helpers for existing callers. Independent
output publication belongs to media_derivatives; these helpers never sign or
write storage objects.
"""

from __future__ import annotations

import subprocess
from pathlib import Path

from app.services.media_process import run_process
from app.workers.media_timestamps import rounded_frame_seek_seconds

FFMPEG_CHUNK_TIMEOUT_SECONDS = 180
_CHUNK_CODEC_THREADS = "2"


def extract_video_chunk(
    input_path: str | Path,
    output_path: str | Path,
    start_ms: int,
    frame_count: int,
    *,
    pass_fds: tuple[int, ...] = (),
    verified_input=None,
) -> None:
    use_verified = bool(pass_fds) or verified_input is not None
    runner = run_process if use_verified else subprocess.run
    extra: dict[str, object] = {}
    if pass_fds:
        extra["pass_fds"] = pass_fds
    if verified_input is not None:
        extra["verified_input"] = verified_input
    proc = runner(
        [
            "ffmpeg",
            "-y",
            "-ss",
            rounded_frame_seek_seconds(start_ms),
            "-threads:v",
            _CHUNK_CODEC_THREADS,
            "-i",
            str(input_path),
            "-frames:v",
            str(max(1, frame_count)),
            "-an",
            "-c:v",
            "libx264",
            "-threads:v",
            _CHUNK_CODEC_THREADS,
            "-profile:v",
            "baseline",
            "-pix_fmt",
            "yuv420p",
            "-preset",
            "veryfast",
            "-crf",
            "23",
            "-g",
            "30",
            "-keyint_min",
            "30",
            "-movflags",
            "frag_keyframe+empty_moov+default_base_moof",
            str(output_path),
        ],
        check=False,
        capture_output=True,
        text=True,
        timeout=FFMPEG_CHUNK_TIMEOUT_SECONDS,
        **extra,
    )
    if proc.returncode != 0:
        raise RuntimeError(proc.stderr.strip() or "ffmpeg chunk extraction failed")


def extract_video_chunk_smart_copy(
    input_path: str | Path,
    output_path: str | Path,
    start_ms: int,
    duration_ms: int,
    *,
    pass_fds: tuple[int, ...] = (),
    verified_input=None,
) -> None:
    use_verified = bool(pass_fds) or verified_input is not None
    runner = run_process if use_verified else subprocess.run
    extra: dict[str, object] = {}
    if pass_fds:
        extra["pass_fds"] = pass_fds
    if verified_input is not None:
        extra["verified_input"] = verified_input
    proc = runner(
        [
            "ffmpeg",
            "-y",
            "-ss",
            f"{max(0, start_ms) / 1000:.3f}",
            "-i",
            str(input_path),
            "-t",
            f"{max(1, duration_ms) / 1000:.3f}",
            "-map",
            "0:v:0",
            "-an",
            "-c:v",
            "copy",
            "-movflags",
            "frag_keyframe+empty_moov+default_base_moof",
            str(output_path),
        ],
        check=False,
        capture_output=True,
        text=True,
        timeout=FFMPEG_CHUNK_TIMEOUT_SECONDS,
        **extra,
    )
    if proc.returncode != 0:
        raise RuntimeError(proc.stderr.strip() or "ffmpeg chunk smart-copy failed")
