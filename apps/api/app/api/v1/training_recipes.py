"""Manager-owned, project-scoped recipe history and explicit reuse candidates."""

import uuid
from fastapi import APIRouter, Depends, HTTPException, Query
from app.core.cursor import (
    CursorSortField,
    InvalidCursorError,
    decode_created_uuid_cursor,
    decode_cursor_raw,
    encode_created_cursor,
    encode_cursor,
    parse_cursor_int,
    should_include_total,
    slice_cursor_page,
)
from app.db.models.project import Project
from app.deps import get_current_user, get_db, require_project_owner, require_scopes
from app.schemas.training_recipe import (
    TrainingConfigurationResolve,
    TrainingRecipeOut,
    TrainingRecipePage,
    TrainingRecipeWrite,
    TrainingReuseCandidate,
)
from app.services import learning_selection_data as data
from app.services import training_recipes as service
from app.services.identity_contracts import IdentityActorFacts

router = APIRouter(
    prefix="/projects/{project_id}/training-recipes",
    dependencies=[Depends(require_scopes("annotations:read", "datasets:read"))],
)


@router.post(":resolve", dependencies=[Depends(require_scopes("datasets:write"))])
async def resolve_configuration(
    body: TrainingConfigurationResolve,
    project: Project = Depends(require_project_owner),
    db=Depends(get_db),
) -> dict:
    return await service.resolve_snapshot(db, project.id, body)


_REVISION_ORDER = (CursorSortField("ordinal", "desc"),)


def _decode_revision_cursor(cursor: str) -> int:
    try:
        decoded = decode_cursor_raw(cursor, expected_order=_REVISION_ORDER)
        ordinal = parse_cursor_int(decoded.values.get("ordinal"))
        tie = parse_cursor_int(decoded.tie_id)
        if ordinal < 1 or tie != ordinal:
            raise InvalidCursorError("invalid revision ordinal")
    except InvalidCursorError as exc:
        raise HTTPException(
            status_code=422, detail="Invalid pagination cursor"
        ) from exc
    return ordinal


@router.get("", response_model=TrainingRecipePage)
async def list_recipes(
    project: Project = Depends(require_project_owner),
    db=Depends(get_db),
    limit: int = Query(20, ge=1, le=100),
    cursor: str | None = Query(None, max_length=1000),
    include_total: bool | None = Query(None),
    include_archived: bool = False,
):
    after_created_at, after_id = (
        decode_created_uuid_cursor(cursor) if cursor is not None else (None, None)
    )
    total = (
        await data.recipe_count(db, project.id, include_archived)
        if should_include_total(cursor, include_total)
        else None
    )
    rows = await data.recipes_page(
        db, project.id, include_archived, limit, after_created_at, after_id
    )
    page = slice_cursor_page(
        rows,
        limit,
        lambda recipe: encode_created_cursor(recipe.created_at, recipe.id),
    )
    items = []
    for recipe in page.items:
        _, revision = await service.recipe_revision(db, project.id, recipe.id)
        items.append(await service.describe(db, recipe, revision))
    return {
        "total": total,
        "next_cursor": page.next_cursor,
        "has_more": page.has_more,
        "items": items,
    }


@router.post(
    "",
    response_model=TrainingRecipeOut,
    status_code=201,
    dependencies=[Depends(require_scopes("datasets:write"))],
)
async def create_recipe(
    body: TrainingRecipeWrite,
    project: Project = Depends(require_project_owner),
    user: IdentityActorFacts = Depends(get_current_user),
    db=Depends(get_db),
):
    return await service.write_revision(body, project, user, db)


@router.post(
    "/{recipe_id}/revisions",
    response_model=TrainingRecipeOut,
    status_code=201,
    dependencies=[Depends(require_scopes("datasets:write"))],
)
async def create_revision(
    recipe_id: uuid.UUID,
    body: TrainingRecipeWrite,
    project: Project = Depends(require_project_owner),
    user: IdentityActorFacts = Depends(get_current_user),
    db=Depends(get_db),
):
    return await service.write_revision(body, project, user, db, recipe_id)


@router.get("/{recipe_id}", response_model=TrainingRecipeOut)
async def get_recipe(
    recipe_id: uuid.UUID,
    revision_id: uuid.UUID | None = None,
    project: Project = Depends(require_project_owner),
    db=Depends(get_db),
):
    recipe, revision = await service.recipe_revision(
        db, project.id, recipe_id, revision_id
    )
    return await service.describe(db, recipe, revision)


@router.get("/{recipe_id}/revisions", response_model=TrainingRecipePage)
async def list_revisions(
    recipe_id: uuid.UUID,
    project: Project = Depends(require_project_owner),
    db=Depends(get_db),
    limit: int = Query(20, ge=1, le=100),
    cursor: str | None = Query(None, max_length=1000),
    include_total: bool | None = Query(None),
):
    after_ordinal = _decode_revision_cursor(cursor) if cursor is not None else None
    recipe, _ = await service.recipe_revision(db, project.id, recipe_id)
    total = (
        await data.revision_count(db, recipe.id)
        if should_include_total(cursor, include_total)
        else None
    )
    rows = await data.revisions_page(db, recipe.id, limit, after_ordinal)
    page = slice_cursor_page(
        rows,
        limit,
        lambda rev: encode_cursor(
            order=_REVISION_ORDER,
            values={"ordinal": rev.ordinal},
            tie_id=rev.ordinal,
        ),
    )
    return {
        "total": total,
        "next_cursor": page.next_cursor,
        "has_more": page.has_more,
        "items": [
            await service.describe(db, recipe, revision) for revision in page.items
        ],
    }


@router.post(
    "/{recipe_id}/archive",
    response_model=TrainingRecipeOut,
    dependencies=[Depends(require_scopes("datasets:write"))],
)
async def archive_recipe(
    recipe_id: uuid.UUID,
    expected_head_revision: int = Query(ge=1),
    project: Project = Depends(require_project_owner),
    user: IdentityActorFacts = Depends(get_current_user),
    db=Depends(get_db),
):
    recipe, revision = await service.archive_recipe(
        db, project, user, recipe_id, expected_head_revision
    )
    await db.commit()
    return await service.describe(db, recipe, revision)


@router.get("/clone/{run_id}", response_model=TrainingReuseCandidate)
async def clone_run(
    run_id: uuid.UUID,
    attempt_id: uuid.UUID | None = None,
    project: Project = Depends(require_project_owner),
    db=Depends(get_db),
):
    return await service.clone_candidate(db, project.id, run_id, attempt_id)
