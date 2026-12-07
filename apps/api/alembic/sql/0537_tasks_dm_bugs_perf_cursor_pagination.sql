CREATE INDEX IF NOT EXISTS ix_bug_reports_created_id_desc
    ON public.bug_reports (created_at DESC, id DESC);
-- aap-statement-break
CREATE INDEX IF NOT EXISTS ix_bug_reports_reporter_created_id_desc
    ON public.bug_reports (reporter_id, created_at DESC, id DESC);
-- aap-statement-break
CREATE INDEX IF NOT EXISTS ix_bug_reports_status_created_id_desc
    ON public.bug_reports (status, created_at DESC, id DESC);
-- aap-statement-break
CREATE INDEX IF NOT EXISTS ix_video_tracker_jobs_created_id_desc
    ON public.video_tracker_jobs (created_at DESC, id DESC);
-- aap-statement-break
CREATE INDEX IF NOT EXISTS ix_video_tracker_jobs_status_created_id_desc
    ON public.video_tracker_jobs (status, created_at DESC, id DESC);
-- aap-statement-break
CREATE INDEX IF NOT EXISTS ix_video_tracker_jobs_task_created_id
    ON public.video_tracker_jobs (task_id, created_at, id);
-- aap-statement-break
CREATE INDEX IF NOT EXISTS ix_annotation_comments_annotation_active_created_id_desc
    ON public.annotation_comments (annotation_id, created_at DESC, id DESC)
    WHERE is_active = true;
-- aap-statement-break
CREATE INDEX IF NOT EXISTS ix_annotation_feedbacks_project_active_created_id_desc
    ON public.annotation_feedbacks (project_id, created_at DESC, id DESC)
    WHERE is_active = true;
-- aap-statement-break
CREATE INDEX IF NOT EXISTS ix_annotation_feedbacks_task_active_created_id_desc
    ON public.annotation_feedbacks (task_id, created_at DESC, id DESC)
    WHERE is_active = true AND task_id IS NOT NULL;
-- aap-statement-break
CREATE INDEX IF NOT EXISTS ix_tasks_project_seq_created_id
    ON public.tasks (project_id, COALESCE(sequence_order, 2147483647), created_at, id);
-- aap-statement-break
CREATE INDEX IF NOT EXISTS ix_tasks_project_updated_id
    ON public.tasks (project_id, updated_at DESC, id ASC);
-- aap-statement-break
CREATE INDEX IF NOT EXISTS ix_predictions_task_created_id
    ON public.predictions (task_id, created_at, id);
-- aap-statement-break
CREATE INDEX IF NOT EXISTS ix_failed_predictions_created_id_desc
    ON public.failed_predictions (created_at DESC, id DESC);
-- aap-statement-break
CREATE INDEX IF NOT EXISTS ix_failed_predictions_active_created_id_desc
    ON public.failed_predictions (created_at DESC, id DESC)
    WHERE dismissed_at IS NULL;
-- aap-statement-break
CREATE INDEX IF NOT EXISTS ix_task_batches_status_updated_id_desc
    ON public.task_batches (status, updated_at DESC, id DESC);
-- aap-statement-break
CREATE INDEX IF NOT EXISTS ix_task_batches_project_status_updated_id_desc
    ON public.task_batches (project_id, status, updated_at DESC, id DESC);
-- aap-statement-break
CREATE INDEX IF NOT EXISTS ix_task_batches_annotator_status_created_id_desc
    ON public.task_batches (annotator_id, status, created_at DESC, id DESC);
-- aap-statement-break
CREATE INDEX IF NOT EXISTS ix_task_events_project_user_started_id_desc
    ON public.task_events (project_id, user_id, kind, started_at DESC, id DESC);
-- aap-statement-break
CREATE OR REPLACE FUNCTION yoao_diagnostics_v1.list_bug_reports_cursor(
    p_actor uuid,
    p_mine boolean,
    p_status text,
    p_severity text,
    p_route text,
    p_limit integer,
    p_after_created_at timestamp with time zone,
    p_after_id uuid,
    p_include_total boolean
)
RETURNS jsonb
LANGUAGE plpgsql VOLATILE SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $function$
DECLARE
    v_role text := yoao_diagnostics_v1._actor_role(p_actor, false);
    v_limit integer := LEAST(200, GREATEST(COALESCE(p_limit, 50), 1));
    v_rows jsonb;
    v_has_more boolean := false;
    v_total bigint := NULL;
BEGIN
    IF v_role IS NULL OR p_mine IS NULL OR (NOT p_mine AND v_role NOT IN ('super_admin', 'project_admin')) THEN
        RETURN '{"error":"authority"}'::jsonb;
    END IF;
    WITH page_raw AS (
        SELECT b AS report, b.id, b.created_at
        FROM public.bug_reports AS b
        WHERE (NOT p_mine OR b.reporter_id = p_actor)
          AND (NULLIF(p_status, '') IS NULL OR b.status = p_status)
          AND (NULLIF(p_severity, '') IS NULL OR b.severity = p_severity)
          AND (NULLIF(p_route, '') IS NULL OR b.route ILIKE '%' || p_route || '%')
          AND (
              p_after_created_at IS NULL
              OR (b.created_at, b.id) < (p_after_created_at, p_after_id)
          )
        ORDER BY b.created_at DESC, b.id DESC
        LIMIT v_limit + 1
    ), numbered AS (
        SELECT report, id, created_at, pg_catalog.row_number() OVER (ORDER BY created_at DESC, id DESC) AS rn
        FROM page_raw
    )
    SELECT
        COALESCE(
            pg_catalog.jsonb_agg(yoao_diagnostics_v1._bug_projection(n.report) ORDER BY n.created_at DESC, n.id DESC)
            FILTER (WHERE n.rn <= v_limit),
            '[]'::jsonb
        ),
        COALESCE(pg_catalog.bool_or(n.rn > v_limit), false)
    INTO v_rows, v_has_more
    FROM numbered AS n;

    IF COALESCE(p_include_total, p_after_created_at IS NULL) THEN
        SELECT pg_catalog.count(*)
        INTO v_total
        FROM public.bug_reports AS b
        WHERE (NOT p_mine OR b.reporter_id = p_actor)
          AND (NULLIF(p_status, '') IS NULL OR b.status = p_status)
          AND (NULLIF(p_severity, '') IS NULL OR b.severity = p_severity)
          AND (NULLIF(p_route, '') IS NULL OR b.route ILIKE '%' || p_route || '%');
    END IF;

    RETURN pg_catalog.jsonb_build_object(
        'reports', v_rows,
        'has_more', v_has_more,
        'total', v_total
    );
END;
$function$;
-- aap-statement-break
REVOKE ALL ON FUNCTION yoao_diagnostics_v1.list_bug_reports_cursor(
    uuid, boolean, text, text, text, integer, timestamp with time zone, uuid, boolean
) FROM PUBLIC;
