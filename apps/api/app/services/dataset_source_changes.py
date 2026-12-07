"""Frozen, preflight-owned differences; not-seen never means deleted."""

from fastapi import HTTPException

from app.core.cursor import (
    CursorSortField,
    InvalidCursorError,
    decode_cursor,
    encode_cursor,
    should_include_total,
)
from app.schemas.dataset_source import DatasetSourceChangeList
from app.services import dataset_registration_data as data
from app.services.source_selection import selected_file

_CHANGE_ORDER = (CursorSortField("path_digest", "asc"),)


async def initialize(db, run, scan_config, location_kind):
    excluded = [
        row.path_digest
        for row in await data.unseen_paths(db, run.id)
        if not selected_file(scan_config, row.relative_path, location_kind)
    ]
    if excluded:
        await data.exclude_unseen(db, run.id, excluded)


async def page(db, run, kind, limit, *, cursor=None, include_total=None):
    after_digest = None
    if cursor is not None:
        try:
            decoded = decode_cursor(cursor, expected_order=_CHANGE_ORDER)
            raw_digest = decoded.values.get("path_digest")
            if not isinstance(raw_digest, str) or not raw_digest:
                raise InvalidCursorError("cursor missing path_digest")
            after_digest = raw_digest
        except InvalidCursorError as exc:
            raise HTTPException(422, detail="Invalid pagination cursor") from exc
    projection = await data.changes_page(
        db,
        run.id,
        kind,
        limit,
        after_digest=after_digest,
        include_total=should_include_total(cursor, include_total),
    )
    items = projection["items"]
    has_more = bool(projection["has_more"])
    next_cursor = (
        encode_cursor(
            order=_CHANGE_ORDER,
            values={"path_digest": items[-1]["path_digest"]},
            tie_id=items[-1]["path_digest"],
        )
        if has_more and items
        else None
    )
    return DatasetSourceChangeList.model_validate(
        {**projection, "next_cursor": next_cursor, "has_more": has_more}
    ).model_dump()
