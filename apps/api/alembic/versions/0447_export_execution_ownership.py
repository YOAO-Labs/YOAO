"""Bind Jobs publication and Export execution to independent owners."""

from pathlib import Path

from alembic import op
import sqlalchemy as sa

revision = "bo0447"
down_revision = "bo0446"
branch_labels = depends_on = None


def _execute_source(source: str) -> None:
    for statement in source.split("-- aap-statement-break"):
        if statement.strip():
            op.execute(
                sa.text(statement.strip().replace(":", r"\:")).execution_options(
                    no_parameters=True
                )
            )


def _execute(name: str) -> None:
    _execute_source(
        (Path(__file__).resolve().parents[1] / "sql" / name).read_text(encoding="utf-8")
    )


def upgrade() -> None:
    _execute("0447_jobs_publication_execution.sql")
    _execute("0447_jobs_fixture_media_publication.sql")
    _execute("0447_export_execution.sql")
    _execute("0447_export_fixture_rebind.sql")


def downgrade() -> None:
    raise RuntimeError("Cannot discard saved export execution or publication evidence")
