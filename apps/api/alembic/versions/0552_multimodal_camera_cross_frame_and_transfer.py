"""Support camera 2D cross-frame propagation, interpolation, and transfer import."""

from contextlib import contextmanager
from pathlib import Path

from alembic import op
from sqlalchemy import text

revision = "bo0552"
down_revision = "bo0551"
branch_labels = depends_on = None

_SQL = Path(__file__).resolve().parents[1] / "sql"
_ROUTINES = (
    "yoao_labeling_v1.cross_frame_write_command(jsonb)",
    "yoao_labeling_v1.annotation_transfer_command(jsonb)",
)


@contextmanager
def _routine_ddl():
    bind = op.get_bind()
    grants: list[tuple[str, str]] = []
    seen: set[tuple[str, str]] = set()
    for routine in _ROUTINES:
        schema, owner, can_create = bind.execute(
            text(
                "SELECT p.pronamespace::regnamespace::text, pg_get_userbyid(p.proowner), "
                "has_schema_privilege(p.proowner, p.pronamespace, 'CREATE') "
                "FROM pg_proc AS p WHERE oid = CAST(:routine AS regprocedure)"
            ),
            {"routine": routine},
        ).one()
        key = (schema, owner)
        if not can_create and key not in seen:
            target = f"{schema} TO {bind.dialect.identifier_preparer.quote(owner)}"
            bind.exec_driver_sql(f"GRANT CREATE ON SCHEMA {target}")
            grants.append(key)
            seen.add(key)
    try:
        yield
    finally:
        for schema, owner in grants:
            target = f"{schema} FROM {bind.dialect.identifier_preparer.quote(owner)}"
            bind.exec_driver_sql(f"REVOKE CREATE ON SCHEMA {target}")


def _execute(filename: str) -> None:
    sql = (_SQL / filename).read_text(encoding="utf-8")
    for statement in sql.split("-- aap-statement-break"):
        if statement.strip():
            op.get_bind().exec_driver_sql(statement)


def upgrade() -> None:
    with _routine_ddl():
        _execute("0552_multimodal_camera_cross_frame_and_transfer.sql")


def downgrade() -> None:
    with _routine_ddl():
        _execute("0552_multimodal_camera_cross_frame_and_transfer.previous.sql")
