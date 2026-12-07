"""Portable contract for test-database-only Jobs fixture cleanup."""

from typing import Annotated
from uuid import UUID

from pydantic import BaseModel, ConfigDict, Field, StrictInt

JOBS_FIXTURE_CLEANUP_PROTOCOL = "aap-jobs-fixture-cleanup/v1"
JOBS_FIXTURE_CLEANUP_FUNCTION = "yoao_jobs_v1.delete_fixture_project_jobs"


class FixtureProjectCleanupRequest(BaseModel):
    model_config = ConfigDict(extra="forbid", strict=True, frozen=True)
    project_ids: list[UUID]


FixtureCleanupCount = Annotated[StrictInt, Field(ge=0, le=2**63 - 1)]
