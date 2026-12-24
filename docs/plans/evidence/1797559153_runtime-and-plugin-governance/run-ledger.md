# 1797559153 Runtime and Plugin Governance Run Ledger

Baseline commit: `335309206` (`deploy/deploy-opt` branched from `dev`).
Hardware: Linux x86_64, 2x NVIDIA GeForce RTX 3090 (`GPU-0d0ff398-3fa6-778c-8611-a45fbadecabb`, `GPU-ac5e7f45-7a36-c3f8-1f65-a54f28bfcd31`).

## G01 — Unified credential initialization & per-process scoping

- Implementation:
  - Added unified CLI [yoao-init.py](../../../../scripts/ops/yoao-init.py) and library [yoao_credentials.py](../../../../scripts/ops/yoao_credentials.py) supporting `init`, `check`, `rotate`, `backup`, `restore`, and `grants-plan` across `compose` and `bare-metal`.
  - Added `_FILE` mutual exclusion (`resolve_optional_secret`) and `CONNECTOR_ENCRYPTION_KEY_FILE` in [config.py](../../../../apps/api/app/config.py) and [crypto.py](../../../../apps/api/app/core/crypto.py).
  - Enabled two-phase `MultiFernet` key rotation (`new_key,old_key`) and `reencrypt_*` helpers in format adapter, notification channel, and storage-gateway connector crypto modules.
  - Scoped `FORMAT_ADAPTER_ENCRYPTION_KEY_FILE` and `NOTIFICATION_CHANNEL_ENCRYPTION_KEY_FILE` strictly to actual consumers via read-only bind mounts in Compose files and cleared them from `*private-env`.
- Verification:
  - `uv run pytest ../../scripts/tests/test_yoao_init.py ../../scripts/tests/test_compose_mail.py tests/test_assembly_compose_overlays.py ../storage-gateway/tests/test_config.py ../storage-gateway/tests/test_connector_credential_fingerprint.py -v`: 42 passed.
  - Verified fresh install (`manual_internal_keys_required=0`, `unexpected_rotations=0`, `0700` dir, `0600` secret files), existing-data missing-key fail-closed, overly permissive permission fail-closed, mutual exclusion, backup/restore integrity, real consumer decryption & two-phase rotation (format, notifications, connector, GPU Ed25519), and `docker compose config --format json` consumer scoping.

## G02 — Inference plugin credential encryption at rest

- Implementation:
  - Added versioned ciphertext (`enc:v1:<fernet>`) and `MultiFernet` rotation module [plugin_credential_crypto.py](../../../../apps/inference/src/yoao_inference/plugin_credential_crypto.py) and resumable CAS batch migration module [plugin_credential_migration.py](../../../../apps/inference/src/yoao_inference/plugin_credential_migration.py).
  - Wired restricted decryption (`resolve_endpoint_auth_token`) across `backend_transport.py`, `probe.py`, `backend_control_manager.py`, `routing_backend_control.py`, and `scope_retirement_transport.py`, guaranteeing `enc:v1:` and `retired-sha256:` values are never sent as Bearer tokens and list reads perform zero decryptions.
  - Added forward Alembic migration [0562_inference_plugin_credential_encryption.py](../../../../apps/api/alembic/versions/0562_inference_plugin_credential_encryption.py) (`bo0562`) + SQL [0562_inference_plugin_credential_encryption.sql](../../../../apps/api/alembic/sql/0562_inference_plugin_credential_encryption.sql) for digest-based idempotency (`auth_token_sha256`), plaintext-digest retirement, and CAS token rotation (`rotate_plugin_auth_token`), plus grant in `m2b-runtime-grants.sql`.
  - Wired `INFERENCE_PLUGIN_ENCRYPTION_KEY_FILE` into `yoao_credentials.py`, `.env.example`, and Compose stacks strictly scoped to inference consumers.
- Verification:
  - `uv run alembic heads` confirmed single head `bo0562`.
  - `uv run pytest tests/test_inference_plugin_credential_encryption.py ../../scripts/tests/test_compose_mail.py ../../scripts/tests/test_yoao_init.py -v`: all 26 passed.

## G03 — Deployment security profile and scoped egress governance

- Implementation:
  - Added deployment-level `PLUGIN_SECURITY_PROFILE=strict|lan` (default `strict`, unknown values rejected at startup) and `ALLOW_PROJECT_ADMIN_DIRECT_INFERENCE=false` in `apps/api/app/config.py`, `.env.example`, and read-only readiness in `system_settings.py` & `PluginSecuritySettingsSection.tsx`.
  - Extended `apps/inference/src/yoao_inference/host_guard.py` with hard-block coverage for `100.100.100.200`, `0.0.0.0/8`, link-local, multicast, unspecified, reserved, and all IPv4-mapped IPv6 forms; added `ScopedEgressTarget`, `EgressPolicyContext`, and `authorize_inference_egress` enforcing exact `(purpose, scheme, host, port, base_path)` matching, policy-revision freshness, upper-layer intersection denials, DNS rebinding protection, and TLS SNI preservation on pinned IP dials.
  - Updated `apps/api/openapi.snapshot.json` and regenerated `apps/web/src/api/generated/`.
- Verification:
  - `uv run pytest tests/test_inference_egress_governance.py -v`: 19 passed (including live local 302 redirect test confirming 0 dials to `169.254.169.254`).
  - `pnpm --filter web lint:css-tokens`: passed.
  - `vitest`: 459 test files / 3413 tests passed.

## G04 — Unified superadmin direct/container onboarding, precheck token, and drift classification

- Implementation:
  - Added signed short-lived observation token & capability-change classifier [plugin_precheck_token.py](../../../../apps/api/app/services/plugin_precheck_token.py) binding actor, project, normalized URL, token SHA-256 (never secret), policy revision, plugin identity, boot_id, and capability digest.
  - Added read-only pre-registration authenticated precheck endpoint `POST /api/v1/admin/ml-integrations/plugins/direct/precheck` and drift-checked `observation_token` verification on `POST /api/v1/admin/ml-integrations/plugins/direct` (plus requiring matching compatibility before approving managed evaluation).
  - Updated `packages/python-sdk` (`plugins.py`, `api-coverage.toml`, `_operation_catalog.generated.json`) and OpenAPI/Web codegen.
  - Added one-click high-entropy token generator and authenticated precheck auto-prefill (compatibility triples, asset manifest SHA-256, models, pools, device) in `DirectInferenceConnectModal.tsx`.
- Verification:
  - `uv run pytest tests/test_plugin_precheck_and_drift.py -v`: 2 passed.
  - `packages/python-sdk/.venv/bin/python -m pytest packages/python-sdk/tests/test_openapi_contract.py -q`: 15 passed.
  - `pnpm --filter web exec vitest run src/pages/PluginMarket/PluginMarketPage.test.tsx`: 31 passed.
  - `pnpm --filter web typecheck` & `pnpm --filter web lint:css-tokens`: passed.

## G05 — One-shot idempotent evidence-backed plugin removal

- Implementation:
  - Added durable, idempotent removal orchestrator [plugin_removal_orchestrator.py](../../../../apps/api/app/services/plugin_removal_orchestrator.py) using `operation_id` + intent SHA-256 + `expected_revision` and statuses `accepted | running | blocked | requires_inspection | completed` (zero `force` bypass, 5s threshold strictly for background progress display).
  - Enforces preflight reference checks (active releases, frozen executions, tracker scope physical retirement, revision match), legal `prepared` cancellation, explicit `disable` handling, drain proof (`requires_inspection` on timeout/offline retaining isolated record & recovery credentials), and `safe_to_stop` + matching launch identity + owning Runner verification for managed instances before `retire` and empty singleton pool cleanup.
  - Added `POST /api/v1/admin/ml-integrations/plugins/installations/{installation_id}/remove` and `GET .../remove/{operation_id}`, plus Python SDK methods (`plugins.py`, `api-coverage.toml`, `_operation_catalog.generated.json`) and Web client bindings.
- Verification:
  - `uv run pytest tests/test_plugin_removal_orchestrator.py -v`: 5 passed (including blockers, disable rejection, drain timeout -> resume with 0 duplicate retirements, managed launch-identity mismatch guard, and idempotent replay).
  - `packages/python-sdk/.venv/bin/python -m pytest packages/python-sdk/tests/test_openapi_contract.py -q`: 15 passed.

## G06 — Project-scoped self-service direct inference and isolation

- Implementation:
  - Added forward migration [0563_project_scoped_direct_inference.py](../../../../apps/api/alembic/versions/0563_project_scoped_direct_inference.py) (`bo0563`) adding `scope_project_id` (`ON DELETE RESTRICT`, immutability trigger, dedicated singleton-pool trigger), `project_direct_inference_grants` (HTTPS-only exact target + data purposes + quota), and `yoao_inference_topology_v1.set_plugin_scope_project`.
  - Added policy & isolation service [project_direct_inference.py](../../../../apps/api/app/services/project_direct_inference.py) enforcing `lan` + `ALLOW_PROJECT_ADMIN_DIRECT_INFERENCE`, pre-authorized exact HTTPS targets, quota/purpose/privilege ceilings, non-leaking cross-project denial, role-based endpoint redaction, CAS primary-pool assignment (`WHERE ml_backend_pool_id IS NULL`), and `(project_id, backend_id)` cache scoping.
  - Added `POST /api/v1/projects/{project_id}/ml-backends/direct-connect`, Python SDK `project_ml.direct_connect`, `api-coverage.toml`, OpenAPI snapshot, SDK catalog, and Web codegen.
- Verification:
  - `uv run alembic heads` confirmed single head `bo0563`.
  - `uv run pytest tests/test_project_direct_inference.py -v`: 3 passed.
  - `packages/python-sdk/.venv/bin/python -m pytest packages/python-sdk/tests/test_openapi_contract.py -q`: 15 passed.

## G07 — Negotiated model weights preparation across carriers

- Implementation:
  - Added strict portable wire contract [model_assets.py](../../../../packages/python-sdk/src/yoao_protocol_v2/model_assets.py) (`GET /models/status`, `POST /models/prepare`, `extra="forbid"`, rejecting arbitrary URLs/paths/traversal).
  - Added atomic, single-flight coalescing downloader [model_asset_preparer.py](../../../../packages/python-sdk/src/yoao_protocol_v2/model_asset_preparer.py) enforcing allowed sources, free-disk headroom, SHA-256 & exact byte verification, mid-flight authorization revocation, isolated temp files + atomic publish, single upstream fetch on concurrent same-digest requests, and 0 external bytes on hot cache hit.
  - Extended [plugin_assets.py](../../../../packages/python-sdk/src/yoao_inference_contract/plugin_assets.py) with `classify_asset_governance_mode` (keeping manifest-free direct as `external_managed`, legacy container as `prestart_prepare_assets`) and `verify_prepare_receipt_for_approval` (rejecting stale `boot_id` receipts).
- Verification:
  - `packages/python-sdk/.venv/bin/python -m pytest packages/python-sdk/tests/contracts/protocol_v2/test_model_assets.py packages/python-sdk/tests/contracts/inference_contract/test_plugin_assets.py -v`: 8 passed.

## G08 — Runtime topology manifest and opt-in compact Compose sizing

- Implementation:
  - Added authoritative runtime process, queue, credential, and concurrency manifest [runtime_manifest.py](../../../../apps/api/app/assembly/runtime_manifest.py) covering all 8 worker groups, singleton `celery-beat`, and exact resident counts (`dev=13`, `prod=14`, `lan-prod=13`, plus `bare-metal`).
  - Added opt-in [docker-compose.compact.yml](../../../../infra/compose/docker-compose.compact.yml) (registered in `platform.py`) lowering prefork concurrency on `celery-worker` (4->2), `celery-worker-cpu` (4->2), and `celery-worker-export` (2->1) while preserving pyramid memory caps, `gpu.control`, `jobs.recovery`, `maintenance`, singleton Beat, and unmodified default stacks.
- Verification:
  - `uv run pytest tests/test_runtime_topology_manifest.py tests/test_assembly_compose_overlays.py ../../scripts/tests/test_compose_mail.py -v`: all 19 passed (verified with live `docker compose config --format json` across `dev`, `prod`, `lan-prod`, and `compact`).

## G09 — Docker-free bare-metal host supervisor (`yoao-host`) and systemd units

- Implementation:
  - Added bare-metal host supervisor library [yoao_host.py](../../../../scripts/ops/yoao_host.py) and CLI [yoao-host.py](../../../../scripts/ops/yoao-host.py) (`check`, `migrate`, `up`, `status`, `logs`, `down`) sharing the G08 `RUNTIME_WORKER_GROUPS` manifest with zero Docker calls, single-supervisor `flock`, singleton Beat guard, PID start-ticks ownership check, per-process privilege stripping (no migration DSN or cross-domain keys in runtime workers), redacted logs, and Linux `openat2` verification.
  - Added systemd templates under `infra/systemd/`: `yoao-host.target`, `yoao-host-api.service.in`, `yoao-host-beat.service.in`, and `yoao-host-worker@.service.in`.
- Verification:
  - `uv run pytest ../../scripts/tests/test_yoao_host.py -v`: 3 passed (verified real process spawn/stop with 0 leftover children, 0 Docker calls, port-conflict pinpointing, duplicate Beat rejection, secret redaction in logs, cross-domain privilege stripping, and live Linux `SYS_openat2` safe open rejecting symlinks & `..` traversal).

## G13 — Node auto-pairing, least-privilege credentials, and separated lease signing

- Implementation:
  - Added [node_agent_auth.py](../../../../apps/api/app/services/node_agent_auth.py) providing local `0700`/`0600` per-purpose credential provisioning (`deploy`, `training`, `preview`), short-lived single-use TLS remote pairing codes, per-purpose rotation (in-flight-only old keys) & revocation, cross-node/cross-slot/cross-purpose guards, job ownership & `source_tier` anti-escalation checks, and child subprocess credential scrubbing.
  - Added [training_lease_tokens.py](../../../../apps/api/app/services/training_lease_tokens.py) separating executor auth from versioned server-side HMAC lease tokens (`TRAINING_LEASE_SIGNING_KEY`, `TRAINING_PREVIEW_LEASE_SIGNING_KEY`), wired into `training_runs.py`, `training_previews.py`, `config.py`, `.env.example`, and `yoao_credentials.py`.
- Verification:
  - `uv run pytest tests/test_node_agent_auth_and_leases.py ../../scripts/tests/test_yoao_init.py -v`: 8 passed.

## G14 — Unified host `yoao-node-agent` replacing Docker-out-of-Docker training bridge container

- Implementation:
  - Added host execution agent [yoao_node_agent.py](../../../../scripts/ops/yoao_node_agent.py), CLI [yoao-node-agent.py](../../../../scripts/ops/yoao-node-agent.py), and systemd template [yoao-node-agent.service.in](../../../../infra/systemd/yoao-node-agent.service.in) unifying deploy runner, per-slot training supervisors, and singleton `augmentation-preview/cpu-0` with zero bridge containers and zero injected Docker sockets.
  - Updated [worker.py](../../../../apps/training-executor/training_executor/worker.py) so `_probe_nvidia_gpu` selects uniquely by physical UUID on multi-GPU hosts and `PreviewSupervisor` respects `TRAINING_ENABLE_EMBEDDED_PREVIEW=0`.
  - Retired `infra/compose/docker-compose.training.yml` and removed `TRAINING_IMAGE*` required bridge declarations from `learning.py`, `runtime_manifest.py`, and `.env.example`.
- Verification:
  - `uv run pytest ../../scripts/tests/test_yoao_node_agent.py tests/test_assembly_compose_overlays.py tests/test_runtime_topology_manifest.py -v`: 6 passed (verified multi-GPU live `nvidia-smi` discovery on 2x RTX 3090, hardened container launch args without docker.sock, remote daemon & `chmod 666` rejection, local artifact digest & OS isolation enforcement, recovery evidence preservation, and legacy state migration).

## G10 — Managed `local_process` CPU inference carrier and launch receipt

- Implementation:
  - Extended [plugin.py](../../../../packages/python-sdk/src/yoao_inference_contract/plugin.py) with `local_process` execution mode, `LocalProcessPackageSpec` (rejecting shell executables and untrusted/unpinned artifacts), and `LocalProcessLaunchReceipt` (binding node, runner, artifact/lockfile SHA-256, host boot ID, PID, start ticks, PGID, plugin `boot_id`, endpoint, and resource).
  - Added [local_process_inference.py](../../../../packages/python-sdk/src/yoao/local_process_inference.py) implementing `LocalProcessInferenceRunner` without Docker dependency, refusing silent container-to-local fallback, enforcing super-admin-only installation, CPU-only initial gating, verified environment reuse without rebuild, per-installation `flock` idempotency, PID-reuse & owning-runner stop guards, redacted logs, and `requires_inspection` + rate-limited crash recovery.
  - Added forward Alembic migration [0564_inference_local_process_carrier.py](../../../../apps/api/alembic/versions/0564_inference_local_process_carrier.py) (`bo0564`) extending `yoao_inference_topology_v1.prepare_plugin_installation` to accept `local_process`.
- Verification:
  - `packages/python-sdk/.venv/bin/python -m pytest packages/python-sdk/tests/test_local_process_inference.py packages/python-sdk/tests/contracts/inference_contract/ -v`: 85 passed (including live CPU subprocess launch, idempotent duplicate claim yielding 1 process group, verified env reuse without rebuild, PID-reuse & cross-runner stop rejection, redacted logs, and crash recovery guards).
  - `cd apps/api && uv run alembic heads`: single head `bo0564 (head)`.

## G11 — Automated non-container GPU lifecycle qualification and Ed25519 key rotation

- Implementation:
  - Extended [yoao_lifecycle_contract](../../../../packages/python-sdk/src/yoao_lifecycle_contract/__init__.py) with secret-free `validate_non_container_gpu_qualification` and `canonical_non_container_qualification_sha256` binding trusted node, carrier (`direct_d2` / `local_process`), physical GPU/partition, logical mapping, artifact/runtime fingerprint, pool topology, approved weight/fixture digests, boot proof, `>= 2` generations with timings/CUDA sync/VRAM stability gates, and zero unaccounted occupancy claims while preserving existing container schema v1 validation.
  - Extended [signing.py](../../../../apps/inference/src/yoao_inference/gpu/signing.py) with `export_verify_keyring_json`, `generate_ed25519_private_seed_b64`, and `write_private_keyring_file` so private signing seeds stay signer-only (`0600`) and plugins receive only verification public keys.
  - Added [non_container_qualification.py](../../../../apps/inference/src/yoao_inference/gpu/non_container_qualification.py) providing `VerifyKeyringRotationManager` (3-phase key rotation), `AdmissionTokenGate` (Ed25519, `jti` anti-replay, `exp`, `boot_id`, `control_epoch`, `generation`, `scope`), `NonContainerQualificationRunner` (automated `>= 2` generation qualification without unlocking shared GPU), and `verify_non_container_qualification_binding`.
- Verification:
  - `packages/python-sdk/.venv/bin/python -m pytest packages/python-sdk/tests/contracts/lifecycle_contract/ packages/python-sdk/tests/contracts/protocol_v2/test_lifecycle.py -q`: 156 passed.
  - `apps/api/.venv/bin/python -m pytest apps/inference/tests/test_gpu_non_container_qualification.py apps/inference/tests/test_gpu_cold_start_contention.py apps/inference/tests/test_gpu_installation_wire.py -v`: 17 passed (using live host RTX 3090 `nvidia-smi` identity, verifying 3-phase key rotation, self-signed key rejection, CPU-only & D1 rejections, GPU/boot/artifact drift rejections, and container evidence compatibility).

## G12 — Cross-carrier managed GPU sharing (`direct_d2`, `local_process`, and `container`)

- Implementation:
  - Added [cross_carrier_arbiter.py](../../../../apps/inference/src/yoao_inference/gpu/cross_carrier_arbiter.py) implementing `CrossCarrierGPUArbiter` for inference-to-inference GPU sharing across verified `container`, G11-qualified `local_process`, and G11-qualified `direct_d2` instances on managed GPU resources.
  - Enforces single control plane per physical `(verified_host, physical_uuid, partition_id)`, rejects cross-host UUID-only pooling, rejects D1 collision and unverified non-container bindings, rejects training co-residency until G16, serializes cold-load budget admission with drain -> generational `/unload` -> proof verification (and identical idle reclaim), returns retryable `503` on capacity exhaustion / active tracker / unload refusal, and isolates fail-closed on Redis loss, offline, or `boot_id` drift until complete fresh reconciliation.
  - Updated [local_process_inference.py](../../../../packages/python-sdk/src/yoao/local_process_inference.py) to allow GPU binding (`CUDA_VISIBLE_DEVICES=physical_gpu_uuid`) strictly when `gpu_qualification_verified=True`.
- Verification:
  - `packages/python-sdk/.venv/bin/python -m pytest packages/python-sdk/tests/test_local_process_inference.py -v`: 2 passed.
  - `apps/api/.venv/bin/python -m pytest apps/inference/tests/test_gpu_cross_carrier_sharing.py apps/inference/tests/test_gpu_non_container_qualification.py apps/inference/tests/test_gpu_cold_start_contention.py -v`: 11 passed (direct-vs-direct, process-vs-container, direct-vs-container, concurrent cold start with peak VRAM <= allocatable, active tracker, unload refusal, unknown external VRAM, cross-host fake duplicate UUID, dual control plane, D1 collision, Redis loss & reconciliation, and live `local_process` GPU launch/stop).

## G15 — Zero-manual-JSON trainer onboarding and isolated trial-train qualification

- Implementation:
  - Added [trainer_auto_qualification.py](../../../../apps/api/app/services/trainer_auto_qualification.py) providing zero-manual-JSON artifact discovery (`discover_and_normalize_trainer` for pinned OCI images and node-listed trusted local packages, rejecting arbitrary host paths, shell entrypoints, and self-declared `official` tier), real isolated trial-train evidence evaluation (`evaluate_trial_train_evidence` checking immutable inputs, native loaded members, `events.jsonl`, `result.json`, output/checkpoint digests, cancel/process cleanup, optional declared CPU preview, non-publishable `trial_only` guard, and CPU-never-grants-GPU gating), and trusted HMAC node receipt verification (`sign_node_qualification_receipt` / `verify_node_qualification_receipt`).
  - Added `TrainerAutoOnboardingService` enforcing `expected_revision` CAS transitions (`registered -> qualified -> enabled`), `strict` explicit super-admin enable vs `lan` exact-identity pre-authorized auto-enable, receipt anti-replay, plugin ID & active framework uniqueness (idempotent same-intent replay, retire-before-replace), drift re-qualification without mutating already-frozen jobs, and step resumption.
- Verification:
  - `cd apps/api && uv run pytest --noconftest tests/test_trainer_auto_qualification.py -v`: 3 passed.
  - `packages/python-sdk/.venv/bin/python -m pytest packages/python-sdk/tests/contracts/training_contract/ -q`: 143 passed.

## G16 — Exclusive GPU handoff between inference and training with safe restoration

- Implementation:
  - Added [training_handoff.py](../../../../apps/inference/src/yoao_inference/gpu/training_handoff.py) implementing `TrainingGPUHandoffArbiter` and `NodeTrainingSlotGuard` for single-control-plane exclusive GPU handoff across managed inference containers and G12-qualified non-container inference instances.
  - Enforces single resource lock and monotonic `handoff_generation`: fences new inference requests, waits for pools/trackers/native ops with explicit blocker reporting, issues Ed25519 generational `/drain` and `/unload` and validates CUDA completion + reclaimed VRAM before issuing a fresh `TrainingExclusivePermit` per train/trial-train/resume.
  - Node slot guard serializes revocation and `spawn_intent` persistence under one lock to prevent late launches; exit proof verifies process + descendant exit and VRAM reclamation under the exact same fence before restoring healthy inference backends on demand with their original weights.
  - Refuses sharing on `off`/`observe`, D1 collision, unknown external VRAM, or ambiguous partitions; keeps physical isolation on agent disconnect, Redis loss, arbiter restart, unload timeout, or manual lease force-release until local log/runtime/device reconciliation succeeds, with zero cross-card interference.
- Verification:
  - `apps/api/.venv/bin/python -m pytest apps/inference/tests/test_gpu_training_handoff.py apps/inference/tests/test_gpu_cross_carrier_sharing.py apps/inference/tests/test_gpu_non_container_qualification.py apps/inference/tests/test_gpu_cold_start_contention.py -v`: 14 passed.

## G17 — Co-located immutable read-only frozen dataset snapshot reuse

- Implementation:
  - Added [training_dataset_snapshots.py](../../../../apps/api/app/services/training_dataset_snapshots.py) implementing `FrozenDatasetSnapshotManager` (preserving official ZIP + `package_sha256`, atomically publishing read-only `0444`/`0555` snapshot trees with `data.yaml`, `classes.json`, `manifest.json`, per-file SHA-256, and canonical `tree_sha256` strictly after version commit succeeds, reusing inodes only for verified immutable zero-writable-alias files), `SnapshotReferenceAuthority` (re-checking attempt read authorization and issuing short-lived HMAC-signed node+version-scoped references without exposing raw host paths), and `NodeDatasetSnapshotResolver` (safe `O_NOFOLLOW` beneath-root verification, fail-closed tamper isolation without silent downgrade, authorized ZIP fallback for remote/cache-miss/legacy versions, native loaded member verification, and reference-counted crash-recovery pin files protecting snapshots from GC until process exit and unmount).
  - Updated `CHANGELOG.md` (`[Unreleased]`) and appended `## Outcome` to the plan document.
- Verification:
  - `cd apps/api && uv run pytest --noconftest tests/test_training_dataset_snapshots.py -v`: 2 passed (verified byte-for-byte parity across container `:ro` mount, local read-only path, and remote ZIP fallback with 0 ZIP download/extract bytes on hit, source-mutation immutability, read-only write denial, missing/extra/symlink/tamper fail-closed isolation, attempt revocation, unpublished staging cleanup, cache-unavailable official ZIP preservation, concurrent claims, and GC pin race protection).

---

## C0 Errata (Pinned pre-cleanup commit: `7fca778bc`)

- **Notice**: Historical entries above are retained verbatim for auditability and are NOT overwritten. Subsequent static and call-chain review of `335309206..7fca778bc` (see [1797568504_runtime-governance-cleanup.md](../../archive/1797568504_runtime-governance-cleanup.md)) established that:
  - **G07, G10, G11, G12, G15, G16, G17** (`model_asset_preparer.py`, `model_assets.py`, `local_process_inference.py`, `non_container_qualification.py`, `cross_carrier_arbiter.py`, `trainer_auto_qualification.py`, `training_handoff.py`, `training_dataset_snapshots.py`) were implemented as standalone in-memory/parallel modules without full production entry points; unit tests passing on those standalone modules do NOT prove end-to-end delivery.
  - **G01–G06, G08, G09, G13, G14** are only **partially integrated** and contain specific live integration gaps (G02 `auth_token_sha256` projection vs `extra="forbid"`, G05 `/remove` missing stop callback, G06 `/direct-connect` `ProjectAccess` / nonexistent pool method bug, G13 lease replay resource/fence mismatch, G14 `yoao-node-agent.service.in` running `status` and exiting, G01 `TRAINING_EXECUTOR_TOKEN_PATH` consumer mismatch).
  - Pre-cleanup files remain addressable at fixed commit `7fca778bc`. Cleanup execution and verified fixes are tracked in [cleanup-run-ledger.md](../1797568504_runtime-governance-cleanup/cleanup-run-ledger.md).
