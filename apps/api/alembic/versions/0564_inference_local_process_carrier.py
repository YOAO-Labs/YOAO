"""Allow local_process execution_mode in prepare_plugin_installation."""

from alembic import op
from sqlalchemy import text

revision = "bo0564"
down_revision = "bo0563"
branch_labels = depends_on = None


def _patch_prepare_plugin(*, downgrade: bool) -> None:
    bind = op.get_bind()
    signature = "yoao_inference_topology_v1.prepare_plugin_installation(text)"
    definition, schema, owner, can_create = bind.execute(
        text(
            "SELECT pg_catalog.pg_get_functiondef(p.oid), p.pronamespace::regnamespace::text, "
            "pg_catalog.pg_get_userbyid(p.proowner), "
            "pg_catalog.has_schema_privilege(p.proowner, p.pronamespace, 'CREATE') "
            "FROM pg_catalog.pg_proc p WHERE p.oid = CAST(:signature AS regprocedure)"
        ),
        {"signature": signature},
    ).one()
    before = "IF exec_mode NOT IN ('container','direct')"
    after = "IF exec_mode NOT IN ('container','direct','local_process')"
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
    _patch_prepare_plugin(downgrade=False)


def downgrade() -> None:
    _patch_prepare_plugin(downgrade=True)
