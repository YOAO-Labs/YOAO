ALTER TABLE yoao_settings_v1.custom_plugin_catalog_entries
    DROP CONSTRAINT IF EXISTS chk_custom_plugin_catalog_extension_point;

ALTER TABLE yoao_settings_v1.custom_plugin_catalog_entries
    ADD CONSTRAINT chk_custom_plugin_catalog_extension_point
    CHECK (extension_point = ANY (ARRAY['inference'::text, 'trainer'::text, 'format_adapter'::text, 'workbench'::text]));

CREATE TABLE IF NOT EXISTS yoao_settings_v1.workbench_plugin_installations (
    installation_id uuid PRIMARY KEY,
    plugin_id text NOT NULL,
    version text NOT NULL,
    display_name text,
    publisher text NOT NULL,
    source_tier text NOT NULL,
    status text NOT NULL,
    revision integer NOT NULL DEFAULT 1,
    artifact_revision integer NOT NULL,
    highest_version text NOT NULL,
    manifest_json jsonb NOT NULL,
    manifest_sha256 text NOT NULL,
    signature_json jsonb NOT NULL,
    key_fingerprint text NOT NULL,
    publisher_verified boolean NOT NULL DEFAULT false,
    approved_by uuid,
    approved_at timestamp with time zone NOT NULL DEFAULT pg_catalog.now(),
    install_target text NOT NULL,
    install_source text NOT NULL,
    permissions_json jsonb NOT NULL DEFAULT '{}'::jsonb,
    icon_url text,
    bundle_sha256 text NOT NULL,
    previous_snapshot_json jsonb,
    created_at timestamp with time zone NOT NULL DEFAULT pg_catalog.now(),
    updated_at timestamp with time zone NOT NULL DEFAULT pg_catalog.now(),
    CONSTRAINT chk_workbench_plugin_id CHECK (plugin_id ~ '^[a-z0-9]+(?:[._-][a-z0-9]+)*$' AND char_length(plugin_id) <= 128),
    CONSTRAINT chk_workbench_plugin_source_tier CHECK (source_tier IN ('official', 'third_party')),
    CONSTRAINT chk_workbench_plugin_status CHECK (status IN ('active', 'disabled')),
    CONSTRAINT chk_workbench_plugin_revision CHECK (artifact_revision BETWEEN 1 AND revision),
    CONSTRAINT chk_workbench_plugin_manifest_sha256 CHECK (manifest_sha256 ~ '^[0-9a-f]{64}$'),
    CONSTRAINT chk_workbench_plugin_key_fp CHECK (key_fingerprint ~ '^[0-9a-f]{64}$'),
    CONSTRAINT chk_workbench_plugin_bundle_sha256 CHECK (bundle_sha256 ~ '^[0-9a-f]{64}$'),
    CONSTRAINT chk_workbench_plugin_icon_url CHECK (
        icon_url IS NULL OR icon_url ~ '^/api/v1/plugins/icons/[0-9a-f]{64}\.(png|webp|svg)$'
    )
);

CREATE TABLE IF NOT EXISTS yoao_settings_v1.workbench_plugin_assets (
    installation_id uuid NOT NULL
        REFERENCES yoao_settings_v1.workbench_plugin_installations(installation_id)
        ON DELETE CASCADE,
    revision integer NOT NULL,
    panel_id text NOT NULL,
    entry_path text NOT NULL,
    media_type text NOT NULL,
    sha256 text NOT NULL,
    size_bytes integer NOT NULL,
    script_bytes bytea NOT NULL,
    created_at timestamp with time zone NOT NULL DEFAULT pg_catalog.now(),
    PRIMARY KEY (installation_id, revision, panel_id),
    CONSTRAINT chk_workbench_asset_revision CHECK (revision >= 1),
    CONSTRAINT chk_workbench_asset_media_type CHECK (media_type IN ('application/javascript', 'text/javascript')),
    CONSTRAINT chk_workbench_asset_sha256 CHECK (sha256 ~ '^[0-9a-f]{64}$'),
    CONSTRAINT chk_workbench_asset_size CHECK (
        size_bytes >= 1 AND size_bytes <= 131072 AND pg_catalog.octet_length(script_bytes) = size_bytes
    )
);

CREATE TABLE IF NOT EXISTS yoao_settings_v1.project_workbench_plugins (
    project_id uuid NOT NULL,
    installation_id uuid NOT NULL
        REFERENCES yoao_settings_v1.workbench_plugin_installations(installation_id)
        ON DELETE CASCADE,
    enabled boolean NOT NULL DEFAULT true,
    updated_by uuid,
    updated_at timestamp with time zone NOT NULL DEFAULT pg_catalog.now(),
    PRIMARY KEY (project_id, installation_id)
);

CREATE INDEX IF NOT EXISTS idx_project_workbench_plugins_inst
    ON yoao_settings_v1.project_workbench_plugins (installation_id);

CREATE OR REPLACE FUNCTION yoao_settings_v1._workbench_plugin_row_json(
    p_row yoao_settings_v1.workbench_plugin_installations
) RETURNS jsonb
    LANGUAGE sql IMMUTABLE
    SET search_path TO 'pg_catalog', 'yoao_settings_v1'
    AS $$
    SELECT pg_catalog.jsonb_build_object(
        'installation_id', p_row.installation_id::text,
        'plugin_id', p_row.plugin_id,
        'version', p_row.version,
        'display_name', p_row.display_name,
        'publisher', p_row.publisher,
        'source_tier', p_row.source_tier,
        'status', p_row.status,
        'revision', p_row.revision,
        'artifact_revision', p_row.artifact_revision,
        'highest_version', p_row.highest_version,
        'manifest_json', p_row.manifest_json,
        'manifest_sha256', p_row.manifest_sha256,
        'signature_json', p_row.signature_json,
        'key_fingerprint', p_row.key_fingerprint,
        'publisher_verified', p_row.publisher_verified,
        'approved_by', CASE WHEN p_row.approved_by IS NULL THEN NULL ELSE p_row.approved_by::text END,
        'approved_at', p_row.approved_at,
        'install_target', p_row.install_target,
        'install_source', p_row.install_source,
        'permissions_json', p_row.permissions_json,
        'icon_url', p_row.icon_url,
        'bundle_sha256', p_row.bundle_sha256,
        'previous_snapshot_json', p_row.previous_snapshot_json,
        'created_at', p_row.created_at,
        'updated_at', p_row.updated_at
    );
$$;

REVOKE ALL ON FUNCTION yoao_settings_v1._workbench_plugin_row_json(yoao_settings_v1.workbench_plugin_installations) FROM PUBLIC;

CREATE OR REPLACE FUNCTION yoao_settings_v1.list_workbench_plugins()
RETURNS SETOF jsonb
    LANGUAGE sql STABLE SECURITY DEFINER
    SET search_path TO 'pg_catalog', 'yoao_settings_v1'
    AS $$
    SELECT yoao_settings_v1._workbench_plugin_row_json(w)
    FROM yoao_settings_v1.workbench_plugin_installations AS w
    ORDER BY w.created_at DESC, w.installation_id ASC;
$$;

REVOKE ALL ON FUNCTION yoao_settings_v1.list_workbench_plugins() FROM PUBLIC;

CREATE OR REPLACE FUNCTION yoao_settings_v1.get_workbench_plugin(p_installation_id uuid)
RETURNS jsonb
    LANGUAGE sql STABLE SECURITY DEFINER
    SET search_path TO 'pg_catalog', 'yoao_settings_v1'
    AS $$
    SELECT yoao_settings_v1._workbench_plugin_row_json(w)
    FROM yoao_settings_v1.workbench_plugin_installations AS w
    WHERE w.installation_id = p_installation_id;
$$;

REVOKE ALL ON FUNCTION yoao_settings_v1.get_workbench_plugin(uuid) FROM PUBLIC;

CREATE OR REPLACE FUNCTION yoao_settings_v1.upsert_workbench_plugin(p_payload jsonb)
RETURNS jsonb
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog', 'yoao_settings_v1'
    AS $$
DECLARE
    v_id uuid := (p_payload ->> 'installation_id')::uuid;
    v_revision integer := (p_payload ->> 'revision')::integer;
    v_row yoao_settings_v1.workbench_plugin_installations%ROWTYPE;
BEGIN
    IF v_id IS NULL THEN
        RAISE EXCEPTION 'installation_id is required' USING ERRCODE = '22023';
    END IF;
    -- A stale update or rollback must not overwrite a concurrent status change
    -- or recreate an installation which was uninstalled during verification.
    IF v_revision > 1 THEN
        PERFORM 1 FROM yoao_settings_v1.workbench_plugin_installations
        WHERE installation_id = v_id
          AND revision = v_revision - 1
          AND plugin_id = p_payload ->> 'plugin_id'
          AND status = p_payload ->> 'status'
        FOR UPDATE;
        IF NOT FOUND THEN
            RETURN NULL;
        END IF;
    END IF;
    INSERT INTO yoao_settings_v1.workbench_plugin_installations (
        installation_id, plugin_id, version, display_name, publisher, source_tier,
        status, revision, artifact_revision, highest_version,
        manifest_json, manifest_sha256, signature_json,
        key_fingerprint, publisher_verified, approved_by, approved_at,
        install_target, install_source, permissions_json, icon_url,
        bundle_sha256, previous_snapshot_json, updated_at
    ) VALUES (
        v_id,
        p_payload ->> 'plugin_id',
        p_payload ->> 'version',
        p_payload ->> 'display_name',
        p_payload ->> 'publisher',
        p_payload ->> 'source_tier',
        p_payload ->> 'status',
        v_revision,
        (p_payload ->> 'artifact_revision')::integer,
        p_payload ->> 'highest_version',
        p_payload -> 'manifest_json',
        p_payload ->> 'manifest_sha256',
        p_payload -> 'signature_json',
        p_payload ->> 'key_fingerprint',
        coalesce((p_payload ->> 'publisher_verified')::boolean, false),
        NULLIF(p_payload ->> 'approved_by', '')::uuid,
        coalesce((p_payload ->> 'approved_at')::timestamptz, pg_catalog.now()),
        p_payload ->> 'install_target',
        p_payload ->> 'install_source',
        coalesce(p_payload -> 'permissions_json', '{}'::jsonb),
        NULLIF(p_payload ->> 'icon_url', ''),
        p_payload ->> 'bundle_sha256',
        NULLIF(p_payload -> 'previous_snapshot_json', 'null'::jsonb),
        pg_catalog.now()
    )
    ON CONFLICT (installation_id) DO UPDATE SET
        version = EXCLUDED.version,
        display_name = EXCLUDED.display_name,
        publisher = EXCLUDED.publisher,
        source_tier = EXCLUDED.source_tier,
        revision = EXCLUDED.revision,
        artifact_revision = EXCLUDED.artifact_revision,
        highest_version = EXCLUDED.highest_version,
        manifest_json = EXCLUDED.manifest_json,
        manifest_sha256 = EXCLUDED.manifest_sha256,
        signature_json = EXCLUDED.signature_json,
        key_fingerprint = EXCLUDED.key_fingerprint,
        publisher_verified = EXCLUDED.publisher_verified,
        approved_by = EXCLUDED.approved_by,
        approved_at = EXCLUDED.approved_at,
        install_target = EXCLUDED.install_target,
        install_source = EXCLUDED.install_source,
        permissions_json = EXCLUDED.permissions_json,
        icon_url = EXCLUDED.icon_url,
        bundle_sha256 = EXCLUDED.bundle_sha256,
        previous_snapshot_json = EXCLUDED.previous_snapshot_json,
        updated_at = pg_catalog.now()
    WHERE v_revision > 1
    RETURNING * INTO v_row;
    IF NOT FOUND THEN
        RETURN NULL;
    END IF;
    RETURN yoao_settings_v1._workbench_plugin_row_json(v_row);
END;
$$;

REVOKE ALL ON FUNCTION yoao_settings_v1.upsert_workbench_plugin(jsonb) FROM PUBLIC;

CREATE OR REPLACE FUNCTION yoao_settings_v1.put_workbench_plugin_asset(
    p_installation_id uuid,
    p_revision integer,
    p_panel_id text,
    p_entry_path text,
    p_media_type text,
    p_sha256 text,
    p_script_bytes bytea
) RETURNS boolean
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog', 'yoao_settings_v1'
    AS $$
DECLARE
    v_len integer;
    v_actual text;
BEGIN
    IF p_script_bytes IS NULL THEN
        RAISE EXCEPTION 'empty_workbench_script' USING ERRCODE = '22023';
    END IF;
    v_len := pg_catalog.octet_length(p_script_bytes);
    IF v_len < 1 OR v_len > 131072 THEN
        RAISE EXCEPTION 'workbench_script_size_out_of_bounds' USING ERRCODE = '22023';
    END IF;
    v_actual := pg_catalog.encode(pg_catalog.sha256(p_script_bytes), 'hex');
    IF v_actual IS DISTINCT FROM p_sha256 THEN
        RAISE EXCEPTION 'workbench_script_sha256_mismatch' USING ERRCODE = '22023';
    END IF;
    INSERT INTO yoao_settings_v1.workbench_plugin_assets (
        installation_id, revision, panel_id, entry_path, media_type,
        sha256, size_bytes, script_bytes
    ) VALUES (
        p_installation_id, p_revision, p_panel_id, p_entry_path, p_media_type,
        p_sha256, v_len, p_script_bytes
    );
    RETURN true;
END;
$$;

REVOKE ALL ON FUNCTION yoao_settings_v1.put_workbench_plugin_asset(uuid, integer, text, text, text, text, bytea) FROM PUBLIC;

CREATE OR REPLACE FUNCTION yoao_settings_v1.get_workbench_plugin_asset(
    p_installation_id uuid,
    p_revision integer,
    p_panel_id text
) RETURNS TABLE(entry_path text, media_type text, sha256 text, size_bytes integer, script_bytes bytea)
    LANGUAGE sql STABLE SECURITY DEFINER
    SET search_path TO 'pg_catalog', 'yoao_settings_v1'
    AS $$
    SELECT a.entry_path, a.media_type, a.sha256, a.size_bytes, a.script_bytes
    FROM yoao_settings_v1.workbench_plugin_assets AS a
    WHERE a.installation_id = p_installation_id
      AND a.revision = p_revision
      AND a.panel_id = p_panel_id;
$$;

REVOKE ALL ON FUNCTION yoao_settings_v1.get_workbench_plugin_asset(uuid, integer, text) FROM PUBLIC;

CREATE OR REPLACE FUNCTION yoao_settings_v1.set_workbench_plugin_status(
    p_installation_id uuid,
    p_status text
) RETURNS jsonb
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog', 'yoao_settings_v1'
    AS $$
DECLARE
    v_row yoao_settings_v1.workbench_plugin_installations%ROWTYPE;
BEGIN
    UPDATE yoao_settings_v1.workbench_plugin_installations
    SET status = p_status,
        revision = revision + 1,
        updated_at = pg_catalog.now()
    WHERE installation_id = p_installation_id
    RETURNING * INTO v_row;
    IF NOT FOUND THEN
        RETURN NULL;
    END IF;
    RETURN yoao_settings_v1._workbench_plugin_row_json(v_row);
END;
$$;

REVOKE ALL ON FUNCTION yoao_settings_v1.set_workbench_plugin_status(uuid, text) FROM PUBLIC;

CREATE OR REPLACE FUNCTION yoao_settings_v1.delete_workbench_plugin(
    p_installation_id uuid
) RETURNS boolean
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog', 'yoao_settings_v1'
    AS $$
BEGIN
    DELETE FROM yoao_settings_v1.workbench_plugin_installations
    WHERE installation_id = p_installation_id;
    RETURN FOUND;
END;
$$;

REVOKE ALL ON FUNCTION yoao_settings_v1.delete_workbench_plugin(uuid) FROM PUBLIC;

CREATE OR REPLACE FUNCTION yoao_settings_v1.set_project_workbench_plugin_binding(
    p_project_id uuid,
    p_installation_id uuid,
    p_enabled boolean,
    p_updated_by uuid
) RETURNS jsonb
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog', 'yoao_settings_v1'
    AS $$
BEGIN
    PERFORM 1 FROM yoao_settings_v1.workbench_plugin_installations
    WHERE installation_id = p_installation_id
    FOR UPDATE;
    IF NOT FOUND THEN
        RETURN NULL;
    END IF;
    INSERT INTO yoao_settings_v1.project_workbench_plugins (
        project_id, installation_id, enabled, updated_by, updated_at
    ) VALUES (
        p_project_id, p_installation_id, coalesce(p_enabled, false), p_updated_by, pg_catalog.now()
    )
    ON CONFLICT (project_id, installation_id) DO UPDATE SET
        enabled = EXCLUDED.enabled,
        updated_by = EXCLUDED.updated_by,
        updated_at = pg_catalog.now();
    RETURN pg_catalog.jsonb_build_object(
        'project_id', p_project_id::text,
        'installation_id', p_installation_id::text,
        'enabled', coalesce(p_enabled, false)
    );
END;
$$;

REVOKE ALL ON FUNCTION yoao_settings_v1.set_project_workbench_plugin_binding(uuid, uuid, boolean, uuid) FROM PUBLIC;

CREATE OR REPLACE FUNCTION yoao_settings_v1.list_project_workbench_plugins(
    p_project_id uuid
) RETURNS SETOF jsonb
    LANGUAGE sql STABLE SECURITY DEFINER
    SET search_path TO 'pg_catalog', 'yoao_settings_v1'
    AS $$
    SELECT yoao_settings_v1._workbench_plugin_row_json(w)
    FROM yoao_settings_v1.workbench_plugin_installations AS w
    INNER JOIN yoao_settings_v1.project_workbench_plugins AS b
            ON b.installation_id = w.installation_id
    WHERE b.project_id = p_project_id
      AND b.enabled = true
      AND w.status = 'active'
    ORDER BY w.created_at ASC, w.installation_id ASC;
$$;

REVOKE ALL ON FUNCTION yoao_settings_v1.list_project_workbench_plugins(uuid) FROM PUBLIC;

CREATE OR REPLACE FUNCTION yoao_settings_v1.list_workbench_plugin_project_bindings(
    p_installation_id uuid
) RETURNS SETOF jsonb
    LANGUAGE sql STABLE SECURITY DEFINER
    SET search_path TO 'pg_catalog', 'yoao_settings_v1'
    AS $$
    SELECT pg_catalog.jsonb_build_object(
        'project_id', b.project_id::text,
        'installation_id', b.installation_id::text,
        'enabled', b.enabled,
        'updated_at', b.updated_at
    )
    FROM yoao_settings_v1.project_workbench_plugins AS b
    WHERE b.installation_id = p_installation_id
    ORDER BY b.project_id ASC;
$$;

REVOKE ALL ON FUNCTION yoao_settings_v1.list_workbench_plugin_project_bindings(uuid) FROM PUBLIC;

CREATE OR REPLACE FUNCTION yoao_settings_v1.delete_unreferenced_plugin_icon(
    p_sha256 text,
    p_active_icon_urls text[] DEFAULT ARRAY[]::text[]
) RETURNS boolean
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog', 'pg_temp'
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
        SELECT 1 FROM yoao_settings_v1.workbench_plugin_installations
        WHERE icon_url = v_icon_url OR previous_snapshot_json ->> 'icon_url' = v_icon_url
    ) THEN
        RETURN false;
    END IF;
    IF yoao_inference_topology_v1.plugin_icon_referenced(v_icon_url) THEN
        RETURN false;
    END IF;
    IF yoao_labeling_v1.plugin_icon_referenced(v_icon_url) THEN
        RETURN false;
    END IF;
    IF yoao_learning_v1.plugin_icon_referenced(v_icon_url) THEN
        RETURN false;
    END IF;
    IF yoao_identity_v1.plugin_icon_referenced(v_icon_url) THEN
        RETURN false;
    END IF;

    DELETE FROM yoao_settings_v1.plugin_icons WHERE sha256 = p_sha256;
    RETURN true;
END;
$$;

REVOKE ALL ON FUNCTION yoao_settings_v1.delete_unreferenced_plugin_icon(text, text[]) FROM PUBLIC;

CREATE TABLE yoao_settings_v1.managed_panel_approvals (
    job_id uuid PRIMARY KEY,
    installation_id uuid UNIQUE,
    approved_by uuid NOT NULL,
    approved_at timestamptz NOT NULL DEFAULT now(),
    approval jsonb NOT NULL,
    scripts jsonb NOT NULL
);

CREATE FUNCTION yoao_settings_v1.approve_managed_panels(
    p_job uuid, p_actor uuid, p_approval jsonb, p_scripts jsonb
) RETURNS void LANGUAGE sql SECURITY DEFINER SET search_path = pg_catalog AS $$
    INSERT INTO yoao_settings_v1.managed_panel_approvals(job_id, approved_by, approval, scripts)
    VALUES (p_job, p_actor, p_approval, p_scripts);
$$;

CREATE FUNCTION yoao_settings_v1.bind_managed_panels(p_job uuid, p_installation uuid)
RETURNS jsonb LANGUAGE sql SECURITY DEFINER SET search_path = pg_catalog AS $$
    UPDATE yoao_settings_v1.managed_panel_approvals SET installation_id = p_installation
    WHERE job_id = p_job AND (installation_id IS NULL OR installation_id = p_installation)
    RETURNING approval;
$$;

CREATE FUNCTION yoao_settings_v1.managed_panel_approval(p_installation uuid, p_panel text)
RETURNS jsonb LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog AS $$
    SELECT approval || jsonb_build_object('job_id', job_id, 'script', scripts -> p_panel)
    FROM yoao_settings_v1.managed_panel_approvals WHERE installation_id = p_installation;
$$;

REVOKE ALL ON yoao_settings_v1.managed_panel_approvals FROM PUBLIC;
REVOKE ALL ON FUNCTION yoao_settings_v1.approve_managed_panels(uuid,uuid,jsonb,jsonb),
    yoao_settings_v1.bind_managed_panels(uuid,uuid),
    yoao_settings_v1.managed_panel_approval(uuid,text) FROM PUBLIC;

DO $migration$
DECLARE
    command regprocedure := 'yoao_inference_topology_v1.command_plugin_installation(uuid,integer,text,text)';
    routine regprocedure;
    definition text;
    projection text := $sql$- ARRAY['installation_id','registry_id','resource'$sql$;
    allowed text := $sql$OR evidence - ARRAY['installation_id','registry_id','pid','pgid','start_ticks','launch_generation','python_executable','venv_path','entrypoint','lockfile_sha256','entrypoint_sha256','resource']$sql$;
BEGIN
    FOREACH routine IN ARRAY ARRAY[
        command,
        'yoao_inference_topology_v1.authorize_plugin_routing_replacement(uuid,integer,uuid,text,text,text)'::regprocedure,
        'yoao_inference_backend_endpoint_v1.open_installation_terminal_endpoint(uuid,uuid,text,text,text)'::regprocedure,
        'yoao_inference_gpu_v1.gpu_authority_step(text,text)'::regprocedure,
        'yoao_inference_gpu_v1.gpu_plugin_retirement_closure(uuid,text,bigint)'::regprocedure,
        'yoao_inference_gpu_v1.gpu_plugin_terminal_proof_valid(uuid,jsonb)'::regprocedure
    ] LOOP
        definition := pg_get_functiondef(routine);
        IF strpos(definition, projection) = 0 THEN
            RAISE EXCEPTION 'Missing UV process projection in %', routine;
        END IF;
        definition := replace(definition, projection, projection || $sql$,'source_tree_sha256'$sql$);
        IF routine = command THEN
            IF strpos(definition, allowed) = 0 THEN
                RAISE EXCEPTION 'Missing UV launch allowlist in %', routine;
            END IF;
            definition := replace(definition, allowed, $sql$OR (evidence ? 'source_tree_sha256' AND (
                    jsonb_typeof(evidence->'source_tree_sha256') IS DISTINCT FROM 'string'
                    OR evidence->>'source_tree_sha256' !~ '^[0-9a-f]{64}$'))
               $sql$ || replace(allowed, 'evidence - ARRAY', $sql$evidence - 'source_tree_sha256' - ARRAY$sql$));
        END IF;
        EXECUTE definition;
    END LOOP;
END;
$migration$;
