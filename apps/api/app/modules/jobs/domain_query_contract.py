"""Fixed Jobs queries for current cross-frame and preannotation consumers."""

from datetime import datetime
from uuid import UUID

from pydantic import BaseModel, ConfigDict, Field, StrictInt, StrictStr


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


class CrossFrameKeyRequest(_ClosedModel):
    actor_id: UUID
    singleflight_key: StrictStr


class CrossFrameSceneRequest(_ClosedModel):
    actor_id: UUID
    scene_id: StrictStr


class CrossFramePageRequest(CrossFrameSceneRequest):
    limit: StrictInt = Field(ge=1, le=50)


class LatestPredictionTimesRequest(_ClosedModel):
    project_ids: list[UUID]


class LatestPredictionTime(_ClosedModel):
    project_id: UUID
    latest_created_at: datetime


class JobCount(_ClosedModel):
    count: StrictInt = Field(ge=0, le=2**63 - 1)


class FrozenDeploymentUsageRequest(_ClosedModel):
    deployment_id: UUID
    registry_id: UUID
    model_version_id: UUID


class FrozenDeploymentUsage(_ClosedModel):
    active_jobs: StrictInt = Field(ge=0, le=2**63 - 1)
    retryable_failures: StrictInt = Field(ge=0, le=2**63 - 1)
