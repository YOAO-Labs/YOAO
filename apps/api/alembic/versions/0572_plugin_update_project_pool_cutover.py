"""Add SECURITY DEFINER helper to migrate project pool bindings during plugin updates."""

from __future__ import annotations

from alembic import op
from sqlalchemy import text

revision = "bo0572"
down_revision = "bo0571"
branch_labels = depends_on = None

_ANCHOR_SIGNATURE = (
    "yoao_inference_topology_v1.set_project_pool_enablement(uuid,uuid,boolean,text)"
)
_WS_ANCHOR_SIGNATURE = "yoao_workspace_v1.clear_primary_backend_bindings(uuid)"

_TOPOLOGY_UPGRADE_DDL = """
CREATE OR REPLACE FUNCTION yoao_inference_topology_v1.migrate_plugin_project_pool_bindings(
    p_old_pool_id uuid,
    p_new_pool_id uuid
)
RETURNS jsonb
LANGUAGE plpgsql
VOLATILE
PARALLEL UNSAFE
SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
SET TimeZone TO 'UTC'
SET DateStyle TO 'ISO, YMD'
SET extra_float_digits TO 3
AS $function$
DECLARE
    v_old_pool public.ml_backend_service_pools%ROWTYPE;
    v_new_pool public.ml_backend_service_pools%ROWTYPE;
    v_row RECORD;
    v_migrated_project_ids jsonb := '[]'::jsonb;
BEGIN
    IF p_old_pool_id IS NULL OR p_new_pool_id IS NULL OR p_old_pool_id = p_new_pool_id THEN
        RAISE EXCEPTION USING ERRCODE = '22023', MESSAGE = 'invalid plugin project pool migration request';
    END IF;
    SELECT * INTO v_old_pool
    FROM public.ml_backend_service_pools
    WHERE id = p_old_pool_id
    FOR UPDATE;
    IF NOT FOUND THEN
        RAISE EXCEPTION USING ERRCODE = 'P0001', MESSAGE = 'source service Pool not found';
    END IF;
    SELECT * INTO v_new_pool
    FROM public.ml_backend_service_pools
    WHERE id = p_new_pool_id
    FOR UPDATE;
    IF NOT FOUND THEN
        RAISE EXCEPTION USING ERRCODE = 'P0001', MESSAGE = 'candidate service Pool not found';
    END IF;
    IF NOT v_new_pool.enabled OR v_new_pool.legacy_instance_id IS NULL THEN
        RAISE EXCEPTION USING ERRCODE = 'P0001',
            MESSAGE = 'candidate service Pool must be enabled before migrating project bindings';
    END IF;

    FOR v_row IN
        SELECT assoc.project_id, assoc.enabled, assoc.default_variants
        FROM public.project_ml_backend_pool AS assoc
        WHERE assoc.pool_id = p_old_pool_id
        ORDER BY assoc.project_id
        FOR UPDATE
    LOOP
        INSERT INTO public.project_ml_backend_pool AS target (
            id, project_id, pool_id, enabled, default_variants
        ) VALUES (
            pg_catalog.gen_random_uuid(),
            v_row.project_id,
            p_new_pool_id,
            v_row.enabled,
            v_row.default_variants
        )
        ON CONFLICT (project_id, pool_id) DO UPDATE
        SET enabled = (target.enabled OR EXCLUDED.enabled),
            default_variants = COALESCE(EXCLUDED.default_variants, target.default_variants),
            updated_at = pg_catalog.now();

        IF v_row.enabled THEN
            UPDATE public.project_ml_backend_pool
               SET enabled = false,
                   updated_at = pg_catalog.now()
             WHERE project_id = v_row.project_id
               AND pool_id = p_old_pool_id;
            v_migrated_project_ids := v_migrated_project_ids || pg_catalog.to_jsonb(v_row.project_id::text);
        END IF;
    END LOOP;

    RETURN pg_catalog.jsonb_build_object(
        'old_pool_id', p_old_pool_id,
        'new_pool_id', p_new_pool_id,
        'migrated_project_ids', v_migrated_project_ids
    );
END;
$function$
"""

_WORKSPACE_UPGRADE_DDL = """
CREATE OR REPLACE FUNCTION yoao_workspace_v1.replace_primary_backend_bindings(
    p_old_pool_id uuid,
    p_new_pool_id uuid
)
RETURNS bigint
LANGUAGE plpgsql
VOLATILE
PARALLEL UNSAFE
SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
SET TimeZone TO 'UTC'
SET DateStyle TO 'ISO, YMD'
SET extra_float_digits TO 3
AS $function$
DECLARE
    v_rows_updated bigint;
    v_project_ids uuid[];
BEGIN
    IF p_old_pool_id IS NULL OR p_new_pool_id IS NULL OR p_old_pool_id = p_new_pool_id THEN
        RAISE EXCEPTION USING ERRCODE = '22023',
            MESSAGE = 'invalid Workspace primary backend binding replacement request';
    END IF;

    BEGIN
        SELECT COALESCE(pg_catalog.array_agg(locked.id ORDER BY locked.id), ARRAY[]::uuid[])
        INTO v_project_ids
        FROM (
            SELECT project.id
            FROM public.projects AS project
            WHERE project.ml_backend_pool_id = p_old_pool_id
            ORDER BY project.id
            FOR UPDATE NOWAIT
        ) AS locked;
    EXCEPTION WHEN lock_not_available THEN
        RAISE EXCEPTION USING ERRCODE = '55P03',
            MESSAGE = 'Workspace primary backend bindings are busy',
            HINT = 'aap.workspace.primary_binding_busy';
    END;

    UPDATE public.projects AS project
       SET ml_backend_pool_id = p_new_pool_id,
           updated_at = pg_catalog.now()
     WHERE project.id = ANY(v_project_ids)
       AND project.ml_backend_pool_id = p_old_pool_id;

    GET DIAGNOSTICS v_rows_updated = ROW_COUNT;
    RETURN v_rows_updated;
END;
$function$
"""


def _execute_as_function_owner(anchor_signature: str, statements: list[str]) -> None:
    bind = op.get_bind()
    row = bind.execute(
        text(
            "SELECT p.pronamespace::regnamespace::text, "
            "pg_catalog.pg_get_userbyid(p.proowner), "
            "pg_catalog.has_schema_privilege(p.proowner, p.pronamespace, 'CREATE') "
            "FROM pg_catalog.pg_proc p WHERE p.oid = CAST(:signature AS regprocedure)"
        ),
        {"signature": anchor_signature},
    ).one()
    schema, owner, can_create = row
    quoted_owner = bind.dialect.identifier_preparer.quote(owner)
    quoted_schema = bind.dialect.identifier_preparer.quote(schema)
    if not can_create:
        bind.execute(text(f"GRANT CREATE ON SCHEMA {quoted_schema} TO {quoted_owner}"))
    try:
        bind.execute(text(f"SET LOCAL ROLE {quoted_owner}"))
        for stmt in statements:
            stripped = stmt.strip()
            if stripped:
                bind.exec_driver_sql(stripped)
    finally:
        bind.execute(text("RESET ROLE"))
        if not can_create:
            bind.execute(
                text(f"REVOKE CREATE ON SCHEMA {quoted_schema} FROM {quoted_owner}")
            )


def _mirror_execute_grants(anchor_signature: str, target_signature: str) -> None:
    bind = op.get_bind()
    grantees = [
        row[0]
        for row in bind.execute(
            text(
                "SELECT pg_catalog.pg_get_userbyid(acl.grantee) "
                "FROM pg_catalog.pg_proc p, "
                "LATERAL pg_catalog.aclexplode(COALESCE(p.proacl, pg_catalog.acldefault('f', p.proowner))) acl "
                "WHERE p.oid = CAST(:anchor AS regprocedure) "
                "AND acl.privilege_type = 'EXECUTE' "
                "AND acl.grantee <> 0 "
                "AND acl.grantee <> p.proowner"
            ),
            {"anchor": anchor_signature},
        ).all()
        if row[0]
    ]
    owner_row = bind.execute(
        text(
            "SELECT pg_catalog.pg_get_userbyid(p.proowner) "
            "FROM pg_catalog.pg_proc p WHERE p.oid = CAST(:sig AS regprocedure)"
        ),
        {"sig": target_signature},
    ).one()
    quoted_owner = bind.dialect.identifier_preparer.quote(owner_row[0])
    try:
        bind.execute(text(f"SET LOCAL ROLE {quoted_owner}"))
        for role_name in grantees:
            quoted_role = bind.dialect.identifier_preparer.quote(role_name)
            bind.exec_driver_sql(
                f"GRANT EXECUTE ON FUNCTION {target_signature} TO {quoted_role}"
            )
    finally:
        bind.execute(text("RESET ROLE"))


def upgrade() -> None:
    _execute_as_function_owner(
        _ANCHOR_SIGNATURE,
        [
            _TOPOLOGY_UPGRADE_DDL,
            "REVOKE ALL ON FUNCTION yoao_inference_topology_v1.migrate_plugin_project_pool_bindings(uuid, uuid) FROM PUBLIC",
        ],
    )
    _mirror_execute_grants(
        _ANCHOR_SIGNATURE,
        "yoao_inference_topology_v1.migrate_plugin_project_pool_bindings(uuid,uuid)",
    )
    _execute_as_function_owner(
        _WS_ANCHOR_SIGNATURE,
        [
            _WORKSPACE_UPGRADE_DDL,
            "REVOKE ALL ON FUNCTION yoao_workspace_v1.replace_primary_backend_bindings(uuid, uuid) FROM PUBLIC",
        ],
    )
    _mirror_execute_grants(
        _WS_ANCHOR_SIGNATURE,
        "yoao_workspace_v1.replace_primary_backend_bindings(uuid,uuid)",
    )


def downgrade() -> None:
    _execute_as_function_owner(
        _WS_ANCHOR_SIGNATURE,
        [
            "DROP FUNCTION IF EXISTS yoao_workspace_v1.replace_primary_backend_bindings(uuid, uuid)",
        ],
    )
    _execute_as_function_owner(
        _ANCHOR_SIGNATURE,
        [
            "DROP FUNCTION IF EXISTS yoao_inference_topology_v1.migrate_plugin_project_pool_bindings(uuid, uuid)",
        ],
    )
