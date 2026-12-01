CREATE OR REPLACE FUNCTION yoao_learning_v1.selection_advance_baseline(p_policy uuid, p_revision integer, p_trigger uuid, p_dataset uuid, p_baseline jsonb)
 RETURNS boolean
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'pg_catalog', 'pg_temp'
AS $function$
BEGIN
    UPDATE public.learning_policies AS p SET baseline_dataset_id = p_dataset, baseline = p_baseline
    WHERE p.id = p_policy AND p.revision = p_revision AND p.enabled = true AND EXISTS (
        SELECT 1 FROM public.learning_triggers AS t JOIN public.training_runs AS r ON r.auto_trigger_id = t.id
        WHERE t.id = p_trigger AND t.policy_id = p.id AND t.policy_revision = p.revision AND t.dataset_id = p_dataset
          AND r.dataset_id = t.dataset_id AND r.project_id = p.project_id AND r.status = 'succeeded'
          AND t.status IN ('building','queued','running')
    );
    RETURN FOUND;
END;
$function$
;
-- aap-statement-break
CREATE OR REPLACE FUNCTION yoao_learning_v1.selection_due_studies()
 RETURNS SETOF uuid
 LANGUAGE sql
 STABLE SECURITY DEFINER
 SET search_path TO 'pg_catalog', 'pg_temp'
AS $function$
    SELECT s.id FROM public.training_studies AS s
    WHERE (s.scheduling AND s.status <> 'blocked') OR s.status IN ('active','cancelling')
    ORDER BY s.last_checked_at NULLS FIRST, s.id LIMIT 100
$function$
;
-- aap-statement-break
CREATE OR REPLACE FUNCTION yoao_identity_deactivation_v1.process_due_deactivations(p_request jsonb)
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'pg_catalog', 'pg_temp'
 SET "TimeZone" TO 'UTC'
AS $function$
DECLARE
    v_count integer;
    v_operation_id uuid;
    v_limit integer;
    v_now timestamptz;
    v_receipt record;
    v_due record;
    v_status jsonb;
    v_retirement jsonb;
    v_request_id uuid;
    v_audit_id bigint;
    v_receivers uuid[];
    v_processed integer := 0;
    v_examined integer := 0;
    v_blocked integer := 0;
    v_has_more boolean := false;
BEGIN
    IF pg_catalog.jsonb_typeof(p_request) IS DISTINCT FROM 'object' THEN
        RETURN yoao_identity_deactivation_v1._due_failure('invalid_request');
    END IF;
    SELECT pg_catalog.count(*)::integer INTO v_count
    FROM pg_catalog.jsonb_object_keys(p_request);
    IF v_count <> 3 OR NOT (p_request ?& ARRAY['schema', 'operation_id', 'limit'])
       OR EXISTS (
           SELECT 1 FROM pg_catalog.jsonb_object_keys(p_request) AS field(name)
           WHERE field.name NOT IN ('schema', 'operation_id', 'limit')
       ) OR p_request->>'schema' IS DISTINCT FROM 'aap-identity-deactivation-due-native/v1'
       OR pg_catalog.jsonb_typeof(p_request->'operation_id') IS DISTINCT FROM 'string'
       OR (p_request->>'operation_id') !~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'
       OR pg_catalog.jsonb_typeof(p_request->'limit') IS DISTINCT FROM 'number'
       OR (p_request->>'limit') !~ '^(0|[1-9][0-9]*)$' THEN
        RETURN yoao_identity_deactivation_v1._due_failure('invalid_request');
    END IF;
    BEGIN
        v_operation_id := (p_request->>'operation_id')::uuid;
        v_limit := (p_request->>'limit')::integer;
    EXCEPTION WHEN invalid_text_representation OR numeric_value_out_of_range THEN
        RETURN yoao_identity_deactivation_v1._due_failure('invalid_request');
    END;
    IF v_limit NOT BETWEEN 1 AND 500 THEN
        RETURN yoao_identity_deactivation_v1._due_failure('invalid_request');
    END IF;
    IF NOT yoao_identity_v1.lock_super_admin_invariant() THEN
        RETURN yoao_identity_deactivation_v1._due_failure('invariant_busy');
    END IF;

    SELECT receipt.protocol, receipt.requested_limit, receipt.processed,
           receipt.examined, receipt.blocked_last_super_admin, receipt.has_more
    INTO v_receipt
    FROM public.identity_deactivation_due_receipts AS receipt
    WHERE receipt.operation_id = v_operation_id;
    IF FOUND THEN
        IF v_receipt.protocol IS DISTINCT FROM 'aap-identity-deactivation-due-native/v1'
           OR v_receipt.requested_limit IS DISTINCT FROM v_limit THEN
            RETURN yoao_identity_deactivation_v1._due_failure('operation_conflict');
        END IF;
        RETURN pg_catalog.jsonb_build_object(
            'schema', 'aap-identity-deactivation-due-native/v1', 'ok', true,
            'operation_id', v_operation_id,
            'processed', v_receipt.processed, 'examined', v_receipt.examined,
            'blocked_last_super_admin', v_receipt.blocked_last_super_admin,
            'has_more', v_receipt.has_more
        );
    END IF;

    -- DB time is chosen only after the shared invariant fence is held.
    v_now := pg_catalog.clock_timestamp();
    FOR v_due IN
        SELECT account.id, account.email, account.name, account.role,
               account.deactivation_requested_at, account.deactivation_reason,
               account.deactivation_scheduled_at
        FROM public.users AS account
        WHERE account.is_active
          AND account.deactivation_scheduled_at IS NOT NULL
          AND account.deactivation_scheduled_at <= v_now
        ORDER BY
            CASE
                WHEN account.role = 'super_admin' AND NOT EXISTS (
                    SELECT 1 FROM public.users AS other_admin
                    WHERE other_admin.is_active
                      AND other_admin.role = 'super_admin'
                      AND other_admin.id <> account.id
                ) THEN 1
                ELSE 0
            END,
            account.id
        LIMIT v_limit
        FOR UPDATE OF account SKIP LOCKED
    LOOP
        v_examined := v_examined + 1;
        v_request_id := yoao_identity_deactivation_v1._reconcile_request(
            v_due.id, v_due.deactivation_requested_at, v_due.deactivation_scheduled_at
        );
        IF v_due.role = 'super_admin' THEN
            v_status := yoao_identity_v1.super_admin_status(v_due.id);
            IF (v_status->>'other_active')::integer = 0 THEN
                v_blocked := v_blocked + 1;
                CONTINUE;
            END IF;
        END IF;

        UPDATE public.users
        SET is_active = false,
            disabled_kind = 'deleted',
            disabled_at = v_now,
            disabled_by = v_due.id,
            disabled_reason = COALESCE(v_due.deactivation_reason, '自助注销申请到期'),
            deactivation_requested_at = NULL,
            deactivation_reason = NULL,
            deactivation_scheduled_at = NULL
        WHERE id = v_due.id;
        UPDATE public.identity_account_presence SET status = 'offline' WHERE user_id = v_due.id;
        v_retirement := yoao_identity_v1.retire_account_credentials(v_due.id);
        IF pg_catalog.jsonb_typeof(v_retirement) IS DISTINCT FROM 'object'
           OR v_retirement->>'schema' IS DISTINCT FROM 'aap-identity-retirement/v1'
           OR pg_catalog.jsonb_typeof(v_retirement->'generation') IS DISTINCT FROM 'number'
           OR (v_retirement->>'generation') !~ '^(0|[1-9][0-9]*)$' THEN
            RAISE EXCEPTION USING ERRCODE = 'XX000',
                MESSAGE = 'invalid Identity credential retirement result';
        END IF;
        v_audit_id := yoao_audit_v1.record_identity_deactivation_event(
            'user.deactivation_approve',
            pg_catalog.jsonb_build_object(
                'actor_id', v_due.id, 'email', v_due.email, 'role', v_due.role
            ),
            pg_catalog.jsonb_build_object(
                'method', NULL, 'path', NULL, 'ip', NULL, 'request_id', NULL
            ),
            pg_catalog.jsonb_build_object(
                'email', v_due.email, 'role', v_due.role,
                'scheduled_at', v_due.deactivation_scheduled_at, 'auto', true
            )
        );
        UPDATE public.identity_deactivation_requests
        SET state = 'completed', updated_at = v_now
        WHERE request_id = v_request_id AND state = 'pending';
        SELECT COALESCE(
            pg_catalog.array_agg(account.id ORDER BY account.id), ARRAY[]::uuid[]
        ) INTO v_receivers
        FROM public.users AS account
        WHERE account.is_active AND account.role = 'super_admin'
          AND account.id <> v_due.id;
        PERFORM yoao_notifications_v1.create_identity_deactivation_notifications(
            v_request_id,
            'user.deactivation_completed',
            pg_catalog.jsonb_build_object(
                'user_id', v_due.id, 'email', v_due.email, 'name', v_due.name
            ),
            v_receivers
        );
        v_processed := v_processed + 1;
    END LOOP;

    SELECT EXISTS (
        SELECT 1 FROM public.users AS account
        WHERE account.is_active
          AND account.deactivation_scheduled_at IS NOT NULL
          AND account.deactivation_scheduled_at <= pg_catalog.clock_timestamp()
          AND (
              account.role <> 'super_admin'
              OR EXISTS (
                  SELECT 1 FROM public.users AS other_admin
                  WHERE other_admin.is_active
                    AND other_admin.role = 'super_admin'
                    AND other_admin.id <> account.id
              )
          )
    ) INTO v_has_more;
    INSERT INTO public.identity_deactivation_due_receipts (
        operation_id, protocol, requested_limit, processed, examined,
        blocked_last_super_admin, has_more
    ) VALUES (
        v_operation_id, 'aap-identity-deactivation-due-native/v1', v_limit,
        v_processed, v_examined, v_blocked, v_has_more
    );
    RETURN pg_catalog.jsonb_build_object(
        'schema', 'aap-identity-deactivation-due-native/v1', 'ok', true,
        'operation_id', v_operation_id,
        'processed', v_processed, 'examined', v_examined,
        'blocked_last_super_admin', v_blocked, 'has_more', v_has_more
    );
END;
$function$
;
-- aap-statement-break
CREATE OR REPLACE FUNCTION yoao_identity_suspensions_v1.execute_suspension_command(p_command jsonb)
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'pg_catalog', 'pg_temp'
 SET "TimeZone" TO 'UTC'
AS $function$
DECLARE
    v_operation text;
    v_operation_id uuid;
    v_actor jsonb;
    v_actor_id uuid;
    v_expected_key_hash text;
    v_request_fingerprint text;
    v_derivation_id text;
    v_context jsonb;
    v_payload jsonb;
    v_target_user_id uuid;
    v_reason_present boolean := false;
    v_locked_user_id uuid;
    v_target_found boolean := false;
    v_target_email text;
    v_target_role text;
    v_target_active boolean;
    v_target_disabled_kind text;
    v_target_generation bigint;
    v_actor_reply jsonb;
    v_principal jsonb;
    v_actor_role text;
    v_scope_has_projects boolean;
    v_scope_all_projects_owned boolean;
    v_super_admin_status jsonb;
    v_other_unreserved bigint;
    v_retirement jsonb;
    v_receipt record;
    v_receipt_found boolean := false;
    v_audit_id bigint;
    v_user_record jsonb;
    v_result jsonb;
    v_project_failure jsonb := pg_catalog.jsonb_build_object(
        'reason', 'project_busy'
    );
BEGIN
    IF NOT yoao_identity_suspensions_v1._has_exact_keys(
        p_command,
        ARRAY[
            'schema', 'operation', 'operation_id', 'actor',
            'expected_key_hash', 'request_fingerprint', 'derivation_id',
            'audit_context', 'payload'
        ]
    ) OR p_command->>'schema' IS DISTINCT FROM
            'aap-identity-suspensions-native/v1'
       OR pg_catalog.jsonb_typeof(p_command->'operation') IS DISTINCT FROM 'string'
       OR p_command->>'operation' NOT IN (
           'suspend_account', 'reactivate_account'
       )
       OR pg_catalog.jsonb_typeof(p_command->'operation_id') IS DISTINCT FROM 'string'
       OR (p_command->>'operation_id') !~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'
       OR COALESCE(
           pg_catalog.jsonb_typeof(p_command->'expected_key_hash')
               NOT IN ('string', 'null'),
           true
       )
       OR (pg_catalog.jsonb_typeof(p_command->'expected_key_hash') = 'string'
           AND pg_catalog.octet_length(p_command->>'expected_key_hash') NOT BETWEEN 1 AND 255)
       OR pg_catalog.jsonb_typeof(p_command->'request_fingerprint') IS DISTINCT FROM 'string'
       OR (p_command->>'request_fingerprint') COLLATE "C" !~ '^[0-9a-f]{64}$'
       OR pg_catalog.jsonb_typeof(p_command->'derivation_id') IS DISTINCT FROM 'string'
       OR (p_command->>'derivation_id') COLLATE "C" !~ '^[0-9a-f]{64}$'
       OR NOT yoao_identity_suspensions_v1._has_exact_keys(
           p_command->'actor',
           ARRAY[
               'actor_id', 'name', 'email', 'role', 'is_active',
               'credential_type', 'credential_id', 'generation', 'scopes',
               'expires_at'
           ]
       ) OR pg_catalog.jsonb_typeof(p_command #> '{actor,actor_id}')
            IS DISTINCT FROM 'string'
       OR (p_command #>> '{actor,actor_id}') !~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'
       OR NOT yoao_identity_suspensions_v1._has_exact_keys(
           p_command->'audit_context',
           ARRAY['method', 'path', 'ip', 'request_id']
       ) OR NOT yoao_audit_v1.valid_request_context(p_command->'audit_context') THEN
        RETURN yoao_identity_suspensions_v1._failure('invalid_request', 400, NULL);
    END IF;

    v_operation := p_command->>'operation';
    v_operation_id := (p_command->>'operation_id')::uuid;
    v_actor := p_command->'actor';
    v_actor_id := (v_actor->>'actor_id')::uuid;
    v_expected_key_hash := p_command->>'expected_key_hash';
    v_request_fingerprint := p_command->>'request_fingerprint';
    v_derivation_id := p_command->>'derivation_id';
    v_context := p_command->'audit_context';
    v_payload := p_command->'payload';

    IF v_operation = 'suspend_account' THEN
        IF NOT yoao_identity_suspensions_v1._has_exact_keys(
            v_payload, ARRAY['target_user_id']
        ) OR pg_catalog.jsonb_typeof(v_payload->'target_user_id')
             IS DISTINCT FROM 'string'
          OR (v_payload->>'target_user_id') !~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$' THEN
            RETURN yoao_identity_suspensions_v1._failure(
                'invalid_request', 400, NULL
            );
        END IF;
    ELSE
        IF NOT yoao_identity_suspensions_v1._has_exact_keys(
            v_payload, ARRAY['target_user_id', 'reason_present']
        ) OR pg_catalog.jsonb_typeof(v_payload->'target_user_id')
             IS DISTINCT FROM 'string'
          OR (v_payload->>'target_user_id') !~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'
          OR pg_catalog.jsonb_typeof(v_payload->'reason_present')
                 IS DISTINCT FROM 'boolean' THEN
            RETURN yoao_identity_suspensions_v1._failure(
                'invalid_request', 400, NULL
            );
        END IF;
        v_reason_present := (v_payload->>'reason_present')::boolean;
    END IF;
    v_target_user_id := (v_payload->>'target_user_id')::uuid;

    IF NOT yoao_identity_v1.lock_super_admin_invariant() THEN
        RETURN yoao_identity_suspensions_v1._failure(
            'account_busy', 409,
            pg_catalog.to_jsonb('账号正在更新，请刷新后重试'::text)
        );
    END IF;

    BEGIN
        FOR v_locked_user_id IN
            SELECT account.id
            FROM public.users AS account
            WHERE account.id = ANY(
                ARRAY[v_actor_id, v_target_user_id]::uuid[]
            )
            ORDER BY account.id
            FOR UPDATE OF account NOWAIT
        LOOP
            NULL;
        END LOOP;
    EXCEPTION WHEN lock_not_available OR serialization_failure OR deadlock_detected THEN
        RETURN yoao_identity_suspensions_v1._failure(
            'account_busy', 409,
            pg_catalog.to_jsonb('账号正在更新，请刷新后重试'::text)
        );
    END;

    SELECT account.email, account.role, account.is_active,
           account.disabled_kind, account.credential_generation
    INTO v_target_email, v_target_role, v_target_active,
         v_target_disabled_kind, v_target_generation
    FROM public.users AS account
    WHERE account.id = v_target_user_id;
    v_target_found := FOUND;
    IF v_operation = 'reactivate_account' AND NOT v_target_found THEN
        RETURN yoao_identity_suspensions_v1._failure(
            'target_not_found', 404, pg_catalog.to_jsonb('用户不存在'::text)
        );
    END IF;

    v_actor_reply := yoao_identity_accounts_v1._lock_current_actor(
        v_actor,
        v_expected_key_hash,
        'write_nowait'
    );
    IF v_actor_reply->'ok' IS DISTINCT FROM 'true'::jsonb THEN
        CASE v_actor_reply #>> '{error,code}'
            WHEN 'invalid_request' THEN
                RETURN yoao_identity_suspensions_v1._failure('invalid_request', 400, NULL);
            WHEN 'credential_invalid' THEN
                RETURN yoao_identity_suspensions_v1._failure('credential_invalid', NULL, NULL);
            WHEN 'credential_revoked' THEN
                RETURN yoao_identity_suspensions_v1._failure('credential_revoked', NULL, NULL);
            WHEN 'generation_outdated' THEN
                RETURN yoao_identity_suspensions_v1._failure('generation_outdated', NULL, NULL);
            WHEN 'token_expired' THEN
                RETURN yoao_identity_suspensions_v1._failure('token_expired', NULL, NULL);
            WHEN 'user_inactive' THEN
                RETURN yoao_identity_suspensions_v1._failure('user_inactive', NULL, NULL);
            WHEN 'invalid_account_role' THEN
                RETURN yoao_identity_suspensions_v1._failure('invalid_account_role', NULL, NULL);
            WHEN 'credential_busy' THEN
                RETURN yoao_identity_suspensions_v1._failure('credential_busy', NULL, NULL);
            WHEN 'account_busy' THEN
                RETURN yoao_identity_suspensions_v1._failure(
                    'account_busy', 409,
                    pg_catalog.to_jsonb('账号正在更新，请刷新后重试'::text)
                );
            ELSE
                RETURN yoao_identity_suspensions_v1._failure('unavailable', 503, NULL);
        END CASE;
    END IF;
    v_principal := v_actor_reply->'data';
    v_actor_role := v_principal->>'role';
    IF v_actor_role NOT IN ('super_admin', 'project_admin') THEN
        RETURN yoao_identity_suspensions_v1._failure(
            'manager_required', 403,
            pg_catalog.to_jsonb('当前账号已无管理权限'::text)
        );
    END IF;

    IF v_operation = 'suspend_account' AND NOT v_target_found THEN
        RETURN yoao_identity_suspensions_v1._failure(
            'target_not_found', 404, pg_catalog.to_jsonb('用户不存在'::text)
        );
    END IF;
    IF v_actor_id = v_target_user_id THEN
        IF v_operation = 'suspend_account' THEN
            RETURN yoao_identity_suspensions_v1._failure(
                'self_suspend', 400, pg_catalog.to_jsonb('不能停用自己'::text)
            );
        END IF;
        RETURN yoao_identity_suspensions_v1._failure(
            'self_reactivate', 400, pg_catalog.to_jsonb('不能恢复自己'::text)
        );
    END IF;

    IF NOT pg_catalog.pg_try_advisory_xact_lock(
        pg_catalog.hashtextextended(
            'aap-identity-suspensions-operation/v1:' || v_operation_id::text,
            0
        )
    ) THEN
        RETURN yoao_identity_suspensions_v1._failure(
            'account_busy', 409,
            pg_catalog.to_jsonb('账号正在更新，请刷新后重试'::text)
        );
    END IF;

    SELECT receipt.actor_id, receipt.operation, receipt.target_user_id,
           receipt.request_fingerprint, receipt.derivation_id,
           receipt.target_generation, receipt.target_is_active,
           receipt.result
    INTO v_receipt
    FROM public.identity_suspension_operation_receipts AS receipt
    WHERE receipt.operation_id = v_operation_id;
    v_receipt_found := FOUND;
    IF v_receipt_found THEN
        IF v_receipt.actor_id IS DISTINCT FROM v_actor_id
           OR v_receipt.operation IS DISTINCT FROM v_operation
           OR v_receipt.target_user_id IS DISTINCT FROM v_target_user_id
           OR v_receipt.request_fingerprint IS DISTINCT FROM v_request_fingerprint
           OR v_receipt.derivation_id IS DISTINCT FROM v_derivation_id THEN
            RETURN yoao_identity_suspensions_v1._failure(
                'operation_conflict', 409, NULL
            );
        END IF;
        IF v_receipt.target_generation IS DISTINCT FROM v_target_generation
           OR v_receipt.target_is_active IS DISTINCT FROM v_target_active THEN
            RETURN yoao_identity_suspensions_v1._failure(
                'operation_conflict', 409, NULL
            );
        END IF;
    END IF;

    IF v_operation = 'suspend_account' THEN
        -- Preserve the legacy inactive no-op before PA role/scope checks. This
        -- also keeps its accepted replay from becoming a new suspension later.
        IF v_target_active THEN
            BEGIN
                SELECT scope.has_projects, scope.all_projects_owned
                INTO STRICT v_scope_has_projects, v_scope_all_projects_owned
                FROM yoao_workspace_v1.lock_identity_suspension_scope(
                    v_actor_id, v_target_user_id, v_operation
                ) AS scope;
            EXCEPTION WHEN lock_not_available OR serialization_failure OR deadlock_detected THEN
                RETURN yoao_identity_suspensions_v1._failure(
                    'project_busy', 409, v_project_failure
                );
            WHEN no_data_found OR too_many_rows THEN
                RETURN yoao_identity_suspensions_v1._failure(
                    'unavailable', 503, NULL
                );
            END;
            IF v_scope_has_projects IS NULL
               OR v_scope_all_projects_owned IS NULL THEN
                RETURN yoao_identity_suspensions_v1._failure('unavailable', 503, NULL);
            END IF;
            IF v_actor_role = 'project_admin' THEN
                IF v_target_role IS DISTINCT FROM 'employee' THEN
                    RETURN yoao_identity_suspensions_v1._failure(
                        'suspend_role_forbidden', 403,
                        pg_catalog.to_jsonb('项目管理员仅能停用标注员/审核员账号'::text)
                    );
                END IF;
                IF NOT v_scope_all_projects_owned THEN
                    RETURN yoao_identity_suspensions_v1._failure(
                        'suspend_scope_forbidden', 403,
                        pg_catalog.to_jsonb('该用户跨多个项目，须由超级管理员处理'::text)
                    );
                END IF;
            END IF;
        END IF;

        IF v_receipt_found THEN
            RETURN pg_catalog.jsonb_build_object(
                'schema', 'aap-identity-suspensions-native/v1',
                'ok', true,
                'operation', v_operation,
                'operation_id', v_operation_id,
                'principal', v_principal,
                'data', v_receipt.result,
                'replayed', true
            );
        END IF;

        IF NOT v_target_active THEN
            v_user_record := yoao_identity_directory_v1._directory_user(
                v_target_user_id
            );
            IF v_user_record IS NULL
               OR (v_user_record->>'id')::uuid IS DISTINCT FROM v_target_user_id THEN
                RETURN yoao_identity_suspensions_v1._failure('unavailable', 503, NULL);
            END IF;
            v_result := pg_catalog.jsonb_build_object('user', v_user_record);
            INSERT INTO public.identity_suspension_operation_receipts (
                operation_id, actor_id, operation, target_user_id,
                request_fingerprint, derivation_id, target_generation,
                target_is_active, result, audit_id
            ) VALUES (
                v_operation_id, v_actor_id, v_operation, v_target_user_id,
                v_request_fingerprint, v_derivation_id, v_target_generation,
                false, v_result, NULL
            );
            RETURN pg_catalog.jsonb_build_object(
                'schema', 'aap-identity-suspensions-native/v1',
                'ok', true,
                'operation', v_operation,
                'operation_id', v_operation_id,
                'principal', v_principal,
                'data', v_result,
                'replayed', false
            );
        END IF;

        IF v_target_role = 'super_admin' THEN
            v_super_admin_status := yoao_identity_v1.super_admin_status(
                v_target_user_id
            );
            v_other_unreserved :=
                (v_super_admin_status->>'other_unreserved')::bigint;
            IF v_other_unreserved = 0 THEN
                RETURN yoao_identity_suspensions_v1._failure(
                    'last_super_admin', 400,
                    pg_catalog.to_jsonb('不能停用最后一名超级管理员'::text)
                );
            END IF;
        END IF;

        UPDATE public.users AS account
        SET is_active = false,
            disabled_kind = 'suspended',
            disabled_at = pg_catalog.clock_timestamp(),
            disabled_by = v_actor_id,
            disabled_reason = '管理员停用账号',
            deactivation_requested_at = NULL,
            deactivation_reason = NULL,
            deactivation_scheduled_at = NULL
        WHERE account.id = v_target_user_id;
        UPDATE public.identity_deactivation_requests
        SET state = 'cancelled',
            updated_at = pg_catalog.clock_timestamp()
        WHERE user_id = v_target_user_id
          AND state = 'pending';
        UPDATE public.identity_account_presence SET status = 'offline' WHERE user_id = v_target_user_id;
        v_retirement := yoao_identity_v1.retire_account_credentials(v_target_user_id);
        IF pg_catalog.jsonb_typeof(v_retirement) IS DISTINCT FROM 'object'
           OR v_retirement->>'schema' IS DISTINCT FROM 'aap-identity-retirement/v1'
           OR pg_catalog.jsonb_typeof(v_retirement->'generation') IS DISTINCT FROM 'number'
           OR (v_retirement->>'generation') !~ '^(0|[1-9][0-9]*)$' THEN
            RAISE EXCEPTION USING ERRCODE = 'XX000',
                MESSAGE = 'invalid Identity credential retirement result';
        END IF;
        v_target_generation := (v_retirement->>'generation')::bigint;
        v_audit_id := yoao_audit_v1.record_identity_suspension_event(
            'user.deactivate',
            pg_catalog.jsonb_build_object(
                'actor_id', v_principal->'actor_id',
                'email', v_principal->'email',
                'role', v_principal->'role'
            ),
            v_target_user_id,
            pg_catalog.jsonb_build_object('email', v_target_email),
            v_context
        );
    ELSE
        IF v_actor_role = 'project_admin' THEN
            IF v_target_role IS DISTINCT FROM 'employee' THEN
                RETURN yoao_identity_suspensions_v1._failure(
                    'reactivate_role_forbidden', 403,
                    pg_catalog.to_jsonb('项目管理员不能恢复该角色'::text)
                );
            END IF;
            BEGIN
                SELECT scope.has_projects, scope.all_projects_owned
                INTO STRICT v_scope_has_projects, v_scope_all_projects_owned
                FROM yoao_workspace_v1.lock_identity_suspension_scope(
                    v_actor_id, v_target_user_id, v_operation
                ) AS scope;
            EXCEPTION WHEN lock_not_available OR serialization_failure OR deadlock_detected THEN
                RETURN yoao_identity_suspensions_v1._failure(
                    'account_busy', 409,
                    pg_catalog.to_jsonb('账号正在更新，请刷新后重试'::text)
                );
            WHEN no_data_found OR too_many_rows THEN
                RETURN yoao_identity_suspensions_v1._failure(
                    'unavailable', 503, NULL
                );
            END;
            IF v_scope_has_projects IS NULL
               OR v_scope_all_projects_owned IS NULL THEN
                RETURN yoao_identity_suspensions_v1._failure('unavailable', 503, NULL);
            END IF;
            IF NOT v_scope_has_projects THEN
                RETURN yoao_identity_suspensions_v1._failure(
                    'reactivate_not_managed', 403,
                    pg_catalog.to_jsonb('该用户不在你管理的项目内'::text)
                );
            END IF;
            IF NOT v_scope_all_projects_owned THEN
                RETURN yoao_identity_suspensions_v1._failure(
                    'reactivate_scope_forbidden', 403,
                    pg_catalog.to_jsonb('该用户存在不在你管理范围内的项目'::text)
                );
            END IF;
        END IF;

        IF v_receipt_found THEN
            RETURN pg_catalog.jsonb_build_object(
                'schema', 'aap-identity-suspensions-native/v1',
                'ok', true,
                'operation', v_operation,
                'operation_id', v_operation_id,
                'principal', v_principal,
                'data', v_receipt.result,
                'replayed', true
            );
        END IF;

        IF v_target_active THEN
            RETURN yoao_identity_suspensions_v1._failure(
                'already_active', 409,
                pg_catalog.to_jsonb('账号当前已启用'::text)
            );
        END IF;
        IF v_target_disabled_kind IS NULL
           OR v_target_disabled_kind NOT IN ('suspended', 'emergency_suspended') THEN
            RETURN yoao_identity_suspensions_v1._failure(
                'not_reactivatable', 409,
                pg_catalog.to_jsonb('该停用状态不可恢复'::text)
            );
        END IF;

        v_retirement := yoao_identity_v1.retire_account_credentials(v_target_user_id);
        IF pg_catalog.jsonb_typeof(v_retirement) IS DISTINCT FROM 'object'
           OR v_retirement->>'schema' IS DISTINCT FROM 'aap-identity-retirement/v1'
           OR pg_catalog.jsonb_typeof(v_retirement->'generation') IS DISTINCT FROM 'number'
           OR (v_retirement->>'generation') !~ '^(0|[1-9][0-9]*)$' THEN
            RAISE EXCEPTION USING ERRCODE = 'XX000',
                MESSAGE = 'invalid Identity credential retirement result';
        END IF;
        v_target_generation := (v_retirement->>'generation')::bigint;
        UPDATE public.users AS account
        SET is_active = true,
            disabled_kind = NULL,
            disabled_at = NULL,
            disabled_by = NULL,
            disabled_reason = NULL
        WHERE account.id = v_target_user_id;
        UPDATE public.identity_account_presence SET status = 'offline' WHERE user_id = v_target_user_id;
        v_audit_id := yoao_audit_v1.record_identity_suspension_event(
            'user.reactivate',
            pg_catalog.jsonb_build_object(
                'actor_id', v_principal->'actor_id',
                'email', v_principal->'email',
                'role', v_principal->'role'
            ),
            v_target_user_id,
            pg_catalog.jsonb_build_object('reason_present', v_reason_present),
            v_context
        );
    END IF;

    v_user_record := yoao_identity_directory_v1._directory_user(v_target_user_id);
    IF v_user_record IS NULL
       OR (v_user_record->>'id')::uuid IS DISTINCT FROM v_target_user_id
       OR v_user_record->'is_active' IS DISTINCT FROM
            (CASE WHEN v_operation = 'suspend_account'
                  THEN 'false'::jsonb ELSE 'true'::jsonb END) THEN
        RAISE EXCEPTION USING ERRCODE = 'XX000',
            MESSAGE = 'invalid frozen Identity suspension user result';
    END IF;
    v_result := pg_catalog.jsonb_build_object('user', v_user_record);
    INSERT INTO public.identity_suspension_operation_receipts (
        operation_id, actor_id, operation, target_user_id,
        request_fingerprint, derivation_id, target_generation,
        target_is_active, result, audit_id
    ) VALUES (
        v_operation_id, v_actor_id, v_operation, v_target_user_id,
        v_request_fingerprint, v_derivation_id, v_target_generation,
        v_operation = 'reactivate_account', v_result, v_audit_id
    );
    RETURN pg_catalog.jsonb_build_object(
        'schema', 'aap-identity-suspensions-native/v1',
        'ok', true,
        'operation', v_operation,
        'operation_id', v_operation_id,
        'principal', v_principal,
        'data', v_result,
        'replayed', false
    );
EXCEPTION
    WHEN lock_not_available OR serialization_failure OR deadlock_detected THEN
        RETURN yoao_identity_suspensions_v1._failure(
            'account_busy', 409,
            pg_catalog.to_jsonb('账号正在更新，请刷新后重试'::text)
        );
    WHEN OTHERS THEN
        RETURN yoao_identity_suspensions_v1._failure('unavailable', 503, NULL);
END;
$function$
;
