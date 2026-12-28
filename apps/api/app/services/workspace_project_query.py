"""Direct SQLAlchemy queries for Workspace project lists, details, stats, and readiness."""

from __future__ import annotations

from datetime import UTC, datetime, timedelta
from typing import Any
import uuid

from fastapi import HTTPException
from sqlalchemy import and_, exists, func, or_, select, tuple_
from sqlalchemy.ext.asyncio import AsyncSession

from app.db.models.annotation import Annotation
from app.db.models.async_job import AsyncJob
from app.db.models.dataset import DatasetItem, ProjectDataset
from app.db.models.ml_backend_pool import MLBackendServicePool
from app.db.models.project import Project
from app.db.models.project_member import ProjectMember
from app.db.models.task import Task
from app.db.models.task_batch import TaskBatch
from app.db.models.user import User
from app.services.identity_contracts import IdentityBriefsUnavailable
from app.services.user_brief import resolve_briefs
from app.modules.workspace.projections import derive_classes_list
from yoao_server_core.workspace.access import (
    PROJECT_ROLES,
    ProjectAccess,
    ProjectAccessPolicyFailure,
    project_manager_access,
    project_member_access,
)
from yoao_server_core.workspace.project_query_contract import (
    PROJECT_ROW_COLUMNS,
    ProjectOwnerTransferEvidence,
)

_DEFAULT_BATCH_SUMMARY = {"total": 0, "assigned": 0, "in_review": 0}
_EXECUTABLE_BATCH_STATUSES = frozenset(
    {"active", "pre_annotated", "annotating", "reviewing", "rejected"}
)


def _actor_role(actor: Any) -> str:
    return getattr(actor.role, "value", actor.role)


def _visibility_clause(actor_id: uuid.UUID, actor_role: str):
    if actor_role == "super_admin":
        return None
    member_exists = exists(
        select(1).where(
            ProjectMember.project_id == Project.id,
            ProjectMember.user_id == actor_id,
        )
    )
    if actor_role == "project_admin":
        return or_(Project.owner_id == actor_id, member_exists)
    return member_exists


def _parse_date_filter(
    value: str | None, *, end_of_day: bool = False
) -> datetime | None:
    if not value:
        return None
    try:
        parsed = datetime.fromisoformat(value)
    except ValueError:
        raise HTTPException(
            status_code=422, detail="创建日期须为 ISO 日期或时间"
        ) from None
    if parsed.tzinfo is None:
        parsed = parsed.replace(tzinfo=UTC)
    if end_of_day and len(value) == 10:
        parsed = parsed.replace(hour=23, minute=59, second=59, microsecond=999999)
    return parsed


def _parse_uuid(value: Any) -> uuid.UUID | None:
    if value is None or value == "":
        return None
    if isinstance(value, uuid.UUID):
        return value
    return uuid.UUID(str(value))


def _list_filter_clauses(
    actor_id: uuid.UUID, actor_role: str, filters: dict[str, Any] | None
):
    clauses = []
    vis = _visibility_clause(actor_id, actor_role)
    if vis is not None:
        clauses.append(vis)

    if not filters:
        return clauses

    project_role = filters.get("project_role")
    if project_role and project_role not in PROJECT_ROLES:
        raise HTTPException(status_code=422, detail="非法项目职责")

    created_from = _parse_date_filter(filters.get("created_from"))
    created_to = _parse_date_filter(filters.get("created_to"), end_of_day=True)
    if (
        created_from is not None
        and created_to is not None
        and created_from > created_to
    ):
        raise HTTPException(status_code=422, detail="创建开始日期不能晚于结束日期")

    status = filters.get("status")
    if status:
        clauses.append(Project.status == status)

    search = filters.get("search")
    if search:
        clauses.append(Project.name.ilike(f"%{search}%"))

    type_keys = filters.get("type_key")
    if type_keys:
        clauses.append(Project.type_key.in_(list(type_keys)))

    data_types = filters.get("data_type")
    if data_types:
        clauses.append(Project.data_type.in_(list(data_types)))

    member_id = _parse_uuid(filters.get("member_id"))
    if member_id is not None:
        clauses.append(
            exists(
                select(1).where(
                    ProjectMember.project_id == Project.id,
                    ProjectMember.user_id == member_id,
                )
            )
        )

    if project_role:
        clauses.append(
            exists(
                select(1).where(
                    ProjectMember.project_id == Project.id,
                    ProjectMember.user_id == actor_id,
                    ProjectMember.role == project_role,
                )
            )
        )

    if created_from is not None:
        clauses.append(Project.created_at >= created_from)
    if created_to is not None:
        clauses.append(Project.created_at <= created_to)

    return clauses


async def _serialize_projects(
    db: AsyncSession,
    projects: list[Project],
    *,
    actor_id: uuid.UUID,
    actor_role: str,
    with_my_role: bool,
) -> list[dict[str, Any]]:
    if not projects:
        return []

    project_ids = [project.id for project in projects]
    owner_ids = list(
        {project.owner_id for project in projects if project.owner_id is not None}
    )
    pool_ids = list(
        {
            project.ml_backend_pool_id
            for project in projects
            if project.ml_backend_pool_id is not None
        }
    )

    owners: dict[str, Any] = {}
    if owner_ids:
        try:
            owners = await resolve_briefs(db, owner_ids)
        except IdentityBriefsUnavailable:
            raise HTTPException(
                status_code=503, detail="身份资料服务暂不可用"
            ) from None

    member_counts = {
        row[0]: int(row[1])
        for row in (
            await db.execute(
                select(ProjectMember.project_id, func.count())
                .where(ProjectMember.project_id.in_(project_ids))
                .group_by(ProjectMember.project_id)
            )
        ).all()
    }

    ai_counts = {
        row[0]: int(row[1])
        for row in (
            await db.execute(
                select(
                    Annotation.project_id,
                    func.count(func.distinct(Annotation.task_id)),
                )
                .where(
                    Annotation.project_id.in_(project_ids),
                    Annotation.parent_prediction_id.is_not(None),
                    Annotation.is_active.is_(True),
                )
                .group_by(Annotation.project_id)
            )
        ).all()
    }

    pool_legacy_ids: dict[uuid.UUID, uuid.UUID | None] = {}
    if pool_ids:
        pool_legacy_ids = {
            row[0]: row[1]
            for row in (
                await db.execute(
                    select(
                        MLBackendServicePool.id,
                        MLBackendServicePool.legacy_instance_id,
                    ).where(MLBackendServicePool.id.in_(pool_ids))
                )
            ).all()
        }

    my_roles: dict[uuid.UUID, str] = {}
    if with_my_role and actor_role != "super_admin":
        my_roles = {
            row[0]: getattr(row[1], "value", row[1])
            for row in (
                await db.execute(
                    select(ProjectMember.project_id, ProjectMember.role).where(
                        ProjectMember.user_id == actor_id,
                        ProjectMember.project_id.in_(project_ids),
                    )
                )
            ).all()
        }

    items: list[dict[str, Any]] = []
    for project in projects:
        row_data = {col: getattr(project, col) for col in PROJECT_ROW_COLUMNS}
        if not row_data.get("batch_summary"):
            row_data["batch_summary"] = dict(_DEFAULT_BATCH_SUMMARY)
        owner = (
            owners.get(str(project.owner_id)) if project.owner_id is not None else None
        )
        row_data["ml_backend_id"] = (
            pool_legacy_ids.get(project.ml_backend_pool_id)
            if project.ml_backend_pool_id is not None
            else None
        )
        row_data["owner_name"] = owner.name if owner is not None else None
        row_data["owner_avatar_ref"] = owner.avatar_ref if owner is not None else None
        row_data["member_count"] = member_counts.get(project.id, 0)
        row_data["ai_completed_tasks"] = ai_counts.get(project.id, 0)
        if with_my_role:
            row_data["my_project_role"] = my_roles.get(project.id)
        items.append(row_data)
    return items


async def _resolve_accessible_project(
    db: AsyncSession,
    *,
    actor_id: uuid.UUID,
    project_id: uuid.UUID,
    require_manager: bool = False,
) -> tuple[Project, ProjectAccess]:
    project = (
        await db.execute(
            select(Project)
            .where(Project.id == project_id)
            .execution_options(populate_existing=True)
        )
    ).scalar_one_or_none()
    if project is None:
        raise HTTPException(status_code=404, detail="项目不存在")

    actor = (
        await db.execute(select(User).where(User.id == actor_id))
    ).scalar_one_or_none()
    if actor is None or not actor.is_active:
        raise HTTPException(
            status_code=401,
            detail="账号已停用或不存在",
            headers={"WWW-Authenticate": "Bearer"},
        )

    platform_role = getattr(actor.role, "value", actor.role)
    try:
        access = project_manager_access(
            actor_id=actor.id,
            platform_role=platform_role,
            project_id=project.id,
            owner_id=project.owner_id,
        )
        if access is None:
            member = (
                await db.execute(
                    select(ProjectMember)
                    .where(
                        ProjectMember.project_id == project.id,
                        ProjectMember.user_id == actor.id,
                    )
                    .execution_options(populate_existing=True)
                )
            ).scalar_one_or_none()
            access = project_member_access(
                actor_id=actor.id,
                platform_role=platform_role,
                project_id=project.id,
                membership_id=member.id if member is not None else None,
                project_role=(
                    getattr(member.role, "value", member.role)
                    if member is not None
                    else None
                ),
                membership_version=member.version if member is not None else None,
            )
    except ProjectAccessPolicyFailure as error:
        raise HTTPException(
            status_code=error.status_code, detail=error.detail
        ) from None

    if require_manager and not access.is_manager:
        raise HTTPException(status_code=403, detail="仅项目负责人或超级管理员可执行")
    return project, access


async def _project_stats(
    db: AsyncSession, *, actor_id: uuid.UUID, actor_role: str
) -> dict[str, Any]:
    vis = _visibility_clause(actor_id, actor_role)
    stmt = select(
        Project.id,
        Project.total_tasks,
        Project.completed_tasks,
        Project.review_tasks,
    )
    if vis is not None:
        stmt = stmt.where(vis)
    rows = (await db.execute(stmt)).all()

    total_data = sum(int(row[1] or 0) for row in rows)
    completed = sum(int(row[2] or 0) for row in rows)
    pending_review = sum(int(row[3] or 0) for row in rows)
    result: dict[str, Any] = {
        "total_data": total_data,
        "completed": completed,
        "pending_review": pending_review,
        "ai_rate": 0.0,
        "total_annotations": 0,
        "ai_derived_annotations": 0,
        "total_data_series": [0] * 12,
        "completed_series": [0] * 12,
        "pending_review_series": [0] * 12,
        "ai_rate_series": [0.0] * 12,
    }
    if not rows:
        return result

    project_ids = [row[0] for row in rows]
    ann_totals = (
        await db.execute(
            select(
                func.count(),
                func.count().filter(Annotation.parent_prediction_id.is_not(None)),
            ).where(
                Annotation.project_id.in_(project_ids),
                Annotation.is_active.is_(True),
                Annotation.was_cancelled.is_(False),
            )
        )
    ).one()
    total_ann = int(ann_totals[0] or 0)
    ai_ann = int(ann_totals[1] or 0)
    ai_rate = round(ai_ann / total_ann * 100, 1) if total_ann else 0.0

    now = datetime.now(UTC)
    bucket_ends = [now - timedelta(days=7) * (11 - index) for index in range(12)]

    task_series_cols = []
    for end in bucket_ends:
        task_series_cols.append(func.count().filter(Task.created_at <= end))
    for end in bucket_ends:
        task_series_cols.append(
            func.count().filter(
                and_(
                    Task.status == "completed",
                    or_(
                        Task.reviewed_at <= end,
                        and_(Task.reviewed_at.is_(None), Task.updated_at <= end),
                    ),
                )
            )
        )
    for end in bucket_ends:
        task_series_cols.append(
            func.count().filter(
                and_(
                    Task.submitted_at.is_not(None),
                    Task.submitted_at <= end,
                    or_(Task.reviewed_at.is_(None), Task.reviewed_at > end),
                )
            )
        )
    task_series_row = (
        await db.execute(
            select(*task_series_cols).where(Task.project_id.in_(project_ids))
        )
    ).one()

    ann_series_cols = []
    for end in bucket_ends:
        ann_series_cols.append(func.count().filter(Annotation.created_at <= end))
    for end in bucket_ends:
        ann_series_cols.append(
            func.count().filter(
                and_(
                    Annotation.created_at <= end,
                    Annotation.parent_prediction_id.is_not(None),
                )
            )
        )
    ann_series_row = (
        await db.execute(
            select(*ann_series_cols).where(
                Annotation.project_id.in_(project_ids),
                Annotation.is_active.is_(True),
                Annotation.was_cancelled.is_(False),
            )
        )
    ).one()

    total_data_series = [int(task_series_row[i] or 0) for i in range(12)]
    completed_series = [int(task_series_row[12 + i] or 0) for i in range(12)]
    pending_review_series = [int(task_series_row[24 + i] or 0) for i in range(12)]
    ai_rate_series = [
        round(int(ann_series_row[12 + i] or 0) / int(ann_series_row[i] or 0) * 100, 1)
        if int(ann_series_row[i] or 0)
        else 0.0
        for i in range(12)
    ]

    return {
        "total_data": total_data,
        "completed": completed,
        "pending_review": pending_review,
        "ai_rate": ai_rate,
        "total_annotations": total_ann,
        "ai_derived_annotations": ai_ann,
        "total_data_series": total_data_series,
        "completed_series": completed_series,
        "pending_review_series": pending_review_series,
        "ai_rate_series": ai_rate_series,
    }


async def _project_readiness(db: AsyncSession, project: Project) -> dict[str, Any]:
    dataset_ids = list(
        (
            await db.execute(
                select(ProjectDataset.dataset_id).where(
                    ProjectDataset.project_id == project.id
                )
            )
        ).scalars()
    )
    dataset_item_count = 0
    linked_task_count = 0
    if dataset_ids:
        dataset_item_count = int(
            await db.scalar(
                select(func.count()).where(DatasetItem.dataset_id.in_(dataset_ids))
            )
            or 0
        )
        linked_task_count = int(
            await db.scalar(
                select(func.count())
                .select_from(Task)
                .where(
                    Task.project_id == project.id,
                    Task.status != "uploading",
                    Task.dataset_item_id.in_(
                        select(DatasetItem.id).where(
                            DatasetItem.dataset_id.in_(dataset_ids)
                        )
                    ),
                )
            )
            or 0
        )

    task_count = int(
        await db.scalar(
            select(func.count()).where(
                Task.project_id == project.id,
                Task.status != "uploading",
            )
        )
        or 0
    )

    job_counts = {
        getattr(row[0], "value", row[0]): int(row[1])
        for row in (
            await db.execute(
                select(AsyncJob.status, func.count())
                .where(
                    AsyncJob.project_id == project.id,
                    AsyncJob.kind == "create_tasks",
                )
                .group_by(AsyncJob.status)
            )
        ).all()
    }
    latest_job_status = await db.scalar(
        select(AsyncJob.status)
        .where(
            AsyncJob.project_id == project.id,
            AsyncJob.kind == "create_tasks",
        )
        .order_by(AsyncJob.created_at.desc(), AsyncJob.id.desc())
        .limit(1)
    )
    if latest_job_status is not None:
        latest_job_status = getattr(latest_job_status, "value", latest_job_status)

    batches = (
        await db.execute(
            select(
                TaskBatch.id,
                TaskBatch.status,
                TaskBatch.annotator_id,
                TaskBatch.reviewer_id,
            ).where(
                TaskBatch.project_id == project.id,
                TaskBatch.status != "archived",
            )
        )
    ).all()

    batch_task_counts = {
        row[0]: int(row[1])
        for row in (
            await db.execute(
                select(Task.batch_id, func.count())
                .where(
                    Task.project_id == project.id,
                    Task.status != "uploading",
                )
                .group_by(Task.batch_id)
            )
        ).all()
    }

    active_members = (
        await db.execute(
            select(ProjectMember.user_id, ProjectMember.role)
            .join(User, User.id == ProjectMember.user_id)
            .where(
                ProjectMember.project_id == project.id,
                User.is_active.is_(True),
            )
        )
    ).all()
    annotators = {
        row[0]
        for row in active_members
        if getattr(row[1], "value", row[1]) == "annotator"
    }
    reviewers = {
        row[0]
        for row in active_members
        if getattr(row[1], "value", row[1]) == "reviewer"
    }

    nonempty = sum(batch_task_counts.get(batch[0], 0) > 0 for batch in batches)
    executable = sum(
        getattr(batch[1], "value", batch[1]) in _EXECUTABLE_BATCH_STATUSES
        and batch_task_counts.get(batch[0], 0) > 0
        for batch in batches
    )
    assigned = sum(
        getattr(batch[1], "value", batch[1]) in _EXECUTABLE_BATCH_STATUSES
        and batch_task_counts.get(batch[0], 0) > 0
        and batch[2] in annotators
        and batch[3] in reviewers
        for batch in batches
    )

    return {
        "project_id": project.id,
        "guide_ready": bool((project.annotation_guide or "").strip()),
        "classes_ready": bool(derive_classes_list(project.tool_bindings)),
        "linked_dataset_count": len(dataset_ids),
        "dataset_item_count": dataset_item_count,
        "task_count": task_count,
        "linked_task_count": linked_task_count,
        "task_creation_active_jobs": job_counts.get("pending", 0)
        + job_counts.get("running", 0),
        "task_creation_failed_jobs": job_counts.get("failed", 0),
        "latest_task_creation_status": latest_job_status,
        "batch_count": len(batches),
        "nonempty_batch_count": nonempty,
        "executable_batch_count": executable,
        "assigned_batch_count": assigned,
        "active_annotator_count": len(annotators),
        "active_reviewer_count": len(reviewers),
        "activated_batch_count": executable,
    }


async def execute_project_query(
    db: AsyncSession,
    *,
    operation: str,
    actor: Any,
    target_id: uuid.UUID | None = None,
    filters: dict[str, Any] | None = None,
    pagination: dict[str, Any] | None = None,
    projection_evidence: Any = None,
) -> Any:
    """Execute Workspace project read operations directly against SQLAlchemy models."""
    actor_id = actor.id
    actor_role = _actor_role(actor)

    if operation in ("list_projects", "query_projects"):
        clauses = _list_filter_clauses(actor_id, actor_role, filters)
        is_query = operation == "query_projects"
        total: int | None = None
        if is_query:
            page = pagination or {}
            limit = int(page.get("limit", 50))
            include_total = bool(page.get("include_total", True))
            after = page.get("after")
            if include_total:
                total = int(
                    await db.scalar(
                        select(func.count()).select_from(Project).where(*clauses)
                    )
                    or 0
                )
            row_clauses = list(clauses)
            if after is not None:
                after_ts = datetime.fromisoformat(
                    str(after["created_at"]).replace("Z", "+00:00")
                )
                after_id = _parse_uuid(after["id"])
                row_clauses.append(
                    tuple_(Project.created_at, Project.id) < (after_ts, after_id)
                )
            rows = list(
                (
                    await db.execute(
                        select(Project)
                        .where(*row_clauses)
                        .order_by(Project.created_at.desc(), Project.id.desc())
                        .limit(limit + 1)
                    )
                ).scalars()
            )
            has_more = len(rows) > limit
            rows = rows[:limit]
            items = await _serialize_projects(
                db,
                rows,
                actor_id=actor_id,
                actor_role=actor_role,
                with_my_role=True,
            )
            return {"items": items, "has_more": has_more, "total": total}

        rows = list(
            (
                await db.execute(
                    select(Project)
                    .where(*clauses)
                    .order_by(Project.created_at.desc(), Project.id.desc())
                )
            ).scalars()
        )
        return await _serialize_projects(
            db,
            rows,
            actor_id=actor_id,
            actor_role=actor_role,
            with_my_role=True,
        )

    if operation == "get_project":
        assert target_id is not None
        project, _ = await _resolve_accessible_project(
            db, actor_id=actor_id, project_id=target_id
        )
        return (
            await _serialize_projects(
                db,
                [project],
                actor_id=actor_id,
                actor_role=actor_role,
                with_my_role=True,
            )
        )[0]

    if operation == "project_readiness":
        assert target_id is not None
        project, _ = await _resolve_accessible_project(
            db, actor_id=actor_id, project_id=target_id, require_manager=True
        )
        return await _project_readiness(db, project)

    if operation == "require_project_manager":
        assert target_id is not None
        project, _ = await _resolve_accessible_project(
            db, actor_id=actor_id, project_id=target_id, require_manager=True
        )
        return {"project_id": project.id}

    if operation == "require_project_visible":
        assert target_id is not None
        project, _ = await _resolve_accessible_project(
            db, actor_id=actor_id, project_id=target_id
        )
        return {"project_id": project.id}

    if operation == "get_project_access":
        assert target_id is not None
        _, access = await _resolve_accessible_project(
            db, actor_id=actor_id, project_id=target_id
        )
        return {
            "project_id": access.project_id,
            "user_id": access.user_id,
            "platform_role": access.platform_role,
            "project_role": access.project_role,
            "membership_id": access.membership_id,
            "membership_version": access.membership_version,
            "access_kind": access.access_kind,
            "is_manager": access.is_manager,
            "capabilities": sorted(access.capabilities),
        }

    if operation == "project_stats":
        return await _project_stats(db, actor_id=actor_id, actor_role=actor_role)

    if operation == "get_project_projection":
        assert target_id is not None
        project = (
            await db.execute(
                select(Project)
                .where(Project.id == target_id)
                .execution_options(populate_existing=True)
            )
        ).scalar_one_or_none()
        if project is None:
            raise HTTPException(status_code=404, detail="项目不存在")
        return (
            await _serialize_projects(
                db,
                [project],
                actor_id=actor_id,
                actor_role=actor_role,
                with_my_role=False,
            )
        )[0]

    if operation == "search_projects":
        search_filters = filters or {}
        query_text = str(search_filters.get("q") or "")
        limit = int(search_filters.get("limit", 5))
        clauses = [Project.name.ilike(f"%{query_text}%")]
        vis = _visibility_clause(actor_id, actor_role)
        if vis is not None:
            clauses.append(vis)
        rows = (
            await db.execute(
                select(
                    Project.id,
                    Project.display_id,
                    Project.name,
                    Project.type_key,
                    Project.data_type,
                    Project.type_label,
                )
                .where(*clauses)
                .order_by(Project.updated_at.desc())
                .limit(limit)
            )
        ).all()
        return [
            {
                "id": str(row[0]),
                "display_id": row[1],
                "name": row[2],
                "type_key": row[3],
                "data_type": row[4],
                "type_label": row[5],
            }
            for row in rows
        ]

    raise HTTPException(status_code=503, detail="项目查询服务暂不可用")


async def prepare_transfer_projection(
    db: AsyncSession, *, actor: Any, transfer: Any
) -> ProjectOwnerTransferEvidence:
    """Confirm the transferred project row exists before postcommit hydration."""
    with db.no_autoflush:
        exists_id = await db.scalar(
            select(Project.id).where(Project.id == transfer.project_id)
        )
    if exists_id is None:
        raise HTTPException(status_code=404, detail="项目不存在")
    return ProjectOwnerTransferEvidence(
        source="owner_transfer",
        operation_id=transfer.operation_id,
        new_owner_id=transfer.new_owner_id,
    )
