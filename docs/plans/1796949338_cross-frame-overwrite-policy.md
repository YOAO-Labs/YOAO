# Cross-Frame Task `conflict_policy: "overwrite"` Full-Stack Plan

> Status: awaiting approval
> Release milestone: Not yet determined

## Goal

Enable controlled, auditable, concurrency-safe overwriting of existing same-track 3D boxes in asynchronous cross-frame propagation jobs (`point_cloud_cross_frame` / `POST /api/v1/tasks/{task_id}/cross-frame-jobs`), replacing the current hardcoded `"skip_existing"`-only path across:

1. **PostgreSQL M2B SECURITY DEFINER boundaries** (`yoao_assets_v1._cross_frame_dataset_scope` and `yoao_labeling_v1.cross_frame_write_command`),
2. **Backend API, service, and Celery worker** (`apps/api`),
3. **OpenAPI snapshot & Python SDK / CLI** (`apps/api/openapi.snapshot.json`, `packages/python-sdk`), and
4. **3D Workbench UI (`CrossFrameJobCenter.tsx`) & notification summaries**.

This plan solves the concrete workflow bottleneck where annotators fix an upstream 3D box and re-propagate across a scene range, only to have every already-populated downstream frame skipped.

## Scope

In scope:

- Expanding `conflict_policy` on `CrossFrameJobCreate` (`POST /api/v1/tasks/{task_id}/cross-frame-jobs`) and fixing `POST /api/v1/tasks/{task_id}/cross-frame-jobs/{job_id}/retry-failed` to preserve the parent job's `conflict_policy`.
- Adding an Alembic migration updating `yoao_assets_v1._cross_frame_dataset_scope` (dataset birth/fence validation) and `yoao_labeling_v1.cross_frame_write_command` (in-place `UPDATE` path for existing target `box_3d` annotations with optimistic `expected_version` fencing).
- Hardening `apps/api/app/workers/cross_frame_job.py` for destructive overwrite safety: `was_cancelled = false` filtering, `TaskLock` enforcement, `is_locked` target protection, `temporal_role = "keyframe"` protection tier, duplicate-frame-member detection, worker redelivery idempotency, and per-annotation `AuditLog` entries.
- Extending `AsyncJob.result` telemetry (`updated_count`, `locked_skipped_count`, `keyframe_skipped_count`, per-target affected annotation IDs/before-snapshots) and notification text (`async_job_notify.py`).
- Optional reversible job rollback (`POST /api/v1/tasks/{task_id}/cross-frame-jobs/{job_id}/revert`) scoped cleanly as Phase 3 after core overwrite lands.
- Synchronizing `apps/api/openapi.snapshot.json`, `packages/python-sdk` models/catalog/CLI, `apps/web` generated types + `CrossFrameJobCenter.tsx` UI, and rebuilding dedicated backend/SDK/frontend test suites.

Out of scope:

- Extending async `cross_frame_jobs` to 2D image scenes or `point_mask_3d` (image scenes currently use synchronous `propagate-to-task` / `propagate-batch` without `SceneTrack` records; see [1796914552_point-cloud-workbench-optimization.md](archive/1796914552_point-cloud-workbench-optimization.md) and [1796949339_scene-workbench-video-ui-alignment.md](1796949339_scene-workbench-video-ui-alignment.md)).
- Mutating or re-projecting manually curated 2D camera member boxes (`sensor_role LIKE 'camera_%'`) when a 3D box is overwritten (2D camera members remain independent human truth linked to the same `scene_track_id`).
- Editing historical Alembic migrations (`0344`, `0465`, `0474`); all routine updates ship in a new forward migration using the repository's `_routine_ddl()` pattern.

## Baseline audit

Audited from repository source on 2026-12-11.

| Layer                      | File & lines                                                                                                               | Current limitation / defect                                                                                                                                                                                                                                                                                                                                                                     |
| -------------------------- | -------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Pydantic schema            | `apps/api/app/schemas/cross_frame_job.py:11-32`                                                                            | `conflict_policy: Literal["skip_existing"] = "skip_existing"` rejects any overwrite value at request validation.                                                                                                                                                                                                                                                                                |
| API route (`retry-failed`) | `apps/api/app/api/v1/tasks/cross_frame_jobs.py:349`                                                                        | Hardcodes `conflict_policy="skip_existing"` instead of carrying `payload["conflict_policy"]` from the parent job.                                                                                                                                                                                                                                                                               |
| Birth/fence SQL (M2B)      | `apps/api/alembic/sql/0465_cross_frame_born_dataset_scope.sql:122`                                                         | `OR p_payload ->> 'conflict_policy' IS DISTINCT FROM 'skip_existing' THEN RETURN NULL;` — breaks `aap_worker_job_dataset_birth` receipt capture and `fence_cross_frame_job_dataset_scope` if any other policy is sent.                                                                                                                                                                          |
| Labeling write SQL (M2B)   | `apps/api/alembic/sql/0344_labeling_cross_frame_writes.sql:505-573`                                                        | `yoao_labeling_v1.cross_frame_write_command` is **INSERT-ONLY** with closed JSON key checks. Existing `annotation_write_command('delete')` (`0338:633-650`) cascades soft-delete to 2D camera members, and `annotation_write_command('update')` (`0338:384-387`) unconditionally promotes `temporal_role := 'keyframe'`.                                                                        |
| Celery worker              | `apps/api/app/workers/cross_frame_job.py:348-493`                                                                          | Never reads `payload["conflict_policy"]`; target lookup (`:444-451`) omits `was_cancelled.is_(False)`; does not check `TaskLockService.assert_final_write_available` or target `is_locked`; writes no `AuditLog`; restarts from `target_index=0` on Celery redelivery without skipping committed frames (non-idempotent under overwrite, and fails `stale` if frame 0 bumped `source.version`). |
| Source vs. temporal role   | `apps/api/app/services/labeling_cross_frame_writes.py:392,399`                                                             | Propagated `box_3d` writes `source="manual"` + `temporal_role="derived"`. Manual creation/edits write `temporal_role="keyframe"`. **`source` cannot distinguish human keyframes from propagated boxes — only `temporal_role` can.**                                                                                                                                                             |
| OpenAPI & Python SDK       | `apps/api/openapi.snapshot.json:11539-11544`, `packages/python-sdk/src/yoao/task_workflow_models.py:230`                   | Schema pins `"const": "skip_existing"`; SDK `CrossFrameJobCreateRequest` mirrors `Literal["skip_existing"]`.                                                                                                                                                                                                                                                                                    |
| Frontend UI                | `apps/web/src/api/asyncJobs.ts:107-115`, `apps/web/src/pages/Workbench/stages/three-d/CrossFrameJobCenter.tsx:234,312-322` | Renders a disabled `<select>` locked to `skip_existing` and displays only `成功 / 跳过 / 失败 / 过期` counters (no `覆盖`).                                                                                                                                                                                                                                                                     |
| Tests                      | `apps/api/tests/`                                                                                                          | Dedicated cross-frame job backend tests were removed in earlier cleanup commits (`eabaf53efc`, `f75ea719a4`); no SDK unit tests and no Vitest unit tests for `CrossFrameJobCenter.tsx`.                                                                                                                                                                                                         |

## Target design & invariants

### 1. Three-tier `conflict_policy` contract

Expand `conflict_policy` to a closed three-value enum:

| Policy value          | Behavior when target frame already has an active `box_3d` for the same `track_id`                                                                                                                                  | Default / safety posture                                                     |
| --------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | ---------------------------------------------------------------------------- |
| `"skip_existing"`     | Skip the track on that target frame (current behavior).                                                                                                                                                            | Default; non-destructive.                                                    |
| `"overwrite_derived"` | Overwrite target in place **only if** `temporal_role IN ('derived', 'sample')` and `is_locked = false`. Human-curated `temporal_role = 'keyframe'` boxes are preserved and counted under `keyframe_skipped_count`. | Recommended overwrite mode for re-running propagation after an upstream fix. |
| `"overwrite"`         | Overwrite target in place for **any** `temporal_role` (including `'keyframe'`) when `is_locked = false`. Locked boxes (`is_locked = true`) are still skipped and counted under `locked_skipped_count`.             | Explicit destructive mode; requires explicit confirmation prompt in UI.      |

> Why three values instead of `"overwrite"` + `protect_keyframes: bool`? `singleflight_key` (`services/cross_frame_job.py:97`) and `yoao_assets_v1._cross_frame_dataset_scope` already inspect `conflict_policy` directly as a single canonical scalar. A self-describing three-value enum makes illegal combinations unrepresentable in Pydantic, OpenAPI, SQL, SDK, CLI, and UI.

### 2. In-place `UPDATE` via M2B Labeling SQL routine (never soft-delete + recreate)

Soft-deleting and recreating a target `box_3d` would cascade-delete linked 2D camera annotations (`0338_labeling_annotation_writes.sql:633-650`), detach `annotation_comments` / `annotation_feedbacks` / `point_cloud_quality_issues` / `parent_annotation_id`, and fracture `/annotations/{id}/history`.

Instead, add a new Alembic migration (`apps/api/alembic/versions/<next>_cross_frame_overwrite_policy.py`) using `_routine_ddl()` to update two SECURITY DEFINER functions:

1. **`yoao_assets_v1._cross_frame_dataset_scope`**:
   - Allow `p_payload ->> 'conflict_policy' IN ('skip_existing', 'overwrite_derived', 'overwrite')`.
   - Keep `cross_frame_birth_identity_matches` (`0465_worker_job_dataset_scope.sql:32-57`) valid when retrying jobs with any of the three policies.
2. **`yoao_labeling_v1.cross_frame_write_command`**:
   - Extend the closed JSON contract (`apps/api/app/modules/labeling/cross_frame_write_contract.py`) with an optional `target_overwrites` array (default empty, preserving 100% backward compatibility with existing sync `propagate` / `propagate_batch` / `interpolate_range` callers).
   - For each entry in `target_overwrites`:
     - Lock the target `annotations` row `FOR UPDATE` and verify `task_id = target_task_id`, `is_active = true`, `was_cancelled = false`, `sensor_role IS NULL`, `geometry ->> 'type' = 'box_3d'`, `is_locked = false`, `version = expected_version`, `class_name = source_class_name`, and `track_id = expected_track_id`.
     - Execute an **in-place `UPDATE public.annotations`**:
       - Update `geometry` (ego-compensated PSR + `convention_at_create`), `updated_at = now()`, `version = version + 1`.
       - Explicitly set `temporal_role = 'derived'` (never auto-promoting to `'keyframe'`) and keep `source = 'manual'` (matching existing propagated `box_3d` semantics).
       - **Attribute policy (default)**: preserve target's existing `attributes` and `attributes_meta` so frame-specific attributes (e.g., `occlusion`, `truncation`) are not wiped by a geometric re-propagation; if target `attributes` is empty/null, seed from source. _(See Open Decision #2 if full attribute overwrite is preferred.)_
       - Preserve `id`, `scene_track_id`, `track_id`, `class_name`, `is_hidden`, `z_order`, `ground_truth`, `confidence`, and all linked 2D camera members and foreign-key records.
     - Touch `scene_tracks` via `scene_track_domain_command('ensure')` so track revision/timestamps stay coherent without triggering `track_class_conflict`.

### 3. Worker concurrency, guardrails, idempotency, and audit

Inside `apps/api/app/workers/cross_frame_job.py`:

1. **Active target query fix**: Filter existing target `box_3d` rows with `is_active.is_(True)`, `was_cancelled.is_(False)`, `sensor_role.is_(None)`, and `geometry["type"].astext == "box_3d"`.
2. **Duplicate `track_id` guard**: Because `box_3d` has no unique index on `(task_id, track_id)`, if a target frame contains `> 1` active `box_3d` for a source `track_id`, mark that frame `failed` with `reason="duplicate_frame_member"` rather than guessing which row to overwrite.
3. **`TaskLock` enforcement**: Call `TaskLockService.assert_final_write_available(db, target_task_id, actor_user_id, allow_own=True)` under the target task row lock. If another user currently holds an active lock on `target_task_id`, fail only that frame with `reason="target_task_locked_by_other"` (retryable via `retry-failed`) instead of clobbering their live edit.
4. **Per-track conflict resolution**:
   - Missing on target -> `target_creates` (`created_count`).
   - Present & `target.is_locked` -> skip (`locked_skipped_count`).
   - Present & `conflict_policy == "skip_existing"` -> skip (`skipped_count`).
   - Present & `conflict_policy == "overwrite_derived"` & `target.temporal_role == "keyframe"` -> skip (`keyframe_skipped_count`).
   - Otherwise -> `target_overwrites` with `expected_version = target.version` (`updated_count`).
5. **Worker redelivery idempotency**:
   - Before entering the per-frame loop, read existing settled `items` in `job.result` and skip any `target_index` already marked `succeeded`, `skipped`, `missing`, `unavailable`, or `not_editable`.
   - Persist `effective_source_versions` into `job.result` whenever frame 0 promotes a source box (`track_id` assignment or `temporal_role = 'keyframe'` bump), so a Celery redelivery after crash does not falsely mark remaining frames `stale` or double-overwrite already-committed frames.
6. **Audit trail**:
   - Emit `AuditService.log` (`AuditAction.ANNOTATION_CREATE` / `AuditAction.ANNOTATION_UPDATE`) per created/overwritten annotation with `{ "cross_frame_job_id": str(job_id), "conflict_policy": conflict_policy, "source_task_id": str(source_task_id), "previous_temporal_role": ... }` so `/annotations/{id}/history` shows exact batch provenance.
7. **`retry-failed` propagation**:
   - Fix `apps/api/app/api/v1/tasks/cross_frame_jobs.py:349` to read `payload.get("conflict_policy", "skip_existing")` rather than hardcoding `"skip_existing"`.
8. **Result & notification schema**:
   - Extend per-frame item and aggregate summary (`services/cross_frame_job.py:summarize_items`, `services/async_job_notify.py`) with `updated_count`, `updated_annotation_count`, `locked_skipped_count`, `keyframe_skipped_count` while keeping all existing fields (`created_count`, `skipped_count`, `succeeded`, `skipped`, `failed`, `stale`) backward-compatible.

### 4. Optional reversible rollback (Phase 3)

For `"overwrite"` / `"overwrite_derived"`, record bounded pre-overwrite snapshots (`annotation_id`, `task_id`, `before_geometry`, `before_temporal_role`, `before_version`, `after_version`) in a dedicated child table (e.g. `cross_frame_job_mutations` rather than bloating `AsyncJob.result` JSONB, which can hit megabytes on `100 frames × 500 boxes`). Expose `POST /api/v1/tasks/{task_id}/cross-frame-jobs/{job_id}/revert` that restores `before_geometry` + `before_temporal_role` (and soft-deletes rows created by the job) only when `annotation.version == after_version` and task editability/locks still hold, matching `SceneTrackOperation` revert semantics.

## Staged execution plan

| Phase                  | Slice                                                       | Primary files                                                                                                                                                                                                                                                                                                                                                                                                                                               | Acceptance criteria                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                   |
| ---------------------- | ----------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **Phase 0**            | M2B SQL migration + Labeling contract extension             | New `apps/api/alembic/versions/*_cross_frame_overwrite_policy.py`, `apps/api/app/modules/labeling/cross_frame_write_contract.py`, `apps/api/app/services/labeling_cross_frame_writes.py`                                                                                                                                                                                                                                                                    | (1) Migration applies cleanly on a disposable test database (`alembic upgrade head`). (2) `yoao_assets_v1._cross_frame_dataset_scope` accepts `skip_existing`, `overwrite_derived`, and `overwrite` and writes valid birth receipts. (3) `yoao_labeling_v1.cross_frame_write_command` updates existing `box_3d` rows in place with `expected_version` fencing, preserving `id`, comments, 2D camera members, and `temporal_role = 'derived'`, while rejecting locked rows and version mismatches.                                                                                     |
| **Phase 1**            | Backend API, Celery worker hardening, audit & backend tests | `apps/api/app/schemas/cross_frame_job.py`, `apps/api/app/api/v1/tasks/cross_frame_jobs.py`, `apps/api/app/services/cross_frame_job.py`, `apps/api/app/services/async_job_notify.py`, `apps/api/app/workers/cross_frame_job.py`, new `apps/api/tests/test_cross_frame_jobs.py`                                                                                                                                                                               | (1) `POST /cross-frame-jobs` accepts all three policies; `retry-failed` preserves the parent job's `conflict_policy`. (2) Worker enforces `was_cancelled = false`, `TaskLock`, `is_locked`, keyframe protection (`overwrite_derived`), duplicate-member guard, redelivery idempotency, and `AuditLog` writes. (3) Running Celery worker is refreshed and verified against the new task signature. (4) New pytest suite covers all three policies, 2D camera member preservation, concurrent lock/version conflicts, source stale detection, retry-failed, and redelivery idempotency. |
| **Phase 2**            | OpenAPI, Python SDK/CLI & 3D Workbench UI                   | `apps/api/openapi.snapshot.json`, `packages/python-sdk/src/yoao/task_workflow_models.py`, `packages/python-sdk/src/yoao/_operation_catalog.generated.json`, `packages/python-sdk/tests/test_cross_frame_jobs.py`, `apps/web/src/api/generated/types.gen.ts`, `apps/web/src/api/asyncJobs.ts`, `apps/web/src/pages/Workbench/stages/three-d/CrossFrameJobCenter.tsx`, `CrossFrameJobCenter.test.tsx`, `apps/web/e2e/tests/workbench-pointcloud-edit.spec.ts` | (1) OpenAPI snapshot, SDK catalog, and `yoao-sdk-contracts` coverage manifest pass cleanly. (2) `CrossFrameJobCenter` enables policy selection (`跳过已有同轨迹框` / `仅覆盖派生框（保护关键帧）` / `覆盖全部（含关键帧）`), displays inline destructive warning + explicit confirmation when `overwrite` is selected, and shows `覆盖 N` in job summaries. (3) Vitest, Playwright mock E2E, and live Chromium verification against refreshed API + Celery confirm end-to-end overwrite without disturbing 2D camera members or comments.                                             |
| **Phase 3 (Optional)** | Reversible job rollback                                     | New migration for `cross_frame_job_mutations`, `POST /api/v1/tasks/{task_id}/cross-frame-jobs/{job_id}/revert`, SDK method, `CrossFrameJobCenter` revert button                                                                                                                                                                                                                                                                                             | One-click rollback restores overwritten boxes and removes created boxes when target versions have not drifted, returning structured conflict report otherwise.                                                                                                                                                                                                                                                                                                                                                                                                                        |

## Open decisions (confirm before implementation)

1. **Policy granularity**: Confirm the three-tier enum `"skip_existing" | "overwrite_derived" | "overwrite"` (recommended so users can safely re-propagate without wiping hand-edited keyframes), vs. a binary `"skip_existing" | "overwrite"` where `"overwrite"` always overwrites keyframes.
2. **Per-frame attributes on overwrite**: When overwriting an existing target `box_3d`, should we **preserve the target frame's existing `attributes`/`attributes_meta`** (recommended, because occlusion/truncation vary per frame) and only seed from source when target attributes are empty, OR overwrite target attributes with source attributes?
3. **Phase 3 rollback scope**: Should Phase 3 (`POST /cross-frame-jobs/{job_id}/revert` with `cross_frame_job_mutations` snapshot table) ship in the same wave as Phase 0–2, or stay deferred until core overwrite + `AuditLog` provenance is verified?

## Verification & documentation checklist

- **Database & backend**: Disposable test DB migration (`alembic upgrade head`), `pytest apps/api/tests/test_cross_frame_jobs.py`, Celery worker refresh per `.agents/skills/yoao-runtime/SKILL.md`.
- **Contracts & SDK**: Regenerate `apps/api/openapi.snapshot.json`, `packages/python-sdk` catalog, and `apps/web/src/api/generated/types.gen.ts` per `.agents/skills/yoao-sdk-contracts/SKILL.md`.
- **Frontend**: `pnpm --filter web typecheck`, `pnpm --filter web lint:css-tokens`, Vitest (`CrossFrameJobCenter`), live `agent-browser` verification against running API + Celery.
- **Docs**: Update `CHANGELOG.md`, `YOAO-Labs/YOAO-Docs` (`user-guide/workbench/pointcloud-crossframe.md`, `user-guide/workbench/pointcloud-view.md`, `dev/reference/point-cloud-data-model.md`, API reference sync).
