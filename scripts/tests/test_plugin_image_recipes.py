from __future__ import annotations

import hashlib
import json
from pathlib import Path

import plugin_image_recipes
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


def test_stage_rapidocr_managed_context_installs_sdk_from_pypi_by_default(
    tmp_path: Path, monkeypatch
) -> None:
    source_dir = tmp_path / "rapidocr"
    source_dir.mkdir()
    _write_fake_catalog(source_dir)
    (source_dir / "download_models.py").write_text(
        f'MANIFEST = [("v5", "det", "https://example.test/det.onnx", "{"a" * 64}")]\n',
        encoding="utf-8",
    )
    (source_dir / "pretrained_manifest.py").write_text(
        f'_COVERED = {{"{"a" * 64}"}}\n_NOTICE = "https://example.test/notice"\n',
        encoding="utf-8",
    )
    (source_dir / "requirements-gpu.txt").write_text(
        "onnxruntime-gpu\n", encoding="utf-8"
    )
    monkeypatch.delenv("YOAO_RAPIDOCR_CUDA_BASE_IMAGE", raising=False)
    monkeypatch.setattr(
        plugin_image_recipes,
        "_build_wheel",
        lambda src, out_dir, _log=None: (
            out_dir / f"{src.name}-0.1.0-py3-none-any.whl"
        ).write_bytes(b"whl"),
    )

    staging_dir = tmp_path / "staging"
    _, dockerfile_path, _, _ = plugin_image_recipes.stage_rapidocr_managed_context(
        source_dir, staging_dir, device="cuda"
    )
    dockerfile = dockerfile_path.read_text(encoding="utf-8")
    assert "FROM python:3.11-slim" in dockerfile
    assert "172.26.1.23" not in dockerfile
    assert "yoao-sdk[protocol]" in dockerfile
    assert "yoao-plugin-sdk[inference-runtime]" in dockerfile
