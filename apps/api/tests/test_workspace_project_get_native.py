"""Current Project reads through the Workspace owner."""

from __future__ import annotations

import os
import uuid

import pytest
from sqlalchemy import delete, event, inspect as sa_inspect, text

from app.db.models.project import Project
from app.db.models.task import Task
from app.services.labeling_core_read_relations import get_core_row, task_row
from app.services.project_access import get_workspace_project
from tests.factory import create_project
from tests.test_workspace_project_authority_locking import (
    _assert_private_denied,
    _world,
)

pytestmark = [
    pytest.mark.asyncio,
    pytest.mark.skipif(
        os.getenv("AAP_MODULE_DATA_ROLE_ACCEPTANCE") != "1",
        reason="requires the owned module-data verifier",
    ),
]


@pytest.mark.parametrize("actor_present", [False, True])
async def test_project_read_observes_committed_changes_and_missing_project(
    test_engine, actor_present
):
    async with _world(test_engine) as (owner, api, world, _url):
        actor_id = world["member_id"] if actor_present else None
        async with owner.begin() as writer:
            project = await writer.get(Project, world["project_id"])
            project.name = "Current project"
        async with api() as db:
            await _assert_private_denied(db)
            project = await get_workspace_project(
                db, actor_id=actor_id, project_id=world["project_id"]
            )
            assert project.id == world["project_id"]
            assert project.name == "Current project"
            assert (
                await get_workspace_project(
                    db, actor_id=actor_id, project_id=uuid.uuid4()
                )
                is None
            )


async def test_restricted_api_task_access_uses_read_only_owner_snapshots(test_engine):
    from app.services.task_access import resolve_task_access
    from tests.factory import create_task

    async with _world(test_engine) as (owner, api, world, _url):
        async with owner.begin() as seed:
            task = await create_task(seed, project_id=world["project_id"])
            task_id = task.id
        try:
            async with api() as db:
                await db.execute(text("SET TRANSACTION READ ONLY"))
                await _assert_private_denied(db)
                before = (
                    await db.execute(text("SELECT pg_backend_pid(),txid_current()"))
                ).one()
                task = await get_core_row(db, task_row, task_id)
                access = await resolve_task_access(
                    db, task=task, actor_id=world["member_id"]
                )
                assert (
                    access.project_id == world["project_id"]
                    and access.project_role == "annotator"
                )
                assert (
                    await db.execute(text("SELECT pg_backend_pid(),txid_current()"))
                ).one() == before
        finally:
            async with owner.begin() as cleanup:
                await cleanup.execute(delete(Task).where(Task.id == task_id))


async def test_restricted_api_training_authority_keeps_existing_owner_fences(
    test_engine,
):
    from app.services.training_datasets import bind_training_authority
    from tests.test_workspace_project_access_step_native import _assert_nowait_conflict

    async with _world(test_engine) as (_owner, api, world, _url):
        async with api() as db:
            await _assert_private_denied(db)
            before = (
                await db.execute(text("SELECT pg_backend_pid(),txid_current()"))
            ).one()
            await bind_training_authority(db).assert_authority(
                project_id=world["project_id"], actor_id=world["owner_id"]
            )
            assert (
                await db.execute(text("SELECT pg_backend_pid(),txid_current()"))
            ).one() == before
            for table, identity in (
                ("users", world["owner_id"]),
                ("projects", world["project_id"]),
            ):
                await _assert_nowait_conflict(
                    test_engine,
                    f"SELECT id FROM public.{table} WHERE id=$1 FOR UPDATE NOWAIT",
                    identity,
                )


def _project_identity_state(row: Project, session) -> dict[str, object]:
    state = sa_inspect(row)
    return {
        "persistent": state.persistent,
        "deleted": state.deleted,
        "detached": state.detached,
        "attached": row in session,
        "expired": state.expired,
    }


@pytest.mark.parametrize("actor_present", [False, True])
async def test_strict_login_project_identity_expiry_missing_retry_and_rollback(
    test_engine, actor_present
):
    async with _world(test_engine) as (owner, api, world, _url):
        actor_id = world["member_id"] if actor_present else None
        expected_fn = (
            "yoao_workspace_v1.project_access_step"
            if actor_present
            else "yoao_workspace_v1.read_project_row"
        )
        async with owner.begin() as seed:
            disposable = await create_project(
                seed, owner_id=world["owner_id"], name="Strict disposable"
            )
            target_id = disposable.id

        try:
            async with owner() as legacy, api() as strict:
                await _assert_private_denied(strict)

                statements: list[str] = []
                flushes: list[int] = []

                def record_sql(_conn, _cursor, statement, _params, _context, _many):
                    statements.append(statement.lower())

                original_flush = strict.flush

                async def trace_flush(*args, **kwargs):
                    flushes.append(1)
                    return await original_flush(*args, **kwargs)

                strict_engine = strict.bind.sync_engine
                strict.flush = trace_flush
                event.listen(strict_engine, "before_cursor_execute", record_sql)
                try:
                    legacy_row = await legacy.get(Project, target_id)
                    strict_row = await get_workspace_project(
                        strict, actor_id=actor_id, project_id=target_id
                    )
                    assert legacy_row is not None and strict_row is not None

                    strict.expire(strict_row, ["name"])
                    assert not sa_inspect(strict_row).expired
                    assert "name" in sa_inspect(strict_row).expired_attributes
                    statements.clear()
                    flushes.clear()
                    assert (
                        await get_workspace_project(
                            strict, actor_id=actor_id, project_id=target_id
                        )
                        is strict_row
                    )
                    assert statements == []
                    assert flushes == []

                    async with owner.begin() as deleter:
                        await deleter.execute(
                            delete(Project).where(Project.id == target_id)
                        )

                    for autoflush in (False, True):
                        legacy_sp = await legacy.begin_nested()
                        strict_sp = await strict.begin_nested()
                        legacy.expire(legacy_row)
                        strict.expire(strict_row)
                        legacy.autoflush = autoflush
                        strict.autoflush = autoflush

                        statements.clear()
                        flushes.clear()
                        assert await legacy.get(Project, target_id) is None
                        assert (
                            await get_workspace_project(
                                strict, actor_id=actor_id, project_id=target_id
                            )
                            is None
                        )
                        assert _project_identity_state(
                            strict_row, strict
                        ) == _project_identity_state(legacy_row, legacy)
                        assert sa_inspect(strict_row).deleted is True
                        assert strict_row not in strict
                        owner_reads = [sql for sql in statements if expected_fn in sql]
                        assert len(owner_reads) == 2
                        assert len(flushes) == (2 if autoflush else 0)
                        assert not any(
                            "from projects" in sql
                            or "from public.projects" in sql
                            or "update public.projects" in sql
                            or "update projects" in sql
                            or "delete from public.projects" in sql
                            or "delete from projects" in sql
                            for sql in statements
                        )

                        statements.clear()
                        await legacy_sp.rollback()
                        await strict_sp.rollback()
                        assert _project_identity_state(
                            strict_row, strict
                        ) == _project_identity_state(legacy_row, legacy)
                        assert sa_inspect(strict_row).persistent is True
                        assert sa_inspect(strict_row).deleted is False
                        assert strict_row in strict
                        assert not any("projects" in sql for sql in statements)

                    dirty_sp = await strict.begin_nested()
                    strict.expire(strict_row)
                    strict_row.name = "local stale dirty"
                    strict.autoflush = True
                    statements.clear()
                    flushes.clear()
                    assert (
                        await get_workspace_project(
                            strict, actor_id=actor_id, project_id=target_id
                        )
                        is None
                    )
                    assert sa_inspect(strict_row).deleted is True
                    assert strict_row not in strict
                    assert len([sql for sql in statements if expected_fn in sql]) == 2
                    assert len(flushes) == 1
                    assert not any(
                        "from projects" in sql
                        or "from public.projects" in sql
                        or "update public.projects" in sql
                        or "update projects" in sql
                        or "delete from public.projects" in sql
                        or "delete from projects" in sql
                        for sql in statements
                    )
                    statements.clear()
                    await dirty_sp.rollback()
                    assert sa_inspect(strict_row).persistent is True
                    assert sa_inspect(strict_row).deleted is False
                    assert strict_row in strict
                    assert not any("projects" in sql for sql in statements)

                    strict.autoflush = True
                    legacy.autoflush = True
                    legacy.expire(legacy_row)
                    strict.expire(strict_row)
                    statements.clear()
                    assert await legacy.get(Project, target_id) is None
                    assert (
                        await get_workspace_project(
                            strict, actor_id=actor_id, project_id=target_id
                        )
                        is None
                    )
                    assert sa_inspect(strict_row).deleted is True
                    statements.clear()
                    await legacy.rollback()
                    await strict.rollback()
                    assert _project_identity_state(
                        strict_row, strict
                    ) == _project_identity_state(legacy_row, legacy)
                    assert sa_inspect(strict_row).persistent is True
                    assert strict_row in strict
                    assert not any("projects" in sql for sql in statements)
                finally:
                    strict.flush = original_flush
                    event.remove(strict_engine, "before_cursor_execute", record_sql)
        finally:
            async with owner.begin() as cleanup:
                await cleanup.execute(delete(Project).where(Project.id == target_id))
