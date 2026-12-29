"""Project-isolated incremental frozen-dataset cache with strict ownership, digest, and member verification."""

from __future__ import annotations

from collections.abc import Callable, Mapping
from dataclasses import dataclass
import hashlib
import json
import os
from pathlib import Path, PurePosixPath
import re
import shutil
import threading
from typing import Any
import uuid

from yoao.contracts.training.input_membership import (
    contract_for as input_contract_for,
    declared_contract,
)
from yoao.contracts.training.observability import InputMismatchError

from .files import (
    atomic_json,
    digest_file,
    extract_dataset_archive,
    immutable_copy,
    sync_directory,
)

_SAFE_ID_RE = re.compile(r"^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$")
_SHA256_RE = re.compile(r"^[0-9a-f]{64}$")
_BLOB_LOCKS_GUARD = threading.Lock()
_BLOB_LOCKS: dict[str, threading.Lock] = {}


def _blob_lock(blob_path: Path) -> threading.Lock:
    key = str(blob_path.resolve())
    with _BLOB_LOCKS_GUARD:
        lock = _BLOB_LOCKS.get(key)
        if lock is None:
            lock = threading.Lock()
            _BLOB_LOCKS[key] = lock
        return lock


DownloadFn = Callable[[str, Path, str, int, int | None], int | None]


@dataclass
class DatasetSyncStats:
    mode: str = "manifest"
    cache_hits: int = 0
    cache_misses: int = 0
    evicted_corrupt: int = 0
    bytes_downloaded: int = 0
    bytes_reused_from_cache: int = 0
    verified_members: int = 0

    def to_dict(self) -> dict[str, Any]:
        return {
            "mode": self.mode,
            "cache_hits": self.cache_hits,
            "cache_misses": self.cache_misses,
            "evicted_corrupt": self.evicted_corrupt,
            "bytes_downloaded": self.bytes_downloaded,
            "bytes_reused_from_cache": self.bytes_reused_from_cache,
            "verified_members": self.verified_members,
        }


def _canonical_digest(value: Any) -> str:
    return hashlib.sha256(
        json.dumps(
            value,
            ensure_ascii=False,
            sort_keys=True,
            separators=(",", ":"),
            allow_nan=False,
        ).encode("utf-8")
    ).hexdigest()


def _validate_safe_rel_path(
    raw: str, *, expected_root: str | None = None
) -> PurePosixPath:
    if (
        not isinstance(raw, str)
        or not raw
        or len(raw) > 512
        or "\\" in raw
        or "\x00" in raw
    ):
        raise InputMismatchError(f"Unsafe relative dataset path: {raw!r}")
    rel = PurePosixPath(raw)
    if (
        rel.is_absolute()
        or rel.as_posix() != raw
        or ".." in rel.parts
        or "." in rel.parts
    ):
        raise InputMismatchError(f"Unsafe relative dataset path: {raw!r}")
    if expected_root is not None and (
        len(rel.parts) < 2 or rel.parts[0] != expected_root
    ):
        raise InputMismatchError(
            f"Dataset member path {raw!r} must live under {expected_root}/"
        )
    return rel


def normalize_ownership(
    assignment: Mapping[str, Any],
    config: Mapping[str, Any],
) -> dict[str, str]:
    raw_own = assignment.get("dataset_ownership")
    if not isinstance(raw_own, Mapping):
        sync = assignment.get("dataset_sync")
        if isinstance(sync, Mapping) and isinstance(sync.get("ownership"), Mapping):
            raw_own = sync["ownership"]
    tenant_id = "default"
    project_id = ""
    dataset_id = str(config.get("dataset_id") or "")
    snapshot_digest = str(
        config.get("dataset_snapshot_digest") or config.get("dataset_digest") or ""
    )
    manifest_digest = str(config.get("dataset_digest") or "")
    package_sha256 = str(config.get("dataset_sha256") or "")

    if isinstance(raw_own, Mapping):
        if raw_own.get("tenant_id"):
            tenant_id = str(raw_own["tenant_id"]).strip()
        if raw_own.get("project_id"):
            project_id = str(raw_own["project_id"]).strip()
        if raw_own.get("dataset_id"):
            own_ds = str(raw_own["dataset_id"]).strip()
            if dataset_id and own_ds != dataset_id:
                raise InputMismatchError(
                    "Dataset ownership dataset_id differs from frozen configuration"
                )
            dataset_id = own_ds
        if raw_own.get("snapshot_digest"):
            snapshot_digest = str(raw_own["snapshot_digest"]).strip()
        if raw_own.get("manifest_digest"):
            own_md = str(raw_own["manifest_digest"]).strip()
            if manifest_digest and own_md and own_md != manifest_digest:
                raise InputMismatchError(
                    "Dataset ownership manifest_digest differs from frozen configuration"
                )
            manifest_digest = own_md or manifest_digest
        if raw_own.get("package_sha256"):
            own_pkg = str(raw_own["package_sha256"]).strip()
            if package_sha256 and own_pkg and own_pkg != package_sha256:
                raise InputMismatchError(
                    "Dataset ownership package_sha256 differs from frozen configuration"
                )
            package_sha256 = own_pkg or package_sha256

    if not project_id:
        init_cfg = config.get("initialization")
        if isinstance(init_cfg, Mapping) and init_cfg.get("project_id"):
            project_id = str(init_cfg["project_id"]).strip()
    if not project_id:
        project_id = f"unscoped-{dataset_id or 'unknown'}"

    for label, val in (("tenant_id", tenant_id), ("project_id", project_id)):
        if not _SAFE_ID_RE.fullmatch(val):
            raise InputMismatchError(f"Invalid dataset {label} identifier: {val!r}")
    return {
        "tenant_id": tenant_id,
        "project_id": project_id,
        "dataset_id": dataset_id,
        "snapshot_digest": snapshot_digest,
        "manifest_digest": manifest_digest,
        "package_sha256": package_sha256,
    }


def _project_cache_dir(cache_root: Path, ownership: Mapping[str, str]) -> Path:
    tenant_slug = ownership["tenant_id"]
    project_slug = ownership["project_id"]
    if not _SAFE_ID_RE.fullmatch(tenant_slug) or not _SAFE_ID_RE.fullmatch(
        project_slug
    ):
        raise InputMismatchError("Unsafe cache ownership namespace")
    target = cache_root / "tenants" / tenant_slug / "projects" / project_slug
    target.mkdir(parents=True, exist_ok=True, mode=0o700)
    if target.is_symlink():
        raise InputMismatchError("Refusing symlinked dataset cache directory")
    return target


def _verify_cached_blob(
    blob_path: Path,
    owner_path: Path,
    *,
    ownership: Mapping[str, str],
    expected_sha: str,
    expected_size: int | None,
    stats: DatasetSyncStats,
) -> bool:
    if blob_path.is_symlink() or owner_path.is_symlink():
        raise InputMismatchError("Refusing symlinked file in remote dataset cache")
    if not blob_path.exists() and not owner_path.exists():
        return False
    if not blob_path.is_file() or not owner_path.is_file():
        blob_path.unlink(missing_ok=True)
        owner_path.unlink(missing_ok=True)
        stats.evicted_corrupt += 1
        return False
    try:
        meta = json.loads(owner_path.read_text(encoding="utf-8"))
    except (OSError, ValueError):
        blob_path.unlink(missing_ok=True)
        owner_path.unlink(missing_ok=True)
        stats.evicted_corrupt += 1
        return False
    if not isinstance(meta, dict):
        blob_path.unlink(missing_ok=True)
        owner_path.unlink(missing_ok=True)
        stats.evicted_corrupt += 1
        return False
    if (
        meta.get("tenant_id") != ownership["tenant_id"]
        or meta.get("project_id") != ownership["project_id"]
    ):
        raise InputMismatchError(
            "Remote dataset cache ownership mismatch: cached member belongs to another tenant or project"
        )
    actual_size = blob_path.stat().st_size
    if (
        meta.get("sha256") != expected_sha
        or (expected_size is not None and meta.get("size_bytes") != expected_size)
        or (expected_size is not None and actual_size != expected_size)
        or actual_size <= 0
        or digest_file(blob_path) != expected_sha
    ):
        blob_path.unlink(missing_ok=True)
        owner_path.unlink(missing_ok=True)
        stats.evicted_corrupt += 1
        return False

    freezes = list(meta.get("authorized_freezes") or [])
    freeze_entry = {
        "dataset_id": ownership.get("dataset_id", ""),
        "snapshot_digest": ownership.get("snapshot_digest", ""),
        "manifest_digest": ownership.get("manifest_digest", ""),
    }
    if freeze_entry not in freezes:
        freezes.append(freeze_entry)
        meta["authorized_freezes"] = freezes[-32:]
        atomic_json(owner_path, meta)
    return True


def _ensure_cached_member_blob(
    project_dir: Path,
    *,
    ownership: Mapping[str, str],
    url: str,
    expected_sha: str,
    expected_size: int | None,
    max_bytes: int,
    downloader: DownloadFn,
    stats: DatasetSyncStats,
) -> Path:
    if not _SHA256_RE.fullmatch(expected_sha):
        raise InputMismatchError(f"Invalid member SHA-256 digest: {expected_sha!r}")
    bucket_dir = project_dir / "blobs" / expected_sha[:2]
    bucket_dir.mkdir(parents=True, exist_ok=True, mode=0o700)
    if bucket_dir.is_symlink():
        raise InputMismatchError("Refusing symlinked blob cache bucket")
    blob_path = bucket_dir / expected_sha
    owner_path = bucket_dir / f"{expected_sha}.owner.json"

    with _blob_lock(blob_path):
        if _verify_cached_blob(
            blob_path,
            owner_path,
            ownership=ownership,
            expected_sha=expected_sha,
            expected_size=expected_size,
            stats=stats,
        ):
            stats.cache_hits += 1
            stats.bytes_reused_from_cache += blob_path.stat().st_size
            return blob_path

        stats.cache_misses += 1
        staging = (
            bucket_dir
            / f".stage-{expected_sha}-{os.getpid()}-{threading.get_ident()}-{uuid.uuid4().hex[:8]}"
        )
        try:
            transferred = downloader(
                url, staging, expected_sha, max_bytes, expected_size
            )
            if (
                not staging.is_file()
                or staging.is_symlink()
                or (
                    expected_size is not None
                    and staging.stat().st_size != expected_size
                )
                or digest_file(staging) != expected_sha
            ):
                raise InputMismatchError(
                    "Downloaded dataset member failed post-transfer digest or size check"
                )
            final_size = staging.stat().st_size
            if isinstance(transferred, int) and transferred >= 0:
                stats.bytes_downloaded += transferred
            else:
                stats.bytes_downloaded += final_size
            os.replace(staging, blob_path)
            sync_directory(bucket_dir)
            atomic_json(
                owner_path,
                {
                    "schema": 1,
                    "tenant_id": ownership["tenant_id"],
                    "project_id": ownership["project_id"],
                    "sha256": expected_sha,
                    "size_bytes": final_size,
                    "authorized_freezes": [
                        {
                            "dataset_id": ownership.get("dataset_id", ""),
                            "snapshot_digest": ownership.get("snapshot_digest", ""),
                            "manifest_digest": ownership.get("manifest_digest", ""),
                        }
                    ],
                },
            )
        finally:
            staging.unlink(missing_ok=True)
            staging.with_name(staging.name + ".part").unlink(missing_ok=True)
            staging.with_name(staging.name + ".part.meta").unlink(missing_ok=True)
    return blob_path


def verify_materialized_dataset_tree(
    dataset_dir: Path,
    *,
    manifest: Mapping[str, Any] | None,
    config: Mapping[str, Any],
    ownership: Mapping[str, str],
    expected_files: Mapping[str, tuple[str, int]] | None = None,
) -> int:
    """Verify actual loaded files on disk match frozen manifest members with 0 extra or missing files."""
    if not dataset_dir.is_dir() or dataset_dir.is_symlink():
        raise InputMismatchError(
            "Materialized dataset directory is missing or symlinked"
        )
    resolved_root = dataset_dir.resolve()

    actual_files: dict[str, Path] = {}
    for root_str, dirnames, filenames in os.walk(dataset_dir, followlinks=False):
        root_path = Path(root_str)
        if root_path.is_symlink():
            raise InputMismatchError("Symlinked directory inside materialized dataset")
        for dname in dirnames:
            if (root_path / dname).is_symlink():
                raise InputMismatchError(
                    f"Symlinked subdirectory inside materialized dataset: {dname}"
                )
        for fname in filenames:
            fpath = root_path / fname
            if fpath.is_symlink() or not fpath.is_file():
                raise InputMismatchError(
                    f"Unsafe non-regular file inside materialized dataset: {fname}"
                )
            if not fpath.resolve().is_relative_to(resolved_root):
                raise InputMismatchError("Dataset file escapes materialized root")
            rel = fpath.relative_to(dataset_dir).as_posix()
            actual_files[rel] = fpath

    if isinstance(manifest, Mapping) and isinstance(manifest.get("samples"), list):
        expected_digest = config.get("dataset_digest") or ownership.get(
            "manifest_digest"
        )
        if expected_digest:
            recomputed_digest = _canonical_digest(
                {k: v for k, v in manifest.items() if k != "content_digest"}
            )
            if (
                manifest.get("content_digest") != expected_digest
                or recomputed_digest != expected_digest
            ):
                raise InputMismatchError(
                    "Frozen manifest content_digest differs from configuration"
                )
        contract = declared_contract(dict(config))
        if contract is not None:
            computed_contract = input_contract_for(dict(manifest))
            if computed_contract != contract:
                raise InputMismatchError(
                    "Frozen manifest members do not match declared input_contract"
                )

        required: dict[str, tuple[str, int | None]] = {}
        for sample in manifest["samples"]:
            if not isinstance(sample, Mapping):
                raise InputMismatchError("Invalid sample entry in frozen manifest")
            img_rel = _validate_safe_rel_path(
                str(sample.get("image_path") or ""), expected_root="images"
            ).as_posix()
            lbl_rel = _validate_safe_rel_path(
                str(sample.get("label_path") or ""), expected_root="labels"
            ).as_posix()
            img_sha = str(sample.get("sha256") or "")
            lbl_sha = str(sample.get("label_sha256") or "")
            img_size = sample.get("size_bytes")
            if (
                not _SHA256_RE.fullmatch(img_sha)
                or not _SHA256_RE.fullmatch(lbl_sha)
                or (
                    img_size is not None
                    and (type(img_size) is not int or img_size <= 0)
                )
            ):
                raise InputMismatchError(
                    "Invalid sample digest or size in frozen manifest"
                )
            if img_rel in required or lbl_rel in required:
                raise InputMismatchError("Duplicate member path in frozen manifest")
            required[img_rel] = (img_sha, img_size)
            required[lbl_rel] = (lbl_sha, None)

        metadata_files = {"data.yaml", "classes.json", "manifest.json"}
        expected_paths = set(required.keys()) | (
            metadata_files & set(actual_files.keys())
            if expected_files is None
            else set()
        )
        if {"data.yaml", "manifest.json"} <= set(actual_files.keys()):
            expected_paths |= {"data.yaml", "manifest.json"}
            if "classes.json" in actual_files:
                expected_paths.add("classes.json")
        extra = sorted(set(actual_files.keys()) - expected_paths)
        missing = sorted(set(required.keys()) - set(actual_files.keys()))
        if extra:
            raise InputMismatchError(
                f"Unexpected extra file(s) in materialized dataset: {', '.join(extra[:5])}"
            )
        if missing:
            raise InputMismatchError(
                f"Missing frozen manifest member(s) in materialized dataset: {', '.join(missing[:5])}"
            )
        for rel_path, (exp_sha, exp_size) in required.items():
            target = actual_files[rel_path]
            st_size = target.stat().st_size
            if (exp_size is not None and st_size != exp_size) or digest_file(
                target
            ) != exp_sha:
                raise InputMismatchError(
                    f"Materialized dataset member failed SHA-256 or size check: {rel_path}"
                )
        return len(manifest["samples"])

    if expected_files is not None:
        expected_set = set(expected_files.keys())
        extra = sorted(set(actual_files.keys()) - expected_set)
        missing = sorted(expected_set - set(actual_files.keys()))
        if extra:
            raise InputMismatchError(
                f"Unexpected extra file(s) in materialized dataset: {', '.join(extra[:5])}"
            )
        if missing:
            raise InputMismatchError(
                f"Missing expected file(s) in materialized dataset: {', '.join(missing[:5])}"
            )
        for rel_path, (exp_sha, exp_size) in expected_files.items():
            target = actual_files[rel_path]
            if target.stat().st_size != exp_size or digest_file(target) != exp_sha:
                raise InputMismatchError(
                    f"Materialized dataset file failed SHA-256 or size check: {rel_path}"
                )
        return len(expected_files)

    return len(actual_files)


def sync_frozen_dataset(
    *,
    cache_root: Path,
    assignment: Mapping[str, Any],
    config: Mapping[str, Any],
    destination: Path,
    downloader: DownloadFn,
) -> DatasetSyncStats:
    """Incrementally sync a frozen dataset into ``destination`` with full cache verification."""
    ownership = normalize_ownership(assignment, config)
    project_dir = _project_cache_dir(cache_root, ownership)
    if destination.exists():
        if destination.is_symlink():
            raise InputMismatchError("Refusing symlinked dataset destination")
        shutil.rmtree(destination)

    sync_spec = assignment.get("dataset_sync")
    if isinstance(sync_spec, Mapping) and isinstance(sync_spec.get("members"), list):
        stats = DatasetSyncStats(mode="manifest")
        manifest = sync_spec.get("manifest")
        if not isinstance(manifest, Mapping) or not isinstance(
            manifest.get("samples"), list
        ):
            raise InputMismatchError("dataset_sync is missing a valid frozen manifest")
        expected_manifest_digest = config.get("dataset_digest") or ownership.get(
            "manifest_digest"
        )
        if (
            expected_manifest_digest
            and manifest.get("content_digest") != expected_manifest_digest
        ):
            raise InputMismatchError(
                "dataset_sync manifest digest differs from frozen configuration"
            )
        destination.mkdir(parents=True, exist_ok=True)
        members = sync_spec["members"]
        if len(members) != len(manifest["samples"]):
            raise InputMismatchError(
                "dataset_sync member count differs from frozen manifest"
            )
        for member in members:
            if not isinstance(member, Mapping):
                raise InputMismatchError("Invalid member descriptor in dataset_sync")
            img_rel = _validate_safe_rel_path(
                str(member.get("image_path") or ""), expected_root="images"
            )
            lbl_rel = _validate_safe_rel_path(
                str(member.get("label_path") or ""), expected_root="labels"
            )
            img_sha = str(member.get("sha256") or "")
            img_size = member.get("size_bytes")
            lbl_sha = str(member.get("label_sha256") or "")
            img_url = str(member.get("image_url") or "")
            if (
                not img_url
                or type(img_size) is not int
                or img_size <= 0
                or not _SHA256_RE.fullmatch(img_sha)
                or not _SHA256_RE.fullmatch(lbl_sha)
            ):
                raise InputMismatchError("Invalid member metadata in dataset_sync")

            cached_img = _ensure_cached_member_blob(
                project_dir,
                ownership=ownership,
                url=img_url,
                expected_sha=img_sha,
                expected_size=img_size,
                max_bytes=2 * 1024**3,
                downloader=downloader,
                stats=stats,
            )
            img_target = destination.joinpath(*img_rel.parts)
            immutable_copy(cached_img, img_target)

            lbl_target = destination.joinpath(*lbl_rel.parts)
            lbl_target.parent.mkdir(parents=True, exist_ok=True)
            if "label_text" in member and member["label_text"] is not None:
                raw_text = str(member["label_text"])
                raw_bytes = raw_text.encode("utf-8")
                if hashlib.sha256(raw_bytes).hexdigest() != lbl_sha:
                    raise InputMismatchError(
                        f"Inline label digest mismatch for {lbl_rel.as_posix()}"
                    )
                lbl_target.write_bytes(raw_bytes)
            elif member.get("label_url"):
                cached_lbl = _ensure_cached_member_blob(
                    project_dir,
                    ownership=ownership,
                    url=str(member["label_url"]),
                    expected_sha=lbl_sha,
                    expected_size=None,
                    max_bytes=64 * 1024**2,
                    downloader=downloader,
                    stats=stats,
                )
                immutable_copy(cached_lbl, lbl_target)
            else:
                raise InputMismatchError(
                    f"Missing label content and label_url for {lbl_rel.as_posix()}"
                )

        data_yaml = sync_spec.get("data_yaml")
        if not isinstance(data_yaml, str) or not data_yaml.strip():
            classes = list(manifest.get("classes") or [])
            data_yaml = (
                "train: images/train\nval: images/val\nnames: "
                + json.dumps(dict(enumerate(classes)), ensure_ascii=False)
                + "\n"
            )
        (destination / "data.yaml").write_text(data_yaml, encoding="utf-8")
        classes_json = sync_spec.get("classes_json")
        if not isinstance(classes_json, str):
            classes_json = json.dumps(
                list(manifest.get("classes") or []), ensure_ascii=False
            )
        (destination / "classes.json").write_text(classes_json, encoding="utf-8")
        (destination / "manifest.json").write_text(
            json.dumps(dict(manifest), ensure_ascii=False, sort_keys=True),
            encoding="utf-8",
        )
        stats.verified_members = verify_materialized_dataset_tree(
            destination,
            manifest=manifest,
            config=config,
            ownership=ownership,
        )
        return stats

    stats = DatasetSyncStats(mode="archive_cached")
    dataset_sha = str(config.get("dataset_sha256") or "")
    if not _SHA256_RE.fullmatch(dataset_sha):
        raise InputMismatchError("Configuration is missing valid dataset_sha256")
    ds_id_slug = re.sub(
        r"[^A-Za-z0-9._-]+", "_", ownership.get("dataset_id") or "dataset"
    )
    archive_cache_dir = project_dir / "archives" / f"{ds_id_slug}_{dataset_sha}"
    archive_tree = archive_cache_dir / "tree"
    archive_owner_path = archive_cache_dir / "owner.json"

    hit_valid = False
    cached_files_index: dict[str, tuple[str, int]] | None = None
    cached_manifest: dict[str, Any] | None = None
    if archive_owner_path.is_file() and archive_tree.is_dir():
        if archive_owner_path.is_symlink() or archive_tree.is_symlink():
            raise InputMismatchError("Refusing symlinked archive cache entry")
        try:
            meta = json.loads(archive_owner_path.read_text(encoding="utf-8"))
        except (OSError, ValueError):
            meta = None
        if isinstance(meta, dict):
            if (
                meta.get("tenant_id") != ownership["tenant_id"]
                or meta.get("project_id") != ownership["project_id"]
                or (
                    ownership.get("dataset_id")
                    and meta.get("dataset_id") != ownership["dataset_id"]
                )
            ):
                raise InputMismatchError(
                    "Archive cache ownership mismatch: belongs to another project or dataset"
                )
            raw_files = meta.get("files")
            if (
                meta.get("package_sha256") == dataset_sha
                and isinstance(raw_files, Mapping)
                and raw_files
            ):
                parsed_index: dict[str, tuple[str, int]] = {}
                valid_entries = True
                reused_bytes = 0
                for rel_key, info in raw_files.items():
                    if (
                        not isinstance(rel_key, str)
                        or not isinstance(info, Mapping)
                        or not _SHA256_RE.fullmatch(str(info.get("sha256") or ""))
                        or type(info.get("size_bytes")) is not int
                    ):
                        valid_entries = False
                        break
                    parsed_index[rel_key] = (
                        str(info["sha256"]),
                        int(info["size_bytes"]),
                    )
                    reused_bytes += int(info["size_bytes"])
                if valid_entries:
                    try:
                        if (archive_tree / "manifest.json").is_file():
                            cached_manifest = json.loads(
                                (archive_tree / "manifest.json").read_text(
                                    encoding="utf-8"
                                )
                            )
                        verify_materialized_dataset_tree(
                            archive_tree,
                            manifest=cached_manifest,
                            config=config,
                            ownership=ownership,
                            expected_files=parsed_index,
                        )
                        hit_valid = True
                        cached_files_index = parsed_index
                        stats.cache_hits = len(parsed_index)
                        stats.bytes_reused_from_cache = reused_bytes
                    except (InputMismatchError, OSError, ValueError):
                        shutil.rmtree(archive_cache_dir, ignore_errors=True)
                        stats.evicted_corrupt += 1

    if not hit_valid:
        shutil.rmtree(archive_cache_dir, ignore_errors=True)
        archive_cache_dir.mkdir(parents=True, exist_ok=True, mode=0o700)
        staging_zip = archive_cache_dir / "package.zip"
        staging_tree = archive_cache_dir / "staging_tree"
        try:
            transferred = downloader(
                str(assignment["dataset_url"]),
                staging_zip,
                dataset_sha,
                24 * 1024**3,
                None,
            )
            zip_size = staging_zip.stat().st_size if staging_zip.is_file() else 0
            stats.bytes_downloaded += (
                transferred
                if isinstance(transferred, int) and transferred >= 0
                else zip_size
            )
            try:
                extract_dataset_archive(
                    staging_zip, staging_tree, require_data_yaml=False
                )
            except ValueError as exc:
                raise InputMismatchError(str(exc)) from exc
            files_record: dict[str, dict[str, Any]] = {}
            parsed_index = {}
            for root_str, _dirs, filenames in os.walk(staging_tree, followlinks=False):
                root_p = Path(root_str)
                for fname in filenames:
                    fp = root_p / fname
                    rel_k = fp.relative_to(staging_tree).as_posix()
                    f_sha = digest_file(fp)
                    f_sz = fp.stat().st_size
                    files_record[rel_k] = {"sha256": f_sha, "size_bytes": f_sz}
                    parsed_index[rel_k] = (f_sha, f_sz)
            if (staging_tree / "manifest.json").is_file():
                cached_manifest = json.loads(
                    (staging_tree / "manifest.json").read_text(encoding="utf-8")
                )
            verify_materialized_dataset_tree(
                staging_tree,
                manifest=cached_manifest,
                config=config,
                ownership=ownership,
                expected_files=parsed_index,
            )
            os.replace(staging_tree, archive_tree)
            atomic_json(
                archive_owner_path,
                {
                    "schema": 1,
                    "tenant_id": ownership["tenant_id"],
                    "project_id": ownership["project_id"],
                    "dataset_id": ownership.get("dataset_id", ""),
                    "snapshot_digest": ownership.get("snapshot_digest", ""),
                    "manifest_digest": ownership.get("manifest_digest", ""),
                    "package_sha256": dataset_sha,
                    "files": files_record,
                },
            )
            cached_files_index = parsed_index
            stats.cache_misses = max(1, len(parsed_index))
        finally:
            staging_zip.unlink(missing_ok=True)
            shutil.rmtree(staging_tree, ignore_errors=True)

    assert cached_files_index is not None
    destination.mkdir(parents=True, exist_ok=True)
    for rel_key in cached_files_index:
        src_file = archive_tree.joinpath(*PurePosixPath(rel_key).parts)
        dst_file = destination.joinpath(*PurePosixPath(rel_key).parts)
        immutable_copy(src_file, dst_file)

    stats.verified_members = verify_materialized_dataset_tree(
        destination,
        manifest=cached_manifest,
        config=config,
        ownership=ownership,
        expected_files=cached_files_index,
    )
    return stats


def sync_preview_sources(
    *,
    cache_root: Path,
    assignment: Mapping[str, Any],
    spec: Mapping[str, Any],
    input_dir: Path,
    max_source_bytes: int,
    downloader: DownloadFn,
) -> tuple[list[dict[str, Any]], DatasetSyncStats]:
    """Incrementally sync preview sample images via the project-isolated verified blob cache."""
    config = spec.get("config") if isinstance(spec.get("config"), Mapping) else {}
    ownership = normalize_ownership(assignment, config)
    if not ownership.get("snapshot_digest") and spec.get("dataset_snapshot_digest"):
        ownership["snapshot_digest"] = str(spec["dataset_snapshot_digest"])
    project_dir = _project_cache_dir(cache_root, ownership)

    if input_dir.exists():
        if input_dir.is_symlink():
            raise ValueError("Preview input directory is symlinked")
        shutil.rmtree(input_dir)
    input_dir.mkdir(parents=True, exist_ok=True)
    resolved_input = input_dir.resolve()

    stats = DatasetSyncStats(mode="preview_manifest")
    expected_files: dict[str, tuple[str, int]] = {}
    prepared_sources: list[dict[str, Any]] = []

    for member in spec["sources"]:
        image_rel = str(member.get("image_path") or member["filename"])
        _validate_safe_rel_path(image_rel)
        image_dst = input_dir / image_rel
        if not image_dst.resolve().is_relative_to(resolved_input):
            raise ValueError("Preview input path escapes its owner")
        img_sha = str(member["sha256"])
        img_size = int(member["size_bytes"])
        task_id = str(member["task_id"])
        source_url = str(assignment["source_urls"][task_id])

        cached_blob = _ensure_cached_member_blob(
            project_dir,
            ownership=ownership,
            url=source_url,
            expected_sha=img_sha,
            expected_size=img_size,
            max_bytes=max_source_bytes,
            downloader=downloader,
            stats=stats,
        )
        immutable_copy(cached_blob, image_dst)
        expected_files[PurePosixPath(image_rel).as_posix()] = (img_sha, img_size)

        label_path = member.get("label_path")
        label_sha256 = member.get("label_sha256")
        if label_path is not None:
            _validate_safe_rel_path(str(label_path))
            label_dst = input_dir / str(label_path)
            if not label_dst.resolve().is_relative_to(resolved_input):
                raise ValueError("Preview label path escapes its owner")
            label_dst.parent.mkdir(parents=True, exist_ok=True)
            label_text = str(member.get("labels") or "")
            label_bytes = label_text.encode("utf-8")
            label_dst.write_bytes(label_bytes)
            actual_lbl_sha = digest_file(label_dst)
            if label_sha256 is not None and actual_lbl_sha != label_sha256:
                raise ValueError("Preview source label digest mismatch")
            expected_files[PurePosixPath(str(label_path)).as_posix()] = (
                actual_lbl_sha,
                len(label_bytes),
            )
            box_count = (
                member["box_count"]
                if "box_count" in member
                else len([line for line in label_text.splitlines() if line.strip()])
            )
        else:
            box_count = member.get("box_count", 0)

        prepared_sources.append(
            {
                "task_id": task_id,
                "filename": image_rel,
                "sha256": img_sha,
                "width": member["width"],
                "height": member["height"],
                "size_bytes": img_size,
                "box_count": box_count,
                "label_path": label_path,
                "label_sha256": label_sha256,
            }
        )

    stats.verified_members = verify_materialized_dataset_tree(
        input_dir,
        manifest=None,
        config=config,
        ownership=ownership,
        expected_files=expected_files,
    )
    return prepared_sources, stats
