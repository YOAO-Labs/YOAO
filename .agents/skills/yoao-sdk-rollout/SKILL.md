---
name: yoao-sdk-rollout
description: Upgrade, preview, publish or recover YOAO SDK releases and refresh downstream dependency PRs across YOAO, YOAO-Plugins and YOAO-Docs. Use for yoao-sdk, yoao-plugin-sdk, @yoao/plugin-sdk or the SDK rollout workflow.
---

# YOAO SDK rollout

Start in `YOAO-Labs/YOAO`. All three SDK distributions (`yoao-sdk`, `yoao-plugin-sdk`, `@yoao/plugin-sdk`) live in `YOAO` under `packages/python-sdk`, `packages/plugin-sdk-python` and `packages/plugin-sdk-js`. Record the requested versions, repositories and stopping point. Check existing runs, releases and open update PRs before dispatching. Resume an existing run when possible.

**A version bump does not authorize publication. Publication does not authorize merging.** Obtain explicit permission for production writes and for merging. Never bypass environment reviews, request private keys or repeatedly summon Codex on GitHub. Only SDK packages are published (PyPI/npm + GitHub Release assets with `--latest=false`); never publish container images.

Use [SDK rollout](../../../.github/workflows/sdk-rollout.yml), not a manual tag push. The [release guide](https://yoao-labs.github.io/YOAO-Docs/dev/release#sdk-rollout) covers one-time setup. Do not change the application version or `__platform_target_version__` for an SDK-only release.

## Freeze related sources

Pure monorepo SDK changes are verified by native `CI` (`Python SDK`, `Plugin SDK 3.10|3.11|3.12`, `Lint`, `Web`) without an integration declaration.

For a declared cross-repo integration (when `YOAO-Plugins` or `YOAO-Docs` changes alongside unreleased contracts), follow [SDK snapshots](../../../docs/ci/sdk-integration.md#sdk-联测快照). Run `uv run --script scripts/ci/sdk_integration.py --root <YOAO-number> --output <new-file>` and supply `--previous <registered-snapshot>` on subsequent resolutions. Preserve the snapshot outside the checkout. The manual `sdk-integration.yml` workflow builds one candidate bundle from the frozen `YOAO` SHA for the three repositories (`YOAO`, `YOAO-Plugins`, `YOAO-Docs`). Check the snapshot, manifest, suite receipts and final revalidation for the same run and attempt. Restart the whole integration rather than mixing artifacts from different attempts. Success does not prove released dependencies work, approve a merge, or replace `sdk-rollout.yml`. Treat missing or changed members as a coordination problem, not a reason to start a new registration.

Compare `Candidate` and `Released` separately. The latter reads committed `YOAO-Plugins` locks in fresh jobs and checks the public PyPI Python pair and npm package. Inspect `sdk-released-<attempt>-<suite>` for package provenance and the first failing phase. An installed package is not evidence of startup or contract compatibility. Never overlay candidates or change registries to hide a failure. Use the integration workflow for coordinated checks and manual rollout preview for diagnostics only. Production remediation still needs explicit authorization.

## Observe the merge gate

Use [SDK gate](../../../.github/workflows/sdk-gate.yml) with both `root` and `run`, or `uv run --script scripts/ci/sdk_gate.py --root <YOAO-number> --run <dev-integration-run-id>` for a read-only assessment. Follow each target branch's approval requirements without imposing an extra vote. Missing required approvals, unresolved threads, outstanding change requests, stale synthetic merges, failed native jobs, incomplete attempts, active legacy registrations or stale public dependencies block the gate. Check the live head again before each authorized merge and verify the resulting push. A merged group is not a completed rollout.

Automatic coordination is opt-in. Leaving both inputs blank on an enabled protected controller reconciles all active groups across the three repositories and may write checks and dispatch builds. Follow [gate setup](../../../docs/ci/sdk-integration.md#sdk-合并前复核); never configure Apps, environments or branch rules without separate permission. The dispatch App is not the check writer or publisher. Never edit a signed registration or replace it with `new` after an expiry. Historical signed terminal states (`completed` / `retired`) are recognized, while active legacy or unknown records fail closed. Distinguish offline tests, read-only observation, live App checks and enforced rules in the report.

## Prepare the source PRs

- Platform SDK: update `__version__` in `YOAO/packages/python-sdk/src/yoao/_version.py` (tag `sdk-v<X.Y.Z>`). Follow [SDK contracts](../yoao-sdk-contracts/SKILL.md) for affected contracts, CLI and distribution checks.
- Plugin SDK: keep `YOAO/packages/plugin-sdk-python/src/yoao_plugin_sdk/_version.py` and `YOAO/packages/plugin-sdk-js/package.json` at the same stable version (`> 0.4.0`, tag `plugin-sdk-v<X.Y.Z>`). Verify both `inference` and `inference-runtime` extras accept the full target `yoao-sdk[protocol]` range.
- Bump only the requested SDKs. Refresh `YOAO` locks when `yoao-sdk` changes. Keep `YOAO-Plugins` on released versions until rollout. Never commit a local wheel path, temporary Git source or a preview lock.
- Record each candidate SHA. Use the YOAO candidate branch for `--ref` and optional full 40-character PR head SHA for `plugins_sha` (omit to use `YOAO-Plugins/main`).

```sh
gh workflow run sdk-rollout.yml -R YOAO-Labs/YOAO --ref "${YOAO_REF:-dev}" -f mode=preview \
  -f plugins_sha="${PLUGINS_SHA:-}"
```

`preview` builds both Python wheels, the platform sdist and the npm tarball from `YOAO`. Check offline installation, temporary `YOAO-Plugins` lock resolution and catalog validation. It neither publishes nor opens PRs. Stop here for a preview request. Before production, confirm the approved source changes landed on `YOAO/dev` and `YOAO-Plugins/main` as applicable.

## Choose one production action

Both modes read all three SDK versions from protected `YOAO/dev`, and open dependency PRs only in `YOAO-Plugins`. Never pass `plugins_sha` in production. Check all versions are stable `X.Y.Z` before dispatch.

- `publish`: publish missing releases from `YOAO` in dependency order: first `sdk-publish.yml` (`yoao-sdk` on PyPI), wait for PyPI simple index visibility, then `plugin-publish.yml` (`yoao-plugin-sdk` on PyPI and `@yoao/plugin-sdk` on npm via OIDC). For a single-SDK upgrade, verify the other release already exists and both inference extras satisfy the full `yoao-sdk[protocol]` range before dispatching.
- `refresh`: verify existing releases and regenerate `YOAO-Plugins` dependency updates without publishing. Use this after a successful release if only consumer updates need work.

For an active signed group, wait for the reviewed `YOAO` merge, its push checks and a new successful default-branch integration. Supply `-f root="$ROOT"` with the approved mode on protected `dev` and **no SHA inputs**. Compare `sdk-handoff-<attempt>` with the registration: exact generation, attempt, candidate digest, production defaults, artifact-keyed package trees (`yoao-sdk`, `yoao-plugin-sdk`, `@yoao/plugin-sdk`) and open consumers. Consumer heads are not publication inputs. Verify the [read-only App configuration](../../../docs/ci/sdk-integration.md#关联发布与正式回归) before approval. Never transfer the gate signing key to production. Revalidate after each approval; return to integration on drift.

For reused versions, [the registry check](../../../scripts/ci/sdk_registry.py) requires the original tag (`sdk-v*` or `plugin-sdk-v*` in `YOAO`) or a descendant with identical published sources. It tolerates the historical deleted `plugin-tests` group and `uv.lock` diffs on older `sdk-v*` tags and test-only changes excluded from the npm package. Only standalone releases may specify the original `YOAO` tag commit in `released_sdk_sha` or `released_plugin_sha`; never use an old SHA to hide a source change. Standalone example:

```sh
gh workflow run sdk-rollout.yml -R YOAO-Labs/YOAO --ref dev -f mode="${MODE:?choose publish or refresh}" \
  -f released_sdk_sha="${RELEASED_SDK_SHA:-}" -f released_plugin_sha="${RELEASED_PLUGIN_SHA:-}"
```

For every mode, capture the returned run URL and ID. If absent, match workflow, event, ref, head, actor and dispatch time. Never redispatch on an ambiguous response. Follow the exact run and its child publishers (`sdk-publish.yml` / `plugin-publish.yml`) in `YOAO` with `gh run watch --exit-status`. Check waiting jobs for pending deployments (`sdk-rollout`, `pypi`, `npm`). Share the run link, stage, SHAs and versions with the approver.

1. **Verify SDK releases**: compare `Check SDK pair` outputs with the intended commits and versions. Obtain maintainer approval for this `sdk-rollout` gate. Confirm the tags, GitHub Releases (`--latest=false`), `SHA256SUMS`, PyPI wheel hashes and npm tarball integrity. Check any reused version against its original release commit.
2. **Propose updates**: after `Resolve public locks` succeeds, inspect the `sdk-updates` artifact. Obtain approval for `YOAO-Plugins` PR creation separately from publication. No PR is opened if `YOAO-Plugins` is already current. The workflow never merges PRs.

## Review and land

Find the `automation/sdk-<sdk-version>-<plugin-version>` PR in `YOAO-Plugins`, cross-link it and the run, and check the actual diff against [pin generation](../../../scripts/ci/sdk_pins.py) and [PR creation](../../../scripts/ci/sdk_pr.py):

- `YOAO-Plugins`: inference and trainer `pyproject.toml` and `uv.lock`, `scripts/first-party-requirements.lock`, `scripts/plugin-sdk-requirements.lock`, `catalog-index.json`, trainer manifests and the trainer Dockerfile lock-derived manifest label (user build input only; no images are published). The PR writer derives the label from the trusted base, not the uploaded artifact.

Watch the PR's current head with `gh pr checks --watch`. Inspect failed steps with `gh run view --log-failed`, fix rollout-caused failures and address actionable review threads. Recheck after each push. Without merge permission, report the green PR and stop.

When authorized, merge prerequisite fixes first, then `YOAO-Plugins` lock PR (if created). Recheck the destination, current head, reviews and CI before each squash. Use `gh pr merge` with `--match-head-commit` and confirm `MERGED` and the merge commit on `main` before advancing. Wait for same-branch push CI before the next merge to avoid cancellation. Verify final push checks and installed pins. Report release links, reused versions, PR, merge SHA and any unverified steps.

## Complete a registered group

Follow the original signed registration through `sdk-delivery-<attempt>` and [SDK regression](../../../.github/workflows/sdk-regression.yml). Check the three official digests, update PR identity and file hashes. An `already_current` result still needs live verification. Do not give the lock PR another integration declaration. Check its reviews, native CI and public regression together before authorized merge. Then check any remaining consumer heads (`YOAO-Plugins` / `YOAO-Docs`) with the released dependencies. A closed, unmerged lock PR is a blocker.

After all merges, require fresh push checks and a separate public-only regression of all three current defaults (`YOAO/dev`, `YOAO-Plugins/main`, `YOAO-Docs/main`). Only `completed` in the signed index stops candidate scheduling. Keep the root, exact attempts and evidence links. Do not reopen a completed group for a new upgrade.

## Resume safely

- If PyPI metadata is visible before `uv` sees the wheels, let the bounded simple-index check finish. For a failed integration or regression, rerun all jobs of that validation only. When the distributions are complete but lock preparation failed, use `refresh` against the verified heads with the original root. Never use partial attempts as evidence.
- If a tag, release asset or registry file conflicts or only part of a release exists, stop. Compare the original publisher run, commit and hashes. Recover only missing artifacts through the owning publisher (`sdk-publish.yml` or `plugin-publish.yml`) before `refresh`. Never move a tag, replace published bytes or republish an existing version.
- If the generated branch differs, inspect its PR before proceeding. Identical updates can reuse the branch. Never force-push over a different tree or base.
