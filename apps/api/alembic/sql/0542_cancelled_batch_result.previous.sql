CREATE OR REPLACE FUNCTION yoao_jobs_v1.release_batch_result_execution(p_payload jsonb)
RETURNS jsonb
LANGUAGE plpgsql VOLATILE PARALLEL UNSAFE SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
SET timezone TO 'UTC'
AS $function$
DECLARE
    v_locked jsonb;
    v_execution public.batch_result_executions%ROWTYPE;
BEGIN
    IF NOT yoao_jobs_v1._batch_result_scope_valid(p_payload, true) THEN
        RETURN yoao_jobs_v1._batch_result_reply(NULL, 'invalid_request');
    END IF;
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
