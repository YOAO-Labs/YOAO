"""Real grant-script checks for both namespace prefixes on the private grant cluster."""

from __future__ import annotations

from contextlib import asynccontextmanager
from pathlib import Path
import re
import subprocess
import uuid

import pytest
from sqlalchemy import text
from sqlalchemy.engine import URL
from sqlalchemy.ext.asyncio import AsyncSession

from app.config import settings
from tests.grant_script import (
    apply_grant_script,
    named_login,
    run_psql,
    verify_grant_instance,
)

ROOT = Path(__file__).resolve().parents[3]
GRANTS = ROOT / "infra/docker"
ROLE_PATTERN = r"n5s_[a-z0-9_]{1,48}"

pytestmark = [pytest.mark.asyncio]


def _suffix() -> str:
    return uuid.uuid4().hex[:12]


def _assert_guard_rejected(result: subprocess.CompletedProcess) -> None:
    """A rejecting installer must fail through its own PL/pgSQL guard."""
    assert result.returncode != 0, result.stderr
    assert "P0001" in result.stderr, result.stderr


def _assert_insufficient_privilege(result: subprocess.CompletedProcess) -> None:
    assert result.returncode != 0, result.stderr
    assert "42501" in result.stderr, result.stderr


@pytest.fixture
def migration_url(grant_database_url) -> URL:
    return grant_database_url


@pytest.fixture
def owner_engine(grant_engine):
    return grant_engine


async def test_grants_refuse_another_runs_local_test_database(grant_database_url):
    with pytest.raises(RuntimeError, match="not owned by this run"):
        await verify_grant_instance(grant_database_url, uuid.uuid4().hex)


async def _psql(
    url: URL,
    *,
    sql: str,
    variables: dict[str, str] | None = None,
    username: str,
    password: str,
):
    return await run_psql(
        url,
        sql=sql,
        variables=variables,
        username=username,
        password=password,
    )


async def _apply(
    migration_url: URL,
    script: str,
    variables: dict[str, str],
    *,
    capability: str | None = None,
):
    return await apply_grant_script(
        migration_url,
        GRANTS / script,
        variables,
        capability=capability,
    )


async def _execute(engine, statements: list[str]) -> None:
    async with engine.begin() as db:
        for statement in statements:
            await db.execute(text(statement))


async def _row(engine, sql: str, **params):
    async with engine.connect() as db:
        return (await db.execute(text(sql), params)).mappings().one()


async def _scalar(engine, sql: str, **params):
    async with engine.connect() as db:
        return await db.scalar(text(sql), params)


@asynccontextmanager
async def _login(engine, prefix: str):
    role = f"n5s_{prefix}_{uuid.uuid4().hex[:10]}"
    password = uuid.uuid4().hex
    assert re.fullmatch(ROLE_PATTERN, role)
    await _execute(
        engine,
        [
            f"CREATE ROLE {role} LOGIN PASSWORD '{password}' "
            "NOSUPERUSER NOCREATEDB NOCREATEROLE NOINHERIT NOREPLICATION NOBYPASSRLS"
        ],
    )
    try:
        yield role, password
    finally:
        async with engine.begin() as db:
            await db.execute(text(f"DROP OWNED BY {role}"))
            await db.execute(text(f"DROP ROLE {role}"))


@asynccontextmanager
async def _schema(engine, name: str):
    await _execute(engine, [f"CREATE SCHEMA {name}"])
    try:
        yield name
    finally:
        await _execute(engine, [f"DROP SCHEMA {name} CASCADE"])


async def test_insights_lan_replay_removes_direct_access_without_owner_transfer(
    owner_engine, migration_url
):
    async with _login(owner_engine, "insights_lane") as (role, password):
        async with _login(owner_engine, "cleanup") as (cleanup, _):
            await _execute(
                owner_engine,
                [
                    f"GRANT SELECT ON public.mv_user_perf_daily TO {role}",
                    f"GRANT SELECT(name) ON public.project_task_views TO {role}",
                    f"GRANT UPDATE(name) ON public.dataset_saved_views TO {role}",
                    f"GRANT CREATE ON SCHEMA yoao_insights_v1 TO {role}",
                ],
            )
            ownership = (
                "SELECT relname, pg_catalog.pg_get_userbyid(relowner) FROM pg_class "
                "WHERE oid IN ('public.mv_user_perf_daily'::regclass,"
                "'public.project_task_views'::regclass,'public.dataset_saved_views'::regclass)"
            )
            async with owner_engine.connect() as db:
                before = dict((await db.execute(text(ownership))).all())
            assert set(before.values()) == {"insights_code"}
            for _ in range(2):
                profile = await _apply(
                    migration_url,
                    "pg-lan-production-grants.sql",
                    {"application_role": role, "asset_cleanup_role": cleanup},
                )
                assert profile.returncode == 0, profile.stderr
            async with owner_engine.connect() as db:
                assert dict((await db.execute(text(ownership))).all()) == before
            for sql in (
                "SELECT day FROM public.mv_user_perf_daily",
                "SELECT name FROM public.project_task_views",
                "DELETE FROM public.project_task_views WHERE false",
                "UPDATE public.dataset_saved_views SET name=name WHERE false",
                "CREATE TABLE yoao_insights_v1.denied(id integer)",
                "SET ROLE insights_code",
                "SELECT yoao_insights_v1.clear_project_task_views(gen_random_uuid())",
                "REFRESH MATERIALIZED VIEW CONCURRENTLY public.mv_user_perf_daily",
                "SELECT yoao_insights_v1.refresh_user_perf_daily()",
            ):
                denied = await _psql(
                    migration_url, sql=sql, username=role, password=password
                )
                _assert_insufficient_privilege(denied)
            allowed = await _psql(
                migration_url,
                sql="SELECT yoao_insights_v1.refresh_user_perf_daily()",
                username=migration_url.username,
                password=migration_url.password,
            )
            assert allowed.returncode == 0, allowed.stderr
            arguments = await _psql(
                migration_url,
                sql="SELECT yoao_insights_v1.refresh_user_perf_daily('public.audit_logs')",
                username=role,
                password=password,
            )
            assert arguments.returncode != 0
            assert "42883" in arguments.stderr


async def test_project_deletion_cascades_only_its_saved_views(
    owner_engine, migration_url
):
    from app.application.project_deletion import delete_project
    from app.db.models.project_task_view import ProjectTaskView
    from tests.factory import create_project, create_user

    async with (
        _login(owner_engine, "project_app") as (role, _),
        _login(owner_engine, "cleanup") as (cleanup, _),
        AsyncSession(owner_engine) as db,
    ):
        profile = await _apply(
            migration_url,
            "pg-lan-production-grants.sql",
            {"application_role": role, "asset_cleanup_role": cleanup},
        )
        assert profile.returncode == 0, profile.stderr
        owner = await create_user(db, "project_admin", f"{role}@test.local", "Owner")
        project = await create_project(db, owner_id=owner.id)
        other = await create_project(db, owner_id=owner.id)
        for project_id in (project.id, other.id):
            db.add(
                ProjectTaskView(project_id=project_id, owner_id=owner.id, name="Mine")
            )
        await db.flush()

        await db.execute(text(f"SET LOCAL ROLE {role}"))
        await delete_project(db, project.id, actor_id=owner.id)
        await db.execute(text("RESET ROLE"))
        remaining = await db.scalars(
            text(
                "SELECT project_id FROM public.project_task_views WHERE owner_id=:owner"
            ),
            {"owner": owner.id},
        )
        assert remaining.all() == [other.id]


async def test_insights_refresh_login_is_scoped_and_replays(
    owner_engine, migration_url, monkeypatch, tmp_path
):
    from app.workers.cleanup import _refresh_mv_async

    async with (
        _login(owner_engine, "insights_app") as (ordinary, ordinary_password),
        _login(owner_engine, "cleanup") as (cleanup, _),
        _login(owner_engine, "insights_refresh") as (refresh, refresh_password),
    ):
        lan = await _apply(
            migration_url,
            "pg-lan-production-grants.sql",
            {"application_role": ordinary, "asset_cleanup_role": cleanup},
        )
        assert lan.returncode == 0, lan.stderr

        await _execute(
            owner_engine,
            [f"GRANT SELECT(name) ON public.project_task_views TO {refresh}"],
        )
        variables = {"refresh_role": refresh}
        denied = await _apply(
            migration_url,
            "pg-platform-grants.sql",
            variables,
            capability="insights_refresh",
        )
        _assert_guard_rejected(denied)
        assert "has direct data privileges" in denied.stderr
        installed_early = await _scalar(
            owner_engine,
            "SELECT has_function_privilege(CAST(:login AS name), "
            "'yoao_insights_v1.refresh_user_perf_daily()', 'EXECUTE')",
            login=refresh,
        )
        assert installed_early is False
        await _execute(
            owner_engine,
            [f"REVOKE SELECT(name) ON public.project_task_views FROM {refresh}"],
        )

        for _ in range(2):
            installed = await _apply(
                migration_url,
                "pg-platform-grants.sql",
                variables,
                capability="insights_refresh",
            )
            assert installed.returncode == 0, installed.stderr
        allowed = await _psql(
            migration_url,
            sql="SELECT yoao_insights_v1.refresh_user_perf_daily()",
            username=refresh,
            password=refresh_password,
        )
        assert allowed.returncode == 0, allowed.stderr

        for sql in (
            "SELECT day FROM public.mv_user_perf_daily",
            "SELECT name FROM public.project_task_views",
            "SELECT nextval('public.display_seq_tasks')",
            "REFRESH MATERIALIZED VIEW CONCURRENTLY public.mv_user_perf_daily",
            "SELECT yoao_insights_v1.list_saved_task_views(gen_random_uuid(),gen_random_uuid(),'shared')",
            "CREATE TABLE yoao_insights_v1.denied(id integer)",
            "CREATE TEMPORARY TABLE denied(id integer)",
            "SET ROLE insights_code",
        ):
            denied = await _psql(
                migration_url, sql=sql, username=refresh, password=refresh_password
            )
            _assert_insufficient_privilege(denied)

        ordinary_url = migration_url.set(
            drivername="postgresql+asyncpg",
            username=ordinary,
            password=ordinary_password,
        ).render_as_string(hide_password=False)
        refresh_url = migration_url.set(
            drivername="postgresql+asyncpg",
            username=refresh,
            password=refresh_password,
        ).render_as_string(hide_password=False)
        secret = tmp_path / "insights-refresh-url"
        secret.touch(mode=0o600)
        monkeypatch.setattr(settings, "database_url", ordinary_url)
        monkeypatch.setattr(settings, "insights_refresh_database_url_file", str(secret))
        secret.write_text(ordinary_url + "\n", encoding="utf-8")
        assert (await _refresh_mv_async())["refreshed"] is False
        secret.write_text(refresh_url + "\n", encoding="utf-8")
        assert (await _refresh_mv_async())["refreshed"] is True


async def test_catalog_classifier_revokes_new_namespace_and_rejects_column_acl(
    owner_engine, migration_url
):
    probe = f"yoao_n5s_{_suffix()}_v1"
    neighbor = f"n5s_neighbor_{_suffix()}"
    async with _login(owner_engine, "catalog") as (role, password):
        async with _schema(owner_engine, probe):
            async with _schema(owner_engine, neighbor):
                await _execute(
                    owner_engine,
                    [
                        f"CREATE TABLE {probe}.probe_rows (id integer, name text)",
                        f"CREATE SEQUENCE {probe}.probe_seq",
                        f"CREATE FUNCTION {probe}.probe_read() RETURNS integer "
                        "LANGUAGE sql AS 'SELECT 1'",
                        f"REVOKE ALL ON FUNCTION {probe}.probe_read() FROM PUBLIC",
                        f"GRANT USAGE, CREATE ON SCHEMA {probe} TO {role}",
                        f"GRANT SELECT, INSERT ON {probe}.probe_rows TO {role}",
                        f"GRANT UPDATE (name) ON {probe}.probe_rows TO {role}",
                        f"GRANT USAGE ON SEQUENCE {probe}.probe_seq TO {role}",
                        f"GRANT EXECUTE ON FUNCTION {probe}.probe_read() TO {role}",
                        f"CREATE TABLE {neighbor}.probe_rows (id integer, name text)",
                        f"GRANT USAGE ON SCHEMA {neighbor} TO {role}",
                    ],
                )
                variables = {
                    "assets_owner": "assets_code",
                    "asset_catalog_role": role,
                }
                before = await _catalog_state(owner_engine, role, probe, neighbor)
                assert dict(before) == {
                    "usage": True,
                    "create": True,
                    "table_access": True,
                    "column_update": True,
                    "sequence_access": True,
                    "function_access": True,
                    "neighbor_usage": True,
                    "neighbor_table_access": False,
                    "neighbor_column_access": False,
                    "approved_usage": False,
                    "approved_function": False,
                }
                baseline = await _apply(
                    migration_url,
                    "pg-assets-grants.sql",
                    variables,
                    capability="catalog",
                )
                assert baseline.returncode == 0, baseline.stderr
                revoked = await _catalog_state(owner_engine, role, probe, neighbor)
                assert dict(revoked) == {
                    "usage": False,
                    "create": False,
                    "table_access": False,
                    "column_update": False,
                    "sequence_access": False,
                    "function_access": False,
                    "neighbor_usage": True,
                    "neighbor_table_access": False,
                    "neighbor_column_access": False,
                    "approved_usage": True,
                    "approved_function": True,
                }
                await _execute(
                    owner_engine,
                    [f"GRANT UPDATE (name) ON {neighbor}.probe_rows TO {role}"],
                )
                injected = await _catalog_state(owner_engine, role, probe, neighbor)
                assert injected["neighbor_column_access"] is True
                assert injected["neighbor_table_access"] is False
                rejected = await _apply(
                    migration_url,
                    "pg-assets-grants.sql",
                    variables,
                    capability="catalog",
                )
                _assert_guard_rejected(rejected)
                rolled_back = await _catalog_state(owner_engine, role, probe, neighbor)
                assert dict(rolled_back) == {
                    **dict(revoked),
                    "neighbor_column_access": True,
                }
                await _execute(
                    owner_engine,
                    [f"REVOKE UPDATE (name) ON {neighbor}.probe_rows FROM {role}"],
                )
                recovered = await _apply(
                    migration_url,
                    "pg-assets-grants.sql",
                    variables,
                    capability="catalog",
                )
                assert recovered.returncode == 0, recovered.stderr
                final = await _catalog_state(owner_engine, role, probe, neighbor)
                assert dict(final) == dict(revoked)
                connected = await _psql(
                    migration_url,
                    sql="SELECT 1;",
                    username=role,
                    password=password,
                )
                assert connected.returncode == 0, connected.stderr
                assert connected.stdout.strip() == "1"
                denied = await _psql(
                    migration_url,
                    sql=f"SELECT count(*) FROM {probe}.probe_rows;",
                    username=role,
                    password=password,
                )
                _assert_insufficient_privilege(denied)
                denied_neighbor = await _psql(
                    migration_url,
                    sql=f"SELECT count(*) FROM {neighbor}.probe_rows;",
                    username=role,
                    password=password,
                )
                _assert_insufficient_privilege(denied_neighbor)


async def _catalog_state(engine, role: str, probe: str, neighbor: str):
    return await _row(
        engine,
        """
        SELECT
            pg_catalog.has_schema_privilege(:role, :probe, 'USAGE') AS usage,
            pg_catalog.has_schema_privilege(:role, :probe, 'CREATE') AS create,
            pg_catalog.has_table_privilege(
                :role, :rows, 'SELECT,INSERT') AS table_access,
            pg_catalog.has_any_column_privilege(
                :role, :rows, 'UPDATE') AS column_update,
            pg_catalog.has_sequence_privilege(
                :role, :sequence, 'USAGE') AS sequence_access,
            pg_catalog.has_function_privilege(
                :role, :function, 'EXECUTE') AS function_access,
            pg_catalog.has_schema_privilege(
                :role, :neighbor, 'USAGE') AS neighbor_usage,
            pg_catalog.has_table_privilege(
                :role, :neighbor_rows,
                'SELECT,INSERT,UPDATE,DELETE,TRUNCATE,REFERENCES,TRIGGER'
            ) AS neighbor_table_access,
            pg_catalog.has_any_column_privilege(
                :role, :neighbor_rows,
                'SELECT,INSERT,UPDATE,REFERENCES'
            ) AS neighbor_column_access,
            pg_catalog.has_schema_privilege(
                :role, 'yoao_assets_v1', 'USAGE') AS approved_usage,
            pg_catalog.has_function_privilege(
                :role,
                'yoao_assets_v1.list_catalog_datasets'
                '(uuid,text,text,boolean,integer,bigint)',
                'EXECUTE') AS approved_function
        """,
        role=role,
        probe=probe,
        rows=f"{probe}.probe_rows",
        sequence=f"{probe}.probe_seq",
        function=f"{probe}.probe_read()",
        neighbor=neighbor,
        neighbor_rows=f"{neighbor}.probe_rows",
    )


async def test_audit_read_rejects_new_namespace_schema_usage(
    owner_engine, migration_url
):
    probe = f"yoao_n5s_audit_{_suffix()}_v1"
    async with (
        _login(owner_engine, "audit") as (role, _password),
        _login(owner_engine, "audit_api") as (api_role, _api_password),
    ):
        variables = {
            "audit_owner": "audit_code",
            "api_role": api_role,
            "read_client": role,
        }
        baseline = await _apply(
            migration_url, "pg-audit-grants.sql", variables, capability="read"
        )
        assert baseline.returncode == 0, baseline.stderr
        async with _schema(owner_engine, probe):
            await _execute(
                owner_engine,
                [
                    f"GRANT USAGE ON SCHEMA {probe} TO {role}",
                    f"REVOKE SELECT ON yoao_audit_v1.audit_events FROM {role}",
                ],
            )
            before = await _audit_state(owner_engine, role, probe)
            assert dict(before) == {
                "probe_usage": True,
                "audit_usage": True,
                "audit_read": False,
            }
            rejected = await _apply(
                migration_url, "pg-audit-grants.sql", variables, capability="read"
            )
            _assert_guard_rejected(rejected)
            after = await _audit_state(owner_engine, role, probe)
            assert dict(after) == dict(before)
        recovered = await _apply(
            migration_url, "pg-audit-grants.sql", variables, capability="read"
        )
        assert recovered.returncode == 0, recovered.stderr
        final = await _row(
            owner_engine,
            """
            SELECT
                pg_catalog.to_regnamespace(:probe) IS NULL AS probe_absent,
                pg_catalog.has_schema_privilege(
                    :role, 'yoao_audit_v1', 'USAGE') AS audit_usage,
                pg_catalog.has_table_privilege(
                    :role, 'yoao_audit_v1.audit_events', 'SELECT') AS audit_read
            """,
            role=role,
            probe=probe,
        )
        assert dict(final) == {
            "probe_absent": True,
            "audit_usage": True,
            "audit_read": True,
        }


async def _audit_state(engine, role: str, probe: str):
    return await _row(
        engine,
        """
        SELECT
            pg_catalog.has_schema_privilege(
                :role, :probe, 'USAGE') AS probe_usage,
            pg_catalog.has_schema_privilege(
                :role, 'yoao_audit_v1', 'USAGE') AS audit_usage,
            pg_catalog.has_table_privilege(
                :role, 'yoao_audit_v1.audit_events', 'SELECT') AS audit_read
        """,
        role=role,
        probe=probe,
    )


async def test_identity_briefs_inventory_sees_public_invoker_new_namespace(
    owner_engine, migration_url
):
    probe = f"yoao_n5s_{_suffix()}_v1"
    function = f"{probe}.probe_policy()"
    async with named_login(owner_engine, "yoao_identity_briefs_client") as (
        role,
        _password,
    ):
        variables = {
            "identity_owner": "identity_code",
            "workspace_owner": "workspace_code",
            "identity_briefs_role": role,
        }
        baseline = await _apply(
            migration_url, "pg-identity-grants.sql", variables, capability="briefs"
        )
        assert baseline.returncode == 0, baseline.stderr
        async with _schema(owner_engine, probe):
            await _execute(
                owner_engine,
                [
                    f"CREATE FUNCTION {function} RETURNS jsonb "
                    "LANGUAGE sql AS 'SELECT ''{}''::jsonb'",
                    f"GRANT EXECUTE ON FUNCTION {function} TO {role}",
                    f"GRANT EXECUTE ON FUNCTION {function} TO PUBLIC",
                ],
            )
            shape = await _function_shape(owner_engine, role, function)
            assert dict(shape) == {
                "invoker": True,
                "executable": True,
                "public_execute": True,
            }
            rejected = await _apply(
                migration_url, "pg-identity-grants.sql", variables, capability="briefs"
            )
            _assert_guard_rejected(rejected)
            assert await _explicit_execute_grants(owner_engine, role, function) == 1
            approved = await _row(
                owner_engine,
                """
                SELECT
                    pg_catalog.has_function_privilege(
                        :role,
                        'yoao_identity_briefs_v1.briefs_policy()',
                        'EXECUTE') AS policy,
                    pg_catalog.has_function_privilege(
                        :role,
                        'yoao_identity_briefs_v1.execute_briefs_command(jsonb)',
                        'EXECUTE') AS command
                """,
                role=role,
            )
            assert dict(approved) == {"policy": True, "command": True}
        recovered = await _apply(
            migration_url, "pg-identity-grants.sql", variables, capability="briefs"
        )
        assert recovered.returncode == 0, recovered.stderr


async def _function_shape(engine, role: str, function: str):
    return await _row(
        engine,
        """
        SELECT
            NOT function.prosecdef AS invoker,
            pg_catalog.has_function_privilege(
                :role, function.oid, 'EXECUTE') AS executable,
            EXISTS (
                SELECT 1 FROM pg_catalog.aclexplode(function.proacl) AS acl
                WHERE acl.grantee = 0 AND acl.privilege_type = 'EXECUTE'
            ) AS public_execute
        FROM pg_catalog.pg_proc AS function
        WHERE function.oid = pg_catalog.to_regprocedure(:function)
        """,
        role=role,
        function=function,
    )


async def _explicit_execute_grants(engine, role: str, function: str):
    return await _scalar(
        engine,
        """
        SELECT count(*)
        FROM pg_catalog.pg_proc AS function
        CROSS JOIN LATERAL pg_catalog.aclexplode(
            function.proacl) AS acl
        WHERE function.oid = pg_catalog.to_regprocedure(:function)
          AND acl.grantee = (
              SELECT oid FROM pg_catalog.pg_roles WHERE rolname = :role)
          AND acl.privilege_type = 'EXECUTE'
        """,
        role=role,
        function=function,
    )


async def test_identity_consumer_scopes_new_namespace_revocation(
    owner_engine, migration_url
):
    identity_probe = f"yoao_identity_n5s_{_suffix()}_v1"
    workspace_probe = f"yoao_workspace_n5s_{_suffix()}_v1"
    function = f"{identity_probe}.probe_read()"
    async with _login(owner_engine, "consumer") as (role, password):
        async with _schema(owner_engine, identity_probe):
            async with _schema(owner_engine, workspace_probe):
                await _execute(
                    owner_engine,
                    [
                        f"CREATE TABLE {identity_probe}.probe_rows "
                        "(id integer, name text)",
                        f"CREATE FUNCTION {function} RETURNS integer "
                        "LANGUAGE sql AS 'SELECT 1'",
                        f"REVOKE ALL ON FUNCTION {function} FROM PUBLIC",
                        f"GRANT USAGE ON SCHEMA {identity_probe} TO {role}",
                        f"GRANT SELECT ON {identity_probe}.probe_rows TO {role}",
                        f"GRANT SELECT (id) ON {identity_probe}.probe_rows TO {role}",
                        f"GRANT EXECUTE ON FUNCTION {function} TO {role}",
                        f"CREATE TABLE {workspace_probe}.probe_rows (id integer)",
                        f"GRANT USAGE ON SCHEMA {workspace_probe} TO {role}",
                        f"GRANT SELECT ON {workspace_probe}.probe_rows TO {role}",
                        f'GRANT CONNECT ON DATABASE "{migration_url.database}" '
                        f"TO {role}",
                    ],
                )
                result = await _apply(
                    migration_url,
                    "pg-identity-consumer-grants.sql",
                    {"identity_owner": "identity_code", "consumer_role": role},
                )
                assert result.returncode == 0, result.stderr
                identity_state = await _row(
                    owner_engine,
                    """
                    SELECT
                        pg_catalog.has_schema_privilege(
                            :role, :probe, 'USAGE') AS usage,
                        pg_catalog.has_table_privilege(
                            :role, :rows, 'SELECT') AS table_read,
                        pg_catalog.has_any_column_privilege(
                            :role, :rows, 'SELECT') AS column_read,
                        pg_catalog.has_function_privilege(
                            :role, :function, 'EXECUTE') AS function_access
                    """,
                    role=role,
                    probe=identity_probe,
                    rows=f"{identity_probe}.probe_rows",
                    function=function,
                )
                assert dict(identity_state) == {
                    "usage": False,
                    "table_read": False,
                    "column_read": False,
                    "function_access": False,
                }
                workspace_state = await _row(
                    owner_engine,
                    """
                    SELECT
                        pg_catalog.has_schema_privilege(
                            :role, :probe, 'USAGE') AS usage,
                        pg_catalog.has_table_privilege(
                            :role, :rows, 'SELECT') AS table_read
                    """,
                    role=role,
                    probe=workspace_probe,
                    rows=f"{workspace_probe}.probe_rows",
                )
                assert dict(workspace_state) == {
                    "usage": True,
                    "table_read": True,
                }
                approved = await _row(
                    owner_engine,
                    """
                    SELECT
                        pg_catalog.has_function_privilege(
                            :role,
                            'yoao_identity_v1.read_actor_facts(uuid)',
                            'EXECUTE') AS read_actor,
                        (
                            SELECT count(*)
                            FROM pg_catalog.pg_proc AS function
                            JOIN pg_catalog.pg_namespace AS namespace
                              ON namespace.oid = function.pronamespace
                            WHERE namespace.nspname ~
                                  '^(aap|yoao)_identity(_[a-z0-9]+)*_v[0-9]+$'
                              AND function.prokind IN ('f', 'p')
                              AND pg_catalog.has_function_privilege(
                                  :role, function.oid, 'EXECUTE')
                        ) AS identity_functions
                    """,
                    role=role,
                )
                assert dict(approved) == {
                    "read_actor": True,
                    "identity_functions": 8,
                }
                retained = await _psql(
                    migration_url,
                    sql=f"SELECT count(*) FROM {workspace_probe}.probe_rows;",
                    username=role,
                    password=password,
                )
                assert retained.returncode == 0, retained.stderr
                assert retained.stdout.strip() == "0"
                direct = await _psql(
                    migration_url,
                    sql=f"SELECT count(*) FROM {identity_probe}.probe_rows;",
                    username=role,
                    password=password,
                )
                _assert_insufficient_privilege(direct)


async def test_identity_deactivation_classifies_new_namespace_as_module(
    owner_engine, migration_url
):
    probe = f"yoao_n5s_{_suffix()}_v1"
    function = f"{probe}.probe_policy()"
    async with (
        named_login(owner_engine, "yoao_identity_deactivation_client") as (role, _),
        named_login(owner_engine, "yoao_identity_deactivation_operator") as (
            operator_role,
            _,
        ),
        named_login(owner_engine, "yoao_notification_publish_client") as (
            publish_role,
            _,
        ),
    ):
        variables = {
            "identity_owner": "identity_code",
            "audit_owner": "audit_code",
            "notifications_owner": "notifications_code",
            "identity_deactivation_role": role,
            "identity_deactivation_operator_role": operator_role,
            "notification_publish_role": publish_role,
        }
        baseline = await _apply(
            migration_url,
            "pg-identity-grants.sql",
            variables,
            capability="deactivation",
        )
        assert baseline.returncode == 0, baseline.stderr
        async with _schema(owner_engine, probe):
            await _execute(
                owner_engine,
                [
                    f"CREATE FUNCTION {function} RETURNS jsonb "
                    "LANGUAGE sql AS 'SELECT ''{}''::jsonb'",
                    f"GRANT EXECUTE ON FUNCTION {function} TO {role}",
                    f"GRANT EXECUTE ON FUNCTION {function} TO PUBLIC",
                ],
            )
            shape = await _function_shape(owner_engine, role, function)
            assert dict(shape) == {
                "invoker": True,
                "executable": True,
                "public_execute": True,
            }
            rejected = await _apply(
                migration_url,
                "pg-identity-grants.sql",
                variables,
                capability="deactivation",
            )
            _assert_guard_rejected(rejected)
            assert await _explicit_execute_grants(owner_engine, role, function) == 1
            approved = await _row(
                owner_engine,
                """
                SELECT
                    pg_catalog.has_function_privilege(
                        :role,
                        'yoao_identity_deactivation_v1.deactivation_policy()',
                        'EXECUTE') AS policy,
                    pg_catalog.has_function_privilege(
                        :role,
                        'yoao_identity_deactivation_v1'
                        '.execute_deactivation_command(jsonb)',
                        'EXECUTE') AS command
                """,
                role=role,
            )
            assert dict(approved) == {"policy": True, "command": True}
        recovered = await _apply(
            migration_url,
            "pg-identity-grants.sql",
            variables,
            capability="deactivation",
        )
        assert recovered.returncode == 0, recovered.stderr


async def test_workspace_pipeline_rejects_new_namespace_private_access(
    owner_engine, migration_url
):
    lan_probe = f"yoao_workspace_n5s_lan_{_suffix()}_v1"
    profile_probe = f"yoao_workspace_n5s_profile_{_suffix()}_v1"
    other_probe = f"yoao_n5s_other_{_suffix()}_v1"
    function = f"{profile_probe}.probe_read()"
    async with _login(owner_engine, "runtime") as (role, password):
        async with _login(owner_engine, "cleanup") as (cleanup, _cleanup):
            async with _schema(owner_engine, lan_probe):
                await _execute(
                    owner_engine,
                    [
                        f"CREATE TABLE {lan_probe}.probe_rows (id integer, name text)",
                        f"CREATE SEQUENCE {lan_probe}.probe_seq",
                        f"GRANT USAGE, CREATE ON SCHEMA {lan_probe} TO {role}",
                        f"GRANT SELECT, INSERT, UPDATE "
                        f"ON {lan_probe}.probe_rows TO {role}",
                        f"GRANT SELECT (name) ON {lan_probe}.probe_rows TO {role}",
                        f"GRANT USAGE ON SEQUENCE {lan_probe}.probe_seq TO {role}",
                    ],
                )
                lan_before = await _lan_workspace_state(owner_engine, role, lan_probe)
                assert dict(lan_before) == {
                    "create": True,
                    "table_access": True,
                    "column_read": True,
                    "sequence_access": True,
                }
                lan = await _apply(
                    migration_url,
                    "pg-lan-production-grants.sql",
                    {"application_role": role, "asset_cleanup_role": cleanup},
                )
                assert lan.returncode == 0, lan.stderr
                lan_after = await _lan_workspace_state(owner_engine, role, lan_probe)
                assert dict(lan_after) == {
                    "create": False,
                    "table_access": False,
                    "column_read": False,
                    "sequence_access": False,
                }
                consumer = await _apply(
                    migration_url,
                    "pg-identity-consumer-grants.sql",
                    {"identity_owner": "identity_code", "consumer_role": role},
                )
                assert consumer.returncode == 0, consumer.stderr
                async with _schema(owner_engine, profile_probe):
                    async with _schema(owner_engine, other_probe):
                        await _execute(
                            owner_engine,
                            [
                                f"CREATE TABLE {profile_probe}.probe_rows "
                                "(id integer, name text)",
                                f"CREATE SEQUENCE {profile_probe}.probe_seq",
                                f"CREATE FUNCTION {function} RETURNS integer "
                                "LANGUAGE sql AS 'SELECT 1'",
                                f"REVOKE ALL ON FUNCTION {function} FROM PUBLIC",
                                f"GRANT USAGE, CREATE ON SCHEMA "
                                f"{profile_probe} TO {role}",
                                f"GRANT SELECT, INSERT, UPDATE "
                                f"ON {profile_probe}.probe_rows TO {role}",
                                f"GRANT SELECT (name) "
                                f"ON {profile_probe}.probe_rows TO {role}",
                                f"GRANT USAGE ON SEQUENCE "
                                f"{profile_probe}.probe_seq TO {role}",
                                f"GRANT EXECUTE ON FUNCTION {function} TO {role}",
                                f"CREATE TABLE {other_probe}.probe_rows (id integer)",
                                f"GRANT USAGE ON SCHEMA {other_probe} TO {role}",
                                f"GRANT SELECT ON {other_probe}.probe_rows TO {role}",
                                f"GRANT SELECT(id), UPDATE(name) "
                                f"ON public.projects TO {role}",
                                f"GRANT SELECT ON yoao_workspace_v1"
                                ".project_catalog_configs "
                                f"TO {role}",
                                f"GRANT EXECUTE ON FUNCTION "
                                "yoao_workspace_v1._project_delete_failure(text) "
                                f"TO {role}",
                                f"GRANT CREATE ON SCHEMA yoao_workspace_v1 TO {role}",
                            ],
                        )
                        before = await _workspace_state(
                            owner_engine, role, profile_probe
                        )
                        assert dict(before) == {
                            "usage": True,
                            "create": True,
                            "table_access": True,
                            "column_read": True,
                            "sequence_access": True,
                            "function_access": True,
                        }
                        result = await _apply(
                            migration_url,
                            "pg-workspace-grants.sql",
                            {
                                "workspace_owner": "workspace_code",
                                "consumer_role": role,
                            },
                            capability="consumer",
                        )
                        assert result.returncode == 0, result.stderr
                        after = await _workspace_state(
                            owner_engine, role, profile_probe
                        )
                        assert dict(after) == {
                            "usage": False,
                            "create": False,
                            "table_access": False,
                            "column_read": False,
                            "sequence_access": False,
                            "function_access": False,
                        }
                        other = await _row(
                            owner_engine,
                            """
                            SELECT
                                pg_catalog.has_schema_privilege(
                                    :role, :probe, 'USAGE') AS usage,
                                pg_catalog.has_table_privilege(
                                    :role, :rows, 'SELECT') AS table_read
                            """,
                            role=role,
                            probe=other_probe,
                            rows=f"{other_probe}.probe_rows",
                        )
                        assert dict(other) == {
                            "usage": True,
                            "table_read": True,
                        }
                        profile = await _row(
                            owner_engine,
                            """
                            SELECT
                                pg_catalog.has_schema_privilege(
                                    :role, 'yoao_workspace_v1',
                                    'CREATE') AS create,
                                pg_catalog.has_table_privilege(
                                    :role, 'yoao_workspace_v1.project_facts',
                                    'SELECT') AS facts_read,
                                pg_catalog.has_table_privilege(
                                    :role, 'public.projects',
                                    'SELECT') AS projects,
                                pg_catalog.has_any_column_privilege(
                                    :role, 'public.projects',
                                    'SELECT') AS projects_column
                            """,
                            role=role,
                        )
                        assert dict(profile) == {
                            "create": False,
                            "facts_read": True,
                            "projects": False,
                            "projects_column": False,
                        }
                        denied = await _psql(
                            migration_url,
                            sql=(f"SELECT count(*) FROM {profile_probe}.probe_rows;"),
                            username=role,
                            password=password,
                        )
                        _assert_insufficient_privilege(denied)
                        retained = await _psql(
                            migration_url,
                            sql=(f"SELECT count(*) FROM {other_probe}.probe_rows;"),
                            username=role,
                            password=password,
                        )
                        assert retained.returncode == 0, retained.stderr
                        assert retained.stdout.strip() == "0"


async def _lan_workspace_state(engine, role: str, probe: str):
    return await _row(
        engine,
        """
        SELECT
            pg_catalog.has_schema_privilege(:role, :probe, 'CREATE') AS create,
            pg_catalog.has_table_privilege(
                :role, :rows,
                'SELECT,INSERT,UPDATE,DELETE,TRUNCATE,REFERENCES,TRIGGER'
            ) AS table_access,
            pg_catalog.has_any_column_privilege(
                :role, :rows, 'SELECT') AS column_read,
            pg_catalog.has_sequence_privilege(
                :role, :sequence, 'USAGE,SELECT,UPDATE') AS sequence_access
        """,
        role=role,
        probe=probe,
        rows=f"{probe}.probe_rows",
        sequence=f"{probe}.probe_seq",
    )


async def _workspace_state(engine, role: str, probe: str):
    return await _row(
        engine,
        """
        SELECT
            pg_catalog.has_schema_privilege(:role, :probe, 'USAGE') AS usage,
            pg_catalog.has_schema_privilege(:role, :probe, 'CREATE') AS create,
            pg_catalog.has_table_privilege(
                :role, :rows,
                'SELECT,INSERT,UPDATE,DELETE,TRUNCATE,REFERENCES,TRIGGER'
            ) AS table_access,
            pg_catalog.has_any_column_privilege(
                :role, :rows, 'SELECT') AS column_read,
            pg_catalog.has_sequence_privilege(
                :role, :sequence, 'USAGE,SELECT,UPDATE') AS sequence_access,
            pg_catalog.has_function_privilege(
                :role, :function, 'EXECUTE') AS function_access
        """,
        role=role,
        probe=probe,
        rows=f"{probe}.probe_rows",
        sequence=f"{probe}.probe_seq",
        function=f"{probe}.probe_read()",
    )


async def test_plugin_icon_grants_and_module_owner_boundaries(
    owner_engine, migration_url
):
    import hashlib
    import json

    async with (
        _login(owner_engine, "icon_app") as (role, password),
        _login(owner_engine, "icon_cleanup") as (cleanup, _),
    ):
        profile = await _apply(
            migration_url,
            "pg-lan-production-grants.sql",
            {"application_role": role, "asset_cleanup_role": cleanup},
        )
        assert profile.returncode == 0, profile.stderr

        table_owner = await _scalar(
            owner_engine,
            """
            SELECT pg_catalog.pg_get_userbyid(c.relowner)
            FROM pg_catalog.pg_class AS c
            JOIN pg_catalog.pg_namespace AS n ON n.oid = c.relnamespace
            WHERE n.nspname = 'yoao_settings_v1' AND c.relname = 'plugin_icons'
            """,
        )
        assert table_owner == "settings_code"

        for foreign_table in (
            "public.ml_backend_registry",
            "public.identity_account_preferences",
            "yoao_labeling_v1.format_adapter_plugins",
            "yoao_learning_v1.trainer_plugins",
        ):
            assert not await _scalar(
                owner_engine,
                """
                SELECT pg_catalog.has_table_privilege(
                    'settings_code', :rel,
                    'SELECT,INSERT,UPDATE,DELETE,TRUNCATE,REFERENCES,TRIGGER'
                ) OR pg_catalog.has_any_column_privilege(
                    'settings_code', :rel, 'SELECT'
                )
                """,
                rel=foreign_table,
            ), foreign_table

        for denied_sql in (
            "SELECT * FROM yoao_settings_v1.plugin_icons",
            "SELECT yoao_inference_topology_v1.plugin_icon_referenced('/api/v1/plugins/icons/x.png')",
            "SELECT yoao_labeling_v1.plugin_icon_referenced('/api/v1/plugins/icons/x.png')",
            "SELECT yoao_learning_v1.plugin_icon_referenced('/api/v1/plugins/icons/x.png')",
            "SELECT yoao_identity_v1.plugin_icon_referenced('/api/v1/plugins/icons/x.png')",
        ):
            denied = await _psql(
                migration_url, sql=denied_sql, username=role, password=password
            )
            _assert_insufficient_privilege(denied)

        def _icon(tag: bytes) -> tuple[str, str, str]:
            sha = hashlib.sha256(tag).hexdigest()
            return sha, tag.hex(), f"/api/v1/plugins/icons/{sha}.png"

        orphan_sha, orphan_hex, orphan_url = _icon(b"icon-orphan")
        cat_sha, cat_hex, cat_url = _icon(b"icon-catalog")
        reg_sha, reg_hex, reg_url = _icon(b"icon-registry")
        fmt_sha, fmt_hex, fmt_url = _icon(b"icon-format")
        trn_sha, trn_hex, trn_url = _icon(b"icon-trainer")
        cand_sha, cand_hex, cand_url = _icon(b"icon-trainer-cand")
        pref_sha, pref_hex, pref_url = _icon(b"icon-pref")

        for sha, payload_hex, url in (
            (orphan_sha, orphan_hex, orphan_url),
            (cat_sha, cat_hex, cat_url),
            (reg_sha, reg_hex, reg_url),
            (fmt_sha, fmt_hex, fmt_url),
            (trn_sha, trn_hex, trn_url),
            (cand_sha, cand_hex, cand_url),
            (pref_sha, pref_hex, pref_url),
        ):
            put = await _psql(
                migration_url,
                sql=(
                    f"SELECT yoao_settings_v1.put_plugin_icon("
                    f"'{sha}', 'png', 'image/png', decode('{payload_hex}', 'hex'));"
                ),
                username=role,
                password=password,
            )
            assert put.returncode == 0, put.stderr
            assert json.loads(put.stdout.strip())["icon_url"] == url

        exists = await _psql(
            migration_url,
            sql=f"SELECT yoao_settings_v1.plugin_icon_exists('{orphan_url}');",
            username=role,
            password=password,
        )
        assert exists.returncode == 0 and exists.stdout.strip() == "t"

        fetched = await _psql(
            migration_url,
            sql=(
                f"SELECT sha256, ext, media_type, byte_size "
                f"FROM yoao_settings_v1.get_plugin_icon('{orphan_sha}', 'png');"
            ),
            username=role,
            password=password,
        )
        assert fetched.returncode == 0
        assert (
            fetched.stdout.strip()
            == f"{orphan_sha}|png|image/png|{len(b'icon-orphan')}"
        )

        suffix = _suffix()
        reg_id = str(uuid.uuid4())
        user_id = str(uuid.uuid4())
        cat_id = f"grant.cat.{suffix}"
        fmt_id = f"grant_fmt_{suffix}"
        trn_id = f"grant.trn.{suffix}"
        cand_id = f"grant.cand.{suffix}"
        try:
            async with owner_engine.begin() as db:
                await db.execute(
                    text(
                        "INSERT INTO yoao_settings_v1.custom_plugin_catalog_entries ("
                        "catalog_id, extension_point, source_type, display_name, version, "
                        "publisher, license, icon_url, content_hash, has_valid_manifest, "
                        "install_eligible, revision"
                        ") VALUES ("
                        ":cid, 'inference', 'manual', 'Cat', '1.0.0', 'Acme', 'MIT', "
                        ":url, :h, true, true, 1)"
                    ),
                    {"cid": cat_id, "url": cat_url, "h": "a" * 64},
                )
                await db.execute(
                    text(
                        "INSERT INTO public.ml_backend_registry (id, name, url, extra_params) "
                        "VALUES (CAST(:rid AS uuid), :name, :rurl, CAST(:ep AS jsonb))"
                    ),
                    {
                        "rid": reg_id,
                        "name": f"grant_reg_{suffix}",
                        "rurl": f"http://127.0.0.1:19{suffix[:3]}",
                        "ep": json.dumps({"plugin": {"icon_url": reg_url}}),
                    },
                )
                await db.execute(
                    text(
                        "INSERT INTO yoao_labeling_v1.format_adapter_plugins ("
                        "format_id, display_name, status, protocol_version, adapter_version, "
                        "media_types, capabilities, manifest, artifact_sha256, artifact_path, "
                        "entrypoint, icon_url"
                        ") VALUES ("
                        ":fid, 'Fmt', 'active', 'yoao-format-adapter/stdio-v1', '1.0.0', "
                        "'[\"image\"]'::jsonb, '[\"export\"]'::jsonb, '{}'::jsonb, "
                        ":asha, 'pkg', '[\"python\"]'::jsonb, :url)"
                    ),
                    {"fid": fmt_id, "asha": "sha256:" + "b" * 64, "url": fmt_url},
                )
                for pid, fw, icon_col, cand_col in (
                    (trn_id, f"fw_{suffix}_a", trn_url, None),
                    (
                        cand_id,
                        f"fw_{suffix}_b",
                        None,
                        json.dumps({"registration": {"icon_url": cand_url}}),
                    ),
                ):
                    await db.execute(
                        text(
                            "INSERT INTO yoao_learning_v1.trainer_plugins ("
                            "plugin_id, version, framework_id, display_name, execution_mode, "
                            "protocol_version, entrypoint, capabilities, manifest, "
                            "capabilities_snapshot, capabilities_digest, icon_url, candidate_payload"
                            ") VALUES ("
                            ":pid, '1.0.0', :fw, 'Trn', 'local_process', 'yoao-trainer/v1', "
                            "'[\"python\"]'::jsonb, '[\"detect\"]'::jsonb, '{}'::jsonb, '{}'::jsonb, "
                            ":dig, :url, CAST(:cand AS jsonb))"
                        ),
                        {
                            "pid": pid,
                            "fw": fw,
                            "dig": "c" * 64,
                            "url": icon_col,
                            "cand": cand_col,
                        },
                    )
                await db.execute(
                    text(
                        "INSERT INTO public.users (id, name, email, password_hash, role, is_active) "
                        "VALUES (CAST(:uid AS uuid), :uname, :email, 'x', 'employee', true)"
                    ),
                    {
                        "uid": user_id,
                        "uname": f"icon_{suffix}",
                        "email": f"icon_{suffix}@example.test",
                    },
                )
                await db.execute(
                    text(
                        "INSERT INTO public.identity_account_preferences (user_id, preferences) "
                        "VALUES (CAST(:uid AS uuid), CAST(:prefs AS jsonb)) "
                        "ON CONFLICT (user_id) DO UPDATE SET preferences = EXCLUDED.preferences"
                    ),
                    {
                        "uid": user_id,
                        "prefs": json.dumps(
                            {"ui": {"custom_url_plugins": [{"icon_url": pref_url}]}}
                        ),
                    },
                )

            for protected_sha in (
                cat_sha,
                reg_sha,
                fmt_sha,
                trn_sha,
                cand_sha,
                pref_sha,
            ):
                res = await _psql(
                    migration_url,
                    sql=f"SELECT yoao_settings_v1.delete_unreferenced_plugin_icon('{protected_sha}');",
                    username=role,
                    password=password,
                )
                assert res.returncode == 0, res.stderr
                assert res.stdout.strip() == "f", protected_sha

            pinned = await _psql(
                migration_url,
                sql=(
                    f"SELECT yoao_settings_v1.delete_unreferenced_plugin_icon("
                    f"'{orphan_sha}', ARRAY['{orphan_url}']);"
                ),
                username=role,
                password=password,
            )
            assert pinned.returncode == 0 and pinned.stdout.strip() == "f"

            deleted = await _psql(
                migration_url,
                sql=f"SELECT yoao_settings_v1.delete_unreferenced_plugin_icon('{orphan_sha}');",
                username=role,
                password=password,
            )
            assert deleted.returncode == 0 and deleted.stdout.strip() == "t"

            gone = await _psql(
                migration_url,
                sql=f"SELECT yoao_settings_v1.plugin_icon_exists('{orphan_url}');",
                username=role,
                password=password,
            )
            assert gone.returncode == 0 and gone.stdout.strip() == "f"
        finally:
            async with owner_engine.begin() as db:
                await db.execute(
                    text(
                        "DELETE FROM yoao_settings_v1.custom_plugin_catalog_entries WHERE catalog_id = :cid"
                    ),
                    {"cid": cat_id},
                )
                await db.execute(
                    text(
                        "DELETE FROM public.ml_backend_registry WHERE id = CAST(:rid AS uuid)"
                    ),
                    {"rid": reg_id},
                )
                await db.execute(
                    text(
                        "DELETE FROM yoao_labeling_v1.format_adapter_plugins WHERE format_id = :fid"
                    ),
                    {"fid": fmt_id},
                )
                await db.execute(
                    text(
                        "DELETE FROM yoao_learning_v1.trainer_plugins WHERE plugin_id = ANY(:pids)"
                    ),
                    {"pids": [trn_id, cand_id]},
                )
                await db.execute(
                    text(
                        "DELETE FROM public.identity_account_preferences WHERE user_id = CAST(:uid AS uuid)"
                    ),
                    {"uid": user_id},
                )
                await db.execute(
                    text("DELETE FROM public.users WHERE id = CAST(:uid AS uuid)"),
                    {"uid": user_id},
                )
                await db.execute(
                    text(
                        "DELETE FROM yoao_settings_v1.plugin_icons WHERE sha256 = ANY(:shas)"
                    ),
                    {
                        "shas": [
                            orphan_sha,
                            cat_sha,
                            reg_sha,
                            fmt_sha,
                            trn_sha,
                            cand_sha,
                            pref_sha,
                        ]
                    },
                )
