"""Process-local verified original file cache with live S3 head revalidation."""

import asyncio
import atexit
from collections import OrderedDict
from dataclasses import dataclass
import os
import shutil
import sys
import tempfile
import threading
import time

from app.services import managed_original_reader as reader
from app.services.storage_access import close_registered

_MAX_ENTRIES = 32
_MAX_ENTRY_BYTES = 128 * 1024 * 1024
_MAX_TOTAL_BYTES = 384 * 1024 * 1024
_TTL_SECONDS = 600.0


@dataclass
class _CachedEntry:
    path: str
    size_bytes: int
    sha256: str
    observation: dict
    expires_at: float
    refs: int = 0
    retired: bool = False


class VerifiedOriginalCache:
    def __init__(self) -> None:
        self._lock = threading.Lock()
        self._entries: OrderedDict[tuple, _CachedEntry] = OrderedDict()
        self._total_bytes = 0

    def _unlink(self, path: str) -> None:
        try:
            os.unlink(path)
        except OSError:
            pass

    def _evict_entry(self, key: tuple) -> str | None:
        entry = self._entries.pop(key, None)
        if entry is None:
            return None
        self._total_bytes = max(0, self._total_bytes - entry.size_bytes)
        entry.retired = True
        return entry.path if entry.refs == 0 else None

    def _prune_locked(self, now: float) -> list[str]:
        to_unlink: list[str] = []
        expired = [k for k, v in self._entries.items() if v.expires_at <= now]
        for key in expired:
            path = self._evict_entry(key)
            if path is not None:
                to_unlink.append(path)
        return to_unlink

    def acquire(self, key: tuple) -> _CachedEntry | None:
        now = time.monotonic()
        with self._lock:
            to_unlink = self._prune_locked(now)
            entry = self._entries.get(key)
            if entry is not None:
                self._entries.move_to_end(key)
                entry.expires_at = now + _TTL_SECONDS
                entry.refs += 1
        for path in to_unlink:
            self._unlink(path)
        return entry

    def release(self, entry: _CachedEntry) -> None:
        path_to_unlink: str | None = None
        with self._lock:
            entry.refs = max(0, entry.refs - 1)
            if entry.retired and entry.refs == 0:
                path_to_unlink = entry.path
        if path_to_unlink is not None:
            self._unlink(path_to_unlink)

    def invalidate(self, key: tuple, expected: _CachedEntry | None = None) -> None:
        path_to_unlink: str | None = None
        with self._lock:
            current = self._entries.get(key)
            if current is not None and (expected is None or current is expected):
                path_to_unlink = self._evict_entry(key)
        if path_to_unlink is not None:
            self._unlink(path_to_unlink)

    def put(
        self,
        key: tuple,
        source_file: object,
        *,
        size_bytes: int,
        sha256: str,
        observation: dict,
    ) -> None:
        if size_bytes <= 0 or size_bytes > _MAX_ENTRY_BYTES:
            return
        if not observation.get("etag"):
            return
        temp_path: str | None = None
        try:
            with tempfile.NamedTemporaryFile(
                mode="wb", prefix="original-cache-", delete=False
            ) as dest:
                temp_path = dest.name
                source_file.seek(0)
                shutil.copyfileobj(source_file, dest, length=reader.CHUNK_BYTES)
            source_file.seek(0)
        except Exception:
            try:
                source_file.seek(0)
            except Exception:
                pass
            if temp_path is not None:
                self._unlink(temp_path)
            return

        now = time.monotonic()
        to_unlink: list[str] = []
        with self._lock:
            to_unlink.extend(self._prune_locked(now))
            old_path = self._evict_entry(key)
            if old_path is not None:
                to_unlink.append(old_path)
            while self._entries and (
                len(self._entries) >= _MAX_ENTRIES
                or self._total_bytes + size_bytes > _MAX_TOTAL_BYTES
            ):
                oldest_key = next(iter(self._entries))
                evicted = self._evict_entry(oldest_key)
                if evicted is not None:
                    to_unlink.append(evicted)
            self._entries[key] = _CachedEntry(
                path=temp_path,
                size_bytes=size_bytes,
                sha256=sha256,
                observation=dict(observation),
                expires_at=now + _TTL_SECONDS,
            )
            self._total_bytes += size_bytes
        for path in to_unlink:
            self._unlink(path)

    def clear(self) -> None:
        to_unlink: list[str] = []
        with self._lock:
            for key in list(self._entries):
                path = self._evict_entry(key)
                if path is not None:
                    to_unlink.append(path)
        for path in to_unlink:
            self._unlink(path)


_cache = VerifiedOriginalCache()
atexit.register(_cache.clear)


def _cache_key(spec: reader.ObjectSpec) -> tuple:
    return (
        spec.endpoint_url,
        spec.bucket,
        spec.object_key,
        spec.expected_version_id,
        spec.expected_etag,
        spec.sha256,
        spec.size_bytes,
    )


def _verify_head(
    spec: reader.ObjectSpec,
    entry: _CachedEntry,
    *,
    client_context=None,
    timeout_seconds: float = 30,
) -> dict | None:
    client, context = None, None
    try:
        if client_context is not None:
            context = client_context()
            client = context.__enter__()
        else:
            client = reader.create_client(timeout_seconds=timeout_seconds)
        if client is None:
            return None
        actual_endpoint = getattr(getattr(client, "meta", None), "endpoint_url", None)
        if (
            not isinstance(actual_endpoint, str)
            or actual_endpoint.rstrip("/") != spec.endpoint_url
        ):
            return None
        params = {"Bucket": spec.bucket, "Key": spec.object_key}
        if spec.expected_version_id is not None:
            params["VersionId"] = spec.expected_version_id
        observed = reader._observation(client.head_object(**params), spec)
        if (
            observed.get("etag") != entry.observation.get("etag")
            or observed.get("version_id") != entry.observation.get("version_id")
            or observed.get("size") != entry.size_bytes
        ):
            return None
        return observed
    except Exception:
        return None
    finally:
        if client is not None:
            try:
                if context is not None:
                    context.__exit__(*sys.exc_info())
                else:
                    close_registered(client)
            except Exception:
                pass


def _open_cached_stage(
    spec: reader.ObjectSpec,
    key: tuple,
    entry: _CachedEntry,
    *,
    client_context=None,
    timeout_seconds: float = 30,
) -> reader.BinaryStage | None:
    observed = _verify_head(
        spec, entry, client_context=client_context, timeout_seconds=timeout_seconds
    )
    if observed is None:
        _cache.invalidate(key, expected=entry)
        _cache.release(entry)
        return None
    try:
        fh = open(entry.path, "rb")
    except OSError:
        _cache.invalidate(key, expected=entry)
        _cache.release(entry)
        return None
    return reader.BinaryStage(
        fh,
        spec.sha256,
        spec.size_bytes,
        observed,
        _release=lambda: _cache.release(entry),
    )


async def capture_with_cache(
    spec,
    *,
    max_bytes,
    timeout_seconds,
    admission,
    transport_timeout_seconds,
    **read_options,
):
    cacheable = (
        isinstance(spec, reader.ObjectSpec)
        and read_options.get("source_read") is None
        and read_options.get("_source_download") is None
        and 0 < spec.size_bytes <= min(max_bytes, _MAX_ENTRY_BYTES)
    )
    key = _cache_key(spec) if cacheable else None
    if key is not None:
        entry = _cache.acquire(key)
        if entry is not None:
            cached = await asyncio.to_thread(
                _open_cached_stage,
                spec,
                key,
                entry,
                client_context=read_options.get("client_context"),
                timeout_seconds=transport_timeout_seconds,
            )
            if cached is not None:
                return cached

    stage = await reader.capture(
        spec,
        max_bytes=max_bytes,
        timeout_seconds=timeout_seconds,
        admission=admission,
        transport_timeout_seconds=transport_timeout_seconds,
        **read_options,
    )
    if key is not None:
        await asyncio.to_thread(
            _cache.put,
            key,
            stage.file,
            size_bytes=stage.size,
            sha256=stage.sha256,
            observation=stage.observation,
        )
    return stage
