ALTER TABLE public.storage_migration_copy_attempts
    ADD COLUMN IF NOT EXISTS lease_token uuid,
    ADD COLUMN IF NOT EXISTS lease_expires_at timestamp with time zone,
    ADD COLUMN IF NOT EXISTS heartbeat_at timestamp with time zone;
-- aap-statement-break
UPDATE public.storage_migration_copy_attempts
SET started_at = NULL, completed_at = NULL, lease_token = NULL, lease_expires_at = NULL, heartbeat_at = NULL
WHERE status = 'pending'
  AND (started_at IS NOT NULL OR completed_at IS NOT NULL OR lease_token IS NOT NULL OR lease_expires_at IS NOT NULL OR heartbeat_at IS NOT NULL);
-- aap-statement-break
UPDATE public.storage_migration_copy_attempts
SET started_at = COALESCE(started_at, created_at),
    completed_at = NULL,
    lease_token = COALESCE(lease_token, pg_catalog.gen_random_uuid()),
    heartbeat_at = COALESCE(heartbeat_at, started_at, created_at),
    lease_expires_at = COALESCE(lease_expires_at, COALESCE(started_at, created_at) + pg_catalog.make_interval(secs => 180))
WHERE status = 'running';
-- aap-statement-break
UPDATE public.storage_migration_copy_attempts
SET completed_at = COALESCE(completed_at, started_at, created_at),
    lease_token = NULL,
    lease_expires_at = NULL
WHERE status IN ('completed', 'failed', 'cancelled')
  AND (completed_at IS NULL OR lease_token IS NOT NULL OR lease_expires_at IS NOT NULL);
-- aap-statement-break
ALTER TABLE public.storage_migration_copy_attempts
    DROP CONSTRAINT IF EXISTS ck_migration_copy_attempt_lifecycle,
    DROP CONSTRAINT IF EXISTS ck_migration_copy_attempt_lease,
    ADD CONSTRAINT ck_migration_copy_attempt_lifecycle
        CHECK (
            (status = 'pending' AND started_at IS NULL AND completed_at IS NULL)
            OR (status = 'running' AND started_at IS NOT NULL AND completed_at IS NULL)
            OR (status IN ('completed', 'failed', 'cancelled') AND completed_at IS NOT NULL)
        ),
    ADD CONSTRAINT ck_migration_copy_attempt_lease
        CHECK (
            ((lease_token IS NULL) = (lease_expires_at IS NULL))
            AND (status = 'running' OR (lease_token IS NULL AND lease_expires_at IS NULL))
            AND (status <> 'running' OR (lease_token IS NOT NULL AND lease_expires_at IS NOT NULL AND heartbeat_at IS NOT NULL))
        );
-- aap-statement-break
CREATE INDEX IF NOT EXISTS ix_migration_copy_attempt_lease_expires
    ON public.storage_migration_copy_attempts (lease_expires_at)
    WHERE status = 'running';
-- aap-statement-break
ALTER TABLE public.storage_migration_inventories
    ADD COLUMN IF NOT EXISTS lease_token uuid,
    ADD COLUMN IF NOT EXISTS lease_expires_at timestamp with time zone,
    ADD COLUMN IF NOT EXISTS heartbeat_at timestamp with time zone;
-- aap-statement-break
UPDATE public.storage_migration_inventories
SET lease_token = COALESCE(lease_token, pg_catalog.gen_random_uuid()),
    heartbeat_at = COALESCE(heartbeat_at, started_at, created_at),
    lease_expires_at = COALESCE(lease_expires_at, COALESCE(started_at, created_at) + pg_catalog.make_interval(secs => 180))
WHERE status = 'running';
-- aap-statement-break
UPDATE public.storage_migration_inventories
SET lease_token = NULL,
    lease_expires_at = NULL
WHERE status <> 'running'
  AND (lease_token IS NOT NULL OR lease_expires_at IS NOT NULL);
-- aap-statement-break
ALTER TABLE public.storage_migration_inventories
    DROP CONSTRAINT IF EXISTS ck_migration_inventory_lease,
    ADD CONSTRAINT ck_migration_inventory_lease
        CHECK (
            ((lease_token IS NULL) = (lease_expires_at IS NULL))
            AND (status = 'running' OR (lease_token IS NULL AND lease_expires_at IS NULL))
            AND (status <> 'running' OR (lease_token IS NOT NULL AND lease_expires_at IS NOT NULL AND heartbeat_at IS NOT NULL))
        );
-- aap-statement-break
CREATE INDEX IF NOT EXISTS ix_migration_inventory_lease_expires
    ON public.storage_migration_inventories (lease_expires_at)
    WHERE status = 'running';
-- aap-statement-break
CREATE OR REPLACE FUNCTION yoao_assets_v1.claim_migration_copy_attempt(p_copy uuid, p_attempt uuid, p_job uuid, p_task text, p_process jsonb, p_at timestamp with time zone)
 RETURNS boolean
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'pg_catalog', 'pg_temp'
AS $function$
BEGIN
    PERFORM 1 FROM public.storage_migration_copies AS c
    WHERE c.id = p_copy AND c.last_attempt_id = p_attempt FOR UPDATE;
    IF NOT FOUND OR yoao_assets_v1.migration_copy_successor(p_copy) IS NOT NULL
       OR yoao_assets_v1.migration_copy_is_frozen(p_copy) THEN
        RETURN false;
    END IF;
    UPDATE public.storage_migration_copy_attempts AS a
    SET status = 'running', started_at = p_at, process = p_process,
        lease_token = pg_catalog.gen_random_uuid(), heartbeat_at = p_at,
        lease_expires_at = p_at + pg_catalog.make_interval(secs => 180)
    WHERE a.id = p_attempt AND a.copy_id = p_copy AND a.async_job_id = p_job
      AND a.task_id = p_task AND a.status = 'pending' AND a.cancel_requested_at IS NULL;
    RETURN FOUND;
END
$function$;
-- aap-statement-break
CREATE OR REPLACE FUNCTION yoao_assets_v1.settle_migration_copy_process(p_copy uuid, p_attempt uuid, p_task text, p_expected text, p_process jsonb, p_at timestamp with time zone)
 RETURNS boolean
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'pg_catalog', 'pg_temp'
AS $function$
DECLARE
    v_source_id uuid;
    v_target_id uuid;
    v_target_location uuid;
    v_source_location constant uuid := '4fcc68cb-ce7a-5da2-ab39-143a6de6d0f7'::uuid;
    v_operation record;
    v_lease_expires_at timestamp with time zone;
    v_expired boolean;
    v_pid_match boolean;
BEGIN
    SELECT c.target_location_id INTO v_target_location FROM public.storage_migration_copies AS c
    WHERE c.id = p_copy AND c.last_attempt_id = p_attempt FOR UPDATE;
    IF NOT FOUND OR p_expected IS NULL OR p_expected = 'pending' THEN
        RETURN false;
    END IF;
    SELECT a.source_operation_id, a.target_operation_id, a.lease_expires_at
    INTO v_source_id, v_target_id, v_lease_expires_at
    FROM public.storage_migration_copy_attempts AS a
    WHERE a.id = p_attempt AND a.copy_id = p_copy AND a.task_id = p_task
      AND a.status = p_expected
      AND a.process IS NOT DISTINCT FROM p_process
    FOR UPDATE;
    IF NOT FOUND THEN RETURN false; END IF;
    v_expired := (p_expected = 'running' AND v_lease_expires_at IS NOT NULL AND v_lease_expires_at <= p_at);
    v_pid_match := (p_process IS NOT NULL AND p_process->>'pid' IS NOT NULL AND (p_process->>'pid') ~ '^[1-9][0-9]*$');
    IF NOT v_expired AND NOT v_pid_match THEN
        RETURN false;
    END IF;
    FOR v_operation IN
        SELECT o.id, o.location_id, o.purpose, o.node_id FROM public.storage_operations AS o
        WHERE o.id IN (v_source_id, v_target_id) ORDER BY o.id FOR UPDATE
    LOOP
        IF v_operation.location_id IS DISTINCT FROM
               (CASE WHEN v_operation.id = v_source_id THEN v_source_location ELSE v_target_location END)
           OR v_operation.purpose <> 'storage_migration_copy'
           OR (NOT v_expired AND v_operation.node_id IS DISTINCT FROM ('migration:' || (p_process->>'pid'))) THEN
            RETURN false;
        END IF;
    END LOOP;
    DELETE FROM public.storage_operations AS o
    WHERE o.id IN (v_source_id, v_target_id)
      AND o.purpose = 'storage_migration_copy'
      AND (v_expired OR o.node_id = 'migration:' || (p_process->>'pid'))
      AND ((o.id = v_source_id AND o.location_id = v_source_location)
           OR (o.id = v_target_id AND o.location_id = v_target_location));
    IF p_expected = 'running' THEN
        UPDATE public.storage_migration_copy_attempts AS a
        SET status = 'failed', completed_at = p_at,
            error_code = CASE WHEN v_expired THEN 'copy_lease_expired' ELSE 'copy_process_ended' END,
            lease_token = NULL, lease_expires_at = NULL
        WHERE a.id = p_attempt;
    END IF;
    RETURN true;
END
$function$;
-- aap-statement-break
CREATE OR REPLACE FUNCTION yoao_assets_v1.finish_migration_copy_attempt(p_copy uuid, p_attempt uuid, p_job uuid, p_task text, p_expected text, p_status text, p_error text, p_result jsonb, p_at timestamp with time zone)
 RETURNS boolean
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'pg_catalog', 'pg_temp'
AS $function$
DECLARE
    v_prepared boolean;
BEGIN
    SELECT c.baseline_sha256 IS NOT NULL INTO v_prepared FROM public.storage_migration_copies AS c
    WHERE c.id = p_copy AND c.last_attempt_id = p_attempt FOR UPDATE;
    IF NOT FOUND OR p_expected NOT IN ('pending', 'running')
       OR p_status NOT IN ('completed', 'failed', 'cancelled')
       OR (p_status = 'completed' AND (p_expected <> 'running' OR NOT v_prepared))
       OR (p_result IS NOT NULL AND jsonb_typeof(p_result) <> 'object') THEN
        RETURN false;
    END IF;
    UPDATE public.storage_migration_copy_attempts AS a
    SET status = p_status, completed_at = p_at, error_code = p_error,
        lease_token = NULL, lease_expires_at = NULL,
        cancel_requested_at = CASE WHEN p_status = 'cancelled'
            THEN COALESCE(a.cancel_requested_at, p_at) ELSE a.cancel_requested_at END,
        result = CASE WHEN p_result IS NULL THEN a.result ELSE jsonb_build_object(
            'io', p_result->'io', 'attempt_subset_complete', p_result->'attempt_subset_complete',
            'selected_count', p_result->'selected_count', 'selected_verified_count', p_result->'selected_verified_count'
        ) END
    WHERE a.id = p_attempt AND a.copy_id = p_copy AND a.async_job_id = p_job
      AND a.task_id = p_task AND a.status = p_expected
      AND (p_status <> 'completed' OR (a.cancel_requested_at IS NULL
           AND a.source_operation_id IS NOT NULL AND a.target_operation_id IS NOT NULL
           AND NOT EXISTS (SELECT 1 FROM public.storage_operations AS o
                           WHERE o.id IN (a.source_operation_id, a.target_operation_id))));
    IF NOT FOUND THEN RETURN false; END IF;
    UPDATE public.storage_migration_copies SET updated_at = p_at WHERE id = p_copy;
    RETURN true;
END
$function$;
-- aap-statement-break
CREATE OR REPLACE FUNCTION yoao_assets_v1.record_migration_copy_delta(p_copy uuid, p_attempt uuid, p_job uuid, p_task text, p_packed text, p_checksum text, p_at timestamp with time zone)
 RETURNS TABLE(error_code text, changed boolean, sequence integer, completed integer)
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'pg_catalog', 'pg_temp'
AS $function$
DECLARE
    v_size integer;
    v_total_bytes integer;
    v_sequence integer;
    v_summary jsonb;
    v_counts jsonb;
    v_data jsonb;
    v_state text;
    v_previous text;
    v_object text;
    v_old_size integer;
    v_old_digest text;
BEGIN
    SELECT c.delta_bytes, c.delta_sequence, c.summary INTO v_total_bytes, v_sequence, v_summary
    FROM public.storage_migration_copies AS c
    WHERE c.id = p_copy AND c.last_attempt_id = p_attempt AND c.baseline_sha256 IS NOT NULL
    FOR UPDATE;
    IF NOT FOUND THEN
        RETURN QUERY SELECT 'copy_context_changed'::text, false, NULL::integer, NULL::integer;
        RETURN;
    END IF;
    PERFORM 1 FROM public.storage_migration_copy_attempts AS a
    WHERE a.id = p_attempt AND a.copy_id = p_copy AND a.async_job_id = p_job
      AND a.task_id = p_task AND a.operation IN ('run', 'verify') FOR UPDATE;
    IF NOT FOUND THEN
        RETURN QUERY SELECT 'copy_context_changed'::text, false, NULL::integer, NULL::integer;
        RETURN;
    END IF;
    v_size := octet_length(p_packed) + 1;
    IF v_size IS NULL OR v_size > 262144 OR p_checksum IS DISTINCT FROM
       encode(sha256(convert_to(p_packed || chr(10), 'UTF8')), 'hex') THEN
        RETURN QUERY SELECT 'copy_checkpoint_integrity'::text, false, NULL::integer, NULL::integer;
        RETURN;
    END IF;
    v_data := p_packed::jsonb;
    v_state := v_data->>'state';
    v_object := v_data->>'id';
    IF v_state IS NULL OR v_state NOT IN ('verified', 'pending', 'writing', 'uncertain', 'failed', 'skipped')
       OR v_object IS NULL OR v_object !~ '^[0-9a-f]{64}$' THEN
        RETURN QUERY SELECT 'copy_checkpoint_integrity'::text, false, NULL::integer, NULL::integer;
        RETURN;
    END IF;
    SELECT d.size_bytes, d.digest, d.data->>'state' INTO v_old_size, v_old_digest, v_previous
    FROM public.storage_migration_copy_deltas AS d WHERE d.copy_id = p_copy AND d.object_id = v_object;
    IF NOT FOUND THEN v_previous := 'pending'; END IF;
    v_total_bytes := v_total_bytes + v_size - COALESCE(v_old_size, 0);
    IF v_total_bytes > 268435456 THEN
        RETURN QUERY SELECT 'copy_delta_budget'::text, false, NULL::integer, NULL::integer;
        RETURN;
    END IF;
    v_counts := v_summary->'counts';
    IF jsonb_typeof(v_counts) IS DISTINCT FROM 'object' OR v_previous IS NULL
       OR NOT (v_counts ? v_previous)
       OR NOT (v_counts ?& ARRAY['verified', 'pending', 'writing', 'uncertain', 'failed', 'skipped']) THEN
        RETURN QUERY SELECT 'copy_checkpoint_integrity'::text, false, NULL::integer, NULL::integer;
        RETURN;
    END IF;
    v_counts := jsonb_set(v_counts, ARRAY[v_previous], to_jsonb((v_counts->>v_previous)::integer - 1));
    v_counts := jsonb_set(v_counts, ARRAY[v_state], to_jsonb((v_counts->>v_state)::integer + 1));
    IF EXISTS (SELECT 1 FROM jsonb_each_text(v_counts) AS n WHERE n.value::integer < 0) THEN
        RETURN QUERY SELECT 'copy_checkpoint_integrity'::text, false, NULL::integer, NULL::integer;
        RETURN;
    END IF;
    v_summary := jsonb_set(v_summary, '{counts}', v_counts) || jsonb_build_object(
        'copy_subset_complete', (v_counts->>'pending')::integer = 0
            AND (v_counts->>'writing')::integer = 0 AND (v_counts->>'uncertain')::integer = 0
            AND (v_counts->>'failed')::integer = 0
    );
    v_sequence := v_sequence + 1;
    INSERT INTO public.storage_migration_copy_deltas AS d (copy_id, object_id, sequence, data, digest, size_bytes)
    VALUES (p_copy, v_object, v_sequence, v_data, p_checksum, v_size)
    ON CONFLICT (copy_id, object_id) DO UPDATE
    SET sequence = EXCLUDED.sequence, data = EXCLUDED.data, digest = EXCLUDED.digest,
        size_bytes = EXCLUDED.size_bytes;
    UPDATE public.storage_migration_copies AS c
    SET summary = v_summary, delta_bytes = v_total_bytes, delta_sequence = v_sequence, updated_at = p_at
    WHERE c.id = p_copy;
    PERFORM yoao_assets_v1._migration_checkpoint_changed(p_copy);
    RETURN QUERY SELECT NULL::text, v_old_digest IS DISTINCT FROM p_checksum, v_sequence,
                        (v_counts->>'verified')::integer + (v_counts->>'skipped')::integer;
END
$function$;
-- aap-statement-break
CREATE OR REPLACE FUNCTION yoao_assets_v1.claim_migration_inventory(p_job_id uuid, p_task_id text, p_started_at timestamp with time zone)
 RETURNS boolean
 LANGUAGE sql
 SECURITY DEFINER
 SET search_path TO 'pg_catalog', 'pg_temp'
AS $function$
    WITH claimed AS (
        UPDATE public.storage_migration_inventories i SET status = 'running', started_at = p_started_at,
            lease_token = pg_catalog.gen_random_uuid(), heartbeat_at = p_started_at,
            lease_expires_at = p_started_at + pg_catalog.make_interval(secs => 180)
        WHERE i.async_job_id = p_job_id AND i.task_id = p_task_id AND i.status = 'pending'
          AND i.cancel_requested_at IS NULL
        RETURNING 1
    )
    SELECT EXISTS (SELECT 1 FROM claimed)
$function$;
-- aap-statement-break
CREATE OR REPLACE FUNCTION yoao_assets_v1.end_migration_inventory(p_job_id uuid, p_task_id text, p_expected_status text, p_status text, p_completed_at timestamp with time zone, p_error_code text)
 RETURNS boolean
 LANGUAGE sql
 SECURITY DEFINER
 SET search_path TO 'pg_catalog', 'pg_temp'
AS $function$
    WITH ended AS (
        UPDATE public.storage_migration_inventories i
        SET status = p_status, completed_at = p_completed_at, error_code = p_error_code,
            lease_token = NULL, lease_expires_at = NULL,
            cancel_requested_at = CASE WHEN p_status = 'cancelled'
                THEN COALESCE(i.cancel_requested_at, p_completed_at) ELSE i.cancel_requested_at END
        WHERE i.async_job_id = p_job_id AND i.task_id = p_task_id AND i.status = p_expected_status
          AND i.status IN ('pending', 'running') AND p_status IN ('cancelled', 'failed')
          AND ((p_status = 'cancelled' AND p_error_code IS NULL) OR
               (p_status = 'failed' AND p_error_code ~ '^[a-z][a-z0-9_]{0,79}$'))
        RETURNING 1
    )
    SELECT EXISTS (SELECT 1 FROM ended)
$function$;
-- aap-statement-break
CREATE OR REPLACE FUNCTION yoao_assets_v1.seal_migration_inventory(p_job_id uuid, p_task_id text, p_completed_at timestamp with time zone, p_report bytea, p_sha256 text, p_complete boolean, p_counts jsonb, p_error_code text)
 RETURNS boolean
 LANGUAGE sql
 SECURITY DEFINER
 SET search_path TO 'pg_catalog', 'pg_temp'
AS $function$
    WITH sealed AS (
        UPDATE public.storage_migration_inventories i
        SET status = CASE WHEN p_complete THEN 'completed' ELSE 'failed' END,
            completed_at = p_completed_at, error_code = p_error_code,
            lease_token = NULL, lease_expires_at = NULL,
            report = p_report, report_sha256 = p_sha256, report_size_bytes = pg_catalog.octet_length(p_report),
            complete = p_complete, counts = p_counts
        WHERE i.async_job_id = p_job_id AND i.task_id = p_task_id AND i.status = 'running'
          AND i.operation_id IS NOT NULL AND i.cancel_requested_at IS NULL
          AND NOT EXISTS (SELECT 1 FROM public.storage_operations o WHERE o.id = i.operation_id)
          AND pg_catalog.octet_length(p_report) BETWEEN 1 AND 33554432
          AND p_sha256 ~ '^[a-f0-9]{64}$' AND pg_catalog.jsonb_typeof(p_counts) = 'object'
          AND ((p_complete AND p_error_code IS NULL) OR (NOT p_complete AND p_error_code = 'inventory_incomplete'))
        RETURNING 1
    )
    SELECT EXISTS (SELECT 1 FROM sealed)
$function$;
-- aap-statement-break
CREATE OR REPLACE FUNCTION yoao_assets_v1.read_migration_copy_attempt_lease(p_attempt uuid)
 RETURNS TABLE(lease_token uuid, lease_expires_at timestamp with time zone, heartbeat_at timestamp with time zone)
 LANGUAGE sql
 STABLE SECURITY DEFINER
 SET search_path TO 'pg_catalog', 'pg_temp'
AS $function$
    SELECT a.lease_token, a.lease_expires_at, a.heartbeat_at
    FROM public.storage_migration_copy_attempts AS a
    WHERE a.id = p_attempt
$function$;
-- aap-statement-break
REVOKE ALL ON FUNCTION yoao_assets_v1.read_migration_copy_attempt_lease(uuid) FROM PUBLIC;
-- aap-statement-break
CREATE OR REPLACE FUNCTION yoao_assets_v1.renew_migration_copy_attempt_lease(
    p_copy uuid, p_attempt uuid, p_task text, p_lease_token uuid,
    p_at timestamp with time zone, p_ttl_seconds integer
)
 RETURNS boolean
 LANGUAGE sql
 SECURITY DEFINER
 SET search_path TO 'pg_catalog', 'pg_temp'
AS $function$
    WITH renewed AS (
        UPDATE public.storage_migration_copy_attempts AS a
        SET heartbeat_at = p_at,
            lease_expires_at = p_at + pg_catalog.make_interval(secs => p_ttl_seconds)
        WHERE a.id = p_attempt AND a.copy_id = p_copy AND a.task_id = p_task
          AND a.status = 'running' AND a.lease_token = p_lease_token
          AND a.lease_expires_at > p_at AND p_ttl_seconds BETWEEN 15 AND 3600
        RETURNING 1
    )
    SELECT EXISTS (SELECT 1 FROM renewed)
$function$;
-- aap-statement-break
REVOKE ALL ON FUNCTION yoao_assets_v1.renew_migration_copy_attempt_lease(uuid,uuid,text,uuid,timestamptz,integer) FROM PUBLIC;
-- aap-statement-break
CREATE OR REPLACE FUNCTION yoao_assets_v1.record_migration_copy_delta_leased(
    p_copy uuid, p_attempt uuid, p_job uuid, p_task text, p_lease_token uuid,
    p_packed text, p_checksum text, p_at timestamp with time zone
)
 RETURNS TABLE(error_code text, changed boolean, sequence integer, completed integer)
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'pg_catalog', 'pg_temp'
AS $function$
BEGIN
    IF p_lease_token IS NULL THEN
        RETURN QUERY SELECT 'copy_lease_expired'::text, false, NULL::integer, NULL::integer;
        RETURN;
    END IF;
    PERFORM 1 FROM public.storage_migration_copy_attempts AS a
    WHERE a.id = p_attempt AND a.copy_id = p_copy AND a.async_job_id = p_job
      AND a.task_id = p_task AND a.status = 'running'
      AND a.lease_token = p_lease_token AND a.lease_expires_at > p_at
    FOR UPDATE;
    IF NOT FOUND THEN
        RETURN QUERY SELECT 'copy_lease_expired'::text, false, NULL::integer, NULL::integer;
        RETURN;
    END IF;
    RETURN QUERY
    SELECT * FROM yoao_assets_v1.record_migration_copy_delta(
        p_copy, p_attempt, p_job, p_task, p_packed, p_checksum, p_at
    );
END
$function$;
-- aap-statement-break
REVOKE ALL ON FUNCTION yoao_assets_v1.record_migration_copy_delta_leased(uuid,uuid,uuid,text,uuid,text,text,timestamptz) FROM PUBLIC;
-- aap-statement-break
CREATE OR REPLACE FUNCTION yoao_assets_v1.reap_expired_migration_copy_attempts(
    p_at timestamp with time zone, p_limit integer
)
 RETURNS TABLE(copy_id uuid, attempt_id uuid, async_job_id uuid)
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'pg_catalog', 'pg_temp'
AS $function$
DECLARE
    v_row record;
    v_source_location constant uuid := '4fcc68cb-ce7a-5da2-ab39-143a6de6d0f7'::uuid;
    v_target_location uuid;
BEGIN
    FOR v_row IN
        SELECT a.id, a.copy_id, a.async_job_id, a.source_operation_id, a.target_operation_id
        FROM public.storage_migration_copy_attempts AS a
        WHERE a.status = 'running' AND a.lease_expires_at <= p_at
        ORDER BY a.lease_expires_at, a.id
        FOR UPDATE SKIP LOCKED
        LIMIT GREATEST(1, LEAST(COALESCE(p_limit, 20), 200))
    LOOP
        SELECT c.target_location_id INTO v_target_location
        FROM public.storage_migration_copies AS c
        WHERE c.id = v_row.copy_id
        FOR UPDATE;
        IF NOT FOUND THEN
            CONTINUE;
        END IF;
        DELETE FROM public.storage_operations AS o
        WHERE o.id IN (v_row.source_operation_id, v_row.target_operation_id)
          AND o.purpose = 'storage_migration_copy'
          AND ((o.id = v_row.source_operation_id AND o.location_id = v_source_location)
               OR (o.id = v_row.target_operation_id AND o.location_id = v_target_location));
        UPDATE public.storage_migration_copy_attempts AS a
        SET status = 'failed', completed_at = p_at, error_code = 'copy_lease_expired',
            lease_token = NULL, lease_expires_at = NULL
        WHERE a.id = v_row.id;
        UPDATE public.storage_migration_copies AS c
        SET updated_at = p_at
        WHERE c.id = v_row.copy_id;
        copy_id := v_row.copy_id;
        attempt_id := v_row.id;
        async_job_id := v_row.async_job_id;
        RETURN NEXT;
    END LOOP;
END
$function$;
-- aap-statement-break
REVOKE ALL ON FUNCTION yoao_assets_v1.reap_expired_migration_copy_attempts(timestamptz,integer) FROM PUBLIC;
-- aap-statement-break
CREATE OR REPLACE FUNCTION yoao_assets_v1.read_migration_inventory_lease(p_job_id uuid)
 RETURNS TABLE(lease_token uuid, lease_expires_at timestamp with time zone, heartbeat_at timestamp with time zone)
 LANGUAGE sql
 STABLE SECURITY DEFINER
 SET search_path TO 'pg_catalog', 'pg_temp'
AS $function$
    SELECT i.lease_token, i.lease_expires_at, i.heartbeat_at
    FROM public.storage_migration_inventories AS i
    WHERE i.async_job_id = p_job_id
$function$;
-- aap-statement-break
REVOKE ALL ON FUNCTION yoao_assets_v1.read_migration_inventory_lease(uuid) FROM PUBLIC;
-- aap-statement-break
CREATE OR REPLACE FUNCTION yoao_assets_v1.renew_migration_inventory_lease(
    p_job_id uuid, p_task_id text, p_lease_token uuid,
    p_at timestamp with time zone, p_ttl_seconds integer
)
 RETURNS boolean
 LANGUAGE sql
 SECURITY DEFINER
 SET search_path TO 'pg_catalog', 'pg_temp'
AS $function$
    WITH renewed AS (
        UPDATE public.storage_migration_inventories AS i
        SET heartbeat_at = p_at,
            lease_expires_at = p_at + pg_catalog.make_interval(secs => p_ttl_seconds)
        WHERE i.async_job_id = p_job_id AND i.task_id = p_task_id
          AND i.status = 'running' AND i.lease_token = p_lease_token
          AND i.lease_expires_at > p_at AND p_ttl_seconds BETWEEN 15 AND 3600
        RETURNING 1
    )
    SELECT EXISTS (SELECT 1 FROM renewed)
$function$;
-- aap-statement-break
REVOKE ALL ON FUNCTION yoao_assets_v1.renew_migration_inventory_lease(uuid,text,uuid,timestamptz,integer) FROM PUBLIC;
-- aap-statement-break
CREATE OR REPLACE FUNCTION yoao_assets_v1.reap_expired_migration_inventories(
    p_at timestamp with time zone, p_limit integer
)
 RETURNS TABLE(async_job_id uuid)
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'pg_catalog', 'pg_temp'
AS $function$
DECLARE
    v_row record;
BEGIN
    FOR v_row IN
        SELECT i.async_job_id, i.operation_id, i.source_location_id
        FROM public.storage_migration_inventories AS i
        WHERE i.status = 'running' AND i.lease_expires_at <= p_at
        ORDER BY i.lease_expires_at, i.async_job_id
        FOR UPDATE SKIP LOCKED
        LIMIT GREATEST(1, LEAST(COALESCE(p_limit, 20), 200))
    LOOP
        IF v_row.operation_id IS NOT NULL THEN
            DELETE FROM public.storage_operations AS o
            WHERE o.id = v_row.operation_id
              AND o.location_id = v_row.source_location_id
              AND o.purpose = 'storage_migration_inventory';
        END IF;
        UPDATE public.storage_migration_inventories AS i
        SET status = 'failed', completed_at = p_at, error_code = 'inventory_lease_expired',
            lease_token = NULL, lease_expires_at = NULL
        WHERE i.async_job_id = v_row.async_job_id;
        async_job_id := v_row.async_job_id;
        RETURN NEXT;
    END LOOP;
END
$function$;
-- aap-statement-break
REVOKE ALL ON FUNCTION yoao_assets_v1.reap_expired_migration_inventories(timestamptz,integer) FROM PUBLIC;
