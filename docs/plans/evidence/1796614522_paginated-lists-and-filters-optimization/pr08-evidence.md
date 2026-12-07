# PR-08 Verification Evidence

## Scope

Pure cursor pagination migration (`limit` / `cursor` / `include_total` -> `{ items, next_cursor, has_more, total? }`) across Datasets, Dataset Items, Scenes, Directory Sources, Scan Runs, Scan Entries, Registration Runs, Source Changes, Move Candidates, Revisions, Source Rules Impact, Reference Replicas, Dataset Quality Runs, Quality Results, Quality Review Batches, and Quality Review Batch Members (18 paginated endpoints, Alembic migration `bo0538`, OpenAPI snapshot + frontend generated types, Python SDK/CLI/TUI/operation catalog, and 18 frontend list/grid/combobox/modal surfaces).

## Migration & Boundary Verification (`bo0538`)

- Alembic `bo0538` (`apps/api/alembic/versions/0538_datasets_sources_replicas_quality_cursor_pagination.py`) + `apps/api/alembic/sql/0538_datasets_sources_replicas_quality_cursor_pagination.sql` (20 composite keyset indexes + 16 `yoao_assets_v1.*_cursor` `SECURITY DEFINER` SQL functions) + `.previous.sql`.
- Registered in `infra/docker/module-data-grants.sql`, `infra/docker/m2b-runtime-grants.sql`, `infra/docker/ordinary-runtime-verify.sql`, and `scripts/verify_module_data_boundary.py`; indexes mirrored in ORM models (`dataset`, `dataset_source`, `dataset_reference_replica`, `dataset_quality`, `dataset_quality_review`).
- Verified `alembic upgrade head -> downgrade bo0537 -> upgrade head` on disposable PostgreSQL 16 database `yoao_pytest_test`, fresh-from-empty upgrade to `bo0538` on `yoao_live_pr08`, and module boundary/grant tests (`58 passed`, `544 subtests`).

## PostgreSQL `EXPLAIN (ANALYZE, BUFFERS)` Benchmark (`yoao_bench_test`, 50,000 rows)

| Query                                                                                                | OFFSET 40k (ms) |   Cursor (ms) | Plan                                                                                                      | Result |
| ---------------------------------------------------------------------------------------------------- | --------------: | ------------: | --------------------------------------------------------------------------------------------------------- | ------ |
| `dataset_items (dataset_id, created_at DESC, id DESC)` (50k rows)                                    |          26.527 |         0.064 | `Limit \| Index Scan (ix_dataset_items_dataset_created_id_desc)` (6 buffers vs 2,440 + 2,840kB disk sort) | PASS   |
| `dataset_items` by `scene_id` (50k rows, 50 scenes)                                                  |               — |         0.075 | `Limit \| Index Scan (ix_dataset_items_dataset_scene_created_id_desc)`                                    | PASS   |
| `dataset_quality_results (run_id, file_name ASC, id ASC)` (50k rows)                                 |           9.564 |         0.064 | `Limit \| Index Scan (ix_dataset_quality_results_run_filename_id)` (6 buffers vs 1,431)                   | PASS   |
| `yoao_assets_v1.dataset_quality_result_page_cursor` (50k rows, row 40k, full JSONB agg + dup counts) |               — | 5.465 – 7.592 | `SECURITY DEFINER` SQL function                                                                           | PASS   |
| `dataset_scan_runs (source_id, created_at DESC, id DESC)` (5k rows, row 4k)                          |               — |         0.035 | `Limit \| Index Scan (ix_dataset_scan_runs_source_created_id_desc)` (4 buffers)                           | PASS   |
| `scenes (dataset_id, name ASC, id ASC)` (`enable_seqscan = off`)                                     |               — |         0.119 | `Limit \| Index Only Scan (ix_scenes_dataset_name_id)` (Heap Fetches: 0)                                  | PASS   |
| `datasets` active `(created_at DESC, id DESC)` (`enable_seqscan = off`)                              |               — |         0.064 | `Limit \| Index Scan (ix_datasets_active_created_id_desc)`                                                | PASS   |

All keyset cursor queries executed via index scans well under the `<= 15ms` budget (`0.035ms – 0.119ms` SQL; `5.47ms – 7.59ms` full `SECURITY DEFINER` JSONB aggregation).

## Local Automated Checks

- **API pytest (Primary 9 suites)**: `110 passed, 0 failed` (`test_datasets_list_has_scenes`, `test_dataset_scene_filters`, `test_dataset_workbench`, `test_dataset_workbench_queries`, `test_agent_offline_availability`, `test_dataset_source_rules`, `test_dataset_reference_replicas`, `test_dataset_quality`, `test_dataset_quality_review`).
- **API pytest (Secondary 24 suites)**: `0 failed` across all 24 suites (`test_api_keys`, `test_assets_catalog_runtime`, `test_dataset_api_scopes`, `test_dataset_archive_managed`, `test_dataset_references`, `test_dataset_views`, `test_original_dto_contract`, `test_training_dataset_filters`, `test_directory_policies`, `test_dataset_archive_sources`, `test_dataset_content`, `test_dataset_registration`, `test_dataset_scans`, `test_dataset_source_access`, `test_dataset_source_changes`, `test_dataset_source_relocations`, `test_dataset_source_revisions`, `test_dataset_source_revalidation`, `test_dataset_revision_concurrency`, `test_dataset_source_training_immutability`, `test_storage_cache`, `test_dataset_archive_quality`, `test_grant_namespace_security`, `test_db_state_shape_contracts`).
- **Python SDK pytest**: `1,880 passed, 0 failed` (excluding 5 pre-existing unrelated files), including `test_openapi_contract.py`, `test_datasets.py`, `test_list_filters.py`, `test_cli_dataset_lifecycle.py`, `test_cli_commands.py`, `test_cli_management.py`, `test_tui_app.py`, `test_tui_states.py`.
- **OpenAPI & Python Lint**: `pnpm openapi:check` passed; `pnpm lint:python` passed (`All checks passed!`).
- **Frontend**: `pnpm --filter web typecheck` (`tsc --noEmit`) passed with `0` errors; scoped ESLint passed with `0` errors / `0` warnings; `pnpm --filter web lint:css-tokens`, `check-filter-ownership.mjs`, `check-page-shell.mjs`, `check-async-state-antipatterns.mjs` passed; production Vite build + `check-ui-sdk-routes.mjs` passed (`unexpectedModules: []`); all 19 affected Vitest suites passed (`160 passed, 0 failed`).

## Live Verification (`yoao_live_pr08`, ephemeral API `18000` + Vite `13000`, retired after run)

- **Live `yoao` CLI**: Verified page 1 -> page 2 cursor traversal (`--limit 10` -> `--cursor <next_cursor>`) with disjoint 10+10 item sets on `yoao datasets list --json` and `yoao datasets items <dataset_id> --json`.
- **Live `agent-browser` (`pr08-live`) + Screenshot Design Gate**:
  - `/datasets` (65 seeded datasets): Verified `SegmentedControl` left-aligned + search & single `SlidersHorizontal` icon right-aligned, zero `data-list-pagination`, zero `.lucide-funnel`, flat table layout with zero nested cards; scrolling triggered cursor page 2 reaching `已加载 65 / 共 65 条 · 已加载全部` with `26` resident virtualized DOM rows.
  - `/datasets/:id` (120 items, 40 scenes, directory source, 60 quality results):
    - Thumbnail Grid (`VirtualGridViewport`): Scrolled through all `120 / 120` items via cursor while keeping resident DOM cards at **`40`** (`<= 60` budget), zero `data-list-pagination`.
    - `DatasetSceneFilter` combobox: Opened page 1 (`21` options: `全部 Scene` + `scene_001`..`scene_020`) with infinite load trigger (`加载更多 Scene`).
    - Sources & Sync tab (`?tab=sources`): Single-layer sections, zero nested cards, `PR08 Main Directory Source` + scan disclosures rendered cleanly with zero pagination bars.
    - Quality tab (`?tab=quality`): Scrolled through all `60 / 60` results via cursor (`已加载 60 / 共 60 条 · 已加载全部`, `17` virtualized DOM rows), opened Bulk Review modal (`批量复核 · 固定范围`) with zero `data-list-pagination`.
  - Zero browser errors (`agent-browser errors` clean).
- Retired ephemeral servers, closed `agent-browser` session `pr08-live`, and dropped `yoao_live_pr08`.
