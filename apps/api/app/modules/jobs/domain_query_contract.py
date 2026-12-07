"""Fixed Jobs queries for current cross-frame and preannotation consumers."""

from uuid import UUID

from pydantic import BaseModel, ConfigDict, Field, StrictInt


JOBS_DOMAIN_QUERY_PROTOCOL = "aap-jobs-domain-queries/v1"
JOBS_DOMAIN_QUERY_FUNCTIONS = {
    "lock_cross_frame_singleflight": "yoao_jobs_v1.lock_cross_frame_singleflight",
    "active_cross_frame_job": "yoao_jobs_v1.active_cross_frame_job",
    "cross_frame_page": "yoao_jobs_v1.cross_frame_job_page",
    "cross_frame_count": "yoao_jobs_v1.cross_frame_job_count",
    "latest_batch_prediction_times": "yoao_jobs_v1.latest_batch_prediction_times",
    "frozen_deployment_usage": "yoao_jobs_v1.frozen_deployment_usage",
}


class _ClosedModel(BaseModel):
    model_config = ConfigDict(extra="forbid", strict=True, frozen=True)


class FrozenDeploymentUsageRequest(_ClosedModel):
    deployment_id: UUID
    registry_id: UUID
    model_version_id: UUID


class FrozenDeploymentUsage(_ClosedModel):
    active_jobs: StrictInt = Field(ge=0, le=2**63 - 1)
    retryable_failures: StrictInt = Field(ge=0, le=2**63 - 1)
