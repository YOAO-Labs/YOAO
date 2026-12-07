"""ISM-03 / ISM-05: Identity account_status and Identity/Learning cross-column CHECK contracts."""

from alembic import op
import sqlalchemy as sa

revision = "bo0528"
down_revision = "bo0527"
branch_labels = depends_on = None


def _execute(statement: str) -> None:
    op.execute(sa.text(statement).execution_options(no_parameters=True))


def upgrade() -> None:
    op.add_column("users", sa.Column("account_status", sa.String(32), nullable=True))

    for stmt in (
        """
        UPDATE public.users
        SET disabled_kind = NULL,
            disabled_at = NULL,
            disabled_by = NULL,
            disabled_reason = NULL
        WHERE is_active IS TRUE
          AND disabled_kind IS NOT NULL
        """,
        """
        UPDATE public.users
        SET disabled_kind = 'historical_unknown'
        WHERE disabled_kind IS NOT NULL
          AND disabled_kind NOT IN (
              'suspended', 'emergency_suspended', 'deleted', 'manual', 'historical_unknown'
          )
        """,
        """
        UPDATE public.users
        SET deactivation_requested_at = NULL,
            deactivation_reason = NULL,
            deactivation_scheduled_at = NULL
        WHERE is_active IS FALSE
          AND disabled_kind = 'deleted'
          AND deactivation_scheduled_at IS NOT NULL
        """,
        """
        UPDATE public.users
        SET account_status = CASE
            WHEN is_active IS TRUE AND deactivation_scheduled_at IS NOT NULL THEN 'pending_deactivation'
            WHEN is_active IS TRUE THEN 'active'
            WHEN disabled_kind = 'deleted' THEN 'deleted'
            WHEN disabled_kind IN ('suspended', 'emergency_suspended') THEN 'suspended'
            ELSE 'disabled'
        END
        """,
        """
        UPDATE public.user_invitations
        SET revoked_at = NULL
        WHERE accepted_at IS NOT NULL
          AND revoked_at IS NOT NULL
        """,
        """
        UPDATE public.training_studies
        SET status = 'active'
        WHERE status IS NULL
           OR status NOT IN (
               'active', 'cancelling', 'cancelled', 'blocked', 'completed', 'budget_exhausted'
           )
        """,
        """
        UPDATE public.training_studies
        SET scheduling = false,
            completed_at = COALESCE(completed_at, last_checked_at, created_at, pg_catalog.now())
        WHERE status IN ('completed', 'budget_exhausted', 'cancelled')
          AND (completed_at IS NULL OR scheduling IS TRUE)
        """,
        """
        UPDATE public.training_studies
        SET scheduling = false,
            completed_at = NULL
        WHERE status = 'blocked'
          AND (scheduling IS TRUE OR completed_at IS NOT NULL)
        """,
        """
        UPDATE public.training_studies
        SET completed_at = NULL
        WHERE status IN ('active', 'cancelling')
          AND completed_at IS NOT NULL
        """,
        """
        UPDATE public.learning_policies
        SET revision = 1
        WHERE revision < 1
        """,
        """
        UPDATE public.learning_policies
        SET state = CASE WHEN enabled IS TRUE THEN 'waiting' ELSE 'disabled' END
        WHERE state IS NULL
           OR state NOT IN (
               'disabled', 'waiting', 'building', 'active', 'suspended',
               'succeeded', 'failed', 'cancelled', 'skipped'
           )
           OR (enabled IS TRUE AND state IN ('disabled', 'suspended'))
           OR (enabled IS FALSE AND state IN ('waiting', 'building', 'active', 'succeeded', 'cancelled', 'skipped'))
        """,
        """
        UPDATE public.learning_triggers
        SET status = 'failed'
        WHERE status IS NULL
           OR status NOT IN (
               'building', 'queued', 'running', 'succeeded', 'failed', 'cancelled', 'skipped'
           )
        """,
        """
        UPDATE public.learning_triggers
        SET changed_samples = GREATEST(changed_samples, 0),
            policy_revision = GREATEST(policy_revision, 1)
        WHERE changed_samples < 0 OR policy_revision < 1
        """,
        """
        UPDATE public.learning_triggers
        SET completed_at = NULL
        WHERE status IN ('building', 'queued', 'running')
          AND completed_at IS NOT NULL
        """,
        """
        UPDATE public.learning_triggers
        SET completed_at = COALESCE(completed_at, created_at, pg_catalog.now())
        WHERE status IN ('succeeded', 'failed', 'cancelled', 'skipped')
          AND completed_at IS NULL
        """,
    ):
        _execute(stmt)

    op.alter_column("users", "account_status", nullable=False)
    op.create_index("ix_users_account_status", "users", ["account_status"])

    _execute(
        """
        CREATE OR REPLACE FUNCTION public.sync_users_account_status()
        RETURNS trigger
        LANGUAGE plpgsql
        SET search_path = pg_catalog, pg_temp
        AS $function$
        BEGIN
            IF TG_OP = 'INSERT' THEN
                IF NEW.account_status IS NULL THEN
                    NEW.account_status := CASE
                        WHEN NEW.is_active IS TRUE AND NEW.deactivation_scheduled_at IS NOT NULL THEN 'pending_deactivation'
                        WHEN NEW.is_active IS TRUE THEN 'active'
                        WHEN NEW.disabled_kind = 'deleted' THEN 'deleted'
                        WHEN NEW.disabled_kind IN ('suspended', 'emergency_suspended') THEN 'suspended'
                        ELSE 'disabled'
                    END;
                END IF;
            ELSIF TG_OP = 'UPDATE' THEN
                IF NEW.account_status IS NOT DISTINCT FROM OLD.account_status
                   AND (
                       NEW.is_active IS DISTINCT FROM OLD.is_active
                       OR NEW.disabled_kind IS DISTINCT FROM OLD.disabled_kind
                       OR NEW.deactivation_scheduled_at IS DISTINCT FROM OLD.deactivation_scheduled_at
                   ) THEN
                    NEW.account_status := CASE
                        WHEN NEW.is_active IS TRUE AND NEW.deactivation_scheduled_at IS NOT NULL THEN 'pending_deactivation'
                        WHEN NEW.is_active IS TRUE THEN 'active'
                        WHEN NEW.disabled_kind = 'deleted' THEN 'deleted'
                        WHEN NEW.disabled_kind IN ('suspended', 'emergency_suspended') THEN 'suspended'
                        ELSE 'disabled'
                    END;
                END IF;
            END IF;
            RETURN NEW;
        END;
        $function$
        """
    )
    _execute(
        """
        CREATE TRIGGER trg_users_sync_account_status
        BEFORE INSERT OR UPDATE ON public.users
        FOR EACH ROW
        EXECUTE FUNCTION public.sync_users_account_status()
        """
    )

    op.create_check_constraint(
        "ck_users_account_status",
        "users",
        "account_status IN ('active', 'pending_deactivation', 'suspended', 'disabled', 'deleted')",
    )
    op.create_check_constraint(
        "ck_users_disabled_kind",
        "users",
        "disabled_kind IS NULL OR disabled_kind IN ("
        "'suspended', 'emergency_suspended', 'deleted', 'manual', 'historical_unknown')",
    )
    op.create_check_constraint(
        "ck_users_account_status_binding",
        "users",
        "(account_status = 'active' AND is_active IS TRUE AND disabled_kind IS NULL AND deactivation_scheduled_at IS NULL) "
        "OR (account_status = 'pending_deactivation' AND is_active IS TRUE AND disabled_kind IS NULL AND deactivation_scheduled_at IS NOT NULL) "
        "OR (account_status = 'suspended' AND is_active IS FALSE AND disabled_kind IN ('suspended', 'emergency_suspended')) "
        "OR (account_status = 'disabled' AND is_active IS FALSE AND (disabled_kind IS NULL OR disabled_kind IN ('manual', 'historical_unknown'))) "
        "OR (account_status = 'deleted' AND is_active IS FALSE AND disabled_kind = 'deleted' AND deactivation_scheduled_at IS NULL)",
    )

    op.create_check_constraint(
        "ck_user_invitations_outcome_exclusive",
        "user_invitations",
        "NOT (accepted_at IS NOT NULL AND revoked_at IS NOT NULL)",
    )

    op.create_check_constraint(
        "ck_training_studies_status",
        "training_studies",
        "status IN ('active', 'cancelling', 'cancelled', 'blocked', 'completed', 'budget_exhausted')",
    )
    op.create_check_constraint(
        "ck_training_studies_lifecycle",
        "training_studies",
        "(status IN ('completed', 'budget_exhausted', 'cancelled') AND completed_at IS NOT NULL AND scheduling IS FALSE) "
        "OR (status = 'blocked' AND scheduling IS FALSE AND completed_at IS NULL) "
        "OR (status IN ('active', 'cancelling') AND completed_at IS NULL)",
    )

    op.create_check_constraint(
        "ck_learning_policies_revision",
        "learning_policies",
        "revision >= 1",
    )
    op.create_check_constraint(
        "ck_learning_policies_state",
        "learning_policies",
        "state IN ('disabled', 'waiting', 'building', 'active', 'suspended', 'succeeded', 'failed', 'cancelled', 'skipped')",
    )
    op.create_check_constraint(
        "ck_learning_policies_enabled_state",
        "learning_policies",
        "(enabled IS TRUE AND state IN ('waiting', 'building', 'active', 'succeeded', 'failed', 'cancelled', 'skipped')) "
        "OR (enabled IS FALSE AND state IN ('disabled', 'suspended', 'failed'))",
    )

    op.create_check_constraint(
        "ck_learning_triggers_status",
        "learning_triggers",
        "status IN ('building', 'queued', 'running', 'succeeded', 'failed', 'cancelled', 'skipped')",
    )
    op.create_check_constraint(
        "ck_learning_triggers_counts",
        "learning_triggers",
        "changed_samples >= 0 AND policy_revision >= 1",
    )
    op.create_check_constraint(
        "ck_learning_triggers_lifecycle",
        "learning_triggers",
        "(status IN ('building', 'queued', 'running') AND completed_at IS NULL) "
        "OR (status IN ('succeeded', 'failed', 'cancelled', 'skipped') AND completed_at IS NOT NULL)",
    )


def downgrade() -> None:
    op.drop_constraint(
        "ck_learning_triggers_lifecycle", "learning_triggers", type_="check"
    )
    op.drop_constraint(
        "ck_learning_triggers_counts", "learning_triggers", type_="check"
    )
    op.drop_constraint(
        "ck_learning_triggers_status", "learning_triggers", type_="check"
    )

    op.drop_constraint(
        "ck_learning_policies_enabled_state", "learning_policies", type_="check"
    )
    op.drop_constraint("ck_learning_policies_state", "learning_policies", type_="check")
    op.drop_constraint(
        "ck_learning_policies_revision", "learning_policies", type_="check"
    )

    op.drop_constraint(
        "ck_training_studies_lifecycle", "training_studies", type_="check"
    )
    op.drop_constraint("ck_training_studies_status", "training_studies", type_="check")

    op.drop_constraint(
        "ck_user_invitations_outcome_exclusive", "user_invitations", type_="check"
    )

    op.drop_constraint("ck_users_account_status_binding", "users", type_="check")
    op.drop_constraint("ck_users_disabled_kind", "users", type_="check")
    op.drop_constraint("ck_users_account_status", "users", type_="check")

    _execute("DROP TRIGGER IF EXISTS trg_users_sync_account_status ON public.users")
    _execute("DROP FUNCTION IF EXISTS public.sync_users_account_status()")
    op.drop_index("ix_users_account_status", table_name="users")
    op.drop_column("users", "account_status")
