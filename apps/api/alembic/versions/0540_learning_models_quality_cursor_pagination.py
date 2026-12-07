"""Add keyset cursor pagination SQL functions and composite indexes for learning, models, and point cloud quality.

Revision ID: bo0540
Revises: bo0539
Create Date: 2026-12-07
"""

from __future__ import annotations

from pathlib import Path

from alembic import op

revision = "bo0540"
down_revision = "bo0539"
branch_labels = None
depends_on = None

_SQL_DIR = Path(__file__).resolve().parents[1] / "sql"
_SQL_FILES = ("0540_learning_models_quality_cursor_pagination.sql",)
_PREVIOUS_SQL_FILES = ("0540_learning_models_quality_cursor_pagination.previous.sql",)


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
