---
name: yoao-dataset-storage
description: Change or diagnose YOAO dataset scans and sync, immutable originals, authenticated playback, saved storage targets, storage gateway I/O, retention or migration.
---

# Dataset and storage ownership

Start from the affected operation's current owner, not a file path or bucket name. Read [dataset sources and sync](https://yoao-labs.github.io/YOAO-Docs/dev/concepts/dataset-sources-and-sync) for observation/acceptance, [original access and retention](https://yoao-labs.github.io/YOAO-Docs/dev/concepts/original-access-and-retention) for physical I/O, or [storage migration](https://yoao-labs.github.io/YOAO-Docs/dev/concepts/storage-migration-and-ops) for relocation. Historical branch contracts are not evidence that a feature exists in this checkout.

Trace dataset metadata through `apps/api/app/modules/assets_catalog/` and `apps/api/app/services/assets_catalog.py`. For request-bound uploads or deletion check `services/assets_source.py`. For saved targets follow `services/saved_io.py` and its media, output or training adapter into `apps/storage-gateway/src/yoao_storage_gateway_runtime/saved_io*.py`. Distinguish the legacy path before changing an adapter. Short service paths below are relative to `apps/api/app/services/`.

## Content and location

- Keep directory observations, accepted source revisions, verified content, business references, and physical copies distinct. A successful scan, `stat`, HEAD, ETag, or legacy hash hint does not establish SHA-256 content identity. Mapping backfill is not byte verification.
- Resolve Task originals through `original_sources`: a missing direct Item can still have a `primary_lidar` link. Use the canonical owner and saved location; do not infer an independent Task original or try current purpose buckets until one works.
- A saved `storage_ref`/target records allocation-time ownership; a purpose-binding change affects new allocations, not existing objects. Keep historical creation receipts separate from current locators. Unknown legacy ownership requires the existing explicit adoption/verification workflow, not a GET-time repair.
- Preserve exact object keys and version facts. Do not normalize S3 keys as filesystem paths, decode them twice, or replace a missing version with a guessed current object. Shared SHA does not establish shared ownership or permission to delete.

## Transactions and physical work

- Reuse `managed_original_creation`, `managed_original_reader`, `storage_access`, and the operation's domain owner. Keep admission, physical byte verification, publication, and retirement responsibilities together; do not add a second reader or uploader to bypass a gate.
- Trace storage admission in `storage_access.py` and completion in `storage_io_settlement.py`. Follow the operation's lock order. Most readers release business locks before I/O and recheck authority and identity afterward. Some reference annotation writes keep the original transaction during a bounded read.
- For authenticated bytes, trace `original_binary.py` through authorization, capture and recheck. The short-lived playback grant binds the actor, resource and link, content ID and SHA-256. Preserve the maintenance revision check and exclude API Keys and fixtures from this fast path. In `original_playback_response.py` cover both memory and file stages when changing response lifetime.
- Cancellation or a timeout is not proof that a native thread, request body, client, or subprocess stopped. Drain physical work before closing its stage or releasing its permit; retain unsettled responsibility when closure cannot be proved.
- Preserve conditional creation and exact attempt ownership. An ambiguous PUT/commit response must not trigger deletion of a possibly published object. Do not use a later HEAD, 404, 412, or TTL to invent a successful creation receipt.
- Metadata/usage/diagnostic GETs must retain their declared read-only and bounded-query behavior. Do not probe providers, mutate credentials, or schedule repairs merely to render a list.

## Resumable domain work

Keep domain ledgers independent of transient AsyncJobs. Claims, progress, cancellation, failure signals, resume, and publication must compare the current job/task ID, generation, token/lease, and current authorization. An old worker or signal must not mutate a replacement attempt. Use the existing source-access relationship checks rather than authorizing from a payload's `source_id` or submitter alone.

In `dataset_scans.py`, distinguish an expired pending dispatch from a running worker's expired lease. Recover through `recover_expired_scans`. In `dataset_source_sync.py`, automatic acceptance requires both live and snapshotted policy to allow `pure_additions`, a complete error-free comparison, at least one addition and no other changes. Keep other changes reviewable and recheck revision and claim token before publishing.

## Verification

Select the affected cases in `apps/api/tests/` such as `test_dataset_scan_lease_recovery.py`, `test_dataset_sync_schedule.py`, `test_original_binary.py` and `test_original_playback_response.py`. Use `apps/storage-gateway/tests/` for provider behavior and `scripts/tests/test_*storage_migration*.py` for migration stages. Exercise the actual operation against a disposable environment, including the changed uncertainty: interrupted/resumed attempts, source or permission drift during I/O, purpose switching with old objects, ambiguous publication, or exact-version cleanup. Do not run a broad storage migration or destructive cleanup as a generic smoke test. Use [yoao-runtime](../yoao-runtime/SKILL.md) for environment ownership and worker refresh; use [yoao-online-learning](../yoao-online-learning/SKILL.md) when freezing data into training versions.
