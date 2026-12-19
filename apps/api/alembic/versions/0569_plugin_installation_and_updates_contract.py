"""Plugin installation, uv_venv identity, trainer trials, pool cutover, and lifecycle fixes."""

from __future__ import annotations

from alembic import op
from sqlalchemy import text

revision = "bo0569"
down_revision = "bo0568"
branch_labels = depends_on = None


def _execute_as_function_owner(
    signature: str, statements: str | list[str] | tuple[str, ...]
) -> None:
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
    schema, owner, can_create = row
    quoted_owner = bind.dialect.identifier_preparer.quote(owner)
    quoted_schema = bind.dialect.identifier_preparer.quote(schema)
    if not can_create:
        bind.execute(text(f"GRANT CREATE ON SCHEMA {quoted_schema} TO {quoted_owner}"))
    stmt_list = [statements] if isinstance(statements, str) else list(statements)
    try:
        bind.execute(text(f"SET LOCAL ROLE {quoted_owner}"))
        for stmt in stmt_list:
            stripped = stmt.strip()
            if stripped:
                bind.exec_driver_sql(stripped)
    finally:
        bind.execute(text("RESET ROLE"))
        if not can_create:
            bind.execute(
                text(f"REVOKE CREATE ON SCHEMA {quoted_schema} FROM {quoted_owner}")
            )


def _execute_as_table_owner(table_reg: str, statements: list[str]) -> None:
    bind = op.get_bind()
    row = bind.execute(
        text(
            "SELECT c.relnamespace::regnamespace::text, "
            "pg_catalog.pg_get_userbyid(c.relowner), "
            "pg_catalog.has_schema_privilege(c.relowner, c.relnamespace, 'CREATE') "
            "FROM pg_catalog.pg_class c WHERE c.oid = CAST(:table_reg AS regclass)"
        ),
        {"table_reg": table_reg},
    ).one()
    schema, owner, can_create = row
    quoted_owner = bind.dialect.identifier_preparer.quote(owner)
    quoted_schema = bind.dialect.identifier_preparer.quote(schema)
    if not can_create:
        bind.execute(text(f"GRANT CREATE ON SCHEMA {quoted_schema} TO {quoted_owner}"))
    try:
        bind.execute(text(f"SET LOCAL ROLE {quoted_owner}"))
        for stmt in statements:
            bind.exec_driver_sql(stmt)
    finally:
        bind.execute(text("RESET ROLE"))
        if not can_create:
            bind.execute(
                text(f"REVOKE CREATE ON SCHEMA {quoted_schema} FROM {quoted_owner}")
            )


def _patch_function(
    signature: str, replacements: list[tuple[str, str]], *, downgrade: bool
) -> None:
    bind = op.get_bind()
    definition = bind.execute(
        text(
            "SELECT pg_catalog.pg_get_functiondef(p.oid) "
            "FROM pg_catalog.pg_proc p WHERE p.oid = CAST(:signature AS regprocedure)"
        ),
        {"signature": signature},
    ).scalar_one()
    updated = definition
    pairs = list(reversed(replacements)) if downgrade else replacements
    for before, after in pairs:
        src, dst = (after, before) if downgrade else (before, after)
        if src not in updated:
            raise RuntimeError(
                f"Expected SQL snippet not found in {signature}: {src[:140]!r}"
            )
        updated = updated.replace(src, dst, 1)
    _execute_as_function_owner(signature, updated)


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


def _ensure_trainer_objects_owned_by_anchor() -> None:
    bind = op.get_bind()
    owner = bind.execute(
        text(
            "SELECT pg_catalog.pg_get_userbyid(p.proowner) "
            "FROM pg_catalog.pg_proc p WHERE p.oid = CAST(:signature AS regprocedure)"
        ),
        {"signature": _TRAINER_ANCHOR_SIGNATURE},
    ).scalar_one()
    quoted_owner = bind.dialect.identifier_preparer.quote(owner)
    bind.exec_driver_sql(
        f"ALTER TABLE yoao_learning_v1.trainer_trial_jobs OWNER TO {quoted_owner}"
    )
    for fn_sig in _TRAINER_NEW_FUNCTIONS:
        bind.exec_driver_sql(f"ALTER FUNCTION {fn_sig} OWNER TO {quoted_owner}")


_ROUTING_STEP_SIGNATURE = "yoao_inference_routing_v1._routing_step_0279(text,text)"

_BEGIN_0567 = """                IF v_scope.mode = 'enforce' AND v_state.continuity <> 'ready'
                   AND NOT EXISTS (
                       SELECT 1 FROM public.ml_backend_registry AS ext_reg
                       WHERE ext_reg.id = v_scope.registry_id
                         AND ext_reg.auth_method = 'none'
                         AND ext_reg.gpu_resource_id IS NULL
                         AND NOT (COALESCE(ext_reg.extra_params, '{}'::jsonb) ? 'plugin')
                   ) THEN
                    RETURN yoao_inference_routing_v1._routing_rejected('continuity_unverified');
                END IF;"""

_BEGIN_0569 = """                IF v_scope.mode = 'enforce' AND v_state.continuity <> 'ready'
                   AND NOT EXISTS (
                       SELECT 1 FROM public.ml_backend_registry AS ext_reg
                       WHERE ext_reg.id = v_scope.registry_id
                         AND ext_reg.source = 'manual'
                         AND ext_reg.auth_method IN ('none', 'token')
                         AND ext_reg.gpu_resource_id IS NULL
                         AND NOT (COALESCE(ext_reg.extra_params, '{}'::jsonb) ?| ARRAY['plugin', 'plugin_lifecycle'])
                   ) THEN
                    RETURN yoao_inference_routing_v1._routing_rejected('continuity_unverified');
                END IF;"""

_QUIESCENCE_0567 = """        IF v_active_count > 0 OR v_uncertain_count > 0 THEN
            RETURN yoao_inference_routing_v1._routing_rejected('member_not_quiescent');
        END IF;
        IF v_state.continuity IS DISTINCT FROM 'ready'
           AND NOT EXISTS (
               SELECT 1 FROM public.ml_backend_registry AS ext_reg
               WHERE ext_reg.id = v_registry_id
                 AND ext_reg.auth_method = 'none'
                 AND ext_reg.gpu_resource_id IS NULL
                 AND NOT (COALESCE(ext_reg.extra_params, '{}'::jsonb) ? 'plugin')
           ) THEN
            RETURN yoao_inference_routing_v1._routing_rejected('continuity_unverified');
        END IF;"""

_QUIESCENCE_0569 = """        IF v_active_count > 0 OR v_uncertain_count > 0
           OR yoao_inference_routing_v1._routing_has_unresolved(v_registry_id) THEN
            RETURN yoao_inference_routing_v1._routing_rejected('member_not_quiescent');
        END IF;
        IF v_state.continuity IS DISTINCT FROM 'ready'
           AND NOT EXISTS (
               SELECT 1 FROM public.ml_backend_registry AS ext_reg
               WHERE ext_reg.id = v_registry_id
                 AND ext_reg.source = 'manual'
                 AND ext_reg.auth_method IN ('none', 'token')
                 AND ext_reg.gpu_resource_id IS NULL
                 AND NOT (COALESCE(ext_reg.extra_params, '{}'::jsonb) ?| ARRAY['plugin', 'plugin_lifecycle'])
           ) THEN
            RETURN yoao_inference_routing_v1._routing_rejected('continuity_unverified');
        END IF;"""

_ROUTING_STEP_PATCHES: list[tuple[str, str]] = [
    (_BEGIN_0567, _BEGIN_0569),
    (_QUIESCENCE_0567, _QUIESCENCE_0569),
]

_COMMAND_PATCHES: list[tuple[str, str]] = [
    (
        "        IF is_uv_venv THEN\n"
        "            IF status NOT IN ('prepared','disabled')\n"
        "               OR jsonb_typeof(evidence) IS DISTINCT FROM 'object'\n"
        "               OR evidence - ARRAY['installation_id','registry_id','pid','pgid','start_ticks','python_executable','venv_path','lockfile_sha256','entrypoint_sha256','resource'] <> '{}'::jsonb\n"
        "               OR evidence->>'installation_id' IS DISTINCT FROM p_id::text\n"
        "               OR evidence->>'registry_id' IS DISTINCT FROM p_id::text\n"
        "               OR evidence->'resource' IS DISTINCT FROM i->'resource'\n"
        "               OR evidence->>'lockfile_sha256' IS DISTINCT FROM i->'manifest'->>'lockfile_sha256'\n"
        "               OR coalesce(evidence->>'pid','') !~ '^[1-9][0-9]*$'\n"
        "               OR coalesce(evidence->>'pgid','') !~ '^[1-9][0-9]*$'\n"
        "               OR coalesce(evidence->>'start_ticks','') = ''\n"
        "               OR coalesce(evidence->>'python_executable','') = ''\n"
        "               OR coalesce(evidence->>'venv_path','') = ''\n"
        "               OR coalesce(evidence->>'entrypoint_sha256','') !~ '^[0-9a-f]{64}$' THEN\n"
        "                RAISE EXCEPTION USING ERRCODE='22023', MESSAGE='invalid plugin process launch receipt or state';\n"
        "            END IF;\n"
        "            FOR stopped IN SELECT value FROM jsonb_array_elements(coalesce(lifecycle->'stopped','[]'::jsonb)) LOOP\n"
        "                IF stopped->>'process_id'=('proc:' || (evidence->>'pid') || ':' || (evidence->>'start_ticks')) THEN\n"
        "                    RAISE EXCEPTION USING ERRCODE='22023', MESSAGE='stopped launch cannot be reactivated';\n"
        "                END IF;\n"
        "            END LOOP;\n"
        "        ELSE",
        "        IF is_uv_venv THEN\n"
        "            IF status NOT IN ('prepared','disabled')\n"
        "               OR jsonb_typeof(evidence) IS DISTINCT FROM 'object'\n"
        "               OR NOT (evidence ?& ARRAY['installation_id','registry_id','pid','pgid','start_ticks','launch_generation','python_executable','venv_path','entrypoint','lockfile_sha256','entrypoint_sha256','resource'])\n"
        "               OR evidence - ARRAY['installation_id','registry_id','pid','pgid','start_ticks','launch_generation','python_executable','venv_path','entrypoint','lockfile_sha256','entrypoint_sha256','resource'] <> '{}'::jsonb\n"
        "               OR evidence->>'installation_id' IS DISTINCT FROM p_id::text\n"
        "               OR evidence->>'registry_id' IS DISTINCT FROM p_id::text\n"
        "               OR evidence->'resource' IS DISTINCT FROM i->'resource'\n"
        "               OR evidence->'entrypoint' IS DISTINCT FROM i->'manifest'->'entrypoint'\n"
        "               OR evidence->>'lockfile_sha256' IS DISTINCT FROM i->'manifest'->>'lockfile_sha256'\n"
        "               OR jsonb_typeof(evidence->'pid') IS DISTINCT FROM 'number'\n"
        "               OR coalesce(evidence->>'pid','') !~ '^[1-9][0-9]*$'\n"
        "               OR (evidence->'pgid' IS DISTINCT FROM 'null'::jsonb\n"
        "                   AND (jsonb_typeof(evidence->'pgid') IS DISTINCT FROM 'number'\n"
        "                        OR coalesce(evidence->>'pgid','') !~ '^[1-9][0-9]*$'))\n"
        "               OR (evidence->'start_ticks' IS DISTINCT FROM 'null'::jsonb\n"
        "                   AND (jsonb_typeof(evidence->'start_ticks') IS DISTINCT FROM 'string'\n"
        "                        OR coalesce(evidence->>'start_ticks','') !~ '^[0-9]+$'))\n"
        "               OR jsonb_typeof(evidence->'launch_generation') IS DISTINCT FROM 'number'\n"
        "               OR coalesce(evidence->>'launch_generation','') !~ '^[1-9][0-9]*$'\n"
        "               OR jsonb_typeof(evidence->'python_executable') IS DISTINCT FROM 'string'\n"
        "               OR coalesce(evidence->>'python_executable','') = ''\n"
        "               OR jsonb_typeof(evidence->'venv_path') IS DISTINCT FROM 'string'\n"
        "               OR coalesce(evidence->>'venv_path','') = ''\n"
        "               OR coalesce(evidence->>'entrypoint_sha256','') !~ '^[0-9a-f]{64}$' THEN\n"
        "                RAISE EXCEPTION USING ERRCODE='22023', MESSAGE='invalid plugin process launch receipt or state';\n"
        "            END IF;\n"
        "            FOR stopped IN SELECT value FROM jsonb_array_elements(coalesce(lifecycle->'stopped','[]'::jsonb)) LOOP\n"
        "                IF stopped->'process_identity' = (evidence - ARRAY['installation_id','registry_id','resource'])\n"
        "                   OR (coalesce(stopped #>> '{process_identity,launch_generation}','') ~ '^[1-9][0-9]*$'\n"
        "                       AND (stopped #>> '{process_identity,launch_generation}')::bigint >= (evidence->>'launch_generation')::bigint)\n"
        "                   OR (evidence->'start_ticks' IS DISTINCT FROM 'null'::jsonb\n"
        "                       AND stopped #>> '{process_identity,pid}' = evidence->>'pid'\n"
        "                       AND stopped #>> '{process_identity,start_ticks}' = evidence->>'start_ticks') THEN\n"
        "                    RAISE EXCEPTION USING ERRCODE='22023', MESSAGE='stopped launch cannot be reactivated';\n"
        "                END IF;\n"
        "            END LOOP;\n"
        "        ELSE",
    ),
    (
        "        IF lifecycle ? 'launch' AND lifecycle->'launch' IS DISTINCT FROM evidence\n"
        "           AND NOT (lifecycle ? 'proof') THEN\n"
        "            RAISE EXCEPTION USING ERRCODE='22023', MESSAGE='previous launch requires quiescence proof';\n"
        "        END IF;",
        "        IF lifecycle ? 'launch' AND lifecycle->'launch' IS DISTINCT FROM evidence\n"
        "           AND NOT (lifecycle ? 'proof') THEN\n"
        "            RAISE EXCEPTION USING ERRCODE='22023', MESSAGE='previous launch requires quiescence proof';\n"
        "        END IF;\n"
        "        IF is_uv_venv AND lifecycle ? 'launch' AND lifecycle->'launch' IS DISTINCT FROM evidence\n"
        "           AND (evidence->>'launch_generation')::bigint <= coalesce((lifecycle #>> '{launch,launch_generation}')::bigint, 0) THEN\n"
        "            RAISE EXCEPTION USING ERRCODE='22023', MESSAGE='stopped launch cannot be reactivated';\n"
        "        END IF;",
    ),
    (
        "        v_next_phase_ctx := CASE\n"
        "            WHEN is_uv_venv THEN jsonb_build_object(\n"
        "                'process_id', 'proc:' || (evidence->>'pid') || ':' || (evidence->>'start_ticks'),\n"
        "                'base_revision', p_revision\n"
        "            )\n"
        "            ELSE jsonb_build_object(\n"
        "                'container_id', evidence->>'container_id',\n"
        "                'base_revision', p_revision\n"
        "            )\n"
        "        END;",
        "        v_next_phase_ctx := CASE\n"
        "            WHEN is_uv_venv THEN jsonb_build_object(\n"
        "                'process_identity', evidence - ARRAY['installation_id','registry_id','resource'],\n"
        "                'base_revision', p_revision\n"
        "            )\n"
        "            ELSE jsonb_build_object(\n"
        "                'container_id', evidence->>'container_id',\n"
        "                'base_revision', p_revision\n"
        "            )\n"
        "        END;",
    ),
    (
        "            FOR stopped IN SELECT value FROM jsonb_array_elements(coalesce(lifecycle->'stopped','[]'::jsonb)) LOOP\n"
        "                IF (NOT is_uv_venv AND stopped->>'container_id'=evidence->>'container_id')\n"
        "                   OR (is_uv_venv AND stopped->>'process_id'=('proc:' || (evidence->>'pid') || ':' || (evidence->>'start_ticks')))\n"
        "                   OR stopped->>'boot_id'=evidence->>'boot_id' THEN\n"
        "                    RAISE EXCEPTION USING ERRCODE='22023', MESSAGE='stopped launch cannot be reactivated';\n"
        "                END IF;\n"
        "            END LOOP;",
        "            FOR stopped IN SELECT value FROM jsonb_array_elements(coalesce(lifecycle->'stopped','[]'::jsonb)) LOOP\n"
        "                IF (NOT is_uv_venv AND stopped->>'container_id'=evidence->>'container_id')\n"
        "                   OR (is_uv_venv AND (\n"
        "                       stopped->'process_identity' = (evidence - ARRAY['installation_id','registry_id','resource','endpoint','boot_id','control_epoch'])\n"
        "                       OR (coalesce(stopped #>> '{process_identity,launch_generation}','') ~ '^[1-9][0-9]*$'\n"
        "                           AND (stopped #>> '{process_identity,launch_generation}')::bigint >= (evidence->>'launch_generation')::bigint)\n"
        "                       OR (evidence->'start_ticks' IS DISTINCT FROM 'null'::jsonb\n"
        "                           AND stopped #>> '{process_identity,pid}' = evidence->>'pid'\n"
        "                           AND stopped #>> '{process_identity,start_ticks}' = evidence->>'start_ticks')))\n"
        "                   OR stopped->>'boot_id'=evidence->>'boot_id' THEN\n"
        "                    RAISE EXCEPTION USING ERRCODE='22023', MESSAGE='stopped launch cannot be reactivated';\n"
        "                END IF;\n"
        "            END LOOP;",
    ),
    (
        "                    CASE WHEN is_uv_venv THEN\n"
        "                        jsonb_build_object('process_id','proc:' || (evidence->>'pid') || ':' || (evidence->>'start_ticks'),'boot_id',evidence->'boot_id')\n"
        "                    ELSE\n"
        "                        jsonb_build_object('container_id',evidence->'container_id','boot_id',evidence->'boot_id')\n"
        "                    END));",
        "                    CASE WHEN is_uv_venv THEN\n"
        "                        jsonb_build_object(\n"
        "                            'process_identity', evidence - ARRAY['installation_id','registry_id','resource','endpoint','boot_id','control_epoch','generation','pool_ids','operation_id'],\n"
        "                            'boot_id', evidence->'boot_id'\n"
        "                        )\n"
        "                    ELSE\n"
        "                        jsonb_build_object('container_id',evidence->'container_id','boot_id',evidence->'boot_id')\n"
        "                    END));",
    ),
]


_ROUTING_REPLACEMENT_PATCHES: list[tuple[str, str]] = [
    (
        "    is_direct boolean;\n    boot_stopped boolean;",
        "    is_direct boolean;\n"
        "    is_uv_venv boolean;\n"
        "    boot_stopped boolean;\n"
        "    v_kind text;\n"
        "    v_op_token text;\n"
        "    v_proc jsonb;",
    ),
    (
        "    IF p_id IS NULL OR p_revision IS NULL OR p_revision < 1 OR p_control_id IS NULL\n"
        "       OR p_endpoint IS NULL OR pg_catalog.char_length(p_endpoint) NOT BETWEEN 1 AND 2048\n"
        "       OR p_container_id IS NULL\n"
        "       OR (p_container_id <> 'direct' AND p_container_id !~ '^proc:[1-9][0-9]*:[A-Za-z0-9._:-]+$' AND p_container_id !~ '^[0-9a-f]{64}$')\n"
        "       OR p_boot_id IS NULL OR pg_catalog.char_length(p_boot_id) NOT BETWEEN 1 AND 128\n"
        "       OR p_boot_id <> pg_catalog.btrim(p_boot_id) THEN\n"
        "        RETURN pg_catalog.jsonb_build_object('status','rejected','reason','invalid_identity');\n"
        "    END IF;\n"
        "    digest := public.digest(pg_catalog.uuid_send(p_id) || pg_catalog.convert_to(\n"
        "        'plugin:bind-routing:' || p_container_id || ':' || p_boot_id, 'UTF8'), 'sha1');",
        "    IF p_id IS NULL OR p_revision IS NULL OR p_revision < 1 OR p_control_id IS NULL\n"
        "       OR p_endpoint IS NULL OR pg_catalog.char_length(p_endpoint) NOT BETWEEN 1 AND 2048\n"
        "       OR p_container_id IS NULL OR pg_catalog.octet_length(p_container_id) > 16384\n"
        "       OR p_boot_id IS NULL OR pg_catalog.char_length(p_boot_id) NOT BETWEEN 1 AND 128\n"
        "       OR p_boot_id <> pg_catalog.btrim(p_boot_id) THEN\n"
        "        RETURN pg_catalog.jsonb_build_object('status','rejected','reason','invalid_identity');\n"
        "    END IF;\n"
        "    IF p_container_id = 'direct' THEN\n"
        "        v_kind := 'direct';\n"
        "        v_op_token := 'direct';\n"
        "        v_proc := NULL;\n"
        "    ELSIF p_container_id ~ '^[0-9a-f]{64}$' THEN\n"
        "        v_kind := 'container';\n"
        "        v_op_token := p_container_id;\n"
        "        v_proc := NULL;\n"
        "    ELSIF pg_catalog.left(p_container_id, 1) = '{' THEN\n"
        "        BEGIN\n"
        "            v_proc := p_container_id::jsonb;\n"
        "        EXCEPTION WHEN OTHERS THEN\n"
        "            RETURN pg_catalog.jsonb_build_object('status','rejected','reason','invalid_identity');\n"
        "        END;\n"
        "        IF pg_catalog.jsonb_typeof(v_proc) IS DISTINCT FROM 'object'\n"
        "           OR NOT (v_proc ?& ARRAY['pid','pgid','start_ticks','launch_generation','python_executable','venv_path','entrypoint','lockfile_sha256','entrypoint_sha256'])\n"
        "           OR (v_proc - ARRAY['pid','pgid','start_ticks','launch_generation','python_executable','venv_path','entrypoint','lockfile_sha256','entrypoint_sha256']) <> '{}'::jsonb\n"
        "           OR pg_catalog.jsonb_typeof(v_proc->'pid') IS DISTINCT FROM 'number'\n"
        "           OR COALESCE(v_proc->>'pid','') !~ '^[1-9][0-9]*$'\n"
        "           OR (v_proc->'pgid' IS DISTINCT FROM 'null'::jsonb\n"
        "               AND (pg_catalog.jsonb_typeof(v_proc->'pgid') IS DISTINCT FROM 'number'\n"
        "                    OR COALESCE(v_proc->>'pgid','') !~ '^[1-9][0-9]*$'))\n"
        "           OR (v_proc->'start_ticks' IS DISTINCT FROM 'null'::jsonb\n"
        "               AND (pg_catalog.jsonb_typeof(v_proc->'start_ticks') IS DISTINCT FROM 'string'\n"
        "                    OR COALESCE(v_proc->>'start_ticks','') !~ '^[0-9]+$'))\n"
        "           OR pg_catalog.jsonb_typeof(v_proc->'launch_generation') IS DISTINCT FROM 'number'\n"
        "           OR COALESCE(v_proc->>'launch_generation','') !~ '^[1-9][0-9]*$'\n"
        "           OR pg_catalog.jsonb_typeof(v_proc->'python_executable') IS DISTINCT FROM 'string'\n"
        "           OR COALESCE(v_proc->>'python_executable','') = ''\n"
        "           OR pg_catalog.jsonb_typeof(v_proc->'venv_path') IS DISTINCT FROM 'string'\n"
        "           OR COALESCE(v_proc->>'venv_path','') = ''\n"
        "           OR pg_catalog.jsonb_typeof(v_proc->'entrypoint') IS DISTINCT FROM 'array'\n"
        "           OR pg_catalog.jsonb_array_length(v_proc->'entrypoint') NOT BETWEEN 1 AND 64\n"
        "           OR COALESCE(v_proc->>'lockfile_sha256','') !~ '^[0-9a-f]{64}$'\n"
        "           OR COALESCE(v_proc->>'entrypoint_sha256','') !~ '^[0-9a-f]{64}$' THEN\n"
        "            RETURN pg_catalog.jsonb_build_object('status','rejected','reason','invalid_identity');\n"
        "        END IF;\n"
        "        v_kind := 'uv_venv';\n"
        "        v_op_token := 'uv_venv:' || (v_proc->>'launch_generation') || ':' || (v_proc->>'pid') || ':'\n"
        "            || COALESCE(v_proc->>'pgid','none') || ':' || COALESCE(v_proc->>'start_ticks','none') || ':'\n"
        "            || (v_proc->>'lockfile_sha256') || ':' || (v_proc->>'entrypoint_sha256');\n"
        "    ELSE\n"
        "        RETURN pg_catalog.jsonb_build_object('status','rejected','reason','invalid_identity');\n"
        "    END IF;\n"
        "    digest := public.digest(pg_catalog.uuid_send(p_id) || pg_catalog.convert_to(\n"
        "        'plugin:bind-routing:' || v_op_token || ':' || p_boot_id, 'UTF8'), 'sha1');",
    ),
    (
        "    is_direct := coalesce(r.extra_params #>> '{plugin,execution_mode}','container') = 'direct';\n"
        "    IF is_direct THEN\n"
        "        IF p_container_id IS DISTINCT FROM 'direct' OR r.gpu_resource_id IS NOT NULL THEN\n"
        "            RETURN pg_catalog.jsonb_build_object('status','rejected','reason','invalid_identity');\n"
        "        END IF;",
        "    is_direct := coalesce(r.extra_params #>> '{plugin,execution_mode}','container') = 'direct';\n"
        "    is_uv_venv := coalesce(r.extra_params #>> '{plugin,execution_mode}','container') = 'uv_venv';\n"
        "    IF coalesce(r.extra_params #>> '{plugin,execution_mode}','container') IS DISTINCT FROM v_kind THEN\n"
        "        RETURN pg_catalog.jsonb_build_object('status','rejected','reason','invalid_identity');\n"
        "    END IF;\n"
        "    IF is_direct THEN\n"
        "        IF v_kind IS DISTINCT FROM 'direct' OR r.gpu_resource_id IS NOT NULL THEN\n"
        "            RETURN pg_catalog.jsonb_build_object('status','rejected','reason','invalid_identity');\n"
        "        END IF;",
    ),
    (
        "    ELSE\n"
        "        IF p_container_id = 'direct' THEN\n"
        "            RETURN pg_catalog.jsonb_build_object('status','rejected','reason','invalid_identity');\n"
        "        END IF;",
        "    ELSIF is_uv_venv THEN\n"
        "        SELECT * INTO t FROM yoao_inference_gpu_v1.installation_terminal_intents\n"
        "          WHERE backend_registry_id=p_id FOR UPDATE;\n"
        "        IF NOT FOUND THEN\n"
        "            RETURN pg_catalog.jsonb_build_object('status','not_replacement');\n"
        "        END IF;\n"
        "        SELECT * INTO m FROM public.gpu_backend_memberships\n"
        "          WHERE backend_registry_id=p_id AND gpu_resource_id=r.gpu_resource_id FOR UPDATE;\n"
        "        SELECT * INTO f FROM public.gpu_backend_fences WHERE backend_registry_id=p_id FOR UPDATE;\n"
        "        SELECT * INTO s FROM yoao_inference_routing_v1.registry_state WHERE registry_id=p_id FOR UPDATE;\n"
        "        IF r.url IS DISTINCT FROM p_endpoint\n"
        "           OR r.extra_params #>> '{plugin,installation_id}' IS DISTINCT FROM p_id::text\n"
        "           OR r.extra_params #> '{plugin,revision}' IS DISTINCT FROM pg_catalog.to_jsonb(p_revision)\n"
        "           OR r.extra_params #>> '{plugin,status}' NOT IN ('prepared','disabled')\n"
        "           OR r.extra_params #>> '{plugin,status}' IS NULL\n"
        "           OR r.extra_params #>> '{plugin,manifest,resource,device}' IS DISTINCT FROM 'cuda'\n"
        "           OR r.gpu_resource_id IS NULL\n"
        "           OR r.extra_params #>> '{plugin,resource,gpu_resource_id}' IS DISTINCT FROM r.gpu_resource_id\n"
        "           OR r.extra_params #>> '{plugin_lifecycle,launch,installation_id}' IS DISTINCT FROM p_id::text\n"
        "           OR r.extra_params #>> '{plugin_lifecycle,launch,registry_id}' IS DISTINCT FROM p_id::text\n"
        "           OR r.extra_params #> '{plugin_lifecycle,launch,resource}' IS DISTINCT FROM r.extra_params #> '{plugin,resource}'\n"
        "           OR r.extra_params #> '{plugin_lifecycle,launch,entrypoint}' IS DISTINCT FROM r.extra_params #> '{plugin,manifest,entrypoint}'\n"
        "           OR r.extra_params #>> '{plugin_lifecycle,launch,lockfile_sha256}' IS DISTINCT FROM r.extra_params #>> '{plugin,manifest,lockfile_sha256}'\n"
        "           OR ((r.extra_params #> '{plugin_lifecycle,launch}') - ARRAY['installation_id','registry_id','resource']) IS DISTINCT FROM v_proc\n"
        "           OR ((r.extra_params #> '{plugin_lifecycle,qualification}') IS NOT NULL\n"
        "               AND (r.extra_params #> '{plugin_lifecycle,qualification}') <> 'null'::jsonb\n"
        "               AND (pg_catalog.jsonb_typeof(r.extra_params #> '{plugin_lifecycle,qualification}') IS DISTINCT FROM 'object'\n"
        "                    OR (r.extra_params #> '{plugin_lifecycle,qualification}') - ARRAY['report','sha256'] IS DISTINCT FROM '{}'::jsonb\n"
        "                    OR pg_catalog.jsonb_typeof(r.extra_params #> '{plugin_lifecycle,qualification,report}') IS DISTINCT FROM 'object'\n"
        "                    OR COALESCE(r.extra_params #>> '{plugin_lifecycle,qualification,sha256}','') !~ '^[0-9a-f]{64}$'))\n"
        "           OR pg_catalog.jsonb_typeof(r.extra_params #> '{plugin_lifecycle,stopped}') IS DISTINCT FROM 'array'\n"
        "           OR EXISTS (SELECT 1 FROM pg_catalog.jsonb_array_elements(CASE WHEN pg_catalog.jsonb_typeof(r.extra_params #> '{plugin_lifecycle,stopped}')='array' THEN r.extra_params #> '{plugin_lifecycle,stopped}' ELSE '[]'::jsonb END) x\n"
        "                      WHERE x->'process_identity'=v_proc OR x->>'boot_id'=p_boot_id\n"
        "                         OR (COALESCE(x #>> '{process_identity,launch_generation}','') ~ '^[1-9][0-9]*$'\n"
        "                             AND (x #>> '{process_identity,launch_generation}')::bigint >= (v_proc->>'launch_generation')::bigint)\n"
        "                         OR (v_proc->'start_ticks' IS DISTINCT FROM 'null'::jsonb\n"
        "                             AND x #>> '{process_identity,pid}' = v_proc->>'pid'\n"
        "                             AND x #>> '{process_identity,start_ticks}' = v_proc->>'start_ticks'))\n"
        "           OR m.backend_registry_id IS NULL OR m.state IS DISTINCT FROM 'active'\n"
        "           OR f.backend_registry_id IS NULL OR s.registry_id IS NULL\n"
        "           OR NOT t.settled OR t.membership_epoch IS DISTINCT FROM m.membership_epoch\n"
        "           OR t.generation > f.generation_high_water OR t.control_epoch > f.control_epoch_high_water\n"
        "           OR t.runtime_epoch > f.runtime_epoch_high_water\n"
        "           OR t.revision IS NULL OR pg_catalog.jsonb_typeof(t.revision) IS DISTINCT FROM 'number'\n"
        "           OR (t.revision #>> '{}')::numeric >= p_revision\n"
        "           OR t.request->>'registry_id' IS DISTINCT FROM p_id::text\n"
        "           OR t.request->>'resource_id' IS DISTINCT FROM r.gpu_resource_id\n"
        "           OR t.request->>'endpoint' IS DISTINCT FROM p_endpoint\n"
        "           OR pg_catalog.jsonb_typeof(t.request->'process_identity') IS DISTINCT FROM 'object'\n"
        "           OR (t.request ? 'container_id')\n"
        "           OR COALESCE(t.request->>'boot_id','') = ''\n"
        "           OR t.request->'process_identity'=v_proc OR t.request->>'boot_id'=p_boot_id\n"
        "           OR COALESCE(t.request #>> '{process_identity,launch_generation}','') !~ '^[1-9][0-9]*$'\n"
        "           OR (t.request #>> '{process_identity,launch_generation}')::bigint >= (v_proc->>'launch_generation')::bigint\n"
        "           OR NOT EXISTS (SELECT 1 FROM pg_catalog.jsonb_array_elements(CASE WHEN pg_catalog.jsonb_typeof(r.extra_params #> '{plugin_lifecycle,stopped}')='array' THEN r.extra_params #> '{plugin_lifecycle,stopped}' ELSE '[]'::jsonb END) x\n"
        "                          WHERE x->'process_identity'=t.request->'process_identity' AND x->>'boot_id'=t.request->>'boot_id') THEN\n"
        "            RETURN pg_catalog.jsonb_build_object('status','rejected','reason','replacement_unproven');\n"
        "        END IF;\n"
        "    ELSE\n"
        "        IF v_kind IS DISTINCT FROM 'container' THEN\n"
        "            RETURN pg_catalog.jsonb_build_object('status','rejected','reason','invalid_identity');\n"
        "        END IF;",
    ),
    (
        "    IF b.control_id IS NOT NULL AND (b.registry_id IS DISTINCT FROM p_id OR b.revision IS DISTINCT FROM p_revision\n"
        "       OR b.endpoint IS DISTINCT FROM p_endpoint OR b.container_id IS DISTINCT FROM p_container_id\n"
        "       OR b.boot_id IS DISTINCT FROM p_boot_id) THEN\n"
        "        RETURN pg_catalog.jsonb_build_object('status','rejected','reason','binding_changed');\n"
        "    END IF;",
        "    IF b.control_id IS NOT NULL AND (b.registry_id IS DISTINCT FROM p_id OR b.revision IS DISTINCT FROM p_revision\n"
        "       OR b.endpoint IS DISTINCT FROM p_endpoint\n"
        "       OR (v_kind = 'uv_venv' AND (b.container_id IS NOT NULL OR b.process_identity IS DISTINCT FROM v_proc))\n"
        "       OR (v_kind <> 'uv_venv' AND (b.process_identity IS NOT NULL OR b.container_id IS DISTINCT FROM p_container_id))\n"
        "       OR b.boot_id IS DISTINCT FROM p_boot_id) THEN\n"
        "        RETURN pg_catalog.jsonb_build_object('status','rejected','reason','binding_changed');\n"
        "    END IF;",
    ),
    (
        "        INSERT INTO yoao_inference_routing_v1.plugin_replacement_bindings\n"
        "          (control_id,registry_id,revision,endpoint,container_id,boot_id)\n"
        "        VALUES (p_control_id,p_id,p_revision,p_endpoint,p_container_id,p_boot_id);",
        "        INSERT INTO yoao_inference_routing_v1.plugin_replacement_bindings\n"
        "          (control_id,registry_id,revision,endpoint,container_id,process_identity,boot_id)\n"
        "        VALUES (\n"
        "          p_control_id,p_id,p_revision,p_endpoint,\n"
        "          CASE WHEN v_kind = 'uv_venv' THEN NULL ELSE p_container_id END,\n"
        "          CASE WHEN v_kind = 'uv_venv' THEN v_proc ELSE NULL END,\n"
        "          p_boot_id\n"
        "        );",
    ),
]


_GPU_AUTHORITY_PATCHES: list[tuple[str, str]] = [
    (
        "    v_install_control yoao_inference_gpu_v1.installation_control_intents%ROWTYPE;",
        "    v_install_control yoao_inference_gpu_v1.installation_control_intents%ROWTYPE;\n"
        "    v_proc jsonb;\n"
        "    v_is_uv boolean;",
    ),
    (
        "    ELSIF p_action='installation_control' THEN\n"
        "        IF NOT yoao_inference_gpu_v1._exact_keys(v_args,ARRAY['request','phase','residency','probe_started_at','token_expires_at'])\n"
        "           OR v_args->>'phase' NOT IN ('reset','mode_enforce')\n"
        "           OR NOT yoao_inference_gpu_v1._exact_keys(v_args->'request',ARRAY['registry_id','resource_id','endpoint','boot_id','operation_id','container_id','pool_ids'])\n"
        "           OR pg_catalog.jsonb_typeof(v_args->'request'->'pool_ids') IS DISTINCT FROM 'array'\n"
        "           OR NOT yoao_inference_gpu_v1._residency_shape(v_args->'residency') THEN\n"
        "            PERFORM yoao_inference_gpu_v1._fail();\n"
        "        END IF;\n"
        "        v_expected:=v_args->'request'; v_residency:=v_args->'residency';\n"
        "        v_id:=yoao_inference_gpu_v1._uuid(v_expected->'registry_id');\n"
        "        v_resource:=yoao_inference_gpu_v1._resource(v_expected->'resource_id');\n"
        "        v_id2:=yoao_inference_gpu_v1._uuid(v_expected->'operation_id');\n"
        "        v_boot:=yoao_inference_gpu_v1._string(v_expected->'boot_id',128);\n"
        "        v_text:=yoao_inference_gpu_v1._string(v_expected->'endpoint',2048);\n"
        "        v_reason:=yoao_inference_gpu_v1._string(v_expected->'container_id',64);\n"
        "        v_operation:=yoao_inference_gpu_v1._string(v_args->'phase',16);\n"
        "        v_probe_started:=yoao_inference_gpu_v1._timestamp(v_args->'probe_started_at');\n"
        "        v_time:=yoao_inference_gpu_v1._timestamp(v_args->'token_expires_at');\n"
        "        IF v_reason !~ '^[0-9a-f]{64}$'\n"
        "           OR v_expected->'pool_ids' IS DISTINCT FROM\n"
        "              (SELECT pg_catalog.jsonb_agg(k ORDER BY k) FROM pg_catalog.jsonb_object_keys(v_residency->'pools') p(k)) THEN\n"
        "            PERFORM yoao_inference_gpu_v1._fail();\n"
        "        END IF;",
        "    ELSIF p_action='installation_control' THEN\n"
        "        IF NOT yoao_inference_gpu_v1._exact_keys(v_args,ARRAY['request','phase','residency','probe_started_at','token_expires_at'])\n"
        "           OR v_args->>'phase' NOT IN ('reset','mode_enforce')\n"
        "           OR NOT (\n"
        "               yoao_inference_gpu_v1._exact_keys(v_args->'request',ARRAY['registry_id','resource_id','endpoint','boot_id','operation_id','container_id','pool_ids'])\n"
        "               OR yoao_inference_gpu_v1._exact_keys(v_args->'request',ARRAY['registry_id','resource_id','endpoint','boot_id','operation_id','process_identity','pool_ids'])\n"
        "           )\n"
        "           OR pg_catalog.jsonb_typeof(v_args->'request'->'pool_ids') IS DISTINCT FROM 'array'\n"
        "           OR NOT yoao_inference_gpu_v1._residency_shape(v_args->'residency') THEN\n"
        "            PERFORM yoao_inference_gpu_v1._fail();\n"
        "        END IF;\n"
        "        v_expected:=v_args->'request'; v_residency:=v_args->'residency';\n"
        "        v_is_uv := v_expected ? 'process_identity';\n"
        "        v_id:=yoao_inference_gpu_v1._uuid(v_expected->'registry_id');\n"
        "        v_resource:=yoao_inference_gpu_v1._resource(v_expected->'resource_id');\n"
        "        v_id2:=yoao_inference_gpu_v1._uuid(v_expected->'operation_id');\n"
        "        v_boot:=yoao_inference_gpu_v1._string(v_expected->'boot_id',128);\n"
        "        v_text:=yoao_inference_gpu_v1._string(v_expected->'endpoint',2048);\n"
        "        v_operation:=yoao_inference_gpu_v1._string(v_args->'phase',16);\n"
        "        v_probe_started:=yoao_inference_gpu_v1._timestamp(v_args->'probe_started_at');\n"
        "        v_time:=yoao_inference_gpu_v1._timestamp(v_args->'token_expires_at');\n"
        "        IF v_is_uv THEN\n"
        "            v_reason := NULL;\n"
        "            v_proc := v_expected->'process_identity';\n"
        "            IF NOT yoao_inference_gpu_v1._exact_keys(v_proc,ARRAY['pid','pgid','start_ticks','launch_generation','python_executable','venv_path','entrypoint','lockfile_sha256','entrypoint_sha256'])\n"
        "               OR pg_catalog.jsonb_typeof(v_proc->'entrypoint') IS DISTINCT FROM 'array'\n"
        "               OR pg_catalog.jsonb_array_length(v_proc->'entrypoint') NOT BETWEEN 1 AND 64\n"
        "               OR EXISTS(SELECT 1 FROM pg_catalog.jsonb_array_elements(v_proc->'entrypoint') e(value) WHERE pg_catalog.jsonb_typeof(e.value) IS DISTINCT FROM 'string' OR pg_catalog.btrim(e.value#>>'{}')='')\n"
        "               OR yoao_inference_gpu_v1._string(v_proc->'lockfile_sha256',64) !~ '^[0-9a-f]{64}$'\n"
        "               OR yoao_inference_gpu_v1._string(v_proc->'entrypoint_sha256',64) !~ '^[0-9a-f]{64}$'\n"
        "               OR (v_proc->'start_ticks' IS DISTINCT FROM 'null'::jsonb AND yoao_inference_gpu_v1._string(v_proc->'start_ticks',64) !~ '^[0-9]+$') THEN\n"
        "                PERFORM yoao_inference_gpu_v1._fail();\n"
        "            END IF;\n"
        "            PERFORM yoao_inference_gpu_v1._int(v_proc->'pid',1,2147483647);\n"
        "            IF v_proc->'pgid' IS DISTINCT FROM 'null'::jsonb THEN\n"
        "                PERFORM yoao_inference_gpu_v1._int(v_proc->'pgid',1,2147483647);\n"
        "            END IF;\n"
        "            PERFORM yoao_inference_gpu_v1._int(v_proc->'launch_generation',1,9223372036854775807);\n"
        "            PERFORM yoao_inference_gpu_v1._string(v_proc->'python_executable',512);\n"
        "            PERFORM yoao_inference_gpu_v1._string(v_proc->'venv_path',512);\n"
        "        ELSE\n"
        "            v_proc := NULL;\n"
        "            v_reason:=yoao_inference_gpu_v1._string(v_expected->'container_id',64);\n"
        "            IF v_reason !~ '^[0-9a-f]{64}$' THEN\n"
        "                PERFORM yoao_inference_gpu_v1._fail();\n"
        "            END IF;\n"
        "        END IF;\n"
        "        IF v_expected->'pool_ids' IS DISTINCT FROM\n"
        "           (SELECT pg_catalog.jsonb_agg(k ORDER BY k) FROM pg_catalog.jsonb_object_keys(v_residency->'pools') p(k)) THEN\n"
        "            PERFORM yoao_inference_gpu_v1._fail();\n"
        "        END IF;",
    ),
    (
        "           OR v_registry.extra_params #>> '{plugin,resource,gpu_resource_id}' IS DISTINCT FROM v_resource\n"
        "           OR v_registry.extra_params #>> '{plugin_lifecycle,launch,container_id}' IS DISTINCT FROM v_reason\n"
        "           OR v_registry.extra_params #>> '{plugin_lifecycle,launch,registry_id}' IS DISTINCT FROM v_id::text\n"
        "           OR v_registry.extra_params #> '{plugin_lifecycle,launch,resource}' IS DISTINCT FROM v_registry.extra_params #> '{plugin,resource}'\n"
        "           OR pg_catalog.jsonb_typeof(v_registry.extra_params #> '{plugin_lifecycle,stopped}') IS DISTINCT FROM 'array'\n"
        "           OR EXISTS(SELECT 1 FROM pg_catalog.jsonb_array_elements(CASE WHEN pg_catalog.jsonb_typeof(v_registry.extra_params #> '{plugin_lifecycle,stopped}')='array' THEN v_registry.extra_params #> '{plugin_lifecycle,stopped}' ELSE '[]'::jsonb END) s(value)\n"
        "                     WHERE s.value->>'container_id'=v_reason OR s.value->>'boot_id'=v_boot)",
        "           OR v_registry.extra_params #>> '{plugin,resource,gpu_resource_id}' IS DISTINCT FROM v_resource\n"
        "           OR COALESCE(v_registry.extra_params #>> '{plugin,execution_mode}','container') IS DISTINCT FROM (CASE WHEN v_is_uv THEN 'uv_venv' ELSE 'container' END)\n"
        "           OR (NOT v_is_uv AND v_registry.extra_params #>> '{plugin_lifecycle,launch,container_id}' IS DISTINCT FROM v_reason)\n"
        "           OR (v_is_uv AND (((v_registry.extra_params #> '{plugin_lifecycle,launch}') - ARRAY['installation_id','registry_id','resource']) IS DISTINCT FROM v_proc\n"
        "                            OR v_registry.extra_params #>> '{plugin_lifecycle,launch,installation_id}' IS DISTINCT FROM v_id::text))\n"
        "           OR v_registry.extra_params #>> '{plugin_lifecycle,launch,registry_id}' IS DISTINCT FROM v_id::text\n"
        "           OR v_registry.extra_params #> '{plugin_lifecycle,launch,resource}' IS DISTINCT FROM v_registry.extra_params #> '{plugin,resource}'\n"
        "           OR pg_catalog.jsonb_typeof(v_registry.extra_params #> '{plugin_lifecycle,stopped}') IS DISTINCT FROM 'array'\n"
        "           OR EXISTS(SELECT 1 FROM pg_catalog.jsonb_array_elements(CASE WHEN pg_catalog.jsonb_typeof(v_registry.extra_params #> '{plugin_lifecycle,stopped}')='array' THEN v_registry.extra_params #> '{plugin_lifecycle,stopped}' ELSE '[]'::jsonb END) s(value)\n"
        "                     WHERE s.value->>'boot_id'=v_boot\n"
        "                        OR (NOT v_is_uv AND s.value->>'container_id'=v_reason)\n"
        "                        OR (v_is_uv AND (s.value->'process_identity'=v_proc\n"
        "                                         OR (COALESCE(s.value #>> '{process_identity,launch_generation}','') ~ '^[1-9][0-9]*$'\n"
        "                                             AND (s.value #>> '{process_identity,launch_generation}')::bigint >= (v_proc->>'launch_generation')::bigint)\n"
        "                                         OR (v_proc->'start_ticks' IS DISTINCT FROM 'null'::jsonb\n"
        "                                             AND s.value #>> '{process_identity,pid}'=v_proc->>'pid'\n"
        "                                             AND s.value #>> '{process_identity,start_ticks}'=v_proc->>'start_ticks'))))",
    ),
    (
        "    ELSIF p_action='installation_terminal' THEN\n"
        "        IF NOT yoao_inference_gpu_v1._exact_keys(v_args,ARRAY['phase','request','residency','preparation','token_expires_at','ledger_source_generation','probe_started_at'])\n"
        "           OR v_args->>'phase' NOT IN ('reserve','authorize','prove_idle','verify','commit')\n"
        "           OR NOT yoao_inference_gpu_v1._exact_keys(v_args->'request',ARRAY['registry_id','resource_id','endpoint','boot_id','operation_id','container_id','pool_ids'])\n"
        "           OR pg_catalog.jsonb_typeof(v_args->'request'->'pool_ids') IS DISTINCT FROM 'array'\n"
        "           OR pg_catalog.jsonb_array_length(v_args->'request'->'pool_ids')=0\n"
        "           OR NOT yoao_inference_gpu_v1._residency_shape(v_args->'residency') THEN\n"
        "            PERFORM yoao_inference_gpu_v1._fail();\n"
        "        END IF;\n"
        "        v_expected:=v_args->'request';\n"
        "        v_residency:=v_args->'residency';\n"
        "        v_id:=yoao_inference_gpu_v1._uuid(v_expected->'registry_id');\n"
        "        v_resource:=yoao_inference_gpu_v1._resource(v_expected->'resource_id');\n"
        "        v_id2:=yoao_inference_gpu_v1._uuid(v_expected->'operation_id');\n"
        "        v_boot:=yoao_inference_gpu_v1._string(v_expected->'boot_id',128);\n"
        "        v_text:=yoao_inference_gpu_v1._string(v_expected->'endpoint',2048);\n"
        "        v_reason:=yoao_inference_gpu_v1._string(v_expected->'container_id',64);\n"
        "        v_time:=yoao_inference_gpu_v1._timestamp(v_args->'token_expires_at');\n"
        "        IF v_args->'ledger_source_generation' IS DISTINCT FROM 'null'::jsonb\n"
        "           AND (pg_catalog.jsonb_typeof(v_args->'ledger_source_generation') IS DISTINCT FROM 'string'\n"
        "                OR v_args->>'ledger_source_generation' !~ '^[1-9][0-9]{0,18}$'\n"
        "                OR (v_args->>'ledger_source_generation')::numeric>9223372036854775807) THEN\n"
        "            PERFORM yoao_inference_gpu_v1._fail();\n"
        "        END IF;\n"
        "        IF v_reason !~ '^[0-9a-f]{64}$'\n"
        "           OR EXISTS(SELECT 1 FROM pg_catalog.jsonb_array_elements(v_expected->'pool_ids') x(value)",
        "    ELSIF p_action='installation_terminal' THEN\n"
        "        IF NOT yoao_inference_gpu_v1._exact_keys(v_args,ARRAY['phase','request','residency','preparation','token_expires_at','ledger_source_generation','probe_started_at'])\n"
        "           OR v_args->>'phase' NOT IN ('reserve','authorize','prove_idle','verify','commit')\n"
        "           OR NOT (\n"
        "               yoao_inference_gpu_v1._exact_keys(v_args->'request',ARRAY['registry_id','resource_id','endpoint','boot_id','operation_id','container_id','pool_ids'])\n"
        "               OR yoao_inference_gpu_v1._exact_keys(v_args->'request',ARRAY['registry_id','resource_id','endpoint','boot_id','operation_id','process_identity','pool_ids'])\n"
        "           )\n"
        "           OR pg_catalog.jsonb_typeof(v_args->'request'->'pool_ids') IS DISTINCT FROM 'array'\n"
        "           OR pg_catalog.jsonb_array_length(v_args->'request'->'pool_ids')=0\n"
        "           OR NOT yoao_inference_gpu_v1._residency_shape(v_args->'residency') THEN\n"
        "            PERFORM yoao_inference_gpu_v1._fail();\n"
        "        END IF;\n"
        "        v_expected:=v_args->'request';\n"
        "        v_residency:=v_args->'residency';\n"
        "        v_is_uv := v_expected ? 'process_identity';\n"
        "        v_id:=yoao_inference_gpu_v1._uuid(v_expected->'registry_id');\n"
        "        v_resource:=yoao_inference_gpu_v1._resource(v_expected->'resource_id');\n"
        "        v_id2:=yoao_inference_gpu_v1._uuid(v_expected->'operation_id');\n"
        "        v_boot:=yoao_inference_gpu_v1._string(v_expected->'boot_id',128);\n"
        "        v_text:=yoao_inference_gpu_v1._string(v_expected->'endpoint',2048);\n"
        "        v_time:=yoao_inference_gpu_v1._timestamp(v_args->'token_expires_at');\n"
        "        IF v_args->'ledger_source_generation' IS DISTINCT FROM 'null'::jsonb\n"
        "           AND (pg_catalog.jsonb_typeof(v_args->'ledger_source_generation') IS DISTINCT FROM 'string'\n"
        "                OR v_args->>'ledger_source_generation' !~ '^[1-9][0-9]{0,18}$'\n"
        "                OR (v_args->>'ledger_source_generation')::numeric>9223372036854775807) THEN\n"
        "            PERFORM yoao_inference_gpu_v1._fail();\n"
        "        END IF;\n"
        "        IF v_is_uv THEN\n"
        "            v_reason := NULL;\n"
        "            v_proc := v_expected->'process_identity';\n"
        "            IF NOT yoao_inference_gpu_v1._exact_keys(v_proc,ARRAY['pid','pgid','start_ticks','launch_generation','python_executable','venv_path','entrypoint','lockfile_sha256','entrypoint_sha256'])\n"
        "               OR pg_catalog.jsonb_typeof(v_proc->'entrypoint') IS DISTINCT FROM 'array'\n"
        "               OR pg_catalog.jsonb_array_length(v_proc->'entrypoint') NOT BETWEEN 1 AND 64\n"
        "               OR EXISTS(SELECT 1 FROM pg_catalog.jsonb_array_elements(v_proc->'entrypoint') e(value) WHERE pg_catalog.jsonb_typeof(e.value) IS DISTINCT FROM 'string' OR pg_catalog.btrim(e.value#>>'{}')='')\n"
        "               OR yoao_inference_gpu_v1._string(v_proc->'lockfile_sha256',64) !~ '^[0-9a-f]{64}$'\n"
        "               OR yoao_inference_gpu_v1._string(v_proc->'entrypoint_sha256',64) !~ '^[0-9a-f]{64}$'\n"
        "               OR (v_proc->'start_ticks' IS DISTINCT FROM 'null'::jsonb AND yoao_inference_gpu_v1._string(v_proc->'start_ticks',64) !~ '^[0-9]+$') THEN\n"
        "                PERFORM yoao_inference_gpu_v1._fail();\n"
        "            END IF;\n"
        "            PERFORM yoao_inference_gpu_v1._int(v_proc->'pid',1,2147483647);\n"
        "            IF v_proc->'pgid' IS DISTINCT FROM 'null'::jsonb THEN\n"
        "                PERFORM yoao_inference_gpu_v1._int(v_proc->'pgid',1,2147483647);\n"
        "            END IF;\n"
        "            PERFORM yoao_inference_gpu_v1._int(v_proc->'launch_generation',1,9223372036854775807);\n"
        "            PERFORM yoao_inference_gpu_v1._string(v_proc->'python_executable',512);\n"
        "            PERFORM yoao_inference_gpu_v1._string(v_proc->'venv_path',512);\n"
        "        ELSE\n"
        "            v_proc := NULL;\n"
        "            v_reason:=yoao_inference_gpu_v1._string(v_expected->'container_id',64);\n"
        "            IF v_reason !~ '^[0-9a-f]{64}$' THEN\n"
        "                PERFORM yoao_inference_gpu_v1._fail();\n"
        "            END IF;\n"
        "        END IF;\n"
        "        IF EXISTS(SELECT 1 FROM pg_catalog.jsonb_array_elements(v_expected->'pool_ids') x(value)",
    ),
    (
        "           OR v_registry.extra_params #>> '{plugin,resource,gpu_resource_id}' IS DISTINCT FROM v_resource\n"
        "           OR v_registry.extra_params #>> '{plugin_lifecycle,launch,container_id}' IS DISTINCT FROM v_reason\n"
        "           OR v_registry.extra_params #>> '{plugin_lifecycle,launch,registry_id}' IS DISTINCT FROM v_id::text\n"
        "           OR v_registry.extra_params #> '{plugin_lifecycle,launch,resource}' IS DISTINCT FROM v_registry.extra_params #> '{plugin,resource}'\n"
        "           OR pg_catalog.jsonb_typeof(v_registry.extra_params #> '{plugin_lifecycle,stopped}') IS DISTINCT FROM 'array'\n"
        "           OR EXISTS(SELECT 1 FROM pg_catalog.jsonb_array_elements(CASE WHEN pg_catalog.jsonb_typeof(v_registry.extra_params #> '{plugin_lifecycle,stopped}')='array' THEN v_registry.extra_params #> '{plugin_lifecycle,stopped}' ELSE '[]'::jsonb END) s(value)\n"
        "                     WHERE s.value->>'container_id'=v_reason OR s.value->>'boot_id'=v_boot)",
        "           OR v_registry.extra_params #>> '{plugin,resource,gpu_resource_id}' IS DISTINCT FROM v_resource\n"
        "           OR COALESCE(v_registry.extra_params #>> '{plugin,execution_mode}','container') IS DISTINCT FROM (CASE WHEN v_is_uv THEN 'uv_venv' ELSE 'container' END)\n"
        "           OR (NOT v_is_uv AND v_registry.extra_params #>> '{plugin_lifecycle,launch,container_id}' IS DISTINCT FROM v_reason)\n"
        "           OR (v_is_uv AND (((v_registry.extra_params #> '{plugin_lifecycle,launch}') - ARRAY['installation_id','registry_id','resource']) IS DISTINCT FROM v_proc\n"
        "                            OR v_registry.extra_params #>> '{plugin_lifecycle,launch,installation_id}' IS DISTINCT FROM v_id::text))\n"
        "           OR v_registry.extra_params #>> '{plugin_lifecycle,launch,registry_id}' IS DISTINCT FROM v_id::text\n"
        "           OR v_registry.extra_params #> '{plugin_lifecycle,launch,resource}' IS DISTINCT FROM v_registry.extra_params #> '{plugin,resource}'\n"
        "           OR pg_catalog.jsonb_typeof(v_registry.extra_params #> '{plugin_lifecycle,stopped}') IS DISTINCT FROM 'array'\n"
        "           OR EXISTS(SELECT 1 FROM pg_catalog.jsonb_array_elements(CASE WHEN pg_catalog.jsonb_typeof(v_registry.extra_params #> '{plugin_lifecycle,stopped}')='array' THEN v_registry.extra_params #> '{plugin_lifecycle,stopped}' ELSE '[]'::jsonb END) s(value)\n"
        "                     WHERE s.value->>'boot_id'=v_boot\n"
        "                        OR (NOT v_is_uv AND s.value->>'container_id'=v_reason)\n"
        "                        OR (v_is_uv AND (s.value->'process_identity'=v_proc\n"
        "                                         OR (COALESCE(s.value #>> '{process_identity,launch_generation}','') ~ '^[1-9][0-9]*$'\n"
        "                                             AND (s.value #>> '{process_identity,launch_generation}')::bigint >= (v_proc->>'launch_generation')::bigint)\n"
        "                                         OR (v_proc->'start_ticks' IS DISTINCT FROM 'null'::jsonb\n"
        "                                             AND s.value #>> '{process_identity,pid}'=v_proc->>'pid'\n"
        "                                             AND s.value #>> '{process_identity,start_ticks}'=v_proc->>'start_ticks'))))",
    ),
]


_TERMINAL_PROOF_PATCHES: list[tuple[str, str]] = [
    (
        "          AND t.request->>'container_id'=p_extra #>> '{plugin_lifecycle,proof,container_id}'",
        "          AND (\n"
        "              (COALESCE(p_extra #>> '{plugin,execution_mode}','container') = 'container'\n"
        "               AND (t.request ? 'container_id') AND NOT (t.request ? 'process_identity')\n"
        "               AND COALESCE(t.request->>'container_id','') ~ '^[0-9a-f]{64}$'\n"
        "               AND t.request->>'container_id'=p_extra #>> '{plugin_lifecycle,proof,container_id}')\n"
        "              OR (p_extra #>> '{plugin,execution_mode}' = 'uv_venv'\n"
        "                  AND (t.request ? 'process_identity') AND NOT (t.request ? 'container_id')\n"
        "                  AND pg_catalog.jsonb_typeof(t.request->'process_identity') = 'object'\n"
        "                  AND t.request->'process_identity' = ((p_extra #> '{plugin_lifecycle,proof}') - ARRAY['installation_id','registry_id','resource','endpoint','boot_id','control_epoch','generation','pool_ids','operation_id','revision']))\n"
        "          )",
    ),
]


_RETIREMENT_CLOSURE_PATCHES: list[tuple[str, str]] = [
    (
        "          AND t.request->>'container_id'=lifecycle #>> '{proof,container_id}'",
        "          AND (\n"
        "              (COALESCE(r.extra_params #>> '{plugin,execution_mode}','container') = 'container'\n"
        "               AND (t.request ? 'container_id') AND NOT (t.request ? 'process_identity')\n"
        "               AND COALESCE(t.request->>'container_id','') ~ '^[0-9a-f]{64}$'\n"
        "               AND t.request->>'container_id'=lifecycle #>> '{proof,container_id}')\n"
        "              OR (r.extra_params #>> '{plugin,execution_mode}' = 'uv_venv'\n"
        "                  AND (t.request ? 'process_identity') AND NOT (t.request ? 'container_id')\n"
        "                  AND pg_catalog.jsonb_typeof(t.request->'process_identity') = 'object'\n"
        "                  AND t.request->'process_identity' = ((lifecycle->'proof') - ARRAY['installation_id','registry_id','resource','endpoint','boot_id','control_epoch','generation','pool_ids','operation_id','revision']))\n"
        "          )",
    ),
    (
        "          AND lifecycle->'stopped' @> jsonb_build_array(jsonb_build_object(\n"
        "              'container_id',t.request->>'container_id','boot_id',t.request->>'boot_id'))",
        "          AND (\n"
        "              (COALESCE(r.extra_params #>> '{plugin,execution_mode}','container') = 'container'\n"
        "               AND lifecycle->'stopped' @> jsonb_build_array(jsonb_build_object(\n"
        "                   'container_id',t.request->>'container_id','boot_id',t.request->>'boot_id')))\n"
        "              OR (r.extra_params #>> '{plugin,execution_mode}' = 'uv_venv'\n"
        "                  AND lifecycle->'stopped' @> jsonb_build_array(jsonb_build_object(\n"
        "                      'process_identity',t.request->'process_identity','boot_id',t.request->>'boot_id')))\n"
        "          )",
    ),
]


_TERMINAL_ENDPOINT_PATCHES: list[tuple[str, str]] = [
    (
        "    IF NOT yoao_inference_gpu_v1._exact_keys(req,ARRAY['registry_id','resource_id','endpoint','boot_id','operation_id','container_id','pool_ids'])",
        "    IF NOT (\n"
        "        (yoao_inference_gpu_v1._exact_keys(req,ARRAY['registry_id','resource_id','endpoint','boot_id','operation_id','container_id','pool_ids'])\n"
        "         AND COALESCE(req->>'container_id','') ~ '^[0-9a-f]{64}$')\n"
        "        OR (yoao_inference_gpu_v1._exact_keys(req,ARRAY['registry_id','resource_id','endpoint','boot_id','operation_id','process_identity','pool_ids'])\n"
        "            AND yoao_inference_gpu_v1._exact_keys(req->'process_identity',ARRAY['pid','pgid','start_ticks','launch_generation','python_executable','venv_path','entrypoint','lockfile_sha256','entrypoint_sha256']))\n"
        "    )",
    ),
    (
        "    OR r.extra_params #>> '{plugin_lifecycle,launch,container_id}' IS DISTINCT FROM req->>'container_id'",
        "    OR (\n"
        "        (COALESCE(r.extra_params #>> '{plugin,execution_mode}','container') = 'container'\n"
        "         AND ((req ? 'process_identity') OR r.extra_params #>> '{plugin_lifecycle,launch,container_id}' IS DISTINCT FROM req->>'container_id'))\n"
        "        OR (r.extra_params #>> '{plugin,execution_mode}' = 'uv_venv'\n"
        "            AND ((req ? 'container_id') OR ((r.extra_params #> '{plugin_lifecycle,launch}') - ARRAY['installation_id','registry_id','resource']) IS DISTINCT FROM req->'process_identity'))\n"
        "        OR COALESCE(r.extra_params #>> '{plugin,execution_mode}','container') NOT IN ('container','uv_venv')\n"
        "    )",
    ),
]

_TRAINER_ANCHOR_SIGNATURE = "yoao_learning_v1.register_trainer_plugin(jsonb)"

_TRAINER_UPGRADE_STATEMENTS: tuple[str, ...] = (
    """
    ALTER TABLE yoao_learning_v1.trainer_plugins
        ADD COLUMN IF NOT EXISTS candidate_payload jsonb
        CHECK (
            candidate_payload IS NULL
            OR pg_catalog.jsonb_typeof(candidate_payload) = 'object'
        )
    """,
    """
    DROP INDEX IF EXISTS yoao_learning_v1.uq_trainer_plugins_active_framework
    """,
    """
    CREATE UNIQUE INDEX uq_trainer_plugins_active_framework
        ON yoao_learning_v1.trainer_plugins (framework_id)
        WHERE status = 'enabled'
    """,
    """
    CREATE OR REPLACE FUNCTION yoao_learning_v1._trainer_plugin_candidate_projection(
        p_row yoao_learning_v1.trainer_plugins
    ) RETURNS jsonb
    LANGUAGE sql
    IMMUTABLE
    SET search_path = pg_catalog, pg_temp
    AS $$
        SELECT pg_catalog.jsonb_build_object(
            'id', p_row.id,
            'plugin_id', p_row.plugin_id,
            'version', COALESCE(p_row.candidate_payload->'registration'->>'version', p_row.version),
            'extension_point', 'trainer',
            'framework_id', COALESCE(p_row.candidate_payload->'registration'->>'framework_id', p_row.framework_id),
            'display_name', COALESCE(p_row.candidate_payload->'registration'->>'display_name', p_row.display_name),
            'description', CASE
                WHEN p_row.candidate_payload->'registration' ? 'description'
                     AND pg_catalog.jsonb_typeof(p_row.candidate_payload->'registration'->'description') <> 'null'
                THEN p_row.candidate_payload->'registration'->>'description'
                ELSE NULL
            END,
            'homepage', CASE
                WHEN p_row.candidate_payload->'registration' ? 'homepage'
                     AND pg_catalog.jsonb_typeof(p_row.candidate_payload->'registration'->'homepage') <> 'null'
                THEN p_row.candidate_payload->'registration'->>'homepage'
                ELSE NULL
            END,
            'publisher', CASE
                WHEN p_row.candidate_payload->'registration' ? 'publisher'
                     AND pg_catalog.jsonb_typeof(p_row.candidate_payload->'registration'->'publisher') <> 'null'
                THEN p_row.candidate_payload->'registration'->>'publisher'
                ELSE NULL
            END,
            'license', CASE
                WHEN p_row.candidate_payload->'registration' ? 'license'
                     AND pg_catalog.jsonb_typeof(p_row.candidate_payload->'registration'->'license') <> 'null'
                THEN p_row.candidate_payload->'registration'->>'license'
                ELSE NULL
            END,
            'source_tier', COALESCE(p_row.candidate_payload->'registration'->>'source_tier', p_row.source_tier),
            'execution_mode', COALESCE(p_row.candidate_payload->'registration'->>'execution_mode', p_row.execution_mode),
            'status', COALESCE(p_row.candidate_payload->>'status', 'registered'),
            'revision', p_row.revision,
            'protocol_version', COALESCE(p_row.candidate_payload->'registration'->>'protocol_version', p_row.protocol_version),
            'artifact', CASE
                WHEN p_row.candidate_payload->'registration' ? 'artifact'
                     AND pg_catalog.jsonb_typeof(p_row.candidate_payload->'registration'->'artifact') <> 'null'
                THEN p_row.candidate_payload->'registration'->>'artifact'
                ELSE NULL
            END,
            'entrypoint', COALESCE(p_row.candidate_payload->'registration'->'entrypoint', p_row.entrypoint),
            'resource', COALESCE(p_row.candidate_payload->'registration'->'resource', '{}'::jsonb),
            'capabilities', COALESCE(p_row.candidate_payload->'registration'->'capabilities', p_row.capabilities),
            'manifest', COALESCE(p_row.candidate_payload->'registration'->'manifest', p_row.manifest),
            'capabilities_snapshot', COALESCE(p_row.candidate_payload->'registration'->'capabilities_snapshot', p_row.capabilities_snapshot),
            'capabilities_digest', COALESCE(p_row.candidate_payload->'registration'->>'capabilities_digest', p_row.capabilities_digest),
            'qualification_report_sha256', CASE
                WHEN p_row.candidate_payload ? 'qualification_report_sha256'
                     AND pg_catalog.jsonb_typeof(p_row.candidate_payload->'qualification_report_sha256') <> 'null'
                THEN p_row.candidate_payload->>'qualification_report_sha256'
                ELSE NULL
            END,
            'qualification_report', CASE
                WHEN p_row.candidate_payload ? 'qualification_report'
                     AND pg_catalog.jsonb_typeof(p_row.candidate_payload->'qualification_report') = 'object'
                THEN p_row.candidate_payload->'qualification_report'
                ELSE NULL
            END,
            'qualified_at', CASE
                WHEN p_row.candidate_payload ? 'qualified_at'
                     AND pg_catalog.jsonb_typeof(p_row.candidate_payload->'qualified_at') = 'string'
                THEN (p_row.candidate_payload->>'qualified_at')::timestamptz
                ELSE NULL
            END,
            'enabled_at', p_row.enabled_at,
            'disabled_at', p_row.disabled_at,
            'retired_at', p_row.retired_at,
            'created_at', p_row.created_at,
            'updated_at', p_row.updated_at
        );
    $$
    """,
    """
    REVOKE ALL ON FUNCTION yoao_learning_v1._trainer_plugin_candidate_projection(
        yoao_learning_v1.trainer_plugins
    ) FROM PUBLIC
    """,
    """
    CREATE OR REPLACE FUNCTION yoao_learning_v1.get_trainer_plugin_candidate(
        p_plugin_id text
    ) RETURNS jsonb
    LANGUAGE plpgsql
    STABLE
    SECURITY DEFINER
    SET search_path = pg_catalog, pg_temp
    AS $$
    DECLARE
        v_row yoao_learning_v1.trainer_plugins%ROWTYPE;
    BEGIN
        SELECT * INTO v_row
        FROM yoao_learning_v1.trainer_plugins
        WHERE plugin_id = p_plugin_id;
        IF NOT FOUND OR v_row.candidate_payload IS NULL THEN
            RETURN NULL;
        END IF;
        RETURN yoao_learning_v1._trainer_plugin_candidate_projection(v_row);
    END;
    $$
    """,
    """
    CREATE OR REPLACE FUNCTION yoao_learning_v1.clear_trainer_plugin_candidate(
        p_plugin_id text
    ) RETURNS jsonb
    LANGUAGE plpgsql
    SECURITY DEFINER
    SET search_path = pg_catalog, pg_temp
    AS $$
    DECLARE
        v_row yoao_learning_v1.trainer_plugins%ROWTYPE;
    BEGIN
        SELECT * INTO v_row
        FROM yoao_learning_v1.trainer_plugins
        WHERE plugin_id = p_plugin_id
        FOR UPDATE;
        IF NOT FOUND THEN
            RAISE EXCEPTION 'trainer_plugin_not_found' USING ERRCODE = 'P0002';
        END IF;
        IF v_row.candidate_payload IS NOT NULL THEN
            UPDATE yoao_learning_v1.trainer_plugins
            SET
                candidate_payload = NULL,
                updated_at = pg_catalog.now()
            WHERE id = v_row.id
            RETURNING * INTO v_row;
        END IF;
        RETURN yoao_learning_v1._trainer_plugin_projection(v_row);
    END;
    $$
    """,
    """
    CREATE OR REPLACE FUNCTION yoao_learning_v1.register_trainer_plugin(
        p_input jsonb
    ) RETURNS jsonb
    LANGUAGE plpgsql
    SECURITY DEFINER
    SET search_path = pg_catalog, pg_temp
    AS $$
    DECLARE
        v_plugin_id text := p_input->>'plugin_id';
        v_framework_id text := p_input->>'framework_id';
        v_existing yoao_learning_v1.trainer_plugins%ROWTYPE;
        v_row yoao_learning_v1.trainer_plugins%ROWTYPE;
        v_now timestamptz := pg_catalog.now();
    BEGIN
        IF v_plugin_id IS NULL OR v_plugin_id = '' THEN
            RAISE EXCEPTION 'plugin_id is required' USING ERRCODE = '22023';
        END IF;

        SELECT * INTO v_existing
        FROM yoao_learning_v1.trainer_plugins
        WHERE plugin_id = v_plugin_id
        FOR UPDATE;

        IF NOT FOUND THEN
            INSERT INTO yoao_learning_v1.trainer_plugins (
                plugin_id,
                version,
                framework_id,
                display_name,
                description,
                homepage,
                publisher,
                license,
                source_tier,
                execution_mode,
                status,
                revision,
                protocol_version,
                artifact,
                entrypoint,
                resource,
                capabilities,
                manifest,
                capabilities_snapshot,
                capabilities_digest,
                candidate_payload
            ) VALUES (
                v_plugin_id,
                p_input->>'version',
                v_framework_id,
                p_input->>'display_name',
                CASE
                    WHEN p_input ? 'description' AND pg_catalog.jsonb_typeof(p_input->'description') <> 'null'
                    THEN p_input->>'description'
                    ELSE NULL
                END,
                CASE
                    WHEN p_input ? 'homepage' AND pg_catalog.jsonb_typeof(p_input->'homepage') <> 'null'
                    THEN p_input->>'homepage'
                    ELSE NULL
                END,
                CASE
                    WHEN p_input ? 'publisher' AND pg_catalog.jsonb_typeof(p_input->'publisher') <> 'null'
                    THEN p_input->>'publisher'
                    ELSE NULL
                END,
                CASE
                    WHEN p_input ? 'license' AND pg_catalog.jsonb_typeof(p_input->'license') <> 'null'
                    THEN p_input->>'license'
                    ELSE NULL
                END,
                COALESCE(p_input->>'source_tier', 'third_party'),
                COALESCE(p_input->>'execution_mode', 'container'),
                'registered',
                1,
                p_input->>'protocol_version',
                CASE
                    WHEN p_input ? 'artifact' AND pg_catalog.jsonb_typeof(p_input->'artifact') <> 'null'
                    THEN p_input->>'artifact'
                    ELSE NULL
                END,
                p_input->'entrypoint',
                COALESCE(p_input->'resource', '{}'::jsonb),
                p_input->'capabilities',
                p_input->'manifest',
                p_input->'capabilities_snapshot',
                p_input->>'capabilities_digest',
                NULL
            )
            RETURNING * INTO v_row;

            RETURN yoao_learning_v1._trainer_plugin_projection(v_row);
        END IF;

        IF v_existing.status = 'enabled' THEN
            IF v_framework_id IS DISTINCT FROM v_existing.framework_id THEN
                RAISE EXCEPTION 'trainer_plugin_framework_conflict' USING ERRCODE = '23505';
            END IF;
            UPDATE yoao_learning_v1.trainer_plugins
            SET
                revision = v_existing.revision + 1,
                candidate_payload = pg_catalog.jsonb_build_object(
                    'status', 'registered',
                    'registration', p_input,
                    'qualification_report_sha256', NULL,
                    'qualification_report', NULL,
                    'qualified_at', NULL,
                    'staged_at', v_now
                ),
                updated_at = v_now
            WHERE id = v_existing.id
            RETURNING * INTO v_row;

            RETURN yoao_learning_v1._trainer_plugin_candidate_projection(v_row);
        END IF;

        UPDATE yoao_learning_v1.trainer_plugins
        SET
            version = p_input->>'version',
            framework_id = v_framework_id,
            display_name = p_input->>'display_name',
            description = CASE
                WHEN p_input ? 'description' AND pg_catalog.jsonb_typeof(p_input->'description') <> 'null'
                THEN p_input->>'description'
                ELSE NULL
            END,
            homepage = CASE
                WHEN p_input ? 'homepage' AND pg_catalog.jsonb_typeof(p_input->'homepage') <> 'null'
                THEN p_input->>'homepage'
                ELSE NULL
            END,
            publisher = CASE
                WHEN p_input ? 'publisher' AND pg_catalog.jsonb_typeof(p_input->'publisher') <> 'null'
                THEN p_input->>'publisher'
                ELSE NULL
            END,
            license = CASE
                WHEN p_input ? 'license' AND pg_catalog.jsonb_typeof(p_input->'license') <> 'null'
                THEN p_input->>'license'
                ELSE NULL
            END,
            source_tier = COALESCE(p_input->>'source_tier', 'third_party'),
            execution_mode = COALESCE(p_input->>'execution_mode', 'container'),
            status = 'registered',
            revision = v_existing.revision + 1,
            protocol_version = p_input->>'protocol_version',
            artifact = CASE
                WHEN p_input ? 'artifact' AND pg_catalog.jsonb_typeof(p_input->'artifact') <> 'null'
                THEN p_input->>'artifact'
                ELSE NULL
            END,
            entrypoint = p_input->'entrypoint',
            resource = COALESCE(p_input->'resource', '{}'::jsonb),
            capabilities = p_input->'capabilities',
            manifest = p_input->'manifest',
            capabilities_snapshot = p_input->'capabilities_snapshot',
            capabilities_digest = p_input->>'capabilities_digest',
            qualification_report_sha256 = NULL,
            qualification_report = NULL,
            qualified_at = NULL,
            retired_at = NULL,
            candidate_payload = NULL,
            updated_at = v_now
        WHERE id = v_existing.id
        RETURNING * INTO v_row;

        RETURN yoao_learning_v1._trainer_plugin_projection(v_row);
    END;
    $$
    """,
    """
    CREATE OR REPLACE FUNCTION yoao_learning_v1.qualify_trainer_plugin(
        p_input jsonb
    ) RETURNS jsonb
    LANGUAGE plpgsql
    SECURITY DEFINER
    SET search_path = pg_catalog, pg_temp
    AS $$
    DECLARE
        v_plugin_id text := p_input->>'plugin_id';
        v_expected_revision integer := (p_input->>'expected_revision')::integer;
        v_report_sha256 text := p_input->>'qualification_report_sha256';
        v_report jsonb := p_input->'qualification_report';
        v_row yoao_learning_v1.trainer_plugins%ROWTYPE;
        v_now timestamptz := pg_catalog.now();
    BEGIN
        SELECT * INTO v_row
        FROM yoao_learning_v1.trainer_plugins
        WHERE plugin_id = v_plugin_id
        FOR UPDATE;
        IF NOT FOUND THEN
            RAISE EXCEPTION 'trainer_plugin_not_found' USING ERRCODE = 'P0002';
        END IF;
        IF v_expected_revision IS NULL THEN
            RAISE EXCEPTION 'expected_revision is required' USING ERRCODE = '22023';
        END IF;
        IF v_row.revision <> v_expected_revision THEN
            RAISE EXCEPTION 'trainer_plugin_revision_conflict' USING ERRCODE = '40001';
        END IF;
        IF v_report_sha256 IS NULL
           OR v_report_sha256 !~ '^[0-9a-f]{64}$'
           OR v_report IS NULL
           OR pg_catalog.jsonb_typeof(v_report) <> 'object'
        THEN
            RAISE EXCEPTION 'invalid_qualification_report' USING ERRCODE = '22023';
        END IF;

        IF v_row.status = 'enabled' AND v_row.candidate_payload IS NOT NULL THEN
            UPDATE yoao_learning_v1.trainer_plugins
            SET
                revision = v_row.revision + 1,
                candidate_payload = pg_catalog.jsonb_build_object(
                    'status', 'qualified',
                    'registration', v_row.candidate_payload->'registration',
                    'qualification_report_sha256', v_report_sha256,
                    'qualification_report', v_report,
                    'qualified_at', v_now,
                    'staged_at', v_row.candidate_payload->'staged_at'
                ),
                updated_at = v_now
            WHERE id = v_row.id
            RETURNING * INTO v_row;

            RETURN yoao_learning_v1._trainer_plugin_candidate_projection(v_row);
        END IF;

        IF v_row.status NOT IN ('registered', 'qualified', 'disabled') THEN
            RAISE EXCEPTION 'trainer_plugin_cannot_qualify_in_status' USING ERRCODE = '22023';
        END IF;

        UPDATE yoao_learning_v1.trainer_plugins
        SET
            status = CASE WHEN v_row.status = 'registered' THEN 'qualified' ELSE v_row.status END,
            revision = v_row.revision + 1,
            qualification_report_sha256 = v_report_sha256,
            qualification_report = v_report,
            qualified_at = v_now,
            updated_at = v_now
        WHERE id = v_row.id
        RETURNING * INTO v_row;

        RETURN yoao_learning_v1._trainer_plugin_projection(v_row);
    END;
    $$
    """,
    """
    CREATE OR REPLACE FUNCTION yoao_learning_v1.transition_trainer_plugin(
        p_input jsonb
    ) RETURNS jsonb
    LANGUAGE plpgsql
    SECURITY DEFINER
    SET search_path = pg_catalog, pg_temp
    AS $$
    DECLARE
        v_plugin_id text := p_input->>'plugin_id';
        v_expected_revision integer := (p_input->>'expected_revision')::integer;
        v_target_status text := p_input->>'target_status';
        v_row yoao_learning_v1.trainer_plugins%ROWTYPE;
        v_cand jsonb;
        v_reg jsonb;
        v_cand_sha text;
        v_cand_rep jsonb;
        v_now timestamptz := pg_catalog.now();
    BEGIN
        SELECT * INTO v_row
        FROM yoao_learning_v1.trainer_plugins
        WHERE plugin_id = v_plugin_id
        FOR UPDATE;
        IF NOT FOUND THEN
            RAISE EXCEPTION 'trainer_plugin_not_found' USING ERRCODE = 'P0002';
        END IF;
        IF v_expected_revision IS NULL THEN
            RAISE EXCEPTION 'expected_revision is required' USING ERRCODE = '22023';
        END IF;
        IF v_row.revision <> v_expected_revision THEN
            RAISE EXCEPTION 'trainer_plugin_revision_conflict' USING ERRCODE = '40001';
        END IF;
        IF v_row.status = 'retired' THEN
            RAISE EXCEPTION 'trainer_plugin_already_retired' USING ERRCODE = '22023';
        END IF;
        IF v_target_status IS NULL OR v_target_status NOT IN ('enabled', 'disabled', 'retired') THEN
            RAISE EXCEPTION 'invalid_target_status' USING ERRCODE = '22023';
        END IF;

        IF v_target_status = 'enabled'
           AND v_row.status = 'enabled'
           AND v_row.candidate_payload IS NOT NULL
        THEN
            v_cand := v_row.candidate_payload;
            v_reg := v_cand->'registration';
            v_cand_sha := v_cand->>'qualification_report_sha256';
            v_cand_rep := v_cand->'qualification_report';
            IF COALESCE(v_cand->>'status', '') <> 'qualified'
               OR v_cand_sha IS NULL
               OR v_cand_sha !~ '^[0-9a-f]{64}$'
               OR v_cand_rep IS NULL
               OR pg_catalog.jsonb_typeof(v_cand_rep) <> 'object'
               OR COALESCE(v_cand_rep->>'passed', '') <> 'true'
            THEN
                RAISE EXCEPTION 'trainer_plugin_not_qualified' USING ERRCODE = '22023';
            END IF;

            UPDATE yoao_learning_v1.trainer_plugins
            SET
                status = 'disabled',
                revision = revision + 1,
                disabled_at = v_now,
                updated_at = v_now
            WHERE framework_id = COALESCE(v_reg->>'framework_id', v_row.framework_id)
              AND status = 'enabled'
              AND id <> v_row.id;

            UPDATE yoao_learning_v1.trainer_plugins
            SET
                version = v_reg->>'version',
                framework_id = v_reg->>'framework_id',
                display_name = v_reg->>'display_name',
                description = CASE
                    WHEN v_reg ? 'description' AND pg_catalog.jsonb_typeof(v_reg->'description') <> 'null'
                    THEN v_reg->>'description'
                    ELSE NULL
                END,
                homepage = CASE
                    WHEN v_reg ? 'homepage' AND pg_catalog.jsonb_typeof(v_reg->'homepage') <> 'null'
                    THEN v_reg->>'homepage'
                    ELSE NULL
                END,
                publisher = CASE
                    WHEN v_reg ? 'publisher' AND pg_catalog.jsonb_typeof(v_reg->'publisher') <> 'null'
                    THEN v_reg->>'publisher'
                    ELSE NULL
                END,
                license = CASE
                    WHEN v_reg ? 'license' AND pg_catalog.jsonb_typeof(v_reg->'license') <> 'null'
                    THEN v_reg->>'license'
                    ELSE NULL
                END,
                source_tier = COALESCE(v_reg->>'source_tier', 'third_party'),
                execution_mode = COALESCE(v_reg->>'execution_mode', 'container'),
                status = 'enabled',
                revision = v_row.revision + 1,
                protocol_version = v_reg->>'protocol_version',
                artifact = CASE
                    WHEN v_reg ? 'artifact' AND pg_catalog.jsonb_typeof(v_reg->'artifact') <> 'null'
                    THEN v_reg->>'artifact'
                    ELSE NULL
                END,
                entrypoint = v_reg->'entrypoint',
                resource = COALESCE(v_reg->'resource', '{}'::jsonb),
                capabilities = v_reg->'capabilities',
                manifest = v_reg->'manifest',
                capabilities_snapshot = v_reg->'capabilities_snapshot',
                capabilities_digest = v_reg->>'capabilities_digest',
                qualification_report_sha256 = v_cand_sha,
                qualification_report = v_cand_rep,
                qualified_at = COALESCE((v_cand->>'qualified_at')::timestamptz, v_now),
                enabled_at = v_now,
                disabled_at = NULL,
                candidate_payload = NULL,
                updated_at = v_now
            WHERE id = v_row.id
            RETURNING * INTO v_row;

            RETURN yoao_learning_v1._trainer_plugin_projection(v_row);
        END IF;

        IF v_row.status = 'registered' AND v_target_status <> 'retired' THEN
            RAISE EXCEPTION 'trainer_plugin_not_qualified' USING ERRCODE = '22023';
        END IF;
        IF v_row.status = 'qualified' AND v_target_status NOT IN ('enabled', 'retired') THEN
            RAISE EXCEPTION 'trainer_plugin_invalid_transition' USING ERRCODE = '22023';
        END IF;
        IF v_row.status = 'enabled' AND v_target_status NOT IN ('disabled', 'retired') THEN
            RAISE EXCEPTION 'trainer_plugin_invalid_transition' USING ERRCODE = '22023';
        END IF;
        IF v_row.status = 'disabled' AND v_target_status NOT IN ('enabled', 'retired') THEN
            RAISE EXCEPTION 'trainer_plugin_invalid_transition' USING ERRCODE = '22023';
        END IF;
        IF v_target_status = 'enabled' THEN
            IF v_row.qualification_report_sha256 IS NULL
               OR v_row.qualification_report IS NULL
               OR COALESCE(v_row.qualification_report->>'passed', '') <> 'true'
               OR COALESCE(v_row.qualification_report->>'plugin_id', '') <> v_row.plugin_id
               OR COALESCE(v_row.qualification_report->>'version', '') <> v_row.version
               OR COALESCE(v_row.qualification_report->>'execution_mode', '') <> v_row.execution_mode
               OR COALESCE(v_row.qualification_report->>'capabilities_digest', '') <> v_row.capabilities_digest
               OR (
                   v_row.execution_mode = 'container'
                   AND COALESCE(v_row.qualification_report->>'artifact', '') <> COALESCE(v_row.artifact, '')
               )
            THEN
                RAISE EXCEPTION 'trainer_plugin_not_qualified' USING ERRCODE = '22023';
            END IF;

            UPDATE yoao_learning_v1.trainer_plugins
            SET
                status = 'disabled',
                revision = revision + 1,
                disabled_at = v_now,
                updated_at = v_now
            WHERE framework_id = v_row.framework_id
              AND status = 'enabled'
              AND id <> v_row.id;
        END IF;

        UPDATE yoao_learning_v1.trainer_plugins
        SET
            status = v_target_status,
            revision = v_row.revision + 1,
            enabled_at = CASE
                WHEN v_target_status = 'enabled' THEN v_now
                ELSE v_row.enabled_at
            END,
            disabled_at = CASE
                WHEN v_target_status = 'disabled' THEN v_now
                WHEN v_target_status = 'enabled' THEN NULL
                ELSE v_row.disabled_at
            END,
            retired_at = CASE
                WHEN v_target_status = 'retired' THEN v_now
                ELSE v_row.retired_at
            END,
            candidate_payload = CASE
                WHEN v_target_status IN ('disabled', 'retired') THEN NULL
                ELSE v_row.candidate_payload
            END,
            updated_at = v_now
        WHERE id = v_row.id
        RETURNING * INTO v_row;

        RETURN yoao_learning_v1._trainer_plugin_projection(v_row);
    END;
    $$
    """,
    """
    CREATE TABLE IF NOT EXISTS yoao_learning_v1.trainer_trial_jobs (
        id uuid PRIMARY KEY DEFAULT pg_catalog.gen_random_uuid(),
        plugin_id text,
        execution_mode text NOT NULL
            CHECK (execution_mode IN ('container', 'local_process')),
        artifact text
            CHECK (
                (
                    execution_mode = 'container'
                    AND artifact IS NOT NULL
                    AND artifact ~ '^[^@\\s]+@sha256:[0-9a-f]{64}$'
                )
                OR (execution_mode = 'local_process' AND artifact IS NULL)
            ),
        package_path text,
        source_tier text NOT NULL DEFAULT 'third_party'
            CHECK (source_tier IN ('official', 'third_party')),
        security_profile text NOT NULL DEFAULT 'lan'
            CHECK (security_profile IN ('lan', 'strict')),
        auto_enable boolean NOT NULL DEFAULT false,
        target_resource_id text,
        manifest jsonb CHECK (manifest IS NULL OR pg_catalog.jsonb_typeof(manifest) = 'object'),
        capabilities_snapshot jsonb CHECK (
            capabilities_snapshot IS NULL
            OR pg_catalog.jsonb_typeof(capabilities_snapshot) = 'object'
        ),
        status text NOT NULL DEFAULT 'queued'
            CHECK (status IN ('queued', 'running', 'succeeded', 'failed', 'cancelled')),
        phase text NOT NULL DEFAULT 'queued',
        cancel_requested boolean NOT NULL DEFAULT false,
        resource_id text,
        executor_id text,
        boot_id uuid,
        claim_id uuid,
        lease_token_sha256 text
            CHECK (lease_token_sha256 IS NULL OR lease_token_sha256 ~ '^[0-9a-f]{64}$'),
        requested_by_id uuid,
        exit_code integer,
        logs jsonb NOT NULL DEFAULT '[]'::jsonb
            CHECK (pg_catalog.jsonb_typeof(logs) = 'array'),
        trial_evidence jsonb
            CHECK (trial_evidence IS NULL OR pg_catalog.jsonb_typeof(trial_evidence) = 'object'),
        qualification_report jsonb
            CHECK (
                qualification_report IS NULL
                OR pg_catalog.jsonb_typeof(qualification_report) = 'object'
            ),
        qualification_report_sha256 text
            CHECK (
                qualification_report_sha256 IS NULL
                OR qualification_report_sha256 ~ '^[0-9a-f]{64}$'
            ),
        result_plugin jsonb
            CHECK (result_plugin IS NULL OR pg_catalog.jsonb_typeof(result_plugin) = 'object'),
        error_code text,
        error_message text,
        heartbeat_at timestamptz,
        started_at timestamptz,
        completed_at timestamptz,
        created_at timestamptz NOT NULL DEFAULT pg_catalog.now(),
        updated_at timestamptz NOT NULL DEFAULT pg_catalog.now()
    )
    """,
    """
    REVOKE ALL ON TABLE yoao_learning_v1.trainer_trial_jobs FROM PUBLIC
    """,
    """
    CREATE INDEX IF NOT EXISTS ix_trainer_trial_jobs_status_created
        ON yoao_learning_v1.trainer_trial_jobs (status, created_at)
    """,
    """
    CREATE OR REPLACE FUNCTION yoao_learning_v1._trainer_trial_job_projection(
        p_row yoao_learning_v1.trainer_trial_jobs
    ) RETURNS jsonb
    LANGUAGE sql
    IMMUTABLE
    SET search_path = pg_catalog, pg_temp
    AS $$
        SELECT pg_catalog.jsonb_build_object(
            'id', p_row.id,
            'plugin_id', p_row.plugin_id,
            'execution_mode', p_row.execution_mode,
            'artifact', p_row.artifact,
            'package_path', p_row.package_path,
            'source_tier', p_row.source_tier,
            'security_profile', p_row.security_profile,
            'auto_enable', p_row.auto_enable,
            'target_resource_id', p_row.target_resource_id,
            'manifest', p_row.manifest,
            'capabilities_snapshot', p_row.capabilities_snapshot,
            'status', p_row.status,
            'phase', p_row.phase,
            'cancel_requested', p_row.cancel_requested,
            'resource_id', p_row.resource_id,
            'executor_id', p_row.executor_id,
            'exit_code', p_row.exit_code,
            'logs', p_row.logs,
            'trial_evidence', p_row.trial_evidence,
            'qualification_report', p_row.qualification_report,
            'qualification_report_sha256', p_row.qualification_report_sha256,
            'result_plugin', p_row.result_plugin,
            'error_code', p_row.error_code,
            'error_message', p_row.error_message,
            'trial_published', false,
            'heartbeat_at', p_row.heartbeat_at,
            'started_at', p_row.started_at,
            'completed_at', p_row.completed_at,
            'created_at', p_row.created_at,
            'updated_at', p_row.updated_at
        );
    $$
    """,
    """
    REVOKE ALL ON FUNCTION yoao_learning_v1._trainer_trial_job_projection(
        yoao_learning_v1.trainer_trial_jobs
    ) FROM PUBLIC
    """,
    """
    CREATE OR REPLACE FUNCTION yoao_learning_v1.enqueue_trainer_trial_job(
        p_input jsonb
    ) RETURNS jsonb
    LANGUAGE plpgsql
    SECURITY DEFINER
    SET search_path = pg_catalog, pg_temp
    AS $$
    DECLARE
        v_mode text := COALESCE(p_input->>'execution_mode', 'container');
        v_plugin_id text := NULLIF(pg_catalog.btrim(COALESCE(p_input->>'plugin_id', '')), '');
        v_artifact text := NULLIF(pg_catalog.btrim(COALESCE(p_input->>'artifact', '')), '');
        v_package_path text := NULLIF(pg_catalog.btrim(COALESCE(p_input->>'package_path', '')), '');
        v_row yoao_learning_v1.trainer_trial_jobs%ROWTYPE;
    BEGIN
        SELECT * INTO v_row
        FROM yoao_learning_v1.trainer_trial_jobs
        WHERE status IN ('queued', 'running')
          AND NOT cancel_requested
          AND execution_mode = v_mode
          AND COALESCE(plugin_id, '') = COALESCE(v_plugin_id, '')
          AND COALESCE(artifact, '') = COALESCE(v_artifact, '')
          AND COALESCE(package_path, '') = COALESCE(v_package_path, '')
        ORDER BY created_at DESC
        LIMIT 1
        FOR UPDATE;

        IF FOUND THEN
            RETURN yoao_learning_v1._trainer_trial_job_projection(v_row);
        END IF;

        INSERT INTO yoao_learning_v1.trainer_trial_jobs (
            plugin_id,
            execution_mode,
            artifact,
            package_path,
            source_tier,
            security_profile,
            auto_enable,
            target_resource_id,
            manifest,
            capabilities_snapshot,
            requested_by_id
        ) VALUES (
            v_plugin_id,
            v_mode,
            v_artifact,
            v_package_path,
            COALESCE(p_input->>'source_tier', 'third_party'),
            COALESCE(p_input->>'security_profile', 'lan'),
            COALESCE((p_input->>'auto_enable')::boolean, false),
            NULLIF(pg_catalog.btrim(COALESCE(p_input->>'target_resource_id', '')), ''),
            CASE
                WHEN p_input ? 'manifest' AND pg_catalog.jsonb_typeof(p_input->'manifest') = 'object'
                THEN p_input->'manifest'
                ELSE NULL
            END,
            CASE
                WHEN p_input ? 'capabilities_snapshot'
                     AND pg_catalog.jsonb_typeof(p_input->'capabilities_snapshot') = 'object'
                THEN p_input->'capabilities_snapshot'
                ELSE NULL
            END,
            CASE
                WHEN p_input ? 'requested_by_id'
                     AND pg_catalog.jsonb_typeof(p_input->'requested_by_id') = 'string'
                THEN (p_input->>'requested_by_id')::uuid
                ELSE NULL
            END
        )
        RETURNING * INTO v_row;

        RETURN yoao_learning_v1._trainer_trial_job_projection(v_row);
    END;
    $$
    """,
    """
    CREATE OR REPLACE FUNCTION yoao_learning_v1.get_trainer_trial_job(
        p_trial_id uuid
    ) RETURNS jsonb
    LANGUAGE plpgsql
    STABLE
    SECURITY DEFINER
    SET search_path = pg_catalog, pg_temp
    AS $$
    DECLARE
        v_row yoao_learning_v1.trainer_trial_jobs%ROWTYPE;
    BEGIN
        SELECT * INTO v_row
        FROM yoao_learning_v1.trainer_trial_jobs
        WHERE id = p_trial_id;
        IF NOT FOUND THEN
            RETURN NULL;
        END IF;
        RETURN yoao_learning_v1._trainer_trial_job_projection(v_row);
    END;
    $$
    """,
    """
    CREATE OR REPLACE FUNCTION yoao_learning_v1.list_trainer_trial_jobs(
        p_plugin_id text DEFAULT NULL,
        p_limit integer DEFAULT 20
    ) RETURNS jsonb
    LANGUAGE plpgsql
    STABLE
    SECURITY DEFINER
    SET search_path = pg_catalog, pg_temp
    AS $$
    DECLARE
        v_items jsonb;
        v_cap integer := GREATEST(1, LEAST(COALESCE(p_limit, 20), 100));
    BEGIN
        SELECT COALESCE(
            pg_catalog.jsonb_agg(yoao_learning_v1._trainer_trial_job_projection(sub)),
            '[]'::jsonb
        )
        INTO v_items
        FROM (
            SELECT *
            FROM yoao_learning_v1.trainer_trial_jobs t
            WHERE p_plugin_id IS NULL OR t.plugin_id = p_plugin_id
            ORDER BY t.created_at DESC, t.id DESC
            LIMIT v_cap
        ) sub;
        RETURN v_items;
    END;
    $$
    """,
    """
    CREATE OR REPLACE FUNCTION yoao_learning_v1.cancel_trainer_trial_job(
        p_trial_id uuid
    ) RETURNS jsonb
    LANGUAGE plpgsql
    SECURITY DEFINER
    SET search_path = pg_catalog, pg_temp
    AS $$
    DECLARE
        v_row yoao_learning_v1.trainer_trial_jobs%ROWTYPE;
        v_now timestamptz := pg_catalog.now();
    BEGIN
        SELECT * INTO v_row
        FROM yoao_learning_v1.trainer_trial_jobs
        WHERE id = p_trial_id
        FOR UPDATE;
        IF NOT FOUND THEN
            RAISE EXCEPTION 'trainer_trial_job_not_found' USING ERRCODE = 'P0002';
        END IF;
        IF v_row.status IN ('succeeded', 'failed', 'cancelled') THEN
            RETURN yoao_learning_v1._trainer_trial_job_projection(v_row);
        END IF;
        IF v_row.status = 'queued' THEN
            UPDATE yoao_learning_v1.trainer_trial_jobs
            SET
                status = 'cancelled',
                phase = 'cancelled',
                cancel_requested = true,
                error_code = 'trial_cancelled',
                error_message = '试训任务已在排队阶段取消',
                completed_at = v_now,
                updated_at = v_now
            WHERE id = v_row.id
            RETURNING * INTO v_row;
        ELSE
            UPDATE yoao_learning_v1.trainer_trial_jobs
            SET
                cancel_requested = true,
                updated_at = v_now
            WHERE id = v_row.id
            RETURNING * INTO v_row;
        END IF;
        RETURN yoao_learning_v1._trainer_trial_job_projection(v_row);
    END;
    $$
    """,
    """
    CREATE OR REPLACE FUNCTION yoao_learning_v1.claim_trainer_trial_job(
        p_input jsonb
    ) RETURNS jsonb
    LANGUAGE plpgsql
    SECURITY DEFINER
    SET search_path = pg_catalog, pg_temp
    AS $$
    DECLARE
        v_resource_id text := p_input->>'resource_id';
        v_executor_id text := p_input->>'executor_id';
        v_boot_id uuid := (p_input->>'boot_id')::uuid;
        v_claim_id uuid := (p_input->>'claim_id')::uuid;
        v_token_sha text := p_input->>'lease_token_sha256';
        v_recover_only boolean := COALESCE((p_input->>'recover_only')::boolean, false);
        v_modes jsonb := COALESCE(p_input->'execution_modes', '[]'::jsonb);
        v_allowed_local jsonb := COALESCE(p_input->'allowed_local_plugins', '[]'::jsonb);
        v_row yoao_learning_v1.trainer_trial_jobs%ROWTYPE;
        v_now timestamptz := pg_catalog.now();
    BEGIN
        SELECT * INTO v_row
        FROM yoao_learning_v1.trainer_trial_jobs
        WHERE resource_id = v_resource_id
          AND status = 'running'
        ORDER BY started_at ASC
        LIMIT 1
        FOR UPDATE;

        IF FOUND THEN
            IF v_row.executor_id = v_executor_id
               AND v_row.boot_id = v_boot_id
               AND v_row.claim_id = v_claim_id
            THEN
                RETURN pg_catalog.jsonb_build_object(
                    'busy', false,
                    'replayed', true,
                    'job', yoao_learning_v1._trainer_trial_job_projection(v_row)
                );
            END IF;
            RETURN pg_catalog.jsonb_build_object('busy', true, 'replayed', false, 'job', NULL);
        END IF;

        IF v_recover_only THEN
            RETURN pg_catalog.jsonb_build_object('busy', false, 'replayed', false, 'job', NULL);
        END IF;

        SELECT * INTO v_row
        FROM yoao_learning_v1.trainer_trial_jobs t
        WHERE t.status = 'queued'
          AND NOT t.cancel_requested
          AND (t.target_resource_id IS NULL OR t.target_resource_id = v_resource_id)
          AND v_modes ? t.execution_mode
          AND (
              t.execution_mode <> 'local_process'
              OR t.plugin_id IS NULL
              OR v_allowed_local ? t.plugin_id
          )
        ORDER BY t.created_at ASC, t.id ASC
        LIMIT 1
        FOR UPDATE SKIP LOCKED;

        IF NOT FOUND THEN
            RETURN pg_catalog.jsonb_build_object('busy', false, 'replayed', false, 'job', NULL);
        END IF;

        UPDATE yoao_learning_v1.trainer_trial_jobs
        SET
            status = 'running',
            phase = 'preparing',
            resource_id = v_resource_id,
            executor_id = v_executor_id,
            boot_id = v_boot_id,
            claim_id = v_claim_id,
            lease_token_sha256 = v_token_sha,
            started_at = v_now,
            heartbeat_at = v_now,
            updated_at = v_now
        WHERE id = v_row.id
        RETURNING * INTO v_row;

        RETURN pg_catalog.jsonb_build_object(
            'busy', false,
            'replayed', false,
            'job', yoao_learning_v1._trainer_trial_job_projection(v_row)
        );
    END;
    $$
    """,
    """
    CREATE OR REPLACE FUNCTION yoao_learning_v1.heartbeat_trainer_trial_job(
        p_input jsonb
    ) RETURNS jsonb
    LANGUAGE plpgsql
    SECURITY DEFINER
    SET search_path = pg_catalog, pg_temp
    AS $$
    DECLARE
        v_id uuid := (p_input->>'trial_id')::uuid;
        v_executor_id text := p_input->>'executor_id';
        v_boot_id uuid := (p_input->>'boot_id')::uuid;
        v_token_sha text := p_input->>'lease_token_sha256';
        v_phase text := COALESCE(NULLIF(p_input->>'phase', ''), 'training');
        v_new_logs jsonb := COALESCE(p_input->'logs', '[]'::jsonb);
        v_row yoao_learning_v1.trainer_trial_jobs%ROWTYPE;
        v_now timestamptz := pg_catalog.now();
    BEGIN
        SELECT * INTO v_row
        FROM yoao_learning_v1.trainer_trial_jobs
        WHERE id = v_id
        FOR UPDATE;
        IF NOT FOUND THEN
            RAISE EXCEPTION 'trainer_trial_job_not_found' USING ERRCODE = 'P0002';
        END IF;
        IF v_row.status <> 'running'
           OR v_row.executor_id IS DISTINCT FROM v_executor_id
           OR v_row.boot_id IS DISTINCT FROM v_boot_id
           OR v_row.lease_token_sha256 IS DISTINCT FROM v_token_sha
        THEN
            RAISE EXCEPTION 'stale_trial_attempt' USING ERRCODE = '40001';
        END IF;

        UPDATE yoao_learning_v1.trainer_trial_jobs
        SET
            phase = v_phase,
            logs = CASE
                WHEN pg_catalog.jsonb_typeof(v_new_logs) = 'array'
                     AND pg_catalog.jsonb_array_length(v_new_logs) > 0
                THEN v_row.logs || v_new_logs
                ELSE v_row.logs
            END,
            heartbeat_at = v_now,
            updated_at = v_now
        WHERE id = v_row.id
        RETURNING * INTO v_row;

        RETURN pg_catalog.jsonb_build_object(
            'stop', v_row.cancel_requested,
            'reason', CASE WHEN v_row.cancel_requested THEN 'cancel_requested' ELSE NULL END
        );
    END;
    $$
    """,
    """
    CREATE OR REPLACE FUNCTION yoao_learning_v1.finish_trainer_trial_job(
        p_input jsonb
    ) RETURNS jsonb
    LANGUAGE plpgsql
    SECURITY DEFINER
    SET search_path = pg_catalog, pg_temp
    AS $$
    DECLARE
        v_id uuid := (p_input->>'trial_id')::uuid;
        v_executor_id text := p_input->>'executor_id';
        v_boot_id uuid := (p_input->>'boot_id')::uuid;
        v_token_sha text := p_input->>'lease_token_sha256';
        v_status text := p_input->>'status';
        v_row yoao_learning_v1.trainer_trial_jobs%ROWTYPE;
        v_now timestamptz := pg_catalog.now();
    BEGIN
        SELECT * INTO v_row
        FROM yoao_learning_v1.trainer_trial_jobs
        WHERE id = v_id
        FOR UPDATE;
        IF NOT FOUND THEN
            RAISE EXCEPTION 'trainer_trial_job_not_found' USING ERRCODE = 'P0002';
        END IF;
        IF v_row.executor_id IS DISTINCT FROM v_executor_id
           OR v_row.boot_id IS DISTINCT FROM v_boot_id
           OR v_row.lease_token_sha256 IS DISTINCT FROM v_token_sha
        THEN
            RAISE EXCEPTION 'stale_trial_attempt' USING ERRCODE = '40001';
        END IF;
        IF v_row.status IN ('succeeded', 'failed', 'cancelled') THEN
            RETURN yoao_learning_v1._trainer_trial_job_projection(v_row);
        END IF;
        IF v_status NOT IN ('succeeded', 'failed', 'cancelled') THEN
            RAISE EXCEPTION 'invalid_trial_status' USING ERRCODE = '22023';
        END IF;
        IF v_row.cancel_requested AND v_status = 'succeeded' THEN
            v_status := 'cancelled';
        END IF;

        UPDATE yoao_learning_v1.trainer_trial_jobs
        SET
            plugin_id = COALESCE(NULLIF(p_input->>'plugin_id', ''), v_row.plugin_id),
            status = v_status,
            phase = CASE WHEN v_status = 'succeeded' THEN 'completed' ELSE v_status END,
            exit_code = CASE
                WHEN p_input ? 'exit_code' AND pg_catalog.jsonb_typeof(p_input->'exit_code') = 'number'
                THEN (p_input->>'exit_code')::integer
                ELSE v_row.exit_code
            END,
            logs = CASE
                WHEN p_input ? 'logs' AND pg_catalog.jsonb_typeof(p_input->'logs') = 'array'
                THEN p_input->'logs'
                ELSE v_row.logs
            END,
            manifest = CASE
                WHEN p_input ? 'manifest' AND pg_catalog.jsonb_typeof(p_input->'manifest') = 'object'
                THEN p_input->'manifest'
                ELSE v_row.manifest
            END,
            capabilities_snapshot = CASE
                WHEN p_input ? 'capabilities_snapshot'
                     AND pg_catalog.jsonb_typeof(p_input->'capabilities_snapshot') = 'object'
                THEN p_input->'capabilities_snapshot'
                ELSE v_row.capabilities_snapshot
            END,
            trial_evidence = CASE
                WHEN p_input ? 'trial_evidence'
                     AND pg_catalog.jsonb_typeof(p_input->'trial_evidence') = 'object'
                THEN p_input->'trial_evidence'
                ELSE v_row.trial_evidence
            END,
            qualification_report = CASE
                WHEN p_input ? 'qualification_report'
                     AND pg_catalog.jsonb_typeof(p_input->'qualification_report') = 'object'
                THEN p_input->'qualification_report'
                ELSE v_row.qualification_report
            END,
            qualification_report_sha256 = CASE
                WHEN p_input ? 'qualification_report_sha256'
                     AND pg_catalog.jsonb_typeof(p_input->'qualification_report_sha256') = 'string'
                THEN p_input->>'qualification_report_sha256'
                ELSE v_row.qualification_report_sha256
            END,
            result_plugin = CASE
                WHEN p_input ? 'result_plugin'
                     AND pg_catalog.jsonb_typeof(p_input->'result_plugin') = 'object'
                THEN p_input->'result_plugin'
                ELSE v_row.result_plugin
            END,
            error_code = CASE
                WHEN p_input ? 'error_code' AND pg_catalog.jsonb_typeof(p_input->'error_code') <> 'null'
                THEN p_input->>'error_code'
                ELSE v_row.error_code
            END,
            error_message = CASE
                WHEN p_input ? 'error_message'
                     AND pg_catalog.jsonb_typeof(p_input->'error_message') <> 'null'
                THEN p_input->>'error_message'
                ELSE v_row.error_message
            END,
            completed_at = v_now,
            updated_at = v_now
        WHERE id = v_row.id
        RETURNING * INTO v_row;

        RETURN yoao_learning_v1._trainer_trial_job_projection(v_row);
    END;
    $$
    """,
    """
    CREATE OR REPLACE FUNCTION yoao_learning_v1.recover_trainer_trial_job(
        p_input jsonb
    ) RETURNS jsonb
    LANGUAGE plpgsql
    SECURITY DEFINER
    SET search_path = pg_catalog, pg_temp
    AS $$
    DECLARE
        v_id uuid := (p_input->>'trial_id')::uuid;
        v_executor_id text := p_input->>'executor_id';
        v_boot_id uuid := (p_input->>'boot_id')::uuid;
        v_new_boot_id uuid := (p_input->>'new_boot_id')::uuid;
        v_token_sha text := p_input->>'lease_token_sha256';
        v_row yoao_learning_v1.trainer_trial_jobs%ROWTYPE;
        v_now timestamptz := pg_catalog.now();
    BEGIN
        IF v_new_boot_id IS NULL OR v_new_boot_id = v_boot_id THEN
            RAISE EXCEPTION 'invalid_recovery_boot_id' USING ERRCODE = '22023';
        END IF;
        SELECT * INTO v_row
        FROM yoao_learning_v1.trainer_trial_jobs
        WHERE id = v_id
        FOR UPDATE;
        IF NOT FOUND THEN
            RAISE EXCEPTION 'trainer_trial_job_not_found' USING ERRCODE = 'P0002';
        END IF;
        IF v_row.executor_id IS DISTINCT FROM v_executor_id
           OR v_row.boot_id IS DISTINCT FROM v_boot_id
           OR v_row.lease_token_sha256 IS DISTINCT FROM v_token_sha
        THEN
            RAISE EXCEPTION 'stale_trial_attempt' USING ERRCODE = '40001';
        END IF;
        IF v_row.status IN ('succeeded', 'failed', 'cancelled') THEN
            RETURN yoao_learning_v1._trainer_trial_job_projection(v_row);
        END IF;

        UPDATE yoao_learning_v1.trainer_trial_jobs
        SET
            status = CASE WHEN v_row.cancel_requested THEN 'cancelled' ELSE 'failed' END,
            phase = CASE WHEN v_row.cancel_requested THEN 'cancelled' ELSE 'failed' END,
            error_code = 'execution_lost',
            error_message = '训练执行器重启，已通过独占资源锁确认旧试训进程退出',
            completed_at = v_now,
            updated_at = v_now
        WHERE id = v_row.id
        RETURNING * INTO v_row;

        RETURN yoao_learning_v1._trainer_trial_job_projection(v_row);
    END;
    $$
    """,
    """
    CREATE OR REPLACE FUNCTION yoao_learning_v1.count_blocking_runs_for_trainer(
        p_plugin_id text,
        p_framework_id text
    ) RETURNS integer
    LANGUAGE plpgsql
    STABLE
    SECURITY DEFINER
    SET search_path = pg_catalog, pg_temp
    AS $$
    DECLARE
        v_count integer := 0;
    BEGIN
        SELECT pg_catalog.count(*)::integer
        INTO v_count
        FROM public.training_runs r
        WHERE (
            (p_framework_id IS NOT NULL AND r.config->>'framework' = p_framework_id)
            OR (p_plugin_id IS NOT NULL AND r.config->>'plugin_id' = p_plugin_id)
            OR (p_plugin_id IS NOT NULL AND r.config->'trainer_plugin'->>'plugin_id' = p_plugin_id)
        )
        AND (
            r.status IN ('queued', 'preparing', 'training', 'evaluating', 'uploading', 'cancelling', 'lost')
            OR EXISTS (
                SELECT 1
                FROM public.training_attempts a
                JOIN public.training_resource_leases l ON l.attempt_id = a.id
                WHERE a.run_id = r.id
            )
            OR (
                r.status IN ('failed', 'cancelled')
                AND r.current_attempt_id IS NOT NULL
                AND EXISTS (
                    SELECT 1
                    FROM public.training_attempts a,
                         pg_catalog.jsonb_each(COALESCE(a.artifacts, '{}'::jsonb)) kv
                    WHERE a.id = r.current_attempt_id
                      AND kv.value->>'role' = 'checkpoint'
                      AND COALESCE(kv.value->>'epoch', '') ~ '^[0-9]+$'
                      AND COALESCE(r.config->'parameters'->>'epochs', '') ~ '^[0-9]+$'
                      AND (kv.value->>'epoch')::integer > 0
                      AND (kv.value->>'epoch')::integer < (r.config->'parameters'->>'epochs')::integer
                )
            )
        );
        RETURN COALESCE(v_count, 0);
    END;
    $$
    """,
    """
    REVOKE ALL ON FUNCTION yoao_learning_v1.count_blocking_runs_for_trainer(text, text) FROM PUBLIC
    """,
    """
    REVOKE ALL ON FUNCTION yoao_learning_v1.get_trainer_plugin_candidate(text) FROM PUBLIC
    """,
    """
    REVOKE ALL ON FUNCTION yoao_learning_v1.clear_trainer_plugin_candidate(text) FROM PUBLIC
    """,
    """
    REVOKE ALL ON FUNCTION yoao_learning_v1.register_trainer_plugin(jsonb) FROM PUBLIC
    """,
    """
    REVOKE ALL ON FUNCTION yoao_learning_v1.qualify_trainer_plugin(jsonb) FROM PUBLIC
    """,
    """
    REVOKE ALL ON FUNCTION yoao_learning_v1.transition_trainer_plugin(jsonb) FROM PUBLIC
    """,
    """
    REVOKE ALL ON FUNCTION yoao_learning_v1.enqueue_trainer_trial_job(jsonb) FROM PUBLIC
    """,
    """
    REVOKE ALL ON FUNCTION yoao_learning_v1.get_trainer_trial_job(uuid) FROM PUBLIC
    """,
    """
    REVOKE ALL ON FUNCTION yoao_learning_v1.list_trainer_trial_jobs(text, integer) FROM PUBLIC
    """,
    """
    REVOKE ALL ON FUNCTION yoao_learning_v1.cancel_trainer_trial_job(uuid) FROM PUBLIC
    """,
    """
    REVOKE ALL ON FUNCTION yoao_learning_v1.claim_trainer_trial_job(jsonb) FROM PUBLIC
    """,
    """
    REVOKE ALL ON FUNCTION yoao_learning_v1.heartbeat_trainer_trial_job(jsonb) FROM PUBLIC
    """,
    """
    REVOKE ALL ON FUNCTION yoao_learning_v1.finish_trainer_trial_job(jsonb) FROM PUBLIC
    """,
    """
    REVOKE ALL ON FUNCTION yoao_learning_v1.recover_trainer_trial_job(jsonb) FROM PUBLIC
    """,
    """
    DO $$
    BEGIN
        IF EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = 'application_role') THEN
            GRANT USAGE ON SCHEMA yoao_learning_v1 TO application_role;
            GRANT EXECUTE ON FUNCTION yoao_learning_v1.count_blocking_runs_for_trainer(text, text) TO application_role;
            GRANT EXECUTE ON FUNCTION yoao_learning_v1.get_trainer_plugin_candidate(text) TO application_role;
            GRANT EXECUTE ON FUNCTION yoao_learning_v1.clear_trainer_plugin_candidate(text) TO application_role;
            GRANT EXECUTE ON FUNCTION yoao_learning_v1.register_trainer_plugin(jsonb) TO application_role;
            GRANT EXECUTE ON FUNCTION yoao_learning_v1.qualify_trainer_plugin(jsonb) TO application_role;
            GRANT EXECUTE ON FUNCTION yoao_learning_v1.transition_trainer_plugin(jsonb) TO application_role;
            GRANT EXECUTE ON FUNCTION yoao_learning_v1.enqueue_trainer_trial_job(jsonb) TO application_role;
            GRANT EXECUTE ON FUNCTION yoao_learning_v1.get_trainer_trial_job(uuid) TO application_role;
            GRANT EXECUTE ON FUNCTION yoao_learning_v1.list_trainer_trial_jobs(text, integer) TO application_role;
            GRANT EXECUTE ON FUNCTION yoao_learning_v1.cancel_trainer_trial_job(uuid) TO application_role;
            GRANT EXECUTE ON FUNCTION yoao_learning_v1.claim_trainer_trial_job(jsonb) TO application_role;
            GRANT EXECUTE ON FUNCTION yoao_learning_v1.heartbeat_trainer_trial_job(jsonb) TO application_role;
            GRANT EXECUTE ON FUNCTION yoao_learning_v1.finish_trainer_trial_job(jsonb) TO application_role;
            GRANT EXECUTE ON FUNCTION yoao_learning_v1.recover_trainer_trial_job(jsonb) TO application_role;
        END IF;
    END
    $$
    """,
)

_TRAINER_NEW_FUNCTIONS: tuple[str, ...] = (
    "yoao_learning_v1._trainer_plugin_candidate_projection(yoao_learning_v1.trainer_plugins)",
    "yoao_learning_v1.get_trainer_plugin_candidate(text)",
    "yoao_learning_v1.clear_trainer_plugin_candidate(text)",
    "yoao_learning_v1._trainer_trial_job_projection(yoao_learning_v1.trainer_trial_jobs)",
    "yoao_learning_v1.enqueue_trainer_trial_job(jsonb)",
    "yoao_learning_v1.get_trainer_trial_job(uuid)",
    "yoao_learning_v1.list_trainer_trial_jobs(text,integer)",
    "yoao_learning_v1.cancel_trainer_trial_job(uuid)",
    "yoao_learning_v1.claim_trainer_trial_job(jsonb)",
    "yoao_learning_v1.heartbeat_trainer_trial_job(jsonb)",
    "yoao_learning_v1.finish_trainer_trial_job(jsonb)",
    "yoao_learning_v1.recover_trainer_trial_job(jsonb)",
    "yoao_learning_v1.count_blocking_runs_for_trainer(text,text)",
)

_TRAINER_PUBLIC_FUNCTIONS: tuple[str, ...] = (
    "yoao_learning_v1.get_trainer_plugin_candidate(text)",
    "yoao_learning_v1.clear_trainer_plugin_candidate(text)",
    "yoao_learning_v1.enqueue_trainer_trial_job(jsonb)",
    "yoao_learning_v1.get_trainer_trial_job(uuid)",
    "yoao_learning_v1.list_trainer_trial_jobs(text,integer)",
    "yoao_learning_v1.cancel_trainer_trial_job(uuid)",
    "yoao_learning_v1.claim_trainer_trial_job(jsonb)",
    "yoao_learning_v1.heartbeat_trainer_trial_job(jsonb)",
    "yoao_learning_v1.finish_trainer_trial_job(jsonb)",
    "yoao_learning_v1.recover_trainer_trial_job(jsonb)",
    "yoao_learning_v1.count_blocking_runs_for_trainer(text,text)",
)

_TRAINER_DOWNGRADE_STATEMENTS: tuple[str, ...] = (
    "DROP FUNCTION IF EXISTS yoao_learning_v1.count_blocking_runs_for_trainer(text, text)",
    "DROP FUNCTION IF EXISTS yoao_learning_v1.recover_trainer_trial_job(jsonb)",
    "DROP FUNCTION IF EXISTS yoao_learning_v1.finish_trainer_trial_job(jsonb)",
    "DROP FUNCTION IF EXISTS yoao_learning_v1.heartbeat_trainer_trial_job(jsonb)",
    "DROP FUNCTION IF EXISTS yoao_learning_v1.claim_trainer_trial_job(jsonb)",
    "DROP FUNCTION IF EXISTS yoao_learning_v1.cancel_trainer_trial_job(uuid)",
    "DROP FUNCTION IF EXISTS yoao_learning_v1.list_trainer_trial_jobs(text, integer)",
    "DROP FUNCTION IF EXISTS yoao_learning_v1.get_trainer_trial_job(uuid)",
    "DROP FUNCTION IF EXISTS yoao_learning_v1.enqueue_trainer_trial_job(jsonb)",
    "DROP FUNCTION IF EXISTS yoao_learning_v1._trainer_trial_job_projection(yoao_learning_v1.trainer_trial_jobs)",
    "DROP TABLE IF EXISTS yoao_learning_v1.trainer_trial_jobs",
    "DROP FUNCTION IF EXISTS yoao_learning_v1.clear_trainer_plugin_candidate(text)",
    "DROP FUNCTION IF EXISTS yoao_learning_v1.get_trainer_plugin_candidate(text)",
    "DROP FUNCTION IF EXISTS yoao_learning_v1._trainer_plugin_candidate_projection(yoao_learning_v1.trainer_plugins)",
    "ALTER TABLE yoao_learning_v1.trainer_plugins DROP COLUMN IF EXISTS candidate_payload",
    """
    WITH ranked AS (
        SELECT id,
               pg_catalog.row_number() OVER (
                   PARTITION BY framework_id
                   ORDER BY
                       CASE status
                           WHEN 'enabled' THEN 0
                           WHEN 'qualified' THEN 1
                           WHEN 'disabled' THEN 2
                           ELSE 3
                       END,
                       updated_at DESC,
                       id DESC
               ) AS rn
        FROM yoao_learning_v1.trainer_plugins
        WHERE status <> 'retired'
    )
    UPDATE yoao_learning_v1.trainer_plugins t
    SET status = 'retired',
        retired_at = COALESCE(t.retired_at, pg_catalog.now()),
        updated_at = pg_catalog.now()
    FROM ranked r
    WHERE t.id = r.id AND r.rn > 1
    """,
    "DROP INDEX IF EXISTS yoao_learning_v1.uq_trainer_plugins_active_framework",
    """
    CREATE UNIQUE INDEX uq_trainer_plugins_active_framework
        ON yoao_learning_v1.trainer_plugins (framework_id)
        WHERE status <> 'retired'
    """,
    """
    CREATE OR REPLACE FUNCTION yoao_learning_v1.register_trainer_plugin(
        p_input jsonb
    ) RETURNS jsonb
    LANGUAGE plpgsql
    SECURITY DEFINER
    SET search_path = pg_catalog, pg_temp
    AS $$
    DECLARE
        v_plugin_id text := p_input->>'plugin_id';
        v_row yoao_learning_v1.trainer_plugins%ROWTYPE;
    BEGIN
        IF v_plugin_id IS NULL OR v_plugin_id = '' THEN
            RAISE EXCEPTION 'plugin_id is required' USING ERRCODE = '22023';
        END IF;

        INSERT INTO yoao_learning_v1.trainer_plugins (
            plugin_id,
            version,
            framework_id,
            display_name,
            description,
            homepage,
            publisher,
            license,
            source_tier,
            execution_mode,
            status,
            revision,
            protocol_version,
            artifact,
            entrypoint,
            resource,
            capabilities,
            manifest,
            capabilities_snapshot,
            capabilities_digest
        ) VALUES (
            v_plugin_id,
            p_input->>'version',
            p_input->>'framework_id',
            p_input->>'display_name',
            CASE
                WHEN p_input ? 'description' AND pg_catalog.jsonb_typeof(p_input->'description') <> 'null'
                THEN p_input->>'description'
                ELSE NULL
            END,
            CASE
                WHEN p_input ? 'homepage' AND pg_catalog.jsonb_typeof(p_input->'homepage') <> 'null'
                THEN p_input->>'homepage'
                ELSE NULL
            END,
            CASE
                WHEN p_input ? 'publisher' AND pg_catalog.jsonb_typeof(p_input->'publisher') <> 'null'
                THEN p_input->>'publisher'
                ELSE NULL
            END,
            CASE
                WHEN p_input ? 'license' AND pg_catalog.jsonb_typeof(p_input->'license') <> 'null'
                THEN p_input->>'license'
                ELSE NULL
            END,
            COALESCE(p_input->>'source_tier', 'third_party'),
            COALESCE(p_input->>'execution_mode', 'container'),
            'registered',
            1,
            p_input->>'protocol_version',
            CASE
                WHEN p_input ? 'artifact' AND pg_catalog.jsonb_typeof(p_input->'artifact') <> 'null'
                THEN p_input->>'artifact'
                ELSE NULL
            END,
            p_input->'entrypoint',
            COALESCE(p_input->'resource', '{}'::jsonb),
            p_input->'capabilities',
            p_input->'manifest',
            p_input->'capabilities_snapshot',
            p_input->>'capabilities_digest'
        )
        RETURNING * INTO v_row;

        RETURN yoao_learning_v1._trainer_plugin_projection(v_row);
    END;
    $$
    """,
    """
    CREATE OR REPLACE FUNCTION yoao_learning_v1.qualify_trainer_plugin(
        p_input jsonb
    ) RETURNS jsonb
    LANGUAGE plpgsql
    SECURITY DEFINER
    SET search_path = pg_catalog, pg_temp
    AS $$
    DECLARE
        v_plugin_id text := p_input->>'plugin_id';
        v_expected_revision integer := (p_input->>'expected_revision')::integer;
        v_report_sha256 text := p_input->>'qualification_report_sha256';
        v_report jsonb := p_input->'qualification_report';
        v_row yoao_learning_v1.trainer_plugins%ROWTYPE;
        v_now timestamptz := pg_catalog.now();
    BEGIN
        SELECT * INTO v_row
        FROM yoao_learning_v1.trainer_plugins
        WHERE plugin_id = v_plugin_id
        FOR UPDATE;
        IF NOT FOUND THEN
            RAISE EXCEPTION 'trainer_plugin_not_found' USING ERRCODE = 'P0002';
        END IF;
        IF v_expected_revision IS NULL THEN
            RAISE EXCEPTION 'expected_revision is required' USING ERRCODE = '22023';
        END IF;
        IF v_row.revision <> v_expected_revision THEN
            RAISE EXCEPTION 'trainer_plugin_revision_conflict' USING ERRCODE = '40001';
        END IF;
        IF v_row.status NOT IN ('registered', 'qualified', 'disabled') THEN
            RAISE EXCEPTION 'trainer_plugin_cannot_qualify_in_status' USING ERRCODE = '22023';
        END IF;
        IF v_report_sha256 IS NULL
           OR v_report_sha256 !~ '^[0-9a-f]{64}$'
           OR v_report IS NULL
           OR pg_catalog.jsonb_typeof(v_report) <> 'object'
        THEN
            RAISE EXCEPTION 'invalid_qualification_report' USING ERRCODE = '22023';
        END IF;

        UPDATE yoao_learning_v1.trainer_plugins
        SET
            status = CASE WHEN v_row.status = 'registered' THEN 'qualified' ELSE v_row.status END,
            revision = v_row.revision + 1,
            qualification_report_sha256 = v_report_sha256,
            qualification_report = v_report,
            qualified_at = v_now,
            updated_at = v_now
        WHERE id = v_row.id
        RETURNING * INTO v_row;

        RETURN yoao_learning_v1._trainer_plugin_projection(v_row);
    END;
    $$
    """,
    """
    CREATE OR REPLACE FUNCTION yoao_learning_v1.transition_trainer_plugin(
        p_input jsonb
    ) RETURNS jsonb
    LANGUAGE plpgsql
    SECURITY DEFINER
    SET search_path = pg_catalog, pg_temp
    AS $$
    DECLARE
        v_plugin_id text := p_input->>'plugin_id';
        v_expected_revision integer := (p_input->>'expected_revision')::integer;
        v_target_status text := p_input->>'target_status';
        v_row yoao_learning_v1.trainer_plugins%ROWTYPE;
        v_now timestamptz := pg_catalog.now();
    BEGIN
        SELECT * INTO v_row
        FROM yoao_learning_v1.trainer_plugins
        WHERE plugin_id = v_plugin_id
        FOR UPDATE;
        IF NOT FOUND THEN
            RAISE EXCEPTION 'trainer_plugin_not_found' USING ERRCODE = 'P0002';
        END IF;
        IF v_expected_revision IS NULL THEN
            RAISE EXCEPTION 'expected_revision is required' USING ERRCODE = '22023';
        END IF;
        IF v_row.revision <> v_expected_revision THEN
            RAISE EXCEPTION 'trainer_plugin_revision_conflict' USING ERRCODE = '40001';
        END IF;
        IF v_row.status = 'retired' THEN
            RAISE EXCEPTION 'trainer_plugin_already_retired' USING ERRCODE = '22023';
        END IF;
        IF v_target_status IS NULL OR v_target_status NOT IN ('enabled', 'disabled', 'retired') THEN
            RAISE EXCEPTION 'invalid_target_status' USING ERRCODE = '22023';
        END IF;
        IF v_row.status = 'registered' AND v_target_status <> 'retired' THEN
            RAISE EXCEPTION 'trainer_plugin_not_qualified' USING ERRCODE = '22023';
        END IF;
        IF v_row.status = 'qualified' AND v_target_status NOT IN ('enabled', 'retired') THEN
            RAISE EXCEPTION 'trainer_plugin_invalid_transition' USING ERRCODE = '22023';
        END IF;
        IF v_row.status = 'enabled' AND v_target_status NOT IN ('disabled', 'retired') THEN
            RAISE EXCEPTION 'trainer_plugin_invalid_transition' USING ERRCODE = '22023';
        END IF;
        IF v_row.status = 'disabled' AND v_target_status NOT IN ('enabled', 'retired') THEN
            RAISE EXCEPTION 'trainer_plugin_invalid_transition' USING ERRCODE = '22023';
        END IF;
        IF v_target_status = 'enabled' AND v_row.qualification_report_sha256 IS NULL THEN
            RAISE EXCEPTION 'trainer_plugin_not_qualified' USING ERRCODE = '22023';
        END IF;

        UPDATE yoao_learning_v1.trainer_plugins
        SET
            status = v_target_status,
            revision = v_row.revision + 1,
            enabled_at = CASE
                WHEN v_target_status = 'enabled' THEN v_now
                ELSE v_row.enabled_at
            END,
            disabled_at = CASE
                WHEN v_target_status = 'disabled' THEN v_now
                WHEN v_target_status = 'enabled' THEN NULL
                ELSE v_row.disabled_at
            END,
            retired_at = CASE
                WHEN v_target_status = 'retired' THEN v_now
                ELSE v_row.retired_at
            END,
            updated_at = v_now
        WHERE id = v_row.id
        RETURNING * INTO v_row;

        RETURN yoao_learning_v1._trainer_plugin_projection(v_row);
    END;
    $$
    """,
    "REVOKE ALL ON FUNCTION yoao_learning_v1.register_trainer_plugin(jsonb) FROM PUBLIC",
    "REVOKE ALL ON FUNCTION yoao_learning_v1.qualify_trainer_plugin(jsonb) FROM PUBLIC",
    "REVOKE ALL ON FUNCTION yoao_learning_v1.transition_trainer_plugin(jsonb) FROM PUBLIC",
    """
    DO $$
    BEGIN
        IF EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = 'application_role') THEN
            GRANT USAGE ON SCHEMA yoao_learning_v1 TO application_role;
            GRANT EXECUTE ON FUNCTION yoao_learning_v1.register_trainer_plugin(jsonb) TO application_role;
            GRANT EXECUTE ON FUNCTION yoao_learning_v1.qualify_trainer_plugin(jsonb) TO application_role;
            GRANT EXECUTE ON FUNCTION yoao_learning_v1.transition_trainer_plugin(jsonb) TO application_role;
        END IF;
    END
    $$
    """,
)

_POOL_ANCHOR_SIGNATURE = (
    "yoao_inference_topology_v1.set_project_pool_enablement(uuid,uuid,boolean,text)"
)
_WS_POOL_ANCHOR_SIGNATURE = "yoao_workspace_v1.clear_primary_backend_bindings(uuid)"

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

_ROUTING_REPLACEMENT_SIGNATURE = (
    "yoao_inference_topology_v1.authorize_plugin_routing_replacement("
    "uuid,integer,uuid,text,text,text)"
)

_UV_CPU_BEFORE = (
    "    ELSIF is_uv_venv THEN\n"
    "        SELECT * INTO t FROM yoao_inference_gpu_v1.installation_terminal_intents\n"
    "          WHERE backend_registry_id=p_id FOR UPDATE;"
)

_UV_CPU_AFTER = (
    "    ELSIF is_uv_venv THEN\n"
    "        IF r.gpu_resource_id IS NULL THEN\n"
    "            SELECT * INTO s FROM yoao_inference_routing_v1.registry_state WHERE registry_id=p_id FOR UPDATE;\n"
    "            IF s.registry_id IS NULL OR s.backend_incarnation IS NULL THEN\n"
    "                RETURN pg_catalog.jsonb_build_object('status','not_replacement');\n"
    "            END IF;\n"
    "            IF r.url IS DISTINCT FROM p_endpoint\n"
    "               OR r.extra_params #>> '{plugin,installation_id}' IS DISTINCT FROM p_id::text\n"
    "               OR r.extra_params #> '{plugin,revision}' IS DISTINCT FROM pg_catalog.to_jsonb(p_revision)\n"
    "               OR r.extra_params #>> '{plugin,status}' NOT IN ('prepared','disabled')\n"
    "               OR r.extra_params #>> '{plugin,status}' IS NULL\n"
    "               OR r.extra_params #>> '{plugin,manifest,resource,device}' IS DISTINCT FROM 'cpu'\n"
    "               OR r.extra_params #>> '{plugin,resource,gpu_resource_id}' IS NOT NULL\n"
    "               OR r.extra_params #>> '{plugin_lifecycle,launch,installation_id}' IS DISTINCT FROM p_id::text\n"
    "               OR r.extra_params #>> '{plugin_lifecycle,launch,registry_id}' IS DISTINCT FROM p_id::text\n"
    "               OR r.extra_params #> '{plugin_lifecycle,launch,resource}' IS DISTINCT FROM r.extra_params #> '{plugin,resource}'\n"
    "               OR r.extra_params #> '{plugin_lifecycle,launch,entrypoint}' IS DISTINCT FROM r.extra_params #> '{plugin,manifest,entrypoint}'\n"
    "               OR r.extra_params #>> '{plugin_lifecycle,launch,lockfile_sha256}' IS DISTINCT FROM r.extra_params #>> '{plugin,manifest,lockfile_sha256}'\n"
    "               OR ((r.extra_params #> '{plugin_lifecycle,launch}') - ARRAY['installation_id','registry_id','resource']) IS DISTINCT FROM v_proc\n"
    "               OR pg_catalog.jsonb_typeof(r.extra_params #> '{plugin_lifecycle,stopped}') IS DISTINCT FROM 'array'\n"
    "               OR pg_catalog.jsonb_array_length(r.extra_params #> '{plugin_lifecycle,stopped}') < 1\n"
    "               OR EXISTS (SELECT 1 FROM pg_catalog.jsonb_array_elements(r.extra_params #> '{plugin_lifecycle,stopped}') x\n"
    "                          WHERE x->'process_identity'=v_proc OR x->>'boot_id'=p_boot_id\n"
    "                             OR (COALESCE(x #>> '{process_identity,launch_generation}','') ~ '^[1-9][0-9]*$'\n"
    "                                 AND (x #>> '{process_identity,launch_generation}')::bigint >= (v_proc->>'launch_generation')::bigint)\n"
    "                             OR (v_proc->'start_ticks' IS DISTINCT FROM 'null'::jsonb\n"
    "                                 AND x #>> '{process_identity,pid}' = v_proc->>'pid'\n"
    "                                 AND x #>> '{process_identity,start_ticks}' = v_proc->>'start_ticks')) THEN\n"
    "                RETURN pg_catalog.jsonb_build_object('status','rejected','reason','replacement_unproven');\n"
    "            END IF;\n"
    "            IF r.extra_params #>> '{plugin_lifecycle,activation,boot_id}' IS NOT DISTINCT FROM p_boot_id THEN\n"
    "                RETURN pg_catalog.jsonb_build_object('status','not_replacement');\n"
    "            END IF;\n"
    "        ELSE\n"
    "            SELECT * INTO t FROM yoao_inference_gpu_v1.installation_terminal_intents\n"
    "              WHERE backend_registry_id=p_id FOR UPDATE;"
)

_UV_END_BEFORE = (
    "            RETURN pg_catalog.jsonb_build_object('status','rejected','reason','replacement_unproven');\n"
    "        END IF;\n"
    "    ELSE\n"
    "        IF v_kind IS DISTINCT FROM 'container' THEN"
)

_UV_END_AFTER = (
    "            RETURN pg_catalog.jsonb_build_object('status','rejected','reason','replacement_unproven');\n"
    "            END IF;\n"
    "        END IF;\n"
    "    ELSE\n"
    "        IF v_kind IS DISTINCT FROM 'container' THEN"
)

_CONTAINER_CPU_BEFORE = (
    "        IF v_kind IS DISTINCT FROM 'container' THEN\n"
    "            RETURN pg_catalog.jsonb_build_object('status','rejected','reason','invalid_identity');\n"
    "        END IF;\n"
    "        SELECT * INTO t FROM yoao_inference_gpu_v1.installation_terminal_intents\n"
    "          WHERE backend_registry_id=p_id FOR UPDATE;"
)

_CONTAINER_CPU_AFTER = (
    "        IF v_kind IS DISTINCT FROM 'container' THEN\n"
    "            RETURN pg_catalog.jsonb_build_object('status','rejected','reason','invalid_identity');\n"
    "        END IF;\n"
    "        IF r.gpu_resource_id IS NULL THEN\n"
    "            SELECT * INTO s FROM yoao_inference_routing_v1.registry_state WHERE registry_id=p_id FOR UPDATE;\n"
    "            IF s.registry_id IS NULL OR s.backend_incarnation IS NULL THEN\n"
    "                RETURN pg_catalog.jsonb_build_object('status','not_replacement');\n"
    "            END IF;\n"
    "            IF r.url IS DISTINCT FROM p_endpoint\n"
    "               OR r.extra_params #>> '{plugin,installation_id}' IS DISTINCT FROM p_id::text\n"
    "               OR r.extra_params #> '{plugin,revision}' IS DISTINCT FROM pg_catalog.to_jsonb(p_revision)\n"
    "               OR r.extra_params #>> '{plugin,status}' NOT IN ('prepared','disabled')\n"
    "               OR r.extra_params #>> '{plugin,status}' IS NULL\n"
    "               OR r.extra_params #>> '{plugin,manifest,resource,device}' IS DISTINCT FROM 'cpu'\n"
    "               OR r.extra_params #>> '{plugin,resource,gpu_resource_id}' IS NOT NULL\n"
    "               OR r.extra_params #>> '{plugin_lifecycle,launch,installation_id}' IS DISTINCT FROM p_id::text\n"
    "               OR r.extra_params #>> '{plugin_lifecycle,launch,registry_id}' IS DISTINCT FROM p_id::text\n"
    "               OR r.extra_params #>> '{plugin_lifecycle,launch,artifact}' IS DISTINCT FROM r.extra_params #>> '{plugin,manifest,artifact}'\n"
    "               OR r.extra_params #> '{plugin_lifecycle,launch,resource}' IS DISTINCT FROM r.extra_params #> '{plugin,resource}'\n"
    "               OR r.extra_params #>> '{plugin_lifecycle,launch,container_id}' IS DISTINCT FROM p_container_id\n"
    "               OR COALESCE(r.extra_params #>> '{plugin_lifecycle,launch,image_id}','') !~ '^sha256:[0-9a-f]{64}$'\n"
    "               OR (r.extra_params #> '{plugin_lifecycle,launch}') - ARRAY['installation_id','registry_id','artifact','image_id','container_id','resource'] IS DISTINCT FROM '{}'::jsonb\n"
    "               OR pg_catalog.jsonb_typeof(r.extra_params #> '{plugin_lifecycle,stopped}') IS DISTINCT FROM 'array'\n"
    "               OR pg_catalog.jsonb_array_length(r.extra_params #> '{plugin_lifecycle,stopped}') < 1\n"
    "               OR EXISTS (SELECT 1 FROM pg_catalog.jsonb_array_elements(r.extra_params #> '{plugin_lifecycle,stopped}') x\n"
    "                          WHERE x->>'container_id'=p_container_id OR x->>'boot_id'=p_boot_id) THEN\n"
    "                RETURN pg_catalog.jsonb_build_object('status','rejected','reason','replacement_unproven');\n"
    "            END IF;\n"
    "            IF r.extra_params #>> '{plugin_lifecycle,activation,boot_id}' IS NOT DISTINCT FROM p_boot_id THEN\n"
    "                RETURN pg_catalog.jsonb_build_object('status','not_replacement');\n"
    "            END IF;\n"
    "        ELSE\n"
    "            SELECT * INTO t FROM yoao_inference_gpu_v1.installation_terminal_intents\n"
    "              WHERE backend_registry_id=p_id FOR UPDATE;"
)

_CONTAINER_END_BEFORE = (
    "            RETURN pg_catalog.jsonb_build_object('status','rejected','reason','replacement_unproven');\n"
    "        END IF;\n"
    "    END IF;\n"
    "\n"
    "    SELECT * INTO c FROM yoao_inference_routing_v1.controls WHERE id=p_control_id FOR UPDATE;"
)

_CONTAINER_END_AFTER = (
    "            RETURN pg_catalog.jsonb_build_object('status','rejected','reason','replacement_unproven');\n"
    "            END IF;\n"
    "        END IF;\n"
    "    END IF;\n"
    "\n"
    "    SELECT * INTO c FROM yoao_inference_routing_v1.controls WHERE id=p_control_id FOR UPDATE;"
)

_CPU_REPLACEMENT_PATCHES: list[tuple[str, str]] = [
    (_UV_CPU_BEFORE, _UV_CPU_AFTER),
    (_UV_END_BEFORE, _UV_END_AFTER),
    (_CONTAINER_CPU_BEFORE, _CONTAINER_CPU_AFTER),
    (_CONTAINER_END_BEFORE, _CONTAINER_END_AFTER),
]

_SYNC_GPU_MEMBERSHIP_SIGNATURE = "public.sync_gpu_backend_membership()"

_SYNC_GPU_MEMBERSHIP_PATCHES: list[tuple[str, str]] = [
    (
        "                OLD.auth_token IS NOT NULL AND NEW.auth_token =\n"
        "                    'retired-sha256:' || pg_catalog.encode(pg_catalog.sha256(pg_catalog.convert_to(OLD.auth_token, 'UTF8')), 'hex')",
        "                OLD.auth_token IS NOT NULL AND NEW.auth_token =\n"
        "                    'retired-sha256:' || coalesce(\n"
        "                        NULLIF(OLD.extra_params->>'plugin_auth_token_sha256', ''),\n"
        "                        NULLIF(OLD.extra_params #>> '{plugin,auth_token_sha256}', ''),\n"
        "                        pg_catalog.encode(pg_catalog.sha256(pg_catalog.convert_to(OLD.auth_token, 'UTF8')), 'hex')\n"
        "                    )",
    ),
    (
        "                 OR (OLD.extra_params #>> '{plugin,status}' = 'disabled'\n"
        "                     AND NEW.auth_token = 'retired-sha256:' ||\n"
        "                         pg_catalog.encode(pg_catalog.sha256(pg_catalog.convert_to(OLD.auth_token,'UTF8')),'hex')))",
        "                 OR (OLD.extra_params #>> '{plugin,status}' = 'disabled'\n"
        "                     AND NEW.auth_token = 'retired-sha256:' || coalesce(\n"
        "                         NULLIF(OLD.extra_params->>'plugin_auth_token_sha256', ''),\n"
        "                         NULLIF(OLD.extra_params #>> '{plugin,auth_token_sha256}', ''),\n"
        "                         pg_catalog.encode(pg_catalog.sha256(pg_catalog.convert_to(OLD.auth_token,'UTF8')),'hex')\n"
        "                     )))",
    ),
]


def upgrade() -> None:
    _patch_function(_ROUTING_STEP_SIGNATURE, _ROUTING_STEP_PATCHES, downgrade=False)

    _execute_as_table_owner(
        "yoao_inference_routing_v1.plugin_replacement_bindings",
        [
            "ALTER TABLE yoao_inference_routing_v1.plugin_replacement_bindings "
            "ALTER COLUMN container_id DROP NOT NULL, "
            "ADD COLUMN IF NOT EXISTS process_identity jsonb, "
            "DROP CONSTRAINT IF EXISTS ck_plugin_replacement_bindings_typed_identity, "
            "ADD CONSTRAINT ck_plugin_replacement_bindings_typed_identity CHECK ("
            "(container_id IS NOT NULL AND process_identity IS NULL "
            " AND container_id ~ '^[0-9a-f]{64}$') OR "
            "(container_id IS NULL AND process_identity IS NOT NULL "
            " AND pg_catalog.jsonb_typeof(process_identity) = 'object'))"
        ],
    )
    _patch_function(
        "yoao_inference_topology_v1.command_plugin_installation(uuid,integer,text,text)",
        _COMMAND_PATCHES,
        downgrade=False,
    )
    _patch_function(
        _ROUTING_REPLACEMENT_SIGNATURE,
        _ROUTING_REPLACEMENT_PATCHES,
        downgrade=False,
    )
    _patch_function(
        "yoao_inference_gpu_v1.gpu_authority_step(text,text)",
        _GPU_AUTHORITY_PATCHES,
        downgrade=False,
    )
    _patch_function(
        "yoao_inference_gpu_v1.gpu_plugin_terminal_proof_valid(uuid,jsonb)",
        _TERMINAL_PROOF_PATCHES,
        downgrade=False,
    )
    _patch_function(
        "yoao_inference_gpu_v1.gpu_plugin_retirement_closure(uuid,text,bigint)",
        _RETIREMENT_CLOSURE_PATCHES,
        downgrade=False,
    )
    _patch_function(
        "yoao_inference_backend_endpoint_v1.open_installation_terminal_endpoint(uuid,uuid,text,text,text)",
        _TERMINAL_ENDPOINT_PATCHES,
        downgrade=False,
    )

    _execute_as_function_owner(_TRAINER_ANCHOR_SIGNATURE, _TRAINER_UPGRADE_STATEMENTS)
    _ensure_trainer_objects_owned_by_anchor()
    for fn_sig in _TRAINER_PUBLIC_FUNCTIONS:
        _mirror_execute_grants(_TRAINER_ANCHOR_SIGNATURE, fn_sig)

    _execute_as_function_owner(
        _POOL_ANCHOR_SIGNATURE,
        [
            _TOPOLOGY_UPGRADE_DDL,
            "REVOKE ALL ON FUNCTION yoao_inference_topology_v1.migrate_plugin_project_pool_bindings(uuid, uuid) FROM PUBLIC",
        ],
    )
    _mirror_execute_grants(
        _POOL_ANCHOR_SIGNATURE,
        "yoao_inference_topology_v1.migrate_plugin_project_pool_bindings(uuid,uuid)",
    )
    _execute_as_function_owner(
        _WS_POOL_ANCHOR_SIGNATURE,
        [
            _WORKSPACE_UPGRADE_DDL,
            "REVOKE ALL ON FUNCTION yoao_workspace_v1.replace_primary_backend_bindings(uuid, uuid) FROM PUBLIC",
        ],
    )
    _mirror_execute_grants(
        _WS_POOL_ANCHOR_SIGNATURE,
        "yoao_workspace_v1.replace_primary_backend_bindings(uuid,uuid)",
    )

    _patch_function(
        _ROUTING_REPLACEMENT_SIGNATURE, _CPU_REPLACEMENT_PATCHES, downgrade=False
    )
    _patch_function(
        _SYNC_GPU_MEMBERSHIP_SIGNATURE, _SYNC_GPU_MEMBERSHIP_PATCHES, downgrade=False
    )


def downgrade() -> None:
    _patch_function(
        _SYNC_GPU_MEMBERSHIP_SIGNATURE, _SYNC_GPU_MEMBERSHIP_PATCHES, downgrade=True
    )
    _patch_function(
        _ROUTING_REPLACEMENT_SIGNATURE, _CPU_REPLACEMENT_PATCHES, downgrade=True
    )

    _execute_as_function_owner(
        _WS_POOL_ANCHOR_SIGNATURE,
        [
            "DROP FUNCTION IF EXISTS yoao_workspace_v1.replace_primary_backend_bindings(uuid, uuid)",
        ],
    )
    _execute_as_function_owner(
        _POOL_ANCHOR_SIGNATURE,
        [
            "DROP FUNCTION IF EXISTS yoao_inference_topology_v1.migrate_plugin_project_pool_bindings(uuid, uuid)",
        ],
    )

    _execute_as_function_owner(_TRAINER_ANCHOR_SIGNATURE, _TRAINER_DOWNGRADE_STATEMENTS)

    _patch_function(
        "yoao_inference_backend_endpoint_v1.open_installation_terminal_endpoint(uuid,uuid,text,text,text)",
        _TERMINAL_ENDPOINT_PATCHES,
        downgrade=True,
    )
    _patch_function(
        "yoao_inference_gpu_v1.gpu_plugin_retirement_closure(uuid,text,bigint)",
        _RETIREMENT_CLOSURE_PATCHES,
        downgrade=True,
    )
    _patch_function(
        "yoao_inference_gpu_v1.gpu_plugin_terminal_proof_valid(uuid,jsonb)",
        _TERMINAL_PROOF_PATCHES,
        downgrade=True,
    )
    _patch_function(
        "yoao_inference_gpu_v1.gpu_authority_step(text,text)",
        _GPU_AUTHORITY_PATCHES,
        downgrade=True,
    )
    _patch_function(
        _ROUTING_REPLACEMENT_SIGNATURE,
        _ROUTING_REPLACEMENT_PATCHES,
        downgrade=True,
    )
    _patch_function(
        "yoao_inference_topology_v1.command_plugin_installation(uuid,integer,text,text)",
        _COMMAND_PATCHES,
        downgrade=True,
    )
    _execute_as_table_owner(
        "yoao_inference_routing_v1.plugin_replacement_bindings",
        [
            "DELETE FROM yoao_inference_routing_v1.plugin_replacement_bindings "
            "WHERE container_id IS NULL",
            "ALTER TABLE yoao_inference_routing_v1.plugin_replacement_bindings "
            "DROP CONSTRAINT IF EXISTS ck_plugin_replacement_bindings_typed_identity, "
            "DROP COLUMN IF EXISTS process_identity, "
            "ALTER COLUMN container_id SET NOT NULL",
        ],
    )

    _patch_function(_ROUTING_STEP_SIGNATURE, _ROUTING_STEP_PATCHES, downgrade=True)
