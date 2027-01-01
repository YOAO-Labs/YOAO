"""Contract tests for A7 read-only image analysis and bounded 2D heatmaps."""

from __future__ import annotations

import base64
import json
import struct
import uuid

import pytest
from pydantic import ValidationError

from yoao.contracts.inference.backend_control import BackendControlRequest
from yoao.contracts.inference.backend_endpoint import (
    BackendEndpointBinding,
    make_backend_endpoint_subject,
)
from yoao.contracts.plugin.ui import (
    PLUGIN_UI_IMAGE_ANALYSIS_PROTOCOL,
    PLUGIN_UI_SANDBOX_BASE_CAPABILITIES,
    PLUGIN_UI_SANDBOX_IMAGE_ANALYSIS_CAPABILITIES,
    PLUGIN_UI_SANDBOX_SUPPORTED_CAPABILITIES,
    Heatmap2DDataV1,
    HeatmapCoordinateTransformV1,
    PluginUiManifestV1,
    check_plugin_ui_compatibility,
    compute_plugin_ui_approval_diff,
    parse_plugin_image_analysis_result_bytes,
    validate_image_analysis_target,
    validate_sandbox_ui_tree,
)

SHA = "a" * 64


def _valid_image_analysis_ui() -> dict:
    return {
        "panels": [
            {
                "id": "heatmap-inspector",
                "title": "Attribution Lens",
                "slot": "workbench.inspector",
                "renderer": "webview",
                "contexts": ["annotate:image", "review:image"],
                "methods": [],
                "initial_method": None,
                "sandbox": {
                    "entry": "panel.worker.js",
                    "media_type": "application/javascript",
                    "sha256": SHA,
                    "size_bytes": 1024,
                    "targets": ["web", "desktop"],
                    "bridge_version": "1.1",
                    "required_capabilities": [
                        "image.analyze_read_only",
                        "overlay.heatmap_2d",
                    ],
                    "data_source": "backend_rpc",
                    "allowed_actions": ["analyze_image"],
                },
                "image_analysis": {
                    "protocol": PLUGIN_UI_IMAGE_ANALYSIS_PROTOCOL,
                    "method": "analyze_heatmap",
                    "output_types": ["heatmap_2d"],
                    "models": [
                        {
                            "model_id": "classifier-r50",
                            "display_name": "Classifier R50",
                            "output_types": ["heatmap_2d"],
                            "target_groups": [
                                {
                                    "key": "target_class",
                                    "label": "目标类别",
                                    "required": True,
                                    "default": "cat",
                                    "options": [
                                        {"value": "cat", "label": "猫"},
                                        {"value": "dog", "label": "狗"},
                                    ],
                                },
                                {
                                    "key": "layer",
                                    "label": "特征层",
                                    "required": True,
                                    "default": "stage4",
                                    "options": [
                                        {"value": "stage3", "label": "Stage 3"},
                                        {"value": "stage4", "label": "Stage 4"},
                                    ],
                                },
                            ],
                            "supported_colormaps": ["inferno", "viridis", "turbo"],
                            "default_colormap": "inferno",
                            "default_opacity": 0.55,
                        }
                    ],
                },
            }
        ],
        "rpc_methods": [
            {
                "name": "analyze_heatmap",
                "description": "Generate read-only 2D heatmap",
                "read_only": True,
                "output_kind": "image_analysis_heatmap",
                "analysis_protocol": PLUGIN_UI_IMAGE_ANALYSIS_PROTOCOL,
                "timeout_ms": 20_000,
                "input_schema": {
                    "type": "object",
                    "properties": {
                        "smooth": {"type": "boolean", "default": True},
                    },
                    "additionalProperties": False,
                },
            }
        ],
    }


def test_image_analysis_capabilities_are_not_in_base_and_require_explicit_opt_in() -> (
    None
):
    for cap in PLUGIN_UI_SANDBOX_IMAGE_ANALYSIS_CAPABILITIES:
        assert cap not in PLUGIN_UI_SANDBOX_BASE_CAPABILITIES
        assert cap in PLUGIN_UI_SANDBOX_SUPPORTED_CAPABILITIES

    ui = _valid_image_analysis_ui()
    parsed = PluginUiManifestV1.model_validate(ui)
    assert parsed.panels[0].image_analysis is not None
    assert parsed.panels[0].initial_method is None

    base_report = check_plugin_ui_compatibility(
        ui,
        host_bridge_version="1.0",
        host_capabilities=PLUGIN_UI_SANDBOX_BASE_CAPABILITIES,
    )
    assert base_report.compatible is False
    assert "bridge_version:1.1" in base_report.missing_capabilities
    assert "capability:image.analyze_read_only" in base_report.missing_capabilities
    assert "capability:overlay.heatmap_2d" in base_report.missing_capabilities

    full_report = check_plugin_ui_compatibility(ui)
    assert full_report.compatible is True


def test_manifest_rejects_pure_frontend_or_auto_initial_method_image_analysis() -> None:
    with pytest.raises(ValidationError):
        PluginUiManifestV1.model_validate(
            {
                "panels": [
                    {
                        "id": "bad-summary",
                        "title": "Bad",
                        "renderer": "webview",
                        "contexts": ["annotate:image"],
                        "sandbox": {
                            "entry": "panel.worker.js",
                            "sha256": SHA,
                            "size_bytes": 100,
                            "targets": ["web"],
                            "bridge_version": "1.1",
                            "required_capabilities": [
                                "summary.read",
                                "image.analyze_read_only",
                            ],
                            "data_source": "task_summary",
                            "summary_fields": {"fields": ["label"]},
                            "allowed_actions": ["analyze_image"],
                        },
                    }
                ]
            }
        )

    bad_auto = _valid_image_analysis_ui()
    bad_auto["panels"][0]["methods"] = ["analyze_heatmap"]
    bad_auto["panels"][0]["initial_method"] = "analyze_heatmap"
    with pytest.raises(ValidationError, match="image_analysis.method"):
        PluginUiManifestV1.model_validate(bad_auto)

    bad_video = _valid_image_analysis_ui()
    bad_video["panels"][0]["contexts"] = ["annotate:video"]
    with pytest.raises(ValidationError, match="image context"):
        PluginUiManifestV1.model_validate(bad_video)

    bad_video["panels"][0]["contexts"].append("review:image")
    with pytest.raises(ValidationError, match="image contexts only"):
        PluginUiManifestV1.model_validate(bad_video)

    bad_caps = _valid_image_analysis_ui()
    bad_caps["panels"][0]["sandbox"]["required_capabilities"] = [
        "image.analyze_read_only"
    ]
    with pytest.raises(ValidationError, match="overlay.heatmap_2d"):
        PluginUiManifestV1.model_validate(bad_caps)


def test_upgrade_diff_marks_new_image_analysis_as_permission_expansion() -> None:
    old_ui = {
        "panels": [
            {
                "id": "heatmap-inspector",
                "title": "Attribution Lens",
                "renderer": "webview",
                "contexts": ["annotate:image"],
                "methods": ["inspect"],
                "initial_method": "inspect",
                "sandbox": {
                    "entry": "panel.worker.js",
                    "sha256": SHA,
                    "size_bytes": 1024,
                    "targets": ["web"],
                    "bridge_version": "1.0",
                    "required_capabilities": ["rpc.read_only"],
                    "data_source": "backend_rpc",
                    "allowed_actions": [],
                },
            }
        ],
        "rpc_methods": [
            {
                "name": "inspect",
                "read_only": True,
                "output_kind": "ui_view",
            }
        ],
    }
    diff = compute_plugin_ui_approval_diff(old_ui, _valid_image_analysis_ui())
    assert diff["compatible"] is True
    assert diff["permissions_expanded"] is True
    assert any("接收当前图片" in r for r in diff["expansion_reasons"])


def test_heatmap_transform_allows_pixel_rounding_but_not_scale_drift() -> None:
    letterbox = {
        "source_width": 400,
        "source_height": 200,
        "input_width": 224,
        "input_height": 224,
        "scale_x": 0.55,
        "scale_y": 0.55,
        "pad": {"top": 57, "bottom": 57},
    }
    with pytest.raises(ValidationError, match="scale_x"):
        HeatmapCoordinateTransformV1.model_validate(letterbox)
    with pytest.raises(ValidationError, match="scale_y"):
        HeatmapCoordinateTransformV1.model_validate(
            {**letterbox, "scale_x": 0.56, "scale_y": 0.56}
        )

    rounded = HeatmapCoordinateTransformV1.model_validate(
        {**letterbox, "source_height": 197, "scale_x": 0.56, "scale_y": 0.56}
    )
    assert rounded.source_height * rounded.scale_y == pytest.approx(110.32)


@pytest.mark.parametrize("x", [400, 400.00001, 399.99999])
def test_heatmap_crop_must_fit_in_source_even_at_maximum_scale(x: float) -> None:
    with pytest.raises(ValidationError, match="source_width"):
        HeatmapCoordinateTransformV1(
            source_width=400,
            source_height=200,
            input_width=1,
            input_height=200,
            scale_x=1024,
            scale_y=1,
            crop={"x": x, "y": 0, "width": 1 / 1024, "height": 200},
        )


def test_heatmap_stats_count_negative_pixels_but_not_signed_zero() -> None:
    heatmap = Heatmap2DDataV1(
        width=4,
        height=1,
        values=[-1, -0.0, 0.0, 1],
        value_range=(-1, 1),
        transform=HeatmapCoordinateTransformV1(
            source_width=4,
            source_height=1,
            input_width=4,
            input_height=1,
            scale_x=1,
            scale_y=1,
        ),
    )
    assert heatmap.compute_stats().nonzero_fraction == 0.5


def test_heatmap_transforms_encodings_and_rejections() -> None:
    task_id = str(uuid.uuid4())
    vals = [0.0, 0.25, 0.5, 1.0]
    b64 = base64.b64encode(struct.pack("<4f", *vals)).decode("ascii")
    payload = {
        "protocol": PLUGIN_UI_IMAGE_ANALYSIS_PROTOCOL,
        "task_id": task_id,
        "image_version": "a" * 64 + ":r1",
        "model_id": "classifier-r50",
        "output_type": "heatmap_2d",
        "target": {"target_class": "cat", "layer": "stage4"},
        "heatmap": {
            "width": 2,
            "height": 2,
            "encoding": "float32_le_b64",
            "values_b64": b64,
            "value_range": [0.0, 1.0],
            "transform": {
                "source_width": 400,
                "source_height": 200,
                "input_width": 224,
                "input_height": 224,
                "scale_x": 1.28,
                "scale_y": 1.28,
                "crop": {"x": 112.5, "y": 12.5, "width": 175.0, "height": 175.0},
            },
        },
        "summary": "Peak response on target region",
    }
    parsed = parse_plugin_image_analysis_result_bytes(
        json.dumps(payload).encode("utf-8"),
        expected_task_id=task_id,
        expected_image_version="a" * 64 + ":r1",
        expected_width=400,
        expected_height=200,
        expected_model_id="classifier-r50",
        expected_target={"target_class": "cat", "layer": "stage4"},
    )
    stats = parsed.heatmap.compute_stats()
    assert stats.min == 0.0
    assert stats.max == 1.0
    assert stats.nonzero_fraction == 0.75

    zero_payload = {
        **payload,
        "heatmap": {
            "width": 2,
            "height": 2,
            "encoding": "float_list",
            "values": [0.0, 0.0, 0.0, 0.0],
            "value_range": [0.0, 1.0],
            "transform": {
                "source_width": 400,
                "source_height": 200,
                "input_width": 224,
                "input_height": 224,
                "scale_x": 0.56,
                "scale_y": 0.56,
                "pad": {"left": 0, "top": 56, "right": 0, "bottom": 56},
            },
        },
    }
    parsed_zero = parse_plugin_image_analysis_result_bytes(
        json.dumps(zero_payload).encode("utf-8"),
        expected_task_id=task_id,
        expected_image_version="a" * 64 + ":r1",
        expected_width=400,
        expected_height=200,
        expected_model_id="classifier-r50",
        expected_target={"target_class": "cat", "layer": "stage4"},
    )
    assert parsed_zero.heatmap.compute_stats().nonzero_fraction == 0.0

    with pytest.raises(ValueError, match="task_id"):
        parse_plugin_image_analysis_result_bytes(
            json.dumps(payload).encode("utf-8"),
            expected_task_id=str(uuid.uuid4()),
            expected_image_version="a" * 64 + ":r1",
            expected_width=400,
            expected_height=200,
            expected_model_id="classifier-r50",
            expected_target={"target_class": "cat", "layer": "stage4"},
        )

    nan_b64 = base64.b64encode(struct.pack("<4f", 0.0, float("nan"), 0.5, 1.0)).decode(
        "ascii"
    )
    nan_payload = {
        **payload,
        "heatmap": {**payload["heatmap"], "values_b64": nan_b64},
    }
    with pytest.raises(ValueError, match="non-finite"):
        parse_plugin_image_analysis_result_bytes(
            json.dumps(nan_payload).encode("utf-8"),
            expected_task_id=task_id,
            expected_image_version="a" * 64 + ":r1",
            expected_width=400,
            expected_height=200,
            expected_model_id="classifier-r50",
            expected_target={"target_class": "cat", "layer": "stage4"},
        )

    url_payload = {**payload, "summary": "See https://evil.example/leak"}
    with pytest.raises(ValueError, match="URL"):
        parse_plugin_image_analysis_result_bytes(
            json.dumps(url_payload).encode("utf-8"),
            expected_task_id=task_id,
            expected_image_version="a" * 64 + ":r1",
            expected_width=400,
            expected_height=200,
            expected_model_id="classifier-r50",
            expected_target={"target_class": "cat", "layer": "stage4"},
        )

    with pytest.raises(ValidationError, match="scale_x"):
        HeatmapCoordinateTransformV1(
            source_width=400,
            source_height=200,
            input_width=224,
            input_height=224,
            scale_x=2.0,
            scale_y=0.56,
            pad={"left": 0, "top": 56, "right": 0, "bottom": 56},
        )

    with pytest.raises(ValidationError, match="outside value_range"):
        Heatmap2DDataV1(
            width=2,
            height=1,
            encoding="float_list",
            values=[0.2, 1.5],
            value_range=(0.0, 1.0),
            transform=HeatmapCoordinateTransformV1(
                source_width=100,
                source_height=50,
                input_width=100,
                input_height=50,
                scale_x=1.0,
                scale_y=1.0,
            ),
        )


def test_target_validation_sandbox_tree_and_backend_control_request() -> None:
    manifest = PluginUiManifestV1.model_validate(_valid_image_analysis_ui())
    model_spec = manifest.panels[0].image_analysis.models[0]

    assert validate_image_analysis_target({"target_class": "dog"}, model_spec) == {
        "target_class": "dog",
        "layer": "stage4",
    }
    with pytest.raises(ValueError, match="not an allowed option"):
        validate_image_analysis_target({"target_class": "elephant"}, model_spec)

    tree = validate_sandbox_ui_tree(
        {
            "protocol": "yoao-sandbox-ui/v1",
            "root": {
                "type": "input",
                "input_type": "range",
                "label": "透明度",
                "value": "0.6",
                "min": 0,
                "max": 1,
                "step": 0.05,
                "event_id": "opacity.change",
            },
            "host_actions": [
                {
                    "id": "run",
                    "label": "生成热图",
                    "kind": "analyze_image",
                    "model_id": "classifier-r50",
                    "target": {"target_class": "cat", "layer": "stage4"},
                    "params": {"smooth": True},
                    "style": "primary",
                }
            ],
            "heatmap_display": {
                "result_ref": "hm_abc123",
                "visible": True,
                "colormap": "viridis",
                "opacity": 0.6,
            },
        }
    )
    assert tree["heatmap_display"]["colormap"] == "viridis"
    assert tree["host_actions"][0]["kind"] == "analyze_image"
    render = {"protocol": tree["protocol"], "root": tree["root"]}
    assert "heatmap_display" not in validate_sandbox_ui_tree(render)
    assert (
        validate_sandbox_ui_tree({**render, "heatmap_display": None})["heatmap_display"]
        is None
    )

    req_id = uuid.uuid4()
    reg_id = uuid.uuid4()
    binding = BackendEndpointBinding(
        kind="scope",
        scope_id=uuid.uuid4(),
        control_id=None,
        attempt_id=req_id,
        capability="a" * 64,
    )
    subject = make_backend_endpoint_subject(
        reg_id,
        request_id=req_id,
        purpose="execution",
        binding=binding,
        subject="v1.AAAA",
    )
    control_req = BackendControlRequest(
        kind="registered",
        schema="aap-inference-backend-control/v1",
        operation="plugin_image_analysis",
        request_id=req_id,
        registry_id=reg_id,
        endpoint_subject=subject,
        binding=binding,
        body={
            "method": "analyze_heatmap",
            "panel_id": "heatmap-inspector",
            "expected_revision": 1,
            "model_variants": {},
            "timeout_ms": 20_000,
            "payload": {"task_id": str(uuid.uuid4())},
        },
    )
    assert control_req.operation == "plugin_image_analysis"
