"""Extend yoao_settings_v1 with additional runtime-configurable platform settings."""

from contextlib import contextmanager

from alembic import op
from sqlalchemy import text

revision = "bo0554"
down_revision = "bo0553"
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

_NEW_BOOL_SQL_KEYS = (
    "'require_email_verification', "
    "'turnstile_enabled', "
    "'image_pyramid_auto_generate', "
    "'task_events_async'"
)

_NEW_INT_SQL_KEYS = (
    "'access_token_expire_minutes', "
    "'login_captcha_threshold', "
    "'login_failed_window_seconds', "
    "'notification_channel_verify_rate_limit_per_minute', "
    "'image_pyramid_retry_cooldown_seconds', "
    "'image_pyramid_url_expiry_seconds', "
    "'image_pyramid_asset_url_batch_max', "
    "'image_pyramid_gc_grace_hours', "
    "'video_frame_cache_ttl_days', "
    "'video_chunk_cache_ttl_days', "
    "'video_segment_lock_ttl_seconds', "
    "'tracker_soft_time_limit_seconds', "
    "'frame_preannotate_max_frames', "
    "'frame_preannotate_chunk_size', "
    "'frame_preannotate_max_boxes_per_frame', "
    "'frame_preannotate_segment_soft_time_limit_seconds', "
    "'ml_health_timeout', "
    "'training_heartbeat_timeout_seconds', "
    "'audit_retention_months'"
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


def _replace_functions(*, include_expanded: bool) -> None:
    bool_keys = (
        f"'allow_open_registration', {_NEW_BOOL_SQL_KEYS}"
        if include_expanded
        else "'allow_open_registration'"
    )
    int_keys = (
        "'invitation_ttl_days', 'smtp_port', 'max_invitations_per_day', "
        "'offline_threshold_minutes', 'dataset_import_max_files', "
        "'dataset_import_max_total_bytes', 'task_create_sync_threshold', "
        f"'video_chunk_warmup_lookahead', {_NEW_INT_SQL_KEYS}"
        if include_expanded
        else "'invitation_ttl_days', 'smtp_port', 'max_invitations_per_day', "
        "'offline_threshold_minutes', 'dataset_import_max_files', "
        "'dataset_import_max_total_bytes', 'task_create_sync_threshold', "
        "'video_chunk_warmup_lookahead'"
    )
    knob_keys = (
        "'offline_threshold_minutes', 'task_create_sync_threshold', "
        f"'video_chunk_warmup_lookahead', 'frontend_base_url', "
        f"{_PLUGIN_ALLOWLIST_SQL_KEYS}, {_NEW_BOOL_SQL_KEYS}, {_NEW_INT_SQL_KEYS}"
        if include_expanded
        else "'offline_threshold_minutes', 'task_create_sync_threshold', "
        f"'video_chunk_warmup_lookahead', 'frontend_base_url', {_PLUGIN_ALLOWLIST_SQL_KEYS}"
    )
    op.execute(
        f"""
        CREATE OR REPLACE FUNCTION yoao_settings_v1._setting_type(p_key text)
        RETURNS text
        LANGUAGE sql IMMUTABLE STRICT
        SET search_path = pg_catalog, pg_temp
        AS $function$
            SELECT CASE
                WHEN p_key IN ({bool_keys}) THEN 'bool'
                WHEN p_key IN ('frontend_base_url', 'smtp_host', 'smtp_user', 'smtp_password', 'smtp_from') THEN 'str'
                WHEN p_key IN ({int_keys}) THEN 'int'
                WHEN p_key IN ('connector_host_allowlist', {_PLUGIN_ALLOWLIST_SQL_KEYS}) THEN 'json'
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
            WHERE s.key = p_key AND s.key IN ({knob_keys});
        $function$;
        """
    )


def upgrade() -> None:
    with _routine_ddl():
        _replace_functions(include_expanded=True)


def downgrade() -> None:
    with _routine_ddl():
        _replace_functions(include_expanded=False)
