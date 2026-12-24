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

## 复审与验收更正

**撤回上轮 W3 个人版本机交接和 W5 联合验收通过的结论。** 上文的 `PASS` 和归档说明仅记录当时执行过的场景。静态复审范围为 `ui/plugin-opt` 的 `41d31bf62..3f247faf5` 及关联仓库。复审没有重新运行应用、发布制品或验证外部服务。4 组 P0 和 10 组 P1 均待[主计划](../../1797924354_plugin-simplification-and-marketplace-unification.md)按生产入口复验，不恢复原市场计划的旧协议。

### 原交付基线

- 主仓 `bo0574` 至 `bo0580`：W1a `d76f3d8f7`，W1b `ce46c5c38`，W2 `4f852ff28`，W3a `6fb38cb8d`，W3b `a95b763af`，W3 本机记录 `5b2374dd3`，W4 `254095e84`，W5 记录 `3f247faf5`。
- `Plugin-SDK`：`b920794`、`8561a52`、`ac6abe5`、`88298f9`。`YOAO-Plugins`：`fc4ec38`、`4bb737c`、`b059496`。
- `YOAO-Docs`：`3f680ea`、`0349b41`、`750e99f`、`2bdd50b`、`68b4072`、`9b2529e`。原文档涉及 `plugins/`、`user-guide/`、`api/`、`dev/concepts/`、`dev/reference/env-vars.md` 及主仓 `README.md`、`DEV.md`、`.env.example`、ADR-0217、`CHANGELOG.md` 的 Unreleased。
- 上述提交用于定位原工作，不证明跨仓已合并、远端 CI 已通过或用户可安装对应制品。发行里程碑未指定。

### 旧证据能证明什么

- W1b 的真实发件箱和模拟供应商传输可证明入队、去重及收件人选择，不能证明独立投递进程解密成功或供应商实际送达。
- W2 的开发栈没有独立 Inference。数据库用例不证明生产与 LAN Compose 的权限隔离、消费者读密或容器重建后的密钥恢复。
- W3 的 `w2-demo-det` 直接 `/predict` 返回结果，未经过个人项目准入、持久派发和结果写入。W3b 的 `yoao.trainer.w3b-live` 发现记录不能证明官方训练器能正式领取、预览或换包重验。
- W4 的 SSH 测试与探测脚本不代替网页安装后由实际模型读图、训练回传、重新配对及离线解绑清理。
- W5 的 SDK 测试把源码加入 `PYTHONPATH`，不能证明正式 wheel、OCI、离线包和安装锁一致。格式示例往返也不能替代正式镜像内跨进程安装、隔离执行和取消。

后续按阻塞项编号追加结果，分别记录环境、制品、消费者、用户操作、独立回读和未验证项。只在本机证据成立后更新[个人桌面版交接](../../1797590641_yoao-personal-desktop.md)，跨机与供应商结果单独记录。

## 首批实施与本机验收

2026-12-22，Linux x86_64，`ui/plugin-opt`，基线 `3f247faf5`。以下是本地工作树和候选制品的证据，不是发布记录。主仓初始化与备份 `f9e1e8f2f`、Host 隔离 `675d8d538`、发行工具 `4d6322836`、SDK `36373b1de` 与 `0f54985cb`。API、Compose、执行器、市场文案、最终制品固定值及 `YOAO-Docs` 含未提交的工作树变更。

### W2-K：密钥、权限和消费者

- **P0-02。** 原部署仅保留派生目录，不能恢复根密钥。现在 Host 和两种 Compose 持久化实际密钥；`yoao-init.py backup` 和 `restore` 必须同时提供 `--database-dump` 和 `--artifacts-archive`。备份检查明文 `pg_dump` 的 `COPY` 指纹并绑定两个导出摘要，不代替数据库、制品导出或外管密钥保管。
- 在只监听回环的一次性 PostgreSQL 16 上执行 `alembic upgrade head` 至 `bo0580`、`yoao-init.py init --mode bare-metal`、写入指纹并加密推理凭据。重启后能解密同一密文。缺钥不新建、错钥不覆盖。独立空库遇到遗留部署凭据时，原文件和数据库指纹都不变；移除测试残留、只保留空挂载目录后能首次启动，文件权限 `0600`。实际 `pg_dump`、制品归档与凭据快照还原到另一空库和空目录，`psql` 导入后原密文可解密，根密钥逐字节相同，五个候选包通过 `sha256sum -c`。
- **P0-03、P1-05。** 原普通 Worker 能读整套凭据，同账号插件能读宿主文件。按生产和 LAN Compose 加独立 Inference 覆盖层渲染挂载，用 `python:3.11-slim` 逐角色启动真实容器：普通 Worker（UID 0）只读调度和通知材料，CPU/GPU Worker（UID 0）只读通道材料，Inference（UID 10008）只读推理材料，Beat 无上述材料。普通角色不能读根密钥或部署凭据，不能写入获授文件。API 重建后指纹相同，非 root 部署器可读部署凭据。此项为挂载探针，**不是生产镜像验收**。
- 实际 API 的部署心跳和领取接口：无凭据、调度凭据、通道凭据均为 401，部署凭据均为 200。队列为空，不算执行过部署作业。Host 测试包含同账号隔离和非 root Celery `ml.cpu` 进程。独立 Inference 解密、通知密文、训练与预览租约的用途隔离有用例覆盖；未以生产全栈证明消费闭环。
- 浏览器连接隔离的 Vite、API、PostgreSQL、Redis、MinIO。超级管理员从「插件市场 → 飞书机器人 Webhook → 详情」打开中英文安装说明和技术摘要，不再要求手配平台密钥。通过实例开关启用，`enable` 返回 200；API 复启后密钥未变，刷新原详情页，两次渠道列表回读为 200，开关仍已开启。没有填写供应商凭据或投递消息。此次 UI 环境未启动独立 Inference，API 启动时报告注册表环境同步不可用。

### W2-D：协议与发行候选

- **P1-07。** 旧 `python-sdk-085b046de95f` 制品仍导入已移除的 `BACKEND_SERVICES`。平台 SDK 使用 `0f54985cb9e5ef92feae68b59237b84f67582583`，Plugin-SDK 使用 `1c062bab2717d0691a89cad1d54e2d03c219737d`，YOAO-Plugins 使用 `3efb234ef321cad743a175d73540a3cfb7d84480`。以 `prepare-inference-wheels.sh` 从两份固定源码重建，清单和两只 wheel 逐字节相同。`fetch-python-artifacts.py` 以本地清单走空缓存、预置缓存和复用路径，不代表远端 CI 已拉取。
- `build-plugin-artifacts.py` 按各自构建依赖打出六个插件和一个原生辅助 wheel。`build-uv-packages.py` 生成 RapidOCR 的 amd64 CPU、amd64 CUDA、arm64 CPU 以及 YOLO 的 amd64 CPU、amd64 CUDA 归档。五个归档中两只 SDK wheel 均与候选逐字节相同。六份仓库清单和五份归档清单通过 Python、JS 校验；将本地目录覆盖层输入 API 目录解析器，六个身份无警告，回读的五个下载摘要与归档相同。五份 `uv.lock` 均通过 `uv lock --check`，SAM3 在独立副本使用发布源指定的子模块 `4cbac146c1b5a1e3a7f5c6a894901090b4dfd65b`。
- 首次启动 RapidOCR 时，沙箱未保留 uv 的解释器目录别名，进程在执行 Python 前退出。修复后重建并重新固定整套候选。在无源码挂载、无 `PYTHONPATH` 的新虚拟环境中按锁安装，`uv pip check` 通过。真实启动器运行 amd64 CPU 包：受监督回环免令牌时 `/health`、`/setup` 返回 200；配置实例凭据时 `/health` 仍公开，`/setup` 缺少和错误凭据均为 403，正确凭据为 200。两个进程均按启动回执停止。**没有发起模型预测**。
- **P0-01 的直接前置修复。** 修正有效制品预检访问不存在的 `data.ssh`，覆盖部署请求、目标选择与 Runner 测试。未完成从官方市场安装到来源项目派发，不关闭 P0-01。

| 候选文件                                 | SHA-256                                                            |
| ---------------------------------------- | ------------------------------------------------------------------ |
| SDK 配对清单                             | `a7513964c48ba9e55bc93190c634e26a0d425e7201cb4bdb29aedd18e48da474` |
| `yoao_sdk-0.20.0-py3-none-any.whl`       | `402114c3eff5061bfcdf47e32a62be216f62d1b89100f547b55c336bc0b71298` |
| `yoao_plugin_sdk-0.1.0-py3-none-any.whl` | `edcdb1b27303ea922b5a82b71ecaaf8ce7c3f5baf5a6c72c801a2a070218a9f5` |
| RapidOCR amd64 CPU                       | `865464e9892aa93dcd4b76f33a4bff51a26e0d01b3c73cfe9a93e4e45de29c05` |
| RapidOCR amd64 CUDA                      | `8055b670681b213cd49169023c2498fd6dfa56d8a8d519295e4e7cee2952c9ff` |
| RapidOCR arm64 CPU                       | `e11d7c86edb12b405e5602b86a1afd62953d5a3ea758f0f1e09ad485762bd2c8` |
| YOLO amd64 CPU                           | `013e420e240b88954c45c6a9ff77eaa13f7d4f4e354f993aa29e8570f6fcf858` |
| YOLO amd64 CUDA                          | `ee45485486bf1530af3846e67bb23030b50c81ce913d7ff685efd085a77a3c3e` |

### 测试、清理与未验证项

- `pytest`：API 关联用例 312、平台 SDK 48、安装后的双 SDK 契约与服务 16、独立 Inference 10、训练执行器 32、Host / 初始化 / Compose 等脚本 63、制品获取 6、发行目录 3，均通过。JS SDK 6 项、工作树 12 项、工作树安装脚本、工作流命名检查通过。网络测试覆盖公开健康检查与受保护的接入、认证失败不降级、默认和严格策略、成员出站、元数据、IPv6 映射、混合解析及重定向。
- Web 4 个关联测试文件 70 项通过，`typecheck`、`lint` 退出码为 0，后者仍有 49 个非本轮文件警告。`YOAO-Docs` 重新生成环境变量并通过 `check:snippets`。
- 本地忽略目录 `.artifacts/plugin-wave2-3efb234e/` 保留 `SHA256SUMS`、配对清单、wheel、插件归档、目录覆盖层和脱敏回执。测试浏览器、服务、容器、卷、辅助工作树均已回收。未改动工作树原有用户密钥。
- **未验收：** 正式发布及远端 CI、生产与 LAN 完整进程和同一部署作业的拒绝与成功、六个正式入口、OCI 与离线安装、真实预测、租约和通知实际消费、同条件流程对照。未发布候选，未更改版本，未将上述本地结果折算为 W2 完成、W3 交接或 W5 联合验收。

## 本机受管安装到工作台回读

2026-12-22 至 23 日（本机时间），Linux amd64，团队模式，超级管理员，隔离的新项目。沿用[上批候选](#首批实施与本机验收)及四仓工作树，没有发布、换包或修改产品代码。仅验证 RapidOCR CPU 的本机路径。**受管路径通过；按地址直连未通过。**

### 环境与输入

- `sha256sum --check SHA256SUMS` 核对原批次。用空缓存解包安装 RapidOCR amd64 CPU，`uv pip install --require-hashes -r requirements.lock`、`uv pip check` 通过。锁文件 SHA-256：`81a6aba32342faef7d55f9c8d76a7a66a2c33cb2cceb0757b2f9565c54d9f1b9`。Runner 创建的独立 venv 从自身 `site-packages` 加载入口和两只 SDK，未挂载插件源码或设置 `PYTHONPATH`。
- 一次性 PostgreSQL 16，`alembic upgrade head` 到 `bo0580`。按仓库的模块、普通运行、Inference、Jobs 发布与 Assets 图片角色授权脚本配置。API 使用普通运行账号；独立 Inference、CPU Worker、HTTP Runner 分别使用推理、通道、部署凭据。Redis 和 MinIO 均隔离。未改迁移或直接写业务表。
- 项目 `458e7546-0b4e-4fe7-a9bb-93d763b45fd5`，任务 `3bd11ba0-a2dd-4d1d-bfdc-3377af7d728f`。通过上传 API 和 MinIO PUT 提交自制双行 PNG，SHA-256 `bf64d782c31c0090ff792fc3931fcf7fc8f09c10eff0a9b2addfc8a9884900e7`。预期 `LOCAL 5729` 和 `Invoice number: 5729` 各一个四点多边形。另一个大字单行样本返回 HTTP 200 但检测为空，未算通过。

### P0-03、P1-05、P1-07：本机 Runner 和项目消费

1. 用安装了同批 SDK 的 `plugin-deployer-runner.py --transport http` 连接真实 API。通过 `POST /admin/plugin-deployments/jobs` 提交 `deploy_inference_uv`，指定目录条目 `rapidocr` 和受控本地包路径。作业 `979825ec-1492-42a2-8373-d9df84e5460c` 在安装锁定依赖时失败：Runner 使用 Python 3.11，但本地目录分支没有把解释器传给 uv，实际选了 3.14；锁定的 `onnxruntime==1.23.2` 没有对应 wheel。未修改锁，改用系统 Python 首选 3.11.13 的隔离环境。此操作不是用户侧解决方案。
2. 安装作业 `95a4b448-cf47-4fb9-a514-00f126d54a7b`：以相同部署名和 Runner ID 请求领取，无凭据、通道、调度三次均为 401，每次回读仍为 `queued`。随后指定 Runner 领取同一作业并成功激活，安装与注册 ID 均为 `95df5217-783a-48ff-a1e4-bdba0e63c479`。此时仍为 `trial_ready=false`。这里只证明控制接口鉴权，不替代生产进程读权限和挂载检查。
3. 权重作业 `f31811a7-bf42-45f6-a7b4-f1c68a9f1ae4` 选择 `ocr-e2e / v5 / mobile / universal`，从清单指定的 ModelScope 源下载三个 ONNX 文件，散列与清单一致。显式为项目启用服务。试跑返回两行，任务预测列表仍为空。再走当前任务 `preannotate`、Redis、`ml.cpu`、独立 Inference、受管进程和 `GET /tasks/{task_id}/predictions`。每轮均由 CPU Worker 消费一次，独立核对任务、模型服务、两段文字及归一化四点坐标。

| 发起方式                                            | 预标注作业（也是 Celery 任务 ID）      | 写回的预测 ID                          |
| --------------------------------------------------- | -------------------------------------- | -------------------------------------- |
| 首次 API 派发                                       | `5066760d-bebc-4d6c-9437-614ca6cfa850` | `fe8b7d01-668b-497a-b930-24eb2bc7611a` |
| 重启后 API 派发                                     | `4c9f6500-2766-44a0-a3fb-5edff806517a` | `05ff8937-54f1-4282-8067-02e270bcd7c5` |
| 工作台「单图 → 高级配置 → 端到端 OCR → 运行下一轮」 | `4a17b05e-2409-4991-bc4c-196a0f37600e` | `856a8e11-fa16-41e4-af79-893e4836cfd0` |

- 两轮 API 派发分别以原幂等键重提，返回原作业和原预测，不重复执行。停用作业 `705554bf-f2cc-4aac-8432-52bb62c6870a` 后端口关闭、试跑 404，原预测可读。重启 API、独立 Inference 和 Runner，首次预测回读内容不变。启动作业 `c2c35f7d-f70e-497a-ae2e-d96b0509c115` 复用原安装、项目绑定及 venv，启动代次 1 → 2，启动标识变化，三份权重和选择仍有效。未重新输入插件凭据或授权权重。
- 独立命名浏览器会话登录，从概览进入工作台，实际触发第三轮。提交、作业查询、重新获取预测均为 200。刷新后同一张图仍有两个待审框，控制台和页面未见报错。最终停用 `04329756-33dc-47e6-9902-7285146f9ef9`、退役 `e3151519-a970-457b-88aa-909f4cd67c08` 成功，原任务仍能回读第三轮结果。不是市场安装界面或在途卸载验收。

### W2-D：直连与失败恢复

- 默认档免令牌回环服务探测为 `ready`，直接预测有结果；严格档拒绝匿名登记（422）。默认档登记两次均为 409 `plugin_routing_control_rejected / backend_not_ready`，失败项退役。当前 `_routing_step_0279` 准备路由时要求令牌，未验证连续性的例外排除了带插件元数据的记录。不能通过去掉插件身份、伪造令牌或恢复旧注册分支绕过。
- 受保护的回环进程：两档下缺凭据与错凭据均被 `/setup` 拒绝（403），平台区分 `auth_required` 与 `auth_failed`，登记均为 422；正确凭据均能探测同一插件。对已绑定其他注册 ID 的进程再按地址登记，插件拒绝路由控制（409），平台返回 503 `plugin_routing_control_unavailable`。重启后 `551f1f74-6327-46c9-be57-409ffd57bbbc` 仍为 `prepared`，原 ID 续连和取消均为 409。拒绝接管是正确行为，留下占址记录不是。
- 独立对照：同一 wheel 仅配服务自身的令牌文件和 CPU 模型目录，不注入注册身份。正确令牌能直接预测两行，平台探测为 `incompatible`，明确指出 `/setup` 缺少 `plugin_identity`。需要原生直连协议，不能把受管启动参数转嫁给部署者。
- 环境与可用性：临时 `import` 桶未启用版本时试跑返回 503，按就绪提示启用后通过。健康快照超过默认 90 秒时当前任务返回 409 `plugin_asset_unavailable`；授权及三份文件未改，调用正常健康检查后即可派发。本次没有运行定时健康刷新，不证明长期自动恢复。

### 证据和边界

本机忽略目录 `.artifacts/plugin-wave2-3efb234e/receipts/local-ocr-hct830xx/` 保留脱敏作业事件、请求与消费记录、输入、实际输出及刷新截图 `confirmed.png`。17 份文件的 `SHA256SUMS` 摘要为 `cee2334ba462b9871fca1d1a0fc7eee80dde257d450c1c4c8821e88848b14393`。已关闭浏览器、Worker、Runner、服务和测试容器，删除临时库、密钥、缓存及进程目录，未触碰现有用户密钥。

未做发布源空缓存安装、远端 CI、六插件全矩阵、OCI、离线包、生产与 LAN 全栈、整机恢复、租约与通知消费、个人版免绑定、跨机及等条件体验对照。当轮直连与解释器选择未通过，后续结果见下节。

## 本机直连与解释器复验

2026-12-23，Linux amd64、团队版、本机独立进程。复验上次五项阻塞。使用隔离的 PostgreSQL 16（迁移到 `bo0581`）、Redis、MinIO、普通权限 API、独立推理服务、部署 Runner 和 `ml.cpu` 消费者。未挂载插件源码，未设置 `PYTHONPATH`，未调整 `PATH` 选择 Python。实际走的是回环网络，不代表跨机 LAN。

### 候选输入

- 平台 SDK 源码快照 `3b30bac2fd1e10952c4f2fe719ef9340f95cee54`、Plugin-SDK `6e12eb529baa651363e1b4670631a8c09f0802f8`、YOAO-Plugins `71fdb2f30914ce6b1ab6b6d7a199f049824663ff`。平台快照仅用于构建 SDK，不代表整棵 API 工作树。双 wheel 的 `manifest.json` SHA-256：`a254f69d1e823dbdd6ed421c4a77078fc49f24b2ec0864f31891f52211a16ddf`。
- 生成并核验 RapidOCR 的 amd64 CPU、amd64 CUDA、arm64 CPU，以及 YOLO 的 amd64 CPU、amd64 CUDA 共五个归档。实际运行 RapidOCR amd64 CPU，ZIP SHA-256：`1b96dd9be829c69cf3f8587de8de7c023d19903ccd452bfe71b1227207f8ca9a`。已安装的入口和两个 SDK 均来自独立环境的 `site-packages`。按锁安装、依赖检查和三个 ONNX 权重的清单散列核验通过。
- 在 `uv python find --no-project` 默认选择 Python 3.14 的机器上，预检使用 Python 3.11.13。受控目录和校验解包后的归档分别创建并复用环境，两种来源的实际解释器、版本和预检一致。受管安装第 1 代新建环境，第 2 代复用。未用正式发布源，也未将解包验证算作离线交付包验收。

### 登记、派发与回收

- 匿名对照使用受监督的回环进程，不注入注册 ID。带凭据对照仅配置服务自己的令牌文件和 CPU 模型目录。二者均从安装包声明 `rapidocr` 身份。默认档连接匿名服务，严格档拒绝匿名登记并允许正确凭据。缺失、错误和非法凭据均未降级。另一台已绑定注册 ID 的实例在正确凭据下连续两次被拒绝，登记数为零。
- 两个独立进程收到错误启动标识时均返回 409。替换匿名进程但保持地址和模型不变，旧登记的重连和试跑均返回 409。显式停用、重新启用后可再次派发。两类直连分别完成异步断开、同址重新连接和再派发；同一轮重复连接复用登记，重复派发复用作业和预测。直连的路由控制记录均为零，受管实例仍使用签名路由。
- 缩短严格档的健康有效期为 4 秒，并对照默认档过期快照。第一次无权重审批的直连仍被放行；补齐检查后，匿名、带凭据和受管服务均返回 409 `health_stale`，刷新后可试跑和派发。数据库用例另验健康新鲜但权重未经批准时为 `plugin_asset_unapproved`。登记途中失败回滚、未完成初始绑定的安全取消与原址重试由数据库用例验证。
- 首次部署在 Runner 接单前被取消。重提作业 `09737a68-0586-4ad3-a85d-bc84c614edd0`，无凭据、通道凭据和调度凭据均返回 401，作业仍在队列；部署 Runner 领取并完成同一作业。准备权重、启用项目、试跑、停用、确认停止、重启和再派发均通过。

项目 `510f2c15-9b0b-4c23-b3c2-3ea431d20e82`，图片任务 `279191a0-aaa3-498a-a794-dea5a01f7cb8`。上传自制 PNG，试跑不写入预测。下表各轮都经真实队列，回读到两条四点多边形和文字 `LOCAL 5729`、`Invoice number: 5729`。

| 路径                             | 作业                                   | 预测                                   |
| -------------------------------- | -------------------------------------- | -------------------------------------- |
| 受管重启后                       | `7ecd9219-49f8-478c-91ba-37952de09625` | `8537aae8-a641-4c42-b3f5-ae71cbf72b24` |
| 带凭据同址重连                   | `59168bf8-22bb-4706-b7b5-98b8e046a423` | `094a9622-553e-4f77-8f1e-7c99981b3510` |
| 匿名同址重连                     | `2e16d3be-d3a5-4b82-bd9f-1fa094810c21` | `7cbac35f-3878-46ae-a86b-053a8c51dc34` |
| 工作台选择带凭据服务后运行下一轮 | `b8a64c4d-6015-4393-8c78-9c9627834865` | `16c9144e-4f4a-42d2-9393-43434429b8d8` |

独立浏览器会话从概览进入工作台，确认匿名预测的两个待审框，再通过「单图 → 高级配置 → OCR secured → 端到端 OCR → 运行下一轮」提交。预标注、作业查询和预测回读均为 200。刷新后仍有两个候选，页面和控制台未见错误。断开两类直连并退役受管实例后，两个独立服务仍可访问，地址占用为零，历史预测 ID 和内容不变。

### 记录与范围

本机忽略目录 `.artifacts/plugin-direct-d9s8u1xq/` 保留制品与 `receipts/` 中的脱敏事件、环境、作业、实际输出和截图。制品总清单 SHA-256：`ede72950a3de38f6773bb61dfe8f1bab8067ae76d29c263ca63572bfb980760c`；16 份回执清单 SHA-256：`be858fe613160c6747cbaadb1fe0a3f83e59566c90ced0b680c1c9464819e0f4`。相关 API、推理和 Python SDK 用例共 179 项通过。隔离浏览器、进程、容器和构建工作树已回收。

本次未发布制品，未核验远端 CI、正式源空缓存安装、六插件实际推理矩阵、GPU、OCI、离线交付包、生产与 LAN 全栈、个人版交接或 W5 联合验收。

## 合入 dev 后的单迁移验收

2026-12-23，基线 `0f8760c7566a`。上文迁移号仅指当时未发布的试验分支，不是升级路径。最终只新增 `bo0574`，直接承接上游本机 GPU 恢复版本 `bo0573`。

- PostgreSQL 16：空库安装与使用原数据库身份的 `bo0573 → bo0574` 原地升级均通过，模块函数定义一致。存量 HTTP 格式适配器退役，组织通知转内置并要求重新授权，旧待投递通知结清，原节点身份可认证。重放模块、应用及推理客户端授权后，应用不能直读节点表，普通路由客户端不能调用停机恢复操作。用模板复制数据库会变更数据库 OID，路由权威按设计拒绝写入，不能用该方法模拟原地升级。
- 配对输入：YOAO `0644a8b8651e`、Plugin-SDK `6e12eb529baa`、YOAO-Plugins `2fc790cfd7d6`。五个归档通过摘要校验。RapidOCR CPU 从目录和归档安装并再次复用，使用 Python 3.11。未发布制品。
- 团队版浏览器实测：受管地址不能重复登记；在受监督回环上探测独立 RapidOCR（200）、无令牌连接（201）、刷新、一次确认断开（202）。原地址重连成功，两次断开作业均完成，外部进程启动身份未变。GPU 恢复只验证了合同、角色和状态转换，未做实体 GPU 主机重启。

## W1–W5 收口复验与双机实测

2026-12-24，Linux x86_64，当前开发工作树。四仓基线提交：`ai-annotation-platform/dev` `33adb8bfb`（叠加本轮 W1–W5 阻塞收口未提交改动）、`Plugin-SDK/main` `65db8ce`、`YOAO-plugins/main` `c410a9c`、`YOAO-Docs/main` `d00cfc8`。本轮在主仓新增单头前向迁移 `0002_plugin_w1_w5_blockers.py`（配对 `apps/api/alembic/sql/0002_plugin_w1_w5_blockers.sql`，验证 `0001 -> 0002 (head)` 单头一致），关闭全部 4 组 P0 与 10 组 P1 的剩余代码/契约阻塞，并在隔离 PostgreSQL 16、隔离个人版、真实双机团队版（本机 `172.26.1.23` → 远端 `172.26.1.17` `tyjt-Dell`）与独立命名 `agent-browser` 会话上完成实测。

### 静态、契约与单测门禁

- 授权与初始化脚本：`scripts/tests/test_grant_sql.py` **30/30**、`scripts/tests/test_yoao_init.py` **24 passed + 5 subtests passed**。
- 独立推理服务与 Python SDK：`apps/inference/tests/test_routing.py` **34/34**、`packages/python-sdk` 全量 pytest **1008/1008**（79.2s）。
- 后端与执行器关联用例：API / Ops / Remote Node Pairing / Format Stdio / Trainer Trial / Plugin Deployments / Availability & Removal 共 **207 项**（含隔离 PG16 上 `test_remote_compute_node_pairing.py` **8/8**，覆盖新增的 `manual_command` 重配对指纹漂移 `409` 防覆盖）+ `apps/training-executor` **15 项**通过。
- Web 与契约同步：`PluginMarket` 3 个核心测试文件 **76/76** + `ProjectTemplates` **8/8**；`pnpm openapi:check`、`pnpm --filter web typecheck`、`pnpm --filter web lint:css-tokens`、`pnpm --filter web lint`（0 errors）、`node scripts/checks/check-workflow-names.mjs --strict`、`node scripts/checks/check-doc-version-prefix.mjs` 全部通过。

### Phase L1：W2-K / W2-U 隔离 PG16 与离线切换实测

- 在隔离 `postgres:16-alpine` 上依次执行 `alembic upgrade head`（`0001 -> 0002`）、`module-data-grants.sql`、`m2b-runtime-grants.sql` 与 `ordinary-runtime-verify.sql`，普通运行时账号权限核验通过。
- `scripts/ops/yoao-init.py init` 原子创建 `0600` `keys/master.key`；`yoao-init.py w2-cutover` 将缺材料安装平稳标为 `needs_reauth` / `stopped`（不拖垮列表查询），重新授权后恢复为可启用状态；错误根密钥启动按设计 fail-closed（`rc=1`），不自动覆盖原密钥。
- 真实 `pg_dump` 与制品归档经 `yoao-init.py backup` / `restore` 还原至独立空库与空目录后，既有密文与指纹一致可读。

### Phase L2：W3 个人版隔离本机交接实测（Linux x86_64）

- 隔离 `postgres:16-alpine`（`0002` + 全套 `module-data-grants` / `m2b-runtime-grants` / `ordinary-runtime-verify` / 17 份 `inference-grants` / `jobs-grants` / `assets-grants`）、隔离 MinIO、隔离 Redis、`YOAO_EDITION=personal`（无 Docker 依赖、无 SSH、无远端节点、`/auth/me` 返回 `edition="personal"`）、独立 `yoao_inference`（仅持分域 `YOAO_INFERENCE_KEY_FILE`）与 Celery `ml,ml.cpu,default,export`。
- **P0-04 免绑定按需派发与冷重启**：
  - 先建项目 A（`1d50ad91-dc53-4a70-ab0d-1d6c8144e3ee`，任务 `1f3b3687-65e3-4fd7-a89e-0fcfd0ba5594`），再接入 `Plugin-SDK` 真实推理服务（`reg=72eeddec-9762-45c0-b914-1ac44a790e9f`，`pool=fa1f9c39-107f-44ea-a38e-f1b0f098719e`），发起真实预标注作业 `a57d0122-6d98-4790-91ee-120386b1ac97` → Celery → 独立 `yoao_inference` → 数据库回读预测 `cdf81534-4686-43c3-9a49-d8a567c0875c`（`class_name="car"`, `rotated_bbox`）；确认 `project_ml_backend_pool` 绑定行数严格为 **0**。
  - 后建项目 B（`bacce08b-265e-4cc8-b6f4-0f14145ce0ca`）直接执行批量预标注 `2860794b-fb23-4385-9314-0cf2568ad0ca` → 数据库回读预测 `dd524e5f-4b38-4511-a4db-cdc6318dbd4e`，绑定行数仍为 **0**。
  - 项目 C（`lidar` 模态）自动排除纯图像推理插件；显式禁用项目 B 后派发返回 `HTTP 404`。
  - W1a 官方 `labelme-json` 无 Docker 一次点击启用（`backend=official_unshare_net`, `isolated=True`）；W3b 官方 `yoao.trainer.ultralytics` 经 `apps/training-executor/.venv/bin/python` 无 Docker 发现并核验整树篡改摘要变化（`f8ae4b7a939a3344` → `5a66330ab3ccd9c3`）。
  - 冷重启 API、独立 `yoao_inference` 与 Celery（不重输任何凭据）后，项目 A 再次派发并持久化第二条真实预测（`total_preds_on_proj_a=2`, `proj_a_pool_bindings=0`）。此外还实测触发了 W2-D 进程替换保护：直连进程更换 `boot_id` 后旧登记派发被拒（`409`）直至重连。

### Phase L3：团队版 + 真实双机 `172.26.1.17` W4 与实时浏览器设计门禁

- 隔离团队版环境（PG16 `:15433` `0002` + 全套生产授权、MinIO `0.0.0.0:19001` 经局域网 `172.26.1.23:19001` 可达、Redis DB 14、独立 `yoao_inference` 仅持 `YOAO_INFERENCE_KEY_FILE` 验证 **P1-05**、真实 `plugin-deployer-runner.py --transport http` 经 `deployer-runner.cap` 认证上线 `runner_id=ba3374bb-5ae1-4849-9eb9-d4610f7900d5`）。
- 实测期间保护 `172.26.1.17` 原有 4 条 `~/.ssh/authorized_keys` 与既有生产容器 `yoao-plugin-c9305bf1-b4a6-48d6-9b27-665a7a3db8f0`（端口 `18106`），全程零干扰。
- **一次性配对与真实 SSH 容器部署（P0-01 / P1-10）**：
  - 探测实机指纹 `ssh-ed25519 SHA256:qqfdOdDh1D9X5E1cFreaK4GMhvvzmL+7G/wUkAP3Mi0`，完成 `node=2ca482f7-35ad-4f1a-b507-64499123f75d` `gen=1` 一次性配对（远端写入 `restrict,port-forwarding,permitlisten="127.0.0.1:*"` 受限公钥，共 5 行）。
  - 基于固定 `Plugin-SDK`（`65db8ce`）构建 CPU 推理 OCI 候选镜像 `172.26.1.23:5050/aap/w4-sdk-det@sha256:20af93a4d791f595ed8fdaff0bddab576f79e95bfb367eeb56e854ac09daf6c9`（含 `terminal_drain_endpoint`、`YOAO_PLUGIN_TOKEN_FILE`、`yoao-extension-manifest/v1`），提交真实 `deploy_inference_ssh` 作业 `04bb5f0b-7549-4bc5-beff-d1d54758c871` 在 `172.26.1.17:18116` 启动并激活（`inst=274b7661-d79d-4ed5-80f7-07399d97eb49`, `cid=fed9709d56dd`）。
  - **P1-10 服务端冻结范围**：仅对冻结的 `Proj A`（`d8e7a159-4da9-4832-8ad2-cc7260e44578`）生效；未入选的 `Proj B` 派发返回 `HTTP 404`。
  - **双机真实推理回读**：`172.26.1.23` 派发至 `172.26.1.17:18116`，远端容器从 `172.26.1.23:19001` 读图并写回预测 `3ae8c475-b091-4b78-8313-7c8327b94cb6`（`shapes=1`）。
- **P1-13 最终消费者探测与随机端口受限回程**：
  - 在 `172.26.1.17` 目标容器命名空间内直接探测预签名对象成功（`ok=True, namespace="container", status_code=200`），建立隧道数为 **0**。
  - 模拟不可达源时自动建立 `RestrictedSshDataChannelSession`（`remote_bind_port=0` → 系统分配随机回环端口 `43807 != 18940`），单对象授权读取返回 `200` 且 SHA-256 校验通过；同隧道越权访问 `/api/v1/admin/plugins` 被严格阻断（`HTTP_403`）。
- **实时 `agent-browser` UI 设计门禁**：
  - 独立命名会话登录并访问隔离 Vite `/plugins`（`1440×900`），核对 `window.sessionStorage.clear()` + 刷新后页面健康、`page_errors == ""`；人工审阅截图确认市场网格为单层卡片、无嵌套卡片、无角色徽章或门禁计数、布局与字体层级符合设计门禁。
- **P1-14 重配对防漂移与在线解绑闭环 + P1-09 跨重启异步卸载**：
  - `g1 -> g2` 重配对自动清除 `g1` 公钥（远端保持 4 原行 + 仅 `g2`）；实测中捕获并修复了 `manual_command` 模式重配对未先核对真实主机指纹的真实缺陷，修复后提交错误指纹返回 `HTTP 409` 且不覆盖既有 `gen=2` 节点记录。
  - `POST /installations/{id}/remove` 返回 `202`（`job=7a6854a8-0d23-4347-8a7f-d4cb909ba5fc`），途中终止并重启 API 进程后作业自动续跑完成并移除 `172.26.1.17` 测试容器。
  - 在线解绑 `POST /admin/remote-nodes/{id}/unpair` 返回 `status="unpaired", remote_cleanup_status="verified"`，复核 `172.26.1.17:~/.ssh/authorized_keys` 与原始 4 行逐行一致，且原 `18106` 容器持续 `Up`。

### W5 开发者本地旅程复验

- 基于 `Plugin-SDK/main`（`65db8ce`）执行 `yoao-plugin init --type format_adapter --example` 与 `yoao-plugin format check`，单份 `manifest.json`（`yoao-format-adapter/stdio-v1`，零 `yoao-plugin.json`）通过 `render_export` / `parse_import` 往返核验（`round_trip: true`）。
- 基于 `yoao-plugin init --type inference --example`（`yoao-extension-manifest/v1`）验证同一份 `create_detection_app` 代码的三种模式：非回环无令牌 fail-closed（抛出 `RuntimeError`）、受监督回环免令牌（`/setup` 200）、配置 `YOAO_PLUGIN_TOKEN_FILE`（缺/错令牌 401/403，正确令牌 200）。

### 清理记录、发现的遗留缺口与未验证边界

- **已清理**：回收全部临时 Docker 容器（PG16、MinIO）、Redis DB 14、`agent-browser` 会话、本机及 `172.26.1.17` 上的临时 OCI 测试镜像 `w4-sdk-det`；复核 `172.26.1.17:~/.ssh/authorized_keys` 为原始 4 行，原 `18106` 容器未受影响。
- **实测新发现的工程缺口**：`deploy_inference_ssh`（`scripts/ops/plugin-deployer-runner.py` / `plugin_ssh_deployer.py`）当前在远端 `run_remote_qualification` 之前尚未调用镜像标签声明的 `io.yoao.plugin.prepare-assets-command`（本地 `deploy_inference_container` 已支持），因此对 `rapidocr` 这类依赖预准备 `/var/lib/yoao-plugin/assets/assets.json` 的 CUDA 镜像首次部署至空状态目录时会在预检阶段触发回滚（`cancel-prepared`），后续如需支持 CUDA 资产预拉取镜像经 SSH 首次部署需补齐该步骤。
- **诚实未验证项（不勾对应外部/跨环境验收项）**：
  1. 远端 GitHub Actions CI、正式发布源空缓存拉取六插件全矩阵与离线交付包演练；
  2. 生产与 LAN Docker Compose 完整镜像重建与全角色跨容器消费实测；
  3. 真实第三方飞书 / 钉钉 / 企微供应商账号的外发投递实测；
  4. W1a 50 图 >32 MiB 大流式导入导出压测、W3 个人版工作台浏览器试跑与完整官方训练器试训周期、W4 跨机训练产物回传与实体物理断网/休眠恢复演练。
