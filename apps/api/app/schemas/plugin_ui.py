"""Public OpenAPI schemas for plugin UI panel discovery and task-level read-only RPC."""

from __future__ import annotations

from typing import Any
from uuid import UUID

from pydantic import BaseModel, ConfigDict, Field, StrictInt, StrictStr, field_validator
from yoao.contracts.plugin.ui import (
    PLUGIN_UI_IDENTIFIER_PATTERN,
    PluginUiContext,
    PluginUiRenderer,
    PluginUiRpcOutputKind,
    PluginUiSlot,
    PluginUiViewProtocol,
    PluginUiViewV1,
    validate_plugin_ui_identifier,
)


class PluginUiMethodSummaryOut(BaseModel):
    name: str
    description: str | None = None
    read_only: bool
    output_kind: PluginUiRpcOutputKind
    view_protocol: PluginUiViewProtocol
    timeout_ms: int
    input_schema: dict[str, Any] = Field(default_factory=dict)


class PluginUiPanelDiscoveryOut(BaseModel):
    installation_id: UUID
    installation_revision: int
    plugin_id: str
    plugin_display_name: str
    plugin_version: str
    icon_url: str | None = None
    panel_id: str
    title: str
    description: str | None = None
    slot: PluginUiSlot
    renderer: PluginUiRenderer
    view_protocol: PluginUiViewProtocol
    contexts: list[PluginUiContext]
    methods: list[str]
    initial_method: str
    rpc_methods: list[PluginUiMethodSummaryOut]


class PluginUiPanelsResponse(BaseModel):
    panels: list[PluginUiPanelDiscoveryOut] = Field(default_factory=list)


class PluginUiRpcInvokeRequest(BaseModel):
    model_config = ConfigDict(extra="forbid")

    task_id: UUID
    panel_id: StrictStr = Field(
        min_length=1, max_length=64, pattern=PLUGIN_UI_IDENTIFIER_PATTERN
    )
    installation_revision: StrictInt = Field(ge=1)
    video_segment_id: UUID | None = None
    frame_index: StrictInt | None = Field(default=None, ge=0)
    selected_annotation_ids: list[UUID] = Field(default_factory=list, max_length=200)
    input: dict[str, Any] = Field(default_factory=dict)

    @field_validator("panel_id")
    @classmethod
    def _validate_panel_id(cls, value: str) -> str:
        return validate_plugin_ui_identifier(value, label="panel_id")


class PluginUiRpcTimingOut(BaseModel):
    total_ms: float
    api_auth_ms: float
    inference_ms: float
    plugin_ms: float | None = None


class PluginUiRpcInvokeResponse(BaseModel):
    installation_id: UUID
    installation_revision: int
    panel_id: str
    method: str
    context: PluginUiContext
    view: PluginUiViewV1
    timing_ms: PluginUiRpcTimingOut


class PluginUiApprovalDiffPanelOut(BaseModel):
    id: str
    title: str | None = None
    slot: str | None = None
    renderer: str | None = None
    contexts: list[str] = Field(default_factory=list)
    methods: list[str] = Field(default_factory=list)
    initial_method: str | None = None


class PluginUiApprovalDiffPanelChangeOut(BaseModel):
    id: str
    old_title: str
    new_title: str
    contexts_added: list[str] = Field(default_factory=list)
    contexts_removed: list[str] = Field(default_factory=list)
    methods_added: list[str] = Field(default_factory=list)
    methods_removed: list[str] = Field(default_factory=list)
    initial_method_changed: bool = False
    copy_only: bool = False


class PluginUiApprovalDiffMethodOut(BaseModel):
    name: str
    read_only: bool | None = None
    output_kind: str | None = None
    timeout_ms: int | None = None
    input_fields: list[str] = Field(default_factory=list)


class PluginUiApprovalDiffMethodChangeOut(BaseModel):
    name: str
    old_read_only: bool
    new_read_only: bool
    old_output_kind: str
    new_output_kind: str
    old_timeout_ms: int
    new_timeout_ms: int
    input_schema_changed: bool = False
    input_scope_expanded: bool = False
    old_input_fields: list[str] = Field(default_factory=list)
    new_input_fields: list[str] = Field(default_factory=list)


class PluginUiApprovalDiffOut(BaseModel):
    has_changes: bool = False
    compatible: bool = True
    permissions_expanded: bool = False
    expansion_reasons: list[str] = Field(default_factory=list)
    missing_capabilities: list[str] = Field(default_factory=list)
    unsupported_features: list[str] = Field(default_factory=list)
    compatibility_errors: list[str] = Field(default_factory=list)
    installed_artifact_digest: str | None = None
    candidate_artifact_digest: str | None = None
    panels_added: list[PluginUiApprovalDiffPanelOut] = Field(default_factory=list)
    panels_removed: list[PluginUiApprovalDiffPanelOut] = Field(default_factory=list)
    panels_changed: list[PluginUiApprovalDiffPanelChangeOut] = Field(
        default_factory=list
    )
    methods_added: list[PluginUiApprovalDiffMethodOut] = Field(default_factory=list)
    methods_removed: list[PluginUiApprovalDiffMethodOut] = Field(default_factory=list)
    methods_changed: list[PluginUiApprovalDiffMethodChangeOut] = Field(
        default_factory=list
    )


__all__ = [
    "PluginUiApprovalDiffMethodChangeOut",
    "PluginUiApprovalDiffMethodOut",
    "PluginUiApprovalDiffOut",
    "PluginUiApprovalDiffPanelChangeOut",
    "PluginUiApprovalDiffPanelOut",
    "PluginUiMethodSummaryOut",
    "PluginUiPanelDiscoveryOut",
    "PluginUiPanelsResponse",
    "PluginUiRpcInvokeRequest",
    "PluginUiRpcInvokeResponse",
    "PluginUiRpcTimingOut",
]
