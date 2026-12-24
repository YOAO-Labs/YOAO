# 插件机制全栈扩展与工作台 UI 升级 — 执行台账

- Plan: [1798084595_plugin-ui-and-extension-upgrade.md](../../1798084595_plugin-ui-and-extension-upgrade.md)
- Main repo base: `1f38f01dd` (`dev`, 2026-12-24)
- Sibling repo bases:
  - `third-party/YOAO-Plugins`: `main` `c410a9c`
  - `third-party/YOAO-Docs`: `main` `f6ffc35`

## Runs

### PR-U1 — 参数展示与服务池指纹隔离

- **Cross-repo commits**:
  - Main repo (`dev`):
    - `541dd995d` `feat(inference): isolate x-ui param annotations from pool fingerprints`
    - `3734870cc` `feat(web): support interactive param UI hints and toolbar partitioning`
    - Documentation, `CHANGELOG.md`, plan checkboxes, and this ledger committed on `dev` on top of `68de36acf`.
  - `third-party/YOAO-Plugins` (`main`): `ebccda0` `feat(sam3): declare model-level primary UI hints on interactive seg params`
  - `third-party/YOAO-Docs` (`main`): `d99624e` `docs(inference): document x-ui param hints and toolbar partitioning`

- **Unit & Contract Checks**:
  - Inference unit suite (`PYTHONPATH=apps/inference/src apps/api/.venv/bin/pytest apps/inference/tests/`): **284 passed in 2.06s** (`test_pool_capability.py`, `test_capabilities.py`, `test_health.py` covering `/setup` → `extract_capabilities` → `capability_fingerprint` → health reconciliation, single-model fallback without merging top-level `params`, multi-model, pure `x-ui-*` hint invariance, real type/enum/min/required drift, `x-ui-*` property names / `default` / `const` / `enum` / `examples` / variants preservation, and all 15 golden snapshots in `apps/inference/tests/fixtures/pool_capability_legacy.json`).
  - Frozen pool snapshot audit (read-only against all 6 existing `ml_backend_service_pools` rows in local dev Postgres covering `sam3`, `yolo`, `rapidocr`): **6/6 SHA-256 fingerprints identical** before and after the change (`sam3`: `13a730c205d235f2505a0966fdd3199227ea2f35ea0e059adeb0fc62001e3724`, `yolo`: `d7dea19b8ef41e165f4fca56211843028dac4f74d7929c8f157eaa1885d5418a`, `rapidocr`: `2b47e67b4fa2609f26111584f9bab6113e53c8a7521457414fa16a8730472276`); no offline backfill needed.
  - Disposable Postgres transaction suite (`yoao_pr_u1_unit_test`, created and dropped cleanly): `apps/api/tests/test_inference_health_transactions.py` **8 passed in 18.14s**.
  - `YOAO-Plugins` SAM3 setup tests (`plugins/inference/sam3/tests/test_setup_protocol_v2_models.py` + `test_setup_variants.py`): **22 passed in 0.51s**; real `sam3_main.setup()` with vs without `x-ui-*` hints produces identical SHA-256 fingerprint `13a730c205d235f2505a0966fdd3199227ea2f35ea0e059adeb0fc62001e3724`.
  - Web targeted Vitest suites (`SchemaForm/index.test.tsx`, `interactiveParams.test.ts`, `useMLCapabilities.test.ts`, `useInteractiveAI.params.test.tsx`, `InteractiveToolBar.test.tsx`): **5 files passed, 33 tests passed** (covering all 4 static widgets `slider`/`segmented`/`select`/`switch`, invalid/mismatched hint fallback, cross-partition merge without wiping other-partition keys, model-level priority without merging top-level `params`, and exemplar `score_threshold` initial omission / debounced rerun / reset omission).
  - Web static checks: `pnpm --filter web typecheck` **PASS**, `pnpm --filter web lint` **PASS** (0 errors), `pnpm --filter web lint:css-tokens` **PASS**.

- **Live Verification** (isolated `dev:worktree --mode e2e` worktree with disposable Postgres DB, Redis container, MinIO buckets, local API + Vite + `FixtureInferenceServices`, fresh named `agent-browser` session `pr-u1-live-verify`, role `super_admin`, 0 browser console/page errors):
  - **Pool fingerprint invariance on live upgrade**: Connected real SAM3 `/setup` (without `x-ui-*`) → ran real `POST /health` → recorded pool fingerprint `13a730c205d235f2505a0966fdd3199227ea2f35ea0e059adeb0fc62001e3724` (`enabled=true`, `traffic_state=active`) → switched SAM3 `/setup` to model-level `x-ui-*` hints on `sam3-interactive-seg.params.properties.simplify_tolerance` → ran real `POST /health` and `POST /capabilities/refresh` → verified pool fingerprint unchanged (`13a730c205d235f2505a0966fdd3199227ea2f35ea0e059adeb0fc62001e3724`), `enabled=true`, `traffic_state=active`, and `x-ui-*` hints exposed in `/capabilities`.
  - **Project A (hinted SAM3)**:
    - `smart-point` quick capsule renders `simplify_tolerance` in `interactive-toolbar-primary-params` and omits `score_threshold`.
    - Expanded panel + 「模型与参数」 partitions `simplify_tolerance` into primary and `score_threshold` into advanced without duplication; `Escape` dismisses expanded panel cleanly.
    - Edited `simplify_tolerance=3.5` (primary) and `score_threshold=0.65` (advanced):
      - `smart-point` click → `/interactive-annotating` forwarded `type="point"`, `model_id="sam3-interactive-seg"`, `simplify_tolerance=3.5`, `score_threshold=0.65`.
      - `smart-box` drag → forwarded `type="interactive_box"`, `simplify_tolerance=3.5`, `score_threshold=0.65`.
      - `exemplar` switch → `interactive-toolbar-primary-params` absent, single `exemplar-threshold` control visible; exemplar drag forwarded `type="exemplar"`, `simplify_tolerance=3.5`, and omitted `score_threshold`.
    - Full page reload → persisted preferences read back `simplify_tolerance="3.5"` and `score_threshold="0.65"`.
  - **Project B (unhinted exemplar plugin)**:
    - Expanded panel shows 0 primary param fields, 1 `exemplar-threshold` control, `simplify_tolerance` in advanced, and no duplicate `score_threshold`.
    - Initial exemplar box drag omitted `score_threshold`; dragging threshold slider to `0.75` triggered debounced rerun with `score_threshold=0.75`; clicking reset triggered debounced rerun omitting `score_threshold`.
  - **Visual Design Gate (temporary screenshots inspected; zero nested cards or redundant container borders/backgrounds/shadows in light and dark themes)**:
    - `pr-u1-smart-point-capsule-light.png`
    - `pr-u1-smart-point-panel-light.png`
    - `pr-u1-smart-point-panel-dark.png`
    - `pr-u1-unhinted-exemplar-light.png`
  - **Environment retirement**: Killed temporary test plugin daemon, closed `pr-u1-live-verify` browser session, ran `dev:worktree -- stop --mode e2e` and `destroy --mode e2e`, removed temporary worktree and pruned Git metadata. Verified zero leftover `yoao-wt-*` Redis containers, zero `yoao_wt_*` / `yoao_pr_u1_*` databases, and zero temporary worktrees.

- **Performance Comparison (`对照`)**:
  - **Production Chromium (authoritative gate)**: Linux x86_64, HeadlessChrome 159, Vite production build (`mode=production`), warmed up, interleaved A/B (5 rounds × 20 tool switches = 100 samples/side via `flushSync` user click → React commit; 20 timed 30-param mounts after 5 warmups verifying all 30 `[data-testid^="schema-field-"]` controls mounted):
    - Pure `partitionInteractiveParamsSchema` (10 rounds × 500 calls): SAM3 (4 params) median **0.0006 ms** (p95 0.0010 ms); 30 params median **0.0082 ms** (p95 0.0098 ms).
    - 20 tool switches (`SAM3_WITHOUT_HINTS` vs `SAM3_WITH_HINTS`): baseline median **5.9 ms** (p95 7.6 ms) vs treatment median **6.8 ms** (p95 8.6 ms), median delta **+0.9 ms** (gate `<= 3.0 ms`: **PASS**).
    - 30-parameter full mount (6 primary + 24 advanced across `slider`/`segmented`/`select`/`switch`): median **4.5 ms** (min 4.1 ms, p95/max 5.1 ms; gate `<= 16.0 ms`: **PASS**); single-param update median **1.3 ms** (p95 9.1 ms).
  - **jsdom cross-check (React dev build + Vitest `<Profiler>`)**:
    - Pure `partitionInteractiveParamsSchema`: SAM3 median **0.0011 ms**; 30 params median **0.0111 ms**.
    - Interleaved 20 tool switches (100 samples/side): React `<Profiler>` commit baseline **2.56 ms** → treatment **3.23 ms** (**+0.67 ms**, gate `<= 3.0 ms`: **PASS**); wall delta **+0.75 ms**.
    - Note: jsdom 30-param full mount measured 32.27 ms median due to React dev-mode + jsdom DOM emulation overhead (~7× slower than real Chromium production Blink/V8).
