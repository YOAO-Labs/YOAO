# 插件机制全栈扩展与工作台 UI 升级 — 执行台账

- Plan: [1798084595_plugin-ui-and-extension-upgrade.md](../../archive/1798084595_plugin-ui-and-extension-upgrade.md)
- Main repo base: `1f38f01dd` (`dev`, 2026-12-24)
- Sibling repo bases:
  - `third-party/Plugin-SDK`: `main` `65db8ce`
  - `third-party/YOAO-Plugins`: `main` `c410a9c`
  - `third-party/YOAO-Docs`: `main` `f6ffc35`

## Runs

### 2026-12-30 · U5 连接池冷启动与审计争用验收

**通过。** 延用下方未绑核验收口径。普通角色 API 重启，使用独立 Inference、真实 `attribute-qc-inspector` 和 PostgreSQL 16。所有进程可用 CPU 0–19，数据库无 CPU 集合或配额限制。复用 HTTP 连接，图片与视频第 0 帧各 3 条标注，每组预热 10 次、顺序测量 100 次。正式轮未加载探针，未删除慢样本。每次以客户端 HTTP 耗时减当次 `plugin_ms`，附加分位数取排序后的对应位次，单位 ms。

| 任务    | API 授权 P95 | Inference P95 | 插件 P95 | HTTP P95 | 附加 P50 | 附加 P95 | 附加 P99 | 附加最大 | 超过 15 ms |
| ------- | -----------: | ------------: | -------: | -------: | -------: | -------: | -------: | -------: | ---------: |
| 图片    |        1.810 |         5.857 |    0.926 |   11.387 |    8.510 |   10.428 |   10.988 |   11.018 |      0/100 |
| 视频 F0 |        2.527 |         6.225 |    0.962 |   12.147 |    8.927 |   11.193 |   12.490 |   12.645 |      0/100 |

- 计时前后 API 使用相同两条 PostgreSQL 连接（核对 PID 和启动时间）。含预热的 220 次调用全部返回 200，协议、上下文、标注数、安装及修订正确，按响应请求 ID 匹配 220 条唯一成功审计。两组附加 P95 均低于 12 ms。
- 数据库预热不等于整条链路预热。API 重启后首个图片预热请求附加耗时 28.441 ms，其中 Inference 段 17.101 ms（含插件 0.604 ms），API 授权与上下文 3.707 ms。结论限于上述串行工作负载，不承诺冷进程首包或并发负载的单次上限。

**连接与审计专项。**

1. 仅提前归还会话并预热两条连接时，首轮图片、视频附加 P95 为 14.117、12.588 ms。视频第 24 次仍有 53.792 ms 尖峰，期间出现第三条连接。该轮没有建连调用栈，不把后续争用复现当作该次请求的确定归因。
2. 隔离库对审计表持有约 230 ms 的共享锁，覆盖多个批次。修复前，调用栈确认并行写审计触发扩容，3 条连接等待锁，API 共 4 条连接，视频最大附加耗时 49.596 ms。改为单写入后，同一实验仅 1 条等待，API 保持原有 2 条，最大 14.045 ms。两轮各预热 4 次、计 42 次，解锁后各 46 个请求 ID 均有唯一成功审计。
3. 独立探针轮：API 启动时用空键预热两条连接的预检和复核查询，未扩大池上限，不缓存授权结果。两条连接首次真实预检分别为 3.194、2.983 ms，原诊断为 18.33–18.72 ms。110 次图片调用均在发送响应体前归还连接，20 批审计与前台读取重叠，未新建连接。成功及修订冲突响应、慢写入与停机排空等定向回归共 91 项通过。OpenAPI 快照、依赖锁及 Ruff 检查通过。

### 2026-12-30 · U5 图片尾延迟归因与迁移合并

**结论：连接池按需扩容和新连接首次执行查询，能复现原尖峰。** 原图片第 97 次未记录连接 ID 或逐条 SQL，用时分布与复现一致，但不能对历史请求作确定归因。下表将附加耗时拆为互不重叠的四段，单位 ms。计时外指客户端 HTTP 减 `timing_ms.total_ms`，包含身份认证、请求分派和响应收发，不能全部算作网络时间。

| 样本             | RPC 计时外 | 授权与上下文 | Inference 扣除插件 | 回包复核等 | 配对附加 |
| ---------------- | ---------: | -----------: | -----------------: | ---------: | -------: |
| 原图片第 97 次   |     18.026 |       18.775 |              4.873 |      3.047 |   44.721 |
| 诊断复现第 22 次 |     20.039 |       19.154 |              5.274 |      2.230 |   46.697 |

同一未绑核拓扑、真实图片请求，预热 10 次后跟踪 98 次。诊断计时不替代下方无探针验收。以复现请求的客户端起点为零：

1. 上一请求在 −0.51 ms 发送响应体，数据库连接到 +2.44 ms 才归还。异步审计在 −0.20 ms 借走另一条连接，+4.37 ms 归还。新请求在 +0.34 ms 进入 API，连接池扩容，第三条连接在 +15.42 ms 建好，+19.26 ms 完成 JWT 查询。
2. 新连接首次预检从 +19.59 到 +38.15 ms。PostgreSQL 记录到类型探测绑定 3.001 ms、预检绑定 4.650 ms 和执行 4.114 ms。三条连接的首次预检均为 18.33–18.72 ms，后续各自的中位数为 1.42–1.50 ms。复现窗口内 API 与客户端均无 GC 事件。
3. 同池追加 30 次未建新连接，最大附加耗时 11.605 ms。两批共 138 次均返回 200，审计请求 ID 唯一。此次仅归因，未更改连接池、审计或请求生命周期。

**迁移合并。** 保留 `0008` 为唯一新 head，`0004` 直接升级到 `0008`。四个插件函数、角色查询行数估计及执行权限与原链终态相同。旧 `0008` 可直接重开，旧 `0005`–`0007` 均拒绝跳过剩余变更，处理方式见 [数据库迁移基线](../../../../apps/api/alembic/README.md)。隔离 PostgreSQL 16 验证空库、从基线和从 `0004` 升级、末条函数冲突整笔回滚、普通角色授权及私表拒绝。API 定向回归 57 项、迁移策略和授权 SQL 58 项通过。

### 2026-12-30 · U5 只读 RPC 未绑核验收

本轮替代下方 U5 的未绑核超线结论。Linux 共享主机，客户端、普通角色 API、独立 Inference、真实 `attribute-qc-inspector` 和 PostgreSQL 16 均允许使用 CPU 0–19。数据库容器未设 CPU 集合或配额。使用回环 HTTP、非调试 API 和复用连接；正式计时未加载分析器。

图片和视频第 0 帧各有 3 条标注。调用 `inspect_required_attributes`，不指定选中标注，输入为空对象。两组分别预热 10 次，再按顺序计 100 次，不剔除慢请求。每次用客户端完整 HTTP 耗时减响应中的 `plugin_ms`，附加 P95 为 100 个差值从小到大排列后的第 95 个值，不是两列 P95 之差。单位均为 ms。

| 任务    | 上轮未绑核附加 P95 | API 授权 P95 | Inference P95 | 插件 P95 | HTTP P95 | 附加 P50 | 附加 P95 | 距 15 ms 余量 |
| ------- | -----------------: | -----------: | ------------: | -------: | -------: | -------: | -------: | ------------: |
| 图片    |             16.428 |        2.334 |         5.349 |    0.894 |   10.855 |    7.804 |   10.106 |         4.894 |
| 视频 F0 |             17.144 |        2.050 |         4.785 |    0.670 |   10.415 |    8.133 |    9.809 |         5.191 |

两组均达到 12 ms 目标。图片第 97 次附加耗时 44.721 ms（HTTP 45.672 ms，插件 0.951 ms），为唯一超过 15 ms 的样本；视频最大值 11.677 ms。验收针对本轮 P95，不代表单次上限或并发负载承诺。

- 包含预热的 220 次调用全部返回 200，逐次核对视图协议、任务上下文、标注数、安装及修订。按响应 `X-Request-ID` 匹配 220 条独立成功审计，无缺失、无重复。
- 消除未配置全局策略时的重复路由遍历、构造身份依赖的线程切换和异步 HTTP 库重复查找。控制通道只复用连接，不复用凭据或 Cookie。数据库迁移 `0008` 复用路由查询计划，不缓存授权结果；请求前和回包后仍分别读取当前状态。升级时同步更新 API、Inference 依赖与平台 SDK，应用迁移并刷新进程。
- 定向回归：API 88 项、Inference 33 项、平台 SDK 6 项通过。覆盖在途撤权、视频帧校验、会话失效、控制通道跨请求隔离及超限响应收尾。另用实际 ASGI 应用验证默认限额、应用级限额和刷新令牌路由限额均返回预期的 429。普通 API 角色可执行路由函数，不能直接读取后端注册表或调用凭据打开函数。

### 2026-12-30 · R2、R4、R11 和只读延迟复验

以下结论替代上一轮对应的拒收项。使用一次性数据库，迁移至 `0007`，按模块设置所有者并验证普通运行角色。未放宽鉴权、候选隔离、恢复判定或 15 ms 门槛。

#### R2 · 同一项目，三种来源各七场景

团队版和个人版 API 连接同一份仅含本地用户的测试数据，项目 `f6a8f3b7-ce25-4eff-8413-a1619324062e`。部署器使用本地持久队列，独立 Inference 调用真实 CPU 插件。OCI 在隔离虚拟机内构建、推送并按摘要安装，经 SDK 核验容器身份后显式批准无权重选择。uv 使用锁定源码，离线使用带轮子的归档。三组都执行固定图片预测和声明式首屏试跑。不是 SSH 远程升级测试。

表中每格为安装 ID 前 8 位 / SHA-256 前 12 位。成功切流逐一核对作业、审计与项目主绑定；旧实例最终退役，候选首次对外可用时修订为 3。

| 来源      | 无 UI                     | 首次批准                  | 仅文案                    | 提交后重启                | 切流审计作业（依次）               |
| --------- | ------------------------- | ------------------------- | ------------------------- | ------------------------- | ---------------------------------- |
| OCI 镜像  | `4164860e / 831f658a15e7` | `cef70c4d / 7482287eecb2` | `97c7ecd3 / 69c31b0bba62` | `61423026 / 5d094fa6af5a` | `0026e502`、`52d73418`、`e61bd8e0` |
| uv 源码树 | `61c0ba2d / ef26997689a8` | `7c3b839e / 42fac3aa9e58` | `34d994fe / fa574fb9aa59` | `ebc1a541 / 11213a0d0c40` | `84abceed`、`f090744c`、`db26e98f` |
| 离线归档  | `cd44b102 / 43b6480140c2` | `5669504b / 0edbdb5db60e` | `ff0e3b19 / 914f37c90514` | `01dd1212 / 293fa7924db7` | `c0674281`、`cb502daa`、`29de1a76` |

1. 旧版无 UI，两个版本的应用发现列表均为空，直接 RPC 返回 403。
2. 首次新增面板和提案要求批准；批准且切流后「质检检查」可见，RPC 200。
3. 仅文案改为「属性质检」，UI 差异兼容；源码和离线仍按来源策略核准。三个来源实际切换到新制品。
4. 增加图片和视频审核上下文时，更新判定要求重新核准且禁止自动执行。未授权、未入队，旧版继续服务。
5. 探活及固定图片预测成功、初始视图非法时，平台以 `422 plugin_candidate_ui_trial_failed` 拒收，清理候选，旧版复测和项目 RPC 均成功。三个作业均为 `rolled_back`。
6. 平台已提交、部署器尚未写本地成功记录时强制退出（87），新进程读取原队列和收据恢复。每个作业仅一条切流审计、一个主绑定迁移，`routing_switches=1`，无待核查锁。
7. 排空替换时使候选试跑失败，再按收据终止刚恢复的旧容器或进程组。旧版复测返回 `plugin_candidate_liveness_failed`。作业 `ddf04589`、`60a4794a`、`ca883bd7` 均为 `rollback_failed_halted` 且要求告警；重启后修订 8、安装停用，面板为空，旧 RPC 409，未报告回滚成功。

三组在试跑前、成功试跑后到提交前共做 48 组发现与直接调用检查，均未发现候选且 RPC 全部 403。核对了 9 笔成功切流的目标、项目和安装 ID，失败作业没有切流审计。前置排障中，镜像缺少模型资源声明、签名地址在目标机不可达、资源未授权、虚拟机时钟落后分别被拒绝；修正制品、访问地址、审批和时间同步后重跑，不将这些尝试计入通过记录。

#### R11 · 工作台跨制品确认

另一次真实 uv 切流（作业 `7c5fb1a4`）：Chrome 中对安装 `61b8ff24` 请求两条候选并保留预览。切至 `8b899a80` 后点击旧「确认采纳」，提交返回 `409 installation_unavailable`；独立回读仍为 1 条标注，无采纳审计。宿主移除旧预览，显示新标题「属性质检」；刷新后仍一致，已检查截图。图片和视频正常采纳、并发、撤销、重做及 1 / 500 项分段计时沿用下方实测。

#### R4 · 可重新获取的 SDK 与独立安装

已发布的同名版本缺少面板契约。使用 [Plugin-SDK 固定提交](https://github.com/YOAO-Labs/Plugin-SDK/commit/94f83c8f0c2294b38ec0badcfc849b3d598e769b)（独立候选分支 `feat/plugin-ui-contracts-94f83c8`），核对远端引用后从 GitHub 按完整 SHA 重新下载，在仓库外构建 wheel。SHA-256：`f9c49ca148d9086a0bb651a9af91d75dff107ad5b240091001ff4e525c222745`。不能仅凭版本号认定兼容。

- 本地运行分发 CI 的 `scripts/ci/test-sdk-distributions.py --plugin-sdk-wheel`，16 + 1,093 通过。没有触发托管 CI、合并主线或发版。
- KVM 客机经 SSH 收到相同摘要的 wheel、平台 SDK 和独立部署器载荷，无源代码检出。使用 Python 3.12、`--no-index --offline` 安装；空目录 `python -I` 导入提案、视图、运行时及推理契约，独立部署器 `--help` 成功。另验安装脚本落盘与八个助手模块；无用户总线的环境停在 systemd 注册。未验证远端常驻服务或独立导出离线包。桌面和训练执行器证据见上一轮。

#### U5 · 配对只读 RPC，单位 ms

Linux 回环 HTTP，普通角色 API、独立 Inference、真实插件。每个任务 3 条标注，复用连接和请求体，预热 10 次再计 100 次成功响应。每次先用客户端 HTTP 耗时减该次插件耗时，再取第 95 个顺序统计量。固定客户端、API、Inference、插件到不同物理核，PostgreSQL 使用另两个物理核；没有关闭审计或响应后的权限复核。

| 任务    | API 授权 P95 | Inference P95 | 插件 P95 | HTTP P95 | 配对附加 P95 | 未绑核配对附加 P95 |
| ------- | -----------: | ------------: | -------: | -------: | -----------: | -----------------: |
| 图片    |        2.909 |         6.200 |    0.551 |   13.856 |       13.346 |             16.428 |
| 视频 F0 |        3.123 |         5.648 |    0.555 |   13.244 |       12.713 |             17.144 |

固定核对照两项通过。相同代码在共享主机自由调度时两项超线，不能将固定核结果外推为任意负载下的保证。

定向检查：API 6 文件 152 通过，授权 SQL 30 通过，远端部署 10 通过，质检示例 4 通过。部署时应用迁移和配套授权，同步更新 API、Inference 与受管插件；不要复用旧工作进程。

### 阻塞复验 — 基线 `dev@abe830f1c`

本节优先于下方历史记录。复验使用两套临时 PostgreSQL 库分别运行 pytest 和在线服务，应用库迁移到 `0006` 并应用模块所有者与普通运行角色授权。在线 API 使用普通运行角色，不以管理员权限执行标注写入。另起 Redis、MinIO、媒体 Worker、Vite、独立 Inference 和 `YOAO-Plugins@e04bc28` 的 `attribute-qc-inspector`。在线数据为合成 640×360 图片及 60 帧视频；浏览器实际登录、操作控件。安装和项目绑定由测试环境预置，不是部署器完整安装证据。

#### U5：审批、切流、RPC 和分发

| 项  | 已验证                                                                                                                                                                                                                                                                                          | 限制或拒收原因                                                                                                                                                                                                                    |
| --- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| R1  | 官方 uv 清单、OCI 摘要与缓存证据、手动更换源码、离线包身份，和市场确认重置均有定向检查。显式无 UI 与缺少证据分开处理。                                                                                                                                                                          | 这里验收的是审批，不等于三种来源都完成了运行中升级。                                                                                                                                                                              |
| R2  | `test_seven_upgrade_matrix_scenarios` 覆盖无 UI、初次申请、文案兼容、扩权、非法视图及本地决议。`test_postgres_fixed_sample_smoke_and_project_pool_cutover_migration` 检查候选在错误试跑、成功试跑及提交前不可发现，切流后迁移主绑定。另有事务回滚、回执丢失、忙碌、重启对账和恢复失败停流测试。 | **未通过联合验收**。容器有 Runner 与 PostgreSQL 切流测试；uv 有来源、Runner 与 SSH 中断测试；离线有制品与身份测试。试跑用受控传输，未用三个真实制品在同一项目各跑完七场景。SSH 中断清理须重新授权，不能从本机测试推断远端已恢复。 |
| R3  | `test_plugin_ui_rpc_gateway.py` 经过生产 HTTP 路由及 PostgreSQL 权限查询；在出站期间分别改变账号、成员、任务指派、项目、池、停派、解绑、卸载和修订，拒绝迟到响应。仅传输与后台审计隔离。在线另验修订过期、停派与历史恢复。                                                                      | 不再使用测试专有的授权查询。真实调用的性能单列，不能以功能通过抵消。                                                                                                                                                              |
| R4  | 严格桌面运行时装配通过；训练执行器无缓存构建后成功导入 worker 与 `yoao.contracts.training.assets`。本地 Plugin-SDK wheel 配对的分发检查 16 + 1,093 通过；独立启动预检拒绝不兼容包。过滤器、钩子和技能改用新路径，不恢复旧顶层包。                                                               | **远端阻塞**：配套 `Plugin-SDK@94f83c8f0c2294b38ec0badcfc849b3d598e769b` 远端查询返回 HTTP 422，已发布的 `0.2.0` 仍依赖旧导入。未推送、发布或完成远端 CI。独立远端须验证实际可取得的配套制品。                                    |
| R10 | `test_plugin_icon_contract_and_store.py` 覆盖现代快照单次解析、旧图标迁移、并发同步胜出、受限读取与回收。                                                                                                                                                                                       | 不以重复全量迁移作为 GET 兜底。                                                                                                                                                                                                   |

只读 RPC 复验：Linux，回环 HTTP，非调试 API、独立 Inference 与真实插件使用 uvloop。同一任务固定 3 条标注、同一请求体、复用连接，预热 10 次后计 100 次，分别核验返回协议。每个样本先减去当次插件耗时，再取 P95（毫秒）。

| 任务    | API 授权 P95 | Inference P95 | 插件 P95 | HTTP P95 | 配对附加 P95 | 结论 |
| ------- | -----------: | ------------: | -------: | -------: | -----------: | ---- |
| 图片    |        4.800 |         8.146 |    0.905 |   20.663 |       19.768 | 拒收 |
| 视频 F0 |        6.106 |         7.302 |    0.858 |   19.924 |       19.083 | 拒收 |

两组均超过 15 ms，原 U5 的 14.835 ms 不能作为当前版本放行依据。不得移除提交前或响应后的授权复核来满足门槛。

#### U6a / U6b：工作台与 Labeling

- **R5、R6**：只配置 `tool_bindings`，真实质检返回 `person` 缺 `occluded`，选中后显示实际差异。API 负例覆盖禁用工具、未知类别、不可编辑字段、错误选中版本和非法帧/分段。真实视频先由媒体 Worker 生成可播放元数据；F0 预览后跳 F1 再回 F0，两个时点均无旧预览。独立客户端将选中项从版本 1 改到 2；旧确认 HTTP 409，独立 GET 仍为 `partial`，没被提案的 `none` 覆盖。
- **R7**：隔离库在采纳回执 INSERT 前注入故障。触发器实际读到 5 个标注、2 条预测，HTTP 500 后用独立 PostgreSQL 连接回读，仍为故障前的 3 个标注、1 条预测、3 条操作、1 条提交审计。移除故障后从面板按原键重试成功，再用独立 HTTP 客户端重放同一请求，返回 `replayed=true`；最终计数为 5、2、4、2。属性提交、撤销和重做真实请求均 200；丢失回执恢复、撤销或重做发生并发 409 的版本固定另有 API / Web 回归。
- **R8**：关闭或切换账号、安装、项目、任务、分段、帧及选择时的迟到成功/失败由桥接测试覆盖。浏览器切入无插件项目后没有入口；折叠左栏、保存 `Review plain` 预设并刷新，偏好 GET 中保留右侧 `inspector` 组的 `plugin-panel` 活动页。回到可用项目，右侧面板自动恢复、左栏仍折叠、预设可用。
- **R9**：生成合法原生候选和平台签名，在视频上把原生 Mask 与矩形一起预览、确认、幂等重放、整组撤销和重做。插件请求中不含原始凭据或 RLE。拒绝篡改、过期、跨任务、错帧和禁用轨迹模式。此项是 HTTP + PostgreSQL 契约验收，使用隔离的 Mask 存储夹具，未接真实 SAM 模型。
- **R11**：图片和视频均从面板选择、确认、独立回读、撤销及重做。轮换安装凭据使修订从 2 升到 3，旧确认返回 `409 installation_unavailable`，数量不变。停派后入口消失，仍可撤销及重做已接受的两条结果（3 → 1 → 3）。这是修订栅栏和停派证据，不是新制品切流证据。旧版 500 项预览复用 SAM 动画，首帧等待约 1,031 ms；现改为独立静态绘制，面板使用清单输入 Schema 而非固定空参数。

图片候选对照：Chrome、Vite、1600×1000。通过真实表单生成候选，取消一项再选回，全选提交。网关取返回的 `timing_ms.total_ms`；渲染从浏览器 `responseEnd` 计至预览 DOM 挂载及下一次 rAF（不是纯 React CPU 时间）；选择从 checkbox 点击至下一次 rAF；写事务取同一请求的 SQLAlchemy BEGIN 至 COMMIT 日志。单次延时不是百分位数。画布同一位置滚轮缩放及中键拖动，每组采样约 2.3 秒。

| 预览 | 响应字节 | 网关 ms | DOM / 下一帧 ms | 选择 ms | 写事务 ms | rAF 样本 | 帧间隔 P95 ms |
| ---- | -------: | ------: | --------------: | ------: | --------: | -------: | ------------: |
| 关闭 |        — |       — |               — |       — |         — |      133 |          16.8 |
| 1    |    2,275 |  29.756 |     80.7 / 86.3 |    58.7 |        34 |      133 |          16.8 |
| 500  |   87,608 |  67.312 |   148.3 / 198.8 |    41.3 |       768 |      132 |          16.8 |

两组画布 P95 相对关闭均为 +0.0 ms，未超过 1.5 ms。单项后实际共 4 条；500 项后共 504 条，整组撤销/重做后的独立 GET 各为 4 / 504。此对照不能替代 U6a 的 200 节点只读视图首次挂载检查。

定向回归：API 15 个文件或节点共 347 通过，Inference 路由与后端控制 57 通过，授权 SQL 与远端部署 40 通过，Web 8 个文件 83 通过；Web 类型检查、相关 ESLint、CSS token 检查、OpenAPI 导出与一致性检查、客户端生成通过。部署前需排空旧升级作业，迁移至 `0006` 并重授模块所有者和运行角色权限，配套刷新 API、Inference 与 Runner。未改日常开发数据库。

### PR-U1 — 参数展示与服务池指纹隔离

- **Cross-repo commits**:
  - Main repo (`dev`):
    - `541dd995d` `feat(inference): isolate x-ui param annotations from pool fingerprints`
    - `3734870cc` `feat(web): support interactive param UI hints and toolbar partitioning`
    - Documentation, `CHANGELOG.md`, plan checkboxes, and this ledger committed on `dev` on top of `68de36acf`.
  - `third-party/YOAO-Plugins` (`main`): `ebccda0` `feat(sam3): declare model-level primary UI hints on interactive seg params`
  - `third-party/YOAO-Docs` (`main`): `d99624e` `docs(inference): document x-ui param hints and toolbar partitioning`

- **Unit & Contract Checks**:
  - Inference unit suite (`PYTHONPATH=apps/inference/src apps/api/.venv/bin/pytest apps/inference/tests/`): **284 passed in 2.06s** (`test_pool_capability.py`, `test_capabilities.py`, `test_health.py` covering `/setup` → `extract_capabilities` → `capability_fingerprint` → health reconciliation, single-model fallback without merging top-level `params`, multi-model, pure `x-ui-*` hint invariance, real type/enum/min/required drift, `x-ui-*` property names / `default` / `const` / `enum` / `examples` / variants preservation, and all 15 golden snapshots in `apps/inference/tests/fixtures/pool_capability_legacy.json`).
  - Frozen pool snapshot audit (read-only against all 6 existing `ml_backend_service_pools` rows in local dev Postgres covering `sam3`, `yolo`, `rapidocr`): **6/6 SHA-256 fingerprints identical** before and after the change (`sam3`: `13a730c205d235f2505a0966fdd3199227ea2f35ea0e059adeb0fc62001e3724`, `yolo`: `d7dea19b8ef41e165f4fca56211843028dac4f74d7929c8f157eaa1885d5418a`, `rapidocr`: `2b47e67b4fa2609f26111584f9bab6113e53c8a7521457414fa16a8730472276`); no offline backfill needed.
  - Disposable Postgres transaction suite (`yoao_pr_u1_unit_test`, created and dropped cleanly): `apps/api/tests/test_inference_health_transactions.py` **8 passed in 18.14s**.
  - `YOAO-Plugins` SAM3 setup tests (`plugins/inference/sam3/tests/test_setup_protocol_v2_models.py` + `test_setup_variants.py`): **22 passed in 0.51s**; real `sam3_main.setup()` with vs without `x-ui-*` hints produces identical SHA-256 fingerprint `13a730c205d235f2505a0966fdd3199227ea2f35ea0e059adeb0fc62001e3724`.
  - Web targeted Vitest suites (`SchemaForm/index.test.tsx`, `interactiveParams.test.ts`, `useMLCapabilities.test.ts`, `useInteractiveAI.params.test.tsx`, `InteractiveToolBar.test.tsx`): **5 files passed, 33 tests passed** (covering all 4 static widgets `slider`/`segmented`/`select`/`switch`, invalid/mismatched hint fallback, cross-partition merge without wiping other-partition keys, model-level priority without merging top-level `params`, and exemplar `score_threshold` initial omission / debounced rerun / reset omission).
  - Web static checks: `pnpm --filter web typecheck` **PASS**, `pnpm --filter web lint` **PASS** (0 errors), `pnpm --filter web lint:css-tokens` **PASS**.

- **Live Verification** (isolated `dev:worktree --mode e2e` worktree with disposable Postgres DB, Redis container, MinIO buckets, local API + Vite + `FixtureInferenceServices`, fresh named `agent-browser` session `pr-u1-live-verify`, role `super_admin`, 0 browser console/page errors):
  - **Pool fingerprint invariance on live upgrade**: Connected real SAM3 `/setup` (without `x-ui-*`) → ran real `POST /health` → recorded pool fingerprint `13a730c205d235f2505a0966fdd3199227ea2f35ea0e059adeb0fc62001e3724` (`enabled=true`, `traffic_state=active`) → switched SAM3 `/setup` to model-level `x-ui-*` hints on `sam3-interactive-seg.params.properties.simplify_tolerance` → ran real `POST /health` and `POST /capabilities/refresh` → verified pool fingerprint unchanged (`13a730c205d235f2505a0966fdd3199227ea2f35ea0e059adeb0fc62001e3724`), `enabled=true`, `traffic_state=active`, and `x-ui-*` hints exposed in `/capabilities`.
  - **Project A (hinted SAM3)**:
    - `smart-point` quick capsule renders `simplify_tolerance` in `interactive-toolbar-primary-params` and omits `score_threshold`.
    - Expanded panel + 「模型与参数」 partitions `simplify_tolerance` into primary and `score_threshold` into advanced without duplication; `Escape` dismisses expanded panel cleanly.
    - Edited `simplify_tolerance=3.5` (primary) and `score_threshold=0.65` (advanced):
      - `smart-point` click → `/interactive-annotating` forwarded `type="point"`, `model_id="sam3-interactive-seg"`, `simplify_tolerance=3.5`, `score_threshold=0.65`.
      - `smart-box` drag → forwarded `type="interactive_box"`, `simplify_tolerance=3.5`, `score_threshold=0.65`.
      - `exemplar` switch → `interactive-toolbar-primary-params` absent, single `exemplar-threshold` control visible; exemplar drag forwarded `type="exemplar"`, `simplify_tolerance=3.5`, and omitted `score_threshold`.
    - Full page reload → persisted preferences read back `simplify_tolerance="3.5"` and `score_threshold="0.65"`.
  - **Project B (unhinted exemplar plugin)**:
    - Expanded panel shows 0 primary param fields, 1 `exemplar-threshold` control, `simplify_tolerance` in advanced, and no duplicate `score_threshold`.
    - Initial exemplar box drag omitted `score_threshold`; dragging threshold slider to `0.75` triggered debounced rerun with `score_threshold=0.75`; clicking reset triggered debounced rerun omitting `score_threshold`.
  - **Visual Design Gate (temporary screenshots inspected; zero nested cards or redundant container borders/backgrounds/shadows in light and dark themes)**:
    - `pr-u1-smart-point-capsule-light.png`
    - `pr-u1-smart-point-panel-light.png`
    - `pr-u1-smart-point-panel-dark.png`
    - `pr-u1-unhinted-exemplar-light.png`
  - **Environment retirement**: Killed temporary test plugin daemon, closed `pr-u1-live-verify` browser session, ran `dev:worktree -- stop --mode e2e` and `destroy --mode e2e`, removed temporary worktree and pruned Git metadata. Verified zero leftover `yoao-wt-*` Redis containers, zero `yoao_wt_*` / `yoao_pr_u1_*` databases, and zero temporary worktrees.

- **Performance Comparison (`对照`)**:
  - **Production Chromium (authoritative gate)**: Linux x86_64, HeadlessChrome 159, Vite production build (`mode=production`), warmed up, interleaved A/B (5 rounds × 20 tool switches = 100 samples/side via `flushSync` user click → React commit; 20 timed 30-param mounts after 5 warmups verifying all 30 `[data-testid^="schema-field-"]` controls mounted):
    - Pure `partitionInteractiveParamsSchema` (10 rounds × 500 calls): SAM3 (4 params) median **0.0006 ms** (p95 0.0010 ms); 30 params median **0.0082 ms** (p95 0.0098 ms).
    - 20 tool switches (`SAM3_WITHOUT_HINTS` vs `SAM3_WITH_HINTS`): baseline median **5.9 ms** (p95 7.6 ms) vs treatment median **6.8 ms** (p95 8.6 ms), median delta **+0.9 ms** (gate `<= 3.0 ms`: **PASS**).
    - 30-parameter full mount (6 primary + 24 advanced across `slider`/`segmented`/`select`/`switch`): median **4.5 ms** (min 4.1 ms, p95/max 5.1 ms; gate `<= 16.0 ms`: **PASS**); single-param update median **1.3 ms** (p95 9.1 ms).
  - **jsdom cross-check (React dev build + Vitest `<Profiler>`)**:
    - Pure `partitionInteractiveParamsSchema`: SAM3 median **0.0011 ms**; 30 params median **0.0111 ms**.
    - Interleaved 20 tool switches (100 samples/side): React `<Profiler>` commit baseline **2.56 ms** → treatment **3.23 ms** (**+0.67 ms**, gate `<= 3.0 ms`: **PASS**); wall delta **+0.75 ms**.
    - Note: jsdom 30-param full mount measured 32.27 ms median due to React dev-mode + jsdom DOM emulation overhead (~7× slower than real Chromium production Blink/V8).

### PR-U2a — 图标契约、制品与存量迁移

- **Cross-repo commits**:
  - Main repo (`dev`):
    - `4eead5792` `feat(sdk): add manifest icon contract, uv/OCI icon checks, and publish API`
    - `48039a071` `feat(api): add content-addressed plugin icon store, read path, and legacy migration`
    - `fb6f7e2d4` `feat(web): switch existing plugin icon consumers from icon_data_url to icon_url`
    - `CHANGELOG.md`, plan checkboxes, and this ledger committed on `dev` on top of `fb6f7e2d4`.
  - `third-party/Plugin-SDK` (`main`): `bbd4377` `feat(manifest): enforce canonical relative icon path and package icon bounds`
  - `third-party/YOAO-Plugins` (`main`): `1146714` `feat(catalog): declare and bundle manifest icons across all 13 official plugins`
  - `third-party/YOAO-Docs` (`main`): `d5a3b57` `docs(plugins): document manifest icon contract and content-addressed hosting`
  - Note: `apps/web/public/plugin-icons/` and `apps/web/scripts/sync-official-plugins.mjs` remain untouched per PR-U2a boundary (deferred to PR-U2b after release cold-cache verification).

- **Unit & Contract Checks**:
  - `Plugin-SDK` JS (`node --test test/sdk.test.mjs`): **7/7 passed**; Python (`tests/test_sdk.py`, `tests/test_format_adapter_sdk.py`, `tests/trainer/`, `tests/inference_authoring/test_manifest_parity.py`): **75 passed** (72 + 3 parity).
  - `YOAO-Plugins`: `scripts/validate-catalog.py --check` **OK** (13/13 official plugins declare `"icon"` + `icon_sha256`); `pytest scripts/test_catalog_artifacts.py` **3 passed, 1 skipped** (`UV_RELEASE_DIR` unset); trainer/inference/format-adapter unit suites (`libreyolo` trainer 5 passed, `ultralytics` trainer 4 passed, `libreyolo` inference 8 passed, `labelme-json` 9 passed); `uv build --offline --wheel --sdist` across all 8 Python plugins **8/8 OK** with verified icon bytes in both wheel and sdist.
  - Main repo OpenAPI & Python SDK contracts: `pnpm openapi:export` + `pnpm openapi:check` + `pnpm codegen` **PASS**; `packages/python-sdk` `scripts/generate_operation_catalog.py` + `pytest tests/test_openapi_contract.py tests/contracts/inference_contract/test_plugin.py tests/test_plugin_uv.py` **64 passed in 5.52s**.
  - Disposable PostgreSQL (`yoao_pr_u2a_unit_test`, created and dropped cleanly): `alembic upgrade head` (`0001 -> 0002 -> 0003`) **PASS**; `pytest tests/test_plugin_icon_contract_and_store.py tests/test_plugin_marketplace.py tests/test_custom_plugin_catalog.py tests/test_plugin_protocol_identity.py tests/test_format_adapter_stdio.py tests/test_trainer_trial_qualification.py` **112 passed in 51s** (covering all 4 manifest types valid/invalid paths, symlink escape, >64 KiB, spoofed magic/suffix, mixed-case event attrs, XML DTD/entity/PI/CDATA, external refs, `url()`, content-addressed SHA-256, `GET /api/v1/plugins/icons/{sha256}.{ext}` headers + 304 + 404, idempotent double migration, spoofed legacy `data:` prefix re-sanitization, corrupt legacy entry logging without breaking listability/approval, same `plugin_id` different artifacts, catalog upgrade retention, unreferenced GC protection, and restricted DB role table isolation).
  - Web checks: `pnpm --filter web typecheck` **PASS**, `pnpm --filter web lint` **PASS** (0 errors), `pnpm --filter web exec vitest run src/pages/PluginMarket/` **17 files / 153 tests passed**.

- **Live Verification** (isolated disposable PostgreSQL `yoao_pr_u2a_live_test`, isolated `YOAO_DATA_DIR` / `YOAO_CACHE_DIR` / `PLUGIN_CATALOG_CACHE_DIR` / `PLUGIN_DEPLOY_OPERATIONS_DIR`, real Uvicorn API process started → tested → killed → restarted → re-read, and completely cleaned up):
  - **Legacy DB upgrade (`0002 -> 0003`)**: Seeded `0002` DB with 13-plugin legacy `official-catalog.json` (Base64 `icon_data_url`), 3 legacy `custom_plugin_catalog_entries` (including spoofed `data:image/svg+xml;base64,...` carrying PNG bytes + 1 `<script>` corrupt SVG), and 1 legacy personal theme preference. Upgraded to `0003`: verified corrupt SVG logged (`forbidden_svg_element`), spoofed prefix re-sanitized to `.png`, all approvals (`has_valid_manifest`, `install_eligible`, `revision`, `content_hash`) preserved, and all entries listable without `icon_data_url`.
  - **Candidate artifacts built from fixed source (no catalog entry)**:
    - Format adapter (`plugins/format-adapter/labelme-json` candidate ZIP, `sha256:6dabc9608f7679850415b762a44a6bd0429c3884716f9750a1dacefb9413a722`, manifest icon `icon.png`): uploaded → preflight returned `icon_url=/api/v1/plugins/icons/3221e6020123855fa3fd9276b8d54e72ad5f0495856cbd3a2ca66cd9757933e5.png` → installed & projected in `/admin/format-adapters`, `/plugins/catalog-status`, `/plugins/instances`.
    - Inference `uv_venv` (`plugins/inference/rapidocr` candidate ZIP, `sha256:7f748aae01a711e8291a7468aba5441d84f2f2086ddf680b430752d0822c6707`, manifest icon `icon.png`): unpacked → `validate_uv_package_source` verified icon → published via `POST /api/v1/admin/plugins/icons` → prepared via `POST /api/v1/admin/ml-integrations/plugins/installations` with `icon_url=/api/v1/plugins/icons/fc20aa4f258997977e4878c25570c43becfa3d866690bdde1bac7b62261d6713.png` → projected in `summary.icon_url`, `/plugins/catalog-status`, `/plugins/instances`.
  - **Third-party URL + Personal theme**: Inspected & saved third-party URL plugin (`icon_url=/api/v1/plugins/icons/3221e6020123855fa3fd9276b8d54e72ad5f0495856cbd3a2ca66cd9757933e5.png`) and personal theme (`icon_url=/api/v1/plugins/icons/153e85c60896c1961452eacbb585a4b981ffa9d275db5326aa5c6da540c7ac60.svg`) into `PATCH /api/v1/auth/me/preferences`.
  - **Service restart recovery**: Terminated Uvicorn Process #1 and launched fresh Uvicorn Process #2 against the same PostgreSQL DB; re-read all 4 icon URLs (`200 OK`, exact bytes, MIME, `Cache-Control: public, max-age=31536000, immutable`, `X-Content-Type-Options: nosniff`, `Content-Security-Policy: default-src 'none'; sandbox`) and verified all installation identities and user theme preferences persisted.
  - **Environment retirement**: Stopped Uvicorn + fixture HTTP server, dropped `yoao_pr_u2a_live_test`, deleted temp directories; verified 0 `yoao_pr_u2a*` databases remain in Postgres.

- **Comparison (`对照`, 112-core Linux host, load avg ~5.2, 20 timed HTTP calls after 3 warmups, 0 errors)**:
  - `GET /api/v1/plugins/catalog` (empty cache): **128 B**, median **3.357 ms**, P95 **3.623 ms** (range 3.073–4.813 ms).
  - `GET /api/v1/plugins/catalog` (13 synced official plugins):
    - Pre-migration (inline Base64 `icon_data_url`): **107,224 B** (disk JSON read+serialize median 1.046 ms, P95 1.110 ms).
    - Post-migration (`icon_url`, zero Base64): **35,500 B** (**-71,724 B / -66.9%**), live HTTP median **4.117 ms**, P95 **5.034 ms** (range 3.918–6.164 ms).
  - `GET /api/v1/plugins/custom-catalog` (3 legacy entries):
    - Pre-migration (inline Base64 `icon_data_url`): **21,126 B** (DB function+serialize median 1.653 ms, P95 1.675 ms).
    - Post-migration (`icon_url`, zero Base64): **3,038 B** (**-18,088 B / -85.6%**), live HTTP median **4.518 ms**, P95 **4.778 ms** (range 4.322–4.869 ms).
  - `GET /api/v1/plugins/catalog-status` (separate baseline, never inlined icons): **12,911 B**, live HTTP median **8.663 ms**, P95 **10.030 ms** (range 8.336–10.060 ms).
  - Single hosted icon read (`GET /api/v1/plugins/icons/{sha256}.{ext}`, 4,558 B PNG, post-restart): live HTTP median **2.367 ms**, P95 **2.553 ms** (range 2.118–3.789 ms; well within 20 ms target).
  - Approval / listability gate: 0 approval changes, 0 unlisted plugins.

### PR-U2b — 市场展示与静态资源清理

- **Official Release Prerequisite & Cross-repo Commits**:
  - `YOAO-Labs/Plugin-SDK` (`main` `bbd4377`, Release `v0.1.0-rc.20261224`, run `51563424607` passed): published paired `yoao-sdk 0.20.0` (`YOAO@a1f731cec`) + `yoao-plugin-sdk 0.1.0` (`Plugin-SDK@bbd4377`), manifest SHA-256 `49025b462c64d58b38a637b1af15f6d646c6af4de412743cb8398801f3f55f0f`.
  - `YOAO-Labs/YOAO-Plugins` (`main` `8e2d67d` → `6518cd8` via PR #15, Release `uv-2026.12.24` set Latest, `plugin-python.yml` run `51563929027` built & public-readback verified all release ZIPs):
    - Cold-cache verification from `https://raw.githubusercontent.com/YOAO-Labs/YOAO-Plugins/6518cd8/catalog-index.json` verified **13/13** official plugin manifests (`icon` + `icon_sha256`) and sanitized icons via `sanitize_plugin_icon`.
    - Cold-cache download from `https://github.com/YOAO-Labs/YOAO-Plugins/releases/download/uv-2026.12.24/` verified SHA-256, `validate_uv_package_source(..., source_tier="official")`, and bundled manifest icon parity for all 3 CPU release ZIPs:
      - `rapidocr-0.1.0-linux-amd64-cpu.zip` (`6f3e23f44595...`, 1,746,450 B, `icon.png`, hosted `fc20aa4f...png`)
      - `yolo-0.1.0-linux-amd64-cpu.zip` (`8f7a24beffb5...`, 1,222,463 B, `icon.svg`, hosted `3484f00c...svg`)
      - `libreyolo-0.1.0-linux-amd64-cpu.zip` (`0a5531f67040...`, 1,188,234 B, `icon.png`, hosted `10a973b8...png`)
  - Main repo (`dev`):
    - `e616cc007` `chore(sdk): repin Plugin-SDK wheel manifest to v0.1.0-rc.20261224`
    - `b7883d5f5` `feat(plugins): render verified hosted plugin icons via shared PluginBrandMark`
    - `bed49fa08` `chore(plugins): remove legacy sync-official-plugins script and command`
    - `3b483d1a9` `chore(web): remove legacy public/plugin-icons gitignore entry`
    - Deleted individually from `apps/web/public/plugin-icons/`: all 13 verified official static files + 3 unreferenced pre-W1b byte-identical IM duplicates (`feishu-dm.png`, `dingtalk-dm.svg`, `wecom-dm.svg`); retained all 7 W1b Vite-imported notification assets under `apps/web/src/assets/plugin-icons/`.

- **Unit & Static Checks**:
  - `pnpm --filter web exec vitest run src/pages/PluginMarket/`: **18 test files / 159 tests passed** (including new `PluginIconRendering.test.tsx` with 6 behavior suites covering cold-cache official catalog & all 14 built-in notification channel IDs, `backendMatch.icon_url` fallback & remote merge, third-party custom catalog & personal theme URL preview, pure-package installs with zero catalog cards across `PluginGovernanceTable`, `ProjectAdminInstancesTab`, and `GovernanceInstanceDetailModal`, `PluginBrandMark` load failure & prop-change recovery without inline SVG/HTML, and same-`plugin_id` installed icon A vs upgraded catalog icon B isolation).
  - `pnpm --filter web typecheck`: **PASS** (0 errors).
  - `pnpm --filter web lint`: **PASS** (0 errors; `check-tw-tokens`, `check-filter-ownership`, `check-page-shell`, `check-async-state-antipatterns`, `check-no-legacy-pagination` all passed).
  - `pnpm --filter web lint:css-tokens`: **PASS**.
  - `pnpm --filter web build`: **PASS** (42.03s; `rg -n "/plugin-icons/" apps/web/dist/` returned 0 matches; all 7 W1b assets bundled cleanly).

- **Live Verification** (disposable PostgreSQL `yoao_pr_u2b_live_test` at Alembic head `0003`, isolated `YOAO_DATA_DIR`/`YOAO_CACHE_DIR`/`PLUGIN_CATALOG_CACHE_DIR`/`PLUGIN_DEPLOY_OPERATIONS_DIR`, real Uvicorn `:18221` + production `vite preview` `:15121`, fresh named `agent-browser` sessions `pr-u2b-live-verify` / `pr-u2b-live-pm` / `pr-u2b-live-member`, 0 browser console/page/404/CSP errors):
  - **Cold-cache first open (`super_admin`)**: `/plugins` rendered 25 catalog cards with `legacyRefs=0`, W1b notification drivers loaded from Vite-bundled assets, and unsynced official plugins fell back cleanly to category icons.
  - **Real official GitHub sync (`super_admin`)**: Clicked「更新」→ synced `YOAO-Labs/YOAO-Plugins@6518cd8` (13 plugins added) → verified all 13 official icons hosted under `/api/v1/plugins/icons/<sha256>.<ext>` with `HTTP 200`, `Cache-Control: public, max-age=31536000, immutable`, `X-Content-Type-Options: nosniff`, `Content-Security-Policy: default-src 'none'; sandbox`; opened `RapidOCR` detail drawer verifying `lg` `PluginBrandMark` header and dark theme rendering.
  - **Real release install + pure-package install + catalog upgrade isolation**:
    - Prepared `RapidOCR` `uv_venv` installation from real downloaded `uv-2026.12.24/rapidocr-0.1.0-linux-amd64-cpu.zip` with artifact icon A (`fc20aa4f...png`).
    - Uploaded & installed pure-package format adapter `acme-pure-pkg` (no catalog card) with manifest icon `019e7f39...svg`.
    - Saved personal theme `acme.theme.sunset` with hosted icon `e5417613...svg` into `employee` preferences.
    - Upgraded cached official catalog `rapidocr` entry to `0.2.0` with new icon B (`ac4a3ca2...svg`) and verified across all 3 roles after reload:
      - `super_admin`: `/plugins` catalog card displayed upgraded icon B (`ac4a3ca2...svg`), while `/plugins?tab=governance` kept installed `RapidOCR` on artifact icon A (`fc20aa4f...png`) and displayed pure-package `Acme Pure Package Format` (`019e7f39...svg`) plus all 11 built-in notification drivers (`0` errors).
      - `project_admin`: `/plugins?tab=instances` displayed installed `RapidOCR` on artifact icon A (`fc20aa4f...png`), pure-package `Acme Pure Package Format` (`019e7f39...svg`), and built-in org notification drivers (`hasUpgradedIconBInTable=false`, `legacyRefs=0`, `brokenImgs=[]`, `0` errors).
      - `employee`: `/plugins` scrolled all 29 images (`brokenImgs=[]`, `legacyRefs=0`), showing all 4 official theme hosted icons, personal theme `Sunset Personal Theme` (`e5417613...svg`), upgraded RapidOCR icon B (`ac4a3ca2...svg`), and W1b notification icons (`0` errors).
  - **Visual Design Gate (all 7 temporary screenshots inspected via `read_file`; flat surfaces, zero nested cards, clean light & dark contrast)**:
    - `pr-u2b-01-cold-cache-light.png`
    - `pr-u2b-02-synced-catalog-light.png`
    - `pr-u2b-03-synced-catalog-dark.png`
    - `pr-u2b-04-detail-drawer-light.png`
    - `pr-u2b-05-super-admin-instances-light.png`
    - `pr-u2b-06-project-admin-instances-light.png`
    - `pr-u2b-07-member-catalog-light.png`
  - **Environment retirement**: Closed all 3 `agent-browser` sessions, terminated Uvicorn & Vite preview daemons, dropped `yoao_pr_u2b_live_test` (verified 0 `yoao_pr_u2b*` DBs remain), removed temporary runtime/cache/SDK download directories.

- **Comparison (`对照`, 112-core Linux host, load avg ~5.36, 3 warmups + 20 timed HTTP calls each, 0 errors, full JSON/body readback verified)**:
  - `GET /api/v1/plugins/catalog` (13 real synced official plugins from `YOAO-Plugins@6518cd8`): **242,415 B** vs same-13 inline Base64 baseline **379,339 B** (**-136,924 B / -36.1%**, zero `icon_data_url`/`data:image/`), median **8.623 ms**, P95 **8.989 ms** (range 8.187–9.311 ms).
  - `GET /api/v1/plugins/custom-catalog` (3 custom entries): **3,489 B** vs same-3 inline Base64 baseline **19,224 B** (**-15,735 B / -81.9%**, zero `icon_data_url`/`data:image/`), median **5.842 ms**, P95 **8.835 ms** (range 5.272–8.947 ms).
  - `GET /api/v1/plugins/catalog-status` (separate baseline, never inlined): **12,800 B**, median **17.166 ms**, P95 **23.120 ms** (range 13.344–28.414 ms).
  - Single hosted icon read (`GET /api/v1/plugins/icons/fc20aa4f...png`, 4,558 B PNG):
    - Direct API (`:18221`): median **2.992 ms**, P95 **3.284 ms** (range 2.814–3.539 ms; gate `<= 20 ms`: **PASS**).
    - Via production Vite preview proxy (`:15121`): median **3.804 ms**, P95 **4.163 ms** (range 3.466–6.096 ms; gate `<= 20 ms`: **PASS**).
  - Limiter note: Local loopback HTTP calls are dominated by single-worker Uvicorn/Python JSON serialization & SQLAlchemy query round-trip on loopback; payload reduction matches exact Base64 icon removal arithmetic.

### PR-U3 — 以实际执行能力约束 `ui_modes[]`

- **W5 Gate Note**: Maintainer explicitly approved relaxing PR-U3's W5 joint-acceptance gate (W5 remains unpassed and remains the gate for PR-U5; `Plugin-SDK` and `YOAO-Plugins` artifacts containing PR-U3 changes will be re-verified in the full W5 release acceptance matrix).
- **Cross-repo commits** (local commits; unpushed pending maintainer push):
  - Main repo (`dev`):
    - `9b0fd9887` `feat(inference): constrain ui_modes by execution capability and icon ownership`
    - `ba933bd54` `feat(web,api): sync ui_modes OpenAPI types, host icons, and monochrome SVG checks`
    - `CHANGELOG.md`, plan checkboxes, and this ledger committed on `dev` on top of `ba933bd54`.
  - `third-party/Plugin-SDK` (`main`):
    - `98a4a2a` `feat(inference): add strict ui_modes v1 models and validator`
    - `cb02e17` `test(inference): verify ui_modes schema parity with platform contract`
  - `third-party/YOAO-Plugins` (`main`):
    - `fdbb1c4` `feat(sam3): expose canonical sam3-box-polygon preset in setup ui_modes`
  - `third-party/YOAO-Docs` (`main`):
    - `20c6d14` `docs(inference): document ui_modes capability constraints and icon ownership`

- **Unit & Contract Checks**:
  - Shared contract, OpenAPI snapshot, and Python SDK (`packages/python-sdk`):
    - `pnpm openapi:export`, `pnpm openapi:check` (**PASS**), `pnpm codegen`, `scripts/generate_operation_catalog.py`.
    - `packages/python-sdk/.venv/bin/python -m pytest -q tests/contracts/inference_contract/test_ui_modes.py tests/test_openapi_contract.py tests/test_project_ml.py`: **90 passed in 2.09s** (including exact parity against `apps/web/src/components/ui/WorkbenchToolIcon.tsx::WORKBENCH_TOOL_ICON_IDS` and OpenAPI schema round-trip).
  - Inference & API unit suites (`apps/api/.venv/bin/pytest`):
    - `apps/inference/tests/` + `apps/api/tests/test_ml_backend_ui_modes.py` + `apps/api/tests/test_plugin_icon_contract_and_store.py`: **351 passed, 1 skipped** in 3.17s; post-format re-run of `test_ml_backend_ui_modes.py` + `test_plugin_icon_contract_and_store.py`: **63 passed, 1 skipped** (1 DB-gated icon test skipped when `TEST_DATABASE_URL` is unset).
    - Covered: >16 array rejection, duplicate `id`, unknown `model_id`, non-`interactive_seg` / `is_interactive=false`, `ocr-e2e` and `text`-supporting video tracker rejections, missing prompt inputs (`point_prompt`, `bbox_prompt`, `scribble_prompt`+`mask_prompt`+`mask`), invalid geometry, read-only / out-of-range / forbidden `default_params` overrides (variants, `score_threshold` on `exemplar`, credentials, session keys), unauthorized `host` icon ID, direct-instance / non-owned / multi-color / inherited-black+color / invisible-none `plugin_svg` rejections, single-source normalization parity across `/setup`, `/capabilities`, `/capabilities/refresh`, and health snapshots, and pool capability fingerprint invariance when adding/mutating `ui_modes[]`.
  - Sibling repos:
    - `Plugin-SDK`: `test_manifest_parity.py` + `test_ui_modes.py` (**53 passed in 0.26s**, exact JSON Schema parity with `yoao_inference_contract.ui_modes`), core `test_sdk.py` (**71 passed** combined), JS `node --test packages/js/test/sdk.test.mjs` (**7 passed**), dependency-free base import verified (no platform contract dependency required).
    - `YOAO-Plugins`: SAM3 `test_setup_protocol_v2_models.py` + `test_interactive_schema.py` (**27 passed**; **31 passed** with `test_setup_variants.py` when `torch` pre-imported); `scripts/validate-catalog.py --check` (**13/13 OK**).
    - `YOAO-Docs`: `check-doc-snippets.mjs` (1/1 OK), `check-doc-frontmatter.mjs` (269 files OK), `check-doc-freshness.mjs` (269 files OK), `check-doc-readability.mjs --strict` (270 files OK), `check-dead-links.mjs` (0 dead links in edited files).
  - Web checks:
    - `pnpm --filter web typecheck` (**PASS**, 0 errors), `pnpm --filter web lint` (**PASS**, 0 errors), targeted Vitest (`useMLCapabilities.test.ts`, `interactiveParams.test.ts`, `InteractiveToolBar.test.tsx`): **3 files / 23 tests passed**.
  - Hygiene: `ruff==0.15.22 check` & `format --check` (**PASS** across main and sibling Python files), `scripts/checks/check_comments.py --base 45c84bba9` (**0 new explanatory comments**), all pre-commit hooks passed.

- **Live Verification** (100% isolated disposable containers: `postgres:16-alpine` migrated to Alembic head `0004` with function-only Inference DB roles + `minio` with versioned `accepted-inputs` & `import` buckets + `redis:7-alpine`, real `yoao_inference.PipelineHttpServer` with `YOAO_INFERENCE_KEY_FILE` Fernet decryption, real Uvicorn FastAPI API, real SAM3 `sam3/main.py::setup()` payload augmented with invalid `sam3-missing-model` and `sam3-tracker-text-invalid` modes, real `yoao.Client` SDK):
  - `POST /api/v1/projects/{project_id}/ml-backends/{backend_id}/health` returned `200 OK` and persisted normalized `health_meta.capabilities` in PostgreSQL.
  - `GET /setup`, `GET /capabilities`, `POST /capabilities/refresh`, persisted `health_meta.capabilities`, and live `yoao.Client` (`setup`, `capabilities`, `refresh_capabilities`) returned identical `ui_modes` (`['sam3-box-polygon']`) and identical structured `warnings` (`('ui_modes.model_id', 'sam3-missing-model')`, `('ui_modes.prompt_family', 'text')`).
  - `GET /setup` preserved original `params` schema, model-level `x-ui-placement`/`x-ui-widget` hints on `simplify_tolerance`, `video_model_version`, and `labels`.
  - Uploaded a real PNG image via `POST /api/v1/files/upload-init` → `PUT` → `POST /api/v1/files/upload-complete/{task_id}`, built an interactive request from the returned `sam3-box-polygon` mode, and issued `POST /api/v1/projects/{project_id}/ml-backends/{backend_id}/interactive-annotating`: returned `200 OK` (`output_geometry="polygon"`, `routing.model_id="sam3-interactive-seg"`, 1 `polygonlabels` candidate, score `0.96`), and live SAM3 `/predict` received exact `context` (`type="interactive_box"`, `model_id="sam3-interactive-seg"`, `simplify_tolerance=1.5`, `output_geometry="polygon"`).
  - Installed plugin backend with owned monochrome SAM3 `icon.svg` resolved `icon.kind="plugin_svg"` to `/api/v1/plugins/icons/153e85c60896c1961452eacbb585a4b981ffa9d275db5326aa5c6da540c7ac60.svg` across `/setup` and `/capabilities`, and `GET` returned `200 OK` with `Cache-Control: public, max-age=31536000, immutable`, `X-Content-Type-Options: nosniff`, and `Content-Security-Policy: default-src 'none'; sandbox`.
  - **Environment retirement**: Removed disposable `postgres`, `minio`, and `redis` containers and temp directories; verified `docker ps -a --filter name=yoao-pr-u3` returned 0 containers.

- **Comparison (`对照`)**:
  - Environment: Apple Silicon macOS (14 CPUs, load avg `3.90 3.98 3.68`), Python 3.12.12 (`apps/api/.venv/bin/python`), fixed real `sam3/main.py::setup()` capabilities (5 models), 0 modes vs 16 valid distinct modes, 50 warmup iterations + 7 interleaved A/B rounds × 1,000 normalizations per round (112,000 validated mode entries verified, 0 errors).
  - `extract_capabilities`:
    - 0 modes: median **0.0189 ms/call** (range 0.0186–0.0193 ms)
    - 16 valid modes: median **0.2797 ms/call** (range 0.2744–0.2891 ms)
    - Per-call delta: median **+0.2604 ms**, mean **+0.2616 ms** (range 0.2555–0.2704 ms; gate `<= 1.0 ms`: **PASS**).
  - `normalize_setup_response`:
    - 0 modes: median **0.0194 ms/call** (range 0.0190–0.0207 ms)
    - 16 valid modes: median **0.2770 ms/call** (range 0.2738–0.2869 ms)
    - Per-call delta: median **+0.2572 ms**, mean **+0.2583 ms** (range 0.2543–0.2669 ms; gate `<= 1.0 ms`: **PASS**).
  - Limiter note (separate `cProfile` run): single-core Python CPU bound on Pydantic `InferenceUiModeV1.model_validate` (`32,000` calls per 1,000 runs) and `_has_control_chars` character scanning; spread across rounds (`0.015 ms`) is ~17× smaller than the measured delta and ~66× smaller than the 1.0 ms gate.

### PR-U4 — 预设选择、路由绑定与会话失效

- **Cross-repo commits** (local commits; unpushed pending maintainer push):
  - Main repo (`dev`):
    - `cf9583bcd` `feat(workbench): add interactive preset domain, strict model binding, session invalidation, and mask icon`
    - `2e199f44b` `feat(workbench): wire interactive presets into ToolDock, InteractiveToolBar, hotkeys, and shell`
    - `c920e0728` `refactor(workbench): simplify preset invalidation, DockItem union, and async selection refs`
    - Docs, `CHANGELOG.md`, plan checkboxes, and this ledger committed on `dev` on top of `c920e0728`.
  - `third-party/YOAO-Docs` (`main`):
    - `6d55b95` `docs(workbench): document interactive preset selection, binding, and session isolation` (`user-guide/workbench/sam-tool.md`, `plugins/protocols/inference-v2.md`; `check-doc-snippets`, `check-doc-frontmatter` 269/269, `check-doc-freshness` 269/269, `check-doc-readability --strict` 270/270, `check-dead-links` 0/306, `generate-hotkeys --check` 136/136 all PASS).
- **Scope verification**: Zero edits to canvas pointer loops (`ImageStage*`, `VideoKonvaStage*`, `stage/tools/*`), zero new top-level `ToolId`s, zero new `keydown` listeners, zero public API / OpenAPI / preference schema changes.

- **Unit, Typecheck, Lint & Comment Audit**:
  - `pnpm --filter web exec vitest run src/pages/Workbench src/components/ui/InteractivePresetIcon.test.tsx`: **279 test files passed, 2,315 tests passed**.
    - Covered new/extended tests: `interactivePresets.test.ts` (13), `InteractivePresetIcon.test.tsx` (4), `useMLCapabilities.test.ts` (6), `useInteractiveAI.params.test.tsx` (4), `useWorkbenchInteractiveAi.presets.test.tsx` (5), `ToolDock.test.tsx` (4), `InteractiveToolBar.test.tsx` (9), `useWorkbenchHotkeys.test.ts` (16).
    - Verified: two backends with same-named model, two modes on same model differing only in params, late responses dropped via session generation + `cancel()`, re-selecting active mode, backend disablement & capability invalidation & project switch, video & refinement context changes (`scribble`, `mask_prompt`, `exemplar` output/geometry parity), 4-layer preference restoration, monochrome `plugin_svg` mask rendering + load-error fallback, and advisory `suggested_hotkey` conflict rules.
  - `pnpm --filter web typecheck`: **PASS** (0 errors).
  - `pnpm --filter web lint`: **PASS** (ESLint 0 errors/warnings; `check-tw-tokens`, `check-filter-ownership`, `check-page-shell`, `check-async-state-antipatterns` 0/199 violations, `check-no-legacy-pagination`).
  - `pnpm --filter web lint:css-tokens`: **PASS** (0 violations).
  - `pnpm --filter web build`: **PASS** (production bundle `apps/web/dist` built cleanly).
  - `uv run scripts/checks/check_comments.py --base 71ec87412`: **0 new explanatory comments**; `no-comments` (`comment-sicko`) audit completed and accepted refactors landed in `c920e0728`.

- **Live Verification** (100% isolated disposable stack: `postgres:16-alpine` migrated to Alembic head with function-only Inference & Assets Source DB roles, `redis:7-alpine`, MinIO with versioned `accepted-inputs`/`import` buckets, real `yoao_inference.PipelineHttpServer`, real `yoao_storage_gateway_runtime`, real FastAPI API, production `apps/web/dist` served via `vite preview`, two SAM3 v2.2 backends sharing `sam3-interactive-seg` where Backend A is project default with no `ui_modes` and Backend B declares `sam3-box-polygon`, `sam3-box-fine`, `sam3-scribble-mask`, `sam3-exemplar-mask`; fresh named `agent-browser` session `pr-u4-6a925a5b5639`):
  - **Image task flow**:
    - Opened `ToolDock` preset menu (`tool-dock-presets`), verified `笔迹精修` (`scribble`) hidden without a selected native Mask, tested `ArrowDown` + `Escape` focus restoration back to `tool-dock-presets`, and selected `框选分割` (`sam3-box-polygon`).
    - Dragged real box on canvas: verified real request URL `POST /api/v1/projects/{image_project_id}/ml-backends/{backend_b_id}/interactive-annotating` returned `200 OK` (Backend A received 0 requests); Backend B received `context.model_id="sam3-interactive-seg"`, `context.simplify_tolerance=1.5`, `context.output_geometry="polygon"`, `context.type="interactive_box"`.
    - Accepted candidate via real `Enter` + `class-picker-popover` UI, verified persisted `polygon` annotation (`car`) via `GET /api/v1/tasks/{image_task_id}/annotations` (count `1`), verified Undo (API count `0`), Redo (API count `1`), and full reload readback (API count `1`, UI `1 已确认`).
    - Verified 4-layer preference precedence & hotkey: saved Backend B user pref `simplify_tolerance=4.5`, activated `sam3-box-polygon` via advisory hotkey `Alt+Shift+Q` (`simplify_tolerance=1.5`), applied temp edit `3.2` (`恢复预设默认` shown), reset to `1.5`, and exited preset to restore user pref `4.5` untouched.
    - **Mid-flight same-model preset switch**: injected 1.8 s server delay on `simplify_tolerance=1.5`, dragged box in `sam3-box-polygon`, switched `interactive-preset-select` to `sam3-box-fine` (same backend/model/prompt/geometry, `simplify_tolerance=0.4`) while request #1 was in flight, waited 2.4 s past request #1 completion on Backend B, confirmed `候选 0 / 0` / `等待提示` (stale candidate dropped and un-acceptable); cleared delay and confirmed fresh drag in `sam3-box-fine` sent `simplify_tolerance=0.4`.
    - **Backend disablement + reload**: disabled Backend B on image project (`enabled=false`), reloaded Workbench, verified `tool-dock-presets` removed and normal `智能框` routed cleanly to Backend A (`simplify_tolerance=2`, `output_geometry="polygon"`, `200 OK`, `候选 1 / 1`).
  - **Video current-frame flow**:
    - Opened seeded `video-track` task (`smart-point.webm`, `1280×720`, `video.readyState=4`), verified `ToolDock` preset menu hides `笔迹精修` (`scribble`) and any `text` modes, selected `框选分割` (`sam3-box-polygon`).
    - Dragged real box on current video frame: verified real request URL `POST /api/v1/projects/{video_project_id}/ml-backends/{backend_b_id}/interactive-annotating-frame` returned `200 OK` (Backend A received 0 requests); Backend B received `context.model_id="sam3-interactive-seg"`, `context.simplify_tolerance=1.5`, `context.output_geometry="polygon"`, `context.type="interactive_box"`.
    - Accepted candidate via real UI, verified persisted `video_polygon` annotation (`car`) via API (`count=1`), Undo (`count=0`), Redo (`count=1`), and reload readback (`count=1`, UI `1 已确认`).
  - **Themes, compact layout, console & UI Design Gate**:
    - Inspected temporary screenshots across dark theme (settled preset menu + expanded `InteractiveToolBar`), light theme (expanded `InteractiveToolBar` + preset menu), compact viewport (`1100×720`), and dark video workbench: zero nested cards, zero redundant container borders/backgrounds/shadows, zero overflow/clipping, and **0 browser console / page errors** across all image and video flows.
  - **Environment retirement receipt**: Closed `agent-browser` session `pr-u4-6a925a5b5639`, stopped live stack daemon, removed disposable `yoao-pr-u4-pg` / `yoao-pr-u4-redis` / `yoao-pr-u4-minio` containers, temp runtime directories, and `pr_u4_live_state.json`; verified `docker ps -a --filter name=yoao-pr-u4` and all 6 isolated ports (`15174, 18004, 18768, 18769, 19101, 19102`) empty.

- **Comparison (`对照`)**:
  - Environment: Apple Silicon macOS (14 CPUs; load avg before `2.54 2.27 2.34`, after `2.36 2.30 2.34`), production `apps/web/dist` (`vite preview`), fixed 60 Hz headless Chrome (`idle 3s` baseline: `180` frames, `p50=16.7 ms`, `p95=16.7 ms`, `p99=16.8 ms`, `max=16.8 ms`), same image task, same Backend B (`sam3-interactive-seg`, `output_geometry="polygon"`), collapsed `InteractiveToolBar` capsule.
  - Protocol: 1 warmup pair (discarded) + 6 counterbalanced interleaved pairs (`ABBA`, 12 timed drags × 3.0 s continuous CDP mouse moves, `180` real `pointermove` + `180` `mousemove` events captured on Konva canvas per run, 12/12 real `interactive_box` requests verified on Backend B with `simplify_tolerance=4.5` normal vs `1.5` preset, 0 browser errors).
  - Results:
    - Normal `smart-box` (6 runs): `rAF P95` median **16.7 ms** (range `16.7–16.8 ms`; `mean` `16.665–16.756 ms`, `185–186` frames/run, `180` `pointermove`/run).
    - Preset `sam3-box-polygon` (6 runs): `rAF P95` median **16.7 ms** (range `16.7–16.8 ms`; `mean` `16.666–16.757 ms`, `184–186` frames/run, `180` `pointermove`/run).
    - Paired delta (`preset P95 − normal P95`): median **0.0 ms** (pairs: `[+0.1, 0.0, 0.0, 0.0, 0.0, 0.0] ms`).
    - Gates: Preset P95 `16.7 ms <= 16.7 ms` (**PASS**); degradation `0.0 ms <= 1.5 ms` (**PASS**).
  - Limiter note: No measurable difference; both sides sit on Chromium's fixed 60 Hz display vsync floor (`16.667 ms`, quantized to `0.1 ms` timer resolution, explaining the `16.7–16.8 ms` jitter matching the idle 3 s baseline) because PR-U4 does not touch the canvas pointer loop.

### PR-U5 — 只读面板声明与任务级 RPC

- **Cross-repo commits** (local commits; unpushed pending maintainer push):
  - Main repo (`dev` on top of `53096ac9c`): consolidated all portable contracts under `packages/python-sdk/contracts/{task,lifecycle,plugin,inference,training,protocol_v2}` with unified `yoao.contracts.*` import namespace (`src/yoao/__init__.py` PEP 562 lazy loader + in-tree contracts finder; removed legacy scattered `yoao_*_contract`/`training_contract` top-level packages); first-class platform plugin contract `yoao.contracts.plugin` (`manifest.py`, `assets.py`, `ui/{manifest,nodes,actions,view,rpc,compatibility,proposals}.py`, `schemas/plugin_ui_{manifest,view}.schema.json`) with one-way `yoao.contracts.inference -> yoao.contracts.plugin` dependency, `yoao.contracts.protocol_v2.routing_runtime` (`begin_plugin_rpc_request`), Inference `owner_transport.py` / `backend_transport.py` / `backend_control_manager.py` / `pipeline_server.py` / pooled verified Postgres helpers, API `schemas/plugin_ui.py` / `api/v1/plugin_ui_rpc.py` / `services/plugin_rpc_proxy.py` / `plugin_url_inspector.py` / `plugin_update_service.py` / `admin_plugin_deployments.py` / `upload_body_limits.py` / pure-ASGI `RequestIDMiddleware` & `AuditMiddleware`, OpenAPI snapshot & SDK catalog, Web generated types & `InferenceUpdateSection.tsx` (`UiApprovalDiffDetails`), `CHANGELOG.md`, plan checkboxes, and this ledger.
  - `third-party/Plugin-SDK` (`main` `114976a`): Python `ui_view.py` / `inference/ui_view.py` / `manifest.py` / `plugin_service.py` (`register_plugin_rpc_handlers` + pure-ASGI `_PluginAdmissionMiddleware`), JS `packages/js/src/ui-view.mjs` / `manifest.mjs` / `index.mjs` / `index.d.ts`, and `yoao.contracts.*` import migration.
  - `third-party/YOAO-Plugins` (`main` `3dae343`): rule-based QC sample plugin `examples/attribute-qc-inspector/` (`manifest.json`, `main.py`, `tests/test_qc_inspector.py`) and `yoao.contracts.*` import migration across official plugins.
  - `third-party/YOAO-Docs` (`main` `1636c2a`): `plugins/protocols/extension-manifest.md`, `api/guides/ml-backend.md`, `plugins/sdk/python.md`, `plugins/sdk/javascript.md`, `plugins/manage/inference-install.md`, and `yoao.contracts.*` path updates across `dev/concepts/*` & protocol docs.

- **Unit, Contract & Static Checks**:
  - Shared contract, wheel packaging, OpenAPI snapshot & Python SDK (`packages/python-sdk/.venv/bin/python -m pytest -q tests/contracts/ tests/test_openapi_contract.py tests/test_web_contract.py tests/test_plugin_docker.py tests/test_plugin_uv.py`): **613 passed in 7.61s** (covering all 6 unified `yoao.contracts.{task,lifecycle,plugin,inference,training,protocol_v2}` suites, reverse-dependency AST + isolated `-I` import boundary guard in `test_package_boundary.py`, zero-heavy-dep task import guard, `plugin_ui` schema/compatibility/diff/view bounds, `backend_control` `plugin_ui_rpc` read-only validation, and `BackendRoutingController.begin_plugin_rpc_request` auth/phase/drain tracking); `uv build --no-sources` wheel + sdist verified outside checkout (`top_level = ['yoao']`, all `.schema.json` bundled under `yoao/contracts/plugin/schemas/` and `yoao/contracts/inference/`, isolated task import loads 0 heavy deps); `pnpm openapi:check`: **PASS** (`✓ openapi snapshot 与当前路由一致`).
  - API & Inference unit suites (`apps/inference/tests/`, `apps/api/tests/test_plugin_ui_rpc_and_upgrades.py`, `test_request_metrics.py`, `test_plugin_updates.py -k "not postgres"`, `test_plugin_icon_contract_and_store.py -k "not postgres"`): **401 passed, 1 skipped** (including all 7 upgrade matrix scenarios: no-UI legacy, first panel approval gating, copy-only compatible auto-update, expanded context/input reconfirmation, liveness-OK + invalid synthetic UI trial rejection, cutover superseded carry-over, and `rollback_failed_halted` traffic halt; plus 403/404/409/413/422/502/504 status codes, API key scope checks, direct-mode exclusion, nested write/proposal rejection, and in-flight disablement discard).
  - Sibling SDK & sample plugin tests:
    - `Plugin-SDK` Python (`tests/inference_authoring/`, `tests/inference_runtime/`, `tests/test_sdk.py`) + `YOAO-Plugins` (`examples/attribute-qc-inspector/tests/test_qc_inspector.py`): **388 passed in 7.67s**.
    - `Plugin-SDK` JS (`node --test third-party/Plugin-SDK/packages/js/test/sdk.test.mjs`): **11 passed**.
    - Cross-language parity verified: Python and JS builders emit byte-equivalent `yoao-ui-view/v1` JSON validated by the real gateway contract, rejecting unknown nodes, depth > 4, count > 200, undeclared actions, and proposal instructions with field error paths.
  - Web checks (`apps/web`):
    - `pnpm --filter web exec vitest run src/pages/PluginMarket/`: **22 test files / 209 tests passed** (including `InferenceUpdateSection.uiDiff.test.tsx` and `InferenceUpdateSection.test.tsx`).
    - `pnpm --filter web typecheck`: **PASS**; `pnpm --filter web lint`: **PASS** (0 errors; all token/shell/filter/async-state/pagination checks passed); `pnpm --filter web lint:css-tokens`: **PASS**.
    - Design gate inspected on `InferenceUpdateSection.tsx` (`UiApprovalDiffDetails`): flat section (`border-t border-border pt-3`), zero nested cards, semantic tokens only.
  - Hygiene: `uvx ruff==0.15.22 check` **PASS** across all modified/new Python files in main repo, `Plugin-SDK`, and `YOAO-Plugins`.
  - Unrelated repo note (out of scope): `third-party/YOAO-Plugins` `plugins/inference/grounded-sam2` submodule is uninitialized in this workspace checkout and untouched.

- **Live Verification** (100% isolated disposable stack: `postgres:16-alpine` container `yoao-pr-u5-pg` migrated to Alembic head with function-only module-owner & Inference DB grants, credential-free API process without `YOAO_INFERENCE_KEY_FILE`, independent `yoao_inference` `PipelineHttpServer` holding `YOAO_INFERENCE_KEY_FILE` Fernet key, and real `YOAO-Plugins/examples/attribute-qc-inspector` plugin instance; all 18 checks passed):
  - **Discovery**: `GET /api/v1/projects/{project_a}/plugin-ui/panels` returned 1 `inspect` panel with revision and contexts (zero `url`/`auth_token`/internal secrets); `project_b` (not enabled) returned 0 panels.
  - **Authorized task & isolation**: visible task in `project_a` returned `200 OK` (`2` annotations checked, `1` missing required attribute, server-derived `context="annotate:image"`); invisible/unassigned same-project task returned `404`; non-member other-project task returned `404`; review-stage task returned `200 OK` with server-derived `context="review:image"`.
  - **Contract & failure bounds**: stale `installation_revision` → `409`; undeclared/invalid `input` property → `422`; oversized >256 KiB payload → `413`; upstream slow handler exceeding timeout → `504`, while plugin `/v1/yoao-routing/status` reported `active_requests == 1` during in-flight execution (proving timeout does not falsely claim upstream stopped) and `active_requests == 0` after completion/drain; disabled installation → `409`.
  - **Candidate synthetic UI trial**: executed via Inference without granting project routing or reading real user tasks → **PASS** (`plugin_duration_ms=0.697`).
  - **Credential isolation, zero writes & audit**: plugin received strictly its own instance bearer token (zero user JWT; direct call with user JWT rejected with `403`), task annotations row count remained unchanged (`3` before and after; 0 writes), and `audit_logs` persisted `107` `plugin_ui.rpc` rows with zero secrets.
  - **Environment retirement**: stopped API, Inference, and sample plugin subprocesses, removed disposable Postgres container `yoao-pr-u5-pg` and temporary runtime directories; verified `docker ps -a --filter name=yoao-pr-u5` returned 0 containers.

- **Comparison (`对照`, 100-sample read-only RPC benchmark)**:
  - Environment: Linux x86_64, real credential-free API + real independent `yoao_inference` (`PipelineHttpServer` with `uvloop` + HTTP/1.1 keep-alive + `TCP_NODELAY`) + real `attribute-qc-inspector` plugin over loopback, fixed authorized task (`3` annotations, same payload & keep-alive connection), 10 warmup calls + **100 timed samples** (0 errors, 100/100 valid `yoao-ui-view/v1` responses verified).
  - Measured distributions (post `yoao.contracts.*` namespace unification):
    - End-to-end (`e2e`): **P50 12.226 ms**, **P95 15.609 ms**
    - API auth & context (`api_auth`): **P50 2.317 ms**, **P95 2.894 ms**
    - Inference outbound (`inference`): **P50 4.864 ms**, **P95 6.680 ms**
    - Plugin handler (`plugin`): **P50 0.442 ms**, **P95 0.748 ms**
    - **Platform overhead (`e2e − plugin`, per-request paired)**: **P50 11.762 ms**, **P95 14.835 ms** (gate `<= 15.0 ms`: **PASS**).
  - Limiter note: Overhead is dominated by single-worker Python HTTP/ASGI serialization across two loopback hops (API → Inference → Plugin) plus verified PostgreSQL pre/post authorization queries; moving read-only `plugin_ui_rpc` to `purpose="backend_read"` (with instance bearer auth + `BackendRoutingController.begin_plugin_rpc_request` drain/active-request tracking), per-loop verified `asyncpg.Pool`, pure-ASGI API/plugin middlewares, and batched async OK audit reduced overhead from ~1,000 ms to 14.963 ms P95 while preserving every security boundary.

### PR-U6a — 布局协议升级与只读质检面板

- **Scope & artifacts synced**:
  - Main repo (`dev` on top of `01ebab7dd`): backend workspace schema v8 → v9 (`apps/api/app/modules/identity/workbench_workspace.py`, `apps/api/app/services/plugin_rpc_proxy.py` video track keyframe frame-index extraction), OpenAPI snapshot (`apps/api/openapi.snapshot.json`), Web generated types (`apps/web/src/api/generated/types.gen.ts`), Python SDK operation catalog (`packages/python-sdk/src/yoao/_operation_catalog.generated.json`); Web layout engine & registry (`workbenchLayoutSnapshot.ts`, `workbenchLayoutPresets.ts`, `workbenchPanelRegistry.tsx`, `workbenchLayoutExecutor.ts`, `WorkbenchDockWorkspace.tsx`, `useWorkbenchWorkspaceUi.ts`), read-only plugin API & bridge (`apps/web/src/api/pluginUi.ts`, `useWorkbenchPluginBridge.ts`, `useVideoToolCommands.ts`), declarative renderer & host panel (`DeclarativePluginView.tsx`, `PluginInspectorHostPanel.tsx`), Workbench shell & Topbar wiring (`Topbar.tsx`, `WorkbenchLayout.tsx`, `buildWorkbenchLayoutProps.tsx`, `useWorkbenchShellModel.tsx`); `CHANGELOG.md`, plan checkboxes, and this ledger.
  - `third-party/YOAO-Docs` (on top of `1636c2a`): `dev/concepts/workbench-shell.md` and `user-guide/workbench/index.md`.

- **Unit, Contract & Static Checks**:
  - OpenAPI & Python SDK contract: `pnpm openapi:export && pnpm openapi:check && pnpm codegen` + `packages/python-sdk/scripts/generate_operation_catalog.py` + `packages/python-sdk/.venv/bin/python -m pytest -q packages/python-sdk/tests/test_openapi_contract.py` (**15 passed**).
  - Backend workspace preferences & plugin UI RPC: `apps/api/.venv/bin/python -m pytest -q apps/api/tests/test_workbench_workspace_preferences.py apps/api/tests/test_plugin_ui_rpc_and_upgrades.py` (**10 passed**, covering v9 13-panel / 12-returns / 13-group / floating `plugin-panel` validation, strict legacy v1–v8 rejection of `plugin-panel` and v9 limits, `schemaVersion: 10` rejection, v8 → v9 live & preset upgrade, `409 layout_schema_downgrade`, opaque v10 preset preservation, and `409 named_presets_conflict`).
  - Web Workbench unit suite: `pnpm --filter web exec vitest run src/pages/Workbench/` (**282 test files / 2,330 tests passed**, including `workbenchLayoutSnapshot.test.ts`, `workbenchLayoutPresets.test.ts`, `workbenchPanelRegistry.test.tsx`, `DeclarativePluginView.test.tsx`, `PluginInspectorHostPanel.test.tsx`, and `useWorkbenchPluginBridge.test.tsx`).
  - Typecheck, lint, tokens & production build: `pnpm --filter web typecheck` (**PASS**), `pnpm --filter web lint` (**PASS**), `pnpm --filter web lint:css-tokens` (**PASS**), `pnpm --filter web build` (`tsc -b && vite build`, **PASS**).

- **Live Verification (`agent-browser` session `pr-u6a-final`)**:
  - Isolated disposable stack: `postgres:16-alpine` (`yoao-pr-u6a-pg-39242af8`, Alembic head + function-only module-owner & Inference DB grants), `minio/minio:latest` (`yoao-pr-u6a-minio-39242af8`, real uploaded immutable image PNG & video MP4 originals + materialized video metadata derivative), `redis:7-alpine` (`yoao-pr-u6a-redis-39242af8`), credential-free FastAPI API, independent `yoao_inference` `PipelineHttpServer`, **two** real `YOAO-Plugins/examples/attribute-qc-inspector` plugin instances sharing `panel_id="inspect"` (`主质检组` and `复核质检组`), and production `apps/web/dist` served on same-origin reverse proxy.
  - **Legacy v8 migration, zero-RPC-when-closed & multi-installation switching**: seeded user with legacy `schemaVersion: 8` live `annotate:image` snapshot (12 panels including `track-workbench`, without `plugin-panel`) and `schemaVersion: 8` named preset (`旧版v8预设`). Opened Project A image task: verified **0 RPC calls** before clicking Topbar `插件面板`; clicking `插件面板` docked right and loaded real QC view; switching `plugin-panel-selector` between the two installations sharing `panel_id="inspect"` isolated views and requests (`[复核质检组]` ↔ `[主质检组]`).
  - **Read-only actions, float/redock, named preset & API readback**: clicked table `定位` (`focus_annotation`, annotation focused while `撤销 (Ctrl+Z)` remained disabled); submitted `SchemaForm` `filter_issues` (`200 OK`); floated (`悬浮显示插件面板`) and redocked (`重新停靠插件面板`); saved named preset `质检停靠布局`; reloaded page (docked `plugin-panel` restored cleanly); independently read back `GET /api/v1/auth/me/preferences` confirming `contexts["annotate:image"].schemaVersion == 9` (`13` panels, `plugin-panel` present) and `namedPresets` preserved both `旧版v8预设` (v8) and `质检停靠布局` (v9, `13` panels).
  - **Video task `seek_frame` & Review mode**: opened real 30-frame MP4 video task (`annotate:video`), opened `插件面板`, clicked `跳至第 12 帧` (`seek_frame`), confirmed video frame advanced to `12 / 29` (`源帧 F12`) with zero action error and `撤销 (Ctrl+Z)` still disabled; opened `review:image` task and confirmed read-only QC panel rendered `[复核质检组] 上下文 review:image · 共 1 条标注`.
  - **No-plugin project, disabled plugin & safety invariants**: switched to Project B (no plugins) → Topbar `插件面板` button and host panel both hidden, v9 snapshot and both named presets untouched; returned to Project A → `plugin-panel` auto-restored; disabled both plugins on Project A and reloaded → Topbar button and panel hidden, presets untouched; proxy log verified **0 annotation write requests** (`POST/PUT/PATCH/DELETE` to `/annotations`), and browser reported **0 uncaught page errors**.
  - **Visual Design Gate**: inspected 5 temporary screenshots (light image panel, light floating panel, dark image panel, dark compact `1120×720` viewport, light video frame-12 panel); tightened `MetricRowView` to balanced `grid-cols-2` and `TableView` cell padding (`pr-3`), confirming flat sections, hairline dividers, semantic tokens, zero nested cards, and clean workbench density.
  - **Environment retirement receipt**: closed `agent-browser` session `pr-u6a-final`, stopped stack daemon and subprocesses, removed disposable containers (`yoao-pr-u6a-pg-39242af8`, `yoao-pr-u6a-minio-39242af8`, `yoao-pr-u6a-redis-39242af8`) and temp runtime dir; verified `docker ps -a --filter name=yoao-pr-u6a-` returned 0 containers.

- **Comparison (`对照`, production `apps/web/dist` in headless Chromium `1440×900`, 60 Hz)**:
  - **200 rendered nodes first mount** (real 200-node `yoao-ui-view/v1` payload across all 8 closed node types returned through API + Inference + plugin; 2 warmups discarded + **10 fresh cold mounts** from unmounted panel state; verified `[data-plugin-node]` count `== 200` on every sample):
    - DOM commit (`Response.json` resolved → 200 nodes mounted): median **18.3 ms**, P95 **22.7 ms**, max **22.7 ms** (min `17.9 ms`).
    - Commit + next `requestAnimationFrame` paint: median **31.4 ms**, P95 **34.9 ms**, max **34.9 ms** (min `30.4 ms`).
    - Gate (`<= 50 ms`): **PASS**.
  - **Canvas pan/zoom P95 frame interval** (same loaded `img_a.png` Konva canvas, interleaved A/B across 3 rounds × 3.0 s closed vs 3.0 s open with active QC panel; 180 frames, 135 pan moves, 45 wheel zooms, and 6 distinct zoom levels verified per segment; **540 frames closed + 540 frames open**):
    - Closed panel (`540` frames): median **16.7 ms**, P95 **16.8 ms**, P99 **16.8 ms**, max **16.8 ms**.
    - Open plugin panel (`540` frames): median **16.7 ms**, P95 **16.7 ms**, P99 **16.8 ms**, max **16.8 ms**.
    - Delta P95 (`open − closed`): **-0.1 ms** (gate `<= 1.5 ms`: **PASS**; both arms sit on Chromium's 60 Hz vsync floor because the read-only plugin bridge does not subscribe to canvas pointer streams).

### PR-U6b — 提案确认、并发写入与撤销

- **Cross-repo scope & artifacts synced**:
  - Main repo (`dev` on top of `856ff5254`): shared `ProposalBundleV1` contract & schemas under `packages/python-sdk/contracts/plugin/ui/{proposals,rpc,manifest,compatibility}.py` and `schemas/plugin_ui_{manifest,view,proposal}.schema.json`; Inference `backend_control_manager.py` proposal method routing (`read_only=False, output_kind="proposal_bundle"`, review & trial blocked); API `services/plugin_proposal_service.py`, `api/v1/plugin_ui_rpc.py` (`POST /projects/{project_id}/plugins/{installation_id}/proposals/{method}`), `api/v1/tasks/plugin_proposals.py` (`POST /tasks/{task_id}/plugin-proposals/commit`), `services/plugin_rpc_proxy.py` (discovery `proposal_methods`), `services/audit.py` (`plugin_ui.proposal_request`, `plugin_ui.proposal_commit`), `middleware/upload_body_limits.py` (256 KiB cap), `api-coverage.toml`, OpenAPI snapshot, Web generated types & Python SDK operation catalog; Web `api/pluginUi.ts`, `api/adminPluginDeployments.ts`, `pages/PluginMarket/InferenceUpdateSection.tsx`, `pages/Workbench/state/useWorkbenchPluginBridge.ts`, `pages/Workbench/shell/PluginInspectorHostPanel.tsx`, `pages/Workbench/state/shell/useWorkbenchHistoryAndAttributes.ts` (version-checked `If-Match` Undo/Redo), `pages/Workbench/state/useWorkbenchShellModel.tsx`, and `pages/Workbench/state/shell/buildWorkbenchLayoutProps.tsx`; `CHANGELOG.md`, plan checkboxes, and this ledger.
  - `third-party/Plugin-SDK` (`main` `94f83c8`): separate Python (`yoao_plugin_sdk/proposals.py`, `register_plugin_rpc_handlers(..., proposal_handlers=...)` enforcing disjoint read-only view vs proposal validation) and JS (`packages/js/src/proposals.mjs`, `index.mjs`, `index.d.ts`, `test/sdk.test.mjs`) builders with verified byte-equivalent JSON parity.
  - `third-party/YOAO-Plugins` (`main` `e04bc28`): upgraded `examples/attribute-qc-inspector` to `1.1.0` with `proposal_methods` (`propose_missing_attributes`, `propose_sample_candidates`) and unit coverage.
  - `third-party/YOAO-Docs` (`main` `8f08a10`): updated `dev/concepts/workbench-shell.md`, `user-guide/workbench/index.md`, `plugins/protocols/extension-manifest.md`, `api/guides/ml-backend.md`, `plugins/sdk/python.md`, and `plugins/sdk/javascript.md`.

- **Unit, Contract & Static Checks**:
  - Shared contract, OpenAPI snapshot & Python SDK (`packages/python-sdk`): `test_plugin_ui.py` & `tests/contracts/` (**542 passed**), `pnpm openapi:export && pnpm openapi:check && pnpm codegen` + `generate_operation_catalog.py` + `test_openapi_contract.py` (**15 passed**).
  - API & Inference suites: `apps/api/tests/test_plugin_proposals.py`, `apps/api/tests/test_plugin_ui_rpc_and_upgrades.py`, and `apps/inference/tests/` (**300+ passed**; post-fix re-run of `test_plugin_proposals.py` + `test_plugin_ui_rpc_and_upgrades.py`: **11 passed**).
  - Sibling SDK & sample plugin: `Plugin-SDK` Python + `YOAO-Plugins/examples/attribute-qc-inspector/tests/test_qc_inspector.py` (**442 passed**); `Plugin-SDK` JS `node --test packages/js/test/sdk.test.mjs` (**12 passed**); Python ↔ JS `ProposalBundleV1` byte-level JSON parity verified against gateway contract.
  - Web checks (`apps/web`): full Workbench + `InferenceUpdateSection.uiDiff.test.tsx` Vitest (**283 test files / 2,334 tests passed**; post-live-fix re-run of 5 targeted files: **30 tests passed**), `pnpm --filter web typecheck` (**PASS**), `pnpm --filter web lint` (**PASS**), `pnpm --filter web lint:css-tokens` (**PASS**), `pnpm --filter web build` (**PASS**).

- **Live Verification (`agent-browser` session `pr-u6b-live-e2e`)**:
  - Isolated disposable stack: `postgres:16-alpine` (Alembic head + function-only module-owner & Inference DB grants), `minio/minio:latest` (real uploaded image PNG & 30-frame MP4 video originals + real `app.workers.media_derivatives.run_outputs` metadata derivative), `redis:7-alpine`, credential-free FastAPI API, independent `yoao_inference` `PipelineHttpServer`, real `attribute-qc-inspector` `1.1.0` plugin, and production `apps/web/dist` behind same-origin proxy.
  - **Live-caught defects fixed before final green run**: (1) `AuditService.log(db, actor=...)` static invocation in `plugin_proposal_service.py`; (2) `useWorkbenchShellModel.tsx` fallback to single-select `s.selectedId` for `selectedAnnotationIds`; (3) `handlePluginFocusAnnotation` no longer blocked on `bbox`/`polygon` by mask-only `imageMaskInteractionBlocked`; (4) removed erroneous `Project.maximum_annotations` (consensus overlap count) guard from candidate commit; (5) corrected polygon `tool_unit_id` from `"polygon"` to canonical `"region"`.
  - **Image task flows (`annotate:image`)**:
    - Attribute patch: opened panel → focused missing annotation → triggered `propose_missing_attributes` → verified before/after diff (`occluded: （空）→ none`) → confirmed → API readback (`version: 2`, `occluded: "none"`) → Undo (`version: 3`, `{}`) → Redo (`version: 4`, `occluded: "none"`).
    - Geometry candidates: triggered `propose_sample_candidates` → verified dashed Konva preview (`data-sam-candidate-count=2`) → unchecked 1 candidate (`data-sam-candidate-count=1`) → confirmed (`确认采纳 (1)`) → API readback (`count=3`, `source="ai"`, `parent_prediction_id` linked) → Undo (`count=2`) → Redo (`count=3`).
    - Second-session concurrent edit (`If-Match` 409): after preview captured `expected_version: 4`, concurrent session patched same annotation to `version: 5` (`occluded: "heavy"`); confirming stale proposal returned `409 version_mismatch`, displayed conflict notice, preserved `version: 5` / `occluded: "heavy"`, and did not push Undo stack.
    - Mid-request task switch: delayed proposal request `1000 ms`, switched to `img_b.png` via Next Task mid-flight → stale preview discarded, `0` writes on both tasks.
    - Plugin disablement & post-disablement Undo/Redo: disabled installation after preview → confirm returned `409` (`count` unchanged at `5`), while Undo (`count=3`) and Redo (`count=5`) on previously accepted candidates **still succeeded** via `acceptance_history` while disabled.
  - **Review mode (`review:image`)**: read-only QC rendered, `plugin-proposal-controls` absent in UI, and direct `POST /proposals/propose_sample_candidates` returned `403`.
  - **Video task flow (`annotate:video`)**: opened 30-frame MP4 task → clicked `定位` (seeked to Frame `12 / 29`) → generated candidate proposal (`video_bbox` + `video_polygon` dashed preview on Frame 12) → confirmed (`确认采纳 (2)`) → API readback (`count=3`, `frame_indices=[12, 12]`) → Undo (`count=1`) → Redo (`count=3`); post-preview frame step forward & back to Frame 12 invalidated preview with `画布已变更，请重新生成` and `0` writes.
  - **Transactional rollback, idempotency, upgrade diff & audit**: unknown candidate ID (`422`) and tampered bundle (`403`) wrote `0` annotations; duplicate confirm with same `idempotency_key` replayed with `replayed: true` and `0` duplicates; v1.0→v1.1 upgrade diff reported `permissions_expanded: true` with `proposal_methods_added: ["propose_missing_attributes", "propose_sample_candidates"]`; Postgres `audit_logs` persisted `plugin_ui.proposal_request` (`20`) and `plugin_ui.proposal_commit` (`10`) with `leaked_secrets: 0`; browser reported **0 uncaught console/page errors**.
  - **Visual Design Gate**: inspected temporary screenshots across light attribute diff (`pr-u6b-01`), light/dark candidate dashed preview (`pr-u6b-03`, `pr-u6b-04`), and Frame 12 video proposal preview (`pr-u6b-05`) — flat sections, hairline dividers, semantic tokens, zero nested cards.
  - **Environment retirement receipt**: closed all `agent-browser` sessions, stopped stack daemon, removed disposable `yoao-pr-u6b-*` containers and state file; verified `docker ps -a --filter name=yoao-pr-u6b-` returned 0 containers.

- **Comparison (`对照`, production `apps/web/dist` in headless Chromium `1440×900`, 60 Hz)**:
  - **1 candidate vs 500 small candidates** (same real stack, `propose_sample_candidates` with `count=1` vs `count=500`, separate gateway / render / atomic write tx timings):
    - `1` candidate: payload `1,895 B`, gateway warm `18.273 ms` (`api_auth=8.459 ms`, `inference=7.297 ms`, `plugin=0.085 ms`; cold `158.51 ms`), atomic commit tx `42.63 ms` (warm `22.34 ms`), atomic undo tx `45.14 ms` (warm `31.16 ms`), idempotent replay `replayed: true` (`0` duplicates).
    - `500` candidates: payload `87,239 B` (`<= 256 KiB`), gateway `41.077 ms` (`api_auth=13.551 ms`, `inference=20.637 ms`, `plugin=5.850 ms`), single-transaction atomic commit tx `776.49 ms` (`500/500` annotations + `1` prediction + `1` `acceptance_history` entry), atomic undo tx `907.44 ms`, idempotent replay `replayed: true` (`0` duplicates, `0` partial writes, `0` extra history entries on rejected commits).
    - Client click-to-paint preview (`propose_sample_candidates` on `apps/web/dist`): `62.4 ms` end-to-end including network round-trip and Konva overlay paint.
  - **Canvas pan/zoom P95 frame interval** (counterbalanced ABBA 4×open + 4×closed, 90 frames/run with wheel zoom on same Konva canvas):
    - Proposal preview OPEN: runs `[16.8, 16.8, 16.8, 16.7] ms`, median **16.80 ms**.
    - Panel CLOSED: runs `[16.7, 16.8, 16.8, 16.7] ms`, median **16.75 ms**.
    - Delta P95 (`open − closed`): **+0.05 ms** (gate `<= 1.5 ms`: **PASS**).
