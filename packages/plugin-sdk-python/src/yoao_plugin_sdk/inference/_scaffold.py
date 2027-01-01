"""Pure-stdlib scaffolding for the CPU color-region detection demo plugin."""

from __future__ import annotations

import json
from pathlib import Path
import struct
import zlib

from yoao_plugin_sdk._version import __version__


def _encode_rgb_png(
    width: int,
    height: int,
    background: tuple[int, int, int],
    rectangles: list[tuple[int, int, int, int, tuple[int, int, int]]] = (),
) -> bytes:
    rows = [bytearray(bytes(background) * width) for _ in range(height)]
    for x0, y0, x1, y1, rgb in rectangles:
        pixel = bytes(rgb)
        for y in range(max(0, y0), min(height, y1)):
            row = rows[y]
            for x in range(max(0, x0), min(width, x1)):
                offset = x * 3
                row[offset : offset + 3] = pixel
    raw = bytearray()
    for row in rows:
        raw.append(0)
        raw.extend(row)

    def _chunk(tag: bytes, data: bytes) -> bytes:
        crc = zlib.crc32(tag + data) & 0xFFFFFFFF
        return struct.pack(">I", len(data)) + tag + data + struct.pack(">I", crc)

    ihdr = struct.pack(">IIBBBBB", width, height, 8, 2, 0, 0, 0)
    return (
        b"\x89PNG\r\n\x1a\n"
        + _chunk(b"IHDR", ihdr)
        + _chunk(b"IDAT", zlib.compress(bytes(raw), level=1))
        + _chunk(b"IEND", b"")
    )


def _write_example_fixtures(directory: Path) -> None:
    fixtures_dir = directory / "fixtures"
    fixtures_dir.mkdir(parents=True, exist_ok=True)
    (fixtures_dir / "multi.png").write_bytes(
        _encode_rgb_png(
            100,
            100,
            (0, 0, 0),
            [
                (10, 10, 30, 30, (240, 20, 20)),
                (50, 50, 80, 70, (20, 20, 220)),
            ],
        )
    )
    (fixtures_dir / "empty.png").write_bytes(_encode_rgb_png(100, 100, (128, 128, 128)))
    fixtures_manifest = {
        "multi": {
            "image": "multi.png",
            "box_tolerance": 1.0,
            "score_tolerance": 0.05,
            "detections": [
                {
                    "native_class_index": 0,
                    "label": "red-region",
                    "box": [10.0, 10.0, 20.0, 20.0],
                    "score": 1.0,
                },
                {
                    "native_class_index": 2,
                    "label": "blue-region",
                    "box": [50.0, 50.0, 30.0, 20.0],
                    "score": 1.0,
                },
            ],
        },
        "empty": {
            "image": "empty.png",
            "box_tolerance": 0.0,
            "score_tolerance": 0.0,
            "detections": [],
        },
    }
    (fixtures_dir / "fixtures.json").write_text(
        json.dumps(fixtures_manifest, indent=2) + "\n",
        encoding="utf-8",
    )


def init_project(
    directory: Path,
    *,
    plugin_id: str = "my-color-region-plugin",
    version: str = "0.1.0",
) -> None:
    directory.mkdir(parents=True, exist_ok=False)
    _write_example_fixtures(directory)
    (directory / "pyproject.toml").write_text(
        f"""[build-system]
requires = ["setuptools>=68", "wheel"]
build-backend = "setuptools.build_meta"

[project]
name = "my-color-region-plugin"
version = {json.dumps(version)}
requires-python = ">=3.10"
dependencies = [
    "yoao-plugin-sdk[inference]=={__version__}",
    "yoao-sdk[protocol]>=0.22.0,<0.25",
]

[project.scripts]
my-color-region-plugin = "my_color_region_plugin:main"

[tool.setuptools]
py-modules = ["my_color_region_plugin"]

""",
        encoding="utf-8",
    )
    (directory / "my_color_region_plugin.py").write_text(
        f'''"""CPU color-region algorithm example, not a pretrained model."""
from __future__ import annotations

import argparse
from collections.abc import Mapping, Sequence
import os
from typing import Any

from PIL import ImageChops
from PIL.Image import Image
from yoao_plugin_sdk.inference import Detection, DetectionConfig, DetectionModel, create_detection_app
import uvicorn

PLUGIN_IDENTITY = {{"plugin_id": {json.dumps(plugin_id)}, "version": {json.dumps(version)}}}
COLOR_THRESHOLD = 200
OTHER_CHANNEL_MAX = 80


class ColorRegionModel:
    """One enclosing box per dominant red, green or blue region."""

    classes = ("red-region", "green-region", "blue-region")

    def __init__(self) -> None:
        self.closed = False

    def predict(self, image: Image, parameters: Mapping[str, Any]) -> Sequence[Detection]:
        if self.closed:
            raise RuntimeError("model is closed")
        channels = image.convert("RGB").split()
        detections = []
        for index, channel in enumerate(channels):
            mask = channel.point(lambda value: 255 if value >= COLOR_THRESHOLD else 0)
            for other_index, other in enumerate(channels):
                if other_index != index:
                    mask = ImageChops.multiply(
                        mask,
                        other.point(lambda value: 255 if value <= OTHER_CHANNEL_MAX else 0),
                    )
            box = mask.getbbox()
            if box:
                detections.append(Detection(*box, class_index=index, score=1.0))
        return detections

    def close(self) -> None:
        self.closed = True


class Provider:
    def load(self, model_id: str, device: str, config: Mapping[str, Any]) -> DetectionModel:
        if model_id != "colors" or device != "cpu":
            raise ValueError("color-region example supports only colors on cpu")
        return ColorRegionModel()


def build_app(*, device: str = "cpu", bind_host: str | None = None):
    config = DetectionConfig(
        device=device,
        catalog={{"colors": {{}}}},
        default_model="colors",
        series="color-region",
        plugin_identity=PLUGIN_IDENTITY,
        expected_registry_id=os.environ.get("YOAO_PLUGIN_REGISTRY_ID") or None,
    )
    return create_detection_app(Provider(), config, bind_host=bind_host)


def main() -> None:
    parser = argparse.ArgumentParser(description="CPU color-region detection demo")
    sub = parser.add_subparsers(dest="command", required=True)
    serve = sub.add_parser("serve")
    serve.add_argument("--device", choices=["cpu"], default="cpu")
    serve.add_argument("--host", default="127.0.0.1")
    serve.add_argument("--port", type=int, default=8000)
    args = parser.parse_args()
    app = build_app(device=args.device, bind_host=args.host)
    uvicorn.run(app, host=args.host, port=args.port)


if __name__ == "__main__":
    main()
''',
        encoding="utf-8",
    )
