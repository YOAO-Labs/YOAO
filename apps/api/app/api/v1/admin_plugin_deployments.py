"""Controlled multi-node plugin container deployment queue and remote runner endpoints."""

from __future__ import annotations

import asyncio
from typing import Any, Literal
import uuid

from fastapi import APIRouter, Depends, HTTPException, Request
from fastapi.responses import Response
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
    collect_active_registry_ports_by_host,
    enrich_deployer_status_with_db_ports,
    inspect_node_readiness,
    onboard_deployer_node,
    resolve_oci_image_reference,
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
    package_path: StrictStr = Field(min_length=1, max_length=512)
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
    tail: StrictInt | None = Field(default=None, ge=1, le=500)


class UpdateInferencePluginPayload(BaseModel):
    model_config = ConfigDict(extra="forbid")

    installation_id: uuid.UUID
    expected_revision: StrictInt = Field(ge=1)
    candidate_image: StrictStr | None = Field(default=None, max_length=512)
    candidate_version: StrictStr | None = Field(default=None, max_length=64)
    cutover_strategy: Literal["blue_green", "drain_and_replace"] = "blue_green"
    confirm_permission_expansion: StrictBool = False
    allow_incompatible: StrictBool = False
    defer_when_busy: StrictBool = False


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
    cutover_strategy: Literal["blue_green", "drain_and_replace"] = "blue_green"
    confirm_permission_expansion: StrictBool = False
    allow_incompatible: StrictBool = False
    defer_when_busy: StrictBool = False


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
    action: Literal["deploy_inference_ssh", "manage_inference_ssh"] | None = None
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
    "update_inference_plugin",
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
    update_inference: UpdateInferencePluginPayload | None = None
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
            "update_inference": self.update_inference is not None,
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
            "update_inference_plugin": "update_inference",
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
        if self.action == "update_inference_plugin":
            assert self.update_inference is not None
            return self.update_inference.model_dump(mode="json")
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


class ManualInstallWeightIn(BaseModel):
    model_config = ConfigDict(extra="forbid")

    path: StrictStr = Field(min_length=1, max_length=255)
    sha256: StrictStr | None = Field(default=None, min_length=64, max_length=64)
    license: StrictStr = Field(default="Apache-2.0", min_length=1, max_length=128)
    redistributable: StrictBool = True
    preparation_hint: StrictStr | None = Field(default=None, max_length=512)


class ManualInstallPlanIn(BaseModel):
    model_config = ConfigDict(extra="forbid")

    plugin_id: StrictStr = Field(min_length=1, max_length=128)
    image_ref: StrictStr | None = Field(default=None, max_length=512)
    device: Literal["cpu", "cuda"] = "cpu"
    target_arch: Literal["amd64", "arm64"] = "amd64"
    host_port: StrictInt = Field(default=8005, ge=1, le=65535)
    container_port: StrictInt = Field(default=8000, ge=1, le=65535)
    uv_package_dir: StrictStr | None = Field(default=None, max_length=255)
    weights: list[ManualInstallWeightIn] = Field(default_factory=list, max_length=64)
    acknowledge_restricted_weights: StrictBool = False


class ManualInstallWeightOut(BaseModel):
    path: str
    sha256: str | None = None
    license: str
    redistributable: bool
    preparation_hint: str | None = None


class ManualInstallPlanOut(BaseModel):
    plugin_id: str
    resolved_image: str
    device: Literal["cpu", "cuda"]
    target_arch: Literal["amd64", "arm64"]
    host_port: int
    container_port: int
    docker_command: str
    compose_yaml: str
    uv_command: str
    redistributable_weights: list[ManualInstallWeightOut] = Field(default_factory=list)
    restricted_weights: list[ManualInstallWeightOut] = Field(default_factory=list)
    contains_platform_secrets: bool = False
    next_step_hint: str


class ResolvePluginImageIn(BaseModel):
    model_config = ConfigDict(extra="forbid")

    image_ref: StrictStr = Field(min_length=1, max_length=512)
    deployment: StrictStr | None = Field(default=None, min_length=1, max_length=64)


class ResolvePluginImageOut(BaseModel):
    resolved_image: str
    digest: str
    registry_host: str
    repository: str
    tag: str | None = None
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


class RunnerHeartbeatIn(BaseModel):
    model_config = ConfigDict(extra="forbid")

    deployment: StrictStr = Field(min_length=1, max_length=64)
    runner_id: StrictStr = Field(min_length=1, max_length=128)
    endpoint_host: StrictStr | None = Field(default=None, max_length=255)
    hostname: StrictStr | None = Field(default=None, max_length=255)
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


def _is_verified_official_catalog_entry(catalog_id: str | None) -> bool:
    from app.services.plugin_catalog_sync import get_cached_official_plugin_catalog

    cleaned_catalog_id = (catalog_id or "").strip().lower()
    if not cleaned_catalog_id:
        return False
    try:
        catalog = get_cached_official_plugin_catalog()
    except Exception:
        return False
    for entry in catalog.items:
        if entry.extension_point != "inference" or entry.source_tier != "official":
            continue
        known_ids = {
            entry.catalog_id.lower(),
            *(pid.lower() for pid in entry.match_plugin_ids),
        }
        if cleaned_catalog_id in known_ids:
            return True
    return False


def _is_verified_official_catalog_artifact(
    catalog_id: str | None, image_ref: str | None
) -> bool:
    import json as _json
    from app.services.plugin_catalog_sync import get_cached_official_plugin_catalog

    cleaned_image = (image_ref or "").strip()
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
        pinned_candidates: set[str] = set()
        if isinstance(entry.artifact, str) and entry.artifact.strip():
            pinned_candidates.add(entry.artifact.strip())
        if isinstance(entry.raw_manifest_json, str) and entry.raw_manifest_json.strip():
            try:
                parsed_manifest = _json.loads(entry.raw_manifest_json)
                if isinstance(parsed_manifest, dict) and isinstance(
                    parsed_manifest.get("artifact"), str
                ):
                    pinned_candidates.add(parsed_manifest["artifact"].strip())
            except ValueError:
                pass
        if cleaned_image in pinned_candidates:
            return True
        if cleaned_catalog_id and any(
            "@sha256:" in cand and cand.split("@", 1)[1].lower() == cleaned_digest
            for cand in pinned_candidates
        ):
            return True
    return False


def get_plugin_deploy_store() -> PluginDeployJobStore:
    return PluginDeployJobStore(plugin_deploy_operations_directory())


@router.get("/status", response_model=PluginDeployerStatusOut)
async def get_plugin_deployer_status(
    db: AsyncSession = Depends(get_db),
    _admin: IdentityActorFacts = Depends(require_roles(UserRole.SUPER_ADMIN)),
) -> PluginDeployerStatusOut:
    raw_status = get_plugin_deploy_store().status()
    active_ports = await collect_active_registry_ports_by_host(db)
    enriched = enrich_deployer_status_with_db_ports(raw_status, active_ports)
    return PluginDeployerStatusOut.model_validate(enriched)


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
    if data.deployment:
        target = next(
            (n for n in online_nodes if n["deployment"] == data.deployment), None
        )
        if target is None:
            raise HTTPException(
                status_code=404,
                detail={
                    "error_code": "plugin_deployer_node_not_found",
                    "message": f"目标部署节点 {data.deployment} 未在线或不存在。",
                },
            )
        allowed_hosts = list(target["allowed_image_hosts"])
        cached_images = list(target.get("catalog_images") or [])
    else:
        allowed_hosts = sorted(
            {h for n in online_nodes for h in n.get("allowed_image_hosts") or []}
        )
        cached_images = [
            item for n in online_nodes for item in (n.get("catalog_images") or [])
        ]

    try:
        resolved = await resolve_oci_image_reference(
            data.image_ref,
            allowed_image_hosts=allowed_hosts,
            cached_images=cached_images,
        )
    except ImageResolveError as exc:
        raise HTTPException(
            status_code=422,
            detail={
                "error_code": "plugin_image_resolve_failed",
                "message": str(exc),
            },
        ) from None
    return ResolvePluginImageOut.model_validate(resolved)


async def _resolve_image_for_manual_delivery(image_ref: str | None) -> str | None:
    if not image_ref or not image_ref.strip():
        return None
    cleaned = image_ref.strip()
    if "@sha256:" in cleaned:
        return cleaned
    store = get_plugin_deploy_store()
    online_nodes = store.online_nodes()
    if not online_nodes:
        return cleaned
    allowed_hosts = sorted(
        {h for n in online_nodes for h in n.get("allowed_image_hosts") or []}
    )
    cached_images = [
        item for n in online_nodes for item in (n.get("catalog_images") or [])
    ]
    try:
        resolved = await resolve_oci_image_reference(
            cleaned,
            allowed_image_hosts=allowed_hosts,
            cached_images=cached_images,
        )
        return str(resolved["resolved_image"])
    except ImageResolveError:
        return cleaned


@router.post("/manual-plan", response_model=ManualInstallPlanOut)
async def build_plugin_manual_install_plan(
    data: ManualInstallPlanIn,
    _admin: IdentityActorFacts = Depends(require_roles(UserRole.SUPER_ADMIN)),
) -> ManualInstallPlanOut:
    from app.services.plugin_offline_bundle import (
        BundleWeightSpec,
        OfflineBundleError,
        build_manual_install_plan,
    )

    resolved_image = await _resolve_image_for_manual_delivery(data.image_ref)
    weight_specs = [
        BundleWeightSpec(
            path=w.path,
            sha256=w.sha256,
            license=w.license,
            redistributable=w.redistributable,
            preparation_hint=w.preparation_hint,
        )
        for w in data.weights
    ]
    try:
        plan = build_manual_install_plan(
            plugin_id=data.plugin_id,
            image_ref=resolved_image,
            device=data.device,
            target_arch=data.target_arch,
            host_port=data.host_port,
            container_port=data.container_port,
            uv_package_dir=data.uv_package_dir,
            weights=weight_specs,
        )
    except OfflineBundleError as exc:
        raise HTTPException(
            status_code=422,
            detail={
                "error_code": "plugin_manual_plan_invalid",
                "message": str(exc),
            },
        ) from None
    return ManualInstallPlanOut.model_validate(plan)


@router.post("/offline-bundle")
async def export_plugin_offline_bundle(
    data: ManualInstallPlanIn,
    _admin: IdentityActorFacts = Depends(require_roles(UserRole.SUPER_ADMIN)),
) -> Response:
    from app.services.plugin_offline_bundle import (
        BundleWeightSpec,
        OfflineBundleError,
        build_offline_bundle_tar_gz,
    )

    resolved_image = await _resolve_image_for_manual_delivery(data.image_ref)
    weight_specs = [
        BundleWeightSpec(
            path=w.path,
            sha256=w.sha256,
            license=w.license,
            redistributable=w.redistributable,
            preparation_hint=w.preparation_hint,
        )
        for w in data.weights
    ]
    try:
        archive_bytes, manifest = build_offline_bundle_tar_gz(
            plugin_id=data.plugin_id,
            image_ref=resolved_image,
            device=data.device,
            target_arch=data.target_arch,
            host_port=data.host_port,
            container_port=data.container_port,
            uv_package_dir=data.uv_package_dir,
            weights=weight_specs,
            acknowledge_restricted_weights=data.acknowledge_restricted_weights,
        )
    except OfflineBundleError as exc:
        raise HTTPException(
            status_code=422,
            detail={
                "error_code": "plugin_offline_bundle_invalid",
                "message": str(exc),
            },
        ) from None
    filename = f"yoao-offline-{manifest['plugin_id']}-{manifest['target_arch']}.tar.gz"
    return Response(
        content=archive_bytes,
        media_type="application/gzip",
        headers={
            "Content-Disposition": f'attachment; filename="{filename}"',
            "X-YOAO-Offline-Arch": manifest["target_arch"],
        },
    )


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
    return PluginDeployJobOut.model_validate(updated)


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
    return PluginDeployJobOut.model_validate(updated)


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


async def _build_installation_update_evaluations(
    db: AsyncSession,
    *,
    installation_id: uuid.UUID | None = None,
    refresh_upstream: bool = False,
    sync_catalog: bool = False,
) -> list[PluginInstallationUpdateStatusOut]:
    from app.services.inference_topology_data import InferenceTopologyData
    from app.services.plugin_catalog_sync import (
        get_cached_official_plugin_catalog,
        sync_official_plugin_catalog,
    )
    from app.services.plugin_egress_settings import (
        get_effective_inference_security_profile,
    )
    from app.services.plugin_update_service import (
        PluginUpdateStateStore,
        evaluate_installation_update_status,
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
    ssh_managed_ids = {
        str(item["installation_id"])
        for n in online_nodes
        for item in (n.get("ssh_targets") or [])
        if isinstance(item, dict) and item.get("installation_id")
    }

    catalog_offline = False
    catalog_error: str | None = None
    if refresh_upstream and sync_catalog:
        try:
            catalog = await sync_official_plugin_catalog(db)
        except Exception as exc:
            catalog_offline = True
            catalog_error = str(exc)
            catalog = get_cached_official_plugin_catalog()
    else:
        catalog = get_cached_official_plugin_catalog()

    catalog_by_plugin: dict[str, Any] = {}
    for entry in catalog.items:
        catalog_by_plugin[entry.catalog_id.lower()] = entry
        for pid in entry.match_plugin_ids:
            catalog_by_plugin[pid.lower()] = entry

    topology = InferenceTopologyData(db)
    installations = await topology.list_plugin_installations()
    if installation_id is not None:
        installations = [
            item
            for item in installations
            if item.installation.installation_id == installation_id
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
        upstream_content_hash = saved.get("upstream_content_hash")
        upstream_models = list(saved.get("upstream_models") or [])
        offline = catalog_offline
        last_checked_at = saved.get("last_checked_at")
        last_successful_check_at = saved.get("last_successful_check_at")
        last_check_error = saved.get("last_check_error")

        if cat_match is not None:
            upstream_version = cat_match.version
            upstream_content_hash = cat_match.content_hash
            if getattr(cat_match, "artifact", None):
                upstream_artifact = cat_match.artifact

        if refresh_upstream:
            last_checked_at = now_iso
            check_succeeded = not catalog_offline
            if tracked_ref and allowed_hosts:
                try:
                    resolved = await resolve_oci_image_reference(
                        tracked_ref,
                        allowed_image_hosts=allowed_hosts,
                        cached_images=cached_images,
                    )
                    upstream_artifact = str(resolved["resolved_image"])
                    if resolved.get("version"):
                        upstream_version = str(resolved["version"])
                    if resolved.get("models"):
                        upstream_models = [str(m) for m in resolved["models"]]
                    check_succeeded = True
                    offline = False
                    last_check_error = None
                except Exception as exc:
                    offline = True
                    check_succeeded = False
                    last_check_error = str(exc)
            elif catalog_offline:
                last_check_error = catalog_error
            if check_succeeded:
                last_successful_check_at = now_iso
                last_check_error = None
            state_store.write(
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
                    "upstream_content_hash": upstream_content_hash,
                    "upstream_models": upstream_models,
                },
            )

        evidence = await topology.get_plugin_installation_evidence(inst.installation_id)
        running_version = inst.manifest.version
        running_artifact = inst.manifest.artifact
        if isinstance(evidence, dict):
            obs = evidence.get("observation")
            if isinstance(obs, dict):
                if isinstance(obs.get("version"), str) and obs["version"].strip():
                    running_version = obs["version"].strip()
                if isinstance(obs.get("artifact"), str) and obs["artifact"].strip():
                    running_artifact = obs["artifact"].strip()

        is_ssh_managed = inst_id_str in ssh_managed_ids or bool(
            saved.get("is_ssh_managed")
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
            tracked_image_ref=tracked_ref,
            installed_content_hash=saved.get("installed_content_hash"),
            upstream_content_hash=upstream_content_hash,
            installed_source_tier=inst.source_tier,
            installed_models=[m.id for m in inst.manifest.models],
            upstream_models=upstream_models,
            security_profile=security_profile,
            is_ssh_managed=is_ssh_managed,
            has_remote_ssh_auth=False,
            offline=offline,
            last_checked_at=last_checked_at,
            last_successful_check_at=last_successful_check_at,
            last_check_error=last_check_error,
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


@router.post("/updates/check", response_model=PluginUpdatesStatusListOut)
async def check_plugin_upstream_updates(
    data: PluginUpdatesCheckIn,
    db: AsyncSession = Depends(get_db),
    _admin: IdentityActorFacts = Depends(require_roles(UserRole.SUPER_ADMIN)),
) -> PluginUpdatesStatusListOut:
    items = await _build_installation_update_evaluations(
        db,
        installation_id=data.installation_id,
        refresh_upstream=True,
        sync_catalog=data.sync_catalog,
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
    from app.services.inference_topology_data import InferenceTopologyData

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
    if ev.requires_reauth:
        raise HTTPException(
            status_code=422,
            detail={
                "error_code": "plugin_update_ssh_reauth_required",
                "message": "缺少远端 SSH 授权，请重新认证后再执行更新。",
            },
        )
    if not ev.compatible and not data.allow_incompatible:
        raise HTTPException(
            status_code=422,
            detail={
                "error_code": "plugin_update_incompatible",
                "message": ev.incompatibility_reason
                or "候选版本存在不兼容变更，需显式确认后方可升级。",
            },
        )
    if ev.requires_reconfirmation and not data.confirm_permission_expansion:
        raise HTTPException(
            status_code=422,
            detail={
                "error_code": "plugin_update_permission_reconfirm_required",
                "message": "候选版本扩大了权限或来源范围，请确认后再升级："
                + "；".join(ev.reconfirmation_reasons),
            },
        )

    store = get_plugin_deploy_store()
    owner_node = store.node_for_installation(str(installation_id))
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

    candidate_image = data.candidate_image or (
        ev.tracked_image_ref
        if ev.tracked_image_ref and "@sha256:" in ev.tracked_image_ref
        else None
    )
    if (
        not candidate_image
        and ev.upstream_digest
        and inst_resp.installation.manifest.artifact
        and "@sha256:" in inst_resp.installation.manifest.artifact
    ):
        repo_part = inst_resp.installation.manifest.artifact.split("@sha256:", 1)[0]
        candidate_image = f"{repo_part}@{ev.upstream_digest}"

    submission = PluginDeployJobSubmission(
        action="update_inference_plugin",
        expected_deployment=owner_node["deployment"],
        expected_runner_id=owner_node["runner_id"],
        update_inference=UpdateInferencePluginPayload(
            installation_id=installation_id,
            expected_revision=inst_resp.installation.revision,
            candidate_image=candidate_image,
            candidate_version=ev.upstream_available_version,
            cutover_strategy=data.cutover_strategy,
            confirm_permission_expansion=data.confirm_permission_expansion,
            allow_incompatible=data.allow_incompatible,
            defer_when_busy=data.defer_when_busy,
        ),
    )
    return await submit_plugin_deploy_job(submission, request, db=db, admin=admin)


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
        if raw_image_ref and "@sha256:" not in raw_image_ref:
            target_hb = next(
                (
                    n
                    for n in store.online_nodes()
                    if n["deployment"] == data.expected_deployment
                ),
                None,
            )
            if target_hb is not None:
                try:
                    resolved_img = await resolve_oci_image_reference(
                        raw_image_ref,
                        allowed_image_hosts=list(target_hb["allowed_image_hosts"]),
                        cached_images=list(target_hb.get("catalog_images") or []),
                    )
                    payload["image"] = str(resolved_img["resolved_image"])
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
        verified_official = _is_verified_official_catalog_artifact(
            payload.get("catalog_id"), payload.get("image")
        )
        payload["catalog_verified_official"] = verified_official
        payload["source_tier"] = "official" if verified_official else "third_party"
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
