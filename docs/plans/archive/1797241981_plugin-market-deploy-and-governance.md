# 插件市场前端部署、分级启停与高级设置补齐实施计划

> Status: completed
> Release milestone: Not yet determined
> Scope note: 保持训练器现有双轨隔离执行架构（`container` / `local_process`，不引入 HTTP 直连训练器）；收敛 `super_admin`（部署 + 启动 + 停用退役 + 安全设置）与 `project_admin`（仅启动已核验插件 + 项目绑定）的角色边界；按 4 个独立可验收切片推进断点修复、系统与插件高级设置补齐、`project_admin` 启动权及受控宿主机前端部署闭环。

## 目标与架构边界裁决

基于两轮代码核查与讨论，本计划确立五项核心边界：

1. **角色职责分层（`super_admin` 部署与治理，`project_admin` 负责启动）**
   - `super_admin` 持有完整基础设施与安全边界控制权：宿主机容器部署、首次注册、断网冒烟资格核验（`qualify`）、推理资产 SHA-256 审批、模型回流/评估授权、密钥轮换、出网白名单配置、停用（`disable`）、在途排空（`quiesce`）与永久退役（`retire`），并可执行启动。
   - `project_admin` 仅负责**启动已通过超管部署与安全门禁核验的插件**（加上既有项目级绑定与消费），不接触宿主机部署参数、内网 `endpoint_url`、访问令牌、容器 ID、白名单编辑及破坏性操作：
     - 训练器：仅允许 `qualified` / `disabled` -> `enabled`，禁止跳过 `qualify`；
     - 直连推理：仅允许 `disabled` -> `active`（后端重新执行只读探活与本机 GPU 碰撞检查）；
     - 推理容器：仅允许对已批准且处于 `disabled` 态的既有受管收据触发受控拉起与激活，不允许部署新镜像或批准权重资产；
     - 格式适配器 / 通知渠道：仅允许 `prepared` / `disabled` -> `active`。
   - 停用与退役继续由 `super_admin` 独占，避免 `project_admin` 误停其他项目共享的推理或训练实例。
2. **训练器架构保持不变**
   - 维持 [ADR-0189](../../adr/archive/0189-trainer-extension-point.md) 确立的 `training-executor` 一次性隔离作业模式（`container` + `local_process`），不新增 HTTP 直连训练器协议。
   - 重点修复 Web 端训练器登记载荷错位、资格核验硬编码空报告必报 422、详情页 CLI 命令缺必填参数等现有断点，并在受控宿主机 Runner 中为超管提供自动 `pull -> describe -> register -> smoke-qualify` 流水线。
3. **API 永不挂载 Docker Socket**
   - 沿用 [ADR-0180](../../adr/0180-installable-inference-plugins.md)、[ADR-0189](../../adr/archive/0189-trainer-extension-point.md) 与 [scripts/ops/ml-backend-runner.py](../../../scripts/ops/ml-backend-runner.py) 已验证的隔离模式：`apps/api` 只负责鉴权、参数校验、写私有任务队列与审计日志，绝不直接调用 Docker socket 或传递任意 shell 文本；宿主机容器拉取、资格测试与启停由独立部署的受控 `plugin-deployer` Runner 执行。
4. **单一写入 Owner 与数据脱敏不变量**
   - 不新建第二套插件注册表，全部状态变更继续走各领域既有 owner（`InferenceTopologyData`、`TrainerPluginsPostgresData`、`FormatAdapterStorePostgresData`、`NotificationChannelStorePostgresData`）。
   - 向 `project_admin` 返回的插件可启动实例视图物理剥离 `endpoint_url`、`auth_token_*`、`container_id`、`boot_id` 与宿主机路径。
5. **前向 SQL 纪律**
   - 严禁修改冻结历史 SQL 迁移；新增插件出网白名单数据库覆盖项必须通过前向 Alembic 迁移扩展 `yoao_settings_v1`，保留 `SECURITY DEFINER`、`SET search_path = pg_catalog, pg_temp` 与 `REVOKE ALL ... FROM PUBLIC`。

## 现状问题基线

| 编号 | 位置                                                                                                           | 现状缺陷                                                                                                                                                                                                                                                                           | 归属切片 |
| ---- | -------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------- |
| B1   | [PluginMarketPage.tsx](../../../apps/web/src/pages/PluginMarket/PluginMarketPage.tsx#L1548-L1560)                 | 直连推理注册默认开「立即启用」时连调 `registerDirect` + `activateDirect`，触发后端 409 冲突（[admin_plugin_installations.py](../../../apps/api/app/api/v1/admin_plugin_installations.py#L468-L472)）                                                                                  | Slice 1  |
| B2   | [PluginMarketModals.tsx](../../../apps/web/src/pages/PluginMarket/PluginMarketModals.tsx#L617-L643)               | 训练器 Web 登记只有一个 JSON 文本框，placeholder 引导贴裸 `manifest.json`，而后端要求 `RegisterTrainerPluginRequest` 外层结构且 `extra="forbid"`；表单 `displayName` / `sourceTier` 被丢弃                                                                                         | Slice 1  |
| B3   | [PluginMarketPage.tsx](../../../apps/web/src/pages/PluginMarket/PluginMarketPage.tsx#L1611-L1615)                 | 训练器 Web 资格核验预填硬编码假 SHA-256 且写死 `qualification_report: {}`，后端 `validate_qualification_report` 必然返回 422                                                                                                                                                       | Slice 1  |
| B4   | [officialPluginCatalog.ts](../../../apps/web/src/pages/PluginMarket/officialPluginCatalog.ts#L381)                | 官方训练器卡片未部署时无操作按钮；详情页 CLI 命令漏掉 `--capabilities` / `--artifact`，推理容器命令漏掉 `prepare` / `--state-dir`                                                                                                                                                  | Slice 1  |
| B5   | [UrlPluginInstallModal.tsx](../../../apps/web/src/pages/PluginMarket/UrlPluginInstallModal.tsx#L190-L195)         | URL 预检点「前往平台实例注册」丢弃已拉取的 `manifest`、`display_name`、`description`、`homepage`、`artifact`                                                                                                                                                                       | Slice 1  |
| B6   | [DirectInferencePluginModal.tsx](../../../apps/web/src/pages/ModelMarket/registry/DirectInferencePluginModal.tsx) | 旧直连推理弹窗已孤立，新版 `RegisterPlatformPluginModal` 丢失 `approved_managed_model_compatibility`、`approved_managed_evaluation`、`asset_manifest_sha256` 与元数据覆写                                                                                                          | Slice 1  |
| B7   | [PluginMarketModals.tsx](../../../apps/web/src/pages/PluginMarket/PluginMarketModals.tsx#L930-L1011)              | 通知渠道详情缺密钥轮换与端点编辑（后端 `PATCH` 已支持）；推理容器资产审批盲批全量 `selections`，无清单明细预览与按项勾选                                                                                                                                                           | Slice 1  |
| B8   | [SettingsPage.tsx](../../../apps/web/src/pages/Settings/SettingsPage.tsx#L82-L88)                                 | 注册弹窗链接到 `/settings?section=system`「高级设置出网白名单」，但该页只有 `CONNECTOR_HOST_ALLOWLIST`（仅管 S3/OSS/SFTP），四类插件白名单、密钥就绪态均缺失；[api/v1/plugins.py](../../../apps/api/app/api/v1/plugins.py#L181) 未定义也未透传 `PLUGIN_CATALOG_SOURCE_HOST_ALLOWLIST` | Slice 2  |
| B9   | `admin_*` 插件 API                                                                                             | 四类后端插件全部锁死 `super_admin`，`project_admin` 无法在前端启动已核验停用的插件实例                                                                                                                                                                                             | Slice 3  |
| B10  | 宿主机容器部署                                                                                                 | 推理容器和训练器容器只能走人工 CLI，缺少安全的前端可视化部署、日志追踪与自动冒烟核验链路                                                                                                                                                                                           | Slice 4  |

## 切片依赖与执行顺序

```text
Slice 1 (修通现存断点 + 补齐单插件高级设置 + 优化注册/启用 UX)
   |
   +-----------------------------------+
   v                                   v
Slice 2 (系统高级设置：插件出网白名单      Slice 3 (project_admin 启动权与
        与密钥就绪状态 + URL 源白名单)           脱敏运行态视图)
   |                                   |
   +-----------------+-----------------+
                     v
Slice 4 (受控宿主机 plugin-deployer Runner + 前端可视化部署推理容器与训练器)
```

---

## Slice 1：修复现存断点、补齐插件级高级设置与优化安装启用步骤

### 变更范围

1. **修复直连推理注册与恢复高级授权（并删除孤立旧弹窗）**
   - 在 [PluginMarketPage.tsx](../../../apps/web/src/pages/PluginMarket/PluginMarketPage.tsx#L1547-L1563) 移除 `registerDirect` 后的重复 `activateDirect` 调用；直连推理注册表单明确说明「探活校验通过后直接激活」（不再显示无效的「立即启用」开关），避免 409 冲突。
   - 在 [PluginMarketModals.tsx](../../../apps/web/src/pages/PluginMarket/PluginMarketModals.tsx) 的 `RegisterPlatformPluginModal`（当 `ext === "inference"`）补回「更多元数据与高级授权」折叠区：
     - 区分注册名 `name` 与可选 `display_name`、`description`、`homepage`、`publisher`、`license`；
     - `asset_manifest_sha256`（可选 64 位小写 hex）；
     - `approved_managed_model_compatibility` 动态行（`framework`、`format`、`runtime_device: cpu | cuda`）与 `approved_managed_evaluation` 复选框（至少一条兼容项才可勾选）；
     - 同步复用 `formatInferencePluginError` 与提交失败时脱敏回显保护。
   - 删除已无引用的旧文件 [DirectInferencePluginModal.tsx](../../../apps/web/src/pages/ModelMarket/registry/DirectInferencePluginModal.tsx)，避免双实现漂移。
2. **修通训练器 Web 登记与资格核验**
   - 在 `RegisterPlatformPluginModal`（当 `ext === "trainer"`）改为结构化表单：
     - `execution_mode`（`container` | `local_process`）；
     - `artifact`（`container` 模式必填，校验 `@sha256:[0-9a-f]{64}`；`local_process` 隐藏并传 `null`）；
     - `manifest.json` 粘贴或本地文件上传（校验 `yoao-extension-manifest/v1` 与 `extension_point === "trainer"`）；
     - `capabilities_snapshot`（`capabilities.json`）粘贴或本地文件上传；
     - 正确透传表单中的 `source_tier`；移除无用的顶部「显示名称」输入（显示名取自 `manifest.display_name` 并在上传后实时预览）。
   - 在 `GovernanceInstanceDetailModal`（当 `entry.extensionPoint === "trainer"`）：
     - 删除硬编码假 SHA-256；改为上传或粘贴 `qualification-report.json`；
     - 新增前端纯函数 `canonicalJsonSha256(obj)`（按 Unicode 码点排序键、`ensure_ascii=False` 等价紧凑序列化，与 Python `canonical_json_digest` 字节级一致）使用 Web Crypto API 自动计算并展示 `qualification_report_sha256`，同时预览 `passed`、`plugin_id`、`version`、`execution_mode`、`capabilities_digest` 核对结果；
     - 完整发送 `{ expected_revision, qualification_report_sha256, qualification_report }` 至 `POST /admin/trainer-plugins/{id}/qualify`；
     - 展示训练器的 `framework_id`、`entrypoint`、`resource`（`memory_mb` / `cpus` / `pids_limit` / `shm_size_mb` / `gpu_memory_mb` / `device`）、支持任务与架构数。
3. **补齐通知渠道、推理容器资产审批与格式适配器高级设置**
   - 通知渠道详情（`GovernanceInstanceDetailModal`）：基于既有 `PATCH /admin/notification-channels/{channel_id}` 补齐「凭据轮换与端点配置」表单（支持更新 `endpoint_url`、轮换 `auth_token`、修改 `display_name` / `description` / `homepage` / `source_tier` / `rate_limit_per_minute`），当 `consecutive_auth_errors > 0` 时高亮提示立即轮换 Token。
   - 通知渠道注册弹窗：补齐 `status: "prepared" | "active"` 开关（对齐后端 `NotificationChannelRegisterIn`）及可选 `description` / `homepage`。
   - 格式适配器注册弹窗：补齐可选 `description` / `homepage` 及「受管模式（`managed`）附带 `manifest.json`」折叠项。
   - 推理容器资产审批：在 `GovernanceInstanceDetailModal` 打开时按需拉取 `GET /admin/ml-integrations/plugins/installations/{id}/assets`，展示 `decision.descriptor.selections` 的 `model_id`、变体与体积摘要，支持勾选子集后再提交 `PUT .../assets`（不再盲批全量）。
4. **优化安装与启用流转体验**
   - URL 预检预填：[UrlPluginInstallModal.tsx](../../../apps/web/src/pages/PluginMarket/UrlPluginInstallModal.tsx) 点击「前往平台实例注册」时，将预检返回的 `manifest`、`raw_manifest_json`、`source_url` 暂存并自动预填到 `RegisterPlatformPluginModal`（显示名、简介、主页、训练器 `manifest.json`、`artifact` 等）。
   - 详情弹窗内闭环：在 `GovernanceInstanceDetailModal` 底部增加上下文主操作（例如训练器 `qualify` 成功后直接出现「立即启用」按钮；直连插件禁用态可直接点「启用」；通知渠道注册成功后提示快捷「绑定本人接收账号」），无需关窗再回表格找行。
   - 修正 [officialPluginCatalog.ts](../../../apps/web/src/pages/PluginMarket/officialPluginCatalog.ts)：
     - 官方训练器卡片在超管视角未部署时提供「登记训练器」按钮；
     - 修正训练器 CLI 示例为完整的 `register (--manifest --capabilities --artifact)` / `qualify` / `enable` 三步命令；
     - 修正推理容器 CLI 示例为 `prepare --image <@sha256> ... --state-dir ...` 与 `install --state-dir ... --qualify`。

### 独立验收标准

- 前端单测覆盖：直连推理注册不重复调 `activateDirect` 且携带高级授权字段；训练器结构化登记载荷与 `canonicalJsonSha256` 校验用例（含中文/嵌套键/显式 `null` 与后端 `canonical_json_digest` 对齐）；通知渠道密钥轮换；推理资产明细展示与子集提交；URL 预检预填；全仓零 `DirectInferencePluginModal` 残留引用。
- 执行 `pnpm --filter web lint:css-tokens`、`pnpm --filter web exec tsc --noEmit` 与 Vitest 插件市场测试套件全绿。
- 使用独立 `agent-browser` 会话实测 `/plugins` 各弹窗表单、详情页 CLI 命令展示与 Design Gate（零嵌套卡片、对比度与键盘聚焦）。

---

## Slice 2：系统「高级设置」补齐插件出网白名单与运行就绪状态

### 变更范围

1. **配置与数据库覆盖层（前向 Alembic 迁移）**
   - 在 [apps/api/app/config.py](../../../apps/api/app/config.py) 与 [.env.example](../../../.env.example) 新增 `plugin_catalog_source_host_allowlist: list[str] = []`（支持 JSON 数组或逗号分隔），并在 [apps/api/app/api/v1/plugins.py](../../../apps/api/app/api/v1/plugins.py#L174-L181) 读取有效白名单后透传给 `inspect_plugin_url(..., allowlisted_hosts=...)`，打通内网 GitLab/Gitea 仓库 URL 预检。
   - 新增前向 Alembic SQL 迁移扩展 `yoao_settings_v1`（按既有 `connector_host_allowlist` 范式，严禁改写历史冻结 SQL），纳管 7 项插件出网白名单键：
     - `inference_plugin_private_host_allowlist`
     - `inference_plugin_loopback_host_allowlist`
     - `format_adapter_host_allowlist`
     - `format_adapter_allow_insecure_http_hosts`
     - `notification_channel_host_allowlist`
     - `notification_channel_allow_insecure_http_hosts`
     - `plugin_catalog_source_host_allowlist`
   - 统一各插件出网解析函数从 `SystemSettingsService` 读取「数据库覆盖优先、环境变量回退」的有效名单（带既有 30 秒缓存与提交后失效）；保持所有 SSRF 硬红线（链路本地 `169.254.0.0/16`、多播、未指定、保留段、重定向与环境代理一律拒绝；`*_allow_insecure_http_hosts` 仅允许私网/容器网主机名）。
2. **后端管理接口与只读就绪态**
   - 在 `apps/api/app/api/v1/system_settings.py`（或同级专用路由 `/api/v1/settings/plugins`）提供 `super_admin` 专属接口：
     - `GET /api/v1/settings/plugins`：返回 7 项白名单当前生效值与来源（`deployment` | `database`）、带 `version` CAS 令牌，以及只读基础设施就绪态：
       - `format_adapter_encryption_key_configured: bool`
       - `notification_channel_encryption_key_configured: bool`
       - `training_enabled: bool`
       - `training_heartbeat_timeout_seconds: int`
       - `notification_channel_verify_rate_limit_per_minute: int`
       - `notification_channel_sweep_interval_seconds: int`
     - `PUT /api/v1/settings/plugins/allowlists`（按分组或全量保存覆盖，写 `AuditService` 审计日志，校验单 IP/CIDR/精确域名/前导点后缀格式，含 `expected_version` 409 冲突保护）。
     - `DELETE /api/v1/settings/plugins/allowlists/{key}`（恢复对应部署环境变量默认）。
   - 同步 `pnpm openapi:export`、`packages/python-sdk/api-coverage.toml` 与 `pnpm codegen`。
3. **前端 `/settings?section=system` 补齐「插件出网与安全设置」区块**
   - 在 [SettingsPage.tsx](../../../apps/web/src/pages/Settings/SettingsPage.tsx#L82-L88) 新增 `PluginSecuritySettingsSection`（复用 `ConnectorAllowlistSettings` 的条目校验、来源徽章、空名单风险提示与恢复默认确认弹窗模式，按四类扩展点分组折叠呈现，避免页面过长）。
   - 顶部展示密钥与训练开关只读就绪条（缺 `FORMAT_ADAPTER_ENCRYPTION_KEY` 或 `NOTIFICATION_CHANNEL_ENCRYPTION_KEY` 时明确提示部署环境变量名，避免等到注册报 503 才定位）。
   - 修正 [PluginMarketModals.tsx](../../../apps/web/src/pages/PluginMarket/PluginMarketModals.tsx#L574) 的跳转链接为 `/settings?section=system#plugin-egress-allowlists`，精准定位到插件出网白名单区块，并在区块顶部提供返回 `/plugins?tab=governance` 的链接。

### 独立验收标准

- 后端 pytest 覆盖：7 项插件白名单读写、CAS 409 冲突、恢复默认回退 env、非法格式/链路本地段 422 拒绝；`POST /api/v1/plugins/inspect-url` 在放行内网主机后预检成功、未放行时拒绝；非 `super_admin` 访问返回 403；审计日志完整落库。
- `pnpm openapi:check` 与 `packages/python-sdk/tests/test_openapi_contract.py` 全绿。
- 前端 Vitest 与实时浏览器验证 `/settings?section=system#plugin-egress-allowlists` 锚点定位、白名单增删保存与未保存离开守卫。

---

## Slice 3：`project_admin` 插件启动权与脱敏运行态视图

### 变更范围

1. **后端角色边界与脱敏状态接口**
   - 扩展 [apps/api/app/api/v1/plugins.py](../../../apps/api/app/api/v1/plugins.py)：
     - 新增 `GET /api/v1/plugins/instances`（权限：`require_roles(UserRole.PROJECT_ADMIN, UserRole.SUPER_ADMIN)`）：
       - 聚合四类非退役插件实例的**脱敏运行态投影**：
         ```python
         class ManageablePluginInstanceOut(BaseModel):
             extension_point: Literal["inference", "trainer", "format_adapter", "notification_channel"]
             instance_id: str          # installation_id / plugin_id / format_id / channel_id
             plugin_id: str
             version: str
             display_name: str
             description: str | None = None
             homepage: str | None = None
             source_tier: Literal["official", "third_party"]
             execution_mode: Literal["direct", "container", "local_process"]
             status: Literal["prepared", "registered", "qualified", "active", "enabled", "disabled"]
             revision: int
             capabilities: list[str]
             can_start: bool
             start_blocker_reason: str | None = None
             requires_host_runner: bool = False
         ```
       - 物理剥离 `endpoint_url`、`auth_token_*`、`container_id`、`boot_id`、宿主机路径与内部错误堆栈。
     - 新增统一启动接口 `POST /api/v1/plugins/instances/{extension_point}/{instance_id}/start`（权限：`require_roles(UserRole.PROJECT_ADMIN, UserRole.SUPER_ADMIN)`，请求体 `{ expected_revision: int }`）：
       - 按扩展点走对应领域 owner 的受控启动分支并强制前置门禁：
         - `trainer`：仅允许 `status in ("qualified", "disabled")` -> 调用 `TrainerPluginsPostgresData.transition_plugin(..., "enabled")`；`registered` 状态明确返回 `422 trainer_plugin_not_qualified`；
         - `inference` (`direct`)：仅允许 `status == "disabled"` -> 复用 [admin_plugin_installations.py](../../../apps/api/app/api/v1/admin_plugin_installations.py#L462-L520) 的实时探活、本机 GPU 碰撞守卫、路由对账与激活逻辑；
         - `inference` (`container`)：仅允许 `status == "disabled"` 且已通过资产审批的既有安装 -> 在 Slice 4 接入宿主机 Runner 启动任务（Slice 3 落地时先返回结构化 `503 host_runner_unavailable` 并提示联系超管或接入宿主机部署器）；
         - `format_adapter`：仅允许 `status in ("prepared", "disabled")` -> 调用 `FormatAdapterStorePostgresData.transition_plugin(..., "active")`；
         - `notification_channel`：仅允许 `status in ("prepared", "disabled")` -> 调用 `NotificationChannelStorePostgresData.transition_channel(..., "enable")`。
       - 全部调用记录 `AuditService`（记录 `actor.role`、`extension_point`、`instance_id`、`from_status` -> `to_status`）。
     - 保持 `POST /register`、`qualify`、`disable`、`quiesce`、`retire`、`cancel_prepared`、`assets`、`PATCH` 等所有写与破坏性接口继续锁死 `UserRole.SUPER_ADMIN`。
   - 同步 OpenAPI 快照、SDK 覆盖清单与前端生成类型。
2. **前端 `/plugins` 的 `project_admin` 视角升级**
   - 为 `project_admin` 在 `/plugins` 增加第二个业务运维标签页 **「已部署实例」**（Tab 值 `instances`；`super_admin` 继续使用完整的「平台实例治理」Tab，不重复展示两个相似表）：
     - 展示平台已部署的推理、训练、格式适配器与通知渠道实例状态、运行方式、能力与门禁说明；
     - 对 `can_start === true` 的实例提供 **「启动」** 按钮（带 CAS `409` 自动刷新提示与成功/失败状态播报）；
     - 对 `can_start === false` 的实例（如训练器尚未 `qualify`、推理容器尚未审批资产）明确展示 `start_blocker_reason`（例如「等待超级管理员完成隔离冒烟资格核验」），不暴露任何注册/停用/退役/密钥操作；
     - 在插件目录卡片与详情页中，若平台已部署但当前为 `disabled` / `qualified` / `prepared`，`project_admin` 视角直接提供 **「启动插件」** 主按钮（激活后切换为原有的「前往服务池与项目绑定 / 前往训练队列 / 前往数据集中心」）。

### 独立验收标准

- 后端 pytest 矩阵测试：
  - `project_admin` 可成功启动 `qualified`/`disabled` 训练器、`disabled` 直连推理、`prepared`/`disabled` 格式适配器与通知渠道，并写入审计日志；
  - `project_admin` 尝试启动 `registered` 训练器（未核验）或 `retired` 实例返回 422/409；
  - `project_admin` 调用 `disable` / `retire` / `register` / `qualify` / `assets` 一律返回 403；
  - `employee` / `viewer` 调用 `GET /api/v1/plugins/instances` 与 `/start` 一律返回 403；
  - 断言 `GET /api/v1/plugins/instances` 响应体不包含任何 `endpoint_url`、`auth_token`、`container_id`、`boot_id` 键或值。
- 前端 Vitest + 多角色实时 `agent-browser` 验收（分别用 `project_admin` 和 `super_admin` 登录验证可见 Tab、按钮与启动后状态同步）。

---

## Slice 4：受控宿主机 `plugin-deployer` Runner 与前端可视化部署（推理容器 + 训练器）

### 变更范围

1. **架构设计：私有任务队列 + 宿主机受控 Deployer Runner**
   - 参考并复用 [backend_operations.py](../../../apps/api/app/services/backend_operations.py) 的安全队列模型（`0700` 无符号链接私有目录 + `flock` 互斥锁 + `heartbeat.json` 心跳 + `expected_deployment` / `expected_runner_id` CAS + 审计提交后再 `publish`），新建独立的插件部署通道，避免污染内置 Compose 维护队列：
     - 队列存储与验证模块：`apps/api/app/services/plugin_deploy_operations.py`（目录由 `PLUGIN_DEPLOY_OPERATIONS_DIR` 配置，默认 `./data/plugin-deployer`）。
     - 宿主机执行器：`scripts/ops/plugin-deployer-runner.py`（独立运行在目标宿主机，通过显式 CLI 参数绑定 `--api-url`、`--token-file`、`--state-root`、`--allowed-image-hosts`、`--docker-network`、`--allowed-ports`、`--gpu-verify-keyring`、`--models-dir`、`--plugins-root`）。
   - **数据结构与操作白名单**（严格 `extra="forbid"`，绝不接收任意 shell 命令、任意宿主机挂载或 `--network=host`）：

     ```python
     DeployAction = Literal[
         "deploy_inference_container",
         "start_inference_container",
         "stop_inference_container",
         "retire_inference_container",
         "onboard_trainer_container",
     ]
     ```

     - **`deploy_inference_container`（仅 `super_admin`）**：
       - 输入：`catalog_id`（可选）、`name`、`image`（必须为 `@sha256:` 固定摘要且命中 Runner `--allowed-image-hosts`）、`host_port`（命中 Runner 端口白名单）、`cpus`、`gpu_resource_id` / `physical_gpu_uuid`（GPU 插件必填，从心跳上报的可选 GPU 列表勾选）、`prepare_assets: bool`、`run_qualify: bool`。
       - 执行：Runner 复用 `yoao.plugin_deployment.LocalPluginDeployment` 按序执行 `inspect_image -> prepare -> [prepare_assets] -> [qualify] -> install`，每阶段原子写事件日志并更新 `phase`；完成后写入 `result.installation_id` 供前端跳转审批资产或查看状态。
     - **`start_inference_container`（`super_admin` + `project_admin`）**：
       - 输入：`installation_id`、`expected_revision`。
       - 约束：仅操作 Runner `state_root` 下已归属该 `installation_id` 且处于 `disabled` 态的既有收据；执行受控容器拉起 + `/health`/`/setup` 观察 + 激活（复用既有 `LocalPluginDeployment` 启停逻辑，不更换镜像也不跳过既有资产审批门禁）。
     - **`stop_inference_container` / `retire_inference_container`（仅 `super_admin`）**：
       - 分别调用受管收据的 `disable`（排空停容器）与 `uninstall`（核验无依赖后退役并清理容器）。
     - **`onboard_trainer_container`（仅 `super_admin`）**：
       - 输入：`image`（固定 `@sha256:` 摘要且命中 Runner 镜像源白名单）、`source_tier`、`auto_enable: bool`（默认 `false`，停留在 `qualified` 待核对后启用）。
       - 执行：Runner 拉取镜像 -> 校验镜像标签或内置 `manifest.json` -> 在 `--network=none` 容器内运行 `<entrypoint> describe` 获取 `capabilities.json` -> 调用 `POST /admin/trainer-plugins` 完成 `register` -> 在 `--network=none` 沙箱运行内置最小冒烟核验生成 `qualification-report.json` 并计算 `canonical_json_digest` -> 调用 `POST /admin/trainer-plugins/{id}/qualify` -> 若 `auto_enable=true` 则调用 `/enable`。

2. **后端 REST 接口**
   - 新增 `apps/api/app/api/v1/admin_plugin_deployments.py`（挂载在 `/api/v1/admin/plugin-deployments`）：
     - `GET /status`（`super_admin` 返回完整 Runner 状态、可用 GPU/端口/网络槽位与最近任务列表；另由 Slice 3 的 `/api/v1/plugins/instances` 聚合 `runner_available: bool` 给 `project_admin`）。
     - `POST /jobs`（`super_admin` 提交部署/停用/退役/训练器接入任务；`project_admin` 通过 Slice 3 的 `POST /api/v1/plugins/instances/inference/{id}/start` 间接提交 `start_inference_container`，无法直接传任意部署参数）。
     - `GET /jobs/{job_id}`（`super_admin` 查看全量任务；`project_admin` 仅可查看自己发起的 `start_inference_container` 脱敏阶段进度）。
   - 所有任务均遵循 `reserve -> AuditService.log + db.commit -> publish` 原子发布顺序，任一步异常自动 `abort_reservation`；中断任务置 `requires_inspection=true` 阻塞后续并发操作直到人工核查恢复。
   - 同步 OpenAPI、Python SDK 覆盖清单与前端生成类型。
3. **前端部署向导与实时任务进度**
   - 在 `/plugins` 新增 **「部署插件容器」弹窗**（仅 `super_admin` 可见，可从目录卡片「一键部署」、详情页或治理台进入）：
     - 顶部展示宿主机 `plugin-deployer` 在线状态（未接入时给出简明部署命令提示与降级 CLI 命令，不假死也不静默报错）；
     - **推理容器模式**：自动带入官方目录镜像摘要与默认资源建议，选择目标 GPU 槽位（来自 Runner 心跳上报，无需手抄 UUID）、宿主端口与 CPU 配额，勾选是否自动执行资产准备与 GPU 资格测试；
     - **训练器容器模式**：输入或选择固定 `@sha256:` 镜像、指定 `source_tier`、勾选「冒烟核验通过后自动启用」；
     - 提交后打开实时阶段进度抽屉（轮询 `GET /jobs/{id}`，展示 `validating -> pulling -> preparing -> describing/qualifying -> activating -> complete` 日志流），完成后自动刷新治理表并提示下一步（如推理容器的资产审批按钮）。
   - `project_admin` 在「已部署实例」中对 `disabled` 推理容器点击「启动」时，自动跟踪 `start_inference_container` 阶段状态并在就绪后更新徽章为「已启用」。

### 独立验收标准

- 单元与契约测试：
  - Runner 队列测试：文件权限 `0700`、禁止符号链接、`expected_deployment` / `expected_runner_id` 409、并发冲突 409、`requires_inspection` 阻断与恢复；
  - Runner 逻辑测试（注入假 `ContainerRuntimePort` 与 mock API）：覆盖 `deploy_inference_container`、`start_inference_container`、`stop_inference_container`、`retire_inference_container` 与 `onboard_trainer_container` 正常与失败回滚路径；
  - 安全负向测试：拒绝非 `@sha256:` 镜像、拒绝未命中 `--allowed-image-hosts` 的镜像、拒绝 `--network=host`、拒绝 `project_admin` 提交非 `start` 任务或越权查看他人部署细节。
- 实机端到端验收（一次性隔离环境 + 本地 Docker）：
  - 在 `agent-browser` 中以 `super_admin` 从 `/plugins` 前端部署 1 个推理容器并审批资产完成激活，并接入 1 个训练器容器跑通自动 `describe -> register -> qualify`；
  - 停用上述推理容器与训练器后，切换 `project_admin` 账号在 `/plugins` 前端分别点击「启动」，验证实例恢复为 `active` / `enabled` 且在模型市场/训练队列可用，同时验证 `project_admin` 页面与网络响应零敏感字段泄露。

---

## 文档与发布收口清单

每个切片完成后同步更新相关持久文档（不在渲染文档中写入版本号来源前缀）：

- 本仓 `CHANGELOG.md`（`Unreleased` 记录插件市场断点修复、系统高级设置插件白名单、`project_admin` 启动权与前端受控部署能力）。
- 本仓 `.env.example` 与 `DEV.md`（补充 `PLUGIN_CATALOG_SOURCE_HOST_ALLOWLIST`、`PLUGIN_DEPLOY_OPERATIONS_DIR` 及 `plugin-deployer-runner.py` 本地启动命令）。
- 独立文档仓 `YOAO-Labs/YOAO-Docs`：
  - `user-guide/`：更新超管插件部署/治理指南、项目管理员插件启动指南与系统高级设置出网白名单指南；
  - `api/`：同步新增 `/api/v1/settings/plugins`、`/api/v1/plugins/instances` 及 `/api/v1/admin/plugin-deployments` 契约说明；
  - `ops/`：补充宿主机 `plugin-deployer-runner.py` 部署与故障恢复手册。
- 全部切片完成后在本文件末尾补齐 `## Outcome` 并按 [plan conventions](../README.md) 归档。

## Outcome

4 个切片及实施过程中确认的前端交互收敛（统一开关 + 目录添加合并 + 详情页内真实部署）已全部落地并通过自动化契约与测试验收：

- **Slice 1（断点修复与插件级高级设置）**：修复直连推理注册重复激活 409、补齐高级元数据与受控回流/评估授权、删除孤立 `DirectInferencePluginModal.tsx`；实现结构化训练器登记与与后端字节一致的 `canonicalJsonSha256` 真实资格核验报告提交；补齐通知渠道 `PATCH` 密钥轮换与推理容器权重清单明细勾选审批；修正官方插件目录 CLI 命令示例。
- **Slice 2（系统高级设置与出网白名单）**：新增前向 Alembic 迁移 `0553_plugin_egress_allowlist_settings.py`（`bo0553`）扩展 `yoao_settings_v1`，纳管 7 项插件出网白名单（含新增 `PLUGIN_CATALOG_SOURCE_HOST_ALLOWLIST`），实现 `GET/PUT/DELETE /api/v1/settings/plugins` 及 `/settings?section=system#plugin-egress-allowlists` 配置与就绪态面板。
- **Slice 3（`project_admin` 启动权与脱敏运行态视图）**：提取 `activate_direct_inference_installation` 共享激活逻辑，新增 `GET /api/v1/plugins/instances` 与 `POST /api/v1/plugins/instances/{extension_point}/{instance_id}/start` 及前端「已部署实例」视图；严格剥离内网地址、令牌、容器 ID 与宿主机路径，保持停用/退役/安全配置由 `super_admin` 独占。
- **Slice 4（受控宿主机 `plugin-deployer` Runner 与容器部署闭环）**：落地 `0700` 无符号链接私有文件队列 `plugin_deploy_operations.py`、`/api/v1/admin/plugin-deployments/*` 接口、受控宿主机执行器 `scripts/ops/plugin-deployer-runner.py`（零 Docker Socket 挂载、禁止 `--network=host`、强制 `@sha256:` 镜像源白名单）及前端容器部署与任务进度实时追踪。
- **交互边界收敛与弹窗拆分**：合并顶栏「从 URL 安装」「注册平台插件」「部署容器插件」为单一「添加插件到目录」入口（支持 URL 导入与手动清单录入，只加入目录不直接启动服务）；为每个插件（目录卡片、「我的已启用」、「已部署实例」、「平台实例治理」及详情页）增加独立开启/关闭 `Switch` 开关，并将真实部署、容器拉起与端点接入全部收敛至具体插件详情的「部署与启动」页签；同时将旧通用注册弹窗与容器部署弹窗拆分为按插件类型定制的 6 个专用弹窗加独立任务进度弹窗（`DirectInferenceConnectModal`、`TrainerRegisterModal`、`FormatAdapterConnectModal`、`NotificationChannelConnectModal`、`InferenceContainerDeployModal`、`TrainerContainerOnboardModal`、`PluginDeployJobProgressModal`），移除冗余的通用类型切换器。
- **契约与验证**：已同步 `apps/api/openapi.snapshot.json`、`packages/python-sdk/api-coverage.toml`、`packages/python-sdk/src/yoao/_operation_catalog.generated.json` 与前端生成类型；后端 pytest（20/20）、Python SDK OpenAPI 契约测试（15/15）、前端 `lint:css-tokens`、`tsc --noEmit` 及 Vitest（16/16）全绿，并完成 `agent-browser` 实机逐弹窗与多角色验收。独立文档仓 `YOAO-Labs/YOAO-Docs` 需在对应仓库另行同步。
