# 插件体系减法与市场体验统一 — 执行台账

- Plan: [1797924354_plugin-simplification-and-marketplace-unification.md](../../1797924354_plugin-simplification-and-marketplace-unification.md)
- Main repo base: `41d31bf62` (`ui/plugin-opt`, migration head `bo0574`)
- Sibling repo bases:
  - `third-party/Plugin-SDK`: `main` `534abb5` (working branch `feat/format-adapter-sdk` was at `5217b26` for superseded HTTP scaffold; W1a replaces with `yoao-format-adapter/stdio-v1`)
  - `third-party/YOAO-Plugins`: `main` `6a402c1` (working branch `feat/labelme-token-file` was at `d6b8b19` for superseded HTTP server; W1a replaces with `yoao-format-adapter/stdio-v1`)
  - `third-party/YOAO-Docs`: `main` `f2ef2a0`

## Runs

### W1a — 格式插件只用 stdio

#### Pre-change Baseline (`41d31bf62`, head `bo0574`, HTTP v2 path)

Recorded from the same checkout & isolated worktree baseline (`PR-04a` / `PR-04b` verified runs on `yoao_wt_0afce056643c7cb2_dev` & `yoao_wt_0afce056643c7cb2_test`):

- **Activation / Connect flow (`super_admin`, `/plugins`)**:
  - Required launching a separate long-running HTTP daemon (`node src/server.mjs` or `docker run -p 127.0.0.1:8092:8092`) holding an open listening port (`127.0.0.1:18092` / `:8092`) and staying resident while idle (`idle_processes = 1`, `listening_ports = 1`).
  - Required clicking「连接已有服务」→ pasting URL → clicking inspect → clicking connect (≥ 3 clicks + 1 URL text input + manual service startup; token mode additionally required `FORMAT_ADAPTER_ENCRYPTION_KEY` and Bearer token input, plus 3 `format_adapter_*` allowlist keys in system settings).
- **50-image Import (`lan-labelme-live`, HTTP v2, Celery worker)**:
  - `annotations_committed = 50 / 50`, `preflight_http_calls = 1`, `worker_http_calls = 1` (2 HTTP requests total; payload capped at 16 MiB base64 JSON request / 32 MiB JSON response — payloads > 32 MiB rejected by `MAX_IMPORT_PAYLOAD_BYTES` / `MAX_EXPORT_RESPONSE_BYTES`).
- **Export (`lan-labelme-live`, HTTP v2, Celery worker)**:
  - `export_http_calls = 1`, response capped at 32 MiB single JSON blob.
- **Residual state**: 1 idle external HTTP adapter process + 1 listening TCP port remained open after jobs finished.

#### Candidate Evidence (W1a `yoao-format-adapter/stdio-v1`)

- **Cross-repo commits**:
  - `third-party/Plugin-SDK` (`feat/format-adapter-stdio`): `b920794` (`yoao-format-adapter/stdio-v1` JS/Python manifest parity, `run_stdio_adapter`, `yoao-plugin init --type format_adapter`, `yoao-plugin format check <dir>`, HTTP server scaffold removed).
  - `third-party/YOAO-Plugins` (`feat/format-adapter-stdio`): `fc4ec38` (`labelme-json` v3.0.0 streaming zero-dep stdio converter, Dockerfile & HTTP server deleted, catalog validated 16/16).
  - `third-party/YOAO-Docs` (`feat/format-adapter-stdio`): `3f680ea` (17 docs/scripts migrated to `stdio-v1`, all 9 docs checks exit 0).
  - Main repo (`ui/plugin-opt`, migration head `bo0575`): `0575_format_adapter_stdio_only` (`down_revision = "bo0574"`), immutable artifact store, `stdio_runner` (`unshare -Urn` / `bwrap` / host Deployer Runner ephemeral container, fail-closed 503), `StdioFormatAdapter`, `FormatAdapterInstallModal`, HTTP v1/v2 + `RemoteFormatAdapter` + `FormatAdapterConnectModal` + 3 format allowlists + `FORMAT_ADAPTER_ENCRYPTION_KEY` deleted.

- **Unit & Contract Checks**:
  - `Plugin-SDK`: JS `node --test packages/js/test/sdk.test.mjs` (**6/6 passed**); Python pytest (**68/68** full, **24/24** post-fix); live CLI `init` + `validate` + `format check` against `YOAO-Plugins/plugins/format-adapter/labelme-json` (**passed**).
  - `YOAO-Plugins`: `node --test plugins/format-adapter/labelme-json/test/plugin.test.mjs` (**9/9 passed**, including >32 MiB 60-image streaming JSON array import & >32 MiB 55-task chunked export); `scripts/validate-catalog.py --check` (**16/16 OK**).
  - `YOAO-Docs`: `generate-plugin-catalog.mjs --check`, `generate-plugin-sdk-reference.mjs --check`, `check-doc-frontmatter.mjs`, `check-doc-freshness.mjs`, `check-doc-readability.mjs --strict`, `check-navigation-coverage.mjs --strict`, `check-doc-snippets.mjs`, `generate-home-stats.mjs --check` (**all exit 0**).
  - Main repo backend & ops (`yoao_wt_0afce056643c7cb2_test` at `bo0575`): `test_format_adapter_stdio.py` + 8 affected suites (**143/143 passed**); `scripts/tests/{test_yoao_init,test_yoao_host,test_compose_mail,test_grant_sql}.py` (**68 passed, 40 subtests passed**).
  - OpenAPI & Python SDK: `pnpm openapi:export`, `pnpm openapi:check`, `pnpm codegen`, `packages/python-sdk/tests/test_openapi_contract.py` (**15/15 passed**).
  - Main repo Web: `pnpm --filter web typecheck` (0 errors), `pnpm --filter web lint:css-tokens` (passed), `pnpm --filter web lint` (0 errors), Vitest 20 files (**176/176 passed**).

- **Live Verification** (isolated `dev:worktree` stack `:3100`/`:8100`, DB `yoao_wt_0afce056643c7cb2_dev` at `bo0575`, real Celery worker `worktree-0afce056643c7cb2-dev@local`, no Docker daemon required for LabelMe):
  - **Browser flow (`agent-browser`, role `super_admin`, 0 console errors)**:
    - `/plugins?cat=format_adapter`: 1-click「一键启用：LabelMe JSON」→ hard reload → persisted `已启用 1` + switch ON + `管理：LabelMe JSON`.
    - 「安装格式插件包」modal: uploaded `acme-live-stdio.zip`, inspected truthful host permissions & `第三方 Bubblewrap 沙箱 (bwrap)` isolation badge, clicked「确认安装并启用」→ active in `/plugins?tab=governance` alongside `LabelMe JSON`.
    - `/plugins?tab=governance`: opened `详情：LabelMe JSON` modal showing `官方受限子进程`、`yoao-format-adapter/stdio-v1`、`node src/main.mjs`、`installation_id`、`artifact_sha256` and dynamic options; dismissed via `Escape`.
    - `/settings/system` → `出网白名单`: confirmed `8 组出网白名单` (3 `format_adapter_*` allowlists removed) and zero `格式适配器密钥` readiness pill.
    - Review screenshots (temporary, Design Gate inspected & passed, zero nested cards):
      - `/home/hehao/.gemini/antigravity-cli/brain/bf913abe-2be4-484a-b173-4f2a6e93e3f3/scratch/w1a-01-plugins-format-before.png`
      - `/home/hehao/.gemini/antigravity-cli/brain/bf913abe-2be4-484a-b173-4f2a6e93e3f3/scratch/w1a-02-labelme-enabled.png`
      - `/home/hehao/.gemini/antigravity-cli/brain/bf913abe-2be4-484a-b173-4f2a6e93e3f3/scratch/w1a-03-third-party-preview.png`
      - `/home/hehao/.gemini/antigravity-cli/brain/bf913abe-2be4-484a-b173-4f2a6e93e3f3/scratch/w1a-04-labelme-detail-modal.png`
      - `/home/hehao/.gemini/antigravity-cli/brain/bf913abe-2be4-484a-b173-4f2a6e93e3f3/scratch/w1a-05-settings-plugins.png`
  - **API + Celery Worker end-to-end**:
    - Legacy HTTP routes rejected: `POST /admin/format-adapters/connect/inspect` → `404`, `POST /admin/format-adapters` → `405`, `POST /admin/format-adapters/labelme-json/probe` → `404`.
    - Environment probe (`GET /admin/format-adapters/environment`): `official_backend=official_unshare_net`, `official_network_isolated=true`, `third_party_backend=third_party_bwrap`, `third_party_available=true`.
    - **50-image / 32.44 MiB LabelMe JSON array streaming import** (50 images, 100 shapes: `car` rectangle + 300-point `person` polygon): preflight **1.64s** (`adapter_artifact_sha256` frozen), Celery execution **3.95s** (`50/50 committed`, 1 parse call per attempt).
    - **50-image LabelMe streaming export (`include_images=true`)**: Celery execution completed with **50 JSON + 50 PNG media**, `imagePath = images/sample_XXX.png`, `car` rectangle and 300-point `person` polygon verified intact.
    - **Third-party upload + `bwrap` execution**: `acme-live-stdio` installed via browser upload, executed in real `bwrap` sandbox through Celery worker (**50/50 JSON files** exported with intact `car` bbox & `person` polygon); `stage-url` insecure HTTP rejected (`422 bundle_insecure_http_refused`; HTTPS URL staging & install verified in `test_format_adapter_stdio.py`).
    - **Cancel & isolation-unavailable**: mid-flight task cancel killed process group in **0.50s** with `residual_procs=0`; disabling both `bwrap` and online Docker runner returned `503 format_adapter_isolation_unavailable` with zero bare subprocess fallback.

- **Before vs After Comparison (W1a Acceptance Gate)**:

| Metric                                              | Baseline (`41d31bf62`, HTTP v2)                     | Candidate (W1a `stdio-v1`)                                                                                                                                                                                                    | Gate         |
| --------------------------------------------------- | --------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------ |
| Official LabelMe activation clicks                  | ≥ 3 clicks + URL input + manual daemon/Docker start | **1 click** (no Docker, no URL, no key)                                                                                                                                                                                       | PASS (`≤ 1`) |
| Parse calls per import attempt (with pending items) | 1 preflight HTTP + 1 worker HTTP                    | **1 preflight + 1 worker** (cached per attempt)                                                                                                                                                                               | PASS (`≤ 1`) |
| > 32 MiB payload (32.44 MiB / 50 images)            | Rejected (`MAX_IMPORT_PAYLOAD_BYTES` / 32 MiB cap)  | **Preflight 1.64s, Commit 3.95s (50/50)**                                                                                                                                                                                     | PASS         |
| Idle format-adapter processes after completion      | 1 resident daemon                                   | **0**                                                                                                                                                                                                                         | PASS (`= 0`) |
| Open format-adapter listening TCP ports             | 1 (`:8092` / `:18092`)                              | **0**                                                                                                                                                                                                                         | PASS (`= 0`) |
| Format HTTP requests                                | 3 (preflight + import + export)                     | **0**                                                                                                                                                                                                                         | PASS (`= 0`) |
| Format allowlists & encryption key required         | 3 allowlist keys + `FORMAT_ADAPTER_ENCRYPTION_KEY`  | **0**                                                                                                                                                                                                                         | PASS         |
| Note on unverified live item                        | —                                                   | Live HTTPS `stage-url` download against a public HTTPS archive host was not run against a live public host (verified in unit tests; live endpoint confirmed fail-closed `422 bundle_insecure_http_refused` on non-HTTPS URL). | Recorded     |

### W1b — 通知退出插件部署体系

#### Pre-change Baseline (`d76f3d8f7`, head `bo0575`, managed/direct notification container path)

- **Admin setup (`super_admin`, `/plugins?cat=notification_channel`)**:
  - Required either running a resident notification container via host Plugin Deployer Runner (`deploy_notification_channel_container`, Docker socket + `YOAO_CHANNEL_AUTH_TOKEN` secret mount + resident port) or manually running a standalone Node.js service (`server.mjs`) and filling YOAO inbound `endpoint_url` + `auth_token` in `NotificationChannelConnectModal`, plus maintaining `notification_channel_host_allowlist` and `notification_channel_allow_insecure_http_hosts`.
  - Personal `generic_webhook` and self-hosted `bark` additionally required an administrator to manually pre-approve every target domain in `personal_notification_egress_host_allowlist`.
- **Residual state**: 1 resident notification container / HTTP daemon per enabled org channel + 1 inbound Bearer token per channel + deploy job records per lifecycle action.

#### Candidate Evidence (W1b Built-in Outbound Organization & Personal Channels)

- **Cross-repo commits**:
  - `third-party/Plugin-SDK` (`feat/notification-builtin`): `8561a52` (deleted `notification/` service module, removed `notification_channel` & `yoao-notification-channel/v1` from JS/Python manifests & CLI with explicit rejection tests).
  - `third-party/YOAO-Plugins` (`feat/notification-builtin`): `4bb737c` (deleted `plugins/notification-channel/` 39 files & 2 notification workflows, catalog validated 13/13 OK).
  - `third-party/YOAO-Docs` (`feat/notification-builtin`): `0349b41` (deleted 3 official notification-channel plugin pages, updated 33 docs/scripts/generated indexes, all 10 docs checks exit 0).
  - Main repo (`ui/plugin-opt`, migration head `bo0576`): `0576_notification_channels_builtin_only` (`down_revision = "bo0575"`), `org_drivers/{registry,dispatcher}.py`, public-HTTPS-without-allowlist personal drivers, deleted `channel_http_client.py` / 4 notification container deploy actions / 2 notification service allowlists / `NotificationChannelConnectModal` / `NotificationChannelDeployModal`, added `NotificationChannelOrgConfigPanel`, updated `ADR-0217`, fixed `NotificationService.update_preference` `jsonb_set` `text[]` cast found during live browser verification.

- **Unit & Contract Checks**:
  - `Plugin-SDK`: JS `node --test` (**6/6 passed**); Python pytest (**68/68 passed**).
  - `YOAO-Plugins`: `scripts/validate-catalog.py --check` (**13/13 OK**); `test_catalog_artifacts.py` (**1 passed, 1 skipped**).
  - `YOAO-Docs`: all 10 catalog/SDK/API/home-stats/frontmatter/freshness/readability/navigation/snippets/dead-link checks (**all exit 0**).
  - Main repo backend & ops (`yoao_wt_0afce056643c7cb2_test` at `bo0576`): `test_personal_notification_channels.py` + `test_plugins_marketplace.py` + `test_custom_plugin_catalog.py` + `test_plugin_deployments.py` + `test_notification_preference_commands.py` (**80/80 passed**; re-run post-fix **13/13 passed**); `scripts/tests/{test_yoao_init,test_grant_sql}.py` (**43/43 passed**).
  - OpenAPI & Python SDK: `pnpm openapi:export`, `pnpm openapi:check`, `pnpm codegen`, `packages/python-sdk/tests/test_openapi_contract.py` (**15/15 passed**).
  - Main repo Web: `pnpm --filter web typecheck` (0 errors), `pnpm --filter web lint:css-tokens` (passed), `pnpm --filter web lint` (0 errors), Vitest 6 suites (**70/70 passed**; post-fix re-run **7/7 passed**).

- **Live Upgrade & End-to-End Verification** (isolated `dev:worktree` stack `:3100`/`:8100`, DB `yoao_wt_0afce056643c7cb2_dev`, **no plugin deployer runner running**):
  - **Real `bo0575 -> bo0576` upgrade on seeded legacy data**:
    - Seeded legacy `managed` `feishu_dm` (with `endpoint_url`, `auth_token_ciphertext`, `anno` binding `ou_legacy_anno_001`, `task.rejected` subscription, 1 `pending` & 1 `delivered` delivery) + legacy `direct` `legacy_custom_notify`.
    - Applied `bo0576`: `endpoint_url`/`auth_token_ciphertext`/`auth_token_sha256`/`manifest` dropped; `feishu_dm` converted to `builtin_org`, `status=disabled`, `needs_reauth=true`, `config_ciphertext=NULL` (no old inbound token reused); `legacy_custom_notify` retired as `retired_legacy`; `anno` binding & subscription preserved; legacy `pending` delivery settled to `skipped (legacy_channel_migrated)`; historical `delivered` record untouched.
  - **Live Browser flows (`agent-browser`, roles `super_admin` & `employee`, 0 console/page errors)**:
    - `super_admin` `/plugins?cat=notification_channel`: 3 built-in org + 8 personal built-in channels rendered with static icons; zero connect/deploy buttons; configured & enabled Feishu (`App ID`/`App Secret`, cleared `needs_reauth`), DingTalk (`AppKey`/`AppSecret`/`RobotCode`), WeCom (`CorpID`/`AgentId`/`Secret`), and enabled `personal_generic_webhook`; hard reload persisted masked `config_hint` with zero plaintext secrets in DOM; `/settings/system` → `出网白名单` verified `5 组出网白名单` with both notification service allowlists removed.
    - `employee` (`anno`): verified admin org config tab & secrets inaccessible (`403` on API, hidden in UI); verified preserved Feishu `ou_legacy_anno_001` binding & subscription; bound DingTalk `staff_live_001`, WeCom `wecom_live_001` (`@all` rejected `422`), and personal `generic_webhook` (`https://example.com/yoao-live-hook`, `http://127.0.0.1` and `https://10.0.0.5` rejected `422` without manual allowlist), enabling 6 recommended events on save (`200 OK` after fixing `jsonb_set` cast) and persisting masked `secret_hint` across hard reload.
    - Review screenshots (temporary, Design Gate inspected & passed, zero nested cards):
      - `/home/hehao/.gemini/antigravity-cli/brain/bf913abe-2be4-484a-b173-4f2a6e93e3f3/scratch/w1b-01-plugins-notifications.png`
      - `/home/hehao/.gemini/antigravity-cli/brain/bf913abe-2be4-484a-b173-4f2a6e93e3f3/scratch/w1b-02-feishu-enabled.png`
      - `/home/hehao/.gemini/antigravity-cli/brain/bf913abe-2be4-484a-b173-4f2a6e93e3f3/scratch/w1b-03-wecom-org-config.png`
      - `/home/hehao/.gemini/antigravity-cli/brain/bf913abe-2be4-484a-b173-4f2a6e93e3f3/scratch/w1b-04-settings-egress.png`
      - `/home/hehao/.gemini/antigravity-cli/brain/bf913abe-2be4-484a-b173-4f2a6e93e3f3/scratch/w1b-05-member-org-binding.png`
      - `/home/hehao/.gemini/antigravity-cli/brain/bf913abe-2be4-484a-b173-4f2a6e93e3f3/scratch/w1b-06-member-personal-webhook.png`
  - **API gates & Delivery Worker outbox**:
    - Legacy routes/actions rejected: `POST /admin/notification-channels` → `405`, `POST /admin/notification-channels/feishu_dm/retire` → `404`, `deploy_notification_channel_container` → `422`, `notification_channel_host_allowlist` → `422`, member admin `PATCH` → `403`.
    - Real Postgres outbox enqueue + idempotency (`operation_id` replay produced 0 duplicates) + `NotificationChannelDeliveryWorker` dispatch with mocked vendor transport delivered 4/4 (`feishu_dm` → `ou_legacy_anno_001`, `dingtalk_dm` → `staff_live_001`, `wecom_dm` → `wecom_live_001`, `personal_generic_webhook` → `https://example.com/yoao-live-hook`) with verified task links; unsubscribing `feishu_dm` excluded it from subsequent enqueue (`3/4` enqueued).

- **Before vs After Comparison (W1b Acceptance Gate)**:

| Metric                                             | Baseline (`bo0575`, managed container)    | Candidate (W1b built-in outbound)                                                                                                                                                                                                                                                 | Gate         |
| -------------------------------------------------- | ----------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------ |
| New notification container deploy jobs             | ≥ 1 per org channel                       | **0** (no plugin deployer runner present)                                                                                                                                                                                                                                         | PASS (`= 0`) |
| Resident notification services / listening ports   | ≥ 1 per org channel                       | **0**                                                                                                                                                                                                                                                                             | PASS (`= 0`) |
| Inbound notification auth tokens                   | 1 per channel (`YOAO_CHANNEL_AUTH_TOKEN`) | **0** (`auth_token_ciphertext` & `auth_token_sha256` dropped)                                                                                                                                                                                                                     | PASS (`= 0`) |
| User-entered YOAO config fields (URL/token/port)   | ≥ 2 (`endpoint_url` + `auth_token`)       | **0** (vendor fields only)                                                                                                                                                                                                                                                        | PASS (`= 0`) |
| Duplicate deliveries per `(operation_id, ch, uid)` | 0                                         | **0**                                                                                                                                                                                                                                                                             | PASS (`= 0`) |
| Note on unverified live item                       | —                                         | Live external HTTP delivery to real production Feishu/DingTalk/WeCom/public webhook endpoints was not executed without vendor authorization (recorded as unverified per plan rule; verified end-to-end against real DB/API/encryption/worker with mocked HTTPS vendor transport). | Recorded     |

---

## Wave W2 — 推理协议、凭据和网络策略一次切换（含方案 A 吸收 `ui/yolo-setup-review` 后端调度）

- **Target DB / Migration**: `bo0576 -> bo0577` (`0577_w2_protocol_master_key_policy_and_scheduling.py` + frozen SQL `0577_w2_protocol_master_key_policy_and_scheduling.sql`, plus `infra/docker/{m2b-runtime-grants,module-data-grants,ordinary-runtime-verify}.sql`).
- **Sibling Repo Commits**:
  - `third-party/Plugin-SDK` (`feat/w2-protocol-manifest-auth`): `ac6abe5`
  - `third-party/YOAO-Plugins` (`feat/w2-protocol-manifest-auth`): `b059496` (82 files, +1208/-1318, 13 plugins verified via `validate-catalog.py --check`)
  - `third-party/YOAO-Docs` (`feat/w2-protocol-manifest-auth`): `750e99f` (36 files, 861 routes, 694 env vars, all docs checks + VitePress build passed)

### Baseline vs Candidate (W2 Comparison Gate)

| Dimension                                                                                        | Baseline (`bo0576`)                                                                                                                                         | W2 Candidate (`bo0577`)                                                                                                                                         | Verdict  |
| ------------------------------------------------------------------------------------------------ | ----------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------- |
| Manual plugin keys required for standard deploy                                                  | 6+ keys (`INFERENCE_PLUGIN_ENCRYPTION_KEY`, `NOTIFICATION_CHANNEL_ENCRYPTION_KEY`, `TRAINING_*`, `PLUGIN_DEPLOYER_RUNNER_TOKEN`, `PLUGIN_*_CAPABILITY_DIR`) | **0** (atomic `0600` `<data_dir>/master.key` auto-created + HKDF-SHA256 derived capabilities)                                                                   | PASS (0) |
| Manual plugin allowlists / `PLUGIN_LAN_POLICY_ENABLED`                                           | 4 remaining plugin allowlists + `PLUGIN_LAN_POLICY_ENABLED` + `lan` profile                                                                                 | **0** (all 9 baseline plugin allowlists retired; `default`/`strict` + `TRUSTED_INTERNAL_NETWORKS` only; system settings keeps only storage connector allowlist) | PASS (0) |
| Manual init / managed-auth endpoints                                                             | `GET/POST /admin/ml-integrations/managed-auth*`, `ML_MANAGED_BACKEND_URLS`, `managed:*` auth                                                                | **0** (`/managed-auth` returns `404`; single unified `direct_plugin` connect path)                                                                              | PASS (0) |
| Legacy token env aliases accepted                                                                | `YOAO_PLUGIN_AUTH_TOKEN_FILE`, `ROUTE_CONTROL_TOKEN*`, `BACKEND_AUTH_DIR`, `YOLO_MANAGED_MODELS_TOKEN`, `AAP_*`                                             | **0** (`YOAO_PLUGIN_TOKEN_FILE` only; legacy aliases fail closed)                                                                                               | PASS (0) |
| Anonymous retry after wrong token                                                                | Possible in legacy fallback paths                                                                                                                           | **0** (`auth_failed` stays in modal; `/setup` middleware rejects before route handler, 0 anonymous retries)                                                     | PASS (0) |
| Duplicate registry on same service / credential loss                                             | Dual `external_backend`/`direct_plugin` split                                                                                                               | **0** (single protocol identity; `w2-cutover` re-encrypts + read-back verifies or marks `needs_reauth=true` without losing rows)                                | PASS (0) |
| Local Plugin-SDK probe + first predict latency (`127.0.0.1:18121` tokenless / `18122` tokenized) | Multi-step allowlist + key setup + dual-mode probe                                                                                                          | Tokenless: probe `18.9 ms`, first predict `7.9 ms`; Tokenized: probe `13.5 ms`, first predict `7.6 ms`                                                          | PASS     |

### Unit & Contract Gate

- `third-party/Plugin-SDK`: JS `node --test` **6/6 passed**; Python pytest **362/362 passed** (excluding optional `cv2` mask test).
- `third-party/YOAO-Plugins`: `validate-catalog.py --check` **13/13 plugins passed**; `test_catalog_artifacts.py`, `test_fetch_contracts.py`, `test_build_libreyolo_candidate.py`, `libreyolo/test_release_manifest.py`, `sam3/test_runtime_config.py`, `rapidocr/test_validate_managed_lifecycle.py` (16), `onnxtools` (13), `trainer/{ultralytics,libreyolo}` (9) all passed.
- Main repo OpenAPI & SDK: `pnpm openapi:export`, `pnpm openapi:check`, `pnpm codegen` PASS; `packages/python-sdk` `test_openapi_contract.py` + `test_plugin_uv.py` **27/27 passed**.
- Main repo API / Inference / Training-Executor / Ops pytest:
  - `test_w2_protocol_master_key_policy.py` (6), `test_plugin_scheduling.py` (2), `test_inference_plugin_credential_encryption.py`, `test_inference_egress_governance.py`, `../inference/tests/test_backend_transport.py`, `../inference/tests/test_routing.py` (34), `apps/training-executor/tests/test_trainer_trial_execution.py` (8) — **100% passed**.
  - API Batch A (`test_plugin_control_access.py`, `test_inference_address_connect.py`, `test_inference_data_channel.py`, `test_format_adapter_stdio.py`, `test_trainer_trial_qualification.py`) — **54/54 passed**.
  - API Batch B (`test_runtime_topology_manifest.py`, `test_plugin_offline_bundle.py`, `test_plugin_target_artifacts.py`, `test_plugin_runner_identity.py`, `test_plugin_deployments.py`, `test_plugin_updates.py`, `test_plugin_ssh_deploy.py`) — **163/163 passed**.
  - Notification & Ops suites (`test_notification*.py`, `scripts/tests/test_yoao_init.py`, `test_yoao_host.py`, `test_compose_mail.py`) — **100% passed**.
- Main repo Web: `pnpm --filter web typecheck` PASS, `pnpm --filter web lint:css-tokens` PASS, `pnpm --filter web lint` PASS, affected Vitest **143/143 passed**.

### Live Verification & Defects Caught/Fixed Before Closure

1. **Real `bo0576 -> bo0577` Upgrade + Offline `w2-cutover` Drill (`yoao_wt_0afce056643c7cb2_dev`)**:
   - Upgraded cleanly `bo0576 -> bo0577 (head)`.
   - Exercised `scripts/ops/yoao-init.py w2-cutover --dsn ... --master-key-file ... --legacy-inference-key ... --legacy-notification-key ... --json`: migrated valid inference & notification rows with read-back decrypt verification, marked unconvertible rows `needs_reauth=true` / `disconnected`, verified idempotent re-entry (`migrated: 0, already_migrated: 1`), and verified wrong `YOAO_MASTER_KEY` fails closed (`rc=1`, `MasterKeyMismatchError`).
   - **Live defects caught & fixed**:
     - `master_key.py` concurrent atomic creation race (switched to temp file + `fsync` + `os.link`).
     - `public.system_settings.value_type` NOT NULL violation in `app/core/master_key.py` and `scripts/ops/yoao-init.py`.
     - `apps/api/app/main.py` wrong import (`app.db.session` -> `app.db.base`).
     - Hardened runtime role `aap_app` permission denied on `public.system_settings` -> added 4 module-scoped `SECURITY DEFINER` RPCs in `bo0577` and registered them in `infra/docker/{m2b-runtime-grants,module-data-grants,ordinary-runtime-verify}.sql`.
     - `yoao_learning_v1.trainer_trial_jobs` stale `CHECK (security_profile IN ('lan', 'strict'))` & 3 stale `"lan"` comparisons in `training_runs.py` / `plugin_update_service.py` / `admin_plugin_deployments.py`.
     - `InferenceExtensionV1` missing `weight_plan` for layered `uv_venv` manifests; `probe_remote_ssh_fingerprint` stale `enforce_private_and_loopback` kwarg; `e2e_fixture_backend.py` stale `ROUTE_CONTROL_TOKEN`.
     - `personal_drivers/transport.py` `_PinnedTransport` unwrapped `httpcore` stream causing `AsyncByteStream` assertion on live HTTPS probe -> wrapped in `_PinnedResponseStream`.
2. **Isolated Live Stack (`dev:worktree`, `:3100`/`:8100` + 3 Celery Workers, ZERO manual plugin keys/allowlists)**:
   - Verified auto-created `data/master.key` (`0o600`), `data/derived-capabilities/{schedule,channel,deployer-runner}.cap` (`0o600`), and DB `master_key_fingerprint` (`33b668aec42ceab3...`).
   - Verified `/admin/ml-integrations/managed-auth` -> `404`, `PUT /settings/plugins/allowlists` -> `404`, `GET /settings/plugins` -> `default` with zero allowlists.
   - Verified live cross-scope isolation: `schedule.cap` rejected (`401`) on `POST /admin/plugin-deployments/runners/claim`, while `deployer-runner.cap` authenticated cleanly.
   - Verified two real `Plugin-SDK` services (`127.0.0.1:18121` tokenless loopback, `127.0.0.1:18122` `YOAO_PLUGIN_TOKEN_FILE` with public `/health` 200 and protected `/setup` & `/predict` 403): inspect, auth_required, auth_failed (0 anonymous retries), valid token ready, predict, strict mode denials & `TRUSTED_INTERNAL_NETWORKS` gating.
   - Verified HKDF notification encryption + live probe + distinct training/preview HMAC derivation.
   - Note: `dev:worktree --mode dev` runs API/Web/Celery without standalone `yoao_inference` sidecar; full Postgres `connect` / `disable` / `reconnect` / `configure_scheduling` transitions were verified against real Postgres `bo0577` in `test_inference_address_connect.py` and `test_plugin_scheduling.py`.
3. **Live Browser Verification (`agent-browser --session w2-verify`, `super_admin`, 0 console errors) & Temporary Review Screenshots (Design Gate PASS)**:
   - `scratch/w2-01-settings-allowlists.png`: `/settings/system` allowlists tab shows only `1 组连接器出网白名单` (`存储连接器主机白名单`), flat layout, zero plugin allowlists.
   - `scratch/w2-02-settings-ml-ops.png`: `/settings/system` model ops tab shows clean flat Compose rows, zero managed-auth controls.
   - `scratch/w2-03-settings-runtime.png`: `/settings/system` runtime baseline tab shows clean flat read-only table, zero `PLUGIN_LAN_POLICY_ENABLED` banner.
   - `scratch/w2-04-connect-tokenless-ready.png`: `ConnectInferenceServiceModal` probing `127.0.0.1:18121` -> `检测通过 8 ms` without asking for Bearer Token, no `registration_mode` badge.
   - `scratch/w2-05-connect-auth-required.png`: Probing `127.0.0.1:18122` -> `需要认证 6 ms` cleanly expands Bearer Token field when `/health` is 200 and `/setup` requires auth.
   - `scratch/w2-06-connect-auth-failed.png`: Wrong token -> `服务认证失败 6 ms` stays in modal with clear non-fallback message (`不会降级为匿名连接`).
   - `scratch/w2-07-connect-auth-ready.png`: In-place token correction -> `检测通过 9 ms`, `连接并启用` enabled immediately.
   - All 7 screenshots inspected via `read_file`: flat sections, semantic `--sc-*`/Tailwind tokens, zero nested cards, zero console errors. Temporary live processes (`dev:worktree`, mock plugins, browser session) retired cleanly.

---

## Wave W3a — 从市场直接用到项目，移除只确认一次（含 `yolo-setup-review` 精准吸收）

- **Date**: 2026-12-22
- **Migration**: `bo0577 -> bo0578` (`apps/api/alembic/versions/0578_w3a_personal_availability_and_async_removal.py` & `apps/api/alembic/sql/0578_w3a_personal_availability_and_async_removal.sql`, plus 7 `SECURITY DEFINER` RPCs and `plugin_removal_jobs` ownership registered in `infra/docker/{m2b-runtime-grants,module-data-grants,ordinary-runtime-verify}.sql`).
- **Sibling Repo Commits**:
  - `third-party/YOAO-Docs` (`feat/w3a-market-drawer-and-removal`): `2bdd50b` (16 files, 867 API routes synced, `YOAO_EDITION` synced, `check:all` + `vitepress build` PASS).

### Baseline vs Candidate (W3a Comparison Gate)

| Dimension                               | Baseline (`bo0577`)                                                                                         | W3a Candidate (`bo0578`)                                                                                                                                                                                                                                                                                                            | Verdict |
| --------------------------------------- | ----------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------- |
| Market detail presentation & tab count  | Full-page view replacement + 4–5 tabs + role badge + gate counter + legacy browser catalog migration banner | Right-side `Sheet` drawer over live catalog, 2 tabs (`概览` / `配置`), single header primary CTA, Escape + focus restoration, 0 role badge/gate counter/legacy migration banner                                                                                                                                                     | PASS    |
| Inference connect & edit modals         | Split `GlobalBackendFormModal` + `ConnectInferenceServiceModal`, separate credential flow                   | Single unified `ConnectInferenceServiceModal` + `InferenceEditBackendModal` (`GlobalBackendFormModal.tsx` deleted); in-place direct credential update & post-pause scheduling edit; collapsed passing readiness checks + prioritized weight approval                                                                                | PASS    |
| Official single-target install          | Manual target picker + manual `@sha256` resolve button + allowlist prose                                    | `POST .../resolve-target` auto-selects single local target (`single_target_auto` + `suggested_host_port`); `仅重试项目启用` on partial bind failure                                                                                                                                                                                 | PASS    |
| Team vs Personal availability           | Manual bulk project association or ad-hoc per-screen checks                                                 | Explicit `YOAO_EDITION` (`team` / `personal` via `/auth/me`); `team` uses `GET /api/v1/plugins/manageable-projects` (owner-scoped for `project_admin`, 403 for member); `personal` computes on-demand availability for old & new compatible projects with **0** bulk `project_ml_backend_pool` rows while honoring explicit disable | PASS    |
| Removal confirmation & async settlement | Multi-step stop/quiesce/retire prompts or blocking calls                                                    | Single-confirmation `卸载` / `断开` -> `202` async `plugin_removal_jobs` (deduped, persisted `正在移除`, `继续核对` via `/recheck`); disconnecting direct service leaves external process alive (`HTTP 200`)                                                                                                                        | PASS    |

### Unit & Contract Gate

- OpenAPI & Web/SDK codegen: `pnpm openapi:export`, `pnpm openapi:check`, `pnpm codegen` PASS; `packages/python-sdk` `generate_operation_catalog.py` + `tests/test_openapi_contract.py` **15/15 passed**.
- Backend pytest (isolated worktree test DB `yoao_wt_0afce056643c7cb2_test` at `bo0578`):
  - `test_w3a_availability_and_removal.py`, `test_custom_plugin_catalog.py`, `test_inference_address_connect.py`, `test_plugin_scheduling.py`, `test_plugin_deployments.py` — **49/49 passed**.
  - Regression sweep (`test_plugins_marketplace.py`, `test_ml_routing_pool_api.py`, `test_ml_backend_tracker_routing.py`, `test_plugin_updates.py`) — **84/84 passed** (133/133 total backend tests passed).
- Web checks: `pnpm --filter web typecheck` PASS, `pnpm --filter web lint:css-tokens` PASS, `pnpm --filter web lint` PASS, affected Vitest suites (`PluginMarket`, `ModelMarket`, `Projects`, `Workbench/AIInspectorPanel`, `Settings`, `navigation`) — **30/30 files, 287/287 tests passed**.

### Live Verification & Defects Caught/Fixed Before Closure

1. **Real `bo0577 -> bo0578` Upgrade (`yoao_wt_0afce056643c7cb2_dev`)**:
   - Upgraded cleanly `bo0577 -> bo0578 (head)` via `dev:worktree -- init --mode dev`, including full hardened runtime role grant replay and `ordinary-runtime-verify.sql`.
   - **Defects caught & fixed during verification**:
     - `apps/api/app/api/v1/plugins.py`: switched `GET /api/v1/plugins/manageable-projects` from non-existent `workspace_project_queries` to `execute_project_query` and unpacked dict rows so hardened `aap_app` role executes cleanly.
     - `apps/api/app/services/inference_project_availability.py`: accepted `(list, tuple)` for frozen `RegistryPublicFacts` model tuples so point-cloud/lidar modality incompatibility rejects image-only models accurately.
     - `apps/api/app/services/plugin_removal.py`: read `Mapping` (`mappingproxy`) and `plugin_lifecycle["activation"]`, transitioning `disabled -> quiesced -> retired` cleanly during direct disconnect.
2. **Isolated Live Stack (`dev:worktree`, `:3100`/`:8100` + Celery Workers + 2 live `Plugin-SDK` services on `:18121` & `:18122`)**:
   - **Team mode (`YOAO_EDITION=team`)**: `GET /api/v1/auth/me` returned `edition: "team"`; live `/connect/inspect` verified tokenless (`ready`), tokenized unauth (`auth_required`), and tokenized auth (`ready`); `GET /api/v1/plugins/manageable-projects` verified `employee -> 403`, `project_admin` restricted to owned projects only, and `lidar` project flagged `compatible: false`; in-place `PUT .../credentials` advanced `rev 2 -> 3`; `POST .../remove` returned `202` (`draining`) and settled cleanly to `succeeded` while external `:18122/health` remained `HTTP 200`.
   - **Personal mode (`YOAO_EDITION=personal`)**: restarted stack with `YOAO_EDITION=personal`; `GET /api/v1/auth/me` returned `edition: "personal"`; newly created image project immediately listed active `W3a Live Tokenless 18121` with **0** rows in `public.project_ml_backend_pool`; newly created `lidar` project excluded it; explicit disable (`enabled: false`) immediately removed it from project availability.
3. **Live Browser Verification (`agent-browser --session w3a-verify`, 0 console/page errors) & Temporary Review Screenshots (Design Gate PASS)**:
   - Inspected `scratch/w3a-01-market-catalog.png` through `scratch/w3a-07-official-install-modal.png` via `read_file`: clean flat catalog header (0 role badge, 0 gate counter, 0 legacy browser migration banner), right-side 2-tab Sheet drawer (`概览` / `配置`) over dimmed catalog with Escape dismissal, clean flat instances table, crisp single-confirmation `确认断开「W3a Live Tokenized 18122」` dialog leaving external `:18122` alive (`HTTP 200`), zero nested cards, zero console errors. All live processes and browser sessions retired cleanly.

---

## Wave W3b — 训练器由执行器自动核验

- **Date**: 2026-12-22
- **Migration**: `bo0578 -> bo0579` (`apps/api/alembic/versions/0579_w3b_trainer_auto_verify_and_approved_artifacts.py` & `apps/api/alembic/sql/0579_w3b_trainer_auto_verify_and_approved_artifacts.sql`, plus `yoao_learning_v1.list_approved_local_trainer_artifacts(text, text)` registered in `infra/docker/{m2b-runtime-grants,module-data-grants,ordinary-runtime-verify}.sql`).
- **Sibling Repo Commits**:
  - `third-party/YOAO-Docs` (`feat/w3b-trainer-auto-verify`): `68b4072` (17 files, 865 API routes synced, `TRAINING_LOCAL_PLUGINS_*` removed, `TRAINING_LOCAL_PLUGIN_ROOTS` documented, `check:all` + `vitepress build` PASS).

### Baseline vs Candidate (W3b Comparison Gate)

| Dimension                                    | Baseline (`bo0578`)                                                                                   | W3b Candidate (`bo0579`)                                                                                                                                                                             | Verdict |
| -------------------------------------------- | ----------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------- |
| Manual register / JSON paste / report upload | `POST /admin/trainer-plugins` + `/qualify` + `TrainerRegisterModal` JSON paste & qualification upload | All removed (`405`/`404`, `TrainerRegisterModal.tsx` deleted); single `"执行器自动核验接入"` flow                                                                                                    | PASS    |
| Local trainer allowlist & executor restart   | `TRAINING_LOCAL_PLUGINS_FILE` / `_JSON` + `local-plugins.json` + manual restart                       | Zero allowlist file, zero restart; dynamic `discover_local_trainer_plugins` per poll + heartbeat `approved_local_plugins` sync                                                                       | PASS    |
| No-Docker local trainer onboarding           | Required Docker image or manual host `packagePath` input                                              | `TRAINING_CONTAINER_RUNTIME=none` reports `execution_modes: ["local_process"]` + `discovered_local_plugins`; UI selects online slot & package directly (0 manual `packagePath` input)                | PASS    |
| Tamper & cross-node enforcement              | Manifest hash only / static allowlist                                                                 | Full-tree `package_digest` + node-scoped `approved_artifact` verified on both API claim (training & preview) and executor pre-launch; live code tamper changes digest without restart & blocks claim | PASS    |
| Revocation & duplicate trial protection      | Restart needed for local allowlist revocation                                                         | `disable` clears `approved_local_plugins` immediately on next `/claim` without restart; `enqueue_trainer_trial_job` dedups `(plugin_id, target_resource_id, package_digest)`                         | PASS    |

### Unit & Contract Gate

- OpenAPI & Web/SDK codegen: `pnpm openapi:export`, `pnpm openapi:check`, `pnpm codegen` PASS.
- Backend pytest (`yoao_wt_0afce056643c7cb2_test` at `bo0579`): `test_w3b_trainer_auto_verify.py`, `test_trainer_trial_qualification.py`, `test_training_node_provisioning.py`, `test_training_parameters.py`, `test_training_runs.py` — **47/47 passed**.
- Training Executor pytest (`apps/training-executor`): **33/33 passed** (`test_local_trainer_discovery_and_trust.py`, `test_trainer_trial_execution.py`, `test_host_supervisor_guards.py`, etc.); `ruff check` PASS.
- Python SDK (`packages/python-sdk`): `test_trainer_plugins.py`, `test_openapi_contract.py`, `test_discovery.py`, `test_trainer_trial.py` — **47/47 passed** (3 pre-existing W2 inference contract test failures left out of W3b scope for W5).
- Web checks: `pnpm --filter web typecheck` PASS, `pnpm --filter web lint:css-tokens` PASS, `pnpm --filter web lint` PASS, Vitest (`PluginMarket` + `Training`) — **26/26 files, 249/249 tests passed**.

### Live Verification & Visual Design Gate

1. **Real `bo0578 -> bo0579` Upgrade (`yoao_wt_0afce056643c7cb2_dev`)**:
   - Upgraded cleanly via `dev:worktree -- init --mode dev`, including hardened `aap_app` role grants and `ordinary-runtime-verify.sql`.
2. **Real Live No-Docker Executor Auto-Verification (`scratch/w3b_live_verify.py` against live `:8100`)**:
   - Verified `POST /api/v1/admin/trainer-plugins` (`405`) and `POST /api/v1/admin/trainer-plugins/{id}/qualify` (`404`) removed.
   - Started real `training_executor.worker` with `TRAINING_CONTAINER_RUNTIME=none` and `TRAINING_LOCAL_PLUGIN_ROOTS=/tmp/yoao-w3b-live-trainers` (zero Docker, zero `local-plugins.json`).
   - Verified live slot `w3b-local-node/cpu-0` reported `execution_modes: ["local_process"]` and `discovered_local_plugins` with `yoao.trainer.w3b-live` (`package_digest: dce7d2805cb4b8b8...`).
   - Enqueued trial `3a99385c-b8e7-4b66-b362-026c510524e1` -> real executor ran `describe` + `validate-config` + fixed-fixture `train` (`trial_published=False`) -> plugin auto-enabled with frozen `approved_artifact.package_digest == dce7d2805cb4b8b8...`.
   - Verified live post-approval tamper (`trainer_main.py` modified without touching `manifest.json`): executor dynamically updated reported `package_digest` (`dce7d2805cb4b8b8 -> 4a4d4b36ec903c2f`) without restart, and mismatched queued trial was refused by claim matching.
   - Verified live revocation: `disable` immediately emptied `approved_local_plugins` (`["yoao.trainer.w3b-live"] -> []`) on `/api/v1/internal/training/claim` without restarting executor.
3. **Live Browser Verification (`agent-browser --session w3b-verify`, `super_admin`, 0 console errors) & Temporary Review Screenshots (Design Gate PASS)**:
   - Inspected `scratch/w3b-01-trainer-drawer.png`, `scratch/w3b-02-local-onboard-modal.png`, and `scratch/w3b-03-governance-detail.png` via `read_file`: `"手动登记训练器清单"` removed from trainer drawer `配置` tab; `"执行器自动核验接入"` auto-selected live `w3b-local-node/cpu-0` (`本机进程`) and discovered `yoao.trainer.w3b-live` with zero manual `packagePath` input; governance detail displayed `已核验本机包制品身份` (`package_digest` prefix + copy button) and zero manual qualify buttons; flat sections, zero nested cards, zero console errors. Temporary executor, browser session, and `dev:worktree` retired cleanly.

---

## W3 个人版本机交接（隔离 `YOAO_EDITION=personal`，无 Docker / 无远端节点）

- **Date**: 2026-12-22
- **Commit Baseline**: `a95b763af` (`bo0579` head)
- **Environment**: Isolated `dev:worktree` (`yoao_wt_0afce056643c7cb2_dev`) started with `YOAO_EDITION=personal TRAINING_ENABLED=true TRAINING_CONTAINER_RUNTIME=none` (zero Docker, zero remote nodes, zero SSH, zero manual plugin keys/allowlists).
- **Live Verification Evidence (`scratch/w3_personal_handoff.py`)**:
  - **Phase 1 (`--phase run`)**:
    - `GET /api/v1/auth/me` confirmed `edition: "personal"`; `data/master.key` fingerprint `ecc25bb78680a07b...` reused cleanly.
    - Created image detection project `w3p-before-*` **before** activating local `Plugin-SDK` tokenless inference service (`127.0.0.1:18121`), and `w3p-after-*` + `w3p-lidar-*` **after** activation.
    - Verified both `before` and `after` image projects immediately listed `127.0.0.1:18121` via on-demand availability, `lidar` project excluded it, and `public.project_ml_backend_pool` bulk rows remained **0**.
    - Executed real local `/predict` (`yoao-inference/v2`, `model_id=w2-demo-det`) -> `HTTP 200` (`results: 1`).
    - Executed real offline **LabelMe JSON stdio** import (2 PNG images via live Celery worker) and **LabelMe JSON stdio** export (ZIP containing 5 JSON artifacts) with zero Docker and zero HTTP format server.
    - Executed real **no-Docker local trainer trial** (`w3p-local-node/cpu-0`, `TRAINING_CONTAINER_RUNTIME=none`, `yoao.trainer.w3b-live`) -> trial `3f0b149b-d282-4f60-9283-bf5a7e7a7416` `succeeded`, frozen `approved_artifact.package_digest: dce7d2805cb4b8b8...`.
  - **Phase 2 (`--phase post-restart`, full `stop` + cold restart of `dev:worktree`)**:
    - `data/master.key` fingerprint unchanged (`master_key_reused: true`), `edition: "personal"`.
    - Both `before` and `after` projects remained immediately usable with **0** `project_ml_backend_pool` rows without re-setup.
    - LabelMe stdio export completed cleanly without re-enabling.
    - `yoao.trainer.w3b-live` remained `enabled` with identical `approved_artifact.package_digest`, and `/api/v1/internal/training/claim` immediately returned `approved_local_plugins: ["yoao.trainer.w3b-live"]`.
- **Handoff Documentation**: Updated [1797590641_yoao-personal-desktop.md](../../1797590641_yoao-personal-desktop.md) to record W3 local personal plugin handoff explicitly independent of W4/W5/remote SSH or multi-tenant operations; desktop platform packaging and distribution remain governed by the personal desktop plan.

---

## Wave W4 — 远端节点只配对一次

- **Date**: 2026-12-22
- **Migration**: `bo0579 -> bo0580` (`apps/api/alembic/versions/0580_w4_paired_remote_nodes.py` & `apps/api/alembic/sql/0580_w4_paired_remote_nodes.sql`: `yoao_inference_topology_v1.remote_compute_nodes` + 8 `SECURITY DEFINER` RPCs including `has_encrypted_remote_node_keys()` registered in `infra/docker/{m2b-runtime-grants,module-data-grants,ordinary-runtime-verify}.sql` and wired into `app/core/master_key.py::verify_or_initialize_master_key_in_db`).
- **Sibling Repo Commits**:
  - `third-party/YOAO-Docs` (`feat/w4-remote-node-pairing`): `9b2529e` (14 files, 871 API routes synced, `check:all` + `vitepress build` PASS).

### Baseline vs Candidate (W4 Comparison Gate)

| Dimension                                                   | Baseline (`bo0579`)                                                                                                                       | W4 Candidate (`bo0580`)                                                                                                                                                                                                                                         | Verdict     |
| ----------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------- | ----------------------------------------------------------------------------------- | ---- |
| Routine SSH password/key re-entry                           | 180s `ssh_ephemeral_credentials.py` vault + per-op SSH password/key forms + `ssh_reauth` / `reauth_preflight`                             | Deleted (`ssh_ephemeral_credentials.py` removed, `/ephemeral-credentials/*/consume` `404`); one-time Ed25519 pairing (`restrict,port-forwarding,permitlisten="127.0.0.1:*"`, HKDF `node_ssh_key_wrap`); routine ops take `remote_node_id` (0 secret re-entry)   | PASS        |
| Manual data-channel page & fixed `18940`/TTL/`storage-host` | `DataChannelForm.tsx`, `InferenceDataChannelPanel.tsx`, `TrainingNodeSetupPanelChannel.tsx`, `"channels"` tab, `PUT/POST .../storage-host | authorize                                                                                                                                                                                                                                                       | disconnect` | All deleted (`404`/`405`); concise read-only `InstanceReturnPathDiagnosticsSection` | PASS |
| Host fingerprint drift & unpair revocation                  | No persistent node state or offline cleanup tracking                                                                                      | `SshHostKeyMismatchError` exposes `observed_fingerprint` -> DB flips to `fingerprint_mismatch` & blocks unwrap (`409`); unpair zeroes key + disconnects channels/grants immediately, distinguishing `unpaired` (`verified`) vs `cleanup_pending` (`pending`)    | PASS        |
| Consumer-side routing & ephemeral-port tunnel               | Platform-side TCP check + static `18940` manual forward                                                                                   | `probe_consumer_presigned_url` executes inside actual model process/container (`direct_url` opens **0** tunnels); automatic fallback binds OS-allocated ephemeral loopback port (`0` -> e.g. `41617`), single-object read-only grant, admin API blocked (`403`) | PASS        |

### Unit & Contract Gate

- OpenAPI & Web/SDK codegen: `pnpm openapi:export`, `pnpm openapi:check`, `pnpm codegen` PASS; `packages/python-sdk` `test_openapi_contract.py` + `test_discovery.py` **35/35 passed**.
- Backend pytest (`yoao_wt_0afce056643c7cb2_test` at `bo0580`):
  - `test_w4_remote_node_pairing.py` — **7/7 passed** (including master-key guard with paired node keys).
  - Updated suites (`test_plugin_ssh_deploy.py` 32, `test_inference_data_channel.py` 25, `test_training_remote_channel.py` 6, `test_training_node_provisioning.py` 6, `test_training_registered_channel.py` 3, `test_plugin_updates.py` 38) — **110/110 passed** (**117/117** total backend tests passed).
- Ops & Runner pytest (`scripts/tests/test_remote_plugin_deployer.py`): **9/9 passed**; `uvx ruff==0.15.22 check` & `format --check` PASS.
- Web checks: `pnpm --filter web typecheck` PASS, `pnpm --filter web lint:css-tokens` PASS, `pnpm --filter web lint` PASS, Vitest (`adminInferenceDataChannels`, `PluginMarket`, `ModelMarket`, `Training`) — **35/35 files, 341/341 tests passed**.

### Live Verification, Defects Caught/Fixed & Visual Design Gate

1. **Real `bo0579 -> bo0580` Upgrade (`yoao_wt_0afce056643c7cb2_dev` & `_test`)**:
   - Upgraded cleanly via `dev:worktree -- init`, including hardened `aap_app` role grants and `ordinary-runtime-verify.sql`.
2. **Real Live SSH Pairing, Consumer Probe, Ephemeral Tunnel & Unpair (`scratch/w4_live_verify.py` against live `:8100` + live Paramiko SSH servers)**:
   - **Defects caught & fixed during verification**:
     - `apps/api/app/api/v1/admin_plugin_deployments.py`: added missing `remote_node_id` on `RunnerSshTargetIn` (`extra="forbid"`) and `PluginSshTargetOut` so runner heartbeats with paired SSH targets pass validation cleanly.
     - `apps/api/app/services/remote_compute_nodes.py`: fixed `build_pairing_cleanup_command()` single-line `;if ak.exists():` Python syntax error to a clean multi-line script verified live on real SSH execution.
   - Verified all 6 legacy route groups return `404` live.
   - Paired real SSH server Node A via `/fingerprint` + `/pair`: confirmed `restrict,port-forwarding,permitlisten="127.0.0.1:*"` + `yoao-node:<id>:g1` written to `~/.ssh/authorized_keys` and Ed25519 key login verified + HKDF wrapped in DB.
   - Verified `probe_consumer_presigned_url` over paired SSH (`direct_presigned_ok: true`, `direct_unreachable_detected: true`), and verified live `RestrictedSshDataChannelSession(remote_bind_port=0)` allocated ephemeral loopback port `41617` (`!= 18940`), served exact single-object bytes (`200`), and blocked `/api/v1/admin/remote-nodes` (`403`).
   - Rotated live host key -> `SshHostKeyMismatchError.observed_fingerprint` matched rotated fingerprint; re-paired -> online unpair verified `status: "unpaired"`, `remote_cleanup_status: "verified"`, and key removed from `authorized_keys`; offline Node B unpair verified immediate local key revocation (`has_private_key: false`) + `status: "cleanup_pending"`, `remote_cleanup_status: "pending"`.
3. **Live Browser Verification (`agent-browser --session w4-verify`, `super_admin`, 0 console errors) & Temporary Review Screenshots (Design Gate PASS)**:
   - Inspected `scratch/w4-01-remote-node-pairing.png` and `scratch/w4-03-instance-return-path-diag.png` via `read_file`: flat `已配对远端节点` list showing live paired `Lab GPU-01 (RTX 4090)` (`已选定` / `已配对`) and offline `W4 Live Offline Node B` (`远端待清理` / `已清理确认`) with zero routine SSH password/key forms; flat `样本回程诊断` disclosure in instance detail with zero `18940` / `storage-host` / TTL controls; zero nested cards; zero console errors. Temporary live processes and browser session retired cleanly.

---

## Wave W5 — 团队、个人与开发者联合合验与收口

- **Date**: 2026-12-22
- **Final Migration Head**: `bo0580` (linear chain `bo0574 -> bo0575 -> bo0576 -> bo0577 -> bo0578 -> bo0579 -> bo0580`, single Alembic head).
- **Regressions Caught & Fixed in W5**:
  1. `packages/python-sdk/tests/contracts/inference_contract/test_plugin.py`: updated 2 W2 legacy flat-manifest test expectations (`test_parse_oci_plugin_manifest_accepts_valid_and_rejects_malformed`, `test_legacy_serialization_roundtrip_and_prepare_container_gate`) to validate layered `yoao-extension-manifest/v1` and assert flat legacy manifests and internal `PluginManifest` projections are strictly rejected.
  2. `third-party/Plugin-SDK/packages/python/tests/inference_authoring/test_manifest_parity.py` (commit `88298f9`): accounted for platform-only optional `uv_venv` `weight_plan` alongside SDK-only `_UV_FORWARD_OPTIONAL_FIELDS` in JSON Schema parity verification.

### Cross-Repo Unit & Contract Gate

- Main repo `packages/python-sdk` (`tests/contracts/inference_contract/`, `tests/test_openapi_contract.py`, `tests/test_discovery.py`, `tests/test_trainer_plugins.py`, `tests/test_plugin_uv.py`): **139/139 passed**.
- `third-party/Plugin-SDK`:
  - Python (`pytest -q --ignore=tests/mask_utils` with both SDK and platform contract `src` on `PYTHONPATH`): **360/360 passed** (optional `cv2` mask utils suite excluded in this containerless env).
  - JS (`node --test`): **6/6 passed**.
- `third-party/YOAO-Plugins`: `validate-catalog.py --check` — **13/13 validated plugins** matched `catalog-index.json`.
- Main repo OpenAPI & Web gates:
  - `pnpm openapi:check` — PASS (`openapi.snapshot.json` matches current routes).
  - `pnpm --filter web typecheck` — PASS (`0` errors).
  - `pnpm --filter web lint:css-tokens` — PASS (`0` violations).
  - `pnpm --filter web lint` — PASS (`0` errors; `check-tw-tokens`, `check-filter-ownership`, `check-page-shell`, `check-async-state-antipatterns`, `check-no-legacy-pagination` all green).

### Live Developer Journey & Legacy Rejection (`scratch/w5_joint_verify.py`)

- **New format adapter from published `Plugin-SDK` (`run_stdio_adapter`)**: real subprocess `parse_import` (1 item) + `render_export` (`dev_export.json`) round-trip PASS with zero HTTP server or auth middleware.
- **Single inference plugin from published `Plugin-SDK` (`install_plugin_service`)**: single layered `yoao-extension-manifest/v1` validated (`single_manifest_v1_valid: true`), flat legacy manifest rejected (`legacy_flat_manifest_rejected: true`), launched identically in both tokenless loopback local mode (`local_tokenless_predict_ok: true`) and managed `YOAO_PLUGIN_TOKEN_FILE` mode (`managed_tokenized_health_public_and_auth_enforced: true`, wrong token `403`, valid token `200`, restart reusing token `managed_restart_reused_token_ok: true`) with zero custom YOAO auth middleware.
- **Runtime legacy config & module rejection**: verified all 8 removed `Settings` fields (`plugin_lan_policy_enabled`, `inference_plugin_encryption_key`, `format_adapter_encryption_key`, `notification_channel_encryption_key`, `training_lease_signing_key`, `training_preview_lease_signing_key`, `training_local_plugins_file`, `training_local_plugins_json`) absent, `plugin_security_profile="lan"` rejected by Pydantic validation, and deleted runtime modules (`ssh_ephemeral_credentials`, `plugin_credential_migration`) unimportable.

### Consolidated Cross-Wave Comparison Summary

| Scenario / Gate                                   | Pre-Plan Baseline (`bo0574`)                                                          | Final Delivered State (`bo0580`)                                                                                                                          | Result |
| ------------------------------------------------- | ------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------- | ------ |
| Format adapter official enable & execution        | HTTP service / Docker container / 3 egress allowlists                                 | 1-click `yoao-format-adapter/stdio-v1` (0 Docker, 0 HTTP calls, 0 idle ports/processes)                                                                   | PASS   |
| Organization notification channels                | `yoao-notification-channel/v1` containers + inbound tokens + 2 allowlists             | Built-in outbound drivers (0 deploy jobs, 0 resident services, 0 inbound tokens, vendor fields only)                                                      | PASS   |
| Standard team deploy plugin keys & allowlists     | 6+ manual plugin keys + 9 plugin allowlists + `PLUGIN_LAN_POLICY_ENABLED`             | **0** manual plugin keys (atomic `0600` `master.key` + HKDF), **0** plugin allowlists (`default`/`strict`)                                                | PASS   |
| Market detail, connect, project binding & removal | Full-page replace + dual connect modals + multi-step retire                           | Right-side 2-tab `Sheet` drawer, unified connect/edit, edition-aware availability (0 bulk rows in `personal`), 1-confirm async `202` removal              | PASS   |
| Trainer onboarding & local artifact trust         | Manual `TrainerCapabilitiesV1` JSON paste + `local-plugins.json` + restart            | Online executor auto-discovery + fixed-fixture trial + heartbeat `approved_local_plugins` + full-tree `package_digest` (0 restart, 0 JSON paste)          | PASS   |
| Personal local handoff (`YOAO_EDITION=personal`)  | Required team admin / Docker / manual project bindings                                | Verified cold start + cold restart with 0 Docker, 0 SSH, 0 manual bindings; image prediction, LabelMe stdio, local trainer trial all working              | PASS   |
| Remote node operations & data return path         | 180s ephemeral SSH vault + manual channel tab + static `18940` / `storage-host` / TTL | 1-time Ed25519 pairing + consumer-side presigned probe (0 tunnels when direct reachable) + ephemeral loopback port (`0`) single-object read-only fallback | PASS   |
| Developer authoring (format + inference)          | Separate HTTP wrapper, auth middleware, dual manifests                                | Published `Plugin-SDK` stdio & inference service helpers, single `manifest.json` v1, 0 YOAO auth code                                                     | PASS   |

### Documentation Closure & Plan Archival

- Archived superseded plan to [archive/1797909341_plugin-marketplace-and-format-adapter-optimization.md](../../archive/1797909341_plugin-marketplace-and-format-adapter-optimization.md) and updated all Markdown references.
- Appended `## Outcome` to [1797924354_plugin-simplification-and-marketplace-unification.md](../../1797924354_plugin-simplification-and-marketplace-unification.md) and [archive/1797909341_plugin-marketplace-and-format-adapter-optimization.md](../../archive/1797909341_plugin-marketplace-and-format-adapter-optimization.md).
- Confirmed all 4 repositories clean (`ui/plugin-opt`, `Plugin-SDK`, `YOAO-Plugins`, `YOAO-Docs`), temporary `/tmp/yoao-w*` artifacts cleaned, and all live services/browser sessions retired.
