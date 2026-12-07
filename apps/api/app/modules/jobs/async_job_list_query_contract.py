"""Portable contract for the Jobs-owned async-job list query."""

from __future__ import annotations

from datetime import datetime
from typing import Any, Literal
from uuid import UUID

from pydantic import BaseModel, ConfigDict, Field, StrictInt, StrictStr

ASYNC_JOB_LIST_QUERY_PROTOCOL = "aap-jobs-async-job-list-query/v1"
ASYNC_JOB_LIST_PAGE_FUNCTION = "yoao_jobs_v1.async_job_list_page"
ASYNC_JOB_LIST_TOTAL_FUNCTION = "yoao_jobs_v1.async_job_list_total"
ASYNC_JOB_LIST_HELPER_FUNCTION = "yoao_jobs_v1._async_job_list_rows"

ASYNC_JOB_STATUSES = Literal["pending", "running", "completed", "failed", "cancelled"]
ASYNC_JOB_LIST_ROW_COLUMNS = (
    "id",
    "kind",
    "project_id",
    "retained_project_id",
    "user_id",
    "status",
    "progress_pct",
    "payload",
    "result",
    "error_message",
    "celery_task_id",
    "started_at",
    "completed_at",
    "created_at",
    "updated_at",
)
ASYNC_JOB_LIST_ROW_TYPES = {
    "id": "uuid",
    "kind": "character varying(40)",
    "project_id": "uuid",
    "retained_project_id": "uuid",
    "user_id": "uuid",
    "status": "character varying(20)",
    "progress_pct": "integer",
    "payload": "jsonb",
    "result": "jsonb",
    "error_message": "text",
    "celery_task_id": "character varying(64)",
    "started_at": "timestamp with time zone",
    "completed_at": "timestamp with time zone",
    "created_at": "timestamp with time zone",
    "updated_at": "timestamp with time zone",
}
ASYNC_JOB_LIST_FUNCTION_ROW_TYPES = {
    **ASYNC_JOB_LIST_ROW_TYPES,
    "kind": "character varying",
    "status": "character varying",
    "celery_task_id": "character varying",
}


class _ClosedModel(BaseModel):
    model_config = ConfigDict(extra="forbid", strict=True, frozen=True)


class AsyncJobListQuery(_ClosedModel):
    """One page/count input, with caller-normalized filters and Identity snapshot."""

    actor_id: UUID
    platform_role: StrictStr
    statuses: list[ASYNC_JOB_STATUSES] = Field(default_factory=list)
    kinds: list[StrictStr] = Field(default_factory=list)
    project_id: UUID | None = None
    search_pattern: StrictStr | None = Field(default=None, max_length=202)
    limit: StrictInt = Field(ge=1, le=200)
    offset: StrictInt = Field(ge=0)


class AsyncJobListRow(_ClosedModel):
    """Fixed row returned to hydrate the existing API AsyncJob ORM mapper."""

    id: UUID
    kind: StrictStr = Field(max_length=40)
    project_id: UUID | None
    retained_project_id: UUID | None
    user_id: UUID | None
    status: StrictStr = Field(max_length=20)
    progress_pct: StrictInt
    payload: Any
    result: Any
    error_message: StrictStr | None
    celery_task_id: StrictStr | None = Field(max_length=64)
    started_at: datetime | None
    completed_at: datetime | None
    created_at: datetime
    updated_at: datetime
