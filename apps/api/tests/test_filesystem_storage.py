"""Unit tests for app.services.filesystem_storage delegation to yoao-filesystem-read."""

from __future__ import annotations

import pytest

from app.config import settings
from app.services import filesystem_storage as fs


def test_root_not_configured_semantics(monkeypatch):
    monkeypatch.setattr(settings, "storage_filesystem_roots", {})
    config = {"root_handle": "missing", "relative_path": ""}

    with pytest.raises(fs.FilesystemStorageError) as exc_info:
        fs.capture_anchor(config)
    assert exc_info.value.code == "root_not_configured"

    probe = fs.probe_directory(config)
    assert probe["ok"] is False
    assert probe["code"] == "root_not_configured"
    assert probe["anchor"] is None
    assert probe["capabilities"]["list"] == "unknown"


def test_path_validation_precedes_root_lookup(monkeypatch):
    monkeypatch.setattr(settings, "storage_filesystem_roots", {})
    config = {"root_handle": "missing", "relative_path": ""}

    with pytest.raises(fs.FilesystemStorageError) as exc_info:
        with fs.location_directory(config, "../escape"):
            pass
    assert exc_info.value.code == "invalid_relative_path"

    with pytest.raises(fs.FilesystemStorageError) as exc_info:
        with fs.content_file(config, "", "", expected_anchor={}):
            pass
    assert exc_info.value.code == "invalid_relative_path"


def test_end_to_end_safe_read_and_symlink_rejection(monkeypatch, tmp_path):
    root = tmp_path / "root"
    sub = root / "batch"
    sub.mkdir(parents=True)
    sample = sub / "sample.bin"
    sample.write_bytes(b"0123456789abcdef0123456789")
    link = sub / "escape.bin"
    link.symlink_to(sample)

    monkeypatch.setattr(settings, "storage_filesystem_roots", {"local": str(root)})
    config = {"root_handle": "local", "relative_path": ""}

    anchor = fs.capture_anchor(config)
    probe = fs.probe_directory(config, "batch/sample.bin", expected_anchor=anchor)
    assert probe["ok"] is True
    assert probe["capabilities"]["list"] == "verified"
    assert probe["capabilities"]["read"] == "verified"
    assert probe["capabilities"]["range"] == "verified"

    names, has_more, digest = fs.browse_directory(
        config, "", expected_anchor=anchor, limit=10
    )
    assert names == ["batch"]
    assert has_more is False
    assert isinstance(digest, str)

    manifest = fs.scan_directory(config, "batch", expected_anchor=anchor)
    kinds = {entry["name"]: entry["kind"] for entry in manifest["entries"]}
    assert kinds == {"escape.bin": "symlink", "sample.bin": "file"}

    with fs.content_file(config, "batch", "sample.bin", expected_anchor=anchor) as (
        body,
        observation,
    ):
        assert body.read() == b"0123456789abcdef0123456789"
        assert observation["size"] == 26

    with pytest.raises(fs.FilesystemStorageError) as exc_info:
        with fs.content_file(config, "batch", "escape.bin", expected_anchor=anchor):
            pass
    assert exc_info.value.code == "symlink_rejected"

    sample_entry = next(e for e in manifest["entries"] if e["name"] == sample.name)
    obs = {
        key: sample_entry[key]
        for key in ("identity", "size", "mode", "mtime_ns", "ctime_ns")
    }
    with fs.content_file(
        config, "batch", "sample.bin", expected_anchor=anchor, expected=obs
    ) as (body, _):
        assert body.read(4) == b"0123"

    with pytest.raises(fs.FilesystemStorageError) as exc_info:
        with fs.content_file(
            config,
            "batch",
            "sample.bin",
            expected_anchor=anchor,
            expected={**obs, "size": 999},
        ):
            pass
    assert exc_info.value.code == "source_changed"

    sub_config = {"root_handle": "local", "relative_path": "batch"}
    sub_anchor = fs.capture_anchor(sub_config)
    with fs.content_file(sub_config, "", "sample.bin", expected_anchor=sub_anchor) as (
        body,
        _,
    ):
        assert body.read() == b"0123456789abcdef0123456789"

    with pytest.raises(fs.FilesystemStorageError) as exc_info:
        fs.scan_directory(sub_config, "", expected_anchor=anchor)
    assert exc_info.value.code == "root_identity_changed"


def test_dynamic_folder_grants_relocate_reverify_offline_and_anchor_mismatch(
    monkeypatch, tmp_path
):
    from app.services import dataset_source_sync, folder_grants

    state_dir = tmp_path / "host-state"
    grants_file = state_dir / "folder-grants.json"
    folder_a = tmp_path / "素材_A"
    folder_b = tmp_path / "素材_B"
    (folder_a / "sub").mkdir(parents=True)
    (folder_a / "sub" / "img_中文.bin").write_bytes(b"0123456789abcdef-alpha")
    folder_b.mkdir(parents=True)
    (folder_b / "beta.bin").write_bytes(b"0123456789abcdef-beta")

    monkeypatch.setattr(
        settings, "storage_filesystem_roots", {"static_root": str(folder_b)}
    )
    monkeypatch.setattr(settings, "storage_dynamic_grants_file", str(grants_file))
    folder_grants._invalidate_cache()

    g1 = folder_grants.grant_folder(
        str(folder_a), root_handle="dyn_photos", label="素材"
    )
    assert g1.grant_revision == 1
    assert g1.is_active is True
    assert fs.configured_root_handles() == ["dyn_photos", "static_root"]
    assert fs.configured_root_revisions() == {"dyn_photos": 1, "static_root": 1}

    cfg_v1 = {"root_handle": "dyn_photos", "relative_path": "", "grant_revision": 1}
    anchor = fs.capture_anchor(cfg_v1)
    assert anchor == g1.anchor

    probe = fs.probe_directory(cfg_v1, "sub/img_中文.bin", expected_anchor=anchor)
    assert probe["ok"] is True
    assert probe["grant_revision"] == 1
    assert probe["capabilities"]["read"] == "verified"

    with fs.content_file(cfg_v1, "sub", "img_中文.bin", expected_anchor=anchor) as (
        body,
        _,
    ):
        assert body.read() == b"0123456789abcdef-alpha"

    moved = tmp_path / "素材_A_offline"
    folder_a.rename(moved)
    rv_off = folder_grants.reverify_grants(root_handle="dyn_photos")
    assert rv_off["ok"] is False
    assert rv_off["results"][0]["status"] == "paused_offline"

    with pytest.raises(fs.FilesystemStorageError) as exc_info:
        fs.scan_directory(cfg_v1, "", expected_anchor=anchor)
    assert exc_info.value.code == "root_unavailable"
    assert getattr(exc_info.value, "storage_fault_category", None) == "root_unavailable"

    folder_a.mkdir()
    rv_mm = folder_grants.reverify_grants(root_handle="dyn_photos")
    assert rv_mm["ok"] is False
    assert rv_mm["results"][0]["status"] == "paused_anchor_mismatch"
    assert rv_mm["results"][0]["pause_reason"] == "root_identity_changed"
    with pytest.raises(fs.FilesystemStorageError) as exc_info:
        fs.scan_directory(cfg_v1, "", expected_anchor=anchor)
    assert exc_info.value.code == "root_identity_changed"

    folder_a.rmdir()
    moved.rename(folder_a)
    rv_ok = folder_grants.reverify_grants(root_handle="dyn_photos")
    assert rv_ok["ok"] is True
    assert rv_ok["results"][0]["status"] == "active"

    g2 = folder_grants.relocate_folder("dyn_photos", str(folder_b))
    assert g2.grant_revision == 2
    assert fs.configured_root_revisions()["dyn_photos"] == 2
    with pytest.raises(fs.FilesystemStorageError) as exc_info:
        fs.scan_directory(cfg_v1, "", expected_anchor=anchor)
    assert exc_info.value.code == "root_revision_changed"

    cfg_v2 = {"root_handle": "dyn_photos", "relative_path": "", "grant_revision": 2}
    anchor_v2 = fs.capture_anchor(cfg_v2)
    with fs.content_file(cfg_v2, "", "beta.bin", expected_anchor=anchor_v2) as (
        body,
        _,
    ):
        assert body.read() == b"0123456789abcdef-beta"

    assert {
        "root_grant_revoked",
        "root_authorization_required",
        "root_unavailable",
        "root_identity_changed",
        "root_revision_changed",
    }.issubset(dataset_source_sync.BLOCKING)


def test_revocation_drains_inflight_reads_and_evicts_playback_grants(
    monkeypatch, tmp_path
):
    from datetime import datetime, timezone
    import threading
    import time
    import uuid
    from types import SimpleNamespace

    from app.services import folder_grants, original_binary
    from app.workers import heartbeat

    state_dir = tmp_path / "host-state"
    grants_file = state_dir / "folder-grants.json"
    folder = tmp_path / "live_root"
    folder.mkdir()
    sample = folder / "frame.bin"
    sample.write_bytes(b"frame-bytes-0123456789")

    monkeypatch.setattr(settings, "storage_filesystem_roots", {"shared_h": str(folder)})
    monkeypatch.setattr(settings, "storage_dynamic_grants_file", str(grants_file))
    folder_grants._invalidate_cache()

    g1 = folder_grants.grant_folder(str(folder), root_handle="shared_h")
    cfg = {
        "root_handle": "shared_h",
        "relative_path": "",
        "grant_revision": g1.grant_revision,
    }
    anchor = fs.capture_anchor(cfg)

    worker_stub = SimpleNamespace(
        hostname="desktop-worker@local",
        use_queues=["default"],
        app=SimpleNamespace(
            conf=SimpleNamespace(worker_direct=True),
            tasks={t: object() for t in heartbeat.SCAN_REQUIRED_TASKS},
        ),
    )
    meta = heartbeat.extract_worker_metadata(worker_stub)
    assert meta["filesystem_roots"] == ["shared_h"]
    assert meta["filesystem_root_revisions"] == {"shared_h": 1}
    assert str(folder) not in str(meta)

    rec = heartbeat.WorkerHeartbeatRecord(
        node_id="desktop-worker@local",
        queues=frozenset({"default"}),
        direct_queue=True,
        tasks=frozenset(heartbeat.SCAN_REQUIRED_TASKS),
        filesystem_roots=frozenset({"shared_h"}),
        filesystem_root_revisions={"shared_h": 1},
        last_seen_at=datetime.now(timezone.utc),
    )
    assert heartbeat.is_scan_eligible_worker(
        rec, location_kind="filesystem", root_handle="shared_h", grant_revision=1
    )
    assert not heartbeat.is_scan_eligible_worker(
        rec, location_kind="filesystem", root_handle="shared_h", grant_revision=2
    )

    actor_id = uuid.uuid4()
    task_id = uuid.uuid4()
    content_id = uuid.uuid4()
    sha = "a" * 64
    resource = original_binary.Resource(kind="task", task_id=task_id)
    key = original_binary._grant_key(actor_id, resource, content_id, sha)
    with original_binary._grants_lock:
        original_binary._grants[key] = original_binary._PlaybackReadGrant(
            source=SimpleNamespace(content_id=content_id, sha256=sha),
            location_id=uuid.uuid4(),
            maintenance_revision=1,
            expires_at=time.monotonic() + 60.0,
            root_handle="shared_h",
            grant_revision=1,
        )
    assert (
        original_binary._lookup_read_grant(actor_id, resource, content_id, sha)
        is not None
    )

    entered = threading.Event()
    allow_exit = threading.Event()
    reader_errors: list[BaseException] = []

    def reader():
        try:
            with fs.content_file(cfg, "", "frame.bin", expected_anchor=anchor) as (
                body,
                _,
            ):
                assert body.read(5) == b"frame"
                entered.set()
                allow_exit.wait(timeout=5)
        except BaseException as exc:
            reader_errors.append(exc)

    thread = threading.Thread(target=reader)
    thread.start()
    assert entered.wait(timeout=5)
    assert folder_grants.active_read_count("shared_h", 1) == 1

    drain_result = folder_grants.revoke_and_drain(
        "shared_h", drain_timeout_seconds=0.05
    )
    assert drain_result["drained"] is False
    assert drain_result["remaining_readers"] == 1
    assert drain_result["grant_revision"] == 2

    assert (
        original_binary._lookup_read_grant(actor_id, resource, content_id, sha) is None
    )
    assert "shared_h" not in fs.configured_root_handles()

    allow_exit.set()
    thread.join(timeout=5)
    assert len(reader_errors) == 1
    assert isinstance(reader_errors[0], fs.FilesystemStorageError)
    assert reader_errors[0].code == "root_grant_revoked"
    assert folder_grants.active_read_count("shared_h") == 0

    with pytest.raises(fs.FilesystemStorageError) as exc_info:
        fs.capture_anchor(cfg)
    assert exc_info.value.code == "root_grant_revoked"

    g3 = folder_grants.grant_folder(str(folder), root_handle="shared_h")
    assert g3.grant_revision == 3
    assert fs.configured_root_revisions()["shared_h"] == 3
