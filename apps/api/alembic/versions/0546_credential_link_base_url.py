"""Allow credential links to use the configured frontend URL."""

from alembic import op

revision = "bo0546"
down_revision = "bo0545"
branch_labels = depends_on = None


def _replace_runtime_knob(*, include_frontend: bool) -> None:
    frontend = ", 'frontend_base_url'" if include_frontend else ""
    op.execute(
        f"""
        CREATE OR REPLACE FUNCTION yoao_settings_v1.runtime_knob(p_key text)
        RETURNS jsonb
        LANGUAGE sql STABLE STRICT SECURITY DEFINER
        SET search_path = pg_catalog, pg_temp
        AS $function$
            SELECT s.value_json FROM public.system_settings AS s
            WHERE s.key = p_key AND s.key IN ('offline_threshold_minutes',
                'task_create_sync_threshold', 'video_chunk_warmup_lookahead'{frontend});
        $function$;
        """
    )


def upgrade() -> None:
    _replace_runtime_knob(include_frontend=True)


def downgrade() -> None:
    _replace_runtime_knob(include_frontend=False)
