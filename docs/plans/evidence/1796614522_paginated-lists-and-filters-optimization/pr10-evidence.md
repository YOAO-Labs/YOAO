# PR-10 Verification Evidence

## Scope

Pure cursor pagination migration (`limit` / `cursor` / `include_total` -> `{ items, next_cursor, has_more, total? }`) across ALL remaining 25 paginated endpoints in Training Hub (`projects`, `runs`), Project Training Datasets (`versions`, `task-datasets`, `insights/classes`, `insights/samples`), Training Runs, Training Recipes (`list`, `history`), Training Studies, Trained Models (`models`, `releases`), Learning Policy Trigger History, Active Learning (`rounds`, `pool`, `decisions`, `feedback`), Sample Evaluations (`runs`, `samples`, `eligible-samples`), Model Catalog (`model-catalog`), Experiment Comparison per-class breakdown, and Point Cloud Quality (`issues`, `evaluations`), including Alembic migration `bo0540`, `apps/labeling` spatial-quality contract updates, `apps/api/openapi.snapshot.json` + frontend generated types, Python SDK / CLI / TUI / `_operation_catalog.generated.json`, and 28 frontend list, table, gallery, and modal surfaces (removing `TrainingListPagination` and `PickerPage`).

## Migration & Boundary Verification (`bo0540`)

- Alembic `bo0540` (`apps/api/alembic/versions/0540_learning_models_quality_cursor_pagination.py`) + `apps/api/alembic/sql/0540_learning_models_quality_cursor_pagination.sql` (22 composite keyset indexes across 13 tables, 11 `yoao_learning_v1.*_cursor` `SECURITY DEFINER` SQL functions, and updated `yoao_labeling_v1.spatial_quality_command(jsonb)` with 3-branch `UNION ALL` keyset seek for mixed-direction `severity_rank ASC, created_at DESC, id ASC`) + `.previous.sql`.
- Registered in `infra/docker/module-data-grants.sql`, `infra/docker/m2b-runtime-grants.sql`, `infra/docker/ordinary-runtime-verify.sql`, and `scripts/verify_module_data_boundary.py`; indexes mirrored in ORM models; updated `apps/labeling` spatial quality contract & JSON schema.
- Verified `alembic upgrade head -> downgrade bo0539 -> upgrade head` on `yoao_pytest_test` and `yoao_bench_test`, and clean empty-DB `alembic upgrade head` on `yoao_live_pr10` to `bo0540`.

## PostgreSQL `EXPLAIN (ANALYZE, BUFFERS)` Benchmark (`yoao_bench_test`, 50,000 rows per table)

| Query                                                                                                        | OFFSET 30k/40k (ms) | Cursor (ms) | Plan                                                                                                                            | Result |
| ------------------------------------------------------------------------------------------------------------ | ------------------: | ----------: | ------------------------------------------------------------------------------------------------------------------------------- | ------ |
| `training_dataset_analyzed_samples` (`split='train'`, 50k rows, depth 30k)                                   |               9.827 |       0.044 | `Limit \| Index Scan (training_dataset_analyzed_samples_pkey)` (`6` vs `1,217` buffers; `223x`)                                 | PASS   |
| `yoao_learning_v1.training_analysis_sample_page_cursor` (50k rows, depth 40k, `include_total=false`)         |                   — |       1.014 | `SECURITY DEFINER` SQL function (`IF p_after_task_id IS NULL` branch, warm steady-state, `25` items, `has_more=true`)           | PASS   |
| `point_cloud_quality_issues` (`status='open'`, 50k rows, depth 40k)                                          |               8.036 |       0.221 | `Limit \| Merge Append \| 3× Index Only Scan (ix_pcq_issues_project_status_sev_created_desc_id)` (`14` vs `590` buffers; `36x`) | PASS   |
| `yoao_labeling_v1.spatial_quality_command('list_point_issues')` (50k rows, depth 40k, `include_total=false`) |                   — |       3.584 | `SECURITY DEFINER` SQL function (3-branch `UNION ALL` seek, warm steady-state, `25` items, `has_more=true`)                     | PASS   |
| `training_runs` (50k rows, depth 40k)                                                                        |               5.685 |       0.037 | `Limit \| Index Only Scan (ix_training_runs_project_created_id_desc)` (`4` vs `509` buffers; `154x`)                            | PASS   |

All keyset cursor queries and `SECURITY DEFINER` stored procedures executed well under the `<= 15ms` budget (`0.037ms – 0.221ms` direct SQL; `1.014ms – 3.584ms` full stored procedures at depth 40,000).

Note on non-SQL report endpoints: `training_dataset_analysis` class ranking (`analysis.summary["classes"]`), experiment comparison per-class breakdown, and `sample_evaluation` sample report galleries slice bounded JSONB/report payloads in memory using the same pure cursor envelope (`limit` / `cursor` -> `items` / `next_cursor` / `has_more` / `total`) without table scans.

## Local Automated Checks

- **API pytest**: All 12 primary PR-10 backend suites + 15 of 16 secondary suites passed `100%` (including re-verified `test_training_dataset_analysis.py`, `test_point_cloud_quality_api.py`, and `test_point_cloud_quality_evaluation.py`: `46 passed, 0 failed` after the `bo0540` SQL seek optimization). Pre-existing unrelated failure left out of scope: `test_segmentation_online_loop.py` (`RasterObjectStorageError: 掩码尚未保存独立存储归属`).
- **OpenAPI Pure-Cursor Audit & Python Lint**: `pnpm lint:python` passed (`All checks passed!`); `pnpm openapi:check` passed (`✓ openapi snapshot 与当前路由一致`); whole-API OpenAPI scan confirmed `0` remaining pagination `offset`/`page`/`page_size` query params and `0` pagination `offset`/`page`/`page_size`/`pages` schema fields.
- **Python SDK / CLI / TUI pytest**: `1,881 passed, 0 failed` (excluding 5 pre-existing unrelated files), including `test_openapi_contract.py` and all 14 PR-10 learning/models/quality SDK, CLI, and TUI suites.
- **Frontend**: `rg -n "TrainingListPagination|PickerPage|ListPagination" apps/web/src/pages/` returned `0` matches; `pnpm --filter web typecheck` (`tsc --noEmit`) passed with `0` errors; scoped ESLint (`--max-warnings=0`) across all modified PR-10 frontend files passed with `0` errors / `0` warnings; `pnpm --filter web lint:css-tokens`, `check-filter-ownership.mjs`, `check-page-shell.mjs`, `check-async-state-antipatterns.mjs` passed; production Vite build (`--manifest --sourcemap`) + `check-ui-sdk-routes.mjs` passed (`unexpectedModules: []`); all PR-10 Vitest suites passed (`0` PR-10 failures; pre-existing unrelated failure in `ProjectLearningPage.test.tsx:483` left out of scope).

## Live Verification (`yoao_live_pr10`, ephemeral API `18000` + Vite `13000`, retired after run)

- **Live `yoao` CLI**: Verified disjoint page 1 -> page 2 cursor traversal (`--limit 5 --json` -> `--cursor <next_cursor>`) across:
  - `yoao learning training projects --limit 5 --json` (`5` + `5` disjoint IDs, `has_more=true`)
  - `yoao learning training runs --state all --limit 5 --json` (`5` + `5` disjoint IDs, `has_more=true`)
  - `yoao learning models list --project <pid> --limit 5 --json` (`5` + `5` disjoint IDs, `has_more=true`)
  - `yoao learning datasets list --project <pid> --limit 5 --json` (`5` + `5` disjoint IDs, `has_more=true`)
- **Live `agent-browser` (`pr10-live`, `1440x900`) + Screenshot Design Gate**:
  - `/training?queue_state=all` (30 seeded projects): Virtualized project list + queue, `legacyPag: 0`, flat layout.
  - `/projects/:id/learning?tab=experiments` (30 seeded runs): Virtualized `TrainingRunTable` (`20` initial rows + `VirtualListFooter`), `legacyPag: 0`, crisp `30px` toolbar alignment.
  - `/projects/:id/learning?tab=data` (25 seeded frozen versions): Virtualized `ProjectTrainingDataVersions` (`18` resident DOM rows for `25 / 25` loaded items), `legacyPag: 0`.
  - `/projects/:id/learning?tab=models` (20 seeded models): Virtualized `ProjectModelList` (`19` resident DOM rows for `20 / 20` loaded items), `legacyPag: 0`.
  - `/projects/:id/learning?tab=automation` (learning policy + 12 trigger history rows): `已加载 12 / 共 12 条已加载全部`, `legacyPag: 0`, zero error boundary.
  - `/projects/:id/learning/data/:vid?data_view=samples` (80 seeded frozen analyzed samples): Loaded all `80 / 80` items across 4 cursor pages while keeping resident DOM rows constant at `17` (`<= 60` budget), `legacyPag: 0`.
  - `/projects/:id/learning/active-learning` & `/projects/:id/learning/evaluations`: Rendered cleanly with `legacyPag: 0`.
  - `/model-market` (25 seeded catalog models across 2 projects): Rendered `已加载 25 / 共 25 条已加载全部` with `14` resident DOM rows and `legacyPag: 0`; uvicorn access log confirmed zero secondary `/api/v1/model-catalog?limit=1` requests when no project filter is active (only `/api/v1/model-catalog?limit=50`, triggered once per React StrictMode mount).
  - Visual screenshot review passed the Design Gate across all screens (zero nested card styling, crisp `30px` toolbar alignment, `sliders-horizontal` icons, zero runtime page errors).
- Retired ephemeral servers, closed `agent-browser` session `pr10-live`, and dropped `yoao_live_pr10`.
