"""Move organization notification channels to built-in outbound integrations and remove container/HTTP channel modes."""

from __future__ import annotations

from contextlib import contextmanager
from pathlib import Path
from typing import NamedTuple

import sqlalchemy as sa
from alembic import op

revision = "bo0576"
down_revision = "bo0575"
branch_labels = depends_on = None

_SQL = Path(__file__).resolve().parents[1] / "sql"
_BREAK = "-- aap-statement-break"

_SETTINGS_ROUTINES = (
    "yoao_settings_v1._setting_type(text)",
    "yoao_settings_v1.runtime_knob(text)",
)
_NOTIF_OWNER_PROBE_SIG = "yoao_notifications_v1.list_notification_channels(boolean)"

_PLUGIN_ALLOWLIST_SQL_KEYS = (
    "'inference_plugin_private_host_allowlist', "
    "'inference_plugin_loopback_host_allowlist', "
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


class _FunctionOwner(NamedTuple):
    schema: str
    role: str
    can_create: bool


def _function_owner_info(signature: str) -> _FunctionOwner:
    bind = op.get_bind()
    row = bind.execute(
        sa.text(
            "SELECT p.pronamespace::regnamespace::text, "
            "pg_catalog.pg_get_userbyid(p.proowner), "
            "pg_catalog.has_schema_privilege(p.proowner, p.pronamespace, 'CREATE') "
            "FROM pg_catalog.pg_proc p WHERE p.oid = CAST(:signature AS regprocedure)"
        ),
        {"signature": signature},
    ).one()
    return _FunctionOwner(*row)


def _execute_as_function_owner(owner: _FunctionOwner, *statements: str) -> None:
    bind = op.get_bind()
    quote = bind.dialect.identifier_preparer.quote
    quoted_owner = quote(owner.role)
    quoted_schema = quote(owner.schema)
    if not owner.can_create:
        bind.execute(
            sa.text(f"GRANT CREATE ON SCHEMA {quoted_schema} TO {quoted_owner}")
        )
    bind.execute(sa.text(f"SET LOCAL ROLE {quoted_owner}"))
    for statement in statements:
        bind.exec_driver_sql(statement.strip())
    bind.execute(sa.text("RESET ROLE"))
    if not owner.can_create:
        bind.execute(
            sa.text(f"REVOKE CREATE ON SCHEMA {quoted_schema} FROM {quoted_owner}")
        )


def _execute_grantees(signature: str) -> list[str]:
    bind = op.get_bind()
    return list(
        bind.execute(
            sa.text(
                "SELECT DISTINCT pg_catalog.pg_get_userbyid(acl.grantee) "
                "FROM pg_catalog.pg_proc p, "
                "LATERAL pg_catalog.aclexplode(p.proacl) AS acl "
                "WHERE p.oid = CAST(:sig AS regprocedure) "
                "  AND acl.privilege_type = 'EXECUTE' "
                "  AND acl.grantee <> 0"
            ),
            {"sig": signature},
        )
        .scalars()
        .all()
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
    bind = op.get_bind()
    quote = bind.dialect.identifier_preparer.quote
    notif_owner = _function_owner_info(_NOTIF_OWNER_PROBE_SIG)

    existing_routines = (
        "yoao_notifications_v1.transition_notification_channel(jsonb)",
        "yoao_notifications_v1.claim_channel_deliveries(jsonb)",
        "yoao_notifications_v1.finish_channel_delivery(jsonb)",
    )
    saved_grants = {sig: _execute_grantees(sig) for sig in existing_routines}
    app_grantees = _execute_grantees(
        "yoao_notifications_v1.list_notification_channels(boolean)"
    )

    sql_path = _SQL / "0576_notification_channels_builtin_only.sql"
    statements = [
        stmt.strip()
        for stmt in sql_path.read_text(encoding="utf-8").split(_BREAK)
        if stmt.strip()
    ]
    for stmt in statements:
        if (
            "CREATE OR REPLACE FUNCTION yoao_notifications_v1." in stmt
            or "REVOKE ALL ON FUNCTION yoao_notifications_v1." in stmt
            or "DROP FUNCTION IF EXISTS yoao_notifications_v1." in stmt
        ):
            _execute_as_function_owner(notif_owner, stmt)
        else:
            bind.exec_driver_sql(stmt)

    for sig, grantees in saved_grants.items():
        for role_name in grantees:
            _execute_as_function_owner(
                notif_owner,
                f"GRANT EXECUTE ON FUNCTION {sig} TO {quote(role_name)}",
            )

    for role_name in app_grantees:
        _execute_as_function_owner(
            notif_owner,
            "GRANT EXECUTE ON FUNCTION "
            "yoao_notifications_v1.open_notification_channel_config(text) "
            f"TO {quote(role_name)}",
        )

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
