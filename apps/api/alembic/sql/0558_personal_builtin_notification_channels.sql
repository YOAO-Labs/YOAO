DO $alter_channels$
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
              OR pg_catalog.pg_get_constraintdef(c.oid) LIKE '%auth_token_ciphertext%'
          )
    LOOP
        EXECUTE pg_catalog.format(
            'ALTER TABLE yoao_notifications_v1.notification_channels DROP CONSTRAINT %I',
            v_conname
        );
    END LOOP;
END
$alter_channels$;
-- aap-statement-break
ALTER TABLE yoao_notifications_v1.notification_channels
    ADD COLUMN IF NOT EXISTS builtin_driver text;
-- aap-statement-break
ALTER TABLE yoao_notifications_v1.notification_channels
    ADD CONSTRAINT chk_notification_channels_mode
        CHECK (mode IN ('direct', 'managed', 'builtin_personal')),
    ADD CONSTRAINT chk_notification_channels_builtin_driver
        CHECK (
            (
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
            OR (mode <> 'builtin_personal' AND builtin_driver IS NULL)
        ),
    ADD CONSTRAINT chk_notification_channels_auth_token
        CHECK (
            (mode = 'builtin_personal' AND auth_token_ciphertext IS NULL)
            OR (
                mode <> 'builtin_personal'
                AND (
                    (status = 'retired' AND auth_token_ciphertext IS NULL)
                    OR (status <> 'retired' AND auth_token_ciphertext IS NOT NULL)
                )
            )
        );
-- aap-statement-break
ALTER TABLE yoao_notifications_v1.user_notification_channel_bindings
    ADD COLUMN IF NOT EXISTS secret_ciphertext text,
    ADD COLUMN IF NOT EXISTS secret_hint text,
    ADD COLUMN IF NOT EXISTS next_dispatch_at timestamptz NOT NULL DEFAULT pg_catalog.clock_timestamp();
-- aap-statement-break
ALTER TABLE yoao_notifications_v1.user_notification_channel_bindings
    DROP CONSTRAINT IF EXISTS chk_user_channel_binding_secret_hint;
-- aap-statement-break
ALTER TABLE yoao_notifications_v1.user_notification_channel_bindings
    ADD CONSTRAINT chk_user_channel_binding_secret_hint
        CHECK (secret_hint IS NULL OR pg_catalog.char_length(secret_hint) <= 128);
-- aap-statement-break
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
        'endpoint_url', p_row.endpoint_url,
        'auth_token_sha256', p_row.auth_token_sha256,
        'protocol_version', p_row.protocol_version,
        'capabilities', p_row.capabilities,
        'address_schema', p_row.address_schema,
        'manifest', p_row.manifest,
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
-- aap-statement-break
REVOKE ALL ON FUNCTION yoao_notifications_v1._channel_public_projection(
    yoao_notifications_v1.notification_channels
) FROM PUBLIC;
-- aap-statement-break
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
        'activate', 'disable', 'retire', 'update'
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
    IF v_row.revision <> v_expected_rev THEN
        RETURN pg_catalog.jsonb_build_object(
            'ok', false,
            'error', 'revision_conflict',
            'current_revision', v_row.revision
        );
    END IF;

    IF v_action = 'activate' THEN
        IF v_row.status NOT IN ('prepared', 'disabled') THEN
            RETURN pg_catalog.jsonb_build_object('ok', false, 'error', 'invalid_transition');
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

    ELSIF v_action = 'retire' THEN
        IF v_row.mode = 'builtin_personal' OR v_row.status NOT IN ('prepared', 'disabled') THEN
            RETURN pg_catalog.jsonb_build_object('ok', false, 'error', 'invalid_transition');
        END IF;
        UPDATE yoao_notifications_v1.notification_channels
        SET status = 'retired',
            auth_token_ciphertext = NULL,
            retired_at = v_now,
            revision = revision + 1,
            updated_at = v_now
        WHERE id = v_row.id
        RETURNING * INTO v_row;

    ELSIF v_action = 'update' THEN
        IF v_row.status = 'retired' THEN
            RETURN pg_catalog.jsonb_build_object('ok', false, 'error', 'invalid_transition');
        END IF;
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
                source_tier = CASE
                    WHEN p_request ? 'source_tier' AND v_row.mode <> 'builtin_personal' THEN p_request ->> 'source_tier'
                    ELSE source_tier
                END,
                endpoint_url = CASE
                    WHEN p_request ? 'endpoint_url' AND v_row.mode <> 'builtin_personal' THEN p_request ->> 'endpoint_url'
                    ELSE endpoint_url
                END,
                auth_token_ciphertext = CASE
                    WHEN p_request ? 'auth_token_ciphertext' AND v_row.mode <> 'builtin_personal' THEN p_request ->> 'auth_token_ciphertext'
                    ELSE auth_token_ciphertext
                END,
                auth_token_sha256 = CASE
                    WHEN p_request ? 'auth_token_sha256' AND v_row.mode <> 'builtin_personal' THEN p_request ->> 'auth_token_sha256'
                    ELSE auth_token_sha256
                END,
                capabilities = CASE
                    WHEN p_request ? 'capabilities' AND v_row.mode <> 'builtin_personal' THEN p_request -> 'capabilities'
                    ELSE capabilities
                END,
                address_schema = CASE
                    WHEN p_request ? 'address_schema' AND v_row.mode <> 'builtin_personal' THEN p_request -> 'address_schema'
                    ELSE address_schema
                END,
                rate_limit_per_minute = CASE
                    WHEN p_request ? 'rate_limit_per_minute' THEN (p_request ->> 'rate_limit_per_minute')::integer
                    ELSE rate_limit_per_minute
                END,
                consecutive_auth_errors = CASE
                    WHEN p_request ? 'auth_token_ciphertext' AND v_row.mode <> 'builtin_personal' THEN 0
                    ELSE consecutive_auth_errors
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
-- aap-statement-break
REVOKE ALL ON FUNCTION yoao_notifications_v1.transition_notification_channel(jsonb) FROM PUBLIC;
-- aap-statement-break
CREATE OR REPLACE FUNCTION yoao_notifications_v1.list_user_channel_bindings(p_user_id uuid)
RETURNS jsonb
LANGUAGE sql STABLE SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $function$
    SELECT COALESCE(
        pg_catalog.jsonb_agg(
            pg_catalog.jsonb_build_object(
                'channel_id', ch.channel_id,
                'display_name', ch.display_name,
                'description', ch.description,
                'homepage', ch.homepage,
                'source_tier', ch.source_tier,
                'mode', ch.mode,
                'builtin_driver', ch.builtin_driver,
                'status', ch.status,
                'capabilities', ch.capabilities,
                'address_schema', ch.address_schema,
                'bound', (b.id IS NOT NULL),
                'address', b.address,
                'has_secret', (b.secret_ciphertext IS NOT NULL),
                'secret_hint', b.secret_hint,
                'locale', COALESCE(b.locale, 'zh-CN'),
                'verified_at', CASE
                    WHEN b.verified_at IS NULL THEN NULL
                    ELSE pg_catalog.to_char(
                        b.verified_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"'
                    )
                END,
                'updated_at', CASE
                    WHEN b.updated_at IS NULL THEN NULL
                    ELSE pg_catalog.to_char(
                        b.updated_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"'
                    )
                END
            ) ORDER BY ch.created_at ASC, ch.channel_id ASC
        ),
        '[]'::jsonb
    )
    FROM yoao_notifications_v1.notification_channels AS ch
    LEFT JOIN yoao_notifications_v1.user_notification_channel_bindings AS b
      ON b.channel_id = ch.channel_id
     AND b.user_id = p_user_id
    WHERE ch.status IN ('active', 'disabled')
$function$;
-- aap-statement-break
REVOKE ALL ON FUNCTION yoao_notifications_v1.list_user_channel_bindings(uuid) FROM PUBLIC;
-- aap-statement-break
CREATE OR REPLACE FUNCTION yoao_notifications_v1.upsert_user_channel_binding(p_request jsonb)
RETURNS jsonb
LANGUAGE plpgsql VOLATILE SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $function$
DECLARE
    v_user_id uuid;
    v_channel_id text;
    v_address jsonb;
    v_locale text;
    v_status text;
    v_has_secret_key boolean;
    v_secret_ciphertext text;
    v_secret_hint text;
    v_row yoao_notifications_v1.user_notification_channel_bindings%ROWTYPE;
BEGIN
    IF p_request IS NULL OR pg_catalog.jsonb_typeof(p_request) IS DISTINCT FROM 'object' THEN
        RETURN pg_catalog.jsonb_build_object('ok', false, 'error', 'invalid_request');
    END IF;
    v_user_id := (p_request ->> 'user_id')::uuid;
    v_channel_id := p_request ->> 'channel_id';
    v_address := p_request -> 'address';
    v_locale := COALESCE(NULLIF(p_request ->> 'locale', ''), 'zh-CN');
    v_has_secret_key := (p_request ? 'secret_ciphertext');
    v_secret_ciphertext := NULLIF(p_request ->> 'secret_ciphertext', '');
    v_secret_hint := NULLIF(p_request ->> 'secret_hint', '');

    SELECT ch.status INTO v_status
    FROM yoao_notifications_v1.notification_channels AS ch
    WHERE ch.channel_id = v_channel_id;
    IF NOT FOUND THEN
        RETURN pg_catalog.jsonb_build_object('ok', false, 'error', 'not_found');
    END IF;
    IF v_status <> 'active' THEN
        RETURN pg_catalog.jsonb_build_object('ok', false, 'error', 'channel_not_active');
    END IF;

    BEGIN
        INSERT INTO yoao_notifications_v1.user_notification_channel_bindings (
            user_id, channel_id, address, locale, verified_at, secret_ciphertext, secret_hint
        ) VALUES (
            v_user_id, v_channel_id, v_address, v_locale, NULL, v_secret_ciphertext, v_secret_hint
        )
        ON CONFLICT (user_id, channel_id) DO UPDATE
        SET address = EXCLUDED.address,
            locale = EXCLUDED.locale,
            verified_at = NULL,
            secret_ciphertext = CASE
                WHEN v_has_secret_key THEN EXCLUDED.secret_ciphertext
                ELSE yoao_notifications_v1.user_notification_channel_bindings.secret_ciphertext
            END,
            secret_hint = CASE
                WHEN v_has_secret_key THEN EXCLUDED.secret_hint
                ELSE yoao_notifications_v1.user_notification_channel_bindings.secret_hint
            END,
            updated_at = pg_catalog.now()
        RETURNING * INTO v_row;
    EXCEPTION WHEN check_violation THEN
        RETURN pg_catalog.jsonb_build_object('ok', false, 'error', 'invalid_request');
    END;

    RETURN pg_catalog.jsonb_build_object(
        'ok', true,
        'binding', pg_catalog.jsonb_build_object(
            'channel_id', v_row.channel_id,
            'address', v_row.address,
            'has_secret', (v_row.secret_ciphertext IS NOT NULL),
            'secret_hint', v_row.secret_hint,
            'locale', v_row.locale,
            'verified_at', NULL,
            'updated_at', pg_catalog.to_char(
                v_row.updated_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"'
            )
        )
    );
END
$function$;
-- aap-statement-break
REVOKE ALL ON FUNCTION yoao_notifications_v1.upsert_user_channel_binding(jsonb) FROM PUBLIC;
-- aap-statement-break
CREATE OR REPLACE FUNCTION yoao_notifications_v1.open_user_channel_binding_secret(
    p_user_id uuid,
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
        'address', b.address,
        'locale', b.locale,
        'secret_ciphertext', b.secret_ciphertext,
        'secret_hint', b.secret_hint
    )
    FROM yoao_notifications_v1.notification_channels AS ch
    JOIN yoao_notifications_v1.user_notification_channel_bindings AS b
      ON b.channel_id = ch.channel_id
     AND b.user_id = p_user_id
    WHERE ch.channel_id = p_channel_id
      AND ch.status <> 'retired'
$function$;
-- aap-statement-break
REVOKE ALL ON FUNCTION yoao_notifications_v1.open_user_channel_binding_secret(uuid, text) FROM PUBLIC;
-- aap-statement-break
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

        IF v_channel.status = 'active' AND v_channel.mode <> 'builtin_personal' THEN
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
                    'endpoint_url', ch.endpoint_url,
                    'auth_token_ciphertext', ch.auth_token_ciphertext,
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
-- aap-statement-break
REVOKE ALL ON FUNCTION yoao_notifications_v1.claim_channel_deliveries(jsonb) FROM PUBLIC;
-- aap-statement-break
INSERT INTO yoao_notifications_v1.notification_channels (
    channel_id,
    display_name,
    description,
    homepage,
    source_tier,
    mode,
    builtin_driver,
    status,
    endpoint_url,
    auth_token_ciphertext,
    auth_token_sha256,
    protocol_version,
    capabilities,
    address_schema,
    manifest,
    rate_limit_per_minute
) VALUES
(
    'personal_feishu_webhook',
    '飞书机器人 Webhook（个人免部署）',
    '粘贴个人飞书群自定义机器人 Webhook 地址即可接收任务、评审与导出提醒，无需部署容器。',
    NULL,
    'official',
    'builtin_personal',
    'feishu_webhook',
    'disabled',
    '',
    NULL,
    'builtin_personal',
    'yoao-personal-channel/v1',
    '["deliver", "verify_address"]'::jsonb,
    '{"type":"object","additionalProperties":false,"required":[],"properties":{"label":{"type":"string","title":"备注名称（可选）","description":"仅用于区分不同接收端，不会发送给第三方平台。","placeholder":"例如：我的日常提醒","maxLength":64}}}'::jsonb,
    NULL,
    30
),
(
    'personal_dingtalk_webhook',
    '钉钉机器人 Webhook（个人免部署）',
    '粘贴个人钉钉群自定义机器人 Webhook 与加签密钥即可接收通知，无需部署容器。',
    NULL,
    'official',
    'builtin_personal',
    'dingtalk_webhook',
    'disabled',
    '',
    NULL,
    'builtin_personal',
    'yoao-personal-channel/v1',
    '["deliver", "verify_address"]'::jsonb,
    '{"type":"object","additionalProperties":false,"required":[],"properties":{"label":{"type":"string","title":"备注名称（可选）","description":"仅用于区分不同接收端，不会发送给第三方平台。","placeholder":"例如：我的日常提醒","maxLength":64}}}'::jsonb,
    NULL,
    30
),
(
    'personal_wecom_webhook',
    '企业微信群机器人（个人免部署）',
    '粘贴企业微信群自定义机器人 Webhook 地址即可推送 Markdown 提醒，无需部署容器。',
    NULL,
    'official',
    'builtin_personal',
    'wecom_webhook',
    'disabled',
    '',
    NULL,
    'builtin_personal',
    'yoao-personal-channel/v1',
    '["deliver", "verify_address"]'::jsonb,
    '{"type":"object","additionalProperties":false,"required":[],"properties":{"label":{"type":"string","title":"备注名称（可选）","description":"仅用于区分不同接收端，不会发送给第三方平台。","placeholder":"例如：我的日常提醒","maxLength":64}}}'::jsonb,
    NULL,
    30
),
(
    'personal_wxpusher',
    '微信推送 · WxPusher（个人免部署）',
    '通过合规的 WxPusher 微信服务号将提醒直达个人微信，无需企业微信后台或独立容器。',
    NULL,
    'official',
    'builtin_personal',
    'wxpusher',
    'disabled',
    '',
    NULL,
    'builtin_personal',
    'yoao-personal-channel/v1',
    '["deliver", "verify_address"]'::jsonb,
    '{"type":"object","additionalProperties":false,"required":["uid"],"properties":{"uid":{"type":"string","title":"WxPusher UID","description":"微信关注您的 WxPusher 应用后获取的 UID（通常以 UID_ 开头）。","placeholder":"UID_xxxxxxxxxxxx","minLength":4,"maxLength":128}}}'::jsonb,
    NULL,
    30
),
(
    'personal_serverchan',
    '微信推送 · Server酱（个人免部署）',
    '填写个人 Server酱 SendKey 即可将 YOAO 业务通知直达个人微信，零部署开箱即用。',
    NULL,
    'official',
    'builtin_personal',
    'serverchan',
    'disabled',
    '',
    NULL,
    'builtin_personal',
    'yoao-personal-channel/v1',
    '["deliver", "verify_address"]'::jsonb,
    '{"type":"object","additionalProperties":false,"required":[],"properties":{"label":{"type":"string","title":"备注名称（可选）","description":"仅用于区分不同接收端，不会发送给第三方平台。","placeholder":"例如：我的微信提醒","maxLength":64}}}'::jsonb,
    NULL,
    30
),
(
    'personal_bark',
    'Bark iOS 推送（个人免部署）',
    '使用官方 api.day.app 或白名单内的自建公网 HTTPS Bark 服务向 iPhone/iPad 发送原生推送。',
    NULL,
    'official',
    'builtin_personal',
    'bark',
    'disabled',
    '',
    NULL,
    'builtin_personal',
    'yoao-personal-channel/v1',
    '["deliver", "verify_address"]'::jsonb,
    '{"type":"object","additionalProperties":false,"required":[],"properties":{"server_url":{"type":"string","title":"自建 Bark 公网根地址（可选）","description":"留空默认使用 https://api.day.app；自建域名须为公网 HTTPS 且已加入平台个人出网白名单。","placeholder":"https://api.day.app","maxLength":255}}}'::jsonb,
    NULL,
    30
),
(
    'personal_slack_webhook',
    'Slack Incoming Webhook（个人免部署）',
    '绑定个人 Slack Incoming Webhook 地址即可将提醒投递至指定 Slack 频道或私聊。',
    NULL,
    'official',
    'builtin_personal',
    'slack_webhook',
    'disabled',
    '',
    NULL,
    'builtin_personal',
    'yoao-personal-channel/v1',
    '["deliver", "verify_address"]'::jsonb,
    '{"type":"object","additionalProperties":false,"required":[],"properties":{"label":{"type":"string","title":"备注名称（可选）","description":"仅用于区分不同接收端，不会发送给第三方平台。","placeholder":"例如：我的 Slack 频道","maxLength":64}}}'::jsonb,
    NULL,
    30
),
(
    'personal_generic_webhook',
    '自定义 HTTPS Webhook（个人免部署）',
    '向管理员放行的公网 HTTPS 域名发送签名 JSON 通知（兼容 ntfy、Gotify、自建中继等）。',
    NULL,
    'official',
    'builtin_personal',
    'generic_webhook',
    'disabled',
    '',
    NULL,
    'builtin_personal',
    'yoao-personal-channel/v1',
    '["deliver", "verify_address"]'::jsonb,
    '{"type":"object","additionalProperties":false,"required":[],"properties":{"label":{"type":"string","title":"备注名称（可选）","description":"仅用于区分不同接收端，不会发送给第三方平台。","placeholder":"例如：我的自定义中继","maxLength":64}}}'::jsonb,
    NULL,
    30
)
ON CONFLICT (channel_id) DO NOTHING;
