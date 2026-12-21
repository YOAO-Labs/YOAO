"""Unified multimodal DatasetSource intake: read budgets, lease renewal, registration, video delivery outbox, spatial association, and delayed 24h sync handoff."""

from __future__ import annotations

from pathlib import Path
from typing import NamedTuple

from alembic import op
from sqlalchemy import text

revision = "bo0572"
down_revision = "bo0571"
branch_labels = depends_on = None

_NEXT_ENTRY_SIG = (
    "yoao_assets_v1.next_directory_registration_entry(uuid,uuid,text,integer,uuid)"
)
_RENEW_LEASE_SIG = "yoao_assets_v1.renew_directory_registration_lease(uuid,uuid,text,integer,uuid,integer)"
_REFERENCE_IO_SCOPE_SIG = (
    "yoao_assets_v1._reference_io_scope(uuid,text,uuid,uuid,text,jsonb)"
)
_PREPARE_REFERENCE_IO_SIG = (
    "yoao_assets_v1.prepare_reference_io(uuid,text,uuid,uuid,text,jsonb)"
)
_PUBLISH_REF_SIG = (
    "yoao_assets_v1.publish_directory_reference(uuid, uuid, uuid, text, text, bigint)"
)
_SCAN_PAGE_SIG = "yoao_assets_v1.directory_scan_entry_page_cursor(uuid, uuid, integer, text, boolean)"
_ASSETS_ASSOC_SIG = "yoao_assets_v1.associate_project(uuid, uuid, uuid)"
_LABELING_MEDIA_ACCESS_SIG = "yoao_labeling_v1.read_media_task_access(uuid, uuid, uuid)"
_MEDIA_DELIVERY_ROUTINES = (
    "yoao_assets_v1.queue_dataset_source_media_delivery(uuid, uuid, uuid, uuid, text)",
    "yoao_assets_v1.claim_dataset_source_media_delivery(uuid, integer)",
    "yoao_assets_v1.complete_dataset_source_media_delivery(uuid, uuid)",
)
_SYNC_HANDOFF_ROUTINES = (
    "yoao_assets_v1.record_registration_sync_handoff(uuid, jsonb)",
    "yoao_assets_v1.handoff_directory_sync_after_registration(uuid, timestamptz)",
)
_CREATE_SOURCE_SIG = "yoao_assets_v1.create_dataset_directory_source(uuid, uuid, uuid, text, text, text, jsonb)"
_READ_REF_OWNER_SIG = "yoao_assets_v1.read_directory_reference_owner(uuid)"
_MERGE_ITEM_META_SIG = "yoao_assets_v1.merge_dataset_item_metadata(uuid, jsonb)"
_APPLY_PC_PREP_SIG = (
    "yoao_assets_v1.apply_pointcloud_preparation(uuid, jsonb, jsonb, jsonb)"
)
_RECORD_CHUNK_OLD_SIG = "yoao_assets_storage_v1.record_agent_chunk(uuid,uuid,integer,text,text,integer,integer,text)"
_RECORD_CHUNK_NEW_SIG = "yoao_assets_storage_v1.record_agent_chunk(uuid,uuid,integer,text,text,bigint,integer,text)"
_REQUEUE_RELAY_SIG = "yoao_assets_storage_v1.requeue_agent_relay(uuid,integer)"

_OLD_MEDIA_ACCESS_PREDICATE = (
    "WHERE task.id = p_task_id\n      AND task.dataset_item_id = p_dataset_item_id;"
)
_NEW_MEDIA_ACCESS_PREDICATE = (
    "WHERE task.id = p_task_id\n"
    "      AND (\n"
    "          task.dataset_item_id = p_dataset_item_id\n"
    "          OR EXISTS (\n"
    "              SELECT 1 FROM public.task_dataset_item_links AS link\n"
    "              WHERE link.task_id = task.id\n"
    "                AND link.dataset_item_id = p_dataset_item_id\n"
    "          )\n"
    "      );"
)


class _FunctionOwner(NamedTuple):
    schema: str
    role: str
    can_create: bool


def _function_owner_info(signature: str) -> _FunctionOwner:
    bind = op.get_bind()
    row = bind.execute(
        text(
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
        bind.execute(text(f"GRANT CREATE ON SCHEMA {quoted_schema} TO {quoted_owner}"))
    bind.execute(text(f"SET LOCAL ROLE {quoted_owner}"))
    for statement in statements:
        bind.exec_driver_sql(statement.strip())
    bind.execute(text("RESET ROLE"))
    if not owner.can_create:
        bind.execute(
            text(f"REVOKE CREATE ON SCHEMA {quoted_schema} FROM {quoted_owner}")
        )


def _copy_execute_grants(source_sig: str, target_sig: str) -> None:
    bind = op.get_bind()
    quote = bind.dialect.identifier_preparer.quote
    grantees = (
        bind.execute(
            text(
                "SELECT DISTINCT pg_catalog.pg_get_userbyid(acl.grantee) "
                "FROM pg_catalog.pg_proc p, "
                "LATERAL pg_catalog.aclexplode(p.proacl) AS acl "
                "WHERE p.oid = CAST(:sig AS regprocedure) "
                "  AND acl.privilege_type = 'EXECUTE' "
                "  AND acl.grantee <> 0"
            ),
            {"sig": source_sig},
        )
        .scalars()
        .all()
    )
    for role_name in grantees:
        bind.execute(
            text(f"GRANT EXECUTE ON FUNCTION {target_sig} TO {quote(role_name)}")
        )


def _load_statements(filename: str) -> list[str]:
    sql_path = Path(__file__).resolve().parents[1] / "sql" / filename
    return [
        stmt.strip()
        for stmt in sql_path.read_text(encoding="utf-8").split("-- aap-statement-break")
        if stmt.strip()
    ]


def upgrade() -> None:
    all_stmts = _load_statements("0572_multimodal_dataset_source_intake.sql")
    table_stmts = [
        s
        for s in all_stmts
        if "dataset_source_media_deliveries" in s and "FUNCTION" not in s
    ]
    func_stmts = [s for s in all_stmts if s not in table_stmts]
    for stmt in table_stmts:
        op.execute(stmt)

    op.execute(
        """
        ALTER TABLE public.dataset_sources
            ADD COLUMN IF NOT EXISTS create_idempotency_key varchar(128)
        """
    )
    op.execute(
        """
        CREATE UNIQUE INDEX IF NOT EXISTS uq_dataset_sources_create_idempotency_key
            ON public.dataset_sources (dataset_id, create_idempotency_key)
            WHERE create_idempotency_key IS NOT NULL
        """
    )

    assets_owner = _function_owner_info(_NEXT_ENTRY_SIG)
    bind = op.get_bind()
    quote = bind.dialect.identifier_preparer.quote
    bind.execute(
        text(
            f"GRANT SELECT, INSERT, UPDATE ON TABLE public.dataset_source_media_deliveries "
            f"TO {quote(assets_owner.role)}"
        )
    )
    _execute_as_function_owner(
        assets_owner,
        """
        CREATE OR REPLACE FUNCTION yoao_assets_v1.renew_directory_registration_lease(
            p_run_id uuid,
            p_job_id uuid,
            p_task_id text,
            p_generation integer,
            p_token uuid,
            p_lease_seconds integer
        )
        RETURNS boolean
        LANGUAGE plpgsql VOLATILE SECURITY DEFINER
        SET search_path = pg_catalog, pg_temp
        AS $function$
        DECLARE
            v_seconds integer := LEAST(
                GREATEST(coalesce(p_lease_seconds, 60), 15),
                300
            );
        BEGIN
            IF NOT yoao_assets_v1._directory_registration_fenced(
                p_run_id, p_job_id, p_task_id, p_generation, p_token
            ) THEN
                RETURN false;
            END IF;
            UPDATE public.dataset_registration_runs
            SET lease_expires_at = pg_catalog.clock_timestamp()
                    + pg_catalog.make_interval(secs => v_seconds)
            WHERE id = p_run_id
              AND status = 'running'
              AND generation = p_generation
              AND lease_token = p_token;
            RETURN FOUND;
        END
        $function$
        """,
        f"REVOKE ALL ON FUNCTION {_RENEW_LEASE_SIG} FROM PUBLIC",
        *func_stmts,
    )
    for sig in (
        _RENEW_LEASE_SIG,
        _PREPARE_REFERENCE_IO_SIG,
        _PUBLISH_REF_SIG,
        _SCAN_PAGE_SIG,
        *_MEDIA_DELIVERY_ROUTINES,
        _ASSETS_ASSOC_SIG,
        *_SYNC_HANDOFF_ROUTINES,
        _CREATE_SOURCE_SIG,
        _READ_REF_OWNER_SIG,
        _MERGE_ITEM_META_SIG,
        _APPLY_PC_PREP_SIG,
    ):
        _copy_execute_grants(_NEXT_ENTRY_SIG, sig)

    op.execute(
        """
        ALTER TABLE public.site_agent_commands
            DROP CONSTRAINT IF EXISTS ck_agent_command_limits,
            DROP CONSTRAINT IF EXISTS ck_agent_command_payload,
            ALTER COLUMN received_bytes TYPE bigint,
            ADD CONSTRAINT ck_agent_command_limits
                CHECK (
                    credential_revision >= 1
                    AND received_bytes BETWEEN 0 AND 5368709120
                    AND priority BETWEEN 0 AND 2
                ),
            ADD CONSTRAINT ck_agent_command_payload
                CHECK (
                    octet_length(payload::text) <= 16384
                    AND octet_length(chunks::text) <= 4194304
                    AND (result IS NULL OR octet_length(result::text) <= 2097152)
                )
        """
    )

    storage_owner = _function_owner_info(_REQUEUE_RELAY_SIG)
    _execute_as_function_owner(
        storage_owner,
        """
        CREATE OR REPLACE VIEW yoao_assets_storage_v1.agent_facts AS
        SELECT a.id,a.site_id,a.name,a.protocol_version,a.credential_revision,a.pair_expires_at,
            a.pair_digest IS NOT NULL AS pairing_pending,a.revoked_at,a.draining,a.session_id,a.last_seen,
            (SELECT coalesce(jsonb_agg(jsonb_build_object('root_handle',r.root -> 'root_handle',
                        'root_revision',r.root -> 'root_revision') ORDER BY r.position), '[]'::jsonb)
             FROM jsonb_array_elements(a.roots) WITH ORDINALITY r(root,position)) AS roots,
            a.limits,
            (SELECT jsonb_object_agg(f.key,f.value) FROM jsonb_each(a.reported_limits) f
             WHERE f.key IN ('max_concurrency','bandwidth_bytes_per_second','max_bytes','capabilities')) AS reported_limits,
            a.created_by,a.created_at
        FROM public.agent_registrations a OFFSET 0
        """,
        f"DROP FUNCTION IF EXISTS {_RECORD_CHUNK_OLD_SIG}",
        """
        CREATE FUNCTION yoao_assets_storage_v1.record_agent_chunk(
            p_id uuid,
            p_agent uuid,
            p_revision integer,
            p_verifier text,
            p_digest text,
            p_offset bigint,
            p_size integer,
            p_checksum text
        ) RETURNS bigint
        LANGUAGE sql VOLATILE SECURITY DEFINER
        SET search_path = pg_catalog, pg_temp
        AS $fn$
            UPDATE public.site_agent_commands c
            SET chunks = c.chunks || jsonb_build_object(
                    p_offset::text,
                    jsonb_build_object('sha256', p_checksum, 'size', p_size)
                ),
                received_bytes = p_offset + p_size,
                relay_released = false,
                updated_at = clock_timestamp()
            WHERE c.id = p_id
              AND c.agent_id = p_agent
              AND c.credential_revision = p_revision
              AND c.command_digest = p_digest
              AND c.lease_session_id IS NOT NULL
              AND c.state = 'leased'
              AND c.expires_at > clock_timestamp()
              AND c.payload ->> 'operation' = 'read'
              AND c.received_bytes = p_offset
              AND p_size BETWEEN 1 AND 262144
              AND p_offset + p_size <= (c.payload ->> 'max_bytes')::bigint
              AND p_checksum ~ '^[0-9a-f]{64}$'
              AND yoao_assets_storage_v1._agent_credential_error(p_agent, p_revision, p_verifier) = ''
            RETURNING c.received_bytes;
        $fn$
        """,
        f"REVOKE ALL ON FUNCTION {_RECORD_CHUNK_NEW_SIG} FROM PUBLIC",
    )
    _copy_execute_grants(_REQUEUE_RELAY_SIG, _RECORD_CHUNK_NEW_SIG)

    bind = op.get_bind()
    labeling_owner = _function_owner_info(_LABELING_MEDIA_ACCESS_SIG)
    current_def = bind.execute(
        text("SELECT pg_get_functiondef(CAST(:sig AS regprocedure))"),
        {"sig": _LABELING_MEDIA_ACCESS_SIG},
    ).scalar_one()
    if _OLD_MEDIA_ACCESS_PREDICATE in current_def:
        _execute_as_function_owner(
            labeling_owner,
            current_def.replace(
                _OLD_MEDIA_ACCESS_PREDICATE, _NEW_MEDIA_ACCESS_PREDICATE, 1
            ),
            f"REVOKE ALL ON FUNCTION {_LABELING_MEDIA_ACCESS_SIG} FROM PUBLIC",
        )
        _copy_execute_grants(_LABELING_MEDIA_ACCESS_SIG, _LABELING_MEDIA_ACCESS_SIG)


def downgrade() -> None:
    bind = op.get_bind()
    non_image_refs = bind.execute(
        text(
            "SELECT count(*) FROM public.dataset_references AS ref "
            "JOIN public.dataset_items AS item ON item.id = ref.dataset_item_id "
            "WHERE item.file_type <> 'image'"
        )
    ).scalar_one()
    if non_image_refs > 0:
        raise RuntimeError(
            f"Cannot downgrade bo0572 while {non_image_refs} non-image directory reference items exist"
        )

    labeling_owner = _function_owner_info(_LABELING_MEDIA_ACCESS_SIG)
    current_def = bind.execute(
        text("SELECT pg_get_functiondef(CAST(:sig AS regprocedure))"),
        {"sig": _LABELING_MEDIA_ACCESS_SIG},
    ).scalar_one()
    if _NEW_MEDIA_ACCESS_PREDICATE in current_def:
        _execute_as_function_owner(
            labeling_owner,
            current_def.replace(
                _NEW_MEDIA_ACCESS_PREDICATE, _OLD_MEDIA_ACCESS_PREDICATE, 1
            ),
            f"REVOKE ALL ON FUNCTION {_LABELING_MEDIA_ACCESS_SIG} FROM PUBLIC",
        )

    assets_owner = _function_owner_info(_NEXT_ENTRY_SIG)
    orig_ref_io = [
        stmt.replace("CREATE FUNCTION ", "CREATE OR REPLACE FUNCTION ", 1)
        for stmt in _load_statements("0504_reference_io.sql")
        if "CREATE FUNCTION yoao_assets_v1._reference_io_scope(" in stmt
        or "CREATE FUNCTION yoao_assets_v1.prepare_reference_io(" in stmt
    ]
    orig_publish_ref = [
        stmt.replace("CREATE FUNCTION ", "CREATE OR REPLACE FUNCTION ", 1)
        for stmt in _load_statements("0496_dataset_references.sql")
        if "CREATE FUNCTION yoao_assets_v1.publish_directory_reference(" in stmt
    ]
    orig_scan_page = [
        stmt
        for stmt in _load_statements(
            "0538_datasets_sources_replicas_quality_cursor_pagination.sql"
        )
        if "CREATE OR REPLACE FUNCTION yoao_assets_v1.directory_scan_entry_page_cursor("
        in stmt
    ]
    orig_assoc = [
        stmt.replace("CREATE FUNCTION ", "CREATE OR REPLACE FUNCTION ", 1)
        .replace("aap_assets_v1.", "yoao_assets_v1.")
        .replace("aap_workspace_v1.", "yoao_workspace_v1.")
        for stmt in _load_statements("0192_creation_authority.sql")
        if "CREATE FUNCTION aap_assets_v1.associate_project(" in stmt
    ]
    orig_media_source = [
        stmt.replace("CREATE FUNCTION ", "CREATE OR REPLACE FUNCTION ", 1)
        .replace("aap_assets_v1.", "yoao_assets_v1.")
        .replace("aap_labeling_v1.", "yoao_labeling_v1.")
        for stmt in _load_statements("0446_media_producer_binding.sql")
        if "CREATE FUNCTION aap_assets_v1.media_source_binding(" in stmt
    ]
    orig_create_source = [
        stmt.replace("CREATE FUNCTION ", "CREATE OR REPLACE FUNCTION ", 1)
        for stmt in _load_statements("0496_source_scan.sql")
        if "CREATE FUNCTION yoao_assets_v1.create_dataset_directory_source(" in stmt
    ]
    orig_apply_pc_prep = [
        stmt.replace("CREATE FUNCTION ", "CREATE OR REPLACE FUNCTION ", 1)
        .replace("aap_assets_v1.", "yoao_assets_v1.")
        .replace("aap_labeling_v1.", "yoao_labeling_v1.")
        for stmt in _load_statements("0216_assets_spatial.sql")
        if "CREATE FUNCTION aap_assets_v1.apply_pointcloud_preparation(" in stmt
    ]
    _execute_as_function_owner(
        assets_owner,
        *orig_ref_io,
        f"REVOKE ALL ON FUNCTION {_REFERENCE_IO_SCOPE_SIG}, {_PREPARE_REFERENCE_IO_SIG} FROM PUBLIC",
        *orig_publish_ref,
        f"REVOKE ALL ON FUNCTION {_PUBLISH_REF_SIG} FROM PUBLIC",
        *orig_scan_page,
        f"REVOKE ALL ON FUNCTION {_SCAN_PAGE_SIG} FROM PUBLIC",
        *orig_assoc,
        f"REVOKE ALL ON FUNCTION {_ASSETS_ASSOC_SIG} FROM PUBLIC",
        *orig_media_source,
        "REVOKE ALL ON FUNCTION yoao_assets_v1.media_source_binding(text, uuid, jsonb) FROM PUBLIC",
        *orig_create_source,
        f"REVOKE ALL ON FUNCTION {_CREATE_SOURCE_SIG} FROM PUBLIC",
        *orig_apply_pc_prep,
        f"REVOKE ALL ON FUNCTION {_APPLY_PC_PREP_SIG} FROM PUBLIC",
        f"DROP FUNCTION IF EXISTS {_MERGE_ITEM_META_SIG}",
        f"DROP FUNCTION IF EXISTS {_READ_REF_OWNER_SIG}",
        *(f"DROP FUNCTION IF EXISTS {sig}" for sig in reversed(_SYNC_HANDOFF_ROUTINES)),
        *(
            f"DROP FUNCTION IF EXISTS {sig}"
            for sig in reversed(_MEDIA_DELIVERY_ROUTINES)
        ),
        f"DROP FUNCTION IF EXISTS {_RENEW_LEASE_SIG}",
    )
    for sig in (
        _PREPARE_REFERENCE_IO_SIG,
        _PUBLISH_REF_SIG,
        _SCAN_PAGE_SIG,
        _ASSETS_ASSOC_SIG,
        _CREATE_SOURCE_SIG,
        _APPLY_PC_PREP_SIG,
    ):
        _copy_execute_grants(_NEXT_ENTRY_SIG, sig)
    op.execute("DROP TABLE IF EXISTS public.dataset_source_media_deliveries")
    op.execute("DROP INDEX IF EXISTS public.uq_dataset_sources_create_idempotency_key")
    op.execute(
        "ALTER TABLE public.dataset_sources DROP COLUMN IF EXISTS create_idempotency_key"
    )

    storage_owner = _function_owner_info(_REQUEUE_RELAY_SIG)
    _execute_as_function_owner(
        storage_owner,
        """
        CREATE OR REPLACE VIEW yoao_assets_storage_v1.agent_facts AS
        SELECT a.id,a.site_id,a.name,a.protocol_version,a.credential_revision,a.pair_expires_at,
            a.pair_digest IS NOT NULL AS pairing_pending,a.revoked_at,a.draining,a.session_id,a.last_seen,
            (SELECT coalesce(jsonb_agg(jsonb_build_object('root_handle',r.root -> 'root_handle',
                        'root_revision',r.root -> 'root_revision') ORDER BY r.position), '[]'::jsonb)
             FROM jsonb_array_elements(a.roots) WITH ORDINALITY r(root,position)) AS roots,
            a.limits,
            (SELECT jsonb_object_agg(f.key,f.value) FROM jsonb_each(a.reported_limits) f
             WHERE f.key IN ('max_concurrency','bandwidth_bytes_per_second','max_bytes')) AS reported_limits,
            a.created_by,a.created_at
        FROM public.agent_registrations a OFFSET 0
        """,
        f"DROP FUNCTION IF EXISTS {_RECORD_CHUNK_NEW_SIG}",
        """
        CREATE FUNCTION yoao_assets_storage_v1.record_agent_chunk(
            p_id uuid,
            p_agent uuid,
            p_revision integer,
            p_verifier text,
            p_digest text,
            p_offset integer,
            p_size integer,
            p_checksum text
        ) RETURNS integer
        LANGUAGE sql VOLATILE SECURITY DEFINER
        SET search_path = pg_catalog, pg_temp
        AS $fn$
            UPDATE public.site_agent_commands c
            SET chunks = c.chunks || jsonb_build_object(
                    p_offset::text,
                    jsonb_build_object('sha256', p_checksum, 'size', p_size)
                ),
                received_bytes = p_offset + p_size,
                relay_released = false,
                updated_at = clock_timestamp()
            WHERE c.id = p_id
              AND c.agent_id = p_agent
              AND c.credential_revision = p_revision
              AND c.command_digest = p_digest
              AND c.lease_session_id IS NOT NULL
              AND c.state = 'leased'
              AND c.expires_at > clock_timestamp()
              AND c.payload ->> 'operation' = 'read'
              AND c.received_bytes = p_offset
              AND p_size BETWEEN 1 AND 262144
              AND p_offset + p_size <= (c.payload ->> 'max_bytes')::integer
              AND p_checksum ~ '^[0-9a-f]{64}$'
              AND yoao_assets_storage_v1._agent_credential_error(p_agent, p_revision, p_verifier) = ''
            RETURNING c.received_bytes;
        $fn$
        """,
        f"REVOKE ALL ON FUNCTION {_RECORD_CHUNK_OLD_SIG} FROM PUBLIC",
    )
    _copy_execute_grants(_REQUEUE_RELAY_SIG, _RECORD_CHUNK_OLD_SIG)

    op.execute(
        """
        ALTER TABLE public.site_agent_commands
            DROP CONSTRAINT IF EXISTS ck_agent_command_limits,
            DROP CONSTRAINT IF EXISTS ck_agent_command_payload,
            ALTER COLUMN received_bytes TYPE integer,
            ADD CONSTRAINT ck_agent_command_limits
                CHECK (
                    credential_revision >= 1
                    AND received_bytes BETWEEN 0 AND 67108864
                    AND priority BETWEEN 0 AND 2
                ),
            ADD CONSTRAINT ck_agent_command_payload
                CHECK (
                    octet_length(payload::text) <= 16384
                    AND octet_length(chunks::text) <= 262144
                    AND (result IS NULL OR octet_length(result::text) <= 2097152)
                )
        """
    )
