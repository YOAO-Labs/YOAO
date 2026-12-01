ALTER TABLE public.video_derivative_outputs
    DROP CONSTRAINT IF EXISTS ck_video_derivative_state,
    DROP CONSTRAINT IF EXISTS ck_video_derivative_publication,
    DROP CONSTRAINT IF EXISTS ck_video_derivative_lease,
    ALTER COLUMN state SET DEFAULT 'pending';
-- aap-statement-break
ALTER TABLE public.video_derivative_outputs DISABLE TRIGGER trg_video_derivative_output;
-- aap-statement-break
UPDATE public.video_derivative_outputs
SET state = 'pending'
WHERE state = 'building' AND lease_token IS NULL AND lease_expires_at IS NULL;
-- aap-statement-break
CREATE OR REPLACE FUNCTION public.guard_video_derivative_output()
RETURNS trigger
LANGUAGE plpgsql
AS $function$
BEGIN
    IF TG_OP = 'DELETE' THEN
        IF OLD.state <> 'deleted' THEN
            RAISE EXCEPTION 'Unsettled video output owners must be retained'
                USING ERRCODE = '23514', CONSTRAINT = 'ck_video_derivative_delete_guard';
        END IF;
        RETURN OLD;
    END IF;
    IF TG_OP = 'INSERT' THEN
        IF NEW.state <> 'pending' OR NEW.inventory IS NOT NULL
            OR NEW.result IS NOT NULL OR NEW.lease_token IS NOT NULL
            OR NEW.lease_expires_at IS NOT NULL
        THEN
            RAISE EXCEPTION 'New video outputs must begin unclaimed and pending'
                USING ERRCODE = '23514', CONSTRAINT = 'ck_video_derivative_initial';
        END IF;
        RETURN NEW;
    END IF;
    IF OLD.state = 'deleted' AND NEW IS DISTINCT FROM OLD THEN
        RAISE EXCEPTION 'Deleted video outputs are terminal'
            USING ERRCODE = '23514', CONSTRAINT = 'ck_video_derivative_terminal';
    END IF;
    IF ROW(NEW.id, NEW.dataset_item_id, NEW.kind, NEW.spec, NEW.original_ref,
            NEW.auth_ref, NEW.metadata_output_id, NEW.storage_ref, NEW.created_at)
       IS DISTINCT FROM
       ROW(OLD.id, OLD.dataset_item_id, OLD.kind, OLD.spec, OLD.original_ref,
            OLD.auth_ref, OLD.metadata_output_id, OLD.storage_ref, OLD.created_at)
    THEN
        RAISE EXCEPTION 'Video output identity and inputs are immutable'
            USING ERRCODE = '23514', CONSTRAINT = 'ck_video_derivative_facts_immutable';
    END IF;
    IF NOT (NEW.state = OLD.state
        OR (OLD.state = 'pending' AND NEW.state IN ('building', 'retiring'))
        OR (OLD.state = 'building' AND NEW.state IN ('ready', 'retiring'))
        OR (OLD.state = 'ready' AND NEW.state = 'retiring')
        OR (OLD.state = 'retiring' AND NEW.state = 'deleted'))
    THEN
        RAISE EXCEPTION 'Video output state cannot move backwards'
            USING ERRCODE = '23514', CONSTRAINT = 'ck_video_derivative_state_forward';
    END IF;
    IF ROW(NEW.lease_token, NEW.lease_expires_at)
        IS DISTINCT FROM ROW(OLD.lease_token, OLD.lease_expires_at)
        AND NOT (OLD.state = 'pending' AND NEW.state = 'building'
            AND OLD.lease_token IS NULL AND OLD.lease_expires_at IS NULL
            AND NEW.lease_token IS NOT NULL AND NEW.lease_expires_at IS NOT NULL)
    THEN
        RAISE EXCEPTION 'Video output lease may be claimed exactly once'
            USING ERRCODE = '23514', CONSTRAINT = 'ck_video_derivative_lease_once';
    END IF;
    IF ROW(NEW.inventory, NEW.result) IS DISTINCT FROM ROW(OLD.inventory, OLD.result)
        AND NOT (OLD.state = 'building' AND NEW.state = 'ready'
            AND OLD.inventory IS NULL AND OLD.result IS NULL
            AND NEW.inventory IS NOT NULL AND NEW.result IS NOT NULL)
    THEN
        RAISE EXCEPTION 'Video result and inventory are published exactly once'
            USING ERRCODE = '23514', CONSTRAINT = 'ck_video_derivative_publication_immutable';
    END IF;
    IF NEW.error_code IS DISTINCT FROM OLD.error_code
        AND NEW.state NOT IN ('pending', 'building', 'retiring')
    THEN
        RAISE EXCEPTION 'Video output errors may change only before publication or while retiring'
            USING ERRCODE = '23514', CONSTRAINT = 'ck_video_derivative_error_state';
    END IF;
    RETURN NEW;
END $function$;
-- aap-statement-break
ALTER TABLE public.video_derivative_outputs ENABLE TRIGGER trg_video_derivative_output;
-- aap-statement-break
ALTER TABLE public.video_derivative_outputs
    ADD CONSTRAINT ck_video_derivative_state
        CHECK (state IN ('pending', 'building', 'ready', 'retiring', 'deleted')),
    ADD CONSTRAINT ck_video_derivative_publication
        CHECK (COALESCE((state != 'ready' OR (inventory IS NOT NULL AND result IS NOT NULL))
            AND (state NOT IN ('pending', 'building') OR (inventory IS NULL AND result IS NULL))
            AND ((inventory IS NULL AND result IS NULL)
                OR (jsonb_typeof(inventory) = 'object'
                    AND inventory ?& ARRAY['schema','objects']
                    AND inventory - ARRAY['schema','objects']::text[] = '{}'::jsonb
                    AND inventory->'schema' = '1'::jsonb AND inventory->>'schema' = '1'
                    AND jsonb_typeof(inventory->'objects') = 'object'
                    AND jsonb_typeof(result) = 'object')), false)),
    ADD CONSTRAINT ck_video_derivative_lease
        CHECK (((lease_token IS NULL) = (lease_expires_at IS NULL))
            AND (state != 'pending' OR lease_token IS NULL)
            AND (state NOT IN ('building', 'ready') OR lease_token IS NOT NULL));
-- aap-statement-break
CREATE OR REPLACE FUNCTION yoao_assets_v1.legacy_video_attach_output(p_output uuid, p_slot uuid, p_previous uuid)
RETURNS boolean
LANGUAGE plpgsql VOLATILE PARALLEL UNSAFE SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $function$
DECLARE v_output public.video_derivative_outputs%ROWTYPE;
BEGIN
    SELECT output.* INTO v_output FROM public.video_derivative_outputs AS output
    WHERE output.id = p_output AND output.state = 'pending' AND output.lease_token IS NULL;
    IF NOT FOUND OR (v_output.kind = 'metadata') IS DISTINCT FROM (p_slot IS NULL) THEN
        RETURN false;
    END IF;
    IF v_output.kind = 'metadata' THEN
        UPDATE public.dataset_items AS item
        SET video_building_output_id = p_output, updated_at = pg_catalog.now()
        WHERE item.id = v_output.dataset_item_id AND item.file_type = 'video'
          AND item.video_building_output_id IS NOT DISTINCT FROM p_previous;
    ELSIF NOT EXISTS (
        SELECT 1 FROM public.dataset_items AS item
        WHERE item.id = v_output.dataset_item_id AND item.file_type = 'video'
          AND item.video_output_id = v_output.metadata_output_id
    ) THEN
        RETURN false;
    ELSIF v_output.kind = 'frame' THEN
        UPDATE public.video_frame_cache AS slot
        SET output_id = p_output, status = 'pending', storage_key = NULL,
            byte_size = NULL, error = NULL, updated_at = pg_catalog.now()
        WHERE slot.id = p_slot AND slot.dataset_item_id = v_output.dataset_item_id
          AND slot.frame_index = (v_output.spec ->> 'frame_index')::integer
          AND slot.width = (v_output.spec ->> 'width')::integer
          AND slot.format = v_output.spec ->> 'format'
          AND slot.output_id IS NOT DISTINCT FROM p_previous;
    ELSE
        UPDATE public.video_chunks AS slot
        SET output_id = p_output, status = 'pending', storage_key = NULL,
            byte_size = NULL, error = NULL, generation_mode = NULL, diagnostics = '{}'::jsonb,
            start_frame = (v_output.spec ->> 'start_frame')::integer,
            end_frame = (v_output.spec ->> 'end_frame')::integer,
            start_pts_ms = (v_output.spec ->> 'start_pts_ms')::integer,
            end_pts_ms = (v_output.spec ->> 'end_pts_ms')::integer, updated_at = pg_catalog.now()
        WHERE slot.id = p_slot AND slot.dataset_item_id = v_output.dataset_item_id
          AND slot.chunk_id = (v_output.spec ->> 'chunk_id')::integer
          AND slot.output_id IS NOT DISTINCT FROM p_previous;
    END IF;
    RETURN FOUND;
END;
$function$;
-- aap-statement-break
CREATE OR REPLACE FUNCTION yoao_assets_v1.legacy_video_locate_pending(p_output uuid)
RETURNS TABLE (id uuid, dataset_item_id uuid, kind text, spec jsonb, auth_ref jsonb, original_ref jsonb)
LANGUAGE sql STABLE PARALLEL UNSAFE SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $function$
    SELECT output.id, output.dataset_item_id, output.kind::text, output.spec, output.auth_ref, output.original_ref
    FROM public.video_derivative_outputs AS output
    WHERE output.id = p_output AND output.state = 'pending' AND output.lease_token IS NULL;
$function$;
-- aap-statement-break
CREATE OR REPLACE FUNCTION yoao_assets_v1.legacy_video_claim_attempt(p_output uuid, p_token uuid, p_ttl integer)
RETURNS TABLE (lease_expires_at timestamptz, updated_at timestamptz)
LANGUAGE sql VOLATILE PARALLEL UNSAFE SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $function$
    UPDATE public.video_derivative_outputs AS output
    SET state = 'building',
        lease_token = p_token,
        lease_expires_at = pg_catalog.clock_timestamp() + pg_catalog.make_interval(secs => p_ttl),
        updated_at = pg_catalog.now()
    WHERE output.id = p_output AND output.state = 'pending' AND p_token IS NOT NULL
      AND p_ttl BETWEEN 1 AND 1800 AND output.lease_token IS NULL AND output.lease_expires_at IS NULL
      AND yoao_assets_v1._legacy_video_building_link(output)
    RETURNING output.lease_expires_at, output.updated_at;
$function$;
-- aap-statement-break
CREATE OR REPLACE FUNCTION yoao_assets_v1.legacy_video_abandoned_attempts(p_now timestamptz, p_limit integer)
RETURNS SETOF uuid
LANGUAGE sql STABLE PARALLEL UNSAFE SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $function$
    SELECT output.id FROM public.video_derivative_outputs AS output
    WHERE output.state IN ('pending', 'building')
      AND yoao_assets_v1._legacy_video_expired(output, p_now)
      AND yoao_assets_v1._legacy_video_idle(output.id)
      AND yoao_assets_v1.fixture_media_ordinary_gc('video_output', output.id, 0)
    ORDER BY output.updated_at, output.id
    LIMIT CASE WHEN p_limit BETWEEN 1 AND 1000 THEN p_limit ELSE 0 END;
$function$;
-- aap-statement-break
CREATE OR REPLACE FUNCTION yoao_assets_v1.legacy_video_expire_attempt(p_output uuid, p_now timestamptz)
RETURNS TABLE (id uuid, state text, lease_token uuid, error_code text, result jsonb, storage_ref jsonb)
LANGUAGE plpgsql VOLATILE PARALLEL UNSAFE SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $function$
DECLARE v_output public.video_derivative_outputs%ROWTYPE;
BEGIN
    v_output := yoao_assets_v1._legacy_video_gc_lock(p_output);
    IF v_output.id IS NULL OR v_output.state NOT IN ('pending', 'building')
       OR yoao_assets_v1._legacy_video_expired(v_output, p_now) IS DISTINCT FROM true
       OR NOT yoao_assets_v1._legacy_video_idle(p_output) THEN
        RETURN;
    END IF;
    IF v_output.kind = 'metadata' THEN
        UPDATE public.dataset_items AS item
        SET video_building_output_id = NULL, updated_at = pg_catalog.now()
        WHERE item.id = v_output.dataset_item_id AND item.video_building_output_id = p_output;
    ELSIF v_output.kind = 'frame' THEN
        UPDATE public.video_frame_cache AS slot
        SET output_id = NULL, status = 'pending', storage_key = NULL,
            byte_size = NULL, error = NULL, updated_at = pg_catalog.now()
        WHERE slot.dataset_item_id = v_output.dataset_item_id
          AND slot.output_id = p_output AND slot.status = 'pending';
    ELSE
        UPDATE public.video_chunks AS slot
        SET output_id = NULL, status = 'pending', storage_key = NULL, byte_size = NULL,
            error = NULL, generation_mode = NULL, diagnostics = '{}'::jsonb, updated_at = pg_catalog.now()
        WHERE slot.dataset_item_id = v_output.dataset_item_id
          AND slot.output_id = p_output AND slot.status = 'pending';
    END IF;
    RETURN QUERY UPDATE public.video_derivative_outputs AS output
    SET state = 'retiring', error_code = COALESCE(NULLIF(output.error_code, ''), 'lease_expired')
    WHERE output.id = p_output
    RETURNING output.id, output.state::text, output.lease_token, output.error_code::text,
        output.result, output.storage_ref;
END;
$function$;
-- aap-statement-break
CREATE OR REPLACE FUNCTION yoao_assets_v1.legacy_video_retirement_candidates(
    p_now timestamptz, p_cutoff timestamptz, p_limit integer
)
RETURNS SETOF uuid
LANGUAGE sql STABLE PARALLEL UNSAFE SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $function$
    SELECT output.id FROM public.video_derivative_outputs AS output
    WHERE output.state <> 'deleted' AND output.updated_at < p_cutoff
      AND (output.state NOT IN ('pending', 'building') OR yoao_assets_v1._legacy_video_expired(output, p_now))
      AND yoao_assets_v1._legacy_video_unreferenced(output.id)
      AND yoao_assets_v1._legacy_video_idle(output.id)
      AND yoao_assets_v1.fixture_media_ordinary_gc('video_output', output.id, 0)
    ORDER BY output.updated_at, output.id
    LIMIT CASE WHEN p_limit BETWEEN 1 AND 1000 THEN p_limit ELSE 0 END;
$function$;
-- aap-statement-break
CREATE OR REPLACE FUNCTION yoao_assets_v1.legacy_video_begin_sweep(
    p_output uuid, p_now timestamptz, p_cutoff timestamptz
)
RETURNS TABLE (id uuid, dataset_item_id uuid, kind text, spec jsonb, original_ref jsonb,
    auth_ref jsonb, metadata_output_id uuid, storage_ref jsonb, state text,
    lease_token uuid, lease_expires_at timestamptz, inventory jsonb, result jsonb,
    error_code text, created_at timestamptz, updated_at timestamptz, fixture_request_versions jsonb,
    published boolean)
LANGUAGE plpgsql VOLATILE PARALLEL UNSAFE SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $function$
DECLARE v_output public.video_derivative_outputs%ROWTYPE;
BEGIN
    v_output := yoao_assets_v1._legacy_video_gc_lock(p_output);
    IF v_output.id IS NULL OR v_output.state = 'deleted' OR p_cutoff IS NULL
       OR p_now IS NULL OR p_cutoff > p_now - interval '3600 seconds'
       OR v_output.updated_at >= p_cutoff
       OR (v_output.state IN ('pending', 'building')
           AND yoao_assets_v1._legacy_video_expired(v_output, p_now) IS DISTINCT FROM true)
       OR NOT yoao_assets_v1._legacy_video_unreferenced(p_output)
       OR NOT yoao_assets_v1._legacy_video_idle(p_output) THEN
        RETURN;
    END IF;
    RETURN QUERY UPDATE public.video_derivative_outputs AS output
    SET state = 'retiring', updated_at = CASE WHEN output.state = 'ready' THEN p_now ELSE output.updated_at END
    WHERE output.id = p_output
    RETURNING output.id, output.dataset_item_id, output.kind::text, output.spec, output.original_ref,
        output.auth_ref, output.metadata_output_id, output.storage_ref, output.state::text,
        output.lease_token, output.lease_expires_at, output.inventory, output.result,
        output.error_code::text, output.created_at, output.updated_at, output.fixture_request_versions,
        v_output.state = 'ready';
END;
$function$;
-- aap-statement-break
CREATE OR REPLACE FUNCTION yoao_assets_v1.guard_fixture_media_output_mutation()
RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER
SET search_path = pg_catalog, pg_temp AS $function$
DECLARE v_kind text; v_birth yoao_assets_v1.fixture_media_births%ROWTYPE;
    v_root uuid; v_root_state text; v_state text;
BEGIN
    v_kind := CASE TG_TABLE_NAME WHEN 'thumbnail_outputs' THEN 'thumbnail'
        WHEN 'image_pyramid_outputs' THEN 'pyramid_output'
        WHEN 'video_derivative_outputs' THEN 'video_output' END;
    SELECT * INTO v_birth FROM yoao_assets_v1.fixture_media_births
    WHERE owner_kind=v_kind AND owner_id=OLD.id AND generation=0;
    IF NOT FOUND THEN
        IF TG_OP='DELETE' THEN RETURN OLD; END IF;
        RETURN NEW;
    END IF;
    IF TG_OP='DELETE' THEN
        IF v_kind='video_output' AND OLD.state='deleted' AND EXISTS (
            SELECT 1 FROM yoao_assets_v1.fixture_video_output_anchors AS anchor
            WHERE anchor.output_id=OLD.id AND anchor.run_id=v_birth.run_id
              AND anchor.dataset_id=v_birth.dataset_id AND anchor.item_id=v_birth.item_id
              AND anchor.snapshot=pg_catalog.to_jsonb(OLD)
        ) AND COALESCE((
            SELECT pg_catalog.pg_has_role(SESSION_USER,pg_catalog.pg_get_userbyid(c.relowner),'MEMBER')
            FROM pg_catalog.pg_class AS c WHERE c.oid=pg_catalog.to_regclass('public.fixture_export_zip_retirements')
        ),false) THEN RETURN OLD; END IF;
        RAISE EXCEPTION USING ERRCODE='23514', MESSAGE='fixture_media_output_retained';
    END IF;
    SELECT COALESCE(parent_run_id,id) INTO v_root FROM yoao_fixture_v1.fixture_runs WHERE id=v_birth.run_id;
    SELECT state INTO v_root_state FROM yoao_fixture_v1.fixture_runs
    WHERE id=v_root AND parent_run_id IS NULL FOR SHARE;
    SELECT state INTO v_state FROM yoao_fixture_v1.fixture_runs
    WHERE id=v_birth.run_id AND COALESCE(parent_run_id,id)=v_root FOR SHARE;
    IF v_root_state='open' AND v_state='open' THEN RETURN NEW; END IF;
    IF v_root_state IN ('open','sealing') AND v_state='sealing' AND v_birth.dataset_id IS NOT NULL THEN
        IF NOT pg_catalog.pg_try_advisory_xact_lock_shared(
            pg_catalog.hashtextextended('aap-fixture-media:retirement:' || v_birth.dataset_id::text,0)
        ) THEN
            RAISE EXCEPTION USING ERRCODE='55P03', MESSAGE='fixture_media_retirement_busy';
        END IF;
        IF yoao_jobs_v1.fixture_media_retirement_started(v_birth.run_id,v_birth.dataset_id) IS FALSE THEN
            RETURN NEW;
        END IF;
    END IF;
    IF v_root_state NOT IN ('open','sealing') OR v_state IS DISTINCT FROM 'sealing'
       OR v_birth.dataset_id IS NULL
       OR yoao_jobs_v1.fixture_media_retirement_current(v_birth.run_id,v_birth.dataset_id) IS DISTINCT FROM true
       OR NOT ((OLD.state IN ('pending','building','ready','failed') AND NEW.state='retiring')
            OR (OLD.state='retiring' AND NEW.state='deleted'))
       OR (CASE WHEN v_kind='thumbnail' THEN
            (pg_catalog.to_jsonb(NEW)-'state'-'retired_at') IS DISTINCT FROM
            (pg_catalog.to_jsonb(OLD)-'state'-'retired_at')
            OR (pg_catalog.to_jsonb(OLD) ->> 'retired_at' IS NOT NULL
                AND pg_catalog.to_jsonb(NEW) -> 'retired_at' IS DISTINCT FROM pg_catalog.to_jsonb(OLD) -> 'retired_at')
            OR (NEW.state='retiring' AND pg_catalog.to_jsonb(NEW) ->> 'retired_at' IS NULL)
           ELSE (pg_catalog.to_jsonb(NEW)-'state') IS DISTINCT FROM (pg_catalog.to_jsonb(OLD)-'state') END)
    THEN RAISE EXCEPTION USING ERRCODE='23514', MESSAGE='fixture_media_output_sealed'; END IF;
    RETURN NEW;
END;
$function$;
-- aap-statement-break
CREATE OR REPLACE FUNCTION yoao_assets_v1.transition_fixture_media_output(
    p_run uuid,p_dataset uuid,p_token uuid,p_kind text,p_owner uuid,p_expected text,p_next text
) RETURNS boolean LANGUAGE plpgsql VOLATILE SECURITY DEFINER
SET search_path = pg_catalog, pg_temp AS $function$
DECLARE v_manifest jsonb;
BEGIN
    IF yoao_jobs_v1.fixture_media_retirement_authorized(p_run,p_dataset,p_token) IS DISTINCT FROM true
       OR NOT ((p_expected IN ('pending','building','ready','failed') AND p_next='retiring')
            OR (p_expected='retiring' AND p_next='deleted')) THEN RETURN false; END IF;
    v_manifest := yoao_assets_v1.fixture_media_output_inventory(p_run,p_dataset,p_token,p_kind,p_owner);
    IF v_manifest ->> 'state' IS DISTINCT FROM p_expected
       OR (p_next='deleted' AND yoao_assets_v1.fixture_media_output_retirement_done(
           p_run,p_dataset,p_token,p_kind,p_owner) IS DISTINCT FROM true) THEN RETURN false; END IF;
    IF p_kind='thumbnail' THEN
        UPDATE public.thumbnail_outputs SET state=p_next,retired_at=COALESCE(retired_at,pg_catalog.now())
        WHERE id=p_owner AND state=p_expected;
    ELSIF p_kind='pyramid_output' THEN
        UPDATE public.image_pyramid_outputs SET state=p_next WHERE id=p_owner AND state=p_expected;
    ELSIF p_kind='video_output' THEN
        UPDATE public.video_derivative_outputs SET state=p_next WHERE id=p_owner AND state=p_expected;
    ELSE RETURN false; END IF;
    RETURN FOUND;
END;
$function$;
-- aap-statement-break
CREATE OR REPLACE FUNCTION yoao_assets_v1.reuse_fixture_screenshot_producer(p_id uuid,p_output uuid)
RETURNS text LANGUAGE plpgsql VOLATILE SECURITY DEFINER
SET search_path = pg_catalog, pg_temp AS $function$
DECLARE v_admission yoao_assets_v1.fixture_screenshot_producer_admissions%ROWTYPE;
BEGIN
    SELECT * INTO v_admission FROM yoao_assets_v1.fixture_screenshot_producer_admissions WHERE id=p_id FOR UPDATE;
    IF NOT FOUND OR yoao_jobs_v1.fixture_media_principal_matches(v_admission.run_id) IS DISTINCT FROM true
       OR yoao_assets_v1.fixture_native_source_lock_held(v_admission.business_pid,p_id) IS DISTINCT FROM true THEN RETURN 'blocked'; END IF;
    IF v_admission.state='reused' AND v_admission.output_id=p_output THEN RETURN 'reused'; END IF;
    IF v_admission.state='rejected' AND v_admission.output_id=p_output THEN RETURN 'unqualified'; END IF;
    IF v_admission.state<>'admitted' OR EXISTS (
        SELECT 1 FROM yoao_assets_v1.fixture_media_births WHERE producer_admission_id=p_id
    ) OR EXISTS (
        SELECT 1 FROM yoao_assets_v1.fixture_independent_media_births WHERE delivery_id=v_admission.delivery_id
    ) OR NOT EXISTS (
        SELECT 1 FROM yoao_assets_v1.fixture_screenshot_producer_candidates AS candidate
        JOIN public.video_derivative_outputs AS output ON output.id=candidate.output_id
        WHERE candidate.admission_id=p_id AND output.id=p_output
          AND output.dataset_item_id=v_admission.item_id AND output.kind='metadata'
          AND output.state IN ('pending','building','ready')
          AND output.dataset_item_id::text=candidate.snapshot ->> 'dataset_item_id'
          AND output.kind=candidate.snapshot ->> 'kind'
          AND output.original_ref IS NOT DISTINCT FROM candidate.snapshot -> 'original_ref'
          AND output.auth_ref IS NOT DISTINCT FROM candidate.snapshot -> 'auth_ref'
          AND output.storage_ref IS NOT DISTINCT FROM candidate.snapshot -> 'storage_ref'
          AND output.metadata_output_id IS NOT DISTINCT FROM (candidate.snapshot ->> 'metadata_output_id')::uuid
          AND yoao_assets_v1.media_source_binding('dataset_item',v_admission.item_id,output.original_ref)
              @> pg_catalog.jsonb_build_object('ownership','fixture','run_id',v_admission.run_id,
                                               'dataset_id',v_admission.dataset_id,'item_id',v_admission.item_id)
    ) THEN RETURN 'blocked'; END IF;
    IF NOT EXISTS (
        SELECT 1 FROM yoao_assets_v1.fixture_media_births AS birth
        WHERE birth.owner_kind='video_output' AND birth.owner_id=p_output AND birth.generation=0
          AND birth.run_id=v_admission.run_id AND birth.dataset_id=v_admission.dataset_id
          AND birth.item_id=v_admission.item_id
    ) THEN
        UPDATE yoao_assets_v1.fixture_screenshot_producer_admissions
        SET state='rejected',output_id=p_output WHERE id=p_id AND state='admitted';
        RETURN CASE WHEN FOUND THEN 'unqualified' ELSE 'blocked' END;
    END IF;
    UPDATE yoao_assets_v1.fixture_screenshot_producer_admissions
    SET state='reused',output_id=p_output WHERE id=p_id AND state='admitted';
    RETURN CASE WHEN FOUND THEN 'reused' ELSE 'blocked' END;
END;
$function$;
-- aap-statement-break
UPDATE public.image_pyramid_generations
SET status = 'failed',
    error_code = COALESCE(NULLIF(error_code, ''), 'missing_output'),
    lease_token = NULL,
    lease_expires_at = NULL
WHERE status = 'ready' AND output_id IS NULL AND (manifest_key IS NULL OR overview_key IS NULL);
-- aap-statement-break
UPDATE public.image_pyramid_generations
SET error_code = NULL
WHERE status = 'ready' AND error_code IS NOT NULL;
-- aap-statement-break
UPDATE public.image_pyramid_generations
SET lease_token = NULL, lease_expires_at = NULL
WHERE status IN ('pending', 'ready', 'failed')
  AND (lease_token IS NOT NULL OR lease_expires_at IS NOT NULL);
-- aap-statement-break
UPDATE public.image_pyramid_generations
SET attempts = GREATEST(attempts, 0)
WHERE attempts < 0;
-- aap-statement-break
ALTER TABLE public.image_pyramid_generations
    DROP CONSTRAINT IF EXISTS ck_image_pyramid_generation_ready_output,
    DROP CONSTRAINT IF EXISTS ck_image_pyramid_generation_nonbuilding_lease,
    DROP CONSTRAINT IF EXISTS ck_image_pyramid_generation_attempts_nonnegative,
    ADD CONSTRAINT ck_image_pyramid_generation_ready_output
        CHECK (status <> 'ready' OR ((output_id IS NOT NULL OR (manifest_key IS NOT NULL AND overview_key IS NOT NULL)) AND error_code IS NULL)),
    ADD CONSTRAINT ck_image_pyramid_generation_nonbuilding_lease
        CHECK (status NOT IN ('pending', 'ready', 'failed') OR (lease_token IS NULL AND lease_expires_at IS NULL)),
    ADD CONSTRAINT ck_image_pyramid_generation_attempts_nonnegative
        CHECK (attempts >= 0);
-- aap-statement-break
CREATE OR REPLACE FUNCTION yoao_assets_v1.reap_expired_image_pyramid_generations(
    p_now timestamptz, p_limit integer
)
RETURNS integer
LANGUAGE plpgsql VOLATILE SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $function$
DECLARE
    v_row record;
    v_count integer := 0;
BEGIN
    FOR v_row IN
        SELECT g.asset_id, g.generation
        FROM public.image_pyramid_generations AS g
        WHERE (g.status = 'building' AND g.lease_expires_at IS NOT NULL AND g.lease_expires_at <= p_now)
           OR (g.status = 'pending' AND g.updated_at <= p_now - interval '30 minutes')
        ORDER BY COALESCE(g.lease_expires_at, g.updated_at), g.asset_id, g.generation
        FOR UPDATE SKIP LOCKED
        LIMIT GREATEST(1, LEAST(COALESCE(p_limit, 100), 200))
    LOOP
        UPDATE public.image_pyramid_generations AS g
        SET status = 'failed',
            error_code = 'lease_expired',
            lease_token = NULL,
            lease_expires_at = NULL,
            updated_at = p_now
        WHERE g.asset_id = v_row.asset_id AND g.generation = v_row.generation;

        UPDATE public.image_pyramid_assets AS a
        SET building_generation = NULL, updated_at = p_now
        WHERE a.id = v_row.asset_id AND a.building_generation = v_row.generation;

        UPDATE public.image_pyramid_outputs AS o
        SET state = 'retiring', updated_at = p_now
        WHERE o.asset_id = v_row.asset_id AND o.generation = v_row.generation AND o.state = 'building';

        v_count := v_count + 1;
    END LOOP;
    RETURN v_count;
END;
$function$;
-- aap-statement-break
REVOKE ALL ON FUNCTION yoao_assets_v1.reap_expired_image_pyramid_generations(timestamptz, integer) FROM PUBLIC;
-- aap-statement-break
CREATE OR REPLACE FUNCTION yoao_assets_v1._cancel_image_source_work(
    p_owner_kind text, p_owner_id uuid, p_reason text
)
RETURNS timestamptz
LANGUAGE plpgsql VOLATILE PARALLEL UNSAFE SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $function$
DECLARE
    v_job public.asset_image_jobs%ROWTYPE;
    v_asset public.image_pyramid_assets%ROWTYPE;
    v_generation public.image_pyramid_generations%ROWTYPE;
    v_deadline timestamptz := pg_catalog.statement_timestamp();
    v_prefix text;
    v_grace integer;
BEGIN
    IF p_owner_kind IS NULL OR p_owner_kind NOT IN ('dataset_item', 'task')
       OR p_owner_id IS NULL OR p_reason IS NULL
       OR pg_catalog.char_length(p_reason) NOT BETWEEN 1 AND 64 THEN
        RAISE EXCEPTION USING ERRCODE = '22023', MESSAGE = 'invalid image cancellation scope';
    END IF;
    FOR v_job IN
        SELECT job.* FROM public.asset_image_jobs AS job
        WHERE job.owner_kind = p_owner_kind AND job.owner_id = p_owner_id
        ORDER BY job.job_id FOR UPDATE NOWAIT
    LOOP
        v_deadline := GREATEST(v_deadline, COALESCE(v_job.lease_expires_at, v_deadline));
        IF v_job.output_prefix IS NOT NULL THEN
            PERFORM yoao_assets_v1._queue_image_garbage(
                v_job.output_prefix, p_reason,
                GREATEST(pg_catalog.statement_timestamp(), v_job.lease_expires_at)
            );
        END IF;
        IF v_job.status IN ('pending', 'running') THEN
            UPDATE public.asset_image_jobs AS job
            SET status = 'canceled', error_code = 'source_changed',
                error_detail = p_reason, completed_at = pg_catalog.clock_timestamp(),
                updated_at = pg_catalog.clock_timestamp(),
                last_lease_token = CASE WHEN v_job.lease_token IS NOT NULL
                    THEN v_job.lease_token ELSE job.last_lease_token END,
                last_outcome = CASE WHEN v_job.lease_token IS NOT NULL
                    THEN 'source_changed' ELSE job.last_outcome END,
                lease_owner = NULL, lease_token = NULL, lease_expires_at = NULL
            WHERE job.job_id = v_job.job_id;
        END IF;
    END LOOP;
    FOR v_asset IN
        SELECT asset.* FROM public.image_pyramid_assets AS asset
        WHERE (p_owner_kind = 'dataset_item' AND asset.dataset_item_id = p_owner_id)
           OR (p_owner_kind = 'task' AND asset.task_id = p_owner_id)
        ORDER BY asset.id FOR UPDATE NOWAIT
    LOOP
        FOR v_generation IN
            SELECT generation.* FROM public.image_pyramid_generations AS generation
            WHERE generation.asset_id = v_asset.id
            ORDER BY generation.generation FOR UPDATE NOWAIT
        LOOP
            IF v_generation.status = 'building'
               AND v_generation.lease_expires_at IS NULL THEN
                RAISE lock_not_available USING MESSAGE = 'pyramid writer lease is unproven';
            END IF;
            v_deadline := GREATEST(v_deadline, COALESCE(v_generation.lease_expires_at, v_deadline));
            IF v_generation.output_id IS NOT NULL THEN
                IF yoao_assets_v1._image_saved_output_prefix(
                        v_asset.id, v_generation.generation, v_generation.output_id,
                        false) IS NULL THEN
                    RAISE EXCEPTION USING ERRCODE = '23514',
                        MESSAGE = 'pyramid output retirement receipt unproven';
                END IF;
            ELSE
                v_prefix := COALESCE(v_generation.output_prefix,
                    'image-pyramids/' || v_asset.id::text || '/g' || v_generation.generation::text || '/');
                v_grace := COALESCE((v_generation.policy ->> 'gc_grace_hours')::integer, 24);
                PERFORM yoao_assets_v1._queue_image_garbage(v_prefix, p_reason,
                    GREATEST(v_deadline,
                        pg_catalog.statement_timestamp() + pg_catalog.make_interval(hours => v_grace))
                );
            END IF;
            IF v_generation.status IN ('pending', 'building') THEN
                UPDATE public.image_pyramid_generations AS generation
                SET status = 'failed', error_code = 'source_changed',
                    lease_token = NULL, lease_expires_at = NULL,
                    updated_at = pg_catalog.clock_timestamp()
                WHERE generation.asset_id = v_asset.id
                  AND generation.generation = v_generation.generation;
            END IF;
        END LOOP;
        UPDATE public.image_pyramid_assets AS asset
        SET active_generation = NULL, building_generation = NULL,
            updated_at = pg_catalog.clock_timestamp()
        WHERE asset.id = v_asset.id;
    END LOOP;
    RETURN v_deadline;
END;
$function$;
-- aap-statement-break
REVOKE ALL ON FUNCTION yoao_assets_v1._cancel_image_source_work(text, uuid, text) FROM PUBLIC;
-- aap-statement-break
CREATE OR REPLACE FUNCTION yoao_jobs_v1.expired_media_backfill_job_ids(
    p_at timestamptz, p_limit integer
)
RETURNS SETOF uuid
LANGUAGE sql STABLE SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $function$
    SELECT j.id
    FROM public.async_jobs AS j
    WHERE j.kind = 'media_backfill'
      AND j.status = 'running'
      AND (
          (
              j.payload IS NOT NULL
              AND pg_catalog.jsonb_typeof(j.payload -> 'lease_expires_at') = 'string'
              AND (j.payload ->> 'lease_expires_at')::timestamptz <= p_at
          )
          OR (
              (j.payload IS NULL OR NOT (j.payload ? 'lease_expires_at'))
              AND COALESCE(j.started_at, j.created_at) <= p_at - interval '1 hour'
          )
      )
    ORDER BY COALESCE(j.started_at, j.created_at), j.id
    LIMIT GREATEST(1, LEAST(COALESCE(p_limit, 100), 200))
$function$;
-- aap-statement-break
REVOKE ALL ON FUNCTION yoao_jobs_v1.expired_media_backfill_job_ids(timestamptz, integer) FROM PUBLIC;
-- aap-statement-break
UPDATE public.storage_usage_snapshots
SET attempt_status = 'never'
WHERE attempt_status NOT IN ('never','pending','running','completed','failed','cancelled');
-- aap-statement-break
UPDATE public.storage_usage_snapshots
SET object_count = CASE WHEN object_count < 0 THEN 0 ELSE object_count END,
    total_size_bytes = CASE WHEN total_size_bytes < 0 THEN 0 ELSE total_size_bytes END
WHERE object_count < 0 OR total_size_bytes < 0;
-- aap-statement-break
ALTER TABLE public.storage_usage_snapshots
    DROP CONSTRAINT IF EXISTS ck_usage_snapshot_status,
    DROP CONSTRAINT IF EXISTS ck_usage_snapshot_counts,
    ADD CONSTRAINT ck_usage_snapshot_status
        CHECK (attempt_status IN ('never','pending','running','completed','failed','cancelled')),
    ADD CONSTRAINT ck_usage_snapshot_counts
        CHECK ((object_count IS NULL OR object_count >= 0) AND (total_size_bytes IS NULL OR total_size_bytes >= 0));
-- aap-statement-break
UPDATE public.storage_usage_inventories
SET status = 'failed', lease_until = NULL
WHERE status IN ('pending', 'running') AND async_job_id IS NULL;
-- aap-statement-break
UPDATE public.storage_usage_inventories
SET lease_until = COALESCE(lease_until, started_at + interval '60 seconds')
WHERE status IN ('pending', 'running') AND lease_until IS NULL;
-- aap-statement-break
UPDATE public.storage_usage_inventories
SET lease_until = NULL
WHERE status IN ('never','completed','failed','cancelled') AND lease_until IS NOT NULL;
-- aap-statement-break
UPDATE public.storage_usage_inventories
SET bucket_index = GREATEST(bucket_index, 0),
    success_count = GREATEST(success_count, 0),
    failed_count = GREATEST(failed_count, 0),
    generation = GREATEST(generation, 0)
WHERE bucket_index < 0 OR success_count < 0 OR failed_count < 0 OR generation < 0;
-- aap-statement-break
ALTER TABLE public.storage_usage_inventories
    DROP CONSTRAINT IF EXISTS ck_usage_inventory_status,
    DROP CONSTRAINT IF EXISTS ck_usage_inventory_lifecycle,
    DROP CONSTRAINT IF EXISTS ck_usage_inventory_counts,
    ADD CONSTRAINT ck_usage_inventory_status
        CHECK (status IN ('never','pending','running','completed','failed','cancelled')),
    ADD CONSTRAINT ck_usage_inventory_lifecycle
        CHECK (
            (status IN ('pending','running') AND async_job_id IS NOT NULL AND lease_until IS NOT NULL)
            OR (status IN ('never','completed','failed','cancelled') AND lease_until IS NULL)
        ),
    ADD CONSTRAINT ck_usage_inventory_counts
        CHECK (bucket_index >= 0 AND success_count >= 0 AND failed_count >= 0 AND generation >= 0);
-- aap-statement-break
UPDATE public.storage_usage_schedules
SET enabled = false, next_due_at = NULL, pause_reason = NULL
WHERE status = 'off' AND (enabled OR next_due_at IS NOT NULL OR pause_reason IS NOT NULL);
-- aap-statement-break
UPDATE public.storage_usage_schedules
SET enabled = true,
    next_due_at = COALESCE(next_due_at, pg_catalog.clock_timestamp()),
    pause_reason = NULL
WHERE status = 'active' AND (NOT enabled OR next_due_at IS NULL OR pause_reason IS NOT NULL);
-- aap-statement-break
UPDATE public.storage_usage_schedules
SET enabled = true,
    next_due_at = NULL,
    pause_reason = COALESCE(NULLIF(pause_reason, ''), 'configuration_changed')
WHERE status = 'paused' AND (NOT enabled OR next_due_at IS NOT NULL OR pause_reason IS NULL);
-- aap-statement-break
ALTER TABLE public.storage_usage_schedules
    DROP CONSTRAINT IF EXISTS ck_usage_schedule_state_binding,
    ADD CONSTRAINT ck_usage_schedule_state_binding
        CHECK (
            (status = 'off' AND NOT enabled AND next_due_at IS NULL AND pause_reason IS NULL)
            OR (status = 'active' AND enabled AND next_due_at IS NOT NULL AND pause_reason IS NULL)
            OR (status = 'paused' AND enabled AND next_due_at IS NULL AND pause_reason IS NOT NULL)
        );
-- aap-statement-break
ALTER TABLE public.original_cache_entries
    DROP CONSTRAINT IF EXISTS ck_original_cache_state,
    DROP CONSTRAINT IF EXISTS ck_original_cache_quarantined_error,
    ADD CONSTRAINT ck_original_cache_state
        CHECK (state IN ('uploading','ready','deleting','quarantined')),
    ADD CONSTRAINT ck_original_cache_quarantined_error
        CHECK (state <> 'quarantined' OR error_code IS NOT NULL);
-- aap-statement-break
CREATE OR REPLACE FUNCTION yoao_assets_v1.original_cache_charge(p_location uuid)
RETURNS numeric LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, pg_temp
AS $function$
    SELECT coalesce(sum(e.size_bytes), 0)
    FROM public.original_cache_entries e
    WHERE e.scope_location_id = p_location AND e.state <> 'quarantined'
$function$;
-- aap-statement-break
CREATE OR REPLACE FUNCTION yoao_assets_v1.due_original_cache_checks(p_checked timestamptz, p_limit integer)
RETURNS SETOF uuid LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, pg_temp
AS $function$
    SELECT e.id
    FROM public.original_cache_entries e
    WHERE e.state <> 'quarantined' AND e.next_check_at <= p_checked
    ORDER BY e.next_check_at, e.last_accessed_at, e.id
    LIMIT LEAST(p_limit, 500)
$function$;
-- aap-statement-break
CREATE OR REPLACE FUNCTION yoao_assets_v1.quarantine_original_cache_entry(
    p_entry uuid, p_error text, p_checked timestamptz
)
RETURNS boolean LANGUAGE sql VOLATILE SECURITY DEFINER SET search_path = pg_catalog, pg_temp
AS $function$
    WITH quarantined AS (
        UPDATE public.original_cache_entries
        SET state = 'quarantined',
            error_code = COALESCE(NULLIF(p_error, ''), 'storage_identity_changed'),
            next_check_at = p_checked
        WHERE id = p_entry AND state = 'deleting'
        RETURNING 1
    ) SELECT EXISTS (SELECT FROM quarantined);
$function$;
-- aap-statement-break
REVOKE ALL ON FUNCTION yoao_assets_v1.quarantine_original_cache_entry(uuid, text, timestamptz) FROM PUBLIC;
