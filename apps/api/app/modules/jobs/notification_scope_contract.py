"""Closed contract for Jobs' public notification scope relation."""

from __future__ import annotations


from pydantic import BaseModel, ConfigDict

NOTIFICATION_SCOPE_PROTOCOL = "aap-jobs-notification-scope-facts/v1"
NOTIFICATION_SCOPE_RELATION = "yoao_jobs_v1.notification_scope_facts"
NOTIFICATION_SCOPE_COLUMNS = ("id", "kind", "scope_project_id")


class _ClosedModel(BaseModel):
    model_config = ConfigDict(extra="forbid", strict=True, frozen=True)
