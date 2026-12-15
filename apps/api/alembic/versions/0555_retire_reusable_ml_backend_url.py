"""Allow reusing retired plugin endpoint URLs in ml_backend_registry."""

from alembic import op

revision = "bo0555"
down_revision = "bo0554"
branch_labels = depends_on = None


def upgrade() -> None:
    op.execute(
        """
        ALTER TABLE public.ml_backend_registry
            DROP CONSTRAINT IF EXISTS uq_ml_backend_registry_url;
        """
    )
    op.execute(
        """
        ALTER TABLE public.ml_backend_registry
            DROP CONSTRAINT IF EXISTS ml_backend_registry_url_key;
        """
    )
    op.execute(
        """
        DROP INDEX IF EXISTS public.uq_ml_backend_registry_url;
        """
    )
    op.execute(
        """
        CREATE UNIQUE INDEX uq_ml_backend_registry_url
            ON public.ml_backend_registry (url)
            WHERE COALESCE(extra_params -> 'plugin' ->> 'status', '') <> 'retired';
        """
    )


def downgrade() -> None:
    op.execute(
        """
        DROP INDEX IF EXISTS public.uq_ml_backend_registry_url;
        """
    )
    op.execute(
        """
        ALTER TABLE public.ml_backend_registry
            ADD CONSTRAINT uq_ml_backend_registry_url UNIQUE (url);
        """
    )
