"""Allow uv_venv execution_mode with real process launch receipts in inference topology."""

from __future__ import annotations

from alembic import op
from sqlalchemy import text

revision = "bo0568"
down_revision = "bo0567"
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
        if src in updated:
            updated = updated.replace(src, dst, 1)
    if updated != definition:
        _execute_as_function_owner(signature, updated)


_PREPARE_PATCHES: list[tuple[str, str]] = [
    (
        "IF exec_mode NOT IN ('container','direct')",
        "IF exec_mode NOT IN ('container','direct','uv_venv')",
    ),
    (
        "    IF exec_mode = 'direct' AND (\n"
        "        v->'resource'->>'gpu_resource_id' IS NOT NULL\n"
        "        OR v->'resource'->>'physical_gpu_uuid' IS NOT NULL\n"
        "        OR v->'manifest'->>'artifact' IS NOT NULL\n"
        "    ) THEN\n"
        "        RAISE EXCEPTION USING ERRCODE='22023', MESSAGE='direct plugin cannot bind local GPU or OCI artifact';\n"
        "    END IF;",
        "    IF exec_mode = 'direct' AND (\n"
        "        v->'resource'->>'gpu_resource_id' IS NOT NULL\n"
        "        OR v->'resource'->>'physical_gpu_uuid' IS NOT NULL\n"
        "        OR v->'manifest'->>'artifact' IS NOT NULL\n"
        "    ) THEN\n"
        "        RAISE EXCEPTION USING ERRCODE='22023', MESSAGE='direct plugin cannot bind local GPU or OCI artifact';\n"
        "    END IF;\n"
        "    IF exec_mode = 'uv_venv' AND (\n"
        "        v->'manifest'->>'artifact' IS NOT NULL\n"
        "        OR coalesce(v->'manifest'->>'lockfile_sha256','') !~ '^[0-9a-f]{64}$'\n"
        "    ) THEN\n"
        "        RAISE EXCEPTION USING ERRCODE='22023', MESSAGE='uv_venv plugin requires lockfile_sha256 and forbids OCI artifact';\n"
        "    END IF;",
    ),
]

_COMMAND_PATCHES: list[tuple[str, str]] = [
    (
        "    is_direct boolean;",
        "    is_direct boolean;\n    is_uv_venv boolean;",
    ),
    (
        "    is_direct := coalesce(i->>'execution_mode','container') = 'direct';",
        "    is_direct := coalesce(i->>'execution_mode','container') = 'direct';\n"
        "    is_uv_venv := coalesce(i->>'execution_mode','container') = 'uv_venv';",
    ),
    (
        "        IF status NOT IN ('prepared','disabled')\n"
        "           OR jsonb_typeof(evidence) IS DISTINCT FROM 'object'\n"
        "           OR evidence - ARRAY['installation_id','registry_id','artifact','image_id','container_id','resource'] <> '{}'::jsonb\n"
        "           OR evidence->>'installation_id' IS DISTINCT FROM p_id::text\n"
        "           OR evidence->>'registry_id' IS DISTINCT FROM p_id::text\n"
        "           OR evidence->>'artifact' IS DISTINCT FROM i->'manifest'->>'artifact'\n"
        "           OR evidence->'resource' IS DISTINCT FROM i->'resource'\n"
        "           OR coalesce(evidence->>'container_id','') !~ '^[0-9a-f]{64}$'\n"
        "           OR coalesce(evidence->>'image_id','') !~ '^sha256:[0-9a-f]{64}$' THEN\n"
        "            RAISE EXCEPTION USING ERRCODE='22023', MESSAGE='invalid plugin launch receipt or state';\n"
        "        END IF;\n"
        "        FOR stopped IN SELECT value FROM jsonb_array_elements(coalesce(lifecycle->'stopped','[]'::jsonb)) LOOP\n"
        "            IF stopped->>'container_id'=evidence->>'container_id' THEN\n"
        "                RAISE EXCEPTION USING ERRCODE='22023', MESSAGE='stopped launch cannot be reactivated';\n"
        "            END IF;\n"
        "        END LOOP;",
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
        "            END IF;\n"
        "            FOR stopped IN SELECT value FROM jsonb_array_elements(coalesce(lifecycle->'stopped','[]'::jsonb)) LOOP\n"
        "                IF stopped->>'container_id'=evidence->>'container_id' THEN\n"
        "                    RAISE EXCEPTION USING ERRCODE='22023', MESSAGE='stopped launch cannot be reactivated';\n"
        "                END IF;\n"
        "            END LOOP;\n"
        "        END IF;",
    ),
    (
        "        v_next_phase_ctx := jsonb_build_object(\n"
        "            'container_id', evidence->>'container_id',\n"
        "            'base_revision', p_revision\n"
        "        );",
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
    ),
    (
        "               OR (is_local_gpu\n"
        "                   AND jsonb_typeof(lifecycle->'qualification') IS DISTINCT FROM 'object')",
        "               OR (is_local_gpu AND NOT is_uv_venv\n"
        "                   AND jsonb_typeof(lifecycle->'qualification') IS DISTINCT FROM 'object')",
    ),
    (
        "            FOR stopped IN SELECT value FROM jsonb_array_elements(coalesce(lifecycle->'stopped','[]'::jsonb)) LOOP\n"
        "                IF stopped->>'container_id'=evidence->>'container_id'\n"
        "                   OR stopped->>'boot_id'=evidence->>'boot_id' THEN\n"
        "                    RAISE EXCEPTION USING ERRCODE='22023', MESSAGE='stopped launch cannot be reactivated';\n"
        "                END IF;\n"
        "            END LOOP;",
        "            FOR stopped IN SELECT value FROM jsonb_array_elements(coalesce(lifecycle->'stopped','[]'::jsonb)) LOOP\n"
        "                IF (NOT is_uv_venv AND stopped->>'container_id'=evidence->>'container_id')\n"
        "                   OR (is_uv_venv AND stopped->>'process_id'=('proc:' || (evidence->>'pid') || ':' || (evidence->>'start_ticks')))\n"
        "                   OR stopped->>'boot_id'=evidence->>'boot_id' THEN\n"
        "                    RAISE EXCEPTION USING ERRCODE='22023', MESSAGE='stopped launch cannot be reactivated';\n"
        "                END IF;\n"
        "            END LOOP;",
    ),
    (
        "            lifecycle := lifecycle || jsonb_build_object('proof',evidence || jsonb_build_object('revision',p_revision+1),\n"
        "                'stopped',coalesce(lifecycle->'stopped','[]'::jsonb) || jsonb_build_array(\n"
        "                    jsonb_build_object('container_id',evidence->'container_id','boot_id',evidence->'boot_id')));",
        "            lifecycle := lifecycle || jsonb_build_object('proof',evidence || jsonb_build_object('revision',p_revision+1),\n"
        "                'stopped',coalesce(lifecycle->'stopped','[]'::jsonb) || jsonb_build_array(\n"
        "                    CASE WHEN is_uv_venv THEN\n"
        "                        jsonb_build_object('process_id','proc:' || (evidence->>'pid') || ':' || (evidence->>'start_ticks'),'boot_id',evidence->'boot_id')\n"
        "                    ELSE\n"
        "                        jsonb_build_object('container_id',evidence->'container_id','boot_id',evidence->'boot_id')\n"
        "                    END));",
    ),
]

_ASSET_APPROVAL_PATCHES: list[tuple[str, str]] = [
    (
        "is_direct := coalesce(r.extra_params #>> '{plugin,execution_mode}','container') = 'direct';",
        "is_direct := coalesce(r.extra_params #>> '{plugin,execution_mode}','container') IN ('direct','uv_venv');",
    ),
]

_ROUTING_REPLACEMENT_PATCHES: list[tuple[str, str]] = [
    (
        "OR (p_container_id <> 'direct' AND p_container_id !~ '^[0-9a-f]{64}$')",
        "OR (p_container_id <> 'direct' AND p_container_id !~ '^proc:[1-9][0-9]*:[A-Za-z0-9._:-]+$' AND p_container_id !~ '^[0-9a-f]{64}$')",
    ),
]


def upgrade() -> None:
    _patch_function(
        "yoao_inference_topology_v1.prepare_plugin_installation(text)",
        _PREPARE_PATCHES,
        downgrade=False,
    )
    _patch_function(
        "yoao_inference_topology_v1.command_plugin_installation(uuid,integer,text,text)",
        _COMMAND_PATCHES,
        downgrade=False,
    )
    _patch_function(
        "yoao_inference_topology_v1.set_plugin_asset_approval(uuid,integer,text)",
        _ASSET_APPROVAL_PATCHES,
        downgrade=False,
    )
    _patch_function(
        "yoao_inference_topology_v1.authorize_plugin_routing_replacement(uuid,integer,uuid,text,text,text)",
        _ROUTING_REPLACEMENT_PATCHES,
        downgrade=False,
    )


def downgrade() -> None:
    _patch_function(
        "yoao_inference_topology_v1.authorize_plugin_routing_replacement(uuid,integer,uuid,text,text,text)",
        _ROUTING_REPLACEMENT_PATCHES,
        downgrade=True,
    )
    _patch_function(
        "yoao_inference_topology_v1.set_plugin_asset_approval(uuid,integer,text)",
        _ASSET_APPROVAL_PATCHES,
        downgrade=True,
    )
    _patch_function(
        "yoao_inference_topology_v1.command_plugin_installation(uuid,integer,text,text)",
        _COMMAND_PATCHES,
        downgrade=True,
    )
    _patch_function(
        "yoao_inference_topology_v1.prepare_plugin_installation(text)",
        _PREPARE_PATCHES,
        downgrade=True,
    )
