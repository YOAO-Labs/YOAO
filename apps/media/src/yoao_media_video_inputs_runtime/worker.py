"""Lease-bound retained video preparation and original-version frame extraction."""

from __future__ import annotations

import asyncio
import builtins
from contextlib import suppress
from dataclasses import dataclass
import os
from pathlib import Path
import random
import shutil
import stat
import sys
import tempfile
import time
from typing import Sequence, get_args
from uuid import uuid4
import weakref

from yoao_media_images.contract import ImageFailure
from yoao_media_images_runtime.original_read import admitted_original
from yoao_media_inputs.contract import InputFailure
from yoao_media.contract import MediaFailure
from yoao_media_video_inputs import execution as c
from yoao_media_video_inputs import values as v

from .processing import (
    ProcessedFrame,
    VideoExecutionPolicy,
    VideoPacketIndex,
    extract_retained_frame,
    extract_retained_frames_batch,
    probe_retained_video,
    probe_video_packet_index,
)

_TRANSIENT = frozenset(
    {
        "account_busy",
        "source_busy",
        "task_busy",
        "job_busy",
        "input_busy",
        "manifest_busy",
        "frame_busy",
        "reference_busy",
        "storage_unavailable",
    }
)
_ERRORS = frozenset(get_args(c.ErrorCode))


class _Lease:
    def __init__(self, database, claim, policy):
        self.database, self.claim, self.policy = database, claim, policy
        self.kind = "input" if isinstance(claim, c.VideoInputClaim) else "frame"
        self.fields = {
            self.kind + "_id": claim.input.input_id
            if self.kind == "input"
            else claim.frame.frame_id,
            "generation": claim.generation,
            "lease_token": claim.lease_token,
        }
        self.deadline = time.monotonic() + policy.job_timeout_seconds
        self.interval = policy.lease_seconds / 3
        self.stopped, self.lost = asyncio.Event(), asyncio.Event()
        self.error = None
        self.task = None

    async def beat(self):
        model = (
            c.HeartbeatVideoInputRequest
            if self.kind == "input"
            else c.HeartbeatVideoFrameRequest
        )
        request = model(**self.fields, lease_seconds=self.policy.lease_seconds)
        failures = 0
        while True:
            if time.monotonic() >= self.deadline:
                raise c.VideoInputFailure("timeout") from None
            try:
                async with asyncio.timeout_at(self.deadline):
                    await self.database.call(
                        "heartbeat_accepted_video_" + self.kind, request
                    )
                return
            except c.VideoInputFailure as exc:
                if exc.code not in _TRANSIENT:
                    raise
            except TimeoutError:
                raise c.VideoInputFailure("timeout") from None
            failures += 1
            delay = _retry_delay(failures)
            if time.monotonic() + delay >= self.deadline:
                raise c.VideoInputFailure("timeout") from None
            await asyncio.sleep(delay)

    async def start(self):
        try:
            await self.beat()
        except asyncio.CancelledError:
            raise
        except c.VideoInputFailure as exc:
            if exc.code == "timeout":
                raise
            raise self._record_failure(exc) from None
        except Exception:
            raise self._record_failure() from None
        self.task = asyncio.create_task(self.run())

    async def run(self):
        try:
            while not self.stopped.is_set():
                try:
                    await asyncio.wait_for(self.stopped.wait(), timeout=self.interval)
                    return
                except TimeoutError:
                    await self.beat()
        except asyncio.CancelledError:
            raise
        except c.VideoInputFailure as exc:
            self._record_failure(exc)
        except Exception:
            self._record_failure()

    def _record_failure(self, error=None):
        if not (
            isinstance(error, c.VideoInputFailure)
            and error.code in {"lease_lost", "timeout"}
        ):
            error = c.VideoInputFailure("lease_lost")
        self.error = error
        self.lost.set()
        return error

    def check(self):
        if self.lost.is_set():
            raise self.error or c.VideoInputFailure("lease_lost")
        if time.monotonic() >= self.deadline:
            raise c.VideoInputFailure("timeout")

    async def call(self, operation, *args, **kwargs):
        self.check()
        task = asyncio.create_task(operation(*args, **kwargs))
        lost = asyncio.create_task(self.lost.wait())
        failure = None
        try:
            try:
                async with asyncio.timeout_at(self.deadline):
                    await asyncio.wait(
                        (task, lost), return_when=asyncio.FIRST_COMPLETED
                    )
                    if self.lost.is_set():
                        raise self.error or c.VideoInputFailure("lease_lost")
                    result = await task
            except TimeoutError:
                raise c.VideoInputFailure("timeout") from None
        except BaseException as exc:
            failure = exc
            raise
        finally:
            lost.cancel()
            if not task.done():
                task.cancel()
            interrupted = None
            while not task.done():
                try:
                    await asyncio.shield(task)
                except asyncio.CancelledError as exc:
                    if asyncio.current_task().cancelling() and interrupted is None:
                        interrupted = exc
                except BaseException:
                    break
            late = None
            try:
                task.result()
            except asyncio.CancelledError:
                pass
            except BaseException as exc:
                late = exc
            while not lost.done():
                try:
                    await asyncio.shield(lost)
                except asyncio.CancelledError as exc:
                    if asyncio.current_task().cancelling() and interrupted is None:
                        interrupted = exc
            if late is not None and late is not failure:
                if failure is None:
                    raise late
                combined = builtins.BaseExceptionGroup(
                    "Video input work and physical drain both failed", [failure, late]
                )
                if getattr(late, "storage_operation_unsettled", False):
                    combined.storage_operation_unsettled = True
                raise combined from None
            if failure is None and interrupted is not None:
                raise interrupted
        self.check()
        return result

    async def close(self):
        self.stopped.set()
        if self.task is not None:
            self.task.cancel()
            with suppress(asyncio.CancelledError):
                await self.task
            self.task = None


def _retry_delay(failures):
    return min(2, 0.05 * 2 ** min(failures, 6)) * random.uniform(0.75, 1.25)


_MAX_BATCH_EXTRACT_FRAMES = 64


@dataclass(frozen=True, slots=True)
class _FileFingerprint:
    device: int
    inode: int
    mode: int
    size: int
    mtime_ns: int
    ctime_ns: int


@dataclass(frozen=True, slots=True)
class _CachedFrame:
    frame: ProcessedFrame
    fingerprint: _FileFingerprint


def _file_fingerprint(path: Path) -> _FileFingerprint | None:
    try:
        info = path.stat()
    except OSError:
        return None
    if not stat.S_ISREG(info.st_mode):
        return None
    return _FileFingerprint(
        device=info.st_dev,
        inode=info.st_ino,
        mode=stat.S_IMODE(info.st_mode),
        size=info.st_size,
        mtime_ns=info.st_mtime_ns,
        ctime_ns=info.st_ctime_ns,
    )


def _blob_cache_key(blob: v.VideoBlob) -> tuple[str, str, str, str, int]:
    return (blob.key, blob.version_id, blob.etag, blob.sha256, blob.byte_size)


def _frame_cache_key(
    plan: v.FrozenFramePlan, entry: v.FrameTimeEntry
) -> tuple[str, str, int, int, int, int]:
    return (
        plan.plan_digest,
        plan.sampling.format,
        plan.sampling.width,
        entry.ordinal,
        entry.frame_index,
        entry.pts_ms,
    )


class _RetainedVideoCache:
    """Single-blob verified source, packet-index, and segment-frame cache."""

    def __init__(self, *, temp_root: Path | None = None) -> None:
        self._temp_root = temp_root
        self._lock = asyncio.Lock()
        self._directory: Path | None = None
        self._finalizer: weakref.finalize | None = None
        self._blob_key: tuple[str, str, str, str, int] | None = None
        self._blob_path: Path | None = None
        self._blob_fingerprint: _FileFingerprint | None = None
        self._packet_index_loaded = False
        self._packet_index: VideoPacketIndex | None = None
        self._frames: dict[tuple[str, str, int, int, int, int], _CachedFrame] = {}
        self._batch_dirs: list[Path] = []
        self._closed = False

    def _ensure_directory(self) -> Path:
        if self._closed:
            raise RuntimeError("retained video cache is closed")
        if self._directory is not None and self._directory.is_dir():
            return self._directory
        if self._temp_root is not None:
            self._temp_root.mkdir(parents=True, exist_ok=True, mode=0o700)
        created = Path(
            tempfile.mkdtemp(prefix="accepted-video-cache-", dir=self._temp_root)
        )
        os.chmod(created, 0o700)
        self._directory = created
        self._finalizer = weakref.finalize(self, shutil.rmtree, created, True)
        return created

    async def evict_if_other(self, blob: v.VideoBlob) -> None:
        async with self._lock:
            if self._blob_key is not None and self._blob_key != _blob_cache_key(blob):
                self._invalidate_locked()

    async def take_frame(
        self, plan: v.FrozenFramePlan, entry: v.FrameTimeEntry
    ) -> ProcessedFrame | None:
        async with self._lock:
            if self._blob_key != _blob_cache_key(plan.input.blob):
                return None
            key = _frame_cache_key(plan, entry)
            cached = self._frames.pop(key, None)
            if cached is None:
                return None
            current = _file_fingerprint(cached.frame.path)
            if current != cached.fingerprint or current.size != cached.frame.byte_size:
                cached.frame.path.unlink(missing_ok=True)
                return None
            return cached.frame

    async def store_frames(
        self,
        plan: v.FrozenFramePlan,
        entries: Sequence[v.FrameTimeEntry],
        frames: dict[int, ProcessedFrame],
        batch_dir: Path,
    ) -> None:
        async with self._lock:
            if self._blob_key != _blob_cache_key(plan.input.blob):
                shutil.rmtree(batch_dir, ignore_errors=True)
                return
            self._batch_dirs.append(batch_dir)
            by_ordinal = {entry.ordinal: entry for entry in entries}
            for ordinal, processed in frames.items():
                entry = by_ordinal.get(ordinal)
                if entry is None:
                    processed.path.unlink(missing_ok=True)
                    continue
                fingerprint = _file_fingerprint(processed.path)
                if fingerprint is None or fingerprint.size != processed.byte_size:
                    processed.path.unlink(missing_ok=True)
                    continue
                self._frames[_frame_cache_key(plan, entry)] = _CachedFrame(
                    frame=processed,
                    fingerprint=fingerprint,
                )

    async def make_batch_dir(self) -> Path:
        async with self._lock:
            root = self._ensure_directory()
            batch_dir = root / f"batch-{uuid4().hex}"
            batch_dir.mkdir(parents=False, exist_ok=False)
            return batch_dir

    async def get_verified_source(
        self,
        blob: v.VideoBlob,
        storage,
        lease: _Lease,
        *,
        policy: VideoExecutionPolicy,
    ) -> tuple[Path, VideoPacketIndex | None]:
        key = _blob_cache_key(blob)
        async with self._lock:
            if self._blob_key == key and self._blob_path is not None:
                current = _file_fingerprint(self._blob_path)
                if current == self._blob_fingerprint and current.size == blob.byte_size:
                    if not self._packet_index_loaded:
                        self._packet_index = await lease.call(
                            probe_video_packet_index,
                            self._blob_path,
                            policy=policy,
                        )
                        self._packet_index_loaded = True
                    return self._blob_path, self._packet_index
                self._invalidate_locked()
            elif self._blob_key is not None:
                self._invalidate_locked()

            root = self._ensure_directory()
            path = root / f"source-{uuid4().hex}"
            try:
                await lease.call(storage.download_blob, blob, path)
                path.chmod(stat.S_IRUSR)
                fingerprint = _file_fingerprint(path)
                if fingerprint is None or fingerprint.size != blob.byte_size:
                    raise c.VideoInputFailure("input_corrupt")
            except BaseException:
                path.unlink(missing_ok=True)
                raise
            self._blob_key = key
            self._blob_path = path
            self._blob_fingerprint = fingerprint
            self._packet_index = await lease.call(
                probe_video_packet_index,
                path,
                policy=policy,
            )
            self._packet_index_loaded = True
            return path, self._packet_index

    def _invalidate_locked(self) -> None:
        if self._blob_path is not None:
            self._blob_path.unlink(missing_ok=True)
        for cached in self._frames.values():
            cached.frame.path.unlink(missing_ok=True)
        self._frames.clear()
        for batch_dir in self._batch_dirs:
            shutil.rmtree(batch_dir, ignore_errors=True)
        self._batch_dirs.clear()
        self._blob_key = None
        self._blob_path = None
        self._blob_fingerprint = None
        self._packet_index_loaded = False
        self._packet_index = None

    async def close(self) -> None:
        async with self._lock:
            if self._closed:
                return
            self._invalidate_locked()
            self._closed = True
            if self._finalizer is not None:
                self._finalizer.detach()
                self._finalizer = None
            if self._directory is not None:
                shutil.rmtree(self._directory, ignore_errors=True)
                self._directory = None


class VideoInputExecutor:
    def __init__(
        self, database, storage, *, worker_id=None, policy=None, temp_root=None
    ):
        self.database, self.storage = database, storage
        self.worker_id = worker_id or uuid4()
        self.policy = policy or VideoExecutionPolicy()
        self.temp_root = Path(temp_root) if temp_root is not None else None
        self._cache = _RetainedVideoCache(temp_root=self.temp_root)
        self._batch_hints: dict[
            str, tuple[v.FrozenFramePlan, list[v.FrameTimeEntry]]
        ] = {}

    async def __aenter__(self):
        return self

    async def __aexit__(self, exc_type, exc, tb):
        await self.close()

    async def close(self) -> None:
        self._batch_hints.clear()
        await self._cache.close()

    def hint_frame_entries(
        self,
        plan: v.FrozenFramePlan,
        entries: Sequence[v.FrameTimeEntry],
    ) -> None:
        """Register upcoming verified frame entries for single-pass batch decode."""
        valid = sorted(
            {
                entry.ordinal: entry
                for entry in entries
                if entry.ordinal <= plan.selected_count
                and entry.frame_index == (entry.ordinal - 1) * plan.sampling.step
            }.values(),
            key=lambda item: item.frame_index,
        )
        if len(valid) > 1:
            self._batch_hints[plan.plan_digest] = (plan, valid)
        else:
            self._batch_hints.pop(plan.plan_digest, None)

    def _consume_batch_hint(
        self, plan: v.FrozenFramePlan, current: v.FrameTimeEntry
    ) -> tuple[v.FrameTimeEntry, ...]:
        hint = self._batch_hints.get(plan.plan_digest)
        if hint is None:
            return ()
        hinted_plan, entries = hint
        if hinted_plan != plan:
            self._batch_hints.pop(plan.plan_digest, None)
            return ()
        remaining = [
            entry for entry in entries if entry.frame_index >= current.frame_index
        ]
        if not any(entry == current for entry in remaining):
            return ()
        batch = tuple(remaining[:_MAX_BATCH_EXTRACT_FRAMES])
        leftover = remaining[_MAX_BATCH_EXTRACT_FRAMES:]
        if len(leftover) > 1:
            self._batch_hints[plan.plan_digest] = (plan, leftover)
        else:
            self._batch_hints.pop(plan.plan_digest, None)
        return batch if len(batch) > 1 else ()

    async def _persist(self, lease, operation, request):
        failures = 0
        while True:
            lease.check()
            try:
                return await lease.call(self.database.call, operation, request)
            except c.VideoInputFailure as exc:
                if exc.code not in _TRANSIENT:
                    raise
                failures += 1
                delay = _retry_delay(failures)
                if time.monotonic() + delay >= lease.deadline:
                    raise
                await asyncio.sleep(delay)

    async def _original(self, claim, lease, workspace):
        async with admitted_original(
            self.database,
            self.storage,
            "begin_accepted_video_original",
            c.VideoInputLeaseRequest(**lease.fields),
            "finish_accepted_video_original",
        ) as source_storage:
            return await self._original_admitted(
                claim, lease, workspace, source_storage
            )

    async def _original_admitted(self, claim, lease, workspace, source_storage):
        record, expected = claim.input, claim.input.source.object_identity
        path = workspace / "source"
        measured = await lease.call(source_storage.download_source, claim.source, path)
        if measured.identity != expected or measured.byte_size != expected.byte_size:
            raise c.VideoInputFailure("source_changed")
        blob = await lease.call(
            self.storage.upload_blob,
            path,
            claim.blob_key,
            sha256=measured.sha256,
            byte_size=measured.byte_size,
        )
        if not isinstance(blob, v.VideoBlob) or (
            blob.key != claim.blob_key
            or blob.sha256 != measured.sha256
            or blob.byte_size != measured.byte_size
        ):
            raise c.VideoInputFailure("input_corrupt")
        probed = await lease.call(
            probe_retained_video,
            path,
            record.sampling,
            workspace / "selected-times.jsonl",
            policy=self.policy,
        )
        video = v.FrozenVideoInput(
            input_id=record.input_id,
            job_id=record.job_id,
            actor_id=record.actor_id,
            task=record.task,
            source=record.source,
            blob=blob,
            video=probed.video,
            created_at=record.created_at,
        )
        try:
            plan = v.FrozenFramePlan.from_entries(
                video, record.sampling, probed.entries()
            )
        except (ValueError, TypeError):
            raise c.VideoInputFailure("timebase_incomplete") from None
        cursor = 0
        for page in probed.pages():
            await self._persist(
                lease,
                "stage_accepted_video_times",
                c.StageVideoTimesRequest(**lease.fields, cursor=cursor, entries=page),
            )
            cursor += len(page)
        if cursor != plan.selected_count:
            raise c.VideoInputFailure("timebase_incomplete")
        if await lease.call(source_storage.head_source, claim.source) != expected:
            raise c.VideoInputFailure("source_changed")
        return c.FinishVideoInputRequest(**lease.fields, plan=plan)

    async def _frame(self, claim, lease, workspace):
        frame = claim.frame
        cached_output = await self._cache.take_frame(frame.plan, frame.entry)
        cleanup_cached = cached_output is not None
        output = cached_output
        try:
            if output is None:
                source_path, packet_index = await self._cache.get_verified_source(
                    frame.plan.input.blob,
                    self.storage,
                    lease,
                    policy=self.policy,
                )
                batch_entries = self._consume_batch_hint(frame.plan, frame.entry)
                if batch_entries:
                    batch_dir = await self._cache.make_batch_dir()
                    batch_stored = False
                    try:
                        batch_frames = await lease.call(
                            extract_retained_frames_batch,
                            source_path,
                            batch_dir,
                            frame.plan,
                            batch_entries,
                            policy=self.policy,
                            packet_index=packet_index,
                        )
                    except c.VideoInputFailure as exc:
                        if exc.code in {"lease_lost", "timeout", "input_corrupt"}:
                            raise
                        batch_frames = {}
                    else:
                        if frame.entry.ordinal in batch_frames:
                            current_frame = batch_frames.pop(frame.entry.ordinal)
                            await self._cache.store_frames(
                                frame.plan, batch_entries, batch_frames, batch_dir
                            )
                            batch_stored = True
                            output = current_frame
                            cleanup_cached = True
                    finally:
                        if not batch_stored:
                            shutil.rmtree(batch_dir, ignore_errors=True)
                if output is None:
                    output = await lease.call(
                        extract_retained_frame,
                        source_path,
                        workspace / ("frame." + frame.plan.sampling.format),
                        frame.plan,
                        frame.entry,
                        policy=self.policy,
                        packet_index=packet_index,
                    )
            blob = await lease.call(
                self.storage.upload_blob,
                output.path,
                claim.blob_key,
                sha256=output.sha256,
                byte_size=output.byte_size,
            )
            if not isinstance(blob, v.FrameBlob) or (
                blob.key != claim.blob_key
                or blob.sha256 != output.sha256
                or blob.byte_size != output.byte_size
            ):
                raise c.VideoInputFailure("input_corrupt")
            return c.FinishVideoFrameRequest(**lease.fields, blob=blob)
        finally:
            if cleanup_cached and output is not None:
                output.path.unlink(missing_ok=True)

    async def execute_once(self, *, input_id=None):
        request = c.ClaimVideoInputRequest(
            worker_id=self.worker_id,
            input_id=input_id,
            lease_seconds=self.policy.lease_seconds,
        )
        return await self._execute("input", request)

    async def execute_frame_once(self, *, frame_id=None):
        request = c.ClaimVideoFrameRequest(
            worker_id=self.worker_id,
            frame_id=frame_id,
            lease_seconds=self.policy.lease_seconds,
        )
        return await self._execute("frame", request)

    async def _execute(self, kind, request):
        claimed = await self.database.call("claim_accepted_video_" + kind, request)
        if claimed.claim is None:
            return None
        claim = claimed.claim
        lease = _Lease(self.database, claim, self.policy)
        try:
            await lease.start()
            size = (
                claim.input.source.object_identity.byte_size
                if kind == "input"
                else claim.frame.plan.input.blob.byte_size
            )
            required = size + self.policy.max_timebase_bytes + 64 * 1024**2
            if (
                not 0 < size <= self.policy.max_source_bytes
                or required > self.policy.max_temp_bytes
            ):
                raise c.VideoInputFailure("resource_limit")
            await lease.call(self.storage.assert_versioning)
            if self.temp_root is not None:
                self.temp_root.mkdir(parents=True, exist_ok=True, mode=0o700)
            if kind == "frame":
                await self._cache.evict_if_other(claim.frame.plan.input.blob)
            with tempfile.TemporaryDirectory(
                prefix="accepted-video-", dir=self.temp_root
            ) as directory:
                if shutil.disk_usage(directory).free < required:
                    raise c.VideoInputFailure("resource_limit")
                finish = await (self._original if kind == "input" else self._frame)(
                    claim, lease, Path(directory)
                )
                return await self._persist(
                    lease, "finish_accepted_video_" + kind, finish
                )
        except asyncio.CancelledError:
            raise
        except (c.VideoInputFailure, InputFailure, ImageFailure, MediaFailure) as exc:
            if getattr(exc, "storage_operation_unsettled", False):
                raise
            return await self._fail(
                lease, exc.code if exc.code in _ERRORS else "storage_unavailable"
            )
        except Exception as exc:
            if isinstance(exc, builtins.BaseExceptionGroup) or getattr(
                exc, "storage_operation_unsettled", False
            ):
                raise
            return await self._fail(lease, "storage_unavailable")
        finally:
            failure = sys.exception()
            try:
                await lease.close()
            except BaseException as close_error:
                if failure is not None:
                    combined = builtins.BaseExceptionGroup(
                        "Video input work and heartbeat shutdown failed",
                        [failure, close_error],
                    )
                    if getattr(failure, "storage_operation_unsettled", False):
                        combined.storage_operation_unsettled = True
                    raise combined from None
                raise

    async def _fail(self, lease, code):
        if code == "lease_lost":
            return None
        model = (
            c.FailVideoInputRequest
            if lease.kind == "input"
            else c.FailVideoFrameRequest
        )
        try:
            return await self.database.call(
                "fail_accepted_video_" + lease.kind,
                model(**lease.fields, error_code=code),
            )
        except c.VideoInputFailure as exc:
            if exc.code == "lease_lost":
                return None
            raise
