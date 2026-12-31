"""Controlled multi-node plugin container deployment queue and remote runner endpoints."""

from __future__ import annotations

import asyncio
from collections.abc import Mapping
from datetime import UTC, datetime
import hashlib
import json
import os
import secrets
from typing import Any, Literal
from urllib.parse import urlparse
import uuid

from fastapi import APIRouter, Depends, HTTPException, Query, Request, UploadFile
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
from sqlalchemy import text
from sqlalchemy.ext.asyncio import AsyncSession
from yoao.contracts.inference.plugin_assets import (
    PluginAssetApprovalState,
    PluginWeightRequest,
)

from app.api.v1 import data_channel_jobs as channels
from app.db.enums import UserRole
from app.deps import (
    get_db,
    get_plugin_deployer_auth_context,
    require_plugin_deployer_auth,
    require_roles,
)
from app.schemas.plugin_ui import PluginUiApprovalDiffOut
from app.services import plugin_cutover
from app.services.audit import AuditAction, AuditService
from app.services.identity_contracts import IdentityActorFacts
from app.services.managed_plugin_panels import (
    ManagedPanelBundle,
    confirm_managed_panels,
    has_managed_panels,
    inspect_managed_panels,
    require_managed_panels,
)
from app.services.plugin_bundle_verifier import MAX_WORKBENCH_BUNDLE_BYTES
from app.services.workbench_plugin_service import _version_order
from app.services.plugin_control_access import require_schedule_capability
from app.services.plugin_deployment_candidates import (
    bind_install_source,
    check_update_candidate,
)
from app.services.plugin_deploy_operations import (
    DeployAction,
    DeployPhase,
    DeployerConflict,
    DeployerTargetChanged,
    DeployerUnavailable,
    DeployerValidationError,
    JobInspectionKind,
    LogStream,
    PluginDeployJobStore,
    classify_job_inspection,
    launch_identity_snapshot,
    plugin_deploy_operations_directory,
    sanitize_job_for_project_admin,
    utc_now_iso,
    verified_runner_binding,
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
    resolve_oci_image_reference,
    resolve_plugin_target_artifact,
)
from yoao.plugin_artifact_cache import TargetMachineSpec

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
    pending_start_job_id: str | None = None
    remote_node_id: str | None = None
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


class ProjectAuthorizationScopeItemOut(BaseModel):
    project_id: str
    status: Literal["pending", "succeeded", "failed", "skipped"]
    error: str | None = None


class ProjectAuthorizationScopeOut(BaseModel):
    requested_by_id: str | None = None
    target_project_ids: list[str] = Field(default_factory=list)
    installation_id: str | None = None
    pool_id: str | None = None
    items: list[ProjectAuthorizationScopeItemOut] = Field(default_factory=list)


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
    project_authorization_scope: ProjectAuthorizationScopeOut | None = None
    events: list[PluginDeployEventOut]
    logs: list[PluginDeployLogLineOut] = Field(default_factory=list)
    error: str | None = None
    result: dict[str, Any] | None = None
    requires_inspection: bool = False
    inspection_kind: JobInspectionKind | None = None
    can_acknowledge: bool = False
    can_delete: bool = False
    operation_key: str | None = None
    attempt_count: int | None = None
    max_attempts: int | None = None
    next_attempt_at: str | None = None
    waiting_for: list[str] = Field(default_factory=list)
    blocker_code: str | None = None
    recovery_stage: str | None = None


class PluginDeployJobSummaryOut(BaseModel):
    id: str
    action: DeployAction
    status: Literal["queued", "running", "succeeded", "failed", "interrupted"]
    phase: DeployPhase
    created_at: str
    updated_at: str
    deployment: str
    endpoint_host: str | None = None
    request_summary: dict[str, Any] | None = None
    error: str | None = None
    requires_inspection: bool = False
    inspection_kind: JobInspectionKind | None = None
    can_acknowledge: bool = False
    can_delete: bool = False
    installation_id: str | None = None
    plugin_id: str | None = None
    catalog_id: str | None = None
    built_image: str | None = None
    result_outcome: str | None = None
    operation_key: str | None = None
    attempt_count: int | None = None
    max_attempts: int | None = None
    next_attempt_at: str | None = None
    waiting_for: list[str] = Field(default_factory=list)
    blocker_code: str | None = None
    recovery_stage: str | None = None


class PluginDeployJobsPageOut(BaseModel):
    items: list[PluginDeployJobSummaryOut]
    next_cursor: str | None = None
    has_more: bool = False
    total: int | None = None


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
    node_id: str | None = None
    runner_id: str
    runner_session_id: str | None = None
    host_boot_id: str | None = None
    kernel_boot_time: str | None = None
    observed_containers: list[dict[str, Any]] = Field(default_factory=list)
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
    supports_data_channels: bool = False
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
    queued_jobs_count: int = 0
    running_jobs_count: int = 0
    in_progress_jobs_count: int = 0
    requires_inspection_jobs_count: int = 0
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


class GitPluginLocationIn(BaseModel):
    model_config = ConfigDict(extra="forbid")

    repo: StrictStr = Field(min_length=1, max_length=512)
    ref: StrictStr = Field(min_length=1, max_length=128)
    subdir: StrictStr = Field(min_length=1, max_length=255)


class GitPluginSourceIn(GitPluginLocationIn):
    commit_sha: StrictStr = Field(pattern=r"^[0-9a-f]{40}$")


class InspectGitSourceIn(GitPluginLocationIn):
    commit_sha: StrictStr | None = Field(default=None, pattern=r"^[0-9a-f]{40}$")


class LocalPluginLocationIn(BaseModel):
    model_config = ConfigDict(extra="forbid")

    path: StrictStr = Field(min_length=1, max_length=512)


class LocalPluginSourceIn(LocalPluginLocationIn):
    source_tree_sha256: StrictStr = Field(pattern=r"^[0-9a-f]{64}$")
    offline_bundle_sha256: StrictStr | None = Field(
        default=None, pattern=r"^[0-9a-f]{64}$"
    )


class InspectPluginSourceIn(BaseModel):
    model_config = ConfigDict(extra="forbid")

    expected_deployment: StrictStr = Field(min_length=1, max_length=64)
    expected_runner_id: StrictStr = Field(min_length=1, max_length=128)
    remote_node_id: uuid.UUID | None = None
    device: Literal["cpu", "cuda", "mps"]
    git_source: InspectGitSourceIn | None = None
    local_source: LocalPluginLocationIn | None = None
    offline_bundle: StrictBool = False

    @model_validator(mode="after")
    def _one_location(self) -> InspectPluginSourceIn:
        if (self.git_source is None) == (self.local_source is None):
            raise ValueError("请选择一种源码来源。")
        if self.offline_bundle and not self.local_source:
            raise ValueError("离线导入必须指定受控归档路径。")
        return self


class InspectedPluginSourceOut(BaseModel):
    plugin_id: str
    version: str
    source_tree_sha256: str = Field(pattern=r"^[0-9a-f]{64}$")
    lockfile_sha256: str = Field(pattern=r"^[0-9a-f]{64}$")
    git_source: GitPluginSourceIn | None = None
    local_source: LocalPluginSourceIn | None = None
    permissions: list[str]
    models: list[str]
    asset_manifest_sha256: str | None = None
    ui: dict[str, Any] | None = None


class DeployInferenceUvPayload(BaseModel):
    model_config = ConfigDict(extra="forbid")

    catalog_id: StrictStr | None = Field(default=None, max_length=128)
    name: StrictStr = Field(min_length=1, max_length=255)
    git_source: GitPluginSourceIn | None = None
    local_source: LocalPluginSourceIn | None = None
    approved_source_snapshot: StrictBool = False
    host_port: StrictInt = Field(ge=1, le=65535)
    gpu_resource_id: StrictStr | None = Field(
        default=None, min_length=1, max_length=255
    )
    physical_gpu_uuid: StrictStr | None = Field(
        default=None, min_length=1, max_length=128
    )
    device: Literal["cpu", "cuda", "mps"] | None = None
    source_tier: Literal["official", "third_party"] = "official"


class ManageInferenceContainerPayload(BaseModel):
    model_config = ConfigDict(extra="forbid")

    installation_id: uuid.UUID
    expected_revision: StrictInt = Field(ge=1)
    expected_launch_identity: dict[str, Any] | None = None
    tail: StrictInt | None = Field(default=None, ge=1, le=500)
    weights: PluginWeightRequest | None = None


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
    installed_source_tree_sha256: str | None = None
    upstream_source_tree_sha256: str | None = None
    installed_commit_sha: str | None = None
    upstream_commit_sha: str | None = None
    tracked_source: dict[str, Any] | None = None
    candidate_git_source: GitPluginSourceIn | None = None
    candidate_local_source: LocalPluginSourceIn | None = None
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
    ui_approval_diff: PluginUiApprovalDiffOut | None = None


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
    panel_bundle: ManagedPanelBundle | None = None

    candidate_image: StrictStr | None = Field(default=None, max_length=512)
    candidate_git_source: GitPluginSourceIn | None = None
    candidate_local_source: LocalPluginSourceIn | None = None
    approved_source_snapshot: StrictBool = False
    checked_at: StrictStr | None = Field(default=None, max_length=64)
    migrate_legacy: StrictBool = False
    cutover_strategy: Literal["blue_green", "drain_and_replace"] | None = None
    confirm_interruption: StrictBool = False
    confirm_permission_expansion: StrictBool = False
    allow_incompatible: StrictBool = False
    confirm_strict_approval: StrictBool = False
    defer_when_busy: StrictBool = True


class DeployInferenceSshPayload(BaseModel):
    model_config = ConfigDict(extra="forbid")

    catalog_id: StrictStr | None = Field(default=None, max_length=128)
    name: StrictStr = Field(min_length=1, max_length=255)
    remote_node_id: uuid.UUID
    runtime_mode: Literal["container", "uv_venv"] = "container"
    image: StrictStr | None = Field(default=None, max_length=512)
    git_source: GitPluginSourceIn | None = None
    local_source: LocalPluginSourceIn | None = None
    approved_source_snapshot: StrictBool = False
    host_port: StrictInt = Field(ge=1, le=65535)
    container_port: StrictInt = Field(default=8000, ge=1, le=65535)
    cpus: StrictFloat | StrictInt = Field(default=2, gt=0, le=256)
    gpu_resource_id: StrictStr | None = Field(
        default=None, min_length=1, max_length=255
    )
    gpu_uuid: StrictStr | None = Field(default=None, max_length=128)
    device: Literal["cpu", "cuda", "mps"] | None = None
    prepare_assets: StrictBool = True
    return_probe_url: StrictStr | None = Field(default=None, max_length=512)
    source_tier: Literal["official", "third_party"] = "official"


class ManageInferenceSshPayload(BaseModel):
    model_config = ConfigDict(extra="forbid")

    installation_id: uuid.UUID
    remote_node_id: uuid.UUID
    expected_revision: StrictInt | None = Field(default=None, ge=1)
    expected_launch_identity: dict[str, Any] | None = None
    reconcile_job_id: uuid.UUID | None = None
    runtime_mode: Literal["container", "uv_venv"] = "container"
    operation: Literal[
        "logs",
        "restart",
        "stop",
        "uninstall",
        "recover",
        "prepare_weights",
    ]
    weights: PluginWeightRequest | None = None
    tail: StrictInt = Field(default=120, ge=1, le=500)


class RunnerPairedNodeCredentialIn(BaseModel):
    model_config = ConfigDict(extra="forbid")

    job_id: uuid.UUID
    deployment: StrictStr = Field(min_length=1, max_length=64)
    runner_id: StrictStr = Field(min_length=1, max_length=128)
    remote_node_id: uuid.UUID


class RunnerPairedNodeCredentialOut(BaseModel):
    remote_node_id: str
    ssh_host: str
    ssh_port: int
    ssh_username: str
    expected_host_key_fingerprint: str
    auth_method: Literal["private_key"] = "private_key"
    ssh_private_key: str
    key_generation: int
    probe_token: str | None = None
    probe_sha256: str | None = None


class RunnerFingerprintMismatchIn(BaseModel):
    model_config = ConfigDict(extra="forbid")

    job_id: uuid.UUID
    deployment: StrictStr = Field(min_length=1, max_length=64)
    runner_id: StrictStr = Field(min_length=1, max_length=128)
    remote_node_id: uuid.UUID
    observed_fingerprint: StrictStr = Field(min_length=10, max_length=128)


SubmitDeployAction = Literal[
    "deploy_inference_container",
    "deploy_inference_uv",
    "deploy_inference_ssh",
    "manage_inference_ssh",
    "prepare_inference_weights",
    "start_inference_container",
    "stop_inference_container",
    "retire_inference_container",
    "logs_inference_container",
    "build_plugin_image",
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


class PluginDeployJobSubmission(BaseModel):
    model_config = ConfigDict(extra="forbid")
    panel_bundle: ManagedPanelBundle | None = None

    action: SubmitDeployAction
    expected_deployment: StrictStr = Field(min_length=1, max_length=128)
    expected_runner_id: StrictStr = Field(min_length=1, max_length=128)
    target_project_ids: list[uuid.UUID] = Field(default_factory=list, max_length=200)
    deploy_inference: DeployInferenceContainerPayload | None = None
    deploy_uv: DeployInferenceUvPayload | None = None
    deploy_ssh: DeployInferenceSshPayload | None = None
    manage_ssh: ManageInferenceSshPayload | None = None
    manage_inference: ManageInferenceContainerPayload | None = None
    build_image: BuildPluginImagePayload | None = None

    @model_validator(mode="after")
    def _validate_payload_match(self) -> PluginDeployJobSubmission:
        if self.panel_bundle and self.action not in {
            "deploy_inference_container",
            "deploy_inference_uv",
            "deploy_inference_ssh",
        }:
            raise ValueError("只能在部署或更新推理实例时提交面板包。")
        populated = {
            "deploy_inference": self.deploy_inference is not None,
            "deploy_uv": self.deploy_uv is not None,
            "deploy_ssh": self.deploy_ssh is not None,
            "manage_ssh": self.manage_ssh is not None,
            "manage_inference": self.manage_inference is not None,
            "build_image": self.build_image is not None,
        }
        expected_field_map = {
            "deploy_inference_container": "deploy_inference",
            "deploy_inference_uv": "deploy_uv",
            "deploy_inference_ssh": "deploy_ssh",
            "manage_inference_ssh": "manage_ssh",
            "prepare_inference_weights": "manage_inference",
            "start_inference_container": "manage_inference",
            "stop_inference_container": "manage_inference",
            "retire_inference_container": "manage_inference",
            "logs_inference_container": "manage_inference",
            "build_plugin_image": "build_image",
        }
        expected_field = expected_field_map[self.action]
        if not populated[expected_field] or any(
            is_set for key, is_set in populated.items() if key != expected_field
        ):
            raise ValueError(f"{self.action} requires {expected_field} payload only")
        management = self.manage_ssh or self.manage_inference
        if management is not None:
            preparing = self.action == "prepare_inference_weights" or (
                self.manage_ssh is not None
                and self.manage_ssh.operation == "prepare_weights"
            )
            if preparing != (management.weights is not None):
                raise ValueError("仅准备权重操作需要提交授权和模型选择")
            if (
                preparing
                and self.manage_ssh
                and (
                    self.manage_ssh.runtime_mode != "uv_venv"
                    or self.manage_ssh.expected_revision is None
                )
            ):
                raise ValueError("远程权重管理需要指定 uv 实例和修订号")
        return self

    def extract_payload(self) -> dict[str, Any]:
        if self.action == "deploy_inference_container":
            assert self.deploy_inference is not None
            return self.deploy_inference.model_dump(mode="json")
        if self.action == "deploy_inference_uv":
            assert self.deploy_uv is not None
            return self.deploy_uv.model_dump(mode="json", exclude_none=True)
        if self.action == "deploy_inference_ssh":
            assert self.deploy_ssh is not None
            return self.deploy_ssh.model_dump(mode="json", exclude_none=True)
        if self.action == "manage_inference_ssh":
            assert self.manage_ssh is not None
            return self.manage_ssh.model_dump(mode="json")
        if self.action == "build_plugin_image":
            assert self.build_image is not None
            return self.build_image.model_dump(mode="json")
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

    remote_node_id: uuid.UUID | None = None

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
    configured_device: str | None = None
    available_devices: list[str] = Field(default_factory=list)
    supported_targets: list[dict[str, Any]] = Field(default_factory=list)
    resolved_image: str | None = None
    digest: str | None = None
    git_source: dict[str, Any] | None = None
    source_tree_sha256: str | None = None
    extras: list[str] = Field(default_factory=list)
    system_dependencies: list[str] = Field(default_factory=list)
    lockfile: str | None = None
    lockfile_sha256: str | None = None
    python_version: str | None = None
    entrypoint: list[str] | None = None
    weights: list[dict[str, Any]] = Field(default_factory=list)
    suggested_host_port: int | None = None
    selected_deployment: str | None = None
    single_target_auto: bool = False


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
    pending_start_job_id: uuid.UUID | None = None
    remote_node_id: uuid.UUID | None = None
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


class RunnerObservedContainerIn(BaseModel):
    model_config = ConfigDict(extra="forbid")

    installation_id: uuid.UUID
    container_id: StrictStr | None = Field(default=None, pattern=r"^[0-9a-f]{64}$")
    image_id: StrictStr | None = Field(default=None, pattern=r"^sha256:[0-9a-f]{64}$")
    running: StrictBool
    status: StrictStr = Field(min_length=1, max_length=32)
    exit_code: StrictInt | None = None
    started_at: StrictStr | None = Field(default=None, max_length=64)
    finished_at: StrictStr | None = Field(default=None, max_length=64)
    recorded_host_boot_id: uuid.UUID | None = None
    current_host_boot_id: uuid.UUID | None = None
    host_boot_changed: StrictBool = False
    driver_version: StrictStr | None = Field(default=None, max_length=64)
    has_live_pids: StrictBool | None = None


class PluginDeployNodePairIn(BaseModel):
    model_config = ConfigDict(extra="forbid")

    deployment: StrictStr = Field(min_length=1, max_length=64)
    hostname: StrictStr | None = Field(default=None, max_length=255)
    endpoint_host: StrictStr | None = Field(default=None, max_length=255)
    mode: Literal["create_only", "rotate"] | None = None
    expected_node_id: uuid.UUID | None = None

    @model_validator(mode="after")
    def _validate_pair_mode(self) -> PluginDeployNodePairIn:
        if self.mode == "rotate" and self.expected_node_id is None:
            raise ValueError("轮换凭据必须提供 expected_node_id。")
        if self.mode == "create_only" and self.expected_node_id is not None:
            raise ValueError("仅新增部署器模式不允许指定 expected_node_id。")
        if self.mode is None and self.expected_node_id is not None:
            raise ValueError("指定 expected_node_id 时必须设置 mode='rotate'。")
        return self


class PluginDeployNodeRecordOut(BaseModel):
    node_id: uuid.UUID
    deployment: str
    status: Literal["active", "revoked"]
    hostname: str | None = None
    endpoint_host: str | None = None
    created_at: str | None = None
    updated_at: str | None = None
    last_seen_at: str | None = None
    revoked_at: str | None = None


class PluginDeployNodePairOut(PluginDeployNodeRecordOut):
    token: str


class RunnerHeartbeatIn(BaseModel):
    model_config = ConfigDict(extra="forbid")

    deployment: StrictStr = Field(min_length=1, max_length=64)
    node_id: uuid.UUID | None = None
    runner_id: StrictStr = Field(min_length=1, max_length=128)
    runner_session_id: StrictStr | None = Field(
        default=None, min_length=1, max_length=128
    )
    host_boot_id: uuid.UUID | None = None
    kernel_boot_time: StrictStr | None = Field(default=None, max_length=64)
    observed_containers: list[RunnerObservedContainerIn] = Field(
        default_factory=list, max_length=64
    )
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
    supports_data_channels: StrictBool = False
    execution_modes: list[Literal["container", "uv_venv"]] | None = Field(
        default=None, max_length=4
    )
    build_enabled: StrictBool = False
    allowed_build_roots: list[StrictStr] = Field(default_factory=list, max_length=32)
    allowed_git_hosts: list[StrictStr] = Field(
        default_factory=lambda: ["github.com"], max_length=32
    )
    build_push_registries: list[StrictStr] = Field(default_factory=list, max_length=32)
    catalog_images: list[RunnerCatalogImageIn] = Field(
        default_factory=list, max_length=100
    )
    recover: StrictBool = False
    acknowledge_jobs: list[uuid.UUID] = Field(default_factory=list, max_length=64)


class RunnerHeartbeatOut(BaseModel):
    ok: bool
    deployment: str
    node_id: str | None = None
    runner_id: str
    runner_session_id: str | None = None
    online_nodes: int
    auto_recovery_enabled: bool = True
    enqueued_recovery_jobs: list[str] = Field(default_factory=list)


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
    requeue: StrictBool = False
    consume_attempt: StrictBool = False
    delay_seconds: StrictInt | None = Field(default=None, ge=1, le=300)
    waiting_for: list[StrictStr] | None = Field(default=None, max_length=16)
    blocker_code: StrictStr | None = Field(default=None, max_length=64)
    recovery_stage: StrictStr | None = Field(default=None, max_length=64)


class RunnerReconcileIn(BaseModel):
    model_config = ConfigDict(extra="forbid")

    deployment: StrictStr = Field(min_length=1, max_length=64)
    runner_id: StrictStr = Field(min_length=1, max_length=128)
    verified_clean: StrictBool
    message: StrictStr = Field(min_length=1, max_length=2000)
    result: dict[str, Any] | None = None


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


async def _validated_ssh_ips(host: str, db: AsyncSession) -> list[str]:
    from yoao_inference.host_guard import (
        InferenceAllowlistInvalid,
        InferenceHostDenied,
        resolve_pinned_inference_ips,
    )
    from app.services.plugin_egress_settings import (
        get_inference_security_profile,
        get_trusted_internal_networks,
    )

    _ = db
    try:
        _, ips = await asyncio.to_thread(
            resolve_pinned_inference_ips,
            host,
            security_profile=get_inference_security_profile(),
            trusted_internal_networks=get_trusted_internal_networks(),
        )
    except (InferenceHostDenied, InferenceAllowlistInvalid) as exc:
        raise HTTPException(
            422, detail={"error_code": "ssh_target_host_denied", "message": str(exc)}
        ) from None
    return ips


def _probe_paired_ssh_target(
    paired_cred: Mapping[str, Any], ip: str
) -> tuple[str, str, str | None]:
    from app.services.training_node_provisioner import load_ssh_deployer_module

    deployer = load_ssh_deployer_module()
    try:
        with deployer.connect_pinned_ssh(
            host=ip,
            port=int(paired_cred["ssh_port"]),
            username=str(paired_cred["ssh_username"]),
            expected_fingerprint=str(paired_cred["expected_host_key_fingerprint"]),
            auth_method="private_key",
            private_key=str(paired_cred["ssh_private_key"]),
        ) as client:
            return deployer.probe_remote_platform(client)
    except (
        deployer.SshDeployError,
        deployer.paramiko.SSHException,
        OSError,
        ValueError,
    ):
        raise HTTPException(
            422, "无法预检已配对远端节点的系统、架构和 Python，请检查节点状态与网络。"
        ) from None


@router.post("/resolve-target", response_model=ResolvePluginTargetOut)
async def resolve_plugin_target(
    data: ResolvePluginTargetIn,
    db: AsyncSession = Depends(get_db),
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
    if data.remote_node_id is not None:
        from app.services.remote_compute_nodes import (
            RemoteNodeError,
            unwrap_paired_node_credential_for_runtime,
        )

        if (
            data.execution_mode != "uv_venv"
            or not data.deployment
            or any(
                (data.target_os, data.target_arch, data.python_version, data.image_ref)
            )
        ):
            raise HTTPException(
                422, "远端 uv 预检须选择部署节点，且不能指定本机目标参数。"
            )
        try:
            paired_cred = await unwrap_paired_node_credential_for_runtime(
                db, data.remote_node_id
            )
        except RemoteNodeError as exc:
            raise HTTPException(
                status_code=exc.status_code,
                detail={"error_code": exc.code, "message": exc.message},
            ) from None
        ips = await _validated_ssh_ips(str(paired_cred["ssh_host"]), db)
        os_name, arch, _ = await asyncio.to_thread(
            _probe_paired_ssh_target, paired_cred, ips[0]
        )
        target_node = {"host_os": os_name, "host_arch": arch}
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
        python_version=None
        if data.execution_mode == "uv_venv"
        else (data.python_version or (target_node or {}).get("python_version")),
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
    suggested_host_port: int | None = None
    if target_node is not None and data.remote_node_id is None:
        from urllib.parse import urlparse

        from app.services.inference_topology_data import InferenceTopologyData

        raw_ports = target_node.get("allowed_ports") or []
        occupied_ports = set()
        for inst_entry in target_node.get("running_instances") or []:
            if isinstance(inst_entry, dict) and isinstance(
                inst_entry.get("host_port"), int
            ):
                occupied_ports.add(int(inst_entry["host_port"]))
        for reg in await InferenceTopologyData(db).registry_catalog():
            parsed_port = urlparse(reg.url).port
            if parsed_port is not None:
                occupied_ports.add(int(parsed_port))
        for p in raw_ports:
            if isinstance(p, int) and p not in occupied_ports:
                suggested_host_port = p
                break
    resolved["configured_device"] = (
        resolved.get("target", {}).get("device")
        if isinstance(resolved.get("target"), Mapping)
        else data.device
    )
    resolved["available_devices"] = sorted(
        {
            str(item["device"]).strip().lower()
            for item in (resolved.get("supported_targets") or [])
            if isinstance(item, Mapping) and item.get("device")
        }
    )
    resolved["suggested_host_port"] = suggested_host_port
    resolved["selected_deployment"] = (
        str(target_node["deployment"])
        if target_node and isinstance(target_node.get("deployment"), str)
        else None
    )
    resolved["single_target_auto"] = (
        len(online_nodes) == 1 and data.remote_node_id is None
    )
    return ResolvePluginTargetOut.model_validate(resolved)


@router.post("/inspect-source", response_model_exclude_unset=True)
async def inspect_plugin_source(
    data: InspectPluginSourceIn,
    db: AsyncSession = Depends(get_db),
    admin: IdentityActorFacts = Depends(require_roles(UserRole.SUPER_ADMIN)),
) -> InspectedPluginSourceOut:
    return await _inspect_source(
        data, db, requested_by_id=str(admin.id), role=admin.role
    )


async def _inspect_source(
    data: InspectPluginSourceIn, db: AsyncSession, *, requested_by_id: str, role: str
) -> InspectedPluginSourceOut:
    from app.services.inference_topology_data import InferenceTopologyData
    from app.services.plugin_egress_settings import get_inference_security_profile

    if data.git_source and get_inference_security_profile() == "strict":
        raise HTTPException(422, "严格安全档请使用受控源码目录或离线归档。")
    payload = data.model_dump(
        mode="json",
        exclude_none=True,
        exclude={"expected_runner_id", "expected_deployment"},
    )
    if data.remote_node_id:
        from app.services.remote_compute_nodes import get_remote_compute_node

        node = await get_remote_compute_node(db, data.remote_node_id)
        if node is None or node["status"] != "paired":
            raise HTTPException(409, "请先核对远端指纹并完成配对。")
        await _validated_ssh_ips(node["ssh_host"], db)
        payload["expected_host_key_fingerprint"] = node["host_key_fingerprint"]
    store = get_plugin_deploy_store()
    try:
        job = store.reserve(
            action="inspect_inference_source",
            payload=payload,
            requested_by_id=requested_by_id,
            requested_by_role=role,
            expected_deployment=data.expected_deployment,
            expected_runner_id=data.expected_runner_id,
            expected_binding=await verified_runner_binding(
                InferenceTopologyData(db), store.heartbeat(data.expected_deployment)
            ),
        )
        store.publish(job["id"])
    except (DeployerConflict, DeployerTargetChanged):
        raise HTTPException(409, "部署节点忙或已变更，请刷新后重试。") from None
    except DeployerValidationError as exc:
        raise HTTPException(422, str(exc)) from None
    except DeployerUnavailable:
        raise HTTPException(503, "目标部署节点未在线。") from None
    try:
        async with asyncio.timeout(120):
            while job["status"] in {"queued", "running"}:
                await asyncio.sleep(0.25)
                job = store.read(f"{job['id']}.json")
    except TimeoutError:
        raise HTTPException(504, "读取源码快照超时，请检查部署节点。") from None
    if job["status"] != "succeeded":
        raise HTTPException(422, job.get("error") or "无法校验插件源码。")
    snapshot = InspectedPluginSourceOut.model_validate(job["result"])
    if data.git_source:
        git = snapshot.git_source
        if (
            git is None
            or snapshot.local_source is not None
            or git.repo != data.git_source.repo
            or git.ref != data.git_source.ref
            or git.subdir != data.git_source.subdir
            or (
                data.git_source.commit_sha
                and git.commit_sha != data.git_source.commit_sha
            )
        ):
            raise HTTPException(422, "候选源码的提交或插件标识与请求不一致。")
    else:
        source = snapshot.local_source
        assert data.local_source is not None
        if (
            source is None
            or snapshot.git_source is not None
            or source.path != data.local_source.path
            or source.source_tree_sha256 != snapshot.source_tree_sha256
            or bool(source.offline_bundle_sha256) != data.offline_bundle
        ):
            raise HTTPException(422, "候选源码路径或摘要与请求不一致。")
    return snapshot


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


async def _assert_runner_node_binding(
    request: Request,
    db: AsyncSession,
    deployment: str,
    claimed_node_id: uuid.UUID | None = None,
) -> uuid.UUID | None:
    auth_ctx = get_plugin_deployer_auth_context(request)
    if auth_ctx.auth_kind == "node_token":
        if auth_ctx.deployment != deployment:
            raise HTTPException(
                status_code=403,
                detail={
                    "error_code": "plugin_deployer_node_deployment_mismatch",
                    "message": "节点凭据与上报的 deployment 标识不匹配。",
                },
            )
        if claimed_node_id is not None and claimed_node_id != auth_ctx.node_id:
            raise HTTPException(
                status_code=403,
                detail={
                    "error_code": "plugin_deployer_node_identity_mismatch",
                    "message": "节点凭据与上报的 node_id 不匹配。",
                },
            )
        return auth_ctx.node_id
    if claimed_node_id is not None:
        raise HTTPException(
            status_code=403,
            detail={
                "error_code": "plugin_deployer_node_identity_unverified",
                "message": "未持有节点独立凭据时不允许声明 node_id。",
            },
        )
    if auth_ctx.auth_kind == "deployer_runner":
        from app.services.inference_topology_data import InferenceTopologyData

        topology = InferenceTopologyData(db)
        if await topology.get_plugin_deploy_node_by_deployment(deployment) is not None:
            raise HTTPException(
                status_code=403,
                detail={
                    "error_code": "plugin_deployer_node_credential_required",
                    "message": "此部署节点已配对，请使用该节点的独立凭据。",
                },
            )
    return None


@router.post("/nodes/pair", response_model=PluginDeployNodePairOut)
async def pair_plugin_deployer_node(
    data: PluginDeployNodePairIn,
    request: Request,
    db: AsyncSession = Depends(get_db),
    admin: IdentityActorFacts = Depends(require_roles(UserRole.SUPER_ADMIN)),
) -> PluginDeployNodePairOut:
    from app.services.inference_topology_data import InferenceTopologyData

    deployment = data.deployment.strip()
    topology = InferenceTopologyData(db)

    await db.execute(
        text(
            "SELECT pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended(:lock_key, 0))"
        ),
        {"lock_key": f"plugin_deploy_node:{deployment}"},
    )
    existing = await topology.get_plugin_deploy_node_by_deployment(deployment)
    if data.mode == "create_only" and existing is not None:
        raise HTTPException(
            status_code=409,
            detail={
                "error_code": "plugin_deployer_node_already_exists",
                "message": f"部署器标识 {deployment} 已存在，请查看现有节点或显式轮换凭据。",
                "existing_node_id": str(existing["node_id"]),
                "existing_status": str(existing["status"]),
            },
        )
    if data.mode == "rotate":
        if existing is None or str(existing["node_id"]) != str(data.expected_node_id):
            raise HTTPException(
                status_code=409,
                detail={
                    "error_code": "plugin_deployer_node_target_mismatch",
                    "message": f"部署器 {deployment} 的台账身份已变化，请刷新列表后重试。",
                    "existing_node_id": str(existing["node_id"])
                    if existing is not None
                    else None,
                },
            )

    token = secrets.token_urlsafe(48)
    token_sha256 = hashlib.sha256(token.encode("utf-8")).hexdigest()
    try:
        record = await topology.register_plugin_deploy_node(
            node_id=uuid.uuid4(),
            deployment=deployment,
            token_sha256=token_sha256,
            hostname=data.hostname,
            endpoint_host=data.endpoint_host,
        )
    except ValueError as exc:
        raise HTTPException(
            status_code=422,
            detail={
                "error_code": "plugin_deployer_node_pair_invalid",
                "message": str(exc),
            },
        ) from None
    await AuditService.log(
        db,
        actor=admin,
        action="plugin_deploy_node.rotated"
        if data.mode == "rotate"
        else "plugin_deploy_node.paired",
        target_type="plugin_deploy_node",
        target_id=str(record["node_id"]),
        request=request,
        status_code=200,
        detail={
            "deployment": record["deployment"],
            "node_id": str(record["node_id"]),
            "mode": data.mode or "upsert",
        },
    )
    await db.commit()
    return PluginDeployNodePairOut(**dict(record), token=token)


@router.get("/nodes", response_model=list[PluginDeployNodeRecordOut])
async def list_plugin_deployer_nodes(
    db: AsyncSession = Depends(get_db),
    _admin: IdentityActorFacts = Depends(require_roles(UserRole.SUPER_ADMIN)),
) -> list[PluginDeployNodeRecordOut]:
    from app.services.inference_topology_data import InferenceTopologyData

    rows = await InferenceTopologyData(db).list_plugin_deploy_nodes()
    return [PluginDeployNodeRecordOut(**dict(item)) for item in rows]


@router.post("/nodes/{node_id}/revoke", response_model=PluginDeployNodeRecordOut)
async def revoke_plugin_deployer_node(
    node_id: uuid.UUID,
    request: Request,
    db: AsyncSession = Depends(get_db),
    admin: IdentityActorFacts = Depends(require_roles(UserRole.SUPER_ADMIN)),
) -> PluginDeployNodeRecordOut:
    from app.services.inference_topology_data import InferenceTopologyData

    record = await InferenceTopologyData(db).revoke_plugin_deploy_node(node_id)
    if record is None:
        raise HTTPException(
            status_code=404,
            detail={
                "error_code": "plugin_deployer_node_not_found",
                "message": "未找到对应的部署节点身份记录。",
            },
        )
    await AuditService.log(
        db,
        actor=admin,
        action="plugin_deploy_node.revoked",
        target_type="plugin_deploy_node",
        target_id=str(record["node_id"]),
        request=request,
        status_code=200,
        detail={
            "deployment": record["deployment"],
            "node_id": str(record["node_id"]),
        },
    )
    await db.commit()
    return PluginDeployNodeRecordOut(**dict(record))


def _is_auto_recovery_enabled() -> bool:
    raw = (
        os.environ.get("PLUGIN_DEPLOYER_AUTO_RECOVERY_ENABLED", "true").strip().lower()
    )
    return raw not in {"0", "false", "no", "off"}


def _is_legacy_takeover_enabled() -> bool:
    raw = (
        os.environ.get("PLUGIN_DEPLOYER_LEGACY_TAKEOVER_ENABLED", "true")
        .strip()
        .lower()
    )
    return raw not in {"0", "false", "no", "off"}


def _parse_iso_utc(raw: str | None) -> datetime | None:
    if not isinstance(raw, str) or not raw.strip():
        return None
    cleaned = raw.strip()
    if cleaned.startswith("0001-01-01"):
        return None
    try:
        dt = datetime.fromisoformat(cleaned.replace("Z", "+00:00"))
    except ValueError:
        return None
    return dt if dt.tzinfo is not None else dt.replace(tzinfo=UTC)


class LegacyTakeoverCheckItemOut(BaseModel):
    key: str
    label: str
    passed: bool
    message: str


class LegacyHostRebootPreflightOut(BaseModel):
    installation_id: str
    expected_revision: int
    expected_intent_revision: int
    status: str
    desired_state: str
    execution_mode: str
    owner_node_id: str | None = None
    deployment: str | None = None
    runner_id: str | None = None
    current_host_boot_id: str | None = None
    kernel_boot_time: str | None = None
    container_id: str | None = None
    image_id: str | None = None
    container_running: bool | None = None
    container_status: str | None = None
    exit_code: int | None = None
    started_at: str | None = None
    finished_at: str | None = None
    recorded_host_boot_id: str | None = None
    has_live_pids: bool | None = None
    host_port: int | None = None
    host_port_free: bool | None = None
    eligible: bool
    checks: list[LegacyTakeoverCheckItemOut] = Field(default_factory=list)
    blocking_reasons: list[str] = Field(default_factory=list)


class LegacyHostRebootTakeoverIn(BaseModel):
    model_config = ConfigDict(extra="forbid")

    expected_revision: StrictInt = Field(ge=1)
    expected_intent_revision: StrictInt = Field(ge=1)
    container_id: StrictStr = Field(pattern=r"^[0-9a-f]{64}$")
    owner_node_id: uuid.UUID
    current_host_boot_id: uuid.UUID
    deployment: StrictStr = Field(min_length=1, max_length=64)
    reason: StrictStr = Field(
        default="super_admin audited legacy host reboot takeover",
        min_length=1,
        max_length=500,
    )


async def _evaluate_legacy_takeover_preflight(
    installation_id: uuid.UUID,
    db: AsyncSession,
    store: PluginDeployJobStore,
    *,
    expected_deployment: str | None = None,
) -> tuple[LegacyHostRebootPreflightOut, Any, dict[str, Any] | None]:
    from app.services.inference_topology_data import InferenceTopologyData

    topology = InferenceTopologyData(db)
    inst_resp = await topology.get_plugin_installation(installation_id)
    if inst_resp is None:
        raise HTTPException(
            status_code=404,
            detail={
                "error_code": "plugin_installation_not_found",
                "message": "未找到目标推理插件安装记录。",
            },
        )
    inst = inst_resp.installation
    inst_str = str(inst.installation_id)
    lifecycle = await topology.get_plugin_installation_evidence(installation_id) or {}
    recorded_launch = (
        dict(lifecycle.get("launch"))
        if isinstance(lifecycle.get("launch"), Mapping)
        else {}
    )
    recorded_container_id = recorded_launch.get("container_id")
    recorded_boot_id = recorded_launch.get("host_boot_id")
    reg = await topology.registry_facts(installation_id)
    endpoint_url = reg.url if reg is not None else ""

    online_nodes = store.online_nodes()
    matched_node: dict[str, Any] | None = None
    if expected_deployment:
        matched_node = next(
            (n for n in online_nodes if n["deployment"] == expected_deployment), None
        )
    if matched_node is None:
        matched_node = next(
            (
                n
                for n in online_nodes
                if inst_str in (n.get("owned_installations") or [])
            ),
            None,
        )

    observed: dict[str, Any] | None = None
    if matched_node is not None:
        observed = next(
            (
                item
                for item in (matched_node.get("observed_containers") or [])
                if item.get("installation_id") == inst_str
            ),
            None,
        )

    host_port = urlparse(endpoint_url).port if endpoint_url else None
    occupied_ports = (
        set(matched_node.get("occupied_ports") or []) if matched_node else set()
    )
    host_port_free = (
        (host_port not in occupied_ports)
        if (matched_node is not None and host_port is not None)
        else None
    )

    obs_boot_id = observed.get("recorded_host_boot_id") if observed else None
    effective_recorded_boot = recorded_boot_id or obs_boot_id
    current_host_boot_id = (
        observed.get("current_host_boot_id") if observed else None
    ) or (matched_node.get("host_boot_id") if matched_node else None)
    kernel_boot_time_str = (
        matched_node.get("kernel_boot_time") if matched_node else None
    )
    kernel_boot_dt = _parse_iso_utc(kernel_boot_time_str)
    started_at_str = observed.get("started_at") if observed else None
    finished_at_str = observed.get("finished_at") if observed else None
    started_dt = _parse_iso_utc(started_at_str)
    finished_dt = _parse_iso_utc(finished_at_str)
    container_running = observed.get("running") if observed else None
    has_live_pids = observed.get("has_live_pids") if observed else None
    obs_container_id = observed.get("container_id") if observed else None
    node_id_str = matched_node.get("node_id") if matched_node else None
    effective_owner_node = (
        str(inst.owner_node_id) if inst.owner_node_id else node_id_str
    )

    checks: list[LegacyTakeoverCheckItemOut] = []

    def _add(key: str, label: str, passed: bool, message: str) -> None:
        checks.append(
            LegacyTakeoverCheckItemOut(
                key=key, label=label, passed=passed, message=message
            )
        )

    _add(
        "takeover_enabled",
        "存量接管开关",
        _is_legacy_takeover_enabled(),
        "后端允许执行受审计存量一次性接管。"
        if _is_legacy_takeover_enabled()
        else "后端已通过 PLUGIN_DEPLOYER_LEGACY_TAKEOVER_ENABLED 关闭存量一次性接管。",
    )
    _add(
        "installation_eligible_state",
        "实例类型与期望状态",
        inst.execution_mode == "container"
        and inst.status in {"active", "disabled"}
        and inst.desired_state == "running",
        "实例为本机容器模式且期望状态为 running。"
        if (
            inst.execution_mode == "container"
            and inst.status in {"active", "disabled"}
            and inst.desired_state == "running"
        )
        else f"仅支持容器模式且 desired_state=running 的未退役实例（当前 mode={inst.execution_mode}, status={inst.status}, desired_state={inst.desired_state}）。",
    )
    _add(
        "missing_host_boot_id",
        "缺少历史 host_boot_id（确属存量实例）",
        effective_recorded_boot is None,
        "确认该实例缺少历史 host_boot_id，适用一次性存量接管。"
        if effective_recorded_boot is None
        else f"该实例已具备历史 host_boot_id（{effective_recorded_boot}），请走标准无人值守自动恢复。",
    )
    _add(
        "node_online_and_bound",
        "归属部署节点在线且已配对",
        matched_node is not None
        and bool(node_id_str)
        and bool(current_host_boot_id)
        and (inst.owner_node_id is None or str(inst.owner_node_id) == str(node_id_str)),
        f"归属节点 {matched_node['deployment']} 在线且身份匹配。"
        if (
            matched_node is not None
            and bool(node_id_str)
            and bool(current_host_boot_id)
            and (
                inst.owner_node_id is None
                or str(inst.owner_node_id) == str(node_id_str)
            )
        )
        else "归属节点未在线、未完成独立节点配对、缺少当前 host_boot_id 或归属节点不匹配。",
    )
    _add(
        "container_identity_match",
        "容器身份未被外部替换",
        observed is not None
        and bool(obs_container_id)
        and (
            recorded_container_id is None or obs_container_id == recorded_container_id
        ),
        f"原容器 {obs_container_id[:12]} 与记录身份一致。"
        if (
            observed is not None
            and bool(obs_container_id)
            and (
                recorded_container_id is None
                or obs_container_id == recorded_container_id
            )
        )
        else "未观察到原容器或容器 ID 与平台记录不一致（疑似被外部替换）。",
    )
    _add(
        "container_not_running",
        "原容器处于非运行态",
        container_running is False,
        f"原容器已退出（status={observed.get('status') if observed else 'unknown'}, exit_code={observed.get('exit_code') if observed else None}）。"
        if container_running is False
        else "原容器仍在运行或状态未知，严禁离线接管。",
    )
    exited_before_boot = (
        kernel_boot_dt is not None
        and started_dt is not None
        and started_dt < kernel_boot_dt
        and (finished_dt is None or finished_dt < kernel_boot_dt)
    )
    _add(
        "exited_before_kernel_boot",
        "原容器启动/退出时间早于本次内核启动时刻",
        exited_before_boot,
        f"StartedAt ({started_at_str}) 早于当前内核启动时刻 ({kernel_boot_time_str})。"
        if exited_before_boot
        else f"无法证明容器早于本次宿主机开机前退出（StartedAt={started_at_str}, FinishedAt={finished_at_str}, KernelBoot={kernel_boot_time_str}）。",
    )
    _add(
        "cgroup_zero_live_pids",
        "原容器 cgroup 零存活进程",
        has_live_pids is False,
        "确认原容器 cgroup 无残留存活进程（0 PIDs）。"
        if has_live_pids is False
        else "原容器 cgroup 存在残留进程或未上报 cgroup 核验结果，拒绝接管。",
    )
    _add(
        "host_port_free",
        "目标宿主端口空闲",
        host_port_free is True,
        f"目标端口 {host_port} 当前空闲。"
        if host_port_free is True
        else f"目标端口 {host_port} 已被占用或不可核验。",
    )

    blocking_reasons = [c.message for c in checks if not c.passed]
    preflight = LegacyHostRebootPreflightOut(
        installation_id=inst_str,
        expected_revision=inst.revision,
        expected_intent_revision=inst.intent_revision,
        status=inst.status,
        desired_state=inst.desired_state,
        execution_mode=inst.execution_mode,
        owner_node_id=effective_owner_node,
        deployment=matched_node["deployment"] if matched_node else None,
        runner_id=matched_node["runner_id"] if matched_node else None,
        current_host_boot_id=current_host_boot_id,
        kernel_boot_time=kernel_boot_time_str,
        container_id=obs_container_id or recorded_container_id,
        image_id=(observed.get("image_id") if observed else None)
        or recorded_launch.get("image_id"),
        container_running=container_running,
        container_status=observed.get("status") if observed else None,
        exit_code=observed.get("exit_code") if observed else None,
        started_at=started_at_str,
        finished_at=finished_at_str,
        recorded_host_boot_id=effective_recorded_boot,
        has_live_pids=has_live_pids,
        host_port=host_port,
        host_port_free=host_port_free,
        eligible=len(blocking_reasons) == 0,
        checks=checks,
        blocking_reasons=blocking_reasons,
    )
    return preflight, inst_resp, matched_node


@router.get(
    "/installations/{installation_id}/legacy-takeover-preflight",
    response_model=LegacyHostRebootPreflightOut,
)
async def get_legacy_host_reboot_takeover_preflight(
    installation_id: uuid.UUID,
    db: AsyncSession = Depends(get_db),
    _admin: IdentityActorFacts = Depends(require_roles(UserRole.SUPER_ADMIN)),
) -> LegacyHostRebootPreflightOut:
    """Read-only preflight check for legacy offline container installations lacking host_boot_id."""
    store = get_plugin_deploy_store()
    preflight, _, _ = await _evaluate_legacy_takeover_preflight(
        installation_id, db, store
    )
    return preflight


@router.post(
    "/installations/{installation_id}/legacy-host-reboot-takeover",
    response_model=PluginDeployJobOut,
    status_code=202,
)
async def trigger_legacy_host_reboot_takeover(
    installation_id: uuid.UUID,
    data: LegacyHostRebootTakeoverIn,
    request: Request,
    db: AsyncSession = Depends(get_db),
    admin: IdentityActorFacts = Depends(require_roles(UserRole.SUPER_ADMIN)),
) -> PluginDeployJobOut:
    """One-shot super_admin audited takeover for legacy offline GPU plugin containers."""
    if not _is_legacy_takeover_enabled():
        raise HTTPException(
            status_code=403,
            detail={
                "error_code": "legacy_takeover_disabled",
                "message": "存量一次性接管开关已禁用。",
            },
        )
    store = get_plugin_deploy_store()
    preflight, inst_resp, matched_node = await _evaluate_legacy_takeover_preflight(
        installation_id, db, store, expected_deployment=data.deployment
    )
    inst = inst_resp.installation
    if (
        inst.revision != data.expected_revision
        or inst.intent_revision != data.expected_intent_revision
    ):
        raise HTTPException(
            status_code=409,
            detail={
                "error_code": "plugin_installation_conflict",
                "message": "安装修订版本或意图版本已变更，请刷新预检结果后重试。",
            },
        )
    if (
        matched_node is None
        or matched_node["deployment"] != data.deployment
        or str(matched_node.get("node_id") or "") != str(data.owner_node_id)
    ):
        raise HTTPException(
            status_code=409,
            detail={
                "error_code": "legacy_takeover_node_mismatch",
                "message": "目标部署节点或节点身份与预检绑定不匹配。",
            },
        )
    if str(preflight.current_host_boot_id or "") != str(data.current_host_boot_id):
        raise HTTPException(
            status_code=409,
            detail={
                "error_code": "legacy_takeover_boot_id_mismatch",
                "message": "当前宿主机 host_boot_id 已变化，请重新预检。",
            },
        )
    if str(preflight.container_id or "") != data.container_id:
        raise HTTPException(
            status_code=409,
            detail={
                "error_code": "legacy_takeover_container_mismatch",
                "message": "目标容器 ID 与当前宿主机实况不一致（疑似被外部替换），拒绝接管。",
            },
        )
    if not preflight.eligible:
        raise HTTPException(
            status_code=409,
            detail={
                "error_code": "legacy_takeover_preflight_failed",
                "message": "存量一次性接管预检未通过："
                + "；".join(preflight.blocking_reasons),
                "blocking_reasons": preflight.blocking_reasons,
            },
        )

    takeover_job_id = str(uuid.uuid4())
    legacy_evidence = {
        "container_id": data.container_id,
        "started_at": preflight.started_at,
        "finished_at": preflight.finished_at,
        "kernel_boot_time": preflight.kernel_boot_time,
        "has_live_pids": False,
        "host_port_free": True,
        "approved_by": str(admin.id),
        "reason": data.reason,
    }
    try:
        job, _ = store.enqueue_recovery_job(
            deployment=matched_node["deployment"],
            runner_id=matched_node["runner_id"],
            installation_id=str(installation_id),
            previous_host_boot_id=None,
            current_host_boot_id=str(data.current_host_boot_id),
            intent_revision=inst.intent_revision,
            expected_revision=inst.revision,
            termination_kind="legacy_host_reboot_takeover",
            gpu_resource_id=inst.resource.gpu_resource_id,
            host_port=preflight.host_port,
            requested_by_id=str(admin.id),
            requested_by_role=admin.role,
            extra_payload={
                "takeover_job_id": takeover_job_id,
                "owner_node_id": str(data.owner_node_id),
                "container_id": data.container_id,
                "legacy_evidence": legacy_evidence,
            },
            raise_on_conflict=True,
        )
    except DeployerConflict as exc:
        raise HTTPException(
            status_code=409,
            detail={
                "error_code": "plugin_deploy_conflict",
                "message": "目标实例或 GPU/端口已有活跃或待核查任务，无法同时发起存量接管。",
                "job_id": exc.job_id,
            },
        ) from None
    except (DeployerTargetChanged, DeployerValidationError) as exc:
        raise HTTPException(status_code=409, detail=str(exc)) from None

    assert job is not None
    await AuditService.log(
        db,
        actor=admin,
        action=AuditAction.PLUGIN_DEPLOY_REQUESTED,
        target_type="plugin_deploy_job",
        target_id=job["id"],
        request=request,
        status_code=202,
        detail={
            "action": "legacy_host_reboot_takeover",
            "installation_id": str(installation_id),
            "takeover_job_id": takeover_job_id,
            "deployment": matched_node["deployment"],
            "owner_node_id": str(data.owner_node_id),
            "current_host_boot_id": str(data.current_host_boot_id),
            "container_id": data.container_id,
            "reason": data.reason,
        },
    )
    await db.commit()
    return PluginDeployJobOut.model_validate(job)


@router.post("/runners/heartbeat", response_model=RunnerHeartbeatOut)
async def report_plugin_deployer_heartbeat(
    data: RunnerHeartbeatIn,
    request: Request,
    db: AsyncSession = Depends(get_db),
    _admin: IdentityActorFacts = Depends(require_plugin_deployer_auth),
) -> RunnerHeartbeatOut:
    bound_node_id = await _assert_runner_node_binding(
        request, db, data.deployment, data.node_id
    )
    store = get_plugin_deploy_store()
    try:
        recorded = store.record_node_heartbeat(
            {
                "deployment": data.deployment,
                "node_id": str(bound_node_id) if bound_node_id is not None else None,
                "runner_id": data.runner_id,
                "runner_session_id": data.runner_session_id or data.runner_id,
                "host_boot_id": (
                    str(data.host_boot_id) if data.host_boot_id is not None else None
                ),
                "kernel_boot_time": data.kernel_boot_time,
                "observed_containers": [
                    item.model_dump(mode="json") for item in data.observed_containers
                ],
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
                "supports_data_channels": data.supports_data_channels,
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

    auto_recovery_enabled = _is_auto_recovery_enabled()
    enqueued_recovery_jobs: list[str] = []
    if auto_recovery_enabled and bound_node_id is not None and data.observed_containers:
        from app.services.inference_topology_data import InferenceTopologyData

        remote_ids = {target.installation_id for target in data.ssh_targets}
        offline = {
            obs.installation_id: obs
            for obs in data.observed_containers
            if not obs.running
            and obs.host_boot_changed
            and obs.recorded_host_boot_id is not None
            and obs.current_host_boot_id is not None
            and obs.recorded_host_boot_id != obs.current_host_boot_id
            and obs.current_host_boot_id == data.host_boot_id
            and obs.installation_id not in remote_ids
        }
        if offline:
            topology = InferenceTopologyData(db)
            eligible = {
                item.registry_id: item.installation
                for item in await topology.list_plugin_installations()
                if item.installation.installation_id in offline
                and item.installation.execution_mode == "container"
                and item.installation.desired_state == "running"
                and item.installation.status in {"active", "disabled"}
                and item.installation.owner_node_id == bound_node_id
            }
            registries = await topology.registry_catalog() if eligible else ()
            for registry in registries:
                inst = eligible.get(registry.id)
                if inst is None:
                    continue
                obs = offline[inst.installation_id]
                try:
                    job, created = store.enqueue_recovery_job(
                        deployment=recorded["deployment"],
                        runner_id=recorded["runner_id"],
                        installation_id=str(inst.installation_id),
                        previous_host_boot_id=str(obs.recorded_host_boot_id),
                        current_host_boot_id=str(obs.current_host_boot_id),
                        intent_revision=inst.intent_revision,
                        expected_revision=inst.revision,
                        termination_kind="host_reboot",
                        gpu_resource_id=inst.resource.gpu_resource_id,
                        host_port=urlparse(registry.url).port,
                    )
                except (DeployerTargetChanged, DeployerValidationError, OSError):
                    continue
                if created and job is not None:
                    enqueued_recovery_jobs.append(job["id"])

    return RunnerHeartbeatOut(
        ok=True,
        deployment=recorded["deployment"],
        node_id=recorded.get("node_id"),
        runner_id=recorded["runner_id"],
        runner_session_id=recorded.get("runner_session_id"),
        online_nodes=len(store.online_nodes()),
        auto_recovery_enabled=auto_recovery_enabled,
        enqueued_recovery_jobs=enqueued_recovery_jobs,
    )


@router.post("/runners/claim", response_model=RunnerClaimOut)
async def claim_plugin_deploy_job(
    data: RunnerClaimIn,
    request: Request,
    db: AsyncSession = Depends(get_db),
    _admin: IdentityActorFacts = Depends(require_plugin_deployer_auth),
) -> RunnerClaimOut:
    await _assert_runner_node_binding(request, db, data.deployment)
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
    request: Request,
    db: AsyncSession = Depends(get_db),
    _admin: IdentityActorFacts = Depends(require_plugin_deployer_auth),
) -> PluginDeployJobOut:
    await _assert_runner_node_binding(request, db, data.deployment)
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
            requeue=data.requeue,
            consume_attempt=data.consume_attempt,
            delay_seconds=data.delay_seconds,
            waiting_for=data.waiting_for,
            blocker_code=data.blocker_code,
            recovery_stage=data.recovery_stage,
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
    request: Request,
    db: AsyncSession = Depends(get_db),
    _admin: IdentityActorFacts = Depends(require_plugin_deployer_auth),
) -> dict[str, Any]:
    await _assert_runner_node_binding(request, db, deployment)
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
    request: Request,
    db: AsyncSession = Depends(get_db),
    _admin: IdentityActorFacts = Depends(require_plugin_deployer_auth),
) -> PluginDeployJobOut:
    await _assert_runner_node_binding(request, db, data.deployment)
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
    ui_trial_passed: bool = True
    ui_trial_skipped: bool = True
    ui_trial_panels: list[dict[str, Any]] = Field(default_factory=list)
    ui_trial_reason: str | None = None


class RunnerCutoverIn(plugin_cutover.CutoverIdentity):
    retire_previous_when_quiescent: StrictBool = True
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


class RunnerCutoverStatusOut(plugin_cutover.CutoverIdentity):
    committed: bool = False
    abandoned: bool = False
    evidence_consistent: bool = False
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
    from yoao.contracts.inference.routing import RoutingUnavailable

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

    open_scopes = 0
    if settings.inference_routing_url.strip():
        try:
            snapshot = await RoutingAuthority().runtime_snapshot([inst.registry_id])
            if not snapshot.registries:
                raise RoutingUnavailable()
            open_scopes = snapshot.registries[0].open_scopes
        except RoutingUnavailable:
            raise HTTPException(
                status_code=503,
                detail={
                    "error_code": "plugin_routing_quiescence_check_failed",
                    "message": "无法核实该实例的在途路由请求，拒绝按零在途放行。",
                },
            ) from None

    in_flight = running_batch + frozen_exec + open_scopes
    return RunnerInstallationInFlightOut(
        installation_id=str(installation_id),
        registry_id=str(inst.registry_id),
        status=inst.installation.status,
        revision=inst.installation.revision,
        idle=(in_flight == 0),
        in_flight_jobs=in_flight,
        quiescence_reason="member_not_quiescent" if open_scopes else None,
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
    "iVBORw0KGgoAAAANSUhEUgAAAAgAAAAICAIAAABLbSncAAAAEklEQVR4nGP8z4AdMOEQH6QSAM1BAQ/oQeJvAAAAAElFTkSuQmCC"
)


@router.post(
    "/runners/installations/{installation_id}/fixed-sample-smoke",
    include_in_schema=False,
    response_model=RunnerCandidateSmokeOut,
)
async def run_runner_installation_fixed_sample_smoke(
    installation_id: uuid.UUID,
    data: RunnerCandidateSmokeIn,
    request: Request,
    db: AsyncSession = Depends(get_db),
    _admin: IdentityActorFacts = Depends(require_plugin_deployer_auth),
) -> RunnerCandidateSmokeOut:
    import base64
    from app.services.inference_backend_control import backend_control_service
    from app.api.v1.admin_plugin_installations import _installation
    from app.services.inference_model_execution import (
        candidate_trial_model_execution_port,
        model_execution_port,
    )
    from app.services.inference_topology_data import InferenceTopologyData
    from app.services.prediction_shapes import to_internal_shape
    from yoao.contracts.inference.execution import (
        FrozenModelOperation,
        ModelExecutionError,
        thaw_json,
    )

    topology = InferenceTopologyData(db)
    inst = await _installation(db, installation_id, request)
    registry = await topology.registry_facts(inst.registry_id)
    params = (registry.extra_params or {}) if registry is not None else {}
    candidate = None
    if data.previous_installation_id is not None or "plugin_update_candidate" in params:
        marker = params.get("plugin_update_candidate")
        try:
            candidate = plugin_cutover.CutoverIdentity(
                job_id=marker["job_id"],
                previous_installation_id=data.previous_installation_id,
                candidate_installation_id=installation_id,
            )
        except (TypeError, KeyError, ValueError):
            raise HTTPException(
                409, detail={"error_code": "plugin_candidate_not_reserved"}
            ) from None
        job = candidate.original_job(get_plugin_deploy_store())
        if (
            not candidate.matches_reservation(marker)
            or job is None
            or job["status"] != "running"
        ):
            raise HTTPException(
                409, detail={"error_code": "plugin_candidate_not_reserved"}
            )
        await _assert_runner_node_binding(request, db, job["deployment"])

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

    manifest = inst.installation.manifest
    primary_model = manifest.models[0] if manifest.models else None
    predict_ctx: dict[str, Any] = {}
    if manifest.weight_plan is not None:
        approval = PluginAssetApprovalState.model_validate(
            await topology.get_plugin_asset_approval(installation_id)
        )
        if not approval.decision or not approval.decision.approved:
            raise HTTPException(422, detail="固定样本试跑需要已授权的模型规格")
        selection = approval.decision.approved[0]
        primary_model = next(m for m in manifest.models if m.id == selection.model_id)
        predict_ctx["model_variants"] = selection.variants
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
        execution_port = (
            candidate_trial_model_execution_port(db, inst.registry_id)
            if candidate is not None
            else model_execution_port(db)
        )
        execution = await execution_port.execute(smoke_request)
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
    from app.services.plugin_rpc_proxy import run_candidate_ui_synthetic_trial

    ui_trial = await run_candidate_ui_synthetic_trial(
        db,
        installation_id,
        expected_revision=inst.installation.revision,
        installation=inst,
    )
    if not ui_trial["passed"]:
        raise HTTPException(
            status_code=422,
            detail={
                "error_code": "plugin_candidate_ui_trial_failed",
                "message": f"候选实例声明式 UI 合成试运行未通过：{ui_trial['reason']}",
                "ui_trial": ui_trial,
            },
        )
    if candidate is not None:
        if (
            not await plugin_cutover.lock_identity(db, candidate)
            or await plugin_cutover.decision(db, candidate) is not None
            or not await candidate.change_candidate(
                db, "record_smoke", inst.installation.revision
            )
        ):
            raise HTTPException(
                409, detail={"error_code": "plugin_candidate_changed_during_smoke"}
            )
        await db.commit()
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
        ui_trial_passed=bool(ui_trial["passed"]),
        ui_trial_skipped=bool(ui_trial["skipped"]),
        ui_trial_panels=list(ui_trial.get("panels") or []),
        ui_trial_reason=ui_trial.get("reason"),
    )


async def _resolve_cutover(
    db: AsyncSession,
    identity: plugin_cutover.CutoverIdentity,
    *,
    abandon: tuple[Request, IdentityActorFacts] | None = None,
) -> RunnerCutoverStatusOut:
    from sqlalchemy.exc import DBAPIError

    try:
        if not await plugin_cutover.lock_identity(db, identity):
            return RunnerCutoverStatusOut(
                **identity.model_dump(), message="切流正在处理，请按原作业继续核查。"
            )
        decision = await plugin_cutover.decision(db, identity)
        return await _cutover_evidence(db, identity, decision, abandon=abandon)
    except DBAPIError:
        await db.rollback()
        return RunnerCutoverStatusOut(
            **identity.model_dump(),
            message="平台暂时无法核实切流记录，请保留两个实例并重试核查。",
        )


async def _cutover_evidence(
    db: AsyncSession,
    identity: plugin_cutover.CutoverIdentity,
    decision: tuple[str, dict[str, Any]] | None,
    *,
    abandon: tuple[Request, IdentityActorFacts] | None = None,
) -> RunnerCutoverStatusOut:
    pending = RunnerCutoverStatusOut(
        job_id=identity.job_id,
        previous_installation_id=identity.previous_installation_id,
        candidate_installation_id=identity.candidate_installation_id,
        message="切流结果未决，请保留两个实例并按原作业继续核查。",
    )
    if decision is not None and not identity.matches(decision[1]):
        return pending
    targets = await plugin_cutover.locked_targets(db, identity)
    if targets is None:
        return pending
    prev, cand, old_pool, new_pool = targets
    from app.services.inference_topology_data import InferenceTopologyData

    registry = await InferenceTopologyData(db).registry_facts(cand.registry_id)
    params = (registry.extra_params or {}) if registry is not None else {}
    reserved = identity.matches_reservation(params.get("plugin_update_candidate"))
    if old_pool is not None:
        previous_pool_id = old_pool.id
    elif decision is not None:
        try:
            previous_pool_id = uuid.UUID(str(decision[1].get("previous_pool_id")))
        except ValueError:
            return pending
    else:
        return pending
    previous_bindings = await plugin_cutover.project_bindings(db, previous_pool_id)
    candidate_bindings = await plugin_cutover.project_bindings(db, new_pool.id)
    pending.previous_status = prev.installation.status
    pending.previous_revision = prev.installation.revision
    pending.candidate_status = cand.installation.status
    pending.candidate_revision = cand.installation.revision
    pending.previous_referenced_project_ids = sorted(
        set().union(*previous_bindings.values())
    )
    pending.candidate_referenced_project_ids = sorted(
        set().union(*candidate_bindings.values())
    )

    if decision is None:
        store = get_plugin_deploy_store()
        job = identity.original_job(store)
        if (
            abandon is None
            or not reserved
            or old_pool is None
            or pending.candidate_referenced_project_ids
            or job is None
            or not (
                job.get("requires_inspection")
                or identity.pending_job(
                    store, candidate_revision=cand.installation.revision
                )
            )
        ):
            return pending
        request, actor = abandon
        await _assert_runner_node_binding(request, db, job["deployment"])
        detail = {
            **identity.model_dump(mode="json"),
            "previous_pool_id": str(old_pool.id),
            "candidate_pool_id": str(new_pool.id),
            "candidate_revision": cand.installation.revision,
        }
        await AuditService.log(
            db,
            actor=actor,
            action=plugin_cutover.ABANDONED,
            target_type="ml_backend",
            target_id=str(cand.registry_id),
            request=request,
            status_code=200,
            detail=detail,
        )
        await db.commit()
        decision = plugin_cutover.ABANDONED, detail

    action, detail = decision
    if (
        detail.get("candidate_pool_id") != str(new_pool.id)
        or detail.get("candidate_revision") != cand.installation.revision
        or (old_pool is not None and detail.get("previous_pool_id") != str(old_pool.id))
    ):
        return pending
    if action == plugin_cutover.ABANDONED:
        if not reserved or old_pool is None or pending.candidate_referenced_project_ids:
            return pending
        pending.abandoned = True
        pending.message = "平台已终止该作业的切流，候选实例未被项目引用。"
    else:
        if (
            cand.installation.status != "active"
            or "plugin_update_candidate" in params
            or not new_pool.enabled
            or pending.previous_referenced_project_ids
            or detail.get("candidate_bindings") != candidate_bindings
            or not await plugin_cutover.previous_matches_commit(db, targets, detail)
        ):
            return pending
        pending.committed = True
        pending.cutover_result = _cutover_out_from_committed_detail(detail, targets)
        pending.message = "平台已确认切流提交且项目绑定一致。"
    pending.evidence_consistent = True
    return pending


def _cutover_out_from_committed_detail(
    detail: Mapping[str, Any], targets: plugin_cutover.Targets
) -> RunnerCutoverOut:
    previous = targets.previous.installation
    return RunnerCutoverOut(
        previous_installation_id=str(detail["previous_installation_id"]),
        candidate_installation_id=str(detail["candidate_installation_id"]),
        migrated_project_ids=[
            str(pid) for pid in (detail.get("migrated_project_ids") or [])
        ],
        replaced_primary_bindings=int(detail.get("replaced_primary_bindings") or 0),
        previous_status=previous.status,
        previous_revision=previous.revision,
        previous_retired=previous.status == "retired",
        job_id=str(detail["job_id"]),
        already_committed=True,
    )


@router.get(
    "/runners/installations/cutover-status",
    include_in_schema=False,
    response_model=RunnerCutoverStatusOut,
)
async def get_runner_plugin_cutover_status(
    previous_installation_id: uuid.UUID,
    candidate_installation_id: uuid.UUID,
    job_id: uuid.UUID,
    db: AsyncSession = Depends(get_db),
    _admin: IdentityActorFacts = Depends(require_plugin_deployer_auth),
) -> RunnerCutoverStatusOut:
    return await _resolve_cutover(
        db,
        plugin_cutover.CutoverIdentity(
            previous_installation_id=previous_installation_id,
            candidate_installation_id=candidate_installation_id,
            job_id=job_id,
        ),
    )


@router.post(
    "/runners/installations/cutover-abandon",
    include_in_schema=False,
    response_model=RunnerCutoverStatusOut,
)
async def abandon_runner_plugin_cutover(
    data: plugin_cutover.CutoverIdentity,
    request: Request,
    db: AsyncSession = Depends(get_db),
    admin: IdentityActorFacts = Depends(require_plugin_deployer_auth),
) -> RunnerCutoverStatusOut:
    return await _resolve_cutover(db, data, abandon=(request, admin))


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

    if not await plugin_cutover.lock_identity(db, data):
        raise HTTPException(
            status_code=409, detail={"error_code": "plugin_cutover_concurrent_conflict"}
        )
    decision = await plugin_cutover.decision(db, data)
    if decision is not None:
        action, detail = decision
        if not data.matches(detail):
            raise HTTPException(
                status_code=409, detail={"error_code": "plugin_cutover_job_id_conflict"}
            )
        if action == plugin_cutover.ABANDONED:
            raise HTTPException(
                status_code=409, detail={"error_code": "plugin_cutover_abandoned"}
            )
        evidence = await _cutover_evidence(db, data, decision)
        if evidence.cutover_result is None:
            raise HTTPException(
                status_code=409,
                detail={"error_code": "plugin_cutover_evidence_inconsistent"},
            )
        return evidence.cutover_result

    targets = await plugin_cutover.locked_targets(db, data)
    if targets is None or targets.old_pool is None:
        raise HTTPException(
            status_code=409, detail={"error_code": "plugin_cutover_concurrent_conflict"}
        )
    topology = InferenceTopologyData(db)
    prev, cand, old_pool, new_pool = targets
    store = get_plugin_deploy_store()
    job = data.original_job(store)
    if job is None or not data.pending_job(
        store, candidate_revision=cand.installation.revision
    ):
        raise HTTPException(
            status_code=409, detail={"error_code": "plugin_cutover_job_id_conflict"}
        )
    await _assert_runner_node_binding(request, db, job["deployment"])
    if cand.installation.status != "active":
        raise HTTPException(
            status_code=409,
            detail={
                "error_code": "plugin_candidate_not_active",
                "message": "候选实例未处于 active 状态，禁止切换流量与项目绑定。",
            },
        )
    await require_managed_panels(db, cand.installation, job_id=data.job_id)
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

    cand_members = await topology.pool_members(new_pool.id)
    if (
        new_pool.legacy_instance_id != cand.registry_id
        or new_pool.capability_fingerprint is None
        or len(cand_members) != 1
        or cand_members[0].registry_id != cand.registry_id
        or any((await plugin_cutover.project_bindings(db, new_pool.id)).values())
    ):
        raise HTTPException(
            status_code=409, detail={"error_code": "plugin_candidate_topology_changed"}
        )

    try:
        await topology.lock_plugin_registry(prev.registry_id)
        cur_prev = await topology.get_plugin_installation(data.previous_installation_id)
        if (
            cur_prev is None
            or cur_prev.installation.revision != prev.installation.revision
        ):
            raise HTTPException(
                status_code=409,
                detail={"error_code": "plugin_cutover_revision_conflict"},
            )
        if not await data.change_candidate(db, "publish", cand.installation.revision):
            raise HTTPException(
                status_code=409,
                detail={"error_code": "plugin_candidate_smoke_not_verified"},
            )
        if cand_members[0].traffic_state != "active":
            await topology.resume_member(new_pool.id, cand.registry_id)
        if not new_pool.enabled:
            await topology.patch_pool(new_pool.id, {"enabled": True})
        mig_raw = await db.scalar(
            text(
                "SELECT yoao_inference_topology_v1.migrate_plugin_project_pool_bindings("
                "CAST(:old_pool AS uuid), CAST(:new_pool AS uuid))"
            ),
            {"old_pool": old_pool.id, "new_pool": new_pool.id},
        )
        mig_obj = json.loads(mig_raw) if isinstance(mig_raw, str) else mig_raw
        migrated_project_ids = [str(pid) for pid in mig_obj["migrated_project_ids"]]
        replaced_primary = await db.scalar(
            text(
                "SELECT yoao_workspace_v1.replace_primary_backend_bindings("
                "CAST(:old_pool AS uuid), CAST(:new_pool AS uuid))"
            ),
            {"old_pool": old_pool.id, "new_pool": new_pool.id},
        )
        await topology.drain_member(old_pool.id, prev.registry_id)
        if old_pool.enabled:
            await topology.patch_pool(old_pool.id, {"enabled": False})

        should_disable_prev = True
        if not data.retire_previous_when_quiescent:
            should_disable_prev = prev_inflight.idle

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
            "job_id": str(data.job_id),
            "previous_pool_id": str(old_pool.id),
            "candidate_pool_id": str(new_pool.id),
            "candidate_revision": cand.installation.revision,
            "candidate_bindings": await plugin_cutover.project_bindings(
                db, new_pool.id
            ),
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
            action=plugin_cutover.COMMITTED,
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
        job_id=str(data.job_id),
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


async def _check_tracked_source(
    db: AsyncSession,
    *,
    source: Mapping[str, Any],
    plugin_id: str,
    device: str,
    node: Mapping[str, Any] | None,
    remote: bool,
    ssh_target: Mapping[str, Any] | None,
    checked_at: str,
) -> dict[str, Any]:
    fields: dict[str, Any] = {
        "last_checked_at": checked_at,
        "last_check_error": None,
        "offline": False,
        "target_supported": True,
        "target_unsupported_reason": None,
        "supported_targets": [],
    }
    remote_node_id = (ssh_target or {}).get("remote_node_id")
    local = source.get("local_source")
    git = source.get("git_source")
    if not node or (remote and not remote_node_id):
        fields["last_check_error"] = "纳管节点离线或 SSH 节点尚未配对。"
        fields["offline"] = True
        return fields
    if not (git or local):
        fields["last_check_error"] = "缺少已安装源码来源，请先迁移该实例。"
        return fields
    data = InspectPluginSourceIn(
        expected_deployment=node["deployment"],
        expected_runner_id=node["runner_id"],
        remote_node_id=remote_node_id,
        device=device,
        git_source=InspectGitSourceIn(
            repo=git["repo"], ref=git["ref"], subdir=git["subdir"]
        )
        if git
        else None,
        local_source=LocalPluginLocationIn(path=local["path"]) if local else None,
        offline_bundle=bool(local and local.get("offline_bundle_sha256")),
    )
    try:
        snapshot = await _inspect_source(
            data, db, requested_by_id="update-check", role="system"
        )
    except HTTPException as exc:
        fields["last_check_error"] = str(exc.detail)
        fields["offline"] = exc.status_code in (503, 504)
        return fields
    if snapshot.plugin_id != plugin_id:
        fields["last_check_error"] = "源码中的插件标识与已安装实例不一致。"
        return fields
    fields.update(
        last_successful_check_at=checked_at,
        upstream_source_tier="third_party",
        upstream_source_tree_sha256=snapshot.source_tree_sha256,
        upstream_lockfile_sha256=snapshot.lockfile_sha256,
        upstream_commit_sha=snapshot.git_source.commit_sha
        if snapshot.git_source
        else None,
        upstream_git_source=snapshot.git_source.model_dump()
        if snapshot.git_source
        else None,
        upstream_local_source=snapshot.local_source.model_dump(exclude_none=True)
        if snapshot.local_source
        else None,
        upstream_version=snapshot.version,
        upstream_permissions=snapshot.permissions,
        upstream_models=snapshot.models,
        upstream_device=device,
        upstream_asset_manifest_sha256=snapshot.asset_manifest_sha256,
    )
    if "ui" in snapshot.model_fields_set:
        fields.update(
            upstream_ui=snapshot.ui,
            upstream_ui_digest=snapshot.source_tree_sha256,
        )
    return fields


async def _build_installation_update_evaluations(
    db: AsyncSession,
    *,
    installation_id: uuid.UUID | None = None,
    refresh_upstream: bool = False,
    sync_catalog: bool = False,
    include_superseded: bool = False,
) -> list[PluginInstallationUpdateStatusOut]:
    from app.services.inference_topology_data import InferenceTopologyData
    from app.services.plugin_catalog_sync import (
        PluginCatalogSyncError,
        get_cached_official_plugin_catalog,
        sync_official_plugin_catalog,
    )
    from app.services.plugin_egress_settings import (
        get_inference_security_profile,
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
    security_profile = get_inference_security_profile()
    check_started_at = utc_now_iso() if refresh_upstream else None
    catalog_error: str | None = None
    if refresh_upstream:
        tracked = (
            state_store.read(str(installation_id)).get("tracked_source")
            if installation_id
            else None
        )
        if (
            sync_catalog
            and security_profile != "strict"
            and (not tracked or tracked.get("source_tier") == "official")
        ):
            try:
                catalog = await sync_official_plugin_catalog()
            except (PluginCatalogSyncError, OSError, ValueError, RuntimeError) as exc:
                catalog_error = f"官方目录同步失败：{exc}"
                catalog = get_cached_official_plugin_catalog()
        else:
            catalog = get_cached_official_plugin_catalog()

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

    results: list[PluginInstallationUpdateStatusOut] = []
    for item in all_installations:
        inst = item.installation
        if installation_id is not None and inst.installation_id != installation_id:
            continue
        inst_id_str = str(inst.installation_id)
        plugin_id = inst.manifest.plugin_id
        saved = state_store.read(inst_id_str)
        successor = saved.get("superseded_by_installation_id")
        if inst.status == "retired" or successor:
            if include_superseded and successor:
                results.append(
                    PluginInstallationUpdateStatusOut(
                        installation_id=inst_id_str,
                        plugin_id=plugin_id,
                        execution_mode=inst.execution_mode,
                        policy=saved["policy"],
                        installed_version=inst.manifest.version,
                        can_platform_update=False,
                        superseded_by_installation_id=successor,
                        supersedes_installation_id=saved.get(
                            "supersedes_installation_id"
                        ),
                    )
                )
            continue
        owner_node = attach_node_target_platform(
            store.node_for_installation(inst_id_str), store.directory
        )
        ssh_target = store.ssh_target_for_installation(inst_id_str)
        is_ssh_managed = ssh_target is not None or bool(saved.get("is_ssh_managed"))
        inst_device = str(inst.manifest.resource.device or "cpu").lower()
        tracked_source = saved.get("tracked_source")
        source_tier = (tracked_source or {}).get("source_tier", inst.source_tier)
        if check_started_at is not None:
            ssh_facts = None
            if is_ssh_managed:
                ssh_facts = NodeTargetPlatformStore(
                    store.directory
                ).read_ssh_target_platform(inst_id_str)
                if ssh_target:
                    ssh_facts.update(
                        {key: value for key, value in ssh_target.items() if value}
                    )
            if inst.execution_mode == "uv_venv" and source_tier != "official":
                fields = await _check_tracked_source(
                    db,
                    source=tracked_source or {},
                    plugin_id=plugin_id,
                    device=inst_device,
                    node=owner_node,
                    remote=is_ssh_managed,
                    ssh_target=ssh_target,
                    checked_at=check_started_at,
                )
            else:
                fields = await check_update_candidate(
                    catalog=catalog,
                    catalog_error=catalog_error,
                    plugin_id=plugin_id,
                    mode=inst.execution_mode,
                    device=inst_device,
                    node=owner_node,
                    ssh_facts=ssh_facts,
                    tracked_ref=saved.get("tracked_image_ref"),
                    checked_at=check_started_at,
                    tracked_source=tracked_source,
                )
            if inst.execution_mode == "uv_venv":
                fields.update(
                    tracked_source=tracked_source,
                    installed_source_tree_sha256=saved.get(
                        "installed_source_tree_sha256"
                    ),
                    installed_commit_sha=saved.get("installed_commit_sha"),
                )
            saved = state_store.merge_check_state(inst_id_str, fields)
            tracked_source = saved.get("tracked_source")
            source_tier = (tracked_source or {}).get("source_tier", inst.source_tier)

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
        if saved.get("last_check_error") and not saved.get("offline"):
            extra_blocked.append(f"上游检查未通过：{saved['last_check_error']}")
        if active_job_out is not None:
            extra_blocked.append(
                f"该实例已有正在执行或待核查的更新任务（{active_job_out['id'][:8]}）"
            )

        candidate_digest = (
            saved.get("upstream_source_tree_sha256")
            if inst.execution_mode == "uv_venv"
            else (saved.get("upstream_artifact") or "").partition("@")[2]
        )
        ui_verified = bool(
            candidate_digest
            and saved.get("upstream_ui_digest") == candidate_digest
            and "upstream_ui" in saved
        )
        evaluated = evaluate_installation_update_status(
            installation_id=inst_id_str,
            plugin_id=plugin_id,
            execution_mode=inst.execution_mode,
            policy=saved["policy"],
            installed_version=inst.manifest.version,
            installed_artifact=inst.manifest.artifact,
            tracked_source=tracked_source,
            installed_source_tree_sha256=saved.get("installed_source_tree_sha256"),
            installed_commit_sha=saved.get("installed_commit_sha"),
            running_version=running_version,
            running_artifact=running_artifact,
            upstream_version=saved.get("upstream_version"),
            upstream_artifact=saved.get("upstream_artifact"),
            upstream_source_tree_sha256=saved.get("upstream_source_tree_sha256"),
            upstream_commit_sha=saved.get("upstream_commit_sha"),
            tracked_image_ref=saved.get("tracked_image_ref"),
            installed_content_hash=saved.get("installed_content_hash"),
            upstream_content_hash=saved.get("upstream_content_hash"),
            installed_permissions=list(inst.manifest.capabilities or []),
            upstream_permissions=saved.get("upstream_permissions"),
            installed_source_tier=source_tier,
            upstream_source_tier=saved.get("upstream_source_tier"),
            installed_models=[m.id for m in inst.manifest.models],
            upstream_models=saved.get("upstream_models"),
            installed_device=inst_device,
            upstream_device=saved.get("upstream_device"),
            installed_asset_manifest_sha256=getattr(
                inst.manifest, "asset_manifest_sha256", None
            ),
            upstream_asset_manifest_sha256=saved.get("upstream_asset_manifest_sha256"),
            installed_ui=inst.manifest.ui,
            upstream_ui=saved.get("upstream_ui") if ui_verified else None,
            upstream_ui_unverified=bool(candidate_digest and not ui_verified),
            security_profile=security_profile,
            is_ssh_managed=is_ssh_managed,
            has_remote_ssh_auth=False,
            offline=saved.get("offline", False),
            last_checked_at=saved.get("last_checked_at"),
            last_successful_check_at=saved.get("last_successful_check_at"),
            last_check_error=saved.get("last_check_error"),
            recommended_strategy=rec_strategy,
            traffic_halted=traffic_halted,
            active_job=active_job_out,
            last_result=last_result_out,
            additional_blocked_reasons=extra_blocked,
            target_supported=saved.get("target_supported", True),
            target_unsupported_reason=saved.get("target_unsupported_reason"),
            supported_targets=saved.get("supported_targets", []),
            superseded_by_installation_id=saved.get("superseded_by_installation_id"),
            supersedes_installation_id=saved.get("supersedes_installation_id"),
        )
        results.append(
            PluginInstallationUpdateStatusOut.model_validate(
                {
                    **evaluated.to_dict(),
                    "candidate_git_source": saved.get("upstream_git_source"),
                    "candidate_local_source": saved.get("upstream_local_source"),
                }
            )
        )
    return results


@router.get("/updates/status", response_model=PluginUpdatesStatusListOut)
async def list_plugin_update_statuses(
    db: AsyncSession = Depends(get_db),
    _admin: IdentityActorFacts = Depends(require_roles(UserRole.SUPER_ADMIN)),
) -> PluginUpdatesStatusListOut:
    items = await _build_installation_update_evaluations(db, include_superseded=True)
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
    from app.services.plugin_update_service import (
        PluginUpdateStateStore,
        find_installation_update_jobs,
    )

    store = get_plugin_deploy_store()
    state_store = PluginUpdateStateStore(store.directory)
    refresh_status = False
    for ev in items:
        if not ev.can_auto_execute or ev.active_job is not None:
            continue
        inst_uuid = uuid.UUID(ev.installation_id)
        observed_at = utc_now_iso()
        try:
            inflight = await _inspect_installation_in_flight(db, inst_uuid)
        except HTTPException:
            continue
        if not inflight.idle:
            with store.lock():
                active, _ = find_installation_update_jobs(store, ev.installation_id)
                if active is None:
                    state_store.record_cutover_outcome(
                        ev.installation_id,
                        job_id=f"sched-defer-{uuid.uuid4().hex[:8]}",
                        status="deferred_busy",
                        message=f"实例当前存在 {inflight.in_flight_jobs} 个在途任务，定时自动更新已顺延至空闲窗口。",
                        trigger=trigger,
                        at=observed_at,
                    )
            refresh_status = True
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
                ),
                actor=system_actor,
                request=None,
                trigger=trigger,
                expected_check_at=ev.last_checked_at,
            )
            dispatched.append(job_out.model_dump(mode="json"))
        except HTTPException as exc:
            if exc.status_code == 409:
                refresh_status = True
    if dispatched or refresh_status:
        items = await _build_installation_update_evaluations(
            db,
            installation_id=installation_id,
            refresh_upstream=False,
            sync_catalog=False,
        )
    return items, dispatched


@router.post(
    "/updates/scheduled",
    include_in_schema=False,
    dependencies=[Depends(require_schedule_capability)],
)
async def scheduled_plugin_updates(
    db: AsyncSession = Depends(get_db),
) -> dict[str, Any]:
    items, jobs = await run_shared_plugin_update_check_and_auto_apply(
        db,
        sync_catalog=True,
        auto_apply_idle=True,
        trigger="scheduled",
    )
    return {
        "checked_count": len(items),
        "dispatched_count": len(jobs),
        "dispatched_job_ids": [job["id"] for job in jobs],
    }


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
    from app.services.inference_topology_data import InferenceTopologyData

    state_store = PluginUpdateStateStore(store.directory)
    current = await InferenceTopologyData(db).get_plugin_installation(installation_id)
    if current is None or current.installation.status == "retired":
        raise HTTPException(status_code=404, detail="未找到目标推理插件安装记录")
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


def _require_candidate_approval(
    apply_in: PluginUpdateApplyIn,
    *,
    compatible: bool,
    incompatibility_reason: str | None,
    reconfirmation_reasons: list[str] | tuple[str, ...],
    ui_diff: PluginUiApprovalDiffOut | dict[str, Any] | None,
    checked_candidate: bool,
) -> None:
    detail: dict[str, Any]
    if not compatible and not apply_in.allow_incompatible:
        detail = {
            "error_code": "plugin_update_incompatible",
            "message": incompatibility_reason
            or "候选版本存在不兼容变更，需显式确认后方可升级。",
        }
    elif reconfirmation_reasons and not apply_in.confirm_permission_expansion:
        detail = {
            "error_code": "plugin_update_permission_reconfirm_required",
            "message": "候选版本扩大了权限或来源范围，请确认后再升级："
            + "；".join(reconfirmation_reasons),
        }
    else:
        if (
            checked_candidate
            and isinstance(ui_diff, PluginUiApprovalDiffOut)
            and ui_diff.permissions_expanded
            and not apply_in.checked_at
        ):
            raise HTTPException(409, "请重新检查并确认该候选制品的 UI 权限。")
        return

    if ui_diff is not None:
        detail["ui_approval_diff"] = (
            ui_diff.model_dump(mode="json")
            if isinstance(ui_diff, PluginUiApprovalDiffOut)
            else ui_diff
        )
    raise HTTPException(422, detail)


async def enqueue_plugin_installation_update_job(
    db: AsyncSession,
    *,
    installation_id: uuid.UUID,
    apply_in: PluginUpdateApplyIn,
    actor: IdentityActorFacts,
    request: Request | None,
    trigger: Literal["manual", "scheduled"] = "manual",
    expected_check_at: str | None = None,
) -> PluginDeployJobOut:
    from app.services.inference_topology_data import InferenceTopologyData
    from app.services.plugin_egress_settings import (
        get_inference_security_profile,
    )
    from app.services.plugin_update_service import (
        PluginUpdateStateStore,
        evaluate_installation_update_status,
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
        if trigger == "scheduled":
            raise HTTPException(status_code=409, detail="该实例已有更新任务。")
        return PluginDeployJobOut.model_validate(active_existing)

    items = await _build_installation_update_evaluations(
        db, installation_id=installation_id, refresh_upstream=False
    )
    if not items:
        raise HTTPException(status_code=404, detail="未找到目标推理插件安装记录")
    ev = items[0]

    has_manual_uv_source = bool(
        apply_in.candidate_local_source or apply_in.candidate_git_source
    )
    if apply_in.checked_at is not None:
        if apply_in.checked_at != ev.last_checked_at:
            raise HTTPException(409, "已检查的候选已变化，请重新检查。")
        if has_manual_uv_source:
            raise HTTPException(422, "不能覆盖已经检查的候选源码。")
    if apply_in.migrate_legacy:
        if (
            ev.execution_mode != "uv_venv"
            or ev.installed_source_tree_sha256
            or trigger != "manual"
        ):
            raise HTTPException(409, "只有尚未迁移的受管 uv 实例可以执行迁移。")
        if not has_manual_uv_source or not apply_in.approved_source_snapshot:
            raise HTTPException(422, "迁移必须明确确认固定的目标源码。")
    elif not ev.can_platform_update:
        if ev.execution_mode == "uv_venv":
            raise HTTPException(
                422, "；".join(ev.blocked_reasons) or "请先迁移旧版 uv 实例。"
            )
        raise HTTPException(
            status_code=422,
            detail={
                "error_code": "plugin_update_external_manual_only",
                "message": "外部自行维护的服务仅提示版本变化，不支持平台直接替换远端进程。",
            },
        )
    if trigger == "scheduled" and (
        has_manual_uv_source
        or not ev.can_auto_execute
        or ev.last_checked_at != expected_check_at
    ):
        raise HTTPException(
            status_code=422,
            detail={
                "error_code": "plugin_update_scheduled_gate_blocked",
                "message": "定时自动升级禁止绕过权限扩权、主版本不兼容或严格档审批。",
            },
        )

    if not has_manual_uv_source:
        _require_candidate_approval(
            apply_in,
            compatible=ev.compatible,
            incompatibility_reason=ev.incompatibility_reason,
            reconfirmation_reasons=ev.reconfirmation_reasons,
            ui_diff=ev.ui_approval_diff,
            checked_candidate=True,
        )
    security_profile = get_inference_security_profile()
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
    if (
        saved_state.get("last_checked_at") != ev.last_checked_at
        or saved_state.get("superseded_by_installation_id")
        or inst_resp.installation.status == "retired"
    ):
        raise HTTPException(status_code=409, detail="实例或候选已变化，请重新检查。")

    inst = inst_resp.installation
    if (
        (
            apply_in.candidate_image is not None
            and apply_in.candidate_image != ev.candidate_artifact
        )
        or (has_manual_uv_source and inst.execution_mode != "uv_venv")
        or (apply_in.candidate_git_source and apply_in.candidate_local_source)
    ):
        raise HTTPException(
            status_code=422,
            detail={
                "error_code": "plugin_catalog_artifact_mismatch",
                "message": "提交的制品与已检查的候选不一致，请重新检查上游更新。",
            },
        )
    proof = None if has_manual_uv_source else saved_state.get("upstream_identity")
    candidate_image = (
        ev.candidate_artifact if inst.execution_mode == "container" else None
    )
    candidate_git = (
        apply_in.candidate_git_source
        if has_manual_uv_source
        else ev.candidate_git_source
    )
    candidate_local = (
        apply_in.candidate_local_source
        if has_manual_uv_source
        else ev.candidate_local_source
    )
    if not has_manual_uv_source and (
        ev.offline
        or ev.last_check_error
        or not ev.target_supported
        or (
            inst.execution_mode == "container"
            and (
                not candidate_image
                or not (proof or saved_state.get("upstream_image_ref"))
            )
        )
        or (inst.execution_mode == "uv_venv" and not (candidate_git or candidate_local))
    ):
        raise HTTPException(
            status_code=422,
            detail={
                "error_code": "plugin_update_no_candidate",
                "message": ev.last_check_error
                or "没有已验证的目标制品，请先检查上游更新。",
            },
        )
    if inst.execution_mode == "uv_venv":
        if security_profile == "strict" and candidate_git:
            raise HTTPException(422, "严格安全档请使用受控源码目录或离线归档。")
        if not proof:
            if not has_manual_uv_source and not apply_in.checked_at:
                raise HTTPException(409, "请确认最新检查得到的源码快照。")
            if not apply_in.approved_source_snapshot:
                raise HTTPException(422, "非官方源码快照需要管理员明确授权。")
    cand_expected_identity = proof or {
        "expected_plugin_ids": [inst.manifest.plugin_id],
        "expected_target_device": inst.manifest.resource.device,
        "expected_execution_mode": inst.execution_mode,
    }
    if not proof and inst.execution_mode == "uv_venv" and not has_manual_uv_source:
        lock_hash = saved_state.get("upstream_lockfile_sha256")
        if not ev.upstream_source_tree_sha256 or not lock_hash:
            raise HTTPException(
                409, "已检查的候选缺少源码或锁文件摘要，请重新检查更新。"
            )
        cand_expected_identity["expected_source_tree_sha256"] = (
            ev.upstream_source_tree_sha256
        )
        cand_expected_identity["expected_lockfile_sha256"] = lock_hash
    payload: dict[str, Any] = {
        "installation_id": inst_id_str,
        "expected_revision": inst_resp.installation.revision,
        "candidate_image": candidate_image,
        "candidate_git_source": candidate_git.model_dump() if candidate_git else None,
        "candidate_local_source": candidate_local.model_dump(exclude_none=True)
        if candidate_local
        else None,
        "migrate_legacy": apply_in.migrate_legacy,
        "approved_source_snapshot": apply_in.approved_source_snapshot,
        "source_tier": "official" if proof else "third_party",
        "offline": security_profile == "strict",
        "candidate_version": None
        if has_manual_uv_source
        else ev.upstream_available_version,
        "checked_at": ev.last_checked_at,
        "cutover_strategy": chosen_strategy,
        "candidate_host_port": cand_port,
        "confirm_interruption": bool(apply_in.confirm_interruption),
        "confirm_permission_expansion": bool(apply_in.confirm_permission_expansion),
        "allow_incompatible": bool(apply_in.allow_incompatible),
        "confirm_strict_approval": bool(apply_in.confirm_strict_approval),
        "defer_when_busy": bool(apply_in.defer_when_busy),
        "trigger": trigger,
        "is_ssh_managed": ev.is_ssh_managed,
        "auto_approve_official_assets": security_profile == "default" and bool(proof),
        "catalog_verified_official": bool(proof),
        "catalog_expected_identity": cand_expected_identity,
    }
    if inst.manifest.weight_plan is not None:
        approval = PluginAssetApprovalState.model_validate(
            await topology.get_plugin_asset_approval(installation_id)
        )
        if not approval.decision or not approval.decision.approved:
            raise HTTPException(422, detail="更新前请先授权至少一个模型规格供试跑")
        payload["candidate_installation_id"] = str(uuid.uuid4())
        payload["expected_asset_revision"] = approval.revision
    if ev.is_ssh_managed:
        from app.services.remote_compute_nodes import (
            get_remote_compute_node,
            list_remote_compute_nodes,
        )

        paired_node: dict[str, Any] | None = None
        raw_nid = (ssh_target or {}).get("remote_node_id")
        if raw_nid:
            try:
                paired_node = await get_remote_compute_node(db, uuid.UUID(str(raw_nid)))
            except ValueError:
                paired_node = None
        if paired_node is None and ssh_target is not None:
            all_nodes = await list_remote_compute_nodes(db, include_unpaired=False)
            paired_node = next(
                (
                    n
                    for n in all_nodes
                    if n["status"] == "paired"
                    and n["ssh_host"].lower()
                    == str(ssh_target.get("ssh_host") or "").lower()
                    and int(n["ssh_port"]) == int(ssh_target.get("ssh_port") or 22)
                    and n["ssh_username"] == str(ssh_target.get("ssh_username") or "")
                ),
                None,
            )
        if paired_node is None or paired_node.get("status") != "paired":
            raise HTTPException(
                status_code=409,
                detail={
                    "error_code": "remote_node_not_paired",
                    "message": "该远端实例对应的节点未配对或指纹已变化，请先重新配对后再更新。",
                },
            )
        payload["remote_node_id"] = paired_node["id"]
        payload["ssh_host"] = paired_node["ssh_host"]
        payload["ssh_port"] = int(paired_node["ssh_port"])
        payload["ssh_username"] = paired_node["ssh_username"]
        payload["expected_host_key_fingerprint"] = paired_node["host_key_fingerprint"]
        if ssh_target is not None:
            payload["runtime_mode"] = ssh_target.get("runtime_mode")

    if has_manual_uv_source:
        snapshot = await _inspect_source(
            InspectPluginSourceIn(
                expected_deployment=owner_node["deployment"],
                expected_runner_id=owner_node["runner_id"],
                remote_node_id=payload.get("remote_node_id"),
                device=inst.manifest.resource.device,
                git_source=InspectGitSourceIn(**candidate_git.model_dump())
                if candidate_git
                else None,
                local_source=LocalPluginLocationIn(path=candidate_local.path)
                if candidate_local
                else None,
                offline_bundle=bool(
                    candidate_local and candidate_local.offline_bundle_sha256
                ),
            ),
            db,
            requested_by_id=str(actor.id),
            role=actor.role,
        )
        if (
            snapshot.git_source != candidate_git
            or snapshot.local_source != candidate_local
            or snapshot.plugin_id != inst.manifest.plugin_id
        ):
            raise HTTPException(422, "候选源码的提交或插件标识与请求不一致。")
        approval = evaluate_installation_update_status(
            installation_id=inst_id_str,
            plugin_id=inst.manifest.plugin_id,
            execution_mode=inst.execution_mode,
            policy=ev.policy,
            installed_version=inst.manifest.version,
            installed_artifact=inst.manifest.artifact,
            installed_source_tree_sha256=ev.installed_source_tree_sha256,
            installed_permissions=inst.manifest.capabilities,
            installed_source_tier=inst.source_tier,
            installed_models=[model.id for model in inst.manifest.models],
            installed_asset_manifest_sha256=inst.manifest.asset_manifest_sha256,
            installed_ui=inst.manifest.ui,
            upstream_version=snapshot.version,
            upstream_source_tree_sha256=snapshot.source_tree_sha256,
            upstream_permissions=snapshot.permissions,
            upstream_source_tier="third_party",
            upstream_models=snapshot.models,
            upstream_asset_manifest_sha256=snapshot.asset_manifest_sha256,
            upstream_ui=snapshot.ui,
            upstream_ui_unverified="ui" not in snapshot.model_fields_set,
            security_profile=security_profile,
        )
        _require_candidate_approval(
            apply_in,
            compatible=approval.compatible,
            incompatibility_reason=approval.incompatibility_reason,
            reconfirmation_reasons=approval.reconfirmation_reasons,
            ui_diff=approval.ui_approval_diff,
            checked_candidate=False,
        )
        cand_expected_identity.update(
            expected_source_tree_sha256=snapshot.source_tree_sha256,
            expected_lockfile_sha256=snapshot.lockfile_sha256,
        )
        payload["candidate_version"] = snapshot.version

    panels = None
    if apply_in.panel_bundle:
        if trigger != "manual":
            raise HTTPException(403, detail="沙箱面板变更必须由管理员确认。")
        panels = confirm_managed_panels(apply_in.panel_bundle, payload, updating=True)
        signed = panels.approval["manifest"]
        current = _version_order(inst.manifest.version)
        candidate = _version_order(signed["version"])
        if (
            signed["plugin_id"] != inst.manifest.plugin_id
            or current is None
            or candidate is None
            or candidate < current
        ):
            raise HTTPException(409, detail="面板包不属于该插件或版本低于当前安装。")
    elif (
        has_managed_panels(inst.manifest) and not apply_in.confirm_permission_expansion
    ):
        raise HTTPException(
            409, detail="请附上新版本的签名面板包，或明确确认移除面板。"
        )

    try:
        job = store.reserve(
            action="update_inference_plugin",
            payload=payload,
            requested_by_id=str(actor.id),
            requested_by_role=actor.role,
            expected_deployment=owner_node["deployment"],
            expected_runner_id=owner_node["runner_id"],
            expected_binding=await verified_runner_binding(topology, owner_node),
        )
    except DeployerTargetChanged:
        raise HTTPException(
            status_code=409,
            detail={
                "error_code": "plugin_deployer_target_changed",
                "message": "目标部署节点标识已变更或已离线，请刷新状态后重试。",
            },
        ) from None
    except DeployerValidationError as exc:
        raise HTTPException(
            status_code=422,
            detail={
                "error_code": "plugin_deploy_validation_failed",
                "message": str(exc),
            },
        ) from None
    except DeployerConflict as exc:
        active_now, _ = find_installation_update_jobs(store, inst_id_str)
        if (
            trigger == "manual"
            and active_now is not None
            and not active_now.get("requires_inspection")
        ):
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
        raise HTTPException(
            status_code=503,
            detail={
                "error_code": "plugin_deployer_unavailable",
                "message": "宿主机插件部署器不可用，请先部署并启动宿主机 Runner。",
            },
        ) from None

    try:
        if panels:
            await panels.save(db, job, actor.id)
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
                **({"panel_digest": panels.digest} if panels else {}),
                "deployment": job["deployment"],
                "trigger": trigger,
                "target": inst_id_str,
                "strategy": chosen_strategy,
            },
        )
        await db.commit()
    except BaseException:
        store.abort_reservation(job["id"])
        raise

    published = store.publish(job["id"])
    return PluginDeployJobOut.model_validate(published)


@router.get("/updates/{installation_id}/bindings")
async def get_plugin_installation_bindings(
    installation_id: uuid.UUID,
    db: AsyncSession = Depends(get_db),
    _admin: IdentityActorFacts = Depends(require_roles(UserRole.SUPER_ADMIN)),
) -> dict[str, list[str]]:
    from app.services.inference_topology_data import InferenceTopologyData

    topology = InferenceTopologyData(db)
    item = await topology.get_plugin_installation(installation_id)
    if item is None:
        raise HTTPException(404, "未找到目标推理插件安装记录。")
    pool = await topology.pool_for_registry(item.registry_id)
    if pool is None:
        raise HTTPException(409, "无法核实插件实例的项目绑定。")
    return await plugin_cutover.project_bindings(db, pool.id)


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


@router.post("/runners/channel-state")
async def report_runner_channel_state(
    data: channels.RunnerChannelState,
    request: Request,
    db: AsyncSession = Depends(get_db),
    _actor: IdentityActorFacts = Depends(require_plugin_deployer_auth),
) -> dict[str, Any]:
    await _assert_runner_node_binding(request, db, data.deployment)
    return channels.report_channel(get_plugin_deploy_store(), data)


@router.post(
    "/runners/paired-node-credentials",
    response_model=RunnerPairedNodeCredentialOut,
)
async def fetch_runner_paired_node_credentials(
    data: RunnerPairedNodeCredentialIn,
    request: Request,
    db: AsyncSession = Depends(get_db),
    _admin: IdentityActorFacts = Depends(require_plugin_deployer_auth),
) -> RunnerPairedNodeCredentialOut:
    from app.services.remote_compute_nodes import (
        RemoteNodeError,
        unwrap_paired_node_credential_for_runtime,
    )

    await _assert_runner_node_binding(request, db, data.deployment)
    store = get_plugin_deploy_store()
    try:
        job = store.read(f"{data.job_id}.json")
    except FileNotFoundError:
        raise HTTPException(status_code=404, detail="目标部署作业不存在") from None
    payload = job.get("payload") or {}
    if (
        job.get("status") != "running"
        or not job.get("submitted")
        or job.get("deployment") != data.deployment
        or job.get("runner_id") != data.runner_id
        or str(payload.get("remote_node_id") or "") != str(data.remote_node_id)
    ):
        raise HTTPException(
            status_code=409,
            detail={
                "error_code": "paired_node_job_mismatch",
                "message": "没有匹配此 Runner 已领取作业的远端配对节点引用。",
            },
        )
    try:
        unwrapped = await unwrap_paired_node_credential_for_runtime(
            db, data.remote_node_id
        )
    except RemoteNodeError as exc:
        raise HTTPException(
            status_code=exc.status_code,
            detail={"error_code": exc.code, "message": exc.message},
        ) from None

    probe_fields: dict[str, str] = {}
    if job.get("action") in {
        "open_training_data_channel",
        "open_inference_data_channel",
    }:
        probe_fields = channels.issue_channel_probe_for_job(
            store,
            job_id=data.job_id,
            action=str(job["action"]),
            deployment=data.deployment,
            runner_id=data.runner_id,
        )
    return RunnerPairedNodeCredentialOut(
        remote_node_id=unwrapped["remote_node_id"],
        ssh_host=unwrapped["ssh_host"],
        ssh_port=int(unwrapped["ssh_port"]),
        ssh_username=unwrapped["ssh_username"],
        expected_host_key_fingerprint=unwrapped["expected_host_key_fingerprint"],
        ssh_private_key=unwrapped["ssh_private_key"],
        key_generation=int(unwrapped["key_generation"]),
        probe_token=probe_fields.get("probe_token"),
        probe_sha256=probe_fields.get("probe_sha256"),
    )


@router.post("/runners/paired-node-fingerprint-mismatch")
async def report_runner_paired_node_fingerprint_mismatch(
    data: RunnerFingerprintMismatchIn,
    request: Request,
    db: AsyncSession = Depends(get_db),
    _admin: IdentityActorFacts = Depends(require_plugin_deployer_auth),
) -> dict[str, Any]:
    from app.services.remote_compute_nodes import (
        mark_remote_compute_node_fingerprint_mismatch,
    )

    await _assert_runner_node_binding(request, db, data.deployment)
    store = get_plugin_deploy_store()
    try:
        job = store.read(f"{data.job_id}.json")
    except FileNotFoundError:
        raise HTTPException(status_code=404, detail="目标部署作业不存在") from None
    payload = job.get("payload") or {}
    if (
        job.get("deployment") != data.deployment
        or job.get("runner_id") != data.runner_id
        or str(payload.get("remote_node_id") or "") != str(data.remote_node_id)
    ):
        raise HTTPException(status_code=409, detail="作业与远端节点不匹配")
    updated = await mark_remote_compute_node_fingerprint_mismatch(
        db, data.remote_node_id, data.observed_fingerprint
    )
    if updated is None:
        raise HTTPException(status_code=404, detail="远端配对节点不存在")
    return {"recorded": True, "status": updated["status"]}


@router.post("/panel-preflight")
async def preflight_managed_panel_bundle(
    bundle: UploadFile,
    _admin: IdentityActorFacts = Depends(require_roles(UserRole.SUPER_ADMIN)),
) -> dict[str, Any]:
    panels = inspect_managed_panels(await bundle.read(MAX_WORKBENCH_BUNDLE_BYTES + 1))
    return {"preflight_digest": panels.digest, "confirmation": panels.confirmation}


@router.post("/jobs", status_code=202, response_model=PluginDeployJobOut)
async def submit_plugin_deploy_job(
    data: PluginDeployJobSubmission,
    request: Request,
    db: AsyncSession = Depends(get_db),
    admin: IdentityActorFacts = Depends(require_roles(UserRole.SUPER_ADMIN)),
) -> PluginDeployJobOut:
    from app.services.inference_topology_data import InferenceTopologyData

    store = get_plugin_deploy_store()
    topology = InferenceTopologyData(db)
    heartbeat = store.heartbeat(data.expected_deployment)
    payload = data.extract_payload()
    panels = None
    existing_inst = None
    if payload.get("weights") is not None:
        target_id = uuid.UUID(payload["installation_id"])
        target = await topology.get_plugin_installation(target_id)
        if target is None:
            raise HTTPException(404, detail="找不到待授权实例")
        inst = target.installation
        if inst.revision != payload["expected_revision"] or inst.status != "active":
            raise HTTPException(409, detail="请刷新并选择正在运行的实例")
        plan = inst.manifest.weight_plan
        if plan is None:
            raise HTTPException(422, detail="该实例未声明按需权重清单")
        state = PluginAssetApprovalState.model_validate(
            await topology.get_plugin_asset_approval(target_id)
        )
        try:
            PluginWeightRequest.model_validate(payload["weights"]).resolve(plan, state)
        except ValueError as exc:
            raise HTTPException(422, detail=str(exc)) from None
    if data.action in {"deploy_inference_ssh", "manage_inference_ssh"}:
        from app.services.remote_compute_nodes import get_remote_compute_node

        raw_node_id = str(payload.get("remote_node_id") or "").strip()
        try:
            node_uuid = uuid.UUID(raw_node_id)
        except ValueError:
            raise HTTPException(
                status_code=422,
                detail={
                    "error_code": "plugin_deploy_validation_failed",
                    "message": "必须选择已配对的远端节点。",
                },
            ) from None
        paired_node = await get_remote_compute_node(db, node_uuid)
        if paired_node is None:
            raise HTTPException(
                status_code=404,
                detail={
                    "error_code": "remote_node_not_found",
                    "message": "所选远端配对节点不存在。",
                },
            )
        if paired_node["status"] == "fingerprint_mismatch":
            raise HTTPException(
                status_code=409,
                detail={
                    "error_code": "ssh_host_key_mismatch",
                    "message": "该远端节点主机指纹已变化，操作已暂停，请重新确认指纹并配对。",
                },
            )
        if paired_node["status"] != "paired":
            raise HTTPException(
                status_code=409,
                detail={
                    "error_code": "remote_node_not_paired",
                    "message": f"远端节点当前状态为 {paired_node['status']}，不可执行远程操作。",
                },
            )
        await _validated_ssh_ips(str(paired_node["ssh_host"]).strip(), db)
        payload["remote_node_id"] = str(node_uuid)
        payload["ssh_host"] = str(paired_node["ssh_host"])
        payload["ssh_port"] = int(paired_node["ssh_port"])
        payload["ssh_username"] = str(paired_node["ssh_username"])
        payload["expected_host_key_fingerprint"] = str(
            paired_node["host_key_fingerprint"]
        )
    if data.action in {
        "deploy_inference_container",
        "deploy_inference_uv",
        "deploy_inference_ssh",
    }:
        from app.services.plugin_egress_settings import (
            get_inference_security_profile,
        )

        node = attach_node_target_platform(heartbeat, store.directory)
        if node is None:
            raise HTTPException(
                status_code=503,
                detail={
                    "error_code": "plugin_deployer_unavailable",
                    "message": "目标部署节点未在线。",
                },
            )
        try:
            await bind_install_source(
                payload,
                mode="uv_venv"
                if data.action == "deploy_inference_uv"
                else payload.get("runtime_mode", "container"),
                ssh=data.action == "deploy_inference_ssh",
                node=node,
            )
        except ImageResolveError as exc:
            detail = (
                exc.to_detail()
                if isinstance(exc, TargetUnsupportedImageError)
                else {
                    "error_code": "plugin_catalog_artifact_mismatch",
                    "message": str(exc),
                }
            )
            raise HTTPException(status_code=422, detail=detail) from None
        strict = get_inference_security_profile() == "strict"
        if strict and payload.get("git_source"):
            raise HTTPException(422, "严格安全档请使用受控源码目录或离线归档。")
        if (
            data.action == "deploy_inference_uv"
            or payload.get("runtime_mode") == "uv_venv"
        ):
            payload["offline"] = strict
        payload["auto_approve_official_assets"] = (
            not strict and payload["catalog_verified_official"]
        )
        if data.panel_bundle is not None:
            panels = confirm_managed_panels(data.panel_bundle, payload, updating=False)

    if (
        data.action
        in {
            "start_inference_container",
            "stop_inference_container",
            "retire_inference_container",
            "prepare_inference_weights",
        }
        or (
            data.action == "manage_inference_ssh"
            and payload.get("operation")
            in {"stop", "restart", "uninstall", "recover", "prepare_weights"}
        )
    ) and (
        isinstance(db, AsyncSession)
        or asyncio.iscoroutinefunction(getattr(db, "execute", None))
    ):
        target_inst_id = uuid.UUID(str(payload["installation_id"]))
        existing_inst = await topology.get_plugin_installation(target_inst_id)
        if existing_inst is not None:
            raw_exp_rev = payload.get("expected_revision")
            if (
                raw_exp_rev is not None
                and int(raw_exp_rev) != existing_inst.installation.revision
            ):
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
            evidence = await topology.get_plugin_installation_evidence(target_inst_id)
            snapshot = launch_identity_snapshot(
                existing_inst.installation.execution_mode, evidence
            )
            if snapshot:
                supplied = payload.get("expected_launch_identity") or {}
                if any(
                    key in supplied and supplied[key] != value
                    for key, value in snapshot.items()
                ):
                    raise HTTPException(
                        status_code=409, detail="实例启动身份已变更，请刷新后重试。"
                    )
                payload["expected_launch_identity"] = {**supplied, **snapshot}

    if existing_inst is not None and (
        data.action == "retire_inference_container"
        or (
            data.action == "manage_inference_ssh"
            and payload.get("operation") == "uninstall"
        )
    ):
        from app.services import learning_registry_usage

        usage = await learning_registry_usage.registry_usage(
            db, existing_inst.registry_id
        )
        if usage.active_releases or usage.frozen_executions:
            raise HTTPException(
                status_code=409,
                detail={
                    "error_code": "plugin_installation_in_use",
                    "active_releases": usage.active_releases,
                    "frozen_executions": usage.frozen_executions,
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
            expected_binding=await verified_runner_binding(topology, heartbeat),
            expected_node_id=(
                existing_inst.installation.owner_node_id if existing_inst else None
            ),
            target_project_ids=(
                [str(pid) for pid in data.target_project_ids]
                if data.action
                in {
                    "deploy_inference_container",
                    "deploy_inference_uv",
                    "deploy_inference_ssh",
                }
                and data.target_project_ids
                else None
            ),
        )
    except DeployerTargetChanged:
        raise HTTPException(
            status_code=409,
            detail={
                "error_code": "plugin_deployer_target_changed",
                "message": "目标部署节点标识已变更或已离线，请刷新状态后重试。",
            },
        ) from None
    except DeployerValidationError as exc:
        raise HTTPException(
            status_code=422,
            detail={
                "error_code": "plugin_deploy_validation_failed",
                "message": str(exc),
            },
        ) from None
    except DeployerConflict as exc:
        raise HTTPException(
            status_code=409,
            detail={
                "error_code": "plugin_deploy_conflict",
                "message": "该节点已有插件部署或启停任务正在执行，或存在待核查的中断任务。",
                "job_id": exc.job_id,
            },
        ) from None
    except (DeployerUnavailable, OSError, ValueError):
        raise HTTPException(
            status_code=503,
            detail={
                "error_code": "plugin_deployer_unavailable",
                "message": "宿主机插件部署器不可用，请先部署并启动宿主机 Runner。",
            },
        ) from None

    try:
        if panels:
            await panels.save(db, job, admin.id)
        if existing_inst is not None and existing_inst.installation.status != "retired":
            operation = payload.get("operation", data.action)
            inst = existing_inst.installation
            try:
                if operation in {"restart", "start_inference_container"}:
                    await topology.set_plugin_run_intent(inst, "running")
                elif operation in {
                    "stop",
                    "uninstall",
                    "stop_inference_container",
                    "retire_inference_container",
                }:
                    await topology.set_plugin_run_intent(inst, "stopped")
            except ValueError:
                raise HTTPException(
                    status_code=409, detail={"error_code": "plugin_revision_conflict"}
                ) from None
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
                **({"panel_digest": panels.digest} if panels else {}),
                **({"weights": payload["weights"]} if payload.get("weights") else {}),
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
        store.abort_reservation(job["id"])
        raise

    published = store.publish(job["id"])
    return PluginDeployJobOut.model_validate(published)


@router.get("/jobs", response_model=PluginDeployJobsPageOut)
async def list_plugin_deploy_jobs(
    deployment: str | None = Query(default=None, min_length=1, max_length=64),
    status: Literal["queued", "running", "succeeded", "failed", "interrupted"]
    | None = Query(default=None),
    requires_inspection: bool | None = Query(default=None),
    catalog_id: str | None = Query(default=None, min_length=1, max_length=128),
    limit: int = Query(default=50, ge=1, le=200),
    cursor: str | None = Query(default=None, min_length=1, max_length=512),
    include_total: bool | None = Query(default=None),
    db: AsyncSession = Depends(get_db),
    _admin: IdentityActorFacts = Depends(require_roles(UserRole.SUPER_ADMIN)),
) -> PluginDeployJobsPageOut:
    from app.services.inference_topology_data import InferenceTopologyData

    store = get_plugin_deploy_store()
    installations = await InferenceTopologyData(db).list_plugin_installations()
    installation_plugin_ids = {
        str(item.installation.installation_id): item.installation.manifest.plugin_id
        for item in installations
    }
    want_total = (cursor is None) if include_total is None else include_total
    try:
        page = store.query_jobs(
            deployment=deployment.strip() if deployment else None,
            status=status,
            requires_inspection=requires_inspection,
            catalog_id=catalog_id.strip() if catalog_id else None,
            installation_plugin_ids=installation_plugin_ids,
            limit=limit,
            cursor=cursor,
            include_total=want_total,
        )
    except HTTPException:
        raise
    except (OSError, ValueError, KeyError, TypeError):
        raise HTTPException(
            status_code=503, detail="插件部署队列异常，请管理员检查。"
        ) from None
    return PluginDeployJobsPageOut.model_validate(page)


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
        hb = store._all_heartbeats_map().get(str(job.get("deployment") or ""))
        inspection_kind, can_acknowledge, can_delete = classify_job_inspection(job, hb)
        job["inspection_kind"] = inspection_kind
        job["can_acknowledge"] = can_acknowledge
        job["can_delete"] = can_delete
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


@router.post("/jobs/{job_id}/enable-projects", response_model=PluginDeployJobOut)
async def enable_frozen_deploy_job_projects(
    job_id: uuid.UUID,
    request: Request,
    db: AsyncSession = Depends(get_db),
    actor: IdentityActorFacts = Depends(
        require_roles(UserRole.PROJECT_ADMIN, UserRole.SUPER_ADMIN)
    ),
) -> PluginDeployJobOut:
    """Enable the installed inference service strictly for the job's frozen target_project_ids."""
    from app.services.inference_project_availability import (
        is_plugin_service_approved,
        service_compatible_with_project,
    )
    from app.services.inference_topology_data import InferenceTopologyData
    from app.services.ml_backend import MLBackendService
    from app.services.workspace_project_query import execute_project_query

    store = get_plugin_deploy_store()
    try:
        with store.lock():
            job = store.read(f"{job_id}.json")
        PluginDeployJobStore.validate_job(job, str(job_id))
    except FileNotFoundError:
        raise HTTPException(status_code=404, detail="插件部署任务不存在") from None
    except (OSError, ValueError, KeyError, TypeError):
        raise HTTPException(
            status_code=503, detail="插件部署队列异常，请管理员检查。"
        ) from None

    if job.get("status") != "succeeded":
        raise HTTPException(
            status_code=409, detail="部署作业尚未成功，无法执行项目启用。"
        )
    scope = job.get("project_authorization_scope")
    if not isinstance(scope, Mapping) or not scope.get("target_project_ids"):
        return PluginDeployJobOut.model_validate(job)

    result_obj = job.get("result") if isinstance(job.get("result"), Mapping) else {}
    raw_inst_id = result_obj.get("installation_id") or result_obj.get("registry_id")
    if not isinstance(raw_inst_id, str) or not raw_inst_id.strip():
        raise HTTPException(
            status_code=409, detail="部署作业结果缺少已安装的推理实例标识。"
        )
    try:
        inst_uuid = uuid.UUID(raw_inst_id.strip())
    except ValueError:
        raise HTTPException(
            status_code=409, detail="部署作业结果中的推理实例标识无效。"
        ) from None

    frozen_inst_id = scope.get("installation_id")
    if frozen_inst_id and str(frozen_inst_id) != str(inst_uuid):
        raise HTTPException(
            status_code=409, detail="目标推理实例身份已变更，拒绝跨实例启用项目。"
        )

    topology = InferenceTopologyData(db)
    inst_resp = await topology.get_plugin_installation(inst_uuid)
    if inst_resp is None or inst_resp.installation.status != "active":
        raise HTTPException(
            status_code=409, detail="目标推理实例未处于活跃状态，无法启用项目。"
        )
    reg_facts = await topology.registry_facts(inst_resp.registry_id)
    if reg_facts is None or not is_plugin_service_approved(reg_facts.extra_params):
        raise HTTPException(
            status_code=409, detail="目标推理实例尚未通过批准，无法启用项目。"
        )

    pool = await topology.pool_for_registry(inst_resp.registry_id)
    pool_id = pool.id if pool is not None else None
    raw_pool = result_obj.get("pool_id")
    if pool_id is None and isinstance(raw_pool, str) and raw_pool.strip():
        try:
            pool_id = uuid.UUID(raw_pool.strip())
        except ValueError:
            pool_id = None
    if pool_id is None:
        raise HTTPException(
            status_code=409, detail="未找到目标推理实例对应的服务池，无法启用项目。"
        )

    ml_svc = MLBackendService(db)
    manifest_models = [
        m.model_dump(mode="python") for m in inst_resp.installation.manifest.models
    ]
    existing_items = {
        str(item["project_id"]): dict(item)
        for item in (scope.get("items") or [])
        if isinstance(item, Mapping) and item.get("project_id")
    }
    requester_id = str(scope.get("requested_by_id") or "")
    requester_role = str(job.get("requested_by_role") or "")
    visible_projects = await execute_project_query(
        db,
        operation="list_projects",
        actor=actor,
        filters={},
    )
    visible_by_id: dict[str, Any] = {}
    for vp in visible_projects:
        vid = vp.get("id") if isinstance(vp, Mapping) else getattr(vp, "id", None)
        if vid is not None:
            visible_by_id[str(vid)] = vp
    updated_items: list[dict[str, Any]] = []

    for pid_str in list(scope.get("target_project_ids") or []):
        prev = existing_items.get(pid_str) or {
            "project_id": pid_str,
            "status": "pending",
            "error": None,
        }
        if prev.get("status") == "succeeded":
            updated_items.append(prev)
            continue
        try:
            pid = uuid.UUID(pid_str)
        except ValueError:
            updated_items.append(
                {"project_id": pid_str, "status": "failed", "error": "无效项目 ID"}
            )
            continue

        proj = visible_by_id.get(str(pid))
        if not proj:
            updated_items.append(
                {
                    "project_id": pid_str,
                    "status": "failed",
                    "error": "目标项目不存在或无权管理",
                }
            )
            continue

        owner_val = (
            proj.get("owner_id")
            if isinstance(proj, Mapping)
            else getattr(proj, "owner_id", None)
        )
        data_type_val = (
            proj.get("data_type")
            if isinstance(proj, Mapping)
            else getattr(proj, "data_type", None)
        )
        owner_id = str(owner_val or "")
        if actor.role != UserRole.SUPER_ADMIN and owner_id != str(actor.id):
            updated_items.append(
                {
                    "project_id": pid_str,
                    "status": "failed",
                    "error": "无权管理该项目，已拒绝启用",
                }
            )
            continue
        if (
            requester_role
            and requester_role != UserRole.SUPER_ADMIN
            and requester_id
            and owner_id != requester_id
        ):
            updated_items.append(
                {
                    "project_id": pid_str,
                    "status": "failed",
                    "error": "原发起人已失去该项目管理权，已拒绝启用",
                }
            )
            continue

        compatible, compat_reason = service_compatible_with_project(
            data_type_val,
            health_meta=reg_facts.health_meta,
            extra_params=reg_facts.extra_params,
            manifest_models=manifest_models,
        )
        if not compatible:
            updated_items.append(
                {
                    "project_id": pid_str,
                    "status": "failed",
                    "error": compat_reason or "模型模态与项目数据类型不兼容",
                }
            )
            continue

        existing_assoc = await topology.project_assoc_for_registry(
            pid, inst_resp.registry_id
        )
        if existing_assoc is not None and existing_assoc.enabled is False:
            updated_items.append(
                {
                    "project_id": pid_str,
                    "status": "failed",
                    "error": "该项目已显式禁用此服务，不会自动覆盖",
                }
            )
            continue

        try:
            await ml_svc.set_pool_enabled(pid, pool_id, True)
            await db.commit()
            updated_items.append(
                {"project_id": pid_str, "status": "succeeded", "error": None}
            )
        except Exception as exc:
            await db.rollback()
            updated_items.append(
                {
                    "project_id": pid_str,
                    "status": "failed",
                    "error": str(exc)[:240] or "启用失败",
                }
            )

    try:
        updated_job = store.update_project_authorization_scope(
            str(job_id),
            installation_id=str(inst_uuid),
            pool_id=str(pool_id),
            items=updated_items,
        )
    except DeployerTargetChanged:
        raise HTTPException(
            status_code=409, detail="目标推理实例身份已变更，拒绝更新启用状态。"
        ) from None
    except (DeployerValidationError, FileNotFoundError) as exc:
        raise HTTPException(status_code=422, detail=str(exc)) from None

    await AuditService.log(
        db,
        actor=actor,
        action="plugin_deploy.projects_enabled",
        target_type="plugin_deploy_job",
        target_id=str(job_id),
        request=request,
        status_code=200,
        detail={
            "installation_id": str(inst_uuid),
            "pool_id": str(pool_id),
            "succeeded": [
                it["project_id"] for it in updated_items if it["status"] == "succeeded"
            ],
            "failed": [
                {"project_id": it["project_id"], "error": it["error"]}
                for it in updated_items
                if it["status"] != "succeeded"
            ],
        },
    )
    await db.commit()
    return PluginDeployJobOut.model_validate(updated_job)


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
    except DeployerConflict:
        raise HTTPException(
            status_code=409, detail="任务已处理或须由部署节点核实，请刷新任务状态。"
        ) from None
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
