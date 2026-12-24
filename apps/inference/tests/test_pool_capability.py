"""Contract tests for service-pool capability canonicalization and fingerprinting."""

from __future__ import annotations

import copy
import json
from pathlib import Path

import pytest

from yoao_inference import extract_capabilities
from yoao_inference.pool_capability import (
    canonicalize_capability,
    capability_fingerprint,
    diff_capabilities,
)

_LEGACY_FIXTURE_PATH = (
    Path(__file__).resolve().parent / "fixtures" / "pool_capability_legacy.json"
)


def _sam3_setup(*, with_ui_hints: bool = False) -> dict:
    simplify_prop: dict = {
        "type": "number",
        "minimum": 0.0,
        "maximum": 10.0,
        "default": 1.5,
        "title": "Simplify Tolerance",
        "description": "Polygon simplification tolerance in pixels",
    }
    multimask_prop: dict = {
        "type": "boolean",
        "default": True,
        "title": "Multimask Output",
    }
    output_mode_prop: dict = {
        "type": "string",
        "enum": ["polygon", "mask"],
        "default": "polygon",
        "x-platform-role": "output_geometry",
    }
    if with_ui_hints:
        simplify_prop.update(
            {
                "x-ui-scope": ["point", "interactive_box"],
                "x-ui-placement": "primary",
                "x-ui-widget": "slider",
            }
        )
        multimask_prop.update(
            {
                "x-ui-scope": ["point"],
                "x-ui-placement": "advanced",
                "x-ui-widget": "switch",
            }
        )
        output_mode_prop.update(
            {
                "x-ui-scope": ["point", "interactive_box", "scribble"],
                "x-ui-placement": "primary",
                "x-ui-widget": "segmented",
            }
        )
    return {
        "name": "sam3-plugin",
        "version": "2.1.0",
        "protocol_version": "2",
        "infra": "pytorch",
        "models": [
            {
                "id": "sam3-interactive-seg",
                "display_name": "SAM3 Interactive",
                "task": "interactive_seg",
                "is_interactive": True,
                "supported_prompts": [
                    "point",
                    "interactive_box",
                    "scribble",
                    "exemplar",
                ],
                "supported_inputs": [
                    "point_prompt",
                    "bbox_prompt",
                    "scribble_prompt",
                    "mask_prompt",
                    "full_image",
                ],
                "supported_geometric_outputs": ["polygon", "mask"],
                "params": {
                    "type": "object",
                    "title": "SAM3 Parameters",
                    **({"x-ui-group": "interactive"} if with_ui_hints else {}),
                    "properties": {
                        "simplify_tolerance": simplify_prop,
                        "multimask_output": multimask_prop,
                        "output_mode": output_mode_prop,
                    },
                    "required": ["output_mode"],
                },
            },
            {
                "id": "sam3-tracker",
                "task": "tracker",
                "supported_trackers": ["sam3_video"],
                "params": {
                    "type": "object",
                    "properties": {
                        "max_objects": {
                            "type": "integer",
                            "minimum": 1,
                            "maximum": 64,
                            "default": 8,
                            **(
                                {"x-ui-placement": "advanced", "x-ui-widget": "slider"}
                                if with_ui_hints
                                else {}
                            ),
                        }
                    },
                },
            },
        ],
    }


def test_legacy_golden_fixtures_preserve_exact_canonical_snapshot_and_fingerprint():
    fixture = json.loads(_LEGACY_FIXTURE_PATH.read_text(encoding="utf-8"))
    assert len(fixture["cases"]) == 15
    for case in fixture["cases"]:
        actual_canonical = canonicalize_capability(case["input"])
        actual_fingerprint = capability_fingerprint(case["input"])
        assert actual_canonical == case["canonical"], (
            f"canonical drift in {case['name']}"
        )
        assert actual_fingerprint == case["fingerprint"], (
            f"fingerprint drift in {case['name']}"
        )


def test_multimodel_setup_extract_and_fingerprint_ignore_pure_x_ui_annotations():
    base_caps = extract_capabilities(_sam3_setup(with_ui_hints=False))
    hinted_setup = _sam3_setup(with_ui_hints=True)
    hinted_caps = extract_capabilities(hinted_setup)

    edited_setup = _sam3_setup(with_ui_hints=True)
    edited_props = edited_setup["models"][0]["params"]["properties"]
    edited_props["simplify_tolerance"]["x-ui-placement"] = "advanced"
    edited_props["simplify_tolerance"]["x-ui-widget"] = "input"
    edited_props["simplify_tolerance"]["x-ui-scope"] = ["point"]
    edited_props["simplify_tolerance"]["x-ui-custom-note"] = {"step": 0.1}
    edited_caps = extract_capabilities(edited_setup)

    assert base_caps is not None
    assert hinted_caps is not None
    assert edited_caps is not None

    assert capability_fingerprint(base_caps) == capability_fingerprint(hinted_caps)
    assert capability_fingerprint(base_caps) == capability_fingerprint(edited_caps)
    assert diff_capabilities(base_caps, hinted_caps) is None

    canonical_props = canonicalize_capability(hinted_caps)["models"][0]["params"][
        "properties"
    ]
    assert "x-ui-scope" not in canonical_props["simplify_tolerance"]
    assert "x-ui-placement" not in canonical_props["simplify_tolerance"]
    assert "x-ui-widget" not in canonical_props["simplify_tolerance"]
    assert canonical_props["output_mode"]["x-platform-role"] == "output_geometry"


def test_single_model_fallback_setup_ignores_pure_x_ui_annotations():
    base_setup = {
        "name": "legacy-sam",
        "is_interactive": True,
        "supported_prompts": ["point", "interactive_box"],
        "supported_geometric_outputs": ["polygon"],
        "params": {
            "type": "object",
            "properties": {
                "score_threshold": {
                    "type": "number",
                    "minimum": 0.0,
                    "maximum": 1.0,
                    "default": 0.5,
                }
            },
        },
    }
    hinted_setup = copy.deepcopy(base_setup)
    hinted_setup["params"]["x-ui-layout"] = "compact"
    hinted_setup["params"]["properties"]["score_threshold"].update(
        {
            "x-ui-scope": ["point", "interactive_box"],
            "x-ui-placement": "primary",
            "x-ui-widget": "slider",
        }
    )

    base_caps = extract_capabilities(base_setup)
    hinted_caps = extract_capabilities(hinted_setup)
    assert base_caps is not None and hinted_caps is not None
    assert capability_fingerprint(base_caps) == capability_fingerprint(hinted_caps)
    assert diff_capabilities(base_caps, hinted_caps) is None


@pytest.mark.parametrize(
    ("label", "mutator"),
    [
        (
            "type",
            lambda p: p["properties"]["simplify_tolerance"].__setitem__(
                "type", "integer"
            ),
        ),
        (
            "enum",
            lambda p: p["properties"]["output_mode"].__setitem__(
                "enum", ["polygon", "mask", "bbox"]
            ),
        ),
        (
            "minimum",
            lambda p: p["properties"]["simplify_tolerance"].__setitem__("minimum", 0.5),
        ),
        (
            "maximum",
            lambda p: p["properties"]["simplify_tolerance"].__setitem__(
                "maximum", 20.0
            ),
        ),
        (
            "required",
            lambda p: p.__setitem__("required", ["output_mode", "simplify_tolerance"]),
        ),
        (
            "x-platform-role",
            lambda p: p["properties"]["output_mode"].__setitem__(
                "x-platform-role", "custom_role"
            ),
        ),
    ],
)
def test_real_param_schema_constraint_changes_alter_fingerprint(label, mutator):
    base_setup = _sam3_setup(with_ui_hints=True)
    changed_setup = copy.deepcopy(base_setup)
    mutator(changed_setup["models"][0]["params"])

    base_caps = extract_capabilities(base_setup)
    changed_caps = extract_capabilities(changed_setup)
    assert base_caps is not None and changed_caps is not None
    assert capability_fingerprint(base_caps) != capability_fingerprint(changed_caps), (
        f"expected fingerprint change for {label}"
    )
    mismatch = diff_capabilities(base_caps, changed_caps)
    assert mismatch is not None
    assert mismatch.differing_fields == ("models",)


def test_real_property_named_x_ui_mode_or_display_key_is_never_dropped():
    base = {
        "parameter_schema": {
            "type": "object",
            "properties": {
                "x-ui-mode": {
                    "type": "string",
                    "enum": ["fast", "accurate"],
                    "default": "fast",
                    "x-ui-widget": "select",
                    "title": "Mode",
                },
                "label": {
                    "type": "string",
                    "x-ui-placement": "primary",
                },
            },
        }
    }
    changed_value = copy.deepcopy(base)
    changed_value["parameter_schema"]["properties"]["x-ui-mode"]["enum"] = [
        "fast",
        "accurate",
        "ultra",
    ]
    removed_param = copy.deepcopy(base)
    del removed_param["parameter_schema"]["properties"]["x-ui-mode"]
    removed_label_param = copy.deepcopy(base)
    del removed_label_param["parameter_schema"]["properties"]["label"]

    canonical = canonicalize_capability(base)["parameter_schema"]
    assert "x-ui-mode" in canonical["properties"]
    assert "label" in canonical["properties"]
    assert canonical["properties"]["x-ui-mode"] == {
        "default": "fast",
        "enum": ["accurate", "fast"],
        "type": "string",
    }
    assert canonical["properties"]["label"] == {"type": "string"}

    assert capability_fingerprint(base) != capability_fingerprint(changed_value)
    assert capability_fingerprint(base) != capability_fingerprint(removed_param)
    assert capability_fingerprint(base) != capability_fingerprint(removed_label_param)


def test_data_value_keywords_preserve_x_ui_keys():
    base = {
        "parameter_schema": {
            "type": "object",
            "properties": {
                "payload": {
                    "type": "object",
                    "default": {"x-ui-key": "alpha", "threshold": 0.5},
                    "const": {"x-ui-const": 1},
                    "enum": [{"x-ui-option": "a"}, {"x-ui-option": "b"}],
                    "examples": [{"x-ui-example": True}],
                    "x-ui-placement": "advanced",
                }
            },
        }
    }
    changed_default = copy.deepcopy(base)
    changed_default["parameter_schema"]["properties"]["payload"]["default"][
        "x-ui-key"
    ] = "beta"

    canonical_payload = canonicalize_capability(base)["parameter_schema"]["properties"][
        "payload"
    ]
    assert "x-ui-placement" not in canonical_payload
    assert canonical_payload["default"] == {"threshold": 0.5, "x-ui-key": "alpha"}
    assert canonical_payload["const"] == {"x-ui-const": 1}
    assert canonical_payload["enum"] == [{"x-ui-option": "a"}, {"x-ui-option": "b"}]
    assert canonical_payload["examples"] == [{"x-ui-example": True}]
    assert capability_fingerprint(base) != capability_fingerprint(changed_default)


def test_non_param_schema_fields_preserve_x_ui_keys():
    base = {
        "models": [
            {
                "id": "m1",
                "output_attribute_schema": [{"key": "a", "x-ui-tag": "v1"}],
                "supported_variants": [
                    {
                        "key": "backbone",
                        "default": "vit-l",
                        "variants": [{"id": "vit-l", "x-ui-badge": "fast"}],
                    }
                ],
                "default_variants": {"x-ui-profile": "default"},
                "default_thresholds": {"x-ui-score": 0.4},
                "exemplar_capabilities": {"x-ui-mode": "crop"},
            }
        ]
    }
    canonical_model = canonicalize_capability(base)["models"][0]
    assert canonical_model["output_attribute_schema"] == [
        {"key": "a", "x-ui-tag": "v1"}
    ]
    assert canonical_model["supported_variants"] == [
        {
            "default": "vit-l",
            "key": "backbone",
            "variants": [{"id": "vit-l", "x-ui-badge": "fast"}],
        }
    ]
    assert canonical_model["default_variants"] == {"x-ui-profile": "default"}
    assert canonical_model["default_thresholds"] == {"x-ui-score": 0.4}
    assert canonical_model["exemplar_capabilities"] == {"x-ui-mode": "crop"}

    changed_variants = copy.deepcopy(base)
    changed_variants["models"][0]["default_variants"]["x-ui-profile"] = "high"
    changed_exemplar = copy.deepcopy(base)
    changed_exemplar["models"][0]["exemplar_capabilities"]["x-ui-mode"] = "full"
    assert capability_fingerprint(base) != capability_fingerprint(changed_variants)
    assert capability_fingerprint(base) != capability_fingerprint(changed_exemplar)


def test_nested_json_schema_subschemas_strip_x_ui_annotations_only_at_schema_positions():
    base = {
        "parameter_schema": {
            "type": "object",
            "$defs": {
                "x-ui-box": {
                    "type": "object",
                    "properties": {
                        "x-ui-weight": {"type": "number", "minimum": 0},
                    },
                }
            },
            "properties": {
                "optional_threshold": {
                    "anyOf": [
                        {"type": "number", "minimum": 0.0, "maximum": 1.0},
                        {"type": "null"},
                    ]
                },
                "tags": {
                    "type": "array",
                    "items": {"type": "string", "enum": ["a", "b"]},
                },
                "pair": {
                    "type": "array",
                    "prefixItems": [{"type": "integer"}, {"type": "string"}],
                },
                "tuple_items": {
                    "type": "array",
                    "items": [{"type": "number"}, {"type": "boolean"}],
                },
                "extra": {
                    "type": "object",
                    "additionalProperties": {"type": "string"},
                },
                "strict_obj": {
                    "type": "object",
                    "additionalProperties": False,
                },
                "conditional": {
                    "if": {"properties": {"mode": {"const": "auto"}}},
                    "then": {"required": ["threshold"]},
                    "else": {"not": {"required": ["threshold"]}},
                },
            },
        }
    }
    annotated = copy.deepcopy(base)
    ps = annotated["parameter_schema"]
    ps["$defs"]["x-ui-box"]["x-ui-section"] = "defs"
    ps["$defs"]["x-ui-box"]["properties"]["x-ui-weight"]["x-ui-widget"] = "slider"
    ps["properties"]["optional_threshold"]["anyOf"][0]["x-ui-widget"] = "slider"
    ps["properties"]["optional_threshold"]["anyOf"][1]["x-ui-label"] = "Disabled"
    ps["properties"]["tags"]["items"]["x-ui-widget"] = "select"
    ps["properties"]["pair"]["prefixItems"][0]["x-ui-hint"] = "index"
    ps["properties"]["pair"]["prefixItems"][1]["x-ui-hint"] = "name"
    ps["properties"]["tuple_items"]["items"][0]["x-ui-hint"] = "score"
    ps["properties"]["extra"]["additionalProperties"]["x-ui-widget"] = "input"
    ps["properties"]["conditional"]["if"]["x-ui-internal"] = True
    ps["properties"]["conditional"]["then"]["x-ui-internal"] = True
    ps["properties"]["conditional"]["else"]["not"]["x-ui-internal"] = True

    assert capability_fingerprint(base) == capability_fingerprint(annotated)
    canonical = canonicalize_capability(annotated)["parameter_schema"]
    assert "x-ui-box" in canonical["$defs"]
    assert "x-ui-weight" in canonical["$defs"]["x-ui-box"]["properties"]
    assert (
        "x-ui-widget" not in canonical["$defs"]["x-ui-box"]["properties"]["x-ui-weight"]
    )
    assert canonical["properties"]["strict_obj"]["additionalProperties"] is False

    swapped_tuple = copy.deepcopy(base)
    swapped_tuple["parameter_schema"]["properties"]["pair"]["prefixItems"] = [
        {"type": "string"},
        {"type": "integer"},
    ]
    assert capability_fingerprint(base) != capability_fingerprint(swapped_tuple)


def test_ui_modes_changes_never_alter_pool_fingerprint_while_real_capability_changes_do():
    base_setup = _sam3_setup(with_ui_hints=True)
    with_one_mode = copy.deepcopy(base_setup)
    with_one_mode["ui_modes"] = [
        {
            "id": "sam3-box-polygon",
            "label": "框选分割",
            "description": "拖框生成多边形候选",
            "prompt_family": "interactive_box",
            "model_id": "sam3-interactive-seg",
            "default_params": {"simplify_tolerance": 1.5},
            "default_output_geometry": "polygon",
            "icon": {"kind": "host", "id": "smart-box"},
            "suggested_hotkey": None,
        }
    ]
    with_edited_modes = copy.deepcopy(with_one_mode)
    with_edited_modes["ui_modes"][0]["label"] = "快速框选"
    with_edited_modes["ui_modes"][0]["default_params"] = {"simplify_tolerance": 3.0}
    with_edited_modes["ui_modes"].append(
        {
            "id": "sam3-point-mask",
            "label": "点选 Mask",
            "prompt_family": "point",
            "model_id": "sam3-interactive-seg",
            "default_params": {"multimask_output": False},
            "default_output_geometry": "mask",
            "icon": {"kind": "host", "id": "smart-point"},
            "suggested_hotkey": "Alt+P",
        }
    )

    caps_none = extract_capabilities(base_setup)
    caps_one = extract_capabilities(with_one_mode)
    caps_edited = extract_capabilities(with_edited_modes)
    assert caps_none is not None and caps_one is not None and caps_edited is not None
    assert len(caps_none["ui_modes"]) == 0
    assert len(caps_one["ui_modes"]) == 1
    assert len(caps_edited["ui_modes"]) == 2

    fp_none = capability_fingerprint(caps_none)
    assert fp_none == capability_fingerprint(caps_one)
    assert fp_none == capability_fingerprint(caps_edited)
    assert diff_capabilities(caps_none, caps_edited) is None
    assert "ui_modes" not in canonicalize_capability(caps_edited)

    changed_inputs = copy.deepcopy(with_edited_modes)
    changed_inputs["models"][0]["supported_inputs"].remove("bbox_prompt")
    changed_outputs = copy.deepcopy(with_edited_modes)
    changed_outputs["models"][0]["supported_geometric_outputs"] = ["polygon"]
    changed_params = copy.deepcopy(with_edited_modes)
    changed_params["models"][0]["params"]["properties"]["simplify_tolerance"][
        "maximum"
    ] = 5.0

    for mutated in (changed_inputs, changed_outputs, changed_params):
        mutated_caps = extract_capabilities(mutated)
        assert mutated_caps is not None
        assert capability_fingerprint(mutated_caps) != fp_none
        assert diff_capabilities(caps_edited, mutated_caps) is not None
