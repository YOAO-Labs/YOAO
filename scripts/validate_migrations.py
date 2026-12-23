"""Verify fresh installs and forward upgrades on owned disposable databases.

The forward check starts at the installation baseline, preserves persisted
identities through upgrades and reopens the database at head. It does not
qualify backup restoration or downgrades. The anchor database is never migrated.

Run through the owned-worktree launcher from apps/api::

    pnpm dev:worktree -- exec --mode test -- \\
        uv run python ../../scripts/validate_migrations.py --json

CI must opt in with a unique ``AAP_MIGRATION_VALIDATION_OWNER``, for example
``ci:$GITHUB_RUN_ID``. The connection role must be able to create databases.
"""

from __future__ import annotations

import argparse
import asyncio
import json
import os
import re
import shutil
import subprocess
import sys
from dataclasses import dataclass, field
from pathlib import Path

from sqlalchemy import text
from sqlalchemy.engine import URL, make_url
from sqlalchemy.ext.asyncio import create_async_engine
from sqlalchemy.pool import NullPool

from worktree_env import (
    WorktreeError,
    load_identity,
    read_state,
    state_path,
    topology,
    worktree_mode,
)

REPO = Path(__file__).resolve().parent.parent
API = REPO / "apps/api"
LOCAL_HOSTS = {"localhost", "127.0.0.1", "::1"}
OWNED_DB_RE = re.compile(r"^[a-z0-9_]{1,63}$")
SENTINEL_TABLE_COLUMNS = {
    "project_members": {"version", "updated_at"},
    "user_invitations": {"project_role"},
    "tasks": {
        "annotation_contributor_ids",
        "review_contributor_ids",
        "review_submitter_id",
    },
}
HEAD_DEFAULT = "employee"

_INJECT_CREATE_FAILURE = False


class ValidationError(RuntimeError):
    """Refuse the run rather than touch an unverified database."""


@dataclass(frozen=True)
class Anchor:
    url: URL
    base_database: str
    owner: str
    mode: str | None
    dump_dir: Path
    manifest_postgres: tuple[str, int] | None = None


@dataclass
class RunState:
    created: list[str] = field(default_factory=list)
    phases: list[str] = field(default_factory=list)


def resolve_anchor(environ: dict | None = None) -> Anchor:
    environment = dict(os.environ if environ is None else environ)
    try:
        mode = worktree_mode(environment)
    except WorktreeError as exc:
        raise ValidationError(str(exc)) from exc
    raw = environment.get("MIGRATION_DATABASE_URL") or environment.get("DATABASE_URL")
    if not raw:
        raise ValidationError(
            "MIGRATION_DATABASE_URL/DATABASE_URL is required; run through "
            "'pnpm dev:worktree -- exec --mode test' or export a disposable target"
        )
    url = make_url(raw)
    if url.get_backend_name() != "postgresql":
        raise ValidationError(
            f"postgresql driver required, got {url.get_backend_name()!r}"
        )
    if url.host not in LOCAL_HOSTS:
        raise ValidationError("only a local PostgreSQL endpoint is allowed")
    if url.query:
        raise ValidationError("connection string must not carry query options")
    database = url.database or ""
    if database.startswith("aap_wt_") or not OWNED_DB_RE.match(database):
        raise ValidationError(f"unexpected database name {database!r}")

    if mode:
        if mode not in {"test", "e2e"}:
            raise ValidationError(
                "worktree migration validation only runs in test/e2e mode, never dev"
            )
        root = Path(environment.get("YOAO_WORKTREE_RESOURCE_ROOT", REPO)).resolve()
        state = state_path(root, mode, "resources.json")
        if not state.exists():
            raise ValidationError(
                f"missing {state}; run 'pnpm dev:worktree -- init --mode {mode}' first"
            )
        document = read_state(state)
        resources = topology(root, load_identity(root), mode)
        if document.get("resources") != resources:
            raise ValidationError(
                "worktree manifest does not match the current checkout identity"
            )
        if database != resources["database"]:
            raise ValidationError(
                "connection string database does not match the owned mode database"
            )
        owner = resources["owner"]
        postgres = document.get("postgres") or {}
        endpoint = (
            (str(postgres.get("host")), int(postgres.get("port", 5432)))
            if postgres.get("host")
            else None
        )
        dump_dir = Path(resources["directory"]) / "tmp" / "migration-validation"
    else:
        owner = environment.get("AAP_MIGRATION_VALIDATION_OWNER", "")
        if not owner:
            raise ValidationError(
                "set AAP_MIGRATION_VALIDATION_OWNER (unique per run) when not "
                "running inside an owned worktree"
            )
        if "prod" in database.lower() or database == "annotation":
            raise ValidationError(f"refusing shared/production target {database!r}")
        if not (database.endswith("_test") or database.endswith("_e2e")):
            raise ValidationError(
                f"disposable target database must end with _test/_e2e, got {database!r}"
            )
        endpoint = None
        dump_dir = Path(environment.get("TMPDIR", "/tmp")) / "aap-migration-validation"
    return Anchor(
        url=url,
        base_database=database,
        owner=owner,
        mode=mode,
        dump_dir=dump_dir,
        manifest_postgres=endpoint,
    )


def derived_database(anchor: Anchor, phase: str) -> str:
    name = f"{anchor.base_database}__mv_{phase}"
    if len(name) > 63 or not OWNED_DB_RE.match(name):
        raise ValidationError(f"derived database name is invalid: {name!r}")
    return name


async def verify_anchor(anchor: Anchor) -> None:
    """Prove the base target is the manifest-owned, connectable database."""
    exists, owner, _ = await database_state(anchor, anchor.base_database)
    if not exists:
        raise ValidationError(f"base database {anchor.base_database!r} does not exist")
    if anchor.mode:
        if owner != anchor.owner:
            raise ValidationError(
                f"base database owner marker {owner!r} does not match the manifest owner"
            )
        if anchor.manifest_postgres:
            actual = (anchor.url.host or "", anchor.url.port or 5432)
            if actual != anchor.manifest_postgres:
                raise ValidationError(
                    f"endpoint {actual} does not match the worktree manifest "
                    f"{anchor.manifest_postgres}"
                )
    current = await fetch_scalar(
        anchor, anchor.base_database, "SELECT current_database()"
    )
    if current != anchor.base_database:
        raise ValidationError("base database connection resolved elsewhere")


def _admin_engine(anchor: Anchor):
    return create_async_engine(
        anchor.url.set(database="postgres"),
        isolation_level="AUTOCOMMIT",
        poolclass=NullPool,
        hide_parameters=True,
        connect_args={"timeout": 10, "command_timeout": 60},
    )


async def database_state(anchor: Anchor, name: str) -> tuple[bool, str | None, int]:
    """Return (exists, owner_comment, sessions) — existence is explicit."""
    engine = _admin_engine(anchor)
    try:
        async with engine.connect() as connection:
            row = (
                (
                    await connection.execute(
                        text(
                            "SELECT shobj_description(oid, 'pg_database') AS owner, "
                            "(SELECT count(*) FROM pg_stat_activity WHERE datname = :name "
                            "AND backend_type IS DISTINCT FROM 'autovacuum worker') AS sessions "
                            "FROM pg_database WHERE datname = :name"
                        ),
                        {"name": name},
                    )
                )
                .mappings()
                .first()
            )
            if row is None:
                return (False, None, 0)
            return (True, row["owner"], int(row["sessions"]))
    finally:
        await engine.dispose()


def create_action(exists: bool, owner: str | None, expected: str) -> str:
    """``create`` a fresh DB, ``recreate`` our own leftover, else ``refuse``.

    An existing database without our ownership comment is an unknown-owner
    collision and is always refused, never adopted or dropped.
    """
    if not exists:
        return "create"
    if owner != expected:
        return "refuse"
    return "recreate"


def drop_action(
    exists: bool, owner: str | None, expected: str, *, created_by_run: bool
) -> str:
    if not exists:
        return "absent"
    if owner == expected:
        return "drop"
    if owner is None and created_by_run:
        return "drop"
    return "refuse"


async def _drop_database(anchor: Anchor, name: str) -> None:
    engine = _admin_engine(anchor)
    try:
        async with engine.connect() as connection:
            await connection.exec_driver_sql(f'DROP DATABASE "{name}"')
    finally:
        await engine.dispose()
    exists, _, _ = await database_state(anchor, name)
    if exists:
        raise ValidationError(f"database {name} drop did not take effect")


async def create_owned_database(anchor: Anchor, state: RunState, name: str) -> None:
    exists, owner, _ = await database_state(anchor, name)
    action = create_action(exists, owner, anchor.owner)
    if action == "refuse":
        raise ValidationError(f"refusing to adopt database {name} owned by {owner!r}")
    engine = _admin_engine(anchor)
    try:
        async with engine.connect() as connection:
            if action == "recreate":
                await connection.exec_driver_sql(f'DROP DATABASE "{name}"')
            await connection.exec_driver_sql(
                f'CREATE DATABASE "{name}" TEMPLATE template0'
            )
            state.created.append(name)
    finally:
        await engine.dispose()
    if _INJECT_CREATE_FAILURE and name.endswith("__mv_fresh"):
        raise ValidationError("injected allocation failure after CREATE")
    engine = _admin_engine(anchor)
    try:
        async with engine.connect() as connection:
            escaped = anchor.owner.replace("'", "''")
            await connection.exec_driver_sql(
                f"COMMENT ON DATABASE \"{name}\" IS '{escaped}'"
            )
    finally:
        await engine.dispose()
    exists, verified, _ = await database_state(anchor, name)
    if not exists or verified != anchor.owner:
        raise ValidationError(f"database {name} ownership could not be verified")


async def drop_created_database(anchor: Anchor, name: str) -> None:
    exists, owner, sessions = await database_state(anchor, name)
    action = drop_action(exists, owner, anchor.owner, created_by_run=True)
    if action == "absent":
        return
    if action == "refuse":
        raise ValidationError(f"refusing to drop database {name} owned by {owner!r}")
    if sessions:
        raise ValidationError(
            f"database {name} still has {sessions} sessions; not forcing"
        )
    await _drop_database(anchor, name)


async def fetch_scalar(
    anchor: Anchor, database: str, sql: str, params: dict | None = None
):
    engine = create_async_engine(
        anchor.url.set(database=database),
        poolclass=NullPool,
        hide_parameters=True,
        connect_args={"timeout": 10, "command_timeout": 120},
    )
    try:
        async with engine.connect() as connection:
            return await connection.scalar(text(sql), params or {})
    finally:
        await engine.dispose()


async def fetch_all(
    anchor: Anchor, database: str, sql: str, params: dict | None = None
):
    engine = create_async_engine(
        anchor.url.set(database=database), poolclass=NullPool, hide_parameters=True
    )
    try:
        async with engine.connect() as connection:
            return (await connection.execute(text(sql), params or {})).mappings().all()
    finally:
        await engine.dispose()


def run_alembic(anchor: Anchor, database: str, *arguments: str) -> str:
    target = anchor.url.set(database=database).render_as_string(hide_password=False)
    environment = dict(os.environ)
    environment["MIGRATION_DATABASE_URL"] = target
    environment["DATABASE_URL"] = target
    result = subprocess.run(
        [sys.executable, "-m", "alembic", *arguments],
        cwd=API,
        env=environment,
        capture_output=True,
        text=True,
        timeout=900,
    )
    if result.returncode:
        raise ValidationError(
            f"alembic {' '.join(arguments)} failed (rc={result.returncode}) on {database}"
        )
    return result.stdout + result.stderr


def graph_policy():
    sys.path.insert(0, str(REPO / "scripts"))
    from alembic_migration_policy import build_config, classify_chain, load_revisions

    return classify_chain(*load_revisions(build_config()))


async def current_revision(anchor: Anchor, database: str) -> list[str]:
    exists = await fetch_scalar(
        anchor, database, "SELECT to_regclass('public.alembic_version')"
    )
    if not exists:
        return []
    rows = await fetch_all(anchor, database, "SELECT version_num FROM alembic_version")
    return [row["version_num"] for row in rows]


async def column_default(
    anchor: Anchor, database: str, table: str, column: str
) -> str | None:
    return await fetch_scalar(
        anchor,
        database,
        "SELECT column_default FROM information_schema.columns "
        "WHERE table_name = :table AND column_name = :column",
        {"table": table, "column": column},
    )


async def assert_sentinel_columns(anchor: Anchor, database: str) -> None:
    for table, columns in SENTINEL_TABLE_COLUMNS.items():
        rows = await fetch_all(
            anchor,
            database,
            "SELECT column_name FROM information_schema.columns WHERE table_name = :table",
            {"table": table},
        )
        present = {row["column_name"] for row in rows}
        if not columns.issubset(present):
            raise ValidationError(
                f"{database}: {table} missing columns {sorted(columns - present)}"
            )


@dataclass(frozen=True)
class DumpBackend:
    kind: str
    container: str | None = None


def docker(*arguments: str, stdin: bytes | None = None) -> subprocess.CompletedProcess:
    return subprocess.run(
        ["docker", *arguments], input=stdin, capture_output=True, timeout=300
    )


def find_postgres_container(anchor: Anchor) -> str:
    result = docker("ps", "--format", "{{.Names}}\t{{.Ports}}")
    if result.returncode:
        raise ValidationError(
            "docker is unavailable; cannot locate the Postgres server"
        )
    port = str(anchor.url.port or 5432)
    for line in result.stdout.decode().splitlines():
        name, _, ports = line.partition("\t")
        for mapping in ports.split(","):
            mapping = mapping.strip()
            if "->" not in mapping:
                continue
            published, _, target = mapping.partition("->")
            if target.startswith("5432/") and published.endswith(f":{port}"):
                return name
    raise ValidationError(f"no local container publishes PostgreSQL port {port}")


def detect_dump_backend(anchor: Anchor) -> DumpBackend:
    if shutil.which("pg_dump") and shutil.which("pg_restore"):
        return DumpBackend("host")
    return DumpBackend("docker", find_postgres_container(anchor))


def _host_pg_env(anchor: Anchor) -> dict:
    environment = dict(os.environ)
    if anchor.url.password:
        environment["PGPASSWORD"] = anchor.url.password
    return environment


def _host_pg_common(anchor: Anchor) -> list[str]:
    return [
        "-h",
        anchor.url.host or "127.0.0.1",
        "-p",
        str(anchor.url.port or 5432),
        "-U",
        anchor.url.username or "postgres",
    ]


def pg_dump_database(
    backend: DumpBackend, anchor: Anchor, database: str, destination: Path
) -> None:
    if backend.kind == "host":
        result = subprocess.run(
            [
                "pg_dump",
                *_host_pg_common(anchor),
                "--no-owner",
                "--no-privileges",
                "-Fc",
                database,
            ],
            capture_output=True,
            env=_host_pg_env(anchor),
            timeout=600,
        )
    else:
        result = docker(
            "exec",
            "-i",
            backend.container or "",
            "pg_dump",
            "-U",
            anchor.url.username or "postgres",
            "--no-owner",
            "--no-privileges",
            "-Fc",
            database,
        )
    if result.returncode or not result.stdout:
        raise ValidationError(f"pg_dump failed for {database} (rc={result.returncode})")
    destination.parent.mkdir(mode=0o700, parents=True, exist_ok=True)
    destination.write_bytes(result.stdout)


def pg_restore_database(
    backend: DumpBackend, anchor: Anchor, database: str, source: Path
) -> None:
    payload = source.read_bytes()
    if backend.kind == "host":
        result = subprocess.run(
            [
                "pg_restore",
                *_host_pg_common(anchor),
                "--no-owner",
                "--no-privileges",
                "--exit-on-error",
                "--dbname",
                database,
            ],
            input=payload,
            capture_output=True,
            env=_host_pg_env(anchor),
            timeout=600,
        )
    else:
        result = docker(
            "exec",
            "-i",
            backend.container or "",
            "pg_restore",
            "-U",
            anchor.url.username or "postgres",
            "--no-owner",
            "--no-privileges",
            "--exit-on-error",
            "--dbname",
            database,
            stdin=payload,
        )
    if result.returncode:
        raise ValidationError(
            f"pg_restore failed for {database} (rc={result.returncode})"
        )


async def assert_installation_state(anchor: Anchor, database: str) -> None:
    checks = await fetch_all(
        anchor,
        database,
        """
        SELECT
            yoao_labeling_v1.begin_mask_content_write(jsonb_build_object(
                'object_keys', ARRAY['raster-masks/sha256/ab/ab/' || repeat('ab', 32) || '.json']
            )) ->> 'ok' = 'true' AS mask_write,
            (SELECT bool_and(relispopulated) FROM pg_class
             WHERE oid IN ('public.mv_user_perf_daily'::regclass,
                           'public.mv_audit_bi_daily'::regclass)) AS daily_views,
            NOT EXISTS (
                SELECT FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace,
                    LATERAL aclexplode(coalesce(p.proacl, acldefault('f', p.proowner))) acl
                WHERE (n.nspname = 'public' OR left(n.nspname, 5) = 'yoao_')
                  AND p.prosecdef AND acl.grantee = 0 AND acl.privilege_type = 'EXECUTE'
            ) AS private_routines,
            (SELECT bool_and(to_regclass(format('public.audit_logs_y%s',
                to_char(date_trunc('month', now() AT TIME ZONE 'UTC') + n * interval '1 month',
                        'YYYY"m"MM'))) IS NOT NULL)
             FROM generate_series(0, 3) n) AS audit_partitions
        """,
    )
    failed = [name for name, ok in checks[0].items() if ok is not True]
    if failed:
        raise ValidationError(f"installation checks failed: {', '.join(failed)}")


async def installation_facts(anchor: Anchor, database: str) -> dict:
    rows = await fetch_all(
        anchor,
        database,
        """
        SELECT
            (SELECT jsonb_object_agg(channel_id, id)
             FROM yoao_notifications_v1.notification_channels
             WHERE mode IN ('builtin_org', 'builtin_personal')) AS channels,
            (SELECT jsonb_object_agg(signature, md5(function_definition))
             FROM yoao_inference_routing_v1.video_restore_function_restore) AS routing,
            (SELECT jsonb_object_agg(signature, md5(function_definition))
             FROM yoao_jobs_v1.video_execution_checkpoint_restore) AS checkpoints,
            (SELECT bool_and(to_regclass(format('public.predictions_y%s',
                to_char(date_trunc('month', now() AT TIME ZONE 'UTC') + n * interval '1 month',
                        'YYYY"m"MM'))) IS NOT NULL)
             FROM generate_series(0, 2) n) AS prediction_partitions,
            (SELECT CASE WHEN count(DISTINCT secret) = 8
                         THEN md5(string_agg(md5(secret), ',' ORDER BY source)) END FROM (
                SELECT 'mask' AS source, secret FROM public.mask_gc_write_permit_secrets
                UNION ALL SELECT 'media', secret FROM yoao_assets_v1.embedded_media_claim_key
                UNION ALL SELECT 'storage', secret FROM yoao_assets_v1.storage_fault_observation_key
                UNION ALL SELECT 'endpoint', secret FROM yoao_inference_backend_endpoint_v1.endpoint_secret
                UNION ALL SELECT 'probe', secret FROM yoao_inference_backend_probe_v1.probe_secret
                UNION ALL SELECT 'health', secret FROM yoao_inference_health_observation_v1.observation_secret
                UNION ALL SELECT 'routing', secret FROM yoao_inference_routing_v1.authority_secret
                    WHERE realm_database_name = current_database()
                      AND realm_database_oid = (SELECT oid FROM pg_database WHERE datname = current_database())
                UNION ALL SELECT 'video', secret FROM yoao_jobs_v1.video_execution_authority
                    WHERE database_name = current_database()
                      AND database_oid = (SELECT oid FROM pg_database WHERE datname = current_database())
                      AND cluster_identifier = (SELECT system_identifier FROM pg_control_system())
            ) AS keys) AS local_keys
        """,
    )
    facts = dict(rows[0])
    missing = [name for name, value in facts.items() if not value]
    if missing:
        raise ValidationError(f"missing installation facts: {', '.join(missing)}")
    if len(facts["channels"]) < 11:
        raise ValidationError("missing built-in notification channels")
    return facts


async def phase_fresh(anchor: Anchor, state: RunState) -> None:
    database = derived_database(anchor, "fresh")
    policy = graph_policy()
    await create_owned_database(anchor, state, database)
    run_alembic(anchor, database, "upgrade", "head")
    current = await current_revision(anchor, database)
    if current != [policy.head]:
        raise ValidationError(f"fresh database not at head: {current}")
    await assert_sentinel_columns(anchor, database)
    await assert_installation_state(anchor, database)
    default = await column_default(anchor, database, "users", "role")
    if default is None or HEAD_DEFAULT not in default:
        raise ValidationError(
            f"users.role default is not {HEAD_DEFAULT!r}: {default!r}"
        )
    await installation_facts(anchor, database)
    state.phases.append(f"fresh:{database}@base->{policy.head}")


async def phase_forward(anchor: Anchor, state: RunState) -> None:
    database = derived_database(anchor, "forward")
    policy = graph_policy()
    baseline = policy.upgrade_path[0]
    await create_owned_database(anchor, state, database)
    run_alembic(anchor, database, "upgrade", baseline)
    if await current_revision(anchor, database) != [baseline]:
        raise ValidationError("forward database not at the installation baseline")
    initial = await installation_facts(anchor, database)
    run_alembic(anchor, database, "upgrade", "head")
    if await current_revision(anchor, database) != [policy.head]:
        raise ValidationError("forward database not at head")
    await assert_installation_state(anchor, database)
    installed = await installation_facts(anchor, database)
    if installed["local_keys"] != initial["local_keys"]:
        raise ValidationError("upgrade replaced installation keys")
    if not initial["channels"].items() <= installed["channels"].items():
        raise ValidationError("upgrade replaced built-in channel identities")
    if baseline != policy.head:
        run_alembic(anchor, database, "upgrade", "head")
        initial, installed = installed, await installation_facts(anchor, database)
    if installed != initial:
        raise ValidationError("reopening the database changed installation state")
    state.phases.append(f"forward:{database}@{baseline}->{policy.head}")


def cleanup(anchor: Anchor, state: RunState) -> list[str]:
    """Best-effort cleanup of everything this run created, aggregating errors."""
    errors: list[str] = []
    for database in reversed(state.created):
        try:
            asyncio.run(drop_created_database(anchor, database))
        except Exception as error:  # noqa: BLE001 - keep cleaning the rest
            errors.append(f"{database}: {type(error).__name__}: {error}")
    return errors


async def list_owned_databases(anchor: Anchor) -> list[str]:
    rows = await fetch_all(
        anchor,
        "postgres",
        "SELECT datname FROM pg_database WHERE shobj_description(oid, 'pg_database') = :owner",
        {"owner": anchor.owner},
    )
    return sorted(row["datname"] for row in rows)


def main(argv: list[str] | None = None) -> int:
    global _INJECT_CREATE_FAILURE

    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument(
        "--fail-after",
        choices=["create", "fresh", "forward"],
        help="test hook: abort after the named phase to prove failure cleanup",
    )
    parser.add_argument("--json", action="store_true", help="emit a JSON summary")
    arguments = parser.parse_args(argv)
    _INJECT_CREATE_FAILURE = arguments.fail_after == "create"

    anchor = resolve_anchor()
    policy = graph_policy()
    state = RunState()
    summary: dict = {
        "database": anchor.base_database,
        "owner": anchor.owner,
        "mode": anchor.mode,
    }
    try:
        asyncio.run(verify_anchor(anchor))
        asyncio.run(phase_fresh(anchor, state))
        if arguments.fail_after == "fresh":
            raise ValidationError("injected failure after fresh")
        asyncio.run(phase_forward(anchor, state))
        if arguments.fail_after == "forward":
            raise ValidationError("injected failure after forward")
        summary.update(
            {
                "head": policy.head,
                "qualification": "forward-only",
                "upgrade_path": list(policy.upgrade_path),
                "phases": state.phases,
                "result": "passed",
            }
        )
    except Exception as error:  # noqa: BLE001 - cleanup must run for any failure
        summary.update(
            {"result": "failed", "error": f"{type(error).__name__}: {error}"}
        )
    finally:
        cleanup_errors = cleanup(anchor, state)
        leftovers = [
            name
            for name in asyncio.run(list_owned_databases(anchor))
            if name != anchor.base_database
        ]
        summary["created"] = state.created
        summary["cleanup_errors"] = cleanup_errors
        summary["leftover_owned_databases"] = leftovers

    if arguments.json:
        print(json.dumps(summary, ensure_ascii=False, indent=2, default=str))
    else:
        print(f"migration-validation: {summary['result']} ({', '.join(state.phases)})")
        if summary.get("error"):
            print(f"  error: {summary['error']}", file=sys.stderr)
        if cleanup_errors or leftovers:
            print(
                f"  cleanup: errors={cleanup_errors} leftovers={leftovers}",
                file=sys.stderr,
            )
    failures = (
        summary["result"] != "passed"
        or summary["cleanup_errors"]
        or summary["leftover_owned_databases"]
    )
    return 1 if failures else 0


if __name__ == "__main__":
    raise SystemExit(main())
