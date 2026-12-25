---
name: yoao-runtime
description: Prepare a YOAO worktree, isolate tests, or diagnose and refresh API, Celery, training and plugin processes after source, dependency, configuration or migration changes.
---

# Project runtime and worktrees

Determine which checkout, Compose project, process, and database serve the reported behavior. A worktree's files do not prove a running service uses that checkout. Inspect service names, mounts, working directories, ports, and queue consumers without printing secrets.

Check the effective configuration before editing shared files. `apps/api/app/config.py` loads root `.env` then `.env.local` with process overrides. For settings managed at runtime, compare the authorized `GET /api/v1/settings/system` response with its redacted `runtime_baseline` and the actual consumer. Keep worktree mode markers out of dotenv files.

## Primary checkout

The main development API/Web/storage-gateway may be owned by the user services `yoao-development-api.service`, `yoao-development-assets-source.service`, and `yoao-development-web.service`, while Celery workers and Beat belong to the primary Compose project. Read the [local development runbook](https://yoao-labs.github.io/YOAO-Docs/ops/deploy/development#development-restart), inspect PID/cwd and Compose labels, and use the installed `ai-annotation-platform-dev-restart` wrapper when configured. Its source is `scripts/ops/development-restart.py` (backed by `scripts/ops/primary_dev_storage_guard.py` and `scripts/ops/primary_dev_db_probe.py`); it validates worker ownership, authoritative DB storage identity (`yoao_assets_storage_v1.location_metadata` and `purpose_bindings` in `SET TRANSACTION READ ONLY`), systemd/Compose/leaf-process drift, `FreeBind=yes` bridge channel readiness, and post-refresh stock data verification before reporting success.

- **Normal updates (`ai-annotation-platform-dev-restart` / `--check`)**: strictly read-only on storage config. Any `scope_mismatch` or `identity_drift` blocks normal restart and leaves healthy running services untouched. Never "fix" network reachability by rewriting API, `assets-source`, Web proxy, or worker endpoints to `127.0.0.1:9000`, `localhost:9000`, or `minio:9000`.
- **Explicit storage config repair (`--repair-storage-config` / `--rollback-storage-config <gen>`)**: writes non-secret storage config generations under `~/.local/state/ai-annotation-platform/development-runtime/storage-guard/` (outside the repo, leaving root `.env` / `.env.local` and credential files untouched), installs `zz-storage-guard.conf` drop-ins with `ExecStartPre`, restarts `assets-source -> api -> web`, and recreates only affected worker groups (`--no-deps --force-recreate`, never recreating shared `minio`/`postgres`/`redis` or GPU plugins). Use `--install-host-guard` to upgrade `~/.local/lib/ai-annotation-platform/`, bridge `FreeBind=yes` units, and cold-boot `restart: unless-stopped` overrides, and `--ensure-channels` for two-step channel readiness.
- **Formal storage migration boundary**: this guard protects existing registered legacy/managed storage identity in the primary Linux user-systemd dev host; it does not perform formal storage migration, first-time environment registration, or worktree/production management.

Do not kill an unknown process merely because it owns port 3000, 8000, or 9000, and do not use `dev:worktree` to manage the primary checkout.

Identify each process consuming a changed package or image. For deployed plugins, use [installation and lifecycle](../yoao-backend-boundaries/references/inference-lifecycle.md) to identify direct endpoints or the host runner and its immutable image. Check the exact instance's health and setup after a change. Preserve model and checkpoint volumes.

## Worktree setup

Use `orca.yaml` and `scripts/orca-worktree-setup.sh`, not a second bootstrap recipe. Orca supplies `ORCA_ROOT_PATH` and `ORCA_WORKTREE_PATH`; the script refuses the primary checkout. Use the available Orca CLI guide when changing managed worktree state.

The script shares `.env` and optional `.env.local`. It shares `node_modules` and `apps/web/node_modules` only when manifests/lockfiles match the primary checkout and its installed `node_modules/.pnpm/lock.yaml` matches that lockfile. Source manifests alone do not prove the installed graph is current. Before dependency changes, inspect and detach only the intended dependency symlinks; never install through a shared link into another checkout. Preserve existing files and dangling links.

For Vite font requests returning 403, look for "outside of Vite serving allow list" and compare the resolved paths to the checkout root. If shared dependencies resolve outside it, use a checkout-local install with the frozen lockfile after detaching the verified links.

`apps/api/.venv`, `packages/python-sdk/.venv`, `apps/web/src/api/generated`, and `third-party` (with `YOAO-Docs`, `YOAO-Plugins`, and `Plugin-SDK`) must remain local to each worktree. Setup initializes TrackEval through `scripts/ensure-api-vendor.sh`, verifies or fetches the pinned plugin wheel via `scripts/ci/fetch-python-artifacts.py`, syncs the locked API and SDK test environments, and runs `pnpm codegen`. Setup then shallow-clones any missing `YOAO-Labs` sibling repositories into `third-party/` and leaves existing valid checkouts untouched. Missing generated types after a branch switch can be stale ignored output: check the snapshot and regenerate before changing consumers.

A setup fix must exist in the base commit used for future worktrees. Recheck that base's manifests and lockfile; a successful install in one feature branch does not fix the primary branch. For setup-script changes, use `scripts/tests/test-orca-worktree-setup.py`.

## Runtime refresh

For concurrent local checkouts, use `pnpm dev:worktree`, not raw `dev:api` or a second default Compose stack. Read [worktree isolation](references/worktree-isolation.md) before provisioning, testing, stopping, or rebuilding a managed environment. The launcher owns databases, Redis containers, buckets and files; setup still only prepares dependencies and generated types.

| Changed input                                      | Development action                                                    |
| -------------------------------------------------- | --------------------------------------------------------------------- |
| Host API Python under reload                       | Confirm the reloader applied it                                       |
| Vite source                                        | Confirm HMR and the actual served checkout                            |
| Mounted Celery code                                | Restart affected running workers; beat when its code/schedule changes |
| Container environment                              | Recreate affected services; restart affected host processes           |
| Migration                                          | Apply Alembic in the intended database environment                    |
| Dependencies, image build inputs, or copied source | Rebuild and recreate affected services                                |

Trace the task through `apps/api/app/modules/jobs/queue_routes.json`, the owning manifest in `apps/api/app/assembly/modules/`, `apps/api/app/workers/celery_app.py` and the actual Compose queue subscriptions. Shared code can affect several workers. The usual `/app` mount masks the host virtualenv with a separate `/app/.venv` volume. In the base [Compose file](../../../docker-compose.yml), `celery-worker-jobs-recovery` uses baked code, so Python changes there require a rebuild and recreation.

Keep the maintenance owner's DDL privileges separate from ordinary worker logins. The recovery worker checks distinct dispatch and publication credentials against the same database. Do not pass dispatch credentials to ordinary workers or publication credentials to Beat.

For a changed task signature, verify the callable inside each affected running container and exercise the relevant dispatch. An unexpected-keyword `TypeError` can mean stale worker code. A healthy API alone does not establish worker readiness.

Training uses the separate `apps/training-executor` process/image and its claim, capability and heartbeat checks. Healthy inference backends do not prove trainer readiness; an executor image with baked source needs its own rebuild/recreation. If the UI hangs, distinguish blocked API I/O, stopped services and capability-disabled pools before changing error presentation.

For long checks, retain the real exit code plus JUnit/JSON or another bounded summary before output can be truncated. Do not repeat a completed suite only to recover console counts. After verification, remove only task-owned logs, databases, Redis instances, buckets, browser profiles, and probes; destroy worktree modes before deleting their worktrees. Retain failure evidence, not failed live environments: read [environment retention](references/environment-retention.md) before keeping one, before heavy runs on a crowded host, or when retiring environments the normal destroy path refuses.

Read [diagnostics](references/diagnostics.md) for stuck jobs, stored bug reports, or database-backed checks. Finish with evidence from the affected runtime, or name the unavailable service precisely.

Dataset/storage changes use [yoao-dataset-storage](../yoao-dataset-storage/SKILL.md); native training and model return use [yoao-online-learning](../yoao-online-learning/SKILL.md). Load those only when the affected operation crosses that boundary.

## Skill-maintenance evidence

For historical session research only, consult the [cross-agent audit](references/session-audit.md). Its [session inventory](references/session-inventory.tsv) and [branch/worktree snapshot](references/branch-worktrees.tsv) retain deleted-worktree aliases and evidence limits without copying raw messages. Do not load these catalogs for ordinary runtime changes.
