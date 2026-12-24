"""Add content-addressed plugin icon store, artifact-bound icon_url columns, and migrate legacy icon_data_url."""

from __future__ import annotations

from pathlib import Path

from alembic import op
from sqlalchemy.ext.asyncio import AsyncConnection

from app.services.plugin_icon_store import migrate_db_legacy_plugin_icons

revision = "0003"
down_revision = "0002"
branch_labels = depends_on = None

_SQL_PATH = Path(__file__).resolve().parent.parent / "sql" / "0003_plugin_icons.sql"


async def _apply(connection: AsyncConnection) -> None:
    pg = (await connection.get_raw_connection()).driver_connection
    sql = _SQL_PATH.read_text(encoding="utf-8")
    await pg.execute(sql)
    await migrate_db_legacy_plugin_icons(connection)


def upgrade() -> None:
    op.run_async(_apply)


def downgrade() -> None:
    raise RuntimeError(
        "Forward-only migration 0003 cannot be downgraded; restore a backup."
    )
