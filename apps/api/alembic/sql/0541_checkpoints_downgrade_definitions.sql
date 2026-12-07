INSERT INTO yoao_jobs_v1.video_execution_checkpoint_restore (signature, function_definition) VALUES
('aap_labeling_v1._mask_gc_release_tracker_running_outputs()', $restore_definition$CREATE OR REPLACE FUNCTION aap_labeling_v1._mask_gc_release_tracker_running_outputs()
 RETURNS trigger
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'pg_catalog', 'pg_temp'
AS $function$
DECLARE
    v_keys text[];
    v_job_id uuid;
BEGIN
    IF TG_OP = 'UPDATE' AND NEW.status = 'running' THEN
        RETURN NEW;
    END IF;
    v_job_id := CASE WHEN TG_OP = 'DELETE' THEN OLD.id ELSE NEW.id END;
    SELECT COALESCE(
        pg_catalog.array_agg(root.object_key ORDER BY root.object_key COLLATE "C"),
        ARRAY[]::text[]
    ) INTO v_keys
    FROM public.mask_gc_roots AS root
    WHERE root.root_kind = 'video_tracker_running_outputs'
      AND root.root_id = v_job_id::text;
    PERFORM aap_labeling_v1._mask_gc_lock_keys(v_keys);
    DELETE FROM public.mask_gc_roots AS root
    WHERE root.root_kind = 'video_tracker_running_outputs'
      AND root.root_id = v_job_id::text;
    IF TG_OP = 'DELETE' THEN RETURN OLD; END IF;
    RETURN NEW;
END
$function$
$restore_definition$),
('aap_labeling_v1._mask_gc_root_entry_live(text,text,timestamp with time zone,boolean)', $restore_definition$CREATE OR REPLACE FUNCTION aap_labeling_v1._mask_gc_root_entry_live(p_root_kind text, p_root_id text, p_valid_until timestamp with time zone, p_fail_closed boolean)
 RETURNS boolean
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'pg_catalog', 'pg_temp'
AS $function$
DECLARE
    v_reply jsonb;
    v_input_id uuid;
    v_payload_live boolean;
    v_bundle_found boolean;
    v_job_running boolean;
BEGIN
    IF p_root_kind = 'batch_result_payloads' THEN
        BEGIN
            SELECT payload.complete
                       AND payload.roots_active
                       AND payload.body IS NOT NULL
                       AND bundle.state IN ('capturing', 'captured', 'ready'),
                   bundle.result_id IS NOT NULL
            INTO v_payload_live, v_bundle_found
            FROM public.batch_result_payloads AS payload
            LEFT JOIN public.batch_result_bundles AS bundle
              ON bundle.result_id = payload.result_id
             AND bundle.job_id = payload.job_id
             AND bundle.ordinal = payload.ordinal
            WHERE payload.payload_id = p_root_id::uuid;
            IF NOT FOUND OR NOT COALESCE(v_bundle_found, false) THEN
                RETURN p_fail_closed;
            END IF;
            RETURN COALESCE(v_payload_live, p_fail_closed);
        EXCEPTION WHEN OTHERS THEN
            RETURN p_fail_closed;
        END;
    END IF;

    IF p_root_kind = 'video_tracker_running_outputs' THEN
        BEGIN
            SELECT job.status = 'running'
            INTO v_job_running
            FROM public.video_tracker_jobs AS job
            WHERE job.id = p_root_id::uuid;
            IF NOT FOUND THEN RETURN p_fail_closed; END IF;
            RETURN COALESCE(v_job_running, p_fail_closed);
        EXCEPTION WHEN OTHERS THEN
            RETURN p_fail_closed;
        END;
    END IF;

    IF p_root_kind = 'video_tracker_input_scopes' THEN
        BEGIN
            SELECT scope.input_id INTO v_input_id
            FROM public.video_tracker_input_scopes AS scope
            WHERE scope.tracker_job_id = p_root_id::uuid;
            IF NOT FOUND THEN RETURN p_fail_closed; END IF;
            v_reply := aap_labeling_v1.video_tracker_input_referenced(
                v_input_id
            );
            IF v_reply ->> 'schema'
                   IS DISTINCT FROM 'aap-labeling-video-tracker-inputs/v1'
               OR v_reply -> 'ok' IS DISTINCT FROM 'true'::jsonb
               OR v_reply #>> '{data,input_id}' IS DISTINCT FROM v_input_id::text
               OR pg_catalog.jsonb_typeof(v_reply #> '{data,referenced}')
                   IS DISTINCT FROM 'boolean' THEN
                RETURN p_fail_closed;
            END IF;
            RETURN v_reply #> '{data,referenced}' = 'true'::jsonb;
        EXCEPTION WHEN OTHERS THEN
            RETURN p_fail_closed;
        END;
    END IF;
    RETURN p_valid_until IS NULL OR p_valid_until > pg_catalog.clock_timestamp();
END
$function$
$restore_definition$),
('aap_labeling_v1.guard_dataset_source_deletion(uuid,uuid)', $restore_definition$CREATE OR REPLACE FUNCTION aap_labeling_v1.guard_dataset_source_deletion(p_dataset_id uuid, p_item_id uuid)
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'pg_catalog', 'pg_temp'
AS $function$
BEGIN
    IF p_dataset_id IS NULL THEN
        RETURN pg_catalog.jsonb_build_object(
            'schema', 'aap-source-retention/v1',
            'ok', false,
            'error', pg_catalog.jsonb_build_object('code', 'invalid_request')
        );
    END IF;

    -- A direct primary source and every multimodal task link retain the item,
    -- including links whose role is not primary_lidar.
    IF EXISTS (
        SELECT 1
        FROM aap_assets_v1.dataset_item_references(p_dataset_id, p_item_id)
            AS source_item
        JOIN public.tasks AS task
          ON task.dataset_item_id = source_item.item_id
        LIMIT 1
    ) OR EXISTS (
        SELECT 1
        FROM aap_assets_v1.dataset_item_references(p_dataset_id, p_item_id)
            AS source_item
        JOIN public.task_dataset_item_links AS item_link
          ON item_link.dataset_item_id = source_item.item_id
        LIMIT 1
    ) OR EXISTS (
        SELECT 1
        FROM aap_assets_v1.dataset_item_references(p_dataset_id, p_item_id)
            AS source_item
        JOIN public.annotations AS annotation
          ON annotation.sensor_dataset_item_id = source_item.item_id
        LIMIT 1
    ) THEN
        RETURN pg_catalog.jsonb_build_object(
            'schema', 'aap-source-retention/v1',
            'ok', false,
            'error', pg_catalog.jsonb_build_object('code', 'source_in_use')
        );
    END IF;

    -- Deleting an Item may proceed when it has no item-owned history. Dataset
    -- deletion also removes Scenes, so retain all Scene/track/quality history.
    IF p_item_id IS NULL THEN
        IF EXISTS (
            SELECT 1
            FROM aap_assets_v1.dataset_scene_references(p_dataset_id)
                AS source_scene
            JOIN public.scene_tracks AS scene_track
              ON scene_track.scene_id = source_scene.scene_id
            LIMIT 1
        ) OR EXISTS (
            SELECT 1
            FROM aap_assets_v1.dataset_scene_references(p_dataset_id)
                AS source_scene
            JOIN public.scene_track_operations AS operation
              ON operation.scene_id = source_scene.scene_id
            LIMIT 1
        ) OR EXISTS (
            SELECT 1
            FROM aap_assets_v1.dataset_scene_references(p_dataset_id)
                AS source_scene
            JOIN public.point_cloud_quality_issues AS issue
              ON issue.scene_id = source_scene.scene_id
            LIMIT 1
        ) OR EXISTS (
            SELECT 1
            FROM aap_assets_v1.dataset_scene_references(p_dataset_id)
                AS source_scene
            JOIN public.point_cloud_quality_runs AS quality_run
              ON (quality_run.scope_json -> 'scene_ids') ? source_scene.scene_id::text
            LIMIT 1
        ) THEN
            RETURN pg_catalog.jsonb_build_object(
                'schema', 'aap-source-retention/v1',
                'ok', false,
                'error', pg_catalog.jsonb_build_object('code', 'source_in_use')
            );
        END IF;
    END IF;

    -- A selected Item also retains history for its containing Scene. Resolve
    -- that relationship through Assets' narrow projection rather than reading
    -- dataset_items from the Labeling owner.
    IF p_item_id IS NOT NULL AND EXISTS (
        SELECT 1
        FROM aap_assets_v1.dataset_item_scene_references(p_dataset_id, p_item_id)
            AS source_scene
        WHERE EXISTS (
            SELECT 1 FROM public.scene_tracks AS scene_track
            WHERE scene_track.scene_id = source_scene.scene_id
        ) OR EXISTS (
            SELECT 1 FROM public.scene_track_operations AS operation
            WHERE operation.scene_id = source_scene.scene_id
        ) OR EXISTS (
            SELECT 1 FROM public.point_cloud_quality_issues AS issue
            WHERE issue.scene_id = source_scene.scene_id
        ) OR EXISTS (
            SELECT 1 FROM public.point_cloud_quality_runs AS quality_run
            WHERE (quality_run.scope_json -> 'scene_ids') ? source_scene.scene_id::text
        )
    ) THEN
        RETURN pg_catalog.jsonb_build_object(
            'schema', 'aap-source-retention/v1',
            'ok', false,
            'error', pg_catalog.jsonb_build_object('code', 'source_in_use')
        );
    END IF;

    -- Video segment/tracker records are retained evidence. DatasetItem FKs
    -- cascade, so reject deletion before those rows could disappear silently.
    IF EXISTS (
        SELECT 1
        FROM aap_assets_v1.dataset_item_references(p_dataset_id, p_item_id)
            AS source_item
        JOIN public.video_segments AS segment
          ON segment.dataset_item_id = source_item.item_id
        LIMIT 1
    ) OR EXISTS (
        SELECT 1
        FROM aap_assets_v1.dataset_item_references(p_dataset_id, p_item_id)
            AS source_item
        JOIN public.video_tracker_jobs AS tracker_job
          ON tracker_job.dataset_item_id = source_item.item_id
        LIMIT 1
    ) OR EXISTS (
        SELECT 1
        FROM aap_assets_v1.dataset_item_references(p_dataset_id, p_item_id)
            AS source_item
        JOIN public.video_chapters AS chapter
          ON chapter.dataset_item_id = source_item.item_id
        LIMIT 1
    ) THEN
        RETURN pg_catalog.jsonb_build_object(
            'schema', 'aap-source-retention/v1',
            'ok', false,
            'error', pg_catalog.jsonb_build_object('code', 'source_in_use')
        );
    END IF;

    IF p_item_id IS NOT NULL THEN
        IF EXISTS (
            SELECT 1
            FROM public.task_creation_operations AS operation
            WHERE operation.dataset_id = p_dataset_id
              AND operation.state IN ('accepted', 'running')
              AND EXISTS (
                  SELECT 1
                  FROM aap_assets_v1.dataset_association_references(
                      p_dataset_id
                  ) AS association
                  WHERE association.association_id = operation.association_id
                    AND association.project_id = operation.project_id
              )
              AND aap_jobs_v1.task_creation_execution_active(
                  operation.id, operation.job_id
              ) IS DISTINCT FROM false
            LIMIT 1
        ) THEN
            RETURN pg_catalog.jsonb_build_object(
                'schema', 'aap-source-retention/v1',
                'ok', false,
                'error', pg_catalog.jsonb_build_object(
                    'code', 'creation_in_progress'
                )
            );
        END IF;
    END IF;

    RETURN pg_catalog.jsonb_build_object(
        'schema', 'aap-source-retention/v1',
        'ok', true,
        'data', pg_catalog.jsonb_build_object()
    );
END;
$function$
$restore_definition$),
('aap_labeling_v1.video_tracker_input_referenced(uuid)', $restore_definition$CREATE OR REPLACE FUNCTION aap_labeling_v1.video_tracker_input_referenced(p_input_id uuid)
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'pg_catalog', 'pg_temp'
AS $function$
DECLARE
    v_scope public.video_tracker_input_scopes%ROWTYPE;
    v_job public.video_tracker_jobs%ROWTYPE;
    v_until timestamptz;
    v_referenced boolean := false;
BEGIN
    IF p_input_id IS NULL THEN
        RETURN aap_labeling_v1._video_tracker_input_reply(NULL,'invalid_request');
    END IF;
    SELECT scope.* INTO v_scope FROM public.video_tracker_input_scopes AS scope
    WHERE scope.input_id=p_input_id;
    IF NOT FOUND THEN
        RETURN aap_labeling_v1._video_tracker_input_reply(
            pg_catalog.jsonb_build_object('input_id',p_input_id,'referenced',false,'retained_until',NULL),NULL);
    END IF;
    IF EXISTS (
        SELECT 1 FROM public.annotation_video_tracker_input_sources AS pin
        WHERE pin.input_id=p_input_id
    ) THEN
        RETURN aap_labeling_v1._video_tracker_input_reply(
            pg_catalog.jsonb_build_object('input_id',p_input_id,'referenced',true,'retained_until',NULL),NULL);
    END IF;
    SELECT job.id, job.task_id, job.dataset_item_id, job.annotation_id, job.segment_id,
        job.target_class_name, job.target_tool_unit_id, job.created_by, job.status, job.job_kind,
        job.track_id_snapshot, job.correction_frame, job.model_key, job.direction, job.from_frame,
        job.to_frame, job.prompt, job.staged_result, job.revision, job.cancel_requested_at,
        job.started_at, job.created_at, job.completed_at
    INTO v_job.id, v_job.task_id, v_job.dataset_item_id, v_job.annotation_id, v_job.segment_id,
        v_job.target_class_name, v_job.target_tool_unit_id, v_job.created_by, v_job.status, v_job.job_kind,
        v_job.track_id_snapshot, v_job.correction_frame, v_job.model_key, v_job.direction, v_job.from_frame,
        v_job.to_frame, v_job.prompt, v_job.staged_result, v_job.revision, v_job.cancel_requested_at,
        v_job.started_at, v_job.created_at, v_job.completed_at
    FROM public.video_tracker_jobs AS job
    WHERE job.id=v_scope.tracker_job_id;
    IF NOT FOUND THEN
        RETURN aap_labeling_v1._video_tracker_input_reply(
            pg_catalog.jsonb_build_object('input_id',p_input_id,'referenced',false,'retained_until',NULL),NULL);
    END IF;
    v_until := COALESCE(v_job.completed_at,v_job.created_at)+interval '24 hours';
    IF v_job.status IN ('queued','running') THEN
        v_referenced := true;
        v_until := NULL;
    ELSIF v_job.status IN ('pending_review','partially_reviewed')
       AND v_job.staged_result IS NOT NULL AND v_until>pg_catalog.clock_timestamp() THEN
        v_referenced := true;
    ELSIF v_job.status='cancelled' AND v_job.job_kind='tracking'
       AND v_job.staged_result IS NOT NULL AND v_until>pg_catalog.clock_timestamp() THEN
        v_referenced := true;
    ELSE
        v_until := NULL;
    END IF;
    RETURN aap_labeling_v1._video_tracker_input_reply(
        pg_catalog.jsonb_build_object('input_id',p_input_id,'referenced',v_referenced,
            'retained_until',v_until),NULL);
EXCEPTION WHEN OTHERS THEN RETURN aap_labeling_v1._video_tracker_input_reply(NULL,'invalid_response');
END;
$function$
$restore_definition$)
ON CONFLICT (signature) DO NOTHING;
