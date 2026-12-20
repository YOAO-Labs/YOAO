"""Add project-scoped direct inference ownership and pre-authorized HTTPS grants."""

from alembic import op
import sqlalchemy as sa
from sqlalchemy.dialects.postgresql import JSONB, UUID

revision = "bo0563"
down_revision = "bo0562"
branch_labels = depends_on = None


def upgrade() -> None:
    op.add_column(
        "ml_backend_registry",
        sa.Column(
            "scope_project_id",
            UUID(as_uuid=True),
            sa.ForeignKey("projects.id", ondelete="RESTRICT"),
            nullable=True,
        ),
    )
    op.create_index(
        "ix_ml_backend_registry_scope_project_id",
        "ml_backend_registry",
        ["scope_project_id"],
    )
    op.create_table(
        "project_direct_inference_grants",
        sa.Column("id", UUID(as_uuid=True), primary_key=True),
        sa.Column(
            "project_id",
            UUID(as_uuid=True),
            sa.ForeignKey("projects.id", ondelete="CASCADE"),
            nullable=False,
        ),
        sa.Column("scheme", sa.String(8), nullable=False, server_default="https"),
        sa.Column("host", sa.String(253), nullable=False),
        sa.Column("port", sa.Integer(), nullable=False),
        sa.Column("base_path", sa.String(255), nullable=False, server_default=""),
        sa.Column(
            "allowed_data_purposes",
            JSONB,
            nullable=False,
            server_default=sa.text("'[\"inference\"]'::jsonb"),
        ),
        sa.Column("max_instances", sa.Integer(), nullable=False, server_default="1"),
        sa.Column("created_by", UUID(as_uuid=True), nullable=True),
        sa.Column(
            "created_at",
            sa.DateTime(timezone=True),
            nullable=False,
            server_default=sa.func.now(),
        ),
        sa.Column("revoked_at", sa.DateTime(timezone=True), nullable=True),
        sa.CheckConstraint(
            "scheme = 'https'", name="ck_project_direct_grant_https_only"
        ),
        sa.CheckConstraint(
            "port >= 1 AND port <= 65535", name="ck_project_direct_grant_port"
        ),
        sa.CheckConstraint(
            "max_instances >= 1 AND max_instances <= 32",
            name="ck_project_direct_grant_quota",
        ),
    )
    op.create_index(
        "ix_project_direct_inference_grants_project_id",
        "project_direct_inference_grants",
        ["project_id"],
    )

    op.execute(
        sa.text(
            """
            CREATE OR REPLACE FUNCTION public._enforce_ml_registry_scope_immutability()
            RETURNS trigger
            LANGUAGE plpgsql
            SET search_path = pg_catalog, pg_temp
            AS $$
            BEGIN
                IF OLD.scope_project_id IS NOT NULL
                   AND NEW.scope_project_id IS DISTINCT FROM OLD.scope_project_id THEN
                    RAISE EXCEPTION USING ERRCODE='22023',
                        MESSAGE='scope_project_id cannot be cleared or reassigned across projects';
                END IF;
                RETURN NEW;
            END;
            $$;
            """
        )
    )
    op.execute(
        sa.text(
            """
            CREATE TRIGGER trg_ml_registry_scope_immutability
            BEFORE UPDATE ON public.ml_backend_registry
            FOR EACH ROW EXECUTE FUNCTION public._enforce_ml_registry_scope_immutability();
            """
        )
    )
    op.execute(
        sa.text(
            """
            CREATE OR REPLACE FUNCTION public._enforce_project_scoped_singleton_pool()
            RETURNS trigger
            LANGUAGE plpgsql
            SET search_path = pg_catalog, pg_temp
            AS $$
            DECLARE
                v_new_scope uuid;
                v_conflict boolean;
            BEGIN
                SELECT scope_project_id INTO v_new_scope
                FROM public.ml_backend_registry
                WHERE id = NEW.registry_id;

                SELECT EXISTS (
                    SELECT 1
                    FROM public.ml_backend_pool_members m
                    JOIN public.ml_backend_registry r ON r.id = m.registry_id
                    WHERE m.pool_id = NEW.pool_id
                      AND m.registry_id <> NEW.registry_id
                      AND (v_new_scope IS NOT NULL OR r.scope_project_id IS NOT NULL)
                ) INTO v_conflict;

                IF v_conflict THEN
                    RAISE EXCEPTION USING ERRCODE='22023',
                        MESSAGE='project-scoped inference registry must remain in a dedicated singleton pool';
                END IF;
                RETURN NEW;
            END;
            $$;
            """
        )
    )
    op.execute(
        sa.text(
            """
            CREATE TRIGGER trg_project_scoped_singleton_pool
            BEFORE INSERT OR UPDATE ON public.ml_backend_pool_members
            FOR EACH ROW EXECUTE FUNCTION public._enforce_project_scoped_singleton_pool();
            """
        )
    )
    op.execute(
        sa.text(
            """
            CREATE OR REPLACE FUNCTION yoao_inference_topology_v1.set_plugin_scope_project(
                p_id uuid,
                p_project_id uuid
            ) RETURNS uuid
            LANGUAGE plpgsql VOLATILE SECURITY DEFINER
            SET search_path = pg_catalog, pg_temp
            AS $$
            DECLARE
                r public.ml_backend_registry%ROWTYPE;
            BEGIN
                IF p_id IS NULL OR p_project_id IS NULL THEN
                    RAISE EXCEPTION USING ERRCODE='22023', MESSAGE='invalid project scope binding';
                END IF;
                SELECT * INTO r FROM public.ml_backend_registry WHERE id = p_id FOR UPDATE;
                IF NOT FOUND OR NOT (r.extra_params ? 'plugin') THEN
                    RAISE EXCEPTION USING ERRCODE='22023', MESSAGE='plugin installation not found';
                END IF;
                IF coalesce(r.extra_params->'plugin'->>'execution_mode', 'container') <> 'direct' THEN
                    RAISE EXCEPTION USING ERRCODE='22023', MESSAGE='only direct inference plugins may be project-scoped';
                END IF;
                IF r.scope_project_id IS NOT NULL AND r.scope_project_id <> p_project_id THEN
                    RAISE EXCEPTION USING ERRCODE='22023', MESSAGE='plugin scope_project_id conflict';
                END IF;
                UPDATE public.ml_backend_registry
                   SET scope_project_id = p_project_id,
                       updated_at = clock_timestamp()
                 WHERE id = p_id;
                RETURN p_project_id;
            END;
            $$;
            """
        )
    )


def downgrade() -> None:
    op.execute(
        sa.text(
            "DROP FUNCTION IF EXISTS yoao_inference_topology_v1.set_plugin_scope_project(uuid,uuid)"
        )
    )
    op.execute(
        sa.text(
            "DROP TRIGGER IF EXISTS trg_project_scoped_singleton_pool ON public.ml_backend_pool_members"
        )
    )
    op.execute(
        sa.text(
            "DROP FUNCTION IF EXISTS public._enforce_project_scoped_singleton_pool()"
        )
    )
    op.execute(
        sa.text(
            "DROP TRIGGER IF EXISTS trg_ml_registry_scope_immutability ON public.ml_backend_registry"
        )
    )
    op.execute(
        sa.text(
            "DROP FUNCTION IF EXISTS public._enforce_ml_registry_scope_immutability()"
        )
    )
    op.drop_index(
        "ix_project_direct_inference_grants_project_id",
        table_name="project_direct_inference_grants",
    )
    op.drop_table("project_direct_inference_grants")
    op.drop_index(
        "ix_ml_backend_registry_scope_project_id",
        table_name="ml_backend_registry",
    )
    op.drop_column("ml_backend_registry", "scope_project_id")
