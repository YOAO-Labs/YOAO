"""Verify PostgreSQL role boundaries for retained full-video tracker inputs and retention facts."""

from __future__ import annotations

from pathlib import Path

import pytest
from sqlalchemy import text
from yoao_media_video_inputs import tracker as c

from tests.grant_script import apply_grant_script, isolated_login

ROOT = Path(__file__).resolve().parents[3]
pytestmark = [pytest.mark.asyncio]


async def _function_allowed(db, role: str, signature: str) -> bool:
    return bool(
        await db.scalar(
            text(
                "SELECT pg_catalog.has_function_privilege(:role,:signature,'EXECUTE')"
            ),
            {"role": role, "signature": signature},
        )
    )


async def test_tracker_clients_have_only_their_control_and_worker_operations(
    grant_engine,
):
    async with (
        isolated_login(grant_engine, "media_ctrl") as (control_role, _),
        isolated_login(grant_engine, "media_work") as (worker_role, _),
    ):
        applied = await apply_grant_script(
            grant_engine.url,
            ROOT / "infra/docker/pg-assets-grants.sql",
            {
                "assets_owner": "assets_code",
                "asset_media_control_role": control_role,
                "asset_media_worker_role": worker_role,
            },
            capability="media",
        )
        assert applied.returncode == 0, applied.stderr

        async with grant_engine.connect() as db:
            for name, operation in c.TRACKER_OPERATIONS.items():
                signature = (
                    operation.namespace
                    + "."
                    + name
                    + "("
                    + ",".join(operation.sql_types)
                    + ")"
                )
                for role, expected in (
                    (control_role, operation.role == "control"),
                    (worker_role, operation.role == "worker"),
                ):
                    assert await _function_allowed(db, role, signature) is expected, (
                        role,
                        signature,
                    )

            referenced = "yoao_labeling_v1.video_tracker_input_referenced(uuid)"
            assert await _function_allowed(db, "assets_code", referenced)
            assert not await _function_allowed(db, worker_role, referenced)
            assert not await _function_allowed(db, control_role, referenced)

            for table in (
                "video_tracker_jobs",
                "video_tracker_input_scopes",
                "annotation_video_tracker_input_sources",
                "annotations",
                "tasks",
            ):
                assert not await db.scalar(
                    text(
                        "SELECT pg_catalog.has_any_column_privilege("
                        ":role,:table,'SELECT,INSERT,UPDATE,REFERENCES')"
                    ),
                    {"role": control_role, "table": "public." + table},
                ), table


async def test_tracker_owners_keep_private_rows_and_cross_owner_reads_narrow(
    grant_engine,
):
    async with grant_engine.connect() as db:
        for table in (
            "video_tracker_jobs",
            "video_tracker_input_scopes",
            "annotation_video_tracker_input_sources",
            "annotations",
            "tasks",
        ):
            assert not await db.scalar(
                text(
                    "SELECT pg_catalog.has_any_column_privilege("
                    ":role,:table,'SELECT,INSERT,UPDATE,REFERENCES')"
                ),
                {"role": "assets_code", "table": "public." + table},
            ), table
        for table in (
            "asset_accepted_video_inputs",
            "asset_accepted_video_input_attempts",
            "asset_accepted_video_times",
            "asset_accepted_video_frames",
        ):
            assert not await db.scalar(
                text(
                    "SELECT pg_catalog.has_any_column_privilege("
                    ":role,:table,'SELECT,INSERT,UPDATE,REFERENCES')"
                ),
                {"role": "labeling_code", "table": "public." + table},
            ), table

        for operation, definition in c.ASSETS_OPERATIONS.items():
            signature = (
                "yoao_assets_v1."
                + operation
                + "("
                + ",".join(definition.sql_types)
                + ")"
            )
            owner = await db.scalar(
                text(
                    "SELECT pg_catalog.pg_get_userbyid(proc.proowner) "
                    "FROM pg_catalog.pg_proc AS proc "
                    "WHERE proc.oid=CAST(:signature AS regprocedure)"
                ),
                {"signature": signature},
            )
            assert owner == "assets_code", signature

        for operation in c.LABELING_OPERATIONS:
            signature = (
                "yoao_labeling_v1."
                + operation
                + "("
                + ",".join(c.LABELING_OPERATIONS[operation].sql_types)
                + ")"
            )
            owner = await db.scalar(
                text(
                    "SELECT pg_catalog.pg_get_userbyid(proc.proowner) "
                    "FROM pg_catalog.pg_proc AS proc "
                    "WHERE proc.oid=CAST(:signature AS regprocedure)"
                ),
                {"signature": signature},
            )
            assert owner == "labeling_code", signature

        for name, operation in c.LABELING_OPERATIONS.items():
            signature = (
                "yoao_labeling_v1." + name + "(" + ",".join(operation.sql_types) + ")"
            )
            assert await _function_allowed(db, "assets_code", signature) is (
                name
                in {
                    "project_video_tracker_input",
                    "fail_video_tracker_input_preparation",
                    "video_tracker_input_referenced",
                }
            )


async def test_labeling_table_grants_are_scoped_to_its_native_receipts(grant_engine):
    async with grant_engine.connect() as db:
        for column, privilege, expected in (
            ("id", "UPDATE", True),
            ("status", "SELECT", True),
            ("status", "UPDATE", True),
            ("event_channel", "SELECT", True),
            ("celery_task_id", "SELECT", True),
            ("celery_task_id", "UPDATE", True),
            ("created_by", "UPDATE", False),
        ):
            assert (
                await db.scalar(
                    text(
                        "SELECT pg_catalog.has_column_privilege(:role,:table,:column,:privilege)"
                    ),
                    {
                        "role": "labeling_code",
                        "table": "public.video_tracker_jobs",
                        "column": column,
                        "privilege": privilege,
                    },
                )
                is expected
            ), (column, privilege)
        for role in ("assets_code", "jobs_code", "workspace_code"):
            for privilege in ("SELECT", "UPDATE"):
                assert not await db.scalar(
                    text(
                        "SELECT pg_catalog.has_column_privilege("
                        ":role,'public.video_tracker_jobs','celery_task_id',:privilege)"
                    ),
                    {"role": role, "privilege": privilege},
                ), (role, privilege)
        for table, privileges in (
            ("video_tracker_input_scopes", "SELECT,INSERT,UPDATE"),
            ("annotation_video_tracker_input_sources", "SELECT,INSERT"),
        ):
            assert await db.scalar(
                text("SELECT pg_catalog.has_table_privilege(:role,:table,:privileges)"),
                {
                    "role": "labeling_code",
                    "table": "public." + table,
                    "privileges": privileges,
                },
            ), (table, privileges)
            assert not await db.scalar(
                text(
                    "SELECT pg_catalog.has_any_column_privilege("
                    ":role,:table,'SELECT,INSERT,UPDATE,REFERENCES')"
                ),
                {"role": "assets_code", "table": "public." + table},
            ), table


async def test_collaboration_policy_is_a_workspace_owned_labeling_projection(
    grant_engine,
):
    async with isolated_login(grant_engine, "collab_probe") as (unprivileged_role, _):
        async with grant_engine.connect() as db:
            signature = "yoao_workspace_v1.read_media_video_collaboration_policy(uuid)"
            assert (
                await db.scalar(
                    text(
                        "SELECT pg_catalog.pg_get_userbyid(proc.proowner) "
                        "FROM pg_catalog.pg_proc AS proc "
                        "WHERE proc.oid=CAST(:signature AS regprocedure)"
                    ),
                    {"signature": signature},
                )
                == "workspace_code"
            )
            for role, expected in (
                ("labeling_code", True),
                ("assets_code", False),
                (unprivileged_role, False),
            ):
                assert await _function_allowed(db, role, signature) is expected
            assert not await db.scalar(
                text(
                    "SELECT pg_catalog.has_column_privilege("
                    "'labeling_code','public.projects','video_collaboration','SELECT')"
                )
            )


async def test_jobs_input_retention_fact_has_only_labeling_owner_as_caller(
    grant_engine,
):
    async with isolated_login(grant_engine, "retention_probe") as (probe_role, _):
        async with grant_engine.connect() as db:
            signature = "yoao_jobs_v1.video_tracker_input_retention_facts(uuid,uuid)"
            owner = await db.scalar(
                text(
                    "SELECT pg_catalog.pg_get_userbyid(proc.proowner) "
                    "FROM pg_catalog.pg_proc AS proc "
                    "WHERE proc.oid=CAST(:signature AS regprocedure)"
                ),
                {"signature": signature},
            )
            assert owner == "jobs_code"

            for role, expected in (
                ("jobs_code", True),
                ("labeling_code", True),
                ("assets_code", False),
                (probe_role, False),
            ):
                assert await _function_allowed(db, role, signature) is expected, role

            public_execute = await db.scalar(
                text(
                    "SELECT EXISTS ("
                    "SELECT 1 FROM pg_catalog.pg_proc AS proc, "
                    "LATERAL pg_catalog.aclexplode(COALESCE("
                    "proc.proacl,pg_catalog.acldefault('f',proc.proowner))) AS acl "
                    "WHERE proc.oid=CAST(:signature AS regprocedure) "
                    "AND acl.grantee=0 AND acl.privilege_type='EXECUTE')"
                ),
                {"signature": signature},
            )
            assert public_execute is False

            assets_fact = "yoao_assets_v1.video_execution_input_facts(uuid)"
            assert await _function_allowed(db, "jobs_code", assets_fact)
            assert not await _function_allowed(db, "labeling_code", assets_fact)
