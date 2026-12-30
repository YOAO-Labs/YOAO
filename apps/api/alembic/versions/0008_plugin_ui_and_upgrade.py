"""Isolate plugin upgrades, persist proposals and authorize read-only panel RPCs."""

from pathlib import Path

from alembic import op
from sqlalchemy.ext.asyncio import AsyncConnection

revision = "0008"
down_revision = "0004"
branch_labels = depends_on = None

_SQL_PATH = (
    Path(__file__).resolve().parent.parent / "sql" / "0008_plugin_ui_and_upgrade.sql"
)


async def _apply(connection: AsyncConnection) -> None:
    pg = (await connection.get_raw_connection()).driver_connection
    await pg.execute(_SQL_PATH.read_text(encoding="utf-8"))


def upgrade() -> None:
    op.run_async(_apply)


def downgrade() -> None:
    raise RuntimeError(
        "Forward-only migration 0008 cannot be downgraded; restore a backup."
    )
