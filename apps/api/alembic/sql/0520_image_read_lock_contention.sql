CREATE OR REPLACE FUNCTION yoao_labeling_v1.lock_task_original_pointer(
    p_task_id uuid, p_object_key text
)
RETURNS uuid
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO 'pg_catalog', 'pg_temp'
AS $function$
DECLARE
    v_original_id uuid;
    v_wait boolean;
BEGIN
    v_wait := pg_catalog.current_setting('yoao.image_read_lock_wait', true) = 'on'
        AND COALESCE(
            (SELECT setting::bigint FROM pg_catalog.pg_settings WHERE name = 'lock_timeout'),
            0
        ) BETWEEN 1 AND 1000;
    IF v_wait THEN
        SELECT task.original_id INTO v_original_id
        FROM public.tasks AS task
        WHERE task.id = p_task_id AND task.file_path = p_object_key
        FOR SHARE;
    ELSE
        SELECT task.original_id INTO v_original_id
        FROM public.tasks AS task
        WHERE task.id = p_task_id AND task.file_path = p_object_key
        FOR SHARE NOWAIT;
    END IF;
    RETURN v_original_id;
END;
$function$;
-- aap-statement-break
CREATE OR REPLACE FUNCTION yoao_labeling_v1.read_image_task_source(
    p_task_id uuid, p_actor_id uuid, p_lock_source boolean
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO 'pg_catalog', 'pg_temp'
AS $function$
DECLARE
    v_task public.tasks%ROWTYPE;
    v_project_id uuid;
    v_access jsonb;
    v_access_data jsonb;
    v_access_code text;
    v_project_role text;
    v_manager boolean;
    v_batch_status text;
    v_batch_annotator_id uuid;
    v_visible boolean := false;
    v_assigned boolean := false;
    v_data jsonb;
    v_upload_ready boolean;
    v_missing_code text;
    v_wait boolean;
BEGIN
    IF p_task_id IS NULL OR p_lock_source IS NULL THEN
        RETURN yoao_labeling_v1._image_source_reply(NULL, 'invalid_request');
    END IF;
    v_missing_code := CASE
        WHEN p_actor_id IS NULL THEN 'source_missing'
        ELSE 'task_not_visible'
    END;

    IF p_lock_source THEN
        SELECT task.project_id
        INTO v_project_id
        FROM public.tasks AS task
        WHERE task.id = p_task_id;
        IF NOT FOUND THEN
            RETURN yoao_labeling_v1._image_source_reply(NULL, v_missing_code);
        END IF;
        IF p_actor_id IS NOT NULL THEN
            v_access := yoao_workspace_v1.read_media_project_access(
                p_actor_id, v_project_id
            );
            v_access_code := yoao_labeling_v1._image_workspace_failure(v_access);
            IF v_access_code IS NOT NULL THEN
                RETURN yoao_labeling_v1._image_source_reply(NULL, v_access_code);
            END IF;
        END IF;
        v_wait := pg_catalog.current_setting('yoao.image_read_lock_wait', true) = 'on'
            AND COALESCE(
                (SELECT setting::bigint FROM pg_catalog.pg_settings WHERE name = 'lock_timeout'),
                0
            ) BETWEEN 1 AND 1000;
        BEGIN
            IF v_wait THEN
                SELECT task.id, task.project_id, task.dataset_item_id, task.batch_id,
                       task.status, task.file_type, task.file_path, task.file_name,
                       task.created_at, task.assignee_id, task.reviewer_id,
                       task.media_source_generation, task.media_object_identity,
                       task.media_source_drifted, task.thumbnail_path, task.blurhash
                INTO v_task.id, v_task.project_id, v_task.dataset_item_id, v_task.batch_id,
                     v_task.status, v_task.file_type, v_task.file_path, v_task.file_name,
                     v_task.created_at, v_task.assignee_id, v_task.reviewer_id,
                     v_task.media_source_generation, v_task.media_object_identity,
                     v_task.media_source_drifted, v_task.thumbnail_path, v_task.blurhash
                FROM public.tasks AS task
                WHERE task.id = p_task_id
                FOR UPDATE;
            ELSE
                SELECT task.id, task.project_id, task.dataset_item_id, task.batch_id,
                       task.status, task.file_type, task.file_path, task.file_name,
                       task.created_at, task.assignee_id, task.reviewer_id,
                       task.media_source_generation, task.media_object_identity,
                       task.media_source_drifted, task.thumbnail_path, task.blurhash
                INTO v_task.id, v_task.project_id, v_task.dataset_item_id, v_task.batch_id,
                     v_task.status, v_task.file_type, v_task.file_path, v_task.file_name,
                     v_task.created_at, v_task.assignee_id, v_task.reviewer_id,
                     v_task.media_source_generation, v_task.media_object_identity,
                     v_task.media_source_drifted, v_task.thumbnail_path, v_task.blurhash
                FROM public.tasks AS task
                WHERE task.id = p_task_id
                FOR UPDATE NOWAIT;
            END IF;
        EXCEPTION
            WHEN lock_not_available OR serialization_failure OR deadlock_detected THEN
                RETURN yoao_labeling_v1._image_source_reply(NULL, 'source_busy');
        END;
        IF NOT FOUND THEN
            RETURN yoao_labeling_v1._image_source_reply(NULL, v_missing_code);
        END IF;
        IF v_task.project_id IS DISTINCT FROM v_project_id THEN
            RETURN yoao_labeling_v1._image_source_reply(NULL, 'source_changed');
        END IF;
    ELSE
        SELECT task.id, task.project_id, task.dataset_item_id, task.batch_id,
               task.status, task.file_type, task.file_path, task.file_name,
               task.created_at, task.assignee_id, task.reviewer_id,
               task.media_source_generation, task.media_object_identity,
               task.media_source_drifted, task.thumbnail_path, task.blurhash
        INTO v_task.id, v_task.project_id, v_task.dataset_item_id, v_task.batch_id,
             v_task.status, v_task.file_type, v_task.file_path, v_task.file_name,
             v_task.created_at, v_task.assignee_id, v_task.reviewer_id,
             v_task.media_source_generation, v_task.media_object_identity,
             v_task.media_source_drifted, v_task.thumbnail_path, v_task.blurhash
        FROM public.tasks AS task
        WHERE task.id = p_task_id;
        IF NOT FOUND THEN
            RETURN yoao_labeling_v1._image_source_reply(NULL, v_missing_code);
        END IF;
        IF p_actor_id IS NOT NULL THEN
            v_access := yoao_workspace_v1.read_media_project_access(
                p_actor_id, v_task.project_id
            );
            v_access_code := yoao_labeling_v1._image_workspace_failure(v_access);
            IF v_access_code IS NOT NULL THEN
                RETURN yoao_labeling_v1._image_source_reply(NULL, v_access_code);
            END IF;
        END IF;
    END IF;

    IF p_actor_id IS NOT NULL THEN
        v_access_data := v_access -> 'data';
        IF pg_catalog.jsonb_typeof(v_access_data) IS DISTINCT FROM 'object'
           OR (v_access_data - ARRAY[
                'actor_id', 'project_id', 'platform_role', 'project_role',
                'is_manager', 'is_super_admin', 'video_collaboration_enabled',
                'project_name'
           ]) IS DISTINCT FROM '{}'::jsonb
           OR NOT (v_access_data ? 'project_role')
           OR v_access_data ->> 'actor_id' IS DISTINCT FROM p_actor_id::text
           OR v_access_data ->> 'project_id' IS DISTINCT FROM v_task.project_id::text
           OR pg_catalog.jsonb_typeof(v_access_data -> 'platform_role') IS DISTINCT FROM 'string'
           OR pg_catalog.jsonb_typeof(v_access_data -> 'is_manager') IS DISTINCT FROM 'boolean'
           OR pg_catalog.jsonb_typeof(v_access_data -> 'is_super_admin') IS DISTINCT FROM 'boolean'
           OR pg_catalog.jsonb_typeof(v_access_data -> 'video_collaboration_enabled') IS DISTINCT FROM 'boolean'
           OR pg_catalog.jsonb_typeof(v_access_data -> 'project_name') IS DISTINCT FROM 'string'
           OR (
                v_access_data -> 'project_role' IS DISTINCT FROM 'null'::jsonb
                AND pg_catalog.jsonb_typeof(v_access_data -> 'project_role') IS DISTINCT FROM 'string'
           ) THEN
            RETURN yoao_labeling_v1._image_source_reply(NULL, 'invalid_response');
        END IF;
        v_project_role := v_access_data ->> 'project_role';
        v_manager := (v_access_data ->> 'is_manager')::boolean;
        IF v_access_data ->> 'platform_role' NOT IN (
                'super_admin', 'project_admin', 'employee', 'viewer'
           )
           OR (v_manager AND v_access_data -> 'project_role' <> 'null'::jsonb)
           OR (v_manager AND v_access_data ->> 'platform_role' NOT IN (
                'super_admin', 'project_admin'
           ))
           OR (NOT v_manager AND (
                v_project_role IS NULL
                OR v_project_role NOT IN ('annotator', 'reviewer', 'viewer')
           ))
           OR ((v_access_data ->> 'is_super_admin')::boolean
                IS DISTINCT FROM (v_access_data ->> 'platform_role' = 'super_admin')) THEN
            RETURN yoao_labeling_v1._image_source_reply(NULL, 'invalid_response');
        END IF;
        IF v_manager THEN
            v_visible := true;
        ELSIF v_project_role = 'annotator'
           OR v_project_role = 'reviewer'
           OR v_project_role = 'viewer' THEN
            IF v_task.batch_id IS NULL THEN
                v_visible := (v_project_role = 'annotator'
                    AND v_task.assignee_id = p_actor_id)
                    OR (v_project_role = 'reviewer'
                    AND v_task.reviewer_id = p_actor_id);
            ELSE
                SELECT batch.status, batch.annotator_id
                INTO v_batch_status, v_batch_annotator_id
                FROM public.task_batches AS batch
                WHERE batch.id = v_task.batch_id;
                IF FOUND THEN
                    IF v_project_role = 'reviewer' THEN
                        v_visible := v_batch_status IN ('active', 'annotating', 'reviewing');
                    ELSE
                        v_assigned := (
                            v_task.assignee_id IS NOT NULL
                            AND v_task.assignee_id = p_actor_id
                        ) OR (
                            v_task.assignee_id IS NULL
                            AND v_batch_annotator_id = p_actor_id
                        );
                        v_visible := v_batch_status IN ('active', 'annotating', 'rejected');
                        IF v_batch_status = 'draft'
                           AND v_project_role = 'annotator'
                           AND v_assigned
                           AND v_task.status IN ('pending', 'in_progress', 'rejected') THEN
                            v_visible := true;
                        END IF;
                        IF v_batch_status = 'reviewing'
                           AND v_project_role = 'annotator'
                           AND COALESCE(v_task.assignee_id, v_batch_annotator_id) = p_actor_id
                           AND v_task.status IN ('rejected', 'in_progress') THEN
                            v_visible := true;
                        END IF;
                        IF v_batch_status = 'rejected' AND NOT v_assigned THEN
                            v_visible := false;
                        END IF;
                        IF v_task.assignee_id IS NOT NULL
                           AND v_task.assignee_id <> p_actor_id THEN
                            v_visible := false;
                        END IF;
                        IF v_batch_annotator_id IS NOT NULL AND NOT v_assigned THEN
                            v_visible := false;
                        END IF;
                    END IF;
                END IF;
            END IF;
        END IF;
        IF NOT v_visible THEN
            RETURN yoao_labeling_v1._image_source_reply(NULL, 'task_not_visible');
        END IF;
    END IF;

    IF v_task.file_type IS DISTINCT FROM 'image' THEN
        RETURN yoao_labeling_v1._image_source_reply(NULL, 'not_image');
    END IF;
    v_upload_ready := v_task.status IS NOT NULL
        AND v_task.status IS DISTINCT FROM 'uploading';
    IF p_actor_id IS NULL AND NOT v_upload_ready THEN
        RETURN yoao_labeling_v1._image_source_reply(NULL, 'source_not_ready');
    END IF;
    IF v_task.media_source_generation IS NULL OR v_task.media_source_generation <= 0
       OR v_task.media_source_drifted IS NULL
       OR (v_task.media_object_identity IS NOT NULL
           AND NOT yoao_labeling_v1._image_object_identity_valid(v_task.media_object_identity)) THEN
        RETURN yoao_labeling_v1._image_source_reply(NULL, 'invalid_response');
    END IF;

    v_data := pg_catalog.jsonb_build_object(
        'task_id', v_task.id,
        'project_id', v_task.project_id,
        'dataset_item_id', v_task.dataset_item_id,
        'file_type', v_task.file_type,
        'file_path', v_task.file_path,
        'file_name', v_task.file_name,
        'created_at', v_task.created_at,
        'source_generation', v_task.media_source_generation,
        'source_snapshot', yoao_labeling_v1._image_source_snapshot(v_task),
        'object_identity', v_task.media_object_identity,
        'source_drifted', v_task.media_source_drifted,
        'upload_ready', v_upload_ready,
        'thumbnail_path', v_task.thumbnail_path,
        'blurhash', v_task.blurhash,
        'thumbnail_source_generation', CASE
            WHEN v_task.thumbnail_path IS NOT NULL
             AND yoao_labeling_v1._image_thumbnail_key_valid(v_task.thumbnail_path)
             AND v_task.media_object_identity IS NOT NULL
             AND NOT v_task.media_source_drifted
                THEN v_task.media_source_generation
            ELSE NULL
        END
    );
    RETURN yoao_labeling_v1._image_source_reply(v_data, NULL);
END;
$function$;
-- aap-statement-break
CREATE OR REPLACE FUNCTION yoao_labeling_v1.read_image_task_source_share(
    p_task_id uuid, p_actor_id uuid, p_lock_source boolean
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO 'pg_catalog', 'pg_temp'
AS $function$
DECLARE
    v_task public.tasks%ROWTYPE;
    v_project_id uuid;
    v_access jsonb;
    v_access_data jsonb;
    v_access_code text;
    v_project_role text;
    v_manager boolean;
    v_batch_status text;
    v_batch_annotator_id uuid;
    v_visible boolean := false;
    v_assigned boolean := false;
    v_data jsonb;
    v_upload_ready boolean;
    v_missing_code text;
    v_wait boolean;
BEGIN
    IF p_task_id IS NULL OR p_lock_source IS NULL THEN
        RETURN yoao_labeling_v1._image_source_reply(NULL, 'invalid_request');
    END IF;
    v_missing_code := CASE
        WHEN p_actor_id IS NULL THEN 'source_missing'
        ELSE 'task_not_visible'
    END;

    IF p_lock_source THEN
        SELECT task.project_id
        INTO v_project_id
        FROM public.tasks AS task
        WHERE task.id = p_task_id;
        IF NOT FOUND THEN
            RETURN yoao_labeling_v1._image_source_reply(NULL, v_missing_code);
        END IF;
        IF p_actor_id IS NOT NULL THEN
            v_access := yoao_workspace_v1.read_media_project_access(
                p_actor_id, v_project_id
            );
            v_access_code := yoao_labeling_v1._image_workspace_failure(v_access);
            IF v_access_code IS NOT NULL THEN
                RETURN yoao_labeling_v1._image_source_reply(NULL, v_access_code);
            END IF;
        END IF;
        v_wait := pg_catalog.current_setting('yoao.image_read_lock_wait', true) = 'on'
            AND COALESCE(
                (SELECT setting::bigint FROM pg_catalog.pg_settings WHERE name = 'lock_timeout'),
                0
            ) BETWEEN 1 AND 1000;
        BEGIN
            IF v_wait THEN
                SELECT task.id, task.project_id, task.dataset_item_id, task.batch_id,
                       task.status, task.file_type, task.file_path, task.file_name,
                       task.created_at, task.assignee_id, task.reviewer_id,
                       task.media_source_generation, task.media_object_identity,
                       task.media_source_drifted, task.thumbnail_path, task.blurhash
                INTO v_task.id, v_task.project_id, v_task.dataset_item_id, v_task.batch_id,
                     v_task.status, v_task.file_type, v_task.file_path, v_task.file_name,
                     v_task.created_at, v_task.assignee_id, v_task.reviewer_id,
                     v_task.media_source_generation, v_task.media_object_identity,
                     v_task.media_source_drifted, v_task.thumbnail_path, v_task.blurhash
                FROM public.tasks AS task
                WHERE task.id = p_task_id
                FOR SHARE;
            ELSE
                SELECT task.id, task.project_id, task.dataset_item_id, task.batch_id,
                       task.status, task.file_type, task.file_path, task.file_name,
                       task.created_at, task.assignee_id, task.reviewer_id,
                       task.media_source_generation, task.media_object_identity,
                       task.media_source_drifted, task.thumbnail_path, task.blurhash
                INTO v_task.id, v_task.project_id, v_task.dataset_item_id, v_task.batch_id,
                     v_task.status, v_task.file_type, v_task.file_path, v_task.file_name,
                     v_task.created_at, v_task.assignee_id, v_task.reviewer_id,
                     v_task.media_source_generation, v_task.media_object_identity,
                     v_task.media_source_drifted, v_task.thumbnail_path, v_task.blurhash
                FROM public.tasks AS task
                WHERE task.id = p_task_id
                FOR SHARE NOWAIT;
            END IF;
        EXCEPTION
            WHEN lock_not_available OR serialization_failure OR deadlock_detected THEN
                RETURN yoao_labeling_v1._image_source_reply(NULL, 'source_busy');
        END;
        IF NOT FOUND THEN
            RETURN yoao_labeling_v1._image_source_reply(NULL, v_missing_code);
        END IF;
        IF v_task.project_id IS DISTINCT FROM v_project_id THEN
            RETURN yoao_labeling_v1._image_source_reply(NULL, 'source_changed');
        END IF;
    ELSE
        SELECT task.id, task.project_id, task.dataset_item_id, task.batch_id,
               task.status, task.file_type, task.file_path, task.file_name,
               task.created_at, task.assignee_id, task.reviewer_id,
               task.media_source_generation, task.media_object_identity,
               task.media_source_drifted, task.thumbnail_path, task.blurhash
        INTO v_task.id, v_task.project_id, v_task.dataset_item_id, v_task.batch_id,
             v_task.status, v_task.file_type, v_task.file_path, v_task.file_name,
             v_task.created_at, v_task.assignee_id, v_task.reviewer_id,
             v_task.media_source_generation, v_task.media_object_identity,
             v_task.media_source_drifted, v_task.thumbnail_path, v_task.blurhash
        FROM public.tasks AS task
        WHERE task.id = p_task_id;
        IF NOT FOUND THEN
            RETURN yoao_labeling_v1._image_source_reply(NULL, v_missing_code);
        END IF;
        IF p_actor_id IS NOT NULL THEN
            v_access := yoao_workspace_v1.read_media_project_access(
                p_actor_id, v_task.project_id
            );
            v_access_code := yoao_labeling_v1._image_workspace_failure(v_access);
            IF v_access_code IS NOT NULL THEN
                RETURN yoao_labeling_v1._image_source_reply(NULL, v_access_code);
            END IF;
        END IF;
    END IF;

    IF p_actor_id IS NOT NULL THEN
        v_access_data := v_access -> 'data';
        IF pg_catalog.jsonb_typeof(v_access_data) IS DISTINCT FROM 'object'
           OR (v_access_data - ARRAY[
                'actor_id', 'project_id', 'platform_role', 'project_role',
                'is_manager', 'is_super_admin', 'video_collaboration_enabled',
                'project_name'
           ]) IS DISTINCT FROM '{}'::jsonb
           OR NOT (v_access_data ? 'project_role')
           OR v_access_data ->> 'actor_id' IS DISTINCT FROM p_actor_id::text
           OR v_access_data ->> 'project_id' IS DISTINCT FROM v_task.project_id::text
           OR pg_catalog.jsonb_typeof(v_access_data -> 'platform_role') IS DISTINCT FROM 'string'
           OR pg_catalog.jsonb_typeof(v_access_data -> 'is_manager') IS DISTINCT FROM 'boolean'
           OR pg_catalog.jsonb_typeof(v_access_data -> 'is_super_admin') IS DISTINCT FROM 'boolean'
           OR pg_catalog.jsonb_typeof(v_access_data -> 'video_collaboration_enabled') IS DISTINCT FROM 'boolean'
           OR pg_catalog.jsonb_typeof(v_access_data -> 'project_name') IS DISTINCT FROM 'string'
           OR (
                v_access_data -> 'project_role' IS DISTINCT FROM 'null'::jsonb
                AND pg_catalog.jsonb_typeof(v_access_data -> 'project_role') IS DISTINCT FROM 'string'
           ) THEN
            RETURN yoao_labeling_v1._image_source_reply(NULL, 'invalid_response');
        END IF;
        v_project_role := v_access_data ->> 'project_role';
        v_manager := (v_access_data ->> 'is_manager')::boolean;
        IF v_access_data ->> 'platform_role' NOT IN (
                'super_admin', 'project_admin', 'employee', 'viewer'
           )
           OR (v_manager AND v_access_data -> 'project_role' <> 'null'::jsonb)
           OR (v_manager AND v_access_data ->> 'platform_role' NOT IN (
                'super_admin', 'project_admin'
           ))
           OR (NOT v_manager AND (
                v_project_role IS NULL
                OR v_project_role NOT IN ('annotator', 'reviewer', 'viewer')
           ))
           OR ((v_access_data ->> 'is_super_admin')::boolean
                IS DISTINCT FROM (v_access_data ->> 'platform_role' = 'super_admin')) THEN
            RETURN yoao_labeling_v1._image_source_reply(NULL, 'invalid_response');
        END IF;
        IF v_manager THEN
            v_visible := true;
        ELSIF v_project_role = 'annotator'
           OR v_project_role = 'reviewer'
           OR v_project_role = 'viewer' THEN
            IF v_task.batch_id IS NULL THEN
                v_visible := (v_project_role = 'annotator'
                    AND v_task.assignee_id = p_actor_id)
                    OR (v_project_role = 'reviewer'
                    AND v_task.reviewer_id = p_actor_id);
            ELSE
                SELECT batch.status, batch.annotator_id
                INTO v_batch_status, v_batch_annotator_id
                FROM public.task_batches AS batch
                WHERE batch.id = v_task.batch_id;
                IF FOUND THEN
                    IF v_project_role = 'reviewer' THEN
                        v_visible := v_batch_status IN ('active', 'annotating', 'reviewing');
                    ELSE
                        v_assigned := (
                            v_task.assignee_id IS NOT NULL
                            AND v_task.assignee_id = p_actor_id
                        ) OR (
                            v_task.assignee_id IS NULL
                            AND v_batch_annotator_id = p_actor_id
                        );
                        v_visible := v_batch_status IN ('active', 'annotating', 'rejected');
                        IF v_batch_status = 'draft'
                           AND v_project_role = 'annotator'
                           AND v_assigned
                           AND v_task.status IN ('pending', 'in_progress', 'rejected') THEN
                            v_visible := true;
                        END IF;
                        IF v_batch_status = 'reviewing'
                           AND v_project_role = 'annotator'
                           AND COALESCE(v_task.assignee_id, v_batch_annotator_id) = p_actor_id
                           AND v_task.status IN ('rejected', 'in_progress') THEN
                            v_visible := true;
                        END IF;
                        IF v_batch_status = 'rejected' AND NOT v_assigned THEN
                            v_visible := false;
                        END IF;
                        IF v_task.assignee_id IS NOT NULL
                           AND v_task.assignee_id <> p_actor_id THEN
                            v_visible := false;
                        END IF;
                        IF v_batch_annotator_id IS NOT NULL AND NOT v_assigned THEN
                            v_visible := false;
                        END IF;
                    END IF;
                END IF;
            END IF;
        END IF;
        IF NOT v_visible THEN
            RETURN yoao_labeling_v1._image_source_reply(NULL, 'task_not_visible');
        END IF;
    END IF;

    IF v_task.file_type IS DISTINCT FROM 'image' THEN
        RETURN yoao_labeling_v1._image_source_reply(NULL, 'not_image');
    END IF;
    v_upload_ready := v_task.status IS NOT NULL
        AND v_task.status IS DISTINCT FROM 'uploading';
    IF p_actor_id IS NULL AND NOT v_upload_ready THEN
        RETURN yoao_labeling_v1._image_source_reply(NULL, 'source_not_ready');
    END IF;
    IF v_task.media_source_generation IS NULL OR v_task.media_source_generation <= 0
       OR v_task.media_source_drifted IS NULL
       OR (v_task.media_object_identity IS NOT NULL
           AND NOT yoao_labeling_v1._image_object_identity_valid(v_task.media_object_identity)) THEN
        RETURN yoao_labeling_v1._image_source_reply(NULL, 'invalid_response');
    END IF;

    v_data := pg_catalog.jsonb_build_object(
        'task_id', v_task.id,
        'project_id', v_task.project_id,
        'dataset_item_id', v_task.dataset_item_id,
        'file_type', v_task.file_type,
        'file_path', v_task.file_path,
        'file_name', v_task.file_name,
        'created_at', v_task.created_at,
        'source_generation', v_task.media_source_generation,
        'source_snapshot', yoao_labeling_v1._image_source_snapshot(v_task),
        'object_identity', v_task.media_object_identity,
        'source_drifted', v_task.media_source_drifted,
        'upload_ready', v_upload_ready,
        'thumbnail_path', v_task.thumbnail_path,
        'blurhash', v_task.blurhash,
        'thumbnail_source_generation', CASE
            WHEN v_task.thumbnail_path IS NOT NULL
             AND yoao_labeling_v1._image_thumbnail_key_valid(v_task.thumbnail_path)
             AND v_task.media_object_identity IS NOT NULL
             AND NOT v_task.media_source_drifted
                THEN v_task.media_source_generation
            ELSE NULL
        END
    );
    RETURN yoao_labeling_v1._image_source_reply(v_data, NULL);
END;
$function$;
-- aap-statement-break
CREATE OR REPLACE FUNCTION yoao_labeling_v1.observe_image_task_source(
    p_task_id uuid, p_expected_snapshot text, p_identity jsonb
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO 'pg_catalog', 'pg_temp'
AS $function$
DECLARE
    v_task public.tasks%ROWTYPE;
    v_current_snapshot text;
    v_drift boolean;
    v_identity jsonb;
    v_wait boolean;
BEGIN
    IF p_task_id IS NULL
       OR p_expected_snapshot IS NULL
       OR p_expected_snapshot !~ '^[0-9a-f]{64}$'
       OR NOT yoao_labeling_v1._image_object_identity_valid(p_identity) THEN
        RETURN yoao_labeling_v1._image_source_reply(NULL, 'invalid_request');
    END IF;
    v_identity := pg_catalog.jsonb_build_object(
        'etag', p_identity -> 'etag',
        'byte_size', p_identity -> 'byte_size',
        'version_id', COALESCE(p_identity -> 'version_id', 'null'::jsonb)
    );
    SELECT task.id, task.project_id, task.dataset_item_id, task.batch_id,
           task.status, task.file_type, task.file_path, task.file_name,
           task.created_at, task.assignee_id, task.reviewer_id,
           task.media_source_generation, task.media_object_identity,
           task.media_source_drifted, task.thumbnail_path, task.blurhash
    INTO v_task.id, v_task.project_id, v_task.dataset_item_id, v_task.batch_id,
         v_task.status, v_task.file_type, v_task.file_path, v_task.file_name,
         v_task.created_at, v_task.assignee_id, v_task.reviewer_id,
         v_task.media_source_generation, v_task.media_object_identity,
         v_task.media_source_drifted, v_task.thumbnail_path, v_task.blurhash
    FROM public.tasks AS task
    WHERE task.id = p_task_id;
    IF NOT FOUND THEN
        RETURN yoao_labeling_v1._image_source_reply(NULL, 'source_missing');
    END IF;
    IF v_task.file_type IS DISTINCT FROM 'image'
       OR v_task.dataset_item_id IS NOT NULL THEN
        RETURN yoao_labeling_v1._image_source_reply(NULL, 'source_changed');
    END IF;
    IF v_task.status IS NULL OR v_task.status = 'uploading' THEN
        RETURN yoao_labeling_v1._image_source_reply(NULL, 'source_not_ready');
    END IF;
    v_current_snapshot := yoao_labeling_v1._image_source_snapshot(v_task);
    IF v_current_snapshot IS DISTINCT FROM p_expected_snapshot THEN
        RETURN yoao_labeling_v1._image_source_reply(NULL, 'source_changed');
    END IF;
    IF v_task.media_source_drifted
       OR v_task.media_object_identity = v_identity THEN
        RETURN yoao_labeling_v1._image_source_reply(
            pg_catalog.jsonb_build_object(
                'task_id', v_task.id,
                'project_id', v_task.project_id,
                'dataset_item_id', v_task.dataset_item_id,
                'source_generation', v_task.media_source_generation,
                'source_snapshot', v_current_snapshot,
                'object_identity', v_task.media_object_identity,
                'source_drifted', v_task.media_source_drifted
            ), NULL
        );
    END IF;

    v_wait := pg_catalog.current_setting('yoao.image_read_lock_wait', true) = 'on'
        AND COALESCE(
            (SELECT setting::bigint FROM pg_catalog.pg_settings WHERE name = 'lock_timeout'),
            0
        ) BETWEEN 1 AND 1000;
    BEGIN
        IF v_wait THEN
            SELECT task.id, task.project_id, task.dataset_item_id, task.batch_id,
                   task.status, task.file_type, task.file_path, task.file_name,
                   task.created_at, task.assignee_id, task.reviewer_id,
                   task.media_source_generation, task.media_object_identity,
                   task.media_source_drifted, task.thumbnail_path, task.blurhash
            INTO v_task.id, v_task.project_id, v_task.dataset_item_id, v_task.batch_id,
                 v_task.status, v_task.file_type, v_task.file_path, v_task.file_name,
                 v_task.created_at, v_task.assignee_id, v_task.reviewer_id,
                 v_task.media_source_generation, v_task.media_object_identity,
                 v_task.media_source_drifted, v_task.thumbnail_path, v_task.blurhash
            FROM public.tasks AS task
            WHERE task.id = p_task_id
            FOR UPDATE;
        ELSE
            SELECT task.id, task.project_id, task.dataset_item_id, task.batch_id,
                   task.status, task.file_type, task.file_path, task.file_name,
                   task.created_at, task.assignee_id, task.reviewer_id,
                   task.media_source_generation, task.media_object_identity,
                   task.media_source_drifted, task.thumbnail_path, task.blurhash
            INTO v_task.id, v_task.project_id, v_task.dataset_item_id, v_task.batch_id,
                 v_task.status, v_task.file_type, v_task.file_path, v_task.file_name,
                 v_task.created_at, v_task.assignee_id, v_task.reviewer_id,
                 v_task.media_source_generation, v_task.media_object_identity,
                 v_task.media_source_drifted, v_task.thumbnail_path, v_task.blurhash
            FROM public.tasks AS task
            WHERE task.id = p_task_id
            FOR UPDATE NOWAIT;
        END IF;
    EXCEPTION
        WHEN lock_not_available OR serialization_failure OR deadlock_detected THEN
            RETURN yoao_labeling_v1._image_source_reply(NULL, 'source_busy');
    END;
    IF NOT FOUND THEN
        RETURN yoao_labeling_v1._image_source_reply(NULL, 'source_missing');
    END IF;
    IF v_task.file_type IS DISTINCT FROM 'image'
       OR v_task.dataset_item_id IS NOT NULL
       OR v_task.status IS NULL OR v_task.status = 'uploading'
       OR yoao_labeling_v1._image_source_snapshot(v_task) IS DISTINCT FROM p_expected_snapshot THEN
        RETURN yoao_labeling_v1._image_source_reply(NULL, 'source_changed');
    END IF;
    IF v_task.media_source_drifted THEN
        RETURN yoao_labeling_v1._image_source_reply(
            pg_catalog.jsonb_build_object(
                'task_id', v_task.id,
                'project_id', v_task.project_id,
                'dataset_item_id', v_task.dataset_item_id,
                'source_generation', v_task.media_source_generation,
                'source_snapshot', yoao_labeling_v1._image_source_snapshot(v_task),
                'object_identity', v_task.media_object_identity,
                'source_drifted', true
            ), NULL
        );
    END IF;
    v_drift := v_task.media_object_identity IS NOT NULL
        AND v_task.media_object_identity IS DISTINCT FROM v_identity;
    IF v_drift THEN
        IF v_task.media_source_generation = 9223372036854775807 THEN
            RAISE EXCEPTION USING
                ERRCODE = '22003',
                MESSAGE = 'image Task source generation exhausted';
        END IF;
        UPDATE public.tasks AS task
        SET media_source_generation = v_task.media_source_generation + 1,
            media_object_identity = v_identity,
            media_source_drifted = true,
            thumbnail_path = NULL,
            blurhash = NULL,
            updated_at = pg_catalog.clock_timestamp()
        WHERE task.id = p_task_id
        RETURNING task.id, task.project_id, task.dataset_item_id, task.batch_id,
                  task.status, task.file_type, task.file_path, task.file_name,
                  task.created_at, task.assignee_id, task.reviewer_id,
                  task.media_source_generation, task.media_object_identity,
                  task.media_source_drifted, task.thumbnail_path, task.blurhash
        INTO v_task.id, v_task.project_id, v_task.dataset_item_id, v_task.batch_id,
             v_task.status, v_task.file_type, v_task.file_path, v_task.file_name,
             v_task.created_at, v_task.assignee_id, v_task.reviewer_id,
             v_task.media_source_generation, v_task.media_object_identity,
             v_task.media_source_drifted, v_task.thumbnail_path, v_task.blurhash;
    ELSIF v_task.media_object_identity IS NULL THEN
        UPDATE public.tasks AS task
        SET media_object_identity = v_identity,
            updated_at = pg_catalog.clock_timestamp()
        WHERE task.id = p_task_id
        RETURNING task.id, task.project_id, task.dataset_item_id, task.batch_id,
                  task.status, task.file_type, task.file_path, task.file_name,
                  task.created_at, task.assignee_id, task.reviewer_id,
                  task.media_source_generation, task.media_object_identity,
                  task.media_source_drifted, task.thumbnail_path, task.blurhash
        INTO v_task.id, v_task.project_id, v_task.dataset_item_id, v_task.batch_id,
             v_task.status, v_task.file_type, v_task.file_path, v_task.file_name,
             v_task.created_at, v_task.assignee_id, v_task.reviewer_id,
             v_task.media_source_generation, v_task.media_object_identity,
             v_task.media_source_drifted, v_task.thumbnail_path, v_task.blurhash;
    END IF;
    RETURN yoao_labeling_v1._image_source_reply(
        pg_catalog.jsonb_build_object(
            'task_id', v_task.id,
            'project_id', v_task.project_id,
            'dataset_item_id', v_task.dataset_item_id,
            'source_generation', v_task.media_source_generation,
            'source_snapshot', yoao_labeling_v1._image_source_snapshot(v_task),
            'object_identity', v_task.media_object_identity,
            'source_drifted', v_task.media_source_drifted
        ), NULL
    );
END;
$function$;
-- aap-statement-break
CREATE OR REPLACE FUNCTION yoao_assets_v1._image_labeling_task_share(
    p_task_id uuid, p_actor_id uuid, p_lock_source boolean
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO 'pg_catalog', 'pg_temp'
AS $function$
DECLARE
    v_reply jsonb;
    v_data jsonb;
    v_project_id uuid;
    v_workspace jsonb;
    v_workspace_data jsonb;
BEGIN
    v_reply := yoao_labeling_v1.read_image_task_source_share(
        p_task_id, p_actor_id,
        CASE WHEN p_actor_id IS NOT NULL AND p_lock_source THEN false ELSE p_lock_source END
    );
    IF v_reply IS NULL
       OR v_reply ->> 'schema' IS DISTINCT FROM 'aap-labeling-image-source/v1'
       OR pg_catalog.jsonb_typeof(v_reply -> 'ok') IS DISTINCT FROM 'boolean' THEN
        RETURN yoao_assets_v1._image_reply(NULL, 'invalid_response');
    END IF;
    IF v_reply -> 'ok' IS DISTINCT FROM 'true'::jsonb THEN
        CASE v_reply #>> '{error,code}'
            WHEN 'account_not_active' THEN RETURN yoao_assets_v1._image_reply(NULL, 'account_not_active');
            WHEN 'account_busy' THEN RETURN yoao_assets_v1._image_reply(NULL, 'account_busy');
            WHEN 'task_not_visible' THEN RETURN yoao_assets_v1._image_reply(NULL, 'task_not_visible');
            WHEN 'source_missing' THEN RETURN yoao_assets_v1._image_reply(NULL, 'source_missing');
            WHEN 'source_busy' THEN RETURN yoao_assets_v1._image_reply(NULL, 'source_busy');
            WHEN 'source_changed' THEN RETURN yoao_assets_v1._image_reply(NULL, 'source_changed');
            WHEN 'source_not_ready' THEN RETURN yoao_assets_v1._image_reply(NULL, 'source_not_ready');
            WHEN 'not_image' THEN RETURN yoao_assets_v1._image_reply(NULL, 'not_image');
            WHEN 'invalid_account_role' THEN RETURN yoao_assets_v1._image_reply(NULL, 'invalid_account_role');
            ELSE RETURN yoao_assets_v1._image_reply(NULL, 'invalid_response');
        END CASE;
    END IF;
    v_data := v_reply -> 'data';
    IF yoao_assets_v1._image_task_source_json(v_data) IS NULL THEN
        RETURN yoao_assets_v1._image_reply(NULL, 'invalid_response');
    END IF;
    IF p_actor_id IS NOT NULL AND p_lock_source THEN
        IF pg_catalog.jsonb_typeof(v_data -> 'project_id') IS DISTINCT FROM 'string' THEN
            RETURN yoao_assets_v1._image_reply(NULL, 'invalid_response');
        END IF;
        BEGIN
            v_project_id := (v_data ->> 'project_id')::uuid;
        EXCEPTION WHEN invalid_text_representation THEN
            RETURN yoao_assets_v1._image_reply(NULL, 'invalid_response');
        END;
        v_workspace := yoao_workspace_v1.lock_media_project_access(
            p_actor_id, v_project_id
        );
        IF v_workspace IS NULL
           OR v_workspace ->> 'schema' IS DISTINCT FROM 'aap-workspace-media-access/v1'
           OR pg_catalog.jsonb_typeof(v_workspace -> 'ok') IS DISTINCT FROM 'boolean' THEN
            RETURN yoao_assets_v1._image_reply(NULL, 'invalid_response');
        END IF;
        IF v_workspace -> 'ok' IS DISTINCT FROM 'true'::jsonb THEN
            CASE v_workspace #>> '{error,code}'
                WHEN 'account_not_active' THEN RETURN yoao_assets_v1._image_reply(NULL, 'account_not_active');
                WHEN 'account_busy' THEN RETURN yoao_assets_v1._image_reply(NULL, 'account_busy');
                WHEN 'task_busy' THEN RETURN yoao_assets_v1._image_reply(NULL, 'source_busy');
                WHEN 'project_missing' THEN RETURN yoao_assets_v1._image_reply(NULL, 'task_not_visible');
                WHEN 'permission_denied' THEN RETURN yoao_assets_v1._image_reply(NULL, 'task_not_visible');
                WHEN 'invalid_account_role' THEN RETURN yoao_assets_v1._image_reply(NULL, 'invalid_account_role');
                ELSE RETURN yoao_assets_v1._image_reply(NULL, 'invalid_response');
            END CASE;
        END IF;
        v_workspace_data := v_workspace -> 'data';
        IF pg_catalog.jsonb_typeof(v_workspace_data) IS DISTINCT FROM 'object'
           OR v_workspace_data ->> 'actor_id' IS DISTINCT FROM p_actor_id::text
           OR v_workspace_data ->> 'project_id' IS DISTINCT FROM v_project_id::text
           OR pg_catalog.jsonb_typeof(v_workspace_data -> 'platform_role') IS DISTINCT FROM 'string'
           OR pg_catalog.jsonb_typeof(v_workspace_data -> 'is_manager') IS DISTINCT FROM 'boolean'
           OR (v_workspace_data -> 'project_role' <> 'null'::jsonb
               AND pg_catalog.jsonb_typeof(v_workspace_data -> 'project_role') IS DISTINCT FROM 'string') THEN
            RETURN yoao_assets_v1._image_reply(NULL, 'invalid_response');
        END IF;
        v_reply := yoao_labeling_v1.read_image_task_source_share(p_task_id, p_actor_id, true);
        IF v_reply IS NULL
           OR v_reply ->> 'schema' IS DISTINCT FROM 'aap-labeling-image-source/v1'
           OR pg_catalog.jsonb_typeof(v_reply -> 'ok') IS DISTINCT FROM 'boolean' THEN
            RETURN yoao_assets_v1._image_reply(NULL, 'invalid_response');
        END IF;
        IF v_reply -> 'ok' IS DISTINCT FROM 'true'::jsonb THEN
            CASE v_reply #>> '{error,code}'
                WHEN 'account_not_active' THEN RETURN yoao_assets_v1._image_reply(NULL, 'account_not_active');
                WHEN 'account_busy' THEN RETURN yoao_assets_v1._image_reply(NULL, 'account_busy');
                WHEN 'task_not_visible' THEN RETURN yoao_assets_v1._image_reply(NULL, 'task_not_visible');
                WHEN 'source_missing' THEN RETURN yoao_assets_v1._image_reply(NULL, 'source_missing');
                WHEN 'source_busy' THEN RETURN yoao_assets_v1._image_reply(NULL, 'source_busy');
                WHEN 'source_changed' THEN RETURN yoao_assets_v1._image_reply(NULL, 'source_changed');
                WHEN 'source_not_ready' THEN RETURN yoao_assets_v1._image_reply(NULL, 'source_not_ready');
                WHEN 'not_image' THEN RETURN yoao_assets_v1._image_reply(NULL, 'not_image');
                WHEN 'invalid_account_role' THEN RETURN yoao_assets_v1._image_reply(NULL, 'invalid_account_role');
                ELSE RETURN yoao_assets_v1._image_reply(NULL, 'invalid_response');
            END CASE;
        END IF;
        v_data := v_reply -> 'data';
        IF v_data ->> 'project_id' IS DISTINCT FROM v_project_id::text
           OR yoao_assets_v1._image_task_source_json(v_data) IS NULL THEN
            RETURN yoao_assets_v1._image_reply(NULL, 'source_changed');
        END IF;
    END IF;
    RETURN yoao_assets_v1._image_reply(v_data, NULL);
END;
$function$;
-- aap-statement-break
CREATE OR REPLACE FUNCTION yoao_assets_v1._image_owner_source_share(
    p_actor_id uuid, p_task_id uuid, p_dataset_item_id uuid, p_lock_source boolean
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO 'pg_catalog', 'pg_temp'
AS $function$
DECLARE
    v_actor jsonb;
    v_task_reply jsonb;
    v_task_data jsonb;
    v_item public.dataset_items%ROWTYPE;
    v_source jsonb;
BEGIN
    IF ((p_task_id IS NULL) = (p_dataset_item_id IS NULL))
       OR p_lock_source IS NULL THEN
        RETURN yoao_assets_v1._image_reply(NULL, 'invalid_request');
    END IF;
    IF p_actor_id IS NOT NULL THEN
        v_actor := yoao_assets_v1._image_actor(p_actor_id, p_lock_source);
        IF v_actor -> 'ok' IS DISTINCT FROM 'true'::jsonb THEN RETURN v_actor; END IF;
    END IF;
    IF p_task_id IS NOT NULL THEN
        v_task_reply := yoao_assets_v1._image_labeling_task_share(
            p_task_id, p_actor_id, p_lock_source
        );
        IF v_task_reply -> 'ok' IS DISTINCT FROM 'true'::jsonb THEN
            RETURN v_task_reply;
        END IF;
        v_task_data := v_task_reply -> 'data';
        IF v_task_data -> 'dataset_item_id' = 'null'::jsonb THEN
            v_source := yoao_assets_v1._image_task_source_json(v_task_data);
            IF v_source IS NULL THEN RETURN yoao_assets_v1._image_reply(NULL, 'invalid_response'); END IF;
            RETURN yoao_assets_v1._image_reply(v_source, NULL);
        END IF;
        BEGIN
            IF p_lock_source THEN
                SELECT item.* INTO v_item
                FROM public.dataset_items AS item
                WHERE item.id = (v_task_data ->> 'dataset_item_id')::uuid
                FOR SHARE NOWAIT;
            ELSE
                SELECT item.* INTO v_item
                FROM public.dataset_items AS item
                WHERE item.id = (v_task_data ->> 'dataset_item_id')::uuid;
            END IF;
        EXCEPTION WHEN lock_not_available OR serialization_failure OR deadlock_detected THEN
            RETURN yoao_assets_v1._image_reply(NULL, 'source_busy');
        WHEN invalid_text_representation THEN
            RETURN yoao_assets_v1._image_reply(NULL, 'invalid_response');
        END;
        IF NOT FOUND THEN RETURN yoao_assets_v1._image_reply(NULL, 'source_missing'); END IF;
        IF v_item.file_type IS DISTINCT FROM 'image' THEN
            RETURN yoao_assets_v1._image_reply(NULL, 'not_image');
        END IF;
        IF v_item.media_source_generation IS NULL OR v_item.media_source_generation <= 0
           OR v_item.media_source_drifted IS NULL
           OR (v_item.media_object_identity IS NOT NULL
               AND NOT yoao_assets_v1._media_object_identity_valid(v_item.media_object_identity)) THEN
            RETURN yoao_assets_v1._image_reply(NULL, 'invalid_response');
        END IF;
        v_source := yoao_assets_v1._image_item_source_json(
            v_item, (v_task_data ->> 'task_id')::uuid,
            CASE WHEN v_task_data -> 'project_id' = 'null'::jsonb
                THEN NULL ELSE (v_task_data ->> 'project_id')::uuid END
        );
        IF pg_catalog.jsonb_typeof(v_source) IS DISTINCT FROM 'object'
           OR v_source ->> 'owner' IS NULL
           OR v_source #>> '{owner,kind}' IS DISTINCT FROM 'dataset_item'
           OR v_source #>> '{owner,id}' IS DISTINCT FROM v_item.id::text
           OR v_source ->> 'task_id' IS DISTINCT FROM p_task_id::text
           OR v_source ->> 'file_type' IS DISTINCT FROM 'image' THEN
            RETURN yoao_assets_v1._image_reply(NULL, 'invalid_response');
        END IF;
        RETURN yoao_assets_v1._image_reply(v_source, NULL);
    END IF;
    BEGIN
        IF p_lock_source THEN
            SELECT item.* INTO v_item FROM public.dataset_items AS item
            WHERE item.id = p_dataset_item_id FOR SHARE NOWAIT;
        ELSE
            SELECT item.* INTO v_item FROM public.dataset_items AS item
            WHERE item.id = p_dataset_item_id;
        END IF;
    EXCEPTION WHEN lock_not_available OR serialization_failure OR deadlock_detected THEN
        RETURN yoao_assets_v1._image_reply(NULL, 'source_busy');
    END;
    IF NOT FOUND THEN RETURN yoao_assets_v1._image_reply(NULL, 'source_missing'); END IF;
    IF v_item.file_type IS DISTINCT FROM 'image' THEN
        RETURN yoao_assets_v1._image_reply(NULL, 'not_image');
    END IF;
    IF v_item.media_source_generation IS NULL OR v_item.media_source_generation <= 0
       OR v_item.media_source_drifted IS NULL
       OR (v_item.media_object_identity IS NOT NULL
           AND NOT yoao_assets_v1._media_object_identity_valid(v_item.media_object_identity)) THEN
        RETURN yoao_assets_v1._image_reply(NULL, 'invalid_response');
    END IF;
    v_source := yoao_assets_v1._image_item_source_json(v_item);
    RETURN yoao_assets_v1._image_reply(v_source, NULL);
END;
$function$;
-- aap-statement-break
CREATE OR REPLACE FUNCTION yoao_assets_v1._image_owner_source(
    p_actor_id uuid, p_task_id uuid, p_dataset_item_id uuid, p_lock_source boolean
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO 'pg_catalog', 'pg_temp'
AS $function$
DECLARE
    v_actor jsonb;
    v_task_reply jsonb;
    v_task_data jsonb;
    v_item public.dataset_items%ROWTYPE;
    v_source jsonb;
    v_wait boolean;
BEGIN
    IF ((p_task_id IS NULL) = (p_dataset_item_id IS NULL))
       OR p_lock_source IS NULL THEN
        RETURN yoao_assets_v1._image_reply(NULL, 'invalid_request');
    END IF;
    IF p_actor_id IS NOT NULL THEN
        v_actor := yoao_assets_v1._image_actor(p_actor_id, p_lock_source);
        IF v_actor -> 'ok' IS DISTINCT FROM 'true'::jsonb THEN RETURN v_actor; END IF;
    END IF;
    v_wait := p_lock_source
        AND pg_catalog.current_setting('yoao.image_read_lock_wait', true) = 'on'
        AND COALESCE(
            (SELECT setting::bigint FROM pg_catalog.pg_settings WHERE name = 'lock_timeout'),
            0
        ) BETWEEN 1 AND 1000;
    IF p_task_id IS NOT NULL THEN
        v_task_reply := yoao_assets_v1._image_labeling_task(
            p_task_id, p_actor_id, p_lock_source
        );
        IF v_task_reply -> 'ok' IS DISTINCT FROM 'true'::jsonb THEN
            RETURN v_task_reply;
        END IF;
        v_task_data := v_task_reply -> 'data';
        IF v_task_data -> 'dataset_item_id' = 'null'::jsonb THEN
            v_source := yoao_assets_v1._image_task_source_json(v_task_data);
            IF v_source IS NULL THEN RETURN yoao_assets_v1._image_reply(NULL, 'invalid_response'); END IF;
            RETURN yoao_assets_v1._image_reply(v_source, NULL);
        END IF;
        BEGIN
            IF p_lock_source AND v_wait THEN
                SELECT item.* INTO v_item
                FROM public.dataset_items AS item
                WHERE item.id = (v_task_data ->> 'dataset_item_id')::uuid
                FOR UPDATE;
            ELSIF p_lock_source THEN
                SELECT item.* INTO v_item
                FROM public.dataset_items AS item
                WHERE item.id = (v_task_data ->> 'dataset_item_id')::uuid
                FOR UPDATE NOWAIT;
            ELSE
                SELECT item.* INTO v_item
                FROM public.dataset_items AS item
                WHERE item.id = (v_task_data ->> 'dataset_item_id')::uuid;
            END IF;
        EXCEPTION WHEN lock_not_available OR serialization_failure OR deadlock_detected THEN
            RETURN yoao_assets_v1._image_reply(NULL, 'source_busy');
        WHEN invalid_text_representation THEN
            RETURN yoao_assets_v1._image_reply(NULL, 'invalid_response');
        END;
        IF NOT FOUND THEN RETURN yoao_assets_v1._image_reply(NULL, 'source_missing'); END IF;
        IF v_item.file_type IS DISTINCT FROM 'image' THEN
            RETURN yoao_assets_v1._image_reply(NULL, 'not_image');
        END IF;
        IF v_item.media_source_generation IS NULL OR v_item.media_source_generation <= 0
           OR v_item.media_source_drifted IS NULL
           OR (v_item.media_object_identity IS NOT NULL
               AND NOT yoao_assets_v1._media_object_identity_valid(v_item.media_object_identity)) THEN
            RETURN yoao_assets_v1._image_reply(NULL, 'invalid_response');
        END IF;
        v_source := yoao_assets_v1._image_item_source_json(
            v_item, (v_task_data ->> 'task_id')::uuid,
            CASE WHEN v_task_data -> 'project_id' = 'null'::jsonb
                THEN NULL ELSE (v_task_data ->> 'project_id')::uuid END
        );
        IF pg_catalog.jsonb_typeof(v_source) IS DISTINCT FROM 'object'
           OR v_source ->> 'owner' IS NULL
           OR v_source #>> '{owner,kind}' IS DISTINCT FROM 'dataset_item'
           OR v_source #>> '{owner,id}' IS DISTINCT FROM v_item.id::text
           OR v_source ->> 'task_id' IS DISTINCT FROM p_task_id::text
           OR v_source ->> 'file_type' IS DISTINCT FROM 'image' THEN
            RETURN yoao_assets_v1._image_reply(NULL, 'invalid_response');
        END IF;
        RETURN yoao_assets_v1._image_reply(v_source, NULL);
    END IF;
    BEGIN
        IF p_lock_source AND v_wait THEN
            SELECT item.* INTO v_item FROM public.dataset_items AS item
            WHERE item.id = p_dataset_item_id FOR UPDATE;
        ELSIF p_lock_source THEN
            SELECT item.* INTO v_item FROM public.dataset_items AS item
            WHERE item.id = p_dataset_item_id FOR UPDATE NOWAIT;
        ELSE
            SELECT item.* INTO v_item FROM public.dataset_items AS item
            WHERE item.id = p_dataset_item_id;
        END IF;
    EXCEPTION WHEN lock_not_available OR serialization_failure OR deadlock_detected THEN
        RETURN yoao_assets_v1._image_reply(NULL, 'source_busy');
    END;
    IF NOT FOUND THEN RETURN yoao_assets_v1._image_reply(NULL, 'source_missing'); END IF;
    IF v_item.file_type IS DISTINCT FROM 'image' THEN
        RETURN yoao_assets_v1._image_reply(NULL, 'not_image');
    END IF;
    IF v_item.media_source_generation IS NULL OR v_item.media_source_generation <= 0
       OR v_item.media_source_drifted IS NULL
       OR (v_item.media_object_identity IS NOT NULL
           AND NOT yoao_assets_v1._media_object_identity_valid(v_item.media_object_identity)) THEN
        RETURN yoao_assets_v1._image_reply(NULL, 'invalid_response');
    END IF;
    v_source := yoao_assets_v1._image_item_source_json(v_item);
    RETURN yoao_assets_v1._image_reply(v_source, NULL);
END;
$function$;
-- aap-statement-break
CREATE OR REPLACE FUNCTION yoao_assets_v1._image_observe_owner(
    p_owner_kind text, p_owner_id uuid, p_expected_snapshot text, p_identity jsonb
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO 'pg_catalog', 'pg_temp'
AS $function$
DECLARE
    v_reply jsonb;
    v_source jsonb;
    v_identity jsonb;
    v_current jsonb;
    v_item public.dataset_items%ROWTYPE;
    v_snapshot text;
    v_drift boolean;
    v_wait boolean;
BEGIN
    IF p_owner_kind IS NULL OR p_owner_kind NOT IN ('dataset_item', 'task')
       OR p_owner_id IS NULL OR p_expected_snapshot IS NULL
       OR p_expected_snapshot !~ '^[0-9a-f]{64}$'
       OR NOT yoao_assets_v1._media_object_identity_valid(p_identity) THEN
        RETURN yoao_assets_v1._image_reply(NULL, 'invalid_request');
    END IF;
    v_identity := yoao_assets_v1._image_normalize_identity(p_identity);
    v_reply := yoao_assets_v1._image_resolve_owner(p_owner_kind, p_owner_id, false);
    IF v_reply -> 'ok' IS DISTINCT FROM 'true'::jsonb THEN RETURN v_reply; END IF;
    v_source := v_reply -> 'data';
    IF v_source ->> 'source_snapshot' IS DISTINCT FROM p_expected_snapshot THEN
        RETURN yoao_assets_v1._image_reply(NULL, 'source_changed');
    END IF;
    IF v_source -> 'upload_ready' IS DISTINCT FROM 'true'::jsonb THEN
        RETURN yoao_assets_v1._image_reply(NULL, 'source_not_ready');
    END IF;
    IF v_source -> 'source_drifted' = 'true'::jsonb THEN RETURN v_reply; END IF;
    v_current := v_source -> 'object_identity';
    v_drift := (v_source -> 'file_size' <> 'null'::jsonb
            AND v_source ->> 'file_size' <> v_identity ->> 'byte_size')
        OR (v_current <> 'null'::jsonb
            AND yoao_assets_v1._image_normalize_identity(v_current) IS DISTINCT FROM v_identity);
    IF NOT v_drift AND v_current <> 'null'::jsonb THEN
        RETURN v_reply;
    END IF;
    IF p_owner_kind = 'task' THEN
        v_reply := yoao_labeling_v1.observe_image_task_source(
            p_owner_id, p_expected_snapshot, v_identity
        );
        IF v_reply IS NULL
           OR v_reply ->> 'schema' IS DISTINCT FROM 'aap-labeling-image-source/v1'
           OR pg_catalog.jsonb_typeof(v_reply -> 'ok') IS DISTINCT FROM 'boolean' THEN
            RETURN yoao_assets_v1._image_reply(NULL, 'invalid_response');
        END IF;
        IF v_reply -> 'ok' IS DISTINCT FROM 'true'::jsonb THEN
            CASE v_reply #>> '{error,code}'
                WHEN 'source_busy' THEN RETURN yoao_assets_v1._image_reply(NULL, 'source_busy');
                WHEN 'source_changed' THEN RETURN yoao_assets_v1._image_reply(NULL, 'source_changed');
                WHEN 'source_missing' THEN RETURN yoao_assets_v1._image_reply(NULL, 'source_missing');
                WHEN 'source_not_ready' THEN RETURN yoao_assets_v1._image_reply(NULL, 'source_not_ready');
                WHEN 'invalid_request' THEN RETURN yoao_assets_v1._image_reply(NULL, 'invalid_request');
                ELSE RETURN yoao_assets_v1._image_reply(NULL, 'invalid_response');
            END CASE;
        END IF;
        v_reply := yoao_assets_v1._image_resolve_owner('task', p_owner_id, false);
        IF v_reply -> 'ok' IS DISTINCT FROM 'true'::jsonb
           OR NOT yoao_assets_v1._image_source_data_valid(v_reply -> 'data') THEN
            RAISE EXCEPTION USING ERRCODE = '22023', MESSAGE = 'invalid Task source after observation';
        END IF;
        RETURN v_reply;
    END IF;
    v_wait := pg_catalog.current_setting('yoao.image_read_lock_wait', true) = 'on'
        AND COALESCE(
            (SELECT setting::bigint FROM pg_catalog.pg_settings WHERE name = 'lock_timeout'),
            0
        ) BETWEEN 1 AND 1000;
    BEGIN
        IF v_wait THEN
            SELECT item.* INTO v_item
            FROM public.dataset_items AS item
            WHERE item.id = p_owner_id
            FOR UPDATE;
        ELSE
            SELECT item.* INTO v_item
            FROM public.dataset_items AS item
            WHERE item.id = p_owner_id
            FOR UPDATE NOWAIT;
        END IF;
    EXCEPTION WHEN lock_not_available OR serialization_failure OR deadlock_detected THEN
        RETURN yoao_assets_v1._image_reply(NULL, 'source_busy');
    END;
    IF NOT FOUND THEN RETURN yoao_assets_v1._image_reply(NULL, 'source_missing'); END IF;
    v_snapshot := yoao_assets_v1._image_item_source_snapshot(v_item);
    IF v_snapshot IS DISTINCT FROM p_expected_snapshot THEN
        RETURN yoao_assets_v1._image_reply(NULL, 'source_changed');
    END IF;
    IF v_item.media_source_drifted THEN
        RETURN yoao_assets_v1._image_resolve_owner('dataset_item', p_owner_id, false);
    END IF;
    v_current := yoao_assets_v1._image_normalize_identity(v_item.media_object_identity);
    v_drift := (v_item.file_size IS NOT NULL
            AND v_item.file_size::text <> v_identity ->> 'byte_size')
        OR (v_current IS NOT NULL AND v_current IS DISTINCT FROM v_identity);
    IF v_drift THEN
        IF v_item.media_source_generation = 9223372036854775807 THEN
            RETURN yoao_assets_v1._image_reply(NULL, 'resource_budget_exceeded');
        END IF;
        UPDATE public.dataset_items AS item
        SET media_source_generation = v_item.media_source_generation + 1,
            media_object_identity = v_identity,
            media_source_drifted = true,
            updated_at = pg_catalog.clock_timestamp()
        WHERE item.id = p_owner_id;
    ELSIF v_current IS NULL THEN
        UPDATE public.dataset_items AS item
        SET media_object_identity = v_identity,
            updated_at = pg_catalog.clock_timestamp()
        WHERE item.id = p_owner_id;
    END IF;
    v_reply := yoao_assets_v1._image_resolve_owner('dataset_item', p_owner_id, false);
    IF v_reply -> 'ok' IS DISTINCT FROM 'true'::jsonb
       OR NOT yoao_assets_v1._image_source_data_valid(v_reply -> 'data') THEN
        RAISE EXCEPTION USING ERRCODE = '22023', MESSAGE = 'invalid DatasetItem source after observation';
    END IF;
    RETURN v_reply;
EXCEPTION WHEN lock_not_available OR serialization_failure OR deadlock_detected THEN
    RETURN yoao_assets_v1._image_reply(NULL, 'source_busy');
WHEN OTHERS THEN
    RETURN yoao_assets_v1._image_reply(NULL, 'invalid_response');
END;
$function$;
-- aap-statement-break
CREATE OR REPLACE FUNCTION yoao_assets_v1.begin_image_original_actor(
    p_actor_id uuid, p_task_id uuid, p_dataset_item_id uuid,
    p_source_snapshot text, p_object_key text
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO 'pg_catalog', 'pg_temp'
AS $function$
DECLARE
    v_reply jsonb;
    v_current jsonb;
    v_source jsonb;
    v_item_id uuid;
    v_task_id uuid;
    v_message text;
    v_prev_lock_timeout text;
    v_prev_wait text;
    v_bound_lock_timeout boolean := false;
    v_found boolean := false;
BEGIN
    v_reply := yoao_assets_v1.read_image_source(p_actor_id, p_task_id, p_dataset_item_id);
    IF v_reply -> 'ok' IS DISTINCT FROM 'true'::jsonb THEN RETURN v_reply; END IF;
    v_source := v_reply -> 'data';
    IF v_source ->> 'source_snapshot' IS DISTINCT FROM p_source_snapshot
       OR v_source ->> 'file_path' IS DISTINCT FROM p_object_key THEN
        RETURN yoao_assets_v1._image_reply(NULL, 'source_changed');
    END IF;
    v_item_id := (v_source ->> 'item_id')::uuid;
    v_task_id := CASE WHEN v_item_id IS NULL THEN (v_source ->> 'task_id')::uuid ELSE NULL END;
    v_prev_lock_timeout := COALESCE(
        (SELECT setting FROM pg_catalog.pg_settings WHERE name = 'lock_timeout'),
        '0'
    );
    v_prev_wait := COALESCE(
        pg_catalog.current_setting('yoao.image_read_lock_wait', true),
        ''
    );
    v_bound_lock_timeout := v_prev_lock_timeout = '0' OR v_prev_lock_timeout::bigint > 1000;
    IF v_item_id IS NOT NULL THEN
        IF v_bound_lock_timeout THEN
            PERFORM pg_catalog.set_config('lock_timeout', '1000ms', true);
        END IF;
        PERFORM 1 FROM public.dataset_items AS item WHERE item.id = v_item_id FOR SHARE;
        v_found := FOUND;
        IF v_bound_lock_timeout THEN
            PERFORM pg_catalog.set_config('lock_timeout', v_prev_lock_timeout || 'ms', true);
        END IF;
        IF NOT v_found THEN RETURN yoao_assets_v1._image_reply(NULL, 'source_missing'); END IF;
        v_reply := yoao_assets_v1._image_reply(
            yoao_assets_v1._begin_media_original_read(v_item_id, v_task_id, p_object_key), NULL
        );
    ELSE
        IF v_bound_lock_timeout THEN
            PERFORM pg_catalog.set_config('lock_timeout', '1000ms', true);
        END IF;
        PERFORM pg_catalog.set_config('yoao.image_read_lock_wait', 'on', true);
        v_reply := yoao_assets_v1._image_reply(
            yoao_assets_v1._begin_media_original_read(v_item_id, v_task_id, p_object_key), NULL
        );
        PERFORM pg_catalog.set_config('yoao.image_read_lock_wait', v_prev_wait, true);
        IF v_bound_lock_timeout THEN
            PERFORM pg_catalog.set_config('lock_timeout', v_prev_lock_timeout || 'ms', true);
        END IF;
    END IF;
    v_current := yoao_assets_v1.read_image_source(p_actor_id, p_task_id, p_dataset_item_id);
    IF v_current -> 'ok' IS DISTINCT FROM 'true'::jsonb THEN
        RAISE EXCEPTION USING ERRCODE = 'P0001', MESSAGE = 'image_source_authority_changed';
    END IF;
    IF v_current #>> '{data,source_snapshot}' IS DISTINCT FROM p_source_snapshot
       OR v_current #>> '{data,file_path}' IS DISTINCT FROM p_object_key THEN
        RAISE EXCEPTION USING ERRCODE = '23514', MESSAGE = 'media_original_unverified';
    END IF;
    RETURN v_reply;
EXCEPTION
    WHEN raise_exception THEN
        IF SQLERRM = 'image_source_authority_changed' THEN RETURN v_current; END IF;
        RAISE;
    WHEN lock_not_available THEN RETURN yoao_assets_v1._image_reply(NULL, 'source_busy');
    WHEN SQLSTATE '55006' THEN RETURN yoao_assets_v1._image_reply(NULL, 'source_busy');
    WHEN check_violation THEN
        GET STACKED DIAGNOSTICS v_message = MESSAGE_TEXT;
        IF v_message = 'media_original_unverified' THEN
            RETURN yoao_assets_v1._image_reply(NULL, 'source_changed');
        ELSIF v_message IN ('fixture_run_closed', 'media_original_reclaim_claimed') THEN
            RETURN yoao_assets_v1._image_reply(NULL, 'source_busy');
        END IF;
        RAISE;
END;
$function$;
-- aap-statement-break
CREATE OR REPLACE FUNCTION yoao_assets_v1.observe_image_source(
    p_actor_id uuid, p_task_id uuid, p_dataset_item_id uuid,
    p_source_snapshot text, p_object_identity jsonb
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO 'pg_catalog', 'pg_temp'
AS $function$
DECLARE
    v_reply jsonb;
    v_task_reply jsonb;
    v_source jsonb;
    v_owner_kind text;
    v_owner_id uuid;
    v_identity jsonb;
    v_prev_lock_timeout text;
    v_prev_wait text;
    v_bound_lock_timeout boolean := false;
BEGIN
    IF p_actor_id IS NULL OR ((p_task_id IS NULL) = (p_dataset_item_id IS NULL))
       OR p_source_snapshot IS NULL OR p_source_snapshot !~ '^[0-9a-f]{64}$'
       OR NOT yoao_assets_v1._media_object_identity_valid(p_object_identity) THEN
        RETURN yoao_assets_v1._image_reply(NULL, 'invalid_request');
    END IF;
    v_reply := yoao_assets_v1._image_actor(p_actor_id, true);
    IF v_reply -> 'ok' IS DISTINCT FROM 'true'::jsonb THEN RETURN v_reply; END IF;
    v_prev_lock_timeout := COALESCE(
        (SELECT setting FROM pg_catalog.pg_settings WHERE name = 'lock_timeout'),
        '0'
    );
    v_prev_wait := COALESCE(
        pg_catalog.current_setting('yoao.image_read_lock_wait', true),
        ''
    );
    v_bound_lock_timeout := v_prev_lock_timeout = '0' OR v_prev_lock_timeout::bigint > 1000;
    IF v_bound_lock_timeout THEN
        PERFORM pg_catalog.set_config('lock_timeout', '1000ms', true);
    END IF;
    PERFORM pg_catalog.set_config('yoao.image_read_lock_wait', 'on', true);

    IF p_task_id IS NOT NULL THEN
        v_reply := yoao_assets_v1.read_image_source(p_actor_id, p_task_id, NULL);
        IF v_reply -> 'ok' IS DISTINCT FROM 'true'::jsonb THEN
            PERFORM pg_catalog.set_config('yoao.image_read_lock_wait', v_prev_wait, true);
            IF v_bound_lock_timeout THEN
                PERFORM pg_catalog.set_config('lock_timeout', v_prev_lock_timeout || 'ms', true);
            END IF;
            RETURN v_reply;
        END IF;
        IF v_reply #>> '{data,owner,kind}' = 'dataset_item' THEN
            v_task_reply := yoao_assets_v1._image_labeling_task_share(
                p_task_id, p_actor_id, true
            );
            IF v_task_reply -> 'ok' IS DISTINCT FROM 'true'::jsonb THEN
                PERFORM pg_catalog.set_config('yoao.image_read_lock_wait', v_prev_wait, true);
                IF v_bound_lock_timeout THEN
                    PERFORM pg_catalog.set_config('lock_timeout', v_prev_lock_timeout || 'ms', true);
                END IF;
                RETURN v_task_reply;
            END IF;
            IF v_task_reply -> 'data' -> 'dataset_item_id' = 'null'::jsonb THEN
                PERFORM pg_catalog.set_config('yoao.image_read_lock_wait', v_prev_wait, true);
                IF v_bound_lock_timeout THEN
                    PERFORM pg_catalog.set_config('lock_timeout', v_prev_lock_timeout || 'ms', true);
                END IF;
                RETURN yoao_assets_v1._image_reply(NULL, 'source_changed');
            END IF;
            BEGIN
                v_owner_id := (v_task_reply #>> '{data,dataset_item_id}')::uuid;
            EXCEPTION WHEN invalid_text_representation THEN
                PERFORM pg_catalog.set_config('yoao.image_read_lock_wait', v_prev_wait, true);
                IF v_bound_lock_timeout THEN
                    PERFORM pg_catalog.set_config('lock_timeout', v_prev_lock_timeout || 'ms', true);
                END IF;
                RETURN yoao_assets_v1._image_reply(NULL, 'invalid_response');
            END;
            v_reply := yoao_assets_v1._image_owner_source(NULL, NULL, v_owner_id, true);
        ELSE
            v_reply := yoao_assets_v1._image_owner_source(p_actor_id, p_task_id, NULL, true);
        END IF;
    ELSE
        v_reply := yoao_assets_v1._image_owner_source(
            p_actor_id, NULL, p_dataset_item_id, true
        );
    END IF;
    IF v_reply -> 'ok' IS DISTINCT FROM 'true'::jsonb THEN
        PERFORM pg_catalog.set_config('yoao.image_read_lock_wait', v_prev_wait, true);
        IF v_bound_lock_timeout THEN
            PERFORM pg_catalog.set_config('lock_timeout', v_prev_lock_timeout || 'ms', true);
        END IF;
        RETURN v_reply;
    END IF;
    v_source := v_reply -> 'data';
    IF v_source ->> 'source_snapshot' IS DISTINCT FROM p_source_snapshot THEN
        PERFORM pg_catalog.set_config('yoao.image_read_lock_wait', v_prev_wait, true);
        IF v_bound_lock_timeout THEN
            PERFORM pg_catalog.set_config('lock_timeout', v_prev_lock_timeout || 'ms', true);
        END IF;
        RETURN yoao_assets_v1._image_reply(NULL, 'source_changed');
    END IF;
    v_owner_kind := v_source #>> '{owner,kind}';
    BEGIN
        v_owner_id := (v_source #>> '{owner,id}')::uuid;
    EXCEPTION WHEN invalid_text_representation THEN
        PERFORM pg_catalog.set_config('yoao.image_read_lock_wait', v_prev_wait, true);
        IF v_bound_lock_timeout THEN
            PERFORM pg_catalog.set_config('lock_timeout', v_prev_lock_timeout || 'ms', true);
        END IF;
        RETURN yoao_assets_v1._image_reply(NULL, 'invalid_response');
    END;
    v_identity := yoao_assets_v1._image_normalize_identity(p_object_identity);
    v_reply := yoao_assets_v1._image_observe_owner(
        v_owner_kind, v_owner_id, p_source_snapshot, v_identity
    );
    PERFORM pg_catalog.set_config('yoao.image_read_lock_wait', v_prev_wait, true);
    IF v_bound_lock_timeout THEN
        PERFORM pg_catalog.set_config('lock_timeout', v_prev_lock_timeout || 'ms', true);
    END IF;
    IF v_reply -> 'ok' IS DISTINCT FROM 'true'::jsonb THEN RETURN v_reply; END IF;
    v_reply := yoao_assets_v1._image_owner_source(
        p_actor_id, p_task_id, p_dataset_item_id, false
    );
    IF v_reply -> 'ok' IS DISTINCT FROM 'true'::jsonb THEN RETURN v_reply; END IF;
    IF NOT yoao_assets_v1._image_source_data_valid(v_reply -> 'data') THEN
        RETURN yoao_assets_v1._image_reply(NULL, 'invalid_response');
    END IF;
    RETURN v_reply;
EXCEPTION WHEN lock_not_available OR serialization_failure OR deadlock_detected THEN
    RETURN yoao_assets_v1._image_reply(NULL, 'source_busy');
END;
$function$;
-- aap-statement-break
CREATE OR REPLACE FUNCTION yoao_assets_v1.claim_image_media(
    p_worker_id uuid, p_job_id uuid, p_lease_seconds integer, p_kinds text[]
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO 'pg_catalog', 'pg_temp'
AS $function$
#variable_conflict use_variable
DECLARE
    v_candidate record;
    v_job public.asset_image_jobs%ROWTYPE;
    v_asset public.image_pyramid_assets%ROWTYPE;
    v_generation public.image_pyramid_generations%ROWTYPE;
    v_asset_present boolean;
    v_generation_present boolean;
    v_source_reply jsonb;
    v_source jsonb;
    v_code text;
    v_spec jsonb;
    v_policy jsonb;
    v_lease_seconds integer;
    v_token uuid;
    v_expires timestamptz;
    v_prefix text;
    v_claim jsonb;
    v_busy boolean := false;
    v_modified boolean := false;
BEGIN
    IF p_worker_id IS NULL OR p_lease_seconds IS NULL
       OR p_lease_seconds NOT BETWEEN 30 AND 2147483647
       OR p_kinds IS NULL OR pg_catalog.cardinality(p_kinds) NOT BETWEEN 1 AND 4
       OR EXISTS (
            SELECT 1 FROM pg_catalog.unnest(p_kinds) AS kind(value)
            WHERE kind.value IS NULL OR kind.value NOT IN (
                'dimensions', 'thumbnail', 'pyramid', 'image_backfill'
            )
       ) OR pg_catalog.cardinality(p_kinds) <> (
            SELECT pg_catalog.count(DISTINCT kind.value)
            FROM pg_catalog.unnest(p_kinds) AS kind(value)
       ) THEN
        RETURN yoao_assets_v1._image_reply(NULL, 'invalid_request');
    END IF;
    FOR v_candidate IN
        SELECT job.job_id, job.owner_kind, job.owner_id, job.kind
        FROM public.asset_image_jobs AS job
        WHERE job.kind = ANY (p_kinds)
          AND yoao_assets_v1.fixture_native_claim_allowed('image',job.job_id,pg_catalog.pg_backend_pid())
          AND (p_job_id IS NULL OR job.job_id = p_job_id)
          AND (job.status = 'pending'
               OR (job.status = 'running'
                   AND job.lease_expires_at <= pg_catalog.clock_timestamp()))
        ORDER BY job.accepted_at, job.job_id
        LIMIT 100
    LOOP
        v_source := NULL;
        v_code := NULL;
        v_asset_present := false;
        v_generation_present := false;
        IF v_candidate.kind <> 'image_backfill' THEN
            IF v_candidate.owner_kind IS NULL
               OR v_candidate.owner_kind NOT IN ('dataset_item', 'task')
               OR v_candidate.owner_id IS NULL THEN
                v_source_reply := yoao_assets_v1._image_reply(NULL, 'invalid_request');
            ELSE
                v_source_reply := yoao_assets_v1._image_owner_source_share(
                    NULL,
                    CASE WHEN v_candidate.owner_kind = 'task' THEN v_candidate.owner_id END,
                    CASE WHEN v_candidate.owner_kind = 'dataset_item' THEN v_candidate.owner_id END,
                    true
                );
            END IF;
            IF v_source_reply IS NULL
               OR v_source_reply ->> 'schema' IS DISTINCT FROM 'aap-assets-images/v1'
               OR pg_catalog.jsonb_typeof(v_source_reply -> 'ok') IS DISTINCT FROM 'boolean' THEN
                RAISE EXCEPTION USING ERRCODE = 'P0001', MESSAGE = 'image_claim_invalid_response';
            END IF;
            IF v_source_reply -> 'ok' = 'true'::jsonb THEN
                v_source := v_source_reply -> 'data';
                IF pg_catalog.jsonb_typeof(v_source) IS DISTINCT FROM 'object'
                   OR pg_catalog.jsonb_typeof(v_source -> 'owner') IS DISTINCT FROM 'object' THEN
                    RAISE EXCEPTION USING ERRCODE = 'P0001', MESSAGE = 'image_claim_invalid_response';
                END IF;
                IF v_source #>> '{owner,kind}' IS DISTINCT FROM v_candidate.owner_kind
                   OR v_source #>> '{owner,id}' IS DISTINCT FROM v_candidate.owner_id::text THEN
                    v_code := 'owner_changed';
                END IF;
            ELSE
                v_code := v_source_reply #>> '{error,code}';
                IF v_code IN ('source_busy', 'task_busy') THEN
                    v_busy := true;
                    CONTINUE;
                ELSIF v_code IS NULL THEN
                    RAISE EXCEPTION USING ERRCODE = 'P0001', MESSAGE = 'image_claim_invalid_response';
                END IF;
            END IF;
        END IF;
        BEGIN
            SELECT job.* INTO v_job
            FROM public.asset_image_jobs AS job
            WHERE job.job_id = v_candidate.job_id
            FOR UPDATE NOWAIT;
        EXCEPTION WHEN lock_not_available OR serialization_failure OR deadlock_detected THEN
            v_busy := true;
            CONTINUE;
        END;
        IF NOT FOUND OR v_job.kind <> v_candidate.kind
           OR v_job.status NOT IN ('pending', 'running')
           OR (v_job.status = 'running'
               AND v_job.lease_expires_at > pg_catalog.clock_timestamp()) THEN
            CONTINUE;
        END IF;
        IF v_job.kind = 'image_backfill' THEN
            v_source := NULL;
        ELSIF v_code = 'source_not_ready' THEN
            CONTINUE;
        ELSIF v_code IS NOT NULL THEN
            IF v_code NOT IN ('source_missing', 'source_changed', 'owner_changed', 'not_image') THEN
                RAISE EXCEPTION USING ERRCODE = 'P0001', MESSAGE = 'image_claim_invalid_response';
            END IF;
        ELSIF v_source -> 'source_drifted' = 'true'::jsonb
           OR v_source -> 'file_type' IS DISTINCT FROM '"image"'::jsonb
           OR v_source ->> 'source_snapshot' IS DISTINCT FROM v_job.source_snapshot
           OR (v_source ->> 'source_generation')::bigint IS DISTINCT FROM v_job.source_generation
           OR NOT yoao_assets_v1._image_exec_identity_equal(
                v_source -> 'object_identity', v_job.source_facts -> 'object_identity'
           ) OR (v_source -> 'file_size' IS NOT NULL
                 AND v_source -> 'file_size' <> 'null'::jsonb
                 AND (v_source ->> 'file_size')::bigint
                    IS DISTINCT FROM (v_source #>> '{object_identity,byte_size}')::bigint) THEN
            v_code := 'source_changed';
        ELSIF v_source -> 'upload_ready' IS DISTINCT FROM 'true'::jsonb
           OR v_source -> 'object_identity' = 'null'::jsonb THEN
            CONTINUE;
        ELSE
            v_code := NULL;
        END IF;
        v_spec := yoao_assets_v1._image_spec(v_job.spec);
        IF v_spec IS NULL OR v_spec IS DISTINCT FROM v_job.spec
           OR v_spec ->> 'kind' IS DISTINCT FROM v_job.kind THEN
            RAISE EXCEPTION USING ERRCODE = 'P0001', MESSAGE = 'image_claim_invalid_response';
        END IF;
        v_policy := v_spec -> 'policy';
        IF v_code IS NOT NULL THEN
            IF v_job.kind = 'pyramid'
               AND v_job.pyramid_asset_id IS NOT NULL
               AND v_job.pyramid_generation IS NOT NULL THEN
                BEGIN
                    SELECT asset.* INTO v_asset
                    FROM public.image_pyramid_assets AS asset
                    WHERE asset.id = v_job.pyramid_asset_id
                    FOR UPDATE NOWAIT;
                EXCEPTION WHEN lock_not_available OR serialization_failure OR deadlock_detected THEN
                    v_busy := true;
                    CONTINUE;
                END;
                v_asset_present := FOUND;
                IF v_asset_present THEN
                    BEGIN
                        SELECT generation.* INTO v_generation
                        FROM public.image_pyramid_generations AS generation
                        WHERE generation.asset_id = v_job.pyramid_asset_id
                          AND generation.generation = v_job.pyramid_generation
                        FOR UPDATE NOWAIT;
                    EXCEPTION WHEN lock_not_available OR serialization_failure OR deadlock_detected THEN
                        v_busy := true;
                        CONTINUE;
                    END;
                    v_generation_present := FOUND;
                END IF;
            END IF;
            v_modified := true;
            IF v_job.output_prefix IS NOT NULL AND v_job.lease_token IS NOT NULL THEN
                PERFORM yoao_assets_v1._queue_image_garbage(
                    v_job.output_prefix, 'source_changed',
                    GREATEST(pg_catalog.clock_timestamp(), v_job.lease_expires_at)
                        + pg_catalog.make_interval(hours => (v_policy ->> 'gc_grace_hours')::integer)
                );
            END IF;
            IF v_generation_present THEN
                UPDATE public.image_pyramid_generations AS generation
                SET status = 'failed', error_code = 'source_changed',
                    lease_token = NULL, lease_expires_at = NULL,
                    updated_at = pg_catalog.clock_timestamp()
                WHERE generation.asset_id = v_job.pyramid_asset_id
                  AND generation.generation = v_job.pyramid_generation
                  AND generation.job_id = v_job.job_id
                  AND generation.job_generation = v_job.generation
                  AND generation.source_generation = v_job.source_generation
                  AND generation.source_snapshot = v_job.source_snapshot
                  AND generation.status IN ('pending', 'building');
                UPDATE public.image_pyramid_assets AS asset
                SET building_generation = NULL, updated_at = pg_catalog.clock_timestamp()
                WHERE asset.id = v_job.pyramid_asset_id
                  AND asset.building_generation = v_job.pyramid_generation;
            END IF;
            UPDATE public.asset_image_jobs AS job
            SET status = 'canceled', error_code = 'source_changed',
                error_detail = COALESCE(v_code, 'source_changed'),
                last_lease_token = CASE WHEN v_job.lease_token IS NOT NULL
                    THEN v_job.lease_token ELSE job.last_lease_token END,
                last_outcome = CASE WHEN v_job.lease_token IS NOT NULL
                    THEN 'source_changed' ELSE job.last_outcome END,
                lease_owner = NULL, lease_token = NULL, lease_expires_at = NULL,
                completed_at = pg_catalog.clock_timestamp(),
                updated_at = pg_catalog.clock_timestamp()
            WHERE job.job_id = v_job.job_id;
            CONTINUE;
        END IF;
        v_asset_present := false;
        v_generation_present := false;
        IF v_job.kind = 'pyramid' THEN
            IF v_job.pyramid_asset_id IS NULL OR v_job.pyramid_generation IS NULL THEN
                RAISE EXCEPTION USING ERRCODE = 'P0001', MESSAGE = 'image_claim_invalid_response';
            END IF;
            BEGIN
                SELECT asset.* INTO v_asset
                FROM public.image_pyramid_assets AS asset
                WHERE asset.id = v_job.pyramid_asset_id
                FOR UPDATE NOWAIT;
            EXCEPTION WHEN lock_not_available OR serialization_failure OR deadlock_detected THEN
                v_busy := true;
                CONTINUE;
            END;
            v_asset_present := FOUND;
            IF v_asset_present THEN
                BEGIN
                    SELECT generation.* INTO v_generation
                    FROM public.image_pyramid_generations AS generation
                    WHERE generation.asset_id = v_job.pyramid_asset_id
                      AND generation.generation = v_job.pyramid_generation
                    FOR UPDATE NOWAIT;
                EXCEPTION WHEN lock_not_available OR serialization_failure OR deadlock_detected THEN
                    v_busy := true;
                    CONTINUE;
                END;
                v_generation_present := FOUND;
            END IF;
            IF v_job.lease_token IS NOT NULL AND v_job.output_prefix IS NOT NULL THEN
                v_modified := true;
                PERFORM yoao_assets_v1._queue_image_garbage(
                    v_job.output_prefix,
                    CASE WHEN NOT v_asset_present OR NOT v_generation_present
                        THEN 'dependency_changed' ELSE 'attempt_abandoned' END,
                    GREATEST(pg_catalog.clock_timestamp(), v_job.lease_expires_at)
                        + pg_catalog.make_interval(hours => (v_policy ->> 'gc_grace_hours')::integer)
                );
            END IF;
            IF NOT v_asset_present OR NOT v_generation_present
               OR v_asset.building_generation IS DISTINCT FROM v_job.pyramid_generation
               OR v_generation.job_id IS DISTINCT FROM v_job.job_id
               OR v_generation.job_generation IS DISTINCT FROM v_job.generation
               OR v_generation.source_generation IS DISTINCT FROM v_job.source_generation
               OR v_generation.source_snapshot IS DISTINCT FROM v_job.source_snapshot
               OR v_generation.status NOT IN ('pending', 'building') THEN
                v_modified := true;
                IF v_generation_present AND v_generation.status IN ('pending', 'building') THEN
                    UPDATE public.image_pyramid_generations AS generation
                    SET status = 'failed', error_code = 'dependency_changed',
                        lease_token = NULL, lease_expires_at = NULL,
                        updated_at = pg_catalog.clock_timestamp()
                    WHERE generation.asset_id = v_job.pyramid_asset_id
                      AND generation.generation = v_job.pyramid_generation
                      AND generation.job_id = v_job.job_id
                      AND generation.job_generation = v_job.generation
                      AND generation.source_generation = v_job.source_generation
                      AND generation.source_snapshot = v_job.source_snapshot;
                    UPDATE public.image_pyramid_assets AS asset
                    SET building_generation = NULL, updated_at = pg_catalog.clock_timestamp()
                    WHERE asset.id = v_job.pyramid_asset_id
                      AND asset.building_generation = v_job.pyramid_generation;
                END IF;
                UPDATE public.asset_image_jobs AS job
                SET status = 'canceled', error_code = 'dependency_changed',
                    error_detail = 'pyramid generation no longer belongs to job',
                    last_lease_token = CASE WHEN v_job.lease_token IS NOT NULL
                        THEN v_job.lease_token ELSE job.last_lease_token END,
                    last_outcome = CASE WHEN v_job.lease_token IS NOT NULL
                        THEN 'dependency_changed' ELSE job.last_outcome END,
                    lease_owner = NULL, lease_token = NULL, lease_expires_at = NULL,
                    completed_at = pg_catalog.clock_timestamp(),
                    updated_at = pg_catalog.clock_timestamp()
                WHERE job.job_id = v_job.job_id;
                CONTINUE;
            END IF;
        ELSIF v_job.lease_token IS NOT NULL AND v_job.output_prefix IS NOT NULL THEN
            v_modified := true;
            PERFORM yoao_assets_v1._queue_image_garbage(
                v_job.output_prefix, 'attempt_abandoned',
                GREATEST(pg_catalog.clock_timestamp(), v_job.lease_expires_at)
                    + pg_catalog.make_interval(hours => (v_policy ->> 'gc_grace_hours')::integer)
            );
        END IF;
        IF v_job.attempt_count >= 3 THEN
            v_modified := true;
            IF v_job.kind = 'pyramid' AND v_generation_present THEN
                UPDATE public.image_pyramid_generations AS generation
                SET status = 'failed', error_code = 'timeout',
                    lease_token = NULL, lease_expires_at = NULL,
                    updated_at = pg_catalog.clock_timestamp()
                WHERE generation.asset_id = v_job.pyramid_asset_id
                  AND generation.generation = v_job.pyramid_generation;
                UPDATE public.image_pyramid_assets AS asset
                SET building_generation = NULL, updated_at = pg_catalog.clock_timestamp()
                WHERE asset.id = v_job.pyramid_asset_id
                  AND asset.building_generation = v_job.pyramid_generation;
            END IF;
            UPDATE public.asset_image_jobs AS job
            SET status = 'failed', error_code = 'timeout',
                error_detail = 'image worker attempt limit reached',
                lease_owner = NULL, lease_token = NULL, lease_expires_at = NULL,
                last_lease_token = CASE WHEN v_job.lease_token IS NOT NULL
                    THEN v_job.lease_token ELSE job.last_lease_token END,
                last_outcome = CASE WHEN v_job.lease_token IS NOT NULL
                    THEN 'failed' ELSE job.last_outcome END,
                completed_at = pg_catalog.clock_timestamp(),
                updated_at = pg_catalog.clock_timestamp()
            WHERE job.job_id = v_job.job_id;
            CONTINUE;
        END IF;
        IF v_job.kind = 'pyramid' AND v_generation_present
           AND v_generation.status = 'building' THEN
            v_modified := true;
            UPDATE public.image_pyramid_generations AS generation
            SET status = 'pending', error_code = NULL,
                lease_token = NULL, lease_expires_at = NULL, output_prefix = NULL,
                updated_at = pg_catalog.clock_timestamp()
            WHERE generation.asset_id = v_job.pyramid_asset_id
              AND generation.generation = v_job.pyramid_generation;
            UPDATE public.image_pyramid_assets AS asset
            SET building_generation = v_job.pyramid_generation,
                updated_at = pg_catalog.clock_timestamp()
            WHERE asset.id = v_job.pyramid_asset_id;
        END IF;
        v_token := pg_catalog.gen_random_uuid();
        v_lease_seconds := GREATEST(
            p_lease_seconds, (v_policy ->> 'lease_seconds')::integer
        );
        v_expires := pg_catalog.clock_timestamp()
            + pg_catalog.make_interval(secs => v_lease_seconds);
        v_prefix := CASE v_job.kind
            WHEN 'thumbnail' THEN 'image-assets/' || v_job.job_id::text
                || '/g' || v_job.generation::text || '/a' || v_token::text || '/'
            WHEN 'pyramid' THEN 'image-pyramids/' || v_job.pyramid_asset_id::text
                || '/g' || v_job.pyramid_generation::text || '/a' || v_token::text || '/'
            ELSE NULL
        END;
        IF v_job.kind = 'pyramid' THEN
            v_modified := true;
            UPDATE public.image_pyramid_generations AS generation
            SET status = 'building', lease_token = v_token,
                lease_expires_at = v_expires, output_prefix = v_prefix,
                error_code = NULL, updated_at = pg_catalog.clock_timestamp()
            WHERE generation.asset_id = v_job.pyramid_asset_id
              AND generation.generation = v_job.pyramid_generation;
            UPDATE public.image_pyramid_assets AS asset
            SET building_generation = v_job.pyramid_generation,
                updated_at = pg_catalog.clock_timestamp()
            WHERE asset.id = v_job.pyramid_asset_id;
        END IF;
        UPDATE public.asset_image_jobs AS job
        SET status = 'running', lease_owner = p_worker_id,
            lease_token = v_token, lease_expires_at = v_expires,
            output_prefix = v_prefix, attempt_count = job.attempt_count + 1,
            progress = CASE
                WHEN job.kind = 'image_backfill' THEN job.progress - 'pending_batch'
                WHEN job.kind = 'thumbnail'
                 AND pg_catalog.jsonb_typeof(job.progress -> 'retained_publication') = 'object'
                    THEN pg_catalog.jsonb_build_object(
                        'retained_publication', job.progress -> 'retained_publication'
                    )
                ELSE '{}'::jsonb
            END,
            last_lease_token = NULL, last_outcome = NULL,
            completed_at = NULL, updated_at = pg_catalog.clock_timestamp()
        WHERE job.job_id = v_job.job_id
        RETURNING job.* INTO v_job;
        v_claim := pg_catalog.jsonb_build_object(
            'job_id', v_job.job_id,
            'generation', v_job.generation,
            'lease_token', v_token,
            'lease_expires_at', v_expires,
            'owner', CASE WHEN v_job.owner_id IS NULL THEN NULL
                ELSE pg_catalog.jsonb_build_object('kind', v_job.owner_kind, 'id', v_job.owner_id) END,
            'source', v_source,
            'spec', v_job.spec,
            'output_prefix', v_prefix,
            'pyramid_asset_id', v_job.pyramid_asset_id,
            'pyramid_generation', v_job.pyramid_generation
        );
        RETURN yoao_assets_v1._image_reply(
            pg_catalog.jsonb_build_object('claim', v_claim), NULL
        );
    END LOOP;
    IF v_busy AND v_modified THEN
        RAISE EXCEPTION USING ERRCODE = 'P0001', MESSAGE = 'image_claim_busy';
    ELSIF v_busy THEN
        RETURN yoao_assets_v1._image_reply(NULL, 'operation_busy');
    END IF;
    RETURN yoao_assets_v1._image_reply(
        pg_catalog.jsonb_build_object('claim', NULL), NULL
    );
EXCEPTION
    WHEN lock_not_available OR serialization_failure OR deadlock_detected THEN
        RETURN yoao_assets_v1._image_reply(NULL, 'operation_busy');
    WHEN SQLSTATE 'P0001' THEN
        IF SQLERRM = 'image_claim_busy' THEN
            RETURN yoao_assets_v1._image_reply(NULL, 'operation_busy');
        END IF;
        RETURN yoao_assets_v1._image_reply(NULL, 'invalid_response');
END;
$function$;
