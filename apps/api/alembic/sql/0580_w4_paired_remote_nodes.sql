CREATE TABLE IF NOT EXISTS yoao_inference_topology_v1.remote_compute_nodes (
    id uuid PRIMARY KEY,
    name text NOT NULL,
    ssh_host text NOT NULL,
    ssh_port integer NOT NULL DEFAULT 22 CHECK (ssh_port BETWEEN 1 AND 65535),
    ssh_username text NOT NULL,
    host_key_fingerprint text NOT NULL,
    host_key_type text NOT NULL DEFAULT '',
    last_observed_fingerprint text,
    ssh_public_key text NOT NULL,
    ssh_key_fingerprint text NOT NULL,
    ssh_key_comment text NOT NULL,
    ssh_private_key_ciphertext text NOT NULL DEFAULT '',
    key_generation integer NOT NULL DEFAULT 1 CHECK (key_generation >= 1),
    status text NOT NULL CHECK (
        status IN (
            'pending_pair',
            'paired',
            'fingerprint_mismatch',
            'revoked_local',
            'cleanup_pending',
            'unpaired'
        )
    ),
    remote_cleanup_status text NOT NULL DEFAULT 'none' CHECK (
        remote_cleanup_status IN ('none', 'pending', 'verified', 'failed')
    ),
    remote_cleanup_error text,
    remote_cleanup_verified_at timestamptz,
    paired_at timestamptz,
    revoked_at timestamptz,
    last_verified_at timestamptz,
    created_by_user_id uuid,
    created_at timestamptz NOT NULL DEFAULT now(),
    updated_at timestamptz NOT NULL DEFAULT now()
);
-- aap-statement-break
CREATE UNIQUE INDEX IF NOT EXISTS uq_remote_compute_nodes_active_endpoint
    ON yoao_inference_topology_v1.remote_compute_nodes (lower(ssh_host), ssh_port, ssh_username)
    WHERE status IN ('pending_pair', 'paired', 'fingerprint_mismatch');
-- aap-statement-break
REVOKE ALL ON TABLE yoao_inference_topology_v1.remote_compute_nodes FROM PUBLIC;
-- aap-statement-break
CREATE OR REPLACE FUNCTION yoao_inference_topology_v1._remote_compute_node_projection(
    p_row yoao_inference_topology_v1.remote_compute_nodes,
    p_include_secret boolean DEFAULT false
)
RETURNS jsonb
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = pg_catalog, public
AS $$
DECLARE
    v_doc jsonb;
BEGIN
    IF p_row.id IS NULL THEN
        RETURN NULL;
    END IF;
    v_doc := jsonb_build_object(
        'id', p_row.id::text,
        'name', p_row.name,
        'ssh_host', p_row.ssh_host,
        'ssh_port', p_row.ssh_port,
        'ssh_username', p_row.ssh_username,
        'host_key_fingerprint', p_row.host_key_fingerprint,
        'host_key_type', p_row.host_key_type,
        'last_observed_fingerprint', p_row.last_observed_fingerprint,
        'ssh_public_key', p_row.ssh_public_key,
        'ssh_key_fingerprint', p_row.ssh_key_fingerprint,
        'ssh_key_comment', p_row.ssh_key_comment,
        'key_generation', p_row.key_generation,
        'status', p_row.status,
        'remote_cleanup_status', p_row.remote_cleanup_status,
        'remote_cleanup_error', p_row.remote_cleanup_error,
        'remote_cleanup_verified_at', p_row.remote_cleanup_verified_at,
        'paired_at', p_row.paired_at,
        'revoked_at', p_row.revoked_at,
        'last_verified_at', p_row.last_verified_at,
        'created_by_user_id', CASE WHEN p_row.created_by_user_id IS NULL THEN NULL ELSE p_row.created_by_user_id::text END,
        'created_at', p_row.created_at,
        'updated_at', p_row.updated_at,
        'has_private_key', length(trim(COALESCE(p_row.ssh_private_key_ciphertext, ''))) > 0
    );
    IF p_include_secret THEN
        v_doc := v_doc || jsonb_build_object(
            'ssh_private_key_ciphertext', p_row.ssh_private_key_ciphertext
        );
    END IF;
    RETURN v_doc;
END;
$$;
-- aap-statement-break
REVOKE ALL ON FUNCTION yoao_inference_topology_v1._remote_compute_node_projection(
    yoao_inference_topology_v1.remote_compute_nodes,
    boolean
) FROM PUBLIC;
-- aap-statement-break
CREATE OR REPLACE FUNCTION yoao_inference_topology_v1.list_remote_compute_nodes(
    p_include_unpaired boolean DEFAULT false
)
RETURNS jsonb
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = pg_catalog, public
AS $$
    SELECT COALESCE(
        jsonb_agg(
            yoao_inference_topology_v1._remote_compute_node_projection(n, false)
            ORDER BY n.updated_at DESC, n.created_at DESC
        ),
        '[]'::jsonb
    )
    FROM yoao_inference_topology_v1.remote_compute_nodes AS n
    WHERE p_include_unpaired OR n.status <> 'unpaired';
$$;
-- aap-statement-break
CREATE OR REPLACE FUNCTION yoao_inference_topology_v1.get_remote_compute_node(
    p_node_id uuid
)
RETURNS jsonb
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = pg_catalog, public
AS $$
    SELECT yoao_inference_topology_v1._remote_compute_node_projection(n, false)
    FROM yoao_inference_topology_v1.remote_compute_nodes AS n
    WHERE n.id = p_node_id;
$$;
-- aap-statement-break
CREATE OR REPLACE FUNCTION yoao_inference_topology_v1.get_remote_compute_node_secret(
    p_node_id uuid
)
RETURNS jsonb
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = pg_catalog, public
AS $$
    SELECT yoao_inference_topology_v1._remote_compute_node_projection(n, true)
    FROM yoao_inference_topology_v1.remote_compute_nodes AS n
    WHERE n.id = p_node_id;
$$;
-- aap-statement-break
CREATE OR REPLACE FUNCTION yoao_inference_topology_v1.upsert_remote_compute_node(
    p_payload jsonb
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public
AS $$
DECLARE
    v_id uuid := COALESCE((p_payload->>'id')::uuid, gen_random_uuid());
    v_name text := btrim(COALESCE(p_payload->>'name', ''));
    v_host text := btrim(COALESCE(p_payload->>'ssh_host', ''));
    v_port integer := COALESCE((p_payload->>'ssh_port')::integer, 22);
    v_user text := btrim(COALESCE(p_payload->>'ssh_username', ''));
    v_host_fp text := btrim(COALESCE(p_payload->>'host_key_fingerprint', ''));
    v_host_type text := btrim(COALESCE(p_payload->>'host_key_type', ''));
    v_pub text := btrim(COALESCE(p_payload->>'ssh_public_key', ''));
    v_key_fp text := btrim(COALESCE(p_payload->>'ssh_key_fingerprint', ''));
    v_comment text := btrim(COALESCE(p_payload->>'ssh_key_comment', ''));
    v_cipher text := COALESCE(p_payload->>'ssh_private_key_ciphertext', '');
    v_status text := COALESCE(p_payload->>'status', 'paired');
    v_created_by uuid := NULLIF(p_payload->>'created_by_user_id', '')::uuid;
    v_now timestamptz := now();
    v_existing yoao_inference_topology_v1.remote_compute_nodes%ROWTYPE;
    v_saved yoao_inference_topology_v1.remote_compute_nodes%ROWTYPE;
BEGIN
    IF v_name = '' OR v_host = '' OR v_user = '' OR v_host_fp = '' OR v_pub = '' OR v_key_fp = '' OR v_comment = '' THEN
        RAISE EXCEPTION 'invalid_remote_compute_node_payload';
    END IF;
    SELECT * INTO v_existing
    FROM yoao_inference_topology_v1.remote_compute_nodes
    WHERE id = v_id
    FOR UPDATE;

    IF NOT FOUND THEN
        SELECT * INTO v_existing
        FROM yoao_inference_topology_v1.remote_compute_nodes
        WHERE lower(ssh_host) = lower(v_host)
          AND ssh_port = v_port
          AND ssh_username = v_user
          AND status IN ('pending_pair', 'paired', 'fingerprint_mismatch')
        FOR UPDATE;
    END IF;

    IF FOUND THEN
        UPDATE yoao_inference_topology_v1.remote_compute_nodes
        SET name = v_name,
            ssh_host = v_host,
            ssh_port = v_port,
            ssh_username = v_user,
            host_key_fingerprint = v_host_fp,
            host_key_type = v_host_type,
            last_observed_fingerprint = NULL,
            ssh_public_key = v_pub,
            ssh_key_fingerprint = v_key_fp,
            ssh_key_comment = v_comment,
            ssh_private_key_ciphertext = v_cipher,
            key_generation = v_existing.key_generation + 1,
            status = v_status,
            remote_cleanup_status = 'none',
            remote_cleanup_error = NULL,
            remote_cleanup_verified_at = NULL,
            paired_at = CASE WHEN v_status = 'paired' THEN v_now ELSE paired_at END,
            revoked_at = NULL,
            last_verified_at = CASE WHEN v_status = 'paired' THEN v_now ELSE last_verified_at END,
            updated_at = v_now
        WHERE id = v_existing.id
        RETURNING * INTO v_saved;
    ELSE
        INSERT INTO yoao_inference_topology_v1.remote_compute_nodes (
            id,
            name,
            ssh_host,
            ssh_port,
            ssh_username,
            host_key_fingerprint,
            host_key_type,
            last_observed_fingerprint,
            ssh_public_key,
            ssh_key_fingerprint,
            ssh_key_comment,
            ssh_private_key_ciphertext,
            key_generation,
            status,
            remote_cleanup_status,
            paired_at,
            last_verified_at,
            created_by_user_id,
            created_at,
            updated_at
        ) VALUES (
            v_id,
            v_name,
            v_host,
            v_port,
            v_user,
            v_host_fp,
            v_host_type,
            NULL,
            v_pub,
            v_key_fp,
            v_comment,
            v_cipher,
            1,
            v_status,
            'none',
            CASE WHEN v_status = 'paired' THEN v_now ELSE NULL END,
            CASE WHEN v_status = 'paired' THEN v_now ELSE NULL END,
            v_created_by,
            v_now,
            v_now
        )
        RETURNING * INTO v_saved;
    END IF;
    RETURN yoao_inference_topology_v1._remote_compute_node_projection(v_saved, false);
END;
$$;
-- aap-statement-break
CREATE OR REPLACE FUNCTION yoao_inference_topology_v1.confirm_remote_compute_node_pair(
    p_node_id uuid
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public
AS $$
DECLARE
    v_now timestamptz := now();
    v_saved yoao_inference_topology_v1.remote_compute_nodes%ROWTYPE;
BEGIN
    UPDATE yoao_inference_topology_v1.remote_compute_nodes
    SET status = 'paired',
        last_observed_fingerprint = NULL,
        paired_at = COALESCE(paired_at, v_now),
        last_verified_at = v_now,
        revoked_at = NULL,
        remote_cleanup_status = 'none',
        remote_cleanup_error = NULL,
        updated_at = v_now
    WHERE id = p_node_id
      AND length(trim(COALESCE(ssh_private_key_ciphertext, ''))) > 0
      AND status IN ('pending_pair', 'paired')
    RETURNING * INTO v_saved;
    IF NOT FOUND THEN
        RETURN NULL;
    END IF;
    RETURN yoao_inference_topology_v1._remote_compute_node_projection(v_saved, false);
END;
$$;
-- aap-statement-break
CREATE OR REPLACE FUNCTION yoao_inference_topology_v1.mark_remote_compute_node_fingerprint_mismatch(
    p_node_id uuid,
    p_observed_fingerprint text
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public
AS $$
DECLARE
    v_saved yoao_inference_topology_v1.remote_compute_nodes%ROWTYPE;
BEGIN
    UPDATE yoao_inference_topology_v1.remote_compute_nodes
    SET status = 'fingerprint_mismatch',
        last_observed_fingerprint = NULLIF(btrim(COALESCE(p_observed_fingerprint, '')), ''),
        updated_at = now()
    WHERE id = p_node_id
      AND status IN ('pending_pair', 'paired', 'fingerprint_mismatch')
    RETURNING * INTO v_saved;
    IF NOT FOUND THEN
        RETURN NULL;
    END IF;
    RETURN yoao_inference_topology_v1._remote_compute_node_projection(v_saved, false);
END;
$$;
-- aap-statement-break
CREATE OR REPLACE FUNCTION yoao_inference_topology_v1.revoke_remote_compute_node(
    p_node_id uuid,
    p_status text,
    p_cleanup_status text,
    p_cleanup_error text DEFAULT NULL
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public
AS $$
DECLARE
    v_now timestamptz := now();
    v_saved yoao_inference_topology_v1.remote_compute_nodes%ROWTYPE;
BEGIN
    IF p_status NOT IN ('revoked_local', 'cleanup_pending', 'unpaired') THEN
        RAISE EXCEPTION 'invalid_revoke_status';
    END IF;
    IF p_cleanup_status NOT IN ('none', 'pending', 'verified', 'failed') THEN
        RAISE EXCEPTION 'invalid_cleanup_status';
    END IF;
    UPDATE yoao_inference_topology_v1.remote_compute_nodes
    SET ssh_private_key_ciphertext = '',
        key_generation = key_generation + 1,
        status = p_status,
        revoked_at = COALESCE(revoked_at, v_now),
        remote_cleanup_status = p_cleanup_status,
        remote_cleanup_error = NULLIF(btrim(COALESCE(p_cleanup_error, '')), ''),
        remote_cleanup_verified_at = CASE
            WHEN p_cleanup_status = 'verified' THEN v_now
            ELSE remote_cleanup_verified_at
        END,
        updated_at = v_now
    WHERE id = p_node_id
    RETURNING * INTO v_saved;
    IF NOT FOUND THEN
        RETURN NULL;
    END IF;
    RETURN yoao_inference_topology_v1._remote_compute_node_projection(v_saved, false);
END;
$$;
-- aap-statement-break
CREATE OR REPLACE FUNCTION yoao_inference_topology_v1.has_encrypted_remote_node_keys()
RETURNS boolean
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = pg_catalog, public
AS $$
    SELECT EXISTS (
        SELECT 1
        FROM yoao_inference_topology_v1.remote_compute_nodes
        WHERE length(trim(COALESCE(ssh_private_key_ciphertext, ''))) > 0
          AND status IN ('pending_pair', 'paired', 'fingerprint_mismatch')
    );
$$;
-- aap-statement-break
REVOKE ALL ON FUNCTION yoao_inference_topology_v1.list_remote_compute_nodes(boolean) FROM PUBLIC;
-- aap-statement-break
REVOKE ALL ON FUNCTION yoao_inference_topology_v1.get_remote_compute_node(uuid) FROM PUBLIC;
-- aap-statement-break
REVOKE ALL ON FUNCTION yoao_inference_topology_v1.get_remote_compute_node_secret(uuid) FROM PUBLIC;
-- aap-statement-break
REVOKE ALL ON FUNCTION yoao_inference_topology_v1.upsert_remote_compute_node(jsonb) FROM PUBLIC;
-- aap-statement-break
REVOKE ALL ON FUNCTION yoao_inference_topology_v1.confirm_remote_compute_node_pair(uuid) FROM PUBLIC;
-- aap-statement-break
REVOKE ALL ON FUNCTION yoao_inference_topology_v1.mark_remote_compute_node_fingerprint_mismatch(uuid, text) FROM PUBLIC;
-- aap-statement-break
REVOKE ALL ON FUNCTION yoao_inference_topology_v1.revoke_remote_compute_node(uuid, text, text, text) FROM PUBLIC;
-- aap-statement-break
REVOKE ALL ON FUNCTION yoao_inference_topology_v1.has_encrypted_remote_node_keys() FROM PUBLIC;
