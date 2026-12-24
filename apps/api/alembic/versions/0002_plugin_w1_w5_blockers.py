"""Fix P0-04 personal edition routing admission and P1-06 needs_reauth installation projection."""

from __future__ import annotations

from pathlib import Path

from alembic import op
from sqlalchemy.ext.asyncio import AsyncConnection

revision = "0002"
down_revision = "0001"
branch_labels = depends_on = None

_SQL_PATH = (
    Path(__file__).resolve().parent.parent / "sql" / "0002_plugin_w1_w5_blockers.sql"
)


async def _apply(connection: AsyncConnection) -> None:
    pg = (await connection.get_raw_connection()).driver_connection
    sql = _SQL_PATH.read_text(encoding="utf-8")
    await pg.execute(sql)


def upgrade() -> None:
    op.run_async(_apply)


def downgrade() -> None:
    raise RuntimeError(
        "Forward-only migration 0002 cannot be downgraded; restore a backup."
    )
