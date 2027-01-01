"""Sandbox webview panel specification, bridge version negotiation, and UI tree validation."""

from __future__ import annotations

from collections.abc import Mapping
import json
import math
import re
from typing import Any, Literal

from pydantic import (
    BaseModel,
    ConfigDict,
    Field,
    StrictInt,
    StrictStr,
    field_validator,
    model_validator,
)

from ..manifest import has_control_chars
from .rpc import (
    PLUGIN_UI_MAX_PAYLOAD_BYTES,
    validate_canonical_text,
    validate_plugin_ui_identifier,
)

PLUGIN_UI_SANDBOX_BRIDGE_VERSION = "1.1"
PLUGIN_UI_SANDBOX_BRIDGE_MAJOR = 1
PLUGIN_UI_SANDBOX_BRIDGE_MINOR = 1
PLUGIN_UI_SANDBOX_UI_PROTOCOL = "yoao-sandbox-ui/v1"
PLUGIN_UI_SANDBOX_MAX_SCRIPT_BYTES = 131_072
PLUGIN_UI_SANDBOX_ENTRY_FILENAME = "panel.worker.js"
PLUGIN_UI_SANDBOX_MEDIA_TYPES: tuple[str, ...] = (
    "application/javascript",
    "text/javascript",
)
PLUGIN_UI_SANDBOX_TARGETS: tuple[str, ...] = ("web", "desktop")
PLUGIN_UI_SANDBOX_DATA_SOURCES: tuple[str, ...] = ("task_summary", "backend_rpc")
PLUGIN_UI_SANDBOX_BASE_CAPABILITIES: tuple[str, ...] = (
    "summary.read",
    "rpc.read_only",
    "action.focus_annotation",
    "action.seek_frame",
    "action.invoke_rpc",
)
PLUGIN_UI_SANDBOX_IMAGE_ANALYSIS_CAPABILITIES: tuple[str, ...] = (
    "image.analyze_read_only",
    "overlay.heatmap_2d",
)
PLUGIN_UI_SANDBOX_SUPPORTED_CAPABILITIES: tuple[str, ...] = (
    *PLUGIN_UI_SANDBOX_BASE_CAPABILITIES,
    *PLUGIN_UI_SANDBOX_IMAGE_ANALYSIS_CAPABILITIES,
)
PLUGIN_UI_SANDBOX_SUMMARY_FIELD_NAMES: tuple[str, ...] = (
    "label",
    "type",
    "frame_index",
    "track_id",
    "is_locked",
)
PLUGIN_UI_SANDBOX_MAX_SUMMARY_ATTRIBUTES = 16
PLUGIN_UI_SANDBOX_ALLOWED_ACTIONS: tuple[str, ...] = (
    "focus_annotation",
    "seek_frame",
    "invoke_rpc",
    "analyze_image",
)
PLUGIN_UI_SANDBOX_TREE_MAX_DEPTH = 8
PLUGIN_UI_SANDBOX_TREE_MAX_NODES = 500
PLUGIN_UI_SANDBOX_TREE_MAX_BYTES = PLUGIN_UI_MAX_PAYLOAD_BYTES
PLUGIN_UI_SANDBOX_MAX_HOST_ACTIONS = 16

PLUGIN_UI_SANDBOX_NODE_TYPES: tuple[str, ...] = (
    "stack",
    "text",
    "badge",
    "diff_text",
    "input",
    "select",
    "checkbox",
    "button",
    "list",
    "table",
    "divider",
    "empty",
    "alert",
)

_SHA256_HEX_RE = re.compile(r"^[0-9a-f]{64}$")
_BRIDGE_VERSION_RE = re.compile(r"^([0-9]+)\.([0-9]+)$")
_ATTRIBUTE_NAME_RE = re.compile(r"^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,63}$")
_EVENT_ID_RE = re.compile(r"^[a-zA-Z0-9][a-zA-Z0-9_.:/-]{0,127}$")
_ACTION_REF_RE = re.compile(r"^[a-zA-Z0-9][a-zA-Z0-9_.:-]{0,63}$")

SandboxMediaType = Literal["application/javascript", "text/javascript"]
SandboxTargetPlatform = Literal["web", "desktop"]
SandboxDataSource = Literal["task_summary", "backend_rpc"]
SandboxSummaryFieldName = Literal[
    "label", "type", "frame_index", "track_id", "is_locked"
]
SandboxAllowedAction = Literal[
    "focus_annotation", "seek_frame", "invoke_rpc", "analyze_image"
]

_ACTION_TO_CAPABILITY: dict[str, str] = {
    "focus_annotation": "action.focus_annotation",
    "seek_frame": "action.seek_frame",
    "invoke_rpc": "action.invoke_rpc",
    "analyze_image": "image.analyze_read_only",
}
_SUPPORTED_CAPABILITY_SET = frozenset(PLUGIN_UI_SANDBOX_SUPPORTED_CAPABILITIES)
_SUMMARY_CAPABILITY_FORBIDDEN = frozenset(
    {
        "rpc.read_only",
        "action.invoke_rpc",
        *PLUGIN_UI_SANDBOX_IMAGE_ANALYSIS_CAPABILITIES,
    }
)
_BACKEND_CAPABILITY_FORBIDDEN = frozenset({"summary.read"})
_TONES = frozenset({"neutral", "info", "positive", "caution", "danger"})
_ALERT_TONES = frozenset({"info", "positive", "caution", "danger"})
_DIFF_KINDS = frozenset({"equal", "insert", "delete", "replace"})
_BUTTON_STYLES = frozenset({"default", "primary", "ghost"})
_INPUT_KINDS = frozenset({"text", "search", "number", "range"})
_HEATMAP_COLORMAP_SET = frozenset(
    {"inferno", "viridis", "turbo", "magma", "jet", "grayscale"}
)


def validate_sandbox_entry_path(value: str, *, label: str = "sandbox.entry") -> str:
    """Validate that a sandbox entry is a safe relative POSIX path ending in panel.worker.js."""
    cleaned = validate_canonical_text(value, max_length=128, label=label)
    if (
        cleaned != value
        or "\\" in cleaned
        or ":" in cleaned
        or "?" in cleaned
        or "#" in cleaned
        or cleaned.startswith("/")
        or cleaned.startswith("~")
        or cleaned.endswith("/")
    ):
        raise ValueError(
            f"{label} must be a canonical relative POSIX path without scheme, query, fragment, or traversal"
        )
    parts = cleaned.split("/")
    if any(part in ("", ".", "..") for part in parts):
        raise ValueError(f"{label} must not contain path traversal or empty segments")
    if parts[-1] != PLUGIN_UI_SANDBOX_ENTRY_FILENAME:
        raise ValueError(
            f"{label} must target prebuilt {PLUGIN_UI_SANDBOX_ENTRY_FILENAME}"
        )
    return cleaned


def parse_bridge_version(
    value: str, *, label: str = "sandbox.bridge_version"
) -> tuple[int, int]:
    """Parse a strict major.minor bridge version string."""
    if type(value) is not str:
        raise ValueError(f"{label} must be a string in '<major>.<minor>' format")
    match = _BRIDGE_VERSION_RE.fullmatch(value)
    if match is None:
        raise ValueError(f"{label} must match '<major>.<minor>' (e.g. '1.0')")
    return int(match.group(1)), int(match.group(2))


def is_bridge_version_compatible(
    required_version: str,
    *,
    host_version: str = PLUGIN_UI_SANDBOX_BRIDGE_VERSION,
) -> bool:
    """Check bridge major equality and host minor >= required minor."""
    try:
        req_major, req_minor = parse_bridge_version(required_version)
        host_major, host_minor = parse_bridge_version(host_version)
    except ValueError:
        return False
    return req_major == host_major and host_minor >= req_minor


class PluginUiSummaryFieldsV1(BaseModel):
    """Explicit whitelist of authorized task summary fields for pure-frontend panels."""

    model_config = ConfigDict(extra="forbid", frozen=True, strict=True)

    fields: list[SandboxSummaryFieldName] = Field(default_factory=list, max_length=5)
    attributes: list[StrictStr] = Field(
        default_factory=list, max_length=PLUGIN_UI_SANDBOX_MAX_SUMMARY_ATTRIBUTES
    )

    @field_validator("fields")
    @classmethod
    def _validate_fields(
        cls, value: list[SandboxSummaryFieldName]
    ) -> list[SandboxSummaryFieldName]:
        if len(value) != len(set(value)):
            raise ValueError(
                "sandbox.summary_fields.fields must not contain duplicates"
            )
        return value

    @field_validator("attributes")
    @classmethod
    def _validate_attributes(cls, value: list[str]) -> list[str]:
        seen: set[str] = set()
        for item in value:
            if (
                item.startswith("_")
                or item == "*"
                or has_control_chars(item)
                or _ATTRIBUTE_NAME_RE.fullmatch(item) is None
            ):
                raise ValueError(
                    f"sandbox.summary_fields.attributes entry {item!r} must be an explicit safe attribute name"
                )
            if item in seen:
                raise ValueError(
                    f"sandbox.summary_fields.attributes contains duplicate {item!r}"
                )
            seen.add(item)
        return value

    @model_validator(mode="after")
    def _require_non_empty_selection(self) -> PluginUiSummaryFieldsV1:
        if not self.fields and not self.attributes:
            raise ValueError(
                "sandbox.summary_fields must declare at least one field or attribute"
            )
        return self


class PluginUiSandboxSpecV1(BaseModel):
    """Frozen specification for a prebuilt sandboxed webview panel worker."""

    model_config = ConfigDict(extra="forbid", frozen=True, strict=True)

    entry: StrictStr = Field(min_length=1, max_length=128)
    media_type: SandboxMediaType = "application/javascript"
    sha256: StrictStr = Field(min_length=64, max_length=64, pattern=r"^[0-9a-f]{64}$")
    size_bytes: StrictInt = Field(ge=1, le=PLUGIN_UI_SANDBOX_MAX_SCRIPT_BYTES)
    targets: list[SandboxTargetPlatform] = Field(min_length=1, max_length=2)
    bridge_version: StrictStr = Field(
        default=PLUGIN_UI_SANDBOX_BRIDGE_VERSION, min_length=3, max_length=16
    )
    required_capabilities: list[StrictStr] = Field(min_length=1, max_length=16)
    data_source: SandboxDataSource
    summary_fields: PluginUiSummaryFieldsV1 | None = None
    allowed_actions: list[SandboxAllowedAction] = Field(
        default_factory=list, max_length=4
    )

    @field_validator("entry")
    @classmethod
    def _validate_entry(cls, value: str) -> str:
        return validate_sandbox_entry_path(value, label="panels[].sandbox.entry")

    @field_validator("sha256")
    @classmethod
    def _validate_sha256(cls, value: str) -> str:
        if _SHA256_HEX_RE.fullmatch(value) is None:
            raise ValueError("panels[].sandbox.sha256 must be 64 lowercase hex chars")
        return value

    @field_validator("targets")
    @classmethod
    def _validate_targets(
        cls, value: list[SandboxTargetPlatform]
    ) -> list[SandboxTargetPlatform]:
        if len(value) != len(set(value)):
            raise ValueError("panels[].sandbox.targets must not contain duplicates")
        return value

    @field_validator("bridge_version")
    @classmethod
    def _validate_bridge_version(cls, value: str) -> str:
        parse_bridge_version(value, label="panels[].sandbox.bridge_version")
        return value

    @field_validator("required_capabilities")
    @classmethod
    def _validate_required_capabilities(cls, value: list[str]) -> list[str]:
        seen: set[str] = set()
        for cap in value:
            validate_plugin_ui_identifier(
                cap, label="panels[].sandbox.required_capabilities[]"
            )
            if cap not in _SUPPORTED_CAPABILITY_SET:
                raise ValueError(
                    f"panels[].sandbox.required_capabilities contains unknown or unsupported capability {cap!r}"
                )
            if cap in seen:
                raise ValueError(
                    f"panels[].sandbox.required_capabilities contains duplicate {cap!r}"
                )
            seen.add(cap)
        return value

    @field_validator("allowed_actions")
    @classmethod
    def _validate_allowed_actions(
        cls, value: list[SandboxAllowedAction]
    ) -> list[SandboxAllowedAction]:
        if len(value) != len(set(value)):
            raise ValueError(
                "panels[].sandbox.allowed_actions must not contain duplicates"
            )
        return value

    @model_validator(mode="after")
    def _validate_data_source_and_capabilities(self) -> PluginUiSandboxSpecV1:
        caps = set(self.required_capabilities)
        if self.data_source == "task_summary":
            if self.summary_fields is None:
                raise ValueError(
                    "panels[].sandbox.summary_fields is required when data_source='task_summary'"
                )
            if "summary.read" not in caps:
                raise ValueError(
                    "panels[].sandbox.required_capabilities must include 'summary.read' for data_source='task_summary'"
                )
            forbidden = sorted(caps & _SUMMARY_CAPABILITY_FORBIDDEN)
            if forbidden:
                raise ValueError(
                    f"task_summary panels cannot request backend RPC capabilities: {forbidden}"
                )
            if "invoke_rpc" in self.allowed_actions:
                raise ValueError(
                    "task_summary panels cannot declare allowed_actions='invoke_rpc'"
                )
            if "analyze_image" in self.allowed_actions:
                raise ValueError(
                    "task_summary panels cannot declare allowed_actions='analyze_image'"
                )
        else:
            if self.summary_fields is not None:
                raise ValueError(
                    "panels[].sandbox.summary_fields is not allowed when data_source='backend_rpc'"
                )
            if "rpc.read_only" not in caps and "image.analyze_read_only" not in caps:
                raise ValueError(
                    "panels[].sandbox.required_capabilities must include 'rpc.read_only' or 'image.analyze_read_only' for data_source='backend_rpc'"
                )
            forbidden = sorted(caps & _BACKEND_CAPABILITY_FORBIDDEN)
            if forbidden:
                raise ValueError(
                    f"backend_rpc panels cannot request task_summary capabilities: {forbidden}"
                )
        for action in self.allowed_actions:
            needed_cap = _ACTION_TO_CAPABILITY[action]
            if needed_cap not in caps:
                raise ValueError(
                    f"allowed_actions entry {action!r} requires capability {needed_cap!r}"
                )
        return self


def _validate_event_id(value: Any, path: str) -> str:
    if (
        type(value) is not str
        or has_control_chars(value)
        or _EVENT_ID_RE.fullmatch(value) is None
    ):
        raise ValueError(f"{path}: invalid event_id")
    return value


def _validate_action_ref(value: Any, path: str) -> str:
    if (
        type(value) is not str
        or has_control_chars(value)
        or _ACTION_REF_RE.fullmatch(value) is None
    ):
        raise ValueError(f"{path}: invalid action_ref")
    return value


def _validate_sandbox_node(
    node: Any,
    *,
    depth: int,
    counter: list[int],
    path: str,
) -> dict[str, Any]:
    if depth > PLUGIN_UI_SANDBOX_TREE_MAX_DEPTH:
        raise ValueError(
            f"{path}: exceeds maximum tree depth {PLUGIN_UI_SANDBOX_TREE_MAX_DEPTH}"
        )
    counter[0] += 1
    if counter[0] > PLUGIN_UI_SANDBOX_TREE_MAX_NODES:
        raise ValueError(
            f"{path}: exceeds maximum node count {PLUGIN_UI_SANDBOX_TREE_MAX_NODES}"
        )
    if not isinstance(node, Mapping):
        raise ValueError(f"{path}: node must be an object")
    node_type = node.get("type")
    if node_type not in PLUGIN_UI_SANDBOX_NODE_TYPES:
        raise ValueError(f"{path}.type: unsupported sandbox node type {node_type!r}")

    if node_type == "stack":
        allowed_keys = {"type", "direction", "gap", "children"}
        extra = set(node) - allowed_keys
        if extra:
            raise ValueError(f"{path}: unexpected keys {sorted(extra)}")
        direction = node.get("direction", "vertical")
        if direction not in ("vertical", "horizontal"):
            raise ValueError(f"{path}.direction: must be 'vertical' or 'horizontal'")
        gap = node.get("gap", "sm")
        if gap not in ("none", "xs", "sm", "md"):
            raise ValueError(f"{path}.gap: must be none|xs|sm|md")
        raw_children = node.get("children")
        if not isinstance(raw_children, list):
            raise ValueError(f"{path}.children: must be a list")
        children = [
            _validate_sandbox_node(
                child, depth=depth + 1, counter=counter, path=f"{path}.children[{i}]"
            )
            for i, child in enumerate(raw_children)
        ]
        return {
            "type": "stack",
            "direction": direction,
            "gap": gap,
            "children": children,
        }

    if node_type == "text":
        extra = set(node) - {"type", "text", "tone", "mono", "muted"}
        if extra:
            raise ValueError(f"{path}: unexpected keys {sorted(extra)}")
        text = validate_canonical_text(
            node.get("text"),
            max_length=1024,
            label=f"{path}.text",
            allow_multiline=True,
        )
        tone = node.get("tone", "neutral")
        if tone not in _TONES:
            raise ValueError(f"{path}.tone: unsupported tone")
        mono = node.get("mono", False)
        muted = node.get("muted", False)
        if type(mono) is not bool or type(muted) is not bool:
            raise ValueError(f"{path}: mono and muted must be booleans")
        return {
            "type": "text",
            "text": text,
            "tone": tone,
            "mono": mono,
            "muted": muted,
        }

    if node_type == "badge":
        extra = set(node) - {"type", "label", "tone"}
        if extra:
            raise ValueError(f"{path}: unexpected keys {sorted(extra)}")
        label = validate_canonical_text(
            node.get("label"), max_length=64, label=f"{path}.label"
        )
        tone = node.get("tone", "neutral")
        if tone not in _TONES:
            raise ValueError(f"{path}.tone: unsupported tone")
        return {"type": "badge", "label": label, "tone": tone}

    if node_type == "diff_text":
        extra = set(node) - {"type", "segments"}
        if extra:
            raise ValueError(f"{path}: unexpected keys {sorted(extra)}")
        raw_segments = node.get("segments")
        if not isinstance(raw_segments, list) or len(raw_segments) > 256:
            raise ValueError(f"{path}.segments: must be a list of <= 256 segments")
        segments: list[dict[str, Any]] = []
        for idx, seg in enumerate(raw_segments):
            s_path = f"{path}.segments[{idx}]"
            if not isinstance(seg, Mapping):
                raise ValueError(f"{s_path}: must be an object")
            seg_extra = set(seg) - {
                "kind",
                "text",
                "replacement",
                "accepted",
                "event_id",
            }
            if seg_extra:
                raise ValueError(f"{s_path}: unexpected keys {sorted(seg_extra)}")
            kind = seg.get("kind")
            if kind not in _DIFF_KINDS:
                raise ValueError(f"{s_path}.kind: unsupported diff kind")
            text_val = seg.get("text")
            if (
                type(text_val) is not str
                or len(text_val) > 512
                or has_control_chars(text_val, allow_multiline=True)
            ):
                raise ValueError(f"{s_path}.text: invalid string")
            out_seg: dict[str, Any] = {"kind": kind, "text": text_val}
            if seg.get("replacement") is not None:
                rep = seg["replacement"]
                if (
                    type(rep) is not str
                    or len(rep) > 512
                    or has_control_chars(rep, allow_multiline=True)
                ):
                    raise ValueError(f"{s_path}.replacement: invalid string")
                out_seg["replacement"] = rep
            if seg.get("accepted") is not None:
                if type(seg["accepted"]) is not bool:
                    raise ValueError(f"{s_path}.accepted: must be boolean")
                out_seg["accepted"] = seg["accepted"]
            if seg.get("event_id") is not None:
                out_seg["event_id"] = _validate_event_id(
                    seg["event_id"], f"{s_path}.event_id"
                )
            segments.append(out_seg)
        return {"type": "diff_text", "segments": segments}

    if node_type == "input":
        extra = set(node) - {
            "type",
            "label",
            "value",
            "placeholder",
            "input_type",
            "min",
            "max",
            "step",
            "event_id",
            "disabled",
        }
        if extra:
            raise ValueError(f"{path}: unexpected keys {sorted(extra)}")
        out_in: dict[str, Any] = {
            "type": "input",
            "event_id": _validate_event_id(node.get("event_id"), f"{path}.event_id"),
            "input_type": node.get("input_type", "text"),
            "disabled": node.get("disabled", False),
        }
        if out_in["input_type"] not in _INPUT_KINDS:
            raise ValueError(f"{path}.input_type: unsupported input type")
        if type(out_in["disabled"]) is not bool:
            raise ValueError(f"{path}.disabled: must be boolean")
        val = node.get("value", "")
        if type(val) is not str or len(val) > 512 or has_control_chars(val):
            raise ValueError(f"{path}.value: must be printable string <= 512 chars")
        out_in["value"] = val
        for bound_key in ("min", "max", "step"):
            if node.get(bound_key) is not None:
                bound_val = node[bound_key]
                if type(bound_val) not in (int, float) or not math.isfinite(bound_val):
                    raise ValueError(f"{path}.{bound_key}: must be a finite number")
                out_in[bound_key] = float(bound_val)
        if node.get("label") is not None:
            out_in["label"] = validate_canonical_text(
                node["label"], max_length=64, label=f"{path}.label"
            )
        if node.get("placeholder") is not None:
            out_in["placeholder"] = validate_canonical_text(
                node["placeholder"], max_length=96, label=f"{path}.placeholder"
            )
        return out_in

    if node_type == "select":
        extra = set(node) - {
            "type",
            "label",
            "value",
            "options",
            "event_id",
            "disabled",
        }
        if extra:
            raise ValueError(f"{path}: unexpected keys {sorted(extra)}")
        raw_opts = node.get("options")
        if not isinstance(raw_opts, list) or len(raw_opts) > 128:
            raise ValueError(f"{path}.options: must be a list of <= 128 options")
        options: list[dict[str, str]] = []
        for idx, opt in enumerate(raw_opts):
            o_path = f"{path}.options[{idx}]"
            if not isinstance(opt, Mapping) or set(opt) != {"value", "label"}:
                raise ValueError(f"{o_path}: must have exact keys value and label")
            o_val = opt["value"]
            if type(o_val) is not str or len(o_val) > 128 or has_control_chars(o_val):
                raise ValueError(f"{o_path}.value: invalid string")
            o_label = validate_canonical_text(
                opt["label"], max_length=80, label=f"{o_path}.label"
            )
            options.append({"value": o_val, "label": o_label})
        val = node.get("value", "")
        if type(val) is not str or len(val) > 128 or has_control_chars(val):
            raise ValueError(f"{path}.value: invalid string")
        disabled = node.get("disabled", False)
        if type(disabled) is not bool:
            raise ValueError(f"{path}.disabled: must be boolean")
        out_sel: dict[str, Any] = {
            "type": "select",
            "value": val,
            "options": options,
            "event_id": _validate_event_id(node.get("event_id"), f"{path}.event_id"),
            "disabled": disabled,
        }
        if node.get("label") is not None:
            out_sel["label"] = validate_canonical_text(
                node["label"], max_length=64, label=f"{path}.label"
            )
        return out_sel

    if node_type == "checkbox":
        extra = set(node) - {"type", "label", "checked", "event_id", "disabled"}
        if extra:
            raise ValueError(f"{path}: unexpected keys {sorted(extra)}")
        checked = node.get("checked")
        disabled = node.get("disabled", False)
        if type(checked) is not bool or type(disabled) is not bool:
            raise ValueError(f"{path}: checked and disabled must be booleans")
        return {
            "type": "checkbox",
            "label": validate_canonical_text(
                node.get("label"), max_length=80, label=f"{path}.label"
            ),
            "checked": checked,
            "event_id": _validate_event_id(node.get("event_id"), f"{path}.event_id"),
            "disabled": disabled,
        }

    if node_type == "button":
        extra = set(node) - {"type", "label", "style", "event_id", "disabled"}
        if extra:
            raise ValueError(f"{path}: unexpected keys {sorted(extra)}")
        style = node.get("style", "default")
        disabled = node.get("disabled", False)
        if style not in _BUTTON_STYLES:
            raise ValueError(f"{path}.style: unsupported button style")
        if type(disabled) is not bool:
            raise ValueError(f"{path}.disabled: must be boolean")
        return {
            "type": "button",
            "label": validate_canonical_text(
                node.get("label"), max_length=64, label=f"{path}.label"
            ),
            "style": style,
            "event_id": _validate_event_id(node.get("event_id"), f"{path}.event_id"),
            "disabled": disabled,
        }

    if node_type == "list":
        extra = set(node) - {"type", "items", "empty_text"}
        if extra:
            raise ValueError(f"{path}: unexpected keys {sorted(extra)}")
        raw_items = node.get("items")
        if not isinstance(raw_items, list) or len(raw_items) > 200:
            raise ValueError(f"{path}.items: must be a list of <= 200 items")
        items: list[dict[str, Any]] = []
        for idx, item in enumerate(raw_items):
            i_path = f"{path}.items[{idx}]"
            if not isinstance(item, Mapping):
                raise ValueError(f"{i_path}: must be an object")
            i_extra = set(item) - {
                "id",
                "title",
                "subtitle",
                "badge",
                "selected",
                "tone",
                "event_id",
            }
            if i_extra:
                raise ValueError(f"{i_path}: unexpected keys {sorted(i_extra)}")
            out_item: dict[str, Any] = {
                "id": validate_canonical_text(
                    item.get("id"), max_length=128, label=f"{i_path}.id"
                ),
                "title": validate_canonical_text(
                    item.get("title"), max_length=128, label=f"{i_path}.title"
                ),
                "selected": item.get("selected", False),
                "tone": item.get("tone", "neutral"),
            }
            if type(out_item["selected"]) is not bool:
                raise ValueError(f"{i_path}.selected: must be boolean")
            if out_item["tone"] not in _TONES:
                raise ValueError(f"{i_path}.tone: unsupported tone")
            if item.get("subtitle") is not None:
                out_item["subtitle"] = validate_canonical_text(
                    item["subtitle"], max_length=160, label=f"{i_path}.subtitle"
                )
            if item.get("badge") is not None:
                out_item["badge"] = validate_canonical_text(
                    item["badge"], max_length=48, label=f"{i_path}.badge"
                )
            if item.get("event_id") is not None:
                out_item["event_id"] = _validate_event_id(
                    item["event_id"], f"{i_path}.event_id"
                )
            items.append(out_item)
        out_list: dict[str, Any] = {"type": "list", "items": items}
        if node.get("empty_text") is not None:
            out_list["empty_text"] = validate_canonical_text(
                node["empty_text"], max_length=160, label=f"{path}.empty_text"
            )
        return out_list

    if node_type == "table":
        extra = set(node) - {"type", "columns", "rows", "empty_text"}
        if extra:
            raise ValueError(f"{path}: unexpected keys {sorted(extra)}")
        raw_cols = node.get("columns")
        if not isinstance(raw_cols, list) or not (1 <= len(raw_cols) <= 12):
            raise ValueError(f"{path}.columns: must contain 1..12 columns")
        col_keys: set[str] = set()
        cols: list[dict[str, Any]] = []
        for idx, col in enumerate(raw_cols):
            c_path = f"{path}.columns[{idx}]"
            if not isinstance(col, Mapping):
                raise ValueError(f"{c_path}: must be an object")
            c_extra = set(col) - {"key", "label", "align", "mono"}
            if c_extra:
                raise ValueError(f"{c_path}: unexpected keys {sorted(c_extra)}")
            c_key = validate_canonical_text(
                col.get("key"), max_length=64, label=f"{c_path}.key"
            )
            if c_key in col_keys:
                raise ValueError(f"{c_path}.key: duplicate column key")
            col_keys.add(c_key)
            c_label = validate_canonical_text(
                col.get("label"), max_length=64, label=f"{c_path}.label"
            )
            align = col.get("align", "left")
            if align not in ("left", "right", "center"):
                raise ValueError(f"{c_path}.align: invalid align")
            mono = col.get("mono", False)
            if type(mono) is not bool:
                raise ValueError(f"{c_path}.mono: must be boolean")
            cols.append({"key": c_key, "label": c_label, "align": align, "mono": mono})
        raw_rows = node.get("rows", [])
        if not isinstance(raw_rows, list) or len(raw_rows) > 200:
            raise ValueError(f"{path}.rows: must contain 0..200 rows")
        rows: list[dict[str, Any]] = []
        for idx, row in enumerate(raw_rows):
            r_path = f"{path}.rows[{idx}]"
            if not isinstance(row, Mapping):
                raise ValueError(f"{r_path}: must be an object")
            r_extra = set(row) - {"id", "cells", "selected", "event_id", "cell_events"}
            if r_extra:
                raise ValueError(f"{r_path}: unexpected keys {sorted(r_extra)}")
            r_id = validate_canonical_text(
                row.get("id"), max_length=128, label=f"{r_path}.id"
            )
            raw_cells = row.get("cells")
            if not isinstance(raw_cells, Mapping):
                raise ValueError(f"{r_path}.cells: must be an object")
            cells: dict[str, Any] = {}
            for ck, cv in raw_cells.items():
                if ck not in col_keys:
                    raise ValueError(f"{r_path}.cells.{ck}: undeclared column")
                if cv is None or type(cv) is bool or type(cv) is int:
                    cells[ck] = cv
                elif type(cv) is float and math.isfinite(cv):
                    cells[ck] = cv
                elif type(cv) is str and len(cv) <= 256 and not has_control_chars(cv):
                    cells[ck] = cv
                else:
                    raise ValueError(f"{r_path}.cells.{ck}: invalid cell value")
            out_row: dict[str, Any] = {
                "id": r_id,
                "cells": cells,
                "selected": row.get("selected", False),
            }
            if type(out_row["selected"]) is not bool:
                raise ValueError(f"{r_path}.selected: must be boolean")
            if row.get("event_id") is not None:
                out_row["event_id"] = _validate_event_id(
                    row["event_id"], f"{r_path}.event_id"
                )
            if row.get("cell_events") is not None:
                raw_ce = row["cell_events"]
                if not isinstance(raw_ce, Mapping):
                    raise ValueError(f"{r_path}.cell_events: must be an object")
                ce: dict[str, str] = {}
                for ck, ev in raw_ce.items():
                    if ck not in col_keys:
                        raise ValueError(
                            f"{r_path}.cell_events.{ck}: undeclared column"
                        )
                    ce[ck] = _validate_event_id(ev, f"{r_path}.cell_events.{ck}")
                out_row["cell_events"] = ce
            rows.append(out_row)
        out_table: dict[str, Any] = {"type": "table", "columns": cols, "rows": rows}
        if node.get("empty_text") is not None:
            out_table["empty_text"] = validate_canonical_text(
                node["empty_text"], max_length=160, label=f"{path}.empty_text"
            )
        return out_table

    if node_type == "divider":
        extra = set(node) - {"type"}
        if extra:
            raise ValueError(f"{path}: unexpected keys {sorted(extra)}")
        return {"type": "divider"}

    if node_type == "empty":
        extra = set(node) - {"type", "title", "description"}
        if extra:
            raise ValueError(f"{path}: unexpected keys {sorted(extra)}")
        out_empty: dict[str, Any] = {
            "type": "empty",
            "title": validate_canonical_text(
                node.get("title"), max_length=80, label=f"{path}.title"
            ),
        }
        if node.get("description") is not None:
            out_empty["description"] = validate_canonical_text(
                node["description"], max_length=240, label=f"{path}.description"
            )
        return out_empty

    if node_type == "alert":
        extra = set(node) - {"type", "tone", "title", "message"}
        if extra:
            raise ValueError(f"{path}: unexpected keys {sorted(extra)}")
        tone = node.get("tone", "info")
        if tone not in _ALERT_TONES:
            raise ValueError(f"{path}.tone: unsupported alert tone")
        out_alert: dict[str, Any] = {
            "type": "alert",
            "tone": tone,
            "title": validate_canonical_text(
                node.get("title"), max_length=80, label=f"{path}.title"
            ),
        }
        if node.get("message") is not None:
            out_alert["message"] = validate_canonical_text(
                node["message"],
                max_length=240,
                label=f"{path}.message",
                allow_multiline=True,
            )
        return out_alert

    raise ValueError(f"{path}.type: unsupported sandbox node type {node_type!r}")


def validate_sandbox_ui_tree(payload: Any) -> dict[str, Any]:
    """Validate a yoao-sandbox-ui/v1 render payload emitted by a sandboxed worker."""
    if not isinstance(payload, Mapping):
        raise ValueError("sandbox UI payload must be an object")
    extra = set(payload) - {"protocol", "root", "host_actions", "heatmap_display"}
    if extra:
        raise ValueError(f"sandbox UI payload has unexpected keys: {sorted(extra)}")
    if payload.get("protocol") != PLUGIN_UI_SANDBOX_UI_PROTOCOL:
        raise ValueError(
            f"sandbox UI protocol must be {PLUGIN_UI_SANDBOX_UI_PROTOCOL!r}"
        )
    root = _validate_sandbox_node(
        payload.get("root"), depth=1, counter=[0], path="root"
    )
    raw_actions = payload.get("host_actions", [])
    if (
        not isinstance(raw_actions, list)
        or len(raw_actions) > PLUGIN_UI_SANDBOX_MAX_HOST_ACTIONS
    ):
        raise ValueError(
            f"host_actions must be a list of <= {PLUGIN_UI_SANDBOX_MAX_HOST_ACTIONS} items"
        )
    host_actions: list[dict[str, Any]] = []
    seen_ids: set[str] = set()
    for idx, act in enumerate(raw_actions):
        a_path = f"host_actions[{idx}]"
        if not isinstance(act, Mapping):
            raise ValueError(f"{a_path}: must be an object")
        act_kind = act.get("kind")
        if act_kind == "analyze_image":
            a_extra = set(act) - {
                "id",
                "label",
                "kind",
                "model_id",
                "target",
                "params",
                "style",
                "disabled",
            }
            if a_extra:
                raise ValueError(f"{a_path}: unexpected keys {sorted(a_extra)}")
        else:
            a_extra = set(act) - {"id", "label", "action_ref", "style", "disabled"}
            if a_extra:
                raise ValueError(f"{a_path}: unexpected keys {sorted(a_extra)}")
        aid = validate_canonical_text(
            act.get("id"), max_length=64, label=f"{a_path}.id"
        )
        if aid in seen_ids:
            raise ValueError(f"{a_path}.id: duplicate host action id")
        seen_ids.add(aid)
        label = validate_canonical_text(
            act.get("label"), max_length=64, label=f"{a_path}.label"
        )
        style = act.get("style", "default")
        if style not in _BUTTON_STYLES:
            raise ValueError(f"{a_path}.style: unsupported style")
        disabled = act.get("disabled", False)
        if type(disabled) is not bool:
            raise ValueError(f"{a_path}.disabled: must be boolean")
        if act_kind == "analyze_image":
            model_id = validate_canonical_text(
                act.get("model_id"), max_length=128, label=f"{a_path}.model_id"
            )
            raw_target = act.get("target", {})
            if not isinstance(raw_target, Mapping) or len(raw_target) > 8:
                raise ValueError(f"{a_path}.target: must be an object with <= 8 keys")
            target_out: dict[str, str] = {}
            for tk, tv in raw_target.items():
                ck = validate_plugin_ui_identifier(tk, label=f"{a_path}.target key")
                cv = validate_canonical_text(
                    tv, max_length=128, label=f"{a_path}.target.{ck}"
                )
                target_out[ck] = cv
            raw_params = act.get("params", {})
            if not isinstance(raw_params, Mapping):
                raise ValueError(f"{a_path}.params: must be an object")
            host_actions.append(
                {
                    "id": aid,
                    "label": label,
                    "kind": "analyze_image",
                    "model_id": model_id,
                    "target": target_out,
                    "params": dict(raw_params),
                    "style": style,
                    "disabled": disabled,
                }
            )
        else:
            action_ref = _validate_action_ref(
                act.get("action_ref"), f"{a_path}.action_ref"
            )
            host_actions.append(
                {
                    "id": aid,
                    "label": label,
                    "action_ref": action_ref,
                    "style": style,
                    "disabled": disabled,
                }
            )
    out: dict[str, Any] = {
        "protocol": PLUGIN_UI_SANDBOX_UI_PROTOCOL,
        "root": root,
        "host_actions": host_actions,
    }
    if "heatmap_display" in payload and payload["heatmap_display"] is None:
        out["heatmap_display"] = None
    elif "heatmap_display" in payload:
        raw_hd = payload["heatmap_display"]
        if not isinstance(raw_hd, Mapping):
            raise ValueError("heatmap_display must be an object or null")
        hd_extra = set(raw_hd) - {"result_ref", "visible", "colormap", "opacity"}
        if hd_extra:
            raise ValueError(f"heatmap_display has unexpected keys: {sorted(hd_extra)}")
        result_ref = _validate_action_ref(
            raw_hd.get("result_ref"), "heatmap_display.result_ref"
        )
        visible = raw_hd.get("visible")
        if type(visible) is not bool:
            raise ValueError("heatmap_display.visible must be boolean")
        colormap = raw_hd.get("colormap", "inferno")
        if colormap not in _HEATMAP_COLORMAP_SET:
            raise ValueError("heatmap_display.colormap is not supported")
        opacity = raw_hd.get("opacity", 0.55)
        if (
            type(opacity) not in (int, float)
            or not math.isfinite(opacity)
            or not (0.0 <= float(opacity) <= 1.0)
        ):
            raise ValueError(
                "heatmap_display.opacity must be a finite number in [0, 1]"
            )
        out["heatmap_display"] = {
            "result_ref": result_ref,
            "visible": visible,
            "colormap": colormap,
            "opacity": float(opacity),
        }
    encoded = json.dumps(
        out,
        sort_keys=True,
        separators=(",", ":"),
        ensure_ascii=False,
        allow_nan=False,
    ).encode("utf-8")
    if len(encoded) > PLUGIN_UI_SANDBOX_TREE_MAX_BYTES:
        raise ValueError(
            f"sandbox UI payload exceeds {PLUGIN_UI_SANDBOX_TREE_MAX_BYTES} bytes"
        )
    return out


__all__ = [
    "PLUGIN_UI_SANDBOX_ALLOWED_ACTIONS",
    "PLUGIN_UI_SANDBOX_BASE_CAPABILITIES",
    "PLUGIN_UI_SANDBOX_BRIDGE_MAJOR",
    "PLUGIN_UI_SANDBOX_BRIDGE_MINOR",
    "PLUGIN_UI_SANDBOX_BRIDGE_VERSION",
    "PLUGIN_UI_SANDBOX_DATA_SOURCES",
    "PLUGIN_UI_SANDBOX_ENTRY_FILENAME",
    "PLUGIN_UI_SANDBOX_IMAGE_ANALYSIS_CAPABILITIES",
    "PLUGIN_UI_SANDBOX_MAX_HOST_ACTIONS",
    "PLUGIN_UI_SANDBOX_MAX_SCRIPT_BYTES",
    "PLUGIN_UI_SANDBOX_MAX_SUMMARY_ATTRIBUTES",
    "PLUGIN_UI_SANDBOX_MEDIA_TYPES",
    "PLUGIN_UI_SANDBOX_NODE_TYPES",
    "PLUGIN_UI_SANDBOX_SUMMARY_FIELD_NAMES",
    "PLUGIN_UI_SANDBOX_SUPPORTED_CAPABILITIES",
    "PLUGIN_UI_SANDBOX_TARGETS",
    "PLUGIN_UI_SANDBOX_TREE_MAX_BYTES",
    "PLUGIN_UI_SANDBOX_TREE_MAX_DEPTH",
    "PLUGIN_UI_SANDBOX_TREE_MAX_NODES",
    "PLUGIN_UI_SANDBOX_UI_PROTOCOL",
    "PluginUiSandboxSpecV1",
    "PluginUiSummaryFieldsV1",
    "SandboxAllowedAction",
    "SandboxDataSource",
    "SandboxMediaType",
    "SandboxSummaryFieldName",
    "SandboxTargetPlatform",
    "is_bridge_version_compatible",
    "parse_bridge_version",
    "validate_sandbox_entry_path",
    "validate_sandbox_ui_tree",
]
