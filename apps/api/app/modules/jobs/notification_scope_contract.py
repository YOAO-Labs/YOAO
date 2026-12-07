"""Closed contract for Jobs' public notification scope relation."""

from __future__ import annotations

from uuid import UUID

from pydantic import BaseModel, ConfigDict, Field, StrictStr

NOTIFICATION_SCOPE_PROTOCOL = "aap-jobs-notification-scope-facts/v1"
NOTIFICATION_SCOPE_RELATION = "yoao_jobs_v1.notification_scope_facts"
NOTIFICATION_SCOPE_COLUMNS = ("id", "kind", "scope_project_id")


class _ClosedModel(BaseModel):
    model_config = ConfigDict(extra="forbid", strict=True, frozen=True)


class NotificationScopeFact(_ClosedModel):
    """One authoritative Jobs identity/kind/project-scope fact."""

    id: UUID
    kind: StrictStr = Field(max_length=40)
    scope_project_id: UUID | None
