"""Clean up retired plugin singleton pools and enable active plugin pools."""

from alembic import op

revision = "bo0557"
down_revision = "bo0556"
branch_labels = depends_on = None


def upgrade() -> None:
    op.execute(
        """
        DO $$
        DECLARE
            v_pool_ids uuid[];
        BEGIN
            SELECT COALESCE(array_agg(pool.id), ARRAY[]::uuid[])
            INTO v_pool_ids
            FROM public.ml_backend_service_pools AS pool
            LEFT JOIN public.ml_backend_registry AS registry
              ON registry.id = pool.legacy_instance_id
            WHERE NOT EXISTS (
                SELECT 1
                FROM public.project_ml_backend_pool AS project_link
                WHERE project_link.pool_id = pool.id
            )
            AND (
                (
                    COALESCE(registry.extra_params -> 'plugin' ->> 'status', '') = 'retired'
                    AND NOT EXISTS (
                        SELECT 1
                        FROM public.ml_backend_pool_members AS other_member
                        JOIN public.ml_backend_registry AS other_registry
                          ON other_registry.id = other_member.registry_id
                        WHERE other_member.pool_id = pool.id
                          AND COALESCE(other_registry.extra_params -> 'plugin' ->> 'status', '') <> 'retired'
                    )
                )
                OR (
                    pool.legacy_instance_id IS NULL
                    AND pool.enabled IS FALSE
                    AND pool.capability_fingerprint IS NULL
                    AND NOT EXISTS (
                        SELECT 1
                        FROM public.ml_backend_pool_members AS member
                        WHERE member.pool_id = pool.id
                    )
                    AND EXISTS (
                        SELECT 1
                        FROM public.ml_backend_registry AS retired_reg
                        WHERE retired_reg.name = pool.name
                          AND COALESCE(retired_reg.extra_params -> 'plugin' ->> 'status', '') = 'retired'
                    )
                )
            );

            IF array_length(v_pool_ids, 1) IS NOT NULL THEN
                DELETE FROM public.ml_backend_pool_members
                WHERE pool_id = ANY(v_pool_ids);

                UPDATE public.ml_backend_service_pools
                SET enabled = false,
                    legacy_instance_id = NULL,
                    routing_generation = routing_generation + 1,
                    updated_at = pg_catalog.now()
                WHERE id = ANY(v_pool_ids)
                  AND (enabled IS TRUE OR legacy_instance_id IS NOT NULL);

                DELETE FROM public.ml_backend_service_pools
                WHERE id = ANY(v_pool_ids);
            END IF;
        END $$;
        """
    )
    op.execute(
        """
        UPDATE public.ml_backend_service_pools AS pool
        SET enabled = true,
            routing_generation = pool.routing_generation + 1,
            updated_at = pg_catalog.now()
        FROM public.ml_backend_registry AS registry
        WHERE pool.legacy_instance_id = registry.id
          AND pool.enabled IS FALSE
          AND pool.capability_fingerprint IS NOT NULL
          AND registry.state = 'connected'
          AND COALESCE(registry.extra_params -> 'plugin' ->> 'status', '') = 'active'
          AND EXISTS (
              SELECT 1
              FROM public.ml_backend_pool_members AS member
              WHERE member.pool_id = pool.id
                AND member.registry_id = registry.id
                AND member.traffic_state = 'active'
          );
        """
    )


def downgrade() -> None:
    pass
