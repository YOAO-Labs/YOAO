INSERT INTO yoao_inference_routing_v1.video_restore_function_restore (signature, function_definition) VALUES
('aap_inference_routing_v1._routing_secret()', $restore_definition$CREATE OR REPLACE FUNCTION aap_inference_routing_v1._routing_secret()
 RETURNS bytea
 LANGUAGE sql
 STABLE SECURITY DEFINER
 SET search_path TO 'pg_catalog', 'pg_temp'
 SET "TimeZone" TO 'UTC'
 SET "DateStyle" TO 'ISO, YMD'
 SET extra_float_digits TO '3'
AS $function$
    SELECT secret.secret
    FROM aap_inference_routing_v1.authority_secret AS secret
    JOIN pg_catalog.pg_database AS database
      ON database.oid = secret.realm_database_oid
     AND database.datname = secret.realm_database_name
    WHERE secret.singleton IS TRUE
      AND database.datname = pg_catalog.current_database()
$function$
$restore_definition$),
('aap_inference_routing_v1._video_execution_no_scope_rejection(uuid,uuid,text)', $restore_definition$CREATE OR REPLACE FUNCTION aap_inference_routing_v1._video_execution_no_scope_rejection(p_scope_id uuid, p_request_id uuid, p_digest text)
 RETURNS boolean
 LANGUAGE sql
 SECURITY DEFINER
 SET search_path TO 'pg_catalog', 'pg_temp'
 SET "TimeZone" TO 'UTC'
 SET "DateStyle" TO 'ISO, YMD'
 SET extra_float_digits TO '3'
AS $function$
    SELECT EXISTS (
        SELECT 1 FROM aap_inference_routing_v1.command_receipts AS receipt
        WHERE receipt.id = p_request_id AND receipt.command_sha256 = p_digest
          AND receipt.operation = 'video_acquire'
          AND receipt.realm = aap_inference_routing_v1._routing_realm()
          AND aap_inference_routing_v1._routing_exact_keys(receipt.result, ARRAY['reason'])
          AND pg_catalog.jsonb_typeof(receipt.result -> 'reason') = 'string'
    ) AND NOT EXISTS (
        SELECT 1 FROM aap_inference_routing_v1.scopes WHERE id = p_scope_id
    ) AND NOT EXISTS (
        SELECT 1 FROM aap_inference_routing_v1.video_execution_scope_permits
        WHERE scope_id = p_scope_id
    )
$function$
$restore_definition$),
('aap_inference_routing_v1.video_execution_scope_retired(uuid)', $restore_definition$CREATE OR REPLACE FUNCTION aap_inference_routing_v1.video_execution_scope_retired(p_scope_id uuid)
 RETURNS boolean
 LANGUAGE sql
 STABLE SECURITY DEFINER
 SET search_path TO 'pg_catalog', 'pg_temp'
 SET "TimeZone" TO 'UTC'
 SET "DateStyle" TO 'ISO, YMD'
 SET extra_float_digits TO '3'
AS $function$
    SELECT p_scope_id IS NOT NULL AND EXISTS (
        SELECT 1
        FROM aap_inference_routing_v1.scope_retirements AS retirement
        JOIN aap_inference_routing_v1.scopes AS scope
          ON scope.id = retirement.scope_id
        WHERE retirement.scope_id = p_scope_id
          AND retirement.phase = 'completed'
          AND retirement.realm = aap_inference_routing_v1._routing_realm()
          AND scope.state = 'reconciled'
    )
$function$
$restore_definition$),
('aap_inference_routing_v1.video_execution_scope_step(text,text)', $restore_definition$CREATE OR REPLACE FUNCTION aap_inference_routing_v1.video_execution_scope_step(p_action text, p_arguments text)
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'pg_catalog', 'pg_temp'
 SET "TimeZone" TO 'UTC'
 SET "DateStyle" TO 'ISO, YMD'
 SET extra_float_digits TO '3'
 SET lock_timeout TO '250ms'
AS $function$
DECLARE
    v_args jsonb;
    v_jobs_args jsonb;
    v_jobs_reply jsonb;
    v_command jsonb;
    v_body jsonb;
    v_snapshot jsonb;
    v_intent jsonb;
    v_scope jsonb;
    v_result jsonb;
    v_receipt record;
    v_keys text[];
    v_job_id uuid;
    v_request_id uuid;
    v_scope_id uuid;
    v_run_id uuid;
    v_worker_id uuid;
    v_generation bigint;
    v_token uuid;
    v_sha text;
    v_prior_scope uuid;
    v_retired boolean := false;
    v_ttl bigint;
    v_reason text;
    v_jobs_policy jsonb;
BEGIN
    IF p_arguments IS NULL OR pg_catalog.octet_length(p_arguments) > 2097152 THEN
        RETURN aap_inference_routing_v1._video_execution_result(NULL, 'invalid_command');
    END IF;
    BEGIN
        v_args := p_arguments::jsonb;
    EXCEPTION WHEN OTHERS THEN
        RETURN aap_inference_routing_v1._video_execution_result(NULL, 'invalid_command');
    END;
    IF pg_catalog.jsonb_typeof(v_args) IS DISTINCT FROM 'object' THEN
        RETURN aap_inference_routing_v1._video_execution_result(NULL, 'invalid_command');
    END IF;
    IF p_action = 'policy' THEN
        IF NOT aap_inference_routing_v1._routing_exact_keys(v_args, ARRAY[]::text[]) THEN
            RETURN aap_inference_routing_v1._video_execution_result(NULL, 'invalid_command');
        END IF;
        v_jobs_policy := aap_jobs_v1._video_execution_route_step('policy','{}');
        RETURN aap_inference_routing_v1._video_execution_result(pg_catalog.jsonb_build_object(
            'ready', aap_inference_routing_v1._routing_secret() IS NOT NULL
                AND v_jobs_policy ->> 'ready' = 'true',
            'functions', pg_catalog.jsonb_build_array(
                'aap_inference_routing_v1.routing_policy()',
                'aap_inference_routing_v1.routing_step(text,text)',
                'aap_inference_routing_v1.scope_retirement_step(text,text)',
                'aap_inference_routing_v1.video_execution_scope_step(text,text)'
            )
        ));
    END IF;
    IF p_action = 'prepare' THEN
        v_keys := ARRAY[
            'job_id','run_id','worker_id','generation','lease_token','request_id',
            'command','command_sha256','scope_id'
        ];
    ELSIF p_action = 'reserve' THEN
        v_keys := ARRAY[
            'job_id','run_id','worker_id','generation','lease_token','request_id',
            'command_sha256','snapshot','candidate_ids','scope_id','ttl_ms'
        ];
    ELSIF p_action = 'status' THEN
        v_keys := ARRAY['job_id','run_id','worker_id','generation','lease_token'];
    ELSIF p_action = 'record' THEN
        v_keys := ARRAY[
            'job_id','run_id','worker_id','generation','lease_token',
            'request_id','command_sha256','result'
        ];
    ELSE
        RETURN aap_inference_routing_v1._video_execution_result(NULL, 'invalid_command');
    END IF;
    IF NOT aap_inference_routing_v1._routing_exact_keys(v_args, v_keys) THEN
        RETURN aap_inference_routing_v1._video_execution_result(NULL, 'invalid_command');
    END IF;
    BEGIN
        v_job_id := aap_inference_routing_v1._routing_uuid(v_args ->> 'job_id');
        v_run_id := aap_inference_routing_v1._routing_uuid(v_args ->> 'run_id');
        v_worker_id := aap_inference_routing_v1._routing_uuid(v_args ->> 'worker_id');
        v_token := aap_inference_routing_v1._routing_uuid(v_args ->> 'lease_token');
        v_generation := aap_inference_routing_v1._routing_integer(
            v_args -> 'generation', 1, 9223372036854775807
        );
        IF p_action <> 'status' THEN
            v_request_id := aap_inference_routing_v1._routing_uuid(v_args ->> 'request_id');
            v_sha := v_args ->> 'command_sha256';
            IF pg_catalog.jsonb_typeof(v_args -> 'command_sha256') IS DISTINCT FROM 'string'
               OR v_sha !~ '^[0-9a-f]{64}$' THEN
                RETURN aap_inference_routing_v1._video_execution_result(NULL, 'invalid_command');
            END IF;
        END IF;
        IF p_action IN ('prepare','reserve') THEN
            v_scope_id := aap_inference_routing_v1._routing_uuid(v_args ->> 'scope_id');
        END IF;
    EXCEPTION WHEN SQLSTATE '22023' THEN
        RETURN aap_inference_routing_v1._video_execution_result(NULL, 'invalid_command');
    END;
    IF p_action = 'prepare'
       AND v_scope_id IS DISTINCT FROM
           aap_inference_routing_v1._video_execution_scope_uuid(v_request_id) THEN
        RETURN aap_inference_routing_v1._video_execution_result(NULL,'invalid_command');
    END IF;

    v_jobs_args := pg_catalog.jsonb_build_object(
        'job_id',v_job_id,'run_id',v_run_id,'worker_id',v_worker_id,
        'generation',v_generation,'lease_token',v_token
    );
    IF p_action = 'status' THEN
        v_jobs_reply := aap_jobs_v1._video_execution_route_step('status', v_jobs_args::text);
        IF v_jobs_reply ->> 'ok' IS DISTINCT FROM 'true' THEN
            RETURN aap_inference_routing_v1._video_execution_result(
                NULL, COALESCE(v_jobs_reply ->> 'reason','scope_unavailable')
            );
        END IF;
        v_intent := v_jobs_reply -> 'intent';
        IF v_intent IS NOT NULL AND v_intent <> 'null'::jsonb
           AND v_intent ->> 'state' = 'bound' THEN
            v_scope_id := aap_inference_routing_v1._routing_uuid(v_intent ->> 'scope_id');
            v_scope := aap_inference_routing_v1._routing_scope_view(v_scope_id, true);
            IF v_scope IS NULL OR NOT EXISTS (
                SELECT 1 FROM aap_inference_routing_v1.scopes AS stored_scope
                WHERE stored_scope.id = v_scope_id
                  AND stored_scope.command_sha256 = v_intent ->> 'command_sha256'
                  AND stored_scope.owner = 'tracker:' || v_job_id::text
                  AND stored_scope.operation = 'tracker'
            ) THEN
                RETURN aap_inference_routing_v1._video_execution_result(NULL, 'scope_unavailable');
            END IF;
            IF v_scope ->> 'id' IS DISTINCT FROM v_intent ->> 'scope_id' THEN
                RETURN aap_inference_routing_v1._video_execution_result(NULL, 'scope_unavailable');
            END IF;
        ELSE
            v_scope := NULL;
        END IF;
        RETURN aap_inference_routing_v1._video_execution_result(
            pg_catalog.jsonb_build_object('intent', v_intent, 'scope', v_scope)
        );
    END IF;

    IF p_action = 'prepare' THEN
        IF pg_catalog.jsonb_typeof(v_args -> 'command_sha256') IS DISTINCT FROM 'string'
           OR pg_catalog.jsonb_typeof(v_args -> 'command') IS DISTINCT FROM 'object' THEN
            RETURN aap_inference_routing_v1._video_execution_result(NULL, 'invalid_command');
        END IF;
        -- Read the previous immutable intent before installing a new one. A
        -- bound old route is superseded only after its exact 0280 retirement
        -- has a completed+reconciled fact in this current database realm.
        v_jobs_reply := aap_jobs_v1._video_execution_route_step('status', v_jobs_args::text);
        IF v_jobs_reply ->> 'ok' IS DISTINCT FROM 'true' THEN
            RETURN aap_inference_routing_v1._video_execution_result(
                NULL, COALESCE(v_jobs_reply ->> 'reason','scope_unavailable')
            );
        END IF;
        v_intent := v_jobs_reply -> 'intent';
        IF v_intent IS NOT NULL AND v_intent <> 'null'::jsonb
           AND v_intent ->> 'state' = 'bound'
           AND v_intent ->> 'request_id' IS DISTINCT FROM v_request_id::text THEN
            v_prior_scope := aap_inference_routing_v1._routing_uuid(v_intent ->> 'scope_id');
            SELECT EXISTS (
                SELECT 1
                FROM aap_inference_routing_v1.scope_retirements AS retirement
                JOIN aap_inference_routing_v1.scopes AS scope
                  ON scope.id = retirement.scope_id
                WHERE retirement.scope_id = v_prior_scope
                  AND retirement.phase = 'completed'
                  AND retirement.realm = aap_inference_routing_v1._routing_realm()
                  AND scope.state = 'reconciled'
            ) INTO v_retired;
            IF NOT v_retired THEN
                RETURN aap_inference_routing_v1._video_execution_result(NULL, 'recovery_required');
            END IF;
        END IF;
        v_jobs_args := v_jobs_args || pg_catalog.jsonb_build_object(
            'request_id',v_request_id,'command',v_args -> 'command',
            'command_sha256',v_sha,'scope_id',v_scope_id,
            'retired_prior_scope_id',CASE WHEN v_retired THEN v_prior_scope::text ELSE NULL END
        );
        v_jobs_reply := aap_jobs_v1._video_execution_route_step('prepare',v_jobs_args::text);
        IF v_jobs_reply ->> 'ok' IS DISTINCT FROM 'true' THEN
            RETURN aap_inference_routing_v1._video_execution_result(
                NULL, COALESCE(v_jobs_reply ->> 'reason','scope_unavailable')
            );
        END IF;
        v_intent := v_jobs_reply -> 'intent';
        IF v_intent ->> 'state' = 'bound' THEN
            v_scope := aap_inference_routing_v1._routing_scope_view(v_scope_id, true);
            IF v_scope IS NULL OR NOT EXISTS (
                SELECT 1 FROM aap_inference_routing_v1.scopes AS stored_scope
                WHERE stored_scope.id = v_scope_id
                  AND stored_scope.command_sha256 = v_sha
                  AND stored_scope.owner = 'tracker:' || v_job_id::text
                  AND stored_scope.operation = 'tracker'
            ) THEN
                RETURN aap_inference_routing_v1._video_execution_result(NULL, 'scope_unavailable');
            END IF;
        ELSE
            v_scope := NULL;
        END IF;
        RETURN aap_inference_routing_v1._video_execution_result(
            pg_catalog.jsonb_build_object('intent',v_intent,'scope',v_scope)
        );
    END IF;

    IF p_action = 'reserve' THEN
        IF pg_catalog.jsonb_typeof(v_args -> 'snapshot') IS DISTINCT FROM 'string'
           OR pg_catalog.jsonb_typeof(v_args -> 'candidate_ids') IS DISTINCT FROM 'array'
           OR pg_catalog.jsonb_typeof(v_args -> 'ttl_ms') IS DISTINCT FROM 'number'
           OR (v_args ->> 'ttl_ms') !~ '^[1-9][0-9]*$' THEN
            RETURN aap_inference_routing_v1._video_execution_result(NULL,'invalid_command');
        END IF;
        v_ttl := (v_args ->> 'ttl_ms')::bigint;
        IF v_ttl > 2147483647 THEN
            RETURN aap_inference_routing_v1._video_execution_result(NULL,'invalid_command');
        END IF;
        v_jobs_args := v_jobs_args || pg_catalog.jsonb_build_object(
            'request_id',v_request_id,'command_sha256',v_sha,'scope_id',v_scope_id
        );
        v_jobs_reply := aap_jobs_v1._video_execution_route_step('reserve_check',v_jobs_args::text);
        IF v_jobs_reply ->> 'ok' IS DISTINCT FROM 'true' THEN
            RETURN aap_inference_routing_v1._video_execution_result(
                NULL, COALESCE(v_jobs_reply ->> 'reason','scope_unavailable')
            );
        END IF;
        v_intent := v_jobs_reply -> 'intent';
        v_command := v_jobs_reply -> 'command';
        v_body := v_command -> 'body';
        v_snapshot := aap_inference_routing_v1._routing_open_snapshot(
            v_args ->> 'snapshot'
        );
        IF pg_catalog.jsonb_typeof(v_body) IS DISTINCT FROM 'object'
           OR v_snapshot IS NULL
           OR NOT aap_inference_routing_v1._routing_exact_keys(
                v_snapshot, ARRAY[
                    'schema','realm','xid','mode','pool_id','physical_pool_id',
                    'physical_generation','registry_id','project_id','required_instance_id',
                    'generation','health_max_age_seconds','pool_enabled',
                    'legacy_instance_id','members'
                ]
           )
           OR v_snapshot ->> 'schema' IS DISTINCT FROM 'aap-inference-routing-snapshot/v1'
           OR v_snapshot ->> 'realm' IS DISTINCT FROM aap_inference_routing_v1._routing_realm()
           OR v_snapshot ->> 'xid' IS DISTINCT FROM pg_catalog.pg_current_xact_id()::text
           OR v_body ->> 'mode' IS DISTINCT FROM v_snapshot ->> 'mode'
           OR v_body -> 'pool_id' IS DISTINCT FROM v_snapshot -> 'pool_id'
           OR v_body -> 'registry_id' IS DISTINCT FROM v_snapshot -> 'registry_id'
           OR v_body -> 'project_id' IS DISTINCT FROM v_snapshot -> 'project_id'
           OR v_body -> 'required_instance_id' IS DISTINCT FROM
                v_snapshot -> 'required_instance_id' THEN
            RETURN aap_inference_routing_v1._video_execution_result(NULL,'invalid_command');
        END IF;
        IF v_intent ->> 'state' = 'bound' THEN
            v_scope := aap_inference_routing_v1._routing_scope_view(v_scope_id, true);
            IF v_scope IS NULL OR NOT EXISTS (
                SELECT 1 FROM aap_inference_routing_v1.scopes AS stored_scope
                WHERE stored_scope.id = v_scope_id
                  AND stored_scope.command_sha256 = v_sha
                  AND stored_scope.owner = 'tracker:' || v_job_id::text
                  AND stored_scope.operation = 'tracker'
            ) THEN
                RETURN aap_inference_routing_v1._video_execution_result(NULL,'scope_unavailable');
            END IF;
            RETURN aap_inference_routing_v1._video_execution_result(
                pg_catalog.jsonb_build_object('intent',v_intent,'scope',v_scope)
            );
        END IF;
        IF v_intent ->> 'state' IS DISTINCT FROM 'prepared' THEN
            RETURN aap_inference_routing_v1._video_execution_result(NULL,'scope_mismatch');
        END IF;
        INSERT INTO aap_inference_routing_v1.video_execution_scope_permits (
            scope_id,job_id,run_id,generation,request_id,command_sha256,transaction_id
        ) VALUES (
            v_scope_id,v_job_id,v_run_id,v_generation,v_request_id,v_sha,
            pg_catalog.pg_current_xact_id()
        );
        v_result := aap_inference_routing_v1.routing_step('reserve_scope',
            pg_catalog.jsonb_build_object(
                'snapshot',v_args -> 'snapshot',
                'candidate_ids',v_args -> 'candidate_ids',
                'scope_id',v_scope_id,
                'command_sha256',v_sha,
                'owner','tracker:' || v_job_id::text,
                'operation','tracker',
                'ttl_ms',v_ttl
            )::text
        );
        IF v_result ->> 'status' = 'rejected' THEN
            DELETE FROM aap_inference_routing_v1.video_execution_scope_permits
            WHERE scope_id = v_scope_id AND transaction_id = pg_catalog.pg_current_xact_id();
            RETURN aap_inference_routing_v1._video_execution_result(
                NULL, COALESCE(v_result ->> 'reason','scope_unavailable')
            );
        END IF;
        IF v_result ->> 'status' IS DISTINCT FROM 'ok'
           OR NOT aap_inference_routing_v1._routing_exact_keys(
                v_result, ARRAY['schema','status','scope']
           ) OR v_result ->> 'schema' IS DISTINCT FROM 'aap-inference-routing-data/v1'
           OR pg_catalog.jsonb_typeof(v_result -> 'scope') IS DISTINCT FROM 'object' THEN
            RAISE EXCEPTION USING ERRCODE = '55000', MESSAGE = 'invalid Native tracker reservation';
        END IF;
        v_scope := v_result -> 'scope';
        IF v_scope ->> 'id' IS DISTINCT FROM v_scope_id::text
           OR v_scope ->> 'owner' IS DISTINCT FROM 'tracker:' || v_job_id::text
           OR v_scope ->> 'operation' IS DISTINCT FROM 'tracker' THEN
            RAISE EXCEPTION USING ERRCODE = '55000', MESSAGE = 'tracker reservation identity mismatch';
        END IF;
        v_jobs_reply := aap_jobs_v1._video_execution_route_step('bind',v_jobs_args::text);
        IF v_jobs_reply ->> 'ok' IS DISTINCT FROM 'true'
           OR v_jobs_reply #>> '{intent,state}' IS DISTINCT FROM 'bound' THEN
            RAISE EXCEPTION USING ERRCODE = '55000', MESSAGE = 'tracker route binding lost';
        END IF;
        DELETE FROM aap_inference_routing_v1.video_execution_scope_permits
        WHERE scope_id = v_scope_id AND transaction_id = pg_catalog.pg_current_xact_id();
        RETURN aap_inference_routing_v1._video_execution_result(pg_catalog.jsonb_build_object(
            'intent',v_jobs_reply -> 'intent','scope',v_scope
        ));
    END IF;

    -- record is inside the same caller-owned transaction as scope reservation
    -- or a closed policy rejection. This keeps video_acquire out of the frozen
    -- 0279 generic receipt action while preserving command_status replay.
    v_jobs_args := v_jobs_args || pg_catalog.jsonb_build_object(
        'request_id',v_request_id,'command_sha256',v_sha,'scope_id',
        COALESCE(v_args -> 'scope_id','null'::jsonb)
    );
    -- record requests carry no scope_id; remove the synthetic field before the
    -- narrow Jobs identity check.
    v_jobs_args := v_jobs_args - 'scope_id';
    v_jobs_reply := aap_jobs_v1._video_execution_route_step('record_check',v_jobs_args::text);
    IF v_jobs_reply ->> 'ok' IS DISTINCT FROM 'true' THEN
        RETURN aap_inference_routing_v1._video_execution_result(
            NULL, COALESCE(v_jobs_reply ->> 'reason','scope_unavailable')
        );
    END IF;
    v_intent := v_jobs_reply -> 'intent';
    v_result := v_args -> 'result';
    IF pg_catalog.jsonb_typeof(v_result) IS DISTINCT FROM 'object'
       OR pg_catalog.octet_length(v_result::text) > 65536
       OR NOT aap_inference_routing_v1._routing_receipt_safe(v_result) THEN
        RETURN aap_inference_routing_v1._video_execution_result(NULL,'invalid_command');
    END IF;
    IF aap_inference_routing_v1._routing_exact_keys(v_result, ARRAY['reason']) THEN
        v_reason := v_result ->> 'reason';
        IF pg_catalog.jsonb_typeof(v_result -> 'reason') IS DISTINCT FROM 'string'
           OR v_reason NOT IN (
               'invalid_command','pool_unavailable','pool_not_enabled','pool_saturated',
               'generation_mismatch','backend_not_ready','continuity_unverified',
               'management_busy','scope_unavailable','scope_expired','scope_closed',
               'transport_changed','scope_mismatch'
           ) THEN
            RETURN aap_inference_routing_v1._video_execution_result(NULL,'invalid_command');
        END IF;
    ELSIF v_intent ->> 'state' = 'bound' THEN
        v_scope_id := aap_inference_routing_v1._routing_uuid(v_intent ->> 'scope_id');
        v_scope := aap_inference_routing_v1._routing_scope_view(v_scope_id,true);
        IF v_scope IS NULL OR v_result IS DISTINCT FROM v_scope THEN
            RETURN aap_inference_routing_v1._video_execution_result(NULL,'scope_mismatch');
        END IF;
    ELSE
        RETURN aap_inference_routing_v1._video_execution_result(NULL,'scope_mismatch');
    END IF;
    PERFORM pg_catalog.pg_advisory_xact_lock(
        pg_catalog.hashtextextended('aap-routing-command:' || v_request_id::text, 412091)
    );
    SELECT receipt.id,receipt.command_sha256,receipt.operation,receipt.result,
           receipt.creating_xid,receipt.realm
    INTO v_receipt
    FROM aap_inference_routing_v1.command_receipts AS receipt
    WHERE receipt.id = v_request_id FOR UPDATE;
    IF FOUND THEN
        IF v_receipt.command_sha256 IS DISTINCT FROM v_sha
           OR v_receipt.operation IS DISTINCT FROM 'video_acquire'
           OR v_receipt.result IS DISTINCT FROM v_result
           OR v_receipt.realm IS DISTINCT FROM aap_inference_routing_v1._routing_realm() THEN
            RETURN aap_inference_routing_v1._video_execution_result(NULL,'intent_conflict');
        END IF;
    ELSE
        INSERT INTO aap_inference_routing_v1.command_receipts (
            id,command_sha256,operation,result,creating_xid,realm
        ) VALUES (
            v_request_id,v_sha,'video_acquire',v_result,
            pg_catalog.pg_current_xact_id(),aap_inference_routing_v1._routing_realm()
        );
        SELECT v_request_id AS id,v_sha AS command_sha256,'video_acquire'::text AS operation,
               v_result AS result,pg_catalog.pg_current_xact_id() AS creating_xid,
               aap_inference_routing_v1._routing_realm() AS realm
        INTO v_receipt;
    END IF;
    RETURN aap_inference_routing_v1._video_execution_result(pg_catalog.jsonb_build_object(
        'receipt',pg_catalog.jsonb_build_object(
            'request_id',v_request_id,
            'command_sha256',v_receipt.command_sha256,
            'operation',v_receipt.operation,
            'state',CASE WHEN v_receipt.creating_xid = pg_catalog.pg_current_xact_id()
                         THEN 'caller_pending' ELSE 'committed' END,
            'result',v_receipt.result
        )
    ));
EXCEPTION
    WHEN lock_not_available OR serialization_failure OR deadlock_detected THEN
        RETURN aap_inference_routing_v1._video_execution_result(NULL,'execution_busy');
END;
$function$
$restore_definition$),
('aap_jobs_v1._video_execution_secret()', $restore_definition$CREATE OR REPLACE FUNCTION aap_jobs_v1._video_execution_secret()
 RETURNS bytea
 LANGUAGE sql
 STABLE SECURITY DEFINER
 SET search_path TO 'pg_catalog', 'pg_temp'
 SET "TimeZone" TO 'UTC'
 SET "DateStyle" TO 'ISO, YMD'
 SET extra_float_digits TO '3'
AS $function$
    SELECT authority.secret
    FROM aap_jobs_v1.video_execution_authority AS authority
    JOIN pg_catalog.pg_database AS database
      ON database.oid = authority.database_oid
     AND database.datname = authority.database_name
    JOIN LATERAL pg_catalog.pg_control_system() AS control
      ON control.system_identifier = authority.cluster_identifier
    WHERE authority.singleton IS TRUE
      AND database.datname = pg_catalog.current_database()
$function$
$restore_definition$)
ON CONFLICT (signature) DO NOTHING;
