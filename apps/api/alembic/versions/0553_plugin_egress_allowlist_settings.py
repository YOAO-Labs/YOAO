"""Extend yoao_settings_v1 to allow DB overrides for plugin egress host allowlists."""

from contextlib import contextmanager

from alembic import op
from sqlalchemy import text

revision = "bo0553"
down_revision = "bo0552"
branch_labels = depends_on = None

_ROUTINES = (
    "yoao_settings_v1._setting_type(text)",
    "yoao_settings_v1.runtime_knob(text)",
)

_PLUGIN_ALLOWLIST_SQL_KEYS = (
    "'inference_plugin_private_host_allowlist', "
    "'inference_plugin_loopback_host_allowlist', "
    "'format_adapter_host_allowlist', "
    "'format_adapter_allow_insecure_http_hosts', "
    "'notification_channel_host_allowlist', "
    "'notification_channel_allow_insecure_http_hosts', "
    "'plugin_catalog_source_host_allowlist'"
)


@contextmanager
def _routine_ddl():
    bind = op.get_bind()
    grants: list[tuple[str, str]] = []
    seen: set[tuple[str, str]] = set()
    for routine in _ROUTINES:
        schema, owner, can_create = bind.execute(
            text(
                "SELECT p.pronamespace::regnamespace::text, pg_get_userbyid(p.proowner), "
                "has_schema_privilege(p.proowner, p.pronamespace, 'CREATE') "
                "FROM pg_proc AS p WHERE oid = CAST(:routine AS regprocedure)"
            ),
            {"routine": routine},
        ).one()
        key = (schema, owner)
        if not can_create and key not in seen:
            target = f"{schema} TO {bind.dialect.identifier_preparer.quote(owner)}"
            bind.exec_driver_sql(f"GRANT CREATE ON SCHEMA {target}")
            grants.append(key)
            seen.add(key)
    try:
        yield
    finally:
        for schema, owner in grants:
            target = f"{schema} FROM {bind.dialect.identifier_preparer.quote(owner)}"
            bind.exec_driver_sql(f"REVOKE CREATE ON SCHEMA {target}")


def _replace_functions(*, include_plugin_allowlists: bool) -> None:
    json_keys = (
        f"'connector_host_allowlist', {_PLUGIN_ALLOWLIST_SQL_KEYS}"
        if include_plugin_allowlists
        else "'connector_host_allowlist'"
    )
    knob_extra = f", {_PLUGIN_ALLOWLIST_SQL_KEYS}" if include_plugin_allowlists else ""
    op.execute(
        f"""
        CREATE OR REPLACE FUNCTION yoao_settings_v1._setting_type(p_key text)
        RETURNS text
        LANGUAGE sql IMMUTABLE STRICT
        SET search_path = pg_catalog, pg_temp
        AS $function$
            SELECT CASE
                WHEN p_key = 'allow_open_registration' THEN 'bool'
                WHEN p_key IN ('frontend_base_url', 'smtp_host', 'smtp_user', 'smtp_password', 'smtp_from') THEN 'str'
                WHEN p_key IN ('invitation_ttl_days', 'smtp_port', 'max_invitations_per_day',
                    'offline_threshold_minutes', 'dataset_import_max_files', 'dataset_import_max_total_bytes',
                    'task_create_sync_threshold', 'video_chunk_warmup_lookahead') THEN 'int'
                WHEN p_key IN ({json_keys}) THEN 'json'
            END;
        $function$;
        """
    )
    op.execute(
        f"""
        CREATE OR REPLACE FUNCTION yoao_settings_v1.runtime_knob(p_key text)
        RETURNS jsonb
        LANGUAGE sql STABLE STRICT SECURITY DEFINER
        SET search_path = pg_catalog, pg_temp
        AS $function$
            SELECT s.value_json FROM public.system_settings AS s
            WHERE s.key = p_key AND s.key IN ('offline_threshold_minutes',
                'task_create_sync_threshold', 'video_chunk_warmup_lookahead',
                'frontend_base_url'{knob_extra});
        $function$;
        """
    )


def upgrade() -> None:
    with _routine_ddl():
        _replace_functions(include_plugin_allowlists=True)


def downgrade() -> None:
    with _routine_ddl():
        _replace_functions(include_plugin_allowlists=False)
