from __future__ import annotations

import uuid
from datetime import datetime
from typing import Any, Literal

from pydantic import BaseModel, ConfigDict, Field, field_validator

from app.modules.labeling.format_adapter_contract import validate_option_schema
from app.schemas.export import VideoExportScopeRequest


MaskFormatDirection = Literal["import", "export"]
MaskFormatLossClass = Literal["lossless", "lossy", "unsupported"]
FormatMediaType = Literal["image", "video", "lidar"]
FormatSourceTier = Literal["builtin", "official", "third_party"]
FormatRuntime = Literal["in_process", "stdio"]
FormatImportTarget = Literal["annotations", "predictions"]
FormatImportHostPanel = Literal["prediction_default_image_size"]
FormatHostPanel = Literal["video_frame_mode", "lidar_camera_role", "lidar_preflight"]
FormatExportDelivery = Literal["async_zip", "sync_download"]


class FormatImportCapability(BaseModel):
    model_config = ConfigDict(extra="forbid", frozen=True)

    targets: list[FormatImportTarget] = Field(min_length=1)
    accept: list[str] = Field(default_factory=list)
    options: dict[str, Any] = Field(default_factory=dict)
    host_panels: list[FormatImportHostPanel] = Field(default_factory=list)

    @field_validator("targets")
    @classmethod
    def _validate_unique_targets(
        cls, value: list[FormatImportTarget]
    ) -> list[FormatImportTarget]:
        if len(set(value)) != len(value):
            raise ValueError("import targets must be unique")
        return value

    @field_validator("accept")
    @classmethod
    def _validate_accept(cls, value: list[str]) -> list[str]:
        if any(not item.strip() for item in value):
            raise ValueError("import accept entries must be non-empty")
        if len(set(value)) != len(value):
            raise ValueError("import accept entries must be unique")
        return value

    @field_validator("options")
    @classmethod
    def _validate_options(cls, value: dict[str, Any]) -> dict[str, Any]:
        return validate_option_schema(value)

    @field_validator("host_panels")
    @classmethod
    def _validate_host_panels(
        cls, value: list[FormatImportHostPanel]
    ) -> list[FormatImportHostPanel]:
        if len(set(value)) != len(value):
            raise ValueError("import host_panels must be unique")
        return value


class FormatExportCapability(BaseModel):
    model_config = ConfigDict(extra="forbid", frozen=True)

    options: dict[str, Any] = Field(default_factory=dict)
    includes_media: bool = False
    delivery: FormatExportDelivery = "async_zip"
    host_panels: list[FormatHostPanel] = Field(default_factory=list)
    supports_task_selection: bool = True
    ui_visible: bool = True

    @field_validator("options")
    @classmethod
    def _validate_options(cls, value: dict[str, Any]) -> dict[str, Any]:
        return validate_option_schema(value)

    @field_validator("host_panels")
    @classmethod
    def _validate_host_panels(
        cls, value: list[FormatHostPanel]
    ) -> list[FormatHostPanel]:
        if len(set(value)) != len(value):
            raise ValueError("export host_panels must be unique")
        return value


class FormatDescriptorOut(BaseModel):
    model_config = ConfigDict(extra="forbid")

    format_id: str
    label: str
    description: str | None = None
    group: str | None = None
    group_label: str | None = None
    group_description: str | None = None
    source_tier: FormatSourceTier
    runtime: FormatRuntime
    adapter_version: str
    manifest_version: str
    media_types: list[FormatMediaType]
    import_capability: FormatImportCapability | None = None
    export_capability: FormatExportCapability | None = None
    required_by: list[str] = Field(default_factory=list)


class MaskFormatCode(BaseModel):
    model_config = ConfigDict(extra="forbid")

    code: str
    message: str
    detail: dict[str, Any] = Field(default_factory=dict)


class MaskFormatPlanItem(BaseModel):
    model_config = ConfigDict(extra="forbid")

    item_id: str
    task_id: uuid.UUID | None = None
    media_path: str | None = None
    source_index: int | None = None
    loss_class: MaskFormatLossClass
    estimated_objects: int = Field(ge=0)
    estimated_files: int = Field(ge=0)
    estimated_bytes: int = Field(ge=0)
    losses: list[MaskFormatCode] = Field(default_factory=list)
    skips: list[MaskFormatCode] = Field(default_factory=list)
    warnings: list[MaskFormatCode] = Field(default_factory=list)


class MaskFormatPlan(BaseModel):
    model_config = ConfigDict(extra="forbid")

    format_id: str
    direction: MaskFormatDirection
    adapter_version: str
    manifest_version: str
    adapter_installation_id: str | None = None
    adapter_revision: int | None = None
    adapter_artifact_sha256: str | None = None
    media_type: str
    loss_class: MaskFormatLossClass
    staged_object_key: str | None = None
    staged_sha256: str | None = None
    mapping_digest: str
    options_digest: str
    items: list[MaskFormatPlanItem] = Field(default_factory=list)
    unknown_labels: list[str] = Field(default_factory=list)
    size_conflicts: list[dict[str, Any]] = Field(default_factory=list)
    overlap_conflicts: list[dict[str, Any]] = Field(default_factory=list)
    id_mapping: dict[str, Any] = Field(default_factory=dict)
    frame_mapping: dict[str, Any] = Field(default_factory=dict)
    estimated_objects: int = Field(ge=0)
    estimated_files: int = Field(ge=0)
    estimated_bytes: int = Field(ge=0)
    losses: list[MaskFormatCode] = Field(default_factory=list)
    skips: list[MaskFormatCode] = Field(default_factory=list)
    warnings: list[MaskFormatCode] = Field(default_factory=list)
    plan_digest: str


class MaskFormatExportPreflightRequest(BaseModel):
    model_config = ConfigDict(extra="forbid")

    targets: list[str] = Field(min_length=1, max_length=20)
    include_attributes: bool = True
    video_frame_mode: Literal["keyframes", "all_frames"] = "keyframes"
    axis_frame: Literal["iso", "source"] = "iso"
    scope: VideoExportScopeRequest | None = None
    options: dict[str, Any] = Field(default_factory=dict)
    format_options: dict[str, dict[str, Any]] | None = None


class MaskFormatExportPreflightResponse(BaseModel):
    plans: list[MaskFormatPlan]
    loss_class: MaskFormatLossClass
    estimated_objects: int = Field(ge=0)
    estimated_files: int = Field(ge=0)
    estimated_bytes: int = Field(ge=0)
    losses: list[MaskFormatCode] = Field(default_factory=list)
    warnings: list[MaskFormatCode] = Field(default_factory=list)
    preflight_digest: str


class MaskFormatUploadInitRequest(BaseModel):
    model_config = ConfigDict(extra="forbid")

    file_name: str = Field(min_length=1, max_length=255)
    content_type: str = Field(default="application/octet-stream", max_length=255)

    @field_validator("file_name")
    @classmethod
    def validate_file_name(cls, value: str) -> str:
        if value != value.rsplit("/", 1)[-1].rsplit("\\", 1)[-1]:
            raise ValueError("file_name must not contain path components")
        if value in {".", ".."} or "\x00" in value:
            raise ValueError("invalid file_name")
        return value


class MaskFormatUploadInitResponse(BaseModel):
    object_key: str
    upload_url: str
    expires_in: int


class MaskFormatImportPreflightRequest(BaseModel):
    model_config = ConfigDict(extra="forbid")

    format_id: str = Field(min_length=1, max_length=80)
    staged_object_key: str = Field(min_length=1, max_length=500)
    staged_sha256: str = Field(pattern="^[0-9a-f]{64}$")
    mapping: dict[str, Any] = Field(default_factory=dict)
    options: dict[str, Any] = Field(default_factory=dict)


class MaskFormatImportPreflightResponse(BaseModel):
    import_id: uuid.UUID
    receipt: str
    receipt_expires_at: datetime
    plan: MaskFormatPlan


class MaskFormatImportExecuteRequest(BaseModel):
    model_config = ConfigDict(extra="forbid")

    receipt: str = Field(min_length=16, max_length=256)
    plan_digest: str = Field(pattern="^[0-9a-f]{64}$")
    confirm_lossy: bool = False


class MaskFormatImportBatchOut(BaseModel):
    model_config = ConfigDict(from_attributes=True)

    id: uuid.UUID
    project_id: uuid.UUID
    async_job_id: uuid.UUID | None
    format_id: str
    adapter_version: str
    manifest_version: str
    staged_sha256: str
    plan_digest: str
    status: str
    result: dict[str, Any]
    receipt_expires_at: datetime
    created_at: datetime
    updated_at: datetime
    completed_at: datetime | None
