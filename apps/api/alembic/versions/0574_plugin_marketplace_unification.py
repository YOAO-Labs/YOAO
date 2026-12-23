"""Unify plugin installation, execution, notification channels and remote nodes."""

from alembic import op
from sqlalchemy import text

revision = "bo0574"
down_revision = "bo0573"
branch_labels = depends_on = None

_FORMAT = "yoao_labeling_v1.register_format_adapter_plugin(jsonb)"
_NOTIFICATION = "yoao_notifications_v1.list_notification_channels(boolean)"
_SETTINGS = "yoao_settings_v1.runtime_knob(text)"
_TRAINER = "yoao_learning_v1.enqueue_trainer_trial_job(jsonb)"
_PREPARE = "yoao_inference_topology_v1.prepare_plugin_installation(text)"
_COMMAND = (
    "yoao_inference_topology_v1.command_plugin_installation(uuid,integer,text,text)"
)
_SYNC = "public.sync_gpu_backend_membership()"

_ROUTING = "yoao_inference_routing_v1"
_TOPOLOGY = "yoao_inference_topology_v1"


def _install(reference: str, *statements: str) -> None:
    bind = op.get_bind()
    schema, owner, can_create = bind.execute(
        text(
            "SELECT pronamespace::regnamespace::text, quote_ident(pg_get_userbyid(proowner)), "
            "has_schema_privilege(proowner, pronamespace, 'CREATE') "
            "FROM pg_catalog.pg_proc WHERE oid = CAST(:sig AS regprocedure)"
        ),
        {"sig": reference},
    ).one()
    if not can_create:
        bind.exec_driver_sql(f"GRANT CREATE ON SCHEMA {schema} TO {owner}")
    bind.exec_driver_sql(f"SET LOCAL ROLE {owner}")
    for statement in statements:
        bind.exec_driver_sql(statement)
    bind.exec_driver_sql("RESET ROLE")
    if not can_create:
        bind.exec_driver_sql(f"REVOKE CREATE ON SCHEMA {schema} FROM {owner}")


def _grant_like(reference: str, *routines: str) -> None:
    bind = op.get_bind()
    roles = bind.execute(
        text(
            "SELECT DISTINCT quote_ident(pg_get_userbyid(acl.grantee)) "
            "FROM pg_catalog.pg_proc p, pg_catalog.aclexplode(p.proacl) AS acl "
            "WHERE p.oid = CAST(:sig AS regprocedure) AND acl.privilege_type = 'EXECUTE' "
            "AND acl.grantee NOT IN (0, p.proowner)"
        ),
        {"sig": reference},
    ).scalars()
    targets = ", ".join(routines)
    for role in roles:
        bind.exec_driver_sql(f"GRANT EXECUTE ON FUNCTION {targets} TO {role}")


def _patch(signature: str, *changes: tuple[str, str]) -> None:
    ddl = (
        op.get_bind()
        .execute(
            text("SELECT pg_catalog.pg_get_functiondef(CAST(:sig AS regprocedure))"),
            {"sig": signature},
        )
        .scalar_one()
    )
    for old, new in changes:
        if ddl.count(old) != 1:
            raise RuntimeError(f"Unexpected {signature} definition at {old[:80]}")
        ddl = ddl.replace(old, new, 1)
    _install(signature, ddl)


_OLD_OPTIONAL_BRANCH = (
    "    ELSIF v_operation IN ('create_imported_annotation', 'replace_imported_scene_track')\n"
    "       AND p_request ? 'owner_sensor_role' THEN\n"
    "        v_expected := v_expected || ARRAY['owner_sensor_role'];\n"
    "    END IF;"
)
_NEW_OPTIONAL_BRANCH = (
    "    ELSIF v_operation IN ('create_imported_annotation', 'replace_imported_scene_track')\n"
    "       AND p_request ? 'owner_sensor_role' THEN\n"
    "        v_expected := v_expected || ARRAY['owner_sensor_role'];\n"
    "    ELSIF v_operation = 'create_mask_format_import'\n"
    "       AND (p_request ? 'adapter_installation_id' OR p_request ? 'adapter_revision' OR p_request ? 'adapter_artifact_sha256') THEN\n"
    "        IF p_request ? 'adapter_installation_id' THEN\n"
    "            v_expected := v_expected || ARRAY['adapter_installation_id'];\n"
    "        END IF;\n"
    "        IF p_request ? 'adapter_revision' THEN\n"
    "            v_expected := v_expected || ARRAY['adapter_revision'];\n"
    "        END IF;\n"
    "        IF p_request ? 'adapter_artifact_sha256' THEN\n"
    "            v_expected := v_expected || ARRAY['adapter_artifact_sha256'];\n"
    "        END IF;\n"
    "    END IF;"
)
_OLD_INSERT_BLOCK = (
    "        INSERT INTO public.mask_format_imports(\n"
    "            id,project_id,requested_by_id,format_id,adapter_version,manifest_version,\n"
    "            staged_object_key,staging_ref,staged_sha256,mapping_json,options_json,mapping_digest,\n"
    "            options_digest,plan_json,plan_digest,token_hash,receipt_expires_at,status,result_json\n"
    "        ) VALUES (\n"
    "            (p_request ->> 'id')::uuid,(p_request ->> 'project_id')::uuid,\n"
    "            (p_request ->> 'requested_by_id')::uuid,p_request ->> 'format_id',\n"
    "            p_request ->> 'adapter_version',p_request ->> 'manifest_version',\n"
    "            p_request ->> 'staged_object_key',p_request -> 'staging_ref',p_request ->> 'staged_sha256',\n"
    "            p_request -> 'mapping_json',p_request -> 'options_json',\n"
    "            p_request ->> 'mapping_digest',p_request ->> 'options_digest',\n"
    "            p_request -> 'plan_json',p_request ->> 'plan_digest',p_request ->> 'token_hash',\n"
    "            (p_request ->> 'receipt_expires_at')::timestamptz,'staged',p_request -> 'result_json'\n"
    "        ) RETURNING * INTO v_mask_import;"
)
_NEW_INSERT_BLOCK = (
    "        INSERT INTO public.mask_format_imports(\n"
    "            id,project_id,requested_by_id,format_id,adapter_version,manifest_version,\n"
    "            adapter_installation_id,adapter_revision,adapter_artifact_sha256,\n"
    "            staged_object_key,staging_ref,staged_sha256,mapping_json,options_json,mapping_digest,\n"
    "            options_digest,plan_json,plan_digest,token_hash,receipt_expires_at,status,result_json\n"
    "        ) VALUES (\n"
    "            (p_request ->> 'id')::uuid,(p_request ->> 'project_id')::uuid,\n"
    "            (p_request ->> 'requested_by_id')::uuid,p_request ->> 'format_id',\n"
    "            p_request ->> 'adapter_version',p_request ->> 'manifest_version',\n"
    "            NULLIF(p_request ->> 'adapter_installation_id','')::uuid,\n"
    "            NULLIF(p_request ->> 'adapter_revision','')::integer,\n"
    "            NULLIF(p_request ->> 'adapter_artifact_sha256',''),\n"
    "            p_request ->> 'staged_object_key',p_request -> 'staging_ref',p_request ->> 'staged_sha256',\n"
    "            p_request -> 'mapping_json',p_request -> 'options_json',\n"
    "            p_request ->> 'mapping_digest',p_request ->> 'options_digest',\n"
    "            p_request -> 'plan_json',p_request ->> 'plan_digest',p_request ->> 'token_hash',\n"
    "            (p_request ->> 'receipt_expires_at')::timestamptz,'staged',p_request -> 'result_json'\n"
    "        ) RETURNING * INTO v_mask_import;"
)


def _format_adapters() -> None:
    _install(
        _FORMAT,
        "DROP FUNCTION IF EXISTS yoao_labeling_v1.open_format_adapter_plugin_secret(text);",
        r"""
ALTER TABLE yoao_labeling_v1.format_adapter_plugins
    ADD COLUMN installation_id uuid NOT NULL DEFAULT pg_catalog.gen_random_uuid(),
    ADD CONSTRAINT uq_format_adapter_plugins_installation_id UNIQUE (installation_id),
    ADD COLUMN plugin_id text,
    ADD COLUMN artifact_sha256 text,
    ADD COLUMN artifact_path text,
    ADD COLUMN entrypoint jsonb,
    ADD COLUMN source_origin jsonb,
    DROP COLUMN auth_token_ciphertext,
    DROP COLUMN auth_token_sha256,
    DROP COLUMN endpoint_url,
    DROP COLUMN mode;
""",
        r"""
UPDATE yoao_labeling_v1.format_adapter_plugins
SET
    status = 'retired',
    retired_at = COALESCE(retired_at, pg_catalog.now()),
    updated_at = pg_catalog.now()
WHERE protocol_version <> 'yoao-format-adapter/stdio-v1'
  AND status <> 'retired';
""",
        r"""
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
""",
        r"""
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
""",
        "REVOKE ALL ON TABLE yoao_labeling_v1.format_adapter_idempotency FROM PUBLIC;",
        r"""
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
""",
        r"""
REVOKE ALL ON FUNCTION yoao_labeling_v1._format_adapter_public_projection(
    yoao_labeling_v1.format_adapter_plugins
) FROM PUBLIC;
""",
        r"""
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
""",
        r"""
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
""",
        "REVOKE ALL ON FUNCTION yoao_labeling_v1.list_format_adapter_plugins(boolean) FROM PUBLIC;",
        "REVOKE ALL ON FUNCTION yoao_labeling_v1.get_format_adapter_plugin(text) FROM PUBLIC;",
        "REVOKE ALL ON FUNCTION yoao_labeling_v1.register_format_adapter_plugin(jsonb) FROM PUBLIC;",
        "REVOKE ALL ON FUNCTION yoao_labeling_v1.transition_format_adapter_plugin(jsonb) FROM PUBLIC;",
    )
    op.get_bind().exec_driver_sql(r"""
ALTER TABLE public.mask_format_imports
    ADD COLUMN adapter_installation_id uuid,
    ADD COLUMN adapter_revision integer,
    ADD COLUMN adapter_artifact_sha256 text,
    ADD CONSTRAINT ck_mask_format_imports_adapter_revision
        CHECK (adapter_revision IS NULL OR adapter_revision >= 1),
    ADD CONSTRAINT ck_mask_format_imports_adapter_artifact_sha256
        CHECK (adapter_artifact_sha256 IS NULL OR adapter_artifact_sha256 ~ '^sha256:[0-9a-f]{64}$');
""")
    _patch(
        "yoao_labeling_v1.annotation_transfer_command(jsonb)",
        (_OLD_OPTIONAL_BRANCH, _NEW_OPTIONAL_BRANCH),
        (_OLD_INSERT_BLOCK, _NEW_INSERT_BLOCK),
    )


def _built_in_channels() -> None:
    _install(
        _NOTIFICATION,
        r"""
DO $drop_constraints$
DECLARE
    v_conname name;
BEGIN
    FOR v_conname IN
        SELECT c.conname
        FROM pg_catalog.pg_constraint AS c
        JOIN pg_catalog.pg_class AS rel ON rel.oid = c.conrelid
        JOIN pg_catalog.pg_namespace AS ns ON ns.oid = rel.relnamespace
        WHERE ns.nspname = 'yoao_notifications_v1'
          AND rel.relname = 'notification_channels'
          AND c.contype = 'c'
          AND (
              pg_catalog.pg_get_constraintdef(c.oid) LIKE '%mode%'
              OR pg_catalog.pg_get_constraintdef(c.oid) LIKE '%status%'
              OR pg_catalog.pg_get_constraintdef(c.oid) LIKE '%builtin_driver%'
              OR pg_catalog.pg_get_constraintdef(c.oid) LIKE '%auth_token_ciphertext%'
          )
    LOOP
        EXECUTE pg_catalog.format(
            'ALTER TABLE yoao_notifications_v1.notification_channels DROP CONSTRAINT %I',
            v_conname
        );
    END LOOP;
END
$drop_constraints$;
""",
        r"""
ALTER TABLE yoao_notifications_v1.notification_channels
    ADD COLUMN IF NOT EXISTS config_ciphertext text,
    ADD COLUMN IF NOT EXISTS config_hint text,
    ADD COLUMN IF NOT EXISTS needs_reauth boolean NOT NULL DEFAULT false;
""",
        r"""
UPDATE yoao_notifications_v1.notification_channel_deliveries AS d
SET state = 'skipped',
    last_reason = 'legacy_channel_migrated',
    finished_at = pg_catalog.now(),
    worker_id = NULL,
    lease_id = NULL,
    lease_expires_at = NULL
FROM yoao_notifications_v1.notification_channels AS ch
WHERE d.channel_id = ch.channel_id
  AND ch.mode IN ('direct', 'managed')
  AND d.state = 'pending';
""",
        r"""
UPDATE yoao_notifications_v1.notification_channels
SET mode = 'builtin_org',
    builtin_driver = channel_id,
    source_tier = 'official',
    status = 'disabled',
    needs_reauth = true,
    config_ciphertext = NULL,
    config_hint = NULL,
    protocol_version = 'yoao-builtin-org-channel/v1',
    capabilities = '["deliver", "verify_address"]'::jsonb,
    disabled_at = COALESCE(disabled_at, pg_catalog.now()),
    retired_at = NULL,
    consecutive_auth_errors = 0,
    revision = revision + 1,
    updated_at = pg_catalog.now()
WHERE mode IN ('direct', 'managed')
  AND channel_id IN ('feishu_dm', 'dingtalk_dm', 'wecom_dm');
""",
        r"""
UPDATE yoao_notifications_v1.notification_channels
SET mode = 'retired_legacy',
    builtin_driver = NULL,
    status = 'retired',
    needs_reauth = false,
    config_ciphertext = NULL,
    config_hint = NULL,
    retired_at = COALESCE(retired_at, pg_catalog.now()),
    consecutive_auth_errors = 0,
    revision = revision + 1,
    updated_at = pg_catalog.now()
WHERE mode IN ('direct', 'managed');
""",
        "DROP FUNCTION IF EXISTS yoao_notifications_v1.register_notification_channel(jsonb);",
        "DROP FUNCTION IF EXISTS yoao_notifications_v1.open_notification_channel_secret(text);",
        r"""
CREATE OR REPLACE FUNCTION yoao_notifications_v1._channel_public_projection(
    p_row yoao_notifications_v1.notification_channels
)
RETURNS jsonb
LANGUAGE sql IMMUTABLE PARALLEL SAFE SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $function$
    SELECT pg_catalog.jsonb_build_object(
        'id', p_row.id,
        'channel_id', p_row.channel_id,
        'display_name', p_row.display_name,
        'description', p_row.description,
        'homepage', p_row.homepage,
        'source_tier', p_row.source_tier,
        'mode', p_row.mode,
        'builtin_driver', p_row.builtin_driver,
        'status', p_row.status,
        'revision', p_row.revision,
        'protocol_version', p_row.protocol_version,
        'capabilities', p_row.capabilities,
        'address_schema', p_row.address_schema,
        'has_config', (p_row.config_ciphertext IS NOT NULL),
        'config_hint', p_row.config_hint,
        'needs_reauth', p_row.needs_reauth,
        'rate_limit_per_minute', p_row.rate_limit_per_minute,
        'consecutive_auth_errors', p_row.consecutive_auth_errors,
        'created_at', pg_catalog.to_char(
            p_row.created_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"'
        ),
        'updated_at', pg_catalog.to_char(
            p_row.updated_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"'
        ),
        'disabled_at', CASE
            WHEN p_row.disabled_at IS NULL THEN NULL
            ELSE pg_catalog.to_char(
                p_row.disabled_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"'
            )
        END,
        'retired_at', CASE
            WHEN p_row.retired_at IS NULL THEN NULL
            ELSE pg_catalog.to_char(
                p_row.retired_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"'
            )
        END
    )
$function$;
""",
        r"""
REVOKE ALL ON FUNCTION yoao_notifications_v1._channel_public_projection(
    yoao_notifications_v1.notification_channels
) FROM PUBLIC;
""",
        r"""
ALTER TABLE yoao_notifications_v1.notification_channels
    DROP COLUMN IF EXISTS endpoint_url,
    DROP COLUMN IF EXISTS auth_token_ciphertext,
    DROP COLUMN IF EXISTS auth_token_sha256,
    DROP COLUMN IF EXISTS manifest;
""",
        r"""
INSERT INTO yoao_notifications_v1.notification_channels (
    channel_id,
    display_name,
    description,
    homepage,
    source_tier,
    mode,
    builtin_driver,
    status,
    protocol_version,
    capabilities,
    address_schema,
    rate_limit_per_minute,
    needs_reauth
) VALUES
(
    'feishu_dm',
    '飞书私信（组织内置）',
    '管理员填写飞书自建应用 App ID 与 App Secret 即可启用，成员绑定个人 open_id 接收互动卡片私信，无需部署容器。',
    'https://open.feishu.cn/document/',
    'official',
    'builtin_org',
    'feishu_dm',
    'disabled',
    'yoao-builtin-org-channel/v1',
    '["deliver", "verify_address"]'::jsonb,
    '{"type":"object","additionalProperties":false,"required":["open_id"],"properties":{"open_id":{"type":"string","title":"飞书 open_id","description":"您在飞书自建应用下的个人 open_id（通常以 ou_ 开头）。","placeholder":"ou_xxxxxxxxxxxxxxxx","pattern":"^ou_[A-Za-z0-9_-]{8,128}$","minLength":11,"maxLength":132}}}'::jsonb,
    60,
    false
),
(
    'dingtalk_dm',
    '钉钉企业通知（组织内置）',
    '管理员填写钉钉企业内部应用 AppKey、AppSecret 与 RobotCode 即可启用，成员绑定个人 user_id 接收单聊卡片，无需部署容器。',
    'https://open.dingtalk.com/document/',
    'official',
    'builtin_org',
    'dingtalk_dm',
    'disabled',
    'yoao-builtin-org-channel/v1',
    '["deliver", "verify_address"]'::jsonb,
    '{"type":"object","additionalProperties":false,"required":["user_id"],"properties":{"user_id":{"type":"string","title":"钉钉 user_id","description":"您在企业钉钉通讯录中的员工 userId。","placeholder":"manager1234","pattern":"^[A-Za-z0-9._@-]{1,128}$","minLength":1,"maxLength":128}}}'::jsonb,
    60,
    false
),
(
    'wecom_dm',
    '企业微信应用通知（组织内置）',
    '管理员填写企业微信 CorpID、AgentId 与 Secret 即可启用，成员绑定个人 userid 接收应用卡片通知，无需部署容器。',
    'https://developer.work.weixin.qq.com/document/',
    'official',
    'builtin_org',
    'wecom_dm',
    'disabled',
    'yoao-builtin-org-channel/v1',
    '["deliver", "verify_address"]'::jsonb,
    '{"type":"object","additionalProperties":false,"required":["userid"],"properties":{"userid":{"type":"string","title":"企业微信 userid","description":"您在企业微信通讯录中的成员账号（不支持 @all）。","placeholder":"zhangsan","pattern":"^[A-Za-z0-9._@-]{1,64}$","minLength":1,"maxLength":64}}}'::jsonb,
    60,
    false
)
ON CONFLICT (channel_id) DO UPDATE
SET display_name = EXCLUDED.display_name,
    description = EXCLUDED.description,
    homepage = EXCLUDED.homepage,
    source_tier = 'official',
    mode = 'builtin_org',
    builtin_driver = EXCLUDED.builtin_driver,
    protocol_version = EXCLUDED.protocol_version,
    capabilities = EXCLUDED.capabilities,
    address_schema = EXCLUDED.address_schema,
    updated_at = pg_catalog.now();
""",
        r"""
UPDATE yoao_notifications_v1.notification_channels
SET description = '使用官方 api.day.app 或自建公网 HTTPS Bark 服务向 iPhone/iPad 发送原生推送。',
    address_schema = '{"type":"object","additionalProperties":false,"required":[],"properties":{"server_url":{"type":"string","title":"自建 Bark 公网根地址（可选）","description":"留空默认使用 https://api.day.app；自建地址须为公网 HTTPS（443 端口）。","placeholder":"https://api.day.app","maxLength":255}}}'::jsonb,
    updated_at = pg_catalog.now()
WHERE channel_id = 'personal_bark';
""",
        r"""
UPDATE yoao_notifications_v1.notification_channels
SET description = '向任意公网 HTTPS Webhook 地址发送签名 JSON 通知（兼容 ntfy、Gotify、自建中继等）。',
    updated_at = pg_catalog.now()
WHERE channel_id = 'personal_generic_webhook';
""",
        r"""
ALTER TABLE yoao_notifications_v1.notification_channels
    ADD CONSTRAINT chk_notification_channels_mode
        CHECK (mode IN ('builtin_org', 'builtin_personal', 'retired_legacy')),
    ADD CONSTRAINT chk_notification_channels_status
        CHECK (
            (mode = 'retired_legacy' AND status = 'retired')
            OR (mode IN ('builtin_org', 'builtin_personal') AND status IN ('active', 'disabled'))
        ),
    ADD CONSTRAINT chk_notification_channels_builtin_driver
        CHECK (
            (
                mode = 'builtin_org'
                AND builtin_driver IN ('feishu_dm', 'dingtalk_dm', 'wecom_dm')
            )
            OR (
                mode = 'builtin_personal'
                AND builtin_driver IN (
                    'feishu_webhook',
                    'dingtalk_webhook',
                    'wecom_webhook',
                    'wxpusher',
                    'serverchan',
                    'bark',
                    'slack_webhook',
                    'generic_webhook'
                )
            )
            OR (mode = 'retired_legacy' AND builtin_driver IS NULL)
        ),
    ADD CONSTRAINT chk_notification_channels_config_hint
        CHECK (config_hint IS NULL OR pg_catalog.char_length(config_hint) <= 128),
    ADD CONSTRAINT chk_notification_channels_org_active_config
        CHECK (mode <> 'builtin_org' OR status <> 'active' OR config_ciphertext IS NOT NULL);
""",
        r"""
CREATE OR REPLACE FUNCTION yoao_notifications_v1.open_notification_channel_config(
    p_channel_id text
)
RETURNS jsonb
LANGUAGE sql STABLE SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $function$
    SELECT pg_catalog.jsonb_build_object(
        'channel_id', ch.channel_id,
        'display_name', ch.display_name,
        'mode', ch.mode,
        'builtin_driver', ch.builtin_driver,
        'status', ch.status,
        'address_schema', ch.address_schema,
        'config_ciphertext', ch.config_ciphertext,
        'config_hint', ch.config_hint,
        'needs_reauth', ch.needs_reauth
    )
    FROM yoao_notifications_v1.notification_channels AS ch
    WHERE ch.channel_id = p_channel_id
      AND ch.mode = 'builtin_org'
      AND ch.status <> 'retired'
$function$;
""",
        "REVOKE ALL ON FUNCTION yoao_notifications_v1.open_notification_channel_config(text) FROM PUBLIC;",
        r"""
CREATE OR REPLACE FUNCTION yoao_notifications_v1.transition_notification_channel(p_request jsonb)
RETURNS jsonb
LANGUAGE plpgsql VOLATILE SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $function$
DECLARE
    v_channel_id text;
    v_action text;
    v_expected_rev integer;
    v_row yoao_notifications_v1.notification_channels%ROWTYPE;
    v_now timestamptz := pg_catalog.now();
BEGIN
    IF p_request IS NULL OR pg_catalog.jsonb_typeof(p_request) IS DISTINCT FROM 'object' THEN
        RETURN pg_catalog.jsonb_build_object('ok', false, 'error', 'invalid_request');
    END IF;
    v_channel_id := p_request ->> 'channel_id';
    v_action := p_request ->> 'action';
    v_expected_rev := (p_request ->> 'expected_revision')::integer;
    IF v_channel_id IS NULL OR v_expected_rev IS NULL OR v_action NOT IN (
        'activate', 'disable', 'update'
    ) THEN
        RETURN pg_catalog.jsonb_build_object('ok', false, 'error', 'invalid_request');
    END IF;

    SELECT ch.* INTO v_row
    FROM yoao_notifications_v1.notification_channels AS ch
    WHERE ch.channel_id = v_channel_id
    FOR UPDATE;
    IF NOT FOUND THEN
        RETURN pg_catalog.jsonb_build_object('ok', false, 'error', 'not_found');
    END IF;
    IF v_row.mode = 'retired_legacy' OR v_row.status = 'retired' THEN
        RETURN pg_catalog.jsonb_build_object('ok', false, 'error', 'invalid_transition');
    END IF;
    IF v_row.revision <> v_expected_rev THEN
        RETURN pg_catalog.jsonb_build_object(
            'ok', false,
            'error', 'revision_conflict',
            'current_revision', v_row.revision
        );
    END IF;

    IF v_action = 'activate' THEN
        IF v_row.status <> 'disabled' THEN
            RETURN pg_catalog.jsonb_build_object('ok', false, 'error', 'invalid_transition');
        END IF;
        IF v_row.mode = 'builtin_org' AND v_row.config_ciphertext IS NULL THEN
            RETURN pg_catalog.jsonb_build_object('ok', false, 'error', 'config_required');
        END IF;
        UPDATE yoao_notifications_v1.notification_channels
        SET status = 'active',
            disabled_at = NULL,
            revision = revision + 1,
            updated_at = v_now
        WHERE id = v_row.id
        RETURNING * INTO v_row;

    ELSIF v_action = 'disable' THEN
        IF v_row.status <> 'active' THEN
            RETURN pg_catalog.jsonb_build_object('ok', false, 'error', 'invalid_transition');
        END IF;
        UPDATE yoao_notifications_v1.notification_channels
        SET status = 'disabled',
            disabled_at = v_now,
            revision = revision + 1,
            updated_at = v_now
        WHERE id = v_row.id
        RETURNING * INTO v_row;

    ELSIF v_action = 'update' THEN
        BEGIN
            UPDATE yoao_notifications_v1.notification_channels
            SET display_name = CASE
                    WHEN p_request ? 'display_name' THEN pg_catalog.btrim(p_request ->> 'display_name')
                    ELSE display_name
                END,
                description = CASE
                    WHEN p_request ? 'description' THEN NULLIF(pg_catalog.btrim(COALESCE(p_request ->> 'description', '')), '')
                    ELSE description
                END,
                homepage = CASE
                    WHEN p_request ? 'homepage' THEN NULLIF(p_request ->> 'homepage', '')
                    ELSE homepage
                END,
                config_ciphertext = CASE
                    WHEN p_request ? 'config_ciphertext' AND v_row.mode = 'builtin_org' THEN NULLIF(p_request ->> 'config_ciphertext', '')
                    ELSE config_ciphertext
                END,
                config_hint = CASE
                    WHEN p_request ? 'config_hint' AND v_row.mode = 'builtin_org' THEN NULLIF(p_request ->> 'config_hint', '')
                    ELSE config_hint
                END,
                needs_reauth = CASE
                    WHEN p_request ? 'config_ciphertext' AND v_row.mode = 'builtin_org' AND NULLIF(p_request ->> 'config_ciphertext', '') IS NOT NULL THEN false
                    ELSE needs_reauth
                END,
                consecutive_auth_errors = CASE
                    WHEN p_request ? 'config_ciphertext' AND v_row.mode = 'builtin_org' AND NULLIF(p_request ->> 'config_ciphertext', '') IS NOT NULL THEN 0
                    ELSE consecutive_auth_errors
                END,
                rate_limit_per_minute = CASE
                    WHEN p_request ? 'rate_limit_per_minute' THEN (p_request ->> 'rate_limit_per_minute')::integer
                    ELSE rate_limit_per_minute
                END,
                revision = revision + 1,
                updated_at = v_now
            WHERE id = v_row.id
            RETURNING * INTO v_row;
        EXCEPTION WHEN check_violation OR not_null_violation THEN
            RETURN pg_catalog.jsonb_build_object('ok', false, 'error', 'invalid_request');
        END;
    END IF;

    RETURN pg_catalog.jsonb_build_object(
        'ok', true,
        'channel', yoao_notifications_v1._channel_public_projection(v_row)
    );
END
$function$;
""",
        "REVOKE ALL ON FUNCTION yoao_notifications_v1.transition_notification_channel(jsonb) FROM PUBLIC;",
        r"""
CREATE OR REPLACE FUNCTION yoao_notifications_v1.claim_channel_deliveries(p_request jsonb)
RETURNS jsonb
LANGUAGE plpgsql VOLATILE PARALLEL UNSAFE SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
SET timezone TO 'UTC'
AS $function$
DECLARE
    v_worker_id uuid;
    v_limit integer;
    v_lease_seconds integer;
    v_now timestamptz := pg_catalog.clock_timestamp();
    v_items jsonb := '[]'::jsonb;
    v_channel record;
    v_claimed_ids uuid[];
    v_claimed_count integer;
    v_remaining integer;
    v_per_channel_limit integer;
    v_chunk jsonb;
BEGIN
    IF p_request IS NULL
       OR pg_catalog.jsonb_typeof(p_request) IS DISTINCT FROM 'object'
       OR p_request ->> 'schema' IS DISTINCT FROM 'yoao-notification-channel-delivery/v1'
       OR pg_catalog.jsonb_typeof(p_request -> 'worker_id') IS DISTINCT FROM 'string'
       OR (p_request ->> 'worker_id') !~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'
       OR pg_catalog.jsonb_typeof(p_request -> 'limit') IS DISTINCT FROM 'number'
       OR (p_request ->> 'limit') !~ '^[1-9][0-9]*$'
       OR pg_catalog.jsonb_typeof(p_request -> 'lease_seconds') IS DISTINCT FROM 'number'
       OR (p_request ->> 'lease_seconds') !~ '^[1-9][0-9]*$' THEN
        RETURN pg_catalog.jsonb_build_object(
            'schema', 'yoao-notification-channel-delivery/v1',
            'ok', false,
            'error', pg_catalog.jsonb_build_object('code', 'invalid_request')
        );
    END IF;

    v_worker_id := (p_request ->> 'worker_id')::uuid;
    v_limit := (p_request ->> 'limit')::integer;
    v_lease_seconds := (p_request ->> 'lease_seconds')::integer;
    IF v_limit NOT BETWEEN 1 AND 100 OR v_lease_seconds NOT BETWEEN 15 AND 300 THEN
        RETURN pg_catalog.jsonb_build_object(
            'schema', 'yoao-notification-channel-delivery/v1',
            'ok', false,
            'error', pg_catalog.jsonb_build_object('code', 'invalid_request')
        );
    END IF;

    UPDATE yoao_notifications_v1.notification_channel_deliveries AS d
    SET state = 'failed_exhausted',
        finished_at = v_now,
        last_reason = COALESCE(d.last_reason, 'lease_exhausted'),
        worker_id = NULL,
        lease_id = NULL,
        lease_expires_at = NULL
    WHERE d.state = 'pending'
      AND d.lease_expires_at IS NOT NULL
      AND d.lease_expires_at <= v_now
      AND d.attempt >= d.max_attempts;

    v_remaining := v_limit;
    FOR v_channel IN
        SELECT ch.id, ch.channel_id, ch.mode, ch.status, ch.rate_limit_per_minute, ch.next_dispatch_at
        FROM yoao_notifications_v1.notification_channels AS ch
        WHERE (ch.status <> 'active' OR ch.mode = 'builtin_personal' OR ch.next_dispatch_at <= v_now)
          AND EXISTS (
              SELECT 1
              FROM yoao_notifications_v1.notification_channel_deliveries AS d
              LEFT JOIN yoao_notifications_v1.user_notification_channel_bindings AS b
                ON b.user_id = d.recipient_id
               AND b.channel_id = d.channel_id
              WHERE d.channel_id = ch.channel_id
                AND d.state = 'pending'
                AND d.available_at <= v_now
                AND (d.lease_expires_at IS NULL OR d.lease_expires_at <= v_now)
                AND d.attempt < d.max_attempts
                AND (
                    ch.mode <> 'builtin_personal'
                    OR ch.status <> 'active'
                    OR b.id IS NULL
                    OR b.next_dispatch_at <= v_now
                )
          )
        ORDER BY ch.next_dispatch_at ASC, ch.channel_id ASC
        FOR UPDATE OF ch SKIP LOCKED
    LOOP
        EXIT WHEN v_remaining <= 0;

        v_per_channel_limit := CASE
            WHEN v_channel.status <> 'active' OR v_channel.mode = 'builtin_personal' THEN v_remaining
            ELSE LEAST(v_remaining, GREATEST(1, v_channel.rate_limit_per_minute / 6))
        END;

        WITH candidate AS (
            SELECT d.delivery_id
            FROM yoao_notifications_v1.notification_channel_deliveries AS d
            LEFT JOIN yoao_notifications_v1.user_notification_channel_bindings AS b
              ON b.user_id = d.recipient_id
             AND b.channel_id = d.channel_id
            WHERE d.channel_id = v_channel.channel_id
              AND d.state = 'pending'
              AND d.available_at <= v_now
              AND (d.lease_expires_at IS NULL OR d.lease_expires_at <= v_now)
              AND d.attempt < d.max_attempts
              AND (
                  v_channel.mode <> 'builtin_personal'
                  OR v_channel.status <> 'active'
                  OR b.id IS NULL
                  OR b.next_dispatch_at <= v_now
              )
            ORDER BY d.available_at ASC, d.delivery_id ASC
            FOR UPDATE OF d SKIP LOCKED
            LIMIT v_per_channel_limit
        )
        SELECT ARRAY_AGG(delivery_id) INTO v_claimed_ids FROM candidate;

        v_claimed_count := COALESCE(pg_catalog.array_length(v_claimed_ids, 1), 0);
        IF v_claimed_count = 0 THEN
            CONTINUE;
        END IF;

        IF v_channel.status = 'active' AND v_channel.mode = 'builtin_org' THEN
            UPDATE yoao_notifications_v1.notification_channels
            SET next_dispatch_at = GREATEST(next_dispatch_at, v_now)
                + pg_catalog.make_interval(
                    secs => ((60.0 / v_channel.rate_limit_per_minute) * v_claimed_count)::double precision
                )
            WHERE id = v_channel.id;
        ELSIF v_channel.status = 'active' AND v_channel.mode = 'builtin_personal' THEN
            UPDATE yoao_notifications_v1.user_notification_channel_bindings AS b
            SET next_dispatch_at = GREATEST(b.next_dispatch_at, v_now)
                + pg_catalog.make_interval(
                    secs => ((60.0 / LEAST(v_channel.rate_limit_per_minute, 20)) * per_user.cnt)::double precision
                )
            FROM (
                SELECT d.recipient_id, COUNT(*)::integer AS cnt
                FROM yoao_notifications_v1.notification_channel_deliveries AS d
                WHERE d.delivery_id = ANY(v_claimed_ids)
                GROUP BY d.recipient_id
            ) AS per_user
            WHERE b.user_id = per_user.recipient_id
              AND b.channel_id = v_channel.channel_id;
        END IF;

        WITH claimed AS (
            UPDATE yoao_notifications_v1.notification_channel_deliveries AS d
            SET attempt = d.attempt + 1,
                worker_id = v_worker_id,
                lease_id = pg_catalog.gen_random_uuid(),
                lease_expires_at = v_now + pg_catalog.make_interval(secs => v_lease_seconds)
            WHERE d.delivery_id = ANY(v_claimed_ids)
            RETURNING d.*
        )
        SELECT COALESCE(
            pg_catalog.jsonb_agg(
                pg_catalog.jsonb_build_object(
                    'delivery_id', cl.delivery_id,
                    'operation_id', cl.operation_id,
                    'notification_id', cl.notification_id,
                    'channel_id', cl.channel_id,
                    'channel_mode', ch.mode,
                    'builtin_driver', ch.builtin_driver,
                    'recipient_id', cl.recipient_id,
                    'notification_type', cl.notification_type,
                    'target_type', cl.target_type,
                    'target_id', cl.target_id,
                    'project_id', cl.project_id,
                    'task_id', cl.task_id,
                    'envelope_data', cl.envelope_data,
                    'attempt', cl.attempt,
                    'max_attempts', cl.max_attempts,
                    'worker_id', cl.worker_id,
                    'lease_id', cl.lease_id,
                    'occurred_at', pg_catalog.to_char(
                        cl.created_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"'
                    ),
                    'channel_status', ch.status,
                    'channel_config_ciphertext', ch.config_ciphertext,
                    'binding_secret_ciphertext', b.secret_ciphertext,
                    'address_schema', ch.address_schema,
                    'account_active', COALESCE(acct.is_active, false),
                    'preference_enabled', (
                        pg_catalog.jsonb_typeof(pref.channels -> 'external' -> cl.channel_id) = 'boolean'
                        AND (pref.channels -> 'external' -> cl.channel_id) = 'true'::jsonb
                    ),
                    'recipient_address', b.address,
                    'locale', COALESCE(b.locale, 'zh-CN')
                ) ORDER BY cl.created_at ASC, cl.delivery_id ASC
            ),
            '[]'::jsonb
        )
        INTO v_chunk
        FROM claimed AS cl
        JOIN yoao_notifications_v1.notification_channels AS ch
          ON ch.channel_id = cl.channel_id
        LEFT JOIN yoao_identity_v1.account_profiles AS acct
          ON acct.id = cl.recipient_id
        LEFT JOIN public.notification_preferences AS pref
          ON pref.user_id = cl.recipient_id
         AND pref.type = cl.notification_type
        LEFT JOIN yoao_notifications_v1.user_notification_channel_bindings AS b
          ON b.user_id = cl.recipient_id
         AND b.channel_id = cl.channel_id;

        v_items := v_items || v_chunk;
        v_remaining := v_remaining - v_claimed_count;
    END LOOP;

    RETURN pg_catalog.jsonb_build_object(
        'schema', 'yoao-notification-channel-delivery/v1',
        'ok', true,
        'data', pg_catalog.jsonb_build_object('items', v_items)
    );
END
$function$;
""",
        "REVOKE ALL ON FUNCTION yoao_notifications_v1.claim_channel_deliveries(jsonb) FROM PUBLIC;",
        r"""
CREATE OR REPLACE FUNCTION yoao_notifications_v1.finish_channel_delivery(p_request jsonb)
RETURNS jsonb
LANGUAGE plpgsql VOLATILE PARALLEL UNSAFE SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
SET timezone TO 'UTC'
AS $function$
DECLARE
    v_delivery_id uuid;
    v_worker_id uuid;
    v_lease_id uuid;
    v_outcome text;
    v_reason text;
    v_provider_msg_id text;
    v_retry_after integer;
    v_row yoao_notifications_v1.notification_channel_deliveries%ROWTYPE;
    v_now timestamptz := pg_catalog.clock_timestamp();
    v_delay integer;
BEGIN
    IF p_request IS NULL
       OR pg_catalog.jsonb_typeof(p_request) IS DISTINCT FROM 'object'
       OR p_request ->> 'schema' IS DISTINCT FROM 'yoao-notification-channel-delivery/v1'
       OR pg_catalog.jsonb_typeof(p_request -> 'delivery_id') IS DISTINCT FROM 'string'
       OR (p_request ->> 'delivery_id') !~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'
       OR pg_catalog.jsonb_typeof(p_request -> 'worker_id') IS DISTINCT FROM 'string'
       OR (p_request ->> 'worker_id') !~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'
       OR pg_catalog.jsonb_typeof(p_request -> 'lease_id') IS DISTINCT FROM 'string'
       OR (p_request ->> 'lease_id') !~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'
       OR p_request ->> 'outcome' NOT IN (
            'delivered', 'permanent', 'skipped', 'retryable', 'auth_error'
       ) THEN
        RETURN pg_catalog.jsonb_build_object(
            'schema', 'yoao-notification-channel-delivery/v1',
            'ok', false,
            'error', pg_catalog.jsonb_build_object('code', 'invalid_request')
        );
    END IF;

    v_delivery_id := (p_request ->> 'delivery_id')::uuid;
    v_worker_id := (p_request ->> 'worker_id')::uuid;
    v_lease_id := (p_request ->> 'lease_id')::uuid;
    v_outcome := p_request ->> 'outcome';
    v_reason := NULLIF(pg_catalog.left(COALESCE(p_request ->> 'reason', ''), 128), '');
    v_provider_msg_id := NULLIF(
        pg_catalog.left(COALESCE(p_request ->> 'provider_message_id', ''), 256), ''
    );
    v_retry_after := CASE
        WHEN p_request ? 'retry_after_seconds'
             AND pg_catalog.jsonb_typeof(p_request -> 'retry_after_seconds') = 'number'
            THEN (p_request ->> 'retry_after_seconds')::integer
        ELSE NULL
    END;

    SELECT d.* INTO v_row
    FROM yoao_notifications_v1.notification_channel_deliveries AS d
    WHERE d.delivery_id = v_delivery_id
      AND d.worker_id = v_worker_id
      AND d.lease_id = v_lease_id
      AND d.state = 'pending'
    FOR UPDATE;
    IF NOT FOUND THEN
        RETURN pg_catalog.jsonb_build_object(
            'schema', 'yoao-notification-channel-delivery/v1',
            'ok', true,
            'data', pg_catalog.jsonb_build_object('accepted', false)
        );
    END IF;

    IF v_outcome = 'delivered' THEN
        UPDATE yoao_notifications_v1.notification_channel_deliveries
        SET state = 'delivered',
            provider_message_id = v_provider_msg_id,
            last_reason = NULL,
            finished_at = v_now,
            worker_id = NULL,
            lease_id = NULL,
            lease_expires_at = NULL
        WHERE delivery_id = v_row.delivery_id;

        UPDATE yoao_notifications_v1.notification_channels
        SET consecutive_auth_errors = 0,
            needs_reauth = false
        WHERE channel_id = v_row.channel_id
          AND (consecutive_auth_errors > 0 OR needs_reauth = true);

    ELSIF v_outcome = 'permanent' THEN
        UPDATE yoao_notifications_v1.notification_channel_deliveries
        SET state = 'failed_permanent',
            last_reason = COALESCE(v_reason, 'permanent_error'),
            finished_at = v_now,
            worker_id = NULL,
            lease_id = NULL,
            lease_expires_at = NULL
        WHERE delivery_id = v_row.delivery_id;

    ELSIF v_outcome = 'skipped' THEN
        UPDATE yoao_notifications_v1.notification_channel_deliveries
        SET state = 'skipped',
            last_reason = COALESCE(v_reason, 'skipped'),
            finished_at = v_now,
            worker_id = NULL,
            lease_id = NULL,
            lease_expires_at = NULL
        WHERE delivery_id = v_row.delivery_id;

    ELSIF v_outcome IN ('retryable', 'auth_error') THEN
        IF v_outcome = 'auth_error' THEN
            UPDATE yoao_notifications_v1.notification_channels
            SET consecutive_auth_errors = consecutive_auth_errors + 1,
                needs_reauth = CASE WHEN mode = 'builtin_org' THEN true ELSE needs_reauth END,
                next_dispatch_at = GREATEST(
                    next_dispatch_at,
                    v_now + pg_catalog.make_interval(secs => 60)
                )
            WHERE channel_id = v_row.channel_id;
        END IF;

        IF v_row.attempt >= v_row.max_attempts THEN
            UPDATE yoao_notifications_v1.notification_channel_deliveries
            SET state = 'failed_exhausted',
                last_reason = COALESCE(v_reason, v_outcome),
                finished_at = v_now,
                worker_id = NULL,
                lease_id = NULL,
                lease_expires_at = NULL
            WHERE delivery_id = v_row.delivery_id;
        ELSE
            v_delay := COALESCE(
                v_retry_after,
                CASE
                    WHEN v_outcome = 'auth_error' THEN 60
                    ELSE LEAST(
                        3600,
                        (15 * pg_catalog.power(
                            2::double precision,
                            LEAST(10, GREATEST(0, v_row.attempt - 1))::double precision
                        ))::integer
                    )
                END
            );
            v_delay := GREATEST(5, LEAST(3600, v_delay));
            UPDATE yoao_notifications_v1.notification_channel_deliveries
            SET state = 'pending',
                last_reason = COALESCE(v_reason, v_outcome),
                available_at = v_now + pg_catalog.make_interval(secs => v_delay),
                worker_id = NULL,
                lease_id = NULL,
                lease_expires_at = NULL
            WHERE delivery_id = v_row.delivery_id;
        END IF;
    END IF;

    RETURN pg_catalog.jsonb_build_object(
        'schema', 'yoao-notification-channel-delivery/v1',
        'ok', true,
        'data', pg_catalog.jsonb_build_object('accepted', true)
    );
END
$function$;
""",
        "REVOKE ALL ON FUNCTION yoao_notifications_v1.finish_channel_delivery(jsonb) FROM PUBLIC;",
        r"""
CREATE OR REPLACE FUNCTION yoao_notifications_v1.has_encrypted_notification_credentials()
RETURNS boolean
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $function$
    SELECT (
        EXISTS (SELECT 1 FROM yoao_notifications_v1.notification_channels WHERE config_ciphertext IS NOT NULL)
        OR EXISTS (SELECT 1 FROM yoao_notifications_v1.user_notification_channel_bindings WHERE secret_ciphertext IS NOT NULL)
    );
$function$;
""",
        "REVOKE ALL ON FUNCTION yoao_notifications_v1.has_encrypted_notification_credentials() FROM PUBLIC;",
    )
    _grant_like(
        _NOTIFICATION,
        "yoao_notifications_v1.open_notification_channel_config(text)",
        "yoao_notifications_v1.has_encrypted_notification_credentials()",
    )


def _settings_and_catalog() -> None:
    _install(
        _SETTINGS,
        r"""
CREATE OR REPLACE FUNCTION yoao_settings_v1.runtime_knob(p_key text)
 RETURNS jsonb
 LANGUAGE sql
 STABLE STRICT SECURITY DEFINER
 SET search_path TO 'pg_catalog', 'pg_temp'
AS $function$
    SELECT s.value_json FROM public.system_settings AS s
    WHERE s.key = p_key AND s.key IN (
        'offline_threshold_minutes',
        'task_create_sync_threshold',
        'video_chunk_warmup_lookahead',
        'frontend_base_url',
        'allow_open_registration',
        'require_email_verification',
        'turnstile_enabled',
        'image_pyramid_auto_generate',
        'task_events_async',
        'invitation_ttl_days',
        'smtp_port',
        'max_invitations_per_day',
        'dataset_import_max_files',
        'dataset_import_max_total_bytes',
        'access_token_expire_minutes',
        'login_captcha_threshold',
        'login_failed_window_seconds',
        'notification_channel_verify_rate_limit_per_minute',
        'image_pyramid_retry_cooldown_seconds',
        'image_pyramid_url_expiry_seconds',
        'image_pyramid_asset_url_batch_max',
        'image_pyramid_gc_grace_hours',
        'video_frame_cache_ttl_days',
        'video_chunk_cache_ttl_days',
        'video_segment_lock_ttl_seconds',
        'tracker_soft_time_limit_seconds',
        'frame_preannotate_max_frames',
        'frame_preannotate_chunk_size',
        'frame_preannotate_max_boxes_per_frame',
        'frame_preannotate_segment_soft_time_limit_seconds',
        'ml_health_timeout',
        'training_heartbeat_timeout_seconds',
        'audit_retention_months'
    );
$function$;
""",
        r"""
CREATE OR REPLACE FUNCTION yoao_settings_v1._setting_type(p_key text)
 RETURNS text
 LANGUAGE sql
 IMMUTABLE STRICT
 SET search_path TO 'pg_catalog', 'pg_temp'
AS $function$
    SELECT CASE
        WHEN p_key IN ('allow_open_registration', 'require_email_verification', 'turnstile_enabled', 'image_pyramid_auto_generate', 'task_events_async') THEN 'bool'
        WHEN p_key IN ('frontend_base_url', 'smtp_host', 'smtp_user', 'smtp_password', 'smtp_from') THEN 'str'
        WHEN p_key IN ('invitation_ttl_days', 'smtp_port', 'max_invitations_per_day', 'offline_threshold_minutes', 'dataset_import_max_files', 'dataset_import_max_total_bytes', 'task_create_sync_threshold', 'video_chunk_warmup_lookahead', 'access_token_expire_minutes', 'login_captcha_threshold', 'login_failed_window_seconds', 'notification_channel_verify_rate_limit_per_minute', 'image_pyramid_retry_cooldown_seconds', 'image_pyramid_url_expiry_seconds', 'image_pyramid_asset_url_batch_max', 'image_pyramid_gc_grace_hours', 'video_frame_cache_ttl_days', 'video_chunk_cache_ttl_days', 'video_segment_lock_ttl_seconds', 'tracker_soft_time_limit_seconds', 'frame_preannotate_max_frames', 'frame_preannotate_chunk_size', 'frame_preannotate_max_boxes_per_frame', 'frame_preannotate_segment_soft_time_limit_seconds', 'ml_health_timeout', 'training_heartbeat_timeout_seconds', 'audit_retention_months') THEN 'int'
        WHEN p_key IN ('connector_host_allowlist') THEN 'json'
    END;
$function$;
""",
        r"""
CREATE TABLE yoao_settings_v1.custom_plugin_catalog_entries (
    id uuid PRIMARY KEY DEFAULT pg_catalog.gen_random_uuid(),
    catalog_id text NOT NULL UNIQUE
        CHECK (
            catalog_id ~ '^[a-z0-9]+(?:[._-][a-z0-9]+)*$'
            AND pg_catalog.char_length(catalog_id) <= 128
        ),
    extension_point text NOT NULL
        CONSTRAINT chk_custom_plugin_catalog_extension_point
        CHECK (extension_point IN ('inference', 'trainer', 'format_adapter')),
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
        CHECK (pg_catalog.char_length(pg_catalog.btrim(version)) BETWEEN 1 AND 128),
    publisher text NOT NULL
        CHECK (pg_catalog.char_length(pg_catalog.btrim(publisher)) BETWEEN 1 AND 255),
    license text NOT NULL
        CHECK (pg_catalog.char_length(pg_catalog.btrim(license)) BETWEEN 1 AND 255),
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
""",
        "REVOKE ALL ON TABLE yoao_settings_v1.custom_plugin_catalog_entries FROM PUBLIC;",
        r"""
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
""",
        r"""
REVOKE ALL ON FUNCTION yoao_settings_v1._custom_catalog_projection(
    yoao_settings_v1.custom_plugin_catalog_entries
) FROM PUBLIC;
""",
        r"""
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
""",
        r"""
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
""",
        r"""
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
""",
        r"""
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
""",
        "REVOKE ALL ON FUNCTION yoao_settings_v1.list_custom_plugin_catalog_entries() FROM PUBLIC;",
        "REVOKE ALL ON FUNCTION yoao_settings_v1.get_custom_plugin_catalog_entry(text) FROM PUBLIC;",
        "REVOKE ALL ON FUNCTION yoao_settings_v1.upsert_custom_plugin_catalog_entry(jsonb) FROM PUBLIC;",
        r"""
REVOKE ALL ON FUNCTION yoao_settings_v1.delete_custom_plugin_catalog_entry(text, integer) FROM PUBLIC;
""",
        r"""
CREATE OR REPLACE FUNCTION yoao_settings_v1.get_master_key_fingerprint()
RETURNS text
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $function$
    SELECT value_json #>> '{}' FROM public.system_settings WHERE key = 'master_key_fingerprint';
$function$;
""",
        r"""
CREATE OR REPLACE FUNCTION yoao_settings_v1.set_master_key_fingerprint_if_absent(p_fingerprint text)
RETURNS text
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $function$
DECLARE
    v_existing text;
BEGIN
    IF p_fingerprint IS NULL OR p_fingerprint !~ '^[0-9a-f]{64}$' THEN
        RAISE EXCEPTION USING ERRCODE = '22023', MESSAGE = 'invalid master_key_fingerprint';
    END IF;
    INSERT INTO public.system_settings (key, value_type, value_json, updated_at)
    VALUES ('master_key_fingerprint', 'str', pg_catalog.to_jsonb(p_fingerprint), pg_catalog.now())
    ON CONFLICT (key) DO NOTHING;
    SELECT value_json #>> '{}' INTO v_existing
    FROM public.system_settings
    WHERE key = 'master_key_fingerprint';
    RETURN v_existing;
END;
$function$;
""",
        "REVOKE ALL ON FUNCTION yoao_settings_v1.get_master_key_fingerprint() FROM PUBLIC;",
        "REVOKE ALL ON FUNCTION yoao_settings_v1.set_master_key_fingerprint_if_absent(text) FROM PUBLIC;",
    )
    _grant_like(
        _SETTINGS,
        "yoao_settings_v1.list_custom_plugin_catalog_entries()",
        "yoao_settings_v1.get_custom_plugin_catalog_entry(text)",
        "yoao_settings_v1.upsert_custom_plugin_catalog_entry(jsonb)",
        "yoao_settings_v1.delete_custom_plugin_catalog_entry(text, integer)",
        "yoao_settings_v1.get_master_key_fingerprint()",
        "yoao_settings_v1.set_master_key_fingerprint_if_absent(text)",
    )


def _training() -> None:
    _install(
        _TRAINER,
        r"""
ALTER TABLE yoao_learning_v1.trainer_trial_jobs
    DROP CONSTRAINT IF EXISTS trainer_trial_jobs_security_profile_check;
""",
        r"""
UPDATE yoao_learning_v1.trainer_trial_jobs
SET security_profile = 'default'
WHERE security_profile = 'lan';
""",
        r"""
ALTER TABLE yoao_learning_v1.trainer_trial_jobs
    ALTER COLUMN security_profile SET DEFAULT 'default';
""",
        r"""
ALTER TABLE yoao_learning_v1.trainer_trial_jobs
    ADD CONSTRAINT trainer_trial_jobs_security_profile_check
    CHECK (security_profile IN ('default', 'strict'));
""",
        r"""
ALTER TABLE yoao_learning_v1.trainer_plugins
    ADD COLUMN IF NOT EXISTS approved_artifact jsonb
    CHECK (
        approved_artifact IS NULL
        OR pg_catalog.jsonb_typeof(approved_artifact) = 'object'
    );
""",
        r"""
ALTER TABLE yoao_learning_v1.trainer_trial_jobs
    ADD COLUMN IF NOT EXISTS artifact_identity jsonb
    CHECK (
        artifact_identity IS NULL
        OR pg_catalog.jsonb_typeof(artifact_identity) = 'object'
    );
""",
        r"""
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
""",
        r"""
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
""",
        r"""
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
""",
        r"""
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
""",
        r"""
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
""",
        r"""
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
""",
        r"""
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
""",
        r"""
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
""",
        r"""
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
""",
        "REVOKE ALL ON FUNCTION yoao_learning_v1.list_approved_local_trainer_artifacts(text,text) FROM PUBLIC;",
    )
    _grant_like(
        _TRAINER,
        "yoao_learning_v1.list_approved_local_trainer_artifacts(text,text)",
    )


def _installations() -> None:
    _install(
        _PREPARE,
        r"""
CREATE OR REPLACE FUNCTION yoao_inference_topology_v1.prepare_plugin_installation(p_intent text)
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'pg_catalog', 'pg_temp'
AS $function$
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
BEGIN
    IF jsonb_typeof(v) IS DISTINCT FROM 'object'
       OR v - ARRAY['installation_id','name','url','auth_method','auth_token','auth_token_sha256','manifest','resource','execution_mode','source_tier'] <> '{}'::jsonb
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
$function$;
""",
        r"""
CREATE OR REPLACE FUNCTION yoao_inference_topology_v1.has_encrypted_plugin_credentials()
RETURNS boolean
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $function$
    SELECT EXISTS (
        SELECT 1 FROM public.ml_backend_registry WHERE auth_token LIKE 'enc:v1:%'
    );
$function$;
""",
        "REVOKE ALL ON FUNCTION yoao_inference_topology_v1.has_encrypted_plugin_credentials() FROM PUBLIC;",
        r"""
CREATE OR REPLACE FUNCTION yoao_inference_topology_v1.lock_video_prediction_pool_for_edition(
    p_project_id uuid,
    p_registry_id uuid,
    p_expected_pool_id uuid,
    p_personal_default boolean DEFAULT false
) RETURNS uuid
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO 'pg_catalog', 'pg_temp'
AS $function$
DECLARE
    v_pool_id uuid;
    v_traffic_state text;
    v_pool_enabled boolean;
    v_project_enabled boolean;
    v_plugin_status text;
BEGIN
    SELECT member.pool_id, member.traffic_state INTO v_pool_id, v_traffic_state
    FROM public.ml_backend_pool_members AS member
    WHERE member.registry_id = p_registry_id
    FOR SHARE NOWAIT;
    IF v_traffic_state IS DISTINCT FROM 'active' THEN
        RETURN NULL;
    END IF;

    SELECT r.extra_params #>> '{plugin,status}' INTO v_plugin_status
    FROM public.ml_backend_registry AS r
    WHERE r.id = p_registry_id
    FOR SHARE NOWAIT;
    IF v_plugin_status IS NOT NULL AND v_plugin_status <> 'active' THEN
        RETURN NULL;
    END IF;

    SELECT pool.enabled INTO v_pool_enabled
    FROM public.ml_backend_service_pools AS pool
    WHERE pool.id = v_pool_id
    FOR SHARE NOWAIT;
    SELECT association.enabled INTO v_project_enabled
    FROM public.project_ml_backend_pool AS association
    WHERE association.project_id = p_project_id AND association.pool_id = v_pool_id
    FOR SHARE NOWAIT;

    IF v_pool_enabled IS TRUE AND COALESCE(v_project_enabled, p_personal_default) IS TRUE
       AND (p_expected_pool_id IS NULL OR p_expected_pool_id = v_pool_id) THEN
        RETURN v_pool_id;
    END IF;
    RETURN NULL;
END;
$function$;
""",
        r"""
CREATE OR REPLACE FUNCTION yoao_inference_topology_v1.lock_native_prediction_route_for_edition(
    p_project_id uuid,
    p_pool_id uuid,
    p_registry_id uuid,
    p_personal_default boolean DEFAULT false
) RETURNS boolean
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO 'pg_catalog', 'pg_temp'
AS $function$
DECLARE
    v_pool_enabled boolean;
    v_project_enabled boolean;
    v_traffic_state text;
    v_plugin_status text;
BEGIN
    SELECT pool.enabled INTO v_pool_enabled
    FROM public.ml_backend_service_pools AS pool
    WHERE pool.id = p_pool_id
    FOR SHARE NOWAIT;
    SELECT association.enabled INTO v_project_enabled
    FROM public.project_ml_backend_pool AS association
    WHERE association.project_id = p_project_id AND association.pool_id = p_pool_id
    FOR SHARE NOWAIT;
    SELECT member.traffic_state INTO v_traffic_state
    FROM public.ml_backend_pool_members AS member
    WHERE member.pool_id = p_pool_id AND member.registry_id = p_registry_id
    FOR SHARE NOWAIT;
    SELECT backend.extra_params #>> '{plugin,status}' INTO v_plugin_status
    FROM public.ml_backend_registry AS backend
    WHERE backend.id = p_registry_id
    FOR SHARE NOWAIT;

    RETURN FOUND
        AND (v_plugin_status IS NULL OR v_plugin_status = 'active')
        AND v_pool_enabled IS TRUE
        AND COALESCE(v_project_enabled, p_personal_default) IS TRUE
        AND v_traffic_state IS NOT DISTINCT FROM 'active';
END;
$function$;
""",
        r"""
CREATE OR REPLACE FUNCTION yoao_inference_topology_v1.update_direct_plugin_credentials(
    p_id uuid,
    p_expected_revision integer,
    p_auth_method text,
    p_auth_token text,
    p_auth_token_sha256 text
) RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO 'pg_catalog', 'pg_temp'
AS $function$
DECLARE
    r public.ml_backend_registry%ROWTYPE;
    i jsonb;
    next_i jsonb;
    next_extra jsonb;
BEGIN
    IF p_auth_method NOT IN ('none', 'token') THEN
        RAISE EXCEPTION USING ERRCODE = '22023', MESSAGE = 'invalid_plugin_auth_method';
    END IF;
    IF p_auth_method = 'token' AND (
        p_auth_token IS NULL OR p_auth_token = ''
        OR p_auth_token_sha256 IS NULL OR p_auth_token_sha256 !~ '^[0-9a-f]{64}$'
    ) THEN
        RAISE EXCEPTION USING ERRCODE = '22023', MESSAGE = 'invalid_plugin_auth_token';
    END IF;
    IF p_auth_method = 'none' AND (p_auth_token IS NOT NULL OR p_auth_token_sha256 IS NOT NULL) THEN
        RAISE EXCEPTION USING ERRCODE = '22023', MESSAGE = 'invalid_plugin_auth_token';
    END IF;

    SELECT * INTO r FROM public.ml_backend_registry WHERE id = p_id FOR UPDATE;
    IF NOT FOUND THEN
        RAISE EXCEPTION USING ERRCODE = 'P0002', MESSAGE = 'plugin_installation_not_found';
    END IF;
    i := r.extra_params -> 'plugin';
    IF i IS NULL OR i ->> 'installation_id' IS DISTINCT FROM p_id::text THEN
        RAISE EXCEPTION USING ERRCODE = 'P0002', MESSAGE = 'plugin_installation_not_found';
    END IF;
    IF COALESCE(i ->> 'execution_mode', 'container') <> 'direct' THEN
        RAISE EXCEPTION USING ERRCODE = '22023', MESSAGE = 'plugin_not_direct';
    END IF;
    IF i ->> 'status' = 'retired' THEN
        RAISE EXCEPTION USING ERRCODE = '22023', MESSAGE = 'plugin_retired';
    END IF;
    IF (i ->> 'revision')::integer IS DISTINCT FROM p_expected_revision THEN
        RAISE EXCEPTION USING ERRCODE = '40001', MESSAGE = 'plugin_installation_conflict';
    END IF;

    next_i := (i - 'auth_token_sha256') || pg_catalog.jsonb_build_object('revision', p_expected_revision + 1);
    next_extra := (r.extra_params - 'plugin_auth_token_sha256' - 'needs_reauth')
        || pg_catalog.jsonb_build_object('plugin', next_i);
    IF p_auth_token_sha256 IS NOT NULL THEN
        next_extra := next_extra || pg_catalog.jsonb_build_object('plugin_auth_token_sha256', p_auth_token_sha256);
    END IF;

    UPDATE public.ml_backend_registry
    SET auth_method = p_auth_method,
        auth_token = p_auth_token,
        extra_params = next_extra,
        updated_at = pg_catalog.clock_timestamp()
    WHERE id = p_id;

    RETURN pg_catalog.jsonb_build_object('registry_id', p_id, 'installation', next_i);
END;
$function$;
""",
        r"""
CREATE TABLE IF NOT EXISTS yoao_inference_topology_v1.plugin_removal_jobs (
    id uuid PRIMARY KEY DEFAULT pg_catalog.gen_random_uuid(),
    installation_id uuid NOT NULL,
    registry_id uuid NOT NULL,
    removal_kind text NOT NULL CHECK (removal_kind IN ('uninstall', 'disconnect')),
    execution_mode text NOT NULL CHECK (execution_mode IN ('container', 'uv_venv', 'direct')),
    status text NOT NULL DEFAULT 'queued'
        CHECK (status IN ('queued', 'draining', 'removing', 'succeeded', 'failed', 'uncertain')),
    deploy_job_id text,
    expected_revision integer NOT NULL CHECK (expected_revision >= 1),
    launch_identity jsonb CHECK (
        launch_identity IS NULL OR pg_catalog.jsonb_typeof(launch_identity) = 'object'
    ),
    requested_by_id uuid,
    error_code text,
    error_message text,
    dispatch_stopped_at timestamptz NOT NULL DEFAULT pg_catalog.now(),
    created_at timestamptz NOT NULL DEFAULT pg_catalog.now(),
    updated_at timestamptz NOT NULL DEFAULT pg_catalog.now(),
    completed_at timestamptz
);
""",
        "REVOKE ALL ON TABLE yoao_inference_topology_v1.plugin_removal_jobs FROM PUBLIC;",
        r"""
CREATE UNIQUE INDEX IF NOT EXISTS uq_plugin_removal_jobs_active_installation
    ON yoao_inference_topology_v1.plugin_removal_jobs (installation_id)
    WHERE status IN ('queued', 'draining', 'removing', 'uncertain');
""",
        r"""
CREATE INDEX IF NOT EXISTS ix_plugin_removal_jobs_installation_created
    ON yoao_inference_topology_v1.plugin_removal_jobs (installation_id, created_at DESC);
""",
        r"""
CREATE OR REPLACE FUNCTION yoao_inference_topology_v1._plugin_removal_job_projection(
    p_row yoao_inference_topology_v1.plugin_removal_jobs,
    p_deduplicated boolean DEFAULT false
) RETURNS jsonb
LANGUAGE sql
IMMUTABLE
SET search_path TO 'pg_catalog', 'pg_temp'
AS $function$
    SELECT pg_catalog.jsonb_build_object(
        'id', p_row.id,
        'installation_id', p_row.installation_id,
        'registry_id', p_row.registry_id,
        'removal_kind', p_row.removal_kind,
        'execution_mode', p_row.execution_mode,
        'status', p_row.status,
        'deploy_job_id', p_row.deploy_job_id,
        'expected_revision', p_row.expected_revision,
        'launch_identity', p_row.launch_identity,
        'requested_by_id', p_row.requested_by_id,
        'error_code', p_row.error_code,
        'error_message', p_row.error_message,
        'dispatch_stopped_at', p_row.dispatch_stopped_at,
        'created_at', p_row.created_at,
        'updated_at', p_row.updated_at,
        'completed_at', p_row.completed_at,
        'deduplicated', p_deduplicated
    );
$function$;
""",
        r"""
CREATE OR REPLACE FUNCTION yoao_inference_topology_v1.enqueue_plugin_removal_job(
    p_input jsonb
) RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO 'pg_catalog', 'pg_temp'
AS $function$
DECLARE
    v_installation_id uuid := (p_input ->> 'installation_id')::uuid;
    v_row yoao_inference_topology_v1.plugin_removal_jobs%ROWTYPE;
BEGIN
    IF v_installation_id IS NULL THEN
        RAISE EXCEPTION USING ERRCODE = '22023', MESSAGE = 'invalid_plugin_removal_job';
    END IF;
    PERFORM pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended(v_installation_id::text, 578));

    SELECT * INTO v_row
    FROM yoao_inference_topology_v1.plugin_removal_jobs
    WHERE installation_id = v_installation_id
      AND status IN ('queued', 'draining', 'removing', 'uncertain')
    ORDER BY created_at DESC
    LIMIT 1
    FOR UPDATE;

    IF FOUND THEN
        RETURN yoao_inference_topology_v1._plugin_removal_job_projection(v_row, true);
    END IF;

    INSERT INTO yoao_inference_topology_v1.plugin_removal_jobs (
        installation_id,
        registry_id,
        removal_kind,
        execution_mode,
        status,
        deploy_job_id,
        expected_revision,
        launch_identity,
        requested_by_id
    ) VALUES (
        v_installation_id,
        (p_input ->> 'registry_id')::uuid,
        p_input ->> 'removal_kind',
        p_input ->> 'execution_mode',
        COALESCE(NULLIF(p_input ->> 'status', ''), 'draining'),
        NULLIF(p_input ->> 'deploy_job_id', ''),
        (p_input ->> 'expected_revision')::integer,
        CASE
            WHEN p_input ? 'launch_identity' AND pg_catalog.jsonb_typeof(p_input -> 'launch_identity') = 'object'
            THEN p_input -> 'launch_identity'
            ELSE NULL
        END,
        CASE
            WHEN p_input ? 'requested_by_id' AND NULLIF(p_input ->> 'requested_by_id', '') IS NOT NULL
            THEN (p_input ->> 'requested_by_id')::uuid
            ELSE NULL
        END
    )
    RETURNING * INTO v_row;

    RETURN yoao_inference_topology_v1._plugin_removal_job_projection(v_row, false);
END;
$function$;
""",
        r"""
CREATE OR REPLACE FUNCTION yoao_inference_topology_v1.get_plugin_removal_job(
    p_job_id uuid
) RETURNS jsonb
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path TO 'pg_catalog', 'pg_temp'
AS $function$
    SELECT yoao_inference_topology_v1._plugin_removal_job_projection(r, false)
    FROM yoao_inference_topology_v1.plugin_removal_jobs AS r
    WHERE r.id = p_job_id;
$function$;
""",
        r"""
CREATE OR REPLACE FUNCTION yoao_inference_topology_v1.list_plugin_removal_jobs(
    p_installation_id uuid DEFAULT NULL
) RETURNS jsonb
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path TO 'pg_catalog', 'pg_temp'
AS $function$
    SELECT COALESCE(
        pg_catalog.jsonb_agg(
            yoao_inference_topology_v1._plugin_removal_job_projection(r, false)
            ORDER BY r.created_at DESC
        ),
        '[]'::jsonb
    )
    FROM (
        SELECT *
        FROM yoao_inference_topology_v1.plugin_removal_jobs
        WHERE p_installation_id IS NULL OR installation_id = p_installation_id
        ORDER BY created_at DESC
        LIMIT 100
    ) AS r;
$function$;
""",
        r"""
CREATE OR REPLACE FUNCTION yoao_inference_topology_v1.update_plugin_removal_job(
    p_input jsonb
) RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO 'pg_catalog', 'pg_temp'
AS $function$
DECLARE
    v_job_id uuid := (p_input ->> 'id')::uuid;
    v_row yoao_inference_topology_v1.plugin_removal_jobs%ROWTYPE;
    v_next_status text;
BEGIN
    SELECT * INTO v_row
    FROM yoao_inference_topology_v1.plugin_removal_jobs
    WHERE id = v_job_id
    FOR UPDATE;
    IF NOT FOUND THEN
        RETURN NULL;
    END IF;
    v_next_status := COALESCE(NULLIF(p_input ->> 'status', ''), v_row.status);
    UPDATE yoao_inference_topology_v1.plugin_removal_jobs
    SET status = v_next_status,
        deploy_job_id = COALESCE(NULLIF(p_input ->> 'deploy_job_id', ''), deploy_job_id),
        error_code = CASE WHEN p_input ? 'error_code' THEN NULLIF(p_input ->> 'error_code', '') ELSE error_code END,
        error_message = CASE WHEN p_input ? 'error_message' THEN NULLIF(p_input ->> 'error_message', '') ELSE error_message END,
        updated_at = pg_catalog.now(),
        completed_at = CASE
            WHEN v_next_status IN ('succeeded', 'failed') THEN COALESCE(completed_at, pg_catalog.now())
            ELSE completed_at
        END
    WHERE id = v_job_id
    RETURNING * INTO v_row;
    RETURN yoao_inference_topology_v1._plugin_removal_job_projection(v_row, false);
END;
$function$;
""",
        r"""
REVOKE ALL ON FUNCTION yoao_inference_topology_v1.lock_video_prediction_pool_for_edition(uuid,uuid,uuid,boolean) FROM PUBLIC;
""",
        r"""
REVOKE ALL ON FUNCTION yoao_inference_topology_v1.lock_native_prediction_route_for_edition(uuid,uuid,uuid,boolean) FROM PUBLIC;
""",
        r"""
REVOKE ALL ON FUNCTION yoao_inference_topology_v1.update_direct_plugin_credentials(uuid,integer,text,text,text) FROM PUBLIC;
""",
        r"""
REVOKE ALL ON FUNCTION yoao_inference_topology_v1._plugin_removal_job_projection(yoao_inference_topology_v1.plugin_removal_jobs,boolean) FROM PUBLIC;
""",
        "REVOKE ALL ON FUNCTION yoao_inference_topology_v1.enqueue_plugin_removal_job(jsonb) FROM PUBLIC;",
        "REVOKE ALL ON FUNCTION yoao_inference_topology_v1.get_plugin_removal_job(uuid) FROM PUBLIC;",
        "REVOKE ALL ON FUNCTION yoao_inference_topology_v1.list_plugin_removal_jobs(uuid) FROM PUBLIC;",
        "REVOKE ALL ON FUNCTION yoao_inference_topology_v1.update_plugin_removal_job(jsonb) FROM PUBLIC;",
        r"""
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
""",
        r"""
CREATE UNIQUE INDEX IF NOT EXISTS uq_remote_compute_nodes_active_endpoint
    ON yoao_inference_topology_v1.remote_compute_nodes (lower(ssh_host), ssh_port, ssh_username)
    WHERE status IN ('pending_pair', 'paired', 'fingerprint_mismatch');
""",
        "REVOKE ALL ON TABLE yoao_inference_topology_v1.remote_compute_nodes FROM PUBLIC;",
        r"""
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
""",
        r"""
REVOKE ALL ON FUNCTION yoao_inference_topology_v1._remote_compute_node_projection(
    yoao_inference_topology_v1.remote_compute_nodes,
    boolean
) FROM PUBLIC;
""",
        r"""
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
""",
        r"""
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
""",
        r"""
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
""",
        r"""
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
""",
        r"""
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
""",
        r"""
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
""",
        r"""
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
""",
        r"""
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
""",
        "REVOKE ALL ON FUNCTION yoao_inference_topology_v1.list_remote_compute_nodes(boolean) FROM PUBLIC;",
        "REVOKE ALL ON FUNCTION yoao_inference_topology_v1.get_remote_compute_node(uuid) FROM PUBLIC;",
        "REVOKE ALL ON FUNCTION yoao_inference_topology_v1.get_remote_compute_node_secret(uuid) FROM PUBLIC;",
        "REVOKE ALL ON FUNCTION yoao_inference_topology_v1.upsert_remote_compute_node(jsonb) FROM PUBLIC;",
        "REVOKE ALL ON FUNCTION yoao_inference_topology_v1.confirm_remote_compute_node_pair(uuid) FROM PUBLIC;",
        r"""
REVOKE ALL ON FUNCTION yoao_inference_topology_v1.mark_remote_compute_node_fingerprint_mismatch(uuid, text) FROM PUBLIC;
""",
        r"""
REVOKE ALL ON FUNCTION yoao_inference_topology_v1.revoke_remote_compute_node(uuid, text, text, text) FROM PUBLIC;
""",
        "REVOKE ALL ON FUNCTION yoao_inference_topology_v1.has_encrypted_remote_node_keys() FROM PUBLIC;",
    )
    _grant_like(
        _PREPARE,
        "yoao_inference_topology_v1.has_encrypted_plugin_credentials()",
        "yoao_inference_topology_v1.lock_video_prediction_pool_for_edition(uuid,uuid,uuid,boolean)",
        "yoao_inference_topology_v1.lock_native_prediction_route_for_edition(uuid,uuid,uuid,boolean)",
        "yoao_inference_topology_v1.update_direct_plugin_credentials(uuid,integer,text,text,text)",
        "yoao_inference_topology_v1.enqueue_plugin_removal_job(jsonb)",
        "yoao_inference_topology_v1.get_plugin_removal_job(uuid)",
        "yoao_inference_topology_v1.list_plugin_removal_jobs(uuid)",
        "yoao_inference_topology_v1.update_plugin_removal_job(jsonb)",
        "yoao_inference_topology_v1.list_remote_compute_nodes(boolean)",
        "yoao_inference_topology_v1.get_remote_compute_node(uuid)",
        "yoao_inference_topology_v1.get_remote_compute_node_secret(uuid)",
        "yoao_inference_topology_v1.upsert_remote_compute_node(jsonb)",
        "yoao_inference_topology_v1.confirm_remote_compute_node_pair(uuid)",
        "yoao_inference_topology_v1.mark_remote_compute_node_fingerprint_mismatch(uuid, text)",
        "yoao_inference_topology_v1.revoke_remote_compute_node(uuid, text, text, text)",
        "yoao_inference_topology_v1.has_encrypted_remote_node_keys()",
    )


_CONFIGURE = """    IF p_action='configure_scheduling' THEN
        DECLARE
            budget integer;
            priority integer;
            concurrency integer;
            params jsonb;
            probe jsonb := r.health_meta->'gpu_arbiter_probe';
            residency jsonb := r.health_meta->'residency';
            subject jsonb;
            horizon timestamptz;
        BEGIN
            IF status IS DISTINCT FROM 'active' OR coalesce(v_phase,'active') <> 'active'
               OR i->>'installation_id' IS DISTINCT FROM p_id::text THEN
                RAISE EXCEPTION USING ERRCODE='22023', MESSAGE='plugin_not_active';
            END IF;
            IF NOT yoao_inference_gpu_v1._exact_keys(evidence,
                    ARRAY['name','gpu_resource_id','vram_budget_mb','eviction_priority','max_concurrency'])
               OR jsonb_typeof(evidence->'name') IS DISTINCT FROM 'string'
               OR length(btrim(evidence->>'name')) NOT BETWEEN 1 AND 255
               OR evidence->>'gpu_resource_id' IS DISTINCT FROM r.gpu_resource_id
               OR i#>>'{resource,gpu_resource_id}' IS DISTINCT FROM r.gpu_resource_id THEN
                RAISE EXCEPTION USING ERRCODE='22023', MESSAGE='invalid_plugin_configuration';
            END IF;
            priority := yoao_inference_gpu_v1._int(evidence->'eviction_priority',-2147483648,2147483647);
            IF evidence->'max_concurrency' <> 'null'::jsonb THEN
                concurrency := yoao_inference_gpu_v1._int(evidence->'max_concurrency',1,32);
            END IF;
            IF r.gpu_resource_id IS NOT NULL THEN
                budget := yoao_inference_gpu_v1._int(evidence->'vram_budget_mb',1,2147483647);
            ELSIF evidence->'vram_budget_mb' <> 'null'::jsonb OR priority <> r.eviction_priority THEN
                RAISE EXCEPTION USING ERRCODE='22023', MESSAGE='invalid_plugin_configuration';
            END IF;
            params := r.extra_params;
            IF concurrency IS NOT NULL THEN
                params := jsonb_set(params,'{max_concurrency}',to_jsonb(concurrency));
            END IF;
            IF ROW(params,budget,priority) IS NOT DISTINCT FROM
               ROW(r.extra_params,r.vram_budget_mb,r.eviction_priority) THEN
                IF r.name = btrim(evidence->>'name') THEN
                    RETURN jsonb_build_object('registry_id',p_id,'installation',i - 'auth_token_sha256');
                END IF;
            ELSE
                PERFORM 1 FROM public.ml_backend_pool_members WHERE registry_id=p_id FOR UPDATE NOWAIT;
                IF EXISTS (SELECT 1 FROM public.ml_backend_pool_members
                           WHERE registry_id=p_id AND traffic_state='active') THEN
                    RAISE EXCEPTION USING ERRCODE='22023', MESSAGE='plugin_pause_required';
                END IF;
                PERFORM 1 FROM yoao_inference_routing_v1.registry_state
                    WHERE registry_id=p_id FOR UPDATE NOWAIT;
                IF NOT FOUND OR NOT yoao_inference_routing_v1._tracker_scopes_physically_retired(p_id)
                   OR yoao_inference_routing_v1._routing_has_unresolved(p_id)
                   OR yoao_inference_routing_v1._routing_has_control(p_id)
                   OR EXISTS (SELECT 1 FROM yoao_inference_routing_v1.control_attempts a
                       JOIN yoao_inference_routing_v1.controls c ON c.id=a.control_id
                       WHERE c.registry_id=p_id AND a.state IN ('active','uncertain')) THEN
                    RAISE EXCEPTION USING ERRCODE='22023', MESSAGE='plugin_work_pending';
                END IF;
                IF r.gpu_resource_id IS NOT NULL THEN
                    IF NOT yoao_inference_gpu_v1._lock_resource(r.gpu_resource_id,false)
                       OR NOT pg_try_advisory_xact_lock(hashtextextended('aap:gpu-membership-promotion',0)) THEN
                        RAISE EXCEPTION USING ERRCODE='22023', MESSAGE='plugin_work_pending';
                    END IF;
                    subject := yoao_inference_gpu_v1.gpu_authority_step('cold_runtime_subject',
                        jsonb_build_object('backend_registry_id',p_id,'gpu_resource_id',r.gpu_resource_id,
                                           'expected_challenge',NULL)::text)->'result';
                    SELECT token_expiry_high_water INTO horizon FROM public.gpu_backend_fences
                        WHERE backend_registry_id=p_id;
                    IF NOT coalesce(subject->>'status'='ready'
                       AND yoao_inference_gpu_v1._residency_shape(residency)
                       AND residency->'gpu_loaded'='false'::jsonb
                       AND residency#>>'{identity,backend_registry_id}'=p_id::text
                       AND residency#>>'{identity,gpu_resource_id}'=r.gpu_resource_id
                       AND residency->>'boot_id'=active->>'boot_id'
                       AND probe->>'backend_registry_id'=p_id::text
                       AND probe->>'gpu_resource_id'=r.gpu_resource_id
                       AND probe->>'membership_state'='active'
                       AND probe->>'membership_epoch'=subject#>>'{subject,membership_epoch}'
                       AND probe->>'protocol_version'='1' AND probe->>'challenge' ~ '^[a-f0-9]{64}$'
                       AND (probe->>'probe_started_at')::timestamptz > horizon
                       AND (probe->>'probe_started_at')::timestamptz < r.last_checked_at
                       AND r.last_checked_at > clock_timestamp()-interval '3 minutes'
                       AND NOT EXISTS (SELECT 1 FROM public.gpu_backend_cancel_intents
                                       WHERE backend_registry_id=p_id),false) THEN
                        RAISE EXCEPTION USING ERRCODE='22023', MESSAGE='plugin_gpu_not_idle';
                    END IF;
                END IF;
            END IF;
            i := i || jsonb_build_object('revision',p_revision+1);
            UPDATE public.ml_backend_registry SET name=btrim(evidence->>'name'),
                extra_params=jsonb_set(params,'{plugin}',i), vram_budget_mb=budget,
                eviction_priority=priority,updated_at=clock_timestamp() WHERE id=p_id;
            RETURN jsonb_build_object('registry_id',p_id,'installation',i - 'auth_token_sha256');
        EXCEPTION WHEN lock_not_available OR serialization_failure THEN
            RAISE EXCEPTION USING ERRCODE='22023', MESSAGE='plugin_work_pending';
        END;
    END IF;
"""

_RESCHEDULE = """        IF runtime_epoch > 0 AND OLD.gpu_resource_id IS NOT NULL
           AND NEW.gpu_resource_id = OLD.gpu_resource_id
           AND OLD.extra_params #>> '{plugin,status}' = 'active'
           AND NEW.extra_params - 'max_concurrency' = jsonb_set(OLD.extra_params - 'max_concurrency',
               '{plugin,revision}',to_jsonb((OLD.extra_params #>> '{plugin,revision}')::integer+1))
           AND ROW(OLD.url,OLD.auth_method,OLD.auth_token) IS NOT DISTINCT FROM
               ROW(NEW.url,NEW.auth_method,NEW.auth_token)
           AND current_user = (SELECT pg_get_userbyid(proowner) FROM pg_proc
               WHERE oid='yoao_inference_topology_v1.command_plugin_installation(uuid,integer,text,text)'::regprocedure)
        THEN
            UPDATE public.gpu_backend_fences SET runtime_epoch_high_water=runtime_epoch+1,
                updated_at=clock_timestamp() WHERE backend_registry_id=OLD.id;
            UPDATE public.gpu_backend_memberships SET vram_budget_mb=NEW.vram_budget_mb,
                eviction_priority=NEW.eviction_priority, max_concurrency=new_max_concurrency,
                updated_at=clock_timestamp() WHERE backend_registry_id=OLD.id
                AND gpu_resource_id=OLD.gpu_resource_id AND state='active';
            IF NOT FOUND THEN
                RAISE EXCEPTION USING ERRCODE='22023', MESSAGE='plugin_gpu_not_idle';
            END IF;
            UPDATE public.ml_backend_registry SET state='disconnected',health_meta=NULL,
                last_checked_at=NULL,error_message=NULL WHERE id=NEW.id;
            RETURN NEW;
        END IF;
"""


_UNREGISTERED = "NOT (COALESCE(ext_reg.extra_params, '{}'::jsonb) ?| ARRAY['plugin', 'plugin_lifecycle'])"
_DIRECT = """(
                     ext_reg.extra_params #>> '{plugin,execution_mode}' = 'direct'
                 AND ext_reg.extra_params #>> '{plugin,installation_id}' = ext_reg.id::text
                 AND ext_reg.extra_params #>> '{plugin,manifest,execution_mode}' = 'direct'
                 AND ext_reg.extra_params #>> '{plugin,manifest,protocol_version}' = 'yoao-inference/v2'
                 AND ext_reg.extra_params #>> '{plugin,manifest,plugin_id}' <> ''
                 AND ext_reg.extra_params #>> '{plugin,manifest,version}' <> ''
                 AND ext_reg.extra_params #>> '{plugin,resource,gpu_resource_id}' IS NULL
                 AND ext_reg.extra_params #>> '{plugin,resource,physical_gpu_uuid}' IS NULL
                 AND ext_reg.extra_params #> '{plugin_lifecycle,launch}' IS NULL
                 AND ext_reg.extra_params #>> '{plugin_lifecycle,activation,endpoint}' = ext_reg.url
                 AND ext_reg.extra_params #>> '{plugin_lifecycle,activation,boot_id}' <> ''
                 AND ext_reg.extra_params #> '{plugin_lifecycle,activation,control_epoch}' = 'null'::jsonb
                )"""

_START = """    IF v_registry.extra_params #>> '{plugin,execution_mode}' = 'direct' AND (
           v_registry.extra_params #>> '{plugin,status}' IS DISTINCT FROM 'active'
        OR v_registry.state IS DISTINCT FROM 'connected'
        OR v_registry.last_checked_at IS NULL
        OR v_registry.last_checked_at < pg_catalog.clock_timestamp() - pg_catalog.make_interval(secs=>v_age::integer)
        OR binding->>'boot_id' IS NULL
        OR v_scope.reservation_boot_id IS DISTINCT FROM binding->>'boot_id'
        OR v_registry.health_meta #>> '{residency,boot_id}' IS DISTINCT FROM binding->>'boot_id'
        OR v_registry.extra_params #>> '{plugin_lifecycle,activation,boot_id}' IS DISTINCT FROM binding->>'boot_id'
    ) THEN
        RETURN yoao_inference_routing_v1._routing_rejected('transport_changed');
    END IF;
"""

_CANCEL = """        IF is_direct AND yoao_inference_routing_v1._routing_has_control(p_id) THEN
            DECLARE cancelled_id uuid;
            BEGIN
                DELETE FROM yoao_inference_routing_v1.controls c
                USING yoao_inference_routing_v1.registry_state s
                WHERE c.registry_id=p_id AND s.registry_id=p_id
                  AND c.kind='epoch' AND c.phase='prepared'
                  AND c.recovered_kind IS NULL AND c.retired_epoch IS NULL
                  AND c.backend_incarnation IS NULL AND s.backend_incarnation IS NULL
                  AND s.continuity='unverified' AND c.config_revision=s.config_revision
                  AND c.realm=s.realm AND s.realm=yoao_inference_routing_v1._routing_realm()
                  AND NOT EXISTS (SELECT 1 FROM yoao_inference_routing_v1.scopes q WHERE q.registry_id=p_id)
                  AND NOT EXISTS (SELECT 1 FROM yoao_inference_routing_v1.control_attempts a WHERE a.control_id=c.id)
                  AND NOT EXISTS (SELECT 1 FROM yoao_inference_routing_v1.plugin_replacement_bindings b WHERE b.registry_id=p_id)
                RETURNING c.id INTO cancelled_id;
                IF NOT FOUND THEN
                    RAISE EXCEPTION USING ERRCODE='22023', MESSAGE='routing activity blocks cancellation';
                END IF;
                lifecycle := lifecycle || jsonb_build_object('cancelled_control_id',cancelled_id);
            END;
        END IF;
"""


def _external_guard(indent: int, statuses: str) -> tuple[str, str]:
    prefix = "ext_reg.gpu_resource_id IS NULL\n" + " " * indent + "AND "
    active = "ext_reg.extra_params #>> '{plugin,status}' " + statuses
    return (
        prefix + _UNREGISTERED,
        prefix + f"({_UNREGISTERED} OR ({_DIRECT} AND {active}))",
    )


def _scheduling_and_routing() -> None:
    auth = "IF v_registry.auth_method IS DISTINCT FROM 'token'"
    _patch(
        f"{_ROUTING}._routing_step_0279(text,text)",
        _external_guard(25, "= 'active'"),
        _external_guard(17, "IN ('active','disabled')"),
        (
            auth,
            "IF v_registry.extra_params #>> '{plugin,execution_mode}' = 'direct'\n           OR v_registry.auth_method IS DISTINCT FROM 'token'",
        ),
    )
    start = "    IF (binding->>'revalidate')::boolean IS DISTINCT FROM"
    _patch(f"{_ROUTING}.model_dispatch_step(text)", (start, _START + start))
    cancelled = "        lifecycle := lifecycle || jsonb_build_object('cancelled_prepared',true);"
    launch = "    IF p_action='record_launch' THEN\n"
    _patch(
        _COMMAND,
        (launch, _CONFIGURE + launch),
        (
            """    terminal_drain_supported boolean;
    stopped_entries jsonb;
""",
            "",
        ),
        (
            """               OR jsonb_typeof(evidence->'terminal_drain_supported') IS DISTINCT FROM 'boolean'
               OR jsonb_typeof(evidence->'pool_ids') IS DISTINCT FROM 'array'""",
            """               OR evidence->'terminal_drain_supported' IS DISTINCT FROM 'false'::jsonb
               OR jsonb_typeof(evidence->'pool_ids') IS DISTINCT FROM 'array'""",
        ),
        (
            """            terminal_drain_supported := (evidence->>'terminal_drain_supported')::boolean;
            IF active IS NOT NULL AND active <> 'null'::jsonb THEN
                IF coalesce((active->>'terminal_drain_supported')::boolean, false)
                   AND NOT terminal_drain_supported THEN
                    RAISE EXCEPTION USING ERRCODE='22023', MESSAGE='direct plugin requires terminal drain proof';
                END IF;
                IF NOT terminal_drain_supported
                   AND evidence->>'boot_id' IS DISTINCT FROM active->>'boot_id' THEN
                    RAISE EXCEPTION USING ERRCODE='22023', MESSAGE='invalid or stale plugin quiescence proof';
                END IF;
            END IF;""",
            """            IF active IS NOT NULL AND active <> 'null'::jsonb
               AND evidence->>'boot_id' IS DISTINCT FROM active->>'boot_id' THEN
                RAISE EXCEPTION USING ERRCODE='22023', MESSAGE='invalid or stale plugin quiescence proof';
            END IF;""",
        ),
        (
            """            stopped_entries := CASE
                WHEN terminal_drain_supported THEN
                    CASE
                        WHEN active IS NOT NULL AND active <> 'null'::jsonb
                             AND coalesce(active->>'boot_id','') <> ''
                             AND active->>'boot_id' IS DISTINCT FROM evidence->>'boot_id'
                        THEN jsonb_build_array(
                            jsonb_build_object('container_id',NULL,'boot_id',active->'boot_id'),
                            jsonb_build_object('container_id',NULL,'boot_id',evidence->'boot_id')
                        )
                        ELSE jsonb_build_array(
                            jsonb_build_object('container_id',NULL,'boot_id',evidence->'boot_id')
                        )
                    END
                ELSE '[]'::jsonb
            END;
            lifecycle := lifecycle || jsonb_build_object(
                'proof',evidence || jsonb_build_object('revision',p_revision+1),
                'stopped',coalesce(lifecycle->'stopped','[]'::jsonb) || stopped_entries
            );""",
            """            lifecycle := lifecycle || jsonb_build_object(
                'proof',evidence || jsonb_build_object('revision',p_revision+1)
            );""",
        ),
        (cancelled, _CANCEL + cancelled),
    )
    lookup = "WHERE registry.url = p_url"
    _patch(
        f"{_TOPOLOGY}.registry_url_owner(text)",
        (
            lookup,
            lookup
            + " AND COALESCE(registry.extra_params #>> '{plugin,status}', '') <> 'retired'",
        ),
    )
    change = "        IF runtime_epoch > 0 AND NOT COALESCE((\n"
    _patch(_SYNC, (change, _RESCHEDULE + change))


def upgrade() -> None:
    op.get_bind().exec_driver_sql("""
DELETE FROM public.system_settings
WHERE key IN (
    'format_adapter_host_allowlist',
    'format_adapter_loopback_host_allowlist',
    'format_adapter_allow_insecure_http_hosts',
    'notification_channel_host_allowlist',
    'notification_channel_allow_insecure_http_hosts',
    'inference_plugin_private_host_allowlist',
    'inference_plugin_loopback_host_allowlist',
    'personal_notification_egress_host_allowlist',
    'plugin_catalog_source_host_allowlist'
);
""")
    _format_adapters()
    _built_in_channels()
    _settings_and_catalog()
    _training()
    _installations()
    _scheduling_and_routing()


def downgrade() -> None:
    raise NotImplementedError(
        "Retired HTTP adapters and removed credentials cannot be restored"
    )
