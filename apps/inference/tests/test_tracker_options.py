from copy import deepcopy

import pytest

from yoao.contracts.inference.capabilities import CapabilityLimits
from yoao_inference import extract_capabilities, normalize_setup_response
from yoao_inference.pool_capability import (
    capability_fingerprint,
    tracker_execution_schema,
)


TEXT = {
    "id": "discover",
    "task": "tracker",
    "supported_trackers": ["sam3_video"],
    "text_driven_trackers": ["sam3_video"],
    "supported_prompts": ["text"],
    "supported_inputs": ["video", "bbox_prompt"],
    "supported_geometric_outputs": ["bbox", "mask"],
    "max_window_frames": 32,
}
POINT = {
    "id": "propagate",
    "task": "tracker",
    "supported_trackers": ["sam3_video_interactive"],
    "supported_prompts": ["point", "interactive_box", "correction_frame"],
    "supported_inputs": ["video", "point_prompt", "bbox_prompt", "mask_prompt"],
    "supported_geometric_outputs": ["mask"],
    "max_window_frames": 20,
}


def test_combo_requires_unambiguous_roles_on_one_service():
    raw = {
        "tracker_ui": {"sam3_video_combo": {"label": "逐目标"}},
        "tracker_options": [{"model_key": "injected"}],
    }
    for models in ([TEXT], [POINT], [TEXT, POINT, dict(POINT, id="ambiguous")]):
        setup, caps = normalize_setup_response({**raw, "models": models})
        assert setup["tracker_options"] == caps["tracker_options"]
        assert {opt["model_key"] for opt in setup["tracker_options"]} <= {
            "sam3_video",
            "sam3_video_interactive",
        }
    setup, _ = normalize_setup_response(
        {**raw, "models": [TEXT, POINT]},
        limits=CapabilityLimits(video_tracker_sam3_window_size_frames=9),
    )
    text, point, combo = setup["tracker_options"]
    assert (
        text["correction"] == "bbox"
        and text["text_required"]
        and not text["seed_modes"]
    )
    assert point["correction"] == "mask" and point["seed_modes"] == ["point", "box"]
    assert (
        combo["label"] == "逐目标"
        and combo["text_required"]
        and combo["discovery_only"]
    )
    assert (
        not combo["seed_modes"]
        and not combo["correction"]
        and combo["max_window_frames"] == 9
    )


@pytest.mark.parametrize(
    "bad",
    [
        {"label": "注入\n名称"},
        {"label": " "},
        {"label": "追踪", "correction_priority": True},
        {"label": "追踪", "max_window_frames": 999},
        {"label": "追踪", "seed_modes": ["point"]},
    ],
)
def test_untrusted_ui_cannot_change_inputs_or_register_an_executor(bad):
    model = dict(
        POINT,
        supported_trackers=["sam2_video", "unknown"],
        supported_inputs=["video", "bbox_prompt"],
    )
    caps = extract_capabilities(
        {
            "models": [model],
            "tracker_ui": {"sam2_video": bad, "unknown": {"label": "假追踪"}},
        }
    )
    (option,) = caps["tracker_options"]
    assert option["label"] == "sam2_video" and option["seed_modes"] == ["box"]
    assert option["correction"] == "bbox" and option["max_window_frames"] == 20
    assert {w["value"] for w in caps["warnings"] if w["field"] == "tracker_ui"} == {
        "unknown",
        "sam2_video",
    }


def test_legacy_and_new_variants_do_not_depend_on_display_hints():
    legacy = extract_capabilities(
        {
            "name": "legacy",
            "supported_trackers": ["sam2_video"],
            "supported_prompts": ["point"],
        }
    )
    assert legacy["tracker_options"][0]["label"] == "legacy"
    assert legacy["tracker_options"][0]["seed_modes"] == ["point"]
    raw = {
        "models": [
            dict(
                POINT,
                supported_trackers=["sam2_video"],
                params={"properties": {"width": {"type": "number", "maximum": 3}}},
                supported_variants=[
                    {
                        "key": "sam_variant",
                        "title": "尺寸",
                        "variants": [
                            {"value": "micro", "label": "小"},
                            {"value": "new"},
                        ],
                    }
                ],
                default_variants={"sam_variant": "new"},
                max_context_frames=6,
                tracker_context_mode="session",
            )
        ]
    }
    before = extract_capabilities(raw)
    changed = deepcopy(raw)
    changed["tracker_ui"] = {
        "sam2_video": {"label": "新追踪", "correction_priority": 30}
    }
    changed["models"][0]["supported_variants"][0]["variants"][0]["label"] = "轻量"
    changed["models"][0]["params"]["properties"]["width"]["x-ui-widget"] = "slider"
    after = extract_capabilities(changed)
    (option,) = after["tracker_options"]
    assert (
        option["default_variant"] == "new" and option["variants"][0]["label"] == "轻量"
    )
    assert option["label"] == "新追踪" and option["max_window_frames"] == 6
    assert capability_fingerprint(before) == capability_fingerprint(after)
    assert tracker_execution_schema(before["models"][0]) == tracker_execution_schema(
        after["models"][0]
    )
    changed["models"][0]["params"]["properties"]["width"]["maximum"] = 5
    assert tracker_execution_schema(before["models"][0]) != tracker_execution_schema(
        changed["models"][0]
    )
