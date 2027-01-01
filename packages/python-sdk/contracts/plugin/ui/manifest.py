"""Plugin UI manifest models: declarative and sandboxed webview panels and RPC declarations."""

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

from .image_analysis import (
    PLUGIN_UI_IMAGE_ANALYSIS_MAX_TIMEOUT_MS,
    PLUGIN_UI_IMAGE_ANALYSIS_PROTOCOL,
    PluginUiImageAnalysisProtocol,
    PluginUiImageAnalysisSpecV1,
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
from .sandbox import (
    PLUGIN_UI_SANDBOX_IMAGE_ANALYSIS_CAPABILITIES,
    PluginUiSandboxSpecV1,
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
    view_protocol: PluginUiViewProtocol | None = PLUGIN_UI_VIEW_PROTOCOL
    proposal_protocol: PluginUiProposalProtocol | None = None
    analysis_protocol: PluginUiImageAnalysisProtocol | None = None
    timeout_ms: StrictInt = Field(
        default=5000, gt=0, le=PLUGIN_UI_IMAGE_ANALYSIS_MAX_TIMEOUT_MS
    )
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
            if self.output_kind == "ui_view":
                if self.timeout_ms > PLUGIN_UI_MAX_TIMEOUT_MS:
                    raise ValueError(
                        f"ui_view RPC timeout_ms must be <= {PLUGIN_UI_MAX_TIMEOUT_MS}"
                    )
                if self.view_protocol != PLUGIN_UI_VIEW_PROTOCOL:
                    raise ValueError(
                        f"ui_view RPC methods require view_protocol={PLUGIN_UI_VIEW_PROTOCOL!r}"
                    )
                if self.proposal_protocol is not None:
                    raise ValueError(
                        "read_only=true RPC methods must not declare proposal_protocol"
                    )
                if self.analysis_protocol is not None:
                    raise ValueError(
                        "ui_view RPC methods must not declare analysis_protocol"
                    )
            elif self.output_kind == "image_analysis_heatmap":
                if self.proposal_protocol is not None:
                    raise ValueError(
                        "image_analysis_heatmap RPC methods must not declare proposal_protocol"
                    )
                if self.analysis_protocol is None:
                    object.__setattr__(
                        self, "analysis_protocol", PLUGIN_UI_IMAGE_ANALYSIS_PROTOCOL
                    )
                elif self.analysis_protocol != PLUGIN_UI_IMAGE_ANALYSIS_PROTOCOL:
                    raise ValueError(
                        f"unsupported analysis_protocol {self.analysis_protocol!r}"
                    )
                if self.view_protocol == PLUGIN_UI_VIEW_PROTOCOL:
                    object.__setattr__(self, "view_protocol", None)
                elif self.view_protocol is not None:
                    raise ValueError(
                        "image_analysis_heatmap RPC methods must not declare view_protocol"
                    )
            else:
                raise ValueError(
                    "read_only=true RPC methods must use output_kind='ui_view' or 'image_analysis_heatmap'"
                )
        else:
            if self.timeout_ms > PLUGIN_UI_MAX_TIMEOUT_MS:
                raise ValueError(
                    f"proposal_bundle RPC timeout_ms must be <= {PLUGIN_UI_MAX_TIMEOUT_MS}"
                )
            if self.output_kind != "proposal_bundle":
                raise ValueError(
                    "read_only=false RPC methods must use output_kind='proposal_bundle'"
                )
            if self.analysis_protocol is not None:
                raise ValueError(
                    "proposal_bundle RPC methods must not declare analysis_protocol"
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
    """Frozen declaration of one workbench inspector panel (declarative or sandboxed webview)."""

    model_config = ConfigDict(extra="forbid", frozen=True, strict=True)

    id: StrictStr = Field(
        min_length=1, max_length=64, pattern=PLUGIN_UI_IDENTIFIER_PATTERN
    )
    title: StrictStr = Field(min_length=1, max_length=PLUGIN_UI_MAX_PANEL_TITLE_LEN)
    description: StrictStr | None = None
    slot: PluginUiSlot = "workbench.inspector"
    renderer: PluginUiRenderer = "declarative"
    view_protocol: PluginUiViewProtocol | None = None
    contexts: list[PluginUiContext] = Field(min_length=1, max_length=4)
    methods: list[StrictStr] = Field(
        default_factory=list, max_length=PLUGIN_UI_MAX_RPC_METHODS
    )
    proposal_methods: list[StrictStr] = Field(
        default_factory=list, max_length=PLUGIN_UI_MAX_RPC_METHODS
    )
    initial_method: StrictStr | None = None
    sandbox: PluginUiSandboxSpecV1 | None = None
    image_analysis: PluginUiImageAnalysisSpecV1 | None = None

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
    def _validate_initial_method(cls, value: str | None) -> str | None:
        if value is None:
            return None
        return validate_plugin_ui_identifier(value, label="panels[].initial_method")

    @model_validator(mode="after")
    def _validate_renderer_and_methods(self) -> PluginUiPanelV1:
        if self.renderer == "declarative":
            if self.sandbox is not None:
                raise ValueError(
                    "declarative panels must not declare a sandbox specification"
                )
            if self.image_analysis is not None:
                raise ValueError("declarative panels must not declare image_analysis")
            if self.view_protocol is None:
                object.__setattr__(self, "view_protocol", PLUGIN_UI_VIEW_PROTOCOL)
            elif self.view_protocol != PLUGIN_UI_VIEW_PROTOCOL:
                raise ValueError(
                    f"declarative panels require view_protocol={PLUGIN_UI_VIEW_PROTOCOL!r}"
                )
            if not self.methods:
                raise ValueError(
                    "declarative panels must declare at least one read-only method"
                )
            if self.initial_method is None:
                raise ValueError("declarative panels must declare initial_method")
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

        if self.sandbox is None:
            raise ValueError("webview panels must declare a sandbox specification")
        if self.proposal_methods:
            raise ValueError(
                "webview panels are read-only and must not declare proposal_methods"
            )
        if self.sandbox.data_source == "task_summary":
            if self.image_analysis is not None:
                raise ValueError(
                    "pure-frontend task_summary webview panels must not declare image_analysis"
                )
            if self.methods:
                raise ValueError(
                    "pure-frontend task_summary webview panels must not declare methods"
                )
            if self.initial_method is not None:
                raise ValueError(
                    "pure-frontend task_summary webview panels must not declare initial_method"
                )
            if self.view_protocol is not None:
                raise ValueError(
                    "pure-frontend task_summary webview panels must not declare view_protocol"
                )
            return self

        caps = set(self.sandbox.required_capabilities)
        has_image_caps = bool(caps & set(PLUGIN_UI_SANDBOX_IMAGE_ANALYSIS_CAPABILITIES))
        has_image_action = "analyze_image" in self.sandbox.allowed_actions
        if self.image_analysis is not None:
            if not any(ctx.endswith(":image") for ctx in self.contexts):
                raise ValueError(
                    "image_analysis panels must declare at least one image context"
                )
            missing_img_caps = [
                cap
                for cap in PLUGIN_UI_SANDBOX_IMAGE_ANALYSIS_CAPABILITIES
                if cap not in caps
            ]
            if missing_img_caps:
                raise ValueError(
                    f"image_analysis panels must declare sandbox capabilities {missing_img_caps}"
                )
            if not has_image_action:
                raise ValueError(
                    "image_analysis panels must include 'analyze_image' in sandbox.allowed_actions"
                )
            if self.image_analysis.method in self.methods:
                raise ValueError(
                    "panels[].image_analysis.method must not be listed in ordinary panels[].methods"
                )
            if self.image_analysis.method == self.initial_method:
                raise ValueError(
                    "panels[].image_analysis.method must not be used as initial_method"
                )
        elif has_image_caps or has_image_action:
            raise ValueError(
                "panels requesting image analysis capabilities or analyze_image must declare panels[].image_analysis"
            )

        if self.methods:
            if self.view_protocol is None:
                object.__setattr__(self, "view_protocol", PLUGIN_UI_VIEW_PROTOCOL)
            elif self.view_protocol != PLUGIN_UI_VIEW_PROTOCOL:
                raise ValueError(
                    f"backend_rpc webview panels require view_protocol={PLUGIN_UI_VIEW_PROTOCOL!r}"
                )
            if self.initial_method is None:
                raise ValueError(
                    "backend_rpc webview panels must declare initial_method"
                )
            if self.initial_method not in self.methods:
                raise ValueError(
                    f"panels[].initial_method {self.initial_method!r} must be listed in panels[].methods"
                )
        elif self.image_analysis is not None:
            if any(not ctx.endswith(":image") for ctx in self.contexts):
                raise ValueError(
                    "image_analysis-only panels require image contexts only"
                )
            if self.initial_method is not None:
                raise ValueError(
                    "panels[].initial_method requires panels[].methods to declare it"
                )
            if self.view_protocol is not None:
                raise ValueError(
                    "image_analysis-only webview panels without methods must not declare view_protocol"
                )
        else:
            raise ValueError(
                "backend_rpc webview panels must declare at least one read-only method or image_analysis"
            )
        return self


class PluginUiManifestV1(BaseModel):
    """Optional UI declaration on yoao-extension-manifest/v1."""

    model_config = ConfigDict(extra="forbid", frozen=True, strict=True)

    panels: list[PluginUiPanelV1] = Field(min_length=1, max_length=PLUGIN_UI_MAX_PANELS)
    rpc_methods: list[PluginUiRpcMethodV1] = Field(
        default_factory=list, max_length=PLUGIN_UI_MAX_RPC_METHODS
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

        has_backend_panel = any(
            panel.renderer == "declarative"
            or (
                panel.sandbox is not None and panel.sandbox.data_source == "backend_rpc"
            )
            for panel in self.panels
        )
        if has_backend_panel and not self.rpc_methods:
            raise ValueError(
                "ui.rpc_methods must declare at least one method for declarative or backend_rpc panels"
            )
        if not has_backend_panel and self.rpc_methods:
            raise ValueError(
                "pure-frontend task_summary panels must not declare ui.rpc_methods"
            )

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
            if panel.image_analysis is not None:
                ia_method = method_map.get(panel.image_analysis.method)
                if ia_method is None:
                    raise ValueError(
                        f"ui.panels[{panel.id!r}] references undeclared image_analysis method {panel.image_analysis.method!r}"
                    )
                if (
                    ia_method.read_only is not True
                    or ia_method.output_kind != "image_analysis_heatmap"
                ):
                    raise ValueError(
                        f"ui.panels[{panel.id!r}] image_analysis method {panel.image_analysis.method!r} must be read_only=true image_analysis_heatmap"
                    )
                if ia_method.analysis_protocol != panel.image_analysis.protocol:
                    raise ValueError(
                        f"ui.panels[{panel.id!r}] image_analysis protocol does not match method {panel.image_analysis.method!r}"
                    )
        return self


__all__ = [
    "PluginUiManifestV1",
    "PluginUiPanelV1",
    "PluginUiRpcMethodV1",
]
