"""Unit tests for yoao_filesystem_read.stage bounded reads and extended budgets."""

from __future__ import annotations

from contextlib import contextmanager
import hashlib
import io
import os
from pathlib import Path
import subprocess
import threading

import pytest

from yoao_filesystem_read.roots import FilesystemStorageError
from yoao_filesystem_read.stage import (
    HARD_MAX_BYTES,
    HARD_MAX_SECONDS,
    MAX_BYTES,
    MAX_SECONDS,
    stage_content,
)


def _memory_factory(payload: bytes, *, reported_size: int | None = None):
    size = len(payload) if reported_size is None else reported_size

    @contextmanager
    def _open():
        yield io.BytesIO(payload), {"size": size}

    return _open


def test_default_limits_stay_strict_for_images(tmp_path):
    with pytest.raises(FilesystemStorageError) as exc:
        stage_content(
            _memory_factory(b"x"),
            max_bytes=MAX_BYTES + 1,
            directory=tmp_path,
        )
    assert exc.value.code == "content_read_invalid"

    with pytest.raises(FilesystemStorageError) as exc:
        stage_content(
            _memory_factory(b"x"),
            timeout_seconds=MAX_SECONDS + 1,
            directory=tmp_path,
        )
    assert exc.value.code == "content_read_invalid"


def test_extended_budget_allows_large_bounded_reads_and_enforces_exact_plus_one(
    tmp_path,
):
    payload = b"ABCD" * (1024 * 256)
    seen_chunks: list[int] = []
    stage = stage_content(
        _memory_factory(payload),
        expected_sha256=hashlib.sha256(payload).hexdigest(),
        expected_size=len(payload),
        max_bytes=len(payload),
        timeout_seconds=30,
        directory=tmp_path,
        budget_max_bytes=128 * 1024 * 1024,
        budget_max_seconds=60,
        on_chunk=seen_chunks.append,
    )
    try:
        assert stage.size == len(payload)
        assert stage.sha256 == hashlib.sha256(payload).hexdigest()
        assert seen_chunks and seen_chunks[-1] == len(payload)
    finally:
        stage.close()

    with pytest.raises(FilesystemStorageError) as exc:
        stage_content(
            _memory_factory(payload + b"Z"),
            max_bytes=len(payload),
            timeout_seconds=30,
            directory=tmp_path,
            budget_max_bytes=len(payload),
            budget_max_seconds=60,
        )
    assert exc.value.code == "content_too_large"

    with pytest.raises(FilesystemStorageError) as exc:
        stage_content(
            _memory_factory(b"x"),
            max_bytes=HARD_MAX_BYTES + 1,
            directory=tmp_path,
            budget_max_bytes=HARD_MAX_BYTES + 1,
        )
    assert exc.value.code == "content_read_invalid"

    with pytest.raises(FilesystemStorageError) as exc:
        stage_content(
            _memory_factory(b"x"),
            timeout_seconds=HARD_MAX_SECONDS + 1,
            directory=tmp_path,
            budget_max_seconds=HARD_MAX_SECONDS + 1,
        )
    assert exc.value.code == "content_read_invalid"


def test_stop_event_aborts_and_closes_stage(tmp_path):
    stop = threading.Event()
    stop.set()
    with pytest.raises(FilesystemStorageError) as exc:
        stage_content(
            _memory_factory(b"hello"),
            stop=stop,
            directory=tmp_path,
        )
    assert exc.value.code == "content_read_timeout"


def test_cross_platform_root_and_relative_path_validation():
    from yoao_filesystem_read.roots import relative_path, validate_absolute_root

    assert (
        validate_absolute_root("/data/图片集/batch_1", platform_name="Linux")
        == "/data/图片集/batch_1"
    )
    assert (
        validate_absolute_root(r"C:\Users\Alice\图片集", platform_name="Windows")
        == r"C:\Users\Alice\图片集"
    )
    assert (
        validate_absolute_root("D:/datasets/sub", platform_name="Windows")
        == "D:/datasets/sub"
    )

    for bad_posix in (
        "/",
        "relative/path",
        "/a/../b",
        "/a/./b",
        "/a//b",
        "/a/b/",
        "/a\x00b",
    ):
        with pytest.raises(FilesystemStorageError) as exc:
            validate_absolute_root(bad_posix, platform_name="Linux")
        assert exc.value.code == "invalid_root_spec"

    for bad_win in (
        r"C:\\",
        "C:/",
        r"\\.\C:\data",
        r"\\?\C:\data",
        r"\??\C:\data",
        r"\\server\share\data",
        r"C:\data:ads",
        r"C:\data\..\escape",
        r"C:\data\CON",
        r"C:\data\nul.txt",
        "/unix/path",
        "relative",
    ):
        with pytest.raises(FilesystemStorageError) as exc:
            validate_absolute_root(bad_win, platform_name="Windows")
        assert exc.value.code == "invalid_root_spec"

    assert (
        relative_path("批次/照片_01.jpg", platform_name="Windows") == "批次/照片_01.jpg"
    )
    for bad_rel in ("sub/file.jpg:zone", "sub/COM1.png", "../escape", "a\\b"):
        with pytest.raises(FilesystemStorageError) as exc:
            relative_path(bad_rel, platform_name="Windows")
        assert exc.value.code == "invalid_relative_path"


def test_scan_identities_survive_nested_reads_and_reject_replacements(tmp_path):
    from yoao_filesystem_read import (
        RootSpec,
        capture_anchor,
        content_file,
        scan_directory,
    )

    root = tmp_path / "原图 目录"
    batch = root / "批次 01"
    batch.mkdir(parents=True)
    image = batch / "帧.bin"
    image.write_bytes(b"old")
    spec = RootSpec("frames", str(root))
    anchor = capture_anchor(spec)
    parent = scan_directory(spec, "", expected_anchor=anchor)
    [directory] = parent["entries"]
    listing = scan_directory(
        spec,
        batch.name,
        expected_anchor=anchor,
        expected_identity=directory["identity"],
    )
    [entry] = listing["entries"]

    def open_scanned():
        return content_file(
            spec,
            batch.name,
            image.name,
            expected_anchor=anchor,
            expected_source_identity=directory["identity"],
            expected={"identity": entry["identity"]},
        )

    with open_scanned() as (body, _):
        assert body.read() == b"old"
    image.rename(batch / "retained.bin")
    image.write_bytes(b"new")
    with pytest.raises(FilesystemStorageError) as exc:
        with open_scanned():
            pytest.fail("a replacement file was accepted")
    assert exc.value.code == "source_changed"

    batch.rename(root / "retained")
    batch.mkdir()
    with pytest.raises(FilesystemStorageError) as exc:
        scan_directory(
            spec,
            batch.name,
            expected_anchor=anchor,
            expected_identity=directory["identity"],
        )
    assert exc.value.code == "directory_identity_changed"


def test_safe_roots_chinese_long_paths_and_midpath_swap(tmp_path):
    from yoao_filesystem_read import (
        RootSpec,
        browse_directory,
        capture_anchor,
        content_file,
        probe_directory,
        scan_directory,
    )

    root = tmp_path / "数据集根目录_中文测试"
    deep = root.joinpath("批次_一", *(["子目录_" + "长路径" * 20] * 4), "前视相机")
    rel_dir = deep.relative_to(root).as_posix()
    if os.name == "nt":
        deep = Path("\\\\?\\" + str(deep))
    deep.mkdir(parents=True)
    sample = deep / "样本_001.bin"
    payload = b"0123456789abcdef-chinese-verified-bytes"
    sample.write_bytes(payload)

    outside = tmp_path / "outside.bin"
    outside.write_bytes(b"secret")
    if os.name == "nt":
        subprocess.run(
            ["cmd.exe", "/d", "/c", "mklink", "/J", "escape_dir", ".."],
            cwd=root,
            check=True,
        )
    else:
        (deep / "escape.bin").symlink_to(outside)
        (root / "escape_dir").symlink_to(tmp_path)
    spec = RootSpec("cn_root", str(root))
    anchor = capture_anchor(spec)

    probe = probe_directory(spec, f"{rel_dir}/样本_001.bin", expected_anchor=anchor)
    assert probe["ok"] is True
    assert probe["capabilities"]["list"] == "verified"
    assert probe["capabilities"]["read"] == "verified"
    assert probe["capabilities"]["range"] == "verified"

    names, has_more, _ = browse_directory(spec, "", expected_anchor=anchor, limit=10)
    assert names == ["批次_一"]
    assert has_more is False

    manifest = scan_directory(spec, rel_dir, expected_anchor=anchor)
    kinds = {entry["name"]: entry["kind"] for entry in manifest["entries"]}
    assert kinds["样本_001.bin"] == "file"
    if os.name != "nt":
        assert kinds["escape.bin"] == "symlink"
    with pytest.raises(FilesystemStorageError) as exc:
        with content_file(spec, "escape_dir", "outside.bin", expected_anchor=anchor):
            pytest.fail("a link outside the controlled root was accepted")
    assert exc.value.code == "symlink_rejected"

    stage_dir = tmp_path / "stage_state"
    stage_dir.mkdir(mode=0o700)
    staged = stage_content(
        lambda: content_file(spec, rel_dir, "样本_001.bin", expected_anchor=anchor),
        expected_sha256=hashlib.sha256(payload).hexdigest(),
        expected_size=len(payload),
        directory=stage_dir,
    )
    try:
        assert staged.size == len(payload)
        assert staged.file.read() == payload
    finally:
        staged.close()

    swap_dir = root / "swap_dir"
    swap_dir.mkdir()
    (swap_dir / "item.bin").write_bytes(b"before-swap")
    moved = root / "swap_dir_moved"
    if os.name == "nt":
        with content_file(spec, "swap_dir", "item.bin", expected_anchor=anchor) as (
            body,
            _,
        ):
            with pytest.raises(PermissionError):
                swap_dir.rename(moved)
            assert body.read() == b"before-swap"
        swap_dir.rename(moved)
        return

    with pytest.raises(FilesystemStorageError) as exc:
        with content_file(spec, "swap_dir", "item.bin", expected_anchor=anchor) as (
            body,
            _,
        ):
            assert body.read() == b"before-swap"
            swap_dir.rename(moved)
            swap_dir.mkdir()
            (swap_dir / "item.bin").write_bytes(b"before-swap")
    assert exc.value.code == "source_changed"

    from yoao_filesystem_read.roots import _open_beneath_macos_walk

    root_fd = os.open(root, os.O_RDONLY | os.O_DIRECTORY | os.O_CLOEXEC)
    try:
        fd = _open_beneath_macos_walk(
            root_fd, f"{rel_dir}/样本_001.bin", directory=False
        )
        try:
            assert os.read(fd, 128) == payload
        finally:
            os.close(fd)

        with pytest.raises(FilesystemStorageError) as exc:
            _open_beneath_macos_walk(root_fd, f"{rel_dir}/escape.bin", directory=False)
        assert exc.value.code == "symlink_rejected"

        with pytest.raises(FilesystemStorageError) as exc:
            _open_beneath_macos_walk(root_fd, "escape_dir/outside.bin", directory=False)
        assert exc.value.code == "symlink_rejected"
    finally:
        os.close(root_fd)


def test_unsupported_platform_never_falls_back_to_plain_open(monkeypatch, tmp_path):
    from yoao_filesystem_read import RootSpec, capture_anchor
    from yoao_filesystem_read import roots as roots_mod

    root = tmp_path / "root"
    root.mkdir()
    spec = RootSpec("local", str(root))

    monkeypatch.setattr(roots_mod, "_native", None)
    monkeypatch.setattr(roots_mod.platform, "system", lambda: "Plan9")
    with pytest.raises(FilesystemStorageError) as exc:
        capture_anchor(spec)
    assert exc.value.code == "safe_open_unsupported"


def test_macos_sip_root_prefix_and_host_identity_parity(monkeypatch, tmp_path):
    import platform
    import tempfile

    if platform.system() != "Darwin":
        pytest.skip("macOS SIP root prefix and bootsessionuuid check")

    from yoao_filesystem_read import (
        RootSpec,
        canonicalize_macos_sip_root,
        capture_anchor,
        host_identity,
        location_directory,
    )
    from yoao_filesystem_read import roots as roots_mod

    native_id = host_identity()
    assert native_id is not None and len(native_id) == 64

    saved_native = roots_mod._native
    monkeypatch.setattr(roots_mod, "_native", None)
    py_id = host_identity()
    assert py_id == native_id

    with tempfile.TemporaryDirectory() as raw_td:
        real_td = os.path.realpath(raw_td)
        assert canonicalize_macos_sip_root(raw_td) == real_td
        assert canonicalize_macos_sip_root("/tmp") == "/private/tmp"
        assert canonicalize_macos_sip_root("/var") == "/private/var"
        assert canonicalize_macos_sip_root("/etc") == "/private/etc"
        for invalid in (
            "/tmp/",
            "/var/",
            "/etc/",
            "///tmp/foo",
            "//var/foo",
            "/tmp/foo/",
            "/tmp/../etc",
        ):
            normalized = canonicalize_macos_sip_root(invalid)
            assert normalized == invalid
            with pytest.raises(FilesystemStorageError) as exc:
                RootSpec("invalid_sip", normalized)
            assert exc.value.code == "invalid_root_spec"
        user_symlink = os.path.join(raw_td, "user_link")
        os.symlink(real_td, user_symlink)
        inner_var = os.path.join(raw_td, "var")
        os.symlink(real_td, inner_var)

        for mode_native in (saved_native, None):
            monkeypatch.setattr(roots_mod, "_native", mode_native)
            a_raw = capture_anchor(RootSpec("sip_raw", raw_td))
            a_real = capture_anchor(RootSpec("sip_real", real_td))
            assert a_raw["root"] == a_real["root"]

            with pytest.raises(FilesystemStorageError) as exc:
                capture_anchor(RootSpec("bad_link", user_symlink))
            assert exc.value.code == "symlink_rejected"

            with pytest.raises(FilesystemStorageError) as exc:
                with location_directory(RootSpec("sip_raw", raw_td), "var"):
                    pass
            assert exc.value.code == "symlink_rejected"
