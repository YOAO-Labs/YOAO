CREATE INDEX IF NOT EXISTS ix_projects_created_id_desc
    ON public.projects (created_at DESC, id DESC);
-- aap-statement-break
CREATE INDEX IF NOT EXISTS ix_users_created_id_desc
    ON public.users (created_at DESC, id DESC);
-- aap-statement-break
CREATE INDEX IF NOT EXISTS ix_user_invitations_created_id_desc
    ON public.user_invitations (created_at DESC, id DESC);
-- aap-statement-break
CREATE INDEX IF NOT EXISTS ix_groups_name_id
    ON public.groups (name, id);
-- aap-statement-break
CREATE INDEX IF NOT EXISTS ix_audit_logs_created_id_desc
    ON public.audit_logs (created_at DESC, id DESC);
-- aap-statement-break
CREATE INDEX IF NOT EXISTS ix_audit_logs_target_created_id_desc
    ON public.audit_logs (target_type, target_id, created_at DESC, id DESC);
-- aap-statement-break
CREATE OR REPLACE FUNCTION yoao_audit_v1.query_events(p_request jsonb)
 RETURNS jsonb
 LANGUAGE plpgsql
 STABLE SECURITY DEFINER
 SET search_path TO 'pg_catalog', 'pg_temp'
AS $function$
DECLARE
    v_keys text[];
    v_filter_keys text[];
    v_operation text;
    v_limit bigint;
    v_include_total boolean;
    v_has_more boolean := false;
    v_raw_count integer;
    v_after_created_at timestamptz;
    v_after_id bigint;
    v_action text;
    v_target_type text;
    v_target_id text;
    v_actor_id uuid;
    v_from timestamptz;
    v_to timestamptz;
    v_business_only boolean;
    v_detail_key text;
    v_detail_value text;
    v_total bigint;
    v_events pg_catalog.jsonb := '[]'::pg_catalog.jsonb;
BEGIN
    IF jsonb_typeof(p_request) IS DISTINCT FROM 'object' THEN
        RAISE EXCEPTION 'invalid audit query request' USING ERRCODE = '22023';
    END IF;

    SELECT array_agg(key ORDER BY key) INTO v_keys
    FROM jsonb_object_keys(p_request) AS object_key(key);
    IF v_keys IS DISTINCT FROM ARRAY[
        'after', 'filters', 'include_total', 'limit', 'operation', 'schema'
    ]::text[]
       OR p_request ->> 'schema' IS DISTINCT FROM 'aap-audit-query/v1'
       OR jsonb_typeof(p_request -> 'operation') IS DISTINCT FROM 'string'
       OR jsonb_typeof(p_request -> 'limit') IS DISTINCT FROM 'number'
       OR p_request ->> 'limit' !~ '^[1-9][0-9]*$'
       OR jsonb_typeof(p_request -> 'include_total') IS DISTINCT FROM 'boolean'
       OR jsonb_typeof(p_request -> 'filters') IS DISTINCT FROM 'object'
       OR jsonb_typeof(p_request -> 'after') NOT IN ('object', 'null') THEN
        RAISE EXCEPTION 'invalid audit query request' USING ERRCODE = '22023';
    END IF;

    v_operation := p_request ->> 'operation';
    v_limit := (p_request ->> 'limit')::bigint;
    v_include_total := (p_request ->> 'include_total')::boolean;
    IF v_operation NOT IN ('list', 'export') OR v_limit < 1
       OR (v_operation = 'list' AND v_limit > 200)
       OR (v_operation = 'export' AND (
           v_limit <> 50000
           OR NOT v_include_total
           OR jsonb_typeof(p_request -> 'after') IS DISTINCT FROM 'null'
       )) THEN
        RAISE EXCEPTION 'invalid audit query request' USING ERRCODE = '22023';
    END IF;

    SELECT array_agg(key ORDER BY key) INTO v_filter_keys
    FROM jsonb_object_keys(p_request -> 'filters') AS object_key(key);
    IF v_filter_keys IS DISTINCT FROM ARRAY[
        'action', 'actor_id', 'business_only', 'detail_key', 'detail_value',
        'from', 'target_id', 'target_type', 'to'
    ]::text[] THEN
        RAISE EXCEPTION 'invalid audit query filters' USING ERRCODE = '22023';
    END IF;
    IF jsonb_typeof(p_request #> '{filters,action}') NOT IN ('string', 'null')
       OR jsonb_typeof(p_request #> '{filters,target_type}') NOT IN ('string', 'null')
       OR jsonb_typeof(p_request #> '{filters,target_id}') NOT IN ('string', 'null')
       OR jsonb_typeof(p_request #> '{filters,actor_id}') NOT IN ('string', 'null')
       OR jsonb_typeof(p_request #> '{filters,from}') NOT IN ('string', 'null')
       OR jsonb_typeof(p_request #> '{filters,to}') NOT IN ('string', 'null')
       OR jsonb_typeof(p_request #> '{filters,business_only}') IS DISTINCT FROM 'boolean'
       OR jsonb_typeof(p_request #> '{filters,detail_key}') NOT IN ('string', 'null')
       OR jsonb_typeof(p_request #> '{filters,detail_value}') NOT IN ('string', 'null') THEN
        RAISE EXCEPTION 'invalid audit query filters' USING ERRCODE = '22023';
    END IF;
    IF (p_request #>> '{filters,from}' IS NOT NULL
        AND p_request #>> '{filters,from}' !~ '(Z|[+-][0-9]{2}:[0-9]{2})$')
       OR (p_request #>> '{filters,to}' IS NOT NULL
        AND p_request #>> '{filters,to}' !~ '(Z|[+-][0-9]{2}:[0-9]{2})$') THEN
        RAISE EXCEPTION 'audit query time filters require an explicit timezone'
            USING ERRCODE = '22023';
    END IF;
    v_action := NULLIF(p_request #>> '{filters,action}', '');
    v_target_type := NULLIF(p_request #>> '{filters,target_type}', '');
    v_target_id := NULLIF(p_request #>> '{filters,target_id}', '');
    v_actor_id := NULL;
    IF p_request #>> '{filters,actor_id}' IS NOT NULL
       AND p_request #>> '{filters,actor_id}' <> '' THEN
        IF p_request #>> '{filters,actor_id}' !~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'
           AND p_request #>> '{filters,actor_id}' !~* '^[0-9a-f]{32}$' THEN
            RAISE EXCEPTION 'invalid audit query actor id' USING ERRCODE = '22023';
        END IF;
        v_actor_id := (p_request #>> '{filters,actor_id}')::uuid;
    END IF;
    v_from := NULL;
    IF p_request #>> '{filters,from}' IS NOT NULL THEN
        v_from := (p_request #>> '{filters,from}')::timestamptz;
    END IF;
    v_to := NULL;
    IF p_request #>> '{filters,to}' IS NOT NULL THEN
        v_to := (p_request #>> '{filters,to}')::timestamptz;
    END IF;
    v_business_only := (p_request #>> '{filters,business_only}')::boolean;
    v_detail_key := p_request #>> '{filters,detail_key}';
    v_detail_value := p_request #>> '{filters,detail_value}';

    IF v_operation = 'list' AND jsonb_typeof(p_request -> 'after') = 'object' THEN
        SELECT array_agg(key ORDER BY key) INTO v_keys
        FROM jsonb_object_keys(p_request -> 'after') AS object_key(key);
        IF v_keys IS DISTINCT FROM ARRAY['created_at', 'id']::text[]
           OR jsonb_typeof(p_request #> '{after,created_at}') IS DISTINCT FROM 'string'
           OR jsonb_typeof(p_request #> '{after,id}') IS DISTINCT FROM 'string'
           OR p_request #>> '{after,created_at}' !~ '(Z|[+-][0-9]{2}:[0-9]{2})$'
           OR p_request #>> '{after,id}' !~ '^-?[0-9]{1,19}$' THEN
            RAISE EXCEPTION 'invalid audit query cursor' USING ERRCODE = '22023';
        END IF;
        v_after_created_at := (p_request #>> '{after,created_at}')::timestamptz;
        v_after_id := (p_request #>> '{after,id}')::bigint;
    ELSIF v_operation = 'list'
          AND jsonb_typeof(p_request -> 'after') = 'null' THEN
        v_after_created_at := NULL;
        v_after_id := NULL;
    ELSIF v_operation = 'export'
          AND jsonb_typeof(p_request -> 'after') = 'null' THEN
        v_after_created_at := NULL;
        v_after_id := NULL;
    ELSE
        RAISE EXCEPTION 'invalid audit query cursor' USING ERRCODE = '22023';
    END IF;

    IF v_operation = 'export' OR v_include_total THEN
        SELECT count(*) INTO v_total
        FROM public.audit_logs AS log
        WHERE (v_action IS NULL OR log.action = v_action)
          AND (v_target_type IS NULL OR log.target_type = v_target_type)
          AND (v_target_id IS NULL OR log.target_id = v_target_id)
          AND (v_actor_id IS NULL OR log.actor_id = v_actor_id)
          AND (v_from IS NULL OR log.created_at >= v_from)
          AND (v_to IS NULL OR log.created_at <= v_to)
          AND (NOT v_business_only OR log.action NOT LIKE 'http.%')
          AND (
              v_detail_key IS NULL OR v_detail_key = '' OR v_detail_value IS NULL
              OR log.detail_json @> jsonb_build_object(v_detail_key, v_detail_value)
          );
    ELSE
        v_total := NULL;
    END IF;

    IF v_operation = 'list' THEN
        WITH raw_page AS MATERIALIZED (
            SELECT log.id, log.actor_id, log.actor_email, log.actor_role,
                   log.action, log.target_type, log.target_id, log.method,
                   log.path, log.status_code, log.ip, log.detail_json,
                   log.request_id, log.created_at
            FROM public.audit_logs AS log
            WHERE (v_action IS NULL OR log.action = v_action)
              AND (v_target_type IS NULL OR log.target_type = v_target_type)
              AND (v_target_id IS NULL OR log.target_id = v_target_id)
              AND (v_actor_id IS NULL OR log.actor_id = v_actor_id)
              AND (v_from IS NULL OR log.created_at >= v_from)
              AND (v_to IS NULL OR log.created_at <= v_to)
              AND (NOT v_business_only OR log.action NOT LIKE 'http.%')
              AND (
                  v_detail_key IS NULL OR v_detail_key = '' OR v_detail_value IS NULL
                  OR log.detail_json @> jsonb_build_object(v_detail_key, v_detail_value)
              )
              AND (
                  v_after_created_at IS NULL
                  OR (log.created_at, log.id) < (v_after_created_at, v_after_id)
              )
            ORDER BY log.created_at DESC, log.id DESC
            LIMIT v_limit + 1
        ), trimmed AS (
            SELECT raw_page.*
            FROM raw_page
            ORDER BY raw_page.created_at DESC, raw_page.id DESC
            LIMIT v_limit
        )
        SELECT (SELECT count(*)::integer FROM raw_page),
               COALESCE(
                   (
                       SELECT jsonb_agg(
                           jsonb_build_object(
                               'id', page.id::text,
                               'actor_id', page.actor_id,
                               'actor_email', COALESCE(page.actor_email, profile.email),
                               'actor_role', page.actor_role,
                               'action', page.action,
                               'target_type', page.target_type,
                               'target_id', page.target_id,
                               'method', page.method,
                               'path', page.path,
                               'status_code', page.status_code,
                               'ip', CASE
                                   WHEN page.ip IS NULL THEN NULL
                                   WHEN pg_catalog.masklen(page.ip) = CASE pg_catalog.family(page.ip)
                                       WHEN 4 THEN 32 ELSE 128
                                   END THEN pg_catalog.host(page.ip)
                                   ELSE page.ip::text
                               END,
                               'detail_json', page.detail_json,
                               'request_id', page.request_id,
                               'created_at', pg_catalog.to_char(
                                   page.created_at AT TIME ZONE 'UTC',
                                   'YYYY-MM-DD"T"HH24:MI:SS.US"Z"'
                               )
                           ) ORDER BY page.created_at DESC, page.id DESC
                       )
                       FROM trimmed AS page
                       LEFT JOIN yoao_identity_v1.account_profiles AS profile
                           ON profile.id = page.actor_id
                   ),
                   '[]'::pg_catalog.jsonb
               )
        INTO v_raw_count, v_events;
        v_has_more := v_raw_count > v_limit;
    ELSIF v_total <= 50000 THEN
        SELECT COALESCE(
            jsonb_agg(
                jsonb_build_object(
                    'id', page.id::text,
                    'actor_id', page.actor_id,
                    'actor_email', COALESCE(page.actor_email, profile.email),
                    'actor_role', page.actor_role,
                    'action', page.action,
                    'target_type', page.target_type,
                    'target_id', page.target_id,
                    'method', page.method,
                    'path', page.path,
                    'status_code', page.status_code,
                    'ip', CASE
                        WHEN page.ip IS NULL THEN NULL
                        WHEN pg_catalog.masklen(page.ip) = CASE pg_catalog.family(page.ip)
                            WHEN 4 THEN 32 ELSE 128
                        END THEN pg_catalog.host(page.ip)
                        ELSE page.ip::text
                    END,
                    'detail_json', page.detail_json,
                    'request_id', page.request_id,
                    'created_at', pg_catalog.to_char(
                        page.created_at AT TIME ZONE 'UTC',
                        'YYYY-MM-DD"T"HH24:MI:SS.US"Z"'
                    )
                ) ORDER BY page.created_at DESC, page.id DESC
            ),
            '[]'::pg_catalog.jsonb
        ) INTO v_events
        FROM (
            SELECT log.id, log.actor_id, log.actor_email, log.actor_role,
                   log.action, log.target_type, log.target_id, log.method,
                   log.path, log.status_code, log.ip, log.detail_json,
                   log.request_id, log.created_at
            FROM public.audit_logs AS log
            WHERE (v_action IS NULL OR log.action = v_action)
              AND (v_target_type IS NULL OR log.target_type = v_target_type)
              AND (v_target_id IS NULL OR log.target_id = v_target_id)
              AND (v_actor_id IS NULL OR log.actor_id = v_actor_id)
              AND (v_from IS NULL OR log.created_at >= v_from)
              AND (v_to IS NULL OR log.created_at <= v_to)
              AND (NOT v_business_only OR log.action NOT LIKE 'http.%')
              AND (
                  v_detail_key IS NULL OR v_detail_key = '' OR v_detail_value IS NULL
                  OR log.detail_json @> jsonb_build_object(v_detail_key, v_detail_value)
              )
            ORDER BY log.created_at DESC, log.id DESC
            LIMIT 50000
        ) AS page
        LEFT JOIN yoao_identity_v1.account_profiles AS profile
            ON profile.id = page.actor_id;
    END IF;

    RETURN jsonb_build_object(
        'schema', 'aap-audit-query/v1',
        'ok', true,
        'data', jsonb_build_object(
            'operation', v_operation,
            'total', v_total::text,
            'has_more', v_has_more,
            'events', v_events
        )
    );
END
$function$;
-- aap-statement-break
CREATE OR REPLACE FUNCTION yoao_identity_directory_v1._valid_payload(p_operation text, p_payload jsonb)
 RETURNS boolean
 LANGUAGE plpgsql
 IMMUTABLE PARALLEL SAFE SECURITY DEFINER
 SET search_path TO 'pg_catalog', 'pg_temp'
AS $function$
DECLARE
    v_keys text[];
    v_role jsonb;
    v_status jsonb;
    v_project jsonb;
    v_group jsonb;
    v_search jsonb;
    v_limit jsonb;
    v_after jsonb;
    v_include_total jsonb;
    v_format jsonb;
BEGIN
    CASE p_operation
        WHEN 'list_users' THEN
            v_keys := ARRAY['role', 'status', 'project_id'];
        WHEN 'query_users' THEN
            v_keys := ARRAY[
                'status', 'project_id', 'group_id', 'role', 'search',
                'limit', 'after', 'include_total'
            ];
        WHEN 'user_stats' THEN
            v_keys := ARRAY['status', 'project_id', 'group_id', 'role', 'search'];
        WHEN 'export_users' THEN
            v_keys := ARRAY[
                'status', 'project_id', 'group_id', 'role', 'search', 'format'
            ];
        ELSE
            RETURN false;
    END CASE;
    IF NOT yoao_identity_directory_v1._has_exact_keys(p_payload, v_keys) THEN
        RETURN false;
    END IF;

    v_role := p_payload->'role';
    v_status := p_payload->'status';
    v_project := p_payload->'project_id';
    IF pg_catalog.jsonb_typeof(v_role) NOT IN ('string', 'null')
       OR pg_catalog.jsonb_typeof(v_status) IS DISTINCT FROM 'string'
       OR p_payload->>'status' NOT IN ('active', 'inactive', 'all')
       OR pg_catalog.jsonb_typeof(v_project) NOT IN ('string', 'null') THEN
        RETURN false;
    END IF;
    IF pg_catalog.jsonb_typeof(v_project) = 'string'
       AND (p_payload->>'project_id') !~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$' THEN
        RETURN false;
    END IF;

    IF p_operation <> 'list_users' THEN
        v_group := p_payload->'group_id';
        v_search := p_payload->'search';
        IF pg_catalog.jsonb_typeof(v_group) NOT IN ('string', 'null')
           OR pg_catalog.jsonb_typeof(v_search) NOT IN ('string', 'null')
           OR (pg_catalog.jsonb_typeof(v_group) = 'string'
               AND (p_payload->>'group_id') !~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$')
           OR (pg_catalog.jsonb_typeof(v_search) = 'string'
               AND pg_catalog.char_length(p_payload->>'search') > 255) THEN
            RETURN false;
        END IF;
    END IF;
    IF p_operation = 'query_users' THEN
        v_limit := p_payload->'limit';
        v_after := p_payload->'after';
        v_include_total := p_payload->'include_total';
        IF pg_catalog.jsonb_typeof(v_limit) IS DISTINCT FROM 'number'
           OR (p_payload->>'limit') !~ '^[1-9][0-9]*$'
           OR (p_payload->>'limit')::numeric NOT BETWEEN 1 AND 500
           OR pg_catalog.jsonb_typeof(v_include_total) IS DISTINCT FROM 'boolean'
           OR pg_catalog.jsonb_typeof(v_after) NOT IN ('object', 'null') THEN
            RETURN false;
        END IF;
        IF pg_catalog.jsonb_typeof(v_after) = 'object' THEN
            IF NOT yoao_identity_directory_v1._has_exact_keys(
                v_after, ARRAY['created_at', 'id']
            )
               OR pg_catalog.jsonb_typeof(v_after->'created_at') IS DISTINCT FROM 'string'
               OR (v_after->>'created_at') !~ '(Z|[+-][0-9]{2}:[0-9]{2})$'
               OR pg_catalog.jsonb_typeof(v_after->'id') IS DISTINCT FROM 'string'
               OR (v_after->>'id') !~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$' THEN
                RETURN false;
            END IF;
        END IF;
    ELSIF p_operation = 'export_users' THEN
        v_format := p_payload->'format';
        IF pg_catalog.jsonb_typeof(v_format) IS DISTINCT FROM 'string'
           OR p_payload->>'format' NOT IN ('csv', 'json') THEN
            RETURN false;
        END IF;
    END IF;
    RETURN true;
END;
$function$;
-- aap-statement-break
CREATE OR REPLACE FUNCTION yoao_identity_directory_v1.execute_directory_command(p_command jsonb)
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
    v_payload jsonb;
    v_context jsonb;
    v_expected_key_hash text;
    v_fingerprint text;
    v_derivation_id text;
    v_actor_id uuid;
    v_actor_kind text;
    v_credential_id uuid;
    v_generation bigint;
    v_expires_at timestamptz;
    v_principal_reply jsonb;
    v_principal jsonb;
    v_principal_role text;
    v_current_key_hash text;
    v_data jsonb;
    v_users jsonb;
    v_result jsonb;
    v_detail jsonb;
    v_receipt record;
    v_count bigint;
    v_online bigint;
    v_weekly_active bigint;
    v_total bigint;
    v_limit integer;
    v_include_total boolean;
    v_after_created_at timestamptz;
    v_after_id uuid;
    v_has_more boolean;
    v_raw_ids uuid[];
    v_page_ids uuid[];
    v_audit_id bigint;
    v_replayed boolean := false;
    v_scope_lost boolean;
BEGIN
    IF NOT yoao_identity_directory_v1._has_exact_keys(
        p_command, ARRAY[
            'schema', 'operation', 'operation_id', 'actor', 'expected_key_hash',
            'request_fingerprint', 'derivation_id', 'audit_context', 'payload'
        ]
    ) OR p_command->>'schema' IS DISTINCT FROM 'aap-identity-directory-native/v1' THEN
        RETURN yoao_identity_directory_v1._failure('invalid_request', 400, NULL);
    END IF;
    v_operation := p_command->>'operation';
    IF v_operation NOT IN ('list_users', 'query_users', 'user_stats', 'export_users')
       OR pg_catalog.jsonb_typeof(p_command->'operation_id') IS DISTINCT FROM 'string'
       OR (p_command->>'operation_id') !~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'
       OR pg_catalog.jsonb_typeof(p_command->'request_fingerprint') IS DISTINCT FROM 'string'
       OR (p_command->>'request_fingerprint') COLLATE "C" !~ '^[0-9a-f]{64}$'
       OR pg_catalog.jsonb_typeof(p_command->'derivation_id') IS DISTINCT FROM 'string'
       OR (p_command->>'derivation_id') COLLATE "C" !~ '^[0-9a-f]{64}$'
       OR pg_catalog.jsonb_typeof(p_command->'expected_key_hash') NOT IN ('string', 'null')
       OR (pg_catalog.jsonb_typeof(p_command->'expected_key_hash') = 'string'
           AND pg_catalog.char_length(p_command->>'expected_key_hash') NOT BETWEEN 1 AND 255)
       OR NOT yoao_identity_directory_v1._has_exact_keys(
           p_command->'audit_context', ARRAY['method', 'path', 'ip', 'request_id']
       )
       OR NOT yoao_audit_v1.valid_request_context(p_command->'audit_context') THEN
        RETURN yoao_identity_directory_v1._failure('invalid_request', 400, NULL);
    END IF;
    v_operation_id := (p_command->>'operation_id')::uuid;
    v_actor := p_command->'actor';
    v_expected_key_hash := p_command->>'expected_key_hash';
    v_fingerprint := p_command->>'request_fingerprint';
    v_derivation_id := p_command->>'derivation_id';
    v_context := p_command->'audit_context';
    v_payload := p_command->'payload';
    IF NOT yoao_identity_directory_v1._valid_payload(v_operation, v_payload) THEN
        RETURN yoao_identity_directory_v1._failure('invalid_request', 400, NULL);
    END IF;

    IF NOT yoao_identity_directory_v1._has_exact_keys(
        v_actor, ARRAY[
            'actor_id', 'name', 'email', 'role', 'is_active', 'credential_type',
            'credential_id', 'generation', 'scopes', 'expires_at'
        ]
    ) OR pg_catalog.jsonb_typeof(v_actor->'actor_id') IS DISTINCT FROM 'string'
       OR (v_actor->>'actor_id') !~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'
       OR pg_catalog.jsonb_typeof(v_actor->'name') IS DISTINCT FROM 'string'
       OR pg_catalog.jsonb_typeof(v_actor->'email') IS DISTINCT FROM 'string'
       OR pg_catalog.jsonb_typeof(v_actor->'role') IS DISTINCT FROM 'string'
       OR v_actor->>'role' NOT IN ('super_admin', 'project_admin', 'employee', 'viewer')
       OR v_actor->'is_active' IS DISTINCT FROM 'true'::jsonb
       OR pg_catalog.jsonb_typeof(v_actor->'credential_type') IS DISTINCT FROM 'string'
       OR v_actor->>'credential_type' NOT IN ('jwt', 'api_key')
       OR pg_catalog.jsonb_typeof(v_actor->'credential_id') IS DISTINCT FROM 'string'
       OR (v_actor->>'credential_id') !~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'
       OR pg_catalog.jsonb_typeof(v_actor->'scopes') NOT IN ('array', 'null')
       OR (pg_catalog.jsonb_typeof(v_actor->'scopes') = 'array' AND EXISTS (
           SELECT 1 FROM pg_catalog.jsonb_array_elements(v_actor->'scopes') AS scope(value)
           WHERE pg_catalog.jsonb_typeof(scope.value) IS DISTINCT FROM 'string'
       ))
       OR pg_catalog.jsonb_typeof(v_actor->'generation') NOT IN ('number', 'null')
       OR (pg_catalog.jsonb_typeof(v_actor->'generation') = 'number'
           AND ((v_actor->>'generation') !~ '^(0|[1-9][0-9]*)$'
                OR (v_actor->>'generation')::numeric > 9223372036854775807))
       OR pg_catalog.jsonb_typeof(v_actor->'expires_at') NOT IN ('string', 'null')
       OR (pg_catalog.jsonb_typeof(v_actor->'expires_at') = 'string'
           AND (v_actor->>'expires_at') !~ '(Z|[+-][0-9]{2}:[0-9]{2})$')
       OR (v_actor->>'credential_type' = 'jwt'
           AND (pg_catalog.jsonb_typeof(v_actor->'generation') <> 'number'
                OR pg_catalog.jsonb_typeof(v_actor->'scopes') <> 'null'
                OR pg_catalog.jsonb_typeof(v_actor->'expires_at') <> 'string'))
       OR (v_actor->>'credential_type' = 'api_key'
           AND pg_catalog.jsonb_typeof(v_actor->'generation') <> 'null')
       OR ((v_actor->>'credential_type' = 'api_key')
           <> (v_expected_key_hash IS NOT NULL)) THEN
        RETURN yoao_identity_directory_v1._failure('invalid_request', 400, NULL);
    END IF;

    v_actor_id := (v_actor->>'actor_id')::uuid;
    v_actor_kind := v_actor->>'credential_type';
    v_credential_id := (v_actor->>'credential_id')::uuid;
    IF pg_catalog.jsonb_typeof(v_actor->'generation') = 'number' THEN
        v_generation := (v_actor->>'generation')::bigint;
    END IF;
    IF pg_catalog.jsonb_typeof(v_actor->'expires_at') = 'string' THEN
        BEGIN
            v_expires_at := (v_actor->>'expires_at')::timestamptz;
        EXCEPTION WHEN invalid_text_representation OR invalid_datetime_format
                     OR datetime_field_overflow THEN
            RETURN yoao_identity_directory_v1._failure('invalid_request', 400, NULL);
        END;
        IF NOT pg_catalog.isfinite(v_expires_at) THEN
            RETURN yoao_identity_directory_v1._failure('invalid_request', 400, NULL);
        END IF;
    END IF;
    v_principal_reply := yoao_identity_v1.lock_current_principal(
        v_actor_id, v_actor_kind, v_credential_id, v_generation,
        v_expires_at, ARRAY[]::text[]
    );
    IF v_principal_reply->'ok' IS DISTINCT FROM 'true'::jsonb THEN
        CASE v_principal_reply #>> '{error,code}'
            WHEN 'invalid_request' THEN
                RETURN yoao_identity_directory_v1._failure('invalid_request', 400, NULL);
            WHEN 'credential_invalid' THEN
                RETURN yoao_identity_directory_v1._failure('credential_invalid', NULL, NULL);
            WHEN 'credential_revoked' THEN
                RETURN yoao_identity_directory_v1._failure('credential_revoked', NULL, NULL);
            WHEN 'generation_outdated' THEN
                RETURN yoao_identity_directory_v1._failure('generation_outdated', NULL, NULL);
            WHEN 'token_expired' THEN
                RETURN yoao_identity_directory_v1._failure('token_expired', NULL, NULL);
            WHEN 'user_inactive' THEN
                RETURN yoao_identity_directory_v1._failure('user_inactive', NULL, NULL);
            WHEN 'invalid_account_role' THEN
                RETURN yoao_identity_directory_v1._failure('invalid_account_role', NULL, NULL);
            WHEN 'credential_busy' THEN
                RETURN yoao_identity_directory_v1._failure('credential_busy', NULL, NULL);
            ELSE
                RETURN yoao_identity_directory_v1._failure('unavailable', 503, NULL);
        END CASE;
    END IF;
    v_principal := v_principal_reply->'data';
    v_principal_role := v_principal->>'role';
    IF v_actor_kind = 'api_key' THEN
        BEGIN
            SELECT key.key_hash INTO v_current_key_hash
            FROM public.api_keys AS key
            WHERE key.id = v_credential_id
              AND key.user_id = v_actor_id
              AND key.revoked_at IS NULL
            FOR SHARE NOWAIT;
        EXCEPTION WHEN lock_not_available OR serialization_failure OR deadlock_detected THEN
            RETURN yoao_identity_directory_v1._failure('credential_busy', NULL, NULL);
        END;
        IF NOT FOUND THEN
            RETURN yoao_identity_directory_v1._failure('credential_revoked', NULL, NULL);
        END IF;
        IF v_current_key_hash IS DISTINCT FROM v_expected_key_hash THEN
            RETURN yoao_identity_directory_v1._failure('credential_invalid', NULL, NULL);
        END IF;
    END IF;
    IF v_principal_role NOT IN ('super_admin', 'project_admin') THEN
        RETURN yoao_identity_directory_v1._failure(
            'manager_required', 403, '需要角色权限: super_admin或project_admin'
        );
    END IF;
    IF pg_catalog.jsonb_typeof(v_payload->'role') = 'string'
       AND v_payload->>'role' NOT IN (
           'super_admin', 'project_admin', 'employee', 'viewer'
       ) THEN
        RETURN yoao_identity_directory_v1._failure(
            'invalid_platform_role', 400, '非法平台角色: ' || (v_payload->>'role')
        );
    END IF;

    IF v_operation <> 'export_users' THEN
        CASE v_operation
            WHEN 'list_users' THEN
                SELECT COALESCE(
                    pg_catalog.jsonb_agg(
                        yoao_identity_directory_v1._directory_user(account.id)
                        ORDER BY account.created_at DESC
                    ), '[]'::jsonb
                ) INTO v_users
                FROM public.users AS account
                WHERE account.id IN (
                    SELECT yoao_identity_directory_v1._scope_user_ids(
                        v_actor_id, v_principal_role, v_operation, v_payload, true
                    )
                );
                v_data := pg_catalog.jsonb_build_object('users', v_users);
            WHEN 'query_users' THEN
                v_limit := (v_payload->>'limit')::integer;
                v_include_total := (v_payload->>'include_total')::boolean;
                v_after_created_at := NULL;
                v_after_id := NULL;
                IF pg_catalog.jsonb_typeof(v_payload->'after') = 'object' THEN
                    BEGIN
                        v_after_created_at := (v_payload#>>'{after,created_at}')::timestamptz;
                    EXCEPTION WHEN invalid_text_representation
                                OR invalid_datetime_format
                                OR datetime_field_overflow THEN
                        RETURN yoao_identity_directory_v1._failure('invalid_request', 400, NULL);
                    END;
                    IF NOT pg_catalog.isfinite(v_after_created_at) THEN
                        RETURN yoao_identity_directory_v1._failure('invalid_request', 400, NULL);
                    END IF;
                    v_after_id := (v_payload#>>'{after,id}')::uuid;
                END IF;
                IF v_include_total THEN
                    SELECT pg_catalog.count(*)::bigint INTO v_total
                    FROM (
                        SELECT DISTINCT id
                        FROM yoao_identity_directory_v1._scope_user_ids(
                            v_actor_id, v_principal_role, v_operation, v_payload, true
                        ) AS scoped(id)
                    ) AS scoped_total;
                ELSE
                    v_total := NULL;
                END IF;
                SELECT COALESCE(
                    pg_catalog.array_agg(raw_selected.id ORDER BY raw_selected.created_at DESC, raw_selected.id DESC),
                    ARRAY[]::uuid[]
                ) INTO v_raw_ids
                FROM (
                    SELECT account.id, account.created_at
                    FROM public.users AS account
                    WHERE (
                        CASE WHEN v_payload->'project_id' IS NOT NULL
                                   AND v_payload->'project_id' <> 'null'::jsonb THEN
                            EXISTS (
                                SELECT 1
                                FROM yoao_workspace_v1.identity_directory_project_member_ids(
                                    (v_payload->>'project_id')::uuid
                                ) AS project_member(user_id)
                                WHERE project_member.user_id = account.id
                            ) AND (
                                v_principal_role = 'super_admin'
                                OR account.id = v_actor_id
                                OR EXISTS (
                                    SELECT 1
                                    FROM yoao_workspace_v1.identity_directory_owned_member_ids(
                                        v_actor_id
                                    ) AS owned_member(user_id)
                                    WHERE owned_member.user_id = account.id
                                )
                            )
                        WHEN v_principal_role = 'super_admin' THEN true
                        ELSE account.id = v_actor_id
                            OR EXISTS (
                                SELECT 1
                                FROM yoao_workspace_v1.identity_directory_owned_member_ids(
                                    v_actor_id
                                ) AS owned_member(user_id)
                                WHERE owned_member.user_id = account.id
                            )
                            OR (account.is_active AND account.role IN ('employee', 'super_admin'))
                        END
                    )
                      AND (
                          v_payload->>'status' = 'all'
                          OR (v_payload->>'status' = 'active' AND account.is_active)
                          OR (v_payload->>'status' = 'inactive' AND NOT account.is_active)
                      )
                      AND (
                          v_payload->'role' = 'null'::jsonb
                          OR account.role = v_payload->>'role'
                      )
                      AND (
                          v_payload->'group_id' = 'null'::jsonb
                          OR account.group_id = (v_payload->>'group_id')::uuid
                      )
                      AND (
                          v_payload->'search' = 'null'::jsonb
                          OR account.email ILIKE '%' || yoao_identity_directory_v1._strip_unicode_space(
                              v_payload->>'search'
                          ) || '%'
                          OR account.name ILIKE '%' || yoao_identity_directory_v1._strip_unicode_space(
                              v_payload->>'search'
                          ) || '%'
                      )
                      AND (
                          v_after_created_at IS NULL
                          OR (account.created_at, account.id) < (v_after_created_at, v_after_id)
                      )
                    ORDER BY account.created_at DESC, account.id DESC
                    LIMIT v_limit + 1
                ) AS raw_selected;
                v_has_more := COALESCE(pg_catalog.cardinality(v_raw_ids), 0) > v_limit;
                v_page_ids := CASE WHEN v_has_more THEN v_raw_ids[1:v_limit] ELSE v_raw_ids END;
                WITH selected AS MATERIALIZED (
                    SELECT account.id, account.created_at, account.role, account.is_active
                    FROM public.users AS account
                    WHERE account.id = ANY(v_page_ids)
                ), blocked AS MATERIALIZED (
                    SELECT blocked.user_id
                    FROM yoao_workspace_v1.identity_directory_lifecycle_blocked(
                        v_actor_id,
                        COALESCE(
                            (SELECT pg_catalog.array_agg(selected.id ORDER BY selected.id)
                             FROM selected),
                            ARRAY[]::uuid[]
                        )
                    ) AS blocked(user_id)
                    WHERE v_principal_role = 'project_admin'
                ), items AS (
                    SELECT COALESCE(
                        pg_catalog.jsonb_agg(
                            yoao_identity_directory_v1._directory_user(selected.id)
                            || pg_catalog.jsonb_build_object(
                                'is_managed', CASE WHEN v_principal_role = 'super_admin'
                                    THEN true
                                    ELSE selected.id = v_actor_id
                                        OR EXISTS (
                                            SELECT 1
                                            FROM yoao_workspace_v1.identity_directory_owned_member_ids(
                                                v_actor_id
                                            ) AS owned_member(user_id)
                                            WHERE owned_member.user_id = selected.id
                                        )
                                        OR (selected.is_active AND selected.role = 'employee')
                                END,
                                'is_lifecycle_managed', CASE WHEN v_principal_role = 'super_admin'
                                    THEN true
                                    ELSE (
                                        selected.id = v_actor_id
                                        OR EXISTS (
                                            SELECT 1
                                            FROM yoao_workspace_v1.identity_directory_owned_member_ids(
                                                v_actor_id
                                            ) AS owned_member(user_id)
                                            WHERE owned_member.user_id = selected.id
                                        )
                                        OR (selected.is_active AND selected.role = 'employee')
                                    ) AND NOT EXISTS (
                                        SELECT 1 FROM blocked
                                        WHERE blocked.user_id = selected.id
                                    )
                                END
                            ) ORDER BY selected.created_at DESC, selected.id DESC
                        ), '[]'::jsonb
                    ) AS value
                    FROM selected
                )
                SELECT pg_catalog.jsonb_build_object(
                    'items', items.value,
                    'has_more', v_has_more,
                    'total', v_total
                ) INTO v_data
                FROM items;
            WHEN 'user_stats' THEN
                WITH snapshot AS MATERIALIZED (
                    SELECT pg_catalog.statement_timestamp() AS observed_at
                ), scope AS MATERIALIZED (
                    SELECT DISTINCT id
                    FROM yoao_identity_directory_v1._scope_user_ids(
                        v_actor_id, v_principal_role, v_operation, v_payload, true
                    ) AS scoped(id)
                )
                SELECT pg_catalog.jsonb_build_object(
                    'total', pg_catalog.count(*)::bigint,
                    'online', pg_catalog.count(*) FILTER (
                        WHERE presence.status = 'online'
                    )::bigint,
                    'weekly_active', pg_catalog.count(*) FILTER (
                        WHERE presence.last_seen_at >=
                            snapshot.observed_at - INTERVAL '7 days'
                    )::bigint
                ) INTO v_data
                FROM public.users AS account
                JOIN public.identity_account_presence AS presence ON presence.user_id = account.id
                JOIN scope ON scope.id = account.id
                CROSS JOIN snapshot;
            ELSE
                RETURN yoao_identity_directory_v1._failure('invalid_request', 400, NULL);
        END CASE;
        RETURN pg_catalog.jsonb_build_object(
            'schema', 'aap-identity-directory-native/v1',
            'ok', true,
            'operation', v_operation,
            'operation_id', v_operation_id,
            'principal', v_principal,
            'data', v_data,
            'replayed', false
        );
    END IF;

    IF NOT pg_catalog.pg_try_advisory_xact_lock(
        pg_catalog.hashtextextended(
            'aap-identity-directory-export/v1:' || v_operation_id::text, 0
        )
    ) THEN
        RETURN yoao_identity_directory_v1._failure('current_scope_busy', 409, NULL);
    END IF;
    SELECT receipt.operation, receipt.actor_id, receipt.request_fingerprint,
           receipt.derivation_id, receipt.result, receipt.audit_id
    INTO v_receipt
    FROM public.identity_directory_export_receipts AS receipt
    WHERE receipt.operation_id = v_operation_id;
    IF FOUND THEN
        IF v_receipt.operation IS DISTINCT FROM 'export_users'
           OR v_receipt.actor_id IS DISTINCT FROM v_actor_id
           OR v_receipt.request_fingerprint IS DISTINCT FROM v_fingerprint
           OR v_receipt.derivation_id IS DISTINCT FROM v_derivation_id THEN
            RETURN yoao_identity_directory_v1._failure('operation_conflict', 409, NULL);
        END IF;
        WITH visible AS MATERIALIZED (
            SELECT id
            FROM yoao_identity_directory_v1._scope_user_ids(
                v_actor_id, v_principal_role, 'export_users', v_payload, false
            ) AS scoped(id)
        )
        SELECT EXISTS (
            SELECT 1
            FROM pg_catalog.jsonb_array_elements(v_receipt.result->'users') AS item(value)
            WHERE NOT EXISTS (
                SELECT 1 FROM visible
                WHERE visible.id = (item.value->>'id')::uuid
            )
        ) INTO v_scope_lost;
        IF v_scope_lost THEN
            RETURN yoao_identity_directory_v1._failure('operation_conflict', 409, NULL);
        END IF;
        v_data := v_receipt.result;
        v_replayed := true;
    ELSE
        WITH selected AS MATERIALIZED (
            SELECT account.id, account.email, account.name, account.role,
                   account.group_name, account.group_id, presence.status, account.created_at
            FROM public.users AS account
            JOIN public.identity_account_presence AS presence ON presence.user_id = account.id
            WHERE account.id IN (
                SELECT yoao_identity_directory_v1._scope_user_ids(
                    v_actor_id, v_principal_role, 'export_users', v_payload, true
                )
            )
        )
        SELECT pg_catalog.jsonb_build_object(
            'users', COALESCE(
                pg_catalog.jsonb_agg(
                    pg_catalog.jsonb_build_object(
                        'id', selected.id,
                        'email', selected.email,
                        'name', selected.name,
                        'role', selected.role,
                        'group_name', selected.group_name,
                        'group_id', selected.group_id,
                        'status', selected.status,
                        'created_at', selected.created_at
                    ) ORDER BY selected.created_at DESC, selected.id DESC
                ), '[]'::jsonb
            ),
            'exported_by', v_principal->'email',
            'exported_at', pg_catalog.statement_timestamp(),
            'request_id', v_context->'request_id'
        ) INTO v_data
        FROM selected;
        v_count := pg_catalog.jsonb_array_length(v_data->'users');
        v_detail := pg_catalog.jsonb_build_object(
            'format', v_payload->'format',
            'count', v_count,
            'actor_email', v_principal->'email',
            'ip', v_context->'ip',
            'request_id', v_context->'request_id'
        );
        v_audit_id := yoao_audit_v1.record_identity_directory_export(
            pg_catalog.jsonb_build_object(
                'actor_id', v_actor_id,
                'email', v_principal->'email',
                'role', v_principal->'role'
            ),
            v_context,
            v_detail
        );
        INSERT INTO public.identity_directory_export_receipts (
            operation_id, actor_id, operation, request_fingerprint, derivation_id,
            result, audit_id
        ) VALUES (
            v_operation_id, v_actor_id, 'export_users', v_fingerprint,
            v_derivation_id, v_data, v_audit_id
        );
    END IF;
    RETURN pg_catalog.jsonb_build_object(
        'schema', 'aap-identity-directory-native/v1',
        'ok', true,
        'operation', v_operation,
        'operation_id', v_operation_id,
        'principal', v_principal,
        'data', v_data,
        'replayed', v_replayed
    );
EXCEPTION
    WHEN lock_not_available OR serialization_failure OR deadlock_detected THEN
        RETURN yoao_identity_directory_v1._failure('current_scope_busy', 409, NULL);
    WHEN OTHERS THEN
        RETURN yoao_identity_directory_v1._failure('unavailable', 503, NULL);
END;
$function$;
-- aap-statement-break
CREATE OR REPLACE FUNCTION yoao_identity_groups_v1.execute_group_command(p_command jsonb)
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'pg_catalog', 'pg_temp'
 SET "TimeZone" TO 'UTC'
AS $function$
DECLARE
    v_count integer;
    v_operation text;
    v_operation_id uuid;
    v_actor_id uuid;
    v_actor jsonb;
    v_actor_fence jsonb;
    v_principal jsonb;
    v_expected_key_hash text;
    v_fingerprint text;
    v_derivation_id text;
    v_context jsonb;
    v_payload jsonb;
    v_payload_count integer;
    v_group_id uuid;
    v_user_id uuid;
    v_old_name text;
    v_new_name text;
    v_description text;
    v_name_present boolean;
    v_description_present boolean;
    v_group_changed boolean := false;
    v_group_row public.groups%ROWTYPE;
    v_target record;
    v_actor_role text;
    v_scope uuid[];
    v_ids uuid[];
    v_items jsonb;
    v_item jsonb;
    v_item_error text;
    v_result jsonb;
    v_data jsonb;
    v_event_detail jsonb;
    v_has_receipt boolean := false;
    v_receipt public.identity_group_operation_receipts%ROWTYPE;
    v_limit integer;
    v_include_total boolean;
    v_after_name text;
    v_after_id uuid;
    v_has_more boolean;
    v_raw_ids uuid[];
    v_page_ids uuid[];
    v_search text;
    v_total bigint;
    v_succeeded integer := 0;
    v_failed integer := 0;
    v_in_scope boolean;
    v_is_write boolean;
    v_missing_group boolean := false;
    v_old_group_id uuid;
    v_old_group_name text;
    v_new_group_name text;
    v_audit_actor jsonb;
    v_allowed uuid[];
    v_index integer;
BEGIN
    IF pg_catalog.jsonb_typeof(p_command) IS DISTINCT FROM 'object' THEN
        RETURN yoao_identity_groups_v1._failure('invalid_request');
    END IF;
    SELECT pg_catalog.count(*)::integer INTO v_count
    FROM pg_catalog.jsonb_object_keys(p_command);
    IF v_count <> 9 OR NOT (p_command ?& ARRAY[
        'schema', 'operation', 'operation_id', 'actor', 'expected_key_hash',
        'request_fingerprint', 'derivation_id', 'audit_context', 'payload'
    ]) OR EXISTS (
        SELECT 1 FROM pg_catalog.jsonb_object_keys(p_command) AS field(name)
        WHERE field.name NOT IN (
            'schema', 'operation', 'operation_id', 'actor', 'expected_key_hash',
            'request_fingerprint', 'derivation_id', 'audit_context', 'payload'
        )
    ) OR pg_catalog.jsonb_typeof(p_command->'schema') IS DISTINCT FROM 'string'
      OR p_command->>'schema' IS DISTINCT FROM 'aap-identity-groups-native/v1'
      OR pg_catalog.jsonb_typeof(p_command->'operation') IS DISTINCT FROM 'string'
      OR p_command->>'operation' NOT IN (
          'list_groups', 'query_groups', 'create_group', 'update_group',
          'delete_group', 'preview_group_assignments', 'apply_group_assignments',
          'assign_user_group'
      )
      OR pg_catalog.jsonb_typeof(p_command->'operation_id') IS DISTINCT FROM 'string'
      OR (p_command->>'operation_id') !~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'
      OR pg_catalog.jsonb_typeof(p_command->'expected_key_hash') NOT IN ('null', 'string')
      OR pg_catalog.jsonb_typeof(p_command->'request_fingerprint') IS DISTINCT FROM 'string'
      OR (p_command->>'request_fingerprint') !~ '^[0-9a-f]{64}$'
      OR pg_catalog.jsonb_typeof(p_command->'derivation_id') IS DISTINCT FROM 'string'
      OR (p_command->>'derivation_id') !~ '^[0-9a-f]{64}$'
      OR pg_catalog.jsonb_typeof(p_command->'audit_context') IS DISTINCT FROM 'object'
      OR pg_catalog.jsonb_typeof(p_command->'payload') IS DISTINCT FROM 'object' THEN
        RETURN yoao_identity_groups_v1._failure('invalid_request');
    END IF;
    BEGIN
        v_operation_id := (p_command->>'operation_id')::uuid;
    EXCEPTION WHEN invalid_text_representation THEN
        RETURN yoao_identity_groups_v1._failure('invalid_request');
    END;
    v_operation := p_command->>'operation';
    v_actor := p_command->'actor';
    v_expected_key_hash := CASE
        WHEN pg_catalog.jsonb_typeof(p_command->'expected_key_hash') = 'null' THEN NULL
        ELSE p_command->>'expected_key_hash'
    END;
    v_fingerprint := p_command->>'request_fingerprint';
    v_derivation_id := p_command->>'derivation_id';
    v_context := p_command->'audit_context';
    v_payload := p_command->'payload';
    IF NOT yoao_audit_v1.valid_request_context(v_context) THEN
        RETURN yoao_identity_groups_v1._failure('invalid_request');
    END IF;
    IF pg_catalog.jsonb_typeof(v_actor) IS DISTINCT FROM 'object'
       OR pg_catalog.jsonb_typeof(v_actor->'actor_id') IS DISTINCT FROM 'string'
       OR (v_actor->>'actor_id') !~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$' THEN
        RETURN yoao_identity_groups_v1._failure('invalid_request');
    END IF;
    BEGIN
        v_actor_id := (v_actor->>'actor_id')::uuid;
    EXCEPTION WHEN invalid_text_representation THEN
        RETURN yoao_identity_groups_v1._failure('invalid_request');
    END;
    v_is_write := v_operation IN (
        'create_group', 'update_group', 'delete_group',
        'assign_user_group', 'apply_group_assignments'
    );

    -- Validate the exact operation payload before acquiring any row locks.
    SELECT pg_catalog.count(*)::integer INTO v_payload_count
    FROM pg_catalog.jsonb_object_keys(v_payload);
    IF v_operation = 'list_groups' THEN
        IF v_payload_count <> 0 THEN RETURN yoao_identity_groups_v1._failure('invalid_request'); END IF;
    ELSIF v_operation = 'query_groups' THEN
        IF v_payload_count <> 4
           OR NOT (v_payload ?& ARRAY['limit', 'after', 'include_total', 'search'])
           OR EXISTS (
               SELECT 1 FROM pg_catalog.jsonb_object_keys(v_payload) AS field(name)
               WHERE field.name NOT IN ('limit', 'after', 'include_total', 'search')
           )
           OR pg_catalog.jsonb_typeof(v_payload->'limit') IS DISTINCT FROM 'number'
           OR (v_payload->>'limit') !~ '^[1-9][0-9]*$'
           OR pg_catalog.jsonb_typeof(v_payload->'include_total') IS DISTINCT FROM 'boolean'
           OR pg_catalog.jsonb_typeof(v_payload->'after') NOT IN ('null', 'object')
           OR pg_catalog.jsonb_typeof(v_payload->'search') NOT IN ('null', 'string') THEN
            RETURN yoao_identity_groups_v1._failure('invalid_request');
        END IF;
        BEGIN
            v_limit := (v_payload->>'limit')::integer;
        EXCEPTION WHEN numeric_value_out_of_range THEN
            RETURN yoao_identity_groups_v1._failure('invalid_request');
        END;
        IF v_limit NOT BETWEEN 1 AND 500 THEN
            RETURN yoao_identity_groups_v1._failure('invalid_request');
        END IF;
        v_include_total := (v_payload->>'include_total')::boolean;
        v_after_name := NULL;
        v_after_id := NULL;
        IF pg_catalog.jsonb_typeof(v_payload->'after') = 'object' THEN
            IF (SELECT pg_catalog.count(*)::integer
                FROM pg_catalog.jsonb_object_keys(v_payload->'after')) <> 2
               OR NOT ((v_payload->'after') ?& ARRAY['name', 'id'])
               OR pg_catalog.jsonb_typeof(v_payload#>'{after,name}') IS DISTINCT FROM 'string'
               OR pg_catalog.char_length(v_payload#>>'{after,name}') NOT BETWEEN 1 AND 100
               OR pg_catalog.jsonb_typeof(v_payload#>'{after,id}') IS DISTINCT FROM 'string'
               OR (v_payload#>>'{after,id}') !~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$' THEN
                RETURN yoao_identity_groups_v1._failure('invalid_request');
            END IF;
            v_after_name := v_payload#>>'{after,name}';
            v_after_id := (v_payload#>>'{after,id}')::uuid;
        END IF;
        v_search := CASE
            WHEN pg_catalog.jsonb_typeof(v_payload->'search') = 'null' THEN NULL
            ELSE yoao_identity_groups_v1._strip_unicode_space(v_payload->>'search')
        END;
    ELSIF v_operation = 'create_group' THEN
        IF v_payload_count NOT BETWEEN 2 AND 3 OR NOT (v_payload ? 'name')
           OR EXISTS (
               SELECT 1 FROM pg_catalog.jsonb_object_keys(v_payload) AS field(name)
               WHERE field.name NOT IN ('name', 'description')
           ) OR pg_catalog.jsonb_typeof(v_payload->'name') IS DISTINCT FROM 'string'
           OR pg_catalog.char_length(v_payload->>'name') NOT BETWEEN 1 AND 100
           OR (v_payload ? 'description' AND (
               pg_catalog.jsonb_typeof(v_payload->'description') NOT IN ('null', 'string')
               OR (pg_catalog.jsonb_typeof(v_payload->'description') = 'string'
                   AND pg_catalog.char_length(v_payload->>'description') > 500)
           )) THEN
            RETURN yoao_identity_groups_v1._failure('invalid_request');
        END IF;
        v_new_name := yoao_identity_groups_v1._strip_unicode_space(v_payload->>'name');
        v_description_present := v_payload ? 'description'
            AND pg_catalog.jsonb_typeof(v_payload->'description') = 'string';
        v_description := CASE WHEN v_description_present
            THEN NULLIF(v_payload->>'description', '') ELSE NULL END;
    ELSIF v_operation IN ('update_group', 'delete_group') THEN
        IF pg_catalog.jsonb_typeof(v_payload->'group_id') IS DISTINCT FROM 'string'
           OR (v_payload->>'group_id') !~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$' THEN
            RETURN yoao_identity_groups_v1._failure('invalid_request');
        END IF;
        IF v_operation = 'delete_group' THEN
            IF v_payload_count <> 1 OR NOT (v_payload ? 'group_id') THEN
                RETURN yoao_identity_groups_v1._failure('invalid_request');
            END IF;
        ELSE
            IF v_payload_count NOT BETWEEN 1 AND 3 OR EXISTS (
                SELECT 1 FROM pg_catalog.jsonb_object_keys(v_payload) AS field(name)
                WHERE field.name NOT IN ('group_id', 'name', 'description')
            ) OR (v_payload ? 'name' AND (
                pg_catalog.jsonb_typeof(v_payload->'name') NOT IN ('null', 'string')
                OR (pg_catalog.jsonb_typeof(v_payload->'name') = 'string'
                    AND pg_catalog.char_length(v_payload->>'name') NOT BETWEEN 1 AND 100)
            )) OR (v_payload ? 'description' AND (
                pg_catalog.jsonb_typeof(v_payload->'description') NOT IN ('null', 'string')
                OR (pg_catalog.jsonb_typeof(v_payload->'description') = 'string'
                    AND pg_catalog.char_length(v_payload->>'description') > 500)
            )) THEN
                RETURN yoao_identity_groups_v1._failure('invalid_request');
            END IF;
            v_name_present := v_payload ? 'name'
                AND pg_catalog.jsonb_typeof(v_payload->'name') = 'string';
            v_description_present := v_payload ? 'description'
                AND pg_catalog.jsonb_typeof(v_payload->'description') = 'string';
            IF v_name_present THEN
                v_new_name := yoao_identity_groups_v1._strip_unicode_space(v_payload->>'name');
            END IF;
            IF v_description_present THEN
                v_description := NULLIF(v_payload->>'description', '');
            END IF;
        END IF;
        BEGIN
            v_group_id := (v_payload->>'group_id')::uuid;
        EXCEPTION WHEN invalid_text_representation THEN
            RETURN yoao_identity_groups_v1._failure('invalid_request');
        END;
    ELSIF v_operation = 'assign_user_group' THEN
        IF v_payload_count <> 2 OR NOT (v_payload ?& ARRAY['user_id', 'group_id'])
           OR pg_catalog.jsonb_typeof(v_payload->'user_id') IS DISTINCT FROM 'string'
           OR (v_payload->>'user_id') !~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'
           OR pg_catalog.jsonb_typeof(v_payload->'group_id') NOT IN ('null', 'string')
           OR (pg_catalog.jsonb_typeof(v_payload->'group_id') = 'string'
               AND (v_payload->>'group_id') !~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$') THEN
            RETURN yoao_identity_groups_v1._failure('invalid_request');
        END IF;
        BEGIN
            v_user_id := (v_payload->>'user_id')::uuid;
            v_group_id := CASE WHEN pg_catalog.jsonb_typeof(v_payload->'group_id') = 'null'
                THEN NULL ELSE (v_payload->>'group_id')::uuid END;
        EXCEPTION WHEN invalid_text_representation THEN
            RETURN yoao_identity_groups_v1._failure('invalid_request');
        END;
    ELSIF v_operation IN ('preview_group_assignments', 'apply_group_assignments') THEN
        IF v_payload_count <> 2 OR NOT (v_payload ?& ARRAY['user_ids', 'group_id'])
           OR pg_catalog.jsonb_typeof(v_payload->'user_ids') IS DISTINCT FROM 'array'
           OR pg_catalog.jsonb_array_length(v_payload->'user_ids') NOT BETWEEN 1 AND 500
           OR pg_catalog.jsonb_typeof(v_payload->'group_id') NOT IN ('null', 'string')
           OR (pg_catalog.jsonb_typeof(v_payload->'group_id') = 'string'
               AND (v_payload->>'group_id') !~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$')
           OR EXISTS (
               SELECT 1 FROM pg_catalog.jsonb_array_elements(v_payload->'user_ids') AS item(value)
               WHERE pg_catalog.jsonb_typeof(item.value) IS DISTINCT FROM 'string'
                  OR item.value #>> '{}' !~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'
           ) THEN
            RETURN yoao_identity_groups_v1._failure('invalid_request');
        END IF;
        BEGIN
            SELECT pg_catalog.array_agg((item.value #>> '{}')::uuid ORDER BY item.ordinality)
            INTO v_ids
            FROM pg_catalog.jsonb_array_elements(v_payload->'user_ids')
                 WITH ORDINALITY AS item(value, ordinality);
            v_group_id := CASE WHEN pg_catalog.jsonb_typeof(v_payload->'group_id') = 'null'
                THEN NULL ELSE (v_payload->>'group_id')::uuid END;
        EXCEPTION WHEN invalid_text_representation THEN
            RETURN yoao_identity_groups_v1._failure('invalid_request');
        END;
    END IF;

    IF v_is_write THEN
        IF NOT pg_catalog.pg_try_advisory_xact_lock(
            pg_catalog.hashtextextended('aap-identity-group-operation:' || v_operation_id::text, 0)
        ) THEN
            RETURN yoao_identity_groups_v1._failure('group_busy');
        END IF;
        SELECT * INTO v_receipt
        FROM public.identity_group_operation_receipts AS receipt
        WHERE receipt.operation_id = v_operation_id;
        v_has_receipt := FOUND;
    END IF;

    -- Replays authenticate before returning retained data. The receipt itself
    -- is checked before group locks so deletion can be replayed after the row is gone.
    IF v_has_receipt THEN
        v_actor_fence := yoao_identity_groups_v1._group_actor(v_actor, v_expected_key_hash);
        IF v_actor_fence->'ok' IS DISTINCT FROM 'true'::jsonb THEN
            RETURN v_actor_fence;
        END IF;
        v_principal := v_actor_fence->'data';
        v_actor_role := v_principal->>'role';
        IF v_actor_role NOT IN ('super_admin', 'project_admin') THEN
            RETURN yoao_identity_groups_v1._failure(
                'policy_rejected', 403::smallint, pg_catalog.to_jsonb('当前账号已无管理权限'::text)
            );
        END IF;
        IF v_receipt.actor_id IS DISTINCT FROM v_actor_id
           OR v_receipt.operation IS DISTINCT FROM v_operation
           OR v_receipt.request_fingerprint IS DISTINCT FROM v_fingerprint
           OR v_receipt.derivation_id IS DISTINCT FROM v_derivation_id THEN
            RETURN yoao_identity_groups_v1._failure('operation_conflict');
        END IF;
        IF v_operation = 'assign_user_group' THEN
            BEGIN
                SELECT account.id, account.email, account.is_active, account.role,
                       account.group_id, account.group_name
                INTO v_target FROM public.users AS account
                WHERE account.id = v_user_id AND account.is_active
                FOR NO KEY UPDATE NOWAIT;
            EXCEPTION WHEN lock_not_available OR serialization_failure OR deadlock_detected THEN
                RETURN yoao_identity_groups_v1._failure('account_busy');
            END;
            IF NOT FOUND THEN RETURN yoao_identity_groups_v1._failure('target_not_found'); END IF;
            BEGIN
                v_scope := yoao_identity_groups_v1._group_scope(v_actor_id, ARRAY[v_user_id], true);
            EXCEPTION WHEN lock_not_available OR serialization_failure OR deadlock_detected THEN
                RETURN yoao_identity_groups_v1._failure('group_busy');
            END;
            IF NOT (v_user_id = ANY(v_scope)) THEN
                RETURN yoao_identity_groups_v1._failure('target_not_found');
            END IF;
        END IF;
        RETURN pg_catalog.jsonb_build_object(
            'schema', 'aap-identity-groups-native/v1', 'ok', true,
            'operation', v_operation, 'operation_id', v_operation_id,
            'principal', v_principal, 'data', v_receipt.result
        );
    END IF;

    -- Mutation lock order is requested Group, actor, then target User rows.
    IF v_operation IN ('update_group', 'delete_group') THEN
        BEGIN
            SELECT * INTO v_group_row FROM public.groups AS group_row
            WHERE group_row.id = v_group_id FOR UPDATE NOWAIT;
        EXCEPTION WHEN lock_not_available OR serialization_failure OR deadlock_detected THEN
            RETURN yoao_identity_groups_v1._failure('group_busy');
        END;
        IF NOT FOUND THEN RETURN yoao_identity_groups_v1._failure('group_not_found'); END IF;
    ELSIF v_operation IN ('assign_user_group', 'apply_group_assignments')
       AND v_group_id IS NOT NULL THEN
        BEGIN
            SELECT * INTO v_group_row FROM public.groups AS group_row
            WHERE group_row.id = v_group_id FOR SHARE NOWAIT;
        EXCEPTION WHEN lock_not_available OR serialization_failure OR deadlock_detected THEN
            RETURN yoao_identity_groups_v1._failure('group_busy');
        END;
        IF NOT FOUND THEN RETURN yoao_identity_groups_v1._failure('group_not_found'); END IF;
    ELSIF v_operation = 'preview_group_assignments' AND v_group_id IS NOT NULL THEN
        SELECT * INTO v_group_row FROM public.groups AS group_row
        WHERE group_row.id = v_group_id;
        v_missing_group := NOT FOUND;
    END IF;

    v_actor_fence := yoao_identity_groups_v1._group_actor(v_actor, v_expected_key_hash);
    IF v_actor_fence->'ok' IS DISTINCT FROM 'true'::jsonb THEN
        RETURN v_actor_fence;
    END IF;
    v_principal := v_actor_fence->'data';
    v_actor_role := v_principal->>'role';
    IF v_actor_role NOT IN ('super_admin', 'project_admin') THEN
        RETURN yoao_identity_groups_v1._failure(
            'policy_rejected', 403::smallint, pg_catalog.to_jsonb('当前账号已无管理权限'::text)
        );
    END IF;
    v_audit_actor := pg_catalog.jsonb_build_object(
        'actor_id', v_principal->'actor_id', 'email', v_principal->'email',
        'role', v_principal->'role'
    );

    IF v_operation = 'list_groups' THEN
        SELECT COALESCE(pg_catalog.jsonb_agg(
            yoao_identity_groups_v1._group_record(group_row.id)
            ORDER BY group_row.name, group_row.id
        ), '[]'::jsonb)
        INTO v_data FROM public.groups AS group_row;
        v_result := pg_catalog.jsonb_build_object('items', v_data);
    ELSIF v_operation = 'query_groups' THEN
        IF v_include_total THEN
            SELECT pg_catalog.count(*) INTO v_total
            FROM public.groups AS group_row
            WHERE v_search IS NULL OR group_row.name ILIKE ('%' || v_search || '%')
               OR COALESCE(group_row.description, '') ILIKE ('%' || v_search || '%');
        ELSE
            v_total := NULL;
        END IF;
        SELECT COALESCE(
            pg_catalog.array_agg(page_row.id ORDER BY page_row.name, page_row.id),
            ARRAY[]::uuid[]
        ) INTO v_raw_ids
        FROM (
            SELECT group_row.id, group_row.name
            FROM public.groups AS group_row
            WHERE (v_search IS NULL OR group_row.name ILIKE ('%' || v_search || '%')
                   OR COALESCE(group_row.description, '') ILIKE ('%' || v_search || '%'))
              AND (v_after_name IS NULL OR (group_row.name, group_row.id) > (v_after_name, v_after_id))
            ORDER BY group_row.name, group_row.id
            LIMIT v_limit + 1
        ) AS page_row;
        v_has_more := COALESCE(pg_catalog.cardinality(v_raw_ids), 0) > v_limit;
        v_page_ids := CASE WHEN v_has_more THEN v_raw_ids[1:v_limit] ELSE v_raw_ids END;
        SELECT COALESCE(pg_catalog.jsonb_agg(
            yoao_identity_groups_v1._group_record(group_row.id)
            ORDER BY group_row.name, group_row.id
        ), '[]'::jsonb)
        INTO v_items
        FROM public.groups AS group_row
        WHERE group_row.id = ANY(v_page_ids);
        v_result := pg_catalog.jsonb_build_object(
            'items', COALESCE(v_items, '[]'::jsonb),
            'has_more', v_has_more,
            'total', v_total
        );
    ELSIF v_operation = 'create_group' THEN
        IF v_new_name = '' THEN
            RETURN yoao_identity_groups_v1._failure(
                'policy_rejected', 400::smallint, pg_catalog.to_jsonb('名称不能为空'::text)
            );
        END IF;
        IF EXISTS (SELECT 1 FROM public.groups WHERE name = v_new_name) THEN
            RETURN yoao_identity_groups_v1._failure(
                'policy_rejected', 409::smallint,
                pg_catalog.to_jsonb(('已存在同名数据组: ' || v_new_name)::text)
            );
        END IF;
        BEGIN
            INSERT INTO public.groups (id, name, description)
            VALUES (v_operation_id, v_new_name, v_description);
        EXCEPTION WHEN unique_violation THEN
            RETURN yoao_identity_groups_v1._failure(
                'policy_rejected', 409::smallint,
                pg_catalog.to_jsonb(('已存在同名数据组: ' || v_new_name)::text)
            );
        END;
        PERFORM yoao_audit_v1.record_identity_group_event(
            'group.create', v_audit_actor, v_context,
            pg_catalog.jsonb_build_object(
                'target_type', 'group', 'target_id', v_operation_id,
                'detail', pg_catalog.jsonb_build_object('name', v_new_name)
            )
        );
        v_result := pg_catalog.jsonb_build_object(
            'group', yoao_identity_groups_v1._group_record(v_operation_id)
        );
    ELSIF v_operation = 'update_group' THEN
        IF v_name_present AND v_new_name = '' THEN
            RETURN yoao_identity_groups_v1._failure(
                'policy_rejected', 400::smallint, pg_catalog.to_jsonb('名称不能为空'::text)
            );
        END IF;
        v_old_name := v_group_row.name;
        IF v_name_present AND v_new_name IS DISTINCT FROM v_old_name
           AND EXISTS (
               SELECT 1 FROM public.groups AS other
               WHERE other.name = v_new_name AND other.id <> v_group_id
           ) THEN
            RETURN yoao_identity_groups_v1._failure(
                'policy_rejected', 409::smallint,
                pg_catalog.to_jsonb(('已存在同名数据组: ' || (v_payload->>'name'))::text)
            );
        END IF;
        IF v_name_present AND v_new_name IS DISTINCT FROM v_old_name THEN
            v_group_changed := true;
            BEGIN
                PERFORM account.id FROM public.users AS account
                WHERE account.group_id = v_group_id
                ORDER BY account.id FOR NO KEY UPDATE NOWAIT;
            EXCEPTION WHEN lock_not_available OR serialization_failure OR deadlock_detected THEN
                RETURN yoao_identity_groups_v1._failure('group_busy');
            END;
            BEGIN
                UPDATE public.groups SET name = v_new_name WHERE id = v_group_id;
                UPDATE public.users SET group_name = v_new_name WHERE group_id = v_group_id;
            EXCEPTION WHEN unique_violation THEN
                RETURN yoao_identity_groups_v1._failure(
                    'policy_rejected', 409::smallint,
                    pg_catalog.to_jsonb(('已存在同名数据组: ' || (v_payload->>'name'))::text)
                );
            END;
            v_group_row.name := v_new_name;
        END IF;
        IF v_description_present THEN
            v_group_changed := true;
            UPDATE public.groups SET description = v_description WHERE id = v_group_id;
            v_group_row.description := v_description;
        END IF;
        IF v_group_changed THEN
            v_event_detail := pg_catalog.jsonb_build_object(
                'name', CASE WHEN v_name_present AND v_new_name IS DISTINCT FROM v_old_name
                    THEN v_old_name || pg_catalog.chr(8594) || v_new_name
                    ELSE v_group_row.name END
            );
            IF v_description_present THEN
                v_event_detail := v_event_detail || pg_catalog.jsonb_build_object(
                    'description', 'updated'
                );
            END IF;
            PERFORM yoao_audit_v1.record_identity_group_event(
                'group.update', v_audit_actor, v_context,
                pg_catalog.jsonb_build_object(
                    'target_type', 'group', 'target_id', v_group_id,
                    'detail', v_event_detail
                )
            );
        END IF;
        v_result := pg_catalog.jsonb_build_object(
            'group', yoao_identity_groups_v1._group_record(v_group_id)
        );
    ELSIF v_operation = 'delete_group' THEN
        v_old_name := v_group_row.name;
        BEGIN
            PERFORM account.id FROM public.users AS account
            WHERE account.group_id = v_group_id
            ORDER BY account.id FOR NO KEY UPDATE NOWAIT;
        EXCEPTION WHEN lock_not_available OR serialization_failure OR deadlock_detected THEN
            RETURN yoao_identity_groups_v1._failure('group_busy');
        END;
        PERFORM yoao_audit_v1.record_identity_group_event(
            'group.delete', v_audit_actor, v_context,
            pg_catalog.jsonb_build_object(
                'target_type', 'group', 'target_id', v_group_id,
                'detail', pg_catalog.jsonb_build_object('name', v_old_name)
            )
        );
        UPDATE public.users SET group_id = NULL, group_name = NULL
        WHERE group_id = v_group_id;
        DELETE FROM public.groups WHERE id = v_group_id;
        v_result := pg_catalog.jsonb_build_object('group_id', v_group_id, 'deleted', true);
    ELSIF v_operation = 'assign_user_group' THEN
        BEGIN
            SELECT account.id, account.email, account.is_active, account.role,
                   account.group_id, account.group_name
            INTO v_target FROM public.users AS account
            WHERE account.id = v_user_id
            FOR NO KEY UPDATE NOWAIT;
        EXCEPTION WHEN lock_not_available OR serialization_failure OR deadlock_detected THEN
            RETURN yoao_identity_groups_v1._failure('account_busy');
        END;
        IF NOT FOUND OR NOT v_target.is_active THEN
            RETURN yoao_identity_groups_v1._failure('target_not_found');
        END IF;
        BEGIN
            v_scope := yoao_identity_groups_v1._group_scope(v_actor_id, ARRAY[v_user_id], true);
        EXCEPTION WHEN lock_not_available OR serialization_failure OR deadlock_detected THEN
            RETURN yoao_identity_groups_v1._failure('group_busy');
        END;
        IF NOT (v_user_id = ANY(v_scope)) THEN
            RETURN yoao_identity_groups_v1._failure('target_not_found');
        END IF;
        v_old_group_id := v_target.group_id;
        v_old_group_name := v_target.group_name;
        v_new_group_name := CASE WHEN v_group_id IS NULL THEN NULL ELSE v_group_row.name END;
        UPDATE public.users
        SET group_id = v_group_id, group_name = v_new_group_name
        WHERE id = v_user_id;
        PERFORM yoao_audit_v1.record_identity_group_event(
            'user.group_change', v_audit_actor, v_context,
            pg_catalog.jsonb_build_object(
                'target_type', 'user', 'target_id', v_user_id,
                'detail', pg_catalog.jsonb_build_object(
                    'email', v_target.email,
                    'old_group_id', v_old_group_id,
                    'old_group_name', v_old_group_name,
                    'new_group_id', v_group_id,
                    'new_group_name', v_new_group_name
                )
            )
        );
        v_result := pg_catalog.jsonb_build_object(
            'account', yoao_identity_groups_v1._account_record(v_user_id)
        );
    ELSIF v_operation = 'preview_group_assignments' THEN
        BEGIN
            v_allowed := yoao_identity_groups_v1._group_scope(v_actor_id, v_ids, false);
        EXCEPTION WHEN lock_not_available OR serialization_failure OR deadlock_detected THEN
            RETURN yoao_identity_groups_v1._failure('group_busy');
        END;
        v_items := '[]'::jsonb;
        v_succeeded := 0;
        v_failed := 0;
        FOR v_index IN 1..pg_catalog.cardinality(v_ids) LOOP
            v_user_id := v_ids[v_index];
            SELECT account.id, account.email, account.name, account.is_active,
                   account.role, account.group_id, account.group_name
            INTO v_target FROM public.users AS account
            WHERE account.id = v_user_id;
            v_in_scope := FOUND AND v_user_id = ANY(v_allowed);
            IF NOT v_in_scope THEN
                v_item_error := '用户不存在或不在管理范围内';
                v_failed := v_failed + 1;
                v_item := pg_catalog.jsonb_build_object(
                    'user_id', v_user_id, 'email', NULL, 'name', NULL, 'ok', false,
                    'current_group_id', NULL, 'current_group_name', NULL,
                    'next_group_id', NULL, 'next_group_name', NULL, 'error', v_item_error
                );
            ELSIF v_missing_group THEN
                v_item_error := '数据组不存在';
                v_failed := v_failed + 1;
                v_item := pg_catalog.jsonb_build_object(
                    'user_id', v_user_id, 'email', v_target.email, 'name', v_target.name,
                    'ok', false, 'current_group_id', NULL,
                    'current_group_name', NULL,
                    'next_group_id', NULL, 'next_group_name', NULL, 'error', v_item_error
                );
            ELSE
                v_succeeded := v_succeeded + 1;
                v_item := pg_catalog.jsonb_build_object(
                    'user_id', v_user_id, 'email', v_target.email, 'name', v_target.name,
                    'ok', true, 'current_group_id', v_target.group_id,
                    'current_group_name', v_target.group_name,
                    'next_group_id', v_group_id,
                    'next_group_name', CASE WHEN v_group_id IS NULL THEN NULL ELSE v_group_row.name END,
                    'error', NULL
                );
            END IF;
            v_items := v_items || pg_catalog.jsonb_build_array(v_item);
        END LOOP;
        v_result := pg_catalog.jsonb_build_object(
            'group_id', v_group_id,
            'group_name', CASE WHEN v_missing_group OR v_succeeded = 0 THEN NULL
                WHEN v_group_id IS NULL THEN NULL ELSE v_group_row.name END,
            'items', v_items, 'applicable', v_succeeded, 'blocked', v_failed
        );
    ELSIF v_operation = 'apply_group_assignments' THEN
        v_items := '[]'::jsonb;
        v_succeeded := 0;
        v_failed := 0;
        FOR v_index IN 1..pg_catalog.cardinality(v_ids) LOOP
            v_user_id := v_ids[v_index];
            v_item_error := NULL;
            BEGIN
                SELECT account.id, account.email, account.is_active, account.role,
                       account.group_id, account.group_name
                INTO v_target FROM public.users AS account
                WHERE account.id = v_user_id
                FOR NO KEY UPDATE NOWAIT;
                IF NOT FOUND THEN
                    v_item_error := '用户不存在或不在管理范围内';
                ELSE
                    v_scope := yoao_identity_groups_v1._group_scope(
                        v_actor_id, ARRAY[v_user_id], true
                    );
                    IF NOT (v_user_id = ANY(v_scope)) THEN
                        v_item_error := '用户不存在或不在管理范围内';
                    ELSE
                        v_old_group_id := v_target.group_id;
                        v_old_group_name := v_target.group_name;
                        v_new_group_name := CASE WHEN v_group_id IS NULL
                            THEN NULL ELSE v_group_row.name END;
                        UPDATE public.users
                        SET group_id = v_group_id, group_name = v_new_group_name
                        WHERE id = v_user_id;
                        PERFORM yoao_audit_v1.record_identity_group_event(
                            'user.bulk_group_assign', v_audit_actor, v_context,
                            pg_catalog.jsonb_build_object(
                                'target_type', 'user', 'target_id', v_user_id,
                                'detail', pg_catalog.jsonb_build_object(
                                    'group_id', v_group_id, 'group_name', v_new_group_name
                                )
                            )
                        );
                        v_succeeded := v_succeeded + 1;
                    END IF;
                END IF;
            EXCEPTION WHEN lock_not_available OR serialization_failure OR deadlock_detected THEN
                v_item_error := '处理失败，请稍后重试';
            END;
            IF v_item_error IS NULL THEN
                v_item := pg_catalog.jsonb_build_object(
                    'user_id', v_user_id, 'ok', true, 'retryable', false, 'error', NULL
                );
            ELSE
                v_failed := v_failed + 1;
                v_item := pg_catalog.jsonb_build_object(
                    'user_id', v_user_id, 'ok', false, 'retryable', true,
                    'error', v_item_error
                );
            END IF;
            v_items := v_items || pg_catalog.jsonb_build_array(v_item);
        END LOOP;
        v_result := pg_catalog.jsonb_build_object(
            'items', v_items, 'succeeded', v_succeeded, 'failed', v_failed
        );
    END IF;

    IF v_is_write THEN
        INSERT INTO public.identity_group_operation_receipts (
            operation_id, actor_id, operation, request_fingerprint, derivation_id, result
        ) VALUES (
            v_operation_id, v_actor_id, v_operation, v_fingerprint, v_derivation_id, v_result
        ) ON CONFLICT (operation_id) DO NOTHING;
        IF NOT FOUND THEN
            RETURN yoao_identity_groups_v1._failure('operation_conflict');
        END IF;
    END IF;
    RETURN pg_catalog.jsonb_build_object(
        'schema', 'aap-identity-groups-native/v1', 'ok', true,
        'operation', v_operation, 'operation_id', v_operation_id,
        'principal', v_principal, 'data', v_result
    );
END;
$function$;
-- aap-statement-break
CREATE OR REPLACE FUNCTION yoao_identity_invitations_v1._empty_result()
 RETURNS jsonb
 LANGUAGE sql
 IMMUTABLE PARALLEL SAFE SECURITY DEFINER
 SET search_path TO 'pg_catalog', 'pg_temp'
AS $function$
    SELECT pg_catalog.jsonb_build_object(
        'invitation', NULL, 'invitations', NULL, 'items', NULL,
        'total', NULL, 'has_more', NULL,
        'stats', NULL, 'user', NULL, 'claims', NULL, 'acceptance', NULL,
        'email_verification_required', NULL, 'preview', NULL, 'succeeded', NULL,
        'failed', NULL, 'exported_by', NULL, 'exported_at', NULL,
        'invitation_id', NULL, 'email', NULL, 'mail_status', NULL,
        'mail_failure_code', NULL, 'frontend_base_url', NULL
    )
$function$;
-- aap-statement-break
CREATE OR REPLACE FUNCTION yoao_identity_invitations_v1._args_valid(p_operation text, p_args jsonb)
 RETURNS boolean
 LANGUAGE plpgsql
 IMMUTABLE PARALLEL SAFE SECURITY DEFINER
 SET search_path TO 'pg_catalog', 'pg_temp'
AS $function$
DECLARE
    v_count integer;
    v_item jsonb;
    v_index integer;
    v_seen integer[] := ARRAY[]::integer[];
BEGIN
    IF pg_catalog.jsonb_typeof(p_args) IS DISTINCT FROM 'object' THEN RETURN false; END IF;
    SELECT pg_catalog.count(*)::integer INTO v_count
    FROM pg_catalog.jsonb_object_keys(p_args);
    IF p_operation = 'create_invitation' THEN
        RETURN v_count = 5 AND p_args ?& ARRAY[
            'email','role','group_name','project_id','project_member_role'
        ] AND pg_catalog.jsonb_typeof(p_args->'email') = 'string'
          AND pg_catalog.char_length(p_args->>'email') BETWEEN 3 AND 255
          AND p_args->>'email' = pg_catalog.lower(yoao_identity_invitations_v1._strip_unicode_space(p_args->>'email'))
          AND pg_catalog.jsonb_typeof(p_args->'role') = 'string'
          AND pg_catalog.jsonb_typeof(p_args->'group_name') IN ('string','null')
          AND (pg_catalog.jsonb_typeof(p_args->'group_name') = 'null'
               OR (p_args->>'group_name' = yoao_identity_invitations_v1._strip_unicode_space(p_args->>'group_name')
                   AND pg_catalog.char_length(p_args->>'group_name') BETWEEN 1 AND 100))
          AND pg_catalog.jsonb_typeof(p_args->'project_id') IN ('string','null')
          AND (pg_catalog.jsonb_typeof(p_args->'project_id') = 'null'
               OR (p_args->>'project_id') ~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$')
          AND pg_catalog.jsonb_typeof(p_args->'project_member_role') IN ('string','null');
    ELSIF p_operation IN ('preview_invitation_batch','apply_invitation_batch') THEN
        IF v_count <> 1 OR NOT (p_args ? 'items')
           OR pg_catalog.jsonb_typeof(p_args->'items') IS DISTINCT FROM 'array'
           OR pg_catalog.jsonb_array_length(p_args->'items') > 500 THEN RETURN false; END IF;
        FOR v_item IN SELECT value FROM pg_catalog.jsonb_array_elements(p_args->'items')
        LOOP
            SELECT pg_catalog.count(*)::integer INTO v_count
            FROM pg_catalog.jsonb_object_keys(v_item);
            IF pg_catalog.jsonb_typeof(v_item) IS DISTINCT FROM 'object'
               OR v_count <> 8
               OR NOT (v_item ?& ARRAY[
                   'index','email','role','group_name','project_id','project_member_role',
                   'preview_invitation_id','preview_token'
               ])
               OR (p_operation = 'apply_invitation_batch'
                   AND (v_item->'preview_invitation_id' IS DISTINCT FROM 'null'::jsonb
                        OR v_item->'preview_token' IS DISTINCT FROM 'null'::jsonb))
               OR pg_catalog.jsonb_typeof(v_item->'index') IS DISTINCT FROM 'number'
               OR (v_item->>'index') !~ '^(0|[1-9][0-9]*)$'
               OR (v_item->>'index')::numeric NOT BETWEEN 0 AND 499
               OR pg_catalog.jsonb_typeof(v_item->'email') IS DISTINCT FROM 'string'
               OR pg_catalog.char_length(v_item->>'email') NOT BETWEEN 3 AND 255
               OR v_item->>'email' IS DISTINCT FROM pg_catalog.lower(
                   yoao_identity_invitations_v1._strip_unicode_space(v_item->>'email')
               ) OR pg_catalog.jsonb_typeof(v_item->'role') IS DISTINCT FROM 'string'
               OR pg_catalog.jsonb_typeof(v_item->'group_name') NOT IN ('string','null')
               OR (pg_catalog.jsonb_typeof(v_item->'group_name') = 'string'
                   AND (v_item->>'group_name' IS DISTINCT FROM
                        yoao_identity_invitations_v1._strip_unicode_space(v_item->>'group_name')
                        OR pg_catalog.char_length(v_item->>'group_name') NOT BETWEEN 1 AND 100))
               OR pg_catalog.jsonb_typeof(v_item->'project_id') NOT IN ('string','null')
               OR (pg_catalog.jsonb_typeof(v_item->'project_id') = 'string'
                   AND (v_item->>'project_id') !~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$')
               OR pg_catalog.jsonb_typeof(v_item->'project_member_role') NOT IN ('string','null') THEN
                RETURN false;
            END IF;
            v_index := (v_item->>'index')::integer;
            IF v_index = ANY(v_seen) THEN RETURN false; END IF;
            v_seen := pg_catalog.array_append(v_seen, v_index);
            IF p_operation = 'preview_invitation_batch' AND (
                pg_catalog.jsonb_typeof(v_item->'preview_invitation_id') IS DISTINCT FROM 'string'
                OR (v_item->>'preview_invitation_id') !~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'
                OR pg_catalog.jsonb_typeof(v_item->'preview_token') IS DISTINCT FROM 'string'
                OR pg_catalog.char_length(v_item->>'preview_token') NOT BETWEEN 1 AND 64
            ) THEN RETURN false; END IF;
        END LOOP;
        RETURN true;
    ELSIF p_operation = 'list_invitations' THEN
        RETURN v_count = 2 AND p_args ?& ARRAY['status','scope']
          AND pg_catalog.jsonb_typeof(p_args->'status') IS NOT DISTINCT FROM 'string'
          AND pg_catalog.jsonb_typeof(p_args->'scope') IS NOT DISTINCT FROM 'string'
          AND p_args->>'status' IN ('all','pending','accepted','expired','revoked')
          AND p_args->>'scope' IN ('me','all');
    ELSIF p_operation IN ('query_invitations','invitation_stats','export_invitations') THEN
        IF p_operation = 'query_invitations' THEN
            IF v_count <> 11 OR NOT (p_args ?& ARRAY[
                'limit','after','include_total','status','scope','project_id','role','email',
                'search','created_from','created_to'
            ]) OR pg_catalog.jsonb_typeof(p_args->'limit') IS DISTINCT FROM 'number'
              OR (p_args->>'limit') !~ '^[1-9][0-9]*$'
              OR (p_args->>'limit')::numeric NOT BETWEEN 1 AND 500
              OR pg_catalog.jsonb_typeof(p_args->'include_total') IS DISTINCT FROM 'boolean'
              OR pg_catalog.jsonb_typeof(p_args->'after') NOT IN ('object','null') THEN RETURN false; END IF;
            IF pg_catalog.jsonb_typeof(p_args->'after') = 'object' THEN
                IF (SELECT pg_catalog.count(*)::integer
                    FROM pg_catalog.jsonb_object_keys(p_args->'after')) <> 2
                   OR NOT ((p_args->'after') ?& ARRAY['created_at','id'])
                   OR pg_catalog.jsonb_typeof(p_args#>'{after,created_at}') IS DISTINCT FROM 'string'
                   OR (p_args#>>'{after,created_at}') !~ '(Z|[+-][0-9]{2}:[0-9]{2})$'
                   OR pg_catalog.jsonb_typeof(p_args#>'{after,id}') IS DISTINCT FROM 'string'
                   OR (p_args#>>'{after,id}') !~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$' THEN
                    RETURN false;
                END IF;
            END IF;
        ELSIF p_operation = 'invitation_stats' THEN
            IF v_count <> 8 OR NOT (p_args ?& ARRAY[
                'status','scope','project_id','role','email','search','created_from','created_to'
            ]) THEN RETURN false; END IF;
        ELSE
            IF v_count <> 9 OR NOT (p_args ?& ARRAY[
                'format','status','scope','project_id','role','email','search','created_from','created_to'
            ]) OR pg_catalog.jsonb_typeof(p_args->'format') IS DISTINCT FROM 'string'
              OR p_args->>'format' NOT IN ('csv','json') THEN RETURN false; END IF;
        END IF;
        IF pg_catalog.jsonb_typeof(p_args->'status') IS DISTINCT FROM 'string'
           OR pg_catalog.jsonb_typeof(p_args->'scope') IS DISTINCT FROM 'string'
           OR p_args->>'status' NOT IN ('all','pending','accepted','expired','revoked')
           OR p_args->>'scope' NOT IN ('me','all')
           OR pg_catalog.jsonb_typeof(p_args->'project_id') NOT IN ('string','null')
           OR (pg_catalog.jsonb_typeof(p_args->'project_id') = 'string'
               AND (p_args->>'project_id') !~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$')
           OR pg_catalog.jsonb_typeof(p_args->'role') NOT IN ('string','null')
           OR pg_catalog.jsonb_typeof(p_args->'email') NOT IN ('string','null')
           OR pg_catalog.jsonb_typeof(p_args->'search') NOT IN ('string','null')
           OR pg_catalog.jsonb_typeof(p_args->'created_from') NOT IN ('string','null')
           OR pg_catalog.jsonb_typeof(p_args->'created_to') NOT IN ('string','null') THEN RETURN false; END IF;
        RETURN true;
    ELSIF p_operation IN ('revoke_invitation','resend_invitation','send_invitation_email') THEN
        RETURN v_count = 1 AND p_args ? 'invitation_id'
          AND pg_catalog.jsonb_typeof(p_args->'invitation_id') = 'string'
          AND (p_args->>'invitation_id') ~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$';
    ELSIF p_operation IN ('resolve_invitation','accept_invitation') THEN
        RETURN v_count = 1 AND p_args ? 'invitation_token'
          AND pg_catalog.jsonb_typeof(p_args->'invitation_token') = 'string'
          AND pg_catalog.char_length(p_args->>'invitation_token') BETWEEN 1 AND 64;
    ELSIF p_operation = 'register_invitation' THEN
        RETURN v_count = 2 AND p_args ?& ARRAY['invitation_token','name']
          AND pg_catalog.jsonb_typeof(p_args->'invitation_token') = 'string'
          AND pg_catalog.char_length(p_args->>'invitation_token') BETWEEN 1 AND 64
          AND pg_catalog.jsonb_typeof(p_args->'name') = 'string'
          AND pg_catalog.char_length(p_args->>'name') BETWEEN 1 AND 100
          AND p_args->>'name' = yoao_identity_invitations_v1._strip_unicode_space(p_args->>'name');
    END IF;
    RETURN false;
END;
$function$;
-- aap-statement-break
CREATE OR REPLACE FUNCTION yoao_identity_invitations_v1._read_result(p_kind text, p_actor_id uuid, p_args jsonb)
 RETURNS jsonb
 LANGUAGE plpgsql
 STABLE SECURITY DEFINER
 SET search_path TO 'pg_catalog', 'pg_temp'
 SET "TimeZone" TO 'UTC'
AS $function$
DECLARE
    v_now timestamptz := pg_catalog.statement_timestamp();
    v_status text := p_args->>'status';
    v_scope text := p_args->>'scope';
    v_project_id uuid;
    v_role text := NULLIF(p_args->>'role', '');
    v_email text := yoao_identity_invitations_v1._strip_unicode_space(p_args->>'email');
    v_search text := yoao_identity_invitations_v1._strip_unicode_space(p_args->>'search');
    v_created_from timestamptz;
    v_created_to timestamptz;
    v_total bigint;
    v_pending bigint;
    v_accepted bigint;
    v_expired bigint;
    v_revoked bigint;
    v_limit integer := CASE WHEN p_kind = 'query_invitations'
                            THEN (p_args->>'limit')::integer ELSE NULL END;
    v_include_total boolean := CASE WHEN p_kind = 'query_invitations'
                                    THEN (p_args->>'include_total')::boolean ELSE false END;
    v_after_created_at timestamptz;
    v_after_id uuid;
    v_has_more boolean := false;
    v_ids uuid[];
    v_project_ids uuid[];
    v_project_names jsonb;
    v_rows jsonb := '[]'::jsonb;
    v_id uuid;
    v_invitation record;
    v_result jsonb := yoao_identity_invitations_v1._empty_result();
BEGIN
    IF p_kind NOT IN (
        'list_invitations','query_invitations','invitation_stats','export_invitations'
    ) OR p_actor_id IS NULL THEN
        RETURN yoao_identity_invitations_v1._failure('invalid_request');
    END IF;
    IF pg_catalog.jsonb_typeof(p_args->'project_id') = 'string' THEN
        v_project_id := (p_args->>'project_id')::uuid;
    END IF;
    IF pg_catalog.jsonb_typeof(p_args->'created_from') = 'string' THEN
        BEGIN v_created_from := (p_args->>'created_from')::timestamptz;
        EXCEPTION WHEN invalid_text_representation OR invalid_datetime_format
                     OR datetime_field_overflow THEN
            RETURN yoao_identity_invitations_v1._failure('invalid_request');
        END;
        IF NOT pg_catalog.isfinite(v_created_from) THEN
            RETURN yoao_identity_invitations_v1._failure('invalid_request');
        END IF;
    END IF;
    IF pg_catalog.jsonb_typeof(p_args->'created_to') = 'string' THEN
        BEGIN v_created_to := (p_args->>'created_to')::timestamptz;
        EXCEPTION WHEN invalid_text_representation OR invalid_datetime_format
                     OR datetime_field_overflow THEN
            RETURN yoao_identity_invitations_v1._failure('invalid_request');
        END;
        IF NOT pg_catalog.isfinite(v_created_to) THEN
            RETURN yoao_identity_invitations_v1._failure('invalid_request');
        END IF;
    END IF;
    IF p_kind = 'query_invitations' AND pg_catalog.jsonb_typeof(p_args->'after') = 'object' THEN
        BEGIN v_after_created_at := (p_args#>>'{after,created_at}')::timestamptz;
        EXCEPTION WHEN invalid_text_representation OR invalid_datetime_format
                     OR datetime_field_overflow THEN
            RETURN yoao_identity_invitations_v1._failure('invalid_request');
        END;
        IF NOT pg_catalog.isfinite(v_after_created_at) THEN
            RETURN yoao_identity_invitations_v1._failure('invalid_request');
        END IF;
        v_after_id := (p_args#>>'{after,id}')::uuid;
    END IF;

    IF p_kind = 'invitation_stats' OR (p_kind = 'query_invitations' AND v_include_total) THEN
        WITH filtered AS MATERIALIZED (
            SELECT invitation.*,
                   CASE WHEN invitation.accepted_at IS NOT NULL THEN 'accepted'
                        WHEN invitation.revoked_at IS NOT NULL THEN 'revoked'
                        WHEN invitation.expires_at <= v_now THEN 'expired'
                        ELSE 'pending' END AS effective_status
            FROM public.user_invitations AS invitation
            WHERE (v_scope = 'all' OR invitation.invited_by = p_actor_id)
              AND (v_project_id IS NULL OR invitation.project_id = v_project_id)
              AND (v_role IS NULL OR invitation.role = v_role)
              AND (v_email IS NULL OR v_email = ''
                   OR invitation.email ILIKE '%' || v_email || '%')
              AND (v_search IS NULL OR v_search = ''
                   OR invitation.email ILIKE '%' || v_search || '%'
                   OR invitation.group_name ILIKE '%' || v_search || '%')
              AND (v_created_from IS NULL OR invitation.created_at >= v_created_from)
              AND (v_created_to IS NULL OR invitation.created_at <= v_created_to)
        )
        SELECT pg_catalog.count(*)::bigint,
               pg_catalog.count(*) FILTER (WHERE filtered.effective_status = 'pending')::bigint,
               pg_catalog.count(*) FILTER (WHERE filtered.effective_status = 'accepted')::bigint,
               pg_catalog.count(*) FILTER (WHERE filtered.effective_status = 'expired')::bigint,
               pg_catalog.count(*) FILTER (WHERE filtered.effective_status = 'revoked')::bigint
        INTO v_total, v_pending, v_accepted, v_expired, v_revoked
        FROM filtered
        WHERE v_status = 'all' OR filtered.effective_status = v_status;
    ELSE
        v_total := NULL;
    END IF;

    IF p_kind = 'invitation_stats' THEN
        v_result := v_result || pg_catalog.jsonb_build_object(
            'stats', pg_catalog.jsonb_build_object(
                'total', v_total, 'pending', v_pending, 'accepted', v_accepted,
                'expired', v_expired, 'revoked', v_revoked
            )
        );
        RETURN v_result;
    END IF;

    IF p_kind = 'query_invitations' THEN
        SELECT COALESCE(
            pg_catalog.array_agg(selected.id ORDER BY selected.created_at DESC, selected.id DESC),
            ARRAY[]::uuid[]
        ) INTO v_ids
        FROM (
            SELECT invitation.id, invitation.created_at
            FROM public.user_invitations AS invitation
            WHERE (v_scope = 'all' OR invitation.invited_by = p_actor_id)
              AND (v_project_id IS NULL OR invitation.project_id = v_project_id)
              AND (v_role IS NULL OR invitation.role = v_role)
              AND (v_email IS NULL OR v_email = ''
                   OR invitation.email ILIKE '%' || v_email || '%')
              AND (v_search IS NULL OR v_search = ''
                   OR invitation.email ILIKE '%' || v_search || '%'
                   OR invitation.group_name ILIKE '%' || v_search || '%')
              AND (v_created_from IS NULL OR invitation.created_at >= v_created_from)
              AND (v_created_to IS NULL OR invitation.created_at <= v_created_to)
              AND (
                  v_status = 'all'
                  OR (
                      CASE WHEN invitation.accepted_at IS NOT NULL THEN 'accepted'
                           WHEN invitation.revoked_at IS NOT NULL THEN 'revoked'
                           WHEN invitation.expires_at <= v_now THEN 'expired'
                           ELSE 'pending' END
                  ) = v_status
              )
              AND (
                  v_after_created_at IS NULL
                  OR (invitation.created_at, invitation.id) < (v_after_created_at, v_after_id)
              )
            ORDER BY invitation.created_at DESC, invitation.id DESC
            LIMIT v_limit + 1
        ) AS selected;
        v_has_more := COALESCE(pg_catalog.cardinality(v_ids), 0) > v_limit;
        IF v_has_more THEN
            v_ids := v_ids[1:v_limit];
        END IF;
    ELSE
        SELECT COALESCE(
            pg_catalog.array_agg(selected.id ORDER BY selected.created_at DESC, selected.id DESC),
            ARRAY[]::uuid[]
        ) INTO v_ids
        FROM (
            SELECT invitation.id, invitation.created_at
            FROM public.user_invitations AS invitation
            WHERE (v_scope = 'all' OR invitation.invited_by = p_actor_id)
              AND (v_project_id IS NULL OR invitation.project_id = v_project_id)
              AND (v_role IS NULL OR invitation.role = v_role)
              AND (v_email IS NULL OR v_email = ''
                   OR invitation.email ILIKE '%' || v_email || '%')
              AND (v_search IS NULL OR v_search = ''
                   OR invitation.email ILIKE '%' || v_search || '%'
                   OR invitation.group_name ILIKE '%' || v_search || '%')
              AND (v_created_from IS NULL OR invitation.created_at >= v_created_from)
              AND (v_created_to IS NULL OR invitation.created_at <= v_created_to)
              AND (
                  v_status = 'all'
                  OR (
                      CASE WHEN invitation.accepted_at IS NOT NULL THEN 'accepted'
                           WHEN invitation.revoked_at IS NOT NULL THEN 'revoked'
                           WHEN invitation.expires_at <= v_now THEN 'expired'
                           ELSE 'pending' END
                  ) = v_status
              )
            ORDER BY invitation.created_at DESC, invitation.id DESC
        ) AS selected;
    END IF;

    SELECT COALESCE(pg_catalog.array_agg(invitation.project_id), ARRAY[]::uuid[])
    INTO v_project_ids
    FROM public.user_invitations AS invitation
    WHERE invitation.id = ANY(v_ids) AND invitation.project_id IS NOT NULL;
    v_project_names := yoao_identity_invitations_v1._project_map(v_project_ids);
    FOREACH v_id IN ARRAY v_ids LOOP
        SELECT invitation.id, invitation.project_id
        INTO v_invitation
        FROM public.user_invitations AS invitation
        WHERE invitation.id = v_id;
        v_rows := v_rows || pg_catalog.jsonb_build_array(
            yoao_identity_invitations_v1._invitation_record(
                v_id,
                CASE WHEN v_invitation.project_id IS NULL THEN NULL
                     ELSE v_project_names->>(v_invitation.project_id::text) END
            )
        );
    END LOOP;
    v_result := v_result || pg_catalog.jsonb_build_object('invitations', v_rows);
    IF p_kind = 'query_invitations' THEN
        v_result := v_result || pg_catalog.jsonb_build_object(
            'total', v_total,
            'has_more', v_has_more
        );
    ELSIF p_kind = 'export_invitations' THEN
        v_result := v_result || pg_catalog.jsonb_build_object(
            'exported_by', (SELECT account.email FROM public.users AS account
                            WHERE account.id = p_actor_id),
            'exported_at', v_now
        );
    END IF;
    RETURN v_result;
END;
$function$;
-- aap-statement-break
CREATE OR REPLACE FUNCTION yoao_workspace_project_query_v1._project_query_step_impl(p_request jsonb, p_action text, p_parameters jsonb, p_status text, p_search text, p_type_keys text[], p_data_types text[], p_member_id uuid, p_project_role text, p_created_from timestamp with time zone, p_created_to timestamp with time zone, p_offset bigint, p_limit integer)
 RETURNS jsonb
 LANGUAGE plpgsql
 STABLE SECURITY DEFINER
 SET search_path TO 'pg_catalog', 'pg_temp'
 SET "TimeZone" TO 'UTC'
 SET "DateStyle" TO 'ISO, YMD'
 SET extra_float_digits TO '3'
AS $function$
DECLARE
    v_operation text;
    v_actor_id uuid;
    v_actor_role text;
    v_target_id uuid;
    v_filter_text text;
    v_filters json;
    v_filter_value json;
    v_filter_type text;
    v_filter_text_value text;
    v_filter_type_keys text[];
    v_filter_data_types text[];
    v_filter_member_id uuid;
    v_filter_from_us numeric;
    v_filter_to_us numeric;
    v_key_count integer;
    v_key_distinct_count integer;
    v_only_expected_keys boolean;
    v_pagination jsonb;
    v_cursor_limit integer;
    v_include_total boolean := true;
    v_after_created_at timestamptz;
    v_after_id uuid;
    v_filters_apply boolean := false;
    v_limit integer;
    v_row_json text;
    v_rows_json text;
    v_facts jsonb;
    v_result jsonb;
    v_actor_status record;
    v_member record;
    v_receipt record;
    v_transfer_result_data jsonb;
    v_transfer_previous_owner_id uuid;
    v_transfer_updated_at timestamptz;
    v_transfer_changed boolean;
    v_evidence jsonb;
    v_evidence_source text;
    v_evidence_operation_id uuid;
    v_evidence_operation text;
    v_evidence_actor_id uuid;
    v_evidence_project_id uuid;
    v_evidence_owner_id uuid;
    v_evidence_role text;
    v_evidence_active boolean;
    v_evidence_new_owner_id uuid;
    v_receipt_found boolean;
    v_project_ids uuid[];
    v_dataset_ids uuid[];
    v_bucket_ends timestamptz[];
    v_ai_only boolean;
    v_count_text text;
BEGIN
    IF p_action IS NULL OR p_action NOT IN (
        'list_rows', 'count_rows', 'visible_rows', 'get_row', 'actor_status',
        'member_access', 'ai_counts', 'member_count', 'pool', 'my_roles',
        'annotation_count', 'task_series', 'annotation_series', 'dataset_ids',
        'dataset_item_count', 'linked_task_count', 'task_count', 'job_counts',
        'latest_job_status', 'batches', 'batch_task_counts', 'active_members',
        'projection_row', 'search_rows'
    ) THEN
        RAISE EXCEPTION USING ERRCODE = '22023',
            MESSAGE = 'invalid Workspace Project query action';
    END IF;
    IF NOT yoao_workspace_project_query_v1._has_exact_keys(
        p_request,
        ARRAY[
            'schema', 'request_id', 'operation', 'admitted_actor', 'target_id',
            'filters_ascii', 'pagination', 'projection_evidence'
        ]::text[]
    )
       OR pg_catalog.jsonb_typeof(p_request->'schema') IS DISTINCT FROM 'string'
       OR p_request->>'schema' IS DISTINCT FROM 'aap-workspace-project-query/v1'
       OR pg_catalog.jsonb_typeof(p_request->'request_id') IS DISTINCT FROM 'string'
       OR (p_request->>'request_id') !~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'
       OR pg_catalog.jsonb_typeof(p_request->'operation') IS DISTINCT FROM 'string'
       OR p_request->>'operation' NOT IN (
           'list_projects', 'query_projects', 'get_project', 'project_stats',
           'project_readiness', 'get_project_projection', 'search_projects'
       )
       OR NOT yoao_workspace_project_query_v1._has_exact_keys(
           p_request->'admitted_actor', ARRAY['id', 'role']::text[]
       )
       OR pg_catalog.jsonb_typeof(p_request #> '{admitted_actor,id}') IS DISTINCT FROM 'string'
       OR (p_request #>> '{admitted_actor,id}') !~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'
       OR pg_catalog.jsonb_typeof(p_request #> '{admitted_actor,role}') IS DISTINCT FROM 'string'
       OR pg_catalog.jsonb_typeof(p_request->'target_id') NOT IN ('null', 'string')
       OR (
           pg_catalog.jsonb_typeof(p_request->'target_id') = 'string'
           AND (p_request->>'target_id') !~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'
       )
       OR pg_catalog.jsonb_typeof(p_request->'filters_ascii') NOT IN ('null', 'string')
       OR pg_catalog.jsonb_typeof(p_request->'pagination') NOT IN ('null', 'object')
       OR pg_catalog.jsonb_typeof(p_request->'projection_evidence') NOT IN ('null', 'object') THEN
        RAISE EXCEPTION USING ERRCODE = '22023',
            MESSAGE = 'invalid Workspace Project query request';
    END IF;

    v_operation := p_request->>'operation';
    v_actor_id := (p_request #>> '{admitted_actor,id}')::uuid;
    v_actor_role := p_request #>> '{admitted_actor,role}';
    v_target_id := CASE
        WHEN pg_catalog.jsonb_typeof(p_request->'target_id') = 'string'
        THEN (p_request->>'target_id')::uuid
        ELSE NULL
    END;
    v_filter_text := p_request->>'filters_ascii';
    v_pagination := p_request->'pagination';
    v_evidence := p_request->'projection_evidence';

    IF NOT (
        (v_operation = 'list_projects'
            AND p_action IN ('list_rows', 'my_roles', 'ai_counts', 'member_count', 'pool'))
        OR (v_operation = 'query_projects'
            AND p_action IN ('count_rows', 'list_rows', 'my_roles', 'ai_counts', 'member_count', 'pool'))
        OR (v_operation = 'get_project'
            AND p_action IN ('get_row', 'actor_status', 'member_access', 'ai_counts', 'member_count', 'pool', 'my_roles'))
        OR (v_operation = 'project_stats'
            AND p_action IN ('visible_rows', 'annotation_count', 'task_series', 'annotation_series'))
        OR (v_operation = 'project_readiness'
            AND p_action IN ('get_row', 'actor_status', 'member_access', 'dataset_ids', 'dataset_item_count', 'linked_task_count', 'task_count', 'job_counts', 'latest_job_status', 'batches', 'batch_task_counts', 'active_members'))
        OR (v_operation = 'get_project_projection'
            AND p_action IN ('projection_row', 'ai_counts', 'member_count', 'pool'))
        OR (v_operation = 'search_projects' AND p_action = 'search_rows')
    ) THEN
        RAISE EXCEPTION USING ERRCODE = '22023',
            MESSAGE = 'Workspace Project query action does not match operation';
    END IF;

    v_filters_apply := p_action IN ('list_rows', 'count_rows');

    IF v_operation IN ('list_projects', 'query_projects', 'search_projects') THEN
        IF v_target_id IS NOT NULL
           OR pg_catalog.jsonb_typeof(p_request->'projection_evidence') <> 'null'
           OR v_filter_text IS NULL THEN
            RAISE EXCEPTION USING ERRCODE = '22023',
                MESSAGE = 'invalid Workspace Project query filters';
        END IF;
        IF pg_catalog.octet_length(pg_catalog.convert_to(v_filter_text, 'UTF8'))
               <> pg_catalog.char_length(v_filter_text)
           OR EXISTS (
               SELECT 1
               FROM pg_catalog.generate_series(
                   1, pg_catalog.char_length(v_filter_text)
               ) AS position(index)
               WHERE pg_catalog.ascii(
                   pg_catalog.substr(v_filter_text, position.index, 1)
               ) < 32
           ) THEN
            RAISE EXCEPTION USING ERRCODE = '22023',
                MESSAGE = 'Workspace Project query filters must be canonical ASCII';
        END IF;
    ELSE
        IF v_filter_text IS NOT NULL THEN
            RAISE EXCEPTION USING ERRCODE = '22023',
                MESSAGE = 'unexpected Workspace Project query filters';
        END IF;
    END IF;

    IF v_operation IN ('get_project', 'project_readiness', 'get_project_projection') THEN
        IF v_target_id IS NULL THEN
            RAISE EXCEPTION USING ERRCODE = '22023',
                MESSAGE = 'Workspace Project query target is required';
        END IF;
    ELSIF v_target_id IS NOT NULL THEN
        RAISE EXCEPTION USING ERRCODE = '22023',
            MESSAGE = 'unexpected Workspace Project query target';
    END IF;

    IF (v_operation = 'query_projects') <>
       (pg_catalog.jsonb_typeof(v_pagination) = 'object') THEN
        RAISE EXCEPTION USING ERRCODE = '22023',
            MESSAGE = 'Workspace Project pagination does not match operation';
    END IF;
    IF v_operation <> 'get_project_projection'
       AND pg_catalog.jsonb_typeof(v_evidence) <> 'null' THEN
        RAISE EXCEPTION USING ERRCODE = '22023',
            MESSAGE = 'unexpected Workspace Project projection evidence';
    END IF;

    IF v_operation = 'query_projects' THEN
        IF NOT yoao_workspace_project_query_v1._has_exact_keys(
            v_pagination, ARRAY['after', 'include_total', 'limit']::text[]
        )
           OR pg_catalog.jsonb_typeof(v_pagination->'limit') IS DISTINCT FROM 'number'
           OR (v_pagination->>'limit') !~ '^[1-9][0-9]{0,2}$'
           OR pg_catalog.jsonb_typeof(v_pagination->'include_total') IS DISTINCT FROM 'boolean'
           OR pg_catalog.jsonb_typeof(v_pagination->'after') NOT IN ('object', 'null') THEN
            RAISE EXCEPTION USING ERRCODE = '22023',
                MESSAGE = 'invalid Workspace Project pagination';
        END IF;
        v_cursor_limit := (v_pagination->>'limit')::integer;
        IF v_cursor_limit NOT BETWEEN 1 AND 100 THEN
            RAISE EXCEPTION USING ERRCODE = '22023',
                MESSAGE = 'invalid Workspace Project page size';
        END IF;
        v_include_total := (v_pagination->>'include_total')::boolean;
        v_after_created_at := NULL;
        v_after_id := NULL;
        IF pg_catalog.jsonb_typeof(v_pagination->'after') = 'object' THEN
            IF NOT yoao_workspace_project_query_v1._has_exact_keys(
                v_pagination->'after', ARRAY['created_at', 'id']::text[]
            )
               OR pg_catalog.jsonb_typeof(v_pagination#>'{after,created_at}') IS DISTINCT FROM 'string'
               OR (v_pagination#>>'{after,created_at}') !~ '(Z|[+-][0-9]{2}:[0-9]{2})$'
               OR pg_catalog.jsonb_typeof(v_pagination#>'{after,id}') IS DISTINCT FROM 'string'
               OR (v_pagination#>>'{after,id}') !~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$' THEN
                RAISE EXCEPTION USING ERRCODE = '22023',
                    MESSAGE = 'invalid Workspace Project pagination';
            END IF;
            BEGIN
                v_after_created_at := (v_pagination#>>'{after,created_at}')::timestamptz;
            EXCEPTION WHEN invalid_text_representation
                        OR invalid_datetime_format
                        OR datetime_field_overflow THEN
                RAISE EXCEPTION USING ERRCODE = '22023',
                    MESSAGE = 'invalid Workspace Project pagination';
            END;
            IF NOT pg_catalog.isfinite(v_after_created_at) THEN
                RAISE EXCEPTION USING ERRCODE = '22023',
                    MESSAGE = 'invalid Workspace Project pagination';
            END IF;
            v_after_id := (v_pagination#>>'{after,id}')::uuid;
        END IF;
    END IF;

    IF v_operation IN ('list_projects', 'query_projects') THEN
        BEGIN
            v_filters := v_filter_text::json;
        EXCEPTION WHEN invalid_text_representation THEN
            RAISE EXCEPTION USING ERRCODE = '22023',
                MESSAGE = 'invalid Workspace Project query filter JSON';
        END;
        IF pg_catalog.json_typeof(v_filters) IS DISTINCT FROM 'object' THEN
            RAISE EXCEPTION USING ERRCODE = '22023',
                MESSAGE = 'Workspace Project query filters must be an object';
        END IF;
        SELECT pg_catalog.count(*)::integer,
               pg_catalog.count(DISTINCT field.key)::integer,
               pg_catalog.bool_and(field.key = ANY (
                   ARRAY[
                       'status', 'search', 'type_key', 'data_type', 'member_id',
                       'project_role', 'created_from', 'created_to'
                   ]::text[]
               ))
        INTO v_key_count, v_key_distinct_count, v_only_expected_keys
        FROM pg_catalog.json_each(v_filters) AS field(key, value);
        IF v_key_count <> 8 OR v_key_distinct_count <> 8
           OR v_only_expected_keys IS DISTINCT FROM true THEN
            RAISE EXCEPTION USING ERRCODE = '22023',
                MESSAGE = 'Workspace Project filters require their exact eight fields';
        END IF;

        SELECT field.value INTO v_filter_value
        FROM pg_catalog.json_each(v_filters) AS field(key, value)
        WHERE field.key = 'status';
        v_filter_type := pg_catalog.json_typeof(v_filter_value);
        IF v_filter_type NOT IN ('null', 'string') THEN
            RAISE EXCEPTION USING ERRCODE = '22023',
                MESSAGE = 'invalid Workspace Project status filter';
        END IF;
        v_filter_text_value := pg_catalog.json_extract_path_text(v_filters, 'status');
        IF (v_filters_apply AND v_filter_text_value IS DISTINCT FROM p_status)
           OR (NOT v_filters_apply AND p_status IS NOT NULL) THEN
            RAISE EXCEPTION USING ERRCODE = '22023',
                MESSAGE = 'Workspace Project status filters disagree';
        END IF;

        SELECT field.value INTO v_filter_value
        FROM pg_catalog.json_each(v_filters) AS field(key, value)
        WHERE field.key = 'search';
        v_filter_type := pg_catalog.json_typeof(v_filter_value);
        IF v_filter_type NOT IN ('null', 'string') THEN
            RAISE EXCEPTION USING ERRCODE = '22023',
                MESSAGE = 'invalid Workspace Project search filter';
        END IF;
        v_filter_text_value := pg_catalog.json_extract_path_text(v_filters, 'search');
        IF (v_filters_apply AND v_filter_text_value IS DISTINCT FROM p_search)
           OR (NOT v_filters_apply AND p_search IS NOT NULL) THEN
            RAISE EXCEPTION USING ERRCODE = '22023',
                MESSAGE = 'Workspace Project search filters disagree';
        END IF;

        SELECT field.value INTO v_filter_value
        FROM pg_catalog.json_each(v_filters) AS field(key, value)
        WHERE field.key = 'type_key';
        v_filter_type := pg_catalog.json_typeof(v_filter_value);
        IF v_filter_type = 'null' THEN
            IF p_type_keys IS NOT NULL THEN
                RAISE EXCEPTION USING ERRCODE = '22023',
                    MESSAGE = 'Workspace Project type-key filters disagree';
            END IF;
            v_filter_type_keys := NULL;
        ELSIF v_filter_type = 'array' THEN
            IF EXISTS (
                SELECT 1
                FROM pg_catalog.json_array_elements(v_filter_value) AS item(value)
                WHERE pg_catalog.json_typeof(item.value) IS DISTINCT FROM 'string'
            ) THEN
                RAISE EXCEPTION USING ERRCODE = '22023',
                    MESSAGE = 'Workspace Project type-key list must contain strings';
            END IF;
            SELECT COALESCE(
                pg_catalog.array_agg(item.value ORDER BY item.ordinality),
                ARRAY[]::text[]
            )
            INTO v_filter_type_keys
            FROM pg_catalog.json_array_elements_text(v_filter_value)
                WITH ORDINALITY AS item(value, ordinality);
            IF (v_filters_apply AND (p_type_keys IS NULL OR v_filter_type_keys IS DISTINCT FROM p_type_keys))
               OR (NOT v_filters_apply AND p_type_keys IS NOT NULL) THEN
                RAISE EXCEPTION USING ERRCODE = '22023',
                    MESSAGE = 'Workspace Project type-key filters disagree';
            END IF;
        ELSE
            RAISE EXCEPTION USING ERRCODE = '22023',
                MESSAGE = 'invalid Workspace Project type-key filter';
        END IF;

        SELECT field.value INTO v_filter_value
        FROM pg_catalog.json_each(v_filters) AS field(key, value)
        WHERE field.key = 'data_type';
        v_filter_type := pg_catalog.json_typeof(v_filter_value);
        IF v_filter_type = 'null' THEN
            IF p_data_types IS NOT NULL THEN
                RAISE EXCEPTION USING ERRCODE = '22023',
                    MESSAGE = 'Workspace Project data-type filters disagree';
            END IF;
            v_filter_data_types := NULL;
        ELSIF v_filter_type = 'array' THEN
            IF EXISTS (
                SELECT 1
                FROM pg_catalog.json_array_elements(v_filter_value) AS item(value)
                WHERE pg_catalog.json_typeof(item.value) IS DISTINCT FROM 'string'
            ) THEN
                RAISE EXCEPTION USING ERRCODE = '22023',
                    MESSAGE = 'Workspace Project data-type list must contain strings';
            END IF;
            SELECT COALESCE(
                pg_catalog.array_agg(item.value ORDER BY item.ordinality),
                ARRAY[]::text[]
            )
            INTO v_filter_data_types
            FROM pg_catalog.json_array_elements_text(v_filter_value)
                WITH ORDINALITY AS item(value, ordinality);
            IF (v_filters_apply AND (p_data_types IS NULL OR v_filter_data_types IS DISTINCT FROM p_data_types))
               OR (NOT v_filters_apply AND p_data_types IS NOT NULL) THEN
                RAISE EXCEPTION USING ERRCODE = '22023',
                    MESSAGE = 'Workspace Project data-type filters disagree';
            END IF;
        ELSE
            RAISE EXCEPTION USING ERRCODE = '22023',
                MESSAGE = 'invalid Workspace Project data-type filter';
        END IF;

        SELECT field.value INTO v_filter_value
        FROM pg_catalog.json_each(v_filters) AS field(key, value)
        WHERE field.key = 'member_id';
        v_filter_type := pg_catalog.json_typeof(v_filter_value);
        IF v_filter_type = 'null' THEN
            IF p_member_id IS NOT NULL THEN
                RAISE EXCEPTION USING ERRCODE = '22023',
                    MESSAGE = 'Workspace Project member filters disagree';
            END IF;
            v_filter_member_id := NULL;
        ELSIF v_filter_type = 'string'
           AND v_filter_value #>> '{}' ~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$' THEN
            v_filter_member_id := (v_filter_value #>> '{}')::uuid;
            IF (v_filters_apply AND p_member_id IS DISTINCT FROM v_filter_member_id)
               OR (NOT v_filters_apply AND p_member_id IS NOT NULL) THEN
                RAISE EXCEPTION USING ERRCODE = '22023',
                    MESSAGE = 'Workspace Project member filters disagree';
            END IF;
        ELSE
            RAISE EXCEPTION USING ERRCODE = '22023',
                MESSAGE = 'invalid Workspace Project member filter';
        END IF;

        SELECT field.value INTO v_filter_value
        FROM pg_catalog.json_each(v_filters) AS field(key, value)
        WHERE field.key = 'project_role';
        v_filter_type := pg_catalog.json_typeof(v_filter_value);
        IF v_filter_type NOT IN ('null', 'string') THEN
            RAISE EXCEPTION USING ERRCODE = '22023',
                MESSAGE = 'invalid Workspace Project role filter';
        END IF;
        v_filter_text_value := pg_catalog.json_extract_path_text(v_filters, 'project_role');
        IF (v_filters_apply AND v_filter_text_value IS DISTINCT FROM p_project_role)
           OR (NOT v_filters_apply AND p_project_role IS NOT NULL) THEN
            RAISE EXCEPTION USING ERRCODE = '22023',
                MESSAGE = 'Workspace Project role filters disagree';
        END IF;

        SELECT field.value INTO v_filter_value
        FROM pg_catalog.json_each(v_filters) AS field(key, value)
        WHERE field.key = 'created_from';
        v_filter_type := pg_catalog.json_typeof(v_filter_value);
        IF v_filter_type NOT IN ('null', 'string') THEN
            RAISE EXCEPTION USING ERRCODE = '22023',
                MESSAGE = 'invalid Workspace Project created-from filter';
        END IF;
        v_filter_text_value := pg_catalog.json_extract_path_text(v_filters, 'created_from');
        IF COALESCE(v_filter_text_value, '') = '' THEN
            IF p_created_from IS NOT NULL THEN
                RAISE EXCEPTION USING ERRCODE = '22023',
                    MESSAGE = 'Workspace Project created-from bind is unused';
            END IF;
        ELSIF v_filters_apply AND p_created_from IS NULL THEN
            RAISE EXCEPTION USING ERRCODE = '22023',
                MESSAGE = 'Workspace Project created-from bind is missing';
        ELSIF NOT v_filters_apply AND p_created_from IS NOT NULL THEN
            RAISE EXCEPTION USING ERRCODE = '22023',
                MESSAGE = 'Workspace Project created-from bind is unused';
        END IF;

        SELECT field.value INTO v_filter_value
        FROM pg_catalog.json_each(v_filters) AS field(key, value)
        WHERE field.key = 'created_to';
        v_filter_type := pg_catalog.json_typeof(v_filter_value);
        IF v_filter_type NOT IN ('null', 'string') THEN
            RAISE EXCEPTION USING ERRCODE = '22023',
                MESSAGE = 'invalid Workspace Project created-to filter';
        END IF;
        v_filter_text_value := pg_catalog.json_extract_path_text(v_filters, 'created_to');
        IF COALESCE(v_filter_text_value, '') = '' THEN
            IF p_created_to IS NOT NULL THEN
                RAISE EXCEPTION USING ERRCODE = '22023',
                    MESSAGE = 'Workspace Project created-to bind is unused';
            END IF;
        ELSIF v_filters_apply AND p_created_to IS NULL THEN
            RAISE EXCEPTION USING ERRCODE = '22023',
                MESSAGE = 'Workspace Project created-to bind is missing';
        ELSIF NOT v_filters_apply AND p_created_to IS NOT NULL THEN
            RAISE EXCEPTION USING ERRCODE = '22023',
                MESSAGE = 'Workspace Project created-to bind is unused';
        END IF;
    ELSIF v_operation = 'search_projects' THEN
        BEGIN
            v_filters := v_filter_text::json;
        EXCEPTION WHEN invalid_text_representation THEN
            RAISE EXCEPTION USING ERRCODE = '22023',
                MESSAGE = 'invalid Workspace Project search filter JSON';
        END;
        IF NOT yoao_workspace_project_query_v1._has_exact_keys(
            pg_catalog.to_jsonb(v_filters), ARRAY['q', 'limit']::text[]
        )
           OR pg_catalog.json_typeof(v_filters) IS DISTINCT FROM 'object'
           OR pg_catalog.json_typeof(v_filters->'q') IS DISTINCT FROM 'string'
           OR pg_catalog.json_typeof(v_filters->'limit') IS DISTINCT FROM 'number'
           OR (v_filters->>'q') IS DISTINCT FROM p_search
           OR (v_filters->>'limit') !~ '^(0|[1-9][0-9]*)$'
           OR pg_catalog.char_length(v_filters->>'limit') > 2
           OR (CASE
               WHEN (v_filters->>'limit') ~ '^(0|[1-9][0-9]{0,1})$'
               THEN (v_filters->>'limit')::integer
               ELSE NULL
              END) IS DISTINCT FROM p_limit
           OR p_search IS NULL OR pg_catalog.char_length(p_search) NOT BETWEEN 1 AND 64
           OR p_limit NOT BETWEEN 1 AND 20 THEN
            RAISE EXCEPTION USING ERRCODE = '22023',
                MESSAGE = 'invalid Workspace Project search filters';
        END IF;
    END IF;

    IF p_action IN ('list_rows', 'count_rows') THEN
        IF NOT yoao_workspace_project_query_v1._has_exact_keys(
            p_parameters,
            ARRAY['created_from_us', 'created_to_us']::text[]
        )
           OR pg_catalog.jsonb_typeof(p_parameters->'created_from_us') NOT IN ('null', 'string')
           OR pg_catalog.jsonb_typeof(p_parameters->'created_to_us') NOT IN ('null', 'string')
           OR (
               pg_catalog.jsonb_typeof(p_parameters->'created_from_us') = 'string'
               AND (
                   pg_catalog.char_length(p_parameters->>'created_from_us') > 19
                   OR (p_parameters->>'created_from_us') !~ '^(0|-?[1-9][0-9]*)$'
               )
           )
           OR (
               pg_catalog.jsonb_typeof(p_parameters->'created_to_us') = 'string'
               AND (
                   pg_catalog.char_length(p_parameters->>'created_to_us') > 19
                   OR (p_parameters->>'created_to_us') !~ '^(0|-?[1-9][0-9]*)$'
               )
           ) THEN
            RAISE EXCEPTION USING ERRCODE = '22023',
                MESSAGE = 'invalid Workspace Project date-bound parameters';
        END IF;

        IF p_created_from IS NULL THEN
            IF pg_catalog.jsonb_typeof(p_parameters->'created_from_us') IS DISTINCT FROM 'null' THEN
                RAISE EXCEPTION USING ERRCODE = '22023',
                    MESSAGE = 'Workspace Project created-from bound does not match';
            END IF;
        ELSE
            IF pg_catalog.jsonb_typeof(p_parameters->'created_from_us') IS DISTINCT FROM 'string' THEN
                RAISE EXCEPTION USING ERRCODE = '22023',
                    MESSAGE = 'Workspace Project created-from bound does not match';
            END IF;
            v_filter_from_us := (p_parameters->>'created_from_us')::numeric;
            IF (EXTRACT(EPOCH FROM p_created_from) * 1000000)::numeric
               IS DISTINCT FROM v_filter_from_us THEN
                RAISE EXCEPTION USING ERRCODE = '22023',
                    MESSAGE = 'Workspace Project created-from bound does not match';
            END IF;
        END IF;

        IF p_created_to IS NULL THEN
            IF pg_catalog.jsonb_typeof(p_parameters->'created_to_us') IS DISTINCT FROM 'null' THEN
                RAISE EXCEPTION USING ERRCODE = '22023',
                    MESSAGE = 'Workspace Project created-to bound does not match';
            END IF;
        ELSE
            IF pg_catalog.jsonb_typeof(p_parameters->'created_to_us') IS DISTINCT FROM 'string' THEN
                RAISE EXCEPTION USING ERRCODE = '22023',
                    MESSAGE = 'Workspace Project created-to bound does not match';
            END IF;
            v_filter_to_us := (p_parameters->>'created_to_us')::numeric;
            IF (EXTRACT(EPOCH FROM p_created_to) * 1000000)::numeric
               IS DISTINCT FROM v_filter_to_us THEN
                RAISE EXCEPTION USING ERRCODE = '22023',
                    MESSAGE = 'Workspace Project created-to bound does not match';
            END IF;
        END IF;
    END IF;

    IF v_operation = 'query_projects' AND p_action = 'list_rows' THEN
        IF p_offset IS NOT NULL
           OR p_limit IS DISTINCT FROM (v_cursor_limit + 1) THEN
            RAISE EXCEPTION USING ERRCODE = '22023',
                MESSAGE = 'Workspace Project pagination binds disagree';
        END IF;
    ELSIF v_operation = 'query_projects'
       AND (p_offset IS NOT NULL OR p_limit IS NOT NULL) THEN
        RAISE EXCEPTION USING ERRCODE = '22023',
            MESSAGE = 'unexpected Workspace Project non-row pagination';
    ELSIF v_operation = 'list_projects' AND p_action = 'list_rows' THEN
        IF p_offset IS NOT NULL OR p_limit IS NOT NULL THEN
            RAISE EXCEPTION USING ERRCODE = '22023',
                MESSAGE = 'unexpected Workspace Project list pagination';
        END IF;
    END IF;

    CASE p_action
        WHEN 'count_rows' THEN
            IF v_operation <> 'query_projects'
               OR NOT v_include_total
               OR p_offset IS NOT NULL OR p_limit IS NOT NULL THEN
                RAISE EXCEPTION USING ERRCODE = '22023',
                    MESSAGE = 'invalid Workspace Project count_rows step';
            END IF;
            SELECT pg_catalog.count(*)::text
            INTO v_count_text
            FROM public.projects AS project
            WHERE (
                v_actor_role = 'super_admin'
                OR (v_actor_role = 'project_admin' AND project.owner_id = v_actor_id)
                OR EXISTS (
                    SELECT 1
                    FROM public.project_members AS membership
                    WHERE membership.project_id = project.id
                      AND membership.user_id = v_actor_id
                )
            )
              AND (COALESCE(p_status, '') = '' OR project.status = p_status)
              AND (COALESCE(p_search, '') = '' OR project.name ILIKE '%' || p_search || '%')
              AND (COALESCE(pg_catalog.cardinality(p_type_keys), 0) = 0
                   OR project.type_key = ANY(p_type_keys))
              AND (COALESCE(pg_catalog.cardinality(p_data_types), 0) = 0
                   OR project.data_type = ANY(p_data_types))
              AND (p_member_id IS NULL OR EXISTS (
                    SELECT 1
                    FROM public.project_members AS member_filter
                    WHERE member_filter.project_id = project.id
                      AND member_filter.user_id = p_member_id
              ))
              AND (COALESCE(p_project_role, '') = '' OR EXISTS (
                    SELECT 1
                    FROM public.project_members AS role_filter
                    WHERE role_filter.project_id = project.id
                      AND role_filter.user_id = v_actor_id
                      AND role_filter.role = p_project_role
              ))
              AND (p_created_from IS NULL OR project.created_at >= p_created_from)
              AND (p_created_to IS NULL OR project.created_at <= p_created_to);
            v_facts := pg_catalog.jsonb_build_object('count', v_count_text);

        WHEN 'actor_status' THEN
            IF v_operation NOT IN ('get_project', 'project_readiness')
               OR p_parameters IS NOT NULL
               OR p_status IS NOT NULL OR p_search IS NOT NULL
               OR p_type_keys IS NOT NULL OR p_data_types IS NOT NULL
               OR p_member_id IS NOT NULL OR p_project_role IS NOT NULL
               OR p_created_from IS NOT NULL OR p_created_to IS NOT NULL
               OR p_offset IS NOT NULL OR p_limit IS NOT NULL THEN
                RAISE EXCEPTION USING ERRCODE = '22023',
                    MESSAGE = 'invalid Workspace Project actor_status step';
            END IF;
            SELECT actor.actor_id, actor.platform_role, actor.is_active
            INTO v_actor_status
            FROM yoao_identity_v1.read_actor_facts(v_actor_id) AS actor;
            IF FOUND THEN
                v_facts := pg_catalog.jsonb_build_object(
                    'actor', pg_catalog.jsonb_build_object(
                        'actor_id', v_actor_status.actor_id,
                        'platform_role', v_actor_status.platform_role,
                        'is_active', v_actor_status.is_active
                    )
                );
            ELSE
                v_facts := pg_catalog.jsonb_build_object('actor', NULL);
            END IF;

        WHEN 'member_access' THEN
            IF v_operation NOT IN ('get_project', 'project_readiness')
               OR p_parameters IS NOT NULL
               OR p_status IS NOT NULL OR p_search IS NOT NULL
               OR p_type_keys IS NOT NULL OR p_data_types IS NOT NULL
               OR p_member_id IS NOT NULL OR p_project_role IS NOT NULL
               OR p_created_from IS NOT NULL OR p_created_to IS NOT NULL
               OR p_offset IS NOT NULL OR p_limit IS NOT NULL THEN
                RAISE EXCEPTION USING ERRCODE = '22023',
                    MESSAGE = 'invalid Workspace Project member_access step';
            END IF;
            SELECT membership.id,
                   membership.role::text,
                   membership.project_id,
                   membership.user_id
            INTO v_member
            FROM public.project_members AS membership
            WHERE membership.project_id = v_target_id
              AND membership.user_id = v_actor_id;
            IF FOUND THEN
                v_facts := pg_catalog.jsonb_build_object(
                    'member', pg_catalog.jsonb_build_object(
                        'id', v_member.id,
                        'role', v_member.role,
                        'project_id', v_member.project_id,
                        'user_id', v_member.user_id
                    )
                );
            ELSE
                v_facts := pg_catalog.jsonb_build_object('member', NULL);
            END IF;

        WHEN 'ai_counts' THEN
            IF v_operation NOT IN (
                'list_projects', 'query_projects', 'get_project',
                'get_project_projection'
            )
               OR NOT yoao_workspace_project_query_v1._has_exact_keys(
                   p_parameters, ARRAY['project_ids']::text[]
               )
               OR pg_catalog.jsonb_typeof(p_parameters->'project_ids') IS DISTINCT FROM 'array'
               OR p_status IS NOT NULL OR p_search IS NOT NULL
               OR p_type_keys IS NOT NULL OR p_data_types IS NOT NULL
               OR p_member_id IS NOT NULL OR p_project_role IS NOT NULL
               OR p_created_from IS NOT NULL OR p_created_to IS NOT NULL
               OR p_offset IS NOT NULL OR p_limit IS NOT NULL THEN
                RAISE EXCEPTION USING ERRCODE = '22023',
                    MESSAGE = 'invalid Workspace Project ai_counts step';
            END IF;
            IF EXISTS (
                SELECT 1
                FROM pg_catalog.jsonb_array_elements(p_parameters->'project_ids') AS item(value)
                WHERE pg_catalog.jsonb_typeof(item.value) IS DISTINCT FROM 'string'
                   OR (item.value #>> '{}') !~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'
            ) THEN
                RAISE EXCEPTION USING ERRCODE = '22023',
                    MESSAGE = 'invalid Workspace Project IDs';
            END IF;
            SELECT COALESCE(
                pg_catalog.array_agg((item.value #>> '{}')::uuid ORDER BY item.ordinality),
                ARRAY[]::uuid[]
            )
            INTO v_project_ids
            FROM pg_catalog.jsonb_array_elements(p_parameters->'project_ids')
                WITH ORDINALITY AS item(value, ordinality);
            SELECT COALESCE(
                pg_catalog.jsonb_agg(
                    pg_catalog.jsonb_build_object(
                        'project_id', counts.project_id,
                        'count', counts.task_count::text
                    )
                ),
                '[]'::jsonb
            )
            INTO v_facts
            FROM yoao_labeling_v1.workspace_project_query_ai_counts(v_project_ids)
                AS counts;
            v_facts := pg_catalog.jsonb_build_object('counts', v_facts);

        WHEN 'member_count' THEN
            IF v_operation NOT IN (
                'list_projects', 'query_projects', 'get_project',
                'get_project_projection'
            )
               OR NOT yoao_workspace_project_query_v1._has_exact_keys(
                   p_parameters, ARRAY['project_id']::text[]
               )
               OR pg_catalog.jsonb_typeof(p_parameters->'project_id') IS DISTINCT FROM 'string'
               OR (p_parameters->>'project_id') !~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'
               OR p_status IS NOT NULL OR p_search IS NOT NULL
               OR p_type_keys IS NOT NULL OR p_data_types IS NOT NULL
               OR p_member_id IS NOT NULL OR p_project_role IS NOT NULL
               OR p_created_from IS NOT NULL OR p_created_to IS NOT NULL
               OR p_offset IS NOT NULL OR p_limit IS NOT NULL THEN
                RAISE EXCEPTION USING ERRCODE = '22023',
                    MESSAGE = 'invalid Workspace Project member_count step';
            END IF;
            SELECT pg_catalog.count(*)::text
            INTO v_count_text
            FROM public.project_members AS membership
            WHERE membership.project_id = (p_parameters->>'project_id')::uuid;
            v_facts := pg_catalog.jsonb_build_object('count', v_count_text);

        WHEN 'pool' THEN
            IF v_operation NOT IN (
                'list_projects', 'query_projects', 'get_project',
                'get_project_projection'
            )
               OR NOT yoao_workspace_project_query_v1._has_exact_keys(
                   p_parameters, ARRAY['pool_id']::text[]
               )
               OR pg_catalog.jsonb_typeof(p_parameters->'pool_id') IS DISTINCT FROM 'string'
               OR (p_parameters->>'pool_id') !~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'
               OR p_status IS NOT NULL OR p_search IS NOT NULL
               OR p_type_keys IS NOT NULL OR p_data_types IS NOT NULL
               OR p_member_id IS NOT NULL OR p_project_role IS NOT NULL
               OR p_created_from IS NOT NULL OR p_created_to IS NOT NULL
               OR p_offset IS NOT NULL OR p_limit IS NOT NULL THEN
                RAISE EXCEPTION USING ERRCODE = '22023',
                    MESSAGE = 'invalid Workspace Project pool step';
            END IF;
            SELECT pg_catalog.jsonb_build_object(
                'legacy_instance_id', pool.legacy_instance_id
            )
            INTO v_facts
            FROM yoao_inference_v1.workspace_project_query_pool(
                (p_parameters->>'pool_id')::uuid
            ) AS pool;
            IF NOT FOUND THEN
                v_facts := pg_catalog.jsonb_build_object('legacy_instance_id', NULL);
            END IF;

        WHEN 'my_roles' THEN
            IF v_operation NOT IN (
                'list_projects', 'query_projects', 'get_project',
                'get_project_projection'
            )
               OR NOT yoao_workspace_project_query_v1._has_exact_keys(
                   p_parameters, ARRAY['project_ids']::text[]
               )
               OR pg_catalog.jsonb_typeof(p_parameters->'project_ids') IS DISTINCT FROM 'array'
               OR p_status IS NOT NULL OR p_search IS NOT NULL
               OR p_type_keys IS NOT NULL OR p_data_types IS NOT NULL
               OR p_member_id IS NOT NULL OR p_project_role IS NOT NULL
               OR p_created_from IS NOT NULL OR p_created_to IS NOT NULL
               OR p_offset IS NOT NULL OR p_limit IS NOT NULL THEN
                RAISE EXCEPTION USING ERRCODE = '22023',
                    MESSAGE = 'invalid Workspace Project my_roles step';
            END IF;
            IF EXISTS (
                SELECT 1
                FROM pg_catalog.jsonb_array_elements(p_parameters->'project_ids') AS item(value)
                WHERE pg_catalog.jsonb_typeof(item.value) IS DISTINCT FROM 'string'
                   OR (item.value #>> '{}') !~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'
            ) THEN
                RAISE EXCEPTION USING ERRCODE = '22023',
                    MESSAGE = 'invalid Workspace Project IDs';
            END IF;
            SELECT COALESCE(
                pg_catalog.array_agg((item.value #>> '{}')::uuid ORDER BY item.ordinality),
                ARRAY[]::uuid[]
            )
            INTO v_project_ids
            FROM pg_catalog.jsonb_array_elements(p_parameters->'project_ids')
                WITH ORDINALITY AS item(value, ordinality);
            SELECT COALESCE(
                pg_catalog.jsonb_agg(
                    pg_catalog.jsonb_build_object(
                        'project_id', membership.project_id,
                        'role', membership.role::text
                    )
                ),
                '[]'::jsonb
            )
            INTO v_facts
            FROM public.project_members AS membership
            WHERE membership.user_id = v_actor_id
              AND membership.project_id = ANY(v_project_ids);
            v_facts := pg_catalog.jsonb_build_object('memberships', v_facts);

        WHEN 'annotation_count' THEN
            IF v_operation <> 'project_stats'
               OR NOT yoao_workspace_project_query_v1._has_exact_keys(
                   p_parameters, ARRAY['project_ids', 'ai_only']::text[]
               )
               OR pg_catalog.jsonb_typeof(p_parameters->'project_ids') IS DISTINCT FROM 'array'
               OR pg_catalog.jsonb_typeof(p_parameters->'ai_only') IS DISTINCT FROM 'boolean'
               OR p_status IS NOT NULL OR p_search IS NOT NULL
               OR p_type_keys IS NOT NULL OR p_data_types IS NOT NULL
               OR p_member_id IS NOT NULL OR p_project_role IS NOT NULL
               OR p_created_from IS NOT NULL OR p_created_to IS NOT NULL
               OR p_offset IS NOT NULL OR p_limit IS NOT NULL THEN
                RAISE EXCEPTION USING ERRCODE = '22023',
                    MESSAGE = 'invalid Workspace Project annotation_count step';
            END IF;
            IF EXISTS (
                SELECT 1
                FROM pg_catalog.jsonb_array_elements(p_parameters->'project_ids') AS item(value)
                WHERE pg_catalog.jsonb_typeof(item.value) IS DISTINCT FROM 'string'
                   OR (item.value #>> '{}') !~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'
            ) THEN
                RAISE EXCEPTION USING ERRCODE = '22023',
                    MESSAGE = 'invalid Workspace Project IDs';
            END IF;
            SELECT COALESCE(
                pg_catalog.array_agg((item.value #>> '{}')::uuid ORDER BY item.ordinality),
                ARRAY[]::uuid[]
            )
            INTO v_project_ids
            FROM pg_catalog.jsonb_array_elements(p_parameters->'project_ids')
                WITH ORDINALITY AS item(value, ordinality);
            v_ai_only := (p_parameters->>'ai_only')::boolean;
            SELECT yoao_labeling_v1.workspace_project_query_annotation_count(
                v_project_ids, v_ai_only
            )::text INTO v_count_text;
            v_facts := pg_catalog.jsonb_build_object('count', v_count_text);

        WHEN 'task_series' THEN
            IF v_operation <> 'project_stats'
               OR NOT yoao_workspace_project_query_v1._has_exact_keys(
                   p_parameters, ARRAY['project_ids', 'bucket_ends']::text[]
               )
               OR pg_catalog.jsonb_typeof(p_parameters->'project_ids') IS DISTINCT FROM 'array'
               OR pg_catalog.jsonb_typeof(p_parameters->'bucket_ends') IS DISTINCT FROM 'array'
               OR p_status IS NOT NULL OR p_search IS NOT NULL
               OR p_type_keys IS NOT NULL OR p_data_types IS NOT NULL
               OR p_member_id IS NOT NULL OR p_project_role IS NOT NULL
               OR p_created_from IS NOT NULL OR p_created_to IS NOT NULL
               OR p_offset IS NOT NULL OR p_limit IS NOT NULL THEN
                RAISE EXCEPTION USING ERRCODE = '22023',
                    MESSAGE = 'invalid Workspace Project task_series step';
            END IF;
            IF pg_catalog.jsonb_array_length(p_parameters->'bucket_ends') <> 12 THEN
                RAISE EXCEPTION USING ERRCODE = '22023',
                    MESSAGE = 'Workspace Project task series requires twelve endpoints';
            END IF;
            IF EXISTS (
                SELECT 1
                FROM pg_catalog.jsonb_array_elements(p_parameters->'project_ids') AS item(value)
                WHERE pg_catalog.jsonb_typeof(item.value) IS DISTINCT FROM 'string'
                   OR (item.value #>> '{}') !~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'
            ) OR EXISTS (
                SELECT 1
                FROM pg_catalog.jsonb_array_elements(p_parameters->'bucket_ends') AS item(value)
                WHERE pg_catalog.jsonb_typeof(item.value) IS DISTINCT FROM 'string'
            ) THEN
                RAISE EXCEPTION USING ERRCODE = '22023',
                    MESSAGE = 'invalid Workspace Project series parameters';
            END IF;
            SELECT COALESCE(
                pg_catalog.array_agg((item.value #>> '{}')::uuid ORDER BY item.ordinality),
                ARRAY[]::uuid[]
            )
            INTO v_project_ids
            FROM pg_catalog.jsonb_array_elements(p_parameters->'project_ids')
                WITH ORDINALITY AS item(value, ordinality);
            BEGIN
                SELECT pg_catalog.array_agg((item.value #>> '{}')::timestamptz ORDER BY item.ordinality)
                INTO v_bucket_ends
                FROM pg_catalog.jsonb_array_elements(p_parameters->'bucket_ends')
                    WITH ORDINALITY AS item(value, ordinality);
            EXCEPTION WHEN invalid_text_representation
                         OR invalid_datetime_format
                         OR datetime_field_overflow THEN
                RAISE EXCEPTION USING ERRCODE = '22023',
                    MESSAGE = 'invalid Workspace Project series endpoints';
            END;
            SELECT COALESCE(
                pg_catalog.jsonb_build_object(
                    'total_data', pg_catalog.jsonb_agg(series.total_data::text ORDER BY series.bucket_index),
                    'completed', pg_catalog.jsonb_agg(series.completed::text ORDER BY series.bucket_index),
                    'pending_review', pg_catalog.jsonb_agg(series.pending_review::text ORDER BY series.bucket_index)
                ),
                pg_catalog.jsonb_build_object(
                    'total_data', '[]'::jsonb,
                    'completed', '[]'::jsonb,
                    'pending_review', '[]'::jsonb
                )
            )
            INTO v_facts
            FROM yoao_labeling_v1.workspace_project_query_task_series(
                v_project_ids, v_bucket_ends
            ) AS series;

        WHEN 'annotation_series' THEN
            IF v_operation <> 'project_stats'
               OR NOT yoao_workspace_project_query_v1._has_exact_keys(
                   p_parameters, ARRAY['project_ids', 'bucket_ends']::text[]
               )
               OR pg_catalog.jsonb_typeof(p_parameters->'project_ids') IS DISTINCT FROM 'array'
               OR pg_catalog.jsonb_typeof(p_parameters->'bucket_ends') IS DISTINCT FROM 'array'
               OR p_status IS NOT NULL OR p_search IS NOT NULL
               OR p_type_keys IS NOT NULL OR p_data_types IS NOT NULL
               OR p_member_id IS NOT NULL OR p_project_role IS NOT NULL
               OR p_created_from IS NOT NULL OR p_created_to IS NOT NULL
               OR p_offset IS NOT NULL OR p_limit IS NOT NULL THEN
                RAISE EXCEPTION USING ERRCODE = '22023',
                    MESSAGE = 'invalid Workspace Project annotation_series step';
            END IF;
            IF pg_catalog.jsonb_array_length(p_parameters->'bucket_ends') <> 12 THEN
                RAISE EXCEPTION USING ERRCODE = '22023',
                    MESSAGE = 'Workspace Project annotation series requires twelve endpoints';
            END IF;
            IF EXISTS (
                SELECT 1
                FROM pg_catalog.jsonb_array_elements(p_parameters->'project_ids') AS item(value)
                WHERE pg_catalog.jsonb_typeof(item.value) IS DISTINCT FROM 'string'
                   OR (item.value #>> '{}') !~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'
            ) OR EXISTS (
                SELECT 1
                FROM pg_catalog.jsonb_array_elements(p_parameters->'bucket_ends') AS item(value)
                WHERE pg_catalog.jsonb_typeof(item.value) IS DISTINCT FROM 'string'
            ) THEN
                RAISE EXCEPTION USING ERRCODE = '22023',
                    MESSAGE = 'invalid Workspace Project series parameters';
            END IF;
            SELECT COALESCE(
                pg_catalog.array_agg((item.value #>> '{}')::uuid ORDER BY item.ordinality),
                ARRAY[]::uuid[]
            )
            INTO v_project_ids
            FROM pg_catalog.jsonb_array_elements(p_parameters->'project_ids')
                WITH ORDINALITY AS item(value, ordinality);
            BEGIN
                SELECT pg_catalog.array_agg((item.value #>> '{}')::timestamptz ORDER BY item.ordinality)
                INTO v_bucket_ends
                FROM pg_catalog.jsonb_array_elements(p_parameters->'bucket_ends')
                    WITH ORDINALITY AS item(value, ordinality);
            EXCEPTION WHEN invalid_text_representation
                         OR invalid_datetime_format
                         OR datetime_field_overflow THEN
                RAISE EXCEPTION USING ERRCODE = '22023',
                    MESSAGE = 'invalid Workspace Project series endpoints';
            END;
            SELECT COALESCE(
                pg_catalog.jsonb_build_object(
                    'total', pg_catalog.jsonb_agg(series.total_annotations::text ORDER BY series.bucket_index),
                    'ai_derived', pg_catalog.jsonb_agg(series.ai_annotations::text ORDER BY series.bucket_index)
                ),
                pg_catalog.jsonb_build_object('total', '[]'::jsonb, 'ai_derived', '[]'::jsonb)
            )
            INTO v_facts
            FROM yoao_labeling_v1.workspace_project_query_annotation_series(
                v_project_ids, v_bucket_ends
            ) AS series;

        WHEN 'dataset_ids' THEN
            IF v_operation <> 'project_readiness'
               OR p_parameters IS NOT NULL
               OR p_status IS NOT NULL OR p_search IS NOT NULL
               OR p_type_keys IS NOT NULL OR p_data_types IS NOT NULL
               OR p_member_id IS NOT NULL OR p_project_role IS NOT NULL
               OR p_created_from IS NOT NULL OR p_created_to IS NOT NULL
               OR p_offset IS NOT NULL OR p_limit IS NOT NULL THEN
                RAISE EXCEPTION USING ERRCODE = '22023',
                    MESSAGE = 'invalid Workspace Project dataset_ids step';
            END IF;
            SELECT COALESCE(
                pg_catalog.jsonb_agg(dataset.dataset_id), '[]'::jsonb
            )
            INTO v_facts
            FROM yoao_assets_v1.workspace_project_query_dataset_ids(v_target_id) AS dataset;
            v_facts := pg_catalog.jsonb_build_object('dataset_ids', v_facts);

        WHEN 'dataset_item_count' THEN
            IF v_operation <> 'project_readiness'
               OR NOT yoao_workspace_project_query_v1._has_exact_keys(
                   p_parameters, ARRAY['dataset_ids']::text[]
               )
               OR pg_catalog.jsonb_typeof(p_parameters->'dataset_ids') IS DISTINCT FROM 'array'
               OR p_status IS NOT NULL OR p_search IS NOT NULL
               OR p_type_keys IS NOT NULL OR p_data_types IS NOT NULL
               OR p_member_id IS NOT NULL OR p_project_role IS NOT NULL
               OR p_created_from IS NOT NULL OR p_created_to IS NOT NULL
               OR p_offset IS NOT NULL OR p_limit IS NOT NULL THEN
                RAISE EXCEPTION USING ERRCODE = '22023',
                    MESSAGE = 'invalid Workspace Project dataset_item_count step';
            END IF;
            IF EXISTS (
                SELECT 1
                FROM pg_catalog.jsonb_array_elements(p_parameters->'dataset_ids') AS item(value)
                WHERE pg_catalog.jsonb_typeof(item.value) IS DISTINCT FROM 'string'
                   OR (item.value #>> '{}') !~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'
            ) THEN
                RAISE EXCEPTION USING ERRCODE = '22023',
                    MESSAGE = 'invalid Workspace Project dataset IDs';
            END IF;
            SELECT COALESCE(
                pg_catalog.array_agg((item.value #>> '{}')::uuid ORDER BY item.ordinality),
                ARRAY[]::uuid[]
            )
            INTO v_dataset_ids
            FROM pg_catalog.jsonb_array_elements(p_parameters->'dataset_ids')
                WITH ORDINALITY AS item(value, ordinality);
            SELECT yoao_assets_v1.workspace_project_query_dataset_item_count(
                v_dataset_ids
            )::text INTO v_count_text;
            v_facts := pg_catalog.jsonb_build_object('count', v_count_text);

        WHEN 'linked_task_count' THEN
            IF v_operation <> 'project_readiness'
               OR NOT yoao_workspace_project_query_v1._has_exact_keys(
                   p_parameters, ARRAY['dataset_ids']::text[]
               )
               OR pg_catalog.jsonb_typeof(p_parameters->'dataset_ids') IS DISTINCT FROM 'array'
               OR p_status IS NOT NULL OR p_search IS NOT NULL
               OR p_type_keys IS NOT NULL OR p_data_types IS NOT NULL
               OR p_member_id IS NOT NULL OR p_project_role IS NOT NULL
               OR p_created_from IS NOT NULL OR p_created_to IS NOT NULL
               OR p_offset IS NOT NULL OR p_limit IS NOT NULL THEN
                RAISE EXCEPTION USING ERRCODE = '22023',
                    MESSAGE = 'invalid Workspace Project linked_task_count step';
            END IF;
            IF EXISTS (
                SELECT 1
                FROM pg_catalog.jsonb_array_elements(p_parameters->'dataset_ids') AS item(value)
                WHERE pg_catalog.jsonb_typeof(item.value) IS DISTINCT FROM 'string'
                   OR (item.value #>> '{}') !~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'
            ) THEN
                RAISE EXCEPTION USING ERRCODE = '22023',
                    MESSAGE = 'invalid Workspace Project dataset IDs';
            END IF;
            SELECT COALESCE(
                pg_catalog.array_agg((item.value #>> '{}')::uuid ORDER BY item.ordinality),
                ARRAY[]::uuid[]
            )
            INTO v_dataset_ids
            FROM pg_catalog.jsonb_array_elements(p_parameters->'dataset_ids')
                WITH ORDINALITY AS item(value, ordinality);
            SELECT yoao_labeling_v1.workspace_project_query_linked_task_count(
                v_target_id, v_dataset_ids
            )::text INTO v_count_text;
            v_facts := pg_catalog.jsonb_build_object('count', v_count_text);

        WHEN 'task_count' THEN
            IF v_operation <> 'project_readiness'
               OR p_parameters IS NOT NULL
               OR p_status IS NOT NULL OR p_search IS NOT NULL
               OR p_type_keys IS NOT NULL OR p_data_types IS NOT NULL
               OR p_member_id IS NOT NULL OR p_project_role IS NOT NULL
               OR p_created_from IS NOT NULL OR p_created_to IS NOT NULL
               OR p_offset IS NOT NULL OR p_limit IS NOT NULL THEN
                RAISE EXCEPTION USING ERRCODE = '22023',
                    MESSAGE = 'invalid Workspace Project task_count step';
            END IF;
            SELECT yoao_labeling_v1.workspace_project_query_task_count(v_target_id)::text
            INTO v_count_text;
            v_facts := pg_catalog.jsonb_build_object('count', v_count_text);

        WHEN 'job_counts' THEN
            IF v_operation <> 'project_readiness'
               OR p_parameters IS NOT NULL
               OR p_status IS NOT NULL OR p_search IS NOT NULL
               OR p_type_keys IS NOT NULL OR p_data_types IS NOT NULL
               OR p_member_id IS NOT NULL OR p_project_role IS NOT NULL
               OR p_created_from IS NOT NULL OR p_created_to IS NOT NULL
               OR p_offset IS NOT NULL OR p_limit IS NOT NULL THEN
                RAISE EXCEPTION USING ERRCODE = '22023',
                    MESSAGE = 'invalid Workspace Project job_counts step';
            END IF;
            SELECT COALESCE(
                pg_catalog.jsonb_agg(
                    pg_catalog.jsonb_build_object(
                        'status', jobs.status,
                        'count', jobs.job_count::text
                    )
                ),
                '[]'::jsonb
            )
            INTO v_facts
            FROM yoao_jobs_v1.workspace_project_query_job_status_counts(v_target_id) AS jobs;
            v_facts := pg_catalog.jsonb_build_object('statuses', v_facts);

        WHEN 'latest_job_status' THEN
            IF v_operation <> 'project_readiness'
               OR p_parameters IS NOT NULL
               OR p_status IS NOT NULL OR p_search IS NOT NULL
               OR p_type_keys IS NOT NULL OR p_data_types IS NOT NULL
               OR p_member_id IS NOT NULL OR p_project_role IS NOT NULL
               OR p_created_from IS NOT NULL OR p_created_to IS NOT NULL
               OR p_offset IS NOT NULL OR p_limit IS NOT NULL THEN
                RAISE EXCEPTION USING ERRCODE = '22023',
                    MESSAGE = 'invalid Workspace Project latest_job_status step';
            END IF;
            SELECT pg_catalog.jsonb_build_object('status', latest.status)
            INTO v_facts
            FROM yoao_jobs_v1.workspace_project_query_latest_job_status(v_target_id)
                AS latest;
            IF NOT FOUND THEN
                v_facts := pg_catalog.jsonb_build_object('status', NULL);
            END IF;

        WHEN 'batches' THEN
            IF v_operation <> 'project_readiness'
               OR p_parameters IS NOT NULL
               OR p_status IS NOT NULL OR p_search IS NOT NULL
               OR p_type_keys IS NOT NULL OR p_data_types IS NOT NULL
               OR p_member_id IS NOT NULL OR p_project_role IS NOT NULL
               OR p_created_from IS NOT NULL OR p_created_to IS NOT NULL
               OR p_offset IS NOT NULL OR p_limit IS NOT NULL THEN
                RAISE EXCEPTION USING ERRCODE = '22023',
                    MESSAGE = 'invalid Workspace Project batches step';
            END IF;
            SELECT COALESCE(
                pg_catalog.jsonb_agg(
                    pg_catalog.jsonb_build_object(
                        'id', batch.id,
                        'status', batch.status,
                        'annotator_id', batch.annotator_id,
                        'reviewer_id', batch.reviewer_id
                    )
                ),
                '[]'::jsonb
            )
            INTO v_facts
            FROM yoao_labeling_v1.workspace_project_query_batches(v_target_id) AS batch;
            v_facts := pg_catalog.jsonb_build_object('batches', v_facts);

        WHEN 'batch_task_counts' THEN
            IF v_operation <> 'project_readiness'
               OR p_parameters IS NOT NULL
               OR p_status IS NOT NULL OR p_search IS NOT NULL
               OR p_type_keys IS NOT NULL OR p_data_types IS NOT NULL
               OR p_member_id IS NOT NULL OR p_project_role IS NOT NULL
               OR p_created_from IS NOT NULL OR p_created_to IS NOT NULL
               OR p_offset IS NOT NULL OR p_limit IS NOT NULL THEN
                RAISE EXCEPTION USING ERRCODE = '22023',
                    MESSAGE = 'invalid Workspace Project batch_task_counts step';
            END IF;
            SELECT COALESCE(
                pg_catalog.jsonb_agg(
                    pg_catalog.jsonb_build_object(
                        'batch_id', counts.batch_id,
                        'count', counts.task_count::text
                    )
                ),
                '[]'::jsonb
            )
            INTO v_facts
            FROM yoao_labeling_v1.workspace_project_query_batch_task_counts(v_target_id)
                AS counts;
            v_facts := pg_catalog.jsonb_build_object('batch_task_counts', v_facts);

        WHEN 'active_members' THEN
            IF v_operation <> 'project_readiness'
               OR p_parameters IS NOT NULL
               OR p_status IS NOT NULL OR p_search IS NOT NULL
               OR p_type_keys IS NOT NULL OR p_data_types IS NOT NULL
               OR p_member_id IS NOT NULL OR p_project_role IS NOT NULL
               OR p_created_from IS NOT NULL OR p_created_to IS NOT NULL
               OR p_offset IS NOT NULL OR p_limit IS NOT NULL THEN
                RAISE EXCEPTION USING ERRCODE = '22023',
                    MESSAGE = 'invalid Workspace Project active_members step';
            END IF;
            WITH memberships AS MATERIALIZED (
                SELECT member.user_id, member.role::text AS project_role
                FROM public.project_members AS member
                WHERE member.project_id = v_target_id
            ),
            member_ids AS MATERIALIZED (
                SELECT COALESCE(
                    pg_catalog.array_agg(DISTINCT membership.user_id),
                    ARRAY[]::uuid[]
                ) AS ids
                FROM memberships AS membership
            ),
            accounts AS MATERIALIZED (
                SELECT account.id, account.is_active
                FROM yoao_identity_v1.read_workspace_membership_accounts(
                    (SELECT member_ids.ids FROM member_ids)
                ) AS account
            )
            SELECT COALESCE(
                pg_catalog.jsonb_agg(
                    pg_catalog.jsonb_build_object(
                        'user_id', membership.user_id,
                        'project_role', membership.project_role
                    )
                ),
                '[]'::jsonb
            )
            INTO v_facts
            FROM memberships AS membership
            JOIN accounts AS account ON account.id = membership.user_id
            WHERE account.is_active IS TRUE;
            v_facts := pg_catalog.jsonb_build_object('members', v_facts);

        WHEN 'projection_row' THEN
            IF v_operation <> 'get_project_projection'
               OR p_parameters IS NOT NULL
               OR p_status IS NOT NULL OR p_search IS NOT NULL
               OR p_type_keys IS NOT NULL OR p_data_types IS NOT NULL
               OR p_member_id IS NOT NULL OR p_project_role IS NOT NULL
               OR p_created_from IS NOT NULL OR p_created_to IS NOT NULL
               OR p_offset IS NOT NULL OR p_limit IS NOT NULL THEN
                RAISE EXCEPTION USING ERRCODE = '22023',
                    MESSAGE = 'invalid Workspace Project projection_row step';
            END IF;
            v_evidence_source := v_evidence->>'source';
            IF v_evidence_source = 'configuration' THEN
                IF NOT yoao_workspace_project_query_v1._has_exact_keys(
                    v_evidence,
                    ARRAY['source', 'operation_id', 'operation']::text[]
                )
                   OR pg_catalog.jsonb_typeof(v_evidence->'operation_id') IS DISTINCT FROM 'string'
                   OR (v_evidence->>'operation_id') !~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'
                   OR v_evidence->>'operation' NOT IN ('create_project', 'update_project') THEN
                    RAISE EXCEPTION USING ERRCODE = '22023',
                        MESSAGE = 'invalid Workspace Project configuration evidence';
                END IF;
                v_evidence_operation_id := (v_evidence->>'operation_id')::uuid;
                v_evidence_operation := v_evidence->>'operation';
                SELECT receipt.actor_id, receipt.operation, receipt.target_id, receipt.result
                INTO v_receipt
                FROM public.workspace_configuration_operation_receipts AS receipt
                WHERE receipt.operation_id = v_evidence_operation_id;
                v_receipt_found := FOUND;
                IF NOT v_receipt_found THEN
                    RAISE EXCEPTION USING ERRCODE = '22023',
                        MESSAGE = 'Workspace Project configuration receipt does not bind this projection';
                END IF;
                IF v_receipt.actor_id IS DISTINCT FROM v_actor_id
                   OR v_receipt.operation IS DISTINCT FROM v_evidence_operation
                   OR (v_evidence_operation = 'update_project'
                       AND v_receipt.target_id IS DISTINCT FROM v_target_id)
                   OR (v_evidence_operation = 'create_project'
                       AND v_receipt.target_id IS NOT NULL)
                   OR pg_catalog.jsonb_typeof(v_receipt.result) IS DISTINCT FROM 'object'
                   OR pg_catalog.jsonb_typeof(v_receipt.result->'resource_id') IS DISTINCT FROM 'string'
                   OR (v_receipt.result->>'resource_id') !~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$' THEN
                    RAISE EXCEPTION USING ERRCODE = '22023',
                        MESSAGE = 'Workspace Project configuration receipt does not bind this projection';
                END IF;
                IF (v_receipt.result->>'resource_id')::uuid IS DISTINCT FROM v_target_id THEN
                    RAISE EXCEPTION USING ERRCODE = '22023',
                        MESSAGE = 'Workspace Project configuration receipt does not bind this projection';
                END IF;
            ELSIF v_evidence_source = 'owner_transfer' THEN
                IF NOT yoao_workspace_project_query_v1._has_exact_keys(
                    v_evidence,
                    ARRAY[
                        'source', 'operation_id', 'new_owner_id'
                    ]::text[]
                )
                   OR pg_catalog.jsonb_typeof(v_evidence->'operation_id') IS DISTINCT FROM 'string'
                   OR (v_evidence->>'operation_id') !~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'
                   OR pg_catalog.jsonb_typeof(v_evidence->'new_owner_id') IS DISTINCT FROM 'string'
                   OR (v_evidence->>'new_owner_id') !~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$' THEN
                    RAISE EXCEPTION USING ERRCODE = '22023',
                        MESSAGE = 'invalid Workspace Project owner-transfer evidence';
                END IF;
                v_evidence_operation_id := (v_evidence->>'operation_id')::uuid;
                v_evidence_new_owner_id := (v_evidence->>'new_owner_id')::uuid;
                SELECT receipt.actor_id, receipt.project_id, receipt.new_owner_id, receipt.result
                INTO v_receipt
                FROM public.workspace_owner_transfer_operation_receipts AS receipt
                WHERE receipt.operation_id = v_evidence_operation_id;
                v_receipt_found := FOUND;
                IF NOT v_receipt_found THEN
                    RAISE EXCEPTION USING ERRCODE = '22023',
                        MESSAGE = 'Workspace Project transfer receipt does not bind this projection';
                END IF;
                IF v_receipt.actor_id IS DISTINCT FROM v_actor_id
                   OR v_receipt.project_id IS DISTINCT FROM v_target_id
                   OR v_receipt.new_owner_id IS DISTINCT FROM v_evidence_new_owner_id
                   OR NOT yoao_workspace_project_query_v1._has_exact_keys(
                       v_receipt.result,
                       ARRAY[
                           'schema', 'ok', 'operation_id', 'actor_id', 'project_id',
                           'new_owner_id', 'data'
                       ]::text[]
                   )
                   OR pg_catalog.jsonb_typeof(v_receipt.result->'schema') IS DISTINCT FROM 'string'
                   OR v_receipt.result->>'schema' IS DISTINCT FROM 'aap-workspace-owner-transfer/v1'
                   OR v_receipt.result->'ok' IS DISTINCT FROM 'true'::jsonb
                   OR pg_catalog.jsonb_typeof(v_receipt.result->'operation_id') IS DISTINCT FROM 'string'
                   OR (v_receipt.result->>'operation_id') IS DISTINCT FROM v_evidence_operation_id::text
                   OR pg_catalog.jsonb_typeof(v_receipt.result->'actor_id') IS DISTINCT FROM 'string'
                   OR (v_receipt.result->>'actor_id') IS DISTINCT FROM v_actor_id::text
                   OR pg_catalog.jsonb_typeof(v_receipt.result->'project_id') IS DISTINCT FROM 'string'
                   OR (v_receipt.result->>'project_id') IS DISTINCT FROM v_target_id::text
                   OR pg_catalog.jsonb_typeof(v_receipt.result->'new_owner_id') IS DISTINCT FROM 'string'
                   OR (v_receipt.result->>'new_owner_id') IS DISTINCT FROM v_evidence_new_owner_id::text THEN
                    RAISE EXCEPTION USING ERRCODE = '22023',
                        MESSAGE = 'Workspace Project transfer receipt does not bind this projection';
                END IF;
                v_transfer_result_data := v_receipt.result->'data';
                IF NOT yoao_workspace_project_query_v1._has_exact_keys(
                    v_transfer_result_data,
                    ARRAY['previous_owner_id', 'updated_at', 'changed']::text[]
                )
                   OR pg_catalog.jsonb_typeof(v_transfer_result_data->'previous_owner_id') NOT IN ('null', 'string')
                   OR (pg_catalog.jsonb_typeof(v_transfer_result_data->'previous_owner_id') = 'string'
                       AND (v_transfer_result_data->>'previous_owner_id') !~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$')
                   OR pg_catalog.jsonb_typeof(v_transfer_result_data->'updated_at') IS DISTINCT FROM 'string'
                   OR pg_catalog.jsonb_typeof(v_transfer_result_data->'changed') IS DISTINCT FROM 'boolean' THEN
                    RAISE EXCEPTION USING ERRCODE = '22023',
                        MESSAGE = 'Workspace Project transfer result data is invalid';
                END IF;
                IF pg_catalog.jsonb_typeof(v_transfer_result_data->'previous_owner_id') = 'string' THEN
                    v_transfer_previous_owner_id :=
                        (v_transfer_result_data->>'previous_owner_id')::uuid;
                ELSE
                    v_transfer_previous_owner_id := NULL;
                END IF;
                BEGIN
                    v_transfer_updated_at :=
                        (v_transfer_result_data->>'updated_at')::timestamptz;
                EXCEPTION WHEN invalid_text_representation
                             OR invalid_datetime_format
                             OR datetime_field_overflow THEN
                    RAISE EXCEPTION USING ERRCODE = '22023',
                        MESSAGE = 'Workspace Project transfer result timestamp is invalid';
                END;
                IF NOT pg_catalog.isfinite(v_transfer_updated_at) THEN
                    RAISE EXCEPTION USING ERRCODE = '22023',
                        MESSAGE = 'Workspace Project transfer result timestamp is invalid';
                END IF;
                v_transfer_changed :=
                    (v_transfer_result_data->>'changed')::boolean;
                IF v_transfer_changed IS DISTINCT FROM
                   (v_transfer_previous_owner_id IS DISTINCT FROM v_evidence_new_owner_id) THEN
                    RAISE EXCEPTION USING ERRCODE = '22023',
                        MESSAGE = 'Workspace Project transfer result change flag is invalid';
                END IF;
            ELSIF v_evidence_source = 'class_rename' THEN
                IF NOT yoao_workspace_project_query_v1._has_exact_keys(
                    v_evidence,
                    ARRAY[
                        'source', 'operation_id', 'source_operation', 'actor_id',
                        'project_id', 'owner_id', 'platform_role', 'is_active'
                    ]::text[]
                )
                   OR pg_catalog.jsonb_typeof(v_evidence->'operation_id') IS DISTINCT FROM 'string'
                   OR (v_evidence->>'operation_id') !~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'
                   OR v_evidence->>'source_operation' IS DISTINCT FROM 'rename_class'
                   OR pg_catalog.jsonb_typeof(v_evidence->'actor_id') IS DISTINCT FROM 'string'
                   OR (v_evidence->>'actor_id') !~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'
                   OR pg_catalog.jsonb_typeof(v_evidence->'project_id') IS DISTINCT FROM 'string'
                   OR (v_evidence->>'project_id') !~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'
                   OR pg_catalog.jsonb_typeof(v_evidence->'owner_id') IS DISTINCT FROM 'string'
                   OR (v_evidence->>'owner_id') !~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'
                   OR pg_catalog.jsonb_typeof(v_evidence->'platform_role') IS DISTINCT FROM 'string'
                   OR pg_catalog.jsonb_typeof(v_evidence->'is_active') IS DISTINCT FROM 'boolean' THEN
                    RAISE EXCEPTION USING ERRCODE = '22023',
                        MESSAGE = 'invalid Workspace Project class-rename evidence';
                END IF;
                v_evidence_operation_id := (v_evidence->>'operation_id')::uuid;
                v_evidence_actor_id := (v_evidence->>'actor_id')::uuid;
                v_evidence_project_id := (v_evidence->>'project_id')::uuid;
                v_evidence_owner_id := (v_evidence->>'owner_id')::uuid;
                v_evidence_role := v_evidence->>'platform_role';
                v_evidence_active := (v_evidence->>'is_active')::boolean;
                IF v_evidence_actor_id IS DISTINCT FROM v_actor_id
                   OR v_evidence_project_id IS DISTINCT FROM v_target_id
                   OR NOT v_evidence_active
                   OR NOT (
                       v_evidence_role = 'super_admin'
                       OR (v_evidence_role = 'project_admin'
                           AND v_evidence_owner_id = v_evidence_actor_id)
                   ) THEN
                    RAISE EXCEPTION USING ERRCODE = '22023',
                        MESSAGE = 'Workspace Project class-rename context does not authorize this projection';
                END IF;
            ELSE
                RAISE EXCEPTION USING ERRCODE = '22023',
                    MESSAGE = 'invalid Workspace Project projection evidence source';
            END IF;

        ELSE
            NULL;
    END CASE;

    IF p_action IN (
        'list_rows', 'visible_rows', 'get_row', 'projection_row', 'search_rows'
    ) THEN
        IF p_action <> 'list_rows' AND p_parameters IS NOT NULL THEN
            RAISE EXCEPTION USING ERRCODE = '22023',
                MESSAGE = 'Workspace Project row actions do not accept parameters';
        END IF;
        IF p_action = 'list_rows' THEN
            IF v_operation NOT IN ('list_projects', 'query_projects') THEN
                RAISE EXCEPTION USING ERRCODE = '22023',
                    MESSAGE = 'Project list action does not match operation';
            END IF;
        ELSIF p_action = 'search_rows' THEN
            IF v_operation <> 'search_projects'
               OR p_status IS NOT NULL
               OR p_type_keys IS NOT NULL OR p_data_types IS NOT NULL
               OR p_member_id IS NOT NULL OR p_project_role IS NOT NULL
               OR p_created_from IS NOT NULL OR p_created_to IS NOT NULL
               OR p_offset IS NOT NULL THEN
                RAISE EXCEPTION USING ERRCODE = '22023',
                    MESSAGE = 'invalid Workspace Project search-row binds';
            END IF;
        ELSIF p_status IS NOT NULL OR p_search IS NOT NULL
           OR p_type_keys IS NOT NULL OR p_data_types IS NOT NULL
           OR p_member_id IS NOT NULL OR p_project_role IS NOT NULL
           OR p_created_from IS NOT NULL OR p_created_to IS NOT NULL
           OR p_offset IS NOT NULL OR p_limit IS NOT NULL THEN
            RAISE EXCEPTION USING ERRCODE = '22023',
                MESSAGE = 'unused Workspace Project query binds must be null';
        END IF;

            IF p_action = 'list_rows' THEN
                WITH selected_projects AS MATERIALIZED (
                    SELECT project.id,
                           project.created_at,
                           project.updated_at,
                           pg_catalog.jsonb_build_object(
                               'id', project.id,
                               'organization_id', project.organization_id,
                               'display_id', project.display_id,
                               'name', project.name,
                               'type_label', project.type_label,
                               'type_key', project.type_key,
                               'data_type', project.data_type,
                               'owner_id', project.owner_id,
                               'status', project.status,
                               'ai_enabled', project.ai_enabled,
                               'ml_backend_pool_id', project.ml_backend_pool_id,
                               'default_variants', project.default_variants::text,
                               'preannotate_pipeline', project.preannotate_pipeline::text,
                               'label_config', project.label_config::text,
                               'tool_bindings', project.tool_bindings::text,
                               'sampling', project.sampling,
                               'maximum_annotations', project.maximum_annotations,
                               'show_overlap_first', project.show_overlap_first,
                               'iou_dedup_threshold', project.iou_dedup_threshold::double precision::text,
                               'box_threshold', project.box_threshold::double precision::text,
                               'text_threshold', project.text_threshold::double precision::text,
                               'ai_interactive_enabled', project.ai_interactive_enabled,
                               'raster_mask_native_editing_enabled', project.raster_mask_native_editing_enabled,
                               'mask_qc_config', project.mask_qc_config::text,
                               'point_cloud_quality_config', project.point_cloud_quality_config::text,
                               'rendering_config', project.rendering_config::text,
                               'annotation_guide', project.annotation_guide,
                               'guide_assets', project.guide_assets::text,
                               'guide_assets_revision', project.guide_assets_revision,
                               'model_version', project.model_version,
                               'task_lock_ttl_seconds', project.task_lock_ttl_seconds,
                               'video_sampling', project.video_sampling::text,
                               'video_collaboration', project.video_collaboration::text,
                               'scene_mode', project.scene_mode,
                               'prefer_same_scene_continuation', project.prefer_same_scene_continuation,
                               'scene_continuation_window_min', project.scene_continuation_window_min,
                               'due_date', pg_catalog.to_json(project.due_date),
                               'created_at', pg_catalog.to_json(project.created_at),
                               'updated_at', pg_catalog.to_json(project.updated_at)
                           ) AS workspace_fields
                    FROM public.projects AS project
                    WHERE (
                        v_actor_role = 'super_admin'
                        OR (v_actor_role = 'project_admin'
                            AND project.owner_id = v_actor_id)
                        OR EXISTS (
                            SELECT 1
                            FROM public.project_members AS membership
                            WHERE membership.project_id = project.id
                              AND membership.user_id = v_actor_id
                        )
                    )
                      AND (COALESCE(p_status, '') = '' OR project.status = p_status)
                      AND (COALESCE(p_search, '') = '' OR project.name ILIKE '%' || p_search || '%')
                      AND (COALESCE(pg_catalog.cardinality(p_type_keys), 0) = 0
                           OR project.type_key = ANY(p_type_keys))
                      AND (COALESCE(pg_catalog.cardinality(p_data_types), 0) = 0
                           OR project.data_type = ANY(p_data_types))
                      AND (p_member_id IS NULL OR EXISTS (
                          SELECT 1
                          FROM public.project_members AS member_filter
                          WHERE member_filter.project_id = project.id
                            AND member_filter.user_id = p_member_id
                      ))
                      AND (COALESCE(p_project_role, '') = '' OR EXISTS (
                          SELECT 1
                          FROM public.project_members AS role_filter
                          WHERE role_filter.project_id = project.id
                            AND role_filter.user_id = v_actor_id
                            AND role_filter.role = p_project_role
                      ))
                      AND (p_created_from IS NULL OR project.created_at >= p_created_from)
                      AND (p_created_to IS NULL OR project.created_at <= p_created_to)
                      AND (
                          v_after_created_at IS NULL
                          OR (project.created_at, project.id) < (v_after_created_at, v_after_id)
                      )
                    ORDER BY project.created_at DESC, project.id DESC
                    LIMIT p_limit
                ),
                selected_ids AS MATERIALIZED (
                    SELECT pg_catalog.array_agg(
                        selected.id ORDER BY selected.created_at DESC, selected.id DESC
                    ) AS ids
                    FROM selected_projects AS selected
                    HAVING pg_catalog.count(*) > 0
                ),
                labeling_counters AS MATERIALIZED (
                    SELECT counter.*
                    FROM selected_ids AS selected
                    CROSS JOIN LATERAL
                        yoao_labeling_v1.workspace_project_query_counters(selected.ids)
                        AS counter
                ),
                row_facts AS MATERIALIZED (
                    SELECT selected.id,
                           selected.created_at,
                           selected.updated_at,
                           yoao_workspace_project_query_v1._project_row_json(
                               selected.workspace_fields,
                               counter.total_tasks,
                               counter.completed_tasks,
                               counter.review_tasks,
                               counter.in_progress_tasks,
                               counter.batch_summary::text
                           ) AS row_json
                    FROM selected_projects AS selected
                    JOIN labeling_counters AS counter
                      ON counter.project_id = selected.id
                )
                SELECT COALESCE(
                    pg_catalog.jsonb_agg(
                        row_facts.row_json::jsonb
                        ORDER BY row_facts.created_at DESC, row_facts.id DESC
                    ),
                    '[]'::jsonb
                )
                INTO v_result
                FROM row_facts;
            ELSE
                WITH selected_projects AS MATERIALIZED (
                    SELECT project.id,
                           project.created_at,
                           project.updated_at,
                           pg_catalog.jsonb_build_object(
                               'id', project.id,
                               'organization_id', project.organization_id,
                               'display_id', project.display_id,
                               'name', project.name,
                               'type_label', project.type_label,
                               'type_key', project.type_key,
                               'data_type', project.data_type,
                               'owner_id', project.owner_id,
                               'status', project.status,
                               'ai_enabled', project.ai_enabled,
                               'ml_backend_pool_id', project.ml_backend_pool_id,
                               'default_variants', project.default_variants::text,
                               'preannotate_pipeline', project.preannotate_pipeline::text,
                               'label_config', project.label_config::text,
                               'tool_bindings', project.tool_bindings::text,
                               'sampling', project.sampling,
                               'maximum_annotations', project.maximum_annotations,
                               'show_overlap_first', project.show_overlap_first,
                               'iou_dedup_threshold', project.iou_dedup_threshold::double precision::text,
                               'box_threshold', project.box_threshold::double precision::text,
                               'text_threshold', project.text_threshold::double precision::text,
                               'ai_interactive_enabled', project.ai_interactive_enabled,
                               'raster_mask_native_editing_enabled', project.raster_mask_native_editing_enabled,
                               'mask_qc_config', project.mask_qc_config::text,
                               'point_cloud_quality_config', project.point_cloud_quality_config::text,
                               'rendering_config', project.rendering_config::text,
                               'annotation_guide', project.annotation_guide,
                               'guide_assets', project.guide_assets::text,
                               'guide_assets_revision', project.guide_assets_revision,
                               'model_version', project.model_version,
                               'task_lock_ttl_seconds', project.task_lock_ttl_seconds,
                               'video_sampling', project.video_sampling::text,
                               'video_collaboration', project.video_collaboration::text,
                               'scene_mode', project.scene_mode,
                               'prefer_same_scene_continuation', project.prefer_same_scene_continuation,
                               'scene_continuation_window_min', project.scene_continuation_window_min,
                               'due_date', pg_catalog.to_json(project.due_date),
                               'created_at', pg_catalog.to_json(project.created_at),
                               'updated_at', pg_catalog.to_json(project.updated_at)
                           ) AS workspace_fields
                    FROM public.projects AS project
                    WHERE (
                        (
                            p_action = 'visible_rows'
                            AND (
                                v_actor_role = 'super_admin'
                                OR (v_actor_role = 'project_admin'
                                    AND project.owner_id = v_actor_id)
                                OR EXISTS (
                                    SELECT 1
                                    FROM public.project_members AS membership
                                    WHERE membership.project_id = project.id
                                      AND membership.user_id = v_actor_id
                                )
                            )
                        )
                        OR (
                            p_action = 'search_rows'
                            AND (
                                v_actor_role = 'super_admin'
                                OR (v_actor_role = 'project_admin'
                                    AND project.owner_id = v_actor_id)
                                OR EXISTS (
                                    SELECT 1
                                    FROM public.project_members AS membership
                                    WHERE membership.project_id = project.id
                                      AND membership.user_id = v_actor_id
                                )
                            )
                            AND project.name ILIKE '%' || p_search || '%'
                        )
                        OR (
                            p_action IN ('get_row', 'projection_row')
                            AND project.id = v_target_id
                        )
                    )
                    ORDER BY
                        CASE WHEN p_action = 'search_rows' THEN project.updated_at END DESC
                    LIMIT CASE
                        WHEN p_action = 'search_rows' THEN p_limit
                        ELSE NULL
                    END
                ),
                selected_ids AS MATERIALIZED (
                    SELECT pg_catalog.array_agg(
                        selected.id ORDER BY selected.created_at DESC, selected.id DESC
                    ) AS ids
                    FROM selected_projects AS selected
                    HAVING pg_catalog.count(*) > 0
                ),
                labeling_counters AS MATERIALIZED (
                    SELECT counter.*
                    FROM selected_ids AS selected
                    CROSS JOIN LATERAL
                        yoao_labeling_v1.workspace_project_query_counters(selected.ids)
                        AS counter
                ),
                row_facts AS MATERIALIZED (
                    SELECT selected.id,
                           selected.created_at,
                           selected.updated_at,
                           yoao_workspace_project_query_v1._project_row_json(
                               selected.workspace_fields,
                               counter.total_tasks,
                               counter.completed_tasks,
                               counter.review_tasks,
                               counter.in_progress_tasks,
                               counter.batch_summary::text
                           ) AS row_json
                    FROM selected_projects AS selected
                    JOIN labeling_counters AS counter
                      ON counter.project_id = selected.id
                )
                SELECT COALESCE(
                    pg_catalog.jsonb_agg(
                        row_facts.row_json::jsonb
                        ORDER BY
                            CASE WHEN p_action = 'search_rows' THEN row_facts.updated_at END DESC
                    ),
                    '[]'::jsonb
                )
                INTO v_result
                FROM row_facts;
            END IF;
            v_rows_json := v_result::text;
            IF p_action IN ('get_row', 'projection_row') THEN
                IF pg_catalog.jsonb_array_length(v_result) = 0 THEN
                    v_row_json := NULL;
                ELSE
                    v_row_json := (v_result->0)::text;
                END IF;
                v_facts := pg_catalog.jsonb_build_object(
                    'row_json', CASE
                        WHEN v_row_json IS NULL THEN NULL
                        ELSE pg_catalog.to_jsonb(v_row_json)
                    END
                );
            ELSE
                v_facts := pg_catalog.jsonb_build_object('rows_json', v_rows_json);
            END IF;
    END IF;

    RETURN pg_catalog.jsonb_build_object(
        'schema', 'aap-workspace-project-query/v1',
        'request', p_request,
        'action', p_action,
        'parameters', p_parameters,
        'facts', v_facts
    );
END;
$function$;
