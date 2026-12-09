"""Count annotations across all media in scene timeline summaries."""

from contextlib import contextmanager
from pathlib import Path

from alembic import op
from sqlalchemy import text

revision = "bo0543"
down_revision = "bo0542"
branch_labels = depends_on = None

_SQL = Path(__file__).resolve().parents[1] / "sql"
_ROUTINE = "aap_labeling_v1.scene_read_query(jsonb)"


@contextmanager
def _routine_ddl():
    bind = op.get_bind()
    schema, owner, can_create = bind.execute(
        text(
            "SELECT p.pronamespace::regnamespace::text, pg_get_userbyid(p.proowner), "
            "has_schema_privilege(p.proowner, p.pronamespace, 'CREATE') "
            "FROM pg_proc AS p WHERE oid = CAST(:routine AS regprocedure)"
        ),
        {"routine": _ROUTINE},
    ).one()
    granted = False
    if not can_create:
        target = f"{schema} TO {bind.dialect.identifier_preparer.quote(owner)}"
        bind.exec_driver_sql(f"GRANT CREATE ON SCHEMA {target}")
        granted = True
    try:
        yield
    finally:
        if granted:
            target = f"{schema} FROM {bind.dialect.identifier_preparer.quote(owner)}"
            bind.exec_driver_sql(f"REVOKE CREATE ON SCHEMA {target}")


def upgrade() -> None:
    sql = (_SQL / "0543_scene_timeline_multimodal_summaries.sql").read_text(
        encoding="utf-8"
    )
    with _routine_ddl():
        op.get_bind().exec_driver_sql(sql)


def downgrade() -> None:
    lines = (
        (_SQL / "0349_labeling_scene_read.sql").read_text(encoding="utf-8").splitlines()
    )
    sql = "\n".join(lines[104:1031]).replace(
        "CREATE FUNCTION aap_labeling_v1.scene_read_query(p_request jsonb)",
        "CREATE OR REPLACE FUNCTION aap_labeling_v1.scene_read_query(p_request jsonb)",
        1,
    )
    with _routine_ddl():
        op.get_bind().exec_driver_sql(sql)
