from __future__ import annotations

import uuid
from datetime import datetime, timezone

import pytest
from fastapi import HTTPException
from sqlalchemy import (
    Column,
    DateTime,
    Integer,
    MetaData,
    String,
    Table,
    create_engine,
    select,
)

from app.core.cursor import (
    CursorSortField,
    InvalidCursorError,
    decode_cursor,
    decode_cursor_raw,
    encode_cursor,
    keyset_after,
    parse_cursor_datetime,
    parse_cursor_uuid,
    should_include_total,
    slice_cursor_page,
)


def test_encode_decode_roundtrip_and_type_parsers():
    order = (CursorSortField("created_at", "desc"),)
    ts = datetime(2026, 12, 7, 10, 30, 15, 123456, tzinfo=timezone.utc)
    uid = uuid.uuid4()

    token = encode_cursor(order=order, values={"created_at": ts}, tie_id=uid)
    decoded = decode_cursor(token, expected_order=order)
    assert decoded.order == "created_at:desc"
    assert parse_cursor_datetime(decoded.values["created_at"]) == ts
    assert parse_cursor_uuid(decoded.tie_id) == uid


def test_decode_rejects_sort_mismatch_and_malformed_tokens():
    order_a = (CursorSortField("created_at", "desc"),)
    order_b = (CursorSortField("created_at", "asc"),)
    token = encode_cursor(
        order=order_a, values={"created_at": "2026-12-07T00:00:00Z"}, tie_id="1"
    )

    with pytest.raises(InvalidCursorError):
        decode_cursor_raw(token, expected_order=order_b)

    with pytest.raises(HTTPException) as exc_info:
        decode_cursor(token, expected_order=order_b)
    assert exc_info.value.status_code == 422

    for bad in ("", "!!!not-base64!!!", "e30", "W10"):
        with pytest.raises(HTTPException) as bad_exc:
            decode_cursor(bad, expected_order=order_a)
        assert bad_exc.value.status_code == 422


def test_slice_cursor_page_and_include_total_defaults():
    items = ["a", "b", "c"]
    sliced = slice_cursor_page(items, limit=2, encode_item=lambda x: f"cur:{x}")
    assert sliced.items == ["a", "b"]
    assert sliced.has_more is True
    assert sliced.next_cursor == "cur:b"

    exact = slice_cursor_page(["a", "b"], limit=2, encode_item=lambda x: f"cur:{x}")
    assert exact.items == ["a", "b"]
    assert exact.has_more is False
    assert exact.next_cursor is None

    assert should_include_total(None, None) is True
    assert should_include_total("abc", None) is False
    assert should_include_total("abc", True) is True
    assert should_include_total(None, False) is False


def test_keyset_after_multi_column_nulls_last_and_concurrent_insert():
    metadata = MetaData()
    tbl = Table(
        "items",
        metadata,
        Column("id", Integer, primary_key=True),
        Column("score", Integer, nullable=True),
        Column("created_at", DateTime, nullable=False),
        Column("label", String, nullable=False),
    )
    engine = create_engine("sqlite:///:memory:")
    metadata.create_all(engine)

    t1 = datetime(2026, 12, 1, 10, 0, 0)
    t2 = datetime(2026, 12, 2, 10, 0, 0)
    t3 = datetime(2026, 12, 3, 10, 0, 0)

    with engine.begin() as conn:
        conn.execute(
            tbl.insert(),
            [
                {"id": 1, "score": 90, "created_at": t2, "label": "p1"},
                {"id": 2, "score": 90, "created_at": t1, "label": "p2"},
                {"id": 3, "score": 50, "created_at": t2, "label": "p3"},
                {"id": 4, "score": None, "created_at": t3, "label": "p4"},
                {"id": 5, "score": None, "created_at": t1, "label": "p5"},
            ],
        )

        order_by = (
            tbl.c.score.is_(None).asc(),
            tbl.c.score.desc(),
            tbl.c.created_at.desc(),
            tbl.c.id.desc(),
        )
        page1 = conn.execute(select(tbl).order_by(*order_by).limit(3)).fetchall()
        assert [r.id for r in page1] == [1, 2, 3]

        conn.execute(
            tbl.insert(),
            [{"id": 99, "score": 100, "created_at": t3, "label": "new-head"}],
        )

        last = page1[-1]
        pred = keyset_after(
            [
                (tbl.c.score, last.score, "desc", True),
                (tbl.c.created_at, last.created_at, "desc", False),
            ],
            tbl.c.id,
            last.id,
            tie_direction="desc",
        )
        page2 = conn.execute(
            select(tbl).where(pred).order_by(*order_by).limit(3)
        ).fetchall()
        assert [r.id for r in page2] == [4, 5]

        first_null = page2[0]
        pred_null = keyset_after(
            [
                (tbl.c.score, first_null.score, "desc", True),
                (tbl.c.created_at, first_null.created_at, "desc", False),
            ],
            tbl.c.id,
            first_null.id,
            tie_direction="desc",
        )
        page3 = conn.execute(
            select(tbl).where(pred_null).order_by(*order_by).limit(3)
        ).fetchall()
        assert [r.id for r in page3] == [5]
