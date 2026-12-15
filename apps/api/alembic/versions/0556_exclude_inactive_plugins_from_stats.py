"""Exclude inactive plugin installations from inference endpoint stats and catalog."""

from alembic import op

revision = "bo0556"
down_revision = "bo0555"
branch_labels = depends_on = None


def upgrade() -> None:
    op.execute(
        """
        CREATE OR REPLACE FUNCTION yoao_inference_backend_endpoint_v1.stats_endpoint_rows()
         RETURNS SETOF jsonb
         LANGUAGE sql
         STABLE SECURITY DEFINER
         SET search_path TO 'pg_catalog', 'pg_temp'
         SET "TimeZone" TO 'UTC'
         SET "DateStyle" TO 'ISO, YMD'
         SET extra_float_digits TO '3'
        AS $function$
            SELECT pg_catalog.jsonb_build_object(
                'registry_id', registry.id,
                'name', registry.name,
                'url', registry.url,
                'state', registry.state,
                'source', registry.source,
                'is_interactive', registry.is_interactive,
                'health_meta', registry.health_meta,
                'created_at', registry.created_at
            )
            FROM public.ml_backend_registry AS registry
            WHERE registry.state <> 'disconnected'
              AND COALESCE(registry.extra_params -> 'plugin' ->> 'status', '')
                  NOT IN ('retired', 'prepared', 'disabled')
            ORDER BY registry.created_at ASC, registry.id ASC
        $function$;
        """
    )
    op.execute(
        """
        REVOKE ALL ON FUNCTION yoao_inference_backend_endpoint_v1.stats_endpoint_rows() FROM PUBLIC;
        """
    )
    op.execute(
        """
        CREATE OR REPLACE FUNCTION yoao_inference_backend_endpoint_v1.catalog_endpoint_rows()
         RETURNS SETOF jsonb
         LANGUAGE sql
         STABLE SECURITY DEFINER
         SET search_path TO 'pg_catalog', 'pg_temp'
         SET "TimeZone" TO 'UTC'
         SET "DateStyle" TO 'ISO, YMD'
         SET extra_float_digits TO '3'
        AS $function$
            SELECT pg_catalog.jsonb_build_object(
                'registry_id', registry.id,
                'name', registry.name,
                'url', registry.url,
                'state', registry.state,
                'source', registry.source,
                'is_interactive', registry.is_interactive,
                'health_meta', registry.health_meta
            )
            FROM public.ml_backend_registry AS registry
            WHERE registry.state <> 'disconnected'
              AND COALESCE(registry.extra_params -> 'plugin' ->> 'status', '')
                  NOT IN ('retired', 'prepared', 'disabled')
            ORDER BY registry.created_at ASC, registry.id ASC
        $function$;
        """
    )
    op.execute(
        """
        REVOKE ALL ON FUNCTION yoao_inference_backend_endpoint_v1.catalog_endpoint_rows() FROM PUBLIC;
        """
    )
    op.execute(
        """
        UPDATE public.ml_backend_registry
        SET state = 'disconnected'
        WHERE state <> 'disconnected'
          AND COALESCE(extra_params -> 'plugin' ->> 'status', '')
              IN ('retired', 'prepared', 'disabled');
        """
    )


def downgrade() -> None:
    op.execute(
        """
        CREATE OR REPLACE FUNCTION yoao_inference_backend_endpoint_v1.stats_endpoint_rows()
         RETURNS SETOF jsonb
         LANGUAGE sql
         STABLE SECURITY DEFINER
         SET search_path TO 'pg_catalog', 'pg_temp'
         SET "TimeZone" TO 'UTC'
         SET "DateStyle" TO 'ISO, YMD'
         SET extra_float_digits TO '3'
        AS $function$
            SELECT pg_catalog.jsonb_build_object(
                'registry_id', registry.id,
                'name', registry.name,
                'url', registry.url,
                'state', registry.state,
                'source', registry.source,
                'is_interactive', registry.is_interactive,
                'health_meta', registry.health_meta,
                'created_at', registry.created_at
            )
            FROM public.ml_backend_registry AS registry
            WHERE registry.state <> 'disconnected'
            ORDER BY registry.created_at ASC, registry.id ASC
        $function$;
        """
    )
    op.execute(
        """
        REVOKE ALL ON FUNCTION yoao_inference_backend_endpoint_v1.stats_endpoint_rows() FROM PUBLIC;
        """
    )
    op.execute(
        """
        CREATE OR REPLACE FUNCTION yoao_inference_backend_endpoint_v1.catalog_endpoint_rows()
         RETURNS SETOF jsonb
         LANGUAGE sql
         STABLE SECURITY DEFINER
         SET search_path TO 'pg_catalog', 'pg_temp'
         SET "TimeZone" TO 'UTC'
         SET "DateStyle" TO 'ISO, YMD'
         SET extra_float_digits TO '3'
        AS $function$
            SELECT pg_catalog.jsonb_build_object(
                'registry_id', registry.id,
                'name', registry.name,
                'url', registry.url,
                'state', registry.state,
                'source', registry.source,
                'is_interactive', registry.is_interactive,
                'health_meta', registry.health_meta
            )
            FROM public.ml_backend_registry AS registry
            WHERE registry.state <> 'disconnected'
            ORDER BY registry.created_at ASC, registry.id ASC
        $function$;
        """
    )
    op.execute(
        """
        REVOKE ALL ON FUNCTION yoao_inference_backend_endpoint_v1.catalog_endpoint_rows() FROM PUBLIC;
        """
    )
