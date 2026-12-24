ALTER TABLE yoao_inference_routing_v1.scopes
    ADD COLUMN IF NOT EXISTS personal_default boolean NOT NULL DEFAULT false;

CREATE OR REPLACE FUNCTION yoao_workspace_v1.read_project_data_type(
    p_project_id uuid
) RETURNS text
    LANGUAGE sql STABLE SECURITY DEFINER
    SET search_path TO 'pg_catalog', 'pg_temp'
    AS $$
        SELECT project.data_type
        FROM public.projects AS project
        WHERE project.id = p_project_id;
    $$;

REVOKE ALL ON FUNCTION yoao_workspace_v1.read_project_data_type(uuid) FROM PUBLIC;

CREATE OR REPLACE FUNCTION yoao_inference_routing_v1._routing_registry_compatible_with_data_type(
    p_data_type text,
    p_health_meta jsonb,
    p_extra_params jsonb
) RETURNS boolean
    LANGUAGE plpgsql STABLE SECURITY DEFINER
    SET search_path TO 'pg_catalog', 'pg_temp'
    SET "TimeZone" TO 'UTC'
    SET "DateStyle" TO 'ISO, YMD'
    SET extra_float_digits TO '3'
    AS $$
DECLARE
    v_norm text := pg_catalog.lower(pg_catalog.btrim(COALESCE(p_data_type, '')));
    v_models jsonb := NULL;
    v_model jsonb;
    v_input text;
    v_task text;
    v_has_image boolean := false;
    v_has_video boolean := false;
    v_has_point_cloud boolean := false;
    v_any_modality boolean := false;
BEGIN
    IF v_norm = '' OR v_norm IN ('multimodal', 'mixed') THEN
        RETURN TRUE;
    END IF;
    IF pg_catalog.jsonb_typeof(p_health_meta #> '{capabilities,models}') = 'array'
       AND pg_catalog.jsonb_array_length(p_health_meta #> '{capabilities,models}') > 0 THEN
        v_models := p_health_meta #> '{capabilities,models}';
    ELSIF pg_catalog.jsonb_typeof(p_extra_params #> '{plugin,manifest,models}') = 'array'
       AND pg_catalog.jsonb_array_length(p_extra_params #> '{plugin,manifest,models}') > 0 THEN
        v_models := p_extra_params #> '{plugin,manifest,models}';
    END IF;
    IF v_models IS NULL THEN
        RETURN TRUE;
    END IF;
    FOR v_model IN
        SELECT elem FROM pg_catalog.jsonb_array_elements(v_models) AS elem
        WHERE pg_catalog.jsonb_typeof(elem) = 'object'
    LOOP
        IF pg_catalog.jsonb_typeof(v_model -> 'supported_inputs') = 'array' THEN
            FOR v_input IN
                SELECT pg_catalog.lower(pg_catalog.btrim(val))
                FROM pg_catalog.jsonb_array_elements_text(v_model -> 'supported_inputs') AS val
            LOOP
                IF v_input IN ('full_image', 'image', 'crop', 'patch', 'roi', 'tile') THEN
                    v_has_image := true;
                    v_has_video := true;
                    v_any_modality := true;
                ELSIF v_input IN ('video', 'video_frame', 'video_clip', 'frame', 'frame_sequence') THEN
                    v_has_video := true;
                    v_any_modality := true;
                ELSIF v_input IN ('point_cloud', 'pointcloud', 'lidar', '3d', 'pcd') THEN
                    v_has_point_cloud := true;
                    v_any_modality := true;
                END IF;
            END LOOP;
        END IF;
        IF NOT v_any_modality THEN
            v_task := pg_catalog.lower(pg_catalog.btrim(COALESCE(v_model ->> 'task', '')));
            IF v_task IN ('3d_detect', '3d_detection', '3d_segment', '3d_segmentation',
                          'point_cloud_detect', 'point_cloud_segment', 'lidar_detect', 'cuboid')
               OR pg_catalog.left(v_task, 2) = '3d' THEN
                v_has_point_cloud := true;
                v_any_modality := true;
            ELSIF v_task IN ('detect', 'detection', 'segment', 'segmentation', 'classify',
                             'classification', 'ocr', 'pose', 'keypoint', 'obb', 'polygon',
                             'mask', 'tracking', 'video_tracking', 'interactive_seg', 'doc_layout') THEN
                v_has_image := true;
                v_has_video := true;
                v_any_modality := true;
            END IF;
        END IF;
    END LOOP;
    IF NOT v_any_modality THEN
        RETURN TRUE;
    END IF;
    IF v_norm IN ('image', 'images', '2d') THEN
        RETURN v_has_image;
    ELSIF v_norm IN ('video', 'videos') THEN
        RETURN v_has_video OR v_has_image;
    ELSIF v_norm IN ('point_cloud', 'pointcloud', 'lidar', '3d') THEN
        RETURN v_has_point_cloud;
    END IF;
    RETURN TRUE;
END;
$$;

REVOKE ALL ON FUNCTION yoao_inference_routing_v1._routing_registry_compatible_with_data_type(text, jsonb, jsonb) FROM PUBLIC;

CREATE OR REPLACE FUNCTION yoao_inference_routing_v1._routing_project_pool_admitted(
    p_project_id uuid,
    p_pool_id uuid,
    p_personal_default boolean DEFAULT false
) RETURNS boolean
    LANGUAGE plpgsql STABLE SECURITY DEFINER
    SET search_path TO 'pg_catalog', 'pg_temp'
    SET "TimeZone" TO 'UTC'
    SET "DateStyle" TO 'ISO, YMD'
    SET extra_float_digits TO '3'
    AS $$
DECLARE
    v_association_enabled boolean;
    v_project_data_type text;
    v_has_eligible_member boolean;
BEGIN
    IF p_project_id IS NULL THEN
        RETURN TRUE;
    END IF;
    SELECT association.enabled
    INTO v_association_enabled
    FROM public.project_ml_backend_pool AS association
    WHERE association.project_id = p_project_id
      AND association.pool_id = p_pool_id;
    IF FOUND THEN
        RETURN v_association_enabled IS TRUE;
    END IF;
    IF p_personal_default IS DISTINCT FROM TRUE THEN
        RETURN FALSE;
    END IF;
    v_project_data_type := yoao_workspace_v1.read_project_data_type(p_project_id);
    IF v_project_data_type IS NULL THEN
        RETURN FALSE;
    END IF;
    SELECT EXISTS (
        SELECT 1
        FROM public.ml_backend_pool_members AS member
        JOIN public.ml_backend_registry AS reg ON reg.id = member.registry_id
        WHERE member.pool_id = p_pool_id
          AND member.traffic_state = 'active'
          AND (
              reg.extra_params #>> '{plugin,status}' IS NULL
              OR reg.extra_params #>> '{plugin,status}' = 'active'
          )
          AND COALESCE(reg.error_message, '') <> 'w2_cutover_needs_reauth'
          AND NOT EXISTS (
              SELECT 1
              FROM yoao_inference_topology_v1.plugin_removal_jobs AS rj
              WHERE rj.installation_id = reg.id
                AND rj.status IN ('queued', 'draining', 'removing', 'uncertain')
          )
          AND yoao_inference_routing_v1._routing_registry_compatible_with_data_type(
              v_project_data_type, reg.health_meta, reg.extra_params
          )
    ) INTO v_has_eligible_member;
    RETURN v_has_eligible_member IS TRUE;
END;
$$;

REVOKE ALL ON FUNCTION yoao_inference_routing_v1._routing_project_pool_admitted(uuid, uuid, boolean) FROM PUBLIC;

CREATE OR REPLACE FUNCTION yoao_inference_topology_v1.lock_native_prediction_route_for_edition(
    p_project_id uuid,
    p_pool_id uuid,
    p_registry_id uuid,
    p_personal_default boolean DEFAULT false
) RETURNS boolean
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog', 'pg_temp'
    AS $$
DECLARE
    v_pool_enabled boolean;
    v_project_enabled boolean;
    v_traffic_state text;
    v_plugin_status text;
    v_error_message text;
    v_health_meta jsonb;
    v_extra_params jsonb;
    v_project_data_type text;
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
    SELECT backend.extra_params #>> '{plugin,status}', backend.error_message,
           backend.health_meta, backend.extra_params
    INTO v_plugin_status, v_error_message, v_health_meta, v_extra_params
    FROM public.ml_backend_registry AS backend
    WHERE backend.id = p_registry_id
    FOR SHARE NOWAIT;

    IF NOT FOUND
       OR (v_plugin_status IS NOT NULL AND v_plugin_status <> 'active')
       OR COALESCE(v_error_message, '') = 'w2_cutover_needs_reauth'
       OR v_pool_enabled IS DISTINCT FROM TRUE
       OR v_traffic_state IS DISTINCT FROM 'active' THEN
        RETURN FALSE;
    END IF;
    IF EXISTS (
        SELECT 1 FROM yoao_inference_topology_v1.plugin_removal_jobs AS rj
        WHERE rj.installation_id = p_registry_id
          AND rj.status IN ('queued', 'draining', 'removing', 'uncertain')
    ) THEN
        RETURN FALSE;
    END IF;
    IF v_project_enabled IS NOT NULL THEN
        RETURN v_project_enabled IS TRUE;
    END IF;
    IF p_personal_default IS DISTINCT FROM TRUE THEN
        RETURN FALSE;
    END IF;
    v_project_data_type := yoao_workspace_v1.read_project_data_type(p_project_id);
    IF v_project_data_type IS NULL THEN
        RETURN FALSE;
    END IF;
    RETURN yoao_inference_routing_v1._routing_registry_compatible_with_data_type(
        v_project_data_type, v_health_meta, v_extra_params
    );
END;
$$;

CREATE OR REPLACE FUNCTION yoao_inference_topology_v1.lock_video_prediction_pool_for_edition(
    p_project_id uuid,
    p_registry_id uuid,
    p_expected_pool_id uuid,
    p_personal_default boolean DEFAULT false
) RETURNS uuid
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog', 'pg_temp'
    AS $$
DECLARE
    v_pool_id uuid;
    v_traffic_state text;
    v_pool_enabled boolean;
    v_project_enabled boolean;
    v_plugin_status text;
    v_error_message text;
    v_health_meta jsonb;
    v_extra_params jsonb;
    v_project_data_type text;
BEGIN
    SELECT member.pool_id, member.traffic_state INTO v_pool_id, v_traffic_state
    FROM public.ml_backend_pool_members AS member
    WHERE member.registry_id = p_registry_id
    FOR SHARE NOWAIT;
    IF v_traffic_state IS DISTINCT FROM 'active' THEN
        RETURN NULL;
    END IF;

    SELECT r.extra_params #>> '{plugin,status}', r.error_message, r.health_meta, r.extra_params
    INTO v_plugin_status, v_error_message, v_health_meta, v_extra_params
    FROM public.ml_backend_registry AS r
    WHERE r.id = p_registry_id
    FOR SHARE NOWAIT;
    IF NOT FOUND
       OR (v_plugin_status IS NOT NULL AND v_plugin_status <> 'active')
       OR COALESCE(v_error_message, '') = 'w2_cutover_needs_reauth' THEN
        RETURN NULL;
    END IF;
    IF EXISTS (
        SELECT 1 FROM yoao_inference_topology_v1.plugin_removal_jobs AS rj
        WHERE rj.installation_id = p_registry_id
          AND rj.status IN ('queued', 'draining', 'removing', 'uncertain')
    ) THEN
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

    IF v_pool_enabled IS DISTINCT FROM TRUE
       OR (p_expected_pool_id IS NOT NULL AND p_expected_pool_id <> v_pool_id) THEN
        RETURN NULL;
    END IF;
    IF v_project_enabled IS NOT NULL THEN
        RETURN CASE WHEN v_project_enabled IS TRUE THEN v_pool_id ELSE NULL END;
    END IF;
    IF p_personal_default IS DISTINCT FROM TRUE THEN
        RETURN NULL;
    END IF;
    v_project_data_type := yoao_workspace_v1.read_project_data_type(p_project_id);
    IF v_project_data_type IS NULL THEN
        RETURN NULL;
    END IF;
    IF yoao_inference_routing_v1._routing_registry_compatible_with_data_type(
        v_project_data_type, v_health_meta, v_extra_params
    ) THEN
        RETURN v_pool_id;
    END IF;
    RETURN NULL;
END;
$$;

CREATE OR REPLACE FUNCTION yoao_inference_topology_v1.plugin_installation(p_id uuid) RETURNS jsonb
    LANGUAGE sql STABLE SECURITY DEFINER
    SET search_path TO 'pg_catalog', 'pg_temp'
    AS $_$
        SELECT pg_catalog.jsonb_build_object(
            'registry_id', r.id,
            'installation',
            ((r.extra_params->'plugin') - 'auth_token_sha256' - 'needs_reauth') || pg_catalog.jsonb_build_object(
                'status', CASE
                    WHEN COALESCE(r.error_message, '') = 'w2_cutover_needs_reauth'
                         OR r.extra_params #>> '{plugin,status}' = 'needs_reauth'
                         OR COALESCE(r.extra_params #>> '{plugin,needs_reauth}', '') = 'true'
                    THEN 'needs_reauth'
                    ELSE r.extra_params #>> '{plugin,status}'
                END,
                'desired_state', CASE
                    WHEN COALESCE(r.error_message, '') = 'w2_cutover_needs_reauth'
                         OR r.extra_params #>> '{plugin,status}' = 'needs_reauth'
                         OR COALESCE(r.extra_params #>> '{plugin,needs_reauth}', '') = 'true'
                    THEN 'stopped'
                    ELSE coalesce(
                        NULLIF(r.extra_params #>> '{plugin,desired_state}', ''),
                        CASE WHEN r.extra_params #>> '{plugin,status}' = 'active'
                             THEN 'running' ELSE 'stopped' END
                    )
                END,
                'intent_revision', CASE
                    WHEN coalesce(r.extra_params #>> '{plugin,intent_revision}', '') ~ '^[1-9][0-9]*$'
                    THEN (r.extra_params #>> '{plugin,intent_revision}')::integer
                    ELSE 1
                END,
                'owner_node_id', (r.extra_params->'plugin')->'owner_node_id'
            )
        )
        FROM public.ml_backend_registry r
        WHERE r.id = p_id AND r.extra_params ? 'plugin'
    $_$;

CREATE OR REPLACE FUNCTION yoao_inference_topology_v1.plugin_installations() RETURNS jsonb
    LANGUAGE sql STABLE SECURITY DEFINER
    SET search_path TO 'pg_catalog', 'pg_temp'
    AS $_$
        SELECT coalesce(
            pg_catalog.jsonb_agg(
                pg_catalog.jsonb_build_object(
                    'registry_id', r.id,
                    'installation',
                    ((r.extra_params->'plugin') - 'auth_token_sha256' - 'needs_reauth') || pg_catalog.jsonb_build_object(
                        'status', CASE
                            WHEN COALESCE(r.error_message, '') = 'w2_cutover_needs_reauth'
                                 OR r.extra_params #>> '{plugin,status}' = 'needs_reauth'
                                 OR COALESCE(r.extra_params #>> '{plugin,needs_reauth}', '') = 'true'
                            THEN 'needs_reauth'
                            ELSE r.extra_params #>> '{plugin,status}'
                        END,
                        'desired_state', CASE
                            WHEN COALESCE(r.error_message, '') = 'w2_cutover_needs_reauth'
                                 OR r.extra_params #>> '{plugin,status}' = 'needs_reauth'
                                 OR COALESCE(r.extra_params #>> '{plugin,needs_reauth}', '') = 'true'
                            THEN 'stopped'
                            ELSE coalesce(
                                NULLIF(r.extra_params #>> '{plugin,desired_state}', ''),
                                CASE WHEN r.extra_params #>> '{plugin,status}' = 'active'
                                     THEN 'running' ELSE 'stopped' END
                            )
                        END,
                        'intent_revision', CASE
                            WHEN coalesce(r.extra_params #>> '{plugin,intent_revision}', '') ~ '^[1-9][0-9]*$'
                            THEN (r.extra_params #>> '{plugin,intent_revision}')::integer
                            ELSE 1
                        END,
                        'owner_node_id', (r.extra_params->'plugin')->'owner_node_id'
                    )
                )
                ORDER BY r.id
            ),
            '[]'::jsonb
        )
        FROM public.ml_backend_registry r
        WHERE r.extra_params ? 'plugin'
    $_$;

CREATE OR REPLACE FUNCTION yoao_inference_topology_v1.update_direct_plugin_credentials(
    p_id uuid,
    p_expected_revision integer,
    p_auth_method text,
    p_auth_token text,
    p_auth_token_sha256 text
) RETURNS jsonb
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog', 'pg_temp'
    AS $_$
DECLARE
    r public.ml_backend_registry%ROWTYPE;
    i jsonb;
    next_i jsonb;
    next_extra jsonb;
    next_status text;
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

    next_status := CASE
        WHEN i ->> 'status' = 'needs_reauth'
             OR COALESCE(i ->> 'needs_reauth', '') = 'true'
             OR COALESCE(r.error_message, '') = 'w2_cutover_needs_reauth'
        THEN 'disabled'
        ELSE i ->> 'status'
    END;
    next_i := (i - 'auth_token_sha256' - 'needs_reauth') || pg_catalog.jsonb_build_object(
        'revision', p_expected_revision + 1,
        'status', next_status
    );
    next_extra := (r.extra_params - 'plugin_auth_token_sha256' - 'needs_reauth')
        || pg_catalog.jsonb_build_object('plugin', next_i);
    IF p_auth_token_sha256 IS NOT NULL THEN
        next_extra := next_extra || pg_catalog.jsonb_build_object('plugin_auth_token_sha256', p_auth_token_sha256);
    END IF;

    UPDATE public.ml_backend_registry
    SET auth_method = p_auth_method,
        auth_token = p_auth_token,
        error_message = CASE
            WHEN error_message = 'w2_cutover_needs_reauth' THEN NULL
            ELSE error_message
        END,
        extra_params = next_extra,
        updated_at = pg_catalog.clock_timestamp()
    WHERE id = p_id;

    RETURN pg_catalog.jsonb_build_object('registry_id', p_id, 'installation', next_i);
END;
$_$;

CREATE OR REPLACE FUNCTION yoao_inference_topology_v1.rotate_plugin_auth_token(
    p_id uuid,
    p_expected_revision integer,
    p_new_auth_token text,
    p_new_auth_token_sha256 text
) RETURNS jsonb
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog', 'pg_temp'
    AS $_$
DECLARE
    r public.ml_backend_registry%ROWTYPE;
    i jsonb;
    next_status text;
BEGIN
    IF p_id IS NULL
       OR coalesce(length(p_new_auth_token),0) < 32
       OR coalesce(p_new_auth_token_sha256,'') !~ '^[0-9a-f]{64}$'
       OR p_new_auth_token LIKE 'retired-sha256:%' THEN
        RAISE EXCEPTION USING ERRCODE='22023', MESSAGE='invalid plugin auth token rotation request';
    END IF;
    SELECT * INTO r FROM public.ml_backend_registry WHERE id=p_id FOR UPDATE;
    IF NOT FOUND OR NOT (r.extra_params ? 'plugin') THEN
        RAISE EXCEPTION USING ERRCODE='22023', MESSAGE='plugin installation not found';
    END IF;
    i := (r.extra_params->'plugin') - 'auth_token_sha256' - 'needs_reauth';
    IF (i->>'revision')::integer IS DISTINCT FROM p_expected_revision THEN
        RAISE EXCEPTION USING ERRCODE='22023', MESSAGE='stale plugin installation revision';
    END IF;
    IF i->>'status' = 'retired' OR coalesce(r.auth_token,'') LIKE 'retired-sha256:%' THEN
        RAISE EXCEPTION USING ERRCODE='22023', MESSAGE='cannot rotate auth token on retired plugin installation';
    END IF;
    next_status := CASE
        WHEN i->>'status' = 'needs_reauth' OR COALESCE(r.error_message, '') = 'w2_cutover_needs_reauth'
        THEN 'disabled'
        ELSE i->>'status'
    END;
    i := i || jsonb_build_object('revision', p_expected_revision + 1, 'status', next_status);
    UPDATE public.ml_backend_registry
       SET auth_token = p_new_auth_token,
           error_message = CASE
               WHEN error_message = 'w2_cutover_needs_reauth' THEN NULL
               ELSE error_message
           END,
           extra_params = jsonb_set(
               jsonb_set(extra_params - 'needs_reauth', '{plugin}', i, true),
               '{plugin_auth_token_sha256}',
               to_jsonb(p_new_auth_token_sha256),
               true
           ),
           updated_at = clock_timestamp()
     WHERE id = p_id;
    RETURN jsonb_build_object('registry_id', p_id, 'installation', i);
END;
$_$;

CREATE OR REPLACE FUNCTION yoao_inference_routing_v1._routing_step_0279(p_action text, p_arguments text) RETURNS jsonb
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog', 'pg_temp'
    SET "TimeZone" TO 'UTC'
    SET "DateStyle" TO 'ISO, YMD'
    SET extra_float_digits TO '3'
    AS $_$
DECLARE
    v_args jsonb;
    v_id uuid;
    v_request_id uuid;
    v_scope_id uuid;
    v_control_id uuid;
    v_attempt_id uuid;
    v_registry_id uuid;
    v_pool_id uuid;
    v_project_id uuid;
    v_required_instance_id uuid;
    v_physical_pool_id uuid;
    v_member_id uuid;
    v_generation bigint;
    v_config_revision bigint;
    v_eligibility_revision bigint;
    v_authority_epoch uuid;
    v_realm text;
    v_mode text;
    v_operation text;
    v_owner text;
    v_sha text;
    v_capability text;
    v_snapshot_token text;
    v_snapshot jsonb;
    v_payload jsonb;
    v_result jsonb;
    v_scope_view jsonb;
    v_control_view jsonb;
    v_members jsonb := '[]'::jsonb;
    v_snapshot_members jsonb := '[]'::jsonb;
    v_pool_row jsonb;
    v_registry_row jsonb;
    v_member_row jsonb;
    v_initial_members jsonb := '[]'::jsonb;
    v_current_members jsonb := '[]'::jsonb;
    v_registry_ids uuid[] := ARRAY[]::uuid[];
    v_candidate_ids uuid[] := ARRAY[]::uuid[];
    v_eligible_ids uuid[] := ARRAY[]::uuid[];
    v_eligible_weights integer[] := ARRAY[]::integer[];
    v_candidate text;
    v_json_element jsonb;
    v_now timestamptz;
    v_deadline timestamptz;
    v_ttl bigint;
    v_health_max_age bigint;
    v_association_enabled boolean;
    v_personal_default boolean := false;
    v_pool_enabled boolean;
    v_legacy_instance uuid;
    v_current_count bigint;
    v_max_concurrency integer;
    v_weight integer;
    v_total_weight bigint := 0;
    v_current_weight bigint;
    v_winner uuid;
    v_winner_weight bigint;
    v_found_candidate boolean := false;
    v_state record;
    v_scope record;
    v_attempt record;
    v_control record;
    v_receipt record;
    v_registry record;
    v_pool record;
    v_member record;
    v_transport jsonb;
    v_transport_hash text;
    v_header_token text;
    v_new_epoch uuid;
    v_retired_epoch uuid;
    v_challenge text;
    v_epoch_key bytea;
    v_reply jsonb;
    v_reply_incarnation uuid;
    v_reply_command uuid;
    v_reply_registry uuid;
    v_reply_epoch uuid;
    v_attempt_count bigint;
    v_active_count bigint;
    v_uncertain_count bigint;
    v_control_count bigint;
    v_response_count bigint;
    v_failed_response boolean;
    v_topology jsonb;
    v_expected_topology jsonb;
    v_locked_pool_id uuid;
    v_item uuid;
    v_deadline_ms bigint;
    v_creating_xid xid8;
    v_secret bytea;
    v_origin_xid xid8;
    v_subject text;
    v_plaintext text;
    v_ciphertext bytea;
    v_subject_json jsonb;
    v_identity_hash text;
    v_method text;
    v_path text;
    v_reason text;
    v_status_code integer;
    v_finish_kind text;
    v_index integer;
BEGIN
    IF p_action IS NULL OR p_arguments IS NULL
       OR pg_catalog.octet_length(p_action) > 48
       OR pg_catalog.octet_length(p_arguments) > 16777216 THEN
        RAISE EXCEPTION USING ERRCODE = '22023', MESSAGE = 'invalid routing request';
    END IF;
    BEGIN
        v_args := p_arguments::jsonb;
    EXCEPTION WHEN OTHERS THEN
        RAISE EXCEPTION USING ERRCODE = '22023', MESSAGE = 'invalid routing request';
    END;
    IF pg_catalog.jsonb_typeof(v_args) IS DISTINCT FROM 'object' THEN
        RAISE EXCEPTION USING ERRCODE = '22023', MESSAGE = 'invalid routing request';
    END IF;

    CASE p_action
    WHEN 'command_status' THEN
        IF NOT yoao_inference_routing_v1._routing_exact_keys(
            v_args, ARRAY['request_id', 'command_sha256']
        ) THEN
            RAISE EXCEPTION USING ERRCODE = '22023', MESSAGE = 'invalid routing command status';
        END IF;
        v_request_id := yoao_inference_routing_v1._routing_uuid(v_args ->> 'request_id');
        v_sha := v_args ->> 'command_sha256';
        IF pg_catalog.jsonb_typeof(v_args -> 'command_sha256') IS DISTINCT FROM 'string'
           OR v_sha !~ '^[0-9a-f]{64}$' THEN
            RAISE EXCEPTION USING ERRCODE = '22023', MESSAGE = 'invalid routing command status';
        END IF;
        PERFORM pg_catalog.pg_advisory_xact_lock(
            pg_catalog.hashtextextended('aap-routing-command:' || v_request_id::text, 412091)
        );
        SELECT receipt.id, receipt.command_sha256, receipt.operation,
               receipt.result, receipt.creating_xid, receipt.realm
        INTO v_receipt
        FROM yoao_inference_routing_v1.command_receipts AS receipt
        WHERE receipt.id = v_request_id;
        IF NOT FOUND THEN
            RETURN yoao_inference_routing_v1._routing_reply(
                'ok', pg_catalog.jsonb_build_object('receipt', NULL)
            );
        END IF;
        IF v_receipt.realm IS DISTINCT FROM yoao_inference_routing_v1._routing_realm()
           OR yoao_inference_routing_v1._routing_secret() IS NULL THEN
            RETURN yoao_inference_routing_v1._routing_reply(
                'ok', pg_catalog.jsonb_build_object('receipt', NULL)
            );
        END IF;
        IF v_receipt.command_sha256 IS DISTINCT FROM v_sha THEN
            RAISE EXCEPTION USING ERRCODE = '22023', MESSAGE = 'routing command identity conflict';
        END IF;
        RETURN yoao_inference_routing_v1._routing_reply('ok', pg_catalog.jsonb_build_object(
            'receipt', pg_catalog.jsonb_build_object(
                'request_id', v_request_id,
                'command_sha256', v_receipt.command_sha256,
                'operation', v_receipt.operation,
                'state', CASE WHEN v_receipt.creating_xid = pg_catalog.pg_current_xact_id()
                              THEN 'caller_pending' ELSE 'committed' END,
                'result', v_receipt.result
            )
        ));

    WHEN 'record_command' THEN
        IF yoao_inference_routing_v1._routing_secret() IS NULL THEN
            RETURN yoao_inference_routing_v1._routing_rejected('backend_not_ready');
        END IF;
        IF NOT yoao_inference_routing_v1._routing_exact_keys(
            v_args, ARRAY['request_id', 'command_sha256', 'operation', 'result']
        ) THEN
            RAISE EXCEPTION USING ERRCODE = '22023', MESSAGE = 'invalid routing command receipt';
        END IF;
        v_request_id := yoao_inference_routing_v1._routing_uuid(v_args ->> 'request_id');
        v_sha := v_args ->> 'command_sha256';
        v_operation := v_args ->> 'operation';
        IF pg_catalog.jsonb_typeof(v_args -> 'command_sha256') IS DISTINCT FROM 'string'
           OR v_sha !~ '^[0-9a-f]{64}$'
           OR pg_catalog.jsonb_typeof(v_args -> 'operation') IS DISTINCT FROM 'string'
           OR v_operation NOT IN ('acquire', 'begin', 'settle', 'heartbeat', 'close',
                                  'scope_status', 'reconcile', 'prepare_control', 'finish_control',
                                  'begin_control', 'settle_control')
           OR pg_catalog.jsonb_typeof(v_args -> 'result') IS DISTINCT FROM 'object'
           OR pg_catalog.octet_length((v_args -> 'result')::text) > 65536
           OR NOT yoao_inference_routing_v1._routing_receipt_safe(v_args -> 'result') THEN
            RAISE EXCEPTION USING ERRCODE = '22023', MESSAGE = 'invalid routing command receipt';
        END IF;
        PERFORM pg_catalog.pg_advisory_xact_lock(
            pg_catalog.hashtextextended('aap-routing-command:' || v_request_id::text, 412091)
        );
        SELECT receipt.id, receipt.command_sha256, receipt.operation,
               receipt.result, receipt.creating_xid, receipt.realm
        INTO v_receipt
        FROM yoao_inference_routing_v1.command_receipts AS receipt
        WHERE receipt.id = v_request_id
        FOR UPDATE;
        IF FOUND THEN
            IF v_receipt.realm IS DISTINCT FROM yoao_inference_routing_v1._routing_realm()
               OR v_receipt.command_sha256 IS DISTINCT FROM v_sha
               OR v_receipt.operation IS DISTINCT FROM v_operation
               OR v_receipt.result IS DISTINCT FROM (v_args -> 'result') THEN
                RAISE EXCEPTION USING ERRCODE = '22023', MESSAGE = 'routing command identity conflict';
            END IF;
        ELSE
            INSERT INTO yoao_inference_routing_v1.command_receipts (
                id, command_sha256, operation, result, creating_xid, realm
            ) VALUES (
                v_request_id, v_sha, v_operation, v_args -> 'result',
                pg_catalog.pg_current_xact_id(), yoao_inference_routing_v1._routing_realm()
            );
            SELECT v_request_id AS id, v_sha AS command_sha256,
                   v_operation AS operation, (v_args -> 'result') AS result,
                   pg_catalog.pg_current_xact_id() AS creating_xid
            INTO v_receipt;
        END IF;
        RETURN yoao_inference_routing_v1._routing_reply('ok', pg_catalog.jsonb_build_object(
            'receipt', pg_catalog.jsonb_build_object(
                'request_id', v_request_id,
                'command_sha256', v_sha,
                'operation', v_operation,
                'state', CASE WHEN v_receipt.creating_xid = pg_catalog.pg_current_xact_id()
                              THEN 'caller_pending' ELSE 'committed' END,
                'result', v_receipt.result
            )
        ));

    WHEN 'admission_snapshot' THEN
        IF NOT yoao_inference_routing_v1._routing_exact_keys(
            v_args - 'personal_default',
            ARRAY['pool_id', 'registry_id', 'project_id', 'mode',
                  'required_instance_id', 'health_max_age_seconds']
        ) THEN
            RAISE EXCEPTION USING ERRCODE = '22023', MESSAGE = 'invalid routing snapshot request';
        END IF;
        IF v_args ? 'personal_default' THEN
            IF pg_catalog.jsonb_typeof(v_args -> 'personal_default') IS DISTINCT FROM 'boolean' THEN
                RAISE EXCEPTION USING ERRCODE = '22023', MESSAGE = 'invalid routing snapshot request';
            END IF;
            v_personal_default := (v_args ->> 'personal_default')::boolean;
        ELSE
            v_personal_default := false;
        END IF;
        v_mode := v_args ->> 'mode';
        IF pg_catalog.jsonb_typeof(v_args -> 'mode') IS DISTINCT FROM 'string'
           OR v_mode NOT IN ('off', 'observe', 'enforce', 'direct') THEN
            RAISE EXCEPTION USING ERRCODE = '22023', MESSAGE = 'invalid routing snapshot request';
        END IF;
        v_health_max_age := yoao_inference_routing_v1._routing_integer(
            v_args -> 'health_max_age_seconds', 1, 604800
        );
        IF v_args -> 'pool_id' <> 'null'::jsonb THEN
            v_pool_id := yoao_inference_routing_v1._routing_uuid(v_args ->> 'pool_id');
        ELSE
            v_pool_id := NULL;
        END IF;
        IF v_args -> 'registry_id' <> 'null'::jsonb THEN
            v_registry_id := yoao_inference_routing_v1._routing_uuid(v_args ->> 'registry_id');
        ELSE
            v_registry_id := NULL;
        END IF;
        IF v_args -> 'project_id' <> 'null'::jsonb THEN
            v_project_id := yoao_inference_routing_v1._routing_uuid(v_args ->> 'project_id');
        ELSE
            v_project_id := NULL;
        END IF;
        IF v_args -> 'required_instance_id' <> 'null'::jsonb THEN
            v_required_instance_id := yoao_inference_routing_v1._routing_uuid(
                v_args ->> 'required_instance_id'
            );
        ELSE
            v_required_instance_id := NULL;
        END IF;
        IF (v_mode = 'direct' AND (v_pool_id IS NOT NULL OR v_registry_id IS NULL))
           OR (v_mode <> 'direct' AND (v_pool_id IS NULL OR v_registry_id IS NOT NULL))
           OR (v_mode = 'direct' AND v_required_instance_id IS NOT NULL
               AND v_required_instance_id IS DISTINCT FROM v_registry_id) THEN
            RETURN yoao_inference_routing_v1._routing_rejected('pool_unavailable');
        END IF;
        v_realm := yoao_inference_routing_v1._routing_realm();
        IF v_realm IS NULL OR yoao_inference_routing_v1._routing_secret() IS NULL THEN
            RETURN yoao_inference_routing_v1._routing_rejected('backend_not_ready');
        END IF;

        IF v_mode = 'direct' THEN
            v_registry_ids := ARRAY[v_registry_id];
            SELECT member.pool_id
            INTO v_physical_pool_id
            FROM public.ml_backend_pool_members AS member
            WHERE member.registry_id = v_registry_id;
            v_physical_pool_id := CASE WHEN FOUND THEN v_physical_pool_id ELSE NULL END;
        ELSE
            SELECT pg_catalog.to_jsonb(pool), pool.enabled, pool.legacy_instance_id,
                   pool.routing_generation
            INTO v_pool_row, v_pool_enabled, v_legacy_instance, v_generation
            FROM public.ml_backend_service_pools AS pool
            WHERE pool.id = v_pool_id;
            IF NOT FOUND THEN
                RETURN yoao_inference_routing_v1._routing_rejected('pool_unavailable');
            END IF;
            IF v_pool_enabled IS DISTINCT FROM TRUE OR v_legacy_instance IS NULL THEN
                RETURN yoao_inference_routing_v1._routing_rejected('pool_not_enabled');
            END IF;
            v_physical_pool_id := v_pool_id;
            SELECT COALESCE(pg_catalog.array_agg(member.registry_id ORDER BY member.registry_id),
                            ARRAY[]::uuid[]),
                   COALESCE(pg_catalog.jsonb_agg(pg_catalog.to_jsonb(member)
                             ORDER BY member.registry_id), '[]'::jsonb)
            INTO v_registry_ids, v_initial_members
            FROM public.ml_backend_pool_members AS member
            WHERE member.pool_id = v_pool_id;
        END IF;

        BEGIN
            FOR v_item IN
                SELECT item.registry_id
                FROM pg_catalog.unnest(v_registry_ids) AS item(registry_id)
                ORDER BY item.registry_id
            LOOP
                PERFORM registry.id
                FROM public.ml_backend_registry AS registry
                WHERE registry.id = v_item
                FOR SHARE NOWAIT;
                IF NOT FOUND THEN
                    RETURN yoao_inference_routing_v1._routing_rejected('generation_mismatch');
                END IF;
            END LOOP;
            IF v_physical_pool_id IS NOT NULL THEN
                PERFORM yoao_inference_routing_v1._routing_lock_admission_pool(v_physical_pool_id);
                SELECT pg_catalog.to_jsonb(pool), pool.enabled, pool.legacy_instance_id,
                       pool.routing_generation
                INTO v_pool_row, v_pool_enabled, v_legacy_instance, v_generation
                FROM public.ml_backend_service_pools AS pool
                WHERE pool.id = v_physical_pool_id;
                IF NOT FOUND THEN
                    RETURN yoao_inference_routing_v1._routing_rejected('pool_unavailable');
                END IF;
            END IF;
            IF v_mode = 'direct' AND v_physical_pool_id IS NOT NULL THEN
                PERFORM member.id
                FROM public.ml_backend_pool_members AS member
                WHERE member.pool_id = v_physical_pool_id
                  AND member.registry_id = v_registry_id
                FOR SHARE NOWAIT;
            ELSIF v_mode <> 'direct' THEN
                PERFORM member.id
                FROM public.ml_backend_pool_members AS member
                WHERE member.pool_id = v_pool_id
                ORDER BY member.registry_id
                FOR SHARE NOWAIT;
            END IF;
        EXCEPTION WHEN lock_not_available THEN
            RETURN yoao_inference_routing_v1._routing_rejected('management_busy');
        END;

        IF v_mode <> 'direct' THEN
            SELECT COALESCE(pg_catalog.array_agg(member.registry_id ORDER BY member.registry_id),
                            ARRAY[]::uuid[]),
                   COALESCE(pg_catalog.jsonb_agg(pg_catalog.to_jsonb(member)
                             ORDER BY member.registry_id), '[]'::jsonb)
            INTO v_candidate_ids, v_current_members
            FROM public.ml_backend_pool_members AS member
            WHERE member.pool_id = v_pool_id;
            IF v_candidate_ids IS DISTINCT FROM v_registry_ids
               OR v_current_members IS DISTINCT FROM v_initial_members THEN
                RETURN yoao_inference_routing_v1._routing_rejected('generation_mismatch');
            END IF;
            IF v_pool_enabled IS DISTINCT FROM TRUE OR v_legacy_instance IS NULL THEN
                RETURN yoao_inference_routing_v1._routing_rejected('pool_not_enabled');
            END IF;
            IF v_project_id IS NOT NULL THEN
                IF NOT yoao_inference_routing_v1._routing_project_pool_admitted(
                    v_project_id, v_pool_id, v_personal_default
                ) THEN
                    RETURN yoao_inference_routing_v1._routing_rejected('pool_not_enabled');
                END IF;
            END IF;
        ELSE
            IF v_physical_pool_id IS NOT NULL THEN
                SELECT COALESCE(pg_catalog.jsonb_agg(pg_catalog.to_jsonb(member)
                             ORDER BY member.registry_id), '[]'::jsonb)
                INTO v_current_members
                FROM public.ml_backend_pool_members AS member
                WHERE member.pool_id = v_physical_pool_id
                  AND member.registry_id = v_registry_id;
            ELSE
                v_current_members := '[]'::jsonb;
            END IF;
        END IF;

        FOR v_registry_id IN
            SELECT item.registry_id
            FROM pg_catalog.unnest(v_registry_ids) AS item(registry_id)
            ORDER BY item.registry_id
        LOOP
            SELECT registry.*
            INTO v_registry
            FROM public.ml_backend_registry AS registry
            WHERE registry.id = v_registry_id;
            IF NOT FOUND THEN
                RETURN yoao_inference_routing_v1._routing_rejected('generation_mismatch');
            END IF;
            SELECT state.*
            INTO v_state
            FROM yoao_inference_routing_v1.registry_state AS state
            WHERE state.registry_id = v_registry_id;
            IF NOT FOUND OR v_state.realm IS DISTINCT FROM v_realm THEN
                RETURN yoao_inference_routing_v1._routing_rejected('backend_not_ready');
            END IF;
            IF v_mode = 'direct' THEN
                SELECT pg_catalog.to_jsonb(member)
                INTO v_member_row
                FROM public.ml_backend_pool_members AS member
                WHERE member.registry_id = v_registry_id;
            ELSE
                SELECT pg_catalog.to_jsonb(member)
                INTO v_member_row
                FROM public.ml_backend_pool_members AS member
                WHERE member.pool_id = v_pool_id
                  AND member.registry_id = v_registry_id;
            END IF;
            IF NOT FOUND THEN
                v_member_row := NULL;
            END IF;
            v_max_concurrency := yoao_inference_routing_v1._routing_max_concurrency(v_registry_id);
            v_members := v_members || pg_catalog.jsonb_build_array(
                pg_catalog.jsonb_build_object(
                    'member', v_member_row,
                    'registry', pg_catalog.to_jsonb(v_registry),
                    'max_concurrency', v_max_concurrency
                )
            );
            v_snapshot_members := v_snapshot_members || pg_catalog.jsonb_build_array(
                pg_catalog.jsonb_build_object(
                    'registry_id', v_registry_id,
                    'member_id', CASE WHEN v_member_row IS NULL THEN NULL ELSE (v_member_row ->> 'id')::uuid END,
                    'pool_id', CASE WHEN v_member_row IS NULL THEN NULL ELSE (v_member_row ->> 'pool_id')::uuid END,
                    'traffic_state', v_member_row ->> 'traffic_state',
                    'weight', CASE WHEN v_member_row IS NULL THEN NULL ELSE (v_member_row ->> 'weight')::integer END,
                    'config_revision', v_state.config_revision,
                    'eligibility_revision', v_state.eligibility_revision,
                    'authority_epoch', v_state.authority_epoch,
                    'max_concurrency', v_max_concurrency
                )
            );
        END LOOP;

        v_payload := pg_catalog.jsonb_build_object(
            'schema', 'aap-inference-routing-snapshot/v1',
            'realm', v_realm,
            'xid', pg_catalog.pg_current_xact_id()::text,
            'mode', v_mode,
            'pool_id', v_pool_id,
            'physical_pool_id', v_physical_pool_id,
            'physical_generation', CASE WHEN v_mode = 'direct' THEN v_generation ELSE NULL END,
            'registry_id', CASE WHEN v_mode = 'direct' THEN v_registry_id ELSE NULL END,
            'project_id', v_project_id,
            'required_instance_id', v_required_instance_id,
            'generation', v_generation,
            'health_max_age_seconds', v_health_max_age,
            'pool_enabled', v_pool_enabled,
            'legacy_instance_id', v_legacy_instance,
            'personal_default', v_personal_default,
            'members', v_snapshot_members
        );
        v_snapshot_token := yoao_inference_routing_v1._routing_sign_snapshot(v_payload);
        RETURN yoao_inference_routing_v1._routing_reply('ok', pg_catalog.jsonb_build_object(
            'snapshot', v_snapshot_token,
            'pool', CASE WHEN v_mode = 'direct' THEN NULL ELSE v_pool_row END,
            'members', v_members,
            'observed_at', pg_catalog.clock_timestamp()
        ));

    WHEN 'reserve_scope' THEN
        IF NOT yoao_inference_routing_v1._routing_exact_keys(
            v_args, ARRAY['snapshot', 'candidate_ids', 'scope_id', 'command_sha256',
                          'owner', 'operation', 'ttl_ms']
        ) THEN
            RAISE EXCEPTION USING ERRCODE = '22023', MESSAGE = 'invalid routing scope request';
        END IF;
        v_snapshot_token := v_args ->> 'snapshot';
        IF pg_catalog.jsonb_typeof(v_args -> 'snapshot') IS DISTINCT FROM 'string'
           OR pg_catalog.jsonb_typeof(v_args -> 'candidate_ids') IS DISTINCT FROM 'array'
           OR pg_catalog.jsonb_typeof(v_args -> 'command_sha256') IS DISTINCT FROM 'string'
           OR pg_catalog.jsonb_typeof(v_args -> 'owner') IS DISTINCT FROM 'string'
           OR pg_catalog.jsonb_typeof(v_args -> 'operation') IS DISTINCT FROM 'string' THEN
            RAISE EXCEPTION USING ERRCODE = '22023', MESSAGE = 'invalid routing scope request';
        END IF;
        v_scope_id := yoao_inference_routing_v1._routing_uuid(v_args ->> 'scope_id');
        v_sha := v_args ->> 'command_sha256';
        v_owner := v_args ->> 'owner';
        v_operation := v_args ->> 'operation';
        v_ttl := yoao_inference_routing_v1._routing_integer(v_args -> 'ttl_ms', 1, 2147483647);
        IF v_sha !~ '^[0-9a-f]{64}$'
           OR pg_catalog.char_length(v_owner) NOT BETWEEN 1 AND 512
           OR pg_catalog.char_length(v_operation) NOT BETWEEN 1 AND 96 THEN
            RAISE EXCEPTION USING ERRCODE = '22023', MESSAGE = 'invalid routing scope request';
        END IF;
        IF v_operation LIKE 'control:%' THEN
            RETURN yoao_inference_routing_v1._routing_rejected('invalid_command');
        END IF;
        v_snapshot := yoao_inference_routing_v1._routing_open_snapshot(v_snapshot_token);
        IF NOT yoao_inference_routing_v1._routing_exact_keys(
            v_snapshot - 'personal_default',
            ARRAY['schema', 'realm', 'xid', 'mode', 'pool_id',
                  'physical_pool_id', 'physical_generation', 'registry_id',
                  'project_id', 'required_instance_id', 'generation', 'health_max_age_seconds',
                  'pool_enabled', 'legacy_instance_id', 'members']
        ) OR v_snapshot ->> 'schema' IS DISTINCT FROM 'aap-inference-routing-snapshot/v1'
          OR v_snapshot ->> 'realm' IS DISTINCT FROM yoao_inference_routing_v1._routing_realm()
          OR v_snapshot ->> 'xid' IS DISTINCT FROM pg_catalog.pg_current_xact_id()::text
          OR pg_catalog.jsonb_typeof(v_snapshot -> 'members') IS DISTINCT FROM 'array' THEN
            RETURN yoao_inference_routing_v1._routing_rejected('generation_mismatch');
        END IF;
        v_mode := v_snapshot ->> 'mode';
        v_realm := v_snapshot ->> 'realm';
        v_personal_default := COALESCE((v_snapshot ->> 'personal_default')::boolean, false);
        IF v_snapshot -> 'pool_id' <> 'null'::jsonb THEN
            v_pool_id := yoao_inference_routing_v1._routing_uuid(v_snapshot ->> 'pool_id');
        ELSE
            v_pool_id := NULL;
        END IF;
        IF v_snapshot -> 'registry_id' <> 'null'::jsonb THEN
            v_registry_id := yoao_inference_routing_v1._routing_uuid(v_snapshot ->> 'registry_id');
        ELSE
            v_registry_id := NULL;
        END IF;
        IF v_snapshot -> 'project_id' <> 'null'::jsonb THEN
            v_project_id := yoao_inference_routing_v1._routing_uuid(v_snapshot ->> 'project_id');
        ELSE
            v_project_id := NULL;
        END IF;
        IF v_snapshot -> 'required_instance_id' <> 'null'::jsonb THEN
            v_required_instance_id := yoao_inference_routing_v1._routing_uuid(
                v_snapshot ->> 'required_instance_id'
            );
        ELSE
            v_required_instance_id := NULL;
        END IF;
        IF v_snapshot -> 'physical_pool_id' <> 'null'::jsonb THEN
            v_physical_pool_id := yoao_inference_routing_v1._routing_uuid(
                v_snapshot ->> 'physical_pool_id'
            );
        ELSE
            v_physical_pool_id := NULL;
        END IF;
        IF v_mode = 'direct' AND v_registry_id IS NULL THEN
            RETURN yoao_inference_routing_v1._routing_rejected('pool_unavailable');
        ELSIF v_mode <> 'direct' AND v_pool_id IS NULL THEN
            RETURN yoao_inference_routing_v1._routing_rejected('pool_unavailable');
        END IF;

        SELECT scope.id, scope.command_sha256, scope.owner, scope.operation,
               scope.registry_id, scope.pool_id, scope.project_id, scope.mode
        INTO v_scope
        FROM yoao_inference_routing_v1.scopes AS scope
        WHERE scope.id = v_scope_id;
        IF FOUND THEN
            IF v_scope.command_sha256 IS DISTINCT FROM v_sha
               OR v_scope.owner IS DISTINCT FROM v_owner
               OR v_scope.operation IS DISTINCT FROM v_operation
               OR v_scope.mode IS DISTINCT FROM v_mode
               OR v_scope.pool_id IS DISTINCT FROM v_pool_id
               OR v_scope.project_id IS DISTINCT FROM v_project_id THEN
                RAISE EXCEPTION USING ERRCODE = '22023', MESSAGE = 'routing scope identity conflict';
            END IF;
            RETURN yoao_inference_routing_v1._routing_reply('ok', pg_catalog.jsonb_build_object(
                'scope', yoao_inference_routing_v1._routing_scope_view(v_scope_id, true)
            ));
        END IF;

        IF pg_catalog.jsonb_array_length(v_args -> 'candidate_ids') = 0 THEN
            RETURN yoao_inference_routing_v1._routing_rejected('pool_unavailable');
        END IF;
        FOR v_json_element IN
            SELECT element.value
            FROM pg_catalog.jsonb_array_elements(v_args -> 'candidate_ids') AS element(value)
        LOOP
            IF pg_catalog.jsonb_typeof(v_json_element) IS DISTINCT FROM 'string' THEN
                RAISE EXCEPTION USING ERRCODE = '22023', MESSAGE = 'invalid routing candidate';
            END IF;
            v_item := yoao_inference_routing_v1._routing_uuid(v_json_element #>> '{}');
            IF v_item = ANY(v_candidate_ids) THEN
                RAISE EXCEPTION USING ERRCODE = '22023', MESSAGE = 'duplicate routing candidate';
            END IF;
            v_candidate_ids := pg_catalog.array_append(v_candidate_ids, v_item);
        END LOOP;
        IF v_mode = 'direct' AND (
            pg_catalog.cardinality(v_candidate_ids) <> 1
            OR v_candidate_ids[1] IS DISTINCT FROM v_registry_id
        ) THEN
            RAISE EXCEPTION USING ERRCODE = '22023', MESSAGE = 'invalid direct routing candidate';
        END IF;
        IF v_required_instance_id IS NOT NULL AND (
            pg_catalog.cardinality(v_candidate_ids) <> 1
            OR v_candidate_ids[1] IS DISTINCT FROM v_required_instance_id
        ) THEN
            RAISE EXCEPTION USING ERRCODE = '22023', MESSAGE = 'routing candidate violates required instance';
        END IF;

        v_registry_ids := ARRAY[]::uuid[];
        FOR v_json_element IN
            SELECT element.value
            FROM pg_catalog.jsonb_array_elements(v_snapshot -> 'members') AS element(value)
        LOOP
            IF pg_catalog.jsonb_typeof(v_json_element) IS DISTINCT FROM 'object'
               OR pg_catalog.jsonb_typeof(v_json_element -> 'registry_id') IS DISTINCT FROM 'string' THEN
                RAISE EXCEPTION USING ERRCODE = '22023', MESSAGE = 'invalid routing snapshot';
            END IF;
            v_item := yoao_inference_routing_v1._routing_uuid(v_json_element ->> 'registry_id');
            IF v_item = ANY(v_registry_ids) THEN
                RAISE EXCEPTION USING ERRCODE = '22023', MESSAGE = 'invalid routing snapshot';
            END IF;
            v_registry_ids := pg_catalog.array_append(v_registry_ids, v_item);
        END LOOP;
        IF v_mode = 'direct' AND NOT (v_registry_id = ANY(v_registry_ids)) THEN
            RAISE EXCEPTION USING ERRCODE = '22023', MESSAGE = 'invalid routing snapshot';
        END IF;
        FOREACH v_item IN ARRAY v_candidate_ids LOOP
            IF NOT (v_item = ANY(v_registry_ids)) THEN
                RAISE EXCEPTION USING ERRCODE = '22023', MESSAGE = 'routing candidate outside snapshot';
            END IF;
        END LOOP;

        BEGIN
            FOR v_item IN
                SELECT item.registry_id
                FROM pg_catalog.unnest(v_registry_ids) AS item(registry_id)
                ORDER BY item.registry_id
            LOOP
                PERFORM registry.id
                FROM public.ml_backend_registry AS registry
                WHERE registry.id = v_item
                FOR SHARE NOWAIT;
                IF NOT FOUND THEN
                    RETURN yoao_inference_routing_v1._routing_rejected('generation_mismatch');
                END IF;
            END LOOP;
            IF v_physical_pool_id IS NOT NULL THEN
                PERFORM yoao_inference_routing_v1._routing_lock_admission_pool(v_physical_pool_id);
                SELECT pool.routing_generation, pool.enabled, pool.legacy_instance_id
                INTO v_generation, v_pool_enabled, v_legacy_instance
                FROM public.ml_backend_service_pools AS pool
                WHERE pool.id = v_physical_pool_id;
                IF NOT FOUND THEN
                    RETURN yoao_inference_routing_v1._routing_rejected('generation_mismatch');
                END IF;
                PERFORM member.id
                FROM public.ml_backend_pool_members AS member
                WHERE member.pool_id = v_physical_pool_id
                ORDER BY member.registry_id
                FOR SHARE NOWAIT;
            END IF;
        EXCEPTION WHEN lock_not_available THEN
            RETURN yoao_inference_routing_v1._routing_rejected('management_busy');
        END;

        IF v_mode <> 'direct' THEN
            IF v_pool_enabled IS DISTINCT FROM TRUE OR v_legacy_instance IS NULL
               OR v_generation IS DISTINCT FROM (v_snapshot ->> 'generation')::bigint THEN
                RETURN yoao_inference_routing_v1._routing_rejected('generation_mismatch');
            END IF;
            IF v_project_id IS NOT NULL THEN
                IF NOT yoao_inference_routing_v1._routing_project_pool_admitted(
                    v_project_id, v_pool_id, v_personal_default
                ) THEN
                    RETURN yoao_inference_routing_v1._routing_rejected('pool_not_enabled');
                END IF;
            END IF;
            SELECT COALESCE(pg_catalog.jsonb_agg(pg_catalog.jsonb_build_object(
                         'id', member.id,
                         'pool_id', member.pool_id,
                         'registry_id', member.registry_id,
                         'traffic_state', member.traffic_state,
                         'weight', member.weight
                     ) ORDER BY member.registry_id), '[]'::jsonb)
            INTO v_current_members
            FROM public.ml_backend_pool_members AS member
            WHERE member.pool_id = v_pool_id;
            v_initial_members := (
                SELECT COALESCE(pg_catalog.jsonb_agg(pg_catalog.jsonb_build_object(
                    'id', element.value -> 'member_id',
                    'pool_id', element.value -> 'pool_id',
                    'registry_id', element.value -> 'registry_id',
                    'traffic_state', element.value -> 'traffic_state',
                    'weight', element.value -> 'weight'
                ) ORDER BY element.value ->> 'registry_id'), '[]'::jsonb)
                FROM pg_catalog.jsonb_array_elements(v_snapshot -> 'members') AS element(value)
            );
            IF v_current_members IS DISTINCT FROM v_initial_members THEN
                RETURN yoao_inference_routing_v1._routing_rejected('generation_mismatch');
            END IF;
        ELSIF v_physical_pool_id IS NOT NULL THEN
            IF v_generation IS DISTINCT FROM (v_snapshot ->> 'physical_generation')::bigint THEN
                RETURN yoao_inference_routing_v1._routing_rejected('generation_mismatch');
            END IF;
            SELECT COALESCE(pg_catalog.jsonb_agg(pg_catalog.jsonb_build_object(
                         'id', member.id,
                         'pool_id', member.pool_id,
                         'registry_id', member.registry_id,
                         'traffic_state', member.traffic_state,
                         'weight', member.weight
                     ) ORDER BY member.registry_id), '[]'::jsonb)
            INTO v_current_members
            FROM public.ml_backend_pool_members AS member
            WHERE member.pool_id = v_physical_pool_id
              AND member.registry_id = v_registry_id;
            v_initial_members := (
                SELECT COALESCE(pg_catalog.jsonb_agg(pg_catalog.jsonb_build_object(
                    'id', element.value -> 'member_id',
                    'pool_id', element.value -> 'pool_id',
                    'registry_id', element.value -> 'registry_id',
                    'traffic_state', element.value -> 'traffic_state',
                    'weight', element.value -> 'weight'
                ) ORDER BY element.value ->> 'registry_id'), '[]'::jsonb)
                FROM pg_catalog.jsonb_array_elements(v_snapshot -> 'members') AS element(value)
                WHERE element.value ->> 'registry_id' = v_registry_id::text
            );
            IF v_current_members IS DISTINCT FROM v_initial_members THEN
                RETURN yoao_inference_routing_v1._routing_rejected('generation_mismatch');
            END IF;
        END IF;

        FOR v_json_element IN
            SELECT element.value
            FROM pg_catalog.jsonb_array_elements(v_snapshot -> 'members') AS element(value)
        LOOP
            v_item := yoao_inference_routing_v1._routing_uuid(v_json_element ->> 'registry_id');
            SELECT state.config_revision, state.eligibility_revision, state.authority_epoch
            INTO v_state
            FROM yoao_inference_routing_v1.registry_state AS state
            WHERE state.registry_id = v_item
              AND state.realm = v_realm;
            IF NOT FOUND
               OR v_state.config_revision IS DISTINCT FROM (v_json_element ->> 'config_revision')::bigint
               OR v_state.eligibility_revision IS DISTINCT FROM (v_json_element ->> 'eligibility_revision')::bigint
               OR v_state.authority_epoch IS DISTINCT FROM (v_json_element ->> 'authority_epoch')::uuid THEN
                RETURN yoao_inference_routing_v1._routing_rejected('generation_mismatch');
            END IF;
        END LOOP;

        v_now := pg_catalog.clock_timestamp();
        v_deadline := v_now + v_ttl * interval '1 millisecond';
        IF v_mode = 'direct' THEN
            v_registry_id := yoao_inference_routing_v1._routing_uuid(v_snapshot ->> 'registry_id');
            IF yoao_inference_routing_v1._routing_has_control(v_registry_id) THEN
                RETURN yoao_inference_routing_v1._routing_rejected('management_busy');
            END IF;
            SELECT state.config_revision, state.eligibility_revision, state.authority_epoch
            INTO v_state
            FROM yoao_inference_routing_v1.registry_state AS state
            WHERE state.registry_id = v_registry_id
              AND state.realm = v_realm;
            IF NOT FOUND THEN
                RETURN yoao_inference_routing_v1._routing_rejected('backend_not_ready');
            END IF;
            INSERT INTO yoao_inference_routing_v1.scopes (
                id, command_sha256, registry_id, pool_id, project_id, mode,
                owner, operation, generation, config_revision, eligibility_revision,
                authority_epoch, realm, state, closed, heartbeat_deadline, personal_default
            ) VALUES (
                v_scope_id, v_sha, v_registry_id, NULL, v_project_id, v_mode,
                v_owner, v_operation, NULL, v_state.config_revision,
                v_state.eligibility_revision, v_state.authority_epoch, v_realm,
                'reserved', false, v_deadline, v_personal_default
            );
        ELSIF v_mode IN ('off', 'observe') THEN
            IF pg_catalog.cardinality(v_candidate_ids) <> 1
               OR v_candidate_ids[1] IS DISTINCT FROM v_legacy_instance THEN
                RETURN yoao_inference_routing_v1._routing_rejected('pool_unavailable');
            END IF;
            v_winner := v_candidate_ids[1];
            IF yoao_inference_routing_v1._routing_has_control(v_winner) THEN
                RETURN yoao_inference_routing_v1._routing_rejected('management_busy');
            END IF;
            IF NOT EXISTS (
                SELECT 1 FROM public.ml_backend_pool_members AS member
                WHERE member.pool_id = v_pool_id
                  AND member.registry_id = v_winner
            ) THEN
                RETURN yoao_inference_routing_v1._routing_rejected('pool_unavailable');
            END IF;
            SELECT state.config_revision, state.eligibility_revision, state.authority_epoch
            INTO v_state
            FROM yoao_inference_routing_v1.registry_state AS state
            WHERE state.registry_id = v_winner
              AND state.realm = v_realm;
            IF NOT FOUND THEN
                RETURN yoao_inference_routing_v1._routing_rejected('backend_not_ready');
            END IF;
            INSERT INTO yoao_inference_routing_v1.scopes (
                id, command_sha256, registry_id, pool_id, project_id, mode,
                owner, operation, generation, config_revision, eligibility_revision,
                authority_epoch, realm, state, closed, heartbeat_deadline, personal_default
            ) VALUES (
                v_scope_id, v_sha, v_winner, v_pool_id, v_project_id, v_mode,
                v_owner, v_operation, v_generation, v_state.config_revision,
                v_state.eligibility_revision, v_state.authority_epoch, v_realm,
                'reserved', false, v_deadline, v_personal_default
            );
        ELSE
            v_eligible_ids := ARRAY[]::uuid[];
            v_eligible_weights := ARRAY[]::integer[];
            v_control_count := 0;
            FOREACH v_item IN ARRAY v_candidate_ids LOOP
                IF yoao_inference_routing_v1._routing_has_control(v_item) THEN
                    v_control_count := v_control_count + 1;
                    CONTINUE;
                END IF;
                SELECT member.weight
                INTO v_weight
                FROM public.ml_backend_pool_members AS member
                WHERE member.pool_id = v_pool_id
                  AND member.registry_id = v_item
                  AND member.traffic_state = 'active';
                IF NOT FOUND THEN
                    CONTINUE;
                END IF;
                v_max_concurrency := yoao_inference_routing_v1._routing_max_concurrency(v_item);
                SELECT pg_catalog.count(*)
                INTO v_current_count
                FROM yoao_inference_routing_v1.scopes AS scope
                WHERE scope.registry_id = v_item
                  AND (scope.state IN ('active', 'uncertain')
                       OR (scope.state = 'reserved' AND scope.heartbeat_deadline > v_now));
                IF v_current_count < v_max_concurrency THEN
                    v_eligible_ids := pg_catalog.array_append(v_eligible_ids, v_item);
                    v_eligible_weights := pg_catalog.array_append(v_eligible_weights, v_weight);
                END IF;
            END LOOP;
            IF pg_catalog.cardinality(v_eligible_ids) = 0 THEN
                IF v_control_count > 0 THEN
                    RETURN yoao_inference_routing_v1._routing_rejected('management_busy');
                END IF;
                IF EXISTS (
                    SELECT 1 FROM public.ml_backend_pool_members AS member
                    WHERE member.pool_id = v_pool_id
                      AND member.registry_id = ANY(v_candidate_ids)
                      AND member.traffic_state = 'active'
                ) THEN
                    RETURN yoao_inference_routing_v1._routing_rejected('pool_saturated');
                END IF;
                RETURN yoao_inference_routing_v1._routing_rejected('pool_unavailable');
            END IF;
            v_total_weight := 0;
            v_winner := NULL;
            v_winner_weight := NULL;
            FOR v_index IN 1..pg_catalog.cardinality(v_eligible_ids) LOOP
                INSERT INTO yoao_inference_routing_v1.weights (
                    pool_id, registry_id, current_weight
                ) VALUES (v_pool_id, v_eligible_ids[v_index], 0)
                ON CONFLICT (pool_id, registry_id) DO NOTHING;
                UPDATE yoao_inference_routing_v1.weights AS weight
                SET current_weight = weight.current_weight + v_eligible_weights[v_index]
                WHERE weight.pool_id = v_pool_id
                  AND weight.registry_id = v_eligible_ids[v_index]
                RETURNING weight.current_weight INTO v_current_weight;
                v_total_weight := v_total_weight + v_eligible_weights[v_index];
                IF v_winner IS NULL OR v_current_weight > v_winner_weight
                   OR (v_current_weight = v_winner_weight
                       AND v_eligible_ids[v_index] < v_winner) THEN
                    v_winner := v_eligible_ids[v_index];
                    v_winner_weight := v_current_weight;
                END IF;
            END LOOP;
            UPDATE yoao_inference_routing_v1.weights AS weight
            SET current_weight = weight.current_weight - v_total_weight
            WHERE weight.pool_id = v_pool_id
              AND weight.registry_id = v_winner;
            SELECT state.config_revision, state.eligibility_revision, state.authority_epoch
            INTO v_state
            FROM yoao_inference_routing_v1.registry_state AS state
            WHERE state.registry_id = v_winner
              AND state.realm = v_realm;
            IF NOT FOUND THEN
                RETURN yoao_inference_routing_v1._routing_rejected('backend_not_ready');
            END IF;
            INSERT INTO yoao_inference_routing_v1.scopes (
                id, command_sha256, registry_id, pool_id, project_id, mode,
                owner, operation, generation, config_revision, eligibility_revision,
                authority_epoch, realm, state, closed, heartbeat_deadline, personal_default
            ) VALUES (
                v_scope_id, v_sha, v_winner, v_pool_id, v_project_id, v_mode,
                v_owner, v_operation, v_generation, v_state.config_revision,
                v_state.eligibility_revision, v_state.authority_epoch, v_realm,
                'reserved', false, v_deadline, v_personal_default
            );
        END IF;
        RETURN yoao_inference_routing_v1._routing_reply('ok', pg_catalog.jsonb_build_object(
            'scope', yoao_inference_routing_v1._routing_scope_view(v_scope_id, true)
        ));

    WHEN 'scope_status' THEN
        IF NOT yoao_inference_routing_v1._routing_exact_keys(
            v_args, ARRAY['scope_id', 'capability']
        ) THEN
            RAISE EXCEPTION USING ERRCODE = '22023', MESSAGE = 'invalid routing scope status';
        END IF;
        v_scope_id := yoao_inference_routing_v1._routing_uuid(v_args ->> 'scope_id');
        v_capability := v_args ->> 'capability';
        IF pg_catalog.jsonb_typeof(v_args -> 'capability') IS DISTINCT FROM 'string'
           OR v_capability !~ '^[0-9a-f]{64}$' THEN
            RAISE EXCEPTION USING ERRCODE = '22023', MESSAGE = 'invalid routing scope status';
        END IF;
        SELECT scope.id INTO v_scope FROM yoao_inference_routing_v1.scopes AS scope
        WHERE scope.id = v_scope_id;
        IF NOT FOUND OR yoao_inference_routing_v1._routing_scope_capability(v_scope_id)
            IS DISTINCT FROM v_capability THEN
            RETURN yoao_inference_routing_v1._routing_rejected('scope_unavailable');
        END IF;
        SELECT COALESCE(pg_catalog.jsonb_agg(pg_catalog.jsonb_build_object(
                   'id', attempt.id,
                   'state', attempt.state,
                   'status_code', attempt.status_code,
                   'reason', attempt.reason
               ) ORDER BY attempt.created_at, attempt.id), '[]'::jsonb)
        INTO v_result
        FROM yoao_inference_routing_v1.attempts AS attempt
        WHERE attempt.scope_id = v_scope_id;
        RETURN yoao_inference_routing_v1._routing_reply('ok', pg_catalog.jsonb_build_object(
            'scope', yoao_inference_routing_v1._routing_scope_view(v_scope_id, true),
            'attempts', v_result
        ));

    WHEN 'begin_attempt' THEN
        IF NOT yoao_inference_routing_v1._routing_exact_keys(
            v_args, ARRAY['scope_id', 'capability', 'attempt_id', 'method', 'path',
                          'transport_identity']
        ) OR NOT yoao_inference_routing_v1._routing_exact_keys(
            v_args -> 'transport_identity', ARRAY['identity_sha256']
        ) THEN
            RAISE EXCEPTION USING ERRCODE = '22023', MESSAGE = 'invalid routing attempt';
        END IF;
        v_scope_id := yoao_inference_routing_v1._routing_uuid(v_args ->> 'scope_id');
        v_attempt_id := yoao_inference_routing_v1._routing_uuid(v_args ->> 'attempt_id');
        v_capability := v_args ->> 'capability';
        v_method := v_args ->> 'method';
        v_path := v_args ->> 'path';
        v_identity_hash := v_args #>> '{transport_identity,identity_sha256}';
        IF pg_catalog.jsonb_typeof(v_args -> 'capability') IS DISTINCT FROM 'string'
           OR v_capability !~ '^[0-9a-f]{64}$'
           OR pg_catalog.jsonb_typeof(v_args -> 'method') IS DISTINCT FROM 'string'
           OR v_method !~ '^[A-Z]{1,16}$'
           OR pg_catalog.jsonb_typeof(v_args -> 'path') IS DISTINCT FROM 'string'
           OR pg_catalog.char_length(v_path) NOT BETWEEN 1 AND 4096
           OR v_path !~ '^/[^?#[:space:]]*$'
           OR pg_catalog.jsonb_typeof(v_args #> '{transport_identity,identity_sha256}')
                IS DISTINCT FROM 'string'
           OR v_identity_hash !~ '^[0-9a-f]{64}$' THEN
            RAISE EXCEPTION USING ERRCODE = '22023', MESSAGE = 'invalid routing attempt';
        END IF;
        SELECT scope.* INTO v_scope
        FROM yoao_inference_routing_v1.scopes AS scope
        WHERE scope.id = v_scope_id
        FOR UPDATE;
        IF NOT FOUND OR yoao_inference_routing_v1._routing_scope_capability(v_scope_id)
            IS DISTINCT FROM v_capability THEN
            RETURN yoao_inference_routing_v1._routing_rejected('scope_unavailable');
        END IF;
        IF v_scope.closed THEN
            RETURN yoao_inference_routing_v1._routing_rejected('scope_closed');
        END IF;
        IF v_scope.state = 'reserved' AND v_scope.heartbeat_deadline <= pg_catalog.clock_timestamp() THEN
            IF NOT EXISTS (
                SELECT 1 FROM yoao_inference_routing_v1.attempts AS attempt
                WHERE attempt.scope_id = v_scope_id
            ) THEN
                UPDATE yoao_inference_routing_v1.scopes AS scope
                SET state = 'expired', closed = true, updated_at = pg_catalog.now()
                WHERE scope.id = v_scope_id;
            END IF;
            RETURN yoao_inference_routing_v1._routing_rejected('scope_expired');
        END IF;
        IF v_scope.state NOT IN ('reserved', 'active') THEN
            RETURN yoao_inference_routing_v1._routing_rejected(
                CASE WHEN v_scope.state = 'expired' THEN 'scope_expired' ELSE 'scope_unavailable' END
            );
        END IF;
        SELECT attempt.* INTO v_attempt
        FROM yoao_inference_routing_v1.attempts AS attempt
        WHERE attempt.id = v_attempt_id;
        IF FOUND THEN
            IF v_attempt.scope_id IS DISTINCT FROM v_scope_id
               OR v_attempt.method IS DISTINCT FROM v_method
               OR v_attempt.path IS DISTINCT FROM v_path
               OR v_attempt.transport_identity_sha256 IS DISTINCT FROM v_identity_hash THEN
                RAISE EXCEPTION USING ERRCODE = '22023', MESSAGE = 'routing attempt identity conflict';
            END IF;
            IF v_attempt.state <> 'active' THEN
                RETURN yoao_inference_routing_v1._routing_rejected('scope_unavailable');
            END IF;
        ELSE
            BEGIN
                PERFORM registry.id
                FROM public.ml_backend_registry AS registry
                WHERE registry.id = v_scope.registry_id
                FOR SHARE NOWAIT;
                IF NOT FOUND THEN
                    RETURN yoao_inference_routing_v1._routing_rejected('transport_changed');
                END IF;
                IF v_scope.pool_id IS NOT NULL THEN
                    PERFORM yoao_inference_routing_v1._routing_lock_admission_pool(v_scope.pool_id);
                    PERFORM pool.id FROM public.ml_backend_service_pools AS pool
                    WHERE pool.id = v_scope.pool_id;
                    IF NOT FOUND THEN
                        RETURN yoao_inference_routing_v1._routing_rejected('generation_mismatch');
                    END IF;
                    PERFORM member.id
                    FROM public.ml_backend_pool_members AS member
                    WHERE member.pool_id = v_scope.pool_id
                      AND member.registry_id = v_scope.registry_id
                    FOR SHARE NOWAIT;
                    IF NOT FOUND THEN
                        RETURN yoao_inference_routing_v1._routing_rejected('generation_mismatch');
                    END IF;
                END IF;
            EXCEPTION WHEN lock_not_available THEN
                RETURN yoao_inference_routing_v1._routing_rejected('management_busy');
            END;
            v_transport := yoao_inference_routing_v1._routing_transport_identity(v_scope.registry_id);
            IF v_transport IS NULL
               OR pg_catalog.encode(public.digest(
                    pg_catalog.convert_to(v_transport::text, 'UTF8'), 'sha256'
                  ), 'hex') IS DISTINCT FROM v_identity_hash THEN
                RETURN yoao_inference_routing_v1._routing_rejected('transport_changed');
            END IF;
            SELECT state.* INTO v_state
            FROM yoao_inference_routing_v1.registry_state AS state
            WHERE state.registry_id = v_scope.registry_id;
            IF NOT FOUND OR v_state.realm IS DISTINCT FROM v_scope.realm
               OR v_state.realm IS DISTINCT FROM yoao_inference_routing_v1._routing_realm()
               OR v_state.config_revision IS DISTINCT FROM v_scope.config_revision
               OR v_state.authority_epoch IS DISTINCT FROM v_scope.authority_epoch THEN
                RETURN yoao_inference_routing_v1._routing_rejected('transport_changed');
            END IF;
            IF v_scope.state = 'reserved' THEN
                IF v_state.eligibility_revision IS DISTINCT FROM v_scope.eligibility_revision THEN
                    RETURN yoao_inference_routing_v1._routing_rejected('generation_mismatch');
                END IF;
                IF v_scope.mode = 'enforce' AND v_state.continuity <> 'ready'
                   AND NOT EXISTS (
                       SELECT 1 FROM public.ml_backend_registry AS ext_reg
                       WHERE ext_reg.id = v_scope.registry_id
                         AND ext_reg.source = 'manual'
                         AND ext_reg.auth_method IN ('none', 'token')
                         AND ext_reg.gpu_resource_id IS NULL
                         AND (NOT (COALESCE(ext_reg.extra_params, '{}'::jsonb) ?| ARRAY['plugin', 'plugin_lifecycle']) OR ((
                     ext_reg.extra_params #>> '{plugin,execution_mode}' = 'direct'
                 AND ext_reg.extra_params #>> '{plugin,installation_id}' = ext_reg.id::text
                 AND ext_reg.extra_params #>> '{plugin,manifest,execution_mode}' = 'direct'
                 AND ext_reg.extra_params #>> '{plugin,manifest,protocol_version}' = 'yoao-inference/v2'
                 AND ext_reg.extra_params #>> '{plugin,manifest,plugin_id}' <> ''
                 AND ext_reg.extra_params #>> '{plugin,manifest,version}' <> ''
                 AND ext_reg.extra_params #>> '{plugin,resource,gpu_resource_id}' IS NULL
                 AND ext_reg.extra_params #>> '{plugin,resource,physical_gpu_uuid}' IS NULL
                 AND ext_reg.extra_params #> '{plugin_lifecycle,launch}' IS NULL
                 AND ext_reg.extra_params #>> '{plugin_lifecycle,activation,endpoint}' = ext_reg.url
                 AND ext_reg.extra_params #>> '{plugin_lifecycle,activation,boot_id}' <> ''
                 AND ext_reg.extra_params #> '{plugin_lifecycle,activation,control_epoch}' = 'null'::jsonb
                ) AND ext_reg.extra_params #>> '{plugin,status}' = 'active'))
                   ) THEN
                    RETURN yoao_inference_routing_v1._routing_rejected('continuity_unverified');
                END IF;
                IF v_scope.pool_id IS NOT NULL THEN
                    SELECT pool.routing_generation, pool.enabled
                    INTO v_generation, v_pool_enabled
                    FROM public.ml_backend_service_pools AS pool
                    WHERE pool.id = v_scope.pool_id;
                    IF v_generation IS DISTINCT FROM v_scope.generation THEN
                        RETURN yoao_inference_routing_v1._routing_rejected('generation_mismatch');
                    END IF;
                    IF v_pool_enabled IS DISTINCT FROM TRUE THEN
                        RETURN yoao_inference_routing_v1._routing_rejected('pool_not_enabled');
                    END IF;
                    SELECT member.traffic_state INTO v_reason
                    FROM public.ml_backend_pool_members AS member
                    WHERE member.pool_id = v_scope.pool_id
                      AND member.registry_id = v_scope.registry_id;
                    IF v_reason IS DISTINCT FROM 'active' THEN
                        RETURN yoao_inference_routing_v1._routing_rejected('pool_unavailable');
                    END IF;
                    IF v_scope.project_id IS NOT NULL THEN
                        IF NOT yoao_inference_routing_v1._routing_project_pool_admitted(
                            v_scope.project_id, v_scope.pool_id, v_scope.personal_default
                        ) THEN
                            RETURN yoao_inference_routing_v1._routing_rejected('pool_not_enabled');
                        END IF;
                    END IF;
                END IF;
                IF yoao_inference_routing_v1._routing_has_control(v_scope.registry_id) THEN
                    RETURN yoao_inference_routing_v1._routing_rejected('management_busy');
                END IF;
            END IF;
            INSERT INTO yoao_inference_routing_v1.attempts (
                id, scope_id, method, path, transport_identity_sha256,
                state, status_code, reason
            ) VALUES (
                v_attempt_id, v_scope_id, v_method, v_path, v_identity_hash,
                'active', NULL, NULL
            );
            IF v_scope.state = 'reserved' THEN
                UPDATE yoao_inference_routing_v1.scopes AS scope
                SET state = 'active', updated_at = pg_catalog.now()
                WHERE scope.id = v_scope_id;
            END IF;
        END IF;
        SELECT state.* INTO v_state
        FROM yoao_inference_routing_v1.registry_state AS state
        WHERE state.registry_id = v_scope.registry_id;
        v_header_token := NULL;
        IF FOUND AND v_state.continuity = 'ready' THEN
            v_header_token := yoao_inference_routing_v1._routing_sign_admission(
                v_scope.registry_id, v_scope_id, v_attempt_id, v_scope.operation,
                v_method, v_path
            );
        END IF;
        RETURN yoao_inference_routing_v1._routing_reply('ok', pg_catalog.jsonb_build_object(
            'attempt_id', v_attempt_id,
            'scope', yoao_inference_routing_v1._routing_scope_view(v_scope_id, true),
            'headers', CASE WHEN v_header_token IS NULL THEN '{}'::jsonb
                            ELSE pg_catalog.jsonb_build_object('X-YOAO-Route-Admission', v_header_token) END
        ));

    WHEN 'settle_attempt' THEN
        IF NOT yoao_inference_routing_v1._routing_exact_keys(
            v_args, ARRAY['scope_id', 'capability', 'attempt_id', 'kind',
                          'status_code', 'reason']
        ) THEN
            RAISE EXCEPTION USING ERRCODE = '22023', MESSAGE = 'invalid routing attempt settlement';
        END IF;
        v_scope_id := yoao_inference_routing_v1._routing_uuid(v_args ->> 'scope_id');
        v_attempt_id := yoao_inference_routing_v1._routing_uuid(v_args ->> 'attempt_id');
        v_capability := v_args ->> 'capability';
        v_finish_kind := v_args ->> 'kind';
        IF pg_catalog.jsonb_typeof(v_args -> 'capability') IS DISTINCT FROM 'string'
           OR v_capability !~ '^[0-9a-f]{64}$'
           OR pg_catalog.jsonb_typeof(v_args -> 'kind') IS DISTINCT FROM 'string'
           OR v_finish_kind NOT IN ('response', 'uncertain') THEN
            RAISE EXCEPTION USING ERRCODE = '22023', MESSAGE = 'invalid routing attempt settlement';
        END IF;
        IF v_args -> 'status_code' <> 'null'::jsonb THEN
            v_status_code := yoao_inference_routing_v1._routing_integer(
                v_args -> 'status_code', 100, 599
            )::integer;
        ELSE
            v_status_code := NULL;
        END IF;
        IF v_args -> 'reason' <> 'null'::jsonb THEN
            IF pg_catalog.jsonb_typeof(v_args -> 'reason') IS DISTINCT FROM 'string'
               OR (v_args ->> 'reason') !~ '^[a-z0-9_]{1,96}$' THEN
                RAISE EXCEPTION USING ERRCODE = '22023', MESSAGE = 'invalid routing attempt settlement';
            END IF;
            v_reason := v_args ->> 'reason';
        ELSE
            v_reason := NULL;
        END IF;
        IF (v_finish_kind = 'response' AND (v_status_code IS NULL OR v_reason IS NOT NULL))
           OR (v_finish_kind = 'uncertain' AND v_status_code IS NOT NULL) THEN
            RAISE EXCEPTION USING ERRCODE = '22023', MESSAGE = 'invalid routing attempt settlement';
        END IF;
        SELECT scope.* INTO v_scope
        FROM yoao_inference_routing_v1.scopes AS scope
        WHERE scope.id = v_scope_id
        FOR UPDATE;
        IF NOT FOUND OR yoao_inference_routing_v1._routing_scope_capability(v_scope_id)
            IS DISTINCT FROM v_capability THEN
            RETURN yoao_inference_routing_v1._routing_rejected('scope_unavailable');
        END IF;
        SELECT attempt.* INTO v_attempt
        FROM yoao_inference_routing_v1.attempts AS attempt
        WHERE attempt.id = v_attempt_id
          AND attempt.scope_id = v_scope_id
        FOR UPDATE;
        IF NOT FOUND THEN
            RETURN yoao_inference_routing_v1._routing_rejected('scope_unavailable');
        END IF;
        IF v_attempt.state = 'reconciled' THEN
            RETURN yoao_inference_routing_v1._routing_rejected('scope_unavailable');
        ELSIF v_attempt.state = 'response' THEN
            IF v_finish_kind <> 'response'
               OR v_attempt.status_code IS DISTINCT FROM v_status_code
               OR v_attempt.reason IS DISTINCT FROM v_reason THEN
                RAISE EXCEPTION USING ERRCODE = '22023', MESSAGE = 'routing attempt result conflict';
            END IF;
        ELSIF v_attempt.state = 'uncertain' AND v_finish_kind = 'uncertain' THEN
            IF v_attempt.reason IS DISTINCT FROM v_reason THEN
                RAISE EXCEPTION USING ERRCODE = '22023', MESSAGE = 'routing attempt result conflict';
            END IF;
        ELSE
            UPDATE yoao_inference_routing_v1.attempts AS attempt
            SET state = v_finish_kind,
                status_code = CASE WHEN v_finish_kind = 'response' THEN v_status_code ELSE NULL END,
                reason = CASE WHEN v_finish_kind = 'uncertain' THEN v_reason ELSE NULL END,
                updated_at = pg_catalog.now()
            WHERE attempt.id = v_attempt_id;
        END IF;
        IF EXISTS (
            SELECT 1 FROM yoao_inference_routing_v1.attempts AS attempt
            WHERE attempt.scope_id = v_scope_id AND attempt.state IN ('active', 'uncertain')
        ) THEN
            UPDATE yoao_inference_routing_v1.scopes AS scope
            SET state = CASE WHEN v_scope.closed THEN 'uncertain' ELSE 'uncertain' END,
                updated_at = pg_catalog.now()
            WHERE scope.id = v_scope_id
              AND scope.state NOT IN ('cancelled', 'expired', 'reconciled');
        ELSIF v_scope.closed THEN
            UPDATE yoao_inference_routing_v1.scopes AS scope
            SET state = CASE WHEN scope.state = 'cancelled' THEN 'cancelled' ELSE 'finished' END,
                updated_at = pg_catalog.now()
            WHERE scope.id = v_scope_id
              AND scope.state NOT IN ('expired', 'reconciled');
        ELSIF v_scope.state = 'uncertain' THEN
            UPDATE yoao_inference_routing_v1.scopes AS scope
            SET state = 'active', updated_at = pg_catalog.now()
            WHERE scope.id = v_scope_id AND NOT scope.closed;
        END IF;
        RETURN yoao_inference_routing_v1._routing_reply('ok', pg_catalog.jsonb_build_object(
            'attempt', pg_catalog.jsonb_build_object(
                'id', v_attempt_id,
                'state', v_finish_kind,
                'status_code', v_status_code,
                'reason', v_reason
            )
        ));

    WHEN 'heartbeat_scope' THEN
        IF NOT yoao_inference_routing_v1._routing_exact_keys(
            v_args, ARRAY['scope_id', 'capability', 'ttl_ms']
        ) THEN
            RAISE EXCEPTION USING ERRCODE = '22023', MESSAGE = 'invalid routing heartbeat';
        END IF;
        v_scope_id := yoao_inference_routing_v1._routing_uuid(v_args ->> 'scope_id');
        v_capability := v_args ->> 'capability';
        v_ttl := yoao_inference_routing_v1._routing_integer(v_args -> 'ttl_ms', 1, 2147483647);
        IF pg_catalog.jsonb_typeof(v_args -> 'capability') IS DISTINCT FROM 'string'
           OR v_capability !~ '^[0-9a-f]{64}$' THEN
            RAISE EXCEPTION USING ERRCODE = '22023', MESSAGE = 'invalid routing heartbeat';
        END IF;
        SELECT scope.* INTO v_scope
        FROM yoao_inference_routing_v1.scopes AS scope
        WHERE scope.id = v_scope_id
        FOR UPDATE;
        IF NOT FOUND OR yoao_inference_routing_v1._routing_scope_capability(v_scope_id)
            IS DISTINCT FROM v_capability THEN
            RETURN yoao_inference_routing_v1._routing_rejected('scope_unavailable');
        END IF;
        IF v_scope.closed OR v_scope.state IN ('finished', 'cancelled', 'expired', 'reconciled') THEN
            RETURN yoao_inference_routing_v1._routing_rejected('scope_closed');
        END IF;
        IF v_scope.state = 'reserved' AND v_scope.heartbeat_deadline <= pg_catalog.clock_timestamp()
           AND NOT EXISTS (
               SELECT 1 FROM yoao_inference_routing_v1.attempts AS attempt
               WHERE attempt.scope_id = v_scope_id
           ) THEN
            UPDATE yoao_inference_routing_v1.scopes AS scope
            SET state = 'expired', closed = true, updated_at = pg_catalog.now()
            WHERE scope.id = v_scope_id;
            RETURN yoao_inference_routing_v1._routing_rejected('scope_expired');
        END IF;
        UPDATE yoao_inference_routing_v1.scopes AS scope
        SET heartbeat_deadline = pg_catalog.clock_timestamp() + v_ttl * interval '1 millisecond',
            updated_at = pg_catalog.now()
        WHERE scope.id = v_scope_id;
        RETURN yoao_inference_routing_v1._routing_reply('ok', pg_catalog.jsonb_build_object(
            'scope', yoao_inference_routing_v1._routing_scope_view(v_scope_id, true)
        ));

    WHEN 'close_scope' THEN
        IF NOT yoao_inference_routing_v1._routing_exact_keys(
            v_args, ARRAY['scope_id', 'capability', 'outcome']
        ) THEN
            RAISE EXCEPTION USING ERRCODE = '22023', MESSAGE = 'invalid routing scope close';
        END IF;
        v_scope_id := yoao_inference_routing_v1._routing_uuid(v_args ->> 'scope_id');
        v_capability := v_args ->> 'capability';
        v_finish_kind := v_args ->> 'outcome';
        IF pg_catalog.jsonb_typeof(v_args -> 'capability') IS DISTINCT FROM 'string'
           OR v_capability !~ '^[0-9a-f]{64}$'
           OR pg_catalog.jsonb_typeof(v_args -> 'outcome') IS DISTINCT FROM 'string'
           OR v_finish_kind NOT IN ('success', 'error', 'cancel') THEN
            RAISE EXCEPTION USING ERRCODE = '22023', MESSAGE = 'invalid routing scope close';
        END IF;
        SELECT scope.* INTO v_scope
        FROM yoao_inference_routing_v1.scopes AS scope
        WHERE scope.id = v_scope_id
        FOR UPDATE;
        IF NOT FOUND OR yoao_inference_routing_v1._routing_scope_capability(v_scope_id)
            IS DISTINCT FROM v_capability THEN
            RETURN yoao_inference_routing_v1._routing_rejected('scope_unavailable');
        END IF;
        IF v_scope.state IN ('finished', 'cancelled', 'expired', 'reconciled') THEN
            RETURN yoao_inference_routing_v1._routing_reply('ok', pg_catalog.jsonb_build_object(
                'scope', yoao_inference_routing_v1._routing_scope_view(v_scope_id, true)
            ));
        END IF;
        UPDATE yoao_inference_routing_v1.attempts AS attempt
        SET state = 'uncertain', status_code = NULL,
            reason = COALESCE(attempt.reason, 'scope_closed'),
            updated_at = pg_catalog.now()
        WHERE attempt.scope_id = v_scope_id
          AND attempt.state = 'active';
        IF EXISTS (
            SELECT 1 FROM yoao_inference_routing_v1.attempts AS attempt
            WHERE attempt.scope_id = v_scope_id AND attempt.state IN ('active', 'uncertain')
        ) THEN
            v_finish_kind := 'uncertain';
        ELSIF v_finish_kind = 'cancel' THEN
            v_finish_kind := 'cancelled';
        ELSE
            v_finish_kind := 'finished';
        END IF;
        UPDATE yoao_inference_routing_v1.scopes AS scope
        SET state = v_finish_kind, closed = true, updated_at = pg_catalog.now()
        WHERE scope.id = v_scope_id;
        RETURN yoao_inference_routing_v1._routing_reply('ok', pg_catalog.jsonb_build_object(
            'scope', yoao_inference_routing_v1._routing_scope_view(v_scope_id, true)
        ));

    WHEN 'quiescence' THEN
        IF NOT yoao_inference_routing_v1._routing_exact_keys(v_args, ARRAY['registry_id']) THEN
            RAISE EXCEPTION USING ERRCODE = '22023', MESSAGE = 'invalid routing quiescence request';
        END IF;
        v_registry_id := yoao_inference_routing_v1._routing_uuid(v_args ->> 'registry_id');
        BEGIN
            PERFORM registry.id
            FROM public.ml_backend_registry AS registry
            WHERE registry.id = v_registry_id
            FOR UPDATE NOWAIT;
            IF NOT FOUND THEN
                RETURN yoao_inference_routing_v1._routing_rejected('pool_unavailable');
            END IF;
            SELECT member.id, member.pool_id, member.traffic_state
            INTO v_member
            FROM public.ml_backend_pool_members AS member
            WHERE member.registry_id = v_registry_id;
            IF FOUND THEN
                v_member_id := v_member.id;
                v_pool_id := v_member.pool_id;
                PERFORM pool.id
                FROM public.ml_backend_service_pools AS pool
                WHERE pool.id = v_pool_id
                FOR UPDATE NOWAIT;
                IF NOT FOUND THEN
                    RETURN yoao_inference_routing_v1._routing_rejected('pool_unavailable');
                END IF;
                SELECT member.id, member.pool_id, member.registry_id,
                       member.traffic_state, pool.routing_generation
                INTO v_member
                FROM public.ml_backend_pool_members AS member
                JOIN public.ml_backend_service_pools AS pool ON pool.id = member.pool_id
                WHERE member.registry_id = v_registry_id
                FOR SHARE OF member;
                IF NOT FOUND OR v_member.pool_id IS DISTINCT FROM v_pool_id THEN
                    RETURN yoao_inference_routing_v1._routing_rejected('generation_mismatch');
                END IF;
                v_member_id := v_member.id;
                v_generation := v_member.routing_generation;
                v_reason := v_member.traffic_state;
            ELSE
                v_pool_id := NULL;
                v_member_id := NULL;
                v_generation := NULL;
                v_reason := NULL;
            END IF;
        EXCEPTION WHEN lock_not_available THEN
            RETURN yoao_inference_routing_v1._routing_rejected('management_busy');
        END;
        SELECT state.continuity, state.realm
        INTO v_state
        FROM yoao_inference_routing_v1.registry_state AS state
        WHERE state.registry_id = v_registry_id;
        IF NOT FOUND OR v_state.realm IS DISTINCT FROM yoao_inference_routing_v1._routing_realm() THEN
            RETURN yoao_inference_routing_v1._routing_rejected('backend_not_ready');
        END IF;
        v_now := pg_catalog.clock_timestamp();
        PERFORM yoao_inference_routing_v1._routing_has_unresolved(v_registry_id);
        SELECT pg_catalog.count(*) FILTER (
                   WHERE scope.state = 'active'
                      OR (scope.state = 'reserved' AND scope.heartbeat_deadline > v_now)
               ),
               pg_catalog.count(*) FILTER (WHERE scope.state = 'uncertain')
        INTO v_active_count, v_uncertain_count
        FROM yoao_inference_routing_v1.scopes AS scope
        WHERE scope.registry_id = v_registry_id;
        SELECT control.id INTO v_control_id
        FROM yoao_inference_routing_v1.controls AS control
        WHERE control.registry_id = v_registry_id
          AND control.phase IN ('prepared', 'draining', 'uncertain');
        v_topology := pg_catalog.jsonb_build_object(
            'registry_id', v_registry_id,
            'member_id', v_member_id,
            'pool_id', v_pool_id,
            'routing_generation', v_generation,
            'traffic_state', v_reason
        );
        IF v_control_id IS NOT NULL THEN
            RETURN yoao_inference_routing_v1._routing_reply(
                'rejected', pg_catalog.jsonb_build_object(
                    'reason', 'management_busy', 'control_id', v_control_id
                )
            );
        END IF;
        IF v_pool_id IS NOT NULL AND v_reason IS DISTINCT FROM 'draining' THEN
            RETURN yoao_inference_routing_v1._routing_rejected('member_not_draining');
        END IF;
        IF v_active_count > 0 OR v_uncertain_count > 0
           OR yoao_inference_routing_v1._routing_has_unresolved(v_registry_id) THEN
            RETURN yoao_inference_routing_v1._routing_rejected('member_not_quiescent');
        END IF;
        IF v_state.continuity IS DISTINCT FROM 'ready'
           AND NOT EXISTS (
               SELECT 1 FROM public.ml_backend_registry AS ext_reg
               WHERE ext_reg.id = v_registry_id
                 AND ext_reg.source = 'manual'
                 AND ext_reg.auth_method IN ('none', 'token')
                 AND ext_reg.gpu_resource_id IS NULL
                 AND (NOT (COALESCE(ext_reg.extra_params, '{}'::jsonb) ?| ARRAY['plugin', 'plugin_lifecycle']) OR ((
                     ext_reg.extra_params #>> '{plugin,execution_mode}' = 'direct'
                 AND ext_reg.extra_params #>> '{plugin,installation_id}' = ext_reg.id::text
                 AND ext_reg.extra_params #>> '{plugin,manifest,execution_mode}' = 'direct'
                 AND ext_reg.extra_params #>> '{plugin,manifest,protocol_version}' = 'yoao-inference/v2'
                 AND ext_reg.extra_params #>> '{plugin,manifest,plugin_id}' <> ''
                 AND ext_reg.extra_params #>> '{plugin,manifest,version}' <> ''
                 AND ext_reg.extra_params #>> '{plugin,resource,gpu_resource_id}' IS NULL
                 AND ext_reg.extra_params #>> '{plugin,resource,physical_gpu_uuid}' IS NULL
                 AND ext_reg.extra_params #> '{plugin_lifecycle,launch}' IS NULL
                 AND ext_reg.extra_params #>> '{plugin_lifecycle,activation,endpoint}' = ext_reg.url
                 AND ext_reg.extra_params #>> '{plugin_lifecycle,activation,boot_id}' <> ''
                 AND ext_reg.extra_params #> '{plugin_lifecycle,activation,control_epoch}' = 'null'::jsonb
                ) AND ext_reg.extra_params #>> '{plugin,status}' IN ('active','disabled')))
           ) THEN
            RETURN yoao_inference_routing_v1._routing_rejected('continuity_unverified');
        END IF;
        RETURN yoao_inference_routing_v1._routing_reply('ok', pg_catalog.jsonb_build_object(
            'topology', v_topology,
            'active_scopes', v_active_count,
            'uncertain_scopes', v_uncertain_count,
            'continuity', v_state.continuity,
            'control_id', NULL
        ));

    WHEN 'prepare_control' THEN
        IF NOT yoao_inference_routing_v1._routing_exact_keys(
            v_args, ARRAY['control_id', 'registry_id', 'kind', 'expected_topology']
        ) THEN
            RAISE EXCEPTION USING ERRCODE = '22023', MESSAGE = 'invalid routing control request';
        END IF;
        v_control_id := yoao_inference_routing_v1._routing_uuid(v_args ->> 'control_id');
        v_registry_id := yoao_inference_routing_v1._routing_uuid(v_args ->> 'registry_id');
        v_operation := v_args ->> 'kind';
        IF pg_catalog.jsonb_typeof(v_args -> 'kind') IS DISTINCT FROM 'string'
           OR v_operation NOT IN ('unload', 'reload') THEN
            RAISE EXCEPTION USING ERRCODE = '22023', MESSAGE = 'invalid routing control request';
        END IF;
        v_expected_topology := v_args -> 'expected_topology';
        IF v_expected_topology <> 'null'::jsonb AND NOT yoao_inference_routing_v1._routing_exact_keys(
            v_expected_topology, ARRAY['registry_id', 'member_id', 'pool_id',
                                       'routing_generation', 'traffic_state']
        ) THEN
            RAISE EXCEPTION USING ERRCODE = '22023', MESSAGE = 'invalid routing control topology';
        END IF;
        SELECT control.* INTO v_control
        FROM yoao_inference_routing_v1.controls AS control
        WHERE control.id = v_control_id
        FOR UPDATE;
        IF FOUND THEN
            IF v_control.registry_id IS DISTINCT FROM v_registry_id
               OR v_control.kind IS DISTINCT FROM v_operation
               OR v_control.expected_topology IS DISTINCT FROM NULLIF(v_expected_topology, 'null'::jsonb) THEN
                RAISE EXCEPTION USING ERRCODE = '22023', MESSAGE = 'routing control identity conflict';
            END IF;
            v_control_view := yoao_inference_routing_v1._routing_control_view(v_control_id, true);
            RETURN yoao_inference_routing_v1._routing_reply('ok', pg_catalog.jsonb_build_object(
                'control_id', v_control_view -> 'id',
                'registry_id', v_control_view -> 'registry_id',
                'kind', v_control_view -> 'kind',
                'phase', v_control_view -> 'phase',
                'capability', v_control_view -> 'capability'
            ));
        END IF;
        BEGIN
            PERFORM registry.id
            FROM public.ml_backend_registry AS registry
            WHERE registry.id = v_registry_id
            FOR UPDATE NOWAIT;
            IF NOT FOUND THEN
                RETURN yoao_inference_routing_v1._routing_rejected('pool_unavailable');
            END IF;
            SELECT member.id, member.pool_id, member.traffic_state
            INTO v_member
            FROM public.ml_backend_pool_members AS member
            WHERE member.registry_id = v_registry_id;
            IF FOUND THEN
                v_member_id := v_member.id;
                v_pool_id := v_member.pool_id;
                PERFORM pool.id
                FROM public.ml_backend_service_pools AS pool
                WHERE pool.id = v_pool_id
                FOR UPDATE NOWAIT;
                IF NOT FOUND THEN
                    RETURN yoao_inference_routing_v1._routing_rejected('pool_unavailable');
                END IF;
                SELECT member.id, member.pool_id, member.registry_id,
                       member.traffic_state, pool.routing_generation
                INTO v_member
                FROM public.ml_backend_pool_members AS member
                JOIN public.ml_backend_service_pools AS pool ON pool.id = member.pool_id
                WHERE member.registry_id = v_registry_id
                FOR SHARE OF member;
                IF NOT FOUND OR v_member.pool_id IS DISTINCT FROM v_pool_id THEN
                    RETURN yoao_inference_routing_v1._routing_rejected('generation_mismatch');
                END IF;
                v_member_id := v_member.id;
                v_generation := v_member.routing_generation;
                v_reason := v_member.traffic_state;
            ELSE
                v_pool_id := NULL;
                v_member_id := NULL;
                v_generation := NULL;
                v_reason := NULL;
            END IF;
        EXCEPTION WHEN lock_not_available THEN
            RETURN yoao_inference_routing_v1._routing_rejected('management_busy');
        END;
        v_topology := pg_catalog.jsonb_build_object(
            'registry_id', v_registry_id,
            'member_id', v_member_id,
            'pool_id', v_pool_id,
            'routing_generation', v_generation,
            'traffic_state', v_reason
        );
        IF v_expected_topology <> 'null'::jsonb
           AND v_expected_topology IS DISTINCT FROM v_topology THEN
            RETURN yoao_inference_routing_v1._routing_rejected('generation_mismatch');
        END IF;
        IF v_pool_id IS NOT NULL AND (
            (v_operation = 'unload' AND v_reason IS DISTINCT FROM 'draining')
            OR (v_operation = 'reload' AND v_reason NOT IN ('disabled', 'draining'))
        ) THEN
            RETURN yoao_inference_routing_v1._routing_rejected('member_not_draining');
        END IF;
        PERFORM yoao_inference_routing_v1._routing_has_unresolved(v_registry_id);
        IF EXISTS (
            SELECT 1 FROM yoao_inference_routing_v1.scopes AS scope
            WHERE scope.registry_id = v_registry_id
              AND (scope.state IN ('active', 'uncertain')
                   OR (scope.state = 'reserved' AND scope.heartbeat_deadline > pg_catalog.clock_timestamp()))
        ) THEN
            RETURN yoao_inference_routing_v1._routing_rejected('member_not_quiescent');
        END IF;
        SELECT state.* INTO v_state
        FROM yoao_inference_routing_v1.registry_state AS state
        WHERE state.registry_id = v_registry_id;
        IF NOT FOUND OR v_state.continuity IS DISTINCT FROM 'ready'
           OR v_state.realm IS DISTINCT FROM yoao_inference_routing_v1._routing_realm() THEN
            RETURN yoao_inference_routing_v1._routing_rejected('continuity_unverified');
        END IF;
        IF yoao_inference_routing_v1._routing_has_control(v_registry_id) THEN
            RETURN yoao_inference_routing_v1._routing_rejected('management_busy');
        END IF;
        INSERT INTO yoao_inference_routing_v1.controls (
            id, registry_id, kind, phase, new_epoch, challenge,
            retired_epoch, backend_incarnation, config_revision, realm, expected_topology
        ) VALUES (
            v_control_id, v_registry_id, v_operation, 'prepared', NULL,
            pg_catalog.encode(public.gen_random_bytes(32), 'hex'), NULL,
            v_state.backend_incarnation, v_state.config_revision, v_state.realm,
            NULLIF(v_expected_topology, 'null'::jsonb)
        );
        v_control_view := yoao_inference_routing_v1._routing_control_view(v_control_id, true);
        RETURN yoao_inference_routing_v1._routing_reply('ok', pg_catalog.jsonb_build_object(
            'control_id', v_control_view -> 'id',
            'registry_id', v_control_view -> 'registry_id',
            'kind', v_control_view -> 'kind',
            'phase', v_control_view -> 'phase',
            'capability', v_control_view -> 'capability'
        ));

    WHEN 'finish_control' THEN
        IF NOT yoao_inference_routing_v1._routing_exact_keys(
            v_args, ARRAY['control_id', 'capability']
        ) THEN
            RAISE EXCEPTION USING ERRCODE = '22023', MESSAGE = 'invalid routing control finish';
        END IF;
        v_control_id := yoao_inference_routing_v1._routing_uuid(v_args ->> 'control_id');
        v_capability := v_args ->> 'capability';
        IF pg_catalog.jsonb_typeof(v_args -> 'capability') IS DISTINCT FROM 'string'
           OR v_capability !~ '^[0-9a-f]{64}$' THEN
            RAISE EXCEPTION USING ERRCODE = '22023', MESSAGE = 'invalid routing control finish';
        END IF;
        SELECT control.* INTO v_control
        FROM yoao_inference_routing_v1.controls AS control
        WHERE control.id = v_control_id
        FOR UPDATE;
        IF NOT FOUND OR yoao_inference_routing_v1._routing_control_capability(v_control_id)
            IS DISTINCT FROM v_capability THEN
            RETURN yoao_inference_routing_v1._routing_rejected('management_busy');
        END IF;
        IF v_control.kind = 'epoch' THEN
            RETURN yoao_inference_routing_v1._routing_rejected('invalid_command');
        END IF;
        IF v_control.phase = 'completed' THEN
            v_control_view := yoao_inference_routing_v1._routing_control_view(v_control_id, false);
            RETURN yoao_inference_routing_v1._routing_reply('ok', pg_catalog.jsonb_build_object(
                'control_id', v_control_view -> 'id',
                'registry_id', v_control_view -> 'registry_id',
                'kind', v_control_view -> 'kind',
                'phase', v_control_view -> 'phase'
            ));
        END IF;
        SELECT pg_catalog.count(*) FILTER (WHERE attempt.state = 'active'),
               pg_catalog.count(*) FILTER (WHERE attempt.state = 'uncertain'),
               pg_catalog.count(*) FILTER (WHERE attempt.state = 'response'),
               COALESCE(pg_catalog.bool_or(
                   attempt.state = 'response'
                   AND (attempt.status_code < 200 OR attempt.status_code >= 300)
               ), false)
        INTO v_active_count, v_uncertain_count, v_response_count, v_failed_response
        FROM yoao_inference_routing_v1.control_attempts AS attempt
        WHERE attempt.control_id = v_control_id;
        IF v_active_count > 0 THEN
            RETURN yoao_inference_routing_v1._routing_rejected('management_busy');
        END IF;
        -- With no attempts, no admission JWT was issued and the hold can cancel.
        UPDATE yoao_inference_routing_v1.controls AS control
        SET phase = CASE
                WHEN v_uncertain_count > 0 OR v_failed_response THEN 'uncertain'
                ELSE 'completed'
            END,
            updated_at = pg_catalog.now()
        WHERE control.id = v_control_id;
        v_control_view := yoao_inference_routing_v1._routing_control_view(v_control_id, false);
        RETURN yoao_inference_routing_v1._routing_reply('ok', pg_catalog.jsonb_build_object(
            'control_id', v_control_view -> 'id',
            'registry_id', v_control_view -> 'registry_id',
            'kind', v_control_view -> 'kind',
            'phase', v_control_view -> 'phase'
        ));

    WHEN 'prepare_epoch' THEN
        IF NOT yoao_inference_routing_v1._routing_exact_keys(
            v_args, ARRAY['control_id', 'registry_id']
        ) THEN
            RAISE EXCEPTION USING ERRCODE = '22023', MESSAGE = 'invalid routing epoch request';
        END IF;
        v_control_id := yoao_inference_routing_v1._routing_uuid(v_args ->> 'control_id');
        v_registry_id := yoao_inference_routing_v1._routing_uuid(v_args ->> 'registry_id');
        BEGIN
            PERFORM registry.id
            FROM public.ml_backend_registry AS registry
            WHERE registry.id = v_registry_id
            FOR UPDATE NOWAIT;
            IF NOT FOUND THEN
                RETURN yoao_inference_routing_v1._routing_rejected('pool_unavailable');
            END IF;
            SELECT member.id, member.pool_id
            INTO v_member
            FROM public.ml_backend_pool_members AS member
            WHERE member.registry_id = v_registry_id;
            IF FOUND THEN
                v_pool_id := v_member.pool_id;
                PERFORM pool.id
                FROM public.ml_backend_service_pools AS pool
                WHERE pool.id = v_pool_id
                FOR UPDATE NOWAIT;
                IF NOT FOUND THEN
                    RETURN yoao_inference_routing_v1._routing_rejected('pool_unavailable');
                END IF;
                SELECT member.id, member.pool_id
                INTO v_member
                FROM public.ml_backend_pool_members AS member
                WHERE member.registry_id = v_registry_id
                  AND member.pool_id = v_pool_id
                FOR SHARE NOWAIT;
                IF NOT FOUND THEN
                    RETURN yoao_inference_routing_v1._routing_rejected('generation_mismatch');
                END IF;
            ELSE
                v_pool_id := NULL;
            END IF;
        EXCEPTION WHEN lock_not_available THEN
            RETURN yoao_inference_routing_v1._routing_rejected('management_busy');
        END;
        SELECT registry.* INTO v_registry
        FROM public.ml_backend_registry AS registry
        WHERE registry.id = v_registry_id;
        IF NOT FOUND THEN
            RETURN yoao_inference_routing_v1._routing_rejected('transport_changed');
        END IF;
        SELECT state.* INTO v_state
        FROM yoao_inference_routing_v1.registry_state AS state
        WHERE state.registry_id = v_registry_id;
        IF NOT FOUND
           OR v_state.realm IS DISTINCT FROM yoao_inference_routing_v1._routing_realm()
           OR yoao_inference_routing_v1._routing_secret() IS NULL THEN
            RETURN yoao_inference_routing_v1._routing_rejected('backend_not_ready');
        END IF;
        IF v_registry.extra_params #>> '{plugin,execution_mode}' = 'direct'
           OR v_registry.auth_method IS DISTINCT FROM 'token'
           OR v_registry.auth_token IS NULL
           OR pg_catalog.char_length(v_registry.auth_token) NOT BETWEEN 1 AND 8192
           OR v_registry.auth_token !~ '^[!-~]+$' THEN
            RETURN yoao_inference_routing_v1._routing_rejected('backend_not_ready');
        END IF;

        SELECT control.* INTO v_control
        FROM yoao_inference_routing_v1.controls AS control
        WHERE control.id = v_control_id
        FOR UPDATE;
        v_found_candidate := FOUND;
        IF v_found_candidate THEN
            IF v_control.registry_id IS DISTINCT FROM v_registry_id THEN
                RAISE EXCEPTION USING ERRCODE = '22023', MESSAGE = 'routing control identity conflict';
            END IF;
            IF v_control.phase = 'completed' THEN
                RETURN yoao_inference_routing_v1._routing_rejected('transport_changed');
            END IF;
            IF v_control.phase NOT IN ('prepared', 'draining', 'uncertain') THEN
                RETURN yoao_inference_routing_v1._routing_rejected('invalid_command');
            END IF;
            IF v_control.kind NOT IN ('epoch', 'unload', 'reload') THEN
                RAISE EXCEPTION USING ERRCODE = '22023', MESSAGE = 'routing control identity conflict';
            END IF;
            IF v_control.realm IS DISTINCT FROM v_state.realm
               OR v_control.config_revision IS DISTINCT FROM v_state.config_revision THEN
                RETURN yoao_inference_routing_v1._routing_rejected('transport_changed');
            END IF;
        ELSIF yoao_inference_routing_v1._routing_has_control(v_registry_id) THEN
            RETURN yoao_inference_routing_v1._routing_rejected('management_busy');
        END IF;

        IF EXISTS (
            SELECT 1
            FROM yoao_inference_routing_v1.scopes AS scope
            WHERE scope.registry_id = v_registry_id
              AND (scope.state = 'active'
                   OR (scope.state = 'reserved'
                       AND scope.heartbeat_deadline > pg_catalog.clock_timestamp())
                   OR (scope.state = 'uncertain' AND NOT scope.closed))
        ) THEN
            RETURN yoao_inference_routing_v1._routing_rejected('member_not_quiescent');
        END IF;

        IF v_found_candidate THEN
            IF v_control.kind IN ('unload', 'reload') THEN
                v_new_epoch := public.gen_random_uuid();
                v_retired_epoch := CASE WHEN v_state.continuity = 'ready'
                                        THEN v_state.authority_epoch ELSE NULL END;
                v_challenge := pg_catalog.encode(public.gen_random_bytes(32), 'hex');
                UPDATE yoao_inference_routing_v1.controls AS control
                SET kind = 'epoch',
                    recovered_kind = v_control.kind,
                    phase = 'prepared',
                    new_epoch = v_new_epoch,
                    retired_epoch = v_retired_epoch,
                    challenge = v_challenge,
                    backend_incarnation = v_state.backend_incarnation,
                    config_revision = v_state.config_revision,
                    realm = v_state.realm,
                    updated_at = pg_catalog.now()
                WHERE control.id = v_control_id;
                SELECT control.* INTO v_control
                FROM yoao_inference_routing_v1.controls AS control
                WHERE control.id = v_control_id;
            END IF;
        ELSE
            v_new_epoch := public.gen_random_uuid();
            v_retired_epoch := CASE WHEN v_state.continuity = 'ready'
                                    THEN v_state.authority_epoch ELSE NULL END;
            v_challenge := pg_catalog.encode(public.gen_random_bytes(32), 'hex');
            INSERT INTO yoao_inference_routing_v1.controls (
                id, registry_id, kind, phase, new_epoch, retired_epoch, challenge,
                backend_incarnation, config_revision, realm, expected_topology
            ) VALUES (
                v_control_id, v_registry_id, 'epoch', 'prepared', v_new_epoch,
                v_retired_epoch, v_challenge, v_state.backend_incarnation,
                v_state.config_revision, v_state.realm, NULL
            );
            SELECT * INTO v_control
            FROM yoao_inference_routing_v1.controls AS control
            WHERE control.id = v_control_id;
        END IF;
        SELECT registry.* INTO v_registry
        FROM public.ml_backend_registry AS registry
        WHERE registry.id = v_registry_id;
        IF NOT FOUND THEN
            RETURN yoao_inference_routing_v1._routing_rejected('transport_changed');
        END IF;
        SELECT state.* INTO v_state
        FROM yoao_inference_routing_v1.registry_state AS state
        WHERE state.registry_id = v_registry_id;
        IF NOT FOUND OR v_state.realm IS DISTINCT FROM v_control.realm
           OR v_state.config_revision IS DISTINCT FROM v_control.config_revision
           OR v_control.phase = 'completed' THEN
            RETURN yoao_inference_routing_v1._routing_rejected('transport_changed');
        END IF;
        v_secret := yoao_inference_routing_v1._routing_secret();
        v_epoch_key := public.hmac(
            pg_catalog.convert_to(
                'aap-inference-routing-epoch-key/v1:' || v_control.realm || ':' ||
                v_control.id::text || ':' || v_registry_id::text || ':' ||
                v_control.new_epoch::text || ':' || v_control.challenge,
                'UTF8'
            ),
            v_secret,
            'sha256'
        );
        RETURN yoao_inference_routing_v1._routing_reply('ok', pg_catalog.jsonb_build_object(
            'control_id', v_control.id,
            'registry_id', v_registry_id,
            'phase', v_control.phase,
            'new_epoch', v_control.new_epoch,
            'challenge', v_control.challenge,
            'retired_epoch', v_control.retired_epoch,
            'backend_incarnation', v_control.backend_incarnation,
            'endpoint', pg_catalog.jsonb_build_object(
                'url', v_registry.url,
                'auth_method', v_registry.auth_method,
                'auth_token', v_registry.auth_token
            ),
            'signing_key', yoao_inference_routing_v1._routing_base64url(v_epoch_key)
        ));

    WHEN 'finish_epoch' THEN
        IF NOT yoao_inference_routing_v1._routing_exact_keys(v_args, ARRAY['control_id', 'reply'])
           OR NOT yoao_inference_routing_v1._routing_exact_keys(
               v_args -> 'reply', ARRAY['schema', 'command_id', 'registry_id',
                                        'authority_epoch',
                                        'backend_incarnation', 'challenge',
                                        'phase', 'active_requests']
           ) THEN
            RAISE EXCEPTION USING ERRCODE = '22023', MESSAGE = 'invalid backend epoch reply';
        END IF;
        v_control_id := yoao_inference_routing_v1._routing_uuid(v_args ->> 'control_id');
        v_reply := v_args -> 'reply';
        IF pg_catalog.jsonb_typeof(v_reply -> 'schema') IS DISTINCT FROM 'string'
           OR v_reply ->> 'schema' IS DISTINCT FROM 'aap-backend-route-control-reply/v1'
           OR pg_catalog.jsonb_typeof(v_reply -> 'command_id') IS DISTINCT FROM 'string'
           OR pg_catalog.jsonb_typeof(v_reply -> 'registry_id') IS DISTINCT FROM 'string'
           OR pg_catalog.jsonb_typeof(v_reply -> 'authority_epoch') IS DISTINCT FROM 'string'
           OR pg_catalog.jsonb_typeof(v_reply -> 'backend_incarnation') IS DISTINCT FROM 'string'
           OR pg_catalog.jsonb_typeof(v_reply -> 'challenge') IS DISTINCT FROM 'string'
           OR v_reply ->> 'phase' IS DISTINCT FROM 'bound' THEN
            RETURN yoao_inference_routing_v1._routing_rejected('invalid_command');
        END IF;
        v_reply_command := yoao_inference_routing_v1._routing_uuid(v_reply ->> 'command_id');
        v_reply_registry := yoao_inference_routing_v1._routing_uuid(v_reply ->> 'registry_id');
        v_reply_epoch := yoao_inference_routing_v1._routing_uuid(v_reply ->> 'authority_epoch');
        v_reply_incarnation := yoao_inference_routing_v1._routing_uuid(v_reply ->> 'backend_incarnation');
        v_status_code := yoao_inference_routing_v1._routing_integer(
            v_reply -> 'active_requests', 0, 2147483647
        )::integer;
        SELECT control.* INTO v_control
        FROM yoao_inference_routing_v1.controls AS control
        WHERE control.id = v_control_id
        FOR UPDATE;
        IF NOT FOUND OR v_control.kind IS DISTINCT FROM 'epoch'
           OR v_control.phase NOT IN ('prepared', 'draining', 'uncertain')
           OR v_control.id IS DISTINCT FROM v_reply_command
           OR v_control.registry_id IS DISTINCT FROM v_reply_registry
           OR v_control.new_epoch IS DISTINCT FROM v_reply_epoch
           OR v_control.challenge IS DISTINCT FROM (v_reply ->> 'challenge') THEN
            RETURN yoao_inference_routing_v1._routing_rejected('invalid_command');
        END IF;
        IF v_status_code <> 0 THEN
            RETURN yoao_inference_routing_v1._routing_rejected('member_not_quiescent');
        END IF;
        BEGIN
            PERFORM registry.id
            FROM public.ml_backend_registry AS registry
            WHERE registry.id = v_control.registry_id
            FOR SHARE NOWAIT;
            IF NOT FOUND THEN
                RETURN yoao_inference_routing_v1._routing_rejected('transport_changed');
            END IF;
            SELECT member.pool_id INTO v_pool_id
            FROM public.ml_backend_pool_members AS member
            WHERE member.registry_id = v_control.registry_id;
            IF FOUND THEN
                PERFORM pool.id
                FROM public.ml_backend_service_pools AS pool
                WHERE pool.id = v_pool_id
                FOR UPDATE NOWAIT;
                IF NOT FOUND THEN
                    RETURN yoao_inference_routing_v1._routing_rejected('generation_mismatch');
                END IF;
                PERFORM member.id
                FROM public.ml_backend_pool_members AS member
                WHERE member.pool_id = v_pool_id
                  AND member.registry_id = v_control.registry_id
                FOR SHARE NOWAIT;
            END IF;
        EXCEPTION WHEN lock_not_available THEN
            RETURN yoao_inference_routing_v1._routing_rejected('management_busy');
        END;
        IF EXISTS (
            SELECT 1 FROM yoao_inference_routing_v1.scopes AS scope
            WHERE scope.registry_id = v_control.registry_id
              AND (scope.state = 'active'
                   OR (scope.state = 'reserved'
                       AND scope.heartbeat_deadline > pg_catalog.clock_timestamp())
                   OR (scope.state = 'uncertain' AND NOT scope.closed))
        ) THEN
            RETURN yoao_inference_routing_v1._routing_rejected('member_not_quiescent');
        END IF;
        SELECT state.* INTO v_state
        FROM yoao_inference_routing_v1.registry_state AS state
        WHERE state.registry_id = v_control.registry_id;
        IF NOT FOUND OR v_state.config_revision IS DISTINCT FROM v_control.config_revision
           OR v_state.realm IS DISTINCT FROM v_control.realm
           OR v_state.realm IS DISTINCT FROM yoao_inference_routing_v1._routing_realm() THEN
            RETURN yoao_inference_routing_v1._routing_rejected('transport_changed');
        END IF;
        v_secret := yoao_inference_routing_v1._routing_secret();
        v_epoch_key := public.hmac(
            pg_catalog.convert_to(
                'aap-inference-routing-epoch-key/v1:' || v_control.realm || ':' ||
                v_control.id::text || ':' || v_control.registry_id::text || ':' ||
                v_control.new_epoch::text || ':' || v_control.challenge,
                'UTF8'
            ),
            v_secret,
            'sha256'
        );
        UPDATE yoao_inference_routing_v1.registry_state AS state
        SET authority_epoch = v_control.new_epoch,
            backend_incarnation = v_reply_incarnation,
            continuity = 'ready',
            epoch_key = v_epoch_key,
            updated_at = pg_catalog.now()
        WHERE state.registry_id = v_control.registry_id;
        UPDATE yoao_inference_routing_v1.attempts AS attempt
        SET state = 'reconciled', updated_at = pg_catalog.now()
        FROM yoao_inference_routing_v1.scopes AS scope
        WHERE scope.id = attempt.scope_id
          AND scope.registry_id = v_control.registry_id
          AND scope.state = 'uncertain'
          AND scope.closed IS TRUE
          AND attempt.state = 'uncertain';
        UPDATE yoao_inference_routing_v1.scopes AS scope
        SET state = 'reconciled', reconciled_by = v_control_id,
            updated_at = pg_catalog.now()
        WHERE scope.registry_id = v_control.registry_id
          AND scope.state = 'uncertain'
          AND scope.closed IS TRUE;
        IF v_control.recovered_kind IS NOT NULL THEN
            UPDATE yoao_inference_routing_v1.control_attempts AS attempt
            SET state = 'reconciled', updated_at = pg_catalog.now()
            WHERE attempt.control_id = v_control_id
              AND attempt.state IN ('active', 'uncertain');
        END IF;
        UPDATE yoao_inference_routing_v1.controls AS control
        SET phase = 'completed', backend_incarnation = v_reply_incarnation,
            updated_at = pg_catalog.now()
        WHERE control.id = v_control_id;
        RETURN yoao_inference_routing_v1._routing_reply('ok', pg_catalog.jsonb_build_object(
            'control_id', v_control_id,
            'registry_id', v_control.registry_id,
            'phase', 'completed',
            'authority_epoch', v_control.new_epoch,
            'backend_incarnation', v_reply_incarnation
        ));

    WHEN 'capture_transport_subject' THEN
        IF NOT yoao_inference_routing_v1._routing_exact_keys(
            v_args, ARRAY['parent_kind', 'parent_id', 'capability', 'attempt_id',
                          'transport_identity']
        ) OR NOT yoao_inference_routing_v1._routing_exact_keys(
            v_args -> 'transport_identity',
            ARRAY['url', 'auth_method', 'auth_token', 'gpu_resource_id', 'extra_params']
        ) THEN
            RAISE EXCEPTION USING ERRCODE = '22023', MESSAGE = 'invalid transport subject';
        END IF;
        v_operation := v_args ->> 'parent_kind';
        IF pg_catalog.jsonb_typeof(v_args -> 'parent_kind') IS DISTINCT FROM 'string'
           OR v_operation NOT IN ('scope', 'control') THEN
            RAISE EXCEPTION USING ERRCODE = '22023', MESSAGE = 'invalid transport subject';
        END IF;
        v_id := yoao_inference_routing_v1._routing_uuid(v_args ->> 'parent_id');
        v_attempt_id := yoao_inference_routing_v1._routing_uuid(v_args ->> 'attempt_id');
        v_capability := v_args ->> 'capability';
        v_transport := v_args -> 'transport_identity';
        IF pg_catalog.jsonb_typeof(v_args -> 'capability') IS DISTINCT FROM 'string'
           OR v_capability !~ '^[0-9a-f]{64}$'
           OR pg_catalog.jsonb_typeof(v_transport -> 'url') IS DISTINCT FROM 'string'
           OR pg_catalog.jsonb_typeof(v_transport -> 'auth_method') IS DISTINCT FROM 'string'
           OR (pg_catalog.jsonb_typeof(v_transport -> 'auth_token') NOT IN ('string', 'null'))
           OR (pg_catalog.jsonb_typeof(v_transport -> 'gpu_resource_id') NOT IN ('string', 'null')) THEN
            RAISE EXCEPTION USING ERRCODE = '22023', MESSAGE = 'invalid transport subject';
        END IF;
        IF v_operation = 'scope' THEN
            SELECT scope.registry_id, scope.realm, scope.state, scope.closed
            INTO v_scope
            FROM yoao_inference_routing_v1.scopes AS scope
            WHERE scope.id = v_id;
            IF NOT FOUND OR yoao_inference_routing_v1._routing_scope_capability(v_id)
                IS DISTINCT FROM v_capability
               OR v_scope.realm IS DISTINCT FROM yoao_inference_routing_v1._routing_realm()
               OR v_scope.closed OR v_scope.state NOT IN ('reserved', 'active') THEN
                RETURN yoao_inference_routing_v1._routing_rejected('scope_unavailable');
            END IF;
            v_registry_id := v_scope.registry_id;
            IF EXISTS (SELECT 1 FROM yoao_inference_routing_v1.attempts AS attempt
                       WHERE attempt.id = v_attempt_id) THEN
                RETURN yoao_inference_routing_v1._routing_rejected('scope_unavailable');
            END IF;
        ELSE
            SELECT control.registry_id, control.realm, control.kind, control.phase
            INTO v_control
            FROM yoao_inference_routing_v1.controls AS control
            WHERE control.id = v_id;
            IF NOT FOUND OR yoao_inference_routing_v1._routing_control_capability(v_id)
                IS DISTINCT FROM v_capability
               OR v_control.realm IS DISTINCT FROM yoao_inference_routing_v1._routing_realm()
               OR v_control.kind NOT IN ('unload', 'reload')
               OR v_control.phase <> 'prepared' THEN
                RETURN yoao_inference_routing_v1._routing_rejected('management_busy');
            END IF;
            v_registry_id := v_control.registry_id;
            IF EXISTS (SELECT 1 FROM yoao_inference_routing_v1.control_attempts AS attempt
                       WHERE attempt.id = v_attempt_id) THEN
                RETURN yoao_inference_routing_v1._routing_rejected('management_busy');
            END IF;
        END IF;
        v_secret := yoao_inference_routing_v1._routing_secret();
        IF v_secret IS NULL THEN
            RETURN yoao_inference_routing_v1._routing_rejected('backend_not_ready');
        END IF;
        v_identity_hash := pg_catalog.encode(
            public.digest(pg_catalog.convert_to(v_transport::text, 'UTF8'), 'sha256'),
            'hex'
        );
        v_origin_xid := pg_catalog.pg_current_xact_id();
        v_plaintext := pg_catalog.jsonb_build_object(
            'parent_kind', v_operation,
            'parent_id', v_id,
            'attempt_id', v_attempt_id,
            'identity_sha256', v_identity_hash,
            'origin_xid', v_origin_xid::text,
            'realm', yoao_inference_routing_v1._routing_realm()
        )::text;
        v_ciphertext := public.pgp_sym_encrypt(
            v_plaintext,
            pg_catalog.encode(v_secret, 'hex'),
            'cipher-algo=aes256, compress-algo=0'
        );
        v_subject := 'v1.' || yoao_inference_routing_v1._routing_base64url(v_ciphertext);
        RETURN yoao_inference_routing_v1._routing_reply('ok',
            pg_catalog.jsonb_build_object('subject', v_subject));

    WHEN 'open_transport_subject' THEN
        IF NOT yoao_inference_routing_v1._routing_exact_keys(
            v_args, ARRAY['parent_kind', 'parent_id', 'attempt_id', 'subject']
        ) THEN
            RAISE EXCEPTION USING ERRCODE = '22023', MESSAGE = 'invalid transport subject';
        END IF;
        v_operation := v_args ->> 'parent_kind';
        IF pg_catalog.jsonb_typeof(v_args -> 'parent_kind') IS DISTINCT FROM 'string'
           OR v_operation NOT IN ('scope', 'control')
           OR pg_catalog.jsonb_typeof(v_args -> 'subject') IS DISTINCT FROM 'string' THEN
            RAISE EXCEPTION USING ERRCODE = '22023', MESSAGE = 'invalid transport subject';
        END IF;
        v_id := yoao_inference_routing_v1._routing_uuid(v_args ->> 'parent_id');
        v_attempt_id := yoao_inference_routing_v1._routing_uuid(v_args ->> 'attempt_id');
        v_subject := v_args ->> 'subject';
        IF v_subject !~ '^v1\.[A-Za-z0-9_-]+$'
           OR pg_catalog.octet_length(v_subject) > 1048576 THEN
            RAISE EXCEPTION USING ERRCODE = '22023', MESSAGE = 'invalid transport subject';
        END IF;
        v_secret := yoao_inference_routing_v1._routing_secret();
        IF v_secret IS NULL THEN
            RETURN yoao_inference_routing_v1._routing_rejected('backend_not_ready');
        END IF;
        BEGIN
            v_ciphertext := yoao_inference_routing_v1._routing_unbase64url(
                pg_catalog.substr(v_subject, 4)
            );
            v_plaintext := public.pgp_sym_decrypt(
                v_ciphertext, pg_catalog.encode(v_secret, 'hex')
            );
            v_subject_json := v_plaintext::jsonb;
        EXCEPTION WHEN OTHERS THEN
            RAISE EXCEPTION USING ERRCODE = '22023', MESSAGE = 'invalid transport subject';
        END;
        IF NOT yoao_inference_routing_v1._routing_exact_keys(
            v_subject_json, ARRAY['parent_kind', 'parent_id', 'attempt_id',
                                  'identity_sha256', 'origin_xid', 'realm']
        ) OR v_subject_json ->> 'parent_kind' IS DISTINCT FROM v_operation
          OR v_subject_json ->> 'parent_id' IS DISTINCT FROM v_id::text
          OR v_subject_json ->> 'attempt_id' IS DISTINCT FROM v_attempt_id::text
          OR v_subject_json ->> 'realm' IS DISTINCT FROM yoao_inference_routing_v1._routing_realm()
          OR (v_subject_json ->> 'identity_sha256') !~ '^[0-9a-f]{64}$' THEN
            RAISE EXCEPTION USING ERRCODE = '22023', MESSAGE = 'invalid transport subject';
        END IF;
        BEGIN
            v_origin_xid := (v_subject_json ->> 'origin_xid')::xid8;
        EXCEPTION WHEN OTHERS THEN
            RAISE EXCEPTION USING ERRCODE = '22023', MESSAGE = 'invalid transport subject';
        END;
        IF pg_catalog.pg_xact_status(v_origin_xid) IS DISTINCT FROM 'in progress' THEN
            RAISE EXCEPTION USING ERRCODE = '22023', MESSAGE = 'invalid transport subject';
        END IF;
        IF v_operation = 'scope' THEN
            SELECT scope.registry_id, scope.realm, scope.state, scope.closed
            INTO v_scope
            FROM yoao_inference_routing_v1.scopes AS scope
            WHERE scope.id = v_id;
            IF NOT FOUND OR v_scope.realm IS DISTINCT FROM yoao_inference_routing_v1._routing_realm()
               OR v_scope.closed OR v_scope.state NOT IN ('reserved', 'active')
               OR EXISTS (SELECT 1 FROM yoao_inference_routing_v1.attempts AS attempt
                          WHERE attempt.id = v_attempt_id) THEN
                RETURN yoao_inference_routing_v1._routing_rejected('scope_unavailable');
            END IF;
        ELSE
            SELECT control.registry_id, control.realm, control.kind, control.phase
            INTO v_control
            FROM yoao_inference_routing_v1.controls AS control
            WHERE control.id = v_id;
            IF NOT FOUND OR v_control.realm IS DISTINCT FROM yoao_inference_routing_v1._routing_realm()
               OR v_control.kind NOT IN ('unload', 'reload') OR v_control.phase <> 'prepared'
               OR EXISTS (SELECT 1 FROM yoao_inference_routing_v1.control_attempts AS attempt
                          WHERE attempt.id = v_attempt_id) THEN
                RETURN yoao_inference_routing_v1._routing_rejected('management_busy');
            END IF;
        END IF;
        RETURN yoao_inference_routing_v1._routing_reply('ok', pg_catalog.jsonb_build_object(
            'transport_identity', pg_catalog.jsonb_build_object(
                'identity_sha256', v_subject_json ->> 'identity_sha256'
            )
        ));

    WHEN 'begin_control_attempt' THEN
        IF NOT yoao_inference_routing_v1._routing_exact_keys(
            v_args, ARRAY['control_id', 'capability', 'attempt_id', 'method', 'path',
                          'transport_identity']
        ) OR NOT yoao_inference_routing_v1._routing_exact_keys(
            v_args -> 'transport_identity', ARRAY['identity_sha256']
        ) THEN
            RAISE EXCEPTION USING ERRCODE = '22023', MESSAGE = 'invalid routing control attempt';
        END IF;
        v_control_id := yoao_inference_routing_v1._routing_uuid(v_args ->> 'control_id');
        v_attempt_id := yoao_inference_routing_v1._routing_uuid(v_args ->> 'attempt_id');
        v_capability := v_args ->> 'capability';
        v_method := v_args ->> 'method';
        v_path := v_args ->> 'path';
        v_identity_hash := v_args #>> '{transport_identity,identity_sha256}';
        IF pg_catalog.jsonb_typeof(v_args -> 'capability') IS DISTINCT FROM 'string'
           OR v_capability !~ '^[0-9a-f]{64}$'
           OR pg_catalog.jsonb_typeof(v_args -> 'method') IS DISTINCT FROM 'string'
           OR v_method IS DISTINCT FROM 'POST'
           OR pg_catalog.jsonb_typeof(v_args -> 'path') IS DISTINCT FROM 'string'
           OR pg_catalog.char_length(v_path) NOT BETWEEN 1 AND 4096
           OR v_path !~ '^/[^?#[:space:]]*$'
           OR pg_catalog.jsonb_typeof(v_args #> '{transport_identity,identity_sha256}')
                IS DISTINCT FROM 'string'
           OR v_identity_hash !~ '^[0-9a-f]{64}$' THEN
            RAISE EXCEPTION USING ERRCODE = '22023', MESSAGE = 'invalid routing control attempt';
        END IF;
        SELECT control.* INTO v_control
        FROM yoao_inference_routing_v1.controls AS control
        WHERE control.id = v_control_id
        FOR UPDATE;
        IF NOT FOUND OR yoao_inference_routing_v1._routing_control_capability(v_control_id)
            IS DISTINCT FROM v_capability THEN
            RETURN yoao_inference_routing_v1._routing_rejected('management_busy');
        END IF;
        IF v_control.kind NOT IN ('unload', 'reload') OR v_control.phase <> 'prepared' THEN
            RETURN yoao_inference_routing_v1._routing_rejected('management_busy');
        END IF;
        IF (v_control.kind = 'unload' AND v_path NOT IN ('/unload', '/lifecycle/unload', '/lifecycle/terminal-drain'))
           OR (v_control.kind = 'reload' AND v_path <> '/reload') THEN
            RAISE EXCEPTION USING ERRCODE = '22023', MESSAGE = 'invalid routing control path';
        END IF;
        SELECT attempt.* INTO v_attempt
        FROM yoao_inference_routing_v1.control_attempts AS attempt
        WHERE attempt.id = v_attempt_id;
        IF FOUND THEN
            IF v_attempt.control_id IS DISTINCT FROM v_control_id
               OR v_attempt.method IS DISTINCT FROM v_method
               OR v_attempt.path IS DISTINCT FROM v_path
               OR v_attempt.transport_identity_sha256 IS DISTINCT FROM v_identity_hash THEN
                RAISE EXCEPTION USING ERRCODE = '22023', MESSAGE = 'routing control attempt conflict';
            END IF;
            IF v_attempt.state <> 'active' THEN
                RETURN yoao_inference_routing_v1._routing_rejected('management_busy');
            END IF;
        ELSE
            BEGIN
                PERFORM registry.id
                FROM public.ml_backend_registry AS registry
                WHERE registry.id = v_control.registry_id
                FOR SHARE NOWAIT;
                IF NOT FOUND THEN
                    RETURN yoao_inference_routing_v1._routing_rejected('transport_changed');
                END IF;
                SELECT state.* INTO v_state
                FROM yoao_inference_routing_v1.registry_state AS state
                WHERE state.registry_id = v_control.registry_id;
                IF NOT FOUND OR v_state.realm IS DISTINCT FROM v_control.realm
                   OR v_state.config_revision IS DISTINCT FROM v_control.config_revision
                   OR v_state.continuity IS DISTINCT FROM 'ready' THEN
                    RETURN yoao_inference_routing_v1._routing_rejected('transport_changed');
                END IF;
                IF EXISTS (
                    SELECT 1 FROM yoao_inference_routing_v1.control_attempts AS attempt
                    WHERE attempt.control_id = v_control_id
                      AND attempt.state IN ('active', 'uncertain')
                ) THEN
                    RETURN yoao_inference_routing_v1._routing_rejected('management_busy');
                END IF;
                v_transport := yoao_inference_routing_v1._routing_transport_identity(
                    v_control.registry_id
                );
                IF v_transport IS NULL
                   OR pg_catalog.encode(public.digest(
                       pg_catalog.convert_to(v_transport::text, 'UTF8'), 'sha256'
                   ), 'hex') IS DISTINCT FROM v_identity_hash THEN
                    RETURN yoao_inference_routing_v1._routing_rejected('transport_changed');
                END IF;
                IF EXISTS (
                    SELECT 1 FROM yoao_inference_routing_v1.scopes AS scope
                    WHERE scope.registry_id = v_control.registry_id
                      AND (scope.state IN ('active', 'uncertain')
                           OR (scope.state = 'reserved'
                               AND scope.heartbeat_deadline > pg_catalog.clock_timestamp()))
                ) THEN
                    RETURN yoao_inference_routing_v1._routing_rejected('management_busy');
                END IF;
            EXCEPTION WHEN lock_not_available THEN
                RETURN yoao_inference_routing_v1._routing_rejected('management_busy');
            END;
            INSERT INTO yoao_inference_routing_v1.control_attempts (
                id, control_id, method, path, transport_identity_sha256,
                state, status_code, reason
            ) VALUES (
                v_attempt_id, v_control_id, v_method, v_path, v_identity_hash,
                'active', NULL, NULL
            );
        END IF;
        v_header_token := yoao_inference_routing_v1._routing_sign_admission(
            v_control.registry_id, v_control_id, v_attempt_id,
            'control:' || v_control.kind, v_method, v_path
        );
        IF v_header_token IS NULL THEN
            RETURN yoao_inference_routing_v1._routing_rejected('continuity_unverified');
        END IF;
        RETURN yoao_inference_routing_v1._routing_reply('ok', pg_catalog.jsonb_build_object(
            'attempt_id', v_attempt_id,
            'control', pg_catalog.jsonb_build_object(
                'control_id', v_control_id,
                'registry_id', v_control.registry_id,
                'kind', v_control.kind,
                'phase', v_control.phase,
                'capability', yoao_inference_routing_v1._routing_control_capability(v_control_id)
            ),
            'headers', pg_catalog.jsonb_build_object(
                'X-YOAO-Route-Admission', v_header_token
            )
        ));

    WHEN 'settle_control_attempt' THEN
        IF NOT yoao_inference_routing_v1._routing_exact_keys(
            v_args, ARRAY['control_id', 'capability', 'attempt_id', 'kind',
                          'status_code', 'reason']
        ) THEN
            RAISE EXCEPTION USING ERRCODE = '22023', MESSAGE = 'invalid routing control settlement';
        END IF;
        v_control_id := yoao_inference_routing_v1._routing_uuid(v_args ->> 'control_id');
        v_attempt_id := yoao_inference_routing_v1._routing_uuid(v_args ->> 'attempt_id');
        v_capability := v_args ->> 'capability';
        v_finish_kind := v_args ->> 'kind';
        IF pg_catalog.jsonb_typeof(v_args -> 'capability') IS DISTINCT FROM 'string'
           OR v_capability !~ '^[0-9a-f]{64}$'
           OR pg_catalog.jsonb_typeof(v_args -> 'kind') IS DISTINCT FROM 'string'
           OR v_finish_kind NOT IN ('response', 'uncertain') THEN
            RAISE EXCEPTION USING ERRCODE = '22023', MESSAGE = 'invalid routing control settlement';
        END IF;
        IF v_args -> 'status_code' <> 'null'::jsonb THEN
            v_status_code := yoao_inference_routing_v1._routing_integer(
                v_args -> 'status_code', 100, 599
            )::integer;
        ELSE
            v_status_code := NULL;
        END IF;
        IF v_args -> 'reason' <> 'null'::jsonb THEN
            IF pg_catalog.jsonb_typeof(v_args -> 'reason') IS DISTINCT FROM 'string'
               OR (v_args ->> 'reason') !~ '^[a-z0-9_]{1,96}$' THEN
                RAISE EXCEPTION USING ERRCODE = '22023', MESSAGE = 'invalid routing control settlement';
            END IF;
            v_reason := v_args ->> 'reason';
        ELSE
            v_reason := NULL;
        END IF;
        IF (v_finish_kind = 'response' AND (v_status_code IS NULL OR v_reason IS NOT NULL))
           OR (v_finish_kind = 'uncertain' AND v_status_code IS NOT NULL) THEN
            RAISE EXCEPTION USING ERRCODE = '22023', MESSAGE = 'invalid routing control settlement';
        END IF;
        SELECT control.* INTO v_control
        FROM yoao_inference_routing_v1.controls AS control
        WHERE control.id = v_control_id
        FOR UPDATE;
        IF NOT FOUND OR yoao_inference_routing_v1._routing_control_capability(v_control_id)
            IS DISTINCT FROM v_capability THEN
            RETURN yoao_inference_routing_v1._routing_rejected('management_busy');
        END IF;
        SELECT attempt.* INTO v_attempt
        FROM yoao_inference_routing_v1.control_attempts AS attempt
        WHERE attempt.id = v_attempt_id
          AND attempt.control_id = v_control_id
        FOR UPDATE;
        IF NOT FOUND THEN
            RETURN yoao_inference_routing_v1._routing_rejected('management_busy');
        END IF;
        IF v_attempt.state = 'reconciled' THEN
            RETURN yoao_inference_routing_v1._routing_rejected('management_busy');
        ELSIF v_attempt.state = 'response' THEN
            IF v_finish_kind <> 'response'
               OR v_attempt.status_code IS DISTINCT FROM v_status_code
               OR v_attempt.reason IS DISTINCT FROM v_reason THEN
                RAISE EXCEPTION USING ERRCODE = '22023', MESSAGE = 'routing control attempt conflict';
            END IF;
        ELSIF v_attempt.state = 'uncertain' AND v_finish_kind = 'uncertain' THEN
            IF v_attempt.reason IS DISTINCT FROM v_reason THEN
                RAISE EXCEPTION USING ERRCODE = '22023', MESSAGE = 'routing control attempt conflict';
            END IF;
        ELSE
            UPDATE yoao_inference_routing_v1.control_attempts AS attempt
            SET state = v_finish_kind,
                status_code = CASE WHEN v_finish_kind = 'response' THEN v_status_code ELSE NULL END,
                reason = CASE WHEN v_finish_kind = 'uncertain' THEN v_reason ELSE NULL END,
                updated_at = pg_catalog.now()
            WHERE attempt.id = v_attempt_id;
        END IF;
        IF v_finish_kind = 'uncertain' THEN
            UPDATE yoao_inference_routing_v1.controls AS control
            SET phase = 'uncertain', updated_at = pg_catalog.now()
            WHERE control.id = v_control_id
              AND control.phase <> 'completed';
        END IF;
        RETURN yoao_inference_routing_v1._routing_reply('ok', pg_catalog.jsonb_build_object(
            'attempt', pg_catalog.jsonb_build_object(
                'id', v_attempt_id,
                'state', v_finish_kind,
                'status_code', v_status_code,
                'reason', v_reason
            )
        ));

    WHEN 'runtime_snapshot' THEN
        IF NOT yoao_inference_routing_v1._routing_exact_keys(
            v_args, ARRAY['registry_ids']
        ) OR pg_catalog.jsonb_typeof(v_args -> 'registry_ids') IS DISTINCT FROM 'array' THEN
            RAISE EXCEPTION USING ERRCODE = '22023', MESSAGE = 'invalid routing runtime snapshot';
        END IF;
        IF pg_catalog.jsonb_array_length(v_args -> 'registry_ids') > 512 THEN
            RAISE EXCEPTION USING ERRCODE = '22023', MESSAGE = 'invalid routing runtime snapshot';
        END IF;
        v_registry_ids := ARRAY[]::uuid[];
        FOR v_json_element IN
            SELECT element.value
            FROM pg_catalog.jsonb_array_elements(v_args -> 'registry_ids') AS element(value)
        LOOP
            IF pg_catalog.jsonb_typeof(v_json_element) IS DISTINCT FROM 'string' THEN
                RAISE EXCEPTION USING ERRCODE = '22023', MESSAGE = 'invalid routing runtime registry';
            END IF;
            v_item := yoao_inference_routing_v1._routing_uuid(v_json_element #>> '{}');
            IF v_item = ANY(v_registry_ids) THEN
                RAISE EXCEPTION USING ERRCODE = '22023', MESSAGE = 'duplicate routing runtime registry';
            END IF;
            v_registry_ids := pg_catalog.array_append(v_registry_ids, v_item);
        END LOOP;

        v_secret := yoao_inference_routing_v1._routing_secret();
        v_realm := yoao_inference_routing_v1._routing_realm();
        v_now := pg_catalog.statement_timestamp();
        SELECT COALESCE(
            pg_catalog.jsonb_agg(
                pg_catalog.jsonb_build_object(
                    'registry_id', requested.registry_id,
                    'open_scopes', scope_counts.open_scopes,
                    'active_attempts', scope_counts.active_attempts,
                    'uncertain_attempts', scope_counts.uncertain_attempts,
                    'continuity', CASE
                        WHEN v_secret IS NOT NULL
                         AND state.realm IS NOT DISTINCT FROM v_realm
                         AND state.continuity = 'ready'
                        THEN 'ready' ELSE 'unverified' END,
                    'authority_epoch', CASE
                        WHEN v_secret IS NOT NULL
                         AND state.realm IS NOT DISTINCT FROM v_realm
                         AND state.continuity = 'ready'
                        THEN state.authority_epoch ELSE NULL END,
                    'backend_incarnation', CASE
                        WHEN v_secret IS NOT NULL
                         AND state.realm IS NOT DISTINCT FROM v_realm
                         AND state.continuity = 'ready'
                        THEN state.backend_incarnation ELSE NULL END,
                    'control_id', control.id
                ) ORDER BY requested.registry_id
            ),
            '[]'::jsonb
        )
        INTO v_result
        FROM pg_catalog.unnest(v_registry_ids) AS requested(registry_id)
        JOIN public.ml_backend_registry AS registry
          ON registry.id = requested.registry_id
        LEFT JOIN yoao_inference_routing_v1.registry_state AS state
          ON state.registry_id = requested.registry_id
        LEFT JOIN LATERAL (
            SELECT
                pg_catalog.count(DISTINCT scope.id) FILTER (
                    WHERE scope.state IN ('active', 'uncertain')
                       OR (scope.state = 'reserved' AND scope.heartbeat_deadline > v_now)
                       OR attempt.state IN ('active', 'uncertain')
                ) AS open_scopes,
                pg_catalog.count(DISTINCT attempt.id) FILTER (
                    WHERE attempt.state = 'active'
                ) AS active_attempts,
                pg_catalog.count(DISTINCT attempt.id) FILTER (
                    WHERE attempt.state = 'uncertain'
                ) AS uncertain_attempts
            FROM yoao_inference_routing_v1.scopes AS scope
            LEFT JOIN yoao_inference_routing_v1.attempts AS attempt
              ON attempt.scope_id = scope.id
            WHERE scope.registry_id = requested.registry_id
        ) AS scope_counts ON TRUE
        LEFT JOIN yoao_inference_routing_v1.controls AS control
          ON control.registry_id = requested.registry_id
         AND control.phase IN ('prepared', 'draining', 'uncertain');

        RETURN yoao_inference_routing_v1._routing_reply('ok', pg_catalog.jsonb_build_object(
            'observed_at', pg_catalog.to_char(
                v_now AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"'
            ),
            'registries', v_result
        ));

    ELSE
        RAISE EXCEPTION USING ERRCODE = '22023', MESSAGE = 'invalid routing action';
    END CASE;
END;
$_$;

CREATE OR REPLACE FUNCTION yoao_inference_routing_v1.model_dispatch_step(p_args text) RETURNS jsonb
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog', 'pg_temp'
    SET "TimeZone" TO 'UTC'
    SET "DateStyle" TO 'ISO, YMD'
    SET extra_float_digits TO '3'
    AS $_$
DECLARE
    args jsonb := p_args::jsonb;
    binding jsonb;
    current_binding jsonb;
    v_scope yoao_inference_routing_v1.scopes%ROWTYPE;
    v_attempt yoao_inference_routing_v1.attempts%ROWTYPE;
    v_state yoao_inference_routing_v1.registry_state%ROWTYPE;
    v_registry public.ml_backend_registry%ROWTYPE;
    v_scope_id uuid;
    v_attempt_id uuid;
    v_member_id uuid;
    v_action text;
    v_transport jsonb;
    v_age bigint;
BEGIN
    IF NOT yoao_inference_routing_v1._routing_exact_keys(
        args, ARRAY['scope_id','capability','attempt_id','action','binding']
    ) OR pg_catalog.jsonb_typeof(args->'capability') IS DISTINCT FROM 'string'
      OR pg_catalog.jsonb_typeof(args->'action') IS DISTINCT FROM 'string'
      OR args->>'capability' !~ '^[0-9a-f]{64}$' THEN
        RAISE EXCEPTION USING ERRCODE='22023', MESSAGE='invalid model dispatch';
    END IF;
    v_scope_id := yoao_inference_routing_v1._routing_uuid(args->>'scope_id');
    v_attempt_id := yoao_inference_routing_v1._routing_uuid(args->>'attempt_id');
    v_action := args->>'action';
    IF v_action NOT IN ('prepare','start','not_sent') THEN
        RAISE EXCEPTION USING ERRCODE='22023', MESSAGE='invalid model dispatch';
    END IF;
    SELECT s.* INTO v_scope FROM yoao_inference_routing_v1.scopes AS s
     WHERE s.id=v_scope_id FOR UPDATE;
    IF NOT FOUND OR yoao_inference_routing_v1._routing_scope_capability(v_scope_id) IS DISTINCT FROM args->>'capability' THEN
        RETURN yoao_inference_routing_v1._routing_rejected('scope_unavailable');
    END IF;
    SELECT a.* INTO v_attempt FROM yoao_inference_routing_v1.attempts AS a
     WHERE a.id=v_attempt_id AND a.scope_id=v_scope_id FOR UPDATE;
    IF NOT FOUND THEN
        RETURN yoao_inference_routing_v1._routing_rejected('scope_unavailable');
    END IF;
    IF v_action='not_sent' THEN
        IF args->'binding' IS DISTINCT FROM 'null'::jsonb THEN
            RAISE EXCEPTION USING ERRCODE='22023', MESSAGE='invalid model dispatch';
        END IF;
        IF v_attempt.state='not_sent' THEN
            RETURN yoao_inference_routing_v1._routing_reply('ok', pg_catalog.jsonb_build_object('state','not_sent'));
        END IF;
        IF v_attempt.state IS DISTINCT FROM 'active' OR v_attempt.dispatch_state IS DISTINCT FROM 'prepared' THEN
            RETURN yoao_inference_routing_v1._routing_rejected('scope_unavailable');
        END IF;
        UPDATE yoao_inference_routing_v1.attempts SET state='not_sent',reason='not_sent',status_code=NULL,
            updated_at=pg_catalog.now() WHERE id=v_attempt_id;
        RETURN yoao_inference_routing_v1._routing_reply('ok', pg_catalog.jsonb_build_object('state','not_sent'));
    END IF;
    binding := args->'binding';
    IF NOT yoao_inference_routing_v1._routing_exact_keys(
        binding, ARRAY['member_id','boot_id','revalidate','health_max_age_seconds',
                       'model_id','model_variants','check_approval','approval']
    ) OR pg_catalog.jsonb_typeof(binding->'revalidate') IS DISTINCT FROM 'boolean'
      OR pg_catalog.jsonb_typeof(binding->'check_approval') IS DISTINCT FROM 'boolean'
      OR (binding->'boot_id' <> 'null'::jsonb AND pg_catalog.jsonb_typeof(binding->'boot_id') IS DISTINCT FROM 'string')
      OR (binding->'model_id' <> 'null'::jsonb AND pg_catalog.jsonb_typeof(binding->'model_id') IS DISTINCT FROM 'string')
      OR (binding->'model_variants' <> 'null'::jsonb AND pg_catalog.jsonb_typeof(binding->'model_variants') IS DISTINCT FROM 'object')
      OR (binding->'approval' <> 'null'::jsonb AND pg_catalog.jsonb_typeof(binding->'approval') IS DISTINCT FROM 'object') THEN
        RAISE EXCEPTION USING ERRCODE='22023', MESSAGE='invalid model dispatch binding';
    END IF;
    IF binding->'member_id' <> 'null'::jsonb THEN
        v_member_id := yoao_inference_routing_v1._routing_uuid(binding->>'member_id');
    END IF;
    v_age := yoao_inference_routing_v1._routing_integer(binding->'health_max_age_seconds',1,3600);
    IF v_scope.closed OR v_scope.state IS DISTINCT FROM 'active' OR v_attempt.state IS DISTINCT FROM 'active' THEN
        RETURN yoao_inference_routing_v1._routing_rejected('scope_unavailable');
    END IF;
    IF v_action='prepare' THEN
        IF v_attempt.dispatch_state IS DISTINCT FROM 'unmanaged'
           OR v_attempt.dispatch_xid IS DISTINCT FROM pg_catalog.pg_current_xact_id() THEN
            RETURN yoao_inference_routing_v1._routing_rejected('scope_unavailable');
        END IF;
        UPDATE yoao_inference_routing_v1.attempts
           SET dispatch_state='prepared',
               dispatch_binding_sha256=public.digest(pg_catalog.convert_to(binding::text,'UTF8'),'sha256'),
               updated_at=pg_catalog.now() WHERE id=v_attempt_id;
        RETURN yoao_inference_routing_v1._routing_reply('ok', pg_catalog.jsonb_build_object('state','prepared'));
    END IF;
    IF v_attempt.dispatch_state IS DISTINCT FROM 'prepared' THEN
        RETURN yoao_inference_routing_v1._routing_rejected('scope_unavailable');
    END IF;
    SELECT r.* INTO v_registry FROM public.ml_backend_registry AS r WHERE r.id=v_scope.registry_id FOR SHARE NOWAIT;
    IF NOT FOUND THEN
        RETURN yoao_inference_routing_v1._routing_rejected('transport_changed');
    END IF;
    IF v_registry.extra_params #>> '{plugin,execution_mode}' = 'direct' AND (
           v_registry.extra_params #>> '{plugin,status}' IS DISTINCT FROM 'active'
        OR v_registry.state IS DISTINCT FROM 'connected'
        OR v_registry.last_checked_at IS NULL
        OR v_registry.last_checked_at < pg_catalog.clock_timestamp() - pg_catalog.make_interval(secs=>v_age::integer)
        OR binding->>'boot_id' IS NULL
        OR v_scope.reservation_boot_id IS DISTINCT FROM binding->>'boot_id'
        OR v_registry.health_meta #>> '{residency,boot_id}' IS DISTINCT FROM binding->>'boot_id'
        OR v_registry.extra_params #>> '{plugin_lifecycle,activation,boot_id}' IS DISTINCT FROM binding->>'boot_id'
    ) THEN
        RETURN yoao_inference_routing_v1._routing_rejected('transport_changed');
    END IF;
    IF (binding->>'revalidate')::boolean IS DISTINCT FROM
       (v_scope.pool_id IS NOT NULL AND v_registry.gpu_resource_id IS NOT NULL)
       OR ((binding->>'revalidate')::boolean AND v_member_id IS NULL) THEN
        RETURN yoao_inference_routing_v1._routing_rejected('transport_changed');
    END IF;
    SELECT s.* INTO v_state FROM yoao_inference_routing_v1.registry_state AS s WHERE s.registry_id=v_scope.registry_id;
    v_transport := yoao_inference_routing_v1._routing_transport_identity(v_scope.registry_id);
    IF v_transport IS NULL OR pg_catalog.encode(public.digest(pg_catalog.convert_to(v_transport::text,'UTF8'),'sha256'),'hex')
          IS DISTINCT FROM v_attempt.transport_identity_sha256
       OR v_state.registry_id IS NULL OR v_state.realm IS DISTINCT FROM v_scope.realm
       OR v_state.realm IS DISTINCT FROM yoao_inference_routing_v1._routing_realm()
       OR v_state.config_revision IS DISTINCT FROM v_scope.config_revision
       OR v_state.authority_epoch IS DISTINCT FROM v_scope.authority_epoch THEN
        RETURN yoao_inference_routing_v1._routing_rejected('transport_changed');
    END IF;
    IF v_scope.pool_id IS NOT NULL THEN
        PERFORM yoao_inference_routing_v1._routing_lock_admission_pool(v_scope.pool_id);
        PERFORM p.id FROM public.ml_backend_service_pools AS p
         WHERE p.id=v_scope.pool_id AND p.enabled AND p.routing_generation=v_scope.generation;
        IF NOT FOUND THEN RETURN yoao_inference_routing_v1._routing_rejected('generation_mismatch'); END IF;
        PERFORM m.id FROM public.ml_backend_pool_members AS m
         WHERE m.pool_id=v_scope.pool_id AND m.registry_id=v_scope.registry_id
           AND (v_member_id IS NULL OR m.id=v_member_id) AND m.traffic_state='active'
         FOR SHARE NOWAIT;
        IF NOT FOUND THEN RETURN yoao_inference_routing_v1._routing_rejected('generation_mismatch'); END IF;
        IF v_scope.project_id IS NOT NULL THEN
            IF NOT yoao_inference_routing_v1._routing_project_pool_admitted(
                v_scope.project_id, v_scope.pool_id, v_scope.personal_default
            ) THEN
                RETURN yoao_inference_routing_v1._routing_rejected('pool_not_enabled');
            END IF;
        END IF;
    ELSIF v_member_id IS NOT NULL THEN
        RETURN yoao_inference_routing_v1._routing_rejected('generation_mismatch');
    END IF;
    IF yoao_inference_routing_v1._routing_has_control(v_scope.registry_id) THEN
        RETURN yoao_inference_routing_v1._routing_rejected('management_busy');
    END IF;
    IF v_scope.operation='tracker' AND NOT yoao_jobs_v1._video_execution_scope_is_current(v_scope_id,false) THEN
        RETURN yoao_inference_routing_v1._routing_rejected('scope_unavailable');
    END IF;
    IF (binding->>'revalidate')::boolean THEN
        IF (binding->>'boot_id' IS NULL AND v_scope.reservation_eligibility_revision IS DISTINCT FROM v_scope.eligibility_revision)
           OR (binding->>'boot_id' IS NOT NULL AND (
               v_scope.reservation_boot_id IS DISTINCT FROM binding->>'boot_id'
               OR v_registry.health_meta #>> '{residency,boot_id}' IS DISTINCT FROM binding->>'boot_id')) THEN
            RETURN yoao_inference_routing_v1._routing_rejected('transport_changed');
        END IF;
        IF NOT EXISTS (SELECT 1 FROM yoao_inference_routing_v1.attempts AS a
                       WHERE a.scope_id=v_scope_id AND a.id<>v_attempt_id
                         AND a.dispatch_state IN ('started','unmanaged'))
           AND (v_state.eligibility_revision IS DISTINCT FROM v_scope.eligibility_revision
             OR (v_scope.reservation_eligibility_revision IS DISTINCT FROM v_scope.eligibility_revision
                 AND (v_registry.state IS DISTINCT FROM 'connected' OR v_registry.last_checked_at IS NULL
                      OR v_registry.last_checked_at < pg_catalog.clock_timestamp()-pg_catalog.make_interval(secs=>v_age::integer)))) THEN
            RETURN yoao_inference_routing_v1._routing_rejected('generation_mismatch');
        END IF;
    END IF;
    current_binding := binding;
    IF (binding->>'check_approval')::boolean THEN
        current_binding := pg_catalog.jsonb_set(binding, '{approval}',
            COALESCE(yoao_inference_topology_v1.plugin_asset_approval(v_scope.registry_id), 'null'::jsonb));
    END IF;
    IF public.digest(pg_catalog.convert_to(current_binding::text,'UTF8'),'sha256')
       IS DISTINCT FROM v_attempt.dispatch_binding_sha256 THEN
        RETURN yoao_inference_routing_v1._routing_rejected('transport_changed');
    END IF;
    UPDATE yoao_inference_routing_v1.attempts SET dispatch_state='started',updated_at=pg_catalog.now()
     WHERE id=v_attempt_id;
    RETURN yoao_inference_routing_v1._routing_reply('ok', pg_catalog.jsonb_build_object('state','started'));
END;
$_$;
