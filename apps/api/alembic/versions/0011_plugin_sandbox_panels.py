"""Install workbench plugins, bind managed sandbox approvals and verify UV launches."""

from pathlib import Path

from alembic import op
from sqlalchemy.ext.asyncio import AsyncConnection

revision = "0011"
down_revision = "0008"
branch_labels = depends_on = None

_SQL_PATH = (
    Path(__file__).resolve().parent.parent / "sql" / "0011_plugin_sandbox_panels.sql"
)


async def _apply(connection: AsyncConnection) -> None:
    pg = (await connection.get_raw_connection()).driver_connection
    await pg.execute(_SQL_PATH.read_text(encoding="utf-8"))


def upgrade() -> None:
    op.run_async(_apply)


def downgrade() -> None:
    raise RuntimeError(
        "Forward-only migration 0011 cannot be downgraded; restore a backup."
    )
