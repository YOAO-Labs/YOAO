DROP FUNCTION IF EXISTS yoao_assets_v1.migration_window_history_cursor(integer, timestamptz, uuid);
-- aap-statement-break
DROP FUNCTION IF EXISTS yoao_assets_v1.migration_copy_failed_objects_count(uuid);
-- aap-statement-break
DROP FUNCTION IF EXISTS yoao_assets_v1.migration_copy_failed_objects_cursor(uuid, integer, text);
-- aap-statement-break
DROP FUNCTION IF EXISTS yoao_assets_v1.migration_copy_history_count();
-- aap-statement-break
DROP FUNCTION IF EXISTS yoao_assets_v1.migration_copy_history_cursor(integer, timestamptz, uuid);
-- aap-statement-break
DROP FUNCTION IF EXISTS yoao_assets_v1.migration_copy_target_candidates_count();
-- aap-statement-break
DROP FUNCTION IF EXISTS yoao_assets_v1.migration_copy_target_candidates_cursor(integer, text, uuid);
-- aap-statement-break
DROP FUNCTION IF EXISTS yoao_assets_v1.migration_inventory_history_cursor(integer, timestamptz, uuid);
-- aap-statement-break
DROP FUNCTION IF EXISTS yoao_assets_v1.reclaim_history_page_cursor(uuid, integer, timestamptz, uuid);
-- aap-statement-break
DROP FUNCTION IF EXISTS yoao_assets_v1.original_verification_history_cursor(uuid, integer, timestamptz, uuid);
-- aap-statement-break
DROP FUNCTION IF EXISTS yoao_assets_v1.observe_original_retention_cursor(uuid, uuid, integer, boolean, timestamptz, uuid);
-- aap-statement-break
DROP FUNCTION IF EXISTS yoao_assets_v1.observe_original_reclamation_cursor(uuid, text, text, text, jsonb, integer, timestamptz, uuid);
-- aap-statement-break
DROP FUNCTION IF EXISTS yoao_jobs_v1.directory_job_page_cursor(uuid, uuid, integer, timestamptz, uuid);
-- aap-statement-break
DROP FUNCTION IF EXISTS yoao_assets_v1.storage_fault_page_cursor(uuid, uuid, text, integer, timestamptz, uuid, boolean);
-- aap-statement-break
DROP FUNCTION IF EXISTS yoao_assets_v1.read_video_failures_cursor(uuid, integer, timestamptz, text, boolean);
-- aap-statement-break
DROP INDEX IF EXISTS public.ix_video_frame_cache_failed_updated_id;
-- aap-statement-break
DROP INDEX IF EXISTS public.ix_video_chunks_failed_updated_id;
-- aap-statement-break
DROP INDEX IF EXISTS public.ix_agent_registrations_site_created_id_desc;
-- aap-statement-break
DROP INDEX IF EXISTS public.ix_agent_registrations_created_id_desc;
-- aap-statement-break
DROP INDEX IF EXISTS public.ix_sites_created_id_desc;
-- aap-statement-break
DROP INDEX IF EXISTS public.ix_migration_window_created_id_desc;
-- aap-statement-break
DROP INDEX IF EXISTS public.ix_migration_copy_created_id_desc;
-- aap-statement-break
DROP INDEX IF EXISTS public.ix_migration_inventory_created_job_desc;
-- aap-statement-break
DROP INDEX IF EXISTS public.ix_reclaim_retirement_requested_id_desc;
-- aap-statement-break
DROP INDEX IF EXISTS public.ix_managed_verification_retirement_requested_id_desc;
-- aap-statement-break
DROP INDEX IF EXISTS public.ix_managed_hold_retirement_active_created_id;
-- aap-statement-break
DROP INDEX IF EXISTS public.ix_managed_retirement_retired_id;
-- aap-statement-break
DROP INDEX IF EXISTS public.ix_dataset_sources_location_created_id_desc;
-- aap-statement-break
DROP INDEX IF EXISTS public.ix_storage_locations_agent_name_id;
-- aap-statement-break
DROP INDEX IF EXISTS public.ix_storage_locations_name_id;
-- aap-statement-break
DROP INDEX IF EXISTS public.ix_migration_copy_deltas_copy_failed_object_id;
-- aap-statement-break
DROP INDEX IF EXISTS public.ix_storage_fault_states_loc_state_last_failed_id_desc;
-- aap-statement-break
DROP INDEX IF EXISTS public.ix_storage_fault_states_loc_last_failed_id_desc;
