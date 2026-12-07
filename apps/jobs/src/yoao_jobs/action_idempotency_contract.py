"""Native action idempotency in the caller's existing Jobs transaction."""

from uuid import UUID

from pydantic import BaseModel, ConfigDict, StrictStr


JOBS_ACTION_IDEMPOTENCY_PROTOCOL = "aap-jobs-action-idempotency/v1"
JOBS_ACTION_IDEMPOTENCY_FUNCTIONS = {
    "lock": "yoao_jobs_v1.lock_action_idempotency",
    "find": "yoao_jobs_v1.find_action_idempotent_jobs",
}


class ActionIdempotencyLockRequest(BaseModel):
    model_config = ConfigDict(extra="forbid", strict=True, frozen=True)
    action: StrictStr | None
    project_id: UUID | None
    actor_id: UUID | None
    key: StrictStr | None


class ActionIdempotencyQueryRequest(BaseModel):
    model_config = ConfigDict(extra="forbid", strict=True, frozen=True)
    kind: StrictStr | None
    project_id: UUID | None
    actor_id: UUID | None
    key: StrictStr | None
