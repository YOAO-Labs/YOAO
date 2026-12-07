"""Explicit content revisions with immutable lineage and predecessor fencing."""

import uuid

from fastapi import HTTPException

from app.core.cursor import (
    CursorSortField,
    InvalidCursorError,
    decode_cursor,
    encode_cursor,
    should_include_total,
)
from app.schemas.dataset_source import SourceMoveCandidateList, SourceRevisionList
from app.services import dataset_registration_data as data

_REVISION_ORDER = (
    CursorSortField("path_digest", "asc"),
    CursorSortField("revision_number", "desc"),
)
_CANDIDATE_ORDER = (CursorSortField("path_digest", "asc"),)


def conflict(code):
    raise HTTPException(409, detail={"code": code})


async def append(db, source, scan, entry, result, asset, actor, *, resolution=None):
    """The caller holds Source and Dataset locks and owns the transaction."""
    resolution = resolution or {}
    revision_id = resolution.get("revision_id") or uuid.uuid4()
    code = await data.append_revision(
        db, revision_id, source, scan, entry, result, asset, actor, resolution
    )
    if code:
        if code == "access_revoked":
            raise HTTPException(403, detail={"code": code})
        conflict(code)
    return await data.revision_by_id(db, source.id, revision_id)


def result_out(revision, created=False):
    return dict(
        revision_id=revision.id,
        previous_revision_id=revision.previous_revision_id,
        revision_number=revision.revision_number,
        item_id=revision.item_id_at_accept,
        sha256=revision.content_sha256,
        created=created,
    )


async def history(db, source_id, digest, limit, *, cursor=None, include_total=None):
    after_digest = None
    after_rev = None
    if cursor is not None:
        try:
            decoded = decode_cursor(cursor, expected_order=_REVISION_ORDER)
            raw_digest = decoded.values.get("path_digest")
            raw_rev = decoded.values.get("revision_number")
            if (
                not isinstance(raw_digest, str)
                or not raw_digest
                or isinstance(raw_rev, bool)
                or not isinstance(raw_rev, int)
            ):
                raise InvalidCursorError("cursor missing revision key")
            after_digest = raw_digest
            after_rev = raw_rev
        except InvalidCursorError as exc:
            raise HTTPException(422, detail="Invalid pagination cursor") from exc
    projection = await data.revision_history(
        db,
        source_id,
        digest,
        limit,
        after_digest=after_digest,
        after_rev=after_rev,
        include_total=should_include_total(cursor, include_total),
    )
    items = projection["items"]
    has_more = bool(projection["has_more"])
    next_cursor = (
        encode_cursor(
            order=_REVISION_ORDER,
            values={
                "path_digest": items[-1]["path_digest"],
                "revision_number": items[-1]["revision_number"],
            },
            tie_id=items[-1]["revision_id"],
        )
        if has_more and items
        else None
    )
    return SourceRevisionList.model_validate(
        {**projection, "next_cursor": next_cursor, "has_more": has_more}
    ).model_dump()


async def move_candidates(db, run, digest, limit, *, cursor=None, include_total=None):
    """Same SHA is a suggestion for an explicit choice, never identity inference."""
    after_digest = None
    if cursor is not None:
        try:
            decoded = decode_cursor(cursor, expected_order=_CANDIDATE_ORDER)
            raw_digest = decoded.values.get("path_digest")
            if not isinstance(raw_digest, str) or not raw_digest:
                raise InvalidCursorError("cursor missing path_digest")
            after_digest = raw_digest
        except InvalidCursorError as exc:
            raise HTTPException(422, detail="Invalid pagination cursor") from exc
    projection = await data.move_candidates(
        db,
        run.id,
        digest,
        limit,
        after_digest=after_digest,
        include_total=should_include_total(cursor, include_total),
    )
    if projection.get("error_code"):
        conflict(projection["error_code"])
    items = projection["items"]
    has_more = bool(projection["has_more"])
    next_cursor = (
        encode_cursor(
            order=_CANDIDATE_ORDER,
            values={"path_digest": items[-1]["path_digest"]},
            tie_id=items[-1]["path_digest"],
        )
        if has_more and items
        else None
    )
    return SourceMoveCandidateList.model_validate(
        {**projection, "next_cursor": next_cursor, "has_more": has_more}
    ).model_dump()
