# Runtime diagnostics

## Stuck jobs

Trace the UI request through its endpoint, job row, dispatch, queue route, worker registration, and result/event update. Compare the API and worker database and Redis identities without exposing credentials. Inspect the relevant logs and consumers before retrying or changing job status.

For a durable Jobs dispatch, compare the business job, dispatch intent, execution ID and lease with the broker publication in `apps/api/app/services/jobs_dispatch.py`. Check the `jobs.recovery` consumer and `recover-job-dispatches` Beat entry for committed intents awaiting recovery. A cancellation or stale lease does not prove execution stopped. Check cooperative cancellation and actual side effects before retrying.

Plugin deployment jobs use the [host runner queue](../../yoao-backend-boundaries/references/inference-lifecycle.md). Check target heartbeat, job phase and `requires_inspection` before considering another submission.

## Stored UI reports

`BugReportDrawer` writes PostgreSQL `bug_reports`. When an API token is unavailable, these read-only examples work with the repository's default local credentials; adjust user/database and Compose selection to the actual stack:

```bash
docker compose exec -T postgres psql -U user -d annotation -c \
  "SELECT display_id, title, severity, status, created_at FROM bug_reports ORDER BY created_at DESC LIMIT 20;"
docker compose exec -T postgres psql -U user -d annotation -c \
  "SELECT display_id, title, description, severity, status, route, browser_ua, recent_api_calls, recent_console_errors FROM bug_reports WHERE display_id = 'B-1';"
```

Use the requested report ID and correlate its route, request failures, and console evidence with a current reproduction. Historical reports can describe an older build.

If an action appears inert, establish whether it emitted a request at all. Inspect dialog/prompt behavior, permission/selection state and event handling before debugging a server endpoint that was never called. If a request failed, diagnose its real service, response and console evidence; do not hide a stopped backend behind a new toast rule.

For a documentation or app preview, distinguish process readiness, loopback HTTP success, listening interface and reachability from the user's browser. A localhost probe does not establish remote access. Preserve the user's intended service owner and expose only the requested development surface.

For slow or pending remote CI, inspect scheduler/runner wait separately from step execution, retries, package downloads and test timeouts. Local pass counts do not prove remote CI completed; a longer timeout or weaker assertion does not resolve an unobserved bottleneck.

## Database-backed verification

`apps/api/tests/conftest.py` derives the default `annotation_test` connection from the configured migration connection and permits `TEST_DATABASE_URL` override. Verify the effective target is disposable before tests run migrations or write rows. Keep the existing isolation/role safeguards.

The fixture rejects non-PostgreSQL targets, names without the `_test` suffix and retired `aap_wt_` names. Check actual ownership even when the name passes. Use the transaction-bound `httpx_client` for API visibility of fixture rows. For independent commits or cross-connection visibility, see `apps/api/tests/test_worker_signals.py`. SAVEPOINT rollback and process-cache cleanup are separate concerns.

An old test database can be at Alembic head yet lack the current month's `audit_logs` partition. If annotation writes fail locally while fresh CI passes, inspect the database error and partition coverage before changing the frontend. Initial migration `0037_audit_logs_partition.py` creates a finite range; ongoing maintenance belongs to `app/workers/audit_partition.py`. Use the partition service in the verified test environment when repair is required.

After raw-SQL migration updates, `expire_all()` can leave async ORM objects triggering implicit I/O on later attribute access and raise `MissingGreenlet`. Reload the affected rows explicitly, as in `apps/api/tests/test_project_member_concurrency.py` with `populate_existing=True`. Verify such migration handoffs against PostgreSQL in the integrated environment.

Use an authorized isolated environment for [on-demand UI checks and capture](../../yoao-doc-media/references/capture.md). Restarting or rebuilding never substitutes for an Alembic migration.
