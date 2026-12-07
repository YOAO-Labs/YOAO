ALTER TABLE public.video_tracker_jobs
    DROP CONSTRAINT IF EXISTS ck_video_tracker_jobs_status,
    DROP CONSTRAINT IF EXISTS ck_video_tracker_jobs_execution_state,
    DROP CONSTRAINT IF EXISTS ck_video_tracker_jobs_review_state,
    DROP CONSTRAINT IF EXISTS ck_video_tracker_jobs_state_projection,
    DROP CONSTRAINT IF EXISTS ck_video_tracker_jobs_terminal_review_clean,
    DROP CONSTRAINT IF EXISTS ck_video_tracker_jobs_bounds;
-- aap-statement-break
DROP TRIGGER IF EXISTS trg_video_tracker_jobs_sync_orthogonal_states ON public.video_tracker_jobs;
-- aap-statement-break
DROP FUNCTION IF EXISTS public.sync_video_tracker_job_orthogonal_states();
-- aap-statement-break
ALTER TABLE public.video_tracker_jobs
    DROP COLUMN IF EXISTS review_state,
    DROP COLUMN IF EXISTS execution_state;
