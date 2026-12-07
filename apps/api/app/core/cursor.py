"""Unified keyset cursor pagination codec and SQLAlchemy predicate helpers."""

from __future__ import annotations

import base64
import json
import uuid
from collections.abc import Callable, Mapping, Sequence
from dataclasses import dataclass
from datetime import date, datetime, timezone
from decimal import Decimal
from typing import Any, Generic, Literal, TypeVar

from fastapi import HTTPException
from sqlalchemy import and_, or_
from sqlalchemy.sql.elements import ColumnElement

SortDirection = Literal["asc", "desc"]
T = TypeVar("T")


class InvalidCursorError(ValueError):
    """Raised when a pagination cursor is malformed or does not match the sort order."""


@dataclass(frozen=True, slots=True)
class CursorSortField:
    name: str
    direction: SortDirection = "desc"
    nulls_last: bool = False

    def token(self) -> str:
        suffix = ":nl" if self.nulls_last else ""
        return f"{self.name}:{self.direction}{suffix}"


@dataclass(frozen=True, slots=True)
class DecodedCursor:
    order: str
    values: dict[str, Any]
    tie_id: str


@dataclass(frozen=True, slots=True)
class CursorSlice(Generic[T]):
    items: list[T]
    next_cursor: str | None
    has_more: bool


def order_fingerprint(order: Sequence[CursorSortField] | str) -> str:
    if isinstance(order, str):
        return order
    return ",".join(field.token() for field in order)


def _serialize_value(value: Any) -> Any:
    if value is None or isinstance(value, (bool, int, float, str)):
        return value
    if isinstance(value, (list, tuple)):
        return [_serialize_value(item) for item in value]
    if isinstance(value, (datetime, date)):
        return value.isoformat()
    if isinstance(value, (uuid.UUID, Decimal)):
        return str(value)
    return str(value)


def encode_cursor(
    *,
    order: Sequence[CursorSortField] | str,
    values: Mapping[str, Any],
    tie_id: uuid.UUID | int | str,
) -> str:
    tie_str = str(tie_id)
    if not tie_str:
        raise ValueError("tie_id must not be empty")
    payload = {
        "o": order_fingerprint(order),
        "v": {key: _serialize_value(val) for key, val in values.items()},
        "id": tie_str,
    }
    raw = json.dumps(payload, ensure_ascii=False, separators=(",", ":")).encode("utf-8")
    return base64.urlsafe_b64encode(raw).decode("ascii").rstrip("=")


def decode_cursor_raw(
    cursor: str,
    *,
    expected_order: Sequence[CursorSortField] | str,
) -> DecodedCursor:
    if not isinstance(cursor, str) or not cursor:
        raise InvalidCursorError("empty pagination cursor")
    try:
        padding = "=" * (-len(cursor) % 4)
        decoded_bytes = base64.urlsafe_b64decode(cursor + padding)
        payload = json.loads(decoded_bytes.decode("utf-8"))
    except (ValueError, TypeError, UnicodeDecodeError, json.JSONDecodeError) as exc:
        raise InvalidCursorError("malformed pagination cursor") from exc

    if not isinstance(payload, dict):
        raise InvalidCursorError("cursor payload must be an object")

    expected = order_fingerprint(expected_order)
    if payload.get("o") != expected:
        raise InvalidCursorError("cursor sort order mismatch")

    tie_id = payload.get("id")
    if not isinstance(tie_id, str) or not tie_id:
        raise InvalidCursorError("cursor missing tie_id")

    values = payload.get("v")
    if not isinstance(values, dict):
        raise InvalidCursorError("cursor missing values")

    return DecodedCursor(order=expected, values=values, tie_id=tie_id)


def decode_cursor(
    cursor: str,
    *,
    expected_order: Sequence[CursorSortField] | str,
    detail: str = "Invalid pagination cursor",
) -> DecodedCursor:
    try:
        return decode_cursor_raw(cursor, expected_order=expected_order)
    except InvalidCursorError as exc:
        raise HTTPException(status_code=422, detail=detail) from exc


def parse_cursor_datetime(raw: Any, *, field_name: str = "created_at") -> datetime:
    if isinstance(raw, datetime):
        return raw
    if not isinstance(raw, str) or not raw:
        raise InvalidCursorError(f"cursor missing datetime field {field_name}")
    try:
        return datetime.fromisoformat(raw)
    except ValueError as exc:
        raise InvalidCursorError(
            f"invalid datetime in cursor field {field_name}"
        ) from exc


def parse_cursor_uuid(raw: Any, *, field_name: str = "id") -> uuid.UUID:
    if isinstance(raw, uuid.UUID):
        return raw
    if not isinstance(raw, str) or not raw:
        raise InvalidCursorError(f"cursor missing uuid field {field_name}")
    try:
        return uuid.UUID(raw)
    except ValueError as exc:
        raise InvalidCursorError(f"invalid uuid in cursor field {field_name}") from exc


def parse_cursor_int(raw: Any, *, field_name: str = "id") -> int:
    if isinstance(raw, bool):
        raise InvalidCursorError(f"invalid int in cursor field {field_name}")
    if isinstance(raw, int):
        return raw
    if not isinstance(raw, str) or not raw:
        raise InvalidCursorError(f"cursor missing int field {field_name}")
    try:
        return int(raw)
    except ValueError as exc:
        raise InvalidCursorError(f"invalid int in cursor field {field_name}") from exc


def parse_cursor_str(raw: Any, *, field_name: str = "name") -> str:
    if not isinstance(raw, str) or not raw:
        raise InvalidCursorError(f"cursor missing string field {field_name}")
    return raw


CREATED_ID_DESC_ORDER = (CursorSortField("created_at", "desc"),)


def encode_created_cursor(
    created_at: datetime | str,
    tie_id: uuid.UUID | int | str,
    *,
    order: Sequence[CursorSortField] | str = CREATED_ID_DESC_ORDER,
) -> str:
    return encode_cursor(
        order=order,
        values={"created_at": created_at},
        tie_id=tie_id,
    )


def decode_created_uuid_cursor(
    cursor: str,
    *,
    order: Sequence[CursorSortField] | str = CREATED_ID_DESC_ORDER,
    detail: str = "Invalid pagination cursor",
) -> tuple[datetime, uuid.UUID]:
    try:
        decoded = decode_cursor_raw(cursor, expected_order=order)
        ts = parse_cursor_datetime(decoded.values.get("created_at"))
        if ts.utcoffset() is None:
            raise InvalidCursorError("cursor datetime missing timezone")
        uid = parse_cursor_uuid(decoded.tie_id)
    except InvalidCursorError as exc:
        raise HTTPException(status_code=422, detail=detail) from exc
    return ts.astimezone(timezone.utc), uid


def decode_created_int_cursor(
    cursor: str,
    *,
    order: Sequence[CursorSortField] | str = CREATED_ID_DESC_ORDER,
    detail: str = "Invalid pagination cursor",
) -> tuple[datetime, int]:
    try:
        decoded = decode_cursor_raw(cursor, expected_order=order)
        ts = parse_cursor_datetime(decoded.values.get("created_at"))
        if ts.utcoffset() is None:
            raise InvalidCursorError("cursor datetime missing timezone")
        row_id = parse_cursor_int(decoded.tie_id)
    except InvalidCursorError as exc:
        raise HTTPException(status_code=422, detail=detail) from exc
    return ts.astimezone(timezone.utc), row_id


def _column_after(
    column: ColumnElement[Any],
    value: Any,
    direction: SortDirection,
    nulls_last: bool,
) -> tuple[ColumnElement[bool] | None, ColumnElement[bool]]:
    """Return (strictly_after_expr, equal_expr) for one sort key."""
    if value is None:
        if nulls_last:
            return None, column.is_(None)
        return column.is_not(None), column.is_(None)

    strict = column < value if direction == "desc" else column > value
    if nulls_last:
        strict = or_(strict, column.is_(None))
    return strict, column == value


def keyset_after(
    columns: Sequence[tuple[ColumnElement[Any], Any, SortDirection, bool]],
    tie_column: ColumnElement[Any],
    tie_value: Any,
    *,
    tie_direction: SortDirection = "desc",
) -> ColumnElement[bool]:
    """Build a multi-column lexicographic keyset WHERE predicate."""
    branches: list[ColumnElement[bool]] = []
    equalities: list[ColumnElement[bool]] = []

    for column, value, direction, nulls_last in columns:
        strict, eq = _column_after(column, value, direction, nulls_last)
        if strict is not None:
            branches.append(and_(*equalities, strict) if equalities else strict)
        equalities.append(eq)

    tie_strict = (
        tie_column < tie_value if tie_direction == "desc" else tie_column > tie_value
    )
    branches.append(and_(*equalities, tie_strict) if equalities else tie_strict)
    return or_(*branches) if len(branches) > 1 else branches[0]


def slice_cursor_page(
    rows: Sequence[T],
    limit: int,
    encode_item: Callable[[T], str],
) -> CursorSlice[T]:
    """Slice a ``limit + 1`` query result into items, next_cursor, and has_more."""
    if limit < 1:
        raise ValueError("limit must be >= 1")
    has_more = len(rows) > limit
    items = list(rows[:limit])
    next_cursor = encode_item(items[-1]) if has_more and items else None
    return CursorSlice(items=items, next_cursor=next_cursor, has_more=has_more)


def should_include_total(cursor: str | None, include_total: bool | None) -> bool:
    """Compute exact total on first page by default; skip COUNT(*) on deep pages unless asked."""
    if include_total is not None:
        return include_total
    return cursor is None
