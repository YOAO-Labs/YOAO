CREATE OR REPLACE FUNCTION yoao_inference_health_data_v1.write_backend(p_registry_id uuid, p_state text, p_observed_at timestamp with time zone, p_health_meta_json text, p_is_interactive boolean, p_has_interactive boolean)
 RETURNS integer
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'pg_catalog', 'pg_temp'
 SET "TimeZone" TO 'UTC'
 SET "DateStyle" TO 'ISO, YMD'
 SET extra_float_digits TO '3'
AS $function$
DECLARE
    v_health_meta jsonb;
    v_rows_written integer;
BEGIN
    IF p_registry_id IS NULL
       OR p_state IS NULL
       OR p_state NOT IN ('connected', 'error')
       OR p_observed_at IS NULL
       OR p_has_interactive IS NULL
       OR (p_has_interactive IS TRUE AND p_is_interactive IS NULL) THEN
        RAISE EXCEPTION USING
            ERRCODE = '22023',
            MESSAGE = 'invalid Inference health data request';
    END IF;

    IF p_health_meta_json IS NULL THEN
        v_health_meta := NULL;
    ELSE
        v_health_meta := p_health_meta_json::jsonb;
        IF pg_catalog.jsonb_typeof(v_health_meta) NOT IN ('object', 'null') THEN
            RAISE EXCEPTION USING
                ERRCODE = '22023',
                MESSAGE = 'invalid Inference health metadata';
        END IF;
    END IF;

    UPDATE public.ml_backend_registry AS registry
    SET state = p_state,
        last_checked_at = p_observed_at,
        health_meta = v_health_meta,
        error_message = CASE
            WHEN p_state = 'connected' THEN NULL
            ELSE registry.error_message
        END,
        is_interactive = CASE
            WHEN p_has_interactive THEN p_is_interactive
            ELSE registry.is_interactive
        END,
        updated_at = pg_catalog.now()
    WHERE registry.id = p_registry_id;

    GET DIAGNOSTICS v_rows_written = ROW_COUNT;
    RETURN v_rows_written;
END;
$function$;
-- aap-statement-break
CREATE OR REPLACE FUNCTION yoao_inference_topology_v1.plugin_installation_evidence(p_id uuid)
 RETURNS jsonb
 LANGUAGE sql
 STABLE SECURITY DEFINER
 SET search_path TO 'pg_catalog', 'pg_temp'
AS $function$
    SELECT CASE
        WHEN r.extra_params->'plugin_lifecycle' IS NULL THEN NULL
        ELSE (r.extra_params->'plugin_lifecycle') || jsonb_build_object(
            'activation_phase', r.plugin_activation_phase,
            'activation_context', r.plugin_activation_context
        )
    END
    FROM public.ml_backend_registry r WHERE r.id=p_id AND r.extra_params ? 'plugin'
$function$;
-- aap-statement-break
CREATE OR REPLACE FUNCTION yoao_inference_topology_v1.command_plugin_installation(p_id uuid, p_revision integer, p_action text, p_evidence text)
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'pg_catalog', 'pg_temp'
AS $function$
DECLARE
    r public.ml_backend_registry%ROWTYPE;
    i jsonb; lifecycle jsonb; evidence jsonb; active jsonb; stopped jsonb;
    status text;
    is_direct boolean;
    is_local_gpu boolean;
    direct_activation jsonb;
    terminal_drain_supported boolean;
    stopped_entries jsonb;
    v_phase text;
    v_phase_ctx jsonb;
    v_next_phase text;
    v_next_phase_ctx jsonb;
    v_base_revision integer;
BEGIN
    SELECT * INTO r FROM public.ml_backend_registry WHERE id=p_id FOR UPDATE;
    IF NOT FOUND OR NOT (r.extra_params ? 'plugin') THEN
        RAISE EXCEPTION USING ERRCODE='22023', MESSAGE='plugin installation not found';
    END IF;
    i := r.extra_params->'plugin';
    lifecycle := r.extra_params->'plugin_lifecycle';
    IF jsonb_typeof(lifecycle) IS DISTINCT FROM 'object' THEN
        RAISE EXCEPTION USING ERRCODE='22023', MESSAGE='stale plugin installation revision';
    END IF;
    v_phase := r.plugin_activation_phase;
    v_phase_ctx := r.plugin_activation_context;
    v_next_phase := v_phase;
    v_next_phase_ctx := v_phase_ctx;
    v_base_revision := CASE
        WHEN jsonb_typeof(v_phase_ctx) = 'object'
         AND coalesce(v_phase_ctx->>'base_revision','') ~ '^[1-9][0-9]*$'
        THEN (v_phase_ctx->>'base_revision')::integer
        ELSE NULL
    END;
    IF (i->>'revision')::integer IS DISTINCT FROM p_revision THEN
        IF NOT (
            p_action IN ('record_launch', 'activate')
            AND v_base_revision IS NOT NULL
            AND v_base_revision = p_revision
        ) THEN
            RAISE EXCEPTION USING ERRCODE='22023', MESSAGE='stale plugin installation revision';
        END IF;
    END IF;
    status := i->>'status';
    evidence := CASE WHEN p_evidence IS NULL THEN NULL ELSE p_evidence::jsonb END;
    active := lifecycle->'activation';
    is_direct := coalesce(i->>'execution_mode','container') = 'direct';
    is_local_gpu := r.gpu_resource_id IS NOT NULL
        OR (NOT is_direct AND i #>> '{manifest,resource,device}' = 'cuda');
    IF p_action IN ('check_tracker_retirement','disable','quiesce','retire','cancel_prepared') THEN
        IF NOT yoao_inference_routing_v1._tracker_scopes_physically_retired(p_id) THEN
            RAISE EXCEPTION USING ERRCODE='22023',
                MESSAGE='tracker scope physical retirement required';
        END IF;
        IF p_action='check_tracker_retirement' THEN
            IF status NOT IN ('prepared','disabled') OR p_evidence IS NOT NULL THEN
                RAISE EXCEPTION USING ERRCODE='22023', MESSAGE='invalid plugin stop check';
            END IF;
            RETURN jsonb_build_object('registry_id',p_id,'installation',i);
        END IF;
    END IF;
    IF p_action='record_launch' THEN
        IF is_direct THEN
            RAISE EXCEPTION USING ERRCODE='22023', MESSAGE='direct plugin does not accept container launch receipts';
        END IF;
        IF status NOT IN ('prepared','disabled')
           OR jsonb_typeof(evidence) IS DISTINCT FROM 'object'
           OR evidence - ARRAY['installation_id','registry_id','artifact','image_id','container_id','resource'] <> '{}'::jsonb
           OR evidence->>'installation_id' IS DISTINCT FROM p_id::text
           OR evidence->>'registry_id' IS DISTINCT FROM p_id::text
           OR evidence->>'artifact' IS DISTINCT FROM i->'manifest'->>'artifact'
           OR evidence->'resource' IS DISTINCT FROM i->'resource'
           OR coalesce(evidence->>'container_id','') !~ '^[0-9a-f]{64}$'
           OR coalesce(evidence->>'image_id','') !~ '^sha256:[0-9a-f]{64}$' THEN
            RAISE EXCEPTION USING ERRCODE='22023', MESSAGE='invalid plugin launch receipt or state';
        END IF;
        FOR stopped IN SELECT value FROM jsonb_array_elements(coalesce(lifecycle->'stopped','[]'::jsonb)) LOOP
            IF stopped->>'container_id'=evidence->>'container_id' THEN
                RAISE EXCEPTION USING ERRCODE='22023', MESSAGE='stopped launch cannot be reactivated';
            END IF;
        END LOOP;
        IF lifecycle ? 'launch' AND lifecycle->'launch' IS DISTINCT FROM evidence
           AND NOT (lifecycle ? 'proof') THEN
            RAISE EXCEPTION USING ERRCODE='22023', MESSAGE='previous launch requires quiescence proof';
        END IF;
        IF lifecycle->'launch' = evidence THEN
            RETURN jsonb_build_object('registry_id',p_id,'installation',i);
        END IF;
        IF (i->>'revision')::integer IS DISTINCT FROM p_revision THEN
            RAISE EXCEPTION USING ERRCODE='22023', MESSAGE='stale plugin installation revision';
        END IF;
        IF lifecycle->'launch' IS DISTINCT FROM evidence THEN
            lifecycle := (lifecycle - 'proof' - 'activation' - 'qualification') || jsonb_build_object('launch',evidence);
        END IF;
        v_next_phase := 'launch_recorded';
        v_next_phase_ctx := jsonb_build_object(
            'container_id', evidence->>'container_id',
            'base_revision', p_revision
        );
    ELSIF p_action='approve_qualification' THEN
        IF is_direct AND NOT is_local_gpu THEN
            RAISE EXCEPTION USING ERRCODE='22023', MESSAGE='unarbitrated direct plugin does not accept GPU qualification';
        END IF;
        IF status NOT IN ('prepared','disabled')
           OR jsonb_typeof(lifecycle->'launch') IS DISTINCT FROM 'object'
           OR jsonb_typeof(evidence) IS DISTINCT FROM 'object'
           OR evidence - ARRAY['report','sha256'] <> '{}'::jsonb
           OR jsonb_typeof(evidence->'report') IS DISTINCT FROM 'object'
           OR coalesce(evidence->>'sha256','') !~ '^[0-9a-f]{64}$' THEN
            RAISE EXCEPTION USING ERRCODE='22023', MESSAGE='invalid plugin qualification evidence or state';
        END IF;
        IF lifecycle->'qualification' = evidence THEN
            RETURN jsonb_build_object('registry_id',p_id,'installation',i);
        END IF;
        lifecycle := lifecycle || jsonb_build_object('qualification',evidence);
        v_next_phase := 'qualification_approved';
        v_next_phase_ctx := COALESCE(v_phase_ctx, '{}'::jsonb) || jsonb_build_object(
            'qualification_sha256', evidence->>'sha256'
        );
    ELSIF p_action='record_activation_phase' THEN
        IF status NOT IN ('prepared','disabled')
           OR jsonb_typeof(evidence) IS DISTINCT FROM 'object'
           OR evidence - ARRAY['phase','context'] <> '{}'::jsonb
           OR coalesce(evidence->>'phase','') NOT IN (
               'endpoint_observed','routing_authorized','routing_reconciled','gpu_activated'
           )
           OR (evidence ? 'context' AND jsonb_typeof(evidence->'context') NOT IN ('object','null')) THEN
            RAISE EXCEPTION USING ERRCODE='22023', MESSAGE='invalid plugin activation phase update';
        END IF;
        v_next_phase := evidence->>'phase';
        v_next_phase_ctx := COALESCE(v_phase_ctx, '{}'::jsonb) || COALESCE(evidence->'context', '{}'::jsonb);
        UPDATE public.ml_backend_registry
        SET plugin_activation_phase = v_next_phase,
            plugin_activation_context = v_next_phase_ctx,
            updated_at = clock_timestamp()
        WHERE id = p_id;
        RETURN jsonb_build_object('registry_id',p_id,'installation',i);
    ELSIF p_action='activate' THEN
        IF is_direct THEN
            IF is_local_gpu
               OR status NOT IN ('prepared','disabled')
               OR jsonb_typeof(evidence) IS DISTINCT FROM 'object'
               OR evidence->>'endpoint' IS DISTINCT FROM r.url
               OR coalesce(evidence->>'boot_id','') = ''
               OR pg_catalog.char_length(evidence->>'boot_id') > 128
               OR evidence->>'boot_id' IS DISTINCT FROM pg_catalog.btrim(evidence->>'boot_id')
               OR evidence->'control_epoch' IS DISTINCT FROM 'null'::jsonb
               OR jsonb_typeof(evidence->'terminal_drain_supported') IS DISTINCT FROM 'boolean' THEN
                RAISE EXCEPTION USING ERRCODE='22023', MESSAGE='invalid direct plugin activation evidence or state';
            END IF;
            IF evidence ? 'manifest' OR evidence ? 'resource' THEN
                IF status <> 'prepared'
                   OR lifecycle ? 'activation'
                   OR evidence - ARRAY['endpoint','boot_id','control_epoch','terminal_drain_supported','manifest','resource'] <> '{}'::jsonb
                   OR jsonb_typeof(evidence->'manifest') IS DISTINCT FROM 'object'
                   OR jsonb_typeof(evidence->'resource') IS DISTINCT FROM 'object'
                   OR coalesce(evidence->'manifest'->>'execution_mode','') IS DISTINCT FROM 'direct'
                   OR evidence->'manifest'->>'artifact' IS NOT NULL
                   OR evidence->'resource'->>'gpu_resource_id' IS NOT NULL
                   OR evidence->'resource'->>'physical_gpu_uuid' IS NOT NULL THEN
                    RAISE EXCEPTION USING ERRCODE='22023', MESSAGE='invalid direct plugin manifest finalization';
                END IF;
                i := i || jsonb_build_object('manifest',evidence->'manifest','resource',evidence->'resource');
            ELSIF evidence - ARRAY['endpoint','boot_id','control_epoch','terminal_drain_supported'] <> '{}'::jsonb THEN
                RAISE EXCEPTION USING ERRCODE='22023', MESSAGE='invalid direct plugin activation evidence or state';
            END IF;
            FOR stopped IN SELECT value FROM jsonb_array_elements(coalesce(lifecycle->'stopped','[]'::jsonb)) LOOP
                IF stopped->>'boot_id'=evidence->>'boot_id' THEN
                    RAISE EXCEPTION USING ERRCODE='22023', MESSAGE='stopped launch cannot be reactivated';
                END IF;
            END LOOP;
            direct_activation := jsonb_build_object(
                'endpoint',evidence->'endpoint',
                'boot_id',evidence->'boot_id',
                'control_epoch',evidence->'control_epoch',
                'terminal_drain_supported',evidence->'terminal_drain_supported'
            );
            lifecycle := (lifecycle - 'proof') || jsonb_build_object('activation',direct_activation);
            status := 'active';
            v_next_phase := 'active';
            v_next_phase_ctx := jsonb_build_object('boot_id', evidence->>'boot_id');
        ELSE
            IF status = 'active'
               AND jsonb_typeof(evidence) = 'object'
               AND lifecycle->'launch' = (evidence - ARRAY['endpoint','boot_id','control_epoch'])
               AND active->>'boot_id' = evidence->>'boot_id' THEN
                RETURN jsonb_build_object('registry_id',p_id,'installation',i);
            END IF;
            IF (i->>'revision')::integer IS DISTINCT FROM p_revision THEN
                RAISE EXCEPTION USING ERRCODE='22023', MESSAGE='stale plugin installation revision';
            END IF;
            IF status NOT IN ('prepared','disabled') OR jsonb_typeof(evidence) IS DISTINCT FROM 'object'
               OR (is_local_gpu
                   AND jsonb_typeof(lifecycle->'qualification') IS DISTINCT FROM 'object')
               OR evidence - ARRAY['endpoint','boot_id','control_epoch'] IS DISTINCT FROM lifecycle->'launch'
               OR evidence->>'endpoint' IS DISTINCT FROM r.url
               OR coalesce(evidence->>'boot_id','') = ''
               OR (NOT is_local_gpu
                   AND evidence->'control_epoch' IS DISTINCT FROM 'null'::jsonb)
               OR (is_local_gpu
                   AND evidence->'control_epoch' IS DISTINCT FROM 'null'::jsonb
                   AND coalesce(evidence->>'control_epoch','') !~ '^[1-9][0-9]*$') THEN
                RAISE EXCEPTION USING ERRCODE='22023', MESSAGE='invalid plugin activation evidence or state';
            END IF;
            FOR stopped IN SELECT value FROM jsonb_array_elements(coalesce(lifecycle->'stopped','[]'::jsonb)) LOOP
                IF stopped->>'container_id'=evidence->>'container_id'
                   OR stopped->>'boot_id'=evidence->>'boot_id' THEN
                    RAISE EXCEPTION USING ERRCODE='22023', MESSAGE='stopped launch cannot be reactivated';
                END IF;
            END LOOP;
            lifecycle := (lifecycle - 'proof') || jsonb_build_object('activation',evidence);
            status := 'active';
            v_next_phase := 'active';
            v_next_phase_ctx := COALESCE(v_phase_ctx, '{}'::jsonb) || jsonb_build_object(
                'boot_id', evidence->>'boot_id',
                'control_epoch', evidence->'control_epoch'
            );
        END IF;
    ELSIF p_action='disable' THEN
        IF status <> 'active' THEN
            RAISE EXCEPTION USING ERRCODE='22023', MESSAGE='plugin must be active to disable';
        END IF;
        lifecycle := lifecycle - 'proof';
        status := 'disabled';
        v_next_phase := 'idle';
        v_next_phase_ctx := NULL;
    ELSIF p_action='quiesce' THEN
        IF is_direct THEN
            IF is_local_gpu
               OR status NOT IN ('prepared','disabled')
               OR jsonb_typeof(evidence) IS DISTINCT FROM 'object'
               OR evidence - ARRAY['endpoint','boot_id','control_epoch','generation','pool_ids','operation_id','terminal_drain_supported'] <> '{}'::jsonb
               OR evidence->>'endpoint' IS DISTINCT FROM r.url
               OR coalesce(evidence->>'boot_id','') = ''
               OR pg_catalog.char_length(evidence->>'boot_id') > 128
               OR evidence->>'boot_id' IS DISTINCT FROM pg_catalog.btrim(evidence->>'boot_id')
               OR evidence->'control_epoch' IS DISTINCT FROM 'null'::jsonb
               OR evidence->'generation' IS DISTINCT FROM 'null'::jsonb
               OR coalesce(evidence->>'operation_id','') !~ '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'
               OR jsonb_typeof(evidence->'terminal_drain_supported') IS DISTINCT FROM 'boolean'
               OR jsonb_typeof(evidence->'pool_ids') IS DISTINCT FROM 'array'
               OR jsonb_array_length(evidence->'pool_ids')=0 THEN
                RAISE EXCEPTION USING ERRCODE='22023', MESSAGE='invalid or stale plugin quiescence proof';
            END IF;
            terminal_drain_supported := (evidence->>'terminal_drain_supported')::boolean;
            IF active IS NOT NULL AND active <> 'null'::jsonb THEN
                IF coalesce((active->>'terminal_drain_supported')::boolean, false)
                   AND NOT terminal_drain_supported THEN
                    RAISE EXCEPTION USING ERRCODE='22023', MESSAGE='direct plugin requires terminal drain proof';
                END IF;
                IF NOT terminal_drain_supported
                   AND evidence->>'boot_id' IS DISTINCT FROM active->>'boot_id' THEN
                    RAISE EXCEPTION USING ERRCODE='22023', MESSAGE='invalid or stale plugin quiescence proof';
                END IF;
            END IF;
            IF EXISTS (
                SELECT 1 FROM public.ml_backend_pool_members
                WHERE registry_id=p_id AND traffic_state='active'
            ) THEN
                RAISE EXCEPTION USING ERRCODE='22023', MESSAGE='pool member must be drained before direct plugin quiescence';
            END IF;
            IF EXISTS (SELECT 1 FROM yoao_inference_routing_v1.controls WHERE registry_id=p_id AND phase IN ('prepared','draining','uncertain'))
               OR EXISTS (SELECT 1 FROM yoao_inference_routing_v1.scopes WHERE registry_id=p_id AND state IN ('reserved','active','uncertain'))
               OR EXISTS (SELECT 1 FROM yoao_inference_routing_v1.attempts a JOIN yoao_inference_routing_v1.scopes q ON q.id=a.scope_id WHERE q.registry_id=p_id AND a.state IN ('active','uncertain'))
               OR EXISTS (SELECT 1 FROM yoao_inference_routing_v1.control_attempts a JOIN yoao_inference_routing_v1.controls q ON q.id=a.control_id WHERE q.registry_id=p_id AND a.state IN ('active','uncertain')) THEN
                RAISE EXCEPTION USING ERRCODE='22023', MESSAGE='routing activity must be quiescent before direct plugin quiescence';
            END IF;
            stopped_entries := CASE
                WHEN terminal_drain_supported THEN
                    CASE
                        WHEN active IS NOT NULL AND active <> 'null'::jsonb
                             AND coalesce(active->>'boot_id','') <> ''
                             AND active->>'boot_id' IS DISTINCT FROM evidence->>'boot_id'
                        THEN jsonb_build_array(
                            jsonb_build_object('container_id',NULL,'boot_id',active->'boot_id'),
                            jsonb_build_object('container_id',NULL,'boot_id',evidence->'boot_id')
                        )
                        ELSE jsonb_build_array(
                            jsonb_build_object('container_id',NULL,'boot_id',evidence->'boot_id')
                        )
                    END
                ELSE '[]'::jsonb
            END;
            lifecycle := lifecycle || jsonb_build_object(
                'proof',evidence || jsonb_build_object('revision',p_revision+1),
                'stopped',coalesce(lifecycle->'stopped','[]'::jsonb) || stopped_entries
            );
            status := 'disabled';
        ELSE
            IF status NOT IN ('prepared','disabled')
               OR jsonb_typeof(evidence) IS DISTINCT FROM 'object'
               OR evidence - ARRAY['endpoint','boot_id','control_epoch','generation','pool_ids','operation_id']
                   IS DISTINCT FROM lifecycle->'launch'
               OR evidence->>'endpoint' IS DISTINCT FROM r.url
               OR coalesce(evidence->>'boot_id','') = ''
               OR (NOT is_local_gpu AND (
                   evidence->'control_epoch' IS DISTINCT FROM 'null'::jsonb
                   OR evidence->'generation' IS DISTINCT FROM 'null'::jsonb
                   OR coalesce(evidence->>'operation_id','') !~ '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'))
               OR (is_local_gpu AND (
                   coalesce(evidence->>'control_epoch','') !~ '^[1-9][0-9]*$'
                   OR coalesce(evidence->>'generation','') !~ '^[1-9][0-9]*$'))
               OR (active IS NOT NULL AND active <> 'null'::jsonb AND (
                   evidence->>'boot_id' IS DISTINCT FROM active->>'boot_id'
                   OR (active->>'control_epoch' IS NOT NULL AND
                       (evidence->>'control_epoch')::numeric < (active->>'control_epoch')::numeric)))
               OR jsonb_typeof(evidence->'pool_ids') IS DISTINCT FROM 'array'
               OR jsonb_array_length(evidence->'pool_ids')=0 THEN
                RAISE EXCEPTION USING ERRCODE='22023', MESSAGE='invalid or stale plugin quiescence proof';
            END IF;
            lifecycle := lifecycle || jsonb_build_object('proof',evidence || jsonb_build_object('revision',p_revision+1),
                'stopped',coalesce(lifecycle->'stopped','[]'::jsonb) || jsonb_build_array(
                    jsonb_build_object('container_id',evidence->'container_id','boot_id',evidence->'boot_id')));
            IF is_local_gpu
               AND NOT yoao_inference_gpu_v1.gpu_plugin_terminal_proof_valid(p_id, r.extra_params ||
                   jsonb_build_object('plugin',i || jsonb_build_object('revision',p_revision+1),
                                      'plugin_lifecycle',lifecycle)) THEN
                RAISE EXCEPTION USING ERRCODE='22023', MESSAGE='settled GPU terminal proof required for quiescence';
            END IF;
            status := 'disabled';
        END IF;
        v_next_phase := 'idle';
        v_next_phase_ctx := NULL;
    ELSIF p_action='cancel_prepared' THEN
        IF status <> 'prepared' OR lifecycle ?| ARRAY['launch','activation','proof','qualification']
           OR lifecycle->'stopped' IS DISTINCT FROM '[]'::jsonb
           OR (is_local_gpu
               AND NOT yoao_inference_gpu_v1.gpu_plugin_prepared_cancellation_valid(p_id, r.extra_params)) THEN
            RAISE EXCEPTION USING ERRCODE='22023', MESSAGE='never-launched preparation required for cancellation';
        END IF;
        lifecycle := lifecycle || jsonb_build_object('cancelled_prepared',true);
        status := 'retired';
        v_next_phase := 'idle';
        v_next_phase_ctx := NULL;
    ELSIF p_action='retire' THEN
        IF status = 'retired' THEN
            RETURN jsonb_build_object('registry_id',p_id,'installation',i);
        END IF;
        IF status <> 'disabled' OR jsonb_typeof(lifecycle->'proof') IS DISTINCT FROM 'object'
           OR (lifecycle->'proof'->>'revision')::integer IS DISTINCT FROM p_revision THEN
            RAISE EXCEPTION USING ERRCODE='22023', MESSAGE='valid quiescence proof required for retirement';
        END IF;
        IF is_local_gpu
           AND NOT yoao_inference_gpu_v1.gpu_plugin_terminal_proof_valid(p_id, r.extra_params) THEN
            RAISE EXCEPTION USING ERRCODE='22023', MESSAGE='settled GPU terminal proof required for retirement';
        END IF;
        status := 'retired';
        v_next_phase := 'idle';
        v_next_phase_ctx := NULL;
    ELSE
        RAISE EXCEPTION USING ERRCODE='22023', MESSAGE='unknown plugin installation command';
    END IF;
    i := i || jsonb_build_object('status',status,'revision',p_revision+1);
    IF p_action IN ('disable','quiesce','retire') AND is_local_gpu THEN
        INSERT INTO yoao_inference_routing_v1.plugin_terminal_update_guard
          (pid,xid,registry_id,old_extra,new_extra,old_auth,new_auth,old_gpu,new_gpu,old_budget,new_budget)
        VALUES (pg_catalog.pg_backend_pid(),pg_catalog.pg_current_xact_id(),p_id,r.extra_params,
          r.extra_params || jsonb_build_object('plugin',i,'plugin_lifecycle',lifecycle),r.auth_token,
          CASE WHEN status='retired' AND r.auth_token IS NOT NULL THEN 'retired-sha256:' || encode(sha256(convert_to(r.auth_token,'UTF8')),'hex') ELSE r.auth_token END,
          r.gpu_resource_id,CASE WHEN status='retired' THEN NULL ELSE r.gpu_resource_id END,
          r.vram_budget_mb,CASE WHEN status='retired' THEN NULL ELSE r.vram_budget_mb END);
    END IF;
    UPDATE public.ml_backend_registry SET extra_params=extra_params ||
        jsonb_build_object('plugin',i,'plugin_lifecycle',lifecycle),
        plugin_activation_phase=v_next_phase,
        plugin_activation_context=v_next_phase_ctx,
        url=CASE WHEN p_action='cancel_prepared' AND is_direct
            THEN 'retired-cancelled://' || p_id::text
            ELSE url END,
        auth_token=CASE WHEN status='retired' AND auth_token IS NOT NULL
            THEN 'retired-sha256:' || encode(sha256(convert_to(auth_token,'UTF8')),'hex')
            ELSE auth_token END,
        gpu_resource_id=CASE WHEN status='retired' THEN NULL ELSE gpu_resource_id END,
        vram_budget_mb=CASE WHEN status='retired' THEN NULL ELSE vram_budget_mb END,
        updated_at=clock_timestamp()
    WHERE id=p_id;
    DELETE FROM yoao_inference_routing_v1.plugin_terminal_update_guard
      WHERE pid=pg_catalog.pg_backend_pid() AND xid=pg_catalog.pg_current_xact_id() AND registry_id=p_id;
    RETURN jsonb_build_object('registry_id',p_id,'installation',i);
END;
$function$;
