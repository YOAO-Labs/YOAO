"""Unit tests for unified verified media input staging across all 5 D1d-3 consumers.

Covers:
- media_process.verified_media_input (/proc/self/fd fast path + private 0700/0600 bounded staging)
- media_process.read_at (pread + seek/read/restore fallback)
- media_process._decoder_args & run_process (.exe tool resolution, policy options, staged input)
- content_snapshot._inspect_video
- ordinary_thumbnails._encode
- workers/media._pyramid_dimensions_from_stage
- workers/image_pyramid._build_generation
"""

from __future__ import annotations

import hashlib
import io
import json
import os
from pathlib import Path
import stat
import sys
import tempfile
import threading
from types import SimpleNamespace
import uuid

from PIL import Image
import pytest

from app.services import content_snapshot, media_process, ordinary_thumbnails
from app.services.image_pyramid import ImagePyramidError


def _make_stage(tmp_path: Path, payload: bytes, *, filename: str = "stage.bin"):
    f = tempfile.TemporaryFile(mode="w+b", dir=tmp_path)
    f.write(payload)
    f.flush()
    f.seek(0)
    return SimpleNamespace(
        file=f,
        size=len(payload),
        sha256=hashlib.sha256(payload).hexdigest(),
        name=filename,
    )


def _make_png_bytes(width: int = 32, height: int = 24) -> bytes:
    img = Image.new("RGB", (width, height), color=(12, 128, 220))
    buf = io.BytesIO()
    img.save(buf, format="PNG")
    return buf.getvalue()


def test_verified_media_input_fast_path_and_private_staging_fallback(
    monkeypatch, tmp_path
):
    payload = b"\x00\x00\x00\x18ftypmp42" + b"A" * 1024
    stage = _make_stage(tmp_path, payload)
    try:
        if sys.platform == "linux":
            with media_process.verified_media_input(stage) as inp:
                assert inp.is_staged_copy is False
                assert inp.staged_bytes == 0
                assert inp.pass_fds == (stage.file.fileno(),)
                assert str(inp.path) == f"/proc/self/fd/{stage.file.fileno()}"

        stage_root = tmp_path / "private_stage"
        quota = media_process._MediaInputQuota(limit_bytes=len(payload) * 2)
        monkeypatch.setattr(media_process, "_proc_fd_usable", lambda _fd: False)

        with media_process.verified_media_input(
            stage, temp_dir=stage_root, quota=quota
        ) as inp:
            assert inp.is_staged_copy is True
            assert inp.pass_fds == ()
            assert inp.staged_bytes == len(payload)
            assert inp.sha256 == stage.sha256
            assert inp.path.parent == stage_root
            assert inp.path.read_bytes() == payload
            assert quota.used_bytes == len(payload)
            if os.name == "posix":
                assert stat.S_IMODE(stage_root.stat().st_mode) == 0o700
                assert stat.S_IMODE(inp.path.stat().st_mode) == 0o600
            staged_path = inp.path

        assert not staged_path.exists()
        assert quota.used_bytes == 0

        with pytest.raises(RuntimeError, match="boom"):
            with media_process.verified_media_input(
                stage, temp_dir=stage_root, quota=quota
            ) as inp:
                staged_path = inp.path
                assert staged_path.exists()
                raise RuntimeError("boom")
        assert not staged_path.exists()
        assert quota.used_bytes == 0

        tiny_quota = media_process._MediaInputQuota(limit_bytes=len(payload) - 1)
        with pytest.raises(ValueError, match="media_input_stage_quota_exceeded"):
            with media_process.verified_media_input(
                stage, temp_dir=stage_root, quota=tiny_quota
            ):
                pass
        assert tiny_quota.used_bytes == 0

        stop = threading.Event()
        stop.set()
        with pytest.raises(ValueError, match="media_input_stage_cancelled"):
            with media_process.verified_media_input(
                stage, temp_dir=stage_root, quota=quota, stop=stop
            ):
                pass
        assert list(stage_root.iterdir()) == []
        assert quota.used_bytes == 0

        bad_stage = SimpleNamespace(file=stage.file, size=stage.size, sha256="0" * 64)
        with pytest.raises(ValueError, match="media_input_content_mismatch"):
            with media_process.verified_media_input(
                bad_stage, temp_dir=stage_root, quota=quota
            ):
                pass
        assert list(stage_root.iterdir()) == []
        assert quota.used_bytes == 0
    finally:
        stage.file.close()


def test_reclaim_stale_media_stages(tmp_path):
    stage_dir = tmp_path / "reclaim"
    stage_dir.mkdir(mode=0o700)
    stale = stage_dir / f"{media_process._STAGE_PREFIX}999-old.bin"
    stale.write_bytes(b"stale")
    old_time = stale.stat().st_mtime - 7200
    os.utime(stale, (old_time, old_time))

    fresh = stage_dir / f"{media_process._STAGE_PREFIX}999-fresh.bin"
    fresh.write_bytes(b"fresh")

    removed = media_process.reclaim_stale_media_stages(stage_dir, max_age_seconds=3600)
    assert removed == 1
    assert not stale.exists()
    assert fresh.exists()


def test_read_at_pread_and_seek_fallback_and_windows_exe_tool_policy(
    monkeypatch, tmp_path
):
    payload = b"\x00\x00\x00\x18ftypmp42" + b"B" * 128
    stage = _make_stage(tmp_path, payload)
    try:
        fd = stage.file.fileno()
        os.lseek(fd, 7, os.SEEK_SET)
        assert media_process.read_at(fd, 8, 0) == payload[:8]
        assert os.lseek(fd, 0, os.SEEK_CUR) == 7

        monkeypatch.setattr(media_process.os, "pread", None, raising=False)
        assert media_process.read_at(fd, 8, 4) == payload[4:12]
        assert os.lseek(fd, 0, os.SEEK_CUR) == 7

        monkeypatch.setattr(media_process, "_proc_fd_usable", lambda _fd: False)
        with media_process.verified_media_input(stage, temp_dir=tmp_path / "s") as inp:
            assert inp.pass_fds == ()
            cmd = media_process._decoder_args(
                [
                    r"C:\tools\ffmpeg.exe",
                    "-y",
                    "-i",
                    str(inp.path),
                    str(tmp_path / "out.webp"),
                ],
                (),
                verified_input=inp,
            )
            assert cmd[0] == r"C:\tools\ffmpeg.exe"
            assert "-protocol_whitelist" in cmd
            assert "file" in cmd
            assert "-enable_drefs" in cmd
            assert "-use_absolute_path" in cmd

            with pytest.raises(ValueError, match="video_decoder_input_invalid"):
                media_process._decoder_args(
                    ["python.exe", "-i", str(inp.path)], (), verified_input=inp
                )
            with pytest.raises(ValueError, match="video_decoder_input_invalid"):
                media_process._decoder_args(
                    ["ffprobe.exe", "-protocol_whitelist", "http", str(inp.path)],
                    (),
                    verified_input=inp,
                )
    finally:
        stage.file.close()


def test_content_snapshot_inspect_video_uses_verified_staging_and_cleans_up(
    monkeypatch, tmp_path
):
    payload = b"\x00\x00\x00\x18ftypmp42" + b"V" * 256
    stage = _make_stage(tmp_path, payload)
    seen_commands: list[list[str]] = []
    seen_staged_paths: list[Path] = []
    stage_dir = tmp_path / "video-stage"

    monkeypatch.setattr(media_process, "_proc_fd_usable", lambda _fd: False)
    monkeypatch.setattr(media_process, "_default_stage_root", lambda: stage_dir)

    fake_probe_out = json.dumps(
        {
            "streams": [
                {
                    "codec_type": "video",
                    "codec_name": "h264",
                    "width": 640,
                    "height": 480,
                    "avg_frame_rate": "30/1",
                }
            ],
            "format": {"format_name": "mov,mp4,m4a,3gp,3g2,mj2", "duration": "2.5"},
        }
    ).encode("utf-8")

    class FakePopen:
        def __init__(self, cmd, **kwargs):
            seen_commands.append(cmd)
            seen_staged_paths.append(Path(cmd[-1]))
            assert "pass_fds" not in kwargs
            assert "-protocol_whitelist" in cmd
            assert Path(cmd[-1]).is_file()
            self.returncode = 0
            self.stdout = None
            self.stderr = None

        def communicate(self, timeout=None):
            return fake_probe_out, b""

        def poll(self):
            return self.returncode

        def kill(self):
            pass

        def wait(self):
            return self.returncode

    monkeypatch.setattr(content_snapshot.subprocess, "Popen", FakePopen)
    try:
        info = content_snapshot._inspect_video(
            stage.file, lambda: None, filename="clip.mp4"
        )
        assert info["codec"] == "h264"
        assert info["container"] == "mp4"
        assert info["width"] == 640
        assert len(seen_staged_paths) == 1
        assert not seen_staged_paths[0].exists()
    finally:
        stage.file.close()


def test_ordinary_thumbnails_encode_without_proc_self_fd(monkeypatch, tmp_path):
    png = _make_png_bytes(48, 32)
    stage = _make_stage(tmp_path, png)
    stage_dir = tmp_path / "thumb-stage"
    monkeypatch.setattr(media_process, "_proc_fd_usable", lambda _fd: False)
    monkeypatch.setattr(media_process, "_default_stage_root", lambda: stage_dir)

    seen_paths: list[Path] = []

    def fake_encode(path: Path):
        seen_paths.append(path)
        assert path.parent == stage_dir
        assert not str(path).startswith("/proc/self/fd/")
        with Image.open(path) as img:
            assert img.size == (48, 32)
        return b"webp-bytes", "LEHV6nWB2yk8pyo0adR*.7kCMdnj"

    try:
        body, bh = ordinary_thumbnails._encode(
            stage, fake_encode, inspect_dimensions=True
        )
        assert body == b"webp-bytes"
        assert bh
        assert len(seen_paths) == 1
        assert not seen_paths[0].exists()
    finally:
        stage.file.close()


def test_media_worker_pyramid_dimensions_uses_verified_media_input_and_cleans_up(
    monkeypatch, tmp_path
):
    from app.workers import media as media_worker

    png = _make_png_bytes(120, 80)
    stage = _make_stage(tmp_path, png)
    stage_dir = tmp_path / "pyvips-dim-stage"
    monkeypatch.setattr(media_process, "_proc_fd_usable", lambda _fd: False)
    monkeypatch.setattr(media_process, "_default_stage_root", lambda: stage_dir)

    seen_paths: list[Path] = []

    class FakeVipsImage:
        width = 120
        height = 80

        def get_typeof(self, name):
            return 1 if name == "orientation" else 0

        def get(self, name):
            return 6

    class FakePyvips:
        class Image:
            @staticmethod
            def new_from_file(path, **_kwargs):
                p = Path(path)
                seen_paths.append(p)
                assert p.is_file()
                assert not path.startswith("/proc/self/fd/")
                return FakeVipsImage()

        @staticmethod
        def cache_set_max(_n):
            pass

        @staticmethod
        def cache_set_max_mem(_n):
            pass

        @staticmethod
        def cache_set_max_files(_n):
            pass

    monkeypatch.setitem(sys.modules, "pyvips", FakePyvips)
    try:
        dims = media_worker._pyramid_dimensions_from_stage(stage)
        assert dims == (80, 120)
        assert len(seen_paths) == 1
        assert not seen_paths[0].exists()
    finally:
        stage.file.close()


def test_image_pyramid_build_generation_uses_verified_media_input_and_cleans_up(
    monkeypatch, tmp_path
):
    from contextlib import contextmanager
    from app.workers import image_pyramid as pyramid_worker

    png = _make_png_bytes(64, 64)
    stage = _make_stage(tmp_path, png)
    monkeypatch.setattr(media_process, "_proc_fd_usable", lambda _fd: False)

    work_dir = tmp_path / "pyramid-work"
    work_dir.mkdir(mode=0o700)

    @contextmanager
    def fake_native_stage():
        yield work_dir

    seen_source_paths: list[Path] = []

    def fake_generate_local(source_path: Path, output_dir: Path, *, owner, deadline):
        seen_source_paths.append(source_path)
        assert source_path.is_file()
        assert source_path.parent == work_dir / "input"
        assert not str(source_path).startswith("/proc/self/fd/")
        raise ImagePyramidError("decode_failed")

    monkeypatch.setattr(pyramid_worker, "_generate_local", fake_generate_local)
    owner = SimpleNamespace(source=SimpleNamespace(sha256=stage.sha256))
    try:
        with pytest.raises(ImagePyramidError) as exc_info:
            pyramid_worker._build_generation(
                storage=None,  # type: ignore[arg-type]
                owner=owner,  # type: ignore[arg-type]
                asset_id=uuid.uuid4(),
                generation_number=1,
                expected_source_size=stage.size,
                stage=stage,
                output=None,
                native_stage=fake_native_stage(),
            )
        assert exc_info.value.code == "decode_failed"
        assert len(seen_source_paths) == 1
        assert not seen_source_paths[0].exists()
    finally:
        stage.file.close()


def test_video_derivatives_and_export_probe_use_verified_staging_without_proc_fd(
    monkeypatch, tmp_path
):
    from app.services.exporting import video_probe
    from app.workers import media_derivatives
    from app.workers.media_frames import extract_video_frame_image

    payload = b"\x00\x00\x00\x18ftypmp42" + b"\x00" * 256
    video_file = tmp_path / "clip.mp4"
    video_file.write_bytes(payload)
    stage_dir = tmp_path / "video-stage"
    monkeypatch.setattr(media_process, "_proc_fd_usable", lambda _fd: False)
    monkeypatch.setattr(media_process, "_default_stage_root", lambda: stage_dir)

    seen_commands: list[list[str]] = []
    seen_stage_paths: list[Path] = []

    class FakeProc:
        def __init__(self, stdout_bytes: bytes):
            self.returncode = 0
            self.stdout = io.BytesIO(stdout_bytes)
            self.stderr = io.BytesIO(b"")
            self.stdin = None
            self._stdout_bytes = stdout_bytes

        def communicate(self, _input=None, timeout=None):
            return self._stdout_bytes.decode("utf-8"), ""

        def poll(self):
            return self.returncode

        def wait(self, timeout=None):
            return self.returncode

        def kill(self):
            pass

    def fake_popen(cmd, **kwargs):
        assert "pass_fds" not in kwargs
        seen_commands.append(list(cmd))
        assert "-protocol_whitelist" in cmd
        assert cmd[cmd.index("-protocol_whitelist") + 1] == "file"
        assert "-format_whitelist" in cmd
        assert "-f" in cmd and cmd[cmd.index("-f") + 1] == "mov"
        if "-i" in cmd:
            staged = Path(cmd[cmd.index("-i") + 1])
        else:
            staged = Path(cmd[-1])
        assert not str(staged).startswith("/proc/self/fd/")
        assert staged.is_file()
        assert staged.parent == stage_dir
        seen_stage_paths.append(staged)
        if "-show_packets" in cmd:
            out = json.dumps(
                {
                    "packets": [
                        {
                            "pts_time": "0.000",
                            "dts_time": "0.000",
                            "duration_time": "0.100",
                            "size": "120",
                            "pos": "0",
                            "flags": "K_",
                        }
                    ]
                }
            ).encode("utf-8")
        else:
            out = json.dumps(
                {
                    "streams": [
                        {
                            "codec_type": "video",
                            "codec_name": "h264",
                            "width": 320,
                            "height": 240,
                            "avg_frame_rate": "10/1",
                            "r_frame_rate": "10/1",
                            "nb_read_frames": "1",
                            "duration": "0.100000",
                        }
                    ],
                    "format": {"duration": "0.100000"},
                }
            ).encode("utf-8")
        return FakeProc(out)

    monkeypatch.setattr(media_process.subprocess, "Popen", fake_popen)

    samples = media_derivatives._samples(video_file, 0)
    assert len(samples) == 1
    assert samples[0]["frame_index"] == 0
    assert not seen_stage_paths[-1].exists()

    with video_file.open("rb") as f:
        stage = SimpleNamespace(file=f, size=len(payload), sha256=None)
        with media_process.verified_media_input(stage, temp_dir=stage_dir) as mi:
            assert mi.is_staged_copy is True
            assert mi.pass_fds == ()
            extract_video_frame_image(
                mi.path, tmp_path / "frame.webp", 0, 160, verified_input=mi
            )
            assert any("-vf" in cmd for cmd in seen_commands)

    def fake_capture(command, descriptors, *, verified_input=None):
        assert descriptors == ()
        assert verified_input is not None
        assert verified_input.is_staged_copy is True
        resolved = media_process._decoder_args(
            command, descriptors, verified_input=verified_input
        )
        assert "-protocol_whitelist" in resolved
        assert not resolved[-1].startswith("/proc/self/fd/")
        assert Path(resolved[-1]).is_file()
        return json.dumps(
            {
                "streams": [
                    {
                        "codec_type": "video",
                        "codec_name": "h264",
                        "width": 320,
                        "height": 240,
                        "avg_frame_rate": "10/1",
                        "r_frame_rate": "10/1",
                        "nb_read_frames": "5",
                        "duration": "0.500000",
                    }
                ],
                "format": {"duration": "0.500000"},
            }
        ).encode("utf-8")

    monkeypatch.setattr(video_probe, "_capture", fake_capture)
    with video_file.open("rb") as f:
        res = video_probe.inspect(f)
    assert res["video"]["frame_count"] == 5
    assert res["video"]["codec"] == "h264"
    assert list(stage_dir.iterdir()) == []
    assert media_process._media_stage_quota.used_bytes == 0


def test_image_pyramid_resolve_srgb_profile_includes_macos_colorsync(monkeypatch):
    import platform
    from app.services import assets_images
    from app.workers import image_pyramid

    if platform.system() == "Darwin":
        resolved = image_pyramid._resolve_srgb_profile()
        assert Path(resolved).is_file()
        assert Path(assets_images._executor_srgb_profile()).is_file()
    else:
        seen: list[str] = []

        def fake_is_file(self):
            seen.append(str(self))
            return str(self) == "/System/Library/ColorSync/Profiles/sRGB Profile.icc"

        monkeypatch.setattr(Path, "is_file", fake_is_file)
        assert (
            image_pyramid._resolve_srgb_profile()
            == "/System/Library/ColorSync/Profiles/sRGB Profile.icc"
        )
        assert (
            assets_images._executor_srgb_profile()
            == "/System/Library/ColorSync/Profiles/sRGB Profile.icc"
        )
        assert "/System/Library/ColorSync/Profiles/sRGB Profile.icc" in seen


def test_image_pyramid_resolve_srgb_profile_includes_windows_system_color(monkeypatch):
    from app.workers import image_pyramid

    monkeypatch.setattr(image_pyramid.sys, "platform", "win32")
    monkeypatch.setenv("SystemRoot", r"C:\Windows")
    expected = str(
        Path(r"C:\Windows")
        / "System32"
        / "spool"
        / "drivers"
        / "color"
        / "sRGB Color Space Profile.icm"
    )
    monkeypatch.setattr(Path, "is_file", lambda self: str(self) == expected)
    assert image_pyramid._resolve_srgb_profile() == expected


def test_prepare_windows_libvips_dll_path_registers_and_prepends_path_idempotently(
    monkeypatch, tmp_path
):
    dll_dir = tmp_path / "media-lib"
    dll_dir.mkdir()
    handles: list[object] = []
    registered: set[str] = set()
    added: list[str] = []

    def fake_add_dll_directory(path_str: str):
        added.append(path_str)
        return ("cookie", path_str)

    monkeypatch.setattr(media_process.sys, "platform", "win32")
    monkeypatch.setattr(media_process, "_WINDOWS_DLL_DIR_HANDLES", handles)
    monkeypatch.setattr(media_process, "_WINDOWS_DLL_DIRS_REGISTERED", registered)
    monkeypatch.setattr(
        media_process.os, "add_dll_directory", fake_add_dll_directory, raising=False
    )
    monkeypatch.setenv("YOAO_LIBVIPS_DIR", str(dll_dir))
    monkeypatch.setenv("PATH", f"/usr/bin{os.pathsep}/bin")

    media_process.prepare_windows_libvips_dll_path()
    media_process.prepare_windows_libvips_dll_path()

    resolved = os.path.abspath(str(dll_dir))
    assert added == [resolved]
    assert handles == [("cookie", resolved)]
    path_parts = os.environ["PATH"].split(os.pathsep)
    assert path_parts[0] == resolved
    assert path_parts.count(resolved) == 1


def test_runtime_manifest_propagates_windows_libvips_dir_into_path(monkeypatch):
    from app.assembly import runtime_manifest

    monkeypatch.setattr(runtime_manifest.sys, "platform", "win32")
    env = runtime_manifest.build_manifest_service_env(
        "celery-worker-image-pyramid",
        {
            "PATH": r"C:\Windows\System32;C:\Windows",
            "YOAO_LIBVIPS_DIR": r"C:\YOAO\runtime\media\lib",
        },
    )
    assert env["YOAO_LIBVIPS_DIR"] == r"C:\YOAO\runtime\media\lib"
    assert env["PATH"].startswith(r"C:\YOAO\runtime\media\lib;")
    assert env["PATH"].split(";").count(r"C:\YOAO\runtime\media\lib") == 1
