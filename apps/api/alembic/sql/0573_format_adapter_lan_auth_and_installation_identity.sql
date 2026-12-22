ALTER TABLE yoao_labeling_v1.format_adapter_plugins
    ADD COLUMN IF NOT EXISTS auth_method text NOT NULL DEFAULT 'token',
    ADD COLUMN IF NOT EXISTS installation_id uuid NOT NULL DEFAULT pg_catalog.gen_random_uuid();
-- aap-statement-break
ALTER TABLE yoao_labeling_v1.format_adapter_plugins
    ALTER COLUMN auth_token_sha256 DROP NOT NULL;
-- aap-statement-break
UPDATE yoao_labeling_v1.format_adapter_plugins
SET
    auth_token_ciphertext = NULL,
    auth_token_sha256 = NULL
WHERE status = 'retired';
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
          AND pg_catalog.pg_get_constraintdef(c.oid) LIKE '%auth_token_ciphertext%'
    LOOP
        EXECUTE pg_catalog.format(
            'ALTER TABLE yoao_labeling_v1.format_adapter_plugins DROP CONSTRAINT %I',
            v_conname
        );
    END LOOP;
END
$$;
-- aap-statement-break
ALTER TABLE yoao_labeling_v1.format_adapter_plugins
    DROP CONSTRAINT IF EXISTS ck_format_adapter_plugins_auth_method,
    DROP CONSTRAINT IF EXISTS ck_format_adapter_plugins_auth_state,
    DROP CONSTRAINT IF EXISTS uq_format_adapter_plugins_installation_id;
-- aap-statement-break
ALTER TABLE yoao_labeling_v1.format_adapter_plugins
    ADD CONSTRAINT ck_format_adapter_plugins_auth_method
        CHECK (auth_method IN ('none', 'token')),
    ADD CONSTRAINT ck_format_adapter_plugins_auth_state
        CHECK (
            (
                (status = 'retired' OR auth_method = 'none')
                AND auth_token_ciphertext IS NULL
                AND auth_token_sha256 IS NULL
            )
            OR (
                status IN ('prepared', 'active', 'disabled')
                AND auth_method = 'token'
                AND auth_token_ciphertext IS NOT NULL
                AND auth_token_sha256 IS NOT NULL
            )
        ),
    ADD CONSTRAINT uq_format_adapter_plugins_installation_id
        UNIQUE (installation_id);
-- aap-statement-break
CREATE TABLE IF NOT EXISTS yoao_labeling_v1.format_adapter_idempotency (
    idempotency_key text PRIMARY KEY
        CHECK (pg_catalog.char_length(idempotency_key) BETWEEN 1 AND 128),
    request_fingerprint text NOT NULL
        CHECK (request_fingerprint ~ '^[0-9a-f]{64}$'),
    format_id text NOT NULL,
    installation_id uuid NOT NULL,
    revision integer NOT NULL CHECK (revision >= 1),
    response_json jsonb NOT NULL
        CHECK (pg_catalog.jsonb_typeof(response_json) = 'object'),
    created_at timestamptz NOT NULL DEFAULT pg_catalog.now()
);
-- aap-statement-break
REVOKE ALL ON TABLE yoao_labeling_v1.format_adapter_idempotency FROM PUBLIC;
-- aap-statement-break
ALTER TABLE public.mask_format_imports
    ADD COLUMN IF NOT EXISTS adapter_installation_id uuid NULL,
    ADD COLUMN IF NOT EXISTS adapter_revision integer NULL;
-- aap-statement-break
ALTER TABLE public.mask_format_imports
    DROP CONSTRAINT IF EXISTS ck_mask_format_imports_adapter_revision;
-- aap-statement-break
ALTER TABLE public.mask_format_imports
    ADD CONSTRAINT ck_mask_format_imports_adapter_revision
        CHECK (adapter_revision IS NULL OR adapter_revision >= 1);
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
        'format_id', p_row.format_id,
        'display_name', p_row.display_name,
        'description', p_row.description,
        'homepage', p_row.homepage,
        'source_tier', p_row.source_tier,
        'mode', p_row.mode,
        'auth_method', p_row.auth_method,
        'status', p_row.status,
        'revision', p_row.revision,
        'endpoint_url', p_row.endpoint_url,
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
CREATE OR REPLACE FUNCTION yoao_labeling_v1.register_format_adapter_plugin(
    p_input jsonb
) RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, yoao_labeling_v1
AS $$
DECLARE
    v_format_id text := p_input->>'format_id';
    v_status text := COALESCE(p_input->>'status', 'active');
    v_auth_method text := COALESCE(p_input->>'auth_method', 'token');
    v_idempotency_key text := NULLIF(p_input->>'idempotency_key', '');
    v_idempotency_fingerprint text := NULLIF(p_input->>'idempotency_fingerprint', '');
    v_replace_existing boolean := COALESCE((p_input->>'replace_existing')::boolean, false);
    v_expected_installation_id uuid := NULLIF(p_input->>'expected_installation_id', '')::uuid;
    v_expected_revision integer := NULLIF(p_input->>'expected_revision', '')::integer;
    v_expected_mode text := NULLIF(p_input->>'expected_mode', '');
    v_existing yoao_labeling_v1.format_adapter_plugins%ROWTYPE;
    v_idem yoao_labeling_v1.format_adapter_idempotency%ROWTYPE;
    v_row yoao_labeling_v1.format_adapter_plugins%ROWTYPE;
    v_result jsonb;
    v_now timestamptz := pg_catalog.now();
    v_ciphertext text;
    v_sha256 text;
BEGIN
    IF v_format_id IS NULL OR v_format_id = '' THEN
        RAISE EXCEPTION 'format_id is required' USING ERRCODE = '22023';
    END IF;
    IF v_status NOT IN ('prepared', 'active') THEN
        RAISE EXCEPTION 'initial status must be prepared or active' USING ERRCODE = '22023';
    END IF;
    IF v_auth_method NOT IN ('none', 'token') THEN
        RAISE EXCEPTION 'invalid auth_method' USING ERRCODE = '22023';
    END IF;

    IF v_auth_method = 'none' THEN
        v_ciphertext := NULL;
        v_sha256 := NULL;
    ELSE
        v_ciphertext := p_input->>'auth_token_ciphertext';
        v_sha256 := p_input->>'auth_token_sha256';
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
        IF v_expected_mode IS NOT NULL AND v_existing.mode <> v_expected_mode THEN
            RAISE EXCEPTION 'format_adapter_owner_mismatch' USING ERRCODE = '40001';
        END IF;

        UPDATE yoao_labeling_v1.format_adapter_plugins
        SET
            installation_id = pg_catalog.gen_random_uuid(),
            display_name = p_input->>'display_name',
            description = p_input->>'description',
            homepage = p_input->>'homepage',
            source_tier = COALESCE(p_input->>'source_tier', 'third_party'),
            mode = COALESCE(p_input->>'mode', 'direct'),
            auth_method = v_auth_method,
            status = v_status,
            revision = v_existing.revision + 1,
            endpoint_url = p_input->>'endpoint_url',
            auth_token_ciphertext = v_ciphertext,
            auth_token_sha256 = v_sha256,
            protocol_version = p_input->>'protocol_version',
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
            manifest = CASE
                WHEN p_input ? 'manifest' AND pg_catalog.jsonb_typeof(p_input->'manifest') <> 'null'
                THEN p_input->'manifest'
                ELSE NULL
            END,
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
            format_id,
            display_name,
            description,
            homepage,
            source_tier,
            mode,
            auth_method,
            status,
            revision,
            endpoint_url,
            auth_token_ciphertext,
            auth_token_sha256,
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
            manifest
        ) VALUES (
            pg_catalog.gen_random_uuid(),
            v_format_id,
            p_input->>'display_name',
            p_input->>'description',
            p_input->>'homepage',
            COALESCE(p_input->>'source_tier', 'third_party'),
            COALESCE(p_input->>'mode', 'direct'),
            v_auth_method,
            v_status,
            1,
            p_input->>'endpoint_url',
            v_ciphertext,
            v_sha256,
            p_input->>'protocol_version',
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
            CASE
                WHEN p_input ? 'manifest' AND pg_catalog.jsonb_typeof(p_input->'manifest') <> 'null'
                THEN p_input->'manifest'
                ELSE NULL
            END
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
    v_next_auth_method text := COALESCE(p_input->>'auth_method', NULL);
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
        auth_method = COALESCE(v_next_auth_method, v_row.auth_method),
        display_name = COALESCE(p_input->>'display_name', v_row.display_name),
        description = CASE WHEN p_input ? 'description' THEN p_input->>'description' ELSE v_row.description END,
        homepage = CASE WHEN p_input ? 'homepage' THEN p_input->>'homepage' ELSE v_row.homepage END,
        protocol_version = COALESCE(p_input->>'protocol_version', v_row.protocol_version),
        adapter_version = COALESCE(p_input->>'adapter_version', v_row.adapter_version),
        manifest_version = COALESCE(p_input->>'manifest_version', v_row.manifest_version),
        media_types = CASE
            WHEN p_input ? 'media_types' AND pg_catalog.jsonb_typeof(p_input->'media_types') <> 'null'
            THEN p_input->'media_types'
            ELSE v_row.media_types
        END,
        capabilities = CASE
            WHEN p_input ? 'capabilities' AND pg_catalog.jsonb_typeof(p_input->'capabilities') <> 'null'
            THEN p_input->'capabilities'
            ELSE v_row.capabilities
        END,
        option_schema = CASE
            WHEN p_input ? 'option_schema' AND pg_catalog.jsonb_typeof(p_input->'option_schema') <> 'null'
            THEN p_input->'option_schema'
            ELSE v_row.option_schema
        END,
        format_group = CASE
            WHEN p_input ? 'group' THEN p_input->>'group'
            ELSE v_row.format_group
        END,
        group_label = CASE
            WHEN p_input ? 'group_label' THEN p_input->>'group_label'
            ELSE v_row.group_label
        END,
        group_description = CASE
            WHEN p_input ? 'group_description' THEN p_input->>'group_description'
            ELSE v_row.group_description
        END,
        import_spec = CASE
            WHEN p_input ? 'import_spec' THEN
                CASE
                    WHEN pg_catalog.jsonb_typeof(p_input->'import_spec') = 'null' THEN NULL
                    ELSE p_input->'import_spec'
                END
            ELSE v_row.import_spec
        END,
        export_spec = CASE
            WHEN p_input ? 'export_spec' THEN
                CASE
                    WHEN pg_catalog.jsonb_typeof(p_input->'export_spec') = 'null' THEN NULL
                    ELSE p_input->'export_spec'
                END
            ELSE v_row.export_spec
        END,
        auth_token_ciphertext = CASE
            WHEN v_target_status = 'retired' OR COALESCE(v_next_auth_method, v_row.auth_method) = 'none' THEN NULL
            WHEN p_input ? 'auth_token_ciphertext' THEN p_input->>'auth_token_ciphertext'
            ELSE v_row.auth_token_ciphertext
        END,
        auth_token_sha256 = CASE
            WHEN v_target_status = 'retired' OR COALESCE(v_next_auth_method, v_row.auth_method) = 'none' THEN NULL
            WHEN p_input ? 'auth_token_sha256' THEN p_input->>'auth_token_sha256'
            ELSE v_row.auth_token_sha256
        END,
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
CREATE OR REPLACE FUNCTION yoao_labeling_v1.open_format_adapter_plugin_secret(
    p_format_id text
) RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, yoao_labeling_v1
AS $$
DECLARE
    v_row yoao_labeling_v1.format_adapter_plugins%ROWTYPE;
BEGIN
    SELECT * INTO v_row
    FROM yoao_labeling_v1.format_adapter_plugins
    WHERE format_id = p_format_id;
    IF NOT FOUND THEN
        RETURN NULL;
    END IF;
    RETURN pg_catalog.jsonb_build_object(
        'installation_id', v_row.installation_id,
        'revision', v_row.revision,
        'format_id', v_row.format_id,
        'mode', v_row.mode,
        'source_tier', v_row.source_tier,
        'auth_method', v_row.auth_method,
        'status', v_row.status,
        'endpoint_url', v_row.endpoint_url,
        'auth_token_ciphertext', v_row.auth_token_ciphertext,
        'protocol_version', v_row.protocol_version,
        'adapter_version', v_row.adapter_version,
        'manifest_version', v_row.manifest_version,
        'display_name', v_row.display_name,
        'media_types', v_row.media_types,
        'capabilities', v_row.capabilities,
        'option_schema', v_row.option_schema,
        'group', v_row.format_group,
        'group_label', v_row.group_label,
        'group_description', v_row.group_description,
        'import_spec', v_row.import_spec,
        'export_spec', v_row.export_spec
    );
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
REVOKE ALL ON FUNCTION yoao_labeling_v1.open_format_adapter_plugin_secret(text) FROM PUBLIC;
-- aap-statement-break
DO $$
BEGIN
    IF EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = 'application_role') THEN
        GRANT USAGE ON SCHEMA yoao_labeling_v1 TO application_role;
        GRANT EXECUTE ON FUNCTION yoao_labeling_v1.list_format_adapter_plugins(boolean) TO application_role;
        GRANT EXECUTE ON FUNCTION yoao_labeling_v1.get_format_adapter_plugin(text) TO application_role;
        GRANT EXECUTE ON FUNCTION yoao_labeling_v1.register_format_adapter_plugin(jsonb) TO application_role;
        GRANT EXECUTE ON FUNCTION yoao_labeling_v1.transition_format_adapter_plugin(jsonb) TO application_role;
        GRANT EXECUTE ON FUNCTION yoao_labeling_v1.open_format_adapter_plugin_secret(text) TO application_role;
    END IF;
END
$$;
