from __future__ import annotations

import asyncio
import logging
from collections.abc import Mapping
from typing import Any, Literal
from uuid import NAMESPACE_URL, UUID, uuid5

from fastapi import HTTPException, Request
from pydantic import BaseModel
from sqlalchemy.ext.asyncio import AsyncSession

from app.services.audit import AuditService
from app.services.identity_contracts import IdentityActorFacts
from app.services.inference_topology_data import InferenceTopologyData
from app.services.learning_registry_usage import registry_usage
from app.services.plugin_deploy_operations import (
    PluginDeployJobStore,
    launch_identity_snapshot,
    plugin_deploy_operations_directory,
)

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
    db: AsyncSession,
    topology: InferenceTopologyData,
    installation_id: UUID,
    expected_revision: int,
    status: str,
) -> int:
    pool = await topology.pool_for_registry(installation_id)
    if pool is not None:
        members = await topology.pool_members(pool.id)
        member = next((m for m in members if m.registry_id == installation_id), None)
        if member is not None and member.traffic_state == "active":
            await topology.drain_member(pool.id, installation_id)
        if pool.legacy_instance_id == installation_id and pool.enabled:
            await topology.patch_pool(pool.id, {"enabled": False})
    next_rev = expected_revision
    if status == "active":
        disabled = await topology.command_plugin_installation(
            installation_id, expected_revision, "disable"
        )
        next_rev = disabled.installation.revision
    return next_rev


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
        rev = await _stop_dispatch_immediately(
            db, topology, installation_id, rev, inst.installation.status
        )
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
        registry = await topology.registry_facts(inst.registry_id)
        pool = await topology.pool_for_registry(inst.registry_id)
        pool_ids = [str(pool.id)] if pool is not None else [str(inst.registry_id)]
        lifecycle_raw = (
            registry.extra_params.get("plugin_lifecycle")
            if registry is not None and isinstance(registry.extra_params, Mapping)
            else None
        )
        active_raw = (
            lifecycle_raw.get("activation")
            if isinstance(lifecycle_raw, Mapping)
            and isinstance(lifecycle_raw.get("activation"), Mapping)
            else None
        )
        proof_raw = (
            lifecycle_raw.get("proof")
            if isinstance(lifecycle_raw, Mapping)
            and isinstance(lifecycle_raw.get("proof"), Mapping)
            else None
        )
        needs_quiesce = not (proof_raw is not None and proof_raw.get("revision") == rev)
        if needs_quiesce:
            boot_id = (
                str(active_raw.get("boot_id") or "").strip()
                if active_raw is not None
                else ""
            ) or "unobserved"
            endpoint = (
                str(active_raw.get("endpoint") or "").strip()
                if active_raw is not None
                else ""
            ) or (registry.url if registry is not None else "")
            operation_id = uuid5(
                NAMESPACE_URL,
                f"yoao-plugin-quiesce:{installation_id}:direct:{boot_id}",
            )
            quiesced = await topology.command_plugin_installation(
                installation_id,
                rev,
                "quiesce",
                {
                    "endpoint": endpoint,
                    "boot_id": boot_id,
                    "control_epoch": None,
                    "generation": None,
                    "operation_id": str(operation_id),
                    "pool_ids": pool_ids,
                    "terminal_drain_supported": False,
                },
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
    if job.get("removal_kind") != "uninstall" or not job.get("deploy_job_id"):
        return job
    store = PluginDeployJobStore(plugin_deploy_operations_directory())
    deploy_job = store.get_job(str(job["deploy_job_id"]))
    if deploy_job is None:
        return job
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
    evidence = await topology.get_plugin_installation_evidence(installation_id)
    lifecycle = evidence.get("plugin_lifecycle") if isinstance(evidence, dict) else None
    launch_id = launch_identity_snapshot(exec_mode, lifecycle)

    rev_after_stop = await _stop_dispatch_immediately(
        db,
        topology,
        installation_id,
        inst.installation.revision,
        inst.installation.status,
    )

    deploy_job_id: str | None = None
    initial_status = "draining"
    if removal_kind == "uninstall":
        store = PluginDeployJobStore(plugin_deploy_operations_directory())
        ssh_target = store.ssh_target_for_installation(str(installation_id))
        if ssh_target is not None:
            action = "manage_inference_ssh"
            payload: dict[str, Any] = {
                "installation_id": str(installation_id),
                "operation": "uninstall",
                "expected_revision": rev_after_stop,
                "ssh_host": ssh_target.get("ssh_host"),
                "ssh_port": ssh_target.get("ssh_port", 22),
                "ssh_username": ssh_target.get("ssh_username"),
                "expected_host_key_fingerprint": ssh_target.get(
                    "expected_host_key_fingerprint"
                ),
                "runtime_mode": ssh_target.get("runtime_mode", exec_mode),
                "host_port": ssh_target.get("host_port"),
            }
            if launch_id:
                payload["expected_launch_identity"] = launch_id
            deployment = str(ssh_target.get("deployment") or "local-host")
        else:
            action = "retire_inference_container"
            payload = {
                "installation_id": str(installation_id),
                "expected_revision": rev_after_stop,
                "execution_mode": exec_mode,
            }
            if launch_id:
                payload["expected_launch_identity"] = launch_id
            online = store.online_nodes()
            deployment = str(online[0]["deployment"]) if online else "local-host"
        deploy_job = store.enqueue_job(
            deployment=deployment,
            action=action,
            payload=payload,
            requested_by=str(admin.id),
        )
        deploy_job_id = str(deploy_job["id"])
        initial_status = "removing"

    job_row = await topology.enqueue_plugin_removal_job(
        {
            "installation_id": str(installation_id),
            "registry_id": str(inst.registry_id),
            "removal_kind": removal_kind,
            "execution_mode": exec_mode,
            "status": initial_status,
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
            "deploy_job_id": deploy_job_id,
            "deduplicated": bool(job_row.get("deduplicated")),
        },
    )
    await db.commit()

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
