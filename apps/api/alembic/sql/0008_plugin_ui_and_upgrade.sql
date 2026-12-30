CREATE FUNCTION yoao_inference_topology_v1.change_plugin_update_candidate(
    p_candidate uuid, p_job uuid, p_previous uuid, p_action text, p_revision integer
) RETURNS boolean
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog', 'pg_temp'
    AS $$
DECLARE
    v_registry public.ml_backend_registry%ROWTYPE;
    v_marker jsonb;
    v_identity jsonb := jsonb_build_object('job_id', p_job, 'previous_installation_id', p_previous);
BEGIN
    IF p_candidate IS NULL OR p_job IS NULL OR p_previous IS NULL OR p_revision IS NULL
       OR p_candidate = p_previous THEN
        RETURN false;
    END IF;
    SELECT * INTO v_registry FROM public.ml_backend_registry WHERE id = p_candidate FOR UPDATE;
    IF NOT FOUND OR v_registry.extra_params #>> '{plugin,revision}' IS DISTINCT FROM p_revision::text
       OR v_registry.extra_params #>> '{plugin,execution_mode}' = 'direct' THEN
        RETURN false;
    END IF;
    v_marker := v_registry.extra_params -> 'plugin_update_candidate';
    IF p_action = 'reserve' THEN
        IF v_marker IS NOT NULL THEN
            RETURN v_marker @> v_identity;
        END IF;
        IF v_registry.extra_params #>> '{plugin,status}' IS DISTINCT FROM 'prepared'
           OR p_revision <> 1 THEN
            RETURN false;
        END IF;
        IF EXISTS (
            SELECT 1 FROM public.ml_backend_registry
            WHERE extra_params -> 'plugin_update_candidate' @> jsonb_build_object('job_id', p_job)
        ) THEN
            RETURN false;
        END IF;
        v_marker := v_identity;
    ELSIF p_action IN ('record_smoke', 'publish') THEN
        IF NOT coalesce(v_marker @> v_identity, false)
           OR v_registry.extra_params #>> '{plugin,status}' IS DISTINCT FROM 'active' THEN
            RETURN false;
        END IF;
        IF p_action = 'record_smoke' THEN
            v_marker := v_marker || jsonb_build_object('smoke_revision', p_revision);
        ELSE
            IF v_marker -> 'smoke_revision' IS DISTINCT FROM to_jsonb(p_revision) THEN
                RETURN false;
            END IF;
            v_marker := NULL;
        END IF;
    ELSE
        RETURN false;
    END IF;
    UPDATE public.ml_backend_registry SET extra_params = CASE WHEN v_marker IS NULL
        THEN extra_params - 'plugin_update_candidate'
        ELSE jsonb_set(extra_params, '{plugin_update_candidate}', v_marker)
    END WHERE id = p_candidate;
    RETURN true;
END;
$$;

REVOKE ALL ON FUNCTION yoao_inference_topology_v1.change_plugin_update_candidate(uuid, uuid, uuid, text, integer) FROM PUBLIC;

CREATE FUNCTION yoao_labeling_v1.accept_plugin_vectors(
    p_task uuid, p_project uuid, p_actor uuid, p_segment uuid,
    p_backend uuid, p_model text, p_provenance jsonb, p_shapes jsonb, p_native_prediction uuid
) RETURNS uuid
LANGUAGE plpgsql SECURITY DEFINER
SET search_path TO 'pg_catalog', 'pg_temp'
AS $$
DECLARE
    v_prediction uuid := coalesce(p_native_prediction, gen_random_uuid());
    v_type text;
    v_count integer;
BEGIN
    SELECT file_type INTO v_type FROM public.tasks
    WHERE id = p_task AND project_id = p_project AND status NOT IN ('review', 'completed')
    FOR UPDATE;
    IF NOT FOUND OR v_type NOT IN ('image','video') OR p_actor IS NULL
       OR jsonb_typeof(p_shapes) IS DISTINCT FROM 'array'
       OR jsonb_array_length(p_shapes) NOT BETWEEN 1 AND 500 THEN
        RAISE EXCEPTION 'Invalid plugin proposal batch' USING ERRCODE = '22023';
    END IF;
    IF p_native_prediction IS NULL THEN
        INSERT INTO public.predictions (
            id, task_id, project_id, ml_backend_id, model_version, tool_unit_id, source, result
        ) VALUES (
            v_prediction, p_task, p_project, p_backend, p_model,
            p_shapes #>> '{0,unit}', 'plugin_proposal', p_provenance
        );
    ELSIF NOT EXISTS (
        SELECT FROM public.predictions WHERE id = p_native_prediction
        AND task_id = p_task AND project_id = p_project AND source = 'interactive_accept'
    ) THEN
        RAISE EXCEPTION 'Invalid native prediction' USING ERRCODE = '22023';
    END IF;
    INSERT INTO public.annotations (
        id, task_id, project_id, video_segment_id, user_id, source, annotation_type,
        tool_unit_id, class_name, geometry, confidence, attributes, parent_prediction_id
    ) SELECT s.id, p_task, p_project, p_segment, p_actor, 'ai', s.geometry ->> 'type',
             s.unit, s.label, s.geometry, s.score, s.attributes, v_prediction
      FROM jsonb_to_recordset(p_shapes) AS s(
        id uuid, unit text, label text, geometry jsonb, score double precision, attributes jsonb
      )
      WHERE (v_type, s.unit, s.geometry ->> 'type') IN (
        ('image','bbox','bbox'), ('video','bbox','video_bbox'),
        ('image','region','polygon'), ('video','region','video_polygon')
      );
    GET DIAGNOSTICS v_count = ROW_COUNT;
    IF v_count <> jsonb_array_length(p_shapes) THEN
        RAISE EXCEPTION 'Unexpected plugin vector geometry' USING ERRCODE = '22023';
    END IF;
    RETURN v_prediction;
END;
$$;
REVOKE ALL ON FUNCTION yoao_labeling_v1.accept_plugin_vectors(uuid,uuid,uuid,uuid,uuid,text,jsonb,jsonb,uuid) FROM PUBLIC;

CREATE FUNCTION yoao_labeling_v1.record_plugin_attribute_receipt(
    p_task uuid, p_actor uuid, p_annotation uuid, p_key text, p_digest text, p_response jsonb
) RETURNS boolean
LANGUAGE plpgsql SECURITY DEFINER
SET search_path TO 'pg_catalog', 'pg_temp'
AS $$
BEGIN
    INSERT INTO public.annotation_operations (
        id, task_id, actor_id, kind, idempotency_key, request_digest, scope_fingerprint,
        source_versions, result_versions, report, status, response_json
    ) SELECT gen_random_uuid(), p_task, p_actor, 'accept_prediction', p_key, p_digest, p_digest,
             jsonb_build_object(a.id::text, a.version - 1), jsonb_build_object(a.id::text, a.version),
             jsonb_build_object('proposal_kind', 'patch_selected_attributes'), 'committed', p_response
      FROM public.annotations AS a
      WHERE a.task_id = p_task AND a.id = p_annotation AND a.is_active AND NOT a.was_cancelled
        AND p_key ~ '^accept:[0-9a-f]{64}$' AND p_digest ~ '^[0-9a-f]{64}$'
        AND p_response ->> 'kind' = 'patch_selected_attributes'
        AND p_response #>> '{updated_annotation,id}' = a.id::text
        AND (p_response ->> 'result_version')::integer = a.version
        AND (p_response ->> 'previous_version')::integer = a.version - 1
      ON CONFLICT (task_id, actor_id, idempotency_key) DO NOTHING;
    RETURN FOUND;
END;
$$;
REVOKE ALL ON FUNCTION yoao_labeling_v1.record_plugin_attribute_receipt(uuid,uuid,uuid,text,text,jsonb) FROM PUBLIC;

ALTER FUNCTION yoao_identity_v1.read_actor_facts(uuid) ROWS 1;

CREATE FUNCTION yoao_inference_topology_v1.plugin_rpc_route(p_project uuid, p_installation uuid)
RETURNS TABLE (
    plugin_json text, update_candidate boolean, capabilities jsonb, error_message text,
    pool_enabled boolean, traffic_state text, association_enabled boolean,
    removal_statuses text[], installation_active boolean
)
LANGUAGE plpgsql STABLE SECURITY DEFINER ROWS 1
SET search_path TO 'pg_catalog', 'pg_temp'
SET plan_cache_mode TO 'force_generic_plan'
AS $$
BEGIN
    RETURN QUERY
    SELECT (r.extra_params -> 'plugin')::text,
           r.extra_params ? 'plugin_update_candidate', r.health_meta -> 'capabilities',
           r.error_message::text, pool.enabled, member.traffic_state::text, assoc.enabled,
           ARRAY(SELECT DISTINCT job.status::text
                 FROM yoao_inference_topology_v1.plugin_removal_jobs AS job
                 WHERE job.installation_id = p_installation),
           r.extra_params #>> '{plugin,status}' = 'active'
    FROM (VALUES (p_installation)) AS requested(id)
    LEFT JOIN public.ml_backend_registry AS r ON r.id = requested.id
    LEFT JOIN public.ml_backend_pool_members AS member ON member.registry_id = r.id
    LEFT JOIN public.ml_backend_service_pools AS pool ON pool.id = member.pool_id
    LEFT JOIN public.project_ml_backend_pool AS assoc
           ON assoc.pool_id = pool.id AND assoc.project_id = p_project;
END;
$$;
REVOKE ALL ON FUNCTION yoao_inference_topology_v1.plugin_rpc_route(uuid, uuid) FROM PUBLIC;
