"""Co-located immutable read-only frozen dataset snapshot reuse with safe fallback and GC pinning."""

from __future__ import annotations

from dataclasses import dataclass
import hashlib
import hmac
import json
import os
from pathlib import Path, PurePosixPath
import shutil
import stat
import threading
import time
from typing import Any, Callable, Literal, Mapping, Sequence
from zipfile import ZIP_DEFLATED, ZipFile


DatasetMountMode = Literal[
    "readonly_container_mount",
    "readonly_local_path",
    "zip_fallback",
]


class DatasetSnapshotError(RuntimeError):
    """Fail-closed error for snapshot tamper, unauthorized access, or path anomalies."""

    def __init__(
        self,
        message: str,
        *,
        code: str = "snapshot_error",
        isolate_attempt: bool = True,
    ) -> None:
        super().__init__(message)
        self.code = code
        self.isolate_attempt = isolate_attempt


@dataclass(frozen=True)
class FrozenSampleSpec:
    task_id: str
    split: Literal["train", "val"]
    source_image_path: Path
    image_rel_name: str
    label_content: bytes
    label_rel_name: str
    source_is_immutable: bool = False
    source_writable_aliases: int = 1


@dataclass(frozen=True)
class OfficialFrozenDatasetVersion:
    project_id: str
    version_id: str
    storage_revision: str
    storage_owner: str
    zip_path: Path
    package_sha256: str
    class_names: tuple[str, ...]
    snapshot_id: str | None = None
    tree_sha256: str | None = None
    has_member_evidence: bool = True


@dataclass(frozen=True)
class SignedSnapshotReference:
    node_id: str
    project_id: str
    version_id: str
    snapshot_id: str
    package_sha256: str
    tree_sha256: str
    attempt_id: str
    expires_at: int
    signature: str


@dataclass(frozen=True)
class PreparedDatasetInput:
    mode: DatasetMountMode
    dataset_path: Path
    container_mount_arg: str | None
    scratch_dir: Path
    tree_sha256: str | None
    package_sha256: str
    class_names: tuple[str, ...]
    verified_files: dict[str, str]
    zip_download_bytes: int
    zip_extract_bytes: int
    pin_id: str | None


def _sha256_bytes(data: bytes) -> str:
    return hashlib.sha256(data).hexdigest()


def _sha256_file(path: Path) -> str:
    digest = hashlib.sha256()
    with path.open("rb") as stream:
        for chunk in iter(lambda: stream.read(1024 * 1024), b""):
            digest.update(chunk)
    return digest.hexdigest()


def _canonical_json(payload: Mapping[str, Any]) -> bytes:
    return json.dumps(
        payload,
        sort_keys=True,
        separators=(",", ":"),
        ensure_ascii=True,
        allow_nan=False,
    ).encode("utf-8")


def compute_tree_sha256(file_entries: Mapping[str, tuple[int, str]]) -> str:
    """Compute canonical SHA-256 over sorted (rel_path, size_bytes, sha256) entries."""

    ordered = [
        {"path": rel, "size_bytes": size, "sha256": digest}
        for rel, (size, digest) in sorted(file_entries.items())
    ]
    return hashlib.sha256(_canonical_json({"files": ordered})).hexdigest()


def _validate_rel_posix(rel: str) -> PurePosixPath:
    p = PurePosixPath(rel)
    if (
        not rel
        or p.is_absolute()
        or ".." in p.parts
        or "\\" in rel
        or any(part in ("", ".", "..") for part in p.parts)
    ):
        raise DatasetSnapshotError(
            f"unsafe relative snapshot path {rel!r}", code="unsafe_path"
        )
    return p


def _open_file_safely_beneath(root: Path, rel: str) -> bytes:
    """Open regular file strictly beneath root, rejecting symlinks and path traversal."""

    rel_path = _validate_rel_posix(rel)
    root_fd = os.open(root, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW)
    cur_fd = root_fd
    try:
        parts = rel_path.parts
        for part in parts[:-1]:
            next_fd = os.open(
                part,
                os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW,
                dir_fd=cur_fd,
            )
            if cur_fd != root_fd:
                os.close(cur_fd)
            cur_fd = next_fd
        file_fd = os.open(parts[-1], os.O_RDONLY | os.O_NOFOLLOW, dir_fd=cur_fd)
        try:
            st = os.fstat(file_fd)
            if not stat.S_ISREG(st.st_mode):
                raise DatasetSnapshotError(
                    f"snapshot entry {rel!r} is not a regular file",
                    code="non_regular_file",
                )
            with os.fdopen(file_fd, "rb") as stream:
                file_fd = -1
                return stream.read()
        finally:
            if file_fd >= 0:
                os.close(file_fd)
    except OSError as exc:
        raise DatasetSnapshotError(
            f"safe open beneath snapshot root failed for {rel!r}: {exc}",
            code="path_anomaly",
        ) from exc
    finally:
        if cur_fd != root_fd:
            os.close(cur_fd)
        os.close(root_fd)


def _chmod_tree_readonly(directory: Path) -> None:
    for root_str, dirnames, filenames in os.walk(directory, topdown=False):
        root_p = Path(root_str)
        for fname in filenames:
            target = root_p / fname
            if not target.is_symlink():
                os.chmod(target, 0o444)
        for dname in dirnames:
            target = root_p / dname
            if not target.is_symlink():
                os.chmod(target, 0o555)
    os.chmod(directory, 0o555)


def _chmod_tree_writable(directory: Path) -> None:
    if not directory.exists():
        return
    os.chmod(directory, 0o700)
    for root_str, dirnames, filenames in os.walk(directory, topdown=True):
        root_p = Path(root_str)
        for dname in dirnames:
            target = root_p / dname
            if not target.is_symlink():
                os.chmod(target, 0o700)
        for fname in filenames:
            target = root_p / fname
            if not target.is_symlink():
                os.chmod(target, 0o600)


class FrozenDatasetSnapshotManager:
    """Builds official frozen ZIP plus optional atomic read-only snapshot tree."""

    def __init__(
        self,
        *,
        official_zip_dir: Path,
        shared_snapshot_root: Path | None,
    ) -> None:
        self._zip_dir = official_zip_dir.resolve()
        self._zip_dir.mkdir(parents=True, exist_ok=True)
        self._shared_root = (
            shared_snapshot_root.resolve() if shared_snapshot_root is not None else None
        )
        if self._shared_root is not None:
            self._shared_root.mkdir(parents=True, exist_ok=True)

    def freeze_dataset_version(
        self,
        *,
        project_id: str,
        version_id: str,
        storage_revision: str,
        storage_owner: str,
        class_names: Sequence[str],
        samples: Sequence[FrozenSampleSpec],
        commit_version_fn: Callable[[OfficialFrozenDatasetVersion], bool],
        snapshot_cache_available: bool = True,
    ) -> OfficialFrozenDatasetVersion:
        """Freeze official ZIP first, then build/publish read-only snapshot atomically only after commit."""

        if not samples:
            raise ValueError("samples must be non-empty")
        classes = tuple(class_names)
        data_yaml_bytes = (
            "path: .\n"
            "train: images/train\n"
            "val: images/val\n"
            f"nc: {len(classes)}\n"
            f"names: {json.dumps(list(classes), ensure_ascii=False)}\n"
        ).encode("utf-8")
        classes_json_bytes = _canonical_json({"classes": list(classes)})

        file_blobs: dict[str, bytes] = {
            "data.yaml": data_yaml_bytes,
            "classes.json": classes_json_bytes,
        }
        sample_sources: dict[str, FrozenSampleSpec] = {}

        for sample in samples:
            img_rel = f"images/{sample.split}/{sample.task_id}_{sample.image_rel_name}"
            lbl_rel = f"labels/{sample.split}/{sample.task_id}_{sample.label_rel_name}"
            _validate_rel_posix(img_rel)
            _validate_rel_posix(lbl_rel)
            img_bytes = sample.source_image_path.read_bytes()
            file_blobs[img_rel] = img_bytes
            file_blobs[lbl_rel] = bytes(sample.label_content)
            sample_sources[img_rel] = sample

        zip_path = self._zip_dir / f"{project_id}_{version_id}.zip"
        with ZipFile(zip_path, "w", compression=ZIP_DEFLATED) as zf:
            for rel in sorted(file_blobs):
                zf.writestr(rel, file_blobs[rel])
        package_sha256 = _sha256_file(zip_path)

        base_version = OfficialFrozenDatasetVersion(
            project_id=project_id,
            version_id=version_id,
            storage_revision=storage_revision,
            storage_owner=storage_owner,
            zip_path=zip_path,
            package_sha256=package_sha256,
            class_names=classes,
            snapshot_id=None,
            tree_sha256=None,
        )

        if self._shared_root is None or not snapshot_cache_available:
            if not commit_version_fn(base_version):
                raise DatasetSnapshotError(
                    "official version commit failed", code="commit_failed"
                )
            return base_version

        snapshot_id = f"snap-{version_id}-{package_sha256[:12]}"
        staging_dir = self._shared_root / f".staging-{snapshot_id}-{os.getpid()}"
        final_dir = self._shared_root / snapshot_id
        if staging_dir.exists():
            _chmod_tree_writable(staging_dir)
            shutil.rmtree(staging_dir)
        staging_dir.mkdir(parents=True, mode=0o700)

        try:
            file_entries: dict[str, tuple[int, str]] = {}
            inode_reused_files: list[str] = []

            for rel, blob in sorted(file_blobs.items()):
                dest = staging_dir.joinpath(*PurePosixPath(rel).parts)
                dest.parent.mkdir(parents=True, exist_ok=True)
                sample = sample_sources.get(rel)
                can_hardlink = (
                    sample is not None
                    and sample.source_is_immutable
                    and sample.source_writable_aliases == 0
                    and not sample.source_image_path.is_symlink()
                )
                if can_hardlink and sample is not None:
                    try:
                        os.link(sample.source_image_path, dest)
                        inode_reused_files.append(rel)
                    except OSError:
                        dest.write_bytes(blob)
                else:
                    dest.write_bytes(blob)
                file_entries[rel] = (dest.stat().st_size, _sha256_file(dest))

            tree_sha256 = compute_tree_sha256(file_entries)
            manifest_payload = {
                "schema_version": "yoao-frozen-snapshot/v1",
                "project_id": project_id,
                "version_id": version_id,
                "storage_revision": storage_revision,
                "snapshot_id": snapshot_id,
                "package_sha256": package_sha256,
                "tree_sha256": tree_sha256,
                "class_names": list(classes),
                "inode_reused_files": sorted(inode_reused_files),
                "files": {
                    rel: {"size_bytes": size, "sha256": digest}
                    for rel, (size, digest) in sorted(file_entries.items())
                },
            }
            manifest_path = staging_dir / "manifest.json"
            manifest_path.write_bytes(_canonical_json(manifest_payload))
            _chmod_tree_readonly(staging_dir)

            committed_version = OfficialFrozenDatasetVersion(
                project_id=project_id,
                version_id=version_id,
                storage_revision=storage_revision,
                storage_owner=storage_owner,
                zip_path=zip_path,
                package_sha256=package_sha256,
                class_names=classes,
                snapshot_id=snapshot_id,
                tree_sha256=tree_sha256,
            )
            if not commit_version_fn(committed_version):
                _chmod_tree_writable(staging_dir)
                shutil.rmtree(staging_dir, ignore_errors=True)
                raise DatasetSnapshotError(
                    "version commit rejected; staging snapshot never published",
                    code="commit_failed",
                )

            os.replace(staging_dir, final_dir)
            return committed_version
        except Exception:
            if staging_dir.exists():
                _chmod_tree_writable(staging_dir)
                shutil.rmtree(staging_dir, ignore_errors=True)
            raise


class SnapshotReferenceAuthority:
    """Issues short-lived node+version-scoped snapshot references after re-checking attempt authorization."""

    def __init__(
        self,
        *,
        signing_secret: bytes,
        now_fn: Callable[[], int] | None = None,
    ) -> None:
        self._secret = signing_secret
        self._now_fn = now_fn or (lambda: int(time.time()))
        self._revoked_attempts: set[str] = set()

    def revoke_attempt(self, attempt_id: str) -> None:
        self._revoked_attempts.add(attempt_id)

    def is_revoked(self, attempt_id: str) -> bool:
        return attempt_id in self._revoked_attempts

    def _sign_fields(
        self,
        *,
        node_id: str,
        project_id: str,
        version_id: str,
        snapshot_id: str,
        package_sha256: str,
        tree_sha256: str,
        attempt_id: str,
        expires_at: int,
    ) -> str:
        msg = "|".join(
            [
                node_id,
                project_id,
                version_id,
                snapshot_id,
                package_sha256,
                tree_sha256,
                attempt_id,
                str(expires_at),
            ]
        ).encode("utf-8")
        return hmac.new(self._secret, msg, hashlib.sha256).hexdigest()

    def issue_reference(
        self,
        *,
        version: OfficialFrozenDatasetVersion,
        node_id: str,
        node_supports_readonly_snapshot: bool,
        attempt_id: str,
        attempt_read_authorized: bool,
        ttl_seconds: int = 300,
    ) -> SignedSnapshotReference | None:
        if not attempt_read_authorized or self.is_revoked(attempt_id):
            raise DatasetSnapshotError(
                "attempt is unauthorized or revoked for frozen dataset version",
                code="attempt_unauthorized",
            )
        if (
            not node_supports_readonly_snapshot
            or not version.snapshot_id
            or not version.tree_sha256
        ):
            return None
        exp = self._now_fn() + ttl_seconds
        sig = self._sign_fields(
            node_id=node_id,
            project_id=version.project_id,
            version_id=version.version_id,
            snapshot_id=version.snapshot_id,
            package_sha256=version.package_sha256,
            tree_sha256=version.tree_sha256,
            attempt_id=attempt_id,
            expires_at=exp,
        )
        return SignedSnapshotReference(
            node_id=node_id,
            project_id=version.project_id,
            version_id=version.version_id,
            snapshot_id=version.snapshot_id,
            package_sha256=version.package_sha256,
            tree_sha256=version.tree_sha256,
            attempt_id=attempt_id,
            expires_at=exp,
            signature=sig,
        )

    def verify_reference(
        self, ref: SignedSnapshotReference, *, expected_node_id: str
    ) -> None:
        if self.is_revoked(ref.attempt_id):
            raise DatasetSnapshotError(
                "snapshot reference attempt has been revoked",
                code="attempt_revoked",
            )
        if ref.node_id != expected_node_id:
            raise DatasetSnapshotError(
                "snapshot reference bound to a different node",
                code="node_mismatch",
            )
        if self._now_fn() >= ref.expires_at:
            raise DatasetSnapshotError(
                "snapshot reference has expired",
                code="reference_expired",
            )
        expected_sig = self._sign_fields(
            node_id=ref.node_id,
            project_id=ref.project_id,
            version_id=ref.version_id,
            snapshot_id=ref.snapshot_id,
            package_sha256=ref.package_sha256,
            tree_sha256=ref.tree_sha256,
            attempt_id=ref.attempt_id,
            expires_at=ref.expires_at,
        )
        if not hmac.compare_digest(expected_sig, ref.signature):
            raise DatasetSnapshotError(
                "snapshot reference signature is invalid",
                code="invalid_reference_signature",
            )


class NodeDatasetSnapshotResolver:
    """Node-side safe read-only snapshot verifier, reference-counted pinner, and ZIP fallback."""

    def __init__(
        self,
        *,
        node_id: str,
        approved_shared_root: Path | None,
        work_root: Path,
        authority: SnapshotReferenceAuthority,
    ) -> None:
        self._node_id = node_id
        self._shared_root = (
            approved_shared_root.resolve() if approved_shared_root is not None else None
        )
        self._work_root = work_root.resolve()
        self._work_root.mkdir(parents=True, exist_ok=True)
        self._pins_dir = self._work_root / "pins"
        self._pins_dir.mkdir(parents=True, exist_ok=True)
        self._authority = authority
        self._lock = threading.Lock()
        self._active_pins: dict[str, set[str]] = {}

    def _pin_file(self, snapshot_id: str, attempt_id: str) -> Path:
        return self._pins_dir / f"{snapshot_id}__{attempt_id}.pin"

    def _pin(self, snapshot_id: str, attempt_id: str) -> str:
        with self._lock:
            self._active_pins.setdefault(snapshot_id, set()).add(attempt_id)
            self._pin_file(snapshot_id, attempt_id).write_text(
                json.dumps({"snapshot_id": snapshot_id, "attempt_id": attempt_id}),
                encoding="utf-8",
            )
            return f"{snapshot_id}:{attempt_id}"

    def release_pin(
        self,
        *,
        snapshot_id: str,
        attempt_id: str,
        process_exited: bool,
        unmounted: bool,
    ) -> bool:
        """Release snapshot pin ONLY after confirming process exit and unmount."""

        if not process_exited or not unmounted:
            return False
        with self._lock:
            pins = self._active_pins.get(snapshot_id)
            if pins is not None:
                pins.discard(attempt_id)
                if not pins:
                    self._active_pins.pop(snapshot_id, None)
            pf = self._pin_file(snapshot_id, attempt_id)
            if pf.exists():
                pf.unlink()
            return True

    def is_pinned(self, snapshot_id: str) -> bool:
        with self._lock:
            if self._active_pins.get(snapshot_id):
                return True
            return any(self._pins_dir.glob(f"{snapshot_id}__*.pin"))

    def gc_snapshot(self, snapshot_id: str) -> bool:
        """Delete an unused snapshot; refuses deletion if any pin exists."""

        if self._shared_root is None:
            return False
        with self._lock:
            if self._active_pins.get(snapshot_id) or any(
                self._pins_dir.glob(f"{snapshot_id}__*.pin")
            ):
                return False
            target = self._shared_root / snapshot_id
            if not target.exists():
                return False
            _chmod_tree_writable(target)
            shutil.rmtree(target)
            return True

    def _verify_snapshot_tree(
        self,
        snapshot_dir: Path,
        ref: SignedSnapshotReference,
    ) -> tuple[dict[str, str], tuple[str, ...]]:
        if snapshot_dir.is_symlink() or not snapshot_dir.is_dir():
            raise DatasetSnapshotError(
                "snapshot directory is missing or is a symlink",
                code="snapshot_path_anomaly",
            )
        if (
            self._shared_root is None
            or snapshot_dir.resolve().parent != self._shared_root
        ):
            raise DatasetSnapshotError(
                "snapshot escapes approved shared root",
                code="root_escape",
            )

        manifest_bytes = _open_file_safely_beneath(snapshot_dir, "manifest.json")
        manifest = json.loads(manifest_bytes.decode("utf-8"))
        if (
            manifest.get("project_id") != ref.project_id
            or manifest.get("version_id") != ref.version_id
            or manifest.get("snapshot_id") != ref.snapshot_id
            or manifest.get("package_sha256") != ref.package_sha256
            or manifest.get("tree_sha256") != ref.tree_sha256
        ):
            raise DatasetSnapshotError(
                "snapshot manifest identity or digest mismatch; failing closed without downgrade",
                code="manifest_digest_conflict",
            )

        expected_files: dict[str, dict[str, Any]] = manifest.get("files") or {}
        for req in ("data.yaml", "classes.json"):
            if req not in expected_files:
                raise DatasetSnapshotError(
                    f"snapshot manifest missing required file {req}",
                    code="missing_required_file",
                )

        actual_rel_files: set[str] = set()
        for root_str, dirnames, filenames in os.walk(snapshot_dir, followlinks=False):
            root_p = Path(root_str)
            for dname in dirnames:
                if (root_p / dname).is_symlink():
                    raise DatasetSnapshotError(
                        f"symlink directory forbidden inside snapshot: {dname}",
                        code="symlink_forbidden",
                    )
            for fname in filenames:
                full = root_p / fname
                if full.is_symlink():
                    raise DatasetSnapshotError(
                        f"symlink file forbidden inside snapshot: {fname}",
                        code="symlink_forbidden",
                    )
                rel = full.relative_to(snapshot_dir).as_posix()
                if rel != "manifest.json":
                    actual_rel_files.add(rel)

        expected_rel_set = set(expected_files.keys())
        if actual_rel_files != expected_rel_set:
            missing = sorted(expected_rel_set - actual_rel_files)
            extra = sorted(actual_rel_files - expected_rel_set)
            raise DatasetSnapshotError(
                f"snapshot file set mismatch (missing={missing}, extra={extra})",
                code="file_set_mismatch",
            )

        computed_entries: dict[str, tuple[int, str]] = {}
        verified_digests: dict[str, str] = {}
        for rel in sorted(expected_rel_set):
            data = _open_file_safely_beneath(snapshot_dir, rel)
            digest = _sha256_bytes(data)
            meta = expected_files[rel]
            if len(data) != meta["size_bytes"] or digest != meta["sha256"]:
                raise DatasetSnapshotError(
                    f"byte digest mismatch on snapshot file {rel!r}",
                    code="file_digest_conflict",
                )
            computed_entries[rel] = (len(data), digest)
            verified_digests[rel] = digest

        if compute_tree_sha256(computed_entries) != ref.tree_sha256:
            raise DatasetSnapshotError(
                "recomputed tree_sha256 does not match signed reference",
                code="tree_digest_conflict",
            )

        classes_payload = json.loads(
            _open_file_safely_beneath(snapshot_dir, "classes.json").decode("utf-8")
        )
        return verified_digests, tuple(classes_payload["classes"])

    def _prepare_via_zip_fallback(
        self,
        *,
        version: OfficialFrozenDatasetVersion,
        attempt_id: str,
        scratch_dir: Path,
    ) -> PreparedDatasetInput:
        zip_bytes = version.zip_path.read_bytes()
        actual_pkg_sha = _sha256_bytes(zip_bytes)
        if actual_pkg_sha != version.package_sha256:
            raise DatasetSnapshotError(
                "downloaded ZIP package_sha256 mismatch",
                code="zip_digest_conflict",
            )
        extract_dir = self._work_root / "zip_extract" / attempt_id
        if extract_dir.exists():
            shutil.rmtree(extract_dir)
        extract_dir.mkdir(parents=True)

        extracted_bytes = 0
        verified_files: dict[str, str] = {}
        with ZipFile(version.zip_path, "r") as zf:
            for info in zf.infolist():
                _validate_rel_posix(info.filename)
                mode = info.external_attr >> 16
                if stat.S_ISLNK(mode):
                    raise DatasetSnapshotError(
                        "symlink forbidden in dataset ZIP", code="zip_symlink"
                    )
                if info.is_dir():
                    continue
                data = zf.read(info)
                extracted_bytes += len(data)
                target = extract_dir.joinpath(*PurePosixPath(info.filename).parts)
                target.parent.mkdir(parents=True, exist_ok=True)
                target.write_bytes(data)
                verified_files[info.filename] = _sha256_bytes(data)

        classes_payload = json.loads(
            (extract_dir / "classes.json").read_text(encoding="utf-8")
        )
        return PreparedDatasetInput(
            mode="zip_fallback",
            dataset_path=extract_dir,
            container_mount_arg=f"{extract_dir}:/work/input/dataset:ro",
            scratch_dir=scratch_dir,
            tree_sha256=None,
            package_sha256=actual_pkg_sha,
            class_names=tuple(classes_payload["classes"]),
            verified_files=verified_files,
            zip_download_bytes=len(zip_bytes),
            zip_extract_bytes=extracted_bytes,
            pin_id=None,
        )

    def prepare_input(
        self,
        *,
        version: OfficialFrozenDatasetVersion,
        snapshot_ref: SignedSnapshotReference | None,
        attempt_id: str,
        carrier: Literal["container", "local_process"],
    ) -> PreparedDatasetInput:
        scratch_dir = self._work_root / "scratch" / attempt_id
        scratch_dir.mkdir(parents=True, exist_ok=True)

        if snapshot_ref is None or self._shared_root is None:
            return self._prepare_via_zip_fallback(
                version=version, attempt_id=attempt_id, scratch_dir=scratch_dir
            )

        self._authority.verify_reference(snapshot_ref, expected_node_id=self._node_id)

        if (
            "/" in snapshot_ref.snapshot_id
            or "\\" in snapshot_ref.snapshot_id
            or ".." in snapshot_ref.snapshot_id
            or snapshot_ref.snapshot_id.startswith(".")
        ):
            raise DatasetSnapshotError(
                "invalid snapshot_id in signed reference", code="unsafe_snapshot_id"
            )

        snapshot_dir = self._shared_root / snapshot_ref.snapshot_id
        if not snapshot_dir.exists():
            return self._prepare_via_zip_fallback(
                version=version, attempt_id=attempt_id, scratch_dir=scratch_dir
            )

        pin_id = self._pin(snapshot_ref.snapshot_id, attempt_id)
        try:
            verified_files, class_names = self._verify_snapshot_tree(
                snapshot_dir, snapshot_ref
            )
        except Exception:
            self.release_pin(
                snapshot_id=snapshot_ref.snapshot_id,
                attempt_id=attempt_id,
                process_exited=True,
                unmounted=True,
            )
            raise

        mode: DatasetMountMode = (
            "readonly_container_mount"
            if carrier == "container"
            else "readonly_local_path"
        )
        mount_arg = (
            f"{snapshot_dir}:/work/input/dataset:ro" if carrier == "container" else None
        )
        return PreparedDatasetInput(
            mode=mode,
            dataset_path=snapshot_dir,
            container_mount_arg=mount_arg,
            scratch_dir=scratch_dir,
            tree_sha256=snapshot_ref.tree_sha256,
            package_sha256=snapshot_ref.package_sha256,
            class_names=class_names,
            verified_files=verified_files,
            zip_download_bytes=0,
            zip_extract_bytes=0,
            pin_id=pin_id,
        )


def verify_native_loaded_members(
    *,
    prepared: PreparedDatasetInput,
    native_loaded_members: Sequence[str],
    has_member_evidence: bool = True,
) -> None:
    """Verify trainer's native loaded members match verified image entries without guessing legacy values."""

    if not has_member_evidence:
        return
    expected_images = {
        rel for rel in prepared.verified_files if rel.startswith("images/")
    }
    actual_images = set(native_loaded_members)
    if not expected_images or actual_images != expected_images:
        raise DatasetSnapshotError(
            f"native loaded members mismatch: expected={sorted(expected_images)}, actual={sorted(actual_images)}",
            code="native_membership_mismatch",
        )


__all__ = [
    "DatasetMountMode",
    "DatasetSnapshotError",
    "FrozenDatasetSnapshotManager",
    "FrozenSampleSpec",
    "NodeDatasetSnapshotResolver",
    "OfficialFrozenDatasetVersion",
    "PreparedDatasetInput",
    "SignedSnapshotReference",
    "SnapshotReferenceAuthority",
    "compute_tree_sha256",
    "verify_native_loaded_members",
]
