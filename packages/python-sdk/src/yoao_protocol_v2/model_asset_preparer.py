from __future__ import annotations

import asyncio
from collections.abc import AsyncIterator, Callable
from dataclasses import dataclass
import hashlib
import os
from pathlib import Path
import shutil
import tempfile
from uuid import UUID

from yoao_protocol_v2.model_assets import (
    ExpectedAssetDigest,
    ModelAssetStatusResponse,
    ModelPrepareRequest,
    ModelPrepareResponse,
    VerifiedAssetRecord,
)


class AssetPreparationError(RuntimeError):
    def __init__(self, code: str, message: str) -> None:
        super().__init__(message)
        self.code = code


@dataclass(frozen=True)
class ManifestAssetSource:
    path: str
    sha256: str
    size_bytes: int
    source_id: str


AssetFetcher = Callable[[ManifestAssetSource], AsyncIterator[bytes]]


def _file_sha256_and_size(path: Path) -> tuple[str, int]:
    digest = hashlib.sha256()
    total = 0
    with path.open("rb") as stream:
        while True:
            chunk = stream.read(65536)
            if not chunk:
                break
            digest.update(chunk)
            total += len(chunk)
    return digest.hexdigest(), total


class ModelAssetCachePreparer:
    def __init__(
        self,
        *,
        cache_dir: Path,
        boot_id: str,
        manifest_sha256: str,
        manifest_sources: dict[str, ManifestAssetSource],
        allowed_source_ids: frozenset[str],
        fetcher: AssetFetcher,
        min_free_bytes: int = 64 * 1024 * 1024,
        free_bytes_provider: Callable[[Path], int] | None = None,
        authorization_check: Callable[[], bool] | None = None,
    ) -> None:
        self._cache_dir = cache_dir.resolve()
        self._cache_dir.mkdir(parents=True, mode=0o700, exist_ok=True)
        self._boot_id = boot_id
        self._manifest_sha256 = manifest_sha256
        self._manifest_sources = dict(manifest_sources)
        self._allowed_source_ids = allowed_source_ids
        self._fetcher = fetcher
        self._min_free_bytes = min_free_bytes
        self._free_bytes_provider = free_bytes_provider or (
            lambda p: shutil.disk_usage(p).free
        )
        self._authorization_check = authorization_check or (lambda: True)
        self._digest_locks: dict[str, asyncio.Lock] = {}
        self._operations: dict[UUID, ModelPrepareResponse] = {}

    def _safe_target(self, rel_path: str) -> Path:
        target = (self._cache_dir / rel_path).resolve()
        if not target.is_relative_to(self._cache_dir):
            raise AssetPreparationError("path_escape", "asset path escapes cache root")
        return target

    def _lock_for(self, sha256: str) -> asyncio.Lock:
        lock = self._digest_locks.get(sha256)
        if lock is None:
            lock = asyncio.Lock()
            self._digest_locks[sha256] = lock
        return lock

    def status(
        self,
        *,
        expected_assets: list[ExpectedAssetDigest] | None = None,
        operation_id: UUID | None = None,
    ) -> ModelAssetStatusResponse:
        if operation_id is not None and operation_id in self._operations:
            op = self._operations[operation_id]
            state_map = {
                "ready": "ready",
                "preparing": "preparing",
                "accepted": "preparing",
                "failed": "failed",
                "rejected": "failed",
            }
            return ModelAssetStatusResponse(
                boot_id=self._boot_id,
                asset_manifest_sha256=self._manifest_sha256,
                state=state_map[op.status],  # type: ignore[arg-type]
                operation_id=operation_id,
                ready_assets=op.verified_assets,
                missing_assets=[],
                error_code=op.error_code,
            )

        ready: list[VerifiedAssetRecord] = []
        missing: list[str] = []
        checks = expected_assets or [
            ExpectedAssetDigest(
                path=src.path, sha256=src.sha256, size_bytes=src.size_bytes
            )
            for src in self._manifest_sources.values()
        ]
        for item in checks:
            target = self._safe_target(item.path)
            if target.is_file():
                actual_sha, actual_size = _file_sha256_and_size(target)
                if actual_sha == item.sha256 and actual_size == item.size_bytes:
                    ready.append(
                        VerifiedAssetRecord(
                            path=item.path,
                            sha256=actual_sha,
                            size_bytes=actual_size,
                        )
                    )
                    continue
            missing.append(item.path)
        return ModelAssetStatusResponse(
            boot_id=self._boot_id,
            asset_manifest_sha256=self._manifest_sha256,
            state="ready" if not missing else "missing",
            operation_id=operation_id,
            ready_assets=ready,
            missing_assets=missing,
        )

    async def prepare(self, request: ModelPrepareRequest) -> ModelPrepareResponse:
        if request.operation_id in self._operations:
            return self._operations[request.operation_id]
        if request.expected_asset_manifest_sha256 != self._manifest_sha256:
            resp = ModelPrepareResponse(
                operation_id=request.operation_id,
                boot_id=self._boot_id,
                status="rejected",
                downloaded_bytes=0,
                cache_hit=False,
                error_code="manifest_digest_mismatch",
                error_message="expected asset manifest digest does not match plugin manifest",
            )
            self._operations[request.operation_id] = resp
            return resp

        if not self._authorization_check():
            resp = ModelPrepareResponse(
                operation_id=request.operation_id,
                boot_id=self._boot_id,
                status="rejected",
                downloaded_bytes=0,
                cache_hit=False,
                error_code="authorization_revoked",
                error_message="asset preparation authorization is not active",
            )
            self._operations[request.operation_id] = resp
            return resp

        verified: list[VerifiedAssetRecord] = []
        total_downloaded = 0
        all_hits = True

        try:
            for item in request.expected_assets:
                source = self._manifest_sources.get(item.path)
                if (
                    source is None
                    or source.sha256 != item.sha256
                    or source.size_bytes != item.size_bytes
                ):
                    raise AssetPreparationError(
                        "asset_not_in_manifest",
                        f"requested asset {item.path} does not match manifest",
                    )
                if source.source_id not in self._allowed_source_ids:
                    raise AssetPreparationError(
                        "asset_source_not_allowed",
                        f"download source {source.source_id} is not authorized on this node",
                    )
                rec, downloaded, hit = await self._prepare_single(source)
                verified.append(rec)
                total_downloaded += downloaded
                all_hits = all_hits and hit
        except AssetPreparationError as exc:
            resp = ModelPrepareResponse(
                operation_id=request.operation_id,
                boot_id=self._boot_id,
                status="failed",
                downloaded_bytes=total_downloaded,
                cache_hit=False,
                verified_assets=verified,
                error_code=exc.code,
                error_message=str(exc),
            )
            self._operations[request.operation_id] = resp
            return resp

        resp = ModelPrepareResponse(
            operation_id=request.operation_id,
            boot_id=self._boot_id,
            status="ready",
            downloaded_bytes=total_downloaded,
            cache_hit=all_hits,
            verified_assets=verified,
        )
        self._operations[request.operation_id] = resp
        return resp

    async def _prepare_single(
        self, source: ManifestAssetSource
    ) -> tuple[VerifiedAssetRecord, int, bool]:
        target = self._safe_target(source.path)
        async with self._lock_for(source.sha256):
            if target.is_file():
                actual_sha, actual_size = _file_sha256_and_size(target)
                if actual_sha == source.sha256 and actual_size == source.size_bytes:
                    return (
                        VerifiedAssetRecord(
                            path=source.path,
                            sha256=actual_sha,
                            size_bytes=actual_size,
                        ),
                        0,
                        True,
                    )

            free_bytes = self._free_bytes_provider(self._cache_dir)
            if free_bytes < source.size_bytes + self._min_free_bytes:
                raise AssetPreparationError(
                    "insufficient_disk_space",
                    "insufficient free disk space for asset download",
                )

            target.parent.mkdir(parents=True, mode=0o700, exist_ok=True)
            fd, tmp_name = tempfile.mkstemp(
                prefix=f".{target.name}.", dir=str(target.parent)
            )
            tmp_path = Path(tmp_name)
            digest = hashlib.sha256()
            written = 0
            try:
                os.fchmod(fd, 0o600)
                with os.fdopen(fd, "wb") as stream:
                    async for chunk in self._fetcher(source):
                        if not self._authorization_check():
                            raise AssetPreparationError(
                                "authorization_revoked",
                                "authorization revoked during download",
                            )
                        written += len(chunk)
                        if written > source.size_bytes:
                            raise AssetPreparationError(
                                "asset_size_exceeded",
                                "downloaded bytes exceeded manifest size",
                            )
                        stream.write(chunk)
                        digest.update(chunk)
                    stream.flush()
                    os.fsync(stream.fileno())
                if written != source.size_bytes:
                    raise AssetPreparationError(
                        "asset_truncated",
                        "download ended before reaching expected size",
                    )
                actual_sha = digest.hexdigest()
                if actual_sha != source.sha256:
                    raise AssetPreparationError(
                        "asset_digest_mismatch",
                        "downloaded asset SHA-256 did not match manifest",
                    )
                os.replace(tmp_path, target)
                os.chmod(target, 0o600)
                return (
                    VerifiedAssetRecord(
                        path=source.path,
                        sha256=actual_sha,
                        size_bytes=written,
                    ),
                    written,
                    False,
                )
            except AssetPreparationError:
                tmp_path.unlink(missing_ok=True)
                raise
            except Exception as exc:
                tmp_path.unlink(missing_ok=True)
                raise AssetPreparationError("asset_download_failed", str(exc)) from None
