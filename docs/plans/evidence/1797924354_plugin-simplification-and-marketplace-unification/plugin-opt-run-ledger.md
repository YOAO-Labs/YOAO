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
