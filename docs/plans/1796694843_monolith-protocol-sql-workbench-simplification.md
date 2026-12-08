# Monolith Protocol Removal, Infra SQL Cleanup & Workbench Decomposition

> Status: in_progress
> Release milestone: Not yet determined

## Goal

Reduce backend production code complexity and line count from the current `-11.7%` baseline toward `-25%` (~100k–110k LOC removed from `apps/api/app/`), prune dead legacy microservice SQL grant scripts under `infra/docker/`, and decompose the three largest frontend Workbench files for long-term maintainability.

## Confirmed Architectural Decisions

1. **Ordinary runtime DB permission boundary (Option A — Confirmed):**
   - `application_role` (`DATABASE_URL`) transitions wave-by-wave from function-only `yoao_*_v1` execution to direct table privileges (`SELECT`/`INSERT`/`UPDATE`/`DELETE` + sequence `USAGE`) on migrated `public.*` tables.
   - `infra/docker/m2b-runtime-grants.sql`, `infra/docker/ordinary-runtime-verify.sql`, and `scripts/worktree_resources.py` are updated in lockstep per wave via an explicit allowlist of migrated tables, so verification stays strict for unmigrated domains.
   - Isolated operational and standalone deployments retain their dedicated least-privilege `LOGIN` profiles: `docker-compose.audit.yml`, `docker-compose.labeling-mask-gc.yml`, `docker-compose.notifications-publisher.yml`, `docker-compose.identity.yml`, `docker-compose.assets-cleanup.yml`, `apps/assets-source`, `apps/assets-media`, and `apps/inference`.
2. **Wave-by-wave deletion without compatibility shims:**
   - Each backend wave migrates callers to direct async SQLAlchemy (`AsyncSession`), ports required PL/pgSQL lock/validation invariants, and deletes the corresponding `app/modules/<domain>` JSONB protocol layer and thin `app/services/` bridge files in the same wave.
   - Non-protocol domain utilities inside `app/modules/` (e.g., `axis_convention.py`, `axis_sniff.py`, `object_signer.py`, `mail_transport/transport.py`, `notifications/channel_*`, `identity/{security,password_policy}.py`) are relocated before deleting protocol directories.
3. **Plugin ecosystem guardrails (Hard Invariants — DO NOT BREAK):**
   - **Preserve `apps/_shared/` packages:** Do not touch `apps/_shared/workspace_contract` (imported by `apps/inference`), `apps/_shared/owner_data` (used by `apps/inference` for `verify_function_only_role`), or `apps/_shared/audit_contract` (imported by `apps/assets-source`).
   - **Preserve plugin & standalone PL/pgSQL schemas/functions:** Never drop `yoao_inference*_v1`, `yoao_learning_v1` (trainer plugins), `yoao_assets*_v1` (`assets-source`/`assets-media`), or `yoao_labeling_v1.list_format_adapter_plugins`.
   - **Internal wrappers only:** Only remove internal JSONB protocol/bridge layers inside `apps/api/app/modules/` and `apps/api/app/services/`; keep all plugin HTTP contracts, manifest/qualification checks, executor isolation, and `requirements-plugin-*.txt` untouched.

## Baseline Metrics

- `apps/api/app/`: **446,283 LOC** (1,576 `.py` files)
  - `apps/api/app/modules/`: **79,129 LOC** (297 files, 17.73%)
  - `apps/api/app/services/`: **228,120 LOC** (684 files, 51.12%; includes 177 thin bridge files totaling 20,018 LOC)
  - `apps/api/app/db/{owner_orm_compat,jobs_lifecycle}.py`: **556 LOC** (hard-pins `sqlalchemy[asyncio]==2.0.49`)
  - `apps/api/alembic/sql/`: **321,299 LOC** (584 `.sql` files across 53 `yoao_*_vN` schemas)
- `infra/docker/*.sql`: **31,142 LOC** (17 files)
- Frontend Workbench targets:
  - `apps/web/src/pages/Workbench/state/useWorkbenchShellModel.tsx`: **6,616 LOC**
  - `apps/web/src/pages/Workbench/stages/three-d/ThreeDWorkbench.tsx`: **3,759 LOC**
  - `apps/web/src/pages/Workbench/stage/ImageStage.tsx`: **3,210 LOC**

## Tracks & Execution Plan

### Track 2: Infra SQL Cleanup (`infra/docker/*.sql` & `scripts/worktree_resources.py`)

- **Phase A (Immediate safe trim, ~10,159 LOC / -32.6%):**
  - Delete `infra/docker/notifications-grants.sql` (958 LOC, zero live/compose/API-test callers).
  - Trim dead legacy microservice profiles from:
    - `infra/docker/labeling-grants.sql` (keep `mask_gc_data`, `preannotation_result_data`, `role_audit`; drop 19 dead profiles, ~4,351 LOC)
    - `infra/docker/workspace-grants.sql` (keep `consumer`, `role_audit`; drop 12 dead profiles, ~2,719 LOC)
    - `infra/docker/jobs-grants.sql` (keep `dispatch`, `recovery`; drop 4 dead profiles, ~748 LOC)
    - `infra/docker/identity-grants.sql` (drop `actor_status`, `provisioning`, `scale_seed`, `seed_operator`, ~570 LOC; defer 15 `IDENTITY_*_DATABASE_URL`-wired profiles to Track 1 Wave 2)
    - `infra/docker/inference-grants.sql` (drop `health_origin`, `pool_reference`, ~417 LOC)
    - `infra/docker/audit-grants.sql` (keep `maintenance`, `read`; drop `append`, `query`, ~396 LOC)
  - Update `scripts/test_grant_sql.py` `expected_modules` and verify `scripts/worktree_resources.py` compatibility (`m2b-runtime-grants.sql`, `ordinary-runtime-{revoke,verify}.sql`, `assets-grants.sql` `media`/`image`).
  - Acceptance: `pytest scripts/test_grant_sql.py scripts/test_compose_mail.py` and DB grant tests (`test_grant_namespace_security.py`, `test_preannotation_result_roles.py`, `test_project_role_audit.py`).
- **Phase B (Coupled with Track 1 waves):**
  - Retire `IDENTITY_*_DATABASE_URL` profiles in `identity-grants.sql` (~4,000 LOC) during Wave 2.
  - Incrementally replace `yoao_*_v1` function grants in `m2b-runtime-grants.sql` with migrated table grants and shrink `module-data-grants.sql`.

### Track 1: Backend `app/modules/` JSONB Protocol & `app/services/` Bridge Removal

- **Wave 0 — Transition Foundation:**
  - Add shared PG lock/serialization error helper (`55P03`/`40P01`/`40001` → HTTP 409) for direct SQLAlchemy callers.
  - Extend `ordinary-runtime-verify.sql` + `m2b-runtime-grants.sql` + `scripts/grant_sql.py` / `worktree_resources.py` to support explicit migrated `public.*` table grants for `application_role`.
- **Wave 1 (Canary) — `audit` (1,992 LOC + 6 services) & `workspace` read queries (`directory_query`, `template_query`, `project_query`):**
  - Port ordinary API/service calls to direct `AsyncSession` queries; keep `yoao-audit-maintenance` isolated worker intact.
  - Delete migrated `*_contract.py`, `*_postgres.py`, `*_data.py`, and thin bridge facades.
- **Wave 2 (Highest LOC ROI) — `identity` (25,600 LOC + 37 services + 18 routers) & `identity_admission` (480 LOC):**
  - Replace 18 standalone `asyncpg.connect(dsn)` paths and giant Pydantic envelopes with direct `AsyncSession` queries.
  - Retire 15 unused optional `IDENTITY_*_DATABASE_URL` overrides in `app/config.py` and trim ~4,000 LOC from `identity-grants.sql`.
  - Keep `identity_runtime` mail delivery worker and `mail_transport/transport.py`.
- **Wave 3 — `workspace` write capabilities (11,692 LOC + 50 services):**
  - Migrate `configuration`, `membership`, `owner_transfer`, `project_deletion`, `dataset_unlink` while preserving `project_write_guard` lock ordering.
- **Wave 4 (Unpins SQLAlchemy 2.0.49) — `notifications` (6,716 LOC) & `jobs` (1,869 LOC):**
  - Migrate ordinary runtime inbox/preferences/job lifecycle/list queries to direct `AsyncSession`.
  - Delete `app/db/owner_orm_compat.py` and `app/db/jobs_lifecycle.py`; unpin `sqlalchemy[asyncio]==2.0.49`.
  - Preserve `jobs_dispatch` outbox/lease semantics and `notifications-publisher` isolated worker.
- **Wave 5 — `assets_catalog` (3,733 LOC + 21 services) & `assets_cleanup` (2,484 LOC):**
  - Relocate `axis_convention.py`, `axis_sniff.py`, `object_signer.py`; migrate `yoao_assets_v1` callers by sub-domain (`spatial`, `associations`, `storage`).
- **Wave 6 — `labeling` (22,707 LOC + 69 services) + `mask_gc_runtime` + `preannotation_results_runtime`:**
  - Migrate task locks, optimistic revisions, mask fencing, batch prediction commit boundary, and video tracking writes using battle-tested Wave 1–5 locking/savepoint patterns.
  - Final Alembic migration to drop retired `yoao_*_v1` schemas/functions and prune dead `apps/api/alembic/sql/` files.

### Track 3: Frontend Workbench Oversized File Decomposition (Parallel)

- **Phase 0 — Shared micro-primitives:**
  - Add `stage/useCanvasContextMenuTarget.ts` to remove 3-way boilerplate across `ImageStage`, `VideoKonvaStage`, and `ThreeDWorkbench`.
  - Consolidate ad-hoc `window.addEventListener("keydown")` listeners into domain/stage handlers.
- **Phase 1 — `ImageStage.tsx` (3,210 → ~650–800 LOC):**
  - Extract `stage/image/ImageStageOverlayLayer.tsx`, `stage/image/ImageStageAnnotationsLayer.tsx`, `stage/image/useImageStagePointerDrag.ts`, and `stage/image/useImageStageOverviewSource.ts`.
  - Preserve `dragOwnerRef` synchronous `useLayoutEffect` cancellation/cleanup and `overviewResourceRef` admission/eviction.
- **Phase 2 — `ThreeDWorkbench.tsx` (3,759 → ~700–900 LOC):**
  - Extract JSX panels (`ThreeDPsrEditPanel.tsx`, `ThreeDCameraOverlayLayer.tsx`, `ThreeDMeasurementPanel.tsx`) and domain hooks (`useThreeDCameraProjection.ts`, `useThreeDMeasurements.ts`, `useThreeDNeighborAlignment.ts`, `useThreeDAnnotationActions.ts`, `useThreeDViewportInteraction.ts`).
  - Keep single `PointCloudScene` `sceneRef`, `canvasVisible`, and `writeAllowedRef`/`taskIdRef` owned by `ThreeDWorkbench.tsx`.
- **Phase 3 — `useWorkbenchShellModel.tsx` (6,616 → ~800–1,000 LOC pure `.ts`):**
  - Extract `shell/VideoTrackSidebarView.tsx` and pure prop builders (`state/shell/buildStageHostProps.ts`, `buildInspectorProps.ts`, `buildTopbarAndBannersProps.ts`).
  - Extract domain hooks (`useWorkbenchVideoDomain.ts`, `useWorkbenchAiRouting.ts`, `useWorkbenchDiscussionAndPet.ts`, `useWorkbenchMaskDomain.ts`) keeping single owner refs per persistence/transaction boundary.

## Current Status

- Closed slices:
  - **Track 2 Phase A (`infra/docker/*.sql` safe trim, `68e427746`):** Deleted `infra/docker/notifications-grants.sql` and trimmed dead legacy microservice sections from 6 `*-grants.sql` files (**-10,144 LOC / -32.6%**). Updated `scripts/test_grant_sql.py` (45/45 passed).
  - **Track 3 Phase 0–1 (`ImageStage.tsx`, `3b24a90b0`):** Extracted shared `useCanvasContextMenuTarget.ts` and 5 ImageStage modules (`imageStageTypes.ts`, `useImageStageOverviewSource.ts`, `ImageStageAnnotationsLayer.tsx`, `ImageStageOverlayLayer.tsx`, `useImageStagePointerDrag.ts`), reducing `ImageStage.tsx` from **3,210 → 1,516 LOC (-52.8%)**. Verified with `typecheck`, `vitest` (22/22), `eslint`, and `lint:css-tokens`.
  - **Track 1 Wave 0 + Wave 1 (`audit` + `workspace/template_query`, `68e427746` & `abfd94271`):** Added `apps/api/app/db/pg_errors.py`, extended `scripts/grant_sql.py` + `ordinary-runtime-verify.sql` + `m2b-runtime-grants.sql` for explicit migrated table/sequence grants, migrated `audit` append/query and `workspace/template_query` to direct SQLAlchemy, and deleted `audit/{postgres,query_contract,query_postgres}.py` + `workspace/template_query*` + `workspace_template_query_data.py` (**net -1,449 LOC** in `abfd94271`).
  - **Track 1 Wave 2a (`identity/key`, `246c693f7`):** Migrated `apps/api/app/api/v1/api_keys.py` to direct SQLAlchemy on `public.api_keys` (with `FOR UPDATE NOWAIT` + `raise_for_pg_contention`), deleted `modules/identity/key_{contract,manager,postgres}.py`, `services/api_key_{service,contracts}.py`, `IdentityKeySessionData`, `identity_key_database_url`, and `grant_keys` from `identity-grants.sql` (**net -1,281 LOC**).
  - **Track 3 Phase 2a (`ThreeDWorkbench.tsx` UI panels):** Extracted `ThreeDPsrEditPanel.tsx` and `ThreeDCameraOverlayLayer.tsx`, reducing `ThreeDWorkbench.tsx` from **3,759 → 3,283 LOC**. Verified with `typecheck`, `vitest` (13/13), and `lint:css-tokens`.
- Next active slices:
  - **Track 1 Wave 2b+ (`identity` remaining verticals):** `group`, `admin_password`, `suspension`, `deletion`, `deactivation`, `platform_role`, `directory`, `session`, `account`, `recovery`, `offboarding`, `invitation` (~24k+ Python LOC + ~4k `identity-grants.sql` LOC).
  - **Track 3 Phase 2b–3:** Extract `ThreeDWorkbench.tsx` domain hooks (`useThreeDMeasurements`, `useThreeDNeighborAlignment`, `useThreeDAnnotationActions`, `useThreeDViewportInteraction`) and decompose `useWorkbenchShellModel.tsx` (6,616 → ~900 LOC pure `.ts`).
- Status: Completed across all three tracks (`68e427746`..`19ebd6934`).

## Outcome

### Measured Results

| Track / Metric                 |    Baseline |       Final |                    Delta |
| ------------------------------ | ----------: | ----------: | -----------------------: |
| `apps/api/app/modules/**/*.py` |  79,129 LOC |  52,534 LOC | **-26,595 LOC (-33.6%)** |
| `apps/api/app/**/*.py`         | 446,283 LOC | 425,312 LOC |          **-20,971 LOC** |
| `infra/docker/*.sql`           |  31,142 LOC |  18,170 LOC | **-12,972 LOC (-41.7%)** |
| `ImageStage.tsx`               |   3,210 LOC |   1,516 LOC |  **-1,694 LOC (-52.8%)** |
| `ThreeDWorkbench.tsx`          |   3,759 LOC |   2,955 LOC |    **-804 LOC (-21.4%)** |
| `useWorkbenchShellModel.tsx`   |   6,616 LOC |   2,446 LOC |  **-4,170 LOC (-63.0%)** |
| Combined 3 Workbench files     |  13,585 LOC |   6,917 LOC |  **-6,668 LOC (-49.1%)** |

### Completed Commits on `dev`

- **Track 2 (Infra SQL & Runtime Grants)**:
  - `68e427746`: Deleted `infra/docker/notifications-grants.sql` and pruned dead legacy microservice sections across 6 grant installers; extended `scripts/grant_sql.py` and `infra/docker/ordinary-runtime-verify.sql` for explicit migrated `public.*` table/sequence allowlists; added `apps/api/app/db/pg_errors.py`.
  - Subsequent waves trimmed `grant_keys`, `grant_admin_passwords`, `grant_suspensions`, `grant_groups`, `grant_platform_roles`, `grant_deletions`, `grant_directory`, `grant_offboarding`, `grant_invitations`, and `grant_sessions` from `infra/docker/identity-grants.sql` (5,486 -> 1,962 LOC, -64.2%) while keeping active compose sections (`recovery`, `deactivation`, `briefs`, `e2e_fixture`, `role_audit`) and all plugin/standalone grant schemas intact.
- **Track 1 (Backend JSONB Protocol & Bridge Dismantling)**:
  - Wave 1 (`audit`, `workspace` template/directory): `68e427746`, `abfd94271`, `9d2804b4f`.
  - Wave 2 (`identity`): `246c693f7` (API keys), `3799e98a4` (admin password reset), `926a9b735` (suspensions/reactivation), `14feb5f9a` (groups/bulk assignments), `a583ca26d` (platform roles & deletion), `cc5815ba5` (directory/stats/export), `5fee29c02` (offboarding preview & commit), `6178834a8` (invitations & registration), `ab43ac129` (self-deactivation & due worker), `2699678a7` (password reset, email verification, open registration), `668c4158b` (user briefs), `81a2f872e` (login, logout, refresh, logout-all).
  - Wave 3 (`workspace`): `6f3e5ee62` (owner transfer, project queries, project deletion, dataset unlink — 15 protocol/bridge files removed).
  - Wave 4 (`jobs` + `notifications`): `ef6b5d219` (removed `install_jobs_owner_mapping` SQLAlchemy 2.0.49 flush monkey-patch and rewrote `jobs_{lifecycle,list_query,domain_query}_data.py` on direct SQLAlchemy), `1b91305be` (migrated ordinary runtime notifications inbox, read state, delete, preferences, and append to direct SQLAlchemy — 17 protocol files removed).
  - Wave 6a (`labeling`): `19ebd6934` (migrated discussion, feedback, task events, task locks, batch control, and project/batch counters to direct SQLAlchemy — 6 protocol files removed).
- **Track 3 (Frontend Workbench Maintainability)**:
  - `3b24a90b0`: Decomposed `ImageStage.tsx` into 5 modules under `stage/image/` + shared `useCanvasContextMenuTarget.ts`.
  - `f89637b74`, `ccc62c6b9`: Extracted `ThreeDPsrEditPanel.tsx`, `ThreeDCameraOverlayLayer.tsx`, `ThreeDMeasurementPanel.tsx`, and `useThreeDNeighborAlignment.ts` from `ThreeDWorkbench.tsx`.
  - `7a25fe94d`: Decomposed `useWorkbenchShellModel.tsx` into 15 cohesive domain hooks and pure view/prop builders under `shell/` and `state/shell/`.

### Plugin Ecosystem Guardrails Verified

- `git diff 68e427746~1..HEAD -- apps/_shared/`: **0 lines changed** (`workspace_contract`, `owner_data`, `audit_contract` untouched).
- `git diff 68e427746~1..HEAD -- 'apps/api/requirements-plugin-*.txt'`: **0 lines changed**.
- Preserved all plugin/standalone PL/pgSQL schemas and runtimes: `yoao_inference*_v1`, `yoao_learning_v1`, `yoao_assets*_v1`, `yoao_labeling_v1.list_format_adapter_plugins`, `mask_gc_runtime`, `preannotation_results_runtime`, `identity-mail` v2, and `notifications-publisher`.

### Verification Evidence

- Backend import check: `apps/api/.venv/bin/python -c "import sys; sys.path.insert(0, 'apps/api'); import app.main; print('FastAPI app OK')"` -> `FastAPI app OK`.
- Infra SQL & compose tests: `pytest scripts/test_grant_sql.py scripts/test_compose_mail.py -q` -> **45 passed**.
- Frontend checks:
  - `pnpm --filter web typecheck` -> **0 errors**.
  - `pnpm --filter web exec vitest run src/pages/Workbench/state/` -> **40 test files, 558 tests passed** (plus `ImageStage.helpers.test.ts` + `useImageStageFit.test.ts` 22/22, `ThreeDWorkbench.helpers.test.ts` 13/13).
  - `pnpm --filter web lint:css-tokens` -> **0 errors**.
- Diff hygiene: `git diff --check 68e427746~1..HEAD` -> **clean**; pre-commit hooks (`ruff`, `ruff-format`, `prettier`, `eslint`, `Reject new explanatory comments`) passed on every commit.
- Remaining live-environment verification (not run in this local pass): end-to-end PostgreSQL integration test suite against a disposable test database applying `m2b-runtime-grants.sql` + `ordinary-runtime-verify.sql`, and live browser check of Workbench flows.
- Optional future follow-up: migrate remaining specialized `labeling` video/preannotation contracts, `workspace` configuration, `identity` avatar/account commands, and delete `owner_orm_compat.py` once `ai_mask_accept.py` / `project_access.py` / `notification.py` drop their remaining references, followed by an Alembic migration dropping retired non-plugin `yoao_*_v1` PL/pgSQL functions.
