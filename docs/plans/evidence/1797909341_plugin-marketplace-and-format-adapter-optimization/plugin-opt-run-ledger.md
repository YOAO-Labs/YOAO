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
