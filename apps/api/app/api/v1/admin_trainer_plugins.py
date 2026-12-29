"""Super-admin REST endpoints for registered yoao-trainer/v1 trainer plugins and executor trials."""

from __future__ import annotations

from datetime import UTC, datetime, timedelta
import json
from pathlib import Path
from typing import Any, Literal
import uuid

from fastapi import APIRouter, Depends, HTTPException, Query, Request
from pydantic import BaseModel, ConfigDict, Field, StrictBool, StrictStr
from sqlalchemy.ext.asyncio import AsyncSession
from yoao.contracts.inference.plugin import validate_oci_digest_reference

from app.config import settings
from app.db.enums import UserRole
from app.deps import get_db, require_plugin_deployer_auth, require_roles
from app.schemas.trainer_plugin import (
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
    normalize_local_artifact_identity,
    resolve_verified_trainer_source_tier,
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
    plugin_id: StrictStr | None = Field(default=None, max_length=128)
    catalog_id: StrictStr | None = Field(default=None, max_length=128)
    target_resource_id: StrictStr | None = Field(default=None, max_length=200)
    artifact_digest: StrictStr | None = Field(default=None, max_length=64)
    auto_enable: StrictBool | None = None


class RetryTrainerPluginTrialRequest(BaseModel):
    model_config = ConfigDict(extra="forbid")

    target_resource_id: StrictStr | None = Field(default=None, max_length=200)
    artifact_digest: StrictStr | None = Field(default=None, max_length=64)
    auto_enable: StrictBool | None = None


class TrainerTrialJobOut(BaseModel):
    model_config = ConfigDict(extra="allow")

    id: uuid.UUID
    plugin_id: str | None = None
    execution_mode: TrainerExecutionMode
    artifact: str | None = None
    package_path: str | None = None
    artifact_identity: dict[str, Any] | None = None
    source_tier: TrainerSourceTier
    security_profile: Literal["default", "strict"]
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


async def _resolve_discovered_local_trainer(
    db: AsyncSession,
    *,
    plugin_id: str | None,
    target_resource_id: str | None = None,
    artifact_digest: str | None = None,
) -> tuple[dict[str, Any], str]:
    if not plugin_id:
        raise HTTPException(
            status_code=422,
            detail={
                "error_code": "trainer_local_plugin_id_required",
                "message": "本地训练器试训必须选择在线执行器发现的训练器插件，不能通过任意路径授权执行。",
            },
        )
    if db is None or not hasattr(db, "execute"):
        raise HTTPException(
            status_code=422,
            detail={
                "error_code": "trainer_local_plugin_not_discovered",
                "message": "当前没有在线训练执行器上报该本地训练器制品。",
            },
        )
    from app.services import training_run_data

    leases = await training_run_data.list_leases(db)
    timeout_s = max(
        10, int(getattr(settings, "training_heartbeat_timeout_seconds", 60))
    )
    cutoff = datetime.now(UTC) - timedelta(seconds=timeout_s)
    matches: list[tuple[dict[str, Any], str]] = []
    saw_stale = False
    cleaned_digest = (artifact_digest or "").strip().lower() or None

    for lease in leases:
        res_id = str(getattr(lease, "resource_id", "") or "")
        if target_resource_id and res_id != target_resource_id:
            continue
        seen = getattr(lease, "last_seen_at", None)
        is_online = bool(seen is not None and seen > cutoff)
        rt = getattr(lease, "runtime", None) or {}
        if not isinstance(rt, dict):
            continue
        discovered = rt.get("discovered_local_plugins")
        if not isinstance(discovered, list):
            continue
        node_id = str(rt.get("node_id") or "").strip() or None
        for entry in discovered:
            if not isinstance(entry, dict):
                continue
            if entry.get("plugin_id") != plugin_id:
                continue
            if not is_online:
                saw_stale = True
                continue
            try:
                normalized = normalize_local_artifact_identity(
                    entry,
                    expected_plugin_id=plugin_id,
                    fallback_node_id=node_id,
                    fallback_resource_id=res_id or None,
                )
            except ValueError:
                continue
            if cleaned_digest and normalized["package_digest"] != cleaned_digest:
                continue
            matches.append((normalized, res_id))

    if not matches:
        if saw_stale:
            raise HTTPException(
                status_code=422,
                detail={
                    "error_code": "trainer_executor_heartbeat_expired",
                    "message": f"发现本地训练器 {plugin_id!r} 的执行器心跳已过期，请等待节点恢复在线后重试。",
                },
            )
        raise HTTPException(
            status_code=422,
            detail={
                "error_code": "trainer_local_plugin_not_discovered",
                "message": f"当前没有在线训练执行器发现匹配的本地训练器 {plugin_id!r}（或目标槽位/制品摘要已变化）。",
            },
        )
    if len(matches) > 1 and not target_resource_id:
        distinct_nodes = {m[1] for m in matches}
        if len(distinct_nodes) > 1:
            raise HTTPException(
                status_code=422,
                detail={
                    "error_code": "trainer_target_resource_required",
                    "message": f"多个在线执行器均发现了本地训练器 {plugin_id!r}，请显式指定目标执行槽位（target_resource_id）。",
                },
            )
    return matches[0]


def _effective_security_profile() -> Literal["default", "strict"]:
    from app.services.plugin_egress_settings import (
        get_inference_security_profile,
    )

    return get_inference_security_profile()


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
    artifact_identity: dict[str, Any] | None = None
    plugin_id = (body.plugin_id or "").strip() or None
    target_resource_id = (body.target_resource_id or "").strip() or None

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
        resolved_identity, resolved_res_id = await _resolve_discovered_local_trainer(
            db,
            plugin_id=plugin_id,
            target_resource_id=target_resource_id,
            artifact_digest=body.artifact_digest,
        )
        artifact_identity = resolved_identity
        package_path = resolved_identity["package_dir"]
        if not target_resource_id and resolved_res_id:
            target_resource_id = resolved_res_id
        source_tier = resolve_verified_trainer_source_tier(
            execution_mode="local_process",
            plugin_id=plugin_id,
            catalog_id=body.catalog_id,
        )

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
                "artifact_identity": artifact_identity,
                "source_tier": source_tier,
                "security_profile": profile,
                "auto_enable": effective_auto_enable,
                "target_resource_id": target_resource_id,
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
            "artifact_digest": (
                artifact_identity.get("package_digest") if artifact_identity else None
            ),
            "target_resource_id": target_resource_id,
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
    target_resource_id = (body.target_resource_id or "").strip() or None
    artifact_identity: dict[str, Any] | None = None
    package_path: str | None = None
    artifact_changed = False
    if target.execution_mode == "local_process":
        if not target_resource_id and isinstance(target.approved_artifact, dict):
            raw_res = target.approved_artifact.get("resource_id")
            if isinstance(raw_res, str) and raw_res.strip():
                target_resource_id = raw_res.strip()
        resolved_identity, resolved_res_id = await _resolve_discovered_local_trainer(
            db,
            plugin_id=target.plugin_id,
            target_resource_id=target_resource_id,
            artifact_digest=body.artifact_digest,
        )
        artifact_identity = resolved_identity
        package_path = resolved_identity["package_dir"]
        if not target_resource_id and resolved_res_id:
            target_resource_id = resolved_res_id

        prev_artifact = (
            target.approved_artifact
            if isinstance(target.approved_artifact, dict)
            else {}
        )
        for digest_key in (
            "package_digest",
            "manifest_sha256",
            "entrypoint_sha256",
            "lockfile_sha256",
        ):
            if resolved_identity.get(digest_key) != prev_artifact.get(digest_key):
                artifact_changed = True
                break

        pkg_manifest_path = Path(package_path) / "manifest.json"
        if pkg_manifest_path.is_file():
            try:
                loaded_manifest = json.loads(
                    pkg_manifest_path.read_text(encoding="utf-8")
                )
                if isinstance(loaded_manifest, dict):
                    loaded_manifest.pop("artifact", None)
                    clean_manifest = loaded_manifest
            except (OSError, ValueError):
                pass

        if artifact_changed and existing.status in {"enabled", "qualified"}:
            try:
                await store.transition_plugin(
                    {
                        "plugin_id": existing.plugin_id,
                        "expected_revision": existing.revision,
                        "target_status": "disabled",
                    }
                )
            except TrainerPluginStoreError:
                pass
    source_tier = resolve_verified_trainer_source_tier(
        execution_mode=target.execution_mode,
        plugin_id=target.plugin_id,
        artifact=target.artifact,
    )

    try:
        job = await store.enqueue_trial_job(
            {
                "plugin_id": target.plugin_id,
                "execution_mode": target.execution_mode,
                "artifact": target.artifact,
                "package_path": package_path,
                "artifact_identity": artifact_identity,
                "source_tier": source_tier,
                "security_profile": profile,
                "auto_enable": effective_auto_enable,
                "target_resource_id": target_resource_id,
                "manifest": clean_manifest,
                "capabilities_snapshot": None,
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
