"""Add SiteAgentCommand relay_epoch, RETURNING received_bytes, relay requeue, and CHECK contracts."""

from pathlib import Path

from alembic import op
import sqlalchemy as sa

revision = "bo0530"
down_revision = "bo0529"
branch_labels = depends_on = None

_SQL = Path(__file__).resolve().parents[1] / "sql"
_BREAK = "-- aap-statement-break"
_FORWARD = "0530_ism_site_agent_relay_and_checks.sql"
_PREVIOUS = "0530_ism_site_agent_relay_and_checks.previous.sql"


def _execute(statement: str) -> None:
    op.execute(
        sa.text(statement.replace(":", r"\:")).execution_options(no_parameters=True)
    )


def _statements(filename: str) -> list[str]:
    return [
        statement.strip()
        for statement in (_SQL / filename).read_text(encoding="utf-8").split(_BREAK)
        if statement.strip()
    ]


def upgrade() -> None:
    for statement in _statements(_FORWARD):
        _execute(statement)


def downgrade() -> None:
    for statement in _statements(_PREVIOUS):
        _execute(statement)
