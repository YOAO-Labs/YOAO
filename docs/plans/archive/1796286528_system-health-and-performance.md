# 系统健康页：合并服务健康与性能监控

状态：正式页面与采集改动已在本地完成，已通过[隔离验收](../evidence/1796286528_system-health-and-performance/acceptance-run-ledger.md)。未发布插件或部署生产环境。公开健康探针、健康 REST 接口和工作台交互不变。

管理员排查“任务为什么慢”时，先看服务和队列是否异常，再看哪台机器的设备繁忙、哪个服务退回了 CPU。采用一个“系统健康”页面、两个可直达的视图。GPU 满载可能是在正常工作，不计入平台健康状态。

## 入口与权限

[现有页面路由](../../../apps/web/src/App.tsx)是 `/admin/health`，保留为正式地址。新增 **Web 端** `/health` 短入口，用已有的 `RedirectWithSearch` 保留查询参数并替换历史记录。性能监控可直达 `/admin/health?tab=performance`。短入口只在 React Router 注册；API 服务根路径的 [`GET /health`](../../../apps/api/app/api/health.py) 仍是返回 JSON 和 200/503 的探针，Web 容器的 [`/healthz`](../../../infra/docker/nginx.conf) 也不变。

一级侧栏的“头像 → 系统健康”是唯一可见的导航入口。删除[顶栏](../../../apps/web/src/components/shell/TopBar.tsx)的性能图标和触发器，桌面和窄屏都不保留替代链接或菜单项。[管理外壳](../../../apps/web/src/components/shell/AppShell.tsx)保留 `Ctrl+Shift+P` 作为键盘直达，不再切换浮窗；无权限、正在输入或有对话框时不拦截。

- **超级管理员**从头像菜单默认进入“服务健康”，可以切到“性能监控”。切换写入 URL，刷新和浏览器前进、后退能回到同一视图。
- **项目管理员**从同一头像菜单入口进入“性能监控”，不显示“服务健康”页签、平台状态或版本。直接输入 `?tab=services` 或无效页签时，用 `replace` 转到其可见视图，不先挂载服务组件。
- **员工与只读用户**没有入口，直达走现有无权限页；未登录走登录流程。两种情况都不发管理健康请求，不建性能 WebSocket。

[页面权限表](../../../apps/web/src/constants/permissions.ts)中的 `admin-health` 只表示能进统一页；[导航表](../../../apps/web/src/components/shell/navigation.ts)据此展示入口。服务视图单独按 `super_admin` 挂载，保留[健康 API 的服务端角色检查](../../../apps/api/app/api/v1/admin_system_health.py)。[性能流](../../../apps/api/app/api/v1/ws.py)目前对两类管理员广播同一快照，不是按项目过滤的流；合并不扩大权限，也不把前端筛选当作项目隔离。

## 页面内容

沿用 `Page`、`PageHeader`、[页签](../../../apps/web/src/components/layout/PageTabs.tsx)和 `PageSection`。标题始终是“系统健康”。只有一个可见视图时不画单项页签栏。各区用标题、行和表格组织，不给每项指标再套卡片。

**服务健康：先看异常，再看明细。** 首行显示服务总体状态、版本、最近一次成功探测时间和“立即刷新”。下方按不可用、降级、正常排列 PostgreSQL、Redis、MinIO、Celery，列出探测耗时及失败原因。Celery 区保留积压队列和 Worker 的独立分页、队列长度、心跳和并发数。探测失败时不能把空队列解释为“没有积压”。刷新失败但有旧数据时标出时间并提供重试。沿用[现有页面](../../../apps/web/src/pages/Admin/SystemHealthPage.tsx)的 12 秒轮询和服务端状态，不在前端复制阈值。

**性能监控：按机器看共享资源，按服务看独立负载。** 单台已确认的宿主机直接展开，不显示机器选择器；多台才出现机器列表。每台机器先列设备，再列使用它们的服务。查共享 GPU 的占用不必逐个切换容器。未确认归属的上报端点单列，不计入机器数。没有 GPU 的机器只列服务，不画空 GPU 图。

**本标签页诊断**放在性能视图下方，默认收起。展开才采集 FPS、JS 堆和长任务，另列本标签页的 API p95（近 60 秒）和已记录的 WebSocket 重连数。不支持或尚无样本与真实的零分开显示。导航后 FPS 测到的是健康页，不能声称是刚离开的工作台。[工作台上报的标注数](../../../apps/web/src/pages/Workbench/state/useWorkbenchTaskSample.ts)保留为“上次工作台任务”样本，附任务标识和采样时间；当前会话没上报过就显示“暂无任务样本”。不为此在其他页面常驻采样器或上传浏览器数据。

## 同机容器如何去重

现有 [`physical_key`](../../../apps/inference/src/yoao_inference/backend_control_manager.py#L647-L699) 按端点地址（含端口）和认证上下文分组。它可以合并重复绑定，却不能判断两个容器是否在同一台机器。归并时分别识别三种对象：

- **宿主机**用部署内唯一的 `node_id`。在现有 `backends[]` 快照上增加可选 `node_id`，不是给每台机器另开连接。发布端用实际观测到的 GPU/MIG UUID 唯一匹配[已配置资源的节点](../../../apps/inference/src/yoao_inference/gpu/settings.py#L28-L61)；对 CPU 服务或未登记的 GPU，部署方可一次声明同机后端的 `backend_id → node_id` 映射。不默认所有后端都在 API 所在机器。无证据或两种来源冲突就标“宿主机未确认”，不按 IP、端口、容器名或相似读数猜测位置。
- **设备**按实际 GPU UUID 识别，MIG 分区按 MIG UUID 识别，不用型号或容器内的 `cuda:0`。同卡的利用率、显存、温度和功耗各显示一次。整卡读数不在每个分区重复，分区显存不与父卡相加。每帧对同一资源只取一份有效样本：优先最新采样时间，同时间按稳定的后端 ID 选取；最近 60 个样本的趋势每帧最多追加一点，不求和也不平均。仅知道 UUID 时仍可合并该设备的读数，但不推断其他端点同机；设备身份冲突或缺失时保留来源，不计入设备总量。
- **服务实例**保留各自的状态、容器 CPU/内存、进程显存、模型装载、空闲时间、缓存和 CPU 回退。只展示实际上报的字段；同一端点的重复绑定只列作别名，无实例身份时标为端点。现有 [`HostInfo`](../../../apps/api/app/schemas/ml_backend.py#L133-L153) 只有容器 CPU 和内存百分比，没有整机 CPU/内存读数。不能把容器百分比相加、取平均或拿其中一个冒充整机占用。PostgreSQL、Redis、MinIO 和 Celery 即使同机也分别报告健康；一项失联不等于宿主机宕机。

## 数据与连接的生命周期

- 服务视图独占 `GET /api/v1/admin/system-health`。只有超级管理员正在查看该视图时轮询；手动刷新只刷新这条查询。不用公开探针兜底，性能视图不请求平台摘要。
- 性能视图复用[性能订阅](../../../apps/web/src/pages/Admin/health/useMLBackendStats.ts)，启用条件为“有权限、已登录、性能视图在前台”。每个标签页至多一条 `/ws/ml-backend-stats` 连接，切换机器、展开设备或服务都只读同一帧。共享资源不重复建历史；各服务仍需独立探测，不能因同机而跳过。切走、标签页隐藏或登出时关连接，停止本页的定时器、动画帧和观察器。[发布任务](../../../apps/api/app/workers/ml_health.py)继续在无订阅者时跳过采集。旧帧没有 `node_id` 仍可读取，不增加聚合接口、Docker socket 或宿主机采集器。
- 区分“连接中”“已连接，等待首帧”“已收到快照，但没有后端”和“连接中断”。断线可显示注明时间的最后样本，并提供重连；心跳不算样本。明确鉴权失败时清除受限数据，不循环重连。换账号或降权时不得展示上一个身份的健康数据、趋势或工作台样本。浏览器诊断不依赖推理流成功。

## 实施顺序与验收

1. 在原路由重排服务视图，保留现有权限，先验收一条完整排障路径：Celery 降级时能从总体状态定位到积压队列或过期心跳；后续刷新失败不会把状态改报为正常。
2. 在现有发布任务中解析节点归属，保留每个端点原有的读数和访问范围。在性能视图按机器、设备和服务分别展示。用[发布端测试](../../../apps/api/tests/test_ml_health_worker.py)和[订阅测试](../../../apps/web/src/pages/Admin/health/useMLBackendStats.test.tsx)验收下述部署场景。
3. 在同一次入口切换中上线性能页签、短入口和侧栏权限，删除顶栏性能入口、全局 `PerfHud` 挂载、可见性 store 和浮窗专用样式。保留通知和后台任务浮窗，不动“我的绩效”。扩展[健康页测试](../../../apps/web/src/pages/Admin/SystemHealthPage.test.tsx)，覆盖角色直达、旧书签、切签断开、空首帧、缺测与真实零、账号切换。运行受影响的路由、侧栏、顶栏和浮窗测试，以及 Web 的 `typecheck`、`lint:page-shell`、`lint:css-tokens`。
4. 在隔离环境用真实账号走侧栏、快捷键、直达和浏览器后退。桌面与窄屏顶栏均无性能入口；项目管理员不请求健康 API。检查反复切签不留第二条性能连接，Web 短入口与 API 探针返回不同的响应类型。明暗主题、窄屏、200% 缩放及键盘操作下仍可读状态、展开明细和返回。验收后再更新 YOAO-Docs 管理员指南、性能流字段说明和 [CHANGELOG](../../../CHANGELOG.md) 的 Unreleased。

### 部署场景的通过条件

- 同机同卡：SAM 和 YOLO 容器都上报同一张 24 GiB 卡。页面显示一台机器、一张 24 GiB 卡、一条显存趋势、两行服务。停掉一个容器，只把该服务标为异常；另一来源仍可更新同一条设备趋势。
- 同机不同卡、异机同型号：前者显示一台机器和两张卡，后者显示两台机器各自的设备，即使两边都叫 `cuda:0`。同卡划分多个 MIG 分区时，整卡功耗不随分区数翻倍。
- CPU 与身份缺失：同节点的两个 CPU 容器各保留自己的 CPU/内存，不显示 GPU 或虚构的整机占用。未声明节点、旧快照或身份冲突时仍能查看端点读数；不能把全部未知端点合成一台机器或一张卡。

## Outcome

- Web 正式入口、权限和服务探测已整合；性能页按节点及 GPU/MIG 归并，保留每个端点的趋势、别名和状态。平台提交：`d1b9fbc05`、`34bd7b50c`、`fcb14e718`、`29336e41e`。
- 官方采集器从 NVML 读取设备身份，从 Linux cgroup 读取容器负载。采集 SDK：`df4f239`；推理插件：`ae10b35`。生产镜像需要采用这些采集代码；没有观测证据时页面不推测设备身份。
- 运维入口见[系统监控](https://yoao-labs.github.io/YOAO-Docs/user-guide/superadmin/system-monitoring)，归并规则见[推理性能监控](https://yoao-labs.github.io/YOAO-Docs/dev/concepts/perfhud)，字段与撤权行为见[WebSocket 协议](https://yoao-labs.github.io/YOAO-Docs/dev/reference/ws-protocol)。文档提交：`6e399d0`。
- [CHANGELOG](../../../CHANGELOG.md) 已记录入口变化。未指定发布里程碑。
