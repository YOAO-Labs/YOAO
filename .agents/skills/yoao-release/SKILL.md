---
name: yoao-release
description: Prepare or verify an explicitly requested application release, synchronizing changelog, package versions, lockfile, and OpenAPI artifacts in this repository.
---

# Application release

First check the requested version, current branch, dirty work, and already completed acceptance evidence. Resume remaining work without repeating old release verification. A normal feature, commit, or SDK-only release does not imply an application version bump.

## Synchronize the release

1. Promote the top `## [Unreleased]` in `CHANGELOG.md` to `## [x.y.z] - YYYY-MM-DD` and add a fresh empty Unreleased section above it.
   When this starts a new minor line, move every section from the previous minor line verbatim into `docs/changelogs/<major>.<minor>.x.md`, add that file to the root history table, and keep only Unreleased plus the current minor line in the root file. Preserve release order and do not move the root maintenance comment into the archive.
2. In the same release change, update `app_version` in `apps/api/app/config.py`, `[project].version` in `apps/api/pyproject.toml`, and `version` in `apps/web/package.json`.
3. From `apps/api`, run `uv lock` or `uv sync` and inspect the local `api` package entry in `uv.lock`. Keep unrelated dependency updates out of the release.
4. At the repository root run `pnpm openapi:export`, verify `apps/api/openapi.snapshot.json` includes the intended `info.version`, then run `pnpm openapi:check`. Include the generated snapshot in the release change. The pre-push hook only checks it. The check compares parsed JSON, ignoring formatting and object key order.
5. If the capability vocabulary changed, run `uv run python ../../scripts/ops/export_capability_registry.py` from `apps/api` and check it with `--check`. Run root `pnpm codegen` for changed Web contracts. Follow [yoao-sdk-contracts](../yoao-sdk-contracts/SKILL.md) for REST coverage and the packaged operation catalog, which embeds the OpenAPI version even when only the version changes. Keep SDK release and target versions independent.
6. Verify the intended checkout's running API at `/health`. Compare the returned version and report readiness separately. A degraded response can still include the correct version. If no API is available, identify that limit.

## Archive completed plans

When archival is in scope, follow [plan conventions](../../../docs/plans/README.md). Inspect plans by status and outcome, not age or release number. Archive only plans that are completed, abandoned, or superseded. A plan still awaiting human approval, production cutover, remote CI, or separately gated cleanup remains active when that work still constrains the implementation.

Before moving a completed plan, add or repair its exact `## Outcome` with landed changes, official user/developer/ADR/changelog destinations, and any genuinely out-of-scope follow-up. Move it without renaming, then update every Markdown link or path reference to the archive location. A later plan may close an earlier plan's deferred item, but record that evidence explicitly before archiving either plan.

## Finish the authorized release workflow

Check affected user/API/architecture documentation and changelog entries. If archiving plans or ADRs is part of the release, follow the requested cutoff exactly and fix inbound links and indexes; do not infer a broader archive boundary.

If the requested release changes published media, review only those files, their playback and privacy, and the affected embeds using [on-demand UI checks and capture](../yoao-doc-media/SKILL.md). A release does not require recapturing unchanged media or maintaining a separate approval inventory.

Run required release checks in the equipped environment. Full API tests must use a verified disposable test mode through [yoao-runtime](../yoao-runtime/SKILL.md), never the everyday development database. Preserve the command exit status and machine-readable summary before cleaning the owned database, Redis, buckets, logs, and other test artifacts; output truncation is not a reason to rerun an already completed full suite.

Check the relevant steps in [repository docs validation](../../../.github/actions/validate-repository-docs/action.yml). For moved historical files include `--include-historical` in the `node scripts/checks/check-dead-links.mjs` check. The tag comparison alone cannot establish version agreement.

If CI fails, inspect the failed step and any later failures exposed after a fix. [Docs sync dispatch](../../../.github/workflows/docs-sync-dispatch.yml) triggers the separate YOAO-Docs repository for matching dev pushes, published releases or manual dispatch. Verify publication independently when requested. Complete authorized commit, push and PR actions. A version change alone grants no permission to merge, tag or publish.
