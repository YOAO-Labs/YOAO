"""Migrate and remove explicitly owned PostgreSQL clones for grant verification."""

from __future__ import annotations

import asyncio
import os
import subprocess
import sys
from pathlib import Path

from sqlalchemy import text

from tests.test_asset_storage_cleanup_runtime import _verify_postgres


def _alembic(url, direction, revision):
    environment = dict(os.environ)
    raw = url.render_as_string(hide_password=False)
    environment.update(
        DATABASE_URL=raw, MIGRATION_DATABASE_URL=raw, TEST_DATABASE_URL=raw
    )
    return subprocess.run(
        [sys.executable, "-m", "alembic", direction, revision],
        cwd=Path(__file__).resolve().parents[1],
        env=environment,
        capture_output=True,
        timeout=300 if (direction, revision) == ("upgrade", "head") else 40,
    )


async def _create_owned_clone(
    admin,
    test_engine,
    database: str,
    ownership: str,
    database_acl: list[tuple[str, str, bool]],
    created: set[str],
) -> None:
    quoted = test_engine.dialect.identifier_preparer.quote_identifier(database)
    _verify_postgres(test_engine.url)
    async with admin.connect() as connection:
        await connection.execute(text(f"CREATE DATABASE {quoted} TEMPLATE template0"))
        created.add(database)
        await connection.execute(text(f"COMMENT ON DATABASE {quoted} IS '{ownership}'"))
        await connection.execute(text(f"REVOKE ALL ON DATABASE {quoted} FROM PUBLIC"))
        quote = connection.dialect.identifier_preparer.quote
        for grantee, privilege, grantable in database_acl:
            role = "PUBLIC" if grantee == "PUBLIC" else quote(grantee)
            grant_option = " WITH GRANT OPTION" if grantable else ""
            await connection.execute(
                text(f"GRANT {privilege} ON DATABASE {quoted} TO {role}{grant_option}")
            )


async def _drop_owned_clone(admin, test_engine, database: str, ownership: str) -> None:
    quoted = test_engine.dialect.identifier_preparer.quote_identifier(database)
    _verify_postgres(test_engine.url)
    async with admin.connect() as connection:
        marker = await connection.scalar(
            text(
                "SELECT pg_catalog.shobj_description(oid,'pg_database') "
                "FROM pg_catalog.pg_database WHERE datname=:name"
            ),
            {"name": database},
        )
        assert marker == ownership
        active_sessions = text(
            "SELECT EXISTS(SELECT 1 FROM pg_catalog.pg_stat_activity "
            "WHERE datname=:name AND pid <> pg_catalog.pg_backend_pid() "
            "AND backend_type IS DISTINCT FROM 'autovacuum worker')"
        )
        async with asyncio.timeout(10):
            while await connection.scalar(active_sessions, {"name": database}):
                await asyncio.sleep(0.2)
        await connection.execute(text(f"DROP DATABASE {quoted}"))
