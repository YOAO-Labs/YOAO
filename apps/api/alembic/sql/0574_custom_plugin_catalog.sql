CREATE TABLE yoao_settings_v1.custom_plugin_catalog_entries (
    id uuid PRIMARY KEY DEFAULT pg_catalog.gen_random_uuid(),
    catalog_id text NOT NULL UNIQUE
        CHECK (
            catalog_id ~ '^[a-z0-9]+(?:[._-][a-z0-9]+)*$'
            AND pg_catalog.char_length(catalog_id) <= 128
        ),
    extension_point text NOT NULL
        CHECK (
            extension_point IN (
                'inference',
                'trainer',
                'format_adapter',
                'notification_channel'
            )
        ),
    source_type text NOT NULL
        CHECK (source_type IN ('url', 'manual')),
    source_url text
        CHECK (source_url IS NULL OR pg_catalog.char_length(source_url) <= 1024),
    normalized_source text
        CHECK (
            normalized_source IS NULL
            OR pg_catalog.char_length(normalized_source) <= 1024
        ),
    pinned_ref text
        CHECK (pinned_ref IS NULL OR pg_catalog.char_length(pinned_ref) <= 64),
    source_tier text NOT NULL DEFAULT 'third_party'
        CHECK (source_tier = 'third_party'),
    display_name text NOT NULL
        CHECK (pg_catalog.char_length(pg_catalog.btrim(display_name)) BETWEEN 1 AND 64),
    version text NOT NULL
        CHECK (pg_catalog.char_length(pg_catalog.btrim(version)) BETWEEN 1 AND 32),
    publisher text NOT NULL
        CHECK (pg_catalog.char_length(pg_catalog.btrim(publisher)) BETWEEN 1 AND 64),
    license text NOT NULL
        CHECK (pg_catalog.char_length(pg_catalog.btrim(license)) BETWEEN 1 AND 32),
    summary text NOT NULL DEFAULT ''
        CHECK (pg_catalog.char_length(summary) <= 280),
    homepage text
        CHECK (homepage IS NULL OR pg_catalog.char_length(homepage) <= 255),
    capabilities jsonb NOT NULL DEFAULT '[]'::jsonb
        CHECK (pg_catalog.jsonb_typeof(capabilities) = 'array'),
    match_plugin_ids jsonb NOT NULL DEFAULT '[]'::jsonb
        CHECK (pg_catalog.jsonb_typeof(match_plugin_ids) = 'array'),
    manifest_plugin_id text
        CHECK (
            manifest_plugin_id IS NULL
            OR (
                manifest_plugin_id ~ '^[a-z0-9]+(?:[._-][a-z0-9]+)*$'
                AND pg_catalog.char_length(manifest_plugin_id) <= 128
            )
        ),
    runtime_format_id text
        CHECK (
            runtime_format_id IS NULL
            OR (
                runtime_format_id ~ '^[a-z][a-z0-9_-]{1,63}$'
                AND pg_catalog.char_length(runtime_format_id) <= 64
            )
        ),
    protocol_version text
        CHECK (
            protocol_version IS NULL
            OR pg_catalog.char_length(protocol_version) <= 64
        ),
    artifact text
        CHECK (artifact IS NULL OR pg_catalog.char_length(artifact) <= 512),
    icon_data_url text
        CHECK (
            icon_data_url IS NULL
            OR pg_catalog.char_length(icon_data_url) <= 131072
        ),
    readme_markdown text,
    readme_markdown_zh_cn text,
    readme_markdown_en text,
    install_markdown text,
    install_markdown_zh_cn text,
    install_markdown_en text,
    projected_manifest jsonb
        CHECK (
            projected_manifest IS NULL
            OR pg_catalog.jsonb_typeof(projected_manifest) = 'object'
        ),
    files jsonb NOT NULL DEFAULT '[]'::jsonb
        CHECK (pg_catalog.jsonb_typeof(files) = 'array'),
    content_hash text NOT NULL
        CHECK (content_hash ~ '^[0-9a-f]{64}$'),
    has_valid_manifest boolean NOT NULL DEFAULT false,
    install_eligible boolean NOT NULL DEFAULT false,
    revision integer NOT NULL DEFAULT 1
        CHECK (revision >= 1),
    created_by_id uuid,
    updated_by_id uuid,
    created_at timestamptz NOT NULL DEFAULT pg_catalog.now(),
    updated_at timestamptz NOT NULL DEFAULT pg_catalog.now(),
    CONSTRAINT ck_custom_plugin_catalog_source_consistency CHECK (
        (source_type = 'url' AND source_url IS NOT NULL AND has_valid_manifest = true)
        OR (source_type = 'manual' AND source_url IS NULL)
    )
);
-- aap-statement-break
REVOKE ALL ON TABLE yoao_settings_v1.custom_plugin_catalog_entries FROM PUBLIC;
-- aap-statement-break
CREATE OR REPLACE FUNCTION yoao_settings_v1._custom_catalog_projection(
    p_row yoao_settings_v1.custom_plugin_catalog_entries
) RETURNS jsonb
LANGUAGE sql
IMMUTABLE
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
        'icon_data_url', p_row.icon_data_url,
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
-- aap-statement-break
REVOKE ALL ON FUNCTION yoao_settings_v1._custom_catalog_projection(
    yoao_settings_v1.custom_plugin_catalog_entries
) FROM PUBLIC;
-- aap-statement-break
CREATE OR REPLACE FUNCTION yoao_settings_v1.list_custom_plugin_catalog_entries()
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, yoao_settings_v1
AS $$
DECLARE
    v_items jsonb;
BEGIN
    SELECT COALESCE(
        pg_catalog.jsonb_agg(
            yoao_settings_v1._custom_catalog_projection(c)
            ORDER BY c.updated_at DESC, c.catalog_id ASC
        ),
        '[]'::jsonb
    )
    INTO v_items
    FROM yoao_settings_v1.custom_plugin_catalog_entries c;
    RETURN v_items;
END;
$$;
-- aap-statement-break
CREATE OR REPLACE FUNCTION yoao_settings_v1.get_custom_plugin_catalog_entry(
    p_catalog_id text
) RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, yoao_settings_v1
AS $$
DECLARE
    v_row yoao_settings_v1.custom_plugin_catalog_entries%ROWTYPE;
BEGIN
    SELECT * INTO v_row
    FROM yoao_settings_v1.custom_plugin_catalog_entries
    WHERE catalog_id = p_catalog_id;
    IF NOT FOUND THEN
        RETURN NULL;
    END IF;
    RETURN yoao_settings_v1._custom_catalog_projection(v_row);
END;
$$;
-- aap-statement-break
CREATE OR REPLACE FUNCTION yoao_settings_v1.upsert_custom_plugin_catalog_entry(
    p_payload jsonb
) RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, yoao_settings_v1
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
            p_payload ->> 'icon_data_url',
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
        icon_data_url = p_payload ->> 'icon_data_url',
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
-- aap-statement-break
CREATE OR REPLACE FUNCTION yoao_settings_v1.delete_custom_plugin_catalog_entry(
    p_catalog_id text,
    p_expected_revision integer
) RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, yoao_settings_v1
AS $$
DECLARE
    v_row yoao_settings_v1.custom_plugin_catalog_entries%ROWTYPE;
BEGIN
    SELECT * INTO v_row
    FROM yoao_settings_v1.custom_plugin_catalog_entries
    WHERE catalog_id = p_catalog_id
    FOR UPDATE;

    IF NOT FOUND THEN
        RAISE EXCEPTION 'custom_catalog_not_found' USING ERRCODE = 'P0002';
    END IF;

    IF p_expected_revision IS NULL OR v_row.revision <> p_expected_revision THEN
        RAISE EXCEPTION 'custom_catalog_revision_conflict' USING ERRCODE = '40001';
    END IF;

    DELETE FROM yoao_settings_v1.custom_plugin_catalog_entries
    WHERE id = v_row.id;

    RETURN yoao_settings_v1._custom_catalog_projection(v_row);
END;
$$;
-- aap-statement-break
REVOKE ALL ON FUNCTION yoao_settings_v1.list_custom_plugin_catalog_entries() FROM PUBLIC;
-- aap-statement-break
REVOKE ALL ON FUNCTION yoao_settings_v1.get_custom_plugin_catalog_entry(text) FROM PUBLIC;
-- aap-statement-break
REVOKE ALL ON FUNCTION yoao_settings_v1.upsert_custom_plugin_catalog_entry(jsonb) FROM PUBLIC;
-- aap-statement-break
REVOKE ALL ON FUNCTION yoao_settings_v1.delete_custom_plugin_catalog_entry(text, integer) FROM PUBLIC;
-- aap-statement-break
DO $$
BEGIN
    IF EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = 'application_role') THEN
        GRANT USAGE ON SCHEMA yoao_settings_v1 TO application_role;
        GRANT EXECUTE ON FUNCTION yoao_settings_v1.list_custom_plugin_catalog_entries() TO application_role;
        GRANT EXECUTE ON FUNCTION yoao_settings_v1.get_custom_plugin_catalog_entry(text) TO application_role;
        GRANT EXECUTE ON FUNCTION yoao_settings_v1.upsert_custom_plugin_catalog_entry(jsonb) TO application_role;
        GRANT EXECUTE ON FUNCTION yoao_settings_v1.delete_custom_plugin_catalog_entry(text, integer) TO application_role;
    END IF;
    IF EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = 'aap_app') THEN
        GRANT USAGE ON SCHEMA yoao_settings_v1 TO aap_app;
        GRANT EXECUTE ON FUNCTION yoao_settings_v1.list_custom_plugin_catalog_entries() TO aap_app;
        GRANT EXECUTE ON FUNCTION yoao_settings_v1.get_custom_plugin_catalog_entry(text) TO aap_app;
        GRANT EXECUTE ON FUNCTION yoao_settings_v1.upsert_custom_plugin_catalog_entry(jsonb) TO aap_app;
        GRANT EXECUTE ON FUNCTION yoao_settings_v1.delete_custom_plugin_catalog_entry(text, integer) TO aap_app;
    END IF;
END
$$;
