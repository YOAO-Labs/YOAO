"""Squashed baseline schema through revision bo0540."""

from __future__ import annotations

from pathlib import Path

from alembic import op

revision = "bo0540"
down_revision = None
branch_labels = None
depends_on = None

_SQL_DIR = Path(__file__).resolve().parents[1] / "sql"


def upgrade() -> None:
    sql = "\n".join(
        path.read_text(encoding="utf-8")
        for path in sorted(_SQL_DIR.glob("bo0540_baseline_*.sql"))
    )
    dbapi_conn = op.get_bind().connection
    dbapi_conn.await_(dbapi_conn.driver_connection.execute(sql))


def downgrade() -> None:
    raise NotImplementedError("Baseline schema downgrade is not supported")
