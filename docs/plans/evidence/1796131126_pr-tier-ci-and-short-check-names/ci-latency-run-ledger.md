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
