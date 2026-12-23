"""Durable PostgreSQL SQL-protocol recovery tests for chunked dataset task creation."""

from __future__ import annotations

import json
import uuid

import pytest
from sqlalchemy import text
from sqlalchemy.ext.asyncio import async_sessionmaker

from app.application.dataset_deletion import unlink_dataset_from_project
from app.db.models.dataset import Dataset, DatasetItem, ProjectDataset
from app.db.models.project import Project
from app.db.models.user import User

pytestmark = [pytest.mark.asyncio]

_ASSOCIATE = text(
    "SELECT yoao_assets_v1.associate_project("
    "CAST(:actor_id AS uuid), CAST(:dataset_id AS uuid), "
    "CAST(:project_id AS uuid))"
)
_ACCEPT = text(
    "SELECT yoao_labeling_v1.accept_dataset_task_creation("
    "CAST(:operation_id AS uuid), CAST(:actor_id AS uuid), "
    "CAST(:dataset_id AS uuid), CAST(:project_id AS uuid), "
    "CAST(:association_id AS uuid), CAST(:job_id AS uuid), "
    "'generic'::text, 2::integer)"
)
_PREPARE = text(
    "SELECT yoao_labeling_v1.prepare_dataset_task_creation("
    "CAST(:operation_id AS uuid), NULL::jsonb)"
)
_READ = text(
    "SELECT yoao_labeling_v1.read_dataset_task_creation(CAST(:operation_id AS uuid))"
)
_ADVANCE = text(
    "SELECT yoao_labeling_v1.advance_dataset_task_creation("
    "CAST(:operation_id AS uuid), CAST(:chunk_index AS integer))"
)
_CREATE_JOB = text(
    "SELECT yoao_jobs_v1.create_task_creation_job("
    "CAST(:operation_id AS uuid), CAST(:actor_id AS uuid), "
    "CAST(:dataset_id AS uuid), CAST(:project_id AS uuid), "
    "CAST(:association_id AS uuid))"
)
_CLAIM_JOB = text(
    "SELECT yoao_jobs_v1.claim_task_creation_job("
    "CAST(:job_id AS uuid), CAST(:execution_id AS text))"
)
_CANCEL_JOB = text(
    "SELECT yoao_jobs_v1.cancel_task_creation_job("
    "CAST(:actor_id AS uuid), CAST(:job_id AS uuid))"
)


def _json_value(value: object) -> dict:
    parsed = json.loads(value) if isinstance(value, str) else value
    assert isinstance(parsed, dict)
    return parsed


def _success(payload: object, schema: str | None = None) -> dict:
    reply = _json_value(payload)
    if schema is not None:
        assert reply.get("schema") == schema, reply
    assert reply.get("ok") is True, reply
    return reply["data"]


async def _seed(test_engine, *, item_count: int) -> dict:
    suffix = uuid.uuid4().hex
    actor_id = uuid.uuid4()
    dataset_id = uuid.uuid4()
    project_id = uuid.uuid4()
    association_id = uuid.uuid4()
    item_ids = [uuid.uuid4() for _ in range(item_count)]
    maker = async_sessionmaker(test_engine, expire_on_commit=False)
    async with maker.begin() as owner:
        owner.add(
            User(
                id=actor_id,
                email=f"task-durability-{suffix}@example.test",
                name="Task durability actor",
                password_hash="fixture-only",
                role="project_admin",
                is_active=True,
            )
        )
        await owner.flush()
        owner.add_all(
            [
                Dataset(
                    id=dataset_id,
                    display_id=f"D-DUR-{suffix[:12]}",
                    name=f"Durability dataset {suffix[:8]}",
                    data_type="image",
                    created_by=actor_id,
                ),
                Project(
                    id=project_id,
                    display_id=f"P-DUR-{suffix[:12]}",
                    name=f"Durability project {suffix[:8]}",
                    type_label="图像-检测",
                    type_key="image-det",
                    owner_id=actor_id,
                    total_tasks=0,
                ),
            ]
        )
        await owner.flush()
        owner.add(
            ProjectDataset(
                id=association_id,
                project_id=project_id,
                dataset_id=dataset_id,
            )
        )
        owner.add_all(
            [
                DatasetItem(
                    id=item_id,
                    dataset_id=dataset_id,
                    file_name=f"item-{idx}.jpg",
                    file_path=f"durability/{suffix}/{idx}.jpg",
                    file_type="image",
                )
                for idx, item_id in enumerate(item_ids)
            ]
        )
    return {
        "actor_id": actor_id,
        "dataset_id": dataset_id,
        "project_id": project_id,
        "association_id": association_id,
        "item_ids": item_ids,
    }


async def _cleanup(test_engine, fixture: dict, operation_ids: list[uuid.UUID]) -> None:
    async with test_engine.begin() as owner:
        await owner.execute(text("SET LOCAL app.allow_audit_update='true'"))
        for op_id in operation_ids:
            await owner.execute(
                text(
                    "DELETE FROM public.task_creation_chunks WHERE operation_id = :op_id"
                ),
                {"op_id": op_id},
            )
            await owner.execute(
                text("DELETE FROM public.task_creation_operations WHERE id = :op_id"),
                {"op_id": op_id},
            )
            await owner.execute(
                text("DELETE FROM public.async_jobs WHERE id = :op_id"),
                {"op_id": op_id},
            )
        for statement in (
            "DELETE FROM public.dataset_unlink_operations WHERE dataset_id = :dataset_id",
            "DELETE FROM public.audit_logs WHERE actor_id = :actor_id",
            "DELETE FROM public.tasks WHERE project_id = :project_id",
            "DELETE FROM public.project_datasets WHERE dataset_id = :dataset_id AND project_id = :project_id",
            "DELETE FROM public.dataset_items WHERE dataset_id = :dataset_id",
            "DELETE FROM public.datasets WHERE id = :dataset_id",
            "DELETE FROM public.projects WHERE id = :project_id",
            "DELETE FROM public.users WHERE id = :actor_id",
        ):
            await owner.execute(
                text(statement),
                {
                    "project_id": fixture["project_id"],
                    "dataset_id": fixture["dataset_id"],
                    "actor_id": fixture["actor_id"],
                },
            )


async def _database_facts(test_engine, fixture: dict, operation_id: uuid.UUID) -> dict:
    async with test_engine.connect() as owner:
        task_count = await owner.scalar(
            text("SELECT count(*) FROM public.tasks WHERE project_id = :pid"),
            {"pid": fixture["project_id"]},
        )
        distinct_items = await owner.scalar(
            text(
                "SELECT count(DISTINCT dataset_item_id) FROM public.tasks WHERE project_id = :pid"
            ),
            {"pid": fixture["project_id"]},
        )
        total_tasks = await owner.scalar(
            text("SELECT total_tasks FROM public.projects WHERE id = :pid"),
            {"pid": fixture["project_id"]},
        )
        chunk_count = await owner.scalar(
            text(
                "SELECT count(*) FROM public.task_creation_chunks WHERE operation_id = :op"
            ),
            {"op": operation_id},
        )
        op_row = (
            (
                await owner.execute(
                    text(
                        "SELECT state, total, next_chunk, processed, created "
                        "FROM public.task_creation_operations WHERE id = :op"
                    ),
                    {"op": operation_id},
                )
            )
            .mappings()
            .one()
        )
    return {
        "task_count": task_count,
        "distinct_items": distinct_items,
        "state": op_row["state"],
        "total": op_row["total"],
        "next_chunk": op_row["next_chunk"],
        "processed": op_row["processed"],
        "created": op_row["created"],
        "total_tasks": total_tasks,
        "chunk_count": chunk_count,
    }


async def _advance_next_chunk(test_engine, operation_id: uuid.UUID) -> dict:
    async with test_engine.begin() as conn:
        read_reply = _json_value(
            await conn.scalar(_READ, {"operation_id": operation_id})
        )
        if not read_reply.get("ok"):
            return read_reply
        summary = read_reply["data"]
        if summary["state"] == "completed":
            return {"ok": True, "completed": True, "summary": summary}
        return _json_value(
            await conn.scalar(
                _ADVANCE,
                {
                    "operation_id": operation_id,
                    "chunk_index": summary["next_chunk"],
                },
            )
        )


async def test_chunked_creation_resumes_after_restart_and_actor_deactivation(
    test_engine,
):
    fixture = await _seed(test_engine, item_count=5)
    operation_id, denied_operation_id = uuid.uuid4(), uuid.uuid4()
    try:
        async with test_engine.begin() as owner:
            _success(
                await owner.scalar(
                    _ACCEPT,
                    {
                        "operation_id": operation_id,
                        "actor_id": fixture["actor_id"],
                        "dataset_id": fixture["dataset_id"],
                        "project_id": fixture["project_id"],
                        "association_id": fixture["association_id"],
                        "job_id": None,
                    },
                ),
                "aap-task-creation/v1",
            )
            prepared = _success(
                await owner.scalar(_PREPARE, {"operation_id": operation_id}),
                "aap-task-creation/v1",
            )
            assert prepared["total"] == 5

        chunk0 = _success(
            await _advance_next_chunk(test_engine, operation_id),
            "aap-task-creation-chunk/v1",
        )
        assert (chunk0["chunk_index"], chunk0["created"], chunk0["next_chunk"]) == (
            0,
            2,
            1,
        )

        async with test_engine.begin() as owner:
            await owner.execute(
                text("UPDATE public.users SET is_active = false WHERE id = :id"),
                {"id": fixture["actor_id"]},
            )
            denied = _json_value(
                await owner.scalar(
                    _ACCEPT,
                    {
                        "operation_id": denied_operation_id,
                        "actor_id": fixture["actor_id"],
                        "dataset_id": fixture["dataset_id"],
                        "project_id": fixture["project_id"],
                        "association_id": fixture["association_id"],
                        "job_id": None,
                    },
                )
            )
            assert denied["ok"] is False
            assert denied["error"]["code"] == "account_not_active"

        chunk1 = _success(
            await _advance_next_chunk(test_engine, operation_id),
            "aap-task-creation-chunk/v1",
        )
        assert (chunk1["chunk_index"], chunk1["created"], chunk1["next_chunk"]) == (
            1,
            2,
            2,
        )
        chunk2 = _success(
            await _advance_next_chunk(test_engine, operation_id),
            "aap-task-creation-chunk/v1",
        )
        assert (chunk2["chunk_index"], chunk2["created"], chunk2["complete"]) == (
            2,
            1,
            True,
        )

        facts = await _database_facts(test_engine, fixture, operation_id)
        assert facts == {
            "task_count": 5,
            "distinct_items": 5,
            "state": "completed",
            "total": 5,
            "next_chunk": 3,
            "processed": 5,
            "created": 5,
            "total_tasks": 5,
            "chunk_count": 3,
        }
    finally:
        await _cleanup(test_engine, fixture, [operation_id, denied_operation_id])


async def test_unlink_relink_changes_association_generation_before_next_chunk(
    test_engine,
):
    fixture = await _seed(test_engine, item_count=4)
    operation_id = uuid.uuid4()
    try:
        async with test_engine.begin() as owner:
            _success(
                await owner.scalar(
                    _ACCEPT,
                    {
                        "operation_id": operation_id,
                        "actor_id": fixture["actor_id"],
                        "dataset_id": fixture["dataset_id"],
                        "project_id": fixture["project_id"],
                        "association_id": fixture["association_id"],
                        "job_id": None,
                    },
                ),
                "aap-task-creation/v1",
            )
            _success(
                await owner.scalar(_PREPARE, {"operation_id": operation_id}),
                "aap-task-creation/v1",
            )

        chunk0 = _success(
            await _advance_next_chunk(test_engine, operation_id),
            "aap-task-creation-chunk/v1",
        )
        assert (chunk0["chunk_index"], chunk0["created"]) == (0, 2)

        maker = async_sessionmaker(test_engine, expire_on_commit=False)
        async with maker.begin() as owner:
            unlinked = await unlink_dataset_from_project(
                owner,
                fixture["dataset_id"],
                fixture["project_id"],
                actor_id=fixture["actor_id"],
                cleanup_bucket="creation-handoff-cache",
            )
            assert unlinked is not None and unlinked["deleted_tasks"] == 2

        async with test_engine.begin() as owner:
            relinked = _success(
                await owner.scalar(
                    _ASSOCIATE,
                    {
                        "actor_id": fixture["actor_id"],
                        "dataset_id": fixture["dataset_id"],
                        "project_id": fixture["project_id"],
                    },
                ),
                "aap-dataset-association/v1",
            )
            assert uuid.UUID(relinked["link_id"]) != fixture["association_id"]

        rejected = await _advance_next_chunk(test_engine, operation_id)
        assert rejected["ok"] is False
        assert rejected["error"]["code"] == "association_changed"

        facts = await _database_facts(test_engine, fixture, operation_id)
        assert facts["task_count"] == 0
        assert facts["state"] == "running"
        assert facts["next_chunk"] == 1
    finally:
        await _cleanup(test_engine, fixture, [operation_id])


async def test_cancelled_job_blocks_new_chunk_after_committed_partial_progress(
    test_engine,
):
    fixture = await _seed(test_engine, item_count=4)
    operation_id = uuid.uuid4()
    try:
        async with test_engine.begin() as owner:
            _success(
                await owner.scalar(
                    _CREATE_JOB,
                    {
                        "operation_id": operation_id,
                        "actor_id": fixture["actor_id"],
                        "dataset_id": fixture["dataset_id"],
                        "project_id": fixture["project_id"],
                        "association_id": fixture["association_id"],
                    },
                ),
                "aap-task-creation-job-command/v1",
            )
            _success(
                await owner.scalar(
                    _CLAIM_JOB,
                    {"job_id": operation_id, "execution_id": "durability-exec-1"},
                ),
            )
            _success(
                await owner.scalar(
                    _ACCEPT,
                    {
                        "operation_id": operation_id,
                        "actor_id": fixture["actor_id"],
                        "dataset_id": fixture["dataset_id"],
                        "project_id": fixture["project_id"],
                        "association_id": fixture["association_id"],
                        "job_id": operation_id,
                    },
                ),
                "aap-task-creation/v1",
            )
            _success(
                await owner.scalar(_PREPARE, {"operation_id": operation_id}),
                "aap-task-creation/v1",
            )

        chunk0 = _success(
            await _advance_next_chunk(test_engine, operation_id),
            "aap-task-creation-chunk/v1",
        )
        assert (chunk0["chunk_index"], chunk0["created"]) == (0, 2)

        async with test_engine.begin() as owner:
            cancelled = _success(
                await owner.scalar(
                    _CANCEL_JOB,
                    {"actor_id": fixture["actor_id"], "job_id": operation_id},
                ),
            )
            assert cancelled["status"] == "cancelled"

        rejected = await _advance_next_chunk(test_engine, operation_id)
        assert rejected["ok"] is False
        assert rejected["error"]["code"] == "job_cancelled"

        facts = await _database_facts(test_engine, fixture, operation_id)
        assert facts["task_count"] == 2
        assert facts["state"] == "running"
        assert facts["next_chunk"] == 1
    finally:
        await _cleanup(test_engine, fixture, [operation_id])
