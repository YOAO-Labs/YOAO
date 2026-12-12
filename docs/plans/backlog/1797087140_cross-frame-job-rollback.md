# Cross-frame propagation job rollback

> Status: research-draft · Phase 3 of [cross-frame overwrite policy](../archive/1796949338_cross-frame-overwrite-policy.md)
>
> Unscheduled. Follow the [promotion gate](README.md#promotion-gate) before seeking implementation approval.

## Scope

Allow an editor to undo one 3D propagation job using `overwrite_derived` or `overwrite`. Restore the prior geometry and temporal role of updated boxes and soft-delete boxes created by that job. Leave skipped boxes, camera members and comments untouched. Existing audit records alone cannot reconstruct prior geometry.

## Proposed contract

- Record each create or update in the same transaction as the annotation write. Keep job, task and annotation IDs, mutation kind, prior geometry and temporal role for updates, and before/after versions in a bounded `cross_frame_job_mutations` table.
- Expose `POST /api/v1/tasks/{task_id}/cross-frame-jobs/{job_id}/revert` through the SDK and the job center. Recheck authorization, editability, locks and post-write versions before applying changes. Report conflicts without overwriting later edits.
- Before promotion, compare the current scene-track revert contract, set snapshot retention and storage limits, and decide whether conflicts block the whole job or individual targets.

## Acceptance

Verify a mixed create/update job, a later manual edit, a newly locked target, permission loss, missing snapshots and repeat requests. Confirm that the UI reports restored, removed and conflicting boxes accurately and that a retry cannot undo another edit.
