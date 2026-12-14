"""Controlled multi-node plugin container deployment queue and remote runner endpoints."""

from __future__ import annotations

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
from app.deps import get_db, require_roles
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
    plugin_deploy_operations_directory,
    sanitize_job_for_project_admin,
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


class PluginDeployJobOut(BaseModel):
    id: str
    action: DeployAction
    status: Literal["queued", "running", "succeeded", "failed", "interrupted"]
    phase: DeployPhase
    created_at: str
    updated_at: str
    deployment: str
    endpoint_host: str | None = None
    events: list[PluginDeployEventOut]
    logs: list[PluginDeployLogLineOut] = Field(default_factory=list)
    error: str | None = None
    result: dict[str, Any] | None = None
    requires_inspection: bool = False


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
    available_gpus: list[PluginDeployGpuSlotOut] = Field(default_factory=list)
    owned_installations: list[str] = Field(default_factory=list)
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


class ManageInferenceContainerPayload(BaseModel):
    model_config = ConfigDict(extra="forbid")

    installation_id: uuid.UUID
    expected_revision: StrictInt = Field(ge=1)


class OnboardTrainerContainerPayload(BaseModel):
    model_config = ConfigDict(extra="forbid")

    image: StrictStr = Field(min_length=1, max_length=512)
    source_tier: Literal["official", "third_party"] = "third_party"
    auto_enable: StrictBool = False


class PluginDeployJobSubmission(BaseModel):
    model_config = ConfigDict(extra="forbid")

    action: DeployAction
    expected_deployment: StrictStr = Field(min_length=1, max_length=128)
    expected_runner_id: StrictStr = Field(min_length=1, max_length=128)
    deploy_inference: DeployInferenceContainerPayload | None = None
    manage_inference: ManageInferenceContainerPayload | None = None
    onboard_trainer: OnboardTrainerContainerPayload | None = None

    @model_validator(mode="after")
    def _validate_payload_match(self) -> PluginDeployJobSubmission:
        if self.action == "deploy_inference_container":
            if (
                self.deploy_inference is None
                or self.manage_inference is not None
                or self.onboard_trainer is not None
            ):
                raise ValueError(
                    "deploy_inference_container requires deploy_inference payload only"
                )
        elif self.action in {
            "start_inference_container",
            "stop_inference_container",
            "retire_inference_container",
        }:
            if (
                self.manage_inference is None
                or self.deploy_inference is not None
                or self.onboard_trainer is not None
            ):
                raise ValueError(
                    f"{self.action} requires manage_inference payload only"
                )
        elif self.action == "onboard_trainer_container":
            if (
                self.onboard_trainer is None
                or self.deploy_inference is not None
                or self.manage_inference is not None
            ):
                raise ValueError(
                    "onboard_trainer_container requires onboard_trainer payload only"
                )
        return self

    def extract_payload(self) -> dict[str, Any]:
        if self.action == "deploy_inference_container":
            assert self.deploy_inference is not None
            return self.deploy_inference.model_dump(mode="json")
        if self.action == "onboard_trainer_container":
            assert self.onboard_trainer is not None
            return self.onboard_trainer.model_dump(mode="json")
        assert self.manage_inference is not None
        return self.manage_inference.model_dump(mode="json")


class RunnerGpuSlotIn(BaseModel):
    model_config = ConfigDict(extra="forbid")

    gpu_resource_id: StrictStr = Field(min_length=1, max_length=255)
    physical_gpu_uuid: StrictStr = Field(min_length=1, max_length=128)
    name: StrictStr | None = Field(default=None, max_length=255)
    memory_mb: StrictInt | None = Field(default=None, ge=0, le=1048576)


class RunnerHeartbeatIn(BaseModel):
    model_config = ConfigDict(extra="forbid")

    deployment: StrictStr = Field(min_length=1, max_length=64)
    runner_id: StrictStr = Field(min_length=1, max_length=128)
    endpoint_host: StrictStr | None = Field(default=None, max_length=255)
    hostname: StrictStr | None = Field(default=None, max_length=255)
    allowed_image_hosts: list[StrictStr] = Field(min_length=1, max_length=64)
    docker_network: StrictStr = Field(min_length=1, max_length=128)
    allowed_ports: list[StrictInt] = Field(min_length=1, max_length=512)
    available_gpus: list[RunnerGpuSlotIn] = Field(default_factory=list, max_length=64)
    owned_installations: list[StrictStr] = Field(default_factory=list, max_length=512)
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


def get_plugin_deploy_store() -> PluginDeployJobStore:
    return PluginDeployJobStore(plugin_deploy_operations_directory())


@router.get("/status", response_model=PluginDeployerStatusOut)
async def get_plugin_deployer_status(
    _admin: IdentityActorFacts = Depends(require_roles(UserRole.SUPER_ADMIN)),
) -> PluginDeployerStatusOut:
    return PluginDeployerStatusOut.model_validate(get_plugin_deploy_store().status())


@router.post("/runners/heartbeat", response_model=RunnerHeartbeatOut)
async def report_plugin_deployer_heartbeat(
    data: RunnerHeartbeatIn,
    _admin: IdentityActorFacts = Depends(require_roles(UserRole.SUPER_ADMIN)),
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
                "available_gpus": [
                    slot.model_dump(mode="json") for slot in data.available_gpus
                ],
                "owned_installations": list(data.owned_installations),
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
    _admin: IdentityActorFacts = Depends(require_roles(UserRole.SUPER_ADMIN)),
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
    _admin: IdentityActorFacts = Depends(require_roles(UserRole.SUPER_ADMIN)),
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


@router.post("/jobs", status_code=202, response_model=PluginDeployJobOut)
async def submit_plugin_deploy_job(
    data: PluginDeployJobSubmission,
    request: Request,
    db: AsyncSession = Depends(get_db),
    admin: IdentityActorFacts = Depends(require_roles(UserRole.SUPER_ADMIN)),
) -> PluginDeployJobOut:
    store = get_plugin_deploy_store()
    payload = data.extract_payload()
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
                or payload.get("name")
                or payload.get("image"),
            },
        )
        await db.commit()
    except BaseException:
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
        job = store.read(f"{job_id}.json")
        PluginDeployJobStore.validate_job(job, str(job_id))
        job.setdefault("logs", [])
        job.setdefault("endpoint_host", None)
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
