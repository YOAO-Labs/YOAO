"""Same-host read-only frozen dataset view loader, verifier, and GC lease client."""

from __future__ import annotations

from collections.abc import Callable, Mapping
from dataclasses import dataclass
import hashlib
import json
import os
from pathlib import Path, PurePosixPath
import re
import time
from typing import Any, Literal
import uuid

from yoao.contracts.training.input_membership import (
    contract_for as input_contract_for,
    declared_contract,
)
from yoao.contracts.training.observability import InputMismatchError

_SAFE_ID_RE = re.compile(r"^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$")
_SHA256_RE = re.compile(r"^[0-9a-f]{64}$")
LOCAL_VIEW_SCHEMA = 1

ArchiveDownloadFn = Callable[[str, Path, str, int, int | None], int | None]
RootRevocationFn = Callable[[str, int | None], bool]


class LocalViewSecurityError(InputMismatchError):
    """Raised on tampering, symlink/root escape, ownership mismatch, or revoked root."""


class LocalViewUnavailableError(RuntimeError):
    """Raised when a same-host read-only view is absent and archive fallback is appropriate."""


@dataclass(frozen=True)
class LocalDatasetLoadMetrics:
    mode: Literal["local_readonly_view", "archive_fallback"]
    dataset_dir: Path
    data_yaml_path: Path | None
    zip_downloads: int
    zip_extracts: int
    bytes_downloaded: int
    bytes_reused_local: int
    verified_members: int
    splits: dict[str, str]
    fallback_reason: str | None = None
    pin_id: str | None = None

    def to_dict(self) -> dict[str, Any]:
        return {
            "mode": self.mode,
            "dataset_dir": str(self.dataset_dir),
            "data_yaml_path": str(self.data_yaml_path) if self.data_yaml_path else None,
            "zip_downloads": self.zip_downloads,
            "zip_extracts": self.zip_extracts,
            "bytes_downloaded": self.bytes_downloaded,
            "bytes_reused_local": self.bytes_reused_local,
            "verified_members": self.verified_members,
            "splits": dict(self.splits),
            "fallback_reason": self.fallback_reason,
            "pin_id": self.pin_id,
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


def _digest_file(path: Path) -> str:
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


def _atomic_json(path: Path, payload: Mapping[str, Any]) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    tmp = path.with_name(f".{path.name}.{os.getpid()}.{uuid.uuid4().hex[:8]}.tmp")
    try:
        with tmp.open("w", encoding="utf-8") as target:
            json.dump(
                payload, target, ensure_ascii=False, sort_keys=True, allow_nan=False
            )
            target.flush()
            os.fsync(target.fileno())
        os.replace(tmp, path)
        _sync_dir(path.parent)
    finally:
        tmp.unlink(missing_ok=True)


def _validate_safe_id(value: str, label: str) -> str:
    if not isinstance(value, str) or _SAFE_ID_RE.fullmatch(value) is None:
        raise LocalViewSecurityError(f"Unsafe local view {label}: {value!r}")
    return value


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
        raise LocalViewSecurityError(f"Unsafe relative dataset path: {raw!r}")
    rel = PurePosixPath(raw)
    if (
        rel.is_absolute()
        or rel.as_posix() != raw
        or ".." in rel.parts
        or "." in rel.parts
    ):
        raise LocalViewSecurityError(f"Unsafe relative dataset path: {raw!r}")
    if expected_root is not None and (
        len(rel.parts) < 2 or rel.parts[0] != expected_root
    ):
        raise LocalViewSecurityError(
            f"Dataset member path {raw!r} must live under {expected_root}/"
        )
    return rel


def _check_store_revocations(
    store_root: Path | None,
    root_grants: list[Mapping[str, Any]],
    *,
    is_root_revoked: RootRevocationFn | None = None,
) -> None:
    revoked_map: dict[str, Any] = {}
    if store_root is not None:
        rev_path = store_root / "revoked_roots.json"
        if rev_path.is_symlink():
            raise LocalViewSecurityError("Refusing symlinked revoked_roots.json")
        if rev_path.is_file():
            try:
                raw = json.loads(rev_path.read_text(encoding="utf-8"))
            except (OSError, ValueError) as exc:
                raise LocalViewSecurityError("Corrupted revoked_roots.json") from exc
            if not isinstance(raw, dict) or not isinstance(raw.get("roots"), dict):
                raise LocalViewSecurityError("Invalid revoked_roots.json structure")
            revoked_map = raw["roots"]

    for grant in root_grants:
        if not isinstance(grant, Mapping):
            continue
        handle = grant.get("root_handle") or grant.get("location_id")
        if not handle:
            continue
        handle_str = str(handle)
        raw_rev = grant.get("root_revision")
        rev = int(raw_rev) if raw_rev is not None else None
        if is_root_revoked is not None and is_root_revoked(handle_str, rev):
            raise LocalViewSecurityError(
                f"Local dataset view root grant revoked: {handle_str}"
            )
        entry = revoked_map.get(handle_str)
        if isinstance(entry, Mapping):
            if entry.get("revoked_all"):
                raise LocalViewSecurityError(
                    f"Local dataset view root grant revoked: {handle_str}"
                )
            if rev is not None and rev in set(entry.get("revoked_revisions") or []):
                raise LocalViewSecurityError(
                    f"Local dataset view root grant revision revoked: {handle_str}@{rev}"
                )


def _assert_inside_store(view_dir: Path, store_root: Path | None) -> None:
    if store_root is None:
        return
    if store_root.is_symlink():
        raise LocalViewSecurityError("Refusing symlinked local view store root")
    resolved_store = store_root.resolve()
    resolved_view = view_dir.resolve()
    if not resolved_view.is_relative_to(resolved_store):
        raise LocalViewSecurityError("Local dataset view escapes configured store root")


def verify_local_dataset_view(
    view_dir: Path,
    *,
    config: Mapping[str, Any],
    ownership: Mapping[str, Any] | None = None,
    store_root: Path | None = None,
    is_root_revoked: RootRevocationFn | None = None,
    require_data_yaml: bool = True,
) -> tuple[dict[str, Any], dict[str, str], int]:
    """Strictly verify a same-host read-only frozen view.

    Returns ``(manifest, splits_by_task_id, verified_bytes)``.
    """
    if view_dir.is_symlink():
        raise LocalViewSecurityError("Refusing symlinked local dataset view directory")
    if not view_dir.is_dir():
        raise LocalViewUnavailableError(f"Local dataset view missing: {view_dir}")
    _assert_inside_store(view_dir, store_root)
    resolved_root = view_dir.resolve()

    actual_files: dict[str, Path] = {}
    for root_str, dirnames, filenames in os.walk(view_dir, followlinks=False):
        root_path = Path(root_str)
        if root_path.is_symlink():
            raise LocalViewSecurityError(
                "Symlinked directory inside local dataset view"
            )
        for dname in dirnames:
            if (root_path / dname).is_symlink():
                raise LocalViewSecurityError(
                    f"Symlinked subdirectory inside local dataset view: {dname}"
                )
        for fname in filenames:
            fpath = root_path / fname
            if fpath.is_symlink() or not fpath.is_file():
                raise LocalViewSecurityError(
                    f"Unsafe non-regular file inside local dataset view: {fname}"
                )
            if not fpath.resolve().is_relative_to(resolved_root):
                raise LocalViewSecurityError("File escapes local dataset view root")
            actual_files[fpath.relative_to(view_dir).as_posix()] = fpath

    for required_meta in ("view.json", "manifest.json", "classes.json"):
        if required_meta not in actual_files:
            raise LocalViewSecurityError(f"Local dataset view missing {required_meta}")
    if require_data_yaml and "data.yaml" not in actual_files:
        raise LocalViewSecurityError("Local dataset view missing data.yaml")

    try:
        descriptor = json.loads(actual_files["view.json"].read_text(encoding="utf-8"))
        manifest = json.loads(actual_files["manifest.json"].read_text(encoding="utf-8"))
    except (OSError, ValueError) as exc:
        raise LocalViewSecurityError("Corrupted local dataset view metadata") from exc

    if (
        not isinstance(descriptor, Mapping)
        or descriptor.get("schema") != LOCAL_VIEW_SCHEMA
        or not isinstance(manifest, Mapping)
        or not isinstance(manifest.get("samples"), list)
        or not manifest["samples"]
    ):
        raise LocalViewSecurityError(
            "Invalid local dataset view descriptor or manifest"
        )

    own = ownership or {}
    expected_project = own.get("project_id")
    expected_dataset = config.get("dataset_id") or own.get("dataset_id")
    expected_manifest_digest = config.get("dataset_digest") or own.get(
        "manifest_digest"
    )
    expected_snapshot_digest = config.get("dataset_snapshot_digest") or own.get(
        "snapshot_digest"
    )

    if expected_project and descriptor.get("project_id") != str(expected_project):
        raise LocalViewSecurityError("Local dataset view project_id mismatch")
    if expected_dataset and descriptor.get("version_id") != str(expected_dataset):
        raise LocalViewSecurityError("Local dataset view version_id mismatch")

    recomputed_digest = _canonical_digest(
        {k: v for k, v in manifest.items() if k != "content_digest"}
    )
    if (
        manifest.get("content_digest") != recomputed_digest
        or descriptor.get("content_digest") != recomputed_digest
    ):
        raise LocalViewSecurityError(
            "Local dataset view manifest content_digest tampered"
        )
    if expected_manifest_digest and recomputed_digest != str(expected_manifest_digest):
        raise LocalViewSecurityError(
            "Local dataset view content_digest differs from frozen configuration"
        )
    if expected_snapshot_digest and manifest.get("source_digest") != str(
        expected_snapshot_digest
    ):
        raise LocalViewSecurityError(
            "Local dataset view snapshot digest differs from frozen configuration"
        )

    contract = declared_contract(dict(config))
    if contract is not None and input_contract_for(dict(manifest)) != contract:
        raise LocalViewSecurityError(
            "Local dataset view members do not match declared input_contract"
        )

    root_grants = descriptor.get("root_grants")
    if isinstance(root_grants, list):
        _check_store_revocations(
            store_root, root_grants, is_root_revoked=is_root_revoked
        )

    required_files: dict[str, tuple[str, int | None]] = {}
    splits: dict[str, str] = {}
    for sample in manifest["samples"]:
        if not isinstance(sample, Mapping):
            raise LocalViewSecurityError("Invalid sample entry in local view manifest")
        task_id = str(sample.get("task_id") or "")
        split = str(sample.get("split") or "")
        if not task_id or split not in {"train", "val"}:
            raise LocalViewSecurityError(
                "Invalid sample task_id or split in local view"
            )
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
            or type(img_size) is not int
            or img_size <= 0
        ):
            raise LocalViewSecurityError("Invalid sample digest or size in local view")
        if img_rel in required_files or lbl_rel in required_files:
            raise LocalViewSecurityError("Duplicate member path in local view manifest")
        required_files[img_rel] = (img_sha, img_size)
        required_files[lbl_rel] = (lbl_sha, None)
        splits[task_id] = split

    expected_paths = set(required_files.keys()) | {
        "view.json",
        "manifest.json",
        "classes.json",
        "data.yaml",
    }
    extra = sorted(set(actual_files.keys()) - expected_paths)
    missing = sorted(set(required_files.keys()) - set(actual_files.keys()))
    if extra:
        raise LocalViewSecurityError(
            f"Unexpected extra file(s) in local dataset view: {', '.join(extra[:5])}"
        )
    if missing:
        raise LocalViewSecurityError(
            f"Missing frozen member(s) in local dataset view: {', '.join(missing[:5])}"
        )

    verified_bytes = 0
    for rel_path, (exp_sha, exp_size) in required_files.items():
        target = actual_files[rel_path]
        st_size = target.stat().st_size
        if (exp_size is not None and st_size != exp_size) or _digest_file(
            target
        ) != exp_sha:
            raise LocalViewSecurityError(
                f"Local dataset view member failed SHA-256 or size check: {rel_path}"
            )
        verified_bytes += st_size

    return dict(manifest), splits, verified_bytes


def acquire_view_pin(
    store_root: Path,
    *,
    project_id: str,
    version_id: str,
    holder_id: str,
    lease_seconds: float = 3600.0,
    now: float | None = None,
) -> str:
    pid = _validate_safe_id(project_id, "project_id")
    vid = _validate_safe_id(version_id, "version_id")
    hid = _validate_safe_id(holder_id, "holder_id")
    if lease_seconds <= 0:
        raise ValueError("lease_seconds must be positive")
    desc_path = store_root / "views" / pid / vid / "view.json"
    if desc_path.is_symlink() or not desc_path.is_file():
        raise LocalViewUnavailableError(f"Cannot pin missing local view: {vid}")
    desc = json.loads(desc_path.read_text(encoding="utf-8"))
    blobs = sorted(
        s
        for s in (desc.get("blob_sha256s") or ())
        if isinstance(s, str) and _SHA256_RE.fullmatch(s)
    )
    current = time.time() if now is None else float(now)
    pin_id = f"pin-{uuid.uuid4().hex}"
    pins_dir = store_root / "pins"
    if pins_dir.is_symlink():
        raise LocalViewSecurityError("Refusing symlinked pins directory")
    pins_dir.mkdir(parents=True, exist_ok=True, mode=0o700)
    _atomic_json(
        pins_dir / f"{pin_id}.json",
        {
            "schema": LOCAL_VIEW_SCHEMA,
            "pin_id": pin_id,
            "project_id": pid,
            "version_id": vid,
            "holder_id": hid,
            "blob_sha256s": blobs,
            "acquired_at": current,
            "expires_at": current + float(lease_seconds),
        },
    )
    return pin_id


def renew_view_pin(
    store_root: Path,
    pin_id: str,
    *,
    lease_seconds: float = 3600.0,
    now: float | None = None,
) -> None:
    pid = _validate_safe_id(pin_id, "pin_id")
    pin_path = store_root / "pins" / f"{pid}.json"
    if pin_path.is_symlink() or not pin_path.is_file():
        raise LocalViewUnavailableError(f"Pin does not exist: {pid}")
    raw = json.loads(pin_path.read_text(encoding="utf-8"))
    current = time.time() if now is None else float(now)
    raw["expires_at"] = current + float(lease_seconds)
    _atomic_json(pin_path, raw)


def release_view_pin(store_root: Path, pin_id: str) -> bool:
    pid = _validate_safe_id(pin_id, "pin_id")
    pin_path = store_root / "pins" / f"{pid}.json"
    if pin_path.is_symlink():
        raise LocalViewSecurityError("Refusing symlinked pin file")
    if not pin_path.exists():
        return False
    pin_path.unlink()
    _sync_dir(pin_path.parent)
    return True


def _resolve_candidate_view(
    assignment: Mapping[str, Any],
    config: Mapping[str, Any],
    ownership: Mapping[str, Any],
    store_root: Path | None,
) -> tuple[Path | None, Path | None, str | None]:
    if assignment.get("remote_executor") is True:
        return None, store_root, "remote_executor"

    local_view = assignment.get("local_dataset_view")
    if isinstance(local_view, Mapping):
        raw_path = local_view.get("view_path")
        raw_store = local_view.get("store_root")
        effective_store = Path(str(raw_store)) if raw_store else store_root
        if isinstance(raw_path, str) and raw_path.strip():
            return Path(raw_path), effective_store, None

    if store_root is not None:
        pid = ownership.get("project_id")
        vid = config.get("dataset_id") or ownership.get("dataset_id")
        if isinstance(pid, str) and pid and isinstance(vid, str) and vid:
            _validate_safe_id(pid, "project_id")
            _validate_safe_id(vid, "dataset_id")
            candidate = store_root / "views" / pid / vid
            return candidate, store_root, None

    return None, store_root, "local_view_not_configured"


def load_frozen_dataset_view(
    *,
    assignment: Mapping[str, Any],
    config: Mapping[str, Any],
    destination: Path,
    archive_downloader: ArchiveDownloadFn | None = None,
    store_root: Path | None = None,
    holder_id: str | None = None,
    lease_seconds: float = 3600.0,
    is_root_revoked: RootRevocationFn | None = None,
    require_data_yaml: bool = True,
) -> LocalDatasetLoadMetrics:
    """Load a same-host read-only frozen view with 0 ZIP work, or fall back to archive."""
    from .files import extract_dataset_archive, resumable_download

    ownership = (
        dict(assignment["dataset_ownership"])
        if isinstance(assignment.get("dataset_ownership"), Mapping)
        else {}
    )
    candidate_view, effective_store, unavailable_reason = _resolve_candidate_view(
        assignment, config, ownership, store_root
    )

    if candidate_view is not None:
        try:
            manifest, splits, verified_bytes = verify_local_dataset_view(
                candidate_view,
                config=config,
                ownership=ownership,
                store_root=effective_store,
                is_root_revoked=is_root_revoked,
                require_data_yaml=require_data_yaml,
            )
            pin_id: str | None = None
            if effective_store is not None and holder_id is not None:
                pid = str(ownership.get("project_id") or "")
                vid = str(config.get("dataset_id") or ownership.get("dataset_id") or "")
                if pid and vid:
                    pin_id = acquire_view_pin(
                        effective_store,
                        project_id=pid,
                        version_id=vid,
                        holder_id=holder_id,
                        lease_seconds=lease_seconds,
                    )
            resolved_view = candidate_view.resolve()
            data_yaml = resolved_view / "data.yaml"
            return LocalDatasetLoadMetrics(
                mode="local_readonly_view",
                dataset_dir=resolved_view,
                data_yaml_path=data_yaml if data_yaml.is_file() else None,
                zip_downloads=0,
                zip_extracts=0,
                bytes_downloaded=0,
                bytes_reused_local=verified_bytes,
                verified_members=len(manifest["samples"]),
                splits=splits,
                fallback_reason=None,
                pin_id=pin_id,
            )
        except LocalViewUnavailableError:
            unavailable_reason = "local_view_missing"

    dataset_url = assignment.get("dataset_url")
    dataset_sha = str(config.get("dataset_sha256") or "")
    if (
        not isinstance(dataset_url, str)
        or not dataset_url
        or not _SHA256_RE.fullmatch(dataset_sha)
    ):
        raise LocalViewUnavailableError(
            f"Local view unavailable ({unavailable_reason}) and no verified archive fallback"
        )

    destination.parent.mkdir(parents=True, exist_ok=True)
    archive_path = destination.parent / f".{destination.name}.dataset.zip"
    try:
        if archive_downloader is not None:
            transferred = archive_downloader(
                dataset_url, archive_path, dataset_sha, 24 * 1024**3, None
            )
        else:
            transferred = resumable_download(
                dataset_url, archive_path, dataset_sha, 24 * 1024**3
            )
        if not archive_path.is_file() or _digest_file(archive_path) != dataset_sha:
            raise LocalViewSecurityError("Archive fallback SHA-256 verification failed")
        bytes_dl = (
            int(transferred)
            if isinstance(transferred, int) and transferred >= 0
            else archive_path.stat().st_size
        )
        try:
            extracted = extract_dataset_archive(
                archive_path, destination, require_data_yaml=require_data_yaml
            )
        except ValueError as exc:
            raise LocalViewSecurityError(str(exc)) from exc
    finally:
        archive_path.unlink(missing_ok=True)

    manifest_path = destination / "manifest.json"
    if not manifest_path.is_file():
        raise LocalViewSecurityError("Archive fallback missing manifest.json")
    manifest = json.loads(manifest_path.read_text(encoding="utf-8"))
    recomputed_digest = _canonical_digest(
        {k: v for k, v in manifest.items() if k != "content_digest"}
    )
    expected_digest = config.get("dataset_digest") or ownership.get("manifest_digest")
    if manifest.get("content_digest") != recomputed_digest or (
        expected_digest and recomputed_digest != str(expected_digest)
    ):
        raise LocalViewSecurityError(
            "Archive fallback manifest content_digest mismatch"
        )

    splits: dict[str, str] = {}
    for sample in manifest.get("samples") or ():
        img_rel = _validate_safe_rel_path(
            str(sample["image_path"]), expected_root="images"
        )
        lbl_rel = _validate_safe_rel_path(
            str(sample["label_path"]), expected_root="labels"
        )
        img_file = destination.joinpath(*img_rel.parts)
        lbl_file = destination.joinpath(*lbl_rel.parts)
        if not img_file.is_file() or _digest_file(img_file) != str(sample["sha256"]):
            raise LocalViewSecurityError(
                f"Archive member image digest mismatch: {img_rel}"
            )
        if not lbl_file.is_file() or _digest_file(lbl_file) != str(
            sample["label_sha256"]
        ):
            raise LocalViewSecurityError(
                f"Archive member label digest mismatch: {lbl_rel}"
            )
        splits[str(sample["task_id"])] = str(sample["split"])

    data_yaml_path = (
        extracted
        if require_data_yaml
        else (
            (destination / "data.yaml").resolve()
            if (destination / "data.yaml").is_file()
            else None
        )
    )
    return LocalDatasetLoadMetrics(
        mode="archive_fallback",
        dataset_dir=destination.resolve(),
        data_yaml_path=data_yaml_path,
        zip_downloads=1,
        zip_extracts=1,
        bytes_downloaded=bytes_dl,
        bytes_reused_local=0,
        verified_members=len(splits),
        splits=splits,
        fallback_reason=unavailable_reason or "local_view_unavailable",
        pin_id=None,
    )
