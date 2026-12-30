"""Plugin UI manifest models: panels and read-only RPC method declarations."""

from __future__ import annotations

from typing import Any

from pydantic import (
    BaseModel,
    ConfigDict,
    Field,
    StrictBool,
    StrictInt,
    StrictStr,
    field_validator,
    model_validator,
)

from .rpc import (
    PLUGIN_UI_IDENTIFIER_PATTERN,
    PLUGIN_UI_MAX_PANEL_TITLE_LEN,
    PLUGIN_UI_MAX_PANELS,
    PLUGIN_UI_MAX_RPC_METHODS,
    PLUGIN_UI_MAX_TIMEOUT_MS,
    PLUGIN_UI_PROPOSAL_PROTOCOL,
    PLUGIN_UI_VIEW_PROTOCOL,
    PluginUiContext,
    PluginUiProposalProtocol,
    PluginUiRenderer,
    PluginUiRpcOutputKind,
    PluginUiSlot,
    PluginUiViewProtocol,
    validate_bounded_input_schema,
    validate_canonical_text,
    validate_plugin_ui_identifier,
)


class PluginUiRpcMethodV1(BaseModel):
    """Frozen declaration of one plugin UI RPC method (read-only view or write proposal)."""

    model_config = ConfigDict(extra="forbid", frozen=True, strict=True)

    name: StrictStr = Field(
        min_length=1, max_length=64, pattern=PLUGIN_UI_IDENTIFIER_PATTERN
    )
    description: StrictStr | None = None
    read_only: StrictBool
    output_kind: PluginUiRpcOutputKind = "ui_view"
    view_protocol: PluginUiViewProtocol = PLUGIN_UI_VIEW_PROTOCOL
    proposal_protocol: PluginUiProposalProtocol | None = None
    timeout_ms: StrictInt = Field(default=5000, gt=0, le=PLUGIN_UI_MAX_TIMEOUT_MS)
    input_schema: dict[str, Any] = Field(
        default_factory=lambda: {
            "type": "object",
            "properties": {},
            "additionalProperties": False,
        }
    )

    @field_validator("name")
    @classmethod
    def _validate_name(cls, value: str) -> str:
        return validate_plugin_ui_identifier(value, label="rpc_methods[].name")

    @field_validator("description")
    @classmethod
    def _validate_description(cls, value: str | None) -> str | None:
        if value is None:
            return None
        return validate_canonical_text(
            value, max_length=160, label="rpc_methods[].description"
        )

    @field_validator("input_schema")
    @classmethod
    def _validate_input_schema(cls, value: dict[str, Any]) -> dict[str, Any]:
        return validate_bounded_input_schema(value, label="rpc_methods[].input_schema")

    @model_validator(mode="after")
    def _validate_intent_and_output_kind(self) -> PluginUiRpcMethodV1:
        if self.read_only is True:
            if self.output_kind != "ui_view":
                raise ValueError(
                    "read_only=true RPC methods must use output_kind='ui_view'"
                )
            if self.proposal_protocol is not None:
                raise ValueError(
                    "read_only=true RPC methods must not declare proposal_protocol"
                )
        else:
            if self.output_kind != "proposal_bundle":
                raise ValueError(
                    "read_only=false RPC methods must use output_kind='proposal_bundle'"
                )
            if (
                self.proposal_protocol is not None
                and self.proposal_protocol != PLUGIN_UI_PROPOSAL_PROTOCOL
            ):
                raise ValueError(
                    f"unsupported proposal_protocol {self.proposal_protocol!r}"
                )
        return self


class PluginUiPanelV1(BaseModel):
    """Frozen declaration of one workbench inspector panel."""

    model_config = ConfigDict(extra="forbid", frozen=True, strict=True)

    id: StrictStr = Field(
        min_length=1, max_length=64, pattern=PLUGIN_UI_IDENTIFIER_PATTERN
    )
    title: StrictStr = Field(min_length=1, max_length=PLUGIN_UI_MAX_PANEL_TITLE_LEN)
    description: StrictStr | None = None
    slot: PluginUiSlot = "workbench.inspector"
    renderer: PluginUiRenderer = "declarative"
    view_protocol: PluginUiViewProtocol = PLUGIN_UI_VIEW_PROTOCOL
    contexts: list[PluginUiContext] = Field(min_length=1, max_length=4)
    methods: list[StrictStr] = Field(min_length=1, max_length=PLUGIN_UI_MAX_RPC_METHODS)
    proposal_methods: list[StrictStr] = Field(
        default_factory=list, max_length=PLUGIN_UI_MAX_RPC_METHODS
    )
    initial_method: StrictStr = Field(
        min_length=1, max_length=64, pattern=PLUGIN_UI_IDENTIFIER_PATTERN
    )

    @field_validator("id")
    @classmethod
    def _validate_id(cls, value: str) -> str:
        return validate_plugin_ui_identifier(value, label="panels[].id")

    @field_validator("title")
    @classmethod
    def _validate_title(cls, value: str) -> str:
        return validate_canonical_text(
            value, max_length=PLUGIN_UI_MAX_PANEL_TITLE_LEN, label="panels[].title"
        )

    @field_validator("description")
    @classmethod
    def _validate_description(cls, value: str | None) -> str | None:
        if value is None:
            return None
        return validate_canonical_text(
            value, max_length=160, label="panels[].description"
        )

    @field_validator("contexts")
    @classmethod
    def _validate_contexts(cls, value: list[PluginUiContext]) -> list[PluginUiContext]:
        if len(value) != len(set(value)):
            raise ValueError("panels[].contexts must not contain duplicates")
        return value

    @field_validator("methods")
    @classmethod
    def _validate_methods(cls, value: list[str]) -> list[str]:
        validated = [
            validate_plugin_ui_identifier(item, label="panels[].methods[]")
            for item in value
        ]
        if len(validated) != len(set(validated)):
            raise ValueError("panels[].methods must not contain duplicates")
        return validated

    @field_validator("proposal_methods")
    @classmethod
    def _validate_proposal_methods(cls, value: list[str]) -> list[str]:
        validated = [
            validate_plugin_ui_identifier(item, label="panels[].proposal_methods[]")
            for item in value
        ]
        if len(validated) != len(set(validated)):
            raise ValueError("panels[].proposal_methods must not contain duplicates")
        return validated

    @field_validator("initial_method")
    @classmethod
    def _validate_initial_method(cls, value: str) -> str:
        return validate_plugin_ui_identifier(value, label="panels[].initial_method")

    @model_validator(mode="after")
    def _validate_initial_membership(self) -> PluginUiPanelV1:
        if self.initial_method not in self.methods:
            raise ValueError(
                f"panels[].initial_method {self.initial_method!r} must be listed in panels[].methods"
            )
        overlap = set(self.methods) & set(self.proposal_methods)
        if overlap:
            raise ValueError(
                f"panels[].proposal_methods must not overlap with panels[].methods: {sorted(overlap)}"
            )
        return self


class PluginUiManifestV1(BaseModel):
    """Optional UI declaration on yoao-extension-manifest/v1."""

    model_config = ConfigDict(extra="forbid", frozen=True, strict=True)

    panels: list[PluginUiPanelV1] = Field(min_length=1, max_length=PLUGIN_UI_MAX_PANELS)
    rpc_methods: list[PluginUiRpcMethodV1] = Field(
        min_length=1, max_length=PLUGIN_UI_MAX_RPC_METHODS
    )

    @model_validator(mode="after")
    def _validate_cross_references(self) -> PluginUiManifestV1:
        if len({panel.id for panel in self.panels}) != len(self.panels):
            raise ValueError("ui.panels ids must be unique")
        method_map: dict[str, PluginUiRpcMethodV1] = {}
        for method in self.rpc_methods:
            if method.name in method_map:
                raise ValueError(f"duplicate ui.rpc_methods name: {method.name!r}")
            method_map[method.name] = method
        for panel in self.panels:
            for method_name in panel.methods:
                method = method_map.get(method_name)
                if method is None:
                    raise ValueError(
                        f"ui.panels[{panel.id!r}] references undeclared RPC method {method_name!r}"
                    )
                if method.read_only is not True or method.output_kind != "ui_view":
                    raise ValueError(
                        f"ui.panels[{panel.id!r}] method {method_name!r} must be read_only ui_view"
                    )
                if method.view_protocol != panel.view_protocol:
                    raise ValueError(
                        f"ui.panels[{panel.id!r}] view_protocol does not match method {method_name!r}"
                    )
            for method_name in panel.proposal_methods:
                method = method_map.get(method_name)
                if method is None:
                    raise ValueError(
                        f"ui.panels[{panel.id!r}] references undeclared proposal method {method_name!r}"
                    )
                if (
                    method.read_only is not False
                    or method.output_kind != "proposal_bundle"
                ):
                    raise ValueError(
                        f"ui.panels[{panel.id!r}] proposal method {method_name!r} must be read_only=false proposal_bundle"
                    )
        return self


__all__ = [
    "PluginUiManifestV1",
    "PluginUiPanelV1",
    "PluginUiRpcMethodV1",
]
