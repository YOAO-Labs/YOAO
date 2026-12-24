"""Shared deployment SQL loader and verified local psql runner for PostgreSQL grant tests."""

from __future__ import annotations

import asyncio
from contextlib import asynccontextmanager, contextmanager
import os
from pathlib import Path
import secrets
import shutil
import subprocess
import uuid

from runpy import run_path
from sqlalchemy import text
from sqlalchemy.engine import URL

from tests.conftest import _upgrade_database, _validate_test_db_target
from tests.disposable_service import disposable_service

_loader = run_path(str(Path(__file__).resolve().parents[3] / "scripts/grant_sql.py"))
read_psql_grant_script = _loader["read_psql_grant_script"]
read_runtime_grant_statements = _loader["read_runtime_grant_statements"]

_ROOT = Path(__file__).resolve().parents[3]
_GRANTS_DIR = _ROOT / "infra/docker"

MODULE_OWNER_ROLES = (
    ("identity_owner", "identity_code"),
    ("workspace_owner", "workspace_code"),
    ("assets_owner", "assets_code"),
    ("labeling_owner", "labeling_code"),
    ("jobs_owner", "jobs_code"),
    ("learning_owner", "learning_code"),
    ("inference_owner", "inference_code"),
    ("insights_owner", "insights_code"),
    ("diagnostics_owner", "diagnostics_code"),
    ("export_owner", "export_code"),
    ("audit_owner", "audit_code"),
    ("settings_owner", "settings_code"),
    ("notifications_owner", "notifications_code"),
)

_BOOTSTRAP_LOGIN_ROLES = (
    ("workflow_role", "yoao_workflow_bootstrap"),
    ("asset_cleanup_role", "yoao_asset_cleanup_bootstrap"),
    ("mask_gc_role", "yoao_mask_gc_bootstrap"),
    ("inference_registry_ingress_role", "yoao_inference_ingress_bootstrap"),
    ("inference_routing_role", "yoao_inference_routing_bootstrap"),
)


@contextmanager
def disposable_grant_database():
    """Never adopt the application's database: role creation affects the whole cluster."""
    image = run_path(str(_ROOT / "scripts/storage_policy_helpers.py"))["POSTGRES_IMAGE"]
    nonce = secrets.token_hex(16)
    password = secrets.token_hex(24)
    database = "yoao_grants_test"
    user = "grant_owner"
    with disposable_service(
        image,
        5432,
        {
            "POSTGRES_USER": user,
            "POSTGRES_PASSWORD": password,
            "POSTGRES_DB": database,
        },
        "postgres",
        "-c",
        f"yoao.grant_run={nonce}",
    ) as port:
        url = URL.create(
            "postgresql+asyncpg",
            username=user,
            password=password,
            host="127.0.0.1",
            port=port,
            database=database,
        )
        target = _validate_test_db_target(url.render_as_string(hide_password=False))
        asyncio.run(verify_grant_instance(url, nonce))
        _upgrade_database(target)
        asyncio.run(_install_grants(url))
        yield url


async def verify_grant_instance(url: URL, nonce: str) -> None:
    async with asyncio.timeout(30):
        while True:
            probe = await run_psql(
                url,
                sql=(
                    "SELECT current_database(), current_user, "
                    "current_setting('yoao.grant_run', true), rolsuper "
                    "FROM pg_roles WHERE rolname = current_user;"
                ),
                timeout=5,
            )
            if probe.returncode != 2:
                break
            await asyncio.sleep(0.2)
    if (
        probe.returncode
        or probe.stdout.strip() != f"{url.database}|{url.username}|{nonce}|t"
    ):
        raise RuntimeError(
            "Refusing grants on a PostgreSQL instance not owned by this run"
        )


async def _install_grants(url: URL) -> None:
    roles = [
        *(f"CREATE ROLE {role} NOLOGIN NOINHERIT;" for _, role in MODULE_OWNER_ROLES),
        *(f"CREATE ROLE {role} LOGIN NOINHERIT;" for _, role in _BOOTSTRAP_LOGIN_ROLES),
    ]
    prep = await run_psql(
        url,
        sql="\n".join(
            [
                "BEGIN;",
                'REVOKE CREATE, TEMPORARY ON DATABASE :"database" FROM PUBLIC;',
                "REVOKE CREATE ON SCHEMA public FROM PUBLIC;",
                *roles,
                "COMMIT;",
            ]
        ),
        variables={"database": url.database},
    )
    if prep.returncode:
        raise RuntimeError(f"failed to prepare grant database: {prep.stderr}")
    applied = await apply_grant_script(
        url,
        _GRANTS_DIR / "pg-module-owners-grants.sql",
        dict(MODULE_OWNER_ROLES + _BOOTSTRAP_LOGIN_ROLES),
    )
    if applied.returncode:
        raise RuntimeError(
            f"failed to apply pg-module-owners-grants.sql: {applied.stderr}"
        )


def _psql_binary() -> str:
    binary = shutil.which("psql")
    if not binary:
        raise RuntimeError(
            "local psql binary is required on PATH for PostgreSQL grant verification"
        )
    return binary


def _psql_command(
    url: URL,
    *,
    username: str,
    variables: dict[str, str] | None = None,
) -> list[str]:
    command = [
        _psql_binary(),
        "-X",
        "-q",
        "-A",
        "-t",
        "-h",
        url.host or "127.0.0.1",
        "-p",
        str(url.port or 5432),
        "-U",
        username,
        "-d",
        url.database or "",
        "-v",
        "ON_ERROR_STOP=1",
        "-v",
        "VERBOSITY=verbose",
    ]
    for name, value in (variables or {}).items():
        command.extend(("-v", f"{name}={value}"))
    return command


async def run_psql(
    url: URL,
    *,
    sql: str,
    variables: dict[str, str] | None = None,
    username: str | None = None,
    password: str | None = None,
    timeout: int = 120,
) -> subprocess.CompletedProcess[str]:
    effective_user = username if username is not None else url.username
    effective_password = password if password is not None else url.password
    if not effective_user or not effective_password:
        raise RuntimeError(
            "PostgreSQL grant verification requires explicit credentials"
        )
    command = _psql_command(url, username=effective_user, variables=variables)
    env = {key: value for key, value in os.environ.items() if not key.startswith("PG")}
    env["PGPASSWORD"] = effective_password
    return await asyncio.to_thread(
        subprocess.run,
        command,
        env=env,
        input=sql,
        capture_output=True,
        text=True,
        timeout=timeout,
    )


async def apply_grant_script(
    url: URL,
    script_path: Path,
    variables: dict[str, str],
    *,
    capability: str | None = None,
    timeout: int = 120,
) -> subprocess.CompletedProcess[str]:
    merged_vars = {
        "expected_database": url.database or "",
        "migration_role": url.username or "",
        **variables,
    }
    return await run_psql(
        url,
        sql=read_psql_grant_script(script_path, capability=capability),
        variables=merged_vars,
        timeout=timeout,
    )


def isolated_login(engine, prefix: str):
    return named_login(engine, f"{prefix}_{uuid.uuid4().hex[:12]}")


@asynccontextmanager
async def named_login(engine, role: str):
    """Create a fresh role, never reuse or remove an existing login."""
    password = secrets.token_hex(16)
    database = engine.url.database
    async with engine.begin() as db:
        await db.execute(
            text(
                f"CREATE ROLE \"{role}\" LOGIN PASSWORD '{password}' "
                "NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS NOINHERIT"
            )
        )
    try:
        yield role, password
    finally:
        async with engine.begin() as db:
            await db.execute(text(f'REVOKE ALL ON DATABASE "{database}" FROM "{role}"'))
            await db.execute(text(f'DROP OWNED BY "{role}"'))
            await db.execute(text(f'DROP ROLE IF EXISTS "{role}"'))
