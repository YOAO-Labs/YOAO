"""Settle ordinary batch cancellation from committed execution receipts."""

from contextlib import contextmanager
from pathlib import Path

from alembic import op
from sqlalchemy import text

revision = "bo0542"
down_revision = "bo0541"
branch_labels = depends_on = None

_SQL = Path(__file__).resolve().parents[1] / "sql"


@contextmanager
def _routine_ddl():
    bind = op.get_bind()
    grants = []
    for routine in (
        "yoao_jobs_v1._batch_result_terminal_job_trigger()",
        "yoao_assets_v1.read_accepted_image_input_manifest(uuid,uuid,uuid)",
    ):
        schema, owner, can_create = bind.execute(
            text(
                "SELECT p.pronamespace::regnamespace::text, pg_get_userbyid(p.proowner), "
                "has_schema_privilege(p.proowner, p.pronamespace, 'CREATE') "
                "FROM pg_proc AS p WHERE oid = CAST(:routine AS regprocedure)"
            ),
            {"routine": routine},
        ).one()
        if not can_create:
            target = f"{schema} TO {bind.dialect.identifier_preparer.quote(owner)}"
            bind.exec_driver_sql(f"GRANT CREATE ON SCHEMA {target}")
            grants.append((schema, owner))
    yield
    for schema, owner in grants:
        bind.exec_driver_sql(
            f"REVOKE CREATE ON SCHEMA {schema} FROM {bind.dialect.identifier_preparer.quote(owner)}"
        )


def _execute(filename: str) -> None:
    sql = (_SQL / filename).read_text(encoding="utf-8")
    for statement in sql.split("-- aap-statement-break"):
        if statement.strip():
            op.get_bind().exec_driver_sql(statement)


def upgrade() -> None:
    with _routine_ddl():
        _execute("0542_cancelled_batch_result.sql")


def downgrade() -> None:
    with _routine_ddl():
        op.execute(
            "DROP TRIGGER trg_batch_result_cancelled_summary ON public.async_jobs"
        )
        op.execute("DROP FUNCTION yoao_jobs_v1._settle_cancelled_batch_result()")
        op.execute(
            "DROP FUNCTION yoao_assets_v1._batch_result_admitted_count(uuid,uuid,uuid,jsonb)"
        )
        _execute("0542_cancelled_batch_result.previous.sql")
