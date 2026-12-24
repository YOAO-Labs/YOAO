# 通知渠道插件安装优化、个人免部署通道与钉钉/微信插件实施计划

> Status: done (archived; P2 通知容器托管部署与 P3 `PERSONAL_NOTIFICATION_EGRESS_HOST_ALLOWLIST` 已由 [1797924354](../1797924354_plugin-simplification-and-marketplace-unification.md) W1b / W2-D 删除替代，剩余真实供应商投递实测归口 W1b)
> Release milestone: Not yet determined
> Scope note: 本计划跨越主仓（`apps/api`、`apps/web`、`scripts/ops`、`packages/python-sdk`）与官方插件仓（`YOAO-Labs/YOAO-Plugins`），按 4 个可独立验收的阶段推进，先止痛交互与白名单缺口，再落地组织级一键托管部署与个人免部署通道，最后补齐官方钉钉与企业微信/微信通知插件。

## 1. 背景与现状诊断

当前通知渠道扩展点基于 [ADR-0187](../../../docs/adr/archive/0187-notification-channel-extension-point.md) 的「平台网关 + 个人绑定」双层模型设计：主 API 保持零第三方 IM 代码与零企业应用密钥，仅通过 `yoao-notification-channel/v1` 向独立插件进程投递脱敏事件信封。该安全隔离方向正确，但在当前落地形态下存在四处明显摩擦：

1. **概念与角色视图错位**：`officialPluginCatalog.ts` 将 `yoao-feishu-dm` 标为 `scopeTier: "personal"`，`PluginDetailView.tsx` 顶部向所有角色展示「作用域：个人账号隔离生效」，但页签仍以「部署与启动」「平台未部署」「需超管审批指纹」为主导，导致普通成员误以为个人通知插件也要自己部署。
2. **组织级通知插件缺少一键托管部署**：`plugin_deploy_operations.py` 与 `scripts/ops/plugin-deployer-runner.py` 仅支持重型 GPU 推理与训练器容器部署；128 MB 的轻量通知插件反而在前端只有裸 HTTP 直连表单（`NotificationChannelConnectModal.tsx`）。超级管理员必须手工构建并运行容器、手工生成 32 位随机 Bearer Token、手动放行出网白名单并核对 `NOTIFICATION_CHANNEL_ENCRYPTION_KEY`，运维成本高于推理插件。
3. **后台投递 Worker 未读取数据库出网白名单（现网缺口）**：`apps/api/app/api/v1/notification_channels.py` 在 `/setup` 与 `/verify-address` 中通过 `get_notification_channel_allowlists(db)` 读取高级设置中的数据库覆写白名单，但 `apps/api/app/services/notification_channel_delivery.py` 的 `run_notification_channel_deliveries` 调用 `build_channel_http_client()` 时未传入数据库白名单，只消费静态环境变量。这会导致管理员在界面放行内网地址后测试通过、但 Celery 实际投递持续返回 `endpoint_host_denied`。
4. **缺少真正的「个人免部署」通道形态且绑定后默认全关**：
   - 对于飞书/钉钉/企微群机器人 Webhook、WxPusher、Server酱、Bark、Slack Webhook 等本就属于个人凭据的通知方式，用户无需企业应用也不应运维独立容器。
   - 现有 `external_channel_default_enabled` 为 `false`，成员绑定地址后不会收到任何消息，还需手动跳转「设置 > 通知偏好」逐项勾选事件。

## 2. 目标与非目标

### 目标

1. **理顺双层心智与角色体验（P1）**：明确区分「组织托管 · 个人订阅」与「个人免部署」两类通知通道；为普通成员提供单页闭环的「绑定地址 → 发送测试 → 一键开启推荐事件」，并修复 Celery 投递 Worker 忽略数据库出网白名单的缺口。
2. **组织级通知插件填表一键部署（P2）**：扩展 `yoao-extension-manifest/v1` 可选 `config_schema` 与 `plugin-deployer-runner.py`，使超级管理员仅需在网页填写企业应用凭据（如 `App ID` / `App Secret`），自动完成镜像拉取、空闲端口分配、高熵共享令牌生成、`*_FILE` 只读密钥挂载、容器启停与 `/setup` 登记。
3. **补齐真正的纯个人免部署通道（P3）**：在 `yoao_notifications_v1` 既有 Owner 边界内新增 `builtin_personal` 投递模式，零容器、零外部服务支持主流个人 Webhook 与推送通道，并完整沿用既有的脱敏白名单、投递前四项可见性复核、`host_guard` IP 固定防 SSRF 与独立 Fernet 加密。
4. **新增官方钉钉与微信通知插件（P4）**：在 `YOAO-Plugins` 新增零依赖 Node.js 官方 `dingtalk-dm`（钉钉企业应用单聊私信）与 `wecom-dm`（企业微信应用私信，开启企业微信「微信插件」可合规直达个人微信），发布多架构官方预构建镜像，并与 P3 的钉钉机器人、企微机器人、WxPusher / Server酱 个人通道形成完整覆盖。

### 非目标与合规硬边界

- **严禁接入非官方个人微信逆向协议**（如基于桌面端/网页端 Hook 的 Wechaty、Pad 协议等），避免账号封禁、会话劫持与数据泄露风险。纯个人微信接收统一通过两条合规路径覆盖：企业微信应用私信（关联个人微信插件接收）或个人授权推送服务（WxPusher / Server酱）。
- **不破坏 ADR-0186 / ADR-0187 核心安全边界**：
  - 组织级插件（`direct` / `managed`）的企业应用密钥继续与主 API 数据库物理隔离，只以宿主机只读文件挂载给独立非 root 容器。
  - 外部通知信封继续严格执行 `project_external_envelope_data` 白名单脱敏，严禁透传评论正文、驳回自由文本、导出原始下载链接或用户邮箱。
  - `channel_host_guard.py` 继续硬拦截回环（`127.0.0.1` / `::1`）、链路本地（`169.254.169.254`）、多播与保留网段，禁用 HTTP 重定向与环境代理。
- **不引入新的独立事件表或第二套偏好契约**：P3 个人通道继续复用 `yoao_notifications_v1.notification_channels`、`user_notification_channel_bindings`、`notification_channel_deliveries` 与 `yoao-notification-preferences/v2`。

## 3. 总体架构与通道分层模型

```mermaid
flowchart LR
    Event["业务事务事件 / 终态作业"] --> Outbox["yoao_notifications_v1 持久 Outbox"]
    Outbox --> Worker["NotificationChannelDeliveryWorker<br/>(四项可见性复核 + 脱敏白名单 + 限流租约)"]

    Worker -->|"mode = direct / managed"| HttpPlugin["独立通知插件服务 (128MB 非 root 容器)<br/>yoao-notification-channel/v1"]
    HttpPlugin --> OrgIM["企业 IM OpenAPI<br/>飞书私信 / 钉钉私信 / 企业微信(直达个人微信)"]

    Worker -->|"mode = builtin_personal"| PersonalDriver["内置个人免部署投递驱动<br/>(IP 固定 + 域名白名单 + 个人密文解密)"]
    PersonalDriver --> PersonalIM["个人 Webhook / 推送端点<br/>飞书群机器人 / 钉钉机器人 / 企微机器人<br/>WxPusher / Server酱 / Bark / Slack / 自定义 HTTPS"]
```

### 生态能力矩阵

| 生态                | 组织级私信插件（P2 一键托管，独立容器）                           | 个人免部署通道（P3 零容器，填个人凭据即用）                                                               | 适用人群                              |
| ------------------- | ----------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------- | ------------------------------------- |
| **飞书**            | `yoao-feishu-dm`（已有，补 `config_schema` 与 GHCR 镜像）         | `personal_feishu_webhook`（飞书自定义机器人 Webhook + 可选 HMAC 加签）                                    | 企业组织私信 / 个人或项目群自建机器人 |
| **钉钉**            | `yoao-dingtalk-dm`（新增，企业内部应用单聊私信）                  | `personal_dingtalk_webhook`（钉钉自定义机器人 Webhook + 可选 HMAC 加签）                                  | 企业组织单聊 / 个人或项目群机器人     |
| **微信 / 企业微信** | `yoao-wecom-dm`（新增，企业微信应用私信，经微信插件直达个人微信） | `personal_wecom_webhook`（企微群机器人）+ `personal_wxpusher` / `personal_serverchan`（个人微信合规推送） | 企业微信组织成员 / 无企微的个人开发者 |
| **其他通用**        | 任意第三方 `yoao-notification-channel/v1` 服务                    | `personal_bark`、`personal_slack_webhook`、`personal_generic_webhook`（需域名白名单）                     | iOS 推送 / 海外团队 / 自建接收端      |

## 4. 分阶段实施细节与验收标准

### 阶段 P1：角色视图重塑、单页订阅闭环与投递白名单修复

#### 4.1 后端改动

- **修复投递 Worker 数据库出网白名单读取**：
  - 文件：[notification_channel_delivery.py](../../../apps/api/app/services/notification_channel_delivery.py)
  - 改动：`run_notification_channel_deliveries` 在构建 `NotificationChannelHttpClient` 前，通过 `session_factory` 异步读取 `get_notification_channel_allowlists(db)`，将数据库覆写白名单传入 `build_channel_http_client(host_allowlist=..., allow_insecure_http_hosts=...)`；保持对独立只读投递 DSN（`NOTIFICATION_CHANNEL_DELIVERY_DATABASE_URL`）的兼容（设置读取走主 `session_factory`，投递领取仍走隔离 DSN）。
- **单接口补齐用户渠道订阅摘要**：
  - 文件：[notification_channels.py](../../../apps/api/app/api/v1/notification_channels.py)、[channel_store_postgres.py](../../../apps/api/app/modules/notifications/channel_store_postgres.py)
  - 改动：`GET /api/v1/notification-channels` 补充每个渠道当前用户已开启的外发事件数量 `enabled_event_count` 与可外发事件总数 `total_event_count`（前端 `UserNotificationChannelRecord` 已预留这两个字段但目前写死 `0`，见 `PluginMarketPage.tsx`），让插件卡片和详情页能准确提示「已绑定但尚未开启任何事件」。
- **渠道接入前只读就绪态**：
  - 复用既有 `GET /api/v1/settings/plugins`（已返回 `notification_channel_encryption_key_configured` 与通知渠道两项白名单），前端在超管打开接入或部署面板时消费，不再新增冗余接口。

#### 4.2 前端改动

- **作用域与详情页签角色分流**：
  - 文件：[pluginMarketTypes.ts](../../../apps/web/src/pages/PluginMarket/pluginMarketTypes.ts)、[PluginDetailView.tsx](../../../apps/web/src/pages/PluginMarket/PluginDetailView.tsx)、[PluginMarketPage.tsx](../../../apps/web/src/pages/PluginMarket/PluginMarketPage.tsx)
  - 改动：
    - `PluginDetailTab` 新增 `"subscribe"`（URL 参数 `?pTab=subscribe`，保留对旧 `?pTab=setup` 的向后兼容）。
    - 通知渠道的顶部作用域元数据改为明确区分：`组织开通 · 个人订阅`（`direct`/`managed`）与 `个人免部署 · 即填即用`（`builtin_personal`）。
    - **非超管角色**访问通知渠道详情页时，不显示「部署与启动」页签，替换为「**我的接收与订阅**」页签：
      - 渠道未开通时：展示清晰的等待状态说明（告知该渠道需管理员配置组织应用后全员可用），无容器/指纹/白名单等运维术语。
      - 渠道已启用时：直接内嵌个人地址绑定表单、测试验证按钮与常用事件订阅区块。
    - **超管角色**访问通知渠道详情页时，同时可见「**我的接收与订阅**」（渠道启用后可用）与「**部署与接入**」两个清晰标签页，互不混淆。
- **「绑定 → 测试 → 一键订阅推荐事件」单页闭环**：
  - 文件：[PluginMarketModals.tsx](../../../apps/web/src/pages/PluginMarket/PluginMarketModals.tsx)（拆出可复用的 `NotificationChannelSubscriptionPanel` 同时服务详情页与弹窗）
  - 改动：
    - 首次保存绑定时，默认提供勾选框「同时为我开启常用提醒（任务被退回、批次被驳回、评论 `@` 提及、导出完成与失败，共 6 项）」，勾选后并行调用 `PUT /api/v1/notification-preferences` 写入 `external_channels`。
    - 已绑定但 `enabled_event_count === 0` 时，展示醒目提示条与「一键开启常用提醒」按钮，并提供直达「设置 > 通知偏好」自定义全部 23 项事件的链接。
- **超管直连接入前置检查与一键放行主机**：
  - 文件：[NotificationChannelConnectModal.tsx](../../../apps/web/src/pages/PluginMarket/NotificationChannelConnectModal.tsx)
  - 改动：打开弹窗时检查 `notification_channel_encryption_key_configured`，未配置则顶部提示设置环境变量指引；当用户输入私网 URL（或 `http://`）且主机未在当前白名单时，提供行内「放行此主机至通知白名单」按钮直接调用 `PUT /api/v1/settings/plugins`。

#### 4.3 P1 验收标准

- 后端测试：在仅通过数据库 `yoao_settings_v1` 放行私网主机（不设环境变量）的条件下，`run_notification_channel_deliveries` 能成功投递外发事件；`GET /api/v1/notification-channels` 返回准确的 `enabled_event_count` 与 `total_event_count`。
- 前端测试：普通成员打开 `yoao-feishu-dm` 不再看到「部署与启动」；绑定后一键开启 6 项推荐事件并可发送测试验证；超管未配置加密密钥时得到明确阻断提示。
- 实机浏览器验证：分别用 `anno`（普通成员）与 `admin`（超管）登录验证详情页、绑定与偏好联动，通过设计门禁与零控制台报错。

---

### 阶段 P2：组织级通知渠道「填表一键托管部署」与官方镜像发布

#### 4.4 清单契约扩展（`yoao-extension-manifest/v1`）

- 文件：[channel_contract.py](../../../apps/api/app/modules/notifications/channel_contract.py)
- 在 `NotificationChannelExtensionBlock` 新增可选字段 `config_schema: dict[str, Any] | None = None`：
  - 沿用抗 ReDoS 封闭 Schema 子集（`type: "object"`、`additionalProperties: false`、最多 16 个属性、总序列化体积 `<= 8 KiB`）。
  - 每个配置项仅允许白名单字段：`type`（`string`/`integer`/`boolean`）、`title`、`description`、`env`（`^[A-Z][A-Z0-9_]{1,63}$`）、`file_env`（可选，须以 `_FILE` 结尾）、`secret`（`bool`，默认 `false`）、`default`、`default_from_host`（仅允许 `"public_base_url"`）、`minLength`/`maxLength`/`minimum`/`maximum`/`enum`。
  - 强禁注入环境变量名：`PATH`、`HOME`、`LD_PRELOAD`、`LD_LIBRARY_PATH`、`NODE_OPTIONS`、`HTTP_PROXY`、`HTTPS_PROXY`、`NO_PROXY`、`YOAO_CHANNEL_*`。
  - 所有 `secret: true` 字段在支持 `file_env` 时强制走只读密钥文件注入，不以明文 `-e` 写入容器环境变量。

#### 4.5 宿主机部署器与 API 扩展

- 文件：
  - [plugin_deploy_operations.py](../../../apps/api/app/services/plugin_deploy_operations.py)
  - [admin_plugin_deployments.py](../../../apps/api/app/api/v1/admin_plugin_deployments.py)
  - [plugin-deployer-runner.py](../../../scripts/ops/plugin-deployer-runner.py)
  - [plugin_image_recipes.py](../../../scripts/ops/plugin_image_recipes.py)
- **新增部署动作**：
  - `deploy_notification_channel_container`
  - `start_notification_channel_container`
  - `stop_notification_channel_container`
  - `retire_notification_channel_container`
- **新增超管端点**：
  - `POST /api/v1/admin/plugin-deployments/notification-channels`（提交托管通知容器部署任务，入参含目标节点 `deployment`、固定 `@sha256` 镜像 `image`、`host_port`、`display_name`、`rate_limit_per_minute`、`config_values`、`secret_values`、`source_tier`、`auto_allowlist_host`）。
  - `POST /api/v1/admin/plugin-deployments/notification-channels/{channel_id}/{start,stop,retire}`。
- **密钥零明文留痕流水线（核心安全设计）**：
  1. API 在提交任务前按镜像清单 `config_schema` 严格校验 `config_values` 与 `secret_values`。
  2. `secret_values` 使用 `NOTIFICATION_CHANNEL_ENCRYPTION_KEY`（或部署器共享传输加密密钥）加密为 `encrypted_secrets` 存入任务请求；`request_summary`、`events`、`logs` 与任何 API 响应中仅保留已配置的字段名清单（`configured_secret_keys`），**永不出现明文或脱敏前后缀以外的值**。
  3. `plugin-deployer-runner.py` 认领任务后：
     - 校验镜像 `io.yoao.plugin.manifest` 与 `@sha256:` 摘要匹配；
     - 在节点允许端口池中分配或核验空闲端口，生成 48 字节高熵随机 `YOAO_CHANNEL_AUTH_TOKEN`；
     - 在宿主机 `0700` 状态目录 `state/notification-channels/<channel_id>/secrets/` 下以 `0400` 权限原子写入 `YOAO_CHANNEL_AUTH_TOKEN` 及各 `secret: true` 凭据文件；
     - 立即通知服务端擦除任务队列中的 `encrypted_secrets` 载荷；
     - 以最小权限参数启动容器：`--read-only --cap-drop ALL --security-opt no-new-privileges --memory <manifest.resource.memory_mb>m --user 1000:1000 --network <docker_network>`，挂载只读 `/run/secrets/<name>:ro`，通过 `*_FILE` 注入密钥，通过 `YOAO_CHANNEL_HOST=0.0.0.0` + `YOAO_CHANNEL_PORT=<port>` 监听；
     - 探测 `/health` 与 `/setup` 一致；如 `auto_allowlist_host=true` 且容器端点位于节点私网（非回环），调用主 API 放行该节点主机；
     - 调用 `POST /api/v1/admin/notification-channels`（`mode="managed"`）完成平台注册与激活；失败时自动清理容器、删除临时密钥文件并释放端口（复用既有推理容器失败自清理机制）。
  4. 退役（`retire_notification_channel_container`）时停止并删除容器、彻底删除宿主机 `secrets/` 目录，并触发平台渠道退役（数据库同步将 `auth_token_ciphertext` 置 `NULL`）。

#### 4.6 官方预构建镜像与前端一键部署界面

- **`YOAO-Plugins` 镜像发布**：
  - 新增 `.github/workflows/publish-notification-images.yml`（tag / manual 触发）：构建 `feishu-dm`、`dingtalk-dm`、`wecom-dm` 多架构镜像至 `ghcr.io/yoao-labs/plugin-<slug>`，在 `Dockerfile` / `docker buildx` 阶段注入完整 `LABEL io.yoao.plugin.manifest=...` 并输出不可变 `@sha256` 摘要。
  - 更新 `feishu-dm/manifest.json` 补齐 `config_schema`（`FEISHU_APP_ID`、`FEISHU_APP_SECRET` [secret, `FEISHU_APP_SECRET_FILE`]、`YOAO_PUBLIC_BASE_URL` [`default_from_host: "public_base_url"`]）。
- **前端托管部署弹窗**：
  - 新增 `apps/web/src/pages/PluginMarket/NotificationChannelDeployModal.tsx`：
    - 选择在线部署节点与镜像（支持一键选择节点已有/官方仓库 `@sha256` 镜像，或通过既有 `PluginImageBuildModal` 现场构建）；
    - 按 `config_schema` 动态渲染普通字段与密码字段（不走 `localStorage` 草稿持久化任何 `secret: true` 值！）；
    - 提交后复用 `PluginDeployJobProgressModal` 展示阶段进度与实时流式日志，成功后自动切回插件详情页显示「平台已启用」与个人绑定入口。

#### 4.7 P2 验收标准

- 契约测试：`config_schema` 拒绝正则、shell 注入、保留环境变量名与超长定义；任务快照与日志审计零密钥明文泄漏。
- 端到端测试：Mock Docker / 实机 Docker 节点执行 `deploy_notification_channel_container`（含失败回滚清理）、`stop`、`start`、`retire`，确认容器以非 root 只读模式运行、无明文密钥出现在 `docker inspect` `Env` 中，且主平台自动完成注册并可发测试消息。

---

### 阶段 P3：纯个人免部署通知通道（`mode = 'builtin_personal'`）

#### 4.8 数据模型与前向迁移（`0558_personal_builtin_notification_channels.py`）

- 严格延续 `0557_cleanup_retired_plugin_pools_and_enable_active.py` 为前向单一迁移，并同步更新 [0541_private_routines.txt](../../../apps/api/alembic/sql/0541_private_routines.txt) 私有例程清单与授权脚本：
  1. **`yoao_notifications_v1.notification_channels` 扩展**：
     - `mode` 约束升级为 `CHECK (mode IN ('direct', 'managed', 'builtin_personal'))`。
     - 新增 `builtin_driver text`（仅 `mode = 'builtin_personal'` 时非空，受封闭枚举约束：`feishu_webhook`、`dingtalk_webhook`、`wecom_webhook`、`wxpusher`、`serverchan`、`bark`、`slack_webhook`、`generic_webhook`）。
     - 凭据列约束升级为：
       - `mode = 'builtin_personal'`：`auth_token_ciphertext IS NULL` 且 `endpoint_url = ''`；
       - `mode IN ('direct', 'managed')`：维持既有约束（`retired` 时 `auth_token_ciphertext IS NULL`，非 `retired` 时非空）。
     - 迁移幂等写入上述内置个人免部署渠道记录（`source_tier = 'official'`、`mode = 'builtin_personal'`，初始状态见第 6 节开放决策）。
  2. **`yoao_notifications_v1.user_notification_channel_bindings` 扩展**：
     - 新增 `secret_ciphertext text`（使用独立 `NOTIFICATION_CHANNEL_ENCRYPTION_KEY` Fernet 加密存储个人敏感凭据 JSON，如 `{"webhook_url": "...", "signing_secret": "..."}` 或 `{"send_key": "..."}`，明文 JSON 上限 `2048` 字节）。
     - 新增 `secret_hint text`（仅存不可还原摘要/尾号提示，如 `https://open.feishu.cn/.../hook/****8f2a`，用于前端展示「已保存，留空保持不变」）。
     - 解绑（`delete_user_channel_binding`）整行删除，立即可逆清除 `secret_ciphertext` 与个人地址。
  3. **Owner SQL 函数升级**：
     - `upsert_user_channel_binding` 支持可选 `secret_ciphertext` / `secret_hint`（修改非密钥字段时若未传新密钥可保留既有密文，传空或更换 URL 时强制覆盖校验）。
     - `list_user_bindings` 仅返回 `has_secret: boolean` 与 `secret_hint`，**绝不向普通接口返回 `secret_ciphertext` 或明文**。
     - `claim_channel_deliveries` 与专用 `open_user_binding_secret(user_id, channel_id)`（仅服务 `/verify-address`）返回 `mode`、`builtin_driver` 与 `binding_secret_ciphertext`，供隔离投递角色解密发送。
  4. **新增系统出网白名单键**：
     - 在 `plugin_egress_settings.py` 与 `system_settings_service.py` 新增 `personal_notification_egress_host_allowlist`（环境变量 `PERSONAL_NOTIFICATION_EGRESS_HOST_ALLOWLIST`，默认空），专门控制允许用户自填域名的 `bark`（自建服务端）与 `generic_webhook`；而固定官方域名的驱动（飞书/钉钉/企微/WxPusher/Server酱/Slack）直接锁定驱动级官方域名，无需额外配置私网白名单，且**全部 `builtin_personal` 驱动一律强制公开 HTTPS，永不放行私网或回环地址**。

#### 4.9 内置个人免部署驱动层

- 新增目录 `apps/api/app/modules/notifications/personal_drivers/`：
  - `registry.py`：定义封闭驱动规格 `PersonalChannelDriverSpec`（`driver_id`、`channel_id`、`display_name`、`allowed_public_hosts`、`uses_custom_host_allowlist`、`address_schema`、`secret_schema`、渲染与发送函数）。
  - `transport.py`：复用 `channel_host_guard.build_pinned_network_backend` 与 `resolve_pinned_channel_ips`，但强制 `host_allowlist=()`（禁用全部 RFC1918 私网）且强制 `https://`、禁重定向、禁代理、`3s` 连接 / `10s` 读超时、`4 KiB` 响应上限。
  - 各驱动实现（零第三方依赖，共享结构化脱敏文案构造器 `formatter.py`）：
    - `feishu_webhook.py`：验证 URL 必须匹配 `https://open.feishu.cn/open-apis/bot/v2/hook/<id>`；支持可选签名密钥 HMAC-SHA256；发送 `interactive` 卡片并解析 `code == 0` / 限流错误码。
    - `dingtalk_webhook.py`：验证 URL 必须匹配 `https://oapi.dingtalk.com/robot/send` 且含 `access_token`；支持可选加签 `secret`（`timestamp` + `HMAC-SHA256` Base64 URL 编码）；发送 `markdown` / `actionCard` 并解析 `errcode`。
    - `wecom_webhook.py`：验证 URL 必须匹配 `https://qyapi.weixin.qq.com/cgi-bin/webhook/send` 且含 `key`；发送 `markdown` 消息并解析 `errcode`。
    - `wechat_push.py`：支持 `wxpusher`（`https://wxpusher.zjiecode.com/api/send/message`，`app_token` [secret] + `uid`）与 `serverchan`（`https://sctapi.ftqq.com/<sendkey>.send`，`send_key` [secret]）。
    - `bark.py`、`slack_webhook.py`、`generic_webhook.py`：其中 `generic_webhook` 直接发送与 ADR-0025 一致的 5 字段脱敏 JSON 信封并附带 `X-YOAO-Delivery-Id` 与可选 `X-YOAO-Signature-256`（HMAC-SHA256）。
- **个人级限流隔离**：
  - 在 `NotificationChannelDeliveryWorker` 或 Redis 增加每 `(user_id, channel_id)` 发送限速，避免单个用户的高频事件挤占同一内置通道下其他用户的配额。
- **前端体验**：
  - 个人免部署通道在插件市场归入「通知渠道」分类，徽章标明「**个人免部署**」。
  - 任意登录成员进入详情页的「我的接收与订阅」页签即可直接粘贴自己的 Webhook URL / SendKey / 加签密钥（密码输入框，保存后仅展示脱敏尾号），点击「发送测试验证」并勾选常用通知事件，全程零部署、无需管理员介入每个人的配置（管理员仅需在平台侧决定开启哪些内置个人通道及自定义域名白名单）。

#### 4.10 P3 验收标准

- 数据库迁移测试：`0558` 从空库和旧版快照升级均可无错通过，且 `0541_private_routines.txt` 与隔离角色 `yoao_notification_channel_delivery_client` 权限校验通过。
- 安全测试：个人 Webhook 提交私网 IP（`10.0.0.1`、`127.0.0.1`、`169.254.169.254`）、非官方域名的伪造飞书/钉钉 URL、302 重定向到内网、超长响应体全部被拒绝；`GET /api/v1/notification-channels` 绝不回传个人明文 Webhook URL 或签名密钥；解绑后密文行从数据库物理删除。
- 投递测试：使用本地 Mock HTTP Transport 验证全部驱动的 `verify-address` 与 Worker 异步投递（含飞书/钉钉 HMAC 加签校验、重试退避、`permanent` 错误停试与四项可见性复核）。

---

### 阶段 P4：新增官方钉钉与企业微信（微信）通知插件

#### 4.11 官方钉钉私信插件（`YOAO-Plugins/plugins/notification-channel/dingtalk-dm`）

- 目录结构对齐 `feishu-dm`：
  - `manifest.json`（含 `channel_id: "dingtalk_dm"`、`allowed_egress_hosts: ["api.dingtalk.com", "oapi.dingtalk.com"]`、`address_schema: { user_id }`、`config_schema: { DINGTALK_CLIENT_ID, DINGTALK_CLIENT_SECRET, DINGTALK_ROBOT_CODE, YOAO_PUBLIC_BASE_URL }`）
  - `Dockerfile`（`node:22-alpine`，非 root `1000:1000`，只读兼容，`memory_mb: 128`）
  - `src/{config.mjs, dingtalk_client.mjs, cards.mjs, server.mjs}`：
    - 支持 `*_FILE` 与直传环境变量（二选一冲突校验）；
    - `POST https://api.dingtalk.com/v1.0/oauth2/accessToken` 内存单飞缓存 `accessToken`；
    - `POST https://api.dingtalk.com/v1.0/robot/oToMessages/batchSend` 发送脱敏 `sampleMarkdown` / `sampleActionCard` 单聊卡片（含跳转深链）；
    - 完整实现 `/health`、`/setup`、`/deliver`（`delivery_id` 幂等缓存与负载冲突 `409` 检测）、`/verify-address` 与优雅停机；
    - 错误码映射：无效 `userId` / 机器人未发布 → `permanent`；频控 / 5xx / 超时 → `retryable`；凭据失效 → 自动刷新令牌单次重试，连续失败返回 `retryable`（不误判用户地址永久失效）。
  - `test/plugin.test.mjs`：覆盖配置校验、Token 单飞缓存与刷新、单聊投递、幂等重放、错误码三态映射、`verify-address`、畸形输入与优雅停机。
  - `icon.svg` / `icon.png` + 严格 1-to-1 双语 `README.md` / `README.zh-CN.md` / `INSTALL.md` / `INSTALL.zh-CN.md`。

#### 4.12 官方企业微信 / 微信插件（`YOAO-Plugins/plugins/notification-channel/wecom-dm`）

- 目录结构对齐 `feishu-dm`：
  - `manifest.json`（含 `channel_id: "wecom_dm"`、`allowed_egress_hosts: ["qyapi.weixin.qq.com"]`、`address_schema: { userid }`、`config_schema: { WECOM_CORP_ID, WECOM_AGENT_ID, WECOM_CORP_SECRET, YOAO_PUBLIC_BASE_URL }`）
  - `Dockerfile`（`node:22-alpine`，非 root `1000:1000`，只读兼容，`memory_mb: 128`）
  - `src/{config.mjs, wecom_client.mjs, cards.mjs, server.mjs}`：
    - `GET https://qyapi.weixin.qq.com/cgi-bin/gettoken` 内存单飞缓存 `access_token`（处理 `40014` / `42001` 失效自动单次刷新）；
    - `POST https://qyapi.weixin.qq.com/cgi-bin/message/send` 发送脱敏 `textcard`（带任务/导出跳转链接，兼顾企业微信客户端与个人微信内「微信插件」卡片展示；同时开启 `enable_duplicate_check: 1` 配合内存 `delivery_id` 去重）；
    - 精确映射企微 `errcode`（如 `81013` 接收人全无效、`60111` UserID 不存在 → `permanent`；`45009` 接口频控 → `retryable`）；
    - 文档中明确说明如何在企业微信后台开启「微信插件」，使成员扫码关注后直接在个人微信接收通知。
  - `test/plugin.test.mjs`、`icon.svg` / `icon.png` 与严格 1-to-1 双语 `README` / `INSTALL`。

#### 4.13 跨仓与 CI 接入

- 更新 `YOAO-Plugins` 根 `README.md` / `README.zh-CN.md` 与 `.github/workflows/plugin-notification-channel.yml`（矩阵并行测试 `feishu-dm`、`dingtalk-dm`、`wecom-dm`）。
- 更新主仓 `apps/web/src/pages/PluginMarket/officialPluginCatalog.ts` 与 `apps/web/public/plugin-icons/` 收录钉钉、企业微信与个人免部署通道。
- 同步更新 `apps/api/openapi.snapshot.json`、前端生成类型、`packages/python-sdk` 操作目录与 `api-coverage.toml`。

## 5. 文档与 ADR 同步清单

- **ADR**：新增 `docs/adr/0217-notification-channel-managed-deploy-and-personal-channels.md`，记录 `config_schema` 密钥文件托管流水线、`builtin_personal` 个人免部署模式与合规微信路径决策，衔接既有 `ADR-0187`。
- **环境变量文档**：`.env.example` 与 `DEV.md` 补充 `PERSONAL_NOTIFICATION_EGRESS_HOST_ALLOWLIST` 及官方通知插件镜像说明。
- **产品文档（`YOAO-Labs/YOAO-Docs`）**：更新用户指南中的通知订阅与插件市场章节，补充组织托管 vs 个人免部署配置指南与飞书/钉钉/企业微信接入步骤。
- **变更日志**：每阶段落地后更新主仓 `CHANGELOG.md` Unreleased 区块。

## 6. 已确认决策

维护者已确认按全部推荐默认值执行：

1. **内置个人免部署通道的初始状态**：随迁移以 `disabled` 预置，超管在插件市场一键开启后全员即填即用（无需外部部署，仅需确认 `NOTIFICATION_CHANNEL_ENCRYPTION_KEY` 就绪）。
2. **纯个人微信推送范围**：同时覆盖企业微信应用私信（关联个人微信插件）+ 企微群机器人 + WxPusher + Server酱，严禁接入非官方个人微信逆向协议。
3. **P2 宿主机托管容器网络模式**：复用部署器 `--docker-network` 容器内网地址或节点非回环私网 IP，维持 `channel_host_guard` 对 `127.0.0.1` 的硬拦截。
4. **个人通知事件默认勾选策略**：前端绑定表单默认勾选「开启 6 项常用提醒」复选框，由用户点保存显式确认；后端继续保持默认关闭。

## 7. Current Status

- **P1（角色视图重塑、单页订阅闭环与投递白名单修复）**：已完成并验收。
- **P2（组织级通知渠道填表一键托管部署）**：已完成并验收。
- **P3（内置零部署个人通知通道 `builtin_personal`）**：已完成并验收。
- **P4（官方钉钉与企业微信/微信通知插件及镜像发布工作流）**：已在 `YOAO-Plugins` 完成并验收。

### 验证台账

| 验证项                                                   | 命令 / 环境                                                                                                                                                      | 结果                                                                      |
| -------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------- |
| 后端通知/部署/插件市场测试                               | `cd apps/api && uv run pytest tests/test_personal_notification_channels.py tests/test_plugins_marketplace.py tests/test_plugin_deployments.py -q`                | 54 passed                                                                 |
| 隔离 PostgreSQL 完整迁移 `0001 -> bo0558` 与系统设置测试 | 临时库 `yoao_wt_notif558_test`（完成后已销毁）执行 `alembic upgrade head` + `pytest tests/test_system_settings_expanded.py -q`                                   | `BO0558_AND_SETTINGS_OK`；5 passed                                        |
| 跨仓清单与 Schema 契约校验                               | 使用主仓 `ExtensionManifestV1` 与 `validate_address_schema` 校验 `YOAO-Plugins` 3 份 `manifest.json` 及 8 个个人通道 Schema                                      | 全部通过                                                                  |
| OpenAPI 导出、前端生成与 Python SDK 契约测试             | `pnpm openapi:export && pnpm codegen` + `packages/python-sdk/.venv/bin/python scripts/generate_operation_catalog.py && pytest tests/test_openapi_contract.py -v` | 15 passed                                                                 |
| 前端单测与静态门禁                                       | `pnpm --filter web exec vitest run src/pages/PluginMarket/PluginMarketPage.test.tsx` + `typecheck` + `lint:css-tokens` + `eslint`                                | 31 passed；`tsc --noEmit` 与 `check-tw-tokens` 0 错误                     |
| 官方插件仓测试与双语一致性                               | `YOAO-Plugins` `node --test`（`feishu-dm`、`dingtalk-dm`、`wecom-dm`）+ 7 组中英文 README/INSTALL 标题结构核对                                                   | 8 + 8 + 9 passed；7 组双语完全对称                                        |
| 实机浏览器设计门禁                                       | `agent-browser` 独立命名会话登录 `anno` / `admin` 巡检 `/plugins`、部署弹窗、个人免部署详情与 `/settings?section=system#plugin-egress-allowlists`                | 零控制台/页面错误；已修复截图发现的 `channel_id` 预填与「未开通」文案细节 |
| 仓库规范检查                                             | `check-adr.mjs`、`check-plans-freshness.mjs`、`check-doc-version-prefix.mjs`、`check-workflow-names.mjs --strict`、`pnpm lint:comments`、`git diff --check`      | 全部通过                                                                  |

## Outcome

四个阶段全部按确认决策落地，主仓与 `YOAO-Plugins` 变更保持未提交状态供维护者审阅：

- **角色视图与单页闭环（P1）**：`NotificationChannelDeliveryWorker` 投递前自动从数据库读取出网白名单；`GET /api/v1/notification-channels` 返回准确 `enabled_event_count` / `total_event_count`；非超管成员在详情页直接进入「我的接收与订阅」完成「绑定地址 → 发送测试 → 一键勾选 6 项常用提醒」；超管直连弹窗提供密钥就绪提示与一键放行主机。
- **组织托管容器一键部署（P2）**：`yoao-extension-manifest/v1` 新增抗 ReDoS `config_schema` 校验；`plugin_deploy_operations.py`、`admin_plugin_deployments.py` 与 `scripts/ops/plugin-deployer-runner.py` 支持 `deploy/start/stop/retire_notification_channel_container`，实现 `encrypted_secrets` 单次认领即擦除、宿主机 `0400` 只读密钥文件挂载、`--read-only --cap-drop ALL --user 1000:1000` 非 root 运行及失败自动清理；前端新增 `NotificationChannelDeployModal`。
- **个人免部署通知通道（P3）**：新增迁移 `bo0558` 扩展 `mode = 'builtin_personal'`、独立 Fernet 加密个人凭据列 `secret_ciphertext` 与 `secret_hint`、每 `(user_id, channel_id)` 投递节流及 8 个预置 `disabled` 官方个人通道；新增 `personal_drivers` 零依赖驱动包与 `PERSONAL_NOTIFICATION_EGRESS_HOST_ALLOWLIST` 公网域名白名单；所有个人通道强制公网 HTTPS + IP 固定防 SSRF。
- **官方钉钉与企业微信/微信插件（P4）**：`YOAO-Plugins` 新增零依赖 `dingtalk-dm` 与 `wecom-dm` 插件、更新 `feishu-dm`（补齐 `config_schema` 与非 root `Dockerfile`）、新增多架构 GHCR 发布工作流并同步主仓目录与 SVG 图标；新增 [ADR-0217](../../adr/0217-notification-channel-managed-deploy-and-personal-channels.md)、`.env.example`、`DEV.md` 与 `CHANGELOG.md`。
- **尚未执行的外部环境项**：原远端 GitHub Actions 通知镜像推送与 `bo0558` 迁移已随 `1797924354` W1b（通知退出插件部署体系）及 `0001_baseline.py` 迁移合并而作废；唯一仍有效的真实飞书/钉钉/企业微信/WxPusher/Server酱 线上凭据投递实测已归口 [1797924354](../1797924354_plugin-simplification-and-marketplace-unification.md) W1b Live 验收。
