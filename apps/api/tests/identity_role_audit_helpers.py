"""Restricted readers for role-audit acceptance."""

from __future__ import annotations

from contextlib import asynccontextmanager
from pathlib import Path
import uuid

from sqlalchemy import text
from sqlalchemy.ext.asyncio import create_async_engine

from tests.test_asset_storage_cleanup_runtime import _verify_postgres

ROOT = Path(__file__).resolve().parents[3]


@asynccontextmanager
async def audit_reader(test_engine, *, cli_role=False):
    """Compose private-table-free Identity, Workspace, and Labeling audit profiles."""
    from tests.workspace_consumer_test_support import _grants

    _verify_postgres(test_engine.url)
    role = (
        str(test_engine.url.database) + "_app"
        if cli_role
        else "identity_audit_" + uuid.uuid4().hex[:12]
    )
    password = uuid.uuid4().hex
    engine = None
    async with test_engine.begin() as db:
        await db.execute(
            text(
                f"CREATE ROLE {role} LOGIN PASSWORD '{password}' NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS NOINHERIT"
            )
        )
    try:
        async with test_engine.begin() as db:
            await db.execute(
                text(
                    f'GRANT CONNECT ON DATABASE "{test_engine.url.database}" TO {role}'
                )
            )
            await db.execute(text(f"GRANT USAGE ON SCHEMA public TO {role}"))
            await db.execute(text(f"GRANT SELECT ON public.alembic_version TO {role}"))
            await db.execute(text(f"GRANT SELECT ON public.users TO {role}"))
            await db.execute(text(f"GRANT SELECT (id,role) ON public.users TO {role}"))
            await db.execute(
                text(f"GRANT SELECT (id,token) ON public.user_invitations TO {role}")
            )
        async with test_engine.begin() as db:
            await db.execute(
                text(
                    f"GRANT SELECT ON public.projects,public.project_members TO {role}"
                )
            )
            await db.execute(
                text(f"GRANT SELECT (id,owner_id) ON public.projects TO {role}")
            )
            await db.execute(
                text(f"GRANT SELECT (id,role) ON public.project_members TO {role}")
            )
        for installer, capability, variables in (
            ("identity-grants.sql", "role_audit", {}),
            ("workspace-grants.sql", "role_audit", {}),
            ("labeling-grants.sql", "role_audit", {"labeling_owner": "labeling_code"}),
        ):
            result = await _grants(
                test_engine,
                ROOT / "infra/docker" / installer,
                role,
                capability=capability,
                **variables,
            )
            assert result.returncode == 0, result.stderr
        engine = create_async_engine(
            test_engine.url.set(username=role, password=password), hide_parameters=True
        )
        yield engine, role
    finally:
        if engine is not None:
            await engine.dispose()
        async with test_engine.begin() as db:
            await db.execute(text(f"DROP OWNED BY {role}"))
            await db.execute(text(f"DROP ROLE {role}"))
