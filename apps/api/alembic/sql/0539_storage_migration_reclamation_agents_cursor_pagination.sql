CREATE INDEX IF NOT EXISTS ix_storage_fault_states_loc_last_failed_id_desc
    ON public.storage_fault_states (location_id, last_failed_at DESC, id DESC);
-- aap-statement-break
CREATE INDEX IF NOT EXISTS ix_storage_fault_states_loc_state_last_failed_id_desc
    ON public.storage_fault_states (location_id, state, last_failed_at DESC, id DESC);
-- aap-statement-break
CREATE INDEX IF NOT EXISTS ix_migration_copy_deltas_copy_failed_object_id
    ON public.storage_migration_copy_deltas (copy_id, object_id ASC)
    WHERE (data ->> 'state') = 'failed';
-- aap-statement-break
CREATE INDEX IF NOT EXISTS ix_storage_locations_name_id
    ON public.storage_locations (name ASC, id ASC);
-- aap-statement-break
CREATE INDEX IF NOT EXISTS ix_storage_locations_agent_name_id
    ON public.storage_locations ((config ->> 'agent_id'), name ASC, id ASC)
    WHERE kind = 'agent';
-- aap-statement-break
CREATE INDEX IF NOT EXISTS ix_dataset_sources_location_created_id_desc
    ON public.dataset_sources (location_id, created_at DESC, id DESC);
-- aap-statement-break
CREATE INDEX IF NOT EXISTS ix_managed_retirement_retired_id
    ON public.managed_original_retirements (retired_at ASC, id ASC);
-- aap-statement-break
CREATE INDEX IF NOT EXISTS ix_managed_hold_retirement_active_created_id
    ON public.managed_original_retention_holds (retirement_id, (released_at IS NULL) DESC, created_at DESC, id ASC);
-- aap-statement-break
CREATE INDEX IF NOT EXISTS ix_managed_verification_retirement_requested_id_desc
    ON public.managed_original_verifications (retirement_id, requested_at DESC, id DESC);
-- aap-statement-break
CREATE INDEX IF NOT EXISTS ix_reclaim_retirement_requested_id_desc
    ON public.managed_original_reclaim_attempts (retirement_id, requested_at DESC, id DESC);
-- aap-statement-break
CREATE INDEX IF NOT EXISTS ix_migration_inventory_created_job_desc
    ON public.storage_migration_inventories (created_at DESC, async_job_id DESC);
-- aap-statement-break
CREATE INDEX IF NOT EXISTS ix_migration_copy_created_id_desc
    ON public.storage_migration_copies (created_at DESC, id DESC);
-- aap-statement-break
CREATE INDEX IF NOT EXISTS ix_migration_window_created_id_desc
    ON public.storage_migration_windows (created_at DESC, id DESC);
-- aap-statement-break
CREATE INDEX IF NOT EXISTS ix_sites_created_id_desc
    ON public.sites (created_at DESC, id DESC);
-- aap-statement-break
CREATE INDEX IF NOT EXISTS ix_agent_registrations_created_id_desc
    ON public.agent_registrations (created_at DESC, id DESC);
-- aap-statement-break
CREATE INDEX IF NOT EXISTS ix_agent_registrations_site_created_id_desc
    ON public.agent_registrations (site_id, created_at DESC, id DESC);
-- aap-statement-break
CREATE INDEX IF NOT EXISTS ix_video_chunks_failed_updated_id
    ON public.video_chunks (updated_at DESC, id)
    WHERE status = 'failed' OR error IS NOT NULL;
-- aap-statement-break
CREATE INDEX IF NOT EXISTS ix_video_frame_cache_failed_updated_id
    ON public.video_frame_cache (updated_at DESC, id)
    WHERE status = 'failed' OR error IS NOT NULL;
-- aap-statement-break
CREATE OR REPLACE FUNCTION yoao_assets_v1.read_video_failures_cursor(
    p_actor_id uuid,
    p_limit integer,
    p_after_updated_at timestamptz,
    p_after_asset_key text,
    p_include_total boolean
)
RETURNS jsonb
LANGUAGE plpgsql
STABLE
PARALLEL UNSAFE
SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $function$
DECLARE
    v_actor jsonb;
    v_context jsonb;
    v_context_data jsonb;
    v_item_ids uuid[];
    v_total bigint := NULL;
    v_items jsonb := '[]'::jsonb;
    v_has_more boolean := false;
    v_limit integer;
BEGIN
    IF p_actor_id IS NULL OR p_limit IS NULL OR p_limit NOT BETWEEN 1 AND 200
       OR (p_after_updated_at IS NOT NULL AND p_after_asset_key IS NULL)
       OR (p_after_asset_key IS NOT NULL AND p_after_asset_key = '') THEN
        RETURN yoao_assets_v1._media_reply(NULL, 'invalid_request');
    END IF;
    v_limit := p_limit;
    v_actor := yoao_assets_v1._media_read_actor(p_actor_id);
    IF v_actor -> 'ok' IS DISTINCT FROM 'true'::jsonb THEN
        RETURN v_actor;
    END IF;
    IF v_actor #>> '{data,platform_role}' NOT IN ('super_admin', 'project_admin') THEN
        RETURN yoao_assets_v1._media_reply(NULL, 'permission_denied');
    END IF;
    SELECT COALESCE(pg_catalog.array_agg(DISTINCT failed.dataset_item_id), ARRAY[]::uuid[])
    INTO v_item_ids
    FROM (
        SELECT item.id AS dataset_item_id
        FROM public.dataset_items AS item
        WHERE item.file_type = 'video'
          AND (
              NULLIF(item.metadata #>> '{video,probe_error}', '') IS NOT NULL
              OR NULLIF(item.metadata #>> '{video,poster_error}', '') IS NOT NULL
              OR NULLIF(item.metadata #>> '{video,frame_timetable_error}', '') IS NOT NULL
          )
        UNION
        SELECT chunk.dataset_item_id
        FROM public.video_chunks AS chunk
        WHERE (chunk.status = 'failed' OR chunk.error IS NOT NULL)
        UNION
        SELECT frame.dataset_item_id
        FROM public.video_frame_cache AS frame
        WHERE (frame.status = 'failed' OR frame.error IS NOT NULL)
    ) AS failed;
    v_context := yoao_labeling_v1.read_media_failure_context(p_actor_id, v_item_ids);
    IF v_context IS NULL
       OR v_context ->> 'schema' IS DISTINCT FROM 'aap-labeling-media-failure-context/v1'
       OR pg_catalog.jsonb_typeof(v_context -> 'ok') IS DISTINCT FROM 'boolean' THEN
        RETURN yoao_assets_v1._media_reply(NULL, 'invalid_response');
    END IF;
    IF v_context -> 'ok' IS DISTINCT FROM 'true'::jsonb THEN
        CASE v_context #>> '{error,code}'
            WHEN 'account_not_active' THEN
                RETURN yoao_assets_v1._media_reply(NULL, 'account_not_active');
            WHEN 'permission_denied' THEN
                RETURN yoao_assets_v1._media_reply(NULL, 'permission_denied');
            ELSE
                RETURN yoao_assets_v1._media_reply(NULL, 'invalid_response');
        END CASE;
    END IF;
    v_context_data := v_context -> 'data';
    IF pg_catalog.jsonb_typeof(v_context_data) IS DISTINCT FROM 'object'
       OR v_context_data ->> 'actor_id' IS DISTINCT FROM p_actor_id::text
       OR pg_catalog.jsonb_typeof(v_context_data -> 'items') IS DISTINCT FROM 'array' THEN
        RETURN yoao_assets_v1._media_reply(NULL, 'invalid_response');
    END IF;
    WITH context_items AS (
        SELECT item.dataset_item_id, item.task_id, item.task_display_id,
               item.project_id, item.project_name
        FROM pg_catalog.jsonb_to_recordset(v_context_data -> 'items') AS item(
            dataset_item_id uuid,
            task_id uuid,
            task_display_id text,
            project_id uuid,
            project_name text
        )
    ),
    failures AS (
        SELECT
            item.id::text || ':' || failures.asset_type AS asset_key,
            failures.asset_type,
            item.id AS dataset_item_id,
            item.file_name,
            failures.error,
            context.task_id,
            context.task_display_id,
            context.project_id,
            context.project_name,
            item.updated_at,
            NULL::integer AS chunk_id,
            NULL::integer AS frame_index,
            NULL::bigint AS width,
            NULL::text AS format
        FROM public.dataset_items AS item
        JOIN context_items AS context ON context.dataset_item_id = item.id
        CROSS JOIN LATERAL (
            VALUES
                ('probe'::text, NULLIF(item.metadata #>> '{video,probe_error}', '')),
                ('poster'::text, NULLIF(item.metadata #>> '{video,poster_error}', '')),
                ('frame_timetable'::text, NULLIF(item.metadata #>> '{video,frame_timetable_error}', ''))
        ) AS failures(asset_type, error)
        WHERE item.file_type = 'video' AND failures.error IS NOT NULL
        UNION ALL
        SELECT
            'chunk:' || chunk.id::text,
            'chunk'::text,
            item.id,
            item.file_name,
            COALESCE(chunk.error, 'Chunk generation failed'),
            context.task_id,
            context.task_display_id,
            context.project_id,
            context.project_name,
            chunk.updated_at,
            chunk.chunk_id,
            NULL::integer,
            NULL::bigint,
            NULL::text
        FROM public.video_chunks AS chunk
        JOIN public.dataset_items AS item ON item.id = chunk.dataset_item_id
        JOIN context_items AS context ON context.dataset_item_id = item.id
        WHERE item.file_type = 'video' AND (chunk.status = 'failed' OR chunk.error IS NOT NULL)
        UNION ALL
        SELECT
            'frame:' || frame.id::text,
            'frame'::text,
            item.id,
            item.file_name,
            COALESCE(frame.error, 'Frame extraction failed'),
            context.task_id,
            context.task_display_id,
            context.project_id,
            context.project_name,
            frame.updated_at,
            NULL::integer,
            frame.frame_index,
            frame.width::bigint,
            frame.format
        FROM public.video_frame_cache AS frame
        JOIN public.dataset_items AS item ON item.id = frame.dataset_item_id
        JOIN context_items AS context ON context.dataset_item_id = item.id
        WHERE item.file_type = 'video' AND (frame.status = 'failed' OR frame.error IS NOT NULL)
    ),
    page_raw AS (
        SELECT failure.*
        FROM failures AS failure
        WHERE p_after_asset_key IS NULL
           OR (
               p_after_updated_at IS NOT NULL
               AND (
                   failure.updated_at IS NULL
                   OR failure.updated_at < p_after_updated_at
                   OR (failure.updated_at = p_after_updated_at AND failure.asset_key > p_after_asset_key)
               )
           )
           OR (
               p_after_updated_at IS NULL
               AND failure.updated_at IS NULL
               AND failure.asset_key > p_after_asset_key
           )
        ORDER BY failure.updated_at DESC NULLS LAST, failure.asset_key ASC
        LIMIT v_limit + 1
    ),
    numbered AS (
        SELECT failure.*,
               pg_catalog.row_number() OVER (
                   ORDER BY failure.updated_at DESC NULLS LAST, failure.asset_key ASC
               ) AS rn
        FROM page_raw AS failure
    ),
    total_cte AS (
        SELECT CASE WHEN COALESCE(p_include_total, false) THEN (SELECT count(*)::bigint FROM failures) ELSE NULL::bigint END AS total
    )
    SELECT
        total_cte.total,
        COALESCE(
            pg_catalog.jsonb_agg(
                pg_catalog.jsonb_build_object(
                    'asset_key', n.asset_key,
                    'asset_type', n.asset_type,
                    'dataset_item_id', n.dataset_item_id,
                    'file_name', n.file_name,
                    'error', n.error,
                    'task_id', n.task_id,
                    'task_display_id', n.task_display_id,
                    'project_id', n.project_id,
                    'project_name', n.project_name,
                    'updated_at', n.updated_at,
                    'chunk_id', n.chunk_id,
                    'frame_index', n.frame_index,
                    'width', n.width,
                    'format', n.format
                ) ORDER BY n.updated_at DESC NULLS LAST, n.asset_key ASC
            ) FILTER (WHERE n.rn <= v_limit),
            '[]'::jsonb
        ),
        COALESCE(max(n.rn) > v_limit, false)
    INTO v_total, v_items, v_has_more
    FROM total_cte
    LEFT JOIN numbered AS n ON true
    GROUP BY total_cte.total;
    RETURN yoao_assets_v1._media_reply(
        pg_catalog.jsonb_build_object(
            'items', v_items,
            'has_more', v_has_more,
            'total', v_total
        ),
        NULL
    );
END;
$function$;
-- aap-statement-break
REVOKE ALL ON FUNCTION yoao_assets_v1.read_video_failures_cursor(uuid, integer, timestamptz, text, boolean)
    FROM PUBLIC;
-- aap-statement-break
CREATE OR REPLACE FUNCTION yoao_assets_v1.storage_fault_page_cursor(
    p_actor uuid,
    p_location uuid,
    p_state text,
    p_limit integer,
    p_after_last_failed_at timestamptz,
    p_after_id uuid,
    p_include_total boolean
)
RETURNS TABLE (active_count bigint, recovered_count bigint, items jsonb, has_more boolean)
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $function$
DECLARE
    v_role text;
    v_limit integer;
    v_active bigint := 0;
    v_recovered bigint := 0;
    v_page_ids uuid[] := ARRAY[]::uuid[];
    v_has_more boolean := false;
    v_items jsonb := '[]'::jsonb;
BEGIN
    IF p_actor IS NULL OR p_location IS NULL
       OR p_state NOT IN ('active', 'recovered', 'all')
       OR p_limit IS NULL OR p_limit NOT BETWEEN 1 AND 100 THEN
        RETURN;
    END IF;
    SELECT a.platform_role INTO v_role
    FROM yoao_identity_v1.read_actor_facts(p_actor) AS a
    WHERE a.is_active AND a.platform_role IN ('super_admin', 'project_admin')
      AND yoao_assets_v1._storage_fault_location_visible(p_actor, a.platform_role, p_location, true);
    IF NOT FOUND THEN
        RETURN;
    END IF;
    v_limit := p_limit;

    IF v_role = 'super_admin' THEN
        SELECT pg_catalog.count(*) INTO v_active
        FROM public.storage_fault_states AS f
        WHERE f.location_id = p_location AND f.state = 'active';
        SELECT pg_catalog.count(*) INTO v_recovered
        FROM public.storage_fault_states AS f
        WHERE f.location_id = p_location AND f.state = 'recovered';

        IF p_state = 'all' THEN
            IF p_after_last_failed_at IS NULL THEN
                SELECT COALESCE(pg_catalog.array_agg(sub.id ORDER BY sub.last_failed_at DESC, sub.id DESC), ARRAY[]::uuid[])
                INTO v_page_ids
                FROM (
                    SELECT f.id, f.last_failed_at
                    FROM public.storage_fault_states AS f
                    WHERE f.location_id = p_location
                    ORDER BY f.last_failed_at DESC, f.id DESC
                    LIMIT v_limit + 1
                ) AS sub;
            ELSE
                SELECT COALESCE(pg_catalog.array_agg(sub.id ORDER BY sub.last_failed_at DESC, sub.id DESC), ARRAY[]::uuid[])
                INTO v_page_ids
                FROM (
                    SELECT f.id, f.last_failed_at
                    FROM public.storage_fault_states AS f
                    WHERE f.location_id = p_location
                      AND (f.last_failed_at, f.id) < (p_after_last_failed_at, p_after_id)
                    ORDER BY f.last_failed_at DESC, f.id DESC
                    LIMIT v_limit + 1
                ) AS sub;
            END IF;
        ELSE
            IF p_after_last_failed_at IS NULL THEN
                SELECT COALESCE(pg_catalog.array_agg(sub.id ORDER BY sub.last_failed_at DESC, sub.id DESC), ARRAY[]::uuid[])
                INTO v_page_ids
                FROM (
                    SELECT f.id, f.last_failed_at
                    FROM public.storage_fault_states AS f
                    WHERE f.location_id = p_location AND f.state = p_state
                    ORDER BY f.last_failed_at DESC, f.id DESC
                    LIMIT v_limit + 1
                ) AS sub;
            ELSE
                SELECT COALESCE(pg_catalog.array_agg(sub.id ORDER BY sub.last_failed_at DESC, sub.id DESC), ARRAY[]::uuid[])
                INTO v_page_ids
                FROM (
                    SELECT f.id, f.last_failed_at
                    FROM public.storage_fault_states AS f
                    WHERE f.location_id = p_location AND f.state = p_state
                      AND (f.last_failed_at, f.id) < (p_after_last_failed_at, p_after_id)
                    ORDER BY f.last_failed_at DESC, f.id DESC
                    LIMIT v_limit + 1
                ) AS sub;
            END IF;
        END IF;
    ELSE
        SELECT pg_catalog.count(*) FILTER (WHERE f.state = 'active'),
               pg_catalog.count(*) FILTER (WHERE f.state = 'recovered')
        INTO v_active, v_recovered
        FROM public.storage_fault_states AS f
        WHERE f.location_id = p_location AND EXISTS (
            SELECT 1 FROM public.dataset_sources AS s
            JOIN public.datasets AS d ON d.id = s.dataset_id AND d.created_by = p_actor
            WHERE s.id = f.source_id AND s.location_id = f.location_id
        );

        SELECT COALESCE(pg_catalog.array_agg(sub.id ORDER BY sub.last_failed_at DESC, sub.id DESC), ARRAY[]::uuid[])
        INTO v_page_ids
        FROM (
            SELECT f.id, f.last_failed_at
            FROM public.storage_fault_states AS f
            WHERE f.location_id = p_location
              AND (p_state = 'all' OR f.state = p_state)
              AND (p_after_last_failed_at IS NULL OR (f.last_failed_at, f.id) < (p_after_last_failed_at, p_after_id))
              AND EXISTS (
                  SELECT 1 FROM public.dataset_sources AS s
                  JOIN public.datasets AS d ON d.id = s.dataset_id AND d.created_by = p_actor
                  WHERE s.id = f.source_id AND s.location_id = f.location_id
              )
            ORDER BY f.last_failed_at DESC, f.id DESC
            LIMIT v_limit + 1
        ) AS sub;
    END IF;

    v_has_more := COALESCE(pg_catalog.array_length(v_page_ids, 1), 0) > v_limit;
    IF v_has_more THEN
        v_page_ids := v_page_ids[1:v_limit];
    END IF;

    SELECT COALESCE(
        pg_catalog.jsonb_agg(pg_catalog.jsonb_build_object(
            'id', f.id, 'location_id', f.location_id, 'source_id', f.source_id,
            'source_name', s.name, 'dataset_id', s.dataset_id,
            'node_id', f.node_id, 'category', f.category, 'operation', f.operation, 'state', f.state,
            'first_failed_at', f.first_failed_at, 'last_failed_at', f.last_failed_at,
            'recovered_at', f.recovered_at, 'failure_count', f.failure_count,
            'item_id', f.evidence -> 'item_id', 'asset_id', f.evidence -> 'asset_id',
            'task_id', f.evidence -> 'task_id', 'run_id', f.evidence -> 'run_id',
            'registration_id', f.evidence -> 'registration_id',
            'job_id', CASE WHEN yoao_assets_v1._storage_fault_job_visible(p_actor, v_role,
                CASE WHEN f.evidence ->> 'job_id' ~ '^[a-f0-9]{8}(-[a-f0-9]{4}){3}-[a-f0-9]{12}$'
                     THEN (f.evidence ->> 'job_id')::uuid END) THEN f.evidence -> 'job_id' END,
            'current_facts', CASE WHEN l.enabled AND s.enabled AND s.unregistered_at IS NULL
                                       AND s.dataset_id IS NOT NULL AND s.location_id = l.id
                THEN yoao_assets_v1.read_storage_fault_facts(l.id, s.id, f.node_id, f.category = 'preview_failed', true) END,
            'saved_common', f.scope_facts -> 'common', 'saved_dependencies', f.scope_facts -> 'dependencies',
            'content_status', CASE
                WHEN f.category NOT IN ('source_changed', 'preview_failed') THEN 'current'
                WHEN mapping.source_id IS NULL OR COALESCE(f.scope_facts ->> 'expected_sha256', '') = '' THEN 'unknown'
                WHEN mapping.content_sha256 IS DISTINCT FROM (f.scope_facts ->> 'expected_sha256')
                  OR (COALESCE(f.scope_facts ->> 'asset_id', '') <> ''
                       AND mapping.asset_id::text IS DISTINCT FROM (f.scope_facts ->> 'asset_id')) THEN 'historical'
                ELSE 'current' END
        ) ORDER BY f.last_failed_at DESC, f.id DESC),
        '[]'::jsonb
    )
    INTO v_items
    FROM pg_catalog.unnest(v_page_ids) AS page(id)
    JOIN public.storage_fault_states AS f ON f.id = page.id
    JOIN public.storage_locations AS l ON l.id = f.location_id
    LEFT JOIN public.dataset_sources AS s ON s.id = f.source_id
    LEFT JOIN public.dataset_source_items AS mapping ON f.category IN ('source_changed', 'preview_failed')
        AND mapping.source_id = s.id AND mapping.path_digest = f.scope_facts ->> 'path_digest';

    RETURN QUERY SELECT v_active, v_recovered, v_items, v_has_more;
END;
$function$;
-- aap-statement-break
REVOKE ALL ON FUNCTION yoao_assets_v1.storage_fault_page_cursor(uuid, uuid, text, integer, timestamptz, uuid, boolean)
    FROM PUBLIC;
-- aap-statement-break
CREATE OR REPLACE FUNCTION yoao_jobs_v1.directory_job_page_cursor(
    p_actor uuid,
    p_location uuid,
    p_limit integer,
    p_after_created_at timestamptz,
    p_after_id uuid
)
RETURNS TABLE(id uuid, kind character varying, status character varying,
              created_at timestamptz, completed_at timestamptz)
LANGUAGE sql STABLE SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $function$
    SELECT job.id, job.kind, job.status, job.created_at, job.completed_at
    FROM yoao_jobs_v1._directory_job_ids(p_actor, p_location) AS visible(id)
    JOIN public.async_jobs AS job ON job.id = visible.id
    WHERE p_after_created_at IS NULL
       OR (job.created_at, job.id) < (p_after_created_at, p_after_id)
    ORDER BY job.created_at DESC, job.id DESC
    LIMIT CASE WHEN p_limit BETWEEN 1 AND 200 THEN p_limit + 1 ELSE 0 END
$function$;
-- aap-statement-break
REVOKE ALL ON FUNCTION yoao_jobs_v1.directory_job_page_cursor(uuid, uuid, integer, timestamptz, uuid)
    FROM PUBLIC;
-- aap-statement-break
CREATE OR REPLACE FUNCTION yoao_assets_v1.observe_original_reclamation_cursor(
    p_location_id uuid,
    p_datasets_bucket text,
    p_annotations_bucket text,
    p_storage_identity text,
    p_location_config jsonb,
    p_limit integer,
    p_after_retired_at timestamptz,
    p_after_id uuid
)
RETURNS TABLE(
    measured_at timestamptz,
    configuration_fingerprint jsonb,
    counts jsonb,
    items jsonb,
    has_more boolean
)
LANGUAGE sql
STABLE SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $function$
WITH clock AS (
    SELECT statement_timestamp() AS measured_at
),
patterns AS (
    SELECT '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$' AS receipt_uuid,
        '^[0-9]{4}-(0[1-9]|1[0-2])-(0[1-9]|[12][0-9]|3[01])T([01][0-9]|2[0-3]):[0-5][0-9]:[0-5][0-9]([.][0-9]{1,6})?(Z|[+-]([01][0-9]|2[0-3]):[0-5][0-9])$' AS receipt_timestamp
),
retirement_scope AS MATERIALIZED (
    SELECT r.* FROM public.managed_original_retirements r
),
locator_peers AS NOT MATERIALIZED (
    SELECT p.* FROM public.managed_original_retirements p
),
active_declared_holds AS (
    SELECT h.retirement_id,
        count(*) FILTER (WHERE h.kind = 'backup') AS backup_holds,
        count(*) FILTER (WHERE h.kind = 'migration') AS migration_holds
    FROM public.managed_original_retention_holds h
    JOIN locator_peers r ON r.id = h.retirement_id
    WHERE h.released_at IS NULL
    GROUP BY h.retirement_id
), peer_protection AS MATERIALIZED (
    SELECT r.bucket, r.object_key,
        count(*) AS peer_assertions,
        bool_or(r.retain_until IS NULL) AS indefinite_retention,
        CASE WHEN bool_or(r.retain_until IS NULL) THEN NULL
            ELSE max(r.retain_until) END AS effective_retain_until,
        COALESCE(sum(h.backup_holds), 0) AS declared_backup_holds,
        COALESCE(sum(h.migration_holds), 0) AS declared_migration_holds
    FROM locator_peers r
    LEFT JOIN active_declared_holds h ON h.retirement_id = r.id
    GROUP BY r.bucket, r.object_key
),
training_history AS MATERIALIZED (SELECT * FROM yoao_learning_v1.training_original_history()),
learning_history AS MATERIALIZED (SELECT * FROM yoao_learning_v1.active_learning_original_history()),
learning_decisions AS MATERIALIZED (SELECT * FROM yoao_learning_v1.active_learning_original_decisions()),
training_documents AS MATERIALIZED (
    SELECT id, snapshot,
        COALESCE(jsonb_typeof(snapshot) = 'object'
        AND jsonb_typeof(snapshot->'samples') = 'array'
        AND (NOT snapshot ? 'managed_original_contract' OR snapshot->'managed_original_contract' = '1'::jsonb)
        AND (NOT snapshot ? 'source_lineage_contract'
            OR snapshot->'source_lineage_contract' = pg_catalog.jsonb_build_object('schema', 1, 'scope', 'accepted-reference'))
        AND (NOT snapshot ? 'asset_source_contract'
            OR snapshot->'asset_source_contract' = pg_catalog.jsonb_build_object('schema', 1, 'reader', 'verified-asset-reference-1', 'freeze', 'training-copy'))
        AND (
            (snapshot->'schema' = '1'::jsonb
             AND (NOT snapshot ? 'task' OR snapshot->'task' = '"image-detection"'::jsonb)
             AND NOT snapshot ? 'geometry' AND NOT snapshot ? 'bridge'
             AND (NOT snapshot ? 'format' OR snapshot->'format' = '"ultralytics-detection"'::jsonb))
            OR (snapshot->'schema' = '2'::jsonb
                AND snapshot @> pg_catalog.jsonb_build_object('task', 'image-instance-segmentation', 'geometry', 'normalized-simple-polygon', 'bridge', 'ultralytics-simple-polygon-1')
                AND (NOT snapshot ? 'format' OR snapshot->'format' = '"ultralytics-segmentation"'::jsonb))
            OR (snapshot->'schema' = '3'::jsonb
                AND snapshot @> pg_catalog.jsonb_build_object('media_type', 'image', 'format', 'ultralytics-yolo')
                AND ((snapshot @> pg_catalog.jsonb_build_object('task', 'detect', 'geometry', 'normalized-bbox', 'bridge', 'ultralytics-bbox-1'))
                    OR (snapshot @> pg_catalog.jsonb_build_object('task', 'segment', 'geometry', 'normalized-simple-polygon', 'bridge', 'ultralytics-simple-polygon-1'))))
            OR (snapshot->'schema' = '4'::jsonb
                AND snapshot @> pg_catalog.jsonb_build_object('task', 'segment', 'media_type', 'image', 'format', 'aap-instance-rle', 'geometry', 'instance-mask', 'bridge', 'ultralytics-instance-rle-1'))
        ), false) AS supported
    FROM training_history
), training_samples AS MATERIALIZED (
    SELECT d.id, d.snapshot, s.value AS sample,
        COALESCE(jsonb_typeof(s.value) = 'object' AND (
            (d.snapshot->'managed_original_contract' = '1'::jsonb AND COALESCE(jsonb_typeof(s.value->'original') = 'object'
        AND s.value->'original'->'schema' = '1'::jsonb
        AND s.value->'original'->>'owner_kind' IN ('dataset_asset','task_original')
        AND (s.value->'original') - ARRAY['schema','owner_kind','content_id','sha256','size_bytes','location_id'] = '{}'::jsonb
        AND jsonb_typeof(s.value->'original'->'content_id') = 'string'
        AND s.value->'original'->>'content_id' ~ (SELECT receipt_uuid FROM patterns)
        AND jsonb_typeof(s.value->'original'->'location_id') = 'string'
        AND s.value->'original'->>'location_id' ~ (SELECT receipt_uuid FROM patterns)
        AND jsonb_typeof(s.value->'original'->'sha256') = 'string'
        AND s.value->'original'->>'sha256' ~ '^[0-9a-f]{64}$'
        AND jsonb_typeof(s.value->'original'->'size_bytes') = 'number'
        AND s.value->'original'->>'size_bytes' ~ '^[1-9][0-9]*$'
        AND (
            (s.value->'original'->>'owner_kind' = 'dataset_asset' AND (
                EXISTS (SELECT 1 FROM public.dataset_asset_locations receipt_asset WHERE CAST(receipt_asset.asset_id AS text) = s.value->'original'->>'content_id')
                OR EXISTS (SELECT 1 FROM public.managed_original_retirements receipt_peer WHERE CAST(receipt_peer.asset_id AS text) = s.value->'original'->>'content_id')))
            OR (s.value->'original'->>'owner_kind' = 'task_original' AND EXISTS (
                SELECT 1 FROM public.task_originals receipt_task WHERE CAST(receipt_task.id AS text) = s.value->'original'->>'content_id'))
        ), false))
            OR (jsonb_typeof(s.value->'source_bucket') = 'string'
             AND length(s.value->>'source_bucket') > 0
             AND jsonb_typeof(s.value->'source_key') = 'string'
             AND length(s.value->>'source_key') > 0
             AND left(s.value->>'source_key', 18) <> '__aap_reference__/'
             AND NOT s.value ? 'asset_reference' AND NOT s.value ? 'source_lineage'
             AND NOT s.value ? 'original' AND NOT d.snapshot ? 'managed_original_contract')
            OR (
                NOT s.value ? 'original' AND jsonb_typeof(s.value->'asset_reference') = 'object'
                AND s.value->'asset_reference'->'schema' = '1'::jsonb
                AND (s.value->'asset_reference') - ARRAY[
                    'schema', 'dataset_id', 'dataset_item_id', 'asset_id', 'sha256', 'size_bytes'
                ] = '{}'::jsonb
                AND jsonb_typeof(s.value->'asset_reference'->'asset_id') = 'string'
                AND s.value->'asset_reference'->>'asset_id' ~ (SELECT receipt_uuid FROM patterns)
                AND jsonb_typeof(s.value->'asset_reference'->'dataset_id') = 'string'
                AND s.value->'asset_reference'->>'dataset_id' ~ (SELECT receipt_uuid FROM patterns)
                AND jsonb_typeof(s.value->'asset_reference'->'dataset_item_id') = 'string'
                AND s.value->'asset_reference'->>'dataset_item_id' ~ (SELECT receipt_uuid FROM patterns)
                AND jsonb_typeof(s.value->'asset_reference'->'sha256') = 'string'
                AND s.value->'asset_reference'->>'sha256' ~ '^[0-9a-f]{64}$'
                AND jsonb_typeof(s.value->'asset_reference'->'size_bytes') = 'number'
                AND s.value->'asset_reference'->>'size_bytes' ~ '^[0-9]+$'
                AND s.value->>'source_key' = '__aap_reference__/'
                    || (s.value->'asset_reference'->>'dataset_item_id') || '/'
                    || (s.value->'asset_reference'->>'sha256')
                AND (NOT s.value ? 'source_bucket')
                AND (
                    EXISTS (SELECT 1 FROM public.managed_original_retirements retained_asset
                        WHERE CAST(retained_asset.asset_id AS text) = s.value->'asset_reference'->>'asset_id')
                    OR EXISTS (SELECT 1 FROM public.dataset_asset_locations saved_asset
                        WHERE CAST(saved_asset.asset_id AS text) = s.value->'asset_reference'->>'asset_id')
                    OR EXISTS (SELECT 1 FROM public.dataset_assets saved_asset
                        JOIN public.dataset_references saved_reference ON saved_reference.dataset_item_id = saved_asset.dataset_item_id
                        JOIN public.dataset_scan_entries saved_entry ON saved_entry.run_id = saved_reference.run_id
                            AND saved_entry.path_digest = saved_reference.path_digest
                        JOIN public.dataset_scan_runs saved_run ON saved_run.id = saved_entry.run_id
                        JOIN public.dataset_sources saved_source ON saved_source.id = saved_run.source_id
                        JOIN public.storage_locations saved_location ON saved_location.id = saved_source.location_id
                        WHERE CAST(saved_asset.id AS text) = s.value->'asset_reference'->>'asset_id'
                            AND jsonb_typeof(saved_entry.observed) = 'object'
                            AND (saved_location.kind IN ('filesystem','sftp') OR (
                                saved_entry.observed->>'kind' = 's3'
                                AND jsonb_typeof(saved_entry.observed->'bucket') = 'string'
                                AND length(saved_entry.observed->>'bucket') > 0
                                AND jsonb_typeof(saved_entry.observed->'key') = 'string'
                                AND length(saved_entry.observed->>'key') > 0)))
                    OR EXISTS (SELECT 1 FROM public.dataset_scan_entries saved_entry
                        JOIN public.dataset_scan_runs saved_run ON saved_run.id = saved_entry.run_id
                        JOIN public.dataset_sources saved_source ON saved_source.id = saved_run.source_id
                        JOIN public.storage_locations saved_location ON saved_location.id = saved_source.location_id
                        WHERE CAST(saved_entry.run_id AS text) = s.value->'source_lineage'->>'scan_run_id'
                            AND saved_entry.path_digest = s.value->'source_lineage'->>'path_digest'
                            AND jsonb_typeof(saved_entry.observed) = 'object'
                            AND (saved_location.kind IN ('filesystem','sftp') OR (
                                saved_entry.observed->>'kind' = 's3'
                                AND jsonb_typeof(saved_entry.observed->'bucket') = 'string'
                                AND length(saved_entry.observed->>'bucket') > 0
                                AND jsonb_typeof(saved_entry.observed->'key') = 'string'
                                AND length(saved_entry.observed->>'key') > 0)))
                )
                AND ((NOT s.value ? 'source_lineage' AND NOT d.snapshot ? 'source_lineage_contract') OR (
                    d.snapshot->'source_lineage_contract' = pg_catalog.jsonb_build_object('schema', 1, 'scope', 'accepted-reference')
                    AND jsonb_typeof(s.value->'source_lineage') = 'object'
                    AND EXISTS (SELECT 1 FROM public.dataset_scan_entries lineage_entry
                        JOIN public.dataset_scan_runs lineage_run ON lineage_run.id = lineage_entry.run_id
                        JOIN public.dataset_sources lineage_source ON lineage_source.id = lineage_run.source_id
                        JOIN public.storage_locations lineage_location ON lineage_location.id = lineage_source.location_id
                        WHERE CAST(lineage_entry.run_id AS text) = s.value->'source_lineage'->>'scan_run_id'
                            AND lineage_entry.path_digest = s.value->'source_lineage'->>'path_digest'
                            AND CAST(lineage_source.id AS text) = s.value->'source_lineage'->>'source_id'
                            AND CAST(lineage_location.id AS text) = s.value->'source_lineage'->>'location_id'
                            AND lineage_entry.verified_content->>'sha256' = s.value->'asset_reference'->>'sha256'
                            AND lineage_entry.verified_content->>'size_bytes' = s.value->'asset_reference'->>'size_bytes'
                            AND (lineage_location.kind IN ('filesystem','sftp') OR (
                                lineage_location.kind = 's3'
                                AND lineage_run.snapshot->'anchor'->>'kind' = 's3'
                                AND lineage_entry.observed->>'kind' = 's3'
                                AND lineage_entry.observed->>'bucket' = lineage_run.snapshot->'anchor'->>'bucket'
                                AND jsonb_typeof(lineage_entry.observed->'key') = 'string'
                                AND lineage_entry.observed->>'key' =
                                    (lineage_run.snapshot->'anchor'->>'prefix')
                                    || CASE WHEN lineage_run.snapshot->'config'->>'relative_path' = '' OR right(lineage_run.snapshot->'config'->>'relative_path', 1) = '/' THEN lineage_run.snapshot->'config'->>'relative_path'
                                        ELSE (lineage_run.snapshot->'config'->>'relative_path') || '/' END
                                    || lineage_entry.relative_path)))
                    AND jsonb_typeof(s.value->'source_lineage'->'location_id') = 'string'
                    AND s.value->'source_lineage'->>'location_id' ~ (SELECT receipt_uuid FROM patterns)
                    AND jsonb_typeof(s.value->'source_lineage'->'source_id') = 'string'
                    AND s.value->'source_lineage'->>'source_id' ~ (SELECT receipt_uuid FROM patterns)
                    AND s.value->'source_lineage'->>'scan_run_id' ~ (SELECT receipt_uuid FROM patterns)
                    AND jsonb_typeof(s.value->'source_lineage'->'scan_run_id') = 'string'
                    AND s.value->'source_lineage'->>'path_digest' ~ '^[0-9a-f]{64}$'
                    AND jsonb_typeof(s.value->'source_lineage'->'path_digest') = 'string'
                    AND s.value->'source_lineage'->>'source_config_revision' ~ '^[1-9][0-9]*$'
                    AND jsonb_typeof(s.value->'source_lineage'->'source_config_revision') = 'number'
                    AND s.value->'source_lineage'->>'location_config_revision' ~ '^[1-9][0-9]*$'
                    AND jsonb_typeof(s.value->'source_lineage'->'location_config_revision') = 'number'
                    AND (s.value->'source_lineage') - ARRAY[
                        'source_id', 'location_id', 'scan_run_id', 'path_digest',
                        'source_config_revision', 'location_config_revision',
                        'accepted_revision_id', 'revision_number', 'previous_revision_id',
                        'accepted_at', 'scan_completed_at', 'content_verified_at'
                    ] = '{}'::jsonb
                    AND (s.value->'source_lineage'->'accepted_revision_id' = 'null'::jsonb
                        OR (jsonb_typeof(s.value->'source_lineage'->'accepted_revision_id') = 'string'
                            AND s.value->'source_lineage'->>'accepted_revision_id' ~ (SELECT receipt_uuid FROM patterns)))
                    AND (s.value->'source_lineage'->'previous_revision_id' = 'null'::jsonb
                        OR (jsonb_typeof(s.value->'source_lineage'->'previous_revision_id') = 'string'
                            AND s.value->'source_lineage'->>'previous_revision_id' ~ (SELECT receipt_uuid FROM patterns)))
                    AND (s.value->'source_lineage'->'revision_number' = 'null'::jsonb
                        OR (jsonb_typeof(s.value->'source_lineage'->'revision_number') = 'number'
                            AND s.value->'source_lineage'->>'revision_number' ~ '^[1-9][0-9]*$'))
                    AND (s.value->'source_lineage'->'accepted_at' = 'null'::jsonb
                        OR (jsonb_typeof(s.value->'source_lineage'->'accepted_at') = 'string'
                            AND s.value->'source_lineage'->>'accepted_at' ~ (SELECT receipt_timestamp FROM patterns)))
                    AND (s.value->'source_lineage'->'scan_completed_at' = 'null'::jsonb
                        OR (jsonb_typeof(s.value->'source_lineage'->'scan_completed_at') = 'string'
                            AND s.value->'source_lineage'->>'scan_completed_at' ~ (SELECT receipt_timestamp FROM patterns)))
                    AND (s.value->'source_lineage'->'content_verified_at' = 'null'::jsonb
                        OR (jsonb_typeof(s.value->'source_lineage'->'content_verified_at') = 'string'
                            AND s.value->'source_lineage'->>'content_verified_at' ~ (SELECT receipt_timestamp FROM patterns)))
                ))
            )
        ), false) AS supported
    FROM training_documents d
    CROSS JOIN LATERAL jsonb_array_elements(
        CASE WHEN jsonb_typeof(d.snapshot->'samples') = 'array'
            THEN d.snapshot->'samples' ELSE '[]'::jsonb END
    ) s(value)
), training_unknown AS (
    SELECT count(*) AS count FROM training_documents d
    WHERE NOT d.supported OR EXISTS (
        SELECT 1 FROM training_samples s WHERE s.id = d.id AND NOT s.supported
    )
), learning_sources AS MATERIALIZED (
    SELECT a.id, p.value->'snapshot' AS snapshot,
        COALESCE(jsonb_typeof(p.value) = 'object'
            AND jsonb_typeof(p.value->'snapshot') = 'object'
            AND NOT (p.value->'snapshot') ? 'asset_reference'
            AND NOT (p.value->'snapshot') ? 'source_lineage'
            AND (
            (a.spec->'original_contract' = '1'::jsonb AND COALESCE(jsonb_typeof(p.value->'snapshot'->'original') = 'object'
        AND p.value->'snapshot'->'original'->'schema' = '1'::jsonb
        AND p.value->'snapshot'->'original'->>'owner_kind' IN ('dataset_asset','task_original')
        AND (p.value->'snapshot'->'original') - ARRAY['schema','owner_kind','content_id','sha256','size_bytes','location_id'] = '{}'::jsonb
        AND jsonb_typeof(p.value->'snapshot'->'original'->'content_id') = 'string'
        AND p.value->'snapshot'->'original'->>'content_id' ~ (SELECT receipt_uuid FROM patterns)
        AND jsonb_typeof(p.value->'snapshot'->'original'->'location_id') = 'string'
        AND p.value->'snapshot'->'original'->>'location_id' ~ (SELECT receipt_uuid FROM patterns)
        AND jsonb_typeof(p.value->'snapshot'->'original'->'sha256') = 'string'
        AND p.value->'snapshot'->'original'->>'sha256' ~ '^[0-9a-f]{64}$'
        AND jsonb_typeof(p.value->'snapshot'->'original'->'size_bytes') = 'number'
        AND p.value->'snapshot'->'original'->>'size_bytes' ~ '^[1-9][0-9]*$'
        AND (
            (p.value->'snapshot'->'original'->>'owner_kind' = 'dataset_asset' AND (
                EXISTS (SELECT 1 FROM public.dataset_asset_locations receipt_asset WHERE CAST(receipt_asset.asset_id AS text) = p.value->'snapshot'->'original'->>'content_id')
                OR EXISTS (SELECT 1 FROM public.managed_original_retirements receipt_peer WHERE CAST(receipt_peer.asset_id AS text) = p.value->'snapshot'->'original'->>'content_id')))
            OR (p.value->'snapshot'->'original'->>'owner_kind' = 'task_original' AND EXISTS (
                SELECT 1 FROM public.task_originals receipt_task WHERE CAST(receipt_task.id AS text) = p.value->'snapshot'->'original'->>'content_id'))
        ), false))
            OR (NOT a.spec ? 'original_contract'
            AND jsonb_typeof(p.value->'snapshot'->'source_bucket') = 'string'
            AND length(p.value->'snapshot'->>'source_bucket') > 0
            AND jsonb_typeof(p.value->'snapshot'->'source_key') = 'string'
            AND length(p.value->'snapshot'->>'source_key') > 0)), false) AS supported
    FROM learning_history a
    CROSS JOIN LATERAL jsonb_array_elements(
        CASE WHEN jsonb_typeof(a.spec->'pool') = 'array'
            THEN a.spec->'pool' ELSE '[]'::jsonb END
    ) p(value)
), decision_sources AS MATERIALIZED (
    SELECT a.id, p.value AS snapshot,
        COALESCE(jsonb_typeof(p.value) = 'object'
            AND NOT p.value ? 'asset_reference' AND NOT p.value ? 'source_lineage'
            AND (
            (p.value ? 'original' AND COALESCE(jsonb_typeof(p.value->'original') = 'object'
        AND p.value->'original'->'schema' = '1'::jsonb
        AND p.value->'original'->>'owner_kind' IN ('dataset_asset','task_original')
        AND (p.value->'original') - ARRAY['schema','owner_kind','content_id','sha256','size_bytes','location_id'] = '{}'::jsonb
        AND jsonb_typeof(p.value->'original'->'content_id') = 'string'
        AND p.value->'original'->>'content_id' ~ (SELECT receipt_uuid FROM patterns)
        AND jsonb_typeof(p.value->'original'->'location_id') = 'string'
        AND p.value->'original'->>'location_id' ~ (SELECT receipt_uuid FROM patterns)
        AND jsonb_typeof(p.value->'original'->'sha256') = 'string'
        AND p.value->'original'->>'sha256' ~ '^[0-9a-f]{64}$'
        AND jsonb_typeof(p.value->'original'->'size_bytes') = 'number'
        AND p.value->'original'->>'size_bytes' ~ '^[1-9][0-9]*$'
        AND (
            (p.value->'original'->>'owner_kind' = 'dataset_asset' AND (
                EXISTS (SELECT 1 FROM public.dataset_asset_locations receipt_asset WHERE CAST(receipt_asset.asset_id AS text) = p.value->'original'->>'content_id')
                OR EXISTS (SELECT 1 FROM public.managed_original_retirements receipt_peer WHERE CAST(receipt_peer.asset_id AS text) = p.value->'original'->>'content_id')))
            OR (p.value->'original'->>'owner_kind' = 'task_original' AND EXISTS (
                SELECT 1 FROM public.task_originals receipt_task WHERE CAST(receipt_task.id AS text) = p.value->'original'->>'content_id'))
        ), false))
            OR (NOT p.value ? 'original' AND jsonb_typeof(p.value->'source_bucket') = 'string'
            AND length(p.value->>'source_bucket') > 0
            AND jsonb_typeof(p.value->'source_key') = 'string'
            AND length(p.value->>'source_key') > 0)), false) AS supported
    FROM learning_decisions a
    CROSS JOIN LATERAL jsonb_array_elements(
        CASE WHEN jsonb_typeof(a.snapshot->'source_snapshots') = 'array'
            THEN a.snapshot->'source_snapshots' ELSE '[]'::jsonb END
    ) p(value)
), learning_unknown AS (
    SELECT count(*) AS count FROM learning_history a
    WHERE NOT COALESCE(jsonb_typeof(a.spec) = 'object'
        AND a.spec->'schema' IN ('1'::jsonb, '2'::jsonb)
        AND (NOT a.spec ? 'original_contract' OR a.spec->'original_contract' = '1'::jsonb)
        AND jsonb_typeof(a.spec->'pool') = 'array', false)
        OR EXISTS (SELECT 1 FROM learning_sources s WHERE s.id = a.id AND NOT s.supported)
        OR EXISTS (SELECT 1 FROM learning_decisions d
            WHERE d.round_id = a.id AND (
                NOT COALESCE(jsonb_typeof(d.snapshot->'source_snapshots') = 'array', false)
                OR EXISTS (SELECT 1 FROM decision_sources s WHERE s.id = d.id AND NOT s.supported)
            ))
),
evidence AS MATERIALIZED (
    SELECT r.*, clock.measured_at,
        p.peer_assertions, p.indefinite_retention, p.effective_retain_until,
        p.declared_backup_holds, p.declared_migration_holds,
        CASE WHEN r.identity_state <> 'verified_binding' OR r.storage_identity IS NULL
            OR r.binding_generation IS NULL OR r.location_config_revision IS NULL
            THEN 'unknown'
        WHEN EXISTS (SELECT 1 FROM public.managed_original_creations creation
            WHERE creation.id = r.creation_id AND creation.status = 'verified'
                AND creation.storage_identity = r.storage_identity
                AND creation.bucket = r.bucket AND creation.object_key = r.object_key
                AND creation.location_id = r.location_id
                AND creation.configuration->'original_ref'->>'location_id' = CAST(r.location_id AS text)
                AND creation.configuration->'original_ref'->>'bucket' = r.bucket
                AND creation.configuration->'original_ref'->>'object_key' = r.object_key)
            THEN 'current'
        WHEN r.location_id = CAST(p_location_id AS uuid)
            AND r.storage_identity = p_storage_identity AND r.bucket = p_datasets_bucket
            AND b.location_id = r.location_id AND b.bucket = r.bucket
            AND b.generation = r.binding_generation
            AND l.kind = 's3' AND l.config = CAST(p_location_config AS jsonb)
            AND l.config_revision = r.location_config_revision
            THEN 'current' ELSE 'mismatch' END AS current_identity,
        ((SELECT count(*) FROM public.dataset_asset_locations x
            WHERE x.bucket = r.bucket AND x.object_key = r.object_key)
         + (SELECT count(*) FROM public.dataset_auxiliary_originals x
            WHERE x.bucket = r.bucket AND x.object_key = r.object_key)) AS asset_locations,
        (SELECT count(*) FROM public.dataset_items i
            WHERE r.bucket = p_datasets_bucket AND i.file_path = r.object_key) AS dataset_items,
        (SELECT count(*) FROM yoao_labeling_v1.original_reclaim_task_evidence(r.object_key) t
            WHERE r.bucket = CASE WHEN t.dataset_item_id IS NULL
                THEN p_annotations_bucket ELSE p_datasets_bucket END) AS tasks,
        (SELECT count(*) FROM yoao_labeling_v1.original_reclaim_task_evidence(r.object_key) t
            WHERE r.bucket <> CASE WHEN t.dataset_item_id IS NULL
                THEN p_annotations_bucket ELSE p_datasets_bucket END) AS ambiguous_legacy_tasks,
        (SELECT count(*) FROM yoao_labeling_v1.task_dataset_item_link_rows k
            JOIN public.dataset_items i ON i.id = k.dataset_item_id
            WHERE (r.bucket = p_datasets_bucket AND i.file_path = r.object_key)
                OR EXISTS (SELECT 1 FROM public.dataset_assets a
                    JOIN public.dataset_asset_locations x ON x.asset_id = a.id
                    WHERE a.dataset_item_id = i.id
                        AND x.bucket = r.bucket AND x.object_key = r.object_key)) AS task_dataset_links,
        (SELECT count(DISTINCT s.id) FROM training_samples s WHERE
            (s.sample->>'source_bucket' = r.bucket AND s.sample->>'source_key' = r.object_key)
            OR (s.sample->'original'->>'owner_kind' = 'dataset_asset'
                AND (EXISTS (SELECT 1 FROM public.managed_original_retirements original_peer WHERE original_peer.bucket = r.bucket AND original_peer.object_key = r.object_key AND s.sample->'original'->>'content_id' = CAST(original_peer.asset_id AS text))
                    OR EXISTS (SELECT 1 FROM public.dataset_asset_locations receipt_location
                        WHERE CAST(receipt_location.asset_id AS text) = s.sample->'original'->>'content_id'
                            AND receipt_location.bucket = r.bucket AND receipt_location.object_key = r.object_key)))
            OR (s.sample->'original'->>'owner_kind' = 'task_original' AND EXISTS (
                SELECT 1 FROM public.task_originals receipt_owner
                WHERE CAST(receipt_owner.id AS text) = s.sample->'original'->>'content_id'
                    AND receipt_owner.bucket = r.bucket AND receipt_owner.object_key = r.object_key))
            OR EXISTS (SELECT 1 FROM public.dataset_scan_entries alias_entry
                WHERE CAST(alias_entry.run_id AS text) = s.sample->'source_lineage'->>'scan_run_id'
                    AND alias_entry.path_digest = s.sample->'source_lineage'->>'path_digest'
                    AND alias_entry.observed->>'kind' = 's3'
                    AND alias_entry.observed->>'bucket' = r.bucket
                    AND alias_entry.observed->>'key' = r.object_key)
            OR EXISTS (SELECT 1 FROM public.managed_original_retirements peer
                WHERE md5(peer.bucket) = md5(r.bucket)
                    AND md5(peer.object_key) = md5(r.object_key)
                    AND peer.bucket = r.bucket
                    AND peer.object_key = r.object_key
                    AND (s.sample->'asset_reference'->>'asset_id' = CAST(peer.asset_id AS text)
                        OR s.sample->'asset_reference'->>'dataset_item_id' = CAST(peer.dataset_item_id AS text)))
        ) AS training_versions,
        ((SELECT count(DISTINCT s.id) FROM learning_sources s WHERE
            (s.snapshot->>'source_bucket' = r.bucket AND s.snapshot->>'source_key' = r.object_key)
            OR (s.snapshot->'original'->>'owner_kind' = 'dataset_asset'
                AND (EXISTS (SELECT 1 FROM public.managed_original_retirements original_peer WHERE original_peer.bucket = r.bucket AND original_peer.object_key = r.object_key AND s.snapshot->'original'->>'content_id' = CAST(original_peer.asset_id AS text))
                    OR EXISTS (SELECT 1 FROM public.dataset_asset_locations receipt_location
                        WHERE CAST(receipt_location.asset_id AS text) = s.snapshot->'original'->>'content_id'
                            AND receipt_location.bucket = r.bucket AND receipt_location.object_key = r.object_key)))
            OR (s.snapshot->'original'->>'owner_kind' = 'task_original' AND EXISTS (
                SELECT 1 FROM public.task_originals receipt_owner
                WHERE CAST(receipt_owner.id AS text) = s.snapshot->'original'->>'content_id'
                    AND receipt_owner.bucket = r.bucket AND receipt_owner.object_key = r.object_key))
            OR EXISTS (SELECT 1 FROM public.managed_original_retirements original_peer WHERE original_peer.bucket = r.bucket AND original_peer.object_key = r.object_key AND s.snapshot->>'dataset_item_id' = CAST(original_peer.dataset_item_id AS text)))
         + (SELECT count(DISTINCT s.id) FROM decision_sources s WHERE
            (s.snapshot->>'source_bucket' = r.bucket AND s.snapshot->>'source_key' = r.object_key)
            OR (s.snapshot->'original'->>'owner_kind' = 'dataset_asset'
                AND (EXISTS (SELECT 1 FROM public.managed_original_retirements original_peer WHERE original_peer.bucket = r.bucket AND original_peer.object_key = r.object_key AND s.snapshot->'original'->>'content_id' = CAST(original_peer.asset_id AS text))
                    OR EXISTS (SELECT 1 FROM public.dataset_asset_locations receipt_location
                        WHERE CAST(receipt_location.asset_id AS text) = s.snapshot->'original'->>'content_id'
                            AND receipt_location.bucket = r.bucket AND receipt_location.object_key = r.object_key)))
            OR (s.snapshot->'original'->>'owner_kind' = 'task_original' AND EXISTS (
                SELECT 1 FROM public.task_originals receipt_owner
                WHERE CAST(receipt_owner.id AS text) = s.snapshot->'original'->>'content_id'
                    AND receipt_owner.bucket = r.bucket AND receipt_owner.object_key = r.object_key))
            OR EXISTS (SELECT 1 FROM public.managed_original_retirements original_peer WHERE original_peer.bucket = r.bucket AND original_peer.object_key = r.object_key AND s.snapshot->>'dataset_item_id' = CAST(original_peer.dataset_item_id AS text)))
         + yoao_learning_v1.active_learning_pool_item_count(ARRAY(
            SELECT original_peer.dataset_item_id FROM public.managed_original_retirements original_peer
            WHERE original_peer.bucket = r.bucket AND original_peer.object_key = r.object_key))
         + yoao_learning_v1.active_learning_candidate_item_count(ARRAY(
            SELECT original_peer.dataset_item_id FROM public.managed_original_retirements original_peer
            WHERE original_peer.bucket = r.bucket AND original_peer.object_key = r.object_key))
        ) AS active_learning_roots,
        u.count AS unknown_training_versions,
        au.count AS unknown_active_learning_rounds
    FROM retirement_scope r
    JOIN peer_protection p ON md5(p.bucket) = md5(r.bucket)
        AND md5(p.object_key) = md5(r.object_key)
        AND p.bucket = r.bucket AND p.object_key = r.object_key
    CROSS JOIN clock CROSS JOIN training_unknown u CROSS JOIN learning_unknown au
    LEFT JOIN public.storage_bindings b ON b.purpose = 'datasets'
    LEFT JOIN public.storage_locations l ON l.id = r.location_id
),
classified AS MATERIALIZED (
    SELECT e.*,
        (asset_locations + dataset_items + tasks + task_dataset_links
            + training_versions + active_learning_roots
            + declared_backup_holds + declared_migration_holds > 0) AS protected,
        (indefinite_retention OR effective_retain_until > measured_at) AS retained,
        (NOT indefinite_retention AND effective_retain_until <= measured_at
            AND declared_backup_holds = 0 AND declared_migration_holds = 0
            AND current_identity = 'current'
            AND asset_verification_state = 'verified' AND sha256 IS NOT NULL
            AND sha256 ~ '^[0-9a-f]{64}$'
            AND size_bytes IS NOT NULL AND reference_state = 'present'
            AND verified_at IS NOT NULL
            AND asset_locations + dataset_items + tasks + task_dataset_links
                + training_versions + active_learning_roots = 0
            AND ambiguous_legacy_tasks = 0 AND unknown_training_versions = 0
            AND unknown_active_learning_rounds = 0) AS policy_candidate
    FROM evidence e
),
bounds AS (
    SELECT LEAST(GREATEST(COALESCE(p_limit, 50), 1), 100) AS page_limit
),
page_raw AS (
    SELECT c.*, pg_catalog.row_number() OVER (ORDER BY c.retired_at ASC, c.id ASC) AS rn
    FROM (
        SELECT c.*
        FROM classified c
        CROSS JOIN bounds b
        WHERE p_after_retired_at IS NULL
           OR (c.retired_at, c.id) > (p_after_retired_at, p_after_id)
        ORDER BY c.retired_at ASC, c.id ASC
        LIMIT (SELECT page_limit + 1 FROM bounds)
    ) c
),
totals AS (
    SELECT count(*) AS total_assertions,
        count(*) FILTER (WHERE protected) AS protected_assertions,
        count(*) FILTER (WHERE NOT protected AND retained) AS retained_assertions,
        count(*) FILTER (WHERE NOT protected AND NOT retained) AS blocked_assertions,
        count(*) FILTER (WHERE policy_candidate) AS policy_candidate_assertions,
        count(*) FILTER (WHERE size_bytes IS NULL) AS unknown_size_assertions,
        COALESCE(sum(size_bytes), 0) AS known_asserted_bytes
    FROM classified
)
SELECT
    clock.measured_at,
    jsonb_build_object(
        'location', (SELECT to_jsonb(l) FROM public.storage_locations l
            WHERE l.id = CAST(p_location_id AS uuid)),
        'bindings', (SELECT COALESCE(jsonb_agg(to_jsonb(b) ORDER BY b.purpose), '[]'::jsonb)
            FROM public.storage_bindings b)
    ) AS configuration_fingerprint,
    to_jsonb(totals) || jsonb_build_object(
        'unknown_training_versions', u.count,
        'unknown_active_learning_rounds', au.count
    ) AS counts,
    COALESCE((SELECT jsonb_agg(jsonb_build_object(
        'id', p.id, 'owner_type', p.owner_type, 'asset_id', p.asset_id,
        'auxiliary_original_id', p.auxiliary_original_id, 'dataset_id', p.dataset_id,
        'dataset_item_id', p.dataset_item_id, 'retired_at', p.retired_at,
        'policy_revision', p.policy_revision, 'retain_until', p.retain_until,
        'effective_retain_until', p.effective_retain_until,
        'indefinite_retention', p.indefinite_retention,
        'peer_assertions', p.peer_assertions,
        'declared_backup_holds', p.declared_backup_holds,
        'declared_migration_holds', p.declared_migration_holds,
        'size_bytes', p.size_bytes,
        'identity_state', p.current_identity,
        'status', CASE WHEN p.protected THEN 'protected'
            WHEN p.retained THEN 'retained' ELSE 'blocked' END,
        'policy_candidate', p.policy_candidate,
        'roots', jsonb_build_object(
            'asset_locations', p.asset_locations, 'dataset_items', p.dataset_items,
            'tasks', p.tasks, 'task_dataset_links', p.task_dataset_links,
            'training_versions', p.training_versions,
            'active_learning_roots', p.active_learning_roots,
            'ambiguous_legacy_tasks', p.ambiguous_legacy_tasks
        ),
        'blockers', to_jsonb(array_remove(ARRAY[
            CASE WHEN p.asset_locations > 0 THEN 'current_asset_location' END,
            CASE WHEN p.dataset_items > 0 THEN 'current_dataset_item' END,
            CASE WHEN p.tasks > 0 THEN 'current_task' END,
            CASE WHEN p.task_dataset_links > 0 THEN 'current_task_dataset_link' END,
            CASE WHEN p.training_versions > 0 THEN 'retained_training_version' END,
            CASE WHEN p.active_learning_roots > 0 THEN 'active_learning_history' END,
            CASE WHEN p.retain_until IS NULL THEN 'indefinite_retention' END,
            CASE WHEN p.retain_until > p.measured_at THEN 'retention_window' END,
            CASE WHEN p.retain_until IS NOT NULL AND p.indefinite_retention
                THEN 'related_indefinite_retention' END,
            CASE WHEN p.effective_retain_until > p.measured_at
                AND p.retain_until < p.effective_retain_until
                THEN 'related_retention_window' END,
            CASE WHEN p.declared_backup_holds > 0 THEN 'declared_backup_hold' END,
            CASE WHEN p.declared_migration_holds > 0 THEN 'declared_migration_hold' END,
            CASE WHEN p.current_identity = 'unknown' THEN 'storage_identity_unknown' END,
            CASE WHEN p.current_identity = 'mismatch' THEN 'storage_identity_mismatch' END,
            CASE WHEN p.asset_verification_state <> 'verified' OR p.sha256 IS NULL
                OR p.sha256 !~ '^[0-9a-f]{64}$' OR p.size_bytes IS NULL
                THEN 'content_identity_unverified' END,
            CASE WHEN p.reference_state <> 'present' OR p.verified_at IS NULL
                THEN 'locator_unverified' END,
            CASE WHEN p.unknown_training_versions > 0 THEN 'unsupported_training_snapshot' END,
            CASE WHEN p.unknown_active_learning_rounds > 0 THEN 'unsupported_active_learning_snapshot' END,
            CASE WHEN p.ambiguous_legacy_tasks > 0 THEN 'legacy_task_bucket_unknown' END,
            'exclusive_ownership_unproven', 'backup_holds_unknown',
            'migration_holds_unknown', 'object_presence_not_checked'
        ]::text[], NULL))
    ) ORDER BY p.retired_at ASC, p.id ASC) FROM page_raw p WHERE p.rn <= bounds.page_limit), '[]'::jsonb) AS items,
    EXISTS (SELECT 1 FROM page_raw p WHERE p.rn > bounds.page_limit) AS has_more
FROM clock CROSS JOIN totals CROSS JOIN training_unknown u CROSS JOIN learning_unknown au CROSS JOIN bounds
$function$;
-- aap-statement-break
REVOKE ALL ON FUNCTION yoao_assets_v1.observe_original_reclamation_cursor(uuid, text, text, text, jsonb, integer, timestamptz, uuid)
    FROM PUBLIC;
-- aap-statement-break
CREATE OR REPLACE FUNCTION yoao_assets_v1.observe_original_retention_cursor(
    p_retirement_id uuid,
    p_platform_id uuid,
    p_limit integer,
    p_after_active boolean,
    p_after_created_at timestamptz,
    p_after_id uuid
)
RETURNS TABLE(
    measured_at timestamptz,
    anchor jsonb,
    configuration jsonb,
    peer_fingerprint text,
    hold_fingerprint text,
    before_state jsonb,
    after_state jsonb,
    total_holds bigint,
    history jsonb,
    has_more boolean
)
LANGUAGE sql STABLE SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $function$
WITH anchor AS MATERIALIZED (
    SELECT * FROM public.managed_original_retirements WHERE id = CAST(p_retirement_id AS uuid)
), peers AS MATERIALIZED (
    SELECT r.* FROM public.managed_original_retirements r JOIN anchor a
        ON md5(r.bucket) = md5(a.bucket) AND md5(r.object_key) = md5(a.object_key)
        AND r.bucket = a.bucket AND r.object_key = a.object_key
), holds AS MATERIALIZED (
    SELECT h.* FROM public.managed_original_retention_holds h JOIN peers p ON p.id = h.retirement_id
), deadlines AS (
    SELECT bool_or(retain_until IS NULL) AS indefinite, max(retain_until) AS effective,
        count(*) AS peer_assertions FROM peers
), requirements AS (
    SELECT count(*) FILTER (WHERE released_at IS NULL AND kind = 'backup') AS backup_holds,
        count(*) FILTER (WHERE released_at IS NULL AND kind = 'migration') AS migration_holds,
        count(*) AS total_holds FROM holds
), bounds AS (
    SELECT LEAST(GREATEST(COALESCE(p_limit, 20), 1), 100) AS page_limit
), history_raw AS (
    SELECT h.*,
           pg_catalog.row_number() OVER (
               ORDER BY (h.released_at IS NULL) DESC, h.created_at DESC, h.id ASC
           ) AS rn
    FROM (
        SELECT h.* FROM holds h
        WHERE p_after_id IS NULL
           OR (h.released_at IS NULL) < p_after_active
           OR ((h.released_at IS NULL) = p_after_active AND h.created_at < p_after_created_at)
           OR ((h.released_at IS NULL) = p_after_active AND h.created_at = p_after_created_at AND h.id > p_after_id)
        ORDER BY (h.released_at IS NULL) DESC, h.created_at DESC, h.id ASC
        LIMIT (SELECT page_limit + 1 FROM bounds)
    ) h
)
SELECT statement_timestamp() AS measured_at, to_jsonb(a) AS anchor,
    yoao_assets_v1.original_registry_snapshot(p_platform_id) AS configuration,
    (SELECT encode(sha256(convert_to(COALESCE(string_agg(
        encode(sha256(convert_to(to_jsonb(p)::text, 'UTF8')), 'hex'), '' ORDER BY p.id
    ), ''), 'UTF8')), 'hex') FROM peers p) AS peer_fingerprint,
    (SELECT encode(sha256(convert_to(COALESCE(string_agg(
        encode(sha256(convert_to(to_jsonb(h)::text, 'UTF8')), 'hex'), '' ORDER BY h.id
    ), ''), 'UTF8')), 'hex') FROM holds h) AS hold_fingerprint,
    jsonb_build_object('retain_until', a.retain_until,
        'effective_retain_until', CASE WHEN d.indefinite THEN NULL ELSE d.effective END,
        'indefinite_retention', d.indefinite, 'peer_assertions', d.peer_assertions,
        'backup_holds', q.backup_holds, 'migration_holds', q.migration_holds) AS before_state,
    jsonb_build_object('retain_until', a.retain_until,
        'effective_retain_until', CASE WHEN d.indefinite THEN NULL ELSE d.effective END,
        'indefinite_retention', d.indefinite, 'peer_assertions', d.peer_assertions,
        'backup_holds', q.backup_holds, 'migration_holds', q.migration_holds) AS after_state,
    q.total_holds,
    COALESCE((SELECT jsonb_agg(to_jsonb(h) ORDER BY (h.released_at IS NULL) DESC, h.created_at DESC, h.id ASC)
              FROM history_raw h WHERE h.rn <= bounds.page_limit), '[]'::jsonb) AS history,
    EXISTS (SELECT 1 FROM history_raw h WHERE h.rn > bounds.page_limit) AS has_more
FROM anchor a CROSS JOIN deadlines d CROSS JOIN requirements q CROSS JOIN bounds
$function$;
-- aap-statement-break
REVOKE ALL ON FUNCTION yoao_assets_v1.observe_original_retention_cursor(uuid, uuid, integer, boolean, timestamptz, uuid)
    FROM PUBLIC;
-- aap-statement-break
CREATE OR REPLACE FUNCTION yoao_assets_v1.original_verification_history_cursor(
    p_retirement uuid,
    p_limit integer,
    p_after_requested_at timestamptz,
    p_after_id uuid
)
RETURNS SETOF public.managed_original_verifications
LANGUAGE sql STABLE SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $function$
    SELECT v.*
    FROM public.managed_original_verifications v
    WHERE v.retirement_id = p_retirement
      AND (p_after_requested_at IS NULL OR (v.requested_at, v.id) < (p_after_requested_at, p_after_id))
    ORDER BY v.requested_at DESC, v.id DESC
    LIMIT CASE WHEN p_limit BETWEEN 1 AND 100 THEN p_limit + 1 ELSE 0 END
$function$;
-- aap-statement-break
REVOKE ALL ON FUNCTION yoao_assets_v1.original_verification_history_cursor(uuid, integer, timestamptz, uuid)
    FROM PUBLIC;
-- aap-statement-break
CREATE OR REPLACE FUNCTION yoao_assets_v1.reclaim_history_page_cursor(
    p_retirement uuid,
    p_limit integer,
    p_after_requested_at timestamptz,
    p_after_id uuid
)
RETURNS SETOF public.managed_original_reclaim_attempts
LANGUAGE sql STABLE SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $function$
    SELECT a.*
    FROM public.managed_original_reclaim_attempts a
    WHERE a.retirement_id = p_retirement
      AND (p_after_requested_at IS NULL OR (a.requested_at, a.id) < (p_after_requested_at, p_after_id))
    ORDER BY a.requested_at DESC, a.id DESC
    LIMIT CASE WHEN p_limit BETWEEN 1 AND 100 THEN p_limit + 1 ELSE 0 END
$function$;
-- aap-statement-break
REVOKE ALL ON FUNCTION yoao_assets_v1.reclaim_history_page_cursor(uuid, integer, timestamptz, uuid)
    FROM PUBLIC;
-- aap-statement-break
CREATE OR REPLACE FUNCTION yoao_assets_v1.migration_inventory_history_cursor(
    p_limit integer,
    p_after_created_at timestamptz,
    p_after_job_id uuid
)
RETURNS TABLE(
    async_job_id uuid, window_id uuid, window_revision integer, status character varying,
    created_at timestamptz, started_at timestamptz, completed_at timestamptz, source_location_id uuid,
    limits jsonb, handling jsonb, cancel_requested_at timestamptz, complete boolean, counts jsonb,
    error_code character varying, report_sha256 character varying, report_size_bytes integer
)
LANGUAGE sql STABLE SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $function$
    SELECT i.async_job_id, i.window_id, i.window_revision, i.status,
           i.created_at, i.started_at, i.completed_at, i.source_location_id, i.limits,
           i.handling, i.cancel_requested_at, i.complete, i.counts, i.error_code,
           i.report_sha256, i.report_size_bytes
    FROM public.storage_migration_inventories i
    WHERE p_after_created_at IS NULL
       OR (i.created_at, i.async_job_id) < (p_after_created_at, p_after_job_id)
    ORDER BY i.created_at DESC, i.async_job_id DESC
    LIMIT CASE WHEN p_limit BETWEEN 1 AND 100 THEN p_limit + 1 ELSE 0 END
$function$;
-- aap-statement-break
REVOKE ALL ON FUNCTION yoao_assets_v1.migration_inventory_history_cursor(integer, timestamptz, uuid)
    FROM PUBLIC;
-- aap-statement-break
CREATE OR REPLACE FUNCTION yoao_assets_v1.migration_copy_target_candidates_cursor(
    p_limit integer,
    p_after_name text,
    p_after_id uuid
)
RETURNS TABLE (location_id uuid, name varchar, config_revision integer)
LANGUAGE sql STABLE SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $function$
    SELECT l.id, c.name, l.config_revision
    FROM yoao_assets_storage_v1.location_metadata AS l
    JOIN yoao_assets_storage_v1.connector_origins AS c ON c.id = l.connection_id
    WHERE l.enabled AND l.kind = 's3' AND c.kind = 's3'
      AND c.scope = 'global' AND c.project_id IS NULL AND c.secret_set
      AND (p_after_id IS NULL OR (c.name, l.id) > (p_after_name, p_after_id))
    ORDER BY c.name ASC, l.id ASC
    LIMIT CASE WHEN p_limit BETWEEN 1 AND 100 THEN p_limit + 1 ELSE 0 END
$function$;
-- aap-statement-break
REVOKE ALL ON FUNCTION yoao_assets_v1.migration_copy_target_candidates_cursor(integer, text, uuid)
    FROM PUBLIC;
-- aap-statement-break
CREATE OR REPLACE FUNCTION yoao_assets_v1.migration_copy_target_candidates_count()
RETURNS bigint
LANGUAGE sql STABLE SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $function$
    SELECT pg_catalog.count(*)
    FROM yoao_assets_storage_v1.location_metadata AS l
    JOIN yoao_assets_storage_v1.connector_origins AS c ON c.id = l.connection_id
    WHERE l.enabled AND l.kind = 's3' AND c.kind = 's3'
      AND c.scope = 'global' AND c.project_id IS NULL AND c.secret_set
$function$;
-- aap-statement-break
REVOKE ALL ON FUNCTION yoao_assets_v1.migration_copy_target_candidates_count()
    FROM PUBLIC;
-- aap-statement-break
CREATE OR REPLACE FUNCTION yoao_assets_v1.migration_copy_history_cursor(
    p_limit integer,
    p_after_created_at timestamptz,
    p_after_id uuid
)
RETURNS TABLE (
    id uuid, window_id uuid, window_revision integer, parent_copy_id uuid,
    generation integer, parent_evidence_sha256 varchar, input_fingerprint varchar,
    source_inventory_job_id uuid, source_report_sha256 varchar, source_complete boolean,
    source jsonb, target_location_id uuid, target jsonb, handling jsonb, limits jsonb,
    catalog_sha256 varchar, baseline_sha256 varchar, summary jsonb, last_attempt_id uuid,
    delta_sequence integer, delta_bytes integer, created_at timestamptz, updated_at timestamptz
)
LANGUAGE sql STABLE SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $function$
    SELECT f.id, f.window_id, f.window_revision, f.parent_copy_id,
           f.generation, f.parent_evidence_sha256, f.input_fingerprint,
           f.source_inventory_job_id, f.source_report_sha256, f.source_complete,
           f.source, f.target_location_id, f.target, f.handling, f.limits,
           f.catalog_sha256, f.baseline_sha256, f.summary, f.last_attempt_id,
           f.delta_sequence, f.delta_bytes, f.created_at, f.updated_at
    FROM (
        SELECT c.id FROM public.storage_migration_copies AS c
        WHERE p_after_created_at IS NULL
           OR (c.created_at, c.id) < (p_after_created_at, p_after_id)
        ORDER BY c.created_at DESC, c.id DESC
        LIMIT CASE WHEN p_limit BETWEEN 1 AND 100 THEN p_limit + 1 ELSE 0 END
    ) AS page
    JOIN LATERAL yoao_assets_v1.migration_copy_plan(page.id, 'read') AS f ON true
    ORDER BY f.created_at DESC, f.id DESC
$function$;
-- aap-statement-break
REVOKE ALL ON FUNCTION yoao_assets_v1.migration_copy_history_cursor(integer, timestamptz, uuid)
    FROM PUBLIC;
-- aap-statement-break
CREATE OR REPLACE FUNCTION yoao_assets_v1.migration_copy_history_count()
RETURNS bigint
LANGUAGE sql STABLE SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $function$
    SELECT pg_catalog.count(c.id) FROM public.storage_migration_copies AS c
$function$;
-- aap-statement-break
REVOKE ALL ON FUNCTION yoao_assets_v1.migration_copy_history_count()
    FROM PUBLIC;
-- aap-statement-break
CREATE OR REPLACE FUNCTION yoao_assets_v1.migration_copy_failed_objects_cursor(
    p_copy uuid,
    p_limit integer,
    p_after_object_id text
)
RETURNS TABLE (object_id varchar, size_bytes bigint, error_code text)
LANGUAGE plpgsql STABLE SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $function$
DECLARE
    v_limit integer;
BEGIN
    IF p_copy IS NULL OR p_limit IS NULL OR p_limit NOT BETWEEN 1 AND 100 THEN
        RETURN;
    END IF;
    v_limit := p_limit;
    IF p_after_object_id IS NULL THEN
        RETURN QUERY
        SELECT d.object_id,
               (d.data->>'size_bytes')::bigint,
               CASE WHEN jsonb_typeof(d.data->'error') = 'string'
                         AND d.data->>'error' ~ '^[a-z][a-z0-9_]{0,79}$'
                    THEN d.data->>'error' ELSE 'copy_object_failed' END
        FROM public.storage_migration_copy_deltas AS d
        WHERE d.copy_id = p_copy AND (d.data->>'state') = 'failed'
        ORDER BY d.object_id ASC
        LIMIT v_limit + 1;
    ELSE
        RETURN QUERY
        SELECT d.object_id,
               (d.data->>'size_bytes')::bigint,
               CASE WHEN jsonb_typeof(d.data->'error') = 'string'
                         AND d.data->>'error' ~ '^[a-z][a-z0-9_]{0,79}$'
                    THEN d.data->>'error' ELSE 'copy_object_failed' END
        FROM public.storage_migration_copy_deltas AS d
        WHERE d.copy_id = p_copy AND (d.data->>'state') = 'failed'
          AND d.object_id > p_after_object_id
        ORDER BY d.object_id ASC
        LIMIT v_limit + 1;
    END IF;
END;
$function$;
-- aap-statement-break
REVOKE ALL ON FUNCTION yoao_assets_v1.migration_copy_failed_objects_cursor(uuid, integer, text)
    FROM PUBLIC;
-- aap-statement-break
CREATE OR REPLACE FUNCTION yoao_assets_v1.migration_copy_failed_objects_count(p_copy uuid)
RETURNS bigint
LANGUAGE sql STABLE SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $function$
    SELECT pg_catalog.count(*)
    FROM public.storage_migration_copy_deltas AS d
    WHERE d.copy_id = p_copy AND (d.data->>'state') = 'failed'
$function$;
-- aap-statement-break
REVOKE ALL ON FUNCTION yoao_assets_v1.migration_copy_failed_objects_count(uuid)
    FROM PUBLIC;
-- aap-statement-break
CREATE OR REPLACE FUNCTION yoao_assets_v1.migration_window_history_cursor(
    p_limit integer,
    p_after_created_at timestamptz,
    p_after_id uuid
)
RETURNS TABLE(
    id uuid, parent_copy_id uuid, target_location_id uuid, state character varying,
    revision integer, source_gate_revision integer, source_config_revision integer,
    created_by uuid, created_at timestamptz, updated_at timestamptz
)
LANGUAGE sql STABLE SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $function$
    SELECT w.id, w.parent_copy_id, w.target_location_id, w.state, w.revision, w.source_gate_revision,
           w.source_config_revision, w.created_by, w.created_at, w.updated_at
    FROM public.storage_migration_windows w
    WHERE p_after_created_at IS NULL
       OR (w.created_at, w.id) < (p_after_created_at, p_after_id)
    ORDER BY w.created_at DESC, w.id DESC
    LIMIT CASE WHEN p_limit BETWEEN 1 AND 100 THEN p_limit + 1 ELSE 0 END
$function$;
-- aap-statement-break
REVOKE ALL ON FUNCTION yoao_assets_v1.migration_window_history_cursor(integer, timestamptz, uuid)
    FROM PUBLIC;
