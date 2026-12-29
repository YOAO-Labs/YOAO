"""Same-host content-addressed read-only frozen dataset view with CoW and GC leases."""

from __future__ import annotations

from collections.abc import Callable, Mapping, Sequence
import ctypes
import ctypes.util
from dataclasses import dataclass, field
from datetime import datetime, timezone
import errno
import hashlib
import json
import os
from pathlib import Path, PurePosixPath
import re
import shutil
import stat
import sys
import threading
import time
from typing import Any, Literal
import uuid

from yoao.contracts.training.dataset import (
    INSTANCE_RLE_LIMITS,
    SEGMENTATION,
    DatasetContractError,
    is_instance_rle,
)
from yoao.contracts.task import normalize_task

from app.services.training_dataset_bridge import (
    TrainingDatasetError,
    assign_splits,
    attach_asset_sources,
    content_digest,
    contract_of,
    instance_rle_payload,
    instance_rle_semantic,
    instance_rle_text,
    native_labels,
    semantic_partitions,
    split_history,
)

MaterializationStrategy = Literal["reused_immutable", "cow_clone", "dedup_copy"]

LOCAL_VIEW_ROOT_ENV = "YOAO_TRAINING_LOCAL_VIEW_ROOT"
LOCAL_VIEW_SCHEMA = 1
_CLONE_NOFOLLOW = 0x0001
_FICLONE = 0x40049409
_SAFE_ID_RE = re.compile(r"^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$")
_SHA256_RE = re.compile(r"^[0-9a-f]{64}$")
_COW_UNSUPPORTED_ERRNOS = frozenset(
    {
        errno.ENOTSUP,
        errno.EOPNOTSUPP,
        errno.EXDEV,
        errno.EINVAL,
        errno.ENOSYS,
        errno.EBADF,
        errno.EPERM,
        getattr(errno, "ETXTBSY", errno.EPERM),
    }
)
_STORE_LOCKS_GUARD = threading.Lock()
_STORE_LOCKS: dict[str, threading.RLock] = {}
_DARWIN_LIBC: ctypes.CDLL | None = None


def _store_lock(root: Path) -> threading.RLock:
    key = str(root.resolve())
    with _STORE_LOCKS_GUARD:
        lock = _STORE_LOCKS.get(key)
        if lock is None:
            lock = threading.RLock()
            _STORE_LOCKS[key] = lock
        return lock


def _darwin_libc() -> ctypes.CDLL | None:
    global _DARWIN_LIBC
    if sys.platform != "darwin":
        return None
    if _DARWIN_LIBC is None:
        lib_name = ctypes.util.find_library("c")
        if not lib_name:
            return None
        libc = ctypes.CDLL(lib_name, use_errno=True)
        libc.clonefile.argtypes = [ctypes.c_char_p, ctypes.c_char_p, ctypes.c_uint32]
        libc.clonefile.restype = ctypes.c_int
        _DARWIN_LIBC = libc
    return _DARWIN_LIBC


class LocalViewError(TrainingDatasetError):
    """Base error for same-host frozen dataset view operations."""


class LocalViewTamperedError(LocalViewError):
    def __init__(self, message: str = "冻结只读视图内容校验失败"):
        super().__init__("local_view_tampered", message, status_code=409)


class LocalViewEscapeError(LocalViewError):
    def __init__(self, message: str = "冻结只读视图检测到越根或符号链接路径"):
        super().__init__("local_view_path_escape", message, status_code=403)


class LocalViewRevokedError(LocalViewError):
    def __init__(self, message: str = "冻结只读视图关联的目录授权已撤销"):
        super().__init__("root_grant_revoked", message, status_code=403)


class LocalViewPinnedError(LocalViewError):
    def __init__(self, message: str = "冻结只读视图正被活动训练或恢复任务引用"):
        super().__init__("local_view_pinned", message, status_code=409)


def _validate_identifier(value: str, label: str) -> str:
    if not isinstance(value, str) or _SAFE_ID_RE.fullmatch(value) is None:
        raise LocalViewEscapeError(f"非法标识符 {label}: {value!r}")
    return value


def _validate_sha256(value: str) -> str:
    if not isinstance(value, str) or _SHA256_RE.fullmatch(value) is None:
        raise LocalViewTamperedError(f"非法 SHA-256 摘要: {value!r}")
    return value


def _validate_relative_path(
    raw: str, *, expected_root: str | None = None
) -> PurePosixPath:
    if (
        not isinstance(raw, str)
        or not raw
        or len(raw) > 512
        or "\\" in raw
        or "\x00" in raw
    ):
        raise LocalViewEscapeError(f"非法相对路径: {raw!r}")
    rel = PurePosixPath(raw)
    if (
        rel.is_absolute()
        or rel.as_posix() != raw
        or ".." in rel.parts
        or "." in rel.parts
    ):
        raise LocalViewEscapeError(f"非法相对路径: {raw!r}")
    if expected_root is not None and (
        len(rel.parts) < 2 or rel.parts[0] != expected_root
    ):
        raise LocalViewEscapeError(f"路径必须位于 {expected_root}/ 下: {raw!r}")
    return rel


def _sha256_file(path: Path) -> str:
    digest = hashlib.sha256()
    with path.open("rb") as source:
        for chunk in iter(lambda: source.read(1024 * 1024), b""):
            digest.update(chunk)
    return digest.hexdigest()


def _sync_dir(path: Path) -> None:
    if os.name == "nt":
        try:
            import yoao_native

            yoao_native.fsync_path(str(path))
        except Exception:
            pass
        return
    fd = os.open(path, os.O_RDONLY | getattr(os, "O_DIRECTORY", 0))
    try:
        os.fsync(fd)
    finally:
        os.close(fd)


def _atomic_write_json(
    path: Path, payload: Mapping[str, Any], *, mode: int = 0o600
) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    tmp = path.with_name(f".{path.name}.{os.getpid()}.{uuid.uuid4().hex[:8]}.tmp")
    try:
        with tmp.open("w", encoding="utf-8") as target:
            json.dump(
                payload, target, ensure_ascii=False, sort_keys=True, allow_nan=False
            )
            target.flush()
            os.fsync(target.fileno())
        os.chmod(tmp, mode)
        os.replace(tmp, path)
        _sync_dir(path.parent)
    finally:
        tmp.unlink(missing_ok=True)


def _assert_no_symlink_components(path: Path, *, stop_at: Path | None = None) -> None:
    if stop_at is not None:
        if stop_at.is_symlink():
            raise LocalViewEscapeError(f"根目录不得为符号链接: {stop_at}")
        resolved_stop = stop_at.resolve()
        try:
            rel_parts = path.relative_to(stop_at).parts
        except ValueError:
            try:
                rel_parts = path.resolve().relative_to(resolved_stop).parts
            except ValueError as exc:
                raise LocalViewEscapeError(f"路径越出受控根: {path}") from exc
        cursor = stop_at
        for part in rel_parts:
            if part in {".", ".."}:
                raise LocalViewEscapeError(f"路径包含非法段: {path}")
            cursor = cursor / part
            if cursor.is_symlink():
                raise LocalViewEscapeError(f"路径包含符号链接: {cursor}")
        if not cursor.resolve().is_relative_to(resolved_stop):
            raise LocalViewEscapeError(f"路径越出受控根: {path}")
        return
    if path.is_symlink():
        raise LocalViewEscapeError(f"文件不得为符号链接: {path}")


def _same_inode(a: os.stat_result, b: os.stat_result) -> bool:
    return a.st_dev == b.st_dev and a.st_ino == b.st_ino


def try_cow_clone(source: Path, destination: Path) -> bool:
    """Attempt an OS copy-on-write clone without following symlinks."""
    if source.is_symlink():
        raise LocalViewEscapeError(f"源文件不得为符号链接: {source}")
    if destination.exists() or destination.is_symlink():
        raise FileExistsError(f"目标路径已存在: {destination}")

    if sys.platform == "darwin":
        libc = _darwin_libc()
        if libc is None:
            return False
        rc = libc.clonefile(
            os.fsencode(source), os.fsencode(destination), _CLONE_NOFOLLOW
        )
        if rc == 0:
            return True
        err = ctypes.get_errno()
        if err == errno.ELOOP:
            raise LocalViewEscapeError(f"源文件为符号链接: {source}")
        if err in _COW_UNSUPPORTED_ERRNOS:
            return False
        raise OSError(err, os.strerror(err), str(source), None, str(destination))

    if sys.platform.startswith("linux"):
        import fcntl

        src_flags = os.O_RDONLY | getattr(os, "O_NOFOLLOW", 0)
        try:
            src_fd = os.open(source, src_flags)
        except OSError as exc:
            if exc.errno == errno.ELOOP:
                raise LocalViewEscapeError(f"源文件为符号链接: {source}") from exc
            raise
        dst_fd: int | None = None
        try:
            dst_fd = os.open(destination, os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o600)
            fcntl.ioctl(dst_fd, _FICLONE, src_fd)
            return True
        except OSError as exc:
            if dst_fd is not None:
                os.close(dst_fd)
                dst_fd = None
            destination.unlink(missing_ok=True)
            if exc.errno in _COW_UNSUPPORTED_ERRNOS:
                return False
            raise
        finally:
            os.close(src_fd)
            if dst_fd is not None:
                os.close(dst_fd)

    return False


@dataclass(frozen=True)
class BlobMaterialization:
    sha256: str
    size_bytes: int
    blob_path: Path
    strategy: MaterializationStrategy
    allocated_bytes: int


@dataclass(frozen=True)
class LocalViewMetrics:
    strategy_counts: dict[str, int]
    per_sample_strategy: dict[str, str]
    total_logical_bytes: int
    allocated_bytes: int
    reused_bytes: int
    cow_cloned_bytes: int
    copied_bytes: int
    zip_builds: int = 0

    def to_dict(self) -> dict[str, Any]:
        return {
            "strategy_counts": dict(self.strategy_counts),
            "per_sample_strategy": dict(self.per_sample_strategy),
            "total_logical_bytes": self.total_logical_bytes,
            "allocated_bytes": self.allocated_bytes,
            "reused_bytes": self.reused_bytes,
            "cow_cloned_bytes": self.cow_cloned_bytes,
            "copied_bytes": self.copied_bytes,
            "zip_builds": self.zip_builds,
        }


@dataclass(frozen=True)
class LocalViewMaterializationResult:
    project_id: str
    version_id: str
    view_path: Path
    descriptor_path: Path
    manifest: dict[str, Any]
    metrics: LocalViewMetrics
    root_grants: list[dict[str, Any]] = field(default_factory=list)

    def to_dict(self) -> dict[str, Any]:
        return {
            "schema": LOCAL_VIEW_SCHEMA,
            "project_id": self.project_id,
            "version_id": self.version_id,
            "view_path": str(self.view_path),
            "descriptor_path": str(self.descriptor_path),
            "content_digest": self.manifest["content_digest"],
            "source_digest": self.manifest["source_digest"],
            "root_grants": list(self.root_grants),
            "metrics": self.metrics.to_dict(),
        }


@dataclass(frozen=True)
class ViewPin:
    pin_id: str
    project_id: str
    version_id: str
    holder_id: str
    blob_sha256s: tuple[str, ...]
    acquired_at: float
    expires_at: float

    def to_dict(self) -> dict[str, Any]:
        return {
            "schema": LOCAL_VIEW_SCHEMA,
            "pin_id": self.pin_id,
            "project_id": self.project_id,
            "version_id": self.version_id,
            "holder_id": self.holder_id,
            "blob_sha256s": list(self.blob_sha256s),
            "acquired_at": self.acquired_at,
            "expires_at": self.expires_at,
        }


@dataclass(frozen=True)
class GarbageCollectionReport:
    deleted_blobs: tuple[str, ...]
    retained_blobs: tuple[str, ...]
    expired_pins_removed: int
    active_pins: int
    freed_bytes: int

    def to_dict(self) -> dict[str, Any]:
        return {
            "deleted_blobs": list(self.deleted_blobs),
            "retained_blobs": list(self.retained_blobs),
            "expired_pins_removed": self.expired_pins_removed,
            "active_pins": self.active_pins,
            "freed_bytes": self.freed_bytes,
        }


CowCloneFn = Callable[[Path, Path], bool]
RootRevocationCheck = Callable[[str, int | None], bool]


def _make_tree_writable(root: Path) -> None:
    if not root.exists():
        return
    for dirpath, dirnames, filenames in os.walk(root, followlinks=False):
        dp = Path(dirpath)
        try:
            os.chmod(dp, 0o700)
        except OSError:
            pass
        for fname in filenames:
            fp = dp / fname
            if not fp.is_symlink():
                try:
                    os.chmod(fp, 0o600)
                except OSError:
                    pass
        for dname in dirnames:
            sub = dp / dname
            if not sub.is_symlink():
                try:
                    os.chmod(sub, 0o700)
                except OSError:
                    pass


def _seal_readonly(path: Path) -> None:
    if path.is_symlink():
        raise LocalViewEscapeError(f"只读视图不得包含符号链接: {path}")
    os.chmod(path, 0o444)


class LocalFrozenViewStore:
    """Content-addressed immutable blob store and read-only frozen dataset views."""

    def __init__(
        self,
        root: Path | str,
        *,
        allow_cow: bool = True,
        cow_cloner: CowCloneFn | None = None,
    ) -> None:
        self.root = Path(root)
        if self.root.is_symlink():
            raise LocalViewEscapeError(f"存储根目录不得为符号链接: {self.root}")
        self.root.mkdir(parents=True, exist_ok=True, mode=0o700)
        self.allow_cow = allow_cow
        self._cow_cloner = cow_cloner or try_cow_clone
        for sub in ("blobs", "views", "pins"):
            sub_dir = self.root / sub
            if sub_dir.is_symlink():
                raise LocalViewEscapeError(f"存储子目录不得为符号链接: {sub_dir}")
            sub_dir.mkdir(parents=True, exist_ok=True, mode=0o700)

    @property
    def blobs_dir(self) -> Path:
        return self.root / "blobs"

    @property
    def views_dir(self) -> Path:
        return self.root / "views"

    @property
    def pins_dir(self) -> Path:
        return self.root / "pins"

    @property
    def revoked_roots_path(self) -> Path:
        return self.root / "revoked_roots.json"

    def blob_path(self, sha256: str) -> Path:
        digest = _validate_sha256(sha256)
        return self.blobs_dir / digest[:2] / digest

    def view_dir(self, project_id: str, version_id: str) -> Path:
        pid = _validate_identifier(project_id, "project_id")
        vid = _validate_identifier(version_id, "version_id")
        return self.views_dir / pid / vid

    def revoke_root(self, root_handle: str, *, revision: int | None = None) -> None:
        handle = _validate_identifier(root_handle, "root_handle")
        with _store_lock(self.root):
            data = self._load_revoked_roots()
            existing = data.setdefault(
                handle, {"revoked_all": False, "revoked_revisions": []}
            )
            if revision is None:
                existing["revoked_all"] = True
            else:
                revs = set(existing.get("revoked_revisions") or [])
                revs.add(int(revision))
                existing["revoked_revisions"] = sorted(revs)
            _atomic_write_json(
                self.revoked_roots_path,
                {"schema": LOCAL_VIEW_SCHEMA, "roots": data},
                mode=0o600,
            )

    def _load_revoked_roots(self) -> dict[str, dict[str, Any]]:
        if not self.revoked_roots_path.exists():
            return {}
        if self.revoked_roots_path.is_symlink():
            raise LocalViewEscapeError("撤权清单不得为符号链接")
        raw = json.loads(self.revoked_roots_path.read_text(encoding="utf-8"))
        if not isinstance(raw, dict) or not isinstance(raw.get("roots"), dict):
            raise LocalViewTamperedError("撤权清单格式无效")
        return dict(raw["roots"])

    def is_root_revoked(
        self,
        root_handle: str,
        revision: int | None = None,
        *,
        external_check: RootRevocationCheck | None = None,
    ) -> bool:
        if external_check is not None and external_check(root_handle, revision):
            return True
        entry = self._load_revoked_roots().get(root_handle)
        if not isinstance(entry, dict):
            return False
        if entry.get("revoked_all"):
            return True
        if revision is not None and int(revision) in set(
            entry.get("revoked_revisions") or []
        ):
            return True
        return False

    def _check_root_grants(
        self,
        root_grants: Sequence[Mapping[str, Any]],
        *,
        external_check: RootRevocationCheck | None = None,
    ) -> None:
        for grant in root_grants:
            handle = grant.get("root_handle") or grant.get("location_id")
            if not handle:
                continue
            revision = grant.get("root_revision")
            if self.is_root_revoked(
                str(handle), revision, external_check=external_check
            ):
                raise LocalViewRevokedError(f"目录授权已撤销: {handle}")

    def ingest_blob(
        self,
        source_path: Path,
        *,
        expected_sha256: str,
        expected_size: int,
        source_root: Path | None = None,
    ) -> BlobMaterialization:
        """Materialize one immutable content-addressed blob. Never hard-links a mutable source."""
        digest = _validate_sha256(expected_sha256)
        if type(expected_size) is not int or expected_size <= 0:
            raise LocalViewTamperedError("非法文件大小")

        _assert_no_symlink_components(source_path, stop_at=source_root)
        if not source_path.is_file():
            raise LocalViewTamperedError(f"源文件不存在或不是常规文件: {source_path}")
        source_stat = os.lstat(source_path)
        if not stat.S_ISREG(source_stat.st_mode):
            raise LocalViewEscapeError(f"源文件不是常规文件: {source_path}")

        bucket = self.blobs_dir / digest[:2]
        if bucket.is_symlink():
            raise LocalViewEscapeError(f"内容桶不得为符号链接: {bucket}")
        bucket.mkdir(parents=True, exist_ok=True, mode=0o700)
        blob = bucket / digest
        meta_path = bucket / f"{digest}.meta.json"

        with _store_lock(self.root):
            if blob.is_symlink() or meta_path.is_symlink():
                raise LocalViewEscapeError(f"不可变内容对象不得为符号链接: {blob}")
            if blob.exists():
                blob_stat = os.lstat(blob)
                if not stat.S_ISREG(blob_stat.st_mode):
                    raise LocalViewTamperedError(f"内容对象不是常规文件: {blob}")
                if _same_inode(blob_stat, source_stat):
                    raise LocalViewTamperedError(
                        "禁止使用指向可变原图的硬链接作为冻结内容"
                    )
                if blob_stat.st_size != expected_size or _sha256_file(blob) != digest:
                    raise LocalViewTamperedError(
                        f"已冻结内容对象摘要校验失败: {digest}"
                    )
                return BlobMaterialization(
                    sha256=digest,
                    size_bytes=expected_size,
                    blob_path=blob,
                    strategy="reused_immutable",
                    allocated_bytes=0,
                )

            staging = bucket / f".stage-{digest}-{os.getpid()}-{uuid.uuid4().hex[:8]}"
            try:
                strategy: MaterializationStrategy
                allocated_bytes: int
                cloned = False
                if self.allow_cow:
                    cloned = self._cow_cloner(source_path, staging)
                if cloned:
                    stage_stat = os.lstat(staging)
                    if _same_inode(stage_stat, source_stat):
                        raise LocalViewTamperedError(
                            "写时复制结果不得与可变原图共享 inode"
                        )
                    if (
                        stage_stat.st_size != expected_size
                        or _sha256_file(staging) != digest
                    ):
                        raise LocalViewTamperedError(
                            "源文件在写时复制期间已变化或摘要不匹配"
                        )
                    strategy = "cow_clone"
                    allocated_bytes = 0
                else:
                    hasher = hashlib.sha256()
                    copied = 0
                    with source_path.open("rb") as src, staging.open("wb") as dst:
                        for chunk in iter(lambda: src.read(1024 * 1024), b""):
                            copied += len(chunk)
                            if copied > expected_size:
                                raise LocalViewTamperedError("源文件大小超过冻结声明")
                            hasher.update(chunk)
                            dst.write(chunk)
                        dst.flush()
                        os.fsync(dst.fileno())
                    if copied != expected_size or hasher.hexdigest() != digest:
                        raise LocalViewTamperedError("源文件摘要或大小与冻结声明不一致")
                    stage_stat = os.lstat(staging)
                    if _same_inode(stage_stat, source_stat):
                        raise LocalViewTamperedError(
                            "去重复制结果不得与可变原图共享 inode"
                        )
                    strategy = "dedup_copy"
                    allocated_bytes = expected_size

                os.chmod(staging, 0o444)
                os.replace(staging, blob)
                _sync_dir(bucket)
                _atomic_write_json(
                    meta_path,
                    {
                        "schema": LOCAL_VIEW_SCHEMA,
                        "sha256": digest,
                        "size_bytes": expected_size,
                        "strategy": strategy,
                        "allocated_bytes": allocated_bytes,
                        "created_at": datetime.now(timezone.utc).isoformat(),
                    },
                    mode=0o444,
                )
                return BlobMaterialization(
                    sha256=digest,
                    size_bytes=expected_size,
                    blob_path=blob,
                    strategy=strategy,
                    allocated_bytes=allocated_bytes,
                )
            finally:
                if staging.exists() or staging.is_symlink():
                    try:
                        os.chmod(staging, 0o600)
                    except OSError:
                        pass
                    staging.unlink(missing_ok=True)

    def _place_immutable_blob_into_view(
        self, blob_path: Path, target_path: Path
    ) -> None:
        """Expose an already-immutable blob inside a version view without extra full copies."""
        target_path.parent.mkdir(parents=True, exist_ok=True, mode=0o700)
        if self.allow_cow and self._cow_cloner(blob_path, target_path):
            _seal_readonly(target_path)
            return
        try:
            os.link(blob_path, target_path)
        except OSError:
            shutil.copyfile(blob_path, target_path)
            _seal_readonly(target_path)

    def materialize_view(
        self,
        *,
        project_id: str,
        version_id: str,
        snapshot: Mapping[str, Any],
        media: Sequence[Mapping[str, Any]],
        manifest: Mapping[str, Any],
        labels_by_task: Mapping[str, str],
        root_grants: Sequence[Mapping[str, Any]] = (),
        source_root: Path | None = None,
        external_revocation_check: RootRevocationCheck | None = None,
        zip_builds: int = 0,
    ) -> LocalViewMaterializationResult:
        """Atomically materialize a verified read-only dataset view from immutable blobs."""
        pid = _validate_identifier(project_id, "project_id")
        vid = _validate_identifier(version_id, "version_id")
        self._check_root_grants(root_grants, external_check=external_revocation_check)

        media_by_task = {str(item["task_id"]): item for item in media}
        manifest_samples = list(manifest.get("samples") or [])
        if not manifest_samples:
            raise LocalViewTamperedError("冻结清单缺少样本")

        strategy_counts = {"reused_immutable": 0, "cow_clone": 0, "dedup_copy": 0}
        per_sample_strategy: dict[str, str] = {}
        total_logical_bytes = 0
        allocated_bytes = 0
        reused_bytes = 0
        cow_cloned_bytes = 0
        copied_bytes = 0

        blob_entries: list[tuple[Mapping[str, Any], BlobMaterialization]] = []
        for sample in manifest_samples:
            task_id = str(sample["task_id"])
            item = media_by_task.get(task_id)
            if item is None:
                raise LocalViewTamperedError(f"缺少已物化素材: {task_id}")
            source_path = Path(str(item["path"]))
            expected_sha = _validate_sha256(str(sample["sha256"]))
            expected_size = int(sample["size_bytes"])
            blob_res = self.ingest_blob(
                source_path,
                expected_sha256=expected_sha,
                expected_size=expected_size,
                source_root=source_root,
            )
            strategy_counts[blob_res.strategy] += 1
            per_sample_strategy[task_id] = blob_res.strategy
            total_logical_bytes += expected_size
            allocated_bytes += blob_res.allocated_bytes
            if blob_res.strategy == "reused_immutable":
                reused_bytes += expected_size
            elif blob_res.strategy == "cow_clone":
                cow_cloned_bytes += expected_size
            else:
                copied_bytes += expected_size
            blob_entries.append((sample, blob_res))

        self._check_root_grants(root_grants, external_check=external_revocation_check)

        project_views_dir = self.views_dir / pid
        if project_views_dir.is_symlink():
            raise LocalViewEscapeError(
                f"项目视图目录不得为符号链接: {project_views_dir}"
            )
        project_views_dir.mkdir(parents=True, exist_ok=True, mode=0o700)
        final_dir = project_views_dir / vid
        staging_dir = (
            project_views_dir / f".stage-{vid}-{os.getpid()}-{uuid.uuid4().hex[:8]}"
        )

        metrics = LocalViewMetrics(
            strategy_counts=strategy_counts,
            per_sample_strategy=per_sample_strategy,
            total_logical_bytes=total_logical_bytes,
            allocated_bytes=allocated_bytes,
            reused_bytes=reused_bytes,
            cow_cloned_bytes=cow_cloned_bytes,
            copied_bytes=copied_bytes,
            zip_builds=zip_builds,
        )

        classes = list(manifest.get("classes") or snapshot.get("classes") or [])
        data_yaml_text = (
            "train: images/train\nval: images/val\nnames: "
            + json.dumps(dict(enumerate(classes)), ensure_ascii=False)
            + "\n"
        )
        classes_json_text = json.dumps(classes, ensure_ascii=False)
        manifest_json_text = json.dumps(
            dict(manifest), ensure_ascii=False, sort_keys=True
        )

        view_files: dict[str, dict[str, Any]] = {}
        try:
            staging_dir.mkdir(parents=False, exist_ok=False, mode=0o700)
            for sample, blob_res in blob_entries:
                task_id = str(sample["task_id"])
                img_rel = _validate_relative_path(
                    str(sample["image_path"]), expected_root="images"
                )
                lbl_rel = _validate_relative_path(
                    str(sample["label_path"]), expected_root="labels"
                )
                img_target = staging_dir.joinpath(*img_rel.parts)
                self._place_immutable_blob_into_view(blob_res.blob_path, img_target)
                view_files[img_rel.as_posix()] = {
                    "kind": "image",
                    "task_id": task_id,
                    "split": str(sample["split"]),
                    "sha256": blob_res.sha256,
                    "size_bytes": blob_res.size_bytes,
                    "blob_sha256": blob_res.sha256,
                }

                if task_id not in labels_by_task:
                    raise LocalViewTamperedError(f"缺少样本标签内容: {task_id}")
                label_bytes = labels_by_task[task_id].encode("utf-8")
                expected_label_sha = _validate_sha256(str(sample["label_sha256"]))
                if hashlib.sha256(label_bytes).hexdigest() != expected_label_sha:
                    raise LocalViewTamperedError(f"样本标签摘要不匹配: {task_id}")
                lbl_target = staging_dir.joinpath(*lbl_rel.parts)
                lbl_target.parent.mkdir(parents=True, exist_ok=True, mode=0o700)
                lbl_target.write_bytes(label_bytes)
                _seal_readonly(lbl_target)
                view_files[lbl_rel.as_posix()] = {
                    "kind": "label",
                    "task_id": task_id,
                    "split": str(sample["split"]),
                    "sha256": expected_label_sha,
                    "size_bytes": len(label_bytes),
                }

            for filename, content in (
                ("data.yaml", data_yaml_text),
                ("classes.json", classes_json_text),
                ("manifest.json", manifest_json_text),
            ):
                raw_bytes = content.encode("utf-8")
                meta_target = staging_dir / filename
                meta_target.write_bytes(raw_bytes)
                _seal_readonly(meta_target)
                view_files[filename] = {
                    "kind": "metadata",
                    "sha256": hashlib.sha256(raw_bytes).hexdigest(),
                    "size_bytes": len(raw_bytes),
                }

            descriptor = {
                "schema": LOCAL_VIEW_SCHEMA,
                "project_id": pid,
                "version_id": vid,
                "source_digest": str(manifest["source_digest"]),
                "content_digest": str(manifest["content_digest"]),
                "validation_digest": manifest.get("validation_digest"),
                "root_grants": [dict(g) for g in root_grants],
                "blob_sha256s": sorted({b.sha256 for _, b in blob_entries}),
                "files": view_files,
                "metrics": metrics.to_dict(),
                "created_at": datetime.now(timezone.utc).isoformat(),
            }
            _atomic_write_json(staging_dir / "view.json", descriptor, mode=0o444)

            with _store_lock(self.root):
                if final_dir.exists() or final_dir.is_symlink():
                    if final_dir.is_symlink():
                        raise LocalViewEscapeError(
                            f"视图目录不得为符号链接: {final_dir}"
                        )
                    existing_desc = final_dir / "view.json"
                    if existing_desc.is_file():
                        recorded = json.loads(existing_desc.read_text(encoding="utf-8"))
                        if (
                            recorded.get("content_digest")
                            == descriptor["content_digest"]
                        ):
                            _make_tree_writable(staging_dir)
                            shutil.rmtree(staging_dir, ignore_errors=True)
                            return LocalViewMaterializationResult(
                                project_id=pid,
                                version_id=vid,
                                view_path=final_dir.resolve(),
                                descriptor_path=(final_dir / "view.json").resolve(),
                                manifest=dict(manifest),
                                metrics=metrics,
                                root_grants=[dict(g) for g in root_grants],
                            )
                    if self._active_pins_for_version(vid):
                        raise LocalViewPinnedError()
                    _make_tree_writable(final_dir)
                    shutil.rmtree(final_dir)
                os.replace(staging_dir, final_dir)
                _sync_dir(project_views_dir)
        except BaseException:
            _make_tree_writable(staging_dir)
            shutil.rmtree(staging_dir, ignore_errors=True)
            raise

        return LocalViewMaterializationResult(
            project_id=pid,
            version_id=vid,
            view_path=final_dir.resolve(),
            descriptor_path=(final_dir / "view.json").resolve(),
            manifest=dict(manifest),
            metrics=metrics,
            root_grants=[dict(g) for g in root_grants],
        )

    def acquire_pin(
        self,
        *,
        project_id: str,
        version_id: str,
        holder_id: str,
        lease_seconds: float = 3600.0,
        now: float | None = None,
    ) -> ViewPin:
        pid = _validate_identifier(project_id, "project_id")
        vid = _validate_identifier(version_id, "version_id")
        hid = _validate_identifier(holder_id, "holder_id")
        if lease_seconds <= 0:
            raise ValueError("lease_seconds must be positive")
        current = time.time() if now is None else float(now)
        with _store_lock(self.root):
            desc_path = self.view_dir(pid, vid) / "view.json"
            if not desc_path.is_file() or desc_path.is_symlink():
                raise LocalViewTamperedError(f"冻结视图不存在或已损坏: {vid}")
            desc = json.loads(desc_path.read_text(encoding="utf-8"))
            blobs = tuple(
                sorted(_validate_sha256(s) for s in desc.get("blob_sha256s") or [])
            )
            pin = ViewPin(
                pin_id=f"pin-{uuid.uuid4().hex}",
                project_id=pid,
                version_id=vid,
                holder_id=hid,
                blob_sha256s=blobs,
                acquired_at=current,
                expires_at=current + float(lease_seconds),
            )
            _atomic_write_json(
                self.pins_dir / f"{pin.pin_id}.json", pin.to_dict(), mode=0o600
            )
            return pin

    def renew_pin(
        self,
        pin_id: str,
        *,
        lease_seconds: float = 3600.0,
        now: float | None = None,
    ) -> ViewPin:
        pid = _validate_identifier(pin_id, "pin_id")
        if lease_seconds <= 0:
            raise ValueError("lease_seconds must be positive")
        current = time.time() if now is None else float(now)
        with _store_lock(self.root):
            pin_path = self.pins_dir / f"{pid}.json"
            if not pin_path.is_file() or pin_path.is_symlink():
                raise LocalViewTamperedError(f"租约不存在: {pid}")
            raw = json.loads(pin_path.read_text(encoding="utf-8"))
            pin = ViewPin(
                pin_id=pid,
                project_id=str(raw["project_id"]),
                version_id=str(raw["version_id"]),
                holder_id=str(raw["holder_id"]),
                blob_sha256s=tuple(raw.get("blob_sha256s") or ()),
                acquired_at=float(raw["acquired_at"]),
                expires_at=current + float(lease_seconds),
            )
            _atomic_write_json(pin_path, pin.to_dict(), mode=0o600)
            return pin

    def release_pin(self, pin_id: str) -> bool:
        pid = _validate_identifier(pin_id, "pin_id")
        with _store_lock(self.root):
            pin_path = self.pins_dir / f"{pid}.json"
            if pin_path.is_symlink():
                raise LocalViewEscapeError(f"租约文件不得为符号链接: {pin_path}")
            if not pin_path.exists():
                return False
            pin_path.unlink()
            _sync_dir(self.pins_dir)
            return True

    def _active_pins_for_version(
        self, version_id: str, *, now: float | None = None
    ) -> list[dict[str, Any]]:
        current = time.time() if now is None else float(now)
        active: list[dict[str, Any]] = []
        for pin_file in self.pins_dir.glob("*.json"):
            if pin_file.is_symlink():
                continue
            try:
                raw = json.loads(pin_file.read_text(encoding="utf-8"))
            except (OSError, ValueError):
                continue
            if (
                float(raw.get("expires_at", 0)) > current
                and raw.get("version_id") == version_id
            ):
                active.append(raw)
        return active

    def delete_view(
        self,
        project_id: str,
        version_id: str,
        *,
        now: float | None = None,
    ) -> bool:
        pid = _validate_identifier(project_id, "project_id")
        vid = _validate_identifier(version_id, "version_id")
        with _store_lock(self.root):
            if self._active_pins_for_version(vid, now=now):
                raise LocalViewPinnedError()
            target = self.view_dir(pid, vid)
            if target.is_symlink():
                raise LocalViewEscapeError(f"视图目录不得为符号链接: {target}")
            if not target.exists():
                return False
            _make_tree_writable(target)
            shutil.rmtree(target)
            _sync_dir(target.parent)
            return True

    def collect_garbage(self, *, now: float | None = None) -> GarbageCollectionReport:
        """Delete only unreferenced blobs; retain all blobs held by live views or active pins."""
        current = time.time() if now is None else float(now)
        with _store_lock(self.root):
            live_blobs: set[str] = set()
            expired_pins_removed = 0
            active_pins = 0

            for pin_file in sorted(self.pins_dir.glob("*.json")):
                if pin_file.is_symlink():
                    raise LocalViewEscapeError(f"租约文件不得为符号链接: {pin_file}")
                try:
                    raw = json.loads(pin_file.read_text(encoding="utf-8"))
                except (OSError, ValueError):
                    pin_file.unlink(missing_ok=True)
                    expired_pins_removed += 1
                    continue
                if float(raw.get("expires_at", 0)) <= current:
                    pin_file.unlink(missing_ok=True)
                    expired_pins_removed += 1
                else:
                    active_pins += 1
                    for sha in raw.get("blob_sha256s") or ():
                        if isinstance(sha, str) and _SHA256_RE.fullmatch(sha):
                            live_blobs.add(sha)

            for project_dir in sorted(self.views_dir.iterdir()):
                if project_dir.is_symlink() or not project_dir.is_dir():
                    continue
                for ver_dir in sorted(project_dir.iterdir()):
                    if ver_dir.is_symlink() or not ver_dir.is_dir():
                        continue
                    desc_path = ver_dir / "view.json"
                    if not desc_path.is_file() or desc_path.is_symlink():
                        continue
                    try:
                        desc = json.loads(desc_path.read_text(encoding="utf-8"))
                    except (OSError, ValueError):
                        continue
                    for sha in desc.get("blob_sha256s") or ():
                        if isinstance(sha, str) and _SHA256_RE.fullmatch(sha):
                            live_blobs.add(sha)

            deleted_blobs: list[str] = []
            retained_blobs: list[str] = []
            freed_bytes = 0
            for bucket in sorted(self.blobs_dir.iterdir()):
                if bucket.is_symlink() or not bucket.is_dir():
                    continue
                for entry in sorted(bucket.iterdir()):
                    if entry.is_symlink() or not entry.is_file():
                        continue
                    if entry.name.endswith(".meta.json") or entry.name.startswith(
                        ".stage-"
                    ):
                        continue
                    if not _SHA256_RE.fullmatch(entry.name):
                        continue
                    if entry.name in live_blobs:
                        retained_blobs.append(entry.name)
                        continue
                    freed_bytes += entry.stat().st_size
                    try:
                        os.chmod(entry, 0o600)
                    except OSError:
                        pass
                    entry.unlink(missing_ok=True)
                    meta_file = bucket / f"{entry.name}.meta.json"
                    if meta_file.exists() and not meta_file.is_symlink():
                        try:
                            os.chmod(meta_file, 0o600)
                        except OSError:
                            pass
                        meta_file.unlink(missing_ok=True)
                    deleted_blobs.append(entry.name)

            return GarbageCollectionReport(
                deleted_blobs=tuple(deleted_blobs),
                retained_blobs=tuple(retained_blobs),
                expired_pins_removed=expired_pins_removed,
                active_pins=active_pins,
                freed_bytes=freed_bytes,
            )


def _extract_root_grants(snapshot: Mapping[str, Any]) -> list[dict[str, Any]]:
    seen: set[tuple[str, int | None]] = set()
    grants: list[dict[str, Any]] = []
    for sample in snapshot.get("samples") or ():
        lineage = sample.get("source_lineage") if isinstance(sample, Mapping) else None
        maintenance = (
            sample.get("source_maintenance") if isinstance(sample, Mapping) else None
        )
        if isinstance(lineage, Mapping) and lineage.get("location_id"):
            handle = str(lineage["location_id"])
            rev = lineage.get("location_config_revision")
            key = (handle, int(rev) if rev is not None else None)
            if key not in seen:
                seen.add(key)
                grants.append({"root_handle": handle, "root_revision": key[1]})
        elif isinstance(maintenance, Mapping) and maintenance.get("location_id"):
            handle = str(maintenance["location_id"])
            rev = maintenance.get("revision")
            key = (handle, int(rev) if rev is not None else None)
            if key not in seen:
                seen.add(key)
                grants.append({"root_handle": handle, "root_revision": key[1]})
    return grants


def build_local_frozen_view(
    store: LocalFrozenViewStore,
    *,
    project_id: str,
    version_id: str,
    snapshot: Mapping[str, Any],
    media: Sequence[Mapping[str, Any]],
    parent_manifest: Mapping[str, Any] | None = None,
    root_grants: Sequence[Mapping[str, Any]] | None = None,
    source_root: Path | None = None,
    external_revocation_check: RootRevocationCheck | None = None,
) -> LocalViewMaterializationResult:
    """Build a frozen manifest and same-host read-only view with 0 ZIP builds."""
    classes = list(snapshot["classes"])
    by_task = {sample["task_id"]: sample for sample in snapshot["samples"]}
    if len(media) != len(by_task) or {m["task_id"] for m in media} != set(by_task):
        raise TrainingDatasetError("incomplete_media", "冻结的素材尚未完整物化")
    contract = contract_of(snapshot)
    rle_mode = is_instance_rle(contract)
    if rle_mode:
        if parent_manifest is not None and contract_of(parent_manifest) != contract:
            raise TrainingDatasetError(
                "data_contract_mismatch",
                "切换桥接必须独立核验历史分区，不能重随机划分祖先",
            )
        samples = []
        labels_by_task: dict[str, str] = {}
        for item in media:
            source = by_task[item["task_id"]]
            payload_path = item.get("mask_path")
            try:
                payload = (
                    json.loads(Path(payload_path).read_text(encoding="utf-8"))
                    if payload_path
                    else instance_rle_payload(
                        source, classes, item["width"], item["height"]
                    )
                )
            except DatasetContractError as exc:
                raise TrainingDatasetError(exc.code, str(exc)) from exc
            text = instance_rle_text(payload)
            encoded = text.encode("utf-8")
            if len(encoded) > INSTANCE_RLE_LIMITS["max_sample_label_bytes"]:
                raise TrainingDatasetError(
                    "mask_label_limit", "单样本含来源信息的掩码标签超过 32 MiB"
                )
            instances = [
                {k: v for k, v in inst.items() if k != "rle"}
                for inst in payload["instances"]
            ]
            labels_by_task[item["task_id"]] = text
            samples.append(
                {
                    **item,
                    "scene_id": source.get("scene_id"),
                    "labels": instance_rle_semantic(instances),
                    "label_bytes": len(encoded),
                    "label_sha256": hashlib.sha256(encoded).hexdigest(),
                    "instances": instances,
                }
            )
        if (
            sum(item["size_bytes"] + item["label_bytes"] for item in samples)
            > INSTANCE_RLE_LIMITS["max_dataset_bytes"]
        ):
            raise TrainingDatasetError(
                "dataset_size_limit", "原图与掩码训练对象总量超过 20 GiB"
            )
        splits = assign_splits(
            samples,
            seed=snapshot["seed"],
            validation_fraction=snapshot["validation_fraction"],
            parent_manifest=parent_manifest,
        )
        history = split_history(
            {
                "split_history": split_history(parent_manifest),
                "samples": [
                    {**item, "split": splits[item["task_id"]]} for item in samples
                ],
            }
        )
        if snapshot.get("deduplicate"):
            representatives = {}
            for item in sorted(samples, key=lambda s: s["task_id"]):
                representatives.setdefault(item["sha256"], item)
            samples = list(representatives.values())
        members = []
        for item in sorted(samples, key=lambda s: s["task_id"]):
            task_id, split = item["task_id"], splits[item["task_id"]]
            members.append(
                {
                    "task_id": task_id,
                    "scene_id": item.get("scene_id"),
                    "sha256": item["sha256"],
                    "split": split,
                    "image_path": f"images/{split}/{task_id}{item['extension']}",
                    "label_path": f"labels/{split}/{task_id}.json",
                    "label_sha256": item["label_sha256"],
                    "semantic_label_sha256": item["labels"],
                    "width": item["width"],
                    "height": item["height"],
                    "size_bytes": item["size_bytes"],
                    "instances": item["instances"],
                }
            )
        manifest = {
            **contract,
            "classes": classes,
            "source_digest": content_digest(snapshot),
            "annotation_scope": snapshot["annotation_scope"],
            "source": snapshot["source"],
            "samples": members,
            "split_history": history,
            "mask_limits": dict(INSTANCE_RLE_LIMITS),
            "summary": {
                "samples": len(members),
                "train": sum(item["split"] == "train" for item in members),
                "val": sum(item["split"] == "val" for item in members),
                "negatives": sum(not item["instances"] for item in members),
                "objects": sum(len(item["instances"]) for item in members),
                "classes": len(classes),
            },
        }
        attach_asset_sources(dict(snapshot), manifest)
        manifest["semantic_partitions"] = semantic_partitions(manifest)
        manifest["validation_digest"] = content_digest(
            {
                "classes": classes,
                "data_contract": contract,
                "samples": [item for item in members if item["split"] == "val"],
            }
        )
        manifest["content_digest"] = content_digest(manifest)
    else:
        segmentation = normalize_task(contract["task"]) == SEGMENTATION
        if parent_manifest is not None and normalize_task(
            contract_of(parent_manifest)["task"]
        ) != normalize_task(contract["task"]):
            raise TrainingDatasetError(
                "task_mismatch", "父数据版本与当前训练任务或几何身份不同"
            )
        samples = []
        labels_by_task = {}
        for item in media:
            sample = by_task[item["task_id"]]
            labels, instances = native_labels(sample["annotations"], classes, contract)
            labels_by_task[item["task_id"]] = labels
            samples.append(
                {
                    **item,
                    "scene_id": sample.get("scene_id"),
                    "labels": labels,
                    **({"instances": instances} if segmentation else {}),
                }
            )
        splits = assign_splits(
            samples,
            seed=snapshot["seed"],
            validation_fraction=snapshot["validation_fraction"],
            parent_manifest=parent_manifest,
        )
        history = split_history(
            {
                "split_history": split_history(parent_manifest),
                "samples": [{**s, "split": splits[s["task_id"]]} for s in samples],
            }
        )
        if snapshot.get("deduplicate"):
            representatives = {}
            for s in sorted(samples, key=lambda x: x["task_id"]):
                representatives.setdefault(s["sha256"], s)
            samples = list(representatives.values())
        manifest_samples = []
        for s in sorted(samples, key=lambda x: x["task_id"]):
            task_id = s["task_id"]
            split = splits[task_id]
            manifest_samples.append(
                {
                    "task_id": task_id,
                    "scene_id": s.get("scene_id"),
                    "sha256": s["sha256"],
                    "split": split,
                    "image_path": f"images/{split}/{task_id}{s['extension']}",
                    "label_path": f"labels/{split}/{task_id}.txt",
                    "label_sha256": hashlib.sha256(
                        s["labels"].encode("utf-8")
                    ).hexdigest(),
                    "width": s["width"],
                    "height": s["height"],
                    "size_bytes": s["size_bytes"],
                    **({"instances": s["instances"]} if segmentation else {}),
                }
            )
        manifest = {
            "schema": 1,
            "format": "ultralytics-detection",
            "classes": classes,
            "source_digest": content_digest(snapshot),
            "samples": manifest_samples,
            "split_history": history,
            "summary": {
                "samples": len(samples),
                "train": sum(s["split"] == "train" for s in manifest_samples),
                "val": sum(s["split"] == "val" for s in manifest_samples),
                "negatives": sum(not s["labels"] for s in samples),
            },
        }
        if contract["schema"] == 3:
            manifest.update(contract)
            manifest["annotation_scope"] = snapshot["annotation_scope"]
            manifest["source"] = snapshot["source"]
            manifest["summary"]["objects"] = sum(
                len(s["labels"].splitlines()) for s in samples
            )
            manifest["summary"]["classes"] = len(classes)
        elif segmentation:
            manifest.update(**contract, format="ultralytics-segmentation")
        attach_asset_sources(dict(snapshot), manifest)
        manifest["split_history"] = split_history(manifest)
        manifest["semantic_partitions"] = semantic_partitions(manifest)
        manifest["validation_digest"] = content_digest(
            {
                "classes": classes,
                "samples": [s for s in manifest_samples if s["split"] == "val"],
                **(
                    {"data_contract": contract}
                    if segmentation or contract["schema"] == 3
                    else {}
                ),
            }
        )
        manifest["content_digest"] = content_digest(manifest)

    effective_grants = (
        list(root_grants) if root_grants is not None else _extract_root_grants(snapshot)
    )
    return store.materialize_view(
        project_id=project_id,
        version_id=version_id,
        snapshot=snapshot,
        media=media,
        manifest=manifest,
        labels_by_task=labels_by_task,
        root_grants=effective_grants,
        source_root=source_root,
        external_revocation_check=external_revocation_check,
        zip_builds=0,
    )


def labels_from_snapshot_and_media(
    snapshot: Mapping[str, Any],
    media: Sequence[Mapping[str, Any]],
) -> dict[str, str]:
    classes = list(snapshot["classes"])
    by_task = {sample["task_id"]: sample for sample in snapshot["samples"]}
    contract = contract_of(snapshot)
    result: dict[str, str] = {}
    if is_instance_rle(contract):
        for item in media:
            task_id = str(item["task_id"])
            mask_path = item.get("mask_path")
            if mask_path:
                payload = json.loads(Path(mask_path).read_text(encoding="utf-8"))
            else:
                payload = instance_rle_payload(
                    by_task[task_id], classes, item["width"], item["height"]
                )
            result[task_id] = instance_rle_text(payload)
    else:
        for item in media:
            task_id = str(item["task_id"])
            labels, _ = native_labels(
                by_task[task_id]["annotations"], classes, contract
            )
            result[task_id] = labels
    return result


def configured_store() -> LocalFrozenViewStore | None:
    raw = (os.environ.get(LOCAL_VIEW_ROOT_ENV) or "").strip()
    if not raw:
        return None
    return LocalFrozenViewStore(Path(raw))
