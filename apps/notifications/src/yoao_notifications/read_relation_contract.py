"""Closed schema for Notifications' public read-only row projection."""

from __future__ import annotations


from pydantic import BaseModel, ConfigDict

READ_RELATIONS_PROTOCOL = "aap-notifications-read-relations/v1"


class _ClosedModel(BaseModel):
    model_config = ConfigDict(extra="forbid", strict=True, frozen=True)
