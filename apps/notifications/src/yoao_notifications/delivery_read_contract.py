"""Portable contract for Notifications' current-delivery reads and policy facts."""

from __future__ import annotations

from datetime import datetime
from typing import Any
import uuid

from pydantic import BaseModel, ConfigDict, StrictStr

DELIVERY_READ_PROTOCOL = "aap-notifications-delivery-read/v1"
DELIVERY_READ_GLOBAL_JOB_KINDS = ("audit_archive", "dataset_import")
DELIVERY_READ_FUNCTIONS = {
    "yoao_notifications_v1.read_notification": {
        "arguments": "uuid",
        "returns": "SETOF yoao_notifications_v1.notification_facts",
    },
    "yoao_notifications_v1.find_terminal_notification": {
        "arguments": "uuid, text, uuid",
        "returns": "uuid or null",
    },
    "yoao_notifications_v1.delivery_job_scopes": {
        "arguments": "uuid[]",
        "returns": "TABLE(id uuid, scope_project_id uuid, kind varchar(40))",
    },
    "yoao_notifications_v1.delivery_member_pairs": {
        "arguments": "jsonb pair array",
        "returns": "TABLE(project_id uuid, user_id uuid)",
    },
    "yoao_notifications_v1.delivery_reviewer_pairs": {
        "arguments": "jsonb pair array",
        "returns": "TABLE(project_id uuid, user_id uuid)",
    },
    "yoao_notifications_v1.delivery_owner_pairs": {
        "arguments": "jsonb pair array",
        "returns": "TABLE(project_id uuid, user_id uuid)",
    },
    "yoao_notifications_v1.delivery_super_pairs": {
        "arguments": "jsonb pair array",
        "returns": "TABLE(project_id uuid, user_id uuid)",
    },
}


class _ClosedModel(BaseModel):
    model_config = ConfigDict(extra="forbid", strict=True, frozen=True)


class NotificationDeliveryReadFact(_ClosedModel):
    """Native notification row; payload retains every PostgreSQL JSONB shape."""

    id: uuid.UUID
    user_id: uuid.UUID
    type: StrictStr
    target_type: StrictStr
    target_id: uuid.UUID
    payload: Any
    read_at: datetime | None
    created_at: datetime


class DeliveryReadPair(_ClosedModel):
    project_id: uuid.UUID
    user_id: uuid.UUID
