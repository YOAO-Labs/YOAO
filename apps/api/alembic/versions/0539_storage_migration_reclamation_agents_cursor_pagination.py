"""Add keyset cursor pagination SQL functions and composite indexes for storage, migrations, reclamation, and site agents.

Revision ID: bo0539
Revises: bo0538
Create Date: 2026-12-07
"""

from __future__ import annotations

from pathlib import Path

from alembic import op

revision = "bo0539"
down_revision = "bo0538"
branch_labels = None
depends_on = None

_SQL_DIR = Path(__file__).resolve().parents[1] / "sql"
_SQL_FILES = ("0539_storage_migration_reclamation_agents_cursor_pagination.sql",)
_PREVIOUS_SQL_FILES = (
    "0539_storage_migration_reclamation_agents_cursor_pagination.previous.sql",
)


def _execute_sql_files(files: tuple[str, ...]) -> None:
    bind = op.get_bind()
    for filename in files:
        sql = (_SQL_DIR / filename).read_text(encoding="utf-8")
        for statement in sql.split("-- aap-statement-break"):
            cleaned = statement.strip()
            if cleaned:
                bind.exec_driver_sql(cleaned)


def upgrade() -> None:
    _execute_sql_files(_SQL_FILES)


def downgrade() -> None:
    _execute_sql_files(_PREVIOUS_SQL_FILES)
