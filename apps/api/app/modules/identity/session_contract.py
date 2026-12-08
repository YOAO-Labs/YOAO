"""Audit context model shared by remaining Identity account contracts."""

from __future__ import annotations

import ipaddress

from pydantic import Field, field_validator

from .contract import ClosedModel


class SessionAuditContext(ClosedModel):
    method: str | None = Field(max_length=8, strict=True)
    path: str | None = Field(max_length=256, strict=True)
    ip: str | None = Field(max_length=64, strict=True)
    request_id: str | None = Field(max_length=36, strict=True)

    @field_validator("ip")
    @classmethod
    def valid_ip(cls, value: str | None) -> str | None:
        if value:
            try:
                ipaddress.ip_address(value)
            except ValueError:
                raise ValueError("Audit IP must be an IP address") from None
        return value
