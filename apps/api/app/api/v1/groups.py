from __future__ import annotations

import uuid

from fastapi import APIRouter, Depends, HTTPException, Query, Request, status
from fastapi.security import HTTPAuthorizationCredentials

from app.api.v1.group_commands import execute_group, get_group_commands
from app.core.cursor import (
    CursorSortField,
    InvalidCursorError,
    decode_cursor_raw,
    encode_cursor,
    parse_cursor_str,
    parse_cursor_uuid,
    should_include_total,
)
from app.deps import bearer_scheme
from app.schemas.group import GroupCreate, GroupOut, GroupUpdate
from app.schemas.management import GroupPage
from app.services.identity_group_commands import GroupCommandsPort

router = APIRouter()


@router.get("", response_model=list[GroupOut])
async def list_groups(
    request: Request,
    credentials: HTTPAuthorizationCredentials = Depends(bearer_scheme),
    commands: GroupCommandsPort = Depends(get_group_commands),
):
    data = await execute_group(request, credentials, commands, "list_groups", {})
    return data["items"]


_GROUP_CURSOR_ORDER = (CursorSortField("name", "asc"),)


@router.get("/query", response_model=GroupPage)
async def query_groups(
    request: Request,
    limit: int = Query(50, ge=1, le=500),
    cursor: str | None = Query(default=None),
    include_total: bool | None = Query(default=None),
    search: str | None = None,
    credentials: HTTPAuthorizationCredentials = Depends(bearer_scheme),
    commands: GroupCommandsPort = Depends(get_group_commands),
):
    after = None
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
        after = {"name": cur_name, "id": str(cur_id)}
    result = await execute_group(
        request,
        credentials,
        commands,
        "query_groups",
        {
            "limit": limit,
            "after": after,
            "include_total": should_include_total(cursor, include_total),
            "search": search,
        },
    )
    items = result["items"]
    has_more = bool(result["has_more"])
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
        "total": result["total"],
    }


@router.post("", response_model=GroupOut, status_code=status.HTTP_201_CREATED)
async def create_group(
    payload: GroupCreate,
    request: Request,
    credentials: HTTPAuthorizationCredentials = Depends(bearer_scheme),
    commands: GroupCommandsPort = Depends(get_group_commands),
):
    data = await execute_group(
        request, credentials, commands, "create_group", payload.model_dump()
    )
    return data["group"]


@router.patch("/{group_id}", response_model=GroupOut)
async def update_group(
    group_id: uuid.UUID,
    payload: GroupUpdate,
    request: Request,
    credentials: HTTPAuthorizationCredentials = Depends(bearer_scheme),
    commands: GroupCommandsPort = Depends(get_group_commands),
):
    data = await execute_group(
        request,
        credentials,
        commands,
        "update_group",
        {"group_id": str(group_id), **payload.model_dump()},
    )
    return data["group"]


@router.delete("/{group_id}", status_code=status.HTTP_204_NO_CONTENT)
async def delete_group(
    group_id: uuid.UUID,
    request: Request,
    credentials: HTTPAuthorizationCredentials = Depends(bearer_scheme),
    commands: GroupCommandsPort = Depends(get_group_commands),
):
    await execute_group(
        request, credentials, commands, "delete_group", {"group_id": str(group_id)}
    )
