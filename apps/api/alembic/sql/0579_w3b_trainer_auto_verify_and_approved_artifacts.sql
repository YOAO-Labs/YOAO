ALTER TABLE yoao_learning_v1.trainer_plugins
    ADD COLUMN IF NOT EXISTS approved_artifact jsonb
    CHECK (
        approved_artifact IS NULL
        OR pg_catalog.jsonb_typeof(approved_artifact) = 'object'
    );
-- aap-statement-break

ALTER TABLE yoao_learning_v1.trainer_trial_jobs
    ADD COLUMN IF NOT EXISTS artifact_identity jsonb
    CHECK (
        artifact_identity IS NULL
        OR pg_catalog.jsonb_typeof(artifact_identity) = 'object'
    );
-- aap-statement-break

CREATE OR REPLACE FUNCTION yoao_learning_v1._trainer_plugin_projection(
    p_row yoao_learning_v1.trainer_plugins
) RETURNS jsonb
LANGUAGE sql
IMMUTABLE
SET search_path = pg_catalog, pg_temp
AS $$
    SELECT pg_catalog.jsonb_build_object(
        'id', p_row.id,
        'plugin_id', p_row.plugin_id,
        'version', p_row.version,
        'extension_point', 'trainer',
        'framework_id', p_row.framework_id,
        'display_name', p_row.display_name,
        'description', p_row.description,
        'homepage', p_row.homepage,
        'publisher', p_row.publisher,
        'license', p_row.license,
        'source_tier', p_row.source_tier,
        'execution_mode', p_row.execution_mode,
        'status', p_row.status,
        'revision', p_row.revision,
        'protocol_version', p_row.protocol_version,
        'artifact', p_row.artifact,
        'approved_artifact', p_row.approved_artifact,
        'entrypoint', p_row.entrypoint,
        'resource', p_row.resource,
        'capabilities', p_row.capabilities,
        'manifest', p_row.manifest,
        'capabilities_snapshot', p_row.capabilities_snapshot,
        'capabilities_digest', p_row.capabilities_digest,
        'qualification_report_sha256', p_row.qualification_report_sha256,
        'qualification_report', p_row.qualification_report,
        'qualified_at', p_row.qualified_at,
        'enabled_at', p_row.enabled_at,
        'disabled_at', p_row.disabled_at,
        'retired_at', p_row.retired_at,
        'created_at', p_row.created_at,
        'updated_at', p_row.updated_at
    );
$$;
-- aap-statement-break

CREATE OR REPLACE FUNCTION yoao_learning_v1._trainer_plugin_candidate_projection(
    p_row yoao_learning_v1.trainer_plugins
) RETURNS jsonb
LANGUAGE sql
IMMUTABLE
SET search_path = pg_catalog, pg_temp
AS $$
    SELECT pg_catalog.jsonb_build_object(
        'id', p_row.id,
        'plugin_id', p_row.plugin_id,
        'version', COALESCE(p_row.candidate_payload->'registration'->>'version', p_row.version),
        'extension_point', 'trainer',
        'framework_id', COALESCE(p_row.candidate_payload->'registration'->>'framework_id', p_row.framework_id),
        'display_name', COALESCE(p_row.candidate_payload->'registration'->>'display_name', p_row.display_name),
        'description', CASE
            WHEN p_row.candidate_payload->'registration' ? 'description'
                 AND pg_catalog.jsonb_typeof(p_row.candidate_payload->'registration'->'description') <> 'null'
            THEN p_row.candidate_payload->'registration'->>'description'
            ELSE NULL
        END,
        'homepage', CASE
            WHEN p_row.candidate_payload->'registration' ? 'homepage'
                 AND pg_catalog.jsonb_typeof(p_row.candidate_payload->'registration'->'homepage') <> 'null'
            THEN p_row.candidate_payload->'registration'->>'homepage'
            ELSE NULL
        END,
        'publisher', CASE
            WHEN p_row.candidate_payload->'registration' ? 'publisher'
                 AND pg_catalog.jsonb_typeof(p_row.candidate_payload->'registration'->'publisher') <> 'null'
            THEN p_row.candidate_payload->'registration'->>'publisher'
            ELSE NULL
        END,
        'license', CASE
            WHEN p_row.candidate_payload->'registration' ? 'license'
                 AND pg_catalog.jsonb_typeof(p_row.candidate_payload->'registration'->'license') <> 'null'
            THEN p_row.candidate_payload->'registration'->>'license'
            ELSE NULL
        END,
        'source_tier', COALESCE(p_row.candidate_payload->'registration'->>'source_tier', p_row.source_tier),
        'execution_mode', COALESCE(p_row.candidate_payload->'registration'->>'execution_mode', p_row.execution_mode),
        'status', COALESCE(p_row.candidate_payload->>'status', 'registered'),
        'revision', p_row.revision,
        'protocol_version', COALESCE(p_row.candidate_payload->'registration'->>'protocol_version', p_row.protocol_version),
        'artifact', CASE
            WHEN p_row.candidate_payload->'registration' ? 'artifact'
                 AND pg_catalog.jsonb_typeof(p_row.candidate_payload->'registration'->'artifact') <> 'null'
            THEN p_row.candidate_payload->'registration'->>'artifact'
            ELSE NULL
        END,
        'approved_artifact', CASE
            WHEN p_row.candidate_payload->'registration' ? 'approved_artifact'
                 AND pg_catalog.jsonb_typeof(p_row.candidate_payload->'registration'->'approved_artifact') = 'object'
            THEN p_row.candidate_payload->'registration'->'approved_artifact'
            ELSE NULL
        END,
        'entrypoint', COALESCE(p_row.candidate_payload->'registration'->'entrypoint', p_row.entrypoint),
        'resource', COALESCE(p_row.candidate_payload->'registration'->'resource', '{}'::jsonb),
        'capabilities', COALESCE(p_row.candidate_payload->'registration'->'capabilities', p_row.capabilities),
        'manifest', COALESCE(p_row.candidate_payload->'registration'->'manifest', p_row.manifest),
        'capabilities_snapshot', COALESCE(p_row.candidate_payload->'registration'->'capabilities_snapshot', p_row.capabilities_snapshot),
        'capabilities_digest', COALESCE(p_row.candidate_payload->'registration'->>'capabilities_digest', p_row.capabilities_digest),
        'qualification_report_sha256', CASE
            WHEN p_row.candidate_payload ? 'qualification_report_sha256'
                 AND pg_catalog.jsonb_typeof(p_row.candidate_payload->'qualification_report_sha256') <> 'null'
            THEN p_row.candidate_payload->>'qualification_report_sha256'
            ELSE NULL
        END,
        'qualification_report', CASE
            WHEN p_row.candidate_payload ? 'qualification_report'
                 AND pg_catalog.jsonb_typeof(p_row.candidate_payload->'qualification_report') = 'object'
            THEN p_row.candidate_payload->'qualification_report'
            ELSE NULL
        END,
        'qualified_at', CASE
            WHEN p_row.candidate_payload ? 'qualified_at'
                 AND pg_catalog.jsonb_typeof(p_row.candidate_payload->'qualified_at') = 'string'
            THEN (p_row.candidate_payload->>'qualified_at')::timestamptz
            ELSE NULL
        END,
        'enabled_at', p_row.enabled_at,
        'disabled_at', p_row.disabled_at,
        'retired_at', p_row.retired_at,
        'created_at', p_row.created_at,
        'updated_at', p_row.updated_at
    );
$$;
-- aap-statement-break

CREATE OR REPLACE FUNCTION yoao_learning_v1.register_trainer_plugin(
    p_input jsonb
) RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
    v_plugin_id text := p_input->>'plugin_id';
    v_framework_id text := p_input->>'framework_id';
    v_approved_artifact jsonb := CASE
        WHEN p_input ? 'approved_artifact'
             AND pg_catalog.jsonb_typeof(p_input->'approved_artifact') = 'object'
        THEN p_input->'approved_artifact'
        ELSE NULL
    END;
    v_existing yoao_learning_v1.trainer_plugins%ROWTYPE;
    v_row yoao_learning_v1.trainer_plugins%ROWTYPE;
    v_now timestamptz := pg_catalog.now();
BEGIN
    IF v_plugin_id IS NULL OR v_plugin_id = '' THEN
        RAISE EXCEPTION 'plugin_id is required' USING ERRCODE = '22023';
    END IF;

    SELECT * INTO v_existing
    FROM yoao_learning_v1.trainer_plugins
    WHERE plugin_id = v_plugin_id
    FOR UPDATE;

    IF NOT FOUND THEN
        INSERT INTO yoao_learning_v1.trainer_plugins (
            plugin_id,
            version,
            framework_id,
            display_name,
            description,
            homepage,
            publisher,
            license,
            source_tier,
            execution_mode,
            status,
            revision,
            protocol_version,
            artifact,
            approved_artifact,
            entrypoint,
            resource,
            capabilities,
            manifest,
            capabilities_snapshot,
            capabilities_digest,
            candidate_payload
        ) VALUES (
            v_plugin_id,
            p_input->>'version',
            v_framework_id,
            p_input->>'display_name',
            CASE
                WHEN p_input ? 'description' AND pg_catalog.jsonb_typeof(p_input->'description') <> 'null'
                THEN p_input->>'description'
                ELSE NULL
            END,
            CASE
                WHEN p_input ? 'homepage' AND pg_catalog.jsonb_typeof(p_input->'homepage') <> 'null'
                THEN p_input->>'homepage'
                ELSE NULL
            END,
            CASE
                WHEN p_input ? 'publisher' AND pg_catalog.jsonb_typeof(p_input->'publisher') <> 'null'
                THEN p_input->>'publisher'
                ELSE NULL
            END,
            CASE
                WHEN p_input ? 'license' AND pg_catalog.jsonb_typeof(p_input->'license') <> 'null'
                THEN p_input->>'license'
                ELSE NULL
            END,
            COALESCE(p_input->>'source_tier', 'third_party'),
            COALESCE(p_input->>'execution_mode', 'container'),
            'registered',
            1,
            p_input->>'protocol_version',
            CASE
                WHEN p_input ? 'artifact' AND pg_catalog.jsonb_typeof(p_input->'artifact') <> 'null'
                THEN p_input->>'artifact'
                ELSE NULL
            END,
            v_approved_artifact,
            p_input->'entrypoint',
            COALESCE(p_input->'resource', '{}'::jsonb),
            p_input->'capabilities',
            p_input->'manifest',
            p_input->'capabilities_snapshot',
            p_input->>'capabilities_digest',
            NULL
        )
        RETURNING * INTO v_row;

        RETURN yoao_learning_v1._trainer_plugin_projection(v_row);
    END IF;

    IF v_existing.status = 'enabled' THEN
        IF v_framework_id IS DISTINCT FROM v_existing.framework_id THEN
            RAISE EXCEPTION 'trainer_plugin_framework_conflict' USING ERRCODE = '23505';
        END IF;
        UPDATE yoao_learning_v1.trainer_plugins
        SET
            revision = v_existing.revision + 1,
            candidate_payload = pg_catalog.jsonb_build_object(
                'status', 'registered',
                'registration', p_input,
                'qualification_report_sha256', NULL,
                'qualification_report', NULL,
                'qualified_at', NULL,
                'staged_at', v_now
            ),
            updated_at = v_now
        WHERE id = v_existing.id
        RETURNING * INTO v_row;

        RETURN yoao_learning_v1._trainer_plugin_candidate_projection(v_row);
    END IF;

    UPDATE yoao_learning_v1.trainer_plugins
    SET
        version = p_input->>'version',
        framework_id = v_framework_id,
        display_name = p_input->>'display_name',
        description = CASE
            WHEN p_input ? 'description' AND pg_catalog.jsonb_typeof(p_input->'description') <> 'null'
            THEN p_input->>'description'
            ELSE NULL
        END,
        homepage = CASE
            WHEN p_input ? 'homepage' AND pg_catalog.jsonb_typeof(p_input->'homepage') <> 'null'
            THEN p_input->>'homepage'
            ELSE NULL
        END,
        publisher = CASE
            WHEN p_input ? 'publisher' AND pg_catalog.jsonb_typeof(p_input->'publisher') <> 'null'
            THEN p_input->>'publisher'
            ELSE NULL
        END,
        license = CASE
            WHEN p_input ? 'license' AND pg_catalog.jsonb_typeof(p_input->'license') <> 'null'
            THEN p_input->>'license'
            ELSE NULL
        END,
        source_tier = COALESCE(p_input->>'source_tier', 'third_party'),
        execution_mode = COALESCE(p_input->>'execution_mode', 'container'),
        status = 'registered',
        revision = v_existing.revision + 1,
        protocol_version = p_input->>'protocol_version',
        artifact = CASE
            WHEN p_input ? 'artifact' AND pg_catalog.jsonb_typeof(p_input->'artifact') <> 'null'
            THEN p_input->>'artifact'
            ELSE NULL
        END,
        approved_artifact = v_approved_artifact,
        entrypoint = p_input->'entrypoint',
        resource = COALESCE(p_input->'resource', '{}'::jsonb),
        capabilities = p_input->'capabilities',
        manifest = p_input->'manifest',
        capabilities_snapshot = p_input->'capabilities_snapshot',
        capabilities_digest = p_input->>'capabilities_digest',
        qualification_report_sha256 = NULL,
        qualification_report = NULL,
        qualified_at = NULL,
        retired_at = NULL,
        candidate_payload = NULL,
        updated_at = v_now
    WHERE id = v_existing.id
    RETURNING * INTO v_row;

    RETURN yoao_learning_v1._trainer_plugin_projection(v_row);
END;
$$;
-- aap-statement-break

CREATE OR REPLACE FUNCTION yoao_learning_v1.transition_trainer_plugin(
    p_input jsonb
) RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
    v_plugin_id text := p_input->>'plugin_id';
    v_expected_revision integer := (p_input->>'expected_revision')::integer;
    v_target_status text := p_input->>'target_status';
    v_row yoao_learning_v1.trainer_plugins%ROWTYPE;
    v_cand jsonb;
    v_reg jsonb;
    v_cand_sha text;
    v_cand_rep jsonb;
    v_now timestamptz := pg_catalog.now();
BEGIN
    SELECT * INTO v_row
    FROM yoao_learning_v1.trainer_plugins
    WHERE plugin_id = v_plugin_id
    FOR UPDATE;
    IF NOT FOUND THEN
        RAISE EXCEPTION 'trainer_plugin_not_found' USING ERRCODE = 'P0002';
    END IF;
    IF v_expected_revision IS NULL THEN
        RAISE EXCEPTION 'expected_revision is required' USING ERRCODE = '22023';
    END IF;
    IF v_row.revision <> v_expected_revision THEN
        RAISE EXCEPTION 'trainer_plugin_revision_conflict' USING ERRCODE = '40001';
    END IF;
    IF v_row.status = 'retired' THEN
        RAISE EXCEPTION 'trainer_plugin_already_retired' USING ERRCODE = '22023';
    END IF;
    IF v_target_status IS NULL OR v_target_status NOT IN ('enabled', 'disabled', 'retired') THEN
        RAISE EXCEPTION 'invalid_target_status' USING ERRCODE = '22023';
    END IF;

    IF v_target_status = 'enabled'
       AND v_row.status = 'enabled'
       AND v_row.candidate_payload IS NOT NULL
    THEN
        v_cand := v_row.candidate_payload;
        v_reg := v_cand->'registration';
        v_cand_sha := v_cand->>'qualification_report_sha256';
        v_cand_rep := v_cand->'qualification_report';
        IF COALESCE(v_cand->>'status', '') <> 'qualified'
           OR v_cand_sha IS NULL
           OR v_cand_sha !~ '^[0-9a-f]{64}$'
           OR v_cand_rep IS NULL
           OR pg_catalog.jsonb_typeof(v_cand_rep) <> 'object'
           OR COALESCE(v_cand_rep->>'passed', '') <> 'true'
        THEN
            RAISE EXCEPTION 'trainer_plugin_not_qualified' USING ERRCODE = '22023';
        END IF;

        UPDATE yoao_learning_v1.trainer_plugins
        SET
            status = 'disabled',
            revision = revision + 1,
            disabled_at = v_now,
            updated_at = v_now
        WHERE framework_id = COALESCE(v_reg->>'framework_id', v_row.framework_id)
          AND status = 'enabled'
          AND id <> v_row.id;

        UPDATE yoao_learning_v1.trainer_plugins
        SET
            version = v_reg->>'version',
            framework_id = v_reg->>'framework_id',
            display_name = v_reg->>'display_name',
            description = CASE
                WHEN v_reg ? 'description' AND pg_catalog.jsonb_typeof(v_reg->'description') <> 'null'
                THEN v_reg->>'description'
                ELSE NULL
            END,
            homepage = CASE
                WHEN v_reg ? 'homepage' AND pg_catalog.jsonb_typeof(v_reg->'homepage') <> 'null'
                THEN v_reg->>'homepage'
                ELSE NULL
            END,
            publisher = CASE
                WHEN v_reg ? 'publisher' AND pg_catalog.jsonb_typeof(v_reg->'publisher') <> 'null'
                THEN v_reg->>'publisher'
                ELSE NULL
            END,
            license = CASE
                WHEN v_reg ? 'license' AND pg_catalog.jsonb_typeof(v_reg->'license') <> 'null'
                THEN v_reg->>'license'
                ELSE NULL
            END,
            source_tier = COALESCE(v_reg->>'source_tier', 'third_party'),
            execution_mode = COALESCE(v_reg->>'execution_mode', 'container'),
            status = 'enabled',
            revision = v_row.revision + 1,
            protocol_version = v_reg->>'protocol_version',
            artifact = CASE
                WHEN v_reg ? 'artifact' AND pg_catalog.jsonb_typeof(v_reg->'artifact') <> 'null'
                THEN v_reg->>'artifact'
                ELSE NULL
            END,
            approved_artifact = CASE
                WHEN v_reg ? 'approved_artifact'
                     AND pg_catalog.jsonb_typeof(v_reg->'approved_artifact') = 'object'
                THEN v_reg->'approved_artifact'
                ELSE NULL
            END,
            entrypoint = v_reg->'entrypoint',
            resource = COALESCE(v_reg->'resource', '{}'::jsonb),
            capabilities = v_reg->'capabilities',
            manifest = v_reg->'manifest',
            capabilities_snapshot = v_reg->'capabilities_snapshot',
            capabilities_digest = v_reg->>'capabilities_digest',
            qualification_report_sha256 = v_cand_sha,
            qualification_report = v_cand_rep,
            qualified_at = COALESCE((v_cand->>'qualified_at')::timestamptz, v_now),
            enabled_at = v_now,
            disabled_at = NULL,
            candidate_payload = NULL,
            updated_at = v_now
        WHERE id = v_row.id
        RETURNING * INTO v_row;

        RETURN yoao_learning_v1._trainer_plugin_projection(v_row);
    END IF;

    IF v_row.status = 'registered' AND v_target_status <> 'retired' THEN
        RAISE EXCEPTION 'trainer_plugin_not_qualified' USING ERRCODE = '22023';
    END IF;
    IF v_row.status = 'qualified' AND v_target_status NOT IN ('enabled', 'retired') THEN
        RAISE EXCEPTION 'trainer_plugin_invalid_transition' USING ERRCODE = '22023';
    END IF;
    IF v_row.status = 'enabled' AND v_target_status NOT IN ('disabled', 'retired') THEN
        RAISE EXCEPTION 'trainer_plugin_invalid_transition' USING ERRCODE = '22023';
    END IF;
    IF v_row.status = 'disabled' AND v_target_status NOT IN ('enabled', 'retired') THEN
        RAISE EXCEPTION 'trainer_plugin_invalid_transition' USING ERRCODE = '22023';
    END IF;
    IF v_target_status = 'enabled' THEN
        IF v_row.qualification_report_sha256 IS NULL
           OR v_row.qualification_report IS NULL
           OR COALESCE(v_row.qualification_report->>'passed', '') <> 'true'
           OR COALESCE(v_row.qualification_report->>'plugin_id', '') <> v_row.plugin_id
           OR COALESCE(v_row.qualification_report->>'version', '') <> v_row.version
           OR COALESCE(v_row.qualification_report->>'execution_mode', '') <> v_row.execution_mode
           OR COALESCE(v_row.qualification_report->>'capabilities_digest', '') <> v_row.capabilities_digest
           OR (
               v_row.execution_mode = 'container'
               AND COALESCE(v_row.qualification_report->>'artifact', '') <> COALESCE(v_row.artifact, '')
           )
        THEN
            RAISE EXCEPTION 'trainer_plugin_not_qualified' USING ERRCODE = '22023';
        END IF;

        UPDATE yoao_learning_v1.trainer_plugins
        SET
            status = 'disabled',
            revision = revision + 1,
            disabled_at = v_now,
            updated_at = v_now
        WHERE framework_id = v_row.framework_id
          AND status = 'enabled'
          AND id <> v_row.id;
    END IF;

    UPDATE yoao_learning_v1.trainer_plugins
    SET
        status = v_target_status,
        revision = v_row.revision + 1,
        enabled_at = CASE
            WHEN v_target_status = 'enabled' THEN v_now
            ELSE v_row.enabled_at
        END,
        disabled_at = CASE
            WHEN v_target_status = 'disabled' THEN v_now
            WHEN v_target_status = 'enabled' THEN NULL
            ELSE v_row.disabled_at
        END,
        retired_at = CASE
            WHEN v_target_status = 'retired' THEN v_now
            ELSE v_row.retired_at
        END,
        candidate_payload = CASE
            WHEN v_target_status IN ('disabled', 'retired') THEN NULL
            ELSE v_row.candidate_payload
        END,
        updated_at = v_now
    WHERE id = v_row.id
    RETURNING * INTO v_row;

    RETURN yoao_learning_v1._trainer_plugin_projection(v_row);
END;
$$;
-- aap-statement-break

CREATE OR REPLACE FUNCTION yoao_learning_v1._trainer_trial_job_projection(
    p_row yoao_learning_v1.trainer_trial_jobs
) RETURNS jsonb
LANGUAGE sql
IMMUTABLE
SET search_path = pg_catalog, pg_temp
AS $$
    SELECT pg_catalog.jsonb_build_object(
        'id', p_row.id,
        'plugin_id', p_row.plugin_id,
        'execution_mode', p_row.execution_mode,
        'artifact', p_row.artifact,
        'package_path', p_row.package_path,
        'artifact_identity', p_row.artifact_identity,
        'source_tier', p_row.source_tier,
        'security_profile', p_row.security_profile,
        'auto_enable', p_row.auto_enable,
        'target_resource_id', p_row.target_resource_id,
        'manifest', p_row.manifest,
        'capabilities_snapshot', p_row.capabilities_snapshot,
        'status', p_row.status,
        'phase', p_row.phase,
        'cancel_requested', p_row.cancel_requested,
        'resource_id', p_row.resource_id,
        'executor_id', p_row.executor_id,
        'exit_code', p_row.exit_code,
        'logs', p_row.logs,
        'trial_evidence', p_row.trial_evidence,
        'qualification_report', p_row.qualification_report,
        'qualification_report_sha256', p_row.qualification_report_sha256,
        'result_plugin', p_row.result_plugin,
        'error_code', p_row.error_code,
        'error_message', p_row.error_message,
        'trial_published', false,
        'heartbeat_at', p_row.heartbeat_at,
        'started_at', p_row.started_at,
        'completed_at', p_row.completed_at,
        'created_at', p_row.created_at,
        'updated_at', p_row.updated_at
    );
$$;
-- aap-statement-break

CREATE OR REPLACE FUNCTION yoao_learning_v1.enqueue_trainer_trial_job(
    p_input jsonb
) RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $function$
DECLARE
    v_mode text := COALESCE(p_input->>'execution_mode', 'container');
    v_plugin_id text := NULLIF(pg_catalog.btrim(COALESCE(p_input->>'plugin_id', '')), '');
    v_artifact text := NULLIF(pg_catalog.btrim(COALESCE(p_input->>'artifact', '')), '');
    v_package_path text := NULLIF(pg_catalog.btrim(COALESCE(p_input->>'package_path', '')), '');
    v_target_res text := NULLIF(pg_catalog.btrim(COALESCE(p_input->>'target_resource_id', '')), '');
    v_identity jsonb := CASE
        WHEN p_input ? 'artifact_identity'
             AND pg_catalog.jsonb_typeof(p_input->'artifact_identity') = 'object'
        THEN p_input->'artifact_identity'
        ELSE NULL
    END;
    v_digest text := NULLIF(pg_catalog.btrim(COALESCE(v_identity->>'package_digest', '')), '');
    v_row yoao_learning_v1.trainer_trial_jobs%ROWTYPE;
BEGIN
    SELECT * INTO v_row
    FROM yoao_learning_v1.trainer_trial_jobs
    WHERE status IN ('queued', 'running')
      AND NOT cancel_requested
      AND execution_mode = v_mode
      AND COALESCE(plugin_id, '') = COALESCE(v_plugin_id, '')
      AND COALESCE(artifact, '') = COALESCE(v_artifact, '')
      AND COALESCE(package_path, '') = COALESCE(v_package_path, '')
      AND COALESCE(target_resource_id, '') = COALESCE(v_target_res, '')
      AND COALESCE(artifact_identity->>'package_digest', '') = COALESCE(v_digest, '')
    ORDER BY created_at DESC
    LIMIT 1
    FOR UPDATE;

    IF FOUND THEN
        RETURN yoao_learning_v1._trainer_trial_job_projection(v_row);
    END IF;

    INSERT INTO yoao_learning_v1.trainer_trial_jobs (
        plugin_id,
        execution_mode,
        artifact,
        package_path,
        artifact_identity,
        source_tier,
        security_profile,
        auto_enable,
        target_resource_id,
        manifest,
        capabilities_snapshot,
        requested_by_id
    ) VALUES (
        v_plugin_id,
        v_mode,
        v_artifact,
        v_package_path,
        v_identity,
        COALESCE(p_input->>'source_tier', 'third_party'),
        COALESCE(p_input->>'security_profile', 'default'),
        COALESCE((p_input->>'auto_enable')::boolean, false),
        v_target_res,
        CASE
            WHEN p_input ? 'manifest' AND pg_catalog.jsonb_typeof(p_input->'manifest') = 'object'
            THEN p_input->'manifest'
            ELSE NULL
        END,
        CASE
            WHEN p_input ? 'capabilities_snapshot'
                 AND pg_catalog.jsonb_typeof(p_input->'capabilities_snapshot') = 'object'
            THEN p_input->'capabilities_snapshot'
            ELSE NULL
        END,
        CASE
            WHEN p_input ? 'requested_by_id'
                 AND pg_catalog.jsonb_typeof(p_input->'requested_by_id') = 'string'
            THEN (p_input->>'requested_by_id')::uuid
            ELSE NULL
        END
    )
    RETURNING * INTO v_row;

    RETURN yoao_learning_v1._trainer_trial_job_projection(v_row);
END;
$function$;
-- aap-statement-break

CREATE OR REPLACE FUNCTION yoao_learning_v1.claim_trainer_trial_job(
    p_input jsonb
) RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
    v_resource_id text := p_input->>'resource_id';
    v_node_id text := NULLIF(pg_catalog.btrim(COALESCE(p_input->>'node_id', '')), '');
    v_executor_id text := p_input->>'executor_id';
    v_boot_id uuid := (p_input->>'boot_id')::uuid;
    v_claim_id uuid := (p_input->>'claim_id')::uuid;
    v_token_sha text := p_input->>'lease_token_sha256';
    v_recover_only boolean := COALESCE((p_input->>'recover_only')::boolean, false);
    v_modes jsonb := COALESCE(p_input->'execution_modes', '[]'::jsonb);
    v_discovered jsonb := COALESCE(p_input->'discovered_local_plugins', '[]'::jsonb);
    v_row yoao_learning_v1.trainer_trial_jobs%ROWTYPE;
    v_now timestamptz := pg_catalog.now();
BEGIN
    SELECT * INTO v_row
    FROM yoao_learning_v1.trainer_trial_jobs
    WHERE resource_id = v_resource_id
      AND status = 'running'
    ORDER BY started_at ASC
    LIMIT 1
    FOR UPDATE;

    IF FOUND THEN
        IF v_row.executor_id = v_executor_id
           AND v_row.boot_id = v_boot_id
           AND v_row.claim_id = v_claim_id
        THEN
            RETURN pg_catalog.jsonb_build_object(
                'busy', false,
                'replayed', true,
                'job', yoao_learning_v1._trainer_trial_job_projection(v_row)
            );
        END IF;
        RETURN pg_catalog.jsonb_build_object('busy', true, 'replayed', false, 'job', NULL);
    END IF;

    IF v_recover_only THEN
        RETURN pg_catalog.jsonb_build_object('busy', false, 'replayed', false, 'job', NULL);
    END IF;

    SELECT * INTO v_row
    FROM yoao_learning_v1.trainer_trial_jobs t
    WHERE t.status = 'queued'
      AND NOT t.cancel_requested
      AND (t.target_resource_id IS NULL OR t.target_resource_id = v_resource_id)
      AND v_modes ? t.execution_mode
      AND (
          t.execution_mode <> 'local_process'
          OR (
              t.artifact_identity IS NOT NULL
              AND (
                  COALESCE(t.artifact_identity->>'node_id', '') = ''
                  OR v_node_id IS NULL
                  OR t.artifact_identity->>'node_id' = v_node_id
              )
              AND EXISTS (
                  SELECT 1
                  FROM pg_catalog.jsonb_array_elements(v_discovered) AS d(item)
                  WHERE d.item->>'plugin_id' = COALESCE(t.plugin_id, t.artifact_identity->>'plugin_id')
                    AND d.item->>'package_digest' = t.artifact_identity->>'package_digest'
                    AND d.item->>'entrypoint_sha256' = t.artifact_identity->>'entrypoint_sha256'
                    AND d.item->>'manifest_sha256' = t.artifact_identity->>'manifest_sha256'
                    AND COALESCE(d.item->>'lockfile_sha256', '') = COALESCE(t.artifact_identity->>'lockfile_sha256', '')
              )
          )
      )
    ORDER BY t.created_at ASC, t.id ASC
    LIMIT 1
    FOR UPDATE SKIP LOCKED;

    IF NOT FOUND THEN
        RETURN pg_catalog.jsonb_build_object('busy', false, 'replayed', false, 'job', NULL);
    END IF;

    UPDATE yoao_learning_v1.trainer_trial_jobs
    SET
        status = 'running',
        phase = 'preparing',
        resource_id = v_resource_id,
        executor_id = v_executor_id,
        boot_id = v_boot_id,
        claim_id = v_claim_id,
        lease_token_sha256 = v_token_sha,
        started_at = v_now,
        heartbeat_at = v_now,
        updated_at = v_now
    WHERE id = v_row.id
    RETURNING * INTO v_row;

    RETURN pg_catalog.jsonb_build_object(
        'busy', false,
        'replayed', false,
        'job', yoao_learning_v1._trainer_trial_job_projection(v_row)
    );
END;
$$;
-- aap-statement-break

CREATE OR REPLACE FUNCTION yoao_learning_v1.finish_trainer_trial_job(
    p_input jsonb
) RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
    v_id uuid := (p_input->>'trial_id')::uuid;
    v_executor_id text := p_input->>'executor_id';
    v_boot_id uuid := (p_input->>'boot_id')::uuid;
    v_token_sha text := p_input->>'lease_token_sha256';
    v_status text := p_input->>'status';
    v_new_logs jsonb := COALESCE(p_input->'logs', '[]'::jsonb);
    v_has_logs boolean := (p_input ? 'logs')
        AND pg_catalog.jsonb_typeof(p_input->'logs') = 'array';
    v_has_seq boolean := (p_input ? 'log_start_seq')
        AND pg_catalog.jsonb_typeof(p_input->'log_start_seq') = 'number';
    v_start_seq integer := CASE
        WHEN (p_input ? 'log_start_seq')
             AND pg_catalog.jsonb_typeof(p_input->'log_start_seq') = 'number'
        THEN GREATEST(0, (p_input->>'log_start_seq')::integer)
        ELSE NULL
    END;
    v_incoming_len integer := CASE
        WHEN v_has_logs THEN pg_catalog.jsonb_array_length(v_new_logs)
        ELSE 0
    END;
    v_skip integer := 0;
    v_tail jsonb := '[]'::jsonb;
    v_final_logs jsonb;
    v_final_seq integer;
    v_row yoao_learning_v1.trainer_trial_jobs%ROWTYPE;
    v_now timestamptz := pg_catalog.now();
BEGIN
    SELECT * INTO v_row
    FROM yoao_learning_v1.trainer_trial_jobs
    WHERE id = v_id
    FOR UPDATE;
    IF NOT FOUND THEN
        RAISE EXCEPTION 'trainer_trial_job_not_found' USING ERRCODE = 'P0002';
    END IF;
    IF v_row.executor_id IS DISTINCT FROM v_executor_id
       OR v_row.boot_id IS DISTINCT FROM v_boot_id
       OR v_row.lease_token_sha256 IS DISTINCT FROM v_token_sha
    THEN
        RAISE EXCEPTION 'stale_trial_attempt' USING ERRCODE = '40001';
    END IF;
    IF v_row.status IN ('succeeded', 'failed', 'cancelled') THEN
        RETURN yoao_learning_v1._trainer_trial_job_projection(v_row);
    END IF;
    IF v_status NOT IN ('succeeded', 'failed', 'cancelled') THEN
        RAISE EXCEPTION 'invalid_trial_status' USING ERRCODE = '22023';
    END IF;
    IF v_row.cancel_requested AND v_status = 'succeeded' THEN
        v_status := 'cancelled';
    END IF;

    IF v_has_seq THEN
        IF v_incoming_len > 0 THEN
            v_skip := GREATEST(0, v_row.last_log_seq - v_start_seq);
            IF v_skip < v_incoming_len THEN
                SELECT COALESCE(pg_catalog.jsonb_agg(elem ORDER BY ord), '[]'::jsonb)
                INTO v_tail
                FROM pg_catalog.jsonb_array_elements(v_new_logs) WITH ORDINALITY AS t(elem, ord)
                WHERE ord > v_skip;
            END IF;
            v_final_logs := CASE
                WHEN pg_catalog.jsonb_array_length(v_tail) > 0
                THEN v_row.logs || v_tail
                ELSE v_row.logs
            END;
            v_final_seq := GREATEST(v_row.last_log_seq, v_start_seq + v_incoming_len);
        ELSE
            v_final_logs := v_row.logs;
            v_final_seq := v_row.last_log_seq;
        END IF;
    ELSIF v_has_logs THEN
        v_final_logs := v_new_logs;
        v_final_seq := GREATEST(v_row.last_log_seq, v_incoming_len);
    ELSE
        v_final_logs := v_row.logs;
        v_final_seq := v_row.last_log_seq;
    END IF;

    UPDATE yoao_learning_v1.trainer_trial_jobs
    SET
        plugin_id = COALESCE(NULLIF(p_input->>'plugin_id', ''), v_row.plugin_id),
        status = v_status,
        phase = CASE WHEN v_status = 'succeeded' THEN 'completed' ELSE v_status END,
        exit_code = CASE
            WHEN p_input ? 'exit_code' AND pg_catalog.jsonb_typeof(p_input->'exit_code') = 'number'
            THEN (p_input->>'exit_code')::integer
            ELSE v_row.exit_code
        END,
        logs = v_final_logs,
        last_log_seq = v_final_seq,
        artifact_identity = CASE
            WHEN p_input ? 'artifact_identity'
                 AND pg_catalog.jsonb_typeof(p_input->'artifact_identity') = 'object'
            THEN p_input->'artifact_identity'
            ELSE v_row.artifact_identity
        END,
        manifest = CASE
            WHEN p_input ? 'manifest' AND pg_catalog.jsonb_typeof(p_input->'manifest') = 'object'
            THEN p_input->'manifest'
            ELSE v_row.manifest
        END,
        capabilities_snapshot = CASE
            WHEN p_input ? 'capabilities_snapshot'
                 AND pg_catalog.jsonb_typeof(p_input->'capabilities_snapshot') = 'object'
            THEN p_input->'capabilities_snapshot'
            ELSE v_row.capabilities_snapshot
        END,
        trial_evidence = CASE
            WHEN p_input ? 'trial_evidence'
                 AND pg_catalog.jsonb_typeof(p_input->'trial_evidence') = 'object'
            THEN p_input->'trial_evidence'
            ELSE v_row.trial_evidence
        END,
        qualification_report = CASE
            WHEN p_input ? 'qualification_report'
                 AND pg_catalog.jsonb_typeof(p_input->'qualification_report') = 'object'
            THEN p_input->'qualification_report'
            ELSE v_row.qualification_report
        END,
        qualification_report_sha256 = CASE
            WHEN p_input ? 'qualification_report_sha256'
                 AND pg_catalog.jsonb_typeof(p_input->'qualification_report_sha256') = 'string'
            THEN p_input->>'qualification_report_sha256'
            ELSE v_row.qualification_report_sha256
        END,
        result_plugin = CASE
            WHEN p_input ? 'result_plugin'
                 AND pg_catalog.jsonb_typeof(p_input->'result_plugin') = 'object'
            THEN p_input->'result_plugin'
            ELSE v_row.result_plugin
        END,
        error_code = CASE
            WHEN p_input ? 'error_code' AND pg_catalog.jsonb_typeof(p_input->'error_code') <> 'null'
            THEN p_input->>'error_code'
            ELSE v_row.error_code
        END,
        error_message = CASE
            WHEN p_input ? 'error_message'
                 AND pg_catalog.jsonb_typeof(p_input->'error_message') <> 'null'
            THEN p_input->>'error_message'
            ELSE v_row.error_message
        END,
        completed_at = v_now,
        updated_at = v_now
    WHERE id = v_row.id
    RETURNING * INTO v_row;

    RETURN yoao_learning_v1._trainer_trial_job_projection(v_row);
END;
$$;
-- aap-statement-break

CREATE OR REPLACE FUNCTION yoao_learning_v1.list_approved_local_trainer_artifacts(
    p_node_id text DEFAULT NULL,
    p_resource_id text DEFAULT NULL
) RETURNS jsonb
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
    SELECT COALESCE(
        pg_catalog.jsonb_agg(
            pg_catalog.jsonb_build_object(
                'plugin_id', t.plugin_id,
                'version', t.version,
                'framework_id', t.framework_id,
                'revision', t.revision,
                'approved_artifact', t.approved_artifact
            )
            ORDER BY t.plugin_id
        ),
        '[]'::jsonb
    )
    FROM yoao_learning_v1.trainer_plugins t
    WHERE t.status = 'enabled'
      AND t.execution_mode = 'local_process'
      AND t.approved_artifact IS NOT NULL
      AND (
          p_node_id IS NULL
          OR COALESCE(t.approved_artifact->>'node_id', '') = ''
          OR t.approved_artifact->>'node_id' = p_node_id
      )
      AND (
          p_resource_id IS NULL
          OR COALESCE(t.approved_artifact->>'resource_id', '') = ''
          OR t.approved_artifact->>'resource_id' = p_resource_id
      );
$$;
-- aap-statement-break

REVOKE ALL ON FUNCTION yoao_learning_v1.list_approved_local_trainer_artifacts(text,text) FROM PUBLIC;
