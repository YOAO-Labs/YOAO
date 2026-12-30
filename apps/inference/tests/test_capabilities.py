from __future__ import annotations

import pytest

from yoao.contracts.protocol_v2 import vocab
from yoao.contracts.protocol_v2.lifecycle import ManagedLifecycleCapabilities

from yoao.contracts.inference.capabilities import CapabilityLimits
from yoao_inference import (
    ModelCapability,
    derive_modalities,
    extract_capabilities,
    normalize_setup_response,
    resolve_model_task,
)
from yoao_inference.capability_registry import (
    GEOMETRY_VALUES,
    INFRA_VALUES,
    INPUT_VALUES,
    MODALITY_VALUES,
    PROMPTS_INTERACTIVE_ROUTE,
    PROMPTS_REQUIRES_INPUT,
    TASK_DEFAULT_GEOMETRY,
    TASK_VALUES,
    TASKS,
)


def test_capability_limits_keep_app_defaults_and_are_explicitly_overridable():
    assert CapabilityLimits() == CapabilityLimits(
        video_tracker_window_size_frames=300,
        video_tracker_sam3_window_size_frames=16,
    )
    caps = extract_capabilities(
        {
            "models": [
                {
                    "id": "sam3",
                    "task": "tracker",
                    "supported_trackers": ["sam3_video"],
                    "max_window_frames": 64,
                },
                {
                    "id": "generic",
                    "task": "tracker",
                    "supported_trackers": ["bytetrack"],
                    "max_window_frames": 64,
                },
            ]
        },
        limits=CapabilityLimits(
            video_tracker_window_size_frames=40,
            video_tracker_sam3_window_size_frames=6,
        ),
    )
    assert [model["max_window_frames"] for model in caps["models"]] == [6, 40]


@pytest.mark.parametrize(
    "identity",
    [
        {"weights_version": "legacy", "model_version": "label"},
        {"weights_release_id": "release"},
        {"weights_release_id": "release", "weights_sha256": "A" * 64},
        {"weights_release_id": " release", "weights_sha256": "a" * 64},
        {"weights_release_id": "release", "weights_sha256": 1},
        {"weights_release_id": "release", "weights_sha256": "a" * 64},
    ],
)
def test_exact_per_model_weights_identity_survives_normalization_only_as_a_pair(
    identity,
):
    caps = extract_capabilities(
        {
            "models": [
                {
                    "id": "tracker",
                    "task": "tracker",
                    "supported_trackers": ["sam2_video"],
                    **identity,
                }
            ]
        }
    )
    result = caps["models"][0]
    expected = (
        identity.get("weights_release_id") == "release"
        and identity.get("weights_sha256") == "a" * 64
    )
    assert ("weights_release_id" in result) is expected
    assert ("weights_sha256" in result) is expected
    if expected:
        assert (
            ModelCapability.model_validate(result).model_dump()["weights_sha256"]
            == "a" * 64
        )


def test_capability_snapshot_handles_empty_and_legacy_backends():
    assert extract_capabilities(None) is None
    assert extract_capabilities({}) is None

    caps = extract_capabilities(
        {
            "name": "legacy",
            "supported_prompts": ["text"],
            "supported_geometric_outputs": ["bbox"],
        }
    )
    assert caps["models"][0]["task"] == "detect"
    assert caps["models"][0]["supported_inputs"] == ["full_image"]
    assert caps["modalities"] == ["image"]


def test_top_level_text_outputs_keep_each_models_first_seen_union():
    caps = extract_capabilities(
        {
            "models": [
                {
                    "id": "first",
                    "task": "detect",
                    "supported_text_outputs": ["box", "mask"],
                },
                {
                    "id": "second",
                    "task": "detect",
                    "supported_text_outputs": ["mask", "both"],
                },
            ]
        }
    )
    assert caps["supported_text_outputs"] == ["box", "mask", "both"]
    assert [model["supported_text_outputs"] for model in caps["models"]] == [
        ["box", "mask"],
        ["mask", "both"],
    ]


def test_tracker_and_lidar_modalities_are_derived_in_canonical_order():
    caps = extract_capabilities(
        {
            "supported_prompts": ["none"],
            "supported_trackers": ["bytetrack"],
            "models": [
                {
                    "id": "image",
                    "task": "detect",
                    "supported_prompts": ["none"],
                },
                {
                    "id": "video",
                    "task": "tracker",
                    "supported_trackers": ["bytetrack"],
                },
                {
                    "id": "lidar",
                    "task": "detect",
                    "supported_geometric_outputs": ["lidar_box_3d"],
                },
            ],
        }
    )
    assert caps["modalities"] == ["image", "video", "lidar"]
    assert derive_modalities(None) == []


def test_capability_warning_diagnostics_keep_unknown_values():
    caps = extract_capabilities(
        {
            "models": [
                {
                    "id": "m1",
                    "task": "seg",
                    "supported_prompts": ["boxes"],
                    "supported_geometric_outputs": ["circle"],
                }
            ]
        }
    )
    model = caps["models"][0]
    assert model["task"] == "seg"
    assert model["supported_prompts"] == ["boxes"]
    warnings = {(item["field"], item["value"]) for item in caps["warnings"]}
    assert {("task", "seg"), ("supported_prompts", "boxes")} <= warnings
    assert ("supported_geometric_outputs", "circle") in warnings


def test_model_capability_fields_allow_future_setup_values_without_snapshot_leak():
    value = ModelCapability.model_validate(
        {"id": "x", "task": "detection", "future_value": "preserved"}
    )
    assert value.task == "detect"
    assert value.model_extra == {"future_value": "preserved"}
    caps = extract_capabilities(
        {"models": [{"id": "x", "task": "detect", "future_value": "preserved"}]}
    )
    assert not any(item["field"] == "id" for item in caps["warnings"])
    assert "future_value" not in caps["models"][0]


def test_managed_lifecycle_is_only_persisted_when_canonical():
    canonical = ManagedLifecycleCapabilities().model_dump(mode="json")
    valid = extract_capabilities({"managed_lifecycle": canonical})
    assert valid["managed_lifecycle"] == canonical
    assert not any(item["field"] == "managed_lifecycle" for item in valid["warnings"])

    invalid = extract_capabilities(
        {"managed_lifecycle": {**canonical, "unexpected": True}}
    )
    assert invalid["managed_lifecycle"] is None
    assert any(
        item["field"] == "managed_lifecycle" and item["value"] == "invalid"
        for item in invalid["warnings"]
    )


def test_model_task_resolution_keeps_opaque_ids_and_rejects_conflicts():
    backend = type(
        "Backend",
        (),
        {
            "health_meta": {
                "capabilities": {
                    "models": [{"id": "opaque/model:v1", "task": "detect"}]
                }
            }
        },
    )()
    assert resolve_model_task(backend, "opaque/model:v1") == "detect"
    assert resolve_model_task(backend, "missing", "classification") == "classify"
    try:
        resolve_model_task(backend, "opaque/model:v1", "classification")
    except ValueError as error:
        assert str(error) == "task 与所选模型的任务不一致"
    else:
        raise AssertionError("task mismatch must fail")


def test_registry_vocabularies_preserve_order_and_prompt_semantics():
    assert TASK_VALUES == tuple(task.id for task in TASKS)
    assert TASK_DEFAULT_GEOMETRY["tracker"] == []
    assert INFRA_VALUES
    assert GEOMETRY_VALUES
    assert INPUT_VALUES
    assert MODALITY_VALUES == ("image", "video", "lidar")
    assert "text" in PROMPTS_REQUIRES_INPUT
    assert "text" not in PROMPTS_INTERACTIVE_ROUTE


def test_registry_protocol_mirrors_stay_in_sync():
    assert INFRA_VALUES == vocab.INFRA_VALUES
    assert TASK_VALUES == vocab.TASK_VALUES
    assert GEOMETRY_VALUES == vocab.GEOMETRY_VALUES
    assert INPUT_VALUES == vocab.INPUT_VALUES
    from yoao_inference.capability_registry import PROMPT_VALUES

    assert PROMPT_VALUES == vocab.PROMPT_VALUES
    assert {
        key: tuple(value) for key, value in TASK_DEFAULT_GEOMETRY.items()
    } == vocab.TASK_DEFAULT_GEOMETRY


def test_extract_capabilities_preserves_ui_param_hints_without_warnings_or_merging():
    model_params = {
        "type": "object",
        "properties": {
            "simplify_tolerance": {
                "type": "number",
                "minimum": 0.0,
                "maximum": 10.0,
                "default": 1.5,
                "x-ui-scope": ["point", "interactive_box"],
                "x-ui-placement": "primary",
                "x-ui-widget": "slider",
            }
        },
    }
    top_level_params = {
        "type": "object",
        "properties": {
            "top_only": {
                "type": "boolean",
                "default": False,
                "x-ui-placement": "primary",
            }
        },
    }
    setup = {
        "name": "sam3",
        "infra": "pytorch",
        "params": top_level_params,
        "models": [
            {
                "id": "sam3-interactive-seg",
                "task": "interactive_seg",
                "is_interactive": True,
                "supported_prompts": ["point", "interactive_box"],
                "params": model_params,
            },
            {
                "id": "sam3-empty-params",
                "task": "interactive_seg",
                "is_interactive": True,
                "supported_prompts": ["point"],
            },
        ],
    }

    caps = extract_capabilities(setup)
    assert caps is not None
    assert caps["warnings"] == []
    assert caps["models"][0]["params"] == model_params
    assert caps["models"][0]["params"] is not model_params
    assert "top_only" not in caps["models"][0]["params"]["properties"]
    assert caps["models"][1]["params"] == {}


def test_single_model_fallback_preserves_ui_param_hints_and_handles_non_dict_params():
    top_params = {
        "type": "object",
        "properties": {
            "score_threshold": {
                "type": "number",
                "default": 0.5,
                "x-ui-scope": ["point", "interactive_box"],
                "x-ui-placement": "primary",
                "x-ui-widget": "slider",
            }
        },
    }
    caps = extract_capabilities(
        {
            "name": "legacy-interactive",
            "is_interactive": True,
            "supported_prompts": ["point", "interactive_box"],
            "params": top_params,
        }
    )
    assert caps is not None
    assert caps["warnings"] == []
    assert caps["models"][0]["params"] == top_params
    assert caps["models"][0]["params"] is not top_params

    for bad_params in ("invalid", ["not", "a", "dict"], 42):
        fallback_caps = extract_capabilities(
            {
                "name": "legacy-bad-params",
                "supported_prompts": ["point"],
                "params": bad_params,
            }
        )
        multi_caps = extract_capabilities(
            {
                "models": [
                    {
                        "id": "m1",
                        "task": "detect",
                        "params": bad_params,
                    }
                ]
            }
        )
        assert fallback_caps is not None and fallback_caps["models"][0]["params"] == {}
        assert multi_caps is not None and multi_caps["models"][0]["params"] == {}


def test_normalize_setup_response_matches_extract_capabilities_and_preserves_setup_fields():
    hosted_svg = f"/api/v1/plugins/icons/{'c' * 64}.svg"
    raw_setup = {
        "name": "sam3-plugin",
        "version": "2.1.0",
        "protocol_version": "2",
        "infra": "pytorch",
        "labels": ["person", "car"],
        "video_model_version": "sam3-video-2.1",
        "params": {
            "type": "object",
            "properties": {"top_flag": {"type": "boolean", "default": False}},
        },
        "models": [
            {
                "id": "sam3-interactive-seg",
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
                    "properties": {
                        "simplify_tolerance": {
                            "type": "number",
                            "minimum": 0.0,
                            "maximum": 10.0,
                            "default": 1.5,
                        }
                    },
                },
            },
            {
                "id": "ocr-e2e",
                "task": "ocr",
                "is_interactive": False,
                "supported_prompts": ["none"],
                "supported_inputs": ["full_image", "crop"],
                "supported_geometric_outputs": ["bbox"],
            },
            {
                "id": "sam3-video-tracker",
                "task": "tracker",
                "is_interactive": False,
                "supported_prompts": ["text"],
                "supported_trackers": ["sam3_video"],
                "supported_inputs": ["video"],
                "supported_geometric_outputs": ["mask"],
            },
        ],
        "ui_modes": [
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
            },
            {
                "id": "sam3-plugin-svg",
                "label": "插件图标模式",
                "description": None,
                "prompt_family": "point",
                "model_id": "sam3-interactive-seg",
                "default_params": {},
                "default_output_geometry": "mask",
                "icon": {"kind": "plugin_svg", "path": "icon.svg"},
                "suggested_hotkey": None,
            },
            {
                "id": "bad-ocr",
                "label": "OCR 框选",
                "prompt_family": "interactive_box",
                "model_id": "ocr-e2e",
                "default_params": {},
                "default_output_geometry": "polygon",
                "icon": {"kind": "host", "id": "smart-box"},
            },
            {
                "id": "bad-tracker",
                "label": "文本跟踪",
                "prompt_family": "interactive_box",
                "model_id": "sam3-video-tracker",
                "default_params": {},
                "default_output_geometry": "mask",
                "icon": {"kind": "host", "id": "smart-box"},
            },
            {
                "id": "bad-missing",
                "label": "缺失模型",
                "prompt_family": "point",
                "model_id": "missing-model",
                "default_params": {},
                "default_output_geometry": "polygon",
                "icon": {"kind": "host", "id": "smart-point"},
            },
        ],
    }

    normalized_setup, caps = normalize_setup_response(
        raw_setup,
        owned_plugin_svg_icons={"icon.svg": hosted_svg},
    )
    direct_caps = extract_capabilities(
        raw_setup,
        owned_plugin_svg_icons={"icon.svg": hosted_svg},
    )

    assert normalized_setup is not None and caps is not None and direct_caps is not None
    assert caps == direct_caps
    assert normalized_setup["ui_modes"] == caps["ui_modes"]
    assert normalized_setup["warnings"] == caps["warnings"]
    assert [m["id"] for m in normalized_setup["ui_modes"]] == [
        "sam3-box-polygon",
        "sam3-plugin-svg",
    ]
    assert normalized_setup["ui_modes"][1]["icon"] == {
        "kind": "plugin_svg",
        "path": "icon.svg",
        "icon_url": hosted_svg,
    }
    assert normalized_setup["params"] == raw_setup["params"]
    assert normalized_setup["labels"] == ["person", "car"]
    assert normalized_setup["video_model_version"] == "sam3-video-2.1"
    assert len(raw_setup["ui_modes"]) == 5
    rejected_models = {
        w["model_id"] for w in caps["warnings"] if w["field"] == "ui_modes.model_id"
    }
    assert rejected_models == {"ocr-e2e", "sam3-video-tracker", "missing-model"}


def test_single_model_fallback_rejects_ui_modes_targeting_synthesized_model():
    raw_setup = {
        "name": "legacy-sam",
        "is_interactive": True,
        "supported_prompts": ["point", "interactive_box"],
        "supported_geometric_outputs": ["polygon"],
        "ui_modes": [
            {
                "id": "legacy-box",
                "label": "Legacy Box",
                "prompt_family": "interactive_box",
                "model_id": "legacy-sam",
                "default_params": {},
                "default_output_geometry": "polygon",
                "icon": {"kind": "host", "id": "smart-box"},
            }
        ],
    }
    caps = extract_capabilities(raw_setup)
    assert caps is not None
    assert caps["models"][0]["id"] == "legacy-sam"
    assert caps["ui_modes"] == []
    assert any(
        w["field"] == "ui_modes.model_id" and w["value"] == "legacy-sam"
        for w in caps["warnings"]
    )
