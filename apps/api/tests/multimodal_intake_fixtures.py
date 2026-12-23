"""Shared minimal media byte generators and filesystem-location setup for multimodal dataset tests."""

from __future__ import annotations

from datetime import datetime, timezone
import io
import json
from pathlib import Path
import struct
import subprocess
import tempfile
import uuid

from PIL import Image

from app.db.models.dataset_asset import StorageLocation
from app.services import filesystem_storage as fs
from app.services import storage_location as locations


def _make_mp4_bytes(encoder="libx264") -> bytes:
    with tempfile.NamedTemporaryFile(suffix=".mp4") as tmp:
        subprocess.run(
            [
                "ffmpeg",
                "-y",
                "-f",
                "lavfi",
                "-i",
                "color=c=blue:s=64x64:d=0.4:r=10",
                "-c:v",
                encoder,
                "-pix_fmt",
                "yuv420p",
                "-movflags",
                "+faststart",
                tmp.name,
            ],
            check=True,
            stdout=subprocess.DEVNULL,
            stderr=subprocess.DEVNULL,
        )
        return Path(tmp.name).read_bytes()


def _make_pcd_bytes(points: list[tuple[float, float, float]]) -> bytes:
    header = (
        "# .PCD v0.7 - Point Cloud Data file format\n"
        "VERSION 0.7\n"
        "FIELDS x y z\n"
        "SIZE 4 4 4\n"
        "TYPE F F F\n"
        "COUNT 1 1 1\n"
        f"WIDTH {len(points)}\n"
        "HEIGHT 1\n"
        "VIEWPOINT 0 0 0 1 0 0 0\n"
        f"POINTS {len(points)}\n"
        "DATA ascii\n"
    )
    body = "".join(f"{x} {y} {z}\n" for x, y, z in points)
    return (header + body).encode("ascii")


def _make_jpg_bytes(color: tuple[int, int, int] = (20, 80, 160)) -> bytes:
    buf = io.BytesIO()
    Image.new("RGB", (32, 24), color=color).save(buf, format="JPEG")
    return buf.getvalue()


def _make_bin_xyzir_bytes(n: int = 4) -> bytes:
    return b"".join(
        struct.pack("<fffff", float(i), 1.0, 0.5, 10.0, 0.0) for i in range(n)
    )


def _calib_json_bytes(fx: float) -> bytes:
    return json.dumps(
        {
            "intrinsic": [fx, 0.0, 16.0, 0.0, fx, 12.0, 0.0, 0.0, 1.0],
            "extrinsic": [
                1.0,
                0.0,
                0.0,
                0.0,
                0.0,
                1.0,
                0.0,
                0.0,
                0.0,
                0.0,
                1.0,
                0.0,
                0.0,
                0.0,
                0.0,
                1.0,
            ],
        }
    ).encode("utf-8")


async def _setup_fs_location(
    db_session, tmp_path: Path, monkeypatch, actor_id: uuid.UUID
):
    monkeypatch.setattr(
        fs.settings, "storage_filesystem_roots", {"local": str(tmp_path)}
    )
    loc = StorageLocation(
        id=uuid.uuid4(),
        name=f"loc-{uuid.uuid4().hex[:6]}",
        kind="filesystem",
        enabled=True,
        config={
            "root_handle": "local",
            "relative_path": "",
            "cache_policy": "preview",
            "scope": "global",
        },
        config_revision=1,
    )
    db_session.add(loc)
    await db_session.flush()
    api_node = locations.api_node_id()
    worker_node = "worker:celery@scan-1"
    probe_result = await locations.perform_probe(db_session, loc, api_node, None)
    assert probe_result["ok"] is True
    now = datetime.now(timezone.utc)
    await locations.store_probe(db_session, loc, api_node, probe_result, now)
    await locations.store_probe(db_session, loc, worker_node, probe_result, now)
    return loc, probe_result["anchor"]
