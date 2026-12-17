"""Regressions for verified retained-video caching, keyframe seek, and batch extraction."""

from __future__ import annotations

import hashlib
from pathlib import Path
import shutil
import stat
import subprocess
from uuid import uuid4

from PIL import Image
import pytest

from yoao_media_video_inputs import execution as c
from yoao_media_video_inputs import values as v
from yoao_media_video_inputs_runtime import processing as video_processing
from yoao_media_video_inputs_runtime import worker as video_worker
from yoao_media_video_inputs_runtime.processing import (
    VideoExecutionPolicy,
    extract_retained_frame,
    extract_retained_frames_batch,
    probe_retained_video,
    probe_video_packet_index,
)
from yoao_media_video_inputs_runtime.worker import VideoInputExecutor
from test_video_input_values import plan as make_base_plan


def _require_ffmpeg() -> None:
    if not shutil.which("ffmpeg") or not shutil.which("ffprobe"):
        pytest.skip("real video frame tests require ffmpeg and ffprobe")


def _write_synthetic_video(
    path: Path,
    *,
    fps: int = 25,
    duration: float = 4.0,
    gop: int = 20,
    bframes: int = 2,
    mpeg_ts: bool = False,
) -> Path:
    _require_ffmpeg()
    cmd = [
        "ffmpeg",
        "-nostdin",
        "-v",
        "error",
        "-n",
        "-f",
        "lavfi",
        "-i",
        f"testsrc2=size=128x96:rate={fps}:duration={duration}",
        "-c:v",
        "libx264",
        "-g",
        str(gop),
        "-keyint_min",
        str(gop),
        "-sc_threshold",
        "0",
        "-bf",
        str(bframes),
        "-pix_fmt",
        "yuv420p",
    ]
    if mpeg_ts:
        cmd.extend(["-f", "mpegts"])
    cmd.append(str(path))
    subprocess.run(cmd, check=True, capture_output=True, timeout=30)
    return path


async def _build_plan_for_video(
    video_path: Path,
    tmp_path: Path,
    *,
    step: int = 10,
    max_frames: int = 20,
    width: int = 128,
    fmt: str = "jpeg",
) -> tuple[v.FrozenFramePlan, tuple[v.FrameTimeEntry, ...]]:
    data = video_path.read_bytes()
    sampling = v.FrameSampling(
        max_frames=max_frames, step=step, width=width, format=fmt
    )
    probed = await probe_retained_video(
        video_path,
        sampling,
        tmp_path / f"entries-{uuid4().hex}.jsonl",
    )
    entries = tuple(probed.entries())
    base = make_base_plan()
    source_identity = base.input.source.object_identity.model_copy(
        update={"byte_size": len(data)}
    )
    source = base.input.source.model_copy(update={"object_identity": source_identity})
    blob = base.input.blob.model_copy(
        update={
            "byte_size": len(data),
            "sha256": hashlib.sha256(data).hexdigest(),
        }
    )
    frozen_input = base.input.model_copy(
        update={
            "source": source,
            "blob": blob,
            "video": probed.video,
        }
    )
    frozen_plan = v.FrozenFramePlan.from_entries(frozen_input, sampling, entries)
    return frozen_plan, entries


def _decoded_pixels(path: Path) -> bytes:
    with Image.open(path) as image:
        return image.convert("RGB").tobytes()


@pytest.mark.asyncio
@pytest.mark.parametrize(
    ("mpeg_ts", "fmt"),
    [
        (False, "jpeg"),
        (False, "webp"),
        (True, "jpeg"),
    ],
)
async def test_fast_seek_and_batch_extract_match_linear_reference(
    tmp_path: Path, mpeg_ts: bool, fmt: str
):
    ext = "ts" if mpeg_ts else "mp4"
    video_path = _write_synthetic_video(
        tmp_path / f"clip.{ext}",
        fps=25,
        duration=4.0,
        gop=20,
        bframes=2,
        mpeg_ts=mpeg_ts,
    )
    frozen_plan, entries = await _build_plan_for_video(
        video_path, tmp_path, step=10, max_frames=10, width=128, fmt=fmt
    )
    packet_index = await probe_video_packet_index(video_path)
    assert packet_index is not None
    assert len(packet_index.pts_seconds) == frozen_plan.input.video.frame_count
    assert packet_index.is_unindexed_container is mpeg_ts

    late_entries = tuple(entry for entry in entries if entry.frame_index >= 40)
    assert len(late_entries) >= 4

    linear_outputs: dict[int, bytes] = {}
    for entry in late_entries:
        linear_path = tmp_path / f"linear-{entry.ordinal}.{fmt}"
        seek_path = tmp_path / f"seek-{entry.ordinal}.{fmt}"
        linear_frame = await extract_retained_frame(
            video_path, linear_path, frozen_plan, entry, packet_index=None
        )
        seek_frame = await extract_retained_frame(
            video_path, seek_path, frozen_plan, entry, packet_index=packet_index
        )
        linear_bytes = linear_frame.path.read_bytes()
        seek_bytes = seek_frame.path.read_bytes()
        linear_outputs[entry.ordinal] = linear_bytes
        assert seek_bytes == linear_bytes
        assert _decoded_pixels(seek_frame.path) == _decoded_pixels(linear_frame.path)
        assert seek_frame.sha256 == linear_frame.sha256

    batch_dir = tmp_path / "batch-late"
    batch_dir.mkdir()
    batch_frames = await extract_retained_frames_batch(
        video_path,
        batch_dir,
        frozen_plan,
        late_entries,
        packet_index=packet_index,
    )
    assert set(batch_frames) == {entry.ordinal for entry in late_entries}
    for entry in late_entries:
        batch_bytes = batch_frames[entry.ordinal].path.read_bytes()
        assert batch_bytes == linear_outputs[entry.ordinal]
        assert (
            batch_frames[entry.ordinal].sha256
            == hashlib.sha256(batch_bytes).hexdigest()
        )


@pytest.mark.asyncio
async def test_fast_seek_falls_back_to_linear_when_seek_attempt_has_stderr(
    tmp_path: Path, monkeypatch
):
    video_path = _write_synthetic_video(tmp_path / "fallback.mp4", duration=3.0, gop=20)
    frozen_plan, entries = await _build_plan_for_video(
        video_path, tmp_path, step=10, max_frames=8, fmt="jpeg"
    )
    target = next(entry for entry in entries if entry.frame_index == 50)
    packet_index = await probe_video_packet_index(video_path)
    assert packet_index is not None

    ref = await extract_retained_frame(
        video_path, tmp_path / "ref.jpeg", frozen_plan, target, packet_index=None
    )

    real_run = video_processing._run_ffmpeg_extract
    calls: list[bool] = []

    async def flaky_seek(*args, **kwargs):
        used_seek = kwargs.get("seek_seconds") is not None
        calls.append(used_seek)
        if used_seek:
            return 0, True
        return await real_run(*args, **kwargs)

    monkeypatch.setattr(video_processing, "_run_ffmpeg_extract", flaky_seek)
    recovered = await extract_retained_frame(
        video_path,
        tmp_path / "recovered.jpeg",
        frozen_plan,
        target,
        packet_index=packet_index,
    )
    assert calls == [True, False]
    assert recovered.path.read_bytes() == ref.path.read_bytes()


class _FakeFrameStorage:
    def __init__(self, blobs: dict[str, bytes]) -> None:
        self.blobs = blobs
        self.downloads = 0
        self.uploads: dict[str, bytes] = {}

    async def assert_versioning(self) -> None:
        return None

    async def download_blob(self, blob: v.VideoBlob, destination: Path) -> None:
        self.downloads += 1
        data = self.blobs[blob.key]
        with destination.open("xb") as handle:
            handle.write(data)

    async def upload_blob(
        self,
        path: Path,
        key: str,
        *,
        sha256: str,
        byte_size: int,
    ) -> v.FrameBlob:
        data = path.read_bytes()
        assert len(data) == byte_size
        assert hashlib.sha256(data).hexdigest() == sha256
        self.uploads[key] = data
        return v.FrameBlob(
            key=key,
            version_id=f"v-{len(self.uploads)}",
            etag=f"etag-{len(self.uploads)}",
            byte_size=byte_size,
            sha256=sha256,
        )


class _FakeFrameDatabase:
    def __init__(self, plan: v.FrozenFramePlan, entries: tuple[v.FrameTimeEntry, ...]):
        self.plan = plan
        self.claims: dict[object, c.VideoFrameClaim] = {}
        self.finished: dict[object, c.FinishVideoFrameRequest] = {}
        self.failed: list[c.FailVideoFrameRequest] = []
        for entry in entries:
            frame_id = uuid4()
            lease_token = uuid4()
            record = c.VideoFrameRecord(
                frame_id=frame_id,
                plan=plan,
                entry=entry,
                status="materializing",
                blob=None,
                error=None,
                created_at=plan.input.created_at,
            )
            key = (
                c.attempt_prefix(plan.input.input_id, 1, lease_token)
                + f"frames/{entry.frame_index}/w{plan.sampling.width}-{plan.sampling.format}"
            )
            self.claims[frame_id] = c.VideoFrameClaim(
                frame=record,
                generation=1,
                lease_token=lease_token,
                lease_expires_at="2026-10-19T01:00:00Z",
                blob_key=key,
            )

    @property
    def frame_ids(self) -> list:
        return list(self.claims)

    async def call(self, operation: str, request):
        if operation == "claim_accepted_video_frame":
            return c.ClaimedVideoFrame(claim=self.claims.get(request.frame_id))
        if operation == "heartbeat_accepted_video_frame":
            return c.VideoFrameLease(
                frame_id=request.frame_id,
                generation=request.generation,
                lease_token=request.lease_token,
                lease_expires_at="2026-10-19T02:00:00Z",
            )
        if operation == "finish_accepted_video_frame":
            self.finished[request.frame_id] = request
            return self.claims[request.frame_id].frame.model_copy(
                update={"status": "ready", "blob": request.blob}
            )
        if operation == "fail_accepted_video_frame":
            self.failed.append(request)
            return self.claims[request.frame_id].frame.model_copy(
                update={"status": "failed", "error": request.error_code}
            )
        raise AssertionError(operation)


@pytest.mark.asyncio
async def test_executor_caches_source_blob_and_uses_single_pass_batch_for_hinted_segment(
    tmp_path: Path, monkeypatch
):
    video_path = _write_synthetic_video(tmp_path / "segment.mp4", duration=3.0, gop=20)
    frozen_plan, entries = await _build_plan_for_video(
        video_path, tmp_path, step=10, max_frames=6, fmt="jpeg"
    )
    storage = _FakeFrameStorage({frozen_plan.input.blob.key: video_path.read_bytes()})
    database = _FakeFrameDatabase(frozen_plan, entries)

    batch_calls = 0
    single_calls = 0
    real_batch = video_worker.extract_retained_frames_batch
    real_single = video_worker.extract_retained_frame

    async def count_batch(*args, **kwargs):
        nonlocal batch_calls
        batch_calls += 1
        return await real_batch(*args, **kwargs)

    async def count_single(*args, **kwargs):
        nonlocal single_calls
        single_calls += 1
        return await real_single(*args, **kwargs)

    monkeypatch.setattr(video_worker, "extract_retained_frames_batch", count_batch)
    monkeypatch.setattr(video_worker, "extract_retained_frame", count_single)

    cache_root = tmp_path / "exec-tmp"
    async with VideoInputExecutor(
        database, storage, temp_root=cache_root, policy=VideoExecutionPolicy()
    ) as executor:
        executor.hint_frame_entries(frozen_plan, entries)
        for frame_id in database.frame_ids:
            outcome = await executor.execute_frame_once(frame_id=frame_id)
            assert outcome is not None
            assert outcome.status == "ready"
        assert storage.downloads == 1
        assert batch_calls == 1
        assert single_calls == 0
        assert len(database.finished) == len(entries)
        assert not database.failed

    assert not list(cache_root.glob("accepted-video-cache-*"))


@pytest.mark.asyncio
async def test_executor_reuses_source_without_hint_and_detects_cache_tampering(
    tmp_path: Path,
):
    video_path = _write_synthetic_video(tmp_path / "reuse.mp4", duration=2.0, gop=15)
    frozen_plan, entries = await _build_plan_for_video(
        video_path, tmp_path, step=10, max_frames=3, fmt="jpeg"
    )
    storage = _FakeFrameStorage({frozen_plan.input.blob.key: video_path.read_bytes()})
    database = _FakeFrameDatabase(frozen_plan, entries)

    cache_root = tmp_path / "exec-tmp-reuse"
    async with VideoInputExecutor(
        database, storage, temp_root=cache_root, policy=VideoExecutionPolicy()
    ) as executor:
        first, second, third = database.frame_ids
        assert (await executor.execute_frame_once(frame_id=first)).status == "ready"
        assert (await executor.execute_frame_once(frame_id=second)).status == "ready"
        assert storage.downloads == 1

        cached_source = executor._cache._blob_path
        assert cached_source is not None
        assert cached_source.stat().st_mode & stat.S_IWUSR == 0
        cached_source.chmod(stat.S_IRUSR | stat.S_IWUSR)
        cached_source.write_bytes(b"corrupted")

        assert (await executor.execute_frame_once(frame_id=third)).status == "ready"
        assert storage.downloads == 2
        assert not database.failed

    assert not list(cache_root.glob("accepted-video-cache-*"))
