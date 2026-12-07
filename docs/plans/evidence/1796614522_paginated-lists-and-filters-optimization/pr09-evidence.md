# PR-09 Verification Evidence

## Scope

Pure cursor pagination migration (`limit` / `cursor` / `include_total` -> `{ items, next_cursor, has_more, total? }`, plus dual-cursor `cursor` + `jobs_cursor` on `source-summary`) across Storage Locations, 9× Binding Change Candidates, Storage Faults, Storage Location Source Summary & Directory Jobs, Managed Original Reclamation / Retention Holds / Verifications / Reclaims, Storage Migration Inventories / Copies / Target Candidates / Failed Objects / Windows, Sites, Site Agents, and Video Asset Failures (24 endpoints / 25 logical lists, Alembic migration `bo0539`, `apps/assets-media` protocol schema, OpenAPI snapshot + frontend generated types, Python SDK/CLI/operation catalog, and 15 frontend components / 22 list & modal surfaces).

## Migration & Boundary Verification (`bo0539`)

- Alembic `bo0539` (`apps/api/alembic/versions/0539_storage_migration_reclamation_agents_cursor_pagination.py`) + `apps/api/alembic/sql/0539_storage_migration_reclamation_agents_cursor_pagination.sql` (18 composite keyset indexes + 15 `SECURITY DEFINER` SQL functions across `yoao_assets_v1.*` and `yoao_jobs_v1.directory_job_page_cursor`) + `.previous.sql`.
- Registered in `infra/docker/module-data-grants.sql`, `infra/docker/m2b-runtime-grants.sql`, `infra/docker/ordinary-runtime-verify.sql`, `infra/docker/assets-grants.sql`, and `scripts/verify_module_data_boundary.py`; indexes mirrored in ORM models (`storage_fault`, `storage_migration_copy`, `dataset_asset`, `dataset_source`, `managed_original_retirement`, `managed_original_retention_hold`, `managed_original_verification`, `managed_original_reclaim`, `storage_migration_inventory`, `storage_migration_window`, `site_agent`, `dataset`).
- Updated `apps/assets-media/src/yoao_assets_media/contract.py` (`read_video_failures_cursor`) and regenerated `protocol.schema.json`.
- Verified `alembic upgrade head` on `yoao_pytest_test`, `yoao_bench_test`, and fresh-from-empty `yoao_live_pr09` to `bo0539`.

## PostgreSQL `EXPLAIN (ANALYZE, BUFFERS)` Benchmark (`yoao_bench_test`, 20,000+ rows)

| Query                                                                                            | OFFSET 15k (ms) | Cursor (ms) | Plan                                                                                                       | Result |
| ------------------------------------------------------------------------------------------------ | --------------: | ----------: | ---------------------------------------------------------------------------------------------------------- | ------ |
| `storage_migration_copy_deltas` failed objects (20k failed + 5k copied)                          |           6.674 |       0.063 | `Limit \| Index Scan (ix_migration_copy_deltas_copy_failed_object_id)` (`5` vs `489` buffers; `106x`)      | PASS   |
| `yoao_assets_v1.migration_copy_failed_objects_cursor` (depth 15k, warm steady-state)             |               — |       0.882 | `SECURITY DEFINER` SQL function (`5` buffers, `51` rows)                                                   | PASS   |
| `storage_fault_states` (`all`, 20k rows: 15k active + 5k recovered)                              |           2.292 |       0.067 | `Limit \| Index Only Scan (ix_storage_fault_states_loc_last_failed_id_desc)` (`5` vs `193` buffers; `34x`) | PASS   |
| `storage_fault_states` (`active`, depth 12k)                                                     |               — |       0.046 | `Limit \| Index Only Scan (ix_storage_fault_states_loc_state_last_failed_id_desc)` (`4` buffers)           | PASS   |
| `yoao_assets_v1.storage_fault_page_cursor` (depth 15k, `include_total=false`, warm steady-state) |               — |       5.232 | `SECURITY DEFINER` SQL function (`300` buffers, includes active/recovered counters + JSONB page)           | PASS   |

All keyset cursor queries executed via composite / partial index scans well under the `<= 15ms` budget (`0.046ms – 0.067ms` direct SQL; `0.882ms – 5.232ms` full `SECURITY DEFINER` SQL functions).

## Local Automated Checks

- **API pytest (Primary updated 14 suites)**: `263 passed, 0 failed` (`test_storage_location_list`, `test_agent_location_filter`, `test_storage_source_summary`, `test_site_agents`, all 9 `test_*_binding_change`, `test_storage_migration_windows`) plus previously verified primary suites (`test_storage_faults`, `test_managed_original_reclamation`, `test_managed_original_retention`, `test_managed_original_verification`, `test_managed_original_reclaim` excluding the GitHub Actions live-S3 gated test `test_real_delete_lost_ack_publication_then_terminal_retry_never_deletes_twice`, `test_storage_migration_inventories`, `test_storage_migration_copies`, `test_storage_video_asset_failures`).
- **API pytest (Secondary 13 suites)**: `0 failed` across all 13 suites (`test_storage_source_usage` `22 passed`, `test_storage_source_diagnostics`, `test_dataset_source_protection`, `test_dataset_workbench`, `test_managed_original_reclaim_fences`, `test_original_owner_acl_live`, `test_storage_migration_window_http_commits`, `test_storage_migration_window_tasks`, `test_ism_storage_migration_leases`, `test_agent_transport`, `test_jobs_ordinary_ledger_live`, `test_assets_media_native`, `test_assets_media_control_native`).
- **Domain Packages pytest**: `apps/assets-source` `393 passed, 0 failed`; `apps/assets-media` `790 passed, 4 skipped, 0 failed`.
- **Python SDK pytest**: `1,881 passed, 0 failed` (excluding 5 pre-existing unrelated files), including `test_openapi_contract.py` and `test_storage.py`.
- **OpenAPI & Python Lint**: `pnpm openapi:check` passed; `pnpm lint:python` passed (`All checks passed!`).
- **Frontend**: `pnpm --filter web typecheck` (`tsc --noEmit`) passed with `0` errors; scoped ESLint across all modified PR-09 frontend files passed with `0` errors / `0` warnings; `pnpm --filter web lint:css-tokens`, `check-filter-ownership.mjs`, `check-page-shell.mjs`, `check-async-state-antipatterns.mjs` passed; production Vite build + `check-ui-sdk-routes.mjs` passed (`unexpectedModules: []`); all 20 affected Vitest suites passed (`347 passed, 0 failed`).

## Live Verification (`yoao_live_pr09`, ephemeral API `18000` + Vite `13000`, retired after run)

- **Live `yoao` CLI**: Verified page 1 -> page 2 cursor traversal (`--limit 5` -> `--cursor <next_cursor>`) on `yoao storage video-asset-failures --json` (`5` + `5` disjoint items out of `total=31`, `has_more=true`).
- **Live `agent-browser` (`pr09-live`, `1440x900`) + Screenshot Design Gate**:
  - `/storage?tab=locations` (35 seeded locations): Virtualized table (`17` resident DOM rows for `35 / 35` loaded items), zero `data-list-pagination`, flat layout.
  - `pr09-loc-01` detail modal: `StorageFaultsPanel` (`未恢复 25 · 已恢复 15`, `已加载 20 / 共 25 条加载更多故障`, flat section layout inside modal) and dual-cursor `StorageLocationSourceSummary` (`20 / 25 -> 25 / 25` sources via load-more button and `20 / 25 -> 25 / 25` jobs via auto-prefetch on disclosure expand), zero `data-list-pagination`.
  - `/storage?tab=bindings`: Rendered cleanly with zero `data-list-pagination`.
  - `/storage?tab=migration` (25 inventories, 25 copies, 25 windows): Verified `MigrationInventoryPanel` (`20 / 25 加载更多清单`), `MigrationCopyPanel` (`20 / 25 -> 25 / 25`), and `MigrationWindowPanel` disclosure (`20 / 25 加载更多迁移窗口`), zero HTTP 500s, zero `data-list-pagination`.
  - `/storage?tab=usage`: Clean disclosure layout (`托管原件保留与回收预演`), zero nested cards, zero `data-list-pagination`.
  - `/storage?tab=agents` (25 sites, 35 agents): Verified `20 / 35 -> 35 / 35` agent continuation via cursor, zero `data-list-pagination`.
  - `/storage?tab=video-failures` (31 failures): Auto-loaded `31 / 31` items with `17` virtualized DOM rows, zero `data-list-pagination`.
  - Zero browser console errors and zero uncaught page errors.
- Retired ephemeral servers, closed `agent-browser` session `pr09-live`, and dropped `yoao_live_pr09`.
