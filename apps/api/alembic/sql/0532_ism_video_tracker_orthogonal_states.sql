ALTER TABLE public.video_tracker_jobs
    ADD COLUMN IF NOT EXISTS execution_state varchar(20) NOT NULL DEFAULT 'queued',
    ADD COLUMN IF NOT EXISTS review_state varchar(20) NOT NULL DEFAULT 'none';
-- aap-statement-break
UPDATE public.video_tracker_jobs
SET staged_result = NULL
WHERE status IN ('accepted', 'discarded') AND staged_result IS NOT NULL;
-- aap-statement-break
UPDATE public.video_tracker_jobs
SET execution_state = CASE
        WHEN status IN ('queued', 'running', 'completed', 'failed', 'cancelled') THEN status
        WHEN cancel_requested_at IS NOT NULL THEN 'cancelled'
        ELSE 'completed'
    END,
    review_state = CASE
        WHEN status IN ('pending_review', 'partially_reviewed', 'accepted', 'discarded') THEN status
        WHEN status = 'cancelled'
             AND staged_result IS NOT NULL
             AND pg_catalog.jsonb_typeof(staged_result -> 'results') = 'array'
             AND pg_catalog.jsonb_array_length(staged_result -> 'results') > 0
            THEN 'pending_review'
        ELSE 'none'
    END,
    revision = GREATEST(revision, 1);
-- aap-statement-break
CREATE OR REPLACE FUNCTION public.sync_video_tracker_job_orthogonal_states()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = pg_catalog, pg_temp
AS $function$
DECLARE
    v_has_staged boolean := (
        NEW.staged_result IS NOT NULL
        AND pg_catalog.jsonb_typeof(NEW.staged_result -> 'results') = 'array'
        AND pg_catalog.jsonb_array_length(NEW.staged_result -> 'results') > 0
    );
BEGIN
    IF NEW.status IN ('queued', 'running', 'completed', 'failed') THEN
        NEW.execution_state := NEW.status;
        NEW.review_state := 'none';
    ELSIF NEW.status = 'cancelled' THEN
        NEW.execution_state := 'cancelled';
        NEW.review_state := CASE WHEN v_has_staged THEN 'pending_review' ELSE 'none' END;
    ELSIF NEW.status IN ('pending_review', 'partially_reviewed', 'accepted', 'discarded') THEN
        IF TG_OP = 'UPDATE' AND OLD.execution_state IN ('completed', 'cancelled') THEN
            NEW.execution_state := OLD.execution_state;
        ELSIF NEW.execution_state NOT IN ('completed', 'cancelled') THEN
            NEW.execution_state := CASE
                WHEN NEW.cancel_requested_at IS NOT NULL THEN 'cancelled'
                ELSE 'completed'
            END;
        END IF;
        NEW.review_state := NEW.status;
    END IF;
    RETURN NEW;
END;
$function$;
-- aap-statement-break
DROP TRIGGER IF EXISTS trg_video_tracker_jobs_sync_orthogonal_states ON public.video_tracker_jobs;
-- aap-statement-break
CREATE TRIGGER trg_video_tracker_jobs_sync_orthogonal_states
BEFORE INSERT OR UPDATE OF status, staged_result, cancel_requested_at, execution_state, review_state
ON public.video_tracker_jobs
FOR EACH ROW
EXECUTE FUNCTION public.sync_video_tracker_job_orthogonal_states();
-- aap-statement-break
ALTER TABLE public.video_tracker_jobs
    DROP CONSTRAINT IF EXISTS ck_video_tracker_jobs_status,
    DROP CONSTRAINT IF EXISTS ck_video_tracker_jobs_execution_state,
    DROP CONSTRAINT IF EXISTS ck_video_tracker_jobs_review_state,
    DROP CONSTRAINT IF EXISTS ck_video_tracker_jobs_state_projection,
    DROP CONSTRAINT IF EXISTS ck_video_tracker_jobs_terminal_review_clean,
    DROP CONSTRAINT IF EXISTS ck_video_tracker_jobs_bounds,
    ADD CONSTRAINT ck_video_tracker_jobs_status
        CHECK (status IN ('queued','running','completed','failed','cancelled','pending_review','partially_reviewed','accepted','discarded')),
    ADD CONSTRAINT ck_video_tracker_jobs_execution_state
        CHECK (execution_state IN ('queued','running','completed','failed','cancelled')),
    ADD CONSTRAINT ck_video_tracker_jobs_review_state
        CHECK (review_state IN ('none','pending_review','partially_reviewed','accepted','discarded')),
    ADD CONSTRAINT ck_video_tracker_jobs_state_projection
        CHECK (
            (status IN ('queued','running','completed','failed') AND execution_state = status AND review_state = 'none')
            OR (status = 'cancelled' AND execution_state = 'cancelled' AND review_state IN ('none','pending_review'))
            OR (status IN ('pending_review','partially_reviewed','accepted','discarded') AND execution_state IN ('completed','cancelled') AND review_state = status)
        ),
    ADD CONSTRAINT ck_video_tracker_jobs_terminal_review_clean
        CHECK (review_state NOT IN ('accepted','discarded') OR staged_result IS NULL),
    ADD CONSTRAINT ck_video_tracker_jobs_bounds
        CHECK (from_frame >= 0 AND to_frame >= from_frame AND revision >= 1);
-- aap-statement-break
CREATE OR REPLACE VIEW yoao_labeling_v1.video_tracker_job_rows
WITH (security_barrier = true)
AS
SELECT
    id, task_id, dataset_item_id, annotation_id, segment_id, target_class_name,
    target_tool_unit_id, created_by, status, job_kind, track_id_snapshot,
    correction_frame, model_key, direction, from_frame, to_frame, prompt,
    staged_result, revision, event_channel, celery_task_id,
    cancel_requested_at, started_at, completed_at, error_message, created_at,
    updated_at, execution_state, review_state
FROM public.video_tracker_jobs;
