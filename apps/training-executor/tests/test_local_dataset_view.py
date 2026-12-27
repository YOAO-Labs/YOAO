"""Executor same-host read-only dataset view loading, parity, security, and recovery tests."""

from __future__ import annotations

import hashlib
import json
import os
from pathlib import Path
import shutil
import zipfile

import pytest

from training_executor.files import (
    LocalViewSecurityError,
    LocalViewUnavailableError,
    digest_file,
    load_frozen_dataset_view,
    release_view_pin,
    renew_view_pin,
)


def _canonical_digest(value: object) -> str:
    return hashlib.sha256(
        json.dumps(
            value,
            ensure_ascii=False,
            sort_keys=True,
            separators=(",", ":"),
            allow_nan=False,
        ).encode("utf-8")
    ).hexdigest()


def _create_frozen_view_and_archive(
    tmp_path: Path,
    *,
    project_id: str = "proj-local",
    version_id: str = "ver-001",
    root_handle: str = "root-1",
    root_revision: int = 1,
):
    store_root = tmp_path / "store"
    view_dir = store_root / "views" / project_id / version_id
    blobs_dir = store_root / "blobs"
    originals_dir = tmp_path / "originals"
    originals_dir.mkdir(parents=True, exist_ok=True)
    (view_dir / "images" / "train").mkdir(parents=True, exist_ok=True)
    (view_dir / "images" / "val").mkdir(parents=True, exist_ok=True)
    (view_dir / "labels" / "train").mkdir(parents=True, exist_ok=True)
    (view_dir / "labels" / "val").mkdir(parents=True, exist_ok=True)

    members = [
        ("task-1", "train", b"fake-png-bytes-alpha-0001", "0 0.5 0.5 0.2 0.2\n"),
        ("task-2", "train", b"fake-png-bytes-beta-0002", "0 0.3 0.4 0.1 0.1\n"),
        ("task-3", "val", b"fake-png-bytes-gamma-0003", "0 0.6 0.6 0.3 0.3\n"),
    ]
    manifest_samples = []
    blob_shas = []
    view_files = {}
    for task_id, split, img_bytes, lbl_text in members:
        orig_path = originals_dir / f"{task_id}.png"
        orig_path.write_bytes(img_bytes)
        img_sha = hashlib.sha256(img_bytes).hexdigest()
        lbl_bytes = lbl_text.encode("utf-8")
        lbl_sha = hashlib.sha256(lbl_bytes).hexdigest()
        blob_shas.append(img_sha)

        blob_path = blobs_dir / img_sha[:2] / img_sha
        blob_path.parent.mkdir(parents=True, exist_ok=True)
        blob_path.write_bytes(img_bytes)
        os.chmod(blob_path, 0o444)

        img_rel = f"images/{split}/{task_id}.png"
        lbl_rel = f"labels/{split}/{task_id}.txt"
        (view_dir / img_rel).write_bytes(img_bytes)
        os.chmod(view_dir / img_rel, 0o444)
        (view_dir / lbl_rel).write_bytes(lbl_bytes)
        os.chmod(view_dir / lbl_rel, 0o444)

        manifest_samples.append(
            {
                "task_id": task_id,
                "sha256": img_sha,
                "split": split,
                "image_path": img_rel,
                "label_path": lbl_rel,
                "label_sha256": lbl_sha,
                "width": 64,
                "height": 64,
                "size_bytes": len(img_bytes),
            }
        )
        view_files[img_rel] = {
            "kind": "image",
            "task_id": task_id,
            "split": split,
            "sha256": img_sha,
            "size_bytes": len(img_bytes),
            "blob_sha256": img_sha,
        }
        view_files[lbl_rel] = {
            "kind": "label",
            "task_id": task_id,
            "split": split,
            "sha256": lbl_sha,
            "size_bytes": len(lbl_bytes),
        }

    classes = ["car"]
    data_yaml = 'train: images/train\nval: images/val\nnames: {"0": "car"}\n'
    classes_json = json.dumps(classes)
    snapshot_digest = "a" * 64
    manifest = {
        "schema": 1,
        "format": "ultralytics-detection",
        "classes": classes,
        "source_digest": snapshot_digest,
        "samples": manifest_samples,
        "summary": {"samples": 3, "train": 2, "val": 1, "negatives": 0},
    }
    manifest["content_digest"] = _canonical_digest(manifest)
    manifest_json = json.dumps(manifest, sort_keys=True)

    (view_dir / "data.yaml").write_text(data_yaml, encoding="utf-8", newline="\n")
    (view_dir / "classes.json").write_text(classes_json, encoding="utf-8", newline="\n")
    (view_dir / "manifest.json").write_text(
        manifest_json, encoding="utf-8", newline="\n"
    )
    descriptor = {
        "schema": 1,
        "project_id": project_id,
        "version_id": version_id,
        "source_digest": snapshot_digest,
        "content_digest": manifest["content_digest"],
        "root_grants": [{"root_handle": root_handle, "root_revision": root_revision}],
        "blob_sha256s": sorted(set(blob_shas)),
        "files": view_files,
    }
    (view_dir / "view.json").write_text(
        json.dumps(descriptor, sort_keys=True), encoding="utf-8"
    )

    archive_path = tmp_path / "frozen.zip"
    with zipfile.ZipFile(archive_path, "w") as zf:
        for task_id, split, img_bytes, lbl_text in members:
            zf.writestr(f"images/{split}/{task_id}.png", img_bytes)
            zf.writestr(f"labels/{split}/{task_id}.txt", lbl_text)
        zf.writestr("data.yaml", data_yaml)
        zf.writestr("classes.json", classes_json)
        zf.writestr("manifest.json", manifest_json)
    archive_sha = digest_file(archive_path)

    config = {
        "dataset_id": version_id,
        "dataset_sha256": archive_sha,
        "dataset_digest": manifest["content_digest"],
        "dataset_snapshot_digest": snapshot_digest,
    }
    assignment = {
        "dataset_url": "http://127.0.0.1:19400/training-data/inputs/frozen.zip",
        "dataset_ownership": {
            "tenant_id": "default",
            "project_id": project_id,
            "dataset_id": version_id,
            "snapshot_digest": snapshot_digest,
            "manifest_digest": manifest["content_digest"],
            "package_sha256": archive_sha,
        },
        "local_dataset_view": {
            "store_root": str(store_root),
            "view_path": str(view_dir),
        },
    }
    return {
        "store_root": store_root,
        "view_dir": view_dir,
        "originals_dir": originals_dir,
        "archive_path": archive_path,
        "config": config,
        "assignment": assignment,
        "manifest": manifest,
    }


def _collect_dataset_members(dataset_dir: Path) -> dict[str, str]:
    result: dict[str, str] = {}
    for root_str, _, filenames in os.walk(dataset_dir):
        root_p = Path(root_str)
        for fname in filenames:
            if fname == "view.json":
                continue
            fp = root_p / fname
            result[fp.relative_to(dataset_dir).as_posix()] = digest_file(fp)
    return result


def test_local_view_hit_does_zero_zip_work_and_matches_archive_fallback_identically(
    tmp_path,
):
    fx = _create_frozen_view_and_archive(tmp_path)
    download_calls = []

    def archive_dl(url, dst, sha, limit, exact):
        download_calls.append(url)
        shutil.copyfile(fx["archive_path"], dst)
        return dst.stat().st_size

    local_metrics = load_frozen_dataset_view(
        assignment=fx["assignment"],
        config=fx["config"],
        destination=tmp_path / "run-local" / "dataset",
        archive_downloader=archive_dl,
        holder_id="local-run-1",
    )
    assert local_metrics.mode == "local_readonly_view"
    assert local_metrics.zip_downloads == 0
    assert local_metrics.zip_extracts == 0
    assert local_metrics.bytes_downloaded == 0
    assert local_metrics.bytes_reused_local > 0
    assert local_metrics.verified_members == 3
    assert local_metrics.pin_id is not None
    assert download_calls == []

    remote_assignment = {**fx["assignment"], "remote_executor": True}
    archive_metrics = load_frozen_dataset_view(
        assignment=remote_assignment,
        config=fx["config"],
        destination=tmp_path / "run-remote" / "dataset",
        archive_downloader=archive_dl,
    )
    assert archive_metrics.mode == "archive_fallback"
    assert archive_metrics.zip_downloads == 1
    assert archive_metrics.zip_extracts == 1
    assert archive_metrics.bytes_downloaded == fx["archive_path"].stat().st_size
    assert archive_metrics.fallback_reason == "remote_executor"
    assert len(download_calls) == 1

    assert local_metrics.splits == archive_metrics.splits
    assert _collect_dataset_members(
        local_metrics.dataset_dir
    ) == _collect_dataset_members(archive_metrics.dataset_dir)
    assert release_view_pin(fx["store_root"], local_metrics.pin_id) is True


def test_fallback_when_local_view_missing_on_host(tmp_path):
    fx = _create_frozen_view_and_archive(tmp_path)
    missing_assignment = {
        **fx["assignment"],
        "local_dataset_view": {
            "store_root": str(fx["store_root"]),
            "view_path": str(
                fx["store_root"] / "views" / "proj-local" / "does-not-exist"
            ),
        },
    }

    def archive_dl(_url, dst, _sha, _limit, _exact):
        shutil.copyfile(fx["archive_path"], dst)
        return dst.stat().st_size

    metrics = load_frozen_dataset_view(
        assignment=missing_assignment,
        config=fx["config"],
        destination=tmp_path / "fallback" / "dataset",
        archive_downloader=archive_dl,
    )
    assert metrics.mode == "archive_fallback"
    assert metrics.fallback_reason == "local_view_missing"
    assert metrics.zip_downloads == 1
    assert metrics.zip_extracts == 1

    no_archive_assignment = {
        k: v for k, v in missing_assignment.items() if k != "dataset_url"
    }
    with pytest.raises(LocalViewUnavailableError):
        load_frozen_dataset_view(
            assignment=no_archive_assignment,
            config=fx["config"],
            destination=tmp_path / "fallback2" / "dataset",
        )


def test_security_failures_reject_without_silent_fallback(tmp_path):
    fx1 = _create_frozen_view_and_archive(tmp_path / "case1")
    target_img = fx1["view_dir"] / "images" / "train" / "task-1.png"
    os.chmod(target_img, 0o600)
    target_img.write_bytes(b"TAMPERED-BYTES-SAME-LENGTH")
    with pytest.raises(LocalViewSecurityError):
        load_frozen_dataset_view(
            assignment=fx1["assignment"],
            config=fx1["config"],
            destination=tmp_path / "out1",
        )

    fx2 = _create_frozen_view_and_archive(tmp_path / "case2")
    outside = tmp_path / "secret.txt"
    outside.write_text("secret", encoding="utf-8")
    (fx2["view_dir"] / "images" / "train" / "evil.png").symlink_to(outside)
    with pytest.raises(LocalViewSecurityError):
        load_frozen_dataset_view(
            assignment=fx2["assignment"],
            config=fx2["config"],
            destination=tmp_path / "out2",
        )

    fx3 = _create_frozen_view_and_archive(tmp_path / "case3")
    escaped_assignment = {
        **fx3["assignment"],
        "local_dataset_view": {
            "store_root": str(tmp_path / "case3" / "other-store"),
            "view_path": str(fx3["view_dir"]),
        },
    }
    (tmp_path / "case3" / "other-store").mkdir(parents=True)
    with pytest.raises(LocalViewSecurityError):
        load_frozen_dataset_view(
            assignment=escaped_assignment,
            config=fx3["config"],
            destination=tmp_path / "out3",
        )

    fx4 = _create_frozen_view_and_archive(
        tmp_path / "case4", root_handle="root-revoked"
    )
    (fx4["store_root"] / "revoked_roots.json").write_text(
        json.dumps(
            {
                "schema": 1,
                "roots": {
                    "root-revoked": {"revoked_all": False, "revoked_revisions": [1]}
                },
            }
        ),
        encoding="utf-8",
    )
    with pytest.raises(LocalViewSecurityError):
        load_frozen_dataset_view(
            assignment=fx4["assignment"],
            config=fx4["config"],
            destination=tmp_path / "out4",
        )


def test_repeat_training_with_interruption_and_recovery_from_same_frozen_view(tmp_path):
    fx = _create_frozen_view_and_archive(tmp_path)

    run1 = load_frozen_dataset_view(
        assignment=fx["assignment"],
        config=fx["config"],
        destination=tmp_path / "run1",
        holder_id="attempt-1",
    )
    assert run1.mode == "local_readonly_view"
    assert run1.zip_downloads == 0
    assert run1.pin_id is not None
    assert release_view_pin(fx["store_root"], run1.pin_id) is True

    (fx["originals_dir"] / "task-1.png").write_bytes(b"mutated-original")
    (fx["originals_dir"] / "task-2.png").unlink()

    run2 = load_frozen_dataset_view(
        assignment=fx["assignment"],
        config=fx["config"],
        destination=tmp_path / "run2",
        holder_id="attempt-2",
        lease_seconds=30.0,
    )
    assert run2.mode == "local_readonly_view"
    assert run2.zip_downloads == 0
    assert run2.splits == run1.splits
    assert run2.pin_id is not None

    pin_file = fx["store_root"] / "pins" / f"{run2.pin_id}.json"
    assert pin_file.is_file()
    before_exp = json.loads(pin_file.read_text(encoding="utf-8"))["expires_at"]
    renew_view_pin(fx["store_root"], run2.pin_id, lease_seconds=600.0)
    after_exp = json.loads(pin_file.read_text(encoding="utf-8"))["expires_at"]
    assert after_exp > before_exp

    recovery = load_frozen_dataset_view(
        assignment=fx["assignment"],
        config=fx["config"],
        destination=tmp_path / "run2-recovery",
        holder_id="attempt-2-recovery",
    )
    assert recovery.mode == "local_readonly_view"
    assert recovery.zip_downloads == 0
    assert recovery.splits == run1.splits
    assert _collect_dataset_members(recovery.dataset_dir) == _collect_dataset_members(
        run1.dataset_dir
    )
    assert release_view_pin(fx["store_root"], run2.pin_id) is True
    assert release_view_pin(fx["store_root"], recovery.pin_id) is True
