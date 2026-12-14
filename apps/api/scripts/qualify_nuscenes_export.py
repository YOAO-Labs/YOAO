"""Build a synthetic keyframe delivery and open it with the independent official devkit."""

from datetime import datetime, timedelta, timezone
from functools import partial
import hashlib
from http.server import SimpleHTTPRequestHandler, ThreadingHTTPServer
import os
from pathlib import Path
import struct
import subprocess
import sys
from tempfile import TemporaryDirectory
from threading import Thread
from uuid import UUID
from zipfile import ZipFile

from PIL import Image

from app.services.exporting.lidar import LidarFrameExportCtx, NuScenesSensorExportCtx
from app.services.exporting.packaging import write_nuscenes_archive


def make_frame(scene_number: int, index: int) -> LidarFrameExportCtx:
    scene = f"scene-{scene_number}"
    sample = f"{scene}-{index}"
    timestamp = (scene_number * 10 + index + 1) * 100_000
    translation = [float(index), 0.0, 0.0]
    rotation = [1.0, 0.0, 0.0, 0.0]
    filename = f"samples/LIDAR_TOP/{sample}.pcd.bin"
    sensor = NuScenesSensorExportCtx(
        role="primary_lidar",
        dataset_item_id=UUID(int=timestamp + 1),
        source_storage_key=filename,
        sensor={"token": "lidar", "channel": "LIDAR_TOP", "modality": "lidar"},
        calibrated_sensor={
            "token": "calibration",
            "sensor_token": "lidar",
            "translation": [0, 0, 0],
            "rotation": rotation,
            "camera_intrinsic": [],
        },
        ego_pose={
            "token": sample,
            "translation": translation,
            "rotation": rotation,
            "timestamp": timestamp,
        },
        sample_data={
            "token": sample,
            "sample_token": sample,
            "ego_pose_token": sample,
            "calibrated_sensor_token": "calibration",
            "filename": filename,
            "fileformat": "pcd",
            "height": 0,
            "width": 0,
            "is_key_frame": True,
            "timestamp": timestamp,
        },
    )
    return LidarFrameExportCtx(
        task_id=UUID(int=timestamp),
        frame_key=sample,
        annotations=[],
        axis_convention="iso_8855",
        scene_id=UUID(int=scene_number + 1),
        frame_index=index,
        timestamp_us=timestamp,
        ego_translation=translation,
        ego_rotation=rotation,
        sensors={"primary_lidar": sensor},
        scene_source_metadata={
            "nuscenes_export": {
                "scene": {
                    "token": scene,
                    "name": scene,
                    "description": "",
                    "log_token": "log",
                    "nbr_samples": 3,
                    "first_sample_token": f"{scene}-0",
                    "last_sample_token": f"{scene}-2",
                },
                "log": {
                    "token": "log",
                    "logfile": "qualification",
                    "vehicle": "test",
                    "date_captured": "2026-08-27",
                    "location": "test-track",
                },
                "map": {
                    "token": "map",
                    "category": "semantic_prior",
                    "filename": "maps/map.png",
                    "log_tokens": ["log"],
                },
            }
        },
        source_sample={
            "token": sample,
            "timestamp": timestamp,
            "prev": f"{scene}-{index - 1}" if index else "",
            "next": f"{scene}-{index + 1}" if index < 2 else "",
        },
    )


def qualify(work: Path) -> None:
    source = work / "source"
    (source / "samples/LIDAR_TOP").mkdir(parents=True)
    (source / "maps").mkdir()
    Image.new("L", (4, 4), color=255).save(source / "maps/map.png")
    frames = []
    for scene_number in range(2):
        for index in range(3):
            frame = make_frame(scene_number, index)
            frames.append(frame)
            path = source / frame.sensors["primary_lidar"].sample_data["filename"]
            path.write_bytes(struct.pack("<5f", scene_number, index, 0.5, 64.0, 0.0))
    expires = (datetime.now(timezone.utc) + timedelta(hours=1)).isoformat()
    media = {}
    for path in source.rglob("*"):
        if path.is_file():
            relative = path.relative_to(source).as_posix()
            media[relative] = {
                "rel_path": relative,
                "source_file_size": path.stat().st_size,
                "source_sha256": hashlib.sha256(path.read_bytes()).hexdigest(),
                "kind": "map" if path.suffix == ".png" else "lidar",
                "presigned_url": "/" + relative,
                "expires_at": expires,
            }

    archive = work / "nuscenes.zip"
    with ZipFile(archive, "w") as output:
        write_nuscenes_archive(output, "", frames, media, expires)
    delivery = work / "delivery"
    with ZipFile(archive) as output:
        output.extractall(delivery)
    handler = partial(SimpleHTTPRequestHandler, directory=str(source))
    with ThreadingHTTPServer(("127.0.0.1", 0), handler) as origin:
        thread = Thread(target=origin.serve_forever)
        thread.start()
        try:
            subprocess.run(
                [
                    sys.executable,
                    "fetch_nuscenes_media.py",
                    "--base-url",
                    f"http://127.0.0.1:{origin.server_port}",
                ],
                cwd=delivery,
                check=True,
            )
        finally:
            origin.shutdown()
            thread.join()
    oracle = (
        Path(__file__).resolve().parents[3] / "scripts/ci/verify-nuscenes-devkit.py"
    )
    env = {**os.environ, "MPLCONFIGDIR": str(work / "matplotlib")}
    env.pop("PYTHONPATH", None)
    subprocess.run(
        ["uv", "run", "--locked", "--script", oracle, delivery],
        cwd=work,
        env=env,
        check=True,
    )


if __name__ == "__main__":
    with TemporaryDirectory(prefix="yoao-nuscenes-export-") as directory:
        qualify(Path(directory))
