"""Fixed test-only filtering-fixture Jobs projections."""

from typing import Annotated
from uuid import UUID

from pydantic import (
    BaseModel,
    ConfigDict,
    Field,
    StrictInt,
    model_validator,
)

JOBS_FILTER_FIXTURE_PROTOCOL = "aap-jobs-filter-fixtures/v1"
JOBS_FILTER_FIXTURE_FUNCTION = "yoao_jobs_v1.set_filter_fixture_job_outcomes"


class FilterFixtureJobsRequest(BaseModel):
    model_config = ConfigDict(extra="forbid", strict=True, frozen=True)
    completed_job_id: UUID
    failed_job_id: UUID

    @model_validator(mode="after")
    def distinct_ids(self):
        if self.completed_job_id == self.failed_job_id:
            raise ValueError("filter fixture job IDs must be distinct")
        return self


FilterFixtureJobsCount = Annotated[StrictInt, Field(ge=2, le=2)]
