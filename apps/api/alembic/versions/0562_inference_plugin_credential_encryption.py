"""Encrypt inference plugin auth tokens at rest and compare idempotency by digest."""

from pathlib import Path

from alembic import op
import sqlalchemy as sa
from sqlalchemy import text

revision = "bo0562"
down_revision = "bo0561"
branch_labels = depends_on = None

_SQL_DIR = Path(__file__).resolve().parents[1] / "sql"
_OLD_RETIRE_EXPR_R = (
    "CASE WHEN status='retired' AND r.auth_token IS NOT NULL "
    "THEN 'retired-sha256:' || encode(sha256(convert_to(r.auth_token,'UTF8')),'hex') "
    "ELSE r.auth_token END"
)
_NEW_RETIRE_EXPR_R = (
    "CASE WHEN status='retired' AND r.auth_token IS NOT NULL "
    "THEN 'retired-sha256:' || coalesce(NULLIF(i->>'auth_token_sha256',''), "
    "encode(sha256(convert_to(r.auth_token,'UTF8')),'hex')) "
    "ELSE r.auth_token END"
)
_OLD_RETIRE_EXPR_COL = (
    "auth_token=CASE WHEN status='retired' AND auth_token IS NOT NULL\n"
    "            THEN 'retired-sha256:' || encode(sha256(convert_to(auth_token,'UTF8')),'hex')\n"
    "            ELSE auth_token END"
)
_NEW_RETIRE_EXPR_COL = (
    "auth_token=CASE WHEN status='retired' AND auth_token IS NOT NULL\n"
    "            THEN 'retired-sha256:' || coalesce(NULLIF(i->>'auth_token_sha256',''), "
    "encode(sha256(convert_to(auth_token,'UTF8')),'hex'))\n"
    "            ELSE auth_token END"
)


def _statements(filename: str) -> list[str]:
    return [
        statement.strip()
        for statement in (_SQL_DIR / filename)
        .read_text(encoding="utf-8")
        .split("-- aap-statement-break")
        if statement.strip()
    ]


def _patch_command_plugin(*, downgrade: bool) -> None:
    bind = op.get_bind()
    signature = (
        "yoao_inference_topology_v1.command_plugin_installation(uuid,integer,text,text)"
    )
    definition, schema, owner, can_create = bind.execute(
        text(
            "SELECT pg_catalog.pg_get_functiondef(p.oid), p.pronamespace::regnamespace::text, "
            "pg_catalog.pg_get_userbyid(p.proowner), "
            "pg_catalog.has_schema_privilege(p.proowner, p.pronamespace, 'CREATE') "
            "FROM pg_catalog.pg_proc p WHERE p.oid = CAST(:signature AS regprocedure)"
        ),
        {"signature": signature},
    ).one()
    replacements = (
        (_OLD_RETIRE_EXPR_R, _NEW_RETIRE_EXPR_R),
        (_OLD_RETIRE_EXPR_COL, _NEW_RETIRE_EXPR_COL),
    )
    for before, after in replacements:
        if downgrade:
            before, after = after, before
        if before in definition:
            definition = definition.replace(before, after, 1)
    owner = bind.dialect.identifier_preparer.quote(owner)
    if not can_create:
        bind.exec_driver_sql(f"GRANT CREATE ON SCHEMA {schema} TO {owner}")
    bind.exec_driver_sql(definition)
    if not can_create:
        bind.exec_driver_sql(f"REVOKE CREATE ON SCHEMA {schema} FROM {owner}")


def upgrade() -> None:
    for statement in _statements("0562_inference_plugin_credential_encryption.sql"):
        op.execute(sa.text(statement).execution_options(no_parameters=True))
    _patch_command_plugin(downgrade=False)


def downgrade() -> None:
    _patch_command_plugin(downgrade=True)
    op.execute(
        sa.text(
            "DROP FUNCTION IF EXISTS yoao_inference_topology_v1.rotate_plugin_auth_token(uuid,integer,text,text)"
        )
    )
    for statement in _statements("0513_inference_plugin_direct_mode.sql")[:1]:
        op.execute(sa.text(statement).execution_options(no_parameters=True))
