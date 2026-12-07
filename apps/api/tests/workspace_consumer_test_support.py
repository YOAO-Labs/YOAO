"""Install scoped workspace grants and bind API and routing checks to their test logins."""

from __future__ import annotations

import asyncio
import os
import socket
import subprocess
import uuid
from contextlib import asynccontextmanager
from pathlib import Path

import pytest
from app.config import settings
from sqlalchemy import text
from sqlalchemy.engine import make_url
from sqlalchemy.ext.asyncio import async_sessionmaker, create_async_engine
from yoao_inference.pipeline_server import PipelineHttpServer
from yoao_inference.routing_runtime import RoutingRuntime

from tests.grant_script import read_psql_grant_script
from tests.test_asset_storage_cleanup_runtime import _verify_postgres
from tests.workspace_project_query_helpers import project_query_briefs_dsn

ROOT = Path(__file__).resolve().parents[3]
_PROFILE = ROOT / "infra/docker/workspace-grants.sql"
_LAN_GRANTS = ROOT / "infra/docker/lan-production-grants.sql"
_API_CONSUMER_ROLE = "identity_api_consumer"


async def _grants(
    test_engine, filename, role, *, capability: str | None = None, **overrides
):
    _verify_postgres(test_engine.url)
    variables = {
        "expected_database": test_engine.url.database,
        "migration_role": test_engine.url.username,
        "application_role": role,
        "consumer_role": role,
        "workspace_owner": "workspace_code",
        "identity_owner": "identity_code",
        "asset_cleanup_role": "yoao_asset_cleanup_client",
        **overrides,
    }
    command = [
        "docker",
        "exec",
        "-i",
        os.environ["AAP_MODULE_DATA_PG_CONTAINER_ID"],
        "psql",
        "-X",
        "-q",
        "-U",
        test_engine.url.username,
        "-d",
        test_engine.url.database,
    ]
    for key, value in variables.items():
        command.extend(["-v", f"{key}={value}"])
    return await asyncio.to_thread(
        subprocess.run,
        command,
        input=read_psql_grant_script(filename, capability=capability),
        text=True,
        capture_output=True,
        timeout=30,
    )


_MAINTENANCE_OWNERS = text("""
SELECT relation.oid,relation.relkind,format('%I.%I',namespace.nspname,relation.relname) AS qualified,
       format('%I',owner.rolname) AS owner,tree.family
FROM (
    SELECT relid,'audit_logs' AS family FROM pg_partition_tree('public.audit_logs')
    UNION ALL
    SELECT relid,'predictions' FROM pg_partition_tree('public.predictions')
    UNION ALL
    SELECT 'public.mv_user_perf_daily'::regclass,'mv_user_perf_daily'
    UNION ALL
    SELECT 'public.project_task_views'::regclass,'project_task_views'
    UNION ALL
    SELECT 'public.dataset_saved_views'::regclass,'dataset_saved_views'
    UNION ALL
    SELECT 'public.mv_audit_bi_daily'::regclass,'mv_audit_bi_daily'
) tree
JOIN pg_class relation ON relation.oid=tree.relid
JOIN pg_namespace namespace ON namespace.oid=relation.relnamespace
JOIN pg_roles owner ON owner.oid=relation.relowner
ORDER BY relation.oid
""")


@asynccontextmanager
async def _world(test_engine, *, apply=True):
    _verify_postgres(test_engine.url)
    role = "workspace_consumer_" + uuid.uuid4().hex[:12]
    cleanup_role = role + "_gc"
    password = uuid.uuid4().hex
    async with test_engine.begin() as db:
        before = (await db.execute(_MAINTENANCE_OWNERS)).mappings().all()
        await db.execute(text(f"CREATE ROLE {role} LOGIN PASSWORD '{password}'"))
        await db.execute(text(f"CREATE ROLE {cleanup_role} LOGIN"))
    engine = None
    try:
        for filename in ("lan-production-grants.sql", "identity-consumer-grants.sql"):
            result = await _grants(
                test_engine,
                ROOT / "infra/docker" / filename,
                role,
                asset_cleanup_role=cleanup_role,
            )
            assert result.returncode == 0, result.stderr
        async with test_engine.begin() as db:
            await db.execute(
                text(f"GRANT SELECT(id),UPDATE(name) ON public.projects TO {role}")
            )
            await db.execute(
                text(
                    f"GRANT SELECT ON yoao_workspace_v1.project_catalog_configs TO {role}"
                )
            )
            await db.execute(
                text(
                    f"GRANT EXECUTE ON FUNCTION yoao_workspace_v1._project_delete_failure(text) TO {role}"
                )
            )
            await db.execute(
                text(f"GRANT CREATE ON SCHEMA yoao_workspace_v1 TO {role}")
            )
        if apply:
            result = await _grants(test_engine, _PROFILE, role, capability="consumer")
            assert result.returncode == 0, result.stderr
        url = test_engine.url.set(username=role, password=password)
        engine = create_async_engine(url, hide_parameters=True)
        api = async_sessionmaker(engine, expire_on_commit=False)
        owner = async_sessionmaker(test_engine, expire_on_commit=False)
        yield owner, api, role, url
    finally:
        if engine is not None:
            await engine.dispose()
        async with test_engine.begin() as db:
            original = {row["oid"]: row["owner"] for row in before}
            family_owner = {
                row["family"]: row["owner"]
                for row in before
                if row["qualified"] == "public." + row["family"]
            }
            current = (await db.execute(_MAINTENANCE_OWNERS)).mappings().all()
            for row in current:
                owner = original.get(row["oid"], family_owner[row["family"]])
                kind = "MATERIALIZED VIEW" if row["relkind"] == "m" else "TABLE"
                await db.execute(
                    text(f"ALTER {kind} {row['qualified']} OWNER TO {owner}")
                )
            after = (await db.execute(_MAINTENANCE_OWNERS)).mappings().all()
            assert {
                row["oid"]: row["owner"] for row in after if row["oid"] in original
            } == original
            assert not await db.scalar(
                text(
                    "SELECT EXISTS(SELECT 1 FROM pg_class WHERE relowner=(SELECT oid FROM pg_roles WHERE rolname=:role))"
                ),
                {"role": role},
            )
            await db.execute(text(f"DROP OWNED BY {role}"))
            await db.execute(text(f"DROP ROLE {role}"))
            await db.execute(text(f"DROP OWNED BY {cleanup_role}"))
            await db.execute(text(f"DROP ROLE {cleanup_role}"))


def _api_url(test_engine):
    _verify_postgres(test_engine.url)
    url = make_url(os.environ["AAP_MODULE_DATA_IDENTITY_API_CONSUMER_URL"])
    assert url.username == _API_CONSUMER_ROLE
    assert (url.host, url.port, url.database) == (
        test_engine.url.host,
        test_engine.url.port,
        test_engine.url.database,
    )
    return url


def _configure_api_auth(test_engine, monkeypatch):
    auth = make_url(os.environ["AAP_MODULE_DATA_IDENTITY_AUTH_URL"])
    assert auth.username == "yoao_identity_auth_client"
    assert (auth.host, auth.port, auth.database) == (
        test_engine.url.host,
        test_engine.url.port,
        test_engine.url.database,
    )
    monkeypatch.setattr(settings, "identity_url", "")
    monkeypatch.setattr(settings, "identity_auth_database_url_file", "")
    monkeypatch.setattr(
        settings,
        "identity_auth_database_url",
        auth.render_as_string(hide_password=False),
    )
    monkeypatch.setattr(settings, "audit_async", False)


def _configure_actual_api(test_engine, monkeypatch) -> None:
    _configure_api_auth(test_engine, monkeypatch)
    monkeypatch.setattr(settings, "identity_briefs_database_url_file", "")
    monkeypatch.setattr(
        settings,
        "identity_briefs_database_url",
        project_query_briefs_dsn(test_engine),
    )


async def _lan_runtime(test_engine):
    url = _api_url(test_engine)
    assert url.database.endswith("_test")
    applied = await _grants(test_engine, _LAN_GRANTS, _API_CONSUMER_ROLE)
    assert applied.returncode == 0, applied.stderr
    return create_async_engine(url, hide_parameters=True)


@asynccontextmanager
async def _routing_owner_http(test_engine, monkeypatch):
    from tests.labeling_class_query_helpers import assert_owned_test_database

    await assert_owned_test_database(test_engine)
    dsn = os.environ.get("AAP_MODULE_DATA_INFERENCE_ROUTING_URL")
    if not dsn:
        pytest.skip("requires the verified disposable module-data routing LOGIN")
    runtime = RoutingRuntime(
        dsn,
        health_max_age_seconds=settings.ml_backend_router_health_max_age_seconds,
        lease_ttl_ms=settings.ml_backend_router_lease_ttl_seconds * 1000,
    )
    assert await runtime.readiness()
    with socket.socket() as listener:
        listener.bind(("127.0.0.1", 0))
        port = listener.getsockname()[1]
    token = uuid.uuid4().hex
    server = PipelineHttpServer(
        manager=None,
        data=None,
        control_token=None,
        host="127.0.0.1",
        port=port,
        routing_manager=runtime,
        routing_control_token=token,
    )
    await server.start()
    monkeypatch.setattr(settings, "inference_routing_url", f"http://127.0.0.1:{port}")
    monkeypatch.setattr(settings, "inference_routing_token", token)
    monkeypatch.setattr(settings, "inference_routing_token_file", "")
    try:
        yield
    finally:
        await server.close()
        await runtime.close()
