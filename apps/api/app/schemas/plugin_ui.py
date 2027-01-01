"""Public OpenAPI schemas for plugin UI panel discovery and task-level read-only RPC."""

from __future__ import annotations

from typing import Any, Literal
from uuid import UUID

from pydantic import BaseModel, ConfigDict, Field, StrictInt, StrictStr, field_validator
from yoao.contracts.plugin.ui import (
    Heatmap2DDataV1,
    Heatmap2DStatsV1,
    PLUGIN_UI_IDENTIFIER_PATTERN,
    PLUGIN_UI_PROPOSAL_MAX_CANDIDATES,
    PLUGIN_UI_SANDBOX_BRIDGE_VERSION,
    PLUGIN_UI_SANDBOX_SUPPORTED_CAPABILITIES,
    PluginUiContext,
    PluginUiImageAnalysisProtocol,
    PluginUiImageAnalysisSpecV1,
    PluginUiProposalProtocol,
    PluginUiRenderer,
    PluginUiRpcOutputKind,
    PluginUiSlot,
    PluginUiViewProtocol,
    PluginUiViewV1,
    ProposalBundleV1,
    SandboxAllowedAction,
    SandboxDataSource,
    SandboxMediaType,
    SandboxSummaryFieldName,
    SandboxTargetPlatform,
    validate_analysis_model_id,
    validate_plugin_ui_identifier,
)
from app.schemas.ai_mask import AiMaskAcceptRequest
from app.schemas.annotation import AnnotationOut


class PluginUiMethodSummaryOut(BaseModel):
    name: str
    description: str | None = None
    read_only: bool
    output_kind: PluginUiRpcOutputKind
    view_protocol: PluginUiViewProtocol | None = None
    proposal_protocol: PluginUiProposalProtocol | None = None
    analysis_protocol: PluginUiImageAnalysisProtocol | None = None
    timeout_ms: int
    input_schema: dict[str, Any] = Field(default_factory=dict)


class PluginUiSandboxSummaryFieldsOut(BaseModel):
    fields: list[SandboxSummaryFieldName] = Field(default_factory=list)
    attributes: list[str] = Field(default_factory=list)


class PluginUiSandboxMetaOut(BaseModel):
    entry: str
    media_type: SandboxMediaType
    sha256: str
    size_bytes: int
    targets: list[SandboxTargetPlatform]
    bridge_version: str
    required_capabilities: list[str]
    data_source: SandboxDataSource
    summary_fields: PluginUiSandboxSummaryFieldsOut | None = None
    allowed_actions: list[SandboxAllowedAction] = Field(default_factory=list)


class PluginUiHostCapabilitiesOut(BaseModel):
    sandbox_web_enabled: bool = False
    sandbox_desktop_enabled: bool = False
    bridge_version: str = PLUGIN_UI_SANDBOX_BRIDGE_VERSION
    capabilities: list[str] = Field(
        default_factory=lambda: list(PLUGIN_UI_SANDBOX_SUPPORTED_CAPABILITIES)
    )


class PluginUiPanelDiscoveryOut(BaseModel):
    extension_point: Literal["inference", "workbench"] = "inference"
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
    view_protocol: PluginUiViewProtocol | None = None
    contexts: list[PluginUiContext]
    methods: list[str] = Field(default_factory=list)
    proposal_methods: list[str] = Field(default_factory=list)
    initial_method: str | None = None
    rpc_methods: list[PluginUiMethodSummaryOut] = Field(default_factory=list)
    sandbox: PluginUiSandboxMetaOut | None = None
    image_analysis: PluginUiImageAnalysisSpecV1 | None = None


class PluginUiPanelsResponse(BaseModel):
    panels: list[PluginUiPanelDiscoveryOut] = Field(default_factory=list)
    host_capabilities: PluginUiHostCapabilitiesOut = Field(
        default_factory=PluginUiHostCapabilitiesOut
    )


class PluginUiTaskSummaryRequest(BaseModel):
    model_config = ConfigDict(extra="forbid")

    task_id: UUID
    panel_id: StrictStr = Field(
        min_length=1, max_length=64, pattern=PLUGIN_UI_IDENTIFIER_PATTERN
    )
    installation_revision: StrictInt = Field(ge=1)
    video_segment_id: UUID | None = None
    frame_index: StrictInt | None = Field(default=None, ge=0)
    selected_annotation_ids: list[UUID] = Field(default_factory=list, max_length=200)

    @field_validator("panel_id")
    @classmethod
    def _validate_panel_id(cls, value: str) -> str:
        return validate_plugin_ui_identifier(value, label="panel_id")


class PluginUiSummaryItemOut(BaseModel):
    action_ref: str
    label: str | None = None
    type: str | None = None
    frame_index: int | None = None
    track_id: str | None = None
    is_locked: bool | None = None
    attributes: dict[str, Any] = Field(default_factory=dict)


class PluginUiActionTargetOut(BaseModel):
    ref: str
    kind: Literal["focus_annotation", "seek_frame"]
    annotation_id: str | None = None
    frame_index: int | None = None
    label_hint: str | None = None


class PluginUiTaskSummaryPayloadOut(BaseModel):
    protocol: Literal["yoao-task-summary/v1"] = "yoao-task-summary/v1"
    context: PluginUiContext
    mode: Literal["annotate", "review"]
    task_file_type: Literal["image", "video"]
    frame_index: int | None = None
    items: list[PluginUiSummaryItemOut] = Field(default_factory=list)
    truncated: bool = False
    total_count: int = 0
    returned_count: int = 0
    approved_fields: list[str] = Field(default_factory=list)
    approved_attributes: list[str] = Field(default_factory=list)


class PluginUiTaskSummaryResponse(BaseModel):
    installation_id: UUID
    installation_revision: int
    panel_id: str
    context: PluginUiContext
    summary: PluginUiTaskSummaryPayloadOut
    action_targets: list[PluginUiActionTargetOut] = Field(default_factory=list)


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


class PluginUiImageAnalysisRequest(BaseModel):
    model_config = ConfigDict(extra="forbid")

    task_id: UUID
    panel_id: StrictStr = Field(
        min_length=1, max_length=64, pattern=PLUGIN_UI_IDENTIFIER_PATTERN
    )
    installation_revision: StrictInt = Field(ge=1)
    session_id: StrictStr = Field(min_length=1, max_length=128)
    model_id: StrictStr = Field(min_length=1, max_length=128)
    target: dict[StrictStr, StrictStr] = Field(default_factory=dict)
    params: dict[str, Any] = Field(default_factory=dict)
    expected_image_version: StrictStr | None = Field(
        default=None, min_length=1, max_length=128
    )

    @field_validator("panel_id")
    @classmethod
    def _validate_panel_id(cls, value: str) -> str:
        return validate_plugin_ui_identifier(value, label="panel_id")

    @field_validator("model_id")
    @classmethod
    def _validate_model_id(cls, value: str) -> str:
        return validate_analysis_model_id(value, label="model_id")


class PluginUiImageAnalysisBindingOut(BaseModel):
    session_id: str
    project_id: UUID
    task_id: UUID
    image_version: str
    installation_id: UUID
    installation_revision: int
    panel_id: str
    method: str
    model_id: str
    target: dict[str, str] = Field(default_factory=dict)


class PluginUiImageAnalysisResponse(BaseModel):
    result_ref: str
    context: PluginUiContext
    binding: PluginUiImageAnalysisBindingOut
    heatmap: Heatmap2DDataV1
    stats: Heatmap2DStatsV1
    summary: str | None = None
    timing_ms: PluginUiRpcTimingOut


class PluginUiProposalInvokeRequest(BaseModel):
    model_config = ConfigDict(extra="forbid")

    task_id: UUID
    panel_id: StrictStr = Field(
        min_length=1, max_length=64, pattern=PLUGIN_UI_IDENTIFIER_PATTERN
    )
    installation_revision: StrictInt = Field(ge=1)
    request_id: StrictStr = Field(min_length=1, max_length=128)
    source_revision: StrictStr = Field(min_length=1, max_length=256)
    video_segment_id: UUID | None = None
    frame_index: StrictInt | None = Field(default=None, ge=0)
    native_mask_receipt: StrictStr | None = Field(
        default=None, min_length=16, max_length=4096
    )
    selected_annotation_id: UUID | None = None
    selected_annotation_version: StrictInt | None = Field(default=None, ge=1)
    input: dict[str, Any] = Field(default_factory=dict)

    @field_validator("panel_id")
    @classmethod
    def _validate_panel_id(cls, value: str) -> str:
        return validate_plugin_ui_identifier(value, label="panel_id")


class PluginUiProposalProvenanceOut(BaseModel):
    installation_id: UUID
    installation_revision: int
    plugin_id: str
    plugin_version: str
    artifact: str
    panel_id: str
    method: str
    request_id: str
    source_revision: str
    context: PluginUiContext


class PluginUiProposalInvokeResponse(BaseModel):
    provenance: PluginUiProposalProvenanceOut
    proposal: ProposalBundleV1
    proposal_token: str
    timing_ms: PluginUiRpcTimingOut


class PluginUiProposalCommitRequest(BaseModel):
    model_config = ConfigDict(extra="forbid")

    installation_id: UUID
    installation_revision: StrictInt = Field(ge=1)
    panel_id: StrictStr = Field(
        min_length=1, max_length=64, pattern=PLUGIN_UI_IDENTIFIER_PATTERN
    )
    method: StrictStr = Field(
        min_length=1, max_length=64, pattern=PLUGIN_UI_IDENTIFIER_PATTERN
    )
    proposal_token: StrictStr = Field(min_length=16, max_length=4096)
    proposal: ProposalBundleV1
    native_mask: AiMaskAcceptRequest | None = None
    selected_candidate_ids: list[StrictStr] | None = Field(
        default=None, min_length=1, max_length=PLUGIN_UI_PROPOSAL_MAX_CANDIDATES
    )
    video_segment_id: UUID | None = None
    frame_index: StrictInt | None = Field(default=None, ge=0)
    idempotency_key: StrictStr = Field(min_length=1, max_length=128)


class PluginUiProposalCommitResponse(BaseModel):
    kind: Literal["propose_candidates", "patch_selected_attributes"]
    replayed: bool = False
    created_annotations: list[AnnotationOut] = Field(default_factory=list)
    acceptance_key: str | None = None
    result_versions: dict[str, int] = Field(default_factory=dict)
    restore_expires_at: str | None = None
    updated_annotation: AnnotationOut | None = None
    before_attributes: dict[str, Any] | None = None
    after_attributes: dict[str, Any] | None = None
    previous_version: int | None = None
    result_version: int | None = None


class PluginUiApprovalDiffPanelOut(BaseModel):
    id: str
    title: str | None = None
    slot: str | None = None
    renderer: str | None = None
    contexts: list[str] = Field(default_factory=list)
    methods: list[str] = Field(default_factory=list)
    proposal_methods: list[str] = Field(default_factory=list)
    initial_method: str | None = None


class PluginUiApprovalDiffPanelChangeOut(BaseModel):
    id: str
    old_title: str
    new_title: str
    contexts_added: list[str] = Field(default_factory=list)
    contexts_removed: list[str] = Field(default_factory=list)
    methods_added: list[str] = Field(default_factory=list)
    methods_removed: list[str] = Field(default_factory=list)
    proposal_methods_added: list[str] = Field(default_factory=list)
    proposal_methods_removed: list[str] = Field(default_factory=list)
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
    "PluginUiActionTargetOut",
    "PluginUiApprovalDiffMethodChangeOut",
    "PluginUiApprovalDiffMethodOut",
    "PluginUiApprovalDiffOut",
    "PluginUiApprovalDiffPanelChangeOut",
    "PluginUiApprovalDiffPanelOut",
    "PluginUiHostCapabilitiesOut",
    "PluginUiImageAnalysisBindingOut",
    "PluginUiImageAnalysisRequest",
    "PluginUiImageAnalysisResponse",
    "PluginUiMethodSummaryOut",
    "PluginUiPanelDiscoveryOut",
    "PluginUiPanelsResponse",
    "PluginUiProposalCommitRequest",
    "PluginUiProposalCommitResponse",
    "PluginUiProposalInvokeRequest",
    "PluginUiProposalInvokeResponse",
    "PluginUiProposalProvenanceOut",
    "PluginUiRpcInvokeRequest",
    "PluginUiRpcInvokeResponse",
    "PluginUiRpcTimingOut",
    "PluginUiSandboxMetaOut",
    "PluginUiSandboxSummaryFieldsOut",
    "PluginUiSummaryItemOut",
    "PluginUiTaskSummaryPayloadOut",
    "PluginUiTaskSummaryRequest",
    "PluginUiTaskSummaryResponse",
]
