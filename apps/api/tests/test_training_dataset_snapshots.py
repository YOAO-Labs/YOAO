from __future__ import annotations

from concurrent.futures import ThreadPoolExecutor
import os
from pathlib import Path

import pytest

from app.services.training_dataset_snapshots import (
    DatasetSnapshotError,
    FrozenDatasetSnapshotManager,
    FrozenSampleSpec,
    NodeDatasetSnapshotResolver,
    SnapshotReferenceAuthority,
    _chmod_tree_readonly,
    _chmod_tree_writable,
    verify_native_loaded_members,
)


def _create_source_files(tmp_path: Path) -> tuple[Path, Path]:
    src_dir = tmp_path / "source_media"
    src_dir.mkdir()
    img_mutable = src_dir / "shared_frame.jpg"
    img_mutable.write_bytes(b"\xff\xd8\xff\xe0MUTABLE_IMAGE_BYTES_V1")
    img_immutable = src_dir / "immutable_blob.jpg"
    img_immutable.write_bytes(b"\xff\xd8\xff\xe0IMMUTABLE_BLOB_BYTES")
    os.chmod(img_immutable, 0o444)
    return img_mutable, img_immutable


def test_same_version_across_container_local_and_remote_zip_with_immutability(
    tmp_path: Path,
) -> None:
    img_mutable, img_immutable = _create_source_files(tmp_path)
    zip_dir = tmp_path / "official_zips"
    shared_root = tmp_path / "shared_snapshots"

    mgr = FrozenDatasetSnapshotManager(
        official_zip_dir=zip_dir, shared_snapshot_root=shared_root
    )
    samples = [
        FrozenSampleSpec(
            task_id="task-1",
            split="train",
            source_image_path=img_mutable,
            image_rel_name="frame.jpg",
            label_content=b"0 0.5 0.5 0.2 0.2\n",
            label_rel_name="frame.txt",
            source_is_immutable=False,
            source_writable_aliases=1,
        ),
        FrozenSampleSpec(
            task_id="task-2",
            split="val",
            source_image_path=img_mutable,
            image_rel_name="frame.jpg",
            label_content=b"1 0.1 0.1 0.4 0.1 0.4 0.4 0.1 0.4\n",
            label_rel_name="frame.txt",
            source_is_immutable=False,
            source_writable_aliases=1,
        ),
        FrozenSampleSpec(
            task_id="task-3",
            split="train",
            source_image_path=img_immutable,
            image_rel_name="blob.jpg",
            label_content=b"1 0.2 0.2 0.8 0.2 0.8 0.8 0.2 0.8\n",
            label_rel_name="blob.txt",
            source_is_immutable=True,
            source_writable_aliases=0,
        ),
    ]

    version = mgr.freeze_dataset_version(
        project_id="proj-1",
        version_id="ver-1",
        storage_revision="rev-1",
        storage_owner="s3-official",
        class_names=("person", "vehicle"),
        samples=samples,
        commit_version_fn=lambda v: True,
    )
    assert version.zip_path.is_file()
    assert version.snapshot_id is not None
    assert version.tree_sha256 is not None

    img_mutable.write_bytes(b"CORRUPTED_AFTER_FREEZE")

    authority = SnapshotReferenceAuthority(signing_secret=b"snap-signing-secret-32b")
    local_resolver = NodeDatasetSnapshotResolver(
        node_id="node-colocated",
        approved_shared_root=shared_root,
        work_root=tmp_path / "work_local",
        authority=authority,
    )
    remote_resolver = NodeDatasetSnapshotResolver(
        node_id="node-remote",
        approved_shared_root=None,
        work_root=tmp_path / "work_remote",
        authority=authority,
    )

    ref_ctr = authority.issue_reference(
        version=version,
        node_id="node-colocated",
        node_supports_readonly_snapshot=True,
        attempt_id="att-ctr",
        attempt_read_authorized=True,
    )
    ref_proc = authority.issue_reference(
        version=version,
        node_id="node-colocated",
        node_supports_readonly_snapshot=True,
        attempt_id="att-proc",
        attempt_read_authorized=True,
    )
    ref_remote = authority.issue_reference(
        version=version,
        node_id="node-remote",
        node_supports_readonly_snapshot=False,
        attempt_id="att-remote",
        attempt_read_authorized=True,
    )
    assert ref_remote is None

    prep_ctr = local_resolver.prepare_input(
        version=version,
        snapshot_ref=ref_ctr,
        attempt_id="att-ctr",
        carrier="container",
    )
    prep_proc = local_resolver.prepare_input(
        version=version,
        snapshot_ref=ref_proc,
        attempt_id="att-proc",
        carrier="local_process",
    )
    prep_remote = remote_resolver.prepare_input(
        version=version,
        snapshot_ref=ref_remote,
        attempt_id="att-remote",
        carrier="container",
    )

    assert prep_ctr.mode == "readonly_container_mount"
    assert prep_ctr.container_mount_arg is not None
    assert prep_ctr.container_mount_arg.endswith(":/work/input/dataset:ro")
    assert prep_ctr.zip_download_bytes == 0
    assert prep_ctr.zip_extract_bytes == 0

    assert prep_proc.mode == "readonly_local_path"
    assert prep_proc.zip_download_bytes == 0
    assert prep_proc.zip_extract_bytes == 0

    assert prep_remote.mode == "zip_fallback"
    assert prep_remote.zip_download_bytes > 0
    assert prep_remote.zip_extract_bytes > 0

    assert (
        prep_ctr.verified_files
        == prep_proc.verified_files
        == prep_remote.verified_files
    )
    assert (
        prep_ctr.class_names
        == prep_proc.class_names
        == prep_remote.class_names
        == (
            "person",
            "vehicle",
        )
    )
    assert (
        prep_ctr.dataset_path / "images/train/task-1_frame.jpg"
    ).read_bytes() == b"\xff\xd8\xff\xe0MUTABLE_IMAGE_BYTES_V1"
    assert (
        os.stat(prep_ctr.dataset_path / "images/train/task-3_blob.jpg").st_ino
        == os.stat(img_immutable).st_ino
    )

    with pytest.raises(PermissionError):
        (prep_ctr.dataset_path / "injected.txt").write_text("bad", encoding="utf-8")

    expected_members = [
        "images/train/task-1_frame.jpg",
        "images/val/task-2_frame.jpg",
        "images/train/task-3_blob.jpg",
    ]
    verify_native_loaded_members(
        prepared=prep_ctr, native_loaded_members=expected_members
    )
    verify_native_loaded_members(
        prepared=prep_remote, native_loaded_members=expected_members
    )
    with pytest.raises(DatasetSnapshotError, match="native loaded members"):
        verify_native_loaded_members(
            prepared=prep_ctr, native_loaded_members=["images/train/task-1_frame.jpg"]
        )

    assert local_resolver.gc_snapshot(version.snapshot_id) is False
    assert (
        local_resolver.release_pin(
            snapshot_id=version.snapshot_id,
            attempt_id="att-ctr",
            process_exited=False,
            unmounted=True,
        )
        is False
    )
    assert (
        local_resolver.release_pin(
            snapshot_id=version.snapshot_id,
            attempt_id="att-ctr",
            process_exited=True,
            unmounted=True,
        )
        is True
    )
    assert local_resolver.gc_snapshot(version.snapshot_id) is False
    assert (
        local_resolver.release_pin(
            snapshot_id=version.snapshot_id,
            attempt_id="att-proc",
            process_exited=True,
            unmounted=True,
        )
        is True
    )
    assert local_resolver.gc_snapshot(version.snapshot_id) is True


def test_tamper_revocation_unpublished_tree_cache_miss_and_concurrency(
    tmp_path: Path,
) -> None:
    img_mutable, _ = _create_source_files(tmp_path)
    zip_dir = tmp_path / "zips"
    shared_root = tmp_path / "snaps"
    mgr = FrozenDatasetSnapshotManager(
        official_zip_dir=zip_dir, shared_snapshot_root=shared_root
    )
    sample = FrozenSampleSpec(
        task_id="t1",
        split="train",
        source_image_path=img_mutable,
        image_rel_name="a.jpg",
        label_content=b"0 0.5 0.5 0.1 0.1\n",
        label_rel_name="a.txt",
    )

    with pytest.raises(DatasetSnapshotError, match="never published"):
        mgr.freeze_dataset_version(
            project_id="p1",
            version_id="v-uncommitted",
            storage_revision="r1",
            storage_owner="s3",
            class_names=("cls",),
            samples=[sample],
            commit_version_fn=lambda v: False,
        )
    assert list(shared_root.iterdir()) == []

    v_no_cache = mgr.freeze_dataset_version(
        project_id="p1",
        version_id="v-nocache",
        storage_revision="r1",
        storage_owner="s3",
        class_names=("cls",),
        samples=[sample],
        commit_version_fn=lambda v: True,
        snapshot_cache_available=False,
    )
    assert v_no_cache.snapshot_id is None
    assert v_no_cache.zip_path.is_file()

    version = mgr.freeze_dataset_version(
        project_id="p1",
        version_id="v-ok",
        storage_revision="r2",
        storage_owner="s3",
        class_names=("cls",),
        samples=[sample],
        commit_version_fn=lambda v: True,
    )
    assert version.snapshot_id is not None

    authority = SnapshotReferenceAuthority(signing_secret=b"secret-key-for-tests")
    resolver = NodeDatasetSnapshotResolver(
        node_id="node-1",
        approved_shared_root=shared_root,
        work_root=tmp_path / "work",
        authority=authority,
    )

    def _claim(idx: int) -> str:
        att = f"att-conc-{idx}"
        ref = authority.issue_reference(
            version=version,
            node_id="node-1",
            node_supports_readonly_snapshot=True,
            attempt_id=att,
            attempt_read_authorized=True,
        )
        prep = resolver.prepare_input(
            version=version, snapshot_ref=ref, attempt_id=att, carrier="container"
        )
        assert resolver.gc_snapshot(version.snapshot_id or "") is False
        resolver.release_pin(
            snapshot_id=version.snapshot_id or "",
            attempt_id=att,
            process_exited=True,
            unmounted=True,
        )
        return prep.mode

    with ThreadPoolExecutor(max_workers=4) as pool:
        modes = list(pool.map(_claim, range(4)))
    assert all(m == "readonly_container_mount" for m in modes)

    ref_revoked = authority.issue_reference(
        version=version,
        node_id="node-1",
        node_supports_readonly_snapshot=True,
        attempt_id="att-rev",
        attempt_read_authorized=True,
    )
    authority.revoke_attempt("att-rev")
    with pytest.raises(DatasetSnapshotError, match="revoked"):
        resolver.prepare_input(
            version=version,
            snapshot_ref=ref_revoked,
            attempt_id="att-rev",
            carrier="container",
        )

    snap_dir = shared_root / version.snapshot_id
    ref_valid = authority.issue_reference(
        version=version,
        node_id="node-1",
        node_supports_readonly_snapshot=True,
        attempt_id="att-tamper",
        attempt_read_authorized=True,
    )

    _chmod_tree_writable(snap_dir)
    extra_file = snap_dir / "extra_rogue.txt"
    extra_file.write_text("rogue", encoding="utf-8")
    _chmod_tree_readonly(snap_dir)
    with pytest.raises(DatasetSnapshotError, match="file set mismatch"):
        resolver.prepare_input(
            version=version,
            snapshot_ref=ref_valid,
            attempt_id="att-tamper",
            carrier="container",
        )

    _chmod_tree_writable(snap_dir)
    extra_file.unlink()
    sym = snap_dir / "evil_link"
    sym.symlink_to("/etc/passwd")
    _chmod_tree_readonly(snap_dir)
    with pytest.raises(DatasetSnapshotError, match="symlink"):
        resolver.prepare_input(
            version=version,
            snapshot_ref=ref_valid,
            attempt_id="att-tamper",
            carrier="container",
        )

    _chmod_tree_writable(snap_dir)
    sym.unlink()
    lbl = snap_dir / "labels/train/t1_a.txt"
    lbl.unlink()
    _chmod_tree_readonly(snap_dir)
    with pytest.raises(DatasetSnapshotError, match="file set mismatch"):
        resolver.prepare_input(
            version=version,
            snapshot_ref=ref_valid,
            attempt_id="att-tamper",
            carrier="container",
        )
