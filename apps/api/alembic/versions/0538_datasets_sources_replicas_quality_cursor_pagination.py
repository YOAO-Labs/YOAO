"""Add keyset cursor pagination SQL functions and composite indexes for datasets, directory sources, reference replicas, and quality.

Revision ID: bo0538
Revises: bo0537
Create Date: 2026-12-07
"""

from __future__ import annotations

from pathlib import Path

from alembic import op

revision = "bo0538"
down_revision = "bo0537"
branch_labels = None
depends_on = None

_SQL_DIR = Path(__file__).resolve().parents[1] / "sql"
_SQL_FILES = ("0538_datasets_sources_replicas_quality_cursor_pagination.sql",)
_PREVIOUS_SQL_FILES = (
    "0538_datasets_sources_replicas_quality_cursor_pagination.previous.sql",
)


def _execute_sql_files(files: tuple[str, ...]) -> None:
    for filename in files:
        sql = (_SQL_DIR / filename).read_text(encoding="utf-8")
        for statement in sql.split("-- aap-statement-break"):
            cleaned = statement.strip()
            if cleaned:
                op.execute(cleaned)


def upgrade() -> None:
    _execute_sql_files(_SQL_FILES)


def downgrade() -> None:
    _execute_sql_files(_PREVIOUS_SQL_FILES)
