"""W2 protocol unification, plugin allowlist wipe, and active scheduling configuration."""

from pathlib import Path

from alembic import op
from sqlalchemy import text

revision = "bo0577"
down_revision = "bo0576"
branch_labels = depends_on = None

_SQL_PATH = (
    Path(__file__).resolve().parent.parent
    / "sql"
    / "0577_w2_protocol_master_key_policy_and_scheduling.sql"
)
_COMMAND = (
    "yoao_inference_topology_v1.command_plugin_installation(uuid,integer,text,text)"
)
_SYNC = "public.sync_gpu_backend_membership()"

_CONFIGURE = """    IF p_action='configure_scheduling' THEN
        DECLARE
            budget integer;
            priority integer;
            concurrency integer;
            params jsonb;
            probe jsonb := r.health_meta->'gpu_arbiter_probe';
            residency jsonb := r.health_meta->'residency';
            subject jsonb;
            horizon timestamptz;
        BEGIN
            IF status IS DISTINCT FROM 'active' OR coalesce(v_phase,'active') <> 'active'
               OR i->>'installation_id' IS DISTINCT FROM p_id::text THEN
                RAISE EXCEPTION USING ERRCODE='22023', MESSAGE='plugin_not_active';
            END IF;
            IF NOT yoao_inference_gpu_v1._exact_keys(evidence,
                    ARRAY['name','gpu_resource_id','vram_budget_mb','eviction_priority','max_concurrency'])
               OR jsonb_typeof(evidence->'name') IS DISTINCT FROM 'string'
               OR length(btrim(evidence->>'name')) NOT BETWEEN 1 AND 255
               OR evidence->>'gpu_resource_id' IS DISTINCT FROM r.gpu_resource_id
               OR i#>>'{resource,gpu_resource_id}' IS DISTINCT FROM r.gpu_resource_id THEN
                RAISE EXCEPTION USING ERRCODE='22023', MESSAGE='invalid_plugin_configuration';
            END IF;
            priority := yoao_inference_gpu_v1._int(evidence->'eviction_priority',-2147483648,2147483647);
            IF evidence->'max_concurrency' <> 'null'::jsonb THEN
                concurrency := yoao_inference_gpu_v1._int(evidence->'max_concurrency',1,32);
            END IF;
            IF r.gpu_resource_id IS NOT NULL THEN
                budget := yoao_inference_gpu_v1._int(evidence->'vram_budget_mb',1,2147483647);
            ELSIF evidence->'vram_budget_mb' <> 'null'::jsonb OR priority <> r.eviction_priority THEN
                RAISE EXCEPTION USING ERRCODE='22023', MESSAGE='invalid_plugin_configuration';
            END IF;
            params := r.extra_params;
            IF concurrency IS NOT NULL THEN
                params := jsonb_set(params,'{max_concurrency}',to_jsonb(concurrency));
            END IF;
            IF ROW(params,budget,priority) IS NOT DISTINCT FROM
               ROW(r.extra_params,r.vram_budget_mb,r.eviction_priority) THEN
                IF r.name = btrim(evidence->>'name') THEN
                    RETURN jsonb_build_object('registry_id',p_id,'installation',i - 'auth_token_sha256');
                END IF;
            ELSE
                PERFORM 1 FROM public.ml_backend_pool_members WHERE registry_id=p_id FOR UPDATE NOWAIT;
                IF EXISTS (SELECT 1 FROM public.ml_backend_pool_members
                           WHERE registry_id=p_id AND traffic_state='active') THEN
                    RAISE EXCEPTION USING ERRCODE='22023', MESSAGE='plugin_pause_required';
                END IF;
                PERFORM 1 FROM yoao_inference_routing_v1.registry_state
                    WHERE registry_id=p_id FOR UPDATE NOWAIT;
                IF NOT FOUND OR NOT yoao_inference_routing_v1._tracker_scopes_physically_retired(p_id)
                   OR yoao_inference_routing_v1._routing_has_unresolved(p_id)
                   OR yoao_inference_routing_v1._routing_has_control(p_id)
                   OR EXISTS (SELECT 1 FROM yoao_inference_routing_v1.control_attempts a
                       JOIN yoao_inference_routing_v1.controls c ON c.id=a.control_id
                       WHERE c.registry_id=p_id AND a.state IN ('active','uncertain')) THEN
                    RAISE EXCEPTION USING ERRCODE='22023', MESSAGE='plugin_work_pending';
                END IF;
                IF r.gpu_resource_id IS NOT NULL THEN
                    IF NOT yoao_inference_gpu_v1._lock_resource(r.gpu_resource_id,false)
                       OR NOT pg_try_advisory_xact_lock(hashtextextended('aap:gpu-membership-promotion',0)) THEN
                        RAISE EXCEPTION USING ERRCODE='22023', MESSAGE='plugin_work_pending';
                    END IF;
                    subject := yoao_inference_gpu_v1.gpu_authority_step('cold_runtime_subject',
                        jsonb_build_object('backend_registry_id',p_id,'gpu_resource_id',r.gpu_resource_id,
                                           'expected_challenge',NULL)::text)->'result';
                    SELECT token_expiry_high_water INTO horizon FROM public.gpu_backend_fences
                        WHERE backend_registry_id=p_id;
                    IF NOT coalesce(subject->>'status'='ready'
                       AND yoao_inference_gpu_v1._residency_shape(residency)
                       AND residency->'gpu_loaded'='false'::jsonb
                       AND residency#>>'{identity,backend_registry_id}'=p_id::text
                       AND residency#>>'{identity,gpu_resource_id}'=r.gpu_resource_id
                       AND residency->>'boot_id'=active->>'boot_id'
                       AND probe->>'backend_registry_id'=p_id::text
                       AND probe->>'gpu_resource_id'=r.gpu_resource_id
                       AND probe->>'membership_state'='active'
                       AND probe->>'membership_epoch'=subject#>>'{subject,membership_epoch}'
                       AND probe->>'protocol_version'='1' AND probe->>'challenge' ~ '^[a-f0-9]{64}$'
                       AND (probe->>'probe_started_at')::timestamptz > horizon
                       AND (probe->>'probe_started_at')::timestamptz < r.last_checked_at
                       AND r.last_checked_at > clock_timestamp()-interval '3 minutes'
                       AND NOT EXISTS (SELECT 1 FROM public.gpu_backend_cancel_intents
                                       WHERE backend_registry_id=p_id),false) THEN
                        RAISE EXCEPTION USING ERRCODE='22023', MESSAGE='plugin_gpu_not_idle';
                    END IF;
                END IF;
            END IF;
            i := i || jsonb_build_object('revision',p_revision+1);
            UPDATE public.ml_backend_registry SET name=btrim(evidence->>'name'),
                extra_params=jsonb_set(params,'{plugin}',i), vram_budget_mb=budget,
                eviction_priority=priority,updated_at=clock_timestamp() WHERE id=p_id;
            RETURN jsonb_build_object('registry_id',p_id,'installation',i - 'auth_token_sha256');
        EXCEPTION WHEN lock_not_available OR serialization_failure THEN
            RAISE EXCEPTION USING ERRCODE='22023', MESSAGE='plugin_work_pending';
        END;
    END IF;
"""

_RESCHEDULE = """        IF runtime_epoch > 0 AND OLD.gpu_resource_id IS NOT NULL
           AND NEW.gpu_resource_id = OLD.gpu_resource_id
           AND OLD.extra_params #>> '{plugin,status}' = 'active'
           AND NEW.extra_params - 'max_concurrency' = jsonb_set(OLD.extra_params - 'max_concurrency',
               '{plugin,revision}',to_jsonb((OLD.extra_params #>> '{plugin,revision}')::integer+1))
           AND ROW(OLD.url,OLD.auth_method,OLD.auth_token) IS NOT DISTINCT FROM
               ROW(NEW.url,NEW.auth_method,NEW.auth_token)
           AND current_user = (SELECT pg_get_userbyid(proowner) FROM pg_proc
               WHERE oid='yoao_inference_topology_v1.command_plugin_installation(uuid,integer,text,text)'::regprocedure)
        THEN
            UPDATE public.gpu_backend_fences SET runtime_epoch_high_water=runtime_epoch+1,
                updated_at=clock_timestamp() WHERE backend_registry_id=OLD.id;
            UPDATE public.gpu_backend_memberships SET vram_budget_mb=NEW.vram_budget_mb,
                eviction_priority=NEW.eviction_priority, max_concurrency=new_max_concurrency,
                updated_at=clock_timestamp() WHERE backend_registry_id=OLD.id
                AND gpu_resource_id=OLD.gpu_resource_id AND state='active';
            IF NOT FOUND THEN
                RAISE EXCEPTION USING ERRCODE='22023', MESSAGE='plugin_gpu_not_idle';
            END IF;
            UPDATE public.ml_backend_registry SET state='disconnected',health_meta=NULL,
                last_checked_at=NULL,error_message=NULL WHERE id=NEW.id;
            RETURN NEW;
        END IF;
"""


def _patch(signature: str, anchor: str, addition: str, *, remove: bool) -> None:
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
    old, new = anchor, addition + anchor
    if remove:
        old, new = new, old
    if ddl.count(old) != 1:
        raise RuntimeError(f"Unexpected function definition: {signature}")
    if not can_create:
        bind.exec_driver_sql(f"GRANT CREATE ON SCHEMA {schema} TO {owner}")
    bind.exec_driver_sql(f"SET LOCAL ROLE {owner}")
    bind.exec_driver_sql(ddl.replace(old, new, 1))
    bind.exec_driver_sql("RESET ROLE")
    if not can_create:
        bind.exec_driver_sql(f"REVOKE CREATE ON SCHEMA {schema} FROM {owner}")


def _exec_statement_as_owner(signature: str, statement: str) -> None:
    bind = op.get_bind()
    schema, owner, can_create = bind.execute(
        text(
            "SELECT pronamespace::regnamespace::text, "
            "quote_ident(pg_get_userbyid(proowner)), "
            "has_schema_privilege(proowner,pronamespace,'CREATE') "
            "FROM pg_proc WHERE oid=CAST(:signature AS regprocedure)"
        ),
        {"signature": signature},
    ).one()
    if not can_create:
        bind.exec_driver_sql(f"GRANT CREATE ON SCHEMA {schema} TO {owner}")
    bind.exec_driver_sql(f"SET LOCAL ROLE {owner}")
    bind.exec_driver_sql(statement)
    bind.exec_driver_sql("RESET ROLE")
    if not can_create:
        bind.exec_driver_sql(f"REVOKE CREATE ON SCHEMA {schema} FROM {owner}")


def upgrade() -> None:
    statements = [
        chunk.strip()
        for chunk in _SQL_PATH.read_text(encoding="utf-8").split(
            "-- aap-statement-break"
        )
        if chunk.strip()
    ]
    op.execute(text(statements[0]))
    _exec_statement_as_owner("yoao_settings_v1.runtime_knob(text)", statements[1])
    _exec_statement_as_owner("yoao_settings_v1._setting_type(text)", statements[2])
    _exec_statement_as_owner(
        "yoao_inference_topology_v1.prepare_plugin_installation(text)", statements[3]
    )
    for stmt in statements[4:9]:
        _exec_statement_as_owner(
            "yoao_learning_v1.enqueue_trainer_trial_job(jsonb)", stmt
        )
    _exec_statement_as_owner("yoao_settings_v1.runtime_knob(text)", statements[9])
    _exec_statement_as_owner("yoao_settings_v1.runtime_knob(text)", statements[10])
    _exec_statement_as_owner(
        "yoao_inference_topology_v1.prepare_plugin_installation(text)", statements[11]
    )
    _exec_statement_as_owner(
        "yoao_notifications_v1._channel_public_projection(yoao_notifications_v1.notification_channels)",
        statements[12],
    )
    for stmt in statements[13:]:
        op.execute(text(stmt))
    bind = op.get_bind()
    grantees = (
        bind.execute(
            text(
                "SELECT DISTINCT pg_catalog.pg_get_userbyid(acl.grantee) "
                "FROM pg_catalog.pg_proc p, pg_catalog.aclexplode(p.proacl) AS acl "
                "WHERE p.oid = pg_catalog.to_regprocedure('yoao_settings_v1.runtime_knob(text)') "
                "AND acl.privilege_type = 'EXECUTE' AND acl.grantee <> 0 "
                "AND acl.grantee <> p.proowner"
            )
        )
        .scalars()
        .all()
    )
    for grantee in grantees:
        quoted = '"' + str(grantee).replace('"', '""') + '"'
        for sig in (
            "yoao_settings_v1.get_master_key_fingerprint()",
            "yoao_settings_v1.set_master_key_fingerprint_if_absent(text)",
            "yoao_inference_topology_v1.has_encrypted_plugin_credentials()",
            "yoao_notifications_v1.has_encrypted_notification_credentials()",
        ):
            bind.exec_driver_sql(f"GRANT EXECUTE ON FUNCTION {sig} TO {quoted}")
    _patch(_COMMAND, "    IF p_action='record_launch' THEN\n", _CONFIGURE, remove=False)
    _patch(
        _SYNC,
        "        IF runtime_epoch > 0 AND NOT COALESCE((\n",
        _RESCHEDULE,
        remove=False,
    )


def downgrade() -> None:
    raise NotImplementedError("Forward-only migration bo0577")
