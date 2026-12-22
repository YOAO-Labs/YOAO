"""Add local GPU plugin recovery: deploy node identities, desired_state/host_boot_id, GPU offline termination, and routing reconcile."""

from __future__ import annotations

from typing import NamedTuple

from alembic import op
from sqlalchemy import text

revision = "bo0573"
down_revision = "bo0572"
branch_labels = depends_on = None

_PLUGIN_GET_SIG = "yoao_inference_topology_v1.plugin_installation(uuid)"
_PLUGIN_LIST_SIG = "yoao_inference_topology_v1.plugin_installations()"
_PREPARE_SIG = "yoao_inference_topology_v1.prepare_plugin_installation(text)"
_COMMAND_SIG = (
    "yoao_inference_topology_v1.command_plugin_installation(uuid,integer,text,text)"
)
_ROUTING_REPLACE_SIG = "yoao_inference_topology_v1.authorize_plugin_routing_replacement(uuid,integer,uuid,text,text,text)"
_SYNC_MEMBERSHIP_SIG = "public.sync_gpu_backend_membership()"

_GPU_POLICY_SIG = "yoao_inference_gpu_v1.gpu_authority_policy()"
_GPU_STEP_SIG = "yoao_inference_gpu_v1.gpu_authority_step(text,text)"
_GPU_PROOF_VALID_SIG = (
    "yoao_inference_gpu_v1.gpu_plugin_terminal_proof_valid(uuid,jsonb)"
)
_ROUTING_STEP_SIG = "yoao_inference_routing_v1.routing_step(text,text)"
_RECONCILE_OFFLINE_SIG = (
    "yoao_inference_routing_v1.reconcile_offline_host_reboot_scopes(uuid,text,text)"
)

_NEW_NODE_ROUTINES = (
    "yoao_inference_topology_v1.register_plugin_deploy_node(uuid,text,text,text,text)",
    "yoao_inference_topology_v1.authenticate_plugin_deploy_node(text)",
    "yoao_inference_topology_v1.revoke_plugin_deploy_node(uuid)",
    "yoao_inference_topology_v1.get_plugin_deploy_node(uuid)",
    "yoao_inference_topology_v1.get_plugin_deploy_node_by_deployment(text)",
    "yoao_inference_topology_v1.list_plugin_deploy_nodes()",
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
    try:
        bind.execute(text(f"SET LOCAL ROLE {quoted_owner}"))
        for statement in statements:
            bind.exec_driver_sql(statement.strip())
    finally:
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
                f"Expected SQL snippet not found when patching {signature}: {src[:80]!r}"
            )
        updated = updated.replace(src, dst, 1)
    owner = _function_owner_info(signature)
    _execute_as_function_owner(owner, updated)


_SYNC_MEMBERSHIP_PATCHES: list[tuple[str, str]] = [
    (
        "                THEN (OLD.extra_params->'plugin') - ARRAY['status', 'revision']",
        "                THEN (OLD.extra_params->'plugin') - ARRAY['status', 'revision', 'desired_state', 'intent_revision', 'owner_node_id']",
    ),
    (
        "                THEN (NEW.extra_params->'plugin') - ARRAY['status', 'revision']",
        "                THEN (NEW.extra_params->'plugin') - ARRAY['status', 'revision', 'desired_state', 'intent_revision', 'owner_node_id']",
    ),
]

_ROUTING_REPLACEMENT_PATCHES: list[tuple[str, str]] = [
    (
        "OR (r.extra_params #> '{plugin_lifecycle,launch}') - ARRAY['installation_id','registry_id','artifact','image_id','container_id','resource'] IS DISTINCT FROM '{}'::jsonb",
        "OR (r.extra_params #> '{plugin_lifecycle,launch}') - ARRAY['installation_id','registry_id','artifact','image_id','container_id','resource','host_boot_id'] IS DISTINCT FROM '{}'::jsonb",
    ),
    (
        "OR (r.extra_params #> '{plugin_lifecycle,launch}') - ARRAY['installation_id','registry_id','artifact','image_id','container_id','resource'] IS DISTINCT FROM '{}'::jsonb",
        "OR (r.extra_params #> '{plugin_lifecycle,launch}') - ARRAY['installation_id','registry_id','artifact','image_id','container_id','resource','host_boot_id'] IS DISTINCT FROM '{}'::jsonb",
    ),
]

_PREPARE_PATCHES: list[tuple[str, str]] = [
    (
        "        RETURN jsonb_build_object('registry_id',k,'installation',i);",
        "        i := i || jsonb_build_object(\n"
        "            'desired_state', coalesce(NULLIF(i->>'desired_state',''), CASE WHEN i->>'status'='active' THEN 'running' ELSE 'stopped' END),\n"
        "            'intent_revision', CASE WHEN coalesce(i->>'intent_revision','') ~ '^[1-9][0-9]*$' THEN (i->>'intent_revision')::integer ELSE 1 END,\n"
        "            'owner_node_id', i->'owner_node_id'\n"
        "        );\n"
        "        RETURN jsonb_build_object('registry_id',k,'installation',i);",
    ),
    (
        "    IF exec_mode = 'container' AND NOT (v ? 'execution_mode') AND NOT (v ? 'source_tier') THEN\n"
        "        i := jsonb_build_object('installation_id',k,'manifest',v->'manifest',\n"
        "            'resource',v->'resource','status','prepared','revision',1);\n"
        "    ELSE\n"
        "        i := jsonb_build_object('installation_id',k,'manifest',v->'manifest',\n"
        "            'resource',v->'resource','status','prepared','revision',1,\n"
        "            'execution_mode',exec_mode,'source_tier',tier);\n"
        "    END IF;",
        "    IF exec_mode = 'container' AND NOT (v ? 'execution_mode') AND NOT (v ? 'source_tier') THEN\n"
        "        i := jsonb_build_object('installation_id',k,'manifest',v->'manifest',\n"
        "            'resource',v->'resource','status','prepared','revision',1,\n"
        "            'desired_state','stopped','intent_revision',1,'owner_node_id',NULL);\n"
        "    ELSE\n"
        "        i := jsonb_build_object('installation_id',k,'manifest',v->'manifest',\n"
        "            'resource',v->'resource','status','prepared','revision',1,\n"
        "            'execution_mode',exec_mode,'source_tier',tier,\n"
        "            'desired_state','stopped','intent_revision',1,'owner_node_id',NULL);\n"
        "    END IF;",
    ),
]

_COMMAND_PATCHES: list[tuple[str, str]] = [
    (
        "    v_base_revision integer;\nBEGIN",
        "    v_base_revision integer;\n"
        "    v_cur_desired text;\n"
        "    v_next_desired text;\n"
        "    v_cur_intent_rev integer;\n"
        "    v_next_intent_rev integer;\n"
        "    v_owner_node_id uuid;\n"
        "    v_clean_evidence jsonb;\n"
        "    v_require_desired_running boolean := false;\n"
        "    v_expected_intent_rev integer;\n"
        "    v_next_revision integer;\n"
        "    v_recovery_pool_snap jsonb;\n"
        "BEGIN",
    ),
    (
        "    status := i->>'status';",
        "    status := i->>'status';\n"
        "    v_cur_desired := coalesce(NULLIF(i->>'desired_state',''), CASE WHEN status='active' THEN 'running' ELSE 'stopped' END);\n"
        "    v_next_desired := v_cur_desired;\n"
        "    v_cur_intent_rev := CASE WHEN coalesce(i->>'intent_revision','') ~ '^[1-9][0-9]*$' THEN (i->>'intent_revision')::integer ELSE 1 END;\n"
        "    v_next_intent_rev := v_cur_intent_rev;\n"
        "    v_next_revision := p_revision + 1;",
    ),
    (
        "        ELSE\n"
        "            IF status NOT IN ('prepared','disabled')\n"
        "               OR jsonb_typeof(evidence) IS DISTINCT FROM 'object'\n"
        "               OR evidence - ARRAY['installation_id','registry_id','artifact','image_id','container_id','resource'] <> '{}'::jsonb\n"
        "               OR evidence->>'installation_id' IS DISTINCT FROM p_id::text\n"
        "               OR evidence->>'registry_id' IS DISTINCT FROM p_id::text\n"
        "               OR evidence->>'artifact' IS DISTINCT FROM i->'manifest'->>'artifact'\n"
        "               OR evidence->'resource' IS DISTINCT FROM i->'resource'\n"
        "               OR coalesce(evidence->>'container_id','') !~ '^[0-9a-f]{64}$'\n"
        "               OR coalesce(evidence->>'image_id','') !~ '^sha256:[0-9a-f]{64}$' THEN\n"
        "                RAISE EXCEPTION USING ERRCODE='22023', MESSAGE='invalid plugin launch receipt or state';\n"
        "            END IF;",
        "        ELSE\n"
        "            IF status NOT IN ('prepared','disabled')\n"
        "               OR jsonb_typeof(evidence) IS DISTINCT FROM 'object'\n"
        "               OR evidence - ARRAY['installation_id','registry_id','artifact','image_id','container_id','resource','host_boot_id'] <> '{}'::jsonb\n"
        "               OR evidence->>'installation_id' IS DISTINCT FROM p_id::text\n"
        "               OR evidence->>'registry_id' IS DISTINCT FROM p_id::text\n"
        "               OR evidence->>'artifact' IS DISTINCT FROM i->'manifest'->>'artifact'\n"
        "               OR evidence->'resource' IS DISTINCT FROM i->'resource'\n"
        "               OR coalesce(evidence->>'container_id','') !~ '^[0-9a-f]{64}$'\n"
        "               OR coalesce(evidence->>'image_id','') !~ '^sha256:[0-9a-f]{64}$'\n"
        "               OR (evidence ? 'host_boot_id' AND evidence->'host_boot_id' IS DISTINCT FROM 'null'::jsonb\n"
        "                   AND coalesce(evidence->>'host_boot_id','') !~ '^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$') THEN\n"
        "                RAISE EXCEPTION USING ERRCODE='22023', MESSAGE='invalid plugin launch receipt or state';\n"
        "            END IF;",
    ),
    (
        "        IF lifecycle->'launch' IS DISTINCT FROM evidence THEN\n"
        "            lifecycle := (lifecycle - 'proof' - 'activation' - 'qualification') || jsonb_build_object('launch',evidence);\n"
        "        END IF;\n"
        "        v_next_phase := 'launch_recorded';\n"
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
        "        v_recovery_pool_snap := coalesce(\n"
        "            lifecycle #> '{proof,offline_evidence,pool_snapshot}',\n"
        "            lifecycle #> '{activation_context,recovery_pool_snapshot}'\n"
        "        );\n"
        "        IF lifecycle->'launch' IS DISTINCT FROM evidence THEN\n"
        "            lifecycle := (lifecycle - 'proof' - 'activation' - 'qualification') || jsonb_build_object('launch',evidence);\n"
        "        END IF;\n"
        "        v_next_phase := 'launch_recorded';\n"
        "        v_next_phase_ctx := CASE\n"
        "            WHEN is_uv_venv THEN jsonb_build_object(\n"
        "                'process_identity', evidence - ARRAY['installation_id','registry_id','resource'],\n"
        "                'base_revision', p_revision\n"
        "            )\n"
        "            ELSE jsonb_build_object(\n"
        "                'container_id', evidence->>'container_id',\n"
        "                'base_revision', p_revision\n"
        "            )\n"
        "        END || CASE\n"
        "            WHEN v_recovery_pool_snap IS NOT NULL THEN jsonb_build_object('recovery_pool_snapshot', v_recovery_pool_snap)\n"
        "            ELSE '{}'::jsonb\n"
        "        END;",
    ),
    (
        "            lifecycle := (lifecycle - 'proof') || jsonb_build_object('activation',direct_activation);\n"
        "            status := 'active';\n"
        "            v_next_phase := 'active';\n"
        "            v_next_phase_ctx := jsonb_build_object('boot_id', evidence->>'boot_id');\n"
        "        ELSE\n"
        "            IF status = 'active'\n"
        "               AND jsonb_typeof(evidence) = 'object'\n"
        "               AND lifecycle->'launch' = (evidence - ARRAY['endpoint','boot_id','control_epoch'])\n"
        "               AND active->>'boot_id' = evidence->>'boot_id' THEN\n"
        "                RETURN jsonb_build_object('registry_id',p_id,'installation',i);\n"
        "            END IF;\n"
        "            IF (i->>'revision')::integer IS DISTINCT FROM p_revision THEN\n"
        "                RAISE EXCEPTION USING ERRCODE='22023', MESSAGE='stale plugin installation revision';\n"
        "            END IF;\n"
        "            IF status NOT IN ('prepared','disabled') OR jsonb_typeof(evidence) IS DISTINCT FROM 'object'\n"
        "               OR (is_local_gpu AND NOT is_uv_venv\n"
        "                   AND jsonb_typeof(lifecycle->'qualification') IS DISTINCT FROM 'object')\n"
        "               OR evidence - ARRAY['endpoint','boot_id','control_epoch'] IS DISTINCT FROM lifecycle->'launch'\n"
        "               OR evidence->>'endpoint' IS DISTINCT FROM r.url\n"
        "               OR coalesce(evidence->>'boot_id','') = ''\n"
        "               OR (NOT is_local_gpu\n"
        "                   AND evidence->'control_epoch' IS DISTINCT FROM 'null'::jsonb)\n"
        "               OR (is_local_gpu\n"
        "                   AND evidence->'control_epoch' IS DISTINCT FROM 'null'::jsonb\n"
        "                   AND coalesce(evidence->>'control_epoch','') !~ '^[1-9][0-9]*$') THEN\n"
        "                RAISE EXCEPTION USING ERRCODE='22023', MESSAGE='invalid plugin activation evidence or state';\n"
        "            END IF;\n"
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
        "            END LOOP;\n"
        "            lifecycle := (lifecycle - 'proof') || jsonb_build_object('activation',evidence);\n"
        "            status := 'active';\n"
        "            v_next_phase := 'active';\n"
        "            v_next_phase_ctx := COALESCE(v_phase_ctx, '{}'::jsonb) || jsonb_build_object(\n"
        "                'boot_id', evidence->>'boot_id',\n"
        "                'control_epoch', evidence->'control_epoch'\n"
        "            );\n"
        "        END IF;",
        "            lifecycle := (lifecycle - 'proof') || jsonb_build_object('activation',direct_activation);\n"
        "            status := 'active';\n"
        "            IF v_cur_desired IS DISTINCT FROM 'running' THEN\n"
        "                v_next_desired := 'running';\n"
        "                v_next_intent_rev := v_cur_intent_rev + 1;\n"
        "            END IF;\n"
        "            v_next_phase := 'active';\n"
        "            v_next_phase_ctx := jsonb_build_object('boot_id', evidence->>'boot_id');\n"
        "        ELSE\n"
        "            v_owner_node_id := NULL;\n"
        "            v_require_desired_running := false;\n"
        "            v_expected_intent_rev := NULL;\n"
        "            IF jsonb_typeof(evidence) = 'object' THEN\n"
        "                IF evidence ? 'owner_node_id' AND evidence->'owner_node_id' IS DISTINCT FROM 'null'::jsonb THEN\n"
        "                    IF coalesce(evidence->>'owner_node_id','') !~ '^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$' THEN\n"
        "                        RAISE EXCEPTION USING ERRCODE='22023', MESSAGE='invalid owner_node_id';\n"
        "                    END IF;\n"
        "                    v_owner_node_id := (evidence->>'owner_node_id')::uuid;\n"
        "                    IF NOT EXISTS (\n"
        "                        SELECT 1 FROM yoao_inference_topology_v1.plugin_deploy_nodes AS n\n"
        "                        WHERE n.node_id = v_owner_node_id AND n.status = 'active'\n"
        "                    ) THEN\n"
        "                        RAISE EXCEPTION USING ERRCODE='22023', MESSAGE='unknown or revoked owner_node_id';\n"
        "                    END IF;\n"
        "                END IF;\n"
        "                IF evidence ? 'require_desired_running' THEN\n"
        "                    IF jsonb_typeof(evidence->'require_desired_running') IS DISTINCT FROM 'boolean' THEN\n"
        "                        RAISE EXCEPTION USING ERRCODE='22023', MESSAGE='invalid require_desired_running';\n"
        "                    END IF;\n"
        "                    v_require_desired_running := (evidence->>'require_desired_running')::boolean;\n"
        "                END IF;\n"
        "                IF evidence ? 'expected_intent_revision' AND evidence->'expected_intent_revision' IS DISTINCT FROM 'null'::jsonb THEN\n"
        "                    IF jsonb_typeof(evidence->'expected_intent_revision') IS DISTINCT FROM 'number'\n"
        "                       OR coalesce(evidence->>'expected_intent_revision','') !~ '^[1-9][0-9]*$' THEN\n"
        "                        RAISE EXCEPTION USING ERRCODE='22023', MESSAGE='invalid expected_intent_revision';\n"
        "                    END IF;\n"
        "                    v_expected_intent_rev := (evidence->>'expected_intent_revision')::integer;\n"
        "                END IF;\n"
        "            END IF;\n"
        "            v_clean_evidence := CASE WHEN jsonb_typeof(evidence) = 'object'\n"
        "                THEN evidence - ARRAY['owner_node_id','require_desired_running','expected_intent_revision']\n"
        "                ELSE evidence END;\n"
        "            IF status = 'active'\n"
        "               AND jsonb_typeof(v_clean_evidence) = 'object'\n"
        "               AND lifecycle->'launch' = (v_clean_evidence - ARRAY['endpoint','boot_id','control_epoch'])\n"
        "               AND active->>'boot_id' = v_clean_evidence->>'boot_id' THEN\n"
        "                RETURN jsonb_build_object('registry_id',p_id,'installation',i);\n"
        "            END IF;\n"
        "            IF (i->>'revision')::integer IS DISTINCT FROM p_revision THEN\n"
        "                RAISE EXCEPTION USING ERRCODE='22023', MESSAGE='stale plugin installation revision';\n"
        "            END IF;\n"
        "            IF v_require_desired_running AND v_cur_desired IS DISTINCT FROM 'running' THEN\n"
        "                RAISE EXCEPTION USING ERRCODE='22023', MESSAGE='installation desired_state is not running';\n"
        "            END IF;\n"
        "            IF v_expected_intent_rev IS NOT NULL AND v_cur_intent_rev IS DISTINCT FROM v_expected_intent_rev THEN\n"
        "                RAISE EXCEPTION USING ERRCODE='22023', MESSAGE='stale plugin intent revision';\n"
        "            END IF;\n"
        "            IF status NOT IN ('prepared','disabled') OR jsonb_typeof(v_clean_evidence) IS DISTINCT FROM 'object'\n"
        "               OR (is_local_gpu AND NOT is_uv_venv\n"
        "                   AND jsonb_typeof(lifecycle->'qualification') IS DISTINCT FROM 'object')\n"
        "               OR v_clean_evidence - ARRAY['endpoint','boot_id','control_epoch'] IS DISTINCT FROM lifecycle->'launch'\n"
        "               OR v_clean_evidence->>'endpoint' IS DISTINCT FROM r.url\n"
        "               OR coalesce(v_clean_evidence->>'boot_id','') = ''\n"
        "               OR (NOT is_local_gpu\n"
        "                   AND v_clean_evidence->'control_epoch' IS DISTINCT FROM 'null'::jsonb)\n"
        "               OR (is_local_gpu\n"
        "                   AND v_clean_evidence->'control_epoch' IS DISTINCT FROM 'null'::jsonb\n"
        "                   AND coalesce(v_clean_evidence->>'control_epoch','') !~ '^[1-9][0-9]*$') THEN\n"
        "                RAISE EXCEPTION USING ERRCODE='22023', MESSAGE='invalid plugin activation evidence or state';\n"
        "            END IF;\n"
        "            FOR stopped IN SELECT value FROM jsonb_array_elements(coalesce(lifecycle->'stopped','[]'::jsonb)) LOOP\n"
        "                IF (NOT is_uv_venv AND stopped->>'container_id'=v_clean_evidence->>'container_id')\n"
        "                   OR (is_uv_venv AND (\n"
        "                       stopped->'process_identity' = (v_clean_evidence - ARRAY['installation_id','registry_id','resource','endpoint','boot_id','control_epoch'])\n"
        "                       OR (coalesce(stopped #>> '{process_identity,launch_generation}','') ~ '^[1-9][0-9]*$'\n"
        "                           AND (stopped #>> '{process_identity,launch_generation}')::bigint >= (v_clean_evidence->>'launch_generation')::bigint)\n"
        "                       OR (v_clean_evidence->'start_ticks' IS DISTINCT FROM 'null'::jsonb\n"
        "                           AND stopped #>> '{process_identity,pid}' = v_clean_evidence->>'pid'\n"
        "                           AND stopped #>> '{process_identity,start_ticks}' = v_clean_evidence->>'start_ticks')))\n"
        "                   OR stopped->>'boot_id'=v_clean_evidence->>'boot_id' THEN\n"
        "                    RAISE EXCEPTION USING ERRCODE='22023', MESSAGE='stopped launch cannot be reactivated';\n"
        "                END IF;\n"
        "            END LOOP;\n"
        "            lifecycle := (lifecycle - 'proof') || jsonb_build_object('activation',v_clean_evidence);\n"
        "            status := 'active';\n"
        "            IF NOT v_require_desired_running AND v_cur_desired IS DISTINCT FROM 'running' THEN\n"
        "                v_next_desired := 'running';\n"
        "                v_next_intent_rev := v_cur_intent_rev + 1;\n"
        "            END IF;\n"
        "            IF v_owner_node_id IS NOT NULL THEN\n"
        "                i := i || jsonb_build_object('owner_node_id', to_jsonb(v_owner_node_id::text));\n"
        "            END IF;\n"
        "            v_next_phase := 'active';\n"
        "            v_next_phase_ctx := (COALESCE(v_phase_ctx, '{}'::jsonb) - 'recovery_pool_snapshot') || jsonb_build_object(\n"
        "                'boot_id', v_clean_evidence->>'boot_id',\n"
        "                'control_epoch', v_clean_evidence->'control_epoch'\n"
        "            );\n"
        "        END IF;",
    ),
    (
        "    ELSIF p_action='disable' THEN\n"
        "        IF status <> 'active' THEN\n"
        "            RAISE EXCEPTION USING ERRCODE='22023', MESSAGE='plugin must be active to disable';\n"
        "        END IF;\n"
        "        lifecycle := lifecycle - 'proof';\n"
        "        status := 'disabled';\n"
        "        v_next_phase := 'idle';\n"
        "        v_next_phase_ctx := NULL;",
        "    ELSIF p_action='disable' THEN\n"
        "        IF status <> 'active' THEN\n"
        "            RAISE EXCEPTION USING ERRCODE='22023', MESSAGE='plugin must be active to disable';\n"
        "        END IF;\n"
        "        IF evidence IS NOT NULL THEN\n"
        "            IF jsonb_typeof(evidence) IS DISTINCT FROM 'object'\n"
        "               OR evidence - ARRAY['desired_state'] <> '{}'::jsonb\n"
        "               OR coalesce(evidence->>'desired_state','') NOT IN ('running','stopped') THEN\n"
        "                RAISE EXCEPTION USING ERRCODE='22023', MESSAGE='invalid plugin disable evidence';\n"
        "            END IF;\n"
        "            IF evidence->>'desired_state' IS DISTINCT FROM v_cur_desired THEN\n"
        "                v_next_desired := evidence->>'desired_state';\n"
        "                v_next_intent_rev := v_cur_intent_rev + 1;\n"
        "            END IF;\n"
        "        END IF;\n"
        "        lifecycle := lifecycle - 'proof';\n"
        "        status := 'disabled';\n"
        "        v_next_phase := 'idle';\n"
        "        v_next_phase_ctx := NULL;\n"
        "    ELSIF p_action='set_desired_state' THEN\n"
        "        IF status = 'retired'\n"
        "           OR jsonb_typeof(evidence) IS DISTINCT FROM 'object'\n"
        "           OR evidence - ARRAY['desired_state','expected_intent_revision'] <> '{}'::jsonb\n"
        "           OR coalesce(evidence->>'desired_state','') NOT IN ('running','stopped') THEN\n"
        "            RAISE EXCEPTION USING ERRCODE='22023', MESSAGE='invalid plugin desired state update';\n"
        "        END IF;\n"
        "        IF evidence ? 'expected_intent_revision' AND evidence->'expected_intent_revision' IS DISTINCT FROM 'null'::jsonb THEN\n"
        "            IF jsonb_typeof(evidence->'expected_intent_revision') IS DISTINCT FROM 'number'\n"
        "               OR coalesce(evidence->>'expected_intent_revision','') !~ '^[1-9][0-9]*$' THEN\n"
        "                RAISE EXCEPTION USING ERRCODE='22023', MESSAGE='invalid expected_intent_revision';\n"
        "            END IF;\n"
        "            IF (evidence->>'expected_intent_revision')::integer IS DISTINCT FROM v_cur_intent_rev THEN\n"
        "                RAISE EXCEPTION USING ERRCODE='22023', MESSAGE='stale plugin intent revision';\n"
        "            END IF;\n"
        "        END IF;\n"
        "        IF evidence->>'desired_state' IS DISTINCT FROM v_cur_desired THEN\n"
        "            v_next_desired := evidence->>'desired_state';\n"
        "            v_next_intent_rev := v_cur_intent_rev + 1;\n"
        "        END IF;\n"
        "        v_next_revision := p_revision;",
    ),
    (
        "        lifecycle := lifecycle || jsonb_build_object('cancelled_prepared',true);\n"
        "        status := 'retired';",
        "        lifecycle := lifecycle || jsonb_build_object('cancelled_prepared',true);\n"
        "        status := 'retired';\n"
        "        IF v_cur_desired IS DISTINCT FROM 'stopped' THEN\n"
        "            v_next_desired := 'stopped';\n"
        "            v_next_intent_rev := v_cur_intent_rev + 1;\n"
        "        END IF;",
    ),
    (
        "        IF is_local_gpu\n"
        "           AND NOT yoao_inference_gpu_v1.gpu_plugin_terminal_proof_valid(p_id, r.extra_params) THEN\n"
        "            RAISE EXCEPTION USING ERRCODE='22023', MESSAGE='settled GPU terminal proof required for retirement';\n"
        "        END IF;\n"
        "        status := 'retired';",
        "        IF is_local_gpu\n"
        "           AND NOT yoao_inference_gpu_v1.gpu_plugin_terminal_proof_valid(p_id, r.extra_params) THEN\n"
        "            RAISE EXCEPTION USING ERRCODE='22023', MESSAGE='settled GPU terminal proof required for retirement';\n"
        "        END IF;\n"
        "        status := 'retired';\n"
        "        IF v_cur_desired IS DISTINCT FROM 'stopped' THEN\n"
        "            v_next_desired := 'stopped';\n"
        "            v_next_intent_rev := v_cur_intent_rev + 1;\n"
        "        END IF;",
    ),
    (
        "    i := i || jsonb_build_object('status',status,'revision',p_revision+1);\n"
        "    IF p_action IN ('disable','quiesce','retire') AND is_local_gpu THEN",
        "    i := i || jsonb_build_object(\n"
        "        'status', status,\n"
        "        'revision', v_next_revision,\n"
        "        'desired_state', v_next_desired,\n"
        "        'intent_revision', v_next_intent_rev,\n"
        "        'owner_node_id', i->'owner_node_id'\n"
        "    );\n"
        "    IF (p_action IN ('disable','quiesce','retire') AND is_local_gpu) OR p_action = 'set_desired_state' THEN",
    ),
]

_COMMAND_QUIESCE_PATCHES: list[tuple[str, str]] = [
    (
        "            IF status NOT IN ('prepared','disabled')\n"
        "               OR jsonb_typeof(evidence) IS DISTINCT FROM 'object'\n"
        "               OR evidence - ARRAY['endpoint','boot_id','control_epoch','generation','pool_ids','operation_id']\n"
        "                   IS DISTINCT FROM lifecycle->'launch'",
        "            IF jsonb_typeof(evidence) IS DISTINCT FROM 'object'\n"
        "               OR (evidence ? 'termination_kind'\n"
        "                   AND coalesce(evidence->>'termination_kind','') NOT IN ('live_drain','host_reboot','legacy_host_reboot_takeover'))\n"
        "               OR (evidence ? 'offline_evidence'\n"
        "                   AND jsonb_typeof(evidence->'offline_evidence') NOT IN ('object','null'))\n"
        "               OR (coalesce(evidence->>'termination_kind','live_drain') = 'live_drain' AND status NOT IN ('prepared','disabled'))\n"
        "               OR (coalesce(evidence->>'termination_kind','live_drain') IN ('host_reboot','legacy_host_reboot_takeover') AND status NOT IN ('prepared','disabled','active'))\n"
        "               OR evidence - ARRAY['endpoint','boot_id','control_epoch','generation','pool_ids','operation_id','termination_kind','offline_evidence']\n"
        "                   IS DISTINCT FROM lifecycle->'launch'",
    ),
]

_GPU_POLICY_PATCHES: list[tuple[str, str]] = [
    (
        "'shadow_snapshot','resource_runtime_observation','installation_terminal','installation_control'",
        "'shadow_snapshot','resource_runtime_observation','installation_terminal','installation_offline_terminal','installation_control'",
    ),
]

_GPU_STEP_OFFLINE_BLOCK = (
    "    ELSIF p_action='installation_offline_terminal' THEN\n"
    "        IF NOT yoao_inference_gpu_v1._exact_keys(v_args,ARRAY['phase','request','preparation','ledger_source_generation'])\n"
    "           OR v_args->>'phase' NOT IN ('reserve','verify','commit')\n"
    "           OR NOT yoao_inference_gpu_v1._exact_keys(\n"
    "               v_args->'request',\n"
    "               ARRAY['registry_id','resource_id','endpoint','boot_id','operation_id','container_id','pool_ids',\n"
    "                     'termination_kind','owner_node_id','previous_host_boot_id','current_host_boot_id',\n"
    "                     'container_running','container_finished_at','takeover_job_id']\n"
    "           )\n"
    "           OR pg_catalog.jsonb_typeof(v_args->'request'->'pool_ids') IS DISTINCT FROM 'array'\n"
    "           OR pg_catalog.jsonb_array_length(v_args->'request'->'pool_ids')=0\n"
    "           OR v_args->'request'->'container_running' IS DISTINCT FROM 'false'::jsonb\n"
    "           OR coalesce(v_args->'request'->>'termination_kind','') NOT IN ('host_reboot','legacy_host_reboot_takeover') THEN\n"
    "            PERFORM yoao_inference_gpu_v1._fail();\n"
    "        END IF;\n"
    "        v_expected := v_args->'request';\n"
    "        v_id := yoao_inference_gpu_v1._uuid(v_expected->'registry_id');\n"
    "        v_resource := yoao_inference_gpu_v1._resource(v_expected->'resource_id');\n"
    "        v_id2 := yoao_inference_gpu_v1._uuid(v_expected->'operation_id');\n"
    "        v_boot := yoao_inference_gpu_v1._string(v_expected->'boot_id',128);\n"
    "        v_text := yoao_inference_gpu_v1._string(v_expected->'endpoint',2048);\n"
    "        v_reason := yoao_inference_gpu_v1._string(v_expected->'container_id',64);\n"
    "        IF v_reason !~ '^[0-9a-f]{64}$' THEN PERFORM yoao_inference_gpu_v1._fail(); END IF;\n"
    "        PERFORM yoao_inference_gpu_v1._uuid(v_expected->'owner_node_id');\n"
    "        PERFORM yoao_inference_gpu_v1._uuid(v_expected->'current_host_boot_id');\n"
    "        IF v_expected->>'termination_kind' = 'host_reboot' THEN\n"
    "            PERFORM yoao_inference_gpu_v1._uuid(v_expected->'previous_host_boot_id');\n"
    "            IF v_expected->>'previous_host_boot_id' = v_expected->>'current_host_boot_id'\n"
    "               OR v_expected->'takeover_job_id' IS DISTINCT FROM 'null'::jsonb THEN\n"
    "                PERFORM yoao_inference_gpu_v1._fail();\n"
    "            END IF;\n"
    "        ELSE\n"
    "            IF v_expected->'previous_host_boot_id' IS DISTINCT FROM 'null'::jsonb THEN\n"
    "                PERFORM yoao_inference_gpu_v1._fail();\n"
    "            END IF;\n"
    "            PERFORM yoao_inference_gpu_v1._uuid(v_expected->'takeover_job_id');\n"
    "        END IF;\n"
    "        IF v_args->'ledger_source_generation' IS DISTINCT FROM 'null'::jsonb\n"
    "           AND (pg_catalog.jsonb_typeof(v_args->'ledger_source_generation') IS DISTINCT FROM 'string'\n"
    "                OR v_args->>'ledger_source_generation' !~ '^[1-9][0-9]{0,18}$'\n"
    "                OR (v_args->>'ledger_source_generation')::numeric>9223372036854775807) THEN\n"
    "            PERFORM yoao_inference_gpu_v1._fail();\n"
    "        END IF;\n"
    "        IF EXISTS(SELECT 1 FROM pg_catalog.jsonb_array_elements(v_expected->'pool_ids') x(value)\n"
    "                  WHERE pg_catalog.jsonb_typeof(x.value) IS DISTINCT FROM 'string'\n"
    "                  OR x.value#>>'{}'='' OR x.value#>>'{}'<>pg_catalog.btrim(x.value#>>'{}')) THEN\n"
    "            PERFORM yoao_inference_gpu_v1._fail();\n"
    "        END IF;\n"
    "        IF v_args->>'phase'='reserve' THEN\n"
    "            IF v_args->'preparation' IS DISTINCT FROM 'null'::jsonb THEN PERFORM yoao_inference_gpu_v1._fail(); END IF;\n"
    "        ELSIF NOT yoao_inference_gpu_v1._exact_keys(v_args->'preparation',ARRAY['membership_epoch','revision','generation','source_generation','control_epoch','runtime_epoch','termination_kind','settled'])\n"
    "              OR pg_catalog.jsonb_typeof(v_args->'preparation'->'settled') IS DISTINCT FROM 'boolean' THEN\n"
    "            PERFORM yoao_inference_gpu_v1._fail();\n"
    "        END IF;\n"
    "        PERFORM yoao_inference_gpu_v1._lock_resource(v_resource,true);\n"
    "        SELECT * INTO v_membership FROM public.gpu_backend_memberships m WHERE m.backend_registry_id=v_id AND m.gpu_resource_id=v_resource FOR UPDATE;\n"
    "        SELECT * INTO v_fence FROM public.gpu_backend_fences f WHERE f.backend_registry_id=v_id FOR UPDATE;\n"
    "        BEGIN\n"
    "            SELECT * INTO v_registry FROM public.ml_backend_registry r WHERE r.id=v_id FOR SHARE NOWAIT;\n"
    "        EXCEPTION WHEN lock_not_available THEN\n"
    "            RETURN pg_catalog.jsonb_build_object('protocol','aap-inference-gpu-native/v1','action',p_action,'result',pg_catalog.jsonb_build_object('status','blocked','reason','registry_busy'));\n"
    "        END;\n"
    "        SELECT * INTO v_terminal_intent FROM yoao_inference_gpu_v1.installation_terminal_intents i WHERE i.backend_registry_id=v_id FOR UPDATE;\n"
    "        v_now := pg_catalog.clock_timestamp();\n"
    "        IF v_membership.backend_registry_id IS NULL OR v_membership.state NOT IN ('pending','active')\n"
    "           OR v_fence.backend_registry_id IS NULL OR v_registry.id IS NULL\n"
    "           OR v_registry.gpu_resource_id IS DISTINCT FROM v_resource\n"
    "           OR v_registry.url IS DISTINCT FROM v_text\n"
    "           OR v_registry.extra_params #>> '{plugin,installation_id}' IS DISTINCT FROM v_id::text\n"
    "           OR v_registry.extra_params #>> '{plugin,status}' NOT IN ('prepared','disabled','active')\n"
    "           OR v_registry.extra_params #>> '{plugin,resource,gpu_resource_id}' IS DISTINCT FROM v_resource\n"
    "           OR COALESCE(v_registry.extra_params #>> '{plugin,execution_mode}','container') IS DISTINCT FROM 'container'\n"
    "           OR v_registry.extra_params #>> '{plugin_lifecycle,launch,container_id}' IS DISTINCT FROM v_reason\n"
    "           OR v_registry.extra_params #>> '{plugin_lifecycle,launch,registry_id}' IS DISTINCT FROM v_id::text\n"
    "           OR v_registry.extra_params #> '{plugin_lifecycle,launch,resource}' IS DISTINCT FROM v_registry.extra_params #> '{plugin,resource}'\n"
    "           OR pg_catalog.jsonb_typeof(v_registry.extra_params #> '{plugin_lifecycle,stopped}') IS DISTINCT FROM 'array'\n"
    "           OR EXISTS(SELECT 1 FROM pg_catalog.jsonb_array_elements(v_registry.extra_params #> '{plugin_lifecycle,stopped}') s(value)\n"
    "                     WHERE s.value->>'boot_id'=v_boot OR s.value->>'container_id'=v_reason)\n"
    "           OR (v_registry.extra_params #>> '{plugin_lifecycle,activation,boot_id}' IS NOT NULL\n"
    "               AND v_registry.extra_params #>> '{plugin_lifecycle,activation,boot_id}' IS DISTINCT FROM v_boot)\n"
    "           OR NOT EXISTS (SELECT 1 FROM yoao_inference_topology_v1.plugin_deploy_nodes n\n"
    "                          WHERE n.node_id = (v_expected->>'owner_node_id')::uuid AND n.status = 'active')\n"
    "           OR (v_expected->>'termination_kind' = 'host_reboot' AND (\n"
    "               v_registry.extra_params #>> '{plugin,owner_node_id}' IS DISTINCT FROM v_expected->>'owner_node_id'\n"
    "               OR v_registry.extra_params #>> '{plugin_lifecycle,launch,host_boot_id}' IS DISTINCT FROM v_expected->>'previous_host_boot_id'))\n"
    "           OR (v_expected->>'termination_kind' = 'legacy_host_reboot_takeover' AND (\n"
    "               (v_registry.extra_params #>> '{plugin,owner_node_id}' IS NOT NULL\n"
    "                AND v_registry.extra_params #>> '{plugin,owner_node_id}' IS DISTINCT FROM v_expected->>'owner_node_id')\n"
    "               OR v_registry.extra_params #>> '{plugin_lifecycle,launch,host_boot_id}' IS NOT NULL)) THEN\n"
    "            v_result := pg_catalog.jsonb_build_object('status','blocked','reason','offline_termination_unproven');\n"
    "        ELSIF v_fence.token_expiry_high_water IS NOT NULL AND v_now <= v_fence.token_expiry_high_water THEN\n"
    "            v_result := pg_catalog.jsonb_build_object(\n"
    "                'status','blocked',\n"
    "                'reason','token_horizon_not_passed',\n"
    "                'token_horizon', yoao_inference_gpu_v1._iso(v_fence.token_expiry_high_water)\n"
    "            );\n"
    "        ELSIF v_args->>'phase'='reserve' THEN\n"
    "            IF v_terminal_intent.backend_registry_id IS NOT NULL\n"
    "               AND v_terminal_intent.request IS DISTINCT FROM v_expected\n"
    "               AND (NOT v_terminal_intent.settled OR v_terminal_intent.revision IS NOT DISTINCT FROM v_registry.extra_params #> '{plugin,revision}') THEN\n"
    "                v_result := pg_catalog.jsonb_build_object('status','blocked','reason','terminal_intent_conflict');\n"
    "            ELSIF v_terminal_intent.backend_registry_id IS NOT NULL AND v_terminal_intent.request = v_expected THEN\n"
    "                IF v_terminal_intent.revision IS DISTINCT FROM v_registry.extra_params #> '{plugin,revision}'\n"
    "                   OR v_terminal_intent.membership_epoch <> v_membership.membership_epoch\n"
    "                   OR v_terminal_intent.generation <> v_fence.generation_high_water\n"
    "                   OR v_terminal_intent.control_epoch <> v_fence.control_epoch_high_water\n"
    "                   OR v_terminal_intent.runtime_epoch <> v_fence.runtime_epoch_high_water\n"
    "                   OR v_terminal_intent.termination_kind IS DISTINCT FROM v_expected->>'termination_kind' THEN\n"
    "                    v_result := pg_catalog.jsonb_build_object('status','blocked','reason','terminal_intent_changed');\n"
    "                END IF;\n"
    "            ELSIF v_fence.generation_high_water = 9223372036854775807\n"
    "               OR (v_args->>'ledger_source_generation' IS NOT NULL\n"
    "                   AND (v_args->>'ledger_source_generation')::bigint > v_fence.generation_high_water) THEN\n"
    "                v_result := pg_catalog.jsonb_build_object('status','blocked','reason','generation_changed');\n"
    "            ELSE\n"
    "                IF v_fence.control_epoch_high_water = 0 THEN\n"
    "                    v_fence.control_epoch_high_water := 1;\n"
    "                    UPDATE public.gpu_backend_fences SET control_epoch_high_water = 1 WHERE backend_registry_id = v_id;\n"
    "                END IF;\n"
    "                IF v_membership.state = 'pending' THEN\n"
    "                    IF v_fence.runtime_epoch_high_water = 9223372036854775807 THEN PERFORM yoao_inference_gpu_v1._fail(); END IF;\n"
    "                    v_fence.runtime_epoch_high_water := v_fence.runtime_epoch_high_water + 1;\n"
    "                    UPDATE public.gpu_backend_fences SET runtime_epoch_high_water = v_fence.runtime_epoch_high_water WHERE backend_registry_id = v_id;\n"
    "                    UPDATE public.gpu_backend_memberships SET state = 'active', updated_at = v_now WHERE backend_registry_id = v_id AND gpu_resource_id = v_resource;\n"
    "                END IF;\n"
    "                v_generation := v_fence.generation_high_water + 1;\n"
    "                INSERT INTO yoao_inference_gpu_v1.installation_terminal_intents AS i\n"
    "                    (backend_registry_id,request,revision,membership_epoch,generation,source_generation,\n"
    "                     control_epoch,runtime_epoch,settled,termination_kind,offline_evidence)\n"
    "                VALUES (\n"
    "                    v_id, v_expected, v_registry.extra_params #> '{plugin,revision}', v_membership.membership_epoch,\n"
    "                    v_generation, v_args->>'ledger_source_generation', v_fence.control_epoch_high_water,\n"
    "                    v_fence.runtime_epoch_high_water, false, v_expected->>'termination_kind',\n"
    "                    pg_catalog.jsonb_build_object(\n"
    "                        'owner_node_id', v_expected->'owner_node_id',\n"
    "                        'previous_host_boot_id', v_expected->'previous_host_boot_id',\n"
    "                        'current_host_boot_id', v_expected->'current_host_boot_id',\n"
    "                        'container_finished_at', v_expected->'container_finished_at',\n"
    "                        'takeover_job_id', v_expected->'takeover_job_id',\n"
    "                        'verified_at', yoao_inference_gpu_v1._iso(v_now)\n"
    "                    )\n"
    "                )\n"
    "                ON CONFLICT (backend_registry_id) DO UPDATE SET\n"
    "                    request = EXCLUDED.request,\n"
    "                    revision = EXCLUDED.revision,\n"
    "                    membership_epoch = EXCLUDED.membership_epoch,\n"
    "                    generation = EXCLUDED.generation,\n"
    "                    source_generation = EXCLUDED.source_generation,\n"
    "                    control_epoch = EXCLUDED.control_epoch,\n"
    "                    runtime_epoch = EXCLUDED.runtime_epoch,\n"
    "                    settled = false,\n"
    "                    authorized_token_expires_at = NULL,\n"
    "                    termination_kind = EXCLUDED.termination_kind,\n"
    "                    offline_evidence = EXCLUDED.offline_evidence\n"
    "                RETURNING * INTO v_terminal_intent;\n"
    "            END IF;\n"
    "            IF v_result IS NULL THEN\n"
    "                UPDATE public.gpu_backend_fences SET generation_high_water = v_terminal_intent.generation,\n"
    "                    updated_at = v_now WHERE backend_registry_id = v_id;\n"
    "                v_result := pg_catalog.jsonb_build_object('status','prepared','preparation',\n"
    "                    pg_catalog.jsonb_build_object(\n"
    "                        'membership_epoch', v_terminal_intent.membership_epoch,\n"
    "                        'revision', v_terminal_intent.revision,\n"
    "                        'generation', v_terminal_intent.generation::text,\n"
    "                        'source_generation', v_terminal_intent.source_generation,\n"
    "                        'control_epoch', v_terminal_intent.control_epoch::text,\n"
    "                        'runtime_epoch', v_terminal_intent.runtime_epoch::text,\n"
    "                        'termination_kind', v_terminal_intent.termination_kind,\n"
    "                        'settled', v_terminal_intent.settled\n"
    "                    ));\n"
    "            END IF;\n"
    "        ELSIF v_terminal_intent.backend_registry_id IS NULL\n"
    "           OR v_terminal_intent.request IS DISTINCT FROM v_expected\n"
    "           OR v_terminal_intent.termination_kind IS DISTINCT FROM v_expected->>'termination_kind'\n"
    "           OR v_terminal_intent.generation::text IS DISTINCT FROM v_args->'preparation'->>'generation'\n"
    "           OR v_terminal_intent.source_generation IS DISTINCT FROM v_args->'preparation'->>'source_generation'\n"
    "           OR v_terminal_intent.source_generation IS DISTINCT FROM v_args->>'ledger_source_generation'\n"
    "           OR v_terminal_intent.settled IS DISTINCT FROM (v_args->'preparation'->>'settled')::boolean\n"
    "           OR v_membership.membership_epoch IS DISTINCT FROM yoao_inference_gpu_v1._int(v_args->'preparation'->'membership_epoch',1,9223372036854775807)\n"
    "           OR v_registry.extra_params #> '{plugin,revision}' IS DISTINCT FROM v_args->'preparation'->'revision'\n"
    "           OR v_fence.generation_high_water::text IS DISTINCT FROM v_args->'preparation'->>'generation'\n"
    "           OR v_fence.control_epoch_high_water::text IS DISTINCT FROM v_args->'preparation'->>'control_epoch'\n"
    "           OR v_fence.runtime_epoch_high_water::text IS DISTINCT FROM v_args->'preparation'->>'runtime_epoch' THEN\n"
    "            v_result := pg_catalog.jsonb_build_object('status','blocked','reason','terminal_proof_changed');\n"
    "        ELSE\n"
    "            IF v_args->>'phase'='commit' THEN\n"
    "                UPDATE yoao_inference_gpu_v1.installation_terminal_intents SET settled=true WHERE backend_registry_id=v_id;\n"
    "            END IF;\n"
    "            v_result := pg_catalog.jsonb_build_object('status','verified');\n"
    "        END IF;\n"
)

_GPU_STEP_PATCHES: list[tuple[str, str]] = [
    (
        "                INSERT INTO yoao_inference_gpu_v1.installation_terminal_intents AS i\n"
        "                    (backend_registry_id,request,revision,membership_epoch,generation,source_generation,control_epoch,runtime_epoch,settled)\n"
        "                VALUES (v_id,v_expected,v_registry.extra_params #> '{plugin,revision}',v_membership.membership_epoch,\n"
        "                    v_generation,v_args->>'ledger_source_generation',v_fence.control_epoch_high_water,v_fence.runtime_epoch_high_water,false)\n"
        "                ON CONFLICT (backend_registry_id) DO UPDATE SET request=EXCLUDED.request,revision=EXCLUDED.revision,\n"
        "                    membership_epoch=EXCLUDED.membership_epoch,generation=EXCLUDED.generation,source_generation=EXCLUDED.source_generation,\n"
        "                    control_epoch=EXCLUDED.control_epoch,runtime_epoch=EXCLUDED.runtime_epoch,settled=false,\n"
        "                    authorized_token_expires_at=NULL\n"
        "                RETURNING * INTO v_terminal_intent;",
        "                INSERT INTO yoao_inference_gpu_v1.installation_terminal_intents AS i\n"
        "                    (backend_registry_id,request,revision,membership_epoch,generation,source_generation,control_epoch,runtime_epoch,settled,termination_kind,offline_evidence)\n"
        "                VALUES (v_id,v_expected,v_registry.extra_params #> '{plugin,revision}',v_membership.membership_epoch,\n"
        "                    v_generation,v_args->>'ledger_source_generation',v_fence.control_epoch_high_water,v_fence.runtime_epoch_high_water,false,'live_drain',NULL)\n"
        "                ON CONFLICT (backend_registry_id) DO UPDATE SET request=EXCLUDED.request,revision=EXCLUDED.revision,\n"
        "                    membership_epoch=EXCLUDED.membership_epoch,generation=EXCLUDED.generation,source_generation=EXCLUDED.source_generation,\n"
        "                    control_epoch=EXCLUDED.control_epoch,runtime_epoch=EXCLUDED.runtime_epoch,settled=false,\n"
        "                    authorized_token_expires_at=NULL,termination_kind='live_drain',offline_evidence=NULL\n"
        "                RETURNING * INTO v_terminal_intent;",
    ),
    (
        "            IF v_args->>'phase'='commit' THEN\n"
        "                UPDATE yoao_inference_gpu_v1.installation_terminal_intents SET settled=true WHERE backend_registry_id=v_id;\n"
        "            END IF;\n"
        "            v_result:=pg_catalog.jsonb_build_object('status','verified');\n"
        "        END IF;\n\n    ELSE\n        PERFORM yoao_inference_gpu_v1._fail();",
        "            IF v_args->>'phase'='commit' THEN\n"
        "                UPDATE yoao_inference_gpu_v1.installation_terminal_intents SET settled=true WHERE backend_registry_id=v_id;\n"
        "            END IF;\n"
        "            v_result:=pg_catalog.jsonb_build_object('status','verified');\n"
        "        END IF;\n\n"
        + _GPU_STEP_OFFLINE_BLOCK
        + "\n    ELSE\n        PERFORM yoao_inference_gpu_v1._fail();",
    ),
]

_GPU_PROOF_VALID_PATCHES: list[tuple[str, str]] = [
    (
        "          AND t.generation::text=p_extra #>> '{plugin_lifecycle,proof,generation}'\n"
        "          AND t.control_epoch::text=p_extra #>> '{plugin_lifecycle,proof,control_epoch}'\n"
        "    );",
        "          AND t.generation::text=p_extra #>> '{plugin_lifecycle,proof,generation}'\n"
        "          AND t.control_epoch::text=p_extra #>> '{plugin_lifecycle,proof,control_epoch}'\n"
        "          AND t.termination_kind = COALESCE(NULLIF(p_extra #>> '{plugin_lifecycle,proof,termination_kind}', ''), 'live_drain')\n"
        "    );",
    ),
]


def upgrade() -> None:
    bind = op.get_bind()
    quote = bind.dialect.identifier_preparer.quote
    topo_owner = _function_owner_info(_PLUGIN_GET_SIG)
    gpu_owner = _function_owner_info(_GPU_STEP_SIG)
    routing_owner = _function_owner_info(_ROUTING_STEP_SIG)

    _execute_as_function_owner(
        topo_owner,
        """
        CREATE TABLE IF NOT EXISTS yoao_inference_topology_v1.plugin_deploy_nodes (
            node_id uuid PRIMARY KEY,
            deployment text NOT NULL UNIQUE,
            token_sha256 text NOT NULL UNIQUE,
            status text NOT NULL DEFAULT 'active'
                CHECK (status IN ('active', 'revoked')),
            hostname text,
            endpoint_host text,
            created_at timestamptz NOT NULL DEFAULT pg_catalog.clock_timestamp(),
            updated_at timestamptz NOT NULL DEFAULT pg_catalog.clock_timestamp(),
            last_seen_at timestamptz,
            revoked_at timestamptz
        )
        """,
        "REVOKE ALL ON TABLE yoao_inference_topology_v1.plugin_deploy_nodes FROM PUBLIC",
        """
        CREATE OR REPLACE FUNCTION yoao_inference_topology_v1.register_plugin_deploy_node(
            p_node_id uuid,
            p_deployment text,
            p_token_sha256 text,
            p_hostname text DEFAULT NULL,
            p_endpoint_host text DEFAULT NULL
        )
        RETURNS jsonb
        LANGUAGE plpgsql
        SECURITY DEFINER
        SET search_path TO 'pg_catalog', 'pg_temp'
        AS $function$
        DECLARE
            v_row yoao_inference_topology_v1.plugin_deploy_nodes%ROWTYPE;
            v_now timestamptz := pg_catalog.clock_timestamp();
        BEGIN
            IF p_node_id IS NULL
               OR coalesce(p_deployment, '') !~ '^[a-z0-9][a-z0-9_-]{0,63}$'
               OR coalesce(p_token_sha256, '') !~ '^[0-9a-f]{64}$' THEN
                RAISE EXCEPTION USING ERRCODE = '22023',
                    MESSAGE = 'invalid plugin deploy node registration';
            END IF;
            INSERT INTO yoao_inference_topology_v1.plugin_deploy_nodes (
                node_id, deployment, token_sha256, status,
                hostname, endpoint_host, created_at, updated_at, revoked_at
            )
            VALUES (
                p_node_id, p_deployment, p_token_sha256, 'active',
                NULLIF(pg_catalog.btrim(coalesce(p_hostname, '')), ''),
                NULLIF(pg_catalog.btrim(coalesce(p_endpoint_host, '')), ''),
                v_now, v_now, NULL
            )
            ON CONFLICT (deployment) DO UPDATE SET
                token_sha256 = EXCLUDED.token_sha256,
                status = 'active',
                hostname = COALESCE(EXCLUDED.hostname, yoao_inference_topology_v1.plugin_deploy_nodes.hostname),
                endpoint_host = COALESCE(EXCLUDED.endpoint_host, yoao_inference_topology_v1.plugin_deploy_nodes.endpoint_host),
                updated_at = v_now,
                revoked_at = NULL
            RETURNING * INTO v_row;
            RETURN pg_catalog.jsonb_build_object(
                'node_id', v_row.node_id,
                'deployment', v_row.deployment,
                'status', v_row.status,
                'hostname', v_row.hostname,
                'endpoint_host', v_row.endpoint_host,
                'created_at', v_row.created_at,
                'updated_at', v_row.updated_at,
                'last_seen_at', v_row.last_seen_at,
                'revoked_at', v_row.revoked_at
            );
        END;
        $function$
        """,
        """
        CREATE OR REPLACE FUNCTION yoao_inference_topology_v1.authenticate_plugin_deploy_node(
            p_token_sha256 text
        )
        RETURNS jsonb
        LANGUAGE plpgsql
        SECURITY DEFINER
        SET search_path TO 'pg_catalog', 'pg_temp'
        AS $function$
        DECLARE
            v_row yoao_inference_topology_v1.plugin_deploy_nodes%ROWTYPE;
        BEGIN
            IF coalesce(p_token_sha256, '') !~ '^[0-9a-f]{64}$' THEN
                RETURN NULL;
            END IF;
            UPDATE yoao_inference_topology_v1.plugin_deploy_nodes
            SET last_seen_at = pg_catalog.clock_timestamp()
            WHERE token_sha256 = p_token_sha256
              AND status = 'active'
            RETURNING * INTO v_row;
            IF NOT FOUND THEN
                RETURN NULL;
            END IF;
            RETURN pg_catalog.jsonb_build_object(
                'node_id', v_row.node_id,
                'deployment', v_row.deployment,
                'status', v_row.status,
                'hostname', v_row.hostname,
                'endpoint_host', v_row.endpoint_host,
                'created_at', v_row.created_at,
                'updated_at', v_row.updated_at,
                'last_seen_at', v_row.last_seen_at,
                'revoked_at', v_row.revoked_at
            );
        END;
        $function$
        """,
        """
        CREATE OR REPLACE FUNCTION yoao_inference_topology_v1.revoke_plugin_deploy_node(
            p_node_id uuid
        )
        RETURNS jsonb
        LANGUAGE plpgsql
        SECURITY DEFINER
        SET search_path TO 'pg_catalog', 'pg_temp'
        AS $function$
        DECLARE
            v_row yoao_inference_topology_v1.plugin_deploy_nodes%ROWTYPE;
            v_now timestamptz := pg_catalog.clock_timestamp();
        BEGIN
            IF p_node_id IS NULL THEN
                RETURN NULL;
            END IF;
            UPDATE yoao_inference_topology_v1.plugin_deploy_nodes
            SET status = 'revoked',
                revoked_at = COALESCE(revoked_at, v_now),
                updated_at = v_now
            WHERE node_id = p_node_id
            RETURNING * INTO v_row;
            IF NOT FOUND THEN
                RETURN NULL;
            END IF;
            RETURN pg_catalog.jsonb_build_object(
                'node_id', v_row.node_id,
                'deployment', v_row.deployment,
                'status', v_row.status,
                'hostname', v_row.hostname,
                'endpoint_host', v_row.endpoint_host,
                'created_at', v_row.created_at,
                'updated_at', v_row.updated_at,
                'last_seen_at', v_row.last_seen_at,
                'revoked_at', v_row.revoked_at
            );
        END;
        $function$
        """,
        """
        CREATE OR REPLACE FUNCTION yoao_inference_topology_v1.get_plugin_deploy_node(
            p_node_id uuid
        )
        RETURNS jsonb
        LANGUAGE sql
        STABLE SECURITY DEFINER
        SET search_path TO 'pg_catalog', 'pg_temp'
        AS $function$
            SELECT pg_catalog.jsonb_build_object(
                'node_id', n.node_id,
                'deployment', n.deployment,
                'status', n.status,
                'hostname', n.hostname,
                'endpoint_host', n.endpoint_host,
                'created_at', n.created_at,
                'updated_at', n.updated_at,
                'last_seen_at', n.last_seen_at,
                'revoked_at', n.revoked_at
            )
            FROM yoao_inference_topology_v1.plugin_deploy_nodes n
            WHERE n.node_id = p_node_id
        $function$
        """,
        """
        CREATE OR REPLACE FUNCTION yoao_inference_topology_v1.get_plugin_deploy_node_by_deployment(
            p_deployment text
        )
        RETURNS jsonb
        LANGUAGE sql
        STABLE SECURITY DEFINER
        SET search_path TO 'pg_catalog', 'pg_temp'
        AS $function$
            SELECT pg_catalog.jsonb_build_object(
                'node_id', n.node_id,
                'deployment', n.deployment,
                'status', n.status,
                'hostname', n.hostname,
                'endpoint_host', n.endpoint_host,
                'created_at', n.created_at,
                'updated_at', n.updated_at,
                'last_seen_at', n.last_seen_at,
                'revoked_at', n.revoked_at
            )
            FROM yoao_inference_topology_v1.plugin_deploy_nodes n
            WHERE n.deployment = p_deployment
        $function$
        """,
        """
        CREATE OR REPLACE FUNCTION yoao_inference_topology_v1.list_plugin_deploy_nodes()
        RETURNS jsonb
        LANGUAGE sql
        STABLE SECURITY DEFINER
        SET search_path TO 'pg_catalog', 'pg_temp'
        AS $function$
            SELECT coalesce(
                pg_catalog.jsonb_agg(
                    pg_catalog.jsonb_build_object(
                        'node_id', n.node_id,
                        'deployment', n.deployment,
                        'status', n.status,
                        'hostname', n.hostname,
                        'endpoint_host', n.endpoint_host,
                        'created_at', n.created_at,
                        'updated_at', n.updated_at,
                        'last_seen_at', n.last_seen_at,
                        'revoked_at', n.revoked_at
                    )
                    ORDER BY n.deployment
                ),
                '[]'::jsonb
            )
            FROM yoao_inference_topology_v1.plugin_deploy_nodes n
        $function$
        """,
    )
    mutating_node_routines = {
        "yoao_inference_topology_v1.register_plugin_deploy_node(uuid,text,text,text,text)",
        "yoao_inference_topology_v1.authenticate_plugin_deploy_node(text)",
        "yoao_inference_topology_v1.revoke_plugin_deploy_node(uuid)",
    }
    for sig in _NEW_NODE_ROUTINES:
        bind.execute(text(f"REVOKE ALL ON FUNCTION {sig} FROM PUBLIC"))
        source_sig = _COMMAND_SIG if sig in mutating_node_routines else _PLUGIN_GET_SIG
        _copy_execute_grants(source_sig, sig)

    _patch_function(_SYNC_MEMBERSHIP_SIG, _SYNC_MEMBERSHIP_PATCHES, downgrade=False)

    _execute_as_function_owner(
        topo_owner,
        """
        CREATE OR REPLACE FUNCTION yoao_inference_topology_v1.plugin_installation(p_id uuid)
        RETURNS jsonb
        LANGUAGE sql
        STABLE SECURITY DEFINER
        SET search_path TO 'pg_catalog', 'pg_temp'
        AS $function$
            SELECT pg_catalog.jsonb_build_object(
                'registry_id', r.id,
                'installation',
                ((r.extra_params->'plugin') - 'auth_token_sha256') || pg_catalog.jsonb_build_object(
                    'desired_state', coalesce(
                        NULLIF(r.extra_params #>> '{plugin,desired_state}', ''),
                        CASE WHEN r.extra_params #>> '{plugin,status}' = 'active'
                             THEN 'running' ELSE 'stopped' END
                    ),
                    'intent_revision', CASE
                        WHEN coalesce(r.extra_params #>> '{plugin,intent_revision}', '') ~ '^[1-9][0-9]*$'
                        THEN (r.extra_params #>> '{plugin,intent_revision}')::integer
                        ELSE 1
                    END,
                    'owner_node_id', (r.extra_params->'plugin')->'owner_node_id'
                )
            )
            FROM public.ml_backend_registry r
            WHERE r.id = p_id AND r.extra_params ? 'plugin'
        $function$
        """,
        """
        CREATE OR REPLACE FUNCTION yoao_inference_topology_v1.plugin_installations()
        RETURNS jsonb
        LANGUAGE sql
        STABLE SECURITY DEFINER
        SET search_path TO 'pg_catalog', 'pg_temp'
        AS $function$
            SELECT coalesce(
                pg_catalog.jsonb_agg(
                    pg_catalog.jsonb_build_object(
                        'registry_id', r.id,
                        'installation',
                        ((r.extra_params->'plugin') - 'auth_token_sha256') || pg_catalog.jsonb_build_object(
                            'desired_state', coalesce(
                                NULLIF(r.extra_params #>> '{plugin,desired_state}', ''),
                                CASE WHEN r.extra_params #>> '{plugin,status}' = 'active'
                                     THEN 'running' ELSE 'stopped' END
                            ),
                            'intent_revision', CASE
                                WHEN coalesce(r.extra_params #>> '{plugin,intent_revision}', '') ~ '^[1-9][0-9]*$'
                                THEN (r.extra_params #>> '{plugin,intent_revision}')::integer
                                ELSE 1
                            END,
                            'owner_node_id', (r.extra_params->'plugin')->'owner_node_id'
                        )
                    )
                    ORDER BY r.id
                ),
                '[]'::jsonb
            )
            FROM public.ml_backend_registry r
            WHERE r.extra_params ? 'plugin'
        $function$
        """,
    )

    _patch_function(_PREPARE_SIG, _PREPARE_PATCHES, downgrade=False)
    _patch_function(_COMMAND_SIG, _COMMAND_PATCHES, downgrade=False)
    _patch_function(_COMMAND_SIG, _COMMAND_QUIESCE_PATCHES, downgrade=False)
    _patch_function(_ROUTING_REPLACE_SIG, _ROUTING_REPLACEMENT_PATCHES, downgrade=False)

    bind.exec_driver_sql(
        """
        DO $backfill$
        DECLARE
            rec public.ml_backend_registry%ROWTYPE;
            v_plugin jsonb;
            v_new_extra jsonb;
            v_desired text;
        BEGIN
            FOR rec IN
                SELECT *
                FROM public.ml_backend_registry
                WHERE extra_params ? 'plugin'
                  AND jsonb_typeof(extra_params->'plugin') = 'object'
                  AND NOT ((extra_params->'plugin') ? 'desired_state')
                FOR UPDATE
            LOOP
                v_plugin := rec.extra_params->'plugin';
                v_desired := CASE WHEN v_plugin->>'status' = 'active' THEN 'running' ELSE 'stopped' END;
                v_new_extra := rec.extra_params || jsonb_build_object(
                    'plugin',
                    v_plugin || jsonb_build_object(
                        'desired_state', v_desired,
                        'intent_revision', 1,
                        'owner_node_id', v_plugin->'owner_node_id'
                    )
                );
                INSERT INTO yoao_inference_routing_v1.plugin_terminal_update_guard
                    (pid, xid, registry_id, old_extra, new_extra, old_auth, new_auth, old_gpu, new_gpu, old_budget, new_budget)
                VALUES (
                    pg_catalog.pg_backend_pid(),
                    pg_catalog.pg_current_xact_id(),
                    rec.id,
                    rec.extra_params,
                    v_new_extra,
                    rec.auth_token,
                    rec.auth_token,
                    rec.gpu_resource_id,
                    rec.gpu_resource_id,
                    rec.vram_budget_mb,
                    rec.vram_budget_mb
                );
                UPDATE public.ml_backend_registry
                SET extra_params = v_new_extra
                WHERE id = rec.id;
                DELETE FROM yoao_inference_routing_v1.plugin_terminal_update_guard
                WHERE pid = pg_catalog.pg_backend_pid()
                  AND xid = pg_catalog.pg_current_xact_id()
                  AND registry_id = rec.id;
            END LOOP;
        END;
        $backfill$;
        """
    )

    _execute_as_function_owner(
        gpu_owner,
        """
        ALTER TABLE yoao_inference_gpu_v1.installation_terminal_intents
            ADD COLUMN IF NOT EXISTS termination_kind text NOT NULL DEFAULT 'live_drain'
                CHECK (termination_kind IN ('live_drain', 'host_reboot', 'legacy_host_reboot_takeover')),
            ADD COLUMN IF NOT EXISTS offline_evidence jsonb
        """,
    )

    bind.execute(
        text(
            f"GRANT USAGE ON SCHEMA yoao_inference_topology_v1 TO {quote(gpu_owner.role)}"
        )
    )
    bind.execute(
        text(
            f"GRANT SELECT ON TABLE yoao_inference_topology_v1.plugin_deploy_nodes "
            f"TO {quote(gpu_owner.role)}"
        )
    )

    _patch_function(_GPU_POLICY_SIG, _GPU_POLICY_PATCHES, downgrade=False)
    _patch_function(_GPU_STEP_SIG, _GPU_STEP_PATCHES, downgrade=False)
    _patch_function(_GPU_PROOF_VALID_SIG, _GPU_PROOF_VALID_PATCHES, downgrade=False)

    bind.execute(
        text(
            f"GRANT USAGE ON SCHEMA yoao_inference_gpu_v1 TO {quote(routing_owner.role)}"
        )
    )
    bind.execute(
        text(
            f"GRANT SELECT ON TABLE yoao_inference_gpu_v1.installation_terminal_intents "
            f"TO {quote(routing_owner.role)}"
        )
    )
    _execute_as_function_owner(
        routing_owner,
        """
        CREATE OR REPLACE FUNCTION yoao_inference_routing_v1.reconcile_offline_host_reboot_scopes(
            p_registry_id uuid,
            p_old_boot_id text,
            p_termination_kind text
        )
        RETURNS jsonb
        LANGUAGE plpgsql
        SECURITY DEFINER
        SET search_path TO 'pg_catalog', 'pg_temp'
        SET "TimeZone" TO 'UTC'
        SET "DateStyle" TO 'ISO, YMD'
        SET extra_float_digits TO '3'
        AS $function$
        DECLARE
            v_registry public.ml_backend_registry%ROWTYPE;
            v_state yoao_inference_routing_v1.registry_state%ROWTYPE;
            v_now timestamptz := pg_catalog.clock_timestamp();
            v_realm text := yoao_inference_routing_v1._routing_realm();
            v_reconciled_attempts integer := 0;
            v_reconciled_scopes integer := 0;
            v_retired_trackers integer := 0;
            v_scope yoao_inference_routing_v1.scopes%ROWTYPE;
            v_challenge text;
            v_transport_sha text;
        BEGIN
            IF p_registry_id IS NULL
               OR coalesce(p_old_boot_id, '') = ''
               OR coalesce(p_termination_kind, '') NOT IN ('host_reboot', 'legacy_host_reboot_takeover') THEN
                RAISE EXCEPTION USING ERRCODE = '22023',
                    MESSAGE = 'invalid offline host reboot scope reconciliation arguments';
            END IF;

            SELECT * INTO v_registry
            FROM public.ml_backend_registry
            WHERE id = p_registry_id
            FOR SHARE;
            IF NOT FOUND THEN
                RAISE EXCEPTION USING ERRCODE = '22023',
                    MESSAGE = 'registry not found for offline scope reconciliation';
            END IF;

            IF v_registry.gpu_resource_id IS NOT NULL THEN
                IF NOT EXISTS (
                    SELECT 1
                    FROM yoao_inference_gpu_v1.installation_terminal_intents t
                    WHERE t.backend_registry_id = p_registry_id
                      AND t.settled IS TRUE
                      AND t.termination_kind = p_termination_kind
                      AND t.request->>'boot_id' = p_old_boot_id
                ) THEN
                    RAISE EXCEPTION USING ERRCODE = '22023',
                        MESSAGE = 'settled GPU offline terminal proof required before routing reconciliation';
                END IF;
            ELSE
                IF v_registry.extra_params #>> '{plugin,status}' NOT IN ('prepared', 'disabled', 'active')
                   OR (v_registry.extra_params #>> '{plugin_lifecycle,activation,boot_id}' IS NOT NULL
                       AND v_registry.extra_params #>> '{plugin_lifecycle,activation,boot_id}' IS DISTINCT FROM p_old_boot_id) THEN
                    RAISE EXCEPTION USING ERRCODE = '22023',
                        MESSAGE = 'offline container state required before routing reconciliation';
                END IF;
            END IF;

            SELECT * INTO v_state
            FROM yoao_inference_routing_v1.registry_state
            WHERE registry_id = p_registry_id
            FOR UPDATE;

            -- 1. Settle attempts belonging to closed uncertain/active scopes, expired reserved scopes,
            --    or old-boot tracker scopes without any business replay.
            UPDATE yoao_inference_routing_v1.attempts AS a
            SET state = 'reconciled',
                status_code = NULL,
                reason = 'host_reboot_offline_terminated',
                updated_at = v_now
            FROM yoao_inference_routing_v1.scopes AS s
            WHERE a.scope_id = s.id
              AND s.registry_id = p_registry_id
              AND a.state IN ('active', 'uncertain')
              AND (
                  (s.closed IS TRUE AND s.state IN ('active', 'uncertain'))
                  OR (s.state = 'reserved' AND (s.admission_expires_at <= v_now OR s.reservation_boot_id = p_old_boot_id))
                  OR (s.operation = 'tracker' AND (s.reservation_boot_id IS NULL OR s.reservation_boot_id = p_old_boot_id))
              );
            GET DIAGNOSTICS v_reconciled_attempts = ROW_COUNT;

            -- 2. Reconcile closed uncertain/active scopes and expired reserved scopes.
            --    Open non-tracker active scopes (closed = false AND state = 'active') remain fail-closed!
            UPDATE yoao_inference_routing_v1.scopes AS s
            SET state = 'reconciled',
                closed = true,
                updated_at = v_now
            WHERE s.registry_id = p_registry_id
              AND s.operation <> 'tracker'
              AND (
                  (s.closed IS TRUE AND s.state IN ('active', 'uncertain'))
                  OR (s.state = 'reserved' AND (s.admission_expires_at <= v_now OR s.reservation_boot_id = p_old_boot_id))
              );
            GET DIAGNOSTICS v_reconciled_scopes = ROW_COUNT;

            -- 3. Retire dead old-boot tracker scopes so physical tracker retirement check passes.
            v_transport_sha := pg_catalog.encode(
                pg_catalog.sha256(
                    pg_catalog.convert_to('offline:' || p_registry_id::text || ':' || p_termination_kind, 'UTF8')
                ),
                'hex'
            );
            FOR v_scope IN
                SELECT *
                FROM yoao_inference_routing_v1.scopes AS s
                WHERE s.registry_id = p_registry_id
                  AND s.operation = 'tracker'
                  AND (s.reservation_boot_id IS NULL OR s.reservation_boot_id = p_old_boot_id)
                  AND (
                      s.state IN ('reserved', 'active', 'uncertain')
                      OR NOT yoao_inference_routing_v1.video_execution_scope_retired(s.id)
                  )
                FOR UPDATE
            LOOP
                UPDATE yoao_inference_routing_v1.scopes
                SET state = 'reconciled',
                    closed = true,
                    updated_at = v_now
                WHERE id = v_scope.id;

                v_challenge := pg_catalog.encode(
                    pg_catalog.sha256(
                        pg_catalog.convert_to('host_reboot:' || v_scope.id::text || ':' || p_old_boot_id, 'UTF8')
                    ),
                    'hex'
                );
                INSERT INTO yoao_inference_routing_v1.scope_retirements (
                    retirement_id, scope_id, registry_id, authority_epoch,
                    backend_incarnation, challenge, fence_until, admission_expires_at,
                    transport_identity_sha256, config_revision, realm, phase, closed,
                    created_at, updated_at
                )
                VALUES (
                    public.gen_random_uuid(),
                    v_scope.id,
                    p_registry_id,
                    v_scope.authority_epoch,
                    COALESCE(v_state.backend_incarnation, v_scope.authority_epoch),
                    v_challenge,
                    GREATEST(COALESCE(v_state.eligibility_revision, 1), 0),
                    COALESCE(v_scope.admission_expires_at, v_now),
                    v_transport_sha,
                    GREATEST(v_scope.config_revision, 1),
                    v_realm,
                    'completed',
                    true,
                    v_now,
                    v_now
                )
                ON CONFLICT (scope_id) DO UPDATE SET
                    phase = 'completed',
                    closed = true,
                    realm = v_realm,
                    updated_at = v_now;
                v_retired_trackers := v_retired_trackers + 1;
            END LOOP;

            RETURN pg_catalog.jsonb_build_object(
                'reconciled_scopes', v_reconciled_scopes,
                'reconciled_attempts', v_reconciled_attempts,
                'retired_tracker_scopes', v_retired_trackers
            );
        END;
        $function$
        """,
    )
    bind.execute(text(f"REVOKE ALL ON FUNCTION {_RECONCILE_OFFLINE_SIG} FROM PUBLIC"))
    _copy_execute_grants(_ROUTING_REPLACE_SIG, _RECONCILE_OFFLINE_SIG)
    grantees = (
        bind.execute(
            text(
                "SELECT DISTINCT r.rolname "
                "FROM pg_proc p, aclexplode(p.proacl) a "
                "JOIN pg_roles r ON r.oid = a.grantee "
                "WHERE p.oid = to_regprocedure(:sig) AND a.privilege_type = 'EXECUTE'"
            ),
            {"sig": _ROUTING_REPLACE_SIG},
        )
        .scalars()
        .all()
    )
    for role_name in grantees:
        bind.execute(
            text(
                f"GRANT USAGE ON SCHEMA yoao_inference_routing_v1 TO {quote(role_name)}"
            )
        )


def downgrade() -> None:
    bind = op.get_bind()
    quote = bind.dialect.identifier_preparer.quote
    topo_owner = _function_owner_info(_PLUGIN_GET_SIG)
    gpu_owner = _function_owner_info(_GPU_STEP_SIG)
    routing_owner = _function_owner_info("yoao_inference_routing_v1._routing_realm()")

    op.execute(f"DROP FUNCTION IF EXISTS {_RECONCILE_OFFLINE_SIG}")
    if routing_owner.role != gpu_owner.role:
        bind.execute(
            text(
                f"REVOKE SELECT ON TABLE yoao_inference_gpu_v1.installation_terminal_intents "
                f"FROM {quote(routing_owner.role)}"
            )
        )
    if gpu_owner.role != topo_owner.role:
        bind.execute(
            text(
                f"REVOKE SELECT ON TABLE yoao_inference_topology_v1.plugin_deploy_nodes "
                f"FROM {quote(gpu_owner.role)}"
            )
        )
    _patch_function(_GPU_PROOF_VALID_SIG, _GPU_PROOF_VALID_PATCHES, downgrade=True)
    _patch_function(_GPU_STEP_SIG, _GPU_STEP_PATCHES, downgrade=True)
    _patch_function(_GPU_POLICY_SIG, _GPU_POLICY_PATCHES, downgrade=True)
    _execute_as_function_owner(
        gpu_owner,
        """
        ALTER TABLE yoao_inference_gpu_v1.installation_terminal_intents
            DROP COLUMN IF EXISTS offline_evidence,
            DROP COLUMN IF EXISTS termination_kind
        """,
    )

    _patch_function(_ROUTING_REPLACE_SIG, _ROUTING_REPLACEMENT_PATCHES, downgrade=True)
    _patch_function(_COMMAND_SIG, _COMMAND_QUIESCE_PATCHES, downgrade=True)
    _patch_function(_COMMAND_SIG, _COMMAND_PATCHES, downgrade=True)
    _patch_function(_PREPARE_SIG, _PREPARE_PATCHES, downgrade=True)
    _execute_as_function_owner(
        topo_owner,
        """
        CREATE OR REPLACE FUNCTION yoao_inference_topology_v1.plugin_installation(p_id uuid)
        RETURNS jsonb
        LANGUAGE sql
        STABLE SECURITY DEFINER
        SET search_path TO 'pg_catalog', 'pg_temp'
        AS $function$
            SELECT jsonb_build_object(
                'registry_id', r.id,
                'installation', (r.extra_params->'plugin') - 'auth_token_sha256'
            )
            FROM public.ml_backend_registry r
            WHERE r.id=p_id AND r.extra_params ? 'plugin'
        $function$
        """,
        """
        CREATE OR REPLACE FUNCTION yoao_inference_topology_v1.plugin_installations()
        RETURNS jsonb
        LANGUAGE sql
        STABLE SECURITY DEFINER
        SET search_path TO 'pg_catalog', 'pg_temp'
        AS $function$
            SELECT coalesce(jsonb_agg(jsonb_build_object(
                'registry_id', r.id,
                'installation', (r.extra_params->'plugin') - 'auth_token_sha256'
            ) ORDER BY r.id),'[]'::jsonb)
            FROM public.ml_backend_registry r WHERE r.extra_params ? 'plugin'
        $function$
        """,
    )
    _patch_function(_SYNC_MEMBERSHIP_SIG, _SYNC_MEMBERSHIP_PATCHES, downgrade=True)
    for sig in _NEW_NODE_ROUTINES:
        op.execute(f"DROP FUNCTION IF EXISTS {sig}")
    op.execute("DROP TABLE IF EXISTS yoao_inference_topology_v1.plugin_deploy_nodes")
