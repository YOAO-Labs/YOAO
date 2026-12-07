"""Manager-owned automatic training policy and paginated trigger history."""

from typing import Literal

from fastapi import APIRouter, Depends, Query, Request, Response
from app.core.cursor import (
    decode_created_uuid_cursor,
    encode_created_cursor,
    should_include_total,
    slice_cursor_page,
)
from app.db.models.project import Project
from app.deps import (
    get_current_user,
    get_db,
    get_training_dataset_dispatcher,
    get_training_authority,
    require_project_owner,
    require_scopes,
)
from app.schemas.learning_policy import (
    LearningPolicyOut,
    LearningPolicySave,
    LearningTriggerOut,
    LearningTriggerPage,
)
from app.services import learning_policies as service
from app.services import learning_selection_data as data, training_run_data

from app.services.training_dataset_dispatch import TrainingDatasetDispatcher
from app.services.training_authority_contract import TrainingAuthorityPort
from app.services.identity_contracts import IdentityActorFacts

router = APIRouter(
    prefix="/projects/{project_id}/learning-policy",
    dependencies=[Depends(require_scopes("annotations:read", "datasets:read"))],
)


@router.get("")
async def get_policy(
    project: Project = Depends(require_project_owner),
    db=Depends(get_db),
    task: Literal["detect", "segment"] = "detect",
) -> LearningPolicyOut | None:
    return await data.get_policy(db, project.id, task)


@router.put(
    "",
    response_model=LearningPolicyOut,
    dependencies=[Depends(require_scopes("datasets:write"))],
)
async def save_policy(
    body: LearningPolicySave,
    request: Request,
    project: Project = Depends(require_project_owner),
    user: IdentityActorFacts = Depends(get_current_user),
    db=Depends(get_db),
):
    policy = await service.save(
        db,
        project,
        user,
        body,
        api_key_id=getattr(request.state, "api_key_id", None),
    )
    await db.commit()
    return policy


@router.post(
    "/disable",
    response_model=LearningPolicyOut,
    dependencies=[Depends(require_scopes("datasets:write"))],
)
async def disable_policy(
    task: Literal["detect", "segment"] = "detect",
    expected_revision: int = Query(ge=1),
    project: Project = Depends(require_project_owner),
    user: IdentityActorFacts = Depends(get_current_user),
    db=Depends(get_db),
):
    policy = await service.disable(db, project.id, user, expected_revision, task=task)
    await db.commit()
    return policy


@router.post(
    "/check",
    response_model=LearningPolicyOut,
    dependencies=[Depends(require_scopes("datasets:write"))],
)
async def check_policy(
    task: Literal["detect", "segment"] = "detect",
    project: Project = Depends(require_project_owner),
    user: IdentityActorFacts = Depends(get_current_user),
    db=Depends(get_db),
    dataset_dispatcher: TrainingDatasetDispatcher = Depends(
        get_training_dataset_dispatcher
    ),
    training_authority: TrainingAuthorityPort = Depends(get_training_authority),
):
    policy = await service.check_project(
        db,
        project,
        user,
        task=task,
        training_authority=training_authority,
    )
    await db.commit()
    await service.dispatch_pending(db, policy.id, dispatcher=dataset_dispatcher)
    return await data.policy_by_id(db, policy.id)


@router.get("/triggers", response_model=LearningTriggerPage)
async def list_triggers(
    task: Literal["detect", "segment"] = "detect",
    project: Project = Depends(require_project_owner),
    db=Depends(get_db),
    limit: int = Query(20, ge=1, le=100),
    cursor: str | None = Query(None, max_length=1000),
    include_total: bool | None = Query(None),
) -> dict:
    after_created_at, after_id = (
        decode_created_uuid_cursor(cursor) if cursor is not None else (None, None)
    )
    total = (
        await data.trigger_count(db, project.id, task)
        if should_include_total(cursor, include_total)
        else None
    )
    rows = await data.triggers_page(
        db, project.id, task, limit, after_created_at, after_id
    )
    page = slice_cursor_page(
        rows,
        limit,
        lambda t: encode_created_cursor(t.created_at, t.id),
    )
    run_ids = (
        await training_run_data.trigger_run_ids(
            db, project.id, [t.id for t in page.items]
        )
        if page.items
        else {}
    )
    return {
        "total": total,
        "next_cursor": page.next_cursor,
        "has_more": page.has_more,
        "items": [
            {
                **LearningTriggerOut.model_validate(t).model_dump(mode="json"),
                "run_id": str(run_id) if (run_id := run_ids.get(t.id)) else None,
            }
            for t in page.items
        ],
    }


@router.delete(
    "",
    status_code=204,
    response_class=Response,
    dependencies=[Depends(require_scopes("datasets:write"))],
)
async def delete_policy(
    task: Literal["detect", "segment"] = "detect",
    project: Project = Depends(require_project_owner),
    user: IdentityActorFacts = Depends(get_current_user),
    db=Depends(get_db),
):
    if await service.delete(db, project.id, user, task=task):
        await db.commit()
