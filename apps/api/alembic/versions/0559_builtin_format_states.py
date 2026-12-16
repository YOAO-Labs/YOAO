"""Add builtin_format_states table and owner SQL capabilities for built-in format governance."""

from pathlib import Path

import sqlalchemy as sa
from alembic import op

revision = "bo0559"
down_revision = "bo0558"
branch_labels = depends_on = None

_SQL = Path(__file__).resolve().parents[1] / "sql"
_BREAK = "-- aap-statement-break"


def _execute(statement: str) -> None:
    stripped = statement.strip()
    if not stripped:
        return
    op.execute(
        sa.text(stripped.replace(":", r"\:")).execution_options(no_parameters=True)
    )


def upgrade() -> None:
    sql = _SQL / "0559_builtin_format_states.sql"
    for statement in sql.read_text(encoding="utf-8").split(_BREAK):
        _execute(statement)


def downgrade() -> None:
    for signature in (
        "yoao_labeling_v1.transition_builtin_format_state(jsonb)",
        "yoao_labeling_v1.get_builtin_format_state(text)",
        "yoao_labeling_v1.list_builtin_format_states()",
    ):
        op.execute(f"DROP FUNCTION IF EXISTS {signature}")
    op.drop_table("builtin_format_states", schema="yoao_labeling_v1")
