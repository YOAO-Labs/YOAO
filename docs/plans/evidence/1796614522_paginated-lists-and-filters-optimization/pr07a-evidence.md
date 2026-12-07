# PR-07A Verification Evidence

## Scope

Pure cursor pagination (breaking removal of `page`/`page_size`/`pages`/`offset`) and virtual infinite scroll across Identity, Workspace, and Audit core domains:

- Endpoints migrated: `GET /api/v1/projects/query`, `GET /api/v1/users/query`, `GET /api/v1/invitations/query`, `GET /api/v1/groups/query`, `GET /api/v1/audit-logs`, `GET /api/v1/audit-logs/archives/{year}/{month}`, `GET /api/v1/projects/{project_id}/batches/{batch_id}/audit-logs`.
- Alembic migration `bo0536` (`apps/api/alembic/versions/0536_identity_workspace_audit_cursor_pagination.py`) adds 6 composite keyset indexes and updates 8 `SECURITY DEFINER` `yoao_*` functions without mutating frozen historical SQL files (`0240`/`0242`/`0243`/`0317`/`0377`/`0423`).
- Python SDK, CLI, operation catalog, OpenAPI snapshot (`apps/api/openapi.snapshot.json`), and frontend generated types synchronized in lockstep.
- Frontend migrated to `VirtualTableViewport` / `VirtualGridViewport` / `VirtualListViewport` + `useVirtualInfiniteList` + `VirtualListFooter`; deleted `ProjectPagination.tsx`.

## PostgreSQL `EXPLAIN (ANALYZE, BUFFERS)` Benchmark (`yoao_bench_test`, PG 16)

Measured on isolated disposable container `yoao-pr07a-pg` (50,000 `audit_logs`, 10,000 each of `projects`, `users`, `user_invitations`, `groups`):

| Table / Query               | Legacy deep-page baseline                     | Cursor keyset (`bo0536`) | Plan                                                        | Gate (`<= 15ms`, Index Scan) |
| --------------------------- | --------------------------------------------- | ------------------------ | ----------------------------------------------------------- | ---------------------------- |
| `audit_logs` @ 40,000       | `17.243 ms` (`Incremental Sort`, 782 buffers) | `0.092 ms` (7 buffers)   | `Index Only Scan` on `ix_audit_logs_created_id_desc`        | PASS                         |
| Batch `audit_logs` @ 40,000 | `22.000 ms` (`Incremental Sort`, 772 buffers) | `0.101 ms` (9 buffers)   | `Index Only Scan` on `ix_audit_logs_target_created_id_desc` | PASS                         |
| `projects` @ 8,000          | `3.508 ms` (`Seq Scan + Sort`, 357 buffers)   | `0.043 ms` (3 buffers)   | `Index Only Scan` on `ix_projects_created_id_desc`          | PASS                         |
| `users` @ 8,000             | `3.698 ms` (`Seq Scan + Sort`, 164 buffers)   | `0.035 ms` (3 buffers)   | `Index Only Scan` on `ix_users_created_id_desc`             | PASS                         |
| `user_invitations` @ 8,000  | `3.262 ms` (`Seq Scan + Sort`, 205 buffers)   | `0.038 ms` (3 buffers)   | `Index Only Scan` on `ix_user_invitations_created_id_desc`  | PASS                         |
| `groups` @ 8,000            | `3.376 ms` (`Incremental Sort`, 123 buffers)  | `0.055 ms` (3 buffers)   | `Index Only Scan` on `ix_groups_name_id`                    | PASS                         |

## Local Automated Checks

- Domain packages: `apps/audit` (`35/35`), `apps/workspace` (`473/473`), `apps/identity` (`86/86`), `scripts/test_contract_schemas.py` (`3/3`).
- API integration suites on disposable PostgreSQL `yoao_pytest_test` (`bo0536` upgrade/downgrade/upgrade verified): 19 test files (`test_projects_pagination`, `test_audit_logs`, `test_audit_archive_reads`, `test_audit_query_routes`, `test_audit_project_scope`, `test_batch_lifecycle`, `test_public_artifact_migration_reads`, `test_identity_directory_native`, `test_identity_groups_native`, `test_identity_invitations_native`, `test_workspace_project_queries_native`, `test_project_owner_profiles`, `test_management_api`, `test_management_filter_contract`, `test_identity_directory_gateway`, `test_identity_group_gateway`, `test_identity_invitation_gateway`, `test_sdk_management_scope`, `test_users_visibility_scope`) 100% passing.
- Python SDK & CLI: `test_openapi_contract.py` (`15/15`), `test_discovery.py`, `test_project_operations.py`, `test_cli_project_operations.py`, `test_user_management.py`, `test_invitations_storage_connections.py`, `test_operational_workflows.py`, `test_batch_operations.py`, `test_cli_batch_operations.py` 100% passing; `pnpm openapi:check` and `pnpm lint:python` 0 errors.
- Frontend: `pnpm --filter web typecheck` 0 errors, scoped `eslint` 0 errors/warnings, `pnpm --filter web lint:css-tokens`, `check-filter-ownership.mjs`, `check-page-shell.mjs`, `check-async-state-antipatterns.mjs` passed; 19 Vitest suites (`160+` cases, including new `StorageLocationAccessFields.test.tsx`) 100% passing; `vite build --manifest --sourcemap` + `check-ui-sdk-routes.mjs` vs `PR-02B` baseline passed with negative deltas across all checked routes and 0 unexpected modules.

## Live Verification (Isolated Ephemeral Stack)

- Live `yoao` CLI against isolated FastAPI (`127.0.0.1:18000`, disposable DB `yoao_live_pr07a`): verified cursor paging and `total` / `has_more` semantics on `projects query`, `users query`, `groups query`, `invitations query`, `audit-logs list`, and `batches audit-logs`.
- Live `agent-browser` (`pr07a-live-verify` against isolated Vite `127.0.0.1:13000`):
  - `/projects`: virtualized table (`18` DOM rows for `35/35` items, auto-prefetched cursor page 2, 0 `page`/`page_size`/`offset` requests) and card grid view.
  - Project switcher popover: 19 items + `加载更多项目`.
  - Batch audit drawer (`B7A-001`): `50/60` items with `18` virtualized DOM rows; removed nested inner box styling inside `Modal` after screenshot inspection.
  - `/users` members: `50/66` -> `66/66` with `17` virtualized DOM rows, cross-scroll selection preserved (`已选择 2 名成员`, `已选成员跨滚动保留`).
  - `/users?tab=invitations`: `50/65` -> `65/65` with `21` virtualized DOM rows.
  - `/audit`: `50/131` loaded via `?limit=`, 0 `page`/`page_size`/`offset` requests, 0 console/page errors.
