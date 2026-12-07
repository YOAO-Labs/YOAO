DO $repair$
DECLARE
    key_table regclass;
    projection regclass;
    month_start date;
    leaf regclass;
BEGIN
    FOREACH key_table IN ARRAY ARRAY[
        'public.mask_gc_write_permit_secrets'::regclass,
        'yoao_assets_v1.embedded_media_claim_key'::regclass,
        'yoao_assets_v1.storage_fault_observation_key'::regclass,
        'yoao_inference_backend_endpoint_v1.endpoint_secret'::regclass,
        'yoao_inference_backend_probe_v1.probe_secret'::regclass,
        'yoao_inference_health_observation_v1.observation_secret'::regclass
    ] LOOP
        EXECUTE format(
            'INSERT INTO %s (singleton, secret)
             SELECT true, public.gen_random_bytes(32) WHERE NOT EXISTS (SELECT FROM %s)
             ON CONFLICT (singleton) DO NOTHING', key_table, key_table
        );
    END LOOP;

    IF NOT EXISTS (SELECT FROM yoao_inference_routing_v1.authority_secret) THEN
        INSERT INTO yoao_inference_routing_v1.authority_secret (
            singleton, secret, realm_database_oid, realm_database_name
        )
        SELECT true, public.gen_random_bytes(32), db.oid, db.datname
        FROM pg_database AS db WHERE db.datname = current_database()
        ON CONFLICT (singleton) DO NOTHING;
    END IF;

    IF NOT EXISTS (SELECT FROM yoao_jobs_v1.video_execution_authority) THEN
        INSERT INTO yoao_jobs_v1.video_execution_authority (
            singleton, secret, database_oid, database_name, cluster_identifier
        )
        SELECT true, public.gen_random_bytes(32), db.oid, db.datname, control.system_identifier
        FROM pg_database AS db CROSS JOIN pg_control_system() AS control
        WHERE db.datname = current_database()
        ON CONFLICT (singleton) DO NOTHING;
    END IF;

    FOREACH projection IN ARRAY ARRAY[
        'public.mv_audit_bi_daily'::regclass, 'public.mv_user_perf_daily'::regclass
    ] LOOP
        IF NOT (SELECT relispopulated FROM pg_class WHERE oid = projection) THEN
            EXECUTE format('REFRESH MATERIALIZED VIEW %s', projection);
        END IF;
    END LOOP;

    FOR month_start IN
        SELECT (date_trunc('month', now() AT TIME ZONE 'UTC')
                + n * interval '1 month')::date FROM generate_series(0, 3) AS n
    LOOP
        leaf := to_regclass(format('public.audit_logs_y%s', to_char(month_start, 'YYYY"m"MM')));
        IF leaf IS NULL THEN
            PERFORM yoao_audit_v1.platform_maintenance('ensure', month_start, NULL, NULL, NULL, NULL, NULL);
        ELSE
            PERFORM yoao_audit_v1._assert_platform_partition(
                month_start, 'public.audit_logs'::regclass::oid::bigint, leaf::oid::bigint
            );
        END IF;
    END LOOP;
END
$repair$;
