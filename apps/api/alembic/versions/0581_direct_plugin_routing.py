"""Route verified direct installations without granting control of the service."""

from alembic import op
from sqlalchemy import text

revision = "bo0581"
down_revision = "bo0580"
branch_labels = depends_on = None

_ROUTING = "yoao_inference_routing_v1"
_TOPOLOGY = "yoao_inference_topology_v1"
_UNREGISTERED = "NOT (COALESCE(ext_reg.extra_params, '{}'::jsonb) ?| ARRAY['plugin', 'plugin_lifecycle'])"
_DIRECT = """(
                     ext_reg.extra_params #>> '{plugin,execution_mode}' = 'direct'
                 AND ext_reg.extra_params #>> '{plugin,installation_id}' = ext_reg.id::text
                 AND ext_reg.extra_params #>> '{plugin,manifest,execution_mode}' = 'direct'
                 AND ext_reg.extra_params #>> '{plugin,manifest,protocol_version}' = 'yoao-inference/v2'
                 AND ext_reg.extra_params #>> '{plugin,manifest,plugin_id}' <> ''
                 AND ext_reg.extra_params #>> '{plugin,manifest,version}' <> ''
                 AND ext_reg.extra_params #>> '{plugin,resource,gpu_resource_id}' IS NULL
                 AND ext_reg.extra_params #>> '{plugin,resource,physical_gpu_uuid}' IS NULL
                 AND ext_reg.extra_params #> '{plugin_lifecycle,launch}' IS NULL
                 AND ext_reg.extra_params #>> '{plugin_lifecycle,activation,endpoint}' = ext_reg.url
                 AND ext_reg.extra_params #>> '{plugin_lifecycle,activation,boot_id}' <> ''
                 AND ext_reg.extra_params #> '{plugin_lifecycle,activation,control_epoch}' = 'null'::jsonb
                )"""

_START = """    IF v_registry.extra_params #>> '{plugin,execution_mode}' = 'direct' AND (
           v_registry.extra_params #>> '{plugin,status}' IS DISTINCT FROM 'active'
        OR v_registry.state IS DISTINCT FROM 'connected'
        OR v_registry.last_checked_at IS NULL
        OR v_registry.last_checked_at < pg_catalog.clock_timestamp() - pg_catalog.make_interval(secs=>v_age::integer)
        OR binding->>'boot_id' IS NULL
        OR v_scope.reservation_boot_id IS DISTINCT FROM binding->>'boot_id'
        OR v_registry.health_meta #>> '{residency,boot_id}' IS DISTINCT FROM binding->>'boot_id'
        OR v_registry.extra_params #>> '{plugin_lifecycle,activation,boot_id}' IS DISTINCT FROM binding->>'boot_id'
    ) THEN
        RETURN yoao_inference_routing_v1._routing_rejected('transport_changed');
    END IF;
"""

_CANCEL = """        IF is_direct AND yoao_inference_routing_v1._routing_has_control(p_id) THEN
            DECLARE cancelled_id uuid;
            BEGIN
                DELETE FROM yoao_inference_routing_v1.controls c
                USING yoao_inference_routing_v1.registry_state s
                WHERE c.registry_id=p_id AND s.registry_id=p_id
                  AND c.kind='epoch' AND c.phase='prepared'
                  AND c.recovered_kind IS NULL AND c.retired_epoch IS NULL
                  AND c.backend_incarnation IS NULL AND s.backend_incarnation IS NULL
                  AND s.continuity='unverified' AND c.config_revision=s.config_revision
                  AND c.realm=s.realm AND s.realm=yoao_inference_routing_v1._routing_realm()
                  AND NOT EXISTS (SELECT 1 FROM yoao_inference_routing_v1.scopes q WHERE q.registry_id=p_id)
                  AND NOT EXISTS (SELECT 1 FROM yoao_inference_routing_v1.control_attempts a WHERE a.control_id=c.id)
                  AND NOT EXISTS (SELECT 1 FROM yoao_inference_routing_v1.plugin_replacement_bindings b WHERE b.registry_id=p_id)
                RETURNING c.id INTO cancelled_id;
                IF NOT FOUND THEN
                    RAISE EXCEPTION USING ERRCODE='22023', MESSAGE='routing activity blocks cancellation';
                END IF;
                lifecycle := lifecycle || jsonb_build_object('cancelled_control_id',cancelled_id);
            END;
        END IF;
"""


def _patch(signature: str, *changes: tuple[str, str]) -> None:
    bind = op.get_bind()
    ddl, schema, owner, can_create = bind.execute(
        text(
            "SELECT pg_get_functiondef(oid), pronamespace::regnamespace::text, "
            "quote_ident(pg_get_userbyid(proowner)), "
            "has_schema_privilege(proowner,pronamespace,'CREATE') "
            "FROM pg_proc WHERE oid=CAST(:signature AS regprocedure)"
        ),
        {"signature": signature},
    ).one()
    for old, new in changes:
        if ddl.count(old) != 1:
            raise RuntimeError(f"Unexpected {signature} definition at {old[:80]}")
        ddl = ddl.replace(old, new, 1)
    if not can_create:
        bind.exec_driver_sql(f"GRANT CREATE ON SCHEMA {schema} TO {owner}")
    bind.exec_driver_sql(f"SET LOCAL ROLE {owner}")
    bind.exec_driver_sql(ddl)
    bind.exec_driver_sql("RESET ROLE")
    if not can_create:
        bind.exec_driver_sql(f"REVOKE CREATE ON SCHEMA {schema} FROM {owner}")


def _external_guard(indent: int, statuses: str) -> tuple[str, str]:
    prefix = "ext_reg.gpu_resource_id IS NULL\n" + " " * indent + "AND "
    active = "ext_reg.extra_params #>> '{plugin,status}' " + statuses
    return (
        prefix + _UNREGISTERED,
        prefix + f"({_UNREGISTERED} OR ({_DIRECT} AND {active}))",
    )


def upgrade() -> None:
    auth = "IF v_registry.auth_method IS DISTINCT FROM 'token'"
    _patch(
        f"{_ROUTING}._routing_step_0279(text,text)",
        _external_guard(25, "= 'active'"),
        _external_guard(17, "IN ('active','disabled')"),
        (
            auth,
            "IF v_registry.extra_params #>> '{plugin,execution_mode}' = 'direct'\n           OR v_registry.auth_method IS DISTINCT FROM 'token'",
        ),
    )
    start = "    IF (binding->>'revalidate')::boolean IS DISTINCT FROM"
    _patch(f"{_ROUTING}.model_dispatch_step(text)", (start, _START + start))
    cancelled = "        lifecycle := lifecycle || jsonb_build_object('cancelled_prepared',true);"
    _patch(
        f"{_TOPOLOGY}.command_plugin_installation(uuid,integer,text,text)",
        (cancelled, _CANCEL + cancelled),
    )
    lookup = "WHERE registry.url = p_url"
    _patch(
        f"{_TOPOLOGY}.registry_url_owner(text)",
        (
            lookup,
            lookup
            + " AND COALESCE(registry.extra_params #>> '{plugin,status}', '') <> 'retired'",
        ),
    )


def downgrade() -> None:
    raise NotImplementedError("Direct plugin registration is forward-only")
