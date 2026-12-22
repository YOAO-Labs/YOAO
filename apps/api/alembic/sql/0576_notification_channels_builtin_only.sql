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
-- aap-statement-break
ALTER TABLE yoao_notifications_v1.notification_channels
    ADD COLUMN IF NOT EXISTS config_ciphertext text,
    ADD COLUMN IF NOT EXISTS config_hint text,
    ADD COLUMN IF NOT EXISTS needs_reauth boolean NOT NULL DEFAULT false;
-- aap-statement-break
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
-- aap-statement-break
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
-- aap-statement-break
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
-- aap-statement-break
DROP FUNCTION IF EXISTS yoao_notifications_v1.register_notification_channel(jsonb);
-- aap-statement-break
DROP FUNCTION IF EXISTS yoao_notifications_v1.open_notification_channel_secret(text);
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
-- aap-statement-break
REVOKE ALL ON FUNCTION yoao_notifications_v1._channel_public_projection(
    yoao_notifications_v1.notification_channels
) FROM PUBLIC;
-- aap-statement-break
ALTER TABLE yoao_notifications_v1.notification_channels
    DROP COLUMN IF EXISTS endpoint_url,
    DROP COLUMN IF EXISTS auth_token_ciphertext,
    DROP COLUMN IF EXISTS auth_token_sha256,
    DROP COLUMN IF EXISTS manifest;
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
-- aap-statement-break
UPDATE yoao_notifications_v1.notification_channels
SET description = '使用官方 api.day.app 或自建公网 HTTPS Bark 服务向 iPhone/iPad 发送原生推送。',
    address_schema = '{"type":"object","additionalProperties":false,"required":[],"properties":{"server_url":{"type":"string","title":"自建 Bark 公网根地址（可选）","description":"留空默认使用 https://api.day.app；自建地址须为公网 HTTPS（443 端口）。","placeholder":"https://api.day.app","maxLength":255}}}'::jsonb,
    updated_at = pg_catalog.now()
WHERE channel_id = 'personal_bark';
-- aap-statement-break
UPDATE yoao_notifications_v1.notification_channels
SET description = '向任意公网 HTTPS Webhook 地址发送签名 JSON 通知（兼容 ntfy、Gotify、自建中继等）。',
    updated_at = pg_catalog.now()
WHERE channel_id = 'personal_generic_webhook';
-- aap-statement-break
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
-- aap-statement-break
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
-- aap-statement-break
REVOKE ALL ON FUNCTION yoao_notifications_v1.open_notification_channel_config(text) FROM PUBLIC;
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
-- aap-statement-break
REVOKE ALL ON FUNCTION yoao_notifications_v1.transition_notification_channel(jsonb) FROM PUBLIC;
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
-- aap-statement-break
REVOKE ALL ON FUNCTION yoao_notifications_v1.claim_channel_deliveries(jsonb) FROM PUBLIC;
-- aap-statement-break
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
-- aap-statement-break
REVOKE ALL ON FUNCTION yoao_notifications_v1.finish_channel_delivery(jsonb) FROM PUBLIC;
-- aap-statement-break
DELETE FROM public.system_settings
WHERE key IN (
    'notification_channel_host_allowlist',
    'notification_channel_allow_insecure_http_hosts'
);
-- aap-statement-break
DELETE FROM yoao_settings_v1.custom_plugin_catalog_entries
WHERE extension_point = 'notification_channel';
-- aap-statement-break
DO $drop_custom_catalog_chk$
DECLARE
    v_conname name;
BEGIN
    FOR v_conname IN
        SELECT c.conname
        FROM pg_catalog.pg_constraint AS c
        JOIN pg_catalog.pg_class AS rel ON rel.oid = c.conrelid
        JOIN pg_catalog.pg_namespace AS ns ON ns.oid = rel.relnamespace
        WHERE ns.nspname = 'yoao_settings_v1'
          AND rel.relname = 'custom_plugin_catalog_entries'
          AND c.contype = 'c'
          AND pg_catalog.pg_get_constraintdef(c.oid) LIKE '%extension_point%'
    LOOP
        EXECUTE pg_catalog.format(
            'ALTER TABLE yoao_settings_v1.custom_plugin_catalog_entries DROP CONSTRAINT %I',
            v_conname
        );
    END LOOP;
END
$drop_custom_catalog_chk$;
-- aap-statement-break
ALTER TABLE yoao_settings_v1.custom_plugin_catalog_entries
    ADD CONSTRAINT chk_custom_plugin_catalog_extension_point
        CHECK (extension_point IN ('inference', 'trainer', 'format_adapter'));
