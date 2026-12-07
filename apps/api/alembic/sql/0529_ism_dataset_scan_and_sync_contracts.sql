UPDATE public.dataset_scan_runs
SET phase = 'enumerating'
WHERE phase NOT IN ('enumerating', 'resume_validation', 'validating');
-- aap-statement-break
UPDATE public.dataset_scan_runs
SET complete = (status = 'completed')
WHERE complete IS DISTINCT FROM (status = 'completed');
-- aap-statement-break
UPDATE public.dataset_scan_runs
SET error_code = NULL
WHERE status = 'completed' AND error_code IS NOT NULL;
-- aap-statement-break
UPDATE public.dataset_scan_runs
SET completed_at = NULL, lease_token = NULL
WHERE status = 'pending' AND (completed_at IS NOT NULL OR lease_token IS NOT NULL);
-- aap-statement-break
UPDATE public.dataset_scan_runs
SET completed_at = NULL,
    lease_token = COALESCE(lease_token, pg_catalog.gen_random_uuid()),
    lease_expires_at = COALESCE(lease_expires_at, created_at + interval '60 seconds')
WHERE status = 'running'
  AND (completed_at IS NOT NULL OR lease_token IS NULL OR lease_expires_at IS NULL);
-- aap-statement-break
UPDATE public.dataset_scan_runs
SET completed_at = COALESCE(completed_at, created_at),
    lease_token = NULL,
    lease_expires_at = NULL
WHERE status IN ('completed', 'failed', 'cancelled')
  AND (completed_at IS NULL OR lease_token IS NOT NULL OR lease_expires_at IS NOT NULL);
-- aap-statement-break
ALTER TABLE public.dataset_scan_runs
    DROP CONSTRAINT IF EXISTS ck_dataset_scan_phase,
    DROP CONSTRAINT IF EXISTS ck_dataset_scan_complete_binding,
    DROP CONSTRAINT IF EXISTS ck_dataset_scan_lifecycle,
    DROP CONSTRAINT IF EXISTS ck_dataset_scan_completed_clean,
    ADD CONSTRAINT ck_dataset_scan_phase
        CHECK (phase IN ('enumerating','resume_validation','validating')),
    ADD CONSTRAINT ck_dataset_scan_complete_binding
        CHECK (complete = (status = 'completed')),
    ADD CONSTRAINT ck_dataset_scan_lifecycle
        CHECK (
            (status = 'pending' AND completed_at IS NULL AND lease_token IS NULL)
            OR (status = 'running' AND completed_at IS NULL AND lease_token IS NOT NULL AND lease_expires_at IS NOT NULL)
            OR (status IN ('completed','failed','cancelled') AND completed_at IS NOT NULL AND lease_token IS NULL AND lease_expires_at IS NULL)
        ),
    ADD CONSTRAINT ck_dataset_scan_completed_clean
        CHECK (status <> 'completed' OR error_code IS NULL);
-- aap-statement-break
UPDATE public.dataset_registration_runs
SET error_code = NULL
WHERE status = 'completed' AND error_code IS NOT NULL;
-- aap-statement-break
UPDATE public.dataset_registration_runs
SET completed_at = NULL, lease_token = NULL
WHERE status = 'pending' AND (completed_at IS NOT NULL OR lease_token IS NOT NULL);
-- aap-statement-break
UPDATE public.dataset_registration_runs
SET completed_at = NULL,
    lease_token = COALESCE(lease_token, pg_catalog.gen_random_uuid()),
    lease_expires_at = COALESCE(lease_expires_at, created_at + interval '60 seconds')
WHERE status = 'running'
  AND (completed_at IS NOT NULL OR lease_token IS NULL OR lease_expires_at IS NULL);
-- aap-statement-break
UPDATE public.dataset_registration_runs
SET completed_at = COALESCE(completed_at, created_at),
    lease_token = NULL,
    lease_expires_at = NULL
WHERE status IN ('completed', 'failed', 'cancelled')
  AND (completed_at IS NULL OR lease_token IS NOT NULL OR lease_expires_at IS NOT NULL);
-- aap-statement-break
ALTER TABLE public.dataset_registration_runs
    DROP CONSTRAINT IF EXISTS ck_dataset_registration_lifecycle,
    DROP CONSTRAINT IF EXISTS ck_dataset_registration_completed_clean,
    ADD CONSTRAINT ck_dataset_registration_lifecycle
        CHECK (
            (status = 'pending' AND completed_at IS NULL AND lease_token IS NULL)
            OR (status = 'running' AND completed_at IS NULL AND lease_token IS NOT NULL AND lease_expires_at IS NOT NULL)
            OR (status IN ('completed','failed','cancelled') AND completed_at IS NOT NULL AND lease_token IS NULL AND lease_expires_at IS NULL)
        ),
    ADD CONSTRAINT ck_dataset_registration_completed_clean
        CHECK (status <> 'completed' OR error_code IS NULL);
-- aap-statement-break
UPDATE public.dataset_registration_entries
SET error_code = 'registration_entry_failed'
WHERE state = 'error' AND error_code IS NULL;
-- aap-statement-break
UPDATE public.dataset_registration_entries
SET error_code = NULL
WHERE state <> 'error' AND error_code IS NOT NULL;
-- aap-statement-break
UPDATE public.dataset_registration_entries
SET attempts = GREATEST(attempts, 0),
    original_estimated_bytes = GREATEST(original_estimated_bytes, 0),
    preview_estimated_bytes = CASE
        WHEN preview_estimated_bytes IS NOT NULL AND preview_estimated_bytes < 0 THEN 0
        ELSE preview_estimated_bytes
    END
WHERE attempts < 0 OR original_estimated_bytes < 0
   OR (preview_estimated_bytes IS NOT NULL AND preview_estimated_bytes < 0);
-- aap-statement-break
ALTER TABLE public.dataset_registration_entries
    DROP CONSTRAINT IF EXISTS ck_dataset_registration_entry_error,
    DROP CONSTRAINT IF EXISTS ck_dataset_registration_entry_nonnegative,
    ADD CONSTRAINT ck_dataset_registration_entry_error
        CHECK ((state = 'error' AND error_code IS NOT NULL) OR (state <> 'error' AND error_code IS NULL)),
    ADD CONSTRAINT ck_dataset_registration_entry_nonnegative
        CHECK (attempts >= 0 AND original_estimated_bytes >= 0 AND (preview_estimated_bytes IS NULL OR preview_estimated_bytes >= 0));
-- aap-statement-break
UPDATE public.dataset_source_sync_schedules
SET dispatch_token = NULL, dispatch_expires_at = NULL
WHERE (dispatch_token IS NULL) <> (dispatch_expires_at IS NULL);
-- aap-statement-break
UPDATE public.dataset_source_sync_schedules
SET next_run_at = NULL
WHERE state = 'awaiting_review' AND next_run_at IS NOT NULL;
-- aap-statement-break
UPDATE public.dataset_source_sync_schedules
SET state = 'idle'
WHERE (state = 'scanning' AND scan_id IS NULL)
   OR (state IN ('preflighting','awaiting_review','registering') AND registration_id IS NULL);
-- aap-statement-break
ALTER TABLE public.dataset_source_sync_schedules
    DROP CONSTRAINT IF EXISTS ck_source_sync_dispatch_lease,
    DROP CONSTRAINT IF EXISTS ck_source_sync_blocked_disabled,
    DROP CONSTRAINT IF EXISTS ck_source_sync_state_refs,
    ADD CONSTRAINT ck_source_sync_dispatch_lease
        CHECK ((dispatch_token IS NULL) = (dispatch_expires_at IS NULL)),
    ADD CONSTRAINT ck_source_sync_state_refs
        CHECK (
            (state <> 'scanning' OR scan_id IS NOT NULL)
            AND (state NOT IN ('preflighting','awaiting_review','registering') OR registration_id IS NOT NULL)
            AND (state <> 'awaiting_review' OR next_run_at IS NULL)
        );
-- aap-statement-break
CREATE OR REPLACE FUNCTION yoao_assets_v1.start_dataset_scan(
    p_actor_id uuid, p_source_id uuid, p_snapshot jsonb
)
RETURNS uuid
LANGUAGE plpgsql VOLATILE SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $function$
DECLARE
    v_source public.dataset_sources;
    v_run_id uuid := pg_catalog.gen_random_uuid();
BEGIN
    v_source := yoao_assets_v1._lock_dataset_directory_source(p_source_id);
    IF v_source.id IS NULL OR NOT v_source.enabled OR v_source.unregistered_at IS NOT NULL
        OR v_source.dataset_id IS NULL
        OR NOT yoao_assets_v1.dataset_source_visible(p_actor_id, p_source_id) THEN
        RETURN NULL;
    END IF;
    INSERT INTO public.dataset_scan_runs (id, source_id, snapshot, lease_expires_at)
    VALUES (v_run_id, p_source_id, pg_catalog.jsonb_build_object(
        'source_revision', v_source.config_revision, 'config', v_source.config,
        'location_revision', p_snapshot -> 'location_revision',
        'maintenance_revision', p_snapshot -> 'maintenance_revision',
        'dataset_lifecycle_revision', p_snapshot -> 'dataset_lifecycle_revision',
        'anchor', p_snapshot -> 'anchor', 'scan_host_id', p_snapshot -> 'scan_host_id',
        'budget', pg_catalog.jsonb_build_object('max_entries', 50000, 'max_directories', 5000)
    ), pg_catalog.clock_timestamp() + interval '300 seconds');
    INSERT INTO public.dataset_scan_entries (run_id, path_digest, relative_path, kind, state, observed)
    VALUES (v_run_id, pg_catalog.encode(pg_catalog.sha256(''::bytea), 'hex'), '', 'directory', 'pending', '{}'::jsonb);
    RETURN v_run_id;
END
$function$;
-- aap-statement-break
CREATE OR REPLACE FUNCTION yoao_assets_v1.bind_dataset_scan_attempt(
    p_run_id uuid, p_previous_job_id uuid, p_generation integer, p_job_id uuid,
    p_api_key_id uuid, p_key_proof text
)
RETURNS boolean
LANGUAGE plpgsql VOLATILE SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $function$
DECLARE
    v_run public.dataset_scan_runs;
BEGIN
    v_run := yoao_assets_v1._lock_dataset_scan(p_run_id);
    IF v_run.id IS NULL OR v_run.async_job_id IS DISTINCT FROM p_previous_job_id
        OR v_run.generation IS DISTINCT FROM p_generation OR v_run.complete
        OR (v_run.status = 'running' AND v_run.lease_expires_at > pg_catalog.clock_timestamp())
        OR NOT EXISTS (
            SELECT 1 FROM yoao_jobs_v1.read_job_for_update(p_job_id) AS job
            JOIN public.dataset_sources AS source ON source.id = v_run.source_id
            WHERE job.kind = 'dataset_scan' AND job.status = 'pending'
              AND job.celery_task_id IS NOT NULL AND job.id IS DISTINCT FROM p_previous_job_id
              AND job.payload ->> 'run_id' = p_run_id::text
              AND job.payload ->> 'source_id' = source.id::text
              AND job.payload ->> 'dataset_id' = source.dataset_id::text
              AND yoao_assets_v1.dataset_source_visible(job.user_id, source.id)
        ) THEN
        RETURN false;
    END IF;
    UPDATE public.dataset_scan_runs AS run
    SET async_job_id = p_job_id, status = 'pending', error_code = NULL, complete = false,
        completed_at = NULL, lease_token = NULL,
        lease_expires_at = pg_catalog.clock_timestamp() + interval '300 seconds',
        snapshot = run.snapshot || pg_catalog.jsonb_build_object('api_key_id', p_api_key_id, 'key_proof', p_key_proof)
    WHERE run.id = p_run_id;
    RETURN true;
END
$function$;
-- aap-statement-break
CREATE OR REPLACE FUNCTION yoao_assets_v1.settle_dataset_scan(
    p_run_id uuid, p_job_id uuid, p_task_id text, p_generation integer, p_lease_token uuid,
    p_previous_status text, p_status text, p_code text
)
RETURNS boolean
LANGUAGE plpgsql VOLATILE SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $function$
DECLARE
    v_run public.dataset_scan_runs;
    v_at timestamptz;
    v_complete boolean := p_status = 'completed';
BEGIN
    v_run := yoao_assets_v1._lock_dataset_scan(p_run_id);
    IF v_run.id IS NULL OR v_run.status NOT IN ('pending', 'running')
        OR v_run.status IS DISTINCT FROM p_previous_status
        OR v_run.async_job_id IS DISTINCT FROM p_job_id
        OR v_run.generation IS DISTINCT FROM p_generation
        OR v_run.lease_token IS DISTINCT FROM p_lease_token
        OR p_status IS NULL OR p_status NOT IN ('completed', 'failed', 'cancelled') THEN
        RETURN false;
    END IF;
    IF v_complete THEN
        IF v_run.status <> 'running' OR p_code IS NOT NULL THEN
            RETURN false;
        END IF;
        IF EXISTS (
            SELECT 1 FROM public.dataset_sources AS source
            JOIN public.storage_locations AS location ON location.id = source.location_id
            WHERE source.id = v_run.source_id AND location.kind = 's3'
        ) THEN
            IF NOT EXISTS (
                SELECT 1 FROM public.dataset_scan_entries AS entry
                WHERE entry.run_id = p_run_id AND entry.relative_path = ''
                  AND entry.kind = 'directory' AND entry.state = 'captured'
            ) THEN
                RETURN false;
            END IF;
        ELSIF v_run.phase <> 'validating' OR EXISTS (
            SELECT 1 FROM public.dataset_scan_entries AS entry
            WHERE entry.run_id = p_run_id AND entry.kind = 'directory'
              AND (entry.state = 'pending' OR
                   (entry.state = 'captured' AND entry.validated_generation <> p_generation))
        ) THEN
            RETURN false;
        END IF;
    END IF;
    v_at := pg_catalog.clock_timestamp();
    IF p_job_id IS NOT NULL AND NOT yoao_jobs_v1.settle_dataset_scan_job(
        p_job_id, p_task_id, p_status, v_at, p_code,
        v_run.counts || pg_catalog.jsonb_build_object('complete', v_complete, 'error_code', p_code, 'run_id', v_run.id)
    ) THEN
        RETURN false;
    END IF;
    UPDATE public.dataset_scan_runs AS run
    SET status = p_status, error_code = p_code, complete = v_complete, completed_at = v_at,
        lease_token = NULL, lease_expires_at = NULL
    WHERE run.id = p_run_id;
    UPDATE public.dataset_source_sync_schedules AS s
    SET next_check_at = LEAST(s.next_check_at, v_at)
    WHERE s.source_id = v_run.source_id
      AND s.scan_id = p_run_id
      AND s.enabled
      AND s.state = 'scanning';
    RETURN true;
END
$function$;
-- aap-statement-break
CREATE OR REPLACE FUNCTION yoao_assets_v1.due_expired_dataset_scans(
    p_stamp timestamptz, p_limit integer
)
RETURNS SETOF uuid
LANGUAGE sql STABLE SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $function$
    SELECT r.id
    FROM public.dataset_scan_runs AS r
    WHERE (r.status = 'running' AND r.lease_expires_at IS NOT NULL AND r.lease_expires_at <= p_stamp)
       OR (r.status = 'pending' AND COALESCE(r.lease_expires_at, r.created_at + interval '300 seconds') <= p_stamp)
    ORDER BY COALESCE(r.lease_expires_at, r.created_at + interval '300 seconds'), r.id
    LIMIT GREATEST(1, LEAST(COALESCE(p_limit, 100), 200))
$function$;
-- aap-statement-break
REVOKE ALL ON FUNCTION yoao_assets_v1.due_expired_dataset_scans(timestamptz, integer) FROM PUBLIC;
-- aap-statement-break
CREATE OR REPLACE FUNCTION yoao_assets_v1._transition_directory_registration_entry(
    p_run_id uuid, p_digest text, p_expected text, p_state text, p_error text, p_item_id uuid
)
RETURNS integer LANGUAGE plpgsql VOLATILE SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $function$
DECLARE
    v_entry public.dataset_registration_entries;
    v_run public.dataset_registration_runs;
    v_counts jsonb;
    v_drop_estimate boolean;
    v_error text;
BEGIN
    SELECT r.* INTO v_run FROM public.dataset_registration_runs AS r WHERE r.id = p_run_id FOR UPDATE;
    SELECT e.* INTO v_entry FROM public.dataset_registration_entries AS e
    WHERE e.run_id = p_run_id AND e.path_digest = p_digest AND e.state = p_expected FOR UPDATE;
    IF NOT FOUND THEN RETURN NULL; END IF;
    v_counts := v_run.counts;
    v_drop_estimate := v_run.phase = 'preflight' AND p_expected = 'ready'
                       AND p_state NOT IN ('ready', 'registered', 'unchanged');
    IF v_drop_estimate THEN
        v_counts := v_counts || pg_catalog.jsonb_build_object(
            'preview_estimated_bytes', (v_counts ->> 'preview_estimated_bytes')::bigint - coalesce(v_entry.preview_estimated_bytes, 0),
            'preview_estimated_count', coalesce((v_counts ->> 'preview_estimated_count')::bigint, 0) - (v_entry.preview_estimated_bytes IS NOT NULL)::int,
            'preview_estimate_error_count', coalesce((v_counts ->> 'preview_estimate_error_count')::bigint, 0) - (v_entry.preview_error IS NOT NULL)::int,
            'original_estimated_bytes', coalesce((v_counts ->> 'original_estimated_bytes')::bigint, 0) - v_entry.original_estimated_bytes
        );
    END IF;
    IF p_expected <> p_state THEN
        v_counts := v_counts || pg_catalog.jsonb_build_object(
            p_expected || '_count', (v_counts ->> (p_expected || '_count'))::bigint - 1,
            p_state || '_count', (v_counts ->> (p_state || '_count'))::bigint + 1
        );
    END IF;
    v_error := CASE WHEN p_state = 'error' THEN COALESCE(NULLIF(p_error, ''), 'registration_entry_failed') ELSE NULL END;
    UPDATE public.dataset_registration_entries AS e
    SET state = p_state, error_code = v_error, item_id = coalesce(p_item_id, e.item_id), attempts = e.attempts + 1,
        preview_estimated_bytes = CASE WHEN v_drop_estimate THEN NULL ELSE e.preview_estimated_bytes END,
        preview_error = CASE WHEN v_drop_estimate THEN NULL ELSE e.preview_error END,
        original_estimated_bytes = CASE WHEN v_drop_estimate THEN 0 ELSE e.original_estimated_bytes END
    WHERE e.run_id = p_run_id AND e.path_digest = p_digest;
    UPDATE public.dataset_registration_runs AS r SET counts = v_counts WHERE r.id = p_run_id;
    RETURN v_entry.attempts + 1;
END
$function$;
-- aap-statement-break
CREATE OR REPLACE FUNCTION yoao_assets_v1.open_directory_registration_attempt(
    p_run_id uuid, p_previous_job uuid, p_job_id uuid, p_actor_id uuid, p_key_id uuid, p_key_proof text
)
RETURNS boolean LANGUAGE plpgsql VOLATILE SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $function$
DECLARE
    v_run public.dataset_registration_runs;
    v_stamp timestamptz := pg_catalog.clock_timestamp();
BEGIN
    UPDATE public.dataset_registration_runs AS r
    SET snapshot = r.snapshot || pg_catalog.jsonb_build_object('actor_id', p_actor_id, 'api_key_id', p_key_id, 'key_proof', p_key_proof),
        comparison_complete = CASE WHEN r.phase = 'preflight' THEN false ELSE r.comparison_complete END,
        async_job_id = p_job_id, status = 'pending', error_code = NULL, completed_at = NULL,
        lease_token = NULL, lease_expires_at = v_stamp
    FROM yoao_jobs_v1.read_job(p_job_id) AS j
    WHERE r.id = p_run_id AND r.async_job_id IS NOT DISTINCT FROM p_previous_job
      AND j.kind = 'dataset_registration' AND j.status = 'pending' AND j.user_id = p_actor_id
      AND j.payload ->> 'registration_id' = r.id::text AND j.payload ->> 'stage' = r.phase
      AND yoao_assets_v1.dataset_source_visible(p_actor_id, r.source_id)
      AND (r.status <> 'running' OR r.lease_expires_at IS NULL OR r.lease_expires_at <= v_stamp)
    RETURNING r.* INTO v_run;
    IF NOT FOUND THEN RETURN false; END IF;
    IF v_run.phase = 'preflight' THEN
        UPDATE public.dataset_source_sync_schedules AS s
        SET state = 'preflighting', next_check_at = LEAST(s.next_check_at, v_stamp)
        WHERE s.source_id = v_run.source_id AND s.registration_id = p_run_id
          AND s.state IN ('registering', 'awaiting_review');
    ELSIF v_run.phase = 'registering' THEN
        UPDATE public.dataset_source_sync_schedules AS s
        SET state = 'registering', next_check_at = LEAST(s.next_check_at, v_stamp)
        WHERE s.source_id = v_run.source_id AND s.registration_id = p_run_id
          AND s.state IN ('preflighting', 'awaiting_review');
    END IF;
    RETURN true;
END
$function$;
-- aap-statement-break
CREATE OR REPLACE FUNCTION yoao_assets_v1.finish_directory_registration(
    p_run_id uuid, p_job_id uuid, p_task_id text, p_status text, p_code text
)
RETURNS boolean LANGUAGE plpgsql VOLATILE SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $function$
DECLARE
    v_run public.dataset_registration_runs;
    v_stamp timestamptz := pg_catalog.clock_timestamp();
    v_code text;
BEGIN
    IF p_status NOT IN ('completed', 'cancelled', 'failed') THEN RETURN false; END IF;
    v_code := CASE WHEN p_status = 'completed' THEN NULL ELSE p_code END;
    SELECT r.* INTO v_run FROM public.dataset_registration_runs AS r
    WHERE r.id = p_run_id AND r.async_job_id IS NOT DISTINCT FROM p_job_id AND r.status IN ('pending', 'running');
    IF NOT FOUND THEN RETURN false; END IF;
    IF p_job_id IS NOT NULL AND NOT yoao_jobs_v1.transition_directory_registration_job(
        p_job_id, p_run_id, p_task_id, p_status, NULL, v_stamp, v_code,
        v_run.counts || pg_catalog.jsonb_build_object('registration_id', p_run_id, 'phase', v_run.phase, 'error_code', v_code)
    ) THEN RETURN false; END IF;
    UPDATE public.dataset_registration_runs AS r
    SET status = p_status, error_code = v_code, lease_token = NULL, lease_expires_at = NULL, completed_at = v_stamp,
        comparison_complete = CASE WHEN r.phase <> 'preflight' THEN r.comparison_complete
            ELSE p_status = 'completed' AND coalesce(r.snapshot -> 'comparison_schema' = '1'::jsonb, false) END
    WHERE r.id = p_run_id AND r.async_job_id IS NOT DISTINCT FROM p_job_id AND r.status IN ('pending', 'running');
    IF NOT FOUND THEN RETURN false; END IF;
    UPDATE public.dataset_source_sync_schedules AS s
    SET next_check_at = LEAST(s.next_check_at, v_stamp)
    WHERE s.source_id = v_run.source_id
      AND s.registration_id = p_run_id
      AND s.enabled
      AND s.state IN ('preflighting', 'registering');
    RETURN true;
END
$function$;
-- aap-statement-break
CREATE OR REPLACE FUNCTION yoao_assets_v1.confirm_directory_registration(p_run_id uuid, p_job_id uuid, p_generation integer, p_scope text)
RETURNS boolean LANGUAGE plpgsql VOLATILE SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $function$
DECLARE
    v_count bigint;
    v_source_id uuid;
    v_stamp timestamptz := pg_catalog.clock_timestamp();
BEGIN
    UPDATE public.dataset_registration_runs AS r
    SET phase = 'registering', snapshot = r.snapshot || pg_catalog.jsonb_build_object('registration_scope', p_scope)
    WHERE r.id = p_run_id AND r.async_job_id IS NOT DISTINCT FROM p_job_id AND r.generation = p_generation
      AND r.phase = 'preflight' AND r.status = 'completed'
      AND (p_scope = 'all_safe' OR (p_scope = 'additions_only' AND r.comparison_complete))
    RETURNING r.source_id INTO v_source_id;
    IF NOT FOUND THEN RETURN false; END IF;
    IF p_scope = 'additions_only' THEN
        UPDATE public.dataset_registration_entries AS e SET state = 'unchanged'
        FROM public.dataset_source_changes AS c
        WHERE e.run_id = p_run_id AND e.state = 'ready' AND c.run_id = e.run_id
          AND c.path_digest = e.path_digest AND c.kind = 'unchanged';
        GET DIAGNOSTICS v_count = ROW_COUNT;
        UPDATE public.dataset_registration_runs AS r SET counts = r.counts || pg_catalog.jsonb_build_object(
            'ready_count', (r.counts ->> 'ready_count')::bigint - v_count,
            'unchanged_count', (r.counts ->> 'unchanged_count')::bigint + v_count
        ) WHERE r.id = p_run_id;
    END IF;
    UPDATE public.dataset_source_sync_schedules AS s
    SET state = 'registering', next_check_at = LEAST(s.next_check_at, v_stamp)
    WHERE s.source_id = v_source_id AND s.registration_id = p_run_id
      AND s.state IN ('preflighting', 'awaiting_review');
    RETURN true;
END
$function$;
-- aap-statement-break
CREATE OR REPLACE FUNCTION yoao_assets_v1.retry_directory_registration_entry(p_run_id uuid, p_generation integer, p_digest text)
RETURNS text LANGUAGE plpgsql VOLATILE SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $function$
DECLARE
    v_run public.dataset_registration_runs;
    v_kind text;
    v_verified boolean;
    v_state text;
    v_stamp timestamptz := pg_catalog.clock_timestamp();
BEGIN
    SELECT r.* INTO v_run FROM public.dataset_registration_runs AS r
    WHERE r.id = p_run_id AND r.generation = p_generation
      AND (r.status <> 'running' OR r.lease_expires_at IS NULL OR r.lease_expires_at <= v_stamp) FOR UPDATE;
    IF NOT FOUND THEN RETURN 'active_lease'; END IF;
    IF NOT EXISTS (SELECT 1 FROM public.dataset_registration_entries AS e
        WHERE e.run_id = p_run_id AND e.path_digest = p_digest AND e.state = 'error') THEN RETURN 'entry_not_failed'; END IF;
    IF v_run.snapshot -> 'comparison_schema' = '1'::jsonb THEN
        SELECT c.kind INTO v_kind FROM public.dataset_source_changes AS c WHERE c.run_id = p_run_id AND c.path_digest = p_digest;
        IF v_kind IS NULL OR v_kind = 'changed' THEN RETURN 'source_change_requires_rescan'; END IF;
        IF v_run.phase = 'registering' AND v_run.snapshot ->> 'registration_scope' = 'additions_only' AND v_kind <> 'added' THEN
            RETURN 'registration_scope_changed';
        END IF;
    END IF;
    SELECT e.verified_content ->> 'sha256' IS NOT NULL INTO v_verified
    FROM public.dataset_scan_entries AS e WHERE e.run_id = v_run.scan_run_id AND e.path_digest = p_digest;
    v_state := CASE WHEN v_verified AND v_run.phase = 'registering' THEN 'ready' ELSE 'pending' END;
    PERFORM yoao_assets_v1._transition_directory_registration_entry(p_run_id, p_digest, 'error', v_state, NULL, NULL);
    UPDATE public.dataset_registration_entries AS e SET refresh_unverified = NOT v_verified
    WHERE e.run_id = p_run_id AND e.path_digest = p_digest;
    IF v_state = 'pending' THEN
        UPDATE public.dataset_registration_runs AS r SET phase = 'preflight' WHERE r.id = p_run_id;
        UPDATE public.dataset_source_sync_schedules AS s
        SET state = 'preflighting',
            next_check_at = LEAST(s.next_check_at, v_stamp)
        WHERE s.source_id = v_run.source_id
          AND s.registration_id = p_run_id
          AND s.state IN ('registering', 'awaiting_review');
    END IF;
    RETURN NULL;
END
$function$;
-- aap-statement-break
CREATE OR REPLACE FUNCTION yoao_assets_v1.settle_directory_sync_wakeup(
    p_source_id uuid, p_revision integer, p_token uuid, p_outcome text, p_run_id uuid,
    p_error text, p_stamp timestamptz
)
RETURNS boolean LANGUAGE plpgsql VOLATILE SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $function$
DECLARE
    v_row public.dataset_source_sync_schedules;
    v_next_check timestamptz := p_stamp + interval '60 seconds';
    v_settling boolean := p_outcome <> 'probing';
BEGIN
    SELECT s.* INTO v_row FROM public.dataset_source_sync_schedules AS s
    WHERE s.source_id = p_source_id AND s.revision = p_revision AND s.dispatch_token = p_token
        AND s.enabled AND s.dispatch_expires_at > pg_catalog.clock_timestamp() FOR UPDATE;
    IF NOT FOUND THEN RETURN false; END IF;
    CASE p_outcome
        WHEN 'probing' THEN NULL;
        WHEN 'started_scan' THEN
            IF v_row.state <> 'idle' THEN RETURN false; END IF;
            UPDATE public.dataset_scan_runs AS r
            SET snapshot = r.snapshot || pg_catalog.jsonb_build_object('sync_source_id', p_source_id,
                'sync_actor_id', v_row.actor_id, 'sync_new_file_policy', v_row.new_file_policy)
            WHERE r.id = p_run_id AND r.source_id = p_source_id AND r.status = 'pending'
                AND r.generation = 0 AND NOT (r.snapshot ? 'sync_source_id')
                AND r.snapshot ->> 'api_key_id' IS NOT DISTINCT FROM v_row.api_key_id::text
                AND r.snapshot ->> 'key_proof' IS NOT DISTINCT FROM v_row.key_proof;
            IF NOT FOUND THEN RETURN false; END IF;
            v_row.scan_id := p_run_id;
            v_row.registration_id := NULL;
            v_row.state := 'scanning';
            v_row.last_started_at := p_stamp;
            v_row.last_error := NULL;
        WHEN 'started_preflight' THEN
            IF v_row.state <> 'scanning' THEN RETURN false; END IF;
            UPDATE public.dataset_registration_runs AS r
            SET snapshot = r.snapshot || pg_catalog.jsonb_build_object('sync_source_id', p_source_id,
                'sync_actor_id', v_row.actor_id, 'sync_new_file_policy', coalesce(s.snapshot ->> 'sync_new_file_policy', 'manual'))
            FROM public.dataset_scan_runs AS s
            WHERE r.id = p_run_id AND r.source_id = p_source_id AND r.status = 'pending'
                AND r.phase = 'preflight' AND r.generation = 0 AND NOT (r.snapshot ? 'sync_source_id')
                AND r.scan_run_id = s.id AND s.id = v_row.scan_id
                AND r.snapshot ->> 'actor_id' = v_row.actor_id::text
                AND r.snapshot ->> 'api_key_id' IS NOT DISTINCT FROM v_row.api_key_id::text
                AND r.snapshot ->> 'key_proof' IS NOT DISTINCT FROM v_row.key_proof;
            IF NOT FOUND THEN RETURN false; END IF;
            v_row.registration_id := p_run_id;
            v_row.state := 'preflighting';
            v_row.last_error := NULL;
        WHEN 'confirmed_additions' THEN
            IF v_row.registration_id IS DISTINCT FROM p_run_id OR v_row.new_file_policy <> 'pure_additions' THEN RETURN false; END IF;
            UPDATE public.dataset_registration_runs AS r
            SET snapshot = r.snapshot || '{"sync_auto_ingestion":true}'::jsonb
            WHERE r.id = p_run_id AND r.source_id = p_source_id AND r.status = 'pending' AND r.phase = 'registering'
                AND r.snapshot ->> 'registration_scope' = 'additions_only'
                AND r.snapshot ->> 'sync_source_id' = p_source_id::text
                AND r.snapshot ->> 'sync_actor_id' = v_row.actor_id::text
                AND r.snapshot ->> 'actor_id' = v_row.actor_id::text
                AND r.snapshot ->> 'api_key_id' IS NOT DISTINCT FROM v_row.api_key_id::text
                AND r.snapshot ->> 'key_proof' IS NOT DISTINCT FROM v_row.key_proof;
            IF NOT FOUND THEN RETURN false; END IF;
            v_row.state := 'registering';
            v_row.last_error := NULL;
        WHEN 'continued_run' THEN
            v_row.last_error := NULL;
            IF EXISTS (SELECT 1 FROM public.dataset_registration_runs AS r
                WHERE r.id = v_row.registration_id AND r.phase = 'registering'
                    AND r.status IN ('pending', 'running')) THEN
                v_row.state := 'registering';
            ELSIF EXISTS (SELECT 1 FROM public.dataset_registration_runs AS r
                WHERE r.id = v_row.registration_id AND r.phase = 'preflight'
                    AND r.status IN ('pending', 'running')) THEN
                v_row.state := 'preflighting';
            END IF;
        WHEN 'observe_preflight' THEN
            IF NOT EXISTS (SELECT 1 FROM public.dataset_registration_runs AS r
                WHERE r.id = v_row.registration_id AND r.source_id = p_source_id AND r.phase = 'preflight'
                    AND r.status IN ('pending', 'running')) THEN RETURN false; END IF;
            v_row.state := 'preflighting';
        WHEN 'awaiting_review' THEN
            IF v_row.state NOT IN ('preflighting', 'registering') OR NOT EXISTS (SELECT 1 FROM public.dataset_registration_runs AS r
                WHERE r.id = v_row.registration_id AND r.source_id = p_source_id AND r.phase = 'preflight'
                    AND r.status = 'completed') THEN RETURN false; END IF;
            v_row.state := 'awaiting_review';
            v_row.next_run_at := NULL;
        WHEN 'observe_registration' THEN
            IF NOT EXISTS (SELECT 1 FROM public.dataset_registration_runs AS r
                WHERE r.id = v_row.registration_id AND r.source_id = p_source_id AND r.phase = 'registering'
                    AND r.status IN ('pending', 'running')) THEN RETURN false; END IF;
            v_row.state := 'registering';
        WHEN 'finished_cycle' THEN
            v_row.state := 'idle';
            v_row.next_run_at := p_stamp + pg_catalog.make_interval(mins => v_row.interval_minutes);
            v_next_check := v_row.next_run_at;
            v_row.last_error := p_error;
        WHEN 'not_due' THEN
            IF v_row.state <> 'idle' OR v_row.next_run_at IS NULL THEN RETURN false; END IF;
            v_next_check := v_row.next_run_at;
        WHEN 'busy' THEN v_row.last_error := 'source_busy';
        WHEN 'unchanged' THEN NULL;
        ELSE RETURN false;
    END CASE;
    UPDATE public.dataset_source_sync_schedules AS s
    SET state = v_row.state, scan_id = v_row.scan_id, registration_id = v_row.registration_id,
        next_run_at = v_row.next_run_at, next_check_at = v_next_check,
        last_started_at = v_row.last_started_at, last_error = v_row.last_error,
        dispatch_token = CASE WHEN v_settling THEN NULL ELSE s.dispatch_token END,
        dispatch_expires_at = CASE WHEN v_settling THEN NULL ELSE s.dispatch_expires_at END,
        last_checked_at = CASE WHEN v_settling THEN p_stamp ELSE s.last_checked_at END
    WHERE s.source_id = p_source_id;
    RETURN true;
END
$function$;
