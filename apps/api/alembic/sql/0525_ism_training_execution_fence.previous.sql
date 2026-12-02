DROP FUNCTION IF EXISTS yoao_learning_v1.training_force_release_lease(text,uuid,bigint,timestamptz,text,jsonb);
-- aap-statement-break
CREATE OR REPLACE FUNCTION yoao_learning_v1.training_attempt_proof(p_id uuid, p_executor text, p_boot uuid, p_digest text)
 RETURNS boolean
 LANGUAGE sql
 STABLE SECURITY DEFINER
 SET search_path TO 'pg_catalog', 'pg_temp'
AS $function$
SELECT EXISTS (
    SELECT FROM public.training_attempts
    WHERE id = p_id AND executor_id = p_executor AND boot_id = p_boot AND lease_digest = p_digest
);
$function$;
-- aap-statement-break
CREATE OR REPLACE FUNCTION yoao_learning_v1.training_attempt_uploads(p_run uuid, p_attempt uuid, p_executor text, p_boot uuid, p_digest text, p_inventory jsonb)
 RETURNS boolean
 LANGUAGE sql
 SECURITY DEFINER
 SET search_path TO 'pg_catalog', 'pg_temp'
AS $function$
WITH authorized AS (
    UPDATE public.training_attempts AS a
    SET upload_inventory = p_inventory, status = CASE WHEN r.status IN ('lost','cancelling')
        THEN a.status ELSE 'uploading' END
    FROM public.training_runs AS r, public.training_resource_leases AS l
    WHERE r.id = p_run AND a.id = p_attempt AND a.run_id = r.id AND r.current_attempt_id = a.id
      AND l.resource_id = a.resource_id AND l.attempt_id = a.id
      AND a.executor_id = p_executor AND a.boot_id = p_boot AND a.lease_digest = p_digest
      AND a.status NOT IN ('succeeded','failed','cancelled')
      AND (a.upload_inventory = '{}'::jsonb OR a.upload_inventory = p_inventory)
    RETURNING a.run_id
), marked AS (
    UPDATE public.training_runs AS r SET status = 'uploading' FROM authorized
    WHERE r.id = authorized.run_id AND r.status NOT IN ('lost','cancelling') RETURNING 1
) SELECT EXISTS (SELECT FROM authorized);
$function$;
-- aap-statement-break
CREATE OR REPLACE FUNCTION yoao_learning_v1.training_heartbeat_attempt(p_run uuid, p_attempt uuid, p_executor text, p_boot uuid, p_digest text, p_at timestamp with time zone, p_status text, p_error text, p_failure jsonb, p_metrics jsonb)
 RETURNS boolean
 LANGUAGE sql
 SECURITY DEFINER
 SET search_path TO 'pg_catalog', 'pg_temp'
AS $function$
WITH seen AS (
    UPDATE public.training_attempts AS a
    SET heartbeat_at = p_at, status = p_status, failure = COALESCE(p_failure, a.failure)
    FROM public.training_runs AS r, public.training_resource_leases AS l
    WHERE r.id = p_run AND a.id = p_attempt AND a.run_id = r.id AND r.current_attempt_id = a.id
      AND l.resource_id = a.resource_id AND l.attempt_id = a.id
      AND a.status NOT IN ('succeeded','failed','cancelled')
      AND a.executor_id = p_executor AND a.boot_id = p_boot AND a.lease_digest = p_digest
      AND p_status IN ('preparing','training','evaluating','uploading','cancelling','lost')
      AND (r.status NOT IN ('lost','cancelling') OR p_status IN ('lost','cancelling'))
    RETURNING a.id, a.run_id, a.resource_id
), marked AS (
    UPDATE public.training_runs AS r
    SET status = p_status, error_message = COALESCE(p_error, r.error_message), metrics = COALESCE(p_metrics, r.metrics)
    FROM seen WHERE r.id = seen.run_id RETURNING 1
), touched AS (
    UPDATE public.training_resource_leases AS l SET last_seen_at = p_at, updated_at = now()
    FROM seen WHERE l.resource_id = seen.resource_id AND l.attempt_id = seen.id RETURNING 1
) SELECT EXISTS (SELECT FROM marked) AND EXISTS (SELECT FROM touched);
$function$;
-- aap-statement-break
CREATE OR REPLACE FUNCTION yoao_learning_v1.training_finish_executor_attempt(p_run uuid, p_attempt uuid, p_executor text, p_boot uuid, p_digest text, p_exited boolean, p_status text, p_at timestamp with time zone, p_error text, p_accounting jsonb, p_failure jsonb, p_finish_digest text, p_artifacts jsonb, p_recovery_boot uuid, p_exclusive boolean)
 RETURNS boolean
 LANGUAGE sql
 SECURITY DEFINER
 SET search_path TO 'pg_catalog', 'pg_temp'
AS $function$
WITH finished AS (
    UPDATE public.training_attempts AS a
    SET status = p_status, completed_at = p_at, error_message = p_error,
        native_accounting = CASE WHEN p_recovery_boot IS NULL THEN p_accounting ELSE a.native_accounting END,
        failure = COALESCE(p_failure, a.failure), artifacts = COALESCE(p_artifacts, a.artifacts),
        finish_request_digest = COALESCE(p_finish_digest, a.finish_request_digest),
        runtime = CASE WHEN p_recovery_boot IS NULL THEN a.runtime
                  ELSE a.runtime || jsonb_build_object('recovery_boot_id', p_recovery_boot) END
    FROM public.training_runs AS r, public.training_resource_leases AS l
    WHERE r.id = p_run AND a.id = p_attempt AND a.run_id = r.id AND r.current_attempt_id = a.id
      AND l.resource_id = a.resource_id AND l.attempt_id = a.id
      AND a.status NOT IN ('succeeded','failed','cancelled')
      AND a.executor_id = p_executor AND a.boot_id = p_boot AND a.lease_digest = p_digest AND p_exited
      AND p_status IN ('succeeded','failed','cancelled') AND (r.status <> 'cancelling' OR p_status = 'cancelled')
      AND ((p_recovery_boot IS NULL AND p_finish_digest IS NOT NULL AND p_artifacts IS NOT NULL) OR
           (p_recovery_boot <> p_boot AND p_exclusive AND p_status <> 'succeeded' AND p_finish_digest IS NULL))
    RETURNING a.id, a.run_id, a.resource_id
), released AS (
    UPDATE public.training_resource_leases AS l SET attempt_id = NULL, updated_at = now()
    FROM finished WHERE l.attempt_id = finished.id AND l.resource_id = finished.resource_id RETURNING 1
), marked AS (
    UPDATE public.training_runs AS r SET status = p_status, completed_at = p_at, error_message = p_error
    FROM finished WHERE r.id = finished.run_id RETURNING 1
) SELECT EXISTS (SELECT FROM marked) AND EXISTS (SELECT FROM released);
$function$;
-- aap-statement-break
CREATE OR REPLACE FUNCTION yoao_learning_v1.training_cancel_attempt(p_run uuid, p_attempt uuid, p_status text)
 RETURNS boolean
 LANGUAGE sql
 SECURITY DEFINER
 SET search_path TO 'pg_catalog', 'pg_temp'
AS $function$
WITH cancelling AS (
    UPDATE public.training_attempts AS a SET status = 'cancelling' FROM public.training_runs AS r
    WHERE r.id = p_run AND a.id = p_attempt AND a.run_id = r.id AND r.current_attempt_id = a.id
      AND r.status = p_status AND r.status IN ('preparing','training','evaluating','uploading','lost','cancelling')
      AND a.status NOT IN ('succeeded','failed','cancelled')
    RETURNING a.run_id
), marked AS (
    UPDATE public.training_runs AS r SET status = 'cancelling' FROM cancelling
    WHERE r.id = cancelling.run_id RETURNING 1
) SELECT EXISTS (SELECT FROM marked);
$function$;
-- aap-statement-break
CREATE OR REPLACE FUNCTION yoao_learning_v1.training_claim_attempt(p_run uuid, p_attempt uuid, p_resource text, p_executor text, p_boot uuid, p_claim uuid, p_digest text, p_runtime jsonb, p_at timestamp with time zone)
 RETURNS void
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'pg_catalog', 'pg_temp'
AS $function$
BEGIN
    UPDATE public.training_resource_leases SET attempt_id = p_attempt, updated_at = now()
    WHERE resource_id = p_resource AND attempt_id IS NULL
      AND executor_id = p_executor AND boot_id = p_boot;
    IF NOT FOUND THEN RAISE EXCEPTION 'GPU lease changed' USING ERRCODE = '40001'; END IF;
    UPDATE public.training_runs SET status = 'preparing'
    WHERE id = p_run AND current_attempt_id = p_attempt AND status = 'queued';
    IF NOT FOUND THEN RAISE EXCEPTION 'Training run changed' USING ERRCODE = '40001'; END IF;
    UPDATE public.training_attempts
    SET status = 'preparing', resource_id = p_resource, executor_id = p_executor, boot_id = p_boot,
        claim_id = p_claim, lease_digest = p_digest, runtime = p_runtime,
        started_at = p_at, heartbeat_at = p_at
    WHERE id = p_attempt AND run_id = p_run AND status = 'queued' AND resource_id IS NULL;
    IF NOT FOUND THEN RAISE EXCEPTION 'Training attempt changed' USING ERRCODE = '40001'; END IF;
END;
$function$;
-- aap-statement-break
ALTER TABLE public.training_resource_leases
    DROP CONSTRAINT IF EXISTS ck_training_resource_lease_fence_epoch;
-- aap-statement-break
ALTER TABLE public.training_attempts
    DROP CONSTRAINT IF EXISTS ck_training_attempt_succeeded_clean,
    DROP CONSTRAINT IF EXISTS ck_training_attempt_lifecycle;
-- aap-statement-break
ALTER TABLE public.training_runs
    DROP CONSTRAINT IF EXISTS ck_training_run_succeeded_clean,
    DROP CONSTRAINT IF EXISTS ck_training_run_lifecycle;
-- aap-statement-break
ALTER TABLE public.training_attempts
    DROP COLUMN IF EXISTS lease_fence_epoch;
-- aap-statement-break
ALTER TABLE public.training_resource_leases
    DROP COLUMN IF EXISTS fence_epoch;
