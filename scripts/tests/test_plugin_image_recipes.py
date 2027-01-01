from __future__ import annotations

import hashlib
import json
import os
from pathlib import Path
import runpy
import shlex
import subprocess
import sys

import pytest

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


@pytest.mark.parametrize("base_image", [None, "registry.invalid/rapidocr:stage-d"])
def test_stage_rapidocr_managed_context_installs_sdk_from_pypi_by_default(
    tmp_path: Path, monkeypatch, base_image: str | None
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
    locked = f"--require-hashes\nonnxruntime-gpu==1.22.0 --hash=sha256:{'c' * 64}\n"
    (source_dir / "requirements-gpu.txt").write_text(locked, encoding="utf-8")
    monkeypatch.delenv("YOAO_RAPIDOCR_CUDA_BASE_IMAGE", raising=False)
    monkeypatch.setattr(
        plugin_image_recipes,
        "_build_wheel",
        lambda src, out_dir, _log=None: (
            out_dir / f"{src.name}-0.1.0-py3-none-any.whl"
        ).write_bytes(b"whl"),
    )

    staging_dir = tmp_path / "staging"
    monkeypatch.setenv("PIP_INDEX_URL", "https://private:secret@index.invalid/simple")
    _, dockerfile_path, _, _ = plugin_image_recipes.stage_rapidocr_managed_context(
        source_dir, staging_dir, device="cuda", base_image=base_image
    )
    dockerfile = dockerfile_path.read_text(encoding="utf-8")
    assert f"FROM {base_image or 'python:3.11-slim'}" in dockerfile
    assert "172.26.1.23" not in dockerfile
    assert "secret" not in dockerfile
    assert "ARG PIP_INDEX_URL\n" in dockerfile
    assert "yoao-sdk[protocol]" in dockerfile
    assert "yoao-plugin-sdk[inference-runtime]" in dockerfile

    monkeypatch.setattr(os, "environ", {"HOME": str(tmp_path)})
    attempts = []

    def install(cmd, *, env, **kwargs):
        attempts.append((env["PIP_INDEX_URL"], cmd))
        if len(attempts) == 1:
            return subprocess.CompletedProcess(
                cmd, 1, "ERROR: No matching distribution found for yoao-sdk"
            )
        return subprocess.CompletedProcess(cmd, 0, "ok")

    monkeypatch.setattr(subprocess, "run", install)
    steps = [
        s
        for s in dockerfile.splitlines()
        if " pip install " in s and "--no-index" not in s
    ]
    assert len(steps) == (1 if base_image else 2)
    for step in steps:
        attempts.clear()
        args = shlex.split(step.split(" && ")[0])
        mount = dict(
            field.split("=", 1) for field in args[1].removeprefix("--mount=").split(",")
        )
        script = staging_dir / mount["source"]
        install_args = args[args.index(mount["target"]) + 1 :]
        if "-r" in install_args:
            assert install_args[-1] == "/tmp/requirements-gpu.txt"
            req_file = staging_dir / "requirements-gpu.txt"
            assert req_file.read_text() == locked
            install_args[-1] = str(req_file)
        monkeypatch.setattr(sys, "argv", [str(script), *install_args])
        with pytest.raises(SystemExit) as result:
            runpy.run_path(str(script), run_name="__main__")
        assert result.value.code == 0
        expected = [sys.executable, "-m", *install_args]
        assert attempts == [
            ("https://mirrors.tuna.tsinghua.edu.cn/pypi/web/simple", expected),
            ("https://pypi.org/simple", expected),
        ]


@pytest.mark.parametrize(
    ("env", "uv", "expected"),
    [
        ({"YOAO_AUTO_PIP_MIRROR": "0"}, False, None),
        ({"PIP_NO_INDEX": "1"}, False, None),
        ({"UV_OFFLINE": "1"}, True, None),
        (
            {"PIP_INDEX_URL": "https://private:secret@index.invalid/simple"},
            True,
            "https://private:secret@index.invalid/simple",
        ),
        (
            {"YOAO_PIP_INDEX_URL": "https://index.invalid/secret/simple"},
            False,
            "https://index.invalid/secret/simple",
        ),
        (
            {"UV_DEFAULT_INDEX": "https://index.invalid/secret/simple"},
            True,
            "https://index.invalid/secret/simple",
        ),
    ],
)
def test_index_overrides_never_fail_over_or_expose_credentials(
    monkeypatch, env, uv, expected
) -> None:
    monkeypatch.setattr(os, "environ", env)
    attempts = []

    def install(cmd, *, env, **kwargs):
        index = env.get("UV_DEFAULT_INDEX" if uv else "PIP_INDEX_URL")
        attempts.append(index)
        return subprocess.CompletedProcess(
            cmd, 1, f"No matching distribution found for yoao-sdk at {index}"
        )

    monkeypatch.setattr(subprocess, "run", install)
    status, output = plugin_image_recipes._run_package_command(
        ["pip", "install"], uv=uv
    )
    assert status == 1
    assert "yoao-sdk" in output and "secret" not in output
    assert attempts == [expected]


@pytest.mark.parametrize(
    "error",
    [
        "ERROR: THESE PACKAGES DO NOT MATCH THE HASHES FROM THE REQUIREMENTS FILE",
        "The build backend returned an error: No matching distribution found for x",
        "ResolutionImpossible: incompatible versions",
    ],
)
def test_install_does_not_replay_integrity_or_build_failures(
    tmp_path, monkeypatch, error
):
    monkeypatch.setattr(os, "environ", {"HOME": str(tmp_path)})
    attempts = []

    def install(cmd, *, env, **kwargs):
        attempts.append(env["PIP_INDEX_URL"])
        return subprocess.CompletedProcess(cmd, 1, error)

    monkeypatch.setattr(subprocess, "run", install)
    assert plugin_image_recipes._run_package_command(["pip", "install"], uv=False) == (
        1,
        error,
    )
    assert attempts == ["https://mirrors.tuna.tsinghua.edu.cn/pypi/web/simple"]


def test_failed_official_install_keeps_its_diagnostic_and_exit_code(
    tmp_path, monkeypatch
):
    monkeypatch.setattr(os, "environ", {"HOME": str(tmp_path)})
    results = iter(
        [
            (1, "Failed to fetch: https://mirrors.tuna.tsinghua.edu.cn/package"),
            (2, "error: broken wheel"),
        ]
    )

    def install(cmd, **kwargs):
        return subprocess.CompletedProcess(cmd, *next(results))

    monkeypatch.setattr(subprocess, "run", install)
    assert plugin_image_recipes._run_package_command(["uv", "pip"], uv=True) == (
        2,
        "error: broken wheel",
    )


def test_missing_package_on_configured_private_index_stays_private(
    tmp_path, monkeypatch
):
    monkeypatch.setattr(os, "environ", {"XDG_CONFIG_HOME": str(tmp_path)})
    pip_config = tmp_path / "pip" / "pip.conf"
    pip_config.parent.mkdir()
    pip_config.write_text("[global]\nindex-url = https://private.invalid/simple\n")
    attempts = []

    def install(cmd, *, env, **kwargs):
        attempts.append(env.get("PIP_INDEX_URL"))
        return subprocess.CompletedProcess(cmd, 1, "No matching distribution found")

    monkeypatch.setattr(subprocess, "run", install)
    status, _ = plugin_image_recipes._run_package_command(["pip", "install"], uv=False)
    assert status == 1
    assert attempts == [None]


@pytest.mark.parametrize("build_deps", [False, True])
def test_wheel_retries_only_frontend_build_dependencies(
    tmp_path, monkeypatch, build_deps
):
    monkeypatch.setattr(os, "environ", {"HOME": str(tmp_path)})
    monkeypatch.setattr(plugin_image_recipes.shutil, "which", lambda _: "/bin/uv")
    attempts = []

    def build(cmd, *, env, **kwargs):
        attempts.append(env["UV_DEFAULT_INDEX"])
        if len(attempts) == 1:
            stage = (
                "Failed to resolve requirements from `build-system.requires`"
                if build_deps
                else "backend failed"
            )
            return subprocess.CompletedProcess(
                cmd,
                1,
                f"{stage}: Failed to fetch: https://mirrors.tuna.tsinghua.edu.cn/x",
            )
        return subprocess.CompletedProcess(cmd, 0, "ok")

    monkeypatch.setattr(subprocess, "run", build)
    if build_deps:
        plugin_image_recipes._build_wheel(tmp_path, tmp_path, None)
        assert attempts == [
            "https://mirrors.tuna.tsinghua.edu.cn/pypi/web/simple",
            "https://pypi.org/simple",
        ]
    else:
        with pytest.raises(RuntimeError, match="backend failed"):
            plugin_image_recipes._build_wheel(tmp_path, tmp_path, None)
        assert attempts == ["https://mirrors.tuna.tsinghua.edu.cn/pypi/web/simple"]


def test_stage_rapidocr_managed_context_accepts_local_monorepo_sdk_sources(
    tmp_path: Path, monkeypatch
) -> None:
    source_dir = tmp_path / "rapidocr"
    sdk_dir = tmp_path / "python-sdk"
    plugin_sdk_dir = tmp_path / "plugin-sdk-python"
    for directory in (source_dir, sdk_dir, plugin_sdk_dir):
        directory.mkdir()
    _write_fake_catalog(source_dir)
    (source_dir / "download_models.py").write_text(
        f'MANIFEST = [("v5", "det", "https://example.test/det.onnx", "{"a" * 64}")]\n',
        encoding="utf-8",
    )
    (source_dir / "pretrained_manifest.py").write_text(
        f'_COVERED = {{"{"a" * 64}"}}\n_NOTICE = "https://example.test/notice"\n',
        encoding="utf-8",
    )
    (source_dir / "requirements-cpu.txt").write_text(
        f"--require-hashes\nonnxruntime==1.22.0 --hash=sha256:{'b' * 64}\n",
        encoding="utf-8",
    )

    def fake_build(src: Path, out_dir: Path, _log=None):
        names = {
            sdk_dir: "yoao_sdk-0.23.2-py3-none-any.whl",
            plugin_sdk_dir: "yoao_plugin_sdk-0.5.0-py3-none-any.whl",
            source_dir: "yoao_rapidocr_plugin-0.1.0-py3-none-any.whl",
        }
        (out_dir / names[src]).write_bytes(b"whl")

    monkeypatch.setattr(plugin_image_recipes, "_build_wheel", fake_build)
    staging_dir = tmp_path / "staging"
    _, dockerfile_path, _, _ = plugin_image_recipes.stage_rapidocr_managed_context(
        source_dir,
        staging_dir,
        device="cpu",
        sdk_source_dir=sdk_dir,
        plugin_sdk_source_dir=plugin_sdk_dir,
    )
    dockerfile = dockerfile_path.read_text(encoding="utf-8")
    assert "yoao-sdk[protocol]" not in dockerfile
    assert "yoao-plugin-sdk[inference-runtime]" not in dockerfile
    assert (staging_dir / "wheels/yoao_sdk-0.23.2-py3-none-any.whl").is_file()
    assert (staging_dir / "wheels/yoao_plugin_sdk-0.5.0-py3-none-any.whl").is_file()
