ALTER TABLE public.trained_model_deployments
    ADD COLUMN IF NOT EXISTS check_expires_at timestamptz,
    ADD COLUMN IF NOT EXISTS last_ready_receipt jsonb NOT NULL DEFAULT '{}'::jsonb,
    ADD COLUMN IF NOT EXISTS last_ready_trial jsonb NOT NULL DEFAULT '{}'::jsonb;
-- aap-statement-break
UPDATE public.trained_model_deployments
SET check_expires_at = COALESCE(check_expires_at, created_at + interval '120 seconds'),
    error_message = NULL
WHERE status = 'checking'
  AND (check_expires_at IS NULL OR error_message IS NOT NULL);
-- aap-statement-break
UPDATE public.trained_model_deployments
SET check_expires_at = NULL
WHERE status <> 'checking' AND check_expires_at IS NOT NULL;
-- aap-statement-break
UPDATE public.trained_model_deployments
SET last_ready_receipt = CASE WHEN receipt <> '{}'::jsonb THEN receipt ELSE last_ready_receipt END,
    last_ready_trial = CASE WHEN trial <> '{}'::jsonb THEN trial ELSE last_ready_trial END,
    error_message = NULL
WHERE status = 'ready';
-- aap-statement-break
UPDATE public.trained_model_deployments
SET last_ready_receipt = CASE WHEN receipt <> '{}'::jsonb THEN receipt ELSE last_ready_receipt END,
    last_ready_trial = CASE WHEN trial <> '{}'::jsonb THEN trial ELSE last_ready_trial END,
    receipt = '{}'::jsonb,
    trial = '{}'::jsonb,
    error_message = COALESCE(NULLIF(error_message, ''), 'deployment_check_failed')
WHERE status = 'failed';
-- aap-statement-break
ALTER TABLE public.trained_model_deployments
    DROP CONSTRAINT IF EXISTS ck_trained_model_deployment_check_lease,
    DROP CONSTRAINT IF EXISTS ck_trained_model_deployment_failed_isolated,
    DROP CONSTRAINT IF EXISTS ck_trained_model_deployment_ready_clean,
    ADD CONSTRAINT ck_trained_model_deployment_check_lease
        CHECK (
            (status = 'checking' AND check_expires_at IS NOT NULL AND error_message IS NULL)
            OR (status <> 'checking' AND check_expires_at IS NULL)
        ),
    ADD CONSTRAINT ck_trained_model_deployment_failed_isolated
        CHECK (status <> 'failed' OR (error_message IS NOT NULL AND receipt = '{}'::jsonb AND trial = '{}'::jsonb)),
    ADD CONSTRAINT ck_trained_model_deployment_ready_clean
        CHECK (status <> 'ready' OR error_message IS NULL);
-- aap-statement-break
CREATE OR REPLACE VIEW yoao_learning_v1._model_deployment_rows AS
SELECT id, model_version_id, registry_id, check_id, status, receipt, trial,
       error_message, checked_at, created_at, check_expires_at,
       last_ready_receipt, last_ready_trial
FROM public.trained_model_deployments;
-- aap-statement-break
CREATE OR REPLACE FUNCTION yoao_learning_v1.start_model_deployment_check(
    p_project uuid, p_version uuid, p_registry uuid, p_check uuid
)
RETURNS SETOF yoao_learning_v1._model_deployment_rows
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
DECLARE
    v_id uuid;
    v_expires timestamptz := clock_timestamp() + interval '120 seconds';
BEGIN
    INSERT INTO public.trained_model_deployments AS d
        (id, model_version_id, registry_id, check_id, status, receipt, trial, check_expires_at)
    SELECT gen_random_uuid(), v.id, p_registry, p_check, 'checking', '{}'::jsonb, '{}'::jsonb, v_expires
    FROM public.trained_model_versions v WHERE v.project_id = p_project AND v.id = p_version
    ON CONFLICT (model_version_id, registry_id) DO UPDATE
      SET check_id = excluded.check_id,
          status = 'checking',
          error_message = NULL,
          check_expires_at = v_expires
      WHERE d.status NOT IN ('draining', 'retired')
        AND (d.status <> 'checking' OR d.check_expires_at IS NULL OR d.check_expires_at <= clock_timestamp())
    RETURNING d.id INTO v_id;
    RETURN QUERY SELECT d.* FROM yoao_learning_v1._model_deployment_rows d WHERE d.id = v_id;
END $$;
-- aap-statement-break
CREATE OR REPLACE FUNCTION yoao_learning_v1.finish_model_deployment_check(
    p_project uuid, p_deployment uuid, p_check uuid, p_receipt jsonb, p_trial jsonb,
    p_error text, p_checked_at timestamptz
)
RETURNS SETOF yoao_learning_v1._model_deployment_rows
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
BEGIN
    UPDATE public.trained_model_deployments d
    SET status = CASE WHEN p_error IS NULL THEN 'ready' ELSE 'failed' END,
        error_message = CASE WHEN p_error IS NULL THEN NULL ELSE COALESCE(NULLIF(p_error, ''), 'deployment_check_failed') END,
        checked_at = p_checked_at,
        check_expires_at = NULL,
        last_ready_receipt = CASE
            WHEN p_error IS NULL THEN p_receipt
            WHEN d.receipt <> '{}'::jsonb THEN d.receipt
            ELSE d.last_ready_receipt
        END,
        last_ready_trial = CASE
            WHEN p_error IS NULL THEN p_trial
            WHEN d.trial <> '{}'::jsonb THEN d.trial
            ELSE d.last_ready_trial
        END,
        receipt = CASE WHEN p_error IS NULL THEN p_receipt ELSE '{}'::jsonb END,
        trial = CASE WHEN p_error IS NULL THEN p_trial ELSE '{}'::jsonb END
    FROM public.trained_model_versions v
    WHERE d.id = p_deployment AND d.check_id = p_check AND d.status = 'checking'
      AND v.id = d.model_version_id AND v.project_id = p_project;
    IF FOUND THEN
        RETURN QUERY SELECT d.* FROM yoao_learning_v1._model_deployment_rows d WHERE d.id = p_deployment;
    END IF;
END $$;
-- aap-statement-break
CREATE OR REPLACE FUNCTION yoao_learning_v1.advance_model_deployment_retirement(
    p_project uuid, p_version uuid, p_deployment uuid, p_check uuid, p_terminal boolean
)
RETURNS TABLE(advanced boolean, active_releases bigint, active_jobs bigint, retryable_failures bigint)
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
DECLARE v_registry uuid;
BEGIN
    SELECT d.registry_id INTO v_registry FROM public.trained_model_deployments d
    JOIN public.trained_model_versions v ON v.id = d.model_version_id
    WHERE v.project_id = p_project AND v.id = p_version
      AND d.id = p_deployment AND d.check_id = p_check
      AND (
          (p_terminal AND d.status = 'draining')
          OR (NOT p_terminal AND (
              d.status = 'ready'
              OR (d.status = 'checking' AND d.check_expires_at IS NOT NULL AND d.check_expires_at <= clock_timestamp())
          ))
      )
    FOR UPDATE OF d;
    IF NOT FOUND THEN RETURN; END IF;
    active_releases := 0;
    active_jobs := 0;
    retryable_failures := 0;
    IF p_terminal THEN
        active_releases := yoao_learning_v1.count_active_model_releases(ARRAY[p_deployment]);
        SELECT u.active_jobs, u.retryable_failures INTO active_jobs, retryable_failures
        FROM yoao_jobs_v1.frozen_deployment_usage(p_deployment, v_registry, p_version) u;
        IF active_releases > 0 OR active_jobs > 0 OR retryable_failures > 0 THEN
            advanced := false;
            RETURN NEXT;
            RETURN;
        END IF;
    END IF;
    UPDATE public.trained_model_deployments SET
        status = CASE WHEN p_terminal THEN 'retired' ELSE 'draining' END,
        check_id = CASE WHEN p_terminal THEN p_check ELSE gen_random_uuid() END,
        check_expires_at = NULL
    WHERE id = p_deployment;
    advanced := true;
    RETURN NEXT;
END $$;
-- aap-statement-break
ALTER TABLE public.training_preview_resource_leases
    ADD COLUMN IF NOT EXISTS fence_epoch bigint NOT NULL DEFAULT 0;
-- aap-statement-break
ALTER TABLE public.training_previews
    ADD COLUMN IF NOT EXISTS lease_fence_epoch bigint;
-- aap-statement-break
UPDATE public.training_previews AS p
SET lease_fence_epoch = l.fence_epoch
FROM public.training_preview_resource_leases AS l
WHERE l.preview_id = p.id AND p.lease_fence_epoch IS NULL;
-- aap-statement-break
UPDATE public.training_previews
SET completed_at = NULL
WHERE status IN ('queued','running','cancelling','lost') AND completed_at IS NOT NULL;
-- aap-statement-break
UPDATE public.training_previews
SET completed_at = COALESCE(completed_at, expires_at, created_at)
WHERE status IN ('succeeded','failed','cancelled','expired') AND completed_at IS NULL;
-- aap-statement-break
UPDATE public.training_previews
SET error_message = NULL
WHERE status = 'succeeded' AND error_message IS NOT NULL;
-- aap-statement-break
ALTER TABLE public.training_preview_resource_leases
    DROP CONSTRAINT IF EXISTS ck_training_preview_resource_lease_fence_epoch,
    ADD CONSTRAINT ck_training_preview_resource_lease_fence_epoch
        CHECK (fence_epoch >= 0);
-- aap-statement-break
ALTER TABLE public.training_previews
    DROP CONSTRAINT IF EXISTS ck_training_preview_lifecycle,
    DROP CONSTRAINT IF EXISTS ck_training_preview_succeeded_clean,
    ADD CONSTRAINT ck_training_preview_lifecycle
        CHECK (
            (status IN ('queued','running','cancelling','lost') AND completed_at IS NULL)
            OR (status IN ('succeeded','failed','cancelled','expired') AND completed_at IS NOT NULL)
        ),
    ADD CONSTRAINT ck_training_preview_succeeded_clean
        CHECK (status <> 'succeeded' OR error_message IS NULL);
-- aap-statement-break
CREATE OR REPLACE FUNCTION yoao_learning_v1.training_claim_preview(
    p_preview uuid, p_resource text, p_executor text, p_boot uuid,
    p_claim uuid, p_digest text, p_runtime jsonb, p_at timestamptz
)
RETURNS void
LANGUAGE plpgsql SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $function$
DECLARE
    v_fence_epoch bigint;
BEGIN
    UPDATE public.training_preview_resource_leases
    SET preview_id = p_preview, fence_epoch = fence_epoch + 1
    WHERE resource_id = p_resource AND preview_id IS NULL
      AND executor_id = p_executor AND boot_id = p_boot
    RETURNING fence_epoch INTO v_fence_epoch;
    IF NOT FOUND THEN RAISE EXCEPTION 'CPU lease changed' USING ERRCODE = '40001'; END IF;
    UPDATE public.training_previews
    SET status = 'running', executor_id = p_executor, boot_id = p_boot,
        claim_id = p_claim, lease_digest = p_digest, lease_fence_epoch = v_fence_epoch,
        runtime = p_runtime, started_at = p_at, heartbeat_at = p_at
    WHERE id = p_preview AND status = 'queued' AND resource_id = p_resource;
    IF NOT FOUND THEN RAISE EXCEPTION 'Training preview changed' USING ERRCODE = '40001'; END IF;
END;
$function$;
-- aap-statement-break
CREATE OR REPLACE FUNCTION yoao_learning_v1.training_heartbeat_preview(
    p_preview uuid, p_executor text, p_boot uuid, p_digest text, p_at timestamptz, p_stop_reason text
)
RETURNS boolean
LANGUAGE sql SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $function$
WITH seen AS (
    UPDATE public.training_previews AS p
    SET heartbeat_at = p_at,
        status = CASE
            WHEN p_stop_reason IS NULL AND p.status = 'lost' THEN 'running'
            WHEN p_stop_reason IS NULL THEN p.status
            WHEN p.status = 'lost' THEN 'lost'
            ELSE 'cancelling'
        END,
        error_message = COALESCE(p_stop_reason, p.error_message)
    FROM public.training_preview_resource_leases AS l
    WHERE p.id = p_preview AND l.resource_id = p.resource_id AND l.preview_id = p.id
      AND p.status IN ('running','lost','cancelling')
      AND p.executor_id = p_executor AND p.boot_id = p_boot AND p.lease_digest = p_digest
    RETURNING p.id, p.resource_id
), touched AS (
    UPDATE public.training_preview_resource_leases AS l SET last_seen_at = p_at FROM seen
    WHERE l.resource_id = seen.resource_id AND l.preview_id = seen.id RETURNING 1
) SELECT EXISTS (SELECT FROM touched);
$function$;
-- aap-statement-break
CREATE OR REPLACE FUNCTION yoao_learning_v1.training_finish_executor_preview(
    p_preview uuid, p_executor text, p_boot uuid, p_digest text, p_exited boolean, p_status text,
    p_at timestamptz, p_error text, p_finish_digest text, p_artifacts jsonb
)
RETURNS boolean
LANGUAGE sql SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $function$
WITH finished AS (
    UPDATE public.training_previews AS p
    SET status = p_status,
        completed_at = p_at,
        error_message = CASE WHEN p_status = 'succeeded' THEN NULL ELSE p_error END,
        finish_digest = p_finish_digest,
        artifacts = COALESCE(p_artifacts, p.artifacts)
    FROM public.training_preview_resource_leases AS l
    WHERE p.id = p_preview AND l.resource_id = p.resource_id AND l.preview_id = p.id
      AND p.status IN ('running','cancelling','lost')
      AND p.executor_id = p_executor AND p.boot_id = p_boot AND p.lease_digest = p_digest
      AND p_exited AND p_finish_digest IS NOT NULL AND p_status IN ('succeeded','failed','cancelled')
      AND (p.status <> 'cancelling' OR p_status = 'cancelled')
    RETURNING p.id, p.resource_id
), released AS (
    UPDATE public.training_preview_resource_leases AS l SET preview_id = NULL FROM finished
    WHERE l.resource_id = finished.resource_id AND l.preview_id = finished.id RETURNING 1
) SELECT EXISTS (SELECT FROM released);
$function$;
-- aap-statement-break
CREATE OR REPLACE FUNCTION yoao_learning_v1.training_cancel_preview(p_preview uuid, p_error text)
RETURNS boolean
LANGUAGE sql SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $function$
WITH stopping AS (
    UPDATE public.training_previews
    SET status = CASE WHEN status = 'lost' THEN 'lost' ELSE 'cancelling' END,
        error_message = p_error
    WHERE id = p_preview AND status IN ('running','cancelling','lost') RETURNING 1
) SELECT EXISTS (SELECT FROM stopping);
$function$;
-- aap-statement-break
CREATE OR REPLACE FUNCTION yoao_learning_v1.training_preview_cleanup_expire(p_preview uuid, p_at timestamptz)
RETURNS boolean
LANGUAGE sql SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $function$
WITH expired AS (
    UPDATE public.training_previews
    SET status = 'expired',
        completed_at = COALESCE(completed_at, p_at)
    WHERE id = p_preview AND expires_at <= p_at AND status IN ('succeeded','failed','cancelled','expired')
      AND NOT yoao_learning_v1.training_preview_has_lease(p_preview) RETURNING 1
) SELECT EXISTS (SELECT FROM expired);
$function$;
-- aap-statement-break
CREATE OR REPLACE FUNCTION yoao_learning_v1.training_recover_preview(
    p_preview uuid, p_executor text, p_boot uuid, p_digest text,
    p_exited boolean, p_status text, p_at timestamptz, p_error text,
    p_recovery_boot uuid, p_exclusive boolean
)
RETURNS boolean
LANGUAGE sql SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $function$
WITH recovered AS (
    UPDATE public.training_previews AS p
    SET status = p_status,
        completed_at = p_at,
        error_message = p_error,
        runtime = p.runtime || jsonb_build_object('recovery_boot_id', p_recovery_boot)
    FROM public.training_preview_resource_leases AS l
    WHERE p.id = p_preview AND l.resource_id = p.resource_id AND l.preview_id = p.id
      AND p.status IN ('running','cancelling','lost')
      AND p.executor_id = p_executor AND p.boot_id = p_boot AND p.lease_digest = p_digest
      AND p_exited AND p_exclusive AND p_recovery_boot IS NOT NULL AND p_recovery_boot <> p_boot
      AND p_status IN ('failed','cancelled')
      AND (p.status <> 'cancelling' OR p_status = 'cancelled')
    RETURNING p.id, p.resource_id
), released AS (
    UPDATE public.training_preview_resource_leases AS l
    SET preview_id = NULL, fence_epoch = l.fence_epoch + 1
    FROM recovered
    WHERE l.resource_id = recovered.resource_id AND l.preview_id = recovered.id RETURNING 1
) SELECT EXISTS (SELECT FROM released);
$function$;
-- aap-statement-break
REVOKE ALL ON FUNCTION yoao_learning_v1.training_recover_preview(uuid,text,uuid,text,boolean,text,timestamptz,text,uuid,boolean) FROM PUBLIC;
-- aap-statement-break
CREATE OR REPLACE FUNCTION yoao_learning_v1.training_force_release_preview_lease(
    p_resource_id text,
    p_expected_preview_id uuid,
    p_expected_fence_epoch bigint,
    p_at timestamptz,
    p_error text
)
RETURNS TABLE(
    released boolean,
    fence_epoch bigint,
    released_preview_id uuid,
    async_job_id uuid
)
LANGUAGE plpgsql SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $function$
DECLARE
    v_lease public.training_preview_resource_leases%ROWTYPE;
    v_preview public.training_previews%ROWTYPE;
    v_next_epoch bigint;
BEGIN
    SELECT l.* INTO v_lease
    FROM public.training_preview_resource_leases AS l
    WHERE l.resource_id = p_resource_id
    FOR UPDATE;
    IF NOT FOUND THEN
        RETURN QUERY SELECT false, NULL::bigint, NULL::uuid, NULL::uuid;
        RETURN;
    END IF;
    IF p_expected_fence_epoch IS NOT NULL AND v_lease.fence_epoch <> p_expected_fence_epoch THEN
        RETURN QUERY SELECT false, v_lease.fence_epoch, v_lease.preview_id, NULL::uuid;
        RETURN;
    END IF;
    IF p_expected_preview_id IS NOT NULL AND v_lease.preview_id IS DISTINCT FROM p_expected_preview_id THEN
        RETURN QUERY SELECT false, v_lease.fence_epoch, v_lease.preview_id, NULL::uuid;
        RETURN;
    END IF;

    v_next_epoch := v_lease.fence_epoch + 1;
    IF v_lease.preview_id IS NOT NULL THEN
        SELECT p.* INTO v_preview
        FROM public.training_previews AS p
        WHERE p.id = v_lease.preview_id
        FOR UPDATE;
        IF v_preview.id IS NOT NULL AND v_preview.status IN ('queued','running','cancelling','lost') THEN
            UPDATE public.training_previews
            SET status = 'failed', completed_at = p_at, error_message = p_error
            WHERE id = v_preview.id;
        END IF;
    END IF;

    UPDATE public.training_preview_resource_leases
    SET preview_id = NULL, fence_epoch = v_next_epoch
    WHERE resource_id = p_resource_id;

    RETURN QUERY SELECT true, v_next_epoch, v_preview.id, v_preview.async_job_id;
END;
$function$;
-- aap-statement-break
REVOKE ALL ON FUNCTION yoao_learning_v1.training_force_release_preview_lease(text,uuid,bigint,timestamptz,text) FROM PUBLIC;
