"""Portable contract for the REST Notifications inbox query capability."""

from __future__ import annotations

from datetime import datetime
from typing import Any
import uuid

from pydantic import BaseModel, ConfigDict, StrictStr

INBOX_QUERY_PROTOCOL = "aap-notifications-inbox-query/v1"
INBOX_QUERY_FUNCTIONS = {
    "yoao_notifications_v1.inbox_page": (
        "uuid, text, boolean, integer, integer",
        "SETOF yoao_notifications_v1.notification_facts",
    ),
    "yoao_notifications_v1.inbox_total_count": (
        "uuid, text",
        "bigint",
    ),
    "yoao_notifications_v1.inbox_unread_count": (
        "uuid, text",
        "bigint",
    ),
}
INBOX_GLOBAL_ASYNC_JOB_KINDS = ("audit_archive", "dataset_import")


class _ClosedModel(BaseModel):
    model_config = ConfigDict(extra="forbid", strict=True, frozen=True)


class NotificationInboxFact(_ClosedModel):
    """Native Notifications row; JSONB payload shapes pass through unchanged."""

    id: uuid.UUID
    user_id: uuid.UUID
    type: StrictStr
    target_type: StrictStr
    target_id: uuid.UUID
    payload: Any
    read_at: datetime | None
    created_at: datetime
