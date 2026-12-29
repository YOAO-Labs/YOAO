"""Same-host read-only frozen dataset view reuse, CoW, immutability, and GC lease tests."""

from __future__ import annotations

import hashlib
import io
import json
import os
from pathlib import Path
import sys
import zipfile

from PIL import Image
import pytest
from yoao.contracts.training.dataset import DETECTION_CONTRACT

from app.services.training_dataset_bridge import build_training_package
from app.services.training_dataset_local_view import (
    LOCAL_VIEW_ROOT_ENV,
    LocalFrozenViewStore,
    LocalViewEscapeError,
    LocalViewPinnedError,
    LocalViewRevokedError,
    LocalViewTamperedError,
    build_local_frozen_view,
    configured_store,
)


def _png_bytes(color: str, size: tuple[int, int] = (32, 24)) -> bytes:
    buf = io.BytesIO()
    Image.new("RGB", size, color=color).save(buf, format="PNG")
    return buf.getvalue()


def _make_sample_fixture(source_dir: Path, *, root_handle: str = "root-local-1"):
    source_dir.mkdir(parents=True, exist_ok=True)
    specs = [
        ("task-001", "red", "scene-a"),
        ("task-002", "green", "scene-b"),
        ("task-003", "blue", "scene-c"),
    ]
    snapshot_samples = []
    media = []
    raw_by_task = {}
    for idx, (task_id, color, scene_id) in enumerate(specs):
        payload = _png_bytes(color)
        img_path = source_dir / f"{task_id}.png"
        img_path.write_bytes(payload)
        sha = hashlib.sha256(payload).hexdigest()
        raw_by_task[task_id] = payload
        snapshot_samples.append(
            {
                "task_id": task_id,
                "task_version": 1,
                "scene_id": scene_id,
                "source_key": f"ref:{task_id}",
                "annotations": [
                    {
                        "id": f"ann-{idx}",
                        "version": 1,
                        "class_name": "car",
                        "tool_unit_id": "bbox",
                        "geometry": {
                            "type": "bbox",
                            "x": 0.1,
                            "y": 0.1,
                            "w": 0.4,
                            "h": 0.4,
                        },
                    }
                ],
                "source_maintenance": {
                    "location_id": root_handle,
                    "revision": 1,
                },
            }
        )
        media.append(
            {
                "task_id": task_id,
                "path": str(img_path),
                "sha256": sha,
                "size_bytes": len(payload),
                "width": 32,
                "height": 24,
                "extension": ".png",
            }
        )
    snapshot = {
        **DETECTION_CONTRACT,
        "classes": ["car"],
        "annotation_scope": {
            "task": "detection",
            "tool_unit_ids": ["bbox"],
            "classes": ["car"],
        },
        "source": {"project_id": "proj-1", "media_type": "image"},
        "samples": snapshot_samples,
        "seed": 42,
        "validation_fraction": 0.34,
    }
    return snapshot, media, raw_by_task


def test_first_and_second_freeze_reuses_immutable_blobs_with_zero_extra_copies(
    tmp_path,
):
    store = LocalFrozenViewStore(tmp_path / "store", allow_cow=False)
    snapshot, media, _ = _make_sample_fixture(tmp_path / "originals")

    first = build_local_frozen_view(
        store,
        project_id="proj-1",
        version_id="ver-1",
        snapshot=snapshot,
        media=media,
        source_root=tmp_path / "originals",
    )
    assert first.metrics.zip_builds == 0
    assert first.metrics.strategy_counts == {
        "reused_immutable": 0,
        "cow_clone": 0,
        "dedup_copy": 3,
    }
    assert first.metrics.allocated_bytes == first.metrics.total_logical_bytes
    assert first.metrics.reused_bytes == 0

    second = build_local_frozen_view(
        store,
        project_id="proj-1",
        version_id="ver-2",
        snapshot=snapshot,
        media=media,
        source_root=tmp_path / "originals",
    )
    assert second.metrics.zip_builds == 0
    assert second.metrics.strategy_counts == {
        "reused_immutable": 3,
        "cow_clone": 0,
        "dedup_copy": 0,
    }
    assert second.metrics.allocated_bytes == 0
    assert second.metrics.reused_bytes == second.metrics.total_logical_bytes
    assert second.manifest["content_digest"] == first.manifest["content_digest"]

    for item in media:
        orig_stat = os.lstat(item["path"])
        blob_stat = os.lstat(store.blob_path(item["sha256"]))
        assert (orig_stat.st_dev, orig_stat.st_ino) != (
            blob_stat.st_dev,
            blob_stat.st_ino,
        )


def test_cow_clone_path_and_non_cow_fallback(tmp_path):
    snapshot, media, _ = _make_sample_fixture(tmp_path / "originals")

    cow_calls = []

    def fake_cow(src: Path, dst: Path) -> bool:
        cow_calls.append((src, dst))
        dst.write_bytes(src.read_bytes())
        return True

    cow_store = LocalFrozenViewStore(
        tmp_path / "cow-store", allow_cow=True, cow_cloner=fake_cow
    )
    cow_res = build_local_frozen_view(
        cow_store,
        project_id="proj-1",
        version_id="ver-cow",
        snapshot=snapshot,
        media=media,
    )
    assert cow_res.metrics.strategy_counts["cow_clone"] == 3
    assert cow_res.metrics.allocated_bytes == 0
    assert cow_res.metrics.cow_cloned_bytes == cow_res.metrics.total_logical_bytes
    assert len(cow_calls) >= 3

    if sys.platform == "darwin":
        real_apfs_store = LocalFrozenViewStore(tmp_path / "apfs-store", allow_cow=True)
        apfs_res = build_local_frozen_view(
            real_apfs_store,
            project_id="proj-1",
            version_id="ver-apfs",
            snapshot=snapshot,
            media=media,
        )
        assert apfs_res.metrics.strategy_counts == {
            "reused_immutable": 0,
            "cow_clone": 3,
            "dedup_copy": 0,
        }
        assert apfs_res.metrics.allocated_bytes == 0
        for item in media:
            orig_st = os.lstat(item["path"])
            blob_st = os.lstat(real_apfs_store.blob_path(item["sha256"]))
            assert (orig_st.st_dev, orig_st.st_ino) != (blob_st.st_dev, blob_st.st_ino)

    fallback_store = LocalFrozenViewStore(
        tmp_path / "fallback-store",
        allow_cow=True,
        cow_cloner=lambda _src, _dst: False,
    )
    fb_res = build_local_frozen_view(
        fallback_store,
        project_id="proj-1",
        version_id="ver-fallback",
        snapshot=snapshot,
        media=media,
    )
    assert fb_res.metrics.strategy_counts == {
        "reused_immutable": 0,
        "cow_clone": 0,
        "dedup_copy": 3,
    }
    assert fb_res.metrics.copied_bytes == fb_res.metrics.total_logical_bytes


def test_mutating_or_deleting_originals_after_freeze_preserves_frozen_bytes(tmp_path):
    store = LocalFrozenViewStore(tmp_path / "store", allow_cow=True)
    snapshot, media, raw_by_task = _make_sample_fixture(tmp_path / "originals")

    result = build_local_frozen_view(
        store,
        project_id="proj-1",
        version_id="ver-immutable",
        snapshot=snapshot,
        media=media,
    )

    Path(media[0]["path"]).write_bytes(b"corrupted-by-user-edit")
    Path(media[1]["path"]).unlink()
    Path(media[2]["path"]).write_bytes(_png_bytes("yellow"))

    for sample in result.manifest["samples"]:
        view_file = result.view_path / sample["image_path"]
        blob_file = store.blob_path(sample["sha256"])
        expected_bytes = raw_by_task[sample["task_id"]]
        assert view_file.read_bytes() == expected_bytes
        assert blob_file.read_bytes() == expected_bytes


def test_rejects_hardlinked_mutable_blob_tampering_symlink_escape_and_revoked_root(
    tmp_path,
):
    store = LocalFrozenViewStore(tmp_path / "store", allow_cow=False)
    originals = tmp_path / "originals"
    snapshot, media, _ = _make_sample_fixture(originals, root_handle="root-auth-9")

    first_item = media[0]
    blob_path = store.blob_path(first_item["sha256"])
    blob_path.parent.mkdir(parents=True, exist_ok=True)
    os.link(first_item["path"], blob_path)
    with pytest.raises(LocalViewTamperedError):
        store.ingest_blob(
            Path(first_item["path"]),
            expected_sha256=first_item["sha256"],
            expected_size=first_item["size_bytes"],
        )
    blob_path.unlink()

    blob_path.write_bytes(b"x" * first_item["size_bytes"])
    with pytest.raises(LocalViewTamperedError):
        store.ingest_blob(
            Path(first_item["path"]),
            expected_sha256=first_item["sha256"],
            expected_size=first_item["size_bytes"],
        )
    blob_path.unlink()

    outside = tmp_path / "outside.png"
    outside.write_bytes(_png_bytes("purple"))
    symlink_in_root = originals / "linked.png"
    symlink_in_root.symlink_to(outside)
    with pytest.raises(LocalViewEscapeError):
        store.ingest_blob(
            symlink_in_root,
            expected_sha256=hashlib.sha256(outside.read_bytes()).hexdigest(),
            expected_size=outside.stat().st_size,
            source_root=originals,
        )
    with pytest.raises(LocalViewEscapeError):
        store.ingest_blob(
            outside,
            expected_sha256=hashlib.sha256(outside.read_bytes()).hexdigest(),
            expected_size=outside.stat().st_size,
            source_root=originals,
        )

    store.revoke_root("root-auth-9", revision=1)
    with pytest.raises(LocalViewRevokedError):
        build_local_frozen_view(
            store,
            project_id="proj-1",
            version_id="ver-revoked",
            snapshot=snapshot,
            media=media,
        )


def test_pin_protects_view_and_blobs_from_gc_until_released(tmp_path):
    store = LocalFrozenViewStore(tmp_path / "store", allow_cow=False)
    snapshot, media, _ = _make_sample_fixture(tmp_path / "originals")

    res = build_local_frozen_view(
        store,
        project_id="proj-1",
        version_id="ver-gc",
        snapshot=snapshot,
        media=media,
    )
    pin = store.acquire_pin(
        project_id="proj-1",
        version_id="ver-gc",
        holder_id="run-attempt-1",
        lease_seconds=60.0,
        now=1000.0,
    )

    with pytest.raises(LocalViewPinnedError):
        store.delete_view("proj-1", "ver-gc", now=1010.0)

    gc_while_pinned = store.collect_garbage(now=1010.0)
    assert gc_while_pinned.active_pins == 1
    assert gc_while_pinned.deleted_blobs == ()
    assert len(gc_while_pinned.retained_blobs) == 3

    renewed = store.renew_pin(pin.pin_id, lease_seconds=120.0, now=1050.0)
    assert renewed.expires_at == pytest.approx(1170.0)

    assert store.release_pin(pin.pin_id) is True
    assert store.delete_view("proj-1", "ver-gc", now=1060.0) is True

    gc_after_release = store.collect_garbage(now=1060.0)
    assert gc_after_release.active_pins == 0
    assert len(gc_after_release.deleted_blobs) == 3
    assert gc_after_release.freed_bytes == res.metrics.total_logical_bytes
    for item in media:
        assert not store.blob_path(item["sha256"]).exists()


def test_local_view_matches_zip_archive_package_identically(tmp_path, monkeypatch):
    store_root = tmp_path / "store"
    monkeypatch.setenv(LOCAL_VIEW_ROOT_ENV, str(store_root))
    store = configured_store()
    assert store is not None

    snapshot, media, _ = _make_sample_fixture(tmp_path / "originals")
    archive_path = tmp_path / "dataset.zip"
    zip_manifest = build_training_package(snapshot, media, archive_path)

    view_result = build_local_frozen_view(
        store,
        project_id="proj-1",
        version_id="ver-parity",
        snapshot=snapshot,
        media=media,
    )

    assert view_result.manifest == zip_manifest
    assert view_result.metrics.zip_builds == 0

    with zipfile.ZipFile(archive_path) as zf:
        zip_entries = {name: zf.read(name) for name in zf.namelist()}

    for rel_name, expected_bytes in zip_entries.items():
        local_file = view_result.view_path / rel_name
        assert local_file.is_file(), f"Missing {rel_name} in local view"
        if rel_name == "manifest.json":
            assert json.loads(local_file.read_text(encoding="utf-8")) == json.loads(
                expected_bytes.decode("utf-8")
            )
        else:
            assert local_file.read_bytes() == expected_bytes
