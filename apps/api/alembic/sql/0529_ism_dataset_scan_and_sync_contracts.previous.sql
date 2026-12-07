DROP FUNCTION IF EXISTS yoao_assets_v1.due_expired_dataset_scans(timestamptz, integer);
-- aap-statement-break
ALTER TABLE public.dataset_source_sync_schedules
    DROP CONSTRAINT IF EXISTS ck_source_sync_dispatch_lease,
    DROP CONSTRAINT IF EXISTS ck_source_sync_state_refs;
-- aap-statement-break
ALTER TABLE public.dataset_registration_entries
    DROP CONSTRAINT IF EXISTS ck_dataset_registration_entry_error,
    DROP CONSTRAINT IF EXISTS ck_dataset_registration_entry_nonnegative;
-- aap-statement-break
ALTER TABLE public.dataset_registration_runs
    DROP CONSTRAINT IF EXISTS ck_dataset_registration_lifecycle,
    DROP CONSTRAINT IF EXISTS ck_dataset_registration_completed_clean;
-- aap-statement-break
ALTER TABLE public.dataset_scan_runs
    DROP CONSTRAINT IF EXISTS ck_dataset_scan_phase,
    DROP CONSTRAINT IF EXISTS ck_dataset_scan_complete_binding,
    DROP CONSTRAINT IF EXISTS ck_dataset_scan_lifecycle,
    DROP CONSTRAINT IF EXISTS ck_dataset_scan_completed_clean;
