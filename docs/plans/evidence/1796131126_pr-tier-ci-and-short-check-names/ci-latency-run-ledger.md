# CI 分层验收记录

## 切片 1 · 全量检查基线

[PR #227 的全量 CI](https://github.com/YOAO-Labs/YOAO/actions/runs/46623921118) 从创建到结束用时 74 分 17 秒。GitHub Jobs API 列出 84 个任务。83 个成功，旧的 `CI affected` 跳过。E2E 有 32 个矩阵任务，包含 `layout-stress`。`mask-native` 同时执行 `mask-worker`，因此 Verdict 需要核对 33 份报告。

核对新 PR 时，按套件、Owner 目录和后端分片逐项比较。旧的规划任务并入 `Plan`，两个旧的聚合任务并入 `Verdict`。Web 构建、包体积和时间轴检查保留在 `Web`，全部 Vitest 用例分到三个任务。合入后的夜间基线取自 `dev` 上首次手动 `tier=full` 的创建及结束时间，包含排队。

## 切片 1 · 本地对照

逐项展开候选工作流的静态任务，以及 Pytest、Vitest、Owner、ML CPU 和 E2E 矩阵，与上述运行的 Jobs API 清单对照。84 个旧任务中有 6 个退役或并入其他任务，新增 3 个 Vitest 分片，共得到 81 个互不重名的检查。按当前 Vitest 分片算法，707 个测试文件分布为 236、236、235，三个集合无交集且覆盖所有文件。

命名严格检查和 actionlint 通过。E2E、命名、Owner 清单及回执的 55 项 Node 测试通过。ML CPU 规划器在 Linux 容器通过。原生后端测试路由与逐文件回执校验通过 30 项 Python 测试、554 项子测试。本地 Verdict 校验覆盖了过期运行标识、跳过或取消的任务，以及 E2E 缺失或零用例的回执。

## 切片 1 · PR #235 首次运行

[运行 46667086609](https://github.com/YOAO-Labs/YOAO/actions/runs/46667086609) 在合并提交上通过了 Plan、Docs、Lint、Web、三个 Vitest 分片和 E2E 构建。三个 Vitest 分片分别通过 2,504、2,515、2,501 个用例，共 707 个文件、7,520 个用例。

[Owner assets-media](https://github.com/YOAO-Labs/YOAO/actions/runs/46667086609/job/142713342015) 在安装原生依赖时，无法从 Ubuntu 主镜像获取 FFmpeg 依赖，测试未启动。保留失败日志后取消了余下任务。[PR #236](https://github.com/YOAO-Labs/YOAO/pull/236) 独立修复取包问题。此次运行不计为切片 1 的通过样本。

该轮最终显示的 81 个任务名称与原全量逐项对应。共 34 个成功、45 个取消，Owner 和 Verdict 两个任务失败。Verdict 正确拦住了缺项的运行。

## 切片 1 · Ubuntu 依赖安装与并发计数测试

[PR #236 的第一个后端失败分片](https://github.com/YOAO-Labs/YOAO/actions/runs/46667340094/job/142721597297) 已完成依赖安装，随后遇到存储观测率测试假设所有并发写入都成功。生产代码对计数写入设置有界等待。测试改为核对实际接受的写入与独立数据库读出的分项计数、总数和失败率，并继续断言同一个观测只能结算一次。

在一次性 PostgreSQL 16 实例上，给行更新增加 400 毫秒延迟，旧用例在持久化断言处失败。相同条件下，修订后的用例和原有的锁定跳过用例均通过。移除延迟后，两个相关测试文件共 44 项通过，零跳过。

[PR #236 修订后的全量](https://github.com/YOAO-Labs/YOAO/actions/runs/46678476338) 用时 73 分 11 秒。83 项成功，试点快检按配置跳过。第 2 号后端分片的 JUnit 确认修订用例实际执行并通过。`media-probe` 的 34 项和 `assets-media` 的 794 项全部通过。#236 合入 `dev` 后，#235 将三个旧工作流中 11 处 APT 和 Playwright 安装调用逐处迁到 `ci.yml`，沿用已验证的安装脚本。

## 切片 1 · E2E 浏览器安装

[PR #235 的第二轮全量](https://github.com/YOAO-Labs/YOAO/actions/runs/46693635969) 中，两个媒体 Owner 与四个 Pytest 分片均通过。[E2E default-13](https://github.com/YOAO-Labs/YOAO/actions/runs/46693635969/job/142818943276) 已装好 Ubuntu 依赖，随后从 Google 下载 145 MiB 的 Chrome 安装包时，HTTP/2 连接在 77% 处断开，该分片未执行测试。

[该次 runner 的软件清单](https://github.com/actions/runner-images/blob/ubuntu24/20261122.23/images/ubuntu/Ubuntu2404-Readme.md) 包含 Google Chrome Stable。CI 现在复用 Playwright 对应通道的系统可执行文件，仍安装其系统依赖和 FFmpeg。缺少 Chrome 时沿用完整安装。离线 Linux 检查验证了这两条路径、仅安装 Chromium headless shell 的路径，以及系统依赖安装失败时的退出状态。

[下一轮的 default-15](https://github.com/YOAO-Labs/YOAO/actions/runs/46713453153/job/142882621791) 使用 runner 上的 Google Chrome 158.0.8127.36，14 项全部通过。该分片的安装日志确认省去了 Chrome 安装包下载。

## 切片 1 · 视频问题标记的夹具清理

[video-pipeline-1 的失败](https://github.com/YOAO-Labs/YOAO/actions/runs/46713453153/job/142882621685) 发生在 F17 问题标记用例。原始 trace 显示，真实像素、卡片及时间线定位和刷新后的服务端读回均通过，页面也成功关闭。夹具在清理阶段报 `RuntimeError`，随后重试因前一个作用域尚未释放收到 `fixture_scope_busy`。公开日志缺少首次 Python 异常的具体原因。

在 Ubuntu 24.04 的较新 runner 镜像上保留原代码，关闭重试后[连续六次](https://github.com/YOAO-Labs/YOAO/actions/runs/46725643749/job/142927228433)通过。使用与失败任务相同的镜像重放[完整原分片](https://github.com/YOAO-Labs/YOAO/actions/runs/46725643749/job/142927228499)也一次通过全部 18 项。移除了该用例刷新前的重复查询，以及共享夹具关闭页面前的空白页跳转。[清理后的分片](https://github.com/YOAO-Labs/YOAO/actions/runs/46733984115/job/142971603653)一次通过全部 18 项，验证了帧号、真实点击坐标和问题持久化。

## 切片 1 · 工作台提交与图片读取重叠

[角色 smoke 用例](https://github.com/YOAO-Labs/YOAO/actions/runs/46733984115/job/142971603167)在同一账户的两个标签页中分别标注项目 A、审核项目 B。trace 显示 A 的标注已保存（HTTP 201），随后工作台刷新 A 的任务列表。用户在刷新期间点击提交，服务端返回 `409 task_busy`。

在隔离的 PostgreSQL 16 库中，用图片读取路径的 `read_image_task_source_share` 持有该任务的共享锁，同时调用真实送审流程，复现了相同的 409，也验证了这次拒绝未产生提交副作用。释放读事务后，同一员工提交成功，独立会话读到任务已进入审核。CI trace 记录了请求重叠，未采集数据库持锁会话。

[本轮全量](https://github.com/YOAO-Labs/YOAO/actions/runs/46733984115) 从创建到 Verdict 用时 94 分 33 秒，合计 627.1 job-分钟。81 项中 79 项通过，失败项为 smoke 和汇总它的 Verdict。两个媒体 Owner、修订过的存储观测率用例所在的 Pytest 分片，以及全部视频专项均通过。#235 尚待全绿合入和 `dev` 手动全量基线。

[PR #239](https://github.com/YOAO-Labs/YOAO/pull/239) 修复单题送审时的任务行锁竞争。PostgreSQL 16 回归用例在修复前收到 `409 task_busy`。修复后，独立会话确认送审正在等待读取事务，释放读锁后首次送审成功，审核轮次、计数和审计均只写入一次。排他编辑、权限撤销和超时用例也通过。送审、工作流锁和视频预测三个测试文件共 84 项通过，另有 13 项视频行锁测试通过。工作台浏览器用例继续要求首次提交成功。

## 切片 2–3 与发布候选验证 · 本地实现与验证记录（2026-12-15）

因 `YOAO-Labs` GitHub Actions 自 2026-12-02 起处于组织标记停用状态，本轮在分支 `yyq19990828/ci-tiered-rc-verify` 完成全部设计、工作流与脚本落地及本地自动化验证，远端实跑基线与两周实测按[线上验收清单](../../1797303918_ci-tiered-weekly-and-rc-verification.md#待-yoao-labs-github-actions-恢复后的线上验收清单)待恢复后补齐。

- **PR / `dev` 分层选测与后端三片**：新增 `scripts/ci/plan-ci.mjs` 并扩展 `scripts/ci/plan-e2e-suites.mjs`、`apps/api/tests/pytest_sharding.py`、`apps/api/tests/plan_shards.py`、`apps/api/tests/ci-shard-plan.json`。本地单测验证纯文档、跨域改名、未知路径兜底、`push: dev` 选测、手动 `tier=pr`/`tier=full`，并在全部 268 个在役 API 测试文件上证明 3 片 PR 与 4 片全量均无遗漏、无重复，真实 pytest 子进程证明 `pr.full_only` 跳过导入且 `--include-tests` 准确回拉。
- **Fail-closed `CI / Verdict`**：新增 `scripts/ci/verify-ci-verdict.py` 并更新 `.github/workflows/ci.yml`（补齐 Vitest 分片 JSON 回执与统一 Verdict 审计）。负向单测证明缺报告、零用例、全跳过、跨片重复、改动测试未执行、过期运行回执及注入回归均必败。
- **周度夜间全量、自动 Issue 闭环与两周统计**：将 `ci.yml` 定时调整为每周一次夜间执行（`17 20 * * 0` UTC），新增 `CI / Report`（`scripts/ci/nightly-report.py`）与两周指标脚本（`scripts/ci/ci-metrics.py`，明确取消十分钟硬门槛与合并队列）。本地 HTTP Mock GitHub API 服务器完整跑通失败建单→重放幂等→二次失败更新→恢复自动关单全链路。
- **发布候选制品验证与门禁隔离**：新增 `.github/workflows/release-verify.yml`、`scripts/ci/verify-release-artifacts.py` 与 `scripts/ci/release-gate.py`。本地实跑 `storage_backup_bundle.py` 离线备份/防篡改/恢复检查通过，离线构建真实 `yoao_sdk-0.20.0` sdist/wheel 并在仓外隔离环境通过 core-only 校验及 `test_openapi_contract.py`（15/15）；结构测试确认发布失败或存在打开 `ci-nightly` issue 仅阻止发布，不阻塞日常 PR 或 `dev` 合并。
