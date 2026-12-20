"""Project training and the separately authenticated executor protocol."""

import asyncio
import secrets
import uuid
from copy import deepcopy
from typing import Any, Literal
from urllib.parse import quote

from fastapi import APIRouter, Depends, Header, HTTPException, Query, Request, Response
from pydantic import BaseModel, ConfigDict, Field, StrictBool, StrictInt, StrictStr
from sqlalchemy import func, or_, select
from sqlalchemy.ext.asyncio import AsyncSession

from app.config import settings
from app.core.cursor import (
    decode_created_uuid_cursor,
    encode_created_cursor,
    keyset_after,
    should_include_total,
    slice_cursor_page,
)
from app.db.models.project import Project
from app.services import learning_models_data as models
from app.services import training_run_data as data
from app.deps import (
    get_current_user,
    get_current_user_id,
    get_db,
    get_training_authority,
    require_project_owner,
    require_roles,
    require_scopes,
)
from app.db.enums import UserRole
from app.schemas.training_run import (
    ExecutorClaim,
    ExecutorClaimResponse,
    ExecutorFence,
    ExecutorFinish,
    ExecutorHeartbeat,
    ExecutorHeartbeatResponse,
    ExecutorRecovery,
    ExecutorRecoveryResponse,
    ExecutorUpload,
    ExecutorUploadResponse,
    FrameworkId,
    TrainingAttemptOut,
    TrainingLeaseForceReleaseRequest,
    TrainingLeaseForceReleaseResponse,
    TrainingRunCreate,
    TrainingRunOut,
    TrainingRunDetail,
    TrainingEvaluationOut,
    TrainingRegisteredModel,
)
from app.schemas.training_hub import TrainingParameterSchema
from app.schemas.training_initialization import TrainingInitializationEligibility
from app.application import training_control
from app.services.project_write_guard import lock_project_manager
from app.services import trained_models
from app.services import training_runs as service
from app.services import training_recipes as recipes
from app.services import training_observability as observations
from app.services import training_initialization as initialization
from app.services import training_adapters as adapters
from app.services import storage_access
from app.services.training_list_filters import (
    ISODate,
    created_date_bounds,
    literal_search_pattern,
    run_task_expression,
)
from app.services.training_dataset_bridge import TrainingDatasetError, content_digest
from app.services.training_authority_contract import TrainingAuthorityPort
from app.services.identity_contracts import IdentityActorFacts

router = APIRouter(
    prefix="/projects/{project_id}/training-runs",
    dependencies=[Depends(require_scopes("annotations:read", "datasets:read"))],
)


async def executor_auth(x_training_executor_token: str = Header(default="")):
    from app.services.training_node_registry import (
        ScopedExecutorIdentity,
        TrainingNodeRegistry,
        is_scoped_executor_token,
    )

    if not settings.training_enabled:
        raise HTTPException(status_code=403, detail="执行器认证失败")
    if is_scoped_executor_token(x_training_executor_token):
        scoped = TrainingNodeRegistry().verify_scoped_token(
            x_training_executor_token, expected_purpose="training"
        )
        if scoped is None:
            raise HTTPException(
                status_code=403, detail="训练槽位受限凭据无效、已撤权或用途不符"
            )
        return scoped
    expected = settings.training_executor_token
    if len(expected) < 32 or not secrets.compare_digest(
        expected, x_training_executor_token
    ):
        raise HTTPException(status_code=403, detail="执行器认证失败")
    return ScopedExecutorIdentity(
        node_id=None,
        slot_id=None,
        purpose="training",
        resource_id=None,
        scoped=False,
    )


async def preview_executor_auth(x_training_executor_token: str = Header(default="")):
    from app.services.training_node_registry import (
        ScopedExecutorIdentity,
        TrainingNodeRegistry,
        is_scoped_executor_token,
    )

    if not settings.training_enabled:
        raise HTTPException(status_code=403, detail="预览执行器认证失败")
    if is_scoped_executor_token(x_training_executor_token):
        scoped = TrainingNodeRegistry().verify_scoped_token(
            x_training_executor_token, expected_purpose="preview"
        )
        if scoped is None:
            raise HTTPException(
                status_code=403, detail="预览槽位受限凭据无效、已撤权或用途不符"
            )
        return scoped
    expected = settings.training_executor_token
    if len(expected) < 32 or not secrets.compare_digest(
        expected, x_training_executor_token
    ):
        raise HTTPException(status_code=403, detail="预览执行器认证失败")
    return ScopedExecutorIdentity(
        node_id=None,
        slot_id=None,
        purpose="preview",
        resource_id=None,
        scoped=False,
    )


async def channel_executor_auth(x_training_executor_token: str = Header(default="")):
    from app.services.training_node_registry import (
        ScopedExecutorIdentity,
        TrainingNodeRegistry,
        is_scoped_executor_token,
    )

    if not settings.training_enabled:
        raise HTTPException(status_code=403, detail="执行器通道认证失败")
    if is_scoped_executor_token(x_training_executor_token):
        registry = TrainingNodeRegistry()
        for purpose in ("training", "preview"):
            scoped = registry.verify_scoped_token(
                x_training_executor_token, expected_purpose=purpose
            )
            if scoped is not None:
                return scoped
        raise HTTPException(
            status_code=403, detail="训练或预览槽位受限凭据无效或已撤权"
        )
    expected = settings.training_executor_token
    if len(expected) < 32 or not secrets.compare_digest(
        expected, x_training_executor_token
    ):
        raise HTTPException(status_code=403, detail="执行器通道认证失败")
    return ScopedExecutorIdentity(
        node_id=None,
        slot_id=None,
        purpose="training",
        resource_id=None,
        scoped=False,
    )


async def _assert_attempt_slot_ownership(
    db: AsyncSession, attempt_id: uuid.UUID, identity: Any
) -> None:
    if not getattr(identity, "scoped", False):
        return
    if getattr(identity, "purpose", None) != "training":
        raise HTTPException(
            status_code=403, detail="非训练用途凭据禁止操作训练执行尝试"
        )
    attempt = await data.get_attempt(db, attempt_id)
    if attempt is None:
        raise HTTPException(status_code=404, detail="执行尝试不存在")
    if not attempt.resource_id or not identity.allows_resource(attempt.resource_id):
        raise HTTPException(
            status_code=403,
            detail="执行器令牌仅限绑定槽位使用，禁止跨槽或跨节点操作尝试",
        )


async def _assert_trial_slot_ownership(
    db: AsyncSession, trial_id: uuid.UUID, identity: Any
) -> None:
    from app.services.trainer_plugins_data import TrainerPluginsPostgresData

    if not getattr(identity, "scoped", False):
        return
    if getattr(identity, "purpose", None) != "training":
        raise HTTPException(
            status_code=403, detail="非训练用途凭据禁止操作训练器试训任务"
        )
    trial = await TrainerPluginsPostgresData(db).get_trial_job(trial_id)
    if trial is None:
        raise HTTPException(status_code=404, detail="试训任务不存在")
    res_id = trial.get("resource_id")
    if (
        not isinstance(res_id, str)
        or not res_id
        or not identity.allows_resource(res_id)
    ):
        raise HTTPException(
            status_code=403,
            detail="执行器令牌仅限绑定槽位使用，禁止跨槽或跨节点操作试训任务",
        )


class ExecutorTrialHeartbeat(ExecutorFence):
    phase: str = Field(default="training", min_length=1, max_length=64)
    logs: list[str] = Field(default_factory=list, max_length=500)
    log_start_seq: int | None = Field(default=None, ge=0)


class ExecutorTrialFinish(ExecutorFence):
    status: Literal["succeeded", "failed", "cancelled"]
    exit_code: int = Field(default=0, ge=-255, le=255)
    process_exited: Literal[True]
    manifest: dict[str, Any] | None = None
    capabilities_snapshot: dict[str, Any] | None = None
    image_id: str | None = Field(default=None, max_length=255)
    trial_evidence: dict[str, Any] | None = None
    error_code: str | None = Field(default=None, max_length=128)
    error_message: str | None = Field(default=None, max_length=1000)
    logs: list[str] = Field(default_factory=list, max_length=500)
    log_start_seq: int | None = Field(default=None, ge=0)


executor_router = APIRouter(prefix="/internal/training")


@router.get("/catalog")
async def catalog(
    project: Project = Depends(require_project_owner),
    db: AsyncSession = Depends(get_db),
) -> dict:
    return await service.build_catalog_response(db, include_policy_digests=True)


@router.get(
    "/initialization-sources/{model_id}",
    response_model=TrainingInitializationEligibility,
)
async def initialization_source(
    model_id: uuid.UUID,
    framework: FrameworkId,
    base_model: str = Query(min_length=1, max_length=128),
    dataset_id: uuid.UUID | None = None,
    project: Project = Depends(require_project_owner),
    db: AsyncSession = Depends(get_db),
):
    await adapters.ensure_known_framework(db, framework, require_enabled_plugin=True)
    return await initialization.eligibility(
        db, project.id, model_id, framework, base_model, dataset_id
    )


@router.post(":preflight", dependencies=[Depends(require_scopes("datasets:write"))])
async def preflight(
    body: TrainingRunCreate,
    project: Project = Depends(require_project_owner),
    db: AsyncSession = Depends(get_db),
) -> dict:
    config = await service.frozen_config(db, project.id, body)
    origin = await recipes.origin_snapshot(db, project.id, body.origin, config)
    return {"config": config, "config_digest": content_digest(config), "origin": origin}


@router.get("/parameter-schema", response_model=TrainingParameterSchema)
async def parameter_schema(
    framework: FrameworkId,
    base_model: str = Query(min_length=1, max_length=128),
    project: Project = Depends(require_project_owner),
    db: AsyncSession = Depends(get_db),
):
    await adapters.ensure_known_framework(db, framework, require_enabled_plugin=True)
    return await adapters.plugin_parameter_schema(db, framework, base_model)


@router.post(
    "",
    response_model=TrainingRunOut,
    status_code=202,
    dependencies=[Depends(require_scopes("datasets:write"))],
)
async def create_run(
    body: TrainingRunCreate,
    request: Request,
    project: Project = Depends(require_project_owner),
    user: IdentityActorFacts = Depends(get_current_user),
    db: AsyncSession = Depends(get_db),
):
    run, created = await service.admit(
        db,
        project.id,
        user,
        body,
        api_key_id=getattr(request.state, "api_key_id", None),
    )
    if created:
        await db.commit()
    return run


@router.get("")
async def list_runs(
    project: Project = Depends(require_project_owner),
    db: AsyncSession = Depends(get_db),
    limit: int = Query(20, ge=1, le=100),
    cursor: str | None = Query(None, max_length=1000),
    include_total: bool | None = Query(None),
    q: str = Query("", max_length=120),
    status: str | None = Query(
        None,
        pattern="^(queued|preparing|training|evaluating|uploading|cancelling|lost|succeeded|failed|cancelled)$",
    ),
    task: Literal["detect", "segment"] | None = None,
    framework: FrameworkId | None = None,
    created_from: ISODate | None = Query(
        None, description="创建日期下界，UTC 日期（含）"
    ),
    created_to: ISODate | None = Query(
        None, description="创建日期上界，UTC 日期（含整天）"
    ),
) -> dict:
    after_cursor = decode_created_uuid_cursor(cursor) if cursor is not None else None
    start, end = created_date_bounds(created_from, created_to)
    fields = data.run_summary_row.c
    predicates = [fields.project_id == project.id]
    pattern = literal_search_pattern(q)
    if pattern is not None:
        predicates.append(
            or_(
                fields.name.ilike(pattern, escape="\\"),
                fields.config["base_model"]["id"]
                .as_string()
                .ilike(pattern, escape="\\"),
            )
        )
    if status is not None:
        predicates.append(fields.status == status)
    if task is not None:
        predicates.append(run_task_expression(fields.config) == task)
    if framework is not None:
        await adapters.ensure_known_framework(db, framework)
        predicates.append(fields.config["framework"].as_string() == framework)
    if start is not None:
        predicates.append(fields.created_at >= start)
    if end is not None:
        predicates.append(fields.created_at <= end)
    await service.observe_all_lost(db)
    total = (
        await db.scalar(
            select(func.count()).select_from(data.run_summary_row).where(*predicates)
        )
        if should_include_total(cursor, include_total)
        else None
    )
    page_predicates = list(predicates)
    if after_cursor is not None:
        after_created_at, after_id = after_cursor
        page_predicates.append(
            keyset_after(
                [(fields.created_at, after_created_at, "desc", False)],
                fields.id,
                after_id,
                tie_direction="desc",
            )
        )
    items = (
        (
            await db.execute(
                select(data.run_summary_row)
                .where(*page_predicates)
                .order_by(fields.created_at.desc(), fields.id.desc())
                .limit(limit + 1)
            )
        )
        .mappings()
        .all()
    )
    page = slice_cursor_page(
        items,
        limit,
        lambda item: encode_created_cursor(item["created_at"], item["id"]),
    )
    return {
        "total": total,
        "next_cursor": page.next_cursor,
        "has_more": page.has_more,
        "items": [
            TrainingRunOut.model_validate(item).model_dump(mode="json")
            for item in page.items
        ],
    }


@router.post(
    "/{run_id}/storage-pin",
    response_model=TrainingRunOut,
    dependencies=[Depends(require_scopes("datasets:write"))],
)
async def pin_legacy_run_storage(
    run_id: uuid.UUID,
    request: Request,
    project: Project = Depends(require_project_owner),
    user: IdentityActorFacts = Depends(get_current_user),
    db: AsyncSession = Depends(get_db),
):
    from app.services.training_run_storage_adoption import pin

    return await pin(
        db, run_id, user, project, getattr(request.state, "api_key_id", None)
    )


@router.get("/{run_id}", response_model=TrainingRunDetail)
async def get_run(
    run_id: uuid.UUID,
    project: Project = Depends(require_project_owner),
    db: AsyncSession = Depends(get_db),
) -> dict:
    run = await service.load_run(db, project.id, run_id)
    attempts = await data.list_attempts(db, run.id, newest_first=True)
    registered_models = await models.run_candidates(db, project.id, run.id)
    return {
        "run": TrainingRunOut.model_validate(run).model_dump(mode="json"),
        "registration_eligibility": trained_models.registration_eligibility(run.config),
        "registered_models": [
            TrainingRegisteredModel.model_validate(model).model_dump(mode="json")
            for model in registered_models
        ],
        "attempts": [
            TrainingAttemptOut.model_validate(attempt).model_dump(mode="json")
            for attempt in attempts
        ],
    }


@router.get("/{run_id}/events")
async def get_events(
    run_id: uuid.UUID,
    attempt_id: uuid.UUID | None = None,
    after: int = Query(0, ge=0),
    latest: bool = False,
    project: Project = Depends(require_project_owner),
    db: AsyncSession = Depends(get_db),
) -> dict:
    run = await service.load_run(db, project.id, run_id)
    attempt = await data.get_attempt(db, attempt_id or run.current_attempt_id)
    if attempt is None or attempt.run_id != run.id:
        raise HTTPException(status_code=404, detail="执行尝试不存在")
    events = await data.event_page(db, attempt.id, after, latest=latest)
    return {
        "attempt_id": str(attempt.id),
        "items": [
            {"sequence": e.sequence, "kind": e.kind, **e.payload} for e in events
        ],
    }


@router.get(
    "/{run_id}/attempts/{attempt_id}/evaluation", response_model=TrainingEvaluationOut
)
async def get_evaluation(
    run_id: uuid.UUID,
    attempt_id: uuid.UUID,
    cursor: str | None = Query(None, max_length=1000),
    limit: int = Query(50, ge=1, le=100),
    include_total: bool | None = Query(None),
    project: Project = Depends(require_project_owner),
    user: IdentityActorFacts = Depends(get_current_user),
    db: AsyncSession = Depends(get_db),
):
    from app.services.training_evaluations import read_evaluation

    await lock_project_manager(db, user.id, project.id)
    run = await data.get_run(db, project.id, run_id, lock="share")
    attempt = await data.get_attempt(db, attempt_id)
    if run is None or attempt is None or attempt.run_id != run.id:
        raise HTTPException(status_code=404, detail="实验或执行尝试不存在")
    result = await read_evaluation(
        run,
        attempt,
        limit,
        db=db,
        cursor=cursor,
        include_total=include_total,
    )
    await db.commit()
    return result


@router.post(
    "/{run_id}/cancel",
    response_model=TrainingRunOut,
    dependencies=[Depends(require_scopes("datasets:write"))],
)
async def cancel_run(
    run_id: uuid.UUID,
    project: Project = Depends(require_project_owner),
    user: IdentityActorFacts = Depends(get_current_user),
    db: AsyncSession = Depends(get_db),
):
    run = await service.cancel(db, project.id, run_id, user)
    await db.commit()
    return run


@router.post(
    "/{run_id}/resume",
    response_model=TrainingRunOut,
    status_code=202,
    dependencies=[Depends(require_scopes("datasets:write"))],
)
async def resume_run(
    run_id: uuid.UUID,
    project: Project = Depends(require_project_owner),
    actor_id: uuid.UUID = Depends(get_current_user_id),
    db: AsyncSession = Depends(get_db),
    training_authority: TrainingAuthorityPort = Depends(get_training_authority),
):
    run = await training_control.resume_run(
        db, project.id, run_id, actor_id, training_authority=training_authority
    )
    await db.commit()
    return run


def _log_download_http_error(exc):
    failure = HTTPException(
        status_code=exc.status_code,
        detail={"code": exc.code, "message": str(exc)},
    )
    if getattr(exc, "storage_operation_unsettled", False):
        storage_access.mark_unsettled(failure)
    return failure


async def _download_artifact_context(db, project, user, run_id, attempt_id, name):
    await lock_project_manager(db, user.id, project.id)
    run = await data.get_run(db, project.id, run_id, lock="share")
    if run is None:
        raise HTTPException(status_code=404, detail="训练实验不存在")
    attempt = await data.get_attempt(db, attempt_id, lock="share")
    artifact = (
        (attempt.artifacts or {}).get(name)
        if attempt and attempt.run_id == run.id
        else None
    )
    if not artifact or attempt.status not in service.TERMINAL:
        raise HTTPException(status_code=404, detail="训练产物不存在或尚未校验完成")
    try:
        owner = service.attempt_storage_owner(run, attempt, artifact["key"])
    except TrainingDatasetError as exc:
        if artifact.get("role") == "log":
            raise _log_download_http_error(exc) from exc
        raise
    return run, attempt, deepcopy(artifact), owner


async def _read_log_download(db, project, user, run_id, attempt_id, name, context):
    run, attempt, artifact, owner = context
    if artifact["role"] != "log":
        raise HTTPException(status_code=404, detail="该产物不是训练日志")
    frozen = deepcopy((owner.ref, attempt.status, artifact))
    try:
        result = await service.storage_io.read(
            db,
            owner,
            "training_artifact_download",
            lambda transport: observations.read_redacted_log(
                run, attempt, name, artifact, transport=transport
            ),
            object_key=artifact["key"],
            sha256=artifact["sha256"],
            size_bytes=artifact["size_bytes"],
        )
    except TrainingDatasetError as exc:
        raise _log_download_http_error(exc) from exc
    _, latest_attempt, latest_artifact, latest_owner = await _download_artifact_context(
        db, project, user, run_id, attempt_id, name
    )
    if (latest_owner.ref, latest_attempt.status, latest_artifact) != frozen:
        raise HTTPException(status_code=409, detail="训练日志归属或校验信息已变化")
    return result


@router.get(
    "/{run_id}/attempts/{attempt_id}/artifacts/{name}/content",
    response_class=Response,
    responses={200: {"content": {"text/plain": {}}}},
)
async def download_log_content(
    run_id: uuid.UUID,
    attempt_id: uuid.UUID,
    name: str,
    project: Project = Depends(require_project_owner),
    user: IdentityActorFacts = Depends(get_current_user),
    db: AsyncSession = Depends(get_db),
) -> Response:
    context = await _download_artifact_context(
        db, project, user, run_id, attempt_id, name
    )
    result = await _read_log_download(
        db, project, user, run_id, attempt_id, name, context
    )
    return Response(
        content=result["content"],
        media_type="text/plain; charset=utf-8",
        headers={
            "Content-Disposition": f"attachment; filename*=UTF-8''{quote(name, safe='')}",
            "Cache-Control": "no-store",
            "X-Content-Type-Options": "nosniff",
        },
    )


@router.get("/{run_id}/attempts/{attempt_id}/artifacts/{name}/download")
async def download_artifact(
    run_id: uuid.UUID,
    attempt_id: uuid.UUID,
    name: str,
    project: Project = Depends(require_project_owner),
    user: IdentityActorFacts = Depends(get_current_user),
    db: AsyncSession = Depends(get_db),
) -> dict:
    context = await _download_artifact_context(
        db, project, user, run_id, attempt_id, name
    )
    _, _, artifact, owner = context
    if artifact["role"] == "log":
        result = await _read_log_download(
            db, project, user, run_id, attempt_id, name, context
        )
        return {
            **{key: value for key, value in result.items() if key != "content"},
            "url": (
                f"/projects/{project.id}/training-runs/{run_id}/attempts/{attempt_id}"
                f"/artifacts/{quote(name, safe='')}/content"
            ),
            "requires_authentication": True,
        }

    def download(transport):
        if not service.storage_io.verify_upload(
            transport, artifact["key"], bucket=owner.bucket
        ):
            raise HTTPException(
                status_code=409, detail="训练产物已不可用，请联系管理员"
            )
        return {
            "url": service.storage_io.sign_download(
                transport,
                artifact["key"],
                expires_in=600,
                bucket=owner.bucket,
                download_name=name,
                align=False,
            ),
            "sha256": artifact["sha256"],
            "size_bytes": artifact["size_bytes"],
        }

    return await service.storage_io.read(
        db,
        owner,
        "training_artifact_download",
        download,
        object_key=artifact["key"],
        sha256=artifact["sha256"],
        size_bytes=artifact["size_bytes"],
    )


@router.delete(
    "/{run_id}",
    status_code=204,
    response_class=Response,
    dependencies=[Depends(require_scopes("datasets:write"))],
)
async def delete_run(
    run_id: uuid.UUID,
    project: Project = Depends(require_project_owner),
    actor_id: uuid.UUID = Depends(get_current_user_id),
    db: AsyncSession = Depends(get_db),
):
    await training_control.delete_run(db, project.id, run_id, actor_id)


@executor_router.post(
    "/claim",
    response_model=ExecutorClaimResponse,
    response_model_exclude_unset=True,
)
async def claim(
    body: ExecutorClaim,
    db: AsyncSession = Depends(get_db),
    training_authority: TrainingAuthorityPort = Depends(get_training_authority),
    identity=Depends(executor_auth),
) -> dict:
    if not identity.allows_resource(body.resource_id):
        raise HTTPException(
            status_code=403, detail="执行器令牌仅限绑定槽位使用，禁止跨槽领取"
        )
    result = await service.claim(db, body, training_authority=training_authority)
    trial_result = None
    if result is None:
        trial_result = await service.claim_trial_for_executor(db, body)
    await db.commit()
    if trial_result is not None:
        return {"assignment": None, "trial_assignment": trial_result}
    return {"assignment": result}


@executor_router.post(
    "/attempts/{attempt_id}/heartbeat", response_model=ExecutorHeartbeatResponse
)
async def heartbeat(
    attempt_id: uuid.UUID,
    body: ExecutorHeartbeat,
    db: AsyncSession = Depends(get_db),
    training_authority: TrainingAuthorityPort = Depends(get_training_authority),
    identity=Depends(executor_auth),
) -> dict:
    await _assert_attempt_slot_ownership(db, attempt_id, identity)
    result = await service.heartbeat(
        db, attempt_id, body, training_authority=training_authority
    )
    await db.commit()
    return result


@executor_router.post(
    "/attempts/{attempt_id}/uploads", response_model=ExecutorUploadResponse
)
async def uploads(
    attempt_id: uuid.UUID,
    body: ExecutorUpload,
    db: AsyncSession = Depends(get_db),
    identity=Depends(executor_auth),
) -> dict:
    await _assert_attempt_slot_ownership(db, attempt_id, identity)
    result = await service.authorize_upload(db, attempt_id, body)
    await db.commit()
    return result


@executor_router.post(
    "/attempts/{attempt_id}/checkpoints", response_model=ExecutorUploadResponse
)
async def checkpoints(
    attempt_id: uuid.UUID,
    body: ExecutorUpload,
    db: AsyncSession = Depends(get_db),
    identity=Depends(executor_auth),
) -> dict:
    await _assert_attempt_slot_ownership(db, attempt_id, identity)
    result = await service.authorize_checkpoint_upload(db, attempt_id, body)
    await db.commit()
    return result


@executor_router.get("/channel/inputs/{grant_token}", response_class=Response)
async def channel_read_input(
    grant_token: str,
    request: Request,
    db: AsyncSession = Depends(get_db),
    identity=Depends(channel_executor_auth),
) -> Response:
    from app.services import training_remote_channel as remote_channel

    try:
        (
            status_code,
            headers,
            payload,
        ) = await remote_channel.read_granted_training_input(
            db,
            grant_token=grant_token,
            range_header=request.headers.get("range"),
            identity=identity,
        )
    except remote_channel.TrainingChannelError as exc:
        raise exc.to_http_exception() from None
    return Response(
        content=payload,
        status_code=status_code,
        media_type="application/octet-stream",
        headers=headers,
    )


@executor_router.head("/channel/uploads/{grant_token}", response_class=Response)
async def channel_query_upload_offset(
    grant_token: str,
    db: AsyncSession = Depends(get_db),
    identity=Depends(channel_executor_auth),
) -> Response:
    from app.services import training_remote_channel as remote_channel

    try:
        headers = await remote_channel.query_granted_upload_offset(
            db,
            grant_token=grant_token,
            identity=identity,
        )
    except remote_channel.TrainingChannelError as exc:
        raise exc.to_http_exception() from None
    return Response(status_code=200, headers=headers)


@executor_router.put("/channel/uploads/{grant_token}", response_class=Response)
async def channel_upload_chunk(
    grant_token: str,
    request: Request,
    db: AsyncSession = Depends(get_db),
    identity=Depends(channel_executor_auth),
) -> Response:
    from app.services import training_remote_channel as remote_channel

    payload = await request.body()
    try:
        status_code, headers = await remote_channel.receive_granted_upload_chunk(
            db,
            grant_token=grant_token,
            payload=payload,
            content_range=request.headers.get("content-range"),
            identity=identity,
        )
    except remote_channel.TrainingChannelError as exc:
        raise exc.to_http_exception() from None
    await db.commit()
    return Response(status_code=status_code, headers=headers)


@executor_router.post(
    "/attempts/{attempt_id}/finish", response_model=TrainingAttemptOut
)
async def finish(
    attempt_id: uuid.UUID,
    body: ExecutorFinish,
    db: AsyncSession = Depends(get_db),
    training_authority: TrainingAuthorityPort = Depends(get_training_authority),
    identity=Depends(executor_auth),
):
    await _assert_attempt_slot_ownership(db, attempt_id, identity)
    result = await service.finish(
        db, attempt_id, body, training_authority=training_authority
    )
    await db.commit()
    return result


@executor_router.post(
    "/attempts/{attempt_id}/recover", response_model=ExecutorRecoveryResponse
)
async def recover(
    attempt_id: uuid.UUID,
    body: ExecutorRecovery,
    db: AsyncSession = Depends(get_db),
    identity=Depends(executor_auth),
) -> dict:
    await _assert_attempt_slot_ownership(db, attempt_id, identity)
    await service.recover(db, attempt_id, body)
    await db.commit()
    return {"recovered": True}


@executor_router.post(
    "/trials/{trial_id}/heartbeat", response_model=ExecutorHeartbeatResponse
)
async def trial_heartbeat(
    trial_id: uuid.UUID,
    body: ExecutorTrialHeartbeat,
    db: AsyncSession = Depends(get_db),
    identity=Depends(executor_auth),
) -> dict:
    await _assert_trial_slot_ownership(db, trial_id, identity)
    result = await service.heartbeat_trial_for_executor(db, trial_id, body)
    await db.commit()
    return result


@executor_router.post("/trials/{trial_id}/finish")
async def trial_finish(
    trial_id: uuid.UUID,
    body: ExecutorTrialFinish,
    db: AsyncSession = Depends(get_db),
    identity=Depends(executor_auth),
) -> dict:
    await _assert_trial_slot_ownership(db, trial_id, identity)
    result = await service.finish_trial_for_executor(db, trial_id, body)
    await db.commit()
    return result


@executor_router.post(
    "/trials/{trial_id}/recover", response_model=ExecutorRecoveryResponse
)
async def trial_recover(
    trial_id: uuid.UUID,
    body: ExecutorRecovery,
    db: AsyncSession = Depends(get_db),
    identity=Depends(executor_auth),
) -> dict:
    await _assert_trial_slot_ownership(db, trial_id, identity)
    await service.recover_trial_for_executor(db, trial_id, body)
    await db.commit()
    return {"recovered": True}


admin_router = APIRouter(
    prefix="/admin/training",
    dependencies=[Depends(require_roles(UserRole.SUPER_ADMIN))],
)


class TrainingNodeGpuIn(BaseModel):
    model_config = ConfigDict(extra="forbid")

    physical_gpu_uuid: StrictStr = Field(min_length=5, max_length=128)
    name: StrictStr | None = Field(default=None, max_length=255)


class TrainingNodeSshAuthIn(BaseModel):
    model_config = ConfigDict(extra="forbid")

    port: StrictInt = Field(default=22, ge=1, le=65535)
    username: StrictStr = Field(min_length=1, max_length=64)
    expected_host_key_fingerprint: StrictStr = Field(min_length=10, max_length=128)
    auth_method: Literal["password", "private_key"] = "password"
    password: StrictStr | None = Field(default=None, max_length=512, repr=False)
    private_key: StrictStr | None = Field(default=None, max_length=16384, repr=False)
    passphrase: StrictStr | None = Field(default=None, max_length=512, repr=False)


class TrainingNodeSshFingerprintProbeIn(BaseModel):
    model_config = ConfigDict(extra="forbid")

    host: StrictStr = Field(min_length=1, max_length=254)
    port: StrictInt = Field(default=22, ge=1, le=65535)


class TrainingNodeSshFingerprintProbeOut(BaseModel):
    host: str
    port: int
    key_type: str
    fingerprint: str


class TrainingNodeProvisionIn(BaseModel):
    model_config = ConfigDict(extra="forbid")

    node_id: StrictStr = Field(min_length=1, max_length=64)
    host: StrictStr = Field(min_length=1, max_length=254)
    install_mode: Literal["local", "ssh", "manual"] = "local"
    api_base_url: StrictStr = Field(min_length=1, max_length=512)
    gpus: list[TrainingNodeGpuIn] = Field(default_factory=list, max_length=64)
    cpu_slots: StrictInt = Field(default=1, ge=1, le=32)
    state_root: StrictStr = Field(
        default="/var/lib/yoao-training-executor", min_length=1, max_length=255
    )
    re_pair: StrictBool = False
    ssh: TrainingNodeSshAuthIn | None = None


class TrainingNodeSlotOut(BaseModel):
    slot_id: str
    purpose: Literal["training", "preview"]
    resource_id: str
    device_kind: Literal["gpu", "cuda", "cpu"]
    physical_gpu_uuid: str | None = None
    cpu_slot: int | None = None
    state_dir: str
    token_id: str
    generation: int = 1
    installed: bool = False
    installed_unit: str | None = None
    online: bool = False
    busy: bool = False
    claimable: bool = False
    draining: bool = False
    lifecycle_state: Literal[
        "registered", "installed", "online", "claimable", "revoked"
    ] = "registered"
    active_subject_id: str | None = None
    last_seen_at: str | None = None
    revoked: bool = False
    created_at: str
    installed_at: str | None = None
    revoked_at: str | None = None


class TrainingNodeSshTargetOut(BaseModel):
    port: int = 22
    username: str
    host_key_fingerprint: str


class TrainingNodeOut(BaseModel):
    node_id: str
    host: str
    install_mode: Literal["local", "ssh", "manual"]
    api_base_url: str
    executor_api_url: str | None = None
    preview_slot_id: str
    lifecycle_state: Literal[
        "registered", "installed", "online", "claimable", "revoked"
    ] = "registered"
    draining: bool = False
    last_install_error: str | None = None
    ssh_target: TrainingNodeSshTargetOut | None = None
    revoked: bool = False
    created_at: str
    updated_at: str
    slots: list[TrainingNodeSlotOut] = Field(default_factory=list)


class TrainingNodeProvisionOut(BaseModel):
    node: TrainingNodeOut
    reused_existing: bool
    re_paired: bool = False
    newly_issued_slots: int
    configured_units: list[str] = Field(default_factory=list)
    skipped_existing: list[str] = Field(default_factory=list)
    manual_setup_command: str
    contains_lease_signing_key: bool = False


class TrainingNodeRevokeIn(BaseModel):
    model_config = ConfigDict(extra="forbid")

    slot_id: StrictStr | None = Field(default=None, max_length=64)


@admin_router.get("/nodes", response_model=list[TrainingNodeOut])
async def list_training_nodes(
    db: AsyncSession = Depends(get_db),
) -> list[TrainingNodeOut]:
    from app.services.training_node_provisioner import list_projected_training_nodes

    items = await list_projected_training_nodes(db)
    return [TrainingNodeOut.model_validate(item) for item in items]


@admin_router.post(
    "/nodes/ssh-fingerprint",
    response_model=TrainingNodeSshFingerprintProbeOut,
)
async def probe_training_node_ssh_fingerprint(
    body: TrainingNodeSshFingerprintProbeIn,
) -> TrainingNodeSshFingerprintProbeOut:
    from app.services.ssh_ephemeral_credentials import probe_ssh_host_fingerprint

    try:
        probed = await asyncio.to_thread(
            probe_ssh_host_fingerprint, body.host, body.port
        )
    except Exception as exc:
        raise HTTPException(
            status_code=422,
            detail={
                "error_code": "training_node_ssh_probe_failed",
                "message": f"获取目标训练节点 SSH 指纹失败：{exc}",
            },
        ) from None
    return TrainingNodeSshFingerprintProbeOut.model_validate(probed)


@admin_router.post("/nodes/provision", response_model=TrainingNodeProvisionOut)
async def provision_training_node(
    body: TrainingNodeProvisionIn,
    db: AsyncSession = Depends(get_db),
) -> TrainingNodeProvisionOut:
    from app.services.training_node_provisioner import (
        provision_and_start_training_node,
    )
    from app.services.training_node_registry import (
        TrainingNodeDrainingError,
        TrainingNodeError,
    )

    ssh_dict = None
    if body.ssh is not None:
        ssh_dict = {
            "port": body.ssh.port,
            "username": body.ssh.username,
            "expected_host_key_fingerprint": body.ssh.expected_host_key_fingerprint,
            "auth_method": body.ssh.auth_method,
            "password": body.ssh.password,
            "private_key": body.ssh.private_key,
            "passphrase": body.ssh.passphrase,
        }
    try:
        res = await provision_and_start_training_node(
            db,
            node_id=body.node_id,
            host=body.host,
            install_mode=body.install_mode,
            api_base_url=body.api_base_url,
            gpus=[g.model_dump(mode="json") for g in body.gpus],
            cpu_slots=body.cpu_slots,
            state_root=body.state_root,
            re_pair=body.re_pair,
            ssh_auth=ssh_dict,
        )
    except TrainingNodeDrainingError as exc:
        raise HTTPException(
            status_code=409,
            detail={
                "error_code": "training_node_draining_inflight",
                "message": str(exc),
                "draining_resources": exc.draining_resources,
                "inflight_by_resource": exc.inflight_by_resource,
            },
        ) from None
    except TrainingNodeError as exc:
        raise HTTPException(
            status_code=422,
            detail={
                "error_code": "training_node_provision_invalid",
                "message": str(exc),
            },
        ) from None
    return TrainingNodeProvisionOut.model_validate(res)


@admin_router.post("/nodes/{node_id}/revoke", response_model=TrainingNodeOut)
async def revoke_training_node(
    node_id: str,
    body: TrainingNodeRevokeIn | None = None,
    db: AsyncSession = Depends(get_db),
) -> TrainingNodeOut:
    from app.services.training_node_provisioner import (
        revoke_training_node_and_stop_local,
    )
    from app.services.training_node_registry import TrainingNodeError

    try:
        res = await revoke_training_node_and_stop_local(
            db, node_id, slot_id=body.slot_id if body else None
        )
    except TrainingNodeError as exc:
        raise HTTPException(
            status_code=404,
            detail={"error_code": "training_node_not_found", "message": str(exc)},
        ) from None
    return TrainingNodeOut.model_validate(res)


@admin_router.post(
    "/leases/force-release", response_model=TrainingLeaseForceReleaseResponse
)
async def force_release_training_lease(
    body: TrainingLeaseForceReleaseRequest,
    request: Request,
    admin: IdentityActorFacts = Depends(require_roles(UserRole.SUPER_ADMIN)),
    db: AsyncSession = Depends(get_db),
) -> dict:
    from app.services.audit import AuditService

    result = await service.force_release_lease(
        db,
        resource_id=body.resource_id,
        expected_attempt_id=body.expected_attempt_id,
        expected_fence_epoch=body.expected_fence_epoch,
        reason=body.reason,
    )
    await AuditService.log(
        db,
        actor=admin,
        action="training_lease.force_release",
        target_type="training_resource_lease",
        target_id=body.resource_id,
        request=request,
        status_code=200,
        detail={
            "fence_epoch": result["fence_epoch"],
            "released_run_id": (
                str(result["released_run_id"])
                if result["released_run_id"] is not None
                else None
            ),
            "released_attempt_id": (
                str(result["released_attempt_id"])
                if result["released_attempt_id"] is not None
                else None
            ),
            "reason": body.reason,
        },
    )
    await db.commit()
    return result


class TrainingNodeDataChannelStorageHostIn(BaseModel):
    model_config = ConfigDict(extra="forbid")

    target_storage_host: StrictStr | None = Field(default=None, max_length=255)


class TrainingNodeDataChannelAuthorizeIn(BaseModel):
    model_config = ConfigDict(extra="forbid")

    remote_bind_port: StrictInt = Field(ge=1024, le=65535)
    ttl_seconds: StrictInt = Field(default=3600, ge=60, le=86400)
    ssh_host: StrictStr | None = Field(default=None, max_length=255)
    ssh_port: StrictInt | None = Field(default=None, ge=1, le=65535)
    ssh_username: StrictStr | None = Field(default=None, max_length=64)
    expected_host_key_fingerprint: StrictStr | None = Field(
        default=None, max_length=128
    )
    forwarder_pid: StrictInt | None = Field(default=None, ge=1)


class TrainingNodeDataChannelForwarderStateIn(BaseModel):
    model_config = ConfigDict(extra="forbid")

    channel_epoch: StrictInt = Field(ge=1)
    state: Literal["connected", "disconnected"]
    forwarder_pid: StrictInt | None = Field(default=None, ge=1)
    reason: StrictStr | None = Field(default=None, max_length=255)


class TrainingNodeDataChannelDisconnectIn(BaseModel):
    model_config = ConfigDict(extra="forbid")

    reason: StrictStr = Field(default="operator_disconnected", max_length=255)


@admin_router.get("/nodes/{node_id}/data-channel")
async def get_training_node_data_channel(node_id: str) -> dict[str, Any]:
    from app.services import training_remote_channel as remote_channel

    store = remote_channel.get_training_channel_store()
    try:
        doc = store.get_channel(node_id)
        resolution = remote_channel.resolve_resource_transport(f"{node_id}/cpu-0")
    except remote_channel.TrainingChannelError as exc:
        raise exc.to_http_exception() from None
    return {
        "node_id": resolution.node_id,
        "mode": resolution.mode,
        "target_storage_host": resolution.target_storage_host,
        "remote_bind_port": resolution.remote_bind_port,
        "channel_epoch": resolution.channel_epoch,
        "detail": resolution.detail,
        "guidance": resolution.guidance,
        "channel": doc,
    }


@admin_router.put("/nodes/{node_id}/data-channel/storage-host")
async def set_training_node_storage_host(
    node_id: str,
    body: TrainingNodeDataChannelStorageHostIn,
) -> dict[str, Any]:
    from app.services import training_remote_channel as remote_channel

    store = remote_channel.get_training_channel_store()
    try:
        doc = store.configure_direct_storage_host(
            node_id, target_storage_host=body.target_storage_host
        )
    except remote_channel.TrainingChannelError as exc:
        raise exc.to_http_exception() from None
    return doc


@admin_router.post("/nodes/{node_id}/data-channel/authorize")
async def authorize_training_node_data_channel(
    node_id: str,
    body: TrainingNodeDataChannelAuthorizeIn,
) -> dict[str, Any]:
    from app.services import training_remote_channel as remote_channel

    store = remote_channel.get_training_channel_store()
    try:
        doc = store.authorize_channel(
            node_id,
            remote_bind_port=body.remote_bind_port,
            ttl_seconds=body.ttl_seconds,
            ssh_host=body.ssh_host,
            ssh_port=body.ssh_port,
            ssh_username=body.ssh_username,
            expected_host_key_fingerprint=body.expected_host_key_fingerprint,
            forwarder_pid=body.forwarder_pid,
        )
    except remote_channel.TrainingChannelError as exc:
        raise exc.to_http_exception() from None
    return doc


@admin_router.post("/nodes/{node_id}/data-channel/forwarder-state")
async def update_training_node_data_channel_forwarder_state(
    node_id: str,
    body: TrainingNodeDataChannelForwarderStateIn,
) -> dict[str, Any]:
    from app.services import training_remote_channel as remote_channel

    store = remote_channel.get_training_channel_store()
    try:
        doc = store.update_forwarder_state(
            node_id,
            channel_epoch=body.channel_epoch,
            state=body.state,
            forwarder_pid=body.forwarder_pid,
            reason=body.reason,
        )
    except remote_channel.TrainingChannelError as exc:
        raise exc.to_http_exception() from None
    if doc is None:
        raise HTTPException(status_code=404, detail="训练节点数据通道不存在")
    return doc


@admin_router.post("/nodes/{node_id}/data-channel/disconnect")
async def disconnect_training_node_data_channel(
    node_id: str,
    body: TrainingNodeDataChannelDisconnectIn | None = None,
) -> dict[str, Any]:
    from app.services import training_remote_channel as remote_channel

    store = remote_channel.get_training_channel_store()
    try:
        return store.disconnect_channel(
            node_id,
            reason=body.reason if body is not None else "operator_disconnected",
        )
    except remote_channel.TrainingChannelError as exc:
        raise exc.to_http_exception() from None
