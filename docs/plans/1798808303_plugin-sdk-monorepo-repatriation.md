# Plugin-SDK 回迁主仓、SDK 发布与跨仓联合 CI 迁移计划

> Status: in progress。已获维护者指定未发布版本（插件 SDK 双包 `0.5.0`，`yoao-sdk` 在 PR-2 升至 `0.24.0`），正在本地分分支推进完整迁移并在[执行台账](evidence/1798808303_plugin-sdk-monorepo-repatriation/repatriation-run-ledger.md)留存实测证据。发包、合并、改保护规则、旧登记 `refresh` 与归档仍待维护者另行授权。

## 目标与边界

将 `YOAO-Labs/Plugin-SDK` 的 Python 和 JavaScript 包迁入 `YOAO`。宿主、协议契约和三个 SDK 包在同一提交上开发和验证。`YOAO-Plugins` 保留官方插件，`YOAO-Docs` 保留文档站。旧仓在新发布链路通过正式回归后只读归档。

- **只发布 SDK 包，不发布任何容器镜像。** Python 包发布到 PyPI，JavaScript 包发布到 npm，GitHub Release 附 SDK 制品与校验和。用户从源码自行构建所需镜像。维护 Dockerfile 和构建上下文是为了让用户能构建，不向镜像仓库推送，不要求镜像发布凭据，也不以远端镜像或镜像摘要作为验收条件。
- `packages/python-sdk` 提供 `yoao-sdk` 和 `yoao.contracts.*`，标签为 `sdk-v<X.Y.Z>`。`packages/plugin-sdk-python` 提供 `yoao-plugin-sdk`，`packages/plugin-sdk-js` 提供 `@yoao/plugin-sdk`。保留包名、模块名、CLI 和原有公开入口。
- 两个插件 SDK 同步升版，使用主仓标签 `plugin-sdk-v<X.Y.Z>`。预发布标签为 `plugin-sdk-v<X.Y.Z>-rc.<N>`，对应 Python `X.Y.ZrcN` 与 npm `X.Y.Z-rc.N`。两个 SDK 发布序列彼此独立，均不跟随平台应用版本。GitHub Release 指定 `--latest=false`，不改变平台 Latest。
- 切流后，纯主仓变更由 [原生 CI](../../.github/workflows/ci.yml) 验证，无需联测声明。只有下游要同步修改未发布契约时才声明 `sdk-integration`。`YOAO` 是唯一提供方，正式依赖更新 PR 只面向 `YOAO-Plugins`。文档生成读取冻结源码，不消费候选安装环境。

## 交付顺序

PR-1 至 PR-4 先建立新能力，不替换正在使用的四仓发布和联测输入。PR-5 在同一个主仓 PR 内迁移所有读写方并删除旧锁。每个 PR 合入后都应能独立通过当时生效的原生检查和跨仓门禁。

```mermaid
flowchart TD
    A["PR-1 双包迁入与原生 CI，保留旧锁"] --> B["PR-2 协议、Web 接入与用户自构建"]
    A --> C["PR-3 新发布器与制品身份校验"]
    A --> D["PR-4 文档改读主仓并修复同步竞态"]
    B --> E["切流前核验：旧登记已收口，旧仓已冻结"]
    C --> E
    D --> E
    E --> F["PR-5 同步切换 Rollout、联合门禁与锁"]
    F --> G["首次正式发包、下游锁 PR 与公开源回归"]
    G --> H["PR-6 更新链接、撤销旧权限、归档"]
```

PR-2、PR-3、PR-4 可在 PR-1 合入后并行开发。PR-4 使用已经合入 `YOAO/dev` 的路径。PR-5 合入前以三项工作的最终提交重新验证，不复用各分支的预演结论。首次发包是独立运维门禁，不是合入 PR-5 的自动副作用。

## 迁移基线与前置检查

审计基线为 `YOAO@f0165ee8c`、`Plugin-SDK@b632fe8a6585c79b4d329ef1022c17df7de89697`、`YOAO-Plugins@fdc92a5f4`、`YOAO-Docs@b657ed6c1`。实施前复核各默认分支、已发布版本、开放依赖 PR、保护规则和登记状态。执行证据按[计划约定](README.md)另存，不把基线当成实时状态。

- [x] 核对[旧仓 Release](https://github.com/YOAO-Labs/Plugin-SDK/releases/tag/v0.4.0) 和[消费者正式锁](https://github.com/YOAO-Labs/YOAO-Plugins/blob/fdc92a5f4/scripts/first-party-requirements.lock)。基线为 `yoao-sdk==0.23.2`、两个插件 SDK 均为 `0.4.0`。旧标签、Release、PyPI 和 npm 制品保留原出处。迁入会修改源码和包元数据，不能把重建产物当作旧版，不补造主仓历史标签。
- [x] 由维护者为迁入的插件双包指定同一个未发布版本（已确认 `0.5.0`）。PR-2 修改 `packages/python-sdk/contracts/` 前，另行确认平台 SDK 未发布版本（已确认 `0.24.0`，满足 `>=0.22.0,<0.25`）。不要改应用版本或 `__platform_target_version__`。核对两个 inference extra 的完整版本范围，不只检查下界。若范围不满足，先解决兼容性，再进入切流。
- [ ] 在改变旧联测组使用的 SDK 版本前，核对 [YOAO#300](https://github.com/YOAO-Labs/YOAO/issues/300) 及独立跟踪 issue。审计时 `root=309` 仍为 `active`，`root=310` 已完成，不能互借回执。优先在原登记、原版本下，经批准执行 `refresh`、核对正式锁并完成公开源回归。若确实不能完成，先取得维护者对该登记退役的明确授权，由受保护的旧控制器验签、核对成员与未决交付、记录理由和证据，签署独立的 `retired` 状态。不得手写完成评论、改签名、重复登记或按 schema 批量跳过活跃组。没有安全退役路径时暂停迁移。
- [ ] 迁入期间以旧仓为现行发布来源，主仓候选包不参与旧轨道。协调旧仓源码变更和发版窗口；如旧仓推进，核对迁入差异、版本与摘要，重新联测。切流窗口关闭新四仓登记和旧仓发布入口，保留普通 PR 的必需检查写入能力。

## PR-1 · 迁入双包，建立原生 CI（YOAO/dev）

### 实施

- [x] 从审计提交的 `packages/python/` 与 `packages/js/` 迁入 `packages/plugin-sdk-python/` 和 `packages/plugin-sdk-js/`，保留许可证、双语 README、示例与测试。按 [CI 测试根扫描规则](../../scripts/ci/test-suite-inventory.mjs) 使用一级包目录。同步更新源码、问题跟踪和仓库链接，登记 ADR-0224 与 [packages/README.md](../../packages/README.md)。
- [x] 保持 Python 基础依赖仅 `pydantic>=2.5`，保留 `inference`、`inference-runtime`、`mask`、`qualification`、`format`、`trainer`、`dev` extras 和 `yoao-plugin`。保留 JS 零运行时依赖与 `yoao-plugin-js`。按主仓注释规则、Ruff `py310` 和 Prettier 处理导入差异，保留许可与受保护注释。
- [x] 在 [pnpm-workspace.yaml](../../pnpm-workspace.yaml) 登记 JS 包，同一 PR 更新 [pnpm-lock.yaml](../../pnpm-lock.yaml)，包含 `esbuild` 开发依赖。`package.json` 的 `repository.url` 改为 `git+https://github.com/YOAO-Labs/YOAO.git`，`directory` 为 `packages/plugin-sdk-js`。保留已有 `test/*.test.mjs`，修复只调用 `sdk.test.mjs` 的验收入口。
- [x] 扩展 [sdk_version.py](../../scripts/ci/sdk_version.py) 与对应测试，对实际推送和 CI 合并提交检查两类标签、插件双包版本及 RC 映射。检查已发布内容时覆盖 `src`、`contracts`、发布元数据、许可证和 npm `files` 中的 `examples`。仅豁免确定未打包的测试改动。旧仓已经发布的版本不可因主仓无同名标签而再次使用。
- [x] 给 [test-sdk-distributions.py](../../scripts/ci/test-sdk-distributions.py) 增加同仓制品验证，供新增原生作业显式使用。`uv build --no-sources` 分别构建两个 sdist 和 wheel，`npm pack --ignore-scripts` 构建 tarball，按包名分别记录摘要和测试回执。保留旧调用方的默认正式锁校验、`--candidates` 和 `--official` 语义。**此时不删除 `plugin-tests`，不改旧 Rollout、Released、正式回归或应用候选的依赖来源。**
- [x] 在 `ci.yml` 内联 `Plugin SDK ${{ matrix.python }}`，覆盖 Python 3.10、3.11、3.12 和 Node 20。构建控制脚本使用 Python 3.11 以上，分别用目标解释器安装并执行测试。接入 `scripts/ci/{test-suites.json,plan-ci.mjs,verify-ci-verdict.py}` 及对应测试。修改任一 SDK 的发布内容都选中联测，缺失回执、全跳过或版本错配均失败。
- [x] [格式适配器测试](../../apps/api/tests/test_format_adapter_stdio.py) 改读主仓 CLI 和 Python 包，不依赖 `third-party/Plugin-SDK`。核对 [插件构建配方](../../scripts/ops/plugin_image_recipes.py) 的本地 SDK 源码和 wheel 输入，保留用户自构建路径。
- [x] 在主仓 [docs-sync-dispatch.yml](../../.github/workflows/docs-sync-dispatch.yml) 的路径过滤中加入两个迁入包的公开元数据与入口文件。PR-4 切换读取路径前，文档仍从旧仓生成插件 SDK 参考。

### 验收

- [x] `pnpm install --frozen-lockfile`、`node scripts/ci/test-suite-inventory.mjs`、`node scripts/checks/check-workflow-names.mjs --strict`、`pnpm lint:comments`、Ruff 和 Prettier 通过。运行 `scripts/tests/test_sdk_version.py`、`test_verify_ci_verdict.py`、`plan-ci.test.mjs`、`test_plugin_image_recipes.py` 和受影响的格式适配器测试。
- [x] 将第三方依赖和工具预取到隔离目录后，仓外离线安装两个包的 wheel 和 sdist。分别验证无 `yoao-sdk` 的基础包、trainer、format、mask，以及配套 `yoao-sdk[protocol]` 的 inference 和 inference-runtime。执行 CLI、协议和安装后测试，不借用检出目录的模块。
- [x] 仓外安装 `.tgz`，从安装包解析入口。为 [sandbox 测试](https://github.com/YOAO-Labs/Plugin-SDK/blob/b632fe8a6585c79b4d329ef1022c17df7de89697/packages/js/test/sandbox-bridge.test.mjs) 提供相对路径正确的 worker 测试数据、包内示例、`esbuild`、`zip` 和 `unzip`。运行两套 JS 测试及 `yoao-plugin-js validate` 的合法清单用例。缺少测试工具不得降级为只测根入口。
- [ ] 原有 `CI / Python SDK`、四仓 `Candidate` 和 `Released` 仍可读取旧锁（本地旧模式已通过；待推送 PR 后核对远端 Actions `dev` 基线与含排队分位数）。记录 `dev` 基线、新增作业和含排队的 PR 耗时。按[现有 CI 预算](../ci/pr-checks.md)跟踪非文档 PR 的 p50 ≤ 12 分钟、p95 ≤ 20 分钟，不用单次耗时代替分位数。

## PR-2 · 对齐协议、接入 Web 并验证用户自构建（YOAO/dev）

### 实施

- [x] 按批准的版本更新 `packages/python-sdk/src/yoao/_version.py`（`0.24.0`）及受影响的锁，保留 `plugin-tests`。将格式适配器线协议和边界模型放在 `packages/python-sdk/contracts/plugin/format_adapter.py`，迁移 [API 适配器](../../apps/api/app/modules/labeling/format_adapter_contract.py)。已依赖 `yoao-sdk[protocol]` 的 inference 模块复用 `yoao.contracts.*`。基础包、trainer 和 format 不引入 `yoao-sdk` 或 `httpx`。
- [x] 依照[宿主 workbench 契约](../../packages/python-sdk/contracts/plugin/workbench.py)更新 Python 清单的 `Literal`、协议映射、能力集合和 UI 校验，不只补 `EXTENSION_POINTS`。要求 `yoao-workbench/v1`、`workbench_panel`、带沙箱的 webview 和 `task_summary`，拒绝 RPC 及越权动作。按[宿主设备契约](../../packages/python-sdk/contracts/inference/plugin.py)同步 Python 和 JS 的 `cpu`、`cuda`、`mps`，明确拒绝 `rocm`。
- [x] [manifest.mjs](https://github.com/YOAO-Labs/Plugin-SDK/blob/b632fe8a6585c79b4d329ef1022c17df7de89697/packages/js/src/manifest.mjs#L1) 与 [trainer.mjs](https://github.com/YOAO-Labs/Plugin-SDK/blob/b632fe8a6585c79b4d329ef1022c17df7de89697/packages/js/src/trainer.mjs#L1) 都直接导入 `node:crypto`。先分离纯常量、类型和校验器，摘要计算、签名、鉴权与文件访问留在 Node 入口。新增 `./contracts` 的运行时与类型导出，只从不依赖 Node 的模块导出，不直接重导出原模块。保留 `.` 和 `./sandbox` 的兼容性。
- [x] `apps/web/package.json` 增加 `@yoao/plugin-sdk: workspace:*` 并同步锁。迁移 `pluginUi.ts`、`SandboxPluginPanelHost.tsx`、`ActiveThemePluginHost.tsx` 的重复逻辑。更新 `plan-ci.mjs` 与 `plan-e2e-suites.mjs`，仅修改 JS SDK 也要选中 Web 消费者检查。
- [x] 更新 [Dockerfile.web](../../infra/docker/Dockerfile.web)：在 `pnpm install --frozen-lockfile` 前复制 JS 包清单，在 Web 构建前复制包源码。检查 `.dockerignore` 和构建上下文。用户仅凭主仓检出即可构建，无需额外克隆旧仓或预装 workspace 依赖。
- [x] 将 `scripts/checks/check_plugin_sdk_contracts.py` 接入 `CI / Lint`。用 `test_monorepo_contract_parity.py` 和跨语言正反例核对宿主、两个 SDK 和 Web 对同一输入的接受、拒绝及关键输出，覆盖字段上限、禁止键和设备枚举。

### 验收

- [ ] 运行契约、JS SDK、格式适配器及 Web 面板和沙箱测试（上述自动化测试均已通过；待独立隔离环境实机浏览器实测沙箱面板与主题加载）。用合法 workbench 清单及缺失沙箱、声明 RPC、错误数据源、未知能力的清单验证各端行为。浏览器实测沙箱面板与主题加载。
- [x] 对仓外安装的 tarball 分别导入根入口和两个子入口。用 `esbuild --bundle --platform=browser` 独立打包两个浏览器入口，不设 Node external 或 polyfill，检查依赖图没有 `node:*`。`pnpm --filter web build` 不得出现 Node 外部化警告。对比 PR-1 入口 chunk，gzip 增量实测 `+37 B`（目标不超过 5 KB）。
- [x] 在干净检出根目录执行 `docker build -f infra/docker/Dockerfile.web .`，确认容器内冻结安装及 Web 构建成功。只做本地构建验证，不推送镜像。用户自建插件的配方测试核对本地 SDK 来源和依赖锁。

## PR-3 · 准备新发布器与制品身份校验（YOAO/dev）

### 实施

- [ ] 新增 `.github/workflows/plugin-publish.yml`，名称 `Plugin SDK publish`。保持 [sdk-publish.yml](../../.github/workflows/sdk-publish.yml) 的 `yoao-sdk` OIDC 绑定不变。支持 `dry-run`、`testpypi`、`pypi-and-npm` 和稳定版、RC 标签校验。切流前只开放预演，标签事件和手动入口都不能提前正式发布。
- [ ] 从同一批准提交确定性构建，固定构建工具、`SOURCE_DATE_EPOCH` 和归档元数据。测试、审批、上传和 GitHub Release 使用同一组 wheel、sdist、`.tgz` 和 `SHA256SUMS`。发布前核对标签提交、PyPI 文件摘要和 npm integrity。相同文件跳过，缺失文件可按原提交恢复，摘要冲突或已撤回则停止。
- [ ] 在 [sdk_handoff.py](../../scripts/ci/sdk_handoff.py) 中以制品名为键绑定 `yoao-sdk`、`yoao-plugin-sdk` 和 `@yoao/plugin-sdk` 各自的源码目录与树摘要，不能按仓库名覆盖。同步更新 [sdk_registry.py](../../scripts/ci/sdk_registry.py)、回执读写方和测试。旧流程仍按旧仓路径取树；用两个 Release 同属 `YOAO` 的用例验证三个目录都保留，任一目录变化均使审批失效。实际发布来源在 PR-5 一次切换。
- [ ] 维护者配置主仓受保护的 `npm` 环境与 `pypi`、`testpypi` 部署来源，核对分支和插件标签策略。三个注册表的插件包 Trusted Publisher 指向 `YOAO-Labs/YOAO`、`plugin-publish.yml` 及对应环境。先配置 TestPyPI，生产授权在旧发布入口冻结后启用。不依赖两个仓库同时具备生产写权限。
- [ ] 使用 GitHub 托管 runner、Node 24 和支持 [npm Trusted Publishing](https://docs.npmjs.com/trusted-publishers/) 的 CLI 发布已验证 `.tgz`，指定 `--provenance --access public`。稳定版使用 `latest`，RC 使用 `next` 并将 GitHub Release 标为预发布。正式 Rollout 只接收稳定版。

### 验收

- [ ] 运行 `test_sdk_registry.py`、`test_sdk_handoff.py`、相关回执测试和工作流命名检查。覆盖同仓双 Release、树摘要变化、标签错位、部分发布恢复、同版本不同字节拒绝及 RC 不覆盖稳定版。
- [ ] 在 Actions 执行 `target=dry-run`，核对同提交重建摘要。获授权后用 TestPyPI 尚未使用的版本执行 `target=testpypi`，确认实际发生 OIDC 上传而非跳过。两项结果都不能证明生产 PyPI、npm OIDC 或 provenance 已成功。

## PR-4 · 文档改读主仓并处理同步竞态（YOAO-Docs/main）

- [ ] 将 `scripts/{_repo-root.mjs,generate-plugin-sdk-reference.mjs,generate-training-reference.py,validate-sources.sh}` 改为用 `YOAO_REPO_PATH` 读取迁入路径。`resolve-sdk-sources.py` 只选取 `YOAO` 与 `YOAO-Plugins` 的冻结 SHA，仍核对文档 PR、head 和配对声明。切流前可从四仓快照选取这两项，切流后不再要求第四仓。
- [ ] 从 `docs-validate.yml`、`docs-deploy.yml`、`docs-sync.yml` 和调用脚本一起删除 `sdk_ref`、`YOAO_PLUGIN_SDK_REPO_PATH`、`_sources/Plugin-SDK` 和 `plugin-sdk-docs-sync`。更新首页架构、`README.md`、验证技能、开发文档、发布指南和 `plugins/sdk/` 参考。区分当前生效的老发布流程与尚未启用的新流程。
- [ ] [现有工作流](https://github.com/YOAO-Labs/YOAO-Docs/blob/b657ed6c1/.github/workflows/docs-sync.yml) 已有 `group: docs-sync` 和 `cancel-in-progress: false`。保留同一并发组，不靠改名解决冲突。默认排队会替换等待中的运行，自动同步每次都读取两源最新默认分支，手动指定的 ref 则固定到解析出的 SHA。
- [ ] 修改 [sync-generated-docs.sh](https://github.com/YOAO-Labs/YOAO-Docs/blob/b657ed6c1/scripts/sync-generated-docs.sh)。生成前刷新 `origin/main`，无差异不开 PR。同一基线和生成内容复用现有机器人 PR。快进前复核 `main`、PR head、两源 SHA、Docs validation 和 App 的 `SDK integration`。若基线推进或快进被拒，重新生成并对新提交重新验证，不能沿用旧绿灯或强推。仅关闭已确认被替代的机器人 PR，超出有限重算次数则保留失败证据并停止。
- [ ] PR-4 合入后主动同步一次，补齐转换期间的变更。检查只修改主仓插件 SDK 入口时能触发文档同步，并与迁移前同类运行对比验证和同步耗时。
- [ ] 验收 `pnpm check:all`、`pnpm check:plugins-codegen`、训练参考、`pnpm build`、首页质量和真实 Docs validation。分别验证双源同时触发、验证期间 `main` 推进、连续多次触发、重复相同输入和无变更。最终内容匹配正确的两源 SHA，无遗留重复 PR、无旧结果误用；快进后校验 `docs-synced` 回执。

## PR-5 · 一次切换发布、正式锁与联合门禁（YOAO/dev）

### 合入前门禁

- [ ] PR-1 至 PR-4 全部合入。重新列出所有登记和在途发布、依赖 PR、联测及回归。旧组均有可核验的完成或授权退役证据；出现新活跃组、未决审批或旧仓新提交时暂停切流。冻结旧仓源修改与发布，避免两个发布器竞争同一版本。保持 `yoao-sdk-gate` 必需检查工作正常。
- [ ] 核准主仓插件包的生产 OIDC 配置、首发版本、完整协议依赖范围和回退负责人。确认用户不需要访问任何项目预构建镜像。此时只批准切流，不自动批准发布或合并依赖 PR。

### 同一提交迁移所有读写方

- [ ] 删除 [平台 SDK](../../packages/python-sdk/pyproject.toml) 的 `plugin-tests`，重算 `packages/python-sdk/uv.lock` 与 `apps/{api,inference,training-executor}/uv.lock`。主仓不再读取或更新 `Plugin-SDK/scripts/protocol-requirements.lock`，不删除旧仓历史文件。同步修改 [dev-bootstrap.py](../../scripts/dev-bootstrap.py)、[orca-worktree-setup.sh](../../scripts/orca-worktree-setup.sh) 和对应测试，开发环境从同一检出安装所需插件运行时，不将临时 wheel 路径写入正式锁。
- [ ] 同仓构建成为原生分发检查的默认路径，移除过渡入口。候选联测使用冻结制品，正式回归只用公开制品，两者均不得回退到本地构建。替换 [verify-release-artifacts.py](../../scripts/ci/verify-release-artifacts.py) 的旧锁断言及 [test_release_gate.py](../../scripts/tests/test_release_gate.py) 的旧用例。按包名读取摘要，不能让插件 wheel 或 sdist 覆盖平台 SDK 回执。
- [ ] 同步更新 [sdk-rollout.yml](../../.github/workflows/sdk-rollout.yml)、[stage-sdk](../../.github/actions/stage-sdk/action.yml) 和 `scripts/ci/{sdk_stage,sdk_bundle,sdk_registry,sdk_pins,sdk_pr,sdk_handoff}.py`。删除 `plugin_sha`、旧仓 checkout、环境变量及调用参数。`preview` 可指定 `plugins_sha`；关联生产运行只接受受保护 `dev` 和原 `root`，禁止 SHA 覆盖。独立复用已发布版本仍须验证原标签、提交祖先关系及发布源码等价，不能以旧 SHA 掩盖变更。
- [ ] 切换 `plugin-publish.yml` 的生产入口。只接受受保护默认分支上的批准提交或指向该提交的受保护插件标签，校验标签与双包版本一致。保留环境审批和发布前复核，不能通过直接推送标签绕过关联组审批。
- [ ] 两项 Release 均从 `YOAO/dev` 读取，按包选择 `sdk-publish.yml` 或 `plugin-publish.yml` 和独立标签。校验器识别旧平台标签中已删除的测试组与锁差异，仍拒绝发布内容变化。插件双包首次发布后才允许复用主仓 `plugin-sdk-v*`。仅升其中一项时验证另一项的正式制品及两个 inference extra 的完整版本约束；同时升版则先发 `yoao-sdk`，等 PyPI 索引可见，再发插件双包。
- [ ] `sdk_pins.py`、`sdk_pr.py` 和 `sdk_lock_proof.py` 只向 `YOAO-Plugins` 生成及核验更新。覆盖两份哈希依赖清单、相关插件的 `pyproject.toml` 和 `uv.lock`、`catalog-index.json`、训练器清单及 Dockerfile 中由锁派生的元数据。这里只维护用户构建输入，不执行镜像发布。无变化时验证 `already_current`，不创建空 PR。
- [ ] 将 [sdk_integration.py](../../scripts/ci/sdk_integration.py) 的仓库集合改为 `YOAO/dev`、`YOAO-Plugins/main`、`YOAO-Docs/main`。三个包的版本和源码均来自同一 `YOAO` SHA。升级 `schema_version` 与 `POLICY_VERSION`，保留对历史签名终态的识别。未知或仍活跃的旧记录必须阻断并报告，不能静默跳过或当作无关 PR。
- [ ] 同步迁移 `scripts/ci/{sdk_tracks,sdk_released,sdk_evidence,sdk_native,sdk_gate_state,sdk_gate,sdk_delivery,sdk_regression}.py`、`run-sdk-{suite,released,regression}.sh`、`sdk-sources/action.yml` 和 `sdk-{integration,gate,regression,rollout}.yml`。移除第二提供方排序、旧锁取证和旧仓 API 请求。Python 矩阵与原生 CI 共用一份定义。收窄 App 令牌范围，调度、只读复核、检查写入及依赖 PR 写入仍分别授权。
- [ ] 更新 PR 模板、[SDK 联测指南](../ci/sdk-integration.md)、[PR 检查说明](../ci/pr-checks.md)、[SDK 发布技能](../../.agents/skills/yoao-sdk-rollout/SKILL.md)、SDK 契约技能、根 README、包说明和 Unreleased 记录。同步文档站发布操作说明，删去旧仓 SHA 和旧锁步骤。

### 关联组必须保留的验证顺序

1. **合入前联测。** 同一次 attempt 冻结三仓。`Candidate` 验证同一套候选包、Python 矩阵、JS tarball、插件套件和文档。`Released` 在独立环境按消费者已提交的正式锁验证公开 Python 配对和 npm 包，覆盖安装、依赖、启动和契约。不得用候选包覆盖正式安装。
2. **提供方合入后重新冻结。** `YOAO` 经原生 `CI / Verdict`、审阅和联测放行后合入。等待实际合并提交的 push CI，以新 `dev` 基线重跑双轨。只删除第二提供方的排序与等待，不复用合入前的候选证据。
3. **批准发布与依赖更新。** 使用原 `root` 冻结 handoff，核对代次、运行、attempt、制品树、候选摘要、生产基线与开放消费者。发包和创建依赖 PR 分别审批，审批后重新核对。任一输入漂移均返回联测。发布器不使用消费者 PR 作为源码。
4. **合并前正式回归。** 先用公开制品在正式锁 PR 的 head 上回归，通过原生 CI、审阅和门禁后才能合入。再让仍开放的插件和文档 PR 在新锁上通过正式回归后合入。锁已是最新时也要核实文件摘要和消费者提交，不跳过适用的回归。
5. **默认分支收口。** 全部相关 PR 合入后，核对最新 push 检查并独立回归三个默认分支。只有审批、正式制品、锁摘要、提交和回执全部一致，控制器才可签署 `completed` 并停止调度。

### 切流验收

- [ ] 运行 `apps/api/.venv/bin/python -m pytest -q scripts/tests/test_sdk_*.py scripts/tests/test_release_gate.py`，以及开发初始化、工作树、CI 选测和 Verdict 的相关测试。在干净工作树运行 `python3.11 scripts/ci/test-sdk-distributions.py "$(mktemp -d)/sdk-reports"`，核对默认、候选与正式三种来源。校验工作流命名和文档链接。
- [ ] 覆盖单独升版、双包顺序发布、仅刷新、部分失败恢复、审批后变更、锁 PR 关闭未合入、旧签名终态、未知活跃登记及缺失回执。用变更后的真实目录和锁验证 `mode=preview`，确认不再检出或访问旧仓。比较 `Check SDK pair` 的检出、锁解析范围和实际耗时。
- [ ] 在 `dev` 使用有效的三仓登记执行联测和 `sdk_gate.py --root <id> --run <run_id>` 只读复核。检查必需 App 对普通 PR 返回 `unrelated`，对等待正式锁的消费者保持 Pending，对过期证据拒绝放行。只读复核不能替代 App 写入检查。

## 首次正式发包与归档前验证

- [ ] 单独取得生产授权。用维护者创建的开放跟踪 issue 登记首次切流验证，冻结三仓默认分支；如已有对应的有效三仓登记，沿用原 `root`。不得借用旧四仓登记。双轨通过后，从受保护的 `dev` 执行一次关联 `sdk-rollout.yml` 的 `mode=publish`，使用已批准的未发布版本，不手动推标签。
- [ ] 检查真实 PyPI 与 npm 上传记录、OIDC 发布身份、npm provenance 的仓库和工作流、dist-tag、主仓标签提交与 GitHub Release。核对 wheel、sdist、tarball 的 `SHA256SUMS` 及 npm integrity，仓外从公开源安装并运行契约测试。不得用 dry-run、TestPyPI 或仅下载旧包替代。
- [ ] 依照 PR-5 的顺序审批并验证唯一目标 `YOAO-Plugins` 的正式锁 PR、开放消费者及最终默认分支。保留签名 `completed`、三个制品摘要和回归回执。用 `refresh` 验证复用已发布版本时不重复上传、不重复开 PR。任一条件未满足，不撤销旧仓访问权限、不归档。

## PR-6 · 更新下游链接与归档旧仓

- [ ] `YOAO-Plugins/main` 更新 `README.md`、`README.zh-CN.md` 和 `plugins/inference/libreyolo/README*.md`。依赖变更已由正式锁 PR 处理，不在链接 PR 再改版本、锁或 Dockerfile。
- [ ] 在 `Plugin-SDK/main` 提交双语迁移公告，指向主仓两个新目录，说明安装方式、包名、CLI 和历史 Release 链接不变。主仓新控制器已不为旧仓写检查，维护者须单独批准仅对旧仓停用 `SDK_GATE_ENABLED` 和对应规则集。核对审计时的规则集 `30947623` 仍属旧仓，再合入公告。不得放宽其余三仓保护。
- [ ] 核对旧发布入口仍冻结，主仓连续两个定时对账周期无错误，三仓普通 PR 均收到指定 App 的 `unrelated` 成功检查。维护者核对并移除 GitHub App 在旧仓的安装授权及残留的旧 Trusted Publisher，保留主仓绑定。再次检查主仓调度和权限。
- [ ] **另行取得维护者显式归档确认**后执行 `gh repo archive YOAO-Labs/Plugin-SDK`。确认 `gh api repos/YOAO-Labs/Plugin-SDK --jq .archived` 为 `true`，历史标签、Release 资产和下载链接仍可访问。按计划约定补充最终结果和正式文档路径。

## 异常与回退

- **切流前**：暂停迁入或撤回有问题的 PR。旧锁、旧发布来源和旧控制器仍有效。文档站若已切换，先恢复其可读的源码路径，再撤回迁入目录。
- **切流后、正式写入前**：停止新发布和关联合并，核实注册表、标签及在途作业确无新写入。需要恢复旧链路时，整体恢复锁、调用方、控制器和发布来源，核对签名登记与审批。先关闭新入口，再按授权恢复旧入口，禁止两个仓库并发发同一版本。
- **已部分或全部发包**：不移动标签、不覆盖制品、不回旧仓重发。核对原提交、运行、审批及摘要，仅通过原发布器恢复缺失文件。摘要冲突立即停止；需要改包时由维护者重新指定未发布版本。正式制品齐全而依赖更新失败时，沿用原 `root` 执行 `refresh`。
- **门禁故障**：暂停调度并停止合并。`SDK_GATE_ENABLED=false` 不解除必需检查，`sdk_gate.py --root <id> --run <run_id>` 只能诊断。修复或恢复能读取当前签名状态的控制器后重新对账，核对最新 head 上来自指定 App 的检查，再按正常审批恢复合并。不得删登记、伪造完成态或永久绕过分支保护。
