ALTER TABLE public.async_jobs
    ADD COLUMN IF NOT EXISTS cancel_requested_at timestamp with time zone;
-- aap-statement-break
UPDATE public.async_jobs
SET status = 'failed'
WHERE status NOT IN ('pending', 'running', 'completed', 'failed', 'cancelled');
-- aap-statement-break
UPDATE public.async_jobs
SET progress_pct = GREATEST(0, LEAST(100, progress_pct))
WHERE progress_pct < 0 OR progress_pct > 100;
-- aap-statement-break
UPDATE public.async_jobs
SET completed_at = NULL
WHERE status IN ('pending', 'running') AND completed_at IS NOT NULL;
-- aap-statement-break
UPDATE public.async_jobs
SET started_at = COALESCE(started_at, updated_at, created_at)
WHERE status = 'running' AND started_at IS NULL;
-- aap-statement-break
UPDATE public.async_jobs
SET completed_at = COALESCE(completed_at, updated_at, created_at)
WHERE status IN ('completed', 'failed', 'cancelled') AND completed_at IS NULL;
-- aap-statement-break
UPDATE public.async_jobs
SET cancel_requested_at = COALESCE(
    cancel_requested_at,
    CASE
        WHEN pg_catalog.jsonb_typeof(payload -> 'cancel_requested_at') = 'string'
             AND (payload ->> 'cancel_requested_at') ~ '^[0-9]{4}-[0-9]{2}-[0-9]{2}[T ]'
        THEN (payload ->> 'cancel_requested_at')::timestamp with time zone
        ELSE NULL
    END,
    updated_at,
    created_at
)
WHERE cancel_requested_at IS NULL
  AND COALESCE((payload -> 'cancel_requested') = 'true'::jsonb, false);
-- aap-statement-break
ALTER TABLE public.async_jobs
    DROP CONSTRAINT IF EXISTS ck_async_jobs_status,
    DROP CONSTRAINT IF EXISTS ck_async_jobs_progress_pct,
    DROP CONSTRAINT IF EXISTS ck_async_jobs_lifecycle_timestamps,
    ADD CONSTRAINT ck_async_jobs_status
        CHECK (status IN ('pending', 'running', 'completed', 'failed', 'cancelled')),
    ADD CONSTRAINT ck_async_jobs_progress_pct
        CHECK (progress_pct BETWEEN 0 AND 100),
    ADD CONSTRAINT ck_async_jobs_lifecycle_timestamps
        CHECK (
            (status = 'pending' AND completed_at IS NULL)
            OR (status = 'running' AND started_at IS NOT NULL AND completed_at IS NULL)
            OR (status IN ('completed', 'failed', 'cancelled') AND completed_at IS NOT NULL)
        );
-- aap-statement-break
UPDATE public.mask_repair_batches
SET completed_at = NULL, rolled_back_at = NULL
WHERE status IN ('planned', 'pending', 'running')
  AND (completed_at IS NOT NULL OR rolled_back_at IS NOT NULL);
-- aap-statement-break
UPDATE public.mask_repair_batches
SET completed_at = COALESCE(completed_at, updated_at, created_at),
    rolled_back_at = NULL
WHERE status IN ('completed', 'partial', 'failed', 'cancelled', 'rolling_back', 'rollback_failed')
  AND (completed_at IS NULL OR rolled_back_at IS NOT NULL);
-- aap-statement-break
UPDATE public.mask_repair_batches
SET completed_at = COALESCE(completed_at, rolled_back_at, updated_at, created_at),
    rolled_back_at = COALESCE(rolled_back_at, updated_at, created_at)
WHERE status = 'rolled_back'
  AND (completed_at IS NULL OR rolled_back_at IS NULL);
-- aap-statement-break
ALTER TABLE public.mask_repair_batches
    DROP CONSTRAINT IF EXISTS ck_mask_repair_batches_lifecycle,
    ADD CONSTRAINT ck_mask_repair_batches_lifecycle
        CHECK (
            (status IN ('planned', 'pending', 'running') AND completed_at IS NULL AND rolled_back_at IS NULL)
            OR (status IN ('completed', 'partial', 'failed', 'cancelled', 'rolling_back', 'rollback_failed') AND completed_at IS NOT NULL AND rolled_back_at IS NULL)
            OR (status = 'rolled_back' AND completed_at IS NOT NULL AND rolled_back_at IS NOT NULL)
        );
-- aap-statement-break
UPDATE public.mask_format_imports
SET completed_at = NULL
WHERE status IN ('staged', 'pending', 'running') AND completed_at IS NOT NULL;
-- aap-statement-break
UPDATE public.mask_format_imports
SET completed_at = COALESCE(completed_at, updated_at, created_at)
WHERE status IN ('partial', 'completed', 'failed', 'cancelled') AND completed_at IS NULL;
-- aap-statement-break
ALTER TABLE public.mask_format_imports
    DROP CONSTRAINT IF EXISTS ck_mask_format_imports_lifecycle,
    ADD CONSTRAINT ck_mask_format_imports_lifecycle
        CHECK (
            (status IN ('staged', 'pending', 'running') AND completed_at IS NULL)
            OR (status IN ('partial', 'completed', 'failed', 'cancelled') AND completed_at IS NOT NULL)
        );
-- aap-statement-break
CREATE OR REPLACE FUNCTION yoao_jobs_v1.apply_lifecycle(p_job_id uuid, p_change jsonb)
 RETURNS TABLE(applied boolean, updated_at timestamp with time zone)
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'pg_catalog', 'pg_temp'
AS $function$
DECLARE
    v_changed_fields text[] := ARRAY[]::text[];
    v_written_fields text[];
    v_expected_fields text[];
    v_field text;
    v_operation text;
    v_reads jsonb;
    v_values jsonb;
    v_arguments jsonb;
    v_command jsonb;
    v_lifecycle_values jsonb := '{}'::jsonb;
    v_patch jsonb;
    v_set_clause text := '';
    v_expression text;
    v_status text;
    v_error text;
    v_invoker text;
    v_updated_at_override_present boolean;
    v_updated_at_override timestamp with time zone;
    v_row_updated_at timestamp with time zone;
    v_row_count bigint;
    v_pct_valid boolean;
    v_pct_numeric numeric;
    v_pct_integer integer;
    v_extra_truthy boolean;
    v_allowed_statuses text[];
    v_keys_count bigint;
    v_current public.async_jobs%ROWTYPE;
    v_sim_status text;
    v_cas_rejected boolean := false;
    v_has_lifecycle_commands boolean := false;
    v_payload_merge jsonb := '{}'::jsonb;
    v_use_payload_merge boolean := false;
    v_set_cancel_requested_at boolean := false;
    v_cancel_requested_at timestamp with time zone;
    v_preserve_cancel jsonb;
    v_target_status text;
BEGIN
    IF p_job_id IS NULL
       OR NOT yoao_jobs_v1._jobs_lifecycle_has_keys(
           p_change,
           ARRAY[
               'schema',
               'commands',
               'projection_changes',
               'changed_fields',
               'updated_at_override_present',
               'updated_at_override',
               'legacy_changes'
           ]
       )
       OR p_change ->> 'schema' <> 'aap-jobs-lifecycle/v1'
       OR pg_catalog.jsonb_typeof(p_change -> 'commands') IS DISTINCT FROM 'array'
       OR pg_catalog.jsonb_typeof(p_change -> 'projection_changes')
            IS DISTINCT FROM 'object'
       OR pg_catalog.jsonb_typeof(p_change -> 'changed_fields')
            IS DISTINCT FROM 'array'
       OR pg_catalog.jsonb_typeof(p_change -> 'updated_at_override_present')
            IS DISTINCT FROM 'boolean'
       OR pg_catalog.jsonb_typeof(p_change -> 'legacy_changes')
            IS DISTINCT FROM 'object' THEN
        RAISE EXCEPTION USING
            ERRCODE = '22023',
            MESSAGE = 'invalid_jobs_lifecycle_request';
    END IF;

    IF EXISTS (
        SELECT 1
        FROM pg_catalog.jsonb_object_keys(p_change -> 'projection_changes') AS keys(key)
        WHERE keys.key NOT IN ('payload', 'result')
    ) OR EXISTS (
        SELECT 1
        FROM pg_catalog.jsonb_object_keys(p_change -> 'legacy_changes') AS keys(key)
        WHERE keys.key NOT IN (
            'id', 'kind', 'project_id', 'retained_project_id', 'user_id',
            'status', 'progress_pct', 'payload', 'result', 'error_message',
            'celery_task_id', 'started_at', 'completed_at', 'created_at', 'updated_at'
        )
    ) THEN
        RAISE EXCEPTION USING
            ERRCODE = '22023',
            MESSAGE = 'invalid_jobs_lifecycle_request';
    END IF;

    IF EXISTS (
        SELECT 1
        FROM pg_catalog.jsonb_array_elements(p_change -> 'changed_fields') AS fields(value)
        WHERE pg_catalog.jsonb_typeof(fields.value) IS DISTINCT FROM 'string'
           OR fields.value #>> '{}' NOT IN (
               'id', 'kind', 'project_id', 'retained_project_id', 'user_id',
               'status', 'progress_pct', 'payload', 'result', 'error_message',
               'celery_task_id', 'started_at', 'completed_at', 'created_at', 'updated_at'
           )
    ) THEN
        RAISE EXCEPTION USING
            ERRCODE = '22023',
            MESSAGE = 'invalid_jobs_lifecycle_request';
    END IF;

    SELECT COALESCE(
        pg_catalog.array_agg(fields.value #>> '{}' ORDER BY fields.ordinality),
        ARRAY[]::text[]
    )
    INTO v_changed_fields
    FROM pg_catalog.jsonb_array_elements(p_change -> 'changed_fields')
        WITH ORDINALITY AS fields(value, ordinality);

    SELECT pg_catalog.count(*) INTO v_keys_count
    FROM pg_catalog.unnest(v_changed_fields) AS fields(value);
    IF v_keys_count <> (
        SELECT pg_catalog.count(DISTINCT fields.value)
        FROM pg_catalog.unnest(v_changed_fields) AS fields(value)
    ) THEN
        RAISE EXCEPTION USING
            ERRCODE = '22023',
            MESSAGE = 'duplicate_jobs_lifecycle_field';
    END IF;

    v_updated_at_override_present :=
        p_change -> 'updated_at_override_present' = 'true'::pg_catalog.jsonb;
    IF v_updated_at_override_present THEN
        IF NOT ('updated_at' = ANY(v_changed_fields))
           OR pg_catalog.jsonb_typeof(p_change -> 'updated_at_override')
                NOT IN ('string', 'null') THEN
            RAISE EXCEPTION USING
                ERRCODE = '22023',
                MESSAGE = 'invalid_jobs_lifecycle_request';
        END IF;
        v_updated_at_override := (
            pg_catalog.jsonb_populate_record(
                NULL::public.async_jobs,
                pg_catalog.jsonb_build_object(
                    'updated_at', p_change -> 'updated_at_override'
                )
            )
        ).updated_at;
    ELSIF 'updated_at' = ANY(v_changed_fields)
       OR p_change -> 'updated_at_override' IS DISTINCT FROM 'null'::pg_catalog.jsonb THEN
        RAISE EXCEPTION USING
            ERRCODE = '22023',
            MESSAGE = 'invalid_jobs_lifecycle_request';
    END IF;

    IF (p_change -> 'legacy_changes') ? 'updated_at'
       AND (
           NOT v_updated_at_override_present
           OR (p_change -> 'legacy_changes' -> 'updated_at')
                IS DISTINCT FROM p_change -> 'updated_at_override'
       ) THEN
        RAISE EXCEPTION USING
            ERRCODE = '22023',
            MESSAGE = 'invalid_jobs_lifecycle_request';
    END IF;

    SELECT job.*
    INTO v_current
    FROM public.async_jobs AS job
    WHERE job.id = p_job_id
    FOR UPDATE;
    IF NOT FOUND THEN
        RETURN QUERY SELECT false, NULL::timestamp with time zone;
        RETURN;
    END IF;
    v_sim_status := v_current.status;

    FOR v_command IN
        SELECT command.value
        FROM pg_catalog.jsonb_array_elements(p_change -> 'commands') AS command(value)
    LOOP
        IF NOT yoao_jobs_v1._jobs_lifecycle_has_keys(
               v_command,
               ARRAY['operation', 'reads', 'values', 'written_fields', 'arguments']
           )
           OR pg_catalog.jsonb_typeof(v_command -> 'operation')
                IS DISTINCT FROM 'string'
           OR pg_catalog.jsonb_typeof(v_command -> 'reads') IS DISTINCT FROM 'object'
           OR pg_catalog.jsonb_typeof(v_command -> 'values') IS DISTINCT FROM 'object'
           OR pg_catalog.jsonb_typeof(v_command -> 'written_fields')
                IS DISTINCT FROM 'array'
           OR pg_catalog.jsonb_typeof(v_command -> 'arguments')
                IS DISTINCT FROM 'object' THEN
            RAISE EXCEPTION USING
                ERRCODE = '22023',
                MESSAGE = 'invalid_jobs_lifecycle_command';
        END IF;

        v_operation := v_command ->> 'operation';
        v_reads := v_command -> 'reads';
        v_values := v_command -> 'values';
        v_arguments := v_command -> 'arguments';

        IF EXISTS (
            SELECT 1
            FROM pg_catalog.jsonb_object_keys(v_reads) AS keys(key)
            WHERE keys.key NOT IN (
                'status', 'payload', 'celery_task_id', 'result', 'progress_pct',
                'error_message', 'started_at', 'completed_at', 'created_at',
                'updated_at', 'kind', 'id', 'project_id', 'retained_project_id',
                'user_id'
            )
        ) OR EXISTS (
            SELECT 1
            FROM pg_catalog.jsonb_object_keys(v_values) AS keys(key)
            WHERE keys.key NOT IN (
                'status', 'payload', 'celery_task_id', 'result', 'progress_pct',
                'error_message', 'started_at', 'completed_at', 'created_at',
                'updated_at', 'kind', 'id', 'project_id', 'retained_project_id',
                'user_id'
            )
        ) OR EXISTS (
            SELECT 1
            FROM pg_catalog.jsonb_array_elements(v_command -> 'written_fields') AS fields(value)
            WHERE pg_catalog.jsonb_typeof(fields.value) IS DISTINCT FROM 'string'
               OR fields.value #>> '{}' NOT IN (
                   'id', 'kind', 'project_id', 'retained_project_id', 'user_id',
                   'status', 'progress_pct', 'payload', 'result', 'error_message',
                   'celery_task_id', 'started_at', 'completed_at', 'created_at', 'updated_at'
               )
        ) THEN
            RAISE EXCEPTION USING
                ERRCODE = '22023',
                MESSAGE = 'invalid_jobs_lifecycle_command';
        END IF;

        SELECT COALESCE(
            pg_catalog.array_agg(fields.value #>> '{}' ORDER BY fields.ordinality),
            ARRAY[]::text[]
        )
        INTO v_written_fields
        FROM pg_catalog.jsonb_array_elements(v_command -> 'written_fields')
            WITH ORDINALITY AS fields(value, ordinality);

        IF pg_catalog.cardinality(v_written_fields) <> (
            SELECT pg_catalog.count(DISTINCT fields.value)
            FROM pg_catalog.unnest(v_written_fields) AS fields(value)
        ) OR (
            SELECT pg_catalog.count(*)
            FROM pg_catalog.jsonb_object_keys(v_values)
        ) <> pg_catalog.cardinality(v_written_fields)
           OR EXISTS (
               SELECT 1
               FROM pg_catalog.jsonb_object_keys(v_values) AS keys(key)
               WHERE NOT (keys.key = ANY(v_written_fields))
           )
           OR EXISTS (
               SELECT 1
               FROM pg_catalog.unnest(v_written_fields) AS fields(value)
               WHERE NOT (v_values ? fields.value)
           ) THEN
            RAISE EXCEPTION USING
                ERRCODE = '22023',
                MESSAGE = 'invalid_jobs_lifecycle_command';
        END IF;

        v_expected_fields := ARRAY[]::text[];
        CASE v_operation
            WHEN 'mark_running' THEN
                IF NOT yoao_jobs_v1._jobs_lifecycle_has_keys(
                       v_arguments, ARRAY['celery_task_id']
                   )
                   OR pg_catalog.jsonb_typeof(v_arguments -> 'celery_task_id')
                        NOT IN ('string', 'null')
                   OR NOT (v_reads ? 'status')
                   OR pg_catalog.jsonb_typeof(v_reads -> 'status')
                        IS DISTINCT FROM 'string' THEN
                    RAISE EXCEPTION USING
                        ERRCODE = '22023',
                        MESSAGE = 'invalid_jobs_lifecycle_command';
                END IF;
                v_status := v_reads ->> 'status';
                IF v_status = 'pending' THEN
                    v_expected_fields := ARRAY['status', 'started_at'];
                END IF;
                IF yoao_jobs_v1._jobs_lifecycle_is_truthy(
                       v_arguments -> 'celery_task_id'
                   ) THEN
                    IF NOT yoao_jobs_v1._jobs_lifecycle_has_keys(
                           v_reads, ARRAY['status', 'celery_task_id']
                       )
                       OR pg_catalog.jsonb_typeof(v_reads -> 'celery_task_id')
                            NOT IN ('string', 'null') THEN
                        RAISE EXCEPTION USING
                            ERRCODE = '22023',
                            MESSAGE = 'invalid_jobs_lifecycle_command';
                    END IF;
                    IF NOT yoao_jobs_v1._jobs_lifecycle_is_truthy(
                           v_reads -> 'celery_task_id'
                       ) THEN
                        v_expected_fields := pg_catalog.array_append(
                            v_expected_fields, 'celery_task_id'
                        );
                    END IF;
                ELSIF NOT yoao_jobs_v1._jobs_lifecycle_has_keys(
                    v_reads, ARRAY['status']
                ) THEN
                    RAISE EXCEPTION USING
                        ERRCODE = '22023',
                        MESSAGE = 'invalid_jobs_lifecycle_command';
                END IF;
                IF 'status' = ANY(v_written_fields)
                   AND v_values -> 'status' IS DISTINCT FROM '"running"'::pg_catalog.jsonb THEN
                    RAISE EXCEPTION USING
                        ERRCODE = '22023',
                        MESSAGE = 'invalid_jobs_lifecycle_command';
                END IF;
                IF 'started_at' = ANY(v_written_fields)
                   AND pg_catalog.jsonb_typeof(v_values -> 'started_at')
                        IS DISTINCT FROM 'string' THEN
                    RAISE EXCEPTION USING
                        ERRCODE = '22023',
                        MESSAGE = 'invalid_jobs_lifecycle_command';
                END IF;
                IF 'celery_task_id' = ANY(v_written_fields)
                   AND v_values -> 'celery_task_id'
                        IS DISTINCT FROM v_arguments -> 'celery_task_id' THEN
                    RAISE EXCEPTION USING
                        ERRCODE = '22023',
                        MESSAGE = 'invalid_jobs_lifecycle_command';
                END IF;

            WHEN 'bind_execution_id' THEN
                IF NOT yoao_jobs_v1._jobs_lifecycle_has_keys(
                       v_arguments, ARRAY['execution_id']
                   )
                   OR pg_catalog.jsonb_typeof(v_arguments -> 'execution_id')
                        NOT IN ('string', 'null')
                   OR pg_catalog.jsonb_typeof(v_reads) IS DISTINCT FROM 'object' THEN
                    RAISE EXCEPTION USING
                        ERRCODE = '22023',
                        MESSAGE = 'invalid_jobs_lifecycle_command';
                END IF;
                IF EXISTS (SELECT 1 FROM pg_catalog.jsonb_object_keys(v_reads)) THEN
                    RAISE EXCEPTION USING
                        ERRCODE = '22023',
                        MESSAGE = 'invalid_jobs_lifecycle_command';
                END IF;
                v_expected_fields := ARRAY['celery_task_id'];
                IF 'celery_task_id' = ANY(v_written_fields)
                   AND v_values -> 'celery_task_id'
                        IS DISTINCT FROM v_arguments -> 'execution_id' THEN
                    RAISE EXCEPTION USING
                        ERRCODE = '22023',
                        MESSAGE = 'invalid_jobs_lifecycle_command';
                END IF;

            WHEN 'update_payload' THEN
                IF NOT yoao_jobs_v1._jobs_lifecycle_has_keys(
                       v_arguments, ARRAY['updates']
                   )
                   OR NOT yoao_jobs_v1._jobs_lifecycle_has_keys(
                       v_reads, ARRAY['payload']
                   ) THEN
                    RAISE EXCEPTION USING
                        ERRCODE = '22023',
                        MESSAGE = 'invalid_jobs_lifecycle_command';
                END IF;
                v_expected_fields := ARRAY['payload'];
                IF 'payload' = ANY(v_written_fields)
                   AND pg_catalog.jsonb_typeof(v_values -> 'payload')
                        IS DISTINCT FROM 'object' THEN
                    RAISE EXCEPTION USING
                        ERRCODE = '22023',
                        MESSAGE = 'invalid_jobs_lifecycle_command';
                END IF;

            WHEN 'update_progress' THEN
                IF NOT yoao_jobs_v1._jobs_lifecycle_has_keys(
                       v_arguments, ARRAY['pct', 'extra_payload', 'result']
                   )
                   OR pg_catalog.jsonb_typeof(v_arguments -> 'extra_payload')
                        NOT IN ('object', 'array', 'string', 'number', 'boolean', 'null')
                   OR pg_catalog.jsonb_typeof(v_arguments -> 'result') IS NULL THEN
                    RAISE EXCEPTION USING
                        ERRCODE = '22023',
                        MESSAGE = 'invalid_jobs_lifecycle_command';
                END IF;
                IF v_arguments -> 'result' <> 'null'::pg_catalog.jsonb THEN
                    v_expected_fields := pg_catalog.array_append(
                        v_expected_fields, 'result'
                    );
                END IF;
                SELECT parsed.is_valid, parsed.integer_value
                INTO v_pct_valid, v_pct_numeric
                FROM yoao_jobs_v1._jobs_lifecycle_integer(v_arguments -> 'pct') AS parsed;
                IF v_pct_valid THEN
                    v_expected_fields := pg_catalog.array_append(
                        v_expected_fields, 'progress_pct'
                    );
                    v_pct_integer := CASE
                        WHEN v_pct_numeric <= 0 THEN 0
                        WHEN v_pct_numeric >= 100 THEN 100
                        ELSE v_pct_numeric::integer
                    END;
                    IF 'progress_pct' = ANY(v_written_fields)
                       AND v_values -> 'progress_pct'
                            IS DISTINCT FROM pg_catalog.to_jsonb(v_pct_integer) THEN
                        RAISE EXCEPTION USING
                            ERRCODE = '22023',
                            MESSAGE = 'invalid_jobs_lifecycle_command';
                    END IF;
                    v_extra_truthy := yoao_jobs_v1._jobs_lifecycle_is_truthy(
                        v_arguments -> 'extra_payload'
                    );
                    IF v_extra_truthy THEN
                        IF NOT yoao_jobs_v1._jobs_lifecycle_has_keys(
                               v_reads, ARRAY['payload']
                           ) THEN
                            RAISE EXCEPTION USING
                                ERRCODE = '22023',
                                MESSAGE = 'invalid_jobs_lifecycle_command';
                        END IF;
                        v_expected_fields := pg_catalog.array_append(
                            v_expected_fields, 'payload'
                        );
                    ELSIF EXISTS (
                        SELECT 1 FROM pg_catalog.jsonb_object_keys(v_reads)
                    ) THEN
                        RAISE EXCEPTION USING
                            ERRCODE = '22023',
                            MESSAGE = 'invalid_jobs_lifecycle_command';
                    END IF;
                ELSIF EXISTS (
                    SELECT 1 FROM pg_catalog.jsonb_object_keys(v_reads)
                ) THEN
                    RAISE EXCEPTION USING
                        ERRCODE = '22023',
                        MESSAGE = 'invalid_jobs_lifecycle_command';
                END IF;
                IF 'result' = ANY(v_written_fields)
                   AND v_values -> 'result'
                        IS DISTINCT FROM v_arguments -> 'result' THEN
                    RAISE EXCEPTION USING
                        ERRCODE = '22023',
                        MESSAGE = 'invalid_jobs_lifecycle_command';
                END IF;
                IF 'payload' = ANY(v_written_fields)
                   AND pg_catalog.jsonb_typeof(v_values -> 'payload')
                        IS DISTINCT FROM 'object' THEN
                    RAISE EXCEPTION USING
                        ERRCODE = '22023',
                        MESSAGE = 'invalid_jobs_lifecycle_command';
                END IF;

            WHEN 'replace_result' THEN
                IF NOT yoao_jobs_v1._jobs_lifecycle_has_keys(
                       v_arguments, ARRAY['result']
                   )
                   OR EXISTS (SELECT 1 FROM pg_catalog.jsonb_object_keys(v_reads)) THEN
                    RAISE EXCEPTION USING
                        ERRCODE = '22023',
                        MESSAGE = 'invalid_jobs_lifecycle_command';
                END IF;
                v_expected_fields := ARRAY['result'];
                IF 'result' = ANY(v_written_fields)
                   AND v_values -> 'result'
                        IS DISTINCT FROM v_arguments -> 'result' THEN
                    RAISE EXCEPTION USING
                        ERRCODE = '22023',
                        MESSAGE = 'invalid_jobs_lifecycle_command';
                END IF;

            WHEN 'mark_complete' THEN
                IF NOT yoao_jobs_v1._jobs_lifecycle_has_keys(
                       v_arguments, ARRAY['result']
                   )
                   OR NOT yoao_jobs_v1._jobs_lifecycle_has_keys(
                       v_reads, ARRAY['status']
                   )
                   OR pg_catalog.jsonb_typeof(v_reads -> 'status')
                        IS DISTINCT FROM 'string' THEN
                    RAISE EXCEPTION USING
                        ERRCODE = '22023',
                        MESSAGE = 'invalid_jobs_lifecycle_command';
                END IF;
                v_status := v_reads ->> 'status';
                IF v_status NOT IN ('completed', 'cancelled', 'failed') THEN
                    v_expected_fields := ARRAY['status', 'progress_pct', 'completed_at'];
                    IF v_arguments -> 'result' <> 'null'::pg_catalog.jsonb THEN
                        v_expected_fields := pg_catalog.array_append(
                            v_expected_fields, 'result'
                        );
                    END IF;
                END IF;
                IF 'status' = ANY(v_written_fields)
                   AND v_values -> 'status'
                        IS DISTINCT FROM '"completed"'::pg_catalog.jsonb THEN
                    RAISE EXCEPTION USING
                        ERRCODE = '22023',
                        MESSAGE = 'invalid_jobs_lifecycle_command';
                END IF;
                IF 'progress_pct' = ANY(v_written_fields)
                   AND v_values -> 'progress_pct'
                        IS DISTINCT FROM '100'::pg_catalog.jsonb THEN
                    RAISE EXCEPTION USING
                        ERRCODE = '22023',
                        MESSAGE = 'invalid_jobs_lifecycle_command';
                END IF;
                IF 'completed_at' = ANY(v_written_fields)
                   AND pg_catalog.jsonb_typeof(v_values -> 'completed_at')
                        IS DISTINCT FROM 'string' THEN
                    RAISE EXCEPTION USING
                        ERRCODE = '22023',
                        MESSAGE = 'invalid_jobs_lifecycle_command';
                END IF;
                IF 'result' = ANY(v_written_fields)
                   AND v_values -> 'result'
                        IS DISTINCT FROM v_arguments -> 'result' THEN
                    RAISE EXCEPTION USING
                        ERRCODE = '22023',
                        MESSAGE = 'invalid_jobs_lifecycle_command';
                END IF;

            WHEN 'mark_failed' THEN
                IF NOT yoao_jobs_v1._jobs_lifecycle_has_keys(
                       v_arguments, ARRAY['error', 'result']
                   )
                   OR pg_catalog.jsonb_typeof(v_arguments -> 'error')
                        NOT IN ('string', 'null')
                   OR NOT yoao_jobs_v1._jobs_lifecycle_has_keys(
                       v_reads, ARRAY['status']
                   )
                   OR pg_catalog.jsonb_typeof(v_reads -> 'status')
                        IS DISTINCT FROM 'string' THEN
                    RAISE EXCEPTION USING
                        ERRCODE = '22023',
                        MESSAGE = 'invalid_jobs_lifecycle_command';
                END IF;
                v_status := v_reads ->> 'status';
                IF v_status NOT IN ('completed', 'cancelled', 'failed') THEN
                    v_expected_fields := ARRAY['status', 'completed_at', 'error_message'];
                    IF v_arguments -> 'result' <> 'null'::pg_catalog.jsonb THEN
                        v_expected_fields := pg_catalog.array_append(
                            v_expected_fields, 'result'
                        );
                    END IF;
                END IF;
                IF 'status' = ANY(v_written_fields)
                   AND v_values -> 'status'
                        IS DISTINCT FROM '"failed"'::pg_catalog.jsonb THEN
                    RAISE EXCEPTION USING
                        ERRCODE = '22023',
                        MESSAGE = 'invalid_jobs_lifecycle_command';
                END IF;
                IF 'completed_at' = ANY(v_written_fields)
                   AND pg_catalog.jsonb_typeof(v_values -> 'completed_at')
                        IS DISTINCT FROM 'string' THEN
                    RAISE EXCEPTION USING
                        ERRCODE = '22023',
                        MESSAGE = 'invalid_jobs_lifecycle_command';
                END IF;
                v_error := pg_catalog.left(COALESCE(v_arguments ->> 'error', ''), 4000);
                IF 'error_message' = ANY(v_written_fields)
                   AND v_values -> 'error_message'
                        IS DISTINCT FROM pg_catalog.to_jsonb(v_error) THEN
                    RAISE EXCEPTION USING
                        ERRCODE = '22023',
                        MESSAGE = 'invalid_jobs_lifecycle_command';
                END IF;
                IF 'result' = ANY(v_written_fields)
                   AND v_values -> 'result'
                        IS DISTINCT FROM v_arguments -> 'result' THEN
                    RAISE EXCEPTION USING
                        ERRCODE = '22023',
                        MESSAGE = 'invalid_jobs_lifecycle_command';
                END IF;

            WHEN 'mark_cancelled' THEN
                IF NOT yoao_jobs_v1._jobs_lifecycle_has_keys(
                       v_arguments, ARRAY['result', 'allowed_statuses', 'progress_pct']
                   )
                   OR pg_catalog.jsonb_typeof(v_arguments -> 'allowed_statuses')
                        NOT IN ('array', 'null') THEN
                    RAISE EXCEPTION USING
                        ERRCODE = '22023',
                        MESSAGE = 'invalid_jobs_lifecycle_command';
                END IF;
                IF v_arguments -> 'allowed_statuses' = 'null'::pg_catalog.jsonb THEN
                    IF EXISTS (SELECT 1 FROM pg_catalog.jsonb_object_keys(v_reads)) THEN
                        RAISE EXCEPTION USING
                            ERRCODE = '22023',
                            MESSAGE = 'invalid_jobs_lifecycle_command';
                    END IF;
                    v_status := NULL;
                ELSE
                    IF NOT yoao_jobs_v1._jobs_lifecycle_has_keys(
                           v_reads, ARRAY['status']
                       )
                       OR pg_catalog.jsonb_typeof(v_reads -> 'status')
                            IS DISTINCT FROM 'string'
                       OR EXISTS (
                           SELECT 1
                           FROM pg_catalog.jsonb_array_elements(
                               v_arguments -> 'allowed_statuses'
                           ) AS allowed(value)
                           WHERE pg_catalog.jsonb_typeof(allowed.value)
                                IS DISTINCT FROM 'string'
                       ) THEN
                        RAISE EXCEPTION USING
                            ERRCODE = '22023',
                            MESSAGE = 'invalid_jobs_lifecycle_command';
                    END IF;
                    v_status := v_reads ->> 'status';
                    SELECT COALESCE(
                        pg_catalog.array_agg(value #>> '{}'), ARRAY[]::text[]
                    )
                    INTO v_allowed_statuses
                    FROM pg_catalog.jsonb_array_elements(
                        v_arguments -> 'allowed_statuses'
                    ) AS allowed(value);
                END IF;
                IF v_arguments -> 'allowed_statuses' = 'null'::pg_catalog.jsonb
                   OR v_status = ANY(v_allowed_statuses) THEN
                    v_expected_fields := ARRAY['status', 'completed_at'];
                    IF v_arguments -> 'progress_pct' <> 'null'::pg_catalog.jsonb THEN
                        SELECT parsed.is_valid, parsed.integer_value
                        INTO v_pct_valid, v_pct_numeric
                        FROM yoao_jobs_v1._jobs_lifecycle_integer(
                            v_arguments -> 'progress_pct'
                        ) AS parsed;
                        IF v_pct_valid THEN
                            v_expected_fields := pg_catalog.array_append(
                                v_expected_fields, 'progress_pct'
                            );
                            v_pct_integer := CASE
                                WHEN v_pct_numeric <= 0 THEN 0
                                WHEN v_pct_numeric >= 100 THEN 100
                                ELSE v_pct_numeric::integer
                            END;
                            IF 'progress_pct' = ANY(v_written_fields)
                               AND v_values -> 'progress_pct'
                                    IS DISTINCT FROM pg_catalog.to_jsonb(v_pct_integer) THEN
                                RAISE EXCEPTION USING
                                    ERRCODE = '22023',
                                    MESSAGE = 'invalid_jobs_lifecycle_command';
                            END IF;
                        END IF;
                    END IF;
                    IF v_arguments -> 'result' <> 'null'::pg_catalog.jsonb
                       AND (v_arguments -> 'progress_pct' = 'null'::pg_catalog.jsonb
                            OR v_pct_valid) THEN
                        v_expected_fields := pg_catalog.array_append(
                            v_expected_fields, 'result'
                        );
                    END IF;
                ELSIF v_arguments -> 'allowed_statuses' <> 'null'::pg_catalog.jsonb
                   AND v_status <> ALL(v_allowed_statuses) THEN
                    IF pg_catalog.cardinality(v_written_fields) <> 0 THEN
                        RAISE EXCEPTION USING
                            ERRCODE = '22023',
                            MESSAGE = 'invalid_jobs_lifecycle_command';
                    END IF;
                    v_expected_fields := ARRAY[]::text[];
                END IF;
                IF 'status' = ANY(v_written_fields)
                   AND v_values -> 'status'
                        IS DISTINCT FROM '"cancelled"'::pg_catalog.jsonb THEN
                    RAISE EXCEPTION USING
                        ERRCODE = '22023',
                        MESSAGE = 'invalid_jobs_lifecycle_command';
                END IF;
                IF 'completed_at' = ANY(v_written_fields)
                   AND pg_catalog.jsonb_typeof(v_values -> 'completed_at')
                        IS DISTINCT FROM 'string' THEN
                    RAISE EXCEPTION USING
                        ERRCODE = '22023',
                        MESSAGE = 'invalid_jobs_lifecycle_command';
                END IF;
                IF 'result' = ANY(v_written_fields)
                   AND v_values -> 'result'
                        IS DISTINCT FROM v_arguments -> 'result' THEN
                    RAISE EXCEPTION USING
                        ERRCODE = '22023',
                        MESSAGE = 'invalid_jobs_lifecycle_command';
                END IF;

            WHEN 'request_cancel' THEN
                IF NOT yoao_jobs_v1._jobs_lifecycle_has_keys(v_arguments, ARRAY[]::text[])
                   OR NOT (v_reads ? 'status')
                   OR pg_catalog.jsonb_typeof(v_reads -> 'status')
                        IS DISTINCT FROM 'string' THEN
                    RAISE EXCEPTION USING
                        ERRCODE = '22023',
                        MESSAGE = 'invalid_jobs_lifecycle_command';
                END IF;
                v_status := v_reads ->> 'status';
                IF v_status IN ('pending', 'running') THEN
                    IF NOT yoao_jobs_v1._jobs_lifecycle_has_keys(
                           v_reads, ARRAY['status', 'payload']
                       ) THEN
                        RAISE EXCEPTION USING
                            ERRCODE = '22023',
                            MESSAGE = 'invalid_jobs_lifecycle_command';
                    END IF;
                    v_expected_fields := ARRAY['payload'];
                ELSIF NOT yoao_jobs_v1._jobs_lifecycle_has_keys(
                    v_reads, ARRAY['status']
                ) THEN
                    RAISE EXCEPTION USING
                        ERRCODE = '22023',
                        MESSAGE = 'invalid_jobs_lifecycle_command';
                END IF;
                IF 'payload' = ANY(v_written_fields)
                   AND (
                       pg_catalog.jsonb_typeof(v_values -> 'payload')
                            IS DISTINCT FROM 'object'
                       OR v_values -> 'payload' -> 'cancel_requested'
                            IS DISTINCT FROM 'true'::pg_catalog.jsonb
                       OR pg_catalog.jsonb_typeof(
                           v_values -> 'payload' -> 'cancel_requested_at'
                       ) IS DISTINCT FROM 'string'
                   ) THEN
                    RAISE EXCEPTION USING
                        ERRCODE = '22023',
                        MESSAGE = 'invalid_jobs_lifecycle_command';
                END IF;

            ELSE
                RAISE EXCEPTION USING
                    ERRCODE = '22023',
                    MESSAGE = 'invalid_jobs_lifecycle_command';
        END CASE;

        IF pg_catalog.cardinality(v_written_fields) > 0
           AND v_written_fields IS DISTINCT FROM
               v_expected_fields[1:pg_catalog.cardinality(v_written_fields)] THEN
            RAISE EXCEPTION USING
                ERRCODE = '22023',
                MESSAGE = 'invalid_jobs_lifecycle_command';
        END IF;

        v_has_lifecycle_commands := true;
        CASE v_operation
            WHEN 'mark_running' THEN
                IF v_sim_status IN ('completed', 'failed', 'cancelled') THEN
                    v_cas_rejected := true;
                ELSIF v_sim_status = 'pending' AND 'status' = ANY(v_written_fields) THEN
                    v_sim_status := 'running';
                END IF;
            WHEN 'update_payload' THEN
                IF 'payload' = ANY(v_written_fields)
                   AND pg_catalog.jsonb_typeof(v_arguments -> 'updates') = 'object' THEN
                    v_payload_merge := v_payload_merge || (v_arguments -> 'updates');
                    v_use_payload_merge := true;
                END IF;
            WHEN 'update_progress' THEN
                IF v_sim_status IN ('completed', 'failed', 'cancelled') THEN
                    v_cas_rejected := true;
                ELSIF 'payload' = ANY(v_written_fields)
                   AND pg_catalog.jsonb_typeof(v_arguments -> 'extra_payload') = 'object' THEN
                    v_payload_merge := v_payload_merge || (v_arguments -> 'extra_payload');
                    v_use_payload_merge := true;
                END IF;
            WHEN 'mark_complete' THEN
                IF v_sim_status IN ('completed', 'failed', 'cancelled') THEN
                    v_cas_rejected := true;
                ELSIF 'status' = ANY(v_written_fields) THEN
                    v_sim_status := 'completed';
                END IF;
            WHEN 'mark_failed' THEN
                IF v_sim_status IN ('completed', 'failed', 'cancelled') THEN
                    v_cas_rejected := true;
                ELSIF 'status' = ANY(v_written_fields) THEN
                    v_sim_status := 'failed';
                END IF;
            WHEN 'mark_cancelled' THEN
                IF v_arguments -> 'allowed_statuses' <> 'null'::pg_catalog.jsonb
                   AND NOT (v_sim_status = ANY(v_allowed_statuses)) THEN
                    v_cas_rejected := true;
                ELSIF 'status' = ANY(v_written_fields) THEN
                    v_sim_status := 'cancelled';
                END IF;
            WHEN 'request_cancel' THEN
                IF v_sim_status NOT IN ('pending', 'running') THEN
                    v_cas_rejected := true;
                ELSIF 'payload' = ANY(v_written_fields) THEN
                    v_cancel_requested_at := COALESCE(
                        v_current.cancel_requested_at,
                        (v_values -> 'payload' ->> 'cancel_requested_at')::timestamp with time zone,
                        pg_catalog.now()
                    );
                    v_set_cancel_requested_at := true;
                    v_payload_merge := v_payload_merge || pg_catalog.jsonb_build_object(
                        'cancel_requested', true,
                        'cancel_requested_at', v_values -> 'payload' -> 'cancel_requested_at'
                    );
                    v_use_payload_merge := true;
                END IF;
            ELSE
                NULL;
        END CASE;

        FOREACH v_field IN ARRAY v_written_fields LOOP
            IF v_field NOT IN ('payload', 'result') THEN
                IF v_operation = 'mark_running' AND v_field = 'started_at' AND v_current.started_at IS NOT NULL THEN
                    v_lifecycle_values := v_lifecycle_values ||
                        pg_catalog.jsonb_build_object('started_at', v_current.started_at);
                ELSE
                    v_lifecycle_values := v_lifecycle_values ||
                        pg_catalog.jsonb_build_object(v_field, v_values -> v_field);
                END IF;
            END IF;
        END LOOP;
    END LOOP;

    IF v_cas_rejected AND p_change -> 'legacy_changes' = '{}'::jsonb THEN
        RETURN QUERY SELECT false, v_current.updated_at;
        RETURN;
    END IF;

    v_invoker := pg_catalog.current_setting('role', true);
    IF v_invoker IS NULL OR v_invoker = 'none' THEN
        v_invoker := SESSION_USER;
    END IF;
    IF v_updated_at_override_present
       AND (NOT pg_catalog.has_column_privilege(
                v_invoker, 'public.async_jobs', 'updated_at', 'UPDATE'
            ) OR NOT pg_catalog.has_column_privilege(
                v_invoker, 'public.async_jobs', 'id', 'SELECT'
            )) THEN
        RAISE EXCEPTION USING
            ERRCODE = '42501',
            MESSAGE = 'jobs_lifecycle_legacy_write_not_allowed';
    END IF;
    IF p_change -> 'legacy_changes' <> '{}'::jsonb
       AND NOT pg_catalog.has_column_privilege(
           v_invoker, 'public.async_jobs', 'id', 'SELECT'
       ) THEN
        RAISE EXCEPTION USING
            ERRCODE = '42501',
            MESSAGE = 'jobs_lifecycle_legacy_write_not_allowed';
    END IF;
    FOR v_field IN
        SELECT key FROM pg_catalog.jsonb_object_keys(p_change -> 'legacy_changes') AS keys(key)
    LOOP
        IF NOT (v_field = ANY(v_changed_fields))
           OR NOT pg_catalog.has_column_privilege(
               v_invoker,
               'public.async_jobs',
               v_field,
               'UPDATE'
           ) THEN
            RAISE EXCEPTION USING
                ERRCODE = '42501',
                MESSAGE = 'jobs_lifecycle_legacy_write_not_allowed';
        END IF;
    END LOOP;

    v_patch :=
        v_lifecycle_values
        || (p_change -> 'legacy_changes')
        || (p_change -> 'projection_changes');

    FOREACH v_field IN ARRAY v_changed_fields LOOP
        IF v_field <> 'updated_at'
           AND NOT (v_patch ? v_field) THEN
            RAISE EXCEPTION USING
                ERRCODE = '22023',
                MESSAGE = 'missing_jobs_lifecycle_field_value';
        END IF;
    END LOOP;

    IF pg_catalog.cardinality(v_changed_fields) = 0 THEN
        RAISE EXCEPTION USING
            ERRCODE = '22023',
            MESSAGE = 'empty_jobs_lifecycle_change';
    END IF;

    IF v_use_payload_merge AND NOT v_set_cancel_requested_at
       AND (v_current.cancel_requested_at IS NOT NULL
            OR COALESCE((v_current.payload -> 'cancel_requested') = 'true'::jsonb, false)) THEN
        v_payload_merge := v_payload_merge - 'cancel_requested' - 'cancel_requested_at';
    END IF;

    IF NOT v_use_payload_merge AND (v_patch ? 'payload')
       AND (v_current.cancel_requested_at IS NOT NULL
            OR COALESCE((v_current.payload -> 'cancel_requested') = 'true'::jsonb, false)) THEN
        v_preserve_cancel := pg_catalog.jsonb_build_object(
            'cancel_requested', true,
            'cancel_requested_at', COALESCE(
                v_current.payload -> 'cancel_requested_at',
                pg_catalog.to_jsonb(v_current.cancel_requested_at)
            )
        );
        v_patch := pg_catalog.jsonb_set(
            v_patch,
            ARRAY['payload'],
            COALESCE(v_patch -> 'payload', '{}'::jsonb) || v_preserve_cancel,
            true
        );
    END IF;

    IF v_patch ? 'status' THEN
        v_target_status := v_patch ->> 'status';
        IF v_target_status = 'running' THEN
            IF NOT ('started_at' = ANY(v_changed_fields)) AND v_current.started_at IS NULL THEN
                v_changed_fields := pg_catalog.array_append(v_changed_fields, 'started_at');
                v_patch := v_patch || pg_catalog.jsonb_build_object('started_at', pg_catalog.now());
            END IF;
            IF NOT ('completed_at' = ANY(v_changed_fields)) AND v_current.completed_at IS NOT NULL THEN
                v_changed_fields := pg_catalog.array_append(v_changed_fields, 'completed_at');
                v_patch := v_patch || '{"completed_at": null}'::jsonb;
            END IF;
        ELSIF v_target_status IN ('completed', 'failed', 'cancelled') THEN
            IF NOT ('completed_at' = ANY(v_changed_fields)) AND v_current.completed_at IS NULL THEN
                v_changed_fields := pg_catalog.array_append(v_changed_fields, 'completed_at');
                v_patch := v_patch || pg_catalog.jsonb_build_object('completed_at', pg_catalog.now());
            END IF;
        ELSIF v_target_status = 'pending' THEN
            IF NOT ('completed_at' = ANY(v_changed_fields)) AND v_current.completed_at IS NOT NULL THEN
                v_changed_fields := pg_catalog.array_append(v_changed_fields, 'completed_at');
                v_patch := v_patch || '{"completed_at": null}'::jsonb;
            END IF;
        END IF;
    END IF;

    FOREACH v_field IN ARRAY v_changed_fields LOOP
        IF v_field = 'updated_at' THEN
            v_expression := '$3';
        ELSIF v_field = 'payload' AND v_use_payload_merge THEN
            v_expression := 'COALESCE(job.payload, ''{}''::pg_catalog.jsonb) || $4';
        ELSIF v_field IN ('payload', 'result') THEN
            v_expression := '$2 -> ' || pg_catalog.quote_literal(v_field);
        ELSE
            v_expression := pg_catalog.format(
                '(pg_catalog.jsonb_populate_record(NULL::public.async_jobs, $2)).%I',
                v_field
            );
        END IF;
        IF v_set_clause <> '' THEN
            v_set_clause := v_set_clause || ', ';
        END IF;
        v_set_clause := v_set_clause || pg_catalog.format('%I = %s', v_field, v_expression);
    END LOOP;
    IF v_set_cancel_requested_at THEN
        v_set_clause := v_set_clause || ', cancel_requested_at = COALESCE(job.cancel_requested_at, $5)';
    END IF;
    IF NOT v_updated_at_override_present THEN
        v_set_clause := v_set_clause || ', updated_at = pg_catalog.now()';
    END IF;

    EXECUTE pg_catalog.format(
        'UPDATE public.async_jobs AS job SET %s WHERE job.id = $1 RETURNING job.updated_at',
        v_set_clause
    )
    INTO v_row_updated_at
    USING p_job_id, v_patch, v_updated_at_override, v_payload_merge, v_cancel_requested_at;
    GET DIAGNOSTICS v_row_count = ROW_COUNT;

    IF v_row_count = 0 THEN
        RETURN QUERY SELECT false, NULL::timestamp with time zone;
        RETURN;
    END IF;
    RETURN QUERY SELECT true, v_row_updated_at;
END
$function$;
-- aap-statement-break
CREATE OR REPLACE FUNCTION yoao_jobs_v1.set_filter_fixture_job_outcomes(p_completed_job_id uuid, p_failed_job_id uuid)
 RETURNS bigint
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'pg_catalog', 'pg_temp'
 SET "TimeZone" TO 'UTC'
 SET "DateStyle" TO 'ISO, YMD'
AS $function$
DECLARE v_id uuid; v_count bigint;
BEGIN
    IF pg_catalog.right(pg_catalog.lower(pg_catalog.current_database()), 5) <> '_test'
       AND pg_catalog.right(pg_catalog.lower(pg_catalog.current_database()), 4) <> '_e2e' THEN
        RAISE EXCEPTION USING ERRCODE = '42501', MESSAGE = 'Jobs fixture initialization requires a test database';
    END IF;
    IF p_completed_job_id IS NULL OR p_failed_job_id IS NULL OR p_completed_job_id = p_failed_job_id
       OR NOT EXISTS (SELECT 1 FROM yoao_fixture_v1.fixture_presentation_jobs
           WHERE job_id = p_completed_job_id AND kind = 'batch_predict' AND state = 'admitted')
       OR NOT EXISTS (SELECT 1 FROM yoao_fixture_v1.fixture_presentation_jobs
           WHERE job_id = p_failed_job_id AND kind = 'export' AND state = 'admitted') THEN
        RAISE EXCEPTION USING ERRCODE = '22023', MESSAGE = 'invalid Jobs filter fixture proof';
    END IF;
    FOR v_id IN SELECT item.id FROM pg_catalog.unnest(ARRAY[p_completed_job_id, p_failed_job_id]) AS item(id) ORDER BY item.id LOOP
        IF v_id = p_completed_job_id THEN
            UPDATE public.async_jobs SET status = 'completed', progress_pct = 100,
                result = '{"success_count":2}'::jsonb, completed_at = COALESCE(completed_at, pg_catalog.now()), updated_at = pg_catalog.now() WHERE id = v_id;
        ELSE
            UPDATE public.async_jobs SET status = 'failed', progress_pct = 40,
                error_message = 'fixture failure', completed_at = COALESCE(completed_at, pg_catalog.now()), updated_at = pg_catalog.now() WHERE id = v_id;
        END IF;
        GET DIAGNOSTICS v_count = ROW_COUNT;
        IF v_count <> 1 THEN RAISE EXCEPTION USING ERRCODE = 'P0002', MESSAGE = 'Jobs filter fixture row not found'; END IF;
    END LOOP;
    RETURN 2::bigint;
END;
$function$;
-- aap-statement-break
CREATE OR REPLACE FUNCTION yoao_labeling_v1.mask_repair_command(p_request jsonb)
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'pg_catalog', 'pg_temp'
 SET "TimeZone" TO 'UTC'
AS $function$
DECLARE
    v_operation text;
    v_keys text[];
    v_expected_keys text[];
    v_field text;
    v_id uuid;
    v_batch public.mask_repair_batches%ROWTYPE;
    v_scope public.mask_review_scopes%ROWTYPE;
    v_segment public.video_segments%ROWTYPE;
    v_data jsonb;
    v_rows jsonb := '[]'::jsonb;
    v_actor_id uuid;
    v_lock_reply jsonb;
    v_count integer := 0;
    v_task public.tasks%ROWTYPE;
    v_annotation public.annotations%ROWTYPE;
    v_issue public.mask_qc_issues%ROWTYPE;
    v_tracker_job public.video_tracker_jobs%ROWTYPE;
    v_existing jsonb;
BEGIN
    IF pg_catalog.jsonb_typeof(p_request) IS DISTINCT FROM 'object'
       OR p_request ->> 'schema' IS DISTINCT FROM 'aap-labeling-quality-data/v1'
       OR pg_catalog.jsonb_typeof(p_request -> 'operation') IS DISTINCT FROM 'string' THEN
        RAISE EXCEPTION 'Invalid Mask repair request' USING ERRCODE = '22023';
    END IF;
    v_operation := p_request ->> 'operation';
    CASE v_operation
        WHEN 'create_batch' THEN v_expected_keys := ARRAY['schema','operation','batch_id','project_id','requested_by_id','token_hash','plan_digest','request_json','plan_json','result_json','receipt_expires_at'];
        WHEN 'read_batch_by_id' THEN v_expected_keys := ARRAY['schema','operation','batch_id','lock'];
        WHEN 'read_batch_for_source' THEN v_expected_keys := ARRAY['schema','operation','batch_id','lock'];
        WHEN 'read_batch_by_token' THEN v_expected_keys := ARRAY['schema','operation','token_hash','lock'];
        WHEN 'read_batch_by_job' THEN v_expected_keys := ARRAY['schema','operation','job_id','terminal_kind','lock'];
        WHEN 'attach_job' THEN v_expected_keys := ARRAY['schema','operation','batch_id','async_job_id'];
        WHEN 'attach_rollback_job' THEN v_expected_keys := ARRAY['schema','operation','batch_id','rollback_job_id'];
        WHEN 'resume_batch' THEN v_expected_keys := ARRAY['schema','operation','batch_id','async_job_id','actor_id'];
        WHEN 'begin_execution' THEN v_expected_keys := ARRAY['schema','operation','batch_id','async_job_id','at'];
        WHEN 'begin_rollback' THEN v_expected_keys := ARRAY['schema','operation','batch_id','rollback_job_id'];
        WHEN 'record_shard' THEN v_expected_keys := ARRAY['schema','operation','batch_id','async_job_id','shard_id','result_value','rollback_expires_at'];
        WHEN 'record_rollback_shard' THEN v_expected_keys := ARRAY['schema','operation','batch_id','rollback_job_id','shard_id','result_value'];
        WHEN 'record_candidate' THEN v_expected_keys := ARRAY['schema','operation','batch_id','async_job_id','item_index','result_value'];
        WHEN 'record_shard_failure' THEN v_expected_keys := ARRAY['schema','operation','batch_id','async_job_id','shard_id','task_id','error_message'];
        WHEN 'finish_execution' THEN v_expected_keys := ARRAY['schema','operation','batch_id','async_job_id','status','completed_at'];
        WHEN 'finish_rollback' THEN v_expected_keys := ARRAY['schema','operation','batch_id','rollback_job_id','rolled_back_at','result_json'];
        WHEN 'fail_rollback' THEN v_expected_keys := ARRAY['schema','operation','batch_id','rollback_job_id','error_message','result_json','failed_at'];
        WHEN 'fail_dispatch' THEN v_expected_keys := ARRAY['schema','operation','batch_id','async_job_id','error_message'];
        WHEN 'fail_rollback_dispatch' THEN v_expected_keys := ARRAY['schema','operation','batch_id','async_job_id','error_message'];
        WHEN 'cancel_pending' THEN v_expected_keys := ARRAY['schema','operation','batch_id','status','completed_at'];
        WHEN 'reconcile_terminal' THEN v_expected_keys := ARRAY['schema','operation','job_id','terminal_kind','terminal_cancelled','status','completed_at'];
        WHEN 'insert_review_scope' THEN v_expected_keys := ARRAY['schema','operation','scope_id','project_id','task_id','annotation_id','qc_issue_id','source_job_id','expected_segment_id','reviewer_id','source_annotation_version','result_annotation_version','source_job_revision','frame_start','frame_end','region_mask_ref','region_digest','candidate_digest','decision'];
        WHEN 'read_review_scopes' THEN v_expected_keys := ARRAY['schema','operation','annotation_id','result_annotation_version','frame_start','frame_end','lock'];
        WHEN 'read_repair_targets' THEN v_expected_keys := ARRAY['schema','operation','issue_id','include_related'];
        WHEN 'read_video_segment' THEN v_expected_keys := ARRAY['schema','operation','dataset_item_id','frame_index','requested_id'];
        ELSE RAISE EXCEPTION 'Invalid Mask repair operation' USING ERRCODE = '22023';
    END CASE;
    IF NOT yoao_labeling_v1._quality_exact_keys(p_request, v_expected_keys) THEN
        RAISE EXCEPTION 'Invalid Mask repair request fields' USING ERRCODE = '22023';
    END IF;

    IF v_operation = 'create_batch' THEN
        FOREACH v_field IN ARRAY ARRAY['batch_id','project_id','requested_by_id'] LOOP
            IF pg_catalog.jsonb_typeof(p_request -> v_field) IS DISTINCT FROM 'string'
               OR p_request ->> v_field !~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$' THEN
                RAISE EXCEPTION 'Invalid Mask repair identity' USING ERRCODE = '22023';
            END IF;
        END LOOP;
        IF pg_catalog.jsonb_typeof(p_request -> 'token_hash') IS DISTINCT FROM 'string'
           OR p_request ->> 'token_hash' !~ '^[0-9a-f]{64}$'
           OR pg_catalog.jsonb_typeof(p_request -> 'plan_digest') IS DISTINCT FROM 'string'
           OR p_request ->> 'plan_digest' !~ '^[0-9a-f]{64}$'
           OR pg_catalog.jsonb_typeof(p_request -> 'request_json') IS DISTINCT FROM 'object'
           OR pg_catalog.jsonb_typeof(p_request -> 'plan_json') IS DISTINCT FROM 'object'
           OR pg_catalog.jsonb_typeof(p_request -> 'result_json') IS DISTINCT FROM 'object'
           OR pg_catalog.jsonb_typeof(p_request -> 'receipt_expires_at') IS DISTINCT FROM 'string' THEN
            RAISE EXCEPTION 'Invalid Mask repair plan' USING ERRCODE = '22023';
        END IF;
        v_actor_id := (p_request ->> 'requested_by_id')::uuid;
        v_lock_reply := yoao_identity_v1.lock_active_actor(v_actor_id);
        IF v_lock_reply -> 'ok' IS DISTINCT FROM 'true'::jsonb THEN
            RETURN pg_catalog.jsonb_build_object('schema','aap-labeling-quality-data/v1','ok',true,
                'request',p_request,'data',pg_catalog.jsonb_build_object('row',NULL,'reason','actor_inactive'));
        END IF;
        INSERT INTO public.mask_repair_batches(
            id,project_id,requested_by_id,token_hash,status,plan_digest,request_json,plan_json,result_json,receipt_expires_at
        ) VALUES (
            (p_request ->> 'batch_id')::uuid,(p_request ->> 'project_id')::uuid,v_actor_id,
            p_request ->> 'token_hash','planned',p_request ->> 'plan_digest',p_request -> 'request_json',
            p_request -> 'plan_json',p_request -> 'result_json',(p_request ->> 'receipt_expires_at')::timestamptz
        ) RETURNING public.mask_repair_batches.* INTO v_batch;
        v_data := pg_catalog.to_jsonb(v_batch);
    ELSIF v_operation IN ('read_batch_by_id','read_batch_for_source','read_batch_by_token','read_batch_by_job') THEN
        IF pg_catalog.jsonb_typeof(p_request -> 'lock') IS DISTINCT FROM 'boolean' THEN RAISE EXCEPTION 'Invalid Mask repair lock' USING ERRCODE = '22023'; END IF;
        IF v_operation IN ('read_batch_by_id','read_batch_for_source') THEN
            IF pg_catalog.jsonb_typeof(p_request -> 'batch_id') IS DISTINCT FROM 'string'
               OR p_request ->> 'batch_id' !~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$' THEN RAISE EXCEPTION 'Invalid Mask repair batch id' USING ERRCODE = '22023'; END IF;
            IF (p_request ->> 'lock')::boolean THEN
                IF v_operation='read_batch_for_source' THEN
                    SELECT batch.* INTO v_batch FROM public.mask_repair_batches AS batch WHERE batch.id=(p_request ->> 'batch_id')::uuid FOR SHARE NOWAIT;
                ELSE
                    SELECT batch.* INTO v_batch FROM public.mask_repair_batches AS batch WHERE batch.id=(p_request ->> 'batch_id')::uuid FOR UPDATE;
                END IF;
            ELSE
                SELECT batch.* INTO v_batch FROM public.mask_repair_batches AS batch WHERE batch.id=(p_request ->> 'batch_id')::uuid;
            END IF;
        ELSIF v_operation='read_batch_by_token' THEN
            IF pg_catalog.jsonb_typeof(p_request -> 'token_hash') IS DISTINCT FROM 'string'
               OR p_request ->> 'token_hash' !~ '^[0-9a-f]{64}$' THEN RAISE EXCEPTION 'Invalid Mask repair receipt' USING ERRCODE = '22023'; END IF;
            IF (p_request ->> 'lock')::boolean THEN
                SELECT batch.* INTO v_batch FROM public.mask_repair_batches AS batch WHERE batch.token_hash=p_request ->> 'token_hash' FOR UPDATE;
            ELSE
                SELECT batch.* INTO v_batch FROM public.mask_repair_batches AS batch WHERE batch.token_hash=p_request ->> 'token_hash';
            END IF;
        ELSE
            IF pg_catalog.jsonb_typeof(p_request -> 'job_id') IS DISTINCT FROM 'string'
               OR p_request ->> 'job_id' !~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'
               OR pg_catalog.jsonb_typeof(p_request -> 'terminal_kind') IS DISTINCT FROM 'string'
               OR p_request ->> 'terminal_kind' NOT IN ('mask_repair','mask_repair_rollback') THEN RAISE EXCEPTION 'Invalid Mask repair job lookup' USING ERRCODE = '22023'; END IF;
            IF (p_request ->> 'lock')::boolean THEN
                IF p_request ->> 'terminal_kind'='mask_repair_rollback' THEN
                    SELECT batch.* INTO v_batch FROM public.mask_repair_batches AS batch WHERE batch.rollback_async_job_id=(p_request ->> 'job_id')::uuid FOR UPDATE;
                ELSE
                    SELECT batch.* INTO v_batch FROM public.mask_repair_batches AS batch WHERE batch.async_job_id=(p_request ->> 'job_id')::uuid FOR UPDATE;
                END IF;
            ELSE
                IF p_request ->> 'terminal_kind'='mask_repair_rollback' THEN
                    SELECT batch.* INTO v_batch FROM public.mask_repair_batches AS batch WHERE batch.rollback_async_job_id=(p_request ->> 'job_id')::uuid;
                ELSE
                    SELECT batch.* INTO v_batch FROM public.mask_repair_batches AS batch WHERE batch.async_job_id=(p_request ->> 'job_id')::uuid;
                END IF;
            END IF;
        END IF;
        IF FOUND THEN v_data := pg_catalog.to_jsonb(v_batch); ELSE v_data := NULL; END IF;
    ELSIF v_operation IN ('attach_job','attach_rollback_job','resume_batch','begin_execution','begin_rollback',
        'record_shard','record_rollback_shard','record_candidate','record_shard_failure','finish_execution','finish_rollback',
        'fail_rollback','fail_dispatch','fail_rollback_dispatch','cancel_pending','reconcile_terminal') THEN
        IF v_operation='reconcile_terminal' THEN
            IF pg_catalog.jsonb_typeof(p_request -> 'job_id') IS DISTINCT FROM 'string'
               OR p_request ->> 'job_id' !~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'
               OR pg_catalog.jsonb_typeof(p_request -> 'terminal_kind') IS DISTINCT FROM 'string'
               OR p_request ->> 'terminal_kind' NOT IN ('mask_repair','mask_repair_rollback')
               OR pg_catalog.jsonb_typeof(p_request -> 'terminal_cancelled') IS DISTINCT FROM 'boolean'
               OR pg_catalog.jsonb_typeof(p_request -> 'status') IS DISTINCT FROM 'string'
               OR p_request ->> 'status' NOT IN ('cancelled','partial','failed','rollback_failed')
               OR pg_catalog.jsonb_typeof(p_request -> 'completed_at') IS DISTINCT FROM 'string' THEN RAISE EXCEPTION 'Invalid Mask repair terminal state' USING ERRCODE = '22023'; END IF;
            IF p_request ->> 'terminal_kind'='mask_repair_rollback' THEN
                SELECT batch.* INTO v_batch FROM public.mask_repair_batches AS batch WHERE batch.rollback_async_job_id=(p_request ->> 'job_id')::uuid FOR UPDATE;
            ELSE
                SELECT batch.* INTO v_batch FROM public.mask_repair_batches AS batch WHERE batch.async_job_id=(p_request ->> 'job_id')::uuid FOR UPDATE;
            END IF;
            IF FOUND AND (
                (p_request ->> 'terminal_kind'='mask_repair_rollback' AND v_batch.status='rolling_back')
                OR (p_request ->> 'terminal_kind'='mask_repair' AND v_batch.status IN ('pending','running'))
            ) THEN
                UPDATE public.mask_repair_batches AS batch SET status=p_request ->> 'status',completed_at=(p_request ->> 'completed_at')::timestamptz,
                    updated_at=pg_catalog.transaction_timestamp() WHERE batch.id=v_batch.id RETURNING batch.* INTO v_batch;
                v_data := pg_catalog.to_jsonb(v_batch);
            ELSE v_data := NULL; END IF;
        ELSE
            IF pg_catalog.jsonb_typeof(p_request -> 'batch_id') IS DISTINCT FROM 'string'
               OR p_request ->> 'batch_id' !~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$' THEN RAISE EXCEPTION 'Invalid Mask repair batch id' USING ERRCODE = '22023'; END IF;
            v_id := (p_request ->> 'batch_id')::uuid;
            SELECT batch.* INTO v_batch FROM public.mask_repair_batches AS batch WHERE batch.id=v_id FOR UPDATE;
            IF NOT FOUND THEN v_data := NULL;
            ELSE
                CASE v_operation
                    WHEN 'attach_job' THEN
                        IF pg_catalog.jsonb_typeof(p_request -> 'async_job_id') IS DISTINCT FROM 'string'
                           OR p_request ->> 'async_job_id' !~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$' THEN RAISE EXCEPTION 'Invalid Mask repair job id' USING ERRCODE = '22023'; END IF;
                        UPDATE public.mask_repair_batches AS batch SET async_job_id=(p_request ->> 'async_job_id')::uuid,status='pending',updated_at=pg_catalog.transaction_timestamp()
                        WHERE batch.id=v_id AND batch.status='planned' RETURNING batch.* INTO v_batch;
                    WHEN 'attach_rollback_job' THEN
                        IF pg_catalog.jsonb_typeof(p_request -> 'rollback_job_id') IS DISTINCT FROM 'string'
                           OR p_request ->> 'rollback_job_id' !~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$' THEN RAISE EXCEPTION 'Invalid Mask repair rollback job id' USING ERRCODE = '22023'; END IF;
                        UPDATE public.mask_repair_batches AS batch SET rollback_async_job_id=(p_request ->> 'rollback_job_id')::uuid,status='rolling_back',updated_at=pg_catalog.transaction_timestamp()
                        WHERE batch.id=v_id AND batch.status IN ('completed','partial','rollback_failed') RETURNING batch.* INTO v_batch;
                    WHEN 'resume_batch' THEN
                        FOREACH v_field IN ARRAY ARRAY['async_job_id','actor_id'] LOOP
                            IF pg_catalog.jsonb_typeof(p_request -> v_field) IS DISTINCT FROM 'string'
                               OR p_request ->> v_field !~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$' THEN RAISE EXCEPTION 'Invalid Mask repair resume identity' USING ERRCODE = '22023'; END IF;
                        END LOOP;
                        v_actor_id := (p_request ->> 'actor_id')::uuid;
                        v_lock_reply := yoao_identity_v1.lock_active_actor(v_actor_id);
                        IF v_lock_reply -> 'ok' IS DISTINCT FROM 'true'::jsonb THEN v_data := pg_catalog.jsonb_build_object('changed',false,'reason','actor_inactive');
                        ELSE
                            UPDATE public.mask_repair_batches AS batch SET async_job_id=(p_request ->> 'async_job_id')::uuid,requested_by_id=v_actor_id,status='pending',completed_at=NULL,updated_at=pg_catalog.transaction_timestamp()
                            WHERE batch.id=v_id AND batch.status IN ('failed','partial') RETURNING batch.* INTO v_batch;
                            IF FOUND THEN v_data := pg_catalog.to_jsonb(v_batch); ELSE v_data := NULL; END IF;
                        END IF;
                    WHEN 'begin_execution' THEN
                        IF pg_catalog.jsonb_typeof(p_request -> 'async_job_id') IS DISTINCT FROM 'string'
                           OR p_request ->> 'async_job_id' !~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'
                           OR pg_catalog.jsonb_typeof(p_request -> 'at') IS DISTINCT FROM 'string' THEN RAISE EXCEPTION 'Invalid Mask repair execution binding' USING ERRCODE = '22023'; END IF;
                        PERFORM (p_request ->> 'at')::timestamptz;
                        IF v_batch.async_job_id=(p_request ->> 'async_job_id')::uuid AND v_batch.status IN ('pending','running') THEN
                            UPDATE public.mask_repair_batches AS batch SET status='running',updated_at=pg_catalog.transaction_timestamp()
                            WHERE batch.id=v_id RETURNING batch.* INTO v_batch;
                        END IF;
                    WHEN 'begin_rollback' THEN
                        IF pg_catalog.jsonb_typeof(p_request -> 'rollback_job_id') IS DISTINCT FROM 'string'
                           OR p_request ->> 'rollback_job_id' !~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$' THEN RAISE EXCEPTION 'Invalid Mask repair rollback binding' USING ERRCODE = '22023'; END IF;
                        IF v_batch.rollback_async_job_id IS DISTINCT FROM (p_request ->> 'rollback_job_id')::uuid THEN
                            v_data := pg_catalog.jsonb_build_object('changed',false);
                        END IF;
                    WHEN 'record_shard' THEN
                        IF pg_catalog.jsonb_typeof(p_request -> 'async_job_id') IS DISTINCT FROM 'string'
                           OR p_request ->> 'async_job_id' !~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'
                           OR pg_catalog.jsonb_typeof(p_request -> 'shard_id') IS DISTINCT FROM 'string'
                           OR p_request ->> 'shard_id' !~ '^[0-9a-f]{24}$'
                           OR pg_catalog.jsonb_typeof(p_request -> 'result_value') IS DISTINCT FROM 'object'
                           OR pg_catalog.jsonb_typeof(p_request -> 'rollback_expires_at') IS DISTINCT FROM 'string' THEN RAISE EXCEPTION 'Invalid Mask repair shard result' USING ERRCODE = '22023'; END IF;
                        IF v_batch.async_job_id=(p_request ->> 'async_job_id')::uuid THEN
                            UPDATE public.mask_repair_batches AS batch SET
                                result_json=COALESCE(batch.result_json,'{}'::jsonb) || pg_catalog.jsonb_build_object('shards',COALESCE(batch.result_json -> 'shards','{}'::jsonb) || pg_catalog.jsonb_build_object(p_request ->> 'shard_id',p_request -> 'result_value')),
                                rollback_expires_at=(p_request ->> 'rollback_expires_at')::timestamptz,updated_at=pg_catalog.transaction_timestamp()
                            WHERE batch.id=v_id RETURNING batch.* INTO v_batch;
                        ELSE v_data := pg_catalog.jsonb_build_object('changed',false); END IF;
                    WHEN 'record_rollback_shard' THEN
                        IF pg_catalog.jsonb_typeof(p_request -> 'rollback_job_id') IS DISTINCT FROM 'string'
                           OR p_request ->> 'rollback_job_id' !~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'
                           OR pg_catalog.jsonb_typeof(p_request -> 'shard_id') IS DISTINCT FROM 'string'
                           OR p_request ->> 'shard_id' !~ '^[0-9a-f]{24}$'
                           OR pg_catalog.jsonb_typeof(p_request -> 'result_value') IS DISTINCT FROM 'object' THEN RAISE EXCEPTION 'Invalid Mask repair rollback shard' USING ERRCODE = '22023'; END IF;
                        IF NOT yoao_labeling_v1._quality_exact_keys(p_request -> 'result_value', ARRAY['status','mutation_count','versions','completed_at'])
                           AND NOT yoao_labeling_v1._quality_exact_keys(p_request -> 'result_value', ARRAY['status','mutation_count','versions','completed_at','annotation_facts']) THEN RAISE EXCEPTION 'Invalid Mask repair rollback checkpoint' USING ERRCODE = '22023'; END IF;
                        IF p_request -> 'result_value' ->> 'status' IS DISTINCT FROM 'completed'
                           OR pg_catalog.jsonb_typeof(p_request -> 'result_value' -> 'mutation_count') IS DISTINCT FROM 'number'
                           OR p_request -> 'result_value' ->> 'mutation_count' !~ '^(0|[1-9][0-9]*)$'
                           OR (p_request -> 'result_value' ->> 'mutation_count')::bigint > 2147483647
                           OR pg_catalog.jsonb_typeof(p_request -> 'result_value' -> 'versions') IS DISTINCT FROM 'object'
                           OR pg_catalog.jsonb_typeof(p_request -> 'result_value' -> 'completed_at') IS DISTINCT FROM 'string'
                           OR pg_catalog.jsonb_typeof(p_request -> 'result_value' -> 'annotation_facts') NOT IN ('object','null') THEN RAISE EXCEPTION 'Invalid Mask repair rollback checkpoint' USING ERRCODE = '22023'; END IF;
                        PERFORM (p_request -> 'result_value' ->> 'completed_at')::timestamptz;
                        IF v_batch.rollback_async_job_id IS DISTINCT FROM (p_request ->> 'rollback_job_id')::uuid
                           OR v_batch.status IS DISTINCT FROM 'rolling_back' THEN
                            v_data := pg_catalog.jsonb_build_object('changed',false);
                        ELSIF NOT EXISTS (
                            SELECT 1
                            FROM pg_catalog.jsonb_array_elements(COALESCE(v_batch.plan_json -> 'shards','[]'::jsonb)) AS plan_shard(value)
                            WHERE value ->> 'id' = p_request ->> 'shard_id'
                        ) THEN
                            RAISE EXCEPTION 'Invalid Mask repair rollback shard plan' USING ERRCODE = '22023';
                        ELSE
                            v_existing := v_batch.result_json -> 'rollback' -> 'shards' -> (p_request ->> 'shard_id');
                            IF (v_existing ->> 'status') = 'completed' THEN
                                IF v_existing IS NOT DISTINCT FROM (p_request -> 'result_value') THEN
                                    v_data := pg_catalog.to_jsonb(v_batch);
                                ELSE
                                    v_data := pg_catalog.jsonb_build_object('changed',false);
                                END IF;
                            ELSE
                                UPDATE public.mask_repair_batches AS batch SET
                                    result_json=COALESCE(batch.result_json,'{}'::jsonb) || pg_catalog.jsonb_build_object('rollback',
                                        COALESCE(batch.result_json -> 'rollback','{}'::jsonb) || pg_catalog.jsonb_build_object('status','running','shards',
                                            COALESCE(batch.result_json -> 'rollback' -> 'shards','{}'::jsonb) || pg_catalog.jsonb_build_object(p_request ->> 'shard_id',p_request -> 'result_value'))),
                                    updated_at=pg_catalog.transaction_timestamp()
                                WHERE batch.id=v_id RETURNING batch.* INTO v_batch;
                            END IF;
                        END IF;
                    WHEN 'record_candidate' THEN
                        IF pg_catalog.jsonb_typeof(p_request -> 'async_job_id') IS DISTINCT FROM 'string'
                           OR p_request ->> 'async_job_id' !~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'
                           OR pg_catalog.jsonb_typeof(p_request -> 'item_index') IS DISTINCT FROM 'number'
                           OR p_request ->> 'item_index' !~ '^(0|[1-9][0-9]*)$'
                           OR (p_request ->> 'item_index')::bigint > 2147483647
                           OR pg_catalog.jsonb_typeof(p_request -> 'result_value') IS DISTINCT FROM 'object' THEN RAISE EXCEPTION 'Invalid Mask repair candidate' USING ERRCODE = '22023'; END IF;
                        IF v_batch.async_job_id=(p_request ->> 'async_job_id')::uuid THEN
                            UPDATE public.mask_repair_batches AS batch SET
                                result_json=COALESCE(batch.result_json,'{}'::jsonb) || pg_catalog.jsonb_build_object('candidates',COALESCE(batch.result_json -> 'candidates','{}'::jsonb) || pg_catalog.jsonb_build_object((p_request ->> 'item_index'),p_request -> 'result_value')),
                                updated_at=pg_catalog.transaction_timestamp()
                            WHERE batch.id=v_id RETURNING batch.* INTO v_batch;
                        ELSE v_data := pg_catalog.jsonb_build_object('changed',false); END IF;
                    WHEN 'record_shard_failure' THEN
                        IF pg_catalog.jsonb_typeof(p_request -> 'async_job_id') IS DISTINCT FROM 'string'
                           OR p_request ->> 'async_job_id' !~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'
                           OR pg_catalog.jsonb_typeof(p_request -> 'task_id') IS DISTINCT FROM 'string'
                           OR p_request ->> 'task_id' !~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'
                           OR pg_catalog.jsonb_typeof(p_request -> 'shard_id') IS DISTINCT FROM 'string'
                           OR p_request ->> 'shard_id' !~ '^[0-9a-f]{24}$'
                           OR pg_catalog.jsonb_typeof(p_request -> 'error_message') IS DISTINCT FROM 'string' THEN RAISE EXCEPTION 'Invalid Mask repair shard failure' USING ERRCODE = '22023'; END IF;
                        IF pg_catalog.length(p_request ->> 'error_message') > 500 THEN RAISE EXCEPTION 'Invalid Mask repair shard failure length' USING ERRCODE = '22023'; END IF;
                        IF v_batch.async_job_id=(p_request ->> 'async_job_id')::uuid THEN
                            UPDATE public.mask_repair_batches AS batch SET
                                result_json=COALESCE(batch.result_json,'{}'::jsonb) || pg_catalog.jsonb_build_object('shards',COALESCE(batch.result_json -> 'shards','{}'::jsonb) || pg_catalog.jsonb_build_object(p_request ->> 'shard_id',pg_catalog.jsonb_build_object('status','failed','task_id',p_request ->> 'task_id','reason',pg_catalog.left(p_request ->> 'error_message',500)))),
                                updated_at=pg_catalog.transaction_timestamp()
                            WHERE batch.id=v_id RETURNING batch.* INTO v_batch;
                        ELSE v_data := pg_catalog.jsonb_build_object('changed',false); END IF;
                    WHEN 'finish_execution' THEN
                        IF pg_catalog.jsonb_typeof(p_request -> 'async_job_id') IS DISTINCT FROM 'string'
                           OR p_request ->> 'async_job_id' !~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'
                           OR p_request ->> 'status' NOT IN ('completed','partial','failed')
                           OR pg_catalog.jsonb_typeof(p_request -> 'completed_at') IS DISTINCT FROM 'string' THEN RAISE EXCEPTION 'Invalid Mask repair completion' USING ERRCODE = '22023'; END IF;
                        UPDATE public.mask_repair_batches AS batch SET status=p_request ->> 'status',completed_at=(p_request ->> 'completed_at')::timestamptz,updated_at=pg_catalog.transaction_timestamp()
                        WHERE batch.id=v_id AND batch.async_job_id=(p_request ->> 'async_job_id')::uuid RETURNING batch.* INTO v_batch;
                    WHEN 'finish_rollback' THEN
                        IF pg_catalog.jsonb_typeof(p_request -> 'rollback_job_id') IS DISTINCT FROM 'string'
                           OR p_request ->> 'rollback_job_id' !~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'
                           OR pg_catalog.jsonb_typeof(p_request -> 'rolled_back_at') IS DISTINCT FROM 'string'
                           OR pg_catalog.jsonb_typeof(p_request -> 'result_json') IS DISTINCT FROM 'object' THEN RAISE EXCEPTION 'Invalid Mask repair rollback completion' USING ERRCODE = '22023'; END IF;
                        UPDATE public.mask_repair_batches AS batch SET status='rolled_back',rolled_back_at=(p_request ->> 'rolled_back_at')::timestamptz,
                            result_json=p_request -> 'result_json',updated_at=pg_catalog.transaction_timestamp()
                        WHERE batch.id=v_id AND batch.rollback_async_job_id=(p_request ->> 'rollback_job_id')::uuid RETURNING batch.* INTO v_batch;
                    WHEN 'fail_rollback' THEN
                        IF pg_catalog.jsonb_typeof(p_request -> 'rollback_job_id') IS DISTINCT FROM 'string'
                           OR p_request ->> 'rollback_job_id' !~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'
                           OR pg_catalog.jsonb_typeof(p_request -> 'error_message') IS DISTINCT FROM 'string'
                           OR pg_catalog.jsonb_typeof(p_request -> 'result_json') IS DISTINCT FROM 'object'
                           OR pg_catalog.jsonb_typeof(p_request -> 'failed_at') IS DISTINCT FROM 'string' THEN RAISE EXCEPTION 'Invalid Mask repair rollback failure' USING ERRCODE = '22023'; END IF;
                        PERFORM (p_request ->> 'failed_at')::timestamptz;
                        UPDATE public.mask_repair_batches AS batch SET status='rollback_failed',
                            result_json=p_request -> 'result_json',updated_at=pg_catalog.transaction_timestamp()
                        WHERE batch.id=v_id AND batch.rollback_async_job_id=(p_request ->> 'rollback_job_id')::uuid RETURNING batch.* INTO v_batch;
                    WHEN 'fail_dispatch' THEN
                        IF pg_catalog.jsonb_typeof(p_request -> 'async_job_id') IS DISTINCT FROM 'string'
                           OR p_request ->> 'async_job_id' !~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'
                           OR pg_catalog.jsonb_typeof(p_request -> 'error_message') IS DISTINCT FROM 'string' THEN RAISE EXCEPTION 'Invalid Mask repair dispatch failure' USING ERRCODE = '22023'; END IF;
                        UPDATE public.mask_repair_batches AS batch SET status='failed',completed_at=COALESCE(batch.completed_at,pg_catalog.transaction_timestamp()),updated_at=pg_catalog.transaction_timestamp()
                        WHERE batch.id=v_id AND batch.async_job_id=(p_request ->> 'async_job_id')::uuid RETURNING batch.* INTO v_batch;
                    WHEN 'fail_rollback_dispatch' THEN
                        IF pg_catalog.jsonb_typeof(p_request -> 'async_job_id') IS DISTINCT FROM 'string'
                           OR p_request ->> 'async_job_id' !~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'
                           OR pg_catalog.jsonb_typeof(p_request -> 'error_message') IS DISTINCT FROM 'string' THEN RAISE EXCEPTION 'Invalid Mask repair rollback dispatch failure' USING ERRCODE = '22023'; END IF;
                        UPDATE public.mask_repair_batches AS batch SET status='rollback_failed',updated_at=pg_catalog.transaction_timestamp()
                        WHERE batch.id=v_id AND batch.rollback_async_job_id=(p_request ->> 'async_job_id')::uuid RETURNING batch.* INTO v_batch;
                    WHEN 'cancel_pending' THEN
                        IF pg_catalog.jsonb_typeof(p_request -> 'status') IS DISTINCT FROM 'string'
                           OR p_request ->> 'status' NOT IN ('cancelled','partial')
                           OR pg_catalog.jsonb_typeof(p_request -> 'completed_at') IS DISTINCT FROM 'string' THEN RAISE EXCEPTION 'Invalid Mask repair cancellation' USING ERRCODE = '22023'; END IF;
                        UPDATE public.mask_repair_batches AS batch SET status=p_request ->> 'status',completed_at=(p_request ->> 'completed_at')::timestamptz,updated_at=pg_catalog.transaction_timestamp()
                        WHERE batch.id=v_id AND batch.status IN ('pending','running') RETURNING batch.* INTO v_batch;
                END CASE;
                IF v_data IS NULL OR pg_catalog.jsonb_typeof(v_data) IS DISTINCT FROM 'object' THEN
                    IF FOUND THEN v_data := pg_catalog.to_jsonb(v_batch); END IF;
                END IF;
                IF v_data IS NULL OR pg_catalog.jsonb_typeof(v_data) IS DISTINCT FROM 'object' THEN
                    IF FOUND THEN v_data := pg_catalog.to_jsonb(v_batch); ELSE v_data := pg_catalog.jsonb_build_object('changed',false); END IF;
                END IF;
            END IF;
        END IF;
    ELSIF v_operation = 'insert_review_scope' THEN
        FOREACH v_field IN ARRAY ARRAY['scope_id','project_id','task_id','annotation_id'] LOOP
            IF pg_catalog.jsonb_typeof(p_request -> v_field) IS DISTINCT FROM 'string'
               OR p_request ->> v_field !~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$' THEN RAISE EXCEPTION 'Invalid Mask review scope identity' USING ERRCODE = '22023'; END IF;
        END LOOP;
        IF pg_catalog.jsonb_typeof(p_request -> 'qc_issue_id') IS DISTINCT FROM 'string'
           OR p_request ->> 'qc_issue_id' !~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'
           OR pg_catalog.jsonb_typeof(p_request -> 'source_job_id') IS DISTINCT FROM 'string'
           OR p_request ->> 'source_job_id' !~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'
           OR pg_catalog.jsonb_typeof(p_request -> 'expected_segment_id') NOT IN ('string','null')
           OR (p_request ->> 'expected_segment_id' IS NOT NULL AND p_request ->> 'expected_segment_id' !~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$')
           OR pg_catalog.jsonb_typeof(p_request -> 'reviewer_id') IS DISTINCT FROM 'string'
           OR p_request ->> 'reviewer_id' !~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'
           OR pg_catalog.jsonb_typeof(p_request -> 'region_mask_ref') IS DISTINCT FROM 'object'
           OR pg_catalog.jsonb_typeof(p_request -> 'source_annotation_version') IS DISTINCT FROM 'number'
           OR (p_request ->> 'source_annotation_version') !~ '^[1-9][0-9]{0,9}$'
           OR (p_request ->> 'source_annotation_version')::bigint > 2147483647
           OR pg_catalog.jsonb_typeof(p_request -> 'result_annotation_version') IS DISTINCT FROM 'number'
           OR (p_request ->> 'result_annotation_version') !~ '^[1-9][0-9]{0,9}$'
           OR (p_request ->> 'result_annotation_version')::bigint > 2147483647
           OR pg_catalog.jsonb_typeof(p_request -> 'source_job_revision') IS DISTINCT FROM 'number'
           OR (p_request ->> 'source_job_revision') !~ '^(0|[1-9][0-9]{0,9})$'
           OR (p_request ->> 'source_job_revision')::bigint > 2147483647
           OR pg_catalog.jsonb_typeof(p_request -> 'frame_start') IS DISTINCT FROM 'number'
           OR (p_request ->> 'frame_start') !~ '^(0|[1-9][0-9]{0,9})$'
           OR (p_request ->> 'frame_start')::bigint > 2147483647
           OR pg_catalog.jsonb_typeof(p_request -> 'frame_end') IS DISTINCT FROM 'number'
           OR (p_request ->> 'frame_end') !~ '^(0|[1-9][0-9]{0,9})$'
           OR (p_request ->> 'frame_end')::bigint > 2147483647
           OR (p_request ->> 'frame_end')::bigint < (p_request ->> 'frame_start')::bigint
           OR pg_catalog.jsonb_typeof(p_request -> 'region_digest') IS DISTINCT FROM 'string'
           OR p_request ->> 'region_digest' !~ '^[0-9a-f]{64}$'
           OR pg_catalog.jsonb_typeof(p_request -> 'candidate_digest') IS DISTINCT FROM 'string'
           OR p_request ->> 'candidate_digest' !~ '^sha256:[0-9a-f]{64}$'
           OR pg_catalog.jsonb_typeof(p_request -> 'decision') IS DISTINCT FROM 'string'
           OR p_request ->> 'decision' NOT IN ('accept','reject') THEN RAISE EXCEPTION 'Invalid Mask review scope facts' USING ERRCODE = '22023'; END IF;
        v_actor_id := (p_request ->> 'reviewer_id')::uuid;
        v_lock_reply := yoao_identity_v1.lock_active_actor(v_actor_id);
        IF v_lock_reply -> 'ok' IS DISTINCT FROM 'true'::jsonb THEN
            v_data := pg_catalog.jsonb_build_object('created',false,'reason','actor_inactive');
        ELSE
            SELECT task.* INTO v_task
            FROM public.tasks AS task WHERE task.id=(p_request ->> 'task_id')::uuid FOR UPDATE NOWAIT;
            SELECT annotation.*
            INTO v_annotation FROM public.annotations AS annotation
            WHERE annotation.id=(p_request ->> 'annotation_id')::uuid FOR KEY SHARE;
            SELECT issue.*
            INTO v_issue FROM public.mask_qc_issues AS issue
            WHERE issue.id=(p_request ->> 'qc_issue_id')::uuid FOR KEY SHARE;
            SELECT job.*
            INTO v_tracker_job FROM public.video_tracker_jobs AS job
            WHERE job.id=(p_request ->> 'source_job_id')::uuid FOR UPDATE;
            IF v_task.id IS NULL OR v_annotation.id IS NULL OR v_issue.id IS NULL OR v_tracker_job.id IS NULL
               OR v_task.project_id IS DISTINCT FROM (p_request ->> 'project_id')::uuid
               OR v_annotation.project_id IS DISTINCT FROM (p_request ->> 'project_id')::uuid
               OR v_annotation.task_id IS DISTINCT FROM (p_request ->> 'task_id')::uuid
               OR v_annotation.version IS DISTINCT FROM (p_request ->> 'result_annotation_version')::integer
               OR v_annotation.is_active IS NOT TRUE OR v_annotation.was_cancelled IS TRUE
               OR v_issue.project_id IS DISTINCT FROM (p_request ->> 'project_id')::uuid
               OR v_issue.task_id IS DISTINCT FROM (p_request ->> 'task_id')::uuid
               OR v_issue.annotation_id IS DISTINCT FROM (p_request ->> 'annotation_id')::uuid
               OR v_issue.status IS DISTINCT FROM 'open'
               OR v_issue.annotation_version IS DISTINCT FROM (p_request ->> 'source_annotation_version')::integer
               OR v_issue.source_versions ->> v_annotation.id::text IS DISTINCT FROM p_request ->> 'source_annotation_version'
               OR v_issue.region_digest IS DISTINCT FROM p_request ->> 'region_digest'
               OR v_issue.region_mask_ref IS DISTINCT FROM p_request -> 'region_mask_ref'
               OR (p_request -> 'region_mask_ref' ->> 'sha256') IS DISTINCT FROM p_request ->> 'region_digest'
               OR v_tracker_job.task_id IS DISTINCT FROM (p_request ->> 'task_id')::uuid
               OR v_tracker_job.status NOT IN ('partially_reviewed','accepted','discarded','cancelled')
               OR v_tracker_job.revision::bigint IS DISTINCT FROM (p_request ->> 'source_job_revision')::bigint + 1
               OR v_tracker_job.segment_id IS DISTINCT FROM (p_request ->> 'expected_segment_id')::uuid
               OR (p_request ->> 'frame_start')::integer < v_tracker_job.from_frame
               OR (p_request ->> 'frame_end')::integer > v_tracker_job.to_frame THEN
                v_data := pg_catalog.jsonb_build_object('created',false,'reason','review_scope_changed');
            ELSE
        INSERT INTO public.mask_review_scopes(
            id,project_id,task_id,annotation_id,qc_issue_id,source_job_id,reviewer_id,
            source_annotation_version,result_annotation_version,source_job_revision,frame_start,frame_end,
            region_mask_ref,region_digest,candidate_digest,decision
        ) VALUES (
            (p_request ->> 'scope_id')::uuid,(p_request ->> 'project_id')::uuid,(p_request ->> 'task_id')::uuid,
            (p_request ->> 'annotation_id')::uuid,(p_request ->> 'qc_issue_id')::uuid,(p_request ->> 'source_job_id')::uuid,
            (p_request ->> 'reviewer_id')::uuid,(p_request ->> 'source_annotation_version')::integer,
            (p_request ->> 'result_annotation_version')::integer,(p_request ->> 'source_job_revision')::integer,
            (p_request ->> 'frame_start')::integer,(p_request ->> 'frame_end')::integer,p_request -> 'region_mask_ref',
            p_request ->> 'region_digest',p_request ->> 'candidate_digest',p_request ->> 'decision'
        ) RETURNING public.mask_review_scopes.* INTO v_scope;
        v_data := pg_catalog.jsonb_build_object('created',true,'row',pg_catalog.to_jsonb(v_scope));
            END IF;
        END IF;
    ELSIF v_operation = 'read_review_scopes' THEN
        IF pg_catalog.jsonb_typeof(p_request -> 'annotation_id') IS DISTINCT FROM 'string'
           OR p_request ->> 'annotation_id' !~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'
           OR pg_catalog.jsonb_typeof(p_request -> 'result_annotation_version') IS DISTINCT FROM 'number'
           OR (p_request ->> 'result_annotation_version') !~ '^[1-9][0-9]{0,9}$'
           OR (p_request ->> 'result_annotation_version')::bigint > 2147483647
           OR pg_catalog.jsonb_typeof(p_request -> 'frame_start') IS DISTINCT FROM 'number'
           OR (p_request ->> 'frame_start') !~ '^(0|[1-9][0-9]{0,9})$'
           OR (p_request ->> 'frame_start')::bigint > 2147483647
           OR pg_catalog.jsonb_typeof(p_request -> 'frame_end') IS DISTINCT FROM 'number'
           OR (p_request ->> 'frame_end') !~ '^(0|[1-9][0-9]{0,9})$'
           OR (p_request ->> 'frame_end')::bigint > 2147483647
           OR (p_request ->> 'frame_end')::bigint < (p_request ->> 'frame_start')::bigint
           OR pg_catalog.jsonb_typeof(p_request -> 'lock') IS DISTINCT FROM 'boolean' THEN RAISE EXCEPTION 'Invalid Mask review scope query' USING ERRCODE = '22023'; END IF;
        IF (p_request ->> 'lock')::boolean THEN
            FOR v_scope IN SELECT scope.* FROM public.mask_review_scopes AS scope
                WHERE scope.annotation_id=(p_request ->> 'annotation_id')::uuid
                  AND scope.result_annotation_version=(p_request ->> 'result_annotation_version')::integer
                  AND scope.frame_start <= (p_request ->> 'frame_end')::integer
                  AND scope.frame_end >= (p_request ->> 'frame_start')::integer
                ORDER BY scope.id FOR UPDATE
            LOOP v_rows := v_rows || pg_catalog.jsonb_build_array(pg_catalog.to_jsonb(v_scope)); END LOOP;
        ELSE
            SELECT COALESCE(pg_catalog.jsonb_agg(pg_catalog.to_jsonb(scope) ORDER BY scope.id),'[]'::jsonb)
            INTO v_rows FROM public.mask_review_scopes AS scope
            WHERE scope.annotation_id=(p_request ->> 'annotation_id')::uuid
              AND scope.result_annotation_version=(p_request ->> 'result_annotation_version')::integer
              AND scope.frame_start <= (p_request ->> 'frame_end')::integer
              AND scope.frame_end >= (p_request ->> 'frame_start')::integer;
        END IF;
        v_data := v_rows;
    ELSIF v_operation = 'read_repair_targets' THEN
        IF pg_catalog.jsonb_typeof(p_request -> 'issue_id') IS DISTINCT FROM 'string'
           OR p_request ->> 'issue_id' !~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'
           OR pg_catalog.jsonb_typeof(p_request -> 'include_related') IS DISTINCT FROM 'boolean' THEN RAISE EXCEPTION 'Invalid Mask repair target query' USING ERRCODE = '22023'; END IF;
        SELECT COALESCE(pg_catalog.jsonb_agg(pg_catalog.jsonb_build_object(
            'id',annotation.id,'project_id',annotation.project_id,'task_id',annotation.task_id,
            'version',annotation.version,'geometry',annotation.geometry,'is_locked',annotation.is_locked,
            'class_name',annotation.class_name,'tool_unit_id',annotation.tool_unit_id
        ) ORDER BY annotation.id),'[]'::jsonb)
        INTO v_rows
        FROM public.mask_qc_issues AS issue
        JOIN public.annotations AS annotation ON (
            (NOT (p_request ->> 'include_related')::boolean AND annotation.id=issue.annotation_id)
            OR ((p_request ->> 'include_related')::boolean
                AND (annotation.id=issue.annotation_id OR annotation.id=ANY(issue.related_annotation_ids))
                AND annotation.is_active IS TRUE
                AND annotation.was_cancelled IS FALSE)
        )
        WHERE issue.id=(p_request ->> 'issue_id')::uuid;
        v_data := v_rows;
    ELSIF v_operation = 'read_video_segment' THEN
        IF pg_catalog.jsonb_typeof(p_request -> 'dataset_item_id') NOT IN ('string','null')
           OR (p_request ->> 'dataset_item_id' IS NOT NULL AND p_request ->> 'dataset_item_id' !~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$')
           OR pg_catalog.jsonb_typeof(p_request -> 'frame_index') IS DISTINCT FROM 'number'
           OR p_request ->> 'frame_index' !~ '^(0|[1-9][0-9]{0,9})$'
           OR (p_request ->> 'frame_index')::bigint > 2147483647
           OR pg_catalog.jsonb_typeof(p_request -> 'requested_id') NOT IN ('string','null')
           OR (p_request ->> 'requested_id' IS NOT NULL AND p_request ->> 'requested_id' !~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$') THEN RAISE EXCEPTION 'Invalid Labeling video segment lookup' USING ERRCODE = '22023'; END IF;
        SELECT segment.* INTO v_segment FROM public.video_segments AS segment
        WHERE segment.dataset_item_id=(p_request ->> 'dataset_item_id')::uuid
          AND segment.start_frame <= (p_request ->> 'frame_index')::integer
          AND segment.end_frame >= (p_request ->> 'frame_index')::integer
          AND (p_request ->> 'requested_id' IS NULL OR segment.id=(p_request ->> 'requested_id')::uuid)
        ORDER BY segment.segment_index ASC LIMIT 1;
        IF FOUND THEN
            v_data := pg_catalog.jsonb_build_object(
                'id',v_segment.id,'locked_by',v_segment.locked_by,
                'lock_expires_at',v_segment.lock_expires_at
            );
        ELSE v_data := NULL; END IF;
    END IF;
    RETURN pg_catalog.jsonb_build_object('schema','aap-labeling-quality-data/v1','ok',true,'request',p_request,'data',v_data);
EXCEPTION
    WHEN invalid_text_representation OR invalid_datetime_format OR datetime_field_overflow OR numeric_value_out_of_range THEN
        RAISE EXCEPTION 'Invalid Mask repair request value' USING ERRCODE = '22023';
END;
$function$;
-- aap-statement-break
CREATE OR REPLACE FUNCTION yoao_fixture_v1.guard_presentation_job_update()
 RETURNS trigger
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'pg_catalog', 'pg_temp'
AS $function$
DECLARE v_proof yoao_fixture_v1.fixture_presentation_jobs%ROWTYPE;
BEGIN
    SELECT proof.* INTO v_proof FROM yoao_fixture_v1.fixture_presentation_jobs AS proof
    WHERE proof.job_id = OLD.id;
    IF NOT FOUND THEN RETURN NEW; END IF;
    IF v_proof.state = 'admitted' AND OLD.status = 'pending'
       AND OLD.celery_task_id IS NULL AND OLD.started_at IS NULL
       AND NEW.celery_task_id IS NULL AND NEW.started_at IS NULL
       AND NEW.completed_at IS NOT NULL
       AND (pg_catalog.to_jsonb(NEW) - ARRAY['status','progress_pct','result','error_message','completed_at','updated_at'])
           IS NOT DISTINCT FROM (pg_catalog.to_jsonb(OLD) - ARRAY['status','progress_pct','result','error_message','completed_at','updated_at'])
       AND ((v_proof.kind = 'batch_predict' AND NEW.status = 'completed'
             AND NEW.progress_pct = 100 AND NEW.result = '{"success_count":2}'::jsonb AND NEW.error_message IS NULL)
         OR (v_proof.kind = 'export' AND NEW.status = 'failed'
             AND NEW.progress_pct = 40 AND NEW.error_message = 'fixture failure' AND NEW.result = '{}'::jsonb)) THEN
        RETURN NEW;
    END IF;
    RAISE EXCEPTION USING ERRCODE = '23514', MESSAGE = 'fixture_presentation_job_immutable';
END;
$function$;
