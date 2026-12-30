from __future__ import annotations

import asyncio
import logging
from typing import Any, Literal
from uuid import UUID, uuid5

from fastapi import HTTPException, Request
from pydantic import BaseModel
from sqlalchemy.ext.asyncio import AsyncSession
from yoao.contracts.inference.plugin import PluginInstallation

from app.services.audit import AuditService
from app.services.identity_contracts import IdentityActorFacts
from app.services.inference_topology_data import InferenceTopologyData
from app.services.learning_registry_usage import registry_usage
from app.services.plugin_deploy_operations import (
    DeployAction,
    DeployerConflict,
    DeployerTargetChanged,
    DeployerUnavailable,
    DeployerValidationError,
    PluginDeployJobStore,
    launch_identity_snapshot,
    plugin_deploy_operations_directory,
)
from app.services.remote_compute_nodes import get_remote_compute_node

logger = logging.getLogger(__name__)

_ACTIVE_REMOVAL_STATUSES = {"queued", "draining", "removing", "uncertain"}
_background_tasks: set[asyncio.Task[Any]] = set()


class PluginRemovalJobOut(BaseModel):
    id: UUID
    installation_id: UUID
    registry_id: UUID
    removal_kind: Literal["uninstall", "disconnect"]
    execution_mode: Literal["container", "uv_venv", "direct"]
    status: Literal[
        "queued", "draining", "removing", "succeeded", "failed", "uncertain"
    ]
    deploy_job_id: str | None = None
    expected_revision: int
    launch_identity: dict[str, Any] | None = None
    requested_by_id: UUID | None = None
    error_code: str | None = None
    error_message: str | None = None
    dispatch_stopped_at: str | None = None
    created_at: str | None = None
    updated_at: str | None = None
    completed_at: str | None = None
    deduplicated: bool = False


async def _stop_dispatch_immediately(
    topology: InferenceTopologyData, installation: PluginInstallation
) -> int:
    installation_id = installation.installation_id
    pool = await topology.pool_for_registry(installation_id)
    if pool is not None:
        members = await topology.pool_members(pool.id)
        member = next((m for m in members if m.registry_id == installation_id), None)
        if member is not None and member.traffic_state == "active":
            await topology.drain_member(pool.id, installation_id)
        if pool.legacy_instance_id == installation_id and pool.enabled:
            await topology.patch_pool(pool.id, {"enabled": False})
    if installation.status == "active":
        disabled = await topology.command_plugin_installation(
            installation_id,
            installation.revision,
            "disable",
            {"desired_state": "stopped"},
        )
        return disabled.installation.revision
    await topology.set_plugin_run_intent(installation, "stopped")
    return installation.revision


async def _cleanup_singleton_pool(
    topology: InferenceTopologyData, registry_id: UUID
) -> None:
    pool = await topology.pool_for_registry(registry_id)
    if pool is None:
        return
    members = await topology.pool_members(pool.id)
    is_singleton = pool.legacy_instance_id == registry_id and len(members) <= 1
    await topology.remove_member(pool.id, registry_id, None)
    if is_singleton:
        await topology.delete_empty_pool(pool.id)


def direct_quiescence_evidence(
    installation: PluginInstallation, endpoint: str, boot_id: str
) -> dict[str, Any]:
    operation_id = uuid5(
        installation.installation_id, f"plugin:quiesce:direct:{boot_id}"
    )
    return {
        "endpoint": endpoint,
        "boot_id": boot_id,
        "control_epoch": None,
        "generation": None,
        "operation_id": str(operation_id),
        "pool_ids": sorted(installation.manifest.pools),
        "terminal_drain_supported": False,
    }


async def _attempt_direct_retire_once(
    db: AsyncSession,
    job_id: UUID,
    installation_id: UUID,
) -> dict[str, Any]:
    topology = InferenceTopologyData(db)
    inst = await topology.get_plugin_installation(installation_id)
    if inst is None or inst.installation.status == "retired":
        updated = await topology.update_plugin_removal_job(
            {
                "id": str(job_id),
                "status": "succeeded",
                "error_code": None,
                "error_message": None,
            }
        )
        await db.commit()
        return updated or {}

    if inst.installation.status == "prepared":
        cancelled = await topology.command_plugin_installation(
            installation_id, inst.installation.revision, "cancel_prepared"
        )
        await _cleanup_singleton_pool(topology, cancelled.registry_id)
        updated = await topology.update_plugin_removal_job(
            {
                "id": str(job_id),
                "status": "succeeded",
                "error_code": None,
                "error_message": None,
            }
        )
        await db.commit()
        return updated or {}

    rev = inst.installation.revision
    if inst.installation.status == "active":
        rev = await _stop_dispatch_immediately(topology, inst.installation)
        await db.commit()

    try:
        await topology.check_plugin_tracker_retirement(installation_id, rev)
    except Exception as exc:
        await db.rollback()
        return {
            "pending": True,
            "error_code": "in_flight_work_active",
            "error_message": str(exc),
        }

    usage = await registry_usage(db, inst.registry_id)
    if usage.active_releases or usage.frozen_executions:
        await db.rollback()
        updated = await topology.update_plugin_removal_job(
            {
                "id": str(job_id),
                "status": "failed",
                "error_code": "plugin_dependencies_blocking",
                "error_message": "仍有训练发布或冻结任务依赖此服务，已停止新派发但未强制清理。",
            }
        )
        await db.commit()
        return updated or {}

    try:
        lifecycle = await topology.get_plugin_installation_evidence(installation_id)
        if lifecycle is None:
            raise ValueError("Direct plugin lifecycle missing")
        active_raw = lifecycle.get("activation")
        proof_raw = lifecycle.get("proof")
        needs_quiesce = not (proof_raw is not None and proof_raw.get("revision") == rev)
        if needs_quiesce:
            if not active_raw or not active_raw.get("boot_id"):
                raise ValueError("Direct plugin activation evidence missing")
            quiesced = await topology.command_plugin_installation(
                installation_id,
                rev,
                "quiesce",
                direct_quiescence_evidence(
                    inst.installation, active_raw["endpoint"], active_raw["boot_id"]
                ),
            )
            rev = quiesced.installation.revision
        retired = await topology.command_plugin_installation(
            installation_id, rev, "retire"
        )
        await _cleanup_singleton_pool(topology, retired.registry_id)
        updated = await topology.update_plugin_removal_job(
            {
                "id": str(job_id),
                "status": "succeeded",
                "error_code": None,
                "error_message": None,
            }
        )
        await db.commit()
        return updated or {}
    except Exception as exc:
        await db.rollback()
        return {
            "pending": True,
            "error_code": "retire_waiting_in_flight",
            "error_message": str(exc),
        }


async def _run_direct_disconnect_background(
    job_id: UUID,
    installation_id: UUID,
    *,
    max_wait_seconds: float = 15.0,
    poll_interval_seconds: float = 0.5,
) -> None:
    from app.db.base import AsyncSessionLocal

    deadline = asyncio.get_running_loop().time() + max_wait_seconds
    last_err: tuple[str | None, str | None] = (None, None)
    while True:
        try:
            async with AsyncSessionLocal() as session:
                res = await _attempt_direct_retire_once(
                    session, job_id, installation_id
                )
                if not res.get("pending"):
                    return
                last_err = (res.get("error_code"), res.get("error_message"))
        except Exception as exc:
            logger.warning(
                "direct plugin disconnect worker iteration failed", exc_info=True
            )
            last_err = ("disconnect_check_error", str(exc))
        if asyncio.get_running_loop().time() >= deadline:
            try:
                async with AsyncSessionLocal() as session:
                    await InferenceTopologyData(session).update_plugin_removal_job(
                        {
                            "id": str(job_id),
                            "status": "uncertain",
                            "error_code": last_err[0] or "disconnect_drain_timeout",
                            "error_message": last_err[1]
                            or "等待在途任务排空超时，新派发已停止；可点击继续核对完成清理。",
                        }
                    )
                    await session.commit()
            except Exception:
                logger.warning("failed to mark disconnect job uncertain", exc_info=True)
            return
        await asyncio.sleep(poll_interval_seconds)


def _schedule_background_disconnect(job_id: UUID, installation_id: UUID) -> None:
    task = asyncio.create_task(
        _run_direct_disconnect_background(job_id, installation_id)
    )
    _background_tasks.add(task)
    task.add_done_callback(_background_tasks.discard)


async def reconcile_removal_job(
    db: AsyncSession,
    job: dict[str, Any],
) -> dict[str, Any]:
    if job.get("status") not in _ACTIVE_REMOVAL_STATUSES:
        return job
    if job.get("removal_kind") == "disconnect":
        if job.get("status") in {"queued", "draining"}:
            res = await _attempt_direct_retire_once(
                db, UUID(str(job["id"])), UUID(str(job["installation_id"]))
            )
            if not res.get("pending") and res:
                return res
        return job
    if job.get("removal_kind") != "uninstall" or not job.get("deploy_job_id"):
        return job
    store = PluginDeployJobStore(plugin_deploy_operations_directory())
    deploy_job_id = str(job["deploy_job_id"])
    try:
        deploy_job = store.read(f"{deploy_job_id}.json")
    except FileNotFoundError:
        if job["status"] == "uncertain":
            return job
        updated = await InferenceTopologyData(db).update_plugin_removal_job(
            {
                "id": str(job["id"]),
                "status": "uncertain",
                "error_code": "removal_requires_inspection",
                "error_message": "未找到卸载作业，请核对部署节点上的实例状态。",
            }
        )
        await db.commit()
        return updated or job
    if deploy_job["status"] == "queued" and not deploy_job["submitted"]:
        deploy_job = store.publish(deploy_job_id)
    dj_status = str(deploy_job.get("status") or "")
    requires_inspection = bool(deploy_job.get("requires_inspection"))
    next_status: str | None = None
    err_code: str | None = None
    err_msg: str | None = None
    if dj_status == "succeeded" and not requires_inspection:
        next_status = "succeeded"
    elif requires_inspection or dj_status == "interrupted":
        next_status = "uncertain"
        err_code = str(deploy_job.get("error_code") or "removal_requires_inspection")
        err_msg = str(
            deploy_job.get("error")
            or "后台移除结果待核实，可点击继续核对确认进程与资源释放状态。"
        )
    elif dj_status == "failed":
        next_status = "failed"
        err_code = str(deploy_job.get("error_code") or "removal_failed")
        err_msg = str(deploy_job.get("error") or "卸载作业执行失败。")
    elif dj_status in {"queued", "running"} and job.get("status") != "removing":
        next_status = "removing"
    if next_status and next_status != job.get("status"):
        updated = await InferenceTopologyData(db).update_plugin_removal_job(
            {
                "id": str(job["id"]),
                "status": next_status,
                "error_code": err_code,
                "error_message": err_msg,
            }
        )
        await db.commit()
        if updated is not None:
            return updated
    return job


async def _reserve_uninstall(
    store: PluginDeployJobStore,
    db: AsyncSession,
    installation: PluginInstallation,
    expected_revision: int,
    launch_identity: dict[str, Any],
    admin: IdentityActorFacts,
) -> str:
    installation_id = str(installation.installation_id)
    node = store.node_for_installation(
        installation_id, owner_node_id=installation.owner_node_id
    )
    if node is None:
        raise HTTPException(
            status_code=503, detail={"error_code": "plugin_deployer_owner_offline"}
        )
    ssh_target = next(
        (t for t in node["ssh_targets"] if t["installation_id"] == installation_id),
        None,
    )
    payload: dict[str, Any] = {
        "installation_id": installation_id,
        "expected_revision": expected_revision,
        "expected_launch_identity": launch_identity,
    }
    action: DeployAction = "retire_inference_container"
    if ssh_target is not None:
        remote_id = ssh_target["remote_node_id"]
        remote = (
            await get_remote_compute_node(db, UUID(remote_id)) if remote_id else None
        )
        if remote is None or remote["status"] != "paired":
            raise HTTPException(
                status_code=409, detail={"error_code": "remote_node_not_paired"}
            )
        action = "manage_inference_ssh"
        payload.update(
            operation="uninstall",
            remote_node_id=remote_id,
            ssh_host=remote["ssh_host"],
            ssh_port=remote["ssh_port"],
            ssh_username=remote["ssh_username"],
            expected_host_key_fingerprint=remote["host_key_fingerprint"],
            runtime_mode=installation.execution_mode,
            host_port=ssh_target["host_port"],
        )
    try:
        reserved = store.reserve(
            action=action,
            payload=payload,
            requested_by_id=str(admin.id),
            requested_by_role=admin.role,
            expected_deployment=node["deployment"],
            expected_runner_id=node["runner_id"],
            expected_node_id=installation.owner_node_id,
        )
    except DeployerConflict as exc:
        raise HTTPException(
            status_code=409,
            detail={"error_code": "plugin_deploy_conflict", "job_id": exc.job_id},
        ) from None
    except (DeployerTargetChanged, DeployerValidationError) as exc:
        raise HTTPException(
            status_code=409,
            detail={
                "error_code": "plugin_deployer_target_changed",
                "message": str(exc),
            },
        ) from None
    except (DeployerUnavailable, OSError):
        raise HTTPException(
            status_code=503, detail={"error_code": "plugin_deployer_unavailable"}
        ) from None
    return reserved["id"]


async def start_plugin_removal(
    db: AsyncSession,
    *,
    installation_id: UUID,
    admin: IdentityActorFacts,
    request: Request,
    schedule_background: bool = True,
) -> PluginRemovalJobOut:
    topology = InferenceTopologyData(db)
    inst = await topology.get_plugin_installation(installation_id)
    if inst is None:
        raise HTTPException(
            status_code=404, detail={"error_code": "plugin_installation_not_found"}
        )

    existing_jobs = await topology.list_plugin_removal_jobs(installation_id)
    active_existing = next(
        (j for j in existing_jobs if j.get("status") in _ACTIVE_REMOVAL_STATUSES),
        None,
    )
    if active_existing is not None:
        reconciled = await reconcile_removal_job(db, active_existing)
        reconciled["deduplicated"] = True
        return PluginRemovalJobOut.model_validate(reconciled)

    if inst.installation.status == "retired":
        raise HTTPException(
            status_code=409,
            detail={
                "error_code": "plugin_already_retired",
                "message": "该插件实例已移除。",
            },
        )

    usage = await registry_usage(db, inst.registry_id)
    if usage.active_releases or usage.frozen_executions:
        raise HTTPException(
            status_code=409,
            detail={
                "error_code": "plugin_dependencies_blocking",
                "message": "仍有训练模型发布或冻结任务引用此推理服务，请先解除引用后再移除。",
            },
        )

    exec_mode = inst.installation.execution_mode
    removal_kind: Literal["uninstall", "disconnect"] = (
        "disconnect" if exec_mode == "direct" else "uninstall"
    )
    lifecycle = await topology.get_plugin_installation_evidence(installation_id)
    launch_id = launch_identity_snapshot(exec_mode, lifecycle)
    rev_after_stop = inst.installation.revision
    if not (exec_mode == "direct" and inst.installation.status == "prepared"):
        try:
            rev_after_stop = await _stop_dispatch_immediately(
                topology, inst.installation
            )
        except ValueError:
            raise HTTPException(
                status_code=409, detail={"error_code": "plugin_installation_conflict"}
            ) from None

    deploy_job_id = None
    if removal_kind == "uninstall":
        store = PluginDeployJobStore(plugin_deploy_operations_directory())
        deploy_job_id = await _reserve_uninstall(
            store, db, inst.installation, rev_after_stop, launch_id, admin
        )

    try:
        job_row = await topology.enqueue_plugin_removal_job(
            {
                "installation_id": str(installation_id),
                "registry_id": str(inst.registry_id),
                "removal_kind": removal_kind,
                "execution_mode": exec_mode,
                "status": "removing" if deploy_job_id else "draining",
                "deploy_job_id": deploy_job_id,
                "expected_revision": rev_after_stop,
                "launch_identity": launch_id,
                "requested_by_id": str(admin.id),
            }
        )
        await AuditService.log(
            db,
            actor=admin,
            action=f"ml_plugin_installation.{removal_kind}_requested",
            target_type="ml_backend",
            target_id=str(inst.registry_id),
            request=request,
            status_code=202,
            detail={
                "installation_id": str(installation_id),
                "removal_job_id": str(job_row["id"]),
                "removal_kind": removal_kind,
                "deploy_job_id": job_row["deploy_job_id"],
                "deduplicated": bool(job_row.get("deduplicated")),
            },
        )
        await db.commit()
    except BaseException:
        if deploy_job_id is not None:
            store.abort_reservation(deploy_job_id)
        raise

    if deploy_job_id is not None:
        if job_row.get("deduplicated"):
            store.abort_reservation(deploy_job_id)
        else:
            store.publish(deploy_job_id)

    if (
        removal_kind == "disconnect"
        and not job_row.get("deduplicated")
        and schedule_background
    ):
        _schedule_background_disconnect(UUID(str(job_row["id"])), installation_id)

    return PluginRemovalJobOut.model_validate(job_row)


async def recheck_plugin_removal(
    db: AsyncSession,
    *,
    job_id: UUID,
) -> PluginRemovalJobOut:
    topology = InferenceTopologyData(db)
    job = await topology.get_plugin_removal_job(job_id)
    if job is None:
        raise HTTPException(
            status_code=404, detail={"error_code": "plugin_removal_job_not_found"}
        )
    if job.get("removal_kind") == "uninstall":
        reconciled = await reconcile_removal_job(db, job)
        return PluginRemovalJobOut.model_validate(reconciled)

    if job.get("status") in {"draining", "uncertain", "queued"}:
        res = await _attempt_direct_retire_once(
            db, job_id, UUID(str(job["installation_id"]))
        )
        if res.get("pending"):
            updated = await topology.update_plugin_removal_job(
                {
                    "id": str(job_id),
                    "status": "uncertain",
                    "error_code": res.get("error_code"),
                    "error_message": res.get("error_message"),
                }
            )
            await db.commit()
            return PluginRemovalJobOut.model_validate(updated or job)
        return PluginRemovalJobOut.model_validate(res)
    return PluginRemovalJobOut.model_validate(job)
