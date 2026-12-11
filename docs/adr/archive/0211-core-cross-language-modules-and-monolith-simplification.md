# 0211 — 保留核心跨语言潜力模块与单体协议简化

- **Status:** Accepted
- **Date:** 2026-12-08
- **Deciders:** 项目维护者确认方向，代理记录
- **Supersedes:** [ADR-0186](0186-modular-monolith-and-on-demand-extraction.md)（以及全量模块解耦阶段中面向普通业务域的 `yoao_*_v1` 跨语言协议与拆出要求，涉及 `0092`、`0115`–`0145`、`0161`–`0179`）

## Context

[ADR-0186](0186-modular-monolith-and-on-demand-extraction.md) 收敛了默认部署进程数，但仍要求所有业务模块（Identity、Workspace、Labeling、Notifications、Jobs、Audit、Assets Catalog）保留语言无关的 PostgreSQL JSONB 函数能力、便携契约层与受限运行角色，以维持“全量可拆出、可跨语言替换”的前提。

实际演进表明，这些以数据库事务和业务编排为主的模块并不存在跨语言重写的性能收益，却引入了大量维护成本：`apps/api/app/modules/` 协议层、`apps/api/app/services/` 薄桥接层、`apps/api/alembic/sql/` 中数十万行 PL/pgSQL JSONB 包装函数，以及 `infra/docker/*-grants.sql` 中大量已无调用方的遗留权限配置。同时，仓库和文档站累积了大量面向内部私网协议和旧拆分拓扑的文档，干扰正常开发与运维。

## Decision

1. **放弃全量后端解耦，普通业务域回归 Python 单体。** Identity、Workspace、Labeling、Notifications、Jobs、Audit 与 Assets Catalog 直接在 `apps/api` 中通过 SQLAlchemy `AsyncSession` 与明确的服务层边界演进，不再维护独立的跨语言 JSONB 协议层或按模块拆出目标。
2. **仅保留具有明确跨语言优化或隔离潜力的核心模块。** 以下模块因计算密集（FFmpeg、图像金字塔、RLE 掩码）、GPU 隔离、外部 I/O 安全隔离或跨站点网络隔离，继续保留独立进程边界与版本化契约：
   - `apps/media-probe`：视频与媒体流探测（FFprobe / NDJSON 流契约）
   - `apps/assets-media`：视频抽帧、分块、时间表与超大图金字塔 / 缩略图派生
   - `apps/assets-mask-content`：内容寻址光栅掩码 RLE 字节存储与回收
   - `apps/assets-source`：外部 S3 / SFTP 连接器凭据隔离、扫描与持久导入
   - `apps/inference`：推理控制面、模型服务路由、GPU 显存仲裁与推理插件生命周期
   - `apps/training-executor`：拉取式 GPU 训练执行监督器
   - `apps/storage-agent`：出站 HTTPS 只读站点 Agent
3. **分波次清理遗留协议层与冗余 SQL 授权。** 按 `docs/plans/archive/1796694843_monolith-protocol-sql-workbench-simplification.md` 分波次将普通业务域调用方迁回直接 `AsyncSession`，同步收紧并清理无调用方的 `infra/docker/*-grants.sql` 与 `apps/api/app/modules/` 桥接代码，不保留过渡兼容壳。
4. **独立运维与扩展点边界不变。** 独立运维进程（如 `audit-maintenance`、`identity-mail-v2`、`notifications-publisher`、`assets-cleanup`、`mask-gc`）与插件扩展点（推理、训练器、格式适配器、通知渠道，见 `ADR-0187`–`0190`）按各自实际隔离需求保留。`apps/audit-summary`（Go 月报）继续保持非生产实验状态。
5. **文档按新边界收敛。** 仓库与文档站不再将普通业务域的内部运行协议与旧拆分拓扑作为主线参考，文档聚焦当前单体分层、公开 API、插件生态与上述核心独立模块。

## Consequences

正向：

- 显著降低普通业务需求开发、迁移、调试与权限维护成本。
- 跨语言优化与独立部署投入集中到真正存在算力、I/O 或安全边界收益的核心模块。
- 仓库与文档站结构更清晰，减少过期内部协议与历史拓扑噪音。

负向：

- 普通业务域在迁移完成前处于过渡态，需要按波次同步更新数据库运行角色授权与验证脚本。
- 若未来某个普通业务域出现明确的独立部署或语言替换需求，需基于当时的实际瓶颈重新设计协议边界。
