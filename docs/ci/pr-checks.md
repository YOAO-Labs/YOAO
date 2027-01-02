# PR 检查与 CI 分片

分层 CI 决策背景见 [ADR-0216](../adr/0216-tiered-ci-weekly-full-and-rc-verification.md)，测试隔离与模块定向用例见[测试指南](https://yoao-labs.github.io/YOAO-Docs/dev/testing)。

## 选测与门禁

目标为 `dev` 或 `ci/**` 的 PR、`dev` 推送以及手动 `tier=pr` 均通过 `CI / Plan`（`scripts/ci/plan-ci.mjs`）按变更域选测，日常合入 `dev` 不再跑全量。规划器使用 `git diff --name-status -z --no-renames` 采集改动，跨域改名同时命中两端域；纯文档改动仅运行 `CI / Docs` 与文档子集 `CI / Lint`；未知路径、空 diff、无法解析基线或改动 CI 规则时保守回退至全部 PR 级作业。同一 PR 或 `dev` 有新推送时，GitHub 会取消旧运行。

`CI / Verdict` 始终运行（`if: always()`），通过 `scripts/ci/verify-ci-verdict.py` 与 `scripts/ci/audit-e2e-requirements.mjs` 强制核对本次运行回执（`$GITHUB_SHA/$GITHUB_RUN_ID/$GITHUB_RUN_ATTEMPT`）、全部选中/跳过作业状态、Vitest 三片 JSON 回执、Pytest 分片 JUnit（含改动测试文件必跑及跨片零重复）以及必需 E2E 状态报告。缺报告、零用例、全跳过或注入回归均判失败。重跑请选择 **Re-run all jobs**。

## 周度全量与发布候选

`CI` 每周一次在夜间运行全量（每周日 UTC 20:17，北京时间周一 04:17），包含后端 4 片、全部 Owner 契约、ML CPU、SDK、Worktree 和含 `layout-stress` 的 32 套 E2E。手动触发全量或定向 PR 层分别使用 `gh workflow run ci.yml --ref <branch> -f tier=full` 与 `-f tier=pr`。周度全量失败时，`CI / Report`（`scripts/ci/nightly-report.py`）自动创建或更新带 `ci-nightly` 标签的问题，恢复通过后自动关闭；两周耗时（含排队）、资源消耗与漏检统计使用 `scripts/ci/ci-metrics.py`。已取消十分钟硬门槛与合并队列，目标为非文档 PR `p50 ≤ 12 分钟`、`p95 ≤ 20 分钟`，纯文档 PR `p95 ≤ 4 分钟`。

发布候选制品验证由独立工作流 `.github/workflows/release-verify.yml`（`v*-rc.*` tag 或手动 `workflow_dispatch`）执行，针对实际构建或指定的 API/Web 镜像、前端 `dist` 产物和 Python SDK sdist/wheel 运行全新安装、升级迁移（`scripts/validate_migrations.py`）、受限角色权限与备份恢复抽查及容器业务冒烟，并归档机器可读回执 `rc-verification-receipt.json`。验证失败或存在未关闭的 `ci-nightly` 阻断回归时只阻止发布，不阻塞日常 PR 或 `dev` 合并。

## 后端分片与运行环境

`CI / Python SDK` 与 `CI / Plugin SDK 3.10|3.11|3.12` 直接从当前提交同仓构建 `yoao-sdk`、`yoao-plugin-sdk` 与 `@yoao/plugin-sdk` 制品并做仓外离线安装与跨语言契约验证（含浏览器打包零 `node:*` 断言）。PR 层 `CI / Pytest 1` 至 `Pytest 3` 使用 `apps/api/tests/ci-shard-plan.json` 中的 `pr` 3 片子集（收集前跳过 `pr.full_only` 慢模块，改动到的测试文件经 `--include-tests` 回拉）；周度与手动全量 `CI / Pytest 1` 至 `Pytest 4` 运行全部 4 片。`CI / API schema` 单独验证从空库和旧版升级的迁移路径。需要独立数据库的托管资源用例从迁移模板建库，后续写入在各自的库内完成。

CI 安装 Ubuntu 原生依赖和 Playwright 时，使用 runner 对应发行版的 Ubuntu 签名源。APT 必须完整更新索引后才能安装软件包。主归档获取失败时，从 MIT 的 Ubuntu HTTPS 镜像重新获取索引并重试一次。

需要 Chrome 的 E2E 使用 runner 自带的 Google Chrome Stable，并安装 Playwright 所需的系统库和 FFmpeg。runner 缺少该浏览器时由 Playwright 安装。运行日志会记录实际 Chrome 版本。

`CI / S3` 准备固定摘要的 `linux/amd64` RustFS 镜像（`docker.io/rustfs/rustfs`），供同一次运行的后端、Worktree 和 E2E 作业共用。首次从 Docker Hub 下载并保存镜像索引和平台清单，后续运行可复用 Actions 缓存。各 runner 离线启动前会核验平台清单和镜像 ID，并从容器提取随附的 `/usr/bin/rc` 客户端。

分片依据完整 CI 的四份 JUnit 报告通过 `apps/api/tests/plan_shards.py` 同时生成 4 片全量分配与 3 片 PR 子集计划，其余按模块路径哈希分配。复现时，在隔离测试环境的 `apps/api` 中使用对应 Pytest 作业的命令，包括全部 `--ignore` 参数及 `--shard-tier`。界面分片编号从 1 开始，pytest 的 `--shard-index` 从 0 开始。pytest 和 Vitest 默认不采集覆盖率。
