"""Create platform-shared custom_plugin_catalog_entries store and SECURITY DEFINER routines."""

from __future__ import annotations

from pathlib import Path

import sqlalchemy as sa
from alembic import op

revision = "bo0574"
down_revision = "bo0573"
branch_labels = depends_on = None

_SQL = Path(__file__).resolve().parents[1] / "sql"
_BREAK = "-- aap-statement-break"

_REFERENCE_ROUTINE = "yoao_settings_v1.runtime_knob(text)"
_NEW_PUBLIC_ROUTINES = (
    "yoao_settings_v1.list_custom_plugin_catalog_entries()",
    "yoao_settings_v1.get_custom_plugin_catalog_entry(text)",
    "yoao_settings_v1.upsert_custom_plugin_catalog_entry(jsonb)",
    "yoao_settings_v1.delete_custom_plugin_catalog_entry(text, integer)",
)
_ALL_NEW_ROUTINES = (
    "yoao_settings_v1._custom_catalog_projection(yoao_settings_v1.custom_plugin_catalog_entries)",
    *_NEW_PUBLIC_ROUTINES,
)


def _ident(name: str) -> str:
    return '"' + name.replace('"', '""') + '"'


def _routine_owner_and_grantees(
    bind: sa.Connection, signature: str
) -> tuple[str | None, tuple[str, ...]]:
    row = (
        bind.execute(
            sa.text(
                """
            SELECT
                pg_catalog.pg_get_userbyid(p.proowner) AS owner_name,
                COALESCE(
                    ARRAY(
                        SELECT DISTINCT pg_catalog.pg_get_userbyid(acl.grantee)
                        FROM pg_catalog.aclexplode(p.proacl) AS acl
                        WHERE acl.privilege_type = 'EXECUTE'
                          AND acl.grantee <> 0
                    ),
                    ARRAY[]::text[]
                ) AS grantees
            FROM pg_catalog.pg_proc p
            WHERE p.oid = pg_catalog.to_regprocedure(:sig)
            """
            ),
            {"sig": signature},
        )
        .mappings()
        .first()
    )
    if row is None:
        return None, ()
    return str(row["owner_name"]), tuple(str(g) for g in (row["grantees"] or ()))


def _run_sql_script(filename: str) -> None:
    sql_text = (_SQL / filename).read_text(encoding="utf-8")
    for statement in sql_text.split(_BREAK):
        cleaned = statement.strip()
        if cleaned:
            op.execute(cleaned)


def upgrade() -> None:
    bind = op.get_bind()
    owner_name, grantees = _routine_owner_and_grantees(bind, _REFERENCE_ROUTINE)

    _run_sql_script("0574_custom_plugin_catalog.sql")

    if owner_name:
        op.execute(
            f"ALTER TABLE yoao_settings_v1.custom_plugin_catalog_entries OWNER TO {_ident(owner_name)}"
        )
        for sig in _ALL_NEW_ROUTINES:
            op.execute(f"ALTER FUNCTION {sig} OWNER TO {_ident(owner_name)}")

    for grantee in grantees:
        if grantee == owner_name:
            continue
        for sig in _NEW_PUBLIC_ROUTINES:
            op.execute(f"GRANT EXECUTE ON FUNCTION {sig} TO {_ident(grantee)}")


def downgrade() -> None:
    for sig in reversed(_ALL_NEW_ROUTINES):
        op.execute(f"DROP FUNCTION IF EXISTS {sig}")
    op.execute("DROP TABLE IF EXISTS yoao_settings_v1.custom_plugin_catalog_entries")
