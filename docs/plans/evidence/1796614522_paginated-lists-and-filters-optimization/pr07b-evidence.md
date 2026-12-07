# PR-07B Verification Evidence

## Scope

Pure cursor pagination migration (`limit` / `cursor` / `include_total` -> `{ items, next_cursor, has_more, total? }`) across Tasks, Data Manager, Bug Reports, Predictions, Preannotate Queue, Failed Predictions, Annotator/Reviewer Dashboard Batches, and Project Performance (12 endpoints, Alembic migration `bo0537`, OpenAPI snapshot + frontend generated types, Python SDK/CLI/operation catalog, and frontend virtual infinite scroll).

## Migration & Boundary Verification (`bo0537`)

- Alembic `bo0537` (`apps/api/alembic/versions/0537_tasks_dm_bugs_perf_cursor_pagination.py`) + `apps/api/alembic/sql/0537_tasks_dm_bugs_perf_cursor_pagination.sql` (18 composite keyset indexes + `yoao_diagnostics_v1.list_bug_reports_cursor`) + `.previous.sql`.
- Registered in `infra/docker/module-data-grants.sql`, `infra/docker/m2b-runtime-grants.sql`, `infra/docker/ordinary-runtime-verify.sql`, and `scripts/verify_module_data_boundary.py`.
- Verified `alembic upgrade head -> downgrade bo0536 -> upgrade head` on disposable PostgreSQL 16 database `yoao_pytest_test` and fresh-from-empty upgrade to `bo0537` on `yoao_live_pr07b`.

## PostgreSQL `EXPLAIN (ANALYZE, BUFFERS)` Benchmark (`yoao_bench_test`, 50,000 rows/table)

| Query                                                                             | OFFSET 40k/20k (ms) | Cursor (ms) | Plan                                                                          | Result |
| --------------------------------------------------------------------------------- | ------------------: | ----------: | ----------------------------------------------------------------------------- | ------ |
| `tasks (seq_order, created_at, id)`                                               |               34.55 |        0.12 | `Limit \| Index Scan (ix_tasks_project_seq_created_id)`                       | PASS   |
| `tasks (created_at, id)` Data Manager                                             |                5.83 |        0.13 | `Limit \| Index Only Scan (ix_tasks_project_created_id)`                      | PASS   |
| `bug_reports (created_at DESC, id DESC)`                                          |                6.54 |        0.12 | `Limit \| Index Only Scan (ix_bug_reports_created_id_desc)`                   | PASS   |
| `bug_reports` mine `(reporter_id, created_at DESC, id DESC)`                      |               19.15 |        0.12 | `Limit \| Index Only Scan (ix_bug_reports_reporter_created_id_desc)`          | PASS   |
| `failed_predictions` active `(created_at DESC, id DESC)`                          |                9.61 |        0.11 | `Limit \| Index Scan (ix_failed_predictions_active_created_id_desc)`          | PASS   |
| `task_batches` preannotate queue `(project_id, status, updated_at DESC, id DESC)` |                3.94 |        0.18 | `Limit \| Index Only Scan (ix_task_batches_project_status_updated_id_desc)`   | PASS   |
| `task_batches` annotator `(annotator_id, status, created_at DESC, id DESC)`       |                5.31 |        0.13 | `Limit \| Index Only Scan (ix_task_batches_annotator_status_created_id_desc)` | PASS   |
| `video_tracker_jobs (created_at DESC, id DESC)`                                   |                6.42 |        0.17 | `Limit \| Index Only Scan (ix_video_tracker_jobs_created_id_desc)`            | PASS   |
| `task_events` member perf `(project_id, user_id, started_at DESC, id DESC)`       |               32.05 |        0.17 | `Limit \| Incremental Sort \| Index Scan (ix_task_events_project_started)`    | PASS   |
| `notifications (user_id, created_at DESC, id DESC)`                               |                6.70 |        0.14 | `Limit \| Index Only Scan (ix_notifications_user_created_id_desc)`            | PASS   |
| `async_jobs (user_id, created_at DESC, id DESC)`                                  |                6.95 |        0.15 | `Limit \| Index Only Scan (ix_async_jobs_user_created_id_desc)`               | PASS   |

All 11 keyset cursor queries executed via index scans in `0.11ms – 0.18ms` (`<= 15ms` budget).

## Local Automated Checks

- **API pytest**: All 15 affected API test suites (`test_training_dataset_filters`, `test_data_manager`, `test_bug_reports`, `test_admin_preannotate`, `test_failed_predictions`, `test_onboarding_readiness`, `test_video_poster_dashboard`, `test_project_performance_http` asserting zero `OFFSET` in SQL, `test_prediction_shape_index`, `test_sdk_task_contracts`, `test_prediction_raster_mask_content`, `test_predictions_import`, `test_candidate_decisions`, `test_ai_mask_accept`, `test_project_role_entry_routes`, `test_m2b_business_live`) passed 100%.
- **Python SDK pytest**: `1,880 passed, 0 failed` (excluding 5 pre-existing unrelated files), including `test_openapi_contract.py`.
- **OpenAPI & Python Lint**: `pnpm openapi:check` passed; `pnpm lint:python` passed (`All checks passed!`).
- **Frontend**: `pnpm --filter web typecheck` (`tsc --noEmit`) passed with 0 errors; scoped ESLint passed with 0 errors; `pnpm --filter web lint:css-tokens`, `check-filter-ownership.mjs`, `check-page-shell.mjs`, `check-async-state-antipatterns.mjs` passed; production build + `check-ui-sdk-routes.mjs` passed; affected Vitest suites passed (1 pre-existing unrelated failure in `ProjectDetailPanel.test.tsx:465` for variant class-filter state).

## Live Verification (`yoao_live_pr07b`, ephemeral API `18000` + Vite `13000`, retired after run)

- **Live `yoao` CLI (12 commands)**: Verified page 1 -> page 2 cursor traversal (`--limit` / `--cursor` / `--json`), disjoint page IDs, and absence of `offset`/`page`/`page_size` across `tasks list`, `task-views query`, `task-context predictions`, `bug-reports list`, `bug-reports mine`, `failed-predictions list`, `admin-operations preannotate-queue`, `project-performance members`, `project-performance events`, `dashboard annotator-batches`, `jobs list`, and `notifications list`.
- **Live `agent-browser` + Screenshot Design Gate**:
  - `/projects/:id/data-manager?lens=tasks`: Table mode loaded 50 -> 75 tasks via cursor with 20 virtualized DOM rows and zero `data-list-pagination`; cross-scroll bulk selection preserved `T7B-001` (page 1) + `T7B-075` (page 2) (`已选择 2 / 200 个任务`); `TaskMatchesSheet` loaded 100 -> 125 matches via cursor; Gallery mode rendered 18 virtualized cards with zero nested card styling.
  - `/bugs`: Loaded 50 -> 65 bug reports via cursor with 23 virtualized DOM rows, zero `data-list-pagination`, flat table + detail layout, single icon-only `FilterTrigger`.
  - `/ai-pre` (`HistoryTable`): Verified via uvicorn access log exactly **1** initial request (`GET /api/v1/admin/preannotate-queue?limit=50&project_id=...`) loading 50/60 batches, followed by **1** cursor request (`cursor=...`, zero `offset`) loading 60/60.
  - Topbar notifications/jobs popover: Verified cursor loading and `scroll-pt-8` sticky date headers with zero uncaught browser console errors.
- Retired ephemeral servers, closed `agent-browser` session `pr07b-live`, and dropped `yoao_live_pr07b`.
