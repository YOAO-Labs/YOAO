"""Super-admin installation commands for external inference plugins."""

from __future__ import annotations

from collections.abc import Mapping
from typing import Any
from uuid import UUID, uuid4, uuid5

from fastapi import APIRouter, Depends, HTTPException, Request
from pydantic import Field, ValidationError
from sqlalchemy.ext.asyncio import AsyncSession

from yoao_inference.gpu.contracts import GPUArbiterDispatchError
from yoao_inference.gpu.policy import GPUClaimConfigurationError, validate_gpu_claim
from yoao.contracts.inference.topology import to_record
from yoao_inference.host_guard import (
    InferenceAllowlistInvalid,
    InferenceHostDenied,
)
from yoao.contracts.inference.gpu import (
    GPUInstallationControlRequest,
    GPUInstallationOfflineTerminateRequest,
)
from yoao.contracts.inference.backend_control import BackendRequestOnlyEndpoint
from yoao.contracts.inference.backend_control_client import BackendControlUnavailable
from yoao.contracts.inference.routing import RoutingEpochView, RoutingUnavailable
from yoao.contracts.inference.plugin import (
    DirectPluginProbeResponse,
    PluginActivateRequest,
    PluginDesiredStateRequest,
    PluginDisableRequest,
    PluginInstallationCommand,
    PluginInstallationResponse,
    PluginLaunchReceipt,
    PluginProcessExit,
    PluginProcessLaunchReceipt,
    PluginQuiesceRequest,
    PluginQuiesceResponse,
    PreparePluginInstallation,
    RegisterDirectPluginRequest,
    plugin_is_update_candidate,
)
from yoao.contracts.inference.plugin_assets import (
    PluginAssetApprovalState,
    PluginAssetApprovalUpdate,
    PluginWeightRequest,
)
from app.config import settings
from app.db.enums import UserRole
from app.deps import (
    PLUGIN_DEPLOYER_ROLE,
    get_db,
    get_plugin_deployer_auth_context,
    require_plugin_deployer_auth,
    require_roles,
)
from app.services import plugin_cutover
from app.services.plugin_deploy_operations import (
    PluginDeployJobStore,
    launch_identity_snapshot,
    plugin_deploy_operations_directory,
)
from app.schemas.ml_backend import _validate_ml_backend_url
from app.services.audit import AuditService
from app.services.identity_contracts import IdentityActorFacts
from app.services.inference_backend_control import (
    BackendControlOperationError,
    backend_control_service,
)
from app.services.inference_gpu import gpu_authority_client
from app.services.inference_topology_data import InferenceTopologyData
from app.services.ml_routing.authority import RoutingAuthority, RoutingRejected
from app.services.ml_routing.contracts import MLBackendQuiescenceError
from app.services.plugin_egress_settings import (
    get_inference_security_profile,
    get_trusted_internal_networks,
)
from app.services.plugin_installation_observation import (
    PluginLocalGPUCollision,
    PluginObservationRejected,
    is_host_denied_error,
    observe_direct_plugin_endpoint,
    inspect_inference_address,
    observe_plugin_endpoint,
    probe_plugin_installation,
    validate_manifest_capabilities,
    verify_launch_receipt,
)

router = APIRouter(
    prefix="/admin/ml-integrations/plugins",
    tags=["admin-plugin-installations"],
)


def _is_local_gpu(installation: PluginInstallationResponse) -> bool:
    item = installation.installation
    return item.resource.gpu_resource_id is not None or (
        item.execution_mode != "direct" and item.manifest.resource.device == "cuda"
    )


def _conflict() -> HTTPException:
    return HTTPException(
        status_code=409,
        detail={
            "error_code": "plugin_installation_conflict",
            "message": "Installation state or revision changed; read the installation and retry.",
        },
    )


def _operation_id(
    installation_id: UUID, container_id: str, boot_id: str, action: str
) -> UUID:
    return uuid5(installation_id, f"plugin:{action}:{container_id}:{boot_id}")


def _gpu_control_request(installation, launch, evidence, action):
    if isinstance(launch, PluginProcessLaunchReceipt):
        proc_identity = launch.to_gpu_process_identity()
        return GPUInstallationControlRequest(
            registry_id=installation.registry_id,
            resource_id=installation.installation.resource.gpu_resource_id,
            endpoint=evidence["endpoint"],
            boot_id=evidence["boot_id"],
            operation_id=_operation_id(
                installation.installation.installation_id,
                proc_identity.control_operation_token(),
                evidence["boot_id"],
                action,
            ),
            container_id=None,
            process_identity=proc_identity,
            pool_ids=sorted(installation.installation.manifest.pools),
        )
    return GPUInstallationControlRequest(
        registry_id=installation.registry_id,
        resource_id=installation.installation.resource.gpu_resource_id,
        endpoint=evidence["endpoint"],
        boot_id=evidence["boot_id"],
        operation_id=_operation_id(
            installation.installation.installation_id,
            launch.container_id,
            evidence["boot_id"],
            action,
        ),
        container_id=launch.container_id,
        process_identity=None,
        pool_ids=sorted(installation.installation.manifest.pools),
    )


def _gpu_error(error: GPUArbiterDispatchError) -> HTTPException:
    return HTTPException(
        status_code=error.status_code,
        detail=error.detail,
        headers=error.headers or None,
    )


async def _installation(
    db: AsyncSession, installation_id: UUID, request: Request | None = None
) -> PluginInstallationResponse:
    result = await InferenceTopologyData(db).get_plugin_installation(installation_id)
    if result is None:
        raise HTTPException(
            status_code=404, detail={"error_code": "plugin_installation_not_found"}
        )
    if request is not None and result.installation.owner_node_id is not None:
        auth = get_plugin_deployer_auth_context(request)
        if (
            auth.auth_kind != "super_admin"
            and auth.node_id != result.installation.owner_node_id
        ):
            raise HTTPException(
                status_code=403,
                detail={"error_code": "plugin_deployer_node_identity_mismatch"},
            )
    return result


async def _audit(db, admin, request, action, result, extra_detail=None):
    detail = {
        "installation_id": str(result.installation.installation_id),
        "revision": result.installation.revision,
        "actor_role": getattr(admin, "role", None),
    }
    if extra_detail:
        detail.update(extra_detail)
    await AuditService.log(
        db,
        actor=admin,
        action=f"ml_plugin_installation.{action}",
        target_type="ml_backend",
        target_id=str(result.registry_id),
        request=request,
        status_code=200,
        detail=detail,
    )


async def _reconcile_routing(registry_id: UUID, routing_id: UUID) -> RoutingEpochView:
    try:
        routing = await RoutingAuthority().execute(
            "reconcile",
            {"registry_id": str(registry_id), "control_id": str(routing_id)},
            request_id=routing_id,
        )
    except RoutingRejected as error:
        raise HTTPException(
            status_code=409,
            detail={
                "error_code": "plugin_routing_control_rejected",
                "reason": error.reason,
            },
        ) from None
    except RoutingUnavailable:
        raise HTTPException(
            status_code=503,
            detail={
                "error_code": "plugin_routing_control_unavailable",
            },
            headers={"Retry-After": "1"},
        ) from None
    if (
        not isinstance(routing, RoutingEpochView)
        or routing.registry_id != registry_id
        or routing.control_id != routing_id
        or routing.phase != "completed"
    ):
        raise HTTPException(
            status_code=503,
            detail={
                "error_code": "plugin_routing_control_incomplete",
            },
        )
    return routing


async def _enable_singleton_pool_for_active_plugin(
    db: AsyncSession,
    topology: InferenceTopologyData,
    registry_id: UUID,
    *,
    direct_boot_id: str | None = None,
) -> None:
    if direct_boot_id is not None:
        healthy = await backend_control_service(db).check_health(registry_id)
        current = await topology.registry_facts(registry_id)
        residency = (current.health_meta or {}).get("residency") if current else None
        if not healthy or not residency or residency.get("boot_id") != direct_boot_id:
            raise HTTPException(
                status_code=409,
                detail={
                    "error_code": "plugin_endpoint_mismatch",
                    "message": "服务未就绪或进程已变化，请重新检测后连接。",
                },
            )
    pool = await topology.pool_for_registry(registry_id)
    if pool is None:
        return
    members = await topology.pool_members(pool.id)
    member = next((m for m in members if m.registry_id == registry_id), None)
    if member is not None and member.traffic_state != "active":
        await topology.resume_member(pool.id, registry_id)
    if pool.legacy_instance_id != registry_id or pool.enabled:
        return
    if pool.capability_fingerprint is None and direct_boot_id is None:
        try:
            await backend_control_service(db).check_health(registry_id)
        except Exception:
            return
        pool = await topology.pool_for_registry(registry_id)
    if (
        pool is not None
        and pool.legacy_instance_id == registry_id
        and pool.capability_fingerprint is not None
        and not pool.enabled
    ):
        await topology.patch_pool(pool.id, {"enabled": True})


async def _restore_pool_snapshot_after_recovery(
    topology: InferenceTopologyData,
    registry_id: UUID,
    snapshot: Mapping[str, Any] | None,
) -> None:
    """Restore exact pre-recovery pool.enabled and member.traffic_state without unconditional enable."""
    if not isinstance(snapshot, Mapping):
        return
    pool = await topology.pool_for_registry(registry_id)
    if pool is None:
        return
    snap_pool_id = snapshot.get("pool_id")
    if snap_pool_id is not None and str(pool.id) != str(snap_pool_id):
        return
    members = await topology.pool_members(pool.id)
    member = next((m for m in members if m.registry_id == registry_id), None)
    desired_member_state = snapshot.get("member_traffic_state")
    if member is not None and desired_member_state in {"active", "draining"}:
        if desired_member_state == "active" and member.traffic_state != "active":
            await topology.resume_member(pool.id, registry_id)
        elif desired_member_state == "draining" and member.traffic_state != "draining":
            await topology.drain_member(pool.id, registry_id)
    desired_pool_enabled = snapshot.get("pool_enabled")
    if isinstance(desired_pool_enabled, bool) and pool.enabled != desired_pool_enabled:
        if not desired_pool_enabled or pool.capability_fingerprint is not None:
            await topology.patch_pool(pool.id, {"enabled": desired_pool_enabled})


async def _cleanup_singleton_pool_for_retired_plugin(
    topology: InferenceTopologyData,
    registry_id: UUID,
) -> None:
    pool = await topology.pool_for_registry(registry_id)
    if pool is None:
        return
    members = await topology.pool_members(pool.id)
    is_singleton = pool.legacy_instance_id == registry_id and len(members) <= 1
    await topology.remove_member(pool.id, registry_id, None)
    if is_singleton:
        await topology.delete_empty_pool(pool.id)


def require_ready_direct(
    data: RegisterDirectPluginRequest, inspected: dict, effective_profile: str
) -> None:
    status = inspected["status"]
    if status == "auth_required":
        raise HTTPException(
            status_code=422,
            detail={
                "error_code": "inference_auth_required",
                "upstream_status_code": inspected["status_code"] or 401,
                "message": inspected["message"]
                or "该服务需要认证凭据，请提供 Bearer Token。",
            },
        )
    if status == "auth_failed":
        raise HTTPException(
            status_code=422,
            detail={
                "error_code": "inference_auth_failed",
                "upstream_status_code": inspected["status_code"] or 401,
                "message": inspected["message"] or "凭据认证失败，不会降级为匿名连接。",
            },
        )
    if status == "gpu_collision":
        raise HTTPException(
            status_code=409,
            detail={
                "error_code": "plugin_direct_gpu_local_collision",
                "message": inspected["message"] or "外部 GPU 服务与本机受管 GPU 冲突。",
            },
        )
    if status == "incompatible":
        raise HTTPException(
            status_code=422,
            detail={
                "error_code": "inference_protocol_incompatible",
                "message": inspected["message"] or "服务协议不兼容或缺少推理能力。",
                "missing_capabilities": inspected["missing_capabilities"],
            },
        )
    if status != "ready":
        raise HTTPException(
            status_code=503,
            detail={
                "error_code": "inference_endpoint_unreachable",
                "message": inspected["message"] or "无法连接到目标推理服务。",
            },
        )

    if effective_profile == "strict" and not data.auth_token:
        raise HTTPException(
            status_code=422,
            detail={
                "error_code": "strict_mode_requires_auth",
                "message": "严格模式要求提供访问令牌，不允许匿名连接外部推理服务。",
            },
        )

    if data.source_tier == "official":
        raise HTTPException(
            status_code=422,
            detail={
                "error_code": "unverified_official_source_tier",
                "message": "地址直连不包含已验证的官方目录制品，不接受自报 official 来源。",
            },
        )


async def register_observed_direct(
    data: RegisterDirectPluginRequest,
    evidence: dict,
    request: Request,
    db: AsyncSession,
    admin: IdentityActorFacts,
) -> PluginInstallationResponse:
    installation_id = data.installation_id or uuid4()
    topology = InferenceTopologyData(db)
    try:
        async with db.begin_nested():
            reserved = await topology.prepare_direct_plugin_installation(
                installation_id, data, evidence
            )
            result = await topology.command_plugin_installation(
                installation_id,
                reserved.installation.revision,
                "activate",
                {
                    k: evidence[k]
                    for k in (
                        "endpoint",
                        "boot_id",
                        "control_epoch",
                        "terminal_drain_supported",
                    )
                },
            )
            await _enable_singleton_pool_for_active_plugin(
                db, topology, result.registry_id, direct_boot_id=evidence["boot_id"]
            )
    except ValueError:
        raise _conflict() from None
    await _audit(db, admin, request, "direct_registered", result)
    await db.commit()
    return result


@router.post("/direct", response_model=PluginInstallationResponse)
async def register_direct(
    data: RegisterDirectPluginRequest,
    request: Request,
    db: AsyncSession = Depends(get_db),
    admin: IdentityActorFacts = Depends(require_roles(UserRole.SUPER_ADMIN)),
):
    profile = get_inference_security_profile()
    try:
        inspected = await inspect_inference_address(
            raw_address=data.url,
            auth_token=data.auth_token,
            security_profile=profile,
            trusted_internal_networks=get_trusted_internal_networks(),
            registration=data,
        )
    except (InferenceHostDenied, InferenceAllowlistInvalid) as exc:
        raise HTTPException(
            status_code=422,
            detail={
                "error_code": "plugin_installation_host_denied",
                "message": str(exc),
            },
        ) from None
    require_ready_direct(data, inspected, profile)
    return await register_observed_direct(
        data, inspected["evidence"], request, db, admin
    )


@router.post("/installations", response_model=PluginInstallationResponse)
async def prepare(
    data: PreparePluginInstallation,
    request: Request,
    db: AsyncSession = Depends(get_db),
    admin: IdentityActorFacts = Depends(require_plugin_deployer_auth),
):
    data = data.model_copy(update={"url": data.url.rstrip("/")})
    try:
        validate_manifest_capabilities(data.manifest)
    except PluginObservationRejected:
        raise HTTPException(
            status_code=422,
            detail={"error_code": "plugin_installation_invalid_capabilities"},
        ) from None
    try:
        _validate_ml_backend_url(data.url)
        BackendRequestOnlyEndpoint(
            url=data.url, auth_method="token", auth_token=data.auth_token
        )
    except (ValueError, ValidationError):
        raise HTTPException(
            status_code=422,
            detail={"error_code": "plugin_installation_invalid_endpoint"},
        ) from None
    from app.services.plugin_icon_store import (
        PluginIconStore,
        resolve_verified_catalog_icon_for_artifact,
    )

    if data.icon_url is not None:
        if not await PluginIconStore.exists_by_url(db, data.icon_url):
            raise HTTPException(
                status_code=422,
                detail={
                    "error_code": "plugin_icon_not_published",
                    "message": "所引用的插件图标尚未通过平台清洗托管。",
                },
            )
    elif data.manifest.icon is not None and data.manifest.execution_mode != "direct":
        from app.services.custom_plugin_catalog import (
            CustomPluginCatalogStorePostgresData,
        )
        from app.services.plugin_catalog_sync import get_cached_official_plugin_catalog

        catalog_items: list[dict[str, Any]] = [
            item.model_dump(mode="python")
            for item in get_cached_official_plugin_catalog().items
        ]
        try:
            custom_entries = await CustomPluginCatalogStorePostgresData(
                db
            ).list_entries()
            catalog_items.extend(
                entry.model_dump(mode="python") for entry in custom_entries
            )
        except Exception:
            pass
        matched_icon_url = resolve_verified_catalog_icon_for_artifact(
            artifact=data.manifest.artifact,
            lockfile_sha256=data.manifest.lockfile_sha256,
            catalog_items=catalog_items,
        )
        if matched_icon_url and await PluginIconStore.exists_by_url(
            db, matched_icon_url
        ):
            data = data.model_copy(update={"icon_url": matched_icon_url})
    from app.services.managed_plugin_panels import (
        bind_managed_panels,
        has_managed_panels,
    )

    candidate = None
    job = None
    if data.panel_job_id is not None:
        from app.api.v1.admin_plugin_deployments import _assert_runner_node_binding

        if data.update_job_id is not None:
            raise _conflict()
        store = PluginDeployJobStore(plugin_deploy_operations_directory())
        try:
            job = store.read(f"{data.panel_job_id}.json")
            store.validate_job(job, str(data.panel_job_id))
        except (OSError, ValueError, KeyError, TypeError):
            raise _conflict() from None
        if (
            not job["submitted"]
            or job["status"] != "running"
            or job["action"]
            not in {
                "deploy_inference_container",
                "deploy_inference_uv",
                "deploy_inference_ssh",
            }
        ):
            raise _conflict()
        await _assert_runner_node_binding(request, db, job["deployment"])
    if data.update_job_id is not None:
        from app.api.v1.admin_plugin_deployments import _assert_runner_node_binding

        store = PluginDeployJobStore(plugin_deploy_operations_directory())
        job = plugin_cutover.update_job(store, data.update_job_id)
        if job is None or job["status"] != "running":
            raise _conflict()
        await _assert_runner_node_binding(request, db, job["deployment"])
        previous = await _installation(
            db, UUID(job["payload"]["installation_id"]), request
        )
        if previous.installation.status not in {"active", "disabled"}:
            raise _conflict()
        candidate = plugin_cutover.CutoverIdentity(
            job_id=data.update_job_id,
            previous_installation_id=previous.installation.installation_id,
            candidate_installation_id=data.installation_id,
        )
        if not await plugin_cutover.lock_identity(db, candidate):
            raise _conflict()

    try:
        if has_managed_panels(data.manifest):
            if not job or not job["payload"].get("panel_digest"):
                raise HTTPException(403, detail="请在部署时确认对应的签名推理面板包。")
            await bind_managed_panels(db, data, job)
        elif job and job["payload"].get("panel_digest"):
            raise _conflict()
        result = await InferenceTopologyData(db).prepare_plugin_installation(data)
        if candidate is not None and not await candidate.change_candidate(
            db, "reserve", result.installation.revision
        ):
            raise _conflict()
    except ValueError:
        raise _conflict() from None
    await _audit(db, admin, request, "prepared", result)
    await db.commit()
    return result


@router.get("/installations", response_model=list[PluginInstallationResponse])
async def list_installations(
    db: AsyncSession = Depends(get_db),
    admin: IdentityActorFacts = Depends(require_roles(UserRole.SUPER_ADMIN)),
):
    return await InferenceTopologyData(db).list_plugin_installations()


@router.get(
    "/installations/{installation_id}", response_model=PluginInstallationResponse
)
async def get_installation(
    installation_id: UUID,
    db: AsyncSession = Depends(get_db),
    admin: IdentityActorFacts = Depends(require_plugin_deployer_auth),
):
    return await _installation(db, installation_id)


class PluginSchedulingUpdate(PluginInstallationCommand):
    name: str = Field(min_length=1, max_length=255, pattern=r"\S")
    gpu_resource_id: str | None
    vram_budget_mb: int | None = Field(strict=True, ge=1, le=2147483647)
    eviction_priority: int = Field(strict=True, ge=-2147483648, le=2147483647)
    max_concurrency: int | None = Field(strict=True, ge=1, le=32)


_SCHEDULING_CONFLICTS = {
    "plugin_not_active": "只有已启用的实例可以修改配置。请先启用实例。",
    "plugin_pause_required": "请先暂停接流，等待在途任务结束后再保存。",
    "plugin_work_pending": "实例仍有任务或控制操作未结束。请等待结束后再保存。",
    "plugin_gpu_not_idle": "尚未确认显存已释放。请卸载模型，稍后执行健康检查再保存。",
    "invalid_plugin_configuration": "物理 GPU 由部署决定。请刷新配置；如需换卡，请部署新实例。",
}


@router.put(
    "/installations/{installation_id}/scheduling",
    response_model=PluginInstallationResponse,
)
async def configure_plugin_scheduling(
    installation_id: UUID,
    data: PluginSchedulingUpdate,
    request: Request,
    db: AsyncSession = Depends(get_db),
    admin: IdentityActorFacts = Depends(require_roles(UserRole.SUPER_ADMIN)),
):
    current = await _installation(db, installation_id)
    if data.gpu_resource_id != current.installation.resource.gpu_resource_id:
        raise HTTPException(
            409,
            detail={
                "error_code": "invalid_plugin_configuration",
                "message": _SCHEDULING_CONFLICTS["invalid_plugin_configuration"],
            },
        )
    try:
        validate_gpu_claim(data.gpu_resource_id, data.vram_budget_mb, config=settings)
    except GPUClaimConfigurationError as exc:
        raise HTTPException(
            422,
            detail={
                "error_code": "gpu_config_invalid",
                "message": str(exc),
                "diagnostics": [to_record(item) for item in exc.diagnostics],
            },
        ) from exc
    policy = data.model_dump(exclude={"expected_revision"})
    try:
        result = await InferenceTopologyData(db).command_plugin_installation(
            installation_id, data.expected_revision, "configure_scheduling", policy
        )
    except ValueError as exc:
        code = str(exc)
        if code == "stale plugin installation revision":
            raise _conflict() from None
        if code not in _SCHEDULING_CONFLICTS:
            raise
        raise HTTPException(
            409, detail={"error_code": code, "message": _SCHEDULING_CONFLICTS[code]}
        ) from None
    if result.installation.revision != data.expected_revision:
        await _audit(db, admin, request, "scheduling_updated", result, policy)
    await db.commit()
    return result


@router.post(
    "/installations/{installation_id}/probe",
    response_model=DirectPluginProbeResponse,
)
async def probe_installation(
    installation_id: UUID,
    db: AsyncSession = Depends(get_db),
    admin: IdentityActorFacts = Depends(require_roles(UserRole.SUPER_ADMIN)),
):
    installation = await _installation(db, installation_id)
    if installation.installation.status == "retired":
        raise HTTPException(
            status_code=409,
            detail={
                "error_code": "plugin_installation_retired",
                "message": "Retired plugin installations cannot be probed.",
            },
        )
    try:
        return await probe_plugin_installation(db, installation)
    except PluginObservationRejected as exc:
        raise HTTPException(
            status_code=409,
            detail={"error_code": "plugin_endpoint_mismatch", "message": str(exc)},
        ) from None


@router.get(
    "/installations/{installation_id}/assets", response_model=PluginAssetApprovalState
)
async def get_asset_approval(
    installation_id: UUID,
    db: AsyncSession = Depends(get_db),
    admin: IdentityActorFacts = Depends(require_plugin_deployer_auth),
):
    result = await InferenceTopologyData(db).get_plugin_asset_approval(installation_id)
    if result is None:
        raise HTTPException(
            status_code=404, detail={"error_code": "plugin_installation_not_found"}
        )
    return result


@router.put(
    "/installations/{installation_id}/assets", response_model=PluginAssetApprovalState
)
async def set_asset_approval(
    installation_id: UUID,
    data: PluginAssetApprovalUpdate,
    request: Request,
    db: AsyncSession = Depends(get_db),
    admin: IdentityActorFacts = Depends(require_plugin_deployer_auth),
):
    topology = InferenceTopologyData(db)
    installation = await _installation(db, installation_id, request)
    plan = installation.installation.manifest.weight_plan
    if plan is not None:
        if admin.role != PLUGIN_DEPLOYER_ROLE or data.weight_job_id is None:
            raise HTTPException(403, detail="按需权重只能由部署节点在核验文件后确认")
        store = PluginDeployJobStore(plugin_deploy_operations_directory())
        try:
            with store.lock():
                job = store.read(f"{data.weight_job_id}.json")
            store.validate_job(job, str(data.weight_job_id))
            payload = job["payload"]
            if job["status"] != "running":
                raise _conflict()
            state = PluginAssetApprovalState.model_validate(
                await topology.get_plugin_asset_approval(installation_id)
            )
            if job["action"] == "update_inference_plugin":
                if payload.get("candidate_installation_id") != str(installation_id):
                    raise _conflict()
                previous = PluginAssetApprovalState.model_validate(
                    await topology.get_plugin_asset_approval(
                        UUID(payload["installation_id"])
                    )
                )
                intent = PluginWeightRequest.for_update(
                    plan, previous, payload["expected_asset_revision"], state
                )
            elif (
                job["action"] == "prepare_inference_weights"
                or (
                    job["action"] == "manage_inference_ssh"
                    and payload.get("operation") == "prepare_weights"
                )
            ) and (
                payload["installation_id"] == str(installation_id)
                and payload["expected_revision"] == installation.installation.revision
            ):
                intent = PluginWeightRequest.model_validate(payload["weights"])
            else:
                raise _conflict()
            weights = intent.resolve(plan, state)
            if data != intent.approval(
                state, weights, installation.installation.revision, data.weight_job_id
            ):
                raise _conflict()
        except (FileNotFoundError, ValueError):
            raise _conflict() from None
    model_ids = {item.id for item in installation.installation.manifest.models}
    if any(item.model_id not in model_ids for item in data.descriptor.selections):
        raise HTTPException(
            status_code=422, detail={"error_code": "plugin_asset_model_unknown"}
        )
    try:
        result = await topology.set_plugin_asset_approval(installation_id, data)
    except ValueError:
        raise _conflict() from None
    await AuditService.log(
        db,
        actor=admin,
        action="ml_plugin_installation.assets_updated",
        target_type="ml_backend",
        target_id=str(installation_id),
        request=request,
        status_code=200,
        detail={
            "revision": result["revision"],
            "descriptor_sha256": data.descriptor_sha256,
            "approved": [item.model_dump(mode="json") for item in data.approved],
            **(
                {
                    "weight_job_id": str(data.weight_job_id),
                    "accepted_licenses": intent.accepted_licenses,
                    "requested_by_id": job["requested_by_id"],
                }
                if plan is not None
                else {}
            ),
        },
    )
    await db.commit()
    return result


async def activate_direct_inference_installation(
    *,
    db: AsyncSession,
    actor: IdentityActorFacts,
    request: Request,
    installation_id: UUID,
    expected_revision: int,
    existing: PluginInstallationResponse | None = None,
) -> PluginInstallationResponse:
    """Re-probe and activate a disabled direct inference plugin."""
    topology = InferenceTopologyData(db)
    target = (
        existing if existing is not None else await _installation(db, installation_id)
    )
    if target.installation.execution_mode != "direct":
        raise _conflict()
    if (
        target.installation.revision != expected_revision
        or target.installation.status != "disabled"
    ):
        raise _conflict()
    try:
        observed = await observe_direct_plugin_endpoint(db, target)
    except PluginLocalGPUCollision as exc:
        raise HTTPException(
            status_code=409,
            detail={
                "error_code": "plugin_direct_gpu_local_collision",
                "message": str(exc),
            },
        ) from None
    except PluginObservationRejected:
        raise HTTPException(
            status_code=409,
            detail={
                "error_code": "plugin_endpoint_mismatch",
                "message": "Authenticated endpoint facts do not match the installation.",
            },
        ) from None
    except (InferenceHostDenied, RuntimeError) as exc:
        if is_host_denied_error(exc):
            raise HTTPException(
                status_code=422,
                detail={
                    "error_code": "plugin_installation_host_denied",
                    "message": str(exc),
                },
            ) from None
        raise HTTPException(
            status_code=503,
            detail={
                "error_code": "plugin_endpoint_unavailable",
                "message": str(exc),
            },
        ) from None
    try:
        result = await topology.command_plugin_installation(
            installation_id, expected_revision, "activate", observed
        )
    except ValueError:
        raise _conflict() from None
    await _enable_singleton_pool_for_active_plugin(
        db, topology, result.registry_id, direct_boot_id=observed["boot_id"]
    )
    await _audit(
        db,
        actor,
        request,
        "activated",
        result,
        extra_detail={
            "from_status": target.installation.status,
            "to_status": result.installation.status,
        },
    )
    await db.commit()
    return result


@router.post(
    "/installations/{installation_id}/activate",
    response_model=PluginInstallationResponse,
)
async def activate(
    installation_id: UUID,
    data: PluginActivateRequest,
    request: Request,
    db: AsyncSession = Depends(get_db),
    admin: IdentityActorFacts = Depends(require_plugin_deployer_auth),
):
    topology = InferenceTopologyData(db)
    existing = await _installation(db, installation_id, request)
    if existing.installation.execution_mode == "direct":
        if (
            data.receipt is not None
            or data.process_receipt is not None
            or data.qualification is not None
            or data.recovery_mode
            or data.expected_intent_revision is not None
        ):
            raise HTTPException(
                status_code=422,
                detail={"error_code": "plugin_direct_receipt_unexpected"},
            )
        return await activate_direct_inference_installation(
            db=db,
            actor=admin,
            request=request,
            installation_id=installation_id,
            expected_revision=data.expected_revision,
            existing=existing,
        )

    auth_ctx = get_plugin_deployer_auth_context(request)
    is_uv_venv = existing.installation.execution_mode == "uv_venv"
    if data.recovery_mode:
        if auth_ctx.auth_kind != "node_token":
            raise HTTPException(
                status_code=403,
                detail={"error_code": "plugin_offline_termination_node_auth_required"},
            )
        if is_uv_venv or existing.installation.desired_state != "running":
            raise _conflict()
        if (
            data.expected_intent_revision is not None
            and existing.installation.intent_revision != data.expected_intent_revision
        ):
            raise _conflict()
    active_receipt: PluginLaunchReceipt | PluginProcessLaunchReceipt | None = (
        data.process_receipt if is_uv_venv else data.receipt
    )
    if (
        active_receipt is None
        or (is_uv_venv and data.receipt is not None)
        or (not is_uv_venv and data.process_receipt is not None)
    ):
        raise HTTPException(
            status_code=422,
            detail={
                "error_code": (
                    "plugin_process_launch_receipt_required"
                    if is_uv_venv
                    else "plugin_launch_receipt_required"
                )
            },
        )
    if isinstance(active_receipt, PluginProcessLaunchReceipt):
        if list(active_receipt.entrypoint) != list(
            existing.installation.manifest.entrypoint or []
        ):
            raise _conflict()
        typed_proc_identity = active_receipt.to_gpu_process_identity()
        launch_ctx_key = "process_identity"
        launch_ctx_val: object = typed_proc_identity.model_dump(mode="json")
        routing_op_token = typed_proc_identity.control_operation_token()
    else:
        typed_proc_identity = None
        launch_ctx_key = "container_id"
        launch_ctx_val = active_receipt.container_id
        routing_op_token = active_receipt.container_id
    lifecycle = await topology.get_plugin_installation_evidence(installation_id) or {}
    saga_ctx = (
        dict(lifecycle.get("activation_context"))
        if isinstance(lifecycle.get("activation_context"), dict)
        else {}
    )
    recovery_pool_snapshot = (
        saga_ctx.get("recovery_pool_snapshot")
        if isinstance(saga_ctx.get("recovery_pool_snapshot"), dict)
        else (
            lifecycle.get("proof", {}).get("offline_evidence", {}).get("pool_snapshot")
            if isinstance(lifecycle.get("proof"), dict)
            and isinstance(lifecycle["proof"].get("offline_evidence"), dict)
            else None
        )
    )
    receipt_dict = active_receipt.model_dump(mode="json")
    from app.services.managed_plugin_panels import require_managed_panels

    await require_managed_panels(db, existing.installation, launch=receipt_dict)
    base_revision = saga_ctx.get("base_revision")

    if (
        existing.installation.status == "active"
        and lifecycle.get("launch") == receipt_dict
        and data.expected_revision in {existing.installation.revision, base_revision}
    ):
        return existing

    if (
        lifecycle.get("launch") == receipt_dict
        and existing.installation.status in ("prepared", "disabled")
        and data.expected_revision in {existing.installation.revision, base_revision}
    ):
        try:
            verify_launch_receipt(existing, active_receipt)
        except PluginObservationRejected:
            raise _conflict() from None
        reserved = existing
    else:
        try:
            verify_launch_receipt(existing, active_receipt)
            reserved = await topology.command_plugin_installation(
                installation_id,
                data.expected_revision,
                "record_launch",
                receipt_dict,
            )
        except (ValueError, PluginObservationRejected):
            raise _conflict() from None
        await _audit(db, admin, request, "launch_recorded", reserved)
        await db.commit()
        lifecycle = (
            await topology.get_plugin_installation_evidence(installation_id) or {}
        )
        saga_ctx = {
            launch_ctx_key: launch_ctx_val,
            "base_revision": data.expected_revision,
        }

    try:
        evidence = await observe_plugin_endpoint(
            db,
            reserved,
            active_receipt,
            data.qualification,
            sandbox_pid=data.sandbox_pid,
        )
    except PluginObservationRejected:
        raise HTTPException(
            status_code=409,
            detail={
                "error_code": "plugin_endpoint_mismatch",
                "message": "Authenticated endpoint facts do not match the installation.",
            },
        ) from None
    except (InferenceHostDenied, RuntimeError) as exc:
        if is_host_denied_error(exc):
            raise HTTPException(
                status_code=422,
                detail={
                    "error_code": "plugin_installation_host_denied",
                    "message": str(exc),
                },
            ) from None
        raise HTTPException(
            status_code=503,
            detail={
                "error_code": "plugin_endpoint_unavailable",
                "message": str(exc),
            },
        ) from None
    try:
        endpoint_obs_ctx: dict[str, object] = {
            launch_ctx_key: launch_ctx_val,
            "boot_id": evidence["boot_id"],
            "endpoint": evidence["endpoint"],
        }
        if recovery_pool_snapshot is not None:
            endpoint_obs_ctx["recovery_pool_snapshot"] = recovery_pool_snapshot
        await topology.command_plugin_installation(
            installation_id,
            reserved.installation.revision,
            "record_activation_phase",
            {
                "phase": "endpoint_observed",
                "context": endpoint_obs_ctx,
            },
        )
    except ValueError:
        raise _conflict() from None

    if data.qualification is not None:
        qual_dict = data.qualification.model_dump(mode="json")
        if lifecycle.get("qualification") != qual_dict:
            try:
                reserved = await topology.command_plugin_installation(
                    installation_id,
                    reserved.installation.revision,
                    "approve_qualification",
                    qual_dict,
                )
            except ValueError:
                raise _conflict() from None
            await _audit(db, admin, request, "qualification_approved", reserved)
    await db.commit()

    routing_id = _operation_id(
        installation_id, routing_op_token, evidence["boot_id"], "bind-routing"
    )
    routing_id_str = str(routing_id)

    if saga_ctx.get("routing_authorized_id") != routing_id_str:
        try:
            await topology.authorize_plugin_routing_replacement(
                installation_id,
                reserved.installation.revision,
                routing_id,
                endpoint=evidence["endpoint"],
                container_id=(
                    None
                    if typed_proc_identity is not None
                    else active_receipt.container_id
                ),
                process_identity=typed_proc_identity,
                boot_id=evidence["boot_id"],
            )
            await topology.command_plugin_installation(
                installation_id,
                reserved.installation.revision,
                "record_activation_phase",
                {
                    "phase": "routing_authorized",
                    "context": {"routing_authorized_id": routing_id_str},
                },
            )
        except ValueError as error:
            raise HTTPException(
                status_code=409,
                detail={
                    "error_code": "plugin_routing_replacement_rejected",
                    "reason": str(error),
                },
            ) from None
        await db.commit()
        saga_ctx["routing_authorized_id"] = routing_id_str

    if saga_ctx.get("routing_reconciled_id") != routing_id_str:
        await _reconcile_routing(reserved.registry_id, routing_id)
        try:
            await topology.command_plugin_installation(
                installation_id,
                reserved.installation.revision,
                "record_activation_phase",
                {
                    "phase": "routing_reconciled",
                    "context": {"routing_reconciled_id": routing_id_str},
                },
            )
        except ValueError:
            raise _conflict() from None
        await db.commit()
        saga_ctx["routing_reconciled_id"] = routing_id_str

    if _is_local_gpu(reserved):
        if (
            saga_ctx.get("gpu_activated_boot_id") == evidence["boot_id"]
            and saga_ctx.get("control_epoch") is not None
        ):
            evidence["control_epoch"] = saga_ctx["control_epoch"]
        else:
            control = _gpu_control_request(
                reserved, active_receipt, evidence, "activate"
            )
            from app.config import GPUArbiterMode, settings

            if (
                settings.gpu_arbiter_desired_mode(control.resource_id)
                is not GPUArbiterMode.ENFORCE
            ):
                try:
                    await backend_control_service(db).check_health(reserved.registry_id)
                except (BackendControlOperationError, BackendControlUnavailable):
                    pass
                await db.commit()
            try:
                reply = await gpu_authority_client().activate_installation(control)
            except GPUArbiterDispatchError as error:
                raise _gpu_error(error) from None
            if (
                reply.registry_id != control.registry_id
                or reply.resource_id != control.resource_id
                or reply.endpoint != control.endpoint
                or reply.boot_id != control.boot_id
                or list(reply.pool_ids) != control.pool_ids
            ):
                raise HTTPException(
                    status_code=503, detail={"error_code": "plugin_control_invalid"}
                )
            evidence["control_epoch"] = reply.control_epoch
            try:
                await topology.command_plugin_installation(
                    installation_id,
                    reserved.installation.revision,
                    "record_activation_phase",
                    {
                        "phase": "gpu_activated",
                        "context": {
                            "gpu_activated_boot_id": evidence["boot_id"],
                            "control_epoch": reply.control_epoch,
                        },
                    },
                )
            except ValueError:
                raise _conflict() from None
            await db.commit()

    if auth_ctx.node_id is not None:
        evidence["owner_node_id"] = str(auth_ctx.node_id)
    if data.recovery_mode:
        evidence["require_desired_running"] = True
        if data.expected_intent_revision is not None:
            evidence["expected_intent_revision"] = data.expected_intent_revision

    try:
        result = await topology.command_plugin_installation(
            installation_id, reserved.installation.revision, "activate", evidence
        )
        manifest = result.installation.manifest
        if manifest.weight_plan is not None:
            descriptor = manifest.weight_plan.descriptor(
                manifest.plugin_id, manifest.version
            )
            state = PluginAssetApprovalState.model_validate(
                await topology.get_plugin_asset_approval(installation_id)
            )
            prior = state.decision
            if prior and prior.descriptor != descriptor:
                raise _conflict()
            await topology.set_plugin_asset_approval(
                installation_id,
                PluginAssetApprovalUpdate(
                    expected_revision=state.revision,
                    expected_installation_revision=result.installation.revision,
                    descriptor=descriptor,
                    descriptor_sha256=descriptor.sha256(),
                    approved=prior.approved if prior else [],
                    inventory=prior.inventory if prior else [],
                    runtime_instance_id=evidence["boot_id"],
                    weight_job_id=prior.weight_job_id if prior else None,
                ),
            )
    except ValueError:
        raise _conflict() from None
    registry = await topology.registry_facts(result.registry_id)
    if registry is None:
        raise _conflict()
    if not plugin_is_update_candidate(registry.extra_params):
        if data.recovery_mode:
            await _restore_pool_snapshot_after_recovery(
                topology, result.registry_id, recovery_pool_snapshot
            )
        else:
            await _enable_singleton_pool_for_active_plugin(
                db, topology, result.registry_id
            )
    await _audit(
        db,
        admin,
        request,
        "activated",
        result,
        extra_detail={
            "recovery_mode": bool(data.recovery_mode),
            **(
                {"restored_pool_snapshot": recovery_pool_snapshot}
                if data.recovery_mode and recovery_pool_snapshot is not None
                else {}
            ),
        },
    )
    await db.commit()
    return result


@router.post(
    "/installations/{installation_id}/disable",
    response_model=PluginInstallationResponse,
)
async def disable(
    installation_id: UUID,
    data: PluginDisableRequest,
    request: Request,
    db: AsyncSession = Depends(get_db),
    admin: IdentityActorFacts = Depends(require_plugin_deployer_auth),
):
    await _installation(db, installation_id, request)
    disable_evidence = (
        {"desired_state": data.desired_state}
        if data.desired_state is not None
        else None
    )
    try:
        result = await InferenceTopologyData(db).command_plugin_installation(
            installation_id, data.expected_revision, "disable", disable_evidence
        )
    except ValueError:
        raise _conflict() from None
    await _audit(
        db,
        admin,
        request,
        "disabled",
        result,
        extra_detail={
            "desired_state": result.installation.desired_state,
            "intent_revision": result.installation.intent_revision,
        },
    )
    await db.commit()
    return result


@router.post(
    "/installations/{installation_id}/desired-state",
    response_model=PluginInstallationResponse,
)
async def set_desired_state(
    installation_id: UUID,
    data: PluginDesiredStateRequest,
    request: Request,
    db: AsyncSession = Depends(get_db),
    admin: IdentityActorFacts = Depends(require_roles(UserRole.SUPER_ADMIN)),
):
    existing = await _installation(db, installation_id)
    payload: dict[str, object] = {"desired_state": data.desired_state}
    if data.expected_intent_revision is not None:
        payload["expected_intent_revision"] = data.expected_intent_revision
    try:
        result = await InferenceTopologyData(db).command_plugin_installation(
            installation_id,
            data.expected_revision,
            "set_desired_state",
            payload,
        )
    except ValueError:
        raise _conflict() from None
    await _audit(
        db,
        admin,
        request,
        "desired_state_updated",
        result,
        extra_detail={
            "from_desired_state": existing.installation.desired_state,
            "to_desired_state": result.installation.desired_state,
            "intent_revision": result.installation.intent_revision,
        },
    )
    await db.commit()
    if result.installation.desired_state == "stopped":
        store = PluginDeployJobStore(plugin_deploy_operations_directory())
        if store.directory.exists():
            store.cancel_queued_recovery_for_installation(str(installation_id))
    return result


def _verify_process_exit(
    observation: PluginProcessExit, installation: PluginInstallationResponse, lifecycle
) -> dict:
    item = installation.installation
    launch = observation.launch
    activation = lifecycle.get("activation") if lifecycle else None
    if (
        item.execution_mode != "uv_venv"
        or _is_local_gpu(installation)
        or item.status != "disabled"
        or launch.pid <= 1
        or launch.pgid != launch.pid
        or not launch.start_ticks
        or not isinstance(activation, dict)
        or not activation.get("boot_id")
        or launch.model_dump(mode="json") != lifecycle.get("launch")
    ):
        raise _conflict()
    store = PluginDeployJobStore(plugin_deploy_operations_directory())
    try:
        with store.lock():
            job = store.read(f"{observation.job_id}.json")
            store.validate_job(job, str(observation.job_id))
            node = store.heartbeat(job["deployment"])
    except (FileNotFoundError, ValueError):
        raise _conflict() from None
    payload = job["payload"]
    identity = launch_identity_snapshot(item.execution_mode, lifecycle)
    expected = payload.get("expected_launch_identity") or {}
    if not (
        job["status"] == "running"
        and job["action"]
        in {
            "start_inference_container",
            "stop_inference_container",
            "retire_inference_container",
        }
        and node
        and job["runner_id"] == node["runner_id"] == observation.runner_id
        and str(item.installation_id) in node["owned_installations"]
        and payload.get("installation_id") == str(item.installation_id)
        and payload.get("expected_revision") in (item.revision, item.revision - 1)
        and all(expected.get(k) == v for k, v in identity.items())
    ):
        raise _conflict()
    return dict(activation)


@router.post(
    "/installations/{installation_id}/quiesce", response_model=PluginQuiesceResponse
)
async def quiesce(
    installation_id: UUID,
    data: PluginQuiesceRequest,
    request: Request,
    db: AsyncSession = Depends(get_db),
    admin: IdentityActorFacts = Depends(require_plugin_deployer_auth),
):
    topology = InferenceTopologyData(db)
    installation = await _installation(
        db, installation_id, None if data.offline_termination else request
    )
    allowed_statuses = (
        ("prepared", "disabled", "active")
        if data.offline_termination is not None
        else ("prepared", "disabled")
    )
    if (
        installation.installation.revision != data.expected_revision
        or installation.installation.status not in allowed_statuses
    ):
        raise _conflict()
    lifecycle = await topology.get_plugin_installation_evidence(installation_id)
    exit_proof = data.process_exit
    offline_proof = data.offline_termination
    if exit_proof:
        if admin.role != PLUGIN_DEPLOYER_ROLE:
            raise HTTPException(403, detail="只有部署节点能确认受管进程退出")
        evidence = _verify_process_exit(exit_proof, installation, lifecycle)
    if offline_proof:
        auth_ctx = get_plugin_deployer_auth_context(request)
        if auth_ctx.auth_kind != "node_token" or auth_ctx.node_id is None:
            raise HTTPException(
                status_code=403,
                detail={
                    "error_code": "plugin_offline_termination_node_auth_required",
                    "message": "离线终止证明必须使用节点独立凭据提交，禁止使用共享令牌或未认证节点身份。",
                },
            )
        item = installation.installation
        if item.execution_mode != "container":
            raise _conflict()
        if not lifecycle or not isinstance(lifecycle.get("launch"), dict):
            raise HTTPException(
                status_code=409, detail={"error_code": "plugin_launch_unrecorded"}
            )
        launch = PluginLaunchReceipt.model_validate(lifecycle["launch"])
        if launch.container_id != offline_proof.container_id:
            raise _conflict()
        if offline_proof.termination_kind == "host_reboot":
            if (
                item.owner_node_id is None
                or item.owner_node_id != auth_ctx.node_id
                or launch.host_boot_id is None
                or launch.host_boot_id != offline_proof.previous_host_boot_id
            ):
                raise HTTPException(
                    status_code=403,
                    detail={
                        "error_code": "plugin_offline_termination_identity_mismatch",
                        "message": "离线终止证据与安装所属节点或历史 host_boot_id 不匹配。",
                    },
                )
        else:
            import os

            raw_legacy_flag = (
                os.environ.get("PLUGIN_DEPLOYER_LEGACY_TAKEOVER_ENABLED", "true")
                .strip()
                .lower()
            )
            if raw_legacy_flag in {"0", "false", "no", "off"}:
                raise HTTPException(
                    status_code=403,
                    detail={
                        "error_code": "legacy_takeover_disabled",
                        "message": "后端已关闭存量一次性接管开关，拒绝执行。",
                    },
                )
            if (
                item.owner_node_id is not None
                and item.owner_node_id != auth_ctx.node_id
            ) or launch.host_boot_id is not None:
                raise HTTPException(
                    status_code=409,
                    detail={
                        "error_code": "plugin_legacy_takeover_ineligible",
                        "message": "当前安装不符合存量无 host_boot_id 接管条件。",
                    },
                )
            from app.api.v1 import admin_plugin_deployments as deploy_api

            takeover_store = deploy_api.get_plugin_deploy_store()
            approved_job = None
            try:
                for candidate_job in takeover_store.jobs():
                    c_payload = candidate_job.get("payload") or {}
                    if (
                        candidate_job.get("action") == "recover_inference_container"
                        and candidate_job.get("status") in {"queued", "running"}
                        and candidate_job.get("requested_by_role") == "super_admin"
                        and c_payload.get("termination_kind")
                        == "legacy_host_reboot_takeover"
                        and str(c_payload.get("takeover_job_id") or "")
                        == str(offline_proof.takeover_job_id)
                        and str(c_payload.get("installation_id") or "")
                        == str(installation_id)
                        and str(c_payload.get("container_id") or "")
                        == str(launch.container_id)
                        and str(c_payload.get("current_host_boot_id") or "")
                        == str(offline_proof.current_host_boot_id)
                        and str(c_payload.get("owner_node_id") or "")
                        == str(auth_ctx.node_id)
                    ):
                        approved_job = candidate_job
                        break
            except Exception:
                approved_job = None
            if approved_job is None:
                raise HTTPException(
                    status_code=403,
                    detail={
                        "error_code": "legacy_takeover_unapproved",
                        "message": "存量一次性接管缺少有效的超级管理员已签发作业绑定，拒绝执行离线终止。",
                    },
                )
        prior = lifecycle.get("proof")
        launch_evidence = launch.model_dump(mode="json")
        if isinstance(prior, dict) and prior.get("revision") == data.expected_revision:
            if {k: prior.get(k) for k in launch_evidence} == launch_evidence:
                await db.commit()
                return PluginQuiesceResponse(
                    **installation.model_dump(),
                    safe_to_stop=True,
                    termination_kind=prior.get("termination_kind")
                    or offline_proof.termination_kind,
                    launch=launch,
                    process_launch=None,
                )
        registry = await topology.registry_facts(installation.registry_id)
        if registry is None:
            raise _conflict()
        activation = lifecycle.get("activation")
        old_boot_id = (
            activation.get("boot_id")
            if isinstance(activation, dict)
            and isinstance(activation.get("boot_id"), str)
            and activation.get("boot_id")
            else f"offline:{launch.container_id[:16]}"
        )
        await db.commit()
        operation_id = _operation_id(
            installation_id, launch.container_id, old_boot_id, "quiesce"
        )
        pool = await topology.pool_for_registry(installation.registry_id)
        pool_snapshot: dict[str, object] | None = None
        existing_act_ctx = (
            lifecycle.get("activation_context")
            if isinstance(lifecycle.get("activation_context"), dict)
            else {}
        )
        existing_snap = existing_act_ctx.get("recovery_pool_snapshot")
        if isinstance(existing_snap, dict) and existing_snap.get("operation_id") == str(
            operation_id
        ):
            pool_snapshot = dict(existing_snap)
        elif pool is not None:
            members_before = await topology.pool_members(pool.id)
            member_before = next(
                (
                    m
                    for m in members_before
                    if m.registry_id == installation.registry_id
                ),
                None,
            )
            pool_snapshot = {
                "operation_id": str(operation_id),
                "pool_id": str(pool.id),
                "pool_enabled": bool(pool.enabled),
                "member_traffic_state": (
                    str(member_before.traffic_state)
                    if member_before is not None
                    else "active"
                ),
            }
        pool_ids = sorted(item.manifest.pools)
        offline_summary = {
            "owner_node_id": str(auth_ctx.node_id),
            "previous_host_boot_id": (
                str(offline_proof.previous_host_boot_id)
                if offline_proof.previous_host_boot_id is not None
                else None
            ),
            "current_host_boot_id": str(offline_proof.current_host_boot_id),
            "container_finished_at": offline_proof.container_finished_at,
            "takeover_job_id": (
                str(offline_proof.takeover_job_id)
                if offline_proof.takeover_job_id is not None
                else None
            ),
            "pool_snapshot": pool_snapshot,
        }
        evidence = {
            **launch_evidence,
            "endpoint": registry.url,
            "boot_id": old_boot_id,
            "operation_id": str(operation_id),
            "pool_ids": pool_ids,
            "termination_kind": offline_proof.termination_kind,
            "offline_evidence": offline_summary,
        }
        if _is_local_gpu(installation):
            offline_req = GPUInstallationOfflineTerminateRequest(
                registry_id=installation.registry_id,
                resource_id=item.resource.gpu_resource_id,
                endpoint=registry.url,
                boot_id=old_boot_id,
                operation_id=operation_id,
                container_id=launch.container_id,
                pool_ids=pool_ids,
                termination_kind=offline_proof.termination_kind,
                owner_node_id=auth_ctx.node_id,
                previous_host_boot_id=offline_proof.previous_host_boot_id,
                current_host_boot_id=offline_proof.current_host_boot_id,
                container_running=False,
                container_finished_at=offline_proof.container_finished_at,
                takeover_job_id=offline_proof.takeover_job_id,
            )
            try:
                reply = await gpu_authority_client().offline_terminate_installation(
                    offline_req
                )
            except GPUArbiterDispatchError as error:
                raise _gpu_error(error) from None
            if (
                reply.registry_id != offline_req.registry_id
                or reply.resource_id != offline_req.resource_id
                or reply.endpoint != offline_req.endpoint
                or reply.boot_id != offline_req.boot_id
                or reply.operation_id != offline_req.operation_id
                or reply.container_id != offline_req.container_id
                or reply.termination_kind != offline_req.termination_kind
                or reply.unloaded is not False
                or reply.offline_terminated is not True
                or list(reply.pool_ids) != offline_req.pool_ids
            ):
                raise HTTPException(
                    status_code=503, detail={"error_code": "plugin_control_invalid"}
                )
            evidence.update(
                control_epoch=reply.control_epoch,
                generation=reply.generation,
                operation_id=str(reply.operation_id),
                pool_ids=list(reply.pool_ids),
            )
        else:
            evidence.update(control_epoch=None, generation=None)
        if pool is not None:
            member = await topology.drain_member(pool.id, installation.registry_id)
            if member is None:
                raise _conflict()
            await AuditService.log(
                db,
                actor=admin,
                action="ml_service_pool.member_drained",
                target_type="ml_service_pool",
                target_id=str(pool.id),
                request=request,
                status_code=200,
                detail={
                    "registry_id": str(installation.registry_id),
                    "termination_kind": offline_proof.termination_kind,
                },
            )
        try:
            reconcile_summary = await topology.reconcile_offline_host_reboot_scopes(
                installation.registry_id,
                old_boot_id=old_boot_id,
                termination_kind=offline_proof.termination_kind,
            )
            finalized = await topology.command_plugin_installation(
                installation_id,
                data.expected_revision,
                "quiesce",
                evidence,
            )
        except ValueError:
            raise _conflict() from None
        await _audit(
            db,
            admin,
            request,
            "quiesced_offline",
            finalized,
            extra_detail={
                "termination_kind": offline_proof.termination_kind,
                **offline_summary,
                "routing_reconcile": dict(reconcile_summary),
            },
        )
        await db.commit()
        return PluginQuiesceResponse(
            **finalized.model_dump(),
            safe_to_stop=True,
            termination_kind=offline_proof.termination_kind,
            launch=launch,
            process_launch=None,
        )
    if installation.installation.execution_mode == "direct":
        if not lifecycle:
            raise _conflict()
        try:
            await topology.check_plugin_tracker_retirement(
                installation_id, data.expected_revision
            )
        except ValueError:
            raise _conflict() from None
        prior = lifecycle.get("proof")
        if isinstance(prior, dict) and prior.get("revision") == data.expected_revision:
            await db.commit()
            return PluginQuiesceResponse(
                **installation.model_dump(), safe_to_stop=True, launch=None
            )
        await db.commit()
        pool = await topology.pool_for_registry(installation.registry_id)
        if pool is not None:
            member = await topology.drain_member(pool.id, installation.registry_id)
            if member is None:
                raise _conflict()
            await AuditService.log(
                db,
                actor=admin,
                action="ml_service_pool.member_drained",
                target_type="ml_service_pool",
                target_id=str(pool.id),
                request=request,
                status_code=200,
                detail={"registry_id": str(installation.registry_id)},
            )
            await db.commit()
        registry = await topology.registry_facts(installation.registry_id)
        if registry is None:
            raise _conflict()
        from app.services.plugin_removal import direct_quiescence_evidence

        activation = lifecycle.get("activation")
        evidence = direct_quiescence_evidence(
            installation.installation,
            registry.url,
            activation["boot_id"] if activation else "unobserved",
        )
        try:
            finalized = await topology.command_plugin_installation(
                installation_id,
                data.expected_revision,
                "quiesce",
                evidence,
            )
        except ValueError:
            raise _conflict() from None
        await _audit(db, admin, request, "quiesced", finalized)
        await db.commit()
        return PluginQuiesceResponse(
            **finalized.model_dump(), safe_to_stop=True, launch=None
        )

    if not lifecycle or not isinstance(lifecycle.get("launch"), dict):
        raise HTTPException(
            status_code=409, detail={"error_code": "plugin_launch_unrecorded"}
        )
    try:
        await topology.check_plugin_tracker_retirement(
            installation_id, data.expected_revision
        )
    except ValueError:
        raise _conflict() from None
    is_uv_venv = installation.installation.execution_mode == "uv_venv"
    launch_model = PluginProcessLaunchReceipt if is_uv_venv else PluginLaunchReceipt
    prior = lifecycle.get("proof")
    if isinstance(prior, dict) and prior.get("revision") == data.expected_revision:
        try:
            launch = launch_model.model_validate(lifecycle["launch"])
            launch_evidence = launch.model_dump(mode="json")
            if {k: prior.get(k) for k in launch_evidence} != launch_evidence:
                raise ValueError("proof does not bind recorded launch")
        except ValueError:
            raise _conflict() from None
        await db.commit()
        return PluginQuiesceResponse(
            **installation.model_dump(),
            safe_to_stop=True,
            launch=None if is_uv_venv else launch,
            process_launch=launch if is_uv_venv else None,
        )
    await db.commit()
    pool = await topology.pool_for_registry(installation.registry_id)
    if pool is not None:
        member = await topology.drain_member(pool.id, installation.registry_id)
        if member is None:
            raise _conflict()
        await AuditService.log(
            db,
            actor=admin,
            action="ml_service_pool.member_drained",
            target_type="ml_service_pool",
            target_id=str(pool.id),
            request=request,
            status_code=200,
            detail={"registry_id": str(installation.registry_id)},
        )
        await db.commit()
    try:
        launch = launch_model.model_validate(lifecycle["launch"])
        if not exit_proof:
            evidence = await observe_plugin_endpoint(
                db, installation, launch, for_drain=True
            )
    except (ValueError, PluginObservationRejected):
        raise HTTPException(
            status_code=409, detail={"error_code": "plugin_endpoint_mismatch"}
        ) from None
    except (InferenceHostDenied, RuntimeError) as exc:
        if is_host_denied_error(exc):
            raise HTTPException(
                status_code=422,
                detail={
                    "error_code": "plugin_installation_host_denied",
                    "message": str(exc),
                },
            ) from None
        raise HTTPException(
            status_code=503,
            detail={
                "error_code": "plugin_endpoint_unavailable",
                "message": str(exc),
            },
        ) from None
    await db.commit()
    quiesce_op_token = (
        launch.control_operation_token()
        if isinstance(launch, PluginProcessLaunchReceipt)
        else launch.container_id
    )
    operation_id = _operation_id(
        installation_id, quiesce_op_token, evidence["boot_id"], "quiesce"
    )
    if exit_proof:
        evidence.update(
            generation=None,
            operation_id=str(operation_id),
            pool_ids=sorted(installation.installation.manifest.pools),
        )
    elif _is_local_gpu(installation):
        control = _gpu_control_request(installation, launch, evidence, "quiesce")
        try:
            reply = await gpu_authority_client().quiesce_installation(control)
        except GPUArbiterDispatchError as error:
            raise _gpu_error(error) from None
        if (
            reply.registry_id != control.registry_id
            or reply.resource_id != control.resource_id
            or reply.endpoint != control.endpoint
            or reply.boot_id != control.boot_id
            or reply.operation_id != control.operation_id
            or reply.container_id != control.container_id
            or reply.process_identity != control.process_identity
            or list(reply.pool_ids) != control.pool_ids
            or reply.unloaded is not True
        ):
            raise HTTPException(
                status_code=503, detail={"error_code": "plugin_control_invalid"}
            )
        evidence.update(
            control_epoch=reply.control_epoch,
            generation=reply.generation,
            operation_id=str(reply.operation_id),
            pool_ids=list(reply.pool_ids),
        )
    else:
        try:
            result = await backend_control_service(db).terminal_drain(
                installation.registry_id,
                boot_id=evidence["boot_id"],
                operation_id=operation_id,
            )
        except MLBackendQuiescenceError as error:
            raise HTTPException(
                status_code=503 if error.unavailable else 409, detail=error.as_detail()
            ) from None
        except BackendControlOperationError as error:
            failure = error.failure
            raise HTTPException(
                status_code=failure.status_code or 502,
                detail=failure.detail or failure.code,
                headers={"Retry-After": failure.retry_after}
                if failure.retry_after
                else None,
            ) from None
        except BackendControlUnavailable:
            raise HTTPException(
                status_code=503,
                detail={"error_code": "inference_backend_control_unavailable"},
            ) from None
        if (
            type(result) is not dict
            or set(result)
            != {
                "registry_id",
                "boot_id",
                "operation_id",
                "control_epoch",
                "generation",
                "pool_ids",
                "unloaded",
            }
            or result["registry_id"] != str(installation.registry_id)
            or result["boot_id"] != evidence["boot_id"]
            or result["operation_id"] != str(operation_id)
            or result["control_epoch"] is not None
            or result["generation"] is not None
            or result["pool_ids"] != sorted(installation.installation.manifest.pools)
            or result["unloaded"] is not True
        ):
            raise HTTPException(
                status_code=503, detail={"error_code": "plugin_control_invalid"}
            )
        evidence.update(
            control_epoch=None,
            generation=None,
            operation_id=str(operation_id),
            pool_ids=result["pool_ids"],
        )
    try:
        finalized = await topology.command_plugin_installation(
            installation_id,
            data.expected_revision,
            "quiesce",
            evidence,
        )
    except ValueError:
        raise _conflict() from None
    await _audit(
        db,
        admin,
        request,
        "quiesced",
        finalized,
        {
            "process_exit_job_id": str(exit_proof.job_id),
            "host_boot_id": str(exit_proof.host_boot_id),
            "launch_generation": exit_proof.launch.launch_generation,
        }
        if exit_proof
        else None,
    )
    await db.commit()
    return PluginQuiesceResponse(
        **finalized.model_dump(),
        safe_to_stop=True,
        launch=None if is_uv_venv else launch,
        process_launch=launch if is_uv_venv else None,
    )


@router.post(
    "/installations/{installation_id}/retire", response_model=PluginInstallationResponse
)
async def retire(
    installation_id: UUID,
    data: PluginInstallationCommand,
    request: Request,
    db: AsyncSession = Depends(get_db),
    admin: IdentityActorFacts = Depends(require_plugin_deployer_auth),
):
    from app.services import learning_registry_usage

    installation = await _installation(db, installation_id, request)
    topology = InferenceTopologyData(db)
    if await topology.lock_plugin_registry(installation.registry_id) is None:
        raise HTTPException(
            status_code=404, detail={"error_code": "plugin_installation_not_found"}
        )
    usage = await learning_registry_usage.registry_usage(db, installation.registry_id)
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
        result = await topology.command_plugin_installation(
            installation_id, data.expected_revision, "retire"
        )
    except ValueError:
        raise _conflict() from None
    await _cleanup_singleton_pool_for_retired_plugin(topology, result.registry_id)
    await _audit(db, admin, request, "retired", result)
    await db.commit()
    return result


@router.post(
    "/installations/{installation_id}/cancel-prepared",
    response_model=PluginInstallationResponse,
)
async def cancel_prepared(
    installation_id: UUID,
    data: PluginInstallationCommand,
    request: Request,
    db: AsyncSession = Depends(get_db),
    admin: IdentityActorFacts = Depends(require_plugin_deployer_auth),
):
    from app.services import learning_registry_usage

    installation = await _installation(db, installation_id, request)
    topology = InferenceTopologyData(db)
    if await topology.lock_plugin_registry(installation.registry_id) is None:
        raise HTTPException(
            status_code=404, detail={"error_code": "plugin_installation_not_found"}
        )
    usage = await learning_registry_usage.registry_usage(db, installation.registry_id)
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
        result = await topology.command_plugin_installation(
            installation_id, data.expected_revision, "cancel_prepared"
        )
    except ValueError:
        raise _conflict() from None
    await _cleanup_singleton_pool_for_retired_plugin(topology, result.registry_id)
    await _audit(db, admin, request, "cancelled_prepared", result)
    await db.commit()
    return result


class DirectPluginCredentialsUpdate(PluginInstallationCommand):
    auth_token: str | None = Field(default=None, max_length=500, repr=False)


@router.put(
    "/installations/{installation_id}/credentials",
    response_model=PluginInstallationResponse,
)
async def update_direct_credentials(
    installation_id: UUID,
    data: DirectPluginCredentialsUpdate,
    request: Request,
    db: AsyncSession = Depends(get_db),
    admin: IdentityActorFacts = Depends(require_roles(UserRole.SUPER_ADMIN)),
):
    installation = await _installation(db, installation_id)
    if installation.installation.execution_mode != "direct":
        raise HTTPException(
            status_code=422,
            detail={
                "error_code": "plugin_not_direct",
                "message": "仅外部直连推理服务支持原地更新访问凭据。",
            },
        )
    topology = InferenceTopologyData(db)
    registry = await topology.registry_facts(installation.registry_id)
    if registry is None:
        raise HTTPException(
            status_code=404, detail={"error_code": "plugin_installation_not_found"}
        )
    effective_profile = get_inference_security_profile()
    trusted_networks = get_trusted_internal_networks()
    if effective_profile == "strict" and data.auth_token is None:
        raise HTTPException(
            status_code=422,
            detail={
                "error_code": "strict_mode_requires_auth",
                "message": "严格模式要求提供访问令牌，不允许清空凭据。",
            },
        )
    try:
        probe = await inspect_inference_address(
            raw_address=registry.url,
            auth_token=data.auth_token,
            expected_installation=installation,
            security_profile=effective_profile,
            trusted_internal_networks=trusted_networks,
        )
    except (InferenceHostDenied, InferenceAllowlistInvalid) as exc:
        raise HTTPException(
            status_code=422,
            detail={"error_code": "inference_host_denied", "message": str(exc)},
        ) from None
    if probe.get("status") != "ready":
        raise HTTPException(
            status_code=422,
            detail={
                "error_code": f"plugin_credentials_{probe.get('status') or 'invalid'}",
                "message": probe.get("message")
                or "新凭据探测未通过，未修改已保存配置。",
            },
        )
    try:
        result = await topology.update_direct_plugin_credentials(
            installation_id,
            expected_revision=data.expected_revision,
            auth_token=data.auth_token,
        )
    except ValueError:
        raise _conflict() from None
    await _audit(
        db,
        admin,
        request,
        "credentials_updated",
        result,
        {"auth_method": "token" if data.auth_token else "none"},
    )
    await db.commit()
    return result


@router.post(
    "/installations/{installation_id}/remove",
    status_code=202,
)
async def remove_plugin_installation(
    installation_id: UUID,
    request: Request,
    db: AsyncSession = Depends(get_db),
    admin: IdentityActorFacts = Depends(require_roles(UserRole.SUPER_ADMIN)),
):
    from app.services.plugin_removal import PluginRemovalJobOut, start_plugin_removal

    result: PluginRemovalJobOut = await start_plugin_removal(
        db, installation_id=installation_id, admin=admin, request=request
    )
    return result.model_dump(mode="json")


@router.get("/remove-jobs")
async def list_plugin_removal_jobs(
    installation_id: UUID | None = None,
    db: AsyncSession = Depends(get_db),
    _admin: IdentityActorFacts = Depends(require_roles(UserRole.SUPER_ADMIN)),
):
    from app.services.plugin_removal import PluginRemovalJobOut, reconcile_removal_job

    topology = InferenceTopologyData(db)
    jobs = await topology.list_plugin_removal_jobs(installation_id)
    out = []
    for item in jobs:
        reconciled = await reconcile_removal_job(db, item)
        out.append(
            PluginRemovalJobOut.model_validate(reconciled).model_dump(mode="json")
        )
    return {"items": out}


@router.get("/remove-jobs/{job_id}")
async def get_plugin_removal_job(
    job_id: UUID,
    db: AsyncSession = Depends(get_db),
    _admin: IdentityActorFacts = Depends(require_roles(UserRole.SUPER_ADMIN)),
):
    from app.services.plugin_removal import PluginRemovalJobOut, reconcile_removal_job

    topology = InferenceTopologyData(db)
    job = await topology.get_plugin_removal_job(job_id)
    if job is None:
        raise HTTPException(
            status_code=404, detail={"error_code": "plugin_removal_job_not_found"}
        )
    reconciled = await reconcile_removal_job(db, job)
    return PluginRemovalJobOut.model_validate(reconciled).model_dump(mode="json")


@router.post("/remove-jobs/{job_id}/recheck")
async def recheck_plugin_removal_job(
    job_id: UUID,
    db: AsyncSession = Depends(get_db),
    _admin: IdentityActorFacts = Depends(require_roles(UserRole.SUPER_ADMIN)),
):
    from app.services.plugin_removal import recheck_plugin_removal

    result = await recheck_plugin_removal(db, job_id=job_id)
    return result.model_dump(mode="json")
