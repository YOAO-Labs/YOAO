DROP FUNCTION IF EXISTS yoao_diagnostics_v1.list_bug_reports_cursor(
    uuid, boolean, text, text, text, integer, timestamp with time zone, uuid, boolean
);
-- aap-statement-break
DROP INDEX IF EXISTS public.ix_task_events_project_user_started_id_desc;
-- aap-statement-break
DROP INDEX IF EXISTS public.ix_task_batches_annotator_status_created_id_desc;
-- aap-statement-break
DROP INDEX IF EXISTS public.ix_task_batches_project_status_updated_id_desc;
-- aap-statement-break
DROP INDEX IF EXISTS public.ix_task_batches_status_updated_id_desc;
-- aap-statement-break
DROP INDEX IF EXISTS public.ix_failed_predictions_active_created_id_desc;
-- aap-statement-break
DROP INDEX IF EXISTS public.ix_failed_predictions_created_id_desc;
-- aap-statement-break
DROP INDEX IF EXISTS public.ix_predictions_task_created_id;
-- aap-statement-break
DROP INDEX IF EXISTS public.ix_tasks_project_updated_id;
-- aap-statement-break
DROP INDEX IF EXISTS public.ix_tasks_project_seq_created_id;
-- aap-statement-break
DROP INDEX IF EXISTS public.ix_annotation_feedbacks_task_active_created_id_desc;
-- aap-statement-break
DROP INDEX IF EXISTS public.ix_annotation_feedbacks_project_active_created_id_desc;
-- aap-statement-break
DROP INDEX IF EXISTS public.ix_annotation_comments_annotation_active_created_id_desc;
-- aap-statement-break
DROP INDEX IF EXISTS public.ix_video_tracker_jobs_task_created_id;
-- aap-statement-break
DROP INDEX IF EXISTS public.ix_video_tracker_jobs_status_created_id_desc;
-- aap-statement-break
DROP INDEX IF EXISTS public.ix_video_tracker_jobs_created_id_desc;
-- aap-statement-break
DROP INDEX IF EXISTS public.ix_bug_reports_status_created_id_desc;
-- aap-statement-break
DROP INDEX IF EXISTS public.ix_bug_reports_reporter_created_id_desc;
-- aap-statement-break
DROP INDEX IF EXISTS public.ix_bug_reports_created_id_desc;
