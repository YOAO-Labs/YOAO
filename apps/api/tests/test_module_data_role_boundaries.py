"""PostgreSQL least-privilege, transaction-sharing, and temp-table isolation tests for module roles."""

from __future__ import annotations

import json
from pathlib import Path
from uuid import UUID, uuid4

import pytest
from sqlalchemy import text
from sqlalchemy.exc import DBAPIError
from sqlalchemy.ext.asyncio import AsyncEngine, async_sessionmaker, create_async_engine

from app.db.models.dataset import Dataset, DatasetItem, ProjectDataset
from app.db.models.project import Project
from app.db.models.user import User
from tests.grant_script import (
    MODULE_OWNER_ROLES,
    apply_grant_script,
    isolated_login,
    run_psql,
)

ROOT = Path(__file__).resolve().parents[3]
pytestmark = [pytest.mark.asyncio]


async def _seed_case(
    grant_engine: AsyncEngine, *, item_count: int
) -> dict[str, object]:
    suffix = uuid4().hex
    case = {
        "user_id": uuid4(),
        "dataset_id": uuid4(),
        "project_id": uuid4(),
        "association_id": uuid4(),
        "item_ids": tuple(uuid4() for _ in range(item_count)),
    }
    maker = async_sessionmaker(grant_engine, expire_on_commit=False)
    async with maker.begin() as owner:
        owner.add(
            User(
                id=case["user_id"],
                email=f"module-role-{suffix}@example.test",
                name="Module role boundary",
                password_hash="unused-test-hash",
            )
        )
        await owner.flush()
        owner.add_all(
            [
                Dataset(
                    id=case["dataset_id"],
                    display_id=f"D-MRB-{suffix[:12]}",
                    name="Module role dataset",
                    data_type="image",
                    created_by=case["user_id"],
                ),
                Project(
                    id=case["project_id"],
                    display_id=f"P-MRB-{suffix[:12]}",
                    name="Module role project",
                    type_label="图像-检测",
                    type_key="image-det",
                    owner_id=case["user_id"],
                    total_tasks=0,
                ),
            ]
        )
        await owner.flush()
        owner.add(
            ProjectDataset(
                id=case["association_id"],
                project_id=case["project_id"],
                dataset_id=case["dataset_id"],
            )
        )
        owner.add_all(
            [
                DatasetItem(
                    id=item_id,
                    dataset_id=case["dataset_id"],
                    file_name=f"asset-{idx}.jpg",
                    file_path=f"module-role/{suffix}/{idx}.jpg",
                    file_type="image",
                )
                for idx, item_id in enumerate(case["item_ids"])
            ]
        )
    return case


async def _cleanup_case(grant_engine: AsyncEngine, case: dict[str, object]) -> None:
    async with grant_engine.begin() as conn:
        for statement in (
            "DELETE FROM public.tasks WHERE project_id = :project_id",
            "DELETE FROM public.task_append_operations WHERE dataset_id = :dataset_id",
            "DELETE FROM public.project_datasets WHERE id = :association_id",
            "DELETE FROM public.dataset_items WHERE dataset_id = :dataset_id",
            "DELETE FROM public.datasets WHERE id = :dataset_id",
            "DELETE FROM public.projects WHERE id = :project_id",
            "DELETE FROM public.users WHERE id = :user_id",
        ):
            await conn.execute(
                text(statement),
                {
                    "project_id": case["project_id"],
                    "dataset_id": case["dataset_id"],
                    "association_id": case["association_id"],
                    "user_id": case["user_id"],
                },
            )


async def _append(
    connection, dataset_id: UUID, item_ids: tuple[UUID, ...], operation_id: UUID
) -> dict:
    value = await connection.scalar(
        text(
            "SELECT yoao_labeling_v1.append_dataset_items("
            "CAST(:dataset_id AS uuid), CAST(:item_ids AS uuid[]), "
            "CAST(:operation_id AS uuid))"
        ),
        {
            "dataset_id": dataset_id,
            "item_ids": list(item_ids),
            "operation_id": operation_id,
        },
    )
    return json.loads(value) if isinstance(value, str) else value


async def _owner_counts(
    grant_engine: AsyncEngine,
    case: dict[str, object],
    item_id: UUID,
    operation_id: UUID,
):
    async with grant_engine.connect() as owner:
        task_count = await owner.scalar(
            text(
                "SELECT count(*) FROM public.tasks "
                "WHERE project_id = :project_id AND dataset_item_id = :item_id"
            ),
            {"project_id": case["project_id"], "item_id": item_id},
        )
        receipt_count = await owner.scalar(
            text(
                "SELECT count(*) FROM public.task_append_operations "
                "WHERE operation_id = :operation_id"
            ),
            {"operation_id": operation_id},
        )
        total_tasks = await owner.scalar(
            text("SELECT total_tasks FROM public.projects WHERE id = :project_id"),
            {"project_id": case["project_id"]},
        )
    return task_count, receipt_count, total_tasks


def _sqlstate(error: DBAPIError) -> str | None:
    pending = [error.orig]
    seen: set[int] = set()
    while pending:
        cur = pending.pop()
        if id(cur) in seen:
            continue
        seen.add(id(cur))
        state = getattr(cur, "sqlstate", None)
        if state:
            return state
        pending.extend(
            nested
            for nested in (
                getattr(cur, "__cause__", None),
                getattr(cur, "__context__", None),
            )
            if nested is not None
        )
    return None


async def test_workflow_and_cleanup_roles_enforce_least_privilege_and_tx_boundaries(
    grant_engine,
):
    migration_url = grant_engine.url
    case = await _seed_case(grant_engine, item_count=2)
    first_item, second_item = case["item_ids"]
    async with (
        isolated_login(grant_engine, "mrb_workflow") as (workflow_role, workflow_pw),
        isolated_login(grant_engine, "mrb_cleanup") as (cleanup_role, cleanup_pw),
        isolated_login(grant_engine, "mrb_maskgc") as (mask_gc_role, _),
        isolated_login(grant_engine, "mrb_ingress") as (ingress_role, _),
        isolated_login(grant_engine, "mrb_routing") as (routing_role, _),
    ):
        applied = await apply_grant_script(
            migration_url,
            ROOT / "infra/docker/pg-module-owners-grants.sql",
            {
                **dict(MODULE_OWNER_ROLES),
                "workflow_role": workflow_role,
                "asset_cleanup_role": cleanup_role,
                "mask_gc_role": mask_gc_role,
                "inference_registry_ingress_role": ingress_role,
                "inference_routing_role": routing_role,
            },
        )
        assert applied.returncode == 0, applied.stderr

        workflow_engine = create_async_engine(
            grant_engine.url.set(username=workflow_role, password=workflow_pw),
            hide_parameters=True,
        )
        cleanup_engine = create_async_engine(
            grant_engine.url.set(username=cleanup_role, password=cleanup_pw),
            hide_parameters=True,
        )
        try:
            async with workflow_engine.connect() as conn:
                for relation in (
                    "public.users",
                    "public.projects",
                    "public.datasets",
                    "public.tasks",
                    "public.task_append_operations",
                    "public.asset_storage_deletions",
                ):
                    assert not await conn.scalar(
                        text(
                            "SELECT has_table_privilege(current_user, :rel, "
                            "'SELECT,INSERT,UPDATE,DELETE,TRUNCATE,REFERENCES,TRIGGER')"
                        ),
                        {"rel": relation},
                    ), relation
                with pytest.raises(DBAPIError) as denied:
                    await conn.execute(
                        text("SELECT id FROM public.dataset_items LIMIT 1")
                    )
                assert _sqlstate(denied.value) == "42501"
                await conn.rollback()

            async with cleanup_engine.connect() as cleanup:
                assert await cleanup.scalar(
                    text(
                        "SELECT has_schema_privilege(current_user, 'yoao_assets_v1', 'USAGE')"
                    )
                )
                assert not await cleanup.scalar(
                    text(
                        "SELECT has_schema_privilege(current_user, 'yoao_labeling_v1', 'USAGE')"
                    )
                )
                for allowed_fn in (
                    "yoao_assets_v1.pending_storage_deletions_v2(text,timestamptz,uuid,uuid,integer)",
                    "yoao_assets_v1.complete_storage_deletion(uuid,uuid)",
                    "yoao_assets_v1.claim_image_garbage(uuid,integer,integer)",
                    "yoao_assets_v1.complete_image_garbage(uuid,uuid)",
                ):
                    assert await cleanup.scalar(
                        text(
                            "SELECT has_function_privilege(current_user, :sig, 'EXECUTE')"
                        ),
                        {"sig": allowed_fn},
                    ), allowed_fn
            async with grant_engine.connect() as owner_conn:
                for denied_fn in (
                    "yoao_assets_v1.lock_dataset_reference(uuid)",
                    "yoao_assets_v1.associate_project(uuid,uuid,uuid)",
                    "yoao_workspace_v1.unlink_dataset(uuid,uuid,uuid,uuid,text,jsonb)",
                ):
                    assert not await owner_conn.scalar(
                        text("SELECT has_function_privilege(:role, :sig, 'EXECUTE')"),
                        {"role": cleanup_role, "sig": denied_fn},
                    ), denied_fn

            rb_op, psql_op, frozen_op = uuid4(), uuid4(), uuid4()
            async with workflow_engine.connect() as caller:
                tx = await caller.begin()
                receipt = await _append(
                    caller, case["dataset_id"], (first_item,), rb_op
                )
                assert receipt["created"] == 1
                await tx.rollback()
            assert await _owner_counts(grant_engine, case, first_item, rb_op) == (
                0,
                0,
                0,
            )

            native_sql = (
                "BEGIN;\n"
                "SELECT current_user || '|' || current_database();\n"
                "SELECT yoao_labeling_v1.append_dataset_items("
                ":'dataset_id'::uuid, ARRAY[:'item_id'::uuid], :'operation_id'::uuid);\n"
                "ROLLBACK;\n"
            )
            psql_res = await run_psql(
                migration_url,
                sql=native_sql,
                variables={
                    "dataset_id": str(case["dataset_id"]),
                    "item_id": str(second_item),
                    "operation_id": str(psql_op),
                },
                username=workflow_role,
                password=workflow_pw,
            )
            assert psql_res.returncode == 0, psql_res.stderr
            lines = psql_res.stdout.splitlines()
            assert lines[0] == f"{workflow_role}|{migration_url.database}"
            assert json.loads(lines[1])["created"] == 1
            assert await _owner_counts(grant_engine, case, second_item, psql_op) == (
                0,
                0,
                0,
            )

            async with grant_engine.begin() as owner:
                await owner.execute(
                    text(
                        f'GRANT TEMP ON DATABASE "{migration_url.database}" TO "{workflow_role}"'
                    )
                )
            async with workflow_engine.begin() as caller:
                await caller.execute(
                    text(
                        "CREATE TEMP TABLE projects (id uuid, total_tasks integer) ON COMMIT DROP"
                    )
                )
                first = await _append(
                    caller, case["dataset_id"], (first_item,), frozen_op
                )
            assert first["created"] == 1
            async with grant_engine.begin() as owner:
                await owner.execute(
                    text("DELETE FROM public.project_datasets WHERE id = :aid"),
                    {"aid": case["association_id"]},
                )
            async with workflow_engine.begin() as caller:
                replay = await _append(
                    caller, case["dataset_id"], (first_item,), frozen_op
                )
            assert replay == first
            assert await _owner_counts(grant_engine, case, first_item, frozen_op) == (
                1,
                1,
                1,
            )
        finally:
            await workflow_engine.dispose()
            await cleanup_engine.dispose()
            await _cleanup_case(grant_engine, case)
