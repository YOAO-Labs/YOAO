"""Real-PostgreSQL Session.get parity for Workspace project reads."""

from __future__ import annotations

import uuid

import pytest
from sqlalchemy import delete, event, inspect as sa_inspect, text
from sqlalchemy.ext.asyncio import async_sessionmaker

from app.db.models.project import Project
from app.db.models.task import Task
from app.services.project_access import get_workspace_project
from tests.factory import create_project, create_user


def _identity_state(row: Project, session) -> dict[str, object]:
    state = sa_inspect(row)
    return {
        "persistent": state.persistent,
        "deleted": state.deleted,
        "detached": state.detached,
        "attached": row in session,
        "expired": state.expired,
    }


def _pending_task(project_id: uuid.UUID) -> Task:
    suffix = uuid.uuid4().hex[:8]
    return Task(
        id=uuid.uuid4(),
        project_id=project_id,
        display_id=f"T-WSGET-{suffix}",
        file_name=f"wsget-{suffix}.png",
        file_path=f"wsget/{suffix}.png",
        file_type="image",
        status="pending",
    )


@pytest.mark.asyncio
async def test_default_get_returns_partially_expired_identity_without_sql_or_flush(
    db_session, project_admin
):
    owner, _ = project_admin
    project = await create_project(db_session, owner_id=owner.id, name="cached")
    loaded = await get_workspace_project(
        db_session, actor_id=owner.id, project_id=project.id
    )
    assert loaded is project

    db_session.expire(project, ["name"])
    assert not sa_inspect(project).expired
    assert "name" in sa_inspect(project).expired_attributes

    pending = _pending_task(project.id)
    db_session.add(pending)
    statements: list[str] = []
    flushes: list[int] = []

    def record_sql(_conn, _cursor, statement, _params, _context, _many):
        statements.append(statement)

    def record_flush(_session, _flush_context, _instances):
        flushes.append(1)

    engine = db_session.bind.sync_engine
    event.listen(engine, "before_cursor_execute", record_sql)
    event.listen(db_session.sync_session, "before_flush", record_flush)
    try:
        result = await get_workspace_project(
            db_session, actor_id=owner.id, project_id=project.id
        )
    finally:
        event.remove(engine, "before_cursor_execute", record_sql)
        event.remove(db_session.sync_session, "before_flush", record_flush)

    assert result is project
    assert statements == []
    assert flushes == []
    assert pending in db_session.new


@pytest.mark.asyncio
async def test_populate_existing_reads_owner_and_refreshes_identity(
    db_session, project_admin
):
    owner, _ = project_admin
    project = await create_project(db_session, owner_id=owner.id, name="initial")
    await db_session.execute(
        text("UPDATE public.projects SET name = 'database' WHERE id = :id"),
        {"id": project.id},
    )

    statements: list[str] = []

    def record_sql(_conn, _cursor, statement, _params, _context, _many):
        statements.append(statement.lower())

    engine = db_session.bind.sync_engine
    event.listen(engine, "before_cursor_execute", record_sql)
    try:
        result = await get_workspace_project(
            db_session,
            actor_id=owner.id,
            project_id=project.id,
            populate_existing=True,
        )
    finally:
        event.remove(engine, "before_cursor_execute", record_sql)

    assert result is project
    assert project.name == "database"
    assert any("yoao_workspace_v1.project_access_step" in sql for sql in statements)
    assert not any(
        "from projects" in sql or "from public.projects" in sql for sql in statements
    )


@pytest.mark.asyncio
async def test_expired_dirty_autoflush_preserves_local_mutation_and_flushes(
    test_engine,
):
    sessions = async_sessionmaker(test_engine, expire_on_commit=False)
    owner_id: uuid.UUID | None = None
    legacy_id: uuid.UUID | None = None
    workspace_id: uuid.UUID | None = None
    try:
        async with sessions.begin() as setup:
            actor = await create_user(
                setup,
                "project_admin",
                f"ws-dirty-{uuid.uuid4().hex}@test.local",
                "Workspace dirty owner",
            )
            legacy_project = await create_project(
                setup, owner_id=actor.id, name="before"
            )
            workspace_project = await create_project(
                setup, owner_id=actor.id, name="before"
            )
            owner_id = actor.id
            legacy_id = legacy_project.id
            workspace_id = workspace_project.id

        async with sessions() as legacy, sessions() as workspace:
            legacy_row = await legacy.get(Project, legacy_id)
            workspace_row = await get_workspace_project(
                workspace, actor_id=owner_id, project_id=workspace_id
            )
            assert legacy_row is not None and workspace_row is not None

            async with sessions.begin() as writer:
                await writer.execute(
                    text(
                        "UPDATE public.projects SET status = 'completed' "
                        "WHERE id IN (:a, :b)"
                    ),
                    {"a": legacy_id, "b": workspace_id},
                )

            legacy.expire(legacy_row)
            workspace.expire(workspace_row)
            legacy_row.name = "pending local"
            workspace_row.name = "pending local"

            assert legacy.autoflush is True and workspace.autoflush is True
            legacy_result = await legacy.get(Project, legacy_id)
            workspace_result = await get_workspace_project(
                workspace, actor_id=owner_id, project_id=workspace_id
            )

            assert legacy_result is legacy_row
            assert workspace_result is workspace_row
            assert workspace_row.name == legacy_row.name == "pending local"
            assert workspace_row.status == legacy_row.status == "completed"
            assert not sa_inspect(workspace_row).unloaded
            assert workspace.autoflush is True
            stored_name = await workspace.scalar(
                text("SELECT name FROM public.projects WHERE id = :id"),
                {"id": workspace_id},
            )
            assert stored_name == "pending local"
            await legacy.rollback()
            await workspace.rollback()
    finally:
        async with sessions.begin() as cleanup:
            project_ids = [pid for pid in (legacy_id, workspace_id) if pid is not None]
            if project_ids:
                await cleanup.execute(
                    delete(Project).where(Project.id.in_(project_ids))
                )
            if owner_id is not None:
                await cleanup.execute(
                    text("DELETE FROM public.users WHERE id = :id"), {"id": owner_id}
                )


@pytest.mark.asyncio
@pytest.mark.parametrize("actor_present", [False, True])
@pytest.mark.parametrize("autoflush", [False, True])
async def test_expired_missing_project_removes_identity_retries_and_rolls_back(
    test_engine, actor_present, autoflush
):
    sessions = async_sessionmaker(test_engine, expire_on_commit=False)
    owner_id: uuid.UUID | None = None
    target_id: uuid.UUID | None = None
    anchor_id: uuid.UUID | None = None
    try:
        async with sessions.begin() as setup:
            actor = await create_user(
                setup,
                "project_admin",
                f"ws-get-{uuid.uuid4().hex}@test.local",
                "Workspace get owner",
            )
            target = await create_project(setup, owner_id=actor.id, name="target")
            anchor = await create_project(setup, owner_id=actor.id, name="anchor")
            owner_id = actor.id
            target_id = target.id
            anchor_id = anchor.id

        actor_id = owner_id if actor_present else None
        expected_fn = (
            "yoao_workspace_v1.project_access_step"
            if actor_present
            else "yoao_workspace_v1.read_project_row"
        )

        async with sessions() as legacy, sessions() as workspace:
            legacy_row = await legacy.get(Project, target_id)
            workspace_row = await get_workspace_project(
                workspace, actor_id=actor_id, project_id=target_id
            )
            assert legacy_row is not None and workspace_row is not None

            async with sessions.begin() as deleter:
                await deleter.execute(
                    text("DELETE FROM public.projects WHERE id = :id"),
                    {"id": target_id},
                )

            legacy_sp = await legacy.begin_nested()
            workspace_sp = await workspace.begin_nested()
            legacy.expire(legacy_row)
            workspace.expire(workspace_row)

            legacy_pending = _pending_task(anchor_id)
            workspace_pending = _pending_task(anchor_id)
            legacy.add(legacy_pending)
            workspace.add(workspace_pending)
            legacy.autoflush = autoflush
            workspace.autoflush = autoflush

            statements: list[str] = []

            def record_sql(_conn, _cursor, statement, _params, _context, _many):
                statements.append(statement.lower())

            event.listen(test_engine.sync_engine, "before_cursor_execute", record_sql)
            try:
                legacy_missing = await legacy.get(Project, target_id)
                statements.clear()
                workspace_missing = await get_workspace_project(
                    workspace, actor_id=actor_id, project_id=target_id
                )
            finally:
                event.remove(
                    test_engine.sync_engine, "before_cursor_execute", record_sql
                )

            assert legacy_missing is None and workspace_missing is None
            assert _identity_state(workspace_row, workspace) == _identity_state(
                legacy_row, legacy
            )
            assert sa_inspect(workspace_row).deleted is True
            assert workspace_row not in workspace
            assert (workspace_pending in workspace.new) is (not autoflush)
            assert (workspace_pending in workspace.new) == (
                legacy_pending in legacy.new
            )
            owner_reads = [sql for sql in statements if expected_fn in sql]
            assert len(owner_reads) == 2

            await legacy_sp.rollback()
            await workspace_sp.rollback()
            assert _identity_state(workspace_row, workspace) == _identity_state(
                legacy_row, legacy
            )
            assert sa_inspect(workspace_row).persistent is True
            assert sa_inspect(workspace_row).deleted is False
            assert workspace_row in workspace

            assert (
                await legacy.get(Project, target_id) is None
                and await get_workspace_project(
                    workspace, actor_id=actor_id, project_id=target_id
                )
                is None
            )
            assert sa_inspect(workspace_row).deleted is True
            await legacy.rollback()
            await workspace.rollback()
            assert _identity_state(workspace_row, workspace) == _identity_state(
                legacy_row, legacy
            )
            assert sa_inspect(workspace_row).persistent is True
            assert workspace_row in workspace
    finally:
        async with sessions.begin() as cleanup:
            project_ids = [pid for pid in (target_id, anchor_id) if pid is not None]
            if project_ids:
                await cleanup.execute(
                    delete(Task).where(Task.project_id.in_(project_ids))
                )
                await cleanup.execute(
                    delete(Project).where(Project.id.in_(project_ids))
                )
            if owner_id is not None:
                await cleanup.execute(
                    text("DELETE FROM public.users WHERE id = :id"), {"id": owner_id}
                )
