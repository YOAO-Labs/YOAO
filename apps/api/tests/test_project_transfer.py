"""Ownership-transfer endpoint, transaction-phase, and concurrent lock-order regressions."""

from __future__ import annotations

import asyncio
import contextlib
from types import SimpleNamespace
import uuid

from fastapi import HTTPException
import httpx
import pytest
from sqlalchemy import delete, select, text
from sqlalchemy.ext.asyncio import async_sessionmaker
from yoao_server_core.workspace.project_query_contract import (
    ProjectQueryProjectionMissing,
)

from app.application import project_workspace
from app.application.project_workspace import transfer_project_owner
from app.core.security import create_access_token
from app.db.models.project import Project
from app.db.models.project_member import ProjectMember
from app.db.models.task import Task
from app.db.models.task_batch import TaskBatch
from app.db.models.task_lock import TaskLock
from app.db.models.user import User
from app.services.identity_contracts import IdentityActorFacts
from app.services.user_lifecycle_service import change_platform_role_direct
from app.services.workspace_project_query import execute_project_query
from tests.factory import create_project, create_user

pytestmark = pytest.mark.asyncio


def _headers(user) -> dict[str, str]:
    return {
        "Authorization": f"Bearer {create_access_token(subject=str(user.id), role=user.role)}"
    }


async def _transfer(
    client: httpx.AsyncClient, project_id: uuid.UUID, new_owner_id: uuid.UUID, actor
) -> httpx.Response:
    return await client.post(
        f"/api/v1/projects/{project_id}/transfer",
        json={"new_owner_id": str(new_owner_id)},
        headers=_headers(actor),
    )


async def test_transfer_moves_ownership_to_project_admin(
    db_session, httpx_client, super_admin
):
    actor, _ = super_admin
    project = await create_project(
        db_session, owner_id=actor.id, name="Transfer Source"
    )
    target = await create_user(
        db_session,
        "project_admin",
        f"transfer-target-{uuid.uuid4().hex[:6]}@test.local",
        "PA",
    )

    response = await _transfer(httpx_client, project.id, target.id, actor)
    assert response.status_code == 200, response.text
    assert response.json()["owner_id"] == str(target.id)

    refreshed = await db_session.get(Project, project.id)
    await db_session.refresh(refreshed)
    assert refreshed.owner_id == target.id


async def test_transfer_rejects_non_project_admin_target(
    db_session, httpx_client, super_admin
):
    actor, _ = super_admin
    project = await create_project(
        db_session, owner_id=actor.id, name="Transfer Reject"
    )
    employee = await create_user(
        db_session,
        "employee",
        f"transfer-emp-{uuid.uuid4().hex[:6]}@test.local",
        "E",
    )

    response = await _transfer(httpx_client, project.id, employee.id, actor)
    assert response.status_code == 400


async def test_transfer_requires_active_target(db_session, httpx_client, super_admin):
    actor, _ = super_admin
    project = await create_project(db_session, owner_id=actor.id, name="Transfer IA")
    target = await create_user(
        db_session,
        "project_admin",
        f"transfer-inactive-{uuid.uuid4().hex[:6]}@test.local",
        "PA",
    )
    target.is_active = False
    await db_session.flush()

    response = await _transfer(httpx_client, project.id, target.id, actor)
    assert response.status_code == 404


def _dummy_request(target_id: uuid.UUID) -> SimpleNamespace:
    return SimpleNamespace(
        method="PATCH",
        url=SimpleNamespace(path=f"/api/v1/users/{target_id}/role"),
        headers={},
        client=SimpleNamespace(host="127.0.0.1"),
        state=SimpleNamespace(request_id=str(uuid.uuid4())),
    )


async def _user_role(maker, user_id: uuid.UUID) -> str:
    async with maker() as db:
        return str(
            await db.scalar(
                text("SELECT role FROM public.users WHERE id = :id"),
                {"id": user_id},
            )
        )


async def _cleanup_transfer_world(
    maker, *, user_ids: list[uuid.UUID], project_ids: list[uuid.UUID]
) -> None:
    async with maker.begin() as db:
        assert (await db.scalar(text("SELECT current_database()"))).endswith("_test")
        await db.execute(text("SET LOCAL app.allow_audit_update='true'"))
        await db.execute(
            text(
                "DELETE FROM public.audit_logs WHERE actor_id=ANY(CAST(:users AS uuid[])) "
                "OR target_id=ANY(CAST(:targets AS text[]))"
            ),
            {"users": user_ids, "targets": [str(value) for value in user_ids]},
        )
        if project_ids:
            await db.execute(
                text(
                    "DELETE FROM public.workspace_owner_transfer_operation_receipts "
                    "WHERE project_id=ANY(CAST(:projects AS uuid[]))"
                ),
                {"projects": project_ids},
            )
            task_ids = select(Task.id).where(Task.project_id.in_(project_ids))
            await db.execute(
                delete(TaskLock).where(
                    TaskLock.user_id.in_(user_ids) | TaskLock.task_id.in_(task_ids)
                )
            )
            await db.execute(delete(Task).where(Task.project_id.in_(project_ids)))
            await db.execute(
                delete(TaskBatch).where(TaskBatch.project_id.in_(project_ids))
            )
            await db.execute(
                delete(ProjectMember).where(
                    ProjectMember.user_id.in_(user_ids)
                    | ProjectMember.project_id.in_(project_ids)
                )
            )
            await db.execute(delete(Project).where(Project.id.in_(project_ids)))
        await db.execute(delete(User).where(User.id.in_(user_ids)))


async def test_transfer_and_role_demotion_preserve_owner_lock_orders(test_engine):
    maker = async_sessionmaker(test_engine, expire_on_commit=False)
    suffix = uuid.uuid4().hex
    user_ids: list[uuid.UUID] = []
    project_ids: list[uuid.UUID] = []
    transfer_task = None
    project_lock_acquired = asyncio.Event()
    release_project_lock = asyncio.Event()
    held_project_id = None

    async def committed_transfer(actor: IdentityActorFacts, project_id, new_owner_id):
        async with maker.begin() as db:
            project = await project_workspace.transfer_project_owner(
                db,
                actor=actor,
                project_id=project_id,
                new_owner_id=new_owner_id,
            )
            if project_id == held_project_id:
                project_lock_acquired.set()
                await asyncio.wait_for(release_project_lock.wait(), timeout=15)
            return project.new_owner_id

    async def demote(actor: IdentityActorFacts, target_id: uuid.UUID) -> dict:
        async with maker() as db:
            return await change_platform_role_direct(
                db,
                actor=actor,
                request=_dummy_request(target_id),
                target_user_id=target_id,
                requested_role="employee",
            )

    try:
        async with maker.begin() as db:
            operator = await create_user(
                db,
                "super_admin",
                f"write-fence-transfer-actor-{suffix}@example.test",
                "Transfer operator",
            )
            demotion_first = await create_user(
                db,
                "project_admin",
                f"demotion-first-{suffix}@example.test",
                "Demotion first owner",
            )
            first_receiver = await create_user(
                db,
                "project_admin",
                f"demotion-first-receiver-{suffix}@example.test",
                "Demotion first receiver",
            )
            demotion_project = await create_project(
                db, owner_id=demotion_first.id, name=f"Demotion first {suffix}"
            )
            transfer_first = await create_user(
                db,
                "project_admin",
                f"transfer-first-{suffix}@example.test",
                "Transfer first owner",
            )
            second_receiver = await create_user(
                db,
                "project_admin",
                f"transfer-first-receiver-{suffix}@example.test",
                "Transfer first receiver",
            )
            transfer_project = await create_project(
                db, owner_id=transfer_first.id, name=f"Transfer first {suffix}"
            )
            user_ids.extend(
                [
                    operator.id,
                    demotion_first.id,
                    first_receiver.id,
                    transfer_first.id,
                    second_receiver.id,
                ]
            )
            project_ids.extend([demotion_project.id, transfer_project.id])

        actor = IdentityActorFacts(
            id=operator.id,
            name=operator.name,
            email=operator.email,
            role="super_admin",
            is_active=True,
        )

        with pytest.raises(HTTPException) as blocked:
            await demote(actor, demotion_first.id)
        assert blocked.value.status_code == 409
        assert blocked.value.detail["reason"] == "platform_role_change_blocked"
        assert await _user_role(maker, demotion_first.id) == "project_admin"

        assert (
            await committed_transfer(actor, demotion_project.id, first_receiver.id)
            == first_receiver.id
        )
        demoted = await demote(actor, demotion_first.id)
        assert demoted["role"] == "employee"
        assert await _user_role(maker, demotion_first.id) == "employee"

        held_project_id = transfer_project.id
        transfer_task = asyncio.create_task(
            committed_transfer(actor, transfer_project.id, second_receiver.id)
        )
        await asyncio.wait_for(project_lock_acquired.wait(), timeout=10)
        with pytest.raises(HTTPException) as busy:
            await demote(actor, transfer_first.id)
        assert busy.value.status_code == 409
        assert await _user_role(maker, transfer_first.id) == "project_admin"

        release_project_lock.set()
        transferred_owner = await asyncio.wait_for(transfer_task, timeout=20)
        transfer_task = None
        assert transferred_owner == second_receiver.id
        raced_demotion = await demote(actor, transfer_first.id)
        assert raced_demotion["role"] == "employee"
        assert await _user_role(maker, transfer_first.id) == "employee"
    finally:
        release_project_lock.set()
        if transfer_task is not None:
            with contextlib.suppress(Exception):
                await asyncio.wait_for(transfer_task, timeout=20)
        await _cleanup_transfer_world(
            maker,
            user_ids=user_ids,
            project_ids=project_ids,
        )


@contextlib.asynccontextmanager
async def _transfer_phase_world(test_engine):
    maker = async_sessionmaker(test_engine, expire_on_commit=False)
    ids: list[uuid.UUID] = []
    project_id = None
    try:
        async with maker.begin() as db:
            for role in ("super_admin", "project_admin", "project_admin"):
                user = await create_user(
                    db, role, f"transfer-query-{uuid.uuid4().hex}@example.test", role
                )
                ids.append(user.id)
            project = await create_project(db, owner_id=ids[1], name="Before commit")
            project_id = project.id
        actor = IdentityActorFacts(
            id=ids[0],
            name="Accepted actor",
            email="accepted@example.test",
            role="super_admin",
            is_active=True,
        )
        yield maker, actor, project_id, ids[1], ids[2]
    finally:
        async with maker.begin() as db:
            if project_id is not None:
                await db.execute(
                    text(
                        "DELETE FROM public.workspace_owner_transfer_operation_receipts "
                        "WHERE project_id=:id"
                    ),
                    {"id": project_id},
                )
                await db.execute(delete(Project).where(Project.id == project_id))
            if ids:
                await db.execute(delete(User).where(User.id.in_(ids)))


async def test_precommit_decode_failure_keeps_caller_transfer_uncommitted(test_engine):
    async with _transfer_phase_world(test_engine) as (maker, actor, target, old, new):
        async with maker.begin() as db:
            await db.execute(
                text(
                    "UPDATE public.projects SET due_date=DATE '10000-01-01' WHERE id=:id"
                ),
                {"id": target},
            )
        async with maker() as caller:
            with pytest.raises(ValueError, match="10000"):
                await transfer_project_owner(
                    caller, actor=actor, project_id=target, new_owner_id=new
                )
            assert caller.in_transaction()
            async with maker() as observer:
                assert (
                    await observer.scalar(
                        text("SELECT owner_id FROM public.projects WHERE id=:id"),
                        {"id": target},
                    )
                    == old
                )
            await caller.rollback()
        async with maker() as observer:
            assert (
                await observer.scalar(
                    text(
                        "SELECT count(*) FROM public.workspace_owner_transfer_operation_receipts "
                        "WHERE project_id=:id"
                    ),
                    {"id": target},
                )
                == 0
            )


@pytest.mark.parametrize("mutation", ["rename", "delete", "temporal_extreme"])
async def test_accepted_transfer_projection_rereads_after_commit_without_reauthorization(
    test_engine, mutation
):
    async with _transfer_phase_world(test_engine) as (maker, actor, target, _old, new):
        async with maker() as caller:
            evidence = await transfer_project_owner(
                caller, actor=actor, project_id=target, new_owner_id=new
            )
            await caller.commit()
        async with maker.begin() as observer:
            await observer.execute(
                text("UPDATE public.users SET role='employee' WHERE id=:id"),
                {"id": actor.id},
            )
            if mutation == "delete":
                await observer.execute(delete(Project).where(Project.id == target))
            elif mutation == "temporal_extreme":
                await observer.execute(
                    text(
                        "UPDATE public.projects SET due_date=DATE '10000-01-01' WHERE id=:id"
                    ),
                    {"id": target},
                )
            else:
                await observer.execute(
                    text("UPDATE public.projects SET name='After commit' WHERE id=:id"),
                    {"id": target},
                )

        async def projection():
            async with maker() as caller:
                return await execute_project_query(
                    caller,
                    operation="get_project_projection",
                    actor=actor,
                    target_id=target,
                    projection_evidence=evidence,
                )

        if mutation == "delete":
            with pytest.raises(
                (ProjectQueryProjectionMissing, HTTPException)
            ) as missing:
                await projection()
            if isinstance(missing.value, HTTPException):
                assert missing.value.status_code == 404
        elif mutation == "temporal_extreme":
            with pytest.raises(ValueError, match="10000"):
                await projection()
        else:
            result = await projection()
            assert result["name"] == "After commit" and result["owner_id"] == new
            async with maker() as observer:
                assert (
                    await observer.scalar(
                        text("SELECT owner_id FROM public.projects WHERE id=:id"),
                        {"id": target},
                    )
                    == new
                )
