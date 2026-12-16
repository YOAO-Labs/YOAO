CREATE TABLE yoao_labeling_v1.builtin_format_states (
    format_id text PRIMARY KEY
        CHECK (format_id ~ '^[a-z][a-z0-9_-]{1,63}$'),
    status text NOT NULL
        CHECK (status IN ('active', 'disabled')),
    revision integer NOT NULL DEFAULT 1
        CHECK (revision >= 1),
    updated_at timestamptz NOT NULL DEFAULT pg_catalog.now(),
    disabled_at timestamptz
);
-- aap-statement-break
REVOKE ALL ON TABLE yoao_labeling_v1.builtin_format_states FROM PUBLIC;
-- aap-statement-break
CREATE OR REPLACE FUNCTION yoao_labeling_v1.list_builtin_format_states()
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, yoao_labeling_v1
AS $$
DECLARE
    v_items jsonb;
BEGIN
    SELECT COALESCE(
        pg_catalog.jsonb_agg(
            pg_catalog.jsonb_build_object(
                'format_id', s.format_id,
                'status', s.status,
                'revision', s.revision,
                'updated_at', s.updated_at,
                'disabled_at', s.disabled_at
            )
            ORDER BY s.format_id
        ),
        '[]'::jsonb
    )
    INTO v_items
    FROM yoao_labeling_v1.builtin_format_states s;
    RETURN v_items;
END;
$$;
-- aap-statement-break
CREATE OR REPLACE FUNCTION yoao_labeling_v1.get_builtin_format_state(
    p_format_id text
) RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, yoao_labeling_v1
AS $$
DECLARE
    v_row yoao_labeling_v1.builtin_format_states%ROWTYPE;
BEGIN
    SELECT * INTO v_row
    FROM yoao_labeling_v1.builtin_format_states
    WHERE format_id = p_format_id;
    IF NOT FOUND THEN
        RETURN NULL;
    END IF;
    RETURN pg_catalog.jsonb_build_object(
        'format_id', v_row.format_id,
        'status', v_row.status,
        'revision', v_row.revision,
        'updated_at', v_row.updated_at,
        'disabled_at', v_row.disabled_at
    );
END;
$$;
-- aap-statement-break
CREATE OR REPLACE FUNCTION yoao_labeling_v1.transition_builtin_format_state(
    p_input jsonb
) RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, yoao_labeling_v1
AS $$
DECLARE
    v_format_id text := p_input->>'format_id';
    v_expected_revision_raw text := p_input->>'expected_revision';
    v_expected_revision integer;
    v_target_status text := p_input->>'target_status';
    v_row yoao_labeling_v1.builtin_format_states%ROWTYPE;
    v_now timestamptz := pg_catalog.now();
BEGIN
    IF v_format_id IS NULL OR v_format_id !~ '^[a-z][a-z0-9_-]{1,63}$' THEN
        RAISE EXCEPTION 'invalid format_id' USING ERRCODE = '22023';
    END IF;
    IF v_expected_revision_raw IS NULL OR v_expected_revision_raw !~ '^[0-9]+$' THEN
        RAISE EXCEPTION 'expected_revision is required' USING ERRCODE = '22023';
    END IF;
    v_expected_revision := v_expected_revision_raw::integer;
    IF v_expected_revision < 1 THEN
        RAISE EXCEPTION 'expected_revision must be >= 1' USING ERRCODE = '22023';
    END IF;
    IF v_target_status IS NULL OR v_target_status NOT IN ('active', 'disabled') THEN
        RAISE EXCEPTION 'invalid target_status' USING ERRCODE = '22023';
    END IF;

    INSERT INTO yoao_labeling_v1.builtin_format_states (
        format_id,
        status,
        revision,
        updated_at,
        disabled_at
    ) VALUES (
        v_format_id,
        'active',
        1,
        v_now,
        NULL
    )
    ON CONFLICT (format_id) DO NOTHING;

    SELECT * INTO v_row
    FROM yoao_labeling_v1.builtin_format_states
    WHERE format_id = v_format_id
    FOR UPDATE;

    IF v_row.revision <> v_expected_revision THEN
        RAISE EXCEPTION 'format_adapter_revision_conflict' USING ERRCODE = '40001';
    END IF;
    IF v_row.status = v_target_status THEN
        RAISE EXCEPTION 'format_adapter_status_unchanged' USING ERRCODE = '22023';
    END IF;

    UPDATE yoao_labeling_v1.builtin_format_states
    SET
        status = v_target_status,
        revision = v_row.revision + 1,
        updated_at = v_now,
        disabled_at = CASE
            WHEN v_target_status = 'disabled' THEN v_now
            ELSE NULL
        END
    WHERE format_id = v_format_id
    RETURNING * INTO v_row;

    RETURN pg_catalog.jsonb_build_object(
        'format_id', v_row.format_id,
        'status', v_row.status,
        'revision', v_row.revision,
        'updated_at', v_row.updated_at,
        'disabled_at', v_row.disabled_at
    );
END;
$$;
-- aap-statement-break
REVOKE ALL ON FUNCTION yoao_labeling_v1.list_builtin_format_states() FROM PUBLIC;
-- aap-statement-break
REVOKE ALL ON FUNCTION yoao_labeling_v1.get_builtin_format_state(text) FROM PUBLIC;
-- aap-statement-break
REVOKE ALL ON FUNCTION yoao_labeling_v1.transition_builtin_format_state(jsonb) FROM PUBLIC;
-- aap-statement-break
DO $$
DECLARE
    v_grantee name;
BEGIN
    IF EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = 'application_role') THEN
        GRANT USAGE ON SCHEMA yoao_labeling_v1 TO application_role;
        GRANT EXECUTE ON FUNCTION yoao_labeling_v1.list_builtin_format_states() TO application_role;
        GRANT EXECUTE ON FUNCTION yoao_labeling_v1.get_builtin_format_state(text) TO application_role;
        GRANT EXECUTE ON FUNCTION yoao_labeling_v1.transition_builtin_format_state(jsonb) TO application_role;
    END IF;
    FOR v_grantee IN
        SELECT DISTINCT r.rolname
        FROM pg_catalog.pg_proc AS p
        JOIN pg_catalog.pg_namespace AS n ON n.oid = p.pronamespace
        CROSS JOIN LATERAL pg_catalog.aclexplode(COALESCE(p.proacl, ARRAY[]::aclitem[])) AS acl
        JOIN pg_catalog.pg_roles AS r ON r.oid = acl.grantee
        WHERE n.nspname = 'yoao_labeling_v1'
          AND p.proname = 'list_format_adapter_plugins'
          AND acl.privilege_type = 'EXECUTE'
          AND acl.grantee <> 0
          AND acl.grantee <> p.proowner
    LOOP
        EXECUTE pg_catalog.format(
            'GRANT EXECUTE ON FUNCTION '
            'yoao_labeling_v1.list_builtin_format_states(), '
            'yoao_labeling_v1.get_builtin_format_state(text), '
            'yoao_labeling_v1.transition_builtin_format_state(jsonb) TO %I',
            v_grantee
        );
    END LOOP;
END
$$;
