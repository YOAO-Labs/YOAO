from __future__ import annotations

import copy
import pytest
from pydantic import ValidationError

from yoao_plugin_sdk.manifest import (
    EXTENSION_POINTS,
    TARGET_DEVICE_VALUES,
    validate_catalog_artifacts_dict,
    validate_manifest_dict,
)


def _valid_workbench_manifest() -> dict:
    return {
        "manifest_schema": "yoao-extension-manifest/v1",
        "extension_point": "workbench",
        "plugin_id": "demo.workbench.lens",
        "version": "1.0.0",
        "display_name": "Workbench Lens",
        "publisher": "YOAO",
        "license": "MIT",
        "protocol_version": "yoao-workbench/v1",
        "capabilities": ["workbench_panel"],
        "ui": {
            "panels": [
                {
                    "id": "lens",
                    "title": "Lens",
                    "slot": "workbench.inspector",
                    "renderer": "webview",
                    "contexts": ["annotate:image", "review:image"],
                    "sandbox": {
                        "entry": "panel.worker.js",
                        "media_type": "application/javascript",
                        "sha256": "a" * 64,
                        "size_bytes": 64,
                        "targets": ["web", "desktop"],
                        "bridge_version": "1.0",
                        "required_capabilities": [
                            "summary.read",
                            "action.focus_annotation",
                        ],
                        "data_source": "task_summary",
                        "summary_fields": {
                            "fields": ["label"],
                            "attributes": ["text"],
                        },
                        "allowed_actions": ["focus_annotation"],
                    },
                }
            ],
            "rpc_methods": [],
        },
    }


def test_workbench_manifest_accepted_and_invalid_variants_rejected() -> None:
    assert "workbench" in EXTENSION_POINTS
    valid = _valid_workbench_manifest()
    parsed = validate_manifest_dict(valid)
    assert parsed.extension_point == "workbench"
    assert parsed.ui is not None
    assert parsed.ui.panels[0].view_protocol is None

    with pytest.raises(ValueError, match="cannot bind an OCI artifact"):
        parsed.bind_artifact("registry.example/demo@sha256:" + "b" * 64)

    missing_sandbox = copy.deepcopy(valid)
    missing_sandbox["ui"]["panels"][0]["sandbox"] = None
    with pytest.raises(ValidationError):
        validate_manifest_dict(missing_sandbox)

    with_rpc_method = copy.deepcopy(valid)
    with_rpc_method["ui"]["panels"][0]["methods"] = ["inspect"]
    with_rpc_method["ui"]["panels"][0]["initial_method"] = "inspect"
    with pytest.raises(ValidationError):
        validate_manifest_dict(with_rpc_method)

    backend_source = copy.deepcopy(valid)
    backend_source["ui"]["panels"][0]["sandbox"]["data_source"] = "backend_rpc"
    backend_source["ui"]["panels"][0]["sandbox"]["required_capabilities"] = [
        "rpc.read_only"
    ]
    backend_source["ui"]["panels"][0]["sandbox"]["summary_fields"] = None
    with pytest.raises(ValidationError):
        validate_manifest_dict(backend_source)

    unknown_cap = copy.deepcopy(valid)
    unknown_cap["ui"]["panels"][0]["sandbox"]["required_capabilities"] = [
        "summary.read",
        "overlay.heatmap_2d",
    ]
    with pytest.raises(ValidationError):
        validate_manifest_dict(unknown_cap)

    remote_entry = copy.deepcopy(valid)
    remote_entry["ui"]["panels"][0]["sandbox"]["entry"] = (
        "https://evil.example/panel.worker.js"
    )
    with pytest.raises(ValidationError):
        validate_manifest_dict(remote_entry)

    for forbidden_key, forbidden_val in (
        ("extension", {}),
        ("extension", None),
        ("entrypoint", None),
        ("resource", None),
        ("artifact", None),
    ):
        with_forbidden = copy.deepcopy(valid)
        with_forbidden[forbidden_key] = forbidden_val
        with pytest.raises(ValidationError):
            validate_manifest_dict(with_forbidden)

    for field, limit in (
        ("version", 64),
        ("publisher", 128),
        ("license", 128),
        ("display_name", 128),
        ("description", 512),
    ):
        at_limit = copy.deepcopy(valid)
        at_limit[field] = "x" * limit
        assert validate_manifest_dict(at_limit).extension_point == "workbench"

        over_limit = copy.deepcopy(valid)
        over_limit[field] = "x" * (limit + 1)
        with pytest.raises(ValidationError):
            validate_manifest_dict(over_limit)


def test_backend_rpc_webview_rejects_image_analysis_caps_without_declaration() -> None:
    from yoao_plugin_sdk.ui_view import PluginUiManifestV1

    def _make_manifest(
        required_capabilities: list[str], allowed_actions: list[str]
    ) -> dict:
        return {
            "panels": [
                {
                    "id": "rpc_panel",
                    "title": "RPC Panel",
                    "slot": "workbench.inspector",
                    "renderer": "webview",
                    "contexts": ["annotate:image"],
                    "methods": ["inspect"],
                    "initial_method": "inspect",
                    "sandbox": {
                        "entry": "panel.worker.js",
                        "media_type": "application/javascript",
                        "sha256": "a" * 64,
                        "size_bytes": 64,
                        "targets": ["web"],
                        "bridge_version": "1.1",
                        "required_capabilities": required_capabilities,
                        "data_source": "backend_rpc",
                        "allowed_actions": allowed_actions,
                    },
                }
            ],
            "rpc_methods": [
                {
                    "name": "inspect",
                    "read_only": True,
                    "output_kind": "ui_view",
                    "view_protocol": "yoao-ui-view/v1",
                }
            ],
        }

    assert (
        PluginUiManifestV1.model_validate(_make_manifest(["rpc.read_only"], []))
        .panels[0]
        .id
        == "rpc_panel"
    )
    for bad_caps, bad_actions in (
        (["rpc.read_only", "image.analyze_read_only"], []),
        (["rpc.read_only", "overlay.heatmap_2d"], []),
        (["rpc.read_only", "image.analyze_read_only"], ["analyze_image"]),
    ):
        with pytest.raises(ValidationError, match="image_analysis"):
            PluginUiManifestV1.model_validate(_make_manifest(bad_caps, bad_actions))


def test_target_devices_align_with_host_and_reject_rocm() -> None:
    assert TARGET_DEVICE_VALUES == ("cpu", "cuda", "mps")
    with pytest.raises(ValidationError, match="device"):
        validate_catalog_artifacts_dict(
            {
                "schema_version": 1,
                "target_artifacts": [
                    {
                        "os": "linux",
                        "arch": "amd64",
                        "device": "rocm",
                        "execution_mode": "uv_venv",
                        "lockfile": "uv.lock",
                        "lockfile_sha256": "a" * 64,
                        "entrypoint": ["demo"],
                    }
                ],
            }
        )
