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
    src, dst = (
        (_NEW_RETIRE_DIGEST, _OLD_RETIRE_DIGEST)
        if downgrade
        else (_OLD_RETIRE_DIGEST, _NEW_RETIRE_DIGEST)
    )
    if src not in definition:
        return
    patched = definition.replace(src, dst)
    quoted_owner = bind.dialect.identifier_preparer.quote(owner)
    quoted_schema = bind.dialect.identifier_preparer.quote(schema)
    if not can_create:
        bind.execute(text(f"GRANT CREATE ON SCHEMA {quoted_schema} TO {quoted_owner}"))
    try:
        bind.execute(text(f"SET LOCAL ROLE {quoted_owner}"))
        bind.execute(text(patched))
    finally:
        bind.execute(text("RESET ROLE"))
        if not can_create:
            bind.execute(
                text(f"REVOKE CREATE ON SCHEMA {quoted_schema} FROM {quoted_owner}")
            )


def upgrade() -> None:
    for statement in _statements(
        "0565_fix_plugin_installation_projection_and_token_len.sql"
    ):
        op.execute(sa.text(statement))
    _patch_command_plugin(downgrade=False)


def downgrade() -> None:
    _patch_command_plugin(downgrade=True)
    for statement in _statements("0562_inference_plugin_credential_encryption.sql"):
        op.execute(sa.text(statement))
