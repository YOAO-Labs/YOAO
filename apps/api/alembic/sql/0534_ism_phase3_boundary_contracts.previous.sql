ALTER TABLE public.annotation_comments
    DROP CONSTRAINT IF EXISTS ck_annotation_comments_inactive_not_resolved;
-- aap-statement-break
ALTER TABLE public.bug_reports
    DROP CONSTRAINT IF EXISTS ck_bug_reports_duplicate_ref,
    DROP CONSTRAINT IF EXISTS ck_bug_reports_status;
-- aap-statement-break
DROP FUNCTION IF EXISTS yoao_learning_v1.training_dataset_stalled_dispatches(timestamptz, integer);
-- aap-statement-break
ALTER TABLE public.training_dataset_versions
    DROP CONSTRAINT IF EXISTS ck_training_dataset_ready_package;
-- aap-statement-break
ALTER TABLE public.active_learning_candidates
    DROP CONSTRAINT IF EXISTS ck_active_learning_candidate_disposition_shape;
-- aap-statement-break
ALTER TABLE public.sample_evaluation_runs
    DROP CONSTRAINT IF EXISTS ck_sample_evaluation_deletion_terminal;
-- aap-statement-break
CREATE OR REPLACE FUNCTION yoao_diagnostics_v1._comment_context(p_bug public.bug_reports)
RETURNS jsonb
LANGUAGE sql STABLE STRICT
SET search_path = pg_catalog, pg_temp
AS $function$
    SELECT pg_catalog.jsonb_build_object(
        'id', p_bug.id, 'reporter_id', p_bug.reporter_id, 'display_id', p_bug.display_id,
        'assigned_to_id', p_bug.assigned_to_id, 'title', p_bug.title,
        'reopen_count', p_bug.reopen_count, 'status', p_bug.status
    );
$function$;
-- aap-statement-break
CREATE OR REPLACE FUNCTION yoao_diagnostics_v1.patch_bug_report(p_actor uuid, p_report uuid, p_patch jsonb)
RETURNS jsonb
LANGUAGE plpgsql VOLATILE SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $function$
DECLARE
    v_role text := yoao_diagnostics_v1._actor_role(p_actor, true);
    v_bug public.bug_reports;
    v_old_status text;
    v_status text := p_patch->>'status';
BEGIN
    SELECT b.* INTO v_bug FROM public.bug_reports AS b WHERE b.id = p_report FOR UPDATE;
    IF NOT FOUND THEN RETURN '{"error":"missing"}'::jsonb; END IF;
    IF v_role IS NULL OR (v_role NOT IN ('super_admin', 'project_admin') AND v_bug.reporter_id <> p_actor) THEN
        RETURN '{"error":"authority"}'::jsonb;
    END IF;
    IF v_role NOT IN ('super_admin', 'project_admin')
       AND (p_patch - ARRAY['title', 'description', 'severity']) <> '{}'::jsonb THEN
        RETURN '{"error":"moderation"}'::jsonb;
    END IF;
    IF pg_catalog.jsonb_typeof(p_patch) IS DISTINCT FROM 'object'
       OR (p_patch - ARRAY['title', 'description', 'severity', 'status', 'duplicate_of_id',
                           'assigned_to_id', 'fixed_in_version', 'resolution']) <> '{}'::jsonb
       OR (p_patch ? 'title' AND pg_catalog.char_length(COALESCE(p_patch->>'title', '')) NOT BETWEEN 1 AND 500)
       OR (p_patch ? 'description' AND pg_catalog.char_length(COALESCE(p_patch->>'description', '')) NOT BETWEEN 1 AND 20000)
       OR (p_patch ? 'severity' AND COALESCE(p_patch->>'severity', '') NOT IN ('low', 'medium', 'high', 'critical'))
       OR (v_status IS NOT NULL AND v_status NOT IN ('new', 'triaged', 'in_progress', 'fixed', 'wont_fix', 'duplicate')) THEN
        RAISE EXCEPTION 'invalid bug report patch' USING ERRCODE = '22023';
    END IF;
    v_old_status := v_bug.status;
    IF (p_patch - 'status') <> '{}'::jsonb OR (v_status IS NOT NULL AND v_status <> v_old_status) THEN
        UPDATE public.bug_reports AS b SET
            title = COALESCE(p_patch->>'title', b.title),
            description = COALESCE(p_patch->>'description', b.description),
            severity = COALESCE(p_patch->>'severity', b.severity),
            status = COALESCE(v_status, b.status),
            triaged_at = CASE WHEN v_status = 'triaged' AND v_status <> v_old_status
                THEN pg_catalog.clock_timestamp() ELSE b.triaged_at END,
            fixed_at = CASE WHEN v_status = 'fixed' AND v_status <> v_old_status
                THEN pg_catalog.clock_timestamp() ELSE b.fixed_at END,
            duplicate_of_id = CASE WHEN p_patch ? 'duplicate_of_id' THEN (p_patch->>'duplicate_of_id')::uuid ELSE b.duplicate_of_id END,
            assigned_to_id = CASE WHEN p_patch ? 'assigned_to_id' THEN (p_patch->>'assigned_to_id')::uuid ELSE b.assigned_to_id END,
            fixed_in_version = CASE WHEN p_patch ? 'fixed_in_version' THEN p_patch->>'fixed_in_version' ELSE b.fixed_in_version END,
            resolution = CASE WHEN p_patch ? 'resolution' THEN p_patch->>'resolution' ELSE b.resolution END
        WHERE b.id = p_report RETURNING b.* INTO v_bug;
    END IF;
    RETURN pg_catalog.jsonb_build_object('report', yoao_diagnostics_v1._bug_projection(v_bug), 'old_status', v_old_status);
END;
$function$;
-- aap-statement-break
CREATE OR REPLACE FUNCTION yoao_diagnostics_v1.add_bug_comment(p_actor uuid, p_report uuid, p_body text)
RETURNS jsonb
LANGUAGE plpgsql VOLATILE SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $function$
DECLARE
    v_role text := yoao_diagnostics_v1._actor_role(p_actor, true);
    v_bug public.bug_reports;
    v_comment public.bug_comments;
    v_name text;
    v_reopened boolean;
BEGIN
    SELECT b.* INTO v_bug FROM public.bug_reports AS b WHERE b.id = p_report FOR UPDATE;
    IF NOT FOUND THEN RETURN '{"error":"missing"}'::jsonb; END IF;
    IF v_role IS NULL OR (v_role NOT IN ('super_admin', 'project_admin') AND v_bug.reporter_id <> p_actor) THEN
        RETURN '{"error":"authority"}'::jsonb;
    END IF;
    IF pg_catalog.char_length(COALESCE(p_body, '')) NOT BETWEEN 1 AND 10000 THEN
        RAISE EXCEPTION 'invalid bug comment' USING ERRCODE = '22023';
    END IF;
    v_reopened := p_actor = v_bug.reporter_id AND v_bug.status IN ('fixed', 'wont_fix', 'duplicate');
    IF v_reopened THEN
        UPDATE public.bug_reports AS b
        SET status = 'triaged', reopen_count = COALESCE(b.reopen_count, 0) + 1,
            last_reopened_at = pg_catalog.clock_timestamp(), triaged_at = pg_catalog.clock_timestamp()
        WHERE b.id = p_report RETURNING b.* INTO v_bug;
    END IF;
    INSERT INTO public.bug_comments (id, bug_report_id, author_id, body)
    VALUES (pg_catalog.gen_random_uuid(), p_report, p_actor, p_body) RETURNING * INTO v_comment;
    SELECT a.name INTO v_name FROM yoao_identity_v1.account_profiles AS a WHERE a.id = p_actor;
    RETURN pg_catalog.jsonb_build_object(
        'report', yoao_diagnostics_v1._comment_context(v_bug), 'reopened', v_reopened,
        'comment', yoao_diagnostics_v1._comment_projection(v_comment, v_name, v_role)
    );
END;
$function$;
-- aap-statement-break
CREATE OR REPLACE FUNCTION yoao_diagnostics_v1.delete_bug_report(p_actor uuid, p_report uuid)
RETURNS jsonb
LANGUAGE plpgsql VOLATILE SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $function$
DECLARE
    v_role text := yoao_diagnostics_v1._actor_role(p_actor, true);
    v_bug public.bug_reports;
    v_retired uuid[];
BEGIN
    SELECT b.* INTO v_bug FROM public.bug_reports AS b WHERE b.id = p_report FOR UPDATE;
    IF NOT FOUND THEN RETURN '{"error":"missing"}'::jsonb; END IF;
    IF v_role IS NULL OR (v_role NOT IN ('super_admin', 'project_admin') AND v_bug.reporter_id <> p_actor) THEN
        RETURN '{"error":"authority"}'::jsonb;
    END IF;
    SELECT COALESCE(pg_catalog.array_agg(locked.id ORDER BY locked.id), ARRAY[]::uuid[]) INTO v_retired
    FROM (
        SELECT u.id FROM public.bug_attachment_uploads AS u
        WHERE u.bound_report_id = p_report AND u.owner_id = v_bug.reporter_id
          AND u.state IN ('ready', 'retired')
        ORDER BY u.id FOR UPDATE
    ) AS locked;
    UPDATE public.bug_attachment_uploads AS u
    SET state = 'retired', retired_at = pg_catalog.clock_timestamp()
    WHERE u.id = ANY(v_retired) AND u.state = 'ready';
    DELETE FROM public.bug_comments AS c WHERE c.bug_report_id = p_report;
    DELETE FROM public.bug_reports AS b WHERE b.id = p_report;
    RETURN pg_catalog.jsonb_build_object('id', p_report, 'display_id', v_bug.display_id, 'retired', v_retired);
END;
$function$;
-- aap-statement-break
CREATE OR REPLACE FUNCTION yoao_labeling_v1.discussion_command(p_request jsonb)
RETURNS jsonb
LANGUAGE plpgsql
VOLATILE
PARALLEL UNSAFE
SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
SET TimeZone = 'UTC'
AS $function$
DECLARE
    v_operation text;
    v_keys text[];
    v_expected_keys text[];
    v_comment public.annotation_comments%ROWTYPE;
    v_feedback public.annotation_feedbacks%ROWTYPE;
    v_data jsonb;
    v_feedbacks jsonb;
    v_deleted integer;
    v_now timestamptz := transaction_timestamp();
BEGIN
    IF jsonb_typeof(p_request) IS DISTINCT FROM 'object'
       OR p_request ->> 'schema' IS DISTINCT FROM 'aap-labeling-discussion/v1'
       OR jsonb_typeof(p_request -> 'operation') IS DISTINCT FROM 'string' THEN
        RAISE EXCEPTION 'Invalid Labeling discussion request' USING ERRCODE = '22023';
    END IF;
    v_operation := p_request ->> 'operation';
    CASE v_operation
        WHEN 'create_comment' THEN
            v_expected_keys := ARRAY['schema', 'operation', 'comment_id', 'annotation_id', 'project_id', 'author_id', 'body', 'mentions', 'attachments', 'canvas_drawing', 'anchor'];
        WHEN 'lock_comment', 'soft_delete_comment', 'clear_comment_attachments' THEN
            v_expected_keys := ARRAY['schema', 'operation', 'comment_id'];
        WHEN 'delete_comments_for_tasks' THEN
            v_expected_keys := ARRAY['schema', 'operation', 'task_ids'];
        WHEN 'update_comment' THEN
            v_expected_keys := ARRAY['schema', 'operation', 'comment_id'];
            IF p_request ? 'body' THEN v_expected_keys := v_expected_keys || ARRAY['body']; END IF;
            IF p_request ? 'is_resolved' THEN v_expected_keys := v_expected_keys || ARRAY['is_resolved']; END IF;
        WHEN 'create_feedback' THEN
            v_expected_keys := ARRAY['schema', 'operation', 'feedback_id', 'author_id', 'kind', 'anchor_type', 'project_id', 'task_id', 'annotation_id', 'anchor_position', 'severity', 'title', 'body', 'attachments', 'thread_parent_id', 'canvas_drawing', 'mentions'];
        WHEN 'patch_feedback' THEN
            v_expected_keys := ARRAY['schema', 'operation', 'feedback_id', 'actor_id'];
            FOREACH v_operation IN ARRAY ARRAY['status', 'resolved_at', 'severity', 'title', 'body', 'mentions'] LOOP
                IF p_request ? v_operation THEN v_expected_keys := v_expected_keys || ARRAY[v_operation]; END IF;
            END LOOP;
            v_operation := p_request ->> 'operation';
        WHEN 'soft_delete_feedback' THEN
            v_expected_keys := ARRAY['schema', 'operation', 'feedback_id'];
        WHEN 'lock_feedback_lineage' THEN
            v_expected_keys := ARRAY['schema', 'operation', 'feedback_ids'];
        WHEN 'mirror_bug_report' THEN
            v_expected_keys := ARRAY['schema', 'operation', 'feedback_id', 'project_id', 'task_id', 'author_id', 'severity', 'title', 'body'];
        WHEN 'mirror_annotation_comment' THEN
            v_expected_keys := ARRAY['schema', 'operation', 'feedback_id', 'comment_id', 'annotation_id', 'task_id', 'project_id', 'author_id', 'body', 'attachments', 'mentions'];
        WHEN 'mirror_task_reject' THEN
            v_expected_keys := ARRAY['schema', 'operation', 'feedback_id', 'task_id', 'project_id', 'reviewer_id', 'severity', 'body'];
        ELSE
            RAISE EXCEPTION 'Invalid Labeling discussion operation' USING ERRCODE = '22023';
    END CASE;
    SELECT array_agg(key ORDER BY key) INTO v_keys
    FROM jsonb_object_keys(p_request) AS fields(key);
    SELECT array_agg(key ORDER BY key) INTO v_expected_keys
    FROM unnest(v_expected_keys) AS fields(key);
    IF v_keys IS DISTINCT FROM v_expected_keys THEN
        RAISE EXCEPTION 'Invalid Labeling discussion fields' USING ERRCODE = '22023';
    END IF;

    IF v_operation = 'create_comment' THEN
        IF jsonb_typeof(p_request -> 'body') IS DISTINCT FROM 'string'
           OR jsonb_typeof(p_request -> 'mentions') IS DISTINCT FROM 'array'
           OR jsonb_typeof(p_request -> 'attachments') IS DISTINCT FROM 'array'
           OR jsonb_typeof(p_request -> 'canvas_drawing') NOT IN ('object', 'null')
           OR jsonb_typeof(p_request -> 'anchor') NOT IN ('object', 'null')
           OR char_length(p_request ->> 'body') > 4000 THEN
            RAISE EXCEPTION 'Invalid Annotation comment payload' USING ERRCODE = '22023';
        END IF;
        IF btrim(p_request ->> 'body') = ''
           AND jsonb_array_length(p_request -> 'attachments') = 0
           AND COALESCE(jsonb_array_length(p_request -> 'canvas_drawing' -> 'shapes'), 0) = 0 THEN
            RAISE EXCEPTION USING ERRCODE = 'P0001', MESSAGE = 'aap_labeling_discussion_error',
                DETAIL = jsonb_build_object('status_code', 422,
                    'detail', '评论需至少包含正文、附件或画布批注之一')::text;
        END IF;
        INSERT INTO public.annotation_comments (
            id, annotation_id, project_id, author_id, body, mentions, attachments,
            canvas_drawing, anchor
        ) VALUES (
            (p_request ->> 'comment_id')::uuid,
            (p_request ->> 'annotation_id')::uuid,
            (p_request ->> 'project_id')::uuid,
            (p_request ->> 'author_id')::uuid,
            p_request ->> 'body', p_request -> 'mentions', p_request -> 'attachments',
            p_request -> 'canvas_drawing', p_request -> 'anchor'
        ) RETURNING * INTO v_comment;
        v_data := jsonb_build_object('comment', to_jsonb(v_comment));
    ELSIF v_operation IN ('lock_comment', 'update_comment', 'soft_delete_comment') THEN
        SELECT comment.* INTO v_comment
        FROM public.annotation_comments AS comment
        WHERE comment.id = (p_request ->> 'comment_id')::uuid
        FOR UPDATE NOWAIT;
        IF NOT FOUND THEN
            RAISE EXCEPTION USING ERRCODE = 'P0001', MESSAGE = 'aap_labeling_discussion_error',
                DETAIL = jsonb_build_object('status_code', 404, 'detail', 'Comment not found')::text;
        END IF;
        IF v_operation = 'update_comment' THEN
            IF p_request ? 'body' AND jsonb_typeof(p_request -> 'body') IS DISTINCT FROM 'string' THEN
                RAISE EXCEPTION 'Invalid comment body' USING ERRCODE = '22023';
            END IF;
            IF p_request ? 'is_resolved' AND jsonb_typeof(p_request -> 'is_resolved') IS DISTINCT FROM 'boolean' THEN
                RAISE EXCEPTION 'Invalid comment resolution' USING ERRCODE = '22023';
            END IF;
            IF p_request ? 'body' AND (
                char_length(p_request ->> 'body') > 4000
                OR (btrim(p_request ->> 'body') = ''
                    AND jsonb_array_length(v_comment.attachments) = 0
                    AND COALESCE(jsonb_array_length(v_comment.canvas_drawing -> 'shapes'), 0) = 0)
            ) THEN
                RAISE EXCEPTION USING ERRCODE = 'P0001', MESSAGE = 'aap_labeling_discussion_error',
                    DETAIL = jsonb_build_object('status_code', 422,
                        'detail', '评论需至少包含正文、附件或画布批注之一')::text;
            END IF;
            IF (p_request ? 'body' AND p_request ->> 'body' IS DISTINCT FROM v_comment.body)
               OR (p_request ? 'is_resolved' AND (p_request ->> 'is_resolved')::boolean IS DISTINCT FROM v_comment.is_resolved) THEN
                UPDATE public.annotation_comments AS comment
                SET body = CASE WHEN p_request ? 'body' THEN p_request ->> 'body' ELSE comment.body END,
                    is_resolved = CASE WHEN p_request ? 'is_resolved' THEN (p_request ->> 'is_resolved')::boolean ELSE comment.is_resolved END,
                    updated_at = v_now
                WHERE comment.id = v_comment.id
                RETURNING * INTO v_comment;
            END IF;
        ELSIF v_operation = 'soft_delete_comment' THEN
            UPDATE public.annotation_comments AS comment
            SET is_active = false, updated_at = v_now
            WHERE comment.id = v_comment.id
            RETURNING * INTO v_comment;
        END IF;
        v_data := jsonb_build_object('comment', to_jsonb(v_comment));
    ELSIF v_operation = 'clear_comment_attachments' THEN
        UPDATE public.annotation_comments AS comment
        SET attachments = '[]'::jsonb, updated_at = v_now
        WHERE comment.id = (p_request ->> 'comment_id')::uuid
        RETURNING * INTO v_comment;
        v_data := CASE
            WHEN FOUND THEN jsonb_build_object('comment', to_jsonb(v_comment))
            ELSE '{}'::jsonb
        END;
    ELSIF v_operation = 'delete_comments_for_tasks' THEN
        IF jsonb_typeof(p_request -> 'task_ids') IS DISTINCT FROM 'array' THEN
            RAISE EXCEPTION 'Invalid comment task IDs' USING ERRCODE = '22023';
        END IF;
        DELETE FROM public.annotation_comments AS comment
        USING public.annotations AS annotation
        WHERE annotation.id = comment.annotation_id
          AND annotation.task_id IN (
              SELECT value::uuid
              FROM jsonb_array_elements_text(p_request -> 'task_ids')
          );
        GET DIAGNOSTICS v_deleted = ROW_COUNT;
        v_data := jsonb_build_object('deleted_comments', v_deleted);
    ELSIF v_operation IN ('create_feedback', 'mirror_bug_report', 'mirror_annotation_comment', 'mirror_task_reject') THEN
        IF v_operation = 'create_feedback' THEN
            IF jsonb_typeof(p_request -> 'attachments') IS DISTINCT FROM 'array'
               OR jsonb_typeof(p_request -> 'mentions') IS DISTINCT FROM 'array'
               OR jsonb_typeof(p_request -> 'body') IS DISTINCT FROM 'string'
               OR jsonb_typeof(p_request -> 'anchor_position') NOT IN ('object', 'null')
                OR jsonb_typeof(p_request -> 'canvas_drawing') NOT IN ('object', 'null')
                OR p_request ->> 'kind' NOT IN ('issue', 'comment', 'reject', 'bug')
                OR p_request ->> 'anchor_type' NOT IN ('project', 'task', 'annotation', 'pixel', 'point_cloud')
                OR char_length(COALESCE(p_request ->> 'severity', '')) > 16
                OR char_length(COALESCE(p_request ->> 'title', '')) > 500 THEN
                RAISE EXCEPTION 'Invalid Annotation feedback payload' USING ERRCODE = '22023';
            END IF;
            INSERT INTO public.annotation_feedbacks (
                id, kind, anchor_type, project_id, task_id, annotation_id,
                anchor_position, status, severity, title, body, author_id,
                attachments, mentions, canvas_drawing, thread_parent_id, is_active
            ) VALUES (
                (p_request ->> 'feedback_id')::uuid,
                p_request ->> 'kind', p_request ->> 'anchor_type',
                (p_request ->> 'project_id')::uuid,
                (p_request ->> 'task_id')::uuid,
                (p_request ->> 'annotation_id')::uuid,
                CASE WHEN jsonb_typeof(p_request -> 'anchor_position') = 'null' THEN NULL ELSE p_request -> 'anchor_position' END,
                'open', (p_request ->> 'severity'), (p_request ->> 'title'),
                p_request ->> 'body', (p_request ->> 'author_id')::uuid,
                p_request -> 'attachments', p_request -> 'mentions',
                p_request -> 'canvas_drawing', (p_request ->> 'thread_parent_id')::uuid, true
            ) RETURNING * INTO v_feedback;
        ELSIF v_operation = 'mirror_bug_report' THEN
            IF jsonb_typeof(p_request -> 'body') IS DISTINCT FROM 'string'
               OR char_length(COALESCE(p_request ->> 'severity', '')) > 16
               OR char_length(COALESCE(p_request ->> 'title', '')) > 500 THEN
                RAISE EXCEPTION 'Invalid mirrored bug report fields' USING ERRCODE = '22023';
            END IF;
            INSERT INTO public.annotation_feedbacks (
                id, kind, anchor_type, project_id, task_id, annotation_id,
                anchor_position, status, severity, title, body, author_id,
                attachments, mentions, thread_parent_id, is_active
            ) VALUES (
                (p_request ->> 'feedback_id')::uuid, 'bug',
                CASE WHEN p_request -> 'task_id' = 'null'::jsonb THEN 'project' ELSE 'task' END,
                (p_request ->> 'project_id')::uuid, (p_request ->> 'task_id')::uuid,
                NULL, NULL, 'open', p_request ->> 'severity', p_request ->> 'title',
                p_request ->> 'body', (p_request ->> 'author_id')::uuid,
                '[]'::jsonb, '[]'::jsonb, NULL, true
            ) RETURNING * INTO v_feedback;
        ELSIF v_operation = 'mirror_annotation_comment' THEN
            IF jsonb_typeof(p_request -> 'attachments') IS DISTINCT FROM 'array'
               OR jsonb_typeof(p_request -> 'mentions') IS DISTINCT FROM 'array'
               OR jsonb_typeof(p_request -> 'body') IS DISTINCT FROM 'string' THEN
                RAISE EXCEPTION 'Invalid mirrored comment payload' USING ERRCODE = '22023';
            END IF;
            INSERT INTO public.annotation_feedbacks (
                id, kind, anchor_type, project_id, task_id, annotation_id,
                anchor_position, status, severity, title, body, author_id,
                attachments, mentions, thread_parent_id, is_active
            ) VALUES (
                (p_request ->> 'feedback_id')::uuid, 'comment', 'annotation',
                (p_request ->> 'project_id')::uuid, (p_request ->> 'task_id')::uuid,
                (p_request ->> 'annotation_id')::uuid, NULL, 'open', NULL, NULL,
                p_request ->> 'body', (p_request ->> 'author_id')::uuid,
                p_request -> 'attachments', p_request -> 'mentions', NULL, true
            ) RETURNING * INTO v_feedback;
        ELSE
            IF jsonb_typeof(p_request -> 'body') IS DISTINCT FROM 'string'
               OR char_length(COALESCE(p_request ->> 'severity', '')) > 16 THEN
                RAISE EXCEPTION 'Invalid mirrored task rejection fields' USING ERRCODE = '22023';
            END IF;
            INSERT INTO public.annotation_feedbacks (
                id, kind, anchor_type, project_id, task_id, annotation_id,
                anchor_position, status, severity, title, body, author_id,
                attachments, mentions, thread_parent_id, is_active
            ) VALUES (
                (p_request ->> 'feedback_id')::uuid, 'reject', 'task',
                (p_request ->> 'project_id')::uuid, (p_request ->> 'task_id')::uuid,
                NULL, NULL, 'open', p_request ->> 'severity', NULL,
                p_request ->> 'body', (p_request ->> 'reviewer_id')::uuid,
                '[]'::jsonb, '[]'::jsonb, NULL, true
            ) RETURNING * INTO v_feedback;
        END IF;
        v_data := jsonb_build_object('feedback', to_jsonb(v_feedback));
    ELSIF v_operation = 'lock_feedback_lineage' THEN
        IF jsonb_typeof(p_request -> 'feedback_ids') IS DISTINCT FROM 'array' THEN
            RAISE EXCEPTION 'Invalid feedback lineage IDs' USING ERRCODE = '22023';
        END IF;
        SELECT COALESCE(jsonb_agg(to_jsonb(locked) ORDER BY locked.id), '[]'::jsonb)
        INTO v_feedbacks
        FROM (
            SELECT feedback.*
            FROM public.annotation_feedbacks AS feedback
            WHERE feedback.id IN (
                SELECT value::uuid
                FROM jsonb_array_elements_text(p_request -> 'feedback_ids')
            )
            ORDER BY feedback.id
            FOR UPDATE NOWAIT
        ) AS locked;
        v_data := jsonb_build_object('feedbacks', v_feedbacks);
    ELSIF v_operation IN ('patch_feedback', 'soft_delete_feedback') THEN
        SELECT feedback.* INTO v_feedback
        FROM public.annotation_feedbacks AS feedback
        WHERE feedback.id = (p_request ->> 'feedback_id')::uuid
        FOR UPDATE NOWAIT;
        IF NOT FOUND OR v_feedback.is_active IS NOT TRUE THEN
            RAISE EXCEPTION USING ERRCODE = 'P0001', MESSAGE = 'aap_labeling_discussion_error',
                DETAIL = jsonb_build_object('status_code', 404, 'detail', 'feedback not found')::text;
        END IF;
        IF v_operation = 'soft_delete_feedback' THEN
            UPDATE public.annotation_feedbacks AS feedback
            SET is_active = false, updated_at = v_now
            WHERE feedback.id = v_feedback.id
            RETURNING * INTO v_feedback;
        ELSE
            IF p_request ? 'status' AND jsonb_typeof(p_request -> 'status') IS DISTINCT FROM 'string' THEN
                RAISE EXCEPTION 'Invalid feedback status' USING ERRCODE = '22023';
            END IF;
            IF p_request ? 'severity' AND jsonb_typeof(p_request -> 'severity') IS DISTINCT FROM 'string' THEN
                RAISE EXCEPTION 'Invalid feedback severity' USING ERRCODE = '22023';
            END IF;
            IF p_request ? 'title' AND jsonb_typeof(p_request -> 'title') IS DISTINCT FROM 'string' THEN
                RAISE EXCEPTION 'Invalid feedback title' USING ERRCODE = '22023';
            END IF;
            IF p_request ? 'body' AND jsonb_typeof(p_request -> 'body') IS DISTINCT FROM 'string' THEN
                RAISE EXCEPTION 'Invalid feedback body' USING ERRCODE = '22023';
            END IF;
            IF p_request ? 'resolved_at' AND jsonb_typeof(p_request -> 'resolved_at') IS DISTINCT FROM 'string' THEN
                RAISE EXCEPTION 'Invalid feedback resolution timestamp' USING ERRCODE = '22023';
            END IF;
            IF p_request ? 'mentions' AND jsonb_typeof(p_request -> 'mentions') IS DISTINCT FROM 'array' THEN
                RAISE EXCEPTION 'Invalid feedback mentions' USING ERRCODE = '22023';
            END IF;
            IF (p_request ? 'status' AND p_request ->> 'status' NOT IN ('open', 'resolved', 'wont_fix'))
               OR (p_request ? 'severity' AND char_length(p_request ->> 'severity') > 16)
               OR (p_request ? 'title' AND char_length(p_request ->> 'title') > 500) THEN
                RAISE EXCEPTION 'Invalid feedback patch values' USING ERRCODE = '22023';
            END IF;
            IF p_request ? 'status'
               AND p_request ->> 'status' IS DISTINCT FROM v_feedback.status
               AND p_request ->> 'status' IN ('resolved', 'wont_fix')
               AND (NOT (p_request ? 'resolved_at') OR NOT (p_request ? 'actor_id')) THEN
                RAISE EXCEPTION 'Feedback resolution requires its UTC actor timestamp' USING ERRCODE = '22023';
            END IF;
            IF (p_request ? 'status' AND p_request ->> 'status' IS DISTINCT FROM v_feedback.status)
               OR (p_request ? 'severity' AND p_request ->> 'severity' IS DISTINCT FROM v_feedback.severity)
               OR (p_request ? 'title' AND p_request ->> 'title' IS DISTINCT FROM v_feedback.title)
               OR (p_request ? 'body' AND p_request ->> 'body' IS DISTINCT FROM v_feedback.body)
               OR (p_request ? 'mentions' AND p_request -> 'mentions' IS DISTINCT FROM v_feedback.mentions) THEN
                UPDATE public.annotation_feedbacks AS feedback
                SET status = CASE WHEN p_request ? 'status' THEN p_request ->> 'status' ELSE feedback.status END,
                    resolved_at = CASE
                        WHEN p_request ? 'status' AND p_request ->> 'status' IS DISTINCT FROM feedback.status
                            AND p_request ->> 'status' IN ('resolved', 'wont_fix')
                            THEN (p_request ->> 'resolved_at')::timestamptz
                        WHEN p_request ? 'status' AND p_request ->> 'status' IS DISTINCT FROM feedback.status THEN NULL
                        ELSE feedback.resolved_at END,
                    resolved_by_id = CASE
                        WHEN p_request ? 'status' AND p_request ->> 'status' IS DISTINCT FROM feedback.status
                            AND p_request ->> 'status' IN ('resolved', 'wont_fix')
                            THEN (p_request ->> 'actor_id')::uuid
                        WHEN p_request ? 'status' AND p_request ->> 'status' IS DISTINCT FROM feedback.status THEN NULL
                        ELSE feedback.resolved_by_id END,
                    severity = CASE WHEN p_request ? 'severity' THEN p_request ->> 'severity' ELSE feedback.severity END,
                    title = CASE WHEN p_request ? 'title' THEN p_request ->> 'title' ELSE feedback.title END,
                    body = CASE WHEN p_request ? 'body' THEN p_request ->> 'body' ELSE feedback.body END,
                    mentions = CASE
                        WHEN p_request ? 'mentions' THEN p_request -> 'mentions'
                        WHEN p_request ? 'body' AND p_request ->> 'body' IS DISTINCT FROM feedback.body THEN '[]'::jsonb
                        ELSE feedback.mentions END,
                    updated_at = v_now
                WHERE feedback.id = v_feedback.id
                RETURNING * INTO v_feedback;
            END IF;
        END IF;
        v_data := jsonb_build_object('feedback', to_jsonb(v_feedback));
    END IF;
    RETURN jsonb_build_object(
        'schema', 'aap-labeling-discussion/v1', 'ok', true,
        'request', p_request, 'data', v_data
    );
EXCEPTION
    WHEN lock_not_available THEN
        RAISE EXCEPTION USING ERRCODE = 'P0001', MESSAGE = 'aap_labeling_discussion_error',
            DETAIL = jsonb_build_object('status_code', 409,
                'detail', jsonb_build_object('reason', CASE
                    WHEN p_request ->> 'operation' LIKE '%comment%' THEN 'comment_busy'
                    ELSE 'feedback_busy' END))::text;
END;
$function$;
