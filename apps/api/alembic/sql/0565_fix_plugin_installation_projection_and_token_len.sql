UPDATE public.ml_backend_registry
   SET extra_params = jsonb_set(
           jsonb_set(
               extra_params,
               '{plugin_auth_token_sha256}',
               to_jsonb(extra_params->'plugin'->>'auth_token_sha256'),
               true
           ),
           '{plugin}',
           (extra_params->'plugin') - 'auth_token_sha256',
           true
       )
 WHERE extra_params ? 'plugin'
   AND (extra_params->'plugin') ? 'auth_token_sha256';
-- aap-statement-break
CREATE OR REPLACE FUNCTION yoao_inference_topology_v1.prepare_plugin_installation(p_intent text)
RETURNS jsonb
LANGUAGE plpgsql VOLATILE PARALLEL UNSAFE SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $function$
DECLARE
    v jsonb := p_intent::jsonb;
    r public.ml_backend_registry%ROWTYPE;
    i jsonb;
    k uuid;
    exec_mode text;
    tier text;
    vram_budget integer;
    token_sha text;
    existing_sha text;
    token_matches boolean;
    extra_payload jsonb;
BEGIN
    IF jsonb_typeof(v) IS DISTINCT FROM 'object'
       OR v - ARRAY['installation_id','name','url','auth_token','auth_token_sha256','manifest','resource','execution_mode','source_tier'] <> '{}'::jsonb
       OR jsonb_typeof(v->'manifest') IS DISTINCT FROM 'object'
       OR jsonb_typeof(v->'resource') IS DISTINCT FROM 'object'
       OR coalesce(length(v->>'auth_token'),0) < 32
       OR (v ? 'auth_token_sha256' AND coalesce(v->>'auth_token_sha256','') !~ '^[0-9a-f]{64}$')
       OR coalesce(v->>'name','') = '' OR coalesce(v->>'url','') = ''
       OR v->>'url' IS DISTINCT FROM rtrim(v->>'url','/') THEN
        RAISE EXCEPTION USING ERRCODE='22023', MESSAGE='invalid plugin installation intent';
    END IF;
    exec_mode := coalesce(v->>'execution_mode', v->'manifest'->>'execution_mode', 'container');
    IF exec_mode NOT IN ('container','direct')
       OR coalesce(v->'manifest'->>'execution_mode','container') IS DISTINCT FROM exec_mode THEN
        RAISE EXCEPTION USING ERRCODE='22023', MESSAGE='invalid plugin execution_mode';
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
    k := (v->>'installation_id')::uuid;
    IF k IS NULL THEN
        RAISE EXCEPTION USING ERRCODE='22023', MESSAGE='invalid plugin installation identity';
    END IF;
    token_sha := NULLIF(v->>'auth_token_sha256', '');
    PERFORM pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended(k::text, 388));
    SELECT * INTO r FROM public.ml_backend_registry WHERE id=k FOR UPDATE;
    IF FOUND THEN
        i := (r.extra_params->'plugin') - 'auth_token_sha256';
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
                'retired-sha256:' || coalesce(token_sha, encode(sha256(convert_to(v->>'auth_token','UTF8')),'hex'))
            );
        ELSE
            token_matches := r.auth_token IS NOT DISTINCT FROM (v->>'auth_token');
        END IF;
        IF i IS NULL OR i->>'installation_id' IS DISTINCT FROM k::text
           OR i->'manifest' IS DISTINCT FROM v->'manifest'
           OR i->'resource' IS DISTINCT FROM v->'resource'
           OR coalesce(i->>'execution_mode','container') IS DISTINCT FROM exec_mode
           OR coalesce(i->>'source_tier','third_party') IS DISTINCT FROM tier
           OR r.name IS DISTINCT FROM v->>'name'
           OR r.url IS DISTINCT FROM v->>'url'
           OR r.auth_method IS DISTINCT FROM 'token'
           OR NOT token_matches THEN
            RAISE EXCEPTION USING ERRCODE='22023', MESSAGE='plugin installation intent conflicts with existing identity';
        END IF;
        RETURN jsonb_build_object('registry_id',k,'installation',i);
    END IF;
    IF exec_mode = 'container' AND NOT (v ? 'execution_mode') AND NOT (v ? 'source_tier') THEN
        i := jsonb_build_object('installation_id',k,'manifest',v->'manifest',
            'resource',v->'resource','status','prepared','revision',1);
    ELSE
        i := jsonb_build_object('installation_id',k,'manifest',v->'manifest',
            'resource',v->'resource','status','prepared','revision',1,
            'execution_mode',exec_mode,'source_tier',tier);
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
        VALUES (k,v->>'name',v->>'url','disconnected',false,'token',v->>'auth_token',
            extra_payload,
            v->'resource'->>'gpu_resource_id',
            vram_budget,0,'manual');
    EXCEPTION WHEN unique_violation THEN
        RAISE EXCEPTION USING ERRCODE='22023', MESSAGE='plugin installation identity or endpoint already exists';
    END;
    RETURN jsonb_build_object('registry_id',k,'installation',i);
END;
$function$;
-- aap-statement-break
CREATE OR REPLACE FUNCTION yoao_inference_topology_v1.rotate_plugin_auth_token(
    p_id uuid,
    p_expected_revision integer,
    p_new_auth_token text,
    p_new_auth_token_sha256 text
) RETURNS jsonb
LANGUAGE plpgsql VOLATILE PARALLEL UNSAFE SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $function$
DECLARE
    r public.ml_backend_registry%ROWTYPE;
    i jsonb;
BEGIN
    IF p_id IS NULL
       OR coalesce(length(p_new_auth_token),0) < 32
       OR coalesce(p_new_auth_token_sha256,'') !~ '^[0-9a-f]{64}$'
       OR p_new_auth_token LIKE 'retired-sha256:%' THEN
        RAISE EXCEPTION USING ERRCODE='22023', MESSAGE='invalid plugin auth token rotation request';
    END IF;
    SELECT * INTO r FROM public.ml_backend_registry WHERE id=p_id FOR UPDATE;
    IF NOT FOUND OR NOT (r.extra_params ? 'plugin') THEN
        RAISE EXCEPTION USING ERRCODE='22023', MESSAGE='plugin installation not found';
    END IF;
    i := (r.extra_params->'plugin') - 'auth_token_sha256';
    IF (i->>'revision')::integer IS DISTINCT FROM p_expected_revision THEN
        RAISE EXCEPTION USING ERRCODE='22023', MESSAGE='stale plugin installation revision';
    END IF;
    IF i->>'status' = 'retired' OR coalesce(r.auth_token,'') LIKE 'retired-sha256:%' THEN
        RAISE EXCEPTION USING ERRCODE='22023', MESSAGE='cannot rotate auth token on retired plugin installation';
    END IF;
    i := i || jsonb_build_object('revision', p_expected_revision + 1);
    UPDATE public.ml_backend_registry
       SET auth_token = p_new_auth_token,
           extra_params = jsonb_set(
               jsonb_set(extra_params, '{plugin}', i, true),
               '{plugin_auth_token_sha256}',
               to_jsonb(p_new_auth_token_sha256),
               true
           ),
           updated_at = clock_timestamp()
     WHERE id = p_id;
    RETURN jsonb_build_object('registry_id', p_id, 'installation', i);
END;
$function$;
-- aap-statement-break
CREATE OR REPLACE FUNCTION yoao_inference_topology_v1.plugin_installation(p_id uuid)
RETURNS jsonb LANGUAGE sql STABLE PARALLEL UNSAFE SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $function$
    SELECT jsonb_build_object(
        'registry_id', r.id,
        'installation', (r.extra_params->'plugin') - 'auth_token_sha256'
    )
    FROM public.ml_backend_registry r
    WHERE r.id=p_id AND r.extra_params ? 'plugin'
$function$;
-- aap-statement-break
CREATE OR REPLACE FUNCTION yoao_inference_topology_v1.plugin_installations()
RETURNS jsonb LANGUAGE sql STABLE PARALLEL UNSAFE SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $function$
    SELECT coalesce(jsonb_agg(jsonb_build_object(
        'registry_id', r.id,
        'installation', (r.extra_params->'plugin') - 'auth_token_sha256'
    ) ORDER BY r.id),'[]'::jsonb)
    FROM public.ml_backend_registry r WHERE r.extra_params ? 'plugin'
$function$;
-- aap-statement-break
REVOKE ALL ON FUNCTION yoao_inference_topology_v1.rotate_plugin_auth_token(uuid, integer, text, text) FROM PUBLIC;
-- aap-statement-break
REVOKE ALL ON FUNCTION yoao_inference_topology_v1.set_plugin_scope_project(uuid, uuid) FROM PUBLIC;
