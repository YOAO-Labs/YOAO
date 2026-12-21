CREATE OR REPLACE FUNCTION yoao_assets_v1._reference_io_scope(
    p_permit uuid, p_action text, p_actor uuid, p_key uuid, p_key_proof text, p_request jsonb
) RETURNS jsonb
LANGUAGE plpgsql VOLATILE SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $function$
DECLARE
    v_operation record;
    v_location record;
    v_actor record;
    v_source public.dataset_sources;
    v_run public.dataset_scan_runs;
    v_entry public.dataset_scan_entries;
    v_reference record;
    v_scope text;
    v_base text := '';
    v_path text;
    v_anchor jsonb;
    v_identity jsonb;
    v_expected jsonb;
    v_sha text;
    v_size bigint;
    v_cursor text;
    v_offset bigint;
    v_length bigint;
    v_task uuid;
    v_probe jsonb;
    v_result jsonb;
    v_data_type text;
    v_max_bytes bigint;
    v_timeout_seconds integer;
    v_ttl_seconds integer := 30;
    v_common_fields text[] := ARRAY['location_revision', 'connection_revision'];
BEGIN
    IF p_actor IS NULL OR jsonb_typeof(p_request) IS DISTINCT FROM 'object'
       OR octet_length(p_request::text) > 16384 THEN RETURN NULL; END IF;
    SELECT * INTO v_operation FROM yoao_assets_storage_v1.physical_io_receipt(p_permit);
    IF NOT FOUND
       OR NOT EXISTS (SELECT FROM yoao_assets_storage_v1.gate_facts(v_operation.location_id, NULL) AS gate
                      WHERE gate.state = 'active' AND gate.revision = v_operation.revision)
    THEN RETURN NULL; END IF;
    SELECT loc.id, loc.kind, loc.config_revision, loc.connection_id, conn.revision AS connection_revision
      INTO v_location
      FROM yoao_assets_storage_v1.location_metadata AS loc
      JOIN yoao_assets_storage_v1.connector_origins AS conn ON conn.id = loc.connection_id AND conn.kind = loc.kind
      WHERE loc.id = v_operation.location_id AND loc.enabled AND conn.secret_set
        AND loc.kind IN ('s3', 'sftp');
    IF NOT FOUND OR v_location.config_revision IS DISTINCT FROM (p_request ->> 'location_revision')::integer
       OR v_location.connection_revision IS DISTINCT FROM (p_request ->> 'connection_revision')::integer
    THEN RETURN NULL; END IF;
    SELECT * INTO v_actor FROM yoao_identity_v1.read_actor_facts(p_actor);
    IF NOT FOUND OR v_actor.is_active IS DISTINCT FROM true THEN RETURN NULL; END IF;

    IF p_action IN ('browse', 'probe', 'directory', 'scan', 'observation') THEN
        IF v_actor.platform_role NOT IN ('super_admin', 'project_admin') THEN RETURN NULL; END IF;
    END IF;
    IF p_request ->> 'run_id' IS NOT NULL AND p_action IN ('probe', 'scan', 'observation') THEN
        SELECT run.* INTO v_run FROM public.dataset_scan_runs AS run
          WHERE run.id = (p_request ->> 'run_id')::uuid;
        IF NOT FOUND THEN RETURN NULL; END IF;
    END IF;
    IF p_request ->> 'source_id' IS NOT NULL OR v_run.id IS NOT NULL THEN
        SELECT s.* INTO v_source FROM public.dataset_sources AS s
          WHERE s.id = coalesce((p_request ->> 'source_id')::uuid, v_run.source_id)
            AND s.location_id = v_location.id AND s.enabled AND s.unregistered_at IS NULL
            AND s.dataset_id IS NOT NULL;
        IF NOT FOUND OR (v_run.id IS NOT NULL AND v_run.source_id <> v_source.id)
           OR NOT yoao_assets_v1.dataset_source_visible(p_actor, v_source.id)
        THEN RETURN NULL; END IF;
    END IF;
    IF v_run.id IS NOT NULL THEN
        IF v_run.snapshot -> 'source_revision' IS DISTINCT FROM to_jsonb(v_source.config_revision)
           OR v_run.snapshot -> 'location_revision' IS DISTINCT FROM to_jsonb(v_location.config_revision)
           OR v_run.snapshot -> 'config' IS DISTINCT FROM v_source.config
        THEN RETURN NULL; END IF;
        v_anchor := v_run.snapshot -> 'anchor';
    END IF;

    CASE p_action
    WHEN 'browse' THEN
        IF v_operation.purpose <> 'browse'
           OR (p_request - (v_common_fields || ARRAY['path','cursor','limit','after','snapshot'])) <> '{}'::jsonb
           OR NOT yoao_assets_v1.dataset_location_visible(p_actor, v_location.id)
           OR jsonb_typeof(p_request -> 'path') IS DISTINCT FROM 'string'
           OR coalesce((p_request ->> 'limit')::integer, 0) NOT BETWEEN 1 AND 200
           OR octet_length(p_request ->> 'cursor') > 4096
           OR char_length(p_request ->> 'after') > 1000
           OR ((p_request ->> 'snapshot') IS NOT NULL AND p_request ->> 'snapshot' !~ '^[0-9a-f]{64}$')
           OR (v_location.kind = 's3' AND (p_request ->> 'after' IS NOT NULL OR p_request ->> 'snapshot' IS NOT NULL))
           OR (v_location.kind = 'sftp' AND p_request ->> 'cursor' IS NOT NULL)
        THEN RETURN NULL; END IF;
        v_scope := 'datasets:read';
        v_path := p_request ->> 'path';
        v_cursor := p_request ->> 'cursor';
        IF v_location.kind = 'sftp' THEN
            SELECT probe.result -> 'anchor' INTO v_anchor
            FROM yoao_assets_storage_v1.location_probe_facts(v_location.id, v_operation.node_id) AS probe;
        END IF;
        v_result := jsonb_build_object('limit', (p_request ->> 'limit')::integer,
                    'after', p_request ->> 'after', 'snapshot', p_request ->> 'snapshot');
    WHEN 'probe', 'directory' THEN
        IF v_operation.purpose <> (CASE p_action WHEN 'probe' THEN 'probe' ELSE 'registration_directory' END)
           OR (p_request - (v_common_fields || ARRAY['source_id','run_id','path_digest','path','schedule_revision','schedule_token'])) <> '{}'::jsonb
           OR (v_source.id IS NULL AND NOT yoao_assets_v1.dataset_location_visible(p_actor, v_location.id))
           OR (v_source.id IS NOT NULL AND p_request ? 'path')
           OR (p_action = 'directory' AND (v_source.id IS NULL OR p_request ? 'path_digest'))
           OR (v_run.id IS NOT NULL AND (v_run.status <> 'completed' OR NOT v_run.complete))
        THEN RETURN NULL; END IF;
        v_scope := 'datasets:write';
        IF p_request ? 'schedule_token' OR p_request ? 'schedule_revision' THEN
            IF NOT EXISTS (
                SELECT FROM public.dataset_source_sync_schedules AS schedule
                WHERE schedule.source_id = v_source.id AND schedule.actor_id = p_actor
                  AND schedule.enabled AND schedule.revision = (p_request ->> 'schedule_revision')::integer
                  AND schedule.dispatch_token = (p_request ->> 'schedule_token')::uuid
                  AND schedule.dispatch_expires_at > clock_timestamp()
                  AND schedule.api_key_id IS NOT DISTINCT FROM p_key
                  AND schedule.key_proof IS NOT DISTINCT FROM p_key_proof
            ) THEN RETURN NULL; END IF;
        END IF;
        IF v_source.id IS NULL THEN
            IF p_request ? 'path' AND jsonb_typeof(p_request -> 'path') NOT IN ('string', 'null')
            THEN RETURN NULL; END IF;
            v_path := p_request ->> 'path';
        ELSIF p_action = 'directory' THEN
            v_path := v_source.config ->> 'relative_path';
            SELECT probe.result -> 'anchor' INTO v_anchor
            FROM yoao_assets_storage_v1.location_probe_facts(v_location.id, v_operation.node_id) AS probe;
        ELSIF p_request ? 'path_digest' THEN
            IF v_run.status IS DISTINCT FROM 'completed' OR NOT v_run.complete THEN RETURN NULL; END IF;
            SELECT entry.* INTO v_entry FROM public.dataset_scan_entries AS entry
            WHERE entry.run_id = v_run.id AND entry.path_digest = p_request ->> 'path_digest'
              AND entry.kind = 'file' AND entry.state = 'observed';
            IF NOT FOUND THEN RETURN NULL; END IF;
            v_base := v_source.config ->> 'relative_path';
            v_path := v_entry.relative_path;
            v_expected := coalesce(v_entry.verified_content -> 'observation', v_entry.observed);
        END IF;
    WHEN 'scan' THEN
        IF v_operation.purpose <> 'scan'
           OR (p_request - (v_common_fields || ARRAY['run_id','job_id','task_id','generation','lease_token','path_digest','pages'])) <> '{}'::jsonb
           OR v_run.status IS DISTINCT FROM 'running' OR v_run.generation <> v_source.generation
           OR v_run.generation IS DISTINCT FROM (p_request ->> 'generation')::integer
           OR v_run.lease_token IS DISTINCT FROM (p_request ->> 'lease_token')::uuid
           OR v_run.lease_token IS NULL OR v_run.lease_expires_at IS NULL OR v_run.lease_expires_at <= clock_timestamp()
           OR v_run.async_job_id IS DISTINCT FROM (p_request ->> 'job_id')::uuid
           OR coalesce(v_run.snapshot ->> 'maintenance_revision', '1')::integer <> v_operation.revision
           OR v_operation.node_id IS DISTINCT FROM v_source.config ->> 'node_id'
           OR v_run.snapshot ->> 'api_key_id' IS DISTINCT FROM p_key::text
           OR v_run.snapshot ->> 'key_proof' IS DISTINCT FROM p_key_proof
           OR NOT EXISTS (SELECT FROM public.datasets AS d WHERE d.id = v_source.dataset_id
                          AND d.archived_at IS NULL AND d.lifecycle_revision =
                              coalesce(v_run.snapshot ->> 'dataset_lifecycle_revision', '1')::integer)
           OR NOT EXISTS (SELECT FROM yoao_jobs_v1.read_job(v_run.async_job_id) AS job
                          WHERE job.user_id = p_actor AND job.status = 'running'
                            AND job.celery_task_id = p_request ->> 'task_id')
        THEN RETURN NULL; END IF;
        v_scope := 'datasets:write';
        IF v_location.kind = 's3' THEN
            SELECT entry.* INTO v_entry FROM public.dataset_scan_entries AS entry
            WHERE entry.run_id = v_run.id AND entry.relative_path = ''
              AND entry.kind = 'directory' AND entry.state = 'pending' AND v_run.phase = 'enumerating';
            IF NOT FOUND OR coalesce((v_entry.observed #>> '{checkpoint,pages}')::integer, 0) >= 1000
               OR coalesce((v_entry.observed #>> '{checkpoint,pages}')::integer, 0)
                  IS DISTINCT FROM (p_request ->> 'pages')::integer
            THEN RETURN NULL; END IF;
            v_path := v_source.config ->> 'relative_path';
            v_cursor := v_entry.observed #>> '{checkpoint,cursor}';
        ELSE
            SELECT entry.* INTO v_entry FROM public.dataset_scan_entries AS entry
            WHERE entry.run_id = v_run.id AND entry.kind = 'directory' AND (
                (v_run.phase = 'enumerating' AND entry.state = 'pending') OR
                (v_run.phase IN ('resume_validation','validating') AND entry.state = 'captured'
                    AND entry.validated_generation <> v_run.generation)
            ) ORDER BY entry.path_digest LIMIT 1;
            IF NOT FOUND OR v_entry.path_digest IS DISTINCT FROM p_request ->> 'path_digest' THEN RETURN NULL; END IF;
            v_path := concat_ws('/', nullif(v_source.config ->> 'relative_path', ''), nullif(v_entry.relative_path, ''));
            v_identity := coalesce(v_entry.observed -> 'identity',
                                   CASE WHEN v_entry.relative_path = '' THEN v_source.root_identity END);
        END IF;
        v_result := jsonb_build_object('phase', v_run.phase, 'generation', v_run.generation,
                                      'path_digest', v_entry.path_digest, 'checkpoint', v_entry.observed -> 'checkpoint');
    WHEN 'observation' THEN
        IF v_operation.purpose <> 'scan_content'
           OR (p_request - (v_common_fields || ARRAY['run_id','path_digest','verify','refresh','registration_id','job_id'])) <> '{}'::jsonb
           OR v_run.status IS DISTINCT FROM 'completed' OR NOT v_run.complete
           OR coalesce(v_run.snapshot ->> 'maintenance_revision', '1')::integer <> v_operation.revision
           OR jsonb_typeof(p_request -> 'verify') IS DISTINCT FROM 'boolean'
        THEN RETURN NULL; END IF;
        SELECT entry.* INTO v_entry FROM public.dataset_scan_entries AS entry
        WHERE entry.run_id = v_run.id AND entry.path_digest = p_request ->> 'path_digest'
          AND entry.kind = 'file' AND entry.state = 'observed';
        IF NOT FOUND THEN RETURN NULL; END IF;
        SELECT d.data_type INTO v_data_type FROM public.datasets AS d WHERE d.id = v_source.dataset_id;
        v_scope := CASE WHEN (p_request ->> 'verify')::boolean THEN 'datasets:write' ELSE 'datasets:read' END;
        IF v_entry.verified_content IS NULL AND v_scope = 'datasets:read' THEN RETURN NULL; END IF;
        v_base := v_source.config ->> 'relative_path';
        v_path := v_entry.relative_path;
        v_expected := coalesce(v_entry.verified_content -> 'observation', v_entry.observed);
        v_sha := v_entry.verified_content ->> 'sha256';
        IF p_request ->> 'registration_id' IS NOT NULL THEN
            IF NOT EXISTS (
                SELECT FROM public.dataset_registration_runs AS r
                JOIN public.dataset_registration_entries AS e ON e.run_id = r.id AND e.path_digest = v_entry.path_digest
                JOIN public.datasets AS d ON d.id = v_source.dataset_id AND d.archived_at IS NULL
                CROSS JOIN LATERAL yoao_jobs_v1.read_job(r.async_job_id) AS job
                WHERE r.id = (p_request ->> 'registration_id')::uuid AND r.source_id = v_source.id
                  AND r.scan_run_id = v_run.id AND r.async_job_id = (p_request ->> 'job_id')::uuid
                  AND r.status = 'running' AND r.lease_token IS NOT NULL AND r.lease_expires_at > clock_timestamp()
                  AND job.status = 'running' AND job.user_id = p_actor
                  AND r.snapshot ->> 'actor_id' = p_actor::text
                  AND r.snapshot ->> 'api_key_id' IS NOT DISTINCT FROM p_key::text
                  AND r.snapshot ->> 'key_proof' IS NOT DISTINCT FROM p_key_proof
                  AND v_operation.node_id = 'worker:' || (r.snapshot ->> 'node_id')
                  AND d.lifecycle_revision = coalesce(r.snapshot ->> 'dataset_lifecycle_revision', '1')::integer
                  AND ((r.phase = 'preflight' AND e.state = 'pending') OR (r.phase = 'registering' AND e.state = 'ready'))
                  AND (NOT coalesce((p_request ->> 'refresh')::boolean, false)
                       OR (r.phase = 'preflight' AND e.refresh_unverified AND v_scope = 'datasets:write'))
            ) THEN RETURN NULL; END IF;
        ELSIF coalesce((p_request ->> 'refresh')::boolean, false) THEN RETURN NULL;
        END IF;
        IF coalesce((p_request ->> 'refresh')::boolean, false) AND v_entry.verified_content IS NULL THEN
            v_expected := NULL;
        END IF;
        SELECT probe.result INTO v_probe FROM yoao_assets_storage_v1.location_probe_facts(v_location.id, v_operation.node_id) AS probe
          WHERE probe.config_revision = v_location.config_revision;
        IF v_probe -> 'ok' IS DISTINCT FROM 'true'::jsonb
           OR v_probe -> 'anchor' IS DISTINCT FROM v_anchor
           OR (v_probe #>> ARRAY['capabilities', CASE WHEN v_operation.node_id LIKE 'worker:%' THEN 'list' ELSE 'read' END]) IS DISTINCT FROM 'verified'
        THEN RETURN NULL; END IF;
    WHEN 'original' THEN
        IF v_operation.purpose NOT IN ('reference_read','quality_read','video_derivative_read')
           OR (p_request - (v_common_fields || ARRAY['item_id','asset_id','revision_id','task_id','scope','sha256','source_revision','run_id','path_digest','offset','length'])) <> '{}'::jsonb
        THEN RETURN NULL; END IF;
        SELECT * INTO v_reference FROM yoao_assets_v1.directory_reference_content((p_request ->> 'item_id')::uuid);
        IF NOT FOUND OR v_reference.location_id IS DISTINCT FROM v_location.id
           OR v_reference.asset_id IS DISTINCT FROM (p_request ->> 'asset_id')::uuid
           OR v_reference.accepted_revision_id IS DISTINCT FROM (p_request ->> 'revision_id')::uuid
           OR v_reference.source_revision IS DISTINCT FROM (p_request ->> 'source_revision')::integer
           OR v_reference.run_id IS DISTINCT FROM (p_request ->> 'run_id')::uuid
           OR v_reference.path_digest IS DISTINCT FROM p_request ->> 'path_digest'
           OR v_reference.sha256 IS DISTINCT FROM p_request ->> 'sha256'
           OR v_reference.sha256 IS NULL OR v_reference.sha256 !~ '^[0-9a-f]{64}$'
           OR v_reference.verification_state IS DISTINCT FROM 'verified' OR v_reference.checksum_algorithm IS DISTINCT FROM 'sha256'
           OR v_reference.source_enabled IS DISTINCT FROM true OR v_reference.source_unregistered_at IS NOT NULL
           OR v_reference.dataset_id IS DISTINCT FROM v_reference.source_dataset_id OR v_reference.dataset_id IS NULL
           OR v_reference.bound_run_matches IS DISTINCT FROM true OR v_reference.run_matches IS DISTINCT FROM true
           OR to_jsonb(v_reference.bound_source_revision) IS DISTINCT FROM v_reference.bound_run_source_revision
           OR to_jsonb(v_reference.bound_location_revision) IS DISTINCT FROM v_reference.bound_run_location_revision
           OR v_reference.bound_sha256 IS DISTINCT FROM v_reference.sha256
           OR v_reference.bound_size IS DISTINCT FROM to_jsonb(v_reference.size_bytes)
           OR v_reference.origin_anchor IS DISTINCT FROM v_reference.bound_anchor
           OR (v_reference.accepted_revision_id IS NOT NULL AND v_reference.accepted_sha256 IS DISTINCT FROM v_reference.sha256)
           OR v_reference.file_path IS DISTINCT FROM '__aap_reference__/' || (p_request ->> 'item_id') || '/' || v_reference.sha256
           OR v_reference.content_receipt ->> 'sha256' IS DISTINCT FROM v_reference.sha256
           OR v_reference.content_receipt -> 'size_bytes' IS DISTINCT FROM to_jsonb(v_reference.size_bytes)
           OR (v_reference.source_config - ARRAY['recursive','include_globs','exclude_globs']) IS DISTINCT FROM
              (v_reference.run_config - ARRAY['recursive','include_globs','exclude_globs'])
           OR (v_reference.run_config - ARRAY['recursive','include_globs','exclude_globs']) IS DISTINCT FROM
              (v_reference.bound_config - ARRAY['recursive','include_globs','exclude_globs'])
        THEN RETURN NULL; END IF;
        SELECT d.data_type INTO v_data_type FROM public.datasets AS d WHERE d.id = v_reference.dataset_id;
        v_task := (p_request ->> 'task_id')::uuid;
        v_scope := p_request ->> 'scope';
        IF v_scope IS NULL OR v_scope NOT IN ('datasets:read','datasets:write','tasks:read','tasks:write','annotations:read','annotations:write')
           OR (v_operation.purpose = 'quality_read' AND (v_scope <> 'datasets:write' OR v_task IS NOT NULL))
        THEN RETURN NULL; END IF;
        IF v_task IS NULL THEN
            IF NOT yoao_assets_v1.dataset_source_visible(p_actor, v_reference.source_id) THEN RETURN NULL; END IF;
        ELSIF (yoao_labeling_v1.read_media_task_access(p_actor, v_task, (p_request ->> 'item_id')::uuid) -> 'ok') IS DISTINCT FROM 'true'::jsonb
           OR NOT EXISTS (SELECT FROM yoao_labeling_v1.task_rows AS task WHERE task.id = v_task AND (task.file_path = v_reference.file_path OR EXISTS (SELECT 1 FROM yoao_labeling_v1.task_dataset_item_link_rows AS link WHERE link.task_id = task.id AND link.dataset_item_id = (p_request ->> 'item_id')::uuid)))
        THEN RETURN NULL; END IF;
        v_base := v_reference.source_config ->> 'relative_path';
        v_path := v_reference.relative_path;
        v_expected := v_reference.content_receipt -> 'observation';
        v_sha := v_reference.sha256;
        v_size := v_reference.size_bytes;
        v_anchor := v_reference.origin_anchor;
        IF jsonb_typeof(v_expected) IS DISTINCT FROM 'object' OR jsonb_typeof(v_anchor) IS DISTINCT FROM 'object'
           OR NOT EXISTS (
               SELECT FROM yoao_assets_storage_v1.location_probe_facts(v_location.id, v_operation.node_id) AS probe
               WHERE probe.result -> 'anchor' = v_anchor
           ) THEN RETURN NULL; END IF;
        IF p_request ? 'offset' OR p_request ? 'length' THEN
            v_offset := (p_request ->> 'offset')::bigint;
            v_length := (p_request ->> 'length')::bigint;
            IF v_offset IS NULL OR v_length IS NULL OR v_offset < 0 OR v_length <= 0
               OR v_offset >= v_size OR v_length > v_size - v_offset THEN RETURN NULL; END IF;
        END IF;
        v_result := jsonb_build_object('accepted_revision_id', v_reference.accepted_revision_id,
                     'source_revision', v_reference.source_revision, 'run_id', v_reference.run_id,
                     'path_digest', v_reference.path_digest, 'offset', v_offset, 'length', v_length);
    ELSE RETURN NULL;
    END CASE;

    IF p_action IN ('observation', 'original') THEN
        DECLARE
            v_file_kind text;
            v_basename text;
            v_ext text;
            v_receipt_kind text;
        BEGIN
            IF v_data_type = 'multimodal' THEN
                v_basename := lower(btrim(regexp_replace(coalesce(v_path, ''), '^.*/', '')));
                IF position('.' IN v_basename) > 1 THEN
                    v_ext := '.' || split_part(v_basename, '.', array_length(string_to_array(v_basename, '.'), 1));
                ELSE
                    v_ext := '';
                END IF;
                v_file_kind := CASE
                    WHEN v_ext IN ('.jpg', '.jpeg', '.png', '.webp') THEN 'image'
                    WHEN v_ext IN ('.mp4', '.mov', '.mkv', '.avi', '.webm') THEN 'video'
                    WHEN v_ext IN ('.pcd', '.ply', '.bin', '.las', '.laz') THEN 'point_cloud'
                    WHEN v_ext IN ('.json', '.txt', '.yaml', '.yml') THEN 'calib'
                    ELSE NULL
                END;
                IF v_file_kind IS NULL THEN
                    RETURN NULL;
                END IF;
                IF p_action = 'original' THEN
                    v_receipt_kind := NULLIF(v_reference.content_receipt ->> 'file_type', '');
                    IF v_receipt_kind IS NOT NULL AND v_receipt_kind IS DISTINCT FROM v_file_kind THEN
                        RETURN NULL;
                    END IF;
                END IF;
            ELSIF v_data_type IN ('video', 'point_cloud', 'image') THEN
                v_file_kind := v_data_type;
            ELSE
                v_file_kind := 'image';
            END IF;

            IF v_file_kind = 'video' THEN
                v_max_bytes := 5368709120;
                v_timeout_seconds := 600;
                v_ttl_seconds := 900;
            ELSIF v_file_kind = 'point_cloud' THEN
                v_max_bytes := 536870912;
                v_timeout_seconds := 90;
                v_ttl_seconds := 180;
            ELSIF v_file_kind = 'calib' THEN
                v_max_bytes := 4194304;
                v_timeout_seconds := 10;
                v_ttl_seconds := 30;
            ELSE
                v_max_bytes := 67108864;
                v_timeout_seconds := 10;
                v_ttl_seconds := 30;
            END IF;
        END;
        v_result := coalesce(v_result, '{}'::jsonb) || jsonb_build_object(
            'max_bytes', v_max_bytes,
            'timeout_seconds', v_timeout_seconds,
            'permit_ttl_seconds', v_ttl_seconds
        );
    END IF;

    IF v_operation.started_at <= clock_timestamp() - pg_catalog.make_interval(secs => v_ttl_seconds) THEN
        RETURN NULL;
    END IF;

    IF p_key IS NULL THEN
        IF p_key_proof IS NOT NULL THEN RETURN NULL; END IF;
    ELSIF p_key_proof IS NULL OR NOT EXISTS (
        SELECT FROM yoao_identity_v1.read_accepted_api_key_facts(p_actor, p_key) AS key
        WHERE key.revision = p_key_proof AND (v_scope = ANY(key.scopes) OR '*' = ANY(key.scopes))
    ) THEN RETURN NULL; END IF;
    IF v_base IS NULL OR char_length(v_base) > 1000 OR char_length(v_path) > 1024
       OR (v_path IS NULL AND p_action <> 'probe')
    THEN RETURN NULL; END IF;
    RETURN coalesce(v_result, '{}'::jsonb) || jsonb_build_object(
        'connection_id', v_location.connection_id, 'connection_revision', v_location.connection_revision,
        'kind', v_location.kind, 'location_id', v_location.id, 'location_revision', v_location.config_revision,
        'source_revision', coalesce(v_source.config_revision, (v_result ->> 'source_revision')::integer),
        'base', v_base, 'path', v_path, 'anchor', v_anchor, 'expected_identity', v_identity,
        'expected_observation', v_expected, 'sha256', v_sha, 'size', v_size, 'cursor', v_cursor);
EXCEPTION WHEN invalid_text_representation OR numeric_value_out_of_range OR lock_not_available THEN
    RETURN NULL;
END;
$function$;
-- aap-statement-break
CREATE OR REPLACE FUNCTION yoao_assets_v1.prepare_reference_io(
    p_permit uuid, p_action text, p_actor uuid, p_key uuid, p_key_proof text, p_request jsonb
) RETURNS boolean
LANGUAGE plpgsql VOLATILE SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $function$
DECLARE
    v_scope jsonb;
    v_ttl_seconds integer;
BEGIN
    v_scope := yoao_assets_v1._reference_io_scope(p_permit, p_action, p_actor, p_key, p_key_proof, p_request);
    IF v_scope IS NULL THEN
        RETURN false;
    END IF;
    v_ttl_seconds := LEAST(
        GREATEST(coalesce((v_scope ->> 'permit_ttl_seconds')::integer, 30), 30),
        900
    );
    INSERT INTO yoao_assets_v1.reference_io_requests (permit_id, action, actor_id, key_id, key_proof, request, expires_at)
    VALUES (p_permit, p_action, p_actor, p_key, p_key_proof, p_request, clock_timestamp() + pg_catalog.make_interval(secs => v_ttl_seconds))
    ON CONFLICT DO NOTHING;
    RETURN FOUND;
END;
$function$;
-- aap-statement-break
REVOKE ALL ON FUNCTION yoao_assets_v1._reference_io_scope(uuid,text,uuid,uuid,text,jsonb),
    yoao_assets_v1.prepare_reference_io(uuid,text,uuid,uuid,text,jsonb) FROM PUBLIC;
-- aap-statement-break
CREATE OR REPLACE FUNCTION yoao_assets_v1.publish_directory_reference(
    p_actor_id uuid, p_source_id uuid, p_run_id uuid, p_digest text,
    p_sha text, p_size bigint
)
RETURNS TABLE (item_id uuid, created boolean, error_code text)
LANGUAGE plpgsql VOLATILE STRICT SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $function$
DECLARE
    v_dataset_id uuid;
    v_dataset_type text;
    v_is_temporal boolean;
    v_has_scenes boolean;
    v_path text;
    v_receipt jsonb;
    v_file_type text;
    v_source_config jsonb;
    v_source_revision integer;
    v_location_revision integer;
    v_item_id uuid;
    v_file_path text;
    v_metadata jsonb;
BEGIN
    IF NOT yoao_assets_v1.dataset_source_visible(p_actor_id, p_source_id) THEN
        RETURN QUERY SELECT NULL::uuid, false, 'access_revoked'::text;
        RETURN;
    END IF;
    PERFORM 1 FROM public.dataset_sources AS s WHERE s.id = p_source_id FOR UPDATE;
    SELECT d.id, d.data_type::text, d.is_temporal,
           EXISTS (SELECT 1 FROM public.scenes AS scene WHERE scene.dataset_id = d.id),
           e.relative_path, e.verified_content, s.config, s.config_revision, l.config_revision
    INTO v_dataset_id, v_dataset_type, v_is_temporal, v_has_scenes,
         v_path, v_receipt, v_source_config, v_source_revision, v_location_revision
    FROM public.dataset_sources AS s
    JOIN public.storage_locations AS l ON l.id = s.location_id
    JOIN public.datasets AS d ON d.id = s.dataset_id
    JOIN public.dataset_scan_runs AS r ON r.source_id = s.id AND r.id = p_run_id
    JOIN public.dataset_scan_entries AS e ON e.run_id = r.id AND e.path_digest = p_digest
    WHERE s.id = p_source_id AND s.enabled AND s.unregistered_at IS NULL
      AND s.ownership_mode = 'reference' AND l.enabled
      AND l.kind IN ('filesystem', 's3', 'sftp', 'agent')
      AND d.archived_at IS NULL
      AND d.data_type IN ('image', 'video', 'point_cloud', 'multimodal')
      AND r.complete AND r.status = 'completed' AND e.kind = 'file' AND e.state = 'observed'
      AND (r.snapshot ->> 'source_revision')::integer = s.config_revision
      AND (r.snapshot ->> 'location_revision')::integer = l.config_revision
      AND coalesce((r.snapshot ->> 'dataset_lifecycle_revision')::integer, 1) = d.lifecycle_revision
      AND e.verified_content ->> 'sha256' = p_sha
      AND e.verified_content -> 'size_bytes' = pg_catalog.to_jsonb(p_size);
    IF NOT FOUND THEN
        RETURN QUERY SELECT NULL::uuid, false, 'reference_content_changed'::text;
        RETURN;
    END IF;

    IF v_dataset_type = 'image' AND (v_is_temporal OR v_has_scenes) THEN
        RETURN QUERY SELECT NULL::uuid, false, 'reference_content_changed'::text;
        RETURN;
    END IF;

    -- Only historical confirmed image receipts may omit file_type; non-image receipts must declare it explicitly.
    v_file_type := coalesce(
        nullif(v_receipt ->> 'file_type', ''),
        CASE WHEN v_dataset_type = 'image' THEN 'image' ELSE NULL END
    );
    IF v_file_type IS NULL
       OR (v_dataset_type = 'image' AND v_file_type <> 'image')
       OR (v_dataset_type = 'video' AND v_file_type <> 'video')
       OR (v_dataset_type = 'point_cloud' AND v_file_type NOT IN ('point_cloud', 'calib'))
       OR (v_dataset_type = 'multimodal' AND v_file_type NOT IN ('image', 'video', 'point_cloud', 'calib'))
    THEN
        RETURN QUERY SELECT NULL::uuid, false, 'dataset_modality_mismatch'::text;
        RETURN;
    END IF;

    SELECT i.id, i.file_path INTO v_item_id, v_file_path
    FROM public.dataset_references AS ref
    JOIN public.dataset_items AS i ON i.id = ref.dataset_item_id
    WHERE ref.source_id = p_source_id AND ref.run_id = p_run_id AND ref.path_digest = p_digest;
    IF FOUND THEN
        IF v_file_path IS DISTINCT FROM ('__aap_reference__/' || v_item_id::text || '/' || p_sha) THEN
            RETURN QUERY SELECT NULL::uuid, false, 'reference_content_changed'::text;
        ELSE
            RETURN QUERY SELECT v_item_id, false, NULL::text;
        END IF;
        RETURN;
    END IF;

    IF v_dataset_type = 'image' THEN
        IF EXISTS (
            SELECT 1 FROM public.project_datasets AS link
            LEFT JOIN yoao_workspace_v1.project_facts AS p ON p.id = link.project_id
            WHERE link.dataset_id = v_dataset_id
              AND (p.id IS NULL OR p.data_type <> 'image' OR p.scene_mode)
        ) THEN
            RETURN QUERY SELECT NULL::uuid, false, 'reference_requires_image_project'::text;
            RETURN;
        END IF;
    ELSIF v_dataset_type = 'video' THEN
        IF EXISTS (
            SELECT 1 FROM public.project_datasets AS link
            LEFT JOIN yoao_workspace_v1.project_facts AS p ON p.id = link.project_id
            WHERE link.dataset_id = v_dataset_id
              AND (p.id IS NULL OR p.data_type <> 'video' OR p.scene_mode)
        ) THEN
            RETURN QUERY SELECT NULL::uuid, false, 'reference_project_incompatible'::text;
            RETURN;
        END IF;
    ELSIF v_dataset_type IN ('point_cloud', 'multimodal') THEN
        IF EXISTS (
            SELECT 1 FROM public.project_datasets AS link
            LEFT JOIN yoao_workspace_v1.project_facts AS p ON p.id = link.project_id
            WHERE link.dataset_id = v_dataset_id
              AND (p.id IS NULL OR p.data_type <> 'lidar')
        ) THEN
            RETURN QUERY SELECT NULL::uuid, false, 'reference_project_incompatible'::text;
            RETURN;
        END IF;
    END IF;

    v_metadata := pg_catalog.jsonb_build_object(
        'storage_mode', 'reference',
        'storage_relative_path', v_path
    );
    IF v_receipt ? 'media_type' AND v_receipt ->> 'media_type' IS NOT NULL THEN
        v_metadata := v_metadata || pg_catalog.jsonb_build_object('media_type', v_receipt ->> 'media_type');
    END IF;
    IF v_receipt ? 'duration_seconds' AND v_receipt -> 'duration_seconds' IS NOT NULL AND v_receipt -> 'duration_seconds' <> 'null'::jsonb THEN
        v_metadata := v_metadata || pg_catalog.jsonb_build_object('duration_seconds', v_receipt -> 'duration_seconds');
    END IF;
    IF v_receipt ? 'fps' AND v_receipt -> 'fps' IS NOT NULL AND v_receipt -> 'fps' <> 'null'::jsonb THEN
        v_metadata := v_metadata || pg_catalog.jsonb_build_object('fps', v_receipt -> 'fps');
    END IF;
    IF v_receipt ? 'codec' AND v_receipt ->> 'codec' IS NOT NULL THEN
        v_metadata := v_metadata || pg_catalog.jsonb_build_object('codec', v_receipt ->> 'codec');
    END IF;
    IF v_receipt ? 'container' AND v_receipt ->> 'container' IS NOT NULL THEN
        v_metadata := v_metadata || pg_catalog.jsonb_build_object('container', v_receipt ->> 'container');
    END IF;
    IF v_receipt ? 'point_cloud_format' AND v_receipt ->> 'point_cloud_format' IS NOT NULL THEN
        v_metadata := v_metadata || pg_catalog.jsonb_build_object('point_cloud_format', v_receipt ->> 'point_cloud_format');
    END IF;
    IF coalesce(NULLIF(v_receipt ->> 'bin_layout', ''), NULLIF(v_source_config ->> 'bin_layout', '')) IS NOT NULL THEN
        v_metadata := v_metadata || pg_catalog.jsonb_build_object(
            'bin_layout',
            coalesce(NULLIF(v_receipt ->> 'bin_layout', ''), NULLIF(v_source_config ->> 'bin_layout', ''))
        );
    END IF;
    IF v_receipt ? 'point_count' AND v_receipt -> 'point_count' IS NOT NULL AND v_receipt -> 'point_count' <> 'null'::jsonb THEN
        v_metadata := v_metadata || pg_catalog.jsonb_build_object('point_count', v_receipt -> 'point_count');
    END IF;
    IF v_receipt ? 'point_fields' AND v_receipt -> 'point_fields' IS NOT NULL AND v_receipt -> 'point_fields' <> 'null'::jsonb THEN
        v_metadata := v_metadata || pg_catalog.jsonb_build_object('point_fields', v_receipt -> 'point_fields');
    END IF;
    IF v_receipt ? 'calib_format' AND v_receipt ->> 'calib_format' IS NOT NULL THEN
        v_metadata := v_metadata || pg_catalog.jsonb_build_object('calib_format', v_receipt ->> 'calib_format');
    END IF;

    v_item_id := pg_catalog.gen_random_uuid();
    INSERT INTO public.dataset_items (id, dataset_id, file_name, file_path, file_type,
        file_size, width, height, metadata)
    VALUES (v_item_id, v_dataset_id, pg_catalog.left(pg_catalog.split_part(v_path, '/', -1), 500),
        '__aap_reference__/' || v_item_id::text || '/' || p_sha, v_file_type, p_size,
        (v_receipt ->> 'width')::integer, (v_receipt ->> 'height')::integer, v_metadata);
    INSERT INTO public.dataset_assets (id, dataset_item_id, media_type, size_bytes,
        checksum_algorithm, checksum_value, verification_state)
    VALUES (pg_catalog.gen_random_uuid(), v_item_id, v_file_type, p_size, 'sha256', p_sha, 'verified');
    INSERT INTO public.dataset_references (dataset_item_id, source_id, run_id, path_digest,
        source_revision, location_revision)
    VALUES (v_item_id, p_source_id, p_run_id, p_digest, v_source_revision, v_location_revision);
    UPDATE public.datasets AS d SET file_count = d.file_count + 1, updated_at = pg_catalog.now()
    WHERE d.id = v_dataset_id;
    RETURN QUERY SELECT v_item_id, true, NULL::text;
END
$function$;
-- aap-statement-break
REVOKE ALL ON FUNCTION yoao_assets_v1.publish_directory_reference(uuid, uuid, uuid, text, text, bigint) FROM PUBLIC;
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
                'file_type', COALESCE(d.verified_content -> 'file_type', '"image"'::jsonb),
                'media_type', d.verified_content -> 'media_type',
                'width', d.verified_content -> 'width',
                'height', d.verified_content -> 'height',
                'duration_seconds', d.verified_content -> 'duration_seconds',
                'fps', d.verified_content -> 'fps',
                'codec', d.verified_content -> 'codec',
                'container', d.verified_content -> 'container',
                'point_cloud_format', d.verified_content -> 'point_cloud_format',
                'point_count', d.verified_content -> 'point_count',
                'point_fields', d.verified_content -> 'point_fields',
                'calib_format', d.verified_content -> 'calib_format',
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
CREATE TABLE IF NOT EXISTS public.dataset_source_media_deliveries (
    id uuid PRIMARY KEY DEFAULT pg_catalog.gen_random_uuid(),
    source_id uuid NOT NULL REFERENCES public.dataset_sources(id) ON DELETE RESTRICT,
    revision_id uuid NOT NULL REFERENCES public.dataset_source_revisions(id) ON DELETE RESTRICT,
    dataset_item_id uuid NOT NULL REFERENCES public.dataset_items(id) ON DELETE CASCADE,
    asset_id uuid NOT NULL REFERENCES public.dataset_assets(id) ON DELETE CASCADE,
    kind text NOT NULL CHECK (kind IN ('video_metadata', 'video_chunk_warmup')),
    lease_token uuid,
    lease_expires_at timestamptz,
    attempts integer NOT NULL DEFAULT 0 CHECK (attempts >= 0),
    delivered_at timestamptz,
    created_at timestamptz NOT NULL DEFAULT pg_catalog.now(),
    CONSTRAINT uq_dataset_source_media_delivery UNIQUE (source_id, revision_id, dataset_item_id, asset_id, kind),
    CONSTRAINT ck_dataset_source_media_delivery_lease CHECK ((lease_token IS NULL) = (lease_expires_at IS NULL))
);
-- aap-statement-break
CREATE INDEX IF NOT EXISTS ix_dataset_source_media_deliveries_pending
    ON public.dataset_source_media_deliveries (created_at, id)
    WHERE delivered_at IS NULL;
-- aap-statement-break
REVOKE ALL ON TABLE public.dataset_source_media_deliveries FROM PUBLIC;
-- aap-statement-break
CREATE OR REPLACE FUNCTION yoao_assets_v1.queue_dataset_source_media_delivery(
    p_source_id uuid,
    p_revision_id uuid,
    p_dataset_item_id uuid,
    p_asset_id uuid,
    p_kind text
)
RETURNS uuid
LANGUAGE plpgsql VOLATILE STRICT SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $function$
DECLARE
    v_id uuid;
BEGIN
    IF p_kind NOT IN ('video_metadata', 'video_chunk_warmup') THEN
        RETURN NULL;
    END IF;
    IF NOT EXISTS (
        SELECT 1
        FROM public.dataset_source_revisions AS rev
        JOIN public.dataset_items AS item ON item.id = rev.dataset_item_id
        JOIN public.dataset_assets AS asset ON asset.id = rev.asset_id AND asset.dataset_item_id = item.id
        WHERE rev.id = p_revision_id
          AND rev.source_id = p_source_id
          AND rev.dataset_item_id = p_dataset_item_id
          AND rev.asset_id = p_asset_id
          AND item.file_type = 'video'
          AND asset.verification_state = 'verified'
    ) THEN
        RETURN NULL;
    END IF;

    INSERT INTO public.dataset_source_media_deliveries (
        source_id, revision_id, dataset_item_id, asset_id, kind
    )
    VALUES (p_source_id, p_revision_id, p_dataset_item_id, p_asset_id, p_kind)
    ON CONFLICT (source_id, revision_id, dataset_item_id, asset_id, kind) DO NOTHING
    RETURNING id INTO v_id;

    IF v_id IS NULL THEN
        SELECT id INTO v_id
        FROM public.dataset_source_media_deliveries
        WHERE source_id = p_source_id
          AND revision_id = p_revision_id
          AND dataset_item_id = p_dataset_item_id
          AND asset_id = p_asset_id
          AND kind = p_kind;
    END IF;
    RETURN v_id;
END
$function$;
-- aap-statement-break
REVOKE ALL ON FUNCTION yoao_assets_v1.queue_dataset_source_media_delivery(uuid, uuid, uuid, uuid, text) FROM PUBLIC;
-- aap-statement-break
CREATE OR REPLACE FUNCTION yoao_assets_v1.claim_dataset_source_media_delivery(
    p_lease_token uuid,
    p_lease_seconds integer
)
RETURNS jsonb
LANGUAGE plpgsql VOLATILE STRICT SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $function$
DECLARE
    v_seconds integer := LEAST(GREATEST(coalesce(p_lease_seconds, 120), 30), 3600);
    v_now timestamptz := pg_catalog.clock_timestamp();
    v_row public.dataset_source_media_deliveries;
    v_current boolean;
BEGIN
    LOOP
        SELECT d.* INTO v_row
        FROM public.dataset_source_media_deliveries AS d
        WHERE d.delivered_at IS NULL
          AND (d.lease_expires_at IS NULL OR d.lease_expires_at <= v_now)
        ORDER BY d.created_at ASC, d.id ASC
        FOR UPDATE SKIP LOCKED
        LIMIT 1;
        IF NOT FOUND THEN
            RETURN NULL;
        END IF;

        SELECT EXISTS (
            SELECT 1
            FROM public.dataset_source_revisions AS rev
            JOIN public.dataset_sources AS src ON src.id = rev.source_id
            JOIN public.datasets AS ds ON ds.id = src.dataset_id
            JOIN public.dataset_items AS item ON item.id = rev.dataset_item_id
            JOIN public.dataset_assets AS asset ON asset.id = rev.asset_id AND asset.dataset_item_id = item.id
            WHERE rev.id = v_row.revision_id
              AND rev.source_id = v_row.source_id
              AND rev.dataset_item_id = v_row.dataset_item_id
              AND rev.asset_id = v_row.asset_id
              AND ds.archived_at IS NULL
              AND item.file_type = 'video'
              AND asset.verification_state = 'verified'
              AND (v_row.kind <> 'video_chunk_warmup' OR item.video_output_id IS NOT NULL)
        ) INTO v_current;

        IF NOT v_current THEN
            -- For video_chunk_warmup whose metadata is still building, skip retiring unless item/asset vanished
            IF v_row.kind = 'video_chunk_warmup' AND EXISTS (
                SELECT 1
                FROM public.dataset_items AS item
                JOIN public.dataset_assets AS asset ON asset.dataset_item_id = item.id
                WHERE item.id = v_row.dataset_item_id
                  AND asset.id = v_row.asset_id
                  AND item.file_type = 'video'
                  AND item.video_output_id IS NULL
            ) THEN
                UPDATE public.dataset_source_media_deliveries
                SET lease_token = p_lease_token,
                    lease_expires_at = v_now + pg_catalog.make_interval(secs => 30)
                WHERE id = v_row.id;
                CONTINUE;
            END IF;
            UPDATE public.dataset_source_media_deliveries
            SET delivered_at = v_now,
                lease_token = NULL,
                lease_expires_at = NULL
            WHERE id = v_row.id;
            CONTINUE;
        END IF;

        UPDATE public.dataset_source_media_deliveries
        SET lease_token = p_lease_token,
            lease_expires_at = v_now + pg_catalog.make_interval(secs => v_seconds),
            attempts = attempts + 1
        WHERE id = v_row.id
        RETURNING * INTO v_row;

        RETURN pg_catalog.jsonb_build_object(
            'delivery_id', v_row.id,
            'source_id', v_row.source_id,
            'revision_id', v_row.revision_id,
            'dataset_item_id', v_row.dataset_item_id,
            'asset_id', v_row.asset_id,
            'kind', v_row.kind,
            'attempts', v_row.attempts,
            'lease_token', v_row.lease_token
        );
    END LOOP;
END
$function$;
-- aap-statement-break
REVOKE ALL ON FUNCTION yoao_assets_v1.claim_dataset_source_media_delivery(uuid, integer) FROM PUBLIC;
-- aap-statement-break
CREATE OR REPLACE FUNCTION yoao_assets_v1.complete_dataset_source_media_delivery(
    p_delivery_id uuid,
    p_lease_token uuid
)
RETURNS boolean
LANGUAGE plpgsql VOLATILE STRICT SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $function$
DECLARE
    v_now timestamptz := pg_catalog.clock_timestamp();
BEGIN
    UPDATE public.dataset_source_media_deliveries
    SET delivered_at = v_now,
        lease_token = NULL,
        lease_expires_at = NULL
    WHERE id = p_delivery_id
      AND delivered_at IS NULL
      AND lease_token = p_lease_token
      AND lease_expires_at > v_now;
    RETURN FOUND;
END
$function$;
-- aap-statement-break
REVOKE ALL ON FUNCTION yoao_assets_v1.complete_dataset_source_media_delivery(uuid, uuid) FROM PUBLIC;
-- aap-statement-break
CREATE OR REPLACE FUNCTION yoao_assets_v1.media_source_binding(p_kind text, p_owner uuid, p_source jsonb)
RETURNS jsonb LANGUAGE plpgsql VOLATILE SECURITY DEFINER
SET search_path = pg_catalog, pg_temp AS $function$
DECLARE
    v_task record; v_link record; v_primary uuid; v_links integer := 0; v_primary_count integer := 0;
    v_item uuid; v_dataset uuid; v_run uuid; v_item_run uuid; v_task_run uuid;
    v_root uuid; v_state text; v_root_state text; v_key text; v_identity text; v_source_kind text;
    v_content uuid; v_location uuid; v_location_revision bigint; v_gate_revision bigint;
    v_endpoint text; v_bucket text; v_saved_identity text; v_gate_state text;
    v_is_reference boolean := false;
    v_ref record;
BEGIN
    IF p_kind NOT IN ('task','dataset_item') OR p_owner IS NULL
       OR pg_catalog.jsonb_typeof(p_source) IS DISTINCT FROM 'object' THEN
        RAISE EXCEPTION USING ERRCODE='23514', MESSAGE='media_producer_source_invalid';
    END IF;

    IF p_source -> 'schema' = '2'::jsonb AND p_source ->> 'ownership_mode' = 'reference' THEN
        v_is_reference := true;
        IF NOT (p_source ?& ARRAY['schema','ownership_mode','owner_kind','content_id','sha256','size_bytes',
                                   'location_id','location_revision','maintenance_revision','binding'])
           OR (p_source - ARRAY['schema','ownership_mode','owner_kind','content_id','sha256','size_bytes',
                                 'location_id','location_revision','maintenance_revision','binding']) <> '{}'::jsonb
           OR p_source ->> 'owner_kind' IS DISTINCT FROM 'dataset_asset' THEN
            RAISE EXCEPTION USING ERRCODE='23514', MESSAGE='media_producer_source_invalid';
        END IF;
    ELSIF p_source -> 'schema' = '1'::jsonb THEN
        IF NOT (p_source ?& ARRAY['schema','owner_kind','content_id','sha256','size_bytes','location_id',
                                   'location_revision','maintenance_revision','binding'])
           OR (p_source - ARRAY['schema','owner_kind','content_id','sha256','size_bytes','location_id',
                                 'location_revision','maintenance_revision','binding']) <> '{}'::jsonb THEN
            RAISE EXCEPTION USING ERRCODE='23514', MESSAGE='media_producer_source_invalid';
        END IF;
    ELSE
        RAISE EXCEPTION USING ERRCODE='23514', MESSAGE='media_producer_source_invalid';
    END IF;

    IF COALESCE(p_source ->> 'content_id','') !~ '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'
       OR COALESCE(p_source ->> 'location_id','') !~ '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'
       OR COALESCE(p_source ->> 'sha256','') !~ '^[0-9a-f]{64}$'
       OR COALESCE(p_source ->> 'binding','') !~ '^[0-9a-f]{64}$'
       OR pg_catalog.jsonb_typeof(p_source -> 'size_bytes') IS DISTINCT FROM 'number'
       OR COALESCE(p_source ->> 'size_bytes','') !~ '^[1-9][0-9]*$'
       OR pg_catalog.jsonb_typeof(p_source -> 'location_revision') IS DISTINCT FROM 'number'
       OR COALESCE(p_source ->> 'location_revision','') !~ '^[1-9][0-9]*$'
       OR pg_catalog.jsonb_typeof(p_source -> 'maintenance_revision') IS DISTINCT FROM 'number'
       OR COALESCE(p_source ->> 'maintenance_revision','') !~ '^[1-9][0-9]*$' THEN
        RAISE EXCEPTION USING ERRCODE='23514', MESSAGE='media_producer_source_invalid';
    END IF;

    v_content := (p_source ->> 'content_id')::uuid;
    v_location := (p_source ->> 'location_id')::uuid;
    IF p_kind = 'task' THEN
        SELECT * INTO v_task FROM yoao_labeling_v1.lock_task_for_core_read(p_owner,'share',true,NULL);
        IF NOT FOUND THEN RAISE EXCEPTION USING ERRCODE='23514', MESSAGE='media_producer_subject_missing'; END IF;
        FOR v_link IN SELECT * FROM yoao_labeling_v1.lock_task_dataset_item_links_for_core_read(p_owner,false,NULL,NULL) LOOP
            v_links := v_links+1;
            IF v_link.role='primary_lidar' THEN v_primary_count:=v_primary_count+1; v_primary:=v_link.dataset_item_id; END IF;
        END LOOP;
        IF v_primary_count>1 OR (v_task.original_id IS NOT NULL AND (v_task.dataset_item_id IS NOT NULL OR v_links>0))
           OR (v_task.dataset_item_id IS NOT NULL AND v_primary IS NOT NULL AND v_task.dataset_item_id<>v_primary) THEN
            RAISE EXCEPTION USING ERRCODE='23514', MESSAGE='media_producer_subject_conflict';
        END IF;
        v_item := COALESCE(v_task.dataset_item_id,v_primary);
        SELECT run_id INTO v_task_run FROM yoao_fixture_v1.fixture_run_resources
        WHERE kind='task' AND resource_id=p_owner AND state<>'retired';
    ELSE
        v_item := p_owner;
    END IF;

    IF v_is_reference THEN
        IF v_item IS NULL THEN
            RAISE EXCEPTION USING ERRCODE='23514', MESSAGE='media_producer_source_changed';
        END IF;
        v_source_kind := 'dataset_asset';
        SELECT * INTO v_ref FROM yoao_assets_v1.directory_reference_content(v_item);
        IF NOT FOUND
           OR v_ref.asset_id IS DISTINCT FROM v_content
           OR v_ref.location_id IS DISTINCT FROM v_location
           OR v_ref.verification_state IS DISTINCT FROM 'verified'
           OR v_ref.checksum_algorithm IS DISTINCT FROM 'sha256'
           OR v_ref.sha256 IS DISTINCT FROM p_source ->> 'sha256'
           OR v_ref.size_bytes::text IS DISTINCT FROM p_source ->> 'size_bytes'
           OR v_ref.source_enabled IS DISTINCT FROM true
           OR v_ref.source_unregistered_at IS NOT NULL
           OR v_ref.dataset_id IS DISTINCT FROM v_ref.source_dataset_id
           OR v_ref.bound_run_matches IS DISTINCT FROM true
           OR v_ref.run_matches IS DISTINCT FROM true
           OR v_ref.file_path IS DISTINCT FROM '__aap_reference__/' || v_item::text || '/' || v_ref.sha256 THEN
            RAISE EXCEPTION USING ERRCODE='23514', MESSAGE='media_producer_source_changed';
        END IF;
        SELECT item.dataset_id, item.file_path, location.config_revision
        INTO v_dataset, v_key, v_location_revision
        FROM public.dataset_items AS item
        JOIN public.dataset_assets AS asset ON asset.dataset_item_id = item.id
        JOIN public.storage_locations AS location ON location.id = v_location
        WHERE item.id = v_item
          AND asset.id = v_content
          AND item.file_type = 'video'
          AND asset.media_type = 'video'
          AND location.enabled
        FOR SHARE OF item, asset, location;
        IF NOT FOUND THEN
            RAISE EXCEPTION USING ERRCODE='23514', MESSAGE='media_producer_source_changed';
        END IF;
        SELECT resource.run_id INTO v_run FROM yoao_fixture_v1.fixture_run_resources AS resource
        WHERE resource.kind='dataset' AND resource.resource_id=v_dataset AND resource.state<>'retired';
        SELECT resource.run_id INTO v_item_run FROM yoao_fixture_v1.fixture_run_resources AS resource
        WHERE resource.kind='item' AND resource.resource_id=v_item AND resource.state<>'retired';
        IF (v_run IS NULL) IS DISTINCT FROM (v_item_run IS NULL)
           OR (v_run IS NOT NULL AND v_run IS DISTINCT FROM v_item_run)
           OR (v_task_run IS NOT NULL AND v_task_run IS DISTINCT FROM v_run) THEN
            RAISE EXCEPTION USING ERRCODE='23514', MESSAGE='media_producer_scope_unknown';
        END IF;
    ELSIF v_item IS NOT NULL THEN
        v_source_kind := 'dataset_asset';
        SELECT item.dataset_id,source.object_key,
               COALESCE(source.storage_ref ->> 'storage_identity',creation.storage_identity),
               COALESCE(source.storage_ref ->> 'endpoint_url',
                   CASE WHEN location.connection_id IS NULL THEN
                       (CASE WHEN location.config ->> 'use_ssl'='true' THEN 'https://' ELSE 'http://' END)
                       || (location.config ->> 'endpoint')
                   WHEN connection.config ->> 'endpoint' ~ '^https?://' THEN connection.config ->> 'endpoint'
                   ELSE (CASE WHEN connection.config ->> 'use_ssl'='true' THEN 'https://' ELSE 'http://' END)
                       || (connection.config ->> 'endpoint') END),
               source.bucket,location.config_revision
        INTO v_dataset,v_key,v_saved_identity,v_endpoint,v_bucket,v_location_revision
        FROM public.dataset_items AS item
        JOIN public.dataset_assets AS asset ON asset.dataset_item_id=item.id
        JOIN public.dataset_asset_locations AS source ON source.asset_id=asset.id
        JOIN public.storage_locations AS location ON location.id=source.location_id
        LEFT JOIN public.storage_connections AS connection ON connection.id=location.connection_id
        LEFT JOIN public.managed_original_creations AS creation ON creation.id=source.creation_id
        WHERE item.id=v_item AND asset.id=v_content AND source.location_id=v_location
          AND source.role='managed_original' AND source.reference_state='present'
          AND source.object_key=item.file_path AND asset.verification_state='verified'
          AND asset.checksum_algorithm='sha256' AND asset.checksum_value=p_source ->> 'sha256'
          AND asset.size_bytes::text=p_source ->> 'size_bytes' AND item.file_type=asset.media_type
          AND location.enabled
        FOR SHARE OF item,asset,source,location;
        IF NOT FOUND OR (SELECT pg_catalog.count(*) FROM public.dataset_asset_locations AS source
                         WHERE source.asset_id=v_content AND source.role='managed_original'
                           AND source.reference_state='present')<>1 THEN
            RAISE EXCEPTION USING ERRCODE='23514', MESSAGE='media_producer_source_changed';
        END IF;
        IF v_endpoint IS NULL OR v_bucket IS NULL THEN
            RAISE EXCEPTION USING ERRCODE='23514', MESSAGE='media_producer_source_changed';
        END IF;
        v_identity := yoao_assets_v1._managed_original_identity(v_endpoint,v_bucket);
        IF v_saved_identity IS NOT NULL AND v_saved_identity IS DISTINCT FROM v_identity THEN
            RAISE EXCEPTION USING ERRCODE='23514', MESSAGE='media_producer_source_changed';
        END IF;
        SELECT resource.run_id INTO v_run FROM yoao_fixture_v1.fixture_run_resources AS resource
        WHERE resource.kind='dataset' AND resource.resource_id=v_dataset AND resource.state<>'retired';
        SELECT resource.run_id INTO v_item_run FROM yoao_fixture_v1.fixture_run_resources AS resource
        WHERE resource.kind='item' AND resource.resource_id=v_item AND resource.state<>'retired';
        IF (v_run IS NULL) IS DISTINCT FROM (v_item_run IS NULL)
           OR (v_run IS NOT NULL AND v_run IS DISTINCT FROM v_item_run)
           OR (v_task_run IS NOT NULL AND v_task_run IS DISTINCT FROM v_run) THEN
            RAISE EXCEPTION USING ERRCODE='23514', MESSAGE='media_producer_scope_unknown';
        END IF;
    ELSE
        v_source_kind := 'task_original';
        IF p_kind<>'task' OR v_task.original_id IS DISTINCT FROM v_content THEN
            RAISE EXCEPTION USING ERRCODE='23514', MESSAGE='media_producer_source_changed';
        END IF;
        SELECT original.object_key,original.storage_identity,location.config_revision
        INTO v_key,v_identity,v_location_revision
        FROM public.task_originals AS original
        JOIN public.storage_locations AS location ON location.id=original.location_id
        JOIN public.managed_original_creations AS creation ON creation.id=original.creation_id
        WHERE original.id=v_content AND original.task_id=p_owner AND original.project_id=v_task.project_id
          AND original.location_id=v_location AND original.object_key=v_task.file_path
          AND original.sha256=p_source ->> 'sha256' AND original.size_bytes::text=p_source ->> 'size_bytes'
          AND creation.owner_kind='task' AND creation.task_id=original.task_id
          AND creation.project_id=original.project_id AND creation.dataset_id IS NULL
          AND creation.location_id=original.location_id AND creation.storage_identity=original.storage_identity
          AND creation.bucket=original.bucket AND creation.object_key=original.object_key
          AND creation.sha256=original.sha256 AND creation.size_bytes=original.size_bytes
          AND creation.etag=original.etag AND creation.version_id IS NOT DISTINCT FROM original.version_id
          AND creation.status='verified' AND creation.settled_at IS NOT NULL
          AND location.enabled
        FOR SHARE OF original,location,creation;
        IF NOT FOUND THEN RAISE EXCEPTION USING ERRCODE='23514', MESSAGE='media_producer_source_changed'; END IF;
        IF v_task_run IS NOT NULL THEN
            RAISE EXCEPTION USING ERRCODE='23514', MESSAGE='fixture_task_original_source_untracked';
        END IF;
        v_run := v_task_run;
    END IF;

    SELECT gate.revision,gate.state INTO v_gate_revision,v_gate_state
    FROM public.storage_maintenance_gates AS gate WHERE gate.location_id=v_location FOR SHARE;
    IF NOT FOUND THEN v_gate_revision:=1; v_gate_state:='active'; END IF;
    IF v_gate_state IS DISTINCT FROM 'active' THEN
        RAISE EXCEPTION USING ERRCODE='23514', MESSAGE='media_producer_source_changed';
    END IF;
    IF p_source ->> 'owner_kind' IS DISTINCT FROM v_source_kind
       OR v_location_revision::text IS DISTINCT FROM p_source ->> 'location_revision'
       OR v_gate_revision::text IS DISTINCT FROM p_source ->> 'maintenance_revision' THEN
        RAISE EXCEPTION USING ERRCODE='23514', MESSAGE='media_producer_source_changed';
    END IF;
    IF v_run IS NULL THEN
        IF NOT v_is_reference AND (v_identity IS NULL OR yoao_assets_v1.is_fixture_original_source(v_key,v_identity)) THEN
            RAISE EXCEPTION USING ERRCODE='23514', MESSAGE='media_producer_scope_unknown';
        END IF;
        RETURN pg_catalog.jsonb_build_object('schema','aap-assets-media-producer-binding/v1',
            'ownership','ordinary','run_id',NULL,'dataset_id',NULL,'item_id',NULL);
    END IF;
    SELECT COALESCE(parent_run_id,id) INTO v_root FROM yoao_fixture_v1.fixture_runs WHERE id=v_run;
    SELECT state INTO v_root_state FROM yoao_fixture_v1.fixture_runs WHERE id=v_root AND parent_run_id IS NULL FOR SHARE;
    SELECT state INTO v_state FROM yoao_fixture_v1.fixture_runs
    WHERE id=v_run AND COALESCE(parent_run_id,id)=v_root FOR SHARE;
    IF v_state IS DISTINCT FROM 'open' OR v_root_state IS DISTINCT FROM 'open'
       OR (v_item IS NOT NULL AND NOT EXISTS (
           SELECT 1 FROM yoao_fixture_v1.fixture_run_resources AS resource
           WHERE resource.run_id=v_run AND resource.kind='item' AND resource.resource_id=v_item AND resource.state='published'
       )) OR (p_kind='task' AND NOT EXISTS (
           SELECT 1 FROM yoao_fixture_v1.fixture_run_resources AS resource
           WHERE resource.run_id=v_run AND resource.kind='task' AND resource.resource_id=p_owner AND resource.state='published'
       )) THEN RAISE EXCEPTION USING ERRCODE='23514', MESSAGE='media_producer_scope_closed'; END IF;
    RETURN pg_catalog.jsonb_build_object('schema','aap-assets-media-producer-binding/v1',
        'ownership','fixture','run_id',v_run,'dataset_id',v_dataset,'item_id',v_item);
END;
$function$;
-- aap-statement-break
REVOKE ALL ON FUNCTION yoao_assets_v1.media_source_binding(text, uuid, jsonb) FROM PUBLIC;
-- aap-statement-break
CREATE OR REPLACE FUNCTION yoao_assets_v1.associate_project(
    p_actor_id uuid, p_dataset_id uuid, p_project_id uuid
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $function$
DECLARE
    v_manager jsonb;
    v_dataset_id uuid;
    v_project_data_type text;
    v_dataset_data_type text;
    v_project_scene_mode boolean;
    v_dataset_has_scenes boolean;
    v_link_id uuid;
    v_item_count bigint;
    v_has_lidar_primary boolean;
    v_has_standalone_video boolean;
    v_project_media text;
    v_dataset_media text;
    v_facts jsonb;
BEGIN
    v_dataset_id := yoao_assets_v1.lock_dataset_reference(p_dataset_id);
    v_manager := yoao_workspace_v1.lock_project_manager(p_actor_id, p_project_id);
    IF v_manager ->> 'ok' IS DISTINCT FROM 'true' THEN
        RETURN pg_catalog.jsonb_build_object(
            'schema', 'aap-dataset-association/v1',
            'ok', false,
            'error', v_manager -> 'error'
        );
    END IF;

    v_project_data_type := v_manager #>> '{data,data_type}';
    v_project_scene_mode := (v_manager #>> '{data,scene_mode}')::boolean;

    IF v_dataset_id IS NULL THEN
        RETURN pg_catalog.jsonb_build_object(
            'schema', 'aap-dataset-association/v1',
            'ok', false,
            'error', pg_catalog.jsonb_build_object('code', 'dataset_missing')
        );
    END IF;

    SELECT association.id
    INTO v_link_id
    FROM public.project_datasets AS association
    WHERE association.dataset_id = v_dataset_id
      AND association.project_id = p_project_id;

    IF FOUND THEN
        RETURN pg_catalog.jsonb_build_object(
            'schema', 'aap-dataset-association/v1',
            'ok', true,
            'data', pg_catalog.jsonb_build_object(
                'link_id', v_link_id,
                'existing', true,
                'item_count', 0,
                'project_data_type', v_project_data_type
            )
        );
    END IF;

    SELECT dataset.data_type
    INTO v_dataset_data_type
    FROM public.datasets AS dataset
    WHERE dataset.id = v_dataset_id;

    SELECT EXISTS (
        SELECT 1
        FROM public.scenes AS scene
        WHERE scene.dataset_id = v_dataset_id
    )
    INTO v_dataset_has_scenes;

    SELECT count(*),
           bool_or(item.file_type = 'point_cloud'),
           bool_or(item.file_type = 'video')
    INTO v_item_count, v_has_lidar_primary, v_has_standalone_video
    FROM public.dataset_items AS item
    WHERE item.dataset_id = v_dataset_id;

    v_project_media := CASE
        WHEN v_project_data_type IN ('lidar', 'point_cloud', 'pointcloud') THEN 'lidar'
        ELSE COALESCE(NULLIF(v_project_data_type, ''), 'image')
    END;
    v_dataset_media := CASE
        WHEN v_dataset_data_type IN ('lidar', 'point_cloud', 'pointcloud') THEN 'lidar'
        WHEN v_dataset_data_type = 'multimodal' THEN
            CASE
                WHEN v_item_count > 0 AND (NOT coalesce(v_has_lidar_primary, false) OR coalesce(v_has_standalone_video, false))
                THEN 'multimodal'
                ELSE 'lidar'
            END
        ELSE COALESCE(NULLIF(v_dataset_data_type, ''), 'image')
    END;
    v_facts := pg_catalog.jsonb_build_object(
        'project_data_type', v_project_data_type,
        'dataset_data_type', v_dataset_data_type,
        'project_scene_mode', v_project_scene_mode,
        'dataset_has_scenes', v_dataset_has_scenes
    );

    IF v_project_media IS DISTINCT FROM v_dataset_media THEN
        RETURN pg_catalog.jsonb_build_object(
            'schema', 'aap-dataset-association/v1',
            'ok', false,
            'error', pg_catalog.jsonb_build_object(
                'code', 'media_kind_mismatch',
                'details', v_facts
            )
        );
    END IF;

    IF v_project_scene_mode IS DISTINCT FROM v_dataset_has_scenes THEN
        RETURN pg_catalog.jsonb_build_object(
            'schema', 'aap-dataset-association/v1',
            'ok', false,
            'error', pg_catalog.jsonb_build_object(
                'code', 'scene_kind_mismatch',
                'details', v_facts
            )
        );
    END IF;

    v_link_id := pg_catalog.gen_random_uuid();
    INSERT INTO public.project_datasets (id, project_id, dataset_id)
    VALUES (v_link_id, p_project_id, v_dataset_id);

    RETURN pg_catalog.jsonb_build_object(
        'schema', 'aap-dataset-association/v1',
        'ok', true,
        'data', pg_catalog.jsonb_build_object(
            'link_id', v_link_id,
            'existing', false,
            'item_count', v_item_count,
            'project_data_type', v_project_data_type
        )
    );
END;
$function$;
-- aap-statement-break
REVOKE ALL ON FUNCTION yoao_assets_v1.associate_project(uuid, uuid, uuid) FROM PUBLIC;
-- aap-statement-break
CREATE OR REPLACE FUNCTION yoao_assets_v1.record_registration_sync_handoff(
    p_run_id uuid,
    p_handoff jsonb
)
RETURNS boolean
LANGUAGE plpgsql VOLATILE STRICT SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $function$
BEGIN
    IF pg_catalog.jsonb_typeof(p_handoff) IS DISTINCT FROM 'object' THEN
        RETURN false;
    END IF;
    UPDATE public.dataset_registration_runs
    SET snapshot = snapshot || pg_catalog.jsonb_build_object('periodic_sync_handoff', p_handoff)
    WHERE id = p_run_id
      AND phase = 'registering'
      AND status IN ('pending', 'running');
    RETURN FOUND;
END
$function$;
-- aap-statement-break
REVOKE ALL ON FUNCTION yoao_assets_v1.record_registration_sync_handoff(uuid, jsonb) FROM PUBLIC;
-- aap-statement-break
CREATE OR REPLACE FUNCTION yoao_assets_v1.handoff_directory_sync_after_registration(
    p_run_id uuid,
    p_completed_at timestamptz
)
RETURNS jsonb
LANGUAGE plpgsql VOLATILE STRICT SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $function$
DECLARE
    v_run public.dataset_registration_runs;
    v_source public.dataset_sources;
    v_location_id uuid;
    v_location_revision integer;
    v_dataset_id uuid;
    v_dataset_lifecycle_revision integer;
    v_schedule public.dataset_source_sync_schedules;
    v_handoff jsonb;
    v_anchor jsonb;
    v_actor_id uuid;
    v_api_key_id uuid;
    v_key_proof text;
    v_expected_rev integer;
    v_interval integer;
    v_tz text;
    v_due timestamptz;
    v_new_rev integer;
    v_sched_snapshot jsonb;
    v_reason text := NULL;
BEGIN
    SELECT r.source_id INTO v_source.id
    FROM public.dataset_registration_runs AS r
    WHERE r.id = p_run_id;
    IF NOT FOUND THEN
        RETURN pg_catalog.jsonb_build_object('status', 'noop');
    END IF;

    -- Lock in canonical order: Source -> Schedule -> RegistrationRun
    SELECT s.* INTO v_source
    FROM public.dataset_sources AS s
    WHERE s.id = v_source.id
    FOR UPDATE;

    SELECT sc.* INTO v_schedule
    FROM public.dataset_source_sync_schedules AS sc
    WHERE sc.source_id = v_source.id
    FOR UPDATE;

    SELECT r.* INTO v_run
    FROM public.dataset_registration_runs AS r
    WHERE r.id = p_run_id
    FOR UPDATE;

    v_handoff := v_run.snapshot -> 'periodic_sync_handoff';
    IF v_handoff IS NULL
       OR coalesce((v_handoff ->> 'enabled')::boolean, false) IS NOT TRUE
       OR coalesce((v_handoff ->> 'handoff_done')::boolean, false) IS TRUE
    THEN
        RETURN pg_catalog.jsonb_build_object('status', 'noop');
    END IF;

    IF v_run.phase <> 'registering' OR v_run.status <> 'completed' THEN
        v_reason := 'registration_not_completed';
    ELSIF coalesce((v_run.counts ->> 'error_count')::integer, 0) > 0 THEN
        v_reason := 'registration_had_errors';
    ELSIF coalesce((v_run.counts ->> 'registered_count')::integer, 0) <= 0 THEN
        v_reason := 'no_registered_items';
    ELSIF NOT v_source.enabled OR v_source.unregistered_at IS NOT NULL THEN
        v_reason := 'source_unavailable';
    ELSIF v_source.config_revision IS DISTINCT FROM (v_run.snapshot ->> 'source_revision')::integer THEN
        v_reason := 'source_revision_changed';
    END IF;

    v_actor_id := NULLIF(v_handoff ->> 'actor_id', '')::uuid;
    v_api_key_id := NULLIF(v_handoff ->> 'api_key_id', '')::uuid;
    v_key_proof := v_handoff ->> 'key_proof';
    v_expected_rev := coalesce((v_handoff ->> 'expected_revision')::integer, 0);
    v_interval := LEAST(GREATEST(coalesce((v_handoff ->> 'interval_minutes')::integer, 1440), 15), 10080);
    v_tz := coalesce(NULLIF(v_handoff ->> 'timezone', ''), 'UTC');

    IF v_reason IS NULL THEN
        IF v_actor_id IS NULL OR NOT yoao_assets_v1.dataset_source_visible(v_actor_id, v_source.id) THEN
            v_reason := 'access_revoked';
        ELSIF coalesce(v_schedule.revision, 0) IS DISTINCT FROM v_expected_rev THEN
            v_reason := 'schedule_revision_changed';
        END IF;
    END IF;

    IF v_reason IS NULL THEN
        SELECT l.id, l.config_revision
        INTO v_location_id, v_location_revision
        FROM public.storage_locations AS l
        WHERE l.id = v_source.location_id AND l.enabled;

        SELECT d.id, d.lifecycle_revision
        INTO v_dataset_id, v_dataset_lifecycle_revision
        FROM public.datasets AS d
        WHERE d.id = v_source.dataset_id AND d.archived_at IS NULL;

        IF v_location_id IS NULL OR v_dataset_id IS NULL THEN
            v_reason := 'source_unavailable';
        END IF;
    END IF;

    IF v_reason IS NULL THEN
        v_anchor := v_run.snapshot -> 'anchor';
        IF v_anchor IS NULL OR pg_catalog.jsonb_typeof(v_anchor) = 'null' THEN
            SELECT scan.snapshot -> 'anchor' INTO v_anchor
            FROM public.dataset_scan_runs AS scan
            WHERE scan.id = v_run.scan_run_id;
        END IF;
        IF v_anchor IS NULL OR pg_catalog.jsonb_typeof(v_anchor) = 'null' THEN
            v_reason := 'worker_anchor_unverified';
        END IF;
    END IF;

    IF v_reason IS NOT NULL THEN
        UPDATE public.dataset_registration_runs
        SET snapshot = snapshot || pg_catalog.jsonb_build_object(
            'periodic_sync_handoff',
            v_handoff || pg_catalog.jsonb_build_object(
                'handoff_done', true,
                'handoff_status', 'skipped',
                'handoff_error', v_reason
            )
        )
        WHERE id = p_run_id;
        RETURN pg_catalog.jsonb_build_object('status', 'skipped', 'reason', v_reason);
    END IF;

    v_due := p_completed_at + pg_catalog.make_interval(mins => v_interval);
    v_sched_snapshot := pg_catalog.jsonb_build_object(
        'source_revision', v_source.config_revision,
        'location_revision', v_location_revision,
        'maintenance_revision', coalesce((v_run.snapshot ->> 'maintenance_revision')::integer, 1),
        'dataset_lifecycle_revision', v_dataset_lifecycle_revision,
        'anchor', v_anchor
    );

    IF v_schedule.source_id IS NULL THEN
        v_new_rev := 1;
        INSERT INTO public.dataset_source_sync_schedules (
            source_id, revision, enabled, interval_minutes, new_file_policy, timezone,
            actor_id, api_key_id, key_proof, snapshot, state, scan_id, registration_id,
            next_run_at, next_check_at, last_error, dispatch_token, dispatch_expires_at
        )
        VALUES (
            v_source.id, v_new_rev, true, v_interval, 'pure_additions', v_tz,
            v_actor_id, v_api_key_id, v_key_proof, v_sched_snapshot, 'idle', NULL, NULL,
            v_due, v_due, NULL, NULL, NULL
        );
    ELSE
        v_new_rev := v_schedule.revision + 1;
        UPDATE public.dataset_source_sync_schedules
        SET revision = v_new_rev,
            enabled = true,
            interval_minutes = v_interval,
            new_file_policy = 'pure_additions',
            timezone = v_tz,
            actor_id = v_actor_id,
            api_key_id = v_api_key_id,
            key_proof = v_key_proof,
            snapshot = v_sched_snapshot,
            state = 'idle',
            scan_id = NULL,
            registration_id = NULL,
            next_run_at = v_due,
            next_check_at = v_due,
            last_error = NULL,
            dispatch_token = NULL,
            dispatch_expires_at = NULL
        WHERE source_id = v_source.id;
    END IF;

    UPDATE public.dataset_registration_runs
    SET snapshot = snapshot || pg_catalog.jsonb_build_object(
        'periodic_sync_handoff',
        v_handoff || pg_catalog.jsonb_build_object(
            'handoff_done', true,
            'handoff_status', 'enabled',
            'handoff_schedule_revision', v_new_rev,
            'next_run_at', v_due
        )
    )
    WHERE id = p_run_id;

    RETURN pg_catalog.jsonb_build_object(
        'status', 'enabled',
        'revision', v_new_rev,
        'next_run_at', v_due
    );
END
$function$;
-- aap-statement-break
REVOKE ALL ON FUNCTION yoao_assets_v1.handoff_directory_sync_after_registration(uuid, timestamptz) FROM PUBLIC;
-- aap-statement-break
CREATE OR REPLACE FUNCTION yoao_assets_v1.create_dataset_directory_source(
    p_actor_id uuid, p_dataset_id uuid, p_location_id uuid, p_name text,
    p_ownership_mode text, p_cache_policy text, p_config jsonb
)
RETURNS uuid
LANGUAGE plpgsql VOLATILE SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $function$
DECLARE
    v_config jsonb;
    v_idem_key text;
    v_existing public.dataset_sources;
    v_id uuid;
BEGIN
    v_config := pg_catalog.jsonb_build_object(
        'relative_path', p_config -> 'relative_path',
        'node_id', p_config -> 'node_id',
        'recursive', p_config -> 'recursive',
        'include_globs', p_config -> 'include_globs',
        'exclude_globs', p_config -> 'exclude_globs'
    );
    IF p_config ? 'bin_layout' AND NULLIF(btrim(p_config ->> 'bin_layout'), '') IS NOT NULL THEN
        v_config := v_config || pg_catalog.jsonb_build_object('bin_layout', p_config -> 'bin_layout');
    END IF;
    v_idem_key := NULLIF(btrim(p_config ->> '_idempotency_key'), '');

    IF v_idem_key IS NOT NULL THEN
        PERFORM pg_catalog.pg_advisory_xact_lock(
            pg_catalog.hashtextextended('dataset_source_create:' || p_dataset_id::text || ':' || v_idem_key, 0)
        );
        SELECT s.* INTO v_existing
        FROM public.dataset_sources AS s
        JOIN public.datasets AS d ON d.id = s.dataset_id AND d.archived_at IS NULL
        JOIN yoao_identity_v1.read_actor_facts(p_actor_id) AS actor ON actor.is_active
        WHERE s.dataset_id = p_dataset_id
          AND s.create_idempotency_key = v_idem_key
          AND (actor.platform_role = 'super_admin' OR
               (actor.platform_role = 'project_admin' AND d.created_by = p_actor_id))
          AND yoao_assets_v1.dataset_location_visible(p_actor_id, s.location_id);
        IF FOUND THEN
            IF v_existing.location_id = p_location_id
               AND v_existing.name = p_name
               AND v_existing.ownership_mode = p_ownership_mode
               AND v_existing.cache_policy = p_cache_policy
               AND v_existing.config = v_config THEN
                RETURN v_existing.id;
            END IF;
            RAISE EXCEPTION USING ERRCODE = '23505', MESSAGE = 'dataset_source_idempotency_conflict';
        END IF;
    END IF;

    INSERT INTO public.dataset_sources (
        id, dataset_id, location_id, name, ownership_mode, cache_policy, config, create_idempotency_key
    )
    SELECT pg_catalog.gen_random_uuid(), d.id, l.id, p_name, p_ownership_mode,
           p_cache_policy, v_config, v_idem_key
    FROM public.datasets AS d
    CROSS JOIN public.storage_locations AS l
    JOIN yoao_identity_v1.read_actor_facts(p_actor_id) AS actor ON actor.is_active
    WHERE d.id = p_dataset_id AND d.archived_at IS NULL
      AND l.id = p_location_id AND l.enabled
      AND (l.kind IN ('filesystem', 'agent') OR
           (l.kind IN ('s3', 'sftp') AND l.connection_id IS NOT NULL))
      AND (actor.platform_role = 'super_admin' OR
           (actor.platform_role = 'project_admin' AND d.created_by = p_actor_id))
      AND yoao_assets_v1.dataset_location_visible(p_actor_id, p_location_id)
    RETURNING id INTO v_id;

    RETURN v_id;
END
$function$;
-- aap-statement-break
REVOKE ALL ON FUNCTION yoao_assets_v1.create_dataset_directory_source(uuid, uuid, uuid, text, text, text, jsonb) FROM PUBLIC;
-- aap-statement-break
CREATE OR REPLACE FUNCTION yoao_assets_v1.read_directory_reference_owner(p_item_id uuid)
RETURNS uuid
LANGUAGE sql STABLE STRICT SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $function$
    SELECT rev.accepted_by_id
    FROM public.dataset_source_revisions AS rev
    WHERE rev.dataset_item_id = p_item_id
    ORDER BY rev.acceptance_order DESC
    LIMIT 1
$function$;
-- aap-statement-break
REVOKE ALL ON FUNCTION yoao_assets_v1.read_directory_reference_owner(uuid) FROM PUBLIC;
-- aap-statement-break
CREATE OR REPLACE FUNCTION yoao_assets_v1.merge_dataset_item_metadata(p_item_id uuid, p_patch jsonb)
RETURNS boolean
LANGUAGE plpgsql VOLATILE STRICT SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $function$
BEGIN
    IF pg_catalog.jsonb_typeof(p_patch) IS DISTINCT FROM 'object' THEN
        RETURN false;
    END IF;
    UPDATE public.dataset_items
    SET metadata = coalesce(metadata, '{}'::jsonb) || p_patch,
        updated_at = pg_catalog.now()
    WHERE id = p_item_id;
    RETURN FOUND;
END
$function$;
-- aap-statement-break
REVOKE ALL ON FUNCTION yoao_assets_v1.merge_dataset_item_metadata(uuid, jsonb) FROM PUBLIC;
-- aap-statement-break
CREATE OR REPLACE FUNCTION yoao_assets_v1.apply_pointcloud_preparation(
    p_creation_operation_id uuid,
    p_snapshot jsonb,
    p_calibration_updates jsonb,
    p_frame_plan jsonb
)
RETURNS jsonb
LANGUAGE plpgsql
VOLATILE
PARALLEL UNSAFE
SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $function$
DECLARE
    v_receipt jsonb;
    v_scope jsonb;
    v_scope_data jsonb;
    v_dataset_id uuid;
    v_creator uuid;
    v_snapshot jsonb;
    v_digest text;
    v_update jsonb;
    v_source_id uuid;
    v_item_id uuid;
    v_source_item public.dataset_items%ROWTYPE;
    v_item public.dataset_items%ROWTYPE;
    v_calibration jsonb;
    v_scene jsonb;
    v_assignment jsonb;
    v_scene_id uuid;
    v_target_scene uuid;
    v_frame integer;
    v_calibrated integer := 0;
    v_created integer := 0;
    v_assigned integer := 0;
    v_result jsonb;
BEGIN
    IF p_creation_operation_id IS NULL
       OR jsonb_typeof(p_snapshot) IS DISTINCT FROM 'object'
       OR (p_snapshot - ARRAY['snapshot_digest']) IS DISTINCT FROM '{}'::jsonb
       OR jsonb_typeof(p_snapshot -> 'snapshot_digest') IS DISTINCT FROM 'string'
       OR (p_snapshot ->> 'snapshot_digest') !~ '^[0-9a-f]{64}$'
       OR jsonb_typeof(p_calibration_updates) IS DISTINCT FROM 'array'
       OR jsonb_typeof(p_frame_plan) IS DISTINCT FROM 'object'
       OR (p_frame_plan - ARRAY['scenes', 'assignments', 'created_scenes',
           'assigned_items', 'skipped_items', 'dry_run', 'notes']) IS DISTINCT FROM '{}'::jsonb
       OR jsonb_typeof(p_frame_plan -> 'scenes') IS DISTINCT FROM 'array'
       OR jsonb_typeof(p_frame_plan -> 'assignments') IS DISTINCT FROM 'array'
       OR jsonb_typeof(p_frame_plan -> 'notes') IS DISTINCT FROM 'array'
       OR jsonb_typeof(p_frame_plan -> 'dry_run') IS DISTINCT FROM 'boolean'
       OR (p_frame_plan ->> 'dry_run')::boolean IS DISTINCT FROM false
       OR jsonb_array_length(p_frame_plan -> 'scenes')
          <> COALESCE((p_frame_plan ->> 'created_scenes')::integer, -1)
       OR jsonb_array_length(p_frame_plan -> 'assignments')
          <> COALESCE((p_frame_plan ->> 'assigned_items')::integer, -1)
       OR COALESCE((p_frame_plan ->> 'skipped_items')::integer, -1) < 0
       OR EXISTS (SELECT 1 FROM jsonb_array_elements(p_frame_plan -> 'notes') AS note(value)
                  WHERE jsonb_typeof(value) IS DISTINCT FROM 'string')
       OR (SELECT count(DISTINCT value ->> 'dataset_item_id')
           FROM jsonb_array_elements(p_calibration_updates) AS update_entry(value))
          <> jsonb_array_length(p_calibration_updates) THEN
        RETURN yoao_assets_v1._spatial_failure('invalid_request');
    END IF;
    v_scope := yoao_labeling_v1.lock_spatial_preparation_scope(p_creation_operation_id);
    IF v_scope ->> 'schema' IS DISTINCT FROM 'aap-labeling-spatial-preparation/v1'
       OR jsonb_typeof(v_scope -> 'ok') IS DISTINCT FROM 'boolean' THEN
        RETURN yoao_assets_v1._spatial_failure('invalid_response');
    END IF;
    IF v_scope -> 'ok' IS DISTINCT FROM 'true'::jsonb THEN
        RETURN yoao_assets_v1._spatial_failure(CASE v_scope #>> '{error,code}'
            WHEN 'operation_missing' THEN 'operation_missing'
            WHEN 'operation_cancelled' THEN 'operation_cancelled'
            WHEN 'association_changed' THEN 'association_changed'
            WHEN 'job_cancelled' THEN 'operation_cancelled'
            WHEN 'job_not_active' THEN 'operation_cancelled'
            WHEN 'source_busy' THEN 'source_busy'
            WHEN 'dataset_busy' THEN 'dataset_busy'
            ELSE 'invalid_response' END);
    END IF;
    v_scope_data := v_scope -> 'data';
    v_dataset_id := (v_scope_data ->> 'dataset_id')::uuid;
    v_creator := NULLIF(v_scope_data ->> 'actor_id', '')::uuid;
    v_receipt := yoao_assets_v1._read_spatial_receipt(
        p_creation_operation_id, NULL, 'pointcloud.prepare',
        jsonb_build_object('creation_operation_id', p_creation_operation_id),
        jsonb_build_object('creation_operation_id', p_creation_operation_id)
    );
    IF v_receipt IS NOT NULL THEN RETURN v_receipt; END IF;
    BEGIN
        PERFORM item.id FROM public.dataset_items AS item
        WHERE item.dataset_id = v_dataset_id ORDER BY item.id FOR UPDATE NOWAIT;
    EXCEPTION WHEN lock_not_available OR serialization_failure OR deadlock_detected THEN
        RETURN yoao_assets_v1._spatial_failure('source_busy');
    END;
    v_snapshot := yoao_assets_v1._spatial_dataset_snapshot(v_dataset_id);
    IF v_snapshot -> 'ok' IS DISTINCT FROM 'true'::jsonb THEN RETURN v_snapshot; END IF;
    v_digest := v_snapshot #>> '{data,snapshot_digest}';
    IF v_digest IS DISTINCT FROM p_snapshot ->> 'snapshot_digest' THEN
        RETURN yoao_assets_v1._spatial_failure('source_changed');
    END IF;
    IF EXISTS (
        SELECT 1 FROM jsonb_array_elements(p_frame_plan -> 'scenes') AS planned(value)
        WHERE jsonb_typeof(value) IS DISTINCT FROM 'object'
           OR (value - ARRAY['id', 'name', 'source_format', 'source_metadata']) IS DISTINCT FROM '{}'::jsonb
           OR jsonb_typeof(value -> 'id') IS DISTINCT FROM 'string'
           OR jsonb_typeof(value -> 'name') IS DISTINCT FROM 'string'
           OR char_length(value ->> 'name') > 255
           OR NOT (value ? 'source_metadata')
           OR jsonb_typeof(value -> 'source_metadata') IS DISTINCT FROM 'object'
           OR (value -> 'source_format' IS NOT NULL AND value -> 'source_format' <> 'null'::jsonb
               AND (jsonb_typeof(value -> 'source_format') IS DISTINCT FROM 'string'
                    OR char_length(value ->> 'source_format') > 50))
    ) OR EXISTS (
        SELECT 1 FROM jsonb_array_elements(p_frame_plan -> 'assignments') AS planned(value)
        WHERE jsonb_typeof(value) IS DISTINCT FROM 'object'
           OR (value - ARRAY['item_id', 'scene_id', 'frame_index']) IS DISTINCT FROM '{}'::jsonb
           OR jsonb_typeof(value -> 'item_id') IS DISTINCT FROM 'string'
           OR jsonb_typeof(value -> 'scene_id') IS DISTINCT FROM 'string'
           OR (value ? 'frame_index' AND value -> 'frame_index' <> 'null'::jsonb
               AND ((value ->> 'frame_index')::numeric < 0
                    OR (value ->> 'frame_index')::numeric <> trunc((value ->> 'frame_index')::numeric)))
    ) OR (SELECT count(DISTINCT value ->> 'id')
          FROM jsonb_array_elements(p_frame_plan -> 'scenes') AS planned(value))
         <> jsonb_array_length(p_frame_plan -> 'scenes')
      OR (SELECT count(DISTINCT value ->> 'item_id')
          FROM jsonb_array_elements(p_frame_plan -> 'assignments') AS planned(value))
         <> jsonb_array_length(p_frame_plan -> 'assignments')
      OR EXISTS (
          SELECT 1 FROM jsonb_array_elements(p_frame_plan -> 'assignments') AS planned(value)
          WHERE (
              NOT EXISTS (
                  SELECT 1 FROM jsonb_array_elements(p_frame_plan -> 'scenes') AS planned_scene(scene)
                  WHERE planned_scene.scene ->> 'id' = planned.value ->> 'scene_id'
              )
              AND NOT EXISTS (
                  SELECT 1 FROM public.scenes AS existing_scene
                  WHERE existing_scene.id = (planned.value ->> 'scene_id')::uuid
                    AND existing_scene.dataset_id = v_dataset_id
              )
          ) OR NOT EXISTS (
              SELECT 1 FROM public.dataset_items AS item
              WHERE item.id = (planned.value ->> 'item_id')::uuid
                AND item.dataset_id = v_dataset_id
          )
      ) THEN
        RETURN yoao_assets_v1._spatial_failure('invalid_request');
    END IF;
    FOR v_update IN SELECT value FROM jsonb_array_elements(p_calibration_updates)
    LOOP
        IF jsonb_typeof(v_update) IS DISTINCT FROM 'object'
           OR (v_update - ARRAY['dataset_item_id', 'source_item_id', 'source_snapshot',
                'source_etag', 'source_size', 'calibration']) IS DISTINCT FROM '{}'::jsonb
           OR jsonb_typeof(v_update -> 'source_snapshot') IS DISTINCT FROM 'object'
           OR jsonb_typeof(v_update -> 'source_etag') IS DISTINCT FROM 'string'
           OR jsonb_typeof(v_update -> 'source_size') IS DISTINCT FROM 'number'
           OR (v_update ->> 'source_size')::numeric < 0
           OR (v_update ->> 'source_size')::numeric <> trunc((v_update ->> 'source_size')::numeric)
           OR NOT yoao_assets_v1._spatial_calibration_valid(v_update -> 'calibration') THEN
            RETURN yoao_assets_v1._spatial_failure('invalid_request');
        END IF;
        v_source_id := (v_update ->> 'source_item_id')::uuid;
        v_item_id := (v_update ->> 'dataset_item_id')::uuid;
        SELECT item.* INTO v_source_item FROM public.dataset_items AS item
        WHERE item.id = v_source_id AND item.dataset_id = v_dataset_id;
        IF NOT FOUND OR (v_source_item.file_size IS NOT NULL
            AND v_source_item.file_size IS DISTINCT FROM (v_update ->> 'source_size')::bigint)
           OR yoao_assets_v1._spatial_item_source_snapshot(v_source_id)
              IS DISTINCT FROM v_update -> 'source_snapshot' THEN
            RETURN yoao_assets_v1._spatial_failure('source_changed');
        END IF;
        SELECT item.* INTO v_item FROM public.dataset_items AS item
        WHERE item.id = v_item_id AND item.dataset_id = v_dataset_id;
        IF NOT FOUND THEN RETURN yoao_assets_v1._spatial_failure('camera_dataset_item_missing'); END IF;
        IF EXISTS (SELECT 1 FROM public.sensor_calibration_revisions AS revision
                   WHERE revision.dataset_item_id = v_item_id) THEN
            RETURN yoao_assets_v1._spatial_failure('calibration_revision_conflict');
        END IF;
    END LOOP;
    FOR v_update IN SELECT value FROM jsonb_array_elements(p_calibration_updates)
    LOOP
        v_item_id := (v_update ->> 'dataset_item_id')::uuid;
        v_calibration := v_update -> 'calibration';
        UPDATE public.dataset_items AS item SET
            metadata = COALESCE(item.metadata, '{}'::jsonb)
                || jsonb_build_object('calibration', jsonb_strip_nulls(v_calibration)),
            updated_at = now()
        WHERE item.id = v_item_id AND item.dataset_id = v_dataset_id;
        v_calibrated := v_calibrated + 1;
    END LOOP;
    FOR v_scene IN SELECT value FROM jsonb_array_elements(p_frame_plan -> 'scenes')
    LOOP
        INSERT INTO public.scenes (
            id, display_id, dataset_id, name, source_format, source_metadata, created_by
        ) VALUES (
            (v_scene ->> 'id')::uuid, 'SCN-' || nextval('public.display_seq_scenes')::text,
            v_dataset_id, v_scene ->> 'name', NULLIF(v_scene ->> 'source_format', 'null'),
            v_scene -> 'source_metadata', v_creator
        );
        v_created := v_created + 1;
    END LOOP;
    FOR v_assignment IN SELECT value FROM jsonb_array_elements(p_frame_plan -> 'assignments')
    LOOP
        v_item_id := (v_assignment ->> 'item_id')::uuid;
        v_target_scene := (v_assignment ->> 'scene_id')::uuid;
        v_frame := CASE WHEN v_assignment -> 'frame_index' IS NULL
                              OR v_assignment -> 'frame_index' = 'null'::jsonb
                        THEN NULL ELSE (v_assignment ->> 'frame_index')::integer END;
        UPDATE public.dataset_items SET scene_id = v_target_scene,
            frame_index = v_frame, updated_at = now() WHERE id = v_item_id;
        v_assigned := v_assigned + 1;
    END LOOP;
    v_result := yoao_assets_v1._spatial_success(jsonb_build_object(
        'creation_operation_id', p_creation_operation_id,
        'dataset_id', v_dataset_id, 'calibrated_items', v_calibrated,
        'created_scenes', v_created, 'assigned_items', v_assigned
    ));
    RETURN yoao_assets_v1._write_spatial_receipt(
        p_creation_operation_id, NULL, 'pointcloud.prepare',
        jsonb_build_object('creation_operation_id', p_creation_operation_id),
        jsonb_build_object('creation_operation_id', p_creation_operation_id), v_result
    );
EXCEPTION WHEN unique_violation THEN
    RETURN yoao_assets_v1._spatial_failure('scene_conflict');
WHEN lock_not_available OR serialization_failure OR deadlock_detected THEN
    RETURN yoao_assets_v1._spatial_failure('source_busy');
WHEN invalid_text_representation OR numeric_value_out_of_range THEN
    RETURN yoao_assets_v1._spatial_failure('invalid_request');
END;
$function$;
-- aap-statement-break
REVOKE ALL ON FUNCTION yoao_assets_v1.apply_pointcloud_preparation(uuid, jsonb, jsonb, jsonb) FROM PUBLIC;
