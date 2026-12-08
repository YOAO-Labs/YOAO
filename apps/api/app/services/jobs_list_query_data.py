"""Direct SQLAlchemy queries for async-job list pagination and counting."""

from __future__ import annotations

import uuid
from datetime import datetime
from typing import Any, Protocol

from sqlalchemy import and_, exists, func, literal, or_, select, tuple_, union

from app.db.models.project import Project
from app.db.models.project_member import ProjectMember
from app.db.models.user import User
from app.modules.jobs.async_job_list_query_contract import AsyncJobListQuery
from app.services.jobs_domain_query_data import dataset_job_visible_clause

_VALID_PLATFORM_ROLES = ("super_admin", "project_admin", "employee", "viewer")
_VALID_MEMBER_ROLES = ("annotator", "reviewer", "viewer")
_DATASET_JOB_KINDS = (
    "dataset_scan",
    "dataset_registration",
    "dataset_quality",
    "dataset_quality_review",
)
_PLATFORM_STORAGE_KINDS = (
    "storage_usage",
    "managed_original_verification",
    "managed_original_reclaim",
    "managed_reference_reconciliation",
    "storage_migration_inventory",
    "storage_migration_copy",
)
_SEARCH_PAYLOAD_KEYS = (
    "prompt",
    "batch_display_id",
    "task_display_id",
    "model_key",
    "ml_backend_name",
    "error_type",
)


class JobsListQuerySession(Protocol):
    async def execute(self, statement, params=None) -> Any: ...


class JobsListQueryPostgresData:
    """Query async-job list pages and totals directly via SQLAlchemy."""

    def __init__(self, session: JobsListQuerySession, async_job_model):
        self.session = session
        self.async_job_model = async_job_model

    def _filtered_statement(
        self,
        query: AsyncJobListQuery,
        *,
        include_platform_storage: bool = False,
        include_dataset_jobs: bool = False,
    ):
        job = self.async_job_model
        actor_id = query.actor_id
        platform_role = query.platform_role
        scope_project_id = func.coalesce(job.project_id, job.retained_project_id)

        workspace_projects = (
            select(
                Project.id.label("project_id"),
                Project.owner_id.label("owner_id"),
            )
            .outerjoin(
                ProjectMember,
                and_(
                    ProjectMember.project_id == Project.id,
                    ProjectMember.user_id == actor_id,
                ),
            )
            .where(
                or_(
                    literal(platform_role == "super_admin"),
                    and_(
                        literal(platform_role == "project_admin"),
                        Project.owner_id == actor_id,
                    ),
                    ProjectMember.user_id.is_not(None),
                )
            )
            .cte("workspace_projects")
        )

        current_actor_facts = (
            select(
                User.id.label("actor_id"),
                User.role.label("platform_role"),
                User.is_active.label("is_active"),
            )
            .where(User.id == actor_id)
            .cte("current_actor_facts")
        )

        valid_memberships = (
            select(
                ProjectMember.project_id.label("project_id"),
                ProjectMember.role.label("member_role"),
            )
            .join(
                current_actor_facts,
                current_actor_facts.c.actor_id == actor_id,
            )
            .where(
                ProjectMember.user_id == actor_id,
                literal(platform_role in _VALID_PLATFORM_ROLES),
                current_actor_facts.c.is_active.is_(True),
                current_actor_facts.c.platform_role.in_(_VALID_PLATFORM_ROLES),
                ProjectMember.role.in_(_VALID_MEMBER_ROLES),
                or_(
                    current_actor_facts.c.platform_role != "viewer",
                    ProjectMember.role == "viewer",
                ),
            )
            .cte("valid_memberships")
        )

        visible_projects = union(
            select(valid_memberships.c.project_id.label("project_id")),
            select(workspace_projects.c.project_id.label("project_id")).where(
                literal(platform_role == "project_admin"),
                workspace_projects.c.owner_id == actor_id,
            ),
        ).cte("visible_projects")

        export_projects = union(
            select(valid_memberships.c.project_id.label("project_id")).where(
                valid_memberships.c.member_role == "reviewer"
            ),
            select(workspace_projects.c.project_id.label("project_id")).where(
                literal(platform_role == "project_admin"),
                workspace_projects.c.owner_id == actor_id,
            ),
        ).cte("export_projects")

        project_in_workspace = exists(
            select(literal(1)).where(
                workspace_projects.c.project_id == scope_project_id
            )
        )
        null_project_kind_allowed = or_(
            scope_project_id.is_not(None),
            job.kind.in_(("audit_archive", "dataset_import")),
        )
        if include_platform_storage and platform_role == "super_admin":
            active_super_admin = exists(
                select(literal(1)).where(
                    current_actor_facts.c.actor_id == actor_id,
                    current_actor_facts.c.is_active.is_(True),
                    current_actor_facts.c.platform_role == "super_admin",
                )
            )
            null_project_kind_allowed = or_(
                null_project_kind_allowed,
                and_(active_super_admin, job.kind.in_(_PLATFORM_STORAGE_KINDS)),
            )

        if platform_role == "super_admin":
            actor_visibility = literal(True)
        else:
            actor_visibility = and_(
                job.user_id == actor_id,
                or_(
                    and_(job.kind != "export", scope_project_id.is_(None)),
                    scope_project_id.in_(select(visible_projects.c.project_id)),
                ),
                or_(
                    job.kind != "export",
                    and_(
                        scope_project_id.is_not(None),
                        scope_project_id.in_(select(export_projects.c.project_id)),
                    ),
                ),
            )

        main_visibility = and_(
            or_(scope_project_id.is_(None), project_in_workspace),
            null_project_kind_allowed,
            actor_visibility,
        )

        if include_dataset_jobs:
            active_actor = exists(
                select(literal(1)).where(
                    current_actor_facts.c.actor_id == actor_id,
                    current_actor_facts.c.is_active.is_(True),
                )
            )
            dataset_visibility = and_(
                scope_project_id.is_(None),
                job.kind.in_(_DATASET_JOB_KINDS),
                active_actor,
                dataset_job_visible_clause(actor_id, job),
            )
            visibility_clause = or_(dataset_visibility, main_visibility)
        else:
            visibility_clause = main_visibility

        conditions = [visibility_clause]
        if query.statuses:
            conditions.append(job.status.in_(query.statuses))
        if query.kinds:
            conditions.append(job.kind.in_(query.kinds))
        if query.project_id is not None:
            conditions.append(scope_project_id == query.project_id)
        if query.search_pattern is not None:
            conditions.append(
                or_(
                    *(
                        job.payload[key].astext.ilike(query.search_pattern)
                        for key in _SEARCH_PAYLOAD_KEYS
                    )
                )
            )
        return select(job).where(*conditions)

    async def page(
        self,
        query: AsyncJobListQuery,
        *,
        include_platform_storage: bool = False,
        include_dataset_jobs: bool = False,
    ) -> list[Any]:
        job = self.async_job_model
        statement = (
            self._filtered_statement(
                query,
                include_platform_storage=include_platform_storage,
                include_dataset_jobs=include_dataset_jobs,
            )
            .order_by(job.created_at.desc(), job.id.desc())
            .limit(query.limit)
            .offset(query.offset)
            .execution_options(populate_existing=True)
        )
        result = await self.session.execute(statement)
        return list(result.scalars().all())

    async def page_cursor(
        self,
        query: AsyncJobListQuery,
        *,
        limit: int,
        cursor_created_at: datetime | None = None,
        cursor_id: uuid.UUID | None = None,
        include_platform_storage: bool = False,
        include_dataset_jobs: bool = False,
    ) -> list[Any]:
        job = self.async_job_model
        statement = self._filtered_statement(
            query,
            include_platform_storage=include_platform_storage,
            include_dataset_jobs=include_dataset_jobs,
        )
        if cursor_created_at is not None:
            statement = statement.where(
                tuple_(job.created_at, job.id) < tuple_(cursor_created_at, cursor_id)
            )
        statement = (
            statement.order_by(job.created_at.desc(), job.id.desc())
            .limit(limit)
            .execution_options(populate_existing=True)
        )
        result = await self.session.execute(statement)
        return list(result.scalars().all())

    async def total(
        self,
        query: AsyncJobListQuery,
        *,
        include_platform_storage: bool = False,
        include_dataset_jobs: bool = False,
    ) -> int:
        filtered = self._filtered_statement(
            query,
            include_platform_storage=include_platform_storage,
            include_dataset_jobs=include_dataset_jobs,
        ).subquery("filtered_async_jobs")
        result = await self.session.execute(select(func.count()).select_from(filtered))
        return int(result.scalar_one())
