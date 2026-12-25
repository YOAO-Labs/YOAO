"""Video frame extraction from a path or an inherited verified descriptor.

The media module re-exports these helpers for existing callers. Independent
output publication belongs to media_derivatives; these helpers never sign or
write storage objects.
"""

from __future__ import annotations

import subprocess
from pathlib import Path

from app.services.media_process import run_process
from app.workers.media_timestamps import rounded_frame_seek_seconds

FFMPEG_FRAME_TIMEOUT_SECONDS = 60


def extract_video_frame_image(
    input_path: str | Path,
    output_path: str | Path,
    pts_ms: int,
    width: int,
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
            rounded_frame_seek_seconds(pts_ms),
            "-i",
            str(input_path),
            "-frames:v",
            "1",
            "-vf",
            f"scale='min({max(1, width)},iw)':-2",
            str(output_path),
        ],
        check=False,
        capture_output=True,
        text=True,
        timeout=FFMPEG_FRAME_TIMEOUT_SECONDS,
        **extra,
    )
    if proc.returncode != 0:
        raise RuntimeError(proc.stderr.strip() or "ffmpeg frame extraction failed")
