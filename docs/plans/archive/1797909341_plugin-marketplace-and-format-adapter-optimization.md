# 插件市场职责解耦与格式适配器即插即用实施计划

> Status: 已归档（由[插件体系减法与市场体验统一实施计划](../1797924354_plugin-simplification-and-marketplace-unification.md)承接并完成替代收口；`PR-01`、`PR-02`、`PR-03`、`PR-04a`、`PR-04b`、`PR-05` 保留为基线，原 `PR-06a`、`PR-06b`、`PR-07` 已由新计划的 W1a–W5 替代完成）。审阅基线为 `origin/dev`（`bdbdbe820`）。执行台账：[plugin-opt-run-ledger.md](../evidence/1797909341_plugin-marketplace-and-format-adapter-optimization/plugin-opt-run-ledger.md)。

`/plugins` 只展示可选扩展。11 组内置格式默认可用，治理入口迁至 `/settings/system?tab=imports`。远端推理回程问题在实例详情处理，跨实例总览移至模型市场。官方外置与第三方 `format_adapter` 留在插件市场。**首期保留 HTTP 直连和容器安装，用户只需决定是安装插件，还是连接已有服务。** 运行方式由平台选择。

## 交付阶段与依赖

1. **市场职责清理**：`PR-01` 迁移数据通道，`PR-02` 迁移内置格式治理，`PR-03` 重组目录并按需加载运行态。
2. **格式插件即插即用**：`PR-04a` 实现地址连接、认证与安装身份，`PR-04b` 解决导入作业重复解析，`PR-05` 持久化自定义目录，`PR-06a` 接通 SDK、自动选择制品和一键容器安装。前两阶段共 7 个主仓 PR，构成首期交付。
3. **独立扩展，不阻塞首期**：`PR-06b` 只在确认桌面版或可信本地运行需求后启动，提供受信任的 `uv_venv` 常驻方式。`PR-07` 独立评审隔离与流式协议 ADR、验证原型，再决定是否开放 `uv_oneshot`。两者互不依赖。未获批的能力不显示为可选项。

```mermaid
flowchart LR
    Trunk["origin/dev"] --> PR01["PR-01 数据通道"]
    PR01 --> PR02["PR-02 内置格式治理"]
    PR02 --> PR03["PR-03 市场重组"]
    Trunk --> PR04a["PR-04a 接入与安装身份"]
    Trunk --> PR04b["PR-04b 作业级单次解析"]
    PR03 --> PR05["PR-05 平台自定义目录"]
    PR04a --> PR05
    SDK["Plugin-SDK 服务与包契约"] --> Plugins["YOAO-Plugins 官方样例"]
    Plugins --> PR06a["PR-06a 一键容器安装"]
    PR05 --> PR06a
    PR06a --> PR06b["PR-06b 可选可信本地常驻"]
    Local["桌面需求与宿主授权获批"] --> PR06b
    PR04b --> PR07["PR-07 隔离按需执行"]
    PR06a --> PR07
    ADR["隔离 ADR 与原型通过"] --> PR07
```

- 从最新 `origin/dev` 分别启动 `PR-01`、`PR-04a`、`PR-04b`。其余 PR 从包含全部前置变更的提交切出。`PR-04a` 与 `PR-04b` 可独立验证，但都触及导入执行链；后合入者必须在整合后的 Worker 上复验单次解析、停用与同版本重装。`PR-03` 拆分弹窗时同样保留 `PR-04a` 的注册契约。
- 首期数据库迁移按 `PR-04a → PR-05 → PR-06a` 单线接续。基线为 `bo0572`，不预占迁移号。可选分支若需迁移，按实际合入顺序接续最新单一 head，不以另一项获批为前提。各 PR 核对 `down_revision`、配套冻结 SQL、授权顺序、全新建库和存量升级，不修改已发布迁移。不可逆的数据清理须先备份并验证恢复路径。
- **主要修改范围**见各节，包含直接受影响的调用方、对应测试、迁移授权、生成产物和文档，不是封闭文件白名单。下文 `Web` 指 `apps/web/src/`，`API` 指 `apps/api/app/`。不借机重构其他插件类型。
- **维护者门禁**：除不改变用户操作的 `PR-04b` 外，各 PR 的交互变更合入前须审阅。`PR-02` 开工前另行确认项目管理员权限收回；`PR-06a` 确认受管安装的默认策略和第三方权限提示；`PR-06b` 单独确认宿主执行授权；`PR-07` 先过架构门禁。

## 格式插件的用户操作与首期验收

以下约定只适用于格式插件。平台管理员在初始化时配置部署节点、可用来源、资源与安全策略，不把这些步骤转嫁到每次安装。普通项目成员在导入导出选择器按格式名、适用数据和能力选择，无需知道插件运行在哪里。

- **安装。** 超管在未安装的官方卡片上点击「安装」。平台自动获取制品、启动、核验、登记并启用。第三方入口为「从链接或本地插件包安装」，粘贴链接或选择本地插件包，查看来源、版本、所需权限、可处理的数据及影响范围后确认安装。默认流程不要求先添加到目录、复制清单、构建镜像或再次注册启动。「仅添加到目录」保留为次要操作，不自动执行代码。
- **连接。** 超管选择「连接已有服务」，输入服务地址，确认识别出的格式和能力。只在策略或服务要求时输入令牌。连接不创建容器、不接管外部服务的进程，不要求安装 Runner。
- **管理。** 可用项显示「可用」与「管理」。受管安装可查看状态、更新、回滚、停用、重启和卸载；直连服务可探活、修改连接、停用或断开，不能停止或删除外部服务。断开、卸载与删除目录项分别说明影响，涉及在途作业或其他项目时先确认。项目管理员只保留已有的合法启动操作，不获得安装、连接、授权或卸载权限。
- **反馈。** 以真实作业及实例状态显示「安装中」「正在检查」「可用」「已停用」或具体失败原因。安装与连接成功都必须使匹配的项目格式列表可选，无需再次启用或刷新页面。显示适用模态及方向；从项目发起时提供返回原项目的入口，不在 URL 中携带凭据或上传内容。失败时保留已填的非敏感信息，给出下一步，例如「部署节点未就绪，检查节点」或「服务需要令牌，请输入后重试」。不能将入队、镜像构建成功或已存目录当作可用。
- **高级部署设置。** 仅向有权限的管理员按需展示节点、制品摘要、手工构建、端口、日志和策略允许的运行方式覆盖。默认流程不展示 `direct / managed`、`container / uv_venv / uv_oneshot` 选择器。安全确认、缺失前提、失败原因和对项目的影响不能藏在高级设置中。

首期收口时用同一已初始化的隔离平台验收以下路径。以实际请求、成功回执、项目格式响应及一次真实转换为准，不以按钮点击或提示文字代替。

- [ ] **官方扩展。** 从未安装的 LabelMe JSON 卡片发起 1 次「安装」，无须进入详情或高级设置，完成后在适用项目直接导入并导出。重载页面仍可管理。未发布预构建镜像时也不得增加一次手工构建或部署操作。
- [ ] **已有服务。** LAN 免认证场景只填 1 个地址即可确认连接；严格档保留必要认证。无容器运行环境但服务可达时仍能连接、转换和断开，外部服务保持运行。
- [ ] **第三方扩展。** 分别从有效链接和浏览器选择的本地包出发，各完成一次权限确认后安装。取消确认不创建安装作业；只有目录信息、没有合规制品时不得执行。更换来源、制品或扩大权限后必须重新确认。
- [ ] **开发者与项目成员。** SDK 样例作者只改 `parse_import`、`render_export` 即可完成自检与安装。项目成员仅使用已有选择器完成允许的操作，无需访问市场、输入地址或选择运行方式。
- [ ] **故障与恢复。** 在节点离线、容器不可用、凭据缺失及制品校验失败时，界面指出具体修复入口。修复后从原步骤重试，不重复安装、不静默执行宿主代码。已初始化环境中的正常流程需要用户执行的终端命令、修改的环境变量、手填的 Docker 参数及二次注册或启用操作均为 0。

## 共用验收规则

- [ ] **执行环境。** 每个 PR 使用独立工作树和已核实的一次性 PostgreSQL 16 测试库。按[运行环境指引](../../.agents/skills/yoao-runtime/SKILL.md)核对挂载、迁移、受限账号和实际执行队列；刷新受影响的 API、Celery Worker 和 Runner。Runner 重启前检查在途作业，不能在共享节点上演练故障恢复。
- [ ] **定向检查。** 各节列出的 Web 用例在仓库根目录运行 `pnpm --filter web test <测试文件...>`，并运行 `pnpm --filter web typecheck`；样式改动运行 `pnpm --filter web lint:css-tokens`。API 用例在 `apps/api` 的独立环境运行 `uv run pytest tests/<测试文件> ...`。标注“新增”的用例须随相应切片提交，不能用未命中测试文件的命令作为验收。
- [ ] **真实操作。** Web 场景用新命名的 `agent-browser` 会话，在隔离环境操作真实控件，检查网络、控制台、刷新与持久化。涉及交互的 PR 提交相应角色的临时截图审阅，检查扁平布局、语义令牌、键盘操作、Escape 和焦点恢复。不得注入状态模拟成功，不提交截图基线。
- [ ] **基线与证据。** 下文的现状来自代码审阅，不是实测结果。每项 Perf 先在主干记录基线，依赖前置改动的场景另测直接父提交；新能力不存在时记录旧路径的失败或操作成本。相同构建、角色、数据、缓存和网络条件下比较，记录请求、错误、实际完成量、样本及波动。不得把请求失败、全跳过或缓存命中当作提速。需要比较耗时或资源时交替运行两侧各至少 5 次，记录中位数和范围，无法区分噪声时不宣称改善。
- [ ] **合入条件。** 各 PR 的 Unit、Live、Perf 和适用的审阅门禁全部通过后再标记完成。台账记录提交、命令、结果、失败与恢复证据，隐去凭据。保留失败报告，及时清理一次性环境。按[计划约定](README.md)原地更新状态。

## PR-01 将远端数据通道移至实例详情与注册页

- [x] **依赖与范围。** 从主干启动。修改 Web 的 [PluginMarketPage.tsx](../../apps/web/src/pages/PluginMarket/PluginMarketPage.tsx)、[InferenceDataChannelPanel.tsx](../../apps/web/src/pages/PluginMarket/InferenceDataChannelPanel.tsx)、`PluginGovernanceDetailModal.tsx`、`PluginInferenceRuntimeSection.tsx`、[adminInferenceDataChannels.ts](../../apps/web/src/api/adminInferenceDataChannels.ts)、[RegisteredBackendsTab.tsx](../../apps/web/src/pages/ModelMarket/RegisteredBackendsTab.tsx)、[registry/BackendInstancesSection.tsx](../../apps/web/src/pages/ModelMarket/registry/BackendInstancesSection.tsx) 中的 `InstanceDetailSheet` 和 [marketUrlState.ts](../../apps/web/src/pages/ModelMarket/marketUrlState.ts)。
- [x] **入口与权限。** 删除 `/plugins` 底部常驻面板。在推理治理详情、运行态就绪检查旁及模型市场实例抽屉复用单实例折叠区。只有 `super_admin` 且实例有有效 `registry_id` 时才挂载。注册页新增 `/model-market?tab=registry&registry_view=channels`，仅超管可见；项目管理员直达时回退到允许的 `pools`，挂载前阻断通道查询，不放宽后端权限。
- [x] **查询与操作。** 单实例展开时调用现有 `GET /api/v1/admin/inference-data-channels/{registry_id}`，只有总览使用列表接口。缓存键区分总览与实例 ID；收起、关闭或切换实例时停止相应轮询，迟到响应不得覆盖新实例。探活、保存 `storage-host`、SSH 授权、撤销与断开绑定当前实例，成功后同步两处状态。保留 `aria-label="远端推理数据通道"`、[DataChannelForm.tsx](../../apps/web/src/pages/PluginMarket/DataChannelForm.tsx) 和[运行恢复计划](1797742476_plugin-operations-and-recovery.md) F13 的撤权语义，不复制状态机。若 F13 后合入，在新入口复验其取消和迟到回执场景。
- [x] **结果。** 浏览插件不加载通道；超管在告警实例上直接修复回程，按需查看所有远端实例。
- [x] **Unit。** 运行 `PluginMarketPage.test.tsx`、`InferenceDataChannelPanel.test.tsx`、`PluginGovernanceDetailModal.test.tsx`、`RegisteredBackendsTab.test.tsx`、`marketUrlState.test.ts`，补抽屉与单实例客户端用例。覆盖未登记和已退役实例、项目管理员深链、快速切换实例、总览刷新、操作目标及轮询释放。
- [x] **Live。** 准备两条真实远端实例。超管从弹窗和抽屉分别探活，修改其中一条回程地址并核对另一条未变，在受控节点完成授权与断开。刷新总览保留视图。再以项目管理员访问同一深链和抽屉，确认无通道控件、无通道请求。（注：隔离 `dev:worktree` 无独立 GPU authority 服务与 SSH Runner，超管抽屉展开与 SSH 授权另由单测覆盖，详见台账。）
- [x] **Perf。** 以存在 `channel_connecting` 或 `channel_connected` 的环境为基线，记录当前默认列表挂载及轮询。分别在目录、已启用页静置 30 秒，通道请求和活跃通道轮询均须为 0；展开单实例时列表请求须为 0，关闭后不得继续轮询。通过网络记录和定时器用例核对。

## PR-02 将内置格式治理迁入高级设置

- [x] **依赖与权限决策。** 依赖 `PR-01`。拟将平台级内置格式的启用与停用统一收归 `super_admin`。现有[项目管理员恢复用例](../../apps/web/src/pages/PluginMarket/BuiltinFormatPlugins.test.tsx)和[后端 RBAC 用例](../../apps/api/tests/test_builtin_format_governance.py)允许项目管理员重新启用 COCO。这是权限变更，须维护者明确批准后再实施，不能仅隐藏按钮或删除用例。若不批准，先改计划，保留可访问的仅重新启用入口，不开放高级设置。（已获维护者批准并落地。）
- [x] **范围。** Web 的 `pages/Settings/{advancedSettingsCatalog.ts,SystemSettingsSection.tsx}`、新增 `BuiltinFormatGovernanceSection.tsx`、[BuiltinFormatVariants.tsx](../../apps/web/src/pages/PluginMarket/BuiltinFormatVariants.tsx)、`pages/PluginMarket/{PluginMarketPage.tsx,pluginMarketTypes.ts,ProjectAdminInstancesTab.tsx}`、[ImportFormatSelect.tsx](../../apps/web/src/components/mask-formats/ImportFormatSelect.tsx)、[ExportFormatPicker.tsx](../../apps/web/src/components/ExportFormatPicker.tsx) 及四类弹窗调用方。API 的 [plugins.py](../../apps/api/app/api/v1/plugins.py) 和内置格式治理接口。保留 [ADR-0218](../adr/0218-format-adapter-unified-registry-and-v2-protocol.md) 的家族聚合、训练保护和项目格式描述符。
- [x] **权限与数据。** `GET /api/v1/plugins/instances` 向项目管理员返回的内置项必须为 `can_start=false`，对已停用项用 `start_blocker_reason` 说明仅超管可恢复。项目管理员通过 `POST /api/v1/plugins/instances/format_adapter/{instance_id}/start` 启动内置家族、子目标或兼容别名时一律返回 `403`，不得改变状态、递增修订号或记录成功审计。保留超管治理接口及项目管理员对已部署外部实例原有的合法启动能力。目录状态、实例及管理列表仍保留原有响应结构。
- [x] **设置。** 将 `/settings/system?tab=imports` 改名为「数据导入与格式」。在批量 `<form>` 外独立展示 11 个家族、变体、模态、导入导出能力及 `required_by` 原因，支持顶部搜索。YOLO 常开且不可停用；其他开关即时提交 `expected_revision`，停用前确认，冲突时刷新状态。不得写入 `dirtyKeys` 或覆盖已有草稿。成功后失效 `admin/format-adapters`、`plugins/catalog-status`、`plugins/instances` 及项目 `formats` 查询；使用本地状态的向导重新打开时重取。
- [x] **市场与入口。** 在目录、已启用、治理、项目管理员实例、搜索和计数中排除内置格式，清理 `tier=builtin`、`mode=builtin` 及旧 URL，保留 LabelMe JSON、第三方 v1/v2 及个人通知渠道。标注导入、预测导入、项目导出、数据管理器选任务导出均链接到 `/plugins?cat=format_adapter`。超管显示「接入自定义格式插件」，项目管理员显示「查看可用格式插件」，普通成员不显示。跳转前关闭弹窗；没有 Router 时不调用导航钩子。预测入口不得暗示外部格式已支持预测导入。
- [x] **结果。** 新库未启用可选插件时计数为 0，显示「尚未启用任何插件」。超管在一处启停内置格式，项目管理员看不到无法执行的接入操作。
- [x] **Unit。** 运行 `SystemSettingsSection.test.tsx`、`SettingsPages.test.tsx`、`BuiltinFormatPlugins.test.tsx`、`PluginMarketPage.test.tsx`、`MaskFormatImportWizard.test.tsx`、`PredictionImportWizard.test.tsx`、`ExportModal.test.tsx`、`DataManagerTaskActions.export.test.tsx`、API 的 `test_builtin_format_governance.py` 和 `test_plugins_marketplace.py`。将原重新启用用例改为验证新权限、旧入口拒绝和超管可恢复，保留无 Router 场景。
- [x] **Live。** 四种角色核对页面和直达权限。超管搜索 `nuScenes`，停用 COCO 后核对项目 `/formats` 与四处选择器，再恢复。确认 YOLO 锁定、开关不触发未保存提示、已有草稿不丢失；管理角色分别验证文案、关闭和跳转。
- [x] **Perf。** 在无可选插件的新库记录旧计数和内置卡片数。新市场各视图内置格式条目数、未安装时的启用计数及单独切换开关产生的批量表单脏项增量均须为 0。对照项目列表响应，避免因查询失败误判为空。

## PR-03 按功能域重组市场，按需加载运行态

- [x] **依赖与范围。** 依赖 `PR-02`。修改 Web 的 `pages/PluginMarket/{PluginMarketPage,PluginDetailView,PluginInferenceRuntimeSection,UrlPluginInstallModal}.tsx`、`urlPluginRegistry.ts`、模型市场 URL 编解码及查询调用方。拆出 `PluginCatalogView.tsx`、`PluginGovernanceTable.tsx`、`PluginMarketModalHost.tsx`。
- [x] **目录。** 按「AI 推理与训练」「通知与协作」「数据与格式扩展」「外观与工作台预设」分组，官方和第三方用徽章区分。用 `!isManager` 判断 `employee` 和 `viewer`，优先展示能启用的主题、预设及个人通知；超管和项目管理员均保持管理视角。
- [x] **格式卡片。** 主信息为格式名、来源、支持的模态和导入导出能力、当前状态。按角色和实际能力显示一个主操作，已接入项用「管理」。将「连接已有服务」放在格式分组和筛选结果的可见位置。`PR-04a` 接入地址识别，`PR-06a` 才开放一键安装；此前不放置无效按钮。同步更新卡片、详情、空状态及成功提示，不再引导格式用户去「部署与启动」完成第二步。保留从项目选择器进入时的安全站内返回路径。
- [x] **查询边界。** 目录和 README 使用脱敏目录状态，不在顶层预取拓扑、全部后端、GPU、概览、运行快照。将 `inferenceAdminQ` 的 `/api/v1/admin/ml-integrations/plugins/installations` 也移至需要完整记录的治理、运行态或显式操作；保持目录开关可用。仅在需要安全设置的连接或部署弹窗打开后读取真实接口 `GET /api/v1/settings/plugins`。未打开的重型弹窗不挂载，超管组件先判断权限再按需加载。
- [x] **保留诊断。** `pTab=setup` 时按角色加载安装记录；有匹配实例后再查就绪状态。解除 [PluginDetailView.tsx](../../apps/web/src/pages/PluginMarket/PluginDetailView.tsx) 对整份 `inferenceRuntimeContext` 的挂载依赖，安装信息、就绪检查与 `PR-01` 通道入口不依赖五个拓扑查询成功。保留实例探活和回程修复。停流、恢复、卸载、流量编辑、GPU 仲裁、项目授权转入模型市场，目标页必须提供相应操作后才删除旧入口。复用 `focusPatchFor` 和注册页 URL 编解码定位 `instance_id`、`pool_id`、`gpu_id` 或 `registry_view=projects` 的绑定对象；无目标时才回退注册首页。修复 URL 与手工录入两条路径的 `/models` 错链。
- [x] **主题与加载。** 由 [ActiveThemePluginHost.tsx](../../apps/web/src/pages/PluginMarket/ActiveThemePluginHost.tsx) 唯一负责主题注入，删除市场重复 effect。移除确认无调用方的示例清单与旧 URL 检查实现。条件挂载和 `React.lazy` 不得破坏深链、历史返回或焦点恢复。
- [x] **结果。** 普通成员先看到可用项；浏览推理插件不加载运维数据。站内切换不清空已生效主题。强刷只要求用户偏好及所需目录返回后恢复正确主题，不承诺异步偏好返回前的首帧。
- [x] **Unit。** 运行 `PluginMarketPage.test.tsx`、`ActiveThemePluginHost.test.tsx`、`PluginGovernanceDetailModal.test.tsx`、`RegisteredBackendsTab.test.tsx`、`marketUrlState.test.ts` 和 `pnpm --filter web lint`。并列挂载全局主题宿主，覆盖四角色排序、冷缓存 README 请求、运行态失败隔离、按实例打开通道、两种来源的跳转及返回。
- [x] **Live。** 普通成员开启主题后在 `/overview`、`/plugins`、`/settings/profile` 间切换并强刷。超管从冷缓存打开 YOLO 的 README，切到运行态，展开通道，再从对应操作跳至具体实例、池、GPU 与项目绑定。打开连接和部署弹窗，核对首次加载、关闭与焦点。
- [x] **Perf。** 两侧运行 `pnpm --filter web build`，记录冷启动至目录可操作、再到 README 可读的全部实际加载 JS 字节（含同步依赖、动态 chunk，按 URL 去重）、耗时、挂载组件与网络请求。两段期间 `/api/v1/admin/ml-integrations/*` 和 `/api/v1/settings/plugins` 请求均须为 0，默认已挂载的重型关闭态弹窗为 0。首屏 JS 总量不得增加；可交互耗时中位数回退超过两侧较大样本极差时拒收。单文件行数和单个入口 chunk 大小仅作诊断，不作为合入条件。

## PR-04a 局域网接入、可选认证与安装身份

- [x] **依赖与范围。** 从主干启动。API 的 `config.py`、`modules/labeling/{format_adapter_security,format_adapter_contract,format_adapter_store_postgres,annotation_transfer_contract,annotation_transfer_data}.py`、`services/{plugin_egress_settings,system_settings_service}.py`、`api/v1/{system_settings,format_adapter_plugins,plugins,mask_formats}.py`、`services/mask_formats/{contracts,dynamic_registry,remote_adapter,service}.py`、`application/mask_format_import.py`、`db/models/mask_format_import.py`、`schemas/mask_format.py`、`services/exporting/{image_inputs,image_frozen,export_host}.py` 及快照校验、迁移与授权。Web 的 `api/{adminFormatAdapters,pluginSettings}.ts`、`FormatAdapterConnectModal.tsx`、`pluginMarketTypes.ts`、提交回调与 `PluginSecuritySettingsSection.tsx`。
- [x] **出网策略。** 现有 [format_adapter_security.py](../../apps/api/app/modules/labeling/format_adapter_security.py) 已固定目标 IP、保留 Host/SNI、禁用代理及重定向。复用 [host_guard.py](../../apps/inference/src/yoao_inference/host_guard.py) 的拨号期全地址校验与元数据、IPv6 转换地址防护，保留格式专属的协议、主机和明文限制。每次识别、登记、探活、启用及导入导出都按当前有效策略判定，不能只在首次注册时判断。
  - 仅 `PLUGIN_SECURITY_PROFILE=lan` 且 `PLUGIN_LAN_POLICY_ENABLED=true` 生效。仅明确的私网和回环目标允许免名单 HTTP、免令牌；公网不享受 LAN 豁免，混合地址不得借用豁免。容器访问本机失败时提示宿主机地址和网桥差异。不得改变目录源、通知和推理的出网规则。
  - 其余情况采用 `strict`，默认 HTTPS、令牌必需。私网、明文 HTTP、回环分别执行相应限制，新增 `format_adapter_loopback_host_allowlist` 只批准回环目标，不自动允许明文。补齐部署默认值、环境解析、前后端 `PluginAllowlistKey`、设置读写和重置。LAN 切回严格档后，原免令牌实例阻止调用并提示重新配置，不自动降级。
- [x] **存量迁移。** 基于 [0511 建表](../../apps/api/alembic/sql/0511_format_adapter_plugins.sql) 与 [0560 函数](../../apps/api/alembic/sql/0560_format_adapter_v2_descriptor.sql) 新建迁移。先增加 `auth_method`（旧记录为 `token`）和不可复用的安装代次，解除 `auth_token_sha256 NOT NULL`，清除历史 `retired` 行残留摘要，再替换旧 CHECK 并校验全部历史行。`retired` 或 `none` 时密文与摘要均为空；`prepared / active / disabled` 且为 `token` 时两者均存在。同步更新注册、状态转换、公开投影、密钥读取及类型模型；退役原子清空两列，公开响应不含凭据。保持 `SECURITY DEFINER`、固定 `search_path`、函数属主、表权限和最小执行授权。
- [x] **身份与并发。** Labeling 拥有安装身份。区分稳定 `format_id`、不可复用的 `installation_id` 与单调递增的 `revision`。相同操作标识和相同请求重放返回原结果，不重复激活；不同请求不得复用操作标识。重连已退役项或受管替换须校验原安装、所有者和 `expected_revision`，成功后换新安装身份；同 ID 的非授权覆盖返回 `409`。端点、制品或执行方式变化不能沿用旧安装，即使版本号相同。旧回执不得重新启用已撤销的实例。
- [x] **冻结作业。** 将安装身份和修订号连同插件版本写入外部格式导入计划、摘要、收据、持久化传输契约及导出快照。在确认、Worker 恢复、请求外发前及逐项提交时核对当前安装仍有效，不能把旧数据交给替换后的服务。历史缺少身份的未完成外部作业须明确失效并提示重新预检或导出，不能回填为当前端点；保留已完成记录和内置格式兼容性。迁移前停派并处理在途旧 Worker，升级后核对执行进程版本再恢复派发。
- [x] **地址接入。** 超管通过 `POST /api/v1/admin/format-adapters/connect/inspect` 无状态识别裸 `IP:端口`，补 `http://` 后验证 `/health` 和 `/setup`，兼容 `yoao-format-adapter/v1` 与 `v2`。返回名称、协议、模态、导入导出能力及可核对的身份；正式注册重新校验，不信任前端回传结果。直连不要求手填清单；受管注册保留制品证明。无令牌时不发送 Authorization、不要求加密密钥；带令牌时先校验 `FORMAT_ADAPTER_ENCRYPTION_KEY`。严格档或上游鉴权失败时展开并聚焦令牌输入。上游 `401/403` 使用 `detail.error_code` 区分 `plugin_auth_required`、`plugin_auth_failed` 和 `strict_mode_requires_auth`，不得被包装为平台登录失效。
- [x] **连接与管理。** 「连接已有服务」只提交直连请求。识别后确认即完成登记与启用，刷新管理、目录、实例和项目格式缓存；同一安装在「管理」中探活、修改连接、停用或断开。修改端点遵循重新核验及新安装身份规则。断开仅撤销平台侧登记和凭据，不发送宿主停机或卸载作业。
- [x] **结果。** 在实际可达的 LAN 环境只填地址即可识别并连接无认证服务。不依赖 Docker、Runner 或任何受管部署前提。错误令牌可原地重试，不退出平台账号；凭据或策略不满足要求时明确拒绝。
- [x] **Unit。** 运行 `test_mask_format_boundary.py`、`test_format_adapter_v2.py`、`test_format_adapter_export.py`、`test_inference_egress_governance.py`、`test_plugins_marketplace.py`，新增 `test_format_adapter_address_connect.py` 与迁移、同版本替换回归。前端运行新增 `FormatAdapterConnectModal.test.tsx`、`PluginSecuritySettingsSection.test.tsx`、`PluginMarketPage.test.tsx`、`client.test.tsx`。
  - 覆盖 LAN 双开关组合、严格档令牌和名单、显式回环、私网与公网、`169.254.169.254`、`100.100.100.200`、IPv6 映射与转换地址、混合解析、拨号期 DNS 变化、重定向拒绝及平台自身 `401` 仍正常登出。
  - 从含四种状态的旧库升级，用受限 LOGIN 核对表直读被拒、函数读写与退役擦除、并发重连只有一个胜者。分别在导入预检后、部分提交后和导出冻结后同版本换端点，断言旧作业拒绝且新端点收到旧数据 0 次。
- [x] **Live。** 在未启用 Runner 的宿主环境打开 LAN 双开关且不配置格式密钥。启动真实 v2 服务，从市场点击「连接已有服务」，核实 `/plugins?register=format_adapter` 深链，仅填 `127.0.0.1:18092` 连接，返回项目导入 50 张图片标注并导出核对。启用 Bearer，验证错误令牌、缺少密钥及补齐后重试。切回严格档，核实未授权的旧实例无法继续执行。复验 v1 和 API、Worker 分离时的实际可达地址。断开后项目不再提供该格式，外部服务仍可独立探活。
- [x] **Perf。** 对照旧表单和接入前设置步骤，LAN 免认证路径必填项恰为 1，前置设置页跳转、上游鉴权造成的平台登出及未授权数据外发均为 0。

## PR-04b 在导入作业内复用单次解析结果

- [x] **依赖与范围。** 从主干独立启动，不依赖 LAN、前端拆分或新迁移。修改 [mask_format_import.py](../../apps/api/app/application/mask_format_import.py)、[contracts.py](../../apps/api/app/services/mask_formats/contracts.py)、[remote_adapter.py](../../apps/api/app/services/mask_formats/remote_adapter.py)、[dynamic_registry.py](../../apps/api/app/services/mask_formats/dynamic_registry.py) 及相应导入用例。
- [x] **生命周期。** `run_mask_format_import` 目前在循环中逐项重新解析适配器。由本次 Worker 执行持有解析结果或只读索引，首个需要提交的任务才发起 `POST /import/parse`。不要把结果挂在每次重新创建的适配器上，也不使用进程级缓存。索引绑定批次、暂存摘要、格式、协议与版本、媒体类型、映射和选项摘要；整合 `PR-04a` 后再绑定安装身份及修订号。预检与 Worker 不共享内存。
- [x] **逐项语义。** 保留每项独立事务、取消检查、状态与版本复核、`source_index`、`item_id`、`task_id` 校验、日志和断点恢复。只复用纯解析数据，不携带上一事务的会话或宿主对象。解析失败按批次处理，不对每项重发；停用或换装后不得继续提交。取消、失败及完成时释放索引。重试只处理未完成项，每次新的执行尝试最多解析一次。
- [x] **结果。** 一次成功预检与一次有待提交项的 Worker 执行各解析一次；全跳过、已全部提交或执行前取消时 Worker 不发解析请求。内置格式行为不变。
- [x] **Unit。** 新增 `test_mask_format_import_batch.py`，通过真实 `run_mask_format_import`、事务日志与可计数 HTTP 服务覆盖 100 项、不同映射和媒体类型、解析失败、逐项失败、取消、停用、同版本换装与恢复。核对实际标注及逐项结果。运行 `test_mask_format_boundary.py`、`test_format_adapter_v2.py`、`test_builtin_format_governance.py`，保持纯模块 AST 守卫。
- [x] **Live。** 使用现有带令牌适配器和真实 Celery 作业导入 200 个可提交任务，分别记录预检与执行请求。核对全部任务落库；另一次中断后恢复，已提交任务不重复写入。与 `PR-04a` 整合后补无令牌路径。
- [x] **Perf。** 按执行尝试关联服务访问日志与作业回执。旧路径对每个可提交项重发完整载荷，先实测请求数及字节。新路径 200 项成功时预检 1 次、Worker 1 次；Worker 大于 1 次或未完成预期写入均拒收。另记录峰值内存，确认结束后无跨批次驻留。

## PR-05 平台自定义目录与旧记录迁移

- [x] **依赖与范围。** 依赖 `PR-03` 与 `PR-04a`。新增目录迁移和管理路由，在 [platform.py](../../apps/api/app/assembly/modules/platform.py) 明确挂载 `/admin/plugins`，避免被现有 `/plugins` 前缀重复拼接。调整 `api/v1/plugins.py`、[plugin_url_inspector.py](../../apps/api/app/services/plugin_url_inspector.py)、[plugin_catalog_sync.py](../../apps/api/app/services/plugin_catalog_sync.py) 的相关契约，Web 的 `api/plugins.ts`、`PluginMarketPage.tsx`、`UrlPluginInstallModal.tsx`、`PluginDetailView.tsx`、`pluginMarketTypes.ts`、`remoteCatalogMerge.ts` 及刷新调用方。
- [x] **读写分离。** 登录用户并行读取 `GET /api/v1/plugins/custom-catalog` 和官方目录。自定义项独立 DTO，服务端固定 `third_party`，不得写入官方缓存、同步差异或受信任部署候选。仅超管可通过 `POST /api/v1/admin/plugins/custom-catalog` 新增或按预期修订更新，通过 `DELETE /api/v1/admin/plugins/custom-catalog/{catalog_id}` 按修订删除。单卡刷新、批量刷新、删除和添加均执行同一授权，写入审计。删除目录项不卸载实例。个人 `ui_theme` 仅写本人的 `users.preferences`。
- [x] **数据边界。** `custom_plugin_catalog_entries` 保存目录 ID、扩展点、来源类型、可选规范来源、经允许字段投影的清单与显示信息、内容摘要、运行匹配 ID、操作者、修订号及时间。URL 来源沿用目录源名单和服务端预检，不继承格式端点的 LAN 豁免。拒绝含凭据、敏感查询参数或片段的来源，不保存整份预检响应、未筛选的扩展字典、原始密钥或部署令牌。手工条目单独校验，主页不视为清单；缺少有效清单时仅可作为目录信息，不代表获准部署。
- [x] **身份匹配。** 分离 `catalog_id`、`manifest.plugin_id` 和 `extension.format_id`，按扩展点及真实运行 ID 匹配 `/catalog-status` 和实例。保留官方、内置 ID 与别名优先权，冲突不得覆盖。验证 `yoao.format.labelme-json` 与 `labelme-json` 的对应关系。官方同步不得替换自定义查询结果。
- [x] **供安装复用的预览。** 将来源校验与目录写入分开。预览返回规范来源、制品身份、所需权限和是否具备安装条件，不授予执行权。`PR-06a` 从同一预览直接确认安装，自动保存对应的平台目录项；「仅添加到目录」不启动任何进程。旧条目迁移与目录刷新均不触发安装，不能把手工填写的主页推断为可信包源。
- [x] **旧记录处理。** 停止读写无账号归属的 `yoao:plugin-market:custom-catalog:v1` 作为当前目录。只有超管可打开本地迁移预览，逐项确认发布，绝不在登录时自动上传。区分 URL、`manual://`、只有主页及没有清单的旧条目。服务端重新校验；相同内容重复提交幂等，冲突不得覆盖已更新记录。只移除服务端确认成功且本地内容未变的条目；失败、未选、冲突和无法解析的记录保留并说明原因，全部处理后才删除旧键。普通账号不得展示或触发迁移。
- [x] **结果。** 超管添加的扩展可跨浏览器访问。个人主题、未确认的旧记录与平台目录互不混用，已登记格式的卡片显示正确运行状态。
- [x] **Unit。** 运行 `test_plugins_marketplace.py`，新增自定义目录存储与完整路由用例。覆盖所有写入口的角色拒绝、版本冲突、来源与清单脱敏、官方别名、不同格式 ID、同步后保留、重复迁移及部分失败。运行 `PluginMarketPage.test.tsx` 和新增 `UrlPluginInstallModal.test.tsx`。
- [x] **Live。** 用旧版真实添加 URL 与手工条目，再用同一浏览器升级。切换普通账号确认不展示，超管预览后仅选部分发布，制造一项冲突再重试。另一隔离会话验证已发布项、状态和只读权限。执行官方同步、单卡更新和删除，再核对未选记录与个人主题仍在。
- [x] **Perf。** 用相同目录清单对照旧版和新版的空白浏览器，检查网络瀑布、数据库投影及本地剩余条目。已发布项丢失、未确认项公开或误删、敏感字段落库、首屏新增串行请求轮次均须为 0。

## PR-06a SDK 样例与一键容器安装

- [ ] **依赖与范围。** 依赖 `PR-05` 和以下跨仓前置，先合并 SDK 再合并官方样例，记录实际依赖版本及提交。主仓修改 [plugin-deployer-runner.py](../../scripts/ops/plugin-deployer-runner.py)、`services/{plugin_deploy_operations,plugin_deployment_candidates,plugin_image_resolver}.py`、`api/v1/{admin_plugin_deployments,format_adapter_plugins,plugins}.py`、Labeling 格式契约、部署绑定存储及迁移。Web 修改 `api/adminPluginDeployments.ts`、`pluginMarketTypes.ts`、`PluginCatalogView.tsx`、`PluginDetailView.tsx`、`UrlPluginInstallModal.tsx`、`PluginDeployJobViews.tsx`、`PluginMarketModalHost.tsx`、`PluginGovernanceTable.tsx` 和新增 `FormatAdapterDeployModal.tsx`。首期不依赖主机安装 UV 或 Python 插件运行环境。
- [ ] **Plugin-SDK。** 补齐 `ImportParseRequest` 与 `ImportParseRequestV2`，Python、JS 保留组统一为 `yolo / coco / png-mask / native-json / mot`。提供 `create_format_adapter_server`、`run_format_adapter`，业务只需实现 `parse_import`、`render_export`。从同目录 `manifest.json` 派生 `/setup`，提供免认证 `/health`、Bearer、受限本机开发免令牌模式、请求体限制、协议校验及 SIGTERM 退出。
  - `yoao-plugin init --type format_adapter --example <dir>` 生成 `manifest.json`、`pyproject.toml`、可复现的 `uv.lock`、服务入口、带单行 LABEL 的 Dockerfile 和测试。`yoao-plugin format check <dir>` 离线校验同一份清单、锁文件、入口、能力与样例转换。生成包不经手工修改即可由受控构建节点构建并安装。
  - 统一 SDK 和容器的监听地址、端口及令牌文件契约。支持 `YOAO_FORMAT_ADAPTER_TOKEN` 和 `YOAO_FORMAT_ADAPTER_TOKEN_FILE`，受管部署仅传文件路径，不沿用推理插件令牌变量。`YOAO-Plugins/plugins/format-adapter/labelme-json` 增加 `readSecret` 文件读取、明确的本机开发开关、规范主页及目录制品元数据。Node.js 样例不要求平台用户安装 Node.js。
- [ ] **服务端选择运行方式。** 连接已有服务固定走 HTTP 直连。对「安装」，服务端按已验证的插件声明、制品类型、节点实际能力和安全策略确定候选，提交时再次核验。首期只安装受管容器，优先使用与所选版本匹配的可信 OCI 摘要；未发布镜像且存在已核验、允许构建的固定源码时自动构建再部署。摘要不符、权限不足或来源不明时停止，不能换源规避校验。后续运行方式只在相应分支交付后参与选择。高级设置只能在已获准的候选中覆盖默认值；无候选时给出修复指引，不自动改为宿主执行或连接外部地址。
- [ ] **一次安装。** 官方卡片「安装」直接发起一项可追踪的安装操作。第三方使用同一流程，链接走目录源预检，本地包由浏览器选择并上传至受控暂存区，不要求用户先登录节点或输入宿主路径。仅做限额与安全解包、清单校验和摘要计算，拒绝路径逃逸和链接；确认之前不构建、不执行。取消、过期或完成后清理暂存。显示来源、版本、运行权限和数据范围，确认绑定实际制品或固定构建输入。未授权不执行；确认后由平台保存目录、准备制品、启动、检查、登记和启用。由服务端串联各阶段，以同一操作标识去重，保留独立回执，页面关闭或刷新不打断操作；重试复用已确认的相同输入，部署失败的目录项不得标为可用。手工构建入口只放在「高级部署设置」。
- [ ] **制品与执行授权。** 区分注册管理方式 `direct / managed` 与受管运行方式。受管安装以 `installation_id` 关联 Runner、节点、运行方式、不可变 OCI 摘要、启动代次和受限回执。受控路径、上传摘要或已添加到目录都不构成执行授权。部署前验证节点心跳、资源、可用端口、加密密钥、API 与目标 Worker 的连通条件。仅源码构建路径要求构建权限。基础设施缺失时明确指出管理员下一步，不要求格式使用者执行终端命令。
- [ ] **构建来源。** API 与 Runner 的目录 ID 校验允许分隔点，拒绝连续点、路径分隔符及目录逃逸。解析 `plugins/format-adapter/{catalog_id}` 与核对过的短名目录。入队冻结仓库提交或本地包快照、相对路径、目录版本、清单及来源摘要；本机源码和远端检出均核对相同来源，不以同名目录或默认分支替代。构建结果绑定来源和产出摘要，自动交给格式安装作业，不能跳到推理部署弹窗。仅在允许隔离构建的节点上构建第三方制品。
- [ ] **受限登记。** 公开 `POST /api/v1/admin/format-adapters` 保留超管权限，不能让 Runner 冒用用户会话。增加独立受限作业回调，服务端校验有效作业、Runner、目标、安装代次、修订号和制品后复用登记逻辑。严格档在探测前仅授权该受管端点，记录授权归属；失败或卸载时仅回收本安装持有且不再共享的授权，保留管理员原配置。核对 `/health`、`/setup`、清单与制品一致后才激活。同步目录、实例和项目格式缓存，确保符合条件的项目无需手动刷新即可选择。
- [ ] **管理与恢复。** 支持安装进度、启动、停止、更新、回滚、卸载、日志和重试。项目管理员仅能按原有权限请求启动已批准实例。容器默认端口 `8092`，采用只读根、删除 capabilities、禁止提权和只读 `0400` 密钥文件。停止或替换先阻止新调用并核对在途执行，再按回执操作具体容器。确认退出和资源回收后才报告完成；节点失联或回执不明时保留可核查状态，先对账再重试。拒绝过期或跨节点回调。注册失败只回收本次资源，不破坏原安装，回滚到旧制品也使用新安装代次。
- [ ] **结果。** 已初始化的平台上，超管无需识别镜像、选择端口或先开启另一个设置页面。官方插件一次点击即可安装；第三方只增加来源选择和明确的权限确认。普通成员在获准项目中直接使用格式。
- [ ] **Unit。** SDK 仓运行 `pytest packages/python/tests/` 和 `node --test packages/js/tests/`，官方样例运行现有测试与密钥文件用例。主仓 API 运行 `test_plugin_deployments.py`、`test_plugin_runner_identity.py`、`test_plugin_control_access.py`、`test_plugin_target_artifacts.py`、`test_plugins_marketplace.py`、`test_format_adapter_v2.py`。Web 运行 `PluginMarketPage.test.tsx`、`UrlPluginInstallModal.test.tsx` 和新增 `FormatAdapterDeployModal.test.tsx`。覆盖预构建与自动构建、上传超限、归档逃逸、取消与暂存清理、来源漂移、无可用容器、越权回调、旧代迟到、注册失败、重复点击、刷新恢复、清理失败和项目可用性。
- [ ] **Live。** 在隔离宿主启用真实 Runner，不安装宿主 UV 插件。用「安装」完成 LabelMe 自动构建、部署和启用，再以已发布或受控的固定镜像验证免构建路径。完成导入和带 `media_layout` 原图的导出，停机、重启、回滚、卸载并检查实际容器。另走 `init → format check → 从链接或本地插件包安装 → 导入导出 → 卸载`，两个来源分别验证，期间不手工补文件。演练一次登记失败、页面刷新和恢复，核对日志、授权及 `docker inspect`。
- [ ] **Perf。** 对照旧样例和旧手动安装步骤，记录从点击到项目实际可用的耗时，将拉取与源码构建分开。官方正常路径安装操作 1 次，第三方确认后追加部署操作 0 次。手写 HTTP/鉴权代码、手工终端命令、日志或 `docker inspect` 中的明文令牌、成功卸载后的容器、端口、密钥文件和多余授权均须为 0。

## PR-06b 可选立项：受信任的本地 UV 常驻运行

- [ ] **依赖与范围。** 依赖 `PR-06a`。只有桌面版或无容器的本地环境确有常驻需求，且维护者批准宿主代码执行边界后才实施。不作为 `PR-07` 的前置。修改 [\_plugin_uv.py](../../packages/python-sdk/src/yoao/_plugin_uv.py)、Runner、格式制品与回执模型、安装候选、生命周期及高级设置，不另建面向用户的安装流程。
- [ ] **准入。** 仅在明确开启本机可信执行的节点上，为声明支持该方式且已经单独获准的 Python 制品提供 `uv_venv`。受控路径、目录来源、普通安装确认或 Docker 缺失均不能代替宿主授权。默认优先使用可用的受管容器；本地策略可为已授权制品指定 UV。运行身份或权限发生变化必须重新确认，失败不得自动切换方式。Node.js 制品不进入 UV 候选。虚拟环境不是安全沙箱。
- [ ] **包和回执。** 与 SDK 共用 `manifest.json`、`uv.lock`、入口、监听地址与 `YOAO_FORMAT_ADAPTER_TOKEN_FILE`，不改变推理包规则。绑定核验过的包、锁文件和入口摘要，不伪造 OCI 引用。记录进程组、启动时钟及宿主启动标识。管理、更新、回滚与卸载沿用受管契约，按运行方式验证退出和清理，不将所有 `managed` 解释为容器。
- [ ] **结果。** 已授权本地用户仍点击「安装」和「管理」，不必创建环境、启动脚本或选择端口。未授权时只能使用符合策略的容器或主动连接已有服务。
- [ ] **Unit。** 在 `packages/python-sdk` 运行 `.venv/bin/python -m pytest tests/test_plugin_uv.py`。API 运行 `test_plugin_deployments.py`、`test_plugin_runner_identity.py`、`test_plugin_target_artifacts.py` 和 `test_plugins_marketplace.py`；Web 运行 `FormatAdapterDeployModal.test.tsx`、`PluginMarketPage.test.tsx`。覆盖未授权、无 Docker、非 Python 包、制品变化、进程身份复用、失联及残留子进程。
- [ ] **Live。** 在明确授权的本地节点将未手改的 SDK 样例经同一入口安装，完成导入、导出、重启和卸载；检查进程组与端口。另在未授权的无容器节点验证 UI 和 API 拒绝宿主执行，HTTP 连接仍可用。
- [ ] **Perf。** 对照同一包的手工环境准备和启动步骤，记录首次安装及环境复用时间。新增的必填运行方式字段、手工补文件步骤、未授权宿主进程、成功卸载后残留的插件进程和监听端口均须为 0。

## PR-07 独立立项：隔离执行器与流式格式协议

- [ ] **前置门禁。** 依赖 `PR-04b`、`PR-06a` 及单独批准的 ADR 和原型，不依赖 `PR-06b`。ADR 对比“仅可信宿主脚本”和“独立隔离执行器”。本计划选择后者作为第三方插件开放条件。不得将清空环境变量、只读 venv、AST 纯度或进程组回收等同于安全沙箱。未通过隔离验收不得开放此模式，也不影响前两阶段收口。
- [ ] **原型。** 在隔离宿主及 Compose 分别验证 API 预检、导入 Worker 和导出 Worker 到同一受限执行器的调用，证明制品、解释器和依赖一致、启动时无需安装依赖。验证只读输入、受限输出、独立执行身份、无外网、无宿主敏感目录或服务凭据、无 Docker Socket、CPU/内存/磁盘/进程数限制及超时后完整回收。无法提供这些能力的节点在服务端拒绝安装和调用，Web 说明原因并提供可用的容器模式，不回退到宿主直接执行。
- [ ] **范围。** 新增隔离执行器、`OneshotExecutionPort`、`services/mask_formats/uv_oneshot_adapter.py` 及对应部署配置和迁移。修改 API 的 `schemas/mask_format.py`、Labeling 格式注册与安装契约、`api/v1/{format_adapter_plugins,mask_formats,plugins,admin_plugin_deployments}.py`、`services/mask_formats/{contracts,dynamic_registry,service}.py`、`application/mask_format_import.py`、`services/exporting/{contracts,image_inputs,image_frozen,export_host,packaging}.py` 和快照验证。同步 Runner、`_plugin_uv.py`、Plugin-SDK CLI、Web 部署能力、治理和格式选择器。
- [ ] **模型与边界。** `source_tier` 区分内置与外部，`mode` 表示直连或受管，运行方式描述如何执行。`uv_oneshot` 属于受管外部格式，绑定不可变制品及安装身份，无 HTTP 端点、网络令牌或常驻插件端口。对数据库约束和请求模型按运行方式区分合法组合，不把 `uv_oneshot` 追加为第三种管理权限。新增的运行态由注册表显式分派，适配器只依赖执行端口。API 和普通 Worker 不直接启动第三方 Python 代码，也不挂载可写构建环境。
- [ ] **自动选用。** 对声明流式能力、制品已验证且节点通过隔离检查的格式，安装时按策略优先选择按需执行。项目成员仍然只选格式，不按文件大小手动选协议。预检、执行和恢复使用同一冻结身份与运行方式。已有 HTTP 连接或安装不因文件大而静默切换制品、重放请求或执行本地代码。只支持 HTTP 时提前说明限制，并在具备替代制品时引导超管显式更换安装、重新预检。
- [ ] **流式协议。** SDK 为同一份 `parse_import`、`render_export` 转换逻辑提供按需 CLI。ADR 固定版本、任务身份、元数据、分块 NDJSON、文件清单、结束标记及错误语义，规定单条记录、总文件数、单文件和临时空间预算。大文件通过受限文件句柄或隔离暂存交换，不拼装完整 Base64、任务数组或一次性响应。预检和执行各按需启动一次，复用作业级磁盘索引；保持取消、恢复、摘要核验和逐项提交。
- [ ] **外部导出共同约束。** 不能再以 `runtime != "remote"` 判断内置。检查 [packaging.py](../../apps/api/app/services/exporting/packaging.py)、[contracts.py](../../apps/api/app/services/exporting/contracts.py)、[export_host.py](../../apps/api/app/services/exporting/export_host.py)、[image_inputs.py](../../apps/api/app/services/exporting/image_inputs.py) 与预检调用方。HTTP 和按需执行共享外部格式的模态限制、版本与安装冻结、选项隔离、错误转换、归档碰撞保护和元数据，不进入内置 `target_contract`。先验证 `media_layout` 任务归属、去重、路径、平台保留项、延迟媒体及预算，再由宿主 `copy_task_media` 读取原图、`ExportArchiveSink.write_stream` 写包。沿用 `mask_format_temp_quota_bytes` 与 `mask_format_max_entry_bytes` 的实际配置，不绕开配额。
- [ ] **结果。** 启用后空闲时无常驻插件进程和监听端口。大于 HTTP 16 MiB 请求或 32 MiB 响应预算的合法作业可在隔离环境完成，原 HTTP 协议限制不变。
- [ ] **Unit。** 将纯适配器加入 `test_mask_format_boundary.py` 的 `PURE_MODULES`。新增 `test_format_adapter_uv_oneshot.py`，运行 `test_format_adapter_export.py`、`test_format_adapter_v2.py` 和 `test_mask_format_import_batch.py`。覆盖超过 40 MiB 输入、超过 50 MiB 标注输出、混合内置与外部目标、错误和截断流、跨任务媒体、路径穿越、链接逃逸、大小写与目录冲突、配额、制品篡改、取消及超时。隔离测试使用专门的无敏感测试标记，同时验证环境、文件挂载和网络边界，不只检查环境变量。
- [ ] **Live。** 在通过原型的每种部署环境用同一个「安装」入口安装 Python v2 流式样例，不打开高级设置。按格式名导入 30 MiB 多任务归档并导出超过 40 MiB 的标注，核对运行回执、任务数、标注、媒体和文件摘要。分别在预检、执行与取消后检查实际进程、监听端口和临时目录。另在不具备能力的节点验证 UI 和 API 拒绝按需执行，已有 HTTP 安装超限时不自动切换或重放。
- [ ] **Perf。** 对照相同数据走旧 HTTP 的实际限制和驻留成本。记录执行器及 Worker 的峰值内存、暂存峰值与输入规模；ADR 在测量前确定固定资源预算与两档输入，验证增大合法文件不需要整包驻留内存。超预算、因 HTTP 限制失败、空闲插件进程或端口数非 0、结束后残留、读取到任一隔离测试标记或产生非授权网络访问均拒收。

## 契约、文档与收尾

- [ ] **每个 API 变更随 PR 交付。** 检查真实挂载路径、角色、错误结构及兼容性。更新 `README.md` 与 `YOAO-Labs/YOAO-Docs` 的 `api/`。在根目录运行 `pnpm openapi:export`、`pnpm openapi:check`、`pnpm codegen`。逐项更新 [api-coverage.toml](../../packages/python-sdk/api-coverage.toml)，在 `packages/python-sdk` 运行 `.venv/bin/python scripts/generate_operation_catalog.py` 生成 `src/yoao/_operation_catalog.generated.json`，再运行 `.venv/bin/python -m pytest tests/test_openapi_contract.py`。检查实际新增路由，不能只更新快照。
- [ ] **主仓。** 用户可见变化写入 [CHANGELOG.md](../../CHANGELOG.md) 的 `Unreleased`，不自行分配版本。配置变化同步 `.env.example` 和 `DEV.md`。`PR-02` 更新内置治理决策；`PR-04a`、`PR-06a` 记录 [ADR-0188](../adr/archive/0188-format-adapter-extension-point.md) 与 ADR-0218 的认证、安装及冻结约束变化。`PR-06b` 记录宿主可信执行边界，`PR-07` 的独立 ADR 先于实现。每个 PR 检查文档链接、格式及变更空白错误。
- [ ] **用户指南。** 在 `YOAO-Labs/YOAO-Docs` 同步 `user-guide/reference/settings.md`、`user-guide/reference/export-formats.md`、`user-guide/superadmin/model-market.md`。按「安装」「连接已有服务」「管理」组织操作说明，区分断开、卸载与删除目录项。将角色变化、内置格式入口、回程排障、LAN 与严格档的区别、部署前提、受管授权及回收放在相应的管理指南中。
- [ ] **插件与开发文档。** 同步 `plugins/index.md`、`plugins/manage/index.md`、`plugins/official/format-adapter/labelme-json.md`、`plugins/protocols/notification-format-theme.md`、`plugins/sdk/{index,python,cli-and-packaging,format-adapter-quickstart}.md` 和相应 `dev/concepts/`。更新 SDK 参考与路由生成产物。未通过验收的运行方式不得写成已支持。
- [ ] **阶段收口。** 首期 7 个主仓 PR 与跨仓前置交付后，逐条核对「格式插件的用户操作与首期验收」，在本计划按 [README.md](../README.md) 追加 `## Outcome`，列出已落地变更、证据台账与正式文档。单独标明 `PR-06b` 和 `PR-07` 的立项状态，不将可选能力计入首期成果。获批后链接各自的计划及架构决策，分别记录原型、验收和最终结果。

## Outcome

- Landed commits (`PR-01`–`PR-05` retained as baseline on `ui/plugin-opt`): `4bfdfe86b` (PR-01), `590ddd428` (PR-04b), `4b922f249` (PR-02), `bb9321583` (PR-03), `a5c5105e4` (PR-04a), `41d31bf62` (PR-05)
- Release milestone: Not yet determined
- Superseded by: [1797924354_plugin-simplification-and-marketplace-unification.md](../1797924354_plugin-simplification-and-marketplace-unification.md) (W1a–W5 completed and verified; `PR-06a`, `PR-06b`, and `PR-07` superseded by stdio-v1 format adapters, built-in notifications, unified manifest/master-key/policy cutover, market drawer/async removal, trainer auto-verification, and one-time remote node pairing)
- Execution ledger: [plugin-opt-run-ledger.md](../evidence/1797909341_plugin-marketplace-and-format-adapter-optimization/plugin-opt-run-ledger.md)
- Remaining work: None under this archived plan; follow-up desktop packaging remains tracked under [1797590641_yoao-personal-desktop.md](../1797590641_yoao-personal-desktop.md).
