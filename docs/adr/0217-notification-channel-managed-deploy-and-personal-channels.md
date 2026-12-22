# 0217 — 内置组织与个人通知出站集成（替代受管容器通知部署）

- **Status:** Superseded in part (组织通知受管容器部署与 `yoao-notification-channel/v1` 已移除；组织与个人通道均收归平台内置出站集成)
- **Date:** 2026-12-15（2026-12-22 修订）
- **Deciders:** YOAO core maintainers
- **Supersedes:** —（扩展 [ADR-0187 通知渠道扩展点](archive/0187-notification-channel-extension-point.md)）

## Context

在 ADR-0187 建立外部通知渠道插件体系并在初版 ADR-0217 增加受管容器部署后，实际运维表明组织级飞书、钉钉、企业微信通知本质上只是平台主动发起的出站 HTTPS 请求，不值得单独维护容器生命周期、入站端点、`YOAO_CHANNEL_AUTH_TOKEN`、镜像发布流水线与通知服务出站白名单。同时，个人自填公网 Webhook 也不应依赖管理员逐条手工维护域名白名单。

## Decision

### 1. 通知彻底退出插件容器部署体系，统一为两类平台内置出站集成

- **内置组织通道**（`mode = 'builtin_org'`）：内置飞书私信（`feishu_dm`）、钉钉企业通知（`dingtalk_dm`）与企业微信应用通知（`wecom_dm`）三种官方出站驱动，零容器、零入站端口。超级管理员在插件市场只填写供应商必需凭据（飞书 `App ID` + `App Secret`；钉钉 `AppKey` + `AppSecret` + `RobotCode`；企微 `CorpID` + `AgentId` + `Secret`），平台静态加密保存并按供应商协议换取访问令牌。成员在同页绑定个人 `open_id` / `user_id` / `userid`、试发验证并确认事件订阅。
- **内置个人免部署通道**（`mode = 'builtin_personal'`）：保留全部 8 种内置个人出站驱动（`feishu_webhook`、`dingtalk_webhook`、`wecom_webhook`、`wxpusher`、`serverchan`、`bark`、`slack_webhook`、`generic_webhook`），初始状态为 `disabled`，由超级管理员一键开启，不支持永久退役。
- 彻底移除 `yoao-notification-channel/v1` 协议、`managed` / `direct` 服务模式、`POST /api/v1/admin/notification-channels` 与 `/retire` 接口、`YOAO_CHANNEL_AUTH_TOKEN`、`deploy/start/stop/retire_notification_channel_container` 部署作业、通知服务两项出站白名单（`NOTIFICATION_CHANNEL_HOST_ALLOWLIST`、`NOTIFICATION_CHANNEL_ALLOW_INSECURE_HTTP_HOSTS`）、`NotificationChannelConnectModal`、`NotificationChannelDeployModal` 以及外部插件仓库中的通知容器镜像与构建流程。
- 存量升级（前向迁移 `bo0574`）结清旧 `direct/managed` 通道待发队列，保留既有成员绑定、事件订阅与历史投递记录；原有官方组织通道转为 `builtin_org` 并标记 `needs_reauth = true` 等待重新授权，不复用旧入站令牌、不重复投递；宿主机 Runner 提供 `reclaim_legacy_notification_containers()` 核实归属后回收平台所有的旧容器与密钥挂载。

### 2. 统一公网 HTTPS 出站安全边界与隔离契约

- 所有 `builtin_org` 与 `builtin_personal` 驱动共用公网 HTTPS 专用传输层，强制连接时 DNS 解析与 IP 绑定，永久阻断私网 RFC1918、回环、`100.64.0.0/10`、链路本地、云元数据 IP、非 443 端口、明文 HTTP、HTTP 重定向与环境代理。
- 官方固定域名驱动（飞书、钉钉、企微、WxPusher、Server酱、Slack）在驱动层锁定官方公网 API 域名；普通用户自填地址（`generic_webhook`、自建 `bark`）在所有部署中于保存、验证和实际投递三个阶段执行相同的公网 HTTPS 与公网 IP 校验，不再依赖人工域名白名单。
- 组织应用凭据存储在 `yoao_notifications_v1.notification_channels.config_ciphertext`，个人凭据存储在 `yoao_notifications_v1.user_notification_channel_bindings.secret_ciphertext`，彼此隔离且接口仅返回脱敏摘要；`claim_channel_deliveries` 对 `builtin_org` 执行按通道限流、对 `builtin_personal` 执行按 `(user_id, channel_id)` 限流，并在每次投递前复核通道启用、账号启用、订阅开启与目标可见性。

## Consequences

- **正面影响**：管理员配置组织通知零容器、零白名单、零入站密钥；普通用户自建公网 HTTPS Webhook 开箱即用；平台与外部插件仓库删去整套通知容器构建、部署与入站协议代码。
- **维护约束**：
  - 启用 `builtin_org` 或 `builtin_personal` 通道要求 API 与 Celery Worker 配置一致的通知凭据加密密钥（W2 将统一收口至主密钥派生）。
  - 调整 `yoao_notifications_v1` 数据库例程时，须同步维护 `infra/docker/m2b-runtime-grants.sql`、`infra/docker/module-data-grants.sql` 与 `infra/docker/notification-channel-delivery-grants.sql` 的最小权限授权。
