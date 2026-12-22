"""W4 paired remote compute nodes, encrypted Ed25519 keys, and unpair revocation lifecycle."""

from __future__ import annotations

from pathlib import Path
from typing import Sequence, Union

from alembic import op
from sqlalchemy import text

revision: str = "bo0580"
down_revision: Union[str, Sequence[str], None] = "bo0579"
branch_labels: Union[str, Sequence[str], None] = None
depends_on: Union[str, Sequence[str], None] = None

_SQL_PATH = (
    Path(__file__).resolve().parents[1] / "sql" / "0580_w4_paired_remote_nodes.sql"
)


def upgrade() -> None:
    sql_text = _SQL_PATH.read_text(encoding="utf-8")
    for statement in sql_text.split("-- aap-statement-break"):
        stmt = statement.strip()
        if stmt:
            op.execute(text(stmt))


def downgrade() -> None:
    raise NotImplementedError("W4 paired remote nodes migration is forward-only")
