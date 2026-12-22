DELETE FROM public.system_settings
WHERE key IN (
    'inference_plugin_private_host_allowlist',
    'inference_plugin_loopback_host_allowlist',
    'personal_notification_egress_host_allowlist',
    'plugin_catalog_source_host_allowlist'
);
-- aap-statement-break

CREATE OR REPLACE FUNCTION yoao_settings_v1.runtime_knob(p_key text)
 RETURNS jsonb
 LANGUAGE sql
 STABLE STRICT SECURITY DEFINER
 SET search_path TO 'pg_catalog', 'pg_temp'
AS $function$
    SELECT s.value_json FROM public.system_settings AS s
    WHERE s.key = p_key AND s.key IN (
        'offline_threshold_minutes',
        'task_create_sync_threshold',
        'video_chunk_warmup_lookahead',
        'frontend_base_url',
        'allow_open_registration',
        'require_email_verification',
        'turnstile_enabled',
        'image_pyramid_auto_generate',
        'task_events_async',
        'invitation_ttl_days',
        'smtp_port',
        'max_invitations_per_day',
        'dataset_import_max_files',
        'dataset_import_max_total_bytes',
        'access_token_expire_minutes',
        'login_captcha_threshold',
        'login_failed_window_seconds',
        'notification_channel_verify_rate_limit_per_minute',
        'image_pyramid_retry_cooldown_seconds',
        'image_pyramid_url_expiry_seconds',
        'image_pyramid_asset_url_batch_max',
        'image_pyramid_gc_grace_hours',
        'video_frame_cache_ttl_days',
        'video_chunk_cache_ttl_days',
        'video_segment_lock_ttl_seconds',
        'tracker_soft_time_limit_seconds',
        'frame_preannotate_max_frames',
        'frame_preannotate_chunk_size',
        'frame_preannotate_max_boxes_per_frame',
        'frame_preannotate_segment_soft_time_limit_seconds',
        'ml_health_timeout',
        'training_heartbeat_timeout_seconds',
        'audit_retention_months'
    );
$function$;
-- aap-statement-break

CREATE OR REPLACE FUNCTION yoao_settings_v1._setting_type(p_key text)
 RETURNS text
 LANGUAGE sql
 IMMUTABLE STRICT
 SET search_path TO 'pg_catalog', 'pg_temp'
AS $function$
    SELECT CASE
        WHEN p_key IN ('allow_open_registration', 'require_email_verification', 'turnstile_enabled', 'image_pyramid_auto_generate', 'task_events_async') THEN 'bool'
        WHEN p_key IN ('frontend_base_url', 'smtp_host', 'smtp_user', 'smtp_password', 'smtp_from') THEN 'str'
        WHEN p_key IN ('invitation_ttl_days', 'smtp_port', 'max_invitations_per_day', 'offline_threshold_minutes', 'dataset_import_max_files', 'dataset_import_max_total_bytes', 'task_create_sync_threshold', 'video_chunk_warmup_lookahead', 'access_token_expire_minutes', 'login_captcha_threshold', 'login_failed_window_seconds', 'notification_channel_verify_rate_limit_per_minute', 'image_pyramid_retry_cooldown_seconds', 'image_pyramid_url_expiry_seconds', 'image_pyramid_asset_url_batch_max', 'image_pyramid_gc_grace_hours', 'video_frame_cache_ttl_days', 'video_chunk_cache_ttl_days', 'video_segment_lock_ttl_seconds', 'tracker_soft_time_limit_seconds', 'frame_preannotate_max_frames', 'frame_preannotate_chunk_size', 'frame_preannotate_max_boxes_per_frame', 'frame_preannotate_segment_soft_time_limit_seconds', 'ml_health_timeout', 'training_heartbeat_timeout_seconds', 'audit_retention_months') THEN 'int'
        WHEN p_key IN ('connector_host_allowlist') THEN 'json'
    END;
$function$;
-- aap-statement-break

CREATE OR REPLACE FUNCTION yoao_inference_topology_v1.prepare_plugin_installation(p_intent text)
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'pg_catalog', 'pg_temp'
AS $function$
DECLARE
    v jsonb := p_intent::jsonb;
    r public.ml_backend_registry%ROWTYPE;
    i jsonb;
    k uuid;
    exec_mode text;
    tier text;
    vram_budget integer;
    effective_auth_method text;
    effective_auth_token text;
    token_sha text;
    existing_sha text;
    token_matches boolean;
    extra_payload jsonb;
BEGIN
    IF jsonb_typeof(v) IS DISTINCT FROM 'object'
       OR v - ARRAY['installation_id','name','url','auth_method','auth_token','auth_token_sha256','manifest','resource','execution_mode','source_tier'] <> '{}'::jsonb
       OR jsonb_typeof(v->'manifest') IS DISTINCT FROM 'object'
       OR jsonb_typeof(v->'resource') IS DISTINCT FROM 'object'
       OR coalesce(v->>'name','') = '' OR coalesce(v->>'url','') = ''
       OR v->>'url' IS DISTINCT FROM rtrim(v->>'url','/') THEN
        RAISE EXCEPTION USING ERRCODE='22023', MESSAGE='invalid plugin installation intent';
    END IF;
    exec_mode := coalesce(v->>'execution_mode', v->'manifest'->>'execution_mode', 'container');
    IF exec_mode NOT IN ('container','direct','uv_venv')
       OR coalesce(v->'manifest'->>'execution_mode','container') IS DISTINCT FROM exec_mode THEN
        RAISE EXCEPTION USING ERRCODE='22023', MESSAGE='invalid plugin execution_mode';
    END IF;
    effective_auth_token := NULLIF(v->>'auth_token', '');
    effective_auth_method := coalesce(
        NULLIF(v->>'auth_method', ''),
        CASE WHEN effective_auth_token IS NOT NULL THEN 'token' ELSE 'none' END
    );
    IF effective_auth_method NOT IN ('none', 'token') THEN
        RAISE EXCEPTION USING ERRCODE='22023', MESSAGE='invalid plugin auth_method';
    END IF;
    IF effective_auth_method = 'token' THEN
        IF effective_auth_token IS NULL THEN
            RAISE EXCEPTION USING ERRCODE='22023', MESSAGE='invalid plugin installation intent';
        END IF;
        IF v ? 'auth_token_sha256' AND coalesce(v->>'auth_token_sha256','') !~ '^[0-9a-f]{64}$' THEN
            RAISE EXCEPTION USING ERRCODE='22023', MESSAGE='invalid plugin installation intent';
        END IF;
    ELSE
        IF exec_mode = 'container' OR effective_auth_token IS NOT NULL OR NULLIF(v->>'auth_token_sha256', '') IS NOT NULL THEN
            RAISE EXCEPTION USING ERRCODE='22023', MESSAGE='invalid plugin installation intent';
        END IF;
    END IF;
    tier := coalesce(v->>'source_tier','third_party');
    IF tier NOT IN ('official','third_party') THEN
        RAISE EXCEPTION USING ERRCODE='22023', MESSAGE='invalid plugin source_tier';
    END IF;
    IF exec_mode = 'direct' AND (
        v->'resource'->>'gpu_resource_id' IS NOT NULL
        OR v->'resource'->>'physical_gpu_uuid' IS NOT NULL
        OR v->'manifest'->>'artifact' IS NOT NULL
    ) THEN
        RAISE EXCEPTION USING ERRCODE='22023', MESSAGE='direct plugin cannot bind local GPU or OCI artifact';
    END IF;
    IF exec_mode = 'uv_venv' AND (
        v->'manifest'->>'artifact' IS NOT NULL
        OR coalesce(v->'manifest'->>'lockfile_sha256','') !~ '^[0-9a-f]{64}$'
    ) THEN
        RAISE EXCEPTION USING ERRCODE='22023', MESSAGE='uv_venv plugin requires lockfile_sha256 and forbids OCI artifact';
    END IF;
    k := (v->>'installation_id')::uuid;
    IF k IS NULL THEN
        RAISE EXCEPTION USING ERRCODE='22023', MESSAGE='invalid plugin installation identity';
    END IF;
    token_sha := NULLIF(v->>'auth_token_sha256', '');
    PERFORM pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended(k::text, 388));
    SELECT * INTO r FROM public.ml_backend_registry WHERE id=k FOR UPDATE;
    IF FOUND THEN
        i := (r.extra_params->'plugin') - 'auth_token_sha256';
        IF effective_auth_method = 'none' THEN
            token_matches := (r.auth_method = 'none' AND r.auth_token IS NULL);
        ELSE
            existing_sha := coalesce(
                NULLIF(r.extra_params->>'plugin_auth_token_sha256', ''),
                NULLIF((r.extra_params->'plugin')->>'auth_token_sha256', '')
            );
            IF existing_sha IS NOT NULL AND token_sha IS NOT NULL THEN
                token_matches := (existing_sha = token_sha) AND (
                    CASE WHEN i->>'status' = 'retired'
                         THEN r.auth_token = ('retired-sha256:' || existing_sha)
                         ELSE r.auth_token IS NOT NULL
                    END
                );
            ELSIF i->>'status' = 'retired' THEN
                token_matches := r.auth_token = (
                    'retired-sha256:' || coalesce(token_sha, encode(sha256(convert_to(effective_auth_token,'UTF8')),'hex'))
                );
            ELSE
                token_matches := r.auth_token IS NOT DISTINCT FROM effective_auth_token;
            END IF;
        END IF;
        IF i IS NULL OR i->>'installation_id' IS DISTINCT FROM k::text
           OR i->'manifest' IS DISTINCT FROM v->'manifest'
           OR i->'resource' IS DISTINCT FROM v->'resource'
           OR coalesce(i->>'execution_mode','container') IS DISTINCT FROM exec_mode
           OR coalesce(i->>'source_tier','third_party') IS DISTINCT FROM tier
           OR r.name IS DISTINCT FROM v->>'name'
           OR r.url IS DISTINCT FROM v->>'url'
           OR r.auth_method IS DISTINCT FROM effective_auth_method
           OR NOT token_matches THEN
            RAISE EXCEPTION USING ERRCODE='22023', MESSAGE='plugin installation intent conflicts with existing identity';
        END IF;
        RETURN jsonb_build_object('registry_id',k,'installation',i);
    END IF;
    IF exec_mode = 'container' AND NOT (v ? 'execution_mode') AND NOT (v ? 'source_tier') THEN
        i := jsonb_build_object('installation_id',k,'manifest',v->'manifest',
            'resource',v->'resource','status','prepared','revision',1);
    ELSE
        i := jsonb_build_object('installation_id',k,'manifest',v->'manifest',
            'resource',v->'resource','status','prepared','revision',1,
            'execution_mode',exec_mode,'source_tier',tier);
    END IF;
    extra_payload := jsonb_build_object('plugin',i,'plugin_lifecycle',jsonb_build_object('stopped', '[]'::jsonb));
    IF token_sha IS NOT NULL THEN
        extra_payload := extra_payload || jsonb_build_object('plugin_auth_token_sha256', token_sha);
    END IF;
    vram_budget := CASE
        WHEN v->'resource'->>'gpu_resource_id' IS NULL THEN NULL
        ELSE NULLIF(v->'manifest'->'resource'->>'gpu_memory_mb','0')::integer
    END;
    BEGIN
        INSERT INTO public.ml_backend_registry
            (id,name,url,state,is_interactive,auth_method,auth_token,extra_params,
             gpu_resource_id,vram_budget_mb,eviction_priority,source)
        VALUES (k,v->>'name',v->>'url','disconnected',false,effective_auth_method,effective_auth_token,
            extra_payload,
            v->'resource'->>'gpu_resource_id',
            vram_budget,0,'manual');
    EXCEPTION WHEN unique_violation THEN
        RAISE EXCEPTION USING ERRCODE='22023', MESSAGE='plugin installation identity or endpoint already exists';
    END;
    RETURN jsonb_build_object('registry_id',k,'installation',i);
END;
$function$;
-- aap-statement-break

ALTER TABLE yoao_learning_v1.trainer_trial_jobs
    DROP CONSTRAINT IF EXISTS trainer_trial_jobs_security_profile_check;
-- aap-statement-break

UPDATE yoao_learning_v1.trainer_trial_jobs
SET security_profile = 'default'
WHERE security_profile = 'lan';
-- aap-statement-break

ALTER TABLE yoao_learning_v1.trainer_trial_jobs
    ALTER COLUMN security_profile SET DEFAULT 'default';
-- aap-statement-break

ALTER TABLE yoao_learning_v1.trainer_trial_jobs
    ADD CONSTRAINT trainer_trial_jobs_security_profile_check
    CHECK (security_profile IN ('default', 'strict'));
-- aap-statement-break

CREATE OR REPLACE FUNCTION yoao_learning_v1.enqueue_trainer_trial_job(
    p_input jsonb
) RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $function$
DECLARE
    v_mode text := COALESCE(p_input->>'execution_mode', 'container');
    v_plugin_id text := NULLIF(pg_catalog.btrim(COALESCE(p_input->>'plugin_id', '')), '');
    v_artifact text := NULLIF(pg_catalog.btrim(COALESCE(p_input->>'artifact', '')), '');
    v_package_path text := NULLIF(pg_catalog.btrim(COALESCE(p_input->>'package_path', '')), '');
    v_row yoao_learning_v1.trainer_trial_jobs%ROWTYPE;
BEGIN
    SELECT * INTO v_row
    FROM yoao_learning_v1.trainer_trial_jobs
    WHERE status IN ('queued', 'running')
      AND NOT cancel_requested
      AND execution_mode = v_mode
      AND COALESCE(plugin_id, '') = COALESCE(v_plugin_id, '')
      AND COALESCE(artifact, '') = COALESCE(v_artifact, '')
      AND COALESCE(package_path, '') = COALESCE(v_package_path, '')
    ORDER BY created_at DESC
    LIMIT 1
    FOR UPDATE;

    IF FOUND THEN
        RETURN yoao_learning_v1._trainer_trial_job_projection(v_row);
    END IF;

    INSERT INTO yoao_learning_v1.trainer_trial_jobs (
        plugin_id,
        execution_mode,
        artifact,
        package_path,
        source_tier,
        security_profile,
        auto_enable,
        target_resource_id,
        manifest,
        capabilities_snapshot,
        requested_by_id
    ) VALUES (
        v_plugin_id,
        v_mode,
        v_artifact,
        v_package_path,
        COALESCE(p_input->>'source_tier', 'third_party'),
        COALESCE(p_input->>'security_profile', 'default'),
        COALESCE((p_input->>'auto_enable')::boolean, false),
        NULLIF(pg_catalog.btrim(COALESCE(p_input->>'target_resource_id', '')), ''),
        CASE
            WHEN p_input ? 'manifest' AND pg_catalog.jsonb_typeof(p_input->'manifest') = 'object'
            THEN p_input->'manifest'
            ELSE NULL
        END,
        CASE
            WHEN p_input ? 'capabilities_snapshot'
                 AND pg_catalog.jsonb_typeof(p_input->'capabilities_snapshot') = 'object'
            THEN p_input->'capabilities_snapshot'
            ELSE NULL
        END,
        CASE
            WHEN p_input ? 'requested_by_id'
                 AND pg_catalog.jsonb_typeof(p_input->'requested_by_id') = 'string'
            THEN (p_input->>'requested_by_id')::uuid
            ELSE NULL
        END
    )
    RETURNING * INTO v_row;

    RETURN yoao_learning_v1._trainer_trial_job_projection(v_row);
END;
$function$;
-- aap-statement-break

CREATE OR REPLACE FUNCTION yoao_settings_v1.get_master_key_fingerprint()
RETURNS text
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $function$
    SELECT value_json #>> '{}' FROM public.system_settings WHERE key = 'master_key_fingerprint';
$function$;
-- aap-statement-break

CREATE OR REPLACE FUNCTION yoao_settings_v1.set_master_key_fingerprint_if_absent(p_fingerprint text)
RETURNS text
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $function$
DECLARE
    v_existing text;
BEGIN
    IF p_fingerprint IS NULL OR p_fingerprint !~ '^[0-9a-f]{64}$' THEN
        RAISE EXCEPTION USING ERRCODE = '22023', MESSAGE = 'invalid master_key_fingerprint';
    END IF;
    INSERT INTO public.system_settings (key, value_type, value_json, updated_at)
    VALUES ('master_key_fingerprint', 'str', pg_catalog.to_jsonb(p_fingerprint), pg_catalog.now())
    ON CONFLICT (key) DO NOTHING;
    SELECT value_json #>> '{}' INTO v_existing
    FROM public.system_settings
    WHERE key = 'master_key_fingerprint';
    RETURN v_existing;
END;
$function$;
-- aap-statement-break

CREATE OR REPLACE FUNCTION yoao_inference_topology_v1.has_encrypted_plugin_credentials()
RETURNS boolean
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $function$
    SELECT EXISTS (
        SELECT 1 FROM public.ml_backend_registry WHERE auth_token LIKE 'enc:v1:%'
    );
$function$;
-- aap-statement-break

CREATE OR REPLACE FUNCTION yoao_notifications_v1.has_encrypted_notification_credentials()
RETURNS boolean
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $function$
    SELECT (
        EXISTS (SELECT 1 FROM yoao_notifications_v1.notification_channels WHERE config_ciphertext IS NOT NULL)
        OR EXISTS (SELECT 1 FROM yoao_notifications_v1.user_notification_channel_bindings WHERE secret_ciphertext IS NOT NULL)
    );
$function$;
-- aap-statement-break

REVOKE ALL ON FUNCTION yoao_settings_v1.get_master_key_fingerprint() FROM PUBLIC;
-- aap-statement-break
REVOKE ALL ON FUNCTION yoao_settings_v1.set_master_key_fingerprint_if_absent(text) FROM PUBLIC;
-- aap-statement-break
REVOKE ALL ON FUNCTION yoao_inference_topology_v1.has_encrypted_plugin_credentials() FROM PUBLIC;
-- aap-statement-break
REVOKE ALL ON FUNCTION yoao_notifications_v1.has_encrypted_notification_credentials() FROM PUBLIC;
-- aap-statement-break
DO $$
BEGIN
    IF EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = 'application_role') THEN
        GRANT USAGE ON SCHEMA yoao_settings_v1 TO application_role;
        GRANT USAGE ON SCHEMA yoao_inference_topology_v1 TO application_role;
        GRANT USAGE ON SCHEMA yoao_notifications_v1 TO application_role;
        GRANT EXECUTE ON FUNCTION yoao_settings_v1.get_master_key_fingerprint() TO application_role;
        GRANT EXECUTE ON FUNCTION yoao_settings_v1.set_master_key_fingerprint_if_absent(text) TO application_role;
        GRANT EXECUTE ON FUNCTION yoao_inference_topology_v1.has_encrypted_plugin_credentials() TO application_role;
        GRANT EXECUTE ON FUNCTION yoao_notifications_v1.has_encrypted_notification_credentials() TO application_role;
    END IF;
    IF EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = 'aap_app') THEN
        GRANT USAGE ON SCHEMA yoao_settings_v1 TO aap_app;
        GRANT USAGE ON SCHEMA yoao_inference_topology_v1 TO aap_app;
        GRANT USAGE ON SCHEMA yoao_notifications_v1 TO aap_app;
        GRANT EXECUTE ON FUNCTION yoao_settings_v1.get_master_key_fingerprint() TO aap_app;
        GRANT EXECUTE ON FUNCTION yoao_settings_v1.set_master_key_fingerprint_if_absent(text) TO aap_app;
        GRANT EXECUTE ON FUNCTION yoao_inference_topology_v1.has_encrypted_plugin_credentials() TO aap_app;
        GRANT EXECUTE ON FUNCTION yoao_notifications_v1.has_encrypted_notification_credentials() TO aap_app;
    END IF;
END
$$;
