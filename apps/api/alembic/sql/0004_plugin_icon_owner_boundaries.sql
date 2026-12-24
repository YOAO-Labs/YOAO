CREATE OR REPLACE FUNCTION yoao_inference_topology_v1.plugin_icon_referenced(
    p_icon_url text
) RETURNS boolean
    LANGUAGE sql STABLE SECURITY DEFINER
    SET search_path TO 'pg_catalog', 'pg_temp'
    AS $$
    SELECT p_icon_url IS NOT NULL AND EXISTS (
        SELECT 1
        FROM public.ml_backend_registry
        WHERE extra_params #>> '{plugin,icon_url}' = p_icon_url
    );
$$;

REVOKE ALL ON FUNCTION yoao_inference_topology_v1.plugin_icon_referenced(text) FROM PUBLIC;

CREATE OR REPLACE FUNCTION yoao_labeling_v1.plugin_icon_referenced(
    p_icon_url text
) RETURNS boolean
    LANGUAGE sql STABLE SECURITY DEFINER
    SET search_path TO 'pg_catalog', 'pg_temp'
    AS $$
    SELECT p_icon_url IS NOT NULL AND EXISTS (
        SELECT 1
        FROM yoao_labeling_v1.format_adapter_plugins
        WHERE icon_url = p_icon_url
    );
$$;

REVOKE ALL ON FUNCTION yoao_labeling_v1.plugin_icon_referenced(text) FROM PUBLIC;

CREATE OR REPLACE FUNCTION yoao_learning_v1.plugin_icon_referenced(
    p_icon_url text
) RETURNS boolean
    LANGUAGE sql STABLE SECURITY DEFINER
    SET search_path TO 'pg_catalog', 'pg_temp'
    AS $$
    SELECT p_icon_url IS NOT NULL AND EXISTS (
        SELECT 1
        FROM yoao_learning_v1.trainer_plugins
        WHERE icon_url = p_icon_url
           OR candidate_payload #>> '{registration,icon_url}' = p_icon_url
    );
$$;

REVOKE ALL ON FUNCTION yoao_learning_v1.plugin_icon_referenced(text) FROM PUBLIC;

CREATE OR REPLACE FUNCTION yoao_identity_v1.plugin_icon_referenced(
    p_icon_url text
) RETURNS boolean
    LANGUAGE sql STABLE SECURITY DEFINER
    SET search_path TO 'pg_catalog', 'pg_temp'
    AS $$
    SELECT p_icon_url IS NOT NULL AND EXISTS (
        SELECT 1
        FROM public.identity_account_preferences AS u,
             pg_catalog.jsonb_array_elements(
                 CASE
                     WHEN pg_catalog.jsonb_typeof(u.preferences #> '{ui,custom_url_plugins}') = 'array'
                     THEN u.preferences #> '{ui,custom_url_plugins}'
                     ELSE '[]'::jsonb
                 END
             ) AS elem
        WHERE elem ->> 'icon_url' = p_icon_url
    );
$$;

REVOKE ALL ON FUNCTION yoao_identity_v1.plugin_icon_referenced(text) FROM PUBLIC;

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
