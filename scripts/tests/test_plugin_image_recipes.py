from __future__ import annotations

import hashlib
import json
from pathlib import Path

from plugin_image_recipes import _extract_rapidocr_metadata


def _write_fake_catalog(source_dir: Path) -> None:
    (source_dir / "catalog.py").write_text(
        """
def model_entries(*, device, installed_assets):
    assert installed_assets
    return [
        {
            "id": "ocr-e2e",
            "task": "ocr",
            "is_interactive": False,
            "supported_prompts": [],
            "supported_inputs": ["image"],
            "supported_geometric_outputs": ["polygon"],
            "extra_ignored": device,
        }
    ]
""".lstrip(),
        encoding="utf-8",
    )


def test_extract_rapidocr_metadata_uses_public_descriptor_without_private_covered(
    tmp_path: Path,
) -> None:
    _write_fake_catalog(tmp_path)
    (tmp_path / "download_models.py").write_text(
        f"""
MANIFEST = [
    ("v5", "det", "https://example.test/det.onnx", "{"a" * 64}"),
    ("v5", "rec", "https://example.test/rec.onnx", "{"b" * 64}"),
]
""".lstrip(),
        encoding="utf-8",
    )
    (tmp_path / "pretrained_manifest.py").write_text(
        """
def descriptor():
    return {
        "version": 1,
        "plugin_id": "rapidocr",
        "assets": [
            {
                "path": "v5/rec/rec.onnx",
                "sha256": "b" * 64,
                "license": {
                    "status": "verified",
                    "identifier": "Apache-2.0",
                    "evidence": "https://example.test/licenses",
                },
            },
            {
                "path": "v5/det/det.onnx",
                "sha256": "a" * 64,
                "license": {
                    "status": "verified",
                    "identifier": "Apache-2.0",
                    "evidence": "https://example.test/licenses",
                },
            },
        ],
    }
""".lstrip(),
        encoding="utf-8",
    )

    meta = _extract_rapidocr_metadata(tmp_path, "cuda")
    assets_doc = json.loads(meta["assets_json"])
    assert assets_doc == {
        "files": [
            {
                "license": "Apache-2.0",
                "license_source": "https://example.test/licenses",
                "path": "v5/det/det.onnx",
                "sha256": "a" * 64,
            },
            {
                "license": "Apache-2.0",
                "license_source": "https://example.test/licenses",
                "path": "v5/rec/rec.onnx",
                "sha256": "b" * 64,
            },
        ]
    }
    assert (
        meta["asset_manifest_sha256"]
        == hashlib.sha256(meta["assets_json"].encode("utf-8")).hexdigest()
    )
    assert meta["models"] == [
        {
            "id": "ocr-e2e",
            "task": "ocr",
            "is_interactive": False,
            "supported_prompts": [],
            "supported_inputs": ["image"],
            "supported_geometric_outputs": ["polygon"],
        }
    ]


def test_extract_rapidocr_metadata_supports_legacy_covered_manifest(
    tmp_path: Path,
) -> None:
    _write_fake_catalog(tmp_path)
    (tmp_path / "download_models.py").write_text(
        f"""
MANIFEST = [
    ("v5", "det", "https://example.test/det.onnx", "{"c" * 64}"),
    ("v5", "rec", "https://example.test/rec.onnx", "{"d" * 64}"),
]
""".lstrip(),
        encoding="utf-8",
    )
    (tmp_path / "pretrained_manifest.py").write_text(
        f"""
_COVERED = {{"{"c" * 64}"}}
_NOTICE = "https://example.test/notice"
""".lstrip(),
        encoding="utf-8",
    )

    meta = _extract_rapidocr_metadata(tmp_path, "cpu")
    assets_doc = json.loads(meta["assets_json"])
    assert assets_doc["files"] == [
        {
            "license": "Apache-2.0",
            "license_source": "https://example.test/notice",
            "path": "v5/det/det.onnx",
            "sha256": "c" * 64,
        },
        {
            "license": "RapidOCR-ModelScope-Pinned",
            "license_source": "https://www.modelscope.cn/models/RapidAI/RapidOCR/tree/v3.9.0",
            "path": "v5/rec/rec.onnx",
            "sha256": "d" * 64,
        },
    ]
