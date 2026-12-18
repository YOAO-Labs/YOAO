"""Align enforce routing and quiescence checks for anonymous and Bearer external services."""

from __future__ import annotations

from alembic import op
from sqlalchemy import text

revision = "bo0569"
down_revision = "bo0568"
branch_labels = depends_on = None

_SIGNATURE = "yoao_inference_routing_v1._routing_step_0279(text,text)"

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


def _patch_routing_step(
    *, old_begin: str, new_begin: str, old_quiescence: str, new_quiescence: str
) -> None:
    bind = op.get_bind()
    definition = bind.execute(
        text(
            "SELECT pg_catalog.pg_get_functiondef(p.oid) "
            "FROM pg_catalog.pg_proc p WHERE p.oid = CAST(:signature AS regprocedure)"
        ),
        {"signature": _SIGNATURE},
    ).scalar_one()
    if old_begin not in definition:
        raise RuntimeError(
            "Expected begin continuity guard not found in yoao_inference_routing_v1._routing_step_0279"
        )
    if old_quiescence not in definition:
        raise RuntimeError(
            "Expected quiescence guard not found in yoao_inference_routing_v1._routing_step_0279"
        )
    updated = definition.replace(old_begin, new_begin, 1).replace(
        old_quiescence, new_quiescence, 1
    )
    _execute_as_function_owner(_SIGNATURE, updated)


def upgrade() -> None:
    _patch_routing_step(
        old_begin=_BEGIN_0567,
        new_begin=_BEGIN_0569,
        old_quiescence=_QUIESCENCE_0567,
        new_quiescence=_QUIESCENCE_0569,
    )


def downgrade() -> None:
    _patch_routing_step(
        old_begin=_BEGIN_0569,
        new_begin=_BEGIN_0567,
        old_quiescence=_QUIESCENCE_0569,
        new_quiescence=_QUIESCENCE_0567,
    )
