CREATE OR REPLACE FUNCTION yoao_labeling_v1.annotation_write_command(p_request jsonb)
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
    v_key text;
    v_task_id uuid;
    v_project_id uuid;
    v_actor_id uuid;
    v_annotation_id uuid;
    v_parent_annotation_id uuid;
    v_parent_prediction_id uuid;
    v_video_segment_id uuid;
    v_scene_id uuid;
    v_scene_track_id uuid;
    v_task_project_id uuid;
    v_expected_version integer;
    v_annotation record;
    v_parent record;
    v_operation_row record;
    v_operation_id uuid;
    v_geometry jsonb;
    v_attributes jsonb;
    v_attributes_meta jsonb;
    v_class_name text;
    v_track_id text;
    v_temporal_role text;
    v_confidence double precision;
    v_lead_time double precision;
    v_frame_index integer;
    v_scene_reply jsonb;
    v_reply_data jsonb;
    v_request_digest text;
    v_idempotency_key text;
    v_track_reclassified boolean := false;
    v_deleted_children integer := 0;
    v_deleted_camera_members integer := 0;
    v_child_id uuid;
    v_camera_id uuid;
BEGIN
    IF jsonb_typeof(p_request) IS DISTINCT FROM 'object'
       OR p_request ->> 'schema' IS DISTINCT FROM 'aap-labeling-annotation-writes/v1'
       OR jsonb_typeof(p_request -> 'operation') IS DISTINCT FROM 'string' THEN
        RAISE EXCEPTION 'Invalid Labeling Annotation write request'
            USING ERRCODE = '22023';
    END IF;

    v_operation := p_request ->> 'operation';
    CASE v_operation
        WHEN 'create' THEN
            v_expected_keys := ARRAY[
                'actor_id', 'annotation_id', 'annotation_type', 'attributes',
                'class_name', 'confidence', 'geometry',
                'lead_time', 'operation', 'parent_annotation_id',
                'parent_prediction_id', 'project_id', 'schema',
                'task_id', 'tool_unit_id', 'track_id', 'video_segment_id'
            ]::text[];
        WHEN 'update' THEN
            v_expected_keys := ARRAY[
                'actor_id', 'annotation_id', 'expected_version', 'operation',
                'project_id', 'schema', 'task_id', 'track_id'
            ]::text[];
            FOREACH v_key IN ARRAY ARRAY[
                'attributes', 'attributes_meta', 'class_name', 'confidence',
                'geometry', 'is_hidden', 'is_locked', 'z_order'
            ]::text[] LOOP
                IF p_request ? v_key THEN
                    v_expected_keys := array_append(v_expected_keys, v_key);
                END IF;
            END LOOP;
        WHEN 'bind_scene_track_member' THEN
            v_expected_keys := ARRAY[
                'actor_id', 'annotation_id', 'expected_version', 'frame_index',
                'operation', 'project_id', 'scene_id', 'schema', 'task_id',
                'temporal_role'
            ]::text[];
        WHEN 'delete' THEN
            v_expected_keys := ARRAY[
                'actor_id', 'annotation_id', 'expected_version', 'operation',
                'project_id', 'schema', 'task_id'
            ]::text[];
        WHEN 'read_create_receipt' THEN
            v_expected_keys := ARRAY[
                'actor_id', 'idempotency_key', 'operation', 'project_id',
                'request_digest', 'schema', 'task_id'
            ]::text[];
        WHEN 'write_create_receipt' THEN
            v_expected_keys := ARRAY[
                'actor_id', 'idempotency_key', 'operation', 'operation_id', 'project_id',
                'request_digest', 'response_json', 'schema', 'task_id'
            ]::text[];
        ELSE
            RAISE EXCEPTION 'Invalid Labeling Annotation write operation'
                USING ERRCODE = '22023';
    END CASE;

    SELECT array_agg(key ORDER BY key) INTO v_keys
    FROM jsonb_object_keys(p_request) AS keys(key);
    SELECT array_agg(key ORDER BY key) INTO v_expected_keys
    FROM unnest(v_expected_keys) AS expected(key);
    IF v_keys IS DISTINCT FROM v_expected_keys THEN
        RAISE EXCEPTION 'Invalid Labeling Annotation write fields'
            USING ERRCODE = '22023';
    END IF;

    FOREACH v_key IN ARRAY ARRAY['task_id', 'project_id']::text[] LOOP
        IF jsonb_typeof(p_request -> v_key) IS DISTINCT FROM 'string' THEN
            RAISE EXCEPTION 'Invalid Labeling Annotation write identity'
                USING ERRCODE = '22023';
        END IF;
    END LOOP;
    v_task_id := (p_request ->> 'task_id')::uuid;
    v_project_id := (p_request ->> 'project_id')::uuid;
    IF jsonb_typeof(p_request -> 'actor_id') NOT IN ('string', 'null')
       OR (v_operation IN ('create', 'read_create_receipt', 'write_create_receipt')
           AND jsonb_typeof(p_request -> 'actor_id') IS DISTINCT FROM 'string') THEN
        RAISE EXCEPTION 'Invalid Annotation actor identity' USING ERRCODE = '22023';
    END IF;
    v_actor_id := (p_request ->> 'actor_id')::uuid;

    IF v_operation IN ('create', 'update', 'bind_scene_track_member', 'delete') THEN
        IF jsonb_typeof(p_request -> 'annotation_id') IS DISTINCT FROM 'string' THEN
            RAISE EXCEPTION 'Invalid Annotation identifier' USING ERRCODE = '22023';
        END IF;
        v_annotation_id := (p_request ->> 'annotation_id')::uuid;
        SELECT task.project_id INTO v_task_project_id
        FROM public.tasks AS task
        WHERE task.id = v_task_id
        FOR UPDATE;
        IF NOT FOUND THEN
            RAISE EXCEPTION USING ERRCODE = 'P0001',
                MESSAGE = 'aap_annotation_write_error',
                DETAIL = jsonb_build_object(
                    'status_code', 404, 'detail', 'Task not found'
                )::text;
        END IF;
        IF v_task_project_id IS DISTINCT FROM v_project_id THEN
            RAISE EXCEPTION USING ERRCODE = 'P0001',
                MESSAGE = 'aap_annotation_write_error',
                DETAIL = jsonb_build_object(
                    'status_code', 409, 'detail', jsonb_build_object(
                        'reason', 'task_target_changed'
                    )
                )::text;
        END IF;
    ELSE
        SELECT task.project_id INTO v_task_project_id
        FROM public.tasks AS task
        WHERE task.id = v_task_id;
        IF NOT FOUND THEN
            RAISE EXCEPTION USING ERRCODE = 'P0001',
                MESSAGE = 'aap_annotation_write_error',
                DETAIL = jsonb_build_object(
                    'status_code', 404, 'detail', 'Task not found'
                )::text;
        END IF;
        IF v_task_project_id IS DISTINCT FROM v_project_id THEN
            RAISE EXCEPTION USING ERRCODE = 'P0001',
                MESSAGE = 'aap_annotation_write_error',
                DETAIL = jsonb_build_object(
                    'status_code', 409, 'detail', jsonb_build_object(
                        'reason', 'task_target_changed'
                    )
                )::text;
        END IF;
    END IF;

    IF v_operation = 'create' THEN
        IF jsonb_typeof(p_request -> 'annotation_type') IS DISTINCT FROM 'string'
           OR jsonb_typeof(p_request -> 'tool_unit_id') IS DISTINCT FROM 'string'
           OR jsonb_typeof(p_request -> 'class_name') IS DISTINCT FROM 'string'
           OR jsonb_typeof(p_request -> 'geometry') IS DISTINCT FROM 'object'
           OR jsonb_typeof(p_request -> 'attributes') IS DISTINCT FROM 'object'
           OR jsonb_typeof(p_request -> 'confidence') NOT IN ('number', 'null')
           OR jsonb_typeof(p_request -> 'lead_time') NOT IN ('number', 'null')
           OR jsonb_typeof(p_request -> 'parent_prediction_id') NOT IN ('string', 'null')
           OR jsonb_typeof(p_request -> 'parent_annotation_id') NOT IN ('string', 'null')
           OR jsonb_typeof(p_request -> 'video_segment_id') NOT IN ('string', 'null')
           OR jsonb_typeof(p_request -> 'track_id') NOT IN ('string', 'null') THEN
            RAISE EXCEPTION 'Invalid Annotation create fields' USING ERRCODE = '22023';
        END IF;
        v_geometry := p_request -> 'geometry';
        v_attributes := p_request -> 'attributes';
        v_class_name := p_request ->> 'class_name';
        v_track_id := p_request ->> 'track_id';
        v_parent_prediction_id := (p_request ->> 'parent_prediction_id')::uuid;
        v_parent_annotation_id := (p_request ->> 'parent_annotation_id')::uuid;
        v_video_segment_id := (p_request ->> 'video_segment_id')::uuid;
        v_confidence := (p_request ->> 'confidence')::double precision;
        v_lead_time := (p_request ->> 'lead_time')::double precision;
        IF v_track_id IS NOT NULL
           AND (length(v_track_id) = 0 OR length(v_track_id) > 64) THEN
            RAISE EXCEPTION 'Invalid Annotation Scene Track identity' USING ERRCODE = '22023';
        END IF;
        IF v_parent_annotation_id IS NOT NULL THEN
            SELECT annotation.task_id, annotation.video_segment_id,
                   annotation.parent_annotation_id, annotation.is_active
            INTO v_parent
            FROM public.annotations AS annotation
            WHERE annotation.id = v_parent_annotation_id;
            IF NOT FOUND THEN
                RAISE EXCEPTION USING ERRCODE = 'P0001',
                    MESSAGE = 'aap_annotation_write_error',
                    DETAIL = jsonb_build_object(
                        'status_code', 400,
                        'detail', format('parent annotation %s not found or inactive', v_parent_annotation_id)
                    )::text;
            END IF;
            IF v_parent.is_active IS NOT TRUE THEN
                RAISE EXCEPTION USING ERRCODE = 'P0001',
                    MESSAGE = 'aap_annotation_write_error',
                    DETAIL = jsonb_build_object(
                        'status_code', 400,
                        'detail', format('parent annotation %s not found or inactive', v_parent_annotation_id)
                    )::text;
            END IF;
            IF v_parent.task_id IS DISTINCT FROM v_task_id THEN
                RAISE EXCEPTION USING ERRCODE = 'P0001',
                    MESSAGE = 'aap_annotation_write_error',
                    DETAIL = jsonb_build_object(
                        'status_code', 400,
                        'detail', 'parent annotation must belong to the same task (parent-child is frame-internal)'
                    )::text;
            END IF;
            IF v_parent.video_segment_id IS DISTINCT FROM v_video_segment_id THEN
                RAISE EXCEPTION USING ERRCODE = 'P0001',
                    MESSAGE = 'aap_annotation_write_error',
                    DETAIL = jsonb_build_object(
                        'status_code', 400,
                        'detail', 'parent annotation must belong to the same video segment'
                    )::text;
            END IF;
            IF v_parent.parent_annotation_id IS NOT NULL THEN
                RAISE EXCEPTION USING ERRCODE = 'P0001',
                    MESSAGE = 'aap_annotation_write_error',
                    DETAIL = jsonb_build_object(
                        'status_code', 400,
                        'detail', 'parent-child nesting is limited to one level'
                    )::text;
            END IF;
        END IF;

        INSERT INTO public.annotations (
            id, task_id, project_id, video_segment_id, user_id, source,
            annotation_type, tool_unit_id, class_name, geometry, confidence,
            parent_prediction_id, parent_annotation_id, track_id, scene_track_id,
            temporal_role, lead_time, was_cancelled, ground_truth, is_active,
            attributes, attributes_meta, z_order, is_locked, is_hidden, version
        ) VALUES (
            v_annotation_id, v_task_id, v_project_id, v_video_segment_id, v_actor_id,
            CASE WHEN v_parent_prediction_id IS NOT NULL THEN 'prediction_based' ELSE 'manual' END,
            COALESCE(NULLIF(v_geometry ->> 'type', ''), p_request ->> 'annotation_type'),
            p_request ->> 'tool_unit_id', v_class_name, v_geometry, v_confidence,
            v_parent_prediction_id, v_parent_annotation_id, v_track_id, NULL,
            CASE WHEN v_track_id IS NOT NULL
                      AND (v_geometry ->> 'type') IN ('box_3d', 'bbox', 'rotated_bbox', 'polygon', 'multi_polygon', 'keypoint')
                 THEN 'keyframe' ELSE 'sample' END,
            v_lead_time, false, false, true, v_attributes, '{}'::jsonb,
            0, false, false, 1
        );

        v_reply_data := jsonb_build_object(
            'mutation', jsonb_build_object(
                'annotation_id', v_annotation_id, 'version', 1, 'changed', true,
                'deleted_children', 0, 'deleted_camera_members', 0
            ),
            'receipt', NULL
        );
    ELSIF v_operation = 'update' THEN
        IF jsonb_typeof(p_request -> 'expected_version') IS DISTINCT FROM 'number'
           OR p_request ->> 'expected_version' !~ '^[1-9][0-9]*$'
           OR jsonb_typeof(p_request -> 'track_id') NOT IN ('string', 'null') THEN
            RAISE EXCEPTION 'Invalid Annotation update fence' USING ERRCODE = '22023';
        END IF;
        v_expected_version := (p_request ->> 'expected_version')::integer;
        SELECT annotation.class_name, annotation.geometry, annotation.id, annotation.is_active, annotation.is_locked, annotation.project_id, annotation.scene_track_id, annotation.sensor_role, annotation.task_id, annotation.temporal_role, annotation.track_id, annotation.version INTO v_annotation
        FROM public.annotations AS annotation
        WHERE annotation.id = v_annotation_id
        FOR UPDATE;
        IF NOT FOUND THEN
            RAISE EXCEPTION USING ERRCODE = 'P0001',
                MESSAGE = 'aap_annotation_write_error',
                DETAIL = jsonb_build_object('status_code', 404, 'detail', 'Annotation not found')::text;
        END IF;
        IF v_annotation.task_id IS DISTINCT FROM v_task_id
           OR (v_annotation.project_id IS NOT NULL
               AND v_annotation.project_id IS DISTINCT FROM v_project_id)
           OR v_annotation.is_active IS NOT TRUE THEN
            RAISE EXCEPTION USING ERRCODE = 'P0001',
                MESSAGE = 'aap_annotation_write_error',
                DETAIL = jsonb_build_object('status_code', 404, 'detail', 'Annotation not found')::text;
        END IF;
        IF v_annotation.sensor_role IS NOT NULL THEN
            RAISE EXCEPTION USING ERRCODE = 'P0001',
                MESSAGE = 'aap_annotation_write_error',
                DETAIL = jsonb_build_object(
                    'status_code', 422,
                    'detail', 'camera members must be edited through the point-cloud camera member API'
                )::text;
        END IF;
        IF v_annotation.version IS DISTINCT FROM v_expected_version THEN
            RAISE EXCEPTION USING ERRCODE = 'P0001',
                MESSAGE = 'aap_annotation_write_error',
                DETAIL = jsonb_build_object(
                    'status_code', 409, 'detail', jsonb_build_object(
                        'reason', 'version_mismatch', 'current_version', v_annotation.version
                    )
                )::text;
        END IF;
        IF p_request ? 'geometry'
           AND jsonb_typeof(p_request -> 'geometry') NOT IN ('object', 'null') THEN
            RAISE EXCEPTION 'Invalid Annotation geometry patch' USING ERRCODE = '22023';
        END IF;
        IF p_request ? 'geometry'
           AND jsonb_typeof(p_request -> 'geometry') = 'object'
           AND v_annotation.is_locked THEN
            RAISE EXCEPTION USING ERRCODE = 'P0001',
                MESSAGE = 'aap_annotation_write_error',
                DETAIL = jsonb_build_object(
                    'status_code', 409,
                    'detail', jsonb_build_object('reason', 'annotation_locked')
                )::text;
        END IF;
        IF p_request ? 'class_name'
           AND jsonb_typeof(p_request -> 'class_name') NOT IN ('string', 'null')
           OR p_request ? 'confidence'
           AND jsonb_typeof(p_request -> 'confidence') NOT IN ('number', 'null')
           OR p_request ? 'attributes'
           AND jsonb_typeof(p_request -> 'attributes') NOT IN ('object', 'null')
           OR p_request ? 'attributes_meta'
           AND jsonb_typeof(p_request -> 'attributes_meta') NOT IN ('object', 'null')
           OR p_request ? 'z_order'
           AND (jsonb_typeof(p_request -> 'z_order') NOT IN ('number', 'null')
                OR (p_request ->> 'z_order') IS NOT NULL AND p_request ->> 'z_order' !~ '^-?[0-9]+$')
           OR p_request ? 'is_locked'
           AND jsonb_typeof(p_request -> 'is_locked') NOT IN ('boolean', 'null')
           OR p_request ? 'is_hidden'
           AND jsonb_typeof(p_request -> 'is_hidden') NOT IN ('boolean', 'null') THEN
            RAISE EXCEPTION 'Invalid Annotation update fields' USING ERRCODE = '22023';
        END IF;

        v_geometry := CASE WHEN jsonb_typeof(p_request -> 'geometry') = 'object'
            THEN p_request -> 'geometry' ELSE NULL END;
        v_class_name := CASE WHEN jsonb_typeof(p_request -> 'class_name') = 'string'
            THEN p_request ->> 'class_name' ELSE NULL END;
        v_track_id := p_request ->> 'track_id';
        IF v_annotation.scene_track_id IS NOT NULL
           AND v_class_name IS NOT NULL
           AND v_class_name IS DISTINCT FROM v_annotation.class_name THEN
            v_scene_reply := yoao_labeling_v1.scene_track_domain_command(
                jsonb_build_object(
                    'schema', 'aap-labeling-scene-track-domain/v1',
                    'action', 'reclassify',
                    'annotation_id', v_annotation.id,
                    'scene_track_id', v_annotation.scene_track_id,
                    'track_id', v_annotation.track_id,
                    'expected_class_name', v_annotation.class_name,
                    'class_name', v_class_name
                )
            );
            IF v_scene_reply ->> 'schema' IS DISTINCT FROM 'aap-labeling-scene-track-domain/v1'
               OR v_scene_reply ->> 'action' IS DISTINCT FROM 'reclassify'
               OR v_scene_reply -> 'ok' IS DISTINCT FROM 'true'::jsonb THEN
                RAISE EXCEPTION USING ERRCODE = 'P0001',
                    MESSAGE = 'aap_annotation_write_error',
                    DETAIL = jsonb_build_object(
                        'status_code', 409,
                        'detail', jsonb_build_object(
                            'reason', COALESCE(v_scene_reply #>> '{error,code}', 'scene_track_unavailable'),
                            'message', COALESCE(v_scene_reply #>> '{error,message}', 'Scene Track operation failed')
                        )
                    )::text;
            END IF;
            v_track_reclassified := true;
        END IF;

        v_temporal_role := v_annotation.temporal_role;
        IF v_annotation.scene_track_id IS NOT NULL
           AND v_geometry IS NOT NULL THEN
            v_temporal_role := 'keyframe';
        END IF;

        UPDATE public.annotations AS annotation
        SET geometry = COALESCE(v_geometry, annotation.geometry),
            annotation_type = CASE WHEN v_geometry IS NOT NULL
                THEN COALESCE(NULLIF(v_geometry ->> 'type', ''), '')
                ELSE annotation.annotation_type END,
            class_name = COALESCE(v_class_name, annotation.class_name),
            confidence = CASE WHEN jsonb_typeof(p_request -> 'confidence') = 'number'
                THEN (p_request ->> 'confidence')::double precision
                ELSE annotation.confidence END,
            attributes = CASE WHEN jsonb_typeof(p_request -> 'attributes') = 'object'
                THEN p_request -> 'attributes' ELSE annotation.attributes END,
            attributes_meta = CASE WHEN jsonb_typeof(p_request -> 'attributes_meta') = 'object'
                THEN p_request -> 'attributes_meta' ELSE annotation.attributes_meta END,
            z_order = CASE WHEN jsonb_typeof(p_request -> 'z_order') = 'number'
                THEN (p_request ->> 'z_order')::integer ELSE annotation.z_order END,
            is_locked = CASE WHEN jsonb_typeof(p_request -> 'is_locked') = 'boolean'
                THEN (p_request ->> 'is_locked')::boolean ELSE annotation.is_locked END,
            is_hidden = CASE WHEN jsonb_typeof(p_request -> 'is_hidden') = 'boolean'
                THEN (p_request ->> 'is_hidden')::boolean ELSE annotation.is_hidden END,
            track_id = CASE WHEN v_geometry IS NOT NULL
                THEN v_track_id ELSE annotation.track_id END,
            temporal_role = v_temporal_role,
            version = annotation.version + 1,
            updated_at = transaction_timestamp()
        WHERE annotation.id = v_annotation.id
        RETURNING annotation.class_name, annotation.geometry, annotation.id, annotation.is_active, annotation.is_locked, annotation.project_id, annotation.scene_track_id, annotation.sensor_role, annotation.task_id, annotation.temporal_role, annotation.track_id, annotation.version INTO v_annotation;

        IF v_annotation.scene_track_id IS NOT NULL
           AND NOT v_track_reclassified THEN
            v_scene_reply := yoao_labeling_v1.scene_track_domain_command(
                jsonb_build_object(
                    'schema', 'aap-labeling-scene-track-domain/v1',
                    'action', 'touch',
                    'annotation_id', v_annotation.id,
                    'scene_track_id', v_annotation.scene_track_id,
                    'track_id', v_annotation.track_id,
                    'class_name', v_annotation.class_name
                )
            );
            IF v_scene_reply ->> 'schema' IS DISTINCT FROM 'aap-labeling-scene-track-domain/v1'
               OR v_scene_reply ->> 'action' IS DISTINCT FROM 'touch'
               OR v_scene_reply -> 'ok' IS DISTINCT FROM 'true'::jsonb THEN
                RAISE EXCEPTION USING ERRCODE = 'P0001',
                    MESSAGE = 'aap_annotation_write_error',
                    DETAIL = jsonb_build_object(
                        'status_code', 409,
                        'detail', jsonb_build_object(
                            'reason', COALESCE(v_scene_reply #>> '{error,code}', 'scene_track_unavailable'),
                            'message', COALESCE(v_scene_reply #>> '{error,message}', 'Scene Track operation failed')
                        )
                    )::text;
            END IF;
        END IF;

        v_reply_data := jsonb_build_object(
            'mutation', jsonb_build_object(
                'annotation_id', v_annotation.id,
                'version', v_annotation.version,
                'changed', true,
                'deleted_children', 0,
                'deleted_camera_members', 0
            ),
            'receipt', NULL
        );
    ELSIF v_operation = 'bind_scene_track_member' THEN
        IF jsonb_typeof(p_request -> 'expected_version') IS DISTINCT FROM 'number'
           OR p_request ->> 'expected_version' !~ '^[1-9][0-9]*$'
           OR jsonb_typeof(p_request -> 'scene_id') IS DISTINCT FROM 'string'
           OR jsonb_typeof(p_request -> 'frame_index') IS DISTINCT FROM 'number'
           OR p_request ->> 'frame_index' !~ '^[0-9]+$'
           OR jsonb_typeof(p_request -> 'temporal_role') IS DISTINCT FROM 'string'
           OR p_request ->> 'temporal_role' NOT IN ('keyframe', 'derived', 'sample') THEN
            RAISE EXCEPTION 'Invalid Annotation Scene Track binding' USING ERRCODE = '22023';
        END IF;
        v_expected_version := (p_request ->> 'expected_version')::integer;
        v_scene_id := (p_request ->> 'scene_id')::uuid;
        v_frame_index := (p_request ->> 'frame_index')::integer;
        SELECT annotation.class_name, annotation.geometry, annotation.id, annotation.is_active, annotation.is_locked, annotation.project_id, annotation.scene_track_id, annotation.sensor_role, annotation.task_id, annotation.temporal_role, annotation.track_id, annotation.version INTO v_annotation
        FROM public.annotations AS annotation
        WHERE annotation.id = v_annotation_id
        FOR UPDATE;
        IF NOT FOUND THEN
            RAISE EXCEPTION USING ERRCODE = 'P0001',
                MESSAGE = 'aap_annotation_write_error',
                DETAIL = jsonb_build_object('status_code', 404, 'detail', 'Annotation not found')::text;
        END IF;
        IF v_annotation.task_id IS DISTINCT FROM v_task_id
           OR (v_annotation.project_id IS NOT NULL
               AND v_annotation.project_id IS DISTINCT FROM v_project_id)
           OR v_annotation.is_active IS NOT TRUE THEN
            RAISE EXCEPTION USING ERRCODE = 'P0001',
                MESSAGE = 'aap_annotation_write_error',
                DETAIL = jsonb_build_object('status_code', 409, 'detail', jsonb_build_object(
                    'reason', 'annotation_target_changed'
                ))::text;
        END IF;
        IF v_annotation.version IS DISTINCT FROM v_expected_version THEN
            RAISE EXCEPTION USING ERRCODE = 'P0001',
                MESSAGE = 'aap_annotation_write_error',
                DETAIL = jsonb_build_object('status_code', 409, 'detail', jsonb_build_object(
                    'reason', 'version_mismatch', 'current_version', v_annotation.version
                ))::text;
        END IF;
        IF v_annotation.sensor_role IS NOT NULL
           OR v_annotation.scene_track_id IS NOT NULL
           OR (v_annotation.geometry ->> 'type') IS NULL
           OR (v_annotation.geometry ->> 'type') NOT IN ('box_3d', 'bbox', 'rotated_bbox', 'polygon', 'multi_polygon', 'keypoint')
           OR v_annotation.track_id IS NULL THEN
            RAISE EXCEPTION USING ERRCODE = 'P0001',
                MESSAGE = 'aap_annotation_write_error',
                DETAIL = jsonb_build_object('status_code', 409, 'detail', jsonb_build_object(
                    'reason', 'annotation_target_changed'
                ))::text;
        END IF;
        v_scene_reply := yoao_labeling_v1.scene_track_domain_command(
            jsonb_build_object(
                'schema', 'aap-labeling-scene-track-domain/v1',
                'action', 'ensure',
                'project_id', v_project_id,
                'scene_id', v_scene_id,
                'track_id', v_annotation.track_id,
                'class_name', v_annotation.class_name,
                'frames', jsonb_build_array(v_frame_index),
                'actor_id', v_actor_id,
                'interval_source', 'manual',
                'member_change', true
            )
        );
        IF v_scene_reply ->> 'schema' IS DISTINCT FROM 'aap-labeling-scene-track-domain/v1'
           OR v_scene_reply ->> 'action' IS DISTINCT FROM 'ensure'
           OR v_scene_reply -> 'ok' IS DISTINCT FROM 'true'::jsonb
           OR jsonb_typeof(v_scene_reply #> '{data,track,id}') IS DISTINCT FROM 'string' THEN
            RAISE EXCEPTION USING ERRCODE = 'P0001',
                MESSAGE = 'aap_annotation_write_error',
                DETAIL = jsonb_build_object(
                    'status_code', 409,
                    'detail', jsonb_build_object(
                        'reason', COALESCE(v_scene_reply #>> '{error,code}', 'scene_track_unavailable'),
                        'message', COALESCE(v_scene_reply #>> '{error,message}', 'Scene Track operation failed')
                    )
                )::text;
        END IF;
        v_scene_track_id := (v_scene_reply #>> '{data,track,id}')::uuid;
        IF EXISTS (
            SELECT 1
            FROM public.annotations AS existing
            WHERE existing.task_id = v_task_id
              AND (
                  existing.scene_track_id = v_scene_track_id
                  OR existing.track_id = v_annotation.track_id
              )
              AND existing.sensor_role IS NULL
              AND existing.is_active IS TRUE
              AND existing.was_cancelled IS FALSE
              AND existing.id <> v_annotation.id
        ) THEN
            RAISE EXCEPTION USING ERRCODE = 'P0001',
                MESSAGE = 'aap_annotation_write_error',
                DETAIL = jsonb_build_object(
                    'status_code', 409,
                    'detail', jsonb_build_object(
                        'reason', 'track_duplicate_frame',
                        'message', 'Scene Track already has an active member on this frame'
                    )
                )::text;
        END IF;
        UPDATE public.annotations AS annotation
        SET scene_track_id = v_scene_track_id,
            temporal_role = p_request ->> 'temporal_role',
            updated_at = transaction_timestamp()
        WHERE annotation.id = v_annotation.id
        RETURNING annotation.class_name, annotation.geometry, annotation.id, annotation.is_active, annotation.is_locked, annotation.project_id, annotation.scene_track_id, annotation.sensor_role, annotation.task_id, annotation.temporal_role, annotation.track_id, annotation.version INTO v_annotation;
        v_reply_data := jsonb_build_object(
            'mutation', jsonb_build_object(
                'annotation_id', v_annotation.id,
                'version', v_annotation.version,
                'changed', true,
                'deleted_children', 0,
                'deleted_camera_members', 0
            ),
            'receipt', NULL
        );
    ELSIF v_operation = 'delete' THEN
        IF jsonb_typeof(p_request -> 'expected_version') IS DISTINCT FROM 'number'
           OR p_request ->> 'expected_version' !~ '^[1-9][0-9]*$' THEN
            RAISE EXCEPTION 'Invalid Annotation delete fence' USING ERRCODE = '22023';
        END IF;
        v_expected_version := (p_request ->> 'expected_version')::integer;
        SELECT annotation.class_name, annotation.geometry, annotation.id, annotation.is_active, annotation.is_locked, annotation.project_id, annotation.scene_track_id, annotation.sensor_role, annotation.task_id, annotation.temporal_role, annotation.track_id, annotation.version INTO v_annotation
        FROM public.annotations AS annotation
        WHERE annotation.id = v_annotation_id
        FOR UPDATE;
        IF NOT FOUND THEN
            v_reply_data := jsonb_build_object(
                'mutation', jsonb_build_object(
                    'annotation_id', v_annotation_id, 'version', 0, 'changed', false,
                    'deleted_children', 0, 'deleted_camera_members', 0
                ),
                'receipt', NULL
            );
        ELSIF v_annotation.task_id IS DISTINCT FROM v_task_id
           OR (v_annotation.project_id IS NOT NULL
               AND v_annotation.project_id IS DISTINCT FROM v_project_id) THEN
            v_reply_data := jsonb_build_object(
                'mutation', jsonb_build_object(
                    'annotation_id', v_annotation_id, 'version', 0, 'changed', false,
                    'deleted_children', 0, 'deleted_camera_members', 0
                ),
                'receipt', NULL
            );
        ELSE
            IF v_annotation.version IS DISTINCT FROM v_expected_version THEN
                RAISE EXCEPTION USING ERRCODE = 'P0001',
                    MESSAGE = 'aap_annotation_write_error',
                    DETAIL = jsonb_build_object(
                        'status_code', 409, 'detail', jsonb_build_object(
                            'reason', 'version_mismatch', 'current_version', v_annotation.version
                        )
                    )::text;
            END IF;
            IF v_annotation.sensor_role IS NOT NULL THEN
                RAISE EXCEPTION USING ERRCODE = 'P0001',
                    MESSAGE = 'aap_annotation_write_error',
                    DETAIL = jsonb_build_object(
                        'status_code', 422,
                        'detail', 'camera members must be deleted through the point-cloud camera member API'
                    )::text;
            END IF;
            IF v_annotation.is_locked THEN
                RAISE EXCEPTION USING ERRCODE = 'P0001',
                    MESSAGE = 'aap_annotation_write_error',
                    DETAIL = jsonb_build_object(
                        'status_code', 409,
                        'detail', jsonb_build_object('reason', 'annotation_locked')
                    )::text;
            END IF;
            UPDATE public.annotations AS annotation
            SET is_active = false,
                version = annotation.version + 1,
                updated_at = transaction_timestamp()
            WHERE annotation.id = v_annotation.id
            RETURNING annotation.class_name, annotation.geometry, annotation.id, annotation.is_active, annotation.is_locked, annotation.project_id, annotation.scene_track_id, annotation.sensor_role, annotation.task_id, annotation.temporal_role, annotation.track_id, annotation.version INTO v_annotation;

            IF v_annotation.scene_track_id IS NOT NULL THEN
                v_scene_reply := yoao_labeling_v1.scene_track_domain_command(
                    jsonb_build_object(
                        'schema', 'aap-labeling-scene-track-domain/v1',
                        'action', 'touch',
                        'annotation_id', v_annotation.id,
                        'scene_track_id', v_annotation.scene_track_id,
                        'track_id', v_annotation.track_id,
                        'class_name', v_annotation.class_name
                    )
                );
                IF v_scene_reply ->> 'schema' IS DISTINCT FROM 'aap-labeling-scene-track-domain/v1'
                   OR v_scene_reply ->> 'action' IS DISTINCT FROM 'touch'
                   OR v_scene_reply -> 'ok' IS DISTINCT FROM 'true'::jsonb THEN
                    RAISE EXCEPTION USING ERRCODE = 'P0001',
                        MESSAGE = 'aap_annotation_write_error',
                        DETAIL = jsonb_build_object(
                            'status_code', 409,
                            'detail', jsonb_build_object(
                                'reason', COALESCE(v_scene_reply #>> '{error,code}', 'scene_track_unavailable'),
                                'message', COALESCE(v_scene_reply #>> '{error,message}', 'Scene Track operation failed')
                            )
                        )::text;
                END IF;
                FOR v_camera_id IN
                    SELECT camera.id
                    FROM public.annotations AS camera
                    WHERE camera.task_id = v_task_id
                      AND camera.scene_track_id = v_annotation.scene_track_id
                      AND camera.sensor_role IS NOT NULL
                      AND camera.is_active
                      AND NOT camera.was_cancelled
                    ORDER BY camera.id
                    FOR UPDATE
                LOOP
                    UPDATE public.annotations AS camera
                    SET is_active = false,
                        version = camera.version + 1,
                        updated_at = transaction_timestamp()
                    WHERE camera.id = v_camera_id;
                    v_deleted_camera_members := v_deleted_camera_members + 1;
                END LOOP;
            END IF;

            FOR v_child_id IN
                SELECT child.id
                FROM public.annotations AS child
                WHERE child.parent_annotation_id = v_annotation_id
                  AND child.is_active
                ORDER BY child.id
                FOR UPDATE
            LOOP
                UPDATE public.annotations AS child
                SET is_active = false,
                    version = child.version + 1,
                    updated_at = transaction_timestamp()
                WHERE child.id = v_child_id;
                v_deleted_children := v_deleted_children + 1;
            END LOOP;
            v_reply_data := jsonb_build_object(
                'mutation', jsonb_build_object(
                    'annotation_id', v_annotation.id,
                    'version', v_annotation.version,
                    'changed', true,
                    'deleted_children', v_deleted_children,
                    'deleted_camera_members', v_deleted_camera_members
                ),
                'receipt', NULL
            );
        END IF;
    ELSE
        IF jsonb_typeof(p_request -> 'idempotency_key') IS DISTINCT FROM 'string'
           OR length(p_request ->> 'idempotency_key') NOT BETWEEN 1 AND 128
           OR jsonb_typeof(p_request -> 'request_digest') IS DISTINCT FROM 'string'
           OR p_request ->> 'request_digest' !~ '^[0-9a-f]{64}$' THEN
            RAISE EXCEPTION 'Invalid Annotation create receipt fields' USING ERRCODE = '22023';
        END IF;
        v_idempotency_key := p_request ->> 'idempotency_key';
        v_request_digest := p_request ->> 'request_digest';
        IF v_operation = 'write_create_receipt'
           AND (jsonb_typeof(p_request -> 'response_json') IS DISTINCT FROM 'object'
                OR jsonb_typeof(p_request -> 'operation_id') IS DISTINCT FROM 'string') THEN
            RAISE EXCEPTION 'Invalid Annotation create receipt response' USING ERRCODE = '22023';
        END IF;
        IF v_operation = 'write_create_receipt' THEN
            v_operation_id := (p_request ->> 'operation_id')::uuid;
        END IF;
        SELECT operation.id, operation.kind, operation.request_digest, operation.response_json
        INTO v_operation_row
        FROM public.annotation_operations AS operation
        WHERE operation.task_id = v_task_id
          AND operation.actor_id = v_actor_id
          AND operation.idempotency_key = v_idempotency_key;
        IF v_operation = 'read_create_receipt' THEN
            IF NOT FOUND THEN
                v_reply_data := jsonb_build_object(
                    'mutation', NULL,
                    'receipt', jsonb_build_object('found', false, 'response_json', NULL)
                );
            ELSIF v_operation_row.kind IS DISTINCT FROM 'create_annotation'
               OR v_operation_row.request_digest IS DISTINCT FROM v_request_digest THEN
                RAISE EXCEPTION USING ERRCODE = 'P0001',
                    MESSAGE = 'aap_annotation_write_error',
                    DETAIL = jsonb_build_object(
                        'status_code', 409,
                        'detail', jsonb_build_object(
                            'reason', 'idempotency_conflict',
                            'message', 'idempotency key was already used with another request',
                            'operation_id', v_operation_row.id
                        )
                    )::text;
            ELSE
                v_reply_data := jsonb_build_object(
                    'mutation', NULL,
                    'receipt', jsonb_build_object(
                        'found', true, 'response_json', v_operation_row.response_json
                    )
                );
            END IF;
        ELSE
            IF FOUND THEN
                RAISE EXCEPTION USING ERRCODE = 'P0001',
                    MESSAGE = 'aap_annotation_write_error',
                    DETAIL = jsonb_build_object(
                        'status_code', 409,
                        'detail', jsonb_build_object(
                            'reason', 'idempotency_conflict',
                            'message', 'idempotency key was already used with another request',
                            'operation_id', v_operation_row.id
                        )
                    )::text;
            END IF;
            INSERT INTO public.annotation_operations (
                id, task_id, actor_id, kind, idempotency_key, request_digest,
                scope_fingerprint, source_versions, result_versions, report,
                status, response_json
            ) VALUES (
                v_operation_id, v_task_id, v_actor_id, 'create_annotation',
                v_idempotency_key, v_request_digest, v_request_digest,
                '{}'::jsonb, '{}'::jsonb, '{}'::jsonb, 'committed',
                p_request -> 'response_json'
            );
            v_reply_data := jsonb_build_object(
                'mutation', NULL,
                'receipt', jsonb_build_object('found', true, 'response_json', NULL)
            );
        END IF;
    END IF;

    RETURN jsonb_build_object(
        'schema', 'aap-labeling-annotation-writes/v1',
        'ok', true,
        'request', p_request,
        'data', v_reply_data
    );
END
$function$
;
-- aap-statement-break
CREATE OR REPLACE FUNCTION yoao_labeling_v1.scene_read_query(p_request jsonb)
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'pg_catalog', 'pg_temp'
 SET "TimeZone" TO 'UTC'
AS $function$
DECLARE
    v_action text := p_request ->> 'action';
    v_project_id uuid;
    v_scene_id uuid;
    v_track_id text;
    v_primary_item_id uuid;
    v_data_frames jsonb;
    v_track_pk uuid;
    v_track_project_id uuid;
    v_track_scene_id uuid;
    v_track_class_name text;
    v_track_presence_mode text;
    v_track_attributes jsonb;
    v_track_attributes_meta jsonb;
    v_track_revision integer;
    v_track_retired_at timestamptz;
    v_track_updated_at timestamptz;
    v_track_found boolean := false;
    v_required_keys text[];
    v_required_key_count integer;
    v_element jsonb;
    v_text text;
    v_limit integer;
    v_limit_numeric numeric;
    v_data jsonb := pg_catalog.jsonb_build_object(
        'primary_item_id', NULL,
        'frames', '[]'::jsonb,
        'frame_tasks', '[]'::jsonb,
        'timeline_tasks', '[]'::jsonb,
        'annotation_summaries', '[]'::jsonb,
        'track', NULL,
        'tracks', '[]'::jsonb,
        'track_cache', NULL,
        'camera_members', '[]'::jsonb,
        'intervals', '[]'::jsonb,
        'members', '[]'::jsonb,
        'candidate_counts', '[]'::jsonb,
        'window_tracks', '[]'::jsonb
    );
BEGIN
    IF p_request IS NULL OR pg_catalog.jsonb_typeof(p_request) <> 'object'
       OR pg_catalog.jsonb_typeof(p_request -> 'schema') <> 'string'
       OR p_request ->> 'schema' <> 'aap-labeling-scene-read/v1'
       OR pg_catalog.jsonb_typeof(p_request -> 'action') <> 'string'
       OR v_action IS NULL THEN
        RAISE EXCEPTION 'invalid Labeling scene read request' USING ERRCODE = '22023';
    END IF;

    CASE v_action
        WHEN 'resolve_primary_link' THEN
            v_required_keys := ARRAY['schema', 'action', 'task_id'];
            v_required_key_count := 3;
        WHEN 'resolve_task_frames' THEN
            v_required_keys := ARRAY['schema', 'action', 'task_ids'];
            v_required_key_count := 3;
        WHEN 'scene_frame_tasks' THEN
            v_required_keys := ARRAY['schema', 'action', 'scene_id'];
            v_required_key_count := 3;
        WHEN 'timeline_tasks' THEN
            v_required_keys := ARRAY['schema', 'action', 'project_id', 'item_ids'];
            v_required_key_count := 4;
        WHEN 'timeline_annotation_summaries' THEN
            v_required_keys := ARRAY['schema', 'action', 'task_ids', 'track_id'];
            v_required_key_count := 4;
        WHEN 'timeline_window_tracks' THEN
            v_required_keys := ARRAY['schema', 'action', 'task_ids'];
            v_required_key_count := 3;
        WHEN 'load_command_track', 'load_track_detail', 'load_timeline_track' THEN
            v_required_keys := ARRAY['schema', 'action', 'project_id', 'scene_id', 'track_id'];
            v_required_key_count := 5;
        WHEN 'load_scene_camera_cache' THEN
            v_required_keys := ARRAY['schema', 'action', 'scene_track_id', 'annotation_ids'];
            v_required_key_count := 4;
        WHEN 'load_scene_diagnostics' THEN
            v_required_keys := ARRAY['schema', 'action', 'project_id', 'scene_id'];
            v_required_key_count := 4;
        WHEN 'load_scene_track_cache' THEN
            v_required_keys := ARRAY['schema', 'action', 'scene_track_id'];
            v_required_key_count := 3;
        WHEN 'read_track_members', 'lock_track_members' THEN
            v_required_keys := ARRAY['schema', 'action', 'project_id', 'track_ids', 'limit'];
            v_required_key_count := 5;
        WHEN 'candidate_track_counts' THEN
            v_required_keys := ARRAY[
                'schema', 'action', 'project_id', 'task_ids', 'class_name',
                'exclude_track_id', 'limit'
            ];
            v_required_key_count := 7;
        ELSE
            RAISE EXCEPTION 'invalid Labeling scene read request' USING ERRCODE = '22023';
    END CASE;
    IF (SELECT pg_catalog.count(*) FROM pg_catalog.jsonb_object_keys(p_request) AS object_keys(key)) <> v_required_key_count
       OR NOT (p_request ?& v_required_keys) THEN
        RAISE EXCEPTION 'invalid Labeling scene read request' USING ERRCODE = '22023';
    END IF;

    CASE v_action
        WHEN 'resolve_primary_link' THEN
            IF pg_catalog.jsonb_typeof(p_request -> 'task_id') <> 'string' THEN
                RAISE EXCEPTION 'invalid Labeling scene read request' USING ERRCODE = '22023';
            END IF;
            PERFORM (p_request ->> 'task_id')::uuid;
        WHEN 'resolve_task_frames', 'timeline_window_tracks' THEN
            IF pg_catalog.jsonb_typeof(p_request -> 'task_ids') <> 'array' THEN
                RAISE EXCEPTION 'invalid Labeling scene read request' USING ERRCODE = '22023';
            END IF;
            FOR v_element IN
                SELECT value FROM pg_catalog.jsonb_array_elements(p_request -> 'task_ids') AS input_values(value)
            LOOP
                IF pg_catalog.jsonb_typeof(v_element) <> 'string' THEN
                    RAISE EXCEPTION 'invalid Labeling scene read request' USING ERRCODE = '22023';
                END IF;
                PERFORM (v_element #>> '{}')::uuid;
            END LOOP;
        WHEN 'scene_frame_tasks' THEN
            IF pg_catalog.jsonb_typeof(p_request -> 'scene_id') <> 'string' THEN
                RAISE EXCEPTION 'invalid Labeling scene read request' USING ERRCODE = '22023';
            END IF;
            PERFORM (p_request ->> 'scene_id')::uuid;
        WHEN 'timeline_tasks' THEN
            IF pg_catalog.jsonb_typeof(p_request -> 'project_id') <> 'string'
               OR pg_catalog.jsonb_typeof(p_request -> 'item_ids') <> 'array' THEN
                RAISE EXCEPTION 'invalid Labeling scene read request' USING ERRCODE = '22023';
            END IF;
            PERFORM (p_request ->> 'project_id')::uuid;
            FOR v_element IN
                SELECT value FROM pg_catalog.jsonb_array_elements(p_request -> 'item_ids') AS input_values(value)
            LOOP
                IF pg_catalog.jsonb_typeof(v_element) <> 'string' THEN
                    RAISE EXCEPTION 'invalid Labeling scene read request' USING ERRCODE = '22023';
                END IF;
                PERFORM (v_element #>> '{}')::uuid;
            END LOOP;
        WHEN 'timeline_annotation_summaries' THEN
            IF pg_catalog.jsonb_typeof(p_request -> 'task_ids') <> 'array'
               OR pg_catalog.jsonb_typeof(p_request -> 'track_id') NOT IN ('string', 'null') THEN
                RAISE EXCEPTION 'invalid Labeling scene read request' USING ERRCODE = '22023';
            END IF;
            FOR v_element IN
                SELECT value FROM pg_catalog.jsonb_array_elements(p_request -> 'task_ids') AS input_values(value)
            LOOP
                IF pg_catalog.jsonb_typeof(v_element) <> 'string' THEN
                    RAISE EXCEPTION 'invalid Labeling scene read request' USING ERRCODE = '22023';
                END IF;
                PERFORM (v_element #>> '{}')::uuid;
            END LOOP;
        WHEN 'load_command_track', 'load_track_detail', 'load_timeline_track' THEN
            IF pg_catalog.jsonb_typeof(p_request -> 'project_id') <> 'string'
               OR pg_catalog.jsonb_typeof(p_request -> 'scene_id') <> 'string'
               OR pg_catalog.jsonb_typeof(p_request -> 'track_id') <> 'string'
               OR pg_catalog.char_length(p_request ->> 'track_id') NOT BETWEEN 1 AND 64 THEN
                RAISE EXCEPTION 'invalid Labeling scene read request' USING ERRCODE = '22023';
            END IF;
            PERFORM (p_request ->> 'project_id')::uuid;
            PERFORM (p_request ->> 'scene_id')::uuid;
        WHEN 'load_scene_diagnostics' THEN
            IF pg_catalog.jsonb_typeof(p_request -> 'project_id') <> 'string'
               OR pg_catalog.jsonb_typeof(p_request -> 'scene_id') <> 'string' THEN
                RAISE EXCEPTION 'invalid Labeling scene read request' USING ERRCODE = '22023';
            END IF;
            PERFORM (p_request ->> 'project_id')::uuid;
            PERFORM (p_request ->> 'scene_id')::uuid;
        WHEN 'load_scene_track_cache' THEN
            IF pg_catalog.jsonb_typeof(p_request -> 'scene_track_id') <> 'string' THEN
                RAISE EXCEPTION 'invalid Labeling scene read request' USING ERRCODE = '22023';
            END IF;
            PERFORM (p_request ->> 'scene_track_id')::uuid;
        WHEN 'load_scene_camera_cache' THEN
            IF pg_catalog.jsonb_typeof(p_request -> 'scene_track_id') <> 'string'
               OR pg_catalog.jsonb_typeof(p_request -> 'annotation_ids') <> 'array' THEN
                RAISE EXCEPTION 'invalid Labeling scene read request' USING ERRCODE = '22023';
            END IF;
            PERFORM (p_request ->> 'scene_track_id')::uuid;
            FOR v_element IN
                SELECT value FROM pg_catalog.jsonb_array_elements(p_request -> 'annotation_ids') AS input_values(value)
            LOOP
                IF pg_catalog.jsonb_typeof(v_element) <> 'string' THEN
                    RAISE EXCEPTION 'invalid Labeling scene read request' USING ERRCODE = '22023';
                END IF;
                PERFORM (v_element #>> '{}')::uuid;
            END LOOP;
        WHEN 'read_track_members', 'lock_track_members' THEN
            IF pg_catalog.jsonb_typeof(p_request -> 'project_id') <> 'string'
               OR pg_catalog.jsonb_typeof(p_request -> 'track_ids') <> 'array'
               OR pg_catalog.jsonb_typeof(p_request -> 'limit') <> 'number'
               OR pg_catalog.jsonb_array_length(p_request -> 'track_ids') NOT BETWEEN 1 AND 80 THEN
                RAISE EXCEPTION 'invalid Labeling scene read request' USING ERRCODE = '22023';
            END IF;
            PERFORM (p_request ->> 'project_id')::uuid;
            FOR v_element IN
                SELECT value FROM pg_catalog.jsonb_array_elements(p_request -> 'track_ids') AS input_values(value)
            LOOP
                IF pg_catalog.jsonb_typeof(v_element) <> 'string'
                   OR pg_catalog.char_length(v_element #>> '{}') NOT BETWEEN 1 AND 64 THEN
                    RAISE EXCEPTION 'invalid Labeling scene read request' USING ERRCODE = '22023';
                END IF;
            END LOOP;
            v_text := p_request ->> 'limit';
            IF v_text !~ '^(0|[1-9][0-9]*)$' THEN
                RAISE EXCEPTION 'invalid Labeling scene read request' USING ERRCODE = '22023';
            END IF;
            v_limit_numeric := v_text::numeric;
            IF v_limit_numeric NOT BETWEEN 1 AND 20001 THEN
                RAISE EXCEPTION 'invalid Labeling scene read request' USING ERRCODE = '22023';
            END IF;
            v_limit := v_limit_numeric::integer;
        WHEN 'candidate_track_counts' THEN
            IF pg_catalog.jsonb_typeof(p_request -> 'project_id') <> 'string'
               OR pg_catalog.jsonb_typeof(p_request -> 'task_ids') <> 'array'
               OR pg_catalog.jsonb_typeof(p_request -> 'class_name') <> 'string'
               OR pg_catalog.jsonb_typeof(p_request -> 'exclude_track_id') <> 'string'
               OR pg_catalog.jsonb_typeof(p_request -> 'limit') <> 'number' THEN
                RAISE EXCEPTION 'invalid Labeling scene read request' USING ERRCODE = '22023';
            END IF;
            PERFORM (p_request ->> 'project_id')::uuid;
            FOR v_element IN
                SELECT value FROM pg_catalog.jsonb_array_elements(p_request -> 'task_ids') AS input_values(value)
            LOOP
                IF pg_catalog.jsonb_typeof(v_element) <> 'string' THEN
                    RAISE EXCEPTION 'invalid Labeling scene read request' USING ERRCODE = '22023';
                END IF;
                PERFORM (v_element #>> '{}')::uuid;
            END LOOP;
            v_text := p_request ->> 'limit';
            IF v_text !~ '^(0|[1-9][0-9]*)$' THEN
                RAISE EXCEPTION 'invalid Labeling scene read request' USING ERRCODE = '22023';
            END IF;
            v_limit_numeric := v_text::numeric;
            IF v_limit_numeric NOT BETWEEN 1 AND 81 THEN
                RAISE EXCEPTION 'invalid Labeling scene read request' USING ERRCODE = '22023';
            END IF;
            v_limit := v_limit_numeric::integer;
        ELSE
            RAISE EXCEPTION 'invalid Labeling scene read request' USING ERRCODE = '22023';
    END CASE;

    CASE v_action
        WHEN 'resolve_primary_link' THEN
            SELECT l.dataset_item_id
              INTO v_primary_item_id
              FROM public.task_dataset_item_links AS l
             WHERE l.task_id = (p_request ->> 'task_id')::uuid
               AND l.role = 'primary_lidar'
             LIMIT 1;
            v_data := v_data || pg_catalog.jsonb_build_object(
                'primary_item_id', v_primary_item_id
            );

        WHEN 'resolve_task_frames' THEN
            WITH requested AS (
                SELECT DISTINCT ON (value::uuid)
                       value::uuid AS task_id,
                       ordinality
                FROM pg_catalog.jsonb_array_elements_text(p_request -> 'task_ids')
                     WITH ORDINALITY AS input_values(value, ordinality)
                ORDER BY value::uuid, ordinality
            ), task_items AS (
                SELECT r.task_id,
                       r.ordinality,
                       t.dataset_item_id AS direct_item_id,
                       linked.dataset_item_id AS linked_item_id
                FROM requested AS r
                LEFT JOIN public.tasks AS t ON t.id = r.task_id
                LEFT JOIN LATERAL (
                    SELECT l.dataset_item_id
                    FROM public.task_dataset_item_links AS l
                    WHERE l.task_id = r.task_id
                      AND l.role = 'primary_lidar'
                    LIMIT 1
                ) AS linked ON true
            ), resolved AS (
                SELECT ti.task_id,
                       ti.ordinality,
                       CASE WHEN direct.scene_id IS NOT NULL
                            THEN ti.direct_item_id
                            WHEN linked.scene_id IS NOT NULL THEN ti.linked_item_id
                            ELSE NULL END AS item_id,
                       CASE WHEN direct.scene_id IS NOT NULL
                            THEN direct.scene_id ELSE linked.scene_id END AS scene_id,
                       CASE WHEN direct.scene_id IS NOT NULL
                            THEN direct.scene_name ELSE linked.scene_name END AS scene_name,
                       CASE WHEN direct.scene_id IS NOT NULL
                            THEN direct.frame_index ELSE linked.frame_index END AS frame_index
                FROM task_items AS ti
                LEFT JOIN yoao_assets_v1.spatial_item_references AS direct
                       ON direct.item_id = ti.direct_item_id
                LEFT JOIN yoao_assets_v1.spatial_item_references AS linked
                       ON linked.item_id = ti.linked_item_id
            )
            SELECT COALESCE(
                       pg_catalog.jsonb_agg(
                           pg_catalog.jsonb_build_object(
                               'task_id', task_id,
                               'item_id', item_id,
                               'scene_id', scene_id,
                               'scene_name', scene_name,
                               'frame_index', frame_index
                           ) ORDER BY ordinality
                       ),
                       '[]'::jsonb
                   )
              INTO v_data_frames
              FROM resolved;
            v_data := v_data || pg_catalog.jsonb_build_object('frames', v_data_frames);

        WHEN 'scene_frame_tasks' THEN
            v_scene_id := (p_request ->> 'scene_id')::uuid;
            WITH scene_items AS (
                SELECT item_id, frame_index
                FROM yoao_assets_v1.spatial_item_references
                WHERE scene_id = v_scene_id
                  AND frame_index IS NOT NULL
            ), direct_by_item AS (
                SELECT DISTINCT ON (t.dataset_item_id)
                       t.dataset_item_id AS item_id,
                       t.id AS task_id
                FROM public.tasks AS t
                JOIN scene_items AS i ON i.item_id = t.dataset_item_id
                ORDER BY t.dataset_item_id, t.id DESC
            ), linked_by_item AS (
                SELECT DISTINCT ON (l.dataset_item_id)
                       l.dataset_item_id AS item_id,
                       l.task_id
                FROM public.task_dataset_item_links AS l
                JOIN scene_items AS i ON i.item_id = l.dataset_item_id
                WHERE l.role = 'primary_lidar'
                ORDER BY l.dataset_item_id, l.task_id
            ), item_tasks AS (
                SELECT i.item_id,
                       i.frame_index,
                       COALESCE(d.task_id, l.task_id) AS task_id
                FROM scene_items AS i
                LEFT JOIN direct_by_item AS d ON d.item_id = i.item_id
                LEFT JOIN linked_by_item AS l ON l.item_id = i.item_id
            ), frame_tasks AS (
                SELECT DISTINCT ON (frame_index) frame_index, task_id
                FROM item_tasks
                WHERE task_id IS NOT NULL
                ORDER BY frame_index, item_id
            )
            SELECT COALESCE(
                       pg_catalog.jsonb_agg(
                           pg_catalog.jsonb_build_object(
                               'frame_index', frame_index,
                               'task_id', task_id
                           ) ORDER BY frame_index
                       ),
                       '[]'::jsonb
                   )
              INTO v_data_frames
              FROM frame_tasks;
            v_data := v_data || pg_catalog.jsonb_build_object('frame_tasks', v_data_frames);

        WHEN 'timeline_tasks' THEN
            v_project_id := (p_request ->> 'project_id')::uuid;
            WITH requested AS (
                SELECT DISTINCT ON (value::uuid)
                       value::uuid AS item_id,
                       ordinality
                FROM pg_catalog.jsonb_array_elements_text(p_request -> 'item_ids')
                     WITH ORDINALITY AS input_values(value, ordinality)
                ORDER BY value::uuid, ordinality
            ), candidates AS (
                SELECT t.dataset_item_id AS item_id, t.id AS task_id, t.status,
                       r.ordinality, 0 AS priority
                FROM requested AS r
                JOIN public.tasks AS t ON t.dataset_item_id = r.item_id
                WHERE t.project_id = v_project_id
                UNION ALL
                SELECT l.dataset_item_id AS item_id, t.id AS task_id, t.status,
                       r.ordinality, 1 AS priority
                FROM requested AS r
                JOIN public.task_dataset_item_links AS l ON l.dataset_item_id = r.item_id
                JOIN public.tasks AS t ON t.id = l.task_id
                WHERE l.role = 'primary_lidar'
                  AND t.project_id = v_project_id
            ), selected AS (
                SELECT DISTINCT ON (item_id) item_id, task_id, status, ordinality, priority
                FROM candidates
                ORDER BY item_id, priority, task_id
            )
            SELECT COALESCE(
                       pg_catalog.jsonb_agg(
                           pg_catalog.jsonb_build_object(
                               'item_id', item_id,
                               'task_id', task_id,
                               'status', status
                           ) ORDER BY (ordinality - 1) / 5000, priority, item_id
                       ),
                       '[]'::jsonb
                   )
              INTO v_data_frames
              FROM selected;
            v_data := v_data || pg_catalog.jsonb_build_object('timeline_tasks', v_data_frames);

        WHEN 'timeline_annotation_summaries' THEN
            WITH requested AS (
                SELECT DISTINCT value::uuid AS task_id
                FROM pg_catalog.jsonb_array_elements_text(p_request -> 'task_ids')
                     AS input_values(value)
            ), counts AS (
                SELECT a.task_id, pg_catalog.count(a.id) AS annotation_count
                FROM public.annotations AS a
                JOIN requested AS r ON r.task_id = a.task_id
                WHERE a.is_active IS TRUE
                  AND a.was_cancelled IS FALSE
                GROUP BY a.task_id
            ), selected AS (
                SELECT DISTINCT ON (a.task_id)
                       a.task_id,
                       a.id AS annotation_id,
                       a.source,
                       a.class_name,
                       a.temporal_role
                FROM public.annotations AS a
                JOIN requested AS r ON r.task_id = a.task_id
                WHERE a.is_active IS TRUE
                  AND a.was_cancelled IS FALSE
                  AND COALESCE(p_request ->> 'track_id', '') <> ''
                  AND a.track_id = p_request ->> 'track_id'
                ORDER BY a.task_id, a.created_at, a.id
            ), class_counts_by_task AS (
                SELECT task_id,
                       pg_catalog.jsonb_object_agg(class_name, cls_count) AS class_counts
                FROM (
                    SELECT a.task_id,
                           a.class_name,
                           pg_catalog.count(a.id)::integer AS cls_count
                    FROM public.annotations AS a
                    JOIN requested AS r ON r.task_id = a.task_id
                    WHERE a.is_active IS TRUE
                      AND a.was_cancelled IS FALSE
                      AND a.class_name IS NOT NULL
                      AND a.class_name <> ''
                    GROUP BY a.task_id, a.class_name
                ) AS per_class
                GROUP BY task_id
            ), summaries AS (
                SELECT c.task_id,
                       c.annotation_count,
                       COALESCE(cc.class_counts, '{}'::jsonb) AS class_counts,
                       s.annotation_id,
                       s.source,
                       s.class_name,
                       s.temporal_role
                FROM counts AS c
                LEFT JOIN class_counts_by_task AS cc ON cc.task_id = c.task_id
                LEFT JOIN selected AS s ON s.task_id = c.task_id
                UNION ALL
                SELECT s.task_id, 0, '{}'::jsonb, s.annotation_id, s.source, s.class_name, s.temporal_role
                FROM selected AS s
                WHERE NOT EXISTS (SELECT 1 FROM counts AS c WHERE c.task_id = s.task_id)
            )
            SELECT COALESCE(
                       pg_catalog.jsonb_agg(
                           pg_catalog.jsonb_build_object(
                               'task_id', task_id,
                               'annotation_count', annotation_count,
                               'class_counts', class_counts,
                               'selected_annotation_id', annotation_id,
                               'selected_source', source,
                               'selected_class_name', class_name,
                               'selected_temporal_role', temporal_role
                           ) ORDER BY task_id
                       ),
                       '[]'::jsonb
                   )
              INTO v_data_frames
              FROM summaries;
            v_data := v_data || pg_catalog.jsonb_build_object('annotation_summaries', v_data_frames);

        WHEN 'timeline_window_tracks' THEN
            WITH requested AS (
                SELECT DISTINCT value::uuid AS task_id
                FROM pg_catalog.jsonb_array_elements_text(p_request -> 'task_ids')
                     AS input_values(value)
            )
            SELECT COALESCE(
                       pg_catalog.jsonb_agg(
                           pg_catalog.jsonb_build_object(
                               'task_id', a.task_id,
                               'track_id', a.track_id,
                               'annotation_id', a.id,
                               'class_name', a.class_name,
                               'temporal_role', a.temporal_role
                           ) ORDER BY a.track_id, a.task_id, a.created_at, a.id
                       ),
                       '[]'::jsonb
                   )
              INTO v_data_frames
              FROM public.annotations AS a
              JOIN requested AS r ON r.task_id = a.task_id
             WHERE a.is_active IS TRUE
               AND a.was_cancelled IS FALSE
               AND a.track_id IS NOT NULL
               AND a.track_id <> '';
            v_data := v_data || pg_catalog.jsonb_build_object('window_tracks', v_data_frames);

        WHEN 'load_command_track', 'load_track_detail', 'load_timeline_track' THEN
            v_project_id := (p_request ->> 'project_id')::uuid;
            v_scene_id := (p_request ->> 'scene_id')::uuid;
            v_track_id := p_request ->> 'track_id';
            SELECT t.id,
                   t.project_id,
                   t.scene_id,
                   t.class_name,
                   t.presence_mode,
                   t.attributes,
                   t.attributes_meta,
                   t.revision,
                   t.retired_at
              INTO v_track_pk,
                   v_track_project_id,
                   v_track_scene_id,
                   v_track_class_name,
                   v_track_presence_mode,
                   v_track_attributes,
                   v_track_attributes_meta,
                   v_track_revision,
                   v_track_retired_at
              FROM public.scene_tracks AS t
             WHERE t.project_id = v_project_id
               AND t.scene_id = v_scene_id
               AND t.track_id = v_track_id
               AND (v_action = 'load_command_track' OR t.retired_at IS NULL);
            v_track_found := FOUND;
            IF v_track_found THEN
                v_data := v_data || pg_catalog.jsonb_build_object(
                    'track', yoao_labeling_v1._scene_read_track_json(
                        v_track_pk,
                        v_track_project_id,
                        v_track_scene_id,
                        v_track_id,
                        v_track_class_name,
                        v_track_presence_mode,
                        v_track_attributes,
                        v_track_attributes_meta,
                        v_track_revision,
                        v_track_retired_at
                    )
                );
                SELECT COALESCE(
                           pg_catalog.jsonb_agg(
                               yoao_labeling_v1._scene_read_interval_json(
                                   i.id,
                                   i.scene_track_id,
                                   i.start_frame,
                                   i.end_frame,
                                   i.source,
                                   i.version
                               )
                               ORDER BY i.start_frame,
                                        CASE WHEN v_action = 'load_command_track' THEN i.id END
                           ),
                           '[]'::jsonb
                       )
                  INTO v_data_frames
                  FROM public.scene_track_intervals AS i
                 WHERE i.scene_track_id = v_track_pk;
                v_data := v_data || pg_catalog.jsonb_build_object('intervals', v_data_frames);
                IF v_action IN ('load_command_track', 'load_track_detail') THEN
                    SELECT COALESCE(
                               pg_catalog.jsonb_agg(
                                   yoao_labeling_v1._scene_read_annotation_json(
                                       a.id,
                                       a.task_id,
                                       a.project_id,
                                       a.source,
                                       a.annotation_type,
                                       a.class_name,
                                       a.geometry,
                                       a.track_id,
                                       a.scene_track_id,
                                       a.sensor_role,
                                       a.temporal_role,
                                       a.is_active,
                                       a.was_cancelled,
                                       a.is_locked,
                                       a.is_hidden,
                                       a.version,
                                       a.created_at
                                   )
                                   ORDER BY CASE WHEN v_action = 'load_command_track' THEN a.id END,
                                            CASE WHEN v_action = 'load_track_detail' THEN a.task_id END,
                                            CASE WHEN v_action = 'load_track_detail' THEN a.id END
                               ),
                               '[]'::jsonb
                           )
                      INTO v_data_frames
                      FROM public.annotations AS a
                     WHERE a.scene_track_id = v_track_pk
                       AND a.was_cancelled IS FALSE
                       AND (v_action = 'load_command_track' OR a.is_active IS TRUE)
                       AND (v_action <> 'load_command_track' OR a.id IN (
                           SELECT limited.id
                           FROM (
                               SELECT m.id
                               FROM public.annotations AS m
                               WHERE m.scene_track_id = v_track_pk
                                 AND m.was_cancelled IS FALSE
                               ORDER BY m.id
                               LIMIT 5001
                           ) AS limited
                       ));
                    v_data := v_data || pg_catalog.jsonb_build_object('members', v_data_frames);
                END IF;
            END IF;

        WHEN 'load_scene_diagnostics' THEN
            v_project_id := (p_request ->> 'project_id')::uuid;
            v_scene_id := (p_request ->> 'scene_id')::uuid;
            WITH scene_items AS (
                SELECT item_id, frame_index
                FROM yoao_assets_v1.spatial_item_references
                WHERE scene_id = v_scene_id
                  AND frame_index IS NOT NULL
            ), direct_by_item AS (
                SELECT DISTINCT ON (t.dataset_item_id) t.dataset_item_id AS item_id, t.id AS task_id
                FROM public.tasks AS t
                JOIN scene_items AS i ON i.item_id = t.dataset_item_id
                ORDER BY t.dataset_item_id, t.id DESC
            ), linked_by_item AS (
                SELECT DISTINCT ON (l.dataset_item_id) l.dataset_item_id AS item_id, l.task_id
                FROM public.task_dataset_item_links AS l
                JOIN scene_items AS i ON i.item_id = l.dataset_item_id
                WHERE l.role = 'primary_lidar'
                ORDER BY l.dataset_item_id, l.task_id
            ), item_tasks AS (
                SELECT i.item_id, i.frame_index, COALESCE(d.task_id, l.task_id) AS task_id
                FROM scene_items AS i
                LEFT JOIN direct_by_item AS d ON d.item_id = i.item_id
                LEFT JOIN linked_by_item AS l ON l.item_id = i.item_id
            ), frame_tasks AS (
                SELECT DISTINCT ON (frame_index) frame_index, task_id
                FROM item_tasks
                WHERE task_id IS NOT NULL
                ORDER BY frame_index, item_id
            )
            SELECT COALESCE(
                       pg_catalog.jsonb_agg(
                           pg_catalog.jsonb_build_object(
                               'frame_index', frame_index,
                               'task_id', task_id
                           ) ORDER BY frame_index
                       ),
                       '[]'::jsonb
                   )
              INTO v_data_frames
              FROM frame_tasks;
            v_data := v_data || pg_catalog.jsonb_build_object('frame_tasks', v_data_frames);

            SELECT COALESCE(
                       pg_catalog.jsonb_agg(
                           yoao_labeling_v1._scene_read_track_json(
                               t.id,
                               t.project_id,
                               t.scene_id,
                               t.track_id,
                               t.class_name,
                               t.presence_mode,
                               t.attributes,
                               t.attributes_meta,
                               t.revision,
                               t.retired_at
                           ) ORDER BY t.track_id
                       ),
                       '[]'::jsonb
                   )
              INTO v_data_frames
              FROM public.scene_tracks AS t
             WHERE t.project_id = v_project_id
               AND t.scene_id = v_scene_id
               AND t.retired_at IS NULL;
            v_data := v_data || pg_catalog.jsonb_build_object('tracks', v_data_frames);

            SELECT COALESCE(
                       pg_catalog.jsonb_agg(
                           yoao_labeling_v1._scene_read_interval_json(
                               i.id,
                               i.scene_track_id,
                               i.start_frame,
                               i.end_frame,
                               i.source,
                               i.version
                           )
                           ORDER BY i.scene_track_id, i.start_frame
                       ),
                       '[]'::jsonb
                   )
              INTO v_data_frames
              FROM public.scene_track_intervals AS i
              JOIN public.scene_tracks AS t ON t.id = i.scene_track_id
             WHERE t.project_id = v_project_id
               AND t.scene_id = v_scene_id;
            v_data := v_data || pg_catalog.jsonb_build_object('intervals', v_data_frames);

            WITH scene_items AS (
                SELECT item_id, frame_index
                FROM yoao_assets_v1.spatial_item_references
                WHERE scene_id = v_scene_id
                  AND frame_index IS NOT NULL
            ), direct_by_item AS (
                SELECT DISTINCT ON (t.dataset_item_id) t.dataset_item_id AS item_id, t.id AS task_id
                FROM public.tasks AS t
                JOIN scene_items AS i ON i.item_id = t.dataset_item_id
                ORDER BY t.dataset_item_id, t.id DESC
            ), linked_by_item AS (
                SELECT DISTINCT ON (l.dataset_item_id) l.dataset_item_id AS item_id, l.task_id
                FROM public.task_dataset_item_links AS l
                JOIN scene_items AS i ON i.item_id = l.dataset_item_id
                WHERE l.role = 'primary_lidar'
                ORDER BY l.dataset_item_id, l.task_id
            ), item_tasks AS (
                SELECT i.item_id, i.frame_index, COALESCE(d.task_id, l.task_id) AS task_id
                FROM scene_items AS i
                LEFT JOIN direct_by_item AS d ON d.item_id = i.item_id
                LEFT JOIN linked_by_item AS l ON l.item_id = i.item_id
            ), frame_tasks AS (
                SELECT DISTINCT ON (frame_index) frame_index, task_id
                FROM item_tasks
                WHERE task_id IS NOT NULL
                ORDER BY frame_index, item_id
            ), task_frames AS (
                SELECT task_id, pg_catalog.max(frame_index) AS frame_index
                FROM frame_tasks
                GROUP BY task_id
            )
            SELECT COALESCE(
                       pg_catalog.jsonb_agg(
                           yoao_labeling_v1._scene_read_annotation_json(
                               a.id,
                               a.task_id,
                               a.project_id,
                               a.source,
                               a.annotation_type,
                               a.class_name,
                               a.geometry,
                               a.track_id,
                               a.scene_track_id,
                               a.sensor_role,
                               a.temporal_role,
                               a.is_active,
                               a.was_cancelled,
                               a.is_locked,
                               a.is_hidden,
                               a.version,
                               a.created_at,
                               tf.frame_index
                           )
                           ORDER BY a.track_id, a.task_id, a.id
                       ),
                       '[]'::jsonb
                   )
              INTO v_data_frames
              FROM public.annotations AS a
              JOIN task_frames AS tf ON tf.task_id = a.task_id
             WHERE a.project_id = v_project_id
               AND a.sensor_role IS NULL
               AND (a.geometry ->> 'type') IN ('box_3d', 'bbox', 'rotated_bbox', 'polygon', 'multi_polygon', 'keypoint')
               AND a.track_id IS NOT NULL
               AND a.is_active IS TRUE
               AND a.was_cancelled IS FALSE;
            v_data := v_data || pg_catalog.jsonb_build_object('members', v_data_frames);

        WHEN 'load_scene_track_cache' THEN
            SELECT t.id, t.class_name, t.revision, t.updated_at
              INTO v_track_pk, v_track_class_name, v_track_revision, v_track_updated_at
              FROM public.scene_tracks AS t
             WHERE t.id = (p_request ->> 'scene_track_id')::uuid;
            IF FOUND THEN
                v_data := v_data || pg_catalog.jsonb_build_object(
                    'track_cache', pg_catalog.jsonb_build_object(
                        'id', v_track_pk,
                        'class_name', v_track_class_name,
                        'revision', v_track_revision,
                        'updated_at', v_track_updated_at
                    )
                );
            END IF;

        WHEN 'load_scene_camera_cache' THEN
            SELECT COALESCE(
                       pg_catalog.jsonb_agg(
                           pg_catalog.jsonb_build_object(
                               'id', a.id,
                               'class_name', a.class_name,
                               'version', a.version,
                               'updated_at', a.updated_at
                           ) ORDER BY a.id
                       ),
                       '[]'::jsonb
                   )
              INTO v_data_frames
              FROM public.annotations AS a
             WHERE a.scene_track_id = (p_request ->> 'scene_track_id')::uuid
               AND a.id = ANY (
                   ARRAY(
                       SELECT value::uuid
                       FROM pg_catalog.jsonb_array_elements_text(p_request -> 'annotation_ids')
                            AS input_values(value)
                   )
               )
               AND a.sensor_role IS NOT NULL
               AND a.was_cancelled IS FALSE;
            v_data := v_data || pg_catalog.jsonb_build_object(
                'camera_members', v_data_frames
            );

        WHEN 'read_track_members', 'lock_track_members' THEN
            v_project_id := (p_request ->> 'project_id')::uuid;
            IF v_action = 'lock_track_members' THEN
                WITH selected AS MATERIALIZED (
                    SELECT a.id,
                           a.task_id,
                           a.project_id,
                           a.source,
                           a.annotation_type,
                           a.class_name,
                           a.geometry,
                           a.track_id,
                           a.scene_track_id,
                           a.sensor_role,
                           a.temporal_role,
                           a.is_active,
                           a.was_cancelled,
                           a.is_locked,
                           a.is_hidden,
                           a.version,
                           a.created_at
                    FROM public.annotations AS a
                    WHERE a.project_id = v_project_id
                      AND a.track_id = ANY (
                          ARRAY(SELECT value FROM pg_catalog.jsonb_array_elements_text(p_request -> 'track_ids'))
                      )
                      AND a.is_active IS TRUE
                      AND a.was_cancelled IS FALSE
                    ORDER BY a.id
                    LIMIT (p_request ->> 'limit')::integer
                    FOR UPDATE
                )
                SELECT COALESCE(
                           pg_catalog.jsonb_agg(
                               yoao_labeling_v1._scene_read_annotation_json(
                                   a.id,
                                   a.task_id,
                                   a.project_id,
                                   a.source,
                                   a.annotation_type,
                                   a.class_name,
                                   a.geometry,
                                   a.track_id,
                                   a.scene_track_id,
                                   a.sensor_role,
                                   a.temporal_role,
                                   a.is_active,
                                   a.was_cancelled,
                                   a.is_locked,
                                   a.is_hidden,
                                   a.version,
                                   a.created_at
                               ) ORDER BY a.id
                           ),
                           '[]'::jsonb
                       )
                  INTO v_data_frames
                  FROM selected AS a;
            ELSE
                SELECT COALESCE(
                           pg_catalog.jsonb_agg(
                               yoao_labeling_v1._scene_read_annotation_json(
                                   a.id,
                                   a.task_id,
                                   a.project_id,
                                   a.source,
                                   a.annotation_type,
                                   a.class_name,
                                   a.geometry,
                                   a.track_id,
                                   a.scene_track_id,
                                   a.sensor_role,
                                   a.temporal_role,
                                   a.is_active,
                                   a.was_cancelled,
                                   a.is_locked,
                                   a.is_hidden,
                                   a.version,
                                   a.created_at
                               ) ORDER BY a.id
                           ),
                           '[]'::jsonb
                       )
                  INTO v_data_frames
                  FROM (
                      SELECT a.id,
                             a.task_id,
                             a.project_id,
                             a.source,
                             a.annotation_type,
                             a.class_name,
                             a.geometry,
                             a.track_id,
                             a.scene_track_id,
                             a.sensor_role,
                             a.temporal_role,
                             a.is_active,
                             a.was_cancelled,
                             a.is_locked,
                             a.is_hidden,
                             a.version,
                             a.created_at
                      FROM public.annotations AS a
                      WHERE a.project_id = v_project_id
                        AND a.track_id = ANY (
                            ARRAY(SELECT value FROM pg_catalog.jsonb_array_elements_text(p_request -> 'track_ids'))
                        )
                        AND a.is_active IS TRUE
                        AND a.was_cancelled IS FALSE
                      ORDER BY a.id
                      LIMIT (p_request ->> 'limit')::integer
                  ) AS a;
            END IF;
            v_data := v_data || pg_catalog.jsonb_build_object('members', v_data_frames);

        WHEN 'candidate_track_counts' THEN
            v_project_id := (p_request ->> 'project_id')::uuid;
            SELECT COALESCE(
                       pg_catalog.jsonb_agg(
                           pg_catalog.jsonb_build_object(
                               'track_id', candidates.track_id,
                               'member_count', candidates.member_count
                           ) ORDER BY candidates.track_id
                       ),
                       '[]'::jsonb
                   )
              INTO v_data_frames
              FROM (
                  SELECT a.track_id, pg_catalog.count(a.id) AS member_count
                  FROM public.annotations AS a
                  WHERE a.project_id = v_project_id
                    AND a.task_id = ANY (
                        ARRAY(SELECT value::uuid FROM pg_catalog.jsonb_array_elements_text(p_request -> 'task_ids'))
                    )
                    AND a.is_active IS TRUE
                    AND a.was_cancelled IS FALSE
                    AND a.sensor_role IS NULL
                    AND (a.geometry ->> 'type') IN ('box_3d', 'bbox', 'rotated_bbox', 'polygon', 'multi_polygon', 'keypoint')
                    AND a.class_name = (p_request ->> 'class_name')
                    AND a.track_id IS NOT NULL
                    AND a.track_id <> (p_request ->> 'exclude_track_id')
                  GROUP BY a.track_id
                  ORDER BY a.track_id
                  LIMIT (p_request ->> 'limit')::integer
              ) AS candidates;
            v_data := v_data || pg_catalog.jsonb_build_object('candidate_counts', v_data_frames);

        ELSE
            RAISE EXCEPTION 'unsupported Labeling scene read action' USING ERRCODE = '22023';
    END CASE;

    RETURN pg_catalog.jsonb_build_object(
        'schema', 'aap-labeling-scene-read/v1',
        'action', v_action,
        'request', p_request,
        'data', v_data
    );
EXCEPTION
    WHEN invalid_text_representation OR numeric_value_out_of_range THEN
        RAISE EXCEPTION 'invalid Labeling scene read request' USING ERRCODE = '22023';
END;
$function$;
-- aap-statement-break
CREATE OR REPLACE FUNCTION yoao_labeling_v1.cross_frame_write_command(p_request jsonb)
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'pg_catalog', 'pg_temp'
 SET "TimeZone" TO 'UTC'
AS $function$
DECLARE
    v_operation text;
    v_keys text[];
    v_actor_id uuid;
    v_project_id uuid;
    v_task_ids uuid[] := ARRAY[]::uuid[];
    v_source_ids uuid[] := ARRAY[]::uuid[];
    v_target_ids uuid[] := ARRAY[]::uuid[];
    v_overwrite_ids uuid[] := ARRAY[]::uuid[];
    v_all_lock_ids uuid[] := ARRAY[]::uuid[];
    v_scene_track_ids uuid[] := ARRAY[]::uuid[];
    v_task_count integer := 0;
    v_source_count integer := 0;
    v_target_count integer := 0;
    v_overwrite_count integer := 0;
    v_scene_track_count integer := 0;
    v_expected_scene_count integer := 0;
    v_locked_count integer := 0;
    v_source_locked_count integer := 0;
    v_overwrite_locked_count integer := 0;
    v_ordinal bigint;
    v_scene_ordinal bigint := 0;
    v_task_request jsonb;
    v_source_request jsonb;
    v_target_request jsonb;
    v_overwrite_request jsonb;
    v_target_overwrites jsonb := '[]'::jsonb;
    v_has_overwrites_key boolean := false;
    v_track_request jsonb;
    v_scene_reply jsonb;
    v_track_uuid uuid;
    v_source_field_map jsonb := '{}'::jsonb;
    v_source record;
    v_annotation record;
    v_task record;
    v_track record;
    v_inserted public.annotations%ROWTYPE;
    v_updated public.annotations%ROWTYPE;
    v_created jsonb := '[]'::jsonb;
    v_overwritten jsonb := '[]'::jsonb;
    v_sources jsonb := '[]'::jsonb;
    v_scene_tracks jsonb := '[]'::jsonb;
    v_data jsonb;
    v_expected_version integer;
    v_role text;
    v_written_fields text[];
    v_frames integer[];
    v_frame jsonb;
BEGIN
    IF p_request IS NULL OR jsonb_typeof(p_request) IS DISTINCT FROM 'object'
       OR p_request ->> 'schema' IS DISTINCT FROM 'aap-labeling-cross-frame-writes/v1'
       OR jsonb_typeof(p_request -> 'operation') IS DISTINCT FROM 'string'
       OR jsonb_typeof(p_request -> 'actor_id') IS DISTINCT FROM 'string'
       OR p_request ->> 'actor_id' !~ '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'
       OR jsonb_typeof(p_request -> 'task_fences') IS DISTINCT FROM 'array'
       OR jsonb_typeof(p_request -> 'source_annotations') IS DISTINCT FROM 'array'
       OR jsonb_typeof(p_request -> 'target_annotations') IS DISTINCT FROM 'array'
       OR jsonb_typeof(p_request -> 'scene_tracks') IS DISTINCT FROM 'array' THEN
        RAISE EXCEPTION 'Invalid Labeling cross-frame write request'
            USING ERRCODE = '22023';
    END IF;

    SELECT array_agg(key ORDER BY key) INTO v_keys
    FROM jsonb_object_keys(p_request) AS request_keys(key);
    IF v_keys IS DISTINCT FROM ARRAY[
        'actor_id', 'operation', 'scene_tracks', 'schema', 'source_annotations',
        'target_annotations', 'task_fences'
    ]::text[]
       AND v_keys IS DISTINCT FROM ARRAY[
        'actor_id', 'operation', 'scene_tracks', 'schema', 'source_annotations',
        'target_annotations', 'target_overwrites', 'task_fences'
    ]::text[] THEN
        RAISE EXCEPTION 'Invalid Labeling cross-frame write fields'
            USING ERRCODE = '22023';
    END IF;
    IF p_request ? 'target_overwrites' THEN
        IF jsonb_typeof(p_request -> 'target_overwrites') IS DISTINCT FROM 'array' THEN
            RAISE EXCEPTION 'Invalid Labeling cross-frame target overwrites'
                USING ERRCODE = '22023';
        END IF;
        v_has_overwrites_key := true;
        v_target_overwrites := p_request -> 'target_overwrites';
    END IF;

    v_operation := p_request ->> 'operation';
    IF v_operation NOT IN ('propagate', 'propagate_batch', 'interpolate_range') THEN
        RAISE EXCEPTION 'Invalid Labeling cross-frame write operation'
            USING ERRCODE = '22023';
    END IF;
    v_actor_id := (p_request ->> 'actor_id')::uuid;

    FOR v_task_request, v_ordinal IN
        SELECT value, ordinality
        FROM jsonb_array_elements(p_request -> 'task_fences') WITH ORDINALITY AS rows(value, ordinality)
        ORDER BY ordinality
    LOOP
        IF jsonb_typeof(v_task_request) IS DISTINCT FROM 'object' THEN
            RAISE EXCEPTION 'Invalid Labeling cross-frame task fence'
                USING ERRCODE = '22023';
        END IF;
        SELECT array_agg(key ORDER BY key) INTO v_keys
        FROM jsonb_object_keys(v_task_request) AS request_keys(key);
        IF v_keys IS DISTINCT FROM ARRAY[
            'expected_version', 'project_id', 'task_id'
        ]::text[]
           OR jsonb_typeof(v_task_request -> 'task_id') IS DISTINCT FROM 'string'
           OR v_task_request ->> 'task_id' !~ '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'
           OR jsonb_typeof(v_task_request -> 'project_id') IS DISTINCT FROM 'string'
           OR v_task_request ->> 'project_id' !~ '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'
           OR jsonb_typeof(v_task_request -> 'expected_version') IS DISTINCT FROM 'number'
           OR v_task_request ->> 'expected_version' !~ '^[1-9][0-9]*$' THEN
            RAISE EXCEPTION 'Invalid Labeling cross-frame task fence fields'
                USING ERRCODE = '22023';
        END IF;
        IF (v_task_request ->> 'expected_version')::bigint > 2147483647 THEN
            RAISE EXCEPTION 'Invalid Labeling cross-frame task version'
                USING ERRCODE = '22023';
        END IF;
        IF (v_task_request ->> 'task_id')::uuid = ANY(v_task_ids) THEN
            RAISE EXCEPTION 'Duplicate Labeling cross-frame task fence'
                USING ERRCODE = '22023';
        END IF;
        v_task_ids := array_append(v_task_ids, (v_task_request ->> 'task_id')::uuid);
        v_task_count := v_task_count + 1;
        IF v_project_id IS NULL THEN
            v_project_id := (v_task_request ->> 'project_id')::uuid;
        ELSIF v_project_id IS DISTINCT FROM (v_task_request ->> 'project_id')::uuid THEN
            RAISE EXCEPTION 'Cross-frame task fences must share a project'
                USING ERRCODE = '22023';
        END IF;
    END LOOP;
    IF v_task_count = 0 THEN
        RAISE EXCEPTION 'Cross-frame task fences cannot be empty'
            USING ERRCODE = '22023';
    END IF;

    FOR v_source_request, v_ordinal IN
        SELECT value, ordinality
        FROM jsonb_array_elements(p_request -> 'source_annotations') WITH ORDINALITY AS rows(value, ordinality)
        ORDER BY ordinality
    LOOP
        IF jsonb_typeof(v_source_request) IS DISTINCT FROM 'object' THEN
            RAISE EXCEPTION 'Invalid Labeling cross-frame source fence'
                USING ERRCODE = '22023';
        END IF;
        SELECT array_agg(key ORDER BY key) INTO v_keys
        FROM jsonb_object_keys(v_source_request) AS request_keys(key);
        IF v_keys IS DISTINCT FROM ARRAY[
            'annotation_id', 'class_name', 'expected_scene_track_id',
            'expected_temporal_role', 'expected_track_id', 'expected_version',
            'geometry_type', 'project_id', 'target_track_id', 'task_id'
        ]::text[]
           OR jsonb_typeof(v_source_request -> 'annotation_id') IS DISTINCT FROM 'string'
           OR v_source_request ->> 'annotation_id' !~ '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'
           OR jsonb_typeof(v_source_request -> 'task_id') IS DISTINCT FROM 'string'
           OR v_source_request ->> 'task_id' !~ '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'
           OR jsonb_typeof(v_source_request -> 'project_id') NOT IN ('string', 'null')
           OR (jsonb_typeof(v_source_request -> 'project_id') = 'string'
               AND v_source_request ->> 'project_id' !~ '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$')
           OR jsonb_typeof(v_source_request -> 'expected_version') IS DISTINCT FROM 'number'
           OR v_source_request ->> 'expected_version' !~ '^[1-9][0-9]*$'
           OR jsonb_typeof(v_source_request -> 'geometry_type') IS DISTINCT FROM 'string'
           OR jsonb_typeof(v_source_request -> 'class_name') IS DISTINCT FROM 'string'
           OR jsonb_typeof(v_source_request -> 'expected_track_id') NOT IN ('string', 'null')
           OR jsonb_typeof(v_source_request -> 'target_track_id') NOT IN ('string', 'null')
           OR jsonb_typeof(v_source_request -> 'expected_scene_track_id') NOT IN ('string', 'null')
           OR (jsonb_typeof(v_source_request -> 'expected_scene_track_id') = 'string'
               AND v_source_request ->> 'expected_scene_track_id' !~ '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$')
           OR jsonb_typeof(v_source_request -> 'expected_temporal_role') IS DISTINCT FROM 'string'
           OR v_source_request ->> 'expected_temporal_role' NOT IN ('keyframe', 'derived', 'sample')
           OR v_source_request ->> 'geometry_type' NOT IN (
                'box_3d', 'bbox', 'polygon', 'multi_polygon',
                'rotated_bbox', 'polyline', 'keypoint'
           ) THEN
            RAISE EXCEPTION 'Invalid Labeling cross-frame source fence fields'
                USING ERRCODE = '22023';
        END IF;
        IF (v_source_request ->> 'expected_version')::bigint > 2147483647 THEN
            RAISE EXCEPTION 'Invalid Labeling cross-frame source version'
                USING ERRCODE = '22023';
        END IF;
        IF (v_source_request ->> 'annotation_id')::uuid = ANY(v_source_ids) THEN
            RAISE EXCEPTION 'Duplicate Labeling cross-frame source annotation'
                USING ERRCODE = '22023';
        END IF;
        v_source_ids := array_append(v_source_ids, (v_source_request ->> 'annotation_id')::uuid);
        v_source_count := v_source_count + 1;
        IF NOT ((v_source_request ->> 'task_id')::uuid = ANY(v_task_ids)) THEN
            RAISE EXCEPTION 'Cross-frame source is outside task fences'
                USING ERRCODE = '22023';
        END IF;
        IF v_source_request ->> 'expected_track_id' IS NULL
           AND jsonb_typeof(v_source_request -> 'expected_track_id') IS DISTINCT FROM 'null'
           OR v_source_request ->> 'target_track_id' IS NULL
           OR (jsonb_typeof(v_source_request -> 'expected_track_id') = 'string'
               AND v_source_request ->> 'expected_track_id' IS DISTINCT FROM v_source_request ->> 'target_track_id') THEN
            RAISE EXCEPTION 'Invalid Labeling cross-frame track identity'
                USING ERRCODE = '22023';
        END IF;
        IF jsonb_typeof(v_source_request -> 'expected_scene_track_id') = 'string' THEN
            v_scene_track_ids := array_append(
                v_scene_track_ids,
                (v_source_request ->> 'expected_scene_track_id')::uuid
            );
        END IF;
    END LOOP;
    IF v_source_count = 0 THEN
        RAISE EXCEPTION 'Cross-frame source annotations cannot be empty'
            USING ERRCODE = '22023';
    END IF;

    IF (v_operation = 'propagate' AND (v_source_count <> 1
            OR jsonb_array_length(p_request -> 'target_annotations') <> 1
            OR jsonb_array_length(v_target_overwrites) <> 0))
       OR (v_operation = 'propagate_batch' AND
            jsonb_array_length(p_request -> 'target_annotations')
            + jsonb_array_length(v_target_overwrites) = 0)
       OR (v_operation = 'interpolate_range' AND (v_source_count <> 2
            OR jsonb_array_length(v_target_overwrites) <> 0)) THEN
        RAISE EXCEPTION 'Invalid Labeling cross-frame operation cardinality'
            USING ERRCODE = '22023';
    END IF;

    FOR v_target_request, v_ordinal IN
        SELECT value, ordinality
        FROM jsonb_array_elements(p_request -> 'target_annotations') WITH ORDINALITY AS rows(value, ordinality)
        ORDER BY ordinality
    LOOP
        IF jsonb_typeof(v_target_request) IS DISTINCT FROM 'object' THEN
            RAISE EXCEPTION 'Invalid Labeling cross-frame target write'
                USING ERRCODE = '22023';
        END IF;
        SELECT array_agg(key ORDER BY key) INTO v_keys
        FROM jsonb_object_keys(v_target_request) AS request_keys(key);
        IF v_keys IS DISTINCT FROM ARRAY[
            'annotation_id', 'annotation_type', 'attributes', 'class_name',
            'geometry', 'project_id', 'source', 'source_annotation_id',
            'task_id', 'temporal_role', 'tool_unit_id', 'track_id',
            'video_segment_id'
        ]::text[]
           OR jsonb_typeof(v_target_request -> 'annotation_id') IS DISTINCT FROM 'string'
           OR v_target_request ->> 'annotation_id' !~ '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'
           OR jsonb_typeof(v_target_request -> 'source_annotation_id') IS DISTINCT FROM 'string'
           OR v_target_request ->> 'source_annotation_id' !~ '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'
           OR jsonb_typeof(v_target_request -> 'task_id') IS DISTINCT FROM 'string'
           OR v_target_request ->> 'task_id' !~ '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'
           OR jsonb_typeof(v_target_request -> 'project_id') IS DISTINCT FROM 'string'
           OR v_target_request ->> 'project_id' !~ '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'
           OR jsonb_typeof(v_target_request -> 'video_segment_id') NOT IN ('string', 'null')
           OR (jsonb_typeof(v_target_request -> 'video_segment_id') = 'string'
               AND v_target_request ->> 'video_segment_id' !~ '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$')
           OR jsonb_typeof(v_target_request -> 'source') IS DISTINCT FROM 'string'
           OR jsonb_typeof(v_target_request -> 'annotation_type') IS DISTINCT FROM 'string'
           OR jsonb_typeof(v_target_request -> 'tool_unit_id') IS DISTINCT FROM 'string'
           OR jsonb_typeof(v_target_request -> 'class_name') IS DISTINCT FROM 'string'
           OR jsonb_typeof(v_target_request -> 'geometry') IS DISTINCT FROM 'object'
           OR jsonb_typeof(v_target_request -> 'track_id') NOT IN ('string', 'null')
           OR jsonb_typeof(v_target_request -> 'attributes') IS DISTINCT FROM 'object'
           OR jsonb_typeof(v_target_request -> 'temporal_role') IS DISTINCT FROM 'string'
           OR v_target_request ->> 'source' NOT IN ('manual', 'interpolated')
           OR v_target_request ->> 'temporal_role' NOT IN ('derived', 'sample') THEN
            RAISE EXCEPTION 'Invalid Labeling cross-frame target write fields'
                USING ERRCODE = '22023';
        END IF;
        IF (v_target_request ->> 'annotation_id')::uuid = ANY(v_target_ids) THEN
            RAISE EXCEPTION 'Duplicate Labeling cross-frame target annotation'
                USING ERRCODE = '22023';
        END IF;
        v_target_ids := array_append(v_target_ids, (v_target_request ->> 'annotation_id')::uuid);
        v_target_count := v_target_count + 1;
        IF NOT ((v_target_request ->> 'source_annotation_id')::uuid = ANY(v_source_ids))
           OR NOT ((v_target_request ->> 'task_id')::uuid = ANY(v_task_ids))
           OR (v_target_request ->> 'project_id')::uuid IS DISTINCT FROM v_project_id THEN
            RAISE EXCEPTION 'Cross-frame target is outside task fences'
                USING ERRCODE = '22023';
        END IF;
    END LOOP;

    FOR v_overwrite_request, v_ordinal IN
        SELECT value, ordinality
        FROM jsonb_array_elements(v_target_overwrites) WITH ORDINALITY AS rows(value, ordinality)
        ORDER BY ordinality
    LOOP
        IF jsonb_typeof(v_overwrite_request) IS DISTINCT FROM 'object' THEN
            RAISE EXCEPTION 'Invalid Labeling cross-frame target overwrite'
                USING ERRCODE = '22023';
        END IF;
        SELECT array_agg(key ORDER BY key) INTO v_keys
        FROM jsonb_object_keys(v_overwrite_request) AS request_keys(key);
        IF v_keys IS DISTINCT FROM ARRAY[
            'annotation_id', 'class_name', 'expected_temporal_role',
            'expected_version', 'geometry', 'project_id',
            'source_annotation_id', 'task_id', 'temporal_role', 'track_id'
        ]::text[]
           OR jsonb_typeof(v_overwrite_request -> 'annotation_id') IS DISTINCT FROM 'string'
           OR v_overwrite_request ->> 'annotation_id' !~ '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'
           OR jsonb_typeof(v_overwrite_request -> 'source_annotation_id') IS DISTINCT FROM 'string'
           OR v_overwrite_request ->> 'source_annotation_id' !~ '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'
           OR jsonb_typeof(v_overwrite_request -> 'task_id') IS DISTINCT FROM 'string'
           OR v_overwrite_request ->> 'task_id' !~ '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'
           OR jsonb_typeof(v_overwrite_request -> 'project_id') IS DISTINCT FROM 'string'
           OR v_overwrite_request ->> 'project_id' !~ '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'
           OR jsonb_typeof(v_overwrite_request -> 'expected_version') IS DISTINCT FROM 'number'
           OR v_overwrite_request ->> 'expected_version' !~ '^[1-9][0-9]*$'
           OR jsonb_typeof(v_overwrite_request -> 'class_name') IS DISTINCT FROM 'string'
           OR jsonb_typeof(v_overwrite_request -> 'geometry') IS DISTINCT FROM 'object'
           OR (v_overwrite_request -> 'geometry' ->> 'type') IS NULL
           OR (v_overwrite_request -> 'geometry' ->> 'type') NOT IN ('box_3d', 'bbox', 'rotated_bbox', 'polygon', 'multi_polygon', 'keypoint')
           OR jsonb_typeof(v_overwrite_request -> 'track_id') IS DISTINCT FROM 'string'
           OR length(v_overwrite_request ->> 'track_id') = 0
           OR jsonb_typeof(v_overwrite_request -> 'expected_temporal_role') IS DISTINCT FROM 'string'
           OR v_overwrite_request ->> 'expected_temporal_role' NOT IN ('keyframe', 'derived', 'sample')
           OR jsonb_typeof(v_overwrite_request -> 'temporal_role') IS DISTINCT FROM 'string'
           OR v_overwrite_request ->> 'temporal_role' IS DISTINCT FROM 'derived' THEN
            RAISE EXCEPTION 'Invalid Labeling cross-frame target overwrite fields'
                USING ERRCODE = '22023';
        END IF;
        IF (v_overwrite_request ->> 'expected_version')::bigint > 2147483647 THEN
            RAISE EXCEPTION 'Invalid Labeling cross-frame target overwrite version'
                USING ERRCODE = '22023';
        END IF;
        IF (v_overwrite_request ->> 'annotation_id')::uuid = ANY(v_overwrite_ids)
           OR (v_overwrite_request ->> 'annotation_id')::uuid = ANY(v_source_ids)
           OR (v_overwrite_request ->> 'annotation_id')::uuid = ANY(v_target_ids) THEN
            RAISE EXCEPTION 'Duplicate Labeling cross-frame target overwrite annotation'
                USING ERRCODE = '22023';
        END IF;
        v_overwrite_ids := array_append(v_overwrite_ids, (v_overwrite_request ->> 'annotation_id')::uuid);
        v_overwrite_count := v_overwrite_count + 1;
        IF NOT ((v_overwrite_request ->> 'source_annotation_id')::uuid = ANY(v_source_ids))
           OR NOT ((v_overwrite_request ->> 'task_id')::uuid = ANY(v_task_ids))
           OR (v_overwrite_request ->> 'project_id')::uuid IS DISTINCT FROM v_project_id THEN
            RAISE EXCEPTION 'Cross-frame overwrite target is outside task fences'
                USING ERRCODE = '22023';
        END IF;
        SELECT value INTO v_source_request
        FROM jsonb_array_elements(p_request -> 'source_annotations') AS rows(value)
        WHERE value ->> 'annotation_id' = v_overwrite_request ->> 'source_annotation_id';
        IF (v_source_request ->> 'geometry_type') NOT IN ('box_3d', 'bbox', 'rotated_bbox', 'polygon', 'multi_polygon', 'keypoint')
           OR (v_source_request ->> 'geometry_type') IS DISTINCT FROM (v_overwrite_request -> 'geometry' ->> 'type')
           OR jsonb_typeof(v_source_request -> 'expected_track_id') IS DISTINCT FROM 'string'
           OR v_source_request ->> 'expected_track_id' IS DISTINCT FROM v_overwrite_request ->> 'track_id'
           OR v_source_request ->> 'target_track_id' IS DISTINCT FROM v_overwrite_request ->> 'track_id'
           OR v_source_request ->> 'class_name' IS DISTINCT FROM v_overwrite_request ->> 'class_name' THEN
            RAISE EXCEPTION 'Cross-frame overwrite does not match its source'
                USING ERRCODE = '22023';
        END IF;
    END LOOP;

    IF v_operation IN ('propagate', 'propagate_batch') THEN
        FOR v_source_request, v_ordinal IN
            SELECT value, ordinality
            FROM jsonb_array_elements(p_request -> 'source_annotations') WITH ORDINALITY AS rows(value, ordinality)
            ORDER BY ordinality
        LOOP
            IF NOT EXISTS (
                SELECT 1
                FROM jsonb_array_elements(p_request -> 'target_annotations') AS rows(value)
                WHERE value ->> 'source_annotation_id' = v_source_request ->> 'annotation_id'
            ) AND NOT EXISTS (
                SELECT 1
                FROM jsonb_array_elements(v_target_overwrites) AS rows(value)
                WHERE value ->> 'source_annotation_id' = v_source_request ->> 'annotation_id'
            ) THEN
                RAISE EXCEPTION 'Cross-frame source requires a target Annotation'
                    USING ERRCODE = '22023';
            END IF;
        END LOOP;
    END IF;

    FOR v_track_request, v_ordinal IN
        SELECT value, ordinality
        FROM jsonb_array_elements(p_request -> 'scene_tracks') WITH ORDINALITY AS rows(value, ordinality)
        ORDER BY ordinality
    LOOP
        IF jsonb_typeof(v_track_request) IS DISTINCT FROM 'object' THEN
            RAISE EXCEPTION 'Invalid Labeling cross-frame SceneTrack ensure'
                USING ERRCODE = '22023';
        END IF;
        SELECT array_agg(key ORDER BY key) INTO v_keys
        FROM jsonb_object_keys(v_track_request) AS request_keys(key);
        IF v_keys IS DISTINCT FROM ARRAY[
            'class_name', 'frames', 'interval_source', 'project_id', 'scene_id', 'track_id'
        ]::text[]
           OR jsonb_typeof(v_track_request -> 'project_id') IS DISTINCT FROM 'string'
           OR v_track_request ->> 'project_id' !~ '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'
           OR jsonb_typeof(v_track_request -> 'scene_id') IS DISTINCT FROM 'string'
           OR v_track_request ->> 'scene_id' !~ '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'
           OR jsonb_typeof(v_track_request -> 'track_id') IS DISTINCT FROM 'string'
           OR jsonb_typeof(v_track_request -> 'class_name') IS DISTINCT FROM 'string'
           OR jsonb_typeof(v_track_request -> 'frames') IS DISTINCT FROM 'array'
           OR v_track_request ->> 'interval_source' IS DISTINCT FROM 'derived'
           OR (v_track_request ->> 'project_id')::uuid IS DISTINCT FROM v_project_id
           OR jsonb_array_length(v_track_request -> 'frames') = 0 THEN
            RAISE EXCEPTION 'Invalid Labeling cross-frame SceneTrack fields'
                USING ERRCODE = '22023';
        END IF;
        v_frames := ARRAY[]::integer[];
        FOR v_frame IN SELECT value FROM jsonb_array_elements(v_track_request -> 'frames') AS rows(value)
        LOOP
            IF jsonb_typeof(v_frame) IS DISTINCT FROM 'number'
               OR v_frame #>> '{}' !~ '^(0|[1-9][0-9]*)$'
               OR (v_frame #>> '{}')::bigint > 2147483647 THEN
                RAISE EXCEPTION 'Invalid Labeling cross-frame SceneTrack frame'
                    USING ERRCODE = '22023';
            END IF;
            v_frames := array_append(v_frames, (v_frame #>> '{}')::integer);
        END LOOP;
        v_scene_track_count := v_scene_track_count + 1;
    END LOOP;

    IF v_operation IN ('propagate', 'propagate_batch') THEN
        SELECT count(*)::integer INTO v_expected_scene_count
        FROM jsonb_array_elements(p_request -> 'target_annotations') AS rows(value)
        WHERE (value -> 'geometry' ->> 'type') IN ('box_3d', 'bbox', 'rotated_bbox', 'polygon', 'multi_polygon', 'keypoint');
        v_expected_scene_count := v_expected_scene_count + v_overwrite_count;
        IF v_scene_track_count <> v_expected_scene_count
           OR (v_operation = 'propagate' AND v_target_count <> 1) THEN
            RAISE EXCEPTION 'Invalid Labeling cross-frame SceneTrack scope'
                USING ERRCODE = '22023';
        END IF;
        v_scene_ordinal := 0;
        FOR v_target_request IN
            SELECT value
            FROM jsonb_array_elements(p_request -> 'target_annotations') AS rows(value)
            WHERE (value -> 'geometry' ->> 'type') IN ('box_3d', 'bbox', 'rotated_bbox', 'polygon', 'multi_polygon', 'keypoint')
        LOOP
            v_scene_ordinal := v_scene_ordinal + 1;
            SELECT value INTO v_track_request
            FROM jsonb_array_elements(p_request -> 'scene_tracks') WITH ORDINALITY AS rows(value, ordinality)
            WHERE ordinality = v_scene_ordinal;
            SELECT value INTO v_source_request
            FROM jsonb_array_elements(p_request -> 'source_annotations') AS rows(value)
            WHERE value ->> 'annotation_id' = v_target_request ->> 'source_annotation_id';
            IF v_track_request ->> 'track_id' IS DISTINCT FROM v_source_request ->> 'target_track_id'
               OR v_track_request ->> 'class_name' IS DISTINCT FROM v_source_request ->> 'class_name'
               OR v_track_request ->> 'project_id' IS DISTINCT FROM v_project_id::text THEN
                RAISE EXCEPTION 'SceneTrack ensure does not match propagated source'
                    USING ERRCODE = '22023';
            END IF;
        END LOOP;
        FOR v_overwrite_request IN
            SELECT value
            FROM jsonb_array_elements(v_target_overwrites) AS rows(value)
        LOOP
            v_scene_ordinal := v_scene_ordinal + 1;
            SELECT value INTO v_track_request
            FROM jsonb_array_elements(p_request -> 'scene_tracks') WITH ORDINALITY AS rows(value, ordinality)
            WHERE ordinality = v_scene_ordinal;
            SELECT value INTO v_source_request
            FROM jsonb_array_elements(p_request -> 'source_annotations') AS rows(value)
            WHERE value ->> 'annotation_id' = v_overwrite_request ->> 'source_annotation_id';
            IF v_track_request ->> 'track_id' IS DISTINCT FROM v_source_request ->> 'target_track_id'
               OR v_track_request ->> 'class_name' IS DISTINCT FROM v_source_request ->> 'class_name'
               OR v_track_request ->> 'project_id' IS DISTINCT FROM v_project_id::text THEN
                RAISE EXCEPTION 'SceneTrack ensure does not match overwritten source'
                    USING ERRCODE = '22023';
            END IF;
        END LOOP;
    ELSIF v_scene_track_count <> 1 OR EXISTS (
        SELECT 1 FROM jsonb_array_elements(p_request -> 'source_annotations') AS rows(value)
        WHERE (value ->> 'geometry_type') NOT IN ('box_3d', 'bbox', 'rotated_bbox', 'keypoint')
           OR value ->> 'expected_track_id' IS DISTINCT FROM value ->> 'target_track_id'
    ) OR (
        SELECT count(DISTINCT value ->> 'geometry_type')
        FROM jsonb_array_elements(p_request -> 'source_annotations') AS rows(value)
    ) <> 1 THEN
        RAISE EXCEPTION 'Invalid Labeling interpolation SceneTrack scope'
            USING ERRCODE = '22023';
    ELSE
        SELECT value INTO v_track_request
        FROM jsonb_array_elements(p_request -> 'scene_tracks') WITH ORDINALITY AS rows(value, ordinality)
        WHERE ordinality = 1;
        SELECT value INTO v_source_request
        FROM jsonb_array_elements(p_request -> 'source_annotations') WITH ORDINALITY AS rows(value, ordinality)
        WHERE ordinality = 1;
        IF v_track_request ->> 'track_id' IS DISTINCT FROM v_source_request ->> 'target_track_id'
           OR v_track_request ->> 'class_name' IS DISTINCT FROM v_source_request ->> 'class_name'
           OR v_track_request ->> 'project_id' IS DISTINCT FROM v_project_id::text THEN
            RAISE EXCEPTION 'Interpolation SceneTrack ensure does not match endpoint'
                USING ERRCODE = '22023';
        END IF;
    END IF;

    -- Lock every participating Task, Annotation, then existing SceneTrack in stable order.
    FOR v_task IN
        SELECT task.id, task.project_id, task.version
        FROM public.tasks AS task
        WHERE task.id = ANY(v_task_ids)
        ORDER BY task.id
        FOR UPDATE
    LOOP
        v_locked_count := v_locked_count + 1;
        SELECT value INTO v_task_request
        FROM jsonb_array_elements(p_request -> 'task_fences') AS rows(value)
        WHERE value ->> 'task_id' = v_task.id::text;
        IF NOT FOUND OR v_task.project_id IS DISTINCT FROM (v_task_request ->> 'project_id')::uuid THEN
            RAISE EXCEPTION USING ERRCODE = 'P0001',
                MESSAGE = 'aap_labeling_cross_frame_write_error',
                DETAIL = jsonb_build_object('status_code', 409, 'detail',
                    jsonb_build_object('reason', 'task_target_changed'))::text;
        END IF;
        v_expected_version := (v_task_request ->> 'expected_version')::integer;
        IF v_task.version IS DISTINCT FROM v_expected_version THEN
            RAISE EXCEPTION USING ERRCODE = 'P0001',
                MESSAGE = 'aap_labeling_cross_frame_write_error',
                DETAIL = jsonb_build_object('status_code', 409, 'detail',
                    jsonb_build_object('reason', 'task_version_conflict', 'task_id', v_task.id))::text;
        END IF;
    END LOOP;
    IF v_locked_count <> v_task_count THEN
        RAISE EXCEPTION USING ERRCODE = 'P0001',
            MESSAGE = 'aap_labeling_cross_frame_write_error',
            DETAIL = jsonb_build_object('status_code', 404, 'detail', 'Task not found')::text;
    END IF;

    v_source_locked_count := 0;
    v_overwrite_locked_count := 0;
    v_all_lock_ids := v_source_ids || v_overwrite_ids;
    FOR v_annotation IN
        SELECT annotation.*
        FROM public.annotations AS annotation
        WHERE annotation.id = ANY(v_all_lock_ids)
        ORDER BY annotation.id
        FOR UPDATE
    LOOP
        IF v_annotation.id = ANY(v_source_ids) THEN
            v_source_locked_count := v_source_locked_count + 1;
            SELECT value INTO v_source_request
            FROM jsonb_array_elements(p_request -> 'source_annotations') AS rows(value)
            WHERE value ->> 'annotation_id' = v_annotation.id::text;
            IF NOT FOUND OR v_annotation.is_active IS NOT TRUE OR v_annotation.was_cancelled IS TRUE THEN
                RAISE EXCEPTION USING ERRCODE = 'P0001',
                    MESSAGE = 'aap_labeling_cross_frame_write_error',
                    DETAIL = jsonb_build_object('status_code', 404,
                        'detail', 'source annotation not found')::text;
            END IF;
            IF v_annotation.version IS DISTINCT FROM (v_source_request ->> 'expected_version')::integer
               OR (v_annotation.geometry ->> 'type') IS DISTINCT FROM v_source_request ->> 'geometry_type'
               OR v_annotation.class_name IS DISTINCT FROM v_source_request ->> 'class_name'
               OR v_annotation.track_id IS DISTINCT FROM v_source_request ->> 'expected_track_id'
               OR v_annotation.scene_track_id IS DISTINCT FROM NULLIF(v_source_request ->> 'expected_scene_track_id', '')::uuid
               OR v_annotation.temporal_role IS DISTINCT FROM v_source_request ->> 'expected_temporal_role'
               OR v_annotation.task_id IS DISTINCT FROM (v_source_request ->> 'task_id')::uuid
               OR v_annotation.project_id IS DISTINCT FROM NULLIF(v_source_request ->> 'project_id', '')::uuid THEN
                RAISE EXCEPTION USING ERRCODE = 'P0001',
                    MESSAGE = 'aap_labeling_cross_frame_write_error',
                    DETAIL = jsonb_build_object('status_code', 409, 'detail',
                        jsonb_build_object('reason', 'annotation_version_conflict',
                            'annotation_id', v_annotation.id))::text;
            END IF;
        ELSE
            v_overwrite_locked_count := v_overwrite_locked_count + 1;
            SELECT value INTO v_overwrite_request
            FROM jsonb_array_elements(v_target_overwrites) AS rows(value)
            WHERE value ->> 'annotation_id' = v_annotation.id::text;
            IF NOT FOUND
               OR v_annotation.is_active IS NOT TRUE
               OR v_annotation.was_cancelled IS TRUE
               OR v_annotation.task_id IS DISTINCT FROM (v_overwrite_request ->> 'task_id')::uuid
               OR v_annotation.project_id IS DISTINCT FROM v_project_id
               OR v_annotation.sensor_role IS NOT NULL
               OR (v_annotation.geometry ->> 'type') IS DISTINCT FROM (v_overwrite_request -> 'geometry' ->> 'type')
               OR (v_annotation.geometry ->> 'type') NOT IN ('box_3d', 'bbox', 'rotated_bbox', 'polygon', 'multi_polygon', 'keypoint') THEN
                RAISE EXCEPTION USING ERRCODE = 'P0001',
                    MESSAGE = 'aap_labeling_cross_frame_write_error',
                    DETAIL = jsonb_build_object('status_code', 409, 'detail',
                        jsonb_build_object('reason', 'target_annotation_changed',
                            'annotation_id', v_annotation.id))::text;
            END IF;
            IF v_annotation.is_locked IS TRUE THEN
                RAISE EXCEPTION USING ERRCODE = 'P0001',
                    MESSAGE = 'aap_labeling_cross_frame_write_error',
                    DETAIL = jsonb_build_object('status_code', 409, 'detail',
                        jsonb_build_object('reason', 'annotation_locked',
                            'annotation_id', v_annotation.id))::text;
            END IF;
            IF v_annotation.class_name IS DISTINCT FROM v_overwrite_request ->> 'class_name' THEN
                RAISE EXCEPTION USING ERRCODE = 'P0001',
                    MESSAGE = 'aap_labeling_cross_frame_write_error',
                    DETAIL = jsonb_build_object('status_code', 409, 'detail',
                        jsonb_build_object('reason', 'track_class_conflict',
                            'annotation_id', v_annotation.id))::text;
            END IF;
            IF v_annotation.version IS DISTINCT FROM (v_overwrite_request ->> 'expected_version')::integer
               OR v_annotation.track_id IS DISTINCT FROM v_overwrite_request ->> 'track_id'
               OR v_annotation.temporal_role IS DISTINCT FROM v_overwrite_request ->> 'expected_temporal_role' THEN
                RAISE EXCEPTION USING ERRCODE = 'P0001',
                    MESSAGE = 'aap_labeling_cross_frame_write_error',
                    DETAIL = jsonb_build_object('status_code', 409, 'detail',
                        jsonb_build_object('reason', 'annotation_version_conflict',
                            'annotation_id', v_annotation.id))::text;
            END IF;
            IF v_annotation.scene_track_id IS NOT NULL THEN
                v_scene_track_ids := array_append(v_scene_track_ids, v_annotation.scene_track_id);
            END IF;
        END IF;
    END LOOP;
    IF v_source_locked_count <> v_source_count THEN
        RAISE EXCEPTION USING ERRCODE = 'P0001',
            MESSAGE = 'aap_labeling_cross_frame_write_error',
            DETAIL = jsonb_build_object('status_code', 404,
                'detail', 'source annotation not found')::text;
    END IF;
    IF v_overwrite_locked_count <> v_overwrite_count THEN
        RAISE EXCEPTION USING ERRCODE = 'P0001',
            MESSAGE = 'aap_labeling_cross_frame_write_error',
            DETAIL = jsonb_build_object('status_code', 409, 'detail',
                jsonb_build_object('reason', 'target_annotation_changed'))::text;
    END IF;

    FOR v_track IN
        SELECT track.id
        FROM public.scene_tracks AS track
        WHERE track.id = ANY(v_scene_track_ids)
        ORDER BY track.id
        FOR UPDATE
    LOOP
        NULL;
    END LOOP;

    -- Validate each prepared create against its locked source and target task.
    FOR v_target_request, v_ordinal IN
        SELECT value, ordinality
        FROM jsonb_array_elements(p_request -> 'target_annotations') WITH ORDINALITY AS rows(value, ordinality)
        ORDER BY ordinality
    LOOP
        SELECT * INTO v_source
        FROM public.annotations AS annotation
        WHERE annotation.id = (v_target_request ->> 'source_annotation_id')::uuid;
        v_role := 'manual';
        IF v_operation = 'interpolate_range' THEN
            v_role := 'interpolated';
        END IF;
        IF v_target_request ->> 'source' IS DISTINCT FROM v_role
           OR v_target_request ->> 'task_id' = v_source.task_id::text
           OR v_target_request ->> 'annotation_type' IS DISTINCT FROM v_source.annotation_type
           OR v_target_request ->> 'tool_unit_id' IS DISTINCT FROM v_source.tool_unit_id
           OR v_target_request ->> 'class_name' IS DISTINCT FROM v_source.class_name
           OR v_target_request -> 'attributes' IS DISTINCT FROM COALESCE(v_source.attributes, '{}'::jsonb)
           OR v_target_request ->> 'project_id' IS DISTINCT FROM v_project_id::text THEN
            RAISE EXCEPTION 'Cross-frame target does not match its source'
                USING ERRCODE = '22023';
        END IF;
        IF v_operation IN ('propagate', 'propagate_batch') THEN
            SELECT value INTO v_source_request
            FROM jsonb_array_elements(p_request -> 'source_annotations') AS rows(value)
            WHERE value ->> 'annotation_id' = v_source.id::text;
            v_role := 'sample';
            IF (v_source_request ->> 'geometry_type') IN ('box_3d', 'bbox', 'rotated_bbox', 'polygon', 'multi_polygon', 'keypoint') THEN
                v_role := 'derived';
            END IF;
            IF v_target_request -> 'geometry' ->> 'type' IS DISTINCT FROM v_source_request ->> 'geometry_type'
               OR v_target_request ->> 'track_id' IS DISTINCT FROM v_source_request ->> 'target_track_id'
               OR v_target_request ->> 'temporal_role' IS DISTINCT FROM v_role
               OR v_target_request ->> 'video_segment_id' IS DISTINCT FROM v_source.video_segment_id::text
               OR (v_source_request ->> 'geometry_type' <> 'box_3d'
                   AND v_target_request -> 'geometry' IS DISTINCT FROM v_source.geometry)
               OR v_target_request ->> 'source_annotation_id' IS DISTINCT FROM v_source.id::text THEN
                RAISE EXCEPTION 'Invalid propagated Annotation fields'
                    USING ERRCODE = '22023';
            END IF;
        ELSE
            SELECT value INTO v_source_request
            FROM jsonb_array_elements(p_request -> 'source_annotations') AS rows(value)
            WHERE value ->> 'annotation_id' = (p_request -> 'target_annotations' -> 0 ->> 'source_annotation_id');
            IF (v_target_request -> 'geometry' ->> 'type') IS DISTINCT FROM (v_source_request ->> 'geometry_type')
               OR (v_target_request -> 'geometry' ->> 'type') NOT IN ('box_3d', 'bbox', 'rotated_bbox', 'keypoint')
               OR v_target_request ->> 'track_id' IS DISTINCT FROM v_source_request ->> 'target_track_id'
               OR v_target_request ->> 'temporal_role' IS DISTINCT FROM 'derived'
               OR jsonb_typeof(v_target_request -> 'video_segment_id') IS DISTINCT FROM 'null' THEN
                RAISE EXCEPTION 'Invalid interpolated Annotation fields'
                    USING ERRCODE = '22023';
            END IF;
        END IF;
        IF (v_target_request ->> 'annotation_id')::uuid = ANY(v_source_ids)
           OR EXISTS (
               SELECT 1 FROM public.annotations AS annotation
               WHERE annotation.id = (v_target_request ->> 'annotation_id')::uuid
           ) THEN
            RAISE EXCEPTION USING ERRCODE = 'P0001',
                MESSAGE = 'aap_labeling_cross_frame_write_error',
                DETAIL = jsonb_build_object('status_code', 409, 'detail',
                    jsonb_build_object('reason', 'annotation_id_conflict'))::text;
        END IF;
    END LOOP;

    -- Validate each prepared overwrite against its locked source and target task.
    FOR v_overwrite_request, v_ordinal IN
        SELECT value, ordinality
        FROM jsonb_array_elements(v_target_overwrites) WITH ORDINALITY AS rows(value, ordinality)
        ORDER BY ordinality
    LOOP
        SELECT * INTO v_source
        FROM public.annotations AS annotation
        WHERE annotation.id = (v_overwrite_request ->> 'source_annotation_id')::uuid;
        IF v_overwrite_request ->> 'task_id' = v_source.task_id::text
           OR (v_source.geometry ->> 'type') IS DISTINCT FROM (v_overwrite_request -> 'geometry' ->> 'type')
           OR (v_source.geometry ->> 'type') NOT IN ('box_3d', 'bbox', 'rotated_bbox', 'polygon', 'multi_polygon', 'keypoint')
           OR v_overwrite_request ->> 'class_name' IS DISTINCT FROM v_source.class_name
           OR v_overwrite_request ->> 'track_id' IS DISTINCT FROM v_source.track_id
           OR v_overwrite_request ->> 'project_id' IS DISTINCT FROM v_project_id::text THEN
            RAISE EXCEPTION 'Cross-frame overwrite does not match its source'
                USING ERRCODE = '22023';
        END IF;
    END LOOP;

    IF v_operation IN ('propagate', 'propagate_batch') THEN
        v_scene_ordinal := 0;
        FOR v_target_request, v_ordinal IN
            SELECT value, ordinality
            FROM jsonb_array_elements(p_request -> 'target_annotations') WITH ORDINALITY AS rows(value, ordinality)
            ORDER BY ordinality
        LOOP
            SELECT value INTO v_source_request
            FROM jsonb_array_elements(p_request -> 'source_annotations') AS rows(value)
            WHERE value ->> 'annotation_id' = v_target_request ->> 'source_annotation_id';
            SELECT * INTO v_source
            FROM public.annotations AS annotation
            WHERE annotation.id = (v_source_request ->> 'annotation_id')::uuid;
            SELECT COALESCE(array_agg(value), ARRAY[]::text[])
            INTO v_written_fields
            FROM jsonb_array_elements_text(
                COALESCE(v_source_field_map -> v_source.id::text, '[]'::jsonb)
            ) AS fields(value);

            IF jsonb_typeof(v_source_request -> 'expected_track_id') = 'null'
               AND v_source.track_id IS NULL THEN
                UPDATE public.annotations AS annotation
                SET track_id = v_source_request ->> 'target_track_id',
                    version = COALESCE(annotation.version, 1) + 1,
                    updated_at = transaction_timestamp()
                WHERE annotation.id = v_source.id
                  AND annotation.version = (v_source_request ->> 'expected_version')::integer
                RETURNING * INTO v_source;
                IF NOT FOUND THEN
                    RAISE EXCEPTION USING ERRCODE = 'P0001',
                        MESSAGE = 'aap_labeling_cross_frame_write_error',
                        DETAIL = jsonb_build_object('status_code', 409, 'detail',
                            jsonb_build_object('reason', 'annotation_version_conflict',
                                'annotation_id', v_source.id))::text;
                END IF;
                v_written_fields := ARRAY['track_id', 'version', 'updated_at']::text[];
            END IF;

            INSERT INTO public.annotations (
                id, task_id, project_id, video_segment_id, user_id, source,
                annotation_type, tool_unit_id, class_name, geometry, track_id,
                temporal_role, attributes
            ) VALUES (
                (v_target_request ->> 'annotation_id')::uuid,
                (v_target_request ->> 'task_id')::uuid,
                (v_target_request ->> 'project_id')::uuid,
                NULLIF(v_target_request ->> 'video_segment_id', '')::uuid,
                v_actor_id,
                v_target_request ->> 'source',
                v_target_request ->> 'annotation_type',
                v_target_request ->> 'tool_unit_id',
                v_target_request ->> 'class_name',
                v_target_request -> 'geometry',
                v_target_request ->> 'track_id',
                v_target_request ->> 'temporal_role',
                v_target_request -> 'attributes'
            ) RETURNING * INTO v_inserted;

            IF (v_target_request -> 'geometry' ->> 'type') IN ('box_3d', 'bbox', 'rotated_bbox', 'polygon', 'multi_polygon', 'keypoint') THEN
                v_scene_ordinal := v_scene_ordinal + 1;
                SELECT value INTO v_track_request
                FROM jsonb_array_elements(p_request -> 'scene_tracks') WITH ORDINALITY AS rows(value, ordinality)
                WHERE ordinality = v_scene_ordinal;
                v_scene_reply := yoao_labeling_v1.scene_track_domain_command(
                    v_track_request || jsonb_build_object(
                        'schema', 'aap-labeling-scene-track-domain/v1',
                        'action', 'ensure',
                        'actor_id', v_actor_id,
                        'member_change', true
                    )
                );
                IF v_scene_reply ->> 'ok' IS DISTINCT FROM 'true' THEN
                    RAISE EXCEPTION USING ERRCODE = 'P0001',
                        MESSAGE = 'aap_labeling_cross_frame_write_error',
                        DETAIL = jsonb_build_object('status_code', 409, 'detail',
                            jsonb_build_object(
                                'reason', v_scene_reply #>> '{error,code}',
                                'message', v_scene_reply #>> '{error,message}'
                            ))::text;
                END IF;
                v_track_uuid := (v_scene_reply #>> '{data,track,id}')::uuid;
                v_scene_tracks := v_scene_tracks || jsonb_build_array(jsonb_build_object(
                    'track', v_scene_reply #> '{data,track}',
                    'changed', v_scene_reply #> '{data,changed}'
                ));

                IF v_source.scene_track_id IS DISTINCT FROM v_track_uuid
                   OR v_source.temporal_role IS DISTINCT FROM 'keyframe' THEN
                    UPDATE public.annotations AS annotation
                    SET scene_track_id = v_track_uuid,
                        temporal_role = 'keyframe',
                        version = COALESCE(annotation.version, 1)
                            + CASE WHEN annotation.temporal_role IS DISTINCT FROM 'keyframe' THEN 1 ELSE 0 END,
                        updated_at = transaction_timestamp()
                    WHERE annotation.id = v_source.id
                    RETURNING * INTO v_source;
                    v_written_fields := v_written_fields || ARRAY[
                        'scene_track_id', 'temporal_role', 'version', 'updated_at'
                    ]::text[];
                END IF;
                UPDATE public.annotations AS annotation
                SET scene_track_id = v_track_uuid,
                    updated_at = transaction_timestamp()
                WHERE annotation.id = v_inserted.id
                  AND annotation.scene_track_id IS DISTINCT FROM v_track_uuid
                RETURNING * INTO v_inserted;
            END IF;
            v_source_field_map := jsonb_set(
                v_source_field_map,
                ARRAY[v_source.id::text],
                to_jsonb(v_written_fields),
                true
            );
            v_created := v_created || jsonb_build_array(to_jsonb(v_inserted));
        END LOOP;

        FOR v_overwrite_request, v_ordinal IN
            SELECT value, ordinality
            FROM jsonb_array_elements(v_target_overwrites) WITH ORDINALITY AS rows(value, ordinality)
            ORDER BY ordinality
        LOOP
            SELECT value INTO v_source_request
            FROM jsonb_array_elements(p_request -> 'source_annotations') AS rows(value)
            WHERE value ->> 'annotation_id' = v_overwrite_request ->> 'source_annotation_id';
            SELECT * INTO v_source
            FROM public.annotations AS annotation
            WHERE annotation.id = (v_source_request ->> 'annotation_id')::uuid;
            SELECT COALESCE(array_agg(value), ARRAY[]::text[])
            INTO v_written_fields
            FROM jsonb_array_elements_text(
                COALESCE(v_source_field_map -> v_source.id::text, '[]'::jsonb)
            ) AS fields(value);

            UPDATE public.annotations AS annotation
            SET geometry = v_overwrite_request -> 'geometry',
                source = 'manual',
                temporal_role = 'derived',
                confidence = NULL,
                attributes = CASE
                    WHEN annotation.attributes IS NULL OR annotation.attributes = '{}'::jsonb
                    THEN COALESCE(v_source.attributes, '{}'::jsonb)
                    ELSE annotation.attributes
                END,
                version = COALESCE(annotation.version, 1) + 1,
                updated_at = transaction_timestamp()
            WHERE annotation.id = (v_overwrite_request ->> 'annotation_id')::uuid
              AND annotation.version = (v_overwrite_request ->> 'expected_version')::integer
              AND annotation.is_active IS TRUE
              AND annotation.was_cancelled IS FALSE
              AND annotation.is_locked IS FALSE
            RETURNING * INTO v_updated;
            IF NOT FOUND THEN
                RAISE EXCEPTION USING ERRCODE = 'P0001',
                    MESSAGE = 'aap_labeling_cross_frame_write_error',
                    DETAIL = jsonb_build_object('status_code', 409, 'detail',
                        jsonb_build_object('reason', 'annotation_version_conflict',
                            'annotation_id', (v_overwrite_request ->> 'annotation_id')::uuid))::text;
            END IF;

            v_scene_ordinal := v_scene_ordinal + 1;
            SELECT value INTO v_track_request
            FROM jsonb_array_elements(p_request -> 'scene_tracks') WITH ORDINALITY AS rows(value, ordinality)
            WHERE ordinality = v_scene_ordinal;
            v_scene_reply := yoao_labeling_v1.scene_track_domain_command(
                v_track_request || jsonb_build_object(
                    'schema', 'aap-labeling-scene-track-domain/v1',
                    'action', 'ensure',
                    'actor_id', v_actor_id,
                    'member_change', true
                )
            );
            IF v_scene_reply ->> 'ok' IS DISTINCT FROM 'true' THEN
                RAISE EXCEPTION USING ERRCODE = 'P0001',
                    MESSAGE = 'aap_labeling_cross_frame_write_error',
                    DETAIL = jsonb_build_object('status_code', 409, 'detail',
                        jsonb_build_object(
                            'reason', v_scene_reply #>> '{error,code}',
                            'message', v_scene_reply #>> '{error,message}'
                        ))::text;
            END IF;
            v_track_uuid := (v_scene_reply #>> '{data,track,id}')::uuid;
            v_scene_tracks := v_scene_tracks || jsonb_build_array(jsonb_build_object(
                'track', v_scene_reply #> '{data,track}',
                'changed', v_scene_reply #> '{data,changed}'
            ));

            IF v_source.scene_track_id IS DISTINCT FROM v_track_uuid
               OR v_source.temporal_role IS DISTINCT FROM 'keyframe' THEN
                UPDATE public.annotations AS annotation
                SET scene_track_id = v_track_uuid,
                    temporal_role = 'keyframe',
                    version = COALESCE(annotation.version, 1)
                        + CASE WHEN annotation.temporal_role IS DISTINCT FROM 'keyframe' THEN 1 ELSE 0 END,
                    updated_at = transaction_timestamp()
                WHERE annotation.id = v_source.id
                RETURNING * INTO v_source;
                v_written_fields := ARRAY(
                    SELECT DISTINCT field_name
                    FROM unnest(
                        v_written_fields || ARRAY[
                            'scene_track_id', 'temporal_role', 'version', 'updated_at'
                        ]::text[]
                    ) AS field_name
                );
            END IF;
            IF v_updated.scene_track_id IS DISTINCT FROM v_track_uuid THEN
                UPDATE public.annotations AS annotation
                SET scene_track_id = v_track_uuid,
                    updated_at = transaction_timestamp()
                WHERE annotation.id = v_updated.id
                RETURNING * INTO v_updated;
            END IF;

            v_source_field_map := jsonb_set(
                v_source_field_map,
                ARRAY[v_source.id::text],
                to_jsonb(v_written_fields),
                true
            );
            v_overwritten := v_overwritten || jsonb_build_array(to_jsonb(v_updated));
        END LOOP;
    ELSE
        FOR v_target_request, v_ordinal IN
            SELECT value, ordinality
            FROM jsonb_array_elements(p_request -> 'target_annotations') WITH ORDINALITY AS rows(value, ordinality)
            ORDER BY ordinality
        LOOP
            INSERT INTO public.annotations (
                id, task_id, project_id, user_id, source,
                annotation_type, tool_unit_id, class_name, geometry, track_id,
                temporal_role, attributes
            ) VALUES (
                (v_target_request ->> 'annotation_id')::uuid,
                (v_target_request ->> 'task_id')::uuid,
                (v_target_request ->> 'project_id')::uuid,
                v_actor_id,
                'interpolated',
                v_target_request ->> 'annotation_type',
                v_target_request ->> 'tool_unit_id',
                v_target_request ->> 'class_name',
                v_target_request -> 'geometry',
                v_target_request ->> 'track_id',
                'derived',
                v_target_request -> 'attributes'
            ) RETURNING * INTO v_inserted;
            v_created := v_created || jsonb_build_array(to_jsonb(v_inserted));
        END LOOP;

        SELECT value INTO v_track_request
        FROM jsonb_array_elements(p_request -> 'scene_tracks') WITH ORDINALITY AS rows(value, ordinality)
        WHERE ordinality = 1;
        v_scene_reply := yoao_labeling_v1.scene_track_domain_command(
            v_track_request || jsonb_build_object(
                'schema', 'aap-labeling-scene-track-domain/v1',
                'action', 'ensure',
                'actor_id', v_actor_id,
                'member_change', true
            )
        );
        IF v_scene_reply ->> 'ok' IS DISTINCT FROM 'true' THEN
            RAISE EXCEPTION USING ERRCODE = 'P0001',
                MESSAGE = 'aap_labeling_cross_frame_write_error',
                DETAIL = jsonb_build_object('status_code', 409, 'detail',
                    jsonb_build_object(
                        'reason', v_scene_reply #>> '{error,code}',
                        'message', v_scene_reply #>> '{error,message}'
                    ))::text;
        END IF;
        v_track_uuid := (v_scene_reply #>> '{data,track,id}')::uuid;
        v_scene_tracks := v_scene_tracks || jsonb_build_array(jsonb_build_object(
            'track', v_scene_reply #> '{data,track}',
            'changed', v_scene_reply #> '{data,changed}'
        ));

        FOR v_source_request, v_ordinal IN
            SELECT value, ordinality
            FROM jsonb_array_elements(p_request -> 'source_annotations') WITH ORDINALITY AS rows(value, ordinality)
            ORDER BY ordinality
        LOOP
            SELECT * INTO v_source
            FROM public.annotations AS annotation
            WHERE annotation.id = (v_source_request ->> 'annotation_id')::uuid;
            v_written_fields := ARRAY[]::text[];
            IF v_source.scene_track_id IS DISTINCT FROM v_track_uuid
               OR v_source.temporal_role IS DISTINCT FROM 'keyframe' THEN
                UPDATE public.annotations AS annotation
                SET scene_track_id = v_track_uuid,
                    temporal_role = 'keyframe',
                    version = COALESCE(annotation.version, 1)
                        + CASE WHEN annotation.temporal_role IS DISTINCT FROM 'keyframe' THEN 1 ELSE 0 END,
                    updated_at = transaction_timestamp()
                WHERE annotation.id = v_source.id
                RETURNING * INTO v_source;
                v_written_fields := ARRAY[
                    'scene_track_id', 'temporal_role', 'version', 'updated_at'
                ]::text[];
            END IF;
            v_source_field_map := jsonb_set(
                v_source_field_map,
                ARRAY[v_source.id::text],
                to_jsonb(v_written_fields),
                true
            );
        END LOOP;
        FOR v_target_request, v_ordinal IN
            SELECT value, ordinality
            FROM jsonb_array_elements(p_request -> 'target_annotations') WITH ORDINALITY AS rows(value, ordinality)
            ORDER BY ordinality
        LOOP
            UPDATE public.annotations AS annotation
            SET scene_track_id = v_track_uuid,
                updated_at = transaction_timestamp()
            WHERE annotation.id = (v_target_request ->> 'annotation_id')::uuid
              AND annotation.scene_track_id IS DISTINCT FROM v_track_uuid
            RETURNING * INTO v_inserted;
            v_created := jsonb_set(
                v_created,
                ARRAY[(v_ordinal - 1)::text],
                to_jsonb(v_inserted),
                false
            );
        END LOOP;
    END IF;

    FOR v_source_request, v_ordinal IN
        SELECT value, ordinality
        FROM jsonb_array_elements(p_request -> 'source_annotations') WITH ORDINALITY AS rows(value, ordinality)
        ORDER BY ordinality
    LOOP
        SELECT * INTO v_source
        FROM public.annotations AS annotation
        WHERE annotation.id = (v_source_request ->> 'annotation_id')::uuid;
        v_sources := v_sources || jsonb_build_array(jsonb_build_object(
            'annotation_id', v_source.id,
            'version', v_source.version,
            'track_id', v_source.track_id,
            'scene_track_id', v_source.scene_track_id,
            'temporal_role', v_source.temporal_role,
            'updated_at', v_source.updated_at,
            'written_fields', COALESCE(v_source_field_map -> v_source.id::text, '[]'::jsonb)
        ));
    END LOOP;

    v_data := jsonb_build_object(
        'annotations', v_created,
        'sources', v_sources,
        'scene_tracks', v_scene_tracks
    );
    IF v_has_overwrites_key THEN
        v_data := v_data || jsonb_build_object('overwritten_annotations', v_overwritten);
    END IF;

    RETURN jsonb_build_object(
        'schema', 'aap-labeling-cross-frame-writes/v1',
        'ok', true,
        'request', p_request,
        'data', v_data
    );
END;
$function$

;
-- aap-statement-break
CREATE OR REPLACE FUNCTION yoao_jobs_v1.active_cross_frame_job(p_actor_id uuid, p_key text)
 RETURNS TABLE(id uuid, kind character varying, project_id uuid, retained_project_id uuid, user_id uuid, status character varying, progress_pct integer, payload jsonb, result jsonb, error_message text, celery_task_id character varying, started_at timestamp with time zone, completed_at timestamp with time zone, created_at timestamp with time zone, updated_at timestamp with time zone)
 LANGUAGE sql
 STABLE SECURITY DEFINER
 SET search_path TO 'pg_catalog', 'pg_temp'
AS $function$
    SELECT
        job.id,
        job.kind,
        job.project_id,
        job.retained_project_id,
        job.user_id,
        job.status,
        job.progress_pct,
        job.payload,
        job.result,
        job.error_message,
        job.celery_task_id,
        job.started_at,
        job.completed_at,
        job.created_at,
        job.updated_at
    FROM public.async_jobs AS job
    WHERE job.kind IN ('point_cloud_cross_frame', 'scene_cross_frame')
      AND job.user_id = p_actor_id
      AND job.status IN ('pending', 'running')
      AND job.payload ->> 'singleflight_key' = p_key
    ORDER BY job.created_at DESC
    LIMIT 1
$function$

-- aap-statement-break

CREATE OR REPLACE FUNCTION yoao_jobs_v1.cross_frame_birth_identity_matches(p_id uuid, p_project uuid, p_actor uuid, p_payload jsonb)
 RETURNS boolean
 LANGUAGE sql
 STABLE STRICT SECURITY DEFINER
 SET search_path TO 'pg_catalog', 'pg_temp'
AS $function$
    SELECT NOT EXISTS (
        SELECT 1 FROM public.async_jobs AS j WHERE j.id=p_id AND (
            j.kind NOT IN ('point_cloud_cross_frame', 'scene_cross_frame') OR j.project_id IS DISTINCT FROM p_project
            OR j.user_id IS DISTINCT FROM p_actor OR j.payload IS DISTINCT FROM p_payload
        )
    ) AND (p_payload->>'parent_job_id' IS NULL OR EXISTS (
        SELECT 1 FROM public.async_jobs AS parent
        WHERE parent.id = CASE WHEN p_payload->>'parent_job_id' ~
            '^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$'
            THEN (p_payload->>'parent_job_id')::uuid END
          AND parent.id<>p_id AND parent.kind IN ('point_cloud_cross_frame', 'scene_cross_frame')
          AND parent.project_id=p_project AND parent.user_id=p_actor
          AND parent.status IN ('completed','failed','cancelled')
          AND parent.payload->'scene_id'=p_payload->'scene_id'
          AND parent.payload->'source_task_id'=p_payload->'source_task_id'
          AND pg_catalog.jsonb_path_query_array(parent.payload,'$.sources[*].annotation_id')
              @> pg_catalog.jsonb_path_query_array(p_payload,'$.sources[*].annotation_id')
          AND pg_catalog.jsonb_path_query_array(parent.payload,'$.sources[*].annotation_id')
              <@ pg_catalog.jsonb_path_query_array(p_payload,'$.sources[*].annotation_id')
          AND pg_catalog.jsonb_path_query_array(parent.result,'$.items[*] ? (@.status == "failed" || @.status == "stale").frame_index')
              @> pg_catalog.jsonb_path_query_array(p_payload,'$.targets[*].frame_index')
    ))
$function$

-- aap-statement-break

CREATE OR REPLACE FUNCTION yoao_jobs_v1.cross_frame_job_birth(p_id uuid, p_project uuid, p_actor uuid, p_payload jsonb)
 RETURNS TABLE(matches boolean, dataset_ids uuid[])
 LANGUAGE sql
 STABLE SECURITY DEFINER
 SET search_path TO 'pg_catalog', 'pg_temp'
AS $function$
    SELECT EXISTS (
        SELECT 1 FROM public.async_jobs AS job
        WHERE job.id=b.job_id AND job.kind=b.kind AND job.project_id=b.project_id AND job.user_id=b.actor_id
          AND p_project=job.project_id AND p_actor=job.user_id
          AND b.payload_sha256=yoao_jobs_v1.worker_job_scope_digest(b.kind,p_payload)
    ), b.dataset_ids FROM yoao_jobs_v1.fixture_worker_job_datasets AS b
    WHERE b.job_id=p_id AND b.kind IN ('point_cloud_cross_frame', 'scene_cross_frame')
$function$

-- aap-statement-break

CREATE OR REPLACE FUNCTION yoao_jobs_v1.cross_frame_job_count(p_actor_id uuid, p_scene_id text)
 RETURNS bigint
 LANGUAGE sql
 STABLE SECURITY DEFINER
 SET search_path TO 'pg_catalog', 'pg_temp'
AS $function$
    SELECT pg_catalog.count(*)
    FROM public.async_jobs AS job
    WHERE job.kind IN ('point_cloud_cross_frame', 'scene_cross_frame')
      AND job.user_id = p_actor_id
      AND job.payload ->> 'scene_id' = p_scene_id
$function$

-- aap-statement-break

CREATE OR REPLACE FUNCTION yoao_jobs_v1.cross_frame_job_page(p_actor_id uuid, p_scene_id text, p_limit integer)
 RETURNS TABLE(id uuid, kind character varying, project_id uuid, retained_project_id uuid, user_id uuid, status character varying, progress_pct integer, payload jsonb, result jsonb, error_message text, celery_task_id character varying, started_at timestamp with time zone, completed_at timestamp with time zone, created_at timestamp with time zone, updated_at timestamp with time zone)
 LANGUAGE plpgsql
 STABLE SECURITY DEFINER
 SET search_path TO 'pg_catalog', 'pg_temp'
AS $function$
BEGIN
    IF p_limit IS NULL OR p_limit < 1 OR p_limit > 50 THEN
        RAISE EXCEPTION USING ERRCODE = '22023', MESSAGE = 'invalid cross-frame page limit';
    END IF;
    RETURN QUERY
    SELECT
        job.id,
        job.kind,
        job.project_id,
        job.retained_project_id,
        job.user_id,
        job.status,
        job.progress_pct,
        job.payload,
        job.result,
        job.error_message,
        job.celery_task_id,
        job.started_at,
        job.completed_at,
        job.created_at,
        job.updated_at
    FROM public.async_jobs AS job
    WHERE job.kind IN ('point_cloud_cross_frame', 'scene_cross_frame')
      AND job.user_id = p_actor_id
      AND job.payload ->> 'scene_id' = p_scene_id
    ORDER BY job.created_at DESC
    LIMIT p_limit;
END;
$function$

-- aap-statement-break

CREATE OR REPLACE FUNCTION yoao_jobs_v1.fixture_job_dataset_scope(p_id uuid, p_kind text, p_payload jsonb, p_project_id uuid, p_user_id uuid)
 RETURNS jsonb
 LANGUAGE plpgsql
 SET search_path TO 'pg_catalog', 'pg_temp'
AS $function$
DECLARE v_datasets uuid[];
BEGIN
    IF p_kind IN ('prediction_retry','point_cloud_cross_frame','scene_cross_frame') THEN
        SELECT binding.dataset_ids INTO v_datasets FROM yoao_jobs_v1.fixture_worker_job_datasets AS binding
        WHERE binding.job_id=p_id AND binding.kind=p_kind AND binding.project_id=p_project_id
          AND binding.actor_id=p_user_id AND binding.payload_sha256=yoao_jobs_v1.worker_job_scope_digest(p_kind,p_payload);
    ELSIF p_kind='export' THEN
        SELECT scope.dataset_ids INTO v_datasets FROM public.image_export_scopes AS scope
        WHERE scope.job_id=p_id AND scope.job_born
          AND (p_project_id IS NULL OR scope.project_id=p_project_id)
          AND (p_user_id IS NULL OR scope.actor_id=p_user_id);
    ELSIF p_kind='batch_predict' THEN
        SELECT binding.dataset_ids INTO v_datasets
        FROM yoao_jobs_v1.fixture_prediction_job_datasets AS binding
        JOIN yoao_jobs_v1.fixture_prediction_job_births AS birth ON birth.job_id=binding.job_id
        WHERE binding.job_id=p_id AND birth.kind=p_kind
          AND birth.project_id IS NOT DISTINCT FROM p_project_id AND birth.actor_id IS NOT DISTINCT FROM p_user_id;
    END IF;
    IF v_datasets IS NOT NULL THEN
        RETURN pg_catalog.jsonb_build_object('kind','datasets','dataset_ids',pg_catalog.to_jsonb(v_datasets));
    END IF;
    RETURN yoao_jobs_v1.fixture_dataset_job_scope(p_id,p_kind,p_payload,p_project_id,p_user_id);
END
$function$

-- aap-statement-break

CREATE OR REPLACE FUNCTION yoao_jobs_v1.record_worker_job_dataset_scope()
 RETURNS trigger
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'pg_catalog', 'pg_temp'
AS $function$
DECLARE v_datasets uuid[];
BEGIN
    IF EXISTS (SELECT 1 FROM yoao_jobs_v1.fixture_worker_job_datasets WHERE job_id=NEW.id) THEN
        RAISE EXCEPTION USING ERRCODE='23514', MESSAGE='fixture_worker_job_identity_reused';
    END IF;
    IF NEW.project_id IS NULL OR NEW.user_id IS NULL THEN RETURN NEW; END IF;
    CASE NEW.kind
        WHEN 'prediction_retry' THEN
            v_datasets := yoao_jobs_v1.retry_born_dataset_scope(NEW.id,NEW.project_id,NEW.user_id,NEW.payload);
        WHEN 'point_cloud_cross_frame', 'scene_cross_frame' THEN
            v_datasets := yoao_assets_v1.cross_frame_born_dataset_scope(NEW.id,NEW.project_id,NEW.user_id,NEW.payload);
        ELSE RETURN NEW;
    END CASE;
    IF v_datasets IS NOT NULL THEN
        INSERT INTO yoao_jobs_v1.fixture_worker_job_datasets(job_id,kind,project_id,actor_id,dataset_ids,payload_sha256)
        VALUES (NEW.id,NEW.kind,NEW.project_id,NEW.user_id,v_datasets,yoao_jobs_v1.worker_job_scope_digest(NEW.kind,NEW.payload));
    END IF;
    RETURN NEW;
END
$function$

-- aap-statement-break
-- aap-statement-break
ALTER TABLE yoao_jobs_v1.fixture_worker_job_datasets
    DROP CONSTRAINT IF EXISTS fixture_worker_job_datasets_kind_check;
-- aap-statement-break
ALTER TABLE yoao_jobs_v1.fixture_worker_job_datasets
    ADD CONSTRAINT fixture_worker_job_datasets_kind_check
    CHECK (kind IN ('prediction_retry', 'point_cloud_cross_frame', 'scene_cross_frame'));
-- aap-statement-break
DROP TRIGGER IF EXISTS fixture_dataset_job_anchor_insert ON public.async_jobs;
-- aap-statement-break
CREATE TRIGGER fixture_dataset_job_anchor_insert
    BEFORE INSERT ON public.async_jobs
    FOR EACH ROW
    WHEN ((NEW.kind)::text NOT IN ('prediction_retry', 'point_cloud_cross_frame', 'scene_cross_frame'))
    EXECUTE FUNCTION yoao_fixture_v1.guard_dataset_job_anchor();
-- aap-statement-break
DROP TRIGGER IF EXISTS fixture_dataset_job_worker_anchor_insert ON public.async_jobs;
-- aap-statement-break
CREATE TRIGGER fixture_dataset_job_worker_anchor_insert
    AFTER INSERT ON public.async_jobs
    FOR EACH ROW
    WHEN ((NEW.kind)::text IN ('prediction_retry', 'point_cloud_cross_frame', 'scene_cross_frame'))
    EXECUTE FUNCTION yoao_fixture_v1.guard_dataset_job_anchor();
-- aap-statement-break
DROP TRIGGER IF EXISTS aap_worker_job_retain_deletion ON public.async_jobs;
-- aap-statement-break
CREATE TRIGGER aap_worker_job_retain_deletion
    BEFORE DELETE ON public.async_jobs
    FOR EACH ROW
    WHEN ((OLD.kind)::text IN ('prediction_retry', 'point_cloud_cross_frame', 'scene_cross_frame'))
    EXECUTE FUNCTION yoao_jobs_v1.retain_unsettled_worker_deletion();
