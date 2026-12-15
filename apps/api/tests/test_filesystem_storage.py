"""Unit tests for app.services.filesystem_storage delegation to yoao-filesystem-read."""

from __future__ import annotations

import pytest
import yoao_filesystem_read

from app.config import settings
from app.services import filesystem_storage as fs


def test_reexports_shared_exception_and_helpers():
    assert fs.FilesystemStorageError is yoao_filesystem_read.FilesystemStorageError
    assert fs.relative_path is yoao_filesystem_read.relative_path
    assert fs.host_identity is yoao_filesystem_read.host_identity
    assert fs.file_observation is yoao_filesystem_read.file_observation
    assert fs.MAX_ENTRIES == yoao_filesystem_read.MAX_ENTRIES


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

    obs = fs.file_observation(sample.stat())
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
