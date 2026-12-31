"""Unit and contract tests for yoao.contracts.plugin.ui and inference plugin_ui_rpc."""

from __future__ import annotations

import json
import subprocess
import sys
import uuid

import pytest
from pydantic import ValidationError
from yoao.contracts.inference.backend_control import (
    BACKEND_CONTROL_PROTOCOL,
    BackendControlRequest,
)
from yoao.contracts.inference.backend_endpoint import (
    BackendEndpointAuthority,
    BackendEndpointBinding,
    BackendEndpointSubject,
)
from yoao.contracts.inference.plugin import (
    InferenceExtensionManifestV1,
    PluginManifest,
)
from yoao.contracts.plugin.ui import (
    PLUGIN_UI_MAX_PAYLOAD_BYTES,
    PLUGIN_UI_PROPOSAL_PROTOCOL,
    PLUGIN_UI_VIEW_PROTOCOL,
    PluginUiManifestV1,
    PluginUiViewV1,
    ProposalBundlePatchSelectedAttributesV1,
    ProposalBundleProposeCandidatesV1,
    build_synthetic_ui_trial_envelope,
    check_plugin_ui_compatibility,
    compute_plugin_ui_approval_diff,
    parse_plugin_proposal_bundle_bytes,
    parse_plugin_ui_view_bytes,
    validate_plugin_proposal_bundle,
    validate_rpc_input_against_schema,
    validate_ui_view_against_panel,
)


def _sample_ui_dict() -> dict:
    return {
        "panels": [
            {
                "id": "inspect",
                "title": "必填属性质检",
                "description": "检查标注必填属性",
                "slot": "workbench.inspector",
                "renderer": "declarative",
                "view_protocol": PLUGIN_UI_VIEW_PROTOCOL,
                "contexts": [
                    "annotate:image",
                    "annotate:video",
                    "review:image",
                    "review:video",
                ],
                "methods": ["inspect_required_attributes", "filter_issues"],
                "initial_method": "inspect_required_attributes",
            }
        ],
        "rpc_methods": [
            {
                "name": "inspect_required_attributes",
                "description": "检查缺失的必填属性",
                "read_only": True,
                "output_kind": "ui_view",
                "view_protocol": PLUGIN_UI_VIEW_PROTOCOL,
                "timeout_ms": 5000,
                "input_schema": {
                    "type": "object",
                    "properties": {
                        "only_missing": {"type": "boolean", "default": True},
                        "label_filter": {"type": "string", "maxLength": 64},
                    },
                    "additionalProperties": False,
                },
            },
            {
                "name": "filter_issues",
                "read_only": True,
                "output_kind": "ui_view",
                "view_protocol": PLUGIN_UI_VIEW_PROTOCOL,
                "timeout_ms": 5000,
                "input_schema": {
                    "type": "object",
                    "properties": {
                        "only_missing": {"type": "boolean", "default": True},
                    },
                    "additionalProperties": False,
                },
            },
        ],
    }


def _sample_inference_manifest(
    *, execution_mode: str = "container", ui: dict | None = None
) -> dict:
    payload: dict = {
        "manifest_schema": "yoao-extension-manifest/v1",
        "extension_point": "inference",
        "plugin_id": "yoao.sample.attribute-qc",
        "version": "1.0.0",
        "publisher": "YOAO Official",
        "license": "MIT",
        "protocol_version": "yoao-inference/v2",
        "capabilities": ["inference"],
        "extension": {
            "execution_mode": execution_mode,
            "models": [
                {
                    "id": "attribute-qc-rules",
                    "task": "classify",
                    "is_interactive": False,
                    "supported_prompts": ["none"],
                    "supported_inputs": ["full_image"],
                    "supported_geometric_outputs": [],
                }
            ],
            "pools": {"rules": {"cap": 2}},
            "compute": {"device": "cpu", "gpu_memory_mb": 0},
            "asset_manifest_sha256": "a" * 64
            if execution_mode == "container"
            else None,
        },
    }
    if execution_mode == "container":
        payload["entrypoint"] = ["python3", "-m", "uvicorn", "main:app"]
        payload["resource"] = {"memory_mb": 256}
    if ui is not None:
        payload["ui"] = ui
    return payload


def test_manifest_ui_projection_and_direct_rejection() -> None:
    ui = _sample_ui_dict()
    layered = InferenceExtensionManifestV1.model_validate(
        _sample_inference_manifest(execution_mode="container", ui=ui)
    )
    projected = layered.to_plugin_manifest(
        artifact="ghcr.io/yoao/qc@sha256:" + "1" * 64
    )
    assert isinstance(projected, PluginManifest)
    assert projected.ui is not None
    assert projected.ui.panels[0].id == "inspect"

    no_ui = InferenceExtensionManifestV1.model_validate(
        _sample_inference_manifest(execution_mode="container", ui=None)
    ).to_plugin_manifest(artifact="ghcr.io/yoao/qc@sha256:" + "1" * 64)
    assert "ui" not in no_ui.model_dump(mode="json")

    with pytest.raises(
        ValidationError, match="direct inference manifest must not declare ui"
    ):
        InferenceExtensionManifestV1.model_validate(
            _sample_inference_manifest(execution_mode="direct", ui=ui)
        )


def test_manifest_ui_bounds_and_invalid_declarations() -> None:
    ui = _sample_ui_dict()
    parsed = PluginUiManifestV1.model_validate(ui)
    assert len(parsed.panels) == 1

    too_many_panels = {
        **ui,
        "panels": [{**ui["panels"][0], "id": f"p-{i}"} for i in range(5)],
    }
    with pytest.raises(ValidationError):
        PluginUiManifestV1.model_validate(too_many_panels)

    long_title = {
        **ui,
        "panels": [{**ui["panels"][0], "title": "x" * 33}],
    }
    with pytest.raises(ValidationError):
        PluginUiManifestV1.model_validate(long_title)

    bad_init = {
        **ui,
        "panels": [{**ui["panels"][0], "initial_method": "other_method"}],
    }
    with pytest.raises(ValidationError):
        PluginUiManifestV1.model_validate(bad_init)

    for mutation in (
        {"read_only": False},
        {"output_kind": "data"},
        {"output_kind": "proposal_bundle"},
        {"timeout_ms": 0},
        {"timeout_ms": 15001},
        {"name": "../escape"},
        {"input_schema": {"type": "object", "$ref": "https://evil.example/s.json"}},
        {
            "input_schema": {
                "type": "object",
                "properties": {},
                "additionalProperties": True,
            }
        },
    ):
        mutated = {
            **ui,
            "rpc_methods": [{**ui["rpc_methods"][0], **mutation}, ui["rpc_methods"][1]],
        }
        with pytest.raises(ValidationError):
            PluginUiManifestV1.model_validate(mutated)


@pytest.mark.parametrize(
    ("pattern", "error"),
    [(r"(?=a)a", "look-around"), (r"(a)\1", "backreferences"), ("[", "unclosed")],
)
def test_manifest_rejects_invalid_or_unsupported_patterns(
    pattern: str, error: str
) -> None:
    ui = _sample_ui_dict()
    label_filter = ui["rpc_methods"][0]["input_schema"]["properties"]["label_filter"]
    label_filter["pattern"] = pattern

    with pytest.raises(
        ValidationError, match=r"label_filter\.pattern.*rust-regex"
    ) as exc:
        PluginUiManifestV1.model_validate(ui)
    assert error in str(exc.value)


def test_rpc_input_patterns_search_within_values() -> None:
    ui_dict = _sample_ui_dict()
    ui_dict["rpc_methods"][0]["input_schema"]["properties"]["label_filter"].update(
        pattern=r"[0-9]+", default="label-12-draft"
    )
    ui = PluginUiManifestV1.model_validate(ui_dict)
    method = ui.rpc_methods[0]
    envelope = build_synthetic_ui_trial_envelope(ui.panels[0], method)

    validate_rpc_input_against_schema(envelope["input"], method.input_schema)
    validate_rpc_input_against_schema({"label_filter": "draft-34"}, method.input_schema)
    with pytest.raises(ValueError, match=r"input\.label_filter does not match pattern"):
        validate_rpc_input_against_schema(
            {"label_filter": "draft"}, method.input_schema
        )


def test_rpc_pattern_rejects_pathological_trial_default_within_deadline() -> None:
    ui = _sample_ui_dict()
    ui["rpc_methods"][0]["input_schema"]["properties"]["label_filter"].update(
        pattern=r"^(a+)+$", default="a" * 63 + "!"
    )
    subprocess.run(
        [
            sys.executable,
            "-c",
            """
import json
import sys

from yoao.contracts.plugin.ui import (
    PluginUiManifestV1,
    build_synthetic_ui_trial_envelope,
    validate_rpc_input_against_schema,
)

ui = PluginUiManifestV1.model_validate(json.loads(sys.argv[1]))
method = ui.rpc_methods[0]
envelope = build_synthetic_ui_trial_envelope(ui.panels[0], method)
try:
    validate_rpc_input_against_schema(envelope["input"], method.input_schema)
except ValueError as exc:
    assert str(exc) == "input.label_filter does not match pattern"
else:
    raise AssertionError("expected the trial default to fail pattern validation")
""",
            json.dumps(ui),
        ],
        check=True,
        timeout=5,
    )


def test_compatibility_report_lists_exact_missing_capabilities() -> None:
    bad_ui = {
        "panels": [
            {
                "id": "custom",
                "title": "Custom",
                "slot": "project.view",
                "renderer": "custom_canvas",
                "view_protocol": "yoao-ui-view/v2",
                "contexts": ["annotate:3d"],
                "methods": ["m1"],
                "initial_method": "m1",
                "proposal_methods": ["p1"],
            }
        ],
        "rpc_methods": [
            {
                "name": "m1",
                "read_only": False,
                "output_kind": "raw_data",
                "view_protocol": "yoao-ui-view/v2",
                "proposal_protocol": "yoao-ui-proposal/v2",
            }
        ],
    }
    report = check_plugin_ui_compatibility(bad_ui)
    assert report.compatible is False
    assert "slot:project.view" in report.missing_capabilities
    assert "renderer:custom_canvas" in report.missing_capabilities
    assert "view_protocol:yoao-ui-view/v2" in report.missing_capabilities
    assert "context:annotate:3d" in report.missing_capabilities
    assert "output_kind:raw_data" in report.missing_capabilities
    assert "proposal_protocol:yoao-ui-proposal/v2" in report.missing_capabilities

    webview_disabled = check_plugin_ui_compatibility(
        {
            "panels": [
                {
                    "id": "wb",
                    "title": "WB",
                    "renderer": "webview",
                    "contexts": ["annotate:image"],
                }
            ]
        },
        allow_webview=False,
    )
    assert webview_disabled.compatible is False
    assert "renderer:webview" in webview_disabled.missing_capabilities


def test_view_protocol_all_eight_nodes_and_security_rejections() -> None:
    full_view = {
        "protocol": PLUGIN_UI_VIEW_PROTOCOL,
        "title": "属性质检",
        "summary": "发现 1 项缺漏",
        "nodes": [
            {
                "type": "metric_row",
                "items": [{"label": "缺项", "value": 1, "tone": "danger"}],
            },
            {
                "type": "kv_list",
                "title": "上下文",
                "items": [{"key": "模式", "value": "annotate:image", "mono": True}],
            },
            {
                "type": "alert",
                "tone": "caution",
                "title": "存在缺项",
                "message": "请检查",
            },
            {"type": "markdown", "content": "**说明**\n- 仅只读展示"},
            {
                "type": "action_bar",
                "actions": [
                    {
                        "kind": "focus_annotation",
                        "label": "定位",
                        "annotation_id": "ann-1",
                        "frame_index": 0,
                    },
                    {"kind": "seek_frame", "label": "跳帧", "frame_index": 12},
                    {
                        "kind": "invoke_rpc",
                        "label": "重查",
                        "method": "inspect_required_attributes",
                        "input": {"only_missing": True},
                    },
                ],
            },
            {
                "type": "section",
                "title": "详情",
                "children": [
                    {
                        "type": "table",
                        "columns": [{"key": "label", "label": "类别"}],
                        "rows": [
                            {
                                "id": "ann-1",
                                "cells": {"label": "person"},
                                "action": {
                                    "kind": "focus_annotation",
                                    "label": "定位",
                                    "annotation_id": "ann-1",
                                },
                            }
                        ],
                    },
                    {
                        "type": "form",
                        "submit_label": "筛选",
                        "method": "filter_issues",
                        "schema": {
                            "type": "object",
                            "properties": {"only_missing": {"type": "boolean"}},
                            "additionalProperties": False,
                        },
                        "initial_values": {"only_missing": True},
                    },
                ],
            },
        ],
    }
    ui = PluginUiManifestV1.model_validate(_sample_ui_dict())
    schemas = {m.name: m.input_schema for m in ui.rpc_methods}
    parsed = parse_plugin_ui_view_bytes(
        json.dumps(full_view).encode("utf-8"),
        allowed_methods=ui.panels[0].methods,
        method_schemas=schemas,
    )
    assert isinstance(parsed, PluginUiViewV1)

    bad_nested = json.loads(json.dumps(full_view))
    bad_nested["nodes"][5]["children"][0]["rows"][0]["action"] = {
        "kind": "invoke_rpc",
        "label": "越权",
        "method": "undeclared_method",
        "input": {},
    }
    with pytest.raises(ValueError, match="not declared"):
        validate_ui_view_against_panel(bad_nested, allowed_methods=ui.panels[0].methods)

    bad_proposal = {
        "protocol": PLUGIN_UI_VIEW_PROTOCOL,
        "nodes": [
            {
                "type": "action_bar",
                "actions": [{"kind": "propose_patch", "label": "写入"}],
            }
        ],
    }
    with pytest.raises(ValidationError):
        PluginUiViewV1.model_validate(bad_proposal)

    deep = {"type": "alert", "title": "leaf"}
    for i in range(4):
        deep = {"type": "section", "title": f"L{i}", "children": [deep]}
    with pytest.raises(ValidationError, match="depth"):
        PluginUiViewV1.model_validate(
            {"protocol": PLUGIN_UI_VIEW_PROTOCOL, "nodes": [deep]}
        )

    many = {
        "protocol": PLUGIN_UI_VIEW_PROTOCOL,
        "nodes": [
            {
                "type": "section",
                "title": f"S{i}",
                "children": [{"type": "alert", "title": f"A{j}"} for j in range(50)],
            }
            for i in range(4)
        ],
    }
    with pytest.raises(ValidationError, match="node count"):
        PluginUiViewV1.model_validate(many)

    with pytest.raises(ValueError, match="maximum size"):
        parse_plugin_ui_view_bytes(
            b" " * (PLUGIN_UI_MAX_PAYLOAD_BYTES + 1),
            allowed_methods=ui.panels[0].methods,
        )


def test_approval_diff_and_synthetic_trial_envelope() -> None:
    ui_v1 = _sample_ui_dict()
    diff_first = compute_plugin_ui_approval_diff(None, ui_v1)
    assert diff_first["has_changes"] is True
    assert diff_first["compatible"] is True
    assert diff_first["permissions_expanded"] is True
    assert len(diff_first["panels_added"]) == 1

    ui_copy = json.loads(json.dumps(ui_v1))
    ui_copy["panels"][0]["title"] = "属性质检 v1.1"
    ui_copy["panels"][0]["description"] = "仅修改说明文案"
    diff_copy = compute_plugin_ui_approval_diff(ui_v1, ui_copy)
    assert diff_copy["has_changes"] is True
    assert diff_copy["compatible"] is True
    assert diff_copy["permissions_expanded"] is False
    assert diff_copy["panels_changed"][0]["copy_only"] is True

    ui_expanded = json.loads(json.dumps(ui_v1))
    ui_expanded["rpc_methods"][0]["input_schema"]["properties"]["extra_flag"] = {
        "type": "boolean"
    }
    diff_exp = compute_plugin_ui_approval_diff(ui_v1, ui_expanded)
    assert diff_exp["permissions_expanded"] is True
    assert diff_exp["methods_changed"][0]["input_scope_expanded"] is True

    parsed_ui = PluginUiManifestV1.model_validate(ui_v1)
    envelope = build_synthetic_ui_trial_envelope(
        parsed_ui.panels[0], parsed_ui.rpc_methods[0]
    )
    assert envelope["trial"] is True
    validate_rpc_input_against_schema(
        envelope["input"], parsed_ui.rpc_methods[0].input_schema
    )


def test_backend_control_request_plugin_ui_rpc_validation() -> None:
    req_id = uuid.uuid4()
    reg_id = uuid.uuid4()
    subject = BackendEndpointSubject(
        schema="aap-inference-backend-endpoint/v1",
        request_id=req_id,
        registry_id=reg_id,
        purpose="backend_read",
        authority=None,
        subject="v1.AAAA",
    )
    req = BackendControlRequest(
        kind="registered",
        schema=BACKEND_CONTROL_PROTOCOL,
        operation="plugin_ui_rpc",
        request_id=req_id,
        registry_id=reg_id,
        endpoint_subject=subject,
        binding=None,
        body={
            "panel_id": "inspect",
            "method": "inspect_required_attributes",
            "expected_revision": 1,
            "timeout_ms": 5000,
            "payload": {"hello": "world"},
        },
    )
    assert req.operation == "plugin_ui_rpc"

    scope_id = uuid.uuid4()
    authority = BackendEndpointAuthority(
        kind="scope", scope_id=scope_id, control_id=None, attempt_id=req_id
    )
    binding = BackendEndpointBinding(
        kind="scope",
        scope_id=scope_id,
        control_id=None,
        attempt_id=req_id,
        capability="a" * 64,
    )
    exec_subject = BackendEndpointSubject(
        schema="aap-inference-backend-endpoint/v1",
        request_id=req_id,
        registry_id=reg_id,
        purpose="execution",
        authority=authority,
        subject="v1.AAAA",
    )
    with pytest.raises(ValidationError):
        BackendControlRequest(
            kind="registered",
            schema=BACKEND_CONTROL_PROTOCOL,
            operation="plugin_ui_rpc",
            request_id=req_id,
            registry_id=reg_id,
            endpoint_subject=exec_subject,
            binding=binding,
            body={
                "panel_id": "inspect",
                "method": "inspect_required_attributes",
                "expected_revision": 1,
                "timeout_ms": 5000,
                "payload": {},
            },
        )

    with pytest.raises(ValidationError):
        BackendControlRequest(
            kind="registered",
            schema=BACKEND_CONTROL_PROTOCOL,
            operation="plugin_ui_rpc",
            request_id=req_id,
            registry_id=reg_id,
            endpoint_subject=subject,
            binding=None,
            body={
                "panel_id": "inspect",
                "method": "../predict",
                "expected_revision": 1,
                "timeout_ms": 5000,
                "payload": {},
            },
        )


def test_proposal_methods_manifest_and_upgrade_diff() -> None:
    ro_ui = _sample_ui_dict()
    prop_ui = json.loads(json.dumps(ro_ui))
    prop_ui["panels"][0]["proposal_methods"] = ["propose_missing_attributes"]
    prop_ui["rpc_methods"].append(
        {
            "name": "propose_missing_attributes",
            "description": "建议补齐选中标注的必填属性",
            "read_only": False,
            "output_kind": "proposal_bundle",
            "timeout_ms": 5000,
            "input_schema": {
                "type": "object",
                "properties": {},
                "additionalProperties": False,
            },
        }
    )
    parsed = PluginUiManifestV1.model_validate(prop_ui)
    assert parsed.panels[0].proposal_methods == ["propose_missing_attributes"]

    diff = compute_plugin_ui_approval_diff(ro_ui, prop_ui)
    assert diff["compatible"] is True
    assert diff["permissions_expanded"] is True
    assert any("写提案" in r for r in diff["expansion_reasons"])
    assert diff["panels_changed"][0]["proposal_methods_added"] == [
        "propose_missing_attributes"
    ]

    mixed_panel = json.loads(json.dumps(prop_ui))
    mixed_panel["panels"][0]["methods"].append("propose_missing_attributes")
    with pytest.raises(ValidationError):
        PluginUiManifestV1.model_validate(mixed_panel)

    bad_ro_proposal = json.loads(json.dumps(prop_ui))
    bad_ro_proposal["rpc_methods"][-1]["read_only"] = True
    with pytest.raises(ValidationError):
        PluginUiManifestV1.model_validate(bad_ro_proposal)


def test_proposal_bundle_v1_candidates_and_attribute_patch_validation() -> None:
    req_id = "req-001"
    src_rev = "rev-abc"
    cand_bundle = {
        "protocol": PLUGIN_UI_PROPOSAL_PROTOCOL,
        "kind": "propose_candidates",
        "request_id": req_id,
        "source_revision": src_rev,
        "title": "候选框建议",
        "candidates": [
            {
                "id": "cand-1",
                "label": "person",
                "geometry": {"type": "bbox", "x": 0.1, "y": 0.2, "w": 0.3, "h": 0.4},
                "score": 0.92,
                "attributes": {"occluded": "none"},
            },
            {
                "id": "cand-2",
                "label": "person",
                "geometry": {
                    "type": "polygon",
                    "points": [[0.1, 0.1], [0.4, 0.1], [0.4, 0.5]],
                },
            },
        ],
    }
    parsed = parse_plugin_proposal_bundle_bytes(
        json.dumps(cand_bundle).encode("utf-8"),
        expected_request_id=req_id,
        expected_source_revision=src_rev,
    )
    assert isinstance(parsed, ProposalBundleProposeCandidatesV1)
    assert len(parsed.candidates) == 2

    patch_bundle = {
        "protocol": PLUGIN_UI_PROPOSAL_PROTOCOL,
        "kind": "patch_selected_attributes",
        "request_id": req_id,
        "source_revision": src_rev,
        "patch": {
            "annotation_id": "ann-1",
            "expected_version": 3,
            "attributes": {"occluded": "none"},
            "reason": "补齐必填属性",
        },
    }
    parsed_patch = validate_plugin_proposal_bundle(
        patch_bundle,
        expected_request_id=req_id,
        expected_source_revision=src_rev,
    )
    assert isinstance(parsed_patch, ProposalBundlePatchSelectedAttributesV1)
    assert parsed_patch.patch.expected_version == 3

    for bad_payload in (
        {**cand_bundle, "candidates": []},
        {
            **cand_bundle,
            "candidates": [cand_bundle["candidates"][0], cand_bundle["candidates"][0]],
        },
        {**cand_bundle, "patch": patch_bundle["patch"]},
        {**cand_bundle, "request_id": "wrong-req"},
        {**cand_bundle, "source_revision": "wrong-rev"},
        {
            **cand_bundle,
            "candidates": [
                {
                    "id": "oob",
                    "label": "person",
                    "geometry": {
                        "type": "bbox",
                        "x": 0.9,
                        "y": 0.2,
                        "w": 0.3,
                        "h": 0.2,
                    },
                }
            ],
        },
        {
            **cand_bundle,
            "candidates": [
                {
                    "id": "zero-area",
                    "label": "person",
                    "geometry": {
                        "type": "polygon",
                        "points": [[0.1, 0.1], [0.2, 0.1], [0.3, 0.1]],
                    },
                }
            ],
        },
        {
            **cand_bundle,
            "candidates": [
                {
                    "id": "forged-rle",
                    "label": "person",
                    "geometry": {"type": "raster_mask", "rle": [1, 2, 3]},
                }
            ],
        },
        {
            **patch_bundle,
            "patch": {
                "annotation_id": "ann-1",
                "expected_version": 3,
                "attributes": {"geometry": {"x": 0}},
            },
        },
        {
            **patch_bundle,
            "patch": {
                "annotation_id": "ann-1",
                "expected_version": 3,
                "attributes": {"is_locked": False},
            },
        },
        {
            **patch_bundle,
            "patch": {
                "annotation_id": "ann-1",
                "expected_version": 3,
                "attributes": {},
            },
        },
    ):
        with pytest.raises((ValidationError, ValueError)):
            validate_plugin_proposal_bundle(
                bad_payload,
                expected_request_id=req_id,
                expected_source_revision=src_rev,
            )
