CREATE OR REPLACE FUNCTION yoao_inference_topology_v1.lock_video_prediction_pool_for_edition(
    p_project_id uuid,
    p_registry_id uuid,
    p_expected_pool_id uuid,
    p_personal_default boolean DEFAULT false
) RETURNS uuid
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO 'pg_catalog', 'pg_temp'
AS $function$
DECLARE
    v_pool_id uuid;
    v_traffic_state text;
    v_pool_enabled boolean;
    v_project_enabled boolean;
    v_plugin_status text;
BEGIN
    SELECT member.pool_id, member.traffic_state INTO v_pool_id, v_traffic_state
    FROM public.ml_backend_pool_members AS member
    WHERE member.registry_id = p_registry_id
    FOR SHARE NOWAIT;
    IF v_traffic_state IS DISTINCT FROM 'active' THEN
        RETURN NULL;
    END IF;

    SELECT r.extra_params #>> '{plugin,status}' INTO v_plugin_status
    FROM public.ml_backend_registry AS r
    WHERE r.id = p_registry_id
    FOR SHARE NOWAIT;
    IF v_plugin_status IS NOT NULL AND v_plugin_status <> 'active' THEN
        RETURN NULL;
    END IF;

    SELECT pool.enabled INTO v_pool_enabled
    FROM public.ml_backend_service_pools AS pool
    WHERE pool.id = v_pool_id
    FOR SHARE NOWAIT;
    SELECT association.enabled INTO v_project_enabled
    FROM public.project_ml_backend_pool AS association
    WHERE association.project_id = p_project_id AND association.pool_id = v_pool_id
    FOR SHARE NOWAIT;

    IF v_pool_enabled IS TRUE AND COALESCE(v_project_enabled, p_personal_default) IS TRUE
       AND (p_expected_pool_id IS NULL OR p_expected_pool_id = v_pool_id) THEN
        RETURN v_pool_id;
    END IF;
    RETURN NULL;
END;
$function$;
-- aap-statement-break

CREATE OR REPLACE FUNCTION yoao_inference_topology_v1.lock_native_prediction_route_for_edition(
    p_project_id uuid,
    p_pool_id uuid,
    p_registry_id uuid,
    p_personal_default boolean DEFAULT false
) RETURNS boolean
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO 'pg_catalog', 'pg_temp'
AS $function$
DECLARE
    v_pool_enabled boolean;
    v_project_enabled boolean;
    v_traffic_state text;
    v_plugin_status text;
BEGIN
    SELECT pool.enabled INTO v_pool_enabled
    FROM public.ml_backend_service_pools AS pool
    WHERE pool.id = p_pool_id
    FOR SHARE NOWAIT;
    SELECT association.enabled INTO v_project_enabled
    FROM public.project_ml_backend_pool AS association
    WHERE association.project_id = p_project_id AND association.pool_id = p_pool_id
    FOR SHARE NOWAIT;
    SELECT member.traffic_state INTO v_traffic_state
    FROM public.ml_backend_pool_members AS member
    WHERE member.pool_id = p_pool_id AND member.registry_id = p_registry_id
    FOR SHARE NOWAIT;
    SELECT backend.extra_params #>> '{plugin,status}' INTO v_plugin_status
    FROM public.ml_backend_registry AS backend
    WHERE backend.id = p_registry_id
    FOR SHARE NOWAIT;

    RETURN FOUND
        AND (v_plugin_status IS NULL OR v_plugin_status = 'active')
        AND v_pool_enabled IS TRUE
        AND COALESCE(v_project_enabled, p_personal_default) IS TRUE
        AND v_traffic_state IS NOT DISTINCT FROM 'active';
END;
$function$;
-- aap-statement-break

CREATE OR REPLACE FUNCTION yoao_inference_topology_v1.update_direct_plugin_credentials(
    p_id uuid,
    p_expected_revision integer,
    p_auth_method text,
    p_auth_token text,
    p_auth_token_sha256 text
) RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO 'pg_catalog', 'pg_temp'
AS $function$
DECLARE
    r public.ml_backend_registry%ROWTYPE;
    i jsonb;
    next_i jsonb;
    next_extra jsonb;
BEGIN
    IF p_auth_method NOT IN ('none', 'token') THEN
        RAISE EXCEPTION USING ERRCODE = '22023', MESSAGE = 'invalid_plugin_auth_method';
    END IF;
    IF p_auth_method = 'token' AND (
        p_auth_token IS NULL OR p_auth_token = ''
        OR p_auth_token_sha256 IS NULL OR p_auth_token_sha256 !~ '^[0-9a-f]{64}$'
    ) THEN
        RAISE EXCEPTION USING ERRCODE = '22023', MESSAGE = 'invalid_plugin_auth_token';
    END IF;
    IF p_auth_method = 'none' AND (p_auth_token IS NOT NULL OR p_auth_token_sha256 IS NOT NULL) THEN
        RAISE EXCEPTION USING ERRCODE = '22023', MESSAGE = 'invalid_plugin_auth_token';
    END IF;

    SELECT * INTO r FROM public.ml_backend_registry WHERE id = p_id FOR UPDATE;
    IF NOT FOUND THEN
        RAISE EXCEPTION USING ERRCODE = 'P0002', MESSAGE = 'plugin_installation_not_found';
    END IF;
    i := r.extra_params -> 'plugin';
    IF i IS NULL OR i ->> 'installation_id' IS DISTINCT FROM p_id::text THEN
        RAISE EXCEPTION USING ERRCODE = 'P0002', MESSAGE = 'plugin_installation_not_found';
    END IF;
    IF COALESCE(i ->> 'execution_mode', 'container') <> 'direct' THEN
        RAISE EXCEPTION USING ERRCODE = '22023', MESSAGE = 'plugin_not_direct';
    END IF;
    IF i ->> 'status' = 'retired' THEN
        RAISE EXCEPTION USING ERRCODE = '22023', MESSAGE = 'plugin_retired';
    END IF;
    IF (i ->> 'revision')::integer IS DISTINCT FROM p_expected_revision THEN
        RAISE EXCEPTION USING ERRCODE = '40001', MESSAGE = 'plugin_installation_conflict';
    END IF;

    next_i := (i - 'auth_token_sha256') || pg_catalog.jsonb_build_object('revision', p_expected_revision + 1);
    next_extra := (r.extra_params - 'plugin_auth_token_sha256' - 'needs_reauth')
        || pg_catalog.jsonb_build_object('plugin', next_i);
    IF p_auth_token_sha256 IS NOT NULL THEN
        next_extra := next_extra || pg_catalog.jsonb_build_object('plugin_auth_token_sha256', p_auth_token_sha256);
    END IF;

    UPDATE public.ml_backend_registry
    SET auth_method = p_auth_method,
        auth_token = p_auth_token,
        extra_params = next_extra,
        updated_at = pg_catalog.clock_timestamp()
    WHERE id = p_id;

    RETURN pg_catalog.jsonb_build_object('registry_id', p_id, 'installation', next_i);
END;
$function$;
-- aap-statement-break

CREATE TABLE IF NOT EXISTS yoao_inference_topology_v1.plugin_removal_jobs (
    id uuid PRIMARY KEY DEFAULT pg_catalog.gen_random_uuid(),
    installation_id uuid NOT NULL,
    registry_id uuid NOT NULL,
    removal_kind text NOT NULL CHECK (removal_kind IN ('uninstall', 'disconnect')),
    execution_mode text NOT NULL CHECK (execution_mode IN ('container', 'uv_venv', 'direct')),
    status text NOT NULL DEFAULT 'queued'
        CHECK (status IN ('queued', 'draining', 'removing', 'succeeded', 'failed', 'uncertain')),
    deploy_job_id text,
    expected_revision integer NOT NULL CHECK (expected_revision >= 1),
    launch_identity jsonb CHECK (
        launch_identity IS NULL OR pg_catalog.jsonb_typeof(launch_identity) = 'object'
    ),
    requested_by_id uuid,
    error_code text,
    error_message text,
    dispatch_stopped_at timestamptz NOT NULL DEFAULT pg_catalog.now(),
    created_at timestamptz NOT NULL DEFAULT pg_catalog.now(),
    updated_at timestamptz NOT NULL DEFAULT pg_catalog.now(),
    completed_at timestamptz
);
-- aap-statement-break

REVOKE ALL ON TABLE yoao_inference_topology_v1.plugin_removal_jobs FROM PUBLIC;
-- aap-statement-break

CREATE UNIQUE INDEX IF NOT EXISTS uq_plugin_removal_jobs_active_installation
    ON yoao_inference_topology_v1.plugin_removal_jobs (installation_id)
    WHERE status IN ('queued', 'draining', 'removing', 'uncertain');
-- aap-statement-break

CREATE INDEX IF NOT EXISTS ix_plugin_removal_jobs_installation_created
    ON yoao_inference_topology_v1.plugin_removal_jobs (installation_id, created_at DESC);
-- aap-statement-break

CREATE OR REPLACE FUNCTION yoao_inference_topology_v1._plugin_removal_job_projection(
    p_row yoao_inference_topology_v1.plugin_removal_jobs,
    p_deduplicated boolean DEFAULT false
) RETURNS jsonb
LANGUAGE sql
IMMUTABLE
SET search_path TO 'pg_catalog', 'pg_temp'
AS $function$
    SELECT pg_catalog.jsonb_build_object(
        'id', p_row.id,
        'installation_id', p_row.installation_id,
        'registry_id', p_row.registry_id,
        'removal_kind', p_row.removal_kind,
        'execution_mode', p_row.execution_mode,
        'status', p_row.status,
        'deploy_job_id', p_row.deploy_job_id,
        'expected_revision', p_row.expected_revision,
        'launch_identity', p_row.launch_identity,
        'requested_by_id', p_row.requested_by_id,
        'error_code', p_row.error_code,
        'error_message', p_row.error_message,
        'dispatch_stopped_at', p_row.dispatch_stopped_at,
        'created_at', p_row.created_at,
        'updated_at', p_row.updated_at,
        'completed_at', p_row.completed_at,
        'deduplicated', p_deduplicated
    );
$function$;
-- aap-statement-break

CREATE OR REPLACE FUNCTION yoao_inference_topology_v1.enqueue_plugin_removal_job(
    p_input jsonb
) RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO 'pg_catalog', 'pg_temp'
AS $function$
DECLARE
    v_installation_id uuid := (p_input ->> 'installation_id')::uuid;
    v_row yoao_inference_topology_v1.plugin_removal_jobs%ROWTYPE;
BEGIN
    IF v_installation_id IS NULL THEN
        RAISE EXCEPTION USING ERRCODE = '22023', MESSAGE = 'invalid_plugin_removal_job';
    END IF;
    PERFORM pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended(v_installation_id::text, 578));

    SELECT * INTO v_row
    FROM yoao_inference_topology_v1.plugin_removal_jobs
    WHERE installation_id = v_installation_id
      AND status IN ('queued', 'draining', 'removing', 'uncertain')
    ORDER BY created_at DESC
    LIMIT 1
    FOR UPDATE;

    IF FOUND THEN
        RETURN yoao_inference_topology_v1._plugin_removal_job_projection(v_row, true);
    END IF;

    INSERT INTO yoao_inference_topology_v1.plugin_removal_jobs (
        installation_id,
        registry_id,
        removal_kind,
        execution_mode,
        status,
        deploy_job_id,
        expected_revision,
        launch_identity,
        requested_by_id
    ) VALUES (
        v_installation_id,
        (p_input ->> 'registry_id')::uuid,
        p_input ->> 'removal_kind',
        p_input ->> 'execution_mode',
        COALESCE(NULLIF(p_input ->> 'status', ''), 'draining'),
        NULLIF(p_input ->> 'deploy_job_id', ''),
        (p_input ->> 'expected_revision')::integer,
        CASE
            WHEN p_input ? 'launch_identity' AND pg_catalog.jsonb_typeof(p_input -> 'launch_identity') = 'object'
            THEN p_input -> 'launch_identity'
            ELSE NULL
        END,
        CASE
            WHEN p_input ? 'requested_by_id' AND NULLIF(p_input ->> 'requested_by_id', '') IS NOT NULL
            THEN (p_input ->> 'requested_by_id')::uuid
            ELSE NULL
        END
    )
    RETURNING * INTO v_row;

    RETURN yoao_inference_topology_v1._plugin_removal_job_projection(v_row, false);
END;
$function$;
-- aap-statement-break

CREATE OR REPLACE FUNCTION yoao_inference_topology_v1.get_plugin_removal_job(
    p_job_id uuid
) RETURNS jsonb
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path TO 'pg_catalog', 'pg_temp'
AS $function$
    SELECT yoao_inference_topology_v1._plugin_removal_job_projection(r, false)
    FROM yoao_inference_topology_v1.plugin_removal_jobs AS r
    WHERE r.id = p_job_id;
$function$;
-- aap-statement-break

CREATE OR REPLACE FUNCTION yoao_inference_topology_v1.list_plugin_removal_jobs(
    p_installation_id uuid DEFAULT NULL
) RETURNS jsonb
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path TO 'pg_catalog', 'pg_temp'
AS $function$
    SELECT COALESCE(
        pg_catalog.jsonb_agg(
            yoao_inference_topology_v1._plugin_removal_job_projection(r, false)
            ORDER BY r.created_at DESC
        ),
        '[]'::jsonb
    )
    FROM (
        SELECT *
        FROM yoao_inference_topology_v1.plugin_removal_jobs
        WHERE p_installation_id IS NULL OR installation_id = p_installation_id
        ORDER BY created_at DESC
        LIMIT 100
    ) AS r;
$function$;
-- aap-statement-break

CREATE OR REPLACE FUNCTION yoao_inference_topology_v1.update_plugin_removal_job(
    p_input jsonb
) RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO 'pg_catalog', 'pg_temp'
AS $function$
DECLARE
    v_job_id uuid := (p_input ->> 'id')::uuid;
    v_row yoao_inference_topology_v1.plugin_removal_jobs%ROWTYPE;
    v_next_status text;
BEGIN
    SELECT * INTO v_row
    FROM yoao_inference_topology_v1.plugin_removal_jobs
    WHERE id = v_job_id
    FOR UPDATE;
    IF NOT FOUND THEN
        RETURN NULL;
    END IF;
    v_next_status := COALESCE(NULLIF(p_input ->> 'status', ''), v_row.status);
    UPDATE yoao_inference_topology_v1.plugin_removal_jobs
    SET status = v_next_status,
        deploy_job_id = COALESCE(NULLIF(p_input ->> 'deploy_job_id', ''), deploy_job_id),
        error_code = CASE WHEN p_input ? 'error_code' THEN NULLIF(p_input ->> 'error_code', '') ELSE error_code END,
        error_message = CASE WHEN p_input ? 'error_message' THEN NULLIF(p_input ->> 'error_message', '') ELSE error_message END,
        updated_at = pg_catalog.now(),
        completed_at = CASE
            WHEN v_next_status IN ('succeeded', 'failed') THEN COALESCE(completed_at, pg_catalog.now())
            ELSE completed_at
        END
    WHERE id = v_job_id
    RETURNING * INTO v_row;
    RETURN yoao_inference_topology_v1._plugin_removal_job_projection(v_row, false);
END;
$function$;
-- aap-statement-break

REVOKE ALL ON FUNCTION yoao_inference_topology_v1.lock_video_prediction_pool_for_edition(uuid,uuid,uuid,boolean) FROM PUBLIC;
-- aap-statement-break
REVOKE ALL ON FUNCTION yoao_inference_topology_v1.lock_native_prediction_route_for_edition(uuid,uuid,uuid,boolean) FROM PUBLIC;
-- aap-statement-break
REVOKE ALL ON FUNCTION yoao_inference_topology_v1.update_direct_plugin_credentials(uuid,integer,text,text,text) FROM PUBLIC;
-- aap-statement-break
REVOKE ALL ON FUNCTION yoao_inference_topology_v1._plugin_removal_job_projection(yoao_inference_topology_v1.plugin_removal_jobs,boolean) FROM PUBLIC;
-- aap-statement-break
REVOKE ALL ON FUNCTION yoao_inference_topology_v1.enqueue_plugin_removal_job(jsonb) FROM PUBLIC;
-- aap-statement-break
REVOKE ALL ON FUNCTION yoao_inference_topology_v1.get_plugin_removal_job(uuid) FROM PUBLIC;
-- aap-statement-break
REVOKE ALL ON FUNCTION yoao_inference_topology_v1.list_plugin_removal_jobs(uuid) FROM PUBLIC;
-- aap-statement-break
REVOKE ALL ON FUNCTION yoao_inference_topology_v1.update_plugin_removal_job(jsonb) FROM PUBLIC;
-- aap-statement-break
DO $$
BEGIN
    IF EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = 'application_role') THEN
        GRANT USAGE ON SCHEMA yoao_inference_topology_v1 TO application_role;
        GRANT EXECUTE ON FUNCTION yoao_inference_topology_v1.lock_video_prediction_pool_for_edition(uuid,uuid,uuid,boolean) TO application_role;
        GRANT EXECUTE ON FUNCTION yoao_inference_topology_v1.lock_native_prediction_route_for_edition(uuid,uuid,uuid,boolean) TO application_role;
        GRANT EXECUTE ON FUNCTION yoao_inference_topology_v1.update_direct_plugin_credentials(uuid,integer,text,text,text) TO application_role;
        GRANT EXECUTE ON FUNCTION yoao_inference_topology_v1.enqueue_plugin_removal_job(jsonb) TO application_role;
        GRANT EXECUTE ON FUNCTION yoao_inference_topology_v1.get_plugin_removal_job(uuid) TO application_role;
        GRANT EXECUTE ON FUNCTION yoao_inference_topology_v1.list_plugin_removal_jobs(uuid) TO application_role;
        GRANT EXECUTE ON FUNCTION yoao_inference_topology_v1.update_plugin_removal_job(jsonb) TO application_role;
    END IF;
    IF EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = 'aap_app') THEN
        GRANT USAGE ON SCHEMA yoao_inference_topology_v1 TO aap_app;
        GRANT EXECUTE ON FUNCTION yoao_inference_topology_v1.lock_video_prediction_pool_for_edition(uuid,uuid,uuid,boolean) TO aap_app;
        GRANT EXECUTE ON FUNCTION yoao_inference_topology_v1.lock_native_prediction_route_for_edition(uuid,uuid,uuid,boolean) TO aap_app;
        GRANT EXECUTE ON FUNCTION yoao_inference_topology_v1.update_direct_plugin_credentials(uuid,integer,text,text,text) TO aap_app;
        GRANT EXECUTE ON FUNCTION yoao_inference_topology_v1.enqueue_plugin_removal_job(jsonb) TO aap_app;
        GRANT EXECUTE ON FUNCTION yoao_inference_topology_v1.get_plugin_removal_job(uuid) TO aap_app;
        GRANT EXECUTE ON FUNCTION yoao_inference_topology_v1.list_plugin_removal_jobs(uuid) TO aap_app;
        GRANT EXECUTE ON FUNCTION yoao_inference_topology_v1.update_plugin_removal_job(jsonb) TO aap_app;
    END IF;
END
$$;
