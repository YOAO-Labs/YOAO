import uuid
from datetime import datetime, timezone
from typing import Literal

from fastapi import APIRouter, Depends, HTTPException, Query, Request, status
from pydantic import BaseModel, Field
from sqlalchemy.ext.asyncio import AsyncSession
from starlette.concurrency import run_in_threadpool

from yoao_assets_media.contract import (
    FailuresCursorRequest,
    MediaFailure,
    RetryRequest as MediaRetryRequest,
    RetrySpec,
)

from app.core.cursor import (
    CursorSortField,
    InvalidCursorError,
    decode_cursor_raw,
    encode_cursor,
    parse_cursor_datetime,
)

from app.deps import (
    assert_request_scopes,
    get_current_user,
    get_db,
    require_roles,
)
from app.db.enums import PlatformRole
from app.db.models.user import User
from app.services.storage import storage_service
from app.services.assets_media import media_gateway, media_http_error
from app.schemas.storage import (
    BucketsResponse,
    UsageInventoryResponse,
    UsageScheduleRequest,
    UsageScheduleSummary,
)
from app.services import storage_usage
from app.services.identity_contracts import IdentityActorFacts

router = APIRouter()

_MEDIA_MANAGERS = (PlatformRole.SUPER_ADMIN, PlatformRole.PROJECT_ADMIN)


VideoAssetKind = Literal["probe", "poster", "frame_timetable", "chunk", "frame"]


@router.get("/health")
async def storage_health(_: IdentityActorFacts = Depends(get_current_user)):
    try:
        await run_in_threadpool(
            storage_service.client.head_bucket, Bucket=storage_service.bucket
        )
        return {"status": "ok", "bucket": storage_service.bucket}
    except Exception as e:
        raise HTTPException(status_code=503, detail=str(e))


@router.get("/buckets", response_model=BucketsResponse)
async def storage_buckets(
    request: Request,
    db: AsyncSession = Depends(get_db),
    current_user: User = Depends(require_roles(PlatformRole.SUPER_ADMIN)),
):
    assert_request_scopes(request, "*")
    await storage_usage.require_admin(db, current_user.id)
    return await storage_usage.read_usage(db)


@router.post("/usage-inventory", response_model=UsageInventoryResponse, status_code=202)
async def start_usage_inventory(
    request: Request,
    db: AsyncSession = Depends(get_db),
    current_user: User = Depends(require_roles(PlatformRole.SUPER_ADMIN)),
):
    assert_request_scopes(request, "*")
    from app.workers.storage_usage import dispatch

    job, reused = await storage_usage.start(
        db, current_user, getattr(request.state, "api_key_id", None)
    )
    job_id = job.id
    if reused:
        await db.commit()
    else:
        await dispatch(db, job)
    return UsageInventoryResponse(job_id=job_id, reused=reused)


@router.put("/usage-schedule", response_model=UsageScheduleSummary)
async def update_usage_schedule(
    body: UsageScheduleRequest,
    request: Request,
    db: AsyncSession = Depends(get_db),
    current_user: User = Depends(require_roles(PlatformRole.SUPER_ADMIN)),
):
    assert_request_scopes(request, "*")
    result = await storage_usage.configure_schedule(
        db,
        current_user,
        body.enabled,
        body.interval_hours,
        getattr(request.state, "api_key_id", None),
    )
    await db.commit()
    return result


class VideoAssetFailureItem(BaseModel):
    asset_key: str
    asset_type: VideoAssetKind
    dataset_item_id: uuid.UUID
    file_name: str
    task_id: uuid.UUID | None = None
    task_display_id: str | None = None
    project_id: uuid.UUID | None = None
    project_name: str | None = None
    error: str
    updated_at: datetime | None = None
    chunk_id: int | None = None
    frame_index: int | None = None
    width: int | None = None
    format: str | None = None


_VIDEO_FAILURE_ORDER = (CursorSortField("updated_at", "desc", nulls_last=True),)


class VideoAssetFailuresResponse(BaseModel):
    items: list[VideoAssetFailureItem]
    next_cursor: str | None = None
    has_more: bool = False
    total: int | None = None


class VideoAssetRetryRequest(BaseModel):
    asset_type: VideoAssetKind
    dataset_item_id: uuid.UUID
    chunk_id: int | None = None
    frame_index: int | None = Field(default=None, ge=0)
    width: int | None = Field(default=None, ge=1, le=4096)
    format: Literal["webp", "jpeg"] | None = None


class VideoAssetRetryResponse(BaseModel):
    status: Literal["queued", "dispatch_pending"]
    asset_type: VideoAssetKind
    dataset_item_id: uuid.UUID
    job_id: uuid.UUID


@router.get("/video-assets/failures", response_model=VideoAssetFailuresResponse)
async def list_video_asset_failures(
    limit: int = Query(50, ge=1, le=200),
    cursor: str | None = Query(None),
    include_total: bool | None = Query(None),
    db: AsyncSession = Depends(get_db),
    current_user: IdentityActorFacts = Depends(require_roles(*_MEDIA_MANAGERS)),
):
    after_updated_at: datetime | None = None
    after_asset_key: str | None = None
    if cursor is not None:
        try:
            decoded = decode_cursor_raw(cursor, expected_order=_VIDEO_FAILURE_ORDER)
            raw_updated_at = decoded.values.get("updated_at")
            if raw_updated_at is not None:
                parsed = parse_cursor_datetime(raw_updated_at, field_name="updated_at")
                if parsed.utcoffset() is None:
                    raise InvalidCursorError("cursor datetime missing timezone")
                after_updated_at = parsed.astimezone(timezone.utc)
            after_asset_key = decoded.tie_id
        except InvalidCursorError as exc:
            raise HTTPException(
                status_code=422, detail="Invalid pagination cursor"
            ) from exc
    want_total = (cursor is None) if include_total is None else include_total
    try:
        async with media_gateway(db) as gateway:
            page = await gateway.call(
                "read_video_failures_cursor",
                FailuresCursorRequest(
                    actor_id=current_user.id,
                    limit=limit,
                    after_updated_at=after_updated_at,
                    after_asset_key=after_asset_key,
                    include_total=want_total,
                ),
            )
    except MediaFailure as exc:
        raise media_http_error(exc) from None
    items = [
        VideoAssetFailureItem.model_validate(item.model_dump()) for item in page.items
    ]
    next_cursor = (
        encode_cursor(
            order=_VIDEO_FAILURE_ORDER,
            values={"updated_at": items[-1].updated_at},
            tie_id=items[-1].asset_key,
        )
        if page.has_more and items
        else None
    )
    return VideoAssetFailuresResponse(
        items=items,
        next_cursor=next_cursor,
        has_more=page.has_more,
        total=page.total,
    )


@router.post(
    "/video-assets/retry",
    status_code=status.HTTP_202_ACCEPTED,
    response_model=VideoAssetRetryResponse,
)
async def retry_video_asset(
    payload: VideoAssetRetryRequest,
    request: Request,
    db: AsyncSession = Depends(get_db),
    current_user: IdentityActorFacts = Depends(require_roles(*_MEDIA_MANAGERS)),
):
    if payload.asset_type == "chunk":
        if payload.chunk_id is None:
            raise HTTPException(status_code=400, detail="chunk_id is required")
    elif payload.asset_type == "frame" and (
        payload.frame_index is None or payload.width is None or payload.format is None
    ):
        raise HTTPException(
            status_code=400,
            detail="frame_index, width and format are required for frame retry",
        )
    request = MediaRetryRequest(
        operation_id=uuid.uuid4(),
        actor_id=current_user.id,
        spec=RetrySpec(
            asset_type=payload.asset_type,
            dataset_item_id=payload.dataset_item_id,
            chunk_id=payload.chunk_id,
            frame_index=payload.frame_index,
            width=payload.width,
            format=payload.format,
        ),
    )
    try:
        async with media_gateway(db) as gateway:
            accepted = await gateway.call("retry_video_media", request)
        await db.commit()
    except MediaFailure as exc:
        raise media_http_error(exc) from None
    return VideoAssetRetryResponse(
        status="queued",
        asset_type=payload.asset_type,
        dataset_item_id=payload.dataset_item_id,
        job_id=accepted.work.job_id,
    )
