"""Authorized native-preview requests and purpose-specific trusted CPU protocol."""

import uuid

from fastapi import APIRouter, Depends, HTTPException, Request, Response
from sqlalchemy import func, select
from sqlalchemy.ext.asyncio import AsyncSession
from starlette.background import BackgroundTask
from starlette.responses import StreamingResponse

from app.services.project_write_guard import lock_project_manager
from app.api.v1.training_runs import preview_executor_auth
from app.db.models.project import Project
from app.db.enums import UserRole
from app.deps import (
    get_current_user,
    get_db,
    get_training_authority,
    require_project_owner,
    require_roles,
    require_scopes,
)
from app.schemas.training_preview import (
    PreviewCapabilities,
    PreviewClaim,
    PreviewClaimResponse,
    PreviewFinishResponse,
    PreviewFinish,
    PreviewHeartbeatResponse,
    PreviewRecovery,
    PreviewUploadsResponse,
    PreviewUploads,
    TrainingPreviewCreate,
    TrainingPreviewLeaseForceReleaseRequest,
    TrainingPreviewLeaseForceReleaseResponse,
    TrainingPreviewOut,
)
from app.schemas.training_run import (
    ExecutorFence,
    ExecutorRecoveryResponse,
)
from app.services import training_previews as service
from app.services.training_dataset_analysis import stream_media
from app.services.training_authority_contract import TrainingAuthorityPort
from app.services.training_preview_data import executor_preview, get_preview
from app.services.identity_contracts import IdentityActorFacts

router = APIRouter(
    prefix="/projects/{project_id}/training-previews",
    dependencies=[Depends(require_scopes("datasets:read", "annotations:read"))],
)
executor_router = APIRouter(
    prefix="/internal/training/previews", dependencies=[Depends(preview_executor_auth)]
)


async def load(db, project_id, preview_id, *, lock=False):
    preview = await get_preview(db, project_id, preview_id, lock=lock)
    if preview is None:
        raise HTTPException(status_code=404, detail="原生预览不存在或已清理")
    return preview


@router.get("/capabilities", response_model=PreviewCapabilities)
async def capabilities(
    project: Project = Depends(require_project_owner),
    user: IdentityActorFacts = Depends(get_current_user),
    db: AsyncSession = Depends(get_db),
):
    await lock_project_manager(db, user.id, project.id)
    return await service.capabilities(db)


@router.post(
    "",
    response_model=TrainingPreviewOut,
    status_code=202,
    dependencies=[Depends(require_scopes("datasets:write"))],
)
async def create(
    body: TrainingPreviewCreate,
    request: Request,
    project: Project = Depends(require_project_owner),
    user: IdentityActorFacts = Depends(get_current_user),
    db: AsyncSession = Depends(get_db),
):
    await db.execute(
        select(func.pg_advisory_xact_lock(func.hashtextextended(str(project.id), 0)))
    )
    await lock_project_manager(db, user.id, project.id)
    preview = await service.create(
        db, project, user, body, getattr(request.state, "api_key_id", None)
    )
    result = await service.output(preview, db=db)
    await db.commit()
    return result


@router.post(
    "/{preview_id}/storage-pin",
    response_model=TrainingPreviewOut,
    dependencies=[Depends(require_scopes("datasets:write"))],
)
async def pin_legacy_preview_storage(
    preview_id: uuid.UUID,
    request: Request,
    project: Project = Depends(require_project_owner),
    user: IdentityActorFacts = Depends(get_current_user),
    db: AsyncSession = Depends(get_db),
):
    from app.services.training_auxiliary_storage_adoption import pin

    preview = await pin(
        db,
        "training-preview",
        preview_id,
        user,
        project,
        getattr(request.state, "api_key_id", None),
    )
    return await service.output(preview, include_report=False, db=db)


@router.get("/{preview_id}", response_model=TrainingPreviewOut)
async def get(
    preview_id: uuid.UUID,
    project: Project = Depends(require_project_owner),
    user: IdentityActorFacts = Depends(get_current_user),
    db: AsyncSession = Depends(get_db),
):
    await lock_project_manager(db, user.id, project.id)
    preview = await load(db, project.id, preview_id, lock="share")
    result = await service.output(preview, db=db)
    await db.commit()
    return result


@router.post(
    "/{preview_id}/cancel",
    response_model=TrainingPreviewOut,
    dependencies=[Depends(require_scopes("datasets:write"))],
)
async def cancel(
    preview_id: uuid.UUID,
    project: Project = Depends(require_project_owner),
    user: IdentityActorFacts = Depends(get_current_user),
    db: AsyncSession = Depends(get_db),
):
    await lock_project_manager(db, user.id, project.id)
    preview = await load(db, project.id, preview_id, lock=True)
    await service.cancel(db, preview)
    result = await service.output(preview, db=db)
    await db.commit()
    return result


@router.delete(
    "/{preview_id}",
    status_code=204,
    response_class=Response,
    dependencies=[Depends(require_scopes("datasets:write"))],
)
async def expire(
    preview_id: uuid.UUID,
    project: Project = Depends(require_project_owner),
    user: IdentityActorFacts = Depends(get_current_user),
    db: AsyncSession = Depends(get_db),
):
    await lock_project_manager(db, user.id, project.id)
    preview = await load(db, project.id, preview_id, lock=True)
    await service.expire(db, preview)
    await db.commit()


@router.get("/{preview_id}/images/{index}", response_class=StreamingResponse)
async def image(
    preview_id: uuid.UUID,
    index: int,
    project: Project = Depends(require_project_owner),
    user: IdentityActorFacts = Depends(get_current_user),
    db: AsyncSession = Depends(get_db),
):
    await lock_project_manager(db, user.id, project.id)
    preview = await load(db, project.id, preview_id, lock="share")
    if preview.expires_at <= service.now():
        raise HTTPException(status_code=410, detail="原生预览已过期，请重新生成")
    if preview.status != "succeeded" or not 0 <= index < preview.spec["count"]:
        raise HTTPException(status_code=409, detail="原生预览尚未完成或图片不存在")
    source = None
    try:
        owner = service.storage_owner(preview)

        report_artifact = preview.artifacts["report.json"]
        report = await service.storage_io.read(
            db,
            owner,
            "training_preview_read",
            lambda transport: service.read_report(preview, transport=transport),
            object_key=report_artifact["key"],
            sha256=report_artifact["sha256"],
            size_bytes=report_artifact["size_bytes"],
        )
        output = next(item for item in report.outputs if item.index == index)
        image_artifact = preview.artifacts[output.image]
        source = await service.storage_io.read(
            db,
            owner,
            "training_preview_read",
            lambda transport: service.read_image(preview, output, transport=transport),
            object_key=image_artifact["key"],
            sha256=image_artifact["sha256"],
            size_bytes=image_artifact["size_bytes"],
            close_result=lambda result: result.close(),
        )
        await db.commit()
        return StreamingResponse(
            stream_media(source),
            media_type="image/png",
            headers={
                "Cache-Control": "private, no-store",
                "X-Content-Type-Options": "nosniff",
            },
            background=BackgroundTask(source.close),
        )
    except BaseException as exc:
        if source is not None:
            source.close()
        if isinstance(exc, HTTPException):
            raise
        if isinstance(exc, Exception):
            raise HTTPException(
                status_code=422, detail="原生预览图片缺失、损坏或身份不符"
            ) from exc
        raise


async def _assert_preview_slot_ownership(
    db: AsyncSession, preview_id: uuid.UUID, identity
) -> None:
    if not getattr(identity, "scoped", False):
        return
    if getattr(identity, "purpose", None) != "preview":
        raise HTTPException(
            status_code=403, detail="非预览用途凭据禁止操作原生增强预览"
        )
    preview = await executor_preview(db, preview_id)
    if preview is None:
        raise HTTPException(status_code=404, detail="原生预览不存在")
    if not preview.resource_id or not identity.allows_resource(preview.resource_id):
        raise HTTPException(
            status_code=403,
            detail="预览执行器令牌仅限绑定槽位使用，禁止跨槽或跨节点操作预览",
        )


@executor_router.post("/claim", response_model=PreviewClaimResponse)
async def claim(
    body: PreviewClaim,
    db: AsyncSession = Depends(get_db),
    training_authority: TrainingAuthorityPort = Depends(get_training_authority),
    identity=Depends(preview_executor_auth),
):
    if not identity.allows_resource(body.resource_id):
        raise HTTPException(
            status_code=403, detail="预览执行器令牌仅限绑定槽位使用，禁止跨槽领取"
        )
    result = await service.claim(db, body, training_authority=training_authority)
    approved_local_plugins: list[dict] = []
    if db is not None and hasattr(db, "scalar"):
        from app.services.trainer_plugins_data import TrainerPluginsPostgresData

        rt = body.runtime if isinstance(body.runtime, dict) else {}
        node_id = getattr(identity, "node_id", None) or (
            str(rt.get("node_id") or "").strip() or None
        )
        approved_local_plugins = await TrainerPluginsPostgresData(
            db
        ).list_approved_local_artifacts(
            node_id=node_id,
            resource_id=None,
        )
    await db.commit()
    return {
        "assignment": result,
        "approved_local_plugins": approved_local_plugins,
    }


@executor_router.post(
    "/{preview_id}/heartbeat", response_model=PreviewHeartbeatResponse
)
async def heartbeat(
    preview_id: uuid.UUID,
    body: ExecutorFence,
    db: AsyncSession = Depends(get_db),
    training_authority: TrainingAuthorityPort = Depends(get_training_authority),
    identity=Depends(preview_executor_auth),
):
    await _assert_preview_slot_ownership(db, preview_id, identity)
    result = await service.heartbeat(
        db, preview_id, body, training_authority=training_authority
    )
    await db.commit()
    return result


@executor_router.post("/{preview_id}/uploads", response_model=PreviewUploadsResponse)
async def uploads(
    preview_id: uuid.UUID,
    body: PreviewUploads,
    db: AsyncSession = Depends(get_db),
    training_authority: TrainingAuthorityPort = Depends(get_training_authority),
    identity=Depends(preview_executor_auth),
):
    await _assert_preview_slot_ownership(db, preview_id, identity)
    result = await service.uploads(
        db, preview_id, body, training_authority=training_authority
    )
    await db.commit()
    return result


@executor_router.post("/{preview_id}/finish", response_model=PreviewFinishResponse)
async def finish(
    preview_id: uuid.UUID,
    body: PreviewFinish,
    db: AsyncSession = Depends(get_db),
    training_authority: TrainingAuthorityPort = Depends(get_training_authority),
    identity=Depends(preview_executor_auth),
):
    await _assert_preview_slot_ownership(db, preview_id, identity)
    preview = await service.finish(
        db, preview_id, body, training_authority=training_authority
    )
    await db.commit()
    return {"id": str(preview.id), "status": preview.status}


@executor_router.post("/{preview_id}/recover", response_model=ExecutorRecoveryResponse)
async def recover(
    preview_id: uuid.UUID,
    body: PreviewRecovery,
    db: AsyncSession = Depends(get_db),
    identity=Depends(preview_executor_auth),
) -> dict:
    await _assert_preview_slot_ownership(db, preview_id, identity)
    await service.recover(db, preview_id, body)
    await db.commit()
    return {"recovered": True}


admin_router = APIRouter(
    prefix="/admin/training",
    dependencies=[Depends(require_roles(UserRole.SUPER_ADMIN))],
)


@admin_router.post(
    "/preview-leases/force-release",
    response_model=TrainingPreviewLeaseForceReleaseResponse,
)
async def force_release_preview_lease(
    body: TrainingPreviewLeaseForceReleaseRequest,
    request: Request,
    admin: IdentityActorFacts = Depends(require_roles(UserRole.SUPER_ADMIN)),
    db: AsyncSession = Depends(get_db),
) -> dict:
    from app.services.audit import AuditService

    result = await service.force_release_lease(
        db,
        resource_id=body.resource_id,
        expected_preview_id=body.expected_preview_id,
        expected_fence_epoch=body.expected_fence_epoch,
        reason=body.reason,
    )
    await AuditService.log(
        db,
        actor=admin,
        action="training_preview_lease.force_release",
        target_type="training_preview_resource_lease",
        target_id=body.resource_id,
        request=request,
        status_code=200,
        detail={
            "fence_epoch": result["fence_epoch"],
            "released_preview_id": (
                str(result["released_preview_id"])
                if result["released_preview_id"] is not None
                else None
            ),
            "reason": body.reason,
        },
    )
    await db.commit()
    return result
