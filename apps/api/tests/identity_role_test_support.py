"""Owned process, actor and database bindings used by identity acceptance tests."""

from __future__ import annotations

import asyncio
import os
import socket
import subprocess
import time
import uuid
from dataclasses import dataclass

import httpx
import pytest
from app.db.models.project import Project
from app.db.models.project_member import ProjectMember
from app.db.models.task import Task
from app.db.models.task_batch import TaskBatch
from app.db.models.task_lock import TaskLock
from app.db.models.user import User
from app.modules.identity.security import create_access_token, hash_password
from sqlalchemy import delete, select, text
from sqlalchemy.engine import make_url
from sqlalchemy.ext.asyncio import async_sessionmaker

from tests.test_asset_storage_cleanup_runtime import _inspect_docker, _verify_postgres


def _port():
    with socket.socket() as listener:
        listener.bind(("127.0.0.1", 0))
        return listener.getsockname()[1]


def _dsn(kind, test_engine):
    raw = os.environ[f"AAP_MODULE_DATA_IDENTITY_{kind}_URL"]
    value = make_url(raw)
    assert (value.host, value.port, value.database) == (
        test_engine.url.host,
        test_engine.url.port,
        test_engine.url.database,
    )
    assert value.database.endswith("_test") and os.environ.get(
        "AAP_MODULE_DATA_PG_CONTAINER_ID"
    )
    _verify_postgres(value)
    return value.set(drivername="postgresql").render_as_string(hide_password=False)


@dataclass
class Process:
    process: subprocess.Popen
    log: object
    origin: str

    def stop(self):
        if self.process.poll() is None:
            self.process.terminate()
            try:
                self.process.wait(timeout=8)
            except subprocess.TimeoutExpired:
                self.process.kill()
                self.process.wait(timeout=5)
        self.log.close()


def _start(command, environment, cwd, log_path, port, ready):
    log = log_path.open("wb")
    process = subprocess.Popen(
        command,
        env=environment,
        cwd=cwd,
        stdin=subprocess.DEVNULL,
        stdout=log,
        stderr=subprocess.STDOUT,
        start_new_session=True,
    )
    result = Process(process, log, f"http://127.0.0.1:{port}")
    try:
        deadline = time.monotonic() + 40
        while time.monotonic() < deadline:
            assert process.poll() is None, "Owned service exited before readiness"
            try:
                if (
                    httpx.get(
                        result.origin + ready, trust_env=False, timeout=2
                    ).status_code
                    == 200
                ):
                    return result
            except httpx.HTTPError:
                pass
            time.sleep(0.1)
        pytest.fail("Owned service did not become ready")
    except BaseException:
        result.stop()
        raise


async def _world(test_engine, *, password=None):
    maker = async_sessionmaker(test_engine, expire_on_commit=False)
    actor = uuid.uuid4()
    async with maker.begin() as db:
        db.add(
            User(
                id=actor,
                email=f"identity-live-{actor}@example.test",
                name="Live Identity user",
                password_hash=(
                    await asyncio.to_thread(hash_password, password)
                    if password is not None
                    else "fixture-only"
                ),
                role="super_admin",
                is_active=True,
            )
        )
    return maker, actor


def _platform_role_request(
    operation, token, target_id, role, *, operation_id=None, request_id=None
):
    operation_id = operation_id or uuid.uuid4()
    request_id = request_id or uuid.uuid4()
    method = "GET" if operation == "preview_role_change" else "PATCH"
    path = f"/api/v1/users/{target_id}/role"
    if operation == "preview_role_change":
        path += f"/preview?role={role}"
    return {
        "schema": "aap-identity-platform-roles/v1",
        "operation": operation,
        "operation_id": str(operation_id),
        "token": token,
        "audit_context": {
            "method": method,
            "path": path,
            "ip": "127.0.0.1",
            "request_id": str(request_id),
        },
        "payload": {"target_user_id": str(target_id), "role": role},
    }


def _role_token(user_id, role, secret, generation=0):
    return create_access_token(
        str(user_id), role, secret=secret, expire_minutes=15, gen=generation
    )


async def _cleanup_platform_roles(maker, *, user_ids, project_ids=(), operation_ids=()):
    users = [uuid.UUID(str(value)) for value in user_ids]
    projects = [uuid.UUID(str(value)) for value in project_ids]
    operations = [uuid.UUID(str(value)) for value in operation_ids]
    async with maker.begin() as db:
        assert (await db.scalar(text("SELECT current_database()"))).endswith("_test")
        await db.execute(text("SET LOCAL app.allow_audit_update='true'"))
        await db.execute(
            text(
                "DELETE FROM public.identity_platform_role_operation_receipts "
                "WHERE actor_id=ANY(CAST(:users AS uuid[])) "
                "OR target_user_id=ANY(CAST(:users AS uuid[])) "
                "OR operation_id=ANY(CAST(:operations AS uuid[]))"
            ),
            {"users": users, "operations": operations},
        )
        await db.execute(
            text(
                "DELETE FROM public.audit_logs WHERE actor_id=ANY(CAST(:users AS uuid[])) "
                "OR target_id=ANY(CAST(:targets AS text[]))"
            ),
            {"users": users, "targets": [str(value) for value in users]},
        )
        if projects:
            task_ids = select(Task.id).where(Task.project_id.in_(projects))
            await db.execute(
                delete(TaskLock).where(
                    TaskLock.user_id.in_(users) | TaskLock.task_id.in_(task_ids)
                )
            )
            await db.execute(delete(Task).where(Task.project_id.in_(projects)))
            await db.execute(
                delete(TaskBatch).where(TaskBatch.project_id.in_(projects))
            )
            await db.execute(
                delete(ProjectMember).where(
                    ProjectMember.user_id.in_(users)
                    | ProjectMember.project_id.in_(projects)
                )
            )
            await db.execute(delete(Project).where(Project.id.in_(projects)))
        await db.execute(delete(User).where(User.id.in_(users)))


async def _user_snapshot(maker, user_id):
    async with maker() as db:
        row = (
            (
                await db.execute(
                    text(
                        "SELECT users.id, email, name, role, is_active, credential_generation, "
                        "preferences FROM public.users JOIN public.identity_account_preferences AS prefs "
                        "ON prefs.user_id=users.id WHERE users.id=:id"
                    ),
                    {"id": user_id},
                )
            )
            .mappings()
            .one()
        )
        return dict(row)


def _verify_redis():
    assert os.environ.get("YOAO_WORKTREE_MODE") == "test"
    url = make_url(os.environ["REDIS_URL"])
    assert url.host in {"127.0.0.1", "localhost"}
    details = _inspect_docker(os.environ["AAP_MODULE_DATA_REDIS_CONTAINER_NAME"])
    assert (
        details["Config"]["Labels"]["org.yoao.worktree-owner"]
        == os.environ["AAP_MODULE_DATA_REDIS_OWNER"]
    )
    ports = details["NetworkSettings"]["Ports"]["6379/tcp"]
    assert len(ports) == 1 and ports[0]["HostIp"] == "127.0.0.1"
    assert int(ports[0]["HostPort"]) == url.port
    return url
