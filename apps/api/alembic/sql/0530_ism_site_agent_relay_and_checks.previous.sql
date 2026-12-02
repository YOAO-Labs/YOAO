DROP FUNCTION IF EXISTS yoao_assets_storage_v1.requeue_agent_relay(uuid,integer);
-- aap-statement-break
DROP FUNCTION IF EXISTS yoao_assets_storage_v1.record_agent_chunk(uuid,uuid,integer,text,text,integer,integer,text);
-- aap-statement-break
CREATE FUNCTION yoao_assets_storage_v1.record_agent_chunk(
    p_id uuid, p_agent uuid, p_revision integer, p_verifier text, p_digest text,
    p_offset integer, p_size integer, p_checksum text
) RETURNS boolean
LANGUAGE sql SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $fn$
    WITH captured AS (
        UPDATE public.site_agent_commands c
        SET chunks = c.chunks || jsonb_build_object(p_offset::text,jsonb_build_object('sha256',p_checksum,'size',p_size)),
            received_bytes = p_offset + p_size,relay_released = false,updated_at = clock_timestamp()
        WHERE c.id = p_id AND c.agent_id = p_agent AND c.credential_revision = p_revision
          AND c.command_digest = p_digest AND c.lease_session_id IS NOT NULL AND c.state = 'leased'
          AND c.expires_at > clock_timestamp() AND c.payload ->> 'operation' = 'read'
          AND c.received_bytes = p_offset AND p_size BETWEEN 1 AND 262144
          AND p_offset + p_size <= (c.payload ->> 'max_bytes')::integer
          AND p_checksum ~ '^[0-9a-f]{64}$'
          AND yoao_assets_storage_v1._agent_credential_error(p_agent,p_revision,p_verifier) = ''
        RETURNING c.id
    ) SELECT EXISTS (SELECT FROM captured);
$fn$;
-- aap-statement-break
REVOKE ALL ON FUNCTION yoao_assets_storage_v1.record_agent_chunk(uuid,uuid,integer,text,text,integer,integer,text) FROM PUBLIC;
-- aap-statement-break
ALTER TABLE public.site_agent_commands
    DROP CONSTRAINT IF EXISTS ck_agent_command_relay_epoch,
    DROP CONSTRAINT IF EXISTS ck_agent_command_lifecycle;
-- aap-statement-break
ALTER TABLE public.site_agent_commands
    DROP COLUMN IF EXISTS relay_epoch;
