from __future__ import annotations

import uuid

from fastapi import APIRouter, Depends, HTTPException, Query, Request, status
from sqlalchemy.ext.asyncio import AsyncSession

from app.core.cursor import (
    CursorSortField,
    InvalidCursorError,
    decode_cursor_raw,
    encode_cursor,
    parse_cursor_str,
    parse_cursor_uuid,
    should_include_total,
)
from app.core.edition_guard import require_team_edition
from app.db.enums import UserRole
from app.deps import get_db, require_roles
from app.schemas.group import GroupCreate, GroupOut, GroupUpdate
from app.schemas.management import GroupPage
from app.services.group_service import (
    create_group_direct,
    delete_group_direct,
    list_all_groups,
    query_groups_page,
    update_group_direct,
)
from app.services.identity_contracts import IdentityActorFacts

router = APIRouter(dependencies=[Depends(require_team_edition)])

_GROUP_CURSOR_ORDER = (CursorSortField("name", "asc"),)


@router.get("", response_model=list[GroupOut])
async def list_groups(
    db: AsyncSession = Depends(get_db),
    _actor: IdentityActorFacts = Depends(
        require_roles(UserRole.SUPER_ADMIN, UserRole.PROJECT_ADMIN)
    ),
):
    return await list_all_groups(db)


@router.get("/query", response_model=GroupPage)
async def query_groups(
    limit: int = Query(50, ge=1, le=500),
    cursor: str | None = Query(default=None),
    include_total: bool | None = Query(default=None),
    search: str | None = None,
    db: AsyncSession = Depends(get_db),
    _actor: IdentityActorFacts = Depends(
        require_roles(UserRole.SUPER_ADMIN, UserRole.PROJECT_ADMIN)
    ),
):
    after: tuple[str, uuid.UUID] | None = None
    if cursor is not None:
        try:
            decoded = decode_cursor_raw(cursor, expected_order=_GROUP_CURSOR_ORDER)
            cur_name = parse_cursor_str(decoded.values.get("name"), field_name="name")
            if len(cur_name) > 100:
                raise InvalidCursorError("cursor group name too long")
            cur_id = parse_cursor_uuid(decoded.tie_id)
        except InvalidCursorError as exc:
            raise HTTPException(
                status_code=422, detail="Invalid pagination cursor"
            ) from exc
        after = (cur_name, cur_id)
    items, has_more, total = await query_groups_page(
        db,
        limit=limit,
        after=after,
        include_total=should_include_total(cursor, include_total),
        search=search,
    )
    next_cursor = (
        encode_cursor(
            order=_GROUP_CURSOR_ORDER,
            values={"name": items[-1]["name"]},
            tie_id=items[-1]["id"],
        )
        if has_more and items
        else None
    )
    return {
        "items": items,
        "next_cursor": next_cursor,
        "has_more": has_more,
        "total": total,
    }


@router.post("", response_model=GroupOut, status_code=status.HTTP_201_CREATED)
async def create_group(
    payload: GroupCreate,
    request: Request,
    db: AsyncSession = Depends(get_db),
    actor: IdentityActorFacts = Depends(
        require_roles(UserRole.SUPER_ADMIN, UserRole.PROJECT_ADMIN)
    ),
):
    return await create_group_direct(
        db,
        actor=actor,
        request=request,
        name=payload.name,
        description=payload.description,
    )


@router.patch("/{group_id}", response_model=GroupOut)
async def update_group(
    group_id: uuid.UUID,
    payload: GroupUpdate,
    request: Request,
    db: AsyncSession = Depends(get_db),
    actor: IdentityActorFacts = Depends(
        require_roles(UserRole.SUPER_ADMIN, UserRole.PROJECT_ADMIN)
    ),
):
    fields = payload.model_fields_set
    return await update_group_direct(
        db,
        actor=actor,
        request=request,
        group_id=group_id,
        name=payload.name,
        name_present="name" in fields,
        description=payload.description,
        description_present="description" in fields,
    )


@router.delete("/{group_id}", status_code=status.HTTP_204_NO_CONTENT)
async def delete_group(
    group_id: uuid.UUID,
    request: Request,
    db: AsyncSession = Depends(get_db),
    actor: IdentityActorFacts = Depends(
        require_roles(UserRole.SUPER_ADMIN, UserRole.PROJECT_ADMIN)
    ),
):
    await delete_group_direct(db, actor=actor, request=request, group_id=group_id)
