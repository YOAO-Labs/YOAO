DROP FUNCTION IF EXISTS yoao_jobs_v1.async_job_list_page_cursor_v2(
    uuid, text, text[], text[], uuid, text, integer, timestamp with time zone, uuid, boolean, boolean
);
-- aap-statement-break
DROP FUNCTION IF EXISTS yoao_jobs_v1.async_job_list_page_cursor(
    uuid, text, text[], text[], uuid, text, integer, timestamp with time zone, uuid
);
-- aap-statement-break
DROP FUNCTION IF EXISTS yoao_notifications_v1.inbox_page_cursor_scoped(
    uuid, text, boolean, integer, timestamp with time zone, uuid
);
-- aap-statement-break
DROP FUNCTION IF EXISTS yoao_notifications_v1.inbox_page_cursor(
    uuid, text, boolean, integer, timestamp with time zone, uuid
);
-- aap-statement-break
DROP INDEX IF EXISTS public.ix_async_jobs_user_created_id_desc;
-- aap-statement-break
DROP INDEX IF EXISTS public.ix_async_jobs_created_id_desc;
-- aap-statement-break
DROP INDEX IF EXISTS public.ix_notifications_user_unread_created_id_desc;
-- aap-statement-break
DROP INDEX IF EXISTS public.ix_notifications_user_created_id_desc;
