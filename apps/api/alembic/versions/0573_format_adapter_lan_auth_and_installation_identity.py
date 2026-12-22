"""Add format adapter optional auth_method, installation_id identity, idempotency, import identity columns, and loopback allowlist."""

from __future__ import annotations

from contextlib import contextmanager
from pathlib import Path
from typing import NamedTuple

import sqlalchemy as sa
from alembic import op

revision = "bo0573"
down_revision = "bo0572"
branch_labels = depends_on = None

_SQL = Path(__file__).resolve().parents[1] / "sql"
_BREAK = "-- aap-statement-break"

_SETTINGS_ROUTINES = (
    "yoao_settings_v1._setting_type(text)",
    "yoao_settings_v1.runtime_knob(text)",
)
_TRANSFER_SIG = "yoao_labeling_v1.annotation_transfer_command(jsonb)"
_FA_REGISTER_SIG = "yoao_labeling_v1.register_format_adapter_plugin(jsonb)"

_PLUGIN_ALLOWLIST_SQL_KEYS = (
    "'inference_plugin_private_host_allowlist', "
    "'inference_plugin_loopback_host_allowlist', "
    "'format_adapter_host_allowlist', "
    "'format_adapter_loopback_host_allowlist', "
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

_OLD_OPTIONAL_BRANCH = (
    "    ELSIF v_operation IN ('create_imported_annotation', 'replace_imported_scene_track')\n"
    "       AND p_request ? 'owner_sensor_role' THEN\n"
    "        v_expected := v_expected || ARRAY['owner_sensor_role'];\n"
    "    END IF;"
)
_NEW_OPTIONAL_BRANCH = (
    "    ELSIF v_operation IN ('create_imported_annotation', 'replace_imported_scene_track')\n"
    "       AND p_request ? 'owner_sensor_role' THEN\n"
    "        v_expected := v_expected || ARRAY['owner_sensor_role'];\n"
    "    ELSIF v_operation = 'create_mask_format_import'\n"
    "       AND (p_request ? 'adapter_installation_id' OR p_request ? 'adapter_revision') THEN\n"
    "        v_expected := v_expected || ARRAY['adapter_installation_id','adapter_revision'];\n"
    "    END IF;"
)

_OLD_INSERT_BLOCK = (
    "        INSERT INTO public.mask_format_imports(\n"
    "            id,project_id,requested_by_id,format_id,adapter_version,manifest_version,\n"
    "            staged_object_key,staging_ref,staged_sha256,mapping_json,options_json,mapping_digest,\n"
    "            options_digest,plan_json,plan_digest,token_hash,receipt_expires_at,status,result_json\n"
    "        ) VALUES (\n"
    "            (p_request ->> 'id')::uuid,(p_request ->> 'project_id')::uuid,\n"
    "            (p_request ->> 'requested_by_id')::uuid,p_request ->> 'format_id',\n"
    "            p_request ->> 'adapter_version',p_request ->> 'manifest_version',\n"
    "            p_request ->> 'staged_object_key',p_request -> 'staging_ref',p_request ->> 'staged_sha256',\n"
    "            p_request -> 'mapping_json',p_request -> 'options_json',\n"
    "            p_request ->> 'mapping_digest',p_request ->> 'options_digest',\n"
    "            p_request -> 'plan_json',p_request ->> 'plan_digest',p_request ->> 'token_hash',\n"
    "            (p_request ->> 'receipt_expires_at')::timestamptz,'staged',p_request -> 'result_json'\n"
    "        ) RETURNING * INTO v_mask_import;"
)
_NEW_INSERT_BLOCK = (
    "        INSERT INTO public.mask_format_imports(\n"
    "            id,project_id,requested_by_id,format_id,adapter_version,manifest_version,\n"
    "            adapter_installation_id,adapter_revision,\n"
    "            staged_object_key,staging_ref,staged_sha256,mapping_json,options_json,mapping_digest,\n"
    "            options_digest,plan_json,plan_digest,token_hash,receipt_expires_at,status,result_json\n"
    "        ) VALUES (\n"
    "            (p_request ->> 'id')::uuid,(p_request ->> 'project_id')::uuid,\n"
    "            (p_request ->> 'requested_by_id')::uuid,p_request ->> 'format_id',\n"
    "            p_request ->> 'adapter_version',p_request ->> 'manifest_version',\n"
    "            NULLIF(p_request ->> 'adapter_installation_id','')::uuid,\n"
    "            NULLIF(p_request ->> 'adapter_revision','')::integer,\n"
    "            p_request ->> 'staged_object_key',p_request -> 'staging_ref',p_request ->> 'staged_sha256',\n"
    "            p_request -> 'mapping_json',p_request -> 'options_json',\n"
    "            p_request ->> 'mapping_digest',p_request ->> 'options_digest',\n"
    "            p_request -> 'plan_json',p_request ->> 'plan_digest',p_request ->> 'token_hash',\n"
    "            (p_request ->> 'receipt_expires_at')::timestamptz,'staged',p_request -> 'result_json'\n"
    "        ) RETURNING * INTO v_mask_import;"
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


def _patch_annotation_transfer_command() -> None:
    bind = op.get_bind()
    owner = _function_owner_info(_TRANSFER_SIG)
    current_def = bind.execute(
        sa.text("SELECT pg_catalog.pg_get_functiondef(CAST(:sig AS regprocedure))"),
        {"sig": _TRANSFER_SIG},
    ).scalar_one()
    assert isinstance(current_def, str)
    if _OLD_OPTIONAL_BRANCH not in current_def or _OLD_INSERT_BLOCK not in current_def:
        if (
            "adapter_installation_id" in current_def
            and "adapter_revision" in current_def
        ):
            return
        raise RuntimeError(
            "unexpected definition of yoao_labeling_v1.annotation_transfer_command(jsonb)"
        )
    patched = current_def.replace(
        _OLD_OPTIONAL_BRANCH, _NEW_OPTIONAL_BRANCH, 1
    ).replace(_OLD_INSERT_BLOCK, _NEW_INSERT_BLOCK, 1)
    _execute_as_function_owner(owner, patched)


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


def upgrade() -> None:
    bind = op.get_bind()
    quote = bind.dialect.identifier_preparer.quote
    fa_owner = _function_owner_info(_FA_REGISTER_SIG)
    fa_routines = (
        "yoao_labeling_v1.list_format_adapter_plugins(boolean)",
        "yoao_labeling_v1.get_format_adapter_plugin(text)",
        "yoao_labeling_v1.register_format_adapter_plugin(jsonb)",
        "yoao_labeling_v1.transition_format_adapter_plugin(jsonb)",
        "yoao_labeling_v1.open_format_adapter_plugin_secret(text)",
    )
    saved_grants = {sig: _execute_grantees(sig) for sig in fa_routines}

    sql_path = _SQL / "0573_format_adapter_lan_auth_and_installation_identity.sql"
    statements = [
        stmt.strip()
        for stmt in sql_path.read_text(encoding="utf-8").split(_BREAK)
        if stmt.strip()
    ]
    for stmt in statements:
        if "CREATE OR REPLACE FUNCTION yoao_labeling_v1." in stmt or (
            "REVOKE ALL ON FUNCTION yoao_labeling_v1." in stmt
        ):
            _execute_as_function_owner(fa_owner, stmt)
        else:
            bind.exec_driver_sql(stmt)

    bind.execute(
        sa.text(
            f"ALTER TABLE yoao_labeling_v1.format_adapter_idempotency OWNER TO {quote(fa_owner.role)}"
        )
    )
    bind.execute(
        sa.text(
            f"GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE yoao_labeling_v1.format_adapter_idempotency "
            f"TO {quote(fa_owner.role)}"
        )
    )
    for sig, grantees in saved_grants.items():
        for role_name in grantees:
            _execute_as_function_owner(
                fa_owner, f"GRANT EXECUTE ON FUNCTION {sig} TO {quote(role_name)}"
            )

    _patch_annotation_transfer_command()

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
