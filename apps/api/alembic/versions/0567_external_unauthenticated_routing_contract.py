"""Allow unauthenticated external registries in enforce mode and quiescence checks."""

from __future__ import annotations

from alembic import op
from sqlalchemy import text

revision = "bo0567"
down_revision = "bo0566"
branch_labels = depends_on = None

_BEGIN_OLD = """                IF v_scope.mode = 'enforce' AND v_state.continuity <> 'ready' THEN
                    RETURN yoao_inference_routing_v1._routing_rejected('continuity_unverified');
                END IF;"""

_BEGIN_NEW = """                IF v_scope.mode = 'enforce' AND v_state.continuity <> 'ready'
                   AND NOT EXISTS (
                       SELECT 1 FROM public.ml_backend_registry AS ext_reg
                       WHERE ext_reg.id = v_scope.registry_id
                         AND ext_reg.auth_method = 'none'
                         AND ext_reg.gpu_resource_id IS NULL
                         AND NOT (COALESCE(ext_reg.extra_params, '{}'::jsonb) ? 'plugin')
                   ) THEN
                    RETURN yoao_inference_routing_v1._routing_rejected('continuity_unverified');
                END IF;"""

_QUIESCENCE_OLD = """        IF v_state.continuity IS DISTINCT FROM 'ready' THEN
            RETURN yoao_inference_routing_v1._routing_rejected('continuity_unverified');
        END IF;"""

_QUIESCENCE_NEW = """        IF v_state.continuity IS DISTINCT FROM 'ready'
           AND NOT EXISTS (
               SELECT 1 FROM public.ml_backend_registry AS ext_reg
               WHERE ext_reg.id = v_registry_id
                 AND ext_reg.auth_method = 'none'
                 AND ext_reg.gpu_resource_id IS NULL
                 AND NOT (COALESCE(ext_reg.extra_params, '{}'::jsonb) ? 'plugin')
           ) THEN
            RETURN yoao_inference_routing_v1._routing_rejected('continuity_unverified');
        END IF;"""


def _patch_routing_step(
    *, old_begin: str, new_begin: str, old_quiescence: str, new_quiescence: str
) -> None:
    bind = op.get_bind()
    definition = bind.execute(
        text(
            "SELECT pg_catalog.pg_get_functiondef("
            "'yoao_inference_routing_v1._routing_step_0279(text,text)'::pg_catalog.regprocedure"
            ")"
        )
    ).scalar_one()
    if old_begin not in definition:
        raise RuntimeError(
            "Expected begin continuity guard not found in yoao_inference_routing_v1._routing_step_0279"
        )
    if old_quiescence not in definition:
        raise RuntimeError(
            "Expected quiescence continuity guard not found in yoao_inference_routing_v1._routing_step_0279"
        )
    updated = definition.replace(old_begin, new_begin, 1).replace(
        old_quiescence, new_quiescence, 1
    )
    bind.execute(text(updated))


def upgrade() -> None:
    _patch_routing_step(
        old_begin=_BEGIN_OLD,
        new_begin=_BEGIN_NEW,
        old_quiescence=_QUIESCENCE_OLD,
        new_quiescence=_QUIESCENCE_NEW,
    )


def downgrade() -> None:
    _patch_routing_step(
        old_begin=_BEGIN_NEW,
        new_begin=_BEGIN_OLD,
        old_quiescence=_QUIESCENCE_NEW,
        new_quiescence=_QUIESCENCE_OLD,
    )
