CREATE INDEX IF NOT EXISTS ix_datasets_created_id_desc
    ON public.datasets (created_at DESC, id DESC);
-- aap-statement-break
CREATE INDEX IF NOT EXISTS ix_datasets_active_created_id_desc
    ON public.datasets (created_at DESC, id DESC)
    WHERE archived_at IS NULL;
-- aap-statement-break
CREATE INDEX IF NOT EXISTS ix_datasets_archived_created_id_desc
    ON public.datasets (created_at DESC, id DESC)
    WHERE archived_at IS NOT NULL;
-- aap-statement-break
CREATE INDEX IF NOT EXISTS ix_dataset_items_dataset_created_id_desc
    ON public.dataset_items (dataset_id, created_at DESC, id DESC);
-- aap-statement-break
CREATE INDEX IF NOT EXISTS ix_dataset_items_dataset_scene_created_id_desc
    ON public.dataset_items (dataset_id, scene_id, created_at DESC, id DESC)
    WHERE scene_id IS NOT NULL;
-- aap-statement-break
CREATE INDEX IF NOT EXISTS ix_dataset_items_dataset_type_created_id_desc
    ON public.dataset_items (dataset_id, file_type, created_at DESC, id DESC);
-- aap-statement-break
CREATE INDEX IF NOT EXISTS ix_scenes_dataset_name_id
    ON public.scenes (dataset_id, name ASC, id ASC);
-- aap-statement-break
CREATE INDEX IF NOT EXISTS ix_dataset_sources_created_id_desc
    ON public.dataset_sources (created_at DESC, id DESC);
-- aap-statement-break
CREATE INDEX IF NOT EXISTS ix_dataset_sources_dataset_created_id_desc
    ON public.dataset_sources (dataset_id, created_at DESC, id DESC);
-- aap-statement-break
CREATE INDEX IF NOT EXISTS ix_dataset_scan_runs_source_created_id_desc
    ON public.dataset_scan_runs (source_id, created_at DESC, id DESC);
-- aap-statement-break
CREATE INDEX IF NOT EXISTS ix_dataset_scan_runs_source_complete_completed_created_id_desc
    ON public.dataset_scan_runs (source_id, completed_at DESC, created_at DESC, id DESC)
    WHERE complete = true;
-- aap-statement-break
CREATE INDEX IF NOT EXISTS ix_dataset_source_changes_relocation_candidates
    ON public.dataset_source_changes (run_id, candidate_sha256, path_digest)
    WHERE kind = 'added' AND candidate_sha256 IS NOT NULL;
-- aap-statement-break
CREATE INDEX IF NOT EXISTS ix_dataset_source_revisions_source_digest_rev_desc
    ON public.dataset_source_revisions (source_id, path_digest ASC, revision_number DESC);
-- aap-statement-break
CREATE INDEX IF NOT EXISTS ix_dataset_reference_replicas_primary_active_priority_id
    ON public.dataset_reference_replicas (primary_asset_id, priority ASC, id ASC)
    WHERE revoked_at IS NULL;
-- aap-statement-break
CREATE INDEX IF NOT EXISTS ix_dataset_quality_runs_dataset_created_id_desc
    ON public.dataset_quality_runs (dataset_id, created_at DESC, id DESC);
-- aap-statement-break
CREATE INDEX IF NOT EXISTS ix_dataset_quality_results_run_filename_id
    ON public.dataset_quality_results (run_id, file_name ASC, id ASC);
-- aap-statement-break
CREATE INDEX IF NOT EXISTS ix_dataset_quality_results_run_review_filename_id
    ON public.dataset_quality_results (run_id, review_state, file_name ASC, id ASC);
-- aap-statement-break
CREATE INDEX IF NOT EXISTS ix_dataset_quality_results_run_verified_sha_size
    ON public.dataset_quality_results (run_id, sha256, size_bytes)
    WHERE bytes_verified = true;
-- aap-statement-break
CREATE INDEX IF NOT EXISTS ix_dataset_quality_review_batches_run_created_id_desc
    ON public.dataset_quality_review_batches (quality_run_id, created_at DESC, id DESC);
-- aap-statement-break
CREATE INDEX IF NOT EXISTS ix_dataset_quality_review_members_batch_id
    ON public.dataset_quality_review_members (batch_id, id ASC);
-- aap-statement-break
CREATE OR REPLACE FUNCTION yoao_assets_v1.filtered_dataset_catalog_cursor(
    p_actor_id uuid,
    p_search text,
    p_types text[],
    p_has_scenes boolean,
    p_state text,
    p_location_id uuid,
    p_limit integer,
    p_after_created_at timestamptz,
    p_after_id uuid,
    p_include_total boolean
)
RETURNS jsonb
LANGUAGE plpgsql STABLE SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $function$
DECLARE
    v_limit integer := LEAST(GREATEST(COALESCE(p_limit, 50), 1), 200);
    v_items jsonb := '[]'::jsonb;
    v_has_more boolean := false;
    v_total bigint := NULL;
BEGIN
    WITH page_raw AS (
        SELECT d.id, d.created_at, d.archived_at, d.archived_by, d.lifecycle_revision
        FROM public.datasets AS d
        WHERE (p_state = 'all' OR ((p_state = 'archived') = (d.archived_at IS NOT NULL)))
          AND (p_search IS NULL OR d.name ILIKE ('%' || p_search || '%'))
          AND (p_types IS NULL OR d.data_type = ANY (p_types))
          AND (p_has_scenes IS NULL OR p_has_scenes = EXISTS (
              SELECT 1 FROM public.scenes AS s WHERE s.dataset_id = d.id
          ))
          AND (p_location_id IS NULL OR EXISTS (
              SELECT 1 FROM public.dataset_sources AS s
              WHERE s.dataset_id = d.id AND s.location_id = p_location_id
                AND yoao_assets_v1.dataset_source_visible(p_actor_id, s.id)
          ))
          AND (p_after_created_at IS NULL OR (d.created_at, d.id) < (p_after_created_at, p_after_id))
        ORDER BY d.created_at DESC, d.id DESC
        LIMIT v_limit + 1
    ), numbered AS (
        SELECT id, created_at, archived_at, archived_by, lifecycle_revision,
               pg_catalog.row_number() OVER (ORDER BY created_at DESC, id DESC) AS rn
        FROM page_raw
    )
    SELECT
        COALESCE(
            pg_catalog.jsonb_agg(
                yoao_assets_v1._catalog_dataset_summary(n.id) || pg_catalog.jsonb_build_object(
                    'archived_at', n.archived_at,
                    'archived_by', n.archived_by,
                    'lifecycle_revision', n.lifecycle_revision
                ) ORDER BY n.created_at DESC, n.id DESC
            ) FILTER (WHERE n.rn <= v_limit),
            '[]'::jsonb
        ),
        COALESCE(pg_catalog.bool_or(n.rn > v_limit), false)
    INTO v_items, v_has_more
    FROM numbered AS n;

    IF COALESCE(p_include_total, p_after_created_at IS NULL) THEN
        SELECT pg_catalog.count(*)
        INTO v_total
        FROM public.datasets AS d
        WHERE (p_state = 'all' OR ((p_state = 'archived') = (d.archived_at IS NOT NULL)))
          AND (p_search IS NULL OR d.name ILIKE ('%' || p_search || '%'))
          AND (p_types IS NULL OR d.data_type = ANY (p_types))
          AND (p_has_scenes IS NULL OR p_has_scenes = EXISTS (
              SELECT 1 FROM public.scenes AS s WHERE s.dataset_id = d.id
          ))
          AND (p_location_id IS NULL OR EXISTS (
              SELECT 1 FROM public.dataset_sources AS s
              WHERE s.dataset_id = d.id AND s.location_id = p_location_id
                AND yoao_assets_v1.dataset_source_visible(p_actor_id, s.id)
          ));
    END IF;

    RETURN pg_catalog.jsonb_build_object(
        'items', v_items,
        'has_more', v_has_more,
        'total', v_total
    );
END
$function$;
-- aap-statement-break
REVOKE ALL ON FUNCTION yoao_assets_v1.filtered_dataset_catalog_cursor(uuid, text, text[], boolean, text, uuid, integer, timestamptz, uuid, boolean) FROM PUBLIC;
-- aap-statement-break
CREATE OR REPLACE FUNCTION yoao_assets_v1.dataset_workbench_item_matches_cursor(
    p_actor_id uuid,
    p_dataset_id uuid,
    p_source_id uuid,
    p_state text,
    p_search text,
    p_scene_id uuid,
    p_media_type text,
    p_extension text,
    p_dimension_state text,
    p_min_width integer,
    p_max_width integer,
    p_min_height integer,
    p_max_height integer,
    p_item_id uuid,
    p_limit integer,
    p_after_created_at timestamptz,
    p_after_id uuid
)
RETURNS TABLE (item_id uuid, created_at timestamptz)
LANGUAGE sql STABLE SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $function$
    SELECT item.id, item.created_at
    FROM public.dataset_items AS item
    CROSS JOIN LATERAL (SELECT COALESCE(item.width > 0 AND item.height > 0, false) AS known) AS dimensions
    WHERE p_actor_id IS NOT NULL AND item.dataset_id = p_dataset_id
      AND (p_item_id IS NULL OR item.id = p_item_id)
      AND (p_source_id IS NULL OR (
          EXISTS (SELECT 1 FROM public.dataset_sources AS source
                  WHERE source.id = p_source_id AND source.dataset_id = p_dataset_id
                    AND yoao_assets_v1.dataset_source_visible(p_actor_id, source.id))
          AND (
              EXISTS (SELECT 1 FROM public.dataset_source_items AS head
                      WHERE head.source_id = p_source_id AND head.dataset_item_id = item.id)
              OR EXISTS (SELECT 1 FROM public.dataset_references AS ref
                         WHERE ref.source_id = p_source_id AND ref.dataset_item_id = item.id)
          )
      ))
      AND (p_scene_id IS NULL OR (
          item.scene_id = p_scene_id AND EXISTS (SELECT 1 FROM public.scenes AS scene
                                                WHERE scene.id = p_scene_id AND scene.dataset_id = p_dataset_id)
      ))
      AND (p_search IS NULL OR item.file_name ILIKE ('%' || p_search || '%'))
      AND (p_media_type IS NULL OR item.file_type = p_media_type)
      AND (p_extension IS NULL OR (
          item.file_name ~ '[^/]+[.][^/.]+$'
          AND pg_catalog.lower(substring(item.file_name FROM '[^/.]+$')) IN (
              p_extension, CASE WHEN p_extension = 'jpg' THEN 'jpeg' ELSE p_extension END
          )
      ))
      AND (p_dimension_state IS DISTINCT FROM 'known' OR dimensions.known)
      AND (p_dimension_state IS DISTINCT FROM 'unknown' OR NOT dimensions.known)
      AND (pg_catalog.num_nonnulls(p_min_width, p_max_width, p_min_height, p_max_height) = 0 OR dimensions.known)
      AND (p_min_width IS NULL OR item.width >= p_min_width)
      AND (p_max_width IS NULL OR item.width <= p_max_width)
      AND (p_min_height IS NULL OR item.height >= p_min_height)
      AND (p_max_height IS NULL OR item.height <= p_max_height)
      AND CASE WHEN p_state IS NULL THEN true ELSE item.id IN (
          SELECT observation.item_id
          FROM yoao_assets_v1._dataset_workbench_observations(
              p_actor_id, p_dataset_id, NULL,
              CASE WHEN p_item_id IS NOT NULL THEN ARRAY[p_item_id] END, NULL, false
          ) AS observation
          WHERE observation.state = p_state
      ) END
      AND (p_after_created_at IS NULL OR (item.created_at, item.id) < (p_after_created_at, p_after_id))
    ORDER BY item.created_at DESC, item.id DESC
    LIMIT LEAST(GREATEST(COALESCE(p_limit, 50), 1), 200) + 1
$function$;
-- aap-statement-break
REVOKE ALL ON FUNCTION yoao_assets_v1.dataset_workbench_item_matches_cursor(uuid, uuid, uuid, text, text, uuid, text, text, text, integer, integer, integer, integer, uuid, integer, timestamptz, uuid) FROM PUBLIC;
-- aap-statement-break
CREATE OR REPLACE FUNCTION yoao_assets_v1.dataset_scene_choices_cursor(
    p_dataset_id uuid,
    p_search text,
    p_limit integer,
    p_after_name text,
    p_after_id uuid,
    p_include_total boolean
)
RETURNS jsonb
LANGUAGE plpgsql STABLE SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $function$
DECLARE
    v_limit integer := LEAST(GREATEST(COALESCE(p_limit, 20), 1), 100);
    v_items jsonb := '[]'::jsonb;
    v_has_more boolean := false;
    v_total bigint := NULL;
BEGIN
    WITH page_raw AS (
        SELECT scene.id, scene.display_id::text AS display_id, scene.name::text AS name
        FROM public.scenes AS scene
        WHERE scene.dataset_id = p_dataset_id
          AND (NULLIF(p_search, '') IS NULL OR scene.name ILIKE ('%' || p_search || '%'))
          AND (p_after_name IS NULL OR (scene.name, scene.id) > (p_after_name, p_after_id))
        ORDER BY scene.name ASC, scene.id ASC
        LIMIT v_limit + 1
    ), numbered AS (
        SELECT id, display_id, name,
               pg_catalog.row_number() OVER (ORDER BY name ASC, id ASC) AS rn
        FROM page_raw
    )
    SELECT
        COALESCE(
            pg_catalog.jsonb_agg(
                pg_catalog.jsonb_build_object('id', n.id, 'display_id', n.display_id, 'name', n.name)
                ORDER BY n.name ASC, n.id ASC
            ) FILTER (WHERE n.rn <= v_limit),
            '[]'::jsonb
        ),
        COALESCE(pg_catalog.bool_or(n.rn > v_limit), false)
    INTO v_items, v_has_more
    FROM numbered AS n;

    IF COALESCE(p_include_total, p_after_name IS NULL) THEN
        SELECT pg_catalog.count(*)
        INTO v_total
        FROM public.scenes AS scene
        WHERE scene.dataset_id = p_dataset_id
          AND (NULLIF(p_search, '') IS NULL OR scene.name ILIKE ('%' || p_search || '%'));
    END IF;

    RETURN pg_catalog.jsonb_build_object(
        'items', v_items,
        'has_more', v_has_more,
        'total', v_total
    );
END
$function$;
-- aap-statement-break
REVOKE ALL ON FUNCTION yoao_assets_v1.dataset_scene_choices_cursor(uuid, text, integer, text, uuid, boolean) FROM PUBLIC;
-- aap-statement-break
CREATE OR REPLACE FUNCTION yoao_assets_v1.visible_dataset_sources_cursor(
    p_actor_id uuid,
    p_dataset_id uuid,
    p_limit integer,
    p_after_created_at timestamptz,
    p_after_id uuid,
    p_include_total boolean
)
RETURNS jsonb
LANGUAGE plpgsql STABLE SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $function$
DECLARE
    v_limit integer := LEAST(GREATEST(COALESCE(p_limit, 100), 1), 200);
    v_items jsonb := '[]'::jsonb;
    v_has_more boolean := false;
    v_total bigint := NULL;
BEGIN
    WITH page_raw AS (
        SELECT s.id, s.dataset_id, s.location_id, s.name::text AS name,
               s.config, s.config_revision, s.enabled, s.generation,
               s.root_identity, s.ownership_mode::text AS ownership_mode,
               s.cache_policy::text AS cache_policy, s.policy_revision,
               s.external_protection_revision, s.external_protection,
               s.unregistered_at, s.created_at
        FROM public.dataset_sources AS s
        WHERE (p_dataset_id IS NULL OR s.dataset_id = p_dataset_id)
          AND yoao_assets_v1.dataset_source_visible(p_actor_id, s.id)
          AND (p_after_created_at IS NULL OR (s.created_at, s.id) < (p_after_created_at, p_after_id))
        ORDER BY s.created_at DESC, s.id DESC
        LIMIT v_limit + 1
    ), numbered AS (
        SELECT page_raw.*,
               pg_catalog.row_number() OVER (ORDER BY created_at DESC, id DESC) AS rn
        FROM page_raw
    )
    SELECT
        COALESCE(
            pg_catalog.jsonb_agg(
                pg_catalog.to_jsonb(n) - 'rn'
                ORDER BY n.created_at DESC, n.id DESC
            ) FILTER (WHERE n.rn <= v_limit),
            '[]'::jsonb
        ),
        COALESCE(pg_catalog.bool_or(n.rn > v_limit), false)
    INTO v_items, v_has_more
    FROM numbered AS n;

    IF COALESCE(p_include_total, p_after_created_at IS NULL) THEN
        SELECT pg_catalog.count(*)
        INTO v_total
        FROM public.dataset_sources AS s
        WHERE (p_dataset_id IS NULL OR s.dataset_id = p_dataset_id)
          AND yoao_assets_v1.dataset_source_visible(p_actor_id, s.id);
    END IF;

    RETURN pg_catalog.jsonb_build_object(
        'items', v_items,
        'has_more', v_has_more,
        'total', v_total
    );
END
$function$;
-- aap-statement-break
REVOKE ALL ON FUNCTION yoao_assets_v1.visible_dataset_sources_cursor(uuid, uuid, integer, timestamptz, uuid, boolean) FROM PUBLIC;
-- aap-statement-break
CREATE OR REPLACE FUNCTION yoao_assets_v1.list_dataset_scans_cursor(
    p_actor_id uuid,
    p_source_id uuid,
    p_complete boolean,
    p_active_only boolean,
    p_limit integer,
    p_after_completed_at timestamptz,
    p_after_created_at timestamptz,
    p_after_id uuid,
    p_include_total boolean
)
RETURNS TABLE (items jsonb, has_more boolean, total bigint)
LANGUAGE plpgsql STABLE SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $function$
DECLARE
    v_limit integer := LEAST(GREATEST(COALESCE(p_limit, 100), 1), 200);
    v_items jsonb := '[]'::jsonb;
    v_has_more boolean := false;
    v_total bigint := NULL;
    v_visible boolean := yoao_assets_v1.dataset_source_visible(p_actor_id, p_source_id);
BEGIN
    IF NOT COALESCE(v_visible, false) THEN
        IF COALESCE(p_include_total, p_after_id IS NULL) THEN
            v_total := 0;
        END IF;
        RETURN QUERY SELECT v_items, v_has_more, v_total;
        RETURN;
    END IF;

    IF p_complete IS TRUE THEN
        WITH page_raw AS (
            SELECT run.id, run.source_id, COALESCE((run.snapshot ->> 'source_revision')::integer, 0) AS source_revision,
                   run.async_job_id, run.status, run.phase, run.complete, run.generation,
                   run.error_code, run.counts, run.created_at, run.completed_at
            FROM public.dataset_scan_runs AS run
            WHERE run.source_id = p_source_id
              AND run.complete = true
              AND (NOT p_active_only OR run.status IN ('pending', 'running'))
              AND (
                  p_after_id IS NULL
                  OR (run.completed_at, run.created_at, run.id) < (p_after_completed_at, p_after_created_at, p_after_id)
              )
            ORDER BY run.completed_at DESC, run.created_at DESC, run.id DESC
            LIMIT v_limit + 1
        ), numbered AS (
            SELECT page_raw.*,
                   pg_catalog.row_number() OVER (ORDER BY completed_at DESC, created_at DESC, id DESC) AS rn
            FROM page_raw
        )
        SELECT
            COALESCE(
                pg_catalog.jsonb_agg(pg_catalog.to_jsonb(n) - 'rn' ORDER BY n.completed_at DESC, n.created_at DESC, n.id DESC)
                FILTER (WHERE n.rn <= v_limit),
                '[]'::jsonb
            ),
            COALESCE(pg_catalog.bool_or(n.rn > v_limit), false)
        INTO v_items, v_has_more
        FROM numbered AS n;
    ELSE
        WITH page_raw AS (
            SELECT run.id, run.source_id, COALESCE((run.snapshot ->> 'source_revision')::integer, 0) AS source_revision,
                   run.async_job_id, run.status, run.phase, run.complete, run.generation,
                   run.error_code, run.counts, run.created_at, run.completed_at
            FROM public.dataset_scan_runs AS run
            WHERE run.source_id = p_source_id
              AND (p_complete IS NULL OR run.complete = p_complete)
              AND (NOT p_active_only OR run.status IN ('pending', 'running'))
              AND (p_after_id IS NULL OR (run.created_at, run.id) < (p_after_created_at, p_after_id))
            ORDER BY run.created_at DESC, run.id DESC
            LIMIT v_limit + 1
        ), numbered AS (
            SELECT page_raw.*,
                   pg_catalog.row_number() OVER (ORDER BY created_at DESC, id DESC) AS rn
            FROM page_raw
        )
        SELECT
            COALESCE(
                pg_catalog.jsonb_agg(pg_catalog.to_jsonb(n) - 'rn' ORDER BY n.created_at DESC, n.id DESC)
                FILTER (WHERE n.rn <= v_limit),
                '[]'::jsonb
            ),
            COALESCE(pg_catalog.bool_or(n.rn > v_limit), false)
        INTO v_items, v_has_more
        FROM numbered AS n;
    END IF;

    IF COALESCE(p_include_total, p_after_id IS NULL) THEN
        SELECT pg_catalog.count(*)
        INTO v_total
        FROM public.dataset_scan_runs AS run
        WHERE run.source_id = p_source_id
          AND (p_complete IS NULL OR run.complete = p_complete)
          AND (NOT p_active_only OR run.status IN ('pending', 'running'));
    END IF;

    RETURN QUERY SELECT v_items, v_has_more, v_total;
END
$function$;
-- aap-statement-break
REVOKE ALL ON FUNCTION yoao_assets_v1.list_dataset_scans_cursor(uuid, uuid, boolean, boolean, integer, timestamptz, timestamptz, uuid, boolean) FROM PUBLIC;
-- aap-statement-break
CREATE OR REPLACE FUNCTION yoao_assets_v1.directory_scan_entry_page_cursor(
    p_actor_id uuid,
    p_run_id uuid,
    p_limit integer,
    p_after_path_digest text,
    p_include_total boolean
)
RETURNS jsonb
LANGUAGE plpgsql STABLE SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $function$
DECLARE
    v_limit integer := LEAST(GREATEST(COALESCE(p_limit, 100), 1), 200);
    v_items jsonb := '[]'::jsonb;
    v_has_more boolean := false;
    v_total bigint := NULL;
    v_run_id uuid;
    v_source_id uuid;
    v_anchor jsonb;
BEGIN
    IF p_actor_id IS NULL OR p_run_id IS NULL THEN
        RETURN NULL;
    END IF;

    SELECT r.id, r.source_id, r.snapshot -> 'anchor'
    INTO v_run_id, v_source_id, v_anchor
    FROM public.dataset_scan_runs AS r
    WHERE r.id = p_run_id AND yoao_assets_v1.dataset_source_visible(p_actor_id, r.source_id);

    IF v_run_id IS NULL THEN
        IF COALESCE(p_include_total, p_after_path_digest IS NULL) THEN
            v_total := 0;
        END IF;
        RETURN pg_catalog.jsonb_build_object('total', v_total, 'has_more', false, 'items', '[]'::jsonb);
    END IF;

    WITH page_raw AS (
        SELECT e.path_digest, e.relative_path, e.kind, e.state, e.observed -> 'size' AS size_bytes,
               e.verified_content
        FROM public.dataset_scan_entries AS e
        WHERE e.run_id = v_run_id
          AND e.relative_path <> ''
          AND (p_after_path_digest IS NULL OR e.path_digest > p_after_path_digest)
        ORDER BY e.path_digest ASC
        LIMIT v_limit + 1
    ), numbered AS (
        SELECT page_raw.*,
               pg_catalog.row_number() OVER (ORDER BY path_digest ASC) AS rn
        FROM page_raw
    ), page AS (
        SELECT path_digest, relative_path, kind, state, size_bytes, verified_content
        FROM numbered
        WHERE rn <= v_limit
    ), details AS (
        SELECT page.*, head.dataset_item_id AS head_item_id, preview.state AS preview_state,
               preview.size_bytes AS preview_bytes,
               CASE
                   WHEN history.id IS NOT NULL THEN history.dataset_item_id
                   WHEN page.verified_content IS NOT NULL
                    AND head.content_sha256 = page.verified_content ->> 'sha256'
                    AND baseline.verified_content -> 'observation' = page.verified_content -> 'observation'
                    AND baseline_run.snapshot -> 'anchor' = v_anchor
                   THEN head.dataset_item_id
               END AS registered_item_id
        FROM page
        LEFT JOIN public.dataset_source_items AS head
               ON head.source_id = v_source_id AND head.path_digest = page.path_digest
        LEFT JOIN public.dataset_scan_entries AS baseline
               ON baseline.run_id = head.run_id AND baseline.path_digest = head.path_digest
        LEFT JOIN public.dataset_scan_runs AS baseline_run ON baseline_run.id = head.run_id
        LEFT JOIN LATERAL (
            SELECT revision.id, revision.dataset_item_id FROM public.dataset_source_revisions AS revision
            WHERE revision.run_id = v_run_id AND revision.source_id = v_source_id
              AND revision.path_digest = page.path_digest
            ORDER BY revision.acceptance_order DESC LIMIT 1
        ) AS history ON true
        LEFT JOIN public.dataset_source_previews AS preview
               ON preview.source_id = v_source_id AND preview.path_digest = page.path_digest
    )
    SELECT
        COALESCE((SELECT pg_catalog.jsonb_agg(pg_catalog.jsonb_build_object(
            'path_digest', d.path_digest, 'relative_path', d.relative_path,
            'kind', d.kind, 'state', d.state, 'size_bytes', d.size_bytes,
            'content_verified', d.verified_content IS NOT NULL,
            'registered_item_id', d.registered_item_id,
            'preview_state', CASE WHEN d.head_item_id = d.registered_item_id THEN d.preview_state END,
            'preview_bytes', CASE WHEN d.head_item_id = d.registered_item_id THEN d.preview_bytes END,
            'verified_content', CASE WHEN d.verified_content IS NOT NULL THEN pg_catalog.jsonb_build_object(
                'sha256', d.verified_content -> 'sha256',
                'size_bytes', d.verified_content -> 'size_bytes',
                'media_type', d.verified_content -> 'media_type',
                'width', d.verified_content -> 'width',
                'height', d.verified_content -> 'height',
                'verified_at', d.verified_content -> 'verified_at'
            ) END
        ) ORDER BY d.path_digest ASC) FROM details AS d), '[]'::jsonb),
        COALESCE((SELECT pg_catalog.bool_or(rn > v_limit) FROM numbered), false)
    INTO v_items, v_has_more;

    IF COALESCE(p_include_total, p_after_path_digest IS NULL) THEN
        SELECT pg_catalog.count(*)
        INTO v_total
        FROM public.dataset_scan_entries AS e
        WHERE e.run_id = v_run_id AND e.relative_path <> '';
    END IF;

    RETURN pg_catalog.jsonb_build_object(
        'total', v_total,
        'has_more', v_has_more,
        'items', v_items
    );
END
$function$;
-- aap-statement-break
REVOKE ALL ON FUNCTION yoao_assets_v1.directory_scan_entry_page_cursor(uuid, uuid, integer, text, boolean) FROM PUBLIC;
-- aap-statement-break
CREATE OR REPLACE FUNCTION yoao_assets_v1.directory_registration_entries_cursor(
    p_run_id uuid,
    p_state text,
    p_limit integer,
    p_after_path_digest text,
    p_include_total boolean
)
RETURNS jsonb
LANGUAGE plpgsql STABLE SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $function$
DECLARE
    v_limit integer := LEAST(GREATEST(COALESCE(p_limit, 20), 1), 200);
    v_items jsonb := '[]'::jsonb;
    v_has_more boolean := false;
    v_total bigint := NULL;
BEGIN
    WITH page_raw AS (
        SELECT e.path_digest, o.relative_path, e.state, e.item_id, e.error_code, e.attempts,
               (o.observed ->> 'size')::bigint AS size_bytes, o.verified_content ->> 'sha256' AS sha256,
               e.preview_estimated_bytes, e.preview_error
        FROM public.dataset_registration_runs AS r
        JOIN public.dataset_registration_entries AS e ON e.run_id = r.id
        JOIN public.dataset_scan_entries AS o ON o.run_id = r.scan_run_id AND o.path_digest = e.path_digest
        WHERE r.id = p_run_id
          AND (p_state IS NULL OR e.state = p_state)
          AND (p_after_path_digest IS NULL OR e.path_digest > p_after_path_digest)
        ORDER BY e.path_digest ASC
        LIMIT v_limit + 1
    ), numbered AS (
        SELECT page_raw.*,
               pg_catalog.row_number() OVER (ORDER BY path_digest ASC) AS rn
        FROM page_raw
    )
    SELECT
        COALESCE(
            pg_catalog.jsonb_agg(pg_catalog.to_jsonb(n) - 'rn' ORDER BY n.path_digest ASC)
            FILTER (WHERE n.rn <= v_limit),
            '[]'::jsonb
        ),
        COALESCE(pg_catalog.bool_or(n.rn > v_limit), false)
    INTO v_items, v_has_more
    FROM numbered AS n;

    IF COALESCE(p_include_total, p_after_path_digest IS NULL) THEN
        SELECT pg_catalog.count(*)
        INTO v_total
        FROM public.dataset_registration_runs AS r
        JOIN public.dataset_registration_entries AS e ON e.run_id = r.id
        JOIN public.dataset_scan_entries AS o ON o.run_id = r.scan_run_id AND o.path_digest = e.path_digest
        WHERE r.id = p_run_id AND (p_state IS NULL OR e.state = p_state);
    END IF;

    RETURN pg_catalog.jsonb_build_object(
        'total', v_total,
        'has_more', v_has_more,
        'items', v_items
    );
END
$function$;
-- aap-statement-break
REVOKE ALL ON FUNCTION yoao_assets_v1.directory_registration_entries_cursor(uuid, text, integer, text, boolean) FROM PUBLIC;
-- aap-statement-break
CREATE OR REPLACE FUNCTION yoao_assets_v1.directory_registration_changes_cursor(
    p_run_id uuid,
    p_kind text,
    p_limit integer,
    p_after_path_digest text,
    p_include_total boolean
)
RETURNS jsonb
LANGUAGE plpgsql STABLE SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $function$
DECLARE
    v_limit integer := LEAST(GREATEST(COALESCE(p_limit, 20), 1), 200);
    v_run public.dataset_registration_runs;
    v_counts jsonb := '{}'::jsonb;
    v_remaining_added bigint := 0;
    v_items jsonb := '[]'::jsonb;
    v_has_more boolean := false;
    v_total bigint := NULL;
BEGIN
    SELECT r.* INTO v_run FROM public.dataset_registration_runs AS r WHERE r.id = p_run_id;
    IF NOT FOUND THEN
        RETURN NULL;
    END IF;

    IF v_run.comparison_complete THEN
        SELECT pg_catalog.jsonb_build_object(
                'added', 0, 'unchanged', 0, 'changed', 0,
                'not_seen', 0, 'excluded', 0, 'unreadable', 0
            )
            || COALESCE(pg_catalog.jsonb_object_agg(t.kind, t.n), '{}'::jsonb)
        INTO v_counts
        FROM (
            SELECT c.kind, pg_catalog.count(*) AS n
            FROM public.dataset_source_changes AS c
            WHERE c.run_id = v_run.id
            GROUP BY c.kind
        ) AS t;

        SELECT pg_catalog.count(*)
        INTO v_remaining_added
        FROM public.dataset_source_changes AS c
        JOIN public.dataset_registration_entries AS e
            ON e.run_id = v_run.id AND e.path_digest = c.path_digest
        WHERE c.run_id = v_run.id AND c.kind = 'added' AND e.state = 'ready';

        WITH page_raw AS (
            SELECT c.path_digest, c.relative_path, c.kind, c.reason,
                   c.before_revision_id, c.before_item_id, c.before_sha256, c.candidate_sha256
            FROM public.dataset_source_changes AS c
            WHERE c.run_id = v_run.id
              AND (p_kind IS NULL OR c.kind = p_kind)
              AND (p_after_path_digest IS NULL OR c.path_digest > p_after_path_digest)
            ORDER BY c.path_digest ASC
            LIMIT v_limit + 1
        ), numbered AS (
            SELECT page_raw.*,
                   pg_catalog.row_number() OVER (ORDER BY path_digest ASC) AS rn
            FROM page_raw
        ), page AS (
            SELECT path_digest, relative_path, kind, reason,
                   before_revision_id, before_item_id, before_sha256, candidate_sha256
            FROM numbered
            WHERE rn <= v_limit
        ), enriched AS (
            SELECT c.path_digest, c.relative_path, c.kind, c.reason, c.before_item_id, c.before_revision_id,
                a.id AS accepted_revision_id, a.item_id_at_accept AS accepted_item_id,
                (a.id IS NULL AND v_run.phase = 'preflight' AND v_run.status = 'completed'
                    AND c.kind = 'changed' AND c.reason = 'content_changed' AND c.before_revision_id IS NOT NULL) IS TRUE AS can_accept_revision,
                (a.id IS NULL AND v_run.phase = 'preflight' AND v_run.status = 'completed' AND c.kind = 'changed'
                    AND c.reason = 'observation_changed' AND c.before_revision_id IS NOT NULL
                    AND c.before_item_id IS NOT NULL AND c.before_sha256 = c.candidate_sha256) IS TRUE AS can_revalidate,
                (a.id IS NULL AND v_run.phase = 'preflight' AND v_run.status = 'completed' AND c.kind = 'not_seen'
                    AND c.before_revision_id IS NOT NULL AND c.before_item_id IS NOT NULL) AS can_relocate,
                CASE WHEN a.path_digest <> old.path_digest THEN observed.relative_path END AS relocated_to_path,
                c.before_sha256, c.candidate_sha256, e.state AS registration_state, e.error_code
            FROM page AS c
            LEFT JOIN public.dataset_registration_entries AS e ON e.run_id = v_run.id AND e.path_digest = c.path_digest
            LEFT JOIN public.dataset_source_revisions AS a ON a.registration_id = v_run.id AND
                (a.path_digest = c.path_digest OR (c.kind = 'not_seen' AND a.previous_revision_id = c.before_revision_id))
            LEFT JOIN public.dataset_source_revisions AS old ON old.id = a.previous_revision_id
            LEFT JOIN public.dataset_scan_entries AS observed ON observed.run_id = a.run_id AND observed.path_digest = a.path_digest
        )
        SELECT
            COALESCE((SELECT pg_catalog.jsonb_agg(pg_catalog.to_jsonb(en) ORDER BY en.path_digest ASC) FROM enriched AS en), '[]'::jsonb),
            COALESCE((SELECT pg_catalog.bool_or(rn > v_limit) FROM numbered), false)
        INTO v_items, v_has_more;

        IF COALESCE(p_include_total, p_after_path_digest IS NULL) THEN
            SELECT pg_catalog.count(*)
            INTO v_total
            FROM public.dataset_source_changes AS c
            WHERE c.run_id = v_run.id AND (p_kind IS NULL OR c.kind = p_kind);
        END IF;
    ELSIF COALESCE(p_include_total, p_after_path_digest IS NULL) THEN
        v_total := 0;
    END IF;

    RETURN pg_catalog.jsonb_build_object(
        'complete', v_run.comparison_complete,
        'observed_at', v_run.created_at,
        'counts', v_counts,
        'remaining_added_count', v_remaining_added,
        'total', v_total,
        'has_more', v_has_more,
        'items', v_items
    );
END
$function$;
-- aap-statement-break
REVOKE ALL ON FUNCTION yoao_assets_v1.directory_registration_changes_cursor(uuid, text, integer, text, boolean) FROM PUBLIC;
-- aap-statement-break
CREATE OR REPLACE FUNCTION yoao_assets_v1.directory_relocation_candidates_cursor(
    p_run_id uuid,
    p_digest text,
    p_limit integer,
    p_after_path_digest text,
    p_include_total boolean
)
RETURNS jsonb
LANGUAGE plpgsql STABLE SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $function$
DECLARE
    v_limit integer := LEAST(GREATEST(COALESCE(p_limit, 20), 1), 200);
    v_run public.dataset_registration_runs;
    v_old public.dataset_source_changes;
    v_items jsonb := '[]'::jsonb;
    v_has_more boolean := false;
    v_total bigint := NULL;
BEGIN
    SELECT r.* INTO v_run FROM public.dataset_registration_runs AS r WHERE r.id = p_run_id;
    SELECT c.* INTO v_old FROM public.dataset_source_changes AS c WHERE c.run_id = p_run_id AND c.path_digest = p_digest;
    IF v_run.comparison_complete IS NOT TRUE OR v_run.phase <> 'preflight' OR v_run.status <> 'completed'
        OR v_old.kind IS DISTINCT FROM 'not_seen' OR v_old.before_revision_id IS NULL THEN
        RETURN pg_catalog.jsonb_build_object('error_code', 'revision_preflight_required');
    END IF;
    IF EXISTS (SELECT 1 FROM public.dataset_source_revisions AS a
        WHERE a.registration_id = p_run_id AND a.previous_revision_id = v_old.before_revision_id)
        OR NOT EXISTS (SELECT 1 FROM public.dataset_source_items AS h
            WHERE h.source_id = v_run.source_id AND h.path_digest = p_digest AND h.current_revision_id = v_old.before_revision_id) THEN
        IF COALESCE(p_include_total, p_after_path_digest IS NULL) THEN
            v_total := 0;
        END IF;
        RETURN pg_catalog.jsonb_build_object('total', v_total, 'has_more', false, 'items', '[]'::jsonb);
    END IF;

    WITH page_raw AS (
        SELECT c.path_digest, c.relative_path, c.candidate_sha256
        FROM public.dataset_source_changes AS c
        JOIN public.dataset_registration_entries AS e ON e.run_id = c.run_id AND e.path_digest = c.path_digest
        WHERE c.run_id = p_run_id AND c.kind = 'added' AND c.candidate_sha256 = v_old.before_sha256 AND e.state = 'ready'
          AND (p_after_path_digest IS NULL OR c.path_digest > p_after_path_digest)
        ORDER BY c.path_digest ASC
        LIMIT v_limit + 1
    ), numbered AS (
        SELECT page_raw.*,
               pg_catalog.row_number() OVER (ORDER BY path_digest ASC) AS rn
        FROM page_raw
    )
    SELECT
        COALESCE(
            pg_catalog.jsonb_agg(pg_catalog.to_jsonb(n) - 'rn' ORDER BY n.path_digest ASC)
            FILTER (WHERE n.rn <= v_limit),
            '[]'::jsonb
        ),
        COALESCE(pg_catalog.bool_or(n.rn > v_limit), false)
    INTO v_items, v_has_more
    FROM numbered AS n;

    IF COALESCE(p_include_total, p_after_path_digest IS NULL) THEN
        SELECT pg_catalog.count(*)
        INTO v_total
        FROM public.dataset_source_changes AS c
        JOIN public.dataset_registration_entries AS e ON e.run_id = c.run_id AND e.path_digest = c.path_digest
        WHERE c.run_id = p_run_id AND c.kind = 'added' AND c.candidate_sha256 = v_old.before_sha256 AND e.state = 'ready';
    END IF;

    RETURN pg_catalog.jsonb_build_object(
        'total', v_total,
        'has_more', v_has_more,
        'items', v_items
    );
END
$function$;
-- aap-statement-break
REVOKE ALL ON FUNCTION yoao_assets_v1.directory_relocation_candidates_cursor(uuid, text, integer, text, boolean) FROM PUBLIC;
-- aap-statement-break
CREATE OR REPLACE FUNCTION yoao_assets_v1.directory_source_revision_history_cursor(
    p_source_id uuid,
    p_digest text,
    p_limit integer,
    p_after_path_digest text,
    p_after_revision_number integer,
    p_include_total boolean
)
RETURNS jsonb
LANGUAGE plpgsql STABLE SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $function$
DECLARE
    v_limit integer := LEAST(GREATEST(COALESCE(p_limit, 20), 1), 200);
    v_items jsonb := '[]'::jsonb;
    v_has_more boolean := false;
    v_total bigint := NULL;
BEGIN
    WITH page_raw AS (
        SELECT r.id AS revision_id, r.previous_revision_id, r.revision_number, r.item_id_at_accept AS item_id,
            r.content_sha256 AS sha256, false AS created, r.acceptance_order, old.path_digest AS previous_path_digest,
            CASE WHEN old.id IS NULL THEN 'initial' WHEN r.path_digest <> old.path_digest THEN 'relocation'
                 WHEN (r.item_id_at_accept, r.asset_id_at_accept, r.content_sha256) =
                      (old.item_id_at_accept, old.asset_id_at_accept, old.content_sha256) THEN 'observation_revalidation'
                 ELSE 'content_revision' END AS acceptance_kind,
            r.path_digest, r.run_id AS scan_run_id, r.registration_id, r.accepted_by_id, r.accepted_at,
            r.dataset_item_id IS NOT NULL AS item_available
        FROM public.dataset_source_revisions AS r
        LEFT JOIN public.dataset_source_revisions AS old ON old.id = r.previous_revision_id
        WHERE r.source_id = p_source_id
          AND (p_digest IS NULL OR r.path_digest = p_digest)
          AND (
              p_after_path_digest IS NULL
              OR r.path_digest > p_after_path_digest
              OR (r.path_digest = p_after_path_digest AND r.revision_number < p_after_revision_number)
          )
        ORDER BY r.path_digest ASC, r.revision_number DESC
        LIMIT v_limit + 1
    ), numbered AS (
        SELECT page_raw.*,
               pg_catalog.row_number() OVER (ORDER BY path_digest ASC, revision_number DESC) AS rn
        FROM page_raw
    )
    SELECT
        COALESCE(
            pg_catalog.jsonb_agg(pg_catalog.to_jsonb(n) - 'rn' ORDER BY n.path_digest ASC, n.revision_number DESC)
            FILTER (WHERE n.rn <= v_limit),
            '[]'::jsonb
        ),
        COALESCE(pg_catalog.bool_or(n.rn > v_limit), false)
    INTO v_items, v_has_more
    FROM numbered AS n;

    IF COALESCE(p_include_total, p_after_path_digest IS NULL) THEN
        SELECT pg_catalog.count(*)
        INTO v_total
        FROM public.dataset_source_revisions AS r
        WHERE r.source_id = p_source_id AND (p_digest IS NULL OR r.path_digest = p_digest);
    END IF;

    RETURN pg_catalog.jsonb_build_object(
        'total', v_total,
        'has_more', v_has_more,
        'items', v_items
    );
END
$function$;
-- aap-statement-break
REVOKE ALL ON FUNCTION yoao_assets_v1.directory_source_revision_history_cursor(uuid, text, integer, text, integer, boolean) FROM PUBLIC;
-- aap-statement-break
CREATE OR REPLACE FUNCTION yoao_assets_v1.directory_reference_replica_list_cursor(
    p_actor_id uuid,
    p_item_id uuid,
    p_limit integer,
    p_replica_id uuid,
    p_after_priority integer,
    p_after_id uuid,
    p_include_total boolean
)
RETURNS jsonb
LANGUAGE plpgsql STABLE SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $function$
DECLARE
    v_limit integer := LEAST(GREATEST(COALESCE(p_limit, 50), 1), 200);
    v_items jsonb := '[]'::jsonb;
    v_has_more boolean := false;
    v_total bigint := NULL;
BEGIN
    WITH primary_asset AS MATERIALIZED (
        SELECT a.id
        FROM public.dataset_items AS i
        JOIN public.dataset_assets AS a ON a.dataset_item_id = i.id
        JOIN public.dataset_references AS r ON r.dataset_item_id = i.id
        WHERE i.id = p_item_id AND yoao_assets_v1.dataset_source_visible(p_actor_id, r.source_id)
    ), page_raw AS (
        SELECT edge.id, a.dataset_item_id AS item_id, a.id AS asset_id, s.id AS source_id,
               s.name::text AS source_name, l.id AS location_id, l.name::text AS location_name,
               l.kind::text AS location_kind, edge.priority, edge.created_at
        FROM primary_asset AS original
        JOIN public.dataset_reference_replicas AS edge ON edge.primary_asset_id = original.id AND edge.revoked_at IS NULL
        JOIN public.dataset_assets AS a ON a.id = edge.replica_asset_id
        JOIN public.dataset_references AS r ON r.dataset_item_id = a.dataset_item_id
        JOIN public.dataset_sources AS s ON s.id = r.source_id
        JOIN public.storage_locations AS l ON l.id = s.location_id
        WHERE (p_replica_id IS NULL OR edge.id = p_replica_id)
          AND yoao_assets_v1.dataset_source_visible(p_actor_id, s.id)
          AND (p_after_id IS NULL OR (edge.priority, edge.id) > (p_after_priority, p_after_id))
        ORDER BY edge.priority ASC, edge.id ASC
        LIMIT v_limit + 1
    ), numbered AS (
        SELECT page_raw.*,
               pg_catalog.row_number() OVER (ORDER BY priority ASC, id ASC) AS rn
        FROM page_raw
    ), page AS (
        SELECT id, item_id, asset_id, source_id, source_name, location_id, location_name,
               location_kind, priority, created_at
        FROM numbered
        WHERE rn <= v_limit
    )
    SELECT
        COALESCE((
            SELECT pg_catalog.jsonb_agg(pg_catalog.jsonb_build_object(
                'id', p.id, 'item_id', p.item_id, 'asset_id', p.asset_id, 'source_id', p.source_id,
                'source_name', p.source_name, 'location_id', p.location_id,
                'location_name', p.location_name, 'location_kind', p.location_kind,
                'site_id', agent.site_id, 'site_name', agent.agent_site_name::text,
                'agent_id', agent.agent_id, 'agent_state', agent.agent_state::text,
                'priority', p.priority, 'created_at', p.created_at
            ) ORDER BY p.priority ASC, p.id ASC)
            FROM page AS p
            LEFT JOIN yoao_assets_storage_v1.agent_location_status AS agent ON agent.location_id = p.location_id
        ), '[]'::jsonb),
        COALESCE((SELECT pg_catalog.bool_or(rn > v_limit) FROM numbered), false)
    INTO v_items, v_has_more;

    IF COALESCE(p_include_total, p_after_id IS NULL) THEN
        WITH primary_asset AS MATERIALIZED (
            SELECT a.id
            FROM public.dataset_items AS i
            JOIN public.dataset_assets AS a ON a.dataset_item_id = i.id
            JOIN public.dataset_references AS r ON r.dataset_item_id = i.id
            WHERE i.id = p_item_id AND yoao_assets_v1.dataset_source_visible(p_actor_id, r.source_id)
        )
        SELECT pg_catalog.count(*)
        INTO v_total
        FROM primary_asset AS original
        JOIN public.dataset_reference_replicas AS edge ON edge.primary_asset_id = original.id AND edge.revoked_at IS NULL
        JOIN public.dataset_assets AS a ON a.id = edge.replica_asset_id
        JOIN public.dataset_references AS r ON r.dataset_item_id = a.dataset_item_id
        JOIN public.dataset_sources AS s ON s.id = r.source_id
        JOIN public.storage_locations AS l ON l.id = s.location_id
        WHERE (p_replica_id IS NULL OR edge.id = p_replica_id)
          AND yoao_assets_v1.dataset_source_visible(p_actor_id, s.id);
    END IF;

    RETURN pg_catalog.jsonb_build_object(
        'total', v_total,
        'has_more', v_has_more,
        'items', v_items
    );
END
$function$;
-- aap-statement-break
REVOKE ALL ON FUNCTION yoao_assets_v1.directory_reference_replica_list_cursor(uuid, uuid, integer, uuid, integer, uuid, boolean) FROM PUBLIC;
-- aap-statement-break
CREATE OR REPLACE FUNCTION yoao_assets_v1.directory_reference_replica_candidates_cursor(
    p_actor_id uuid,
    p_item_id uuid,
    p_limit integer,
    p_after_source_name text,
    p_after_item_id uuid,
    p_include_total boolean
)
RETURNS jsonb
LANGUAGE plpgsql STABLE SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $function$
DECLARE
    v_limit integer := LEAST(GREATEST(COALESCE(p_limit, 50), 1), 200);
    v_items jsonb := '[]'::jsonb;
    v_has_more boolean := false;
    v_total bigint := NULL;
BEGIN
    WITH primary_asset AS MATERIALIZED (
        SELECT a.id, i.dataset_id, a.checksum_value, a.size_bytes
        FROM public.dataset_items AS i
        JOIN public.dataset_assets AS a ON a.dataset_item_id = i.id
        JOIN public.dataset_references AS r ON r.dataset_item_id = i.id
        WHERE i.id = p_item_id AND yoao_assets_v1.dataset_source_visible(p_actor_id, r.source_id)
    ), page_raw AS (
        SELECT i.id AS item_id, a.id AS asset_id, s.id AS source_id,
               s.name::text AS source_name, l.id AS location_id, l.name::text AS location_name,
               l.kind::text AS location_kind
        FROM primary_asset AS original
        JOIN public.dataset_items AS i ON i.dataset_id = original.dataset_id AND i.id <> p_item_id
        JOIN public.dataset_assets AS a ON a.dataset_item_id = i.id
        JOIN public.dataset_references AS r ON r.dataset_item_id = i.id
        JOIN public.dataset_sources AS s ON s.id = r.source_id
        JOIN public.storage_locations AS l ON l.id = s.location_id
        WHERE a.media_type = 'image' AND a.verification_state = 'verified'
          AND a.checksum_algorithm = 'sha256' AND a.checksum_value = original.checksum_value
          AND a.size_bytes = original.size_bytes AND s.enabled AND s.unregistered_at IS NULL AND l.enabled
          AND yoao_assets_v1.dataset_source_visible(p_actor_id, s.id)
          AND NOT EXISTS (
              SELECT 1 FROM public.dataset_reference_replicas AS edge
              WHERE edge.primary_asset_id = original.id AND edge.replica_asset_id = a.id AND edge.revoked_at IS NULL
          )
          AND EXISTS (
              SELECT 1 FROM public.dataset_source_revisions AS accepted
              WHERE accepted.source_id = s.id AND accepted.dataset_item_id = i.id AND accepted.asset_id = a.id
                AND accepted.ownership_mode = 'reference' AND accepted.content_sha256 = a.checksum_value
          )
          AND (p_after_item_id IS NULL OR (s.name::text, i.id) > (p_after_source_name, p_after_item_id))
        ORDER BY s.name::text ASC, i.id ASC
        LIMIT v_limit + 1
    ), numbered AS (
        SELECT page_raw.*,
               pg_catalog.row_number() OVER (ORDER BY source_name ASC, item_id ASC) AS rn
        FROM page_raw
    ), page AS (
        SELECT item_id, asset_id, source_id, source_name, location_id, location_name, location_kind
        FROM numbered
        WHERE rn <= v_limit
    )
    SELECT
        COALESCE((
            SELECT pg_catalog.jsonb_agg(pg_catalog.jsonb_build_object(
                'id', NULL, 'item_id', p.item_id, 'asset_id', p.asset_id, 'source_id', p.source_id,
                'source_name', p.source_name, 'location_id', p.location_id,
                'location_name', p.location_name, 'location_kind', p.location_kind,
                'site_id', agent.site_id, 'site_name', agent.agent_site_name::text,
                'agent_id', agent.agent_id, 'agent_state', agent.agent_state::text,
                'priority', NULL, 'created_at', NULL
            ) ORDER BY p.source_name ASC, p.item_id ASC)
            FROM page AS p
            LEFT JOIN yoao_assets_storage_v1.agent_location_status AS agent ON agent.location_id = p.location_id
        ), '[]'::jsonb),
        COALESCE((SELECT pg_catalog.bool_or(rn > v_limit) FROM numbered), false)
    INTO v_items, v_has_more;

    IF COALESCE(p_include_total, p_after_item_id IS NULL) THEN
        WITH primary_asset AS MATERIALIZED (
            SELECT a.id, i.dataset_id, a.checksum_value, a.size_bytes
            FROM public.dataset_items AS i
            JOIN public.dataset_assets AS a ON a.dataset_item_id = i.id
            JOIN public.dataset_references AS r ON r.dataset_item_id = i.id
            WHERE i.id = p_item_id AND yoao_assets_v1.dataset_source_visible(p_actor_id, r.source_id)
        )
        SELECT pg_catalog.count(*)
        INTO v_total
        FROM primary_asset AS original
        JOIN public.dataset_items AS i ON i.dataset_id = original.dataset_id AND i.id <> p_item_id
        JOIN public.dataset_assets AS a ON a.dataset_item_id = i.id
        JOIN public.dataset_references AS r ON r.dataset_item_id = i.id
        JOIN public.dataset_sources AS s ON s.id = r.source_id
        JOIN public.storage_locations AS l ON l.id = s.location_id
        WHERE a.media_type = 'image' AND a.verification_state = 'verified'
          AND a.checksum_algorithm = 'sha256' AND a.checksum_value = original.checksum_value
          AND a.size_bytes = original.size_bytes AND s.enabled AND s.unregistered_at IS NULL AND l.enabled
          AND yoao_assets_v1.dataset_source_visible(p_actor_id, s.id)
          AND NOT EXISTS (
              SELECT 1 FROM public.dataset_reference_replicas AS edge
              WHERE edge.primary_asset_id = original.id AND edge.replica_asset_id = a.id AND edge.revoked_at IS NULL
          )
          AND EXISTS (
              SELECT 1 FROM public.dataset_source_revisions AS accepted
              WHERE accepted.source_id = s.id AND accepted.dataset_item_id = i.id AND accepted.asset_id = a.id
                AND accepted.ownership_mode = 'reference' AND accepted.content_sha256 = a.checksum_value
          );
    END IF;

    RETURN pg_catalog.jsonb_build_object(
        'total', v_total,
        'has_more', v_has_more,
        'items', v_items
    );
END
$function$;
-- aap-statement-break
REVOKE ALL ON FUNCTION yoao_assets_v1.directory_reference_replica_candidates_cursor(uuid, uuid, integer, text, uuid, boolean) FROM PUBLIC;
-- aap-statement-break
CREATE OR REPLACE FUNCTION yoao_assets_v1.dataset_quality_run_page_cursor(
    p_dataset uuid,
    p_actor uuid,
    p_limit integer,
    p_after_created_at timestamptz,
    p_after_id uuid,
    p_include_total boolean
)
RETURNS jsonb
LANGUAGE plpgsql STABLE SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $function$
DECLARE
    v_limit integer := LEAST(GREATEST(COALESCE(p_limit, 20), 1), 100);
    v_items jsonb := '[]'::jsonb;
    v_has_more boolean := false;
    v_total bigint := NULL;
BEGIN
    IF NOT COALESCE(yoao_assets_v1._dataset_quality_manage(p_actor, p_dataset), false) THEN
        IF COALESCE(p_include_total, p_after_id IS NULL) THEN
            v_total := 0;
        END IF;
        RETURN pg_catalog.jsonb_build_object('total', v_total, 'has_more', false, 'items', '[]'::jsonb);
    END IF;

    WITH page_raw AS (
        SELECT r.id, r.created_at
        FROM public.dataset_quality_runs AS r
        WHERE r.dataset_id = p_dataset
          AND yoao_assets_v1._dataset_quality_sources_visible(p_actor, r.id)
          AND (p_after_id IS NULL OR (r.created_at, r.id) < (p_after_created_at, p_after_id))
        ORDER BY r.created_at DESC, r.id DESC
        LIMIT v_limit + 1
    ), numbered AS (
        SELECT id, created_at,
               pg_catalog.row_number() OVER (ORDER BY created_at DESC, id DESC) AS rn
        FROM page_raw
    )
    SELECT
        COALESCE(
            pg_catalog.jsonb_agg(
                yoao_assets_v1._dataset_quality_run_receipt(n.id, false)
                ORDER BY n.created_at DESC, n.id DESC
            ) FILTER (WHERE n.rn <= v_limit),
            '[]'::jsonb
        ),
        COALESCE(pg_catalog.bool_or(n.rn > v_limit), false)
    INTO v_items, v_has_more
    FROM numbered AS n;

    IF COALESCE(p_include_total, p_after_id IS NULL) THEN
        SELECT pg_catalog.count(*)
        INTO v_total
        FROM public.dataset_quality_runs AS r
        WHERE r.dataset_id = p_dataset
          AND yoao_assets_v1._dataset_quality_sources_visible(p_actor, r.id);
    END IF;

    RETURN pg_catalog.jsonb_build_object(
        'total', v_total,
        'has_more', v_has_more,
        'items', v_items
    );
END
$function$;
-- aap-statement-break
REVOKE ALL ON FUNCTION yoao_assets_v1.dataset_quality_run_page_cursor(uuid, uuid, integer, timestamptz, uuid, boolean) FROM PUBLIC;
-- aap-statement-break
CREATE OR REPLACE FUNCTION yoao_assets_v1.dataset_quality_result_page_cursor(
    p_run uuid,
    p_actor uuid,
    p_limit integer,
    p_finding text,
    p_review text,
    p_sha text,
    p_after_file_name text,
    p_after_id uuid,
    p_include_total boolean
)
RETURNS jsonb
LANGUAGE plpgsql STABLE SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $function$
DECLARE
    v_limit integer := LEAST(GREATEST(COALESCE(p_limit, 20), 1), 100);
    v_items jsonb := '[]'::jsonb;
    v_has_more boolean := false;
    v_total bigint := NULL;
BEGIN
    IF NOT EXISTS (
        SELECT 1 FROM public.dataset_quality_runs AS r
        WHERE r.id = p_run
          AND yoao_assets_v1._dataset_quality_manage(p_actor, r.dataset_id)
          AND yoao_assets_v1._dataset_quality_sources_visible(p_actor, r.id)
    ) THEN
        IF COALESCE(p_include_total, p_after_id IS NULL) THEN
            v_total := 0;
        END IF;
        RETURN pg_catalog.jsonb_build_object('total', v_total, 'has_more', false, 'items', '[]'::jsonb);
    END IF;

    WITH page_raw AS (
        SELECT r.id, r.file_name::text AS file_name
        FROM public.dataset_quality_results AS r
        WHERE r.run_id = p_run
          AND (NULLIF(p_review, '') IS NULL OR r.review_state = p_review)
          AND (NULLIF(p_sha, '') IS NULL OR (r.bytes_verified AND r.sha256 = p_sha))
          AND CASE p_finding
              WHEN 'exact_duplicate' THEN (
                  r.bytes_verified AND EXISTS (
                      SELECT 1 FROM public.dataset_quality_results AS d
                      WHERE d.run_id = p_run AND d.bytes_verified
                        AND d.sha256 = r.sha256 AND d.size_bytes = r.size_bytes
                        AND d.id <> r.id
                  )
              )
              WHEN 'skipped' THEN r.state = 'skipped'
              ELSE NULLIF(p_finding, '') IS NULL OR r.findings @> pg_catalog.jsonb_build_array(p_finding)
          END
          AND (p_after_id IS NULL OR (r.file_name, r.id) > (p_after_file_name, p_after_id))
        ORDER BY r.file_name ASC, r.id ASC
        LIMIT v_limit + 1
    ), numbered AS (
        SELECT id, file_name,
               pg_catalog.row_number() OVER (ORDER BY file_name ASC, id ASC) AS rn
        FROM page_raw
    ), page AS (
        SELECT id, file_name FROM numbered WHERE rn <= v_limit
    )
    SELECT
        COALESCE((
            SELECT pg_catalog.jsonb_agg(
                (yoao_assets_v1._dataset_quality_evidence(p_run, r.id) - 'source_id')
                || pg_catalog.jsonb_build_object(
                    'review_note', r.review_note,
                    'reviewed_by', r.reviewed_by,
                    'reviewed_at', r.reviewed_at,
                    'duplicate_count', CASE WHEN r.bytes_verified THEN (
                        SELECT pg_catalog.count(*) FROM public.dataset_quality_results AS d
                        WHERE d.run_id = p_run AND d.bytes_verified
                          AND d.sha256 = r.sha256 AND d.size_bytes = r.size_bytes
                    ) ELSE 0 END,
                    'stale', (i.id IS NULL OR a.id IS DISTINCT FROM r.asset_id OR a.checksum_value IS DISTINCT FROM r.sha256)
                ) ORDER BY p.file_name ASC, p.id ASC
            )
            FROM page AS p
            JOIN public.dataset_quality_results AS r ON r.id = p.id
            LEFT JOIN public.dataset_items AS i ON i.id = r.item_id
            LEFT JOIN public.dataset_assets AS a ON a.dataset_item_id = i.id
        ), '[]'::jsonb),
        COALESCE((SELECT pg_catalog.bool_or(rn > v_limit) FROM numbered), false)
    INTO v_items, v_has_more;

    IF COALESCE(p_include_total, p_after_id IS NULL) THEN
        SELECT pg_catalog.count(*)
        INTO v_total
        FROM public.dataset_quality_results AS r
        WHERE r.run_id = p_run
          AND (NULLIF(p_review, '') IS NULL OR r.review_state = p_review)
          AND (NULLIF(p_sha, '') IS NULL OR (r.bytes_verified AND r.sha256 = p_sha))
          AND CASE p_finding
              WHEN 'exact_duplicate' THEN (
                  r.bytes_verified AND EXISTS (
                      SELECT 1 FROM public.dataset_quality_results AS d
                      WHERE d.run_id = p_run AND d.bytes_verified
                        AND d.sha256 = r.sha256 AND d.size_bytes = r.size_bytes
                        AND d.id <> r.id
                  )
              )
              WHEN 'skipped' THEN r.state = 'skipped'
              ELSE NULLIF(p_finding, '') IS NULL OR r.findings @> pg_catalog.jsonb_build_array(p_finding)
          END;
    END IF;

    RETURN pg_catalog.jsonb_build_object(
        'total', v_total,
        'has_more', v_has_more,
        'items', v_items
    );
END
$function$;
-- aap-statement-break
REVOKE ALL ON FUNCTION yoao_assets_v1.dataset_quality_result_page_cursor(uuid, uuid, integer, text, text, text, text, uuid, boolean) FROM PUBLIC;
-- aap-statement-break
CREATE OR REPLACE FUNCTION yoao_assets_v1.dataset_quality_review_batch_page_cursor(
    p_run uuid,
    p_actor uuid,
    p_limit integer,
    p_after_created_at timestamptz,
    p_after_id uuid,
    p_include_total boolean
)
RETURNS jsonb
LANGUAGE plpgsql STABLE SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $function$
DECLARE
    v_limit integer := LEAST(GREATEST(COALESCE(p_limit, 20), 1), 100);
    v_items jsonb := '[]'::jsonb;
    v_has_more boolean := false;
    v_total bigint := NULL;
BEGIN
    IF NOT COALESCE(yoao_assets_v1._dataset_quality_run_visible(p_actor, p_run), false) THEN
        IF COALESCE(p_include_total, p_after_id IS NULL) THEN
            v_total := 0;
        END IF;
        RETURN pg_catalog.jsonb_build_object('total', v_total, 'has_more', false, 'items', '[]'::jsonb);
    END IF;

    WITH page_raw AS (
        SELECT b.id, b.created_at
        FROM public.dataset_quality_review_batches AS b
        WHERE b.quality_run_id = p_run
          AND yoao_assets_v1._dataset_quality_review_visible(p_actor, b.created_by, b.status)
          AND (p_after_id IS NULL OR (b.created_at, b.id) < (p_after_created_at, p_after_id))
        ORDER BY b.created_at DESC, b.id DESC
        LIMIT v_limit + 1
    ), numbered AS (
        SELECT id, created_at,
               pg_catalog.row_number() OVER (ORDER BY created_at DESC, id DESC) AS rn
        FROM page_raw
    )
    SELECT
        COALESCE(
            pg_catalog.jsonb_agg(
                yoao_assets_v1._dataset_quality_review_receipt(n.id, false)
                ORDER BY n.created_at DESC, n.id DESC
            ) FILTER (WHERE n.rn <= v_limit),
            '[]'::jsonb
        ),
        COALESCE(pg_catalog.bool_or(n.rn > v_limit), false)
    INTO v_items, v_has_more
    FROM numbered AS n;

    IF COALESCE(p_include_total, p_after_id IS NULL) THEN
        SELECT pg_catalog.count(*)
        INTO v_total
        FROM public.dataset_quality_review_batches AS b
        WHERE b.quality_run_id = p_run
          AND yoao_assets_v1._dataset_quality_review_visible(p_actor, b.created_by, b.status);
    END IF;

    RETURN pg_catalog.jsonb_build_object(
        'total', v_total,
        'has_more', v_has_more,
        'items', v_items
    );
END
$function$;
-- aap-statement-break
REVOKE ALL ON FUNCTION yoao_assets_v1.dataset_quality_review_batch_page_cursor(uuid, uuid, integer, timestamptz, uuid, boolean) FROM PUBLIC;
-- aap-statement-break
CREATE OR REPLACE FUNCTION yoao_assets_v1.dataset_quality_review_member_page_cursor(
    p_run uuid,
    p_batch uuid,
    p_actor uuid,
    p_limit integer,
    p_after_id uuid,
    p_include_total boolean
)
RETURNS jsonb
LANGUAGE plpgsql STABLE SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $function$
DECLARE
    v_limit integer := LEAST(GREATEST(COALESCE(p_limit, 20), 1), 100);
    v_batch_total bigint;
    v_items jsonb := '[]'::jsonb;
    v_has_more boolean := false;
BEGIN
    SELECT b.total
    INTO v_batch_total
    FROM public.dataset_quality_review_batches AS b
    WHERE b.id = p_batch AND b.quality_run_id = p_run
      AND yoao_assets_v1._dataset_quality_run_visible(p_actor, p_run)
      AND yoao_assets_v1._dataset_quality_review_visible(p_actor, b.created_by, b.status);

    IF NOT FOUND THEN
        RETURN NULL;
    END IF;

    WITH page_raw AS (
        SELECT x.id, x.result_id, x.snapshot, x.state, x.reason_code, x.applied_revision, x.processed_at
        FROM public.dataset_quality_review_members AS x
        WHERE x.batch_id = p_batch
          AND (p_after_id IS NULL OR x.id > p_after_id)
        ORDER BY x.id ASC
        LIMIT v_limit + 1
    ), numbered AS (
        SELECT page_raw.*,
               pg_catalog.row_number() OVER (ORDER BY id ASC) AS rn
        FROM page_raw
    )
    SELECT
        COALESCE(
            pg_catalog.jsonb_agg(pg_catalog.jsonb_build_object(
                'id', n.id, 'result_id', n.result_id, 'snapshot', n.snapshot, 'state', n.state,
                'reason_code', n.reason_code, 'applied_revision', n.applied_revision, 'processed_at', n.processed_at
            ) ORDER BY n.id ASC) FILTER (WHERE n.rn <= v_limit),
            '[]'::jsonb
        ),
        COALESCE(pg_catalog.bool_or(n.rn > v_limit), false)
    INTO v_items, v_has_more
    FROM numbered AS n;

    RETURN pg_catalog.jsonb_build_object(
        'total', CASE WHEN COALESCE(p_include_total, p_after_id IS NULL) THEN v_batch_total ELSE NULL END,
        'has_more', v_has_more,
        'items', v_items
    );
END
$function$;
-- aap-statement-break
REVOKE ALL ON FUNCTION yoao_assets_v1.dataset_quality_review_member_page_cursor(uuid, uuid, uuid, integer, uuid, boolean) FROM PUBLIC;
