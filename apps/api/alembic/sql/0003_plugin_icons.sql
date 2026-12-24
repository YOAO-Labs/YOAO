CREATE TABLE IF NOT EXISTS yoao_settings_v1.plugin_icons (
    sha256 text PRIMARY KEY,
    ext text NOT NULL,
    media_type text NOT NULL,
    content bytea NOT NULL,
    byte_size integer NOT NULL,
    created_at timestamp with time zone DEFAULT pg_catalog.now() NOT NULL,
    CONSTRAINT chk_plugin_icons_sha256 CHECK (sha256 ~ '^[0-9a-f]{64}$'),
    CONSTRAINT chk_plugin_icons_ext CHECK (ext IN ('png', 'webp', 'svg')),
    CONSTRAINT chk_plugin_icons_media_type CHECK (
        (ext = 'png' AND media_type = 'image/png')
        OR (ext = 'webp' AND media_type = 'image/webp')
        OR (ext = 'svg' AND media_type = 'image/svg+xml')
    ),
    CONSTRAINT chk_plugin_icons_size CHECK (
        byte_size >= 1 AND byte_size <= 65536 AND pg_catalog.octet_length(content) = byte_size
    )
);

CREATE OR REPLACE FUNCTION yoao_settings_v1.put_plugin_icon(
    p_sha256 text,
    p_ext text,
    p_media_type text,
    p_content bytea
) RETURNS jsonb
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog', 'yoao_settings_v1'
    AS $$
DECLARE
    v_len integer;
    v_actual_sha text;
    v_row yoao_settings_v1.plugin_icons%ROWTYPE;
BEGIN
    IF p_sha256 IS NULL OR p_sha256 !~ '^[0-9a-f]{64}$' THEN
        RAISE EXCEPTION 'invalid_plugin_icon_sha256' USING ERRCODE = '22023';
    END IF;
    IF p_ext IS NULL OR p_ext NOT IN ('png', 'webp', 'svg') THEN
        RAISE EXCEPTION 'invalid_plugin_icon_ext' USING ERRCODE = '22023';
    END IF;
    IF (p_ext = 'png' AND p_media_type IS DISTINCT FROM 'image/png')
       OR (p_ext = 'webp' AND p_media_type IS DISTINCT FROM 'image/webp')
       OR (p_ext = 'svg' AND p_media_type IS DISTINCT FROM 'image/svg+xml') THEN
        RAISE EXCEPTION 'invalid_plugin_icon_media_type' USING ERRCODE = '22023';
    END IF;
    IF p_content IS NULL THEN
        RAISE EXCEPTION 'empty_plugin_icon' USING ERRCODE = '22023';
    END IF;
    v_len := pg_catalog.octet_length(p_content);
    IF v_len < 1 OR v_len > 65536 THEN
        RAISE EXCEPTION 'plugin_icon_size_out_of_bounds' USING ERRCODE = '22023';
    END IF;
    v_actual_sha := pg_catalog.encode(pg_catalog.sha256(p_content), 'hex');
    IF v_actual_sha IS DISTINCT FROM p_sha256 THEN
        RAISE EXCEPTION 'plugin_icon_sha256_mismatch' USING ERRCODE = '22023';
    END IF;

    INSERT INTO yoao_settings_v1.plugin_icons (sha256, ext, media_type, content, byte_size)
    VALUES (p_sha256, p_ext, p_media_type, p_content, v_len)
    ON CONFLICT (sha256) DO NOTHING;

    SELECT * INTO v_row
    FROM yoao_settings_v1.plugin_icons
    WHERE sha256 = p_sha256;

    IF v_row.ext IS DISTINCT FROM p_ext THEN
        RAISE EXCEPTION 'plugin_icon_ext_conflict' USING ERRCODE = '23505';
    END IF;

    RETURN pg_catalog.jsonb_build_object(
        'sha256', v_row.sha256,
        'ext', v_row.ext,
        'media_type', v_row.media_type,
        'byte_size', v_row.byte_size,
        'icon_url', '/api/v1/plugins/icons/' || v_row.sha256 || '.' || v_row.ext
    );
END;
$$;

REVOKE ALL ON FUNCTION yoao_settings_v1.put_plugin_icon(text, text, text, bytea) FROM PUBLIC;

CREATE OR REPLACE FUNCTION yoao_settings_v1.get_plugin_icon(
    p_sha256 text,
    p_ext text
) RETURNS TABLE(sha256 text, ext text, media_type text, content bytea, byte_size integer)
    LANGUAGE sql STABLE SECURITY DEFINER
    SET search_path TO 'pg_catalog', 'yoao_settings_v1'
    AS $$
    SELECT i.sha256, i.ext, i.media_type, i.content, i.byte_size
    FROM yoao_settings_v1.plugin_icons AS i
    WHERE i.sha256 = p_sha256
      AND i.ext = p_ext;
$$;

REVOKE ALL ON FUNCTION yoao_settings_v1.get_plugin_icon(text, text) FROM PUBLIC;

CREATE OR REPLACE FUNCTION yoao_settings_v1.plugin_icon_exists(
    p_icon_url text
) RETURNS boolean
    LANGUAGE plpgsql STABLE SECURITY DEFINER
    SET search_path TO 'pg_catalog', 'yoao_settings_v1'
    AS $$
DECLARE
    v_leaf text;
    v_sha text;
    v_ext text;
BEGIN
    IF p_icon_url IS NULL
       OR p_icon_url !~ '^/api/v1/plugins/icons/[0-9a-f]{64}\.(png|webp|svg)$' THEN
        RETURN false;
    END IF;
    v_leaf := pg_catalog.substr(p_icon_url, 23);
    v_sha := pg_catalog.split_part(v_leaf, '.', 1);
    v_ext := pg_catalog.split_part(v_leaf, '.', 2);
    RETURN EXISTS (
        SELECT 1
        FROM yoao_settings_v1.plugin_icons AS i
        WHERE i.sha256 = v_sha AND i.ext = v_ext
    );
END;
$$;

REVOKE ALL ON FUNCTION yoao_settings_v1.plugin_icon_exists(text) FROM PUBLIC;

CREATE OR REPLACE FUNCTION yoao_settings_v1.delete_unreferenced_plugin_icon(
    p_sha256 text,
    p_active_icon_urls text[] DEFAULT ARRAY[]::text[]
) RETURNS boolean
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog', 'yoao_settings_v1'
    AS $$
DECLARE
    v_row yoao_settings_v1.plugin_icons%ROWTYPE;
    v_icon_url text;
BEGIN
    IF p_sha256 IS NULL OR p_sha256 !~ '^[0-9a-f]{64}$' THEN
        RETURN false;
    END IF;
    SELECT * INTO v_row
    FROM yoao_settings_v1.plugin_icons
    WHERE sha256 = p_sha256
    FOR UPDATE;
    IF NOT FOUND THEN
        RETURN false;
    END IF;

    v_icon_url := '/api/v1/plugins/icons/' || v_row.sha256 || '.' || v_row.ext;

    IF p_active_icon_urls IS NOT NULL AND v_icon_url = ANY(p_active_icon_urls) THEN
        RETURN false;
    END IF;
    IF EXISTS (
        SELECT 1 FROM yoao_settings_v1.custom_plugin_catalog_entries
        WHERE icon_url = v_icon_url
    ) THEN
        RETURN false;
    END IF;
    IF EXISTS (
        SELECT 1 FROM public.ml_backend_registry
        WHERE extra_params #>> '{plugin,icon_url}' = v_icon_url
    ) THEN
        RETURN false;
    END IF;
    IF EXISTS (
        SELECT 1 FROM yoao_labeling_v1.format_adapter_plugins
        WHERE icon_url = v_icon_url
    ) THEN
        RETURN false;
    END IF;
    IF EXISTS (
        SELECT 1 FROM yoao_learning_v1.trainer_plugins
        WHERE icon_url = v_icon_url
           OR candidate_payload #>> '{registration,icon_url}' = v_icon_url
    ) THEN
        RETURN false;
    END IF;
    IF EXISTS (
        SELECT 1
        FROM public.identity_account_preferences AS u,
             pg_catalog.jsonb_array_elements(
                 CASE
                     WHEN pg_catalog.jsonb_typeof(u.preferences #> '{ui,custom_url_plugins}') = 'array'
                     THEN u.preferences #> '{ui,custom_url_plugins}'
                     ELSE '[]'::jsonb
                 END
             ) AS elem
        WHERE elem ->> 'icon_url' = v_icon_url
    ) THEN
        RETURN false;
    END IF;

    DELETE FROM yoao_settings_v1.plugin_icons WHERE sha256 = p_sha256;
    RETURN true;
END;
$$;

REVOKE ALL ON FUNCTION yoao_settings_v1.delete_unreferenced_plugin_icon(text, text[]) FROM PUBLIC;

ALTER TABLE yoao_settings_v1.custom_plugin_catalog_entries
    ADD COLUMN IF NOT EXISTS icon_url text;

DO $$
BEGIN
    IF NOT EXISTS (
        SELECT 1 FROM pg_constraint
        WHERE conname = 'custom_plugin_catalog_entries_icon_url_check'
          AND conrelid = 'yoao_settings_v1.custom_plugin_catalog_entries'::regclass
    ) THEN
        ALTER TABLE yoao_settings_v1.custom_plugin_catalog_entries
            ADD CONSTRAINT custom_plugin_catalog_entries_icon_url_check
            CHECK (icon_url IS NULL OR icon_url ~ '^/api/v1/plugins/icons/[0-9a-f]{64}\.(png|webp|svg)$');
    END IF;
END
$$;

CREATE OR REPLACE FUNCTION yoao_settings_v1._custom_catalog_projection(
    p_row yoao_settings_v1.custom_plugin_catalog_entries
) RETURNS jsonb
    LANGUAGE sql IMMUTABLE
    AS $$
    SELECT pg_catalog.jsonb_build_object(
        'id', p_row.id,
        'catalog_id', p_row.catalog_id,
        'extension_point', p_row.extension_point,
        'source_type', p_row.source_type,
        'source_url', p_row.source_url,
        'normalized_source', p_row.normalized_source,
        'pinned_ref', p_row.pinned_ref,
        'source_tier', p_row.source_tier,
        'display_name', p_row.display_name,
        'version', p_row.version,
        'publisher', p_row.publisher,
        'license', p_row.license,
        'summary', p_row.summary,
        'homepage', p_row.homepage,
        'capabilities', p_row.capabilities,
        'match_plugin_ids', p_row.match_plugin_ids,
        'manifest_plugin_id', p_row.manifest_plugin_id,
        'runtime_format_id', p_row.runtime_format_id,
        'protocol_version', p_row.protocol_version,
        'artifact', p_row.artifact,
        'icon_url', p_row.icon_url,
        'readme_markdown', p_row.readme_markdown,
        'readme_markdown_zh_cn', p_row.readme_markdown_zh_cn,
        'readme_markdown_en', p_row.readme_markdown_en,
        'install_markdown', p_row.install_markdown,
        'install_markdown_zh_cn', p_row.install_markdown_zh_cn,
        'install_markdown_en', p_row.install_markdown_en,
        'projected_manifest', p_row.projected_manifest,
        'files', p_row.files,
        'content_hash', p_row.content_hash,
        'has_valid_manifest', p_row.has_valid_manifest,
        'install_eligible', p_row.install_eligible,
        'revision', p_row.revision,
        'created_by_id', p_row.created_by_id,
        'updated_by_id', p_row.updated_by_id,
        'created_at', p_row.created_at,
        'updated_at', p_row.updated_at
    );
$$;

CREATE OR REPLACE FUNCTION yoao_settings_v1.upsert_custom_plugin_catalog_entry(
    p_payload jsonb
) RETURNS jsonb
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog', 'yoao_settings_v1'
    AS $$
DECLARE
    v_catalog_id text := p_payload ->> 'catalog_id';
    v_expected_revision integer := NULLIF(p_payload ->> 'expected_revision', '')::integer;
    v_actor_id uuid := NULLIF(p_payload ->> 'actor_id', '')::uuid;
    v_now timestamptz := pg_catalog.now();
    v_row yoao_settings_v1.custom_plugin_catalog_entries%ROWTYPE;
BEGIN
    IF v_catalog_id IS NULL OR pg_catalog.btrim(v_catalog_id) = '' THEN
        RAISE EXCEPTION 'custom_catalog_invalid_id' USING ERRCODE = '22023';
    END IF;

    SELECT * INTO v_row
    FROM yoao_settings_v1.custom_plugin_catalog_entries
    WHERE catalog_id = v_catalog_id
    FOR UPDATE;

    IF NOT FOUND THEN
        IF v_expected_revision IS NOT NULL THEN
            RAISE EXCEPTION 'custom_catalog_not_found' USING ERRCODE = 'P0002';
        END IF;

        INSERT INTO yoao_settings_v1.custom_plugin_catalog_entries (
            catalog_id,
            extension_point,
            source_type,
            source_url,
            normalized_source,
            pinned_ref,
            source_tier,
            display_name,
            version,
            publisher,
            license,
            summary,
            homepage,
            capabilities,
            match_plugin_ids,
            manifest_plugin_id,
            runtime_format_id,
            protocol_version,
            artifact,
            icon_data_url,
            icon_url,
            readme_markdown,
            readme_markdown_zh_cn,
            readme_markdown_en,
            install_markdown,
            install_markdown_zh_cn,
            install_markdown_en,
            projected_manifest,
            files,
            content_hash,
            has_valid_manifest,
            install_eligible,
            revision,
            created_by_id,
            updated_by_id,
            created_at,
            updated_at
        ) VALUES (
            v_catalog_id,
            p_payload ->> 'extension_point',
            p_payload ->> 'source_type',
            p_payload ->> 'source_url',
            p_payload ->> 'normalized_source',
            p_payload ->> 'pinned_ref',
            'third_party',
            p_payload ->> 'display_name',
            p_payload ->> 'version',
            p_payload ->> 'publisher',
            p_payload ->> 'license',
            COALESCE(p_payload ->> 'summary', ''),
            p_payload ->> 'homepage',
            COALESCE(p_payload -> 'capabilities', '[]'::jsonb),
            COALESCE(p_payload -> 'match_plugin_ids', '[]'::jsonb),
            p_payload ->> 'manifest_plugin_id',
            p_payload ->> 'runtime_format_id',
            p_payload ->> 'protocol_version',
            p_payload ->> 'artifact',
            NULL,
            p_payload ->> 'icon_url',
            p_payload ->> 'readme_markdown',
            p_payload ->> 'readme_markdown_zh_cn',
            p_payload ->> 'readme_markdown_en',
            p_payload ->> 'install_markdown',
            p_payload ->> 'install_markdown_zh_cn',
            p_payload ->> 'install_markdown_en',
            CASE
                WHEN p_payload ? 'projected_manifest'
                     AND pg_catalog.jsonb_typeof(p_payload -> 'projected_manifest') = 'object'
                THEN p_payload -> 'projected_manifest'
                ELSE NULL
            END,
            COALESCE(p_payload -> 'files', '[]'::jsonb),
            p_payload ->> 'content_hash',
            COALESCE((p_payload ->> 'has_valid_manifest')::boolean, false),
            COALESCE((p_payload ->> 'install_eligible')::boolean, false),
            1,
            v_actor_id,
            v_actor_id,
            v_now,
            v_now
        )
        RETURNING * INTO v_row;

        RETURN pg_catalog.jsonb_build_object(
            'outcome', 'created',
            'entry', yoao_settings_v1._custom_catalog_projection(v_row)
        );
    END IF;

    IF v_expected_revision IS NULL THEN
        IF v_row.content_hash = (p_payload ->> 'content_hash')
           AND v_row.source_type = (p_payload ->> 'source_type')
           AND COALESCE(v_row.source_url, '') = COALESCE(p_payload ->> 'source_url', '')
        THEN
            RETURN pg_catalog.jsonb_build_object(
                'outcome', 'unchanged',
                'entry', yoao_settings_v1._custom_catalog_projection(v_row)
            );
        END IF;
        RAISE EXCEPTION 'custom_catalog_already_exists' USING ERRCODE = '23505';
    END IF;

    IF v_row.revision <> v_expected_revision THEN
        RAISE EXCEPTION 'custom_catalog_revision_conflict' USING ERRCODE = '40001';
    END IF;

    UPDATE yoao_settings_v1.custom_plugin_catalog_entries
    SET
        extension_point = p_payload ->> 'extension_point',
        source_type = p_payload ->> 'source_type',
        source_url = p_payload ->> 'source_url',
        normalized_source = p_payload ->> 'normalized_source',
        pinned_ref = p_payload ->> 'pinned_ref',
        source_tier = 'third_party',
        display_name = p_payload ->> 'display_name',
        version = p_payload ->> 'version',
        publisher = p_payload ->> 'publisher',
        license = p_payload ->> 'license',
        summary = COALESCE(p_payload ->> 'summary', ''),
        homepage = p_payload ->> 'homepage',
        capabilities = COALESCE(p_payload -> 'capabilities', '[]'::jsonb),
        match_plugin_ids = COALESCE(p_payload -> 'match_plugin_ids', '[]'::jsonb),
        manifest_plugin_id = p_payload ->> 'manifest_plugin_id',
        runtime_format_id = p_payload ->> 'runtime_format_id',
        protocol_version = p_payload ->> 'protocol_version',
        artifact = p_payload ->> 'artifact',
        icon_data_url = NULL,
        icon_url = p_payload ->> 'icon_url',
        readme_markdown = p_payload ->> 'readme_markdown',
        readme_markdown_zh_cn = p_payload ->> 'readme_markdown_zh_cn',
        readme_markdown_en = p_payload ->> 'readme_markdown_en',
        install_markdown = p_payload ->> 'install_markdown',
        install_markdown_zh_cn = p_payload ->> 'install_markdown_zh_cn',
        install_markdown_en = p_payload ->> 'install_markdown_en',
        projected_manifest = CASE
            WHEN p_payload ? 'projected_manifest'
                 AND pg_catalog.jsonb_typeof(p_payload -> 'projected_manifest') = 'object'
            THEN p_payload -> 'projected_manifest'
            ELSE NULL
        END,
        files = COALESCE(p_payload -> 'files', '[]'::jsonb),
        content_hash = p_payload ->> 'content_hash',
        has_valid_manifest = COALESCE((p_payload ->> 'has_valid_manifest')::boolean, false),
        install_eligible = COALESCE((p_payload ->> 'install_eligible')::boolean, false),
        revision = v_row.revision + 1,
        updated_by_id = v_actor_id,
        updated_at = v_now
    WHERE id = v_row.id
    RETURNING * INTO v_row;

    RETURN pg_catalog.jsonb_build_object(
        'outcome', 'updated',
        'entry', yoao_settings_v1._custom_catalog_projection(v_row)
    );
END;
$$;

ALTER TABLE yoao_labeling_v1.format_adapter_plugins
    ADD COLUMN IF NOT EXISTS icon_url text;

DO $$
BEGIN
    IF NOT EXISTS (
        SELECT 1 FROM pg_constraint
        WHERE conname = 'format_adapter_plugins_icon_url_check'
          AND conrelid = 'yoao_labeling_v1.format_adapter_plugins'::regclass
    ) THEN
        ALTER TABLE yoao_labeling_v1.format_adapter_plugins
            ADD CONSTRAINT format_adapter_plugins_icon_url_check
            CHECK (icon_url IS NULL OR icon_url ~ '^/api/v1/plugins/icons/[0-9a-f]{64}\.(png|webp|svg)$');
    END IF;
END
$$;

CREATE OR REPLACE FUNCTION yoao_labeling_v1._format_adapter_public_projection(
    p_row yoao_labeling_v1.format_adapter_plugins
) RETURNS jsonb
    LANGUAGE sql IMMUTABLE
    AS $$
    SELECT pg_catalog.jsonb_build_object(
        'id', p_row.id,
        'installation_id', p_row.installation_id,
        'plugin_id', p_row.plugin_id,
        'format_id', p_row.format_id,
        'display_name', p_row.display_name,
        'description', p_row.description,
        'homepage', p_row.homepage,
        'icon_url', p_row.icon_url,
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

CREATE OR REPLACE FUNCTION yoao_labeling_v1.register_format_adapter_plugin(
    p_input jsonb
) RETURNS jsonb
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog', 'yoao_labeling_v1'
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
    v_icon_url text := NULLIF(p_input->>'icon_url', '');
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
            icon_url = v_icon_url,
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
            icon_url,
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
            v_icon_url,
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

ALTER TABLE yoao_learning_v1.trainer_plugins
    ADD COLUMN IF NOT EXISTS icon_url text;

DO $$
BEGIN
    IF NOT EXISTS (
        SELECT 1 FROM pg_constraint
        WHERE conname = 'trainer_plugins_icon_url_check'
          AND conrelid = 'yoao_learning_v1.trainer_plugins'::regclass
    ) THEN
        ALTER TABLE yoao_learning_v1.trainer_plugins
            ADD CONSTRAINT trainer_plugins_icon_url_check
            CHECK (icon_url IS NULL OR icon_url ~ '^/api/v1/plugins/icons/[0-9a-f]{64}\.(png|webp|svg)$');
    END IF;
END
$$;

CREATE OR REPLACE FUNCTION yoao_learning_v1._trainer_plugin_projection(
    p_row yoao_learning_v1.trainer_plugins
) RETURNS jsonb
    LANGUAGE sql IMMUTABLE
    SET search_path TO 'pg_catalog', 'pg_temp'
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
        'icon_url', p_row.icon_url,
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

CREATE OR REPLACE FUNCTION yoao_learning_v1._trainer_plugin_candidate_projection(
    p_row yoao_learning_v1.trainer_plugins
) RETURNS jsonb
    LANGUAGE sql IMMUTABLE
    SET search_path TO 'pg_catalog', 'pg_temp'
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
        'icon_url', CASE
            WHEN p_row.candidate_payload->'registration' ? 'icon_url'
                 AND pg_catalog.jsonb_typeof(p_row.candidate_payload->'registration'->'icon_url') <> 'null'
            THEN p_row.candidate_payload->'registration'->>'icon_url'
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

CREATE OR REPLACE FUNCTION yoao_learning_v1.register_trainer_plugin(
    p_input jsonb
) RETURNS jsonb
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog', 'pg_temp'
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
    v_icon_url text := CASE
        WHEN p_input ? 'icon_url' AND pg_catalog.jsonb_typeof(p_input->'icon_url') <> 'null'
        THEN NULLIF(p_input->>'icon_url', '')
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
            icon_url,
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
            v_icon_url,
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
        icon_url = v_icon_url,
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

CREATE OR REPLACE FUNCTION yoao_learning_v1.transition_trainer_plugin(
    p_input jsonb
) RETURNS jsonb
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog', 'pg_temp'
    AS $_$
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
            icon_url = CASE
                WHEN v_reg ? 'icon_url' AND pg_catalog.jsonb_typeof(v_reg->'icon_url') <> 'null'
                THEN NULLIF(v_reg->>'icon_url', '')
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
        enabled_at = CASE WHEN v_target_status = 'enabled' THEN v_now ELSE enabled_at END,
        disabled_at = CASE WHEN v_target_status = 'disabled' THEN v_now ELSE CASE WHEN v_target_status = 'enabled' THEN NULL ELSE disabled_at END END,
        retired_at = CASE WHEN v_target_status = 'retired' THEN v_now ELSE retired_at END,
        updated_at = v_now
    WHERE id = v_row.id
    RETURNING * INTO v_row;

    RETURN yoao_learning_v1._trainer_plugin_projection(v_row);
END;
$_$;

CREATE OR REPLACE FUNCTION yoao_inference_topology_v1.prepare_plugin_installation(
    p_intent text
) RETURNS jsonb
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog', 'pg_temp'
    AS $_$
DECLARE
    v jsonb := p_intent::jsonb;
    r public.ml_backend_registry%ROWTYPE;
    i jsonb;
    k uuid;
    exec_mode text;
    tier text;
    vram_budget integer;
    effective_auth_method text;
    effective_auth_token text;
    token_sha text;
    existing_sha text;
    token_matches boolean;
    extra_payload jsonb;
    v_icon_url text;
BEGIN
    IF jsonb_typeof(v) IS DISTINCT FROM 'object'
       OR v - ARRAY['installation_id','name','url','auth_method','auth_token','auth_token_sha256','manifest','resource','execution_mode','source_tier','icon_url'] <> '{}'::jsonb
       OR jsonb_typeof(v->'manifest') IS DISTINCT FROM 'object'
       OR jsonb_typeof(v->'resource') IS DISTINCT FROM 'object'
       OR coalesce(v->>'name','') = '' OR coalesce(v->>'url','') = ''
       OR v->>'url' IS DISTINCT FROM rtrim(v->>'url','/') THEN
        RAISE EXCEPTION USING ERRCODE='22023', MESSAGE='invalid plugin installation intent';
    END IF;
    exec_mode := coalesce(v->>'execution_mode', v->'manifest'->>'execution_mode', 'container');
    IF exec_mode NOT IN ('container','direct','uv_venv')
       OR coalesce(v->'manifest'->>'execution_mode','container') IS DISTINCT FROM exec_mode THEN
        RAISE EXCEPTION USING ERRCODE='22023', MESSAGE='invalid plugin execution_mode';
    END IF;
    v_icon_url := NULLIF(v->>'icon_url', '');
    IF v_icon_url IS NOT NULL THEN
        IF exec_mode = 'direct'
           OR NULLIF(v->'manifest'->>'icon', '') IS NULL
           OR v_icon_url !~ '^/api/v1/plugins/icons/[0-9a-f]{64}\.(png|webp|svg)$' THEN
            RAISE EXCEPTION USING ERRCODE='22023', MESSAGE='invalid plugin icon_url';
        END IF;
    END IF;
    effective_auth_token := NULLIF(v->>'auth_token', '');
    effective_auth_method := coalesce(
        NULLIF(v->>'auth_method', ''),
        CASE WHEN effective_auth_token IS NOT NULL THEN 'token' ELSE 'none' END
    );
    IF effective_auth_method NOT IN ('none', 'token') THEN
        RAISE EXCEPTION USING ERRCODE='22023', MESSAGE='invalid plugin auth_method';
    END IF;
    IF effective_auth_method = 'token' THEN
        IF effective_auth_token IS NULL THEN
            RAISE EXCEPTION USING ERRCODE='22023', MESSAGE='invalid plugin installation intent';
        END IF;
        IF v ? 'auth_token_sha256' AND coalesce(v->>'auth_token_sha256','') !~ '^[0-9a-f]{64}$' THEN
            RAISE EXCEPTION USING ERRCODE='22023', MESSAGE='invalid plugin installation intent';
        END IF;
    ELSE
        IF exec_mode = 'container' OR effective_auth_token IS NOT NULL OR NULLIF(v->>'auth_token_sha256', '') IS NOT NULL THEN
            RAISE EXCEPTION USING ERRCODE='22023', MESSAGE='invalid plugin installation intent';
        END IF;
    END IF;
    tier := coalesce(v->>'source_tier','third_party');
    IF tier NOT IN ('official','third_party') THEN
        RAISE EXCEPTION USING ERRCODE='22023', MESSAGE='invalid plugin source_tier';
    END IF;
    IF exec_mode = 'direct' AND (
        v->'resource'->>'gpu_resource_id' IS NOT NULL
        OR v->'resource'->>'physical_gpu_uuid' IS NOT NULL
        OR v->'manifest'->>'artifact' IS NOT NULL
    ) THEN
        RAISE EXCEPTION USING ERRCODE='22023', MESSAGE='direct plugin cannot bind local GPU or OCI artifact';
    END IF;
    IF exec_mode = 'uv_venv' AND (
        v->'manifest'->>'artifact' IS NOT NULL
        OR coalesce(v->'manifest'->>'lockfile_sha256','') !~ '^[0-9a-f]{64}$'
    ) THEN
        RAISE EXCEPTION USING ERRCODE='22023', MESSAGE='uv_venv plugin requires lockfile_sha256 and forbids OCI artifact';
    END IF;
    k := (v->>'installation_id')::uuid;
    IF k IS NULL THEN
        RAISE EXCEPTION USING ERRCODE='22023', MESSAGE='invalid plugin installation identity';
    END IF;
    token_sha := NULLIF(v->>'auth_token_sha256', '');
    PERFORM pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended(k::text, 388));
    SELECT * INTO r FROM public.ml_backend_registry WHERE id=k FOR UPDATE;
    IF FOUND THEN
        i := (r.extra_params->'plugin') - 'auth_token_sha256';
        IF effective_auth_method = 'none' THEN
            token_matches := (r.auth_method = 'none' AND r.auth_token IS NULL);
        ELSE
            existing_sha := coalesce(
                NULLIF(r.extra_params->>'plugin_auth_token_sha256', ''),
                NULLIF((r.extra_params->'plugin')->>'auth_token_sha256', '')
            );
            IF existing_sha IS NOT NULL AND token_sha IS NOT NULL THEN
                token_matches := (existing_sha = token_sha) AND (
                    CASE WHEN i->>'status' = 'retired'
                         THEN r.auth_token = ('retired-sha256:' || existing_sha)
                         ELSE r.auth_token IS NOT NULL
                    END
                );
            ELSIF i->>'status' = 'retired' THEN
                token_matches := r.auth_token = (
                    'retired-sha256:' || coalesce(token_sha, encode(sha256(convert_to(effective_auth_token,'UTF8')),'hex'))
                );
            ELSE
                token_matches := r.auth_token IS NOT DISTINCT FROM effective_auth_token;
            END IF;
        END IF;
        IF i IS NULL OR i->>'installation_id' IS DISTINCT FROM k::text
           OR i->'manifest' IS DISTINCT FROM v->'manifest'
           OR i->'resource' IS DISTINCT FROM v->'resource'
           OR coalesce(i->>'execution_mode','container') IS DISTINCT FROM exec_mode
           OR coalesce(i->>'source_tier','third_party') IS DISTINCT FROM tier
           OR NULLIF(i->>'icon_url', '') IS DISTINCT FROM v_icon_url
           OR r.name IS DISTINCT FROM v->>'name'
           OR r.url IS DISTINCT FROM v->>'url'
           OR r.auth_method IS DISTINCT FROM effective_auth_method
           OR NOT token_matches THEN
            RAISE EXCEPTION USING ERRCODE='22023', MESSAGE='plugin installation intent conflicts with existing identity';
        END IF;
        i := i || jsonb_build_object(
            'desired_state', coalesce(NULLIF(i->>'desired_state',''), CASE WHEN i->>'status'='active' THEN 'running' ELSE 'stopped' END),
            'intent_revision', CASE WHEN coalesce(i->>'intent_revision','') ~ '^[1-9][0-9]*$' THEN (i->>'intent_revision')::integer ELSE 1 END,
            'owner_node_id', i->'owner_node_id'
        );
        RETURN jsonb_build_object('registry_id',k,'installation',i);
    END IF;
    IF exec_mode = 'container' AND NOT (v ? 'execution_mode') AND NOT (v ? 'source_tier') THEN
        i := jsonb_build_object('installation_id',k,'manifest',v->'manifest',
            'resource',v->'resource','status','prepared','revision',1,
            'desired_state','stopped','intent_revision',1,'owner_node_id',NULL);
    ELSE
        i := jsonb_build_object('installation_id',k,'manifest',v->'manifest',
            'resource',v->'resource','status','prepared','revision',1,
            'execution_mode',exec_mode,'source_tier',tier,
            'desired_state','stopped','intent_revision',1,'owner_node_id',NULL);
    END IF;
    IF v_icon_url IS NOT NULL THEN
        i := i || jsonb_build_object('icon_url', v_icon_url);
    END IF;
    extra_payload := jsonb_build_object('plugin',i,'plugin_lifecycle',jsonb_build_object('stopped', '[]'::jsonb));
    IF token_sha IS NOT NULL THEN
        extra_payload := extra_payload || jsonb_build_object('plugin_auth_token_sha256', token_sha);
    END IF;
    vram_budget := CASE
        WHEN v->'resource'->>'gpu_resource_id' IS NULL THEN NULL
        ELSE NULLIF(v->'manifest'->'resource'->>'gpu_memory_mb','0')::integer
    END;
    BEGIN
        INSERT INTO public.ml_backend_registry
            (id,name,url,state,is_interactive,auth_method,auth_token,extra_params,
             gpu_resource_id,vram_budget_mb,eviction_priority,source)
        VALUES (k,v->>'name',v->>'url','disconnected',false,effective_auth_method,effective_auth_token,
            extra_payload,
            v->'resource'->>'gpu_resource_id',
            vram_budget,0,'manual');
    EXCEPTION WHEN unique_violation THEN
        RAISE EXCEPTION USING ERRCODE='22023', MESSAGE='plugin installation identity or endpoint already exists';
    END;
    RETURN jsonb_build_object('registry_id',k,'installation',i);
END;
$_$;
