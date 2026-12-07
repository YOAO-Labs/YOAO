CREATE INDEX IF NOT EXISTS ix_notifications_user_created_id_desc
    ON public.notifications (user_id, created_at DESC, id DESC);
-- aap-statement-break
CREATE INDEX IF NOT EXISTS ix_notifications_user_unread_created_id_desc
    ON public.notifications (user_id, created_at DESC, id DESC)
    WHERE read_at IS NULL;
-- aap-statement-break
CREATE INDEX IF NOT EXISTS ix_async_jobs_created_id_desc
    ON public.async_jobs (created_at DESC, id DESC);
-- aap-statement-break
CREATE INDEX IF NOT EXISTS ix_async_jobs_user_created_id_desc
    ON public.async_jobs (user_id, created_at DESC, id DESC);
-- aap-statement-break
CREATE OR REPLACE FUNCTION yoao_notifications_v1.inbox_page_cursor(
    p_actor_id uuid,
    p_platform_role text,
    p_unread_only boolean,
    p_limit integer,
    p_cursor_created_at timestamp with time zone,
    p_cursor_id uuid
)
RETURNS SETOF yoao_notifications_v1.notification_facts
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $function$
    SELECT notification.id,
           notification.user_id,
           notification.type,
           notification.target_type,
           notification.target_id,
           notification.payload,
           notification.read_at,
           notification.created_at
    FROM yoao_notifications_v1._visible_inbox_rows(
        p_actor_id,
        p_platform_role
    ) AS notification
    WHERE (NOT p_unread_only OR notification.read_at IS NULL)
      AND (
          p_cursor_created_at IS NULL
          OR (notification.created_at, notification.id) < (p_cursor_created_at, p_cursor_id)
      )
    ORDER BY notification.created_at DESC, notification.id DESC
    LIMIT p_limit
$function$;
-- aap-statement-break
REVOKE ALL ON FUNCTION
    yoao_notifications_v1.inbox_page_cursor(
        uuid, text, boolean, integer, timestamp with time zone, uuid
    )
    FROM PUBLIC;
-- aap-statement-break
CREATE OR REPLACE FUNCTION yoao_notifications_v1.inbox_page_cursor_scoped(
    p_actor_id uuid,
    p_platform_role text,
    p_unread_only boolean,
    p_limit integer,
    p_cursor_created_at timestamp with time zone,
    p_cursor_id uuid
)
RETURNS SETOF yoao_notifications_v1.notification_facts
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $function$
    SELECT notification.id,
           notification.user_id,
           notification.type,
           notification.target_type,
           notification.target_id,
           notification.payload,
           notification.read_at,
           notification.created_at
    FROM yoao_notifications_v1._visible_inbox_rows_scoped(
        p_actor_id,
        p_platform_role
    ) AS notification
    WHERE (NOT p_unread_only OR notification.read_at IS NULL)
      AND (
          p_cursor_created_at IS NULL
          OR (notification.created_at, notification.id) < (p_cursor_created_at, p_cursor_id)
      )
    ORDER BY notification.created_at DESC, notification.id DESC
    LIMIT p_limit
$function$;
-- aap-statement-break
REVOKE ALL ON FUNCTION
    yoao_notifications_v1.inbox_page_cursor_scoped(
        uuid, text, boolean, integer, timestamp with time zone, uuid
    )
    FROM PUBLIC;
-- aap-statement-break
CREATE OR REPLACE FUNCTION yoao_jobs_v1.async_job_list_page_cursor(
    p_actor_id uuid,
    p_platform_role text,
    p_statuses text[],
    p_kinds text[],
    p_project_id uuid,
    p_search_pattern text,
    p_limit integer,
    p_cursor_created_at timestamp with time zone,
    p_cursor_id uuid
)
RETURNS TABLE(
    id uuid,
    kind character varying,
    project_id uuid,
    retained_project_id uuid,
    user_id uuid,
    status character varying,
    progress_pct integer,
    payload jsonb,
    result jsonb,
    error_message text,
    celery_task_id character varying,
    started_at timestamp with time zone,
    completed_at timestamp with time zone,
    created_at timestamp with time zone,
    updated_at timestamp with time zone
)
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $function$
    SELECT job.id,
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
    FROM yoao_jobs_v1._async_job_list_rows(
        p_actor_id,
        p_platform_role,
        p_statuses,
        p_kinds,
        p_project_id,
        p_search_pattern
    ) AS job
    WHERE (
        p_cursor_created_at IS NULL
        OR (job.created_at, job.id) < (p_cursor_created_at, p_cursor_id)
    )
    ORDER BY job.created_at DESC, job.id DESC
    LIMIT p_limit
$function$;
-- aap-statement-break
REVOKE ALL ON FUNCTION yoao_jobs_v1.async_job_list_page_cursor(
    uuid, text, text[], text[], uuid, text, integer, timestamp with time zone, uuid
) FROM PUBLIC;
-- aap-statement-break
CREATE OR REPLACE FUNCTION yoao_jobs_v1.async_job_list_page_cursor_v2(
    p_actor_id uuid,
    p_platform_role text,
    p_statuses text[],
    p_kinds text[],
    p_project_id uuid,
    p_search_pattern text,
    p_limit integer,
    p_cursor_created_at timestamp with time zone,
    p_cursor_id uuid,
    p_include_platform_storage boolean,
    p_include_dataset_jobs boolean
)
RETURNS TABLE(
    id uuid,
    kind character varying,
    project_id uuid,
    retained_project_id uuid,
    user_id uuid,
    status character varying,
    progress_pct integer,
    payload jsonb,
    result jsonb,
    error_message text,
    celery_task_id character varying,
    started_at timestamp with time zone,
    completed_at timestamp with time zone,
    created_at timestamp with time zone,
    updated_at timestamp with time zone
)
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $function$
    SELECT job.id,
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
    FROM yoao_jobs_v1._async_job_list_rows_v2(
        p_actor_id,
        p_platform_role,
        p_statuses,
        p_kinds,
        p_project_id,
        p_search_pattern,
        p_include_platform_storage,
        p_include_dataset_jobs
    ) AS job
    WHERE (
        p_cursor_created_at IS NULL
        OR (job.created_at, job.id) < (p_cursor_created_at, p_cursor_id)
    )
    ORDER BY job.created_at DESC, job.id DESC
    LIMIT p_limit
$function$;
-- aap-statement-break
REVOKE ALL ON FUNCTION yoao_jobs_v1.async_job_list_page_cursor_v2(
    uuid, text, text[], text[], uuid, text, integer, timestamp with time zone, uuid, boolean, boolean
) FROM PUBLIC;
