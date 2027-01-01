# Plugin-SDK 回迁主仓执行台账

本台账按 `docs/plans/README.md` 记录各切片（`PR-1` 至 `PR-6`）的本地与隔离验收证据。仅记录实测通过的本机检查，不以本地验收替代远端 GitHub Actions、生产 OIDC 或归档确认。

## 2027-01-01 · 基线与前置核验

- 四仓远端默认分支基线实测：
  - `YOAO-Labs/YOAO@dev`: `f0165ee8c0105fc351c725c3b1673682fad18d3c`
  - `YOAO-Labs/Plugin-SDK@main`: `b632fe8a6585c79b4d329ef1022c17df7de89697`
  - `YOAO-Labs/YOAO-Plugins@main`: `fdc92a5f48357c87ac0a55dda435f98607ed720f`
  - `YOAO-Labs/YOAO-Docs@main`: `b657ed6c11e2947a139e953577a8c5799ebd08ce`
- 旧仓 `YOAO-Labs/Plugin-SDK` Release `v0.4.0`（`8ff43d7e9c74`）含 `SHA256SUMS`、`yoao-plugin-sdk-0.4.0.tgz`、`yoao_plugin_sdk-0.4.0-py3-none-any.whl`、`yoao_plugin_sdk-0.4.0.tar.gz`；消费者锁 `YOAO-Plugins/scripts/first-party-requirements.lock` 固定 `yoao-plugin-sdk==0.4.0` 与 `yoao-sdk==0.23.2`。
- 维护者确认未发布版本：插件 SDK 双包 `0.5.0`（`PR-1`），平台 `yoao-sdk` `0.24.0`（`PR-2`）。
- `YOAO#300` 活跃旧登记 `root=309` 对应联测 `run 53137414852` 全部 32 项双轨作业已在上述四仓基线通过，待维护者授权走 `sdk-rollout.yml (mode=refresh, root=309)` 收口。

## 2027-01-01 · PR-1 本地验证 (`feat/plugin-sdk-repatriation-pr1`)

- 源码导入：`packages/plugin-sdk-python` 与 `packages/plugin-sdk-js`（`0.5.0`），清理 331 处未受保护解释性注释，Ruff `0.15.22` 与 Prettier 全量格式化通过。
- 静态与契约检查：
  - `pnpm install --frozen-lockfile`: PASS（6 个工作区包）
  - `node scripts/ci/test-suite-inventory.mjs`: `unmapped: []`（14 个测试根，含 `packages/plugin-sdk-python/tests`）
  - `node scripts/checks/check-workflow-names.mjs --strict`: 全部合规
  - `node scripts/checks/check-adr.mjs`: `ADR check OK (224 files, 1 → 224)`
  - `node scripts/checks/check-dead-links.mjs`: 243 个 Markdown 文件零死链
  - `uv run --script scripts/checks/check_comments.py`: `0 new explanatory comment(s)`
  - `PYTHONPATH=scripts/ci:scripts/ops apps/api/.venv/bin/python -m pytest -q scripts/tests/test_sdk_version.py scripts/tests/test_verify_ci_verdict.py scripts/tests/test_plugin_image_recipes.py`: `39 passed`
  - `node --test scripts/tests/plan-ci.test.mjs`: `15 passed, 0 failed`
  - `cd apps/api && .venv/bin/python -m pytest -q tests/test_format_adapter_stdio.py -k "not test_api_official_labelme"`: `10 passed, 1 skipped`（跳过项为需本地 Postgres 的 DB 集成用例，未改写开发库）
- 仓外离线制品矩阵（`scripts/ci/test-sdk-distributions.py --monorepo-plugin-sdk`）：
  - Python `3.12` + Node `22`: `core` `72/72`、`mask` `41/41`、`inference` `399/399`、`javascript` `25/25`（含 `sandbox-bridge.test.mjs`、`esbuild`、`zip`/`unzip` 与 `yoao-plugin-js validate`），0 skipped
  - Python `3.11`: `core` `72/72`、`mask` `41/41`、`inference` `399/399`，0 skipped
  - Python `3.10`: `core` `72/72`、`mask` `41/41`、`inference` `399/399`，0 skipped
  - 旧轨道默认模式 `python3.11 scripts/ci/test-sdk-distributions.py`（保留 `plugin-tests` PyPI 锁）：PASS（25.82s）
- 待远端验收项：GitHub Actions `CI / Plugin SDK 3.10|3.11|3.12` 与 `CI / Verdict` 实跑耗时与分位数统计。

## 2027-01-01 · PR-2 本地验证 (`feat/plugin-sdk-repatriation-pr2`)

- 协议与版本变更：
  - `packages/python-sdk/src/yoao/_version.py` 升至 `0.24.0`，同步 4 份 `uv.lock`（保留 `plugin-tests` 旧 PyPI 锁直至 PR-5）。
  - 格式适配器契约迁移至 `packages/python-sdk/contracts/plugin/format_adapter.py`，`apps/api/app/modules/labeling/format_adapter_contract.py` 改为显式重导出。
  - Python 与 JS 插件 SDK 同步补齐 `workbench` 扩展点完整模型与 `yoao-plugin init --type workbench`，设备枚举统一为 `("cpu", "cuda", "mps")` 并拒绝 `rocm`。
  - `@yoao/plugin-sdk` 拆分出零 `node:crypto` 的 `manifest-core.mjs`、`trainer-core.mjs` 与 `./contracts` 浏览器安全入口，`apps/web` 接入 `"@yoao/plugin-sdk": "workspace:*"` 并更新 `infra/docker/Dockerfile.web`（同步补充 `NODE_OPTIONS=--max-old-space-size=4096` 修复容器内 Vite 2 GB 默认堆溢出）。
- 实测结果：
  - `uv run --project packages/python-sdk python scripts/checks/check_plugin_sdk_contracts.py`: PASS（宿主、Python 插件 SDK、JS `./contracts`、Web 消费端四端一致）
  - `pnpm --filter @yoao/plugin-sdk test`: `26 passed, 0 failed`
  - `pnpm --filter web typecheck` 与 `pnpm --filter web lint`（6 项前端规则全检）: PASS
  - `pnpm --filter web exec vitest run src/pages/Workbench/shell/SandboxPluginPanelHost.test.tsx src/pages/Workbench/shell/SandboxPluginPanelHost.runtime.test.ts src/pages/PluginMarket/ActiveThemePluginHost.test.tsx`: PASS
  - `pnpm --filter web build` 生产构建（无 Node 外部化警告）：入口 chunk `225,642 B`（PR-1 基线）→ `225,679 B` gzip，增量 **`+37 B`**（远低于 5 KB 目标）。
  - `scripts/ci/test-sdk-distributions.py --monorepo-plugin-sdk --target-python 3.12 --run-js`: `core` `75/75`、`mask` `41/41`、`inference` `399/399`、`javascript` `26/26`；仓外对安装后的 `@yoao/plugin-sdk/contracts` 与 `@yoao/plugin-sdk/sandbox` 分别执行 `esbuild --bundle --platform=browser` 均通过且 metafile 中零 `node:*` 引用。
  - `docker build -f infra/docker/Dockerfile.web .`: 27/27 阶段构建成功（本地构建验证，未推送镜像，已清理临时镜像标签）。
  - `node --test scripts/tests/plan-ci.test.mjs`: `15 passed`（含仅改 JS SDK 选中 `web`、`vitest`、`e2e_suites: ["smoke"]`）。
  - `cd apps/api && .venv/bin/python -m pytest -q tests/test_format_adapter_stdio.py -k "not test_api_official_labelme"`: `10 passed, 1 skipped`。
- 待单独实证项：需运行隔离浏览器会话的实机沙箱面板与主题视觉渲染验收（本轮仅在 jsdom/Vitest 与 Docker 构建验证）。
