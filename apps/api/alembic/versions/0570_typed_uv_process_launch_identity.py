"""Restore strict 64-hex container IDs and add typed uv_venv process launch identity."""

from __future__ import annotations

from alembic import op
from sqlalchemy import text

revision = "bo0570"
down_revision = "bo0569"
branch_labels = depends_on = None


def _execute_as_function_owner(signature: str, ddl: str) -> None:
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
    try:
        bind.execute(text(f"SET LOCAL ROLE {quoted_owner}"))
        bind.exec_driver_sql(ddl)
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


def upgrade() -> None:
    _execute_as_table_owner(
        "yoao_inference_routing_v1.plugin_replacement_bindings",
        [
            "ALTER TABLE yoao_inference_routing_v1.plugin_replacement_bindings "
            "ALTER COLUMN container_id DROP NOT NULL, "
            "ADD COLUMN IF NOT EXISTS process_identity jsonb, "
            "DROP CONSTRAINT IF EXISTS ck_plugin_replacement_bindings_typed_identity, "
            "ADD CONSTRAINT ck_plugin_replacement_bindings_typed_identity CHECK ("
            "(container_id IS NOT NULL AND process_identity IS NULL AND "
            "(container_id = 'direct' OR container_id ~ '^[0-9a-f]{64}$')) "
            "OR (container_id IS NULL AND process_identity IS NOT NULL AND "
            "pg_catalog.jsonb_typeof(process_identity) = 'object')"
            ")"
        ],
    )
    _patch_function(
        "yoao_inference_topology_v1.command_plugin_installation(uuid,integer,text,text)",
        _COMMAND_PATCHES,
        downgrade=False,
    )
    _patch_function(
        "yoao_inference_topology_v1.authorize_plugin_routing_replacement(uuid,integer,uuid,text,text,text)",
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


def downgrade() -> None:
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
        "yoao_inference_topology_v1.authorize_plugin_routing_replacement(uuid,integer,uuid,text,text,text)",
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
