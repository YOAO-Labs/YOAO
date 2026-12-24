"""Least-privilege contract for the native preannotation result executor."""

from __future__ import annotations

from pathlib import Path
import re

import pytest
from sqlalchemy import text

from tests.grant_script import (
    apply_grant_script,
    isolated_login,
    read_psql_grant_script,
)

ROOT = Path(__file__).resolve().parents[3]
GRANTS = ROOT / "infra/docker/pg-labeling-grants.sql"

EXPECTED = {
    "yoao_jobs_v1.claim_batch_result_execution(jsonb)",
    "yoao_jobs_v1.heartbeat_batch_result_execution(jsonb)",
    "yoao_jobs_v1.release_batch_result_execution(jsonb)",
    "yoao_jobs_v1.stage_batch_result_members(jsonb)",
    "yoao_jobs_v1.start_batch_result_execution(jsonb)",
    "yoao_jobs_v1.read_batch_result_execution(jsonb)",
    "yoao_jobs_v1.mark_batch_result_overwrite(jsonb)",
    "yoao_jobs_v1.skip_batch_result_member(jsonb)",
    "yoao_jobs_v1.finish_batch_result_execution(jsonb)",
    "yoao_jobs_v1.start_batch_result_member(jsonb)",
    "yoao_labeling_v1.begin_batch_result(jsonb)",
    "yoao_labeling_v1.put_batch_result_part(jsonb)",
    "yoao_labeling_v1.seal_batch_result(jsonb)",
    "yoao_labeling_v1.read_batch_result(jsonb)",
    "yoao_labeling_v1.read_prediction_retry(jsonb)",
    "yoao_jobs_v1.claim_prediction_retry_deliveries(jsonb)",
    "yoao_jobs_v1.finish_prediction_retry_delivery(jsonb)",
}

FORBIDDEN_WRITERS = (
    "yoao_jobs_v1.lock_batch_result_execution(jsonb)",
    "yoao_labeling_v1.lock_batch_result_write(jsonb)",
    "yoao_labeling_v1.finish_batch_result_write(jsonb)",
    "yoao_labeling_v1.finish_batch_result_failure(jsonb)",
    "yoao_labeling_v1.admit_prediction_retry(jsonb)",
    "yoao_labeling_v1.finish_prediction_retry_write(jsonb)",
    "yoao_labeling_v1.finish_prediction_retry_failure(jsonb)",
)


def test_executor_login_gets_only_seventeen_public_operations():
    script = read_psql_grant_script(GRANTS, capability="preannotation_result_data")
    grant = re.search(
        r"(?is)GRANT EXECUTE ON FUNCTION\s+(.*?)\s+TO\s+:\"result_role\";",
        script,
    )
    assert grant is not None
    functions = set(
        re.findall(
            r"(?:aap|yoao)_(?:jobs|labeling)_v1\.[a-z_]+\([^)]*\)",
            grant.group(1).lower(),
        )
    )
    assert functions == EXPECTED


def test_executor_has_no_raw_table_or_writer_capability():
    script = read_psql_grant_script(GRANTS, capability="preannotation_result_data")
    assert 'REVOKE ALL ON ALL TABLES IN SCHEMA public FROM :"result_role";' in script
    assert 'REVOKE ALL ON ALL SEQUENCES IN SCHEMA public FROM :"result_role";' in script
    assert (
        'REVOKE ALL ON ALL FUNCTIONS IN SCHEMA yoao_jobs_v1, yoao_labeling_v1 FROM :"result_role";'
        in script
    )
    for signature in FORBIDDEN_WRITERS:
        fn_name = signature.split(".", 1)[1].split("(", 1)[0]
        assert not re.search(
            rf"GRANT EXECUTE ON FUNCTION[^;]*(?:aap|yoao)_(?:jobs|labeling)_v1\.{fn_name}\(",
            script,
            re.IGNORECASE | re.DOTALL,
        )


@pytest.mark.asyncio
async def test_provisioned_executor_role_has_exact_functions_and_no_table_access(
    grant_engine,
):
    async with isolated_login(grant_engine, "preann_result") as (role, _password):
        applied = await apply_grant_script(
            grant_engine.url,
            GRANTS,
            {
                "jobs_owner": "jobs_code",
                "labeling_owner": "labeling_code",
                "result_role": role,
            },
            capability="preannotation_result_data",
        )
        assert applied.returncode == 0, applied.stderr

        async with grant_engine.connect() as conn:
            assert not await conn.scalar(
                text(
                    "SELECT has_database_privilege(:role, current_database(), 'TEMP')"
                ),
                {"role": role},
            )
            for signature in EXPECTED:
                assert await conn.scalar(
                    text(
                        "SELECT pg_catalog.has_function_privilege(:role,:signature,'EXECUTE')"
                    ),
                    {"role": role, "signature": signature},
                ), signature

            callable_count = await conn.scalar(
                text(
                    "SELECT count(*) FROM pg_catalog.pg_proc AS proc "
                    "JOIN pg_catalog.pg_namespace AS namespace ON namespace.oid=proc.pronamespace "
                    "WHERE namespace.nspname IN ('yoao_jobs_v1','yoao_labeling_v1') "
                    "AND proc.prokind='f' AND pg_catalog.has_function_privilege(:role,proc.oid,'EXECUTE')"
                ),
                {"role": role},
            )
            assert callable_count == 17

            for signature in FORBIDDEN_WRITERS:
                assert not await conn.scalar(
                    text(
                        "SELECT pg_catalog.has_function_privilege(:role,:signature,'EXECUTE')"
                    ),
                    {"role": role, "signature": signature},
                ), signature

            direct_table_access = await conn.scalar(
                text(
                    "SELECT EXISTS ("
                    "SELECT 1 FROM pg_catalog.pg_class AS relation "
                    "JOIN pg_catalog.pg_namespace AS namespace ON namespace.oid=relation.relnamespace "
                    "WHERE namespace.nspname='public' AND relation.relkind IN ('r','p','v','m','f') "
                    "AND (pg_catalog.has_table_privilege(:role,relation.oid,'SELECT,INSERT,UPDATE,DELETE,TRUNCATE,REFERENCES,TRIGGER') "
                    "OR pg_catalog.has_any_column_privilege(:role,relation.oid,'SELECT,INSERT,UPDATE,REFERENCES'))"
                    ")"
                ),
                {"role": role},
            )
            assert direct_table_access is False
