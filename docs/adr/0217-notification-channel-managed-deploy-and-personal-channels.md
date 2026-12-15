# 0217 — 通知渠道受管容器一键部署与内置个人免部署通道

- **Status:** Accepted
- **Date:** 2026-12-15
- **Deciders:** YOAO core maintainers
- **Supersedes:** —（扩展 [ADR-0187 通知渠道扩展点](archive/0187-notification-channel-extension-point.md)）

## Context

在 ADR-0187 建立外部通知渠道插件体系后，实际使用暴露出三类体验与工程落差：

1. **心智混淆与多页跳断**：组织级应用通知（如飞书、钉钉、企业微信自建应用）需持有组织凭证，由超级管理员一次部署后全体成员共享；但插件市场此前对所有角色暴露「部署与启动」标签，且普通成员绑定地址后仍需手动前往系统设置逐项勾选事件，导致「已绑定却收不到通知」。
2. **组织网关部署门槛高**：通知渠道缺少与推理/训练器对等的 `plugin-deployer-runner.py` 一键容器托管链路，超管需要手工配置容器、环境变量、共享令牌、系统白名单以及 API 注册；此外，Celery 投递 Worker 曾忽略数据库动态覆写的出网白名单。
3. **纯个人免部署需求缺失**：大量个人或小团队用户仅希望粘贴个人 Webhook、WxPusher、Server酱或 Bark 设备 Key 即可接收提醒，不具备企业应用权限也不应为个人提醒运行独立容器。

## Decision

### 1. 明确两层通道边界与个人单页订阅闭环

- **组织托管通道**（`mode = 'direct' | 'managed'`）：适用于企业自建应用（飞书私信 `feishu_dm`、钉钉企业通知 `dingtalk_dm`、企业微信应用通知 `wecom_dm`）。由超级管理员部署一次，成员在「我的接收与订阅」绑定个人 ID 并验证。
- **内置个人免部署通道**（`mode = 'builtin_personal'`）：内置于平台后端，零容器部署。由迁移 `bo0558` 种子写入 8 种官方驱动（`feishu_webhook`、`dingtalk_webhook`、`wecom_webhook`、`wxpusher`、`serverchan`、`bark`、`slack_webhook`、`generic_webhook`），初始状态为 `disabled`，由超级管理员在插件市场一键开启（前置校验 `NOTIFICATION_CHANNEL_ENCRYPTION_KEY`），不支持永久退役。
- 普通成员与项目管理员在通知渠道详情页不展示「平台接入与部署」，直接展示「我的接收与订阅」；首次绑定默认勾选「同时开启常用 6 项提醒」（仍由用户显式提交确认，后端保持 `external_channel_default_enabled = false`）；接口 `GET /api/v1/notification-channels` 补充实时 `enabled_event_count` 与 `total_event_count`。

### 2. 受管通知容器一键部署与一次性密钥交接

- 在 `yoao-extension-manifest/v1` 的 `extension` 下新增可选 `config_schema`（沿用无正则的封闭 JSON Schema 子集，禁止覆盖 `PATH`、`NODE_OPTIONS`、`YOAO_CHANNEL_*`、`LD_*`、代理等敏感环境变量）。
- 部署队列新增 `deploy_notification_channel_container` 与 `start/stop/retire_notification_channel_container` 动作：
  - `reserve()` 使用 `NOTIFICATION_CHANNEL_ENCRYPTION_KEY` 将 `secret_values` 加密为 `encrypted_secrets` 落盘，`request_summary`、公共状态与审计日志仅记录密钥键名，永不出现明文或密文。
  - Runner `claim_next_job()` 领取任务时在内存中瞬时解密，并立即从队列文件抹除 `encrypted_secrets`。
  - 宿主机 Runner 生成随机 `YOAO_CHANNEL_AUTH_TOKEN`，以 `0400` 只读文件挂载至非特权只读容器（`--read-only --cap-drop ALL --security-opt no-new-privileges --user 1000:1000`），探活 `/health` 后自动向平台注册；退役时清理容器并抹除密钥目录。
- 保持 `channel_host_guard.py` 对 `127.0.0.1` / `::1` / `localhost` 的硬拦截；受管容器通过 `--docker-network` 容器 DNS 或节点非回环 `endpoint_host` 访问，并可在部署提交时按需自动放行该非回环主机至通知渠道出网白名单。

### 3. 内置个人通道安全与隔离契约

- 所有 `builtin_personal` 驱动共享公网 HTTPS 专用传输层（`host_allowlist=()`），强制连接时 IP 绑定，永久阻断私网 RFC1918、回环、链路本地、云元数据 IP、非 443 端口、明文 HTTP、HTTP 重定向与环境代理。
- 官方固定域名驱动（飞书、钉钉、企业微信群机器人、WxPusher、Server酱、Slack）在驱动层硬校验官方域名与路径/参数前缀；自定义公网域名驱动（自建 Bark、`generic_webhook`）受新增系统设置 `PERSONAL_NOTIFICATION_EGRESS_HOST_ALLOWLIST`（仅接受公网域名或单个公网 IP，拒绝私网与 CIDR）约束。
- 个人凭据在 `yoao_notifications_v1.user_notification_channel_bindings.secret_ciphertext` 中以 Fernet 加密存储；接口仅返回 `has_secret` 与脱敏 `secret_hint`。
- 迁移 `bo0558` 在 `user_notification_channel_bindings` 增加 `next_dispatch_at`，使 `claim_channel_deliveries` 对 `builtin_personal` 执行每 `(user_id, channel_id)` 独立限流，防止单用户突增阻塞他人投递；每次投递前完整沿用 ADR-0187 的四重权威校验（通道启用、账号启用、偏好开启、目标仍可见）。
- 个人微信仅通过合规路径支持（企业微信自建应用配合企业微信「微信插件」、企业微信群机器人、WxPusher、Server酱），明确不引入任何非官方个人微信逆向协议。

## Consequences

- **正面影响**：普通成员无需再看到容器运维步骤，可在一页内完成绑定、验证和事件开启；组织级飞书/钉钉/企业微信插件支持前端一键部署与统一启停；纯个人用户在不运行任何容器的前提下获得 8 种合规安全的即时推送通道。
- **维护约束**：
  - 启用 `builtin_personal` 或受管通知容器部署要求 API 与 Celery Worker 配置一致的 `NOTIFICATION_CHANNEL_ENCRYPTION_KEY`。
  - 新增或调整 `yoao_notifications_v1` 数据库例程时，须同步维护 `infra/docker/m2b-runtime-grants.sql` 与 `infra/docker/module-data-grants.sql` 的最小权限授权。
  - 官方通知渠道插件仓库维护 `feishu-dm`、`dingtalk-dm`、`wecom-dm` 的 `config_schema`、自动化测试与多架构 GHCR 发布流水线。
