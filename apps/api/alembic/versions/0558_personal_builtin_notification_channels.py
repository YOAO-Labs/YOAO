"""Add builtin zero-deploy personal notification channel mode, encrypted binding secrets, official seeds, and personal egress allowlist setting."""

from contextlib import contextmanager
from pathlib import Path

import sqlalchemy as sa
from alembic import op

revision = "bo0558"
down_revision = "bo0557"
branch_labels = depends_on = None

_SQL = Path(__file__).resolve().parents[1] / "sql"
_BREAK = "-- aap-statement-break"

_SETTINGS_ROUTINES = (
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
    "'personal_notification_egress_host_allowlist', "
    "'plugin_catalog_source_host_allowlist'"
)

_BOOL_SQL_KEYS = (
    "'allow_open_registration', "
    "'require_email_verification', "
    "'turnstile_enabled', "
    "'image_pyramid_auto_generate', "
    "'task_events_async'"
)

_INT_SQL_KEYS = (
    "'invitation_ttl_days', 'smtp_port', 'max_invitations_per_day', "
    "'offline_threshold_minutes', 'dataset_import_max_files', "
    "'dataset_import_max_total_bytes', 'task_create_sync_threshold', "
    "'video_chunk_warmup_lookahead', "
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


def _execute(statement: str) -> None:
    stripped = statement.strip()
    if not stripped:
        return
    op.execute(
        sa.text(stripped.replace(":", r"\:")).execution_options(no_parameters=True)
    )


@contextmanager
def _settings_routine_ddl():
    bind = op.get_bind()
    grants: list[tuple[str, str]] = []
    seen: set[tuple[str, str]] = set()
    for routine in _SETTINGS_ROUTINES:
        schema, owner, can_create = bind.execute(
            sa.text(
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


def upgrade() -> None:
    sql_path = _SQL / "0558_personal_builtin_notification_channels.sql"
    for statement in sql_path.read_text(encoding="utf-8").split(_BREAK):
        _execute(statement)

    knob_keys = (
        "'offline_threshold_minutes', 'task_create_sync_threshold', "
        f"'video_chunk_warmup_lookahead', 'frontend_base_url', "
        f"{_PLUGIN_ALLOWLIST_SQL_KEYS}, {_BOOL_SQL_KEYS}, {_INT_SQL_KEYS}"
    )
    with _settings_routine_ddl():
        op.execute(
            f"""
            CREATE OR REPLACE FUNCTION yoao_settings_v1._setting_type(p_key text)
            RETURNS text
            LANGUAGE sql IMMUTABLE STRICT
            SET search_path = pg_catalog, pg_temp
            AS $function$
                SELECT CASE
                    WHEN p_key IN ({_BOOL_SQL_KEYS}) THEN 'bool'
                    WHEN p_key IN ('frontend_base_url', 'smtp_host', 'smtp_user', 'smtp_password', 'smtp_from') THEN 'str'
                    WHEN p_key IN ({_INT_SQL_KEYS}) THEN 'int'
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


def downgrade() -> None:
    pass
