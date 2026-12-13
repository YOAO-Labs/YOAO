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
    v_sensor_role text;
    v_owner_sensor_role text;
    v_track_owner_sensor_role text;
    v_expected_sensor_role text;
    v_is_track_primary boolean;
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
        IF (v_keys IS DISTINCT FROM ARRAY[
            'annotation_id', 'class_name', 'expected_scene_track_id',
            'expected_temporal_role', 'expected_track_id', 'expected_version',
            'geometry_type', 'project_id', 'target_track_id', 'task_id'
        ]::text[]
            AND v_keys IS DISTINCT FROM ARRAY[
            'annotation_id', 'class_name', 'expected_scene_track_id',
            'expected_sensor_role', 'expected_temporal_role', 'expected_track_id',
            'expected_version', 'geometry_type', 'project_id', 'target_track_id', 'task_id'
        ]::text[])
           OR (v_source_request ? 'expected_sensor_role'
               AND (jsonb_typeof(v_source_request -> 'expected_sensor_role') NOT IN ('string', 'null')
                    OR (jsonb_typeof(v_source_request -> 'expected_sensor_role') = 'string'
                        AND (v_source_request ->> 'expected_sensor_role' NOT LIKE 'camera_%'
                             OR char_length(v_source_request ->> 'expected_sensor_role') NOT BETWEEN 8 AND 50))))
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
        IF (v_keys IS DISTINCT FROM ARRAY[
            'annotation_id', 'annotation_type', 'attributes', 'class_name',
            'geometry', 'project_id', 'source', 'source_annotation_id',
            'task_id', 'temporal_role', 'tool_unit_id', 'track_id',
            'video_segment_id'
        ]::text[]
            AND v_keys IS DISTINCT FROM ARRAY[
            'annotation_id', 'annotation_type', 'attributes', 'calibration_digest',
            'calibration_revision', 'class_name', 'geometry', 'project_id',
            'sensor_dataset_item_id', 'sensor_role', 'sensor_visibility', 'source',
            'source_annotation_id', 'task_id', 'temporal_role', 'tool_unit_id',
            'track_id', 'video_segment_id'
        ]::text[])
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
        IF v_target_request ? 'sensor_role' THEN
            IF jsonb_typeof(v_target_request -> 'sensor_role') NOT IN ('string', 'null')
               OR jsonb_typeof(v_target_request -> 'sensor_dataset_item_id') NOT IN ('string', 'null')
               OR (jsonb_typeof(v_target_request -> 'sensor_dataset_item_id') = 'string'
                   AND v_target_request ->> 'sensor_dataset_item_id' !~ '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$')
               OR jsonb_typeof(v_target_request -> 'sensor_visibility') NOT IN ('string', 'null')
               OR jsonb_typeof(v_target_request -> 'calibration_revision') NOT IN ('number', 'null')
               OR (jsonb_typeof(v_target_request -> 'calibration_revision') = 'number'
                   AND (v_target_request ->> 'calibration_revision' !~ '^[1-9][0-9]*$'
                        OR (v_target_request ->> 'calibration_revision')::bigint > 2147483647))
               OR jsonb_typeof(v_target_request -> 'calibration_digest') NOT IN ('string', 'null')
               OR (jsonb_typeof(v_target_request -> 'calibration_digest') = 'string'
                   AND char_length(v_target_request ->> 'calibration_digest') <> 64) THEN
                RAISE EXCEPTION 'Invalid Labeling cross-frame target camera fields'
                    USING ERRCODE = '22023';
            END IF;
            v_sensor_role := v_target_request ->> 'sensor_role';
            IF v_sensor_role IS NULL THEN
                IF jsonb_typeof(v_target_request -> 'sensor_dataset_item_id') IS DISTINCT FROM 'null'
                   OR jsonb_typeof(v_target_request -> 'sensor_visibility') IS DISTINCT FROM 'null'
                   OR jsonb_typeof(v_target_request -> 'calibration_revision') IS DISTINCT FROM 'null'
                   OR jsonb_typeof(v_target_request -> 'calibration_digest') IS DISTINCT FROM 'null' THEN
                    RAISE EXCEPTION 'Invalid Labeling cross-frame target camera context'
                        USING ERRCODE = '22023';
                END IF;
            ELSE
                IF v_sensor_role NOT LIKE 'camera_%'
                   OR char_length(v_sensor_role) NOT BETWEEN 8 AND 50
                   OR jsonb_typeof(v_target_request -> 'sensor_dataset_item_id') IS DISTINCT FROM 'string'
                   OR v_target_request ->> 'sensor_visibility' NOT IN ('visible', 'occluded', 'truncated', 'unknown')
                   OR (jsonb_typeof(v_target_request -> 'calibration_revision') = 'null')
                      IS DISTINCT FROM (jsonb_typeof(v_target_request -> 'calibration_digest') = 'null')
                   OR v_target_request ->> 'annotation_type' NOT IN ('bbox', 'rotated_bbox', 'polygon', 'multi_polygon', 'polyline', 'keypoint')
                   OR (v_target_request -> 'geometry' ->> 'type') IS DISTINCT FROM (v_target_request ->> 'annotation_type') THEN
                    RAISE EXCEPTION 'Invalid Labeling cross-frame target camera context'
                        USING ERRCODE = '22023';
                END IF;
            END IF;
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
        IF (v_keys IS DISTINCT FROM ARRAY[
            'annotation_id', 'class_name', 'expected_temporal_role',
            'expected_version', 'geometry', 'project_id',
            'source_annotation_id', 'task_id', 'temporal_role', 'track_id'
        ]::text[]
            AND v_keys IS DISTINCT FROM ARRAY[
            'annotation_id', 'calibration_digest', 'calibration_revision',
            'class_name', 'expected_temporal_role', 'expected_version',
            'geometry', 'project_id', 'sensor_dataset_item_id', 'sensor_role',
            'sensor_visibility', 'source_annotation_id', 'task_id',
            'temporal_role', 'track_id'
        ]::text[])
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
        IF v_overwrite_request ? 'sensor_role' THEN
            IF jsonb_typeof(v_overwrite_request -> 'sensor_role') NOT IN ('string', 'null')
               OR jsonb_typeof(v_overwrite_request -> 'sensor_dataset_item_id') NOT IN ('string', 'null')
               OR (jsonb_typeof(v_overwrite_request -> 'sensor_dataset_item_id') = 'string'
                   AND v_overwrite_request ->> 'sensor_dataset_item_id' !~ '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$')
               OR jsonb_typeof(v_overwrite_request -> 'sensor_visibility') NOT IN ('string', 'null')
               OR jsonb_typeof(v_overwrite_request -> 'calibration_revision') NOT IN ('number', 'null')
               OR (jsonb_typeof(v_overwrite_request -> 'calibration_revision') = 'number'
                   AND (v_overwrite_request ->> 'calibration_revision' !~ '^[1-9][0-9]*$'
                        OR (v_overwrite_request ->> 'calibration_revision')::bigint > 2147483647))
               OR jsonb_typeof(v_overwrite_request -> 'calibration_digest') NOT IN ('string', 'null')
               OR (jsonb_typeof(v_overwrite_request -> 'calibration_digest') = 'string'
                   AND char_length(v_overwrite_request ->> 'calibration_digest') <> 64) THEN
                RAISE EXCEPTION 'Invalid Labeling cross-frame overwrite camera fields'
                    USING ERRCODE = '22023';
            END IF;
            v_sensor_role := v_overwrite_request ->> 'sensor_role';
            IF v_sensor_role IS NULL THEN
                IF jsonb_typeof(v_overwrite_request -> 'sensor_dataset_item_id') IS DISTINCT FROM 'null'
                   OR jsonb_typeof(v_overwrite_request -> 'sensor_visibility') IS DISTINCT FROM 'null'
                   OR jsonb_typeof(v_overwrite_request -> 'calibration_revision') IS DISTINCT FROM 'null'
                   OR jsonb_typeof(v_overwrite_request -> 'calibration_digest') IS DISTINCT FROM 'null' THEN
                    RAISE EXCEPTION 'Invalid Labeling cross-frame overwrite camera context'
                        USING ERRCODE = '22023';
                END IF;
            ELSE
                IF v_sensor_role NOT LIKE 'camera_%'
                   OR char_length(v_sensor_role) NOT BETWEEN 8 AND 50
                   OR jsonb_typeof(v_overwrite_request -> 'sensor_dataset_item_id') IS DISTINCT FROM 'string'
                   OR v_overwrite_request ->> 'sensor_visibility' NOT IN ('visible', 'occluded', 'truncated', 'unknown')
                   OR (jsonb_typeof(v_overwrite_request -> 'calibration_revision') = 'null')
                      IS DISTINCT FROM (jsonb_typeof(v_overwrite_request -> 'calibration_digest') = 'null')
                   OR (v_overwrite_request -> 'geometry' ->> 'type') NOT IN ('bbox', 'rotated_bbox', 'polygon', 'multi_polygon', 'keypoint') THEN
                    RAISE EXCEPTION 'Invalid Labeling cross-frame overwrite camera context'
                        USING ERRCODE = '22023';
                END IF;
            END IF;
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
           OR (v_source_request ->> 'expected_sensor_role') IS DISTINCT FROM (v_overwrite_request ->> 'sensor_role')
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
        IF (v_keys IS DISTINCT FROM ARRAY[
            'class_name', 'frames', 'interval_source', 'project_id', 'scene_id', 'track_id'
        ]::text[]
            AND v_keys IS DISTINCT FROM ARRAY[
            'class_name', 'frames', 'interval_source', 'owner_sensor_role',
            'project_id', 'scene_id', 'track_id'
        ]::text[])
           OR (v_track_request ? 'owner_sensor_role'
               AND (jsonb_typeof(v_track_request -> 'owner_sensor_role') NOT IN ('string', 'null')
                    OR (jsonb_typeof(v_track_request -> 'owner_sensor_role') = 'string'
                        AND (v_track_request ->> 'owner_sensor_role' NOT LIKE 'camera_%'
                             OR char_length(v_track_request ->> 'owner_sensor_role') NOT BETWEEN 8 AND 50))))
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
            v_owner_sensor_role := CASE WHEN v_track_request ? 'owner_sensor_role' THEN v_track_request ->> 'owner_sensor_role' ELSE NULL END;
            v_expected_sensor_role := CASE WHEN v_source_request ? 'expected_sensor_role' THEN v_source_request ->> 'expected_sensor_role' ELSE NULL END;
            IF v_track_request ->> 'track_id' IS DISTINCT FROM v_source_request ->> 'target_track_id'
               OR v_track_request ->> 'class_name' IS DISTINCT FROM v_source_request ->> 'class_name'
               OR v_track_request ->> 'project_id' IS DISTINCT FROM v_project_id::text
               OR (v_owner_sensor_role IS NOT NULL AND v_owner_sensor_role IS DISTINCT FROM v_expected_sensor_role) THEN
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
            v_owner_sensor_role := CASE WHEN v_track_request ? 'owner_sensor_role' THEN v_track_request ->> 'owner_sensor_role' ELSE NULL END;
            v_expected_sensor_role := CASE WHEN v_source_request ? 'expected_sensor_role' THEN v_source_request ->> 'expected_sensor_role' ELSE NULL END;
            IF v_track_request ->> 'track_id' IS DISTINCT FROM v_source_request ->> 'target_track_id'
               OR v_track_request ->> 'class_name' IS DISTINCT FROM v_source_request ->> 'class_name'
               OR v_track_request ->> 'project_id' IS DISTINCT FROM v_project_id::text
               OR (v_owner_sensor_role IS NOT NULL AND v_owner_sensor_role IS DISTINCT FROM v_expected_sensor_role) THEN
                RAISE EXCEPTION 'SceneTrack ensure does not match overwritten source'
                    USING ERRCODE = '22023';
            END IF;
        END LOOP;
    ELSIF v_scene_track_count <> 1 OR EXISTS (
        SELECT 1 FROM jsonb_array_elements(p_request -> 'source_annotations') AS rows(value)
        WHERE (value ->> 'geometry_type') NOT IN ('box_3d', 'bbox', 'rotated_bbox', 'keypoint')
           OR value ->> 'expected_track_id' IS DISTINCT FROM value ->> 'target_track_id'
           OR ((value ->> 'expected_sensor_role') IS NOT NULL AND (value ->> 'geometry_type') = 'box_3d')
    ) OR (
        SELECT count(DISTINCT value ->> 'geometry_type')
        FROM jsonb_array_elements(p_request -> 'source_annotations') AS rows(value)
    ) <> 1 OR (
        SELECT count(DISTINCT COALESCE(value ->> 'expected_sensor_role', ''))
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
        v_owner_sensor_role := CASE WHEN v_track_request ? 'owner_sensor_role' THEN v_track_request ->> 'owner_sensor_role' ELSE NULL END;
        v_expected_sensor_role := CASE WHEN v_source_request ? 'expected_sensor_role' THEN v_source_request ->> 'expected_sensor_role' ELSE NULL END;
        IF v_track_request ->> 'track_id' IS DISTINCT FROM v_source_request ->> 'target_track_id'
           OR v_track_request ->> 'class_name' IS DISTINCT FROM v_source_request ->> 'class_name'
           OR v_track_request ->> 'project_id' IS DISTINCT FROM v_project_id::text
           OR (v_owner_sensor_role IS NOT NULL AND v_owner_sensor_role IS DISTINCT FROM v_expected_sensor_role) THEN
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
               OR v_annotation.sensor_role IS DISTINCT FROM (v_source_request ->> 'expected_sensor_role')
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
               OR v_annotation.sensor_role IS DISTINCT FROM (v_overwrite_request ->> 'sensor_role')
               OR (v_annotation.sensor_role IS NOT NULL
                   AND v_annotation.annotation_type IS DISTINCT FROM (v_overwrite_request -> 'geometry' ->> 'type'))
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
           OR (v_target_request ->> 'sensor_role') IS DISTINCT FROM v_source.sensor_role
           OR v_target_request -> 'attributes' IS DISTINCT FROM COALESCE(v_source.attributes, '{}'::jsonb)
           OR v_target_request ->> 'project_id' IS DISTINCT FROM v_project_id::text THEN
            RAISE EXCEPTION 'Cross-frame target does not match its source'
                USING ERRCODE = '22023';
        END IF;
        IF (v_target_request ->> 'sensor_role') IS NOT NULL
           AND NOT EXISTS (
               SELECT 1
               FROM public.task_dataset_item_links AS link
               WHERE link.task_id = (v_target_request ->> 'task_id')::uuid
                 AND link.role = v_target_request ->> 'sensor_role'
                 AND link.dataset_item_id = (v_target_request ->> 'sensor_dataset_item_id')::uuid
           ) THEN
            RAISE EXCEPTION USING ERRCODE = 'P0001',
                MESSAGE = 'aap_labeling_cross_frame_write_error',
                DETAIL = jsonb_build_object(
                    'status_code', 409,
                    'detail', jsonb_build_object(
                        'reason', 'camera_role_not_linked',
                        'task_id', (v_target_request ->> 'task_id')::uuid,
                        'sensor_role', v_target_request ->> 'sensor_role'
                    )
                )::text;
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
           OR (v_overwrite_request ->> 'sensor_role') IS DISTINCT FROM v_source.sensor_role
           OR v_overwrite_request ->> 'project_id' IS DISTINCT FROM v_project_id::text THEN
            RAISE EXCEPTION 'Cross-frame overwrite does not match its source'
                USING ERRCODE = '22023';
        END IF;
        IF (v_overwrite_request ->> 'sensor_role') IS NOT NULL
           AND NOT EXISTS (
               SELECT 1
               FROM public.task_dataset_item_links AS link
               WHERE link.task_id = (v_overwrite_request ->> 'task_id')::uuid
                 AND link.role = v_overwrite_request ->> 'sensor_role'
                 AND link.dataset_item_id = (v_overwrite_request ->> 'sensor_dataset_item_id')::uuid
           ) THEN
            RAISE EXCEPTION USING ERRCODE = 'P0001',
                MESSAGE = 'aap_labeling_cross_frame_write_error',
                DETAIL = jsonb_build_object(
                    'status_code', 409,
                    'detail', jsonb_build_object(
                        'reason', 'camera_role_not_linked',
                        'task_id', (v_overwrite_request ->> 'task_id')::uuid,
                        'sensor_role', v_overwrite_request ->> 'sensor_role'
                    )
                )::text;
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
                temporal_role, attributes, sensor_dataset_item_id, sensor_role,
                sensor_visibility, calibration_revision, calibration_digest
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
                v_target_request -> 'attributes',
                NULLIF(v_target_request ->> 'sensor_dataset_item_id', '')::uuid,
                v_target_request ->> 'sensor_role',
                v_target_request ->> 'sensor_visibility',
                NULLIF(v_target_request ->> 'calibration_revision', '')::integer,
                v_target_request ->> 'calibration_digest'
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
                v_track_owner_sensor_role := v_scene_reply #>> '{data,track,owner_sensor_role}';
                v_is_track_primary := COALESCE(v_source.sensor_role, '') = COALESCE(v_track_owner_sensor_role, '');
                v_scene_tracks := v_scene_tracks || jsonb_build_array(jsonb_build_object(
                    'track', v_scene_reply #> '{data,track}',
                    'changed', v_scene_reply #> '{data,changed}'
                ));

                IF EXISTS (
                    SELECT 1
                    FROM public.annotations AS existing
                    WHERE existing.task_id = v_inserted.task_id
                      AND existing.id <> v_inserted.id
                      AND existing.is_active IS TRUE
                      AND existing.was_cancelled IS FALSE
                      AND existing.scene_track_id = v_track_uuid
                      AND COALESCE(existing.sensor_role, '') = COALESCE(v_inserted.sensor_role, '')
                      AND (v_inserted.sensor_role IS NULL OR existing.annotation_type = v_inserted.annotation_type)
                ) THEN
                    RAISE EXCEPTION USING ERRCODE = 'P0001',
                        MESSAGE = 'aap_labeling_cross_frame_write_error',
                        DETAIL = jsonb_build_object(
                            'status_code', 409,
                            'detail', jsonb_build_object(
                                'reason', 'track_duplicate_frame',
                                'task_id', v_inserted.task_id,
                                'track_id', v_inserted.track_id,
                                'sensor_role', v_inserted.sensor_role
                            )
                        )::text;
                END IF;

                IF v_is_track_primary THEN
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
                ELSIF v_source.scene_track_id IS DISTINCT FROM v_track_uuid THEN
                    UPDATE public.annotations AS annotation
                    SET scene_track_id = v_track_uuid,
                        updated_at = transaction_timestamp()
                    WHERE annotation.id = v_source.id
                    RETURNING * INTO v_source;
                    v_written_fields := ARRAY(
                        SELECT DISTINCT field_name
                        FROM unnest(
                            v_written_fields || ARRAY[
                                'scene_track_id', 'updated_at'
                            ]::text[]
                        ) AS field_name
                    );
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
                sensor_dataset_item_id = CASE
                    WHEN (v_overwrite_request ->> 'sensor_role') IS NOT NULL
                    THEN (v_overwrite_request ->> 'sensor_dataset_item_id')::uuid
                    ELSE annotation.sensor_dataset_item_id
                END,
                sensor_visibility = CASE
                    WHEN (v_overwrite_request ->> 'sensor_role') IS NOT NULL
                    THEN v_overwrite_request ->> 'sensor_visibility'
                    ELSE annotation.sensor_visibility
                END,
                calibration_revision = CASE
                    WHEN (v_overwrite_request ->> 'sensor_role') IS NOT NULL
                    THEN NULLIF(v_overwrite_request ->> 'calibration_revision', '')::integer
                    ELSE annotation.calibration_revision
                END,
                calibration_digest = CASE
                    WHEN (v_overwrite_request ->> 'sensor_role') IS NOT NULL
                    THEN v_overwrite_request ->> 'calibration_digest'
                    ELSE annotation.calibration_digest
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
            v_track_owner_sensor_role := v_scene_reply #>> '{data,track,owner_sensor_role}';
            v_is_track_primary := COALESCE(v_source.sensor_role, '') = COALESCE(v_track_owner_sensor_role, '');
            v_scene_tracks := v_scene_tracks || jsonb_build_array(jsonb_build_object(
                'track', v_scene_reply #> '{data,track}',
                'changed', v_scene_reply #> '{data,changed}'
            ));

            IF v_is_track_primary THEN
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
            ELSIF v_source.scene_track_id IS DISTINCT FROM v_track_uuid THEN
                UPDATE public.annotations AS annotation
                SET scene_track_id = v_track_uuid,
                    updated_at = transaction_timestamp()
                WHERE annotation.id = v_source.id
                RETURNING * INTO v_source;
                v_written_fields := ARRAY(
                    SELECT DISTINCT field_name
                    FROM unnest(
                        v_written_fields || ARRAY[
                            'scene_track_id', 'updated_at'
                        ]::text[]
                    ) AS field_name
                );
            END IF;
            IF v_updated.scene_track_id IS DISTINCT FROM v_track_uuid THEN
                IF EXISTS (
                    SELECT 1
                    FROM public.annotations AS existing
                    WHERE existing.task_id = v_updated.task_id
                      AND existing.id <> v_updated.id
                      AND existing.is_active IS TRUE
                      AND existing.was_cancelled IS FALSE
                      AND existing.scene_track_id = v_track_uuid
                      AND COALESCE(existing.sensor_role, '') = COALESCE(v_updated.sensor_role, '')
                      AND (v_updated.sensor_role IS NULL OR existing.annotation_type = v_updated.annotation_type)
                ) THEN
                    RAISE EXCEPTION USING ERRCODE = 'P0001',
                        MESSAGE = 'aap_labeling_cross_frame_write_error',
                        DETAIL = jsonb_build_object(
                            'status_code', 409,
                            'detail', jsonb_build_object(
                                'reason', 'track_duplicate_frame',
                                'task_id', v_updated.task_id,
                                'track_id', v_updated.track_id,
                                'sensor_role', v_updated.sensor_role
                            )
                        )::text;
                END IF;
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
                temporal_role, attributes, sensor_dataset_item_id, sensor_role,
                sensor_visibility, calibration_revision, calibration_digest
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
                v_target_request -> 'attributes',
                NULLIF(v_target_request ->> 'sensor_dataset_item_id', '')::uuid,
                v_target_request ->> 'sensor_role',
                v_target_request ->> 'sensor_visibility',
                NULLIF(v_target_request ->> 'calibration_revision', '')::integer,
                v_target_request ->> 'calibration_digest'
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
        v_track_owner_sensor_role := v_scene_reply #>> '{data,track,owner_sensor_role}';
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
            v_is_track_primary := COALESCE(v_source.sensor_role, '') = COALESCE(v_track_owner_sensor_role, '');
            IF v_is_track_primary THEN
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
            ELSIF v_source.scene_track_id IS DISTINCT FROM v_track_uuid THEN
                UPDATE public.annotations AS annotation
                SET scene_track_id = v_track_uuid,
                    updated_at = transaction_timestamp()
                WHERE annotation.id = v_source.id
                RETURNING * INTO v_source;
                v_written_fields := ARRAY[
                    'scene_track_id', 'updated_at'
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
            SELECT * INTO v_inserted
            FROM public.annotations AS annotation
            WHERE annotation.id = (v_target_request ->> 'annotation_id')::uuid;
            IF EXISTS (
                SELECT 1
                FROM public.annotations AS existing
                WHERE existing.task_id = v_inserted.task_id
                  AND existing.id <> v_inserted.id
                  AND existing.is_active IS TRUE
                  AND existing.was_cancelled IS FALSE
                  AND existing.scene_track_id = v_track_uuid
                  AND COALESCE(existing.sensor_role, '') = COALESCE(v_inserted.sensor_role, '')
                  AND (v_inserted.sensor_role IS NULL OR existing.annotation_type = v_inserted.annotation_type)
            ) THEN
                RAISE EXCEPTION USING ERRCODE = 'P0001',
                    MESSAGE = 'aap_labeling_cross_frame_write_error',
                    DETAIL = jsonb_build_object(
                        'status_code', 409,
                        'detail', jsonb_build_object(
                            'reason', 'track_duplicate_frame',
                            'task_id', v_inserted.task_id,
                            'track_id', v_inserted.track_id,
                            'sensor_role', v_inserted.sensor_role
                        )
                    )::text;
            END IF;
            UPDATE public.annotations AS annotation
            SET scene_track_id = v_track_uuid,
                updated_at = transaction_timestamp()
            WHERE annotation.id = v_inserted.id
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
$function$;
-- aap-statement-break
CREATE OR REPLACE FUNCTION yoao_labeling_v1.annotation_transfer_command(p_request jsonb)
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'pg_catalog', 'pg_temp'
 SET "TimeZone" TO 'UTC'
AS $function$
DECLARE
    v_operation text;
    v_expected text[];
    v_fields text[];
    v_data jsonb := '{}'::jsonb;
    v_row record;
    v_task_id uuid;
    v_project_id uuid;
    v_track_id text;
    v_task jsonb;
    v_tasks jsonb := '[]'::jsonb;
    v_reason text;
    v_rel text;
    v_target text;
    v_count integer;
    v_task_link record;
    v_track record;
    v_scene_reply jsonb;
    v_scene_track_id uuid;
    v_annotation_id uuid;
    v_deleted integer;
    v_annotation_ids uuid[];
    v_camera_member uuid;
    v_primary_exists boolean;
    v_member_exists boolean;
    v_interval jsonb;
    v_previous_end integer;
    v_start integer;
    v_end integer;
    v_has_member boolean;
    v_frame integer;
    v_now timestamptz;
    v_plan public.annotation_conversion_plans%ROWTYPE;
    v_mask_import public.mask_format_imports%ROWTYPE;
    v_import_status text;
    v_committed_count integer;
    v_conversion_plan jsonb;
    v_video_segments jsonb := '[]'::jsonb;
    v_existing_operation public.annotation_operations%ROWTYPE;
    v_source public.annotations%ROWTYPE;
    v_fence jsonb;
    v_action jsonb;
    v_expected_action jsonb;
    v_expected_sources jsonb;
    v_source_json jsonb;
    v_source_snapshot jsonb;
    v_source_ids uuid[];
    v_result_versions jsonb := '{}'::jsonb;
    v_updated jsonb := '[]'::jsonb;
    v_created jsonb := '[]'::jsonb;
    v_deleted_ids jsonb := '[]'::jsonb;
    v_created_id uuid;
    v_version integer;
    v_id uuid;
    v_item_index bigint;
    v_plan_index bigint;
    v_has_plan boolean;
    v_lock record;
    v_actor_id uuid;
    v_task_scene_id uuid;
    v_member_ids uuid[];
    v_track_ids uuid[];
    v_camera_members jsonb := '[]'::jsonb;
    v_camera_sources jsonb := '[]'::jsonb;
    v_camera_tracks jsonb := '[]'::jsonb;
    v_camera_links jsonb := '[]'::jsonb;
    v_member record;
    v_camera_item_id uuid;
    v_bbox jsonb;
    v_visible boolean;
    v_current_anno public.annotations%ROWTYPE;
    v_current_track public.scene_tracks%ROWTYPE;
    v_previous_exists boolean := false;
    v_track_revision integer;
    v_camera_action text;
    v_execution_id uuid;
    v_idempotency_key text;
    v_execution_digest text;
    v_source_versions jsonb := '{}'::jsonb;
    v_sensor_role text;
    v_annotation_type text;
    v_owner_sensor_role text;
BEGIN
    IF jsonb_typeof(p_request) IS DISTINCT FROM 'object'
       OR p_request ->> 'schema' IS DISTINCT FROM 'aap-labeling-annotation-transfer/v1'
       OR jsonb_typeof(p_request -> 'operation') IS DISTINCT FROM 'string' THEN
        RAISE EXCEPTION 'Invalid Annotation transfer request' USING ERRCODE='22023';
    END IF;
    v_operation := p_request ->> 'operation';
    v_expected := ARRAY['schema','operation'];
    CASE v_operation
        WHEN 'resolve_task' THEN v_expected := v_expected || ARRAY['project_id','display_id','file_path'];
        WHEN 'resolve_task_by_stem' THEN v_expected := v_expected || ARRAY['project_id','normalized_path'];
        WHEN 'resolve_video_sequence' THEN v_expected := v_expected || ARRAY['project_id','target'];
        WHEN 'read_import_camera_facts' THEN v_expected := v_expected || ARRAY['task_id','track_id','sensor_role','overwrite'];
        WHEN 'purge_imported_annotations' THEN v_expected := v_expected || ARRAY['task_id'];
        WHEN 'create_imported_annotation' THEN v_expected := v_expected || ARRAY[
            'annotation_id','task_id','project_id','actor_id','source','annotation_type','tool_unit_id',
            'class_name','geometry','track_id','confidence','attributes','temporal_role','created_at',
            'scene_track_id','sensor_dataset_item_id','sensor_role','sensor_visibility',
            'calibration_revision','calibration_digest','scene_id','frame_index'];
        WHEN 'replace_imported_scene_track' THEN v_expected := v_expected || ARRAY[
            'project_id','actor_id','track_id','scene_name','class_name','intervals',
            'attributes','attributes_meta','presence_mode'];
        WHEN 'create_conversion_plan' THEN v_expected := v_expected || ARRAY[
            'plan_id','token_hash','task_id','actor_id','request_digest','snapshot_digest',
            'request_json','plan_json','expires_at'];
        WHEN 'read_conversion_plan' THEN v_expected := v_expected || ARRAY['token_hash'];
        WHEN 'lock_conversion_plan' THEN v_expected := v_expected || ARRAY['token_hash','task_id','actor_id'];
        WHEN 'read_conversion_sources' THEN v_expected := v_expected || ARRAY['task_id','annotation_ids','lock'];
        WHEN 'read_conversion_video_segments' THEN v_expected := v_expected || ARRAY['dataset_item_id'];
        WHEN 'expire_conversion_plans' THEN v_expected := v_expected || ARRAY['now'];
        WHEN 'read_conversion_replay' THEN v_expected := v_expected || ARRAY['task_id','actor_id','idempotency_key'];
        WHEN 'apply_conversion' THEN v_expected := v_expected || ARRAY[
            'plan_token_hash','plan_id','task_id','project_id','actor_id','expected_batch_id',
            'expected_status','expected_review_round_id','execution_id','idempotency_key',
            'execution_digest','scope_fingerprint','source_fences','actions','report'];
        WHEN 'finalize_conversion' THEN v_expected := v_expected || ARRAY[
            'plan_token_hash','task_id','actor_id','idempotency_key','operation_id','response_json'];
        WHEN 'read_camera_links' THEN v_expected := v_expected || ARRAY['task_id','roles'];
        WHEN 'read_camera_graph' THEN v_expected := v_expected || ARRAY[
            'task_id','project_id','scene_track_id','include_inactive'];
        WHEN 'lock_camera_member_scope' THEN v_expected := v_expected || ARRAY[
            'action','task_id','project_id','actor_id','member_id','source_annotation_id',
            'expected_version','expected_track_revision'];
        WHEN 'mutate_camera_member' THEN v_expected := v_expected || ARRAY[
            'action','task_id','project_id','actor_id','member_id','source_annotation_id','camera_role',
            'camera_item_id','bbox','visibility','expected_version','expected_track_revision',
            'expected_calibration_revision','expected_calibration_digest'];
        WHEN 'create_mask_format_import' THEN v_expected := v_expected || ARRAY[
            'id','project_id','requested_by_id','format_id','adapter_version','manifest_version',
            'staged_object_key','staging_ref','staged_sha256','mapping_json','options_json','mapping_digest',
            'options_digest','plan_json','plan_digest','token_hash','receipt_expires_at','result_json'];
        WHEN 'read_mask_format_import' THEN v_expected := v_expected || ARRAY['id','project_id'];
        WHEN 'lock_mask_format_import_receipt' THEN v_expected := v_expected || ARRAY[
            'token_hash','project_id','requested_by_id'];
        WHEN 'lock_mask_format_import' THEN v_expected := v_expected || ARRAY[
            'id','project_id','async_job_id'];
        WHEN 'link_mask_format_import_job' THEN v_expected := v_expected || ARRAY[
            'id','project_id','requested_by_id','async_job_id','resume'];
        WHEN 'mark_mask_format_import_running' THEN v_expected := v_expected || ARRAY['id','async_job_id'];
        WHEN 'record_mask_format_import_item' THEN v_expected := v_expected || ARRAY[
            'id','async_job_id','item_key','item_result'];
        WHEN 'finish_mask_format_import' THEN v_expected := v_expected || ARRAY[
            'action','id','async_job_id','failed','completed','skipped'];
        WHEN 'cancel_pending_mask_format_import' THEN v_expected := v_expected || ARRAY['async_job_id'];
        ELSE RAISE EXCEPTION 'Invalid Annotation transfer operation' USING ERRCODE='22023';
    END CASE;
    IF v_operation = 'read_import_camera_facts'
       AND (p_request ? 'annotation_type' OR p_request ? 'owner_sensor_role') THEN
        v_expected := v_expected || ARRAY['annotation_type','owner_sensor_role'];
    ELSIF v_operation IN ('create_imported_annotation', 'replace_imported_scene_track')
       AND p_request ? 'owner_sensor_role' THEN
        v_expected := v_expected || ARRAY['owner_sensor_role'];
    END IF;
    IF NOT yoao_labeling_v1._annotation_transfer_exact_fields(p_request, v_expected) THEN
        RAISE EXCEPTION 'Invalid Annotation transfer fields' USING ERRCODE='22023';
    END IF;

    IF v_operation = 'resolve_task' THEN
        v_project_id := (p_request ->> 'project_id')::uuid;
        IF NULLIF(p_request ->> 'display_id','') IS NOT NULL THEN
            SELECT task.* INTO v_row FROM public.tasks AS task
            WHERE task.display_id = p_request ->> 'display_id';
            IF FOUND AND v_row.project_id = v_project_id THEN
                v_task := jsonb_build_object('id',v_row.id,'project_id',v_row.project_id,
                    'dataset_item_id',v_row.dataset_item_id,'display_id',v_row.display_id,
                    'file_name',v_row.file_name,'file_path',v_row.file_path,'file_type',v_row.file_type);
            END IF;
        END IF;
        IF v_task IS NULL AND NULLIF(p_request ->> 'file_path','') IS NOT NULL THEN
            v_rel := ltrim(replace(p_request ->> 'file_path', E'\\', '/'), '/');
            IF strpos(v_rel, '/') > 0 THEN
                SELECT task.* INTO v_row FROM public.tasks AS task
                WHERE task.project_id = v_project_id
                  AND (task.file_path = v_rel OR right(task.file_path, length('/' || v_rel)) = '/' || v_rel)
                ORDER BY task.file_path LIMIT 1;
                IF FOUND THEN
                    v_task := jsonb_build_object('id',v_row.id,'project_id',v_row.project_id,
                        'dataset_item_id',v_row.dataset_item_id,'display_id',v_row.display_id,
                        'file_name',v_row.file_name,'file_path',v_row.file_path,'file_type',v_row.file_type);
                END IF;
            END IF;
            IF v_task IS NULL THEN
                SELECT task.* INTO v_row FROM public.tasks AS task
                WHERE task.project_id = v_project_id AND task.file_path = p_request ->> 'file_path';
                IF FOUND THEN
                    v_task := jsonb_build_object('id',v_row.id,'project_id',v_row.project_id,
                        'dataset_item_id',v_row.dataset_item_id,'display_id',v_row.display_id,
                        'file_name',v_row.file_name,'file_path',v_row.file_path,'file_type',v_row.file_type);
                END IF;
            END IF;
        END IF;
        v_data := jsonb_build_object('task',v_task);
    ELSIF v_operation = 'resolve_task_by_stem' THEN
        v_project_id := (p_request ->> 'project_id')::uuid;
        v_rel := p_request ->> 'normalized_path';
        IF v_rel IS NULL OR v_rel = '' THEN
            v_reason := 'empty file stem';
        ELSE
            v_target := replace(replace(replace(v_rel, E'\\', E'\\\\'), '%', E'\\%'), '_', E'\\_');
            IF strpos(v_rel, '/') > 0 THEN
                FOR v_row IN SELECT task.* FROM public.tasks AS task
                    WHERE task.project_id = v_project_id
                      AND (task.file_path LIKE v_target || '.%' ESCAPE E'\\'
                           OR task.file_path LIKE '%/' || v_target || '.%' ESCAPE E'\\')
                    ORDER BY task.file_path LIMIT 2
                LOOP
                    v_tasks := v_tasks || jsonb_build_array(jsonb_build_object(
                        'id',v_row.id,'project_id',v_row.project_id,'dataset_item_id',v_row.dataset_item_id,
                        'display_id',v_row.display_id,'file_name',v_row.file_name,
                        'file_path',v_row.file_path,'file_type',v_row.file_type));
                END LOOP;
            ELSE
                v_target := replace(replace(replace(split_part(v_rel, '/', array_length(string_to_array(v_rel, '/'),1)), E'\\', E'\\\\'), '%', E'\\%'), '_', E'\\_');
                FOR v_row IN SELECT task.* FROM public.tasks AS task
                    WHERE task.project_id = v_project_id
                      AND (task.file_name LIKE v_target || '.%' ESCAPE E'\\'
                           OR task.file_path LIKE '%/' || v_target || '.%' ESCAPE E'\\')
                    ORDER BY task.file_path LIMIT 2
                LOOP
                    v_tasks := v_tasks || jsonb_build_array(jsonb_build_object(
                        'id',v_row.id,'project_id',v_row.project_id,'dataset_item_id',v_row.dataset_item_id,
                        'display_id',v_row.display_id,'file_name',v_row.file_name,
                        'file_path',v_row.file_path,'file_type',v_row.file_type));
                END LOOP;
            END IF;
            IF jsonb_array_length(v_tasks) = 0 THEN v_reason := 'task not found in project';
            ELSIF jsonb_array_length(v_tasks) > 1 THEN v_reason := 'ambiguous task file stem: ' || v_rel;
            END IF;
        END IF;
        v_data := jsonb_build_object('tasks',v_tasks,'reason',v_reason);
    ELSIF v_operation = 'resolve_video_sequence' THEN
        v_project_id := (p_request ->> 'project_id')::uuid;
        v_target := p_request ->> 'target';
        SELECT task.* INTO v_row FROM public.tasks AS task
        WHERE task.project_id = v_project_id
          AND v_target IN (
              yoao_labeling_v1._annotation_transfer_without_suffix(ltrim(task.file_path, '/')),
              yoao_labeling_v1._annotation_transfer_without_suffix(CASE WHEN strpos(ltrim(task.file_path, '/'), '/') > 0
                    THEN substring(ltrim(task.file_path, '/') FROM strpos(ltrim(task.file_path, '/'), '/') + 1)
                    ELSE ltrim(task.file_path, '/') END),
              yoao_labeling_v1._annotation_transfer_without_suffix(regexp_replace(ltrim(task.file_path, '/'), '^.*/', ''))
          )
        ORDER BY task.id LIMIT 1;
        IF FOUND THEN
            v_task := jsonb_build_object('id',v_row.id,'project_id',v_row.project_id,
                'dataset_item_id',v_row.dataset_item_id,'display_id',v_row.display_id,
                'file_name',v_row.file_name,'file_path',v_row.file_path,'file_type',v_row.file_type);
        END IF;
        v_data := jsonb_build_object('task',v_task);
    ELSIF v_operation = 'read_import_camera_facts' THEN
        v_task_id := (p_request ->> 'task_id')::uuid;
        v_track_id := p_request ->> 'track_id';
        v_sensor_role := p_request ->> 'sensor_role';
        v_annotation_type := CASE WHEN p_request ? 'annotation_type' THEN NULLIF(p_request ->> 'annotation_type','') ELSE NULL END;
        v_owner_sensor_role := CASE WHEN p_request ? 'owner_sensor_role' THEN NULLIF(p_request ->> 'owner_sensor_role','') ELSE NULL END;
        IF v_owner_sensor_role IS NOT NULL
           AND (v_owner_sensor_role NOT LIKE 'camera_%'
                OR char_length(v_owner_sensor_role) NOT BETWEEN 8 AND 50) THEN
            RAISE EXCEPTION 'Invalid import camera owner_sensor_role' USING ERRCODE='22023';
        END IF;
        SELECT link.dataset_item_id INTO v_camera_item_id
        FROM public.task_dataset_item_links AS link
        WHERE link.task_id = v_task_id AND link.role = v_sensor_role;
        v_scene_track_id := NULL;
        v_primary_exists := false;
        v_member_exists := false;
        IF v_track_id IS NOT NULL THEN
            IF v_owner_sensor_role IS NOT NULL THEN
                SELECT track.id INTO v_scene_track_id
                FROM public.tasks AS task
                LEFT JOIN yoao_assets_v1.spatial_item_references AS direct_item
                  ON direct_item.item_id = task.dataset_item_id
                LEFT JOIN LATERAL (
                    SELECT item.scene_id FROM public.task_dataset_item_links AS link
                    JOIN yoao_assets_v1.spatial_item_references AS item ON item.item_id = link.dataset_item_id
                    WHERE link.task_id = task.id AND link.role = 'primary_lidar' LIMIT 1
                ) AS linked_item ON true
                JOIN public.scene_tracks AS track
                  ON track.project_id = task.project_id
                 AND track.scene_id = COALESCE(direct_item.scene_id, linked_item.scene_id)
                 AND track.track_id = v_track_id
                 AND track.owner_sensor_role = v_owner_sensor_role
                 AND track.retired_at IS NULL
                WHERE task.id = v_task_id
                LIMIT 1;
            ELSE
                SELECT annotation.scene_track_id INTO v_scene_track_id
                FROM public.annotations AS annotation
                WHERE annotation.task_id = v_task_id AND annotation.track_id = v_track_id
                  AND annotation.sensor_role IS NULL AND annotation.scene_track_id IS NOT NULL
                  AND annotation.is_active IS TRUE
                  AND ((p_request ->> 'overwrite')::boolean IS FALSE
                       OR COALESCE(annotation.attributes ->> '_imported','false') <> 'true')
                LIMIT 1;
                v_primary_exists := v_scene_track_id IS NOT NULL;
            END IF;
            IF v_scene_track_id IS NOT NULL THEN
                SELECT EXISTS (
                    SELECT FROM public.annotations AS annotation
                    WHERE annotation.task_id = v_task_id
                      AND annotation.scene_track_id = v_scene_track_id
                      AND annotation.sensor_role = v_sensor_role
                      AND (v_annotation_type IS NULL OR annotation.annotation_type = v_annotation_type)
                      AND annotation.is_active IS TRUE AND annotation.was_cancelled IS FALSE
                      AND ((p_request ->> 'overwrite')::boolean IS FALSE
                           OR COALESCE(annotation.attributes ->> '_imported','false') <> 'true')
                ) INTO v_member_exists;
            END IF;
        END IF;
        v_data := jsonb_build_object('camera_facts',jsonb_build_object(
            'sensor_dataset_item_id',v_camera_item_id,'scene_track_id',v_scene_track_id,
            'primary_exists',v_primary_exists,'member_exists',v_member_exists));
    ELSIF v_operation = 'purge_imported_annotations' THEN
        v_task_id := (p_request ->> 'task_id')::uuid;
        SELECT COALESCE(array_agg(DISTINCT annotation.scene_track_id)
            FILTER (WHERE annotation.scene_track_id IS NOT NULL), ARRAY[]::uuid[])
        INTO v_track_ids FROM public.annotations AS annotation
        WHERE annotation.task_id = v_task_id AND annotation.attributes ->> '_imported' = 'true';
        DELETE FROM public.annotations AS annotation
        WHERE annotation.task_id = v_task_id AND annotation.attributes ->> '_imported' = 'true';
        GET DIAGNOSTICS v_deleted = ROW_COUNT;
        IF cardinality(v_track_ids) > 0 THEN
            UPDATE public.scene_tracks AS track
            SET revision = track.revision + 1, updated_at = transaction_timestamp()
            WHERE track.id = ANY(v_track_ids);
        END IF;
        v_data := jsonb_build_object('purged_count',v_deleted);
    ELSIF v_operation = 'create_imported_annotation' THEN
        v_task_id := (p_request ->> 'task_id')::uuid;
        v_project_id := (p_request ->> 'project_id')::uuid;
        v_actor_id := (p_request ->> 'actor_id')::uuid;
        v_annotation_id := (p_request ->> 'annotation_id')::uuid;
        v_sensor_role := p_request ->> 'sensor_role';
        v_owner_sensor_role := CASE WHEN p_request ? 'owner_sensor_role' THEN NULLIF(p_request ->> 'owner_sensor_role','') ELSE NULL END;
        PERFORM task.id FROM public.tasks AS task
        WHERE task.id = v_task_id AND task.project_id = v_project_id
        FOR UPDATE NOWAIT;
        IF NOT FOUND THEN
            RAISE EXCEPTION USING ERRCODE='P0001', MESSAGE='aap_annotation_transfer_error',
                DETAIL='{"status_code":409,"reason":"task_target_changed"}';
        END IF;
        IF jsonb_typeof(p_request -> 'geometry') IS DISTINCT FROM 'object'
           OR jsonb_typeof(p_request -> 'attributes') IS DISTINCT FROM 'object'
           OR p_request ->> 'source' NOT IN ('manual','prediction_based','interpolated')
           OR p_request ->> 'temporal_role' NOT IN ('keyframe','derived','sample')
           OR jsonb_typeof(p_request -> 'confidence') NOT IN ('number','null')
           OR jsonb_typeof(p_request -> 'created_at') NOT IN ('string','null')
           OR (v_owner_sensor_role IS NOT NULL
               AND (v_owner_sensor_role NOT LIKE 'camera_%'
                    OR char_length(v_owner_sensor_role) NOT BETWEEN 8 AND 50)) THEN
            RAISE EXCEPTION 'Invalid imported Annotation data' USING ERRCODE='22023';
        END IF;
        v_scene_track_id := NULLIF(p_request ->> 'scene_track_id','')::uuid;
        IF v_sensor_role IS NOT NULL THEN
            IF v_sensor_role NOT LIKE 'camera_%'
               OR char_length(v_sensor_role) NOT BETWEEN 8 AND 50
               OR NULLIF(p_request ->> 'sensor_dataset_item_id','') IS NULL
               OR p_request ->> 'sensor_visibility' NOT IN ('visible','occluded','truncated','unknown')
               OR ((NULLIF(p_request ->> 'calibration_revision','') IS NULL)
                   IS DISTINCT FROM (NULLIF(p_request ->> 'calibration_digest','') IS NULL))
               OR (NULLIF(p_request ->> 'calibration_revision','') IS NOT NULL
                   AND (p_request ->> 'calibration_revision') !~ '^[1-9][0-9]*$')
               OR (NULLIF(p_request ->> 'calibration_digest','') IS NOT NULL
                   AND char_length(p_request ->> 'calibration_digest') <> 64)
               OR p_request ->> 'annotation_type' NOT IN ('bbox','rotated_bbox','polygon','multi_polygon','polyline','keypoint')
               OR (p_request #>> '{geometry,type}') IS DISTINCT FROM (p_request ->> 'annotation_type') THEN
                RAISE EXCEPTION 'Invalid imported camera Annotation data' USING ERRCODE='22023';
            END IF;
            IF NOT EXISTS (
                SELECT FROM public.task_dataset_item_links AS link
                WHERE link.task_id = v_task_id AND link.role = v_sensor_role
                  AND link.dataset_item_id = (p_request ->> 'sensor_dataset_item_id')::uuid
            ) THEN
                RAISE EXCEPTION USING ERRCODE='P0001', MESSAGE='aap_annotation_transfer_error',
                    DETAIL='{"status_code":409,"reason":"camera_role_not_linked"}';
            END IF;
            IF v_scene_track_id IS NOT NULL THEN
                SELECT track.* INTO v_track FROM public.scene_tracks AS track
                WHERE track.id = v_scene_track_id AND track.project_id = v_project_id
                  AND track.retired_at IS NULL FOR UPDATE;
                IF NOT FOUND THEN
                    RAISE EXCEPTION USING ERRCODE='P0001', MESSAGE='aap_annotation_transfer_error',
                        DETAIL='{"status_code":409,"reason":"scene_track_missing"}';
                END IF;
                IF v_track.owner_sensor_role IS NOT NULL
                   AND v_track.owner_sensor_role IS DISTINCT FROM v_sensor_role THEN
                    RAISE EXCEPTION USING ERRCODE='P0001', MESSAGE='aap_annotation_transfer_error',
                        DETAIL='{"status_code":409,"reason":"track_sensor_scope_conflict"}';
                END IF;
                IF EXISTS (
                    SELECT FROM public.annotations AS existing
                    WHERE existing.task_id = v_task_id
                      AND existing.scene_track_id = v_scene_track_id
                      AND existing.sensor_role = v_sensor_role
                      AND existing.annotation_type = p_request ->> 'annotation_type'
                      AND existing.is_active IS TRUE AND existing.was_cancelled IS FALSE
                ) THEN
                    RAISE EXCEPTION USING ERRCODE='P0001', MESSAGE='aap_annotation_transfer_error',
                        DETAIL='{"status_code":409,"reason":"camera_member_duplicate"}';
                END IF;
                INSERT INTO public.annotations (
                    id,task_id,project_id,user_id,source,annotation_type,tool_unit_id,class_name,geometry,
                    track_id,confidence,was_cancelled,ground_truth,attributes,temporal_role,
                    scene_track_id,sensor_dataset_item_id,sensor_role,sensor_visibility,
                    calibration_revision,calibration_digest,created_at
                ) VALUES (
                    v_annotation_id,v_task_id,v_project_id,v_actor_id,p_request ->> 'source',
                    p_request ->> 'annotation_type',p_request ->> 'tool_unit_id',p_request ->> 'class_name',
                    p_request -> 'geometry',p_request ->> 'track_id',(p_request ->> 'confidence')::double precision,
                    false,false,p_request -> 'attributes',p_request ->> 'temporal_role',
                    v_scene_track_id,(p_request ->> 'sensor_dataset_item_id')::uuid,
                    v_sensor_role,p_request ->> 'sensor_visibility',
                    NULLIF(p_request ->> 'calibration_revision','')::integer,p_request ->> 'calibration_digest',
                    COALESCE((p_request ->> 'created_at')::timestamptz,transaction_timestamp())
                );
                UPDATE public.scene_tracks AS track
                SET revision = track.revision + 1, updated_at = transaction_timestamp()
                WHERE track.id = v_scene_track_id;
            ELSIF v_owner_sensor_role IS NOT NULL THEN
                IF v_owner_sensor_role IS DISTINCT FROM v_sensor_role
                   OR p_request ->> 'scene_id' IS NULL
                   OR p_request ->> 'frame_index' IS NULL
                   OR p_request ->> 'track_id' IS NULL
                   OR p_request #>> '{geometry,type}' NOT IN ('bbox','rotated_bbox','polygon','multi_polygon','keypoint') THEN
                    RAISE EXCEPTION 'Invalid camera-owned imported SceneTrack data' USING ERRCODE='22023';
                END IF;
                v_scene_reply := yoao_labeling_v1.scene_track_domain_command(jsonb_build_object(
                    'schema','aap-labeling-scene-track-domain/v1','action','ensure',
                    'project_id',v_project_id,'scene_id',(p_request ->> 'scene_id')::uuid,
                    'track_id',p_request ->> 'track_id','class_name',p_request ->> 'class_name',
                    'frames',jsonb_build_array((p_request ->> 'frame_index')::integer),
                    'actor_id',v_actor_id,'interval_source','imported','member_change',true,
                    'owner_sensor_role',v_owner_sensor_role));
                IF v_scene_reply ->> 'ok' IS DISTINCT FROM 'true' THEN
                    RAISE EXCEPTION USING ERRCODE='P0001', MESSAGE='aap_annotation_transfer_error',
                        DETAIL=jsonb_build_object('status_code',409,'reason',
                            COALESCE(v_scene_reply #>> '{error,code}','scene_track_unavailable'))::text;
                END IF;
                v_scene_track_id := (v_scene_reply #>> '{data,track,id}')::uuid;
                IF EXISTS (
                    SELECT FROM public.annotations AS existing
                    WHERE existing.task_id = v_task_id
                      AND existing.scene_track_id = v_scene_track_id
                      AND existing.sensor_role = v_sensor_role
                      AND existing.annotation_type = p_request ->> 'annotation_type'
                      AND existing.is_active IS TRUE AND existing.was_cancelled IS FALSE
                ) THEN
                    RAISE EXCEPTION USING ERRCODE='P0001', MESSAGE='aap_annotation_transfer_error',
                        DETAIL='{"status_code":409,"reason":"camera_member_duplicate"}';
                END IF;
                INSERT INTO public.annotations (
                    id,task_id,project_id,user_id,source,annotation_type,tool_unit_id,class_name,geometry,
                    track_id,confidence,was_cancelled,ground_truth,attributes,temporal_role,
                    scene_track_id,sensor_dataset_item_id,sensor_role,sensor_visibility,
                    calibration_revision,calibration_digest,created_at
                ) VALUES (
                    v_annotation_id,v_task_id,v_project_id,v_actor_id,p_request ->> 'source',
                    p_request ->> 'annotation_type',p_request ->> 'tool_unit_id',p_request ->> 'class_name',
                    p_request -> 'geometry',p_request ->> 'track_id',(p_request ->> 'confidence')::double precision,
                    false,false,p_request -> 'attributes',p_request ->> 'temporal_role',
                    v_scene_track_id,(p_request ->> 'sensor_dataset_item_id')::uuid,
                    v_sensor_role,p_request ->> 'sensor_visibility',
                    NULLIF(p_request ->> 'calibration_revision','')::integer,p_request ->> 'calibration_digest',
                    COALESCE((p_request ->> 'created_at')::timestamptz,transaction_timestamp())
                );
            ELSIF p_request ->> 'track_id' IS NULL THEN
                INSERT INTO public.annotations (
                    id,task_id,project_id,user_id,source,annotation_type,tool_unit_id,class_name,geometry,
                    track_id,confidence,was_cancelled,ground_truth,attributes,temporal_role,
                    scene_track_id,sensor_dataset_item_id,sensor_role,sensor_visibility,
                    calibration_revision,calibration_digest,created_at
                ) VALUES (
                    v_annotation_id,v_task_id,v_project_id,v_actor_id,p_request ->> 'source',
                    p_request ->> 'annotation_type',p_request ->> 'tool_unit_id',p_request ->> 'class_name',
                    p_request -> 'geometry',NULL,(p_request ->> 'confidence')::double precision,
                    false,false,p_request -> 'attributes',p_request ->> 'temporal_role',
                    NULL,(p_request ->> 'sensor_dataset_item_id')::uuid,
                    v_sensor_role,p_request ->> 'sensor_visibility',
                    NULLIF(p_request ->> 'calibration_revision','')::integer,p_request ->> 'calibration_digest',
                    COALESCE((p_request ->> 'created_at')::timestamptz,transaction_timestamp())
                );
            ELSE
                RAISE EXCEPTION USING ERRCODE='P0001', MESSAGE='aap_annotation_transfer_error',
                    DETAIL='{"status_code":409,"reason":"scene_track_missing"}';
            END IF;
        ELSE
            IF v_owner_sensor_role IS NOT NULL THEN
                RAISE EXCEPTION 'Primary imported Annotation cannot set owner_sensor_role' USING ERRCODE='22023';
            END IF;
            INSERT INTO public.annotations (
                id,task_id,project_id,user_id,source,annotation_type,tool_unit_id,class_name,geometry,
                track_id,confidence,was_cancelled,ground_truth,attributes,temporal_role,
                scene_track_id,sensor_dataset_item_id,sensor_role,sensor_visibility,
                calibration_revision,calibration_digest,created_at
            ) VALUES (
                v_annotation_id,v_task_id,v_project_id,v_actor_id,p_request ->> 'source',
                p_request ->> 'annotation_type',p_request ->> 'tool_unit_id',p_request ->> 'class_name',
                p_request -> 'geometry',p_request ->> 'track_id',(p_request ->> 'confidence')::double precision,
                false,false,p_request -> 'attributes',p_request ->> 'temporal_role',
                v_scene_track_id,NULL,NULL,NULL,NULL,NULL,
                COALESCE((p_request ->> 'created_at')::timestamptz,transaction_timestamp())
            );
            IF p_request ->> 'scene_id' IS NOT NULL
               AND p_request ->> 'frame_index' IS NOT NULL
               AND p_request #>> '{geometry,type}' IN ('box_3d','bbox','rotated_bbox','polygon','multi_polygon','keypoint')
               AND p_request ->> 'track_id' IS NOT NULL THEN
                v_scene_reply := yoao_labeling_v1.scene_track_domain_command(jsonb_build_object(
                    'schema','aap-labeling-scene-track-domain/v1','action','ensure',
                    'project_id',v_project_id,'scene_id',(p_request ->> 'scene_id')::uuid,
                    'track_id',p_request ->> 'track_id','class_name',p_request ->> 'class_name',
                    'frames',jsonb_build_array((p_request ->> 'frame_index')::integer),
                    'actor_id',v_actor_id,'interval_source','imported','member_change',true));
                IF v_scene_reply ->> 'ok' IS DISTINCT FROM 'true' THEN
                    RAISE EXCEPTION USING ERRCODE='P0001', MESSAGE='aap_annotation_transfer_error',
                        DETAIL=jsonb_build_object('status_code',409,'reason',
                            COALESCE(v_scene_reply #>> '{error,code}','scene_track_unavailable'))::text;
                END IF;
                v_scene_track_id := (v_scene_reply #>> '{data,track,id}')::uuid;
                UPDATE public.annotations AS annotation
                SET scene_track_id = v_scene_track_id, updated_at = transaction_timestamp()
                WHERE annotation.id = v_annotation_id;
            END IF;
        END IF;
        v_data := jsonb_build_object('imported_annotation',jsonb_build_object(
            'annotation_id',v_annotation_id,'scene_track_id',v_scene_track_id));
    ELSIF v_operation = 'replace_imported_scene_track' THEN
        v_project_id := (p_request ->> 'project_id')::uuid;
        v_track_id := p_request ->> 'track_id';
        v_owner_sensor_role := CASE WHEN p_request ? 'owner_sensor_role' THEN NULLIF(p_request ->> 'owner_sensor_role','') ELSE NULL END;
        IF jsonb_typeof(p_request -> 'intervals') IS DISTINCT FROM 'array'
           OR jsonb_typeof(p_request -> 'attributes') IS DISTINCT FROM 'object'
           OR jsonb_typeof(p_request -> 'attributes_meta') IS DISTINCT FROM 'object'
           OR p_request ->> 'presence_mode' NOT IN ('inferred','explicit')
           OR (v_owner_sensor_role IS NOT NULL
               AND (v_owner_sensor_role NOT LIKE 'camera_%'
                    OR char_length(v_owner_sensor_role) NOT BETWEEN 8 AND 50)) THEN
            RAISE EXCEPTION 'Invalid imported SceneTrack payload' USING ERRCODE='22023';
        END IF;
        FOR v_interval IN SELECT value FROM jsonb_array_elements(p_request -> 'intervals') AS rows(value)
        LOOP
            IF NOT yoao_labeling_v1._annotation_transfer_exact_fields(
                    v_interval,ARRAY['end_frame','interval_id','start_frame']::text[]
               )
               OR jsonb_typeof(v_interval -> 'interval_id') IS DISTINCT FROM 'string'
               OR jsonb_typeof(v_interval -> 'start_frame') IS DISTINCT FROM 'number'
               OR (v_interval ->> 'start_frame') !~ '^[0-9]+$'
               OR jsonb_typeof(v_interval -> 'end_frame') NOT IN ('number','null')
               OR ((v_interval ->> 'end_frame') IS NOT NULL
                   AND (v_interval ->> 'end_frame') !~ '^[0-9]+$')
               OR ((v_interval ->> 'end_frame') IS NOT NULL
                   AND (v_interval ->> 'end_frame')::integer < (v_interval ->> 'start_frame')::integer) THEN
                RAISE EXCEPTION 'Invalid imported SceneTrack interval' USING ERRCODE='22023';
            END IF;
        END LOOP;
        SELECT track.* INTO v_track FROM public.scene_tracks AS track
        JOIN yoao_assets_v1.spatial_scene_references AS scene ON scene.scene_id = track.scene_id
        WHERE track.project_id = v_project_id AND track.track_id = v_track_id
          AND (p_request ->> 'scene_name' IS NULL OR scene.scene_name = p_request ->> 'scene_name')
        ORDER BY track.id LIMIT 2 FOR UPDATE OF track;
        IF NOT FOUND THEN
            v_reason := 'scene track metadata could not be matched uniquely';
        ELSE
            SELECT count(*) INTO v_count FROM public.scene_tracks AS track
            JOIN yoao_assets_v1.spatial_scene_references AS scene ON scene.scene_id = track.scene_id
            WHERE track.project_id = v_project_id AND track.track_id = v_track_id
              AND (p_request ->> 'scene_name' IS NULL OR scene.scene_name = p_request ->> 'scene_name');
            IF v_count <> 1 THEN
                v_reason := 'scene track metadata could not be matched uniquely';
            ELSIF v_track.class_name IS DISTINCT FROM p_request ->> 'class_name' THEN
                v_reason := 'scene track class conflicts with imported members';
            ELSIF p_request ? 'owner_sensor_role'
               AND v_track.owner_sensor_role IS DISTINCT FROM v_owner_sensor_role THEN
                v_reason := 'scene track owner_sensor_role conflicts with imported members';
            ELSE
                v_previous_end := NULL;
                v_previous_exists := false;
                FOR v_interval IN SELECT value FROM jsonb_array_elements(p_request -> 'intervals') AS rows(value)
                    ORDER BY (value ->> 'start_frame')::integer,
                             COALESCE((value ->> 'end_frame')::integer,2147483647)
                LOOP
                    v_start := (v_interval ->> 'start_frame')::integer;
                    v_end := (v_interval ->> 'end_frame')::integer;
                    IF v_previous_exists AND (v_previous_end IS NULL OR v_previous_end + 1 >= v_start) THEN
                        v_reason := 'scene track intervals overlap or are adjacent';
                        EXIT;
                    END IF;
                    v_previous_end := v_end;
                    v_previous_exists := true;
                END LOOP;
                IF v_reason IS NULL THEN
                    FOR v_frame IN
                        WITH scene_items AS (
                            SELECT item.item_id,item.frame_index
                            FROM yoao_assets_v1.spatial_item_references AS item
                            WHERE item.scene_id=v_track.scene_id AND item.frame_index IS NOT NULL
                        ), item_tasks AS (
                            SELECT task.dataset_item_id AS item_id,task.id AS task_id,0 AS priority
                            FROM public.tasks AS task
                            JOIN scene_items AS item ON item.item_id=task.dataset_item_id
                            UNION ALL
                            SELECT link.dataset_item_id AS item_id,link.task_id,1 AS priority
                            FROM public.task_dataset_item_links AS link
                            JOIN scene_items AS item ON item.item_id=link.dataset_item_id
                            WHERE link.role='primary_lidar'
                        ), item_to_task AS (
                            SELECT DISTINCT ON (mapping.item_id) mapping.item_id,mapping.task_id
                            FROM item_tasks AS mapping
                            ORDER BY mapping.item_id,mapping.priority,mapping.task_id
                        ), frame_to_task AS (
                            SELECT DISTINCT ON (item.frame_index) item.frame_index,mapping.task_id
                            FROM scene_items AS item
                            JOIN item_to_task AS mapping ON mapping.item_id=item.item_id
                            ORDER BY item.frame_index,item.item_id
                        ), task_frames AS (
                            SELECT DISTINCT ON (mapping.task_id) mapping.task_id,mapping.frame_index
                            FROM frame_to_task AS mapping
                            ORDER BY mapping.task_id,mapping.frame_index DESC
                        )
                        SELECT DISTINCT mapping.frame_index
                        FROM public.annotations AS annotation
                        JOIN task_frames AS mapping ON mapping.task_id=annotation.task_id
                        WHERE annotation.scene_track_id=v_track.id
                          AND annotation.is_active IS TRUE AND annotation.was_cancelled IS FALSE
                    LOOP
                        IF NOT EXISTS (
                            SELECT FROM jsonb_array_elements(p_request -> 'intervals') AS rows(value)
                            WHERE (rows.value ->> 'start_frame')::integer <= v_frame
                              AND ((rows.value ->> 'end_frame') IS NULL
                                   OR (rows.value ->> 'end_frame')::integer >= v_frame)
                        ) THEN
                            v_reason := 'scene track intervals do not cover every imported member';
                            EXIT;
                        END IF;
                    END LOOP;
                END IF;
                IF v_reason IS NULL THEN
                    DELETE FROM public.scene_track_intervals AS interval
                    WHERE interval.scene_track_id = v_track.id;
                    INSERT INTO public.scene_track_intervals(
                        id,scene_track_id,start_frame,end_frame,source,version,created_by
                    )
                    SELECT (value ->> 'interval_id')::uuid,v_track.id,
                           (value ->> 'start_frame')::integer,(value ->> 'end_frame')::integer,
                           'imported',1,(p_request ->> 'actor_id')::uuid
                    FROM jsonb_array_elements(p_request -> 'intervals') AS rows(value);
                    UPDATE public.scene_tracks AS track
                    SET attributes=p_request -> 'attributes',
                        attributes_meta=p_request -> 'attributes_meta',
                        presence_mode=p_request ->> 'presence_mode',
                        revision=track.revision+1,updated_at=transaction_timestamp()
                    WHERE track.id=v_track.id;
                    v_scene_track_id := v_track.id;
                END IF;
            END IF;
        END IF;
        v_data := jsonb_build_object('scene_track',jsonb_build_object(
            'updated',v_reason IS NULL,'reason',v_reason,'scene_track_id',v_scene_track_id));
    ELSIF v_operation = 'create_conversion_plan' THEN
        INSERT INTO public.annotation_conversion_plans(
            id,token_hash,task_id,actor_id,request_digest,snapshot_digest,
            request_json,plan_json,expires_at
        ) VALUES (
            (p_request ->> 'plan_id')::uuid,p_request ->> 'token_hash',
            (p_request ->> 'task_id')::uuid,(p_request ->> 'actor_id')::uuid,
            p_request ->> 'request_digest',p_request ->> 'snapshot_digest',
            p_request -> 'request_json',p_request -> 'plan_json',
            (p_request ->> 'expires_at')::timestamptz
        ) RETURNING to_jsonb(annotation_conversion_plans.*) INTO v_conversion_plan;
        v_data := jsonb_build_object('plan',v_conversion_plan);
    ELSIF v_operation = 'read_conversion_plan' THEN
        SELECT to_jsonb(plan.*) INTO v_conversion_plan
        FROM public.annotation_conversion_plans AS plan
        WHERE plan.token_hash = p_request ->> 'token_hash';
        v_data := jsonb_build_object('plan',v_conversion_plan);
    ELSIF v_operation = 'lock_conversion_plan' THEN
        SELECT plan.* INTO v_plan
        FROM public.annotation_conversion_plans AS plan
        WHERE plan.token_hash = p_request ->> 'token_hash'
        FOR UPDATE;
        IF NOT FOUND THEN
            RAISE EXCEPTION USING ERRCODE='P0001', MESSAGE='aap_annotation_transfer_error',
                DETAIL='{"status_code":404,"reason":"plan_token_invalid"}';
        END IF;
        IF v_plan.task_id IS DISTINCT FROM (p_request ->> 'task_id')::uuid THEN
            RAISE EXCEPTION USING ERRCODE='P0001', MESSAGE='aap_annotation_transfer_error',
                DETAIL='{"status_code":404,"reason":"plan_token_invalid"}';
        END IF;
        IF v_plan.actor_id IS DISTINCT FROM (p_request ->> 'actor_id')::uuid THEN
            RAISE EXCEPTION USING ERRCODE='P0001', MESSAGE='aap_annotation_transfer_error',
                DETAIL='{"status_code":403,"reason":"plan_actor_mismatch"}';
        END IF;
        v_conversion_plan := to_jsonb(v_plan);
        v_data := jsonb_build_object('plan',v_conversion_plan);
    ELSIF v_operation = 'read_conversion_sources' THEN
        v_task_id := (p_request ->> 'task_id')::uuid;
        IF jsonb_typeof(p_request -> 'annotation_ids') IS DISTINCT FROM 'array'
           OR EXISTS (SELECT FROM jsonb_array_elements(p_request -> 'annotation_ids') AS ids(value)
                      WHERE jsonb_typeof(ids.value) IS DISTINCT FROM 'string') THEN
            RAISE EXCEPTION 'Invalid conversion source identities' USING ERRCODE='22023';
        END IF;
        SELECT COALESCE(array_agg(value::uuid ORDER BY value::uuid),ARRAY[]::uuid[])
        INTO v_annotation_ids
        FROM jsonb_array_elements_text(p_request -> 'annotation_ids') AS ids(value);
        IF cardinality(v_annotation_ids) <> cardinality(ARRAY(SELECT DISTINCT unnest(v_annotation_ids))) THEN
            RAISE EXCEPTION 'Duplicate conversion source identities' USING ERRCODE='22023';
        END IF;
        v_camera_sources := '[]'::jsonb;
        IF (p_request ->> 'lock')::boolean THEN
            FOR v_source IN SELECT annotation.* FROM public.annotations AS annotation
                WHERE annotation.task_id=v_task_id AND annotation.id=ANY(v_annotation_ids)
                  AND annotation.is_active IS TRUE AND annotation.was_cancelled IS FALSE
                ORDER BY annotation.id FOR UPDATE
            LOOP
                v_camera_sources := v_camera_sources || jsonb_build_array(to_jsonb(v_source));
            END LOOP;
        ELSE
            FOR v_source IN SELECT annotation.* FROM public.annotations AS annotation
                WHERE annotation.task_id=v_task_id AND annotation.id=ANY(v_annotation_ids)
                  AND annotation.is_active IS TRUE AND annotation.was_cancelled IS FALSE
                ORDER BY annotation.id
            LOOP
                v_camera_sources := v_camera_sources || jsonb_build_array(to_jsonb(v_source));
            END LOOP;
        END IF;
        v_data := jsonb_build_object('conversion_sources',v_camera_sources);
    ELSIF v_operation = 'read_conversion_video_segments' THEN
        FOR v_row IN SELECT segment.id,segment.dataset_item_id,segment.start_frame,
                segment.end_frame,segment.segment_index,segment.locked_by,segment.lock_expires_at
            FROM public.video_segments AS segment
            WHERE segment.dataset_item_id=(p_request ->> 'dataset_item_id')::uuid
            ORDER BY segment.segment_index
            FOR UPDATE
        LOOP
            v_video_segments := v_video_segments || jsonb_build_array(jsonb_build_object(
                'id',v_row.id,'dataset_item_id',v_row.dataset_item_id,
                'start_frame',v_row.start_frame,'end_frame',v_row.end_frame,
                'segment_index',v_row.segment_index,'locked_by',v_row.locked_by,
                'lock_expires_at',v_row.lock_expires_at));
        END LOOP;
        v_data := jsonb_build_object('video_segments',v_video_segments);
    ELSIF v_operation = 'expire_conversion_plans' THEN
        DELETE FROM public.annotation_conversion_plans AS plan
        WHERE plan.expires_at <= (p_request ->> 'now')::timestamptz;
        GET DIAGNOSTICS v_deleted = ROW_COUNT;
        v_data := jsonb_build_object('expired_count',v_deleted);
    ELSIF v_operation = 'read_conversion_replay' THEN
        SELECT operation.* INTO v_existing_operation
        FROM public.annotation_operations AS operation
        WHERE operation.task_id=(p_request ->> 'task_id')::uuid
          AND operation.actor_id=(p_request ->> 'actor_id')::uuid
          AND operation.idempotency_key=p_request ->> 'idempotency_key';
        IF FOUND THEN
            v_data := jsonb_build_object('replay',jsonb_build_object(
                'operation_id',v_existing_operation.id,
                'request_digest',v_existing_operation.request_digest,
                'response_json',v_existing_operation.response_json));
        ELSE
            v_data := jsonb_build_object('replay',NULL);
        END IF;
    ELSIF v_operation = 'apply_conversion' THEN
        v_task_id := (p_request ->> 'task_id')::uuid;
        v_project_id := (p_request ->> 'project_id')::uuid;
        v_actor_id := (p_request ->> 'actor_id')::uuid;
        v_execution_id := (p_request ->> 'execution_id')::uuid;
        v_idempotency_key := p_request ->> 'idempotency_key';
        v_execution_digest := p_request ->> 'execution_digest';
        SELECT task.* INTO v_row FROM public.tasks AS task
        WHERE task.id=v_task_id AND task.project_id=v_project_id
          AND task.batch_id IS NOT DISTINCT FROM (p_request ->> 'expected_batch_id')::uuid
          AND task.status IS NOT DISTINCT FROM p_request ->> 'expected_status'
          AND task.review_round_id IS NOT DISTINCT FROM (p_request ->> 'expected_review_round_id')::uuid
        FOR UPDATE;
        IF NOT FOUND THEN
            RAISE EXCEPTION USING ERRCODE='P0001',MESSAGE='aap_annotation_transfer_error',
                DETAIL='{"status_code":409,"reason":"task_target_changed"}';
        END IF;
        SELECT plan.* INTO v_plan FROM public.annotation_conversion_plans AS plan
        WHERE plan.id=(p_request ->> 'plan_id')::uuid
          AND plan.token_hash=p_request ->> 'plan_token_hash'
          AND plan.task_id=v_task_id AND plan.actor_id=v_actor_id
        FOR UPDATE;
        IF NOT FOUND THEN
            RAISE EXCEPTION USING ERRCODE='P0001', MESSAGE='aap_annotation_transfer_error',
                DETAIL='{"status_code":404,"reason":"plan_token_invalid"}';
        END IF;
        IF v_plan.executed_operation_id IS NOT NULL THEN
            RAISE EXCEPTION USING ERRCODE='P0001', MESSAGE='aap_annotation_transfer_error',
                DETAIL='{"status_code":409,"reason":"plan_consumed"}';
        END IF;
        IF v_plan.expires_at <= transaction_timestamp() THEN
            RAISE EXCEPTION USING ERRCODE='P0001', MESSAGE='aap_annotation_transfer_error',
                DETAIL='{"status_code":409,"reason":"plan_expired"}';
        END IF;
        IF EXISTS (
            SELECT FROM public.annotation_operations AS operation
            WHERE operation.task_id=v_task_id AND operation.actor_id=v_actor_id
              AND operation.idempotency_key=v_idempotency_key
        ) THEN
            RAISE EXCEPTION USING ERRCODE='P0001', MESSAGE='aap_annotation_transfer_error',
                DETAIL='{"status_code":409,"reason":"idempotency_conflict"}';
        END IF;
        IF jsonb_typeof(v_plan.plan_json -> 'sources') IS DISTINCT FROM 'array'
           OR jsonb_typeof(p_request -> 'source_fences') IS DISTINCT FROM 'array'
           OR jsonb_array_length(v_plan.plan_json -> 'sources') <> jsonb_array_length(p_request -> 'source_fences')
           OR jsonb_typeof(v_plan.plan_json -> 'source_snapshots') IS DISTINCT FROM 'array'
           OR jsonb_array_length(v_plan.plan_json -> 'source_snapshots') <> jsonb_array_length(p_request -> 'source_fences')
           OR jsonb_typeof(v_plan.plan_json -> 'actions') IS DISTINCT FROM 'array'
           OR jsonb_typeof(p_request -> 'actions') IS DISTINCT FROM 'array'
           OR jsonb_array_length(v_plan.plan_json -> 'actions') <> jsonb_array_length(p_request -> 'actions') THEN
            RAISE EXCEPTION 'Invalid conversion plan scope' USING ERRCODE='22023';
        END IF;
        SELECT array_agg((value ->> 'annotation_id')::uuid ORDER BY (value ->> 'annotation_id')::uuid)
        INTO v_source_ids FROM jsonb_array_elements(p_request -> 'source_fences') AS entries(value);
        IF cardinality(v_source_ids) <> cardinality(ARRAY(SELECT DISTINCT unnest(v_source_ids))) THEN
            RAISE EXCEPTION 'Duplicate conversion source fences' USING ERRCODE='22023';
        END IF;
        FOR v_fence IN SELECT value FROM jsonb_array_elements(p_request -> 'source_fences') AS entries(value)
            ORDER BY (value ->> 'annotation_id')::uuid
        LOOP
            IF jsonb_typeof(v_fence) IS DISTINCT FROM 'object'
               OR NOT yoao_labeling_v1._annotation_transfer_exact_fields(
                    v_fence,ARRAY['annotation_id','digest','version']::text[]
               )
               OR jsonb_typeof(v_fence -> 'annotation_id') IS DISTINCT FROM 'string'
               OR jsonb_typeof(v_fence -> 'digest') IS DISTINCT FROM 'string'
               OR jsonb_typeof(v_fence -> 'version') IS DISTINCT FROM 'number'
               OR (v_fence ->> 'version') !~ '^[1-9][0-9]*$' THEN
                RAISE EXCEPTION 'Invalid conversion source fence' USING ERRCODE='22023';
            END IF;
            SELECT annotation.* INTO v_source FROM public.annotations AS annotation
            WHERE annotation.id=(v_fence ->> 'annotation_id')::uuid
              AND annotation.task_id=v_task_id
            FOR UPDATE;
            IF NOT FOUND OR v_source.project_id IS DISTINCT FROM v_project_id
               OR v_source.is_active IS NOT TRUE OR v_source.was_cancelled IS TRUE THEN
                RAISE EXCEPTION USING ERRCODE='P0001', MESSAGE='aap_annotation_transfer_error',
                    DETAIL='{"status_code":404,"reason":"annotation_not_found"}';
            END IF;
            IF v_source.is_locked IS TRUE THEN
                RAISE EXCEPTION USING ERRCODE='P0001', MESSAGE='aap_annotation_transfer_error',
                    DETAIL='{"status_code":409,"reason":"annotation_locked"}';
            END IF;
            SELECT value INTO v_expected_sources
            FROM jsonb_array_elements(v_plan.plan_json -> 'sources') AS expected(value)
            WHERE value ->> 'id'=v_source.id::text;
            IF v_expected_sources IS NULL
               OR (v_expected_sources ->> 'version')::integer IS DISTINCT FROM (v_fence ->> 'version')::integer
               OR (v_expected_sources ->> 'digest') IS DISTINCT FROM v_fence ->> 'digest' THEN
                RAISE EXCEPTION USING ERRCODE='P0001', MESSAGE='aap_annotation_transfer_error',
                    DETAIL='{"status_code":409,"reason":"plan_report_mismatch"}';
            END IF;
            v_source_snapshot := jsonb_build_object(
                'id',v_source.id,'version',COALESCE(v_source.version,1),
                'annotation_type',v_source.annotation_type,'tool_unit_id',v_source.tool_unit_id,
                'class_name',v_source.class_name,'geometry',v_source.geometry,'source',v_source.source,
                'confidence',v_source.confidence,'attributes',COALESCE(v_source.attributes,'{}'::jsonb),
                'attributes_meta',COALESCE(v_source.attributes_meta,'{}'::jsonb),
                'z_order',v_source.z_order,'is_locked',v_source.is_locked,'is_active',v_source.is_active);
            SELECT value -> 'snapshot' INTO v_source_json
            FROM jsonb_array_elements(v_plan.plan_json -> 'source_snapshots') AS snapshots(value)
            WHERE value ->> 'id'=v_source.id::text;
            IF COALESCE(v_source.version,1) IS DISTINCT FROM (v_fence ->> 'version')::integer
               OR v_source_snapshot IS DISTINCT FROM v_source_json THEN
                RAISE EXCEPTION USING ERRCODE='P0001', MESSAGE='aap_annotation_transfer_error',
                    DETAIL='{"status_code":409,"reason":"snapshot_stale"}';
            END IF;
            v_source_versions := v_source_versions || jsonb_build_object(v_source.id::text,COALESCE(v_source.version,1));
        END LOOP;
        v_item_index := 0;
        FOR v_action IN SELECT value FROM jsonb_array_elements(p_request -> 'actions') WITH ORDINALITY AS entries(value, ordinal)
            ORDER BY ordinal
        LOOP
            SELECT value INTO v_expected_action
            FROM jsonb_array_elements(v_plan.plan_json -> 'actions') WITH ORDINALITY AS entries(value, ordinal)
            WHERE ordinal=v_item_index+1;
            IF jsonb_typeof(v_action) IS DISTINCT FROM 'object'
               OR NOT yoao_labeling_v1._annotation_transfer_exact_fields(
                    v_action,ARRAY['annotation_type','frame_index','geometry','kind',
                        'result_id','source_id','tool_unit_id','track_id']::text[]
               )
               OR jsonb_typeof(v_action -> 'kind') IS DISTINCT FROM 'string'
               OR jsonb_typeof(v_action -> 'source_id') IS DISTINCT FROM 'string'
               OR jsonb_typeof(v_action -> 'frame_index') NOT IN ('number','null')
               OR jsonb_typeof(v_action -> 'result_id') NOT IN ('string','null')
               OR jsonb_typeof(v_action -> 'geometry') NOT IN ('object','null')
               OR jsonb_typeof(v_action -> 'annotation_type') NOT IN ('string','null')
               OR jsonb_typeof(v_action -> 'tool_unit_id') NOT IN ('string','null')
               OR jsonb_typeof(v_action -> 'track_id') NOT IN ('string','null')
               OR v_expected_action IS NULL
               OR NOT ((v_action ->> 'source_id')::uuid=ANY(v_source_ids))
               OR v_action ->> 'kind' IS DISTINCT FROM v_expected_action ->> 'kind'
               OR v_action ->> 'source_id' IS DISTINCT FROM v_expected_action ->> 'source_id'
               OR v_action -> 'frame_index' IS DISTINCT FROM v_expected_action -> 'frame_index' THEN
                RAISE EXCEPTION 'Conversion action does not match its plan' USING ERRCODE='22023';
            END IF;
            IF v_action ->> 'kind' IN ('create','update') THEN
                IF jsonb_typeof(v_action -> 'geometry') IS DISTINCT FROM 'object'
                   OR jsonb_typeof(v_action -> 'track_id') NOT IN ('string','null')
                   OR (v_action ->> 'kind'='create'
                       AND jsonb_typeof(v_action -> 'result_id') IS DISTINCT FROM 'string')
                   OR (v_action ->> 'kind'='update' AND v_action -> 'result_id' IS DISTINCT FROM 'null'::jsonb) THEN
                    RAISE EXCEPTION 'Invalid conversion write action' USING ERRCODE='22023';
                END IF;
                IF v_action ->> 'annotation_type' IS DISTINCT FROM v_expected_action ->> 'annotation_type'
                   OR v_action ->> 'tool_unit_id' IS DISTINCT FROM v_expected_action ->> 'tool_unit_id'
                   OR yoao_labeling_v1._annotation_transfer_without_track_ids(v_action -> 'geometry')
                      IS DISTINCT FROM yoao_labeling_v1._annotation_transfer_without_track_ids(v_expected_action -> 'geometry') THEN
                    RAISE EXCEPTION 'Conversion action payload does not match its plan' USING ERRCODE='22023';
                END IF;
            ELSIF v_action ->> 'result_id' IS DISTINCT FROM 'null'::jsonb
               OR v_action -> 'geometry' IS DISTINCT FROM 'null'::jsonb
               OR v_action -> 'annotation_type' IS DISTINCT FROM 'null'::jsonb
               OR v_action -> 'tool_unit_id' IS DISTINCT FROM 'null'::jsonb
               OR v_action -> 'track_id' IS DISTINCT FROM 'null'::jsonb THEN
                RAISE EXCEPTION 'Invalid conversion deactivation action' USING ERRCODE='22023';
            END IF;
            v_item_index := v_item_index+1;
        END LOOP;
        v_item_index := 0;
        FOR v_action IN SELECT value FROM jsonb_array_elements(p_request -> 'actions') WITH ORDINALITY AS entries(value, ordinal)
            ORDER BY ordinal
        LOOP
            v_id := (v_action ->> 'source_id')::uuid;
            SELECT annotation.* INTO v_source FROM public.annotations AS annotation WHERE annotation.id=v_id;
            IF v_action ->> 'kind' = 'update' THEN
                UPDATE public.annotations AS annotation
                SET geometry=v_action -> 'geometry',
                    annotation_type=v_action ->> 'annotation_type',
                    tool_unit_id=v_action ->> 'tool_unit_id',
                    track_id=v_action ->> 'track_id',user_id=v_actor_id,
                    version=annotation.version+1,updated_at=transaction_timestamp()
                WHERE annotation.id=v_id
                RETURNING * INTO v_source;
                v_updated := v_updated || jsonb_build_array(to_jsonb(v_source));
                v_version := v_source.version;
                v_result_versions := v_result_versions || jsonb_build_object(v_source.id::text,v_version);
            ELSIF v_action ->> 'kind' = 'create' THEN
                v_created_id := (v_action ->> 'result_id')::uuid;
                INSERT INTO public.annotations(
                    id,task_id,project_id,video_segment_id,user_id,source,annotation_type,tool_unit_id,
                    class_name,geometry,track_id,confidence,parent_annotation_id,attributes,attributes_meta,z_order
                ) VALUES (
                    v_created_id,v_task_id,v_project_id,v_source.video_segment_id,v_actor_id,'manual',
                    v_action ->> 'annotation_type',v_action ->> 'tool_unit_id',v_source.class_name,
                    v_action -> 'geometry',v_action ->> 'track_id',NULL,v_source.id,
                    COALESCE(v_source.attributes,'{}'::jsonb),COALESCE(v_source.attributes_meta,'{}'::jsonb),v_source.z_order
                ) RETURNING * INTO v_source;
                v_created := v_created || jsonb_build_array(to_jsonb(v_source));
                v_version := v_source.version;
                v_result_versions := v_result_versions || jsonb_build_object(v_source.id::text,v_version);
            ELSE
                UPDATE public.annotations AS annotation
                SET is_active=false,user_id=v_actor_id,
                    version=annotation.version+1,updated_at=transaction_timestamp()
                WHERE annotation.id=v_id
                RETURNING version INTO v_version;
                v_deleted_ids := v_deleted_ids || jsonb_build_array(v_id);
                v_result_versions := v_result_versions || jsonb_build_object(v_id::text,v_version);
            END IF;
        END LOOP;
        INSERT INTO public.annotation_operations(
            id,task_id,actor_id,kind,idempotency_key,request_digest,scope_fingerprint,
            source_versions,result_versions,report,status,response_json
        ) VALUES (
            v_execution_id,v_task_id,v_actor_id,'convert_annotations',v_idempotency_key,
            v_execution_digest,p_request ->> 'scope_fingerprint',v_source_versions,
            v_result_versions,p_request -> 'report','committed','{}'::jsonb
        );
        FOR v_action IN SELECT value FROM jsonb_array_elements(p_request -> 'actions') WITH ORDINALITY AS entries(value, ordinal)
            ORDER BY ordinal
        LOOP
            IF v_action ->> 'kind' IN ('create','update') THEN
                v_id := (v_action ->> 'source_id')::uuid;
                v_created_id := CASE
                    WHEN v_action ->> 'kind'='create'
                        THEN (v_action ->> 'result_id')::uuid
                    ELSE v_id
                END;
                INSERT INTO public.annotation_lineage_edges(
                    id,operation_id,source_annotation_id,result_annotation_id,relation,
                    source_version,result_version,frame_index
                ) VALUES (
                    pg_catalog.gen_random_uuid(),v_execution_id,v_id,v_created_id,'converted',
                    (v_source_versions ->> v_id::text)::integer,
                    (v_result_versions ->> v_created_id::text)::integer,
                    (v_action ->> 'frame_index')::integer
                );
            END IF;
        END LOOP;
        UPDATE public.annotation_conversion_plans AS plan
        SET executed_operation_id=v_execution_id,executed_idempotency_key=v_idempotency_key
        WHERE plan.id=v_plan.id;
        v_data := jsonb_build_object('conversion',jsonb_build_object(
            'operation_id',v_execution_id,'updated_annotations',v_updated,
            'created_annotations',v_created,'deleted_annotation_ids',v_deleted_ids,
            'result_versions',v_result_versions));
    ELSIF v_operation = 'finalize_conversion' THEN
        v_task_id := (p_request ->> 'task_id')::uuid;
        v_actor_id := (p_request ->> 'actor_id')::uuid;
        v_idempotency_key := p_request ->> 'idempotency_key';
        v_execution_id := (p_request ->> 'operation_id')::uuid;
        UPDATE public.annotation_operations AS operation
        SET response_json=p_request -> 'response_json'
        WHERE operation.id=v_execution_id AND operation.task_id=v_task_id
          AND operation.actor_id=v_actor_id;
        IF NOT FOUND THEN
            RAISE EXCEPTION USING ERRCODE='P0001', MESSAGE='aap_annotation_transfer_error',
                DETAIL='{"status_code":404,"reason":"conversion_operation_missing"}';
        END IF;
        UPDATE public.annotation_conversion_plans AS plan
        SET executed_idempotency_key=v_idempotency_key
        WHERE plan.token_hash=p_request ->> 'plan_token_hash'
          AND plan.task_id=v_task_id AND plan.actor_id=v_actor_id
          AND plan.executed_operation_id=v_execution_id
        RETURNING to_jsonb(plan.*) INTO v_conversion_plan;
        IF NOT FOUND THEN
            RAISE EXCEPTION USING ERRCODE='P0001', MESSAGE='aap_annotation_transfer_error',
                DETAIL='{"status_code":409,"reason":"plan_target_changed"}';
        END IF;
        v_data := jsonb_build_object('plan',v_conversion_plan);
    ELSIF v_operation = 'read_camera_links' THEN
        v_task_id := (p_request ->> 'task_id')::uuid;
        IF jsonb_typeof(p_request -> 'roles') IS DISTINCT FROM 'array'
           OR EXISTS (SELECT FROM jsonb_array_elements(p_request -> 'roles') AS roles(value)
                      WHERE jsonb_typeof(roles.value) IS DISTINCT FROM 'string') THEN
            RAISE EXCEPTION 'Invalid camera role list' USING ERRCODE='22023';
        END IF;
        FOR v_row IN SELECT link.role,link.dataset_item_id
            FROM public.task_dataset_item_links AS link
            WHERE link.task_id=v_task_id
              AND link.role IN (SELECT value #>> '{}' FROM jsonb_array_elements(p_request -> 'roles') AS roles(value))
            ORDER BY link.role
        LOOP
            v_camera_links := v_camera_links || jsonb_build_array(jsonb_build_object(
                'role',v_row.role,'dataset_item_id',v_row.dataset_item_id));
        END LOOP;
        v_data := jsonb_build_object('camera_links',v_camera_links);
    ELSIF v_operation = 'read_camera_graph' THEN
        v_task_id := (p_request ->> 'task_id')::uuid;
        v_project_id := (p_request ->> 'project_id')::uuid;
        SELECT COALESCE(direct_item.scene_id,linked_item.scene_id) INTO v_task_scene_id
        FROM public.tasks AS task
        LEFT JOIN yoao_assets_v1.spatial_item_references AS direct_item
          ON direct_item.item_id=task.dataset_item_id
        LEFT JOIN LATERAL (
            SELECT item.scene_id FROM public.task_dataset_item_links AS link
            JOIN yoao_assets_v1.spatial_item_references AS item ON item.item_id=link.dataset_item_id
            WHERE link.task_id=task.id AND link.role='primary_lidar' LIMIT 1
        ) AS linked_item ON true
        WHERE task.id=v_task_id AND task.project_id=v_project_id;
        IF NOT FOUND THEN
            RAISE EXCEPTION USING ERRCODE='P0001', MESSAGE='aap_annotation_transfer_error',
                DETAIL='{"status_code":404,"reason":"task_not_found"}';
        END IF;
        SELECT COALESCE(array_agg(DISTINCT annotation.scene_track_id)
            FILTER (WHERE annotation.scene_track_id IS NOT NULL),ARRAY[]::uuid[])
        INTO v_track_ids FROM public.annotations AS annotation
        WHERE annotation.task_id=v_task_id AND annotation.sensor_role IS NOT NULL
          AND annotation.was_cancelled IS FALSE
          AND ((p_request ->> 'include_inactive')::boolean OR annotation.is_active IS TRUE)
          AND ((p_request ->> 'scene_track_id') IS NULL
               OR annotation.scene_track_id=(p_request ->> 'scene_track_id')::uuid);
        IF p_request ->> 'scene_track_id' IS NOT NULL THEN
            v_track_ids := array_append(v_track_ids,(p_request ->> 'scene_track_id')::uuid);
        END IF;
        FOR v_source IN SELECT annotation.* FROM public.annotations AS annotation
            WHERE annotation.task_id=v_task_id AND annotation.sensor_role IS NOT NULL
              AND annotation.was_cancelled IS FALSE
              AND ((p_request ->> 'include_inactive')::boolean OR annotation.is_active IS TRUE)
              AND ((p_request ->> 'scene_track_id') IS NULL
                   OR annotation.scene_track_id=(p_request ->> 'scene_track_id')::uuid)
            ORDER BY annotation.sensor_role,annotation.created_at,annotation.id
        LOOP
            v_camera_members := v_camera_members || jsonb_build_array(to_jsonb(v_source));
        END LOOP;
        FOR v_source IN SELECT annotation.* FROM public.annotations AS annotation
            WHERE annotation.task_id=v_task_id AND annotation.scene_track_id=ANY(v_track_ids)
              AND annotation.sensor_role IS NULL AND annotation.annotation_type='box_3d'
              AND annotation.is_active IS TRUE AND annotation.was_cancelled IS FALSE
            ORDER BY annotation.created_at,annotation.id
        LOOP
            v_camera_sources := v_camera_sources || jsonb_build_array(to_jsonb(v_source));
        END LOOP;
        FOR v_track IN SELECT track.* FROM public.scene_tracks AS track
            WHERE track.id=ANY(v_track_ids)
            ORDER BY track.id
        LOOP
            v_camera_tracks := v_camera_tracks || jsonb_build_array(jsonb_build_object(
                'id',v_track.id,'project_id',v_track.project_id,'scene_id',v_track.scene_id,
                'track_id',v_track.track_id,'class_name',v_track.class_name,
                'revision',v_track.revision,'retired_at',v_track.retired_at));
        END LOOP;
        v_data := jsonb_build_object('camera_graph',jsonb_build_object(
            'task_scene_id',v_task_scene_id,'members',v_camera_members,
            'sources',v_camera_sources,'tracks',v_camera_tracks));
    ELSIF v_operation = 'lock_camera_member_scope' THEN
        v_camera_action := p_request ->> 'action';
        v_task_id := (p_request ->> 'task_id')::uuid;
        v_project_id := (p_request ->> 'project_id')::uuid;
        IF v_camera_action NOT IN ('create','update','restore')
           OR (v_camera_action='create' AND (p_request ->> 'source_annotation_id' IS NULL
               OR p_request ->> 'member_id' IS NOT NULL OR p_request ->> 'expected_version' IS NOT NULL))
           OR (v_camera_action IN ('update','restore') AND (p_request ->> 'member_id' IS NULL
               OR p_request ->> 'source_annotation_id' IS NOT NULL
               OR (p_request ->> 'expected_version') !~ '^[1-9][0-9]*$'))
           OR (p_request ->> 'expected_track_revision') !~ '^[1-9][0-9]*$' THEN
            RAISE EXCEPTION 'Invalid camera member lock scope' USING ERRCODE='22023';
        END IF;
        PERFORM task.id FROM public.tasks AS task
        WHERE task.id=v_task_id AND task.project_id=v_project_id FOR UPDATE NOWAIT;
        IF NOT FOUND THEN
            RAISE EXCEPTION USING ERRCODE='P0001',MESSAGE='aap_annotation_transfer_error',
                DETAIL='{"status_code":409,"reason":"task_target_changed"}';
        END IF;
        IF v_camera_action='create' THEN
            SELECT annotation.* INTO v_current_anno FROM public.annotations AS annotation
            WHERE annotation.id=(p_request ->> 'source_annotation_id')::uuid
            FOR UPDATE;
            IF NOT FOUND OR v_current_anno.task_id IS DISTINCT FROM v_task_id
               OR v_current_anno.is_active IS NOT TRUE OR v_current_anno.was_cancelled IS TRUE
               OR v_current_anno.geometry ->> 'type' IS DISTINCT FROM 'box_3d'
               OR v_current_anno.scene_track_id IS NULL OR v_current_anno.track_id IS NULL THEN
                RAISE EXCEPTION USING ERRCODE='P0001',MESSAGE='aap_annotation_transfer_error',
                    DETAIL='{"status_code":422,"reason":"source_box_invalid"}';
            END IF;
            SELECT track.* INTO v_current_track FROM public.scene_tracks AS track
            WHERE track.id=v_current_anno.scene_track_id AND track.retired_at IS NULL
            FOR UPDATE;
            IF NOT FOUND THEN
                RAISE EXCEPTION USING ERRCODE='P0001',MESSAGE='aap_annotation_transfer_error',
                    DETAIL='{"status_code":404,"reason":"scene_track_missing"}';
            END IF;
            IF v_current_track.revision IS DISTINCT FROM (p_request ->> 'expected_track_revision')::integer THEN
                RAISE EXCEPTION USING ERRCODE='P0001',MESSAGE='aap_annotation_transfer_error',
                    DETAIL='{"status_code":409,"reason":"track_revision_conflict"}';
            END IF;
            v_data := jsonb_build_object('camera_lock_scope',jsonb_build_object(
                'source',to_jsonb(v_current_anno),'member',NULL,
                'track',jsonb_build_object('id',v_current_track.id,'project_id',v_current_track.project_id,
                    'scene_id',v_current_track.scene_id,'track_id',v_current_track.track_id,
                    'class_name',v_current_track.class_name,'revision',v_current_track.revision,
                    'retired_at',v_current_track.retired_at)));
        ELSE
            SELECT annotation.* INTO v_current_anno FROM public.annotations AS annotation
            WHERE annotation.id=(p_request ->> 'member_id')::uuid
            FOR UPDATE;
            IF NOT FOUND OR v_current_anno.task_id IS DISTINCT FROM v_task_id
               OR v_current_anno.sensor_role IS NULL OR v_current_anno.scene_track_id IS NULL
               OR v_current_anno.was_cancelled IS TRUE
               OR (v_camera_action='update' AND v_current_anno.is_active IS NOT TRUE)
               OR (v_camera_action='restore' AND v_current_anno.is_active IS NOT FALSE) THEN
                RAISE EXCEPTION USING ERRCODE='P0001',MESSAGE='aap_annotation_transfer_error',
                    DETAIL='{"status_code":404,"reason":"camera_member_missing"}';
            END IF;
            IF v_current_anno.version IS DISTINCT FROM (p_request ->> 'expected_version')::integer THEN
                RAISE EXCEPTION USING ERRCODE='P0001',MESSAGE='aap_annotation_transfer_error',
                    DETAIL='{"status_code":409,"reason":"annotation_version_conflict"}';
            END IF;
            SELECT track.* INTO v_current_track FROM public.scene_tracks AS track
            WHERE track.id=v_current_anno.scene_track_id AND track.retired_at IS NULL
            FOR UPDATE;
            IF NOT FOUND THEN
                RAISE EXCEPTION USING ERRCODE='P0001',MESSAGE='aap_annotation_transfer_error',
                    DETAIL='{"status_code":404,"reason":"scene_track_missing"}';
            END IF;
            IF v_current_track.revision IS DISTINCT FROM (p_request ->> 'expected_track_revision')::integer THEN
                RAISE EXCEPTION USING ERRCODE='P0001',MESSAGE='aap_annotation_transfer_error',
                    DETAIL='{"status_code":409,"reason":"track_revision_conflict"}';
            END IF;
            v_data := jsonb_build_object('camera_lock_scope',jsonb_build_object(
                'source',NULL,'member',to_jsonb(v_current_anno),
                'track',jsonb_build_object('id',v_current_track.id,'project_id',v_current_track.project_id,
                    'scene_id',v_current_track.scene_id,'track_id',v_current_track.track_id,
                    'class_name',v_current_track.class_name,'revision',v_current_track.revision,
                    'retired_at',v_current_track.retired_at)));
        END IF;
    ELSIF v_operation = 'mutate_camera_member' THEN
        v_camera_action := p_request ->> 'action';
        v_task_id := (p_request ->> 'task_id')::uuid;
        v_project_id := (p_request ->> 'project_id')::uuid;
        v_actor_id := (p_request ->> 'actor_id')::uuid;
        v_annotation_id := (p_request ->> 'member_id')::uuid;
        IF v_camera_action NOT IN ('create','update','delete','restore')
           OR (p_request ->> 'expected_track_revision') !~ '^[1-9][0-9]*$' THEN
            RAISE EXCEPTION 'Invalid camera member mutation fence' USING ERRCODE='22023';
        END IF;
        PERFORM task.id FROM public.tasks AS task
        WHERE task.id=v_task_id AND task.project_id=v_project_id FOR UPDATE NOWAIT;
        IF NOT FOUND THEN
            RAISE EXCEPTION USING ERRCODE='P0001', MESSAGE='aap_annotation_transfer_error',
                DETAIL='{"status_code":409,"reason":"task_target_changed"}';
        END IF;
        IF v_camera_action = 'create' THEN
            IF p_request ->> 'source_annotation_id' IS NULL
               OR p_request ->> 'camera_role' IS NULL
               OR left(p_request ->> 'camera_role',7) IS DISTINCT FROM 'camera_'
               OR p_request ->> 'camera_item_id' IS NULL
               OR NOT yoao_labeling_v1._annotation_transfer_camera_bbox_valid(p_request -> 'bbox')
               OR p_request ->> 'visibility' NOT IN ('visible','occluded','truncated','unknown')
               OR p_request ->> 'expected_calibration_revision' IS NULL
               OR (p_request ->> 'expected_calibration_revision') !~ '^[1-9][0-9]*$'
               OR p_request ->> 'expected_calibration_digest' IS NULL
               OR length(p_request ->> 'expected_calibration_digest') <> 64 THEN
                RAISE EXCEPTION 'Invalid camera member create payload' USING ERRCODE='22023';
            END IF;
            SELECT annotation.* INTO v_current_anno FROM public.annotations AS annotation
            WHERE annotation.id=(p_request ->> 'source_annotation_id')::uuid
            FOR UPDATE;
            IF NOT FOUND OR v_current_anno.task_id IS DISTINCT FROM v_task_id
               OR v_current_anno.is_active IS NOT TRUE OR v_current_anno.was_cancelled IS TRUE
               OR v_current_anno.geometry ->> 'type' IS DISTINCT FROM 'box_3d'
               OR v_current_anno.scene_track_id IS NULL OR v_current_anno.track_id IS NULL THEN
                RAISE EXCEPTION USING ERRCODE='P0001', MESSAGE='aap_annotation_transfer_error',
                    DETAIL='{"status_code":422,"reason":"source_box_invalid"}';
            END IF;
            SELECT track.* INTO v_current_track FROM public.scene_tracks AS track
            WHERE track.id=v_current_anno.scene_track_id AND track.retired_at IS NULL
            FOR UPDATE;
            IF NOT FOUND THEN
                RAISE EXCEPTION USING ERRCODE='P0001', MESSAGE='aap_annotation_transfer_error',
                    DETAIL='{"status_code":404,"reason":"scene_track_missing"}';
            END IF;
            IF v_current_track.revision IS DISTINCT FROM (p_request ->> 'expected_track_revision')::integer THEN
                RAISE EXCEPTION USING ERRCODE='P0001', MESSAGE='aap_annotation_transfer_error',
                    DETAIL='{"status_code":409,"reason":"track_revision_conflict"}';
            END IF;
            IF NOT EXISTS (SELECT FROM public.task_dataset_item_links AS link
                WHERE link.task_id=v_task_id AND link.role=p_request ->> 'camera_role'
                  AND link.dataset_item_id=(p_request ->> 'camera_item_id')::uuid) THEN
                RAISE EXCEPTION USING ERRCODE='P0001', MESSAGE='aap_annotation_transfer_error',
                    DETAIL='{"status_code":422,"reason":"camera_role_not_linked"}';
            END IF;
            IF EXISTS (SELECT FROM public.annotations AS member
                WHERE member.task_id=v_task_id AND member.scene_track_id=v_current_track.id
                  AND member.sensor_role=p_request ->> 'camera_role'
                  AND member.annotation_type='bbox'
                  AND member.is_active IS TRUE AND member.was_cancelled IS FALSE) THEN
                RAISE EXCEPTION USING ERRCODE='P0001', MESSAGE='aap_annotation_transfer_error',
                    DETAIL='{"status_code":409,"reason":"camera_member_exists"}';
            END IF;
            INSERT INTO public.annotations(
                id,task_id,project_id,user_id,source,annotation_type,tool_unit_id,class_name,
                geometry,track_id,scene_track_id,temporal_role,sensor_dataset_item_id,sensor_role,
                sensor_visibility,calibration_revision,calibration_digest
            ) VALUES (
                v_annotation_id,v_task_id,v_project_id,v_actor_id,'manual','bbox',
                v_current_anno.tool_unit_id,v_current_anno.class_name,
                jsonb_build_object('type','bbox') || (p_request -> 'bbox'),
                v_current_anno.track_id,v_current_track.id,'sample',(p_request ->> 'camera_item_id')::uuid,
                p_request ->> 'camera_role',p_request ->> 'visibility',
                (p_request ->> 'expected_calibration_revision')::integer,
                p_request ->> 'expected_calibration_digest'
            ) RETURNING * INTO v_current_anno;
            UPDATE public.scene_tracks AS track
            SET revision=track.revision+1,updated_at=transaction_timestamp()
            WHERE track.id=v_current_track.id RETURNING revision INTO v_track_revision;
        ELSE
            SELECT annotation.* INTO v_current_anno FROM public.annotations AS annotation
            WHERE annotation.id=v_annotation_id
            FOR UPDATE;
            IF NOT FOUND OR v_current_anno.task_id IS DISTINCT FROM v_task_id
               OR v_current_anno.sensor_role IS NULL OR v_current_anno.scene_track_id IS NULL
               OR (v_camera_action IN ('update','restore') AND v_current_anno.was_cancelled IS TRUE)
               OR (v_camera_action IN ('update','delete') AND v_current_anno.is_active IS NOT TRUE)
               OR (v_camera_action='restore' AND v_current_anno.is_active IS NOT FALSE) THEN
                RAISE EXCEPTION USING ERRCODE='P0001', MESSAGE='aap_annotation_transfer_error',
                    DETAIL='{"status_code":404,"reason":"camera_member_missing"}';
            END IF;
            IF v_current_anno.version IS DISTINCT FROM (p_request ->> 'expected_version')::integer THEN
                RAISE EXCEPTION USING ERRCODE='P0001', MESSAGE='aap_annotation_transfer_error',
                    DETAIL='{"status_code":409,"reason":"annotation_version_conflict"}';
            END IF;
            SELECT track.* INTO v_current_track FROM public.scene_tracks AS track
            WHERE track.id=v_current_anno.scene_track_id AND track.retired_at IS NULL
            FOR UPDATE;
            IF NOT FOUND THEN
                RAISE EXCEPTION USING ERRCODE='P0001', MESSAGE='aap_annotation_transfer_error',
                    DETAIL='{"status_code":404,"reason":"scene_track_missing"}';
            END IF;
            IF v_current_track.revision IS DISTINCT FROM (p_request ->> 'expected_track_revision')::integer THEN
                RAISE EXCEPTION USING ERRCODE='P0001', MESSAGE='aap_annotation_transfer_error',
                    DETAIL='{"status_code":409,"reason":"track_revision_conflict"}';
            END IF;
            IF v_camera_action IN ('update','restore') THEN
                IF NOT EXISTS (SELECT FROM public.task_dataset_item_links AS link
                    WHERE link.task_id=v_task_id AND link.role=v_current_anno.sensor_role
                      AND link.dataset_item_id=v_current_anno.sensor_dataset_item_id)
                   OR p_request ->> 'camera_item_id' IS DISTINCT FROM v_current_anno.sensor_dataset_item_id::text
                   OR p_request ->> 'camera_role' IS DISTINCT FROM v_current_anno.sensor_role
                   OR p_request ->> 'expected_calibration_revision' IS NULL
                   OR (p_request ->> 'expected_calibration_revision') !~ '^[1-9][0-9]*$'
                   OR p_request ->> 'expected_calibration_digest' IS NULL
                   OR length(p_request ->> 'expected_calibration_digest') <> 64 THEN
                    RAISE EXCEPTION USING ERRCODE='P0001', MESSAGE='aap_annotation_transfer_error',
                        DETAIL='{"status_code":409,"reason":"calibration_revision_conflict"}';
                END IF;
                IF v_camera_action='update'
                   AND jsonb_typeof(p_request -> 'bbox') NOT IN ('object','null') THEN
                    RAISE EXCEPTION 'Invalid camera bbox update' USING ERRCODE='22023';
                END IF;
                IF v_camera_action='update'
                   AND jsonb_typeof(p_request -> 'bbox')='object'
                   AND NOT yoao_labeling_v1._annotation_transfer_camera_bbox_valid(p_request -> 'bbox') THEN
                    RAISE EXCEPTION 'Invalid camera bbox update' USING ERRCODE='22023';
                END IF;
                IF p_request ->> 'visibility' IS NOT NULL
                   AND p_request ->> 'visibility' NOT IN ('visible','occluded','truncated','unknown') THEN
                    RAISE EXCEPTION 'Invalid camera visibility update' USING ERRCODE='22023';
                END IF;
                IF v_camera_action='restore' AND EXISTS (
                    SELECT FROM public.annotations AS member
                    WHERE member.task_id=v_task_id AND member.scene_track_id=v_current_anno.scene_track_id
                      AND member.sensor_role=v_current_anno.sensor_role
                      AND member.annotation_type=v_current_anno.annotation_type
                      AND member.is_active IS TRUE AND member.was_cancelled IS FALSE
                ) THEN
                    RAISE EXCEPTION USING ERRCODE='P0001', MESSAGE='aap_annotation_transfer_error',
                        DETAIL='{"status_code":409,"reason":"camera_member_exists"}';
                END IF;
            END IF;
            IF v_camera_action='update'
               AND jsonb_typeof(p_request -> 'bbox') IS NULL
               AND p_request ->> 'visibility' IS NULL THEN
                RAISE EXCEPTION 'Camera member update has no changes' USING ERRCODE='22023';
            END IF;
            UPDATE public.annotations AS annotation
            SET geometry=CASE WHEN v_camera_action='update'
                                   AND jsonb_typeof(p_request -> 'bbox')='object'
                              THEN jsonb_build_object('type','bbox') || (p_request -> 'bbox')
                              ELSE annotation.geometry END,
                sensor_visibility=CASE WHEN v_camera_action='update' AND p_request ->> 'visibility' IS NOT NULL
                                       THEN p_request ->> 'visibility'
                                       ELSE annotation.sensor_visibility END,
                calibration_revision=CASE WHEN v_camera_action IN ('update','restore')
                                          THEN (p_request ->> 'expected_calibration_revision')::integer
                                          ELSE annotation.calibration_revision END,
                calibration_digest=CASE WHEN v_camera_action IN ('update','restore')
                                        THEN p_request ->> 'expected_calibration_digest'
                                        ELSE annotation.calibration_digest END,
                is_active=CASE WHEN v_camera_action='delete' THEN false
                               WHEN v_camera_action='restore' THEN true ELSE annotation.is_active END,
                version=annotation.version+1,updated_at=transaction_timestamp()
            WHERE annotation.id=v_annotation_id
            RETURNING * INTO v_current_anno;
            UPDATE public.scene_tracks AS track
            SET revision=track.revision+1,updated_at=transaction_timestamp()
            WHERE track.id=v_current_track.id RETURNING revision INTO v_track_revision;
        END IF;
        v_data := jsonb_build_object('camera_mutation',jsonb_build_object(
            'member',to_jsonb(v_current_anno),'track_revision',v_track_revision));
    ELSIF v_operation = 'create_mask_format_import' THEN
        IF jsonb_typeof(p_request -> 'mapping_json') IS DISTINCT FROM 'object'
           OR jsonb_typeof(p_request -> 'options_json') IS DISTINCT FROM 'object'
           OR jsonb_typeof(p_request -> 'plan_json') IS DISTINCT FROM 'object'
           OR jsonb_typeof(p_request -> 'result_json') IS DISTINCT FROM 'object'
           OR jsonb_typeof(p_request -> 'format_id') IS DISTINCT FROM 'string'
           OR jsonb_typeof(p_request -> 'adapter_version') IS DISTINCT FROM 'string'
           OR jsonb_typeof(p_request -> 'manifest_version') IS DISTINCT FROM 'string'
           OR jsonb_typeof(p_request -> 'staged_object_key') IS DISTINCT FROM 'string'
           OR jsonb_typeof(p_request -> 'staging_ref') IS DISTINCT FROM 'object' THEN
            RAISE EXCEPTION 'Invalid MaskFormatImport plan' USING ERRCODE='22023';
        END IF;
        INSERT INTO public.mask_format_imports(
            id,project_id,requested_by_id,format_id,adapter_version,manifest_version,
            staged_object_key,staging_ref,staged_sha256,mapping_json,options_json,mapping_digest,
            options_digest,plan_json,plan_digest,token_hash,receipt_expires_at,status,result_json
        ) VALUES (
            (p_request ->> 'id')::uuid,(p_request ->> 'project_id')::uuid,
            (p_request ->> 'requested_by_id')::uuid,p_request ->> 'format_id',
            p_request ->> 'adapter_version',p_request ->> 'manifest_version',
            p_request ->> 'staged_object_key',p_request -> 'staging_ref',p_request ->> 'staged_sha256',
            p_request -> 'mapping_json',p_request -> 'options_json',
            p_request ->> 'mapping_digest',p_request ->> 'options_digest',
            p_request -> 'plan_json',p_request ->> 'plan_digest',p_request ->> 'token_hash',
            (p_request ->> 'receipt_expires_at')::timestamptz,'staged',p_request -> 'result_json'
        ) RETURNING * INTO v_mask_import;
        v_data := jsonb_build_object('mask_import',to_jsonb(v_mask_import));
    ELSIF v_operation = 'read_mask_format_import' THEN
        SELECT batch.* INTO v_mask_import FROM public.mask_format_imports AS batch
        WHERE batch.id=(p_request ->> 'id')::uuid
          AND ((p_request ->> 'project_id') IS NULL
               OR batch.project_id=(p_request ->> 'project_id')::uuid);
        v_data := jsonb_build_object('mask_import',CASE WHEN FOUND THEN to_jsonb(v_mask_import) ELSE NULL END);
    ELSIF v_operation = 'lock_mask_format_import_receipt' THEN
        SELECT batch.* INTO v_mask_import FROM public.mask_format_imports AS batch
        WHERE batch.token_hash=p_request ->> 'token_hash'
          AND batch.project_id=(p_request ->> 'project_id')::uuid
          AND batch.requested_by_id=(p_request ->> 'requested_by_id')::uuid
        FOR UPDATE;
        IF NOT FOUND THEN
            RAISE EXCEPTION USING ERRCODE='P0001',MESSAGE='aap_annotation_transfer_error',
                DETAIL='{"status_code":404,"reason":"format_receipt_not_found"}';
        END IF;
        v_data := jsonb_build_object('mask_import',to_jsonb(v_mask_import));
    ELSIF v_operation = 'lock_mask_format_import' THEN
        IF (p_request ->> 'id') IS NULL AND (p_request ->> 'async_job_id') IS NULL THEN
            RAISE EXCEPTION 'Mask format import lock requires an identity' USING ERRCODE='22023';
        END IF;
        SELECT batch.* INTO v_mask_import FROM public.mask_format_imports AS batch
        WHERE ((p_request ->> 'id') IS NULL OR batch.id=(p_request ->> 'id')::uuid)
          AND ((p_request ->> 'project_id') IS NULL OR batch.project_id=(p_request ->> 'project_id')::uuid)
          AND ((p_request ->> 'async_job_id') IS NULL OR batch.async_job_id=(p_request ->> 'async_job_id')::uuid)
        FOR UPDATE;
        v_data := jsonb_build_object('mask_import',CASE WHEN FOUND THEN to_jsonb(v_mask_import) ELSE NULL END);
    ELSIF v_operation = 'link_mask_format_import_job' THEN
        UPDATE public.mask_format_imports AS batch
        SET async_job_id=(p_request ->> 'async_job_id')::uuid,
            status='pending',completed_at=CASE WHEN (p_request ->> 'resume')::boolean THEN NULL ELSE batch.completed_at END,
            updated_at=transaction_timestamp()
        WHERE batch.id=(p_request ->> 'id')::uuid
          AND batch.project_id=(p_request ->> 'project_id')::uuid
          AND batch.requested_by_id=(p_request ->> 'requested_by_id')::uuid
          AND CASE WHEN (p_request ->> 'resume')::boolean
                   THEN batch.status IN ('failed','partial')
                   ELSE batch.async_job_id IS NULL AND batch.status='staged' END
        RETURNING * INTO v_mask_import;
        IF NOT FOUND THEN
            RAISE EXCEPTION USING ERRCODE='P0001',MESSAGE='aap_annotation_transfer_error',
                DETAIL='{"status_code":409,"reason":"format_import_target_changed"}';
        END IF;
        v_data := jsonb_build_object('mask_import',to_jsonb(v_mask_import));
    ELSIF v_operation = 'mark_mask_format_import_running' THEN
        UPDATE public.mask_format_imports AS batch
        SET status='running',updated_at=transaction_timestamp()
        WHERE batch.id=(p_request ->> 'id')::uuid
          AND batch.async_job_id=(p_request ->> 'async_job_id')::uuid
          AND batch.status IN ('pending','running')
        RETURNING * INTO v_mask_import;
        IF NOT FOUND THEN
            RAISE EXCEPTION USING ERRCODE='P0001',MESSAGE='aap_annotation_transfer_error',
                DETAIL='{"status_code":409,"reason":"format_import_target_changed"}';
        END IF;
        v_data := jsonb_build_object('mask_import',to_jsonb(v_mask_import));
    ELSIF v_operation = 'record_mask_format_import_item' THEN
        IF (p_request ->> 'item_key') !~ '^[0-9]+$'
           OR jsonb_typeof(p_request -> 'item_result') IS DISTINCT FROM 'object' THEN
            RAISE EXCEPTION 'Invalid mask format import item result' USING ERRCODE='22023';
        END IF;
        IF p_request #>> '{item_result,status}'='committed' THEN
            IF NOT yoao_labeling_v1._annotation_transfer_exact_fields(
                p_request -> 'item_result',ARRAY['status','task_id','imported','skipped']::text[]
            ) OR jsonb_typeof(p_request #> '{item_result,task_id}') IS DISTINCT FROM 'string'
              OR jsonb_typeof(p_request #> '{item_result,imported}') IS DISTINCT FROM 'number'
              OR jsonb_typeof(p_request #> '{item_result,skipped}') IS DISTINCT FROM 'number'
              OR (p_request #>> '{item_result,imported}') !~ '^[0-9]+$'
              OR (p_request #>> '{item_result,skipped}') !~ '^[0-9]+$' THEN
                RAISE EXCEPTION 'Invalid committed mask import result' USING ERRCODE='22023';
            END IF;
        ELSIF p_request #>> '{item_result,status}'='skipped' THEN
            IF NOT yoao_labeling_v1._annotation_transfer_exact_fields(
                p_request -> 'item_result',ARRAY['skip_code','status']::text[]
            ) OR jsonb_typeof(p_request #> '{item_result,skip_code}') IS DISTINCT FROM 'string' THEN
                RAISE EXCEPTION 'Invalid skipped mask import result' USING ERRCODE='22023';
            END IF;
        ELSIF p_request #>> '{item_result,status}'='failed' THEN
            IF NOT yoao_labeling_v1._annotation_transfer_exact_fields(
                p_request -> 'item_result',ARRAY['reason','status']::text[]
            ) OR jsonb_typeof(p_request #> '{item_result,reason}') IS DISTINCT FROM 'string'
              OR length(p_request #>> '{item_result,reason}') > 500 THEN
                RAISE EXCEPTION 'Invalid failed mask import result' USING ERRCODE='22023';
            END IF;
        ELSE
            RAISE EXCEPTION 'Invalid mask format import item status' USING ERRCODE='22023';
        END IF;
        UPDATE public.mask_format_imports AS batch
        SET result_json=jsonb_set(
                COALESCE(batch.result_json,'{}'::jsonb),
                '{items}',
                COALESCE(batch.result_json -> 'items','{}'::jsonb)
                    || jsonb_build_object(p_request ->> 'item_key',p_request -> 'item_result'),
                true
            ),
            updated_at=transaction_timestamp()
        WHERE batch.id=(p_request ->> 'id')::uuid
          AND batch.async_job_id=(p_request ->> 'async_job_id')::uuid
        RETURNING * INTO v_mask_import;
        IF NOT FOUND THEN
            RAISE EXCEPTION USING ERRCODE='P0001',MESSAGE='aap_annotation_transfer_error',
                DETAIL='{"status_code":409,"reason":"format_import_target_changed"}';
        END IF;
        v_data := jsonb_build_object('mask_import',to_jsonb(v_mask_import));
    ELSIF v_operation = 'finish_mask_format_import' THEN
        v_import_status := NULL;
        v_committed_count := 0;
        IF p_request ->> 'action' IN ('cancel','complete') THEN
            SELECT batch.* INTO v_mask_import FROM public.mask_format_imports AS batch
            WHERE batch.id=(p_request ->> 'id')::uuid
              AND batch.async_job_id=(p_request ->> 'async_job_id')::uuid
            FOR UPDATE;
        ELSIF p_request ->> 'action'='fail' AND p_request ->> 'id' IS NOT NULL THEN
            SELECT batch.* INTO v_mask_import FROM public.mask_format_imports AS batch
            WHERE batch.id=(p_request ->> 'id')::uuid
              AND ((p_request ->> 'async_job_id') IS NULL
                   OR batch.async_job_id=(p_request ->> 'async_job_id')::uuid)
            FOR UPDATE;
        ELSE
            SELECT batch.* INTO v_mask_import FROM public.mask_format_imports AS batch
            WHERE batch.async_job_id=(p_request ->> 'async_job_id')::uuid
            FOR UPDATE;
        END IF;
        IF NOT FOUND THEN
            v_data := jsonb_build_object('mask_import',NULL,'committed_count',0);
        ELSE
            SELECT count(*) INTO v_committed_count
            FROM jsonb_each(COALESCE(v_mask_import.result_json -> 'items','{}'::jsonb)) AS items(key,value)
            WHERE value ->> 'status'='committed';
            IF p_request ->> 'action'='cancel' THEN
                v_import_status := CASE WHEN v_committed_count > 0 THEN 'partial' ELSE 'cancelled' END;
            ELSIF p_request ->> 'action'='complete' THEN
                v_import_status := CASE
                    WHEN (p_request ->> 'failed')::integer > 0
                     AND ((p_request ->> 'completed')::integer > 0 OR (p_request ->> 'skipped')::integer > 0) THEN 'partial'
                    WHEN (p_request ->> 'failed')::integer > 0 THEN 'failed'
                    ELSE 'completed' END;
            ELSIF p_request ->> 'action'='fail' THEN
                v_import_status := 'failed';
            ELSIF p_request ->> 'action'='reconcile_cancel' THEN
                IF v_mask_import.status IN ('pending','running') THEN
                    v_import_status := CASE WHEN v_committed_count > 0 THEN 'partial' ELSE 'cancelled' END;
                END IF;
            ELSE
                v_import_status := 'failed';
            END IF;
            IF v_import_status IS NOT NULL THEN
                UPDATE public.mask_format_imports AS batch
                SET status=v_import_status,completed_at=clock_timestamp(),updated_at=transaction_timestamp()
                WHERE batch.id=v_mask_import.id RETURNING * INTO v_mask_import;
            END IF;
            v_data := jsonb_build_object(
                'mask_import',to_jsonb(v_mask_import),'committed_count',v_committed_count);
        END IF;
    ELSIF v_operation = 'cancel_pending_mask_format_import' THEN
        UPDATE public.mask_format_imports AS batch
        SET status='cancelled',completed_at=clock_timestamp(),updated_at=transaction_timestamp()
        WHERE batch.async_job_id=(p_request ->> 'async_job_id')::uuid
          AND batch.status='pending'
        RETURNING * INTO v_mask_import;
        v_data := jsonb_build_object('mask_import',CASE WHEN FOUND THEN to_jsonb(v_mask_import) ELSE NULL END);
    END IF;

    RETURN jsonb_build_object('schema','aap-labeling-annotation-transfer/v1',
        'ok',true,'request',p_request,
        'data',jsonb_build_object('operation',v_operation) || v_data);
END
$function$;
