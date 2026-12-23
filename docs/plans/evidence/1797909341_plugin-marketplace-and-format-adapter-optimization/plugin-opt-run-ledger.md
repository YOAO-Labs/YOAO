# Plugin Marketplace & Format Adapter Optimization — Run Ledger

- Plan: [1797909341_plugin-marketplace-and-format-adapter-optimization.md](../../archive/1797909341_plugin-marketplace-and-format-adapter-optimization.md)
- Base trunk: `bdbdbe820` (`origin/dev`)
- Working branch: `ui/plugin-opt`

## Runs

### 2026-12-22 — Initialization & PR-01 Trunk Baseline + Verification

- Isolated worktree environments initialized:
  - `yoao_wt_0afce056643c7cb2_dev` (head `bo0572`, confirmation `0afce056643c7cb2:dev`, API `:8100`, Web `:3100`)
  - `yoao_wt_0afce056643c7cb2_test` (head `bo0572`, confirmation `0afce056643c7cb2:test`)
- **PR-01 Trunk Perf Baseline (`bdbdbe820`)** with 2 real remote HTTP inference fixtures (`172.26.1.23:18991`, `172.26.1.23:18992`) and active `channel_connecting` state on `remote-yolo-a`:
  - `/plugins` (catalog) idle 30s (`super_admin`, `agent-browser`): **15** `GET /api/v1/admin/inference-data-channels?remote_only=true` polling requests; `section[aria-label="远端推理数据通道"]` mounted (`true`).
  - `/plugins?view=enabled` idle 30s (`super_admin`, `agent-browser`): **7** `GET /api/v1/admin/inference-data-channels?remote_only=true` polling requests (before heartbeat expiry); DOM panel mounted (`true`).
- **PR-01 Unit & Static Checks**:
  - `pnpm --filter web test src/api/adminInferenceDataChannels.test.ts src/pages/PluginMarket/InferenceDataChannelPanel.test.tsx src/pages/PluginMarket/PluginGovernanceDetailModal.test.tsx src/pages/PluginMarket/PluginInferenceRuntimeSection.test.tsx src/pages/PluginMarket/PluginMarketPage.test.tsx src/pages/ModelMarket/RegisteredBackendsTab.test.tsx src/pages/ModelMarket/marketUrlState.test.ts` -> **7 files, 108 passed** (15.88s).
  - `pnpm --filter web typecheck` -> **0 errors**.
  - `pnpm --filter web lint:css-tokens` -> **passed**.
  - `eslint` on all 15 touched PR-01 files -> **0 errors** (1 pre-existing unused-var warning in `PluginMarketPage.tsx:323`).
  - `git diff --check` -> **clean**.
- **PR-01 Post-change Perf (`agent-browser`, same isolated environment & fixtures)**:
  - `/plugins` (catalog) idle 30s (`super_admin`): **0** channel requests, DOM panel `false`, 0 console errors.
  - `/plugins?view=enabled` idle 30s (`super_admin`): **0** channel requests, DOM panel `false`.
  - Single-instance Governance Modal (`remote-yolo-a`): **0** channel requests before expand; expanded 4.5s -> **3** `GET /api/v1/admin/inference-data-channels/{registry_id}` polling requests (**0** list requests); closed via `Escape` + 6s idle -> **0** requests.
- **PR-01 Post-change Live (`agent-browser`)**:
  - `super_admin` Governance Modal `remote-yolo-a`: probed (`平台 → 模型：可达`), disconnected (`通道已断开`, `operator_disconnected`), closed with `Escape`.
  - `super_admin` Governance Modal `remote-sam-b`: probed (`平台 → 模型：可达`), saved `target_storage_host = 172.26.1.23:9000` (`直连存储`), verified in Channels Overview that `remote-yolo-a` remained unchanged.
  - `super_admin` `/model-market?tab=registry&registry_view=channels`: both remote instances rendered accurately; browser reload retained `?tab=registry&registry_view=channels` and overview DOM; 0 console errors.
  - `project_admin` (`pm`) deep-link `/model-market?tab=registry&registry_view=channels` -> redirected to `/model-market?tab=registry`, DOM channel panel `false`, **0** channel requests; opened `InstanceDetailSheet` on `remote-yolo-a` -> DOM channel panel `false`, **0** channel requests, 0 console errors.
  - Temporary UI screenshots inspected against Design Gate (flat borders, semantic tokens, no nested cards): `pr01-governance-modal-channel.png`, `pr01-modal-b-storage.png`, `pr01-channels-overview.png`, `pr01-pm-sheet.png`.
  - Environment note: `dev:worktree --mode dev` does not boot the optional `apps/inference` GPU authority service (`super_admin` `/admin/ml-integrations/all` returns 503) or a live SSH Runner node; `super_admin` `InstanceDetailSheet` single-instance expand and SSH authorization flows are additionally proven by unit tests (`RegisteredBackendsTab.test.tsx`, `InferenceDataChannelPanel.test.tsx`).
- **PR-01 Commit**: `4bfdfe86b` (`feat(plugins): 将远端推理数据通道迁至实例详情与模型市场注册页 (PR-01)`).

### 2026-12-22 — PR-04b Trunk Baseline + Implementation + Verification

- **PR-04b Trunk Perf Baseline (`bdbdbe820` / `4bfdfe86b`, unmodified backend)** on 200 committable image tasks against isolated `yoao_wt_0afce056643c7cb2_test` with real counting Bearer HTTP adapter (`172.26.1.23`):
  - `raw_file_bytes`: `62,711 B`
  - `preflight_calls`: `1` (`83,844 B`)
  - `worker_calls`: `200`, `worker_bytes`: `16,768,800 B` (~16.0 MiB), `worker_elapsed_ms`: `34,570.8 ms`
  - `annotations_committed`: `200 / 200`, `batch_status`: `completed`
  - `tracemalloc_peak_kib`: `15,748.1 KiB`
- **PR-04b Post-change Perf (same 200-item benchmark & isolated test DB)**:
  - `preflight_calls`: `1` (`83,844 B`)
  - `worker_calls`: `1` (200x reduction), `worker_bytes`: `83,844 B` (200x reduction), `worker_elapsed_ms`: `23,099.5 ms`
  - `annotations_committed`: `200 / 200`, `batch_status`: `completed`
  - `tracemalloc_peak_kib`: `17,039.7 KiB` (released in `finally` at end of execution; no cross-batch cache)
- **PR-04b Unit & AST Boundary Checks** (`pnpm dev:worktree -- exec --mode test -- sh -c 'cd apps/api && .venv/bin/python -m pytest tests/test_mask_format_import_batch.py tests/test_mask_format_boundary.py tests/test_format_adapter_v2.py tests/test_builtin_format_governance.py -v'`):
  - **53 passed in 30.48s** (`test_mask_format_import_batch.py` 11/11, `test_mask_format_boundary.py` 15/15, `test_format_adapter_v2.py` 15/15, `test_builtin_format_governance.py` 12/12).
- **PR-04b Live Celery Verification** (`dev:worktree -- up --mode dev --with-worker`, real `worktree-0afce056643c7cb2-dev@local` Celery worker on `media` queue, real MinIO upload + presigned PUT + Bearer v2 HTTP adapter):
  - Scenario 1 (200 committable tasks): `status=completed`, `preflight_parse_calls=1` (`84,643 B`), `celery_worker_parse_calls=1` (`84,643 B`), `annotations_committed=200`.
  - Scenario 2 (60 tasks, mid-flight cancel + `POST .../resume`): cancelled after 8 committed (`attempt1_parse_calls=1`), resumed via Celery (`resume_parse_calls=1`), `final_status=completed`, `final_annotations=60`, `duplicate_task_annotations=0`.
  - Note: No-token LAN path will be re-verified after integration with `PR-04a` as specified in the plan.

### 2026-12-22 — PR-02 Built-in Format Governance Migration + RBAC Consolidation

- **PR-02 Pre-change Perf Baseline (`590ddd428`, isolated `dev:worktree --mode dev`, `agent-browser`)**:
  - `/plugins` catalog: `插件目录 36`, `已启用 13`, `builtinCards = 11` (11 built-in formats + 2 optional active inference fixtures in dev DB; on fresh DB with 0 optional plugins, baseline enabled count is `11`).
  - `/plugins?view=enabled`: `builtinCards = 11`, `totalCards = 13`.
  - `/plugins?tab=governance`: `totalRows = 25`, `builtinRows = 11`.
  - `GET /api/v1/plugins/instances` (`pm`): `17` total, `11` built-in format rows.
- **PR-02 Unit & Static Checks**:
  - Web: `pnpm --filter web test src/pages/Settings/SystemSettingsSection.test.tsx src/pages/Settings/SettingsPages.test.tsx src/pages/PluginMarket/BuiltinFormatPlugins.test.tsx src/pages/PluginMarket/PluginMarketPage.test.tsx src/components/mask-formats/MaskFormatImportWizard.test.tsx src/components/predictions/PredictionImportWizard.test.tsx src/pages/Dashboard/ExportModal.test.tsx src/pages/Projects/data-manager/DataManagerTaskActions.export.test.tsx` -> **8 files, 86 passed** (15.89s).
  - `pnpm --filter web typecheck` -> **0 errors**.
  - `pnpm --filter web lint:css-tokens` -> **passed**.
  - API (`yoao_wt_0afce056643c7cb2_test`): `.venv/bin/python -m pytest tests/test_builtin_format_governance.py tests/test_plugins_marketplace.py -v` -> **49 passed** (17.53s).
- **PR-02 Post-change Perf & Live (`agent-browser`, isolated `dev:worktree --mode dev`)**:
  - `/plugins?tier=builtin&mode=builtin&plugin=builtin.format.coco` -> cleaned URL to `/plugins`; `插件目录 25`, `已启用 2`, `builtinCards = 0`; zero optional plugins state verified in unit (`已启用 0`, 「尚未启用任何插件」).
  - `/plugins?tab=governance` (`admin`): `totalRows = 14`, `builtinRows = 0`.
  - `/plugins?tab=instances` (`pm`): `totalRows = 6`, `builtinRows = 0`.
  - `/settings/system?tab=imports` (`admin`): tab「数据导入与格式」, `11` built-in families outside `<form>` (`cocoOutsideForm = true`), YOLO switch checked & disabled (`training:ultralytics-yolo`).
  - Draft isolation & search (`admin`): edited `单次连接器导入文件数上限` (`50000` -> `50001`, `有 1 项未保存更改`), searched `nuScenes` (matched `nuScenes`, hid `COCO`), cleared search, confirmed disabling `COCO` -> `cocoChecked = false`, draft preserved (`50001`), batch form dirty delta = **0** (`有 1 项未保存更改` unchanged).
  - Project `/formats` while `COCO` disabled: `export` (`count=9, has_coco=False`), `import annotations` (`count=11, has_coco=False`), `import predictions` (`count=5, has_coco=False`); `pm` `POST /api/v1/plugins/instances/format_adapter/{coco,coco-frames-seg,voc,png-mask}/start` all returned HTTP `403` (`builtin_format_super_admin_only`).
  - DataManager export modal (`admin`): `COCO` absent, `YOLO` present, clicked「接入自定义格式插件」-> modal closed (`modalOpen = false`) and navigated to `/plugins?cat=format_adapter`. Re-enabled `COCO` -> `RESTORED_FORMATS: 10, has_coco = True`.
  - Role direct-link checks: `pm`, `anno`, `viewer` visiting `/settings/system?tab=imports` all redirected to `/settings/profile`; `anno` and `viewer` on `/plugins` saw `0` built-in formats.
  - Design Gate screenshots inspected: `admin-plugins-catalog.png`, `admin-settings-imports.png`, `admin-settings-builtin-formats.png`, `admin-dm-export-modal.png` (flat divided rows, zero nested cards, semantic tokens).

### PR-03 — 按功能域重组市场，按需加载运行态

- **Pre-change Baseline (`4b922f249`, built `apps/web/dist`, 5 cold runs via `pr03_perf_probe.py`)**:
  - Cold `/plugins` catalog: `3,696,870 B` decoded JS (54 files), median `1686.6 ms` (range `1675.1–1689.8 ms`, incl. 1200ms settle), `/api/v1/admin/ml-integrations/*`: `1/run` (`plugins/installations`), `/api/v1/settings/plugins`: `1/run`, closed heavy modals mounted in JSX: `12`.
  - Cold YOLO README: `3,696,870 B` decoded JS (54 files), median `1341.0 ms` (range `1332.0–1345.7 ms`, incl. 1200ms settle), `/api/v1/admin/ml-integrations/*`: `5/run` (`runtime-snapshot`, `gpu-resources`, `topology`, `all`, `overview`).
  - Diagnostic bundle size: `PluginMarketPage` chunk `504.28 kB` (`index.js` `741.55 kB`).
- **Unit & Lint**:
  - `pnpm --filter web test src/pages/PluginMarket/PluginMarketPage.test.tsx src/pages/PluginMarket/ActiveThemePluginHost.test.tsx src/pages/PluginMarket/PluginGovernanceDetailModal.test.tsx src/pages/PluginMarket/PluginInferenceRuntimeSection.test.tsx src/pages/ModelMarket/RegisteredBackendsTab.test.tsx src/pages/ModelMarket/marketUrlState.test.ts` → **110/110 passed** (7 test files).
  - `pnpm --filter web typecheck` → **0 errors**.
  - `pnpm --filter web lint:css-tokens` & `pnpm --filter web lint` → **0 errors**.
  - `pnpm --filter web build` → **succeeded** (`PluginDetailView` `60K`, `PluginGovernanceTable` `15K`, `index` `704K`).
- **Perf (Post-change, built `apps/web/dist`, 5 cold runs via `pr03_perf_probe.py`)**:
  - Cold `/plugins` catalog: **`3,357,661 B`** decoded JS (50 files, **-339,209 B / -9.2%**), median `1697.3 ms` (range `1688.3–1842.2 ms`, within larger sample range `153.9 ms`; note +10.7 ms delta << 153.9 ms range), `/api/v1/admin/ml-integrations/*`: **`[0,0,0,0,0]`**, `/api/v1/settings/plugins`: **`[0,0,0,0,0]`**, closed dialogs mounted: **`[0,0,0,0,0]`**.
  - Cold YOLO README: **`3,616,234 B`** decoded JS (56 files, **-80,636 B / -2.2%**), `/api/v1/admin/ml-integrations/*`: **`[0,0,0,0,0]`**, `/api/v1/settings/plugins`: **`[0,0,0,0,0]`**.
- **Live (`agent-browser` on isolated `dev:worktree` `:3100`)**:
  - Employee (`anno`): domain order `["外观与工作台预设","通知与协作","数据与格式扩展","AI 推理与训练"]`; toggling `GitHub` theme ON injects `#yoao-active-theme-plugin` (`1629` chars) and persists `ui.active_theme_plugin = "yoao.theme.github"`; SPA navigation `/plugins -> /overview` and hard reload on `/settings/profile` both retain `#yoao-active-theme-plugin`; toggling OFF removes style and persists across reload.
  - Project Admin (`pm`): manager domain order `["AI 推理与训练","数据与格式扩展","通知与协作","外观与工作台预设"]`, no `连接已有服务` button.
  - Super Admin (`admin`): manager domain order, `0` closed dialogs on load, `连接已有服务` opens `FormatAdapterConnectModal` (`接入格式适配器端点`) and `Escape` restores focus to `连接已有服务`; `Ultralytics YOLO` README → `部署与启动` (`pTab=setup`) renders `实例就绪检查与运行态入口` with Model Market deep links (`instance_id=11111111-1111-4111-8111-111111111101`, `registry_view=gpu`, `registry_view=projects`, `tab=registry`) and collapsible `远端推理数据通道`; `宿主机容器部署` opens `PluginDeployModal` and `Escape` restores focus.
  - Design Gate screenshots inspected: `admin-plugins-domains.png`, `pm-plugins-domains.png`, `admin-connect-modal.png`, `admin-ultralytics-yolo-setup.png`, `admin-deploy-modal.png` (flat divided sections, single-layer cards, zero nested card chrome, semantic tokens).

### 2026-12-22 — PR-04a 局域网接入、可选认证与安装身份

- **Alembic Migration (`bo0573` ← `bo0572`)**:
  - Added `apps/api/alembic/sql/0573_format_adapter_lan_auth_and_installation_identity.sql` and `apps/api/alembic/versions/0573_format_adapter_lan_auth_and_installation_identity.py`; applied cleanly to both `yoao_wt_0afce056643c7cb2_test` and `yoao_wt_0afce056643c7cb2_dev`.
  - Adds `auth_method` (`'none' | 'token'`), unique `installation_id uuid`, idempotency table `yoao_labeling_v1.format_adapter_idempotency` (`REVOKE ALL FROM PUBLIC`), `adapter_installation_id` & `adapter_revision` on `public.mask_format_imports`, and `format_adapter_loopback_host_allowlist` setting key; preserves `SECURITY DEFINER`, fixed `search_path`, function owner, and minimal `EXECUTE` grants; clears residual hashes on retired rows and validates `ck_format_adapter_plugins_auth_state` across all historical rows.
- **Pre-change Baseline (`bb9321583`)**:
  - Direct connect required pre-configuring allowlists in Settings + HTTPS/allowlist + mandatory Bearer token + `FORMAT_ADAPTER_ENCRYPTION_KEY`, and had no `installation_id` freeze across import/export snapshots.
- **Unit, Static & Contract Checks**:
  - API (`yoao_wt_0afce056643c7cb2_test`): `pytest tests/test_mask_format_boundary.py tests/test_format_adapter_v2.py tests/test_format_adapter_export.py tests/test_inference_egress_governance.py tests/test_plugins_marketplace.py tests/test_format_adapter_address_connect.py` → **114/114 passed** (LAN dual-switch matrix, strict allowlists, SSRF metadata/IPv6 transition/NAT64/6to4/Teredo/SIIT/rebinding/redirect, container loopback hint, idempotency, concurrent reconnect 1-winner race, restricted LOGIN role direct-table-denied + functions-work + retire wipe, same-version endpoint swap & missing-identity rejection for both import and export).
  - Web: `pnpm --filter web test src/pages/PluginMarket/FormatAdapterConnectModal.test.tsx src/pages/Settings/PluginSecuritySettingsSection.test.tsx src/pages/PluginMarket/PluginMarketPage.test.tsx src/api/client.test.tsx` → **55/55 passed**.
  - `pnpm openapi:check` → **passed**; `packages/python-sdk` `pytest tests/test_openapi_contract.py` → **15/15 passed**; `pnpm --filter web typecheck` → **0 errors**; `pnpm --filter web lint` → **0 errors**.
- **Live & Perf (`agent-browser` + real Celery worker on isolated LAN `dev:worktree` `:8100/:3100`, NO Runner, NO `FORMAT_ADAPTER_ENCRYPTION_KEY`)**:
  - Deep link `/plugins?register=format_adapter`: **1** required visible input (`服务地址`), **0** pre-connect Settings jumps, **0** platform logouts on upstream 401/403 (`plugin_auth_required` / `plugin_auth_failed`).
  - Connected real standalone v2 adapter (`127.0.0.1:18092`, no token) with 1 field; verified LAN IP (`172.26.1.23:18092`) inspect `200 ready` and v1 adapter (`127.0.0.1:18093`) connect `201 auth_method="none"`.
  - Token-protected adapter (`127.0.0.1:18094`): auto-expanded & focused token input on `plugin_auth_required`, wrong token → `plugin_auth_failed` (0 platform logouts), right token without encryption key → `503 FORMAT_ADAPTER_ENCRYPTION_KEY`.
  - **50-image real Celery import** (`lan-labelme-live`, no token): **50/50 committed**, worker `/import/parse` calls = **1** (re-verifying `PR-04b` single-parse on LAN no-token path), all `auth_headers == None`.
  - **Real Celery export** (`POST /api/v1/projects/{pid}/export?targets=lan-labelme-live`): `status=completed`, `export_render` delta = **1**, all `auth_headers == None`, ZIP downloaded & verified (`item_000.json`, `item_001.json`, `item_002.json`, etc.).
  - **Live reconnect & disconnect**: reconnecting retired adapter required `replace_existing` + `expected_installation_id` + `expected_revision` and minted fresh `installation_id`; retiring hid `lan-labelme-live` from project `/formats` while standalone service on `:18092` remained healthy (`GET /health -> 200`).
  - Design Gate screenshots inspected: `pr04a-connect-modal.png`, `pr04a-connect-identified.png`, `pr04a-connect-auth-required.png` (flat layout, semantic tokens, no nested cards).

### 2026-12-22 — PR-05 平台自定义目录与旧记录迁移

- **Alembic Migration (`bo0574` ← `bo0573`) & Runtime Grants**:
  - Added `apps/api/alembic/sql/0574_custom_plugin_catalog.sql` and `apps/api/alembic/versions/0574_custom_plugin_catalog.py`; applied cleanly to both `yoao_wt_0afce056643c7cb2_test` and `yoao_wt_0afce056643c7cb2_dev`.
  - Created `yoao_settings_v1.custom_plugin_catalog_entries` (`REVOKE ALL FROM PUBLIC`, `source_tier = 'third_party'` CHECK) and 4 `SECURITY DEFINER` routines (`list`, `get`, `upsert`, `delete` with `expected_revision` & idempotency).
  - Updated `infra/docker/m2b-runtime-grants.sql`, `infra/docker/ordinary-runtime-verify.sql`, and `infra/docker/module-data-grants.sql` (`scripts/tests/test_grant_sql.py` 30/30 passed).
  - Explicitly mounted `app.api.v1.admin_plugins` at `/api/v1/admin/plugins` in `apps/api/app/assembly/modules/platform.py` (verified exact paths `GET /api/v1/plugins/custom-catalog`, `POST /api/v1/admin/plugins/custom-catalog`, `DELETE /api/v1/admin/plugins/custom-catalog/{catalog_id}` with 0 duplicate `/plugins` prefix).
- **Pre-change Baseline (`a5c5105e4`, `agent-browser` 2 sessions)**:
  - Session A (`admin`) added manual entry `corp.format.legacy-demo` → written only to browser `localStorage["yoao:plugin-market:custom-catalog:v1"]` (`count=1`).
  - Fresh blank Session B (`admin`) → `hasLegacyText=false`, `localStorageValue=null` (100% lost across browsers).
- **Unit, Static & Contract Checks**:
  - API (`yoao_wt_0afce056643c7cb2_test`): `pytest tests/test_custom_plugin_catalog.py tests/test_plugins_marketplace.py` → **42/42 passed** (RBAC 403 for pm/anno/viewer on writes, all-role read, idempotency, 409 revision conflict, official/builtin alias conflict, sensitive query/fragment/field rejection, theme rejection, manual info-only homepage isolation, official sync preservation, restricted LOGIN role direct-table-denied + functions-work).
  - Web: `pnpm --filter web test src/pages/PluginMarket/PluginMarketPage.test.tsx src/pages/PluginMarket/UrlPluginInstallModal.test.tsx` → **51/51 passed**.
  - `pnpm openapi:check` → **passed**; `pnpm codegen` → **passed**; `packages/python-sdk` `pytest tests/test_openapi_contract.py` → **15/15 passed**; `pnpm --filter web typecheck` → **0 errors**; `pnpm --filter web lint` → **0 errors**; `pytest scripts/tests/test_grant_sql.py` → **30/30 passed**.
- **Live & Perf (`agent-browser` 2 isolated sessions on `dev:worktree` `:8100/:3100`)**:
  - Legacy `localStorage` seeded with 3 entries (`acme.live.one`, `acme.live.two` homepage-only, `acme.live.conflict` pre-existing at rev 1).
  - Non-super-admin (`anno`): `hasBanner=false`, `hasLegacyOne=false`, **0** auto-uploads, `lsLen=3` untouched, personal theme (`yoao.theme.github`) preserved across catalog operations.
  - Super-admin (`admin`): saw migration strip, opened `LegacyCustomCatalogMigrationModal`, unchecked `acme.live.two`, published selected → `acme.live.one` published & removed from localStorage, `acme.live.conflict` reported 409 conflict with 「按修订 #1 覆盖重试」 button → retried & upgraded to rev 2 → only unselected `acme.live.two` remained in localStorage.
  - Blank Session B (`pm`): `hasOne=true`, `hasConflictV2=true`, `hasTwo=false`, `hasBanner=false`, detail page read-only (`hasRemoveBtn=false`).
  - Admin UI delete of `acme.live.one`: removed from API catalog while unselected localStorage entry & personal theme remained intact.
  - Parallel network waterfall verified in API logs (`GET /plugins/catalog`, `GET /plugins/custom-catalog`, `GET /plugins/catalog-status` issued concurrently; **0** extra serial round-trips, **0** lost published items, **0** leaked unselected items, **0** sensitive fields stored).
  - Design Gate screenshots inspected: `pr05-admin-banner.png`, `pr05-migration-modal.png`, `pr05-migration-conflict.png`, `pr05-custom-detail.png` (flat divided rows, semantic badges, zero nested cards; fixed manual custom entry normalizedSource so manual entries show `manual:<id>@v<ver>` instead of synthesized `github:yoao-labs/...`).
