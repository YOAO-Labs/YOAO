UPDATE yoao_labeling_v1.format_adapter_plugins
SET
    status = 'retired',
    retired_at = COALESCE(retired_at, pg_catalog.now()),
    updated_at = pg_catalog.now()
WHERE protocol_version <> 'yoao-format-adapter/stdio-v1'
  AND status <> 'retired';
-- aap-statement-break
DROP FUNCTION IF EXISTS yoao_labeling_v1.open_format_adapter_plugin_secret(text);
-- aap-statement-break
ALTER TABLE yoao_labeling_v1.format_adapter_plugins
    ADD COLUMN IF NOT EXISTS plugin_id text NULL,
    ADD COLUMN IF NOT EXISTS artifact_sha256 text NULL,
    ADD COLUMN IF NOT EXISTS artifact_path text NULL,
    ADD COLUMN IF NOT EXISTS entrypoint jsonb NULL,
    ADD COLUMN IF NOT EXISTS source_origin jsonb NULL;
-- aap-statement-break
DO $$
DECLARE
    v_conname text;
BEGIN
    FOR v_conname IN
        SELECT c.conname
        FROM pg_catalog.pg_constraint c
        JOIN pg_catalog.pg_class t ON t.oid = c.conrelid
        JOIN pg_catalog.pg_namespace n ON n.oid = t.relnamespace
        WHERE n.nspname = 'yoao_labeling_v1'
          AND t.relname = 'format_adapter_plugins'
          AND c.contype = 'c'
          AND (
              pg_catalog.pg_get_constraintdef(c.oid) LIKE '%auth_token%'
              OR pg_catalog.pg_get_constraintdef(c.oid) LIKE '%auth_method%'
              OR pg_catalog.pg_get_constraintdef(c.oid) LIKE '%mode%'
              OR pg_catalog.pg_get_constraintdef(c.oid) LIKE '%endpoint_url%'
          )
    LOOP
        EXECUTE pg_catalog.format(
            'ALTER TABLE yoao_labeling_v1.format_adapter_plugins DROP CONSTRAINT %I',
            v_conname
        );
    END LOOP;
END
$$;
-- aap-statement-break
CREATE OR REPLACE FUNCTION yoao_labeling_v1._format_adapter_public_projection(
    p_row yoao_labeling_v1.format_adapter_plugins
) RETURNS jsonb
LANGUAGE sql
IMMUTABLE
AS $$
    SELECT pg_catalog.jsonb_build_object(
        'id', p_row.id,
        'installation_id', p_row.installation_id,
        'plugin_id', p_row.plugin_id,
        'format_id', p_row.format_id,
        'display_name', p_row.display_name,
        'description', p_row.description,
        'homepage', p_row.homepage,
        'source_tier', p_row.source_tier,
        'status', p_row.status,
        'revision', p_row.revision,
        'protocol_version', p_row.protocol_version,
        'adapter_version', p_row.adapter_version,
        'manifest_version', p_row.manifest_version,
        'media_types', p_row.media_types,
        'capabilities', p_row.capabilities,
        'option_schema', p_row.option_schema,
        'group', p_row.format_group,
        'group_label', p_row.group_label,
        'group_description', p_row.group_description,
        'import_spec', p_row.import_spec,
        'export_spec', p_row.export_spec,
        'entrypoint', p_row.entrypoint,
        'artifact_sha256', p_row.artifact_sha256,
        'artifact_path', p_row.artifact_path,
        'source_origin', p_row.source_origin,
        'manifest', p_row.manifest,
        'created_at', p_row.created_at,
        'updated_at', p_row.updated_at,
        'disabled_at', p_row.disabled_at,
        'retired_at', p_row.retired_at
    );
$$;
-- aap-statement-break
REVOKE ALL ON FUNCTION yoao_labeling_v1._format_adapter_public_projection(
    yoao_labeling_v1.format_adapter_plugins
) FROM PUBLIC;
-- aap-statement-break
ALTER TABLE yoao_labeling_v1.format_adapter_plugins
    DROP COLUMN IF EXISTS auth_token_ciphertext,
    DROP COLUMN IF EXISTS auth_token_sha256,
    DROP COLUMN IF EXISTS auth_method,
    DROP COLUMN IF EXISTS endpoint_url,
    DROP COLUMN IF EXISTS mode;
-- aap-statement-break
ALTER TABLE yoao_labeling_v1.format_adapter_plugins
    DROP CONSTRAINT IF EXISTS ck_format_adapter_plugins_stdio_state;
-- aap-statement-break
ALTER TABLE yoao_labeling_v1.format_adapter_plugins
    ADD CONSTRAINT ck_format_adapter_plugins_stdio_state
        CHECK (
            status = 'retired'
            OR (
                status IN ('prepared', 'active', 'disabled')
                AND protocol_version = 'yoao-format-adapter/stdio-v1'
                AND artifact_sha256 IS NOT NULL
                AND artifact_sha256 ~ '^sha256:[0-9a-f]{64}$'
                AND artifact_path IS NOT NULL
                AND pg_catalog.char_length(artifact_path) BETWEEN 1 AND 512
                AND entrypoint IS NOT NULL
                AND pg_catalog.jsonb_typeof(entrypoint) = 'array'
                AND pg_catalog.jsonb_array_length(entrypoint) >= 1
                AND manifest IS NOT NULL
            )
        );
-- aap-statement-break
ALTER TABLE public.mask_format_imports
    ADD COLUMN IF NOT EXISTS adapter_artifact_sha256 text NULL;
-- aap-statement-break
ALTER TABLE public.mask_format_imports
    DROP CONSTRAINT IF EXISTS ck_mask_format_imports_adapter_artifact_sha256;
-- aap-statement-break
ALTER TABLE public.mask_format_imports
    ADD CONSTRAINT ck_mask_format_imports_adapter_artifact_sha256
        CHECK (
            adapter_artifact_sha256 IS NULL
            OR adapter_artifact_sha256 ~ '^sha256:[0-9a-f]{64}$'
        );
-- aap-statement-break
CREATE OR REPLACE FUNCTION yoao_labeling_v1.register_format_adapter_plugin(
    p_input jsonb
) RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, yoao_labeling_v1
AS $$
DECLARE
    v_format_id text := p_input->>'format_id';
    v_protocol_version text := p_input->>'protocol_version';
    v_status text := COALESCE(p_input->>'status', 'active');
    v_installation_id uuid := COALESCE(
        NULLIF(p_input->>'installation_id', '')::uuid,
        pg_catalog.gen_random_uuid()
    );
    v_idempotency_key text := NULLIF(p_input->>'idempotency_key', '');
    v_idempotency_fingerprint text := NULLIF(p_input->>'idempotency_fingerprint', '');
    v_replace_existing boolean := COALESCE((p_input->>'replace_existing')::boolean, false);
    v_expected_installation_id uuid := NULLIF(p_input->>'expected_installation_id', '')::uuid;
    v_expected_revision integer := NULLIF(p_input->>'expected_revision', '')::integer;
    v_existing yoao_labeling_v1.format_adapter_plugins%ROWTYPE;
    v_idem yoao_labeling_v1.format_adapter_idempotency%ROWTYPE;
    v_row yoao_labeling_v1.format_adapter_plugins%ROWTYPE;
    v_result jsonb;
    v_now timestamptz := pg_catalog.now();
BEGIN
    IF v_format_id IS NULL OR v_format_id = '' THEN
        RAISE EXCEPTION 'format_id is required' USING ERRCODE = '22023';
    END IF;
    IF v_protocol_version IS DISTINCT FROM 'yoao-format-adapter/stdio-v1' THEN
        RAISE EXCEPTION 'unsupported_format_adapter_protocol' USING ERRCODE = '22023';
    END IF;
    IF v_status NOT IN ('prepared', 'active') THEN
        RAISE EXCEPTION 'initial status must be prepared or active' USING ERRCODE = '22023';
    END IF;

    IF v_idempotency_key IS NOT NULL THEN
        IF v_idempotency_fingerprint IS NULL THEN
            RAISE EXCEPTION 'idempotency_fingerprint is required with idempotency_key'
                USING ERRCODE = '22023';
        END IF;
        PERFORM pg_catalog.pg_advisory_xact_lock(
            pg_catalog.hashtextextended('yoao_fa_idem:' || v_idempotency_key, 0)
        );
        SELECT * INTO v_idem
        FROM yoao_labeling_v1.format_adapter_idempotency
        WHERE idempotency_key = v_idempotency_key;
        IF FOUND THEN
            IF v_idem.request_fingerprint <> v_idempotency_fingerprint THEN
                RAISE EXCEPTION 'format_adapter_idempotency_conflict' USING ERRCODE = '40001';
            END IF;
            RETURN v_idem.response_json;
        END IF;
    END IF;

    SELECT * INTO v_existing
    FROM yoao_labeling_v1.format_adapter_plugins
    WHERE format_id = v_format_id
    FOR UPDATE;

    IF FOUND THEN
        IF v_existing.status = 'retired'
           AND v_existing.protocol_version <> 'yoao-format-adapter/stdio-v1' THEN
            -- Legacy retired HTTP row may be superseded cleanly by a fresh stdio installation
            -- without mutating historical import records (which keep their old installation_id).
            NULL;
        ELSE
            IF NOT v_replace_existing THEN
                RAISE EXCEPTION 'format_adapter_already_exists' USING ERRCODE = '23505';
            END IF;
            IF v_expected_installation_id IS NULL OR v_expected_revision IS NULL THEN
                RAISE EXCEPTION 'format_adapter_replace_requires_fence' USING ERRCODE = '40001';
            END IF;
            IF v_existing.installation_id <> v_expected_installation_id
               OR v_existing.revision <> v_expected_revision THEN
                RAISE EXCEPTION 'format_adapter_revision_conflict' USING ERRCODE = '40001';
            END IF;
        END IF;

        UPDATE yoao_labeling_v1.format_adapter_plugins
        SET
            installation_id = v_installation_id,
            plugin_id = p_input->>'plugin_id',
            display_name = p_input->>'display_name',
            description = p_input->>'description',
            homepage = p_input->>'homepage',
            source_tier = COALESCE(p_input->>'source_tier', 'third_party'),
            status = v_status,
            revision = v_existing.revision + 1,
            protocol_version = v_protocol_version,
            adapter_version = p_input->>'adapter_version',
            manifest_version = COALESCE(p_input->>'manifest_version', '1'),
            media_types = p_input->'media_types',
            capabilities = p_input->'capabilities',
            option_schema = CASE
                WHEN p_input ? 'option_schema' AND pg_catalog.jsonb_typeof(p_input->'option_schema') <> 'null'
                THEN p_input->'option_schema'
                ELSE '{}'::jsonb
            END,
            format_group = p_input->>'group',
            group_label = p_input->>'group_label',
            group_description = p_input->>'group_description',
            import_spec = CASE
                WHEN p_input ? 'import_spec' AND pg_catalog.jsonb_typeof(p_input->'import_spec') <> 'null'
                THEN p_input->'import_spec'
                ELSE NULL
            END,
            export_spec = CASE
                WHEN p_input ? 'export_spec' AND pg_catalog.jsonb_typeof(p_input->'export_spec') <> 'null'
                THEN p_input->'export_spec'
                ELSE NULL
            END,
            entrypoint = p_input->'entrypoint',
            artifact_sha256 = p_input->>'artifact_sha256',
            artifact_path = p_input->>'artifact_path',
            source_origin = CASE
                WHEN p_input ? 'source_origin' AND pg_catalog.jsonb_typeof(p_input->'source_origin') <> 'null'
                THEN p_input->'source_origin'
                ELSE NULL
            END,
            manifest = p_input->'manifest',
            disabled_at = NULL,
            retired_at = NULL,
            updated_at = v_now
        WHERE id = v_existing.id
        RETURNING * INTO v_row;
    ELSE
        IF v_replace_existing AND (v_expected_installation_id IS NOT NULL OR v_expected_revision IS NOT NULL) THEN
            RAISE EXCEPTION 'format_adapter_not_found' USING ERRCODE = 'P0002';
        END IF;

        INSERT INTO yoao_labeling_v1.format_adapter_plugins (
            installation_id,
            plugin_id,
            format_id,
            display_name,
            description,
            homepage,
            source_tier,
            status,
            revision,
            protocol_version,
            adapter_version,
            manifest_version,
            media_types,
            capabilities,
            option_schema,
            format_group,
            group_label,
            group_description,
            import_spec,
            export_spec,
            entrypoint,
            artifact_sha256,
            artifact_path,
            source_origin,
            manifest
        ) VALUES (
            v_installation_id,
            p_input->>'plugin_id',
            v_format_id,
            p_input->>'display_name',
            p_input->>'description',
            p_input->>'homepage',
            COALESCE(p_input->>'source_tier', 'third_party'),
            v_status,
            1,
            v_protocol_version,
            p_input->>'adapter_version',
            COALESCE(p_input->>'manifest_version', '1'),
            p_input->'media_types',
            p_input->'capabilities',
            CASE
                WHEN p_input ? 'option_schema' AND pg_catalog.jsonb_typeof(p_input->'option_schema') <> 'null'
                THEN p_input->'option_schema'
                ELSE '{}'::jsonb
            END,
            p_input->>'group',
            p_input->>'group_label',
            p_input->>'group_description',
            CASE
                WHEN p_input ? 'import_spec' AND pg_catalog.jsonb_typeof(p_input->'import_spec') <> 'null'
                THEN p_input->'import_spec'
                ELSE NULL
            END,
            CASE
                WHEN p_input ? 'export_spec' AND pg_catalog.jsonb_typeof(p_input->'export_spec') <> 'null'
                THEN p_input->'export_spec'
                ELSE NULL
            END,
            p_input->'entrypoint',
            p_input->>'artifact_sha256',
            p_input->>'artifact_path',
            CASE
                WHEN p_input ? 'source_origin' AND pg_catalog.jsonb_typeof(p_input->'source_origin') <> 'null'
                THEN p_input->'source_origin'
                ELSE NULL
            END,
            p_input->'manifest'
        )
        RETURNING * INTO v_row;
    END IF;

    v_result := yoao_labeling_v1._format_adapter_public_projection(v_row);

    IF v_idempotency_key IS NOT NULL THEN
        INSERT INTO yoao_labeling_v1.format_adapter_idempotency (
            idempotency_key,
            request_fingerprint,
            format_id,
            installation_id,
            revision,
            response_json
        ) VALUES (
            v_idempotency_key,
            v_idempotency_fingerprint,
            v_row.format_id,
            v_row.installation_id,
            v_row.revision,
            v_result
        );
    END IF;

    RETURN v_result;
END;
$$;
-- aap-statement-break
CREATE OR REPLACE FUNCTION yoao_labeling_v1.transition_format_adapter_plugin(
    p_input jsonb
) RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, yoao_labeling_v1
AS $$
DECLARE
    v_format_id text := p_input->>'format_id';
    v_expected_revision integer := (p_input->>'expected_revision')::integer;
    v_expected_installation_id uuid := NULLIF(p_input->>'expected_installation_id', '')::uuid;
    v_target_status text := p_input->>'target_status';
    v_row yoao_labeling_v1.format_adapter_plugins%ROWTYPE;
    v_now timestamptz := pg_catalog.now();
BEGIN
    SELECT * INTO v_row
    FROM yoao_labeling_v1.format_adapter_plugins
    WHERE format_id = v_format_id
    FOR UPDATE;
    IF NOT FOUND THEN
        RAISE EXCEPTION 'format_adapter_not_found' USING ERRCODE = 'P0002';
    END IF;
    IF v_expected_revision IS NULL THEN
        RAISE EXCEPTION 'expected_revision is required' USING ERRCODE = '22023';
    END IF;
    IF v_row.revision <> v_expected_revision THEN
        RAISE EXCEPTION 'format_adapter_revision_conflict' USING ERRCODE = '40001';
    END IF;
    IF v_expected_installation_id IS NOT NULL AND v_row.installation_id <> v_expected_installation_id THEN
        RAISE EXCEPTION 'format_adapter_installation_conflict' USING ERRCODE = '40001';
    END IF;
    IF v_row.status = 'retired' THEN
        RAISE EXCEPTION 'format_adapter_already_retired' USING ERRCODE = '22023';
    END IF;
    IF v_target_status NOT IN ('active', 'disabled', 'retired') THEN
        RAISE EXCEPTION 'invalid target_status' USING ERRCODE = '22023';
    END IF;
    IF v_row.status = v_target_status THEN
        RAISE EXCEPTION 'format_adapter_status_unchanged' USING ERRCODE = '22023';
    END IF;

    UPDATE yoao_labeling_v1.format_adapter_plugins
    SET
        status = v_target_status,
        revision = v_row.revision + 1,
        disabled_at = CASE
            WHEN v_target_status = 'disabled' THEN v_now
            WHEN v_target_status = 'active' THEN NULL
            ELSE v_row.disabled_at
        END,
        retired_at = CASE
            WHEN v_target_status = 'retired' THEN v_now
            ELSE v_row.retired_at
        END,
        updated_at = v_now
    WHERE id = v_row.id
    RETURNING * INTO v_row;

    RETURN yoao_labeling_v1._format_adapter_public_projection(v_row);
END;
$$;
-- aap-statement-break
REVOKE ALL ON FUNCTION yoao_labeling_v1.list_format_adapter_plugins(boolean) FROM PUBLIC;
-- aap-statement-break
REVOKE ALL ON FUNCTION yoao_labeling_v1.get_format_adapter_plugin(text) FROM PUBLIC;
-- aap-statement-break
REVOKE ALL ON FUNCTION yoao_labeling_v1.register_format_adapter_plugin(jsonb) FROM PUBLIC;
-- aap-statement-break
REVOKE ALL ON FUNCTION yoao_labeling_v1.transition_format_adapter_plugin(jsonb) FROM PUBLIC;
-- aap-statement-break
DO $$
BEGIN
    IF EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = 'application_role') THEN
        GRANT USAGE ON SCHEMA yoao_labeling_v1 TO application_role;
        GRANT EXECUTE ON FUNCTION yoao_labeling_v1.list_format_adapter_plugins(boolean) TO application_role;
        GRANT EXECUTE ON FUNCTION yoao_labeling_v1.get_format_adapter_plugin(text) TO application_role;
        GRANT EXECUTE ON FUNCTION yoao_labeling_v1.register_format_adapter_plugin(jsonb) TO application_role;
        GRANT EXECUTE ON FUNCTION yoao_labeling_v1.transition_format_adapter_plugin(jsonb) TO application_role;
    END IF;
END
$$;
-- aap-statement-break
DELETE FROM public.system_settings
WHERE key IN (
    'format_adapter_host_allowlist',
    'format_adapter_loopback_host_allowlist',
    'format_adapter_allow_insecure_http_hosts'
);
