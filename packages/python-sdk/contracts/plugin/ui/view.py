"""Strict read-only declarative view model and recursive validation for yoao-ui-view/v1."""

from __future__ import annotations

from collections.abc import Mapping, Sequence
import json
from typing import Any

from pydantic import (
    BaseModel,
    ConfigDict,
    Field,
    StrictStr,
    field_validator,
    model_validator,
)

from ..manifest import (
    finite_json_float,
    no_duplicate_json_keys,
    reject_json_constant,
)
from .actions import PluginUiActionV1, UiActionInvokeRpcV1
from .nodes import (
    PluginUiNodeV1,
    UiActionBarNodeV1,
    UiFormNodeV1,
    UiSectionNodeV1,
    UiTableNodeV1,
)
from .rpc import (
    PLUGIN_UI_MAX_PAYLOAD_BYTES,
    PLUGIN_UI_VIEW_MAX_DEPTH,
    PLUGIN_UI_VIEW_MAX_NODES,
    PLUGIN_UI_VIEW_PROTOCOL,
    PluginUiViewProtocol,
    validate_canonical_text,
    validate_rpc_input_against_schema,
)


def _walk_view_nodes(
    nodes: Sequence[PluginUiNodeV1],
    *,
    depth: int,
    counter: list[int],
) -> None:
    if depth > PLUGIN_UI_VIEW_MAX_DEPTH:
        raise ValueError(
            f"yoao-ui-view/v1 exceeds maximum nesting depth of {PLUGIN_UI_VIEW_MAX_DEPTH}"
        )
    for node in nodes:
        counter[0] += 1
        if counter[0] > PLUGIN_UI_VIEW_MAX_NODES:
            raise ValueError(
                f"yoao-ui-view/v1 exceeds maximum node count of {PLUGIN_UI_VIEW_MAX_NODES}"
            )
        if isinstance(node, UiSectionNodeV1):
            _walk_view_nodes(node.children, depth=depth + 1, counter=counter)


class PluginUiViewV1(BaseModel):
    """Strict read-only declarative view returned by plugin UI RPCs."""

    model_config = ConfigDict(extra="forbid", frozen=True, strict=True)

    protocol: PluginUiViewProtocol = PLUGIN_UI_VIEW_PROTOCOL
    title: StrictStr | None = None
    summary: StrictStr | None = None
    nodes: list[PluginUiNodeV1] = Field(
        min_length=1, max_length=PLUGIN_UI_VIEW_MAX_NODES
    )

    @field_validator("title")
    @classmethod
    def _validate_title(cls, value: str | None) -> str | None:
        if value is None:
            return None
        return validate_canonical_text(value, max_length=64, label="view.title")

    @field_validator("summary")
    @classmethod
    def _validate_summary(cls, value: str | None) -> str | None:
        if value is None:
            return None
        return validate_canonical_text(value, max_length=240, label="view.summary")

    @model_validator(mode="after")
    def _validate_tree_bounds(self) -> PluginUiViewV1:
        _walk_view_nodes(self.nodes, depth=1, counter=[0])
        return self


def _validate_action_reference(
    action: PluginUiActionV1,
    *,
    allowed_methods: set[str],
    method_schemas: Mapping[str, Mapping[str, Any]] | None,
    path: str,
) -> None:
    if isinstance(action, UiActionInvokeRpcV1):
        if action.method not in allowed_methods:
            raise ValueError(
                f"{path}.method {action.method!r} is not declared on this panel"
            )
        if method_schemas and action.method in method_schemas:
            validate_rpc_input_against_schema(
                action.input,
                method_schemas[action.method],
                label=f"{path}.input",
            )


def _validate_node_references(
    nodes: Sequence[PluginUiNodeV1],
    *,
    allowed_methods: set[str],
    method_schemas: Mapping[str, Mapping[str, Any]] | None,
    prefix: str,
) -> None:
    for idx, node in enumerate(nodes):
        node_path = f"{prefix}[{idx}]"
        if isinstance(node, UiSectionNodeV1):
            _validate_node_references(
                node.children,
                allowed_methods=allowed_methods,
                method_schemas=method_schemas,
                prefix=f"{node_path}.children",
            )
        elif isinstance(node, UiActionBarNodeV1):
            for a_idx, action in enumerate(node.actions):
                _validate_action_reference(
                    action,
                    allowed_methods=allowed_methods,
                    method_schemas=method_schemas,
                    path=f"{node_path}.actions[{a_idx}]",
                )
        elif isinstance(node, UiTableNodeV1):
            for r_idx, row in enumerate(node.rows):
                if row.action is not None:
                    _validate_action_reference(
                        row.action,
                        allowed_methods=allowed_methods,
                        method_schemas=method_schemas,
                        path=f"{node_path}.rows[{r_idx}].action",
                    )
        elif isinstance(node, UiFormNodeV1):
            if node.method not in allowed_methods:
                raise ValueError(
                    f"{node_path}.method {node.method!r} is not declared on this panel"
                )


def validate_ui_view_against_panel(
    view: PluginUiViewV1 | Mapping[str, Any],
    *,
    allowed_methods: Sequence[str],
    method_schemas: Mapping[str, Mapping[str, Any]] | None = None,
) -> PluginUiViewV1:
    """Validate a yoao-ui-view/v1 payload and recursively verify all method references."""
    parsed = (
        view
        if isinstance(view, PluginUiViewV1)
        else PluginUiViewV1.model_validate(view)
    )
    allowed_set = set(allowed_methods)
    _validate_node_references(
        parsed.nodes,
        allowed_methods=allowed_set,
        method_schemas=method_schemas,
        prefix="nodes",
    )
    return parsed


def parse_plugin_ui_view_bytes(
    raw: bytes,
    *,
    allowed_methods: Sequence[str],
    method_schemas: Mapping[str, Mapping[str, Any]] | None = None,
    max_bytes: int = PLUGIN_UI_MAX_PAYLOAD_BYTES,
) -> PluginUiViewV1:
    """Strictly parse and validate a bounded UTF-8 JSON yoao-ui-view/v1 payload."""
    if len(raw) > max_bytes:
        raise ValueError(f"plugin UI view exceeds maximum size of {max_bytes} bytes")
    try:
        text = raw.decode("utf-8")
    except UnicodeDecodeError as exc:
        raise ValueError("plugin UI view must be valid UTF-8") from exc
    try:
        parsed_json = json.loads(
            text,
            object_pairs_hook=no_duplicate_json_keys,
            parse_float=finite_json_float,
            parse_constant=reject_json_constant,
        )
    except (ValueError, RecursionError) as exc:
        raise ValueError(f"invalid plugin UI view JSON: {exc}") from exc
    if not isinstance(parsed_json, dict):
        raise ValueError("plugin UI view must be a JSON object")
    return validate_ui_view_against_panel(
        parsed_json,
        allowed_methods=allowed_methods,
        method_schemas=method_schemas,
    )


__all__ = [
    "PluginUiViewV1",
    "parse_plugin_ui_view_bytes",
    "validate_ui_view_against_panel",
]
