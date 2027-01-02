# SDK 跨仓联测、门禁与发布

## 本地 SDK 插件联测

在主仓根目录用 Python 3.11 以上、`packaging` 和 uv 检查插件仓的正式 SDK 依赖。`--workspace` 指向包含 `YOAO-Plugins` 检出的父目录，默认为 `third-party`。只核对 Git 提交中的锁、版本、官方来源和 SHA-256，不安装、不联网：

```bash
apps/api/.venv/bin/python scripts/ci/sdk_released.py --suite libreyolo-python311 --check-locks
```

要执行完整套件，请使用带 `scripts/test-sdk-candidates.sh` 的独立插件检出，初始化所需子模块，去掉 `--check-locks`。可选套件见 `--help`。脚本创建临时环境，从正式源安装 SDK，不覆盖候选包，并在运行后复核各锁。输出分别报告安装、依赖检查、启动和契约测试；`not_run` 表示未执行。完整安装可能下载数 GB，SAM3 会给检出中的子模块应用补丁。

插件脚本仅在本地共享按 SHA-256 校验的第三方 wheel，不共享 SDK、虚拟环境或正式轨道的 pip/uv 缓存。默认缓存目录为 `${XDG_CACHE_HOME:-$HOME/.cache}/yoao/sdk-wheels`，可用 `YOAO_SDK_WHEEL_CACHE` 指定。共用目录的重型安装串行执行。镜像缺包或连接失败时回退官方源，摘要不一致时停止。查看 `source`、`cache_hit` 和 `downloaded_bytes` 了解 wheel 的下载情况（不含索引、构建工具、SDK 和网络协议开销）。`YOAO_SDK_WHEEL_OFFLINE=1` 只禁止第三方 wheel 缓存未命中时下载，不是整套联测的断网开关。

## SDK 联测快照

纯主仓（含 `yoao-sdk`、`yoao-plugin-sdk`、`@yoao/plugin-sdk` 与平台宿主）改动由主仓原生 CI（`CI / Python SDK`、`CI / Plugin SDK 3.10|3.11|3.12`、`CI / Lint`、`CI / Web`）直接验证，无需声明跨仓联测。

仅当下游 `YOAO-Plugins` 或 `YOAO-Docs` 需要同步适配未发布契约时，在 YOAO PR 正文中加入一个独立的 `yaml` 代码块；只有下游改动时，改用开放的 YOAO 跟踪 issue。下例中的数字是各仓的 PR 号，不是提交 SHA：

```yaml
sdk-integration:
  id: plugin-ui-proposals
  repositories:
    YOAO-Plugins: 18
    YOAO-Docs: 24
```

`id` 用小写字母、数字和连字符。`repositories` 可省略；对未点名的下游仓库（仅 `YOAO-Plugins`、`YOAO-Docs`），协调器查找正文中以同样格式声明相同 `id` 的开放 PR。匹配多个时须指定编号，无匹配时冻结该仓的默认分支。普通链接、同名分支和 HTML 注释不参与配对。目标仅限 `YOAO/dev` 和两个下游仓的 `main`。开放 PR 使用实际 head，已合入 PR 使用包含合并提交的当前目标分支。

在主仓根目录使用已登录的 GitHub CLI 和 uv 读取快照。`ROOT` 为主仓 PR 或 issue 号。首次登记保存到新文件；重算时必须提供上次快照，防止成员关闭或退出后被默认分支替代：

```bash
snapshot_dir=$(mktemp -d)
uv run --script scripts/ci/sdk_integration.py --root "$ROOT" \
  --output "$snapshot_dir/sdk-integration.json"
uv run --script scripts/ci/sdk_integration.py --root "$ROOT" \
  --previous "$snapshot_dir/sdk-integration.json" --output "$snapshot_dir/next.json"
```

快照记录三仓 `checkout_sha`、目标分支、PR head、合并提交、三个同仓 SDK 包源码版本（均取自 `YOAO` 冻结提交）和 `integration_digest`。按 `checkout_sha` 检出到同一目录下的 `YOAO`、`YOAO-Plugins` 和 `YOAO-Docs` 后，使用 `--previous <快照> --verify-workspace <目录>` 复查三个 HEAD 和远端输入。历史 PR 没有声明时，仅在三个 PR 均已合入的情况下可传 `--migration <上述 YAML 文件>`，不自动推断旧链接。

在 `dev` 手动运行 **SDK integration**：`root` 填主仓编号，`registration` 首次填 `new`，之后填上次成功上传快照的运行 ID，即使后续验证失败也沿用该登记。工作流冻结三仓，从 `YOAO` 同一提交构建一套平台 sdist、两份 Python wheel 和插件 npm 包。候选分发、临时锁、插件 SDK 协议矩阵（与原生 CI 共用 `scripts/ci/test-suites.json` 的 Python 版本列表）、JS 包入口、插件 CPU 与训练器检查使用同一次构建；文档按 `YOAO` 与 `YOAO-Plugins` 两仓冻结源码校验并构建，不部署。

按本次 attempt 查看 `sdk-integration-<attempt>` 快照、`sdk-bundle-<attempt>` 制品与清单、`sdk-receipt-<attempt>-<suite>` 单项回执和 `sdk-results-<attempt>` 汇总。消费者只按本次上传 ID 下载，校验摘要和实际检出；汇总前再核对远端输入。跨 attempt 的回执和制品不能混用，请完整重跑。快照过期时用留存快照在本地重算，不用 `new` 绕过成员检查。不要提交快照或临时锁。

**SDK integration** 并行显示两个独立结果，不替代原生 CI、审阅或发布批准，不发包、不改仓库规则，也不创建或合并 PR。

- `Candidate`：验证同一次构建的配套源码。临时锁和仓外离线安装仅用于预览，不写入正式依赖更新。
- `Released`：从原始检出和独立缓存验证 `YOAO-Plugins` 已提交的 `uv.lock`、哈希锁与公开 PyPI/npm 源，不下载候选制品。`public-python` 按 `YOAO-Plugins` 正式锁验证公开 Python 配对，`public-javascript` 按同一插件版本从 npm 安装并校验，`attribute-qc` 单独按正式锁安装示例。

检查 `sdk-released-<attempt>-<suite>` 中的锁摘要、版本、来源及 `install`、`dependencies`、`startup`、`contract` 四个阶段。`not_run` 表示前置条件未满足，不能视为通过。`Compare SDK tracks` 只接受同一 attempt 两轨均通过；若仅候选通过，保留失败回执，先处理依赖缺口，不替换正式锁或覆盖安装。普通 PR 和默认分支的原生 CI 使用同仓源码构建与验证，不依赖已发布外部锁。

## SDK 合并前复核

只读复核：在主仓 **SDK gate** 同时填写 `root`、`run`，或用有三仓读取权限的 GitHub CLI 在主仓运行以下命令。`RUN` 是 **SDK integration** 从 `dev` 调度返回的运行编号，不是某个 job 或最近一次成功的编号。

```bash
uv run --script scripts/ci/sdk_gate.py --root "$ROOT" --run "$RUN"
```

核对三仓当前提交、最新完整 attempt 的制品与正式锁、原生检查和审阅。`native` 为各仓原生阻断原因，`released` 为逐套件验证的正式版本，`blockers` 只列仍开放的成员。非零退出表示阻断或无法核实。未参与仓只核对冻结基线；已合并仓核对实际合入提交的 push CI。没有开放成员不等于已完成发布。

- 各仓按目标分支保护和规则集中的最高审批人数要求复核，只计有写权限的非作者对当前 head 的批准。仓库未要求审批时不额外要求第二人。代码所有者、最后一次推送等特殊审批仍须满足 GitHub 的判定；未解决讨论和阻塞审阅始终阻止放行。正式发布审批不变。
- `YOAO` 是唯一提供方。合成提交必须对应当前 head 和基线。原生检查读不到、CI 失败或仅候选通过时均不放行。`YOAO` 满足审阅、原生检查和双轨后即可合入，随后等待合并提交的 push CI 并以新 `dev` 基线重跑双轨。需要新包的消费者等正式锁和正式回归通过后再合入。
- 控制器识别历史四仓签名终态（`completed` 或 `retired`）并跳过调度；若索引中存在未知 schema 或仍活跃的旧记录，控制器立即阻断并在受影响提交上报告失败，不会静默跳过或标为无关 PR。
- 联测通过后，若只等当前提交的原生 CI 完成、SDK 发布、正式锁更新或依赖 PR 合入，`SDK integration` 显示 Pending，仍不能合并。CI 失败或取消、审阅阻塞、提交不匹配或依赖 PR 全部合入后锁版本仍不匹配时显示 Failure。等待期间只读复核仍列出 `blockers` 并返回非零退出码。
- 自动协调默认关闭。经授权后，先保护三仓默认分支、工作流和环境的部署来源，限制 `sdk-gate` 仅限主仓 `dev`，`sdk-notify` 仅限两个下游仓 `main`。生产环境仍须独立审批。以下是 GitHub Actions 配置，不写入开发机 `.env`。
- 主仓 `sdk-gate` 使用专用 App 变量 `SDK_GATE_APP_ID`、环境密钥 `SDK_GATE_PRIVATE_KEY` 和独立随机签名密钥 `SDK_GATE_STATE_KEY`。App 安装在三仓（`YOAO`、`YOAO-Plugins`、`YOAO-Docs`），短期令牌只读源码、Actions、PR、Issues、规则并写 Checks；单独为主仓签发 Issues 写令牌。首次登记主仓 PR 时，App 自动创建并复用 **SDK PR registrations** 索引 issue，按原 PR 编号保存签名评论，不要求 PR 写权限。跟踪 issue 仍在原处登记。复核与发布始终用原 PR 或跟踪 issue 的 `root`，不要用索引编号。
- 在主仓 `sdk-gate` 另设 `SDK_NOTIFY_APP_ID` 和 `SDK_NOTIFY_PRIVATE_KEY`，使用下述通知 App 单独生成的私钥。调度和取消仅针对主仓联测与正式回归，完成事件触发 `SDK gate` 重新读取结果。不要换成 `GITHUB_TOKEN`，否则可能收不到后续事件。先配置凭据再启用或升级控制器。
- 下游 `sdk-notify` 使用独立 App 变量 `SDK_NOTIFY_APP_ID` 和环境密钥 `SDK_NOTIFY_PRIVATE_KEY`，只给主仓 Actions 写权限。此权限不能限定到单一工作流，因此不要复用发布、文档同步或协调 App。通知不检出源码，只发送仓名和事件 SHA，不能指定目标分支或证据。
- 三仓的 `SDK review` 记录 PR 和审阅变化，不授予令牌权限，不使用密钥。受保护默认分支通过 `workflow_run` 接收同仓唤醒，重新查询 GitHub，不读取信号作业的输出或制品。无需开放 `pull_request_target`。有冲突的 PR 可能不触发 `pull_request`，可手动唤醒主仓对账。
- 配置完成后再逐仓设置仓库变量 `SDK_GATE_ENABLED=true`。由主仓成员或协作者创建根记录。主仓按事件或每半小时串行对账，也可在 **SDK gate** 留空 `root` 和 `run` 手动唤醒。App 的签名索引在合入后仍保留。成员或基线变化先撤销整组旧结果，再调度；审阅或原生 CI 变化只复核。证据过期自动按同一登记重建，失败时完整重跑，不能改签名记录、删声明或用 `new` 绕过。
- 先以非必需检查观察。用真实测试组验证失效、拒绝、恢复及无关 PR 的不适用结果，再由维护者单独授权绑定 `SDK integration` 和来源 App。发生故障时暂停调度、停止合并，按保留的快照和运行编号只读排查。获准合并时仍须即时复核并绑定目标 head，逐仓合入，不自动合并或发版。

## SDK 发布与依赖升级

推送前的 `sdk-version` 钩子检查实际推送的提交，CI 的 `Plan` 检查合并结果：

- `yoao-sdk` 已有 `sdk-v<版本>` 标签时，修改 `packages/python-sdk` 下的 `src/`、`contracts/`、打包清单、许可证或发布元数据，须先更新 `src/yoao/_version.py` 的 `__version__`。
- `yoao-plugin-sdk` 与 `@yoao/plugin-sdk` 共享同步版本与主仓标签 `plugin-sdk-v<版本>`（RC 映射 `X.Y.ZrcN` ↔ `X.Y.Z-rc.N`）。修改 `packages/plugin-sdk-python` 或 `packages/plugin-sdk-js` 的已发布内容（含 `src/`、元数据、许可证与 npm `examples/`）时须先同步升版。历史上已在旧仓发布的版本（`<= 0.4.0`）不可在主仓复用。
- 多个分支可共用同一个未发布版本，无需每次提交都升版。仅改动确定未打包的测试、仓库文档或 `uv.lock` 不要求升版。

本地缺少对应标签时，推送 SDK 变更会向 Git 远端查询该标签，不访问 PyPI。若远端已发布，先执行 `git fetch --tags` 再重试。升版不会自动发布，也不需要修改平台目标版本。

在 `YOAO` 仓的 Actions 中选择 **SDK rollout**。默认 `preview` 从当前 `YOAO` 提交构建全部三个 SDK 制品，在临时工作区重算 `YOAO-Plugins` 锁、检查插件目录并执行离线安装。不发布、不提交临时锁。跨仓联测可以指定 `YOAO-Plugins` PR 的完整提交 SHA：

```bash
gh workflow run sdk-rollout.yml -R YOAO-Labs/YOAO --ref dev -f mode=preview \
  -f plugins_sha="$PLUGINS_SHA"
```

`publish` 和 `refresh` 只能从受保护的 `YOAO/dev` 手动运行，使用 `YOAO-Plugins/main`。`publish` 在 `YOAO` 内依次调度 `sdk-publish.yml`（PyPI `yoao-sdk`）和 `plugin-publish.yml`（PyPI `yoao-plugin-sdk` + npm `@yoao/plugin-sdk`，均通过 OIDC Trusted Publishing 发布，不发布容器镜像）；同时升版时先发 `yoao-sdk` 并等待 PyPI 索引可见，再发插件双包。`refresh` 只校验已发布制品。两个模式均只面向 `YOAO-Plugins` 生成并校验正式依赖更新 PR，不自动合并。

### 关联发布与正式回归

启用自动协调后，主仓 `YOAO` 合入并通过推送检查，等门禁按新基线完成三仓双轨联测。经批准在受保护 `dev` 运行 `publish` 或 `refresh`，`root` 填签名登记所在的主仓 PR 或跟踪 issue 编号，不传任何 SHA 覆盖。独立发布留空 `root`，不能据此结束关联组。

- 在 `sdk-rollout` 环境配置三仓只读 App：`SDK_ROLLOUT_READER_APP_ID` 与密钥 `SDK_ROLLOUT_READER_PRIVATE_KEY`，只读 Contents、Actions、Checks、Issues、Pull requests 和 Administration。它在生产审批后核验三仓事实，不写检查、不签登记、不发包。不要把门禁签名密钥交给发布作业。
- `SDK_AUTOMATION_APP_ID` 在发包阶段仅授予 `YOAO` 写 Actions 权限，在提 PR 阶段仅授予 `YOAO-Plugins` 写 Contents 与 Pull requests 权限。
- 核对 `sdk-handoff-<attempt>` 的代次、运行、候选摘要、按制品名绑定的三份源码树摘要（`yoao-sdk`、`yoao-plugin-sdk`、`@yoao/plugin-sdk`）、生产分支与开放消费者。两次生产审批后均重验；只有受保护 `dev` 可用于发布。正式包已齐全、锁更新失败时只用同一 `root` 执行 `refresh`。部分发布先通过原发布器恢复缺失文件，不重复发布或改标签。
- 从根记录查看 `sdk-delivery-<attempt>` 对应的 `YOAO-Plugins` 文件摘要、更新 PR 或 `already_current`。更新 PR 归原组，不写第二份声明。先合入经过审阅、原生检查和正式回归的依赖 PR，再让仍开放的消费者在正式锁上通过回归。关闭未合并、摘要不同或分支推进都会阻断旧结论。
- 依赖 PR 合入时必须完整保留获批文件。正式锁合入后，已登记的插件 PR 可以更新目录中的子模块源码摘要，也可以同步升高推理插件自身的稳定版本。仅允许修改获批 `pyproject.toml` 的项目版本、`uv.lock` 中同名本地项目的版本，以及目录中对应的版本和锁摘要。还原自身版本后，两份文件必须逐字节匹配获批摘要；外部依赖、子模块引用和其他目录字段不得变动。合入前核对插件 PR，合入后核对其提交、合入结果和当前分支，正式回归仍须重建目录。
- **SDK regression** 独立验证 PyPI、npm 正式制品与锁。失败时重跑该运行的所有作业，不发包。没有文件变化也要验证三仓最新默认分支。全部适用的 PR 已合入、各仓推送检查和最终回归通过后，根记录才显示 `completed`。此后只保留证据，不调度候选；下次升级另行登记。

使用前配置受保护的 `sdk-rollout`、`pypi`、`testpypi`、`npm` 环境、GitHub App 和 Trusted Publisher。权限、重跑及只更新依赖的操作见[发布指南](https://yoao-labs.github.io/YOAO-Docs/dev/release#sdk-rollout)。
