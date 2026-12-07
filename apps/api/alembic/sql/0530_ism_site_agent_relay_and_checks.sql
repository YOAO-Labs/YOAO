ALTER TABLE public.site_agent_commands
    ADD COLUMN IF NOT EXISTS relay_epoch integer NOT NULL DEFAULT 0;
-- aap-statement-break
UPDATE public.site_agent_commands
SET lease_session_id = NULL, result = NULL, result_digest = NULL, closed = NULL,
    received_bytes = 0, relay_released = true, error_code = NULL
WHERE state = 'queued'
  AND (lease_session_id IS NOT NULL OR result IS NOT NULL OR received_bytes <> 0
       OR NOT relay_released OR error_code IS NOT NULL);
-- aap-statement-break
UPDATE public.site_agent_commands
SET lease_session_id = COALESCE(lease_session_id, pg_catalog.gen_random_uuid()),
    result = NULL, result_digest = NULL, closed = NULL, error_code = NULL
WHERE state = 'leased'
  AND (lease_session_id IS NULL OR result IS NOT NULL OR error_code IS NOT NULL);
-- aap-statement-break
UPDATE public.site_agent_commands
SET lease_session_id = COALESCE(lease_session_id, pg_catalog.gen_random_uuid()),
    error_code = CASE WHEN state = 'applied' THEN NULL ELSE error_code END
WHERE state IN ('received', 'applied')
  AND (lease_session_id IS NULL OR (state = 'applied' AND error_code IS NOT NULL));
-- aap-statement-break
UPDATE public.site_agent_commands
SET lease_session_id = COALESCE(lease_session_id, pg_catalog.gen_random_uuid())
WHERE state = 'unsettled' AND lease_session_id IS NULL;
-- aap-statement-break
UPDATE public.site_agent_commands
SET error_code = 'agent_result_rejected'
WHERE state = 'rejected' AND error_code IS NULL;
-- aap-statement-break
ALTER TABLE public.site_agent_commands
    DROP CONSTRAINT IF EXISTS ck_agent_command_relay_epoch,
    DROP CONSTRAINT IF EXISTS ck_agent_command_lifecycle,
    ADD CONSTRAINT ck_agent_command_relay_epoch
        CHECK (relay_epoch >= 0),
    ADD CONSTRAINT ck_agent_command_lifecycle
        CHECK (
            (state = 'queued' AND lease_session_id IS NULL AND result IS NULL AND received_bytes = 0 AND relay_released IS TRUE AND error_code IS NULL)
            OR (state = 'leased' AND lease_session_id IS NOT NULL AND result IS NULL AND error_code IS NULL)
            OR (state = 'received' AND lease_session_id IS NOT NULL AND result IS NOT NULL AND closed IS TRUE)
            OR (state = 'applied' AND lease_session_id IS NOT NULL AND result IS NOT NULL AND closed IS TRUE AND error_code IS NULL)
            OR (state = 'unsettled' AND lease_session_id IS NOT NULL AND closed IS NOT TRUE)
            OR (state = 'rejected' AND error_code IS NOT NULL)
        );
-- aap-statement-break
DROP FUNCTION IF EXISTS yoao_assets_storage_v1.record_agent_chunk(uuid,uuid,integer,text,text,integer,integer,text);
-- aap-statement-break
CREATE FUNCTION yoao_assets_storage_v1.record_agent_chunk(
    p_id uuid, p_agent uuid, p_revision integer, p_verifier text, p_digest text,
    p_offset integer, p_size integer, p_checksum text
) RETURNS integer
LANGUAGE sql VOLATILE SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $fn$
    UPDATE public.site_agent_commands c
    SET chunks = c.chunks || jsonb_build_object(p_offset::text, jsonb_build_object('sha256', p_checksum, 'size', p_size)),
        received_bytes = p_offset + p_size,
        relay_released = false,
        updated_at = clock_timestamp()
    WHERE c.id = p_id AND c.agent_id = p_agent AND c.credential_revision = p_revision
      AND c.command_digest = p_digest AND c.lease_session_id IS NOT NULL AND c.state = 'leased'
      AND c.expires_at > clock_timestamp() AND c.payload ->> 'operation' = 'read'
      AND c.received_bytes = p_offset AND p_size BETWEEN 1 AND 262144
      AND p_offset + p_size <= (c.payload ->> 'max_bytes')::integer
      AND p_checksum ~ '^[0-9a-f]{64}$'
      AND yoao_assets_storage_v1._agent_credential_error(p_agent, p_revision, p_verifier) = ''
    RETURNING c.received_bytes;
$fn$;
-- aap-statement-break
REVOKE ALL ON FUNCTION yoao_assets_storage_v1.record_agent_chunk(uuid,uuid,integer,text,text,integer,integer,text) FROM PUBLIC;
-- aap-statement-break
CREATE OR REPLACE FUNCTION yoao_assets_storage_v1.requeue_agent_relay(
    p_id uuid, p_expected_epoch integer
) RETURNS SETOF public.site_agent_commands
LANGUAGE sql VOLATILE SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $fn$
    UPDATE public.site_agent_commands c
    SET state = 'leased',
        received_bytes = 0,
        chunks = '{}'::jsonb,
        result = NULL,
        result_digest = NULL,
        closed = NULL,
        error_code = NULL,
        relay_released = true,
        relay_epoch = c.relay_epoch + 1,
        updated_at = clock_timestamp()
    WHERE c.id = p_id
      AND c.state = 'received'
      AND c.payload ->> 'operation' = 'read'
      AND c.closed IS TRUE
      AND c.lease_session_id IS NOT NULL
      AND c.expires_at > clock_timestamp()
      AND c.relay_epoch = p_expected_epoch
      AND c.relay_epoch < 3
    RETURNING c.*;
$fn$;
-- aap-statement-break
REVOKE ALL ON FUNCTION yoao_assets_storage_v1.requeue_agent_relay(uuid,integer) FROM PUBLIC;
