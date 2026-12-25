# Worktree runtime isolation

## Select the exact environment

Run `pnpm dev:worktree -- status [--all] --json` for a fast local-only status check, or `pnpm dev:worktree -- doctor --mode <mode>` for full infrastructure verification, specifying `dev`, `test` or `e2e`. When piping stdout directly into a JSON parser, use `pnpm -s dev:worktree -- ... --json` (or `node scripts/dev-worktree.mjs ... --json`) so pnpm does not prepend its command header line. Each mode owns its database, Redis, buckets and local files. `exec` defaults to `test`, `recover-inference` and `cleanup-scenario` are restricted to `e2e`, and other commands default to `dev`. Only one management or execution session can own a mode at a time.

Pass `--detach --json` to `up` for Agent-friendly background startup that waits until HTTP and requested workers are ready, routes child output to private `0600` `.worktree/<mode>/logs/*.log`, and returns structured URLs, ports, accounts, worker names, log paths, and follow-up commands. Read redacted logs anytime with `pnpm dev:worktree -- logs --mode <mode> [--service <name>] [--lines <n>] [--json]`.

Preserve `.worktree/identity.json` and its checkout binding. If doctor rejects a legacy identity, use a fresh checkout for new work. Inventory and retire legacy resources with the matching old tools. Do not copy or symlink `.worktree`, invent ownership tags, or adopt a resource solely because its name has the expected prefix. Do not print credentials or dump the child environment.

The local launcher shares only the PostgreSQL/MinIO servers. It requires local development endpoints and a migration account able to create/manage owned databases. Do not use it for staging, production, remote infrastructure or account-level security isolation.

## Start and verify

Use `pnpm dev:worktree` for API/Web (with `--detach --json` when automating). For `up` or `exec`, `--with-worker` starts the following host processes concurrently in [worktree_runtime.py](../../../../scripts/worktree_runtime.py). Check the implementation when CLI help differs.

- The ordinary worker consumes `default,media,cleanup,audit,export,image-pyramid,ml.cpu` with the mode's application login and scoped Assets credentials.
- The `maintenance` worker uses the migration owner as its database login.
- The `jobs.recovery` worker uses the dispatch and publication roles. Its dedicated Beat schedules only `recover-job-dispatches`.
- The full Beat schedule and GPU queues require separate provision. Check registered tasks and exact subscriptions for each worker. Refresh these workers through their supervisor, leaving the primary Compose project alone.

Check routing as well as registration for `batch_predict`. Only pipelines with every stage explicitly on CPU default to `ml.cpu`. Mixed, unknown or GPU devices default to `ml`, which needs its own isolated consumer.

Preparation requires a migration account able to create the owned database and worker roles (`CREATEDB` and `CREATEROLE` for new resources). [worktree_resources.py](../../../../scripts/worktree_resources.py) prepares `jobs-dispatch`, `jobs-publication`, `assets-video` and `assets-image` even with a separate application LOGIN. When the application and migration LOGINs coincide, it also creates an ordinary runtime role. Keep the ownership comments and private `.worktree/<mode>/*-credentials.json` files together. Reuse them after interruption. Never substitute the owner for a missing application login.

The Node supervisor reserves API/Web ports and verifies HTTP readiness. The Python owner validates resource ownership and migration history before the supervisor runs. Unknown revisions, duplicate IDs or multiple heads are blockers, not reasons to stamp or downgrade a shared database. `--skip-migrations` requires the database already to be at this checkout's head.

Check for active work before stopping the supervisor. An individual solo worker's SIGHUP re-exec can stop API/Web too. Restore the owning environment and ports, verify registrations and exercise a relevant dispatch.

## Tests and rebuilds

Use `pnpm dev:worktree -- exec --mode test -- sh -c 'cd apps/api && .venv/bin/python -m pytest <tests>'`. API pytest otherwise defaults to `annotation_test`, even when the development database name is isolated. For Playwright use `exec --mode e2e -- pnpm test:e2e`; the wrapper pins its database override and reserves separate service ports.

Keep the generated `YOAO_WORKTREE_MODE` marker intact. Test entry points reject `dev` before database preparation, and dev processes intentionally receive unusable test DSNs rather than aliases into another mode. API/ordinary workers exclude the migration/test owner credentials. The maintenance worker receives the same database's owner connection as `DATABASE_URL`, with migration/test DSN variables cleared; frontend processes receive only public/system configuration.

Preserve the launcher's clearing of inherited Identity and module-owner selectors. Before destroy, verify role ownership, memberships, dependencies and sessions. Drop only the mode's database and owned roles. Never use `DROP OWNED` against other databases.

Redis logical databases do not isolate Pub/Sub. Keep the dedicated Redis instance and all Celery broker/read/write/result overrides together. In `auto` mode (default, overridable via `--redis-backend native|docker` or `YOAO_WORKTREE_REDIS_BACKEND`), `dev` and `test` prefer a local `redis-server` subprocess tracked in `.worktree/<mode>/redis-process.json` when available, while `e2e` defaults to Docker `redis:7-alpine`. Redis AOF and DuckDB/temp/cache/logs files belong to the selected mode. In `test` mode, the Docker MinIO `fixture-store` is provisioned on demand (`--with-fixture-store` or `YOAO_WORKTREE_FIXTURE_STORE=1`, or automatically if `fixture-store-owner.json` already exists). Derive the complete bucket/purpose set from this checkout's launcher and `PURPOSE_BUCKET_ATTRIBUTES` in `apps/api/app/services/dataset_assets.py`, not a remembered bucket count. The separate `MINIO_INPUTS_BUCKET` requires versioning. Use `init --mode <mode>` to upgrade an older owned environment. Test and E2E modes also enable import bucket versioning.

Manual `up --mode e2e --scenario filtering` preserves a seeded scenario (sealing its authority between sessions to release idle DB connections) and blocks subsequent `exec` until `cleanup-scenario --mode e2e` or an explicit `reset`/`destroy`. Stopping a manual scenario pauses its `fixture_inference_services.py` owner cleanly so data stays reusable on the next `up`; confirmed `destroy --mode e2e --confirm <id>:e2e` automatically runs `cleanup-scenario` before retiring the database and buckets. Inspect the mode before choosing it for automation. Check the original command in `.worktree/e2e/run.json` before attempting recovery. `recover-inference` requires a reaped supervisor and a settled descendant boundary from a supervised execution. Manual `up` does not produce that receipt.

`Ctrl+C` stops the launched processes but retains resources. `stop` also stops the owned Redis container while preserving AOF and business data. Wait for important active tasks before stopping; arbitrary in-flight tasks are not guaranteed resumable.

Reset/destroy require the exact `resources.confirmation` reported by doctor. Verify the mode is disposable, stop its clients, and retain the ownership checks. Never force-terminate unknown PostgreSQL connections or run broad Docker/MinIO cleanup. Destroy used modes before deleting or moving the worktree; Git/Orca removal does not own database cleanup.

After successful destruction, the mode's infrastructure manifest is removed but identity and lock files remain. A partially failed destruction retains the target manifest. Never remove that manifest early just to retarget a different server.

## Regression checks

- `node --test scripts/tests/dev-worktree.test.mjs`
- `PYTHONPATH=scripts apps/api/.venv/bin/python -m unittest discover -s scripts/tests -p 'test_worktree*.py' -v`
- `apps/api/.venv/bin/python scripts/tests/test-orca-worktree-setup.py`
- `apps/api/.venv/bin/python scripts/verify_worktree_isolation.py -v` creates/deletes random owned resources on validated local infrastructure. This is a live, state-changing acceptance test, not a read-only probe.
- `apps/api/.venv/bin/python scripts/verify_worktree_maintenance.py` uses disposable PostgreSQL with separate roles plus owned Redis/buckets to exercise the selected maintenance tasks and worker shutdown. It does not alter the shared PostgreSQL roles or data.

The user-facing source is [worktree environments](https://yoao-labs.github.io/YOAO-Docs/dev/how-to/worktree-environments). Keep it aligned with the actual CLI, and distinguish local acceptance results from remote CI.
