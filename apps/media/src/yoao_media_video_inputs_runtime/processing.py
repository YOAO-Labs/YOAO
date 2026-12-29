"""Measure decoded ordinals and derive frames from verified retained video files."""

from __future__ import annotations

import asyncio
from bisect import bisect_right
from contextlib import suppress
from dataclasses import dataclass
from decimal import Decimal, InvalidOperation, ROUND_HALF_EVEN
import hashlib
import json
from pathlib import Path
import shutil
from typing import Iterator, Sequence
from uuid import uuid4

from yoao_media_runtime.workspace import unlink_workspace_file
from yoao_media_video_inputs import execution as c
from yoao_media_video_inputs import values as v

_INPUT_OPTIONS = (
    "-protocol_whitelist",
    "file,pipe",
    "-format_whitelist",
    "mov,matroska,webm,avi,mpegts,mpeg,ogg,flv,asf",
)
_LINE_BYTES = 4096
_JPEG_QUALITY_OPTIONS = ("-q:v", "2")
_FAST_SEEK_MIN_FRAME_INDEX = 30
_PTS_MATCH_TOLERANCE_MS = 1
_MIN_PTS_WINDOW_SECONDS = Decimal("0.0001")
_MAX_PTS_WINDOW_SECONDS = Decimal("0.002")
_UNINDEXED_CONTAINERS = frozenset({"mpeg", "mpegts"})


@dataclass(frozen=True)
class VideoExecutionPolicy:
    max_source_bytes: int = 8 * 1024**3
    max_temp_bytes: int = 12 * 1024**3
    max_timebase_bytes: int = 64 * 1024**2
    max_dimension: int = 32768
    max_pixels: int = 300_000_000
    job_timeout_seconds: int = 1800
    lease_seconds: int = 2100

    def __post_init__(self):
        if any(type(value) is not int or value <= 0 for value in vars(self).values()):
            raise ValueError("video execution budgets must be positive integers")
        if (
            self.max_source_bytes > self.max_temp_bytes
            or self.max_timebase_bytes > self.max_temp_bytes
            or not 60 <= self.lease_seconds <= 7200
            or self.lease_seconds <= self.job_timeout_seconds + 60
        ):
            raise ValueError("video execution budgets or lease are inconsistent")


@dataclass(frozen=True)
class ProbedVideo:
    video: v.VideoFacts
    entries_path: Path

    def entries(self) -> Iterator[v.FrameTimeEntry]:
        with self.entries_path.open("rb") as rows:
            while line := rows.readline(_LINE_BYTES + 1):
                if len(line) > _LINE_BYTES or not line.endswith(b"\n"):
                    raise c.VideoInputFailure("timebase_incomplete")
                yield v.FrameTimeEntry.model_validate_json(line)

    def pages(self) -> Iterator[tuple[v.FrameTimeEntry, ...]]:
        page = []
        for entry in self.entries():
            page.append(entry)
            if len(page) == v.PAGE_SIZE:
                yield tuple(page)
                page.clear()
        if page:
            yield tuple(page)


def _milliseconds(raw: str) -> int:
    try:
        seconds = Decimal(raw)
        if not seconds.is_finite():
            raise ValueError
        milliseconds = seconds * 1000
        if abs(milliseconds) > v.SAFE_INTEGER:
            raise ValueError
        return int(milliseconds.to_integral_value(rounding=ROUND_HALF_EVEN))
    except (InvalidOperation, ValueError, TypeError):
        raise c.VideoInputFailure("timebase_incomplete") from None


def _is_imkh_video(path: Path) -> bool:
    with path.open("rb") as source:
        header = source.read(84)
    return (
        len(header) >= 84
        and header[:4] == b"IMKH"
        and header[80:84] == b"\x00\x00\x01\xba"
    )


def decoded_frame_entry(
    line: bytes,
    frame_index: int,
    sampling: v.FrameSampling,
    *,
    pts_origin_ms: int | None = None,
) -> v.FrameTimeEntry | None:
    """Missing selected PTS fails; an unselected missing PTS never renumbers n."""
    try:
        fields = dict(
            part.split("=", 1)
            for part in line.decode("ascii").strip().split("|")
            if part
        )
        if fields.get("key_frame") not in {"0", "1"}:
            raise ValueError
        if (
            frame_index % sampling.step
            or frame_index // sampling.step >= sampling.max_frames
        ):
            return None
        raw_pts = next(
            (
                fields[key]
                for key in (
                    "best_effort_timestamp_time",
                    "pkt_pts_time",
                    "pts_time",
                )
                if fields.get(key) not in {None, "N/A"}
            ),
            None,
        )
        if raw_pts is None:
            raise c.VideoInputFailure("timebase_incomplete")
        pts_ms = _milliseconds(raw_pts)
        if pts_origin_ms is not None:
            pts_ms -= pts_origin_ms
        return v.FrameTimeEntry(
            ordinal=frame_index // sampling.step + 1,
            frame_index=frame_index,
            pts_ms=pts_ms,
            is_keyframe=fields["key_frame"] == "1",
        )
    except c.VideoInputFailure:
        raise
    except (ValueError, TypeError, UnicodeError):
        raise c.VideoInputFailure("processing_failed") from None


async def _drain_errors(stream) -> bool:
    found = False
    while chunk := await stream.read(_LINE_BYTES):
        found |= bool(chunk.strip())
    return found


async def _stop(process):
    if process.returncode is None:
        with suppress(ProcessLookupError):
            process.kill()
    await process.wait()


async def _read_document(stream) -> bytes:
    data = bytearray()
    while chunk := await stream.read(min(_LINE_BYTES, 65537 - len(data))):
        data.extend(chunk)
        if len(data) > 65536:
            raise c.VideoInputFailure("processing_failed")
    return bytes(data)


async def _metadata(path: Path, policy: VideoExecutionPolicy) -> tuple[int, int, int]:
    process = await asyncio.create_subprocess_exec(
        "ffprobe",
        *_INPUT_OPTIONS,
        "-v",
        "error",
        "-select_streams",
        "v:0",
        "-show_entries",
        "stream=width,height,duration:format=duration",
        "-of",
        "json",
        str(path),
        stdout=asyncio.subprocess.PIPE,
        stderr=asyncio.subprocess.PIPE,
    )
    errors = asyncio.create_task(_drain_errors(process.stderr))
    try:
        async with asyncio.timeout(min(60, policy.job_timeout_seconds)):
            data = await _read_document(process.stdout)
            if await process.wait() != 0 or await errors:
                raise c.VideoInputFailure("processing_failed")
        payload = json.loads(data)
        streams = payload.get("streams")
        if not streams:
            raise c.VideoInputFailure("not_video")
        width, height = streams[0]["width"], streams[0]["height"]
        if (
            type(width) is not int
            or type(height) is not int
            or min(width, height) < 1
            or max(width, height) > policy.max_dimension
            or width * height > policy.max_pixels
        ):
            raise c.VideoInputFailure("resource_limit")
        duration = next(
            (
                value
                for value in (
                    streams[0].get("duration"),
                    payload.get("format", {}).get("duration"),
                )
                if value not in {None, "N/A"}
            ),
            None,
        )
        duration_ms = _milliseconds(duration)
        if duration_ms < 0:
            raise c.VideoInputFailure("processing_failed")
        return width, height, duration_ms
    except TimeoutError:
        raise c.VideoInputFailure("timeout") from None
    except (ValueError, TypeError, KeyError, IndexError):
        raise c.VideoInputFailure("processing_failed") from None
    finally:
        await _stop(process)
        with suppress(asyncio.CancelledError):
            await errors


async def probe_retained_video(
    path: Path,
    sampling: v.FrameSampling,
    entries_path: Path,
    *,
    policy: VideoExecutionPolicy | None = None,
) -> ProbedVideo:
    """Stream every decoded row, spooling only bounded selected time entries."""
    policy = policy or VideoExecutionPolicy()
    if not 0 < path.stat().st_size <= policy.max_source_bytes:
        raise c.VideoInputFailure("resource_limit")
    width, height, duration = await _metadata(path, policy)
    rebase_pts = _is_imkh_video(path)
    process = await asyncio.create_subprocess_exec(
        "ffprobe",
        *_INPUT_OPTIONS,
        "-v",
        "error",
        "-select_streams",
        "v:0",
        "-show_frames",
        "-show_entries",
        "frame=key_frame,best_effort_timestamp_time,pkt_pts_time,pts_time:frame_side_data=",
        "-of",
        "compact=p=0:nk=0",
        str(path),
        stdout=asyncio.subprocess.PIPE,
        stderr=asyncio.subprocess.PIPE,
        limit=_LINE_BYTES,
    )
    errors = asyncio.create_task(_drain_errors(process.stderr))
    created, complete = False, False
    try:
        async with asyncio.timeout(policy.job_timeout_seconds):
            with entries_path.open("xb") as output:
                created = True
                count, written = 0, 0
                pts_origin_ms: int | None = None
                while line := await process.stdout.readline():
                    if not line.strip():
                        continue
                    entry = decoded_frame_entry(
                        line,
                        count,
                        sampling,
                        pts_origin_ms=pts_origin_ms,
                    )
                    if rebase_pts and count == 0 and entry is not None:
                        pts_origin_ms = entry.pts_ms
                        entry = entry.model_copy(update={"pts_ms": 0})
                    count += 1
                    if count > v.SAFE_INTEGER:
                        raise c.VideoInputFailure("resource_limit")
                    if entry is not None:
                        row = c.json_bytes(entry) + b"\n"
                        written += len(row)
                        if written > policy.max_timebase_bytes:
                            raise c.VideoInputFailure("resource_limit")
                        output.write(row)
                has_errors = await errors
                if (
                    await process.wait() != 0
                    or (has_errors and not rebase_pts)
                    or count == 0
                ):
                    raise c.VideoInputFailure("processing_failed")
            entries_path.chmod(0o400)
            result = ProbedVideo(
                v.VideoFacts(
                    frame_count=count, width=width, height=height, duration_ms=duration
                ),
                entries_path,
            )
            complete = True
            return result
    except TimeoutError:
        raise c.VideoInputFailure("timeout") from None
    except (ValueError, TypeError, UnicodeError):
        raise c.VideoInputFailure("processing_failed") from None
    finally:
        await _stop(process)
        with suppress(asyncio.CancelledError):
            await errors
        if created and not complete:
            unlink_workspace_file(entries_path)


@dataclass(frozen=True)
class ProcessedFrame:
    path: Path
    byte_size: int
    sha256: str


@dataclass(frozen=True)
class VideoPacketIndex:
    """Presentation-ordered packet timestamps and keyframe positions for fast seeks."""

    format_names: frozenset[str]
    start_time: Decimal | None
    pts_seconds: tuple[Decimal, ...]
    keyframe_indices: tuple[int, ...]
    keyframe_pts_seconds: tuple[Decimal, ...]

    @property
    def origin_seconds(self) -> Decimal:
        return self.pts_seconds[0]

    @property
    def is_unindexed_container(self) -> bool:
        return bool(self.format_names & _UNINDEXED_CONTAINERS)


@dataclass(frozen=True)
class _FastSeekPlan:
    seek_seconds: Decimal
    select_expr: str


_UNPROBED = object()


def _parse_decimal(raw: str | None) -> Decimal | None:
    if raw in {None, "", "N/A"}:
        return None
    try:
        value = Decimal(raw)
    except (InvalidOperation, ValueError, TypeError):
        return None
    return value if value.is_finite() else None


async def probe_video_packet_index(
    source_path: Path,
    *,
    policy: VideoExecutionPolicy | None = None,
) -> VideoPacketIndex | None:
    """Read packet PTS and keyframe flags without decoding video frames.

    Returns ``None`` if packet metadata is missing, non-unique, or ambiguous so
    callers fall back to exact linear ordinal selection.
    """
    policy = policy or VideoExecutionPolicy()
    is_imkh = _is_imkh_video(source_path)
    process = await asyncio.create_subprocess_exec(
        "ffprobe",
        *_INPUT_OPTIONS,
        "-v",
        "error",
        "-select_streams",
        "v:0",
        "-show_entries",
        "format=format_name,start_time:packet=pts_time,flags",
        "-of",
        "compact=p=0:nk=0",
        str(source_path),
        stdout=asyncio.subprocess.PIPE,
        stderr=asyncio.subprocess.PIPE,
        limit=_LINE_BYTES,
    )
    errors = asyncio.create_task(_drain_errors(process.stderr))
    try:
        packets: list[tuple[Decimal, bool]] = []
        format_names: frozenset[str] = frozenset()
        start_time: Decimal | None = None
        async with asyncio.timeout(min(60, policy.job_timeout_seconds)):
            while line := await process.stdout.readline():
                stripped = line.strip()
                if not stripped:
                    continue
                fields = dict(
                    part.split("=", 1)
                    for part in stripped.decode("ascii").split("|")
                    if "=" in part
                )
                if "format_name" in fields:
                    format_names = frozenset(
                        part.strip().lower()
                        for part in fields["format_name"].split(",")
                        if part.strip()
                    )
                    start_time = _parse_decimal(fields.get("start_time"))
                    continue
                pts = _parse_decimal(fields.get("pts_time"))
                if pts is None:
                    return None
                packets.append((pts, "K" in fields.get("flags", "")))
                if len(packets) > v.SAFE_INTEGER:
                    return None
            has_errors = await errors
            if await process.wait() != 0 or (has_errors and not is_imkh) or not packets:
                return None
    except (TimeoutError, ValueError, TypeError, UnicodeError, OSError):
        return None
    finally:
        await _stop(process)
        with suppress(asyncio.CancelledError):
            await errors

    packets.sort(key=lambda item: item[0])
    pts_seconds = tuple(pts for pts, _ in packets)
    for previous, current in zip(pts_seconds, pts_seconds[1:]):
        if current - previous < _MIN_PTS_WINDOW_SECONDS * 2:
            return None
    keyframes = tuple((idx, pts) for idx, (pts, is_kf) in enumerate(packets) if is_kf)
    return VideoPacketIndex(
        format_names=format_names,
        start_time=start_time,
        pts_seconds=pts_seconds,
        keyframe_indices=tuple(idx for idx, _ in keyframes),
        keyframe_pts_seconds=tuple(pts for _, pts in keyframes),
    )


def _pts_window(
    packet_index: VideoPacketIndex,
    frame_index: int,
) -> tuple[Decimal, Decimal] | None:
    pts_list = packet_index.pts_seconds
    target = pts_list[frame_index]
    left_margin = (
        min(_MAX_PTS_WINDOW_SECONDS, (target - pts_list[frame_index - 1]) / Decimal(4))
        if frame_index > 0
        else _MAX_PTS_WINDOW_SECONDS
    )
    right_margin = (
        min(_MAX_PTS_WINDOW_SECONDS, (pts_list[frame_index + 1] - target) / Decimal(4))
        if frame_index + 1 < len(pts_list)
        else _MAX_PTS_WINDOW_SECONDS
    )
    if left_margin < _MIN_PTS_WINDOW_SECONDS or right_margin < _MIN_PTS_WINDOW_SECONDS:
        return None
    return target - left_margin, target + right_margin


def _build_fast_seek_plan(
    packet_index: VideoPacketIndex | None,
    plan: v.FrozenFramePlan,
    entries: Sequence[v.FrameTimeEntry],
    *,
    is_imkh: bool,
) -> _FastSeekPlan | None:
    """Build a verified keyframe seek + exact PTS window selection plan."""
    if packet_index is None or not entries or not packet_index.keyframe_indices:
        return None
    if len(packet_index.pts_seconds) != plan.input.video.frame_count:
        return None
    first_index = entries[0].frame_index
    if first_index < _FAST_SEEK_MIN_FRAME_INDEX:
        return None

    try:
        origin_ms = _milliseconds(str(packet_index.origin_seconds))
    except c.VideoInputFailure:
        return None

    clauses: list[str] = []
    for entry in entries:
        idx = entry.frame_index
        if not 0 <= idx < len(packet_index.pts_seconds):
            return None
        try:
            packet_pts_ms = _milliseconds(str(packet_index.pts_seconds[idx]))
        except c.VideoInputFailure:
            return None
        expected_raw_ms = entry.pts_ms + (origin_ms if is_imkh else 0)
        if abs(packet_pts_ms - expected_raw_ms) > _PTS_MATCH_TOLERANCE_MS:
            return None
        window = _pts_window(packet_index, idx)
        if window is None:
            return None
        lo, hi = window
        clauses.append(f"between(t,{lo:.6f},{hi:.6f})")

    kf_pos = bisect_right(packet_index.keyframe_indices, first_index) - 1
    if kf_pos < 0:
        return None
    if is_imkh or packet_index.is_unindexed_container:
        kf_pos = max(0, kf_pos - 1)
    if packet_index.keyframe_indices[kf_pos] == 0:
        return None

    anchor_pts = packet_index.keyframe_pts_seconds[kf_pos]
    base_pts = (
        packet_index.start_time
        if packet_index.start_time is not None
        and packet_index.start_time <= packet_index.origin_seconds
        else packet_index.origin_seconds
    )
    seek_seconds = anchor_pts - base_pts
    if seek_seconds <= 0:
        return None
    return _FastSeekPlan(
        seek_seconds=seek_seconds,
        select_expr="+".join(clauses),
    )


def _codec_output_options(fmt: str) -> tuple[str, ...]:
    if fmt == "jpeg":
        return _JPEG_QUALITY_OPTIONS
    return ()


async def _run_ffmpeg_extract(
    source_path: Path,
    output_arg: str,
    *,
    width: int,
    fmt: str,
    select_expr: str,
    frame_count: int,
    timeout_seconds: int,
    is_imkh: bool,
    seek_seconds: Decimal | None = None,
) -> tuple[int, bool]:
    use_seek = seek_seconds is not None
    cmd = [
        "ffmpeg",
        "-nostdin",
        "-v",
        "error",
        *([] if (is_imkh and not use_seek) else ["-xerror"]),
        "-n",
        *_INPUT_OPTIONS,
        *(["-ss", f"{seek_seconds:.6f}", "-copyts"] if use_seek else []),
        "-i",
        str(source_path),
        "-map",
        "0:v:0",
        "-frames:v",
        str(frame_count),
        "-vf",
        f"select='{select_expr}',scale='min({width},iw)':-2",
        "-fps_mode",
        "vfr",
        *_codec_output_options(fmt),
        output_arg,
    ]
    process = await asyncio.create_subprocess_exec(
        *cmd,
        stdout=asyncio.subprocess.DEVNULL,
        stderr=asyncio.subprocess.PIPE,
    )
    errors = asyncio.create_task(_drain_errors(process.stderr))
    try:
        async with asyncio.timeout(timeout_seconds):
            has_errors = await errors
            returncode = await process.wait()
            return returncode, has_errors
    finally:
        await _stop(process)
        with suppress(asyncio.CancelledError):
            await errors


def _finish_frame(path: Path, intermediate: Path, *, limit: int) -> ProcessedFrame:
    if intermediate != path:
        from PIL import Image

        with Image.open(intermediate) as image:
            image.save(path, format="WEBP", quality=80)
    size, digest = 0, hashlib.sha256()
    with path.open("rb") as source:
        while chunk := source.read(1024 * 1024):
            size += len(chunk)
            if size > limit:
                raise c.VideoInputFailure("resource_limit")
            digest.update(chunk)
    if not size:
        raise c.VideoInputFailure("processing_failed")
    path.chmod(0o400)
    return ProcessedFrame(path, size, digest.hexdigest())


async def extract_retained_frame(
    source_path: Path,
    output_path: Path,
    plan: v.FrozenFramePlan,
    entry: v.FrameTimeEntry,
    *,
    policy: VideoExecutionPolicy | None = None,
    packet_index: VideoPacketIndex | None | object = _UNPROBED,
) -> ProcessedFrame:
    """The caller downloads and verifies plan.input.blob before invoking this."""
    policy = policy or VideoExecutionPolicy()
    if (
        entry.ordinal > plan.selected_count
        or entry.frame_index != (entry.ordinal - 1) * plan.sampling.step
        or source_path.stat().st_size != plan.input.blob.byte_size
    ):
        raise c.VideoInputFailure("input_corrupt")
    if output_path.exists():
        raise c.VideoInputFailure("invalid_request")
    intermediate = (
        output_path.with_suffix(".png")
        if plan.sampling.format == "webp"
        else output_path
    )
    is_imkh = _is_imkh_video(source_path)
    resolved_index: VideoPacketIndex | None
    if packet_index is _UNPROBED:
        resolved_index = (
            await probe_video_packet_index(source_path, policy=policy)
            if entry.frame_index >= _FAST_SEEK_MIN_FRAME_INDEX
            else None
        )
    else:
        resolved_index = (
            packet_index if isinstance(packet_index, VideoPacketIndex) else None
        )

    timeout_seconds = min(60, policy.job_timeout_seconds)
    complete = False
    try:
        seek_plan = _build_fast_seek_plan(
            resolved_index, plan, (entry,), is_imkh=is_imkh
        )
        extracted = False
        if seek_plan is not None:
            returncode, has_errors = await _run_ffmpeg_extract(
                source_path,
                str(intermediate),
                width=plan.sampling.width,
                fmt=plan.sampling.format,
                select_expr=seek_plan.select_expr,
                frame_count=1,
                timeout_seconds=timeout_seconds,
                is_imkh=is_imkh,
                seek_seconds=seek_plan.seek_seconds,
            )
            if (
                returncode == 0
                and not has_errors
                and intermediate.is_file()
                and intermediate.stat().st_size > 0
            ):
                extracted = True
            else:
                intermediate.unlink(missing_ok=True)
                if intermediate != output_path:
                    unlink_workspace_file(output_path)

        if not extracted:
            returncode, has_errors = await _run_ffmpeg_extract(
                source_path,
                str(intermediate),
                width=plan.sampling.width,
                fmt=plan.sampling.format,
                select_expr=f"eq(n,{entry.frame_index})",
                frame_count=1,
                timeout_seconds=timeout_seconds,
                is_imkh=is_imkh,
            )
            if returncode != 0 or (has_errors and not is_imkh):
                raise c.VideoInputFailure("processing_failed")

        task = asyncio.create_task(
            asyncio.to_thread(
                _finish_frame,
                output_path,
                intermediate,
                limit=policy.max_temp_bytes,
            )
        )
        try:
            result = await asyncio.shield(task)
        except asyncio.CancelledError:
            with suppress(Exception):
                await task
            raise
        complete = True
        return result
    except TimeoutError:
        raise c.VideoInputFailure("timeout") from None
    except (ValueError, OSError):
        raise c.VideoInputFailure("processing_failed") from None
    finally:
        if intermediate != output_path:
            intermediate.unlink(missing_ok=True)
        if not complete:
            unlink_workspace_file(output_path)


def _finish_batch_frames(
    entries: Sequence[v.FrameTimeEntry],
    staging_dir: Path,
    output_dir: Path,
    *,
    fmt: str,
    raw_ext: str,
    limit: int,
) -> dict[int, ProcessedFrame]:
    finished: dict[int, ProcessedFrame] = {}
    total_bytes = 0
    for pos, entry in enumerate(entries, start=1):
        staged = staging_dir / f"frame_{pos:06d}.{raw_ext}"
        if not staged.is_file() or staged.stat().st_size == 0:
            raise c.VideoInputFailure("processing_failed")
        destination = output_dir / f"frame-{entry.ordinal}.{fmt}"
        if fmt == "webp":
            intermediate = staged
        else:
            staged.replace(destination)
            intermediate = destination
        frame = _finish_frame(destination, intermediate, limit=limit)
        total_bytes += frame.byte_size
        if total_bytes > limit:
            raise c.VideoInputFailure("resource_limit")
        finished[entry.ordinal] = frame
    return finished


async def extract_retained_frames_batch(
    source_path: Path,
    output_dir: Path,
    plan: v.FrozenFramePlan,
    entries: Sequence[v.FrameTimeEntry],
    *,
    policy: VideoExecutionPolicy | None = None,
    packet_index: VideoPacketIndex | None | object = _UNPROBED,
) -> dict[int, ProcessedFrame]:
    """Extract multiple verified frames from one retained video in a single pass."""
    policy = policy or VideoExecutionPolicy()
    if source_path.stat().st_size != plan.input.blob.byte_size:
        raise c.VideoInputFailure("input_corrupt")
    if not entries:
        return {}

    deduped = sorted(
        {entry.ordinal: entry for entry in entries}.values(),
        key=lambda item: item.frame_index,
    )
    for entry in deduped:
        if (
            entry.ordinal > plan.selected_count
            or entry.frame_index != (entry.ordinal - 1) * plan.sampling.step
        ):
            raise c.VideoInputFailure("input_corrupt")

    if len(deduped) == 1:
        single = deduped[0]
        frame = await extract_retained_frame(
            source_path,
            output_dir / f"frame-{single.ordinal}.{plan.sampling.format}",
            plan,
            single,
            policy=policy,
            packet_index=packet_index,
        )
        return {single.ordinal: frame}

    is_imkh = _is_imkh_video(source_path)
    resolved_index: VideoPacketIndex | None
    if packet_index is _UNPROBED:
        resolved_index = (
            await probe_video_packet_index(source_path, policy=policy)
            if deduped[0].frame_index >= _FAST_SEEK_MIN_FRAME_INDEX
            else None
        )
    else:
        resolved_index = (
            packet_index if isinstance(packet_index, VideoPacketIndex) else None
        )

    fmt = plan.sampling.format
    raw_ext = "png" if fmt == "webp" else fmt
    timeout_seconds = min(max(60, len(deduped) * 10), policy.job_timeout_seconds)
    staging_dir = output_dir / f".batch-{uuid4().hex}"
    staging_dir.mkdir(parents=True, exist_ok=False)
    output_pattern = str(staging_dir / f"frame_%06d.{raw_ext}")
    complete = False
    try:
        seek_plan = _build_fast_seek_plan(
            resolved_index, plan, deduped, is_imkh=is_imkh
        )
        extracted = False
        if seek_plan is not None:
            returncode, has_errors = await _run_ffmpeg_extract(
                source_path,
                output_pattern,
                width=plan.sampling.width,
                fmt=fmt,
                select_expr=seek_plan.select_expr,
                frame_count=len(deduped),
                timeout_seconds=timeout_seconds,
                is_imkh=is_imkh,
                seek_seconds=seek_plan.seek_seconds,
            )
            expected_last = staging_dir / f"frame_{len(deduped):06d}.{raw_ext}"
            if (
                returncode == 0
                and not has_errors
                and expected_last.is_file()
                and expected_last.stat().st_size > 0
            ):
                extracted = True
            else:
                shutil.rmtree(staging_dir, ignore_errors=True)
                staging_dir.mkdir(parents=True, exist_ok=False)

        if not extracted:
            linear_expr = "+".join(f"eq(n,{item.frame_index})" for item in deduped)
            returncode, has_errors = await _run_ffmpeg_extract(
                source_path,
                output_pattern,
                width=plan.sampling.width,
                fmt=fmt,
                select_expr=linear_expr,
                frame_count=len(deduped),
                timeout_seconds=timeout_seconds,
                is_imkh=is_imkh,
            )
            if returncode != 0 or (has_errors and not is_imkh):
                raise c.VideoInputFailure("processing_failed")

        task = asyncio.create_task(
            asyncio.to_thread(
                _finish_batch_frames,
                deduped,
                staging_dir,
                output_dir,
                fmt=fmt,
                raw_ext=raw_ext,
                limit=policy.max_temp_bytes,
            )
        )
        try:
            result = await asyncio.shield(task)
        except asyncio.CancelledError:
            with suppress(Exception):
                await task
            raise
        complete = True
        return result
    except TimeoutError:
        raise c.VideoInputFailure("timeout") from None
    except (ValueError, OSError):
        raise c.VideoInputFailure("processing_failed") from None
    finally:
        shutil.rmtree(staging_dir, ignore_errors=True)
        if not complete:
            for item in deduped:
                unlink_workspace_file(output_dir / f"frame-{item.ordinal}.{fmt}")
