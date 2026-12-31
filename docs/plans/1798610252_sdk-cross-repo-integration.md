# SDK 跨仓联测、合并门禁与发布收口实施计划

> Status: in progress。P0 已合入四仓，`dev` 的[正式登记](https://github.com/YOAO-Labs/YOAO/actions/runs/52735175980)通过。P1、P2 在[同一组草稿](https://github.com/YOAO-Labs/YOAO/pull/294)交付，自动协调默认关闭。[执行台账](evidence/1798610252_sdk-cross-repo-integration/sdk-integration-run-ledger.md)区分本地、托管演练与默认分支结果。未指定应用发布版本和日期。

## 当前状态与交付边界

- 四仓原生 CI 已切换，独立分支演练不作为 `dev` 的可信登记。P1 [门禁入口](../../.github/workflows/sdk-gate.yml)默认只允许指定运行的只读观察。自动回写需[单独配置](../ci/sdk-integration.md#sdk-合并前复核)并验证真实事件链。P2 使用同一根记录，未获授权的规则启用和生产验收不作为已完成项。
- 第一条验收路径：以已合入的 [YOAO#288](https://github.com/YOAO-Labs/YOAO/pull/288) 为迁移样本，分别回答「配套源码是否兼容」和「按已提交的锁安装后能否运行」。历史[独立安装记录](evidence/1798084595_plugin-ui-and-extension-upgrade/plugin-ui-extension-run-ledger.md)说明，同名同版本的已发布包可能缺少候选契约。历史结果不能代替当前提交的验证。
- 只读入口由调用者提供快照或运行 ID；自动模式使用协调 App 在根记录维护的签名索引。快照通过不代表候选兼容、正式依赖可用或允许合并。
- 本计划不分配 SDK 版本，不改应用版本或平台目标版本，不引入合并队列，不自动批准、合并或发布。配置 GitHub App、仓库规则、生产发布、创建依赖 PR 和合并分别需要维护者授权。离线演练不能代替远端验收。

## 迁移前基线与改动归属

1. **YOAO**：[CI 的 Python SDK 作业](../../.github/workflows/ci.yml)与 [SDK rollout](../../.github/workflows/sdk-rollout.yml) 的 PR 路径读取 `.github/actions/stage-sdk/test-revisions`。前者总是传入候选 wheel；后者只监听少数工作流和脚本路径，并非通用联测入口。
2. **Plugin-SDK**：`.github/workflows/sdk-verify.yml` 固定平台提交。正式协议锁只做安装，推理契约测试使用源码对。需要分别证明安装成功和运行时兼容。
3. **YOAO-Plugins**：`.github/workflows/python-sdk-candidates.yml` 再次固定两个提交并构建 wheel。`plugin-python.yml` 的部分作业在锁安装后覆盖 SDK，再做启动或行为测试，无法证明原锁可运行。
4. **YOAO-Docs**：`.github/workflows/docs-validate.yml` 已接受 `yoao_ref`、`sdk_ref`、`plugins_ref`，还需冻结文档自身提交。文档是契约消费者，不是第四个发包或改锁目标。

主仓新增 `sdk-integration.yml`（解析、构建、联测）和 `sdk-gate.yml`（核对证据、状态回写、收口）。保留 `sdk-rollout.yml` 的 `preview`、`publish`、`refresh` 及两次生产环境审批。沿用[分层 CI 与发布门禁隔离原则](../adr/0216-tiered-ci-weekly-full-and-rc-verification.md)：不把 SDK 联测塞进应用 RC 门禁，也不让原生 CI 等待汇总自己的检查。

## P0 · 一份清单，两条独立验证路径

### P0.1 · 先实现只读解析和可复现快照（YOAO）

- [x] 在[主仓 PR 模板](../../.github/PULL_REQUEST_TEMPLATE.md)约定唯一的 `sdk-integration` 声明块。主仓 PR 号是组的稳定标识，`id` 用于发现，不用分支同名、标题相似或正文中的任意链接推断。以下数字仅示意：

  ```yaml
  sdk-integration:
    id: plugin-ui-proposals
    repositories:
      Plugin-SDK: 123
      YOAO-Plugins: 456
      YOAO-Docs: 789
  ```

- [x] 在[解析器](../../scripts/ci/sdk_integration.py)中分开实现 GitHub 读取、纯解析和规范化输出，提供[本地只读入口](../ci/sdk-integration.md#sdk-联测快照)和[手动工作流](../../.github/workflows/sdk-integration.yml)。仅允许 `YOAO-Labs` 下四个固定仓库，目标分支依次为 `dev`、`main`、`main`、`main`。显式 PR 优先，省略项搜索同一 `id` 的开放 PR；唯一时配对，无匹配时冻结默认分支。查询失败、结果不全、重复候选、指向错误分支、同一 PR 归属多个开放组均阻断。重算时已关联项关闭、删除声明或换绑不能静默回退到默认分支。
- [x] 快照保存实际成员集合。无主仓代码改动时允许用主仓跟踪 issue 声明同一结构，冻结 `YOAO/dev`；未声明的历史合并组只接受显式 `--migration` 文件及四个已合入 PR。以 `YOAO#编号` 标识根记录，避免为了保存自己的 SHA 反复提交。只读解析不授予换绑、解除或发布权限。
- [x] 生成不可变 `sdk-integration.json`：格式版本、组标识、阶段、策略版本、协调器提交、按仓排序的 `repo / pr 或 null / base_ref / base_sha / head_sha / checkout_sha`、两个 Python 包和 npm 包的源码版本。解析时冻结完整 40 位提交，检出后核对 `HEAD`。联测使用 PR head；已合入项记录实际 merge/squash 提交及当前目标分支包含关系。
- [x] 对规范化输入 JSON 求 SHA-256 得 `integration_digest`。时间、运行 ID 和结果不参与计算。不能将产物摘要写回输入导致身份循环。

**验收**：固定 API 响应离线覆盖四个 PR、缺省仓、仅下游改动、已合并样本、歧义和查询失败。顺序变化不改摘要；任一 head、base、关联关系或策略变更必改摘要。分支在解析后前进时，当前运行仍检出原快照，但不得给新组合放行。解析全程不写远端。

### P0.2 · 一次构建，四仓消费（YOAO 主导，各仓提供验证入口）

- [x] [制品清单与回执](../../scripts/ci/sdk_bundle.py)记录输入摘要、包名、版本、文件名和 SHA-256；各验证回执再绑定组、输入摘要、制品清单摘要、轨道、仓库、工作流、run ID、attempt、实际检出与结论。候选作业使用冻结提交，不把 `github.sha` 当作 PR head。原生 CI 的合成 merge commit 与 head/base 对应关系由 P1 门禁核对。
- [x] 拆开 [stage-sdk](../../.github/actions/stage-sdk/action.yml) 和 [sdk_stage.py](../../scripts/ci/sdk_stage.py) 的构建与验证。每个联测 attempt 只构建一套 `yoao-sdk`、`yoao-plugin-sdk` wheel 和 `@yoao/plugin-sdk` tarball，保留平台 sdist 检查。核验 Python 与 JS 版本对应、wheel 元数据和协议依赖范围。上传制品与清单，禁止按版本号或“最近成功运行”取包。
- [x] [主仓工作流](../../.github/workflows/sdk-integration.yml)在同一次运行中分作业[检出冻结源码](../../.github/actions/sdk-sources/action.yml)，从配套仓工作流读取矩阵，调用[各仓验证入口](../../scripts/ci/run-sdk-suite.sh)。各作业按精确 artifact ID 下载，在执行前后验证文件集合及摘要。原生 CI 仍由各仓负责，联测不冒充原生绿灯。
- [x] YOAO：扩展 [分发检查](../../scripts/ci/test-sdk-distributions.py) 以消费本次已构建的平台 wheel、sdist 和配套插件 wheel，保留仓外隔离导入、OpenAPI、Web、协议、面板和提案契约、JUnit 用例对账。普通调用不传候选参数时仍按正式 `plugin-tests` 锁运行。
- [x] Plugin-SDK：沿用 `sdk-verify.yml` 支持的 Python 矩阵，运行推理运行时、清单、面板和协议测试；安装 npm tarball 并从包入口运行 JS 契约，不只验证源码目录。YOAO-Plugins：复用 `plugin-python.yml` 和 `plugin-trainer.yml` 的检查，覆盖目录、锁、RapidOCR CPU 启动、属性质检示例及原有受影响插件用例，不以导入冒烟替换现有验收。
- [x] YOAO-Docs：按四个冻结提交设置现有三个源码路径，复用 OpenAPI 同步、`pnpm check:all`、`pnpm check:plugins-codegen`、训练参考校验和 `pnpm build`。即使文档没有 PR，也验证冻结的 `main`；不触发部署或写回文档。

**验收**：四仓回执指向同一输入，所有消费同一包的作业报告同一文件摘要。替换成同名同版本但内容不同的 wheel、漏包、多包、取错 attempt 或文档错用默认分支均拒收。构建、安装和执行 PR 代码的作业没有写令牌、生产密钥或发布环境权限。

### P0.3 · 拆开正式轨道并移除固定 SHA（三个代码仓）

- [x] **候选兼容性**：联测的 `Candidate` 作业和显式 `preview` 在一次性检出中用 [sdk_pins.py](../../scripts/ci/sdk_pins.py) 解析临时锁，完成依赖一致性、空缓存离线安装、契约与插件运行验证。临时锁、Git 源和本地路径不提交，不进入正式更新 artifact。原生 CI 不使用联测制品。
- [x] **正式依赖可用性**：[Released 作业](../../.github/workflows/sdk-integration.yml)独立检出原始提交，[核对已提交的锁](../../scripts/ci/sdk_released.py)，在独立缓存中[验证正式依赖](../../scripts/ci/run-sdk-released.sh)。不重写锁、不覆盖 SDK、不下载候选制品。记录版本、来源和摘要，分别报告安装、依赖检查、启动与契约结果。提供方允许构建自身待测包，外部依赖必须来自正式锁；另用全公开组合验证 Python 和 npm 基线。
- [x] 并行展示两条结论，逐仓定位正式锁缺口。`Compare SDK tracks` 只接受同次尝试两轨均通过。某个阶段失败后，未执行的后续阶段记为 `not_run`。
- [x] 经授权发布并更新三仓正式锁。RapidOCR 镜像与 CPU 验收使用仓内无权重版本；ONNXTools 从固定摘要的 Supervision 源码构建无界面依赖版本。保留完整依赖检查。
- [x] 正式路径实测通过后，同一批次移除 `test-revisions`、两处读取、两仓固定检出和重复构建。原生 CI 只用正式外部依赖；候选只用于显式联测和手动 `preview`。保留原生 `python-sdk-pytest` 的 [CI 选测](../../scripts/ci/plan-ci.mjs)和 [Verdict](../../scripts/ci/verify-ci-verdict.py) 身份，覆盖工作流变更及原生失败、取消和跳过时不放行的场景。

**P0 退出条件**：无关联 PR 不访问候选制品；故意构造“候选通过、正式安装失败”和“正式能安装、启动失败”时保留独立红灯；反向构造候选契约失败也不能放行。三个代码仓不再保存配套提交常量。未解决既有正式依赖缺口时停在并行观察，不能宣布迁移完成。

## P1 · 自动失效与合并门禁

### P1.1 · 事件、权限和状态归属

[组协调](../../scripts/ci/sdk_gate.py)、[登记及检查回写](../../scripts/ci/sdk_gate_state.py)、[原生资格](../../scripts/ci/sdk_native.py)和[双轨取证](../../scripts/ci/sdk_evidence.py)按同一快照工作。以下勾选以四仓真实 App 验收为准，不以代码存在或离线用例代替。

- [ ] 主仓 `sdk-gate.yml` 在受保护的默认分支运行。主仓根记录保留活跃组索引、最后一次成员集合、当前代次和运行链接，合并后仍可查询。由协调 App 维护标记和摘要记录，只有可信写入可作为索引；正文、评论和 artifact 不是审批凭据。每次从 GitHub 重新读取事实，证据过期或缺失时补跑，不能因 artifact 到期自动退出候选模式。
- [ ] 四仓监听 PR 打开、同步、编辑、关闭、重开、草稿转换、审阅变化、目标分支推送与相关原生 CI 完成。下游由可信默认分支的轻量通知工作流仅传仓库和 PR/提交标识，唤醒主仓 `workflow_dispatch`。不接收命令、任意仓库、任意 ref 或外部报告地址。过滤协调器自己的事件避免递归。定时对账活跃组和手动重算补偿漏报、乱序及无凭据事件。
- [ ] 分离三类权限：通知仅持有面向 YOAO 的短期调度凭据；协调 App 只读四仓源码、Actions、PR、审阅和规则，按需写四仓 Checks 与主仓跟踪记录；发布仍用现有 `sdk-rollout` 环境内凭据。调度的 Actions 写权限并不限定单个 workflow，须隔离签发并保护生产入口。任何特权作业只运行可信分支代码，不检出或执行 PR 内容；不向 fork 下发密钥，不复用文档同步或发布令牌。
- [ ] 按组串行更新代次，按组取消过时联测，不取消生产任务。先令旧、新成员当前 head 上的 `SDK integration` 失去成功状态，再安排新验证。回写前核对当前代次、输入摘要、run/attempt 和实时四仓状态；旧运行即使后完成也只能留档。重复事件幂等，A → B → A 不接受首轮迟到回执。仅审阅或 CI 结论变化时重算门禁，不必重建未变的制品。

**验收**：只推送 Plugin-SDK，另外三个未变 head 的旧绿灯也失效；覆盖撤销审阅、关联 PR 关闭、基线移动、强推回原提交、旧任务迟到、漏报恢复和并行两组互不干扰。验证 fork 和权限不足路径不会放行或泄露令牌。

### P1.2 · 按阶段判定每个 PR 是否可合并

- [ ] 汇总四仓原生必需检查、候选和正式回执、当前审阅与未解决阻断。审批人数按各仓目标分支保护和规则集取最高要求，不另设最低人数；未解决讨论、变更请求和未满足的特殊审批仍阻断。YOAO 读取 `CI / Verdict`；其他仓按实际规则和工作流身份建立清单，禁止仅凭同名 check 成功。区分上传者、事件、head 与测试合并提交，排除 `SDK integration` 自身。没有 PR 的仓库验证冻结基线和联测，不虚构审阅；必需检查缺失、被取消、异常跳过或状态不可读时不放行。
- [ ] 区分**提供方**和**消费者**。提供方可在其原生 CI、承诺的已发布依赖兼容性、四仓联测和本阶段审阅均通过后先合入；尚未发布的新契约不能作为已满足的正式依赖。依赖新包的消费者保持阻塞，直至正式锁和对应功能回归通过。下游尚不可执行的发布后检查单独列出，不忽略真实失败；若消费者的必需原生 CI 已红，先拆出兼容的提供方 PR，不能将失败改为可选。
- [ ] 同一 PR 混合提供方与不能独立运行的消费者时，拆分源码变更或先做向后兼容过渡。按依赖顺序逐仓核对并由获授权者合并，绑定目标 head；每次合入以实际 merge/squash 提交重建快照，核对目标分支 push CI 后再推进。GitHub 不提供四仓原子合并，不能只依赖事件及时到达或历史绿灯。
- [ ] 先以非必需检查观察，再由维护者把固定名称和来源 App 绑定到四仓保护规则。启用前证明未参与的普通 PR 也能得到明确的“不适用”成功结论，且不触发重型联测；解析失败不是不适用。已登记组不能通过删声明绕过门禁。远端权限、规则或事件链未就绪时保持观察，不声称强制生效。

**P1 退出条件**：用真实关联测试 PR 展示各仓从等待、失败、恢复到可合并的检查链接；验证无关 PR 不被误拦，缺少仓库要求的审批、缺回执、伪造同名检查、错误合并提交和过期组合均不能通过。保留最后一次合并前的实时核对结果。

## P2 · 正式发布、更新依赖与自动收口

[审批交接](../../scripts/ci/sdk_handoff.py)冻结生产输入；[正式锁证明](../../scripts/ci/sdk_lock_proof.py)回读实际合入内容；[交付协调](../../scripts/ci/sdk_delivery.py)只接受与登记相符的批准结果，再调度[独立正式回归](../../.github/workflows/sdk-regression.yml)。下列勾选表示代码与对应边界用例，真实生产退出条件单独验收。

### P2.1 · 将验证结果交给现有 rollout（YOAO）

- [x] 以已合入的提供方提交和生产默认分支重新验证。分别记录仍开放的消费者 PR 与生产输入，禁止把 PR head 或预览 SHA 传给 `publish` / `refresh`。发包前及审批等待后再次核对批准的版本、包目录、默认分支和联测身份；发现漂移返回联测。未关联的正常 SDK 发布仍保留既有保护。
- [x] 复用 [sdk_registry.py](../../scripts/ci/sdk_registry.py)：按 `yoao-sdk` → `yoao-plugin-sdk` 与 `@yoao/plugin-sdk` 顺序处理，核验标签、GitHub Release、`SHA256SUMS`、PyPI 文件和 npm integrity。复用正式版本须证明来源一致；候选和正式构建分别留摘要，不要求两次构建字节相等，也不允许同版本替换已发布内容。
- [x] 审批后用正式源生成锁，扩展 [sdk_pr.py](../../scripts/ci/sdk_pr.py) 输出结构化结果：每仓基线、目标版本、更新文件摘要、PR URL/head 或有证据的 `already_current`。沿用文件白名单、可信基线生成训练器 Dockerfile 标签、基线前进拒写和分支幂等保护。关联到原组，更新 PR 不再创建新的联测组。

### P2.2 · 以正式回归而非发包成功结束联测（四仓）

- [x] 跟踪 YOAO 的 `plugin-tests` 和 SDK/API/Inference/训练执行器锁、Plugin-SDK 协议锁、YOAO-Plugins 项目锁、哈希清单、目录、训练器清单与镜像标签。无差异也从当前目标分支核实；有差异的 PR 必须通过各仓 CI、审阅并实际合入。关闭未合并、仅创建 PR 或只完成发包都不能收口。
- [x] 每个消费者用正式制品验证其待合入提交；合入后冻结四仓最新默认分支，独立从 PyPI/npm 按正式版本和摘要安装，重跑 P0 的契约、插件启动、目录及文档检查。验证安装来源和锁内容不含候选路径、临时 Git 引用或覆盖安装。回归期间任一输入变化，旧结果不得结束当前组。
- [x] 全部适用的源码与依赖 PR 已合入、未改仓确认一致、默认分支 CI 和正式回归通过后，协调器标记 `completed`，关闭活跃索引，停止候选调度并保留可追踪回执。重复通知不得重开或重复发包；下一次普通 CI 无候选下载，下一组变更必须重新登记。
- [ ] 经授权后在真实发布窗口复核两次审批、三仓实际依赖结果、四仓最新推送与正式回归、签名索引结束和重复唤醒不再调度。

**P2 退出条件**：演练无差异、仅一仓更新、多仓更新、审批期间漂移、部分发布、锁 PR 被关闭、正式回归失败与重试。正式包齐全但刷新失败只用 `refresh`；部分发布先核对原发布任务，仅恢复缺失制品，禁止移动标签或覆盖已发布字节。真实生产闭环仅在获授权的发布窗口留证，未获授权标明未验收。

## 实施顺序、验证与回退

- **首个 PR 只做 P0.1**：声明格式、只读解析、输入摘要、离线边界测试和样本快照。先审查该快照能否唯一还原四仓输入，不改当前必需检查。随后 P0.2 先交付各仓验证入口，再接主仓调度；P0.3 按正式轨道实测切换。P1.1 事件观察稳定后才启用 P1.2 规则。P2.1 的结构化输出稳定后接 P2.2，不将生产发布作为开发测试手段。
- **本地检查**：在 `apps/api` 用 `uv run pytest -q ../../scripts/tests/test_sdk_{integration,bundle,released,tracks}.py` 验证解析、制品和回执，后续门禁状态与竞态用例放在 `test_sdk_gate.py`。按切片运行现有 `test_sdk_pins.py`、`test_sdk_registry.py`、`test_sdk_pr.py`、`test_verify_ci_verdict.py`；选测变化在根目录运行 `node --test scripts/tests/plan-ci.test.mjs`。工作流改动运行 `node scripts/checks/check-workflow-names.mjs --strict`、YAML 校验和对应 Actions 演练。真实安装及跨仓回写分别留证，不能用单元测试代替。
- **回退**：切换前保留当前可复现基线；切换后发生故障，暂停新调度、保持受影响组阻塞，按最后可信输入手动 `preview` 定位。门禁故障由维护者授权回退规则与工作流，保留各仓原生 CI 和正式锁验证；不得以候选绿灯替代正式验收。已发布制品不回写，恢复采用修正版本或经验证的正式锁回退。
- **交付文档**：实施时同步 `YOAO-Labs/YOAO-Docs:dev/release.md`、相关仓库的开发说明、主仓 `docs/ci/sdk-integration.md` 和 SDK rollout 技能，记录声明、审批、检查含义与故障恢复。按实际影响补充架构决策和 `CHANGELOG.md`。全部验收后按[计划约定](README.md)追加 `## Outcome`，列明合入提交、文档、证据和剩余限制。
