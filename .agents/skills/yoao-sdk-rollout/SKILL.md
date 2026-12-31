---
name: yoao-sdk-rollout
description: Upgrade, preview, publish or recover YOAO SDK releases and refresh downstream dependency PRs across YOAO, Plugin-SDK and YOAO-Plugins. Use for yoao-sdk, yoao-plugin-sdk, @yoao/plugin-sdk or the SDK rollout workflow.
---

# YOAO SDK rollout

Start in `YOAO-Labs/YOAO`. Record the requested versions, repositories and stopping point. Check existing runs, releases and open update PRs before dispatching. Resume an existing run when possible.

**A version bump does not authorize publication. Publication does not authorize merging.** Obtain explicit permission for production writes and for merging. Never bypass environment reviews, request private keys or repeatedly summon Codex on GitHub.

Use [SDK rollout](../../../.github/workflows/sdk-rollout.yml), not a manual tag push. The [release guide](https://yoao-labs.github.io/YOAO-Docs/dev/release#sdk-rollout) covers one-time setup. Do not change the application version or `__platform_target_version__` for an SDK-only release.

## Freeze related sources

For a declared integration, follow [SDK snapshots](../../../docs/ci/sdk-integration.md#sdk-联测快照). Run `uv run --script scripts/ci/sdk_integration.py --root <YOAO-number> --output <new-file>` and supply `--previous <registered-snapshot>` on subsequent resolutions. Preserve the snapshot outside the checkout. The manual `sdk-integration.yml` workflow builds one candidate bundle for the four frozen repositories, including YOAO-Docs. Check the snapshot, manifest, suite receipts and final revalidation for the same run and attempt. Restart the whole integration rather than mixing artifacts from different attempts. Success does not prove released dependencies work, approve a merge, or replace `sdk-rollout.yml`. Treat missing or changed members as a coordination problem, not a reason to start a new registration.

Compare `Candidate` and `Released` separately. The latter reads committed locks in fresh jobs, tests each provider against its released external dependencies and checks a fully public Python pair and npm package. Inspect `sdk-released-<attempt>-<suite>` for package provenance and the first failing phase. An installed package is not evidence of startup or contract compatibility. Native CI uses committed public dependency locks. Never overlay candidates or change registries to hide a failure. Use the integration workflow for coordinated checks and manual rollout preview for diagnostics only. Production remediation still needs explicit authorization.

## Observe the merge gate

Use [SDK gate](../../../.github/workflows/sdk-gate.yml) with both `root` and `run`, or `uv run --script scripts/ci/sdk_gate.py --root <YOAO-number> --run <dev-integration-run-id>` for a read-only assessment. Follow each target branch's approval requirements without imposing an extra vote. Missing required approvals, unresolved threads, outstanding change requests, stale synthetic merges, failed native jobs, incomplete attempts or stale public dependencies block the gate. Check the live head again before each authorized merge and verify the resulting push. A merged group is not a completed rollout.

Automatic coordination is opt-in. Leaving both inputs blank on an enabled protected controller reconciles all active groups and may write checks and dispatch builds. Follow [gate setup](../../../docs/ci/sdk-integration.md#sdk-合并前复核); never configure Apps, environments or branch rules without separate permission. The dispatch App is not the check writer or publisher. Never edit a signed registration or replace it with `new` after an expiry. Distinguish offline tests, read-only observation, live App checks and enforced rules in the report.

## Prepare the source PRs

- Platform SDK: update `__version__` in `YOAO/packages/python-sdk/src/yoao/_version.py`. Follow [SDK contracts](../yoao-sdk-contracts/SKILL.md) for affected contracts, CLI and distribution checks.
- Plugin SDK: keep `Plugin-SDK/packages/python/src/yoao_plugin_sdk/_version.py` and `Plugin-SDK/packages/js/package.json` at the same stable version. Check the Python protocol requirement accepts the target `yoao-sdk`.
- Bump only the requested SDKs. Refresh their own generated files and locks. Keep consumers on released versions until rollout. Never commit a local wheel path, temporary Git source or a preview lock.
- Link related source PRs. Record each candidate SHA. Use the YOAO candidate branch for `--ref` and full 40-character PR head SHAs for the other two repositories. Omit either optional input to use that repository's `main`.

```sh
gh workflow run sdk-rollout.yml -R YOAO-Labs/YOAO --ref "${YOAO_REF:-dev}" -f mode=preview \
  -f plugin_sha="${PLUGIN_SDK_SHA:-}" -f plugins_sha="${PLUGINS_SHA:-}"
```

`preview` builds both Python wheels and the npm tarball. Check offline installation, temporary lock resolution and catalog validation. It neither publishes nor opens PRs. Stop here for a preview request. Before production, confirm the approved source changes landed on `YOAO/dev`, `Plugin-SDK/main` and `YOAO-Plugins/main` as applicable.

## Choose one production action

Both modes read versions from the current sources, require `dev`, and can open PRs. Never pass `plugin_sha` or `plugins_sha` in production. Check both versions are stable `X.Y.Z` before dispatch.

- `publish`: publish missing releases in dependency order, first `yoao-sdk` on PyPI, then `yoao-plugin-sdk` on PyPI and `@yoao/plugin-sdk` on npm. **Both** missing releases can be dispatched. For a one-SDK upgrade, verify the other release already exists before proceeding.
- `refresh`: verify existing releases and regenerate downstream updates without publishing. Use this after a successful release if only the consumer updates need work.

For an active signed group, wait for reviewed provider merges, their push checks and a new successful default-branch integration. Supply `-f root="$ROOT"` with the approved mode on `dev` and **no SHA inputs**. Compare `sdk-handoff-<attempt>` with the registration: exact generation, attempt, candidate digest, production defaults, package trees and open consumers. Consumer heads are not publication inputs. Verify the [read-only App configuration](../../../docs/ci/sdk-integration.md#关联发布与正式回归) before approval. Never transfer the gate signing key to production. Revalidate after each approval; return to integration on drift.

For reused versions, [the registry check](../../../scripts/ci/sdk_registry.py) requires the original tag or a descendant with identical published sources. It tolerates platform plugin-test pin and lock changes and changes isolated to tests excluded from the npm package. Only standalone releases may specify the original tag commit in `released_sdk_sha` or `released_plugin_sha`; never use an old SHA to hide a source change. Standalone example:

```sh
gh workflow run sdk-rollout.yml -R YOAO-Labs/YOAO --ref dev -f mode="${MODE:?choose publish or refresh}" \
  -f released_sdk_sha="${RELEASED_SDK_SHA:-}" -f released_plugin_sha="${RELEASED_PLUGIN_SHA:-}"
```

For every mode, capture the returned run URL and ID. If absent, match workflow, event, ref, head, actor and dispatch time. Never redispatch on an ambiguous response. Follow the exact run and its child publishers with `gh run watch --exit-status` in the owning repo. Check waiting jobs for pending deployments. Share the run link, stage, SHAs and versions with the approver.

1. **Verify SDK releases**: compare `Check SDK pair` outputs with the intended three commits and two versions. Obtain maintainer approval for this `sdk-rollout` gate. Confirm the tags, GitHub Releases, `SHA256SUMS`, PyPI wheel hashes and npm tarball integrity. Check any reused version against its original release commit.
2. **Propose updates**: after `Resolve public locks` succeeds, inspect the `sdk-updates` artifact. Obtain approval for PR creation separately from publication. Only repositories with changes need PRs. The workflow never merges them.

## Review and land

Find the `automation/sdk-<sdk-version>-<plugin-version>` PRs, cross-link them and the run, and check the actual diffs against [pin generation](../../../scripts/ci/sdk_pins.py) and [PR creation](../../../scripts/ci/sdk_pr.py):

- `YOAO`: plugin test dependency, Python SDK lock and API, inference and training-executor locks.
- `Plugin-SDK`: `scripts/protocol-requirements.lock` pins the public platform wheel by hash.
- `YOAO-Plugins`: plugin dependencies and locks, hashed requirements, catalog and trainer manifests. Check the PR's Dockerfile label against the manifest and CPU/CUDA lock hashes. The PR writer derives the label from the trusted base, not the uploaded artifact.

Watch each PR's current head with `gh pr checks --watch`. Inspect failed steps with `gh run view --log-failed`, fix rollout-caused failures and address actionable review threads. Recheck after each push. Without merge permission, report the green PRs and stop.

When authorized, merge prerequisite fixes first, then YOAO, Plugin-SDK and YOAO-Plugins, skipping unchanged repositories. Recheck the destination, current head, reviews and CI before each squash. Use `gh pr merge` with `--match-head-commit` and confirm `MERGED` and the merge commit on the intended branch before advancing. Wait for same-branch push CI before the next merge to avoid cancellation. Verify final push checks and installed pins. Report release links, reused versions, PRs, merge SHAs and any unverified steps.

## Complete a registered group

Follow the original signed registration through `sdk-delivery-<attempt>` and [SDK regression](../../../.github/workflows/sdk-regression.yml). Check the three official digests, update PR identities and file hashes. An `already_current` result still needs live verification. Do not give lock PRs another integration declaration. Check their reviews, native CI and regression together before authorized merges. Then check the remaining consumer heads with the released dependencies. A closed, unmerged PR is a blocker.

After all merges, require fresh push checks and a separate public-only regression of all four current defaults. Only `completed` in the signed index stops candidate scheduling. Keep the root, exact attempts and evidence links. Do not reopen a completed group for a new upgrade.

## Resume safely

- If PyPI metadata is visible before `uv` sees the wheels, let the bounded index check finish. For a failed integration or regression, rerun all jobs of that validation only. When the distributions are complete but lock preparation failed, use `refresh` against the verified heads with the original root. Never use partial attempts as evidence.
- If a tag, release asset or registry file conflicts or only part of a release exists, stop. Compare the original publisher run, commit and hashes. Recover only missing artifacts through the owning publisher before `refresh`. Never move a tag, replace published bytes or republish an existing version.
- If the generated branch differs, inspect its PR before proceeding. Identical updates can reuse the branch. Never force-push over a different tree or base.
