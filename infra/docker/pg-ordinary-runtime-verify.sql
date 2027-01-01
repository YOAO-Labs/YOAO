DO $ordinary_runtime_verify$
DECLARE
    runtime_role text := pg_catalog.current_setting('yoao.application_role');
    runtime_oid oid := (SELECT oid FROM pg_catalog.pg_roles WHERE rolname = runtime_role);
    creation_view oid := 'yoao_jobs_v1.async_job_creation'::pg_catalog.regclass;
    migrated_tables oid[] := ARRAY[
        'public.audit_logs'::pg_catalog.regclass,
        'public.project_templates'::pg_catalog.regclass,
        'public.organization_members'::pg_catalog.regclass,
        'public.api_keys'::pg_catalog.regclass,
        'public.identity_api_key_usage'::pg_catalog.regclass,
        'public.users'::pg_catalog.regclass,
        'public.projects'::pg_catalog.regclass,
        'public.project_members'::pg_catalog.regclass,
        'public.groups'::pg_catalog.regclass,
        'public.identity_account_preferences'::pg_catalog.regclass,
        'public.password_reset_tokens'::pg_catalog.regclass,
        'public.identity_deactivation_requests'::pg_catalog.regclass,
        'public.identity_account_presence'::pg_catalog.regclass,
        'public.task_batches'::pg_catalog.regclass,
        'public.tasks'::pg_catalog.regclass,
        'public.task_locks'::pg_catalog.regclass,
        'public.user_invitations'::pg_catalog.regclass,
        'public.identity_credential_mail_outbox'::pg_catalog.regclass,
        'public.async_jobs'::pg_catalog.regclass,
        'public.prediction_execution_snapshots'::pg_catalog.regclass,
        'public.failed_predictions'::pg_catalog.regclass,
        'public.datasets'::pg_catalog.regclass,
        'public.dataset_sources'::pg_catalog.regclass,
        'public.dataset_scan_runs'::pg_catalog.regclass,
        'public.dataset_registration_runs'::pg_catalog.regclass,
        'public.dataset_quality_runs'::pg_catalog.regclass,
        'public.dataset_quality_review_batches'::pg_catalog.regclass,
        'public.dataset_quality_results'::pg_catalog.regclass,
        'public.storage_locations'::pg_catalog.regclass,
        'public.storage_connections'::pg_catalog.regclass,
        'public.email_verification_tokens'::pg_catalog.regclass,
        'public.identity_revoked_jtis'::pg_catalog.regclass,
        'public.notifications'::pg_catalog.regclass,
        'public.notification_preferences'::pg_catalog.regclass,
        'public.notification_delivery_outbox'::pg_catalog.regclass,
        'public.annotations'::pg_catalog.regclass,
        'public.annotation_comments'::pg_catalog.regclass,
        'public.annotation_drafts'::pg_catalog.regclass,
        'public.annotation_feedbacks'::pg_catalog.regclass,
        'public.task_events'::pg_catalog.regclass,
        'public.task_dataset_item_links'::pg_catalog.regclass,
        'public.predictions'::pg_catalog.regclass,
        'public.prediction_metas'::pg_catalog.regclass,
        'public.scene_tracks'::pg_catalog.regclass,
        'public.dataset_items'::pg_catalog.regclass,
        'public.project_datasets'::pg_catalog.regclass,
        'public.project_deletion_operations'::pg_catalog.regclass,
        'public.dataset_unlink_operations'::pg_catalog.regclass,
        'public.ml_backend_service_pools'::pg_catalog.regclass,
        'public.project_ml_backend_pool'::pg_catalog.regclass,
        'public.project_pipelines'::pg_catalog.regclass,
        'public.project_task_datasets'::pg_catalog.regclass,
        'public.project_guide_assets'::pg_catalog.regclass,
        'public.guide_asset_uploads'::pg_catalog.regclass,
        'public.comment_attachment_uploads'::pg_catalog.regclass,
        'public.export_artifacts'::pg_catalog.regclass,
        'public.bug_reports'::pg_catalog.regclass,
        'public.image_pyramid_assets'::pg_catalog.regclass,
        'public.image_pyramid_generations'::pg_catalog.regclass,
        'public.asset_image_jobs'::pg_catalog.regclass,
        'public.asset_image_garbage'::pg_catalog.regclass,
        'public.asset_storage_deletions'::pg_catalog.regclass,
        'public.video_tracker_jobs'::pg_catalog.regclass,
        'public.active_learning_rounds'::pg_catalog.regclass,
        'public.active_learning_pool_members'::pg_catalog.regclass,
        'public.active_learning_candidates'::pg_catalog.regclass,
        'public.training_studies'::pg_catalog.regclass,
        'public.trained_model_versions'::pg_catalog.regclass,
        'public.project_model_selections'::pg_catalog.regclass,
        'public.project_model_releases'::pg_catalog.regclass,
        'public.model_decisions'::pg_catalog.regclass,
        'public.sample_evaluation_runs'::pg_catalog.regclass,
        'public.learning_policies'::pg_catalog.regclass,
        'public.learning_triggers'::pg_catalog.regclass,
        'public.training_dataset_versions'::pg_catalog.regclass,
        'public.training_runs'::pg_catalog.regclass,
        'public.training_previews'::pg_catalog.regclass,
        'public.training_recipes'::pg_catalog.regclass,
        'public.training_recipe_revisions'::pg_catalog.regclass,
        'public.mask_review_scopes'::pg_catalog.regclass,
        'public.mask_qc_issues'::pg_catalog.regclass,
        'public.mask_qc_runs'::pg_catalog.regclass,
        'public.mask_annotation_revisions'::pg_catalog.regclass,
        'public.mask_repair_batches'::pg_catalog.regclass,
        'public.mask_format_imports'::pg_catalog.regclass,
        'public.point_cloud_quality_issues'::pg_catalog.regclass,
        'public.point_cloud_quality_evaluations'::pg_catalog.regclass,
        'public.point_cloud_quality_runs'::pg_catalog.regclass
    ];
    migrated_sequences oid[] := ARRAY[pg_catalog.pg_get_serial_sequence('public.audit_logs', 'id')::pg_catalog.regclass];
    target record;
    signature text;
BEGIN
    FOR target IN
        WITH RECURSIVE scoped(oid) AS (
            SELECT c.oid FROM pg_catalog.pg_class AS c
            JOIN pg_catalog.pg_namespace AS n ON n.oid = c.relnamespace
            WHERE (n.nspname = 'public' OR pg_catalog.left(n.nspname,5) = 'yoao_'
                                      OR pg_catalog.left(n.nspname,4) = 'aap_')
              AND c.relkind IN ('r','p','m','f','v','S')
            UNION
            SELECT i.inhrelid FROM pg_catalog.pg_inherits AS i JOIN scoped ON scoped.oid = i.inhparent
        )
        SELECT c.oid, c.relkind, c.relacl, c.relowner FROM scoped
        JOIN pg_catalog.pg_class AS c ON c.oid = scoped.oid
    LOOP
        IF target.relowner = runtime_oid OR EXISTS (
            SELECT FROM pg_catalog.aclexplode(target.relacl) AS a
            WHERE a.grantee IN (0,runtime_oid) AND (
                a.grantee = 0 OR a.is_grantable
                OR NOT (
                    (target.relkind = 'v' AND (
                        a.privilege_type = 'SELECT'
                        OR (target.oid = creation_view AND a.privilege_type = 'INSERT')
                    ))
                    OR (target.relkind IN ('r','p') AND target.oid = ANY(migrated_tables)
                        AND a.privilege_type IN ('SELECT','INSERT','UPDATE','DELETE'))
                    OR (target.relkind = 'S' AND target.oid = ANY(migrated_sequences)
                        AND a.privilege_type IN ('USAGE','SELECT'))
                )
            )
        ) OR EXISTS (
            SELECT FROM pg_catalog.pg_attribute AS attribute CROSS JOIN LATERAL
                pg_catalog.aclexplode(attribute.attacl) AS a
            WHERE attribute.attrelid = target.oid AND NOT attribute.attisdropped
              AND a.grantee IN (0,runtime_oid)
        ) THEN
            RAISE EXCEPTION 'Ordinary runtime retains private or writing relation privileges on %',
                target.oid::pg_catalog.regclass;
        END IF;
    END LOOP;

    IF (SELECT relkind FROM pg_catalog.pg_class WHERE oid = creation_view) <> 'v'
       OR NOT pg_catalog.has_table_privilege(runtime_oid, creation_view, 'SELECT')
       OR NOT pg_catalog.has_table_privilege(runtime_oid, creation_view, 'INSERT') THEN
        RAISE EXCEPTION 'Ordinary runtime is missing the Jobs creation view';
    END IF;
    IF (SELECT relowner FROM pg_catalog.pg_class
        WHERE oid = 'public.mv_user_perf_daily'::pg_catalog.regclass)
       IS DISTINCT FROM (SELECT proowner FROM pg_catalog.pg_proc
        WHERE oid = 'yoao_insights_v1.refresh_user_perf_daily()'::pg_catalog.regprocedure) THEN
        RAISE EXCEPTION 'Insights materialized view and refresh capability must share their trusted owner';
    END IF;
    FOREACH signature IN ARRAY ARRAY[
        'public.v_annotation_feedback_unified',
        'yoao_audit_v1.audit_events',
        'yoao_audit_v1.audit_daily_facts',
        'yoao_jobs_v1.notification_scope_facts',
        'yoao_identity_v1.account_profiles',
        'yoao_labeling_v1.task_rows',
        'yoao_workspace_v1.project_facts'
    ] LOOP
        IF NOT pg_catalog.has_table_privilege(runtime_oid, signature, 'SELECT') THEN
            RAISE EXCEPTION 'Ordinary runtime is missing the published view %', signature;
        END IF;
    END LOOP;

    FOREACH signature IN ARRAY ARRAY[
        'yoao_jobs_v1.claim_dispatches(jsonb)',
        'yoao_jobs_v1._async_job_list_rows(uuid,text,text[],text[],uuid,text)',
        'yoao_jobs_v1._async_job_list_rows_scoped(uuid,text,text[],text[],uuid,text,boolean)',
        'yoao_jobs_v1._async_job_list_rows_v2(uuid,text,text[],text[],uuid,text,boolean,boolean)',
        'yoao_jobs_v1._directory_job_ids(uuid,uuid)',
        'yoao_jobs_v1.dataset_active_job_facts(uuid)',
        'yoao_jobs_v1.read_storage_fault_job(uuid)',
        'yoao_jobs_v1.settle_dataset_scan_job(uuid,text,text,timestamptz,text,jsonb)',
        'yoao_jobs_v1.transition_directory_registration_job(uuid,uuid,text,text,text,timestamptz,text,jsonb)',
        'yoao_notifications_v1._visible_inbox_rows(uuid,text)',
        'yoao_audit_v1._assert_platform_partition(date,bigint,bigint)',
        'yoao_audit_v1.maintenance_command(jsonb)',
        'yoao_audit_v1.refresh_audit_bi_mv()',
        'yoao_insights_v1.refresh_user_perf_daily()',
        'yoao_identity_mail_v2.claim_mail(jsonb)',
        'yoao_identity_mail_v2.finish_mail(jsonb)',
        'yoao_identity_mail_v2.renew_mail(jsonb)',
        'yoao_identity_recovery_v1.claim_mail(jsonb)',
        'yoao_identity_recovery_v1.finish_mail(jsonb)',
        'yoao_identity_recovery_v1.renew_mail(jsonb)',
        'yoao_settings_v1.mail_delivery_policy(jsonb)',
        'yoao_settings_v1.claim_smtp_test()',
        'yoao_settings_v1.finish_smtp_test(uuid,uuid,text,text,text,integer)',
        'yoao_inference_topology_v1.plugin_icon_referenced(text)',
        'yoao_labeling_v1.plugin_icon_referenced(text)',
        'yoao_learning_v1.plugin_icon_referenced(text)',
        'yoao_identity_v1.plugin_icon_referenced(text)',
        'yoao_inference_backend_probe_v1.open_backend_probe_subject(text,uuid)',
        'yoao_inference_backend_endpoint_v1._endpoint_record(uuid)',
        'yoao_inference_backend_endpoint_v1._open_backend_endpoint_subject(text,uuid,uuid,text,text)',
        'yoao_inference_backend_endpoint_v1.open_health_observation_endpoint(text,uuid,uuid,text)',
        'yoao_inference_backend_endpoint_v1.open_setup_endpoint(text,uuid,uuid,text)',
        'yoao_inference_backend_endpoint_v1.open_catalog_fallback_endpoint(text,uuid,uuid,text)',
        'yoao_inference_backend_endpoint_v1.open_stats_endpoint(text,uuid,uuid,text)',
        'yoao_inference_backend_endpoint_v1.open_backend_read_endpoint(text,uuid,uuid,text)',
        'yoao_inference_backend_endpoint_v1.open_lifecycle_endpoint(text,uuid,uuid,text)',
        'yoao_inference_backend_endpoint_v1.open_execution_endpoint(text,uuid,uuid,text)',
        'yoao_inference_backend_endpoint_v1.open_gpu_control_endpoint(text,uuid,uuid,text)',
        'yoao_inference_backend_endpoint_v1.open_installation_terminal_endpoint(uuid,uuid,text,text,text)',
        'yoao_inference_health_observation_v1.open_health_observation_subject(text,uuid,uuid)',
        'yoao_inference_health_observation_v1.seal_health_observation(text,uuid,uuid,text)',
        'yoao_inference_registry_ingress_v1.registry_by_url(text)',
        'yoao_inference_registry_ingress_v1.registry_candidates(text)',
        'yoao_inference_registry_ingress_v1.create_registry(uuid,text,text,text,boolean,text)',
        'yoao_inference_registry_ingress_v1.create_registry_plugin_legacy(uuid,text,text,text,boolean,text)',
        'yoao_inference_v1.workspace_configuration_backend(uuid)',
        'yoao_assets_v1.matches_avatar_reservation(text,jsonb)',
        'yoao_assets_v1.capture_storage_connection(uuid,uuid,text)',
        'yoao_assets_v1.begin_connection_probe(uuid,uuid,uuid,text[])',
        'yoao_assets_v1.finish_connection_probe(uuid,uuid,uuid,uuid,text[],jsonb,boolean)',
        'yoao_assets_v1.capture_reference_io(uuid,text)',
        'yoao_assets_v1.recheck_reference_io(uuid,text)',
        'yoao_assets_v1.capture_saved_binding_probe(uuid,uuid,boolean)',
        'yoao_assets_v1.saved_io_connector(uuid,integer,jsonb)',
        'yoao_assets_v1.saved_io_target(uuid,integer,integer,jsonb)',
        'yoao_assets_v1.saved_output_origin(jsonb,text,text)',
        'yoao_assets_v1.capture_training_saved_io(uuid,text,uuid,uuid,text,text,jsonb)',
        'yoao_assets_v1.media_io_creation(uuid,uuid,uuid,text,boolean)',
        'yoao_assets_v1.migration_io_read(uuid,uuid,integer,text,text,integer,integer,boolean)',
        'yoao_assets_v1.begin_operator_auxiliary(jsonb)',
        'yoao_assets_v1.begin_saved_operator_original(jsonb)',
        'yoao_assets_v1.saved_operator_item_original(uuid,uuid)',
        'yoao_assets_v1.saved_operator_auxiliary_original(uuid,uuid)',
        'yoao_assets_v1.operator_auxiliary_material(uuid,uuid)',
        'yoao_assets_v1.operator_item_original_material(uuid,uuid)',
        'yoao_assets_v1.capture_native_pyramid_write_io(uuid,uuid,bigint,uuid,text)',
        'yoao_assets_v1.capture_native_pyramid_read_io(uuid,uuid,jsonb)',
        'yoao_assets_v1.capture_native_pyramid_retirement_io(uuid,uuid,uuid)',
        'public.retire_fixture_native_export_output(uuid)',
        'public.confirm_fixture_export_zip_absent(uuid)'
    ] LOOP
        IF pg_catalog.has_function_privilege(runtime_oid, pg_catalog.to_regprocedure(signature), 'EXECUTE') THEN
            RAISE EXCEPTION 'Ordinary runtime can execute private capability %', signature;
        END IF;
    END LOOP;
    FOREACH signature IN ARRAY ARRAY[
        'yoao_jobs_v1.prepare_dispatch(jsonb)',
        'yoao_jobs_v1.prepare_media_delivery(jsonb)',
        'yoao_jobs_v1.finish_dispatch(jsonb)',
        'yoao_jobs_v1.async_job_list_page(uuid,text,text[],text[],uuid,text,integer,integer)',
        'yoao_jobs_v1.async_job_list_page_scoped(uuid,text,text[],text[],uuid,text,integer,integer,boolean)',
        'yoao_jobs_v1.async_job_list_page_v2(uuid,text,text[],text[],uuid,text,integer,integer,boolean,boolean)',
        'yoao_jobs_v1.async_job_list_page_cursor(uuid,text,text[],text[],uuid,text,integer,timestamptz,uuid)',
        'yoao_jobs_v1.async_job_list_page_cursor_v2(uuid,text,text[],text[],uuid,text,integer,timestamptz,uuid,boolean,boolean)',
        'yoao_jobs_v1.async_job_list_total(uuid,text,text[],text[],uuid,text)',
        'yoao_jobs_v1.async_job_list_total_scoped(uuid,text,text[],text[],uuid,text,boolean)',
        'yoao_jobs_v1.async_job_list_total_v2(uuid,text,text[],text[],uuid,text,boolean,boolean)',
        'yoao_jobs_v1.dataset_job_visible(uuid,uuid)',
        'yoao_notifications_v1.append_notification(jsonb)',
        'yoao_notifications_v1.append_job_terminal_notification(jsonb)',
        'yoao_notifications_v1.delivery_job_scopes(uuid[])',
        'yoao_notifications_v1.inbox_page_scoped(uuid,text,boolean,integer,integer)',
        'yoao_notifications_v1.inbox_page_cursor(uuid,text,boolean,integer,timestamptz,uuid)',
        'yoao_notifications_v1.inbox_page_cursor_scoped(uuid,text,boolean,integer,timestamptz,uuid)',
        'yoao_diagnostics_v1.list_bug_reports_cursor(uuid,boolean,text,text,text,integer,timestamptz,uuid,boolean)',
        'yoao_assets_v1.filtered_dataset_catalog_cursor(uuid,text,text[],boolean,text,uuid,integer,timestamptz,uuid,boolean)',
        'yoao_assets_v1.dataset_workbench_item_matches_cursor(uuid,uuid,uuid,text,text,uuid,text,text,text,integer,integer,integer,integer,uuid,integer,timestamptz,uuid)',
        'yoao_assets_v1.dataset_scene_choices_cursor(uuid,text,integer,text,uuid,boolean)',
        'yoao_assets_v1.visible_dataset_sources_cursor(uuid,uuid,integer,timestamptz,uuid,boolean)',
        'yoao_assets_v1.list_dataset_scans_cursor(uuid,uuid,boolean,boolean,integer,timestamptz,timestamptz,uuid,boolean)',
        'yoao_assets_v1.directory_scan_entry_page_cursor(uuid,uuid,integer,text,boolean)',
        'yoao_assets_v1.directory_registration_entries_cursor(uuid,text,integer,text,boolean)',
        'yoao_assets_v1.directory_registration_changes_cursor(uuid,text,integer,text,boolean)',
        'yoao_assets_v1.directory_relocation_candidates_cursor(uuid,text,integer,text,boolean)',
        'yoao_assets_v1.directory_source_revision_history_cursor(uuid,text,integer,text,integer,boolean)',
        'yoao_assets_v1.directory_reference_replica_list_cursor(uuid,uuid,integer,uuid,integer,uuid,boolean)',
        'yoao_assets_v1.directory_reference_replica_candidates_cursor(uuid,uuid,integer,text,uuid,boolean)',
        'yoao_assets_v1.dataset_quality_run_page_cursor(uuid,uuid,integer,timestamptz,uuid,boolean)',
        'yoao_assets_v1.dataset_quality_result_page_cursor(uuid,uuid,integer,text,text,text,text,uuid,boolean)',
        'yoao_assets_v1.dataset_quality_review_batch_page_cursor(uuid,uuid,integer,timestamptz,uuid,boolean)',
        'yoao_assets_v1.dataset_quality_review_member_page_cursor(uuid,uuid,uuid,integer,uuid,boolean)',
        'yoao_assets_v1.read_video_failures_cursor(uuid,integer,timestamptz,text,boolean)',
        'yoao_assets_v1.storage_fault_page_cursor(uuid,uuid,text,integer,timestamptz,uuid,boolean)',
        'yoao_assets_v1.observe_original_reclamation_cursor(uuid,text,text,text,jsonb,integer,timestamptz,uuid)',
        'yoao_assets_v1.observe_original_retention_cursor(uuid,uuid,integer,boolean,timestamptz,uuid)',
        'yoao_assets_v1.original_verification_history_cursor(uuid,integer,timestamptz,uuid)',
        'yoao_assets_v1.reclaim_history_page_cursor(uuid,integer,timestamptz,uuid)',
        'yoao_assets_v1.migration_inventory_history_cursor(integer,timestamptz,uuid)',
        'yoao_assets_v1.migration_copy_target_candidates_cursor(integer,text,uuid)',
        'yoao_assets_v1.migration_copy_target_candidates_count()',
        'yoao_assets_v1.migration_copy_history_cursor(integer,timestamptz,uuid)',
        'yoao_assets_v1.migration_copy_history_count()',
        'yoao_assets_v1.migration_copy_failed_objects_cursor(uuid,integer,text)',
        'yoao_assets_v1.migration_copy_failed_objects_count(uuid)',
        'yoao_assets_v1.migration_window_history_cursor(integer,timestamptz,uuid)',
        'yoao_jobs_v1.directory_job_page_cursor(uuid,uuid,integer,timestamptz,uuid)',
        'yoao_learning_v1.training_analysis_sample_page_cursor(uuid,text,integer,uuid,boolean,text,integer,text,text,text[])',
        'yoao_learning_v1.selection_recipes_cursor(uuid,boolean,integer,timestamptz,uuid)',
        'yoao_learning_v1.selection_recipe_revisions_cursor(uuid,integer,integer)',
        'yoao_learning_v1.selection_studies_cursor(uuid,integer,timestamptz,uuid)',
        'yoao_learning_v1.list_model_candidates_cursor(uuid,text,text,text,text,timestamptz,timestamptz,integer,timestamptz,uuid)',
        'yoao_learning_v1.list_project_model_releases_cursor(uuid,text,integer,integer)',
        'yoao_learning_v1.selection_trigger_history_cursor(uuid,text,integer,timestamptz,uuid)',
        'yoao_learning_v1.selection_rounds_cursor(uuid,text,integer,timestamptz,uuid)',
        'yoao_learning_v1.selection_decisions_cursor(uuid,integer,timestamptz,uuid)',
        'yoao_learning_v1.selection_feedback_cursor(uuid,integer,timestamptz,uuid)',
        'yoao_learning_v1.list_project_evaluations_cursor(uuid,integer,timestamptz,uuid)',
        'yoao_audit_v1.append_events(jsonb)',
        'yoao_audit_v1.query_events(jsonb)',
        'yoao_audit_v1.platform_maintenance(text,date,bigint,bigint,text,uuid,timestamptz)',
        'yoao_inference_backend_endpoint_v1.capture_backend_endpoint_subject(uuid,uuid,text,text)',
        'yoao_inference_health_observation_v1.capture_health_observation_subject(uuid,uuid,text,text,double precision)',
        'yoao_inference_health_observation_v1.verify_health_observation(text,uuid,uuid,text)',
        'yoao_labeling_v1.create_uploading_task(uuid,uuid,text,text,text,uuid)',
        'yoao_labeling_v1.list_format_adapter_plugins(boolean)',
        'yoao_labeling_v1.list_builtin_format_states()',
        'yoao_labeling_v1.get_builtin_format_state(text)',
        'yoao_labeling_v1.transition_builtin_format_state(jsonb)',
        'yoao_settings_v1.list_custom_plugin_catalog_entries()',
        'yoao_settings_v1.get_custom_plugin_catalog_entry(text)',
        'yoao_settings_v1.upsert_custom_plugin_catalog_entry(jsonb)',
        'yoao_settings_v1.delete_custom_plugin_catalog_entry(text,integer)',
        'yoao_settings_v1.get_master_key_fingerprint()',
        'yoao_settings_v1.set_master_key_fingerprint_if_absent(text)',
        'yoao_settings_v1.put_plugin_icon(text,text,text,bytea)',
        'yoao_settings_v1.get_plugin_icon(text,text)',
        'yoao_settings_v1.plugin_icon_exists(text)',
        'yoao_inference_topology_v1.change_plugin_update_candidate(uuid,uuid,uuid,text,integer)',
        'yoao_inference_topology_v1.plugin_rpc_route(uuid,uuid)',
        'yoao_settings_v1.delete_unreferenced_plugin_icon(text,text[])',
        'yoao_settings_v1.approve_managed_panels(uuid,uuid,jsonb,jsonb)',
        'yoao_settings_v1.bind_managed_panels(uuid,uuid)',
        'yoao_settings_v1.managed_panel_approval(uuid,text)',
        'yoao_settings_v1.list_workbench_plugins()',
        'yoao_settings_v1.get_workbench_plugin(uuid)',
        'yoao_settings_v1.upsert_workbench_plugin(jsonb)',
        'yoao_settings_v1.put_workbench_plugin_asset(uuid,integer,text,text,text,text,bytea)',
        'yoao_settings_v1.get_workbench_plugin_asset(uuid,integer,text)',
        'yoao_settings_v1.set_workbench_plugin_status(uuid,text)',
        'yoao_settings_v1.delete_workbench_plugin(uuid)',
        'yoao_settings_v1.set_project_workbench_plugin_binding(uuid,uuid,boolean,uuid)',
        'yoao_settings_v1.list_project_workbench_plugins(uuid)',
        'yoao_settings_v1.list_workbench_plugin_project_bindings(uuid)',
        'yoao_inference_routing_v1.reconcile_offline_host_reboot_scopes(uuid,text,text)',
        'yoao_inference_topology_v1.register_plugin_deploy_node(uuid,text,text,text,text)',
        'yoao_inference_topology_v1.authenticate_plugin_deploy_node(text)',
        'yoao_inference_topology_v1.revoke_plugin_deploy_node(uuid)',
        'yoao_inference_topology_v1.get_plugin_deploy_node(uuid)',
        'yoao_inference_topology_v1.get_plugin_deploy_node_by_deployment(text)',
        'yoao_inference_topology_v1.list_plugin_deploy_nodes()',
        'yoao_inference_topology_v1.has_encrypted_plugin_credentials()',
        'yoao_inference_topology_v1.has_encrypted_remote_node_keys()',
        'yoao_inference_topology_v1.list_remote_compute_nodes(boolean)',
        'yoao_inference_topology_v1.get_remote_compute_node(uuid)',
        'yoao_inference_topology_v1.get_remote_compute_node_secret(uuid)',
        'yoao_inference_topology_v1.upsert_remote_compute_node(jsonb)',
        'yoao_inference_topology_v1.confirm_remote_compute_node_pair(uuid)',
        'yoao_inference_topology_v1.mark_remote_compute_node_fingerprint_mismatch(uuid,text)',
        'yoao_inference_topology_v1.revoke_remote_compute_node(uuid,text,text,text)',
        'yoao_inference_topology_v1.lock_video_prediction_pool_for_edition(uuid,uuid,uuid,boolean)',
        'yoao_inference_topology_v1.lock_native_prediction_route_for_edition(uuid,uuid,uuid,boolean)',
        'yoao_inference_topology_v1.update_direct_plugin_credentials(uuid,integer,text,text,text)',
        'yoao_inference_topology_v1.enqueue_plugin_removal_job(jsonb)',
        'yoao_inference_topology_v1.get_plugin_removal_job(uuid)',
        'yoao_inference_topology_v1.list_plugin_removal_jobs(uuid)',
        'yoao_inference_topology_v1.update_plugin_removal_job(jsonb)',
        'yoao_learning_v1.list_approved_local_trainer_artifacts(text,text)',
        'yoao_notifications_v1.has_encrypted_notification_credentials()',
        'public.prepare_image_export_scope(uuid,uuid,uuid,uuid,uuid[])',
        'public.image_export_scope_matches(uuid,uuid)'
    ] LOOP
        IF NOT pg_catalog.has_function_privilege(runtime_oid, signature, 'EXECUTE') THEN
            RAISE EXCEPTION 'Ordinary runtime is missing capability %', signature;
        END IF;
    END LOOP;
END;
$ordinary_runtime_verify$;
