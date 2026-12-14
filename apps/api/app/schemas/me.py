from datetime import datetime
from typing import Any, Literal

from pydantic import (
    BaseModel,
    ConfigDict,
    Field,
    StrictBool,
    StrictInt,
    StrictStr,
    field_validator,
)
from app.core.password import validate_password_strength


class ProfileUpdate(BaseModel):
    name: str = Field(min_length=1, max_length=100)


class AvatarRefUpdate(BaseModel):
    """头像引用写入契约（``PATCH /auth/me/avatar``）。

    ``avatar_ref`` 只接受 ``preset:<slug>`` 或 null（= 恢复首字母）；``upload:`` 由上传
    端点独占写入，客户端提交会被拒。省略字段等价于清空。
    """

    model_config = ConfigDict(extra="forbid")

    avatar_ref: StrictStr | None = None


class PasswordChange(BaseModel):
    old_password: str = Field(min_length=1, max_length=128, repr=False)
    new_password: str = Field(min_length=8, max_length=128, repr=False)

    @field_validator("new_password")
    @classmethod
    def _password_strength(cls, v: str) -> str:
        errors = validate_password_strength(v)
        if errors:
            raise ValueError("; ".join(errors))
        return v


class SmtpStatus(BaseModel):
    host: str | None
    port: int | None
    user: str | None
    from_address: str | None
    password_set: bool = False
    configured: bool


class SystemSettingMetadata(BaseModel):
    """Non-secret provenance and validation metadata for one system setting."""

    source: Literal["deployment", "override"]
    deployment_default: Any
    updated_at: datetime | None = None
    updated_by: str | None = None
    value_type: Literal["bool", "int", "str", "json"]
    unit: str | None = None
    effect: str
    min_value: int | None = None
    max_value: int | None = None
    in_range: bool


class RuntimeBaselineItem(BaseModel):
    """Non-secret deployment-locked operational parameter for super-admin visibility."""

    group: Literal[
        "core",
        "security",
        "gpu_routing",
        "inference_training",
        "video",
        "imaging_masks",
        "audit_workers",
    ]
    key: str
    env_var: str
    label: str
    value: Any
    unit: str | None = None
    description: str


class SystemSettingsOut(BaseModel):
    environment: str
    invitation_ttl_days: int
    frontend_base_url: str
    smtp: SmtpStatus
    allow_open_registration: bool
    max_invitations_per_day: int
    offline_threshold_minutes: int
    dataset_import_max_files: int
    dataset_import_max_total_bytes: int
    task_create_sync_threshold: int
    video_chunk_warmup_lookahead: int
    access_token_expire_minutes: int
    require_email_verification: bool
    login_captcha_threshold: int
    login_failed_window_seconds: int
    turnstile_enabled: bool
    notification_channel_verify_rate_limit_per_minute: int
    image_pyramid_auto_generate: bool
    image_pyramid_retry_cooldown_seconds: int
    image_pyramid_url_expiry_seconds: int
    image_pyramid_asset_url_batch_max: int
    image_pyramid_gc_grace_hours: int
    video_frame_cache_ttl_days: int
    video_chunk_cache_ttl_days: int
    video_segment_lock_ttl_seconds: int
    tracker_soft_time_limit_seconds: int
    frame_preannotate_max_frames: int
    frame_preannotate_chunk_size: int
    frame_preannotate_max_boxes_per_frame: int
    frame_preannotate_segment_soft_time_limit_seconds: int
    ml_health_timeout: int
    training_heartbeat_timeout_seconds: int
    audit_retention_months: int
    task_events_async: bool
    version: str
    metadata: dict[str, SystemSettingMetadata]
    runtime_baseline: list[RuntimeBaselineItem] = Field(default_factory=list)


class SystemSettingsUpdate(BaseModel):
    """admin UI PATCH 入参，全部 Optional：未提供字段不变更。
    smtp_password 传空串视为清除；未提供则不动现有值。
    """

    model_config = ConfigDict(extra="forbid")

    allow_open_registration: StrictBool | None = None
    invitation_ttl_days: StrictInt | None = Field(default=None, ge=1, le=90)
    frontend_base_url: StrictStr | None = Field(default=None, max_length=255)
    smtp_host: StrictStr | None = Field(default=None, max_length=255)
    smtp_port: StrictInt | None = Field(default=None, ge=1, le=65535)
    smtp_user: StrictStr | None = Field(default=None, max_length=255)
    smtp_password: StrictStr | None = Field(default=None, max_length=255)
    smtp_from: StrictStr | None = Field(default=None, max_length=255)
    max_invitations_per_day: StrictInt | None = Field(default=None, ge=1, le=1000)
    offline_threshold_minutes: StrictInt | None = Field(default=None, ge=2, le=60)
    dataset_import_max_files: StrictInt | None = Field(default=None, ge=1)
    dataset_import_max_total_bytes: StrictInt | None = Field(default=None, ge=1)
    task_create_sync_threshold: StrictInt | None = Field(default=None, ge=0)
    video_chunk_warmup_lookahead: StrictInt | None = Field(default=None, ge=0)
    access_token_expire_minutes: StrictInt | None = Field(default=None, ge=15, le=43200)
    require_email_verification: StrictBool | None = None
    login_captcha_threshold: StrictInt | None = Field(default=None, ge=1, le=100)
    login_failed_window_seconds: StrictInt | None = Field(default=None, ge=60, le=86400)
    turnstile_enabled: StrictBool | None = None
    notification_channel_verify_rate_limit_per_minute: StrictInt | None = Field(
        default=None, ge=1, le=60
    )
    image_pyramid_auto_generate: StrictBool | None = None
    image_pyramid_retry_cooldown_seconds: StrictInt | None = Field(
        default=None, ge=0, le=86400
    )
    image_pyramid_url_expiry_seconds: StrictInt | None = Field(
        default=None, ge=60, le=86400
    )
    image_pyramid_asset_url_batch_max: StrictInt | None = Field(
        default=None, ge=1, le=512
    )
    image_pyramid_gc_grace_hours: StrictInt | None = Field(default=None, ge=1, le=720)
    video_frame_cache_ttl_days: StrictInt | None = Field(default=None, ge=1, le=365)
    video_chunk_cache_ttl_days: StrictInt | None = Field(default=None, ge=1, le=365)
    video_segment_lock_ttl_seconds: StrictInt | None = Field(
        default=None, ge=30, le=3600
    )
    tracker_soft_time_limit_seconds: StrictInt | None = Field(
        default=None, ge=60, le=14400
    )
    frame_preannotate_max_frames: StrictInt | None = Field(default=None, ge=1, le=10000)
    frame_preannotate_chunk_size: StrictInt | None = Field(default=None, ge=1, le=300)
    frame_preannotate_max_boxes_per_frame: StrictInt | None = Field(
        default=None, ge=1, le=1000
    )
    frame_preannotate_segment_soft_time_limit_seconds: StrictInt | None = Field(
        default=None, ge=60, le=7200
    )
    ml_health_timeout: StrictInt | None = Field(default=None, ge=2, le=120)
    training_heartbeat_timeout_seconds: StrictInt | None = Field(
        default=None, ge=30, le=600
    )
    audit_retention_months: StrictInt | None = Field(default=None, ge=1, le=120)
    task_events_async: StrictBool | None = None
    expected_version: StrictStr | None = None


class SystemSettingsReset(BaseModel):
    """Explicitly remove DB overrides; PATCH null never means reset."""

    model_config = ConfigDict(extra="forbid")

    keys: list[StrictStr] = Field(min_length=1)
    expected_version: StrictStr | None = None

    @field_validator("keys")
    @classmethod
    def _unique_keys(cls, values: list[str]) -> list[str]:
        if len(values) != len(set(values)):
            raise ValueError("keys 不得重复")
        return values
