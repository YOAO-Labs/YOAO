DROP FUNCTION IF EXISTS yoao_assets_v1.dataset_quality_review_member_page_cursor(uuid, uuid, uuid, integer, uuid, boolean);
-- aap-statement-break
DROP FUNCTION IF EXISTS yoao_assets_v1.dataset_quality_review_batch_page_cursor(uuid, uuid, integer, timestamptz, uuid, boolean);
-- aap-statement-break
DROP FUNCTION IF EXISTS yoao_assets_v1.dataset_quality_result_page_cursor(uuid, uuid, integer, text, text, text, text, uuid, boolean);
-- aap-statement-break
DROP FUNCTION IF EXISTS yoao_assets_v1.dataset_quality_run_page_cursor(uuid, uuid, integer, timestamptz, uuid, boolean);
-- aap-statement-break
DROP FUNCTION IF EXISTS yoao_assets_v1.directory_reference_replica_candidates_cursor(uuid, uuid, integer, text, uuid, boolean);
-- aap-statement-break
DROP FUNCTION IF EXISTS yoao_assets_v1.directory_reference_replica_list_cursor(uuid, uuid, integer, uuid, integer, uuid, boolean);
-- aap-statement-break
DROP FUNCTION IF EXISTS yoao_assets_v1.directory_source_revision_history_cursor(uuid, text, integer, text, integer, boolean);
-- aap-statement-break
DROP FUNCTION IF EXISTS yoao_assets_v1.directory_relocation_candidates_cursor(uuid, text, integer, text, boolean);
-- aap-statement-break
DROP FUNCTION IF EXISTS yoao_assets_v1.directory_registration_changes_cursor(uuid, text, integer, text, boolean);
-- aap-statement-break
DROP FUNCTION IF EXISTS yoao_assets_v1.directory_registration_entries_cursor(uuid, text, integer, text, boolean);
-- aap-statement-break
DROP FUNCTION IF EXISTS yoao_assets_v1.directory_scan_entry_page_cursor(uuid, uuid, integer, text, boolean);
-- aap-statement-break
DROP FUNCTION IF EXISTS yoao_assets_v1.list_dataset_scans_cursor(uuid, uuid, boolean, boolean, integer, timestamptz, timestamptz, uuid, boolean);
-- aap-statement-break
DROP FUNCTION IF EXISTS yoao_assets_v1.visible_dataset_sources_cursor(uuid, uuid, integer, timestamptz, uuid, boolean);
-- aap-statement-break
DROP FUNCTION IF EXISTS yoao_assets_v1.dataset_scene_choices_cursor(uuid, text, integer, text, uuid, boolean);
-- aap-statement-break
DROP FUNCTION IF EXISTS yoao_assets_v1.dataset_workbench_item_matches_cursor(uuid, uuid, uuid, text, text, uuid, text, text, text, integer, integer, integer, integer, uuid, integer, timestamptz, uuid);
-- aap-statement-break
DROP FUNCTION IF EXISTS yoao_assets_v1.filtered_dataset_catalog_cursor(uuid, text, text[], boolean, text, uuid, integer, timestamptz, uuid, boolean);
-- aap-statement-break
DROP INDEX IF EXISTS public.ix_dataset_quality_review_members_batch_id;
-- aap-statement-break
DROP INDEX IF EXISTS public.ix_dataset_quality_review_batches_run_created_id_desc;
-- aap-statement-break
DROP INDEX IF EXISTS public.ix_dataset_quality_results_run_verified_sha_size;
-- aap-statement-break
DROP INDEX IF EXISTS public.ix_dataset_quality_results_run_review_filename_id;
-- aap-statement-break
DROP INDEX IF EXISTS public.ix_dataset_quality_results_run_filename_id;
-- aap-statement-break
DROP INDEX IF EXISTS public.ix_dataset_quality_runs_dataset_created_id_desc;
-- aap-statement-break
DROP INDEX IF EXISTS public.ix_dataset_reference_replicas_primary_active_priority_id;
-- aap-statement-break
DROP INDEX IF EXISTS public.ix_dataset_source_revisions_source_digest_rev_desc;
-- aap-statement-break
DROP INDEX IF EXISTS public.ix_dataset_source_changes_relocation_candidates;
-- aap-statement-break
DROP INDEX IF EXISTS public.ix_dataset_scan_runs_source_complete_completed_created_id_desc;
-- aap-statement-break
DROP INDEX IF EXISTS public.ix_dataset_scan_runs_source_created_id_desc;
-- aap-statement-break
DROP INDEX IF EXISTS public.ix_dataset_sources_dataset_created_id_desc;
-- aap-statement-break
DROP INDEX IF EXISTS public.ix_dataset_sources_created_id_desc;
-- aap-statement-break
DROP INDEX IF EXISTS public.ix_scenes_dataset_name_id;
-- aap-statement-break
DROP INDEX IF EXISTS public.ix_dataset_items_dataset_type_created_id_desc;
-- aap-statement-break
DROP INDEX IF EXISTS public.ix_dataset_items_dataset_scene_created_id_desc;
-- aap-statement-break
DROP INDEX IF EXISTS public.ix_dataset_items_dataset_created_id_desc;
-- aap-statement-break
DROP INDEX IF EXISTS public.ix_datasets_archived_created_id_desc;
-- aap-statement-break
DROP INDEX IF EXISTS public.ix_datasets_active_created_id_desc;
-- aap-statement-break
DROP INDEX IF EXISTS public.ix_datasets_created_id_desc;
