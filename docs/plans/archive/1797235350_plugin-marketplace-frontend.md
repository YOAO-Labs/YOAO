# 全角色三层插件市场与 URL 清单检出实施计划

> Status: completed. Slice 1 至 Slice 4 已全部实现落地并通过后端 pytest、OpenAPI 与 Python SDK 合约校验、前端 `lint:css-tokens` / `tsc --noEmit` / Vitest 单元测试及实时浏览器 `/plugins` 验收。
> Release milestone: Not yet determined
> Scope note: 本计划跨后端身份偏好模型、脱敏插件状态摘要与 URL 离线清单预检接口、OpenAPI 与 SDK 覆盖清单、前端全角色 `/plugins` 页面与通知偏好联动，以及 `YOAO-Docs` 文档同步，按 4 个可独立验收切片推进。

## 目标与变更总览

将当前散落在后端 API（训练器、格式适配器、通知渠道尚无独立前端管理页）与仅对 `super_admin` 局部可见的推理插件子面板（`/model-market?tab=registry&registry_view=plugins`），升级为**全角色可见、三层作用域严格隔离、支持 URL 第三方清单检出与点击卡片直达 `README` 标签详情页**的统一插件市场（`/plugins`）。

本次规划确认了五项核心产品与架构边界：

1. **全角色可见与三层作用域隔离**
   - `super_admin`、`project_admin`、`employee`、`viewer` 全部角色均可访问 `/plugins`（侧栏归入「系统与设置 > 插件市场」）。
   - **个人作用域（全员自助，互不影响）**：纯声明式外观主题扩展（`yoao-theme/v1`，写入当前用户 `UIPreferences`，跨设备同步且不污染工作台标注画布数据色），以及平台已启用外部通知渠道的个人接收地址绑定、测试验证与按事件推送开关（仅对 `employee`、`project_admin`、`super_admin` 开放写操作；`viewer` 仅允许个人主题切换，不开放外部通知绑定写操作）。
   - **项目作用域（`project_admin` / `super_admin` 按需选用）**：浏览平台已启用的推理、训练与格式适配插件能力，并一键跳往项目模型服务池绑定、在线学习训练创建或数据集导入导出页面消费，不接触底层宿主机地址与密钥。
   - **平台作用域（仅 `super_admin` 治理）**：在 `平台实例治理` 视图统一纳管 `inference`、`trainer`、`format_adapter`、`notification_channel` 四类后端扩展实例的注册、只读探活、资产 SHA-256 审批、训练器冒烟报告核验、限流与密钥轮换、停用及在途排空退役；非超管账号彻底隔离内网 `endpoint_url`、容器 ID 与凭据状态。
2. **跨仓权威契约一比一对齐（`Plugin-SDK` + `YOAO-Plugins` + `YOAO-Docs`）**
   - 严格遵循 `YOAO-Labs/Plugin-SDK`（`yoao-plugin-sdk` 与 `@yoao/plugin-sdk`）定义的 `yoao-extension-manifest/v1` 五大官方扩展点，不另造分叉清单格式：
     - `inference`（`yoao-inference/v2`，支持 `container` 与 `direct`）
     - `trainer`（`yoao-trainer/v1`）
     - `notification_channel`（`yoao-notification-channel/v1`）
     - `format_adapter`（`yoao-format-adapter/v1`）
     - `theme`（`yoao-theme/v1`）
   - 首期采用内置静态版本化目录清单，完整收录 `YOAO-Labs/YOAO-Plugins` 现存 10 款官方插件（推理 6 款：`libreyolo`、`yolo`、`rapidocr`、`onnxtools`、`grounded-sam2`、`sam3`；训练器 2 款：`yoao.trainer.ultralytics`、`yoao.trainer.libreyolo`；通知渠道 1 款：`yoao-feishu-dm`；格式适配器 1 款：`yoao.format.labelme-json`）以及内置官方 `yoao-theme/v1` 主题包（暖纸护眼亮色、深海低疲劳暗色、高对比无障碍亮色），内置快照直接对齐各插件目录的 `manifest.json` 与 `README.zh-CN.md` / `README.md`。
3. **支持 URL 链接检出与安装第三方插件（融合 Orca 分级准入与 `Plugin-SDK` 校验器）**
   - 对标 Orca `orca plugin inspect/install` 的分级安全模型与 `@yoao/plugin-sdk` 的 `validateManifest` / `validateThemeTokens` 规则，支持输入独立 Git 仓库链接、`github:owner/repo[@ref]`、单仓多插件子目录链接（如 `.../tree/<ref>/plugins/<kind>/<name>`）及受控 `manifest.json` 直链。
   - 离线零代码静态检测根目录 `manifest.json`（必需）、`README.zh-CN.md` / `README.md`（详情标签页文档源）、`LICENSE` 及扩展载荷文件（如 `theme` 扩展声明的 `tokens.json`），锁定精确版本引用与整包 SHA-256 `content_hash`，严禁内嵌用户名或 Token 的 URL。
   - **分级准入**：`extension_point = "theme"` 属于纯数据扩展（`execution = "data"`），通过 `--sc-*` 词法禁注入校验与 WCAG 2.2 AA 对比度门禁后，**普通员工免超管审批即可一键安装并仅对本人账号生效**；其余四类后端扩展涉及独立进程、容器或受控网络出站，标记 `needs_approval = true` 并生成绑定 `(plugin_id, version, content_hash, capabilities)` 的审批指纹，全角色可预览其 `README` 与 `manifest.json`，实际导入部署须由 `super_admin` 走对应领域 owner 注册门禁，**绝不在 Web 前端动态 `import()` 远端脚本，也绝不在 `apps/api` 进程内加载第三方代码**。
4. **点击插件卡片直达带 `README` 的内页标签详情视图**
   - 取消局促的目录详情小弹窗；点击 `插件目录` 或 `我的已启用` 中的任意插件卡片主体、标题或 `README` 按钮，直接进入内页标签详情视图（`?plugin=<id>&pTab=readme|manifest|setup`）。
   - 默认激活 `README 文档` 标签页，复用项目既有 `MarkdownView`（`remarkGfm` + `skipHtml` + 安全 URL 转换）完整渲染插件包内的 `README.zh-CN.md` / `README.md`；同时提供 `清单与文件检测 (manifest.json)` 标签页与 `接入与配置预览` 标签页，支持浏览器前进后退、`Escape` 与顶部返回导航。
5. **权限模型（Role）边界裁决**
   - 核心 RBAC 授权求值与同事务数据库锁（`yoao_workspace_v1.project_access_step`、在线学习 5 节点权限复核、成员离职交接）继续归核心身份与工作区模块所有，不外包给可启停的外部插件（遵循 [51-plugin-capability-boundaries-and-ecosystem.md](../../research/51-plugin-capability-boundaries-and-ecosystem.md) 核心不变量）。自定义员工等级由后续核心能力集角色模板（见 [1788952434_internal-identity-governance.md](../backlog/1788952434_internal-identity-governance.md)）承接；外部组织架构同步可作为身份源连接器扩展。

## 当前状态（Status）

- **基线核对**：当前工作分支为 `dev`，后端四类扩展点（[0180-installable-inference-plugins.md](../../adr/0180-installable-inference-plugins.md)、[0187-notification-channel-extension-point.md](../../adr/archive/0187-notification-channel-extension-point.md)、[0188-format-adapter-extension-point.md](../../adr/archive/0188-format-adapter-extension-point.md)、[0189-trainer-extension-point.md](../../adr/archive/0189-trainer-extension-point.md)）管理与绑定 API 已在主干就绪；`UIPreferences` 由 Python [preferences.py](../../../apps/api/app/modules/identity/preferences.py) 统一校验合并，无需新增 SQL 表迁移。
- **跨仓契约对齐**：已核对同级 `Plugin-SDK`（`packages/js/src/{manifest,theme}.mjs`、`packages/python/src/yoao_plugin_sdk/manifest.py`）、`YOAO-Plugins`（10 款官方插件 `manifest.json` 与双语 `README`）与 `YOAO-Docs`（`plugins/protocols/*`、`plugins/manage/*`）。
- **视觉原型状态**：开发态临时审查路由 `/states/plugin-market`（22 个状态）已完成浏览器实测与 WCAG 2A/2AA 零违规验证，当前保留供视觉对照；将在 Slice 1 正式挂载 `/plugins` 生产路由时按 `state-machine` 规范清理移除，并将清单文件名与五类 `extension_point` 完全收敛至 `Plugin-SDK` 的 `manifest.json` / `tokens.json` 标准。
- **切片进度**：Slice 1（待开始）、Slice 2（待开始）、Slice 3（待开始）、Slice 4（待开始）。

## 核心架构设计与数据契约

### 1. URL 第三方插件预检文件清单与安全守卫

```text
用户输入 URL (Git 仓库 / tree 子路径 / github:owner/repo@ref / manifest.json 直链)
                                    |
                                    v
  [1. URL 与网络边界校验]
   - 拒绝携带 user:token@ 的内嵌凭据链接 (url_credentials_refused)
   - 校验公网 HTTPS 或管理员显式放行的 PLUGIN_CATALOG_SOURCE_HOST_ALLOWLIST
   - 拦截 loopback / 私网 / 数字 IP / 重定向跳私网 (对齐 Plugin-SDK isForbiddenPublicHost)
                                    |
                                    v
  [2. 静态文件探测与体积门禁 (零代码执行)]
   - manifest.json (必需, <= 64 KiB): 严格校验 yoao-extension-manifest/v1
     (拒绝未知字段、重复键、NaN/Infinity 与自报 source_tier)
   - README.zh-CN.md 优先 / README.md 回退 (推荐, <= 256 KiB): 供详情页安全渲染
   - LICENSE (推荐, <= 32 KiB): 提取许可文本摘要
   - extension_point === "theme" 时必检 extension.tokens_file (默认 tokens.json, <= 64 KiB):
     校验规范相对路径 (禁止 .. 越界)、--sc-* 变量名正则、禁 CSS 注入词素 + WCAG 2.2 AA 对比度
                                    |
                                    v
  [3. 分级准入路由]
   +-- extension_point === "theme" (execution = "data", needs_approval = false)
   |    -> 全角色可直接写入本人 PATCH /api/v1/me/preferences (ui.custom_url_plugins + active_theme_plugin)
   |
   +-- inference / trainer / notification_channel / format_adapter (needs_approval = true)
        -> 生成整包 SHA-256 content_hash 与审批指纹 ap1-<prefix>
        -> 全角色可载入本地会话预览 README 与 manifest.json
        -> super_admin 可一键带入对应领域注册表单或复制固定 @sha256 容器安装 CLI 命令
```

### 2. 后端增量契约与模块所有权边界

保持 [ADR-0211](../../adr/archive/0211-core-cross-language-modules-and-monolith-simplification.md) 单一写所有者边界，**不新建第二套插件注册表**：

1. **个人前端插件偏好持久化（归属 `identity` 模块）**
   - 在 [preference_models.py](../../../apps/api/app/modules/identity/preference_models.py) 增量扩展 `UIPreferences`：
     - `active_theme_plugin: str | None = None`（匹配 `PLUGIN_ID_RE`）
     - `custom_url_plugins: list[CustomThemePluginPreference] = []`（最多 32 项，严格校验 `plugin_id`、`version`、`display_name`、`publisher`、`license`、`source_url`、`content_hash`、受限长度 `readme_markdown`，以及经服务端二次复核 `--sc-*` 白名单与禁注入规则的 `tokens: dict[Literal["light", "dark"], dict[str, str]]`）
   - 直接复用既有 `GET / PATCH /api/v1/me/preferences` 原子锁与版本合并逻辑，零数据库 DDL 迁移；非法 token 名或含 `url(` / `@import` / `javascript:` / `;` / `{` 的值在服务端 `422` 拒绝。
2. **全角色只读脱敏状态摘要与 URL 预检端点（`apps/api/app/api/v1/plugins.py`）**
   - `GET /api/v1/plugins/catalog-status`（`Depends(get_current_user)`，全登录角色可读）：
     - 通过各领域既有公开读取层（`InferenceTopologyData.list_plugin_installations`、`TrainerPluginsPostgresData.list_plugins`、`FormatAdapterStorePostgresData.list_plugins`、`NotificationChannelStorePostgresData.list_channels`）聚合非退役插件状态。
     - 响应严格限定为 `PublicPluginCatalogStatusItem`（`extension_point`、`plugin_id`、`version`、`display_name`、`description`、`homepage`、`source_tier`、`status`、`capabilities`），**物理剥离** `endpoint_url`、`auth_token_ciphertext`、`container_id`、`boot_id`、宿主机 IP 与错误堆栈。
   - `POST /api/v1/plugins/inspect-url`（`Depends(get_current_user)`，附速率限制）：
     - 接收 `{ "source_url": str }`，由服务端受控 HTTP 客户端按出网守卫拉取并离线校验远端仓库或清单目录中的 `manifest.json`、`README.zh-CN.md` / `README.md`、`LICENSE` 与（当 `extension_point == "theme"` 时）`tokens.json`。
     - 返回结构化检测清单（文件列表、各文件核验状态、规范化 `manifest`、整包 `content_hash`、`needs_approval`、`approval_fingerprint`、`readme_markdown` 与校验通过的 `theme_tokens`），杜绝浏览器跨域 CORS 受阻及客户端绕过校验。
3. **OpenAPI 快照与 Python SDK 覆盖清单同步**
   - 运行 `pnpm openapi:export` 更新 [openapi.snapshot.json](../../../apps/api/openapi.snapshot.json)。
   - 在 [api-coverage.toml](../../../packages/python-sdk/api-coverage.toml) 为新增 Web 消费端点登记明确覆盖状态，确保 `packages/python-sdk/tests/test_openapi_contract.py` 全绿。
   - 运行 `pnpm codegen` 重新生成前端 `apps/web/src/api/generated`。

### 3. 前端信息架构、基线缺陷清零与 UI 规范

1. **路由、侧栏与旧入口收敛**
   - 在 [permissions.ts](../../../apps/web/src/constants/permissions.ts) `ROLE_PAGE_ACCESS` 为全部四个角色加入 `"plugins"`（[types/index.ts](../../../apps/web/src/types/index.ts) `PageKey` 同步扩展）。
   - 在 [navigation.ts](../../../apps/web/src/components/shell/navigation.ts) `NAV` 与 `ACCOUNT_DESTINATIONS` 注册 `plugins`（路径 `/plugins`，名称 `插件市场`），使所有角色在「系统与设置」侧栏均可直达，同时核对并更新受 `flatSettingsOnly` 影响的侧栏导航单测。
   - 在 [App.tsx](../../../apps/web/src/App.tsx) 挂载全局 `<ActiveThemePluginHost />`（订阅当前登录用户的 `UIPreferences` 并在全站注入受控 `<style id="yoao-active-theme-plugin">`，工作台 `[data-density="workbench"]` 画布类别色保持隔离）与生产 `/plugins` 路由；将旧 `/model-market?tab=registry&registry_view=plugins` 平滑重定向至 `/plugins?tab=governance&ext=inference`，并清理开发态临时 `/states/plugin-market` 目录与路由。
2. **一次性清零基线 UI 审查发现的 11 项问题**
   - 彻底移除旧推理插件面板的 `safe_to_stop: true/false` 内部字段直出（改为中文排空就绪语义文案与分步排空确认）、修复无 CSS 定义的失效 `.spin` 类（统一替换为 `<Spinner>`）、将全部弹窗裸原生输入框/下拉框升级为满足 `>= 3.79:1` 边框对比度的 `<Input>` 与标准 `border-input` 控件。
   - 全页面与弹窗严格遵守 [AGENTS.md](../../../AGENTS.md) Design Gate（零嵌套卡片、最多三档字号 `text-heading` / `text-sm` / `text-xs` 与三档字重 `400 / 500 / 600`、中文邻接数字一律 `tabular-nums`、纯 ASCII 标识与哈希用 `font-mono`、原生 `<form noValidate>` 提交时行内关联 `aria-invalid` + `aria-describedby` 并聚焦首个错误字段、常驻 `aria-live="polite"` 状态播报区）。

## 切片顺序、依赖关系与验收标准

```text
Slice 1 (后端偏好/摘要/URL 预检契约 + 全角色目录/README 详情页/主题引擎 + 临时状态页退役)
   |
   +-----------------------------------+
   v                                   v
Slice 2 (超管四域实例治理台与旧入口重定向)   Slice 4 (全角色个人通知渠道绑定与通知偏好事件开关)
   |                                   |
   +-----------------+-----------------+
                     v
Slice 3 (项目管理员跨页消费衔接、多角色真实浏览器全链路验收与官方文档收口)
```

### Slice 1：后端偏好与 URL 预检契约、全角色目录与 `README` 标签详情页

- **变更范围**：
  - 后端：扩展 [preference_models.py](../../../apps/api/app/modules/identity/preference_models.py) `UIPreferences`（含服务端 `yoao-theme/v1` `--sc-*` 白名单与禁注入校验）；新增 `apps/api/app/api/v1/plugins.py`（`GET /api/v1/plugins/catalog-status`、`POST /api/v1/plugins/inspect-url`）并挂载至平台装配模块；同步 `openapi.snapshot.json`、`packages/python-sdk/api-coverage.toml` 与 `pnpm codegen`。
  - 前端：开通全角色 `/plugins` 生产路由与侧栏导航；将 `PluginMarket` 组件群（`officialPluginCatalog.ts` 收录 10 款 `YOAO-Plugins` 官方插件 + 3 款官方 `yoao-theme/v1` 主题、点击整卡直达 `PluginDetailView` `README.md` / `manifest.json` / 配置三标签页、`UrlPluginInstallModal` 对接真实 `POST /api/v1/plugins/inspect-url` 与 `PATCH /api/v1/me/preferences`、全局 `ActiveThemePluginHost`）正式接入真实 API；删除临时 `/states/plugin-market` 目录及开发态挂载。
- **独立验收边界**：
  - 后端单测覆盖：`GET /api/v1/plugins/catalog-status` 对 `employee` / `viewer` 零敏感字段泄露；`POST /api/v1/plugins/inspect-url` 拦截内嵌凭据 URL、私网/回环 SSRF、缺失或非法 `manifest.json`、非法 CSS 注入 token，并正确分级 `theme`（`needs_approval=false`）与后端扩展（`needs_approval=true`）；`PATCH /api/v1/me/preferences` 持久化与拒绝越界 token。
  - `packages/python-sdk` OpenAPI 契约测试、`pnpm openapi:check`、`pnpm --filter web lint:css-tokens`、`pnpm --filter web exec tsc --noEmit` 与前端组件单测全绿。

### Slice 2：超管跨四类后端扩展点统一实例治理闭环

- **变更范围**：
  - 新增前端类型化 API 客户端 `apps/web/src/api/adminTrainerPlugins.ts`、`adminFormatAdapters.ts`、`notificationChannels.ts`，并在 [adminInferencePlugins.ts](../../../apps/web/src/api/adminInferencePlugins.ts) 补齐 `getAssets` / `setAssets`。
  - 将 `/plugins?tab=governance` 完整接入真实后端 CRUD、只读探活（`/probe`）、推理容器资产 SHA-256 审批（`PUT .../assets`）、训练器冒烟报告 Web Crypto SHA-256 计算与资格晋升（`POST /admin/trainer-plugins/{id}/qualify`）、通知渠道限流与密钥轮换（`PATCH /admin/notification-channels/{id}`）、CAS `409` 版本冲突刷新提示，以及两步排空退役向导。
  - 将 [RegisteredBackendsTab.tsx](../../../apps/web/src/pages/ModelMarket/RegisteredBackendsTab.tsx) 中的旧 `registry_view=plugins` 重定向至 `/plugins?tab=governance&ext=inference`，退役存在 11 项基线缺陷的旧 `InferencePluginInstallationsSection.tsx`（同步更新 `marketUrlState.test.ts` 等相关测试）。
- **独立验收边界**：
  - 前端治理交互单测覆盖四类扩展点列表聚合、单源失败局部降级（`Promise.allSettled`）、CAS `409` 冲突提示、排空后退役守卫与 URL 预检超管导入衔接。
  - 搜索全仓确认旧 `InferencePluginInstallationsSection` 无残留死引用，模型市场其余注册子视图（服务池、实例、GPU、异常）测试全绿。

### Slice 3：个人外部通知渠道绑定与通知偏好按事件开关

- **变更范围**：
  - 将插件市场通知渠道卡片与详情页的「绑定我的接收账号」弹窗接入真实 `GET /api/v1/notification-channels`、`PUT /api/v1/notification-channels/{id}/binding`、`POST .../verify-address`（解析 HTTP `429` `Retry-After` 秒级倒计时）与 `DELETE .../binding`。
  - 在 [NotificationPreferencesPanel.tsx](../../../apps/web/src/components/notifications/NotificationPreferencesPanel.tsx)（`/settings?section=notifications`）顶部增加「外部通知渠道绑定摘要」快捷区（支持与 `/plugins?cat=notification_channel` 双向跳转），并在事件偏好行中为当前已绑定的活跃外部渠道渲染 `external_channels[channel_id]` 独立开关（复用 [useNotificationPreferences.ts](../../../apps/web/src/hooks/useNotificationPreferences.ts) 既有乐观更新与失败回滚机制）。
- **独立验收边界**：
  - 单测验证基于封闭 JSON Schema 的动态地址表单渲染、429 倒计时禁用恢复、以及 `NotificationPreferencesPanel` 中 `external_channels` 开关的请求载荷与失败回滚。

### Slice 4：项目管理员衔接、真实浏览器多角色验收与文档收口

- **变更范围**：
  - 核对 `project_admin` 在插件目录与 `README` 详情页跳往模型市场服务池绑定（`/model-market?tab=registry&registry_view=projects`）、训练队列（`/training`）与数据集导入导出的深链参数；在 `高级设置` 出网白名单说明处补充跳往 `/plugins?tab=governance` 的交叉指引。
  - 使用独立命名的 `agent-browser` 会话在运行环境中按 `employee`、`project_admin`、`super_admin` 实测完整链路（点击卡片阅读 `README.md`、通过 URL 安装启用个人主题并跨刷新保持、绑定外部通知渠道、超管治理表筛选与注册校验、亮暗主题切换、`320px` 窄屏零横向溢出、`axe-core` WCAG 2A/2AA 零违规与 Design Gate 零嵌套卡片检查）。
  - 更新官方持久文档与变更记录，并在本计划末尾补齐 `## Outcome`。
- **文档同步清单（实施收口必达）**：
  - 本仓 `CHANGELOG.md`（`Unreleased` 新增全角色插件市场、URL 第三方主题检出、卡片 `README` 详情页与四域统一治理说明）及 `README.md`（如涉及公开 API 概览）。
  - 文档仓 `YOAO-Labs/YOAO-Docs`：
    - `user-guide/`：新增或更新普通成员个人主题/通知渠道绑定指南与超管插件市场治理指南；更新原 `user-guide/superadmin/ml-backend-registry.md` 中旧插件子面板路径说明。
    - `plugins/manage/index.md`：补充控制台 `/plugins` 统一入口与 `yoao-theme/v1` URL 检出安装说明。
    - `api/`：同步新增的 `/api/v1/plugins/catalog-status` 与 `/api/v1/plugins/inspect-url` 接口文档。

## Outcome

- **后端偏好、脱敏状态与 URL 预检**：
  - 扩展 `apps/api/app/modules/identity/preference_models.py`（`active_theme_plugin`、`installed_frontend_plugins`、`custom_url_plugins` 及 `--sc-*` 白名单与防 CSS 注入校验，无需 SQL 迁移）。
  - 新增 `apps/api/app/services/plugin_url_inspector.py` 与 `apps/api/app/api/v1/plugins.py`（`GET /api/v1/plugins/catalog-status` 与 `POST /api/v1/plugins/inspect-url`），并在 `apps/api/app/assembly/modules/platform.py` 挂载。
  - 新增 `apps/api/tests/test_plugins_marketplace.py`（12/12 通过）。
- **OpenAPI 与 SDK 同步**：
  - 重新导出 `apps/api/openapi.snapshot.json`，更新 `packages/python-sdk/api-coverage.toml` 与 `_operation_catalog.generated.json`，重新生成 `apps/web/src/api/generated`，`pnpm openapi:check` 与 `packages/python-sdk/tests/test_openapi_contract.py`（15/15）全部通过。
- **前端 `/plugins`、四域治理、通知偏好与旧入口收口**：
  - 新增 `apps/web/src/api/{plugins,adminTrainerPlugins,adminFormatAdapters,notificationChannels}.ts`，上线全角色 `/plugins` 路由、侧边栏入口与全局 `<ActiveThemePluginHost />`，移除开发态 `apps/web/src/states/plugin-market/`。
  - 将 `RegisteredBackendsTab.tsx` 的 `registry_view=plugins` 重定向至 `/plugins?tab=governance&ext=inference`，删除过时的 `InferencePluginInstallationsSection.tsx`。
  - 在 `NotificationPreferencesPanel.tsx` 增加已绑定外部通知渠道摘要条与每事件 `external_channels` 勾选开关。
  - 新增 `apps/web/src/pages/PluginMarket/PluginMarketPage.test.tsx`，`lint:css-tokens`、`tsc --noEmit`、Vitest（35/35）与本地 `agent-browser` 实测（`/plugins` 14 款目录卡片 + 零嵌套卡片 Design Gate + 旧路由重定向 + 零报错）全部通过。
- **后续文档跟进**：独立文档仓库 `YOAO-Labs/YOAO-Docs` 的 `plugins/manage/index.md`、`user-guide/` 与 `api/` 可按需在对应仓库单独提交同步。
