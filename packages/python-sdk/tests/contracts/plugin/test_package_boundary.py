"""Boundary, schema parity, and dependency-direction tests for yoao.contracts.plugin."""

from __future__ import annotations

import ast
import importlib
import json
from pathlib import Path
import subprocess
import sys

import pytest
import yoao.contracts.inference.plugin as inference_plugin
import yoao.contracts.plugin
from yoao.contracts.plugin import (
    EXTENSION_MANIFEST_SCHEMA,
    PLUGIN_ICON_OCI_LABEL,
    PLUGIN_MANIFEST_OCI_LABEL,
    ExtensionResourceV1,
    PluginUiManifestV1,
    PluginUiViewV1,
    validate_hosted_plugin_icon_url,
    validate_non_shell_entrypoint,
    validate_oci_digest_reference,
    validate_plugin_homepage,
    validate_plugin_icon_path,
)

_FORBIDDEN_IMPORTS = frozenset(
    {
        "yoao.contracts.inference",
        "yoao.contracts.training",
        "yoao.contracts.protocol_v2",
        "yoao_inference",
        "app",
    }
)


def _is_forbidden_import(module_name: str) -> bool:
    return any(
        module_name == forbidden or module_name.startswith(f"{forbidden}.")
        for forbidden in _FORBIDDEN_IMPORTS
    )


def test_plugin_contract_has_no_reverse_dependency_on_inference_or_training() -> None:
    pkg_dir = Path(yoao.contracts.plugin.__file__).resolve().parent
    py_files = sorted(pkg_dir.rglob("*.py"))
    assert py_files
    for path in py_files:
        tree = ast.parse(path.read_text(encoding="utf-8"), filename=str(path))
        for node in ast.walk(tree):
            if isinstance(node, ast.Import):
                for alias in node.names:
                    assert not _is_forbidden_import(alias.name), (
                        f"{path.relative_to(pkg_dir)} must not import {alias.name}"
                    )
            elif isinstance(node, ast.ImportFrom) and node.level == 0 and node.module:
                assert not _is_forbidden_import(node.module), (
                    f"{path.relative_to(pkg_dir)} must not import from {node.module}"
                )


def test_plugin_contract_imports_cleanly_in_isolation() -> None:
    import yoao

    src_root = Path(yoao.__file__).resolve().parents[1]
    script = (
        f"import sys; sys.path.insert(0, {str(src_root)!r}); "
        "import yoao.contracts.plugin, yoao.contracts.plugin.manifest, "
        "yoao.contracts.plugin.assets, yoao.contracts.plugin.ui, "
        "yoao.contracts.plugin.ui.manifest, yoao.contracts.plugin.ui.nodes, "
        "yoao.contracts.plugin.ui.actions, yoao.contracts.plugin.ui.view, "
        "yoao.contracts.plugin.ui.rpc, yoao.contracts.plugin.ui.compatibility, "
        "yoao.contracts.plugin.ui.proposals; "
        "assert 'yoao.contracts.inference' not in sys.modules; "
        "assert 'yoao.contracts.training' not in sys.modules; "
        "assert 'httpx' not in sys.modules"
    )
    proc = subprocess.run(
        [sys.executable, "-I", "-c", script],
        capture_output=True,
        text=True,
        check=False,
    )
    assert proc.returncode == 0, proc.stderr


def test_no_shadow_plugin_ui_module_in_inference_contract() -> None:
    with pytest.raises(ModuleNotFoundError):
        importlib.import_module("yoao.contracts.inference.plugin_ui")


def test_inference_plugin_reuses_single_source_from_plugin_contract() -> None:
    assert inference_plugin.EXTENSION_MANIFEST_SCHEMA == EXTENSION_MANIFEST_SCHEMA
    assert inference_plugin.PLUGIN_MANIFEST_OCI_LABEL == PLUGIN_MANIFEST_OCI_LABEL
    assert inference_plugin.PLUGIN_ICON_OCI_LABEL == PLUGIN_ICON_OCI_LABEL
    assert inference_plugin.ExtensionResourceV1 is ExtensionResourceV1
    assert inference_plugin.PluginUiManifestV1 is PluginUiManifestV1
    assert inference_plugin.validate_plugin_homepage is validate_plugin_homepage
    assert inference_plugin.validate_plugin_icon_path is validate_plugin_icon_path
    assert (
        inference_plugin.validate_hosted_plugin_icon_url
        is validate_hosted_plugin_icon_url
    )
    assert (
        inference_plugin.validate_oci_digest_reference is validate_oci_digest_reference
    )


def test_bundled_ui_json_schemas_match_pydantic_models() -> None:
    schemas_dir = Path(yoao.contracts.plugin.__file__).resolve().parent / "schemas"
    manifest_schema = json.loads(
        (schemas_dir / "plugin_ui_manifest.schema.json").read_text(encoding="utf-8")
    )
    view_schema = json.loads(
        (schemas_dir / "plugin_ui_view.schema.json").read_text(encoding="utf-8")
    )
    assert manifest_schema == PluginUiManifestV1.model_json_schema()
    assert view_schema == PluginUiViewV1.model_json_schema()


def test_generic_manifest_and_asset_validators() -> None:
    assert (
        validate_plugin_homepage("https://yoao.example/docs")
        == "https://yoao.example/docs"
    )
    with pytest.raises(ValueError):
        validate_plugin_homepage("http://127.0.0.1:8000")
    assert validate_plugin_icon_path("assets/icon.svg") == "assets/icon.svg"
    with pytest.raises(ValueError):
        validate_plugin_icon_path("../icon.svg")
    valid_url = f"/api/v1/plugins/icons/{'a' * 64}.png"
    assert validate_hosted_plugin_icon_url(valid_url) == valid_url
    with pytest.raises(ValueError):
        validate_hosted_plugin_icon_url("https://example.com/icon.png")
    assert validate_non_shell_entrypoint(["python3", "-m", "plugin"]) == [
        "python3",
        "-m",
        "plugin",
    ]
    with pytest.raises(ValueError):
        validate_non_shell_entrypoint(["bash", "-c", "echo hi"])
    digest_ref = f"ghcr.io/yoao/plugin@sha256:{'1' * 64}"
    assert validate_oci_digest_reference(digest_ref) == digest_ref
    assert ExtensionResourceV1(memory_mb=256).memory_mb == 256
