"""Project-authorized, bounded inspection of immutable training data."""

import uuid
from typing import Literal

from fastapi import APIRouter, Depends, HTTPException, Query
from fastapi.responses import StreamingResponse
from sqlalchemy.ext.asyncio import AsyncSession
from starlette.background import BackgroundTask

from app.core.cursor import (
    CursorSortField,
    InvalidCursorError,
    decode_cursor_raw,
    encode_cursor,
    parse_cursor_int,
    parse_cursor_uuid,
    should_include_total,
    slice_cursor_page,
)
from app.services.project_write_guard import lock_project_manager
from app.db.models.project import Project
from app.deps import get_current_user, get_db, require_project_owner, require_scopes
from app.schemas.training_dataset_analysis import (
    TrainingDatasetInsightOverview,
    TrainingDatasetClassPage,
    TrainingDatasetSamplePage,
    TrainingDatasetSampleDetail,
    TrainingDatasetInsightComparison,
    TrainingDatasetFrozenMask,
)
from app.services import training_dataset_analysis as service
from app.services import training_dataset_data as data
from app.services import training_dataset_storage, training_storage_io
from app.services.training_dataset_bridge import TrainingDatasetError
from app.services.identity_contracts import IdentityActorFacts

router = APIRouter(
    prefix="/projects/{project_id}/training-datasets/{version_id}/insights",
    dependencies=[Depends(require_scopes("annotations:read", "datasets:read"))],
)


async def authorized_analysis(db, project, user, version_id):
    result = await service.ensure_analysis(db, project.id, version_id)
    await lock_project_manager(db, user.id, project.id)
    return result


def comparison_result(baseline, target):
    try:
        return service.compare(baseline.summary, target.summary)
    except TrainingDatasetError as exc:
        raise HTTPException(
            status_code=exc.status_code, detail={"code": exc.code, "message": str(exc)}
        ) from exc


@router.get("", response_model=TrainingDatasetInsightOverview)
async def overview(
    version_id: uuid.UUID,
    project: Project = Depends(require_project_owner),
    user: IdentityActorFacts = Depends(get_current_user),
    db: AsyncSession = Depends(get_db),
):
    version, analysis, manifest_digest = await authorized_analysis(
        db, project, user, version_id
    )
    return {
        **analysis.summary["overview"],
        "version_id": version.id,
        "schema_version": service.ANALYSIS_SCHEMA,
        "input_digest": analysis.input_digest,
        "snapshot_digest": version.snapshot_digest,
        "manifest_digest": manifest_digest,
        "media": await service.media_observations(db, version.id),
    }


_CLASS_INDEX_ORDER = (CursorSortField("index", "asc"),)
_SAMPLE_TASK_ORDER = (CursorSortField("task_id", "asc"),)
_LABEL_ORDINAL_ORDER = (CursorSortField("ordinal", "asc"),)


def _class_order(order_by: str, split: str | None) -> str | tuple[CursorSortField, ...]:
    if order_by == "index":
        return _CLASS_INDEX_ORDER
    return f"{order_by}:{split or 'all'}:desc,index:asc"


def _decode_class_cursor(cursor: str, order_by: str, split: str | None):
    expected = _class_order(order_by, split)
    try:
        decoded = decode_cursor_raw(cursor, expected_order=expected)
        idx = parse_cursor_int(decoded.tie_id)
        if idx < 0:
            raise InvalidCursorError("invalid class index")
        if order_by == "index":
            val_idx = parse_cursor_int(decoded.values.get("index"))
            if val_idx != idx:
                raise InvalidCursorError("class index mismatch")
            return (idx,)
        count = parse_cursor_int(decoded.values.get("count"))
        if count < 0:
            raise InvalidCursorError("invalid class count")
        return (count, idx)
    except InvalidCursorError as exc:
        raise HTTPException(
            status_code=422, detail="Invalid pagination cursor"
        ) from exc


def _decode_sample_cursor(cursor: str) -> uuid.UUID:
    try:
        decoded = decode_cursor_raw(cursor, expected_order=_SAMPLE_TASK_ORDER)
        return parse_cursor_uuid(decoded.tie_id)
    except InvalidCursorError as exc:
        raise HTTPException(
            status_code=422, detail="Invalid pagination cursor"
        ) from exc


def _decode_label_cursor(cursor: str) -> int:
    try:
        decoded = decode_cursor_raw(cursor, expected_order=_LABEL_ORDINAL_ORDER)
        ordinal = parse_cursor_int(decoded.values.get("ordinal"))
        tie = parse_cursor_int(decoded.tie_id)
        if ordinal < 0 or tie != ordinal:
            raise InvalidCursorError("invalid label ordinal")
        return ordinal
    except InvalidCursorError as exc:
        raise HTTPException(
            status_code=422, detail="Invalid pagination cursor"
        ) from exc


@router.get("/classes", response_model=TrainingDatasetClassPage)
async def classes(
    version_id: uuid.UUID,
    project: Project = Depends(require_project_owner),
    user: IdentityActorFacts = Depends(get_current_user),
    db: AsyncSession = Depends(get_db),
    limit: int = Query(25, ge=1, le=100),
    cursor: str | None = Query(None, max_length=1000),
    include_total: bool | None = Query(None),
    search: str = Query("", max_length=200),
    class_index: int | None = Query(None, ge=0),
    order_by: Literal["index", "instances", "images"] = "index",
    split: Literal["train", "val"] | None = None,
):
    after_key = (
        _decode_class_cursor(cursor, order_by, split) if cursor is not None else None
    )
    _, analysis, _ = await authorized_analysis(db, project, user, version_id)
    values = [
        row
        for row in analysis.summary["classes"]
        if search.casefold() in row["name"].casefold()
        and (class_index is None or row["index"] == class_index)
    ]
    scopes = [split] if split else ["train", "val"]
    if order_by != "index":
        values.sort(
            key=lambda row: (
                -sum(row[f"{scope}_{order_by}"] for scope in scopes),
                row["index"],
            )
        )
    else:
        values.sort(key=lambda row: row["index"])
    total = len(values) if should_include_total(cursor, include_total) else None
    if after_key is not None:
        if order_by == "index":
            (after_idx,) = after_key
            filtered = [row for row in values if row["index"] > after_idx]
        else:
            after_count, after_idx = after_key
            filtered = [
                row
                for row in values
                if (
                    (c := sum(row[f"{scope}_{order_by}"] for scope in scopes))
                    < after_count
                    or (c == after_count and row["index"] > after_idx)
                )
            ]
    else:
        filtered = values
    order_token = _class_order(order_by, split)
    page = slice_cursor_page(
        filtered,
        limit,
        lambda row: encode_cursor(
            order=order_token,
            values=(
                {"index": row["index"]}
                if order_by == "index"
                else {"count": sum(row[f"{scope}_{order_by}"] for scope in scopes)}
            ),
            tie_id=row["index"],
        ),
    )
    return {
        "items": page.items,
        "next_cursor": page.next_cursor,
        "has_more": page.has_more,
        "total": total,
        "order_by": order_by,
        "split": split,
    }


@router.get("/compare", response_model=TrainingDatasetInsightComparison)
async def comparison(
    version_id: uuid.UUID,
    baseline_id: uuid.UUID,
    project: Project = Depends(require_project_owner),
    user: IdentityActorFacts = Depends(get_current_user),
    db: AsyncSession = Depends(get_db),
):
    _, target, _ = await authorized_analysis(db, project, user, version_id)
    _, baseline, _ = await authorized_analysis(db, project, user, baseline_id)
    result = comparison_result(baseline, target)
    result.pop("changes")
    return {**result, "baseline_id": baseline_id, "version_id": version_id}


@router.get("/samples", response_model=TrainingDatasetSamplePage)
async def samples(
    version_id: uuid.UUID,
    project: Project = Depends(require_project_owner),
    user: IdentityActorFacts = Depends(get_current_user),
    db: AsyncSession = Depends(get_db),
    limit: int = Query(25, ge=1, le=100),
    cursor: str | None = Query(None, max_length=1000),
    include_total: bool | None = Query(None),
    split: Literal["train", "val"] | None = None,
    class_index: int | None = Query(None, ge=0),
    content_sha256: str | None = Query(None, pattern=r"^[a-f0-9]{64}$"),
    kind: Literal["all", "positive", "negative", "excluded", "unavailable"] = "all",
    baseline_id: uuid.UUID | None = None,
    change: Literal[
        "all",
        "added",
        "removed",
        "labels_changed",
        "split_changed",
        "multiplicity_changed",
        "task_ids_changed",
        "reintroduced",
        "unchanged",
        "unknown",
        "source_relation_changed",
        "source_evidence_updated",
        "source_unknown",
    ] = "all",
):
    after_task_id = _decode_sample_cursor(cursor) if cursor is not None else None
    _, target, _ = await authorized_analysis(db, project, user, version_id)
    source_id, source = version_id, target
    selected_contents = None
    if change != "all":
        if baseline_id is None:
            raise HTTPException(status_code=422, detail="变化筛选需要选择基线版本")
        _, baseline, _ = await authorized_analysis(db, project, user, baseline_id)
        selected_contents = comparison_result(baseline, target)["changes"][change]
        if change == "removed":
            source_id, source = baseline_id, baseline
    elif baseline_id:
        _, baseline, _ = await authorized_analysis(db, project, user, baseline_id)
        comparison_result(baseline, target)
    if class_index is not None and class_index >= len(source.summary["classes"]):
        raise HTTPException(status_code=422, detail="类别索引不属于当前样本版本")
    total, items, has_more = await service.sample_page(
        db,
        source_id,
        source.input_digest,
        limit=limit,
        after_task_id=after_task_id,
        include_total=should_include_total(cursor, include_total),
        split=split,
        class_index=class_index,
        content_sha256=content_sha256,
        kind=kind,
        selected_contents=selected_contents,
    )
    next_cursor = (
        encode_cursor(
            order=_SAMPLE_TASK_ORDER,
            values={},
            tie_id=items[-1]["task_id"],
        )
        if has_more and items
        else None
    )
    return {
        "source_version_id": source_id,
        "items": items,
        "next_cursor": next_cursor,
        "has_more": has_more,
        "total": total,
    }


async def sample_row(db, version_id, task_id):
    row = await service.read_sample(db, version_id, task_id)
    if not row:
        raise HTTPException(status_code=404, detail="样本不属于该冻结版本")
    return row


@router.get("/samples/{task_id}", response_model=TrainingDatasetSampleDetail)
async def sample_detail(
    version_id: uuid.UUID,
    task_id: uuid.UUID,
    project: Project = Depends(require_project_owner),
    user: IdentityActorFacts = Depends(get_current_user),
    db: AsyncSession = Depends(get_db),
    limit: int = Query(500, ge=1, le=1000),
    cursor: str | None = Query(None, max_length=1000),
    include_total: bool | None = Query(None),
):
    after_ordinal = _decode_label_cursor(cursor) if cursor is not None else None
    version, _, _ = await authorized_analysis(db, project, user, version_id)
    row = await sample_row(db, version_id, task_id)
    evidence = await data.read_sample_evidence(db, project.id, version_id, task_id)
    if evidence is None:
        raise HTTPException(status_code=404, detail="数据版本已删除")
    from app.services.training_dataset_sources import frozen_source_evidence

    member = evidence["manifest_member"]
    if member is None and row.included:
        raise HTTPException(status_code=409, detail="冻结清单缺少该成员")
    frozen = (
        {"managed_original_contract": evidence["contract"]}
        if evidence["contract_present"]
        else {}
    )
    try:
        lineage = (
            frozen_source_evidence(
                frozen,
                evidence["manifest"],
                member,
                evidence["original_member"],
                version.snapshot_digest,
            )
            if member is not None
            else {
                "status": "unrecorded",
                "reasons": ["not_in_package"],
                "evidence": None,
                "kind": "unknown",
                "managed_evidence": None,
            }
        )
    except ValueError as exc:
        raise HTTPException(status_code=409, detail="冻结来源证据不可用") from exc
    start_idx = after_ordinal + 1 if after_ordinal is not None else 0
    indexed_labels = [
        (idx, label)
        for idx, label in enumerate(
            row.labels[start_idx : start_idx + limit + 1], start=start_idx
        )
    ]
    page = slice_cursor_page(
        indexed_labels,
        limit,
        lambda pair: encode_cursor(
            order=_LABEL_ORDINAL_ORDER,
            values={"ordinal": pair[0]},
            tie_id=pair[0],
        ),
    )
    return {
        "sample": row,
        "labels": [label for _, label in page.items],
        "next_cursor": page.next_cursor,
        "has_more": page.has_more,
        "total": row.instances if should_include_total(cursor, include_total) else None,
        "source_lineage": lineage,
    }


@router.get(
    "/samples/{task_id}/masks/{annotation_id}", response_model=TrainingDatasetFrozenMask
)
async def sample_mask(
    version_id: uuid.UUID,
    task_id: uuid.UUID,
    annotation_id: uuid.UUID,
    project: Project = Depends(require_project_owner),
    user: IdentityActorFacts = Depends(get_current_user),
    db: AsyncSession = Depends(get_db),
):
    version, _, _ = await authorized_analysis(db, project, user, version_id)
    if not await data.hold_version(db, version_id, project.id):
        raise HTTPException(status_code=404, detail="数据版本已删除")
    row = await sample_row(db, version_id, task_id)
    try:
        storage_owner = training_dataset_storage.resolve(version)
        return await training_storage_io.read(
            db,
            storage_owner,
            "training_dataset_mask",
            lambda bound: service.read_instance_mask(
                project.id, version, row, annotation_id, transport=bound
            ),
            object_key=storage_owner.key(f"masks/{row.task_id}.json"),
            sha256=row.label_sha256,
        )
    except TrainingDatasetError as exc:
        raise HTTPException(
            status_code=exc.status_code, detail={"code": exc.code, "message": str(exc)}
        ) from exc


@router.get(
    "/samples/{task_id}/media",
    response_class=StreamingResponse,
    responses={
        200: {
            "content": {
                "application/octet-stream": {
                    "schema": {"type": "string", "format": "binary"}
                },
                "image/png": {"schema": {"type": "string", "format": "binary"}},
            }
        }
    },
)
async def sample_media(
    version_id: uuid.UUID,
    task_id: uuid.UUID,
    project: Project = Depends(require_project_owner),
    user: IdentityActorFacts = Depends(get_current_user),
    db: AsyncSession = Depends(get_db),
    preview: bool = False,
):
    version, _, _ = await authorized_analysis(db, project, user, version_id)
    if not await data.hold_version(db, version_id, project.id):
        raise HTTPException(status_code=404, detail="数据版本已删除")
    row = await sample_row(db, version_id, task_id)
    if not row.included:
        raise HTTPException(
            status_code=409, detail="该任务未纳入训练包，没有可读取的冻结成员媒体"
        )
    try:
        storage_owner = training_dataset_storage.resolve(version)
        source, content_type = await training_storage_io.read(
            db,
            storage_owner,
            "training_dataset_media",
            lambda bound: service.read_media(
                project.id, version, row, preview=preview, transport=bound
            ),
            object_key=storage_owner.key(f"media/{row.task_id}"),
            sha256=row.sha256,
            size_bytes=row.size_bytes,
            close_result=lambda result: result[0].close(),
        )
    except TrainingDatasetError as exc:
        await service.record_media_observation(db, row, error_code=exc.code)
        raise HTTPException(
            status_code=exc.status_code, detail={"code": exc.code, "message": str(exc)}
        ) from exc
    try:
        await service.record_media_observation(db, row)
    except BaseException:
        source.close()
        raise
    return StreamingResponse(
        service.stream_media(source),
        media_type=content_type,
        headers={"Cache-Control": "no-store", "X-Frozen-Media-SHA256": row.sha256},
        background=BackgroundTask(source.close),
    )
