"""Isolate plugin icon cross-module reference checks behind owning module predicates."""

from __future__ import annotations

from pathlib import Path

from alembic import op
from sqlalchemy.ext.asyncio import AsyncConnection

revision = "0004"
down_revision = "0003"
branch_labels = depends_on = None

_SQL_PATH = (
    Path(__file__).resolve().parent.parent
    / "sql"
    / "0004_plugin_icon_owner_boundaries.sql"
)


async def _apply(connection: AsyncConnection) -> None:
    pg = (await connection.get_raw_connection()).driver_connection
    sql = _SQL_PATH.read_text(encoding="utf-8")
    await pg.execute(sql)


def upgrade() -> None:
    op.run_async(_apply)


def downgrade() -> None:
    raise RuntimeError(
        "Forward-only migration 0004 cannot be downgraded; restore a backup."
    )
