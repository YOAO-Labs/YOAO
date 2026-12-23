# 0220 — 全模态 DatasetSource 接入能力矩阵、不可变原件与执行所有权

- **Status:** Accepted
- **Date:** 2026-12-21
- **Deciders:** core team（维护者批复实施计划 `1797840584_dataset-source-intake-and-storage-ui-unification.md` 及 Slice 7 旧入口切换与非图像训练边界确认）
- **Supersedes:** —（扩展 [ADR-0194](0194-immutable-directory-reference-tasks.md)–[ADR-0204](0204-opt-in-pure-addition-sync.md)、[ADR-0206](0206-scoped-native-video-stages.md) 与 [ADR-0212](archive/0212-verified-immutable-playback-read-grants.md) 至视频、3D 点云与多模态数据集）

## Context

`ADR-0194` 至 `ADR-0204` 将受控服务器目录、S3 兼容对象存储、合资格 SFTP 与跨网络站点 Agent 抽象为统一的 `StorageLocation + DatasetSource` 模型，但早期落地仅覆盖非时序图像；视频、3D 点云与多模态仍只能通过本地上传、ZIP 解包或旧一次性连接器复制接入。与此同时，前端保留了「接入服务器目录」与「新建数据集」双弹窗、跨页跳转 `/storage` 读写 `sessionStorage` 草稿、手工输入 `worker hostname` 与长串大小写 Glob，以及 `/storage` 将日常数据源连接与底层 9 用途桶运维混排的问题。

在把视频、3D 点云与多模态一并纳入 `DatasetSource` 时，需要冻结三项核心架构约束：

| 决策项                                 | 选定方案                                                                                                                                                                                                                                                                | 放弃方案与主要代价                                                                                        |
| -------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------- |
| **大文件端到端读取预算与租约围栏**     | 按模态声明权威字节/耗时上限（图像 64 MiB、点云 512 MiB、视频 5 GiB、标定 4 MiB），沿 `DatasetSource`、`yoao_assets_v1._reference_io_scope`、Storage Gateway、Site Agent（`extended_reads` 能力协商）全链路传递，Worker 以 `renew_directory_registration_lease` 分段续租 | 沿用全局 64 MiB / 10 s 默认上限会截断真实视频与点云；全局放宽图像上限会破坏现有图像内存与防滥用护栏       |
| **视频与空间多模态的不可变原件边界**   | 保持原件不可变：`reference` 模式以 `dataset_source_media_deliveries` 事务出箱驱动 `video_derivatives.prepare` 与分块预热，通过受控 `BinaryStage`（`/original-playback`）和验证快照读取标定/多视角相机；`managed_copy` 保留逻辑相对路径且对非图像关闭跨路径 SHA 去重     | 伪造 ZIP 导入任务会污染作业账本；将 `__aap_reference__/` 路径透传给托管原件读取器会破坏 `owns_media` 边界 |
| **首次人工确认与延迟 24 小时周期交接** | 首次接入坚持「自动只读预检 → 人工确认入库」；仅当首次确认成功且未发生修订冲突时，由数据库原子函数 `handoff_directory_sync_after_registration` 一次性创建 `interval_minutes=1440`、`new_file_policy='pure_additions'` 且 `next_run_at = completed_at + 24h` 的定时计划   | 创建来源时立即挂入 Beat 周期队列会导致用户在确认前即触发重复扫描或未授权自动入库                          |

## Decision

### 1. 权威模态能力表与发现端点

- 新增 `GET /api/v1/dataset-sources/capabilities`（`apps/api/app/services/dataset_source_capabilities.py`），作为前后端共享的单一权威能力源，声明 `image`、`video`、`point_cloud`、`multimodal`、`other` 的支持扩展名、默认格式、单文件字节预算、`bin_layout` 枚举以及 `mount_supported` / `registrable` / `renderable` 门控。
- 新增只读 `GET /api/v1/storage-locations/{location_id}/scan-nodes`（`apps/api/app/workers/heartbeat.py`、`apps/api/app/services/storage_location.py`），基于 Worker 心跳能力元数据（`celery:hb-meta:*`，仅包含队列、直达队列、注册任务与受控根句柄）返回在线可用扫描节点及状态分类（`ready`、`multiple_unverified`、`discovery_unavailable`、`no_online_workers`、`access_endpoint_offline`、`location_not_qualified`）。`POST /api/v1/storage-connections` 同步返回服务端核验的可见 `location_id`。

### 2. 全模态端到端读取预算、校验与发布（迁移 `bo0572`）

- 单一前向迁移 `bo0572`（`apps/api/alembic/versions/0572_multimodal_dataset_source_intake.py` + `apps/api/alembic/sql/0572_multimodal_dataset_source_intake.sql`）统一完成以下数据库契约：
  - 新增 `yoao_assets_v1.renew_directory_registration_lease`，将 `site_agent_commands.received_bytes` 升级为 `BIGINT`（上限 5 GiB），更新 `yoao_assets_storage_v1.agent_facts` 视图保留 `reported_limits.capabilities`，并在 `yoao_assets_v1._reference_io_scope` 与 `prepare_reference_io` 中按模态下发受信任字节预算、超时与许可 TTL（同时放行 `video_derivative_read` 与 `task_dataset_item_links` 相机链接读取）。
  - 更新 6 参 `yoao_assets_v1.publish_directory_reference` 与 `directory_scan_entry_page_cursor`，强制 `dataset_items.file_type == dataset_assets.media_type`、执行模态兼容性检查；`is_preview_eligible(cache_policy, file_type)` 禁止非图像进入 PIL WebP 预览编码。
- Site Agent 协议引入 `extended_reads` 能力位（`packages/site-agent-contract`、`apps/storage-agent`）；旧 Agent 在入队前以 `agent_capability_unsupported` 拒绝超 64 MiB 读取。Worker 执行单文件读取与检验时受进程级 8 GiB 暂存配额与分模态并发槽保护，并周期性续租，失租立即中止且不发布结果。

### 3. 视频派生播放、3D 多格式解码与多模态关联

- 在 `bo0572` 中新增 `public.dataset_source_media_deliveries` 事务出箱与 `queue/claim/complete_dataset_source_media_delivery`，由 `workers/dataset_import_delivery.py` 轮询触发 `video_derivatives.prepare` 与分块预热。`apps/media/src/yoao_media_runtime/storage.py` 显式拒绝 `__aap_reference__/` 路径进入托管原件读取器。
- `yoao_assets_v1.associate_project` 允许含 LiDAR 主文件且不含独立视频的 `multimodal` 数据集关联 `lidar` 项目；`yoao_labeling_v1.read_media_task_access` 与 `_reference_io_scope` 授权任务级多视角相机链接读取（`links/{link_id}`）。
- 3D 工作台新增原生类型化数组解码器（`apps/web/src/pages/Workbench/stages/three-d/geometry/pointcloudDecoders.ts`），支持 PCD、PLY（ASCII/二进制）、BIN（`xyz_f32`/`xyzi_f32`/`xyzir_f32`/`xyzrgb_f32`）与 LAS 1.0–1.4；当前未集成 LAZ 解压库，LAZ 显式抛出 `point_cloud_format_unsupported` 且不列入默认选中格式。

- 系统任务通过 `yoao_assets_v1.read_directory_reference_owner` 解析已接纳修订的责任人，再按该身份读取视频。派生 Worker 不需要直接读取来源表，也不能跳过引用授权。

### 4. 首次入库延迟定时交接与前端收口

- 在 `bo0572` 中新增 `record_registration_sync_handoff` 与 `handoff_directory_sync_after_registration`，仅在首次人工登记完成后原子创建每日 `pure_additions` 同步计划并将首次运行时间设为 `completed_at + 24h`；修订冲突时跳过交接而不回滚登记。
- 前端提供共享 `DatasetSourceConfigForm`（单节点自动静默绑定、双栏懒加载目录树、模态格式胶囊与原地二级弹窗新建 S3/SFTP/受控目录）、统一「基本信息 → 接入方式 → 传输或预检」三步向导，以及按角色分层的 `/storage` 导航与扁平无嵌套卡片布局。
- 既有下游 fail-closed 边界保持不变：非图像训练冻结返回 `unsupported_project`，引用视频/点云原件导出与图像 QC 按各自显式错误码处理。

- 只有用户刚发起的扫描在成功查明尚无登记记录后才自动预检。历史链接和查询失败都不能作为新建预检的依据。
- 定时同步按来源、场景和帧判断纯新增，不能只比较文件路径。迟到相机、重复传感器或影响旧帧的标定需要人工复核。登记部分失败时不自动建任务，避免发布半帧。

## Consequences

正向：

- 图像、视频、3D 点云与多模态统一纳入 `StorageLocation + DatasetSource` 血缘与同步模型，共享同一套权限、探活、扫描、预检与确认机制。
- 普通管理员不再需要手工输入容器 `hostname` 或跨页跳转 `/storage` 依赖脆弱的 `sessionStorage` 草稿。
- 所有大文件读取、暂存与租约均受服务端权威预算与围栏保护，不放宽既有图像安全限制。

负向：

- 引入单文件前向 Alembic 迁移（`bo0572`）及对应的 PostgreSQL `SECURITY DEFINER` 运行时授权条目，升级与测试环境均需同步更新授权脚本。
- LAZ 点云解压与非图像在线训练冻结仍保持显式拒绝，待后续引入独立编解码器及训练契约后再开放。

## Notes

- 实施计划：[1797840584_dataset-source-intake-and-storage-ui-unification.md](../plans/archive/1797840584_dataset-source-intake-and-storage-ui-unification.md)
- 运行台账：[intake-run-ledger.md](../plans/evidence/1797840584_dataset-source-intake-and-storage-ui-unification/intake-run-ledger.md)
- 相关迁移：`0572_multimodal_dataset_source_intake.py`（配套 SQL：`0572_multimodal_dataset_source_intake.sql`）
