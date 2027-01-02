<!--
更新日志面向使用产品的人。写清用户能做什么、哪些使用问题已修复，以及升级时需要采取哪些操作。
纯内部重构、测试、构建和实现细节可以省略。有用户可感知的影响时，用通俗的话一笔带过。
同一功能的零碎改动合并成一条，保留重要的权限变化、兼容性限制和迁移步骤。

日常变更追加到 Unreleased，按 Keep a Changelog 类型分组。
Added / Changed / Deprecated / Removed / Fixed / Security（按此顺序，空组省略）。
发版时把「## [Unreleased]」重命名为「## [x.y.z] - 日期」，再在其上方留一个空的
「## [Unreleased]」。当前次版本的发布段保留在本文件；开始下一个次版本时，整体移到
docs/changelogs/<major>.<minor>.x.md。
-->

# Changelog

本文件记录 YOAO（You Only Annotate Once）的新功能、使用变化和升级事项。

格式基于 [Keep a Changelog](https://keepachangelog.com/zh-CN/1.1.0/)，版本号遵循 [语义化版本](https://semver.org/lang/zh-CN/)。

历史版本详情见 [`docs/changelogs/`](docs/changelogs/)：

| 版本组 | 文件                                                   |
| ------ | ------------------------------------------------------ |
| 0.25.x | [docs/changelogs/0.25.x.md](docs/changelogs/0.25.x.md) |
| 0.24.x | [docs/changelogs/0.24.x.md](docs/changelogs/0.24.x.md) |
| 0.23.x | [docs/changelogs/0.23.x.md](docs/changelogs/0.23.x.md) |
| 0.22.x | [docs/changelogs/0.22.x.md](docs/changelogs/0.22.x.md) |
| 0.21.x | [docs/changelogs/0.21.x.md](docs/changelogs/0.21.x.md) |
| 0.20.x | [docs/changelogs/0.20.x.md](docs/changelogs/0.20.x.md) |
| 0.19.x | [docs/changelogs/0.19.x.md](docs/changelogs/0.19.x.md) |
| 0.18.x | [docs/changelogs/0.18.x.md](docs/changelogs/0.18.x.md) |
| 0.17.x | [docs/changelogs/0.17.x.md](docs/changelogs/0.17.x.md) |
| 0.16.x | [docs/changelogs/0.16.x.md](docs/changelogs/0.16.x.md) |
| 0.15.x | [docs/changelogs/0.15.x.md](docs/changelogs/0.15.x.md) |
| 0.14.x | [docs/changelogs/0.14.x.md](docs/changelogs/0.14.x.md) |
| 0.13.x | [docs/changelogs/0.13.x.md](docs/changelogs/0.13.x.md) |
| 0.12.x | [docs/changelogs/0.12.x.md](docs/changelogs/0.12.x.md) |
| 0.11.x | [docs/changelogs/0.11.x.md](docs/changelogs/0.11.x.md) |
| 0.10.x | [docs/changelogs/0.10.x.md](docs/changelogs/0.10.x.md) |
| 0.9.x  | [docs/changelogs/0.9.x.md](docs/changelogs/0.9.x.md)   |
| 0.8.x  | [docs/changelogs/0.8.x.md](docs/changelogs/0.8.x.md)   |
| 0.7.x  | [docs/changelogs/0.7.x.md](docs/changelogs/0.7.x.md)   |
| 0.6.x  | [docs/changelogs/0.6.x.md](docs/changelogs/0.6.x.md)   |
| 0.5.x  | [docs/changelogs/0.5.x.md](docs/changelogs/0.5.x.md)   |
| 0.4.x  | [docs/changelogs/0.4.x.md](docs/changelogs/0.4.x.md)   |
| 0.3.x  | [docs/changelogs/0.3.x.md](docs/changelogs/0.3.x.md)   |
| 0.2.x  | [docs/changelogs/0.2.x.md](docs/changelogs/0.2.x.md)   |
| 0.1.x  | [docs/changelogs/0.1.x.md](docs/changelogs/0.1.x.md)   |

---

## [Unreleased]

### Changed

- 插件开发包 `yoao-plugin-sdk`（Python）与 `@yoao/plugin-sdk`（JavaScript/TypeScript）迁回主仓 `packages/plugin-sdk-python` 与 `packages/plugin-sdk-js`，保留原有包名、模块路径、CLI 入口与 PyPI/npm 独立语义化版本分发（主仓标签 `plugin-sdk-v<X.Y.Z>`，与 `yoao-sdk` 的 `sdk-v<X.Y.Z>` 及平台版本各自独立）。
- `@yoao/plugin-sdk` 新增零 Node 依赖的浏览器安全子入口 `@yoao/plugin-sdk/contracts`，前端工作台与主题宿主直接复用同仓契约；Python 与 JS 插件 SDK 同步补齐 `workbench` 扩展点与目标设备校验（`cpu`、`cuda`、`mps`），并由共享跨语言契约检查与原生 CI 矩阵保障一致性。
- SDK 跨仓联测、门禁与发布流程切换为以 `YOAO` 为唯一提供方的三仓协同（`YOAO`、`YOAO-Plugins`、`YOAO-Docs`），纯主仓 SDK 改动由原生 CI 直接验证，正式依赖更新 PR 仅面向 `YOAO-Plugins`；移除主仓 `packages/python-sdk` 对外部 `yoao-plugin-sdk` 的旧测试锁依赖。

### Added

- 受管推理插件支持在图片标注和审核时叠加只读热图。安装时会告知插件后端需要接收原图；打开面板不会发图，只有用户点击工作台上标明目标模型的「分析当前图片」按钮后才会发送。在画布底部可一键切换原图、增强画面和热图，保留标注与滤镜设置。切换、调色和调整透明度无需重新推理。换图、换模型、关闭面板或检测到撤权时清除热图，不生成标注、预测记录或撤销项。
- 在现有验收项目中运行 `pnpm dev:worktree -- up --mode e2e --with-worker --with-inference` 即可启动独立推理服务和定时模型健康检查，无需重建账号或项目。
- 插件市场支持从文件或链接安装纯前端工作台插件，确认读取范围和操作权限后可按项目启用，无需部署推理服务。受管推理插件可在部署或更新时附上与后端制品匹配的签名面板包。自定义面板默认关闭，管理员可分别开启 `PLUGIN_SANDBOX_WEB_ENABLED` 和 `PLUGIN_SANDBOX_DESKTOP_ENABLED`。
- 工作台「插件面板」可直接从标题切换插件，不再单独占用一行。支持键盘切换、区分同名插件，并能将单个面板拆出并排停靠、悬浮或合回。沙箱内容随面板高度调整，拖动停靠后重新加载时不沿用旧定位操作。切换到未授权项目时暂时隐藏面板，返回后恢复布局。
- 工作台插件面板统一为 28 px 顶栏与贴边沙箱布局，表单和滑块对齐明暗主题并随面板宽度换行。键盘切换选项后焦点留在原控件，图片分析开始和生成热图时可由读屏软件播报。
- 工作台按推理服务实际提供的模型档位、种子类型和窗口大小显示视频追踪选项。只有同一服务同时支持文本发现和点框追踪时才显示组合模式。Mask 修正优先使用原生像素，改用外接框仍须确认。
- 无桌面环境可独立运行 `yoao-tui`，随平台 GitHub Releases 交付版本化归档（`yoao-tui-<version>-linux-x86_64.tar.gz`）、SHA-256 校验和与 Linux GPG 分离签名（`.asc`），用邮箱密码或 API Key 登录并切换服务器。在 Data Manager 中可按视图、筛选和排序浏览任务、对象与轨迹，查看定位、统计及授权成员绩效，并可新建、更新、重命名、复制或删除私有视图。有权限时可预览并确认任务分派、导出勾选的任务、跟踪作业并将结果下载到终端主机。无需安装 Python 或 `yoao-sdk`。
- `yoao-tui` 按 `w` 可查看平台概览、项目配置与开工准备、模板、批次、个人队列、讨论和绩效；按 `k` 全局搜索，按 `n` 从通知定位相关记录并支持显式标已读、清空已读、删除通知与切换站内通知偏好（浏览本身不自动标已读，查看任务不认领）。
- `yoao-tui` 按 `b` 可从数据集追溯样本、原件可用性、来源同步、质量检测、项目标签统计和冻结版本；有权限时可编辑项目基础配置与批次管理员锁、更新数据集资料/点云坐标系、发起数据源扫描（202）或经精确名称确认永久删除数据集。管理员按 `o` 查看存储连接与位置，超级管理员还可核对容量、迁移进度，并经服务端预览确认启动托管原件内容核验、准确版本回收与周期引用对账。
- 管理员在 `yoao-tui` 按 `m` 可查看预标注管线、失败项、视频作业、模型实例与资源池，支持重试/隐藏/恢复失败预测、取消或续训训练实验及检查/停用自动训练策略；进入有管理权的项目后可从训练实验追溯冻结数据、执行日志、指标、评估与模型发布历史。退出查看不会取消作业。
- 在 `yoao-tui` 按 `h` 打开「平台治理」，查看插件与格式、我的反馈、个人 API 密钥（支持重命名与精确名称确认的不可逆吊销，不回显明文密钥）和通知偏好。管理员可按权限核对部署、节点、服务健康和系统配置，超级管理员还可解锁中断部署任务或清理已结束部署任务记录（仅调用平台接口，不执行本机 shell），团队版还可经服务端预览变更成员项目角色或经输入确认移出成员，并按权限追溯审计、月报、归档与离线分析。
- 工作台插件面板新增人工确认的写提案能力（`yoao-ui-proposal/v1`）：在可编辑的图像与视频标注上下文中，标注员可主动触发插件声明的候选几何或属性补齐提案（`panel.proposal_methods`，与只读方法严格分离；审核模式从网关到界面全程禁用），宿主自动绑定不可复用的 `request_id` / `source_revision` 与原始版本，响应到达及确认时执行两次新鲜度与权限检查（切任务、切帧再切回、编辑或撤权立即失效并提示重新生成），几何提案以虚线预览并支持单选/多选同一幂等键原子事务提交，属性修改展示前后差异并以原始版本 `If-Match` 防覆盖冲突（409 保留当前编辑且不入撤销栈），全部已确认提案支持版本校验的撤销/重做并在插件停用后仍可恢复；插件市场升级审批差异同步展示新增/移除的写提案方法并暂停自动更新直至核准。
- 工作台支持只读「插件面板」（布局协议升级至 `schemaVersion: 9`，自动兼容迁移旧版工作区快照与命名预设）：当图像或视频标注/审核项目启用了已冻结声明式 UI 的插件时，顶栏展示入口，面板支持多安装实例切换隔离、8 类安全声明式视图节点、聚焦标注、跳转视频帧、浮动与重新停靠，停用插件或切至无插件项目时自动隐藏且不破坏个人布局与命名预设。
- 超级管理员可在插件市场的「部署器」页配对主机、检查连接、轮换或吊销凭据。「部署任务」支持按插件、节点和状态查看全部记录，直接进入异常实例处理问题，或只清理本页选中的已结束任务。
- 超级管理员可在「智能与模型 → 远端节点」管理 SSH 主机。支持一次性密码、私钥或手动命令配对。刷新后可继续验证或清理，不用重新发证。主机指纹变化时，需先核实身份再重新配对。
- 新增 SDK 联测、正式发布与下游依赖升级工作流。维护者可先验证配套提交和离线安装，发布后再审查自动生成的依赖升级 PR。
- SDK 联测支持按运行编号复核四仓 CI、审阅、候选制品与正式依赖。启用自动协调后，配套提交变化会令整组旧结果失效。关联发布可跟踪依赖升级 PR，在正式制品回归通过后自动结束联测；无关 PR 不启动联测。
- Linux 个人桌面版 `.AppImage` 启用自动化 GPG 分离签名与验签闭环（Ed25519 发布公钥存放在 `apps/desktop/packaging/keys/yoao-release-signing-key.asc`，指纹 `ADE6955DA4CC30FD8C5EAE5A2EC0BD46F9558E95`），打包产物随附 `.AppImage.asc` 与 `YOAO-RELEASE-KEY.asc` 并在 CI 中以干净密钥环完成 `gpg --verify` 与 `releaseEligible=true` 门禁。
- 个人桌面版在插件市场和训练队列提示休眠或退出对远端任务的影响。远端主机详情集中到「远端节点」。
- 个人桌面版前端接入 Electron 原生桥接闭环：支持经原生菜单或「登记目录」弹窗动态授权、重新定位与撤销本机文件夹（全程仅传递不透明句柄，不向页面暴露磁盘路径），经菜单或账户菜单查看脱敏运行诊断、图形模式重置、HTTPS 更新源检查与卸载数据保护说明；工作台与设置页同步接入窗口失焦/原生对话框/系统挂起清键及关闭退出未保存拦截。
- 个人桌面版（`apps/desktop`）补齐三端桌面运行时装配、打包合规门禁与更新/卸载 IPC 闭环：支持打包时自动装配并重定位 PostgreSQL 16、Valkey 9.2.2（Linux/macOS）或 Garnet + 私有 .NET（Windows）、LGPL FFmpeg、`libvips`、CC0 sRGB ICC 与独立 CPython 3.12 运行时；首次启动自动完成主密钥/角色凭据初始化、PostgreSQL 建库与 14 服务受管拉起，并在主进程接入系统验签、HTTPS 更新清单校验与保护授权原图的安全卸载接口。
- Windows 个人桌面版新增基于 Windows AppContainer 的格式适配器离线沙箱（低完整性、未提升令牌、管理员组仅拒绝、挂起入 Job Object、仅放行作业只读/输出目录且阻断外网与回环通信），支持官方与第三方格式插件按作业安全运行，隔离不可用时严格拒绝降级。
- 桌面版 `export` 与 `image-pyramid` 专用 Worker 组接入生产按需唤醒、FastAPI 后台队列深度对账与 Celery 空闲排空退出机制（每服务独立沙箱槽位），并在三端完成满载对照验收：Linux x86_64 与 Windows x64（配合温热 Job 进程池与 25 ms 队列轮询优化）均通过 110% 尾部延迟门禁，macOS arm64 按拒收条款保留常驻 `--compact` 默认策略。
- Windows 个人桌面版新增可选的 Celery 独立进程池，支持按任务强制取消、软超时、硬超时和进程树内存上限，并仅在严格干净退出、未触发软超时且零残留子进程时复热 Job Object 槽位（带 20 秒空闲自动过期与 25 ms 队列轮询），将重载下任务尾延迟降低约 2.9–4.7 倍而不放宽隔离边界。

- `pnpm dev:worktree` 新增面向 Agent 与自动化的 CLI 能力：`up --detach --json` 后台就绪返回、`status [--all] --json` 本地快速状态查询、`logs [--service <name>] [--lines <n>] [--follow] [--json]` 脱敏日志查看、`cleanup-scenario --mode e2e` 手动筛选验收清理，以及全命令 `--json` 结构化错误/结果信封；`dev`/`test` 模式默认优先使用宿主机 `redis-server`（可通过 `--redis-backend native|docker` 切换），`test` 模式改为按需创建 Docker MinIO `fixture-store`（可通过 `--with-fixture-store` 显式开启）。
- 新增统一本地开发环境引导命令 `pnpm setup` / `pnpm setup:check` / `pnpm setup:compose`（`scripts/dev-bootstrap.py`）与宿主机启停快捷命令（`pnpm dev:up` / `dev:status` / `dev:logs` / `dev:down`）：默认采用无 Docker 的本机直连模式（`--mode host`），自动校验前置工具、初始化 `TrackEval` 与 `Plugin-SDK` wheel、对齐 Python 3.12 同步 API/SDK 环境、初始化密钥与 6 个 PostgreSQL 受限角色、复用 `scripts.bootstrap_admin` 幂等注入默认本地超管（`admin` / `123456`，支持 `ADMIN_*` / `--skip-admin` 且与 `bootstrap_admin.py` 及 `seed.py` 兼容）并生成 `yoao-host.py` 配置；同时支持 `--mode compose` 兼容 Docker Compose 开发栈。
- 推理插件新增只读工作台面板声明（`yoao-extension-manifest/v1.ui`）、声明式视图协议（`yoao-ui-view/v1`）与任务级只读 RPC（`GET /api/v1/projects/{project_id}/plugin-ui/panels`、`POST /api/v1/projects/{project_id}/plugins/{installation_id}/rpc/{method}`），并同步将 `yoao-sdk` 全部便携协议契约收敛至统一目录 `packages/python-sdk/contracts/{task,lifecycle,plugin,inference,training,protocol_v2}` 与统一命名空间 `yoao.contracts.*`（新增一级平台插件契约 `yoao.contracts.plugin` 承载通用清单、图标/资源与插件 UI 契约，由 `yoao.contracts.inference` 单向依赖，并同步迁移主仓、`Plugin-SDK`、`YOAO-Plugins` 与 `YOAO-Docs` 全部消费者）：仅受管推理安装冻结 `panels[]` 与 `rpc_methods[]`（直连服务与未核准实时声明不可暴露面板），未知渲染器/协议或缺少宿主能力在安装预检拒绝并列明缺项；插件市场更新面板展示面板、上下文、方法与输入范围的授权差异，权限扩大或新增面板时暂停自动更新并要求重新核准，候选升级在探活与固定样本推理之外追加经 Inference 执行的隔离合成 UI 试运行；任务级调用严格由 API 校验账号、项目、任务可见性、分段/帧范围与修订并构建脱敏任务上下文，由独立 Inference 以实例凭据固定出站 `POST /plugin-rpc/{method}`（请求/响应各限 256 KiB、返回前重验撤权与停用、记录审计日志且不触发模型执行或写入标注）。
- 工作台新增交互模式预设选择、路由绑定与会话隔离（同步更新 `YOAO-Docs`）：标注员可在左侧 `ToolDock`「AI 预设」子菜单或 `InteractiveToolBar`「模式预设」选择器中选用推理后端声明的 `ui_modes[]`（如 SAM3「框选分割」），在当前项目内原子绑定声明后端、模式、目标模型、提示工具、临时参数与有效输出几何，候选继续走原生确认与撤销/重做流程；按图片/视频、原生 Mask 精修前提与 Exemplar 实际输出形态动态筛选可见预设；参数遵循「Schema 默认 < 个人偏好 < 预设默认 < 预设内临时编辑」四层覆盖，支持「恢复预设默认」与退出预设后原样恢复个人偏好；切换预设/有效参数、后端停用、能力失效或切换项目时立即递增会话代次并作废在途请求与旧候选（即便同后端同模型也丢弃迟到响应），后端不可用或失去目标模型时安全退出并提示而不静默回退；托管单色 SVG 图标以 `mask-image` + `currentColor` 渲染并带失败回退，`suggested_hotkey` 仅在无冲突时生效。
- 推理插件 `/setup` 新增受执行能力约束的可执行交互预设 `ui_modes[]`（同步更新 `Plugin-SDK`、`YOAO-Plugins` 的 SAM3 `sam3-box-polygon` 预设与 `YOAO-Docs`）：单后端最多 16 条严格契约模式，平台在 `/setup`、`/capabilities`、`POST /capabilities/refresh` 与健康快照复用同一规范化路径，仅放行指向当前响应中已声明交互分割模型且满足提示族、必需输入、几何输出及参数约束的预设，越界或无效条目以结构化 `warnings[]` 排除且不阻断普通模型能力；`icon.kind="plugin_svg"` 仅允许已安装插件引用经核验的制品自有单色 SVG 并解析为同源托管 `icon_url`，`ui_modes[]` 不参与服务池能力指纹计算。

### Changed

- `yoao-tui` 登录时显示当前步骤和出错后的操作提示。多级侧栏按 Web 管理端分组，按 `Tab` 切换导航与列表，窄屏按需展开。宽屏可在右侧预览记录，按 `i` 展开完整字段与统计。支持鼠标的终端可点击登录、切换连接、筛选、翻页、勾选任务和查看详情。点击底部 `?` 或按 `?`、`F1` 查看当前权限下的快捷键，也可直接点击执行。
- `yoao-tui` 可跨管理页、通知与作业逐层返回，在同一项目切换任务、对象、轨迹时保留各自查询和任务勾选。作业来源按角色显示。
- `yoao-tui` 可核对存储作业的已提交进展、探测到期状态、预标注费用、评估与选样的历史尝试、插件权重审批组合和部署端口，以及非敏感系统设置变更前后的值。
- 部署、构建和训练配置首次打开时，只有一个合格目标就会自动选中。已选主机失效时保留原选择并暂停提交，不会改用其他主机。前往管理页补充节点后可返回原配置继续填写。插件详情显示最近 3 条相关任务。
- 个人版和团队版每日清理平台自管存储中已发布超过 24 小时的直传暂存副本。清理前核对正式原件和暂存文件的内容，保留未完成上传、无法确认归属的文件及外部存储中的对象。
- Windows、Linux 和 macOS 个人桌面版将 RustFS 移出安装包。首次启动可一键下载，或选择本机已有的官方程序。校验通过后可离线复用，原有工作区数据保持不变。
- 无 Docker 推理插件改用固定源码快照安装，停止接收旧安装包地址。官方插件由市场选择提交；自建 Git、受控目录和离线归档须由管理员核对并授权。更新只比较当前插件的源码，其他插件提交不再触发更新。当前运行目标新增能力时，管理员须先确认再更新。升级前请用 `scripts/ops/migrate_uv_plugin_instances.py` 盘点旧实例，逐个验证切流和恢复，保留尚未迁移的运行环境。
- 插件市场全面优化实例更新体验与容器镜像更新链路：顶部「更新」按钮在同步官方目录后自动联动检查超管已部署推理实例的上游更新状态，并在插件目录卡片、插件详情抽屉与已安装实例表格统一展示「可更新 / 更新中 / 待核查」徽章与直达「一键更新」入口；为 `container` 容器实例补充「跟踪镜像引用（自建 / Compose 容器）」配置与「重新构建镜像」入口，支持 `yolo` → `ultralytics-yolo` 官方别名平滑升级，统一默认自建仓库前缀为 `yoao/` 并更新宿主机 CLI 自建镜像说明；宿主机部署器（`plugin-deployer-runner.py`）新增国内 PyPI/uv 索引源自动探测（兼容 `--require-hashes` 校验）。
- 个人版工作台快捷键默认不再将单键 `E` 绑定为任务完成（保留按钮触发，避免沿用团队版提交质检肌肉记忆误完成），同时保留 Mask 橡皮 `E` 与视频 `E` 行为、在个人版速查表隐藏团队审核与提交质检条目，并为工作台工具栏按有效字符模式绑定补充 `aria-keyshortcuts` 无障碍声明。
- 将推理插件运行时依赖 `yoao-plugin-sdk` 锁定至上游 `YOAO-Labs/Plugin-SDK` 预发布版 `v0.1.0-rc.20261227`（同步 `scripts/ci/fetch-python-artifacts.py`、`packages/requirements-plugin-runtime.txt` 与 `packages/python-sdk/uv.lock`），对齐 Apple Silicon `mps` 清单契约并解除 Windows 平台受管模型存储的 `fcntl` 导入阻断。
- 全量将默认对象存储容器与 CI 镜像从已停止维护的 MinIO 切换为 Apache-2.0 许可的 RustFS（固定摘要 `docker.io/rustfs/rustfs@sha256:2b7ab5b97481d4670de29826b09999ec809ad94e1825cec39642023477742620`，`v1.1.0`）：`docker-compose.yml`、`docker-compose.prod.yml`、`infra/compose/docker-compose.hostvols.yml`、`infra/docker/nginx.conf` 与 `pnpm setup:compose` 均默认启用 `rustfs` 服务与独立命名卷 `rustfsdata`（`S3_DATA_DIR`，避免误挂不兼容的旧 `miniodata` 数据目录）；CI 与发布候选验证（`CI / S3`、`scripts/ci_s3_image.py`、`.github/e2e-s3.yml`、`.github/actions/start-test-s3`）及隔离夹具（`scripts/fixture_store.py`、`scripts/run_raster_fault_e2e.py`、`apps/api/tests/test_asset_cleanup_worker.py`）改用 RustFS 镜像与随附的 `rc` 管理客户端（保留 `mc` 回退），同时继续兼容任意标准 S3 后端。
- 将平台通用对象存储环境变量从 `MINIO_*` 统一切换为 `S3_*`（`S3_ENDPOINT`、`S3_ENDPOINT_DOCKER`、`S3_USE_SSL`、`S3_PUBLIC_URL`、`S3_PROXY_TARGET`、`S3_ACCESS_KEY`、`S3_SECRET_KEY` 及各桶变量 `S3_BUCKET`、`S3_BUCKET_ANNOTATIONS`、`S3_DATASETS_BUCKET`、`S3_BUG_REPORTS_BUCKET`、`S3_MEDIA_CACHE_BUCKET`、`S3_AUDIT_ARCHIVE_BUCKET`、`S3_IMPORT_BUCKET`、`S3_EXPORT_BUCKET`、`S3_AVATARS_BUCKET`、`S3_TRAINING_BUCKET`、`S3_INPUTS_BUCKET`），并同步将后端 `Settings` 对应字段由 `settings.minio_*` 重命名为 `settings.s3_*`；不保留旧 `MINIO_*` 应用环境变量回退（仅保留 MinIO 容器自身使用的 `MINIO_ROOT_USER`、`MINIO_ROOT_PASSWORD`、`MINIO_DATA_DIR`），存量 `.env` 升级时需将 `MINIO_*` 键名替换为 `S3_*`。
- 官方插件目录同步在未配置 `PLUGIN_CATALOG_GITHUB_TOKEN` 时改走 Git Smart HTTP 解析提交并直接下载 `codeload.github.com` 归档包在内存中索引 `plugins/` 目录，彻底避开 GitHub REST API 60 次/小时的共享出口 IP 限流；已配置 Token 时继续支持私有仓库并保留在触发 API 限流时自动降级到归档包同步的能力。
- 将 `infra/systemd/` 下 9 个历史 `aap-*` 单元与模板统一重命名为 `yoao-*`（`yoao-development-*`、`yoao-production-health.{service,timer}`），并将 `docker-compose.lan-prod.yml`（及 4 个叠加文件、`scripts/ops/production-health-recover.py`）的默认项目名、镜像名与环境变量从 `aap-production` / `AAP_{IMAGE_TAG,SHARED_NETWORK,PRODUCTION_STATE_DIR}` 统一切换为 `yoao-production` / `YOAO_*`；存量机升级前须先停用旧 `aap-*` systemd 单元并按需迁移或重建 `yoao-production` 命名卷。
- 移除仓库内 `config/ssh/` 模板目录，Compose 改为通过可选环境变量 `SSH_KNOWN_HOSTS_FILE`（如指向本机 `~/.ssh/known_hosts`，留空默认只读挂载 `/dev/null`）注入 `/root/.ssh/known_hosts`，避免首次启动误建 root 属主目录；同时合并 `docker-compose.yml` 中 9 个 Celery/Beat 服务共用 `${YOAO_API_IMAGE:-yoao-api:local}`，为 `scripts/ci/fetch-python-artifacts.py` 补充默认官方 `Plugin-SDK` 清单 URL，并在 `pnpm-workspace.yaml` 显式声明 `onlyBuiltDependencies` / `ignoredBuiltDependencies`。
- 插件市场、详情抽屉、项目管理员实例页与超管实例表统一展示平台核验托管图标（或内置通知驱动随包图标），并清理 13 个旧静态 `/plugin-icons/` 复制文件与 `sync:official-plugins` 脚本：未同步或离线首次打开时，已安装/随包插件优先展示制品自带托管图标，其余缺省或加载失败安全回退分类图标；已安装实例（含无市场卡片的纯包安装）严格绑定自身安装制品图标，目录升级不篡改旧实例展示。
- 插件图标统一升级为清单契约与平台内容寻址托管（Alembic 迁移 `0003`）：四类扩展点（`inference`、`trainer`、`format_adapter`、`theme`）清单 `yoao-extension-manifest/v1` 统一校验包内相对路径 `icon`（仅允许 `.png`/`.webp`/`.svg`，拒绝绝对路径、URL、路径穿越与符号链接越界），所有 13 个官方插件补齐清单声明与随包/OCI 制品交付；平台新增禁用 DTD 的严格 XML/魔数清洗与 PostgreSQL 内容寻址托管端点 `GET /api/v1/plugins/icons/{sha256}.{ext}`（不可变缓存、`nosniff` 与沙箱 CSP 头）及 `POST /api/v1/admin/plugins/icons`；官方目录、第三方自定义目录、个人主题偏好、安装状态、可管理实例及各域管理投影统一返回按制品身份绑定的 `icon_url`（无包直连推理实例使用分类图标），存量 `icon_data_url` 在升级迁移及首次目录读取时自动重新清洗转换，不再在目录列表中内联 Base64 图标数据。
- 优化工作台「单图 / 单帧 AI」与「视频追踪」两个 Dockview 面板的布局、可访问性与信息层级：统一采用「紧凑上下文条 + 扁平可滚动分区 + 底部固定主操作栏」三段式骨架，移除与 Dockview 标签栏重复的内部标题和关闭按钮；「单图 / 单帧 AI」顶部直接展示可用模型服务并支持多后端原地切换，待审阅阶段直接露出置信度阈值与批量采纳控件，不可用原因改为可见说明文本而非禁用按钮 `title`，同时修复提示词输入框边框与进度条轨道对比度；「视频追踪」移除停靠态 `role="dialog"` 与全局 Escape 误关，合并重复的范围摘要，全部下拉框统一复用 `NativeSelect`，统一图标与几何术语并补充错误恢复指引，同时放宽两个 AI 面板的预设停靠宽度以适配窄屏工作区。

- 工作台交互工具栏新增参数 UI 提示（`x-ui-scope`、`x-ui-placement`、`x-ui-widget`）支持与服务池指纹隔离：推理插件可在模型级 `models[].params.properties` 声明参数所属提示族（`point`、`interactive_box`、`scribble`、`exemplar`）、展示位置（`primary` / 默认 `advanced`）及静态控件类型（`slider`、`segmented`、`select`、`switch`，缺省或类型不匹配时安全回退基础控件），常用参数直出工具栏快捷主区、其余参数保留在「模型与参数」，跨分区编辑仅合并当前分区字段且保持原有按后端持久化与 `exemplar` 独立阈值会话；服务池能力指纹仅在参数 Schema 注解位置忽略 `x-ui-*`，插件补齐展示提示不触发服务池失配或重建。
- 工作台交互工具栏支持按模型 `/setup` 的 `params` schema 渲染并持久化插件自定义参数（如轮廓简化容差、置信度阈值及自定义开关），并在图片交互、视频单帧交互与 exemplar 实时重算中统一透传（`exemplar` 工具自动隐藏重复的 `score_threshold` 项）；同时将交互工具栏与右侧标注详情面板中的模型能力警示条收拢为紧凑警告图标，点击后以浮层展示详情与「一键补全」操作。
- 统一全平台运行数据与缓存存放路径：无论容器部署、裸机 Host 还是 SSH 远端计算节点，均收敛到单一数据根 `YOAO_DATA_DIR`（源码开发默认 `./data`，容器内固定 `/var/lib/yoao`，直连宿主/SSH 节点默认 `$XDG_DATA_HOME/yoao` 即 `~/.local/share/yoao`）下的固定子目录（`keys/`、`capabilities/`、`control/{plugin-deployer,backend-manager}/`、`plugins/{state,instances,packages,weights}/`、`training/{slots,state}/`、`analytics/`、`host/`）与可丢弃缓存根 `YOAO_CACHE_DIR`（默认 `$XDG_CACHE_HOME/yoao` 即 `~/.cache/yoao`），取代原先分散的 `plugin-keys/`、`derived-capabilities/`、`/var/lib/yoao-plugin-control`、`/run/aap-*`、`~/.local/state/yoao-plugin-deployer`、`~/.local/state/yoao-remote-plugins`、`~/.config/yoao-training-slots`、`/var/lib/yoao-training-executor` 与 `~/.cache/ai-annotation-platform`。
- 数据库迁移合并为单个 [`0001` 基线](./apps/api/alembic/README.md)，包含插件市场、格式导入、通知、训练和远端节点的初始化。旧开发库不支持原地升级，即使版本号同为 `0001` 也须先备份，再使用独立空库安装。不要用 `stamp` 跳过建库。
- 远端计算节点一次配对、按执行位置自动选路与随机端口受限反向通道（同步更新 Python SDK 与 `YOAO-Docs`）：
  - 新增 `yoao_inference_topology_v1.remote_compute_nodes` 及 `/api/v1/admin/remote-nodes/*` 一次配对体系：首次添加或显式重新配对时核对并固定主机指纹，为目标节点生成专属受限 Ed25519 密钥对（远端 `~/.ssh/authorized_keys` 限定 `restrict,port-forwarding,permitlisten="127.0.0.1:*"`），私钥由平台经 `HKDF-SHA256`（`node_ssh_key_wrap`）加密保管并纳入主根密钥守卫（`has_encrypted_remote_node_keys()`）。
  - 远端推理部署、启停/日志/权重/卸载、上游升级与训练节点安装统一复用已配对 `remote_node_id`，彻底删除 180 秒临时 SSH 凭据库（`ssh_ephemeral_credentials.py`）、`ssh_reauth` / `reauth_preflight`、`POST /runners/ephemeral-credentials/{id}/consume` 及常规操作中的密码/私钥重填表单；主机指纹变化时立即置为 `fingerprint_mismatch` 并中止操作，直至管理员重新确认指纹。
  - 解除配对立即在本地清零加密私钥、断开关联推理/训练通道并撤销输入与训练槽位授权，同时核实远端 `authorized_keys` 清理状态，离线时明确区分本地已撤销与远端待清理（`cleanup_pending`）并提供一键清理命令。
  - 删除手工数据通道开关页与 `PUT/POST .../storage-host|authorize|disconnect`、固定端口 `18940`/`19444` 及 TTL 表单；改由模型实际执行命名空间（宿主机进程或目标容器）实测预签名对象可读性，直连可用时直接签发单对象短期只读 URL 且不建隧道，仅在直连不可达且节点已配对时自动建立操作系统分配随机回环端口（`0`）的受限反向通道，绝不自动接管无 SSH 管理权的外部服务。
- 训练器接入改为在线执行器自动发现与试训核验，移除手工清单登记与本机白名单文件（同步更新 Python SDK 与 `YOAO-Docs`）：
  - 删除 `POST /api/v1/admin/trainer-plugins`、`POST /api/v1/admin/trainer-plugins/{plugin_id}/qualify`、对应 Python SDK / CLI 命令与 `TrainerRegisterModal` 手工粘贴 `TrainerCapabilitiesV1` / 上传资格报告入口，以及 `TRAINING_LOCAL_PLUGINS_FILE`、`TRAINING_LOCAL_PLUGINS_JSON`、`local-plugins.json` 和旧 SSH 本机白名单探测。
  - 在线训练执行器（`training_executor`）支持无 Docker 本地进程模式（`TRAINING_CONTAINER_RUNTIME=none`），按次动态发现 `TRAINING_LOCAL_PLUGIN_ROOTS` 下的 `yoao-extension-manifest/v1` 本机训练器包并上报完整 `artifact_identity`（节点、目录、入口、依赖锁、`manifest.json` 与全包树摘要 `package_digest`），每次启动前在盘复算全树摘要并在文件变更时拒绝执行。
  - 平台在 `yoao_learning_v1.trainer_plugins` 固化获准的 `approved_artifact` 并在 `/claim` 与 `/previews/claim` 心跳同步 `approved_local_plugins`（节点级生效、停用即时撤销且无需重启执行器）；正式训练与预览领取均复核数据库启用态、试训证据与节点级 `approved_artifact` 摘要；前端 `TrainerContainerOnboardModal` 与 `TrainingNodeSetupPanel` 展示在线槽位运行模式与实时发现的本机训练器，无需手工填写宿主机路径或重启执行器。
- 插件市场抽屉、统一推理连接/编辑、版本化项目可用性与单次确认异步移除（同步吸收 `yolo-setup-review` 交互改进与更新 `YOAO-Docs`）：
  - 插件市场目录改为右侧双标签抽屉（`概览` / `配置`，支持深链归一化、Escape 关闭与焦点恢复），收起目录头部角色徽章与门禁计数噪音，折叠技术元数据与 CLI 命令，移除浏览器本地旧自定义目录迁移 UI 与 `yoao:plugin-market:custom-catalog:v1` 读写（不改动用户既有 `localStorage`，平台自定义目录继续跨浏览器共享）。
  - 合并 `GlobalBackendFormModal` 与 `ConnectInferenceServiceModal` 为统一连接与编辑弹窗：直连接入按 `/health` 与 `/setup` 结构化探测结果展开凭据输入并支持原地纠错；支持直连服务就地更新凭据（`PUT /api/v1/admin/ml-integrations/plugins/installations/{installation_id}/credentials`）、停流后在线调整并发/显存预算/驱逐优先级，以及折叠已通过的就绪检查项并前置模型权重审批入口；工作台空状态与项目设置直达插件市场并携带来源项目，非管理员成员仅展示联系管理员提示。
  - 官方推理安装通过 `POST /api/v1/admin/ml-integrations/plugins/deployments/resolve-target` 自动选择唯一本机目标与空闲端口，团队版通过 `GET /api/v1/plugins/manageable-projects` 仅列出当前账号有管理权的兼容项目并在项目启用部分失败时提供 `仅重试项目启用`；新增显式运行版本配置 `YOAO_EDITION`（`team` 默认 / `personal`，经 `GET /api/v1/auth/me` 返回 `edition`），个人版对已获准且兼容的推理服务按需实时对新旧项目可用而不批量写入 `project_ml_backend_pool`（显式停用仍优先）。
  - 受管实例「卸载」与外部直连服务「断开」收口为单次确认异步作业（`POST /api/v1/admin/ml-integrations/plugins/installations/{installation_id}/remove` 返回 `202`，支持去重、`GET /remove-jobs` 跨刷新展示 `正在移除` 与 `POST /remove-jobs/{job_id}/recheck` 的 `继续核对`）：立即停止新派发、后台排空在途任务后清理平台记录，断开外部直连服务绝不停止外部进程。
- 推理插件协议、单根密钥与网络策略一次切换（同步更新 `Plugin-SDK`、`YOAO-Plugins` 与 `YOAO-Docs`）：
  - 统一推理接入身份与协议：删除 `managed:<provider>`、`/api/v1/admin/ml-integrations/managed-auth`、`ML_MANAGED_BACKEND_URLS`/`ML_MANAGED_AUTH_DIR`、`registration_mode`（`external_backend` 与 `direct_plugin` 分支）以及旧令牌别名（`YOAO_PLUGIN_AUTH_TOKEN_FILE`、`ROUTE_CONTROL_TOKEN*`、`BACKEND_AUTH_DIR`、`YOLO_MANAGED_MODELS_TOKEN`、`AAP_*`）。插件运行时仅读取 `YOAO_PLUGIN_TOKEN_FILE`（仅受监督的回环本机插件可免令牌，无效文件拒启；`/health` 公开，`/setup`、`/predict`、`/control/*`、`/v1/yoao-routing/*` 共用同一令牌），并新增停流后在线修改调度参数接口 `PUT /api/v1/admin/ml-integrations/plugins/installations/{installation_id}/scheduling`。
  - 统一扩展清单：全部官方推理插件（`yolo`、`rapidocr`、`sam3`、`grounded-sam2`、`onnxtools`、`libreyolo`）与 SDK/OCI/uv 校验收口为单一分层 `manifest.json`（`yoao-extension-manifest/v1`），移除 `yoao-plugin.json`、平铺清单兼容与 `catalog-artifacts.json` 重复身份字段。 目录不再从包名和说明文档猜测插件身份、版本或能力。
  - 生产与 LAN Compose 重建 API 容器后保留原根密钥。Host 与 Compose 按职责分发凭据，不再要求手工配置插件密钥或执行器令牌。备份和恢复必须同时提供数据库导出和制品归档；缺钥、错钥或文件不配套时停止，不覆盖原密钥。
  - 彻底移除 4 组剩余插件出站白名单矩阵、`PUT/DELETE /api/v1/settings/plugins/allowlists`、`PLUGIN_LAN_POLICY_ENABLED` 与旧 `lan` 枚举：`PLUGIN_SECURITY_PROFILE` 仅保留 `default`（默认允许授权管理员接入回环与 RFC1918 内网，硬拦截元数据/链接本地/危险 IPv6/混合 DNS/3xx 重定向，公网仅限 HTTPS）与 `strict`（仅允许 `TRUSTED_INTERNAL_NETWORKS` 且强制 Bearer 认证）；高级设置仅保留存储连接器出网白名单。
- 通知渠道退出插件容器部署体系，改为平台内置出站集成（同步更新 [ADR-0217](docs/adr/0217-notification-channel-managed-deploy-and-personal-channels.md)）：
  - 飞书私信（`feishu_dm`）、钉钉企业通知（`dingtalk_dm`）、企业微信应用通知（`wecom_dm`）收口为平台内置组织出站驱动（`mode = 'builtin_org'`），超级管理员仅填写供应商必需字段（飞书 `App ID`/`App Secret`、钉钉 `AppKey`/`AppSecret`/`RobotCode`、企微 `CorpID`/`AgentId`/`Secret`）并启用即可生效，无需部署通知容器、监听端口或维护入站令牌；成员在同页绑定 `open_id`/`user_id`/`userid` 并管理事件订阅。
  - 8 种个人内置出站通道（飞书/钉钉/企微机器人、WxPusher、Server酱、Bark、Slack、自定义 Webhook）保持可用；普通成员自填的自定义 Webhook 与自建 Bark 地址在保存、验证与实际投递统一执行公网 HTTPS 与拨号 IP 固定校验，不再依赖人工域名白名单。
  - 删除 `yoao-notification-channel/v1`、`direct`/`managed` 通知服务模式、4 项通知容器部署动作、2 项通知服务出站白名单（`notification_channel_host_allowlist` / `notification_channel_allow_insecure_http_hosts`）、`NotificationChannelConnectModal` 与 `NotificationChannelDeployModal`、`POST /api/v1/admin/notification-channels` 与 `POST /api/v1/admin/notification-channels/{channel_id}/retire`；升级时结清旧待投递作业并保留成员绑定、订阅与历史投递，旧官方渠道标为待重新授权且不复用旧入站令牌。
- 格式适配器插件统一为 `yoao-format-adapter/stdio-v1` 按作业子进程/沙箱协议，移除格式 HTTP 接入全链路：
  - 官方 `LabelMe JSON` 格式适配器改为在「插件市场」一次点击启用并通过断网受限子进程按需运行，无需 Docker、长驻进程、监听端口、Bearer 令牌或系统加密密钥；大体积（> 32 MiB）导入导出改为流式 NDJSON 分块与受限媒体句柄传输，并继续冻结 `installation_id`、`revision` 与 `artifact_sha256` 制品摘要。
  - 新增「安装格式插件包」弹窗，支持管理员通过本地归档上传或 URL 暂存预检并固化不可变第三方格式制品；第三方格式仅在可证明断网、只读包、限资源隔离环境（宿主机 `bwrap` 或在线宿主 Deployer Runner 临时容器）执行，隔离不可用时直接拒绝（`503 format_adapter_isolation_unavailable`），不退回裸进程。
  - 删除格式 HTTP v1/v2 协议、`RemoteFormatAdapter`、`FormatAdapterConnectModal`、`FORMAT_ADAPTER_ENCRYPTION_KEY`、`FORMAT_ADAPTER_*_ALLOWLIST` 三项系统出站白名单及 `/api/v1/admin/format-adapters/{connect/inspect,probe}` 等旧 HTTP 管理接口；升级时自动停用旧 HTTP 记录并保留历史导入作业事实。

### Added

- 平台共享自定义插件目录持久化与旧本地目录迁移：
  - 新增 `GET /api/v1/plugins/custom-catalog`（全登录角色并行只读，固定 `third_party` 投影，不含凭据或敏感参数）、`POST /api/v1/admin/plugins/custom-catalog` 与 `DELETE /api/v1/admin/plugins/custom-catalog/{catalog_id}`（仅超管、显式挂载于 `/api/v1/admin/plugins`、支持 `expected_revision` 乐观并发、审计日志与官方/内置标识冲突拦截）；同步 `infra/docker/{m2b-runtime-grants,ordinary-runtime-verify,module-data-grants}.sql` 最小权限授权。
  - 停止将无账号归属的 `localStorage`（`yoao:plugin-market:custom-catalog:v1`）作为当前插件目录，改为仅向超级管理员提供手动「预览并迁移旧目录记录」弹窗（支持部分勾选、冲突修订覆盖重试，仅清理服务端已确认且本地未变更的条目，不自动上传也不向普通角色展示）；区分 `catalog_id`、`manifest.plugin_id` 与 `extension.format_id`，确保自定义格式卡片准确匹配运行态状态且个人主题仍严格隔离于账号偏好。
- 本机 GPU 推理插件跨宿主机重启无人值守恢复与三态治理（前向 Alembic 迁移 `bo0573`，详见 [ADR-0180](docs/adr/0180-installable-inference-plugins.md)）：
  - **节点独立身份与期望状态治理**：为部署节点新增独立配对凭据（`/api/v1/admin/plugin-deployments/nodes/{pair,revoke}`）、安装级 `desired_state`（`running` / `stopped`）与单调递增 `intent_revision`（`POST /api/v1/admin/ml-integrations/plugins/installations/{id}/desired-state`），以及本地收据与控制面的 `host_boot_id` 采集；管理员手动停止的实例在宿主机重启后保持 `stopped` 不再拉起。
  - **跨宿主机重启离线终止证明与路由收口**：GPU 仲裁器与路由层新增 `host_reboot` 与 `legacy_host_reboot_takeover` 离线终止证明路径，强制越过 `token_expiry_high_water` 令牌高水位围栏，定向结清目标后端旧代次 Redis 残留租约而不影响同卡其他后端，并安全收口旧 `boot_id` 下的 `uncertain` / 过期 `reserved` / SAM3 `tracker` 作用域。
  - **驱动升级自动重验与池快照还原**：SDK 支持从已退出容器归档旧身份、原位重建候选并按恢复前快照精确还原服务池 `pool.enabled` 与成员 `member.traffic_state`；宿主机 NVIDIA 驱动版本变化时对同镜像自动重跑 `qualify`，未变化时不启动额外核验容器。
  - **安装级非阻塞并发恢复、三态界面与存量一次性接管**：部署队列将恢复互斥细化至 `(installation_id, gpu_resource_id, host_port)`，支持有界指数退避（5 秒至 5 分钟、15 分钟最多 5 次，等待依赖不扣减次数）与崩溃幂等续办，单实例阻塞或退避不影响同节点其他 GPU 实例及只读日志查看；插件管理页新增期望状态、实际运行态与恢复阶段三态展示，并为缺少历史 `host_boot_id` 的存量离线容器提供只读预检与 `super_admin` 一次性受审计接管入口。

- 主开发环境存储配置保护与故障恢复工具链（`scripts/ops/development-restart.py`、`scripts/ops/primary_dev_storage_guard.py`、`scripts/ops/primary_dev_db_probe.py` 与 `infra/systemd/` 模板）：
  - 在 `apps/api/app/services/storage_identity.py` 提取不依赖 `app.config.settings` 的纯内置存储位置校验（由 `original_sources.py`、`managed_s3_target.py` 与只读数据库探针共用），并在 `docker-compose.yml` 的 `x-celery-env` 补齐 `MINIO_USE_SSL` 与 `ML_BACKEND_STORAGE_HOST` 透传（保持 `celery-worker-jobs-recovery` 隔离）。
  - 扩展主检出维护入口支持全量只读存储漂移诊断（`--check` / `--json`，同时核对数据库权威身份、systemd drop-in、叶子进程 `/proc/<pid>/environ`、Compose 展开与运行容器实况）、普通更新漂移拦截、显式非密钥配置代次修复与安全回退（`--repair-storage-config` / `--rollback-storage-config`）、冷启动 `Linger`/`FreeBind=yes`/基础容器自启与两步通道就绪校验（`--install-host-guard` / `--ensure-channels`），以及基于受限 `0600` 只读 API Key 的存量原图、Web `/minio` 代理与 Worker 容器内读通性验收（`--verify-stock-data`）和无密钥维护回执。
- 全模态数据集接入与存储管理体验升级（前向 Alembic 迁移 `bo0572`，详见 [ADR-0220](docs/adr/0220-multimodal-dataset-source-intake-and-execution-ownership.md)）：
  - **全模态 `DatasetSource` 后端闭环**：新增 `GET /api/v1/dataset-sources/capabilities` 权威能力表与只读 `GET /api/v1/storage-locations/{location_id}/scan-nodes` 扫描节点自动发现接口，`POST /api/v1/storage-connections` 同步返回服务端核验的 `location_id`；将图像、视频（5 GiB）、3D 点云（512 MiB，支持 PCD/PLY/BIN/LAS）与多模态（`lidar/` + `camera/` + `calib/` 增量 Scene 组帧与多视角相机授权读取）统一纳入受控目录、S3 兼容存储、合资格 SFTP 与站点 Agent（`extended_reads` 能力协商）的 `reference` 与 `managed_copy` 链路，并支持视频引用派生播放、Worker 分段续租围栏以及首次人工确认入库后的延迟 24 小时 `pure_additions` 定时同步交接。
  - **统一新建与追加向导及共享来源体验**：新建向导重构为「基本信息（定模态与坐标系）→ 接入方式（多文件/ZIP/挂载存储源）→ 传输或预检」，追加数据自动继承既有模态与坐标系；收敛数据集顶栏、空态与仪表盘入口为单一「新建数据集」，移除独立「接入服务器目录」弹窗、旧版手填连接器 Tab 与跨页 `sessionStorage` 草稿恢复区（保留后端 `POST /api/v1/datasets/{dataset_id}/import-from-connection` 与 SDK 契约）；共享来源表单自动隐藏并静默绑定单在线节点，按模态生成大小写无关格式胶囊，右侧内联懒加载目录树与原地二级弹窗新建 S3/SFTP/受控目录连接；首次扫描自动只读预检并提供纯新增「确认入库（N 项）」直通按钮。
  - **存储管理角色分层与界面规范收口**：`/storage` 将日常「存储位置」「视频资产失败」向两类管理员开放，将「站点与 Agent」「用途映射」「迁移准备」「平台对象占用」收归 `super_admin` 并在直访 URL 时阻断无权查询；清理嵌套卡片边框与旧表单间距样式；修复 `/datasets?location_id=...` 筛选标签硬编码「指定位置」，改为展示真实存储位置名称。
  - **并发读取与引用守卫可靠性修复**：修复工作台首帧加载或快速切换引用视频任务时 `POST/DELETE /lock` 与 `GET /original-identity` / `POST /original-playback` 并发碰撞触发的 `409 content_busy`（`reference_task_guard` 拆分为无锁 I/O 预检加短时 `Task` 锁复核，锁生命周期端点降为 `FOR SHARE`；原件身份与播放准备端点改用 3 秒有界 `FOR SHARE` 等待；前端 `originals.ts` 与 `originalVideo.ts` 仅对瞬时 `409 content_busy` 做短退避重试），并同步修正引用视频回源暂存槽释放时机、工作台引用非图像模态分流与站点 Agent 默认限制下的 `extended_reads` 能力协商。

- 深化工作台 WebGPU 统一渲染架构与桌面直读前置能力（见 `ADR-0219`）：
  - **双域单一 `GPUDevice` 与 3D 零回读显存共享**：收敛生产环境全部 WebGPU 设备创建至统一运行时并注入 `THREE.WebGPURenderer`（保留 MSAA 与跨域 30 秒冷却熔断），将光栅掩码形态学计算迁入共享设备调度；3D 点云渲染、八叉树解包与框拟合共用 `vec4<f32>` 显存，常规视口细化实现零强制 `mapAsync` 回读，并在设备丢失后通过保留的源描述符与压缩节点在 CPU 侧无损恢复视角、选中态与编辑能力。
  - **多相机 GPU 投影与视频硬件拾取闭环**：将 3D 环视相机点云与 3D 框线框投影迁入 `TypeGPU` 单次 Render Pass（直绑共享点位缓冲、解除 10,000 点 CPU 上限、支持 `NEAR_PLANE_Z = 0.1` 近平面裁剪及无 React 重渲染 60 fps 框拖拽联动），多路缩略图复用单一离屏目标并在无 WebGPU 时保留 2D 回退；视频工作台修复矢量与掩码 `startingPickId` 冲突并接入 `GpuR32UintPicker`（播放态零全图 `prepareHover` 读回、暂停态精确命中与带孔穿透拾取）。
  - **独立 2D/视频渲染 Worker 与版本化帧呈现协议**：解耦渲染核 DOM 依赖并建立 `workbenchRender.worker.ts` 与解码 Worker 直连 `MessageChannel`（有界背压与确定性 `VideoFrame` 释放、可选 `SharedArrayBuffer` 视口快照、设备丢失/回退 WebGL2 时通过 `canvasKey` 确定性重建画布）。
  - **可插拔资产传输层与离屏视觉回归 Oracle**：新增按读取类型校验的 `assetTransport.ts`（支持来源校验的 `yoao-asset:` 传输扩展、零 Web 凭据转发及跨内存/OPFS/在途请求的同步代次撤权）与 `crossOriginIsolation.ts` 能力探测；新增 `pnpm --dir apps/web gpu:visual-oracle` 6 组确定性黄金帧回归套件。
- 工作台快捷键面板新增账号级匹配模式。默认按字符识别，也可切换到物理键位模式，按美式键盘位置录制和使用可改绑命令。管理页搜索与侧栏跟随该设置，切换模式会保留现有改绑和停用项。
- 支持先安装带按需权重清单的 RapidOCR、YOLO 独立 uv 服务，再在实例详情选择模型规格、确认许可并下载。目标机核验并复用已有文件。撤销授权后，对应规格不能再通过平台推理。
- 独立 uv 服务启动时核对 GPU 并测试显存释放，首次使用所选模型时再验证模型卸载。未通过检查不会回退到 CPU。
- 在插件市场为远端推理实例和训练节点单独授权受限 SSH 通道。推理端实际读到探测数据、训练端另通过控制请求后，页面才显示已连接。切换转发端口不必重启正在训练的进程。

- 重构插件安装、部署、上游更新与宿主机运行闭环（前向 Alembic 迁移 `bo0567`、`bo0568`、`bo0569`，覆盖地址直连、本机一键 Docker / 独立 uv 环境、免预装远端 Runner 的按需 SSH 安装、手动与离线交付包、上游更新与失败自动回滚、训练节点自动配置、训练器真实试训核验及宿主机自定义目录/端口与受限远端数据通道）：
  - **地址直连与真实 LAN 档位**：合并旧直连弹窗为统一 `ConnectInferenceServiceModal`，新增 `POST /api/v1/admin/ml-integrations/connect/inspect`、`POST /api/v1/admin/ml-integrations/connect` 与 `POST /api/v1/admin/ml-integrations/registry/{id}/disconnect` 及前向迁移 `bo0567` / `bo0569`，支持输入 `IP:端口` 自动识别协议与能力、按需认证（插件 `401/403` 不登出平台会话、不降级匿名）、中断续办项目绑定、试跑直达 `/projects/:id/preannotate` 与无侵入解除连接；新增 `PLUGIN_SECURITY_PROFILE=lan` 与 `PLUGIN_LAN_POLICY_ENABLED` 真实档位语义（升级默认保留原严格策略），模型市场收口为仅编辑既有实例。
  - **本机一键容器与独立 uv 环境**：引入受限部署器凭据 `PLUGIN_DEPLOYER_RUNNER_TOKEN_FILE`（隔离给 API 与 `plugin-deployer`，普通 Celery Worker 不可读取），实现非 root Runner 预检、自动空闲端口/GPU 选择、CUDA 无卡拒绝不静默降级 CPU、卸载后残留核查与脱敏日志查看；前向迁移 `bo0568` / `bo0569` 与 `yoao._plugin_uv` 新增 `uv_venv` 模式，持久化类型化 OS 进程身份（`pid`/`pgid`/`start_ticks`/`launch_generation`/`lockfile_sha256`）并在依赖锁未变时跳过重建、拒绝旧代停止指令并完整释放 GPU 显存。
  - **按需 SSH 安装与离线交付**：新增 `POST /api/v1/admin/plugin-deployments/ssh/fingerprint`、内存单次 TTL 凭据库与固定动作 SSH 部署器（优先按摘要或远端镜像 ID 零字节复用已有镜像，其次远端直拉，否则流式 `docker save | docker load`，支持非交互式 `uv` 路径探测、非 root 容器用户映射与分方向连通性报错，安装完成后立断 SSH）；新增 `POST /api/v1/admin/plugin-bundles/manual-plan` 与 Runner 组装的 `/api/v1/admin/plugin-bundles/exports`（支持容器与 `uv_venv` 断网启动、受限权重未确认阻断与非完整标注、完整 `SHA256SUMS` 校验且不含平台凭据）。
  - **上游跟踪与回滚安全更新**：新增 `/api/v1/admin/plugin-deployments/updates/{status,check,{id}/policy,{id}/apply}` 与实例详情更新分区，分开展示上游可用、已安装与实际运行版本及摘要，支持 `notify_only` / `auto_compatible_idle` / `follow_dev` / `pinned` / `external_manual` 策略；兼容更新自动沿用同摘要已审批权重清单，候选实例经固定样本真实推理验证后执行单次切流与项目服务池迁移（`bo0569`），试跑失败自动回滚保留原项目流量、同摘要自动跳过不重复传输（覆盖本机与远端 SSH 容器/`uv_venv`）。
  - **训练节点自动配置与真实试训核验**：新增 `/api/v1/admin/training/nodes/{,provision,{id}/revoke}`，支持本机、手动与非 root 远端用户 SSH 自动探测安装，按节点、用途（`training` / `preview`）与物理设备槽位签发受限令牌（强制拦截跨槽领取与撤权令牌、保证每节点唯一 CPU 预览与独立状态目录、租约签发密钥留在平台）；容器与可信本地包（`local_process`）训练器接入统一复用 `yoao-trainer/v1` 执行 `validate-config` 与禁网只读固定样本真实 `train`（`bo0569` 统一函数归属与升级保留，试训零可发布产物、失败可原地重试），训练产物支持候选试用、授权发布与安全退役，切版与退役均检查在途训练任务。
  - **宿主机可移植运行、权重缓存复用与受限 SSH 数据通道**：`scripts/ops/yoao-host.py` 支持非仓库目录、非 root 普通用户与自定义端口启停重启并保持数据连续性；新增 `PluginArtifactCache` 跨兼容版本共享权重、离线重启复用与引用计数安全回收；新增面向仅出站 SSH 节点的受限推理与训练数据转发通道（仅暴露目标输入并阻断越权路径与额外 LAN 端口，支持冻结清单零重复传输缓存命中、`Range`/`Upload-Offset` 断线续传及超租约停工后的检查点断点续训）。

- Python SDK 与 CLI 补齐推理就绪清单、GPU 账本重置与数据集媒体回填状态查询接口：`client.ml_diagnostics.inference_readiness()`（`yoao ml-diagnostics inference-readiness`）、`client.ml_diagnostics.reset_gpu_arbiter_ledger()`（`yoao ml-diagnostics reset-gpu-ledger`）以及 `client.datasets.get_backfill_media_status()`（`yoao datasets backfill-media-status`），同步更新 `packages/python-sdk/api-coverage.toml` 与离线操作目录。

- 升级「执行预标」页与 `predict-test` 单任务实时试跑闭环：
  - 后端 `POST /api/v1/projects/{project_id}/ml-backends/{backend_id}/predict-test` 新增向后兼容的可选临时配置请求体（`model_id`、`task`、`model_variants`、`params`、`prompt`、`class_filter`、`box_threshold`、`text_threshold` 与视频单帧 `frame_index`），透传未保存配置执行无副作用实时推理，并返回归一化前端渲染图形（`normalized_items`）及 `wall_time_ms`、`inference_time_ms`、`model_version`、`cache_hit` 等诊断字段。
  - 项目「执行预标」工作区升级为左配置扁平分区加右侧 Sticky 实时试跑与执行摘要面板：支持从勾选范围随机抽样或「换一张」预览单张图片或视频首帧、一键实时试跑看框/多边形/掩码叠加、拖动置信度滑块本地即时重筛候选、在类别白名单与摘要中展示模型类别到项目类别的同名/别名命中对照与 0 命中预警，并将主操作按钮固定在右侧摘要底栏（窄屏自动吸底）。

- 工作台「类别面板」支持项目负责人与超级管理员直接快捷新增类别（覆盖 2D 图像、视频、3D 点云与多模态 2D 相机画布面，支持多工具单位切换、同工具重名校验与零延迟颜色同步，无需跳出工作台或中断当前视频帧与视口状态）；同时修正类别面板 0 类别空态文案。

- 优化推理插件运维与排障体验：
  - 新增 `GET /api/v1/admin/ml-integrations/inference-readiness`（5 项中文就绪检查：容器与端点连通性、模型权重资产审批、显存自动调度与准入、服务池路由状态、临时推理存储桶版本控制）与 `POST /api/v1/admin/ml-integrations/gpu-arbiter/resources/reset-ledger`（一键清理旧显卡账本并触发收敛），并在部署节点自检中前置提示 `observe` 仅监控模式阻塞。
  - 在插件市场实例详情与「部署与启动」页签统一展示 5 项推理就绪检查清单与白话显存调度状态（将 `observe` / `enforce` 统一展示为「仅监控（不签发凭证）」/「自动调度（已生效）」，底层参数折叠展示），同时将 `gpu_admission_denied`、未审批权重资产、服务池不可用等推理错误翻译为带操作指引的中文提示。
  - 收口模型市场与插件市场信息架构：移除模型市场侧边栏重复的「运行时观测」入口并将 `/model-market?tab=runtime` 重定向至插件市场实例治理视图；视频逐帧预标注配置页同步展示项目生效的视频抽帧采样策略。

- 格式适配器插件新增 `yoao-format-adapter/v2` 协议支持（前向 Alembic 迁移 `bo0560`，与既有 `yoao-format-adapter/v1` 双版本兼容，见 `ADR-0218`）：`/setup` 支持声明 `group` / `group_label` / `group_description`、导入可接受文件类型 `import.accept` 及分方向 JSON Schema 选项（`import.options` 与 `export.options`）；`/export/render` 响应支持返回 `media_layout: [{task_id, path}]`，由平台宿主核验归档路径与字节/临时配额后安全嵌入对应原图至导出 ZIP；插件治理详情页同步展示 v2 分组、文件类型与分方向选项预览，官方 `LabelMe JSON` 插件同步升级至 `yoao-format-adapter/v2`（导入仅展示 `ignore_unsupported_shapes` 并过滤 `.json`，导出按 `LabelMe` 分组仅展示 `include_images` 选项）。
- 浏览器和 Python SDK 支持数据集大文件分片续传。单文件达到 32 MiB 后按 8 MiB 校验并传输，浏览器重新选择原文件即可补传缺片。SDK 和 CLI 可指定断点目录。
- 优化通知渠道插件安装体验，新增受管容器一键部署、8 种纯个人免部署通知通道以及钉钉/企业微信官方插件：
  - 插件市场拆分组织运维与个人订阅心智：非超管隐藏通知渠道「部署与启动」标签页并直接进入「我的接收与订阅」，支持单页完成绑定、测试核验与一键开启 6 项常用业务提醒，并在卡片与详情页实时展示已订阅事件数（`enabled_event_count` / `total_event_count`）；超管接入弹窗前置检查 `NOTIFICATION_CHANNEL_ENCRYPTION_KEY` 并支持一键将私网主机加入白名单。
  - 新增受管通知渠道容器部署动作（`deploy_notification_channel_container`、`start_notification_channel_container`、`stop_notification_channel_container`、`retire_notification_channel_container`）及 `extension.config_schema` 契约；部署队列采用加密暂存并在 Runner 领取后立即擦除明文密钥，宿主机 Runner 以 `0400` 只读密钥文件与加固非特权容器拉起插件并自动完成 `/health` 探测与平台注册。
  - 前向 Alembic 迁移 `bo0558` 引入 `mode = 'builtin_personal'` 与每用户加密凭据存储及独立限流（`next_dispatch_at`），内置 8 种纯个人零部署公网 HTTPS 通道（飞书机器人 Webhook、钉钉机器人 Webhook、企业微信群机器人、WxPusher、Server酱、Bark iOS、Slack Incoming Webhook、自定义 HTTPS Webhook，默认种子为 `disabled`，由超管一键开启）；新增 `PERSONAL_NOTIFICATION_EGRESS_HOST_ALLOWLIST` 仅放行自定义公网 HTTPS 域名，底层强制 IP 绑定并阻断私网、回环、云元数据与重定向。
  - 新增官方组织级钉钉企业应用通知插件（`yoao-dingtalk-dm`）与企业微信自建应用通知插件（`yoao-wecom-dm`，兼容企业微信「微信插件」合规直达个人微信），并为 `feishu-dm` 补齐 `config_schema`。
- 支持从官方插件仓库远程同步与更新插件目录信息（`GET /api/v1/plugins/catalog`、`POST /api/v1/plugins/catalog/sync`）：
  - 后端按配置仓库（默认 `YOAO-Labs/YOAO-Plugins`）动态发现五类扩展插件，离线校验清单、`tokens.json` 主题对比度及图标安全边界，锁定精确提交 SHA 与整包 SHA-256 并原子写入本地缓存；同时放行官方主题扩展的 `theme.light` / `theme.dark` / `wcag-aa` 能力标识。
  - 插件市场顶部与插件详情页新增「从仓库更新」/「远程更新信息」操作，支持官方目录一键远程同步与第三方 URL 插件按源地址刷新元数据，同步结果实时覆盖目录、详情页文档与全局主题宿主。

- 全面优化多节点插件容器部署闭环（端口自动回收与占用探测、标签一键解析不可变摘要、前端可控镜像构建、表单记忆重试与远端节点自检接入）：
  - 前向 Alembic 迁移 `bo0555` 将 `public.ml_backend_registry (url)` 唯一约束升级为排除 `retired` 插件状态的部分唯一索引；`scripts/ops/plugin-deployer-runner.py` 在部署失败时实时捕获容器错误与尾部日志、自动清理未激活容器并撤销平台预留释放端口（不再死锁节点队列），同时将 `qualifying`（GPU 资格校验）与 `activating`（容器激活）拆分为独立阶段，并在心跳中上报本机实际占用端口、Docker 私有仓库信任列表及已缓存/私仓插件镜像清单。
  - 新增 `POST /api/v1/admin/plugin-deployments/resolve-image`、`POST /api/v1/admin/plugin-deployments/nodes/{deployment}/check` 与 `POST /api/v1/admin/plugin-deployments/nodes/{deployment}/onboard`（仅限超管），支持输入 `repo:tag` 一键查询 OCI Registry V2 锁定不可变 `@sha256` 摘要并解析 `io.yoao.plugin.manifest` 元数据、实时自检节点私网白名单/GPU Arbiter/跨主机媒体存储/Docker 私有仓库配置并一键放行私网白名单。
  - 新增 `build_plugin_image` 受控镜像构建任务（`scripts/ops/plugin_image_recipes.py`、白名单源码根目录 `--allowed-build-roots` / Git 主机 `--allowed-git-hosts` / 推送仓库 `--build-push-registries`）与前端 `PluginImageBuildModal` 弹窗（支持官方插件目录、白名单本地源码与 Git 仓库，自动注入平台匹配 SDK 与标准受管清单，实时流式展示构建与推送日志并在完成后一键跳转部署）。
  - 推理/训练器部署弹窗新增节点已有镜像快捷选择、自动避开已占用端口、选择 GPU 自动勾选资格校验、按插件记住表单草稿与失败任务「修改参数并重试」，并新增远端 GPU 节点一键引导脚本 `scripts/ops/bootstrap-remote-deployer.sh`。
  - 新增 `DELETE /api/v1/admin/plugin-deployments/jobs/{job_id}` 与 `POST /api/v1/admin/plugin-deployments/jobs/prune`（仅限超管，禁止删除运行中及 `requires_inspection` 任务），插件详情页「当前插件的容器部署与构建记录」按插件隔离展示并支持单条删除、批量清理失败记录与清空已结束记录。
- 升级宿主机插件部署器支持多节点远程部署、实时流式日志与阶段进度动画：
  - 后端队列（`apps/api/app/services/plugin_deploy_operations.py`）与 API（`GET /api/v1/admin/plugin-deployments/status` 及新增仅限超管的 `POST /api/v1/admin/plugin-deployments/runners/{heartbeat,claim,jobs/{job_id}/progress}`）支持多台在线宿主机节点按节点隔离注册、并发领取与待核查锁定，并记录带 `seq / phase / stream / line` 的实时流式部署日志（对非超管保持脱敏隔离）；受管容器启停自动路由到目标所属节点。
  - `scripts/ops/plugin-deployer-runner.py` 新增 `--transport http` 独立远程模式（无需共享目录、无需 `apps/api`，仅依赖 `yoao` SDK 与 Docker 即可在远程宿主机运行）与 `docker pull` 逐行流式日志上报，并修复带端口镜像仓库主机白名单校验与 CUDA 激活 503 单次探活重试。
  - 前端插件市场容器部署弹窗新增多节点在线状态与目标部署节点切换（自动联动允许镜像仓库、端口池与 GPU 槽位）、内置远程节点 `--transport http` 命令生成器、支持「全部输出 / 阶段摘要」与自动滚底的实时部署日志台、插件详情「最近容器部署任务与日志」回看表，以及 3D 堆叠卡片与 Bayer 点阵流光进度的 `DeploymentProcessDeck` 部署动画（完整适配亮/暗主题与减弱动态效果偏好）。
- 扩展「系统设置 > 高级设置」运行时可调参数与部署基线视图（前向 Alembic 迁移 `bo0554` 扩展 `yoao_settings_v1`）：
  - 在原有 14 项系统设置基础上新增 23 项运行时动态生效参数（共 37 项可调参数，含 8 组出网白名单），覆盖登录令牌有效期、注册邮箱验证、Turnstile 人机验证与登录失败窗口、通知渠道地址验证限流、超大图金字塔自动生成/冷却/签名链接/批量上限/回收宽限、视频派生缓存保留/分段编辑锁/跟踪软超时、逐帧预标帧数/分段/目标框/软超时、模型探活超时、训练心跳超时、审计日志保留月数与任务工时事件异步开关，并全部接入对应 API、服务与 Worker 真实消费链路。
  - `GET /api/v1/settings/system` 新增只读脱敏 `runtime_baseline` 清单（49 项环境变量锁定参数，覆盖核心存储、上传与导出、图像瓦片与视频转码、GPU 仲裁与路由、任务队列及安全运维基线），便于在管理后台统一检索核对当前生效配置且不暴露任何密钥。
- 插件市场升级分级启停、系统出网白名单与受控宿主机容器部署闭环：
  - 新增 `GET/PUT/DELETE /api/v1/settings/plugins`（前向 Alembic 迁移 `bo0553` 扩展 `yoao_settings_v1`），在「系统设置 > 高级设置」集中管理推理私网/回环、格式适配器、通知渠道及插件目录 URL 源（`PLUGIN_CATALOG_SOURCE_HOST_ALLOWLIST`）共 7 项插件出网白名单（数据库覆盖优先、环境变量回退，保留链路本地/多播/保留段 SSRF 硬拦截）与加密密钥/训练器运行就绪态检查。
  - 新增 `project_admin` 插件启动权限与脱敏运行态视图（`GET /api/v1/plugins/instances`、`POST /api/v1/plugins/instances/{extension_point}/{instance_id}/start` 及 `/plugins`「已部署实例」页签），物理剥离内网地址、访问令牌与容器标识；项目管理员仅可启动已通过超级管理员部署与安全核验的插件实例，停用、退役与安全治理仍由超级管理员独占。
  - 新增受控宿主机插件部署队列（`PLUGIN_DEPLOY_OPERATIONS_DIR`、`apps/api/app/services/plugin_deploy_operations.py`、`GET/POST /api/v1/admin/plugin-deployments/*`）与宿主机执行器 `scripts/ops/plugin-deployer-runner.py`（API 永不挂载 Docker Socket），支持在具体插件详情页的「部署与启动」页签内可视化部署 `@sha256:` 固定摘要推理容器、启停退役既有受管容器，以及自动执行训练器容器断网 `describe -> register -> smoke-qualify` 接入流程。
  - 为插件目录卡片、「我的已启用」、「已部署实例」、「平台实例治理」表格及插件详情页统一提供独立的开启/关闭 `Switch` 开关（与「使用 / 绑定 / 部署与启动」动作清晰分离），并将顶栏「从 URL 安装」与「注册平台插件」合并为单一「添加插件到目录」入口（支持 URL 预检导入与手动录入目录清单，仅加入目录不直接启动服务）；真实部署与端点接入统一收口至各插件详情的「部署与启动」页签，并按扩展点与部署方式拆分为专用弹窗（直连推理、训练器清单、格式适配器、通知渠道、推理容器部署、训练器容器自动接入与任务进度视图），去除通用类型切换器。
- 新增全角色可见的三层插件市场（`/plugins`，侧栏「系统与设置 > 插件市场」）：
  - 全部角色均可浏览内置版本化目录（收录 `YOAO-Plugins` 10 款官方插件与 3 款 `yoao-theme/v1` 声明式外观主题），点击卡片直达 `README` 文档与声明式清单标签详情页，并支持通过第三方 Git/清单 URL 离线安全预检（`POST /api/v1/plugins/inspect-url`）检出扩展。
  - 个人作用域支持按账号持久化与跨设备同步的声明式外观主题（`UIPreferences.active_theme_plugin` / `custom_url_plugins`，经全局 `<ActiveThemePluginHost />` 生效且不污染画布数据色），以及个人外部通知渠道地址绑定、发送验证与通知偏好面板按事件 `external_channels` 推送开关。
  - 新增全角色脱敏目录状态聚合接口 `GET /api/v1/plugins/catalog-status`，超级管理员可在「平台实例治理」统一注册、探活、审批资产、核验训练器冒烟报告、调限流与启停退役推理、训练器、格式适配器与通知渠道四类后端插件实例，非超管角色彻底隔离内网地址与凭据信息。
- 3D 多模态工作台新增完整 2D 相机标注与跨视角联动工作流：主画布顶栏新增「3D 点云」与各相机原生 2D 页签，支持一键切换或开启「3D | 2D」同步分屏（`Alt+S` 开关、`Alt+\`` 切换激活画布、窄视口自动收拢）；相机 2D 画布（`Camera2DStage`）支持 2D 边界框、旋转框、多边形、折线与关键点独立绘制、3D 投影框半透明联动叠显（支持点击一键固化或关联/解绑至 3D 轨迹）以及按表面隔离的 2D 撤销/重做（`Ctrl+Z`）；左侧工具栏与顶部 `TrackContextBar`支持相机归属独立 2D 轨迹的「单帧 / 轨迹」切换、空帧粘轨迹续画与`Esc` 脱离。
- 3D 多模态场景时间轴、跨帧作业与数据导入导出全面支持相机 2D 标注：场景播放栏（`ThreeDPlaybackDock`）在连续切帧与播放期间保持当前相机/分屏视角，目标帧缺失该相机时自动回退至 3D 并提示，同时在时间轴与折叠进度条叠加展示当前相机的逐帧 2D 标注密度；右侧「标注详情」与「轨迹操作」面板支持 `3D 轨迹` / `<相机名> 2D 轨迹` 模态徽章、点击直达对应相机视图、多相机覆盖矩阵与 2D 选中卡，跨帧传播与区间插值新增「传感器作用域」选择（`仅 3D` / `仅当前相机 2D` / `3D + 已固化相机 2D`）；标注导入导出补齐原生 JSON 多模态字段无损往返与 `coco-multicamera` 导出格式。
- 2D 图片场景全面接入一等 `SceneTrack` 轨迹模型与跨帧作业体系：`bbox`、`rotated_bbox`、`polygon`、`multi_polygon`、`keypoint` 五类 2D 几何统一支持跨帧身份、存在区间与可撤销生命周期命令（拆分 / 合并 / 标记缺席 / 恢复出现 / 终止 / 撤销与诊断，相机投影 2D 框继续归属对应 3D 轨迹，`polyline` 与 `raster_mask` 保持单帧），并新增 2D 批量邻帧延续（`Ctrl+Shift+←/→`）、2D 区间插值（支持 `bbox` 线性、`rotated_bbox` 最短弧角与 `keypoint` 逐槽插值，多边形明确返回 `422`）、`scene_cross_frame` 跨帧异步作业类型（3D 保持 `point_cloud_cross_frame`）及幂等历史数据回填迁移。
- 3D 场景与图片场景左侧工具栏（`ToolDock`）统一新增「单帧 / 轨迹」作用范围切换（`Alt+T` 切换，保留 `B`、`G/R/T`、`B/W/P/F` 及图片 `Alt+1–4` 既有快捷键，非场景单图不变），支持 `POST /api/v1/tasks/{task_id}/annotations` 显式传入 `temporal_scope`（`frame` / `track`）与粘轨迹 `track_id` 续画（顶栏显示「粘轨迹」提示并支持 `Esc` 脱离）。
- 3D 场景与图片场景工作台全面对齐视频工作台时序交互语言：新增共享单行 `TrackContextBar` 轨迹上下文栏（展示 `#N` 轨迹号、关键帧/派生状态、上/下边界跳转及内联延续/插值/轨迹操作/播目标快捷动作）、统一右侧标注详情三分组结构（`AI 待审 / 人工 / 轨迹` + `全部 / 当前帧` 筛选与 `#N` / `关键帧` / `派生` 徽章）、左侧任务队列场景与 `F{n}` 帧号标识、图片场景邻帧幽灵参考框（非场景单图自动隐藏）、图片场景右键跨帧延续菜单以及 `GET /api/v1/tasks/{task_id}/scene-timeline` 逐帧 `class_counts` 统计以驱动时间轴「标注」类别分轨。
- 3D 跨帧异步传播任务（`point_cloud_cross_frame`）支持三档冲突策略 `conflict_policy`（`skip_existing` 跳过已有、`overwrite_derived` 仅原地覆盖派生框并保护关键帧与导入样本框、`overwrite` 原地覆盖全部未锁定框且在工作台要求二次确认），原地更新目标 3D 框几何并保留框 ID、评论、目标帧属性与关联 2D 相机框；同步补齐任务锁保护、同帧重复轨迹保护、Worker 重投幂等、逐框 `AuditLog` 记录、`retry-failed` 策略继承及 Python SDK/CLI 与 3D 跨帧任务中心覆盖计数展示。
- 图像、视频、掩码与 3D 点云工作台新增跨模态统一 WebGPU 媒体计算与渲染引擎（`ADR-0214`）：图片、超大图金字塔与 3D 相机投影面板通过 WebGPU 计算着色器（及无 WebGPU 环境的 WebGL2 回退层）实时执行隔离式 `8×8` CLAHE、Gamma、亮度/对比度/反色及 16-bit 窗宽窗位与多波段遥感拉伸，不再阻塞主线程或污染标注语义色；视频工作台在 WebCodecs 精确帧与播放态下直连 `GPUExternalTexture` 零拷贝底图并确定性回收 `VideoFrame` 句柄；二维画布采用底层 GPU 实例化已提交矢量/32-bit 位打包稀疏掩码加离屏 `r32uint` 硬件拾取、顶层薄 `react-konva` 活动编辑层的双层架构，在万级对象密集场景下保持流畅平移缩放与原有手柄吸附/切割手感；3D 点云工作台新增 `aap-pointcloud-lod/v1`（`ADR-0213`）量化八叉树 HTTP Range 流式 GPU 计算剔除解包与百万点级并行归约 3D 框自动贴合/深度门控笔刷；同时为客户端 TIFF HTTP Range 回退与压缩 PCD 原生补齐按需加载的 ZSTD、LZW（含 Predictor `2`/`3`）与 LZF 解码支持。
- 超大图与 3D 点云工作台新增渐进式客户端回退与自适应渲染预算：当服务端高分辨率图像金字塔处于生成中或失败态时，支持由独立 Worker 通过 HTTP Range 直接解析 Classic TIFF / BigTIFF / COG 的 IFD/SubIFD 切片并在本地 OPFS 缓存渲染（待服务端金字塔就绪后无感切回）；3D 点云在 WebGL2 与 WebGPU 路径统一升级为基于 10 帧滑动帧耗时的自适应渲染点预算（`Auto Point Budget`），并在视口显示栏「点云点大小」弹层提供「自动自适应 / 手动上限（25万–300万）」即时切换；同时落地未来超大规模点云分块八叉树清单架构方案（`ADR-0213`）。
- 图片、视频与 3D 相机面板新增隔离式画面增强管线：移除原先作用于图片容器 `.root` 的全局 CSS 滤镜污染，将亮度、对比度、Gamma（`0.4–2.5`）、反色与实时局部对比度增强（CLAHE，支持裁剪上限与 `4×4 / 8×8 / 12×12` 分块网格）严格隔离在底层影像图层，确保矢量框、掩码、选中手柄与界面控件始终保持原始语义色；同时建立面向 16-bit 标量窗宽窗位与多波段遥感影像的 `MediaRasterFrame` 渲染契约。
- 3D 点云工作台新增 3D 点云分割冲突保护模式（仅未标 / 覆盖 / 叠加，覆盖时原子扣除其他分割点并支持单步撤销）、相机深度分层门控、双击欧氏聚类生长与 3D 笔刷选点、非破坏性工作区裁剪框 AOI（`Alt+A` 及视口显示栏 `AOI` 面板，同步支持 WebGL2 与 WebGPU 并阻止选中区域外点云）；解除指定帧选择器（`FramePicker`）的 `±20` 帧上限，并在跨帧任务中心新增当前轨迹批量区间插值及右键「终止轨迹（删后续帧）…」快捷入口。
- 3D 点云工作台新增真·正交俯视（BEV）切换、可点击 `±X/Y/Z` 坐标轴导航球与小键盘 `1/3/7` 标准视图、中键绕选中框旋转、`W/A/S/D/Q/E` 相机漫游、视口显示栏「锁定与跟随对象」、按类别预设与行内可调的 3D 默认框尺寸模板、合并单步撤销的键盘微调（`Alt+方向键 / PageUp / PageDown / , / .`）、可选解锁俯仰/翻滚旋转手柄、时间轴「播目标」轨迹区间循环跟随播放、`[` / `]` 轨迹边界跳转，以及右侧标注详情的「视野内」3D 视锥过滤。
- 3D 点云工作台新增 PCD 反射强度（`intensity`）与原生 `rgb/rgba` 通道解析、P2–P98 分位钳制高度着色与 5 种点云着色模式即时切换（高度 / 反射强度 / 径向距离 / 原生 RGB / 相机 RGB）、交互式 Z 轴高程切片与一键隐藏地面（同步支持 WebGL2 与 WebGPU），以及悬浮/停靠/放大相机面板的投影点云密度（0–100%）、局部对比度增强与「将 3D 主视角对齐到此相机」快捷控制。
- 3D 点云工作台新增 3D 框 `+X` 朝向指示（同步显示在 3D 主视口、三视图及 2D 相机投影中）与一键翻转 180°（`Shift+F`、工具栏、属性面板与右键菜单）、选中框实时 `L / W / H` 边长标注、三视图框内拖拽平移，以及可在视口显示栏调节的框体周边裁切范围（支持同步裁切 3D 主视口）；跨帧 `#N` 轨号改为按场景首现帧稳定编号。
- 图片、视频与 3D 点云工作台统一引入流式视口显示控制栏（`ViewportDisplayHeader`），支持按账号持久化置顶显示项，并直接在视口顶栏调节填充透明度（含二维画布 `Shift+滚轮` 快捷调节）、边框线宽、按类别/按对象随机着色（`Shift+H` 切换或重排，轨迹跨帧配色稳定）、三档选中聚焦（不跟随 / 居中定位 / 缩放聚焦）、标签/评论浮标、画面增强滤镜、像素平滑（含视频画布）、视频轨迹路径与参考预测、点大小、点云着色、邻帧参考、网格/坐标轴、多相机模式与缩放预设/适应视图；3D 工作台新增 `Alt+V` 快速开关三视图面板，视频轨迹上下文栏收紧为空态单行高度。
- 超级管理员可在模型市场的「插件安装」中查看容器和直连推理插件，注册无需 Docker 的推理服务，并检查连接、启停或退役插件。
- 推理插件工具可直接读取镜像中的安装清单，并在安装或升级时验证 GPU 运行资格。
- 平台支持接入外部通知渠道和标注格式插件，官方示例提供飞书私信和 LabelMe JSON。
- 训练支持接入外部训练器插件，可按部署配置使用多张 GPU 或多个 CPU 槽位分别运行任务。管理员可回收异常断连后滞留的训练和预览资源。

### Changed

- 按功能域重组插件市场目录并按需加载运行态与弹窗（拆分 `PluginCatalogView`、`PluginGovernanceTable`、`PluginMarketModalHost`）：目录按「AI 推理与训练」「数据与格式扩展」「通知与协作」「外观与工作台预设」分组并以徽章区分官方与第三方来源，普通成员与只读成员优先展示可直接启用的主题、预设与个人通知；冷启动浏览目录与插件 README 不再预取 `/api/v1/admin/ml-integrations/*`、`/api/v1/settings/plugins` 或挂载关闭态重型弹窗；推理插件「部署与启动」解除对 5 项全局拓扑查询的耦合，保留健康检查、就绪清单与远端推理数据通道并将流量/池/GPU/项目绑定精确跳转至模型市场对应锚点；由 `ActiveThemePluginHost` 唯一负责主题注入以避免站内切换闪烁或清空，并修复插件添加弹窗指向 `/models` 的错链。
- 将平台内置数据格式（11 个家族）的启停治理迁入「系统设置 > 高级设置 > 数据导入与格式」（`/settings/system?tab=imports`），独立于批量系统参数表单即时生效且支持顶部搜索，保留训练依赖保护（Ultralytics YOLO 不可停用）；同时将内置格式的启用与停用统一收归超级管理员（`GET /api/v1/plugins/instances` 对项目管理员返回内置项 `can_start=false` 及阻断说明，`POST /api/v1/plugins/instances/format_adapter/{id}/start` 拦截项目管理员对内置家族、子目标及别名的启动请求返回 `403`）。插件市场目录、已启用、治理与实例列表不再混入内置格式，并在项目标注导入、预测导入、项目导出与数据管理器选任务导出弹窗中按角色提供跳转 `/plugins?cat=format_adapter` 的格式插件入口。
- 外部格式适配器导入作业改为在单次 Worker 执行内按需复用一次 stdio 解析结果（仅首个待提交项触发，全跳过、已全部提交或执行前取消不发解析请求），同时保留逐项独立事务、取消检查、停用/同版本换装拦截与断点恢复语义。
- 远端推理数据通道不再常驻挂载在插件市场页面底部，改为按需折叠嵌入推理治理详情、插件运行态与模型市场实例抽屉（单实例展开仅调用单实例状态接口，收起或关闭后停止轮询），并在模型市场注册页新增仅超级管理员可见的「远端数据通道」总览页签（`/model-market?tab=registry&registry_view=channels`）。
- 优化存储管理「存储位置详情」悬浮弹窗布局与可访问性：顶部收拢位置状态与声明能力摘要，主体按职责拆分为「概览与诊断」「原图缓存」「维护与影响」页签（按需懒加载维护盘点），移除弹窗内嵌套卡片边框与重复刷新按钮，将大段统计口径说明收纳至按需展开的提示气泡，并修复远端连接地址单行截断与密钥状态徽章对比度不足问题。
- 数据集挂载向导中新建 SFTP 连接时，根目录固定为 `/`，不再显示「Base path」输入框。存储管理中仍可自定义路径。
- 插件市场将 22 个内置目标归为 11 张格式家族卡，详情列出变体和适用模态。家族统一启停，训练依赖的 YOLO 始终可用。原先部分停用的其他家族需要管理员整组重新启用。Pascal VOC 仍可通过原同步接口导出。
- 图像项目可按 YOLO 检测、旋转框或分割导入标注与预测。项目和数据管理器导出都可多选变体，视频轨迹 JSON 支持选择关键帧或所有帧。

- 统一全站侧边栏页面边距并收紧项目「执行预标」工作台横向与纵向密度：移除 `<Page>` 外层 `mx-auto` 居中并将常规表格/列表壳层放开为左锚定流式全宽，表单与配置页在内层左对齐限宽（项目设置表单限 `1040px`、执行预标双栏限 `820px + 440px`），消除切换不同 Tab 时的左右跳动；执行预标左栏采用单层卡片对齐右栏，模型服务/模型目录/模型任务横向并排，`VariantSelector` 对 6–8 项短标签变体渲染分段胶囊、对 1–2 项卡片限制紧凑宽度、对超长/超多下拉限 `max-w-xs`，`ClassWhitelistRow` 在空选全量态默认单行折叠，`SchemaForm` 在工作区模式下自动将 3 项数值参数排为单行三列并将字段说明收进 `InfoHint` 气泡，写入策略与并发选项并入右侧「执行范围与策略」面板。

- 整理仓库根目录 Compose 文件结构：根目录仅保留三个主入口文件（`docker-compose.yml`、`docker-compose.prod.yml`、`docker-compose.lan-prod.yml`），其余 17 个模块拆分、开发覆写与实验 Compose 叠加文件统一迁入 `infra/compose/`（叠加使用无需额外参数，单独调用时从仓库根目录传入 `--project-directory .`），并同步更新后端装配清单、运维脚本、CI 路由与文档引用。

- 全站宽屏表单布局、共享推理表单与在线学习导航体验升级：
  - 全局 `<Page>` 新增 `width="form"`（`1040px`）表单宽度档位；共享参数引擎 `SchemaForm` 支持双列紧凑网格及滑块与精确数字框双向联动；`VariantSelector` 在 5 档以内支持横向 Radio Cards 直接呈现显存、分档、推荐与说明，下拉态改为简洁选项标签；`PreannotateConfigForm` 支持预设选择器内嵌至推理参数标题栏右侧并统一采用 `NativeSelect`。
  - 「个人资料」（`/settings/profile`）、「通知偏好」（`/settings/notifications`）及项目设置表单子页（`general`、`video-sampling`、`rendering`、`readiness`）统一收敛至 `<Page width="form">` 扁平分区，消除宽屏 1400px 拉伸输入框与 672px/1480px 右侧空白断层；项目设置 `SettingsSaveBar` 在有未保存修改时自动吸底对齐表单宽度；视频帧采样 3 档升级为横向 Radio Cards。
  - Data Manager 分派/导出/预标弹窗与项目导出弹窗统一采用固定底部动作栏 `<Modal footer>`、双列 `SchemaForm` 及工作区预标表单，减少矮屏纵向滚动。
  - 在线学习「新建主动学习轮次」（`/learning/active-learning/new`）与「新建逐样本评估」（`/learning/evaluations/new`）升级为叠加在列表页之上的宽模态窗口加右侧摘要栏，训练模型、训练数据与血缘节点支持在列表页通过 `?drawer=` 右侧贴边 `Sheet` 抽屉连续查看且完整保留原有独立深链路由。

- 升级站内通知中心为顶栏右上角统一通知抽屉：将管理端通知铃铛从左侧导航栏底部移至顶栏右侧操作区（与工作台顶栏右上角位置一致，窄屏下一键打开右侧抽屉，移除左侧汉堡菜单中的二级通知页）；容器升级为右侧贴边全高抽屉，合并原「通知 / 后台任务」双页签为单一通知流，将排队与运行中的后台任务实时进度（含 AI 预标注帧级进度、取消与查看详情）直接融入通知列表并在任务结束时与持久化通知原地去重接力，顶部整合为「全部 / 未读 / 进行中」状态分段筛选与类型筛选组合框，同时在抽屉关闭时保持零高频轮询。

- 重构全局与项目级流水线编排界面，将编排展示与新建/编辑彻底分离并修复设为默认重复复制问题：
  - 全局编排库（`/ai-pre/pipelines`）与项目流水线编排（`/projects/:id/preannotate/pipeline`）改用响应式单层卡片网格展示，每张卡片内置线性与分支可视化阶段拓扑图（含数据源节点、阶段角色与服务就绪状态），默认编排置顶高亮，不再同屏堆叠编辑器。
  - 详情、新建与编辑统一共用居中悬浮面板（支持面板内无跳页切换详情/编辑/新建，保留 `/new` 与 `/:pipelineId/edit` 深链路由），并自动将未保存草稿（含名称、参数与未配置完的阶段拓扑）持久化至浏览器本地存储，误关闭或刷新后再次打开即可恢复续编或一键放弃重置。
  - 修复项目内点击「设为默认」误调模板套用接口导致复制出重复编排的问题：本项目私有编排改为就地更新 `is_default` 并支持非破坏性「取消默认」，公共/组织共享模板明确区分「套用并设为默认」。
  - 项目「执行预标」页移除跨页签隐式内存草稿，支持直接切换选用兼容编排或点击编辑；全局编排库按后端权限引导非超管「选择项目新建编排」，并补齐危险确认弹窗、提交态错误聚焦、320px 窄屏与 RTL 适配及 `SchemaForm` 对比度/下拉箭头/分段控件高度修复。

- 调整侧边栏导航归属与展开保持体验：将「平台概览」（`/overview`）从一级图标栏移入「工作区」二级侧栏首位，并统一保持全局与项目级二级侧栏已展开的下拉子菜单在切换其他标题、跨功能分区或进入 `Data Manager` 时不自动收起（仅在点击对应折叠箭头时收起）。

- 将全局与项目级 AI 预标注统一重构为二级侧栏下拉展开的四子页架构，并同步升级流水线编排与作业队列：
  - 全局 `AI 预标注`（`/ai-pre`、`/ai-pre/pipelines`、`/ai-pre/jobs`、`/ai-pre/failures`）与项目级 `AI 预标注`（`/projects/:id/preannotate/{run,pipeline,jobs,failures}`）统一在左侧二级边栏直接下拉展开「执行预标 / 流水线编排 / 队列与历史 / 失败与导入」四个独立子页面，移除页内重复顶栏分页组件，访问 `/ai-pre?project=` 或 `?project_id=` 自动切入对应项目子路由。「队列与历史」内部以分段切换器整合「批量预标与导入 / 工作台视频追踪 / 已预标就绪批次」并共用同一套虚拟化异步作业表。项目页与全局编排页统一改用顶栏水平拓扑步骤条与三栏全宽阶段工作台，支持加载并覆盖保存既有编排、从全局编排库一键套用模板到目标项目、设置下游几何仅作中间层以及二层未命中时丢弃父框。
  - 预标范围支持挑选批次内的单道待处理任务与未归批待处理任务，提供已预标与未预标筛选、按帧或序号间隔抽样，以及超过 200 题自动分片入队。项目模型目录支持直接选用闭集分割、关键点与旋转框模型，支持一键补全缺失的 OCR 或属性承接字段，并为 3D 点云与多模态项目开放外部预测文件导入、已就绪批次审阅跳转与按来源清理预测数据。
  - 统一项目级与全局「队列与历史」三个分段页（批量预标与导入、工作台视频追踪、已预标就绪批次）的界面规范：修正分段切换器 `30px` 高度，统一单行工具栏、搜索框、刷新按钮、表格对齐、单层空态/错误重试表面及图标尺寸，并在项目态已就绪批次表中隐藏冗余项目列。

- 重新设计「数据集」（`/datasets` 与 `/datasets/:datasetId/*`）全部路由页面并按职责拆分为独立子路由与独立页签：
  - 将数据集详情页拆分为 `/datasets/:datasetId`（数据样本）、`/sources`（来源与同步）、`/quality`（质量检测）、`/projects`（项目关联）、`/analytics`（标签统计）与 `/versions`（关联训练版本）六个独立路由并移除重复页内分段导航（兼容旧 `?tab=`、`?source=`、`?scan=`、`?stats_project=` 及 `/data` 链接自动重定向）；进入具体数据集时二级侧栏与项目页一致整体切换为独立上下文导航（`DatasetContextNav`，含「返回数据集」、可搜索的数据集切换器与「数据管理 / 使用与血缘」分组），不再在全局「数据与资产」列表中临时展开子项。
  - 将「来源与同步」内部拆分为「预检与同步 / 扫描条目 / 扫描历史 / 规则与计划」独立页签（零来源时以空态与弹窗配置来源），将「质量检测」内部拆分为「检测结果 / 检测历史 / 批量复核记录」独立页签，并将原「项目关联」中的标签统计抽离至独立 `/analytics` 路由。
  - 统一列表页与全部详情子页为扁平布局、`30px` 单行工具栏与每页单一主操作，点云坐标系选择收口为工具栏弹层，修复关联项目下拉框选后即提交及样本检查器原始英文枚举（如 `image`、`verified_observation`）泄漏，并统一表格语义对齐与 320px 窄屏无横向溢出布局。
- Gamma 为默认值且 CLAHE 已关闭时，视频工作台直接播放原片，轨迹和掩码可由 WebGPU 单独叠加，避免每帧重复上传高清视频。开启 Gamma 或 CLAHE 播放时，非保留帧直连 `GPUExternalTexture` 执行 32×32 分组直方图增强或直接合成视口，省略中间整帧底图纹理分配；暂停切回播放保持当前增强画面不闪烁，暂停帧仍保留底图用于缩放和精确帧核对。WebGL2 回退路径对单源图片与视频绕过全分辨率 2D 中间画布与 Y 轴翻转，不可变原图在平移和调参时不再重复上传，视频沿用零预乘快路径提升回退流畅度。隐藏轨迹面板后暂停逐帧更新列表，播放期同步缓存轨迹编号与标注索引以降低主线程逐帧开销，重新打开时显示当前帧。
- 图片工作台按图层顺序合并绘制密集标注，并将矢量/掩码叠加并入 CLAHE 呈现通道、复用视图/绑定组与未变瓦片几何以降低平移开销；同时对场景输入做浅相等守卫并在 GPU 围栏完成后直接补画最新视口，避免平移时误重打包密集标注或触发额外 React 往返。使用选择工具时，未提前准备整图拾取的冷悬停改由 GPU 64×64 空间网格单工作组回读（显著缩短缩放/平移后立即悬停的等待），画面稳定后仍提前准备整图以提供近零延迟热悬停与同步点击。切图或移出画布后，旧的悬停结果不会再影响光标和标签显示。在显存预算内按需扩大瓦片缓存，减少平移大图时的重复上传。WebGL2 回退时，单独修改标注不再重复上传底图。图片或视频无法应用 Gamma、CLAHE 时显示提示并保留设置。
- 点云工作台限制单批八叉树分块的并发读取，复用解码与深度计算线程，取消过期帧时保留同一线程上的其他请求。
- 重新设计 YOAO 产品矢量图标及全套站点与 PWA 图标（`ai-annotation-platform-icon.svg`、`favicon.ico`、多尺寸 PNG 与 `apple-touch-icon.png`），以先扬后微屈的 `Y` 双叶草、实线矩形选框上的对角 `O` 控制点与 `A` 光标重构纯矢量标志，取代原内嵌 JPEG 栅格 SVG，并修正顶栏与注册页图标圆角裁切与光学留白。
- 登录、注册、找回密码、重置密码和邮箱验证页面共用深色布局和粒子动画。通过页面内的链接切换时，当前场景和暂停状态会保留。
- 登录页在黑色背景上展示粒子动画，每幕停留 30 秒，粒子散开后随下一幕的运动聚合。首幕从正对直行车道的监控机位俯瞰路口，以低饱和度彩色点云呈现护栏、树木和来往车流。路面保留车道线、斑马线和导向箭头，左转车辆沿弧形导向线驶入横向车道。拖动画面或按 Shift 加方向键可调整视角，点击底部的复位按钮可恢复监控机位。路口初始不显示标注框。鼠标移到车辆、骑行者或行人上时生成 3D 框，移开后框仍跟随目标。鱼群和水母以大小、明暗和游速区分远近，水母错开游动以减少大面积空白。立体鱼群会相互避让，舞台使用 Animate UI 自定义光标与跟随标签，光标移至跑车、鱼群、水母、2D 山景（含流动湖水与缓移月亮）或 3D 街区（支持自动与拖拽 360 度旋转）物体上即以展开描边动效生成持续显示的低饱和彩色标注框或分割高亮，点击物体可取消、点击空白处清空。聚焦画面后可用左右方向键切换场景，也可通过底部居中的圆点指示器直接切换或暂停。窄屏使用单栏布局，开发环境的测试账号默认折叠。
- 插件市场新增「内置格式」分区，统一纳管全部 22 种进程内内置数据格式适配器（`source_tier=builtin`，前向 Alembic 迁移 `bo0559` 持久化启停与修订状态）：超级管理员可按需停用或重新启用未受核心能力依赖的内置格式（如 Pascal VOC、COCO 等），停用后立即从项目导入向导、预测导入向导与导出弹窗中隐藏并阻断对应导入导出请求（项目管理员可在实例页重新启用已停用格式）；受在线学习 `training:ultralytics-yolo` 依赖的 `YOLO 检测` 与 `YOLO 分割` 在后端返回 409 并在插件市场卡片、详情页与治理表中锁定开关并说明依赖原因。
- 统一标注与预测格式描述符并将前端导入导出全面改为描述符驱动：新增 `GET /api/v1/projects/{project_id}/formats`（支持 `direction=import|export` 与 `target=annotations|predictions` 筛选）替代旧 `GET /api/v1/projects/{project_id}/mask-formats`；所有 22 种内置格式与外部格式插件共用 `FormatDescriptor`（分方向 JSON Schema `options`、可接受扩展名 `accept`、分组、宿主面板、选任务导出能力 `supports_task_selection` 与 UI 可见性），`POST /projects/{id}/export`、`POST /batches/{id}/export`、`POST /projects/{id}/data-manager/tasks/export` 与 `exports:preflight` 新增按格式 `format_options` 校验透传并禁止插件选项声明保留字段 `overwrite`；前端项目导出弹窗、数据管理器选任务导出、标注导入向导与预测导入向导全部移除硬编码格式清单与按格式分支，通过 `SchemaForm` 渲染选项（含整数枚举与必填项校验）并按 `host_panels` 挂载宿主面板；后端图像导出与 COCO / YOLO / 原生 JSON 预测导入全部收口至统一格式适配器注册表（YOLO 预测替换改为仅在存在有效预测时清理旧外部预测，且支持同一 OBB 文件混含矩形与非矩形四边），同步更新 OpenAPI 快照与 Python SDK。
- 插件市场卡片改为图标与名称并排显示，长名称可换行。开关与状态独立成行，底部操作对齐。点击能力数量或通知渠道的托管方式可查看完整能力列表。
- 数据集直传在原件复制和校验期间释放数据库锁，限制同时占用连接的上传请求，减少并发导入时的 409 和连接池超时。ZIP 内文件、连接器作业和已登记存储上传支持有限并行。
- Python SDK 和 CLI 批量导入默认同时传输 3 个文件或分片，可配置 1 到 8。批量失败时汇总成功、失败和未开始的文件，重试时可跳过已成功项。
- 将项目「训练与血缘」、全局「设置」、项目「设置」及「Data Manager」二级子视图全面拆分为独立路由页面并移除重复顶部页内分段器（兼容旧 `?tab=` / `?section=` 查询链接自动重定向），并同步升级页面交互与视觉一致性：
  - 项目「训练与血缘」拆分为 `/projects/:id/learning/{experiments,data,models,automation}` 四个独立页面，并按统一设计系统重构训练实验、训练数据、模型与发布、自动训练、模型血缘、样本评测与主动学习等 7 个视图的页头、30px 工具栏、扁平数据表与下拉控件对比度。
  - 全局设置（`/settings/{profile,api-keys,notifications,system}`）与项目设置（`/projects/:id/settings/:section`）改为独立路径子页并更新全站内链与二级侧栏高亮。
  - Data Manager 拆分为 `/projects/:id/data-manager/{overview,data,members}` 三个独立页面；数据浏览页收紧搜索框宽度并将「筛选」按钮上提至第一行工具栏，同时将右侧操作栏的「统计」按钮改为与「任务」「对象」并列的平铺统计标签页。
  - 全仓清理遗留 `status-warning` 类名为语义化的 `status-caution` 令牌，覆盖存储管理、数据集、通知偏好与工作台跟踪复核等模块。
- 将「插件市场」（`/plugins`）从「系统与设置」提升为侧边栏一级主导航入口并换用拼图图标；同时将原页面顶部的「插件 / 实例」视图切换移入插件市场二级侧边栏（「插件」采用四方块扩展图标），页头以当前视图徽章呈现，将 `YOAO-Plugins@<sha>` 移至「官方插件」分组行，并将顶栏「从仓库更新」升级为同时刷新官方与第三方 URL 插件的「更新」入口，在普通成员与只读角色下恢复「设置」单栏直达体验。
- 插件市场详情页与后端目录同步/URL 预检全面支持双语文档拆分（`README.md` / `README.zh-CN.md` 专注插件介绍，`INSTALL.md` / `INSTALL.zh-CN.md` 独立承载安装、权重、配置与运行要求）：新增「安装文档」标签页、文档区「简体中文 / English」即时切换控件、真实文件名展示、相对仓库链接自动解析以及文档内跨语言/跨文档链接站内直跳。
- 精简前端全部管理与业务页面的顶栏、分区与常驻描述文案，新增共享 `?`（帮助说明）/ `!`（限制与注意事项）提示图标组件 `InfoHint` 并集成至 `PageHeader`、`PageSection` 与在线学习区块标题，按文案长度自动选用可点击切换的 `Tooltip` 或支持悬停与键盘聚焦展开的 `Popover`，在保持完整规则与无障碍可达性的前提下让页面布局更清爽。
- 归并模型市场注册管理页（`/model-market?tab=registry`）重复视图与信息，并将推理插件的实例运行态详情收敛至插件详情页：
  - 将「服务池」与「实例」归并为单一「服务池与实例」视图，路由模式与数据新鲜度上提至顶部摘要条一次展示，移除重复状态文案与无指标占位列；精简「项目绑定」为按项目视角、折叠「GPU 资源」重复模式与空运行态列，并将「问题中心」收敛为摘要条按需入口。
  - 为插件承载的服务池、实例与 GPU 占用项补充直达 `/plugins?plugin=<id>&pTab=setup` 的跳转链接；在推理插件详情页「部署与启动」标签内嵌实例端点、健康探活、服务池停流/恢复/卸载、GPU 显存配置编辑及项目绑定摘要。
- 优化插件市场（`/plugins`）信息层级与详情滚动体验：
  - 顶层视图标签精简为「插件」与「实例」（非管理员隐藏「实例」）；插件视图内左侧分段器切换「插件目录」与「已启用」（通过独立 `view` URL 参数保存，兼容旧 `?tab=mine` 链接），插件类型筛选下沉至右侧「筛选」弹层，列表按「官方插件」与「第三方插件」分区展示。
  - 修复从插件列表底部进入插件详情页时沿用列表滚动偏移导致首屏停在底部的缺陷，进入详情时将 `#workspace-content` 重置到顶部，返回目录时自动恢复原列表滚动位置。
- 重构「系统设置 > 高级设置」交互与无障碍体验：整合系统参数、SMTP、存储/插件出网白名单、托管模型运维与部署基线至统一 10 分类页签控制台，支持跨全量参数与环境变量检索及「全部 / 已覆盖 / 未保存」状态筛选；改用扁平分区与底部吸顶原子保存栏，消除嵌套卡片、重复表单标签与窄屏版本号截断，补齐搜索与密码字段无障碍标签、3:1 输入框边框对比度、键盘焦点环、行内范围校验与恢复默认二次确认。
- 修复插件市场多项表单与高级设置断点：移除直连推理注册后重复调用 `activateDirect` 导致的 409 冲突并恢复受控模型回流/评估高级授权表单、删除孤立旧组件 `DirectInferencePluginModal.tsx`；训练器 Web 登记改为结构化表单且资格核验改由浏览器端 `canonicalJsonSha256` 校验真实 `qualification-report.json`；补齐通知渠道 `PATCH` 令牌轮换与端点配置、推理容器权重资产清单按项勾选审批以及官方目录 CLI 部署命令示例。
- 原模型市场「插件安装」子视图（`/model-market?tab=registry&registry_view=plugins`）自动重定向至 `/plugins?tab=governance&ext=inference`，统一由插件市场承载全部后端插件生命周期治理。
- 3D 工作台缩小了相机预览下方的名称栏，统一了放大图标。悬浮相机用 `×` 收起，不再显示分屏按钮。右键点击画布分栏按钮可打开窗格操作菜单。
- 工作台面板标题栏改用图标直接悬浮或重新停靠当前面板。点击 `+` 可将尚未显示的面板添加到当前标签组。
- 3D 主视口中，`WASDQE` 始终控制相机漫游，选中框后也可直接按 `Q` 下降。自动贴合改为 `Z`，仅收尺寸用 `Shift+Z`，仅贴地用 `Alt+Z`。
- 加快图像 COCO Instance 和视频 COCO Frames 的掩膜批量导入，缩短压缩 RLE 和多边形标注的预检与导入耗时。
- 优化 3D、相机 2D、图片与视频工作台视口顶栏信息架构与视觉一致性：显示设置弹层改用分组 `Tabs`（按场景聚合「点云 / 3D 联动 / 标注 / 画面 / 视图」）并暴露完整子控件；所有开关项统一使用 `Switch` 组件、多选项统一分段选择器；内联轨迹操作按钮改为常驻渲染并在未选轨迹时置灰禁用以释放顶栏空间，窄分屏下自适应收拢缩放步进按钮；消除各工作台场景及分屏视图中的重复图标并补充唯一性测试守卫。
- 统一 3D、相机 2D、图片场景与视频工作台视口顶栏交互：各模态轨迹上下文与跨帧/关键帧操作均以紧凑摘要下拉菜单融入 28px `ViewportDisplayHeader`；3D 相机 2D 标注顶栏融合图像工作台显示控制与 3D 独有控制并接入缩放控件；多模态画布默认仅打开 3D 页签，窗格分屏按钮改为纯图标递增拆分语义（`⋯` 菜单提供合并为单窗格），并移除激活窗格底部的全宽高亮条。
- 工作台主顶栏、底部状态栏、各面板和画布的顶栏、轨迹与时间轴等单行信息栏统一为 28px。分屏宽度不足时，相机工具栏可横向滚动，多行提示仍完整显示。
- 3D 多模态相机查看交互从阻断式放大弹窗（`CameraModal`）升级为主画布内联相机 2D 页签与可选「3D | 2D」分屏视图，悬停预览卡片点击即可直接切入对应相机 2D 标注画布且不遮挡侧栏与播放控制栏。
- 3D 点云工作台三视图与多相机视图体验优化：三视图（俯视 / 侧视 / 正视）无需选中 3D 框即可持续渲染全场景点云与 3D 框投影概览（支持滚轮缩放、拖拽平移、双击复位及点击 3D 框直接进入对象精修）；移除悬浮相机卡片上失效的独立「布局菜单」按钮，统一经视口显示栏「相机」弹层（新增「悬浮 / 停靠 / 隐藏」三态与折叠边栏提示）与顶栏「布局」菜单管理；放大相机模态框及悬浮相机面板随底部播放栏展开、收起或拖拽拉高实时自适应缩放与避让（放大弹层操作条改为独立顶栏避免窄高视口遮挡关闭按钮）；完整对齐「相机视图」停靠状态与左右边栏展开/收起逻辑（收起边栏时保留真实列宽、支持从收起态安全切悬浮或直接点「停靠」联动展开整侧边栏，避免半展开状态与刷新丢宽）。
- 跨模态统一非阻断「轨迹操作」Dockview 面板（`track-workbench`，布局 Schema 升级至 v8 并无损升级历史快照）、稳定 `#N` 轨号与 3D 选中信息卡/右侧互斥分组：移除原先遮挡 3D 画布的中心悬浮「3D 跨帧任务中心」弹窗，统一由可停靠/标签化/浮动的「轨迹操作」面板承载 3D 场景、图片场景（批量传播、区间插值、轨迹生命周期与 2D 专属文案/计数）及视频轨迹操作；3D 工作台选中信息卡与桌宠全面接入与图片/视频共享的 `SelectedAnnotationCard`（含 `IdentityHeader` `#N` 轨号、尺寸/中心摘要、自动贴合、PSR 数值编辑、属性表单、`轨迹操作…` 与统一底部操作栏，同步移除独立 `ThreeDPsrEditPanel` 浮层并将 3D 选择工具图标统一为鼠标箭头）；图片场景与 3D 场景右侧「标注详情」实现 `人工 / 轨迹` 互斥分组（单帧标注归入「人工」，带 `track_id` 轨迹标注仅归入「轨迹」并补齐当前帧关键帧/派生状态、快捷显隐/锁/改类/删本帧与内联属性）；视频画布悬浮选中卡/桌宠精简为轻量摘要、常用显隐/锁/删与「轨迹操作…」直达入口，顶部 `TrackContextBar` 同步提供「轨迹操作…」入口，图片场景补齐播放栏「跨帧任务」入口、`播目标` 区间循环、`O` 快捷缺席与右键轨迹操作，并将视频时间轴「轨迹」分轨、视频上下文栏与生命周期面板统一为按首帧排序的稳定 `#N` 轨号。
- 场景工作台顶栏、显示栏、播放控制栏与时序快捷键统一：将 3D 渲染器状态与点数统计从 `ViewportDisplayHeader` 迁入底部状态栏以释放 3D 显示栏置顶空间，顶栏补充场景名与 `F{n}/{total}` 帧位上下文（图片场景 AI 入口统一标注「单帧」）；图片场景播放栏接通真实轨迹高亮、A/B 区间循环、点击轨迹泳道选中与本地预渲染播放；3D 播放栏收拢「播目标」至共享循环与轨迹上下文栏并保留紧凑双按钮尾部组；跨模态统一 `Shift+←/→` 跨帧延续、`Alt+方向键` / `Alt+Shift+方向键` 细/粗微调、图片场景裸 `←/→` 步进与 `[ / ]` 轨迹边界跳转（二维图层层级调整迁至 `Alt+[ / ]`）、图片场景 `Space` 轻点播停/长按拖曳平移，并为 3D 补齐 `Tab` / `` ` `` 对象轮换与 `O` 打开轨迹操作面板。
- 跨模态统一 WebGPU 媒体与渲染引擎（`experiment.unifiedWebGpuEngine`）升级为默认启用，并将原独立「3D WebGPU 渲染器」（`experiment.pointCloudWebGpuRenderer`）收拢至该统一本机开关：3D 点云工作台统一由单一 `three/webgpu` 实例化节点管线承载（无 WebGPU 适配器或设备丢失时自动切换至同一管线的 `WebGL2 fallback` 后端，移除重复的旧版 `THREE.WebGLRenderer` / `Legacy WebGL2` 分支）；图片、金字塔切片、视频与 3D 相机投影的局部对比度增强（CLAHE）与 Gamma 映射统一经 WebGPU 计算着色器或轻量 WebGL2 片元回退层执行，移除阻塞主线程的 Canvas2D `getImageData` 像素回读循环。
- 视频工作台精准帧 WebCodecs 解码迁入独立 Worker（`videoDecode.worker.ts`），在主线程外完成分片切分、GOP 会话解码与 `ImageBitmap` 零拷贝传输（含中断自动回收与主线程平滑回退）；已校验视频分片优先复用 OPFS 本地缓存（`video-chunks-v1`）并纳入统一内存预算；服务端缩略图缺失时支持由 Worker 本地解码关键帧生成时间轴悬停预览。
- 跨模态客户端资源预算与本地二进制缓存升级：扩展工作台资源协调器以统一纳管图像切片、视频解码位图与 3D 点云缓存的 RAM / VRAM 占用并响应压力淘汰；新增基于独立 Worker 与 OPFS（`createSyncAccessHandle`）的分区 LRU 二进制缓存（含降级回退与账号切换清理），并接入高分辨率图像金字塔切片本地复用。
- 3D 点云工作台邻帧点云动态剔除与逐对象对齐计算迁入独立 Worker（支持最新世代取消与零拷贝传输），并将主视口与三视图失效调度拆分为独立脏标记以减少拖拽与旋转时的冗余相机计算。
- 工作台顶栏统一承载图片、视频与 3D 标注态的撤销/重做与全屏开关，移除画布右下角悬浮工具岛（`FloatingDock`）与 3D 右上角悬浮视角胶囊；审核模式的图层切换（仅最终 / 仅 AI / 叠加）迁至视口显示栏，底部状态栏收敛为纯只读状态信息。
- 3D 点云工作台变换手柄快捷键调整为 `G`（平移）/ `R`（旋转）/ `T`（缩放），释放 `W/A/S/D/Q/E` 键位空间；连续切帧时保留当前选中的 3D 工具并仅清理未提交草稿。
- 后端独立模块目录与包命名收敛：`apps/assets-media`、`apps/assets-mask-content`、`apps/assets-source` 分别更名为 `apps/media`（`yoao-media`）、`apps/mask-store`（`yoao-mask-store`）、`apps/storage-gateway`（`yoao-storage-gateway`）并同步更新 Python 导入命名空间与 Dockerfile 构建路径；共享基础包与插件依赖清单由 `apps/_shared` 合并至 `packages/`；非生产 Go 实验切片迁至 `experiments/audit-summary`。既有线协议（`aap-assets-*/v1`）、PostgreSQL schema 与部署环境变量保持不变。
- 中英混排与跨平台字体对齐优化：引入自托管分片可变中文字体 `@fontsource-variable/noto-sans-sc`（剔除重复拉丁分片并在构建期统一注入与 `Geist Variable` 对齐的 `size-adjust` / `ascent-override` / `descent-override` 度量校准），同时为本地系统回退字体补充按 `400 / 500 / 600` 字重拆分的校准别名以消除加载切换抖动；统一共享 `Badge`、手写胶囊与 `<kbd>` 按键帽为 `leading-none` 基线，清理全站未定义 `mono` 类名与落入 `font-mono` 的中文文案，并在样式校验脚本中固化对应防回归规则。
- 项目设置全部面板统一为平坦分区与标准控件交互：基本信息、类别与属性、工作台规范与视频采样统一采用显式保存栏与离开提醒，负责人转移与删除项目收拢至「基本信息」页内（兼容旧 `?section=owner`/`danger` 链接）；类别与对象属性统一为支持分区折叠与弹窗新增/编辑的列表视图，并在停用工具时原地置灰保留配置；数据集关联支持搜索与无限加载，批次列表新增搜索筛选、溢出菜单与看板单点流转并在操作历史中补充批量通过与批量驳回记录，开工准备支持手动刷新与暂停自动刷新，标注指引删图增加引用提示与二次确认。
- 标注和质检队列可搜索批次、按标注类别查找任务。批次卡显示分段进度和返工反馈；审核员可以直接处理单项或勾选多项，并在同一个弹窗内选择退回原因和填写说明。
- 3D 场景连续播放升级为缓冲式播放器：播放期间由 3D 舞台直接驱动帧时钟、按 2 秒前瞻窗口优先预取点云与可见相机原件，不再逐帧触发路由跳转或侧栏查询，新增 8 帧/秒与 10 帧/秒速率、时间轴缓冲区间和缓冲中提示；相机面板滞后时自动隐藏错帧投影与深度并显示图像帧号，暂停、寻帧或结束时对齐当前帧并回到原有可编辑流程；后端为已核验不可变 3D 场景原件增加短时播放读取授权与小文件内存暂存，显著提升六相机冷播放吞吐。
- 3D 多模态场景播放流畅度与相机零闪烁升级：场景播放帧速率档位调整为 `3 / 6 / 12 / 24 / 48` 帧/秒；相机面板在支持 `ImageBitmap` 的浏览器中改用持久 `<canvas>` 同步绘制并在切帧及循环回绕期间暂留上一帧图像与投影叠加层（新帧就绪后原子替换、仅在持续滞后时显示帧号提示），消除冷/热播放中的白帧与叠加层闪隐；服务端 `point-cloud/manifest` 批量读取全量相机标定，前端稳定可见相机集合引用并接入波前限流预取与按播放偏移实时重排原件下载优先级，消除切帧预取中止风暴；点云内存命中改为同步提交并将三视图概览包围盒计算移入解码 Worker、WebGPU 满预算播放跳过散射重排、3D 框体与标签纹理对象池化复用、相机 RGB 上色原子切换并消除每帧回退高度色闪烁，同时通过独立外置帧号订阅隔离顶栏与工作台主壳重渲染并采用单调 rAF 对齐播放节拍。
- 视频工作台拖动与 4K 播放、点云工作台百万级点云交互性能大幅优化：将光标坐标从工作台根状态剥离为独立 rAF 订阅存储，视频框/多边形/旋转框/关键点拖动改为命令式 Konva 节点直更新并缓存容器边界、关闭拖动期命中画布与回弹闪烁，时间线样式变量按差量更新；视频播放改用 GPU 合成 `<video>` 图层与单 `<Shape>` 批量绘制轨迹/标签，解除 WebCodecs 寻帧阻塞并按字节预算收敛原生位图缓存；点云采用零分配流式 PCD 解析、256 项高度 LUT、64×64 空间网格射线拾取与三视图邻域点裁剪、大点云交互 LOD、TSL uniform 相机着色分支及 384 MiB 帧缓存预算，默认点云渲染上限提升至标准档 150 万点、高性能档 500 万点。
- 图像、视频与 3D 多模态工作台加载与切帧体验优化：按工作台路由在 HTML 解析阶段预载核心与舞台分包，移除非 3D 路由误引入的 Three.js 依赖并懒加载非首屏面板；在 React 挂载前并行启动权限、任务与主资产预取（含 3D 前视相机优先预解码、池化相机地址缓存与双向任务预取）；服务端合并 3D Manifest 身份校验查询、消除图片列表重复 `HEAD` 与视频列表串行缩略图阻塞，并在实时鉴权与 `ETag` 核验后复用已校验原件缓存；修复 3D 切帧整工作台重建、短时核验提示闪烁以及切后台超过 3 秒返回时的视频重建与全局聚焦重拉抖动。
- 工作台「标注详情」Dockview 面板重构与视频「章节」独立拆分：顶部新增左对齐搜索、筛选（内含 AI 待审来源与 `FilterCombobox` 多选类别）和排序工具栏，视频工作台下与「全部 / 当前帧」同行对齐并同步控制轨迹列表；`AI 待审`、`人工`、`轨迹` 三分组标题在长列表滚动时双向吸顶/吸底始终可见并接入 Animate UI `Collapsible` 动效；精简单行标注条目与强化悬停高亮，选中标注时属性与属性审阅改为行内无卡片紧凑展开（批量属性同步紧凑化）；视频「章节」迁出为独立的 `video-chapters` Dockview 面板（布局 Schema 升级至 v7 并兼容历史快照升级）。
- **破坏性变更（全量列表纯游标分页与无限滚动）**：全平台所有分页 HTTP 列表接口（覆盖身份、工作区、审计、任务、Data Manager、问题反馈、绩效、AI 预标注、数据集与质量、存储位置/迁移/原件回收/站点代理、在线训练/模型/配方/研究/策略/主动学习/样本评估、模型市场目录及点云质检）与 Python SDK / CLI / TUI 统一移除 `offset`、`page`、`page_size` 参数及响应中的 `offset`、`page`、`page_size`、`pages` 字段，切换为纯 Keyset 游标分页契约（`cursor`、`limit`、`include_total` → `items`、`next_cursor`、`has_more`、`total`）并补齐全部复合索引；前端全站列表、表格与卡片网格统一升级为 `@tanstack/react-virtual` 虚拟滚动与近底自动预加载（保留加载骨架、失败重试与结束提示，并静默兼容忽略旧书签中的 `?page=`/`?page_size=` 参数）。
- **列表工具栏与筛选交互统一**：全站筛选图标统一为 `sliders-horizontal`，管理端、侧栏、弹窗与工作台筛选下拉统一升级为容器内兼承描述与搜索的 `FilterCombobox`（单行对齐 `30px` 工具栏高度：常用筛选以不超过 2 组左对齐分段器呈现，搜索框与纯图标筛选按钮右对齐）。
- 一二级侧栏全面重构与体验升级：一级图标轨全部接入 Animate UI 语义悬浮动效图标（概览、工作区、智能、资产、分析、通知、设置）并统一预热提示气泡；将「设置」独立提至一级边栏直达统一「系统与设置」面板（进入审计日志、Bug 反馈或系统健康不再塌陷，员工仅见扁平 5 项设置；原「系统设置」更名为「高级设置」），保留点击头像弹出小卡片并补入「退出登录」及离线同步保护；二级边栏改为无硬分割线顶栏与可多组同时展开的深层路由树（接入 Animate UI 跨组滑动高亮与逐项交错展开，激活竖条贴合左侧导轨线），将标注工作、AI 预标注、模型市场、训练队列、存储管理、数据集详情、Data Manager、训练与血缘及项目设置等深层视图收拢到标题展开中并移除重复页内顶层页签，支持 `Ctrl/⌘ B` 收放、接通真实待审核计数、扁平化单行省略项目切换头与极窄 320px 抽屉适配。
- 侧栏底部的「通知」与「后台任务」合并为单一「通知」入口，支持主墨色未读计数与运行中任务指示点并存；弹层与窄屏抽屉内以「通知」「后台任务」分栏页签承载站内通知流、AI 预标注实时进度与异步任务操作，提供全部/未读筛选、类型组合框筛选、通知偏好设置快捷入口与虚拟无限滚动；工作台顶栏关闭态保持零闲置轮询，全站筛选图标统一为滑块样式。
- `GET /api/v1/notifications` 与 `GET /api/v1/async-jobs` 移除 `offset` 分页参数并切换为纯 Keyset 游标协议（`cursor`、`limit`、`include_total`），补齐复合索引以消除深页扫描开销；同步更新 OpenAPI 快照、Python SDK / CLI / TUI 与前端调用点（AI 预标注历史页同步迁入虚拟无限滚动）。
- 界面控件与容器间距全面统一：顶栏全局搜索与列表工具栏中的分段器、搜索框、筛选器和图标按钮对齐至同一高度，表单控件与下拉选项收紧多余行高留白；卡片、弹窗、提示框、页面外框与空态占位按容器层级收口内边距，工作台区域自动采用更紧凑的控件密度。
- 平台动效与交互反馈全面统一：按钮与卡片统一按压缩放与指针悬停隔离；弹窗、下拉菜单、提示气泡、选择器和抽屉统一采用物理弹簧与原点缩放进退场，并修复退出动画中断和遮罩模糊闪烁；页签、分段控制器、开关、复选框与全站进度条改用合成层弹性过渡；管理端主题切换支持以按钮为中心的径向扩散与日夜旋转图标且消除色差拖影，工作台保持单帧无闪烁瞬切；复制按钮、批量选择栏、侧边栏收放、概览与仪表盘统计数字、新建项目与导入数据集多步向导以及异步空态均接入懒加载动效层并完整遵循系统「减少动态效果」偏好。
- 工作区左侧按功能分区导航，进入项目后可切换项目、打开工作台或直达设置。一级侧栏底部可查看后台任务、AI 预标进度和通知；管理和设置入口合并到头像菜单，退出登录移到「设置 → 个人资料 → 登录会话」。窄屏从顶栏菜单进入，全局搜索仍在顶栏。
- 二级侧栏改为按当前路由精确派生：平台概览、审计日志、Bug 反馈及单视图角色页面自动收起为窄轨且不改写折叠偏好，同时全宽展示看板与宽表；系统健康、设置、用户与权限改用专属二级侧栏并移除页内顶部页签；桌面端侧栏展开/收起按钮移至顶栏。
- 侧栏用档案盒区分「数据与资产」和「存储管理」，用勾选清单区分「后台任务」和「数据集」；智能、分析分区及通知偏好也不再与其他入口共用图标。
- 各角色登录后默认进入「平台概览」，也可从一级侧栏直接打开。超级管理员查看全平台统计，其余角色只查看有权访问的项目统计。
- 类别较多的项目可以在「类别与属性」中连续滚动编辑。继承来源支持按类别名或工具搜索，选中后与其他修改一起保存。
- 工作区顶栏用左右箭头后退和前进，按当前标签页的访问顺序导航。详情页不再单独占一行显示返回链接。
- 点击工作区顶栏左侧的「YOAO」可查看当前版本和更新内容，顶栏不再单独显示版本号。
- 数据集列表的筛选标签与下拉框同行显示。宽屏时搜索框靠右，窄屏时搜索框独占下一行。归档说明移至详情页的归档确认中。
- 页面、弹窗和工作台面板统一使用随主题变化的浮动滚动条。列表变长或宽表格需要横向滚动时，滚动条不再挤动内容。
- 视频工作台的「单帧 / 轨迹」范围选择器支持用上下方向键直接切换，无需再按 Enter。切换时仍保护未完成的草稿。
- 性能监控从顶栏移至「头像 → 系统健康」。同机服务共享的 GPU 只显示一次，各容器负载仍可分别展开；趋势支持暂停和单次采样。项目管理员可查看性能，平台服务探测仍仅对超级管理员开放。
- 管理页面与工作台统一了亮暗主题、字号、页签和筛选样式。工作台任务和标注列表使用紧凑单行，长名称保留首尾，悬停可查看全文。
- 管理页面、弹窗和抽屉统一标题、正文和辅助文字的字号，放宽多行中文的行距。深色主题降低主文字的亮度，工作台保留紧凑排版。
- 项目管理和项目总览使用贴右边缘的页面滚动条。统计、项目列表和分页一起纵向滚动，窄屏只在宽表格内横向滚动；概览辅助模块改用单层轻卡片。
- 项目列表加载时保留行骨架，筛选无结果可清空条件。表格收紧列宽，保留项目名称换行，并把次要操作收进菜单。成员列表勾选不再改变表格滚动范围。
- 工作台的「历史」用时间线串起标注、评论和质检记录。窄面板里的时间保持单行，长评论仍可换行。在同一标注的历史中，新出现的评论会短暂高亮；打开历史、切换任务或启用「减少动态效果」时，已有记录直接显示。
- 标注与审核列表统一批次导航、进度和操作布局。窄屏可展开项目与批次，长文件名会换行，任务状态和锁定提示仍可见。审核批量操作不再盖住任务。
- 标注员的「项目总览」先显示待处理工作和我的批次，工作统计按需展开。页面区分查看退回批次与继续标注。
- 窄屏可浏览标注和审核队列，队列会提前说明画布需要桌面宽度。从窄屏工作台链接可返回队列。创建项目时，窄屏显示当前步骤，数据类型支持用方向键选择。
- 批量操作栏在勾选时保持列表位置。分页支持跳到指定页，更多筛选器和菜单支持键盘操作，部分列表返回后可恢复筛选和页码。
- 工作台顶栏显示负责人头像和在线状态。图片工具的「连续创建」开关可在工具栏直接操作。
- 平台概览集中展示项目进展、待办异常、模型服务和预测成本。存储占用和视频资产失败各有独立页签。
- 预标、导出和批次操作补充了范围、状态变化和结果说明。反馈统一显示严重程度，后台任务缺少时间记录时显示「未记录」。
- 产品和工具统一使用 YOAO 名称。在线文档已迁移至 [YOAO 文档站](https://yoao-labs.github.io/YOAO-Docs/)。
- Python 客户端改用 `yoao-sdk` 和 `import yoao`，CLI 改用 `yoao`，环境变量改用 `YOAO_BASE_URL` 和 `YOAO_API_KEY`。请更新现有脚本，并用一次性配置迁移将旧配置复制到 `~/.config/yoao/config.toml`。
- 原生 JSON 的接口格式名改为 `native_json`，新导出采用 YOAO 2.0 格式，可继续导入合法的历史 1.x 文件。使用生成客户端的集成需要同步更新导入响应类型。
- 自托管部署升级时须核对进程清单，在维护窗口同步更新数据库、专用账号和服务配置。站点 Agent 中继须先收齐旧中心的关闭回执。生产环境须显式配置允许跨域访问的来源，使用邮件时须配置 SMTP。
- 已安装的推理插件须先用原版本工具停用或退役，再部署与平台匹配的插件版本。官方插件的 Compose 配置现由 [YOAO-Plugins](https://github.com/YOAO-Labs/YOAO-Plugins) 提供。

自托管升级步骤见 [部署进程清单](https://yoao-labs.github.io/YOAO-Docs/dev/concepts/module-deployment#deployment-convergence) 和 [升级指南](https://yoao-labs.github.io/YOAO-Docs/ops/upgrade-guide#native-owner-namespace-cutover)。

### Removed

- 从 `yoao-sdk` 移除了旧版 Python Textual 终端面板（`yoao tui` 命令、`yoao.tui` 包、`[tui]` extra 与独占 `textual` 测试依赖），不保留外部转发层；`yoao` CLI 自动化、`[cli]`、`[streams]`、`[plugins]`、`[protocol]`、Python API 与便携协议契约保持不变。交互式终端管理请改用无需 Python 的独立 `yoao-tui` 分发包。
- 个人版和团队版统一通过插件市场接入推理服务。已移除环境变量自动注册和全局、项目手动注册入口。原有插件继续使用，旧的非插件记录保留，需重新通过插件市场接入后才能用于推理。
- 移除了所有分页列表 HTTP 接口与 Python SDK/CLI 中的传统偏移/页码分页参数（`offset`、`page`、`page_size`）、响应字段（`offset`、`page`、`page_size`、`pages`）与废弃模型 `yoao.models.Page`，并移除前端旧页码分页组件与 Hook（`ListPagination`、`TrainingListPagination`、`PickerPage`、`useOffsetListPagination`、`useListPageState`）及旧漏斗筛选图标键。
- 移除了旧版内置训练器和 `TRAINING_CATALOG_JSON` 配置。升级后须安装并启用对应的训练器插件，才能继续使用 Ultralytics 或 LibreYOLO 训练。

### Fixed

- SSH 节点的默认 Python 过旧时，源码安装会通过 uv 选用已安装的 Python 3.11 或更高版本做校验，无需修改系统默认版本。预检也能识别用户目录中的 `ninja`。
- 存量插件迁移盘点按平台记录的已安装来源、信任级别和源码摘要核对实例，不再把市场安装的官方源码误判为第三方来源。
- 下载安装依赖或导出离线包耗时较长时，部署器会继续上报心跳，避免插件市场误报节点离线。
- 本机、配对 SSH 节点、手动安装命令和离线包导出优先从清华 PyPI、南大 PyTorch 镜像获取锁定的公共依赖，缺包、超时或校验失败时回退原始来源。部署器引导和托管镜像构建也优先使用国内 PyPI 镜像。显式指定的源优先，离线安装仍不联网。
- SAM3 可在确认许可后核验目标节点已有的权重并授权所选模型，平台不会自动下载受限文件。修复新装 GPU 插件在激活前不能完成签名控制，以及 SSH 恢复成功后缺少更新来源的问题。
- 旧插件迁移失败时，可从已核验的原虚拟环境恢复。若部署器在停流后重启，管理员可用 `restore --restart-runner-id` 确认同一部署的新会话。
- 修复 Linux 独立环境中 Python 版本别名导致服务找不到标准库，以及 CUDA 插件已正常启动却因沙箱内外进程编号不同被拒绝激活的问题。
- SDK 联测按各仓目标分支规则确定审批人数，不再额外要求第二人；未解决的讨论和变更请求仍会阻止合并，正式发布审批不变。换代时旧提交不再收到新的等待检查，仍在运行的旧检查会显示为已取消，已结束的历史结果保留。
- 修复 SDK 联测无法登记主仓 PR、配套仓审阅事件失败和联测结束后检查一直等待的问题。升级前请在主仓 `sdk-gate` 环境配置通知 App 的编号和独立私钥。
- 部署器探测 Docker 超时时仍会发送心跳，保留可用的 uv 环境；Docker 恢复后，节点会自动重新开放容器部署和已配置的镜像构建。
- 减少图片和视频任务连续打开插件面板时的偶发停顿，尤其是在审计写入较慢时。升级切换后，旧面板中尚未确认的提案不会写入标注。
- 插件更新按实际制品核对面板和写入权限，未经批准的候选不再提前进入工作台。切换项目、停用插件或撤回权限后，旧请求不会覆盖当前面板或个人布局。
- 工作台按项目工具配置检查提案，支持设置插件声明的候选数量。批量确认失败可安全重试，属性撤销和重做不会覆盖其他会话的新编辑。
- 修复生产与局域网 Docker Compose 中启用官方格式适配器及沙箱执行失败的问题：官方格式适配器改为直接从官方插件仓库拉取（不再冗余打包进主仓镜像），在 `api` 与导入/导出 Celery Worker 间挂载只读共享 `format_adapter_artifacts` 命名卷，并在容器内补齐 `bwrap` 动态库缓存绑定与 masked `/proc` 回退。
- 修复受管容器模式训练器在正式训练退出后因 `verify_training_exit_proof` 误调接口导致的租约核验死锁，以及对既有远端计算节点重复配对时公钥注释前缀不一致导致旧代次公钥未被自动淘汰的问题。
- 修复推理容器的模型资产已获审批，项目管理员仍被提示等待审批、无法启动实例的问题。
- 修复 Windows 个人桌面版单图和批量预标注在暂存输入时提示存储不可用、无法恢复或重试的问题。校验失败时会清理临时文件，并保留原始错误。
- 修复 Windows 个人桌面版上传视频后无法生成封面、播放或拖动进度条时预览中断的问题。需要转码的视频和切片改用随包提供的 OpenH264 编码。
- 修复后台维护任务过期、撤销或失败时误查业务任务表的问题，避免任务恢复 Worker 重启后误报数据库连接失败。
- 修复个人桌面版后台任务无法恢复、图片处理和导出可能因缺少数据库连接而失败的问题。升级后启动应用会自动补齐所需账号。
- 修复个人桌面版上传视频后处理任务停滞、macOS 无法转码以及数据集不显示视频封面的问题。打开样本详情可直接预览视频。
- 修复 macOS 和 Linux 个人桌面版换机后找不到 PostgreSQL 初始化文件、时区数据或动态库的问题。Windows 也修复了以管理员身份首次启动时数据库无法读取临时口令的问题。macOS 安装包随附 FFmpeg 和 FFprobe 的实际许可说明，配套源码可单独下载。
- 修复 Windows 个人桌面版自包含整包无法零参数离线拉起及静默卸载挂起的问题：补齐随包 PostgreSQL 16 `share` 目录与构筑期 `initdb` 校验、CI `TrackEval` 子模块检出、随包 `yoao_native` 编译与孤立 Python 路径映射（`yoao_runtime_app.pth`）、Windows 运行时 `YOAO_LIBVIPS_DIR` 加载与 `os.add_dll_directory` 句柄保活、`GarnetServer.exe` 子目录探测、`pg_ctl` 管道句柄防卡死与重启保留 `desktop.env` 凭据键；将 Windows 默认应用数据目录对齐至 `%LOCALAPPDATA%\YOAO Personal`；在普通桌面用户（Medium IL）无权创建 WindowStation 时改在当前站创建隔离私有桌面并按需授权 `S-1-9-1498366287-1` 只读执行权限；为 NSIS 卸载确认框补充 `/SD IDNO` 以确保静默卸载默认保留用户数据与授权原图。
- 修复个人桌面版前端未在挂载前完成 `yoao-asset://` 桌面资产能力握手、TIFF 回退 Worker 缺少授权同步与迟到能力重同步、3D 点云清单元数据未校验桌面 `yoao-asset://` LOD 路径，以及已具备八叉树 LOD 时仍经 Python API 预取完整原始点云文件的问题，并将测试用资产夹具参数严格限定在未打包 `--smoke-check` 模式。
- 修复 Windows 个人桌面版非管理员标准用户在只读运行时目录（通过有序原始 ACE 核验已具备 `ALL APPLICATION PACKAGES` 目录及继承读取执行权限且无拒绝或条件项）或无权创建 WindowStation 的会话中启动 AppContainer 格式适配器沙箱失败的问题，同时在交互式会话下严格禁止回退继承宿主桌面。
- 修复 Windows 媒体工作进程在受限内存 Job Object 中读取小文件时因按最大上限预分配缓冲区引发 `MemoryError` 的问题，并补齐 Windows/macOS 系统 sRGB ICC 色彩配置文件定位与桌面 `storage-gateway` 角色凭据读取。
- 修复 Windows 环境下训练执行器在目录刷盘、私有槽位环境文件读取、进程身份检查与本机只读冻结视图构建时依赖 POSIX 专属接口导致失败的问题。
- 修复 `scripts/ci/fetch-python-artifacts.py` 在 Windows 下误将本地盘符路径识别为非法 URL scheme 的问题。
- 修复 Linux NVIDIA 环境下桌面壳因默认传入 `--use-angle=vulkan` 导致 WebGL2 不可用的问题（调整为 `--use-angle=gl`、`Vulkan,VaapiVideoDecodeLinuxGL` 与 `--enable-unsafe-webgpu`），并修复 `getGraphicsProfile()` 在 GPU 进程就绪前读取状态的竞态。
- 清理个人版前端在搜索框、项目列表、筛选面板与项目设置中残留的团队文案（如成员、待审核、审计追溯与批次分派提示），保持团队版原有功能与文案不变。
- 修复 Windows 个人桌面版在中文路径下迁移、执行后台任务和读取离线包可能失败的问题。内置服务退出后清除本次交付的临时凭据。
- 修复 Windows 个人桌面版因后台进程无法写入临时目录而导致训练数据冻结失败的问题。
- 修复图片上传等请求的预签名参数可能出现在 API 访问日志和上游请求日志中的问题。
- 修复 Windows 加载插件缓存时因缺少 `os.statvfs` 导致本地 API 无法导入的问题。下载前仍会检查缓存盘可用空间并预留安全余量。
- 修复从 Windows 配对 Linux 计算节点时，远端路径被写成 Windows 格式、首次建立通道后部署队列因权限不符而无法读取的问题。
- 修复 Windows 桌面工作区无法可靠创建、检查和恢复私有凭据的问题。初始化时需要配套的原生扩展；缺少扩展或其他用户可读取密钥时会拒绝继续。
- 修复桌面启动计划可能漏报定时任务、误用外部队列配置的问题。受管队列密码不再通过进程命令行传递。
- 修复新工作区中对象存储显示健康却无法建桶，以及 Windows 的 PostgreSQL 在提升权限会话下拒绝启动的问题。数据库仍以受限权限运行。
- 修复个人桌面版初始化程序与 API 分进程启动后无法兑换本地会话的问题。重启后，未使用的旧启动凭据也会失效。
- 修复 Windows 个人桌面版在后台任务进程异常退出后，紧接着提交的任务可能一直等待的问题。使用 Garnet 时需启用 Lua 事务模式。
- 修复 Windows 本机服务在启动命令返回后提前退出、启动失败后仍有子进程运行的问题。重启服务后，旧的退出监视器不再停止新服务。
- 修复 macOS 和 Linux 桌面版在定时任务刚发出时退出，调度器可能报错的问题。
- 修复 Windows 原地引用目录时，未改动的子目录或原图在扫描后可能被误判为已替换的问题。同名替换的文件仍会被拒绝。
- 修复 `pnpm dev:worktree` 三项关键缺陷：`destroy` 遗漏清理 `assets-*-credentials.json` 与 `cache/` 导致后续 `doctor`/`init` 永久报错阻断；`up --mode e2e --scenario filtering` 停机后遗留 `fixture_inference_services.py` 与未封存 `seed-request.py` 孤儿进程导致 `stop`/`exec`/`reset`/`destroy` 死锁；以及 `DEBUG=true` 开发模式下 `botocore`/`urllib3` 向终端倾倒大量包含 AWS SigV4 签名头的调试日志。同时补齐 `dev`/`test` 模式下 `isolated_module_environment()` 遗漏的外部服务与推理变量隔离。
- 修复受限 PostgreSQL 运行角色与模块 `NOLOGIN` owner 分离部署下插件图标存储函数权限缺失与跨模块读表越界问题（Alembic 迁移 `0004`）：将 `delete_unreferenced_plugin_icon` 中的跨模块引用检查下沉至各属主模块只读谓词（`yoao_{inference_topology,labeling,learning,identity}_v1.plugin_icon_referenced(text)`），并在 `pg-module-owners-grants.sql`、`pg-ordinary-runtime-grants.sql` 与 `pg-ordinary-runtime-verify.sql` 中补齐 `yoao_settings_v1.plugin_icons` 表归属及 4 个 `*plugin_icon*` 函数授权与核验。
- 修复远端 SSH 容器部署与升级（`deploy_inference_ssh` / `update_inference_plugin`）在预检和启动前未执行镜像声明的 `io.yoao.plugin.prepare-assets-command` 的问题：依赖预拉取权重清单（如 `rapidocr`）的 CUDA/CPU 镜像现可直接经 SSH 首次部署到空状态目录；同步补齐失败回滚时的远端状态目录清理、官方资产摘要核验与自动批准、以及部署弹窗与接口的 `prepare_assets` 开关透传。
- 修复插件市场连接已有服务时，免认证服务能探测却无法预测、独立启动的插件缺少身份，以及连接失败后地址被占用的问题。已由平台管理的服务请从原安装启用项目。断开直连不会停止外部进程。
- 修复多版本 Python 共存时本机插件预检通过却选错解释器的问题。推理服务健康检查过期时，预标注会提示刷新状态，不再误报权重不可用。
- 修复在存储管理中删除远端连接成功后，详情弹窗仍提示位置不存在或无权查看的问题。
- 修复通过内网 HTTP 访问平台时，在数据集接入向导中新建 S3 或 SFTP 连接会因 UUID 格式错误而失败的问题。
- 修复引用视频跨节点生成派生文件和播放兼容转码时的校验失败。时序点云挂载后可首次关联场景项目；不同数据源的同名帧和标定不再混用。同步时，迟到相机、传感器冲突和影响已有帧的标定进入人工复核，登记部分失败时不自动建任务。
- 修复站点 Agent 协商大文件读取时可能突破管理员明确设置的 64 MiB 上限的问题。
- 修复多模态回放切帧时点云投影与相机画面错位、视频质检定位在精确帧显示前就绪的问题。
- 修复大图高清瓦片重新加载后无法选中标注，以及快速切换任务后 GPU 渲染无法恢复的问题。
- 修复工作台讨论面板与 3D 多模态 2D 相机画布的三处回归：虚拟化评论/问题列表挂载时同步应用列表高度、防止弹性布局压缩列表高度误触提前翻页，并在从问题详情返回问题列表时恢复阅读滚动位置；问题详情顶部哨兵在首次停留在顶部或加载出错后不再误触/循环自动拉取较早回复；3D 多模态工作台在浏览器刷新恢复持久化布局时保留活动 2D 相机面板渲染，避免重新加载后相机页签出现空白画布。

- 修复受管插件镜像构建、远端部署器运行、训练器试训核验与远端推理数据通道的四项问题：RapidOCR 镜像构建改用 `pretrained_manifest.descriptor()` 公共接口（兼容旧清单），修复升级插件仓库后的导入失败；补齐 `bootstrap-remote-deployer.sh` 缺失的运行辅助模块并跳过独立远端节点无 `app` 时的离线包轮询报错刷屏；修正 `yoao-trainer/v1` 试训固定样例（`imgsz=128`、无 `nc` 的 `data.yaml`、`classes.json`、`classes_digest` 与容器用户映射）以匹配官方 Ultralytics / LibreYOLO 训练器校验契约；`GET /api/v1/admin/inference-data-channels` 及相关单实例接口过滤已退役插件记录，不再在远端推理数据通道面板展示历史退役端点。

- 修复图片工作台进入 Mask 编辑模式时，悬浮的「选中对象」信息卡仍停留在画布右侧遮挡绘制区域并与 Mask 工具面板重叠的问题（退出 Mask 编辑后自动恢复原有展开/收起偏好）。

- 修复进入图片审核后认领已成功，工作台仍显示「正在认领」且无法通过或退回的问题。

- 修复图片标注时「沿已有边界」遮挡多边形工具菜单，导致无法点击「更多设置」开启连续创建的问题。

- 修复管理页搜索和侧栏快捷键在长按、编辑文字或操作菜单时误触的问题。工作台切出窗口后会结束画布平移和 3D 漫游，返回时松开空格不会误播。任务锁续期后可以继续微调图片框。微调按批次保存，保存完成前暂停该批标注的撤销和重做，失败时保留未保存的位置，切题前可重试或确认放弃。
- 修复独立 uv 环境安装已匹配官方包仍要求填写目录的问题。本机和 SSH 目标都支持自动取包。切换节点、设备或重试时会重新匹配，不会沿用上一次的包。
- 修复本机 CPU 推理插件异常退出后无法重启或卸载的问题。部署节点须确认同一次系统启动中的原 uv 进程和进程组均已退出，平台再核对作业、实例和启动代次。
- 修复推理插件更新超时后可能误删正在接收流量的新实例的问题。切流结果未确认时，部署节点保留两个实例，阻止重复更新或卸载。
- 修复推理插件更新时因内置试跑图片损坏，导致新旧版本均未通过验证、原服务被误停的问题。
- 修复按需下载权重的 uv 插件更新时因候选实例缺少授权而回滚的问题。本机和 SSH 更新会核对权重清单，只复用仍获授权的模型规格，并用其中一项试跑。
- 修复插件更新前可能把仍在处理推理请求的实例判为空闲的问题。切流后，旧请求可在原实例上完成。
- 修复推理插件切流后，详情页仍可能把策略修改或再次更新发给旧实例的问题。新实例尚未确认时暂停操作。
- 修复刷新后旧作业结果覆盖定时顺延原因的问题。更新详情会保留本次顺延时间、原因和检查时确定的镜像摘要。
- 官方插件更新按目标机核对版本、入口和制品摘要。缺少匹配的安装包或镜像时清除旧候选，保留运行实例。相同的依赖锁和启动入口不再视为相同安装包。
- 部署队列不再挂载给普通 Worker 和 Beat。升级时请先停旧消费者，保留原卷，启动 API 后再启动新消费者。定时更新和批量推理分别使用独立授权。
- 修复查看日志、预检或清理 SSH 实例时可能意外启用服务的问题。恢复启用需单独授权；重启回包丢失后核对原作业和实际启动身份，不重复启动。
- 修复训练或预览材料签发失败后槽位一直被占用的问题。确认未交付才释放槽位，结果未明时保留租约。登记存储上传回包丢失后，按原版本核验内容和回执，避免重复发布。
- 修复符合 `yoao-trainer/v1` 的训练器在试训参数校验时因命令行选项错误而退出的问题。

- 加固插件安装、升级切流、跨机 SSH 受限通道与训练器试训链路可靠性（前向迁移 `bo0571`）：
  - 移除本地部署队列的固定成功桩实现，补齐原子切流事务锁（`pg_try_advisory_xact_lock`）、丢失响应对账、提交时修订与进程身份核验、`drain_and_replace` 独立候选端口分配及官方 `uv_venv` 离线包/权重引用复用。
  - 修复远端隔离 CUDA 容器资格测试缺失 `--entrypoint` 覆盖与非 `enforce` 模式下 GPU 激活前未落盘健康观测的问题；修复直连推理试跑跳转未等待项目后端列表导致的默认实例回退。
  - 修复推理与训练受限 SSH 数据通道在 Runner 侧的凭据领取、接口转发及回程失败探测/通道优先级判定，确保仅出站 SSH 环境下真实图片读取、训练分片续传与超租约断网断点续训正常收口。
  - 补齐训练器试训日志按序号分批上报与 422 恢复记录保留，并在 `bo0571` 与官方权限 SQL 中收口受限角色对 `public.scene_tracks.owner_sensor_role`、训练完成清标函数（`yoao_jobs_v1.clear_training_execution_lost`）及 `0569` 相关函数的最小权限授权。

- 预标注编辑或复制编排时保留模型的类别筛选。清空或手选范围后，先前的批量选择不会覆盖新范围。“创建并去执行预标”会选中新建的编排。
- 视频预标注按每个视频的源帧率计算采样步长，并在任务受理时保存。重试沿用原采样计划。部署时请先应用迁移 `bo0561`，再同步更新 API、媒体服务和任务执行进程。
- 通知中心的“全部”和“进行中”均能找到较早启动的后台任务，即使最近一页任务都已结束。旧模型市场链接直接跳转到对应页面，避免额外请求。
- 显卡账本重置由推理服务在其所用的 Redis 中执行。遇到活动租约或并发修复时会拒绝重置，避免误删运行中的任务记录。

- 优化视频逐帧预标注的抽帧解码与定位性能，并修复并发冷启动导致的 GPU 503 误失败问题：
  - 在受管保留视频执行器（`VideoInputExecutor`）中新增单视频受验本地缓存与指纹完整性校验，避免同一视频每帧重复从对象存储下载与全量 SHA-256 校验；同步为单帧与分段抽帧补齐数据包关键帧索引快速定位（`-ss` 配合 `-copyts` 及精确 PTS 窗口筛选，不满足安全条件或存在解码告警时自动回退至线性帧号解码）与分段单次遍历批量抽帧，在保持逐帧租约、校验和与像元一致性的同时显著降低视频逐帧提取耗时。
  - 修复多个并发请求同时命中冷态（`UNLOADED`）GPU 后端时，后继请求在卡片队列释放后直接撞上 `RESERVING`/`LOADING` 状态并立即返回 `503 gpu_arbiter_not_ready` 的竞态缺陷：后继请求改为立即释放卡片队列票据、在准入超时预算内等待领跑请求完成加载并无缝转入常驻（`RESIDENT`）准入路径；同时为逐帧预标任务（`predict_video_segment`）补齐针对瞬态可重试 GPU 503 准入错误的有界退避重试（休眠前先回滚事务、按次刷新请求标识并响应任务取消）。

- 补齐后台任务终态通知与历史可见性：修复视频逐帧预标注成功完成时未发送 `job.completed` 通知的问题并补齐成功、失败与跳过帧数摘要；将批量创建任务、媒体元数据回填、训练增强预览与视频轨迹质检纳入终态通知发送与异常收尾范围；修复数据集扫描、登记、质量检测、媒体回填、存储占用统计、视频资产重试及受管原件核验与回收等无项目归属的个人后台任务通知在收件箱中被过滤的问题（严格保持账号与项目权限隔离）；修复后台任务记录定期清理后对应历史通知与导出通知从通知中心消失的问题。

- 修复视频项目在预标编排与执行页选择仅声明了工作台交互式分窗追踪（`is_interactive=true`、`batchable=false`，如 SAM 3）的模型服务时，将原因误报为「未声明视频追踪模型（tracker）」、在编排工作台重复渲染两次告警条，以及拓扑卡片错误回退显示图像文本检测模型并渲染无效提示词与参数表单的问题。

- 修复视频项目在「逐帧图像检测」模式下单阶段运行回退为整段追踪、多阶段运行报错失败的问题；修复套用项目默认多阶段编排后工作台未回填阶段配置且执行时退化为单模型的问题；修复流水线阶段改挂父节点后校验失败的问题，并修复后台任务面板与批次历史失败重试跳转失效。

- 修复部分扩展名为 `.mp4`、带 IMKH 文件头的 MPEG-PS 录像无法在项目中播放的问题。工作台使用经校验的 H.264 副本，按首帧校正时间轴。数据集不再把缺少元数据一直显示为生成中，补生成失败时会提示原因。
- 修复视频工作台迁移至统一播放栏（`PlaybackDock`）后，问题定位视图未接通时间轴窗口控制导致问题定位长期停留在准备态、时间轴缩略条缺少可点击与键盘聚焦的问题标记，以及跟踪复核范围摘要条与剩余待审区间快速跳转入口缺失的问题。
- 修复视频工作台带孔多边形整体拖拽或拖动顶点期间，画布交互层因中途重渲染重建 `sceneFunc` 与点数组而将拖拽预览回弹至拖动起点的问题，改为在拖拽会话内通过稳定绘制回调读取实时几何。
- 修复离开视频工作台或刷新访问令牌后，原视频原生播放租约滞留在热缓存池未立即释放以及令牌刷新后使用旧凭据退租触发 `401` 的问题，在退出工作台作用域与令牌变更时立即回收活跃及预取租约，并在同会话刷新后使用最新凭据退租。
- 修复工作台任务队列与标注列表行（`QueueRow`、`AIInspectorPanel`）中隐藏原文节点横向溢出遮挡点击区、行尾「更多操作」按钮与右侧浮动滚动条热区重叠及滚入视图时首行被吸顶分组头遮挡的问题，以及焦点位于未展开的延迟筛选组合框（`DeferredFilterCombobox`）时单键快捷键误触发工作台操作的问题。
- 修复 3D 点云工作台轨道相机阻尼按帧数衰减导致低帧率或软件渲染环境下松手后持续滑行数十秒的问题，改为按真实帧间隔做指数时间归一化，保持 60Hz 手感并确保低帧率下迅速停稳。
- 修复工作台切换布局预设后底部居中撤销提示（Sonner Toast）拦截面板向画布底边拖拽停靠的问题，面板拖拽期间通知层自动透传指针事件。
- 修复 3D 测量工具未选点草稿态下状态胶囊始终显示 `0.00 m · 0 点` 且无法展示已保存测量条数的问题，无草稿时恢复展示已保存条数。
- 修复 3D 工作台拖动不透明浮动面板时 `PointCloudScene` 重复拆分子裁剪区域并逐像素重绘完整点云的问题，仅在主画布几何或透明三视图重叠区域变化时触发重绘，提升浮动面板拖拽流畅度。
- 修复 3D 质检侧栏打开期间定位选中对象时，悬浮选中信息卡（`SelectedAnnotationCard`）覆盖右侧「3D 质量检查」面板的问题；默认位置同步避让已开启的质检侧栏宽度。
- 修复相机 2D 画布（`Camera2DStage`）中「3D 种框」单次拖动即退出的问题，恢复连续种框模式（`Esc` / `V` 退出）并在保存期间禁用重复拖动并展示保存提示。
- 修复工作台任务队列中间省略文本（`QueueText`）的视觉覆盖层缺少 `pointer-events-none` 导致拦截文件名节点点击的问题。
- 修复全局主题宿主与插件市场使用独立缓存键重复拉取 `GET /api/v1/auth/me/preferences` 的问题，统一复用共享用户偏好查询缓存并保持写入同步。
- 修复工作台悬浮选中信息卡（`SelectedAnnotationCard`）默认水平位置未避让右侧停靠面板导致遮挡 3D 三视图精修与标注详情列表的问题；未手动拖拽时默认贴靠主画布右侧内缘显示。
- 优化 3D 点云三视图邻域裁剪阈值并在非选择工具（连续建框、点级分割、测量）期间自动分离变换手柄，消除建框点击误触手柄与中等规模点云在软件渲染下的帧堆积卡顿。
- 修复工作台「更多工具」溢出菜单关闭退场动画期间 `aria-expanded` 延迟归零导致 `Escape` 后立即按工具快捷键（如 `V`）被交互守卫吞掉、退场中再次点击无法重开，以及点击画布空白关闭工作台下拉菜单时事件穿透落点的问题。
- 修复工作台进入阶段 `secondaryProjectId` 尚未就绪时，`usePreannotateConfig` 在 `projectId` 为空字符串的情况下误发 `/api/v1/projects//ml-backends/{id}/setup` 与 `/capabilities` 请求导致 HTTP 404 的问题。
- 为导出媒体条件 `PutObject` 与受管成员写入失败补充可按尝试标识（`attempt_id`）关联的脱敏 Worker 私有诊断日志，记录耗时、分类与白名单校验后的 S3 错误码/HTTP 状态/请求标识，在不泄露敏感信息、不增加重试且不伪造服务端结果的前提下区分超时、连接中断与服务端错误。
- 修复格式适配器插件声明了导出能力却无法导出的问题：图像项目的导出弹窗与数据管理器选任务导出均动态列出已启用的格式插件（如 LabelMe JSON）并通过 `SchemaForm` 填写选项（含必填项），导出预检将栅格 Mask 标记为不支持而非无损，导出作业冻结时记录插件版本与 `format_options`，执行时调用插件 `/export/render` 并把返回文件写入导出包；插件在导出期间被停用或升级、凭据或出网校验失败、返回文件与平台文件或延迟下载媒体路径冲突（含大小写折叠冲突）或超出文件数预算时，作业以明确错误码失败。插件导出暂不支持视频与点云项目，暂不携带栅格 Mask 标注（跳过数量记录在 `data_contract.json`）。
- 修复插件市场同步官方目录后，飞书、钉钉和企业微信的个人群机器人仍显示通用铃铛的问题。它们现在与各自的官方通知插件共用图标。
- 修复工作台上下文工具胶囊（`ContextToolbar`）在悬停或聚焦自动展开后被首次点击误收起的问题。
- 修复包含图片与视频任务的混合项目中，打开视频任务或预取邻近任务时误向图片任务请求 `/video/manifest` 与 `/video/segments` 导致 HTTP 400 的问题。
- 修复通知渠道投递 Worker（`run_notification_channel_deliveries`）未读取「系统设置 > 插件出网白名单」数据库动态覆写的问题，确保管理员在线放行的主机与明文内网列表实时生效于 Celery 投递链路。
- 修复「模型市场 > 注册管理 > 服务池」在受管容器插件启用后单实例服务池仍处于 `enabled=false`（`pool_disabled` / 离线阻塞）以及退役或失败尝试残留孤立服务池与成员记录的问题：激活/注册插件自动启用单实例服务池，退役或撤销预留时自动移除成员并删除空池，拓扑、运行态快照、实例列表与模型目录过滤退役插件记录，并附前向迁移 `bo0557` 清理历史遗留数据。
- 修复浏览器批量导入文件时，同一批次的上传请求相互冲突导致部分文件导入失败的问题。文件仍可并行传输，数据集短暂繁忙时会自动重试申请上传地址或确认入库，无需重新传输文件。
- 修复「系统健康 > 性能监控」重复纳入已退役/未启用插件实例及远端受管 GPU 节点无法回退到权威宿主机归属（导致「宿主机未确认」与 GPU/容器指标缺失）的问题（附前向迁移 `bo0556`）。
- 非 Scene 点云项目只创建单帧标注，3D 和相机视图不再显示轨迹切换。Scene 项目可在新建项目或「类别与属性」中为 3D 框和支持轨迹的相机工具分别选择「单帧与轨迹」「仅单帧」或「仅轨迹」。
- 修复 3D 工作台悬浮相机拖动范围与画布错位的问题。拖动一个相机时，同侧的其他相机不再自动移到中间。
- 3D 场景中，轨迹框只显示在「轨迹」列表，已固化的相机框显示在「人工」列表并标记为「3D 联动」。启用 2D 矩形框工具后才能采用投影。使用选择工具点击相机画面中的投影可选中对应的 3D 框。
- 修复点云质量检查因数据库权限不足而在扫描开始时失败的问题。
- 修复 3D 点云工作台循环播放轨迹时页面可能因内存耗尽而卡死的问题。通过轨迹列表或「播目标」开始回放时，播到目标末帧会回到目标首帧，不再继续播放到场景末尾。
- 修复视频工作台 `ClassPalette` 标题栏未随当前视频工具同步、未选中轨迹时 `Home` / `End` 失效，以及 `ViewportDisplayHeader` 在视频模式错误暴露仅属二维吸附网格的 `gridOverlay` 项；同时修复 3D 工作台 `Alt+Shift+←/→` 误触发跨帧延续而非大步横移、以及快捷键防抖误匹配旧 `[data-scene-timeline]` 选择器的问题。
- 修复邀请邮件发送、受邀注册加入用户组及项目失败的问题。项目管理员只能管理自己发出的邀请；项目转交或邀请人停用后，失效链接不再授予权限。重复接受邀请不会重复添加成员。
- 修复开放注册失败和验证邮件无法投递的问题。自助注册使用 Viewer 角色，是否需要验证邮箱遵循部署设置。验证和密码重置链接使用管理员设置的前端地址。
- 修复使用独立签名密钥时登录与续期的凭据不一致、输入错误密码返回服务器错误的问题。同一登录令牌只能成功续期一次。
- 修复登录页读取开放注册状态时返回 500 的问题，注册入口随管理员设置显示或隐藏。
- 减少视频标注时叠加的画布数量，避免播放和使用蒙版工具时出现图层过多警告。
- 修复视频连续播放时反复重置编辑状态导致的更新错误，以及使用蒙版工具暂停 4K 视频时页面可能卡住的问题。
- 修复密集标注打开和全选卡顿、缩放后拾取错位、掩码更新残留、暂停视频切帧时显示旧画面，以及大图边缘缺块和清晰度提示不消失的问题。
- 修复跨域预览图导致大图渲染回退，以及内存有限时 4K 视频分片反复转码失败、无法精确逐帧查看的问题。
- 修复图片金字塔并发写入时任务停滞，以及 PCD、LAS、LAZ 通过直传、压缩包或目录扫描导入后未被识别为点云的问题。
- 修复小体积原件读取器缺少操作系统文件描述符导致视频探测、衍生分片与导出转码失败的问题，同时修复 3D 缓冲播放暂停时误锁旧帧、异步点云场景创建过期实例覆盖当前视口、工作台任务预取取消抛出未捕获异常以及面板标签初始化输出控制台错误的问题。
- 优化 3D 点云工作台画布与俯视渲染体验：将左下角渲染器状态与点数统计合并至画布顶栏并按实测宽度自适应折叠置顶控件，移除连续建框等冗余底部提示文案，左右悬浮相机改为独立纵向轨道消除默认重叠，缩小坐标轴导航球并贴左下角且修复顶部 `Z` 字母裁切，同时修正正交俯视（BEV）下的点大小换算与 WebGPU 衰减着色器切换，消除点云异常放大。
- 修复 3D 点云工作台在选中 3D 框时 `Space` 播放与方向键切帧被图片热键拦截、选中 3D 点掩码（`point_mask_3d`）无法用 `Delete/Backspace` 删除，以及新建 3D 点掩码无法通过 `Ctrl/Cmd+Z` 撤销的问题。
- 修复视频工作台播放 4K 等高帧率视频时触发嵌套状态重置循环报错、播放中时间轴帧号来回闪烁以及播放完毕后末帧播放头溢出导致时间轴高频抖动的问题。
- 工作台 AI 待审列表在窄栏保留长类别名的首尾，调整面板宽度时不会意外关闭已展开的操作。审核状态栏的图层按钮保持可读行高。
- 修复 Assets Source 因缺少已注册的存储操作而无法启动的问题。
- 恢复现有数据库的连续升级，修复新建库的遮罩写入密钥、数据库函数权限、审计分区及审计和绩效日报初始化。
- 修复批量图片预标注在首题提交后取消可能留下空统计的问题。后台任务保留已写入的预测、累计费用和失败重试范围，并将本批未完成的题目计入跳过数。
- 修复 API、Celery 和对象存储镜像构建及隔离工作区启动，恢复邀请、验证、密码重置邮件投递和旧图片金字塔对象回收。使用独立通知发布器的部署可继续通过受限 Redis 账号投递实时事件。
- 恢复对象存储迁移和恢复演练、历史任务数据集关联回填及 ML 后端维护命令。部署可继续用受限账号手动维护审计分区、归档历史数据和回收未被引用的历史 Mask 对象。
- 全局搜索有输入时，按一次 `Esc` 即可关闭并将焦点还给原控件，不再需要先清空搜索词。
- 全局顶栏在窄屏自动换行，避免退出登录等操作被裁切。通知、后台任务和性能面板在顶栏下方打开。
- 工作台区分任务列表读取失败和确实没有任务；读取失败时可重试。登录和密码找回表单支持按标签聚焦，重发验证邮件成功后不再显示为错误。弹窗和页面滚动遵从系统的减少动态效果偏好。
- 项目管理和项目总览的工具栏与统计区、表格外沿对齐。窄窗口只横向滚动表格；出现纵向滚动条时，表头与数据行仍按列对齐。
- 管理页面统一页边距。设置和项目设置切换页签时页头保持对齐，进入 Data Manager 时项目标题也沿用同一条对齐线。
- 加快图片与视频工作台的首次打开及连续切图，修复原图、大图瓦片或审核画布偶尔无法加载的问题。
- 修复读取缩略图、预览帧或播放分片时，保存标注、提交质检、采纳候选或提交问题偶尔误报「任务忙」的问题。
- 改善视频播放名额的回收和恢复。修复跨任务定位问题时丢失视图，以及读取中的旧任务影响后续播放的问题。
- 修复跨窗视频追踪的目标衔接。部分审阅后可继续批量接受或放弃剩余候选。
- 修复 Mask 编辑、质检版本对比、粘贴到视频保持帧以及候选批量采纳的问题。保存成功提示会等到服务器或离线队列确认。
- 修复图片和视频预标的取消、覆盖及失败重试。失败时保留旧预测，模型漏回结果会记录为失败；有效的零检测结果仍可正常完成。
- 修复目录图片、ZIP 和浏览器直传的导入问题。整包导入失败时会回滚样本登记，追加上传完成后直接打开数据集详情。
- 修复图片、视频和点云导出的格式选择、预检和下载问题。缺少来源绑定的旧未完成图片导出须重新发起。
- 修复训练数据构建和预览滞留，取消或失败的训练可从最近已保存的检查点续训。
- 修复工作台弹窗的键盘焦点、窄屏下的内容裁切，以及管理列表把读取失败误显示为空结果的问题。
- 修复掩码质检切换基线后可能显示旧对比结果的问题。3D 自动贴合不再覆盖计算期间更新的标注。
- 降低长视频掩码浏览和多路相机增强预览的内存开销。

### Security

- 收紧普通应用账号的权限，禁止绕过项目权限直接读取或删除已保存的任务视图。删除项目仍会一并清理该项目的视图。已有环境须重新应用运行时授权。
- 限制工作台解码 TIFF、PCD 和绘制复杂多边形的资源开销，避免问题素材阻塞浏览器。
- 本地 WebGPU 基准只提供测试页面和合成素材，不再暴露工作树文件或代理应用接口。

- 修复后台任务读取、取消和原图交付时的权限复核。通知仅发给当前有权查看对应作业的账号。
- 收紧模型服务令牌的访问范围。已有部署须按升级指南重新应用服务账号权限。

## [0.26.2] - 2026-10-28

### Added

- 在线学习支持冻结已审核的图片检测和实例分割标注。负责人可比较数据版本、查看类别和划分分布，并下载包含原图和标注的训练包。
- 项目可使用 Ultralytics 或 LibreYOLO 训练图片模型。新建实验支持参数分组、增强预览、配方、草稿恢复和有预算的参数搜索，训练中可查看曲线和日志，也可停止、续训或下载最佳权重。
- 训练结果可加入项目模型，经加载试用和逐样本评估后设为默认预标模型，并可随时回退。实验比较分别展示最佳权重评估和最近一轮指标。
- 在线学习提供可选的自动训练，以及由人工决定是否接纳的主动选样；采纳的样本可组成新的人工标注批次。
- 数据集可直接登记本地目录、S3、只读 SFTP 或站点 Agent 上的图片，也可复制到平台存储。支持扫描、预检、定时同步、逐项接纳变化和配置同内容备用来源。
- 数据集详情新增表格和网格预览、组合筛选、保存视图、质量检查及人工复核。可归档和恢复数据集，也可按当前筛选范围关联项目。
- 存储管理新增来源诊断、平台对象占用、完整原图缓存和原件保留设置。管理员可预览维护影响、复制并验证迁移数据，再按用途切换新写入位置。
- 引用图片可用于预标、Mask 修复、训练和导出。导出项目、批次或选定任务时，图片、视频和点云文件按提交时的范围和原件版本打包。
- 管理员可安装推理插件并按模型规格审批权重。官方插件覆盖检测、OCR、分割和视频追踪，自定义插件可通过独立的 Plugin-SDK 开发。
- Python SDK 和 CLI 扩展了任务、数据集、标注、通知、预标、在线学习及运维操作，可离线查询命令能力。终端界面新增训练队列和执行详情。

### Changed

- 模型市场拆分模型目录和协议能力，规格在详情中选择。AI 预标可按项目或模型服务搜索，工作台按实际处理范围显示「单图」或「单帧」。
- 在线学习集中到训练队列和项目训练页。数据、实验和模型列表支持筛选，打开详情再返回可恢复原筛选和页码。
- 列表统一分页，个人头像可直接打开资料设置。工作台顶栏让出版本号的位置，主界面的版本入口仍可查看更新。
- 图片、视频和点云原件改用认证读取。依赖旧原件签名链接的集成须改用新版下载或播放接口；缺少归属的历史媒体预览可能需要重新生成。
- YOLO、RapidOCR、ONNXTools、Grounded-SAM2 和 SAM3 改用独立发布的固定版本插件镜像。自托管部署升级时须核对插件配置、权重和服务启用状态。

#### 迁移

- 从 0.26.1 升级前请备份数据库和对象存储，在维护窗口应用 0175 至 0267 数据库迁移，再同步更新 API、后台服务及 Web。升级后已有新写入时，请按升级指南核对回退路径。
- 旧托管样本需先统一服务使用的对象存储地址，再补登记保存位置并核验原件。使用预标临时输入的部署须启用 import 桶版本控制，并移除旧的整桶过期规则。

详细步骤见 [升级指南](https://yoao-labs.github.io/YOAO-Docs/ops/upgrade-guide)。

### Fixed

- 修复视频精确取帧偏移、跨任务定位讨论和问题时跳回旧任务，以及关闭页面后播放名额未及时归还的问题。
- 修复追踪与 Mask 修复的中断恢复。取消时保留已完成的结果，重复投递也不会重跑已结束的作业。
- 修复预标重试、取消和覆盖时的结果丢失、进度误报及费用统计异常。整组采纳会跳过已驳回的候选。
- 修复图片上传、原图缓存和缩略图的并发读取问题。存储健康检查较慢时仍可使用其他功能。
- 修复旧任务文件、评论附件、审计记录和部分导出无法下载的问题。SDK 下载中断或校验失败时保留已有文件。
- 修复训练数据筛选遗漏、增强预览长时间不可用、续训丢失历史最佳权重，以及修改自动策略时高级参数被重置的问题。
- 修复模型服务启用、认证修改、加载和排空中的错误。模型试用不可用时会说明原因，训练、推理及导入的错误详情也可一键复制。
- 改善窄屏、局域网访问和触屏操作。后台刷新保留现有列表和筛选焦点，避免反复闪动。

### Security

- 项目转移、成员被停用或权限撤销后，旧请求无法继续分派任务、修改评论、删除预测或交付导出结果。
- 搜索、审计、项目统计、存储连接器和原件读取按当前账号可见范围返回，私有项目模板也遵循相同的权限检查。

## [0.26.1] - 2026-10-16

### Added

- 工作台底栏可展开当前工具的鼠标操作和快捷键提示。标注列表常驻显示待审候选和人工标注数量，点击即可跳到对应分组。
- 质检退回可一键填入常见原因。数据管理筛选无结果时可一键重置，勾选任务时列表位置保持稳定。

### Changed

- 更新快速开始、快捷键与审核指南，以及 AI 预标、视频追踪和模型市场的操作演示。

### Fixed

- 修复审核中重复点击或按键可能多次提交，以及通过或退回后仍出现编辑权限错误的问题。
- 修复超大图连续缩放和平移时画布可能冻结的问题。
- 修复文档快速上手页面可能卡死、首页演示截图被裁切，以及自托管 Compose 使用的 MinIO 镜像无法拉取的问题。

## [0.26.0] - 2026-09-21

### Added

- 同一员工账号可在不同项目担任标注员、质检员或观察者。管理员可预览职责变更影响，并在确认后交接未完成工作。
- 管理员可先为尚未分派人员的草稿批次运行 AI 预标，再分派和激活批次。预标候选会留给后续标注员。
- 新版本首次登录时可查看「本次更新」。点击「知道了」后在各设备同步已读状态，也可从顶栏重新打开。

### Changed

- 登录后按项目职责进入标注、审核或只读数据管理。项目和批次导出仅向项目负责人和质检员开放。
- 管理和工作台的危险操作统一使用应用内确认。退回任务先选择原因，再填写补充说明，已跳过任务会预填原跳过原因。
- 平台级标注员和质检员升级为员工账号，保留历史记录；今后由项目成员职责决定权限。自托管升级前须备份数据库，旧版本无法完整表示同一员工在不同项目的职责。

### Fixed

- 修复工作台面板无法停靠到画布及边缘、视频跳帧后回到旧帧，以及中等宽度窗口顶栏重叠的问题。
- 修复在 Markdown 表格内粘贴或拖入图片时偶尔插到表格外，以及数据管理筛选失败后一直加载的问题。
- 修复正在标注的图片无法运行「当前题 AI」的问题，并在任务确实被锁定时显示具体原因。
- 整批送审会提交并锁定所有尚未送审的任务，审核员也可退回仅部分送审的批次。
- 修复退出后用另一账号登录仍被带到旧账号的无权访问页面，以及批量邀请观察者时因项目职责冲突而失败的问题。

### Security

- 参与过标注的人员不能审核同一任务。无法确认历史贡献者的任务须先核实，才能继续审核。
- 撤销成员权限后会停止签发新存储链接。已签发的下载、附件和导出链接可使用至各自到期。
