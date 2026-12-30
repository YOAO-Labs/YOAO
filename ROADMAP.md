# 待实现路线图

这里区分待开发、待验收和有条件启动的事项。归档计划的 `Outcome` 记录已交付范围，版本记录见 [CHANGELOG](CHANGELOG.md)。生产切换、数据处置和分支保护变更须另行批准。

## 待开发

### 工作台与批次

- 支持智能切批、批次级标注一致性（IAA）计算与共识合并。严格暂停时，统一处理任务可见性、已有编辑锁和写入权限，区别于当前只停止派题与自动推进的软暂停。见[大规模数据集切批调研](docs/research/12-large-dataset-batching.md)。
- 为视频单帧折线、多边形轨迹和折线轨迹分配不冲突的快捷键。明确 `outside` 帧是否显示参考轮廓，与采样帧续写的参考框分开处理。
- 图片工作台按 `U` 时，在当前可见范围内由服务端按预测置信度跨页选题，不再只查已加载的任务。
- 支持浏览器直传超过 5 GB 的视频和点云。覆盖分片初始化、上传、完成、中止、断点续传、内容校验、判重和失败清理。

### 发布与制品分发

- **`YOAO-Plugins` `publish-uv` 后续扩面**：已覆盖 `rapidocr`、`yolo` 与 `libreyolo`（MIT，4 档 YOLOv9 权重按需校验拉取）。`onnxtools` 待权重上游托管地址与许可证核验（当前 `source_url: null`、`license: unverified`）后可纳入 `publish-uv`；`grounded-sam2`（需编译 C++/CUDA 扩展 `sam2._C` / `groundingdino._C`）与 `sam3`（需 `vendor/sam3` 源码补丁、`fairscale` 编译与 Meta 门控权重）保持 Compose / Dockerfile 本地源码构建。
- **公共包索引按需接入**：待需要面向外部开发者开放公共安装源时，通过 OIDC Trusted Publishing 将 `yoao-sdk`、`yoao-plugin-sdk` 发布至 PyPI、`@yoao/plugin-sdk` 发布至 npm。
- **插件运维与离线交付剩余项**（承接[运维恢复计划](docs/plans/archive/1797742476_plugin-operations-and-recovery.md#outcome)）：
  - **F10 容器资产入库与离线导出复用**：容器 `prepare_assets` 复用标准 `assets.json` / `asset-descriptor.json` 写入 `plugin_artifact_cache.py`，`plugin_bundle_exporter.py` 导出已验证的容器与 uv 包及权重并在无外网、无缓存目标机完成推理。
  - **F12 Runner 上线判定**：`yoao-init.py` 以目标 API 收到匹配 `deployment` 与 `runner_id` 的新鲜认证心跳为准判定 Runner 上线（结合 W2-K 凭据体系核对），不以 `systemctl is-active` 替代。
  - **F14 训练执行器 SIGTERM 日志持久化**：执行器关机时持久化全部超过 500 条的未确认试训日志批次并在重启后按 `acked_log_seq` 顺序补发，确认终态与进程退出后再清理。

### 远端节点与开发体验

- **从本机 `~/.ssh/config` 导入远端主机候选**：在单人本机模式（`YOAO_EDITION=personal`）或 CLI / 桌面端「添加远端计算节点」流程中，支持白名单只读解析宿主机 `~/.ssh/config` 的安全字段（`Host`、`HostName`、`Port`、`User`），显式忽略 `ProxyCommand`、`LocalCommand`、`IdentityFile` 与 `StrictHostKeyChecking` 等指令；仅作候选预填，主机指纹核验与受限专用 Ed25519 密钥签发仍沿用平台现有一次配对契约，不向服务端或后台 Worker 暴露个人私钥。

## 待验收

### CI 与发布

> 本地设计、工作流、脚本、负向单测与离线制品校验已落地（见 [ADR-0216](docs/adr/0216-tiered-ci-weekly-full-and-rc-verification.md) 与[实施与线上验收计划](docs/plans/1797303918_ci-tiered-weekly-and-rc-verification.md)）；因 `YOAO-Labs` GitHub Actions 自 2026-12-02 起暂未恢复，以下远端实跑项待恢复后补齐。

- [PR 与 `dev` 分层选测](docs/plans/1797303918_ci-tiered-weekly-and-rc-verification.md#1-补齐-dev-手动全量通过记录并按实测重排分片)：远端恢复后先在 `dev` 补齐一次手动 `tier=full` 全量通过记录并用 4 片 JUnit 刷新 `apps/api/tests/ci-shard-plan.json`；再对纯文档、仅 Web、仅 API、CI 规则 PR 及 `dev` 推送（按变更选测，不跑全量）做线上验证并演练注入回归。
- [周度夜间全量、自动告警与两周观测](docs/plans/1797303918_ci-tiered-weekly-and-rc-verification.md#3-远端周度告警失败与恢复演练)：定时全量已调整为每周一次夜间执行（周日 UTC 20:17，保留手动 `tier=full`）；在 `ci/**` 分支完成一次远端失败建单、更新与恢复自动关闭演练，并用 `scripts/ci/ci-metrics.py` 连续两周统计首次运行耗时（含排队）、资源消耗与周度全量漏检。目标为非文档 PR p50 ≤ 12 分钟、p95 ≤ 20 分钟，纯文档 PR p95 ≤ 4 分钟；[十分钟硬门槛与合并队列](docs/plans/archive/1795575143_ten-minute-pr-ci.md#outcome)已取消。
- [发布候选制品验证与正式发布](docs/plans/1797303918_ci-tiered-weekly-and-rc-verification.md#5-远端发布候选制品验证与门禁隔离验收)：在远端 runner 对实际构建的 API/Web 镜像、前端产物和 Python SDK 安装包跑通 `.github/workflows/release-verify.yml`（全新安装、升级迁移、受限权限与恢复抽查、容器业务冒烟）并归档机器可读回执 `rc-verification-receipt.json`；验证存在未关闭 `ci-nightly` 阻断回归时仅阻止发布，绝不阻塞日常 PR 或 `dev` 合并；以及正式标签触发 `.github/workflows/release-publish.yml` 自动校验回执并创建 GitHub Release。

### 播放、轨迹与相机标注

- [统一播放栏](docs/plans/archive/1796821449_unified-playback-dock.md#outcome)与[场景轨迹工作台](docs/plans/archive/1797097174_unified-scene-track-and-workbench.md#outcome)：用真实视频、图片序列和点云序列回归播放、暂停、跳帧和结束。播放时禁止写入，停稳后编辑目标须与显示帧一致。用键盘遍历虚拟列表并核对画布选中对象。
- 对比视频帧呈现基线。图片序列预热后以 4 fps 回放，帧间隔中位数目标为 250 ± 10 ms。播放 200 条轨迹的视频时，主线程单次任务不超过 50 ms。
- [多模态相机标注](docs/plans/archive/1797143024_multimodal-2d-camera-annotation.md#outcome)：在隔离环境实跑已切至画布内相机页签的 `workbench-pointcloud-edit.spec.ts` 和 `workbench-multimodal-camera-2d.spec.ts`，并请实际操作者确认分屏、合并、独立轨迹、跨帧传播和导出流程。

### 浏览器与硬件

在真实设备记录浏览器、适配器、回退原因和长会话资源占用。未覆盖的平台保留为未测，不从 [macOS 历史结果](docs/research/25-macos-webgpu-performance.md)或[统一 WebGPU 引擎实测](docs/research/53-unified-webgpu-engine-qualification.md)外推。

- [精确视频](ROADMAP/2026-05-21-video-workbench-roadmap.md)：在 Windows Edge 和 macOS Safari 验证 1080p、4K 的帧正确性、可见延迟、资源是否趋稳和回退率。
- [超大图与栅格掩码](docs/plans/archive/2026-07-31-v0.23.21-v0.23.25-large-image-tile-webgpu-epic.md)：在无额外启动参数的 Linux Wayland 和 Windows D3D12 客户端验证单遍计算正确性、p95 延迟与回退率。测量瓦片首屏、平移缩放帧率和不同像素比的差异。
- 点云与统一渲染：补 Intel、AMD 和 Apple Metal 实机覆盖。在 Safari 长序列中跟踪解码、几何提交和视频纹理导入，验证异常回退与恢复不丢失编辑状态。

### 部署与运维

- [项目级员工角色](docs/plans/archive/1789807315_project-scoped-employee-roles.md#outcome)：隔离环境的 T-114、T-115 待人工重标，旧证据保留未知。正式切换前确认目标环境、数据范围、窗口与历史数据处置方案，备份实际目标并对账。切换后核验客户端与脚本，观察期通过后再移除兼容逻辑、收紧数据库约束。
- [对象存储选型与迁移](docs/plans/archive/1792661016_dataset-s3-selection-migration.md#outcome)：在目标拓扑补齐生命周期到期、TLS、容量耗尽、多节点故障、滚动升级与成本验证，处理 RustFS 显式 SSE-S3 写入失败，记录选型决策。按[九用途迁移范围](docs/plans/archive/1792752668_dataset-storage-epic-execution.md#outcome)核验恢复点、全量与增量对账、所有写入方停写、切换和保留新写入的回滚。观察期、旧签名过期和保留要求均满足后再批准旧实例退役。
- [YOLO 训练与回流](docs/plans/archive/1792500140_yolo-model-family-expansion.md#outcome)：按实际启用的模型、权重与运行时，在目标 GPU 验证训练、评估、停止恢复、故障恢复、回流和预标。测量并发下的显存与延迟，核验跨后端资源仲裁。用独立双机验证签名对象可达、节点独立安装和掉线改派，补齐移动端、主题与键盘操作验收。
- [文档站迁移](docs/plans/archive/1795511333_docs-site-separate-repo-migration.md#outcome)：在线抽查旧站首页和深链跳转，核对路径、查询串及锚点。用一次实际源变更核对跨仓派发、生成提交和公开页面更新。
- [运行时精简栈对照基准](docs/plans/archive/1797568504_runtime-governance-cleanup.md#outcome)：在隔离环境对照默认栈与 `infra/compose/docker-compose.compact.yml` 的常驻内存及控制、恢复队列 p95 延迟（至少三轮交替），核对逐队列订阅与单例 Beat，达标后再考虑推广。

## 满足条件再启动

### 数据、标注与模型

- [训练节点缓存](docs/plans/archive/1792661016_dataset-versions-training-consumption.md#outcome)：仅在重复传输训练包成为实测瓶颈且能给出收益目标时，试点跨运行、有容量上限的内容缓存。缓存命中仍须核验内容和实际消费成员。
- [相机标注扩展](docs/plans/archive/1797143024_multimodal-2d-camera-annotation.md#延后切片与当前未验证项)：按需求分别评审跨相机批量复核、`raster_mask` 笔刷与原子编辑、按传感器隔离的 SAM 交互、预标和二次推理。纯多相机无 LiDAR、多个 LiDAR 融合及 `video-mm`、`mm` 专用工作台分别立项。
- [点云场景](docs/plans/archive/2026-08-14-v0.24.x-3d-workbench-optimization-epic.md)：单帧超过实际内存预算时再建设[服务端分块 LOD](docs/adr/0213-point-cloud-chunked-lod-manifest.md)。动态目标干扰生产时评估学习式动静分割。地面预览须先定义分割、残差与置信度。按评测需求补 nuScenes 官方类别及数据划分映射。
- 标定历史出现可测延迟时，增加服务端有上限的游标分页与前端渐进加载。超大图需要更大栅格掩码时，单独评审尺寸、总像素和形态学处理范围，不沿用背景图上限。

### AI 与模型平台

- 需要比较非等价模型时，按稳定实验组路由，记录实验标签，并排展示同一输入的结果。Magic Box 可提供类别建议，由标注员确认。
- 跨实例无法用 `display_id` 或 `file_path` 可靠匹配时，再为任务增加 `external_id`。审计信息不足时补 `predictions_import` 明细。
- 吞吐压测证明瓶颈后，再一起实现 `batchable` 分块派发和后端 GPU 批处理。按编排需求支持从既有矩形标注裁剪输入、按场景跨帧聚合。多网络部署需要不同存储入口时，再扩展 `ML_BACKEND_STORAGE_HOST` 选择规则。

### 模板、账号与集成

- **[NSH 管理端](docs/plans/1798601812_nsh-management-client.md)设备码登录**：需要在另一台设备完成浏览器验证、避免在 SSH 主机输入密码时，另行设计服务端授权、Web 确认和终端领取会话的流程。核对目标实例与账号，覆盖短码过期、拒绝、取消和单次领取。首版只提供邮箱密码和 API Key 登录，设备码不阻塞独立发行或 Python TUI 退役。
- 模板误改或跨组织发布增加时，补版本快照、差异比较、审计明细、公开模板审核和使用路径追踪。跨实例迁移需要复用模板时，再扩展 AAP JSON。
- 按客户需求支持组织与工作区切换、OAuth2、企业单点登录和双因素认证。国际化覆盖用户语言、时区和界面文案。为无障碍审计定义可量化的 CI 检查。
- 外部订阅需要 Webhook 时，复用事件信封，补订阅、事务发件箱、重试和签名校验。按运营需求增加问题报告聚类、邮件摘要和通知偏好，以及首次标注引导。
- 反馈双写对账稳定、旧读取方迁移完成后，停用旧表写入，统一使用 `annotation_feedbacks`。

### 文档与工程维护

- [AI 文档治理](docs/plans/archive/2026-07-11-ai-documentation-layering-governance-draft.md#outcome)：按季度抽查高频变更页、权限与失败路径。先确定能力词表的数据源，再生成参考页并检查重复正文。仅将能可靠判定的文档影响规则升级为阻断检查。当前题推理和二次推理的权限或写入语义分叉时再拆页。
- `CI / Verdict` 是否成为 `dev` 必需检查单独审批。根据选测后的耗时分布，再决定是否并行后端分片、优化 E2E 环境准备或合并重复检查。
- 为批次操作、工作台任务切换和图片编辑补充行为测试。复现 Vite 代理并发 WebSocket 连接停在 `CONNECTING` 的条件。评估视频连接失去响应时自动刷新对未保存标注的影响。

## 规划参考

[长期规划](ROADMAP/2026-05-12-long-term-strategy.md) · [同类产品调研](ROADMAP/2026-05-18-cvat-labelstudio-inspiration.md) · [架构取舍](ROADMAP/2026-05-18-cvat-labelstudio-inspiration.md#6-避坑清单保持当前选择不要走回头路)
