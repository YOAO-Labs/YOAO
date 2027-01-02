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
  - 边界修复回补（`3a829c99f`）：PR-5 全量分发测试检出 `packages/python-sdk/contracts/plugin/format_adapter.py` 反向导入 `yoao.contracts.inference.plugin.validate_plugin_icon_path` 违反 `test_package_boundary.py`；改为同包相对导入 `.assets` 并回补至 `feat/plugin-sdk-repatriation-pr2`（`test_package_boundary.py` + `test_plugin_assets.py` `14 passed`，`check_plugin_sdk_contracts.py` PASS）。
- 待单独实证项：需运行隔离浏览器会话的实机沙箱面板与主题视觉渲染验收（本轮仅在 jsdom/Vitest 与 Docker 构建验证）。

## 2027-01-01 · PR-3 本地验证 (`feat/plugin-sdk-repatriation-pr3`, `1bec1b97f`)

- 变更摘要：
  - 新增 `.github/workflows/plugin-publish.yml`（名称 `Plugin SDK publish`，切流前由 `PLUGIN_PUBLISH_PRODUCTION_ENABLED: "false"` 阻断生产发布；确定性构建 `SOURCE_DATE_EPOCH`、Node 24 + `npm publish --provenance --access public`、`--latest=false` GitHub Release、PyPI/npm 幂等恢复与字节冲突拦截、RC `next` / 预发布标签校验）。
  - `scripts/ci/{sdk_handoff,sdk_registry,sdk_delivery}.py` 升级为以制品名为键绑定 `package_trees`（`yoao-sdk`、`yoao-plugin-sdk`、`@yoao/plugin-sdk`），支持双 Release 同属 `YOAO` 而不按仓库名覆盖。
- 实测结果：
  - `PYTHONPATH=scripts/ci:scripts/ops apps/api/.venv/bin/python -m pytest -q scripts/tests/test_sdk_registry.py scripts/tests/test_sdk_handoff.py scripts/tests/test_sdk_delivery.py scripts/tests/test_sdk_version.py`: `182 passed`。
  - `node scripts/checks/check-workflow-names.mjs --strict`、Ruff、Prettier、`check_comments.py` (`0`)、`git diff --check`: PASS。
- 待远端验收项：维护者配置主仓 `npm` / `pypi` / `testpypi` 环境与 Trusted Publisher；远端 Actions 实跑 `target=dry-run` 与 `target=testpypi`。

## 2027-01-01 · PR-4 与 PR-5 伴随文档同步 (`YOAO-Docs`)

- `feat/plugin-sdk-monorepo-pr4` (`db92fd881`，基于 `YOAO-Docs@b657ed6c1`)：
  - `scripts/{_repo-root.mjs,generate-plugin-sdk-reference.mjs,generate-training-reference.py,validate-sources.sh,resolve-sdk-sources.py}` 改由 `YOAO_REPO_PATH` 读取主仓 `packages/plugin-sdk-{python,js}`，移除 `Plugin-SDK` 检出、`sdk_ref`、`YOAO_PLUGIN_SDK_REPO_PATH` 与 `plugin-sdk-docs-sync`。
  - 加固 `scripts/sync-generated-docs.sh`：保留 `group: docs-sync`（`cancel-in-progress: false`），生成前刷新 `origin/main`，复用同基线机器人 PR，快进前复核 `main`/PR head/双源 SHA/Docs validation/App `SDK integration`，基线推进或快进被拒时在有限重试内重算并重验，仅关闭已确认被替代的旧 PR。
  - 实测（未设置 `YOAO_PLUGIN_SDK_REPO_PATH`，指向 `YOAO=.wt-yoao-pr3` 与 `YOAO-Plugins=.wt-yoao-plugins-pr6`）：
    - `pytest scripts/tests/test_resolve_sdk_sources.py`: `6/6 passed`
    - `node --test scripts/tests/sync-generated-docs.test.mjs scripts/tests/home-motion.test.mjs`: `15/15 passed`
    - `bash scripts/validate-sources.sh`（覆盖 `pnpm check:all`、`pnpm check:plugins-codegen` `0.5.0` / 6 extras / 43 JS exports、`pnpm check:training`、`DOCS_BASE=/YOAO-Docs/ pnpm build` 17.24s）: PASS
    - 实机浏览器 `scripts/check-home-quality.mjs`: PASS（`domNodes=618`, `svgNodes=48`, `initialVideoRequests=0`）
- `feat/plugin-sdk-monorepo-pr5-docs` (`5998b96`，堆叠在 `feat/plugin-sdk-monorepo-pr4`)：
  - 更新 `docs/dev/release.md` 为切流后的三仓单提供方发布流程，删除 `plugin_sha` 与旧仓锁/Trusted Publisher 步骤。
  - `pnpm check:all`（269 篇文档元数据与新鲜度、300 导航页、308 篇零死链、codegen 一致性、tokens）与 `git diff --check`: PASS。
- 待远端验收项：PR-4 合入后主动同步一次并对比耗时；远端真实 `Docs validation` 与 `docs-synced` 回执校验。

## 2027-01-01 · PR-5 本地全量验证 (`feat/plugin-sdk-repatriation-pr5`)

- 变更摘要：
  - 删除 `packages/python-sdk/pyproject.toml` 中的 `plugin-tests` 依赖组，重锁 `packages/python-sdk/uv.lock` 与 `apps/{api,inference,training-executor}/uv.lock`（四份 `uv lock --check` 全过）。同步更新 `scripts/dev-bootstrap.py`、`scripts/orca-worktree-setup.sh` 及单测。
  - `test-sdk-distributions.py` 默认走同仓双包构建，移除过渡参数名并保留 `--candidates` / `--official` 严格离线/预构建隔离语义；`verify-release-artifacts.py` 改用 `verify_monorepo_plugin_sdk` 与按包名键控的摘要校验。
  - `plugin-publish.yml` 切为生产就绪（`PLUGIN_PUBLISH_PRODUCTION_ENABLED: "true"`、受保护默认分支祖先校验与 `plugin-sdk-v*` 推送标签入口）；`sdk-rollout.yml`、`stage-sdk`、`sdk_stage.py`、`sdk_pins.py`、`sdk_pr.py`、`sdk_lock_proof.py`、`sdk_registry.py`、`sdk_handoff.py` 全面收敛为单提供方 `YOAO` + 唯一目标消费者 `YOAO-Plugins`，新增双 inference extra 完整版本约束检查与新发 `yoao-sdk` 后等待 PyPI Simple 索引可见逻辑。
  - `sdk_integration.py` 切为三仓（`YOAO/dev`、`YOAO-Plugins/main`、`YOAO-Docs/main`），升至 `SCHEMA_VERSION=2` / `POLICY_VERSION=2`；`sdk_gate_state.py` / `sdk_gate.py` / `sdk_delivery.py` 支持历史签名 v1 终态识别并对活跃 v1 或未知 schema 失败关闭；`run-sdk-released.sh` 处理首轮 `0.5.0` 与旧锁 `0.4.0` 的公开契约跨版本兼容验证。
  - 同步更新 PR 模板、`docs/ci/{sdk-integration,pr-checks}.md`、`.agents/skills/yoao-sdk-{rollout,contracts}/SKILL.md`、`README.md`、`packages/README.md` 与 `CHANGELOG.md`（Unreleased）。
- 实测结果：
  - `PYTHONPATH=scripts/ci:scripts/ops apps/api/.venv/bin/python -m pytest -q scripts/tests/test_sdk_*.py scripts/tests/test_verify_ci_verdict.py scripts/tests/test_plugin_image_recipes.py`: `581 passed`（10.89s）
  - `TMPDIR=/private/tmp PYTHONPATH=scripts/ci:scripts/ops apps/api/.venv/bin/python -m pytest -q scripts/tests/test_release_gate.py`: `24 passed`（1.43s）
  - `python3 scripts/tests/test-orca-worktree-setup.py`: 3 组隔离与重复执行校验全部 PASS
  - `node --test scripts/tests/plan-ci.test.mjs`: `15 passed, 0 failed`
  - `scripts/ci/test-sdk-distributions.py` 全四种模式实测：
    - 默认模式（同仓构建）：PASS
    - `--plugin-sdk --target-python 3.12 --run-js`：`core` `75/75`、`mask` `41/41`、`inference` `399/399`、`javascript` `26/26`（0 skipped，含 `sandbox-bridge.test.mjs`、`esbuild` 零 `node:*` 打包与 `yoao-plugin-js validate`）
    - `--candidates`（消费 `sdk_stage.py --build` 产物）：`16 passed`（repository）+ `1120 passed`（installed）
    - `--official`（消费公开 PyPI `yoao-sdk==0.23.2` + `yoao-plugin-sdk==0.4.0` 对比冻结 `YOAO@dev`）：`16 passed` + `1120 passed`
  - 真实三仓隔离预演（`/private/tmp` 干净检出，无 `Plugin-SDK` 目录，含 `YOAO-Plugins@fdc92a5f4` 子模块）：
    - `sdk_stage.py --build`（3.1s）：产出 `yoao_sdk-0.24.0`（wheel + sdist）、`yoao_plugin_sdk-0.5.0`（wheel）与 `yoao-plugin-sdk-0.5.0.tgz`
    - `sdk_stage.py --preview`（16.6s）：离线 smoke 安装通过，精准更新 `YOAO-Plugins` 20 个文件（两份哈希锁、6 个推理插件与 2 个训练插件的 `pyproject.toml`/`uv.lock`、`catalog-index.json`、`trainer/ultralytics-yolo/manifest.json`），`YOAO` 工作区零改动
  - `verify_release_artifacts.verify_monorepo_plugin_sdk(ROOT)`: PASS
  - 静态质量全检：Ruff check/format（44 文件）、Prettier、4 份 `uv lock --check`、`check_plugin_sdk_contracts.py`、`check_comments.py`（`0`）、`check-workflow-names.mjs --strict`、`check-dead-links.mjs`（243 文件零死链）、`check-adr.mjs`（224 文件）、`test-suite-inventory.mjs`（`unmapped: []`）、`bash -n`、`git diff --check` 全部通过。
- 待远端验收项：旧组 `root=309` 经授权收口后合入 PR-1 至 PR-5；远端 Actions `Check SDK pair` 耗时对比、受保护 `dev` 上三仓联测与 `sdk_gate.py` 只读复核、首次生产发布与公开源回归。

## 2027-01-01 · PR-6 下游链接与旧仓归档公告本地就绪

- `YOAO-Plugins` 分支 `feat/plugin-sdk-monorepo-links-pr6` (`0e9b0da`，基于 `fdc92a5f4`)：更新 `README.md`、`README.zh-CN.md` 与 `plugins/inference/libreyolo/README*.md` 指向主仓 `packages/plugin-sdk-{python,js}`，统一旧名 `yoao-inference-plugin-sdk` 为 `yoao-plugin-sdk`，未改动任何版本、锁、清单或 Dockerfile；`git diff --check` clean。
- `Plugin-SDK` 分支 `docs/repatriation-archive-notice` (`6990ee4`，基于 `b632fe8a6`)：在 `README.md` 与 `README.zh-CN.md` 顶部补充双语回迁与只读归档公告，保留包名、安装命令、CLI 与历史 Release 说明；`git diff --check` clean。
- 待维护者授权项：首轮正式回归并签署 `completed` 后，合入 `YOAO-Plugins` 链接 PR；单独批准停用旧仓 `SDK_GATE_ENABLED` 及核对规则集 `30947623` 后合入 `Plugin-SDK` 公告 PR；确认主仓连续两个定时对账无误后撤销旧仓 App 安装与残留 Trusted Publisher；取得显式确认后再执行 `gh repo archive YOAO-Labs/Plugin-SDK`。

## 2027-01-02 · 审查项优化、隔离三仓预演与作者路径候选验证

针对首轮静态审查识别的 8 项 P1/P2 问题，在 `PR-1` 至 `PR-5` 本地分支及 `YOAO-Docs` 伴随分支逐项落地修复并重跑端到端验证。

### 分支修订记录

- `YOAO` `feat/plugin-sdk-repatriation-pr1` (`9d1838c42`)：
  - `packages/plugin-sdk-python/pyproject.toml` 在 `[inference]` 声明 `"build>=1.2,<2"`；`yoao-plugin build` 默认走 PEP 517 构建隔离（保留 `--no-isolation` 开关）。
  - `inference/_scaffold.py` 随示例生成纯标准库 PNG 样本（`fixtures/{fixtures.json,multi.png,empty.png}`）与命名常量 `COLOR_THRESHOLD = 200`；`inference/authoring/cli.py` 在 `dev` 就绪时创建 `0o700` 临时目录与 `0o600` 令牌文件，安装 `SIGTERM` 清理钩子，输出可直接复制的 `Verify with: YOAO_PLUGIN_TOKEN_FILE=... yoao-plugin check ...` 命令且不泄露令牌内容。
  - 更新 `packages/plugin-sdk-python/README*.md`（训练器安装移除 `--no-build-isolation`，补齐五类插件可复制默认路径）；在 `scripts/ci/test-sdk-distributions.py` 新增与 `[dev]` 隔离的 `_run_author_quickstart_checks()`。
- `YOAO` `feat/plugin-sdk-repatriation-pr2` (`84a6fef17`，含 `9d1838c42`)：
  - 移除 `packages/plugin-sdk-js/src/{ui-view,manifest-core}.mjs` 对 `Buffer.byteLength` 的全部依赖，改用 `TextEncoder`。
  - 对齐 `index.d.ts` 与 `contracts.d.ts` 导出及视图上限字面量类型（`4`、`200`、`262144`、`16384`、`4`、`32`、`16`），`WorkbenchExtensionManifestV1` 显式禁止 `extension`/`entrypoint`/`resource`/`artifact`。
  - 以宿主 `WorkbenchExtensionManifestV1` 为准对齐 Python SDK、JS 根入口与 `/contracts`（拒绝 `extension: {}`、`extension: null` 及 `entrypoint/resource/artifact: null`，精确匹配 `version 64`、`publisher 128`、`license 128`、`display_name 128`、`description 512`、`capabilities 1..4` 上限；非 workbench 保持原有上限），扩展 `scripts/checks/check_plugin_sdk_contracts.py` 用同一组样本驱动四端比对。
  - 新增 `packages/plugin-sdk-python/src/yoao_plugin_sdk/_workbench_scaffold.py`：`yoao-plugin init --type workbench` 生成可构建工程（`package.json`、`manifest.template.json`、`src/panel.worker.mjs`、`build-panel.mjs`），不再输出 `"0"*64` 占位 `manifest.json`，区分 `ephemeral-demo` 与作者签名密钥且不把私钥打入 ZIP。
  - 在 `scripts/ci/test-sdk-distributions.py` 新增零 Node 全局变量浏览器 VM 校验与独立消费项目 `tsc --strict --skipLibCheck false` 校验。
- `YOAO` `feat/plugin-sdk-repatriation-pr3` (`2d604451a`，含 `9d1838c42`)：
  - `scripts/ci/sdk_version.py` 与 `scripts/ci/sdk_registry.py` 共用同一套已发布内容判定（`PLATFORM_PUBLISHED_ENTRIES`、`PLUGIN_PY_PUBLISHED_ENTRIES`、`JS_ALWAYS_PUBLISHED_ENTRIES` 与 published-tree fingerprint，未打包测试与工具文件改动两端均允许复用，源码/发布元数据/随包示例改动两端均要求升版），并补充 11 场景真实 Git 成对一致性测试及只发平台 SDK / 仅刷新锁测试。
- `YOAO-Docs` `feat/plugin-sdk-monorepo-pr4` (`eccf7cd`) 与 `feat/plugin-sdk-monorepo-pr5-docs` (`ac71ab7`，已 rebase 至 `eccf7cd`)：
  - 按五类插件作者路径重组 `plugins/sdk/{index,python,javascript,inference-quickstart,trainer-quickstart,cli-and-packaging}.md`，区分 Node `.`、浏览器 `/contracts` 与 Worker `/sandbox`，写明本地示例签名与作者签名信任要求，并将 GPU 准入与运行时内部细节移至进阶文档；同步 `scripts/generate-plugin-sdk-reference.mjs`（`0.5.0` / 6 extras / 129 JS 导出 / 3 入口），`YOAO_PLUGIN_SDK_REPO_PATH` 未设置下 `15/15` 测试、`validate-sources.sh` 与 VitePress 构建（15.22s）全部通过。
- `YOAO` `feat/plugin-sdk-repatriation-pr5`（合并 `PR-1`、`PR-2`、`PR-3` 后叠加 PR-5 修复）：
  - `scripts/ci/sdk_integration.py` 的 PEP 723 依赖补齐 `"packaging==25.0"`。
  - `scripts/ci/run-sdk-{suite,released,regression}.sh` 改用支持空格路径的 `resolve_unique_file()` / `resolve_unique_wheel()`（缺包或同名多包显式失败），所有执行 `yoao --version` 的环境显式安装 `"${sdk_wheel}[cli]"`。
  - 清理旧仓残留指引：`README.zh-CN.md`、`packages/python-sdk/README.md`、`.agents/skills/yoao-runtime/SKILL.md`、`scripts/ops/plugin-deployer-runner.py`，并在 `DEV.md` 直接提供 `--plugin-sdk --target-python 3.12 --run-js` 入口（`41/100` 行，`6561/8192` 字节）。
  - 修复隔离预演中暴露的两处空格路径缺陷：`packages/plugin-sdk-python/src/yoao_plugin_sdk/cli.py`（入口为现存文件路径时不按空格 `shlex.split`）与 `packages/plugin-sdk-python/tests/inference_authoring/test_check.py`（用 `#!/bin/sh` 包装脚本替代含空格解释器 shebang）。

### PR-5 最终候选制品与全量验证结果

- 候选制品摘要（来自 `python3.11 scripts/ci/test-sdk-distributions.py --plugin-sdk --target-python 3.12 --run-js` 生成的 `plugin-sdk-receipt.json`）：
  - `yoao_sdk-0.24.0-py3-none-any.whl`: `2bff399a8d9a17d719e449b89842eff75e379d0c089c194761376b35af167d52`
  - `yoao_sdk-0.24.0.tar.gz`: `cc64b3c59cb2fef103cf6220bf64f0e81bb2a5a46be0214edb3b6d627b8c3892`
  - `yoao_plugin_sdk-0.5.0-py3-none-any.whl`: `46c66c370fc8075fc25d249538c77f11b04bd0ec39682bc84fb46c5279c2579a`
  - `yoao_plugin_sdk-0.5.0.tar.gz`: `15639526b063fb6ce72a059070e975a9bc1f184c796274f1d47855554df2f4da`
  - `yoao-plugin-sdk-0.5.0.tgz`: `0158d958526611ca8c1d8743599b7d297070b3bb9082603a9d03d60c6090b345`
- 仓外分发、严格类型、浏览器 VM 与作者快速开始套件（`plugin-sdk-receipt.json`, `ok: true`）：
  - `core`: `75/75`、`mask`: `41/41`、`inference`: `401/401`（0 failed, 0 skipped）
  - `javascript`: `26/26`（`sandbox_bridge_tested: true`, `cli_validate_tested: true`, `browser_vm_tested: true`, `strict_ts_tested: true`）
  - `quickstart`: `ok: true`（`trainer_isolated_install: true`, `inference_isolated_build: true`, `dev_check_auth: true`, `token_cleaned: true`）
- 单元、契约与静态检查：
  - `scripts/tests/test_sdk_*.py` + `test_verify_ci_verdict.py` + `test_plugin_image_recipes.py`: `593 passed`
  - `scripts/tests/test_release_gate.py`: `24 passed`
  - `scripts/tests/test-orca-worktree-setup.py`: 3 组全部 PASS；`scripts/tests/plan-ci.test.mjs`: `15 passed`
  - `scripts/checks/check_plugin_sdk_contracts.py`: 四端（宿主 / Python SDK / JS 根入口 / JS `/contracts`）一致性全部 PASS
  - `check-dev-guide.mjs`、`check-workflow-names.mjs --strict`、`check-dead-links.mjs`（243 篇零死链）、`check_comments.py`（`0`）、Ruff check/format、`bash -n`、`git diff --check`: 全部 PASS
- 无旧仓独立三仓 CI 入口真实预演（所有工作区/目录路径均含空格，无 `Plugin-SDK` 目录）：
  - `uv run --script scripts/ci/sdk_integration.py --help` 及 PEP 723 独立环境导入与快照复核：PASS
  - `scripts/ci/run-sdk-suite.sh`：`protocol-3.12`（`517/517`）、`javascript`、缺包拒绝、同名多包拒绝全部 PASS
  - `scripts/ci/run-sdk-released.sh`：`public-python`（`yoao-sdk==0.23.2[cli]` + `yoao-plugin-sdk==0.4.0`，`yoao --version` 与 `dependencies`/`startup`/`contract` 阶段）及 `public-javascript 0.4.0` 全部 PASS
  - `scripts/ci/run-sdk-regression.sh`：`protocol-3.12`（显式 `[cli]`，`517/517`）、缺包拒绝与 `distributions`（公开 PyPI `0.23.2` + `0.4.0` 对比 `YOAO@dev`，`16 + 1120 passed`）全部 PASS
- 五类插件候选作者路径验证（干净独立目录与干净非 `[dev]` 虚拟环境，使用上述候选制品，不克隆主仓或旧仓）：
  1. `inference`：仅装 `yoao-sdk[protocol]` + `yoao-plugin-sdk[inference]`，修改 `COLOR_THRESHOLD = 230` 验证漏检报错，改回 `180` 后隔离执行 `yoao-plugin build`，在全新服务端 venv 安装产出 wheel，运行 `yoao-plugin dev` 并复制其输出的 `Verify with:` 命令执行 `yoao-plugin check`（`authentication`/`multi_detection`/`empty_detection` 全过），退出后临时令牌文件已清理。
  2. `trainer`：仅装基础 `yoao-plugin-sdk`，修改预览 RGB，隔离 `pip install --no-deps`，运行 `yoao-plugin trainer check --manifest manifest.json --preview`（7/7 通过），`describe` 输出通过宿主 `TrainerCapabilitiesV1` 校验。
  3. `format_adapter`：仅装基础 `yoao-plugin-sdk`，`init` -> `validate` -> `format check` 全过，打包 ZIP 通过真实宿主 `stage_uploaded_format_adapter_bundle()`（`plugin_id='custom.format.my-format-plugin'`，`isolation_backend='third_party_macos_sandbox'`）。
  4. `theme`：`yoao-plugin init --type theme`，修改明暗 `--sc-bg`（`#fef9c3` / `#1e1b4b`），通过候选 `@yoao/plugin-sdk` 的 `yoao-plugin-js validate` 与 `validate-theme`，并通过宿主 `validate_theme_tokens_map()`。
  5. `workbench`：`yoao-plugin init --type workbench`，修改 `PANEL_HEADLINE = "Author Custom Lens"`，安装候选 `@yoao/plugin-sdk` `.tgz` 与 `esbuild`，运行 `npm run build` 与 `npm run validate` 生成签名 ZIP（`panel.worker.js` 29,548 字节，不含私钥），通过真实宿主 `verify_workbench_plugin_bundle()`（同时确认缺 Worker 与篡改脚本均被拒绝）。
- 无 Node 全局变量实机 Chromium 验证（`agent-browser` 独立会话，HeadlessChrome/159.0.0.0，零 polyfill、零浏览器报错）：
  - `typeof globalThis.Buffer === "undefined"` 为 `true`；`@yoao/plugin-sdk/contracts` 浏览器包通过 `validateUiView`（中文文本）、`validateBoundedInputSchema`（16384 字节通过 / 16385 字节拒绝）、`validateManifest` 格式选项（8192 字节通过 / 8193 字节拒绝）及 `workbench` `extension: {}` 拒绝校验。
  - 作者构建的 `dist/panel.worker.js` 在真实浏览器 Web Worker 中完成 `host:init` -> `worker:ready`（`bridge_version: "1.1"`）、`host:context`（`"Author Custom Lens (2/2)"`, `action_ref: "ref-ann-42"`）、`host:ui_event` 筛选 `"person"`（`(1/2)`, `"ref-ann-99"`）、`"truck"`（`(0/2)`, 0 动作）与 `reset`（恢复 `(2/2)`），随后 `host:dispose` 干净退出。
  - 主题 `tokens.json` 在真实 DOM 应用明暗 CSS 变量，计算色分别匹配 `rgb(254, 249, 195)` 与 `rgb(30, 27, 75)`。
- 仍待完成（未勾选对应总验收项）：
  - 在启动了真实前端界面、后端与隔离测试数据库的完整 YOAO 实例上，按端到端用户操作复核五类插件的宿主预测、训练器发现/试运行、格式导入导出、主题切换与工作台面板安装/项目绑定/标注定位。
  - 旧登记 `root=309` 授权收口、远端 Actions（`CI / Plugin SDK`、`dry-run`/`testpypi`、Docs 同步与 `Check SDK pair` 耗时、受保护 `dev` 三仓联测）、首次生产 PyPI/npm 发包与公开源复跑五类插件、以及旧仓归档。
