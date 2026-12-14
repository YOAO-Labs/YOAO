# PR 分层快检、定时全量与检查名称精简

> 状态：部分交付后归档。切片 1 的短名称和定时全量已合入。切片 2 的 PR 选测、切片 3 的告警和延迟观测未交付。以下方案不是当前运行策略，现状见 [Outcome](#outcome)。

## 目标

1. 日常 PR：非文档 PR 从推送到 `CI / Verdict` 完成，p50 ≤ 12 分钟、p95 ≤ 20 分钟（含排队）；纯文档 PR p95 ≤ 4 分钟。
2. 全量（全部后端分片与验收、Owner 契约、SDK、完整 E2E 矩阵）只在每日定时运行，另保留手动触发。
3. 检查名称收敛为 `CI / <job>` 两级，例如 `CI / Pytest 2`、`CI / E2E default-15`，并由命名检查器强制执行。

不做：不删除测试；不引入合并队列；不改后端测试的隔离机制（库内并行列入后续可选项）。

## 现状基线（2026-12-01 采集）

### 1. 瓶颈是并发配额

`YOAO-Labs` 是 GitHub Free 组织：GitHub 托管 runner 全组织**最多同时运行 20 个 job**。公共仓库不计分钟，但 Free 计划不能使用 larger runner。目前每个 PR 和每次合入 `dev` 都跑全量：

| 运行          | 事件       | 创建到结束 | job 数 | job-分钟 | 单 job 最长排队 |
| ------------- | ---------- | ---------: | -----: | -------: | --------------: |
| `46623921118` | PR #227    |     74 min |     84 |      646 |          39 min |
| `46622257220` | PR #232    |     71 min |     82 |      631 |          53 min |
| `46590929139` | PR #226    |     44 min |     82 |      600 |          30 min |
| `46467726601` | PR #225    |     45 min |     82 |      637 |          33 min |
| `46603425176` | push `dev` |    126 min |     81 |      654 |          69 min |

一次全量约 640 job-分钟，在 20 并发下即使独占也要 32 分钟以上。`push: dev` 的全量不会被后续合入取消，`E2E extended` 的定时与手动运行也在争抢 runner：12-01 08:00 至 11:30 UTC 先后有 6 个全量级运行重叠，峰值同时 5 个。

`push: dev` 很频繁：10、11 月 `dev` 的 first-parent 历史中，经 PR 合入的只有 12 个，直接提交 1,072 个、本地合并 190 个；直到 11 月下旬才改为以 PR 为主。

`46623921118` 的 job-分钟构成：32 个 E2E job 共 381 分钟（59%）；4 个后端分片加迁移、脚本、工作树和 8 个验收 job 共 231 分钟（36%）；其余约 34 分钟。

### 2. 关键路径上的大块

| 步骤                    | 耗时                                                                 |
| ----------------------- | -------------------------------------------------------------------- |
| Vitest（单 job）        | 542 s                                                                |
| `tsc -b` + `vite build` | 91 s                                                                 |
| `Repository quality`    | 3 min 11 s                                                           |
| E2E smoke（含准备）     | 7 min 18 s，前置 E2E build 1 min 39 s                                |
| 后端分片                | 20 至 34 min/片；JUnit 16.4 / 31.2 / 16.7 / 26.8 min，现有分片已失衡 |
| `Python SDK tests`      | 3 min 18 s                                                           |

### 3. 后端用例的耗时高度集中

4 个分片的 JUnit 共 21,452 例、91.2 分钟测试时间（每片另有约 2 至 3 分钟的服务启动、迁移和收集）。最重的 80 个文件占 60.6 分钟，其余 1,477 个文件共 30.6 分钟；去掉最重的 150 个文件后，剩余 18.8 分钟。

### 4. 现有快检通道没有命中过真实 PR

`CI affected` 从基线读取 `scripts/plan-affected-pr.mjs`。只有当整个 diff 都是被动 Markdown，或者是 `test-suites.json` 中 `affected_pr` 登记的 3 个源文件、并且通过 AST 边界检查（TSX 渲染契约不变、Python 只改计算函数体）时，才只跑登记的测试，探针运行（`45571975040`）68 秒出结果；其余情况一律回退全量。仓库变量中没有 `CI_AFFECTED_ONLY`。`dev` 没有分支保护、ruleset 或合并队列，旧计划"先建合并队列、做 30 次影子对账，再缩减 PR 检查"的前置条件至今未满足。

用规划器原有的函数回放 2026-09-01 以来合入 `dev` 的 69 个 PR（`git diff M^1 M`）：

- 现有规则命中 **0 个**（11-20 以后的 9 个 PR 同样为 0）。未登记的文件（包括测试、E2E spec、脚本、CI）一律回退；`CHANGELOG.md` 的改动也常被判为非被动 Markdown（#220、#224），而修复类 PR 按仓库规定都要改它。
- 把两条 AST 规则推广到所有 TSX 和 Python 文件后，仍没有一个 PR 能整体满足：6,332 个改动文件中只有 28 个 TSX、12 个 Python 文件符合。
- 69 个 PR 中有 56 个改到本计划第一版路由表之外的路径，其中 50 个是已迁出的 `docs-site/`，其余是 `.agents/`、`CLAUDE.md`、`.env.example`、`infra/`、`docker-compose*.yml` 和 `docs/` 下的深层路径。路由表已据此补全。

最近 4 次 PR 全量、12-01 的 `push: dev` 全量（`46603425176`）和定时 E2E（`46610767082`）都是绿灯，可以作为夜间兜底的可信基线。

### 5. 名称过长的根因

- 命名规则要求 job 名"静态、全仓唯一、`<Domain> <responsibility>`"，每层嵌套都重复一次域名，例如 `CI / CI full suite / CI test MinIO preparation / Test MinIO image archive`。
- 规则禁止表达式，matrix job 只能由 GitHub 追加整个 matrix 对象，例如 `Frontend E2E suites (default-15, test:e2e --project=chromium --fully-parallel --shard=15/16, true...)`。
- `ci.yml → ci-full.yml → backend-test.yml / e2e-run.yml / ml-cpu-test.yml / minio-prepare.yml / docs-validate.yml` 共三层可复用工作流，每层再加一段前缀。

## 决策与接受的风险

- **全量只在定时运行**（维护者决定）。PR 层没覆盖的回归，例如重后端用例、完整浏览器矩阵和模块数据验收，最晚在次日夜间暴露，期间可能已经合入 `dev`。
- **兜底**：夜间失败时自动开 issue，列出失败 job 和上次夜间绿灯以来的提交区间；相关作者当天修复或回滚。PR 触及迁移、认证与权限、共享夹具、锁文件、运行配置、模块数据验收校验器或 CI 规则时，`Plan` 在摘要中给出警告，建议合并前手动跑一次全量。
- **不引入合并队列**：PR 层在 PR 的合并提交上运行；合入后 `push: dev` 再跑一次 PR 层，以捕获并行合入造成的语义冲突。
- **PR 层不是安全边界**：规划器从被测提交读取。若改动涉及 CI 规则或规划器，就启用全部 PR 级 job。旧方案从基线读取规划器，但 PR 同样可以修改工作流本身；没有工作流评审保护时，从基线读取也没有额外保证。

## 现有快检通道的处理

回放显示 `CI affected` 作为独立通道不会带来提速，还要维护第二套路由；它的 AST 策略也是为试点文件定制的，例如 Python 测试规则写死了只允许调用 `build_monthly_summary` 等少数函数。因此不再保留这条通道，只把真正通用的部件迁入新方案：

| 现有部件                                                                                   | 在新方案中的用途                                                                                           |
| ------------------------------------------------------------------------------------------ | ---------------------------------------------------------------------------------------------------------- |
| `scripts/affected_test_receipts.py`：逐文件校验 Vitest/pytest 回执（非空、状态、计数一致） | 推广为 Verdict 的执行回执校验，覆盖 Vitest 分片、Pytest PR 子集、改动的测试文件和 `E2E changed`（切片 2）  |
| `run-affected` 的"显式传入测试文件并核对回执"                                              | PR 改动的 pytest 文件和 E2E spec 必跑，并核对它们确实执行（切片 2）                                        |
| `scripts/plan-e2e-suites.mjs` 的定向路由（`risk` 档：smoke 加命中套件）                    | 直接作为 PR 层 E2E 选择的基础                                                                              |
| `scripts/check_affected_files.py`：只检查改动文件的格式与命名                              | 可选：参考它的做法让 `Lint` 只检查改动文件（脚本本身随通道退役）。`Lint` 不在关键路径上，只能节省 job-分钟 |

退役：`scripts/plan-affected-pr.mjs`、`scripts/affected-pr-python.py`、`scripts/check_affected_files.py`、`.github/actions/run-affected/`、`test-suites.json` 中的 `affected_pr`，以及 `CI_AFFECTED_ONLY` 切换逻辑。只有找到能覆盖真实 PR 的通用规则，"1 分钟档"才有意义；回放表明现有 AST 规则推广后也覆盖不到，因此不在本计划内。

## 目标架构

### 触发与层级

| 事件                                      | 层级                           | 并发                         |
| ----------------------------------------- | ------------------------------ | ---------------------------- |
| `pull_request`（目标 `dev`、`ci/**`）     | PR 层，按改动域选择            | 同一 PR 取消旧运行           |
| `push: dev`                               | PR 层，按 `before..after` 选择 | 取消旧运行，只保留最新 `dev` |
| `schedule`（UTC 20:17，沿用现有时段）     | 全量                           | 不取消                       |
| `workflow_dispatch`（`tier: pr \| full`） | 按输入；可选任意分支           | 不取消                       |

同时移除 `merge_group` 触发与 `CI_AFFECTED_ONLY` 相关逻辑；以后若启用合并队列再加回。手动全量命令：`gh workflow run ci.yml --ref <branch> -f tier=full`。

### PR 层选择规则

`Plan` 用 `git diff --name-status -z --no-renames <base> <tested>` 取改动（重命名两侧都计入），映射到下表的域。命中多个域时取并集。

| 域                                       | 路径                                                                                                                     | 启用的 job                                                                                                                        |
| ---------------------------------------- | ------------------------------------------------------------------------------------------------------------------------ | --------------------------------------------------------------------------------------------------------------------------------- |
| 文档与代理说明                           | 任意 `*.md`（`packages/python-sdk/` 下的归 SDK）、`docs/**`、`.agents/**`、`.claude/**`、`.codex/**`、`skills-lock.json` | `Docs`、`Lint`（文档子集）                                                                                                        |
| Web                                      | `apps/web/**`（不含 `e2e/`）、`pnpm-lock.yaml`、根 `package.json`                                                        | `Lint`、`Web`、`Vitest 1..3`、`E2E smoke` 与命中的定向套件                                                                        |
| E2E 用例                                 | `apps/web/e2e/**`                                                                                                        | 命中的定向套件；其余改动的 spec 组成 `E2E changed`                                                                                |
| API                                      | `apps/api/**`（不含 `tests/`）                                                                                           | `Lint`、`API schema`、`Pytest 1..3`（PR 子集）、`E2E smoke` 与命中的定向套件                                                      |
| API 测试                                 | `apps/api/tests/**`                                                                                                      | `Pytest 1..3`，改动的测试文件必跑                                                                                                 |
| 契约快照                                 | `apps/api/openapi.snapshot.json`、`apps/api/capability-registry.snapshot.json`                                           | 追加 `Web`、`Vitest 1..3`、`Python SDK`                                                                                           |
| SDK                                      | `packages/python-sdk/**`                                                                                                 | `Python SDK`；协议路径追加 `ML CPU <suite>`                                                                                       |
| Owner                                    | `scripts/test-suites.json` 中 `owner_contracts` 的目录                                                                   | 只跑改动目录的 `Owner <id>`；`apps/_shared/**` 跑全部                                                                             |
| ML 与代理                                | `examples/**`、`apps/storage-agent/**`、`apps/training-executor/**`、`ml_cpu` 路径                                       | 对应的 `ML examples`、`Storage agent`、`Training executor`、`ML CPU <suite>`                                                      |
| 脚本                                     | `scripts/**`                                                                                                             | `Scripts`、`Lint`                                                                                                                 |
| 验收                                     | 各验收 job 自身的测试文件                                                                                                | 对应的验收 job                                                                                                                    |
| 验收校验器                               | `scripts/verify_module_data_boundary.py`、`.github/actions/prepare-module-data-tests/`                                   | 只跑 `Scripts` 中它的单元测试，并提示合并前手动全量。最近 9 个 PR 中有 4 个改了这两处，若自动拉起全部验收，这些 PR 会超过 30 分钟 |
| 运行配置                                 | `.env.example`、`docker-compose*.yml`、`infra/**`                                                                        | `E2E smoke`，并提示合并前手动全量                                                                                                 |
| 仓库工具配置                             | `.pre-commit-config.yaml`、`.gitignore`、`ruff.toml`、`prettier.config.mjs` 等；`.npmrc`、`.nvmrc` 归 Web                | `Lint`                                                                                                                            |
| CI 规则、未知路径、空 diff、基线不可解析 | `.github/**`、`scripts/plan-*.mjs`、`scripts/test-suites.json` 等                                                        | 全部 PR 级 job（仍不是全量）                                                                                                      |

PR 层中的三个子集：

1. **后端 PR 子集**：在 `apps/api/tests/ci-shard-plan.json` 增加 `pr` 段。`apps/api/tests/plan_shards.py` 根据最近一次全量 JUnit 生成该段：从最重的文件开始标为"仅全量"，直到剩余测试时间 ≤ 21 分钟，再把剩余文件分配到 3 个 PR 分片。`pytest_ignore_collect` 在收集前跳过"仅全量"文件，PR 改动的测试文件则回拉进子集。按 12-01 数据，约排除 150 个文件，每片约 6.5 分钟测试加 2.5 分钟准备。同一工具同时重排全量的 4 片计划。
2. **E2E**：沿用 `scripts/plan-e2e-suites.mjs` 的定向路由。共享路径、多域和未映射路径原本回退到完整 32 套，现在只跑 smoke。路径直接命中的专项套件（视频、点云、Mask 原生）仍在 PR 运行，这类 PR 约需 20 至 25 分钟；若因此超出 p95 目标，优先做"可选后续"中的专项拆分。
3. **Vitest**：仍运行全部用例，用 `vitest run --shard=<i>/3` 拆成 3 个 job，每片约 3 至 3.5 分钟。

### 定时全量

`CI` 的 `schedule` 运行全部 job：后端 4 片与 8 个验收 job、全部 Owner、SDK、ML、Vitest，以及含 `layout-stress` 的完整 E2E。`E2E extended` 工作流退役，它的 `scope=full` 手动入口由 `tier=full` 取代。按当前 job-分钟估算，夜间一轮约 45 至 60 分钟。

`Report` job 只在 `schedule` 运行，权限为 `issues: write`。失败时创建或更新带 `ci-nightly` 标签的 issue，写入失败 job、运行链接和上次夜间绿灯以来的提交区间；恢复绿灯后评论并关闭该 issue。

### Verdict 契约

`CI / Verdict` 始终调度（`if: always()`），并吸收现有的 `Backend tests` 与 `Frontend E2E` 聚合 job。只有同时满足以下条件才判绿：`Plan` 成功；`Plan` 选中的 job 均为 `success`，未选中的均为 `skipped`；每个选中的 E2E 套件都有非空结果（复用 `scripts/audit-e2e-requirements.mjs`）；Vitest 分片、Pytest PR 子集和必跑测试文件的逐文件回执完整（由推广后的 `scripts/affected_test_receipts.py` 校验）；回执中的 SHA、run 和 attempt 与本次运行一致。取消、缺少报告、意外跳过或零用例都判失败。

## 命名方案

### 规则

以下规则替换 `CLAUDE.md` 中的现行命名段落，并由 `node scripts/check-workflow-names.mjs --strict` 执行：

- 工作流名 ≤ 20 字符；job 名去掉表达式后 ≤ 24 字符；使用 sentence case，专有名词与缩写沿用现有例外。
- GitHub 已显示 `<workflow> / <job>`，job 名不重复工作流名或域名，允许单词名（如 `Plan`、`Lint`、`Web`）。
- matrix job 必须在名称中放一个短 ID 表达式，例如 `E2E ${{ matrix.suite }}`，避免 GitHub 追加整个 matrix 对象。检查器只放行 `${{ matrix.<key> }}`。
- 静态名称仍须全仓唯一（含表达式的名称按模板比较），避免日后设为必需检查时 context 重名。
- 只有一个调用方的可复用工作流改为内联 job。

已知外观问题：被 `if` 跳过的 matrix job 在检查列表中会显示未展开的模板名，例如 `Vitest ${{ matrix.shard }}`。

### 名称对照（PR 检查列表中的显示）

| 现在                                                                                               | 之后                                                               |
| -------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------ |
| `CI / CI scope`                                                                                    | `CI / Plan`                                                        |
| `CI / CI full suite / CI test planning`、`… / Owner suite inventory`、`… / ML CPU select suites`   | 并入 `CI / Plan`                                                   |
| `CI / CI affected`                                                                                 | 退役                                                               |
| `CI / CI full suite / CI repository documentation / Docs validation`                               | `CI / Docs`                                                        |
| `CI / CI full suite / Repository quality`                                                          | `CI / Lint`                                                        |
| `CI / CI full suite / Frontend verification`                                                       | `CI / Web`、`CI / Vitest 1..3`                                     |
| `CI / CI full suite / Plugin SDK test dependency`                                                  | `CI / Runtime wheel`                                               |
| `CI / CI full suite / CI test MinIO preparation / Test MinIO image archive`                        | `CI / MinIO`                                                       |
| `CI / CI full suite / Backend tests shard zero / Backend test shard execution`                     | `CI / Pytest 1`（其余分片同理）                                    |
| `CI / CI full suite / Backend migration and schema checks`                                         | `CI / API schema`                                                  |
| `CI / CI full suite / Backend repository script tests`                                             | `CI / Scripts`                                                     |
| `CI / CI full suite / Backend worktree and maintenance tests`                                      | `CI / Worktree`                                                    |
| `CI / CI full suite / Backend module data reclamation acceptance`                                  | `CI / Reclamation`                                                 |
| `CI / CI full suite / Backend module data ordinary login acceptance`                               | `CI / Login acceptance`                                            |
| `CI / CI full suite / Backend GPU arbiter and routing acceptance`                                  | `CI / GPU arbiter`                                                 |
| `CI / CI full suite / Backend fixture governance acceptance`                                       | `CI / Fixture governance`                                          |
| `CI / CI full suite / Backend fixture attachment acceptance`                                       | `CI / Fixture attachments`                                         |
| `CI / CI full suite / Backend fixture seed owned acceptance`                                       | `CI / Seed owned`                                                  |
| `CI / CI full suite / Backend fixture seed router acceptance`                                      | `CI / Seed router`                                                 |
| `CI / CI full suite / Python SDK tests`                                                            | `CI / Python SDK`                                                  |
| `CI / CI full suite / Owner contract suite execution (apps/assets-media, --extra test --extra …`   | `CI / Owner assets-media`                                          |
| `CI / CI full suite / ML CPU contract tests / ML CPU suite execution (shared-protocol-v2, 3.10)`   | `CI / ML CPU shared-protocol-v2`                                   |
| `CI / CI full suite / ML examples tests`、`… / Storage agent tests`、`… / Training executor tests` | `CI / ML examples`、`CI / Storage agent`、`CI / Training executor` |
| `CI / CI full suite / Frontend E2E execution / Frontend E2E build`                                 | `CI / E2E build`                                                   |
| `CI / CI full suite / Frontend E2E execution / Frontend E2E suites (default-15, test:e2e --proj…`  | `CI / E2E default-15`                                              |
| `CI / CI full suite / Backend tests`、`CI / CI full suite / Frontend E2E`                          | 并入 `CI / Verdict`                                                |
| `CI / CI verdict`                                                                                  | `CI / Verdict`                                                     |
| `E2E extended / …`                                                                                 | 退役，并入 `CI` 定时运行                                           |
| `Backend audit experiment / Backend audit experiment validation`                                   | `Audit experiment / Go tests`                                      |

其余工作流（`Documentation`、`Pages`、`Docs sync dispatch`、`Automation` 和三个 Claude 工作流）已满足新规则，保持不变。

## 实施切片

### 切片 1：结构扁平化、命名与夜间全量（PR 运行范围不变）

- 改动：
  - 把 `ci-full.yml`、`backend-test.yml`、`minio-prepare.yml`、`ml-cpu-test.yml`、`e2e-run.yml` 的 job 内联进 `ci.yml`，并删除这些文件和 `e2e-extended.yml`。
  - 把规划 job 和聚合 job 并入 `Plan` 与 `Verdict`，按"现有快检通道的处理"中的清单退役快检通道；`scripts/affected_test_receipts.py` 及其测试保留，供切片 2 推广。
  - 新增 `schedule` 与 `workflow_dispatch tier`。
  - 更新 `scripts/check-workflow-names.mjs` 与其测试，在 `scripts/test-suite-inventory.mjs` 的 Owner matrix 中增加 `id`。
  - 同步 `CLAUDE.md` 命名段落，以及 `DEV.md` 和 `apps/web/e2e/README.md` 中的定时与手动入口说明。
- 行为：PR 与 `push: dev` 仍跑全量，测试集合不变。快检通道此前只影响目标为 `ci/**` 的 PR 和 3 个试点文件，退役后这些 PR 暂时也跑全量。
- 验收：
  - `node scripts/check-workflow-names.mjs --strict` 通过；`node --test scripts/check-workflow-names.test.mjs scripts/plan-e2e-suites.test.mjs` 通过；能取得 `actionlint` 时无报错。
  - 一次真实 PR 运行全部成功。除已并入 `Plan`/`Verdict` 的 job 外，按对照表与 `46623921118` 的 job 一一对应；检查列表中没有超过两级的名称。
  - 在 `dev` 上手动运行一次 `tier=full`，作为夜间基线并记录总时长。

### 切片 2：PR 层

- 改动：
  - 新增 `scripts/plan-ci.mjs` 与 `scripts/plan-ci.test.mjs`，负责域映射、层级判定、各子集输出和高风险提示，并复用 `plan-e2e-suites.mjs` 的选择函数。
  - 修改 `plan-e2e-suites.mjs`：PR 回退改为只跑 smoke，并新增 `E2E changed`。
  - 修改 `plan_shards.py`、`pytest_sharding.py` 与 `ci-shard-plan.json`，增加 PR 子集并重排全量 4 片，补充对应测试。
  - 把 `affected_test_receipts.py` 从"登记文件"推广为按 `Plan` 输出校验 Vitest 分片、Pytest 子集、改动的测试文件和 `E2E changed` 的回执，并在 Verdict 中调用。
  - 在 `ci.yml` 中为各 job 加上 `if` 条件，并实现 Verdict 契约。
  - 文档：重写 `DEV.md` 的"PR 检查"一节；更新 YOAO-Docs `dev/testing.md` 中提到 `CI test planning`、`Plugin SDK test dependency`、`Backend tests` 的段落；新增 ADR，记录全量从逐 PR 门禁改为夜间兜底以及接受的风险。
- 验收：
  - 规划器单测覆盖以下场景：纯文档、代理说明、仅 Web、仅 API、仅测试、契约快照、SDK（含 `packages/python-sdk/` 下的 Markdown）、单个 Owner、`apps/_shared`、验收校验器、运行配置、仓库工具配置、CI 规则、未知路径、空 diff、跨域重命名，以及 `schedule` 和 `tier=full`。
  - 用 `git diff M^1 M` 回放 #220 至 #232，选择结果与"预期效果"中的回放表一致，或差异有书面说明。
  - `pytest_sharding` 单测：PR 子集不导入"仅全量"文件；改动的测试文件被回拉；3 片并集恰好等于 PR 子集，无遗漏、无重复。
  - 回执单测：选中文件缺少报告、零用例或计数不一致时判失败。
  - 文档、仅 Web、仅 API、CI 规则四类真实 PR 各取一例，记录创建到 Verdict 的时长、job 数和 job-分钟。另各注入一个真实前端断言失败和一个 PR 子集内的后端回归，确认 PR 层判红。
  - 合入后的首个夜间全量为绿；若失败，须归因到具体问题并已开 issue。

### 切片 3：夜间告警与两周观测

- 改动：在 `ci.yml` 中加入 `Report` job。
- 验收：
  - 在 `ci/**` 分支用 `workflow_dispatch` 模拟一次失败和一次恢复，确认 issue 被创建、更新和关闭。
  - 观测两周：统计所有非文档 PR 首次运行的 p50/p95、job-分钟中位数和夜间时长；记录夜间失败中属于 PR 层漏检的次数，以及为此补充的路由规则。
  - 结果写入 `docs/plans/evidence/1796131126_pr-tier-ci-and-short-check-names/ci-latency-run-ledger.md`。

### 可选后续（需单独批准）

- 用 `dev` ruleset 把 `CI / Verdict` 设为必需检查，不要求分支最新，也不启用队列。被跳过的 job 视同通过，因此 Verdict 必须保持 `if: always()`。
- 继续提速：后端分片内并行（pytest-xdist 配合每个 worker 独立建库）；E2E 准备阶段的 apt 安装（65 s）改用缓存或预装镜像；合并 18 个短 Owner job；把视频、点云和 Mask 原生专项拆到每片 ≤ 10 分钟；去掉 `Lint` 与 `Web` 中重复的 `tsc`，并让 `Lint` 只检查改动文件。
- 自托管 runner（例如 112 核构建机）可以绕开 20 个并发的上限。但公共仓库的 fork PR 会在该机器上执行任意代码，必须限定非 fork 事件并使用一次性 runner，因此不在本计划范围内。

## 预期效果（估算，切片 2 实测后替换）

| PR 类型                 | job 数 | job-分钟 | 无排队时的关键路径                  |
| ----------------------- | -----: | -------: | ----------------------------------- |
| 纯文档                  |      4 |       ~3 | ~2 min                              |
| 仅 Web                  |     10 |      ~26 | ~10 min（E2E build + smoke）        |
| 仅 API                  |     11 |      ~45 | ~10 至 11 min（PR 分片或 smoke）    |
| 宽（CI 规则、未知路径） |    ~38 |      ~75 | ~12 至 15 min（超出 20 并发需排队） |
| 定时全量                |    ~80 |     ~650 | 45 至 60 min（夜间）                |

现状：每个 PR 和每次合入都是约 82 个 job、600 至 650 job-分钟，耗时 44 至 126 分钟。

按修正后的路由表回放最近合入的 8 个 PR（实际耗时取合并前最后一次未取消的 PR 运行）：

| PR   | 改动                                              | 实际           | PR 层（估算）                                                 |
| ---- | ------------------------------------------------- | -------------- | ------------------------------------------------------------- |
| #232 | `e2e-extended.yml`、E2E README                    | 71 min         | 宽，~12 至 15 min                                             |
| #227 | CI action 与工作流、脚本、文档                    | 74 min         | 宽，~12 至 15 min                                             |
| #226 | 1 个 Web 测试文件、验收校验器                     | 43 min         | `Lint`、`Web`、`Vitest 1..3`、`Scripts`，~5 min，提示手动全量 |
| #225 | 55 个文件，含工作流                               | 45 min         | 宽，~12 至 15 min                                             |
| #224 | 迁移、服务、测试、验收校验器、CHANGELOG           | 41 min         | API 层加 `Scripts`，~10 至 11 min，提示手动全量               |
| #222 | 1 个 E2E spec                                     | 52 min         | `Lint`、`E2E build`、`E2E changed`，~7 至 10 min              |
| #221 | 3 个服务文件、5 个测试文件                        | 39 min（失败） | API 层，~10 至 11 min                                         |
| #220 | 视频服务与 Worker、测试、2 个 E2E spec、CHANGELOG | 81 min         | API 层加视频专项 4 片和 `E2E changed`，~20 至 25 min          |

8 个 PR 的实际平均耗时 56 分钟，估算约 12 分钟。近期 CI 改动集中，8 个里有 3 个属于"宽"。

## 回滚

切片 2 作为单个提交合入。回滚后 PR 恢复全量，夜间全量和新名称保留。切片 1 回滚则恢复旧工作流文件。

## 文档影响

- `CLAUDE.md` 命名段落（切片 1）。
- `DEV.md` 的"PR 检查"（切片 1 改定时说明，切片 2 重写层级说明）；`apps/web/e2e/README.md` 的定时与手动入口（切片 1）。
- YOAO-Docs `dev/testing.md` 中的 CI 层级与名称（切片 2）。
- ADR：全量门禁改为夜间兜底（切片 2）。
- 两份旧计划：切片 2 合入后，把状态改写为"部分被本计划取代"并加链接；全部完成后按 [计划约定](../README.md) 归档。
- `CHANGELOG.md`：无用户可见变化，不加条目。

## Outcome

- 维护者于 2026-12-01 放弃[逐合并候选全量与十分钟硬门槛](1795575143_ten-minute-pr-ci.md#outcome)，取代[分层计划](1795664736_ci-tiering-and-backend-test-optimization.md#outcome)的 PR-6 至 PR-8 队列与切流设计。保留原先的分片优化，发布制品验证仍是独立目标。
- 切片 1 随 [PR #235](https://github.com/YOAO-Labs/YOAO/pull/235)（`adee4f315`）合入。工作流使用两级检查名、`CI / Verdict` 和每日 UTC 20:17 全量。旧三文件试点已移除。[验收记录](../evidence/1796131126_pr-tier-ci-and-short-check-names/ci-latency-run-ledger.md)包含失败与 #239 的定向修复，没有给出合入后 `dev` 手动全量通过的回执。
- [当前工作流](../../../.github/workflows/ci.yml)对目标为 `dev` 或 `ci/**` 的 PR、`dev` 推送、定时任务和手动 `pr`、`full` 都跑全量，包括纯文档 PR。没有启用合并队列，也没有切成“仅夜间和手动跑全量”。见 [PR 检查](../../../DEV.md#pr-检查)与[测试指南](https://yoao-labs.github.io/YOAO-Docs/dev/testing)。
- 切片 2 的三片后端预算、按路径保留专项和 `dev` 推送选测仍是设计。切片 3 的夜间告警、两周观测和故障注入验收缺少交付记录。非文档 PR 的 12/20 分钟及纯文档 PR 的 4 分钟均是目标，不能用估算表当实测。
