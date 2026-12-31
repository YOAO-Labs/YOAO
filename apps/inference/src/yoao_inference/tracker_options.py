"""One service at a time: presentation cannot grant a tracker or combine providers."""

from __future__ import annotations

from typing import Literal

from pydantic import ValidationError
from yoao.contracts.inference.capabilities import CapabilityLimits
from yoao.contracts.inference.tracker_ui import TrackerOption, TrackerUi, TrackerVariant

TRACKER_ADAPTER_KEYS = ("sam2_video", "sam3_video", "sam3_video_interactive")
COMBO_KEY = "sam3_video_combo"
COMBO_TRACKERS = ("sam3_video", "sam3_video_interactive")


def tracker_window_limit(key: str, limits: CapabilityLimits) -> int:
    if key in COMBO_TRACKERS or key == COMBO_KEY:
        return min(
            limits.video_tracker_window_size_frames,
            limits.video_tracker_sam3_window_size_frames,
        )
    return limits.video_tracker_window_size_frames


def correction_input(model: dict) -> Literal["mask", "bbox"] | None:
    inputs = model.get("supported_inputs") or []
    if "video" not in inputs or "mask" not in (
        model.get("supported_geometric_outputs") or []
    ):
        return None
    if "mask_prompt" in inputs and "correction_frame" in (
        model.get("supported_prompts") or []
    ):
        return "mask"
    return "bbox" if "bbox_prompt" in inputs else None


def _variant_axis(model: dict) -> tuple[str | None, list[TrackerVariant], str | None]:
    axes = model.get("supported_variants") or []
    for index, axis in enumerate(axes):
        if not isinstance(axis, dict) or axis.get("key") != "sam_variant":
            continue
        defaults = model.get("default_variants") or {}
        combinations = model.get("variant_combinations") or []
        choices: dict[str, TrackerVariant] = {}
        for item in axis.get("variants") or []:
            if not isinstance(item, dict):
                continue
            value = item.get("value")
            if not isinstance(value, str) or not value or value in choices:
                continue
            if combinations and not any(
                len(row) == len(axes)
                and row[index] == value
                and all(
                    i == index or defaults.get(other.get("key")) == row[i]
                    for i, other in enumerate(axes)
                )
                for row in combinations
            ):
                continue
            label = item.get("label")
            choices[value] = TrackerVariant(
                value=value, label=label if isinstance(label, str) and label else value
            )
        title = axis.get("title")
        default = defaults.get("sam_variant")
        return (
            title if isinstance(title, str) else None,
            list(choices.values()),
            default if default in choices else None,
        )
    return None, [], None


def tracker_options(
    models: list[dict],
    raw_ui: object,
    limits: CapabilityLimits,
    warnings: list[dict],
    *,
    legacy: bool,
) -> list[dict]:
    def warn(key: str) -> None:
        warnings.append(
            {
                "level": "warning",
                "model_id": None,
                "field": "tracker_ui",
                "value": key[:80],
                "message": "忽略无效或未获支持的追踪展示声明。",
            }
        )

    if not isinstance(raw_ui, dict):
        if raw_ui is not None:
            warn("invalid")
        raw_ui = {}
    selected: dict[str, dict] = {}
    for key in TRACKER_ADAPTER_KEYS:
        matches = [m for m in models if key in m["supported_trackers"]]
        if len(matches) != 1:
            continue
        model = matches[0]
        if not legacy and (
            model["task"] != "tracker" or "video" not in model["supported_inputs"]
        ):
            continue
        selected[key] = model
    discovery, track = COMBO_TRACKERS
    if (
        discovery in selected
        and track in selected
        and discovery in selected[discovery]["text_driven_trackers"]
        and "bbox" in selected[discovery]["supported_geometric_outputs"]
        and "bbox_prompt" in selected[track]["supported_inputs"]
    ):
        selected[COMBO_KEY] = selected[track]
    for key in raw_ui.keys() - selected.keys():
        warn(str(key))

    options = []
    for key, model in selected.items():
        ui = None
        if key in raw_ui:
            try:
                ui = TrackerUi.model_validate(raw_ui[key])
            except ValidationError:
                warn(key)
        combo = key == COMBO_KEY
        inputs = model["supported_inputs"]
        prompts = model["supported_prompts"]
        text = combo or key in model["text_driven_trackers"]
        seeds: list[Literal["point", "box"]] = []
        if not text:
            if "point_prompt" in inputs and "point" in prompts:
                seeds.append("point")
            if "bbox_prompt" in inputs and (
                "bbox" in prompts or "interactive_box" in prompts
            ):
                seeds.append("box")
        window = tracker_window_limit(key, limits)
        if model.get("max_window_frames"):
            window = min(window, model["max_window_frames"])
        if (
            not combo
            and model.get("tracker_context_mode") == "session"
            and model.get("max_context_frames")
        ):
            window = min(window, model["max_context_frames"])
        correction = (
            correction_input(model)
            if not combo and model.get("max_window_frames")
            else None
        )
        title, variants, default = _variant_axis(model)
        label = (
            key
            if combo or len(model["supported_trackers"]) != 1
            else model["display_name"]
        )
        option = TrackerOption(
            model_key=key,
            model_id=model["id"],
            label=ui.label if ui else label,
            description=ui.description if ui else None,
            text_required=text,
            discovery_only=combo,
            seed_modes=seeds,
            outputs=[
                geometry
                for geometry in ("bbox", "polygon", "mask")
                if geometry in model["supported_geometric_outputs"]
            ],
            max_window_frames=window,
            correction=correction,
            correction_label=ui.correction_label if ui and correction else None,
            correction_priority=ui.correction_priority if ui and correction else 0,
            variant_title=title,
            variants=variants,
            default_variant=default,
        )
        options.append(option.model_dump())
    return options
