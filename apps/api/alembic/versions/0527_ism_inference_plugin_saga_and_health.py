"""ISM-04: Explicit inference plugin activation saga state and health error reset."""

from pathlib import Path

from alembic import op
import sqlalchemy as sa
from sqlalchemy.dialects.postgresql import JSONB

revision = "bo0527"
down_revision = "bo0526"
branch_labels = depends_on = None

_SQL_DIR = Path(__file__).resolve().parents[1] / "sql"


def _statements(filename: str) -> list[str]:
    return [
        statement.strip()
        for statement in (_SQL_DIR / filename)
        .read_text(encoding="utf-8")
        .split("-- aap-statement-break")
        if statement.strip()
    ]


def _execute(statement: str) -> None:
    op.execute(sa.text(statement).execution_options(no_parameters=True))


def upgrade() -> None:
    op.add_column(
        "ml_backend_registry",
        sa.Column("plugin_activation_phase", sa.String(32), nullable=True),
    )
    op.add_column(
        "ml_backend_registry",
        sa.Column("plugin_activation_context", JSONB, nullable=True),
    )

    for stmt in (
        """
        UPDATE public.ml_backend_registry
        SET state = 'disconnected'
        WHERE state IS NULL
           OR state NOT IN ('connected', 'disconnected', 'error', 'predicting')
        """,
        """
        UPDATE public.ml_backend_registry
        SET error_message = NULL
        WHERE state = 'connected'
          AND error_message IS NOT NULL
        """,
        """
        UPDATE public.ml_backend_registry
        SET plugin_activation_phase = CASE
                WHEN extra_params #>> '{plugin,status}' = 'active' THEN 'active'
                WHEN extra_params #>> '{plugin,status}' IN ('prepared', 'disabled')
                     AND jsonb_typeof(extra_params #> '{plugin_lifecycle,qualification}') = 'object'
                THEN 'qualification_approved'
                WHEN extra_params #>> '{plugin,status}' IN ('prepared', 'disabled')
                     AND jsonb_typeof(extra_params #> '{plugin_lifecycle,launch}') = 'object'
                THEN 'launch_recorded'
                ELSE 'idle'
            END
        WHERE extra_params ? 'plugin'
        """,
    ):
        _execute(stmt)

    op.create_check_constraint(
        "ck_ml_backend_registry_state",
        "ml_backend_registry",
        "state IN ('connected', 'disconnected', 'error', 'predicting')",
    )
    op.create_check_constraint(
        "ck_ml_backend_registry_connected_clean",
        "ml_backend_registry",
        "state <> 'connected' OR error_message IS NULL",
    )
    op.create_check_constraint(
        "ck_ml_backend_registry_plugin_activation_phase",
        "ml_backend_registry",
        "plugin_activation_phase IS NULL OR plugin_activation_phase IN ("
        "'idle', 'launch_recorded', 'endpoint_observed', 'qualification_approved', "
        "'routing_authorized', 'routing_reconciled', 'gpu_activated', 'active')",
    )

    for statement in _statements("0527_ism_inference_plugin_saga_and_health.sql"):
        _execute(statement)


def downgrade() -> None:
    for statement in _statements(
        "0527_ism_inference_plugin_saga_and_health.previous.sql"
    ):
        _execute(statement)

    op.drop_constraint(
        "ck_ml_backend_registry_plugin_activation_phase",
        "ml_backend_registry",
        type_="check",
    )
    op.drop_constraint(
        "ck_ml_backend_registry_connected_clean",
        "ml_backend_registry",
        type_="check",
    )
    op.drop_constraint(
        "ck_ml_backend_registry_state",
        "ml_backend_registry",
        type_="check",
    )
    op.drop_column("ml_backend_registry", "plugin_activation_context")
    op.drop_column("ml_backend_registry", "plugin_activation_phase")
