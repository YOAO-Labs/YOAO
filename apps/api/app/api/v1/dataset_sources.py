"""Administrator inventories, verified content and explicit reference registration."""

from types import SimpleNamespace
import uuid
from typing import Literal

from fastapi import APIRouter, Depends, Header, HTTPException, Query, Request, Response
from sqlalchemy import text
from sqlalchemy.ext.asyncio import AsyncSession

from app.core.cursor import (
    CursorSortField,
    InvalidCursorError,
    decode_cursor,
    encode_cursor,
    parse_cursor_datetime,
    parse_cursor_uuid,
    should_include_total,
)

from app.application.dataset_reference_registration import (
    accept_revision,
    register_entry,
)
from app.db.enums import UserRole
from app.db.models.dataset_source import (
    DatasetScanRun,
    DatasetRegistrationRun,
)
from app.db.models.user import User
from app.deps import get_db, require_roles, require_scopes, assert_request_scopes
from app.schemas.dataset_source import (
    DatasetSourceCreate,
    DatasetSourceUpdate,
    DatasetSourceOut,
    DatasetSourceList,
    DatasetSourceCapabilitiesOut,
    SourceExternalProtectionUpdate,
    DatasetScanOut,
    DatasetScanList,
    DatasetScanEntryList,
    VerifiedScanContent,
    RegisteredReferenceOut,
    DatasetRegistrationOut,
    DatasetRegistrationEntryList,
    DatasetRegistrationConfirm,
    DatasetSourceChangeList,
    SourceRevisionAccept,
    SourceRevisionResult,
    SourceRevisionList,
    SourceMoveCandidateList,
    SourceLifecycleImpact,
    SourceLifecycleChange,
    SourceSyncScheduleOut,
    SourceSyncScheduleUpdate,
    SourceSyncScheduleContinue,
    SourceRulesPreview,
    SourceRulesApply,
    SourceRulesImpact,
)
from app.services import dataset_scans as svc
from app.services import dataset_registration_data as registration_data
from app.services import dataset_scan_data
from app.services import dataset_source_access as access
from app.services import agent_availability
from app.services.audit import AuditAction, AuditService
from app.services.filesystem_storage import FilesystemStorageError
from app.services.content_snapshot import (
    IMAGE_RESPONSES,
    VERIFIED_IMAGE_RESPONSES,
    ContentError,
)

manager = require_roles(UserRole.SUPER_ADMIN, UserRole.PROJECT_ADMIN)


async def source_scopes(request: Request, actor: User = Depends(manager)):
    assert_request_scopes(
        request, "datasets:read" if request.method == "GET" else "datasets:write"
    )


router = APIRouter(dependencies=[Depends(source_scopes)])


async def audit(db, actor, request, action, target_id):
    await AuditService.log(
        db,
        actor=actor,
        action=action,
        target_type="dataset_source",
        target_id=str(target_id),
        request=request,
        status_code=200,
    )


def conflict(exc):
    return HTTPException(getattr(exc, "status", 409), detail={"code": exc.code})


@router.get(
    "/dataset-sources/capabilities", response_model=DatasetSourceCapabilitiesOut
)
async def source_capabilities():
    from app.services.dataset_source_capabilities import capabilities_payload

    return capabilities_payload()


@router.post("/dataset-sources", response_model=DatasetSourceOut, status_code=201)
async def create_source(
    payload: DatasetSourceCreate,
    request: Request,
    db: AsyncSession = Depends(get_db),
    actor: User = Depends(manager),
    idempotency_key: str | None = Header(default=None, alias="Idempotency-Key"),
):
    normalized_key = None
    if idempotency_key is not None:
        normalized_key = idempotency_key.strip()
        if not normalized_key or len(normalized_key) > 128:
            raise HTTPException(
                422, detail="Idempotency-Key must contain 1 to 128 characters"
            )
    try:
        source = await svc.create_source(
            db,
            payload,
            actor,
            api_key_id=getattr(request.state, "api_key_id", None),
            idempotency_key=normalized_key,
        )
    except (FilesystemStorageError, ContentError) as exc:
        raise conflict(exc) from None
    await audit(db, actor, request, AuditAction.DATASET_SOURCE_CREATE, source.id)
    await db.commit()
    return await svc.source_out(db, source)


_SOURCES_ORDER = (CursorSortField("created_at", "desc"),)
_DIGEST_ORDER = (CursorSortField("path_digest", "asc"),)


@router.get("/dataset-sources", response_model=DatasetSourceList)
async def list_sources(
    dataset_id: uuid.UUID | None = None,
    limit: int = Query(100, ge=1, le=200),
    cursor: str | None = None,
    include_total: bool | None = None,
    db: AsyncSession = Depends(get_db),
    actor: User = Depends(manager),
):
    actor = await access.require_manager(db, actor.id)
    after_created_at = None
    after_id = None
    if cursor is not None:
        try:
            decoded = decode_cursor(cursor, expected_order=_SOURCES_ORDER)
            after_created_at = parse_cursor_datetime(
                decoded.values.get("created_at"), field_name="created_at"
            )
            after_id = parse_cursor_uuid(decoded.tie_id)
        except InvalidCursorError as exc:
            raise HTTPException(422, detail="Invalid pagination cursor") from exc
    page = await db.scalar(
        text(
            "SELECT yoao_assets_v1.visible_dataset_sources_cursor("
            "CAST(:actor_id AS uuid), CAST(:dataset_id AS uuid), :limit, "
            "CAST(:after_created_at AS timestamptz), CAST(:after_id AS uuid), "
            ":include_total)"
        ),
        {
            "actor_id": actor.id,
            "dataset_id": dataset_id,
            "limit": limit,
            "after_created_at": after_created_at,
            "after_id": after_id,
            "include_total": should_include_total(cursor, include_total),
        },
    )
    raw_items = page["items"]
    rows = [
        SimpleNamespace(
            **{
                **item,
                "id": uuid.UUID(item["id"]),
                "dataset_id": uuid.UUID(item["dataset_id"])
                if item.get("dataset_id")
                else None,
                "location_id": uuid.UUID(item["location_id"]),
            }
        )
        for item in raw_items
    ]
    location_ids = list({row.location_id for row in rows})
    location_map = (
        {
            location.id: location
            for location in (
                await db.execute(
                    text(
                        "SELECT * FROM yoao_assets_v1.directory_source_display_locations("
                        "CAST(:actor_id AS uuid), CAST(:location_ids AS uuid[]))"
                    ),
                    {
                        "actor_id": actor.id,
                        "location_ids": location_ids,
                    },
                )
            )
        }
        if location_ids
        else {}
    )
    agent_statuses = await agent_availability.for_locations(
        db, [key for key, location in location_map.items() if location.kind == "agent"]
    )
    has_more = bool(page["has_more"])
    next_cursor = (
        encode_cursor(
            order=_SOURCES_ORDER,
            values={"created_at": raw_items[-1]["created_at"]},
            tie_id=raw_items[-1]["id"],
        )
        if has_more and raw_items
        else None
    )
    return {
        "items": [
            await svc.source_out(
                db,
                row,
                location=location_map.get(row.location_id),
                agent_status=agent_statuses.get(row.location_id),
            )
            for row in rows
        ],
        "next_cursor": next_cursor,
        "has_more": has_more,
        "total": page["total"],
    }


@router.get("/dataset-sources/{source_id}", response_model=DatasetSourceOut)
async def get_source(
    source_id: uuid.UUID,
    db: AsyncSession = Depends(get_db),
    actor: User = Depends(manager),
):
    source = await access.require_source(db, source_id, actor)
    return await svc.source_out(db, source)


@router.patch("/dataset-sources/{source_id}", response_model=DatasetSourceOut)
async def patch_source(
    source_id: uuid.UUID,
    payload: DatasetSourceUpdate,
    request: Request,
    db: AsyncSession = Depends(get_db),
    actor: User = Depends(manager),
):
    source = await svc.update_source(
        db,
        source_id,
        payload,
        actor,
        api_key_id=getattr(request.state, "api_key_id", None),
    )
    await audit(db, actor, request, AuditAction.DATASET_SOURCE_UPDATE, source_id)
    await db.commit()
    return await svc.source_out(db, source)


@router.put(
    "/dataset-sources/{source_id}/external-protection", response_model=DatasetSourceOut
)
async def update_external_protection(
    source_id: uuid.UUID,
    payload: SourceExternalProtectionUpdate,
    request: Request,
    db: AsyncSession = Depends(get_db),
    actor: User = Depends(manager),
):
    from app.services import dataset_source_protection

    source = await dataset_source_protection.update(
        db,
        source_id,
        payload,
        actor,
        api_key_id=getattr(request.state, "api_key_id", None),
    )
    await audit(db, actor, request, "dataset_source.protection_update", source.id)
    await db.commit()
    return await svc.source_out(db, source)


@router.get(
    "/dataset-sources/{source_id}/lifecycle-impact",
    response_model=SourceLifecycleImpact,
)
async def lifecycle_impact(
    source_id: uuid.UUID,
    db: AsyncSession = Depends(get_db),
    actor: User = Depends(manager),
):
    from app.services.dataset_source_lifecycle import impact

    source = await access.require_source(db, source_id, actor)
    return await impact(db, source, actor)


@router.post("/dataset-sources/{source_id}/lifecycle", response_model=DatasetSourceOut)
async def source_lifecycle(
    source_id: uuid.UUID,
    payload: SourceLifecycleChange,
    request: Request,
    db: AsyncSession = Depends(get_db),
    actor: User = Depends(manager),
):
    from app.services.dataset_source_lifecycle import change

    source = await change(
        db, source_id, payload, actor, getattr(request.state, "api_key_id", None)
    )
    await audit(db, actor, request, f"dataset_source.{payload.action}", source.id)
    await db.commit()
    return await svc.source_out(db, source)


@router.get(
    "/dataset-sources/{source_id}/entries/{path_digest}/preview",
    response_class=Response,
    responses=IMAGE_RESPONSES,
)
async def read_directory_preview(
    source_id: uuid.UUID,
    path_digest: str,
    request: Request,
    db: AsyncSession = Depends(get_db),
    actor: User = Depends(manager),
):
    from app.services.directory_previews import read_preview
    from app.services.dataset_content import content_http_error
    from app.services.content_snapshot import SnapshotResponse

    if request.headers.get("range") is not None:
        raise HTTPException(416, "Range is not supported for previews")
    try:
        snapshot = await read_preview(
            db,
            source_id,
            path_digest,
            actor,
            getattr(request.state, "api_key_id", None),
        )
    except Exception as exc:
        raise content_http_error(exc) from None
    return SnapshotResponse(snapshot)


@router.post(
    "/dataset-sources/{source_id}/scans", response_model=DatasetScanOut, status_code=202
)
async def start_scan(
    source_id: uuid.UUID,
    request: Request,
    db: AsyncSession = Depends(get_db),
    actor: User = Depends(manager),
):
    try:
        run, created = await svc.start_scan(
            db, source_id, actor, api_key_id=getattr(request.state, "api_key_id", None)
        )
    except (FilesystemStorageError, ContentError) as exc:
        raise conflict(exc) from None
    await audit(db, actor, request, AuditAction.DATASET_SCAN_START, source_id)
    await db.commit()
    if created:
        from app.workers.dataset_scan import dispatch

        await dispatch(db, run.id)
    out = DatasetScanOut.model_validate(run)
    out.created = created
    return out


@router.get("/dataset-sources/{source_id}/scans", response_model=DatasetScanList)
async def list_scans(
    source_id: uuid.UUID,
    limit: int = Query(100, ge=1, le=200),
    cursor: str | None = None,
    include_total: bool | None = None,
    complete: bool | None = None,
    active_only: bool = False,
    db: AsyncSession = Depends(get_db),
    actor: User = Depends(manager),
):
    await access.require_source(db, source_id, actor)
    return await dataset_scan_data.list_scans(
        db,
        source_id,
        actor_id=actor.id,
        limit=limit,
        cursor=cursor,
        include_total=include_total,
        complete=complete,
        active_only=active_only,
    )


@router.get("/dataset-scans/{run_id}", response_model=DatasetScanOut)
async def get_scan(
    run_id: uuid.UUID,
    db: AsyncSession = Depends(get_db),
    actor: User = Depends(manager),
):
    run = await access.require_run(db, DatasetScanRun, run_id, actor)
    return run


@router.get(
    "/dataset-sources/{source_id}/active-registration",
    response_model=DatasetRegistrationOut | None,
)
async def active_registration(
    source_id: uuid.UUID,
    db: AsyncSession = Depends(get_db),
    actor: User = Depends(manager),
):
    await access.require_source(db, source_id, actor)
    return await registration_data.active_run(db, source_id)


@router.get("/dataset-scans/{run_id}/entries", response_model=DatasetScanEntryList)
async def list_entries(
    run_id: uuid.UUID,
    limit: int = Query(100, ge=1, le=200),
    cursor: str | None = None,
    include_total: bool | None = None,
    db: AsyncSession = Depends(get_db),
    actor: User = Depends(manager),
):
    await access.require_run(db, DatasetScanRun, run_id, actor)
    after_digest = None
    if cursor is not None:
        try:
            decoded = decode_cursor(cursor, expected_order=_DIGEST_ORDER)
            raw_digest = decoded.values.get("path_digest")
            if not isinstance(raw_digest, str) or not raw_digest:
                raise InvalidCursorError("cursor missing path_digest")
            after_digest = raw_digest
        except InvalidCursorError as exc:
            raise HTTPException(422, detail="Invalid pagination cursor") from exc
    page = await db.scalar(
        text(
            "SELECT yoao_assets_v1.directory_scan_entry_page_cursor("
            "CAST(:actor_id AS uuid), CAST(:run_id AS uuid), :limit, "
            ":after_digest, :include_total)"
        ),
        {
            "actor_id": actor.id,
            "run_id": run_id,
            "limit": limit,
            "after_digest": after_digest,
            "include_total": should_include_total(cursor, include_total),
        },
    )
    items = page["items"]
    has_more = bool(page["has_more"])
    next_cursor = (
        encode_cursor(
            order=_DIGEST_ORDER,
            values={"path_digest": items[-1]["path_digest"]},
            tie_id=items[-1]["path_digest"],
        )
        if has_more and items
        else None
    )
    return {
        "items": items,
        "next_cursor": next_cursor,
        "has_more": has_more,
        "total": page["total"],
    }


@router.post(
    "/dataset-scans/{run_id}/resume", response_model=DatasetScanOut, status_code=202
)
async def resume_scan(
    run_id: uuid.UUID,
    request: Request,
    db: AsyncSession = Depends(get_db),
    actor: User = Depends(manager),
):
    try:
        run = await svc.resume_scan(
            db, run_id, actor, api_key_id=getattr(request.state, "api_key_id", None)
        )
    except (FilesystemStorageError, ContentError) as exc:
        raise conflict(exc) from None
    await audit(db, actor, request, AuditAction.DATASET_SCAN_RESUME, run.source_id)
    await db.commit()
    from app.workers.dataset_scan import dispatch

    await dispatch(db, run.id)
    return run


@router.post(
    "/dataset-scans/{run_id}/entries/{path_digest}/verify",
    response_model=VerifiedScanContent,
    dependencies=[Depends(require_scopes("datasets:write"))],
)
async def verify_scan_content(
    run_id: uuid.UUID,
    path_digest: str,
    request: Request,
    db: AsyncSession = Depends(get_db),
    actor: User = Depends(manager),
):
    from app.services.dataset_content import scan_snapshot, content_http_error

    async def dataset_guard(current_db, *, lock=True):
        from app.services import dataset_source_access as access

        run = await access.require_run(current_db, DatasetScanRun, run_id, actor)
        source = await access.require_source(current_db, run.source_id, actor)
        await svc.require_dataset_write(
            current_db, source, snapshot=run.snapshot, lock=lock
        )

    try:
        await dataset_guard(db, lock=False)
        snapshot = await scan_snapshot(
            db,
            run_id,
            path_digest,
            actor,
            verify=True,
            before_io=dataset_guard,
            before_commit=dataset_guard,
            api_key_id=getattr(request.state, "api_key_id", None),
        )
    except Exception as exc:
        raise content_http_error(exc) from None
    try:
        return snapshot.public()
    finally:
        snapshot.close()


@router.get(
    "/dataset-scans/{run_id}/entries/{path_digest}/content",
    response_class=Response,
    responses=VERIFIED_IMAGE_RESPONSES,
    dependencies=[Depends(require_scopes("datasets:read"))],
)
async def read_scan_content(
    run_id: uuid.UUID,
    path_digest: str,
    request: Request,
    sha256: str = Query(pattern=r"^[0-9a-f]{64}$"),
    db: AsyncSession = Depends(get_db),
    actor: User = Depends(manager),
):
    from app.services.dataset_content import scan_snapshot, content_http_error
    from app.services.content_snapshot import SnapshotResponse

    try:
        snapshot = await scan_snapshot(
            db,
            run_id,
            path_digest,
            actor,
            expected_sha256=sha256,
            api_key_id=getattr(request.state, "api_key_id", None),
            require_range_support=request.headers.get("range") is not None,
        )
    except Exception as exc:
        raise content_http_error(exc) from None
    return SnapshotResponse(
        snapshot,
        range_header=request.headers.get("range"),
        if_range=request.headers.get("if-range"),
    )


@router.post(
    "/dataset-scans/{run_id}/entries/{path_digest}/register",
    response_model=RegisteredReferenceOut,
    dependencies=[Depends(require_scopes("datasets:write"))],
)
async def register_reference(
    run_id: uuid.UUID,
    path_digest: str,
    request: Request,
    db: AsyncSession = Depends(get_db),
    actor: User = Depends(manager),
):
    from app.services.dataset_content import content_http_error

    try:
        return await register_entry(
            db,
            run_id,
            path_digest,
            actor,
            api_key_id=getattr(request.state, "api_key_id", None),
        )
    except Exception as exc:
        raise content_http_error(exc) from None


@router.get(
    "/dataset-items/{item_id}/content",
    response_class=Response,
    responses=VERIFIED_IMAGE_RESPONSES,
    dependencies=[Depends(require_scopes("datasets:read"))],
)
async def reference_item_content(
    item_id: uuid.UUID,
    request: Request,
    sha256: str = Query(pattern=r"^[0-9a-f]{64}$"),
    db: AsyncSession = Depends(get_db),
    actor: User = Depends(manager),
):
    from app.services.dataset_references import reference_snapshot
    from app.services.dataset_content import content_http_error
    from app.services.content_snapshot import SnapshotResponse

    try:
        snapshot = await reference_snapshot(
            db,
            item_id,
            actor,
            expected_sha256=sha256,
            api_key_id=getattr(request.state, "api_key_id", None),
            scope="datasets:read",
            require_range_support=request.headers.get("range") is not None,
        )
    except Exception as exc:
        raise content_http_error(exc) from None
    return SnapshotResponse(
        snapshot,
        range_header=request.headers.get("range"),
        if_range=request.headers.get("if-range"),
    )


@router.get(
    "/dataset-scans/{scan_id}/registration",
    response_model=DatasetRegistrationOut | None,
    dependencies=[Depends(require_scopes("datasets:read"))],
)
async def get_scan_registration(
    scan_id: uuid.UUID,
    db: AsyncSession = Depends(get_db),
    actor: User = Depends(manager),
):
    await access.require_run(db, DatasetScanRun, scan_id, actor)
    return await registration_data.for_scan(db, scan_id)


async def dispatch_registration(db, run, created):
    await db.commit()
    if created:
        from app.workers.dataset_registration import dispatch

        await dispatch(db, run.id)
    return await registration_data.read_run(db, run.id)


@router.post(
    "/dataset-scans/{scan_id}/registration",
    response_model=DatasetRegistrationOut,
    status_code=202,
    dependencies=[Depends(require_scopes("datasets:write"))],
)
async def preflight_registration(
    scan_id: uuid.UUID,
    request: Request,
    db: AsyncSession = Depends(get_db),
    actor: User = Depends(manager),
):
    from app.services import dataset_registration as registration
    from app.services.dataset_content import content_http_error

    try:
        run, created = await registration.start_preflight(
            db, scan_id, actor, api_key_id=getattr(request.state, "api_key_id", None)
        )
        await audit(db, actor, request, "dataset_registration.preflight", run.id)
        return await dispatch_registration(db, run, created)
    except Exception as exc:
        raise content_http_error(exc) from None


@router.post(
    "/dataset-registrations/{registration_id}/confirm",
    response_model=DatasetRegistrationOut,
    status_code=202,
    dependencies=[Depends(require_scopes("datasets:write"))],
)
async def confirm_registration(
    registration_id: uuid.UUID,
    request: Request,
    payload: DatasetRegistrationConfirm | None = None,
    db: AsyncSession = Depends(get_db),
    actor: User = Depends(manager),
):
    from app.services import dataset_registration as registration
    from app.services.dataset_content import content_http_error

    try:
        run, created = await registration.confirm(
            db,
            registration_id,
            actor,
            api_key_id=getattr(request.state, "api_key_id", None),
            scope=payload.scope if payload else "all_safe",
            enable_periodic_sync=payload.enable_periodic_sync if payload else False,
            expected_schedule_revision=(
                payload.expected_schedule_revision if payload else None
            ),
            sync_timezone=payload.sync_timezone if payload else "UTC",
        )
        await audit(db, actor, request, "dataset_registration.confirm", run.id)
        return await dispatch_registration(db, run, created)
    except Exception as exc:
        raise content_http_error(exc) from None


@router.post(
    "/dataset-registrations/{registration_id}/resume",
    response_model=DatasetRegistrationOut,
    status_code=202,
    dependencies=[Depends(require_scopes("datasets:write"))],
)
async def resume_registration(
    registration_id: uuid.UUID,
    request: Request,
    db: AsyncSession = Depends(get_db),
    actor: User = Depends(manager),
):
    from app.services import dataset_registration as registration
    from app.services.dataset_content import content_http_error

    try:
        run = await registration.resume(
            db,
            registration_id,
            actor,
            api_key_id=getattr(request.state, "api_key_id", None),
        )
        await audit(db, actor, request, "dataset_registration.resume", run.id)
        return await dispatch_registration(db, run, True)
    except Exception as exc:
        raise content_http_error(exc) from None


@router.post(
    "/dataset-registrations/{registration_id}/entries/{path_digest}/retry",
    response_model=DatasetRegistrationOut,
    status_code=202,
    dependencies=[Depends(require_scopes("datasets:write"))],
)
async def retry_registration_entry(
    registration_id: uuid.UUID,
    path_digest: str,
    request: Request,
    db: AsyncSession = Depends(get_db),
    actor: User = Depends(manager),
):
    from app.services import dataset_registration as registration
    from app.services.dataset_content import content_http_error

    try:
        run = await registration.resume(
            db,
            registration_id,
            actor,
            api_key_id=getattr(request.state, "api_key_id", None),
            path_digest=path_digest,
        )
        await audit(db, actor, request, "dataset_registration.retry_entry", run.id)
        return await dispatch_registration(db, run, True)
    except Exception as exc:
        raise content_http_error(exc) from None


@router.get(
    "/dataset-registrations/{registration_id}/entries",
    response_model=DatasetRegistrationEntryList,
    dependencies=[Depends(require_scopes("datasets:read"))],
)
async def registration_entries(
    registration_id: uuid.UUID,
    state: Literal["pending", "ready", "registered", "unchanged", "error"]
    | None = None,
    limit: int = Query(20, ge=1, le=200),
    cursor: str | None = None,
    include_total: bool | None = None,
    db: AsyncSession = Depends(get_db),
    actor: User = Depends(manager),
):
    run = await access.require_run(db, DatasetRegistrationRun, registration_id, actor)
    after_digest = None
    if cursor is not None:
        try:
            decoded = decode_cursor(cursor, expected_order=_DIGEST_ORDER)
            raw_digest = decoded.values.get("path_digest")
            if not isinstance(raw_digest, str) or not raw_digest:
                raise InvalidCursorError("cursor missing path_digest")
            after_digest = raw_digest
        except InvalidCursorError as exc:
            raise HTTPException(422, detail="Invalid pagination cursor") from exc
    page = await registration_data.entries_page(
        db,
        run.id,
        state,
        limit,
        after_digest=after_digest,
        include_total=should_include_total(cursor, include_total),
    )
    items = page["items"]
    has_more = bool(page["has_more"])
    next_cursor = (
        encode_cursor(
            order=_DIGEST_ORDER,
            values={"path_digest": items[-1]["path_digest"]},
            tie_id=items[-1]["path_digest"],
        )
        if has_more and items
        else None
    )
    return {
        "items": items,
        "next_cursor": next_cursor,
        "has_more": has_more,
        "total": page["total"],
    }


@router.get(
    "/dataset-registrations/{registration_id}/changes",
    response_model=DatasetSourceChangeList,
    dependencies=[Depends(require_scopes("datasets:read"))],
)
async def registration_changes(
    registration_id: uuid.UUID,
    kind: Literal["added", "unchanged", "changed", "not_seen", "excluded", "unreadable"]
    | None = None,
    limit: int = Query(20, ge=1, le=200),
    cursor: str | None = None,
    include_total: bool | None = None,
    db: AsyncSession = Depends(get_db),
    actor: User = Depends(manager),
):
    from app.services import dataset_source_changes as changes

    run = await access.require_run(db, DatasetRegistrationRun, registration_id, actor)
    return await changes.page(
        db, run, kind, limit, cursor=cursor, include_total=include_total
    )


@router.get(
    "/dataset-sources/{source_id}/sync-schedule",
    response_model=SourceSyncScheduleOut | None,
)
async def get_sync_schedule(
    source_id: uuid.UUID,
    db: AsyncSession = Depends(get_db),
    actor: User = Depends(manager),
):
    await access.require_source(db, source_id, actor)
    return await registration_data.read_schedule(db, source_id)


@router.put(
    "/dataset-sources/{source_id}/sync-schedule", response_model=SourceSyncScheduleOut
)
async def configure_sync_schedule(
    source_id: uuid.UUID,
    payload: SourceSyncScheduleUpdate,
    request: Request,
    db: AsyncSession = Depends(get_db),
    actor: User = Depends(manager),
):
    from app.services import dataset_source_sync as sync

    try:
        row = await sync.configure(
            db, source_id, payload, actor, getattr(request.state, "api_key_id", None)
        )
        await audit(
            db, actor, request, "dataset_source.sync_schedule.configure", source_id
        )
        await db.commit()
        return row
    except (FilesystemStorageError, ContentError) as exc:
        raise conflict(exc) from None


@router.post(
    "/dataset-sources/{source_id}/sync-schedule/continue",
    response_model=SourceSyncScheduleOut,
)
async def continue_sync_schedule(
    source_id: uuid.UUID,
    payload: SourceSyncScheduleContinue,
    request: Request,
    db: AsyncSession = Depends(get_db),
    actor: User = Depends(manager),
):
    from app.services import dataset_source_sync as sync

    try:
        row = await sync.continue_cycle(
            db, source_id, payload, actor, getattr(request.state, "api_key_id", None)
        )
    except (FilesystemStorageError, ContentError) as exc:
        raise conflict(exc) from None
    await audit(db, actor, request, "dataset_source.sync_schedule.continue", source_id)
    await db.commit()
    return row


@router.post(
    "/dataset-registrations/{registration_id}/changes/{path_digest}/accept-revision",
    response_model=SourceRevisionResult,
)
async def accept_content_revision(
    registration_id: uuid.UUID,
    path_digest: str,
    payload: SourceRevisionAccept,
    request: Request,
    db: AsyncSession = Depends(get_db),
    actor: User = Depends(manager),
):
    from app.services.dataset_content import content_http_error

    try:
        return await accept_revision(
            db,
            registration_id,
            path_digest,
            payload,
            actor,
            api_key_id=getattr(request.state, "api_key_id", None),
        )
    except Exception as exc:
        await db.rollback()
        raise content_http_error(exc) from None


@router.post(
    "/dataset-registrations/{registration_id}/changes/{path_digest}/revalidate",
    response_model=SourceRevisionResult,
)
async def revalidate_observation(
    registration_id: uuid.UUID,
    path_digest: str,
    payload: SourceRevisionAccept,
    request: Request,
    db: AsyncSession = Depends(get_db),
    actor: User = Depends(manager),
):
    from app.services.dataset_content import content_http_error

    try:
        return await accept_revision(
            db,
            registration_id,
            path_digest,
            payload,
            actor,
            api_key_id=getattr(request.state, "api_key_id", None),
            revalidate=True,
        )
    except Exception as exc:
        await db.rollback()
        raise content_http_error(exc) from None


@router.post(
    "/dataset-registrations/{registration_id}/changes/{path_digest}/relocate",
    response_model=SourceRevisionResult,
)
async def relocate_observation(
    registration_id: uuid.UUID,
    path_digest: str,
    payload: SourceRevisionAccept,
    request: Request,
    db: AsyncSession = Depends(get_db),
    actor: User = Depends(manager),
):
    from app.services.dataset_content import content_http_error

    try:
        return await accept_revision(
            db,
            registration_id,
            path_digest,
            payload,
            actor,
            api_key_id=getattr(request.state, "api_key_id", None),
            relocate=True,
        )
    except Exception as exc:
        await db.rollback()
        raise content_http_error(exc) from None


@router.get(
    "/dataset-registrations/{registration_id}/changes/{path_digest}/move-candidates",
    response_model=SourceMoveCandidateList,
)
async def list_move_candidates(
    registration_id: uuid.UUID,
    path_digest: str,
    limit: int = Query(20, ge=1, le=200),
    cursor: str | None = None,
    include_total: bool | None = None,
    db: AsyncSession = Depends(get_db),
    actor: User = Depends(manager),
):
    from app.services import dataset_source_revisions as revisions

    run = await access.require_run(db, DatasetRegistrationRun, registration_id, actor)
    return await revisions.move_candidates(
        db, run, path_digest, limit, cursor=cursor, include_total=include_total
    )


@router.get("/dataset-sources/{source_id}/revisions", response_model=SourceRevisionList)
async def source_revision_history(
    source_id: uuid.UUID,
    path_digest: str | None = Query(None, pattern=r"^[0-9a-f]{64}$"),
    limit: int = Query(20, ge=1, le=200),
    cursor: str | None = None,
    include_total: bool | None = None,
    db: AsyncSession = Depends(get_db),
    actor: User = Depends(manager),
):
    from app.services import dataset_source_revisions as revisions

    await access.require_source(db, source_id, actor)
    return await revisions.history(
        db, source_id, path_digest, limit, cursor=cursor, include_total=include_total
    )


@router.post(
    "/dataset-sources/{source_id}/rules/preview", response_model=SourceRulesImpact
)
async def preview_source_rules(
    source_id: uuid.UUID,
    payload: SourceRulesPreview,
    request: Request,
    limit: int = Query(20, ge=1, le=200),
    cursor: str | None = None,
    include_total: bool | None = None,
    db: AsyncSession = Depends(get_db),
    actor: User = Depends(manager),
):
    from app.services import dataset_source_rules

    return await dataset_source_rules.preview(
        db,
        source_id,
        payload,
        actor,
        limit=limit,
        cursor=cursor,
        include_total=include_total,
        api_key_id=getattr(request.state, "api_key_id", None),
    )


@router.post("/dataset-sources/{source_id}/rules", response_model=DatasetSourceOut)
async def apply_source_rules(
    source_id: uuid.UUID,
    payload: SourceRulesApply,
    request: Request,
    db: AsyncSession = Depends(get_db),
    actor: User = Depends(manager),
):
    from app.services import dataset_source_rules

    source = await dataset_source_rules.apply(
        db,
        source_id,
        payload,
        actor,
        api_key_id=getattr(request.state, "api_key_id", None),
    )
    await db.commit()
    return await svc.source_out(db, source)
