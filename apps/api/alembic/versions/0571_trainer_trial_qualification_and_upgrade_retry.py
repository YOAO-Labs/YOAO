"""Trainer executor trial jobs, candidate upgrade preservation, and in-place retry."""

from __future__ import annotations

from alembic import op
from sqlalchemy import text

revision = "bo0571"
down_revision = "bo0569"
branch_labels = depends_on = None

_ANCHOR_SIGNATURE = "yoao_learning_v1.register_trainer_plugin(jsonb)"

_UPGRADE_STATEMENTS: tuple[str, ...] = (
    """
    ALTER TABLE yoao_learning_v1.trainer_plugins
        ADD COLUMN IF NOT EXISTS candidate_payload jsonb
        CHECK (
            candidate_payload IS NULL
            OR pg_catalog.jsonb_typeof(candidate_payload) = 'object'
        )
    """,
    """
    DROP INDEX IF EXISTS yoao_learning_v1.uq_trainer_plugins_active_framework
    """,
    """
    CREATE UNIQUE INDEX uq_trainer_plugins_active_framework
        ON yoao_learning_v1.trainer_plugins (framework_id)
        WHERE status = 'enabled'
    """,
    """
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
    $$
    """,
    """
    REVOKE ALL ON FUNCTION yoao_learning_v1._trainer_plugin_candidate_projection(
        yoao_learning_v1.trainer_plugins
    ) FROM PUBLIC
    """,
    """
    CREATE OR REPLACE FUNCTION yoao_learning_v1.get_trainer_plugin_candidate(
        p_plugin_id text
    ) RETURNS jsonb
    LANGUAGE plpgsql
    STABLE
    SECURITY DEFINER
    SET search_path = pg_catalog, pg_temp
    AS $$
    DECLARE
        v_row yoao_learning_v1.trainer_plugins%ROWTYPE;
    BEGIN
        SELECT * INTO v_row
        FROM yoao_learning_v1.trainer_plugins
        WHERE plugin_id = p_plugin_id;
        IF NOT FOUND OR v_row.candidate_payload IS NULL THEN
            RETURN NULL;
        END IF;
        RETURN yoao_learning_v1._trainer_plugin_candidate_projection(v_row);
    END;
    $$
    """,
    """
    CREATE OR REPLACE FUNCTION yoao_learning_v1.clear_trainer_plugin_candidate(
        p_plugin_id text
    ) RETURNS jsonb
    LANGUAGE plpgsql
    SECURITY DEFINER
    SET search_path = pg_catalog, pg_temp
    AS $$
    DECLARE
        v_row yoao_learning_v1.trainer_plugins%ROWTYPE;
    BEGIN
        SELECT * INTO v_row
        FROM yoao_learning_v1.trainer_plugins
        WHERE plugin_id = p_plugin_id
        FOR UPDATE;
        IF NOT FOUND THEN
            RAISE EXCEPTION 'trainer_plugin_not_found' USING ERRCODE = 'P0002';
        END IF;
        IF v_row.candidate_payload IS NOT NULL THEN
            UPDATE yoao_learning_v1.trainer_plugins
            SET
                candidate_payload = NULL,
                updated_at = pg_catalog.now()
            WHERE id = v_row.id
            RETURNING * INTO v_row;
        END IF;
        RETURN yoao_learning_v1._trainer_plugin_projection(v_row);
    END;
    $$
    """,
    """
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
    $$
    """,
    """
    CREATE OR REPLACE FUNCTION yoao_learning_v1.qualify_trainer_plugin(
        p_input jsonb
    ) RETURNS jsonb
    LANGUAGE plpgsql
    SECURITY DEFINER
    SET search_path = pg_catalog, pg_temp
    AS $$
    DECLARE
        v_plugin_id text := p_input->>'plugin_id';
        v_expected_revision integer := (p_input->>'expected_revision')::integer;
        v_report_sha256 text := p_input->>'qualification_report_sha256';
        v_report jsonb := p_input->'qualification_report';
        v_row yoao_learning_v1.trainer_plugins%ROWTYPE;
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
        IF v_report_sha256 IS NULL
           OR v_report_sha256 !~ '^[0-9a-f]{64}$'
           OR v_report IS NULL
           OR pg_catalog.jsonb_typeof(v_report) <> 'object'
        THEN
            RAISE EXCEPTION 'invalid_qualification_report' USING ERRCODE = '22023';
        END IF;

        IF v_row.status = 'enabled' AND v_row.candidate_payload IS NOT NULL THEN
            UPDATE yoao_learning_v1.trainer_plugins
            SET
                revision = v_row.revision + 1,
                candidate_payload = pg_catalog.jsonb_build_object(
                    'status', 'qualified',
                    'registration', v_row.candidate_payload->'registration',
                    'qualification_report_sha256', v_report_sha256,
                    'qualification_report', v_report,
                    'qualified_at', v_now,
                    'staged_at', v_row.candidate_payload->'staged_at'
                ),
                updated_at = v_now
            WHERE id = v_row.id
            RETURNING * INTO v_row;

            RETURN yoao_learning_v1._trainer_plugin_candidate_projection(v_row);
        END IF;

        IF v_row.status NOT IN ('registered', 'qualified', 'disabled') THEN
            RAISE EXCEPTION 'trainer_plugin_cannot_qualify_in_status' USING ERRCODE = '22023';
        END IF;

        UPDATE yoao_learning_v1.trainer_plugins
        SET
            status = CASE WHEN v_row.status = 'registered' THEN 'qualified' ELSE v_row.status END,
            revision = v_row.revision + 1,
            qualification_report_sha256 = v_report_sha256,
            qualification_report = v_report,
            qualified_at = v_now,
            updated_at = v_now
        WHERE id = v_row.id
        RETURNING * INTO v_row;

        RETURN yoao_learning_v1._trainer_plugin_projection(v_row);
    END;
    $$
    """,
    """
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
    $$
    """,
    """
    CREATE TABLE IF NOT EXISTS yoao_learning_v1.trainer_trial_jobs (
        id uuid PRIMARY KEY DEFAULT pg_catalog.gen_random_uuid(),
        plugin_id text,
        execution_mode text NOT NULL
            CHECK (execution_mode IN ('container', 'local_process')),
        artifact text
            CHECK (
                (
                    execution_mode = 'container'
                    AND artifact IS NOT NULL
                    AND artifact ~ '^[^@\\s]+@sha256:[0-9a-f]{64}$'
                )
                OR (execution_mode = 'local_process' AND artifact IS NULL)
            ),
        package_path text,
        source_tier text NOT NULL DEFAULT 'third_party'
            CHECK (source_tier IN ('official', 'third_party')),
        security_profile text NOT NULL DEFAULT 'lan'
            CHECK (security_profile IN ('lan', 'strict')),
        auto_enable boolean NOT NULL DEFAULT false,
        target_resource_id text,
        manifest jsonb CHECK (manifest IS NULL OR pg_catalog.jsonb_typeof(manifest) = 'object'),
        capabilities_snapshot jsonb CHECK (
            capabilities_snapshot IS NULL
            OR pg_catalog.jsonb_typeof(capabilities_snapshot) = 'object'
        ),
        status text NOT NULL DEFAULT 'queued'
            CHECK (status IN ('queued', 'running', 'succeeded', 'failed', 'cancelled')),
        phase text NOT NULL DEFAULT 'queued',
        cancel_requested boolean NOT NULL DEFAULT false,
        resource_id text,
        executor_id text,
        boot_id uuid,
        claim_id uuid,
        lease_token_sha256 text
            CHECK (lease_token_sha256 IS NULL OR lease_token_sha256 ~ '^[0-9a-f]{64}$'),
        requested_by_id uuid,
        exit_code integer,
        logs jsonb NOT NULL DEFAULT '[]'::jsonb
            CHECK (pg_catalog.jsonb_typeof(logs) = 'array'),
        trial_evidence jsonb
            CHECK (trial_evidence IS NULL OR pg_catalog.jsonb_typeof(trial_evidence) = 'object'),
        qualification_report jsonb
            CHECK (
                qualification_report IS NULL
                OR pg_catalog.jsonb_typeof(qualification_report) = 'object'
            ),
        qualification_report_sha256 text
            CHECK (
                qualification_report_sha256 IS NULL
                OR qualification_report_sha256 ~ '^[0-9a-f]{64}$'
            ),
        result_plugin jsonb
            CHECK (result_plugin IS NULL OR pg_catalog.jsonb_typeof(result_plugin) = 'object'),
        error_code text,
        error_message text,
        heartbeat_at timestamptz,
        started_at timestamptz,
        completed_at timestamptz,
        created_at timestamptz NOT NULL DEFAULT pg_catalog.now(),
        updated_at timestamptz NOT NULL DEFAULT pg_catalog.now()
    )
    """,
    """
    REVOKE ALL ON TABLE yoao_learning_v1.trainer_trial_jobs FROM PUBLIC
    """,
    """
    CREATE INDEX IF NOT EXISTS ix_trainer_trial_jobs_status_created
        ON yoao_learning_v1.trainer_trial_jobs (status, created_at)
    """,
    """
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
    $$
    """,
    """
    REVOKE ALL ON FUNCTION yoao_learning_v1._trainer_trial_job_projection(
        yoao_learning_v1.trainer_trial_jobs
    ) FROM PUBLIC
    """,
    """
    CREATE OR REPLACE FUNCTION yoao_learning_v1.enqueue_trainer_trial_job(
        p_input jsonb
    ) RETURNS jsonb
    LANGUAGE plpgsql
    SECURITY DEFINER
    SET search_path = pg_catalog, pg_temp
    AS $$
    DECLARE
        v_mode text := COALESCE(p_input->>'execution_mode', 'container');
        v_plugin_id text := NULLIF(pg_catalog.btrim(COALESCE(p_input->>'plugin_id', '')), '');
        v_artifact text := NULLIF(pg_catalog.btrim(COALESCE(p_input->>'artifact', '')), '');
        v_package_path text := NULLIF(pg_catalog.btrim(COALESCE(p_input->>'package_path', '')), '');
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
            COALESCE(p_input->>'source_tier', 'third_party'),
            COALESCE(p_input->>'security_profile', 'lan'),
            COALESCE((p_input->>'auto_enable')::boolean, false),
            NULLIF(pg_catalog.btrim(COALESCE(p_input->>'target_resource_id', '')), ''),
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
    $$
    """,
    """
    CREATE OR REPLACE FUNCTION yoao_learning_v1.get_trainer_trial_job(
        p_trial_id uuid
    ) RETURNS jsonb
    LANGUAGE plpgsql
    STABLE
    SECURITY DEFINER
    SET search_path = pg_catalog, pg_temp
    AS $$
    DECLARE
        v_row yoao_learning_v1.trainer_trial_jobs%ROWTYPE;
    BEGIN
        SELECT * INTO v_row
        FROM yoao_learning_v1.trainer_trial_jobs
        WHERE id = p_trial_id;
        IF NOT FOUND THEN
            RETURN NULL;
        END IF;
        RETURN yoao_learning_v1._trainer_trial_job_projection(v_row);
    END;
    $$
    """,
    """
    CREATE OR REPLACE FUNCTION yoao_learning_v1.list_trainer_trial_jobs(
        p_plugin_id text DEFAULT NULL,
        p_limit integer DEFAULT 20
    ) RETURNS jsonb
    LANGUAGE plpgsql
    STABLE
    SECURITY DEFINER
    SET search_path = pg_catalog, pg_temp
    AS $$
    DECLARE
        v_items jsonb;
        v_cap integer := GREATEST(1, LEAST(COALESCE(p_limit, 20), 100));
    BEGIN
        SELECT COALESCE(
            pg_catalog.jsonb_agg(yoao_learning_v1._trainer_trial_job_projection(sub)),
            '[]'::jsonb
        )
        INTO v_items
        FROM (
            SELECT *
            FROM yoao_learning_v1.trainer_trial_jobs t
            WHERE p_plugin_id IS NULL OR t.plugin_id = p_plugin_id
            ORDER BY t.created_at DESC, t.id DESC
            LIMIT v_cap
        ) sub;
        RETURN v_items;
    END;
    $$
    """,
    """
    CREATE OR REPLACE FUNCTION yoao_learning_v1.cancel_trainer_trial_job(
        p_trial_id uuid
    ) RETURNS jsonb
    LANGUAGE plpgsql
    SECURITY DEFINER
    SET search_path = pg_catalog, pg_temp
    AS $$
    DECLARE
        v_row yoao_learning_v1.trainer_trial_jobs%ROWTYPE;
        v_now timestamptz := pg_catalog.now();
    BEGIN
        SELECT * INTO v_row
        FROM yoao_learning_v1.trainer_trial_jobs
        WHERE id = p_trial_id
        FOR UPDATE;
        IF NOT FOUND THEN
            RAISE EXCEPTION 'trainer_trial_job_not_found' USING ERRCODE = 'P0002';
        END IF;
        IF v_row.status IN ('succeeded', 'failed', 'cancelled') THEN
            RETURN yoao_learning_v1._trainer_trial_job_projection(v_row);
        END IF;
        IF v_row.status = 'queued' THEN
            UPDATE yoao_learning_v1.trainer_trial_jobs
            SET
                status = 'cancelled',
                phase = 'cancelled',
                cancel_requested = true,
                error_code = 'trial_cancelled',
                error_message = '试训任务已在排队阶段取消',
                completed_at = v_now,
                updated_at = v_now
            WHERE id = v_row.id
            RETURNING * INTO v_row;
        ELSE
            UPDATE yoao_learning_v1.trainer_trial_jobs
            SET
                cancel_requested = true,
                updated_at = v_now
            WHERE id = v_row.id
            RETURNING * INTO v_row;
        END IF;
        RETURN yoao_learning_v1._trainer_trial_job_projection(v_row);
    END;
    $$
    """,
    """
    CREATE OR REPLACE FUNCTION yoao_learning_v1.claim_trainer_trial_job(
        p_input jsonb
    ) RETURNS jsonb
    LANGUAGE plpgsql
    SECURITY DEFINER
    SET search_path = pg_catalog, pg_temp
    AS $$
    DECLARE
        v_resource_id text := p_input->>'resource_id';
        v_executor_id text := p_input->>'executor_id';
        v_boot_id uuid := (p_input->>'boot_id')::uuid;
        v_claim_id uuid := (p_input->>'claim_id')::uuid;
        v_token_sha text := p_input->>'lease_token_sha256';
        v_recover_only boolean := COALESCE((p_input->>'recover_only')::boolean, false);
        v_modes jsonb := COALESCE(p_input->'execution_modes', '[]'::jsonb);
        v_allowed_local jsonb := COALESCE(p_input->'allowed_local_plugins', '[]'::jsonb);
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
              OR t.plugin_id IS NULL
              OR v_allowed_local ? t.plugin_id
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
    $$
    """,
    """
    CREATE OR REPLACE FUNCTION yoao_learning_v1.heartbeat_trainer_trial_job(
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
        v_phase text := COALESCE(NULLIF(p_input->>'phase', ''), 'training');
        v_new_logs jsonb := COALESCE(p_input->'logs', '[]'::jsonb);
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
        IF v_row.status <> 'running'
           OR v_row.executor_id IS DISTINCT FROM v_executor_id
           OR v_row.boot_id IS DISTINCT FROM v_boot_id
           OR v_row.lease_token_sha256 IS DISTINCT FROM v_token_sha
        THEN
            RAISE EXCEPTION 'stale_trial_attempt' USING ERRCODE = '40001';
        END IF;

        UPDATE yoao_learning_v1.trainer_trial_jobs
        SET
            phase = v_phase,
            logs = CASE
                WHEN pg_catalog.jsonb_typeof(v_new_logs) = 'array'
                     AND pg_catalog.jsonb_array_length(v_new_logs) > 0
                THEN v_row.logs || v_new_logs
                ELSE v_row.logs
            END,
            heartbeat_at = v_now,
            updated_at = v_now
        WHERE id = v_row.id
        RETURNING * INTO v_row;

        RETURN pg_catalog.jsonb_build_object(
            'stop', v_row.cancel_requested,
            'reason', CASE WHEN v_row.cancel_requested THEN 'cancel_requested' ELSE NULL END
        );
    END;
    $$
    """,
    """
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
            logs = CASE
                WHEN p_input ? 'logs' AND pg_catalog.jsonb_typeof(p_input->'logs') = 'array'
                THEN p_input->'logs'
                ELSE v_row.logs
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
    $$
    """,
    """
    CREATE OR REPLACE FUNCTION yoao_learning_v1.recover_trainer_trial_job(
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
        v_new_boot_id uuid := (p_input->>'new_boot_id')::uuid;
        v_token_sha text := p_input->>'lease_token_sha256';
        v_row yoao_learning_v1.trainer_trial_jobs%ROWTYPE;
        v_now timestamptz := pg_catalog.now();
    BEGIN
        IF v_new_boot_id IS NULL OR v_new_boot_id = v_boot_id THEN
            RAISE EXCEPTION 'invalid_recovery_boot_id' USING ERRCODE = '22023';
        END IF;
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

        UPDATE yoao_learning_v1.trainer_trial_jobs
        SET
            status = CASE WHEN v_row.cancel_requested THEN 'cancelled' ELSE 'failed' END,
            phase = CASE WHEN v_row.cancel_requested THEN 'cancelled' ELSE 'failed' END,
            error_code = 'execution_lost',
            error_message = '训练执行器重启，已通过独占资源锁确认旧试训进程退出',
            completed_at = v_now,
            updated_at = v_now
        WHERE id = v_row.id
        RETURNING * INTO v_row;

        RETURN yoao_learning_v1._trainer_trial_job_projection(v_row);
    END;
    $$
    """,
    """
    CREATE OR REPLACE FUNCTION yoao_learning_v1.count_blocking_runs_for_trainer(
        p_plugin_id text,
        p_framework_id text
    ) RETURNS integer
    LANGUAGE plpgsql
    STABLE
    SECURITY DEFINER
    SET search_path = pg_catalog, pg_temp
    AS $$
    DECLARE
        v_count integer := 0;
    BEGIN
        SELECT pg_catalog.count(*)::integer
        INTO v_count
        FROM public.training_runs r
        WHERE (
            (p_framework_id IS NOT NULL AND r.config->>'framework' = p_framework_id)
            OR (p_plugin_id IS NOT NULL AND r.config->>'plugin_id' = p_plugin_id)
            OR (p_plugin_id IS NOT NULL AND r.config->'trainer_plugin'->>'plugin_id' = p_plugin_id)
        )
        AND (
            r.status IN ('queued', 'preparing', 'training', 'evaluating', 'uploading', 'cancelling', 'lost')
            OR EXISTS (
                SELECT 1
                FROM public.training_attempts a
                JOIN public.training_resource_leases l ON l.attempt_id = a.id
                WHERE a.run_id = r.id
            )
            OR (
                r.status IN ('failed', 'cancelled')
                AND r.current_attempt_id IS NOT NULL
                AND EXISTS (
                    SELECT 1
                    FROM public.training_attempts a,
                         pg_catalog.jsonb_each(COALESCE(a.artifacts, '{}'::jsonb)) kv
                    WHERE a.id = r.current_attempt_id
                      AND kv.value->>'role' = 'checkpoint'
                      AND COALESCE(kv.value->>'epoch', '') ~ '^[0-9]+$'
                      AND COALESCE(r.config->'parameters'->>'epochs', '') ~ '^[0-9]+$'
                      AND (kv.value->>'epoch')::integer > 0
                      AND (kv.value->>'epoch')::integer < (r.config->'parameters'->>'epochs')::integer
                )
            )
        );
        RETURN COALESCE(v_count, 0);
    END;
    $$
    """,
    """
    REVOKE ALL ON FUNCTION yoao_learning_v1.count_blocking_runs_for_trainer(text, text) FROM PUBLIC
    """,
    """
    REVOKE ALL ON FUNCTION yoao_learning_v1.get_trainer_plugin_candidate(text) FROM PUBLIC
    """,
    """
    REVOKE ALL ON FUNCTION yoao_learning_v1.clear_trainer_plugin_candidate(text) FROM PUBLIC
    """,
    """
    REVOKE ALL ON FUNCTION yoao_learning_v1.register_trainer_plugin(jsonb) FROM PUBLIC
    """,
    """
    REVOKE ALL ON FUNCTION yoao_learning_v1.qualify_trainer_plugin(jsonb) FROM PUBLIC
    """,
    """
    REVOKE ALL ON FUNCTION yoao_learning_v1.transition_trainer_plugin(jsonb) FROM PUBLIC
    """,
    """
    REVOKE ALL ON FUNCTION yoao_learning_v1.enqueue_trainer_trial_job(jsonb) FROM PUBLIC
    """,
    """
    REVOKE ALL ON FUNCTION yoao_learning_v1.get_trainer_trial_job(uuid) FROM PUBLIC
    """,
    """
    REVOKE ALL ON FUNCTION yoao_learning_v1.list_trainer_trial_jobs(text, integer) FROM PUBLIC
    """,
    """
    REVOKE ALL ON FUNCTION yoao_learning_v1.cancel_trainer_trial_job(uuid) FROM PUBLIC
    """,
    """
    REVOKE ALL ON FUNCTION yoao_learning_v1.claim_trainer_trial_job(jsonb) FROM PUBLIC
    """,
    """
    REVOKE ALL ON FUNCTION yoao_learning_v1.heartbeat_trainer_trial_job(jsonb) FROM PUBLIC
    """,
    """
    REVOKE ALL ON FUNCTION yoao_learning_v1.finish_trainer_trial_job(jsonb) FROM PUBLIC
    """,
    """
    REVOKE ALL ON FUNCTION yoao_learning_v1.recover_trainer_trial_job(jsonb) FROM PUBLIC
    """,
    """
    DO $$
    BEGIN
        IF EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = 'application_role') THEN
            GRANT USAGE ON SCHEMA yoao_learning_v1 TO application_role;
            GRANT EXECUTE ON FUNCTION yoao_learning_v1.count_blocking_runs_for_trainer(text, text) TO application_role;
            GRANT EXECUTE ON FUNCTION yoao_learning_v1.get_trainer_plugin_candidate(text) TO application_role;
            GRANT EXECUTE ON FUNCTION yoao_learning_v1.clear_trainer_plugin_candidate(text) TO application_role;
            GRANT EXECUTE ON FUNCTION yoao_learning_v1.register_trainer_plugin(jsonb) TO application_role;
            GRANT EXECUTE ON FUNCTION yoao_learning_v1.qualify_trainer_plugin(jsonb) TO application_role;
            GRANT EXECUTE ON FUNCTION yoao_learning_v1.transition_trainer_plugin(jsonb) TO application_role;
            GRANT EXECUTE ON FUNCTION yoao_learning_v1.enqueue_trainer_trial_job(jsonb) TO application_role;
            GRANT EXECUTE ON FUNCTION yoao_learning_v1.get_trainer_trial_job(uuid) TO application_role;
            GRANT EXECUTE ON FUNCTION yoao_learning_v1.list_trainer_trial_jobs(text, integer) TO application_role;
            GRANT EXECUTE ON FUNCTION yoao_learning_v1.cancel_trainer_trial_job(uuid) TO application_role;
            GRANT EXECUTE ON FUNCTION yoao_learning_v1.claim_trainer_trial_job(jsonb) TO application_role;
            GRANT EXECUTE ON FUNCTION yoao_learning_v1.heartbeat_trainer_trial_job(jsonb) TO application_role;
            GRANT EXECUTE ON FUNCTION yoao_learning_v1.finish_trainer_trial_job(jsonb) TO application_role;
            GRANT EXECUTE ON FUNCTION yoao_learning_v1.recover_trainer_trial_job(jsonb) TO application_role;
        END IF;
    END
    $$
    """,
)


def _execute_as_owner(statements: tuple[str, ...]) -> None:
    bind = op.get_bind()
    row = bind.execute(
        text(
            "SELECT p.pronamespace::regnamespace::text, "
            "pg_catalog.pg_get_userbyid(p.proowner), "
            "pg_catalog.has_schema_privilege(p.proowner, p.pronamespace, 'CREATE') "
            "FROM pg_catalog.pg_proc p WHERE p.oid = CAST(:signature AS regprocedure)"
        ),
        {"signature": _ANCHOR_SIGNATURE},
    ).one()
    schema, owner, can_create = row
    quoted_owner = bind.dialect.identifier_preparer.quote(owner)
    quoted_schema = bind.dialect.identifier_preparer.quote(schema)
    if not can_create:
        bind.execute(text(f"GRANT CREATE ON SCHEMA {quoted_schema} TO {quoted_owner}"))
    try:
        bind.execute(text(f"SET LOCAL ROLE {quoted_owner}"))
        for ddl in statements:
            stripped = ddl.strip()
            if stripped:
                bind.exec_driver_sql(stripped)
    finally:
        bind.execute(text("RESET ROLE"))
        if not can_create:
            bind.execute(
                text(f"REVOKE CREATE ON SCHEMA {quoted_schema} FROM {quoted_owner}")
            )


def upgrade() -> None:
    _execute_as_owner(_UPGRADE_STATEMENTS)


_DOWNGRADE_STATEMENTS: tuple[str, ...] = (
    "DROP FUNCTION IF EXISTS yoao_learning_v1.count_blocking_runs_for_trainer(text, text)",
    "DROP FUNCTION IF EXISTS yoao_learning_v1.recover_trainer_trial_job(jsonb)",
    "DROP FUNCTION IF EXISTS yoao_learning_v1.finish_trainer_trial_job(jsonb)",
    "DROP FUNCTION IF EXISTS yoao_learning_v1.heartbeat_trainer_trial_job(jsonb)",
    "DROP FUNCTION IF EXISTS yoao_learning_v1.claim_trainer_trial_job(jsonb)",
    "DROP FUNCTION IF EXISTS yoao_learning_v1.cancel_trainer_trial_job(uuid)",
    "DROP FUNCTION IF EXISTS yoao_learning_v1.list_trainer_trial_jobs(text, integer)",
    "DROP FUNCTION IF EXISTS yoao_learning_v1.get_trainer_trial_job(uuid)",
    "DROP FUNCTION IF EXISTS yoao_learning_v1.enqueue_trainer_trial_job(jsonb)",
    "DROP FUNCTION IF EXISTS yoao_learning_v1._trainer_trial_job_projection(yoao_learning_v1.trainer_trial_jobs)",
    "DROP TABLE IF EXISTS yoao_learning_v1.trainer_trial_jobs",
    "DROP FUNCTION IF EXISTS yoao_learning_v1.clear_trainer_plugin_candidate(text)",
    "DROP FUNCTION IF EXISTS yoao_learning_v1.get_trainer_plugin_candidate(text)",
    "DROP FUNCTION IF EXISTS yoao_learning_v1._trainer_plugin_candidate_projection(yoao_learning_v1.trainer_plugins)",
    "ALTER TABLE yoao_learning_v1.trainer_plugins DROP COLUMN IF EXISTS candidate_payload",
    """
    WITH ranked AS (
        SELECT id,
               pg_catalog.row_number() OVER (
                   PARTITION BY framework_id
                   ORDER BY
                       CASE status
                           WHEN 'enabled' THEN 0
                           WHEN 'qualified' THEN 1
                           WHEN 'disabled' THEN 2
                           ELSE 3
                       END,
                       updated_at DESC,
                       id DESC
               ) AS rn
        FROM yoao_learning_v1.trainer_plugins
        WHERE status <> 'retired'
    )
    UPDATE yoao_learning_v1.trainer_plugins t
    SET status = 'retired',
        retired_at = COALESCE(t.retired_at, pg_catalog.now()),
        updated_at = pg_catalog.now()
    FROM ranked r
    WHERE t.id = r.id AND r.rn > 1
    """,
    "DROP INDEX IF EXISTS yoao_learning_v1.uq_trainer_plugins_active_framework",
    """
    CREATE UNIQUE INDEX uq_trainer_plugins_active_framework
        ON yoao_learning_v1.trainer_plugins (framework_id)
        WHERE status <> 'retired'
    """,
    """
    CREATE OR REPLACE FUNCTION yoao_learning_v1.register_trainer_plugin(
        p_input jsonb
    ) RETURNS jsonb
    LANGUAGE plpgsql
    SECURITY DEFINER
    SET search_path = pg_catalog, pg_temp
    AS $$
    DECLARE
        v_plugin_id text := p_input->>'plugin_id';
        v_row yoao_learning_v1.trainer_plugins%ROWTYPE;
    BEGIN
        IF v_plugin_id IS NULL OR v_plugin_id = '' THEN
            RAISE EXCEPTION 'plugin_id is required' USING ERRCODE = '22023';
        END IF;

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
            entrypoint,
            resource,
            capabilities,
            manifest,
            capabilities_snapshot,
            capabilities_digest
        ) VALUES (
            v_plugin_id,
            p_input->>'version',
            p_input->>'framework_id',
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
            p_input->'entrypoint',
            COALESCE(p_input->'resource', '{}'::jsonb),
            p_input->'capabilities',
            p_input->'manifest',
            p_input->'capabilities_snapshot',
            p_input->>'capabilities_digest'
        )
        RETURNING * INTO v_row;

        RETURN yoao_learning_v1._trainer_plugin_projection(v_row);
    END;
    $$
    """,
    """
    CREATE OR REPLACE FUNCTION yoao_learning_v1.qualify_trainer_plugin(
        p_input jsonb
    ) RETURNS jsonb
    LANGUAGE plpgsql
    SECURITY DEFINER
    SET search_path = pg_catalog, pg_temp
    AS $$
    DECLARE
        v_plugin_id text := p_input->>'plugin_id';
        v_expected_revision integer := (p_input->>'expected_revision')::integer;
        v_report_sha256 text := p_input->>'qualification_report_sha256';
        v_report jsonb := p_input->'qualification_report';
        v_row yoao_learning_v1.trainer_plugins%ROWTYPE;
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
        IF v_row.status NOT IN ('registered', 'qualified', 'disabled') THEN
            RAISE EXCEPTION 'trainer_plugin_cannot_qualify_in_status' USING ERRCODE = '22023';
        END IF;
        IF v_report_sha256 IS NULL
           OR v_report_sha256 !~ '^[0-9a-f]{64}$'
           OR v_report IS NULL
           OR pg_catalog.jsonb_typeof(v_report) <> 'object'
        THEN
            RAISE EXCEPTION 'invalid_qualification_report' USING ERRCODE = '22023';
        END IF;

        UPDATE yoao_learning_v1.trainer_plugins
        SET
            status = CASE WHEN v_row.status = 'registered' THEN 'qualified' ELSE v_row.status END,
            revision = v_row.revision + 1,
            qualification_report_sha256 = v_report_sha256,
            qualification_report = v_report,
            qualified_at = v_now,
            updated_at = v_now
        WHERE id = v_row.id
        RETURNING * INTO v_row;

        RETURN yoao_learning_v1._trainer_plugin_projection(v_row);
    END;
    $$
    """,
    """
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
        IF v_target_status = 'enabled' AND v_row.qualification_report_sha256 IS NULL THEN
            RAISE EXCEPTION 'trainer_plugin_not_qualified' USING ERRCODE = '22023';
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
            updated_at = v_now
        WHERE id = v_row.id
        RETURNING * INTO v_row;

        RETURN yoao_learning_v1._trainer_plugin_projection(v_row);
    END;
    $$
    """,
    "REVOKE ALL ON FUNCTION yoao_learning_v1.register_trainer_plugin(jsonb) FROM PUBLIC",
    "REVOKE ALL ON FUNCTION yoao_learning_v1.qualify_trainer_plugin(jsonb) FROM PUBLIC",
    "REVOKE ALL ON FUNCTION yoao_learning_v1.transition_trainer_plugin(jsonb) FROM PUBLIC",
    """
    DO $$
    BEGIN
        IF EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = 'application_role') THEN
            GRANT USAGE ON SCHEMA yoao_learning_v1 TO application_role;
            GRANT EXECUTE ON FUNCTION yoao_learning_v1.register_trainer_plugin(jsonb) TO application_role;
            GRANT EXECUTE ON FUNCTION yoao_learning_v1.qualify_trainer_plugin(jsonb) TO application_role;
            GRANT EXECUTE ON FUNCTION yoao_learning_v1.transition_trainer_plugin(jsonb) TO application_role;
        END IF;
    END
    $$
    """,
)


def downgrade() -> None:
    _execute_as_owner(_DOWNGRADE_STATEMENTS)
