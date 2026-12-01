DROP FUNCTION IF EXISTS yoao_learning_v1.training_force_release_preview_lease(text,uuid,bigint,timestamptz,text);
-- aap-statement-break
DROP FUNCTION IF EXISTS yoao_learning_v1.training_recover_preview(uuid,text,uuid,text,boolean,text,timestamptz,text,uuid,boolean);
-- aap-statement-break
ALTER TABLE public.training_previews
    DROP CONSTRAINT IF EXISTS ck_training_preview_lifecycle,
    DROP CONSTRAINT IF EXISTS ck_training_preview_succeeded_clean;
-- aap-statement-break
ALTER TABLE public.training_preview_resource_leases
    DROP CONSTRAINT IF EXISTS ck_training_preview_resource_lease_fence_epoch;
-- aap-statement-break
ALTER TABLE public.training_previews
    DROP COLUMN IF EXISTS lease_fence_epoch;
-- aap-statement-break
ALTER TABLE public.training_preview_resource_leases
    DROP COLUMN IF EXISTS fence_epoch;
-- aap-statement-break
ALTER TABLE public.trained_model_deployments
    DROP CONSTRAINT IF EXISTS ck_trained_model_deployment_check_lease,
    DROP CONSTRAINT IF EXISTS ck_trained_model_deployment_failed_isolated,
    DROP CONSTRAINT IF EXISTS ck_trained_model_deployment_ready_clean;
