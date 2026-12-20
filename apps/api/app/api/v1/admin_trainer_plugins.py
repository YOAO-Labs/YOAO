"""Super-admin REST endpoints for registered yoao-trainer/v1 trainer plugins and executor trials."""

from __future__ import annotations

from datetime import datetime
from typing import Any, Literal
import uuid

from fastapi import APIRouter, Depends, HTTPException, Query, Request
from pydantic import BaseModel, ConfigDict, Field, StrictBool, StrictStr
from sqlalchemy.ext.asyncio import AsyncSession
from yoao_inference_contract.plugin import validate_oci_digest_reference

from app.db.enums import UserRole
from app.deps import get_db, require_plugin_deployer_auth, require_roles
from app.schemas.trainer_plugin import (
    QualifyTrainerPluginRequest,
    RegisterTrainerPluginRequest,
    TrainerExecutionMode,
    TrainerPluginRecord,
    TrainerPluginStatus,
    TrainerSourceTier,
    TransitionTrainerPluginRequest,
)
from app.services.audit import AuditService
from app.services.identity_contracts import IdentityActorFacts
from app.services.trainer_plugins import (
    count_inflight_runs_for_trainer,
    ensure_trainer_can_enable,
    ensure_trainer_can_retire,
    resolve_verified_trainer_source_tier,
    validate_qualification_report,
    validate_registration_payload,
)
from app.services.trainer_plugins_data import (
    TrainerPluginsPostgresData,
    TrainerPluginStoreError,
)

router = APIRouter()


class StartTrainerTrialRequest(BaseModel):
    model_config = ConfigDict(extra="forbid")

    execution_mode: TrainerExecutionMode = "container"
    image: StrictStr | None = Field(default=None, max_length=512)
    package_path: StrictStr | None = Field(default=None, max_length=512)
    plugin_id: StrictStr | None = Field(default=None, max_length=128)
    catalog_id: StrictStr | None = Field(default=None, max_length=128)
    target_resource_id: StrictStr | None = Field(default=None, max_length=200)
    auto_enable: StrictBool | None = None


class RetryTrainerPluginTrialRequest(BaseModel):
    model_config = ConfigDict(extra="forbid")

    target_resource_id: StrictStr | None = Field(default=None, max_length=200)
    auto_enable: StrictBool | None = None


class TrainerTrialJobOut(BaseModel):
    model_config = ConfigDict(extra="allow")

    id: uuid.UUID
    plugin_id: str | None = None
    execution_mode: TrainerExecutionMode
    artifact: str | None = None
    package_path: str | None = None
    source_tier: TrainerSourceTier
    security_profile: Literal["lan", "strict"]
    auto_enable: bool
    target_resource_id: str | None = None
    status: Literal["queued", "running", "succeeded", "failed", "cancelled"]
    phase: str
    cancel_requested: bool = False
    resource_id: str | None = None
    executor_id: str | None = None
    exit_code: int | None = None
    logs: list[str] = Field(default_factory=list)
    trial_evidence: dict[str, Any] | None = None
    qualification_report_sha256: str | None = None
    result_plugin: TrainerPluginRecord | None = None
    error_code: str | None = None
    error_message: str | None = None
    trial_published: Literal[False] = False
    heartbeat_at: datetime | None = None
    started_at: datetime | None = None
    completed_at: datetime | None = None
    created_at: datetime
    updated_at: datetime


async def _count_inflight_runs_for_trainer(
    db: AsyncSession, *, plugin_id: str | None, framework_id: str | None
) -> int:
    return await count_inflight_runs_for_trainer(
        db, plugin_id=plugin_id, framework_id=framework_id
    )


async def _is_local_plugin_allowlisted_on_executors(
    db: AsyncSession, plugin_id: str | None
) -> bool:
    if not plugin_id or db is None or not hasattr(db, "execute"):
        return False
    try:
        from app.services import training_run_data

        leases = await training_run_data.list_leases(db)
    except Exception:
        return False
    for lease in leases:
        allowed = (lease.runtime or {}).get("allowed_local_plugins")
        if isinstance(allowed, list) and plugin_id in allowed:
            return True
    return False


def _effective_security_profile() -> Literal["lan", "strict"]:
    from app.services.plugin_egress_settings import (
        get_effective_inference_security_profile,
    )

    return "strict" if get_effective_inference_security_profile() == "strict" else "lan"


@router.get(
    "/admin/trainer-plugins",
    response_model=list[TrainerPluginRecord],
)
async def list_trainer_plugins(
    include_retired: bool = Query(default=False),
    status: TrainerPluginStatus | None = Query(default=None),
    _admin: IdentityActorFacts = Depends(require_roles(UserRole.SUPER_ADMIN)),
    db: AsyncSession = Depends(get_db),
) -> list[TrainerPluginRecord]:
    try:
        return await TrainerPluginsPostgresData(db).list_plugins(
            include_retired=include_retired, status=status
        )
    except TrainerPluginStoreError as exc:
        raise HTTPException(status_code=exc.status_code, detail=exc.reason) from None


@router.get(
    "/admin/trainer-plugins/trials",
    response_model=list[TrainerTrialJobOut],
)
async def list_trainer_trial_jobs(
    plugin_id: str | None = Query(default=None, max_length=128),
    limit: int = Query(default=20, ge=1, le=100),
    _admin: IdentityActorFacts = Depends(require_roles(UserRole.SUPER_ADMIN)),
    db: AsyncSession = Depends(get_db),
) -> list[TrainerTrialJobOut]:
    rows = await TrainerPluginsPostgresData(db).list_trial_jobs(
        plugin_id=plugin_id, limit=limit
    )
    return [TrainerTrialJobOut.model_validate(row) for row in rows]


@router.post(
    "/admin/trainer-plugins/trials",
    response_model=TrainerTrialJobOut,
    status_code=202,
)
async def start_trainer_trial_onboarding(
    body: StartTrainerTrialRequest,
    request: Request,
    admin: IdentityActorFacts = Depends(require_plugin_deployer_auth),
    db: AsyncSession = Depends(get_db),
) -> TrainerTrialJobOut:
    artifact: str | None = None
    package_path: str | None = None
    plugin_id = (body.plugin_id or "").strip() or None

    if body.execution_mode == "container":
        raw_image = (body.image or "").strip()
        if not raw_image:
            raise HTTPException(
                status_code=422, detail="容器模式试训必须提供训练器镜像地址"
            )
        if "@sha256:" not in raw_image:
            from app.services.plugin_egress_settings import get_allowed_image_hosts
            from app.services.plugin_image_resolver import (
                ImageResolveError,
                resolve_oci_image_reference,
            )

            try:
                resolved = await resolve_oci_image_reference(
                    raw_image,
                    allowed_image_hosts=get_allowed_image_hosts(),
                )
                raw_image = str(resolved["resolved_image"])
                if not plugin_id and isinstance(resolved.get("plugin_id"), str):
                    plugin_id = resolved["plugin_id"]
            except ImageResolveError as exc:
                raise HTTPException(status_code=422, detail=str(exc)) from None
        try:
            validate_oci_digest_reference(raw_image)
        except ValueError as exc:
            raise HTTPException(
                status_code=422,
                detail=f"容器试训镜像必须锁定 @sha256 摘要：{exc}",
            ) from None
        artifact = raw_image
        source_tier = resolve_verified_trainer_source_tier(
            execution_mode="container",
            plugin_id=plugin_id,
            catalog_id=body.catalog_id,
            artifact=artifact,
        )
    else:
        raw_pkg = (body.package_path or "").strip()
        if not plugin_id:
            raise HTTPException(
                status_code=422,
                detail={
                    "error_code": "trainer_local_plugin_id_required",
                    "message": "本地可信训练器试训必须指定已在训练执行器白名单（TRAINING_LOCAL_PLUGINS_FILE）中登记的 plugin_id，不能仅凭任意 Web 路径触发执行。",
                },
            )
        if raw_pkg:
            if not raw_pkg.startswith("/") or ".." in raw_pkg.split("/"):
                raise HTTPException(
                    status_code=422,
                    detail="本地可信包路径必须为不含 .. 的节点绝对路径",
                )
            package_path = raw_pkg
        local_allowlisted = await _is_local_plugin_allowlisted_on_executors(
            db, plugin_id
        )
        if not local_allowlisted:
            raise HTTPException(
                status_code=422,
                detail={
                    "error_code": "trainer_local_plugin_not_allowlisted",
                    "message": (
                        f"当前没有在线训练执行器在受控白名单（TRAINING_LOCAL_PLUGINS_FILE / local-plugins.json）中声明可信本地训练器 {plugin_id!r}，"
                        "试训任务将无法被任何节点认领；请先在训练节点配置受控权限（0600/0644）的 local-plugins.json 并重启执行器后再试。"
                    ),
                },
            )
        source_tier = "official"

    profile = _effective_security_profile()
    effective_auto_enable = (
        False
        if profile == "strict"
        else (True if body.auto_enable is None else bool(body.auto_enable))
    )

    try:
        job = await TrainerPluginsPostgresData(db).enqueue_trial_job(
            {
                "plugin_id": plugin_id,
                "execution_mode": body.execution_mode,
                "artifact": artifact,
                "package_path": package_path,
                "source_tier": source_tier,
                "security_profile": profile,
                "auto_enable": effective_auto_enable,
                "target_resource_id": body.target_resource_id,
                "requested_by_id": (
                    str(admin.id) if getattr(admin, "id", None) else None
                ),
            }
        )
    except TrainerPluginStoreError as exc:
        raise HTTPException(status_code=exc.status_code, detail=exc.reason) from None

    await AuditService.log(
        db,
        actor=admin,
        action="trainer_plugin.trial_enqueue",
        target_type="trainer_plugin_trial",
        target_id=str(job["id"]),
        request=request,
        status_code=202,
        detail={
            "plugin_id": plugin_id,
            "execution_mode": body.execution_mode,
            "artifact": artifact,
            "source_tier": source_tier,
            "security_profile": profile,
            "auto_enable": effective_auto_enable,
        },
    )
    await db.commit()
    return TrainerTrialJobOut.model_validate(job)


@router.get(
    "/admin/trainer-plugins/trials/{trial_id}",
    response_model=TrainerTrialJobOut,
)
async def get_trainer_trial_job(
    trial_id: uuid.UUID,
    _admin: IdentityActorFacts = Depends(require_plugin_deployer_auth),
    db: AsyncSession = Depends(get_db),
) -> TrainerTrialJobOut:
    job = await TrainerPluginsPostgresData(db).get_trial_job(trial_id)
    if job is None:
        raise HTTPException(status_code=404, detail="trainer trial job not found")
    return TrainerTrialJobOut.model_validate(job)


@router.post(
    "/admin/trainer-plugins/trials/{trial_id}/cancel",
    response_model=TrainerTrialJobOut,
)
async def cancel_trainer_trial_job(
    trial_id: uuid.UUID,
    request: Request,
    admin: IdentityActorFacts = Depends(require_roles(UserRole.SUPER_ADMIN)),
    db: AsyncSession = Depends(get_db),
) -> TrainerTrialJobOut:
    try:
        job = await TrainerPluginsPostgresData(db).cancel_trial_job(trial_id)
    except TrainerPluginStoreError as exc:
        raise HTTPException(status_code=exc.status_code, detail=exc.reason) from None
    await AuditService.log(
        db,
        actor=admin,
        action="trainer_plugin.trial_cancel",
        target_type="trainer_plugin_trial",
        target_id=str(trial_id),
        request=request,
        status_code=200,
        detail={"status": job.get("status")},
    )
    await db.commit()
    return TrainerTrialJobOut.model_validate(job)


@router.get(
    "/admin/trainer-plugins/{plugin_id}",
    response_model=TrainerPluginRecord,
)
async def get_trainer_plugin(
    plugin_id: str,
    _admin: IdentityActorFacts = Depends(require_roles(UserRole.SUPER_ADMIN)),
    db: AsyncSession = Depends(get_db),
) -> TrainerPluginRecord:
    record = await TrainerPluginsPostgresData(db).get_plugin(plugin_id)
    if record is None:
        raise HTTPException(status_code=404, detail="trainer plugin not found")
    return record


@router.post(
    "/admin/trainer-plugins/{plugin_id}/trials",
    response_model=TrainerTrialJobOut,
    status_code=202,
)
async def retry_trainer_plugin_trial(
    plugin_id: str,
    body: RetryTrainerPluginTrialRequest,
    request: Request,
    admin: IdentityActorFacts = Depends(require_roles(UserRole.SUPER_ADMIN)),
    db: AsyncSession = Depends(get_db),
) -> TrainerTrialJobOut:
    store = TrainerPluginsPostgresData(db)
    existing = await store.get_plugin(plugin_id)
    if existing is None:
        raise HTTPException(status_code=404, detail="trainer plugin not found")
    if existing.status == "retired":
        raise HTTPException(
            status_code=409,
            detail={
                "error_code": "plugin_instance_retired",
                "message": "已退役的训练器插件不可发起试训。",
            },
        )
    candidate = None
    if existing.status == "enabled" and hasattr(store, "get_plugin_candidate"):
        candidate = await store.get_plugin_candidate(plugin_id)
    target = candidate if candidate is not None else existing

    clean_manifest = dict(target.manifest)
    clean_manifest.pop("artifact", None)
    profile = _effective_security_profile()
    effective_auto_enable = (
        False
        if profile == "strict"
        else (False if body.auto_enable is False else bool(body.auto_enable or False))
    )
    local_allowlisted = False
    if target.execution_mode == "local_process":
        local_allowlisted = await _is_local_plugin_allowlisted_on_executors(
            db, target.plugin_id
        )
        if not local_allowlisted:
            raise HTTPException(
                status_code=422,
                detail={
                    "error_code": "trainer_local_plugin_not_allowlisted",
                    "message": (
                        f"当前没有在线训练执行器在白名单中声明本地训练器 {target.plugin_id!r}，"
                        "拒绝将不可认领的本地试训任务写入队列。"
                    ),
                },
            )
    source_tier = resolve_verified_trainer_source_tier(
        execution_mode=target.execution_mode,
        plugin_id=target.plugin_id,
        artifact=target.artifact,
        local_allowlisted=local_allowlisted,
    )

    try:
        job = await store.enqueue_trial_job(
            {
                "plugin_id": target.plugin_id,
                "execution_mode": target.execution_mode,
                "artifact": target.artifact,
                "source_tier": source_tier,
                "security_profile": profile,
                "auto_enable": effective_auto_enable,
                "target_resource_id": body.target_resource_id,
                "manifest": clean_manifest,
                "capabilities_snapshot": target.capabilities_snapshot,
                "requested_by_id": (
                    str(admin.id) if getattr(admin, "id", None) else None
                ),
            }
        )
    except TrainerPluginStoreError as exc:
        raise HTTPException(status_code=exc.status_code, detail=exc.reason) from None

    await AuditService.log(
        db,
        actor=admin,
        action="trainer_plugin.trial_retry",
        target_type="trainer_plugin",
        target_id=target.plugin_id,
        request=request,
        status_code=202,
        detail={
            "trial_id": str(job["id"]),
            "version": target.version,
            "execution_mode": target.execution_mode,
            "security_profile": profile,
        },
    )
    await db.commit()
    return TrainerTrialJobOut.model_validate(job)


@router.post(
    "/admin/trainer-plugins",
    response_model=TrainerPluginRecord,
    status_code=201,
)
async def register_trainer_plugin(
    body: RegisterTrainerPluginRequest,
    request: Request,
    admin: IdentityActorFacts = Depends(require_plugin_deployer_auth),
    db: AsyncSession = Depends(get_db),
) -> TrainerPluginRecord:
    raw_plugin_id = (
        body.manifest.get("plugin_id") if isinstance(body.manifest, dict) else None
    )
    local_ok = False
    if body.execution_mode == "local_process":
        local_ok = await _is_local_plugin_allowlisted_on_executors(
            db, raw_plugin_id if isinstance(raw_plugin_id, str) else None
        )
    try:
        payload = validate_registration_payload(
            body,
            enforce_catalog_source_tier=True,
            local_allowlisted=local_ok,
        )
    except ValueError as exc:
        raise HTTPException(status_code=422, detail=str(exc)) from None

    try:
        record = await TrainerPluginsPostgresData(db).register_plugin(payload)
    except TrainerPluginStoreError as exc:
        raise HTTPException(status_code=exc.status_code, detail=exc.reason) from None

    await AuditService.log(
        db,
        actor=admin,
        action="trainer_plugin.register",
        target_type="trainer_plugin",
        target_id=record.plugin_id,
        request=request,
        status_code=201,
        detail={
            "framework_id": record.framework_id,
            "version": record.version,
            "execution_mode": record.execution_mode,
            "source_tier": record.source_tier,
            "status": record.status,
            "capabilities_digest": record.capabilities_digest,
        },
    )
    await db.commit()
    return record


@router.post(
    "/admin/trainer-plugins/{plugin_id}/qualify",
    response_model=TrainerPluginRecord,
)
async def qualify_trainer_plugin(
    plugin_id: str,
    body: QualifyTrainerPluginRequest,
    request: Request,
    admin: IdentityActorFacts = Depends(require_plugin_deployer_auth),
    db: AsyncSession = Depends(get_db),
) -> TrainerPluginRecord:
    store = TrainerPluginsPostgresData(db)
    existing = await store.get_plugin(plugin_id)
    if existing is None:
        raise HTTPException(status_code=404, detail="trainer plugin not found")

    candidate = None
    if existing.status == "enabled" and hasattr(store, "get_plugin_candidate"):
        cand = await store.get_plugin_candidate(plugin_id)
        if isinstance(cand, TrainerPluginRecord):
            candidate = cand
    target = candidate if candidate is not None else existing

    try:
        validate_qualification_report(target, body)
    except ValueError as exc:
        raise HTTPException(status_code=422, detail=str(exc)) from None

    try:
        record = await store.qualify_plugin(
            {
                "plugin_id": plugin_id,
                "expected_revision": body.expected_revision,
                "qualification_report_sha256": body.qualification_report_sha256,
                "qualification_report": body.qualification_report,
            }
        )
    except TrainerPluginStoreError as exc:
        raise HTTPException(status_code=exc.status_code, detail=exc.reason) from None

    await AuditService.log(
        db,
        actor=admin,
        action="trainer_plugin.qualify",
        target_type="trainer_plugin",
        target_id=record.plugin_id,
        request=request,
        status_code=200,
        detail={
            "status": record.status,
            "revision": record.revision,
            "qualification_report_sha256": record.qualification_report_sha256,
        },
    )
    await db.commit()
    return record


async def _transition(
    *,
    db: AsyncSession,
    admin: IdentityActorFacts,
    request: Request,
    plugin_id: str,
    expected_revision: int,
    target_status: Literal["enabled", "disabled", "retired"],
    action: str,
    store: Any = None,
) -> TrainerPluginRecord:
    resolved_store = store or TrainerPluginsPostgresData(db)
    try:
        record = await resolved_store.transition_plugin(
            {
                "plugin_id": plugin_id,
                "expected_revision": expected_revision,
                "target_status": target_status,
            }
        )
    except TrainerPluginStoreError as exc:
        raise HTTPException(status_code=exc.status_code, detail=exc.reason) from None

    await AuditService.log(
        db,
        actor=admin,
        action=action,
        target_type="trainer_plugin",
        target_id=record.plugin_id,
        request=request,
        status_code=200,
        detail={"status": record.status, "revision": record.revision},
    )
    await db.commit()
    return record


@router.post(
    "/admin/trainer-plugins/{plugin_id}/enable",
    response_model=TrainerPluginRecord,
)
async def enable_trainer_plugin(
    plugin_id: str,
    body: TransitionTrainerPluginRequest,
    request: Request,
    admin: IdentityActorFacts = Depends(require_plugin_deployer_auth),
    db: AsyncSession = Depends(get_db),
) -> TrainerPluginRecord:
    store = TrainerPluginsPostgresData(db)
    existing = await store.get_plugin(plugin_id)
    candidate = None
    if (
        existing is not None
        and existing.status == "enabled"
        and hasattr(store, "get_plugin_candidate")
    ):
        cand = await store.get_plugin_candidate(plugin_id)
        if isinstance(cand, TrainerPluginRecord):
            candidate = cand
    await ensure_trainer_can_enable(
        db,
        existing,
        actor=admin,
        candidate=candidate,
        count_inflight_fn=_count_inflight_runs_for_trainer,
        store=store,
    )
    return await _transition(
        db=db,
        admin=admin,
        request=request,
        plugin_id=plugin_id,
        expected_revision=body.expected_revision,
        target_status="enabled",
        action="trainer_plugin.enable",
        store=store,
    )


@router.post(
    "/admin/trainer-plugins/{plugin_id}/disable",
    response_model=TrainerPluginRecord,
)
async def disable_trainer_plugin(
    plugin_id: str,
    body: TransitionTrainerPluginRequest,
    request: Request,
    admin: IdentityActorFacts = Depends(require_roles(UserRole.SUPER_ADMIN)),
    db: AsyncSession = Depends(get_db),
) -> TrainerPluginRecord:
    return await _transition(
        db=db,
        admin=admin,
        request=request,
        plugin_id=plugin_id,
        expected_revision=body.expected_revision,
        target_status="disabled",
        action="trainer_plugin.disable",
    )


@router.post(
    "/admin/trainer-plugins/{plugin_id}/retire",
    response_model=TrainerPluginRecord,
)
async def retire_trainer_plugin(
    plugin_id: str,
    body: TransitionTrainerPluginRequest,
    request: Request,
    admin: IdentityActorFacts = Depends(require_roles(UserRole.SUPER_ADMIN)),
    db: AsyncSession = Depends(get_db),
) -> TrainerPluginRecord:
    store = TrainerPluginsPostgresData(db)
    existing = await store.get_plugin(plugin_id)
    await ensure_trainer_can_retire(
        db,
        existing,
        count_inflight_fn=_count_inflight_runs_for_trainer,
    )
    return await _transition(
        db=db,
        admin=admin,
        request=request,
        plugin_id=plugin_id,
        expected_revision=body.expected_revision,
        target_status="retired",
        action="trainer_plugin.retire",
        store=store,
    )
