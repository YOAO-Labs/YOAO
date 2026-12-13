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
    v_sensor_role text;
    v_sensor_dataset_item_id uuid;
    v_sensor_visibility text;
    v_calibration_revision integer;
    v_calibration_digest text;
    v_target_scene_track_id uuid;
    v_expected_track_revision integer;
    v_target_track public.scene_tracks%ROWTYPE;
    v_old_track public.scene_tracks%ROWTYPE;
    v_track_owner_sensor_role text;
    v_lock_track_id uuid;
    v_effective_annotation_type text;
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
            FOREACH v_key IN ARRAY ARRAY[
                'calibration_digest', 'calibration_revision', 'scene_track_id',
                'sensor_dataset_item_id', 'sensor_role', 'sensor_visibility',
                'temporal_role'
            ]::text[] LOOP
                IF p_request ? v_key THEN
                    v_expected_keys := array_append(v_expected_keys, v_key);
                END IF;
            END LOOP;
        WHEN 'update' THEN
            v_expected_keys := ARRAY[
                'actor_id', 'annotation_id', 'expected_version', 'operation',
                'project_id', 'schema', 'task_id', 'track_id'
            ]::text[];
            FOREACH v_key IN ARRAY ARRAY[
                'attributes', 'attributes_meta', 'calibration_digest',
                'calibration_revision', 'class_name', 'confidence',
                'geometry', 'is_hidden', 'is_locked', 'sensor_visibility', 'z_order'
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
        WHEN 'link_scene_track' THEN
            v_expected_keys := ARRAY[
                'actor_id', 'annotation_id', 'expected_version', 'operation',
                'project_id', 'schema', 'target_scene_track_id', 'task_id'
            ]::text[];
            FOREACH v_key IN ARRAY ARRAY[
                'calibration_digest', 'calibration_revision', 'expected_track_revision'
            ]::text[] LOOP
                IF p_request ? v_key THEN
                    v_expected_keys := array_append(v_expected_keys, v_key);
                END IF;
            END LOOP;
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

    IF v_operation IN ('create', 'update', 'bind_scene_track_member', 'delete', 'link_scene_track') THEN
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
           OR jsonb_typeof(p_request -> 'track_id') NOT IN ('string', 'null')
           OR (p_request ? 'sensor_role'
               AND jsonb_typeof(p_request -> 'sensor_role') NOT IN ('string', 'null'))
           OR (p_request ? 'sensor_dataset_item_id'
               AND jsonb_typeof(p_request -> 'sensor_dataset_item_id') NOT IN ('string', 'null'))
           OR (p_request ? 'sensor_visibility'
               AND jsonb_typeof(p_request -> 'sensor_visibility') NOT IN ('string', 'null'))
           OR (p_request ? 'calibration_revision'
               AND (jsonb_typeof(p_request -> 'calibration_revision') NOT IN ('number', 'null')
                    OR (jsonb_typeof(p_request -> 'calibration_revision') = 'number'
                        AND p_request ->> 'calibration_revision' !~ '^[1-9][0-9]*$')))
           OR (p_request ? 'calibration_digest'
               AND jsonb_typeof(p_request -> 'calibration_digest') NOT IN ('string', 'null'))
           OR (p_request ? 'scene_track_id'
               AND jsonb_typeof(p_request -> 'scene_track_id') NOT IN ('string', 'null'))
           OR (p_request ? 'temporal_role'
               AND (jsonb_typeof(p_request -> 'temporal_role') NOT IN ('string', 'null')
                    OR (jsonb_typeof(p_request -> 'temporal_role') = 'string'
                        AND p_request ->> 'temporal_role' NOT IN ('keyframe', 'derived', 'sample')))) THEN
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
        v_sensor_role := CASE WHEN p_request ? 'sensor_role' THEN p_request ->> 'sensor_role' ELSE NULL END;
        v_sensor_dataset_item_id := CASE WHEN p_request ? 'sensor_dataset_item_id' THEN (p_request ->> 'sensor_dataset_item_id')::uuid ELSE NULL END;
        v_sensor_visibility := CASE WHEN p_request ? 'sensor_visibility' THEN p_request ->> 'sensor_visibility' ELSE NULL END;
        v_calibration_revision := CASE
            WHEN p_request ? 'calibration_revision' AND jsonb_typeof(p_request -> 'calibration_revision') = 'number'
            THEN (p_request ->> 'calibration_revision')::integer ELSE NULL END;
        v_calibration_digest := CASE WHEN p_request ? 'calibration_digest' THEN p_request ->> 'calibration_digest' ELSE NULL END;
        v_scene_track_id := CASE WHEN p_request ? 'scene_track_id' THEN (p_request ->> 'scene_track_id')::uuid ELSE NULL END;
        v_effective_annotation_type := COALESCE(NULLIF(v_geometry ->> 'type', ''), p_request ->> 'annotation_type');
        IF v_sensor_role IS NULL THEN
            IF v_sensor_dataset_item_id IS NOT NULL
               OR v_sensor_visibility IS NOT NULL
               OR v_calibration_revision IS NOT NULL
               OR v_calibration_digest IS NOT NULL THEN
                RAISE EXCEPTION 'Invalid Annotation camera context' USING ERRCODE = '22023';
            END IF;
        ELSE
            IF v_sensor_role NOT LIKE 'camera_%'
               OR char_length(v_sensor_role) NOT BETWEEN 8 AND 50
               OR v_sensor_dataset_item_id IS NULL
               OR v_sensor_visibility IS NULL
               OR v_sensor_visibility NOT IN ('visible', 'occluded', 'truncated', 'unknown')
               OR ((v_calibration_revision IS NULL) IS DISTINCT FROM (v_calibration_digest IS NULL))
               OR (v_calibration_digest IS NOT NULL AND char_length(v_calibration_digest) <> 64) THEN
                RAISE EXCEPTION 'Invalid Annotation camera context' USING ERRCODE = '22023';
            END IF;
            IF v_effective_annotation_type NOT IN ('bbox', 'rotated_bbox', 'polygon', 'multi_polygon', 'polyline', 'keypoint')
               OR (v_geometry ->> 'type') IS DISTINCT FROM v_effective_annotation_type THEN
                RAISE EXCEPTION USING ERRCODE = 'P0001',
                    MESSAGE = 'aap_annotation_write_error',
                    DETAIL = jsonb_build_object(
                        'status_code', 422,
                        'detail', 'camera annotations only support 2D vector geometry types'
                    )::text;
            END IF;
        END IF;
        IF v_track_id IS NOT NULL
           AND (length(v_track_id) = 0 OR length(v_track_id) > 64) THEN
            RAISE EXCEPTION 'Invalid Annotation Scene Track identity' USING ERRCODE = '22023';
        END IF;
        IF v_scene_track_id IS NOT NULL THEN
            SELECT * INTO v_target_track
            FROM public.scene_tracks AS st
            WHERE st.id = v_scene_track_id
            FOR UPDATE;
            IF NOT FOUND OR v_target_track.project_id IS DISTINCT FROM v_project_id THEN
                RAISE EXCEPTION USING ERRCODE = 'P0001',
                    MESSAGE = 'aap_annotation_write_error',
                    DETAIL = jsonb_build_object('status_code', 404, 'detail', 'Scene Track not found')::text;
            END IF;
            IF v_target_track.retired_at IS NOT NULL THEN
                RAISE EXCEPTION USING ERRCODE = 'P0001',
                    MESSAGE = 'aap_annotation_write_error',
                    DETAIL = jsonb_build_object(
                        'status_code', 409,
                        'detail', jsonb_build_object(
                            'reason', 'track_retired',
                            'message', 'retired Scene Track cannot accept active members'
                        )
                    )::text;
            END IF;
            IF (v_sensor_role IS NULL AND v_target_track.owner_sensor_role IS NOT NULL)
               OR (v_sensor_role IS NOT NULL
                   AND v_target_track.owner_sensor_role IS NOT NULL
                   AND v_target_track.owner_sensor_role IS DISTINCT FROM v_sensor_role) THEN
                RAISE EXCEPTION USING ERRCODE = 'P0001',
                    MESSAGE = 'aap_annotation_write_error',
                    DETAIL = jsonb_build_object(
                        'status_code', 409,
                        'detail', jsonb_build_object(
                            'reason', 'track_sensor_scope_conflict',
                            'message', 'Scene Track belongs to a different sensor scope'
                        )
                    )::text;
            END IF;
            IF v_track_id IS NOT NULL AND v_track_id IS DISTINCT FROM v_target_track.track_id THEN
                RAISE EXCEPTION USING ERRCODE = 'P0001',
                    MESSAGE = 'aap_annotation_write_error',
                    DETAIL = jsonb_build_object(
                        'status_code', 409,
                        'detail', jsonb_build_object(
                            'reason', 'member_identity_mismatch',
                            'message', 'Annotation track_id does not match Scene Track'
                        )
                    )::text;
            END IF;
            IF v_class_name IS DISTINCT FROM v_target_track.class_name THEN
                RAISE EXCEPTION USING ERRCODE = 'P0001',
                    MESSAGE = 'aap_annotation_write_error',
                    DETAIL = jsonb_build_object(
                        'status_code', 409,
                        'detail', jsonb_build_object(
                            'reason', 'track_class_conflict',
                            'message', 'Scene Track class does not match the annotation class'
                        )
                    )::text;
            END IF;
            v_track_id := v_target_track.track_id;
            IF v_sensor_role IS NOT NULL THEN
                IF EXISTS (
                    SELECT 1
                    FROM public.annotations AS existing
                    WHERE existing.task_id = v_task_id
                      AND existing.scene_track_id = v_scene_track_id
                      AND existing.sensor_role = v_sensor_role
                      AND existing.annotation_type = v_effective_annotation_type
                      AND existing.is_active IS TRUE
                      AND existing.was_cancelled IS FALSE
                ) THEN
                    RAISE EXCEPTION USING ERRCODE = 'P0001',
                        MESSAGE = 'aap_annotation_write_error',
                        DETAIL = jsonb_build_object(
                            'status_code', 409,
                            'detail', jsonb_build_object(
                                'reason', 'camera_member_duplicate',
                                'message', 'Scene Track already has an active camera annotation of this type on this frame'
                            )
                        )::text;
                END IF;
            ELSE
                IF EXISTS (
                    SELECT 1
                    FROM public.annotations AS existing
                    WHERE existing.task_id = v_task_id
                      AND existing.scene_track_id = v_scene_track_id
                      AND existing.sensor_role IS NULL
                      AND existing.is_active IS TRUE
                      AND existing.was_cancelled IS FALSE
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
            END IF;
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

        IF p_request ? 'temporal_role' AND jsonb_typeof(p_request -> 'temporal_role') = 'string' THEN
            v_temporal_role := p_request ->> 'temporal_role';
        ELSIF v_scene_track_id IS NOT NULL
              AND v_sensor_role IS NOT NULL
              AND v_target_track.owner_sensor_role IS NULL THEN
            v_temporal_role := 'sample';
        ELSIF v_track_id IS NOT NULL
              AND (v_geometry ->> 'type') IN ('box_3d', 'bbox', 'rotated_bbox', 'polygon', 'multi_polygon', 'keypoint') THEN
            v_temporal_role := 'keyframe';
        ELSE
            v_temporal_role := 'sample';
        END IF;

        INSERT INTO public.annotations (
            id, task_id, project_id, video_segment_id, user_id, source,
            annotation_type, tool_unit_id, class_name, geometry, confidence,
            parent_prediction_id, parent_annotation_id, track_id, scene_track_id,
            sensor_role, sensor_dataset_item_id, sensor_visibility,
            calibration_revision, calibration_digest,
            temporal_role, lead_time, was_cancelled, ground_truth, is_active,
            attributes, attributes_meta, z_order, is_locked, is_hidden, version
        ) VALUES (
            v_annotation_id, v_task_id, v_project_id, v_video_segment_id, v_actor_id,
            CASE WHEN v_parent_prediction_id IS NOT NULL THEN 'prediction_based' ELSE 'manual' END,
            v_effective_annotation_type,
            p_request ->> 'tool_unit_id', v_class_name, v_geometry, v_confidence,
            v_parent_prediction_id, v_parent_annotation_id, v_track_id, v_scene_track_id,
            v_sensor_role, v_sensor_dataset_item_id, v_sensor_visibility,
            v_calibration_revision, v_calibration_digest,
            v_temporal_role,
            v_lead_time, false, false, true, v_attributes, '{}'::jsonb,
            0, false, false, 1
        );

        IF v_scene_track_id IS NOT NULL THEN
            UPDATE public.scene_tracks AS st
            SET revision = COALESCE(st.revision, 1) + 1,
                updated_at = transaction_timestamp()
            WHERE st.id = v_scene_track_id;
        END IF;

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
        SELECT annotation.annotation_type, annotation.class_name, annotation.geometry, annotation.id, annotation.is_active, annotation.is_locked, annotation.project_id, annotation.scene_track_id, annotation.sensor_role, annotation.task_id, annotation.temporal_role, annotation.track_id, annotation.version INTO v_annotation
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
           AND jsonb_typeof(p_request -> 'is_hidden') NOT IN ('boolean', 'null')
           OR p_request ? 'sensor_visibility'
           AND (jsonb_typeof(p_request -> 'sensor_visibility') NOT IN ('string', 'null')
                OR (jsonb_typeof(p_request -> 'sensor_visibility') = 'string'
                    AND p_request ->> 'sensor_visibility' NOT IN ('visible', 'occluded', 'truncated', 'unknown')))
           OR p_request ? 'calibration_revision'
           AND (jsonb_typeof(p_request -> 'calibration_revision') NOT IN ('number', 'null')
                OR (jsonb_typeof(p_request -> 'calibration_revision') = 'number'
                    AND p_request ->> 'calibration_revision' !~ '^[1-9][0-9]*$'))
           OR p_request ? 'calibration_digest'
           AND (jsonb_typeof(p_request -> 'calibration_digest') NOT IN ('string', 'null')
                OR (jsonb_typeof(p_request -> 'calibration_digest') = 'string'
                    AND char_length(p_request ->> 'calibration_digest') <> 64)) THEN
            RAISE EXCEPTION 'Invalid Annotation update fields' USING ERRCODE = '22023';
        END IF;

        v_sensor_visibility := CASE
            WHEN p_request ? 'sensor_visibility' AND jsonb_typeof(p_request -> 'sensor_visibility') = 'string'
            THEN p_request ->> 'sensor_visibility' ELSE NULL END;
        v_calibration_revision := CASE
            WHEN p_request ? 'calibration_revision' AND jsonb_typeof(p_request -> 'calibration_revision') = 'number'
            THEN (p_request ->> 'calibration_revision')::integer ELSE NULL END;
        v_calibration_digest := CASE
            WHEN p_request ? 'calibration_digest' AND jsonb_typeof(p_request -> 'calibration_digest') = 'string'
            THEN p_request ->> 'calibration_digest' ELSE NULL END;
        IF (v_calibration_revision IS NULL) IS DISTINCT FROM (v_calibration_digest IS NULL) THEN
            RAISE EXCEPTION 'Invalid Annotation calibration update' USING ERRCODE = '22023';
        END IF;
        IF v_annotation.sensor_role IS NULL
           AND (v_sensor_visibility IS NOT NULL OR v_calibration_revision IS NOT NULL) THEN
            RAISE EXCEPTION 'Invalid Annotation camera update on primary row' USING ERRCODE = '22023';
        END IF;

        v_geometry := CASE WHEN jsonb_typeof(p_request -> 'geometry') = 'object'
            THEN p_request -> 'geometry' ELSE NULL END;
        v_class_name := CASE WHEN jsonb_typeof(p_request -> 'class_name') = 'string'
            THEN p_request ->> 'class_name' ELSE NULL END;
        v_track_id := p_request ->> 'track_id';
        v_track_owner_sensor_role := NULL;
        IF v_annotation.scene_track_id IS NOT NULL THEN
            SELECT st.owner_sensor_role INTO v_track_owner_sensor_role
            FROM public.scene_tracks AS st
            WHERE st.id = v_annotation.scene_track_id;
        END IF;
        IF v_annotation.sensor_role IS NOT NULL AND v_geometry IS NOT NULL THEN
            v_effective_annotation_type := COALESCE(NULLIF(v_geometry ->> 'type', ''), '');
            IF v_effective_annotation_type NOT IN ('bbox', 'rotated_bbox', 'polygon', 'multi_polygon', 'polyline', 'keypoint') THEN
                RAISE EXCEPTION USING ERRCODE = 'P0001',
                    MESSAGE = 'aap_annotation_write_error',
                    DETAIL = jsonb_build_object(
                        'status_code', 422,
                        'detail', 'camera annotations only support 2D vector geometry types'
                    )::text;
            END IF;
            IF v_annotation.scene_track_id IS NOT NULL
               AND v_effective_annotation_type IS DISTINCT FROM v_annotation.annotation_type
               AND EXISTS (
                   SELECT 1
                   FROM public.annotations AS existing
                   WHERE existing.task_id = v_task_id
                     AND existing.scene_track_id = v_annotation.scene_track_id
                     AND existing.sensor_role = v_annotation.sensor_role
                     AND existing.annotation_type = v_effective_annotation_type
                     AND existing.is_active IS TRUE
                     AND existing.was_cancelled IS FALSE
                     AND existing.id <> v_annotation.id
               ) THEN
                RAISE EXCEPTION USING ERRCODE = 'P0001',
                    MESSAGE = 'aap_annotation_write_error',
                    DETAIL = jsonb_build_object(
                        'status_code', 409,
                        'detail', jsonb_build_object(
                            'reason', 'camera_member_duplicate',
                            'message', 'Scene Track already has an active camera annotation of this type on this frame'
                        )
                    )::text;
            END IF;
        END IF;
        IF v_annotation.scene_track_id IS NOT NULL
           AND v_class_name IS NOT NULL
           AND v_class_name IS DISTINCT FROM v_annotation.class_name THEN
            IF v_annotation.sensor_role IS NOT NULL AND v_track_owner_sensor_role IS NULL THEN
                RAISE EXCEPTION USING ERRCODE = 'P0001',
                    MESSAGE = 'aap_annotation_write_error',
                    DETAIL = jsonb_build_object(
                        'status_code', 409,
                        'detail', jsonb_build_object(
                            'reason', 'camera_member_reclassify_via_3d_track',
                            'message', 'Reclassify the linked 3D Scene Track to change this camera annotation class'
                        )
                    )::text;
            END IF;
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
           AND v_geometry IS NOT NULL
           AND COALESCE(v_annotation.sensor_role, '') = COALESCE(v_track_owner_sensor_role, '') THEN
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
            sensor_visibility = COALESCE(v_sensor_visibility, annotation.sensor_visibility),
            calibration_revision = COALESCE(v_calibration_revision, annotation.calibration_revision),
            calibration_digest = COALESCE(v_calibration_digest, annotation.calibration_digest),
            track_id = CASE WHEN v_geometry IS NOT NULL
                THEN v_track_id ELSE annotation.track_id END,
            temporal_role = v_temporal_role,
            version = annotation.version + 1,
            updated_at = transaction_timestamp()
        WHERE annotation.id = v_annotation.id
        RETURNING annotation.annotation_type, annotation.class_name, annotation.geometry, annotation.id, annotation.is_active, annotation.is_locked, annotation.project_id, annotation.scene_track_id, annotation.sensor_role, annotation.task_id, annotation.temporal_role, annotation.track_id, annotation.version INTO v_annotation;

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
        SELECT annotation.annotation_type, annotation.class_name, annotation.geometry, annotation.id, annotation.is_active, annotation.is_locked, annotation.project_id, annotation.scene_track_id, annotation.sensor_role, annotation.task_id, annotation.temporal_role, annotation.track_id, annotation.version INTO v_annotation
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
        IF v_annotation.scene_track_id IS NOT NULL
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
                'member_change', true,
                'owner_sensor_role', v_annotation.sensor_role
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
              AND COALESCE(existing.sensor_role, '') = COALESCE(v_annotation.sensor_role, '')
              AND (
                  v_annotation.sensor_role IS NULL
                  OR existing.annotation_type = v_annotation.annotation_type
              )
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
        RETURNING annotation.annotation_type, annotation.class_name, annotation.geometry, annotation.id, annotation.is_active, annotation.is_locked, annotation.project_id, annotation.scene_track_id, annotation.sensor_role, annotation.task_id, annotation.temporal_role, annotation.track_id, annotation.version INTO v_annotation;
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
                IF v_annotation.sensor_role IS NULL THEN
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
    ELSIF v_operation = 'link_scene_track' THEN
        IF jsonb_typeof(p_request -> 'expected_version') IS DISTINCT FROM 'number'
           OR p_request ->> 'expected_version' !~ '^[1-9][0-9]*$'
           OR jsonb_typeof(p_request -> 'target_scene_track_id') NOT IN ('string', 'null')
           OR (p_request ? 'expected_track_revision'
               AND (jsonb_typeof(p_request -> 'expected_track_revision') NOT IN ('number', 'null')
                    OR (jsonb_typeof(p_request -> 'expected_track_revision') = 'number'
                        AND p_request ->> 'expected_track_revision' !~ '^[1-9][0-9]*$')))
           OR (p_request ? 'calibration_revision'
               AND (jsonb_typeof(p_request -> 'calibration_revision') NOT IN ('number', 'null')
                    OR (jsonb_typeof(p_request -> 'calibration_revision') = 'number'
                        AND p_request ->> 'calibration_revision' !~ '^[1-9][0-9]*$')))
           OR (p_request ? 'calibration_digest'
               AND (jsonb_typeof(p_request -> 'calibration_digest') NOT IN ('string', 'null')
                    OR (jsonb_typeof(p_request -> 'calibration_digest') = 'string'
                        AND char_length(p_request ->> 'calibration_digest') <> 64))) THEN
            RAISE EXCEPTION 'Invalid Annotation link_scene_track fields' USING ERRCODE = '22023';
        END IF;
        v_expected_version := (p_request ->> 'expected_version')::integer;
        v_target_scene_track_id := NULLIF(p_request ->> 'target_scene_track_id', '')::uuid;
        v_expected_track_revision := CASE
            WHEN p_request ? 'expected_track_revision' AND jsonb_typeof(p_request -> 'expected_track_revision') = 'number'
            THEN (p_request ->> 'expected_track_revision')::integer ELSE NULL END;
        v_calibration_revision := CASE
            WHEN p_request ? 'calibration_revision' AND jsonb_typeof(p_request -> 'calibration_revision') = 'number'
            THEN (p_request ->> 'calibration_revision')::integer ELSE NULL END;
        v_calibration_digest := CASE
            WHEN p_request ? 'calibration_digest' AND jsonb_typeof(p_request -> 'calibration_digest') = 'string'
            THEN p_request ->> 'calibration_digest' ELSE NULL END;
        IF (v_calibration_revision IS NULL) IS DISTINCT FROM (v_calibration_digest IS NULL) THEN
            RAISE EXCEPTION 'Invalid Annotation link_scene_track calibration fields' USING ERRCODE = '22023';
        END IF;

        SELECT annotation.annotation_type, annotation.class_name, annotation.geometry, annotation.id, annotation.is_active, annotation.is_locked, annotation.project_id, annotation.scene_track_id, annotation.sensor_role, annotation.task_id, annotation.temporal_role, annotation.track_id, annotation.version INTO v_annotation
        FROM public.annotations AS annotation
        WHERE annotation.id = v_annotation_id
        FOR UPDATE;
        IF NOT FOUND
           OR v_annotation.task_id IS DISTINCT FROM v_task_id
           OR (v_annotation.project_id IS NOT NULL
               AND v_annotation.project_id IS DISTINCT FROM v_project_id)
           OR v_annotation.is_active IS NOT TRUE THEN
            RAISE EXCEPTION USING ERRCODE = 'P0001',
                MESSAGE = 'aap_annotation_write_error',
                DETAIL = jsonb_build_object('status_code', 404, 'detail', 'Annotation not found')::text;
        END IF;
        IF v_annotation.sensor_role IS NULL THEN
            RAISE EXCEPTION USING ERRCODE = 'P0001',
                MESSAGE = 'aap_annotation_write_error',
                DETAIL = jsonb_build_object(
                    'status_code', 422,
                    'detail', jsonb_build_object(
                        'reason', 'link_track_requires_camera_annotation',
                        'message', 'Only 2D camera annotations can be linked or unlinked to a 3D Scene Track'
                    )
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
        IF v_annotation.is_locked THEN
            RAISE EXCEPTION USING ERRCODE = 'P0001',
                MESSAGE = 'aap_annotation_write_error',
                DETAIL = jsonb_build_object(
                    'status_code', 409,
                    'detail', jsonb_build_object('reason', 'annotation_locked')
                )::text;
        END IF;

        FOR v_lock_track_id IN
            SELECT st.id
            FROM public.scene_tracks AS st
            WHERE st.id IN (v_annotation.scene_track_id, v_target_scene_track_id)
            ORDER BY st.id
            FOR UPDATE
        LOOP
            NULL;
        END LOOP;

        v_old_track := NULL;
        IF v_annotation.scene_track_id IS NOT NULL THEN
            SELECT * INTO v_old_track
            FROM public.scene_tracks AS st
            WHERE st.id = v_annotation.scene_track_id;
        END IF;

        IF v_target_scene_track_id IS NOT NULL THEN
            SELECT * INTO v_target_track
            FROM public.scene_tracks AS st
            WHERE st.id = v_target_scene_track_id;
            IF NOT FOUND OR v_target_track.project_id IS DISTINCT FROM v_project_id THEN
                RAISE EXCEPTION USING ERRCODE = 'P0001',
                    MESSAGE = 'aap_annotation_write_error',
                    DETAIL = jsonb_build_object('status_code', 404, 'detail', 'Scene Track not found')::text;
            END IF;
            IF v_target_track.owner_sensor_role IS NOT NULL THEN
                RAISE EXCEPTION USING ERRCODE = 'P0001',
                    MESSAGE = 'aap_annotation_write_error',
                    DETAIL = jsonb_build_object(
                        'status_code', 409,
                        'detail', jsonb_build_object(
                            'reason', 'target_track_not_primary',
                            'message', 'Target Scene Track must be a primary 3D Scene Track'
                        )
                    )::text;
            END IF;
            IF v_target_track.retired_at IS NOT NULL THEN
                RAISE EXCEPTION USING ERRCODE = 'P0001',
                    MESSAGE = 'aap_annotation_write_error',
                    DETAIL = jsonb_build_object(
                        'status_code', 409,
                        'detail', jsonb_build_object(
                            'reason', 'track_retired',
                            'message', 'retired Scene Track cannot accept active members'
                        )
                    )::text;
            END IF;
            IF v_expected_track_revision IS NOT NULL
               AND COALESCE(NULLIF(v_target_track.revision, 0), 1) IS DISTINCT FROM v_expected_track_revision THEN
                RAISE EXCEPTION USING ERRCODE = 'P0001',
                    MESSAGE = 'aap_annotation_write_error',
                    DETAIL = jsonb_build_object(
                        'status_code', 409,
                        'detail', jsonb_build_object(
                            'reason', 'track_revision_mismatch',
                            'current_track_revision', COALESCE(NULLIF(v_target_track.revision, 0), 1)
                        )
                    )::text;
            END IF;
            IF EXISTS (
                SELECT 1
                FROM public.annotations AS existing
                WHERE existing.task_id = v_task_id
                  AND existing.scene_track_id = v_target_scene_track_id
                  AND existing.sensor_role = v_annotation.sensor_role
                  AND existing.annotation_type = v_annotation.annotation_type
                  AND existing.is_active IS TRUE
                  AND existing.was_cancelled IS FALSE
                  AND existing.id <> v_annotation.id
            ) THEN
                RAISE EXCEPTION USING ERRCODE = 'P0001',
                    MESSAGE = 'aap_annotation_write_error',
                    DETAIL = jsonb_build_object(
                        'status_code', 409,
                        'detail', jsonb_build_object(
                            'reason', 'camera_member_duplicate',
                            'message', 'Target Scene Track already has an active camera annotation of this type on this frame'
                        )
                    )::text;
            END IF;
            UPDATE public.annotations AS annotation
            SET scene_track_id = v_target_track.id,
                track_id = v_target_track.track_id,
                class_name = v_target_track.class_name,
                temporal_role = 'sample',
                calibration_revision = COALESCE(v_calibration_revision, annotation.calibration_revision),
                calibration_digest = COALESCE(v_calibration_digest, annotation.calibration_digest),
                version = annotation.version + 1,
                updated_at = transaction_timestamp()
            WHERE annotation.id = v_annotation.id
            RETURNING annotation.annotation_type, annotation.class_name, annotation.geometry, annotation.id, annotation.is_active, annotation.is_locked, annotation.project_id, annotation.scene_track_id, annotation.sensor_role, annotation.task_id, annotation.temporal_role, annotation.track_id, annotation.version INTO v_annotation;

            UPDATE public.scene_tracks AS st
            SET revision = COALESCE(st.revision, 1) + 1,
                updated_at = transaction_timestamp()
            WHERE st.id = v_target_track.id;

            IF v_old_track.id IS NOT NULL AND v_old_track.id IS DISTINCT FROM v_target_track.id THEN
                UPDATE public.scene_tracks AS st
                SET revision = COALESCE(st.revision, 1) + 1,
                    updated_at = transaction_timestamp()
                WHERE st.id = v_old_track.id;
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
        ELSE
            IF v_annotation.scene_track_id IS NULL THEN
                IF v_expected_track_revision IS NOT NULL THEN
                    RAISE EXCEPTION USING ERRCODE = 'P0001',
                        MESSAGE = 'aap_annotation_write_error',
                        DETAIL = jsonb_build_object(
                            'status_code', 409,
                            'detail', jsonb_build_object(
                                'reason', 'track_revision_mismatch',
                                'message', 'Annotation is not linked to a Scene Track'
                            )
                        )::text;
                END IF;
                v_reply_data := jsonb_build_object(
                    'mutation', jsonb_build_object(
                        'annotation_id', v_annotation.id,
                        'version', v_annotation.version,
                        'changed', false,
                        'deleted_children', 0,
                        'deleted_camera_members', 0
                    ),
                    'receipt', NULL
                );
            ELSE
                IF v_old_track.id IS NOT NULL
                   AND v_expected_track_revision IS NOT NULL
                   AND COALESCE(NULLIF(v_old_track.revision, 0), 1) IS DISTINCT FROM v_expected_track_revision THEN
                    RAISE EXCEPTION USING ERRCODE = 'P0001',
                        MESSAGE = 'aap_annotation_write_error',
                        DETAIL = jsonb_build_object(
                            'status_code', 409,
                            'detail', jsonb_build_object(
                                'reason', 'track_revision_mismatch',
                                'current_track_revision', COALESCE(NULLIF(v_old_track.revision, 0), 1)
                            )
                        )::text;
                END IF;
                UPDATE public.annotations AS annotation
                SET scene_track_id = NULL,
                    track_id = NULL,
                    temporal_role = 'sample',
                    version = annotation.version + 1,
                    updated_at = transaction_timestamp()
                WHERE annotation.id = v_annotation.id
                RETURNING annotation.annotation_type, annotation.class_name, annotation.geometry, annotation.id, annotation.is_active, annotation.is_locked, annotation.project_id, annotation.scene_track_id, annotation.sensor_role, annotation.task_id, annotation.temporal_role, annotation.track_id, annotation.version INTO v_annotation;

                IF v_old_track.id IS NOT NULL THEN
                    UPDATE public.scene_tracks AS st
                    SET revision = COALESCE(st.revision, 1) + 1,
                        updated_at = transaction_timestamp()
                    WHERE st.id = v_old_track.id;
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
            END IF;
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
$function$;
-- aap-statement-break
CREATE OR REPLACE FUNCTION yoao_labeling_v1.scene_track_domain_command(p_request jsonb)
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'pg_catalog', 'pg_temp'
 SET "TimeZone" TO 'UTC'
AS $function$
DECLARE
    v_action text;
    v_keys text[];
    v_expected_keys text[];
    v_error_code text;
    v_error_message text;
    v_data jsonb;
    v_project_id uuid;
    v_scene_id uuid;
    v_track_id text;
    v_class_name text;
    v_actor_id uuid;
    v_interval_source text;
    v_member_change boolean;
    v_frames integer[] := ARRAY[]::integer[];
    v_frame_json jsonb;
    v_frame_text text;
    v_frame_value numeric;
    v_frame integer;
    v_min_frame integer;
    v_max_frame integer;
    v_inserted_id uuid;
    v_created boolean := false;
    v_revision_changed boolean := false;
    v_track public.scene_tracks%ROWTYPE;
    v_interval record;
    v_interval_count integer := 0;
    v_keeper_id uuid;
    v_keeper_start integer;
    v_keeper_end integer;
    v_extra_interval_ids uuid[] := ARRAY[]::uuid[];
    v_next_start integer;
    v_next_end integer;
    v_has_open_interval boolean := false;
    v_max_interval_end integer;
    v_interval_changed boolean := false;
    v_annotation_id uuid;
    v_scene_track_id uuid;
    v_annotation_scene_track_id uuid;
    v_annotation_track_id text;
    v_annotation_class_name text;
    v_annotation_sensor_role text;
    v_owner_sensor_role text;
    v_expected_class_name text;
    v_member_count bigint;
    v_camera_member_ids uuid[] := ARRAY[]::uuid[];
    v_camera_members jsonb := '[]'::jsonb;
BEGIN
    IF p_request IS NULL OR jsonb_typeof(p_request) IS DISTINCT FROM 'object'
       OR jsonb_typeof(p_request -> 'schema') IS DISTINCT FROM 'string'
       OR p_request ->> 'schema' <> 'aap-labeling-scene-track-domain/v1'
       OR jsonb_typeof(p_request -> 'action') IS DISTINCT FROM 'string' THEN
        RAISE EXCEPTION 'Invalid Labeling SceneTrack request' USING ERRCODE = '22023';
    END IF;
    v_action := p_request ->> 'action';
    SELECT array_agg(key ORDER BY key) INTO v_keys
    FROM jsonb_object_keys(p_request) AS request_keys(key);

    IF v_action = 'ensure' THEN
        v_expected_keys := ARRAY[
            'action','actor_id','class_name','frames','interval_source','member_change',
            'project_id','scene_id','schema','track_id'
        ]::text[];
        IF p_request ? 'owner_sensor_role' THEN
            v_expected_keys := ARRAY[
                'action','actor_id','class_name','frames','interval_source','member_change',
                'owner_sensor_role','project_id','scene_id','schema','track_id'
            ]::text[];
        END IF;
    ELSIF v_action = 'touch' THEN
        v_expected_keys := ARRAY[
            'action','annotation_id','class_name','scene_track_id','schema','track_id'
        ]::text[];
    ELSIF v_action = 'reclassify' THEN
        v_expected_keys := ARRAY[
            'action','annotation_id','class_name','expected_class_name','scene_track_id',
            'schema','track_id'
        ]::text[];
    ELSE
        RAISE EXCEPTION 'Invalid Labeling SceneTrack action' USING ERRCODE = '22023';
    END IF;
    IF v_keys IS DISTINCT FROM v_expected_keys THEN
        RAISE EXCEPTION 'Invalid Labeling SceneTrack fields' USING ERRCODE = '22023';
    END IF;

    IF v_action = 'ensure' THEN
        IF jsonb_typeof(p_request -> 'project_id') IS DISTINCT FROM 'string'
           OR p_request ->> 'project_id' !~ '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'
           OR jsonb_typeof(p_request -> 'scene_id') IS DISTINCT FROM 'string'
           OR p_request ->> 'scene_id' !~ '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'
           OR jsonb_typeof(p_request -> 'track_id') IS DISTINCT FROM 'string'
           OR jsonb_typeof(p_request -> 'class_name') IS DISTINCT FROM 'string'
           OR jsonb_typeof(p_request -> 'interval_source') IS DISTINCT FROM 'string'
           OR jsonb_typeof(p_request -> 'member_change') IS DISTINCT FROM 'boolean'
           OR jsonb_typeof(p_request -> 'actor_id') NOT IN ('null','string')
           OR (jsonb_typeof(p_request -> 'actor_id') = 'string'
               AND p_request ->> 'actor_id' !~ '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$')
           OR (p_request ? 'owner_sensor_role'
               AND jsonb_typeof(p_request -> 'owner_sensor_role') NOT IN ('null','string'))
           OR jsonb_typeof(p_request -> 'frames') IS DISTINCT FROM 'array' THEN
            RAISE EXCEPTION 'Invalid Labeling SceneTrack ensure request' USING ERRCODE = '22023';
        END IF;
        v_project_id := (p_request ->> 'project_id')::uuid;
        v_scene_id := (p_request ->> 'scene_id')::uuid;
        v_track_id := p_request ->> 'track_id';
        v_class_name := p_request ->> 'class_name';
        v_actor_id := NULLIF(p_request ->> 'actor_id', '')::uuid;
        v_interval_source := p_request ->> 'interval_source';
        v_member_change := (p_request ->> 'member_change')::boolean;
        v_owner_sensor_role := CASE
            WHEN p_request ? 'owner_sensor_role' AND jsonb_typeof(p_request -> 'owner_sensor_role') = 'string'
            THEN p_request ->> 'owner_sensor_role'
            ELSE NULL
        END;
        IF v_owner_sensor_role IS NOT NULL
           AND (v_owner_sensor_role NOT LIKE 'camera_%'
                OR char_length(v_owner_sensor_role) NOT BETWEEN 8 AND 50) THEN
            RAISE EXCEPTION 'Invalid Labeling SceneTrack owner_sensor_role' USING ERRCODE = '22023';
        END IF;
        IF v_track_id = '' OR length(v_track_id) > 64 THEN
            v_error_code := 'track_id_invalid';
            v_error_message := 'Scene Track requires a non-empty track_id';
        END IF;

        IF v_error_code IS NULL AND jsonb_array_length(p_request -> 'frames') = 0 THEN
            v_error_code := 'track_frames_invalid';
            v_error_message := 'Scene Track requires non-negative member frames';
        ELSIF v_error_code IS NULL THEN
            FOR v_frame_json IN
                SELECT value FROM jsonb_array_elements(p_request -> 'frames') AS frames(value)
            LOOP
                IF jsonb_typeof(v_frame_json) IS DISTINCT FROM 'number' THEN
                    RAISE EXCEPTION 'Invalid Labeling SceneTrack frame value' USING ERRCODE = '22023';
                END IF;
                v_frame_text := v_frame_json #>> '{}';
                IF v_frame_text !~ '^-?(0|[1-9][0-9]*)$' THEN
                    RAISE EXCEPTION 'Invalid Labeling SceneTrack frame value' USING ERRCODE = '22023';
                END IF;
                IF length(v_frame_text) > 10 THEN
                    v_error_code := 'track_frames_invalid';
                    v_error_message := 'Scene Track requires non-negative member frames';
                    EXIT;
                END IF;
                v_frame_value := v_frame_text::numeric;
                IF v_frame_value < 0 OR v_frame_value > 2147483647 THEN
                    v_error_code := 'track_frames_invalid';
                    v_error_message := 'Scene Track requires non-negative member frames';
                    EXIT;
                END IF;
                v_frames := array_append(v_frames, v_frame_value::integer);
            END LOOP;
        END IF;
        IF v_error_code IS NULL AND v_interval_source NOT IN
            ('legacy_envelope','manual','imported','derived') THEN
            v_error_code := 'interval_source_invalid';
            v_error_message := 'unsupported Scene Track interval source';
        END IF;

        IF v_error_code IS NULL THEN
            SELECT min(frame), max(frame) INTO v_min_frame, v_max_frame
            FROM unnest(v_frames) AS frames(frame);

            INSERT INTO public.scene_tracks (
                id, project_id, scene_id, track_id, class_name, created_by, owner_sensor_role
            )
            VALUES (
                gen_random_uuid(), v_project_id, v_scene_id, v_track_id, v_class_name,
                v_actor_id, v_owner_sensor_role
            )
            ON CONFLICT (project_id, scene_id, track_id) DO NOTHING
            RETURNING id INTO v_inserted_id;
            v_created := v_inserted_id IS NOT NULL;

            SELECT * INTO v_track
            FROM public.scene_tracks AS track
            WHERE track.project_id = v_project_id
              AND track.scene_id = v_scene_id
              AND track.track_id = v_track_id
            FOR UPDATE;
            IF NOT FOUND THEN
                RAISE EXCEPTION 'Labeling SceneTrack row disappeared' USING ERRCODE = '55000';
            ELSIF v_track.owner_sensor_role IS DISTINCT FROM v_owner_sensor_role THEN
                v_error_code := 'track_sensor_scope_conflict';
                v_error_message := 'Scene Track belongs to a different sensor scope';
            ELSIF v_track.class_name IS DISTINCT FROM v_class_name THEN
                v_error_code := 'track_class_conflict';
                v_error_message := 'Scene Track class does not match the annotation class';
            ELSIF v_track.retired_at IS NOT NULL THEN
                v_error_code := 'track_retired';
                v_error_message := 'retired Scene Track cannot accept active members';
            ELSE
                FOR v_interval IN
                    SELECT interval.id, interval.start_frame, interval.end_frame,
                           interval.version
                    FROM public.scene_track_intervals AS interval
                    WHERE interval.scene_track_id = v_track.id
                    ORDER BY interval.start_frame, interval.id
                    FOR UPDATE
                LOOP
                    v_interval_count := v_interval_count + 1;
                    IF v_interval_count = 1 THEN
                        v_keeper_id := v_interval.id;
                        v_keeper_start := v_interval.start_frame;
                        v_keeper_end := v_interval.end_frame;
                    ELSE
                        v_extra_interval_ids := array_append(v_extra_interval_ids, v_interval.id);
                    END IF;
                    IF v_interval.end_frame IS NULL THEN
                        v_has_open_interval := true;
                    ELSE
                        v_max_interval_end := greatest(
                            COALESCE(v_max_interval_end, v_interval.end_frame),
                            v_interval.end_frame
                        );
                    END IF;
                END LOOP;

                IF v_track.presence_mode = 'explicit' THEN
                    FOREACH v_frame IN ARRAY v_frames LOOP
                        IF NOT EXISTS (
                            SELECT 1
                            FROM public.scene_track_intervals AS interval
                            WHERE interval.scene_track_id = v_track.id
                              AND interval.start_frame <= v_frame
                              AND (interval.end_frame IS NULL OR v_frame <= interval.end_frame)
                        ) THEN
                            v_error_code := 'track_frame_absent';
                            v_error_message := 'explicit Scene Track presence must be resumed before writing an absent frame';
                            EXIT;
                        END IF;
                    END LOOP;
                ELSE
                    v_next_start := least(v_min_frame, COALESCE(v_keeper_start, v_min_frame));
                    v_next_end := CASE
                        WHEN v_has_open_interval THEN NULL
                        ELSE greatest(v_max_frame, COALESCE(v_max_interval_end, v_max_frame))
                    END;
                    IF v_interval_count = 0 THEN
                        INSERT INTO public.scene_track_intervals (
                            id, scene_track_id, start_frame, end_frame, source, created_by
                        )
                        VALUES (
                            gen_random_uuid(), v_track.id, v_next_start, v_next_end,
                            v_interval_source, v_actor_id
                        );
                        v_interval_changed := true;
                    ELSE
                        v_interval_changed := v_interval_count <> 1
                            OR v_keeper_start IS DISTINCT FROM v_next_start
                            OR v_keeper_end IS DISTINCT FROM v_next_end;
                        IF v_interval_changed THEN
                            IF cardinality(v_extra_interval_ids) > 0 THEN
                                DELETE FROM public.scene_track_intervals AS interval
                                WHERE interval.id = ANY(v_extra_interval_ids);
                            END IF;
                            UPDATE public.scene_track_intervals AS interval
                            SET start_frame = v_next_start,
                                end_frame = v_next_end,
                                version = COALESCE(interval.version, 1) + 1,
                                updated_at = transaction_timestamp()
                            WHERE interval.id = v_keeper_id;
                        END IF;
                    END IF;
                END IF;

                IF v_error_code IS NULL THEN
                    IF NOT v_created AND (v_member_change OR v_interval_changed) THEN
                        UPDATE public.scene_tracks AS track
                        SET revision = COALESCE(track.revision, 1) + 1,
                            updated_at = transaction_timestamp()
                        WHERE track.id = v_track.id
                        RETURNING * INTO v_track;
                        v_revision_changed := true;
                    END IF;
                    v_data := jsonb_build_object(
                        'track', to_jsonb(v_track),
                        'touched', false,
                        'changed', v_revision_changed,
                        'camera_members', '[]'::jsonb
                    );
                END IF;
            END IF;
        END IF;

    ELSIF v_action = 'touch' THEN
        IF jsonb_typeof(p_request -> 'annotation_id') IS DISTINCT FROM 'string'
           OR p_request ->> 'annotation_id' !~ '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'
           OR jsonb_typeof(p_request -> 'scene_track_id') NOT IN ('null','string')
           OR (jsonb_typeof(p_request -> 'scene_track_id') = 'string'
               AND p_request ->> 'scene_track_id' !~ '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$')
           OR jsonb_typeof(p_request -> 'track_id') NOT IN ('null','string')
           OR jsonb_typeof(p_request -> 'class_name') IS DISTINCT FROM 'string' THEN
            RAISE EXCEPTION 'Invalid Labeling SceneTrack touch request' USING ERRCODE = '22023';
        END IF;
        v_annotation_id := (p_request ->> 'annotation_id')::uuid;
        v_scene_track_id := NULLIF(p_request ->> 'scene_track_id', '')::uuid;
        v_track_id := p_request ->> 'track_id';
        v_class_name := p_request ->> 'class_name';

        IF v_scene_track_id IS NULL THEN
            v_data := jsonb_build_object(
                'track', NULL, 'touched', false, 'changed', false,
                'camera_members', '[]'::jsonb
            );
        ELSE
            SELECT annotation.scene_track_id
            INTO v_annotation_scene_track_id
            FROM public.annotations AS annotation
            WHERE annotation.id = v_annotation_id;
            IF NOT FOUND THEN
                v_error_code := 'annotation_missing';
                v_error_message := 'Annotation was not found';
            ELSIF v_annotation_scene_track_id IS DISTINCT FROM v_scene_track_id THEN
                v_error_code := 'member_identity_mismatch';
                v_error_message := 'Annotation Scene Track changed before the write';
            ELSE
                SELECT * INTO v_track
                FROM public.scene_tracks AS track
                WHERE track.id = v_scene_track_id
                FOR UPDATE;
                IF NOT FOUND THEN
                    v_error_code := 'track_missing';
                    v_error_message := 'Annotation references a missing Scene Track';
                ELSIF v_track.track_id IS DISTINCT FROM v_track_id
                   OR v_track.class_name IS DISTINCT FROM v_class_name THEN
                    v_error_code := 'member_identity_mismatch';
                    v_error_message := 'Annotation identity does not match its Scene Track';
                ELSE
                    UPDATE public.scene_tracks AS track
                    SET revision = COALESCE(track.revision, 1) + 1,
                        updated_at = transaction_timestamp()
                    WHERE track.id = v_scene_track_id
                    RETURNING * INTO v_track;
                    v_data := jsonb_build_object(
                        'track', to_jsonb(v_track), 'touched', true,
                        'changed', false, 'camera_members', '[]'::jsonb
                    );
                END IF;
            END IF;
        END IF;

    ELSE
        IF jsonb_typeof(p_request -> 'annotation_id') IS DISTINCT FROM 'string'
           OR p_request ->> 'annotation_id' !~ '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'
           OR jsonb_typeof(p_request -> 'scene_track_id') IS DISTINCT FROM 'string'
           OR p_request ->> 'scene_track_id' !~ '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'
           OR jsonb_typeof(p_request -> 'track_id') NOT IN ('null','string')
           OR jsonb_typeof(p_request -> 'expected_class_name') IS DISTINCT FROM 'string'
           OR jsonb_typeof(p_request -> 'class_name') IS DISTINCT FROM 'string' THEN
            RAISE EXCEPTION 'Invalid Labeling SceneTrack reclassify request' USING ERRCODE = '22023';
        END IF;
        v_annotation_id := (p_request ->> 'annotation_id')::uuid;
        v_scene_track_id := (p_request ->> 'scene_track_id')::uuid;
        v_track_id := p_request ->> 'track_id';
        v_expected_class_name := p_request ->> 'expected_class_name';
        v_class_name := p_request ->> 'class_name';

        SELECT annotation.scene_track_id, annotation.track_id, annotation.class_name,
               annotation.sensor_role
        INTO v_annotation_scene_track_id, v_annotation_track_id,
             v_annotation_class_name, v_annotation_sensor_role
        FROM public.annotations AS annotation
        WHERE annotation.id = v_annotation_id;
        IF NOT FOUND THEN
            v_error_code := 'annotation_missing';
            v_error_message := 'Annotation was not found';
        ELSIF v_annotation_scene_track_id IS DISTINCT FROM v_scene_track_id
           OR v_annotation_track_id IS DISTINCT FROM v_track_id
           OR v_annotation_class_name IS DISTINCT FROM v_expected_class_name THEN
            v_error_code := 'member_identity_mismatch';
            v_error_message := 'Annotation identity changed before reclassification';
        ELSE
            SELECT * INTO v_track
            FROM public.scene_tracks AS track
            WHERE track.id = v_scene_track_id
            FOR UPDATE;
            IF NOT FOUND THEN
                v_error_code := 'track_missing';
                v_error_message := 'Annotation references a missing Scene Track';
            ELSIF v_track.owner_sensor_role IS NULL
               AND v_annotation_sensor_role IS NOT NULL THEN
                v_error_code := 'camera_member_reclassify_via_3d_track';
                v_error_message := 'Reclassify the linked 3D Scene Track to change this camera annotation class';
            ELSIF v_track.track_id IS DISTINCT FROM v_track_id
               OR v_track.class_name IS DISTINCT FROM v_expected_class_name THEN
                v_error_code := 'member_identity_mismatch';
                v_error_message := 'Annotation identity does not match its Scene Track';
            ELSIF v_expected_class_name IS NOT DISTINCT FROM v_class_name THEN
                v_data := jsonb_build_object(
                    'track', to_jsonb(v_track), 'touched', false,
                    'changed', false, 'camera_members', '[]'::jsonb
                );
            ELSE
                SELECT count(*) INTO v_member_count
                FROM public.annotations AS annotation
                WHERE annotation.scene_track_id = v_scene_track_id
                  AND annotation.is_active IS TRUE
                  AND annotation.was_cancelled IS FALSE
                  AND COALESCE(annotation.sensor_role, '') = COALESCE(v_track.owner_sensor_role, '');
                IF v_member_count <> 1 THEN
                    v_error_code := 'track_class_change_requires_scope';
                    v_error_message := 'change the class through a whole-track operation';
                ELSE
                    IF v_track.owner_sensor_role IS NULL THEN
                        SELECT COALESCE(array_agg(annotation.id ORDER BY annotation.id), ARRAY[]::uuid[])
                        INTO v_camera_member_ids
                        FROM (
                            SELECT member.id
                            FROM public.annotations AS member
                            WHERE member.scene_track_id = v_scene_track_id
                              AND member.sensor_role IS NOT NULL
                              AND member.was_cancelled IS FALSE
                            ORDER BY member.id
                            FOR UPDATE
                        ) AS annotation;
                    END IF;

                    UPDATE public.scene_tracks AS track
                    SET class_name = v_class_name,
                        revision = COALESCE(track.revision, 1) + 1,
                        updated_at = transaction_timestamp()
                    WHERE track.id = v_scene_track_id
                    RETURNING * INTO v_track;

                    IF cardinality(v_camera_member_ids) > 0 THEN
                        WITH changed AS (
                            UPDATE public.annotations AS member
                            SET class_name = v_class_name,
                                version = COALESCE(member.version, 1) + 1,
                                updated_at = transaction_timestamp()
                            WHERE member.id = ANY(v_camera_member_ids)
                            RETURNING member.id, member.class_name, member.version,
                                      member.updated_at
                        )
                        SELECT COALESCE(jsonb_agg(to_jsonb(changed) ORDER BY changed.id), '[]'::jsonb)
                        INTO v_camera_members
                        FROM changed;
                    END IF;
                    v_data := jsonb_build_object(
                        'track', to_jsonb(v_track), 'touched', false,
                        'changed', true, 'camera_members', v_camera_members
                    );
                END IF;
            END IF;
        END IF;
    END IF;

    IF v_error_code IS NOT NULL THEN
        RETURN jsonb_build_object(
            'schema', 'aap-labeling-scene-track-domain/v1',
            'action', v_action,
            'ok', false,
            'data', NULL,
            'error', jsonb_build_object('code', v_error_code, 'message', v_error_message)
        );
    END IF;
    RETURN jsonb_build_object(
        'schema', 'aap-labeling-scene-track-domain/v1',
        'action', v_action,
        'ok', true,
        'data', v_data,
        'error', NULL
    );
END;
$function$;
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
    v_track_owner_sensor_role text;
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
                  AND a.sensor_role IS NULL
                GROUP BY a.task_id
            ), camera_counts_by_task AS (
                SELECT task_id,
                       pg_catalog.jsonb_object_agg(sensor_role, cam_count) AS camera_annotation_counts
                FROM (
                    SELECT a.task_id,
                           a.sensor_role,
                           pg_catalog.count(a.id)::integer AS cam_count
                    FROM public.annotations AS a
                    JOIN requested AS r ON r.task_id = a.task_id
                    WHERE a.is_active IS TRUE
                      AND a.was_cancelled IS FALSE
                      AND a.sensor_role IS NOT NULL
                    GROUP BY a.task_id, a.sensor_role
                ) AS per_camera
                GROUP BY task_id
            ), selected AS (
                SELECT DISTINCT ON (a.task_id)
                       a.task_id,
                       a.id AS annotation_id,
                       a.source,
                       a.class_name,
                       a.temporal_role
                FROM public.annotations AS a
                JOIN requested AS r ON r.task_id = a.task_id
                LEFT JOIN public.scene_tracks AS st ON st.id = a.scene_track_id
                WHERE a.is_active IS TRUE
                  AND a.was_cancelled IS FALSE
                  AND COALESCE(p_request ->> 'track_id', '') <> ''
                  AND a.track_id = p_request ->> 'track_id'
                  AND CASE
                      WHEN st.id IS NOT NULL THEN COALESCE(a.sensor_role, '') = COALESCE(st.owner_sensor_role, '')
                      ELSE a.sensor_role IS NULL
                  END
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
                      AND a.sensor_role IS NULL
                      AND a.class_name IS NOT NULL
                      AND a.class_name <> ''
                    GROUP BY a.task_id, a.class_name
                ) AS per_class
                GROUP BY task_id
            ), active_tasks AS (
                SELECT task_id FROM counts
                UNION
                SELECT task_id FROM camera_counts_by_task
                UNION
                SELECT task_id FROM selected
            ), summaries AS (
                SELECT t.task_id,
                       COALESCE(c.annotation_count, 0) AS annotation_count,
                       COALESCE(cc.class_counts, '{}'::jsonb) AS class_counts,
                       COALESCE(cam.camera_annotation_counts, '{}'::jsonb) AS camera_annotation_counts,
                       s.annotation_id,
                       s.source,
                       s.class_name,
                       s.temporal_role
                FROM active_tasks AS t
                LEFT JOIN counts AS c ON c.task_id = t.task_id
                LEFT JOIN class_counts_by_task AS cc ON cc.task_id = t.task_id
                LEFT JOIN camera_counts_by_task AS cam ON cam.task_id = t.task_id
                LEFT JOIN selected AS s ON s.task_id = t.task_id
            )
            SELECT COALESCE(
                       pg_catalog.jsonb_agg(
                           pg_catalog.jsonb_build_object(
                               'task_id', task_id,
                               'annotation_count', annotation_count,
                               'class_counts', class_counts,
                               'camera_annotation_counts', camera_annotation_counts,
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
                               'temporal_role', a.temporal_role,
                               'owner_sensor_role', st.owner_sensor_role
                           ) ORDER BY a.track_id, a.task_id, a.created_at, a.id
                       ),
                       '[]'::jsonb
                   )
              INTO v_data_frames
              FROM public.annotations AS a
              JOIN requested AS r ON r.task_id = a.task_id
              LEFT JOIN public.scene_tracks AS st ON st.id = a.scene_track_id
             WHERE a.is_active IS TRUE
               AND a.was_cancelled IS FALSE
               AND a.track_id IS NOT NULL
               AND a.track_id <> ''
               AND CASE
                   WHEN st.id IS NOT NULL THEN COALESCE(a.sensor_role, '') = COALESCE(st.owner_sensor_role, '')
                   ELSE a.sensor_role IS NULL
               END;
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
                   t.retired_at,
                   t.owner_sensor_role
              INTO v_track_pk,
                   v_track_project_id,
                   v_track_scene_id,
                   v_track_class_name,
                   v_track_presence_mode,
                   v_track_attributes,
                   v_track_attributes_meta,
                   v_track_revision,
                   v_track_retired_at,
                   v_track_owner_sensor_role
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
                    ) || pg_catalog.jsonb_build_object(
                        'owner_sensor_role', v_track_owner_sensor_role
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
                           ) || pg_catalog.jsonb_build_object(
                               'owner_sensor_role', t.owner_sensor_role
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
              LEFT JOIN public.scene_tracks AS st ON st.id = a.scene_track_id
             WHERE a.project_id = v_project_id
               AND CASE
                   WHEN st.id IS NOT NULL THEN COALESCE(a.sensor_role, '') = COALESCE(st.owner_sensor_role, '')
                   ELSE a.sensor_role IS NULL
               END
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
                  LEFT JOIN public.scene_tracks AS st ON st.id = a.scene_track_id
                  WHERE a.project_id = v_project_id
                    AND a.task_id = ANY (
                        ARRAY(SELECT value::uuid FROM pg_catalog.jsonb_array_elements_text(p_request -> 'task_ids'))
                    )
                    AND a.is_active IS TRUE
                    AND a.was_cancelled IS FALSE
                    AND CASE
                        WHEN st.id IS NOT NULL THEN COALESCE(a.sensor_role, '') = COALESCE(st.owner_sensor_role, '')
                        ELSE a.sensor_role IS NULL
                    END
                    AND COALESCE(st.owner_sensor_role, '') = COALESCE((
                        SELECT excluded.owner_sensor_role
                        FROM public.scene_tracks AS excluded
                        JOIN public.annotations AS ea ON ea.scene_track_id = excluded.id
                        WHERE excluded.project_id = v_project_id
                          AND excluded.track_id = (p_request ->> 'exclude_track_id')
                          AND ea.task_id = ANY (
                              ARRAY(SELECT value::uuid FROM pg_catalog.jsonb_array_elements_text(p_request -> 'task_ids'))
                          )
                          AND ea.is_active IS TRUE
                          AND ea.was_cancelled IS FALSE
                        LIMIT 1
                    ), '')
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
CREATE OR REPLACE FUNCTION yoao_labeling_v1.scene_track_command(p_request jsonb)
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'pg_catalog', 'pg_temp'
 SET "TimeZone" TO 'UTC'
AS $function$
DECLARE
    v_action text;
    v_keys text[];
    v_expected_keys text[];
    v_error_status integer;
    v_error_reason text;
    v_error_message text;
    v_data jsonb;
    v_operation public.scene_track_operations%ROWTYPE;
    v_primary public.scene_tracks%ROWTYPE;
    v_secondary public.scene_tracks%ROWTYPE;
    v_row record;
    v_entry record;
    v_lock_reply jsonb;
    v_scene_id uuid;
    v_project_id uuid;
    v_actor_id uuid;
    v_operation_id uuid;
    v_primary_id uuid;
    v_secondary_id uuid;
    v_interval_track_id uuid;
    v_created_track_id text;
    v_created_track_uuid uuid;
    v_target_task_id uuid;
    v_track_ids text[] := ARRAY[]::text[];
    v_before_track_ids text[] := ARRAY[]::text[];
    v_after_track_ids text[] := ARRAY[]::text[];
    v_replaced_track_ids uuid[] := ARRAY[]::uuid[];
    v_kind text;
    v_track_id text;
    v_secondary_track_id text;
    v_frame_index integer;
    v_resume_frame integer;
    v_request_digest text;
    v_idempotency_key text;
    v_expected_snapshot_token text;
    v_snapshot_token text;
    v_current_snapshot jsonb;
    v_before_state jsonb;
    v_after_state jsonb;
    v_source_revisions jsonb;
    v_result_revisions jsonb;
    v_response jsonb;
    v_task_ids jsonb;
    v_operations jsonb;
    v_interval_set jsonb;
    v_target_valid boolean;
    v_expected_revision integer;
    v_actual_revision integer;
BEGIN
    IF p_request IS NULL
       OR pg_catalog.jsonb_typeof(p_request) IS DISTINCT FROM 'object'
       OR pg_catalog.jsonb_typeof(p_request -> 'schema') IS DISTINCT FROM 'string'
       OR p_request ->> 'schema' <> 'aap-labeling-scene-track-commands/v1'
       OR pg_catalog.jsonb_typeof(p_request -> 'action') IS DISTINCT FROM 'string' THEN
        RAISE EXCEPTION 'Invalid Labeling SceneTrack command request'
            USING ERRCODE = '22023';
    END IF;

    v_action := p_request ->> 'action';
    SELECT pg_catalog.array_agg(key ORDER BY key)
    INTO v_keys
    FROM pg_catalog.jsonb_object_keys(p_request) AS request_keys(key);

    IF v_action = 'lock' THEN
        v_expected_keys := ARRAY[
            'action','project_id','resume_frame','scene_id','schema','target_task_id','track_ids'
        ]::text[];
    ELSIF v_action = 'replay' THEN
        v_expected_keys := ARRAY[
            'action','actor_id','idempotency_key','request_digest','scene_id','schema'
        ]::text[];
    ELSIF v_action = 'apply' THEN
        v_expected_keys := ARRAY[
            'action','actor_id','after_intervals','command','created_track_attributes',
            'created_track_attributes_meta','created_track_id','expected_snapshot_token',
            'idempotency_key','preview','project_id','request_digest','scene_id','schema',
            'snapshot','target_task_id'
        ]::text[];
    ELSIF v_action = 'inspect' THEN
        v_expected_keys := ARRAY['action','operation_id','scene_id','schema']::text[];
    ELSIF v_action = 'list' THEN
        v_expected_keys := ARRAY[
            'action','committed_only','exclude_reverts','limit','scene_id','schema','track_id'
        ]::text[];
    ELSIF v_action = 'revert' THEN
        v_expected_keys := ARRAY[
            'action','actor_id','idempotency_key','operation_id','scene_id','schema'
        ]::text[];
    ELSE
        RAISE EXCEPTION 'Invalid Labeling SceneTrack command action'
            USING ERRCODE = '22023';
    END IF;

    IF v_keys IS DISTINCT FROM v_expected_keys THEN
        RAISE EXCEPTION 'Invalid Labeling SceneTrack command fields'
            USING ERRCODE = '22023';
    END IF;

    IF v_action = 'lock' THEN
        IF pg_catalog.jsonb_typeof(p_request -> 'project_id') IS DISTINCT FROM 'string'
           OR pg_catalog.jsonb_typeof(p_request -> 'scene_id') IS DISTINCT FROM 'string'
           OR pg_catalog.jsonb_typeof(p_request -> 'track_ids') IS DISTINCT FROM 'array'
           OR pg_catalog.jsonb_typeof(p_request -> 'resume_frame') NOT IN ('null','number')
           OR pg_catalog.jsonb_typeof(p_request -> 'target_task_id') NOT IN ('null','string')
           OR EXISTS (
               SELECT 1
               FROM pg_catalog.jsonb_array_elements(p_request -> 'track_ids') AS item(value)
               WHERE pg_catalog.jsonb_typeof(item.value) IS DISTINCT FROM 'string'
                  OR item.value #>> '{}' = ''
                  OR pg_catalog.length(item.value #>> '{}') > 64
           ) THEN
            RAISE EXCEPTION 'Invalid Labeling SceneTrack lock request'
                USING ERRCODE = '22023';
        END IF;
        v_project_id := (p_request ->> 'project_id')::uuid;
        v_scene_id := (p_request ->> 'scene_id')::uuid;
        v_resume_frame := NULLIF(p_request ->> 'resume_frame', '')::integer;
        v_target_task_id := NULLIF(p_request ->> 'target_task_id', '')::uuid;
        SELECT pg_catalog.array_agg(value ORDER BY value)
        INTO v_track_ids
        FROM (
            SELECT DISTINCT item.value #>> '{}' AS value
            FROM pg_catalog.jsonb_array_elements(p_request -> 'track_ids') AS item(value)
        ) AS requested_tracks;
        IF v_track_ids IS NULL OR pg_catalog.cardinality(v_track_ids) NOT BETWEEN 1 AND 2 THEN
            RAISE EXCEPTION 'Invalid Labeling SceneTrack lock track count'
                USING ERRCODE = '22023';
        END IF;

        BEGIN
            FOR v_row IN
                SELECT task.id
                FROM public.tasks AS task
                WHERE task.id IN (
                    SELECT annotation.task_id
                    FROM public.annotations AS annotation
                    JOIN public.scene_tracks AS track
                      ON track.id = annotation.scene_track_id
                    WHERE track.project_id = v_project_id
                      AND track.scene_id = v_scene_id
                      AND track.track_id = ANY(v_track_ids)
                    UNION
                    SELECT v_target_task_id
                    WHERE v_target_task_id IS NOT NULL
                )
                ORDER BY task.id
                FOR UPDATE OF task NOWAIT
            LOOP
                NULL;
            END LOOP;
        EXCEPTION
            WHEN lock_not_available OR deadlock_detected THEN
                v_error_status := 409;
                v_error_reason := 'task_evidence_busy';
                v_error_message := 'task is being updated; refresh and retry';
        END;

        IF v_error_reason IS NULL AND v_resume_frame IS NOT NULL THEN
            SELECT EXISTS (
                SELECT 1
                FROM public.tasks AS task
                LEFT JOIN yoao_assets_v1.spatial_item_references AS direct_item
                  ON direct_item.item_id = task.dataset_item_id
                WHERE task.id = v_target_task_id
                  AND direct_item.scene_id = v_scene_id
                  AND direct_item.frame_index = v_resume_frame
                UNION ALL
                SELECT 1
                FROM public.task_dataset_item_links AS link
                JOIN public.tasks AS task ON task.id = link.task_id
                JOIN yoao_assets_v1.spatial_item_references AS linked_item
                  ON linked_item.item_id = link.dataset_item_id
                WHERE link.task_id = v_target_task_id
                  AND link.role = 'primary_lidar'
                  AND task.dataset_item_id IS NULL
                  AND linked_item.scene_id = v_scene_id
                  AND linked_item.frame_index = v_resume_frame
            ) INTO v_target_valid;
            IF v_target_task_id IS NULL OR NOT COALESCE(v_target_valid, false) THEN
                v_error_status := 422;
                v_error_reason := 'resume_frame_unavailable';
                v_error_message := 'resume frame does not have a task in this Scene';
        END IF;

        END IF;

        IF v_error_reason IS NULL AND EXISTS (
            SELECT 1
            FROM public.annotations AS annotation
            JOIN public.scene_tracks AS track
              ON track.id = annotation.scene_track_id
            JOIN public.tasks AS task ON task.id = annotation.task_id
            LEFT JOIN yoao_assets_v1.spatial_item_references AS direct_item
              ON direct_item.item_id = task.dataset_item_id
            LEFT JOIN LATERAL (
                SELECT item.scene_id, item.frame_index
                FROM public.task_dataset_item_links AS link
                JOIN public.tasks AS linked_task ON linked_task.id = link.task_id
                JOIN yoao_assets_v1.spatial_item_references AS item
                  ON item.item_id = link.dataset_item_id
                WHERE link.task_id = task.id
                  AND link.role = 'primary_lidar'
                  AND linked_task.dataset_item_id IS NULL
                LIMIT 1
            ) AS linked_item ON true
            WHERE track.project_id = v_project_id
              AND track.scene_id = v_scene_id
              AND track.track_id = ANY(v_track_ids)
              AND annotation.was_cancelled IS FALSE
              AND (
                  CASE WHEN task.dataset_item_id IS NOT NULL THEN direct_item.scene_id
                       ELSE linked_item.scene_id END IS DISTINCT FROM v_scene_id
                  OR CASE WHEN task.dataset_item_id IS NOT NULL THEN direct_item.frame_index
                          ELSE linked_item.frame_index END IS NULL
              )
        ) THEN
            v_error_status := 409;
            v_error_reason := 'track_crosses_scene';
            v_error_message := 'Scene Track contains a member outside the current Scene';
        END IF;

        IF v_error_reason IS NULL THEN
            FOR v_row IN
                SELECT track.id
                FROM public.scene_tracks AS track
                WHERE track.project_id = v_project_id
                  AND track.scene_id = v_scene_id
                  AND track.track_id = ANY(v_track_ids)
                ORDER BY track.track_id
                FOR UPDATE OF track
            LOOP
                NULL;
            END LOOP;

            FOR v_row IN
                SELECT interval.id
                FROM public.scene_track_intervals AS interval
                JOIN public.scene_tracks AS track
                  ON track.id = interval.scene_track_id
                WHERE track.project_id = v_project_id
                  AND track.scene_id = v_scene_id
                  AND track.track_id = ANY(v_track_ids)
                ORDER BY track.track_id, interval.start_frame, interval.id
                FOR UPDATE OF interval
            LOOP
                NULL;
            END LOOP;

            FOR v_row IN
                SELECT annotation.id
                FROM public.annotations AS annotation
                JOIN public.scene_tracks AS track
                  ON track.id = annotation.scene_track_id
                WHERE track.project_id = v_project_id
                  AND track.scene_id = v_scene_id
                  AND track.track_id = ANY(v_track_ids)
                  AND annotation.was_cancelled IS FALSE
                ORDER BY annotation.id
                FOR UPDATE OF annotation
            LOOP
                NULL;
            END LOOP;
            v_data := pg_catalog.jsonb_build_object('locked', true);
        END IF;

    ELSIF v_action = 'replay' THEN
        IF pg_catalog.jsonb_typeof(p_request -> 'scene_id') IS DISTINCT FROM 'string'
           OR pg_catalog.jsonb_typeof(p_request -> 'actor_id') IS DISTINCT FROM 'string'
           OR pg_catalog.jsonb_typeof(p_request -> 'idempotency_key') IS DISTINCT FROM 'string'
           OR pg_catalog.jsonb_typeof(p_request -> 'request_digest') IS DISTINCT FROM 'string' THEN
            RAISE EXCEPTION 'Invalid Labeling SceneTrack replay request'
                USING ERRCODE = '22023';
        END IF;
        v_scene_id := (p_request ->> 'scene_id')::uuid;
        v_actor_id := (p_request ->> 'actor_id')::uuid;
        v_idempotency_key := p_request ->> 'idempotency_key';
        v_request_digest := p_request ->> 'request_digest';
        IF pg_catalog.length(v_idempotency_key) NOT BETWEEN 8 AND 128
           OR v_request_digest !~ '^[0-9a-f]{64}$' THEN
            RAISE EXCEPTION 'Invalid Labeling SceneTrack replay key or digest'
                USING ERRCODE = '22023';
        END IF;
        PERFORM pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended(
            'aap:scene-track-command:' || v_scene_id::text || ':' ||
            v_actor_id::text || ':' || v_idempotency_key, 0
        ));
        SELECT * INTO v_operation
        FROM public.scene_track_operations AS operation
        WHERE operation.scene_id = v_scene_id
          AND operation.actor_id = v_actor_id
          AND operation.idempotency_key = v_idempotency_key;
        IF FOUND AND v_operation.request_digest IS DISTINCT FROM v_request_digest THEN
            v_error_status := 409;
            v_error_reason := 'idempotency_key_reused';
            v_error_message := 'idempotency key was already used for a different command';
        ELSE
            v_data := pg_catalog.jsonb_build_object(
                'found', FOUND,
                'request_digest', CASE WHEN FOUND THEN v_operation.request_digest ELSE NULL END,
                'response_json', CASE WHEN FOUND THEN v_operation.response_json ELSE NULL END
            );
        END IF;

    ELSIF v_action = 'inspect' THEN
        IF pg_catalog.jsonb_typeof(p_request -> 'scene_id') IS DISTINCT FROM 'string'
           OR pg_catalog.jsonb_typeof(p_request -> 'operation_id') IS DISTINCT FROM 'string' THEN
            RAISE EXCEPTION 'Invalid Labeling SceneTrack inspect request'
                USING ERRCODE = '22023';
        END IF;
        v_scene_id := (p_request ->> 'scene_id')::uuid;
        v_operation_id := (p_request ->> 'operation_id')::uuid;
        SELECT * INTO v_operation
        FROM public.scene_track_operations AS operation
        WHERE operation.id = v_operation_id
          AND operation.scene_id = v_scene_id;
        IF NOT FOUND THEN
            v_error_status := 404;
            v_error_reason := 'operation_not_found';
            v_error_message := 'Scene Track operation was not found';
        ELSE
            SELECT COALESCE(pg_catalog.jsonb_agg(pg_catalog.to_jsonb(task_id) ORDER BY task_id), '[]'::jsonb)
            INTO v_task_ids
            FROM (
                SELECT DISTINCT (member.value ->> 'task_id')::uuid AS task_id
                FROM (
                    SELECT v_operation.before_state AS state
                    UNION ALL
                    SELECT v_operation.after_state AS state
                ) AS snapshots
                CROSS JOIN LATERAL pg_catalog.jsonb_each(snapshots.state -> 'tracks') AS track(key, value)
                CROSS JOIN LATERAL pg_catalog.jsonb_array_elements(track.value -> 'members') AS member(value)
                WHERE member.value ? 'task_id'
            ) AS operation_tasks;
            v_data := pg_catalog.jsonb_build_object(
                'operation', pg_catalog.jsonb_build_object(
                    'id', v_operation.id,
                    'kind', v_operation.kind,
                    'status', v_operation.status,
                    'created_at', v_operation.created_at,
                    'completed_at', v_operation.completed_at,
                    'response_json', v_operation.response_json,
                    'task_ids', COALESCE(v_task_ids, '[]'::jsonb)
                ),
                'before_state', v_operation.before_state,
                'after_state', v_operation.after_state,
                'task_ids', COALESCE(v_task_ids, '[]'::jsonb)
            );
        END IF;

    ELSIF v_action = 'list' THEN
        IF pg_catalog.jsonb_typeof(p_request -> 'scene_id') IS DISTINCT FROM 'string'
           OR pg_catalog.jsonb_typeof(p_request -> 'track_id') IS DISTINCT FROM 'string'
           OR pg_catalog.jsonb_typeof(p_request -> 'limit') IS DISTINCT FROM 'number'
           OR pg_catalog.jsonb_typeof(p_request -> 'committed_only') IS DISTINCT FROM 'boolean'
           OR pg_catalog.jsonb_typeof(p_request -> 'exclude_reverts') IS DISTINCT FROM 'boolean'
           OR p_request ->> 'track_id' = '' OR pg_catalog.length(p_request ->> 'track_id') > 64
           OR (p_request ->> 'limit') !~ '^[0-9]+$'
           OR (p_request ->> 'limit')::integer NOT BETWEEN 1 AND 400 THEN
            RAISE EXCEPTION 'Invalid Labeling SceneTrack list request'
                USING ERRCODE = '22023';
        END IF;
        v_scene_id := (p_request ->> 'scene_id')::uuid;
        SELECT COALESCE(pg_catalog.jsonb_agg(
            pg_catalog.jsonb_build_object(
                'id', listed.id,
                'kind', listed.kind,
                'status', listed.status,
                'created_at', listed.created_at,
                'completed_at', listed.completed_at,
                'response_json', listed.response_json,
                'task_ids', listed.task_ids
            ) ORDER BY listed.created_at DESC
        ), '[]'::jsonb)
        INTO v_operations
        FROM (
            SELECT operation.id, operation.kind, operation.status,
                   operation.created_at, operation.completed_at, operation.response_json,
                   COALESCE((
                       SELECT pg_catalog.jsonb_agg(pg_catalog.to_jsonb(task_id) ORDER BY task_id)
                       FROM (
                           SELECT DISTINCT (member.value ->> 'task_id')::uuid AS task_id
                           FROM (
                               SELECT operation.before_state AS state
                               UNION ALL
                               SELECT operation.after_state AS state
                           ) AS snapshots
                           CROSS JOIN LATERAL pg_catalog.jsonb_each(snapshots.state -> 'tracks') AS track(key, value)
                           CROSS JOIN LATERAL pg_catalog.jsonb_array_elements(track.value -> 'members') AS member(value)
                           WHERE member.value ? 'task_id'
                       ) AS operation_tasks
                   ), '[]'::jsonb) AS task_ids
            FROM public.scene_track_operations AS operation
            WHERE operation.scene_id = v_scene_id
              AND (
                  operation.response_json ->> 'track_id' = p_request ->> 'track_id'
                  OR operation.response_json ->> 'secondary_track_id' = p_request ->> 'track_id'
                  OR operation.response_json ->> 'created_track_id' = p_request ->> 'track_id'
              )
              AND (
                  NOT (p_request ->> 'committed_only')::boolean
                  OR operation.status = 'committed'
              )
              AND (
                  NOT (p_request ->> 'exclude_reverts')::boolean
                  OR operation.kind <> 'revert'
              )
            ORDER BY operation.created_at DESC
            LIMIT (p_request ->> 'limit')::integer
        ) AS listed;
        v_data := pg_catalog.jsonb_build_object('operations', COALESCE(v_operations, '[]'::jsonb));

    ELSIF v_action = 'apply' THEN
        IF pg_catalog.jsonb_typeof(p_request -> 'project_id') IS DISTINCT FROM 'string'
           OR pg_catalog.jsonb_typeof(p_request -> 'scene_id') IS DISTINCT FROM 'string'
           OR pg_catalog.jsonb_typeof(p_request -> 'actor_id') IS DISTINCT FROM 'string'
           OR pg_catalog.jsonb_typeof(p_request -> 'idempotency_key') IS DISTINCT FROM 'string'
           OR pg_catalog.jsonb_typeof(p_request -> 'request_digest') IS DISTINCT FROM 'string'
           OR pg_catalog.jsonb_typeof(p_request -> 'expected_snapshot_token') IS DISTINCT FROM 'string'
           OR pg_catalog.jsonb_typeof(p_request -> 'command') IS DISTINCT FROM 'object'
           OR pg_catalog.jsonb_typeof(p_request -> 'preview') IS DISTINCT FROM 'object'
           OR pg_catalog.jsonb_typeof(p_request -> 'snapshot') IS DISTINCT FROM 'array'
           OR pg_catalog.jsonb_typeof(p_request -> 'after_intervals') IS DISTINCT FROM 'array'
           OR pg_catalog.jsonb_typeof(p_request -> 'created_track_attributes') IS NULL
           OR pg_catalog.jsonb_typeof(p_request -> 'created_track_attributes_meta') IS NULL
           OR pg_catalog.jsonb_typeof(p_request -> 'target_task_id') NOT IN ('null','string') THEN
            RAISE EXCEPTION 'Invalid Labeling SceneTrack apply request'
                USING ERRCODE = '22023';
        END IF;

        v_project_id := (p_request ->> 'project_id')::uuid;
        v_scene_id := (p_request ->> 'scene_id')::uuid;
        v_actor_id := (p_request ->> 'actor_id')::uuid;
        v_idempotency_key := p_request ->> 'idempotency_key';
        v_request_digest := p_request ->> 'request_digest';
        v_expected_snapshot_token := p_request ->> 'expected_snapshot_token';
        v_snapshot_token := p_request #>> '{preview,snapshot_token}';
        v_kind := p_request #>> '{command,kind}';
        v_track_id := p_request #>> '{command,track_id}';
        v_secondary_track_id := NULLIF(p_request #>> '{command,secondary_track_id}', '');
        v_frame_index := NULLIF(p_request #>> '{command,frame_index}', '')::integer;
        v_resume_frame := NULLIF(p_request #>> '{command,resume_frame}', '')::integer;
        v_created_track_id := NULLIF(p_request ->> 'created_track_id', '');
        v_target_task_id := NULLIF(p_request ->> 'target_task_id', '')::uuid;
        v_source_revisions := p_request #> '{preview,source_revisions}';

        IF v_kind IS NULL OR v_kind NOT IN ('split','merge','mark_absent','resume','terminate')
           OR v_track_id IS NULL OR v_track_id = '' OR pg_catalog.length(v_track_id) > 64
           OR v_idempotency_key IS NULL OR pg_catalog.length(v_idempotency_key) NOT BETWEEN 8 AND 128
           OR v_request_digest IS NULL OR v_request_digest !~ '^[0-9a-f]{64}$'
           OR v_expected_snapshot_token IS NULL OR v_expected_snapshot_token !~ '^[0-9a-f]{64}$'
           OR v_snapshot_token IS NULL OR v_snapshot_token !~ '^[0-9a-f]{64}$'
           OR (v_kind = 'merge' AND (v_secondary_track_id IS NULL OR v_secondary_track_id = v_track_id))
           OR (v_kind <> 'merge' AND v_secondary_track_id IS NOT NULL)
           OR (v_kind IN ('split','mark_absent','terminate') AND v_frame_index IS NULL)
           OR (v_kind = 'resume' AND (
               v_resume_frame IS NULL OR p_request #>> '{command,source_annotation_id}' IS NULL
           ))
           OR p_request #>> '{preview,kind}' IS DISTINCT FROM v_kind
           OR p_request #>> '{preview,track_id}' IS DISTINCT FROM v_track_id
           OR NULLIF(p_request #>> '{preview,secondary_track_id}', '') IS DISTINCT FROM v_secondary_track_id
           OR NULLIF(p_request #>> '{preview,frame_index}', '')::integer IS DISTINCT FROM v_frame_index
           OR NULLIF(p_request #>> '{preview,resume_frame}', '')::integer IS DISTINCT FROM v_resume_frame
           OR (p_request #>> '{preview,scene_id}')::uuid IS DISTINCT FROM v_scene_id THEN
            RAISE EXCEPTION 'Invalid or inconsistent Labeling SceneTrack apply request'
                USING ERRCODE = '22023';
        END IF;

        PERFORM pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended(
            'aap:scene-track-command:' || v_scene_id::text || ':' ||
            v_actor_id::text || ':' || v_idempotency_key, 0
        ));
        SELECT * INTO v_operation
        FROM public.scene_track_operations AS operation
        WHERE operation.scene_id = v_scene_id
          AND operation.actor_id = v_actor_id
          AND operation.idempotency_key = v_idempotency_key;
        IF FOUND THEN
            IF v_operation.request_digest IS DISTINCT FROM v_request_digest THEN
                v_error_status := 409;
                v_error_reason := 'idempotency_key_reused';
                v_error_message := 'idempotency key was already used for a different command';
            ELSE
                SELECT COALESCE(pg_catalog.jsonb_agg(pg_catalog.to_jsonb(task_id) ORDER BY task_id), '[]'::jsonb)
                INTO v_task_ids
                FROM (
                    SELECT DISTINCT (member.value ->> 'task_id')::uuid AS task_id
                    FROM (
                        SELECT v_operation.before_state AS state
                        UNION ALL
                        SELECT v_operation.after_state AS state
                    ) AS snapshots
                    CROSS JOIN LATERAL pg_catalog.jsonb_each(snapshots.state -> 'tracks') AS track(key, value)
                    CROSS JOIN LATERAL pg_catalog.jsonb_array_elements(track.value -> 'members') AS member(value)
                    WHERE member.value ? 'task_id'
                ) AS operation_tasks;
                v_data := pg_catalog.jsonb_build_object(
                    'operation', pg_catalog.jsonb_build_object(
                        'id', v_operation.id, 'kind', v_operation.kind,
                        'status', v_operation.status, 'created_at', v_operation.created_at,
                        'completed_at', v_operation.completed_at,
                        'response_json', v_operation.response_json,
                        'task_ids', COALESCE(v_task_ids, '[]'::jsonb)
                    ),
                    'response_json', v_operation.response_json,
                    'task_ids', COALESCE(v_task_ids, '[]'::jsonb),
                    'before_state', v_operation.before_state,
                    'after_state', v_operation.after_state,
                    'replaced_track_ids', '[]'::jsonb,
                    'found', true
                );
            END IF;
        ELSE
            v_track_ids := ARRAY[v_track_id];
            IF v_secondary_track_id IS NOT NULL THEN
                v_track_ids := pg_catalog.array_append(v_track_ids, v_secondary_track_id);
            END IF;
            v_lock_reply := yoao_labeling_v1.scene_track_command(
                pg_catalog.jsonb_build_object(
                    'schema', 'aap-labeling-scene-track-commands/v1',
                    'action', 'lock',
                    'project_id', v_project_id,
                    'scene_id', v_scene_id,
                    'track_ids', pg_catalog.to_jsonb(v_track_ids),
                    'resume_frame', v_resume_frame,
                    'target_task_id', v_target_task_id
                )
            );
            IF COALESCE((v_lock_reply ->> 'ok')::boolean, false) IS FALSE THEN
                v_error_status := (v_lock_reply #>> '{error,status_code}')::integer;
                v_error_reason := v_lock_reply #>> '{error,reason}';
                v_error_message := v_lock_reply #>> '{error,message}';
            ELSIF v_expected_snapshot_token IS DISTINCT FROM v_snapshot_token THEN
                v_error_status := 409;
                v_error_reason := 'track_snapshot_stale';
                v_error_message := 'Scene Track changed after preview; preview the command again';
            ELSIF COALESCE((p_request #>> '{preview,affected_members,requires_confirmation}')::boolean, false)
                  AND NOT COALESCE((p_request #>> '{command,confirm_member_deactivation}')::boolean, false) THEN
                v_error_status := 409;
                v_error_reason := 'member_deactivation_confirmation_required';
                v_error_message := 'keyframe or sample members require explicit confirmation';
            END IF;

            IF v_error_reason IS NULL THEN
                FOR v_entry IN
                    SELECT key, value
                    FROM pg_catalog.jsonb_each(v_source_revisions)
                LOOP
                    SELECT track.revision INTO v_actual_revision
                    FROM public.scene_tracks AS track
                    WHERE track.project_id = v_project_id
                      AND track.scene_id = v_scene_id
                      AND track.track_id = v_entry.key;
                    v_expected_revision := (v_entry.value #>> '{}')::integer;
                    IF NOT FOUND OR COALESCE(NULLIF(v_actual_revision, 0), 1) <> v_expected_revision THEN
                        v_error_status := 409;
                        v_error_reason := 'track_snapshot_stale';
                        v_error_message := 'Scene Track changed after preview; preview the command again';
                        EXIT;
                    END IF;
                END LOOP;
            END IF;

            IF v_error_reason IS NULL THEN
                SELECT COALESCE(pg_catalog.jsonb_agg(
                    pg_catalog.jsonb_build_object(
                        'id', track.id::text,
                        'track_id', track.track_id,
                        'revision', CASE WHEN track.revision IS NULL OR track.revision = 0 THEN 1 ELSE track.revision END,
                        'presence_mode', track.presence_mode,
                        'retired_at', track.retired_at,
                        'intervals', COALESCE((
                            SELECT pg_catalog.jsonb_agg(pg_catalog.jsonb_build_object(
                                'id', interval.id::text,
                                'start_frame', interval.start_frame,
                                'end_frame', interval.end_frame,
                                'source', interval.source,
                                'version', CASE WHEN interval.version IS NULL OR interval.version = 0 THEN 1 ELSE interval.version END
                            ) ORDER BY interval.start_frame, interval.id)
                            FROM public.scene_track_intervals AS interval
                            WHERE interval.scene_track_id = track.id
                        ), '[]'::jsonb),
                        'members', COALESCE((
                            SELECT pg_catalog.jsonb_agg(pg_catalog.jsonb_build_object(
                                'id', member.id::text,
                                'version', CASE WHEN member.version IS NULL OR member.version = 0 THEN 1 ELSE member.version END,
                                'task_id', member.task_id::text,
                                'track_id', member.track_id,
                                'scene_track_id', member.scene_track_id::text,
                                'class_name', member.class_name,
                                'is_active', member.is_active,
                                'temporal_role', member.temporal_role,
                                'sensor_role', member.sensor_role
                            ) ORDER BY member.id)
                            FROM public.annotations AS member
                            WHERE member.scene_track_id = track.id
                              AND member.was_cancelled IS FALSE
                        ), '[]'::jsonb)
                    ) ORDER BY expected.ordinal
                ), '[]'::jsonb)
                INTO v_current_snapshot
                FROM pg_catalog.jsonb_array_elements(p_request -> 'snapshot')
                    WITH ORDINALITY AS expected(value, ordinal)
                LEFT JOIN public.scene_tracks AS track
                  ON track.project_id = v_project_id
                 AND track.scene_id = v_scene_id
                 AND track.track_id = expected.value ->> 'track_id';

                IF v_current_snapshot IS DISTINCT FROM p_request -> 'snapshot' THEN
                    v_error_status := 409;
                    v_error_reason := 'track_snapshot_stale';
                    v_error_message := 'Scene Track changed after preview; preview the command again';
                END IF;
            END IF;

            IF v_error_reason IS NULL THEN
                SELECT array_agg(DISTINCT expected.value ->> 'track_id' ORDER BY expected.value ->> 'track_id')
                INTO v_before_track_ids
                FROM pg_catalog.jsonb_array_elements(p_request -> 'snapshot') AS expected(value);
                v_after_track_ids := v_before_track_ids;
                IF v_kind = 'split' AND v_created_track_id IS NOT NULL THEN
                    v_after_track_ids := pg_catalog.array_append(v_after_track_ids, v_created_track_id);
                END IF;
                SELECT pg_catalog.array_agg(track_id ORDER BY track_id)
                INTO v_after_track_ids
                FROM pg_catalog.unnest(v_after_track_ids) AS track_ids(track_id);

                IF EXISTS (
                    SELECT 1
                    FROM public.scene_tracks AS track
                    WHERE track.project_id = v_project_id
                      AND track.scene_id = v_scene_id
                      AND track.track_id = ANY(v_before_track_ids)
                      AND track.retired_at IS NOT NULL
                ) THEN
                    v_error_status := 409;
                    v_error_reason := 'track_retired';
                    v_error_message := 'retired Scene Track cannot be changed';
                ELSIF v_kind = 'merge' AND (
                    SELECT pg_catalog.count(DISTINCT COALESCE(track.owner_sensor_role, ''))
                    FROM public.scene_tracks AS track
                    WHERE track.project_id = v_project_id
                      AND track.scene_id = v_scene_id
                      AND track.track_id = ANY(v_before_track_ids)
                ) > 1 THEN
                    v_error_status := 409;
                    v_error_reason := 'track_sensor_scope_conflict';
                    v_error_message := 'cannot merge Scene Tracks with different sensor ownership';
                ELSIF EXISTS (
                    SELECT 1
                    FROM public.scene_tracks AS track
                    JOIN public.annotations AS member
                      ON member.scene_track_id = track.id
                    WHERE track.project_id = v_project_id
                      AND track.scene_id = v_scene_id
                      AND track.track_id = ANY(v_before_track_ids)
                      AND member.was_cancelled IS FALSE
                      AND (member.track_id IS DISTINCT FROM track.track_id
                           OR member.class_name IS DISTINCT FROM track.class_name)
                ) THEN
                    v_error_status := 409;
                    v_error_reason := 'member_identity_mismatch';
                    v_error_message := 'Scene Track member identity does not match its Track';
                ELSIF EXISTS (
                    SELECT 1
                    FROM public.scene_tracks AS track
                    JOIN public.annotations AS member
                      ON member.scene_track_id = track.id
                    WHERE track.project_id = v_project_id
                      AND track.scene_id = v_scene_id
                      AND track.track_id = ANY(v_before_track_ids)
                      AND member.was_cancelled IS FALSE
                      AND member.is_locked IS TRUE
                ) THEN
                    v_error_status := 409;
                    v_error_reason := 'annotation_locked';
                    v_error_message := 'unlock every Scene Track member before changing its lifecycle';
                ELSE
                    IF EXISTS (
                    SELECT 1
                    FROM public.scene_tracks AS track
                    JOIN public.annotations AS member
                      ON member.scene_track_id = track.id
                    WHERE track.project_id = v_project_id
                      AND track.scene_id = v_scene_id
                      AND track.track_id = ANY(v_before_track_ids)
                      AND member.was_cancelled IS FALSE
                    GROUP BY track.track_id
                    HAVING count(*) > 5000
                    ) THEN
                        v_error_status := 422;
                        v_error_reason := 'track_member_limit_exceeded';
                        v_error_message := 'Scene Track command cannot exceed 5000 members';
                    END IF;
                END IF;
            END IF;

            IF v_error_reason IS NULL THEN
                SELECT pg_catalog.array_agg(DISTINCT expected.value ->> 'track_id' ORDER BY expected.value ->> 'track_id')
                INTO v_track_ids
                FROM pg_catalog.jsonb_array_elements(p_request -> 'after_intervals') AS expected(value);
                IF v_track_ids IS DISTINCT FROM v_after_track_ids
                   OR EXISTS (
                       SELECT 1
                       FROM pg_catalog.jsonb_array_elements(p_request -> 'after_intervals') AS sets(value)
                       WHERE pg_catalog.jsonb_typeof(sets.value -> 'intervals') IS DISTINCT FROM 'array'
                   ) THEN
                    v_error_status := 422;
                    v_error_reason := 'interval_invalid';
                    v_error_message := 'Scene Track interval is invalid';
                END IF;
            END IF;

            IF v_error_reason IS NULL THEN
                SELECT pg_catalog.jsonb_build_object('tracks', COALESCE(pg_catalog.jsonb_object_agg(
                    track.track_id,
                    pg_catalog.jsonb_build_object(
                        'id', track.id::text,
                        'track_id', track.track_id,
                        'class_name', track.class_name,
                        'presence_mode', track.presence_mode,
                        'attributes', CASE WHEN track.attributes IS NULL OR track.attributes IN ('null'::jsonb, '{}'::jsonb, '[]'::jsonb, '""'::jsonb, '0'::jsonb, 'false'::jsonb) THEN '{}'::jsonb ELSE track.attributes END,
                        'attributes_meta', CASE WHEN track.attributes_meta IS NULL OR track.attributes_meta IN ('null'::jsonb, '{}'::jsonb, '[]'::jsonb, '""'::jsonb, '0'::jsonb, 'false'::jsonb) THEN '{}'::jsonb ELSE track.attributes_meta END,
                        'revision', CASE WHEN track.revision IS NULL OR track.revision = 0 THEN 1 ELSE track.revision END,
                        'retired_at', CASE WHEN track.retired_at IS NULL THEN NULL ELSE pg_catalog.to_jsonb(track.retired_at) END,
                        'intervals', COALESCE((
                            SELECT pg_catalog.jsonb_agg(pg_catalog.jsonb_build_object(
                                'id', interval.id::text,
                                'start_frame', interval.start_frame,
                                'end_frame', interval.end_frame,
                                'source', interval.source,
                                'version', CASE WHEN interval.version IS NULL OR interval.version = 0 THEN 1 ELSE interval.version END
                            ) ORDER BY interval.start_frame, interval.id)
                            FROM public.scene_track_intervals AS interval
                            WHERE interval.scene_track_id = track.id
                        ), '[]'::jsonb),
                        'members', COALESCE((
                            SELECT pg_catalog.jsonb_agg(pg_catalog.jsonb_build_object(
                                'id', member.id::text,
                                'task_id', member.task_id::text,
                                'track_id', member.track_id,
                                'scene_track_id', member.scene_track_id::text,
                                'class_name', member.class_name,
                                'is_active', member.is_active,
                                'is_hidden', member.is_hidden,
                                'temporal_role', member.temporal_role,
                                'sensor_role', member.sensor_role,
                                'version', CASE WHEN member.version IS NULL OR member.version = 0 THEN 1 ELSE member.version END
                            ) ORDER BY member.id)
                            FROM public.annotations AS member
                            WHERE member.scene_track_id = track.id
                              AND member.was_cancelled IS FALSE
                        ), '[]'::jsonb)
                    ) ORDER BY track.track_id
                ), '{}'::jsonb))
                INTO v_before_state
                FROM public.scene_tracks AS track
                WHERE track.project_id = v_project_id
                  AND track.scene_id = v_scene_id
                  AND track.track_id = ANY(v_before_track_ids);

                v_operation_id := pg_catalog.gen_random_uuid();
                INSERT INTO public.scene_track_operations (
                    id, scene_id, actor_id, kind, idempotency_key, request_digest,
                    snapshot_token, source_revisions, result_revisions, before_state,
                    after_state, inverse_payload, response_json, status
                ) VALUES (
                    v_operation_id, v_scene_id, v_actor_id, v_kind, v_idempotency_key,
                    v_request_digest, v_snapshot_token, v_source_revisions, '{}'::jsonb,
                    v_before_state, '{}'::jsonb,
                    pg_catalog.jsonb_build_object('restore', v_before_state),
                    '{}'::jsonb, 'committed'
                );

                SELECT * INTO v_primary
                FROM public.scene_tracks AS track
                WHERE track.project_id = v_project_id
                  AND track.scene_id = v_scene_id
                  AND track.track_id = v_track_id;
                v_primary_id := v_primary.id;
                IF v_secondary_track_id IS NOT NULL THEN
                    SELECT * INTO v_secondary
                    FROM public.scene_tracks AS track
                    WHERE track.project_id = v_project_id
                      AND track.scene_id = v_scene_id
                      AND track.track_id = v_secondary_track_id;
                    v_secondary_id := v_secondary.id;
                END IF;

                IF v_kind = 'split' THEN
                    IF v_created_track_id IS NULL THEN
                        RAISE EXCEPTION 'Split command is missing its created Track ID'
                            USING ERRCODE = '22023';
                    END IF;
                    INSERT INTO public.scene_tracks (
                        id, project_id, scene_id, track_id, class_name, presence_mode,
                        attributes, attributes_meta, revision, created_by, owner_sensor_role
                    ) VALUES (
                        pg_catalog.gen_random_uuid(), v_primary.project_id, v_primary.scene_id,
                        v_created_track_id, v_primary.class_name, 'explicit',
                        p_request -> 'created_track_attributes',
                        p_request -> 'created_track_attributes_meta', 1, v_actor_id,
                        v_primary.owner_sensor_role
                    ) RETURNING id INTO v_created_track_uuid;
                    UPDATE public.annotations AS member
                    SET track_id = v_created_track_id,
                        scene_track_id = v_created_track_uuid,
                        version = (CASE WHEN member.version IS NULL OR member.version = 0 THEN 1 ELSE member.version END) + 1,
                        updated_at = pg_catalog.transaction_timestamp()
                    FROM public.tasks AS task
                    LEFT JOIN yoao_assets_v1.spatial_item_references AS direct_item
                      ON direct_item.item_id = task.dataset_item_id
                    LEFT JOIN LATERAL (
                        SELECT item.scene_id, item.frame_index
                        FROM public.task_dataset_item_links AS link
                        JOIN yoao_assets_v1.spatial_item_references AS item
                          ON item.item_id = link.dataset_item_id
                        WHERE link.task_id = task.id
                          AND link.role = 'primary_lidar'
                          AND task.dataset_item_id IS NULL
                        LIMIT 1
                    ) AS linked_item ON true
                    WHERE member.task_id = task.id
                      AND member.scene_track_id = v_primary_id
                      AND member.was_cancelled IS FALSE
                      AND CASE WHEN task.dataset_item_id IS NOT NULL THEN direct_item.frame_index
                               ELSE linked_item.frame_index END > v_frame_index;
                    UPDATE public.annotations AS member
                    SET version = (CASE WHEN member.version IS NULL OR member.version = 0 THEN 1 ELSE member.version END) + 1,
                        updated_at = pg_catalog.transaction_timestamp()
                    FROM public.tasks AS task
                    LEFT JOIN yoao_assets_v1.spatial_item_references AS direct_item
                      ON direct_item.item_id = task.dataset_item_id
                    LEFT JOIN LATERAL (
                        SELECT item.scene_id, item.frame_index
                        FROM public.task_dataset_item_links AS link
                        JOIN yoao_assets_v1.spatial_item_references AS item
                          ON item.item_id = link.dataset_item_id
                        WHERE link.task_id = task.id
                          AND link.role = 'primary_lidar'
                          AND task.dataset_item_id IS NULL
                        LIMIT 1
                    ) AS linked_item ON true
                    WHERE member.task_id = task.id
                      AND member.scene_track_id = v_primary_id
                      AND member.was_cancelled IS FALSE
                      AND CASE WHEN task.dataset_item_id IS NOT NULL THEN direct_item.frame_index
                               ELSE linked_item.frame_index END <= v_frame_index;
                    UPDATE public.scene_tracks AS track
                    SET revision = (CASE WHEN track.revision IS NULL OR track.revision = 0 THEN 1 ELSE track.revision END) + 1,
                        presence_mode = 'explicit',
                        updated_at = pg_catalog.transaction_timestamp()
                    WHERE track.id = v_primary_id;

                ELSIF v_kind = 'merge' THEN
                    UPDATE public.annotations AS member
                    SET version = (CASE WHEN member.version IS NULL OR member.version = 0 THEN 1 ELSE member.version END) + 1,
                        updated_at = pg_catalog.transaction_timestamp()
                    WHERE member.scene_track_id = v_primary_id
                      AND member.was_cancelled IS FALSE;
                    UPDATE public.annotations AS member
                    SET track_id = v_primary.track_id,
                        scene_track_id = v_primary_id,
                        version = (CASE WHEN member.version IS NULL OR member.version = 0 THEN 1 ELSE member.version END) + 1,
                        updated_at = pg_catalog.transaction_timestamp()
                    WHERE member.scene_track_id = v_secondary_id
                      AND member.was_cancelled IS FALSE;
                    UPDATE public.scene_tracks AS track
                    SET revision = (CASE WHEN track.revision IS NULL OR track.revision = 0 THEN 1 ELSE track.revision END) + 1,
                        presence_mode = 'explicit',
                        updated_at = pg_catalog.transaction_timestamp()
                    WHERE track.id = v_primary_id;
                    UPDATE public.scene_tracks AS track
                    SET revision = (CASE WHEN track.revision IS NULL OR track.revision = 0 THEN 1 ELSE track.revision END) + 1,
                        presence_mode = 'explicit',
                        retired_at = pg_catalog.clock_timestamp(),
                        updated_at = pg_catalog.transaction_timestamp()
                    WHERE track.id = v_secondary_id;

                ELSIF v_kind IN ('mark_absent','terminate') THEN
                    UPDATE public.annotations AS member
                    SET is_active = false,
                        is_hidden = true,
                        version = (CASE WHEN member.version IS NULL OR member.version = 0 THEN 1 ELSE member.version END) + 1,
                        updated_at = pg_catalog.transaction_timestamp()
                    FROM public.tasks AS task
                    LEFT JOIN yoao_assets_v1.spatial_item_references AS direct_item
                      ON direct_item.item_id = task.dataset_item_id
                    LEFT JOIN LATERAL (
                        SELECT item.scene_id, item.frame_index
                        FROM public.task_dataset_item_links AS link
                        JOIN yoao_assets_v1.spatial_item_references AS item
                          ON item.item_id = link.dataset_item_id
                        WHERE link.task_id = task.id
                          AND link.role = 'primary_lidar'
                          AND task.dataset_item_id IS NULL
                        LIMIT 1
                    ) AS linked_item ON true
                    WHERE member.task_id = task.id
                      AND member.scene_track_id = v_primary_id
                      AND member.was_cancelled IS FALSE
                      AND member.is_active IS TRUE
                      AND (
                          (v_kind = 'terminate'
                           AND CASE WHEN task.dataset_item_id IS NOT NULL THEN direct_item.frame_index
                                    ELSE linked_item.frame_index END > v_frame_index)
                          OR
                          (v_kind = 'mark_absent'
                           AND CASE WHEN task.dataset_item_id IS NOT NULL THEN direct_item.frame_index
                                    ELSE linked_item.frame_index END >= v_frame_index
                           AND (v_resume_frame IS NULL OR CASE WHEN task.dataset_item_id IS NOT NULL THEN direct_item.frame_index
                                                              ELSE linked_item.frame_index END < v_resume_frame))
                      );
                    UPDATE public.scene_tracks AS track
                    SET revision = (CASE WHEN track.revision IS NULL OR track.revision = 0 THEN 1 ELSE track.revision END) + 1,
                        presence_mode = 'explicit',
                        updated_at = pg_catalog.transaction_timestamp()
                    WHERE track.id = v_primary_id;

                ELSE
                    v_target_task_id := (p_request ->> 'target_task_id')::uuid;
                    IF v_target_task_id IS NULL THEN
                        RAISE EXCEPTION 'Resume command is missing its target Task'
                            USING ERRCODE = '22023';
                    END IF;
                    INSERT INTO public.annotations (
                        id, task_id, project_id, user_id, source, annotation_type,
                        tool_unit_id, class_name, geometry, track_id, scene_track_id,
                        temporal_role, sensor_role, sensor_dataset_item_id,
                        sensor_visibility, calibration_revision, calibration_digest,
                        attributes, attributes_meta, z_order, is_active,
                        is_hidden, was_cancelled, ground_truth, is_locked, version
                    )
                    SELECT pg_catalog.gen_random_uuid(), v_target_task_id,
                           source.project_id, v_actor_id, 'manual', source.annotation_type,
                           source.tool_unit_id, source.class_name, source.geometry,
                           source.track_id, source.scene_track_id, 'keyframe',
                           source.sensor_role,
                           CASE WHEN source.sensor_role IS NOT NULL THEN
                               COALESCE(
                                   (
                                       SELECT target_link.dataset_item_id
                                       FROM public.task_dataset_item_links AS target_link
                                       WHERE target_link.task_id = v_target_task_id
                                         AND target_link.role = source.sensor_role
                                       LIMIT 1
                                   ),
                                   source.sensor_dataset_item_id
                               )
                           ELSE NULL END,
                           source.sensor_visibility,
                           source.calibration_revision,
                           source.calibration_digest,
                           CASE WHEN source.attributes IS NULL OR source.attributes IN ('null'::jsonb, '{}'::jsonb, '[]'::jsonb, '""'::jsonb, '0'::jsonb, 'false'::jsonb) THEN '{}'::jsonb ELSE source.attributes END,
                           CASE WHEN source.attributes_meta IS NULL OR source.attributes_meta IN ('null'::jsonb, '{}'::jsonb, '[]'::jsonb, '""'::jsonb, '0'::jsonb, 'false'::jsonb) THEN '{}'::jsonb ELSE source.attributes_meta END,
                           source.z_order, true, false, false, false, false, 1
                    FROM public.annotations AS source
                    WHERE source.id = (p_request #>> '{command,source_annotation_id}')::uuid;
                    UPDATE public.scene_tracks AS track
                    SET revision = (CASE WHEN track.revision IS NULL OR track.revision = 0 THEN 1 ELSE track.revision END) + 1,
                        presence_mode = 'explicit',
                        updated_at = pg_catalog.transaction_timestamp()
                    WHERE track.id = v_primary_id;
                END IF;

                FOR v_interval_set IN
                    SELECT value FROM pg_catalog.jsonb_array_elements(p_request -> 'after_intervals') AS sets(value)
                LOOP
                    SELECT track.id INTO v_interval_track_id
                    FROM public.scene_tracks AS track
                    WHERE track.project_id = v_project_id
                      AND track.scene_id = v_scene_id
                      AND track.track_id = v_interval_set ->> 'track_id';
                    IF FOUND THEN
                        v_replaced_track_ids := pg_catalog.array_append(v_replaced_track_ids, v_interval_track_id);
                        IF EXISTS (
                            SELECT 1 FROM public.scene_track_intervals AS interval
                            WHERE interval.scene_track_id = v_interval_track_id
                        ) THEN
                            DELETE FROM public.scene_track_intervals AS interval
                            WHERE interval.scene_track_id = v_interval_track_id;
                        END IF;
                        IF pg_catalog.jsonb_array_length(v_interval_set -> 'intervals') > 0 THEN
                            INSERT INTO public.scene_track_intervals (
                                id, scene_track_id, start_frame, end_frame, source,
                                version, created_by, operation_id
                            )
                            SELECT pg_catalog.gen_random_uuid(), v_interval_track_id,
                                   (spec.value ->> 'start_frame')::integer,
                                   NULLIF(spec.value ->> 'end_frame', '')::integer,
                                   spec.value ->> 'source', 1, v_actor_id, v_operation_id
                            FROM pg_catalog.jsonb_array_elements(v_interval_set -> 'intervals')
                                WITH ORDINALITY AS spec(value, ordinal)
                            ORDER BY spec.ordinal;
                        END IF;
                    END IF;
                END LOOP;

                SELECT COALESCE(pg_catalog.jsonb_object_agg(
                    track.track_id,
                    CASE WHEN track.revision IS NULL OR track.revision = 0 THEN 1 ELSE track.revision END
                ), '{}'::jsonb)
                INTO v_result_revisions
                FROM public.scene_tracks AS track
                WHERE track.project_id = v_project_id
                  AND track.scene_id = v_scene_id
                  AND track.track_id = ANY(v_after_track_ids);

                SELECT pg_catalog.jsonb_build_object('tracks', COALESCE(pg_catalog.jsonb_object_agg(
                    track.track_id,
                    pg_catalog.jsonb_build_object(
                        'id', track.id::text,
                        'track_id', track.track_id,
                        'class_name', track.class_name,
                        'presence_mode', track.presence_mode,
                        'attributes', CASE WHEN track.attributes IS NULL OR track.attributes IN ('null'::jsonb, '{}'::jsonb, '[]'::jsonb, '""'::jsonb, '0'::jsonb, 'false'::jsonb) THEN '{}'::jsonb ELSE track.attributes END,
                        'attributes_meta', CASE WHEN track.attributes_meta IS NULL OR track.attributes_meta IN ('null'::jsonb, '{}'::jsonb, '[]'::jsonb, '""'::jsonb, '0'::jsonb, 'false'::jsonb) THEN '{}'::jsonb ELSE track.attributes_meta END,
                        'revision', CASE WHEN track.revision IS NULL OR track.revision = 0 THEN 1 ELSE track.revision END,
                        'retired_at', CASE WHEN track.retired_at IS NULL THEN NULL ELSE pg_catalog.to_jsonb(track.retired_at) END,
                        'intervals', COALESCE((
                            SELECT pg_catalog.jsonb_agg(pg_catalog.jsonb_build_object(
                                'id', interval.id::text,
                                'start_frame', interval.start_frame,
                                'end_frame', interval.end_frame,
                                'source', interval.source,
                                'version', CASE WHEN interval.version IS NULL OR interval.version = 0 THEN 1 ELSE interval.version END
                            ) ORDER BY interval.start_frame, interval.id)
                            FROM public.scene_track_intervals AS interval
                            WHERE interval.scene_track_id = track.id
                        ), '[]'::jsonb),
                        'members', COALESCE((
                            SELECT pg_catalog.jsonb_agg(pg_catalog.jsonb_build_object(
                                'id', member.id::text,
                                'task_id', member.task_id::text,
                                'track_id', member.track_id,
                                'scene_track_id', member.scene_track_id::text,
                                'class_name', member.class_name,
                                'is_active', member.is_active,
                                'is_hidden', member.is_hidden,
                                'temporal_role', member.temporal_role,
                                'sensor_role', member.sensor_role,
                                'version', CASE WHEN member.version IS NULL OR member.version = 0 THEN 1 ELSE member.version END
                            ) ORDER BY member.id)
                            FROM public.annotations AS member
                            WHERE member.scene_track_id = track.id
                              AND member.was_cancelled IS FALSE
                        ), '[]'::jsonb)
                    ) ORDER BY track.track_id
                ), '{}'::jsonb))
                INTO v_after_state
                FROM public.scene_tracks AS track
                WHERE track.project_id = v_project_id
                  AND track.scene_id = v_scene_id
                  AND track.track_id = ANY(v_after_track_ids);

                v_response := (p_request -> 'preview') || pg_catalog.jsonb_build_object(
                    'contract_version', 1,
                    'operation_id', v_operation_id::text,
                    'status', 'committed',
                    'created_track_id', v_created_track_id,
                    'result_revisions', v_result_revisions
                );
                UPDATE public.scene_track_operations AS operation
                SET result_revisions = v_result_revisions,
                    after_state = v_after_state,
                    response_json = v_response
                WHERE operation.id = v_operation_id
                RETURNING * INTO v_operation;

                SELECT COALESCE(pg_catalog.jsonb_agg(pg_catalog.to_jsonb(task_id) ORDER BY task_id), '[]'::jsonb)
                INTO v_task_ids
                FROM (
                    SELECT DISTINCT (member.value ->> 'task_id')::uuid AS task_id
                    FROM (
                        SELECT v_before_state AS state
                        UNION ALL
                        SELECT v_after_state AS state
                    ) AS snapshots
                    CROSS JOIN LATERAL pg_catalog.jsonb_each(snapshots.state -> 'tracks') AS track(key, value)
                    CROSS JOIN LATERAL pg_catalog.jsonb_array_elements(track.value -> 'members') AS member(value)
                    WHERE member.value ? 'task_id'
                ) AS operation_tasks;
                v_data := pg_catalog.jsonb_build_object(
                    'operation', pg_catalog.jsonb_build_object(
                        'id', v_operation.id, 'kind', v_operation.kind,
                        'status', v_operation.status, 'created_at', v_operation.created_at,
                        'completed_at', v_operation.completed_at,
                        'response_json', v_operation.response_json,
                        'task_ids', COALESCE(v_task_ids, '[]'::jsonb)
                    ),
                    'response_json', v_response,
                    'task_ids', COALESCE(v_task_ids, '[]'::jsonb),
                    'before_state', v_before_state,
                    'after_state', v_after_state,
                    'replaced_track_ids', pg_catalog.to_jsonb(v_replaced_track_ids),
                    'found', false
                );
            END IF;
        END IF;

    ELSIF v_action = 'revert' THEN
        IF pg_catalog.jsonb_typeof(p_request -> 'scene_id') IS DISTINCT FROM 'string'
           OR pg_catalog.jsonb_typeof(p_request -> 'operation_id') IS DISTINCT FROM 'string'
           OR pg_catalog.jsonb_typeof(p_request -> 'actor_id') IS DISTINCT FROM 'string'
           OR pg_catalog.jsonb_typeof(p_request -> 'idempotency_key') IS DISTINCT FROM 'string' THEN
            RAISE EXCEPTION 'Invalid Labeling SceneTrack revert request'
                USING ERRCODE = '22023';
        END IF;
        v_scene_id := (p_request ->> 'scene_id')::uuid;
        v_operation_id := (p_request ->> 'operation_id')::uuid;
        v_actor_id := (p_request ->> 'actor_id')::uuid;
        v_idempotency_key := p_request ->> 'idempotency_key';
        IF pg_catalog.length(v_idempotency_key) NOT BETWEEN 8 AND 128 THEN
            RAISE EXCEPTION 'Invalid Labeling SceneTrack revert idempotency key'
                USING ERRCODE = '22023';
        END IF;
        PERFORM pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended(
            'aap:scene-track-command:' || v_scene_id::text || ':' ||
            v_actor_id::text || ':' || v_idempotency_key, 0
        ));
        SELECT * INTO v_operation
        FROM public.scene_track_operations AS operation
        WHERE operation.scene_id = v_scene_id
          AND operation.actor_id = v_actor_id
          AND operation.idempotency_key = v_idempotency_key;
        IF FOUND THEN
            IF v_operation.kind <> 'revert'
               OR v_operation.request_digest IS DISTINCT FROM v_operation_id::text THEN
                v_error_status := 409;
                v_error_reason := 'idempotency_key_reused';
                v_error_message := 'idempotency key was already used for a different command';
            ELSE
                SELECT COALESCE(pg_catalog.jsonb_agg(pg_catalog.to_jsonb(task_id) ORDER BY task_id), '[]'::jsonb)
                INTO v_task_ids
                FROM (
                    SELECT DISTINCT (member.value ->> 'task_id')::uuid AS task_id
                    FROM (
                        SELECT v_operation.before_state AS state
                        UNION ALL
                        SELECT v_operation.after_state AS state
                    ) AS snapshots
                    CROSS JOIN LATERAL pg_catalog.jsonb_each(snapshots.state -> 'tracks') AS track(key, value)
                    CROSS JOIN LATERAL pg_catalog.jsonb_array_elements(track.value -> 'members') AS member(value)
                    WHERE member.value ? 'task_id'
                ) AS operation_tasks;
                v_data := pg_catalog.jsonb_build_object(
                    'operation', pg_catalog.jsonb_build_object(
                        'id', v_operation.id, 'kind', v_operation.kind,
                        'status', v_operation.status, 'created_at', v_operation.created_at,
                        'completed_at', v_operation.completed_at,
                        'response_json', v_operation.response_json,
                        'task_ids', COALESCE(v_task_ids, '[]'::jsonb)
                    ),
                    'response_json', v_operation.response_json,
                    'task_ids', COALESCE(v_task_ids, '[]'::jsonb),
                    'before_state', v_operation.before_state,
                    'after_state', v_operation.after_state,
                    'replaced_track_ids', '[]'::jsonb,
                    'found', true
                );
            END IF;
        ELSE
            SELECT * INTO v_operation
            FROM public.scene_track_operations AS operation
            WHERE operation.id = v_operation_id
              AND operation.scene_id = v_scene_id;
            IF NOT FOUND THEN
                v_error_status := 404;
                v_error_reason := 'operation_not_found';
                v_error_message := 'Scene Track operation was not found';
            ELSIF v_operation.kind = 'revert' THEN
                v_error_status := 409;
                v_error_reason := 'revert_of_revert_unsupported';
                v_error_message := 'revert operations cannot be reverted';
            ELSIF v_operation.status <> 'committed' THEN
                v_error_status := 409;
                v_error_reason := 'operation_already_reverted';
                v_error_message := 'operation was already reverted';
            END IF;

            IF v_error_reason IS NULL THEN
                SELECT COALESCE(pg_catalog.jsonb_agg(pg_catalog.jsonb_build_object('id', task_id) ORDER BY task_id), '[]'::jsonb)
                INTO v_task_ids
                FROM (
                    SELECT DISTINCT (member.value ->> 'task_id')::uuid AS task_id
                    FROM (
                        SELECT v_operation.before_state AS state
                        UNION ALL
                        SELECT v_operation.after_state AS state
                    ) AS snapshots
                    CROSS JOIN LATERAL pg_catalog.jsonb_each(snapshots.state -> 'tracks') AS track(key, value)
                    CROSS JOIN LATERAL pg_catalog.jsonb_array_elements(track.value -> 'members') AS member(value)
                    WHERE member.value ? 'task_id'
                ) AS operation_tasks;

                BEGIN
                    FOR v_row IN
                        SELECT task.id
                        FROM public.tasks AS task
                        WHERE task.id IN (
                            SELECT (item.value ->> 'id')::uuid
                            FROM pg_catalog.jsonb_array_elements(COALESCE(v_task_ids, '[]'::jsonb)) AS item(value)
                        )
                        ORDER BY task.id
                        FOR UPDATE OF task NOWAIT
                    LOOP
                        NULL;
                    END LOOP;
                EXCEPTION
                    WHEN lock_not_available OR deadlock_detected THEN
                        v_error_status := 409;
                        v_error_reason := 'task_evidence_busy';
                        v_error_message := 'task is being updated; refresh and retry';
                END;
            END IF;

            IF v_error_reason IS NULL THEN
                SELECT * INTO v_operation
                FROM public.scene_track_operations AS operation
                WHERE operation.id = v_operation_id
                  AND operation.scene_id = v_scene_id
                FOR UPDATE;
                IF NOT FOUND OR v_operation.status <> 'committed' THEN
                    v_error_status := 409;
                    v_error_reason := 'operation_already_reverted';
                    v_error_message := 'operation was already reverted';
                END IF;
            END IF;

            IF v_error_reason IS NULL THEN
                SELECT pg_catalog.array_agg(DISTINCT key ORDER BY key)
                INTO v_before_track_ids
                FROM (
                    SELECT track.key
                    FROM pg_catalog.jsonb_each(v_operation.before_state -> 'tracks') AS track(key, value)
                    UNION
                    SELECT track.key
                    FROM pg_catalog.jsonb_each(v_operation.after_state -> 'tracks') AS track(key, value)
                ) AS track_keys;
                v_after_track_ids := v_before_track_ids;

                FOR v_row IN
                    SELECT track.id
                    FROM public.scene_tracks AS track
                    WHERE track.scene_id = v_scene_id
                      AND track.track_id = ANY(v_before_track_ids)
                    ORDER BY track.track_id
                    FOR UPDATE OF track
                LOOP
                    NULL;
                END LOOP;

                IF EXISTS (
                    SELECT 1
                    FROM pg_catalog.jsonb_each(v_operation.result_revisions) AS expected(track_id, revision)
                    LEFT JOIN public.scene_tracks AS track
                      ON track.scene_id = v_scene_id
                     AND track.track_id = expected.track_id
                    WHERE track.id IS NULL
                       OR (CASE WHEN track.revision IS NULL OR track.revision = 0 THEN 1 ELSE track.revision END)
                          <> (expected.revision #>> '{}')::integer
                ) THEN
                    v_error_status := 409;
                    v_error_reason := 'operation_revert_stale';
                    v_error_message := 'Scene Track changed after this operation and cannot be reverted safely';
                END IF;
            END IF;

            IF v_error_reason IS NULL THEN
                FOR v_row IN
                    SELECT annotation.id
                    FROM public.annotations AS annotation
                    WHERE annotation.id IN (
                        SELECT DISTINCT (member.value ->> 'id')::uuid
                        FROM (
                            SELECT v_operation.before_state AS state
                            UNION ALL
                            SELECT v_operation.after_state AS state
                        ) AS snapshots
                        CROSS JOIN LATERAL pg_catalog.jsonb_each(snapshots.state -> 'tracks') AS track(key, value)
                        CROSS JOIN LATERAL pg_catalog.jsonb_array_elements(track.value -> 'members') AS member(value)
                    )
                    ORDER BY annotation.id
                    FOR UPDATE OF annotation
                LOOP
                    NULL;
                END LOOP;

                IF EXISTS (
                    SELECT 1
                    FROM pg_catalog.jsonb_each(v_operation.after_state -> 'tracks') AS track(key, value)
                    CROSS JOIN LATERAL pg_catalog.jsonb_array_elements(track.value -> 'members') AS expected(value)
                    LEFT JOIN public.annotations AS annotation
                      ON annotation.id = (expected.value ->> 'id')::uuid
                    WHERE annotation.id IS NULL
                       OR (CASE WHEN annotation.version IS NULL OR annotation.version = 0 THEN 1 ELSE annotation.version END)
                          <> (expected.value ->> 'version')::integer
                ) THEN
                    v_error_status := 409;
                    v_error_reason := 'operation_revert_stale';
                    v_error_message := 'Scene Track member changed after this operation';
                END IF;
            END IF;

            IF v_error_reason IS NULL AND EXISTS (
                SELECT 1
                FROM pg_catalog.jsonb_each(v_operation.before_state -> 'tracks') AS track(key, value)
                LEFT JOIN public.scene_tracks AS current_track
                  ON current_track.scene_id = v_scene_id
                 AND current_track.track_id = track.key
                WHERE current_track.id IS NULL
            ) THEN
                v_error_status := 409;
                v_error_reason := 'operation_revert_track_missing';
                v_error_message := 'a required Scene Track was deleted after the operation';
            END IF;

            IF v_error_reason IS NULL AND EXISTS (
                SELECT 1
                FROM pg_catalog.jsonb_each(v_operation.before_state -> 'tracks') AS track(key, value)
                CROSS JOIN LATERAL pg_catalog.jsonb_array_elements(track.value -> 'members') AS member(value)
                LEFT JOIN public.annotations AS current_member
                  ON current_member.id = (member.value ->> 'id')::uuid
                WHERE current_member.id IS NULL
            ) THEN
                v_error_status := 409;
                v_error_reason := 'operation_revert_member_missing';
                v_error_message := 'a required Scene Track member was deleted after the operation';
            END IF;

            IF v_error_reason IS NULL THEN
                v_before_state := v_operation.after_state;
                v_operation_id := pg_catalog.gen_random_uuid();
                INSERT INTO public.scene_track_operations (
                    id, scene_id, actor_id, kind, idempotency_key, request_digest,
                    snapshot_token, source_revisions, result_revisions, before_state,
                    after_state, inverse_payload, response_json, status
                ) VALUES (
                    v_operation_id, v_scene_id, v_actor_id, 'revert', v_idempotency_key,
                    v_operation.id::text, v_operation.snapshot_token,
                    v_operation.result_revisions, '{}'::jsonb, v_operation.after_state,
                    '{}'::jsonb,
                    pg_catalog.jsonb_build_object('operation_id', v_operation.id::text),
                    '{}'::jsonb, 'committed'
                );

                FOR v_entry IN
                    SELECT track.key AS track_id, track.value AS state
                    FROM pg_catalog.jsonb_each(v_operation.before_state -> 'tracks') AS track(key, value)
                    ORDER BY track.key
                LOOP
                    UPDATE public.scene_tracks AS current_track
                    SET class_name = v_entry.state ->> 'class_name',
                        presence_mode = COALESCE(v_entry.state ->> 'presence_mode', 'inferred'),
                        attributes = CASE
                            WHEN v_entry.state -> 'attributes' IS NULL OR v_entry.state -> 'attributes' = 'null'::jsonb
                            THEN '{}'::jsonb ELSE v_entry.state -> 'attributes' END,
                        attributes_meta = CASE
                            WHEN v_entry.state -> 'attributes_meta' IS NULL OR v_entry.state -> 'attributes_meta' = 'null'::jsonb
                            THEN '{}'::jsonb ELSE v_entry.state -> 'attributes_meta' END,
                        retired_at = NULLIF(v_entry.state ->> 'retired_at', '')::timestamptz,
                        revision = (CASE WHEN current_track.revision IS NULL OR current_track.revision = 0 THEN 1 ELSE current_track.revision END) + 1,
                        updated_at = pg_catalog.transaction_timestamp()
                    WHERE current_track.scene_id = v_scene_id
                      AND current_track.track_id = v_entry.track_id;
                END LOOP;

                UPDATE public.scene_tracks AS current_track
                SET revision = (CASE WHEN current_track.revision IS NULL OR current_track.revision = 0 THEN 1 ELSE current_track.revision END) + 1,
                    retired_at = pg_catalog.clock_timestamp(),
                    updated_at = pg_catalog.transaction_timestamp()
                WHERE current_track.scene_id = v_scene_id
                  AND current_track.track_id = ANY(v_after_track_ids)
                  AND NOT EXISTS (
                      SELECT 1
                      FROM pg_catalog.jsonb_each(v_operation.before_state -> 'tracks') AS before_track(key, value)
                      WHERE before_track.key = current_track.track_id
                  );

                FOR v_entry IN
                    SELECT member.value AS state
                    FROM pg_catalog.jsonb_each(v_operation.before_state -> 'tracks') AS track(key, value)
                    CROSS JOIN LATERAL pg_catalog.jsonb_array_elements(track.value -> 'members') AS member(value)
                    ORDER BY (member.value ->> 'id')::uuid
                LOOP
                    UPDATE public.annotations AS current_member
                    SET track_id = v_entry.state ->> 'track_id',
                        scene_track_id = NULLIF(v_entry.state ->> 'scene_track_id', '')::uuid,
                        class_name = v_entry.state ->> 'class_name',
                        is_active = (v_entry.state ->> 'is_active')::boolean,
                        is_hidden = (v_entry.state ->> 'is_hidden')::boolean,
                        temporal_role = v_entry.state ->> 'temporal_role',
                        version = (CASE WHEN current_member.version IS NULL OR current_member.version = 0 THEN 1 ELSE current_member.version END) + 1,
                        updated_at = pg_catalog.transaction_timestamp()
                    WHERE current_member.id = (v_entry.state ->> 'id')::uuid;
                END LOOP;

                FOR v_entry IN
                    SELECT member.value AS state
                    FROM pg_catalog.jsonb_each(v_operation.after_state -> 'tracks') AS track(key, value)
                    CROSS JOIN LATERAL pg_catalog.jsonb_array_elements(track.value -> 'members') AS member(value)
                    WHERE NOT EXISTS (
                        SELECT 1
                        FROM pg_catalog.jsonb_each(v_operation.before_state -> 'tracks') AS before_track(key, value)
                        CROSS JOIN LATERAL pg_catalog.jsonb_array_elements(before_track.value -> 'members') AS before_member(value)
                        WHERE before_member.value ->> 'id' = member.value ->> 'id'
                    )
                    ORDER BY (member.value ->> 'id')::uuid
                LOOP
                    UPDATE public.annotations AS current_member
                    SET is_active = false,
                        is_hidden = true,
                        version = (CASE WHEN current_member.version IS NULL OR current_member.version = 0 THEN 1 ELSE current_member.version END) + 1,
                        updated_at = pg_catalog.transaction_timestamp()
                    WHERE current_member.id = (v_entry.state ->> 'id')::uuid;
                END LOOP;

                FOR v_entry IN
                    SELECT track.track_id, track.id,
                           before_track.value AS before_state
                    FROM public.scene_tracks AS track
                    LEFT JOIN pg_catalog.jsonb_each(v_operation.before_state -> 'tracks') AS before_track(key, value)
                      ON before_track.key = track.track_id
                    WHERE track.scene_id = v_scene_id
                      AND track.track_id = ANY(v_after_track_ids)
                    ORDER BY track.track_id
                LOOP
                    IF EXISTS (
                        SELECT 1 FROM public.scene_track_intervals AS interval
                        WHERE interval.scene_track_id = v_entry.id
                    ) THEN
                        DELETE FROM public.scene_track_intervals AS interval
                        WHERE interval.scene_track_id = v_entry.id;
                    END IF;
                    IF v_entry.before_state IS NOT NULL
                       AND pg_catalog.jsonb_array_length(v_entry.before_state -> 'intervals') > 0 THEN
                        INSERT INTO public.scene_track_intervals (
                            id, scene_track_id, start_frame, end_frame, source,
                            version, created_by, operation_id
                        )
                        SELECT pg_catalog.gen_random_uuid(), v_entry.id,
                               (interval.value ->> 'start_frame')::integer,
                               NULLIF(interval.value ->> 'end_frame', '')::integer,
                               interval.value ->> 'source', 1, v_actor_id, v_operation_id
                        FROM pg_catalog.jsonb_array_elements(v_entry.before_state -> 'intervals')
                            WITH ORDINALITY AS interval(value, ordinal)
                        ORDER BY interval.ordinal;
                    END IF;
                    v_replaced_track_ids := pg_catalog.array_append(v_replaced_track_ids, v_entry.id);
                END LOOP;

                UPDATE public.scene_track_operations AS original
                SET status = 'reverted', reverted_by_operation_id = v_operation_id
                WHERE original.id = v_operation.id;

                SELECT COALESCE(pg_catalog.jsonb_object_agg(
                    track.track_id,
                    CASE WHEN track.revision IS NULL OR track.revision = 0 THEN 1 ELSE track.revision END
                ), '{}'::jsonb)
                INTO v_result_revisions
                FROM public.scene_tracks AS track
                WHERE track.scene_id = v_scene_id
                  AND track.track_id = ANY(v_after_track_ids);

                SELECT pg_catalog.jsonb_build_object('tracks', COALESCE(pg_catalog.jsonb_object_agg(
                    track.track_id,
                    pg_catalog.jsonb_build_object(
                        'id', track.id::text,
                        'track_id', track.track_id,
                        'class_name', track.class_name,
                        'presence_mode', track.presence_mode,
                        'attributes', CASE WHEN track.attributes IS NULL OR track.attributes IN ('null'::jsonb, '{}'::jsonb, '[]'::jsonb, '""'::jsonb, '0'::jsonb, 'false'::jsonb) THEN '{}'::jsonb ELSE track.attributes END,
                        'attributes_meta', CASE WHEN track.attributes_meta IS NULL OR track.attributes_meta IN ('null'::jsonb, '{}'::jsonb, '[]'::jsonb, '""'::jsonb, '0'::jsonb, 'false'::jsonb) THEN '{}'::jsonb ELSE track.attributes_meta END,
                        'revision', CASE WHEN track.revision IS NULL OR track.revision = 0 THEN 1 ELSE track.revision END,
                        'retired_at', CASE WHEN track.retired_at IS NULL THEN NULL ELSE pg_catalog.to_jsonb(track.retired_at) END,
                        'intervals', COALESCE((
                            SELECT pg_catalog.jsonb_agg(pg_catalog.jsonb_build_object(
                                'id', interval.id::text,
                                'start_frame', interval.start_frame,
                                'end_frame', interval.end_frame,
                                'source', interval.source,
                                'version', CASE WHEN interval.version IS NULL OR interval.version = 0 THEN 1 ELSE interval.version END
                            ) ORDER BY interval.start_frame, interval.id)
                            FROM public.scene_track_intervals AS interval
                            WHERE interval.scene_track_id = track.id
                        ), '[]'::jsonb),
                        'members', COALESCE((
                            SELECT pg_catalog.jsonb_agg(pg_catalog.jsonb_build_object(
                                'id', member.id::text,
                                'task_id', member.task_id::text,
                                'track_id', member.track_id,
                                'scene_track_id', member.scene_track_id::text,
                                'class_name', member.class_name,
                                'is_active', member.is_active,
                                'is_hidden', member.is_hidden,
                                'temporal_role', member.temporal_role,
                                'sensor_role', member.sensor_role,
                                'version', CASE WHEN member.version IS NULL OR member.version = 0 THEN 1 ELSE member.version END
                            ) ORDER BY member.id)
                            FROM public.annotations AS member
                            WHERE member.scene_track_id = track.id
                              AND member.was_cancelled IS FALSE
                        ), '[]'::jsonb)
                    ) ORDER BY track.track_id
                ), '{}'::jsonb))
                INTO v_after_state
                FROM public.scene_tracks AS track
                WHERE track.scene_id = v_scene_id
                  AND track.track_id = ANY(v_after_track_ids);

                v_response := v_operation.response_json || pg_catalog.jsonb_build_object(
                    'kind', 'revert',
                    'operation_id', v_operation_id::text,
                    'status', 'committed',
                    'created_track_id', NULL,
                    'source_revisions', v_operation.result_revisions,
                    'result_revisions', v_result_revisions,
                    'before_intervals', v_operation.response_json -> 'after_intervals',
                    'after_intervals', v_operation.response_json -> 'before_intervals'
                );
                UPDATE public.scene_track_operations AS revert_operation
                SET result_revisions = v_result_revisions,
                    after_state = v_after_state,
                    response_json = v_response
                WHERE revert_operation.id = v_operation_id
                RETURNING * INTO v_operation;

                SELECT COALESCE(pg_catalog.jsonb_agg(pg_catalog.to_jsonb(task_id) ORDER BY task_id), '[]'::jsonb)
                INTO v_task_ids
                FROM (
                    SELECT DISTINCT (member.value ->> 'task_id')::uuid AS task_id
                    FROM (
                        SELECT v_before_state AS state
                        UNION ALL
                        SELECT v_after_state AS state
                    ) AS snapshots
                    CROSS JOIN LATERAL pg_catalog.jsonb_each(snapshots.state -> 'tracks') AS track(key, value)
                    CROSS JOIN LATERAL pg_catalog.jsonb_array_elements(track.value -> 'members') AS member(value)
                    WHERE member.value ? 'task_id'
                ) AS operation_tasks;
                v_data := pg_catalog.jsonb_build_object(
                    'operation', pg_catalog.jsonb_build_object(
                        'id', v_operation.id, 'kind', v_operation.kind,
                        'status', v_operation.status, 'created_at', v_operation.created_at,
                        'completed_at', v_operation.completed_at,
                        'response_json', v_operation.response_json,
                        'task_ids', COALESCE(v_task_ids, '[]'::jsonb)
                    ),
                    'response_json', v_response,
                    'task_ids', COALESCE(v_task_ids, '[]'::jsonb),
                    'before_state', v_before_state,
                    'after_state', v_after_state,
                    'replaced_track_ids', pg_catalog.to_jsonb(v_replaced_track_ids),
                    'found', false
                );
            END IF;
        END IF;
    END IF;

    IF v_error_reason IS NOT NULL THEN
        RETURN pg_catalog.jsonb_build_object(
            'schema', 'aap-labeling-scene-track-commands/v1',
            'action', v_action,
            'ok', false,
            'data', NULL,
            'error', pg_catalog.jsonb_build_object(
                'status_code', v_error_status,
                'reason', v_error_reason,
                'message', v_error_message
            )
        );
    END IF;
    RETURN pg_catalog.jsonb_build_object(
        'schema', 'aap-labeling-scene-track-commands/v1',
        'action', v_action,
        'ok', true,
        'data', v_data,
        'error', NULL
    );
END;
$function$;
