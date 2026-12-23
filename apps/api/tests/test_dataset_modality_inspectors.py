"""Modality format capability matrix, byte-level point-cloud/calib/video inspectors, and stage quotas."""

from __future__ import annotations

from contextlib import contextmanager
import io
import shutil
import struct
import subprocess
import tempfile

import pytest

from app.services import content_snapshot as snapshots
from app.services.dataset_source_capabilities import (
    READ_BUDGETS,
    ReadBudget,
    classify_extension,
    is_file_kind_allowed_for_dataset,
)


def _headers(user_fixture) -> dict[str, str]:
    return {"Authorization": f"Bearer {user_fixture[1]}"}


def _memory_factory(payload: bytes):
    @contextmanager
    def _open():
        yield io.BytesIO(payload), {"size": len(payload)}

    return _open


def _make_binary_pcd(point_count: int = 3) -> bytes:
    header = (
        "# .PCD v0.7 - Point Cloud Data file format\n"
        "VERSION 0.7\n"
        "FIELDS x y z intensity\n"
        "SIZE 4 4 4 4\n"
        "TYPE F F F F\n"
        "COUNT 1 1 1 1\n"
        f"WIDTH {point_count}\n"
        "HEIGHT 1\n"
        f"POINTS {point_count}\n"
        "DATA binary\n"
    ).encode("ascii")
    body = b"".join(
        struct.pack("<ffff", float(i), 0.0, 1.0, 0.5) for i in range(point_count)
    )
    return header + body


def _make_binary_ply(vertex_count: int = 2) -> bytes:
    header = (
        "ply\n"
        "format binary_little_endian 1.0\n"
        f"element vertex {vertex_count}\n"
        "property float x\n"
        "property float y\n"
        "property float z\n"
        "end_header\n"
    ).encode("ascii")
    body = b"".join(
        struct.pack("<fff", float(i), 1.0, 2.0) for i in range(vertex_count)
    )
    return header + body


def _make_las(point_count: int = 4, *, compressed: bool = False) -> bytes:
    header = bytearray(227)
    header[0:4] = b"LASF"
    header[24] = 1
    header[25] = 2
    struct.pack_into("<H", header, 94, 227)
    struct.pack_into("<I", header, 96, 227)
    header[104] = (0 | 0x80) if compressed else 0
    struct.pack_into("<H", header, 105, 20)
    struct.pack_into("<I", header, 107, point_count)
    body = b"\x00" * (point_count * 20)
    return bytes(header) + body


@pytest.mark.asyncio
async def test_capabilities_endpoint_exposes_authoritative_matrix(
    httpx_client, super_admin
):
    resp = await httpx_client.get(
        "/api/v1/dataset-sources/capabilities", headers=_headers(super_admin)
    )
    assert resp.status_code == 200
    body = resp.json()
    by_type = {m["data_type"]: m for m in body["modalities"]}

    img = by_type["image"]
    assert img["max_bytes"] == 64 * 1024 * 1024
    img_exts = {ext for fmt in img["formats"] for ext in fmt["extensions"]}
    assert img_exts == {".jpg", ".jpeg", ".png", ".webp"}
    assert img["registrable"] == {"reference": True, "managed_copy": True}

    vid = by_type["video"]
    assert vid["max_bytes"] == 5 * 1024 * 1024 * 1024
    assert {ext for fmt in vid["formats"] for ext in fmt["extensions"]} == {
        ".mp4",
        ".mov",
        ".mkv",
        ".avi",
        ".webm",
    }
    assert vid["registrable"] == {"reference": True, "managed_copy": True}

    pc = by_type["point_cloud"]
    assert pc["max_bytes"] == 512 * 1024 * 1024
    bin_fmt = next(f for f in pc["formats"] if f["id"] == "bin")
    assert bin_fmt["requires_explicit_layout"] is True

    assert by_type["other"]["mount_supported"] is False
    assert by_type["other"]["formats"] == []

    assert classify_extension("lidar/0001.PCD") == "point_cloud"
    assert classify_extension("clips/a.MP4") == "video"
    assert classify_extension("calib/cam0.yaml") == "calib"
    assert not is_file_kind_allowed_for_dataset("image", "video")
    assert is_file_kind_allowed_for_dataset("point_cloud", "calib")
    assert not is_file_kind_allowed_for_dataset("other", "image")


@pytest.mark.asyncio
async def test_point_cloud_and_calib_byte_level_inspectors():
    pc_budget = READ_BUDGETS["point_cloud"]

    pcd = _make_binary_pcd(5)
    snap = await snapshots.capture(
        _memory_factory(pcd),
        budget=pc_budget,
        modality="point_cloud",
        filename="lidar/0001.pcd",
    )
    try:
        pub = snap.public()
        assert pub["file_type"] == "point_cloud"
        assert pub["point_cloud_format"] == "pcd"
        assert pub["point_count"] == 5
        assert pub["point_fields"] == ["x", "y", "z", "intensity"]
        assert pub["width"] is None and pub["height"] is None
    finally:
        snap.close()

    with pytest.raises(snapshots.ContentError) as exc:
        await snapshots.capture(
            _memory_factory(pcd[:-4]),
            budget=pc_budget,
            modality="point_cloud",
            filename="lidar/bad.pcd",
        )
    assert exc.value.code == "invalid_point_cloud"

    ply = _make_binary_ply(4)
    snap = await snapshots.capture(
        _memory_factory(ply),
        budget=pc_budget,
        modality="point_cloud",
        filename="scan.ply",
    )
    try:
        assert snap.public()["point_cloud_format"] == "ply"
        assert snap.public()["point_count"] == 4
    finally:
        snap.close()

    for ext, compressed in ((".las", False), (".laz", True)):
        las = _make_las(6, compressed=compressed)
        snap = await snapshots.capture(
            _memory_factory(las),
            budget=pc_budget,
            modality="point_cloud",
            filename=f"tile{ext}",
        )
        try:
            assert snap.public()["point_cloud_format"] == (
                "laz" if compressed else "las"
            )
            assert snap.public()["point_count"] == 6
        finally:
            snap.close()

    bin_bytes = b"\x00" * (16 * 10)
    with pytest.raises(snapshots.ContentError) as exc:
        await snapshots.capture(
            _memory_factory(bin_bytes),
            budget=pc_budget,
            modality="point_cloud",
            filename="0001.bin",
        )
    assert exc.value.code == "point_cloud_layout_required"

    snap = await snapshots.capture(
        _memory_factory(bin_bytes),
        budget=pc_budget,
        modality="point_cloud",
        filename="0001.bin",
        bin_layout="xyzi_f32",
        axis_convention="iso_8855",
    )
    try:
        assert snap.public()["point_cloud_format"] == "bin"
        assert snap.public()["point_count"] == 10
    finally:
        snap.close()

    with pytest.raises(snapshots.ContentError) as exc:
        await snapshots.capture(
            _memory_factory(bin_bytes + b"\x00"),
            budget=pc_budget,
            modality="point_cloud",
            filename="0001.bin",
            bin_layout="xyzi_f32",
            axis_convention="iso_8855",
        )
    assert exc.value.code == "invalid_point_cloud"

    for fname, body, expected_fmt in (
        ("calib/c.json", b'{"fx": 1000.0, "fy": 1000.0}', "json"),
        ("calib/c.yaml", b"fx: 1000.0\nfy: 1000.0\n", "yaml"),
        ("calib/c.txt", b"P2: 721.5 0 609.5 44.8\nTr_velo_to_cam: 1 0 0 0\n", "txt"),
    ):
        snap = await snapshots.capture(
            _memory_factory(body),
            budget=READ_BUDGETS["calib"],
            modality="calib",
            filename=fname,
        )
        try:
            assert snap.public()["file_type"] == "calib"
            assert snap.public()["calib_format"] == expected_fmt
        finally:
            snap.close()

    with pytest.raises(snapshots.ContentError) as exc:
        await snapshots.capture(
            _memory_factory(b"just a random readme document"),
            budget=READ_BUDGETS["calib"],
            modality="calib",
            filename="calib/readme.txt",
        )
    assert exc.value.code == "invalid_calibration"


@pytest.mark.asyncio
async def test_video_inspector_and_stage_quota_enforcement():
    tiny_budget = ReadBudget(
        file_kind="point_cloud",
        max_bytes=1024,
        copy_seconds=5,
        wait_seconds=10,
        response_seconds=10,
        lease_seconds=60,
        lease_renew_interval_seconds=20,
        concurrency_slots=2,
        max_process_stage_bytes=2048,
    )
    before_used = snapshots._stage_quota.used_bytes
    with pytest.raises(snapshots.ContentError) as exc:
        await snapshots.capture(
            _memory_factory(b"x" * 1025),
            budget=tiny_budget,
            modality="point_cloud",
            filename="big.pcd",
        )
    assert exc.value.code == "content_too_large"
    assert snapshots._stage_quota.used_bytes == before_used

    if shutil.which("ffmpeg") and shutil.which("ffprobe"):
        with tempfile.NamedTemporaryFile(suffix=".mp4") as tmp:
            subprocess.run(
                [
                    "ffmpeg",
                    "-y",
                    "-f",
                    "lavfi",
                    "-i",
                    "color=c=blue:s=64x48:d=0.4",
                    "-r",
                    "10",
                    "-c:v",
                    "libx264",
                    "-pix_fmt",
                    "yuv420p",
                    tmp.name,
                ],
                check=True,
                stdout=subprocess.DEVNULL,
                stderr=subprocess.DEVNULL,
            )
            video_bytes = open(tmp.name, "rb").read()
        snap = await snapshots.capture(
            _memory_factory(video_bytes),
            budget=READ_BUDGETS["video"],
            modality="video",
            filename="clip.mp4",
        )
        try:
            pub = snap.public()
            assert pub["file_type"] == "video"
            assert pub["width"] == 64
            assert pub["height"] == 48
            assert pub["codec"] == "h264"
            assert pub["container"] == "mp4"
            assert pub["duration_seconds"] is not None and pub["duration_seconds"] > 0
            assert pub["fps"] is not None and pub["fps"] > 0
        finally:
            snap.close()
        assert snapshots._stage_quota.used_bytes == before_used

    with pytest.raises(snapshots.ContentError) as exc:
        await snapshots.capture(
            _memory_factory(b"not a real video file"),
            budget=READ_BUDGETS["video"],
            modality="video",
            filename="fake.mp4",
        )
    assert exc.value.code == "invalid_video"
    assert snapshots._stage_quota.used_bytes == before_used
