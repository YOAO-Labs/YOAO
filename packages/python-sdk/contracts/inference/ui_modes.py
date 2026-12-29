"""Shared inference ui_modes contract, interactive capability predicate, and normalizer."""

from __future__ import annotations

from collections import Counter
from collections.abc import Mapping, Sequence
from dataclasses import dataclass
from decimal import Decimal, InvalidOperation
import math
import re
from typing import Annotated, Any, Literal

from pydantic import (
    BaseModel,
    ConfigDict,
    Field,
    StrictBool,
    StrictFloat,
    StrictInt,
    StrictStr,
    ValidationError,
    field_validator,
)

from yoao.contracts.plugin.assets import (
    validate_hosted_plugin_icon_url,
    validate_plugin_icon_path,
)

MAX_INFERENCE_UI_MODES = 16
MAX_UI_MODE_DEFAULT_PARAMS = 64

UI_MODE_ID_PATTERN = r"^[a-z0-9]+(?:[._-][a-z0-9]+)*$"
UI_MODE_HOTKEY_PATTERN = (
    r"^(?:(?:Mod|Ctrl|Alt|Shift|Meta)\+){0,3}(?:[A-Za-z0-9]|F(?:[1-9]|1[0-2]))$"
)

UI_MODE_PROMPT_FAMILIES: tuple[str, ...] = (
    "point",
    "interactive_box",
    "scribble",
    "exemplar",
)
UI_MODE_OUTPUT_GEOMETRIES: tuple[str, ...] = ("polygon", "mask")

WORKBENCH_TOOL_ICON_IDS: tuple[str, ...] = (
    "box",
    "rotated-box",
    "polygon",
    "polyline",
    "keypoint",
    "mask",
    "smart-point",
    "smart-box",
    "smart-scribble",
    "exemplar",
    "magic-box",
    "text-prompt",
    "track",
    "polygon-track",
    "polyline-track",
    "mask-track",
    "3d-box",
    "3d-box-track",
    "3d-point-mask",
    "3d-measure",
)

WorkbenchToolIconId = Literal[
    "box",
    "rotated-box",
    "polygon",
    "polyline",
    "keypoint",
    "mask",
    "smart-point",
    "smart-box",
    "smart-scribble",
    "exemplar",
    "magic-box",
    "text-prompt",
    "track",
    "polygon-track",
    "polyline-track",
    "mask-track",
    "3d-box",
    "3d-box-track",
    "3d-point-mask",
    "3d-measure",
]
UiModePromptFamily = Literal["point", "interactive_box", "scribble", "exemplar"]
UiModeOutputGeometry = Literal["polygon", "mask"]

INTERACTIVE_PROMPT_REQUIRED_INPUTS: dict[str, str] = {
    "point": "point_prompt",
    "interactive_box": "bbox_prompt",
    "mask": "mask_prompt",
    "scribble": "scribble_prompt",
}

_UI_MODE_ID_RE = re.compile(UI_MODE_ID_PATTERN)
_UI_MODE_HOTKEY_RE = re.compile(UI_MODE_HOTKEY_PATTERN)
_HOSTED_SVG_ICON_URL_PATTERN = r"^/api/v1/plugins/icons/[0-9a-f]{64}\.svg$"

_FORBIDDEN_DEFAULT_PARAM_KEYS = frozenset(
    {
        "model_variants",
        "variants",
        "sam_variant",
        "dino_variant",
        "model_variant",
        "model_id",
        "task",
        "task_type",
        "frozen_model_ref",
        "type",
        "prompt",
        "prompt_type",
        "points",
        "labels",
        "bbox",
        "exemplars",
        "scribbles",
        "mask_prompt",
        "mask_prompt_source",
        "text",
        "image",
        "file_path",
        "frame_index",
        "output_geometry",
        "output",
        "output_mode",
        "native_mask_companion_boxes",
        "mask_input",
        "prompt_revision",
        "session_id",
        "token",
        "auth_token",
        "authorization",
        "api_key",
        "exemplar_threshold",
        "exemplarThreshold",
    }
)
_EXEMPLAR_FORBIDDEN_PARAM_KEYS = frozenset({"score_threshold"})
_FORBIDDEN_PLATFORM_ROLES = frozenset({"modelVariant", "output_geometry"})

UiModeDefaultParamValue = StrictBool | StrictInt | StrictFloat | StrictStr


def _has_control_chars(value: str) -> bool:
    return any(ord(ch) < 0x20 or ord(ch) == 0x7F for ch in value)


def _validate_canonical_text(value: str, *, max_length: int, label: str) -> str:
    if (
        not value
        or value != value.strip()
        or len(value) > max_length
        or _has_control_chars(value)
    ):
        raise ValueError(
            f"{label} must be 1..{max_length} trimmed printable characters"
        )
    return value


def _validate_plugin_svg_path(value: str) -> str:
    canonical = validate_plugin_icon_path(value, label="icon.path")
    if canonical is None or not canonical.lower().endswith(".svg"):
        raise ValueError("icon.path must be a canonical package-relative .svg path")
    return canonical


def _validate_hosted_svg_url(value: str) -> str:
    validated = validate_hosted_plugin_icon_url(value, label="icon.icon_url")
    if validated is None or not validated.endswith(".svg"):
        raise ValueError(
            "icon.icon_url must match /api/v1/plugins/icons/<64-hex-sha256>.svg"
        )
    return validated


def _validate_default_params_map(
    value: dict[str, bool | int | float | str],
) -> dict[str, bool | int | float | str]:
    if len(value) > MAX_UI_MODE_DEFAULT_PARAMS:
        raise ValueError(
            f"default_params must contain at most {MAX_UI_MODE_DEFAULT_PARAMS} entries"
        )
    for key, item in value.items():
        _validate_canonical_text(key, max_length=128, label="default_params key")
        if type(item) is float and not math.isfinite(item):
            raise ValueError(f"default_params.{key} must be a finite number")
        if type(item) is str and _has_control_chars(item):
            raise ValueError(
                f"default_params.{key} must not contain control characters"
            )
    return value


class HostToolIconV1(BaseModel):
    model_config = ConfigDict(extra="forbid", strict=True, allow_inf_nan=False)

    kind: Literal["host"]
    id: WorkbenchToolIconId


class PluginSvgIconInputV1(BaseModel):
    model_config = ConfigDict(extra="forbid", strict=True, allow_inf_nan=False)

    kind: Literal["plugin_svg"]
    path: StrictStr = Field(min_length=1, max_length=128)

    @field_validator("path")
    @classmethod
    def _validate_path(cls, value: str) -> str:
        return _validate_plugin_svg_path(value)


class PluginSvgIconV1(BaseModel):
    model_config = ConfigDict(extra="forbid", strict=True, allow_inf_nan=False)

    kind: Literal["plugin_svg"]
    path: StrictStr = Field(min_length=1, max_length=128)
    icon_url: StrictStr = Field(pattern=_HOSTED_SVG_ICON_URL_PATTERN)

    @field_validator("path")
    @classmethod
    def _validate_path(cls, value: str) -> str:
        return _validate_plugin_svg_path(value)

    @field_validator("icon_url")
    @classmethod
    def _validate_icon_url(cls, value: str) -> str:
        return _validate_hosted_svg_url(value)


InferenceUiModeIconInputV1 = Annotated[
    HostToolIconV1 | PluginSvgIconInputV1,
    Field(discriminator="kind"),
]
InferenceUiModeIconV1 = Annotated[
    HostToolIconV1 | PluginSvgIconV1,
    Field(discriminator="kind"),
]


class _InferenceUiModeBaseV1(BaseModel):
    model_config = ConfigDict(extra="forbid", strict=True, allow_inf_nan=False)

    id: StrictStr = Field(min_length=1, max_length=64, pattern=UI_MODE_ID_PATTERN)
    label: StrictStr = Field(min_length=1, max_length=40)
    description: StrictStr | None = Field(default=None, min_length=1, max_length=160)
    prompt_family: UiModePromptFamily
    model_id: StrictStr = Field(min_length=1, max_length=128)
    default_params: dict[StrictStr, UiModeDefaultParamValue] = Field(
        default_factory=dict
    )
    default_output_geometry: UiModeOutputGeometry
    suggested_hotkey: StrictStr | None = Field(
        default=None,
        min_length=1,
        max_length=32,
        pattern=UI_MODE_HOTKEY_PATTERN,
    )

    @field_validator("id")
    @classmethod
    def _validate_id(cls, value: str) -> str:
        if _has_control_chars(value) or _UI_MODE_ID_RE.fullmatch(value) is None:
            raise ValueError(f"id must match {UI_MODE_ID_PATTERN}")
        return value

    @field_validator("label")
    @classmethod
    def _validate_label(cls, value: str) -> str:
        return _validate_canonical_text(value, max_length=40, label="label")

    @field_validator("description")
    @classmethod
    def _validate_description(cls, value: str | None) -> str | None:
        if value is None:
            return None
        return _validate_canonical_text(value, max_length=160, label="description")

    @field_validator("model_id")
    @classmethod
    def _validate_model_id(cls, value: str) -> str:
        return _validate_canonical_text(value, max_length=128, label="model_id")

    @field_validator("default_params")
    @classmethod
    def _validate_default_params(
        cls, value: dict[str, bool | int | float | str]
    ) -> dict[str, bool | int | float | str]:
        return _validate_default_params_map(value)

    @field_validator("suggested_hotkey")
    @classmethod
    def _validate_suggested_hotkey(cls, value: str | None) -> str | None:
        if value is None:
            return None
        if (
            len(value) > 32
            or _has_control_chars(value)
            or _UI_MODE_HOTKEY_RE.fullmatch(value) is None
        ):
            raise ValueError(
                f"suggested_hotkey must be 1..32 chars matching {UI_MODE_HOTKEY_PATTERN}"
            )
        return value


class InferenceUiModeDeclarationV1(_InferenceUiModeBaseV1):
    """Strict upstream /setup declaration for one interactive UI mode."""

    icon: InferenceUiModeIconInputV1


class InferenceUiModeV1(_InferenceUiModeBaseV1):
    """Normalized platform-verified UI mode emitted by /setup, /capabilities, and health."""

    icon: InferenceUiModeIconV1


@dataclass(frozen=True)
class InteractiveCapabilityRejection:
    reason: str
    message: str
    detail: dict[str, Any]


def required_inputs_for_interactive_prompt(
    prompt: str,
    *,
    has_mask_prompt: bool = False,
    require_scribble_mask_seed: bool = False,
) -> list[str]:
    """Return the required model inputs for one interactive prompt."""
    required = (
        [INTERACTIVE_PROMPT_REQUIRED_INPUTS[prompt]]
        if prompt in INTERACTIVE_PROMPT_REQUIRED_INPUTS
        else []
    )
    if (
        has_mask_prompt or (require_scribble_mask_seed and prompt == "scribble")
    ) and "mask_prompt" not in required:
        required.append("mask_prompt")
    return required


def evaluate_interactive_model_capability(
    model: Mapping[str, Any],
    *,
    prompt: str,
    output_geometry: str,
    required_inputs: Sequence[str],
) -> InteractiveCapabilityRejection | None:
    """Check whether a normalized model can execute one interactive prompt contract."""
    model_id = model.get("id")
    if (
        model.get("task") != "interactive_seg"
        or model.get("is_interactive") is not True
    ):
        return InteractiveCapabilityRejection(
            reason="unsupported_model",
            message="target model is not an interactive segmentation model",
            detail={
                "model_id": model_id,
                "task": model.get("task"),
                "is_interactive": model.get("is_interactive"),
            },
        )
    supported_prompts = list(model.get("supported_prompts") or [])
    if prompt not in supported_prompts:
        return InteractiveCapabilityRejection(
            reason="unsupported_prompt",
            message="target model does not support the requested prompt",
            detail={
                "model_id": model_id,
                "requested": prompt,
                "supported_prompts": supported_prompts,
            },
        )
    supported_outputs = list(model.get("supported_geometric_outputs") or [])
    if (
        output_geometry not in UI_MODE_OUTPUT_GEOMETRIES
        or output_geometry not in supported_outputs
    ):
        return InteractiveCapabilityRejection(
            reason="unsupported_output_geometry",
            message="target model does not support the requested output geometry",
            detail={
                "model_id": model_id,
                "requested": output_geometry,
                "supported_geometric_outputs": supported_outputs,
            },
        )
    supported_inputs = list(model.get("supported_inputs") or [])
    missing_inputs = [item for item in required_inputs if item not in supported_inputs]
    if missing_inputs:
        return InteractiveCapabilityRejection(
            reason="unsupported_input",
            message="target model does not support the requested prompt input",
            detail={
                "model_id": model_id,
                "missing_inputs": missing_inputs,
                "supported_inputs": supported_inputs,
            },
        )
    return None


def setup_references_plugin_svg(setup: object) -> bool:
    """Return True when raw /setup ui_modes includes any plugin_svg icon declaration."""
    if not isinstance(setup, Mapping):
        return False
    raw_modes = setup.get("ui_modes")
    if not isinstance(raw_modes, list):
        return False
    return any(
        isinstance(entry, Mapping)
        and isinstance(entry.get("icon"), Mapping)
        and entry["icon"].get("kind") == "plugin_svg"
        for entry in raw_modes
    )


def _warning(
    *, model_id: str | None, field: str, value: str, message: str
) -> dict[str, Any]:
    return {
        "level": "warning",
        "model_id": model_id,
        "field": field,
        "value": value,
        "message": message,
    }


def _is_finite_number(value: Any) -> bool:
    return type(value) in (int, float) and math.isfinite(value)


def _matches_enum_value(
    value: bool | int | float | str, enum_values: Sequence[Any]
) -> bool:
    if type(value) is bool:
        return any(type(item) is bool and item is value for item in enum_values)
    if type(value) in (int, float):
        return any(type(item) in (int, float) and item == value for item in enum_values)
    return any(type(item) is str and item == value for item in enum_values)


def _validate_param_value_against_schema(
    key: str,
    value: bool | int | float | str,
    prop_schema: Mapping[str, Any],
    *,
    prompt_family: UiModePromptFamily,
) -> str | None:
    if prop_schema.get("readOnly") is True:
        return f"default_params.{key} targets a readOnly parameter"
    platform_role = prop_schema.get("x-platform-role")
    if platform_role in _FORBIDDEN_PLATFORM_ROLES:
        return f"default_params.{key} cannot override protected role {platform_role!r}"
    if prompt_family == "exemplar" and platform_role == "confidence":
        return f"default_params.{key} cannot override exemplar confidence threshold"

    schema_type = prop_schema.get("type")
    if schema_type == "boolean":
        if type(value) is not bool:
            return f"default_params.{key} must be a boolean"
    elif schema_type == "integer":
        if type(value) is not int:
            return f"default_params.{key} must be an integer"
    elif schema_type == "number":
        if type(value) not in (int, float) or not math.isfinite(value):
            return f"default_params.{key} must be a finite number"
    elif schema_type == "string":
        if type(value) is not str or _has_control_chars(value):
            return f"default_params.{key} must be a printable string"
    else:
        return f"default_params.{key} targets unsupported schema type {schema_type!r}"

    raw_enum = prop_schema.get("enum")
    if isinstance(raw_enum, list) and not _matches_enum_value(value, raw_enum):
        return f"default_params.{key} value {value!r} is not in allowed enum"

    if schema_type in ("integer", "number"):
        assert isinstance(value, (int, float))
        minimum = prop_schema.get("minimum")
        exclusive_min = prop_schema.get("exclusiveMinimum")
        if _is_finite_number(minimum):
            if exclusive_min is True:
                if value <= minimum:
                    return f"default_params.{key} must be > {minimum}"
            elif value < minimum:
                return f"default_params.{key} must be >= {minimum}"
        if _is_finite_number(exclusive_min) and value <= exclusive_min:
            return f"default_params.{key} must be > {exclusive_min}"

        maximum = prop_schema.get("maximum")
        exclusive_max = prop_schema.get("exclusiveMaximum")
        if _is_finite_number(maximum):
            if exclusive_max is True:
                if value >= maximum:
                    return f"default_params.{key} must be < {maximum}"
            elif value > maximum:
                return f"default_params.{key} must be <= {maximum}"
        if _is_finite_number(exclusive_max) and value >= exclusive_max:
            return f"default_params.{key} must be < {exclusive_max}"

        multiple_of = prop_schema.get("multipleOf")
        if _is_finite_number(multiple_of) and multiple_of > 0:
            try:
                if Decimal(str(value)) % Decimal(str(multiple_of)) != 0:
                    return f"default_params.{key} must be a multiple of {multiple_of}"
            except (InvalidOperation, ValueError):
                return f"default_params.{key} failed multipleOf validation"

    if schema_type == "string":
        assert isinstance(value, str)
        min_length = prop_schema.get("minLength")
        if type(min_length) is int and min_length >= 0 and len(value) < min_length:
            return f"default_params.{key} length must be >= {min_length}"
        max_length = prop_schema.get("maxLength")
        if type(max_length) is int and max_length >= 0 and len(value) > max_length:
            return f"default_params.{key} length must be <= {max_length}"

    return None


def _validation_error_warnings(
    exc: ValidationError,
    entry: Any,
    *,
    index: int,
    raw_id: str,
    raw_model_id: str | None,
) -> list[dict[str, Any]]:
    warnings: list[dict[str, Any]] = []
    seen: set[tuple[str, str, str]] = set()
    for err in exc.errors():
        loc = err.get("loc") or ()
        if not loc:
            field = "ui_modes"
        elif loc[0] == "icon":
            field = "ui_modes.icon"
        elif loc[0] == "default_params" and len(loc) >= 2:
            field = f"ui_modes.default_params.{loc[1]}"
        else:
            field = f"ui_modes.{loc[0]}"

        value = raw_id or str(index)
        if isinstance(entry, Mapping):
            if field == "ui_modes.prompt_family" and "prompt_family" in entry:
                value = str(entry["prompt_family"])
            elif (
                field == "ui_modes.default_output_geometry"
                and "default_output_geometry" in entry
            ):
                value = str(entry["default_output_geometry"])
            elif field == "ui_modes.icon" and isinstance(entry.get("icon"), Mapping):
                icon_map = entry["icon"]
                value = str(
                    icon_map.get("path")
                    or icon_map.get("id")
                    or icon_map.get("kind")
                    or raw_id
                    or index
                )
            elif loc and len(loc) == 1 and str(loc[0]) in entry:
                raw_val = entry[str(loc[0])]
                if isinstance(raw_val, (str, int, float, bool)):
                    value = str(raw_val)

        loc_suffix = ".".join(str(part) for part in loc)
        detail_msg = err.get("msg") or "invalid ui_modes entry"
        message = (
            f"Invalid ui_modes entry ({loc_suffix}): {detail_msg}"
            if loc_suffix
            else f"Invalid ui_modes entry: {detail_msg}"
        )
        key = (field, value, message)
        if key not in seen:
            seen.add(key)
            warnings.append(
                _warning(
                    model_id=raw_model_id,
                    field=field,
                    value=value,
                    message=message,
                )
            )
    return warnings


def normalize_ui_modes(
    raw_ui_modes: Any,
    *,
    explicit_models: Sequence[Mapping[str, Any]],
    owned_plugin_svg_icons: Mapping[str, str] | None = None,
) -> tuple[list[dict[str, Any]], list[dict[str, Any]]]:
    """Validate and normalize raw /setup ui_modes against actual execution capabilities."""
    if raw_ui_modes is None:
        return [], []
    if not isinstance(raw_ui_modes, list):
        return [], [
            _warning(
                model_id=None,
                field="ui_modes",
                value=type(raw_ui_modes).__name__,
                message="ui_modes must be a list of mode declarations.",
            )
        ]
    if len(raw_ui_modes) > MAX_INFERENCE_UI_MODES:
        return [], [
            _warning(
                model_id=None,
                field="ui_modes",
                value=str(len(raw_ui_modes)),
                message=(
                    f"ui_modes contains {len(raw_ui_modes)} entries, exceeding the "
                    f"maximum of {MAX_INFERENCE_UI_MODES}; all ui_modes were rejected."
                ),
            )
        ]
    if not raw_ui_modes:
        return [], []

    explicit_model_map: dict[str, Mapping[str, Any]] = {}
    for model in explicit_models:
        if not isinstance(model, Mapping):
            continue
        mid = model.get("id")
        if type(mid) is str and mid.strip():
            explicit_model_map.setdefault(mid, model)

    id_counts = Counter(
        entry["id"]
        for entry in raw_ui_modes
        if isinstance(entry, Mapping) and type(entry.get("id")) is str and entry["id"]
    )
    duplicate_ids = {mode_id for mode_id, count in id_counts.items() if count > 1}

    normalized: list[dict[str, Any]] = []
    warnings: list[dict[str, Any]] = []

    for index, entry in enumerate(raw_ui_modes):
        raw_id = (
            entry["id"]
            if isinstance(entry, Mapping) and type(entry.get("id")) is str
            else ""
        )
        raw_model_id = (
            entry["model_id"]
            if isinstance(entry, Mapping)
            and type(entry.get("model_id")) is str
            and entry["model_id"]
            else None
        )
        if raw_id and raw_id in duplicate_ids:
            warnings.append(
                _warning(
                    model_id=raw_model_id,
                    field="ui_modes.id",
                    value=raw_id,
                    message=(
                        f"Duplicate ui_modes id {raw_id!r}; all colliding entries were excluded."
                    ),
                )
            )
            continue

        try:
            mode = InferenceUiModeDeclarationV1.model_validate(entry)
        except ValidationError as exc:
            warnings.extend(
                _validation_error_warnings(
                    exc,
                    entry,
                    index=index,
                    raw_id=raw_id,
                    raw_model_id=raw_model_id,
                )
            )
            continue

        target_model = explicit_model_map.get(mode.model_id)
        if target_model is None:
            warnings.append(
                _warning(
                    model_id=mode.model_id,
                    field="ui_modes.model_id",
                    value=mode.model_id,
                    message=(
                        f"ui_modes entry {mode.id!r} references unknown or non-explicit "
                        f"model {mode.model_id!r}."
                    ),
                )
            )
            continue

        if mode.prompt_family == "scribble" and mode.default_output_geometry != "mask":
            warnings.append(
                _warning(
                    model_id=mode.model_id,
                    field="ui_modes.default_output_geometry",
                    value=mode.default_output_geometry,
                    message=(
                        f"ui_modes entry {mode.id!r} with prompt_family='scribble' "
                        "requires default_output_geometry='mask'."
                    ),
                )
            )
            continue

        required_inputs = required_inputs_for_interactive_prompt(
            mode.prompt_family,
            require_scribble_mask_seed=True,
        )
        rejection = evaluate_interactive_model_capability(
            target_model,
            prompt=mode.prompt_family,
            output_geometry=mode.default_output_geometry,
            required_inputs=required_inputs,
        )
        if rejection is not None:
            if rejection.reason == "unsupported_model":
                warn_field = "ui_modes.model_id"
                warn_value = mode.model_id
            elif rejection.reason == "unsupported_prompt":
                warn_field = "ui_modes.prompt_family"
                warn_value = mode.prompt_family
            elif rejection.reason == "unsupported_output_geometry":
                warn_field = "ui_modes.default_output_geometry"
                warn_value = mode.default_output_geometry
            else:
                missing = rejection.detail.get("missing_inputs") or required_inputs
                warn_field = "ui_modes.supported_inputs"
                warn_value = ",".join(str(item) for item in missing)
            warnings.append(
                _warning(
                    model_id=mode.model_id,
                    field=warn_field,
                    value=warn_value,
                    message=f"ui_modes entry {mode.id!r}: {rejection.message}.",
                )
            )
            continue

        entry_rejected = False
        if mode.default_params:
            raw_params = target_model.get("params")
            raw_properties = (
                raw_params.get("properties")
                if isinstance(raw_params, Mapping)
                else None
            )
            properties = raw_properties if isinstance(raw_properties, Mapping) else {}
            for key, value in mode.default_params.items():
                if key in _FORBIDDEN_DEFAULT_PARAM_KEYS:
                    warnings.append(
                        _warning(
                            model_id=mode.model_id,
                            field=f"ui_modes.default_params.{key}",
                            value=mode.id,
                            message=(
                                f"ui_modes entry {mode.id!r} cannot override reserved "
                                f"parameter {key!r}."
                            ),
                        )
                    )
                    entry_rejected = True
                    continue
                if (
                    mode.prompt_family == "exemplar"
                    and key in _EXEMPLAR_FORBIDDEN_PARAM_KEYS
                ):
                    warnings.append(
                        _warning(
                            model_id=mode.model_id,
                            field=f"ui_modes.default_params.{key}",
                            value=mode.id,
                            message=(
                                f"ui_modes entry {mode.id!r} cannot override exemplar "
                                f"threshold parameter {key!r}."
                            ),
                        )
                    )
                    entry_rejected = True
                    continue
                prop_schema = properties.get(key)
                if not isinstance(prop_schema, Mapping):
                    warnings.append(
                        _warning(
                            model_id=mode.model_id,
                            field=f"ui_modes.default_params.{key}",
                            value=mode.id,
                            message=(
                                f"ui_modes entry {mode.id!r} declares undeclared "
                                f"parameter {key!r} for model {mode.model_id!r}."
                            ),
                        )
                    )
                    entry_rejected = True
                    continue
                param_error = _validate_param_value_against_schema(
                    key,
                    value,
                    prop_schema,
                    prompt_family=mode.prompt_family,
                )
                if param_error is not None:
                    warnings.append(
                        _warning(
                            model_id=mode.model_id,
                            field=f"ui_modes.default_params.{key}",
                            value=mode.id,
                            message=f"ui_modes entry {mode.id!r}: {param_error}.",
                        )
                    )
                    entry_rejected = True

        resolved_icon: dict[str, Any]
        if isinstance(mode.icon, HostToolIconV1):
            resolved_icon = {"kind": "host", "id": mode.icon.id}
        else:
            raw_url = (
                owned_plugin_svg_icons.get(mode.icon.path)
                if isinstance(owned_plugin_svg_icons, Mapping)
                else None
            )
            valid_url: str | None = None
            if type(raw_url) is str and raw_url.endswith(".svg"):
                try:
                    valid_url = validate_hosted_plugin_icon_url(
                        raw_url, label="icon.icon_url"
                    )
                except ValueError:
                    valid_url = None
            if valid_url is None:
                warnings.append(
                    _warning(
                        model_id=mode.model_id,
                        field="ui_modes.icon",
                        value=mode.icon.path,
                        message=(
                            f"ui_modes entry {mode.id!r} references unowned or "
                            f"non-monochrome plugin_svg icon {mode.icon.path!r}."
                        ),
                    )
                )
                entry_rejected = True
                resolved_icon = {}
            else:
                resolved_icon = {
                    "kind": "plugin_svg",
                    "path": mode.icon.path,
                    "icon_url": valid_url,
                }

        if entry_rejected:
            continue

        validated = InferenceUiModeV1.model_validate(
            {
                "id": mode.id,
                "label": mode.label,
                "description": mode.description,
                "prompt_family": mode.prompt_family,
                "model_id": mode.model_id,
                "default_params": dict(mode.default_params),
                "default_output_geometry": mode.default_output_geometry,
                "icon": resolved_icon,
                "suggested_hotkey": mode.suggested_hotkey,
            }
        )
        normalized.append(validated.model_dump(mode="json"))

    return normalized, warnings


__all__ = [
    "HostToolIconV1",
    "INTERACTIVE_PROMPT_REQUIRED_INPUTS",
    "InferenceUiModeDeclarationV1",
    "InferenceUiModeIconInputV1",
    "InferenceUiModeIconV1",
    "InferenceUiModeV1",
    "InteractiveCapabilityRejection",
    "MAX_INFERENCE_UI_MODES",
    "MAX_UI_MODE_DEFAULT_PARAMS",
    "PluginSvgIconInputV1",
    "PluginSvgIconV1",
    "UI_MODE_HOTKEY_PATTERN",
    "UI_MODE_ID_PATTERN",
    "UI_MODE_OUTPUT_GEOMETRIES",
    "UI_MODE_PROMPT_FAMILIES",
    "UiModeOutputGeometry",
    "UiModePromptFamily",
    "WORKBENCH_TOOL_ICON_IDS",
    "WorkbenchToolIconId",
    "evaluate_interactive_model_capability",
    "normalize_ui_modes",
    "required_inputs_for_interactive_prompt",
    "setup_references_plugin_svg",
]
