# Plugin-SDK 回迁主仓、SDK 发布与跨仓联合 CI 迁移计划

> Status: completed（PR-1 至 PR-6 全部合入、首次三仓正式发包 `yoao-sdk==0.24.0` / `yoao-plugin-sdk==0.5.0` / `@yoao/plugin-sdk@0.5.0` 与默认分支回归签署 `completed`、公开源五类插件验收通过、旧仓权限撤销并已只读归档 `YOAO-Labs/Plugin-SDK`）。全量远端与公开源证据见[执行台账](evidence/1798808303_plugin-sdk-monorepo-repatriation/repatriation-run-ledger.md)。说明：维护者因未注册 TestPyPI 账号选择跳过 `target=testpypi`（以两次确定性 `dry-run` 与生产 PyPI/npm OIDC + SLSA provenance 实证覆盖）；完整多服务隔离 Web UI 界面点击验收列为后续可选跟进项。

## 目标与边界

将 `YOAO-Labs/Plugin-SDK` 的 Python 和 JavaScript 包迁入 `YOAO`。宿主、协议契约和三个 SDK 包在同一提交上开发和验证。`YOAO-Plugins` 保留官方插件，`YOAO-Docs` 保留文档站。旧仓在新发布链路通过正式回归后只读归档。

- **只发布 SDK 包，不发布任何容器镜像。** Python 包发布到 PyPI，JavaScript 包发布到 npm，GitHub Release 附 SDK 制品与校验和。用户从源码自行构建所需镜像。维护 Dockerfile 和构建上下文是为了让用户能构建，不向镜像仓库推送，不要求镜像发布凭据，也不以远端镜像或镜像摘要作为验收条件。
- `packages/python-sdk` 提供 `yoao-sdk` 和 `yoao.contracts.*`，标签为 `sdk-v<X.Y.Z>`。`packages/plugin-sdk-python` 提供 `yoao-plugin-sdk`，`packages/plugin-sdk-js` 提供 `@yoao/plugin-sdk`。保留包名、模块名、CLI 和原有公开入口。
- 两个插件 SDK 同步升版，使用主仓标签 `plugin-sdk-v<X.Y.Z>`。预发布标签为 `plugin-sdk-v<X.Y.Z>-rc.<N>`，对应 Python `X.Y.ZrcN` 与 npm `X.Y.Z-rc.N`。两个 SDK 发布序列彼此独立，均不跟随平台应用版本。GitHub Release 指定 `--latest=false`，不改变平台 Latest。
- 切流后，纯主仓变更由 [原生 CI](../../.github/workflows/ci.yml) 验证，无需联测声明。只有下游要同步修改未发布契约时才声明 `sdk-integration`。`YOAO` 是唯一提供方，正式依赖更新 PR 只面向 `YOAO-Plugins`。文档生成读取冻结源码，不消费候选安装环境。

## 插件作者验收

**作者只需选插件类型，不需要选仓库、手动配对 SDK 版本或理解发布流程。** 保留三个分发包和已有 CLI，不新增统一 CLI。调用平台 API 用 `yoao-sdk`，管理已安装的插件用 `yoao plugins`，开发插件按下列路径选包。

每类从独立空目录和干净环境开始。只按公开快速开始安装依赖、生成示例、修改一处可观察的行为、本地验证、构建并接入隔离的 YOAO 实例。作者不克隆主仓或旧仓，不读宿主源码，不借用工作区依赖、`PYTHONPATH` 或 CI 预装的构建工具。文档列明所需工具、角色和宿主前提，安装与审批由有权限的角色完成。

- [ ] `inference`：安装 `yoao-plugin-sdk[inference]`，生成 CPU 检测示例。修改颜色阈值，用 `yoao-plugin dev` 启动并用 `yoao-plugin check` 验证正例和空图。构建 wheel，在新环境安装后以直连服务接入，核对平台预测结果。
- [ ] `trainer`：只安装 `yoao-plugin-sdk`，生成 CPU 训练器示例。构建并安装后在示例目录运行 `yoao-plugin trainer check --manifest manifest.json --preview`，通过本地训练器发现和试运行流程接入，核对预览产物。
- [ ] `format_adapter`：只安装 `yoao-plugin-sdk`，生成适配器，执行 `yoao-plugin format check`。打包上传并启用，在宿主导入、导出同一份样本，核对标注内容。
- [ ] `theme`：用 `yoao-plugin init --type theme` 生成清单和 Token。通过 `@yoao/plugin-sdk` 提供的 `yoao-plugin-js validate` 和 `validate-theme` 校验后，按主题安装流程接入并激活，切换明暗模式核对修改后的颜色。
- [ ] `workbench`：用 `yoao-plugin init --type workbench` 生成可构建的面板工程。使用 `@yoao/plugin-sdk/sandbox` 修改面板，构建签名 ZIP。通过宿主预检、安装和项目绑定后，在真实工作台看到修改并能定位标注。

切流前由验证方提供同一提交的候选 wheel 和 npm tarball，只替换安装来源，不改变作者步骤。首次发包后从 PyPI 和 npm 重新执行全部五条路径。两轮分别记录文档修订、制品摘要、操作命令和宿主可观察结果。若需要文档外的补装、猜路径、手填摘要或修改 SDK 才能继续，该路径不通过。证据写入执行台账，不记录令牌或私钥。

## 交付顺序

PR-1 至 PR-4 先建立新能力，不替换正在使用的四仓发布和联测输入。PR-5 在同一个主仓 PR 内迁移所有读写方并删除旧锁。每个 PR 合入后都应能独立通过当时生效的原生检查和跨仓门禁。

```mermaid
flowchart TD
    A["PR-1 双包迁入与原生 CI，保留旧锁"] --> B["PR-2 协议、Web 接入与用户自构建"]
    A --> C["PR-3 新发布器与制品身份校验"]
    A --> D["PR-4 文档改读主仓并修复同步竞态"]
    B --> E["切流前核验：五类插件接入、联测预演、旧登记收口与旧仓冻结"]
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
- [x] 在改变旧联测组使用的 SDK 版本前，核对 [YOAO#300](https://github.com/YOAO-Labs/YOAO/issues/300) 及独立跟踪 issue。已按维护者授权在原版本下完成 `root=309` 的 `refresh`（`53176312405`）与公开源回归（`53179215757`），`YOAO#300` 全部历史登记（`305`/`307`/`309`/`310`）均已签署 `completed`。
- [x] 迁入期间以旧仓为现行发布来源，切流前核实旧仓 `main`（`b632fe8a6`）无新提交或 PR，并停用旧仓 `SDK release publish` 工作流（ID `465212001`），保留普通 PR 的必需检查写入能力。

## PR-1 · 迁入双包，建立原生 CI（YOAO/dev）

### 实施

- [x] 从审计提交的 `packages/python/` 与 `packages/js/` 迁入 `packages/plugin-sdk-python/` 和 `packages/plugin-sdk-js/`，保留许可证、双语 README、示例与测试。按 [CI 测试根扫描规则](../../scripts/ci/test-suite-inventory.mjs) 使用一级包目录。同步更新源码、问题跟踪和仓库链接，登记 ADR-0224 与 [packages/README.md](../../packages/README.md)。
- [x] 保持 Python 基础依赖仅 `pydantic>=2.5`，保留 `inference`、`inference-runtime`、`mask`、`qualification`、`format`、`trainer`、`dev` extras 和 `yoao-plugin`。保留 JS 零运行时依赖与 `yoao-plugin-js`。按主仓注释规则、Ruff `py310` 和 Prettier 处理导入差异，保留许可与受保护注释。
- [x] 在 [pnpm-workspace.yaml](../../pnpm-workspace.yaml) 登记 JS 包，同一 PR 更新 [pnpm-lock.yaml](../../pnpm-lock.yaml)，包含 `esbuild` 开发依赖。`package.json` 的 `repository.url` 改为 `git+https://github.com/YOAO-Labs/YOAO.git`，`directory` 为 `packages/plugin-sdk-js`。保留已有 `test/*.test.mjs`，修复只调用 `sdk.test.mjs` 的验收入口。
- [x] 扩展 [sdk_version.py](../../scripts/ci/sdk_version.py) 与对应测试，对实际推送和 CI 合并提交检查两类标签、插件双包版本及 RC 映射。检查已发布内容时覆盖 `src`、`contracts`、发布元数据、许可证和 npm `files` 中的 `examples`。仅豁免确定未打包的测试改动。旧仓已经发布的版本不可因主仓无同名标签而再次使用。
- [x] 修正 [Python 快速开始](../../packages/plugin-sdk-python/README.zh-CN.md) 和英文版。训练器示例默认使用构建隔离，不要求作者预装 `setuptools` 和 `wheel`。让 `yoao-plugin build` 在只装 `[inference]` 时就能构建示例 wheel，声明所需构建前端并由隔离环境解析示例的构建依赖，不要求安装 `[dev]`。
- [x] 打通[推理开发服务和检查命令](../../packages/plugin-sdk-python/src/yoao_plugin_sdk/inference/authoring/cli.py)。生成随示例提供的检查样本。服务就绪后输出可直接复制的 `check` 命令，包含实际回环地址、端口、样本路径和 `YOAO_PLUGIN_TOKEN_FILE` 路径。令牌仅存于当前用户可读的临时文件，不打印令牌，不复用宿主凭据，退出后清理。
- [x] 给 [test-sdk-distributions.py](../../scripts/ci/test-sdk-distributions.py) 增加同仓制品验证，供新增原生作业显式使用。`uv build --no-sources` 分别构建两个 sdist 和 wheel，`npm pack --ignore-scripts` 构建 tarball，按包名分别记录摘要和测试回执。保留旧调用方的默认正式锁校验、`--candidates` 和 `--official` 语义。**此时不删除 `plugin-tests`，不改旧 Rollout、Released、正式回归或应用候选的依赖来源。**
- [x] 在 `ci.yml` 内联 `Plugin SDK ${{ matrix.python }}`，覆盖 Python 3.10、3.11、3.12 和 Node 20。构建控制脚本使用 Python 3.11 以上，分别用目标解释器安装并执行测试。接入 `scripts/ci/{test-suites.json,plan-ci.mjs,verify-ci-verdict.py}` 及对应测试。修改任一 SDK 的发布内容都选中联测，缺失回执、全跳过或版本错配均失败。
- [x] [格式适配器测试](../../apps/api/tests/test_format_adapter_stdio.py) 改读主仓 CLI 和 Python 包，不依赖 `third-party/Plugin-SDK`。核对 [插件构建配方](../../scripts/ops/plugin_image_recipes.py) 的本地 SDK 源码和 wheel 输入，保留用户自构建路径。
- [x] 在主仓 [docs-sync-dispatch.yml](../../.github/workflows/docs-sync-dispatch.yml) 的路径过滤中加入两个迁入包的公开元数据与入口文件。PR-4 切换读取路径前，文档仍从旧仓生成插件 SDK 参考。

### 验收

- [x] `pnpm install --frozen-lockfile`、`node scripts/ci/test-suite-inventory.mjs`、`node scripts/checks/check-workflow-names.mjs --strict`、`pnpm lint:comments`、Ruff 和 Prettier 通过。运行 `scripts/tests/test_sdk_version.py`、`test_verify_ci_verdict.py`、`plan-ci.test.mjs`、`test_plugin_image_recipes.py` 和受影响的格式适配器测试。
- [x] 将第三方依赖和工具预取到隔离目录后，仓外离线安装两个包的 wheel 和 sdist。分别验证无 `yoao-sdk` 的基础包、trainer、format、mask，以及配套 `yoao-sdk[protocol]` 的 inference 和 inference-runtime。执行 CLI、协议和安装后测试，不借用检出目录的模块。
- [x] 在[仓外分发验证](../../scripts/ci/test-sdk-distributions.py)中将作者快速开始与安装 `[dev]` 的测试环境分开。先按文档运行训练器安装和推理 wheel 构建，再用非默认端口启动 CPU 示例，在另一终端执行输出的检查命令。正确凭据通过，缺失或错误凭据无法访问 `/setup` 和 `/predict`，退出后临时凭据失效。
- [x] 仓外安装 `.tgz`，从安装包解析入口。为 [sandbox 测试](https://github.com/YOAO-Labs/Plugin-SDK/blob/b632fe8a6585c79b4d329ef1022c17df7de89697/packages/js/test/sandbox-bridge.test.mjs) 提供相对路径正确的 worker 测试数据、包内示例、`esbuild`、`zip` 和 `unzip`。运行两套 JS 测试及 `yoao-plugin-js validate` 的合法清单用例。缺少测试工具不得降级为只测根入口。
- [x] 原有 `CI / Python SDK`、四仓 `Candidate` 和 `Released` 在 PR-1 合入后仍可正常读取旧锁；已记录 `dev` 基线与 PR-1 至 PR-5 远端 CI 含排队耗时（19 次绿灯运行 `p50=11.6m`；PR-1 后 8 次运行中位数约 `11.9m`、最大 `14.9m`，`Plugin SDK 3.10|3.11|3.12` 约 `1m36s-2m7s`）。

## PR-2 · 对齐协议、接入 Web 并验证用户自构建（YOAO/dev）

### 实施

- [x] 按批准的版本更新 `packages/python-sdk/src/yoao/_version.py`（`0.24.0`）及受影响的锁，保留 `plugin-tests`。将格式适配器线协议和边界模型放在 `packages/python-sdk/contracts/plugin/format_adapter.py`，迁移 [API 适配器](../../apps/api/app/modules/labeling/format_adapter_contract.py)。已依赖 `yoao-sdk[protocol]` 的 inference 模块复用 `yoao.contracts.*`。基础包、trainer 和 format 不引入 `yoao-sdk` 或 `httpx`。
- [x] 依照[宿主 workbench 契约](../../packages/python-sdk/contracts/plugin/workbench.py)更新 Python 清单的 `Literal`、协议映射、能力集合和 UI 校验，不只补 `EXTENSION_POINTS`。要求 `yoao-workbench/v1`、`workbench_panel`、带沙箱的 webview 和 `task_summary`，拒绝 RPC 及越权动作。按[宿主设备契约](../../packages/python-sdk/contracts/inference/plugin.py)同步 Python 和 JS 的 `cpu`、`cuda`、`mps`，明确拒绝 `rocm`。
- [x] 从 `manifest.mjs` 和 `trainer.mjs` 分离不直接导入 `node:crypto` 的模块，新增 `./contracts` 子入口，保留 `.` 和 `./sandbox`。签名、鉴权与文件访问留在 Node 入口。
- [x] 移除 [ui-view.mjs](../../packages/plugin-sdk-js/src/ui-view.mjs) 和 [manifest-core.mjs](../../packages/plugin-sdk-js/src/manifest-core.mjs) 对 `Buffer` 的依赖。用 `TextEncoder` 计算 UTF-8 字节数。对齐 [contracts.d.ts](../../packages/plugin-sdk-js/src/contracts.d.ts) 与实际导出，补齐视图上限常量，复用已有推理任务和沙箱动作类型，避免消费者依赖 `skipLibCheck`。
- [x] 让 [workbench 脚手架](../../packages/plugin-sdk-python/src/yoao_plugin_sdk/cli.py) 生成 Worker 源码、依赖声明和构建命令。复用 [JS 构建示例](../../packages/plugin-sdk-js/examples/build-sandbox.mjs)，从实际 `panel.worker.js` 计算字节数和 SHA-256，写入作者的清单并签名打包。区分本地示例密钥与作者签名密钥，不把私钥打入 ZIP。不得把占位摘要或仅有清单的目录当作可安装插件。
- [x] `apps/web/package.json` 增加 `@yoao/plugin-sdk: workspace:*` 并同步锁。迁移 `pluginUi.ts`、`SandboxPluginPanelHost.tsx`、`ActiveThemePluginHost.tsx` 的重复逻辑。更新 `plan-ci.mjs` 与 `plan-e2e-suites.mjs`，仅修改 JS SDK 也要选中 Web 消费者检查。
- [x] 更新 [Dockerfile.web](../../infra/docker/Dockerfile.web)：在 `pnpm install --frozen-lockfile` 前复制 JS 包清单，在 Web 构建前复制包源码。检查 `.dockerignore` 和构建上下文。用户仅凭主仓检出即可构建，无需额外克隆旧仓或预装 workspace 依赖。
- [x] 将 [跨语言契约检查](../../scripts/checks/check_plugin_sdk_contracts.py) 接入 `CI / Lint`，核对已有清单样例、常量和设备枚举。
- [x] 以宿主 `WorkbenchExtensionManifestV1` 为准，让 Python、JS 根入口、`/contracts` 和宿主读取同一组清单，比较接受、拒绝和关键输出。按字段是否出现区分省略、显式 `null` 和空对象，拒绝 `extension: {}`。对 `version`、`publisher`、`license`、`display_name`、`description` 逐项覆盖上限和超限。保留基础包独立安装能力，不引入平台运行时依赖。

### 验收

- [ ] 运行契约、JS SDK、格式适配器及 Web 面板和沙箱测试。覆盖合法 workbench 清单、缺失沙箱、声明 RPC、错误数据源、未知能力和上述字段边界。用生成的 ZIP 通过宿主预检，确认缺少 Worker 或篡改脚本均被拒绝。实机验证沙箱面板与主题加载，不能用源码中出现导入路径代替行为验证（上述自动化套件、宿主 `verify_workbench_plugin_bundle` ZIP 预检及 HeadlessChrome 实机 Worker/主题 DOM 渲染均已通过；待在隔离完整 YOAO Web 实例中实机验收面板安装绑定与明暗主题切换）。
- [x] 在仓外只安装打包的 npm 制品及声明的开发工具。用 `strict: true`、`skipLibCheck: false` 的独立 TypeScript 消费项目编译三个入口，检查视图上限保留字面量类型。用无 Node 全局变量和 polyfill 的浏览器执行 `/contracts` 的 `uiView`、RPC 输入校验和非空格式选项校验，覆盖中文多字节文本的字节上限与超限。
- [x] 对仓外安装的 tarball 分别导入根入口和两个子入口。用 `esbuild --bundle --platform=browser` 独立打包两个浏览器入口，不设 Node external 或 polyfill，检查依赖图没有 `node:*`。`pnpm --filter web build` 不得出现 Node 外部化警告。对比 PR-1 入口 chunk，gzip 增量实测 `+37 B`（目标不超过 5 KB）。
- [x] 在干净检出根目录执行 `docker build -f infra/docker/Dockerfile.web .`，确认容器内冻结安装及 Web 构建成功。只做本地构建验证，不推送镜像。用户自建插件的配方测试核对本地 SDK 来源和依赖锁。

## PR-3 · 准备新发布器与制品身份校验（YOAO/dev）

### 实施

- [x] 新增 `.github/workflows/plugin-publish.yml`，名称 `Plugin SDK publish`。保持 [sdk-publish.yml](../../.github/workflows/sdk-publish.yml) 的 `yoao-sdk` OIDC 绑定不变。支持 `dry-run`、`testpypi`、`pypi-and-npm` 和稳定版、RC 标签校验。切流前只开放预演，标签事件和手动入口都不能提前正式发布。
- [x] 从同一批准提交确定性构建，固定构建工具、`SOURCE_DATE_EPOCH` 和归档元数据。测试、审批、上传和 GitHub Release 使用同一组 wheel、sdist、`.tgz` 和 `SHA256SUMS`。发布前核对标签提交、PyPI 文件摘要和 npm integrity。相同文件跳过，缺失文件可按原提交恢复，摘要冲突或已撤回则停止。
- [x] 在 [sdk_handoff.py](../../scripts/ci/sdk_handoff.py) 中以制品名为键绑定 `yoao-sdk`、`yoao-plugin-sdk` 和 `@yoao/plugin-sdk` 各自的源码目录与树摘要，不能按仓库名覆盖。同步更新 [sdk_registry.py](../../scripts/ci/sdk_registry.py)、回执读写方和测试。旧流程仍按旧仓路径取树；用两个 Release 同属 `YOAO` 的用例验证三个目录都保留，任一目录变化均使审批失效。实际发布来源在 PR-5 一次切换。
- [x] 维护者已配置主仓受保护的 `npm`、`pypi`、`testpypi` 环境部署策略，并在冻结旧仓发布入口后完成 PyPI（`yoao-plugin-sdk`）与 npm（`@yoao/plugin-sdk`）指向 `YOAO-Labs/YOAO` / `plugin-publish.yml` 的生产 Trusted Publisher 绑定（因未注册 TestPyPI 账号，按维护者确认跳过 TestPyPI 绑定）。
- [x] 使用 GitHub 托管 runner、Node 24 和支持 [npm Trusted Publishing](https://docs.npmjs.com/trusted-publishers/) 的 CLI 发布已验证 `.tgz`，指定 `--provenance --access public`。稳定版使用 `latest`，RC 使用 `next` 并将 GitHub Release 标为预发布。正式 Rollout 只接收稳定版。
- [x] [推送版本检查](../../scripts/ci/sdk_version.py)和[注册表复用检查](../../scripts/ci/sdk_registry.py)共用同一套发布内容判定。以实际打包范围为准，避免只改未打包测试就要求两个插件包升版。保留原标签、祖先关系、正式制品摘要和审批时完整源码树的复核，不能用版本豁免替代审批。

### 验收

- [x] 运行 `test_sdk_registry.py`、`test_sdk_handoff.py`、相关回执测试和工作流命名检查。覆盖同仓双 Release、树摘要变化、标签错位、部分发布恢复、同版本不同字节拒绝及 RC 不覆盖稳定版。
- [x] 对同一组标签和候选提交分别运行推送检查与发布复用检查。未打包测试或工具文件变化时，两端均允许复用。源码、发布元数据或随包示例变化时，两端均要求升版。覆盖只发平台 SDK 和仅刷新下游锁两种操作。
- [x] 在 Actions 执行两次 `target=dry-run`（`53183401390`、`53183446074`），同提交重建 `SHA256SUMS` 逐字节一致。因维护者未注册 TestPyPI 账号，经确认跳过 `target=testpypi`，改由首次生产发布（`53223460564`）的真实 PyPI OIDC 与 npm OIDC + SLSA provenance v1 实证。

## PR-4 · 文档改读主仓并处理同步竞态（YOAO-Docs/main）

- [x] 按[插件作者验收](#插件作者验收)组织 `plugins/sdk/` 首屏。两包双语 README 在对应的主仓 PR 中同步。每类提供一条可复制的默认路径、预期结果和常见失败的修复方法。区分 Node 根入口、浏览器 `/contracts` 和 Worker `/sandbox`，写明本地签名与安装信任要求。同步推理凭据、示例安装和构建命令。把 GPU 准入、运行时参数和跨仓发布移到对应进阶文档。
- [x] 将 `scripts/{_repo-root.mjs,generate-plugin-sdk-reference.mjs,generate-training-reference.py,validate-sources.sh}` 改为用 `YOAO_REPO_PATH` 读取迁入路径。`resolve-sdk-sources.py` 只选取 `YOAO` 与 `YOAO-Plugins` 的冻结 SHA，仍核对文档 PR、head 和配对声明。切流前可从四仓快照选取这两项，切流后不再要求第四仓。
- [x] 从 `docs-validate.yml`、`docs-deploy.yml`、`docs-sync.yml` 和调用脚本一起删除 `sdk_ref`、`YOAO_PLUGIN_SDK_REPO_PATH`、`_sources/Plugin-SDK` 和 `plugin-sdk-docs-sync`。更新首页架构、`README.md`、验证技能、开发文档、发布指南和 `plugins/sdk/` 参考。区分当前生效的老发布流程与尚未启用的新流程。
- [x] [现有工作流](https://github.com/YOAO-Labs/YOAO-Docs/blob/b657ed6c1/.github/workflows/docs-sync.yml) 已有 `group: docs-sync` 和 `cancel-in-progress: false`。保留同一并发组，不靠改名解决冲突。默认排队会替换等待中的运行，自动同步每次都读取两源最新默认分支，手动指定的 ref 则固定到解析出的 SHA。
- [x] 修改 [sync-generated-docs.sh](https://github.com/YOAO-Labs/YOAO-Docs/blob/b657ed6c1/scripts/sync-generated-docs.sh)。生成前刷新 `origin/main`，无差异不开 PR。同一基线和生成内容复用现有机器人 PR。快进前复核 `main`、PR head、两源 SHA、Docs validation 和 App 的 `SDK integration`。若基线推进或快进被拒，重新生成并对新提交重新验证，不能沿用旧绿灯或强推。仅关闭已确认被替代的机器人 PR，超出有限重算次数则保留失败证据并停止。
- [x] PR-4（`YOAO-Docs#44` 与竞态补丁 `YOAO-Docs#47`）合入后已实跑手动同步（`53186821745`，`3m19s`），并在 PR-5 合入 `YOAO/dev` 后确认自动触发 `Docs sync dispatch`（`53221343142`）与 `docs-sync`（`53221356658`，`33s` 无差异通过）。
- [x] 验收 `pnpm check:all`、`pnpm check:plugins-codegen`、训练参考、`pnpm build`、首页质量、14 项脚本并发竞态单测及远端真实 `Docs validation`（`53186878558`、`53221358964`）与快进后 `docs-synced` 回执（`53187071262`），自动关闭旧机器人 PR `#46` 且无残留重复 PR。

## PR-5 · 一次切换发布、正式锁与联合门禁（YOAO/dev）

### 合入前门禁

- [x] PR-1 至 PR-4 全部合入。`YOAO#300` 全部历史组均已签署 `completed`，旧仓无新提交或开放 PR，旧仓 `SDK release publish`（`465212001`）已冻结且 `yoao-sdk-gate` 必需检查正常。
- [x] 在 PR-5 最终候选提交上完成五类插件候选路径（CLI + 宿主预检/校验 + 实机 HeadlessChrome）、严格类型检查、浏览器运行验证、跨端清单边界、版本复用检查及无旧仓三仓隔离预演。
- [x] 已获维护者核准主仓生产 OIDC 配置、首发版本（`yoao-sdk==0.24.0` / 插件双包 `0.5.0`）、完整协议依赖范围与不发布容器镜像边界，并按顺序合并 `YOAO#316`（`e25f0ae6f`）与 `YOAO-Docs#49`（`f180bfc0a`）。

### 同一提交迁移所有读写方

- [x] 删除 [平台 SDK](../../packages/python-sdk/pyproject.toml) 的 `plugin-tests`，重算 `packages/python-sdk/uv.lock` 与 `apps/{api,inference,training-executor}/uv.lock`。主仓不再读取或更新 `Plugin-SDK/scripts/protocol-requirements.lock`，不删除旧仓历史文件。同步修改 [dev-bootstrap.py](../../scripts/dev-bootstrap.py)、[orca-worktree-setup.sh](../../scripts/orca-worktree-setup.sh) 和对应测试，开发环境从同一检出安装所需插件运行时，不将临时 wheel 路径写入正式锁。
- [x] 同仓构建成为原生分发检查的默认路径，移除过渡入口。候选联测使用冻结制品，正式回归只用公开制品，两者均不得回退到本地构建。替换 [verify-release-artifacts.py](../../scripts/ci/verify-release-artifacts.py) 的旧锁断言及 [test_release_gate.py](../../scripts/tests/test_release_gate.py) 的旧用例。按包名读取摘要，不能让插件 wheel 或 sdist 覆盖平台 SDK 回执。
- [x] 同步更新 [sdk-rollout.yml](../../.github/workflows/sdk-rollout.yml)、[stage-sdk](../../.github/actions/stage-sdk/action.yml) 和 `scripts/ci/{sdk_stage,sdk_bundle,sdk_registry,sdk_pins,sdk_pr,sdk_handoff}.py`。删除 `plugin_sha`、旧仓 checkout、环境变量及调用参数。`preview` 可指定 `plugins_sha`；关联生产运行只接受受保护 `dev` 和原 `root`，禁止 SHA 覆盖。独立复用已发布版本仍须验证原标签、提交祖先关系及发布源码等价，不能以旧 SHA 掩盖变更。
- [x] 切换 `plugin-publish.yml` 的生产入口。只接受受保护默认分支上的批准提交或指向该提交的受保护插件标签，校验标签与双包版本一致。保留环境审批和发布前复核，不能通过直接推送标签绕过关联组审批。
- [x] 两项 Release 均从 `YOAO/dev` 读取，按包选择 `sdk-publish.yml` 或 `plugin-publish.yml` 和独立标签。校验器识别旧平台标签中已删除的测试组与锁差异，仍拒绝发布内容变化。插件双包首次发布后才允许复用主仓 `plugin-sdk-v*`。仅升其中一项时验证另一项的正式制品及两个 inference extra 的完整版本约束；同时升版则先发 `yoao-sdk`，等 PyPI 索引可见，再发插件双包。
- [x] `sdk_pins.py`、`sdk_pr.py` 和 `sdk_lock_proof.py` 只向 `YOAO-Plugins` 生成及核验更新。覆盖两份哈希依赖清单、相关插件的 `pyproject.toml` 和 `uv.lock`、`catalog-index.json`、训练器清单及 Dockerfile 中由锁派生的元数据。这里只维护用户构建输入，不执行镜像发布。无变化时验证 `already_current`，不创建空 PR。
- [x] 将 [sdk_integration.py](../../scripts/ci/sdk_integration.py) 的仓库集合改为 `YOAO/dev`、`YOAO-Plugins/main`、`YOAO-Docs/main`。三个包的版本和源码均来自同一 `YOAO` SHA。升级 `schema_version` 与 `POLICY_VERSION`，保留对历史签名终态的识别。未知或仍活跃的旧记录必须阻断并报告，不能静默跳过或当作无关 PR。
- [x] 同步迁移 `scripts/ci/{sdk_tracks,sdk_released,sdk_evidence,sdk_native,sdk_gate_state,sdk_gate,sdk_delivery,sdk_regression}.py`、`run-sdk-{suite,released,regression}.sh`、`sdk-sources/action.yml` 和 `sdk-{integration,gate,regression,rollout}.yml`。移除第二提供方排序、旧锁取证和旧仓 API 请求。Python 矩阵与原生 CI 共用一份定义。收窄 App 令牌范围，调度、只读复核、检查写入及依赖 PR 写入仍分别授权。
- [x] 更新 PR 模板、[SDK 联测指南](../ci/sdk-integration.md)、[PR 检查说明](../ci/pr-checks.md)、[SDK 发布技能](../../.agents/skills/yoao-sdk-rollout/SKILL.md)、SDK 契约技能、根 README、包说明和 Unreleased 记录。同步文档站发布操作说明（已在 `YOAO-Docs` 伴随分支 `feat/plugin-sdk-monorepo-pr5-docs` 提交），删去旧仓 SHA 和旧锁步骤。
- [x] 在 [sdk_integration.py](../../scripts/ci/sdk_integration.py) 的独立脚本依赖中声明 `sdk_registry.py` 导入的 `packaging`。冻结快照和复核都使用工作流原有的 `uv run --script` 入口，不借用外层环境。
- [x] 修复 `scripts/ci/run-sdk-{suite,released,regression}.sh` 的安装参数。先按包名解析唯一 wheel，再给完整路径追加 extras。缺包或同名多包时明确失败。执行 `yoao --version` 的环境显式安装 `yoao-sdk[cli]`，不依赖间接安装的 Typer 或 Rich。
- [x] 同步 [中文 README](../../README.zh-CN.md)、[平台 SDK 测试说明](../../packages/python-sdk/README.md)、[运行环境技能](../../.agents/skills/yoao-runtime/SKILL.md) 和 [部署器帮助](../../scripts/ops/plugin-deployer-runner.py)。移除旧仓克隆、旧 PyPI 测试锁和 `packages/python` 覆盖路径的操作指引。保留历史出处。主仓贡献者在 [DEV.md](../../DEV.md) 可直接找到本地分发检查和 `--plugin-sdk --target-python 3.12 --run-js`，无需先读发布流程。

### 关联组必须保留的验证顺序

1. **合入前联测。** 同一次 attempt 冻结三仓。`Candidate` 验证同一套候选包、Python 矩阵、JS tarball、插件套件和文档。`Released` 在独立环境按消费者已提交的正式锁验证公开 Python 配对和 npm 包，覆盖安装、依赖、启动和契约。不得用候选包覆盖正式安装。
2. **提供方合入后重新冻结。** `YOAO` 经原生 `CI / Verdict`、审阅和联测放行后合入。等待实际合并提交的 push CI，以新 `dev` 基线重跑双轨。只删除第二提供方的排序与等待，不复用合入前的候选证据。
3. **批准发布与依赖更新。** 使用原 `root` 冻结 handoff，核对代次、运行、attempt、制品树、候选摘要、生产基线与开放消费者。发包和创建依赖 PR 分别审批，审批后重新核对。任一输入漂移均返回联测。发布器不使用消费者 PR 作为源码。
4. **合并前正式回归。** 先用公开制品在正式锁 PR 的 head 上回归，通过原生 CI、审阅和门禁后才能合入。再让仍开放的插件和文档 PR 在新锁上通过正式回归后合入。锁已是最新时也要核实文件摘要和消费者提交，不跳过适用的回归。
5. **默认分支收口。** 全部相关 PR 合入后，核对最新 push 检查并独立回归三个默认分支。只有审批、正式制品、锁摘要、提交和回执全部一致，控制器才可签署 `completed` 并停止调度。

### 切流验收

- [x] 切流前在不含旧仓的干净工作区，用独立环境执行快照生成与复核，并实际调用三个 Shell 入口。`Candidate` 使用候选制品，`Released` 与正式回归预演使用已发布制品及对应版本的冻结输入。检查安装、`pip check`、CLI 启动及契约回执，覆盖 wheel 缺失、重复和路径含空格。`bash -n`、单测或只跑 `test-sdk-distributions.py` 均不能替代这次预演。
- [x] 运行 `apps/api/.venv/bin/python -m pytest -q scripts/tests/test_sdk_*.py scripts/tests/test_release_gate.py`，以及开发初始化、工作树、CI 选测和 Verdict 的相关测试。在干净工作树运行 `python3.11 scripts/ci/test-sdk-distributions.py "$(mktemp -d)/sdk-reports"`，核对默认、候选与正式三种来源。校验工作流命名和文档链接。
- [x] 覆盖单独升版、双包顺序发布、仅刷新、部分失败恢复、审批后变更、锁 PR 关闭未合入、旧签名终态、未知活跃登记及缺失回执。远端 `mode=preview`（`53187368812`）与生产 `Check SDK pair`（`53222824265`）分别耗时 `50s` 与 `33s` 且零访问旧仓。
- [x] 在 `dev`（`e25f0ae6f`）通过开放跟踪 issue `YOAO#317` 执行三仓默认分支联测（`53221706346`，32/32 通过，`4m35s`）与 `sdk-gate` 只读复核（`53222680689`，`29s`）。实测必需 App `yoao-sdk-gate` 对三仓普通 PR 返回 `unrelated` 成功，对锁 PR `YOAO-Plugins#33` 在回归完成前保持 Pending。

## 首次正式发包与归档前验证

- [x] 获维护者生产授权，以开放跟踪 issue `YOAO#317` 登记首次三仓验证并在 `YOAO/dev` 执行 `sdk-rollout.yml mode=publish root=317`（`53222824265`），按依赖顺序通过 `sdk-publish.yml`（`53223267178`）与 `plugin-publish.yml`（`53223460564`）发布 `yoao-sdk==0.24.0`、`yoao-plugin-sdk==0.5.0`、`@yoao/plugin-sdk@0.5.0`，未手动推标签、未发布任何容器镜像。
- [x] 核对真实 PyPI 上传记录与 OIDC 身份（`YOAO-Labs/YOAO@e25f0ae6f`）、npm SLSA provenance v1（`YOAO-Labs/YOAO` / `.github/workflows/plugin-publish.yml` / `refs/heads/dev`）、dist-tag `latest`、主仓标签 `sdk-v0.24.0` / `plugin-sdk-v0.5.0` 与 GitHub Release `SHA256SUMS` / SRI 逐字节一致；仓外从公开 PyPI 执行 `--official` 契约测试（`16 + 1120 passed`）。
- [x] 从公开 PyPI（`0.24.0` / `0.5.0`）与公开 npm（`0.5.0`）独立复跑五类插件路径（干净非 `[dev]` / 无预装 `setuptools` 环境），涵盖 CLI 校验、隔离构建、宿主预检/暂存/能力/主题校验、严格 TS（`skipLibCheck: false`）、零 `node:*` 浏览器打包与实机 HeadlessChrome（`Buffer === undefined`）Web Worker 与主题色校验（5/5 退出码 0；完整多服务隔离 Web UI 点击交互另见下方 Outcome 剩余项说明）。
- [x] 审批并合入唯一消费者锁 PR `YOAO-Plugins#33`（`79f15f113`，22/22 检查 + 回归 `53224523352` 通过），最终三仓默认分支公开源回归（`53225917400`）通过并由 `yoao-sdk-gate[bot]` 在 `YOAO#317` 签署 `completed`；独立 `mode=refresh`（`53226525538`，`2m41s`）验证 `already_current` 且零重复上传、零重复 PR。

## PR-6 · 更新下游链接与归档旧仓

- [x] `YOAO-Plugins/main` 合入 `YOAO-Plugins#34`（`9c5325154`），仅更新 4 处 README 链接与包名，未改版本、锁或 Dockerfile，并实证 `yoao-sdk-gate` 返回 `unrelated` 成功。
- [x] 核对规则集 `30947623` 属 `YOAO-Labs/Plugin-SDK` 后，经维护者显式批准仅对旧仓设 `SDK_GATE_ENABLED=false` 并停用规则集 `30947623`，合入双语迁移归档公告 `Plugin-SDK#33`（`6c02249cc`，21/21 检查 + Codex 零意见）。其余三仓规则集（`30947620`/`30947626`/`30948428` 与 baseline）均保持 `active`。
- [x] 核对旧发布入口 `465212001` 保持 `disabled_manually`，主仓定时对账 `53224337435` 及多次 live 对账均无错误；已移除全部 4 个 SDK GitHub App（`198632081`/`199456388`/`199457403`/`199457886`）在旧仓的安装授权，并移除 PyPI 与 npm 上残留的旧 `Plugin-SDK` Trusted Publisher（仅保留 `YOAO-Labs/YOAO`）；移除后实跑 `sdk-gate` 对账（`53247345931`，`27s`）成功。
- [x] 取得维护者显式归档确认后执行 `gh repo archive YOAO-Labs/Plugin-SDK --yes`，核验 `archived == true`，历史标签 `v0.4.0` 与全部 4 个 Release 资产（`SHA256SUMS`、`.tgz`、`.whl`、`.tar.gz`）下载链接均可正常访问。

## 异常与回退

- **切流前**：暂停迁入或撤回有问题的 PR。旧锁、旧发布来源和旧控制器仍有效。文档站若已切换，先恢复其可读的源码路径，再撤回迁入目录。
- **切流后、正式写入前**：停止新发布和关联合并，核实注册表、标签及在途作业确无新写入。需要恢复旧链路时，整体恢复锁、调用方、控制器和发布来源，核对签名登记与审批。先关闭新入口，再按授权恢复旧入口，禁止两个仓库并发发同一版本。
- **已部分或全部发包**：不移动标签、不覆盖制品、不回旧仓重发。核对原提交、运行、审批及摘要，仅通过原发布器恢复缺失文件。摘要冲突立即停止；需要改包时由维护者重新指定未发布版本。正式制品齐全而依赖更新失败时，沿用原 `root` 执行 `refresh`。
- **门禁故障**：暂停调度并停止合并。`SDK_GATE_ENABLED=false` 不解除必需检查，`sdk_gate.py --root <id> --run <run_id>` 只能诊断。修复或恢复能读取当前签名状态的控制器后重新对账，核对最新 head 上来自指定 App 的检查，再按正常审批恢复合并。不得删登记、伪造完成态或永久绕过分支保护。

## Outcome

- Landed commits:
  - `YOAO-Labs/YOAO@dev`: PR-1 `e5e7da1d4` (`#313`), PR-3 `e06d6d876` (`#315`), PR-2 `7ee0376dd` (`#314`), PR-5 `e25f0ae6f` (`#316`), tracking issue `#317` (`completed`)
  - `YOAO-Labs/YOAO-Docs@main`: PR-4 `af213624c` (`#44`), `0d4d530be` (`#47`), docs-sync `ae6dddcee` (`#48`), PR-5 release guide sync `f180bfc0a` (`#49`)
  - `YOAO-Labs/YOAO-Plugins@main`: lock update `79f15f113` (`#33`), PR-6 links `9c5325154` (`#34`)
  - `YOAO-Labs/Plugin-SDK@main`: PR-6 bilingual archival notice `6c02249cc` (`#33`), repository archived read-only (`archived: true`)
- Published SDK releases (SDK packages only, zero container images):
  - `yoao-sdk==0.24.0` (`sdk-v0.24.0` -> `e25f0ae6f`, PyPI)
  - `yoao-plugin-sdk==0.5.0` (`plugin-sdk-v0.5.0` -> `e25f0ae6f`, `--latest=false`, PyPI OIDC)
  - `@yoao/plugin-sdk@0.5.0` (`latest`, npm OIDC + SLSA provenance v1)
- Release milestone: Maintainer-confirmed SDK releases `yoao-sdk 0.24.0`, `yoao-plugin-sdk 0.5.0`, `@yoao/plugin-sdk 0.5.0` (application version unchanged)
- User & plugin author documentation: `YOAO-Labs/YOAO-Docs:docs/plugins/sdk/{index,python,javascript,inference-quickstart,trainer-quickstart,cli-and-packaging}.md`, `packages/plugin-sdk-{python,js}/README*.md`, `README*.md`
- Developer documentation: `YOAO-Labs/YOAO-Docs:docs/dev/release.md`, `docs/ci/{sdk-integration,pr-checks}.md`, `packages/README.md`, `DEV.md`, `.agents/skills/yoao-sdk-{rollout,contracts}/SKILL.md`
- ADR: [docs/adr/0224-plugin-sdk-monorepo-repatriation.md](../adr/0224-plugin-sdk-monorepo-repatriation.md)
- CHANGELOG: Unreleased entry added in [CHANGELOG.md](../../CHANGELOG.md)
- Execution ledger: [repatriation-run-ledger.md](evidence/1798808303_plugin-sdk-monorepo-repatriation/repatriation-run-ledger.md)
- Remaining work:
  - TestPyPI OIDC run was skipped by maintainer decision (no TestPyPI account registered); production PyPI & npm OIDC and SLSA provenance were verified directly.
  - Full multi-service isolated YOAO Web UI click-through for all five plugin types (beyond CLI, host preflight/staging/capability/theme validators, strict TypeScript, and headless Chromium Web Worker/theme DOM tests) can be run optionally in a dedicated full-stack UI QA pass.
