"""Add keyset cursor pagination SQL function and composite indexes for tasks, data-manager, bug reports, preannotate, failed predictions, and performance.

Revision ID: bo0537
Revises: bo0536
Create Date: 2026-12-07
"""

from __future__ import annotations

from pathlib import Path

from alembic import op

revision = "bo0537"
down_revision = "bo0536"
branch_labels = None
depends_on = None

_SQL_DIR = Path(__file__).resolve().parents[1] / "sql"
_SQL_FILES = ("0537_tasks_dm_bugs_perf_cursor_pagination.sql",)
_PREVIOUS_SQL_FILES = ("0537_tasks_dm_bugs_perf_cursor_pagination.previous.sql",)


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
