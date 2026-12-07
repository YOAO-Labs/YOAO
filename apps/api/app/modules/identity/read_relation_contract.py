"""Public, read-only Identity relation values for transactional SQL consumers."""

from __future__ import annotations

import uuid

from pydantic import Field

from .contract import ClosedModel

READ_RELATION_PROTOCOL = "aap-identity-read-relations/v1"


class AccountProfile(ClosedModel):
    id: uuid.UUID
    name: str = Field(strict=True)
    email: str = Field(strict=True)
    role: str = Field(strict=True)
    is_active: bool = Field(strict=True)
    status: str = Field(strict=True)
    avatar_ref: str | None
