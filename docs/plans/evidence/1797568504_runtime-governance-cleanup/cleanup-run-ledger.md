# Runtime Governance Cleanup Run Ledger (`1797568504_runtime-governance-cleanup`)

Reviewed branch: `deploy/deploy-opt`
Baseline range: `335309206..7fca778bc`

## C0 — Correct delivery status and audit actual usage

- **Baseline recomputation (`git diff --numstat 335309206..7fca778bc`)**:
  - Handwritten source: 59 files, `+11,542 / -97` (net `+11,445`)
  - Tests: 18 files, `+5,853 / -0` (net `+5,853`)
  - Generated artifacts (`apps/api/openapi.snapshot.json`, `packages/python-sdk/src/yoao/_operation_catalog.generated.json`): 2 files, `+1,209 / -168` (net `+1,041`)
  - Migrations, grants, deploy configs & docs: 21 files, `+1,298 / -51` (net `+1,247`)
  - **Total**: 100 files, `+19,902 / -316` (net `+19,586`) — matches plan table exactly.

- **External / non-Git entry check**:
  - Branch `deploy/deploy-opt` has no remote tracking branch and has never been pushed (`git branch -vv`).
  - Checked `pyproject.toml`, `apps/*/pyproject.toml`, `packages/*/pyproject.toml`, `third-party/Plugin-SDK`, `third-party/YOAO-Plugins`, `third-party/YOAO-Docs`: **0 references** to `yoao_protocol_v2.model_assets`, `model_asset_preparer`, `local_process_inference`, `non_container_qualification`, `cross_carrier_arbiter`, `training_handoff`, `trainer_auto_qualification`, `training_dataset_snapshots`, `plugin_removal_orchestrator`, `project_direct_inference`, or `node_agent_auth`.
  - No wheels or PyPI packages have been published from `deploy/deploy-opt`.

- **Per-G static audit (entry, real callers, persisted state, status)**:
  - **G01** (`738dbc276`): **Partially integrated** — CLI entry `scripts/ops/yoao-init.py`, `config.py`, `docker-compose*.yml`; bug: writes `TRAINING_EXECUTOR_TOKEN_PATH` instead of `TRAINING_EXECUTOR_TOKEN_FILE` (fixed in C5).
  - **G02** (`a2ddbe692`): **Partially integrated** — `bo0562` migration + `plugin_credential_crypto.py` + transport decryption; bug: `auth_token_sha256` returned into `installation` payload conflicts with `extra="forbid"` public model & 500-char column length check needed (fixed in C3).
  - **G03** (`d52e01876`): **Partially integrated** — `PLUGIN_SECURITY_PROFILE`, `host_guard.py`, `PluginSecuritySettingsSection.tsx`; unwired `EgressPolicyContext` helpers must not claim enforcement without dialer wiring (cleaned in C4).
  - **G04** (`000459fd2`): **Partially integrated** — `/direct/precheck`, `plugin_precheck_token.py`, `DirectInferenceConnectModal.tsx`; duplicate HTTP probe flow in `plugin_installation_observation.py` and duplicate drift helper (unified in C4).
  - **G05** (`a1e807b26`): **Partially integrated** — `/remove` route wired to `plugin_removal_orchestrator.py` without real stop callback; withdrawn in C2.
  - **G06** (`233de3aad`): **Partially integrated** — `bo0563` migration + `/direct-connect` route calling `ProjectAccess.id`, super-admin settings snapshot, and nonexistent `set_project_pool_enablement`; withdrawn in C2.
  - **G07** (`6f14faf9b`): **Not delivered in main path** — `model_assets.py` & `model_asset_preparer.py` have 0 production callers; removed in C1.
  - **G08** (`c9fa48457`): **Partially integrated** — `docker-compose.compact.yml` + `runtime_manifest.py`; deduplicated in C7.
  - **G09** (`537793c1b`): **Partially integrated** — `yoao-host.py` has real CLI/process launcher, but `infra/systemd/yoao-host-worker@.service.in` duplicates queue mapping inaccurately and `migrate` overstates grants; fixed in C7.
  - **G10** (`6d1381746`): **Not delivered in main path** — `local_process_inference.py` has 0 production callers (`bo0564` retained; write contract narrowed in C1).
  - **G11** (`837e588aa`): **Not delivered in main path** — `non_container_qualification.py` has no real backend adapter; removed in C1.
  - **G12** (`7ccedde27`): **Not delivered in main path** — `cross_carrier_arbiter.py` has 0 production callers; removed in C1.
  - **G13** (`4d5e43cda`): **Partially integrated** — `training_lease_tokens.py` wired into `training_runs.py` & `training_previews.py` with resource/fence replay bug; `node_agent_auth.py` in-memory pairing unused (fixed/trimmed in C5).
  - **G14** (`4d64c816b`): **Partially integrated** — `docker-compose.training.yml` deleted, `training_executor/worker.py` UUID probe & preview toggle updated, but `yoao-node-agent.service.in` runs `status` and exits; fixed in C6.
  - **G15** (`5ec19ef29`): **Not delivered in main path** — `trainer_auto_qualification.py` has 0 production callers; removed in C1.
  - **G16** (`79ac06187`): **Not delivered in main path** — `training_handoff.py` has 0 real callers; removed in C1.
  - **G17** (`7fca778bc`): **Not delivered in main path** — `training_dataset_snapshots.py` has 0 production callers; removed in C1.

- **Live environment read-only inventory**:
  - **Status: Unknown (未知)** — No shared/production PostgreSQL cluster, deployed hosts, or remote nodes were queried from this local worktree. Conservatively treated as potentially migrated/used where schema history applies (all forward migrations `bo0562`–`bo0564` preserved verbatim).

- **Changes applied in C0**:
  - Updated [1797559153_runtime-and-plugin-governance.md](../../archive/1797559153_runtime-and-plugin-governance.md): unchecked unverified items, marked partial vs undelivered status per G01–G17, updated status & Outcome.
  - Withdrew overstated `[Unreleased]` block from [CHANGELOG.md](../../../../CHANGELOG.md).
  - Appended C0 errata referencing `7fca778bc` to [run-ledger.md](../1797559153_runtime-and-plugin-governance/run-ledger.md).

## C1 — Delete parallel unwired implementations without removing existing safeguards

- **Removed unwired production modules (8 files)**:
  - `apps/inference/src/yoao_inference/gpu/training_handoff.py`
  - `apps/inference/src/yoao_inference/gpu/cross_carrier_arbiter.py`
  - `apps/inference/src/yoao_inference/gpu/non_container_qualification.py`
  - `apps/api/app/services/trainer_auto_qualification.py`
  - `apps/api/app/services/training_dataset_snapshots.py`
  - `packages/python-sdk/src/yoao/local_process_inference.py`
  - `packages/python-sdk/src/yoao_protocol_v2/model_asset_preparer.py`
  - `packages/python-sdk/src/yoao_protocol_v2/model_assets.py` (0 callers confirmed in C0 across this repo, `pyproject.toml`, and `third-party/*`)
- **Surgically trimmed shared contract/helper additions (4 files)**:
  - `apps/inference/src/yoao_inference/gpu/signing.py`: removed G11-only key-rotation export helpers; preserved existing `GPUAdmissionTokenSigner`.
  - `packages/python-sdk/src/yoao_lifecycle_contract/__init__.py`: removed G11-only non-container qualification validator; preserved container `validate_managed_lifecycle_evidence`.
  - `packages/python-sdk/src/yoao_inference_contract/plugin_assets.py`: removed G07-only mode/receipt helpers; preserved existing asset approval checks.
  - `packages/python-sdk/src/yoao_inference_contract/plugin.py`: removed G10-only `LocalProcessPackageSpec` / `LocalProcessLaunchReceipt` and narrowed `INFERENCE_EXECUTION_MODES` / `InferenceExecutionMode` back to `("container", "direct")` (stopping new unsupported inference `local_process` writes while preserving `bo0564` migration verbatim).
- **Removed self-referential test files (7 files, not counted toward source net reduction)**:
  - `test_gpu_training_handoff.py`, `test_gpu_cross_carrier_sharing.py`, `test_gpu_non_container_qualification.py`, `test_trainer_auto_qualification.py`, `test_training_dataset_snapshots.py`, `test_local_process_inference.py`, `test_model_assets.py`.
- **Delta vs C0 (`cbf7b8878`)**:
  - Handwritten source: 12 files, `+3 / -5,137` (**net `-5,134`**)
  - Tests: 7 files, `+0 / -3,249` (net `-3,249`)
- **Verification**:
  - `packages/python-sdk/.venv/bin/python -m pytest packages/python-sdk/tests/contracts/ packages/python-sdk/tests/test_openapi_contract.py -q`: 470 passed.
  - `apps/api/.venv/bin/python -m pytest apps/inference/tests/test_gpu_cold_start_contention.py apps/inference/tests/test_gpu_installation_wire.py apps/inference/tests/test_plugin_control_admission.py apps/inference/tests/test_plugin_registry_guards.py -q`: 31 passed.
  - `cd apps/api && uv run alembic heads`: `bo0564 (head)`.
  - Live cluster / installed wheel run: not executed in this local worktree (remains unchecked in plan).

## C2 — Withdraw unfinished removal and project self-connect endpoints

- **Removed unfinished G05/G06 surfaces (while preserving `0563` & `m2b-runtime-grants.sql` database history)**:
  - Deleted `apps/api/app/services/plugin_removal_orchestrator.py`, `apps/api/app/services/project_direct_inference.py`, `apps/api/tests/test_plugin_removal_orchestrator.py`, and `apps/api/tests/test_project_direct_inference.py`.
  - Removed `/installations/{installation_id}/remove` & `/remove/{operation_id}` from `admin_plugin_installations.py`, `adminInferencePlugins.ts`, `packages/python-sdk/src/yoao/plugins.py`, and `api-coverage.toml`.
  - Removed `/projects/{project_id}/ml-backends/direct-connect` from `ml_backends.py`, `set_plugin_scope_project` from `inference_topology_data.py`, `direct_connect` from `packages/python-sdk/src/yoao/project_ml.py`, and `api-coverage.toml`.
  - Removed `ALLOW_PROJECT_ADMIN_DIRECT_INFERENCE` / `allow_project_admin_direct_inference` from `.env.example`, `config.py`, `system_settings.py`, `plugin_egress_settings.py`, `pluginSettings.ts`, and `PluginSecuritySettingsSection.tsx`.
  - Regenerated `apps/api/openapi.snapshot.json`, `packages/python-sdk/src/yoao/_operation_catalog.generated.json`, and `apps/web/src/api/generated/*`.
- **Delta vs C1 (`a19daa483`)**:
  - Handwritten source: 14 files, `+0 / -1,133` (**net `-1,133`**; cumulative C1+C2 handwritten net: **`-6,267`**)
  - Tests: 3 files, `+0 / -505`
  - Generated artifacts: 2 files, `+1 / -758`
  - Config (`.env.example`): 1 file, `+0 / -2`
- **Verification**:
  - `packages/python-sdk/.venv/bin/python -m pytest packages/python-sdk/tests/test_openapi_contract.py -q`: 15 passed.
  - `apps/api`: `uv run pytest --noconftest tests/test_inference_egress_governance.py -q`: 19 passed.
  - `pnpm --filter web exec vitest run src/pages/PluginMarket/PluginMarketPage.test.tsx`: 31 passed.
  - `pnpm --filter web typecheck` and `pnpm --filter web lint:css-tokens`: passed.
  - Live multi-role browser/runner walkthrough: not executed in this local worktree (remains unchecked in plan).

## C3 — Fix plugin installation read/write boundary, widen `auth_token`, and wire restricted backfill CLI

- **Implementation**:
  - Added forward Alembic migration [0565_fix_plugin_installation_projection_and_token_len.py](../../../../apps/api/alembic/versions/0565_fix_plugin_installation_projection_and_token_len.py) (`bo0565`, `down_revision="bo0564"`) and [0565_fix_plugin_installation_projection_and_token_len.sql](../../../../apps/api/alembic/sql/0565_fix_plugin_installation_projection_and_token_len.sql):
    - Widens `public.ml_backend_registry.auth_token` from `VARCHAR(500)` to `TEXT` (matching [ml_backend_registry.py](../../../../apps/api/app/db/models/ml_backend_registry.py)) so encrypted 500-char legacy tokens (>750 chars `enc:v1:...`) never truncate.
    - Moves internal `auth_token_sha256` out of `extra_params->'plugin'` into sibling key `extra_params->'plugin_auth_token_sha256'` across `prepare_plugin_installation` (also enforcing `exec_mode IN ('container','direct')`), `rotate_plugin_auth_token`, `plugin_installation`, `plugin_installations`, and `command_plugin_installation` retire expression, keeping `PluginInstallationRecord` `extra="forbid"` strict.
  - Updated [plugin_credential_migration.py](../../../../apps/inference/src/yoao_inference/plugin_credential_migration.py) to require revision-conditional CAS (`auth_revision`) and readback decryption verification (`safe_to_retire_old_key`) before retiring old keys, wired to restricted ops entrypoint `scripts/ops/yoao-init.py migrate-inference-credentials`.
- **Verification**:
  - `cd apps/api && uv run alembic heads`: `bo0565 (head)`.
  - `uv run pytest --noconftest tests/test_inference_plugin_credential_encryption.py ../../scripts/tests/test_yoao_init.py -v`: 11 passed (including `extra="forbid"` rejection of leaked `auth_token_sha256`, 500-char encrypted token length vs `Text` column, revision CAS conflict, and readback verification).
  - Isolated PostgreSQL live upgrade & restricted-account run: not executed in this local worktree (remains unchecked in plan).

## C4 — Unify precheck and registration probe rules, remove unwired egress/drift duplicates

- **Implementation**:
  - Replaced hand-rolled `httpx` client in `precheck_direct_plugin_endpoint` ([plugin_installation_observation.py](../../../../apps/api/app/services/plugin_installation_observation.py)) with the real `BackendTransport` (`health_meta(gpu_health_challenge=challenge)` + `setup()`), unifying health challenge header/query/echo, `ready` check, pinned IP, and redirect rejection with real registration.
  - Added shared `compute_observed_direct_capability_digest` so BOTH precheck and `register_direct_plugin` ([admin_plugin_installations.py](../../../../apps/api/app/api/v1/admin_plugin_installations.py)) hash the **full observed** endpoint capabilities before validating the user-approved subset (fixing false `409 plugin_precheck_drift` when an admin unchecks optional compatibility or evaluation).
  - Removed unwired `classify_plugin_capability_change` from [plugin_precheck_token.py](../../../../apps/api/app/services/plugin_precheck_token.py), unwired `build_inference_egress_policy` from [plugin_egress_settings.py](../../../../apps/api/app/services/plugin_egress_settings.py), and unwired `ScopedEgressTarget`/`EgressPolicyContext`/`parse_scoped_egress_target`/`authorize_inference_egress` from [host_guard.py](../../../../apps/inference/src/yoao_inference/host_guard.py) while retaining real `_hard_blocked` rules and IP pinning.
- **Verification**:
  - `apps/api`: `uv run pytest --noconftest tests/test_inference_egress_governance.py tests/test_plugin_precheck_and_drift.py -v`: 14 passed (live loopback HTTP mock server proving challenge header+query echo, subset approval matching full-observation digest, missing challenge echo rejection, hard-blocked addresses, mixed DNS, and live 302 redirect refusal).
  - `apps/inference`: `pytest tests/test_backend_transport.py -q`: 6 passed.
  - `pnpm --filter web exec vitest run src/pages/PluginMarket/PluginMarketPage.test.tsx`: 31 passed.
  - Live browser walkthrough in `DirectInferenceConnectModal.tsx`: not executed in this local worktree (remains unchecked in plan).

## C5 — Align initialized credentials with consumers, fix training/preview lease replay & SQL fence binding, remove unwired pairing mock

- **Implementation**:
  - Unified `TRAINING_EXECUTOR_TOKEN_FILE` across [yoao_credentials.py](../../../../scripts/ops/yoao_credentials.py), `.env.example`, and [config.py](../../../../apps/api/app/config.py) (`resolve_optional_secret` mutual exclusion matching `training_executor/worker.py`), removing unconsumed `TRAINING_EXECUTOR_TOKEN_PATH`; kept `TRAINING_LEASE_SIGNING_KEY` and `TRAINING_PREVIEW_LEASE_SIGNING_KEY` server-side only.
  - Fixed [training_runs.py](../../../../apps/api/app/services/training_runs.py), [training_previews.py](../../../../apps/api/app/services/training_previews.py), and [training_lease_tokens.py](../../../../apps/api/app/services/training_lease_tokens.py) so initial claim and replay compute tokens using the exact same `resource_id` and SQL `lease_fence_epoch` (`int(lease.fence_epoch or 0) + 1` on initial claim, persisted `lease_fence_epoch` on replay), supporting rotated key versions (`candidate_versioned_lease_tokens`) and legacy in-flight fallback.
  - Deleted unwired in-memory pairing/auth mock `apps/api/app/services/node_agent_auth.py` (-358 lines) and tightened `scrubbed_local_env` directly at the real subprocess launch boundary in [plugin_runner.py](../../../../apps/training-executor/training_executor/plugin_runner.py).
- **Verification**:
  - `apps/api`: `uv run pytest --noconftest tests/test_node_agent_auth_and_leases.py ../../scripts/tests/test_yoao_init.py -v`: 8 passed.
  - `apps/training-executor`: `uv run --with pytest pytest -q`: 3 passed.
  - Isolated API + live PostgreSQL + executor claim/replay/rotation run: not executed in this local worktree (remains unchecked in plan).

## C6 — Restore host training via packaged `training_executor.worker`, drop fake `yoao-node-agent`

- **Implementation**:
  - Removed non-persistent `infra/systemd/yoao-node-agent.service.in`, `scripts/ops/yoao-node-agent.py`, `scripts/ops/yoao_node_agent.py` (-498 source lines), `scripts/tests/test_yoao_node_agent.py`, and unconsumed `TRAINING_SUPERVISOR_MODE` from `.env.example`.
  - Added real per-slot host systemd template [yoao-training-executor@.service.in](../../../../infra/systemd/yoao-training-executor@.service.in) launching `python -m training_executor.worker` with `TRAINING_ENABLE_EMBEDDED_PREVIEW=0` by default (explicitly set to `1` on the single designated preview slot), preserving existing `bootstrap-remote-deployer.sh` and `plugin-deployer-runner.py`.
  - Moved remote `DOCKER_HOST` rejection (`tcp://`, `ssh://`, `http://`, `https://`) directly into `resolve_container_runtime` in [plugin_runner.py](../../../../apps/training-executor/training_executor/plugin_runner.py) while retaining `_probe_nvidia_gpu` physical UUID selection in `worker.py` and `TRAINING_ENABLE_EMBEDDED_PREVIEW`.
- **Verification**:
  - `uv run --directory apps/training-executor --with pytest pytest -v`: 6 passed (`test_assignment_state.py`, `test_preview_worker_recovery.py`, `test_host_supervisor_guards.py`).
  - Live host container/local training & dual-slot GPU run: not executed in this local worktree (remains unchecked in plan).

## C7 — Deduplicate host startup config, fix systemd worker queue dispatch, and remove duplicate stack inventory

- **Implementation**:
  - Removed hand-written duplicate `STACK_INVENTORIES` / `StackInventorySpec` from [runtime_manifest.py](../../../../apps/api/app/assembly/runtime_manifest.py) (-82 lines); stack composition and queue coverage are verified directly against real `docker compose config --format json` and `queue_routes.json`.
  - Updated [yoao-host-worker@.service.in](../../../../infra/systemd/yoao-host-worker@.service.in) to invoke `yoao-host.py --env-file @ENV_FILE@ run-worker %i` (eliminating the broken `-Q %i` mapping where `cpu`/`gpu-control`/`jobs-recovery` did not match `ml.cpu`/`gpu.control`/`jobs.recovery`), using the single authoritative queue & scoped-env definition in `yoao_host.py`.
  - Updated [yoao-host.py](../../../../scripts/ops/yoao-host.py) `migrate` to report `alembic_only: true` and `grants_applied: false` explicitly, and updated [yoao_host.py](../../../../scripts/ops/yoao_host.py) `check` so an unstarted web build / reverse proxy binary is never reported as a running ready gateway.
- **Verification**:
  - `apps/api`: `uv run pytest --noconftest tests/test_runtime_topology_manifest.py tests/test_assembly_compose_overlays.py ../../scripts/tests/test_compose_mail.py ../../scripts/tests/test_yoao_host.py -v`: 23 passed (including live `docker compose config` verification for `dev=13`, `prod=14`, `lan-prod=13`, `+ compact`, systemd template queue verification for `ml.cpu`/`gpu.control`/`jobs.recovery`, and `migrate --dry-run` `grants_applied=false`).
  - Live isolated Compose/bare-metal benchmark & 3-round p95 comparison: not executed in this local worktree (remains unchecked in plan).

## Cumulative Cleanup Reduction Report (`7fca778bc` -> C7)

| Category                                    |  Files |      Added |     Deleted |         Net |
| ------------------------------------------- | -----: | ---------: | ----------: | ----------: |
| Handwritten source                          |     43 |       +563 |      -7,675 |  **-7,112** |
| Tests (not credited toward source gate)     |     17 |       +683 |      -4,593 |      -3,910 |
| Generated artifacts (OpenAPI + SDK catalog) |      2 |         +1 |        -758 |        -757 |
| Migrations, grants, deploy configs & docs   |     11 |       +763 |        -197 |        +566 |
| **Total (`7fca778bc` -> C7)**               | **73** | **+2,010** | **-13,223** | **-11,213** |

Net delta vs `dev` (`335309206` -> C7): Handwritten source `+4,333` across wired G01–G04/G08/G09/G13/G14 fixes (down from `+11,445` before cleanup, a 62.1% reduction in handwritten additions). Note: C7 final commit `dcf61a819` added 32 lines in ledger updates, putting `7fca778bc..dcf61a819` total at `-11,181` (vs `-11,213` recorded before committing the ledger).

## Post-Review P0/P1 Remediation & Real PostgreSQL / Process Qualification (`dcf61a819` -> `6288c723d`)

Four focused remediation batches addressed every P0, P1, and delivery-boundary issue found during review of `7fca778bc..dcf61a819`:

1. **Batch 1 — Database & Credentials (`c2ce43429`, `6288c723d`)**:
   - Fixed `bo0565` ([0565_fix_plugin_installation_projection_and_token_len.py](../../../../apps/api/alembic/versions/0565_fix_plugin_installation_projection_and_token_len.py)) to capture, drop, and atomically recreate all `auth_token`-dependent triggers (`trg_lock_gpu_registry_resource_membership`, `trg_sync_gpu_backend_membership_update`) around `ALTER TABLE public.ml_backend_registry ALTER COLUMN auth_token TYPE text`, reject legacy `local_process` inference rows before narrowing, and revoke `PUBLIC EXECUTE` on `yoao_inference_topology_v1.rotate_plugin_auth_token` and `set_plugin_scope_project`.
   - Fixed `scripts/ops/yoao-init.py migrate-inference-credentials` to use `asyncpg` (`create_async_engine` + `run_sync`), remove manual `auth_revision = auth_revision + 1` (respecting `trg_rotate_ml_backend_authentication`), and scan all plugin rows via `count_unmigrated_plugin_rows` before setting `safe_to_retire_old_key = True`.
2. **Batch 2 — Training & Preview Main Chain (`0010e8164`)**:
   - Added forward migration `bo0566` ([0566_training_lease_fence_epoch_projections.py](../../../../apps/api/alembic/versions/0566_training_lease_fence_epoch_projections.py)) projecting `lease_fence_epoch` on `yoao_learning_v1._training_attempt_facts` / `_training_preview_facts` and `fence_epoch` on `training_gpu_lease`, `training_lock_gpu_lease`, `training_cpu_lease`, and `training_lock_cpu_lease` while preserving exact view/function owners and ACL grants.
   - Added `lease_fence_epoch` to `AttemptFacts` and `fence_epoch` to `GpuLeaseFacts` in [training_run_data.py](../../../../apps/api/app/services/training_run_data.py); replaced `SimpleNamespace` DB mocks in [test_node_agent_auth_and_leases.py](../../../../apps/api/tests/test_node_agent_auth_and_leases.py) with real PostgreSQL claim/replay/heartbeat/rotation tests.
   - Added two-phase `versioned_hmac` rotation (`stage` prepends `vN:<new>` preserving old keys; `finalize` retires old versions) for `training_lease_signing_key` and `training_preview_lease_signing_key` in [yoao_credentials.py](../../../../scripts/ops/yoao_credentials.py).
3. **Batch 3 — Host Deployment (`c5fa00adb`)**:
   - Added `resolve_worker_service_name` in [yoao_host.py](../../../../scripts/ops/yoao_host.py) so all 8 `infra/systemd/yoao-host.target` worker instances (`default`, `maintenance`, `gpu`, `cpu`, `export`, `image-pyramid`, `gpu-control`, `jobs-recovery`) resolve to `RUNTIME_WORKER_GROUPS`.
   - Resolved `secrets_dir` to canonical absolute paths in [yoao_credentials.py](../../../../scripts/ops/yoao_credentials.py) so `*_FILE` paths work from any service working directory.
   - Scoped default [worker.py](../../../../apps/training-executor/training_executor/worker.py) state directories per slot (`TRAINING_STATE_ROOT/<slot>`), added exclusive `fcntl.flock` + `executor.json` resource ownership checks, and set `TRAINING_STATE_DIR=@STATE_ROOT@/%i` in [yoao-training-executor@.service.in](../../../../infra/systemd/yoao-training-executor@.service.in).
   - Added `YOAO_DISABLE_DOTENV=1` support in [config.py](../../../../apps/api/app/config.py), set it in `build_service_env` and systemd templates (`yoao-host-api`, `yoao-host-beat`, `yoao-host-worker@`), preventing `.env` disk reload from re-introducing stripped secrets.
4. **Batch 4 — Direct Inference Security & Delivery Boundaries (`c08109958`)**:
   - Passed direct plugin metadata (`extra_params={"plugin": {"execution_mode": "direct", "manifest": {"execution_mode": "direct"}}}`) in `precheck_direct_plugin_endpoint` ([plugin_installation_observation.py](../../../../apps/api/app/services/plugin_installation_observation.py)) so `BackendTransport` enforces private/loopback allowlists and propagates `InferenceHostDenied` instead of swallowing it.
   - Clarified `PLUGIN_SECURITY_PROFILE` in `.env.example` and [PluginSecuritySettingsSection.tsx](../../../../apps/web/src/pages/Settings/PluginSecuritySettingsSection.tsx) as a read-only deployment profile label.

### Real PostgreSQL 16 & Live Process Verification Evidence

Executed against a disposable `postgres:16-alpine` container (`yoao-cleanup-verify-pg`, retired via `docker rm -f` immediately after verification):

- `scripts/validate_migrations.py --json` (`bo0566`): **PASSED** all 3 phases (`fresh: base->bo0566`, `forward: base->0173->0174->bo0566`, `snapshot_repair: bo0540->bo0541`, 0 leftover DBs).
- Upgrade path `bo0564 -> bo0565 -> bo0566` on real PG16: `ml_backend_registry.auth_token` widened to `text` with all 7 triggers intact (`tgenabled='O'`); `yoao-init.py migrate-inference-credentials` succeeded across 2-row batched backfill & key rotation (`auth_revision` auto-incremented by DB trigger, 363-char ciphertext stored, `safe_to_retire_old_key` stayed `False` while `remaining_unmigrated=1` and turned `True` at `remaining_unmigrated=0`).
- Real PG16 API suites:
  - `test_training_runs.py` (16/16), `test_training_previews.py` (20/20), `test_ism_training_execution_fence.py` (2/2), `test_node_agent_auth_and_leases.py` (4/4) — **42 passed**.
  - `test_plugins_marketplace.py` + `test_plugin_deployments.py` — **48 passed**.
  - `test_inference_plugin_credential_encryption.py` (7/7), `test_plugin_precheck_and_drift.py` (2/2, including live loopback server receiving 0 hits when `loopback_host_allowlist=[]`), `test_inference_egress_governance.py` (12/12) — **21 passed**.
- Real host & executor process suites:
  - `scripts/tests/test_yoao_host.py` + `test_yoao_init.py` — **11 passed** (including real `yoao-host.py run-worker cpu` Celery startup subscribing to `ml.cpu` without `--dry-run`, and real child `app.config.Settings()` proving `YOAO_DISABLE_DOTENV=1` blocks `.env` secret reload).
  - `apps/training-executor/tests/` — **7 passed** (including multi-slot isolated state dirs, live `flock` rejection, and cross-resource state reuse rejection).
  - `scripts/tests/test_alembic_migration_policy.py` + `apps/inference/tests/` + `packages/python-sdk/tests/contracts/` + `packages/python-sdk/tests/test_openapi_contract.py` — **753 passed**.
  - `pnpm --filter web typecheck`, `lint:css-tokens`, and full Vitest suite — **459 test files / 3,413 tests passed**.
- Remaining non-local checks not run here: `test_gpu_plugin_admission_native.py` (requires multi-role module-data fixture URLs + live Redis), real GPU hardware / browser E2E, and remote CI.

### Reconciled Diff Metrics (prior to this ledger commit, `git diff --numstat`)

| Range                                    |     Handwritten Source |                  Tests |           Generated | Migrations/Configs/Docs |                   Total |
| ---------------------------------------- | ---------------------: | ---------------------: | ------------------: | ----------------------: | ----------------------: |
| `335309206..6288c723d` (vs `dev`)        | 44 files, net `+4,621` | 10 files, net `+2,354` | 2 files, net `+284` |  25 files, net `+2,216` |  81 files, net `+9,475` |
| `7fca778bc..6288c723d` (cleanup + fixes) | 45 files, net `-6,824` | 19 files, net `-3,499` | 2 files, net `-757` |    14 files, net `+969` | 80 files, net `-10,111` |
