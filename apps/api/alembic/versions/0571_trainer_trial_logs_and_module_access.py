"""Sequence trial logs, scope training transfers, and grant module-owned access."""

from __future__ import annotations

from typing import NamedTuple

from alembic import op
from sqlalchemy import text

revision = "bo0571"
down_revision = "bo0569"
branch_labels = depends_on = None

_FINISH_ATTEMPT = (
    "yoao_learning_v1.training_finish_executor_attempt("
    "uuid,uuid,text,uuid,text,boolean,text,timestamptz,text,jsonb,jsonb,text,jsonb,uuid,boolean)"
)


class _FunctionOwner(NamedTuple):
    schema: str
    role: str
    can_create: bool


def _function_owner_info(signature: str) -> _FunctionOwner:
    bind = op.get_bind()
    row = bind.execute(
        text(
            "SELECT p.pronamespace::regnamespace::text, "
            "pg_catalog.pg_get_userbyid(p.proowner), "
            "pg_catalog.has_schema_privilege(p.proowner, p.pronamespace, 'CREATE') "
            "FROM pg_catalog.pg_proc p WHERE p.oid = CAST(:signature AS regprocedure)"
        ),
        {"signature": signature},
    ).one()
    return _FunctionOwner(*row)


def _execute_as_function_owner(owner: _FunctionOwner, *statements: str) -> None:
    bind = op.get_bind()
    quote = bind.dialect.identifier_preparer.quote
    quoted_owner = quote(owner.role)
    quoted_schema = quote(owner.schema)
    if not owner.can_create:
        bind.execute(text(f"GRANT CREATE ON SCHEMA {quoted_schema} TO {quoted_owner}"))
    bind.execute(text(f"SET LOCAL ROLE {quoted_owner}"))
    for statement in statements:
        bind.exec_driver_sql(statement.strip())
    bind.execute(text("RESET ROLE"))
    if not owner.can_create:
        bind.execute(
            text(f"REVOKE CREATE ON SCHEMA {quoted_schema} FROM {quoted_owner}")
        )


_TRIAL_LOG_STATEMENTS: tuple[str, ...] = (
    """
    ALTER TABLE yoao_learning_v1.trainer_trial_jobs
        ADD COLUMN IF NOT EXISTS last_log_seq integer NOT NULL DEFAULT 0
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
        v_has_seq boolean := (p_input ? 'log_start_seq')
            AND pg_catalog.jsonb_typeof(p_input->'log_start_seq') = 'number';
        v_start_seq integer := CASE
            WHEN (p_input ? 'log_start_seq')
                 AND pg_catalog.jsonb_typeof(p_input->'log_start_seq') = 'number'
            THEN GREATEST(0, (p_input->>'log_start_seq')::integer)
            ELSE NULL
        END;
        v_incoming_len integer := CASE
            WHEN pg_catalog.jsonb_typeof(v_new_logs) = 'array'
            THEN pg_catalog.jsonb_array_length(v_new_logs)
            ELSE 0
        END;
        v_skip integer := 0;
        v_tail jsonb := '[]'::jsonb;
        v_next_seq integer;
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

        IF v_incoming_len > 0 THEN
            IF v_has_seq THEN
                v_skip := GREATEST(0, v_row.last_log_seq - v_start_seq);
                IF v_skip < v_incoming_len THEN
                    SELECT COALESCE(pg_catalog.jsonb_agg(elem ORDER BY ord), '[]'::jsonb)
                    INTO v_tail
                    FROM pg_catalog.jsonb_array_elements(v_new_logs) WITH ORDINALITY AS t(elem, ord)
                    WHERE ord > v_skip;
                END IF;
                v_next_seq := GREATEST(v_row.last_log_seq, v_start_seq + v_incoming_len);
            ELSE
                v_tail := v_new_logs;
                v_next_seq := v_row.last_log_seq + v_incoming_len;
            END IF;
        ELSE
            v_next_seq := v_row.last_log_seq;
        END IF;

        UPDATE yoao_learning_v1.trainer_trial_jobs
        SET
            phase = v_phase,
            logs = CASE
                WHEN pg_catalog.jsonb_array_length(v_tail) > 0
                THEN v_row.logs || v_tail
                ELSE v_row.logs
            END,
            last_log_seq = v_next_seq,
            heartbeat_at = v_now,
            updated_at = v_now
        WHERE id = v_row.id
        RETURNING * INTO v_row;

        RETURN pg_catalog.jsonb_build_object(
            'stop', v_row.cancel_requested,
            'reason', CASE WHEN v_row.cancel_requested THEN 'cancel_requested' ELSE NULL END,
            'acked_log_seq', v_row.last_log_seq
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
)

_CREATE_CLEAR_EXECUTION_LOST_SQL = """
CREATE OR REPLACE FUNCTION yoao_jobs_v1.clear_training_execution_lost(
    p_job_id uuid
) RETURNS boolean
LANGUAGE sql
SECURITY DEFINER
SET search_path TO 'pg_catalog', 'pg_temp'
AS $function$
WITH cleared AS (
    UPDATE public.async_jobs AS j
    SET payload = COALESCE(j.payload, '{}'::jsonb) - 'execution_lost',
        updated_at = pg_catalog.now()
    WHERE j.id = p_job_id
      AND j.payload ? 'execution_lost'
    RETURNING 1
)
SELECT EXISTS (SELECT FROM cleared);
$function$
"""

_REVOKE_CLEAR_EXECUTION_LOST_SQL = "REVOKE ALL ON FUNCTION yoao_jobs_v1.clear_training_execution_lost(uuid) FROM PUBLIC"

_UPDATE_TRAINING_FINISH_ATTEMPT_SQL = """
CREATE OR REPLACE FUNCTION yoao_learning_v1.training_finish_executor_attempt(
    p_run uuid,
    p_attempt uuid,
    p_executor text,
    p_boot uuid,
    p_digest text,
    p_exited boolean,
    p_status text,
    p_at timestamp with time zone,
    p_error text,
    p_accounting jsonb,
    p_failure jsonb,
    p_finish_digest text,
    p_artifacts jsonb,
    p_recovery_boot uuid,
    p_exclusive boolean
) RETURNS boolean
LANGUAGE sql
SECURITY DEFINER
SET search_path TO 'pg_catalog', 'pg_temp'
AS $function$
WITH finished AS (
    UPDATE public.training_attempts AS a
    SET status = p_status, completed_at = p_at,
        error_message = CASE WHEN p_status = 'succeeded' THEN NULL ELSE p_error END,
        native_accounting = CASE WHEN p_recovery_boot IS NULL THEN p_accounting ELSE a.native_accounting END,
        failure = CASE WHEN p_status = 'succeeded' THEN NULL ELSE COALESCE(p_failure, a.failure) END,
        artifacts = COALESCE(p_artifacts, a.artifacts),
        finish_request_digest = COALESCE(p_finish_digest, a.finish_request_digest),
        runtime = CASE WHEN p_recovery_boot IS NULL THEN a.runtime
                  ELSE a.runtime || jsonb_build_object('recovery_boot_id', p_recovery_boot) END
    FROM public.training_runs AS r, public.training_resource_leases AS l
    WHERE r.id = p_run AND a.id = p_attempt AND a.run_id = r.id AND r.current_attempt_id = a.id
      AND l.resource_id = a.resource_id AND l.attempt_id = a.id
      AND (a.lease_fence_epoch IS NULL OR a.lease_fence_epoch = l.fence_epoch)
      AND a.status NOT IN ('succeeded','failed','cancelled')
      AND a.executor_id = p_executor AND a.boot_id = p_boot AND a.lease_digest = p_digest AND p_exited
      AND p_status IN ('succeeded','failed','cancelled') AND (r.status <> 'cancelling' OR p_status = 'cancelled')
      AND ((p_recovery_boot IS NULL AND p_finish_digest IS NOT NULL AND p_artifacts IS NOT NULL) OR
           (p_recovery_boot <> p_boot AND p_exclusive AND p_status <> 'succeeded' AND p_finish_digest IS NULL))
    RETURNING a.id, a.run_id, a.resource_id, r.async_job_id
), released AS (
    UPDATE public.training_resource_leases AS l SET attempt_id = NULL, updated_at = now()
    FROM finished WHERE l.attempt_id = finished.id AND l.resource_id = finished.resource_id RETURNING 1
), marked AS (
    UPDATE public.training_runs AS r
    SET status = p_status, completed_at = p_at,
        error_message = CASE WHEN p_status = 'succeeded' THEN NULL ELSE p_error END
    FROM finished WHERE r.id = finished.run_id RETURNING 1
), cleared_job AS (
    SELECT yoao_jobs_v1.clear_training_execution_lost(finished.async_job_id) AS cleared
    FROM finished
    WHERE p_status = 'succeeded' AND finished.async_job_id IS NOT NULL
)
SELECT EXISTS (SELECT FROM marked)
   AND EXISTS (SELECT FROM released)
   AND (SELECT COUNT(*) >= 0 FROM cleared_job);
$function$
"""

_UPDATE_TRAINING_SAVED_OWNER_SCOPE_SQL = r"""
CREATE OR REPLACE FUNCTION yoao_learning_v1.training_saved_owner_scope(
    p_scope text, p_owner uuid, p_attempt uuid, p_member text,
    p_action text, p_purpose text, p_evidence jsonb
) RETURNS jsonb
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $scope$
DECLARE
    ref jsonb;
    entry jsonb;
    digest text;
    object_size bigint;
    object_key text;
    entity uuid;
    metadata jsonb := '{}'::jsonb;
    retired boolean := false;
    prior_attempt boolean := false;
    build boolean;
    execution jsonb;
    v public.training_dataset_versions%ROWTYPE;
    r public.training_runs%ROWTYPE;
    a public.training_attempts%ROWTYPE;
    p public.training_previews%ROWTYPE;
    e public.sample_evaluation_runs%ROWTYPE;
    ea public.sample_evaluation_attempts%ROWTYPE;
    la public.active_learning_attempts%ROWTYPE;
    l public.active_learning_rounds%ROWTYPE;
    d public.training_storage_deletions%ROWTYPE;
BEGIN
    CASE p_scope
    WHEN 'dataset' THEN
        SELECT * INTO v FROM public.training_dataset_versions WHERE id=p_owner;
        ref := v.storage_ref;
        build := p_purpose = 'training_dataset_' || replace(p_owner::text, '-', '');
        IF p_action='retire' THEN
            IF NOT build OR p_attempt IS NULL OR p_member IS NOT NULL
               OR (p_attempt=v.attempt_id AND v.status NOT IN ('failed','cancelled'))
               OR v.package_key = (ref->>'prefix') || 'attempts/' || p_attempt::text || '/dataset.zip' THEN
                RETURN NULL;
            END IF;
            prior_attempt := p_attempt IS DISTINCT FROM v.attempt_id;
            object_key := (ref->>'prefix') || 'attempts/' || p_attempt::text || '/';
            retired := true;
        ELSIF build AND p_action IN ('upload','head','download') THEN
            IF p_attempt IS DISTINCT FROM v.attempt_id OR v.status <> 'running'
               OR v.async_job_id IS NULL THEN RETURN NULL; END IF;
            execution := jsonb_build_array(v.attempt_id,v.async_job_id,v.snapshot_digest);
            IF p_member='archive' THEN
                object_key := (ref->>'prefix') || 'attempts/' || p_attempt::text || '/dataset.zip';
                IF p_action='upload' AND (p_evidence->>'size_bytes')::bigint > 24::bigint*1024^3 THEN RETURN NULL; END IF;
            ELSE
                IF p_member !~ '^(media|mask):[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$' THEN RETURN NULL; END IF;
                entity := split_part(p_member, ':', 2)::uuid;
                SELECT value INTO entry FROM jsonb_array_elements(v.snapshot->'samples')
                  WHERE value->>'task_id'=entity::text;
                IF entry IS NULL THEN RETURN NULL; END IF;
                IF split_part(p_member, ':', 1)='media' THEN
                    object_key := (ref->>'prefix') || 'media/' || entity::text;
                    digest := coalesce(entry#>>'{original,sha256}', entry#>>'{asset_reference,sha256}');
                    object_size := (entry#>>'{media,size_bytes}')::bigint;
                    metadata := jsonb_build_object('snapshot-digest',v.snapshot_digest);
                ELSE
                    IF entry->'annotations' IS NULL THEN RETURN NULL; END IF;
                    object_key := (ref->>'prefix') || 'masks/' || entity::text || '.json';
                    IF p_action='upload' AND (p_evidence->>'size_bytes')::bigint > 64*1024^2 THEN RETURN NULL; END IF;
                END IF;
            END IF;
        ELSIF v.status='ready'
            AND (
                (p_action IN ('head','download','sign_download')
                 AND p_purpose IN ('training_dataset_download','training_dataset_media','training_dataset_mask',
                     'training_assignment','training_preview_assignment','sample_evaluation_source','training_model_url'))
                OR (p_action='head' AND p_purpose='training_channel_head')
                OR (p_action IN ('head','download') AND p_purpose='training_channel_input_read')
            ) THEN
            IF p_member='archive' THEN
                IF p_attempt IS DISTINCT FROM v.attempt_id THEN RETURN NULL; END IF;
                object_key := (ref->>'prefix') || 'attempts/' || v.attempt_id::text || '/dataset.zip';
                IF object_key IS DISTINCT FROM v.package_key THEN RETURN NULL; END IF;
                digest := v.package_sha256;
                object_size := v.size_bytes;
            ELSE
                IF p_member !~ '^(media|mask):[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$' THEN RETURN NULL; END IF;
                entity := split_part(p_member, ':', 2)::uuid;
                SELECT value INTO entry FROM jsonb_array_elements(v.manifest->'samples')
                  WHERE value->>'task_id'=entity::text;
                IF entry IS NULL THEN RETURN NULL; END IF;
                IF split_part(p_member, ':', 1)='media' THEN
                    object_key := (ref->>'prefix') || 'media/' || entity::text;
                    digest := entry->>'sha256';
                    object_size := (entry->>'size_bytes')::bigint;
                    metadata := jsonb_build_object('snapshot-digest',v.snapshot_digest);
                ELSE
                    IF p_action='sign_download' THEN RETURN NULL; END IF;
                    object_key := (ref->>'prefix') || 'masks/' || entity::text || '.json';
                    digest := entry->>'label_sha256';
                END IF;
            END IF;
            IF digest IS NULL THEN RETURN NULL; END IF;
        ELSE RETURN NULL;
        END IF;
    WHEN 'run' THEN
        SELECT * INTO r FROM public.training_runs WHERE id=p_owner;
        SELECT * INTO a FROM public.training_attempts WHERE id=p_attempt AND run_id=p_owner;
        ref := r.storage_ref;
        IF a.id IS NULL OR p_member !~ '^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,99}$'
           OR position('..' IN p_member)>0 THEN RETURN NULL; END IF;
        object_key := (ref->>'prefix') || 'attempts/' || a.id::text || '/' || p_member;
        metadata := jsonb_build_object('attempt-id',a.id);
        IF p_action='sign_upload'
           OR p_purpose='training_artifact_verify'
           OR (p_action='upload' AND p_purpose='training_channel_upload_commit') THEN
            IF NOT ((p_action='sign_upload' AND p_purpose='training_upload_urls')
                    OR (p_action='upload' AND p_purpose='training_channel_upload_commit')
                    OR (p_purpose='training_artifact_verify' AND p_action IN ('head','download'))) THEN RETURN NULL; END IF;
            IF r.current_attempt_id IS DISTINCT FROM a.id OR a.lease_digest IS NULL
               OR a.boot_id::text IS DISTINCT FROM p_evidence->>'boot'
               OR a.status NOT IN ('preparing','training','evaluating','uploading','lost','cancelling')
               OR NOT EXISTS (SELECT FROM public.training_resource_leases lease
                   WHERE lease.resource_id=a.resource_id AND lease.attempt_id=a.id
                     AND lease.boot_id=a.boot_id AND lease.executor_id=a.executor_id) THEN RETURN NULL; END IF;
            execution := jsonb_build_array(a.id,a.boot_id,a.claim_id);
            entry := a.upload_inventory->p_member;
            IF entry IS NULL
               AND p_action='upload'
               AND p_purpose='training_channel_upload_commit'
               AND p_member ~ '^checkpoint-[A-Za-z0-9_.-]{1,64}\.(pt|bin|safetensors|ckpt|json)$' THEN
                IF (p_evidence->>'size_bytes')::bigint > 24::bigint*1024^3 THEN RETURN NULL; END IF;
                entry := jsonb_build_object(
                    'sha256', p_evidence->>'sha256',
                    'size_bytes', (p_evidence->>'size_bytes')::bigint
                );
            END IF;
        ELSIF (p_action IN ('head','download','sign_download')
               AND p_purpose IN ('training_artifact_download','training_assignment','training_model_url',
                                 'training_model_read','training_evaluation_read','training_initialization_read',
                                 'training_checkpoint_read'))
           OR (p_action='head' AND p_purpose='training_channel_head')
           OR (p_action IN ('head','download') AND p_purpose='training_channel_input_read') THEN
            entry := a.artifacts->p_member;
            IF (entry->>'key') IS DISTINCT FROM object_key THEN RETURN NULL; END IF;
        ELSE RETURN NULL;
        END IF;
        digest := entry->>'sha256';
        object_size := (entry->>'size_bytes')::bigint;
    WHEN 'preview' THEN
        SELECT * INTO p FROM public.training_previews WHERE id=p_owner;
        ref := p.storage_ref;
        IF p_action='retire' THEN
            IF p_purpose<>'training_preview_cleanup' OR p.status <> 'expired'
               OR p.expires_at > now() OR p.put_expires_at >= now()
               OR EXISTS (SELECT FROM public.training_preview_resource_leases lease WHERE lease.preview_id=p.id)
               OR p_member IS NOT NULL THEN RETURN NULL; END IF;
            object_key := ref->>'prefix';
            retired := true;
        ELSE
            IF p_member !~ '^(preview-[0-3]\.png|report\.json)$' OR p.expires_at <= now() THEN RETURN NULL; END IF;
            object_key := (ref->>'prefix') || p_member;
            metadata := jsonb_build_object('preview-id',p.id,'input-digest',p.input_digest);
            IF p_action='sign_upload'
               OR p_purpose='training_preview_verify'
               OR (p_action='upload' AND p_purpose='training_channel_upload_commit') THEN
                IF NOT (((p_action='sign_upload' AND p_purpose='training_preview_upload_urls')
                         OR (p_action='upload' AND p_purpose='training_channel_upload_commit'))
                        AND p.put_expires_at > now()
                    OR (p_action IN ('head','download') AND p_purpose='training_preview_verify')) THEN RETURN NULL; END IF;
                IF p.status <> 'running' OR p.lease_digest IS NULL
                  OR p.boot_id::text IS DISTINCT FROM p_evidence->>'boot'
                  OR NOT EXISTS (SELECT FROM public.training_preview_resource_leases lease
                    WHERE lease.resource_id=p.resource_id AND lease.preview_id=p.id
                      AND lease.boot_id=p.boot_id AND lease.executor_id=p.executor_id) THEN RETURN NULL; END IF;
                entry := p.upload_inventory->p_member;
                execution := jsonb_build_array(p.id,p.boot_id,p.claim_id);
            ELSIF p_action IN ('head','download') AND p.status='succeeded' THEN
                entry := p.artifacts->p_member;
                IF (entry->>'key') IS DISTINCT FROM object_key THEN RETURN NULL; END IF;
            ELSE RETURN NULL;
            END IF;
            digest := entry->>'sha256';
            object_size := (entry->>'size_bytes')::bigint;
        END IF;
    WHEN 'evaluation' THEN
        SELECT * INTO e FROM public.sample_evaluation_runs WHERE id=p_owner;
        ref := e.storage_ref;
        IF p_action='retire' THEN
            IF p_purpose<>'sample_evaluation_cleanup' OR p_member IS NOT NULL
               OR e.deletion_requested_at IS NULL OR e.status NOT IN ('succeeded','failed','cancelled') THEN RETURN NULL; END IF;
            object_key := ref->>'prefix';
            retired := true;
        ELSE
            SELECT * INTO ea FROM public.sample_evaluation_attempts WHERE id=p_attempt AND run_id=p_owner;
            IF ea.id IS NULL OR p_member !~ '^[0-9a-f]{64}$' THEN RETURN NULL; END IF;
            object_key := (ref->>'prefix') || ea.id::text || '/' || p_member || '.json';
            digest := p_member;
            metadata := jsonb_build_object('attempt-id',ea.id,'evaluation-id',e.id,
                'spec-digest',e.spec_digest,'benchmark-digest',e.spec->>'benchmark_digest',
                'weight-sha256',e.spec#>>'{model_ref,sha256}');
            IF p_action='discard_report' THEN
                IF p_purpose<>'sample_evaluation_cleanup' OR (ea.report->>'key')=object_key
                   OR (e.deletion_requested_at IS NULL AND e.current_attempt_id=ea.id
                       AND e.status IN ('running','cancelling')) THEN RETURN NULL; END IF;
            ELSIF e.deletion_requested_at IS NOT NULL THEN RETURN NULL;
            ELSIF p_purpose='sample_evaluation_write' AND p_action IN ('upload','download','head') THEN
                IF e.current_attempt_id IS DISTINCT FROM ea.id OR ea.generation<>e.generation
                   OR e.status NOT IN ('running','cancelling') OR ea.claim_id IS NULL THEN RETURN NULL; END IF;
                IF p_action='upload' AND (p_evidence->>'size_bytes')::bigint > 8*1024^2 THEN RETURN NULL; END IF;
                execution := jsonb_build_array(ea.id,ea.generation,ea.claim_id);
            ELSIF p_purpose='sample_evaluation_read' AND p_action IN ('head','download') THEN
                IF ea.status NOT IN ('succeeded','failed','cancelled')
                   OR (ea.report->>'key') IS DISTINCT FROM object_key
                   OR (ea.report->>'sha256') IS DISTINCT FROM digest THEN RETURN NULL; END IF;
                object_size := (ea.report->>'size_bytes')::bigint;
            ELSE RETURN NULL;
            END IF;
        END IF;
    WHEN 'learning' THEN
        SELECT * INTO l FROM public.active_learning_rounds WHERE id=p_owner;
        ref := l.storage_ref;
        IF p_purpose<>'active_learning_media' OR p_member !~ '^(0|[1-9][0-9]{0,4})$'
           OR p_action NOT IN ('upload','head','download') THEN RETURN NULL; END IF;
        entry := l.spec->'samples'->(p_member::integer);
        IF entry->>'ordinal' IS DISTINCT FROM p_member THEN RETURN NULL; END IF;
        SELECT * INTO la FROM public.active_learning_attempts attempt
            WHERE attempt.id=p_attempt AND attempt.round_id=l.id;
        IF l.current_attempt_id IS DISTINCT FROM p_attempt OR l.status <> 'running'
           OR la.id IS NULL OR la.generation<>l.generation
           OR la.claim_id IS NULL OR la.status<>'running' THEN RETURN NULL; END IF;
        execution := jsonb_build_array(la.id,la.generation,la.claim_id);
        object_key := (ref->>'prefix') || 'media/' || p_member || '.png';
        digest := entry->>'derived_sha256';
        metadata := jsonb_build_object('round-id',l.id,'ordinal',p_member,
            'source-sha256',entry->>'sha256','sha256',digest);
        IF p_action='upload' AND (p_evidence->>'size_bytes')::bigint > 64*1024^2 THEN RETURN NULL; END IF;
    WHEN 'deletion' THEN
        SELECT * INTO d FROM public.training_storage_deletions WHERE id=p_owner;
        ref := d.storage_ref;
        IF p_action<>'retire' OR p_purpose<>'training_cleanup' OR d.last_attempted_at IS NULL
           OR p_member IS NOT NULL OR d.prefix IS DISTINCT FROM ref->>'prefix'
           OR d.bucket IS DISTINCT FROM ref->>'bucket' THEN RETURN NULL; END IF;
        entity := right(rtrim(d.prefix, '/'), 36)::uuid;
        IF EXISTS (SELECT FROM public.training_dataset_versions WHERE id=entity AND storage_ref=ref)
           OR EXISTS (SELECT FROM public.training_runs WHERE id=entity AND storage_ref=ref) THEN RETURN NULL; END IF;
        object_key := ref->>'prefix';
        retired := true;
    ELSE RETURN NULL;
    END CASE;
    IF ref->>'schema' IS DISTINCT FROM '2' OR object_key IS NULL
       OR NOT starts_with(object_key, ref->>'key_prefix') THEN RETURN NULL; END IF;
    IF p_action='upload' THEN
        IF (p_evidence->>'sha256') !~ '^[0-9a-f]{64}$' OR (p_evidence->>'size_bytes') !~ '^[0-9]{1,12}$'
           OR p_evidence->>'sha256' IS NULL OR p_evidence->>'size_bytes' IS NULL
           OR (digest IS NOT NULL AND digest<>p_evidence->>'sha256')
           OR (object_size IS NOT NULL AND object_size<>(p_evidence->>'size_bytes')::bigint) THEN RETURN NULL; END IF;
        digest := p_evidence->>'sha256';
        object_size := (p_evidence->>'size_bytes')::bigint;
    END IF;
    IF NOT retired AND (p_scope IN ('run','learning') OR p_scope='preview') AND digest IS NULL THEN RETURN NULL; END IF;
    RETURN jsonb_build_object('ref',ref,'key',object_key,'sha256',digest,'size_bytes',object_size,
        'meta',metadata,'prior_attempt',prior_attempt,'execution',execution);
END
$scope$
"""


def _grant_scene_tracks_owner_sensor_role_to_labeling_owner() -> None:
    bind = op.get_bind()
    row = bind.execute(
        text(
            "SELECT pg_catalog.pg_get_userbyid(c.relowner) "
            "FROM pg_catalog.pg_class c "
            "JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace "
            "WHERE n.nspname = 'yoao_labeling_v1' AND c.relname = 'scene_track_rows'"
        )
    ).first()
    if row is None:
        return
    labeling_owner = str(row[0])
    table_owner_row = bind.execute(
        text(
            "SELECT pg_catalog.pg_get_userbyid(c.relowner) "
            "FROM pg_catalog.pg_class c "
            "JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace "
            "WHERE n.nspname = 'public' AND c.relname = 'scene_tracks'"
        )
    ).first()
    if table_owner_row is not None and str(table_owner_row[0]) == labeling_owner:
        return
    quoted_owner = bind.dialect.identifier_preparer.quote(labeling_owner)
    bind.execute(
        text(
            f"GRANT SELECT (owner_sensor_role), INSERT (owner_sensor_role), "
            f"UPDATE (owner_sensor_role) ON public.scene_tracks TO {quoted_owner}"
        )
    )


def upgrade() -> None:
    _execute_as_function_owner(
        _function_owner_info("yoao_learning_v1.heartbeat_trainer_trial_job(jsonb)"),
        *_TRIAL_LOG_STATEMENTS,
    )
    jobs = _function_owner_info("yoao_jobs_v1.read_job(uuid)")
    learning = _function_owner_info(_FINISH_ATTEMPT)
    jobs_statements = [
        _CREATE_CLEAR_EXECUTION_LOST_SQL,
        _REVOKE_CLEAR_EXECUTION_LOST_SQL,
    ]
    if jobs.role != learning.role:
        owner = op.get_bind().dialect.identifier_preparer.quote(learning.role)
        jobs_statements.append(
            f"GRANT EXECUTE ON FUNCTION yoao_jobs_v1.clear_training_execution_lost(uuid) TO {owner}"
        )
    _execute_as_function_owner(jobs, *jobs_statements)
    _execute_as_function_owner(learning, _UPDATE_TRAINING_FINISH_ATTEMPT_SQL)
    _execute_as_function_owner(
        _function_owner_info(
            "yoao_learning_v1.training_saved_owner_scope(text,uuid,uuid,text,text,text,jsonb)"
        ),
        _UPDATE_TRAINING_SAVED_OWNER_SCOPE_SQL,
    )
    _grant_scene_tracks_owner_sensor_role_to_labeling_owner()


def downgrade() -> None:
    raise NotImplementedError("Downgrade is not supported for bo0571")
