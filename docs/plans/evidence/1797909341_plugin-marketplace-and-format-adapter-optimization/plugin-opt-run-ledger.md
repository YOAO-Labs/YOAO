# Plugin Marketplace & Format Adapter Optimization — Run Ledger

- Plan: [1797909341_plugin-marketplace-and-format-adapter-optimization.md](../../1797909341_plugin-marketplace-and-format-adapter-optimization.md)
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
