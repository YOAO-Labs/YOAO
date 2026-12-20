"""Controlled multi-node plugin container deployment queue and remote runner endpoints."""

from __future__ import annotations

import asyncio
from collections.abc import Mapping
import json
from typing import Any, Literal
import uuid

from fastapi import APIRouter, Depends, HTTPException, Request
from pydantic import (
    BaseModel,
    ConfigDict,
    Field,
    StrictBool,
    StrictFloat,
    StrictInt,
    StrictStr,
    model_validator,
)
from sqlalchemy.ext.asyncio import AsyncSession

from app.db.enums import UserRole
from app.deps import get_db, require_plugin_deployer_auth, require_roles
from app.services.audit import AuditAction, AuditService
from app.services.identity_contracts import IdentityActorFacts
from app.services.plugin_deploy_operations import (
    DeployAction,
    DeployPhase,
    DeployerConflict,
    DeployerTargetChanged,
    DeployerUnavailable,
    DeployerValidationError,
    LogStream,
    PluginDeployJobStore,
    build_request_summary,
    plugin_deploy_operations_directory,
    sanitize_job_for_project_admin,
)
from app.services.plugin_image_resolver import (
    ImageResolveError,
    NodeTargetPlatformStore,
    TargetUnsupportedImageError,
    attach_node_target_platform,
    collect_active_registry_ports_by_host,
    enrich_deployer_status_with_db_ports,
    inspect_node_readiness,
    onboard_deployer_node,
    parse_oci_image_reference,
    resolve_oci_image_reference,
    resolve_plugin_target_artifact,
)
from yoao.plugin_artifact_cache import (
    TargetMachineSpec,
    UnsupportedTargetError,
    select_target_artifact,
)

router = APIRouter(
    prefix="/admin/plugin-deployments",
    tags=["admin-plugin-deployments"],
)


class PluginDeployEventOut(BaseModel):
    at: str
    phase: DeployPhase | None = None
    message: str
    kind: Literal["info", "success", "error"]


class PluginDeployLogLineOut(BaseModel):
    seq: int
    at: str
    phase: DeployPhase
    stream: LogStream
    line: str


class PluginDeployGpuSlotOut(BaseModel):
    gpu_resource_id: str
    physical_gpu_uuid: str
    name: str | None = None
    memory_mb: int | None = None


class PluginCatalogImageOut(BaseModel):
    image: str
    repo_tag: str | None = None
    registry_host: str
    repository: str
    tag: str | None = None
    digest: str
    plugin_id: str | None = None
    version: str | None = None
    display_name: str | None = None
    device: str | None = None
    memory_mb: int | None = None
    gpu_memory_mb: int | None = None
    models: list[str] = Field(default_factory=list)
    has_prepare_assets: bool = False
    has_qualification: bool = False
    asset_manifest_sha256: str | None = None
    source: Literal["local", "registry"] = "registry"


class PluginSshTargetOut(BaseModel):
    installation_id: str
    deployment: str | None = None
    ssh_host: str
    ssh_port: int = 22
    ssh_username: str
    expected_host_key_fingerprint: str
    auth_method: Literal["password", "private_key"] = "password"
    runtime_mode: Literal["container", "uv_venv"] = "container"
    host_port: int
    last_verified_at: str | None = None
    host_os: str | None = None
    host_arch: str | None = None
    python_version: str | None = None


class PluginDeployJobOut(BaseModel):
    id: str
    action: DeployAction
    status: Literal["queued", "running", "succeeded", "failed", "interrupted"]
    phase: DeployPhase
    created_at: str
    updated_at: str
    deployment: str
    endpoint_host: str | None = None
    request_summary: dict[str, Any] | None = None
    events: list[PluginDeployEventOut]
    logs: list[PluginDeployLogLineOut] = Field(default_factory=list)
    error: str | None = None
    result: dict[str, Any] | None = None
    requires_inspection: bool = False


class PluginDeployJobDeleteOut(BaseModel):
    deleted: bool = True
    job_id: str


class PluginDeployJobsPruneIn(BaseModel):
    model_config = ConfigDict(extra="forbid")

    statuses: list[Literal["succeeded", "failed", "interrupted"]] = Field(
        default_factory=lambda: ["failed", "interrupted"],
        min_length=1,
        max_length=3,
    )
    deployment: StrictStr | None = Field(default=None, min_length=1, max_length=64)
    job_ids: list[uuid.UUID] | None = Field(default=None, max_length=200)


class PluginDeployJobsPruneOut(BaseModel):
    deleted_count: int
    deleted_ids: list[str]
    skipped_count: int = 0


class PluginDeployerNodeOut(BaseModel):
    deployment: str
    runner_id: str
    endpoint_host: str | None = None
    hostname: str | None = None
    host_os: str | None = None
    host_arch: str | None = None
    python_version: str | None = None
    transport: Literal["local", "http"] = "local"
    online: bool
    available: bool
    reason: str | None = None
    allowed_image_hosts: list[str] = Field(default_factory=list)
    docker_network: str
    allowed_ports: list[int] = Field(default_factory=list)
    occupied_ports: list[int] = Field(default_factory=list)
    free_ports: list[int] = Field(default_factory=list)
    available_gpus: list[PluginDeployGpuSlotOut] = Field(default_factory=list)
    owned_installations: list[str] = Field(default_factory=list)
    ssh_targets: list[PluginSshTargetOut] = Field(default_factory=list)
    docker_insecure_registries: list[str] = Field(default_factory=list)
    docker_available: bool = True
    uv_available: bool = False
    execution_modes: list[Literal["container", "uv_venv"]] = Field(default_factory=list)
    build_enabled: bool = False
    allowed_build_roots: list[str] = Field(default_factory=list)
    allowed_git_hosts: list[str] = Field(default_factory=list)
    build_push_registries: list[str] = Field(default_factory=list)
    catalog_images: list[PluginCatalogImageOut] = Field(default_factory=list)
    requires_inspection: bool = False
    active_job_id: str | None = None
    last_seen_at: str


class PluginDeployerStatusOut(BaseModel):
    available: bool
    reason: str | None = None
    deployment: str | None = None
    runner_id: str | None = None
    endpoint_host: str | None = None
    allowed_image_hosts: list[str] = Field(default_factory=list)
    docker_network: str | None = None
    allowed_ports: list[int] = Field(default_factory=list)
    available_gpus: list[PluginDeployGpuSlotOut] = Field(default_factory=list)
    owned_installations: list[str] = Field(default_factory=list)
    ssh_targets: list[PluginSshTargetOut] = Field(default_factory=list)
    docker_available: bool = False
    uv_available: bool = False
    execution_modes: list[Literal["container", "uv_venv"]] = Field(default_factory=list)
    allowed_build_roots: list[str] = Field(default_factory=list)
    requires_inspection: bool = False
    nodes: list[PluginDeployerNodeOut] = Field(default_factory=list)
    jobs: list[PluginDeployJobOut] = Field(default_factory=list)


class DeployInferenceContainerPayload(BaseModel):
    model_config = ConfigDict(extra="forbid")

    catalog_id: StrictStr | None = Field(default=None, max_length=128)
    name: StrictStr = Field(min_length=1, max_length=255)
    image: StrictStr = Field(min_length=1, max_length=512)
    host_port: StrictInt = Field(ge=1, le=65535)
    cpus: StrictFloat | StrictInt = Field(gt=0, le=256)
    gpu_resource_id: StrictStr | None = Field(
        default=None, min_length=1, max_length=255
    )
    physical_gpu_uuid: StrictStr | None = Field(
        default=None, min_length=1, max_length=128
    )
    prepare_assets: StrictBool = True
    run_qualify: StrictBool = False
    source_tier: Literal["official", "third_party"] = "third_party"


class DeployInferenceUvPayload(BaseModel):
    model_config = ConfigDict(extra="forbid")

    catalog_id: StrictStr | None = Field(default=None, max_length=128)
    name: StrictStr = Field(min_length=1, max_length=255)
    package_path: StrictStr | None = Field(default=None, min_length=1, max_length=512)
    package_url: StrictStr | None = Field(default=None, min_length=1, max_length=2048)
    package_sha256: StrictStr | None = Field(default=None, min_length=64, max_length=64)
    host_port: StrictInt = Field(ge=1, le=65535)
    gpu_resource_id: StrictStr | None = Field(
        default=None, min_length=1, max_length=255
    )
    physical_gpu_uuid: StrictStr | None = Field(
        default=None, min_length=1, max_length=128
    )
    source_tier: Literal["official", "third_party"] = "official"


class ManageInferenceContainerPayload(BaseModel):
    model_config = ConfigDict(extra="forbid")

    installation_id: uuid.UUID
    expected_revision: StrictInt = Field(ge=1)
    expected_launch_identity: dict[str, Any] | None = None
    tail: StrictInt | None = Field(default=None, ge=1, le=500)


class PluginUpdateActiveJobOut(BaseModel):
    id: str
    status: Literal["queued", "running", "succeeded", "failed", "interrupted"]
    phase: str
    trigger: Literal["manual", "scheduled"] = "manual"
    created_at: str


class PluginUpdateLastResultOut(BaseModel):
    job_id: str
    status: Literal[
        "succeeded",
        "no_change",
        "deferred_busy",
        "rolled_back",
        "rollback_failed_halted",
        "failed",
    ]
    message: str
    at: str
    trigger: Literal["manual", "scheduled"] = "manual"
    previous_installation_id: str
    candidate_installation_id: str | None = None


class PluginUpdateSshReauthIn(BaseModel):
    model_config = ConfigDict(extra="forbid")

    auth_method: Literal["password", "private_key"]
    ssh_password: StrictStr | None = Field(default=None, max_length=512)
    ssh_private_key: StrictStr | None = Field(default=None, max_length=16384)
    ssh_passphrase: StrictStr | None = Field(default=None, max_length=512)


class PluginInstallationUpdateStatusOut(BaseModel):
    installation_id: str
    plugin_id: str
    execution_mode: str
    policy: Literal[
        "notify_only",
        "auto_compatible_idle",
        "follow_dev",
        "pinned",
        "external_manual",
    ]
    installed_version: str | None = None
    installed_digest: str | None = None
    running_version: str | None = None
    running_digest: str | None = None
    upstream_available_version: str | None = None
    upstream_digest: str | None = None
    tracked_image_ref: str | None = None
    update_available: bool = False
    change_classification: Literal[
        "none",
        "metadata_only",
        "new_version",
        "tag_digest_drift",
        "incompatible",
    ] = "none"
    compatible: bool = True
    incompatibility_reason: str | None = None
    requires_reconfirmation: bool = False
    reconfirmation_reasons: list[str] = Field(default_factory=list)
    requires_approval: bool = False
    requires_reauth: bool = False
    can_platform_update: bool = True
    can_auto_execute: bool = False
    offline: bool = False
    last_checked_at: str | None = None
    last_successful_check_at: str | None = None
    last_check_error: str | None = None
    is_ssh_managed: bool = False
    recommended_strategy: Literal["blue_green", "drain_and_replace"] = "blue_green"
    interruption_expected: bool = False
    candidate_artifact: str | None = None
    blocked_reasons: list[str] = Field(default_factory=list)
    traffic_halted: bool = False
    active_job: PluginUpdateActiveJobOut | None = None
    last_result: PluginUpdateLastResultOut | None = None
    target_supported: bool = True
    target_unsupported_reason: str | None = None
    supported_targets: list[dict[str, Any]] = Field(default_factory=list)
    superseded_by_installation_id: str | None = None
    supersedes_installation_id: str | None = None


class PluginUpdatesStatusListOut(BaseModel):
    items: list[PluginInstallationUpdateStatusOut] = Field(default_factory=list)
    checked_at: str | None = None


class PluginUpdatesCheckIn(BaseModel):
    model_config = ConfigDict(extra="forbid")

    installation_id: uuid.UUID | None = None
    sync_catalog: StrictBool = True


class PluginUpdatePolicyIn(BaseModel):
    model_config = ConfigDict(extra="forbid")

    policy: Literal[
        "notify_only",
        "auto_compatible_idle",
        "follow_dev",
        "pinned",
        "external_manual",
    ]
    tracked_image_ref: StrictStr | None = Field(default=None, max_length=512)


class PluginUpdateApplyIn(BaseModel):
    model_config = ConfigDict(extra="forbid")

    candidate_image: StrictStr | None = Field(default=None, max_length=512)
    candidate_package_path: StrictStr | None = Field(default=None, max_length=512)
    candidate_package_url: StrictStr | None = Field(default=None, max_length=2048)
    candidate_package_sha256: StrictStr | None = Field(
        default=None, min_length=64, max_length=64
    )
    cutover_strategy: Literal["blue_green", "drain_and_replace"] | None = None
    confirm_interruption: StrictBool = False
    confirm_permission_expansion: StrictBool = False
    allow_incompatible: StrictBool = False
    confirm_strict_approval: StrictBool = False
    defer_when_busy: StrictBool = True
    ssh_reauth: PluginUpdateSshReauthIn | None = None


class DeployInferenceSshPayload(BaseModel):
    model_config = ConfigDict(extra="forbid")

    catalog_id: StrictStr | None = Field(default=None, max_length=128)
    name: StrictStr = Field(min_length=1, max_length=255)
    ssh_host: StrictStr = Field(min_length=1, max_length=254)
    ssh_port: StrictInt = Field(default=22, ge=1, le=65535)
    ssh_username: StrictStr = Field(min_length=1, max_length=64)
    expected_host_key_fingerprint: StrictStr = Field(min_length=10, max_length=128)
    auth_method: Literal["password", "private_key"]
    ssh_password: StrictStr | None = Field(default=None, max_length=512)
    ssh_private_key: StrictStr | None = Field(default=None, max_length=16384)
    ssh_passphrase: StrictStr | None = Field(default=None, max_length=512)
    runtime_mode: Literal["container", "uv_venv"] = "container"
    image: StrictStr | None = Field(default=None, max_length=512)
    package_path: StrictStr | None = Field(default=None, max_length=512)
    package_url: StrictStr | None = Field(default=None, max_length=2048)
    package_sha256: StrictStr | None = Field(default=None, min_length=64, max_length=64)
    host_port: StrictInt = Field(ge=1, le=65535)
    container_port: StrictInt = Field(default=8000, ge=1, le=65535)
    cpus: StrictFloat | StrictInt = Field(default=2, gt=0, le=256)
    gpu_resource_id: StrictStr | None = Field(
        default=None, min_length=1, max_length=255
    )
    gpu_uuid: StrictStr | None = Field(default=None, max_length=128)
    return_probe_url: StrictStr | None = Field(default=None, max_length=512)
    source_tier: Literal["official", "third_party"] = "official"


class ManageInferenceSshPayload(BaseModel):
    model_config = ConfigDict(extra="forbid")

    installation_id: uuid.UUID
    expected_revision: StrictInt | None = Field(default=None, ge=1)
    expected_launch_identity: dict[str, Any] | None = None
    reconcile_job_id: uuid.UUID | None = None
    ssh_host: StrictStr = Field(min_length=1, max_length=254)
    ssh_port: StrictInt = Field(default=22, ge=1, le=65535)
    ssh_username: StrictStr = Field(min_length=1, max_length=64)
    expected_host_key_fingerprint: StrictStr = Field(min_length=10, max_length=128)
    auth_method: Literal["password", "private_key"]
    ssh_password: StrictStr | None = Field(default=None, max_length=512)
    ssh_private_key: StrictStr | None = Field(default=None, max_length=16384)
    ssh_passphrase: StrictStr | None = Field(default=None, max_length=512)
    runtime_mode: Literal["container", "uv_venv"] = "container"
    operation: Literal["logs", "restart", "stop", "uninstall", "reauth_preflight"]
    tail: StrictInt = Field(default=120, ge=1, le=500)


class SshFingerprintProbeIn(BaseModel):
    model_config = ConfigDict(extra="forbid")

    host: StrictStr = Field(min_length=1, max_length=254)
    port: StrictInt = Field(default=22, ge=1, le=65535)


class SshFingerprintProbeOut(BaseModel):
    host: str
    port: int
    key_type: str
    fingerprint: str


class RunnerEphemeralConsumeIn(BaseModel):
    model_config = ConfigDict(extra="forbid")

    deployment: StrictStr = Field(min_length=1, max_length=64)
    action: (
        Literal[
            "deploy_inference_ssh",
            "manage_inference_ssh",
            "update_inference_plugin",
        ]
        | None
    ) = None
    installation_id: uuid.UUID | None = None


class RunnerEphemeralConsumeOut(BaseModel):
    auth_method: Literal["password", "private_key"]
    password: str | None = None
    private_key: str | None = None
    passphrase: str | None = None


SubmitDeployAction = Literal[
    "deploy_inference_container",
    "deploy_inference_uv",
    "deploy_inference_ssh",
    "manage_inference_ssh",
    "start_inference_container",
    "stop_inference_container",
    "retire_inference_container",
    "logs_inference_container",
    "build_plugin_image",
    "deploy_notification_channel_container",
    "start_notification_channel_container",
    "stop_notification_channel_container",
    "retire_notification_channel_container",
]


class BuildPluginImagePayload(BaseModel):
    model_config = ConfigDict(extra="forbid")

    catalog_id: StrictStr | None = Field(default=None, max_length=64)
    source_mode: Literal["official_catalog", "local_source", "git_url"] = (
        "official_catalog"
    )
    source_path: StrictStr | None = Field(default=None, max_length=512)
    git_url: StrictStr | None = Field(default=None, max_length=512)
    git_ref: StrictStr | None = Field(default=None, max_length=128)
    subdir: StrictStr | None = Field(default=None, max_length=255)
    dockerfile: StrictStr | None = Field(default=None, max_length=255)
    target_registry: StrictStr = Field(min_length=1, max_length=255)
    image_repo: StrictStr = Field(min_length=1, max_length=128)
    image_tag: StrictStr = Field(min_length=1, max_length=128)
    device: Literal["cuda", "cpu"] = "cuda"
    base_image: StrictStr | None = Field(default=None, max_length=255)
    push: StrictBool = True
    inject_sdk: StrictBool = True


class DeployNotificationChannelContainerPayload(BaseModel):
    model_config = ConfigDict(extra="forbid")

    catalog_id: StrictStr | None = Field(default=None, min_length=1, max_length=64)
    channel_id: StrictStr | None = Field(default=None, min_length=2, max_length=32)
    display_name: StrictStr | None = Field(default=None, min_length=1, max_length=64)
    image: StrictStr = Field(min_length=1, max_length=512)
    host_port: StrictInt = Field(ge=1, le=65535)
    rate_limit_per_minute: StrictInt = Field(default=60, ge=1, le=600)
    source_tier: Literal["official", "third_party"] = "official"
    config_values: dict[StrictStr, StrictStr] = Field(default_factory=dict)
    secret_values: dict[StrictStr, StrictStr] = Field(default_factory=dict)
    auto_allowlist_host: StrictBool = True


class ManageNotificationChannelContainerPayload(BaseModel):
    model_config = ConfigDict(extra="forbid")

    channel_id: StrictStr = Field(min_length=2, max_length=32)
    expected_revision: StrictInt = Field(ge=1)


class PluginDeployJobSubmission(BaseModel):
    model_config = ConfigDict(extra="forbid")

    action: SubmitDeployAction
    expected_deployment: StrictStr = Field(min_length=1, max_length=128)
    expected_runner_id: StrictStr = Field(min_length=1, max_length=128)
    deploy_inference: DeployInferenceContainerPayload | None = None
    deploy_uv: DeployInferenceUvPayload | None = None
    deploy_ssh: DeployInferenceSshPayload | None = None
    manage_ssh: ManageInferenceSshPayload | None = None
    manage_inference: ManageInferenceContainerPayload | None = None
    build_image: BuildPluginImagePayload | None = None
    deploy_notification_channel: DeployNotificationChannelContainerPayload | None = None
    manage_notification_channel: ManageNotificationChannelContainerPayload | None = None

    @model_validator(mode="after")
    def _validate_payload_match(self) -> PluginDeployJobSubmission:
        populated = {
            "deploy_inference": self.deploy_inference is not None,
            "deploy_uv": self.deploy_uv is not None,
            "deploy_ssh": self.deploy_ssh is not None,
            "manage_ssh": self.manage_ssh is not None,
            "manage_inference": self.manage_inference is not None,
            "build_image": self.build_image is not None,
            "deploy_notification_channel": self.deploy_notification_channel is not None,
            "manage_notification_channel": self.manage_notification_channel is not None,
        }
        expected_field_map = {
            "deploy_inference_container": "deploy_inference",
            "deploy_inference_uv": "deploy_uv",
            "deploy_inference_ssh": "deploy_ssh",
            "manage_inference_ssh": "manage_ssh",
            "start_inference_container": "manage_inference",
            "stop_inference_container": "manage_inference",
            "retire_inference_container": "manage_inference",
            "logs_inference_container": "manage_inference",
            "build_plugin_image": "build_image",
            "deploy_notification_channel_container": "deploy_notification_channel",
            "start_notification_channel_container": "manage_notification_channel",
            "stop_notification_channel_container": "manage_notification_channel",
            "retire_notification_channel_container": "manage_notification_channel",
        }
        expected_field = expected_field_map[self.action]
        if not populated[expected_field] or any(
            is_set for key, is_set in populated.items() if key != expected_field
        ):
            raise ValueError(f"{self.action} requires {expected_field} payload only")
        return self

    def extract_payload(self) -> dict[str, Any]:
        if self.action == "deploy_inference_container":
            assert self.deploy_inference is not None
            return self.deploy_inference.model_dump(mode="json")
        if self.action == "deploy_inference_uv":
            assert self.deploy_uv is not None
            return self.deploy_uv.model_dump(mode="json")
        if self.action == "deploy_inference_ssh":
            assert self.deploy_ssh is not None
            return self.deploy_ssh.model_dump(mode="json")
        if self.action == "manage_inference_ssh":
            assert self.manage_ssh is not None
            return self.manage_ssh.model_dump(mode="json")
        if self.action == "build_plugin_image":
            assert self.build_image is not None
            return self.build_image.model_dump(mode="json")
        if self.action == "deploy_notification_channel_container":
            assert self.deploy_notification_channel is not None
            return self.deploy_notification_channel.model_dump(mode="json")
        if self.action in {
            "start_notification_channel_container",
            "stop_notification_channel_container",
            "retire_notification_channel_container",
        }:
            assert self.manage_notification_channel is not None
            return self.manage_notification_channel.model_dump(mode="json")
        assert self.manage_inference is not None
        return self.manage_inference.model_dump(mode="json")


class ResolvePluginImageIn(BaseModel):
    model_config = ConfigDict(extra="forbid")

    image_ref: StrictStr = Field(min_length=1, max_length=512)
    deployment: StrictStr | None = Field(default=None, min_length=1, max_length=64)
    target_os: StrictStr | None = Field(default=None, min_length=1, max_length=32)
    target_arch: StrictStr | None = Field(default=None, min_length=1, max_length=32)
    target_device: StrictStr | None = Field(default=None, min_length=1, max_length=32)


class ResolvePluginImageOut(BaseModel):
    resolved_image: str
    digest: str
    registry_host: str
    repository: str
    tag: str | None = None
    target_os: str | None = None
    target_arch: str | None = None
    verified_architecture: str | None = None
    supported_targets: list[dict[str, Any]] = Field(default_factory=list)
    source: Literal["registry", "runner_cache"] = "registry"
    plugin_id: str | None = None
    version: str | None = None
    display_name: str | None = None
    device: str | None = None
    memory_mb: int | None = None
    gpu_memory_mb: int | None = None
    models: list[str] = Field(default_factory=list)
    has_prepare_assets: bool = False
    has_qualification: bool = False
    asset_manifest_sha256: str | None = None


class ResolvePluginTargetIn(BaseModel):
    model_config = ConfigDict(extra="forbid")

    plugin_id: StrictStr = Field(min_length=1, max_length=128)
    deployment: StrictStr | None = Field(default=None, min_length=1, max_length=64)
    execution_mode: Literal["container", "uv_venv"] = "container"
    device: StrictStr = Field(default="cpu", min_length=1, max_length=32)
    target_os: StrictStr | None = Field(default=None, min_length=1, max_length=32)
    target_arch: StrictStr | None = Field(default=None, min_length=1, max_length=32)
    python_version: StrictStr | None = Field(default=None, min_length=1, max_length=64)
    image_ref: StrictStr | None = Field(default=None, max_length=512)


class ResolvePluginTargetOut(BaseModel):
    plugin_id: str
    version: str | None = None
    license: str = "Apache-2.0"
    repo_path: str | None = None
    target: dict[str, Any]
    execution_mode: Literal["container", "uv_venv"]
    supported_targets: list[dict[str, Any]] = Field(default_factory=list)
    resolved_image: str | None = None
    digest: str | None = None
    package_url: str | None = None
    package_sha256: str | None = None
    lockfile: str | None = None
    lockfile_sha256: str | None = None
    python_version: str | None = None
    entrypoint: list[str] | None = None
    weights: list[dict[str, Any]] = Field(default_factory=list)


class NodeReadinessCheckItemOut(BaseModel):
    key: str
    label: str
    status: Literal["ok", "warn", "action_required"]
    message: str
    remediation: str | None = None


class NodeReadinessCheckOut(BaseModel):
    deployment: str
    online: bool
    overall_status: Literal["ready", "warning", "action_required"]
    can_auto_onboard: bool = False
    endpoint_host: str | None = None
    checks: list[NodeReadinessCheckItemOut] = Field(default_factory=list)
    suggested_gpu_arbiter_resources_json: str | None = None
    active_db_ports: list[int] = Field(default_factory=list)
    occupied_ports: list[int] = Field(default_factory=list)
    free_ports: list[int] = Field(default_factory=list)
    loopback_allowlist_configured: bool = False


class NodeOnboardOut(BaseModel):
    deployment: str
    actions_taken: list[str] = Field(default_factory=list)
    readiness: NodeReadinessCheckOut


class RunnerGpuSlotIn(BaseModel):
    model_config = ConfigDict(extra="forbid")

    gpu_resource_id: StrictStr = Field(min_length=1, max_length=255)
    physical_gpu_uuid: StrictStr = Field(min_length=1, max_length=128)
    name: StrictStr | None = Field(default=None, max_length=255)
    memory_mb: StrictInt | None = Field(default=None, ge=0, le=1048576)


class RunnerCatalogImageIn(BaseModel):
    model_config = ConfigDict(extra="forbid")

    image: StrictStr = Field(min_length=1, max_length=512)
    repo_tag: StrictStr | None = Field(default=None, max_length=512)
    registry_host: StrictStr = Field(min_length=1, max_length=255)
    repository: StrictStr = Field(min_length=1, max_length=255)
    tag: StrictStr | None = Field(default=None, max_length=128)
    digest: StrictStr = Field(min_length=71, max_length=71)
    plugin_id: StrictStr | None = Field(default=None, max_length=128)
    version: StrictStr | None = Field(default=None, max_length=64)
    display_name: StrictStr | None = Field(default=None, max_length=255)
    device: StrictStr | None = Field(default=None, max_length=32)
    memory_mb: StrictInt | None = Field(default=None, ge=0, le=1048576)
    gpu_memory_mb: StrictInt | None = Field(default=None, ge=0, le=1048576)
    models: list[StrictStr] = Field(default_factory=list, max_length=32)
    has_prepare_assets: StrictBool = False
    has_qualification: StrictBool = False
    asset_manifest_sha256: StrictStr | None = Field(default=None, max_length=128)
    source: Literal["local", "registry"] = "registry"


class RunnerSshTargetIn(BaseModel):
    model_config = ConfigDict(extra="forbid")

    installation_id: uuid.UUID
    ssh_host: StrictStr = Field(min_length=1, max_length=254)
    ssh_port: StrictInt = Field(default=22, ge=1, le=65535)
    ssh_username: StrictStr = Field(min_length=1, max_length=64)
    expected_host_key_fingerprint: StrictStr = Field(min_length=10, max_length=128)
    auth_method: Literal["password", "private_key"] = "password"
    runtime_mode: Literal["container", "uv_venv"] = "container"
    host_port: StrictInt = Field(ge=1, le=65535)
    last_verified_at: StrictStr | None = Field(default=None, max_length=64)
    host_os: StrictStr | None = Field(default=None, max_length=32)
    host_arch: StrictStr | None = Field(default=None, max_length=32)
    python_version: StrictStr | None = Field(default=None, max_length=64)


class RunnerHeartbeatIn(BaseModel):
    model_config = ConfigDict(extra="forbid")

    deployment: StrictStr = Field(min_length=1, max_length=64)
    runner_id: StrictStr = Field(min_length=1, max_length=128)
    endpoint_host: StrictStr | None = Field(default=None, max_length=255)
    hostname: StrictStr | None = Field(default=None, max_length=255)
    host_os: StrictStr | None = Field(default=None, max_length=32)
    host_arch: StrictStr | None = Field(default=None, max_length=32)
    python_version: StrictStr | None = Field(default=None, max_length=64)
    allowed_image_hosts: list[StrictStr] = Field(min_length=1, max_length=64)
    docker_network: StrictStr = Field(min_length=1, max_length=128)
    allowed_ports: list[StrictInt] = Field(min_length=1, max_length=512)
    occupied_ports: list[StrictInt] = Field(default_factory=list, max_length=512)
    available_gpus: list[RunnerGpuSlotIn] = Field(default_factory=list, max_length=64)
    owned_installations: list[StrictStr] = Field(default_factory=list, max_length=512)
    ssh_targets: list[RunnerSshTargetIn] = Field(default_factory=list, max_length=512)
    docker_insecure_registries: list[StrictStr] = Field(
        default_factory=list, max_length=64
    )
    docker_available: StrictBool = True
    uv_available: StrictBool = False
    execution_modes: list[Literal["container", "uv_venv"]] | None = Field(
        default=None, max_length=4
    )
    build_enabled: StrictBool = False
    allowed_build_roots: list[StrictStr] = Field(default_factory=list, max_length=32)
    allowed_git_hosts: list[StrictStr] = Field(default_factory=list, max_length=32)
    build_push_registries: list[StrictStr] = Field(default_factory=list, max_length=32)
    catalog_images: list[RunnerCatalogImageIn] = Field(
        default_factory=list, max_length=100
    )
    recover: StrictBool = False
    acknowledge_jobs: list[uuid.UUID] = Field(default_factory=list, max_length=64)


class RunnerHeartbeatOut(BaseModel):
    ok: bool
    deployment: str
    runner_id: str
    online_nodes: int


class RunnerClaimIn(BaseModel):
    model_config = ConfigDict(extra="forbid")

    deployment: StrictStr = Field(min_length=1, max_length=64)
    runner_id: StrictStr = Field(min_length=1, max_length=128)


class RunnerClaimedJobOut(PluginDeployJobOut):
    runner_id: str
    payload: dict[str, Any]


class RunnerClaimOut(BaseModel):
    job: RunnerClaimedJobOut | None = None


class RunnerLogLineIn(BaseModel):
    model_config = ConfigDict(extra="forbid")

    at: StrictStr | None = Field(default=None, max_length=64)
    phase: DeployPhase | None = None
    stream: LogStream = "stdout"
    line: StrictStr = Field(min_length=1, max_length=2000)


class RunnerProgressIn(BaseModel):
    model_config = ConfigDict(extra="forbid")

    deployment: StrictStr = Field(min_length=1, max_length=64)
    runner_id: StrictStr = Field(min_length=1, max_length=128)
    phase: DeployPhase | None = None
    message: StrictStr | None = Field(default=None, max_length=2000)
    kind: Literal["info", "success", "error"] = "info"
    status: (
        Literal["queued", "running", "succeeded", "failed", "interrupted"] | None
    ) = None
    result: dict[str, Any] | None = None
    error: StrictStr | None = Field(default=None, max_length=2000)
    uncertain: StrictBool = False
    log_lines: list[RunnerLogLineIn] = Field(default_factory=list, max_length=100)


class RunnerReconcileIn(BaseModel):
    model_config = ConfigDict(extra="forbid")

    deployment: StrictStr = Field(min_length=1, max_length=64)
    runner_id: StrictStr = Field(min_length=1, max_length=128)
    verified_clean: StrictBool
    message: StrictStr = Field(min_length=1, max_length=2000)
    result: dict[str, Any] | None = None


def _match_official_catalog_entry(
    catalog_id: str | None,
) -> Any | None:
    from app.services.plugin_catalog_sync import get_cached_official_plugin_catalog

    cleaned_catalog_id = (catalog_id or "").strip().lower()
    if not cleaned_catalog_id:
        return None
    try:
        catalog = get_cached_official_plugin_catalog()
    except Exception:
        return None
    for entry in catalog.items:
        if entry.extension_point != "inference" or entry.source_tier != "official":
            continue
        known_ids = {
            entry.catalog_id.lower(),
            *(pid.lower() for pid in entry.match_plugin_ids),
        }
        if cleaned_catalog_id in known_ids:
            return entry
    return None


def _entry_official_artifact_candidates(
    entry: Any,
) -> tuple[set[str], set[str], set[str]]:
    """Collect (pinned_or_tag_artifacts, pinned_digests, package_sha256s) from a catalog entry and its target_artifacts."""
    import json as _json

    artifacts: set[str] = set()
    digests: set[str] = set()
    pkg_shas: set[str] = set()

    def _add_artifact(val: Any) -> None:
        if not isinstance(val, str) or not val.strip():
            return
        cleaned = val.strip()
        artifacts.add(cleaned)
        if "@sha256:" in cleaned:
            digests.add(cleaned.split("@", 1)[1].lower())

    _add_artifact(getattr(entry, "artifact", None))
    raw_manifest = getattr(entry, "raw_manifest_json", None)
    if isinstance(raw_manifest, str) and raw_manifest.strip():
        try:
            parsed = _json.loads(raw_manifest)
            if isinstance(parsed, dict):
                _add_artifact(parsed.get("artifact"))
        except ValueError:
            pass
    for target in getattr(entry, "target_artifacts", None) or []:
        if hasattr(target, "artifact"):
            _add_artifact(target.artifact)
            psha = getattr(target, "package_sha256", None)
            if isinstance(psha, str) and psha.strip():
                pkg_shas.add(psha.strip().lower())
        elif isinstance(target, Mapping):
            _add_artifact(target.get("artifact"))
            psha = target.get("package_sha256")
            if isinstance(psha, str) and psha.strip():
                pkg_shas.add(psha.strip().lower())
    return artifacts, digests, pkg_shas


def _is_verified_official_catalog_entry(catalog_id: str | None) -> bool:
    return _match_official_catalog_entry(catalog_id) is not None


def _is_verified_official_catalog_artifact(
    catalog_id: str | None,
    image_ref: str | None,
    *,
    raw_image_ref: str | None = None,
) -> bool:
    from app.services.plugin_catalog_sync import get_cached_official_plugin_catalog

    cleaned_image = (image_ref or "").strip()
    cleaned_raw = (raw_image_ref or "").strip()
    if "@sha256:" not in cleaned_image:
        return False
    cleaned_digest = cleaned_image.split("@", 1)[1].lower()
    cleaned_catalog_id = (catalog_id or "").strip().lower()
    try:
        catalog = get_cached_official_plugin_catalog()
    except Exception:
        return False
    for entry in catalog.items:
        if entry.extension_point != "inference" or entry.source_tier != "official":
            continue
        if cleaned_catalog_id:
            known_ids = {
                entry.catalog_id.lower(),
                *(pid.lower() for pid in entry.match_plugin_ids),
            }
            if cleaned_catalog_id not in known_ids:
                continue
        artifacts, digests, _ = _entry_official_artifact_candidates(entry)
        if cleaned_image in artifacts:
            return True
        if cleaned_raw and cleaned_raw in artifacts:
            return True
        if cleaned_catalog_id and cleaned_digest in digests:
            return True
    return False


def _detect_other_official_catalog_artifact_conflict(
    catalog_id: str | None,
    image_ref: str | None,
    *,
    raw_image_ref: str | None = None,
) -> str | None:
    """Return conflicting catalog_id if image_ref matches a different official plugin than catalog_id."""
    from app.services.plugin_catalog_sync import get_cached_official_plugin_catalog

    cleaned_catalog_id = (catalog_id or "").strip().lower()
    cleaned_image = (image_ref or "").strip()
    cleaned_raw = (raw_image_ref or "").strip()
    if not cleaned_catalog_id or (not cleaned_image and not cleaned_raw):
        return None
    cleaned_digest = (
        cleaned_image.split("@", 1)[1].lower() if "@sha256:" in cleaned_image else None
    )
    try:
        catalog = get_cached_official_plugin_catalog()
    except Exception:
        return None
    for entry in catalog.items:
        if entry.extension_point != "inference" or entry.source_tier != "official":
            continue
        known_ids = {
            entry.catalog_id.lower(),
            *(pid.lower() for pid in entry.match_plugin_ids),
        }
        if cleaned_catalog_id in known_ids:
            continue
        artifacts, digests, _ = _entry_official_artifact_candidates(entry)
        if (
            (cleaned_image and cleaned_image in artifacts)
            or (cleaned_raw and cleaned_raw in artifacts)
            or (cleaned_digest and cleaned_digest in digests)
        ):
            return entry.catalog_id
    return None


def _build_catalog_expected_identity(
    catalog_id: str | None,
    *,
    target_os: str | None = None,
    target_arch: str | None = None,
    target_device: str | None = None,
    execution_mode: str | None = None,
    python_version: str | None = None,
) -> dict[str, Any] | None:
    entry = _match_official_catalog_entry(catalog_id)
    if entry is None:
        return None
    expected_ids = sorted(
        {entry.catalog_id, *(str(pid) for pid in (entry.match_plugin_ids or []))}
    )
    identity: dict[str, Any] = {
        "catalog_id": entry.catalog_id,
        "expected_plugin_ids": expected_ids,
        "expected_version": getattr(entry, "version", None),
    }
    if target_os:
        identity["expected_target_os"] = target_os.strip().lower()
    if target_arch:
        identity["expected_target_arch"] = target_arch.strip().lower()
    if target_device:
        identity["expected_target_device"] = target_device.strip().lower()
    if execution_mode:
        identity["expected_execution_mode"] = execution_mode

    selected_target: Any | None = None
    cat_targets = list(getattr(entry, "target_artifacts", None) or [])
    if cat_targets and target_os and target_arch and target_device:
        try:
            selected_target = select_target_artifact(
                [
                    t.model_dump(mode="json") if hasattr(t, "model_dump") else dict(t)
                    for t in cat_targets
                ],
                TargetMachineSpec(
                    os=target_os,
                    arch=target_arch,
                    device=target_device,
                    python_version=python_version,
                    execution_mode=execution_mode,
                ),
                plugin_id=entry.catalog_id,
            )
        except UnsupportedTargetError:
            selected_target = None

    eff_lock_sha = (
        selected_target.lockfile_sha256
        if selected_target is not None and selected_target.lockfile_sha256
        else getattr(entry, "lockfile_sha256", None)
    )
    eff_entrypoint = (
        list(selected_target.entrypoint)
        if selected_target is not None and selected_target.entrypoint
        else getattr(entry, "entrypoint", None)
    )
    eff_pkg_url = (
        selected_target.package_url
        if selected_target is not None and selected_target.package_url
        else None
    )
    eff_pkg_sha = (
        selected_target.package_sha256
        if selected_target is not None and selected_target.package_sha256
        else None
    )
    eff_py = (
        selected_target.python_version
        if selected_target is not None and selected_target.python_version
        else getattr(entry, "python_version", None)
    )
    if eff_lock_sha:
        identity["expected_lockfile_sha256"] = str(eff_lock_sha)
    if eff_entrypoint:
        identity["expected_entrypoint"] = list(eff_entrypoint)
    if eff_pkg_url:
        identity["expected_package_url"] = str(eff_pkg_url)
    if eff_pkg_sha:
        identity["expected_package_sha256"] = str(eff_pkg_sha)
    if eff_py:
        identity["expected_python_version"] = str(eff_py)
    return identity


def get_plugin_deploy_store() -> PluginDeployJobStore:
    return PluginDeployJobStore(plugin_deploy_operations_directory())


@router.get("/status", response_model=PluginDeployerStatusOut)
async def get_plugin_deployer_status(
    db: AsyncSession = Depends(get_db),
    _admin: IdentityActorFacts = Depends(require_roles(UserRole.SUPER_ADMIN)),
) -> PluginDeployerStatusOut:
    store = get_plugin_deploy_store()
    raw_status = store.status()
    active_ports = await collect_active_registry_ports_by_host(db)
    enriched = enrich_deployer_status_with_db_ports(
        raw_status,
        active_ports,
        platform_store_dir=getattr(store, "directory", None),
    )
    return PluginDeployerStatusOut.model_validate(enriched)


async def _call_resolve_oci_image_reference(
    image_ref: str,
    *,
    allowed_image_hosts: list[str],
    cached_images: list[dict[str, Any]],
    target_os: str | None = None,
    target_arch: str | None = None,
    target_device: str | None = None,
) -> dict[str, Any]:
    import inspect

    kwargs: dict[str, Any] = {
        "allowed_image_hosts": allowed_image_hosts,
        "cached_images": cached_images,
    }
    sig = inspect.signature(resolve_oci_image_reference)
    accepts_var_kw = any(
        p.kind == inspect.Parameter.VAR_KEYWORD for p in sig.parameters.values()
    )
    if target_os is not None and (accepts_var_kw or "target_os" in sig.parameters):
        kwargs["target_os"] = target_os
    if target_arch is not None and (accepts_var_kw or "target_arch" in sig.parameters):
        kwargs["target_arch"] = target_arch
    if target_device is not None and (
        accepts_var_kw or "target_device" in sig.parameters
    ):
        kwargs["target_device"] = target_device
    return await resolve_oci_image_reference(image_ref, **kwargs)


@router.post("/resolve-image", response_model=ResolvePluginImageOut)
async def resolve_plugin_image(
    data: ResolvePluginImageIn,
    _admin: IdentityActorFacts = Depends(require_roles(UserRole.SUPER_ADMIN)),
) -> ResolvePluginImageOut:
    store = get_plugin_deploy_store()
    online_nodes = store.online_nodes()
    if not online_nodes:
        raise HTTPException(
            status_code=503,
            detail={
                "error_code": "plugin_deployer_unavailable",
                "message": "当前没有在线部署节点，无法核验镜像源白名单与解析镜像摘要。",
            },
        )
    target_node: dict[str, Any] | None = None
    if data.deployment:
        target_node = next(
            (n for n in online_nodes if n["deployment"] == data.deployment), None
        )
        if target_node is None:
            raise HTTPException(
                status_code=404,
                detail={
                    "error_code": "plugin_deployer_node_not_found",
                    "message": f"目标部署节点 {data.deployment} 未在线或不存在。",
                },
            )
        allowed_hosts = list(target_node["allowed_image_hosts"])
        cached_images = list(target_node.get("catalog_images") or [])
    else:
        allowed_hosts = sorted(
            {h for n in online_nodes for h in n.get("allowed_image_hosts") or []}
        )
        cached_images = [
            item for n in online_nodes for item in (n.get("catalog_images") or [])
        ]

    target_node = attach_node_target_platform(
        target_node, getattr(store, "directory", None)
    )
    resolved_os = data.target_os or (
        str(target_node["host_os"])
        if target_node and isinstance(target_node.get("host_os"), str)
        else None
    )
    resolved_arch = data.target_arch or (
        str(target_node["host_arch"])
        if target_node and isinstance(target_node.get("host_arch"), str)
        else None
    )
    try:
        resolved = await _call_resolve_oci_image_reference(
            data.image_ref,
            allowed_image_hosts=allowed_hosts,
            cached_images=cached_images,
            target_os=resolved_os,
            target_arch=resolved_arch,
            target_device=data.target_device,
        )
    except TargetUnsupportedImageError as exc:
        raise HTTPException(
            status_code=422,
            detail=exc.to_detail(),
        ) from None
    except ImageResolveError as exc:
        raise HTTPException(
            status_code=422,
            detail={
                "error_code": "plugin_image_resolve_failed",
                "message": str(exc),
            },
        ) from None
    return ResolvePluginImageOut.model_validate(resolved)


@router.post("/resolve-target", response_model=ResolvePluginTargetOut)
async def resolve_plugin_target(
    data: ResolvePluginTargetIn,
    _admin: IdentityActorFacts = Depends(require_roles(UserRole.SUPER_ADMIN)),
) -> ResolvePluginTargetOut:
    store = get_plugin_deploy_store()
    online_nodes = store.online_nodes()
    target_node: dict[str, Any] | None = None
    if data.deployment:
        target_node = next(
            (n for n in online_nodes if n["deployment"] == data.deployment), None
        )
        if target_node is None:
            raise HTTPException(
                status_code=404,
                detail={
                    "error_code": "plugin_deployer_node_not_found",
                    "message": f"目标部署节点 {data.deployment} 未在线或不存在。",
                },
            )
    elif online_nodes:
        target_node = online_nodes[0]

    target_node = attach_node_target_platform(
        target_node, getattr(store, "directory", None)
    )
    allowed_hosts = (
        list(target_node.get("allowed_image_hosts") or [])
        if target_node is not None
        else []
    )
    cached_images = (
        list(target_node.get("catalog_images") or []) if target_node is not None else []
    )
    target_spec = TargetMachineSpec(
        os=data.target_os
        or (
            str(target_node["host_os"])
            if target_node and isinstance(target_node.get("host_os"), str)
            else "linux"
        ),
        arch=data.target_arch
        or (
            str(target_node["host_arch"])
            if target_node and isinstance(target_node.get("host_arch"), str)
            else "amd64"
        ),
        device=data.device,
        python_version=data.python_version
        or (
            str(target_node["python_version"])
            if target_node and isinstance(target_node.get("python_version"), str)
            else None
        ),
        execution_mode=data.execution_mode,
    )
    try:
        resolved = await resolve_plugin_target_artifact(
            plugin_id=data.plugin_id,
            target=target_spec,
            image_ref=data.image_ref,
            allowed_image_hosts=allowed_hosts,
            cached_images=cached_images,
        )
    except TargetUnsupportedImageError as exc:
        raise HTTPException(status_code=422, detail=exc.to_detail()) from None
    except ImageResolveError as exc:
        raise HTTPException(
            status_code=422,
            detail={
                "error_code": "plugin_image_resolve_failed",
                "message": str(exc),
            },
        ) from None
    return ResolvePluginTargetOut.model_validate(resolved)


@router.post("/nodes/{deployment}/check", response_model=NodeReadinessCheckOut)
async def check_plugin_deployer_node(
    deployment: str,
    db: AsyncSession = Depends(get_db),
    _admin: IdentityActorFacts = Depends(require_roles(UserRole.SUPER_ADMIN)),
) -> NodeReadinessCheckOut:
    status_data = get_plugin_deploy_store().status()
    node = next(
        (n for n in status_data.get("nodes") or [] if n["deployment"] == deployment),
        None,
    )
    if node is None:
        raise HTTPException(
            status_code=404,
            detail={
                "error_code": "plugin_deployer_node_not_found",
                "message": f"未找到部署节点 {deployment} 的心跳记录。",
            },
        )
    readiness = await inspect_node_readiness(db, node)
    return NodeReadinessCheckOut.model_validate(readiness)


@router.post("/nodes/{deployment}/onboard", response_model=NodeOnboardOut)
async def onboard_plugin_deployer_node(
    deployment: str,
    request: Request,
    db: AsyncSession = Depends(get_db),
    admin: IdentityActorFacts = Depends(require_roles(UserRole.SUPER_ADMIN)),
) -> NodeOnboardOut:
    status_data = get_plugin_deploy_store().status()
    node = next(
        (n for n in status_data.get("nodes") or [] if n["deployment"] == deployment),
        None,
    )
    if node is None:
        raise HTTPException(
            status_code=404,
            detail={
                "error_code": "plugin_deployer_node_not_found",
                "message": f"未找到部署节点 {deployment} 的心跳记录。",
            },
        )
    try:
        actions_taken, readiness = await onboard_deployer_node(
            db, actor_id=admin.id, node=node
        )
    except ValueError as exc:
        await db.rollback()
        raise HTTPException(
            status_code=422,
            detail={
                "error_code": "plugin_deployer_onboard_failed",
                "message": str(exc),
            },
        ) from None

    if actions_taken:
        await AuditService.log(
            db,
            actor=admin,
            action=AuditAction.PLUGIN_ALLOWLIST_UPDATE,
            target_type="plugin_deploy_node",
            target_id=deployment,
            request=request,
            status_code=200,
            detail={
                "deployment": deployment,
                "endpoint_host": node.get("endpoint_host"),
                "actions_taken": actions_taken,
            },
        )
    await db.commit()
    return NodeOnboardOut(
        deployment=deployment,
        actions_taken=actions_taken,
        readiness=NodeReadinessCheckOut.model_validate(readiness),
    )


@router.post("/runners/heartbeat", response_model=RunnerHeartbeatOut)
async def report_plugin_deployer_heartbeat(
    data: RunnerHeartbeatIn,
    _admin: IdentityActorFacts = Depends(require_plugin_deployer_auth),
) -> RunnerHeartbeatOut:
    store = get_plugin_deploy_store()
    try:
        recorded = store.record_node_heartbeat(
            {
                "deployment": data.deployment,
                "runner_id": data.runner_id,
                "endpoint_host": data.endpoint_host,
                "hostname": data.hostname,
                "transport": "http",
                "allowed_image_hosts": list(data.allowed_image_hosts),
                "docker_network": data.docker_network,
                "allowed_ports": list(data.allowed_ports),
                "occupied_ports": list(data.occupied_ports),
                "available_gpus": [
                    slot.model_dump(mode="json") for slot in data.available_gpus
                ],
                "owned_installations": list(data.owned_installations),
                "ssh_targets": [
                    item.model_dump(mode="json") for item in data.ssh_targets
                ],
                "docker_insecure_registries": list(data.docker_insecure_registries),
                "docker_available": data.docker_available,
                "uv_available": data.uv_available,
                "execution_modes": (
                    list(data.execution_modes)
                    if data.execution_modes is not None
                    else None
                ),
                "build_enabled": data.build_enabled,
                "allowed_build_roots": list(data.allowed_build_roots),
                "allowed_git_hosts": list(data.allowed_git_hosts),
                "build_push_registries": list(data.build_push_registries),
                "catalog_images": [
                    item.model_dump(mode="json") for item in data.catalog_images
                ],
            },
            recover=data.recover,
            acknowledge_jobs=[str(item) for item in data.acknowledge_jobs],
        )
        platform_store = NodeTargetPlatformStore(store.directory)
        if data.host_os or data.host_arch or data.python_version:
            platform_store.write(
                data.deployment,
                host_os=data.host_os,
                host_arch=data.host_arch,
                python_version=data.python_version,
            )
        for ssh_item in data.ssh_targets:
            if ssh_item.host_os or ssh_item.host_arch or ssh_item.python_version:
                platform_store.write_ssh_target_platform(
                    str(ssh_item.installation_id),
                    host_os=ssh_item.host_os,
                    host_arch=ssh_item.host_arch,
                    python_version=ssh_item.python_version,
                )
    except DeployerValidationError as exc:
        raise HTTPException(
            status_code=422,
            detail={
                "error_code": "plugin_deployer_heartbeat_invalid",
                "message": str(exc),
            },
        ) from None
    except (OSError, ValueError):
        raise HTTPException(
            status_code=503,
            detail={
                "error_code": "plugin_deployer_queue_error",
                "message": "插件部署节点队列异常，无法写入心跳。",
            },
        ) from None
    return RunnerHeartbeatOut(
        ok=True,
        deployment=recorded["deployment"],
        runner_id=recorded["runner_id"],
        online_nodes=len(store.online_nodes()),
    )


@router.post("/runners/claim", response_model=RunnerClaimOut)
async def claim_plugin_deploy_job(
    data: RunnerClaimIn,
    _admin: IdentityActorFacts = Depends(require_plugin_deployer_auth),
) -> RunnerClaimOut:
    store = get_plugin_deploy_store()
    try:
        job = store.claim_next_job(
            deployment=data.deployment,
            runner_id=data.runner_id,
        )
    except DeployerValidationError as exc:
        raise HTTPException(status_code=422, detail=str(exc)) from None
    except DeployerTargetChanged:
        raise HTTPException(
            status_code=409,
            detail={
                "error_code": "plugin_deployer_target_changed",
                "message": "部署节点未注册心跳或 runner_id 不匹配，请先上报心跳。",
            },
        ) from None
    except (OSError, ValueError):
        raise HTTPException(
            status_code=503, detail="插件部署队列异常，无法领取任务。"
        ) from None
    return RunnerClaimOut(
        job=RunnerClaimedJobOut.model_validate(job) if job is not None else None
    )


@router.post("/runners/jobs/{job_id}/progress", response_model=PluginDeployJobOut)
async def report_plugin_deploy_job_progress(
    job_id: uuid.UUID,
    data: RunnerProgressIn,
    _admin: IdentityActorFacts = Depends(require_plugin_deployer_auth),
) -> PluginDeployJobOut:
    store = get_plugin_deploy_store()
    try:
        updated = store.append_progress(
            job_id=str(job_id),
            deployment=data.deployment,
            runner_id=data.runner_id,
            phase=data.phase,
            message=data.message,
            kind=data.kind,
            status=data.status,
            result=data.result,
            error=data.error,
            uncertain=data.uncertain,
            log_lines=[item.model_dump(mode="json") for item in data.log_lines],
        )
    except FileNotFoundError:
        raise HTTPException(status_code=404, detail="插件部署任务不存在") from None
    except DeployerTargetChanged:
        raise HTTPException(
            status_code=409,
            detail={
                "error_code": "plugin_deployer_target_changed",
                "message": "任务不属于当前部署节点或 runner_id 不匹配。",
            },
        ) from None
    except (OSError, ValueError, KeyError, TypeError):
        raise HTTPException(
            status_code=503, detail="插件部署队列异常，无法写入任务进度。"
        ) from None
    _sync_update_state_on_job_progress(store, updated)
    return PluginDeployJobOut.model_validate(updated)


def _sync_update_state_on_job_progress(
    store: PluginDeployJobStore, job: Mapping[str, Any]
) -> None:
    if job.get("action") != "update_inference_plugin":
        return
    status = str(job.get("status") or "")
    if status not in {"succeeded", "failed", "interrupted"}:
        return
    payload = job.get("payload") if isinstance(job.get("payload"), Mapping) else {}
    inst_id = str(payload.get("installation_id") or "").strip()
    if not inst_id:
        return
    from app.services.plugin_update_service import (
        PluginUpdateStateStore,
        derive_last_result_from_job,
    )

    state_store = PluginUpdateStateStore(store.directory)
    derived = derive_last_result_from_job(job, None)
    if derived is None:
        return
    res = job.get("result") if isinstance(job.get("result"), Mapping) else {}
    outcome_status = derived["status"]
    halted = outcome_status == "rollback_failed_halted" or bool(
        res.get("traffic_halted")
    )
    cand_id = derived.get("candidate_installation_id")
    state_store.record_cutover_outcome(
        inst_id,
        job_id=str(job["id"]),
        status=outcome_status,
        message=str(derived["message"]),
        trigger="scheduled" if payload.get("trigger") == "scheduled" else "manual",
        candidate_installation_id=cand_id,
        traffic_halted=halted,
        carry_to_candidate=(outcome_status == "succeeded" and bool(cand_id)),
    )


@router.get("/runners/pending-inspection", include_in_schema=False)
async def list_runner_pending_inspection_jobs(
    deployment: str,
    _admin: IdentityActorFacts = Depends(require_plugin_deployer_auth),
) -> dict[str, Any]:
    store = get_plugin_deploy_store()
    try:
        pending = store.pending_inspection_jobs(deployment=deployment)
    except DeployerValidationError as exc:
        raise HTTPException(status_code=422, detail=str(exc)) from None
    return {
        "deployment": deployment,
        "jobs": [
            {
                "id": item["id"],
                "action": item["action"],
                "status": item["status"],
                "phase": item["phase"],
                "deployment": item["deployment"],
                "runner_id": item["runner_id"],
                "requires_inspection": bool(item.get("requires_inspection")),
                "payload": {
                    k: v
                    for k, v in (item.get("payload") or {}).items()
                    if k
                    not in {
                        "encrypted_secrets",
                        "secret_values",
                        "ephemeral_credential_id",
                        "ssh_password",
                        "ssh_private_key",
                        "ssh_passphrase",
                    }
                },
                "result": item.get("result"),
            }
            for item in pending
        ],
    }


@router.post("/runners/jobs/{job_id}/reconcile", include_in_schema=False)
async def reconcile_runner_interrupted_job(
    job_id: uuid.UUID,
    data: RunnerReconcileIn,
    _admin: IdentityActorFacts = Depends(require_plugin_deployer_auth),
) -> PluginDeployJobOut:
    store = get_plugin_deploy_store()
    try:
        updated = store.reconcile_job(
            job_id=str(job_id),
            deployment=data.deployment,
            runner_id=data.runner_id,
            message=data.message,
            verified_clean=data.verified_clean,
            result=data.result,
        )
    except FileNotFoundError:
        raise HTTPException(status_code=404, detail="插件部署任务不存在") from None
    except DeployerTargetChanged:
        raise HTTPException(
            status_code=409,
            detail={
                "error_code": "plugin_deployer_target_changed",
                "message": "部署节点未注册心跳或 runner_id 不匹配。",
            },
        ) from None
    except DeployerValidationError as exc:
        raise HTTPException(status_code=422, detail=str(exc)) from None
    _sync_update_state_on_job_progress(store, updated)
    return PluginDeployJobOut.model_validate(updated)


class RunnerInstallationInFlightOut(BaseModel):
    installation_id: str
    registry_id: str
    status: str
    revision: int
    idle: bool
    in_flight_jobs: int
    quiescence_reason: str | None = None


class RunnerCandidateSmokeIn(BaseModel):
    model_config = ConfigDict(extra="forbid")

    previous_installation_id: uuid.UUID | None = None


class RunnerCandidateSmokeOut(BaseModel):
    ok: bool
    installation_id: str
    registry_id: str
    liveness_ok: bool
    fixed_sample_ok: bool
    shape_count: int = 0
    model_version: str | None = None


class RunnerCutoverIn(BaseModel):
    model_config = ConfigDict(extra="forbid")

    previous_installation_id: uuid.UUID
    candidate_installation_id: uuid.UUID
    retire_previous_when_quiescent: StrictBool = True
    job_id: uuid.UUID | None = None
    previous_expected_revision: StrictInt | None = Field(default=None, ge=1)
    candidate_expected_revision: StrictInt | None = Field(default=None, ge=1)


class RunnerCutoverOut(BaseModel):
    previous_installation_id: str
    candidate_installation_id: str
    migrated_project_ids: list[str] = Field(default_factory=list)
    replaced_primary_bindings: int = 0
    previous_status: str
    previous_revision: int
    previous_retired: bool
    job_id: str | None = None
    already_committed: bool = False


class RunnerCutoverStatusOut(BaseModel):
    committed: bool
    evidence_consistent: bool
    cutover_result: RunnerCutoverOut | None = None
    previous_status: str | None = None
    previous_revision: int | None = None
    candidate_status: str | None = None
    candidate_revision: int | None = None
    previous_referenced_project_ids: list[str] = Field(default_factory=list)
    candidate_referenced_project_ids: list[str] = Field(default_factory=list)
    message: str | None = None


async def _inspect_installation_in_flight(
    db: AsyncSession, installation_id: uuid.UUID
) -> RunnerInstallationInFlightOut:
    from sqlalchemy import text
    from app.config import settings
    from app.services import learning_registry_usage
    from app.services.inference_topology_data import InferenceTopologyData
    from app.services.ml_routing.authority import RoutingAuthority
    from yoao_inference_contract.routing import RoutingUnavailable

    topology = InferenceTopologyData(db)
    inst = await topology.get_plugin_installation(installation_id)
    if inst is None:
        raise HTTPException(
            status_code=404, detail={"error_code": "plugin_installation_not_found"}
        )
    try:
        cnt = await db.scalar(
            text(
                "SELECT yoao_jobs_v1.count_running_registry_predictions(CAST(:rid AS uuid))"
            ),
            {"rid": inst.registry_id},
        )
        running_batch = int(cnt or 0)
    except HTTPException:
        raise
    except Exception as exc:
        raise HTTPException(
            status_code=503,
            detail={
                "error_code": "plugin_in_flight_check_failed",
                "message": f"无法查询在途推理作业计数，拒绝按零在途放行：{exc}",
            },
        ) from None

    try:
        usage = await learning_registry_usage.registry_usage(db, inst.registry_id)
        frozen_exec = int(usage.frozen_executions or 0)
    except HTTPException:
        raise
    except Exception as exc:
        raise HTTPException(
            status_code=503,
            detail={
                "error_code": "plugin_registry_usage_check_failed",
                "message": f"无法查询登记使用量与冻结任务，拒绝按零在途放行：{exc}",
            },
        ) from None

    quiescence_reason: str | None = None
    routing_busy = 0
    try:
        q = await RoutingAuthority().quiescence(inst.registry_id)
        if q.status == "rejected":
            quiescence_reason = str(q.reason or "member_not_quiescent")
            if quiescence_reason == "member_not_quiescent":
                routing_busy = 1
    except RoutingUnavailable as exc:
        if settings.inference_routing_url.strip():
            raise HTTPException(
                status_code=503,
                detail={
                    "error_code": "plugin_routing_quiescence_check_failed",
                    "message": f"路由权威排空状态查询失败，拒绝按零在途放行：{exc}",
                },
            ) from None
    except HTTPException:
        raise
    except Exception as exc:
        raise HTTPException(
            status_code=503,
            detail={
                "error_code": "plugin_routing_quiescence_check_failed",
                "message": f"路由权威排空状态查询异常，拒绝按零在途放行：{exc}",
            },
        ) from None

    in_flight = running_batch + frozen_exec + routing_busy
    return RunnerInstallationInFlightOut(
        installation_id=str(installation_id),
        registry_id=str(inst.registry_id),
        status=inst.installation.status,
        revision=inst.installation.revision,
        idle=(in_flight == 0),
        in_flight_jobs=in_flight,
        quiescence_reason=quiescence_reason,
    )


@router.get(
    "/runners/installations/{installation_id}/in-flight",
    include_in_schema=False,
    response_model=RunnerInstallationInFlightOut,
)
async def check_runner_installation_in_flight(
    installation_id: uuid.UUID,
    db: AsyncSession = Depends(get_db),
    _admin: IdentityActorFacts = Depends(require_plugin_deployer_auth),
) -> RunnerInstallationInFlightOut:
    return await _inspect_installation_in_flight(db, installation_id)


_FIXED_SAMPLE_PNG_DATA_URI = (
    "data:image/png;base64,"
    "iVBORw0KGgoAAAANSUhEUgAAAAgAAAAICAIAAABLbSncAAAAEElEQVR4nGP8z8AARwzEcAQAzL4B+d7m4eAAAAAASUVORK5CYII="
)


@router.post(
    "/runners/installations/{installation_id}/fixed-sample-smoke",
    include_in_schema=False,
    response_model=RunnerCandidateSmokeOut,
)
async def run_runner_installation_fixed_sample_smoke(
    installation_id: uuid.UUID,
    _data: RunnerCandidateSmokeIn,
    db: AsyncSession = Depends(get_db),
    _admin: IdentityActorFacts = Depends(require_plugin_deployer_auth),
) -> RunnerCandidateSmokeOut:
    import base64
    from app.services.inference_backend_control import backend_control_service
    from app.services.inference_model_execution import model_execution_port
    from app.services.inference_topology_data import InferenceTopologyData
    from app.services.prediction_shapes import to_internal_shape
    from yoao_inference_contract.execution import (
        FrozenModelOperation,
        ModelExecutionError,
        thaw_json,
    )

    topology = InferenceTopologyData(db)
    inst = await topology.get_plugin_installation(installation_id)
    if inst is None:
        raise HTTPException(
            status_code=404, detail={"error_code": "plugin_installation_not_found"}
        )
    if inst.installation.status != "active":
        raise HTTPException(
            status_code=409,
            detail={
                "error_code": "plugin_candidate_not_active",
                "message": "候选实例尚未完成激活，无法执行探活与固定样本真实推理。",
            },
        )
    ctrl = backend_control_service(db)
    healthy = await ctrl.check_health(inst.registry_id)
    await db.commit()
    if not healthy:
        raise HTTPException(
            status_code=422,
            detail={
                "error_code": "plugin_candidate_liveness_failed",
                "message": "候选实例独立平台探活未通过。",
            },
        )

    declared_models = list(inst.installation.manifest.models or [])
    primary_model = declared_models[0] if declared_models else None
    predict_ctx: dict[str, Any] = {}
    if primary_model is not None:
        predict_ctx["model_id"] = primary_model.id
        if primary_model.task:
            predict_ctx["task"] = primary_model.task

    sample_url = _FIXED_SAMPLE_PNG_DATA_URI
    uploaded_key: str | None = None
    uploaded_bucket: str | None = None
    try:
        from app.services.storage import storage_service

        png_bytes = base64.b64decode(_FIXED_SAMPLE_PNG_DATA_URI.split(",", 1)[1])
        uploaded_bucket = storage_service.bucket
        uploaded_key = f"_plugin_update_smoke/{installation_id}/{uuid.uuid4().hex}.png"
        await asyncio.to_thread(
            storage_service.client.put_object,
            Bucket=uploaded_bucket,
            Key=uploaded_key,
            Body=png_bytes,
            ContentType="image/png",
        )
        sample_url = storage_service.generate_download_url(
            uploaded_key, bucket=uploaded_bucket, audience="ml"
        )
    except Exception:
        uploaded_key = None
        sample_url = _FIXED_SAMPLE_PNG_DATA_URI

    smoke_task_id = f"fixed-sample-{installation_id}"
    try:
        smoke_request = FrozenModelOperation(
            request_id=uuid.uuid4(),
            operation="batch_predict",
            task_inputs=({"id": smoke_task_id, "file_path": sample_url},),
            context=predict_ctx or None,
            project_id=None,
            requested_registry_id=inst.registry_id,
            requested_pool_id=None,
            endpoint_registry_id=None,
            required_instance_id=inst.registry_id,
            route_owner=f"plugin-update-smoke:{installation_id}",
            route_operation="backend_http",
        )
        execution = await model_execution_port(db).execute(smoke_request)
    except HTTPException:
        raise
    except ModelExecutionError as exc:
        detail = thaw_json(exc.failure.detail) if exc.failure.detail else str(exc)
        raise HTTPException(
            status_code=422,
            detail={
                "error_code": "plugin_candidate_fixed_sample_failed",
                "message": f"候选实例固定样本真实推理请求失败：{detail}",
            },
        ) from None
    except Exception as exc:
        raise HTTPException(
            status_code=422,
            detail={
                "error_code": "plugin_candidate_fixed_sample_failed",
                "message": f"候选实例固定样本真实推理请求失败：{exc}",
            },
        ) from None
    finally:
        if uploaded_key and uploaded_bucket:
            try:
                from app.services.storage import storage_service

                await asyncio.to_thread(
                    storage_service.client.delete_object,
                    Bucket=uploaded_bucket,
                    Key=uploaded_key,
                )
            except Exception:
                pass

    results_list = list(execution.results or ())
    if len(results_list) != 1:
        raise HTTPException(
            status_code=422,
            detail={
                "error_code": "plugin_candidate_fixed_sample_malformed",
                "message": "候选实例固定样本推理返回的样本结果条数不匹配。",
            },
        )
    first_item = results_list[0]
    raw_shapes = thaw_json(first_item.result)
    if not isinstance(raw_shapes, list):
        raise HTTPException(
            status_code=422,
            detail={
                "error_code": "plugin_candidate_fixed_sample_malformed",
                "message": "候选实例固定样本推理结果 result 必须为标注列表。",
            },
        )
    for shape in raw_shapes:
        if not isinstance(shape, dict):
            raise HTTPException(
                status_code=422,
                detail={
                    "error_code": "plugin_candidate_fixed_sample_malformed",
                    "message": "候选实例固定样本推理包含非法 shape 对象。",
                },
            )
        normalized = to_internal_shape(dict(shape))
        if not normalized:
            raise HTTPException(
                status_code=422,
                detail={
                    "error_code": "plugin_candidate_fixed_sample_malformed",
                    "message": "候选实例固定样本推理返回的几何标注无法通过协议校验。",
                },
            )
    score = first_item.score
    if score is not None and (
        isinstance(score, bool)
        or not isinstance(score, (int, float))
        or not (0.0 <= float(score) <= 1.0)
    ):
        raise HTTPException(
            status_code=422,
            detail={
                "error_code": "plugin_candidate_fixed_sample_malformed",
                "message": "候选实例固定样本推理返回的置信度 score 超出 [0, 1] 范围。",
            },
        )
    return RunnerCandidateSmokeOut(
        ok=True,
        installation_id=str(installation_id),
        registry_id=str(inst.registry_id),
        liveness_ok=True,
        fixed_sample_ok=True,
        shape_count=len(raw_shapes),
        model_version=(
            str(first_item.model_version)
            if isinstance(first_item.model_version, str)
            else None
        ),
    )


async def _find_committed_cutover_record(
    db: AsyncSession,
    *,
    job_id: uuid.UUID | None,
    previous_installation_id: uuid.UUID | None = None,
    candidate_installation_id: uuid.UUID | None = None,
) -> dict[str, Any] | None:
    from sqlalchemy import select
    from app.db.models.audit_log import AuditLog

    stmt = select(AuditLog.detail_json).where(
        AuditLog.action == "ml_plugin_installation.update_cutover",
        AuditLog.status_code == 200,
    )
    if job_id is not None:
        stmt = stmt.where(AuditLog.detail_json["job_id"].astext == str(job_id))
    elif previous_installation_id is not None and candidate_installation_id is not None:
        stmt = stmt.where(
            AuditLog.detail_json["previous_installation_id"].astext
            == str(previous_installation_id),
            AuditLog.detail_json["candidate_installation_id"].astext
            == str(candidate_installation_id),
        )
    else:
        return None
    stmt = stmt.order_by(AuditLog.id.desc()).limit(1)
    row = await db.scalar(stmt)
    return dict(row) if isinstance(row, Mapping) else None


async def _pool_referenced_project_ids(
    db: AsyncSession, pool_id: uuid.UUID | None
) -> list[str]:
    from sqlalchemy import text

    if pool_id is None:
        return []
    rows = await db.execute(
        text(
            "SELECT DISTINCT pid FROM ("
            "  SELECT project_id::text AS pid FROM public.project_ml_backend_pool"
            "  WHERE pool_id = CAST(:pool_id AS uuid) AND enabled = true"
            "  UNION"
            "  SELECT id::text AS pid FROM public.projects"
            "  WHERE ml_backend_pool_id = CAST(:pool_id AS uuid)"
            ") AS refs ORDER BY pid"
        ),
        {"pool_id": pool_id},
    )
    return [str(r[0]) for r in rows.all() if r and r[0] is not None]


def _cutover_out_from_committed_detail(
    detail: Mapping[str, Any], *, already_committed: bool = True
) -> RunnerCutoverOut:
    return RunnerCutoverOut(
        previous_installation_id=str(detail["previous_installation_id"]),
        candidate_installation_id=str(detail["candidate_installation_id"]),
        migrated_project_ids=[
            str(pid) for pid in (detail.get("migrated_project_ids") or [])
        ],
        replaced_primary_bindings=int(detail.get("replaced_primary_bindings") or 0),
        previous_status=str(detail.get("previous_status") or "disabled"),
        previous_revision=int(detail.get("previous_revision") or 1),
        previous_retired=bool(detail.get("previous_retired", False)),
        job_id=(str(detail["job_id"]) if detail.get("job_id") else None),
        already_committed=already_committed,
    )


@router.get(
    "/runners/installations/cutover-status",
    include_in_schema=False,
    response_model=RunnerCutoverStatusOut,
)
async def get_runner_plugin_cutover_status(
    previous_installation_id: uuid.UUID,
    candidate_installation_id: uuid.UUID,
    job_id: uuid.UUID | None = None,
    db: AsyncSession = Depends(get_db),
    _admin: IdentityActorFacts = Depends(require_plugin_deployer_auth),
) -> RunnerCutoverStatusOut:
    from app.services.inference_topology_data import InferenceTopologyData

    topology = InferenceTopologyData(db)
    prev = await topology.get_plugin_installation(previous_installation_id)
    cand = await topology.get_plugin_installation(candidate_installation_id)
    old_pool = (
        await topology.pool_for_registry(prev.registry_id) if prev is not None else None
    )
    new_pool = (
        await topology.pool_for_registry(cand.registry_id) if cand is not None else None
    )
    prev_refs = await _pool_referenced_project_ids(
        db, old_pool.id if old_pool is not None else None
    )
    cand_refs = await _pool_referenced_project_ids(
        db, new_pool.id if new_pool is not None else None
    )

    committed_detail = await _find_committed_cutover_record(
        db,
        job_id=job_id,
        previous_installation_id=previous_installation_id,
        candidate_installation_id=candidate_installation_id,
    )
    if committed_detail is not None:
        matches_pair = str(
            committed_detail.get("previous_installation_id") or ""
        ) == str(previous_installation_id) and str(
            committed_detail.get("candidate_installation_id") or ""
        ) == str(candidate_installation_id)
        if not matches_pair:
            return RunnerCutoverStatusOut(
                committed=False,
                evidence_consistent=False,
                previous_status=prev.installation.status if prev else None,
                previous_revision=prev.installation.revision if prev else None,
                candidate_status=cand.installation.status if cand else None,
                candidate_revision=cand.installation.revision if cand else None,
                previous_referenced_project_ids=prev_refs,
                candidate_referenced_project_ids=cand_refs,
                message="已提交切流记录与当前作业原/候选实例身份不一致，禁止自动清理或重切。",
            )
        cut_out = _cutover_out_from_committed_detail(
            committed_detail, already_committed=True
        )
        return RunnerCutoverStatusOut(
            committed=True,
            evidence_consistent=True,
            cutover_result=cut_out,
            previous_status=prev.installation.status
            if prev
            else cut_out.previous_status,
            previous_revision=prev.installation.revision
            if prev
            else cut_out.previous_revision,
            candidate_status=cand.installation.status if cand else None,
            candidate_revision=cand.installation.revision if cand else None,
            previous_referenced_project_ids=prev_refs,
            candidate_referenced_project_ids=cand_refs,
            message="平台已确认该切流事务提交成功。",
        )

    evidence_consistent = len(cand_refs) == 0
    return RunnerCutoverStatusOut(
        committed=False,
        evidence_consistent=evidence_consistent,
        cutover_result=None,
        previous_status=prev.installation.status if prev else None,
        previous_revision=prev.installation.revision if prev else None,
        candidate_status=cand.installation.status if cand else None,
        candidate_revision=cand.installation.revision if cand else None,
        previous_referenced_project_ids=prev_refs,
        candidate_referenced_project_ids=cand_refs,
        message=(
            "平台确认该切流未提交且候选实例未被任何项目引用。"
            if evidence_consistent
            else "未找到已提交切流记录，但候选实例已被项目引用，证据不一致，保留双方实例。"
        ),
    )


@router.post(
    "/runners/installations/cutover",
    include_in_schema=False,
    response_model=RunnerCutoverOut,
)
async def cutover_runner_plugin_installation(
    data: RunnerCutoverIn,
    request: Request,
    db: AsyncSession = Depends(get_db),
    admin: IdentityActorFacts = Depends(require_plugin_deployer_auth),
) -> RunnerCutoverOut:
    from sqlalchemy import text
    from sqlalchemy.exc import DBAPIError
    from app.api.v1.admin_plugin_installations import (
        _cleanup_singleton_pool_for_retired_plugin,
    )
    from app.services import learning_registry_usage
    from app.services.inference_topology_data import InferenceTopologyData

    if data.previous_installation_id == data.candidate_installation_id:
        raise HTTPException(
            status_code=422,
            detail={
                "error_code": "plugin_cutover_same_identity",
                "message": "候选实例必须使用全新安装身份，禁止复用原 installation_id。",
            },
        )

    if data.job_id is not None:
        existing_cutover = await _find_committed_cutover_record(db, job_id=data.job_id)
        if existing_cutover is not None:
            if str(existing_cutover.get("previous_installation_id") or "") != str(
                data.previous_installation_id
            ) or str(existing_cutover.get("candidate_installation_id") or "") != str(
                data.candidate_installation_id
            ):
                raise HTTPException(
                    status_code=409,
                    detail={
                        "error_code": "plugin_cutover_job_id_conflict",
                        "message": "该作业 ID 已存在指向不同实例对的已提交切流记录。",
                    },
                )
            return _cutover_out_from_committed_detail(
                existing_cutover, already_committed=True
            )

    topology = InferenceTopologyData(db)
    prev = await topology.get_plugin_installation(data.previous_installation_id)
    cand = await topology.get_plugin_installation(data.candidate_installation_id)
    if prev is None or cand is None:
        raise HTTPException(
            status_code=404, detail={"error_code": "plugin_installation_not_found"}
        )

    old_pool = await topology.pool_for_registry(prev.registry_id)
    new_pool = await topology.pool_for_registry(cand.registry_id)
    pool_ids_to_lock = sorted(
        {p.id for p in (old_pool, new_pool) if p is not None},
        key=lambda item: str(item),
    )
    if pool_ids_to_lock:
        for pid in pool_ids_to_lock:
            locked = await db.scalar(
                text(
                    "SELECT pg_catalog.pg_try_advisory_xact_lock("
                    "pg_catalog.hashtext('yoao_plugin_pool_cutover'), "
                    "pg_catalog.hashtext(CAST(:pid AS text)))"
                ),
                {"pid": str(pid)},
            )
            if not locked:
                await db.rollback()
                raise HTTPException(
                    status_code=409,
                    detail={
                        "error_code": "plugin_cutover_concurrent_conflict",
                        "message": "服务池正被其他切流或改绑事务锁定，请稍后重试。",
                    },
                )

    prev = await topology.get_plugin_installation(data.previous_installation_id)
    cand = await topology.get_plugin_installation(data.candidate_installation_id)
    if prev is None or cand is None:
        raise HTTPException(
            status_code=404, detail={"error_code": "plugin_installation_not_found"}
        )
    if cand.installation.status != "active":
        raise HTTPException(
            status_code=409,
            detail={
                "error_code": "plugin_candidate_not_active",
                "message": "候选实例未处于 active 状态，禁止切换流量与项目绑定。",
            },
        )
    if (
        data.previous_expected_revision is not None
        and prev.installation.revision != data.previous_expected_revision
    ):
        raise HTTPException(
            status_code=409,
            detail={
                "error_code": "plugin_cutover_revision_conflict",
                "message": (
                    f"原实例修订已变更（expected={data.previous_expected_revision}, "
                    f"actual={prev.installation.revision}），已拒绝过期切流。"
                ),
            },
        )
    if (
        data.candidate_expected_revision is not None
        and cand.installation.revision != data.candidate_expected_revision
    ):
        raise HTTPException(
            status_code=409,
            detail={
                "error_code": "plugin_cutover_revision_conflict",
                "message": (
                    f"候选实例修订已变更（expected={data.candidate_expected_revision}, "
                    f"actual={cand.installation.revision}），已拒绝过期切流。"
                ),
            },
        )

    prev_inflight = await _inspect_installation_in_flight(
        db, data.previous_installation_id
    )
    try:
        usage = await learning_registry_usage.registry_usage(db, prev.registry_id)
    except HTTPException:
        raise
    except Exception as exc:
        raise HTTPException(
            status_code=503,
            detail={
                "error_code": "plugin_registry_usage_check_failed",
                "message": f"无法核实原实例登记使用量，已中止切流：{exc}",
            },
        ) from None

    old_pool = await topology.pool_for_registry(prev.registry_id)
    new_pool = await topology.pool_for_registry(cand.registry_id)
    if new_pool is not None:
        cand_members = await topology.pool_members(new_pool.id)
        cand_member = next(
            (m for m in cand_members if m.registry_id == cand.registry_id), None
        )
        if cand_member is not None and cand_member.traffic_state != "active":
            await topology.resume_member(new_pool.id, cand.registry_id)
        if (
            new_pool.legacy_instance_id == cand.registry_id
            and new_pool.capability_fingerprint is not None
            and not new_pool.enabled
        ):
            await topology.patch_pool(new_pool.id, {"enabled": True})
            new_pool = await topology.pool_for_registry(cand.registry_id)

    migrated_project_ids: list[str] = []
    replaced_primary = 0
    try:
        if old_pool is not None and new_pool is not None and old_pool.id != new_pool.id:
            mig_raw = await db.scalar(
                text(
                    "SELECT yoao_inference_topology_v1.migrate_plugin_project_pool_bindings("
                    "CAST(:old_pool AS uuid), CAST(:new_pool AS uuid))"
                ),
                {"old_pool": old_pool.id, "new_pool": new_pool.id},
            )
            mig_obj = (
                json.loads(mig_raw)
                if isinstance(mig_raw, str)
                else (dict(mig_raw) if isinstance(mig_raw, Mapping) else {})
            )
            migrated_project_ids = [
                str(pid) for pid in (mig_obj.get("migrated_project_ids") or [])
            ]
            rep_cnt = await db.scalar(
                text(
                    "SELECT yoao_workspace_v1.replace_primary_backend_bindings("
                    "CAST(:old_pool AS uuid), CAST(:new_pool AS uuid))"
                ),
                {"old_pool": old_pool.id, "new_pool": new_pool.id},
            )
            replaced_primary = int(rep_cnt or 0)
            await topology.drain_member(old_pool.id, prev.registry_id)
            if old_pool.enabled:
                await topology.patch_pool(old_pool.id, {"enabled": False})

        should_disable_prev = True
        if not data.retire_previous_when_quiescent:
            should_disable_prev = prev_inflight.idle

        cur_prev = await topology.get_plugin_installation(data.previous_installation_id)
        assert cur_prev is not None
        if should_disable_prev and cur_prev.installation.status == "active":
            cur_prev = await topology.command_plugin_installation(
                data.previous_installation_id, cur_prev.installation.revision, "disable"
            )

        previous_retired = False
        if (
            data.retire_previous_when_quiescent
            and prev_inflight.idle
            and cur_prev.installation.status == "disabled"
        ):
            evidence = await topology.get_plugin_installation_evidence(
                data.previous_installation_id
            )
            proof = evidence.get("proof") if isinstance(evidence, Mapping) else None
            if (
                isinstance(proof, Mapping)
                and proof.get("revision") == cur_prev.installation.revision
                and not usage.active_releases
                and not usage.frozen_executions
            ):
                cur_prev = await topology.command_plugin_installation(
                    data.previous_installation_id,
                    cur_prev.installation.revision,
                    "retire",
                )
                await _cleanup_singleton_pool_for_retired_plugin(
                    topology, prev.registry_id
                )
                previous_retired = True

        cutover_detail = {
            "job_id": str(data.job_id) if data.job_id is not None else None,
            "previous_installation_id": str(data.previous_installation_id),
            "candidate_installation_id": str(data.candidate_installation_id),
            "migrated_project_ids": migrated_project_ids,
            "replaced_primary_bindings": replaced_primary,
            "previous_status": cur_prev.installation.status,
            "previous_revision": cur_prev.installation.revision,
            "previous_retired": previous_retired,
        }
        await AuditService.log(
            db,
            actor=admin,
            action="ml_plugin_installation.update_cutover",
            target_type="ml_backend",
            target_id=str(cand.registry_id),
            request=request,
            status_code=200,
            detail=cutover_detail,
        )
        await db.commit()
    except HTTPException:
        await db.rollback()
        raise
    except DBAPIError as exc:
        await db.rollback()
        orig = getattr(exc, "orig", None)
        sqlstate = getattr(orig, "sqlstate", None) or getattr(orig, "pgcode", None)
        if sqlstate == "55P03":
            raise HTTPException(
                status_code=409,
                detail={
                    "error_code": "plugin_cutover_concurrent_conflict",
                    "message": "项目主后端绑定正被并发修改，已回滚切流。",
                },
            ) from None
        raise
    except Exception:
        await db.rollback()
        raise

    return RunnerCutoverOut(
        previous_installation_id=str(data.previous_installation_id),
        candidate_installation_id=str(data.candidate_installation_id),
        migrated_project_ids=migrated_project_ids,
        replaced_primary_bindings=replaced_primary,
        previous_status=cur_prev.installation.status,
        previous_revision=cur_prev.installation.revision,
        previous_retired=previous_retired,
        job_id=str(data.job_id) if data.job_id is not None else None,
        already_committed=False,
    )


@router.get(
    "/runners/installations/{installation_id}/retirement-check",
    include_in_schema=False,
)
async def check_runner_installation_retirement_eligibility(
    installation_id: uuid.UUID,
    db: AsyncSession = Depends(get_db),
    _admin: IdentityActorFacts = Depends(require_plugin_deployer_auth),
) -> dict[str, Any]:
    from app.services import learning_registry_usage
    from app.services.inference_topology_data import InferenceTopologyData

    topology = InferenceTopologyData(db)
    inst = await topology.get_plugin_installation(installation_id)
    if inst is None:
        raise HTTPException(
            status_code=404, detail={"error_code": "plugin_installation_not_found"}
        )
    usage = await learning_registry_usage.registry_usage(db, inst.registry_id)
    if usage.active_releases or usage.frozen_executions:
        raise HTTPException(
            status_code=409,
            detail={
                "error_code": "plugin_installation_in_use",
                "active_releases": usage.active_releases,
                "frozen_executions": usage.frozen_executions,
            },
        )
    return {
        "eligible": True,
        "installation_id": str(installation_id),
        "registry_id": str(inst.registry_id),
    }


def _extract_port_from_url(raw_url: str | None) -> int | None:
    if not raw_url:
        return None
    from urllib.parse import urlparse

    try:
        parsed = urlparse(raw_url)
        return int(parsed.port) if parsed.port else None
    except Exception:
        return None


def _select_update_strategy_and_port(
    *,
    inst_resp: Any,
    owner_node: Mapping[str, Any] | None,
    ssh_target: Mapping[str, Any] | None,
    active_ports_on_node: set[int],
) -> tuple[Literal["blue_green", "drain_and_replace"], int | None]:
    inst = inst_resp.installation
    device = str(inst.manifest.resource.device or "cpu").lower()
    if (
        device == "cuda"
        or inst.resource.physical_gpu_uuid
        or inst.resource.gpu_resource_id
    ):
        return "drain_and_replace", None
    if ssh_target is not None:
        base_port = int(ssh_target.get("host_port") or 18100)
        alt_port = base_port + 1 if base_port < 65535 else base_port - 1
        return "blue_green", alt_port
    if owner_node is None:
        return "blue_green", None
    allowed = sorted({int(p) for p in (owner_node.get("allowed_ports") or [])})
    occupied = {
        int(p) for p in (owner_node.get("occupied_ports") or [])
    } | active_ports_on_node
    free = [p for p in allowed if p not in occupied]
    if free:
        return "blue_green", free[0]
    return "drain_and_replace", None


async def _build_installation_update_evaluations(
    db: AsyncSession,
    *,
    installation_id: uuid.UUID | None = None,
    refresh_upstream: bool = False,
    sync_catalog: bool = False,
) -> list[PluginInstallationUpdateStatusOut]:
    from app.services.inference_topology_data import InferenceTopologyData
    from app.services.plugin_catalog_sync import (
        PluginCatalogSyncError,
        get_cached_official_plugin_catalog,
        sync_official_plugin_catalog,
    )
    from app.services.plugin_egress_settings import (
        get_effective_inference_security_profile,
    )
    from app.services.plugin_update_service import (
        PluginUpdateStateStore,
        derive_last_result_from_job,
        evaluate_installation_update_status,
        find_installation_update_jobs,
        format_active_update_job_summary,
    )

    store = get_plugin_deploy_store()
    state_store = PluginUpdateStateStore(store.directory)
    security_profile = get_effective_inference_security_profile()
    online_nodes = store.online_nodes()
    allowed_hosts = sorted(
        {h for n in online_nodes for h in n.get("allowed_image_hosts") or []}
    )
    cached_images = [
        item for n in online_nodes for item in (n.get("catalog_images") or [])
    ]
    ssh_targets_by_id: dict[str, dict[str, Any]] = {}
    for n in online_nodes:
        for item in n.get("ssh_targets") or []:
            if isinstance(item, dict) and item.get("installation_id"):
                ssh_targets_by_id[str(item["installation_id"])] = dict(item)

    catalog_offline = False
    catalog_error: str | None = None
    catalog_warnings: list[str] = []
    if refresh_upstream and sync_catalog:
        try:
            catalog = await sync_official_plugin_catalog()
            catalog_warnings = [
                str(w) for w in (getattr(catalog, "warnings", None) or [])
            ]
        except (PluginCatalogSyncError, OSError, ValueError, RuntimeError) as exc:
            catalog_offline = True
            catalog = get_cached_official_plugin_catalog()
            stale_ts = getattr(catalog, "synced_at", None) or "builtin"
            catalog_error = f"官方目录同步失败（已回退缓存 {stale_ts}）：{exc}"
    else:
        catalog = get_cached_official_plugin_catalog()
        catalog_warnings = [str(w) for w in (getattr(catalog, "warnings", None) or [])]

    catalog_by_plugin: dict[str, Any] = {}
    for entry in catalog.items:
        catalog_by_plugin[entry.catalog_id.lower()] = entry
        for pid in entry.match_plugin_ids:
            catalog_by_plugin[pid.lower()] = entry

    topology = InferenceTopologyData(db)
    all_installations = await topology.list_plugin_installations()
    active_ports: set[int] = set()
    for candidate_item in all_installations:
        if candidate_item.installation.status == "retired":
            continue
        reg_facts_fn = getattr(topology, "registry_facts", None)
        if callable(reg_facts_fn):
            try:
                rf = await reg_facts_fn(candidate_item.registry_id)
                if rf is not None:
                    port = _extract_port_from_url(getattr(rf, "url", None))
                    if port is not None:
                        active_ports.add(port)
            except Exception:
                pass

    if installation_id is not None:
        installations = [
            item
            for item in all_installations
            if item.installation.installation_id == installation_id
        ]
    else:
        installations = [
            item for item in all_installations if item.installation.status != "retired"
        ]

    now_iso = (
        __import__("datetime")
        .datetime.now(__import__("datetime").timezone.utc)
        .isoformat()
    )
    results: list[PluginInstallationUpdateStatusOut] = []
    for item in installations:
        inst = item.installation
        inst_id_str = str(inst.installation_id)
        plugin_id = inst.manifest.plugin_id
        saved = state_store.read(inst_id_str)
        policy = saved.get("policy") or "notify_only"
        tracked_ref = saved.get("tracked_image_ref")
        cat_match = catalog_by_plugin.get(plugin_id.lower())

        upstream_version = saved.get("upstream_version")
        upstream_artifact = saved.get("upstream_artifact")
        upstream_lockfile_sha256 = saved.get("upstream_lockfile_sha256")
        upstream_lockfile = saved.get("upstream_lockfile")
        upstream_package_url = saved.get("upstream_package_url")
        upstream_package_sha256 = saved.get("upstream_package_sha256")
        upstream_entrypoint = saved.get("upstream_entrypoint")
        upstream_python_version = saved.get("upstream_python_version")
        upstream_content_hash = saved.get("upstream_content_hash")
        upstream_permissions = list(saved.get("upstream_permissions") or [])
        upstream_models = list(saved.get("upstream_models") or [])
        upstream_source_tier = saved.get("upstream_source_tier")
        upstream_device = saved.get("upstream_device")
        upstream_asset_manifest_sha256 = saved.get("upstream_asset_manifest_sha256")
        offline = catalog_offline
        last_checked_at = saved.get("last_checked_at")
        last_successful_check_at = saved.get("last_successful_check_at")
        last_check_error = saved.get("last_check_error")

        ssh_target = ssh_targets_by_id.get(inst_id_str)
        is_ssh_managed = ssh_target is not None or bool(saved.get("is_ssh_managed"))
        owner_node = store.node_for_installation(inst_id_str)
        if owner_node is None and ssh_target is not None:
            owner_match = store.ssh_target_for_installation(inst_id_str)
            if owner_match is not None and owner_match.get("deployment"):
                owner_node = store.heartbeat(str(owner_match["deployment"]))
        owner_node = attach_node_target_platform(
            owner_node, getattr(store, "directory", None)
        )

        if is_ssh_managed:
            ssh_plat = (
                NodeTargetPlatformStore(store.directory).read_ssh_target_platform(
                    inst_id_str
                )
                if getattr(store, "directory", None) is not None
                else {}
            )
            raw_ssh_os = (
                (ssh_target.get("host_os") if isinstance(ssh_target, Mapping) else None)
                or ssh_plat.get("host_os")
                or saved.get("ssh_target_os")
            )
            raw_ssh_arch = (
                (
                    ssh_target.get("host_arch")
                    if isinstance(ssh_target, Mapping)
                    else None
                )
                or ssh_plat.get("host_arch")
                or saved.get("ssh_target_arch")
            )
            raw_ssh_py = (
                (
                    ssh_target.get("python_version")
                    if isinstance(ssh_target, Mapping)
                    else None
                )
                or ssh_plat.get("python_version")
                or saved.get("ssh_target_python_version")
            )
            node_target_os = (
                str(raw_ssh_os)
                if isinstance(raw_ssh_os, str) and raw_ssh_os.strip()
                else "linux"
            )
            node_target_arch = (
                str(raw_ssh_arch)
                if isinstance(raw_ssh_arch, str) and raw_ssh_arch.strip()
                else None
            )
            node_python_ver = (
                str(raw_ssh_py)
                if isinstance(raw_ssh_py, str) and raw_ssh_py.strip()
                else None
            )
        else:
            node_target_os = (
                str(owner_node["host_os"])
                if owner_node and isinstance(owner_node.get("host_os"), str)
                else "linux"
            )
            node_target_arch = (
                str(owner_node["host_arch"])
                if owner_node and isinstance(owner_node.get("host_arch"), str)
                else None
            )
            node_python_ver = (
                str(owner_node["python_version"])
                if owner_node and isinstance(owner_node.get("python_version"), str)
                else None
            )
        inst_device = str(inst.manifest.resource.device or "cpu").lower()
        target_supported = True
        target_unsupported_reason: str | None = None
        supported_targets: list[dict[str, Any]] = []

        if cat_match is not None:
            upstream_version = cat_match.version
            upstream_content_hash = cat_match.content_hash
            cat_targets = list(getattr(cat_match, "target_artifacts", None) or [])
            if (
                cat_targets
                and inst.execution_mode in {"container", "uv_venv"}
                and (not is_ssh_managed or node_target_arch is not None)
            ):
                try:
                    selected_up_target = select_target_artifact(
                        [
                            t.model_dump(mode="json")
                            if hasattr(t, "model_dump")
                            else dict(t)
                            for t in cat_targets
                        ],
                        TargetMachineSpec(
                            os=node_target_os,
                            arch=node_target_arch or "amd64",
                            device=inst_device,
                            python_version=node_python_ver,
                            execution_mode=inst.execution_mode,
                        ),
                        plugin_id=plugin_id,
                    )
                    if selected_up_target.artifact:
                        upstream_artifact = selected_up_target.artifact
                    if selected_up_target.lockfile_sha256:
                        upstream_lockfile_sha256 = selected_up_target.lockfile_sha256
                    if selected_up_target.lockfile:
                        upstream_lockfile = selected_up_target.lockfile
                    if selected_up_target.package_url:
                        upstream_package_url = selected_up_target.package_url
                    if selected_up_target.package_sha256:
                        upstream_package_sha256 = selected_up_target.package_sha256
                    if selected_up_target.entrypoint:
                        upstream_entrypoint = list(selected_up_target.entrypoint)
                    if selected_up_target.python_version:
                        upstream_python_version = selected_up_target.python_version
                    supported_targets = [
                        (
                            t.model_dump(mode="json")
                            if hasattr(t, "model_dump")
                            else dict(t)
                        )
                        for t in cat_targets
                    ]
                except UnsupportedTargetError as exc:
                    target_supported = False
                    target_unsupported_reason = str(exc)
                    supported_targets = list(exc.supported_targets)
            else:
                if getattr(cat_match, "artifact", None):
                    upstream_artifact = cat_match.artifact
                if getattr(cat_match, "lockfile_sha256", None):
                    upstream_lockfile_sha256 = cat_match.lockfile_sha256
                if getattr(cat_match, "lockfile", None):
                    upstream_lockfile = cat_match.lockfile
                if getattr(cat_match, "entrypoint", None):
                    upstream_entrypoint = list(cat_match.entrypoint)
                if getattr(cat_match, "python_version", None):
                    upstream_python_version = cat_match.python_version
            if getattr(cat_match, "capabilities", None):
                upstream_permissions = list(cat_match.capabilities)
            if getattr(cat_match, "models", None):
                upstream_models = list(cat_match.models)
            if getattr(cat_match, "source_tier", None):
                upstream_source_tier = str(cat_match.source_tier)

        cat_manifest_warnings = [
            w
            for w in catalog_warnings
            if cat_match is not None
            and (
                (getattr(cat_match, "repo_path", None) and cat_match.repo_path in w)
                or cat_match.catalog_id in w
            )
        ]

        if refresh_upstream:
            last_checked_at = now_iso
            check_succeeded = (
                (not catalog_offline)
                and (not cat_manifest_warnings)
                and target_supported
            )
            resolve_candidate_ref: str | None = None
            if tracked_ref:
                resolve_candidate_ref = tracked_ref
            elif (
                inst.execution_mode == "container"
                and isinstance(upstream_artifact, str)
                and upstream_artifact.strip()
                and "@sha256:" not in upstream_artifact
            ):
                resolve_candidate_ref = upstream_artifact.strip()
            if (
                resolve_candidate_ref
                and allowed_hosts
                and (not is_ssh_managed or node_target_arch is not None)
                and target_supported
            ):
                try:
                    resolved = await _call_resolve_oci_image_reference(
                        resolve_candidate_ref,
                        allowed_image_hosts=allowed_hosts,
                        cached_images=cached_images,
                        target_os=node_target_os,
                        target_arch=node_target_arch,
                        target_device=inst_device,
                    )
                    upstream_artifact = str(resolved["resolved_image"])
                    if resolved.get("version"):
                        upstream_version = str(resolved["version"])
                    if resolved.get("models"):
                        upstream_models = [str(m) for m in resolved["models"]]
                    if resolved.get("permissions"):
                        upstream_permissions = [str(p) for p in resolved["permissions"]]
                    if resolved.get("device"):
                        upstream_device = str(resolved["device"])
                    if resolved.get("asset_manifest_sha256"):
                        upstream_asset_manifest_sha256 = str(
                            resolved["asset_manifest_sha256"]
                        )
                    check_succeeded = (not catalog_offline) and (
                        not cat_manifest_warnings
                    )
                    offline = catalog_offline
                    if check_succeeded:
                        last_check_error = None
                    elif catalog_offline:
                        last_check_error = catalog_error
                    elif cat_manifest_warnings:
                        last_check_error = "; ".join(cat_manifest_warnings)
                except TargetUnsupportedImageError as exc:
                    target_supported = False
                    target_unsupported_reason = str(exc)
                    supported_targets = list(exc.supported_targets)
                    check_succeeded = False
                    offline = False
                    last_check_error = str(exc)
                except Exception as exc:
                    offline = True
                    check_succeeded = False
                    last_check_error = str(exc)
            elif catalog_offline:
                check_succeeded = False
                last_check_error = catalog_error
            elif cat_manifest_warnings:
                check_succeeded = False
                last_check_error = "; ".join(cat_manifest_warnings)
            elif not target_supported:
                check_succeeded = False
                last_check_error = target_unsupported_reason
            if check_succeeded:
                last_successful_check_at = now_iso
                last_check_error = None
            saved = state_store.write(
                inst_id_str,
                {
                    **saved,
                    "policy": policy,
                    "tracked_image_ref": tracked_ref,
                    "last_checked_at": last_checked_at,
                    "last_successful_check_at": last_successful_check_at,
                    "last_check_error": last_check_error,
                    "upstream_version": upstream_version,
                    "upstream_artifact": upstream_artifact,
                    "upstream_lockfile_sha256": upstream_lockfile_sha256,
                    "upstream_lockfile": upstream_lockfile,
                    "upstream_package_url": upstream_package_url,
                    "upstream_package_sha256": upstream_package_sha256,
                    "upstream_entrypoint": upstream_entrypoint,
                    "upstream_python_version": upstream_python_version,
                    "upstream_content_hash": upstream_content_hash,
                    "upstream_permissions": upstream_permissions,
                    "upstream_models": upstream_models,
                    "upstream_source_tier": upstream_source_tier,
                    "upstream_device": upstream_device,
                    "upstream_asset_manifest_sha256": upstream_asset_manifest_sha256,
                },
            )

        evidence = await topology.get_plugin_installation_evidence(inst.installation_id)
        running_version = inst.manifest.version
        running_artifact = inst.manifest.artifact
        if isinstance(evidence, dict):
            launch_ev = evidence.get("launch")
            if isinstance(launch_ev, dict) and isinstance(
                launch_ev.get("artifact"), str
            ):
                running_artifact = launch_ev["artifact"].strip() or running_artifact
            obs = evidence.get("observation")
            if isinstance(obs, dict):
                if isinstance(obs.get("version"), str) and obs["version"].strip():
                    running_version = obs["version"].strip()
                if isinstance(obs.get("artifact"), str) and obs["artifact"].strip():
                    running_artifact = obs["artifact"].strip()

        rec_strategy, _cand_port = _select_update_strategy_and_port(
            inst_resp=item,
            owner_node=owner_node,
            ssh_target=ssh_target,
            active_ports_on_node=active_ports,
        )
        active_job_raw, latest_terminal_job = find_installation_update_jobs(
            store, inst_id_str
        )
        active_job_out = format_active_update_job_summary(active_job_raw)
        last_result_out = derive_last_result_from_job(
            latest_terminal_job, saved.get("last_result")
        )
        traffic_halted = bool(saved.get("traffic_halted")) or (
            isinstance(last_result_out, Mapping)
            and last_result_out.get("status") == "rollback_failed_halted"
        )
        extra_blocked: list[str] = []
        if inst.execution_mode != "direct" and owner_node is None:
            extra_blocked.append("纳管该实例的部署节点当前离线")
        if cat_manifest_warnings:
            extra_blocked.append(
                f"官方目录清单存在解析错误，已禁止自动升级：{'; '.join(cat_manifest_warnings)}"
            )
        if active_job_out is not None:
            extra_blocked.append(
                f"该实例已有正在执行或待核查的更新任务（{active_job_out['id'][:8]}）"
            )

        evaluated = evaluate_installation_update_status(
            installation_id=inst_id_str,
            plugin_id=plugin_id,
            execution_mode=inst.execution_mode,
            policy=policy,
            installed_version=inst.manifest.version,
            installed_artifact=inst.manifest.artifact,
            installed_lockfile_sha256=inst.manifest.lockfile_sha256,
            running_version=running_version,
            running_artifact=running_artifact,
            upstream_version=upstream_version,
            upstream_artifact=upstream_artifact,
            upstream_lockfile_sha256=upstream_lockfile_sha256,
            tracked_image_ref=tracked_ref,
            installed_content_hash=saved.get("installed_content_hash"),
            upstream_content_hash=upstream_content_hash,
            installed_permissions=list(inst.manifest.capabilities or []),
            upstream_permissions=upstream_permissions,
            installed_source_tier=inst.source_tier,
            upstream_source_tier=upstream_source_tier,
            installed_models=[m.id for m in inst.manifest.models],
            upstream_models=upstream_models,
            installed_device=inst_device,
            upstream_device=upstream_device,
            installed_asset_manifest_sha256=getattr(
                inst.manifest, "asset_manifest_sha256", None
            ),
            upstream_asset_manifest_sha256=upstream_asset_manifest_sha256,
            security_profile=security_profile,
            is_ssh_managed=is_ssh_managed,
            has_remote_ssh_auth=False,
            offline=offline,
            last_checked_at=last_checked_at,
            last_successful_check_at=last_successful_check_at,
            last_check_error=last_check_error,
            recommended_strategy=rec_strategy,
            traffic_halted=traffic_halted,
            active_job=active_job_out,
            last_result=last_result_out,
            additional_blocked_reasons=extra_blocked,
            target_supported=target_supported,
            target_unsupported_reason=target_unsupported_reason,
            supported_targets=supported_targets,
            superseded_by_installation_id=saved.get("superseded_by_installation_id"),
            supersedes_installation_id=saved.get("supersedes_installation_id"),
        )
        results.append(
            PluginInstallationUpdateStatusOut.model_validate(evaluated.to_dict())
        )
    return results


@router.get("/updates/status", response_model=PluginUpdatesStatusListOut)
async def list_plugin_update_statuses(
    db: AsyncSession = Depends(get_db),
    _admin: IdentityActorFacts = Depends(require_roles(UserRole.SUPER_ADMIN)),
) -> PluginUpdatesStatusListOut:
    items = await _build_installation_update_evaluations(db, refresh_upstream=False)
    latest_check = max(
        (i.last_checked_at for i in items if i.last_checked_at),
        default=None,
    )
    return PluginUpdatesStatusListOut(items=items, checked_at=latest_check)


async def run_shared_plugin_update_check_and_auto_apply(
    db: AsyncSession,
    *,
    installation_id: uuid.UUID | None = None,
    sync_catalog: bool = True,
    auto_apply_idle: bool = False,
    trigger: Literal["manual", "scheduled"] = "manual",
) -> tuple[list[PluginInstallationUpdateStatusOut], list[dict[str, Any]]]:
    items = await _build_installation_update_evaluations(
        db,
        installation_id=installation_id,
        refresh_upstream=True,
        sync_catalog=sync_catalog,
    )
    dispatched: list[dict[str, Any]] = []
    if not auto_apply_idle:
        return items, dispatched

    system_actor = IdentityActorFacts(
        id=uuid.UUID("00000000-0000-0000-0000-000000000000"),
        name="PluginUpdateScheduler",
        email="system@yoao.local",
        role=UserRole.SUPER_ADMIN,
        is_active=True,
    )
    from app.services.plugin_update_service import PluginUpdateStateStore

    store = get_plugin_deploy_store()
    state_store = PluginUpdateStateStore(store.directory)
    deferred_recorded = False
    for ev in items:
        if not ev.can_auto_execute or ev.active_job is not None:
            continue
        inst_uuid = uuid.UUID(ev.installation_id)
        try:
            inflight = await _inspect_installation_in_flight(db, inst_uuid)
        except HTTPException:
            continue
        if not inflight.idle:
            now_iso = (
                __import__("datetime")
                .datetime.now(__import__("datetime").timezone.utc)
                .isoformat()
            )
            saved_entry = state_store.read(ev.installation_id)
            state_store.write(
                ev.installation_id,
                {
                    **saved_entry,
                    "last_result": {
                        "job_id": f"sched-defer-{uuid.uuid4().hex[:8]}",
                        "status": "deferred_busy",
                        "message": (
                            f"实例当前存在 {inflight.in_flight_jobs} 个在途任务，定时自动更新已顺延至空闲窗口。"
                        ),
                        "trigger": trigger,
                        "at": now_iso,
                        "previous_installation_id": ev.installation_id,
                        "candidate_installation_id": None,
                    },
                },
            )
            deferred_recorded = True
            continue
        try:
            job_out = await enqueue_plugin_installation_update_job(
                db,
                installation_id=inst_uuid,
                apply_in=PluginUpdateApplyIn(
                    cutover_strategy="blue_green",
                    confirm_interruption=False,
                    confirm_permission_expansion=False,
                    allow_incompatible=False,
                    confirm_strict_approval=False,
                    defer_when_busy=True,
                    ssh_reauth=None,
                ),
                actor=system_actor,
                request=None,
                trigger=trigger,
            )
            dispatched.append(job_out.model_dump(mode="json"))
        except HTTPException:
            continue
    if dispatched or deferred_recorded:
        items = await _build_installation_update_evaluations(
            db,
            installation_id=installation_id,
            refresh_upstream=False,
            sync_catalog=False,
        )
    return items, dispatched


@router.post("/updates/check", response_model=PluginUpdatesStatusListOut)
async def check_plugin_upstream_updates(
    data: PluginUpdatesCheckIn,
    db: AsyncSession = Depends(get_db),
    _admin: IdentityActorFacts = Depends(require_roles(UserRole.SUPER_ADMIN)),
) -> PluginUpdatesStatusListOut:
    items, _ = await run_shared_plugin_update_check_and_auto_apply(
        db,
        installation_id=data.installation_id,
        sync_catalog=data.sync_catalog,
        auto_apply_idle=False,
        trigger="manual",
    )
    latest_check = max(
        (i.last_checked_at for i in items if i.last_checked_at),
        default=None,
    )
    return PluginUpdatesStatusListOut(items=items, checked_at=latest_check)


@router.put(
    "/updates/{installation_id}/policy",
    response_model=PluginInstallationUpdateStatusOut,
)
async def update_plugin_installation_update_policy(
    installation_id: uuid.UUID,
    data: PluginUpdatePolicyIn,
    db: AsyncSession = Depends(get_db),
    _admin: IdentityActorFacts = Depends(require_roles(UserRole.SUPER_ADMIN)),
) -> PluginInstallationUpdateStatusOut:
    from app.services.plugin_update_service import (
        PluginUpdateRejectedError,
        PluginUpdateStateStore,
    )

    store = get_plugin_deploy_store()
    state_store = PluginUpdateStateStore(store.directory)
    try:
        state_store.set_policy(
            str(installation_id),
            policy=data.policy,
            tracked_image_ref=data.tracked_image_ref,
        )
    except PluginUpdateRejectedError as exc:
        raise HTTPException(
            status_code=422,
            detail={"error_code": "plugin_update_policy_invalid", "message": str(exc)},
        ) from None
    items = await _build_installation_update_evaluations(
        db, installation_id=installation_id, refresh_upstream=False
    )
    if not items:
        raise HTTPException(status_code=404, detail="未找到目标推理插件安装记录")
    return items[0]


async def enqueue_plugin_installation_update_job(
    db: AsyncSession,
    *,
    installation_id: uuid.UUID,
    apply_in: PluginUpdateApplyIn,
    actor: IdentityActorFacts,
    request: Request | None,
    trigger: Literal["manual", "scheduled"] = "manual",
) -> PluginDeployJobOut:
    from app.services.inference_topology_data import InferenceTopologyData
    from app.services.plugin_egress_settings import (
        get_effective_inference_security_profile,
    )
    from app.services.plugin_update_service import (
        PluginUpdateStateStore,
        find_installation_update_jobs,
    )

    store = get_plugin_deploy_store()
    inst_id_str = str(installation_id)

    active_existing, _ = find_installation_update_jobs(store, inst_id_str)
    if active_existing is not None:
        if active_existing.get("requires_inspection"):
            raise HTTPException(
                status_code=409,
                detail={
                    "error_code": "plugin_deploy_conflict",
                    "message": "该实例存在中断待核查的更新作业，请先核查原作业状态。",
                    "job_id": active_existing["id"],
                },
            )
        return PluginDeployJobOut.model_validate(active_existing)

    items = await _build_installation_update_evaluations(
        db, installation_id=installation_id, refresh_upstream=False
    )
    if not items:
        raise HTTPException(status_code=404, detail="未找到目标推理插件安装记录")
    ev = items[0]

    if not ev.can_platform_update:
        raise HTTPException(
            status_code=422,
            detail={
                "error_code": "plugin_update_external_manual_only",
                "message": "外部自行维护的服务仅提示版本变化，不支持平台直接替换远端进程。",
            },
        )
    if trigger == "scheduled" and (
        ev.requires_reauth
        or ev.requires_reconfirmation
        or not ev.compatible
        or ev.requires_approval
        or ev.policy != "auto_compatible_idle"
    ):
        raise HTTPException(
            status_code=422,
            detail={
                "error_code": "plugin_update_scheduled_gate_blocked",
                "message": "定时自动升级禁止绕过权限扩权、主版本不兼容、严格档审批或 SSH 重新授权。",
            },
        )

    has_reauth = apply_in.ssh_reauth is not None
    if ev.is_ssh_managed and not has_reauth:
        raise HTTPException(
            status_code=422,
            detail={
                "error_code": "plugin_update_ssh_reauth_required",
                "message": "缺少远端 SSH 授权，请重新提供一次性 SSH 凭据后再执行更新。",
            },
        )
    if not ev.compatible and not apply_in.allow_incompatible:
        raise HTTPException(
            status_code=422,
            detail={
                "error_code": "plugin_update_incompatible",
                "message": ev.incompatibility_reason
                or "候选版本存在不兼容变更，需显式确认后方可升级。",
            },
        )
    if ev.requires_reconfirmation and not apply_in.confirm_permission_expansion:
        raise HTTPException(
            status_code=422,
            detail={
                "error_code": "plugin_update_permission_reconfirm_required",
                "message": "候选版本扩大了权限或来源范围，请确认后再升级："
                + "；".join(ev.reconfirmation_reasons),
            },
        )
    security_profile = get_effective_inference_security_profile()
    if security_profile == "strict" and not apply_in.confirm_strict_approval:
        raise HTTPException(
            status_code=422,
            detail={
                "error_code": "plugin_update_strict_approval_required",
                "message": "严格安全档要求显式确认审批后方可升级推理实例。",
            },
        )

    owner_node = store.node_for_installation(inst_id_str)
    ssh_target: dict[str, Any] | None = None
    ssh_match = store.ssh_target_for_installation(inst_id_str)
    if ssh_match is not None:
        ssh_target = dict(ssh_match)
        if owner_node is None and ssh_match.get("deployment"):
            owner_node = store.heartbeat(str(ssh_match["deployment"]))
    if owner_node is None:
        raise HTTPException(
            status_code=503,
            detail={
                "error_code": "plugin_deployer_owner_offline",
                "message": "纳管该实例的部署节点当前未在线，无法提交更新任务。",
            },
        )

    topology = InferenceTopologyData(db)
    inst_resp = await topology.get_plugin_installation(installation_id)
    if inst_resp is None:
        raise HTTPException(status_code=404, detail="未找到目标推理插件安装记录")
    all_inst = await topology.list_plugin_installations()
    active_ports: set[int] = set()
    reg_facts_fn = getattr(topology, "registry_facts", None)
    if callable(reg_facts_fn):
        for cand_item in all_inst:
            if cand_item.installation.status == "retired":
                continue
            try:
                rf = await reg_facts_fn(cand_item.registry_id)
                if rf is not None:
                    p = _extract_port_from_url(getattr(rf, "url", None))
                    if p is not None:
                        active_ports.add(p)
            except Exception:
                pass

    rec_strategy, cand_port = _select_update_strategy_and_port(
        inst_resp=inst_resp,
        owner_node=owner_node,
        ssh_target=ssh_target,
        active_ports_on_node=active_ports,
    )
    chosen_strategy: Literal["blue_green", "drain_and_replace"] = (
        apply_in.cutover_strategy
        if apply_in.cutover_strategy is not None
        else rec_strategy
    )
    if (
        chosen_strategy == "blue_green"
        and rec_strategy == "drain_and_replace"
        and (
            str(inst_resp.installation.manifest.resource.device or "cpu").lower()
            == "cuda"
            or cand_port is None
        )
    ):
        chosen_strategy = "drain_and_replace"
    if chosen_strategy == "drain_and_replace":
        cand_port = None
        if not apply_in.confirm_interruption:
            raise HTTPException(
                status_code=422,
                detail={
                    "error_code": "plugin_update_interruption_unconfirmed",
                    "message": "单卡或同端口替换模式将按 disable -> quiesce -> 核实退出 顺序停服切换，请先确认短暂服务中断。",
                },
            )

    state_store = PluginUpdateStateStore(store.directory)
    saved_state = state_store.read(inst_id_str)

    candidate_image = apply_in.candidate_image or ev.candidate_artifact
    raw_candidate_image_before_resolve = candidate_image
    if candidate_image and "@sha256:" not in candidate_image:
        if ev.is_ssh_managed:
            try:
                parse_oci_image_reference(
                    candidate_image,
                    allowed_image_hosts=list(
                        owner_node.get("allowed_image_hosts") or []
                    ),
                )
            except ImageResolveError as exc:
                raise HTTPException(
                    status_code=422,
                    detail={
                        "error_code": "plugin_image_resolve_failed",
                        "message": str(exc),
                    },
                ) from None
        else:
            try:
                resolved_img = await _call_resolve_oci_image_reference(
                    candidate_image,
                    allowed_image_hosts=list(
                        owner_node.get("allowed_image_hosts") or []
                    ),
                    cached_images=list(owner_node.get("catalog_images") or []),
                    target_os=(
                        str(owner_node["host_os"])
                        if isinstance(owner_node.get("host_os"), str)
                        else None
                    ),
                    target_arch=(
                        str(owner_node["host_arch"])
                        if isinstance(owner_node.get("host_arch"), str)
                        else None
                    ),
                    target_device=str(
                        inst_resp.installation.manifest.resource.device or "cpu"
                    ).lower(),
                )
                candidate_image = str(resolved_img["resolved_image"])
            except TargetUnsupportedImageError as exc:
                raise HTTPException(
                    status_code=422,
                    detail=exc.to_detail(),
                ) from None
            except ImageResolveError as exc:
                raise HTTPException(
                    status_code=422,
                    detail={
                        "error_code": "plugin_image_resolve_failed",
                        "message": str(exc),
                    },
                ) from None

    candidate_pkg = apply_in.candidate_package_path or saved_state.get(
        "tracked_package_path"
    )
    candidate_pkg_url = apply_in.candidate_package_url or saved_state.get(
        "upstream_package_url"
    )
    candidate_pkg_sha = apply_in.candidate_package_sha256 or saved_state.get(
        "upstream_package_sha256"
    )
    if inst_resp.installation.execution_mode == "container" and not candidate_image:
        raise HTTPException(
            status_code=422,
            detail={
                "error_code": "plugin_update_no_candidate",
                "message": "未找到已固定摘要的候选容器镜像（@sha256:...），请先检查更新或指定候选镜像。",
            },
        )
    if inst_resp.installation.execution_mode == "uv_venv" and not (
        candidate_pkg or (candidate_pkg_url and candidate_pkg_sha)
    ):
        raise HTTPException(
            status_code=422,
            detail={
                "error_code": "plugin_update_no_candidate",
                "message": "未找到候选 uv 插件包（candidate_package_url+candidate_package_sha256 或 candidate_package_path），请先检查上游目录或提供候选包。",
            },
        )

    cand_plugin_id = inst_resp.installation.manifest.plugin_id
    cand_device = str(inst_resp.installation.manifest.resource.device or "cpu").lower()
    cand_target_os = (
        str(owner_node["host_os"])
        if isinstance(owner_node.get("host_os"), str)
        else "linux"
    )
    cand_target_arch = (
        str(owner_node["host_arch"])
        if isinstance(owner_node.get("host_arch"), str)
        else None
    )
    if inst_resp.installation.execution_mode == "container":
        conflicting_catalog = _detect_other_official_catalog_artifact_conflict(
            cand_plugin_id,
            candidate_image,
            raw_image_ref=raw_candidate_image_before_resolve,
        )
        if conflicting_catalog is not None:
            raise HTTPException(
                status_code=422,
                detail={
                    "error_code": "plugin_catalog_artifact_mismatch",
                    "message": (
                        f"候选镜像属于官方插件 {conflicting_catalog}，"
                        f"与当前实例插件 {cand_plugin_id} 不匹配，已拒绝升级。"
                    ),
                },
            )
        cand_verified_official = _is_verified_official_catalog_artifact(
            cand_plugin_id,
            candidate_image,
            raw_image_ref=raw_candidate_image_before_resolve,
        )
    else:
        cand_verified_official = (
            inst_resp.installation.source_tier == "official"
            and _is_verified_official_catalog_entry(cand_plugin_id)
        )
    cand_expected_identity = _build_catalog_expected_identity(
        cand_plugin_id,
        target_os=cand_target_os,
        target_arch=cand_target_arch,
        target_device=cand_device,
        execution_mode=inst_resp.installation.execution_mode,
        python_version=(
            str(owner_node["python_version"])
            if isinstance(owner_node.get("python_version"), str)
            else None
        ),
    ) or {
        "expected_plugin_ids": [cand_plugin_id],
        "expected_target_os": cand_target_os,
        **({"expected_target_arch": cand_target_arch} if cand_target_arch else {}),
        "expected_target_device": cand_device,
    }

    ephemeral_ssh_cred_id: str | None = None
    payload: dict[str, Any] = {
        "installation_id": inst_id_str,
        "expected_revision": inst_resp.installation.revision,
        "candidate_image": candidate_image,
        "candidate_package_path": candidate_pkg,
        "candidate_package_url": candidate_pkg_url,
        "candidate_package_sha256": candidate_pkg_sha,
        "candidate_version": ev.upstream_available_version,
        "cutover_strategy": chosen_strategy,
        "candidate_host_port": cand_port,
        "confirm_interruption": bool(apply_in.confirm_interruption),
        "confirm_permission_expansion": bool(apply_in.confirm_permission_expansion),
        "allow_incompatible": bool(apply_in.allow_incompatible),
        "confirm_strict_approval": bool(apply_in.confirm_strict_approval),
        "defer_when_busy": bool(apply_in.defer_when_busy),
        "trigger": trigger,
        "is_ssh_managed": ev.is_ssh_managed,
        "auto_approve_official_assets": (
            security_profile == "lan" and cand_verified_official
        ),
        "catalog_verified_official": cand_verified_official,
        "catalog_expected_identity": cand_expected_identity,
    }
    if ev.is_ssh_managed:
        assert apply_in.ssh_reauth is not None
        from app.services.ssh_ephemeral_credentials import (
            EphemeralSshCredential,
            ssh_ephemeral_vault,
        )

        reauth = apply_in.ssh_reauth
        if reauth.auth_method == "password" and not reauth.ssh_password:
            raise HTTPException(
                status_code=422,
                detail={
                    "error_code": "plugin_deploy_validation_failed",
                    "message": "SSH 密码重新授权必须提供临时密码。",
                },
            )
        if reauth.auth_method == "private_key" and not (
            reauth.ssh_private_key and reauth.ssh_private_key.strip()
        ):
            raise HTTPException(
                status_code=422,
                detail={
                    "error_code": "plugin_deploy_validation_failed",
                    "message": "SSH 密钥重新授权必须提供私钥。",
                },
            )
        ephemeral_ssh_cred_id = ssh_ephemeral_vault.put(
            EphemeralSshCredential(
                auth_method=reauth.auth_method,
                password=(
                    reauth.ssh_password if reauth.auth_method == "password" else None
                ),
                private_key=(
                    reauth.ssh_private_key
                    if reauth.auth_method == "private_key"
                    else None
                ),
                passphrase=(
                    reauth.ssh_passphrase
                    if reauth.auth_method == "private_key"
                    else None
                ),
            ),
            deployment=owner_node["deployment"],
            action="update_inference_plugin",
            installation_id=inst_id_str,
        )
        payload["ephemeral_credential_id"] = ephemeral_ssh_cred_id
        payload["auth_method"] = reauth.auth_method
        if ssh_target is not None:
            payload["ssh_host"] = ssh_target.get("ssh_host")
            payload["ssh_port"] = ssh_target.get("ssh_port")
            payload["ssh_username"] = ssh_target.get("ssh_username")
            payload["expected_host_key_fingerprint"] = ssh_target.get(
                "expected_host_key_fingerprint"
            )
            payload["runtime_mode"] = ssh_target.get("runtime_mode")

    try:
        job = store.reserve(
            action="update_inference_plugin",
            payload=payload,
            requested_by_id=str(actor.id),
            requested_by_role=actor.role,
            expected_deployment=owner_node["deployment"],
            expected_runner_id=owner_node["runner_id"],
        )
    except DeployerTargetChanged:
        if ephemeral_ssh_cred_id is not None:
            from app.services.ssh_ephemeral_credentials import ssh_ephemeral_vault

            ssh_ephemeral_vault.revoke(ephemeral_ssh_cred_id)
        raise HTTPException(
            status_code=409,
            detail={
                "error_code": "plugin_deployer_target_changed",
                "message": "目标部署节点标识已变更或已离线，请刷新状态后重试。",
            },
        ) from None
    except DeployerValidationError as exc:
        if ephemeral_ssh_cred_id is not None:
            from app.services.ssh_ephemeral_credentials import ssh_ephemeral_vault

            ssh_ephemeral_vault.revoke(ephemeral_ssh_cred_id)
        raise HTTPException(
            status_code=422,
            detail={
                "error_code": "plugin_deploy_validation_failed",
                "message": str(exc),
            },
        ) from None
    except DeployerConflict as exc:
        if ephemeral_ssh_cred_id is not None:
            from app.services.ssh_ephemeral_credentials import ssh_ephemeral_vault

            ssh_ephemeral_vault.revoke(ephemeral_ssh_cred_id)
        active_now, _ = find_installation_update_jobs(store, inst_id_str)
        if active_now is not None and not active_now.get("requires_inspection"):
            return PluginDeployJobOut.model_validate(active_now)
        raise HTTPException(
            status_code=409,
            detail={
                "error_code": "plugin_deploy_conflict",
                "message": "该节点已有插件部署或更新任务正在执行，或存在待核查的中断任务。",
                "job_id": exc.job_id,
            },
        ) from None
    except (DeployerUnavailable, OSError, ValueError):
        if ephemeral_ssh_cred_id is not None:
            from app.services.ssh_ephemeral_credentials import ssh_ephemeral_vault

            ssh_ephemeral_vault.revoke(ephemeral_ssh_cred_id)
        raise HTTPException(
            status_code=503,
            detail={
                "error_code": "plugin_deployer_unavailable",
                "message": "宿主机插件部署器不可用，请先部署并启动宿主机 Runner。",
            },
        ) from None

    try:
        await AuditService.log(
            db,
            actor=actor,
            action=AuditAction.PLUGIN_DEPLOY_REQUESTED,
            target_type="plugin_deploy_job",
            target_id=job["id"],
            request=request,
            status_code=202,
            detail={
                "action": "update_inference_plugin",
                "deployment": job["deployment"],
                "trigger": trigger,
                "target": inst_id_str,
                "strategy": chosen_strategy,
            },
        )
        await db.commit()
    except BaseException:
        if ephemeral_ssh_cred_id is not None:
            from app.services.ssh_ephemeral_credentials import ssh_ephemeral_vault

            ssh_ephemeral_vault.revoke(ephemeral_ssh_cred_id)
        store.abort_reservation(job["id"])
        raise

    published = store.publish(job["id"])
    return PluginDeployJobOut.model_validate(published)


@router.post(
    "/updates/{installation_id}/apply",
    status_code=202,
    response_model=PluginDeployJobOut,
)
async def apply_plugin_installation_update(
    installation_id: uuid.UUID,
    data: PluginUpdateApplyIn,
    request: Request,
    db: AsyncSession = Depends(get_db),
    admin: IdentityActorFacts = Depends(require_roles(UserRole.SUPER_ADMIN)),
) -> PluginDeployJobOut:
    return await enqueue_plugin_installation_update_job(
        db,
        installation_id=installation_id,
        apply_in=data,
        actor=admin,
        request=request,
        trigger="manual",
    )


@router.post("/ssh/fingerprint", response_model=SshFingerprintProbeOut)
async def probe_remote_ssh_fingerprint(
    data: SshFingerprintProbeIn,
    _admin: IdentityActorFacts = Depends(require_roles(UserRole.SUPER_ADMIN)),
) -> SshFingerprintProbeOut:
    from yoao_inference.host_guard import (
        InferenceHostDenied,
        resolve_pinned_inference_ips,
    )
    from app.services.ssh_ephemeral_credentials import probe_ssh_host_fingerprint

    try:
        resolve_pinned_inference_ips(
            data.host,
            enforce_private_and_loopback=False,
        )
    except InferenceHostDenied as exc:
        raise HTTPException(
            status_code=422,
            detail={
                "error_code": "ssh_target_host_denied",
                "message": str(exc),
            },
        ) from None
    try:
        probed = await asyncio.to_thread(
            probe_ssh_host_fingerprint, data.host, data.port
        )
    except ValueError as exc:
        raise HTTPException(
            status_code=422,
            detail={
                "error_code": "ssh_fingerprint_probe_invalid",
                "message": str(exc),
            },
        ) from None
    except Exception as exc:
        raise HTTPException(
            status_code=502,
            detail={
                "error_code": "ssh_fingerprint_probe_failed",
                "message": f"无法连接远程 SSH 服务获取主机指纹：{exc}",
            },
        ) from None
    return SshFingerprintProbeOut.model_validate(probed)


@router.post(
    "/runners/ephemeral-credentials/{credential_id}/consume",
    response_model=RunnerEphemeralConsumeOut,
)
async def consume_ephemeral_ssh_credential(
    credential_id: uuid.UUID,
    data: RunnerEphemeralConsumeIn,
    _admin: IdentityActorFacts = Depends(require_plugin_deployer_auth),
) -> RunnerEphemeralConsumeOut:
    from app.services.ssh_ephemeral_credentials import ssh_ephemeral_vault

    cred = ssh_ephemeral_vault.consume(
        str(credential_id),
        deployment=data.deployment,
        action=data.action,
        installation_id=(
            str(data.installation_id) if data.installation_id is not None else None
        ),
    )
    if cred is None:
        raise HTTPException(
            status_code=404,
            detail={
                "error_code": "ephemeral_ssh_credential_not_found",
                "message": "一次性 SSH 凭据已过期、已被消费或部署节点不匹配，请重新发起认证。",
            },
        )
    return RunnerEphemeralConsumeOut(
        auth_method="password" if cred.auth_method == "password" else "private_key",
        password=cred.password,
        private_key=cred.private_key,
        passphrase=cred.passphrase,
    )


@router.post("/jobs", status_code=202, response_model=PluginDeployJobOut)
async def submit_plugin_deploy_job(
    data: PluginDeployJobSubmission,
    request: Request,
    db: AsyncSession = Depends(get_db),
    admin: IdentityActorFacts = Depends(require_roles(UserRole.SUPER_ADMIN)),
) -> PluginDeployJobOut:
    store = get_plugin_deploy_store()
    payload = data.extract_payload()
    ephemeral_ssh_cred_id: str | None = None
    if data.action in {"deploy_inference_ssh", "manage_inference_ssh"}:
        from yoao_inference.host_guard import (
            InferenceAllowlistInvalid,
            InferenceHostDenied,
            resolve_pinned_inference_ips,
        )
        from app.services.plugin_egress_settings import (
            get_effective_inference_security_profile,
            get_inference_plugin_allowlists,
        )
        from app.services.ssh_ephemeral_credentials import (
            EphemeralSshCredential,
            ssh_ephemeral_vault,
        )

        ssh_host = str(payload.get("ssh_host") or "").strip()
        effective_profile = get_effective_inference_security_profile()
        private_allowlist: list[str] = []
        loopback_allowlist: list[str] = []
        enforce_allowlist = False
        if effective_profile == "strict" and isinstance(db, AsyncSession):
            (
                private_allowlist,
                loopback_allowlist,
            ) = await get_inference_plugin_allowlists(db)
            enforce_allowlist = True
        try:
            resolve_pinned_inference_ips(
                ssh_host,
                private_host_allowlist=private_allowlist,
                loopback_host_allowlist=loopback_allowlist,
                enforce_private_and_loopback=enforce_allowlist,
            )
        except (InferenceHostDenied, InferenceAllowlistInvalid) as exc:
            raise HTTPException(
                status_code=422,
                detail={
                    "error_code": "ssh_target_host_denied",
                    "message": str(exc),
                },
            ) from None

        auth_method = str(payload.get("auth_method") or "")
        raw_password = payload.pop("ssh_password", None)
        raw_private_key = payload.pop("ssh_private_key", None)
        raw_passphrase = payload.pop("ssh_passphrase", None)
        if auth_method == "password":
            if not isinstance(raw_password, str) or not raw_password:
                raise HTTPException(
                    status_code=422,
                    detail={
                        "error_code": "plugin_deploy_validation_failed",
                        "message": "SSH 密码认证必须提供临时密码。",
                    },
                )
        elif auth_method == "private_key":
            if not isinstance(raw_private_key, str) or not raw_private_key.strip():
                raise HTTPException(
                    status_code=422,
                    detail={
                        "error_code": "plugin_deploy_validation_failed",
                        "message": "SSH 密钥认证必须提供私钥内容。",
                    },
                )
        target_inst_for_vault = (
            str(payload["installation_id"])
            if payload.get("installation_id") is not None
            else None
        )
        ephemeral_ssh_cred_id = ssh_ephemeral_vault.put(
            EphemeralSshCredential(
                auth_method=auth_method,
                password=raw_password if auth_method == "password" else None,
                private_key=raw_private_key if auth_method == "private_key" else None,
                passphrase=raw_passphrase if auth_method == "private_key" else None,
            ),
            deployment=data.expected_deployment,
            action=data.action,
            installation_id=target_inst_for_vault,
        )
        payload["ephemeral_credential_id"] = ephemeral_ssh_cred_id
    if data.action == "deploy_inference_container" or (
        data.action == "deploy_inference_ssh"
        and str(payload.get("runtime_mode") or "container") == "container"
    ):
        raw_image_ref = str(payload.get("image") or "").strip()
        target_hb = next(
            (
                n
                for n in store.online_nodes()
                if n["deployment"] == data.expected_deployment
            ),
            None,
        )
        target_hb = attach_node_target_platform(
            target_hb, getattr(store, "directory", None)
        )
        target_os_for_deploy = (
            str(target_hb["host_os"])
            if target_hb is not None and isinstance(target_hb.get("host_os"), str)
            else None
        )
        target_arch_for_deploy = (
            str(target_hb["host_arch"])
            if target_hb is not None and isinstance(target_hb.get("host_arch"), str)
            else None
        )
        target_device_for_deploy = (
            "cuda"
            if (
                payload.get("gpu_resource_id")
                or payload.get("physical_gpu_uuid")
                or payload.get("gpu_uuid")
            )
            else "cpu"
        )
        if (
            data.action == "deploy_inference_container"
            and raw_image_ref
            and "@sha256:" not in raw_image_ref
        ):
            if target_hb is not None:
                try:
                    resolved_img = await _call_resolve_oci_image_reference(
                        raw_image_ref,
                        allowed_image_hosts=list(target_hb["allowed_image_hosts"]),
                        cached_images=list(target_hb.get("catalog_images") or []),
                        target_os=target_os_for_deploy,
                        target_arch=target_arch_for_deploy,
                        target_device=target_device_for_deploy,
                    )
                    payload["image"] = str(resolved_img["resolved_image"])
                except TargetUnsupportedImageError as exc:
                    if ephemeral_ssh_cred_id is not None:
                        from app.services.ssh_ephemeral_credentials import (
                            ssh_ephemeral_vault,
                        )

                        ssh_ephemeral_vault.revoke(ephemeral_ssh_cred_id)
                    raise HTTPException(
                        status_code=422,
                        detail=exc.to_detail(),
                    ) from None
                except ImageResolveError as exc:
                    if ephemeral_ssh_cred_id is not None:
                        from app.services.ssh_ephemeral_credentials import (
                            ssh_ephemeral_vault,
                        )

                        ssh_ephemeral_vault.revoke(ephemeral_ssh_cred_id)
                    raise HTTPException(
                        status_code=422,
                        detail={
                            "error_code": "plugin_image_resolve_failed",
                            "message": str(exc),
                        },
                    ) from None
        conflict_catalog = _detect_other_official_catalog_artifact_conflict(
            payload.get("catalog_id"),
            payload.get("image"),
            raw_image_ref=raw_image_ref,
        )
        if conflict_catalog is not None:
            if ephemeral_ssh_cred_id is not None:
                from app.services.ssh_ephemeral_credentials import (
                    ssh_ephemeral_vault,
                )

                ssh_ephemeral_vault.revoke(ephemeral_ssh_cred_id)
            raise HTTPException(
                status_code=422,
                detail={
                    "error_code": "plugin_catalog_artifact_mismatch",
                    "message": (
                        f"所选官方插件 {payload.get('catalog_id')} 与提供的镜像所属插件 "
                        f"{conflict_catalog} 不一致，已拒绝部署。"
                    ),
                },
            )
        verified_official = _is_verified_official_catalog_artifact(
            payload.get("catalog_id"),
            payload.get("image"),
            raw_image_ref=raw_image_ref,
        )
        payload["catalog_verified_official"] = verified_official
        payload["source_tier"] = "official" if verified_official else "third_party"
        if verified_official and payload.get("catalog_id"):
            expected_ident = _build_catalog_expected_identity(
                payload.get("catalog_id"),
                target_os=target_os_for_deploy
                if data.action == "deploy_inference_container"
                else None,
                target_arch=target_arch_for_deploy
                if data.action == "deploy_inference_container"
                else None,
                target_device=target_device_for_deploy,
                execution_mode="container",
            )
            if expected_ident is not None:
                payload["catalog_expected_identity"] = expected_ident
    elif data.action == "deploy_inference_uv" or (
        data.action == "deploy_inference_ssh"
        and str(payload.get("runtime_mode") or "container") == "uv_venv"
    ):
        verified_official_entry = _is_verified_official_catalog_entry(
            payload.get("catalog_id")
        )
        payload["catalog_verified_official"] = verified_official_entry
        payload["source_tier"] = (
            "official" if verified_official_entry else "third_party"
        )
        if verified_official_entry and payload.get("catalog_id"):
            uv_target_hb = next(
                (
                    n
                    for n in store.online_nodes()
                    if n["deployment"] == data.expected_deployment
                ),
                None,
            )
            uv_target_hb = attach_node_target_platform(
                uv_target_hb, getattr(store, "directory", None)
            )
            uv_expected_ident = _build_catalog_expected_identity(
                payload.get("catalog_id"),
                target_os=(
                    str(uv_target_hb["host_os"])
                    if uv_target_hb is not None
                    and isinstance(uv_target_hb.get("host_os"), str)
                    and data.action == "deploy_inference_uv"
                    else None
                ),
                target_arch=(
                    str(uv_target_hb["host_arch"])
                    if uv_target_hb is not None
                    and isinstance(uv_target_hb.get("host_arch"), str)
                    and data.action == "deploy_inference_uv"
                    else None
                ),
                target_device=(
                    "cuda"
                    if (
                        payload.get("gpu_resource_id")
                        or payload.get("physical_gpu_uuid")
                        or payload.get("gpu_uuid")
                    )
                    else "cpu"
                ),
                execution_mode="uv_venv",
                python_version=(
                    str(uv_target_hb["python_version"])
                    if uv_target_hb is not None
                    and isinstance(uv_target_hb.get("python_version"), str)
                    and data.action == "deploy_inference_uv"
                    else None
                ),
            )
            if uv_expected_ident is not None:
                payload["catalog_expected_identity"] = uv_expected_ident
                if (
                    not payload.get("package_path")
                    and not payload.get("package_url")
                    and uv_expected_ident.get("expected_package_url")
                    and uv_expected_ident.get("expected_package_sha256")
                ):
                    payload["package_url"] = uv_expected_ident["expected_package_url"]
                    payload["package_sha256"] = uv_expected_ident[
                        "expected_package_sha256"
                    ]
                elif (
                    payload.get("package_sha256")
                    and uv_expected_ident.get("expected_package_sha256")
                    and str(payload["package_sha256"]).strip().lower()
                    != str(uv_expected_ident["expected_package_sha256"]).strip().lower()
                ):
                    if ephemeral_ssh_cred_id is not None:
                        from app.services.ssh_ephemeral_credentials import (
                            ssh_ephemeral_vault,
                        )

                        ssh_ephemeral_vault.revoke(ephemeral_ssh_cred_id)
                    raise HTTPException(
                        status_code=422,
                        detail={
                            "error_code": "plugin_catalog_artifact_mismatch",
                            "message": (
                                f"提供的 uv 插件包摘要（{str(payload['package_sha256'])[:12]}...）"
                                f"与所选官方插件 {payload.get('catalog_id')} 目录声明不一致，已拒绝部署。"
                            ),
                        },
                    )

    if data.action in {
        "deploy_inference_container",
        "deploy_inference_uv",
        "deploy_inference_ssh",
    }:
        from app.services.plugin_egress_settings import (
            get_effective_inference_security_profile,
        )

        is_trusted_official = (
            bool(payload.get("catalog_verified_official"))
            if data.action in {"deploy_inference_container", "deploy_inference_ssh"}
            else payload.get("source_tier") == "official"
        )
        payload["auto_approve_official_assets"] = (
            get_effective_inference_security_profile() == "lan" and is_trusted_official
        )

    if (
        data.action
        in {
            "start_inference_container",
            "stop_inference_container",
            "retire_inference_container",
        }
        or (
            data.action == "manage_inference_ssh"
            and payload.get("operation") in {"stop", "restart", "uninstall"}
            and not payload.get("reconcile_job_id")
        )
    ) and (
        isinstance(db, AsyncSession)
        or asyncio.iscoroutinefunction(getattr(db, "execute", None))
    ):
        from app.services.inference_topology_data import InferenceTopologyData

        target_inst_id = uuid.UUID(str(payload["installation_id"]))
        topology = InferenceTopologyData(db)
        existing_inst = await topology.get_plugin_installation(target_inst_id)
        if existing_inst is not None:
            raw_exp_rev = payload.get("expected_revision")
            if (
                raw_exp_rev is not None
                and int(raw_exp_rev) != existing_inst.installation.revision
            ):
                if ephemeral_ssh_cred_id is not None:
                    from app.services.ssh_ephemeral_credentials import (
                        ssh_ephemeral_vault,
                    )

                    ssh_ephemeral_vault.revoke(ephemeral_ssh_cred_id)
                raise HTTPException(
                    status_code=409,
                    detail={
                        "error_code": "plugin_revision_conflict",
                        "message": (
                            f"实例修订已变更（expected_revision={raw_exp_rev}, "
                            f"actual={existing_inst.installation.revision}），请刷新后重试。"
                        ),
                    },
                )
            if raw_exp_rev is None:
                payload["expected_revision"] = existing_inst.installation.revision
            if not payload.get("expected_launch_identity"):
                ev = await topology.get_plugin_installation_evidence(target_inst_id)
                snap: dict[str, Any] = {}
                if isinstance(ev, Mapping):
                    launch_obj = ev.get("launch")
                    proc_obj = ev.get("process_launch")
                    obs_obj = ev.get("observation")
                    if isinstance(launch_obj, Mapping):
                        for k in ("container_id", "image_id"):
                            if launch_obj.get(k):
                                snap[k] = str(launch_obj[k])
                    if isinstance(proc_obj, Mapping):
                        for k in ("pid", "pgid", "launch_generation"):
                            if proc_obj.get(k) is not None:
                                snap[k] = int(proc_obj[k])
                        if proc_obj.get("start_ticks") is not None:
                            snap["start_ticks"] = str(proc_obj["start_ticks"])
                    if isinstance(obs_obj, Mapping) and obs_obj.get("boot_id"):
                        snap["host_boot_id"] = str(obs_obj["boot_id"])
                if snap:
                    payload["expected_launch_identity"] = snap

    if (
        data.action == "retire_inference_container"
        or (
            data.action == "manage_inference_ssh"
            and payload.get("operation") == "uninstall"
        )
    ) and (
        isinstance(db, AsyncSession)
        or asyncio.iscoroutinefunction(getattr(db, "execute", None))
    ):
        from app.services import learning_registry_usage
        from app.services.inference_topology_data import InferenceTopologyData

        target_inst_id = uuid.UUID(str(payload["installation_id"]))
        topology = InferenceTopologyData(db)
        existing_inst = await topology.get_plugin_installation(target_inst_id)
        if existing_inst is not None:
            usage = await learning_registry_usage.registry_usage(
                db, existing_inst.registry_id
            )
            if usage.active_releases or usage.frozen_executions:
                if ephemeral_ssh_cred_id is not None:
                    from app.services.ssh_ephemeral_credentials import (
                        ssh_ephemeral_vault,
                    )

                    ssh_ephemeral_vault.revoke(ephemeral_ssh_cred_id)
                raise HTTPException(
                    status_code=409,
                    detail={
                        "error_code": "plugin_installation_in_use",
                        "active_releases": usage.active_releases,
                        "frozen_executions": usage.frozen_executions,
                    },
                )
    if data.action == "deploy_notification_channel_container":
        from app.services.notification_channel_delivery import channel_encryption_key

        if not channel_encryption_key():
            raise HTTPException(
                status_code=503,
                detail={
                    "error_code": "notification_channel_key_not_configured",
                    "message": "服务端未配置 NOTIFICATION_CHANNEL_ENCRYPTION_KEY，无法加密存管通知渠道访问令牌与托管密钥。",
                },
            )
    try:
        job = store.reserve(
            action=data.action,
            payload=payload,
            requested_by_id=str(admin.id),
            requested_by_role=admin.role,
            expected_deployment=data.expected_deployment,
            expected_runner_id=data.expected_runner_id,
        )
    except DeployerTargetChanged:
        if ephemeral_ssh_cred_id is not None:
            from app.services.ssh_ephemeral_credentials import ssh_ephemeral_vault

            ssh_ephemeral_vault.revoke(ephemeral_ssh_cred_id)
        raise HTTPException(
            status_code=409,
            detail={
                "error_code": "plugin_deployer_target_changed",
                "message": "目标部署节点标识已变更或已离线，请刷新状态后重试。",
            },
        ) from None
    except DeployerValidationError as exc:
        if ephemeral_ssh_cred_id is not None:
            from app.services.ssh_ephemeral_credentials import ssh_ephemeral_vault

            ssh_ephemeral_vault.revoke(ephemeral_ssh_cred_id)
        raise HTTPException(
            status_code=422,
            detail={
                "error_code": "plugin_deploy_validation_failed",
                "message": str(exc),
            },
        ) from None
    except DeployerConflict as exc:
        if ephemeral_ssh_cred_id is not None:
            from app.services.ssh_ephemeral_credentials import ssh_ephemeral_vault

            ssh_ephemeral_vault.revoke(ephemeral_ssh_cred_id)
        raise HTTPException(
            status_code=409,
            detail={
                "error_code": "plugin_deploy_conflict",
                "message": "该节点已有插件部署或启停任务正在执行，或存在待核查的中断任务。",
                "job_id": exc.job_id,
            },
        ) from None
    except (DeployerUnavailable, OSError, ValueError):
        if ephemeral_ssh_cred_id is not None:
            from app.services.ssh_ephemeral_credentials import ssh_ephemeral_vault

            ssh_ephemeral_vault.revoke(ephemeral_ssh_cred_id)
        raise HTTPException(
            status_code=503,
            detail={
                "error_code": "plugin_deployer_unavailable",
                "message": "宿主机插件部署器不可用，请先部署并启动宿主机 Runner。",
            },
        ) from None

    try:
        if (
            data.action == "deploy_notification_channel_container"
            and bool(payload.get("auto_allowlist_host", True))
            and job.get("endpoint_host")
        ):
            from app.services.plugin_egress_settings import (
                get_notification_channel_allowlists,
                normalize_plugin_allowlist,
            )
            from app.services.system_settings_service import SystemSettingsService

            target_host = str(job["endpoint_host"]).strip()
            try:
                normalized_host = normalize_plugin_allowlist(
                    "notification_channel_host_allowlist", [target_host]
                )
            except ValueError:
                normalized_host = []
            if normalized_host:
                host_entry = normalized_host[0]
                cur_hosts, cur_insecure = await get_notification_channel_allowlists(db)
                patch_settings: dict[str, Any] = {}
                if host_entry not in cur_hosts:
                    patch_settings["notification_channel_host_allowlist"] = [
                        *cur_hosts,
                        host_entry,
                    ]
                if host_entry not in cur_insecure:
                    patch_settings["notification_channel_allow_insecure_http_hosts"] = [
                        *cur_insecure,
                        host_entry,
                    ]
                if patch_settings:
                    await SystemSettingsService.set_many(db, patch_settings, admin.id)
        await AuditService.log(
            db,
            actor=admin,
            action=AuditAction.PLUGIN_DEPLOY_REQUESTED,
            target_type="plugin_deploy_job",
            target_id=job["id"],
            request=request,
            status_code=202,
            detail={
                "action": data.action,
                "deployment": job["deployment"],
                "endpoint_host": job.get("endpoint_host"),
                "actor_role": admin.role,
                "target": payload.get("installation_id")
                or payload.get("channel_id")
                or payload.get("name")
                or payload.get("image")
                or (
                    f"{payload.get('target_registry')}/{payload.get('image_repo')}:{payload.get('image_tag')}"
                    if payload.get("image_repo")
                    else None
                ),
            },
        )
        await db.commit()
    except BaseException:
        if ephemeral_ssh_cred_id is not None:
            from app.services.ssh_ephemeral_credentials import ssh_ephemeral_vault

            ssh_ephemeral_vault.revoke(ephemeral_ssh_cred_id)
        store.abort_reservation(job["id"])
        raise

    published = store.publish(job["id"])
    return PluginDeployJobOut.model_validate(published)


@router.get("/jobs/{job_id}", response_model=PluginDeployJobOut)
async def read_plugin_deploy_job(
    job_id: uuid.UUID,
    actor: IdentityActorFacts = Depends(
        require_roles(UserRole.PROJECT_ADMIN, UserRole.SUPER_ADMIN)
    ),
) -> PluginDeployJobOut:
    store = get_plugin_deploy_store()
    try:
        with store.lock():
            job = store.read(f"{job_id}.json")
        PluginDeployJobStore.validate_job(job, str(job_id))
        job.setdefault("logs", [])
        job.setdefault("endpoint_host", None)
        if job.get("request_summary") is None and isinstance(job.get("payload"), dict):
            job["request_summary"] = build_request_summary(
                job["action"], job["payload"]
            )
    except FileNotFoundError:
        raise HTTPException(status_code=404, detail="插件部署任务不存在") from None
    except (OSError, ValueError, KeyError, TypeError):
        raise HTTPException(
            status_code=503, detail="插件部署队列异常，请管理员检查。"
        ) from None

    if actor.role != UserRole.SUPER_ADMIN:
        if job.get("action") != "start_inference_container" or job.get(
            "requested_by_id"
        ) != str(actor.id):
            raise HTTPException(
                status_code=403,
                detail="项目管理员仅可查看本人发起的推理容器启动任务进度。",
            )
        return PluginDeployJobOut.model_validate(sanitize_job_for_project_admin(job))

    return PluginDeployJobOut.model_validate(job)


@router.post("/jobs/{job_id}/acknowledge", response_model=PluginDeployJobOut)
async def acknowledge_interrupted_plugin_deploy_job(
    job_id: uuid.UUID,
    request: Request,
    db: AsyncSession = Depends(get_db),
    admin: IdentityActorFacts = Depends(require_roles(UserRole.SUPER_ADMIN)),
) -> PluginDeployJobOut:
    store = get_plugin_deploy_store()
    try:
        updated = store.acknowledge(str(job_id))
    except FileNotFoundError:
        raise HTTPException(status_code=404, detail="插件部署任务不存在") from None
    except (OSError, ValueError, KeyError, TypeError):
        raise HTTPException(
            status_code=503, detail="插件部署队列异常，请管理员检查。"
        ) from None

    await AuditService.log(
        db,
        actor=admin,
        action="plugin_deploy.acknowledged",
        target_type="plugin_deploy_job",
        target_id=str(job_id),
        request=request,
        status_code=200,
        detail={"actor_role": admin.role},
    )
    await db.commit()
    return PluginDeployJobOut.model_validate(updated)


@router.delete("/jobs/{job_id}", response_model=PluginDeployJobDeleteOut)
async def delete_plugin_deploy_job(
    job_id: uuid.UUID,
    request: Request,
    db: AsyncSession = Depends(get_db),
    admin: IdentityActorFacts = Depends(require_roles(UserRole.SUPER_ADMIN)),
) -> PluginDeployJobDeleteOut:
    store = get_plugin_deploy_store()
    try:
        removed = store.delete_job(str(job_id))
    except FileNotFoundError:
        raise HTTPException(status_code=404, detail="插件部署任务不存在") from None
    except DeployerConflict:
        raise HTTPException(
            status_code=409,
            detail={
                "error_code": "plugin_deploy_job_active_or_locked",
                "message": "进行中的任务或待核查的中断任务不可删除，请先等待完成或完成核查解锁。",
            },
        ) from None
    except (OSError, ValueError, KeyError, TypeError):
        raise HTTPException(
            status_code=503, detail="插件部署队列异常，无法删除任务记录。"
        ) from None

    await AuditService.log(
        db,
        actor=admin,
        action="plugin_deploy.job_deleted",
        target_type="plugin_deploy_job",
        target_id=str(job_id),
        request=request,
        status_code=200,
        detail={
            "action": removed.get("action"),
            "status": removed.get("status"),
            "deployment": removed.get("deployment"),
            "actor_role": admin.role,
        },
    )
    await db.commit()
    return PluginDeployJobDeleteOut(deleted=True, job_id=str(job_id))


@router.post("/jobs/prune", response_model=PluginDeployJobsPruneOut)
async def prune_plugin_deploy_jobs(
    data: PluginDeployJobsPruneIn,
    request: Request,
    db: AsyncSession = Depends(get_db),
    admin: IdentityActorFacts = Depends(require_roles(UserRole.SUPER_ADMIN)),
) -> PluginDeployJobsPruneOut:
    store = get_plugin_deploy_store()
    try:
        deleted_ids, skipped_count = store.prune_jobs(
            statuses=data.statuses,
            deployment=data.deployment,
            job_ids=[str(jid) for jid in data.job_ids]
            if data.job_ids is not None
            else None,
        )
    except DeployerValidationError as exc:
        raise HTTPException(status_code=422, detail=str(exc)) from None
    except (OSError, ValueError, KeyError, TypeError):
        raise HTTPException(
            status_code=503, detail="插件部署队列异常，无法批量清理任务记录。"
        ) from None

    await AuditService.log(
        db,
        actor=admin,
        action="plugin_deploy.jobs_pruned",
        target_type="plugin_deploy_job",
        target_id=data.deployment or "all",
        request=request,
        status_code=200,
        detail={
            "statuses": list(data.statuses),
            "deleted_count": len(deleted_ids),
            "skipped_count": skipped_count,
            "actor_role": admin.role,
        },
    )
    await db.commit()
    return PluginDeployJobsPruneOut(
        deleted_count=len(deleted_ids),
        deleted_ids=deleted_ids,
        skipped_count=skipped_count,
    )
