"""Contract tests for shared inference ui_modes schema, capability gating, and SDK round-trip."""

from __future__ import annotations

from pathlib import Path
import re

from pydantic import ValidationError
import pytest

import yoao
from yoao.project_ml_models import ProjectMLBackendCapabilities
from yoao_inference_contract import (
    INTERACTIVE_PROMPT_REQUIRED_INPUTS,
    MAX_INFERENCE_UI_MODES,
    MAX_UI_MODE_DEFAULT_PARAMS,
    UI_MODE_OUTPUT_GEOMETRIES,
    UI_MODE_PROMPT_FAMILIES,
    WORKBENCH_TOOL_ICON_IDS,
    HostToolIconV1,
    InferenceUiModeDeclarationV1,
    InferenceUiModeV1,
    PluginSvgIconInputV1,
    PluginSvgIconV1,
    evaluate_interactive_model_capability,
    normalize_ui_modes,
    required_inputs_for_interactive_prompt,
)

_HOSTED_SVG_URL = f"/api/v1/plugins/icons/{'a' * 64}.svg"
_HOSTED_PNG_URL = f"/api/v1/plugins/icons/{'b' * 64}.png"


def _sam3_model(
    *,
    model_id: str = "sam3-interactive-seg",
    task: str = "interactive_seg",
    is_interactive: bool = True,
    supported_prompts: list[str] | None = None,
    supported_inputs: list[str] | None = None,
    supported_geometric_outputs: list[str] | None = None,
    extra_properties: dict | None = None,
) -> dict:
    properties = {
        "simplify_tolerance": {
            "type": "number",
            "minimum": 0.0,
            "maximum": 10.0,
            "multipleOf": 0.5,
            "default": 1.5,
            "x-platform-role": "simplifyTolerance",
        },
        "multimask_output": {
            "type": "boolean",
            "default": False,
        },
        "max_points": {
            "type": "integer",
            "minimum": 1,
            "maximum": 32,
            "default": 8,
        },
        "quality_preset": {
            "type": "string",
            "enum": ["fast", "balanced", "accurate"],
            "minLength": 4,
            "maxLength": 8,
            "default": "balanced",
        },
        "strict_range": {
            "type": "number",
            "exclusiveMinimum": 0.0,
            "exclusiveMaximum": 1.0,
        },
        "readonly_flag": {
            "type": "boolean",
            "readOnly": True,
            "default": True,
        },
        "custom_variant": {
            "type": "string",
            "enum": ["tiny", "large"],
            "x-platform-role": "modelVariant",
        },
        "score_threshold": {
            "type": "number",
            "minimum": 0.0,
            "maximum": 1.0,
            "default": 0.5,
        },
        "confidence_gate": {
            "type": "number",
            "minimum": 0.0,
            "maximum": 1.0,
            "x-platform-role": "confidence",
        },
        "numeric_enum": {
            "type": "integer",
            "enum": [0, 1, 2],
        },
        "bool_enum": {
            "type": "boolean",
            "enum": [True],
        },
    }
    if extra_properties:
        properties.update(extra_properties)
    return {
        "id": model_id,
        "task": task,
        "is_interactive": is_interactive,
        "supported_prompts": (
            list(supported_prompts)
            if supported_prompts is not None
            else ["point", "interactive_box", "scribble", "exemplar"]
        ),
        "supported_inputs": (
            list(supported_inputs)
            if supported_inputs is not None
            else [
                "point_prompt",
                "bbox_prompt",
                "scribble_prompt",
                "mask_prompt",
                "full_image",
            ]
        ),
        "supported_geometric_outputs": (
            list(supported_geometric_outputs)
            if supported_geometric_outputs is not None
            else ["polygon", "mask"]
        ),
        "params": {
            "type": "object",
            "properties": properties,
        },
    }


def _mode(**overrides) -> dict:
    base = {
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
    base.update(overrides)
    return base


def test_overflow_rejects_entire_group_and_boundary_16_passes():
    model = _sam3_model()
    exact_16 = [
        _mode(
            id=f"mode-{idx}",
            label=f"Mode {idx}",
            prompt_family=UI_MODE_PROMPT_FAMILIES[idx % 4],
            default_output_geometry="mask" if idx % 4 == 2 else "polygon",
        )
        for idx in range(MAX_INFERENCE_UI_MODES)
    ]
    modes, warnings = normalize_ui_modes(exact_16, explicit_models=[model])
    assert len(modes) == MAX_INFERENCE_UI_MODES
    assert warnings == []

    overflow_17 = [
        *exact_16,
        _mode(id="mode-16", label="Mode 16"),
    ]
    modes_over, warnings_over = normalize_ui_modes(overflow_17, explicit_models=[model])
    assert modes_over == []
    assert len(warnings_over) == 1
    assert warnings_over[0]["field"] == "ui_modes"
    assert warnings_over[0]["value"] == "17"


def test_none_empty_and_non_list_ui_modes():
    model = _sam3_model()
    assert normalize_ui_modes(None, explicit_models=[model]) == ([], [])
    assert normalize_ui_modes([], explicit_models=[model]) == ([], [])
    for bad in ("not-a-list", {"id": "a"}, 42, True):
        modes, warnings = normalize_ui_modes(bad, explicit_models=[model])
        assert modes == []
        assert len(warnings) == 1
        assert warnings[0]["field"] == "ui_modes"


def test_duplicate_ids_exclude_all_colliding_entries_while_preserving_others():
    model = _sam3_model()
    modes, warnings = normalize_ui_modes(
        [
            _mode(id="dup-mode", label="First"),
            _mode(id="dup-mode", label="Second"),
            _mode(id="unique-mode", label="Unique"),
        ],
        explicit_models=[model],
    )
    assert [m["id"] for m in modes] == ["unique-mode"]
    dup_warnings = [w for w in warnings if w["field"] == "ui_modes.id"]
    assert len(dup_warnings) == 2
    assert all(w["value"] == "dup-mode" for w in dup_warnings)


def test_rejects_unknown_synthesized_and_non_interactive_models():
    ocr_model = _sam3_model(
        model_id="ocr-e2e",
        task="ocr",
        is_interactive=False,
        supported_prompts=["none"],
        supported_inputs=["full_image", "crop"],
        supported_geometric_outputs=["bbox"],
    )
    tracker_model = _sam3_model(
        model_id="sam3-video-tracker",
        task="tracker",
        is_interactive=False,
        supported_prompts=["text", "point", "interactive_box"],
        supported_inputs=["point_prompt", "bbox_prompt", "video"],
        supported_geometric_outputs=["mask", "polygon"],
    )
    detect_model = _sam3_model(
        model_id="yolo-det",
        task="detect",
        is_interactive=False,
        supported_prompts=["none"],
        supported_inputs=["full_image"],
        supported_geometric_outputs=["bbox"],
    )
    lidar_model = _sam3_model(
        model_id="lidar-3d",
        task="detect",
        is_interactive=False,
        supported_prompts=["none"],
        supported_inputs=["full_image"],
        supported_geometric_outputs=["lidar_box_3d"],
    )
    non_interactive_seg = _sam3_model(
        model_id="seg-not-interactive",
        task="interactive_seg",
        is_interactive=False,
    )
    all_models = [
        ocr_model,
        tracker_model,
        detect_model,
        lidar_model,
        non_interactive_seg,
    ]
    modes, warnings = normalize_ui_modes(
        [
            _mode(id="m-missing", model_id="does-not-exist"),
            _mode(id="m-ocr", model_id="ocr-e2e"),
            _mode(id="m-tracker", model_id="sam3-video-tracker"),
            _mode(id="m-det", model_id="yolo-det"),
            _mode(id="m-lidar", model_id="lidar-3d"),
            _mode(id="m-non-int", model_id="seg-not-interactive"),
        ],
        explicit_models=all_models,
    )
    assert modes == []
    assert len(warnings) == 6
    assert all(w["field"] == "ui_modes.model_id" for w in warnings)

    fallback_modes, fallback_warnings = normalize_ui_modes(
        [_mode(id="m-synth", model_id="legacy-default")],
        explicit_models=[],
    )
    assert fallback_modes == []
    assert fallback_warnings[0]["field"] == "ui_modes.model_id"
    assert fallback_warnings[0]["value"] == "legacy-default"


def test_enforces_required_inputs_and_scribble_mask_contract():
    no_point_input = _sam3_model(
        model_id="m-no-point",
        supported_inputs=["bbox_prompt", "scribble_prompt", "mask_prompt"],
    )
    no_box_input = _sam3_model(
        model_id="m-no-box",
        supported_inputs=["point_prompt", "scribble_prompt", "mask_prompt"],
    )
    no_scribble_input = _sam3_model(
        model_id="m-no-scribble",
        supported_inputs=["point_prompt", "bbox_prompt", "mask_prompt"],
    )
    no_mask_seed_input = _sam3_model(
        model_id="m-no-mask-seed",
        supported_inputs=["point_prompt", "bbox_prompt", "scribble_prompt"],
    )
    polygon_only = _sam3_model(
        model_id="m-poly-only",
        supported_geometric_outputs=["polygon"],
    )
    full_model = _sam3_model(model_id="m-full")

    modes, warnings = normalize_ui_modes(
        [
            _mode(
                id="bad-point",
                model_id="m-no-point",
                prompt_family="point",
                default_output_geometry="polygon",
            ),
            _mode(
                id="bad-box",
                model_id="m-no-box",
                prompt_family="interactive_box",
                default_output_geometry="polygon",
            ),
            _mode(
                id="bad-scribble-input",
                model_id="m-no-scribble",
                prompt_family="scribble",
                default_output_geometry="mask",
            ),
            _mode(
                id="bad-scribble-seed",
                model_id="m-no-mask-seed",
                prompt_family="scribble",
                default_output_geometry="mask",
            ),
            _mode(
                id="bad-scribble-poly",
                model_id="m-full",
                prompt_family="scribble",
                default_output_geometry="polygon",
            ),
            _mode(
                id="bad-scribble-no-mask-output",
                model_id="m-poly-only",
                prompt_family="scribble",
                default_output_geometry="mask",
            ),
            _mode(
                id="ok-scribble",
                model_id="m-full",
                prompt_family="scribble",
                default_output_geometry="mask",
                icon={"kind": "host", "id": "smart-scribble"},
            ),
        ],
        explicit_models=[
            no_point_input,
            no_box_input,
            no_scribble_input,
            no_mask_seed_input,
            polygon_only,
            full_model,
        ],
    )
    assert [m["id"] for m in modes] == ["ok-scribble"]
    fields = {(w["model_id"], w["field"]) for w in warnings}
    assert ("m-no-point", "ui_modes.supported_inputs") in fields
    assert ("m-no-box", "ui_modes.supported_inputs") in fields
    assert ("m-no-scribble", "ui_modes.supported_inputs") in fields
    assert ("m-no-mask-seed", "ui_modes.supported_inputs") in fields
    assert ("m-full", "ui_modes.default_output_geometry") in fields
    assert ("m-poly-only", "ui_modes.default_output_geometry") in fields


def test_exemplar_mode_allows_regular_params_and_forbids_confidence_thresholds():
    model = _sam3_model(supported_inputs=["full_image"])
    modes, warnings = normalize_ui_modes(
        [
            _mode(
                id="ok-exemplar",
                prompt_family="exemplar",
                default_output_geometry="polygon",
                default_params={"simplify_tolerance": 2.0},
                icon={"kind": "host", "id": "exemplar"},
            ),
            _mode(
                id="bad-exemplar-score",
                prompt_family="exemplar",
                default_output_geometry="polygon",
                default_params={"score_threshold": 0.4},
                icon={"kind": "host", "id": "exemplar"},
            ),
            _mode(
                id="bad-exemplar-role",
                prompt_family="exemplar",
                default_output_geometry="mask",
                default_params={"confidence_gate": 0.6},
                icon={"kind": "host", "id": "exemplar"},
            ),
            _mode(
                id="bad-exemplar-snake",
                prompt_family="exemplar",
                default_output_geometry="polygon",
                default_params={"exemplar_threshold": 0.5},
                icon={"kind": "host", "id": "exemplar"},
            ),
        ],
        explicit_models=[model],
    )
    assert [m["id"] for m in modes] == ["ok-exemplar"]
    warn_fields = {w["field"] for w in warnings}
    assert warn_fields == {
        "ui_modes.default_params.score_threshold",
        "ui_modes.default_params.confidence_gate",
        "ui_modes.default_params.exemplar_threshold",
    }


@pytest.mark.parametrize(
    ("bad_field", "override", "expected_warn_field"),
    [
        ("prompt_family", {"prompt_family": "text"}, "ui_modes.prompt_family"),
        ("prompt_family", {"prompt_family": "mask"}, "ui_modes.prompt_family"),
        ("prompt_family", {"prompt_family": "bbox"}, "ui_modes.prompt_family"),
        ("prompt_family", {"prompt_family": "3d_lasso"}, "ui_modes.prompt_family"),
        (
            "default_output_geometry",
            {"default_output_geometry": "bbox"},
            "ui_modes.default_output_geometry",
        ),
        (
            "default_output_geometry",
            {"default_output_geometry": "lidar_box_3d"},
            "ui_modes.default_output_geometry",
        ),
        (
            "extra_field",
            {"unexpected_key": True},
            "ui_modes.unexpected_key",
        ),
        ("id_upper", {"id": "Bad-Id"}, "ui_modes.id"),
        ("label_padded", {"label": " 框选 "}, "ui_modes.label"),
        ("desc_padded", {"description": "  desc"}, "ui_modes.description"),
        (
            "hotkey_bad",
            {"suggested_hotkey": "Ctrl+InvalidKey"},
            "ui_modes.suggested_hotkey",
        ),
    ],
)
def test_rejects_unopened_prompts_bad_geometries_and_extra_fields(
    bad_field, override, expected_warn_field
):
    model = _sam3_model()
    modes, warnings = normalize_ui_modes([_mode(**override)], explicit_models=[model])
    assert modes == [], f"expected rejection for {bad_field}"
    assert any(w["field"] == expected_warn_field for w in warnings), warnings


@pytest.mark.parametrize(
    ("param_key", "param_val"),
    [
        ("undeclared_key", 1.0),
        ("readonly_flag", False),
        ("custom_variant", "tiny"),
        ("model_variant", "large"),
        ("model_variants", "large"),
        ("sam_variant", "large"),
        ("dino_variant", "large"),
        ("variants", "large"),
        ("model_id", "other"),
        ("task", "detect"),
        ("task_type", "detect"),
        ("frozen_model_ref", "ref"),
        ("type", "point"),
        ("prompt", "cat"),
        ("prompt_type", "point"),
        ("output_geometry", "mask"),
        ("output", "both"),
        ("output_mode", "mask"),
        ("native_mask_companion_boxes", True),
        ("mask_input", "opaque"),
        ("prompt_revision", "rev"),
        ("session_id", "sess"),
        ("token", "secret"),
        ("auth_token", "secret"),
        ("authorization", "Bearer x"),
        ("api_key", "secret"),
        ("exemplar_threshold", 0.5),
        ("exemplarThreshold", 0.5),
        ("max_points", True),
        ("max_points", 2.5),
        ("max_points", 0),
        ("max_points", 33),
        ("multimask_output", 1),
        ("simplify_tolerance", True),
        ("simplify_tolerance", -0.5),
        ("simplify_tolerance", 10.5),
        ("simplify_tolerance", 1.25),
        ("simplify_tolerance", float("nan")),
        ("simplify_tolerance", float("inf")),
        ("strict_range", 0.0),
        ("strict_range", 1.0),
        ("quality_preset", "ultra"),
        ("quality_preset", "no"),
        ("quality_preset", "very-long-preset"),
        ("quality_preset", "fast\n"),
        ("numeric_enum", True),
        ("bool_enum", 1),
    ],
)
def test_rejects_invalid_default_params_and_emits_field_warning(param_key, param_val):
    model = _sam3_model(
        extra_properties={
            "model_variant": {"type": "string"},
            "output_mode": {"type": "string", "x-platform-role": "output_geometry"},
            "token": {"type": "string"},
        }
    )
    modes, warnings = normalize_ui_modes(
        [_mode(default_params={param_key: param_val})],
        explicit_models=[model],
    )
    assert modes == []
    assert any(
        w["field"]
        in {f"ui_modes.default_params.{param_key}", "ui_modes.default_params"}
        for w in warnings
    ), warnings


def test_accepts_valid_default_params_and_suggested_hotkey():
    model = _sam3_model()
    modes, warnings = normalize_ui_modes(
        [
            _mode(
                default_params={
                    "simplify_tolerance": 2,
                    "multimask_output": True,
                    "max_points": 4,
                    "quality_preset": "fast",
                    "strict_range": 0.5,
                    "numeric_enum": 1,
                    "bool_enum": True,
                },
                suggested_hotkey="Mod+Shift+B",
            )
        ],
        explicit_models=[model],
    )
    assert warnings == []
    assert len(modes) == 1
    assert modes[0]["suggested_hotkey"] == "Mod+Shift+B"
    assert modes[0]["default_params"]["max_points"] == 4
    assert modes[0]["default_params"]["multimask_output"] is True


def test_default_params_count_limit():
    too_many = {f"p{i}": i for i in range(MAX_UI_MODE_DEFAULT_PARAMS + 1)}
    with pytest.raises(ValidationError):
        InferenceUiModeDeclarationV1.model_validate(_mode(default_params=too_many))


def test_icon_validation_and_plugin_svg_ownership_resolution():
    model = _sam3_model()

    valid_host, host_warnings = normalize_ui_modes(
        [_mode(icon={"kind": "host", "id": "smart-box"})],
        explicit_models=[model],
    )
    assert host_warnings == []
    assert valid_host[0]["icon"] == {"kind": "host", "id": "smart-box"}

    bad_icons = [
        {"kind": "host", "id": "not-a-tool"},
        {"kind": "host", "id": "smart-box", "extra": "nope"},
        {"kind": "plugin_svg", "path": "icon.svg", "icon_url": _HOSTED_SVG_URL},
        {"kind": "plugin_svg", "path": "icon.svg", "url": "https://evil.example/a.svg"},
        {"kind": "plugin_svg", "path": "../escape.svg"},
        {"kind": "plugin_svg", "path": "/abs/icon.svg"},
        {"kind": "plugin_svg", "path": "https://evil.example/icon.svg"},
        {"kind": "plugin_svg", "path": "icon.png"},
        {"kind": "plugin_svg", "path": "icon.webp"},
        {"kind": "remote", "url": "https://evil.example/icon.svg"},
    ]
    for bad_icon in bad_icons:
        modes, warnings = normalize_ui_modes(
            [_mode(icon=bad_icon)],
            explicit_models=[model],
            owned_plugin_svg_icons={"icon.svg": _HOSTED_SVG_URL},
        )
        assert modes == [], f"expected rejection for icon={bad_icon!r}"
        assert any(w["field"] == "ui_modes.icon" for w in warnings), warnings

    unowned_modes, unowned_warnings = normalize_ui_modes(
        [_mode(icon={"kind": "plugin_svg", "path": "other/icon.svg"})],
        explicit_models=[model],
        owned_plugin_svg_icons={"icon.svg": _HOSTED_SVG_URL},
    )
    assert unowned_modes == []
    assert unowned_warnings[0]["field"] == "ui_modes.icon"
    assert unowned_warnings[0]["value"] == "other/icon.svg"

    non_svg_url_modes, non_svg_url_warnings = normalize_ui_modes(
        [_mode(icon={"kind": "plugin_svg", "path": "icon.svg"})],
        explicit_models=[model],
        owned_plugin_svg_icons={"icon.svg": _HOSTED_PNG_URL},
    )
    assert non_svg_url_modes == []
    assert non_svg_url_warnings[0]["field"] == "ui_modes.icon"

    owned_modes, owned_warnings = normalize_ui_modes(
        [_mode(icon={"kind": "plugin_svg", "path": "assets/mode.svg"})],
        explicit_models=[model],
        owned_plugin_svg_icons={"assets/mode.svg": _HOSTED_SVG_URL},
    )
    assert owned_warnings == []
    assert owned_modes[0]["icon"] == {
        "kind": "plugin_svg",
        "path": "assets/mode.svg",
        "icon_url": _HOSTED_SVG_URL,
    }


def test_icon_models_enforce_strict_discriminated_contracts():
    assert HostToolIconV1(kind="host", id="smart-box").id == "smart-box"
    assert PluginSvgIconInputV1(kind="plugin_svg", path="icon.svg").path == "icon.svg"
    resolved = PluginSvgIconV1(
        kind="plugin_svg", path="icon.svg", icon_url=_HOSTED_SVG_URL
    )
    assert resolved.icon_url == _HOSTED_SVG_URL

    with pytest.raises(ValidationError):
        PluginSvgIconV1(kind="plugin_svg", path="icon.svg", icon_url=_HOSTED_PNG_URL)
    with pytest.raises(ValidationError):
        PluginSvgIconInputV1.model_validate(
            {"kind": "plugin_svg", "path": "icon.svg", "icon_url": _HOSTED_SVG_URL}
        )


def test_sdk_project_ml_capabilities_round_trips_ui_modes():
    assert yoao.InferenceUiModeV1 is InferenceUiModeV1
    payload = {
        "name": "sam3-plugin",
        "protocol_version": "2",
        "is_interactive": True,
        "models": [{"id": "sam3-interactive-seg", "task": "interactive_seg"}],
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
                "id": "sam3-custom-icon",
                "label": "自定义图标",
                "description": None,
                "prompt_family": "point",
                "model_id": "sam3-interactive-seg",
                "default_params": {},
                "default_output_geometry": "mask",
                "icon": {
                    "kind": "plugin_svg",
                    "path": "icon.svg",
                    "icon_url": _HOSTED_SVG_URL,
                },
                "suggested_hotkey": "Alt+P",
            },
        ],
    }
    parsed = ProjectMLBackendCapabilities.model_validate(payload)
    assert len(parsed.ui_modes) == 2
    assert isinstance(parsed.ui_modes[0], InferenceUiModeV1)
    assert isinstance(parsed.ui_modes[0].icon, HostToolIconV1)
    assert isinstance(parsed.ui_modes[1].icon, PluginSvgIconV1)
    assert parsed.ui_modes[1].icon.icon_url == _HOSTED_SVG_URL
    dumped = parsed.model_dump(mode="json")
    assert dumped["ui_modes"] == payload["ui_modes"]


def test_shared_interactive_evaluator_and_required_inputs():
    assert INTERACTIVE_PROMPT_REQUIRED_INPUTS == {
        "point": "point_prompt",
        "interactive_box": "bbox_prompt",
        "mask": "mask_prompt",
        "scribble": "scribble_prompt",
    }
    assert required_inputs_for_interactive_prompt("scribble") == ["scribble_prompt"]
    assert required_inputs_for_interactive_prompt(
        "scribble", require_scribble_mask_seed=True
    ) == ["scribble_prompt", "mask_prompt"]
    assert required_inputs_for_interactive_prompt("point", has_mask_prompt=True) == [
        "point_prompt",
        "mask_prompt",
    ]
    assert required_inputs_for_interactive_prompt("exemplar") == []

    model = _sam3_model()
    assert (
        evaluate_interactive_model_capability(
            model,
            prompt="interactive_box",
            output_geometry="polygon",
            required_inputs=["bbox_prompt"],
        )
        is None
    )
    assert UI_MODE_OUTPUT_GEOMETRIES == ("polygon", "mask")


def test_workbench_tool_icon_ids_match_web_component_tsx():
    tsx_path = (
        Path(__file__).resolve().parents[5]
        / "apps"
        / "web"
        / "src"
        / "components"
        / "ui"
        / "WorkbenchToolIcon.tsx"
    )
    source = tsx_path.read_text(encoding="utf-8")
    match = re.search(
        r"export const WORKBENCH_TOOL_ICON_IDS = \[(.*?)\] as const;",
        source,
        flags=re.DOTALL,
    )
    assert match is not None
    ts_ids = tuple(re.findall(r'"([^"]+)"', match.group(1)))
    assert ts_ids == WORKBENCH_TOOL_ICON_IDS
    assert len(WORKBENCH_TOOL_ICON_IDS) == 20
