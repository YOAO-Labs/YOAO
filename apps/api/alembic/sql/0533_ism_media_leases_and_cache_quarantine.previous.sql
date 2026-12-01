DROP FUNCTION IF EXISTS yoao_assets_v1.quarantine_original_cache_entry(uuid, text, timestamptz);
-- aap-statement-break
CREATE OR REPLACE FUNCTION yoao_assets_v1.original_cache_charge(p_location uuid)
RETURNS numeric LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, pg_temp
AS $function$
    SELECT coalesce(sum(e.size_bytes), 0) FROM public.original_cache_entries e WHERE e.scope_location_id = p_location
$function$;
-- aap-statement-break
CREATE OR REPLACE FUNCTION yoao_assets_v1.due_original_cache_checks(p_checked timestamptz, p_limit integer)
RETURNS SETOF uuid LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, pg_temp
AS $function$
    SELECT e.id FROM public.original_cache_entries e WHERE e.next_check_at <= p_checked
        ORDER BY e.next_check_at, e.last_accessed_at, e.id LIMIT LEAST(p_limit, 500)
$function$;
-- aap-statement-break
UPDATE public.original_cache_entries SET state = 'deleting' WHERE state = 'quarantined';
-- aap-statement-break
ALTER TABLE public.original_cache_entries
    DROP CONSTRAINT IF EXISTS ck_original_cache_quarantined_error,
    DROP CONSTRAINT IF EXISTS ck_original_cache_state,
    ADD CONSTRAINT ck_original_cache_state
        CHECK (state IN ('uploading','ready','deleting'));
-- aap-statement-break
ALTER TABLE public.storage_usage_schedules
    DROP CONSTRAINT IF EXISTS ck_usage_schedule_state_binding;
-- aap-statement-break
ALTER TABLE public.storage_usage_inventories
    DROP CONSTRAINT IF EXISTS ck_usage_inventory_status,
    DROP CONSTRAINT IF EXISTS ck_usage_inventory_lifecycle,
    DROP CONSTRAINT IF EXISTS ck_usage_inventory_counts;
-- aap-statement-break
ALTER TABLE public.storage_usage_snapshots
    DROP CONSTRAINT IF EXISTS ck_usage_snapshot_status,
    DROP CONSTRAINT IF EXISTS ck_usage_snapshot_counts;
-- aap-statement-break
DROP FUNCTION IF EXISTS yoao_jobs_v1.expired_media_backfill_job_ids(timestamptz, integer);
-- aap-statement-break
DROP FUNCTION IF EXISTS yoao_assets_v1.reap_expired_image_pyramid_generations(timestamptz, integer);
-- aap-statement-break
ALTER TABLE public.image_pyramid_generations
    DROP CONSTRAINT IF EXISTS ck_image_pyramid_generation_ready_output,
    DROP CONSTRAINT IF EXISTS ck_image_pyramid_generation_nonbuilding_lease,
    DROP CONSTRAINT IF EXISTS ck_image_pyramid_generation_attempts_nonnegative;
-- aap-statement-break
ALTER TABLE public.video_derivative_outputs
    DROP CONSTRAINT IF EXISTS ck_video_derivative_state,
    DROP CONSTRAINT IF EXISTS ck_video_derivative_publication,
    DROP CONSTRAINT IF EXISTS ck_video_derivative_lease,
    ALTER COLUMN state SET DEFAULT 'building';
-- aap-statement-break
ALTER TABLE public.video_derivative_outputs DISABLE TRIGGER trg_video_derivative_output;
-- aap-statement-break
UPDATE public.video_derivative_outputs
SET state = 'building'
WHERE state = 'pending';
-- aap-statement-break
CREATE OR REPLACE FUNCTION public.guard_video_derivative_output()
RETURNS trigger
LANGUAGE plpgsql
AS $function$
BEGIN
    IF TG_OP='DELETE' THEN
        IF OLD.state <> 'deleted' THEN
            RAISE EXCEPTION 'Unsettled video output owners must be retained'
                USING ERRCODE='23514', CONSTRAINT='ck_video_derivative_delete_guard';
        END IF;
        RETURN OLD;
    END IF;
    IF TG_OP='INSERT' THEN
        IF NEW.state <> 'building' OR NEW.inventory IS NOT NULL
            OR NEW.result IS NOT NULL OR NEW.lease_token IS NOT NULL
            OR NEW.lease_expires_at IS NOT NULL
        THEN
            RAISE EXCEPTION 'New video outputs must begin unclaimed and building'
                USING ERRCODE='23514', CONSTRAINT='ck_video_derivative_initial';
        END IF;
        RETURN NEW;
    END IF;
    IF OLD.state='deleted' AND NEW IS DISTINCT FROM OLD THEN
        RAISE EXCEPTION 'Deleted video outputs are terminal'
            USING ERRCODE='23514', CONSTRAINT='ck_video_derivative_terminal';
    END IF;
    IF ROW(NEW.id,NEW.dataset_item_id,NEW.kind,NEW.spec,NEW.original_ref,
            NEW.auth_ref,NEW.metadata_output_id,NEW.storage_ref,NEW.created_at)
       IS DISTINCT FROM
       ROW(OLD.id,OLD.dataset_item_id,OLD.kind,OLD.spec,OLD.original_ref,
            OLD.auth_ref,OLD.metadata_output_id,OLD.storage_ref,OLD.created_at)
    THEN
        RAISE EXCEPTION 'Video output identity and inputs are immutable'
            USING ERRCODE='23514', CONSTRAINT='ck_video_derivative_facts_immutable';
    END IF;
    IF NOT (NEW.state=OLD.state
        OR (OLD.state='building' AND NEW.state IN ('ready','retiring'))
        OR (OLD.state='ready' AND NEW.state='retiring')
        OR (OLD.state='retiring' AND NEW.state='deleted'))
    THEN
        RAISE EXCEPTION 'Video output state cannot move backwards'
            USING ERRCODE='23514', CONSTRAINT='ck_video_derivative_state_forward';
    END IF;
    IF ROW(NEW.lease_token,NEW.lease_expires_at)
        IS DISTINCT FROM ROW(OLD.lease_token,OLD.lease_expires_at)
        AND NOT (OLD.state='building' AND NEW.state='building'
            AND OLD.lease_token IS NULL AND OLD.lease_expires_at IS NULL
            AND NEW.lease_token IS NOT NULL AND NEW.lease_expires_at IS NOT NULL)
    THEN
        RAISE EXCEPTION 'Video output lease may be claimed exactly once'
            USING ERRCODE='23514', CONSTRAINT='ck_video_derivative_lease_once';
    END IF;
    IF ROW(NEW.inventory,NEW.result) IS DISTINCT FROM ROW(OLD.inventory,OLD.result)
        AND NOT (OLD.state='building' AND NEW.state='ready'
            AND OLD.inventory IS NULL AND OLD.result IS NULL
            AND NEW.inventory IS NOT NULL AND NEW.result IS NOT NULL)
    THEN
        RAISE EXCEPTION 'Video result and inventory are published exactly once'
            USING ERRCODE='23514', CONSTRAINT='ck_video_derivative_publication_immutable';
    END IF;
    IF NEW.error_code IS DISTINCT FROM OLD.error_code
        AND NEW.state NOT IN ('building','retiring')
    THEN
        RAISE EXCEPTION 'Video output errors may change only before publication or while retiring'
            USING ERRCODE='23514', CONSTRAINT='ck_video_derivative_error_state';
    END IF;
    RETURN NEW;
END $function$;
-- aap-statement-break
ALTER TABLE public.video_derivative_outputs ENABLE TRIGGER trg_video_derivative_output;
-- aap-statement-break
ALTER TABLE public.video_derivative_outputs
    ADD CONSTRAINT ck_video_derivative_state
        CHECK (state IN ('building', 'ready', 'retiring', 'deleted')),
    ADD CONSTRAINT ck_video_derivative_publication
        CHECK (COALESCE((state != 'ready' OR (inventory IS NOT NULL AND result IS NOT NULL))
            AND (state != 'building' OR (inventory IS NULL AND result IS NULL))
            AND ((inventory IS NULL AND result IS NULL)
                OR (jsonb_typeof(inventory) = 'object'
                    AND inventory ?& ARRAY['schema','objects']
                    AND inventory - ARRAY['schema','objects']::text[] = '{}'::jsonb
                    AND inventory->'schema' = '1'::jsonb AND inventory->>'schema' = '1'
                    AND jsonb_typeof(inventory->'objects') = 'object'
                    AND jsonb_typeof(result) = 'object')), false)),
    ADD CONSTRAINT ck_video_derivative_lease
        CHECK (((lease_token IS NULL) = (lease_expires_at IS NULL))
            AND (state != 'ready' OR lease_token IS NOT NULL));
