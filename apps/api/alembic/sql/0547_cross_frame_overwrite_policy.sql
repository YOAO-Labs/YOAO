CREATE OR REPLACE FUNCTION yoao_assets_v1._cross_frame_dataset_scope(p_project_id uuid, p_actor_id uuid, p_payload jsonb)
 RETURNS uuid[]
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'pg_catalog', 'pg_temp'
AS $function$
DECLARE
    v_scene uuid;
    v_scene_dataset uuid;
    v_source_task uuid;
    v_source_frame integer;
    v_start_frame integer;
    v_end_frame integer;
    v_direction text;
    v_sources jsonb;
    v_targets jsonb;
    v_item jsonb;
    v_keys text[];
    v_source_direct uuid;
    v_source_linked uuid;
    v_source_links uuid[];
    v_direct_ref record;
    v_linked_ref record;
    v_effective_scene uuid;
    v_source_item_ids uuid[];
    v_target_item_ids uuid[];
    v_target_scene_ids uuid[];
    v_target_links uuid[];
    v_item_count integer;
    v_target_frame integer;
    v_target_task uuid;
    v_target_state text;
    v_target_direct uuid;
    v_target_linked uuid;
    v_found integer;
    v_new_datasets uuid[];
    v_datasets uuid[] := ARRAY[]::uuid[];
    v_frames integer[] := ARRAY[]::integer[];
    v_ready_count integer := 0;
    v_annotation_ids uuid[] := ARRAY[]::uuid[];
    v_annotation_id uuid;
    v_version integer;
    v_kind text;
BEGIN
    IF p_project_id IS NULL
       OR p_actor_id IS NULL
       OR pg_catalog.jsonb_typeof(p_payload) IS DISTINCT FROM 'object' THEN
        RETURN NULL;
    END IF;

    -- The frozen contract shape is the only producer/retry shape understood.
    -- Fields outside this validated routing/source set (display names, digest)
    -- never affect scope.
    IF p_payload -> 'contract_version' IS DISTINCT FROM '1'::jsonb
       OR p_payload ->> 'operation' IS DISTINCT FROM 'propagate'
       OR p_payload ->> 'scope' IS NULL
       OR (p_payload ->> 'scope') NOT IN ('selected', 'all')
       OR p_payload ->> 'conflict_policy' IS NULL
       OR (p_payload ->> 'conflict_policy') NOT IN (
           'skip_existing', 'overwrite_derived', 'overwrite'
       ) THEN
        RETURN NULL;
    END IF;
    v_direction := p_payload ->> 'direction';
    IF v_direction IS NULL OR v_direction NOT IN ('forward', 'backward') THEN
        RETURN NULL;
    END IF;

    v_source_frame := yoao_assets_v1._cross_frame_scope_int(
        p_payload -> 'source_frame'
    );
    v_start_frame := yoao_assets_v1._cross_frame_scope_int(
        p_payload -> 'start_frame'
    );
    v_end_frame := yoao_assets_v1._cross_frame_scope_int(
        p_payload -> 'end_frame'
    );
    IF v_source_frame IS NULL OR v_start_frame IS NULL OR v_end_frame IS NULL
       OR v_start_frame > v_end_frame
       OR v_end_frame::bigint - v_start_frame + 1 > 100 THEN
        RETURN NULL;
    END IF;
    IF v_direction = 'forward' THEN
        IF v_start_frame <= v_source_frame THEN
            RETURN NULL;
        END IF;
    ELSIF v_end_frame >= v_source_frame THEN
        RETURN NULL;
    END IF;

    v_scene := yoao_assets_v1._cross_frame_scope_uuid(p_payload -> 'scene_id');
    IF v_scene IS NULL THEN
        RETURN NULL;
    END IF;
    SELECT scene.dataset_id INTO v_scene_dataset
    FROM public.scenes AS scene
    WHERE scene.id = v_scene;
    IF NOT FOUND OR v_scene_dataset IS NULL THEN
        RETURN NULL;
    END IF;
    v_datasets := pg_catalog.array_append(v_datasets, v_scene_dataset);

    v_source_task := yoao_assets_v1._cross_frame_scope_uuid(
        p_payload -> 'source_task_id'
    );
    IF v_source_task IS NULL THEN
        RETURN NULL;
    END IF;
    SELECT task.dataset_item_id INTO v_source_direct
    FROM yoao_labeling_v1.task_rows AS task
    WHERE task.id = v_source_task AND task.project_id = p_project_id;
    IF NOT FOUND THEN
        RETURN NULL;
    END IF;
    SELECT (array_agg(link.dataset_item_id))[1] INTO v_source_linked
    FROM yoao_labeling_v1.task_dataset_item_link_rows AS link
    WHERE link.task_id = v_source_task AND link.role = 'primary_lidar'
    HAVING count(*) <= 1;
    IF NOT FOUND THEN RETURN NULL; END IF;
    v_source_links := ARRAY(
        SELECT DISTINCT link.dataset_item_id
        FROM yoao_labeling_v1.task_dataset_item_link_rows AS link
        WHERE link.task_id = v_source_task
        ORDER BY link.dataset_item_id
    );
    IF v_source_direct IS NULL AND pg_catalog.cardinality(v_source_links) = 0 THEN
        RETURN NULL;
    END IF;

    -- Producer scene/frame resolution: a direct Item that carries a Scene wins;
    -- the primary_lidar link is the canonical fallback for a source-less Task.
    SELECT NULL::uuid AS scene_id, NULL::integer AS frame_index
    INTO v_direct_ref;
    SELECT NULL::uuid AS scene_id, NULL::integer AS frame_index
    INTO v_linked_ref;
    IF v_source_direct IS NOT NULL THEN
        SELECT reference.scene_id, reference.frame_index INTO v_direct_ref
        FROM yoao_assets_v1.spatial_item_references AS reference
        WHERE reference.item_id = v_source_direct;
        IF NOT FOUND THEN
            RETURN NULL;
        END IF;
    END IF;
    IF v_source_linked IS NOT NULL THEN
        SELECT reference.scene_id, reference.frame_index INTO v_linked_ref
        FROM yoao_assets_v1.spatial_item_references AS reference
        WHERE reference.item_id = v_source_linked;
        IF NOT FOUND THEN
            RETURN NULL;
        END IF;
    END IF;
    IF v_direct_ref.scene_id IS NOT NULL THEN
        v_effective_scene := v_direct_ref.scene_id;
        IF v_direct_ref.frame_index IS DISTINCT FROM v_source_frame THEN
            RETURN NULL;
        END IF;
    ELSIF v_linked_ref.scene_id IS NOT NULL THEN
        v_effective_scene := v_linked_ref.scene_id;
        IF v_linked_ref.frame_index IS DISTINCT FROM v_source_frame THEN
            RETURN NULL;
        END IF;
    ELSE
        RETURN NULL;
    END IF;
    IF v_effective_scene IS DISTINCT FROM v_scene THEN
        RETURN NULL;
    END IF;

    v_source_item_ids := ARRAY(
        SELECT DISTINCT ids.id
        FROM pg_catalog.unnest(
            ARRAY[v_source_direct]::uuid[] || COALESCE(v_source_links, ARRAY[]::uuid[])
        ) AS ids(id)
        WHERE ids.id IS NOT NULL
        ORDER BY ids.id
    );
    SELECT pg_catalog.count(*) INTO v_item_count
    FROM yoao_assets_v1.spatial_item_references AS reference
    WHERE reference.item_id = ANY(v_source_item_ids);
    IF v_item_count <> pg_catalog.cardinality(v_source_item_ids) THEN
        RETURN NULL;
    END IF;
    SELECT pg_catalog.array_agg(DISTINCT reference.dataset_id) INTO v_new_datasets
    FROM yoao_assets_v1.spatial_item_references AS reference
    WHERE reference.item_id = ANY(v_source_item_ids);
    IF v_new_datasets IS NULL THEN
        RETURN NULL;
    END IF;
    v_datasets := v_datasets || v_new_datasets;

    v_sources := p_payload -> 'sources';
    IF pg_catalog.jsonb_typeof(v_sources) IS DISTINCT FROM 'array'
       OR pg_catalog.jsonb_array_length(v_sources) < 1
       OR pg_catalog.jsonb_array_length(v_sources) > 500 THEN
        RETURN NULL;
    END IF;
    FOR v_item IN
        SELECT value FROM pg_catalog.jsonb_array_elements(v_sources) AS rows(value)
    LOOP
        IF pg_catalog.jsonb_typeof(v_item) IS DISTINCT FROM 'object' THEN
            RETURN NULL;
        END IF;
        SELECT pg_catalog.array_agg(key ORDER BY key) INTO v_keys
        FROM pg_catalog.jsonb_object_keys(v_item) AS keys(key);
        IF v_keys IS DISTINCT FROM ARRAY[
            'annotation_id', 'track_id', 'version'
        ]::text[] THEN
            RETURN NULL;
        END IF;
        v_annotation_id := yoao_assets_v1._cross_frame_scope_uuid(
            v_item -> 'annotation_id'
        );
        IF v_annotation_id IS NULL
           OR v_annotation_id = ANY(v_annotation_ids) THEN
            RETURN NULL;
        END IF;
        v_version := yoao_assets_v1._cross_frame_scope_int(v_item -> 'version');
        IF v_version IS NULL OR v_version < 1 THEN
            RETURN NULL;
        END IF;
        v_kind := pg_catalog.jsonb_typeof(v_item -> 'track_id');
        IF v_kind IS NULL OR v_kind NOT IN ('string', 'null') THEN
            RETURN NULL;
        END IF;
        v_annotation_ids := pg_catalog.array_append(
            v_annotation_ids, v_annotation_id
        );
    END LOOP;

    v_targets := p_payload -> 'targets';
    IF pg_catalog.jsonb_typeof(v_targets) IS DISTINCT FROM 'array'
       OR pg_catalog.jsonb_array_length(v_targets) < 1
       OR pg_catalog.jsonb_array_length(v_targets) > 100 THEN
        RETURN NULL;
    END IF;
    IF yoao_assets_v1._cross_frame_scope_int(p_payload -> 'total_frames')
       IS DISTINCT FROM pg_catalog.jsonb_array_length(v_targets) THEN
        RETURN NULL;
    END IF;
    FOR v_item IN
        SELECT value FROM pg_catalog.jsonb_array_elements(v_targets) AS rows(value)
    LOOP
        IF pg_catalog.jsonb_typeof(v_item) IS DISTINCT FROM 'object' THEN
            RETURN NULL;
        END IF;
        SELECT pg_catalog.array_agg(key ORDER BY key) INTO v_keys
        FROM pg_catalog.jsonb_object_keys(v_item) AS keys(key);
        IF v_keys IS DISTINCT FROM ARRAY[
            'frame_index', 'preflight_state', 'task_id'
        ]::text[] THEN
            RETURN NULL;
        END IF;
        v_target_frame := yoao_assets_v1._cross_frame_scope_int(
            v_item -> 'frame_index'
        );
        IF v_target_frame IS NULL
           OR v_target_frame < v_start_frame
           OR v_target_frame > v_end_frame
           OR v_target_frame = ANY(v_frames) THEN
            RETURN NULL;
        END IF;
        IF v_direction = 'forward' THEN
            IF v_target_frame <= v_source_frame THEN
                RETURN NULL;
            END IF;
        ELSIF v_target_frame >= v_source_frame THEN
            RETURN NULL;
        END IF;
        v_frames := pg_catalog.array_append(v_frames, v_target_frame);

        v_target_state := v_item ->> 'preflight_state';
        IF v_target_state IS NULL
           OR v_target_state NOT IN (
               'ready', 'missing', 'unavailable', 'not_editable'
           ) THEN
            RETURN NULL;
        END IF;
        v_kind := pg_catalog.jsonb_typeof(v_item -> 'task_id');
        IF v_kind IS NULL OR v_kind NOT IN ('string', 'null') THEN
            RETURN NULL;
        END IF;
        IF v_kind = 'null' THEN
            IF v_target_state = 'ready' THEN
                RETURN NULL;
            END IF;
            CONTINUE;
        END IF;
        IF v_target_state <> 'ready' THEN
            RETURN NULL;
        END IF;
        v_ready_count := v_ready_count + 1;
        v_target_task := yoao_assets_v1._cross_frame_scope_uuid(
            v_item -> 'task_id'
        );
        IF v_target_task IS NULL THEN
            RETURN NULL;
        END IF;
        SELECT task.dataset_item_id INTO v_target_direct
        FROM yoao_labeling_v1.task_rows AS task
        WHERE task.id = v_target_task AND task.project_id = p_project_id;
        IF NOT FOUND THEN
            RETURN NULL;
        END IF;
        SELECT (array_agg(link.dataset_item_id))[1] INTO v_target_linked
        FROM yoao_labeling_v1.task_dataset_item_link_rows AS link
        WHERE link.task_id = v_target_task AND link.role = 'primary_lidar'
        HAVING count(*) <= 1;
        IF NOT FOUND THEN RETURN NULL; END IF;
        v_target_links := ARRAY(
            SELECT DISTINCT link.dataset_item_id
            FROM yoao_labeling_v1.task_dataset_item_link_rows AS link
            WHERE link.task_id = v_target_task
            ORDER BY link.dataset_item_id
        );
        IF v_target_direct IS NULL AND pg_catalog.cardinality(v_target_links) = 0 THEN
            RETURN NULL;
        END IF;
        v_target_scene_ids := ARRAY(
            SELECT DISTINCT ids.id
            FROM pg_catalog.unnest(
                ARRAY[v_target_direct, v_target_linked]::uuid[]
            ) AS ids(id)
            WHERE ids.id IS NOT NULL
            ORDER BY ids.id
        );
        v_target_item_ids := ARRAY(
            SELECT DISTINCT ids.id
            FROM pg_catalog.unnest(
                ARRAY[v_target_direct]::uuid[] || v_target_links
            ) AS ids(id)
            WHERE ids.id IS NOT NULL
            ORDER BY ids.id
        );
        SELECT pg_catalog.count(*) INTO v_found
        FROM yoao_assets_v1.spatial_item_references AS reference
        WHERE reference.item_id = ANY(v_target_item_ids);
        IF v_found <> pg_catalog.cardinality(v_target_item_ids) THEN
            RETURN NULL;
        END IF;
        -- The frozen Task must still be an owner-visible member of exactly this
        -- Scene frame through one of its canonical Item relations. A re-pointed
        -- primary_lidar item or a moved Scene frame leaves the shape unproven.
        IF NOT EXISTS (
            SELECT 1
            FROM yoao_assets_v1.spatial_item_references AS reference
            WHERE reference.item_id = ANY(v_target_scene_ids)
              AND reference.scene_id = v_scene
              AND reference.frame_index = v_target_frame
        ) THEN
            RETURN NULL;
        END IF;
        SELECT pg_catalog.array_agg(DISTINCT reference.dataset_id)
        INTO v_new_datasets
        FROM yoao_assets_v1.spatial_item_references AS reference
        WHERE reference.item_id = ANY(v_target_item_ids);
        IF v_new_datasets IS NULL THEN
            RETURN NULL;
        END IF;
        v_datasets := v_datasets || v_new_datasets;
    END LOOP;
    IF v_ready_count = 0 THEN
        RETURN NULL;
    END IF;


    v_datasets := ARRAY(
        SELECT DISTINCT ids.id
        FROM pg_catalog.unnest(v_datasets) AS ids(id)
        WHERE ids.id IS NOT NULL
        ORDER BY ids.id
    );
    IF pg_catalog.cardinality(v_datasets) = 0 THEN
        RETURN NULL;
    END IF;
    RETURN v_datasets;
END
$function$

;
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
           OR v_overwrite_request -> 'geometry' ->> 'type' IS DISTINCT FROM 'box_3d'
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
        IF v_source_request ->> 'geometry_type' IS DISTINCT FROM 'box_3d'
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
        WHERE value -> 'geometry' ->> 'type' = 'box_3d';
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
            WHERE value -> 'geometry' ->> 'type' = 'box_3d'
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
        WHERE value ->> 'geometry_type' <> 'box_3d'
           OR value ->> 'expected_track_id' IS DISTINCT FROM value ->> 'target_track_id'
    ) THEN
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
               OR (v_annotation.geometry ->> 'type') IS DISTINCT FROM 'box_3d' THEN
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
            IF v_source_request ->> 'geometry_type' = 'box_3d' THEN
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
            IF v_target_request -> 'geometry' ->> 'type' IS DISTINCT FROM 'box_3d'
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
           OR (v_source.geometry ->> 'type') IS DISTINCT FROM 'box_3d'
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

            IF v_target_request -> 'geometry' ->> 'type' = 'box_3d' THEN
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
