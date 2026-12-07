from __future__ import annotations

from datetime import datetime, timezone
from types import SimpleNamespace
import uuid

import pytest

from app.application.async_job_contracts import AsyncJobOperationFailure
from app.application.async_job_read import SqlAsyncJobReadAdapter
from app.core.cursor import CursorSortField, encode_cursor
from app.services.identity_account_lock_data import IdentityAccountLockData
from app.services.identity_contracts import IdentityActorStatus


class _Result:
    def __init__(self, *, rows=None, scalar=None):
        self._rows = rows or []
        self._scalar = scalar

    def scalars(self):
        return self

    def all(self):
        return self._rows

    def scalar_one(self):
        return self._scalar


class _Session:
    def __init__(self, results):
        self.results = iter(results)
        self.executed = []

    async def execute(self, statement, params=None):
        self.executed.append((statement, params))
        return next(self.results)


def _job_row(actor_id: uuid.UUID):
    now = datetime(2026, 10, 24, tzinfo=timezone.utc)
    return SimpleNamespace(
        id=uuid.uuid4(),
        kind="batch_predict",
        project_id=None,
        retained_project_id=None,
        user_id=actor_id,
        status="running",
        progress_pct=25,
        payload={"prompt": "bus"},
        result={},
        error_message=None,
        celery_task_id=None,
        started_at=now,
        completed_at=None,
        created_at=now,
        updated_at=now,
    )


@pytest.mark.asyncio
async def test_list_calls_identity_once_then_separate_page_and_total(monkeypatch):
    actor_id = uuid.uuid4()
    row = _job_row(actor_id)
    session = _Session([_Result(rows=[row]), _Result(scalar=3)])
    status_reads = []

    async def read_actor_status(_self, requested_actor_id):
        status_reads.append(requested_actor_id)
        return IdentityActorStatus(
            id=actor_id,
            role="employee",
            is_active=True,
        )

    monkeypatch.setattr(IdentityAccountLockData, "read_actor_status", read_actor_status)
    response = await SqlAsyncJobReadAdapter(session).list_jobs(
        actor_id=actor_id,
        status=["pending", "running"],
        kind=["future_kind", "batch_predict"],
        project_id=None,
        search="  bus  ",
        limit=7,
    )

    assert status_reads == [actor_id]
    assert response.total == 3
    assert response.has_more is False
    assert response.next_cursor is None
    assert [item.id for item in response.items] == [row.id]
    assert len(session.executed) == 2
    page_statement, page_params = session.executed[0]
    total_statement, total_params = session.executed[1]
    assert "yoao_jobs_v1.async_job_list_page_cursor" in str(page_statement)
    assert page_statement.get_execution_options()["populate_existing"] is True
    assert "yoao_jobs_v1.async_job_list_total" in str(total_statement)
    assert page_params["actor_id"] == total_params["actor_id"] == actor_id
    assert page_params["platform_role"] == total_params["platform_role"] == "employee"
    assert (
        page_params["statuses"]
        == total_params["statuses"]
        == [
            "pending",
            "running",
        ]
    )
    assert (
        page_params["kinds"]
        == total_params["kinds"]
        == [
            "future_kind",
            "batch_predict",
        ]
    )
    assert page_params["search_pattern"] == total_params["search_pattern"] == "%bus%"
    assert page_params["limit"] == 8
    assert page_params["cursor_created_at"] is None
    assert page_params["cursor_id"] is None
    assert "limit" not in total_params
    assert "cursor_created_at" not in total_params


@pytest.mark.asyncio
async def test_list_skips_total_on_cursor_page_and_rejects_bad_cursor(monkeypatch):
    actor_id = uuid.uuid4()
    row1 = _job_row(actor_id)
    row2 = _job_row(actor_id)
    cursor = encode_cursor(
        order=(CursorSortField("created_at", "desc"),),
        values={"created_at": row1.created_at},
        tie_id=row1.id,
    )
    session = _Session([_Result(rows=[row1, row2])])

    async def read_actor_status(_self, requested_actor_id):
        return IdentityActorStatus(id=actor_id, role="employee", is_active=True)

    monkeypatch.setattr(IdentityAccountLockData, "read_actor_status", read_actor_status)
    response = await SqlAsyncJobReadAdapter(session).list_jobs(
        actor_id=actor_id,
        status=None,
        kind=None,
        project_id=None,
        search=None,
        limit=1,
        cursor=cursor,
    )
    assert [item.id for item in response.items] == [row1.id]
    assert response.has_more is True
    assert response.next_cursor is not None
    assert response.total is None
    assert len(session.executed) == 1
    assert session.executed[0][1]["cursor_id"] == row1.id

    with pytest.raises(AsyncJobOperationFailure) as exc_info:
        await SqlAsyncJobReadAdapter(_Session([])).list_jobs(
            actor_id=actor_id,
            status=None,
            kind=None,
            project_id=None,
            search=None,
            limit=10,
            cursor="not-a-valid-cursor",
        )
    assert exc_info.value.status_code == 422


@pytest.mark.asyncio
async def test_inactive_actor_returns_empty_without_calling_jobs(monkeypatch):
    actor_id = uuid.uuid4()
    session = _Session([])

    async def read_actor_status(_self, requested_actor_id):
        assert requested_actor_id == actor_id
        return IdentityActorStatus(
            id=actor_id,
            role="employee",
            is_active=False,
        )

    monkeypatch.setattr(IdentityAccountLockData, "read_actor_status", read_actor_status)

    response = await SqlAsyncJobReadAdapter(session).list_jobs(
        actor_id=actor_id,
        status=None,
        kind=None,
        project_id=None,
        search=None,
        limit=50,
    )

    assert response.items == []
    assert response.total == 0
    assert response.has_more is False
    assert response.next_cursor is None
    assert session.executed == []
