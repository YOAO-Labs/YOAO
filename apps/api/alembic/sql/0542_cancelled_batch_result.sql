CREATE OR REPLACE FUNCTION yoao_jobs_v1.release_batch_result_execution(p_payload jsonb)
RETURNS jsonb
LANGUAGE plpgsql VOLATILE PARALLEL UNSAFE SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
SET timezone TO 'UTC'
SET lock_timeout TO '5s'
AS $function$
DECLARE
    v_locked jsonb;
    v_execution public.batch_result_executions%ROWTYPE;
BEGIN
    IF NOT yoao_jobs_v1._batch_result_scope_valid(p_payload, true) THEN
        RETURN yoao_jobs_v1._batch_result_reply(NULL, 'invalid_request');
    END IF;
    BEGIN
        PERFORM 1 FROM public.async_jobs AS job
        JOIN public.batch_result_executions AS execution ON execution.job_id = job.id
        WHERE job.id = (p_payload ->> 'job_id')::uuid
          AND execution.actor_id = (p_payload ->> 'actor_id')::uuid
          AND execution.project_id = (p_payload ->> 'project_id')::uuid
          AND execution.request_digest = p_payload ->> 'request_digest'
          AND execution.generation = (p_payload ->> 'generation')::bigint
          AND execution.lease_token = (p_payload ->> 'lease_token')::uuid
        FOR UPDATE OF job;
    EXCEPTION WHEN lock_not_available OR serialization_failure OR deadlock_detected THEN
        RETURN yoao_jobs_v1._batch_result_reply(NULL, 'execution_busy');
    END;
    v_locked := yoao_jobs_v1._lock_batch_result_scope(p_payload, false, false);
    IF v_locked -> 'ok' IS DISTINCT FROM 'true'::jsonb THEN RETURN v_locked; END IF;
    SELECT * INTO v_execution FROM public.batch_result_executions
    WHERE job_id = (p_payload ->> 'job_id')::uuid;
    IF v_execution.generation IS DISTINCT FROM (p_payload ->> 'generation')::bigint
       OR v_execution.lease_token IS DISTINCT FROM (p_payload ->> 'lease_token')::uuid
       OR v_execution.lease_token IS NULL THEN
        RETURN yoao_jobs_v1._batch_result_reply(NULL, 'lease_lost');
    END IF;
    UPDATE public.batch_result_executions
    SET worker_id = NULL, lease_token = NULL, lease_expires_at = NULL,
        updated_at = pg_catalog.clock_timestamp()
    WHERE job_id = v_execution.job_id;
    RETURN yoao_jobs_v1._batch_result_reply(
        pg_catalog.jsonb_build_object('progress', yoao_jobs_v1._batch_result_progress(v_execution.job_id)), NULL
    );
EXCEPTION WHEN OTHERS THEN
    RETURN yoao_jobs_v1._batch_result_reply(NULL, 'invalid_response');
END
$function$;
-- aap-statement-break
CREATE FUNCTION yoao_assets_v1._batch_result_admitted_count(
    p_job_id uuid, p_actor_id uuid, p_project_id uuid, p_payload jsonb
) RETURNS bigint
LANGUAGE plpgsql STABLE SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $function$
DECLARE
    selected bigint;
BEGIN
    IF p_payload ->> 'accepted_input_manifest_protocol' = 'aap-assets-input-manifest/v1'
       AND p_payload ->> 'accepted_input_manifest_id' = p_job_id::text THEN
        SELECT m.selected_count INTO selected FROM public.asset_accepted_image_input_manifests AS m
        WHERE m.job_id = p_job_id AND m.actor_id = p_actor_id AND m.project_id = p_project_id
          AND m.selection_digest = p_payload ->> 'accepted_input_manifest_digest';
    ELSIF p_payload ->> 'accepted_inputs_protocol' = 'aap-assets-inputs/v1'
       AND jsonb_typeof(p_payload -> 'accepted_input_ids') = 'object'
       AND jsonb_typeof(p_payload -> 'task_ids') = 'array' THEN
        SELECT count(*) INTO selected
        FROM (SELECT DISTINCT value FROM jsonb_array_elements_text(p_payload -> 'task_ids')) AS requested
        LEFT JOIN public.asset_accepted_image_inputs AS accepted
            ON accepted.job_id = p_job_id AND accepted.actor_id = p_actor_id
            AND accepted.project_id = p_project_id AND accepted.task_id::text = requested.value
            AND accepted.input_id::text = p_payload #>> ARRAY['accepted_input_ids', requested.value]
        HAVING count(*) = count(accepted.input_id)
           AND count(*) = (SELECT count(*) FROM jsonb_object_keys(p_payload -> 'accepted_input_ids'));
    END IF;
    RETURN selected;
END
$function$;
-- aap-statement-break
REVOKE ALL ON FUNCTION yoao_assets_v1._batch_result_admitted_count(uuid,uuid,uuid,jsonb) FROM PUBLIC;
-- aap-statement-break
CREATE FUNCTION yoao_jobs_v1._settle_cancelled_batch_result()
RETURNS trigger
LANGUAGE plpgsql VOLATILE SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $function$
DECLARE
    execution public.batch_result_executions%ROWTYPE;
    previous_result jsonb := COALESCE(NULLIF(NEW.result, 'null'::jsonb), '{}'::jsonb);
    cost numeric;
    selected bigint;
    skipped bigint;
    failed_ids jsonb;
    stages jsonb;
    canonical jsonb;
BEGIN
    SELECT * INTO execution FROM public.batch_result_executions
    WHERE job_id = NEW.id FOR UPDATE;
    IF NOT FOUND THEN RETURN NEW; END IF;

    selected := execution.total;
    IF selected IS NULL AND NEW.payload ->> 'preannotation_request_digest' = execution.request_digest THEN
        selected := yoao_assets_v1._batch_result_admitted_count(
            NEW.id, execution.actor_id, execution.project_id, NEW.payload
        );
    END IF;
    IF selected IS NULL OR selected < execution.selection_cursor
       OR selected < execution.success_count + execution.failed_count + execution.skipped_count THEN
        RETURN NEW;
    END IF;
    skipped := selected - execution.success_count - execution.failed_count;
    UPDATE public.batch_result_members
    SET state = 'skipped', error_code = 'cancelled_before_commit', updated_at = clock_timestamp()
    WHERE job_id = NEW.id AND state NOT IN ('applied', 'failed', 'skipped');
    UPDATE public.batch_result_executions
    SET skipped_count = skipped,
        next_ordinal = selection_cursor + 1,
        updated_at = clock_timestamp()
    WHERE job_id = NEW.id
      AND (skipped_count, next_ordinal) IS DISTINCT FROM (skipped, selection_cursor + 1);

    SELECT COALESCE(jsonb_agg(failed_prediction_id ORDER BY ordinal), '[]'::jsonb)
    INTO failed_ids FROM (
        SELECT ordinal, failed_prediction_id FROM public.batch_result_members
        WHERE job_id = NEW.id AND failed_prediction_id IS NOT NULL ORDER BY ordinal LIMIT 100
    ) AS failures;
    SELECT COALESCE(jsonb_agg(jsonb_build_object('stage', key::integer) || value
                             ORDER BY key::integer), '[]'::jsonb)
    INTO stages FROM jsonb_each(execution.pipeline_stages);
    cost := execution.total_cost::numeric;
    cost := CASE WHEN mod(abs(cost * 10000), 2) = 0.5 THEN trunc(cost, 4) ELSE round(cost, 4) END;
    canonical := jsonb_build_object(
        'failed_prediction_ids', failed_ids,
        'failed_prediction_ids_truncated', EXISTS (
            SELECT 1 FROM public.batch_result_members
            WHERE job_id = NEW.id AND failed_prediction_id IS NOT NULL OFFSET 100
        ),
        'batch_result_scope', jsonb_build_object(
            'job_id', NEW.id, 'actor_id', execution.actor_id, 'project_id', execution.project_id,
            'request_digest', execution.request_digest
        ),
        'total_cost', cost::text,
        'pipeline_stages', stages,
        'gpu_arbiter_failures', execution.gpu_arbiter_failures,
        'success_count', execution.success_count, 'failed_count', execution.failed_count,
        'skipped_count', skipped
    );
    IF OLD.status = 'cancelled'
       AND jsonb_typeof(previous_result -> 'duration_ms') = 'number'
       AND previous_result ->> 'duration_ms' ~ '^(0|[1-9][0-9]*)$'
       AND NOT EXISTS (
           SELECT FROM jsonb_each(canonical) AS field
           WHERE previous_result -> field.key IS DISTINCT FROM field.value
       ) THEN
        RETURN NEW;
    END IF;
    NEW.result := execution.result_extra || previous_result || canonical || jsonb_build_object(
        'duration_ms', GREATEST(0, floor(extract(epoch FROM (
            COALESCE(NEW.completed_at, clock_timestamp()) - COALESCE(NEW.started_at, NEW.created_at)
        )) * 1000)::bigint)
    );
    NEW.progress_pct := 100;
    RETURN NEW;
END
$function$;
-- aap-statement-break
REVOKE ALL ON FUNCTION yoao_jobs_v1._settle_cancelled_batch_result() FROM PUBLIC;
-- aap-statement-break
DO $owner$
DECLARE
    jobs_owner name;
    assets_owner name;
BEGIN
    SELECT pg_get_userbyid(proowner) INTO STRICT jobs_owner
    FROM pg_proc WHERE oid = 'yoao_jobs_v1._batch_result_terminal_job_trigger()'::regprocedure;
    SELECT pg_get_userbyid(proowner) INTO STRICT assets_owner FROM pg_proc
    WHERE oid = 'yoao_assets_v1.read_accepted_image_input_manifest(uuid,uuid,uuid)'::regprocedure;
    EXECUTE format('ALTER FUNCTION yoao_assets_v1._batch_result_admitted_count(uuid,uuid,uuid,jsonb) OWNER TO %I', assets_owner);
    EXECUTE format('GRANT EXECUTE ON FUNCTION yoao_assets_v1._batch_result_admitted_count(uuid,uuid,uuid,jsonb) TO %I', jobs_owner);
    EXECUTE format('ALTER FUNCTION yoao_jobs_v1._settle_cancelled_batch_result() OWNER TO %I', jobs_owner);
END
$owner$;
-- aap-statement-break
CREATE TRIGGER trg_batch_result_cancelled_summary
BEFORE UPDATE OF status, result ON public.async_jobs
FOR EACH ROW WHEN (NEW.kind = 'batch_predict' AND NEW.status = 'cancelled')
EXECUTE FUNCTION yoao_jobs_v1._settle_cancelled_batch_result();
-- aap-statement-break
UPDATE public.async_jobs AS job SET result = job.result
FROM public.batch_result_executions AS execution
WHERE job.id = execution.job_id AND job.kind = 'batch_predict' AND job.status = 'cancelled'
  AND (
      NOT COALESCE(job.result, '{}'::jsonb) ?&
          ARRAY['success_count', 'failed_count', 'skipped_count', 'total_cost',
                'batch_result_scope', 'failed_prediction_ids', 'failed_prediction_ids_truncated',
                'pipeline_stages', 'gpu_arbiter_failures', 'duration_ms']
      OR job.result -> 'success_count' IS DISTINCT FROM to_jsonb(execution.success_count)
      OR job.result -> 'failed_count' IS DISTINCT FROM to_jsonb(execution.failed_count)
      OR (execution.total IS NOT NULL AND (
          job.result -> 'skipped_count' IS DISTINCT FROM
              to_jsonb(execution.total - execution.success_count - execution.failed_count)
          OR execution.skipped_count <> execution.total - execution.success_count - execution.failed_count
      ))
      OR EXISTS (SELECT FROM public.batch_result_members AS m
                 WHERE m.job_id = job.id AND m.state NOT IN ('applied', 'failed', 'skipped'))
  );
