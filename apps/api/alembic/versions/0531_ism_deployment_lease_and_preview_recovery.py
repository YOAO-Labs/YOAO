"""Add ModelDeployment check leases + last_ready isolation and TrainingPreview recovery/force-release."""

from pathlib import Path

from alembic import op
import sqlalchemy as sa

revision = "bo0531"
down_revision = "bo0530"
branch_labels = depends_on = None

_SQL = Path(__file__).resolve().parents[1] / "sql"
_BREAK = "-- aap-statement-break"
_FORWARD = "0531_ism_deployment_lease_and_preview_recovery.sql"
_PREVIOUS = "0531_ism_deployment_lease_and_preview_recovery.previous.sql"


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
