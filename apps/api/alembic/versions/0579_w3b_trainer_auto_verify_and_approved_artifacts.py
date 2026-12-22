"""W3b trainer auto-verification, approved local artifacts, and trial identity binding."""

from __future__ import annotations

from pathlib import Path
from typing import Sequence, Union

from alembic import op
from sqlalchemy import text

revision: str = "bo0579"
down_revision: Union[str, Sequence[str], None] = "bo0578"
branch_labels: Union[str, Sequence[str], None] = None
depends_on: Union[str, Sequence[str], None] = None

_SQL_PATH = (
    Path(__file__).resolve().parents[1]
    / "sql"
    / "0579_w3b_trainer_auto_verify_and_approved_artifacts.sql"
)


def upgrade() -> None:
    sql_text = _SQL_PATH.read_text(encoding="utf-8")
    for statement in sql_text.split("-- aap-statement-break"):
        stmt = statement.strip()
        if stmt:
            op.execute(text(stmt))


def downgrade() -> None:
    raise NotImplementedError("W3b trainer auto-verification migration is forward-only")
