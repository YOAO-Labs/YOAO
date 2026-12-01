# CI 分层验收记录

## 切片 1 · 全量检查基线

[PR #227 的全量 CI](https://github.com/YOAO-Labs/YOAO/actions/runs/46623921118) 从创建到结束用时 74 分 17 秒。GitHub Jobs API 列出 84 个任务。83 个成功，旧的 `CI affected` 跳过。E2E 有 32 个矩阵任务，包含 `layout-stress`。`mask-native` 同时执行 `mask-worker`，因此 Verdict 需要核对 33 份报告。

核对新 PR 时，按套件、Owner 目录和后端分片逐项比较。旧的规划任务并入 `Plan`，两个旧的聚合任务并入 `Verdict`。Web 构建、包体积和时间轴检查保留在 `Web`，全部 Vitest 用例分到三个任务。合入后的夜间基线取自 `dev` 上首次手动 `tier=full` 的创建及结束时间，包含排队。

## 切片 1 · 本地对照

逐项展开候选工作流的静态任务，以及 Pytest、Vitest、Owner、ML CPU 和 E2E 矩阵，与上述运行的 Jobs API 清单对照。84 个旧任务中有 6 个退役或并入其他任务，新增 3 个 Vitest 分片，共得到 81 个互不重名的检查。按当前 Vitest 分片算法，707 个测试文件分布为 236、236、235，三个集合无交集且覆盖所有文件。

命名严格检查和 actionlint 通过。E2E、命名、Owner 清单及回执的 55 项 Node 测试通过。ML CPU 规划器在 Linux 容器通过。原生后端测试路由与逐文件回执校验通过 30 项 Python 测试、554 项子测试。本地 Verdict 校验覆盖了过期运行标识、跳过或取消的任务，以及 E2E 缺失或零用例的回执。
