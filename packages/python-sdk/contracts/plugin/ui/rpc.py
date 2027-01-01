"""Plugin UI RPC constants, bounded schema validation, and synthetic trial envelopes."""

from __future__ import annotations

from collections.abc import Mapping
from functools import lru_cache
import json
import math
import re
from typing import TYPE_CHECKING, Any, Literal

from pydantic_core import (
    CoreConfig,
    SchemaError,
    SchemaValidator,
    ValidationError,
    core_schema,
)

from ..manifest import has_control_chars

if TYPE_CHECKING:
    from .manifest import PluginUiPanelV1, PluginUiRpcMethodV1

PLUGIN_UI_VIEW_PROTOCOL = "yoao-ui-view/v1"
PLUGIN_UI_PROPOSAL_PROTOCOL = "yoao-ui-proposal/v1"
PLUGIN_UI_SLOTS: tuple[str, ...] = ("workbench.inspector",)
PLUGIN_UI_RENDERERS: tuple[str, ...] = ("declarative", "webview")
PLUGIN_UI_CONTEXTS: tuple[str, ...] = (
    "annotate:image",
    "annotate:video",
    "review:image",
    "review:video",
)
PLUGIN_UI_RPC_OUTPUT_KINDS: tuple[str, ...] = (
    "ui_view",
    "proposal_bundle",
    "image_analysis_heatmap",
)
PLUGIN_UI_PROPOSAL_KINDS: tuple[str, ...] = (
    "propose_candidates",
    "patch_selected_attributes",
)
PLUGIN_UI_PROPOSAL_MAX_CANDIDATES = 500
PLUGIN_UI_PROPOSAL_MAX_POLYGON_POINTS = 512
PLUGIN_UI_NODE_TYPES: tuple[str, ...] = (
    "section",
    "kv_list",
    "table",
    "metric_row",
    "form",
    "action_bar",
    "alert",
    "markdown",
)
PLUGIN_UI_ACTION_KINDS: tuple[str, ...] = (
    "focus_annotation",
    "seek_frame",
    "invoke_rpc",
)
PLUGIN_UI_TONES: tuple[str, ...] = (
    "neutral",
    "info",
    "positive",
    "caution",
    "danger",
)

PLUGIN_UI_MAX_PANELS = 4
PLUGIN_UI_MAX_PANEL_TITLE_LEN = 32
PLUGIN_UI_MAX_RPC_METHODS = 16
PLUGIN_UI_MAX_TIMEOUT_MS = 15_000
PLUGIN_UI_MAX_PAYLOAD_BYTES = 262_144
PLUGIN_UI_MAX_INPUT_SCHEMA_BYTES = 16_384
PLUGIN_UI_MAX_INPUT_SCHEMA_PROPERTIES = 32
PLUGIN_UI_MAX_INPUT_SCHEMA_DEPTH = 4
PLUGIN_UI_VIEW_MAX_DEPTH = 4
PLUGIN_UI_VIEW_MAX_NODES = 200

PLUGIN_UI_IDENTIFIER_PATTERN = r"^[a-z0-9]+(?:[._-][a-z0-9]+)*$"
_IDENTIFIER_RE = re.compile(PLUGIN_UI_IDENTIFIER_PATTERN)

PluginUiSlot = Literal["workbench.inspector"]
PluginUiRenderer = Literal["declarative", "webview"]
PluginUiViewProtocol = Literal["yoao-ui-view/v1"]
PluginUiProposalProtocol = Literal["yoao-ui-proposal/v1"]
PluginUiContext = Literal[
    "annotate:image",
    "annotate:video",
    "review:image",
    "review:video",
]
PluginUiRpcOutputKind = Literal["ui_view", "proposal_bundle", "image_analysis_heatmap"]
PluginUiProposalKind = Literal["propose_candidates", "patch_selected_attributes"]
PluginUiTone = Literal["neutral", "info", "positive", "caution", "danger"]
PluginUiAlertTone = Literal["info", "positive", "caution", "danger"]

_FORBIDDEN_SCHEMA_KEYS = frozenset(
    {
        "$ref",
        "$dynamicRef",
        "$recursiveRef",
        "$id",
        "$schema",
        "$defs",
        "definitions",
        "allOf",
        "anyOf",
        "oneOf",
        "not",
        "if",
        "then",
        "else",
        "patternProperties",
        "dependentSchemas",
        "externalDocs",
    }
)
_ALLOWED_SCHEMA_TYPES = frozenset(
    {"string", "integer", "number", "boolean", "array", "object"}
)
_ALLOWED_PROPERTY_SCHEMA_KEYS = frozenset(
    {
        "type",
        "title",
        "description",
        "default",
        "enum",
        "minimum",
        "maximum",
        "exclusiveMinimum",
        "exclusiveMaximum",
        "multipleOf",
        "minLength",
        "maxLength",
        "pattern",
        "items",
        "minItems",
        "maxItems",
        "uniqueItems",
        "properties",
        "required",
        "additionalProperties",
        "readOnly",
    }
)
_SCALAR_VALUE_TYPES = (str, int, float, bool)


def validate_canonical_text(
    value: str,
    *,
    max_length: int,
    label: str,
    allow_multiline: bool = False,
) -> str:
    if (
        type(value) is not str
        or not value
        or value != value.strip()
        or len(value) > max_length
        or has_control_chars(value, allow_multiline=allow_multiline)
    ):
        raise ValueError(
            f"{label} must be 1..{max_length} trimmed printable characters"
        )
    return value


def validate_plugin_ui_identifier(value: str, *, label: str = "identifier") -> str:
    if (
        type(value) is not str
        or not (1 <= len(value) <= 64)
        or has_control_chars(value)
        or _IDENTIFIER_RE.fullmatch(value) is None
    ):
        raise ValueError(
            f"{label} must be a single-segment controlled identifier matching {PLUGIN_UI_IDENTIFIER_PATTERN}"
        )
    return value


def validate_json_value_bounds(
    value: Any, *, depth: int, max_depth: int, label: str
) -> None:
    if depth > max_depth:
        raise ValueError(f"{label} exceeds maximum nesting depth of {max_depth}")
    if value is None or type(value) is bool or type(value) is int:
        return
    if type(value) is float:
        if not math.isfinite(value):
            raise ValueError(f"{label} contains non-finite number")
        return
    if type(value) is str:
        if has_control_chars(value, allow_multiline=True):
            raise ValueError(f"{label} contains disallowed control characters")
        return
    if isinstance(value, list):
        for idx, item in enumerate(value):
            validate_json_value_bounds(
                item, depth=depth + 1, max_depth=max_depth, label=f"{label}[{idx}]"
            )
        return
    if isinstance(value, Mapping):
        for key, item in value.items():
            if type(key) is not str or has_control_chars(key):
                raise ValueError(f"{label} contains invalid key")
            validate_json_value_bounds(
                item,
                depth=depth + 1,
                max_depth=max_depth,
                label=f"{label}.{key}",
            )
        return
    raise ValueError(f"{label} contains non-JSON value of type {type(value).__name__}")


@lru_cache(maxsize=16)
def _compile_input_pattern(pattern: str) -> SchemaValidator:
    return SchemaValidator(
        core_schema.str_schema(pattern=pattern, strict=True),
        config=CoreConfig(regex_engine="rust-regex"),
    )


def _input_pattern_validator(pattern: Any, *, label: str) -> SchemaValidator:
    if type(pattern) is not str or len(pattern) > 128 or has_control_chars(pattern):
        raise ValueError(f"{label}.pattern must be a valid regex <= 128 chars")
    try:
        return _compile_input_pattern(pattern)
    except SchemaError as exc:
        raise ValueError(
            f"{label}.pattern is invalid or unsupported by rust-regex: {exc}"
        ) from exc


def _validate_schema_node(
    schema: Any,
    *,
    depth: int,
    label: str,
    require_object: bool = False,
) -> dict[str, Any]:
    if not isinstance(schema, Mapping):
        raise ValueError(f"{label} must be a JSON Schema object")
    if depth > PLUGIN_UI_MAX_INPUT_SCHEMA_DEPTH:
        raise ValueError(
            f"{label} exceeds maximum schema depth of {PLUGIN_UI_MAX_INPUT_SCHEMA_DEPTH}"
        )
    out: dict[str, Any] = {}
    for key, value in schema.items():
        if type(key) is not str:
            raise ValueError(f"{label} schema keys must be strings")
        if key in _FORBIDDEN_SCHEMA_KEYS:
            raise ValueError(f"{label}.{key} is not allowed in bounded input_schema")
        if key not in _ALLOWED_PROPERTY_SCHEMA_KEYS and not key.startswith("x-ui-"):
            raise ValueError(f"{label}.{key} is not an allowed input_schema keyword")
        out[key] = value

    schema_type = out.get("type")
    if require_object:
        if schema_type != "object":
            raise ValueError(f"{label}.type must be 'object'")
    elif schema_type not in _ALLOWED_SCHEMA_TYPES:
        raise ValueError(f"{label}.type must be one of {sorted(_ALLOWED_SCHEMA_TYPES)}")

    if "additionalProperties" in out and out["additionalProperties"] is not False:
        raise ValueError(f"{label}.additionalProperties must be false when specified")

    if "title" in out:
        validate_canonical_text(out["title"], max_length=80, label=f"{label}.title")
    if "description" in out:
        validate_canonical_text(
            out["description"], max_length=240, label=f"{label}.description"
        )
    if "enum" in out:
        raw_enum = out["enum"]
        if not isinstance(raw_enum, list) or not (1 <= len(raw_enum) <= 64):
            raise ValueError(f"{label}.enum must be a non-empty list of <= 64 values")
        for idx, item in enumerate(raw_enum):
            if type(item) not in _SCALAR_VALUE_TYPES:
                raise ValueError(f"{label}.enum[{idx}] must be a scalar JSON value")
            if type(item) is float and not math.isfinite(item):
                raise ValueError(f"{label}.enum[{idx}] must be finite")

    for num_key in (
        "minimum",
        "maximum",
        "exclusiveMinimum",
        "exclusiveMaximum",
        "multipleOf",
    ):
        if num_key in out:
            val = out[num_key]
            if type(val) not in (int, float) or not math.isfinite(val):
                raise ValueError(f"{label}.{num_key} must be a finite number")

    for int_key in ("minLength", "maxLength", "minItems", "maxItems"):
        if int_key in out:
            val = out[int_key]
            if type(val) is not int or val < 0:
                raise ValueError(f"{label}.{int_key} must be a non-negative integer")

    if "pattern" in out:
        _input_pattern_validator(out["pattern"], label=label)

    if "default" in out:
        validate_json_value_bounds(
            out["default"],
            depth=1,
            max_depth=PLUGIN_UI_MAX_INPUT_SCHEMA_DEPTH,
            label=f"{label}.default",
        )

    if schema_type == "object":
        raw_props = out.get("properties", {})
        if not isinstance(raw_props, Mapping):
            raise ValueError(f"{label}.properties must be an object")
        if len(raw_props) > PLUGIN_UI_MAX_INPUT_SCHEMA_PROPERTIES:
            raise ValueError(
                f"{label}.properties exceeds maximum of {PLUGIN_UI_MAX_INPUT_SCHEMA_PROPERTIES} keys"
            )
        validated_props: dict[str, Any] = {}
        for prop_name, prop_schema in raw_props.items():
            if (
                type(prop_name) is not str
                or not (1 <= len(prop_name) <= 64)
                or has_control_chars(prop_name)
                or prop_name.strip() != prop_name
            ):
                raise ValueError(
                    f"{label}.properties key {prop_name!r} must be 1..64 canonical chars"
                )
            validated_props[prop_name] = _validate_schema_node(
                prop_schema,
                depth=depth + 1,
                label=f"{label}.properties.{prop_name}",
            )
        out["properties"] = validated_props
        if "required" in out:
            req = out["required"]
            if (
                not isinstance(req, list)
                or any(type(item) is not str for item in req)
                or len(req) != len(set(req))
                or any(item not in validated_props for item in req)
            ):
                raise ValueError(
                    f"{label}.required must be a list of unique declared property names"
                )
    elif schema_type == "array":
        if "items" not in out:
            raise ValueError(f"{label}.items is required for array schema")
        out["items"] = _validate_schema_node(
            out["items"],
            depth=depth + 1,
            label=f"{label}.items",
        )

    return out


def validate_bounded_input_schema(
    schema: Any, *, label: str = "input_schema"
) -> dict[str, Any]:
    """Validate a bounded JSON Schema object without external references."""
    validated = _validate_schema_node(
        schema,
        depth=1,
        label=label,
        require_object=True,
    )
    try:
        encoded = json.dumps(
            validated,
            sort_keys=True,
            separators=(",", ":"),
            ensure_ascii=False,
            allow_nan=False,
        ).encode("utf-8")
    except (TypeError, ValueError) as exc:
        raise ValueError(f"{label} must be finite JSON") from exc
    if len(encoded) > PLUGIN_UI_MAX_INPUT_SCHEMA_BYTES:
        raise ValueError(
            f"{label} exceeds maximum serialized size of {PLUGIN_UI_MAX_INPUT_SCHEMA_BYTES} bytes"
        )
    return validated


def validate_rpc_input_against_schema(
    value: Any,
    schema: Mapping[str, Any],
    *,
    label: str = "input",
    depth: int = 1,
) -> None:
    """Validate an RPC input value against a bounded input_schema."""
    if depth > PLUGIN_UI_MAX_INPUT_SCHEMA_DEPTH + 1:
        raise ValueError(f"{label} exceeds maximum nesting depth")
    schema_type = schema.get("type")
    if schema_type == "object":
        if not isinstance(value, Mapping):
            raise ValueError(f"{label} must be an object")
        props = schema.get("properties") or {}
        required = schema.get("required") or []
        for req_key in required:
            if req_key not in value:
                raise ValueError(f"{label}.{req_key} is required")
        for key, item in value.items():
            if key not in props:
                raise ValueError(f"{label}.{key} is not an allowed input property")
            validate_rpc_input_against_schema(
                item,
                props[key],
                label=f"{label}.{key}",
                depth=depth + 1,
            )
        return
    if schema_type == "array":
        if not isinstance(value, list):
            raise ValueError(f"{label} must be an array")
        min_items = schema.get("minItems")
        max_items = schema.get("maxItems")
        if type(min_items) is int and len(value) < min_items:
            raise ValueError(f"{label} must contain at least {min_items} items")
        if type(max_items) is int and len(value) > max_items:
            raise ValueError(f"{label} must contain at most {max_items} items")
        item_schema = schema.get("items") or {}
        for idx, item in enumerate(value):
            validate_rpc_input_against_schema(
                item,
                item_schema,
                label=f"{label}[{idx}]",
                depth=depth + 1,
            )
        return
    if schema_type == "boolean":
        if type(value) is not bool:
            raise ValueError(f"{label} must be a boolean")
    elif schema_type == "integer":
        if type(value) is not int:
            raise ValueError(f"{label} must be an integer")
    elif schema_type == "number":
        if type(value) not in (int, float) or not math.isfinite(value):
            raise ValueError(f"{label} must be a finite number")
    elif schema_type == "string":
        if type(value) is not str or has_control_chars(value, allow_multiline=True):
            raise ValueError(f"{label} must be a printable string")
        min_length = schema.get("minLength")
        max_length = schema.get("maxLength")
        if type(min_length) is int and len(value) < min_length:
            raise ValueError(f"{label} length must be >= {min_length}")
        if type(max_length) is int and len(value) > max_length:
            raise ValueError(f"{label} length must be <= {max_length}")
        if "pattern" in schema:
            validator = _input_pattern_validator(schema["pattern"], label=label)
            try:
                validator.validate_python(value)
            except ValidationError:
                raise ValueError(f"{label} does not match pattern") from None
    else:
        raise ValueError(f"{label} has unsupported schema type {schema_type!r}")

    if "enum" in schema:
        raw_enum = schema["enum"]
        if not any(
            type(item) is type(value)
            and item == value
            or (
                type(item) in (int, float)
                and type(value) in (int, float)
                and item == value
            )
            for item in raw_enum
        ):
            raise ValueError(f"{label} value is not in allowed enum")

    if schema_type in ("integer", "number"):
        minimum = schema.get("minimum")
        maximum = schema.get("maximum")
        exclusive_min = schema.get("exclusiveMinimum")
        exclusive_max = schema.get("exclusiveMaximum")
        if type(minimum) in (int, float) and value < minimum:
            raise ValueError(f"{label} must be >= {minimum}")
        if type(exclusive_min) in (int, float) and value <= exclusive_min:
            raise ValueError(f"{label} must be > {exclusive_min}")
        if type(maximum) in (int, float) and value > maximum:
            raise ValueError(f"{label} must be <= {maximum}")
        if type(exclusive_max) in (int, float) and value >= exclusive_max:
            raise ValueError(f"{label} must be < {exclusive_max}")


def build_synthetic_ui_trial_envelope(
    panel: PluginUiPanelV1,
    method: PluginUiRpcMethodV1,
) -> dict[str, Any]:
    """Build an isolated synthetic task envelope for candidate UI trial verification."""
    context = panel.contexts[0]
    mode, media = context.split(":", 1)
    is_video = media == "video"
    default_input: dict[str, Any] = {}
    props = method.input_schema.get("properties") or {}
    for key, prop in props.items():
        if isinstance(prop, Mapping) and "default" in prop:
            default_input[key] = prop["default"]
    return {
        "protocol": PLUGIN_UI_VIEW_PROTOCOL,
        "trial": True,
        "panel_id": panel.id,
        "method": method.name,
        "context": context,
        "mode": mode,
        "task": {
            "id": "00000000-0000-0000-0000-000000000000",
            "file_type": "video" if is_video else "image",
            "status": "review" if mode == "review" else "in_progress",
            "frame_index": 0 if is_video else None,
            "video_segment_id": None,
            "label_schema": [
                {
                    "name": "person",
                    "attributes": [
                        {
                            "name": "occluded",
                            "type": "select",
                            "required": True,
                            "options": ["none", "partial", "heavy"],
                        }
                    ],
                }
            ],
        },
        "selection": {
            "annotations": [
                {
                    "id": "00000000-0000-0000-0000-000000000001",
                    "label": "person",
                    "type": "rectanglelabels",
                    "frame_index": 0 if is_video else None,
                    "attributes": {},
                }
            ],
            "total_task_annotations": 1,
        },
        "input": default_input,
    }


__all__ = [
    "PLUGIN_UI_ACTION_KINDS",
    "PLUGIN_UI_CONTEXTS",
    "PLUGIN_UI_IDENTIFIER_PATTERN",
    "PLUGIN_UI_MAX_INPUT_SCHEMA_BYTES",
    "PLUGIN_UI_MAX_INPUT_SCHEMA_DEPTH",
    "PLUGIN_UI_MAX_INPUT_SCHEMA_PROPERTIES",
    "PLUGIN_UI_MAX_PANELS",
    "PLUGIN_UI_MAX_PANEL_TITLE_LEN",
    "PLUGIN_UI_MAX_PAYLOAD_BYTES",
    "PLUGIN_UI_MAX_RPC_METHODS",
    "PLUGIN_UI_MAX_TIMEOUT_MS",
    "PLUGIN_UI_NODE_TYPES",
    "PLUGIN_UI_PROPOSAL_KINDS",
    "PLUGIN_UI_PROPOSAL_MAX_CANDIDATES",
    "PLUGIN_UI_PROPOSAL_MAX_POLYGON_POINTS",
    "PLUGIN_UI_PROPOSAL_PROTOCOL",
    "PLUGIN_UI_RENDERERS",
    "PLUGIN_UI_RPC_OUTPUT_KINDS",
    "PLUGIN_UI_SLOTS",
    "PLUGIN_UI_TONES",
    "PLUGIN_UI_VIEW_MAX_DEPTH",
    "PLUGIN_UI_VIEW_MAX_NODES",
    "PLUGIN_UI_VIEW_PROTOCOL",
    "PluginUiAlertTone",
    "PluginUiContext",
    "PluginUiProposalKind",
    "PluginUiProposalProtocol",
    "PluginUiRenderer",
    "PluginUiRpcOutputKind",
    "PluginUiSlot",
    "PluginUiTone",
    "PluginUiViewProtocol",
    "build_synthetic_ui_trial_envelope",
    "validate_bounded_input_schema",
    "validate_canonical_text",
    "validate_json_value_bounds",
    "validate_plugin_ui_identifier",
    "validate_rpc_input_against_schema",
]
