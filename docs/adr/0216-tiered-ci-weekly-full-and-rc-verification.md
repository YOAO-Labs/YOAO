# 0216 — 分层按变更选测 CI、周度夜间全量与发布候选制品隔离验证

- **Status:** Proposed（本地实现与验证已完成，待远端 Actions 恢复后完成线上验收再转入 Accepted）
- **Date:** 2026-12-15
- **Deciders:** YOAO core maintainers
- **Supersedes:** —（落地并修订 [PR 分层快检计划](../plans/archive/1796131126_pr-tier-ci-and-short-check-names.md)、[CI 分层与后端分片计划](../plans/archive/1795664736_ci-tiering-and-backend-test-optimization.md) 与已取消的[十分钟 PR 试点](../plans/archive/1795575143_ten-minute-pr-ci.md)）

## Context

`YOAO-Labs` 使用 GitHub Free 组织配额，全组织同时最多运行 20 个托管 runner job。此前 `.github/workflows/ci.yml` 虽然完成了名称扁平化，但对 `pull_request`、`push: dev` 和手动 `tier=pr` 仍全部执行约 80 个 job（约 600 至 650 job-分钟），导致普通 PR 和 `dev` 合入等待 44 至 126 分钟，且日常合并反复挤占并发配额。同时，定时全量原本配置为每日触发，却缺乏失败自动建单/更新/恢复关闭闭环与两周延迟/漏检度量工具；发布候选制品也缺少针对真实镜像、前端产物和 Python SDK 安装包的独立验收工作流与机器可读回执。

维护者同步确认了四项明确策略：

1. **取消十分钟硬门槛与合并队列**：不再强求 600 秒硬上限，也不引入 GitHub Merge Queue；以含排队时间的实测目标为准（非文档 PR `p50 ≤ 12 分钟`、`p95 ≤ 20 分钟`，纯文档 PR `p95 ≤ 4 分钟`）。
2. **日常 `dev` 推送同样按变更选测**：`pull_request`、`push` 到 `dev` 和手动 `tier=pr` 统一走变更域选测，日常合入 `dev` 不再触发全量矩阵。
3. **定时全量改为每周一次夜间执行**：从每日夜间降频为每周一次夜间全量，同时保留手动 `tier=full` 全量入口。
4. **发布候选验证门禁隔离**：真实制品验证或每周全量存在未关闭阻断回归时，只阻塞发布批准，绝不阻塞日常 PR 或 `dev` 合并。

| 选项                                               | 主要卖点                                                                                                              | 主要劣势                                                                                     |
| -------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------- |
| **分层选测 + 周度夜间全量 + 独立 RC 门禁（选定）** | 日常 PR 与 `dev` 合并并发占用骤降；Verdict 严格 fail-closed；每周全量自动建单闭环；发布验证绑定真实制品且隔离日常合入 | 仅全量模块与完整浏览器矩阵的回归发现窗口最长为 7 天（可由高风险提示与手动 `tier=full` 缓解） |
| 保留每日全量 + 仅 PR 选测                          | 漏检发现窗口为 1 天                                                                                                   | `push: dev` 与每日全量仍消耗大量并发配额                                                     |
| 引入合并队列与十分钟硬门槛                         | 合并候选串行化                                                                                                        | 队列排队放大交付延迟，且维护者已明确取消                                                     |

## Decision

### 1. 统一变更规划与后端三片 PR 子集

- 在 `scripts/ci/plan-ci.mjs` 建立单一 CI 规划入口，并复用 `scripts/ci/plan-e2e-suites.mjs`（`selectTieredE2E`）和 `scripts/ci/test-suites.json`（Owner 契约与 ML CPU 清单）。
- 对 `pull_request`、`push`（`dev`）和 `workflow_dispatch`（`tier=pr`）执行 `git diff --name-status -z --no-renames <base> <head> --`（并兼容重命名记录解析），确保**跨域改名**同时命中源域与目标域。
- 路由策略：
  - **纯文档与代理说明**：仅运行 `Docs` 和文档子集 `Lint`，跳过 `Web`、`Vitest`、`Pytest` 和浏览器 E2E。
  - **按域选测**：Web、API、API 测试、契约快照、Python SDK（含 `packages/python-sdk/` 下 Markdown）、单个 Owner 目录、共享 `packages/owner-data/`、Storage agent、Training executor、ML examples、ML CPU、脚本/工作树脚本和运行配置分别启用最小充分作业集；改动 E2E spec 自动运行命中套件或动态 `E2E changed`。
  - **保守兜底**：**未知路径**、空 diff、无法解析基线（如 `push` 全零 `before`）或改动 CI 规则/分片计划时，回退至 `broad-pr`（启用全部 PR 级作业，含后端 3 片与 `E2E smoke`，绝不静默漏测）。
- 后端分片（`apps/api/tests/pytest_sharding.py`、`apps/api/tests/plan_shards.py`、`apps/api/tests/ci-shard-plan.json`）：
  - 全量层级维持 4 片；PR 层级使用 3 片（`--shard-tier pr --shard-count 3`），在 `pytest_ignore_collect` 阶段跳过 `pr.full_only` 慢模块而不导入，并通过 `--include-tests` 将改动到的测试文件回拉进唯一分片。
  - `verify_partition_completeness` 与 `apps/api/tests/test_pytest_sharding.py` 校验 3 片并集无遗漏、无重复、每片非空。

### 2. Fail-closed `CI / Verdict` 契约

- `scripts/ci/verify-ci-verdict.py` 与 `scripts/ci/audit-e2e-requirements.mjs` 共同构成 `CI / Verdict`（`if: always()`）：
  - 核对运行回执 `$GITHUB_SHA/$GITHUB_RUN_ID/$GITHUB_RUN_ATTEMPT` 与 `Plan` 产物一致，阻止过期重跑复用旧证据。
  - 要求 `Plan` 选中的作业全部为 `success`，未选中的作业全部为 `skipped`。
  - 校验全部 3 片 Vitest JSON 回执、全部预期 Pytest JUnit XML（3 片或 4 片，含改动测试文件必跑及跨片零重复）以及全部必需 E2E 套件状态 JSON（含 `mask-worker`、`changed` 与 `smoke` 零重试禁 flaky）。
  - **缺少报告、零用例、全跳过、跨片重复或注入回归均强制判红（fail-closed）**。

### 3. 周度夜间全量、失败自动建单闭环与两周度量

- `.github/workflows/ci.yml` 的 `schedule` 从每日改为每周日 UTC 20:17（北京时间周一 04:17，`cron: "17 20 * * 0"`），并保留 `gh workflow run ci.yml --ref <branch> -f tier=full` 手动全量入口。
- 新增 `CI / Report` 作业与 `scripts/ci/nightly-report.py`（仅 `Report` 持有 `issues: write` 权限）：
  - 周度全量失败且无打开的 `ci-nightly` issue 时，自动创建 issue（含失败作业、运行链接、自上次周度全量绿灯以来的提交区间及机器可读状态注释）。
  - 连续失败时按 `(run_id, run_attempt)` 幂等去重并更新同一 issue，不重复刷单。
  - 后续周度全量恢复绿灯时，自动评论并关闭打开的 `ci-nightly` issue。
  - 支持在 `ci/**` 演练分支通过 `workflow_dispatch` 的 `simulate_report=failure|recovery` 进行远端实盘演练。
- 新增 `scripts/ci/ci-metrics.py`，统计连续 14 天的首次运行端到端耗时（含排队时间、排除取消与重试样本）、排队耗时、job-分钟资源消耗和周度全量漏检，并自动对标非文档 PR `p50 ≤ 12 分钟` / `p95 ≤ 20 分钟` 与纯文档 PR `p95 ≤ 4 分钟`。

### 4. 发布候选制品验证与发布隔离门禁

- 新增独立工作流 `.github/workflows/release-verify.yml`（`Release verify`）以及 `scripts/ci/verify-release-artifacts.py`、`scripts/ci/release-gate.py`：
  - 仅在 `v*-rc.*` tag 推送或 `workflow_dispatch` 触发，**永不挂载到 `pull_request` 或 `push: dev`**。
  - 对实际构建或指定的 API 镜像（`Dockerfile.api`）、Web 镜像与前端 `dist` 产物（`Dockerfile.web`）和 Python SDK sdist/wheel（`packages/python-sdk`）执行：**全新安装**（容器内 `alembic upgrade head`）、**升级迁移**（`scripts/validate_migrations.py --json`）、**受限角色权限抽查**（`ordinary-runtime-revoke.sql`、`m2b-runtime-grants.sql`、`ordinary-runtime-verify.sql` 与私有对象拒绝探针）、**备份与恢复抽查**（`scripts/storage_backup_bundle.py` 生成、核验、防篡改与恢复验证）、**SDK 仓外分发验收**与**真实容器 HTTP 业务冒烟**。
  - 产出并归档机器可读回执 `rc-verification-receipt.json`，绑定 `rc_version`、`git_sha`、全部三类真实产物摘要/版本、周度全量状态和 7 项必需检查结论。
  - 任一验证失败或存在未关闭的 `ci-nightly` 阻断回归时，`Release verify / Candidate verdict` 输出 `conclusion: "blocked"` 并使发布工作流失败，但完全不影响日常 PR 或 `dev` 合入。

## Consequences

正向：

- 日常 PR 与 `dev` 推送不再重复启动 80 作业全量矩阵，纯文档变更仅跑 `Docs` + 文档子集 `Lint`，大幅降低 20 并发配额下的排队拥堵。
- `CI / Verdict` 对 Vitest、Pytest 与 E2E 回执统一执行 fail-closed 核验，杜绝“空套件绿灯”或“缺报告误过”。
- 周度全量故障拥有自动化、幂等的 GitHub Issue 生命周期闭环与可复现的两周量化统计脚本。
- 发版前具备绑定真实镜像/前端/SDK 摘要的机器可读验收回执，且发布阻断与日常研发流严格解耦。

负向与接受的风险：

- **更长的漏检发现窗口**：定时全量从每日改为每周一次后，未落入 PR 选测范围的 `pr.full_only` 后端用例或完整浏览器矩阵回归，最长可能延迟 7 天才在周度全量中暴露。缓解措施：`CI / Plan` 对迁移、鉴权、锁文件、共享夹具、运行配置与 CI 规则变更输出高风险警告，提示合并前手动运行 `tier=full`；周度失败自动建单并阻断发版。
- **远端验收待恢复**：`YOAO-Labs` GitHub Actions 自 2026-12-02 起处于组织标记停用状态，线上 `dev` 手动 `tier=full` 基线记录、真实 runner 耗时采集、远端 `ci-nightly` 演练与容器实跑 RC 验证须在远端 Actions 恢复后按验收清单补齐。

## Alternatives Considered

- **继续在 `push: dev` 跑全量**：虽然能把全量回归提前到合入后立即发现，但历史数据显示 `dev` 推送高频且不可与其他 PR 共享并发配额，会反复把 PR 排队推高至 30 至 69 分钟。维护者明确要求日常合并进 `dev` 同样按变更选测。
- **保留每日夜间全量**：每日 650 job-分钟全量在低变更周期浪费资源且容易叠加未解决告警；维护者确认每周一次夜间全量配合手动 `tier=full` 即可满足当前研发节奏。
- **复用普通 CI 作为发布凭据**：普通 CI 不验证非可编辑生产 Docker 镜像打包、Nginx 静态产物、受限运行角色授权收口与离线备份恢复，无法替代独立 `Release verify` 工作流。

## Notes

- 实现文件：
  - `.github/workflows/ci.yml`、`.github/workflows/release-verify.yml`
  - `scripts/ci/plan-ci.mjs`、`scripts/ci/plan-e2e-suites.mjs`、`scripts/ci/audit-e2e-requirements.mjs`、`scripts/ci/verify-ci-verdict.py`
  - `apps/api/tests/pytest_sharding.py`、`apps/api/tests/plan_shards.py`、`apps/api/tests/ci-shard-plan.json`、`apps/api/tests/test_pytest_sharding.py`
  - `scripts/ci/nightly-report.py`、`scripts/ci/ci-metrics.py`
  - `scripts/ci/release-gate.py`、`scripts/ci/verify-release-artifacts.py`
- 关联计划与验收清单：[CI 分层选测、周度全量与发布候选验证计划](../plans/1797303918_ci-tiered-weekly-and-rc-verification.md)
- 历史观测账本：[CI 分层验收记录](../plans/evidence/1796131126_pr-tier-ci-and-short-check-names/ci-latency-run-ledger.md)
