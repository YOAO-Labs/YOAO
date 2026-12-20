"""Keep auth_token_sha256 out of public plugin installation projection and widen auth_token."""

from pathlib import Path

from alembic import op
import sqlalchemy as sa
from sqlalchemy import text

revision = "bo0565"
down_revision = "bo0564"
branch_labels = depends_on = None

_SQL_DIR = Path(__file__).resolve().parents[1] / "sql"
_OLD_RETIRE_DIGEST = "coalesce(NULLIF(i->>'auth_token_sha256',''), "
_NEW_RETIRE_DIGEST = (
    "coalesce(NULLIF(r.extra_params->>'plugin_auth_token_sha256',''), "
    "NULLIF(i->>'auth_token_sha256',''), "
)


def _statements(filename: str) -> list[str]:
    return [
        statement.strip()
        for statement in (_SQL_DIR / filename)
        .read_text(encoding="utf-8")
        .split("-- aap-statement-break")
        if statement.strip()
    ]


def _reject_legacy_local_process_rows() -> None:
    bind = op.get_bind()
    legacy_count = bind.execute(
        text(
            "SELECT count(*) FROM public.ml_backend_registry "
            "WHERE extra_params ? 'plugin' "
            "  AND (extra_params->'plugin'->>'execution_mode' = 'local_process' "
            "       OR extra_params->'plugin'->'manifest'->>'execution_mode' = 'local_process')"
        )
    ).scalar_one()
    if legacy_count:
        raise RuntimeError(
            f"Found {legacy_count} legacy inference plugin record(s) with execution_mode='local_process' "
            "in public.ml_backend_registry; migrate or remove them before applying bo0565."
        )


def _widen_auth_token_preserving_triggers() -> None:
    bind = op.get_bind()
    data_type = bind.execute(
        text(
            "SELECT pg_catalog.format_type(a.atttypid, a.atttypmod) "
            "FROM pg_catalog.pg_attribute a "
            "WHERE a.attrelid = 'public.ml_backend_registry'::regclass "
            "  AND a.attname = 'auth_token' AND NOT a.attisdropped"
        )
    ).scalar_one()
    if data_type == "text":
        return

    dependent_triggers = bind.execute(
        text(
            "SELECT t.tgname, pg_catalog.pg_get_triggerdef(t.oid), t.tgenabled "
            "FROM pg_catalog.pg_trigger t "
            "JOIN pg_catalog.pg_attribute a "
            "  ON a.attrelid = t.tgrelid AND a.attname = 'auth_token' AND NOT a.attisdropped "
            "WHERE t.tgrelid = 'public.ml_backend_registry'::regclass "
            "  AND NOT t.tgisinternal "
            "  AND EXISTS ("
            "      SELECT 1 FROM pg_catalog.pg_depend d "
            "      WHERE d.classid = 'pg_catalog.pg_trigger'::regclass "
            "        AND d.objid = t.oid "
            "        AND d.refclassid = 'pg_catalog.pg_class'::regclass "
            "        AND d.refobjid = t.tgrelid "
            "        AND d.refobjsubid = a.attnum"
            "  ) "
            "ORDER BY t.tgname"
        )
    ).all()

    preparer = bind.dialect.identifier_preparer
    for tgname, _, _ in dependent_triggers:
        bind.exec_driver_sql(
            f"DROP TRIGGER {preparer.quote(tgname)} ON public.ml_backend_registry"
        )

    bind.exec_driver_sql(
        "ALTER TABLE public.ml_backend_registry ALTER COLUMN auth_token TYPE text"
    )

    state_clauses = {
        "D": "DISABLE TRIGGER",
        "R": "ENABLE REPLICA TRIGGER",
        "A": "ENABLE ALWAYS TRIGGER",
    }
    for tgname, triggerdef, tgenabled in dependent_triggers:
        bind.exec_driver_sql(triggerdef)
        clause = state_clauses.get(str(tgenabled))
        if clause:
            bind.exec_driver_sql(
                f"ALTER TABLE public.ml_backend_registry {clause} {preparer.quote(tgname)}"
            )


def _execute_as_function_owner(signature: str, ddl: str) -> None:
    bind = op.get_bind()
    row = bind.execute(
        text(
            "SELECT p.pronamespace::regnamespace::text, "
            "pg_catalog.pg_get_userbyid(p.proowner), "
            "pg_catalog.has_schema_privilege(p.proowner, p.pronamespace, 'CREATE') "
            "FROM pg_catalog.pg_proc p WHERE p.oid = CAST(:signature AS regprocedure)"
        ),
        {"signature": signature},
    ).one_or_none()
    if row is None:
        bind.exec_driver_sql(ddl)
        return
    schema, owner, can_create = row
    quoted_owner = bind.dialect.identifier_preparer.quote(owner)
    quoted_schema = bind.dialect.identifier_preparer.quote(schema)
    if not can_create:
        bind.execute(text(f"GRANT CREATE ON SCHEMA {quoted_schema} TO {quoted_owner}"))
    try:
        bind.execute(text(f"SET LOCAL ROLE {quoted_owner}"))
        bind.exec_driver_sql(ddl)
    finally:
        bind.execute(text("RESET ROLE"))
        if not can_create:
            bind.execute(
                text(f"REVOKE CREATE ON SCHEMA {quoted_schema} FROM {quoted_owner}")
            )


def _patch_command_plugin(*, downgrade: bool) -> None:
    bind = op.get_bind()
    signature = (
        "yoao_inference_topology_v1.command_plugin_installation(uuid,integer,text,text)"
    )
    definition = bind.execute(
        text(
            "SELECT pg_catalog.pg_get_functiondef(p.oid) "
            "FROM pg_catalog.pg_proc p WHERE p.oid = CAST(:signature AS regprocedure)"
        ),
        {"signature": signature},
    ).scalar_one()
    src, dst = (
        (_NEW_RETIRE_DIGEST, _OLD_RETIRE_DIGEST)
        if downgrade
        else (_OLD_RETIRE_DIGEST, _NEW_RETIRE_DIGEST)
    )
    if src not in definition:
        return
    _execute_as_function_owner(signature, definition.replace(src, dst))


def _statement_signature(statement: str) -> str | None:
    if "yoao_inference_topology_v1.prepare_plugin_installation(" in statement:
        return "yoao_inference_topology_v1.prepare_plugin_installation(text)"
    if "yoao_inference_topology_v1.rotate_plugin_auth_token(" in statement:
        return "yoao_inference_topology_v1.rotate_plugin_auth_token(uuid,integer,text,text)"
    if "yoao_inference_topology_v1.plugin_installation(" in statement:
        return "yoao_inference_topology_v1.plugin_installation(uuid)"
    if "yoao_inference_topology_v1.plugin_installations(" in statement:
        return "yoao_inference_topology_v1.plugin_installations()"
    return None


def upgrade() -> None:
    _reject_legacy_local_process_rows()
    _widen_auth_token_preserving_triggers()
    for statement in _statements(
        "0565_fix_plugin_installation_projection_and_token_len.sql"
    ):
        sig = _statement_signature(statement)
        if sig is not None:
            _execute_as_function_owner(sig, statement)
        else:
            op.execute(sa.text(statement))
    _patch_command_plugin(downgrade=False)


def downgrade() -> None:
    _patch_command_plugin(downgrade=True)
    for statement in _statements("0562_inference_plugin_credential_encryption.sql"):
        sig = _statement_signature(statement)
        if sig is not None:
            _execute_as_function_owner(sig, statement)
        else:
            op.execute(sa.text(statement))
