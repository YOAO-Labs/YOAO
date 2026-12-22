"""Super-admin installation commands for external inference plugins."""

from __future__ import annotations

from collections.abc import Mapping
from typing import Any
from uuid import UUID, uuid4, uuid5

from fastapi import APIRouter, Depends, HTTPException, Request
from pydantic import ValidationError
from sqlalchemy.ext.asyncio import AsyncSession

from yoao_inference.gpu.contracts import GPUArbiterDispatchError
from yoao_inference.host_guard import (
    InferenceAllowlistInvalid,
    InferenceHostDenied,
    normalize_inference_address,
    resolve_pinned_inference_ips,
)
from yoao_inference_contract.gpu import (
    GPUInstallationControlRequest,
    GPUInstallationOfflineTerminateRequest,
)
from yoao_inference_contract.backend_control import BackendRequestOnlyEndpoint
from yoao_inference_contract.backend_control_client import BackendControlUnavailable
from yoao_inference_contract.routing import RoutingEpochView, RoutingUnavailable
from yoao_inference_contract.plugin import (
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
)
from yoao_inference_contract.plugin_assets import (
    PluginAssetApprovalState,
    PluginAssetApprovalUpdate,
    PluginWeightRequest,
)
from app.db.enums import UserRole
from app.deps import (
    PLUGIN_DEPLOYER_ROLE,
    get_db,
    get_plugin_deployer_auth_context,
    require_plugin_deployer_auth,
    require_roles,
)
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
    get_effective_inference_security_profile,
    get_inference_plugin_allowlists,
)
from app.services.plugin_installation_observation import (
    PluginLocalGPUCollision,
    PluginObservationRejected,
    is_host_denied_error,
    observe_direct_plugin_endpoint,
    observe_direct_plugin_registration,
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
    db: AsyncSession, installation_id: UUID
) -> PluginInstallationResponse:
    result = await InferenceTopologyData(db).get_plugin_installation(installation_id)
    if result is None:
        raise HTTPException(
            status_code=404, detail={"error_code": "plugin_installation_not_found"}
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
) -> None:
    pool = await topology.pool_for_registry(registry_id)
    if pool is None:
        return
    members = await topology.pool_members(pool.id)
    member = next((m for m in members if m.registry_id == registry_id), None)
    if member is not None and member.traffic_state != "active":
        await topology.resume_member(pool.id, registry_id)
    if pool.legacy_instance_id != registry_id or pool.enabled:
        return
    if pool.capability_fingerprint is None:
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


async def _cleanup_committed_direct_prepared(
    db: AsyncSession,
    topology: InferenceTopologyData,
    admin: IdentityActorFacts,
    request: Request,
    installation_id: UUID,
    expected_revision: int,
) -> None:
    await db.rollback()
    try:
        cancelled = await topology.command_plugin_installation(
            installation_id, expected_revision, "cancel_prepared"
        )
        await _cleanup_singleton_pool_for_retired_plugin(
            topology, cancelled.registry_id
        )
        await _audit(db, admin, request, "cancelled_prepared", cancelled)
        await db.commit()
    except Exception:
        await db.rollback()


@router.post("/direct", response_model=PluginInstallationResponse)
async def register_direct(
    data: RegisterDirectPluginRequest,
    request: Request,
    db: AsyncSession = Depends(get_db),
    admin: IdentityActorFacts = Depends(require_roles(UserRole.SUPER_ADMIN)),
):
    if (
        data.approved_managed_evaluation
        and not data.approved_managed_model_compatibility
    ):
        raise HTTPException(
            status_code=422,
            detail={
                "error_code": "plugin_evaluation_requires_compatibility",
                "message": "Approved managed evaluation requires at least one approved managed model compatibility entry.",
            },
        )
    effective_profile = get_effective_inference_security_profile()
    private_allowlist, loopback_allowlist = await get_inference_plugin_allowlists(db)
    try:
        normalized_url = normalize_inference_address(data.url)
        resolve_pinned_inference_ips(
            normalized_url,
            private_host_allowlist=private_allowlist,
            loopback_host_allowlist=loopback_allowlist,
            enforce_private_and_loopback=(effective_profile == "strict"),
        )
    except (InferenceHostDenied, InferenceAllowlistInvalid) as exc:
        raise HTTPException(
            status_code=422,
            detail={
                "error_code": "plugin_installation_host_denied",
                "message": str(exc),
            },
        ) from None
    data = data.model_copy(update={"url": normalized_url})
    try:
        BackendRequestOnlyEndpoint(
            url=data.url, auth_method="token", auth_token=data.auth_token
        )
    except (ValueError, ValidationError):
        raise HTTPException(
            status_code=422,
            detail={"error_code": "plugin_installation_invalid_endpoint"},
        ) from None
    installation_id = data.installation_id or uuid4()
    topology = InferenceTopologyData(db)
    try:
        async with db.begin_nested():
            try:
                reserved = await topology.prepare_direct_plugin_installation(
                    installation_id, data
                )
            except ValueError:
                raise _conflict() from None
            evidence = await observe_direct_plugin_registration(db, reserved, data)
    except PluginLocalGPUCollision as exc:
        raise HTTPException(
            status_code=409,
            detail={
                "error_code": "plugin_direct_gpu_local_collision",
                "message": str(exc),
            },
        ) from None
    except PluginObservationRejected as exc:
        raise HTTPException(
            status_code=409,
            detail={
                "error_code": "plugin_endpoint_mismatch",
                "message": str(exc),
            },
        ) from None
    except HTTPException:
        raise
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
    await _audit(db, admin, request, "prepared", reserved)
    await db.commit()
    routing_id = _operation_id(
        installation_id, "direct", evidence["boot_id"], "bind-routing"
    )
    try:
        await _reconcile_routing(reserved.registry_id, routing_id)
    except HTTPException:
        await _cleanup_committed_direct_prepared(
            db,
            topology,
            admin,
            request,
            installation_id,
            reserved.installation.revision,
        )
        raise
    auth_ctx = get_plugin_deployer_auth_context(request)
    if auth_ctx.auth_kind == "node_token" and auth_ctx.node_id is not None:
        evidence["owner_node_id"] = str(auth_ctx.node_id)
    if data.recovery_mode:
        evidence["require_desired_running"] = True
        if data.expected_intent_revision is not None:
            evidence["expected_intent_revision"] = data.expected_intent_revision

    try:
        result = await topology.command_plugin_installation(
            installation_id, reserved.installation.revision, "activate", evidence
        )
    except ValueError:
        await _cleanup_committed_direct_prepared(
            db,
            topology,
            admin,
            request,
            installation_id,
            reserved.installation.revision,
        )
        raise _conflict() from None
    await _enable_singleton_pool_for_active_plugin(db, topology, result.registry_id)
    await _audit(db, admin, request, "direct_registered", result)
    await db.commit()
    return result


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
    try:
        result = await InferenceTopologyData(db).prepare_plugin_installation(data)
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
    installation = await _installation(db, installation_id)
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
    """Re-probe, reconcile routing, and activate a disabled direct inference plugin."""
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
    await db.commit()
    routing_id = _operation_id(
        installation_id, "direct", observed["boot_id"], "bind-routing"
    )
    try:
        await topology.authorize_plugin_routing_replacement(
            installation_id,
            expected_revision,
            routing_id,
            endpoint=observed["endpoint"],
            container_id="direct",
            boot_id=observed["boot_id"],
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
    await _reconcile_routing(target.registry_id, routing_id)
    evidence = {
        "endpoint": observed["endpoint"],
        "boot_id": observed["boot_id"],
        "control_epoch": None,
        "terminal_drain_supported": observed["terminal_drain_supported"],
    }
    try:
        result = await topology.command_plugin_installation(
            installation_id, expected_revision, "activate", evidence
        )
    except ValueError:
        raise _conflict() from None
    await _enable_singleton_pool_for_active_plugin(db, topology, result.registry_id)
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
    existing = await _installation(db, installation_id)
    if existing.installation.execution_mode == "direct":
        if (
            data.receipt is not None
            or data.process_receipt is not None
            or data.qualification is not None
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

    is_uv_venv = existing.installation.execution_mode == "uv_venv"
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
    if data.recovery_mode:
        if existing.installation.desired_state != "running":
            raise _conflict()
        if (
            data.expected_intent_revision is not None
            and existing.installation.intent_revision != data.expected_intent_revision
        ):
            raise _conflict()
    receipt_dict = active_receipt.model_dump(mode="json")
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
            db, reserved, active_receipt, data.qualification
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

    auth_ctx = get_plugin_deployer_auth_context(request)
    if auth_ctx.auth_kind == "node_token" and auth_ctx.node_id is not None:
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
    if data.recovery_mode:
        await _restore_pool_snapshot_after_recovery(
            topology, result.registry_id, recovery_pool_snapshot
        )
    else:
        await _enable_singleton_pool_for_active_plugin(db, topology, result.registry_id)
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
    await _installation(db, installation_id)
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
        try:
            from app.services.plugin_deploy_operations import (
                PluginDeployJobStore,
                plugin_deploy_operations_directory,
            )

            store = PluginDeployJobStore(plugin_deploy_operations_directory())
            if store.directory.exists():
                store.cancel_queued_recovery_for_installation(str(installation_id))
        except Exception:
            pass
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
    installation = await _installation(db, installation_id)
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
        if isinstance(prior, dict) and prior.get("revision") == data.expected_revision:
            if {
                k: prior.get(k)
                for k in launch.model_fields
                if k in launch.model_dump(mode="json")
            } == launch.model_dump(mode="json"):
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
            **launch.model_dump(mode="json"),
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
            evidence.update(
                control_epoch=reply.control_epoch,
                generation=reply.generation,
                operation_id=str(reply.operation_id),
                pool_ids=list(reply.pool_ids),
            )
        else:
            evidence.update(control_epoch=None, generation=None)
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
        activation = lifecycle.get("activation")
        active_boot_id = (
            activation.get("boot_id")
            if isinstance(activation, dict)
            and isinstance(activation.get("boot_id"), str)
            else None
        )
        active_drain_required = bool(
            isinstance(activation, dict)
            and activation.get("terminal_drain_supported") is True
        )
        observed = None
        try:
            observed = await observe_direct_plugin_endpoint(
                db, installation, for_drain=True
            )
        except PluginObservationRejected:
            if active_drain_required:
                raise HTTPException(
                    status_code=409,
                    detail={
                        "error_code": "plugin_endpoint_mismatch",
                        "message": "Authenticated endpoint facts do not match the installation.",
                    },
                ) from None
            observed = None
        except (InferenceHostDenied, RuntimeError) as exc:
            if active_drain_required:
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
            observed = None
        await db.commit()
        if active_drain_required and (
            observed is None or observed.get("terminal_drain_supported") is not True
        ):
            raise HTTPException(
                status_code=409,
                detail={
                    "error_code": "plugin_terminal_drain_required",
                    "message": "Direct plugin requires live terminal drain proof before quiescence.",
                },
            )
        pool_ids = sorted(installation.installation.manifest.pools)
        if observed is not None and observed.get("terminal_drain_supported") is True:
            boot_id = observed["boot_id"]
            operation_id = _operation_id(installation_id, "direct", boot_id, "quiesce")
            try:
                result = await backend_control_service(db).terminal_drain(
                    installation.registry_id,
                    boot_id=boot_id,
                    operation_id=operation_id,
                )
            except MLBackendQuiescenceError as error:
                raise HTTPException(
                    status_code=503 if error.unavailable else 409,
                    detail=error.as_detail(),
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
                or result["boot_id"] != boot_id
                or result["operation_id"] != str(operation_id)
                or result["control_epoch"] is not None
                or result["generation"] is not None
                or result["pool_ids"] != pool_ids
                or result["unloaded"] is not True
            ):
                raise HTTPException(
                    status_code=503, detail={"error_code": "plugin_control_invalid"}
                )
            evidence = {
                "endpoint": registry.url,
                "boot_id": boot_id,
                "control_epoch": None,
                "generation": None,
                "operation_id": str(operation_id),
                "pool_ids": result["pool_ids"],
                "terminal_drain_supported": True,
            }
        else:
            boot_id = active_boot_id or (
                observed["boot_id"] if observed is not None else "unobserved"
            )
            operation_id = _operation_id(installation_id, "direct", boot_id, "quiesce")
            evidence = {
                "endpoint": registry.url,
                "boot_id": boot_id,
                "control_epoch": None,
                "generation": None,
                "operation_id": str(operation_id),
                "pool_ids": pool_ids,
                "terminal_drain_supported": False,
            }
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
            if {k: prior.get(k) for k in launch.model_fields} != launch.model_dump(
                mode="json"
            ):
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

    installation = await _installation(db, installation_id)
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

    installation = await _installation(db, installation_id)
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
