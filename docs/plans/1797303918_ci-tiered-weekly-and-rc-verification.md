# CI 分层选测、周度夜间全量与发布候选制品验证

> 状态：本地设计、代码、单测、负向演练与离线制品校验已完成；因 `YOAO-Labs` GitHub Actions 自 2026-12-02 起被组织标记暂停，线上补录与两周实测待远端 Actions 恢复后按下方验收清单执行。决策与风险见 [ADR-0216](../adr/0216-tiered-ci-weekly-full-and-rc-verification.md)。

## 目标与策略边界

1. **PR、`dev` 推送与手动 `pr` 分层选测**：日常合并进 `dev` 不再跑全量；覆盖纯文档、跨域改名、未知路径保守兜底；后端 PR 三片无遗漏无重复；缺报告、零用例或注入回归时 `CI / Verdict` 必败（fail-closed）。
2. **周度夜间全量与失败 Issue 闭环**：定时全量调整为每周一次夜间执行（`cron: "17 20 * * 0"`，周日 UTC 20:17 / 周一北京时间 04:17），保留手动 `tier=full`；失败自动创建/更新 `ci-nightly` issue，恢复通过后自动关闭；配套两周首次运行耗时（含排队）、资源消耗与漏检统计工具，对标非文档 PR `p50 ≤ 12 分钟`、`p95 ≤ 20 分钟`，纯文档 PR `p95 ≤ 4 分钟`（已取消十分钟硬门槛与合并队列）。
3. **发布候选制品验证与门禁隔离**：对实际 API/Web 镜像、前端 `dist` 产物与 Python SDK 安装包执行全新安装、升级迁移、权限与备份恢复抽查和业务冒烟，保存绑定 SHA/digest/版本的机器可读回执；验证失败或存在未关闭 `ci-nightly` 阻断回归时，仅阻止发布，不阻塞日常 PR 或 `dev` 合并。

## 当前状态（2026-12-15）

- **已本地落地并验证**：
  - `scripts/ci/plan-ci.mjs`、`scripts/ci/plan-e2e-suites.mjs`、`scripts/ci/audit-e2e-requirements.mjs`、`scripts/ci/verify-ci-verdict.py` 与 `.github/workflows/ci.yml`
  - `apps/api/tests/pytest_sharding.py`、`apps/api/tests/plan_shards.py`、`apps/api/tests/ci-shard-plan.json`、`apps/api/tests/test_pytest_sharding.py`
  - `scripts/ci/nightly-report.py`、`scripts/ci/ci-metrics.py`、`scripts/tests/test_nightly_report.py`、`scripts/tests/test_ci_metrics.py`
  - `.github/workflows/release-verify.yml`、`scripts/ci/release-gate.py`、`scripts/ci/verify-release-artifacts.py`、`scripts/tests/test_release_gate.py`
  - 本地离线实跑证明：Python SDK wheel/sdist 仓外构建与安装 + `test_openapi_contract.py` 通过；`storage_backup_bundle.py` 备份/防篡改/恢复闭环通过；本地 HTTP Mock GitHub API 服务器完整跑通失败建单→重放幂等→二次失败更新→恢复自动关单全链路；全部工作流命名、YAML 语法、注释棘轮、产品命名与自动化单测通过。
- **待远端 Actions 恢复后验收**：见下方线上验收清单，验收账本持续写入 [CI 分层验收记录](evidence/1796131126_pr-tier-ci-and-short-check-names/ci-latency-run-ledger.md)。

## 待 `YOAO-Labs` GitHub Actions 恢复后的线上验收清单

### 1. 补齐 `dev` 手动全量通过记录并按实测重排分片

1. 在 `dev` 分支手动触发一次全量 CI，作为周度全量与 PR 分层切换前的可信绿灯基线：
   ```sh
   gh workflow run ci.yml --ref dev -f tier=full
   ```
2. 确认 4 个 Pytest 分片、全部 7 个 Owner 契约、2 个 ML CPU、Python SDK、Worktree、32 个 E2E 套件（33 份报告）及 `CI / Verdict` 全绿，将运行链接、创建到结束总时长、job 数与 job-分钟补录到 [CI 分层验收记录](evidence/1796131126_pr-tier-ci-and-short-check-names/ci-latency-run-ledger.md)。
3. 下载该次全量运行的 4 份 `backend-test-results-0..3/pytest-results.xml` 与同一提交的 `pytest -o addopts= --collect-only -q` 列表，运行 `plan_shards.py` 按真实耗时刷新 `apps/api/tests/ci-shard-plan.json`（同步生成 4 片全量计划与 3 片 PR 计划，预算 1260 秒）：
   ```sh
   cd apps/api && uv run python tests/plan_shards.py \
     --source "<run-url>" --collection collection.txt --longest 80 \
     --pr-shards 3 --pr-budget-seconds 1260 \
     shard0.xml shard1.xml shard2.xml shard3.xml > tests/ci-shard-plan.json
   ```

### 2. 远端 PR 分层选测与注入回归验收

1. 分别验证四类真实 PR（纯文档、仅 Web、仅 API、CI 规则变更）及一次合入 `dev` 的 `push` 事件，确认 `CI / Plan` 按预期选测且 `push: dev` 不跑全量。
2. 在演练分支各注入 1 个真实前端断言失败和 1 个后端 PR 子集回归，确认对应分片与 `CI / Verdict` 均判红；确认取消或缺少报告时 `CI / Verdict` 判红。

### 3. 远端周度告警失败与恢复演练

1. 在 `ci/**` 演练分支触发失败演练，确认 `CI / Report` 自动创建带 `ci-nightly` 标签的 issue（含失败作业、运行链接与状态注释）：
   ```sh
   gh workflow run ci.yml --ref ci/nightly-drill -f tier=pr -f simulate_report=failure
   ```
2. 再次在同一演练分支触发失败演练，确认更新同一 issue 而不创建重复 issue。
3. 触发恢复演练，确认 `CI / Report` 评论恢复运行链接并自动关闭该 issue：
   ```sh
   gh workflow run ci.yml --ref ci/nightly-drill -f tier=pr -f simulate_report=recovery
   ```

### 4. 首轮周度夜间全量核对与连续两周指标统计

1. 核对切换后的首个周日 UTC 20:17（周一北京时间 04:17）定时全量运行结果；若失败，确认已自动建单并归因是否属于 PR 层漏检。
2. 连续观测两周后运行度量脚本并写入验收账本：
   ```sh
   GH_TOKEN="$(gh auth token)" python3 scripts/ci/ci-metrics.py \
     --repo YOAO-Labs/YOAO --workflow ci.yml --days 14 \
     --json-out /tmp/ci-two-week-metrics.json \
     --markdown-out /tmp/ci-two-week-metrics.md
   ```
3. 核对目标：非文档 PR 首次运行（含排队）`p50 ≤ 12 分钟`、`p95 ≤ 20 分钟`；纯文档 PR `p95 ≤ 4 分钟`；如存在漏检，记录对应路由补充规则。

### 5. 远端发布候选制品验证与门禁隔离验收

1. 在绿灯 `dev` 上手动触发一次发布候选验证，确认真实构建的 `Dockerfile.api`、`Dockerfile.web` 与 Python SDK wheel/sdist 全程通过全新安装、升级迁移、受限角色权限验证、备份恢复与容器 HTTP 冒烟，且归档 `rc-verification-receipt.json`（`conclusion: "approved"`）：
   ```sh
   gh workflow run release-verify.yml --ref dev -f rc_version=0.26.2-rc.1
   ```
2. 验证门禁隔离：在存在打开的 `ci-nightly` 演练 issue 时触发 `release-verify.yml`，确认 `Release verify / Weekly full gate` 与 `Candidate verdict` 判红阻断（`conclusion: "blocked"`），同时普通 PR 与 `push: dev` 仍正常通过 `CI / Verdict`。
