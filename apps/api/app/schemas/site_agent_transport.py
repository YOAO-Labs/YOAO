"""Private outbound Agent transport envelopes; no operator root paths."""

from typing import Literal
import uuid

from pydantic import BaseModel, ConfigDict, Field, StrictInt, model_validator
from yoao_site_agent_contract import (
    CAPABILITY_EXTENDED_READS,
    EXTENDED_MAX_CONTENT_BYTES,
    MAX_CONTENT_BYTES,
    ProtocolError,
    validate_capabilities,
)


class RootAdvertisement(BaseModel):
    model_config = ConfigDict(extra="forbid")
    root_handle: str = Field(pattern=r"^[A-Za-z0-9_-]{1,64}$")
    root_revision: StrictInt = Field(ge=1)


class AgentReportedLimits(BaseModel):
    model_config = ConfigDict(extra="forbid")
    max_concurrency: StrictInt = Field(ge=1, le=4)
    bandwidth_bytes_per_second: StrictInt = Field(ge=1024, le=1024**3)
    max_bytes: StrictInt = Field(ge=1, le=EXTENDED_MAX_CONTENT_BYTES)
    capabilities: list[str] = Field(default_factory=list, max_length=16)

    @model_validator(mode="after")
    def _validate_budget_capability(self):
        try:
            self.capabilities = validate_capabilities(self.capabilities)
        except ProtocolError as exc:
            raise ValueError(exc.code) from None
        if (
            self.max_bytes > MAX_CONTENT_BYTES
            and CAPABILITY_EXTENDED_READS not in self.capabilities
        ):
            raise ValueError("extended_reads capability required above 64 MiB")
        return self


class AgentPollRequest(BaseModel):
    model_config = ConfigDict(extra="forbid")
    protocol_version: StrictInt = Field(ge=1, le=1)
    agent_id: uuid.UUID
    credential_revision: StrictInt = Field(ge=1)
    session_id: uuid.UUID
    roots: list[RootAdvertisement] = Field(max_length=32)
    limits: AgentReportedLimits


class AgentPollResponse(BaseModel):
    protocol_version: Literal[1] = 1
    command: dict | None


class AgentCommandAck(BaseModel):
    protocol_version: Literal[1] = 1
    command_id: uuid.UUID
    command_digest: str
    result_digest: str
    state: Literal["received", "applied", "rejected"]
    code: str | None


class AgentChunkAck(BaseModel):
    command_id: uuid.UUID
    command_digest: str
    offset: int
    sha256: str
