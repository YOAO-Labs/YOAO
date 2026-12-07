"""Global training discovery without widening project authority."""

import uuid
from typing import Literal

from fastapi import APIRouter, Depends, HTTPException, Query
from sqlalchemy import func, or_, select
from sqlalchemy.ext.asyncio import AsyncSession
from sqlalchemy.orm import aliased, defer

from app.core.cursor import (
    CREATED_ID_DESC_ORDER,
    CursorSortField,
    InvalidCursorError,
    decode_created_uuid_cursor,
    decode_cursor_raw,
    encode_created_cursor,
    encode_cursor,
    keyset_after,
    parse_cursor_datetime,
    parse_cursor_uuid,
    should_include_total,
    slice_cursor_page,
)
from app.db.enums import MANAGER_PLATFORM_ROLES
from app.db.models.project import Project
from app.deps import get_current_user, get_db, require_roles, require_scopes
from app.schemas.training_hub import (
    TrainingHubCatalog,
    TrainingProjectPage,
    TrainingQueuePage,
)
from app.schemas.training_run import FrameworkId, TrainingRunOut
from app.services import training_runs as service
from app.services import training_adapters as adapters
from app.services.training_dataset_data import dataset_lineage_row
from app.services.training_run_data import run_summary_row
from app.services.project_aggregates import managed_project_scope_clause
from app.services.identity_contracts import IdentityActorFacts
from app.services.workspace_read_relations import project_facts, project_rows

router = APIRouter(
    prefix="/training",
    dependencies=[
        Depends(require_roles(*sorted(MANAGER_PLATFORM_ROLES))),
        Depends(require_scopes("annotations:read", "datasets:read")),
    ],
)


def project_scope(user: IdentityActorFacts, project_id_column):
    predicate = managed_project_scope_clause(user, project_id_column)
    return [] if predicate is None else [predicate]


@router.get("/catalog", response_model=TrainingHubCatalog)
async def catalog(db: AsyncSession = Depends(get_db)):
    return await service.build_catalog_response(db, include_policy_digests=False)


def preparation_reason(project):
    if (project.data_type or "image") != "image":
        return "当前支持图片矩形框检测和单多边形实例分割训练"
    for tool in ("bbox", "region"):
        binding = (project.tool_bindings or {}).get(tool, {})
        classes = binding.get("classes", []) if binding.get("enabled") else []
        names = [
            item.get("name") if isinstance(item, dict) else item for item in classes
        ]
        if (
            names
            and all(isinstance(name, str) and name.strip() for name in names)
            and len(set(names)) == len(names)
        ):
            return None
    return "请先启用矩形框或 region 多边形，并配置不重复的类别"


_PROJECT_ORDER = (
    CursorSortField("updated_at", "desc"),
    CursorSortField("id", "asc"),
)


def _decode_project_cursor(cursor: str):
    try:
        decoded = decode_cursor_raw(cursor, expected_order=_PROJECT_ORDER)
        ts = parse_cursor_datetime(decoded.values.get("updated_at"))
        if ts.utcoffset() is None:
            raise InvalidCursorError("cursor datetime missing timezone")
        row_id = parse_cursor_uuid(decoded.tie_id)
    except InvalidCursorError as exc:
        raise HTTPException(
            status_code=422, detail="Invalid pagination cursor"
        ) from exc
    return ts, row_id


@router.get("/projects", response_model=TrainingProjectPage)
async def projects(
    search: str = Query("", max_length=120),
    limit: int = Query(20, ge=1, le=100),
    cursor: str | None = Query(None, max_length=1000),
    include_total: bool | None = Query(None),
    user: IdentityActorFacts = Depends(get_current_user),
    db: AsyncSession = Depends(get_db),
):
    after_project = _decode_project_cursor(cursor) if cursor is not None else None
    count_projects = aliased(Project, project_facts(), adapt_on_names=True)
    count_predicates = project_scope(user, count_projects.id)
    search_value = None
    if search.strip():
        escaped = (
            search.strip().replace("\\", "\\\\").replace("%", "\\%").replace("_", "\\_")
        )
        search_value = f"%{escaped}%"
        count_predicates.append(
            or_(
                count_projects.name.ilike(search_value, escape="\\"),
                count_projects.display_id.ilike(search_value, escape="\\"),
            )
        )
    total = (
        await db.scalar(
            select(func.count()).select_from(count_projects).where(*count_predicates)
        )
        if should_include_total(cursor, include_total)
        else None
    )

    project = aliased(Project, project_rows(), adapt_on_names=True)
    project_predicates = project_scope(user, project.id)
    if search_value is not None:
        project_predicates.append(
            or_(
                project.name.ilike(search_value, escape="\\"),
                project.display_id.ilike(search_value, escape="\\"),
            )
        )
    if after_project is not None:
        after_updated_at, after_id = after_project
        project_predicates.append(
            keyset_after(
                [(project.updated_at, after_updated_at, "desc", False)],
                project.id,
                after_id,
                tie_direction="asc",
            )
        )
    dataset = dataset_lineage_row.c
    run = run_summary_row.c
    ready_count = (
        select(func.count())
        .where(
            dataset.project_id == project.id,
            dataset.status == "ready",
            dataset.package_sha256.is_not(None),
        )
        .correlate(project)
        .scalar_subquery()
    )
    active_count = (
        select(func.count())
        .where(
            run.project_id == project.id,
            run.status.in_(service.ACTIVE),
        )
        .correlate(project)
        .scalar_subquery()
    )
    rows = (
        await db.execute(
            select(project, ready_count, active_count)
            .options(defer(project.annotation_guide), defer(project.guide_assets))
            .where(*project_predicates)
            .order_by(project.updated_at.desc(), project.id.asc())
            .limit(limit + 1)
        )
    ).all()
    page = slice_cursor_page(
        rows,
        limit,
        lambda row: encode_cursor(
            order=_PROJECT_ORDER,
            values={"updated_at": row[0].updated_at},
            tie_id=row[0].id,
        ),
    )
    return {
        "total": total,
        "next_cursor": page.next_cursor,
        "has_more": page.has_more,
        "items": [
            {
                "id": item.id,
                "name": item.name,
                "display_id": item.display_id,
                "data_type": item.data_type or "image",
                "status": item.status,
                "can_prepare_dataset": preparation_reason(item) is None,
                "preparation_reason": preparation_reason(item),
                "ready_dataset_count": ready,
                "active_run_count": active,
            }
            for item, ready, active in page.items
        ],
    }


@router.get("/runs", response_model=TrainingQueuePage)
async def runs(
    state: Literal["all", "active", "finished", "failed"] = "active",
    project_id: uuid.UUID | None = None,
    framework: FrameworkId | None = None,
    limit: int = Query(20, ge=1, le=100),
    cursor: str | None = Query(None, max_length=1000),
    include_total: bool | None = Query(None),
    user: IdentityActorFacts = Depends(get_current_user),
    db: AsyncSession = Depends(get_db),
):
    after_run = decode_created_uuid_cursor(cursor) if cursor is not None else None
    if framework is not None:
        await adapters.ensure_known_framework(db, framework)
    await service.observe_all_lost(db)
    run = run_summary_row.c
    counts_projects = project_facts()
    count_predicates = project_scope(user, counts_projects.c.id)
    if project_id:
        count_predicates.append(counts_projects.c.id == project_id)
    if framework:
        count_predicates.append(run.config["framework"].astext == framework)
    counts = dict(
        (
            await db.execute(
                select(run.status, func.count())
                .select_from(run_summary_row)
                .join(counts_projects, counts_projects.c.id == run.project_id)
                .where(*count_predicates)
                .group_by(run.status)
            )
        ).all()
    )
    summary = {
        "active": sum(counts.get(key, 0) for key in service.ACTIVE),
        "queued": counts.get("queued", 0),
        "running": sum(counts.get(key, 0) for key in service.ACTIVE - {"queued"}),
        **{key: counts.get(key, 0) for key in ("succeeded", "failed", "cancelled")},
    }
    run_projects = project_facts()
    run_predicates = project_scope(user, run_projects.c.id)
    if project_id:
        run_predicates.append(run_projects.c.id == project_id)
    if framework:
        run_predicates.append(run.config["framework"].astext == framework)
    if state == "active":
        run_predicates.append(run.status.in_(service.ACTIVE))
    elif state == "finished":
        run_predicates.append(run.status.in_(service.TERMINAL))
    elif state == "failed":
        run_predicates.append(run.status.in_({"failed", "lost"}))
    statement = (
        select(
            run_summary_row,
            run_projects.c.name.label("project_name"),
            run_projects.c.display_id.label("project_display_id"),
        )
        .join_from(run_summary_row, run_projects, run_projects.c.id == run.project_id)
        .where(*run_predicates)
    )
    total = (
        await db.scalar(select(func.count()).select_from(statement.subquery()))
        if should_include_total(cursor, include_total)
        else None
    )
    page_stmt = statement
    if after_run is not None:
        after_created_at, after_id = after_run
        page_stmt = page_stmt.where(
            keyset_after(
                [(run.created_at, after_created_at, "desc", False)],
                run.id,
                after_id,
                tie_direction="desc",
            )
        )
    rows = (
        (
            await db.execute(
                page_stmt.order_by(run.created_at.desc(), run.id.desc()).limit(
                    limit + 1
                )
            )
        )
        .mappings()
        .all()
    )
    page = slice_cursor_page(
        rows,
        limit,
        lambda row: encode_created_cursor(
            row["created_at"], row["id"], order=CREATED_ID_DESC_ORDER
        ),
    )
    return {
        "total": total,
        "next_cursor": page.next_cursor,
        "has_more": page.has_more,
        "counts": summary,
        "items": [
            {
                "run": TrainingRunOut.model_validate(row),
                "project_name": row["project_name"],
                "project_display_id": row["project_display_id"],
            }
            for row in page.items
        ],
    }
