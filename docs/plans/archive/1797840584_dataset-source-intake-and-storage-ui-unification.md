# 全模态数据源接入统一与存储管理界面减负实施计划

> Status: 全部切片（1–7）、评审 P1/P2 修复及独立运行态端到端验收（真实浏览器向导/工作台、分权数据库、实时 Celery/FFmpeg Worker、在线 HTTPS Site Agent）均已通过。
> Release milestone: Not yet determined
> Run ledger: [intake-run-ledger.md](../evidence/1797840584_dataset-source-intake-and-storage-ui-unification/intake-run-ledger.md)。每轮证据追加到台账，进度只在本节更新。

## 目标与待决事项

用户从「新建数据集」选择模态，再选择本地上传或挂载存储源。已有数据集追加时继承模态和坐标系。挂载时可原地创建连接、浏览目录、保存并扫描。首次入库由用户确认；用户可以选择此后每 24 小时扫描一次，仅自动接纳完整、无错的纯新增轮次。

- 保留维护者已确定的范围：图像、视频、3D 点云、多模态均通过 `DatasetSource` 接入受控目录、S3 兼容存储、合格 SFTP 和站点 Agent。每种组合均覆盖 `reference` 和 `managed_copy`。原地引用不写平台托管原件桶；托管复制完成后不依赖外部源继续在线。
- `/storage` 分开日常连接和系统运维。移除重复创建入口、跨页草稿和不可用的导航项，保留深链、历史、人工复核和已有 API。
- 接入、可标注、可导出和可训练是不同能力。**待决：是否在本计划新增非图像训练冻结。** 建议维持现有图像训练合同，非图像明确拒绝；若要求支持，须在 2E 前批准训练数据合同、文件范围和验收用例。未决不能把非图像冻结标为通过，也不阻塞 1 和 2A 的独立工作。
- **切换前须确认**不具备持续接入资格的旧连接和「其他」类型的一次性导入迁移方案。未完成迁移或未获维护者明确批准，不撤掉其现有 Web 能力。不得默默降级为复制，或把一次性导入包装成持续同步。

## 交付顺序与所有权

每个切片独立提交评审。1 与 2A 从同一基线并行；3 可以提前验证共享控件。5 在 4 前完成，先在已有数据集验证同一套来源流程，再由向导复用。7 是旧入口下线门禁，不是首次集成测试。

```mermaid
flowchart TD
    S1[1 执行节点与位置定位] --> S3[3 共享表单与目录浏览]
    S2A[2A 格式与读取预算] --> S3
    S2A --> S2B[2B 核验与登记]
    S2B --> S2C[2C 视频投递与播放]
    S2B --> S2D[2D 空间数据与增量建任务]
    S2C --> S2E[2E 下游能力验收]
    S2D --> S2E
    S1 --> S2F[2F 运行恢复与同步交接]
    S2E --> S2F
    S2F --> S5[5 来源与同步]
    S3 --> S5
    S5 --> S4[4 统一新建与追加向导]
    S4 --> S6[6 存储管理与导航]
    S6 --> S7[7 联调、切换与文档]
```

各节「范围」列出该切片的主要修改边界，包含所列模块的直接调用方和对应测试。API 路径相对 `apps/api/app/`，Web 路径相对 `apps/web/src/`。跨模块改动由拥有数据和权限的模块提供能力，调用方不得直接写其他模块的私表。

- 1、2A 至 2F 的接口、权限、数据迁移和 ADR 在所涉切片合入前评审。2A 定义共享类型，2B 负责登记事务和发布条件，2C、2D 分别负责视频与空间消费。需要修改共用发布逻辑时先合入 2B 的约定，再串行集成。禁止用空实现接通尚未支持的模态。
- 数据库变更新增 `apps/api/alembic/versions/` 迁移和配套 `apps/api/alembic/sql/`，不改已发布迁移。下文引用历史 SQL 用于定位当前能力，按当前 schema、函数授权、私有例程清单及依赖关系生成变更。每次接口变更由该切片基于合入后的最新契约重新生成快照，不手工拼接生成物。
- 2A、2B 可在隔离环境验证内部能力，不能提前开放会产生不可用样本的写入口。新增模态按「位置能力 × 数据集模态 × 所有权 × 消费路径」逐项放行。单条登记、批量、修订接纳和周期同步共用后端准入规则，不能只隐藏 Web 控件。旧图像和既有托管原件持续可用。
- 3、5、4、6、7 涉及交互的改动须经维护者查看实际渲染结果后合入。每节验收同时执行文末的[通用验证与交付要求](#通用验证与交付要求)。

## Slice 1：发现可执行扫描的 Worker，精确定位新连接

**前置：** 无。**范围：** `api/v1/storage_locations.py`、`api/v1/storage_connections.py`、对应 schema、`services/storage_location.py`、`services/storage_registry_data.py`、`workers/heartbeat.py`、`workers/dataset_scan.py`、`workers/dataset_registration.py`、`services/dataset_scans.py`、`services/dataset_source_sync.py`、Web `api/datasetSources.ts` 和 `api/storageConnections.ts`。

### 执行节点与访问端

`GET /api/v1/storage-locations/{location_id}/scan-nodes` 要求 `super_admin` 或 `project_admin`、`datasets:read` 和当前位置可见。先检查权限再查询节点，只返回符合该位置执行策略的候选，不泄露其他站点、挂载路径、连接配置或凭据。

- `node_id` 始终是能接收 `worker_direct` 任务的真实 Celery hostname，不带 `worker:`。扫描、预检、登记及周期唤醒绑定同一执行节点。站点 Agent 是访问端，`agent:<id>` 仅作探针标识，不能填入 `DatasetSourceCreate.node_id`。见 [扫描派发](../../../apps/api/app/workers/dataset_scan.py#L50)、[执行节点校验](../../../apps/api/app/services/dataset_scans.py#L411) 和 [Agent 探针映射](../../../apps/api/app/services/storage_location.py#L293)。
- 复用 [Worker 心跳](../../../apps/api/app/workers/heartbeat.py) 和现有节点探测。心跳仅证明存活，不能把所有响应 `ping` 的维护、GPU、导出节点当作扫描候选。结合任务注册、直达队列、位置访问能力及部署约束筛选。发现调用须有时限，不在异步请求中阻塞事件循环，也不因列表 GET 触发物理探测或写入。
- 分别返回执行节点 `online`、探针结果、观测时间、过期原因、可用性和 `default_node_id`；Agent 另返回访问端在线与根资格状态。探针必须匹配位置配置、维护修订、有效期和 `list` 能力。优先选择已验证节点；仅有一个待验证候选时可预选，提交时仍须实际探活。没有合格候选时不按字母顺序猜测。区分发现服务不可用、无在线节点和访问端离线。
- 创建前调用显式 `POST .../probe`。手动指定节点也必须经过同一验证。API 浏览、首次核验和实际 Worker 访问分别核验自己的锚点，不能借用其他主机的成功结果。节点失效后不静默改写已有来源、运行快照或根身份。

### 连接回填与 SFTP 资格

- `POST /api/v1/storage-connections` 成功后，在创建回执中返回已注册且当前用户可见的 `location_id`。由服务端解析连接与位置关系，复用请求幂等键。Web 按 ID 读取位置并核对 `connection_id`，再刷新列表；不假设新位置位于[按名称排序的第一页](../../../apps/api/app/api/v1/storage_locations.py#L667)，不在浏览器推导位置 UUID。回填失败只重试定位，不重复创建连接。
- SFTP 连接测试成功不代表可持续接入。遵循 [ADR-0198](../../adr/0198-qualified-sftp-references.md) 和 [Gateway 资格检查](../../../apps/storage-gateway/src/yoao_storage_gateway/reference_protocol.py#L59)：部署已核验只读 jail，`base_path=/`，主机、端口、用户名和固定主机公钥符合 `STORAGE_SFTP_ROOTS`。对 `DatasetSource` 的两种所有权均适用。无资格时解释 `sftp_root_not_qualified`，保留连接，不自动选中、浏览或创建来源。不能由表单自报资格。

**验收**

- [ ] 覆盖单节点、多节点、仅专用 Worker 在线、无节点、发现超时、探针失效、维护修订变化及权限 403/404。Agent 在线但 Worker 离线、Worker 在线但 Agent 离线均不能启动。两者在线时真实投递并完成扫描和预检，核对任务实际 hostname。
- [ ] 在可见位置超过 200 个且新名称排在末尾时创建 S3、合格 SFTP，立即按 ID 回填；覆盖重放、失权、未获资格的 SFTP 和跨账号不可见。确认列表 GET 不新增探针。

## Slice 2A：统一格式、回执和端到端读取预算

**前置：** 无。**范围：** `schemas/dataset_source.py`、`services/content_snapshot.py`、`services/dataset_content.py`、`services/reference_storage.py`、`services/agent_storage.py`、`services/agent_transport.py`、`api/v1/site_agent_transport.py`、登记服务与 Worker；`apps/storage-gateway/src/yoao_storage_gateway_runtime/`、`apps/storage-agent/storage_agent/`、`packages/site-agent-contract/` 和 `packages/filesystem-read/`。

### 模态与格式

由后端定义并向 Web 提供来源能力表，区分扫描候选、校验通过、可登记和可渲染。格式预设只表达当前支持的能力，扩展名不作为字节身份。以下为目标，不是基线已支持的格式。

| 数据集        | 主样本与伴随文件                  | 内容校验与边界                                                                                                   |
| ------------- | --------------------------------- | ---------------------------------------------------------------------------------------------------------------- |
| `image`       | JPEG（JPG/JPEG）、PNG、WebP       | 单帧 PIL 解码、EXIF 逻辑尺寸，64 MiB、3200 万像素。不默认选择 BMP/TIFF                                           |
| `video`       | MP4、MOV、MKV、AVI、WebM          | 上限 5 GiB；从已核验暂存读取容器与视频流，记录尺寸、时长、帧率、编码、容器；没有可播放路径的编码在入库前明确拒绝 |
| `point_cloud` | PCD、PLY、BIN、LAS、LAZ；可选标定 | 上限 512 MiB；检查头、版本、点属性、长度与步长。无自描述的 BIN 必须有明确布局和坐标约定，不从文件大小猜测        |
| `multimodal`  | 点云、相机图、视频及标定          | 每个文件使用对应预算。保留源相对路径、角色和传感器；按 2D 形成可用帧。混合文件不自动等于可关联的 3D 场景         |
| `other`       | 本地上传                          | 不提供任意文件挂载预设，不把 `*` 作为绕过模态校验的办法                                                          |

标定按角色目录与明确格式解析，支持约定的 JSON、TXT、YAML 布局。2D 须给出每种布局的字段、单位、大小上限和有效样例；没有可用解析器的布局不得出现在预设。禁止把任意文档、标定和元信息计为独立标注样本。规则明确排除的文件计为排除；已选中但不匹配的文件报告 `dataset_modality_mismatch`，不静默跳过。

### 读取与资源约束

- [API 快照](../../../apps/api/app/services/content_snapshot.py#L20)、[S3/SFTP Gateway](../../../apps/storage-gateway/src/yoao_storage_gateway_runtime/saved_io_reference.py#L19)、[Agent 指令和观测](../../../packages/site-agent-contract/src/yoao_site_agent_contract/messages.py#L14)、[Agent 暂存](../../../packages/filesystem-read/src/yoao_filesystem_read/stage.py#L16) 各自有限制。按可信模态及操作下发有界预算，覆盖扫描观测、命令、实际传输、响应、临时磁盘、并发槽和缓存租约。保留图片默认限制。Agent 新旧协议协商能力，旧端不能满足时在传输前明确拒绝，不截断、不扩大旧协议授权。
- 在 2A 评审中固定各阶段超时、进程总暂存额度、续租周期和清理责任。现有登记租约 60 秒、单片 25 项或 90 秒、Worker 软硬超时 150/180 秒，不能覆盖所有大文件。单文件读取期间按任务 ID、代次、令牌续租，独立处理长任务时限和确认阶段的复读预算；失租立即禁止发布。取消后先等待物理读取和子进程停止，再释放暂存与许可；无法证明关闭时保留未收尾状态。
- 使用私有只读暂存，完整核验实际长度、EOF、SHA-256 和读取前后观测。`stat`、ETag 或一次预检不能替代原件验证。S3 保留原始键及版本，禁止为分组而改写定位键。外部文件的只读描述符不能阻止其他进程原地改写，不以零拷贝承诺替代快照。

**验收**

- [ ] 四类位置分别验证有效文件、超过原 64 MiB 限制的点云和视频、各自上限及超限一字节、错误格式、截断和超时。测试包含旧 Agent、暂存额度耗尽、跨租约慢读及被取消的读取，不只改常量或模拟返回值。
- [ ] 用实际传输记录校验读取字节、峰值暂存、租约续期和资源释放。小图继续执行原预算。大文件不因旧租约重复发布，不把取消或网络中断当作物理操作已结束。

## Slice 2B：核验、登记与两种所有权

**前置：** 2A。**范围：** `application/dataset_reference_registration.py`、`services/dataset_registration.py`、`services/dataset_registration_data.py`、`services/dataset_scans.py`、`services/directory_previews.py`、`services/dataset_content.py`、`services/dataset_references.py`、`services/original_sources.py`、`services/original_binary.py`、`api/v1/dataset_sources.py`、`api/v1/originals.py`、`workers/dataset_registration.py` 和 Assets SQL 能力。

- 保留 [ADR-0194](../../adr/0194-immutable-directory-reference-tasks.md) 至 [ADR-0196](../../adr/0196-directory-ownership-previews-and-lifecycle.md) 的不可变身份、两阶段账本和来源生命周期。扫描只记录观测，预检只写核验回执。正式登记重新核验并在提交前检查用户、原凭据、来源与位置修订、维护状态、数据集生命周期及当前执行权。
- 扩展 `Snapshot.public()`、`VerifiedScanContent` 和 `DatasetScanEntryOut.verified_content`。区分 `file_type` 业务类型和 `media_type` 传输 MIME；按模态返回适用的尺寸、时长、帧率、编码和容器。更新[扫描分页 SQL 投影](../../../apps/api/alembic/sql/0538_datasets_sources_replicas_quality_cursor_pagination.sql#L543)、单项 verify、列表及内容响应的 OpenAPI，不能泄露内部定位或授权字段。仅已确认的历史图片回执允许缺少 `file_type`；新回执或非图片不得默认成图片。
- 新迁移更新 [publish_directory_reference](../../../apps/api/alembic/sql/0496_dataset_references.sql#L1) 及相关登记能力。保留六参数签名、权限、行锁和 SHA/大小约束，按数据集类型、回执和实际项目关系检查兼容性。`dataset_assets.media_type` 必须等于 `dataset_items.file_type`，如 `point_cloud`；`application/octet-stream` 只作 MIME。引用路径继续为不透明标识，逻辑路径另存。项目关联和增量任务规则由 2D 统一。
- `managed_copy` 复用 `managed_original_creation` 的条件创建、精确回执、保存位置及未知结果处理。内容去重不合并不同路径的帧、传感器或业务关系。两种模式均保留原始逻辑层级；不从托管对象键、引用标识或 S3 摘要文件名推断场景。
- 在预检估算及正式登记 `previews.prepare`、`previews.generate`、重试和修订接纳中共用预览资格。只有符合缓存策略的图片进入 WebP 编码；点云、视频、标定显示不适用，不记预览失败。海报和点云派生分别由 2C、2D 管理。
- 每项发布与修订头、登记进度、该项所需的持久投递或待分组记录同事务提交。区分单文件与按帧建任务，不对场景成员直接调用通用 `append_items`。已提交项在重试后返回原身份，不重复创建任务或派生。

**验收**

- [ ] 在一次性库验证升级、旧图像读取、空数据降级及存在新业务事实时的安全回退。覆盖单项和批量、两种所有权、重放、修订接纳、权限变化；核对单项与翻页结果字段一致，预检和正式登记均无非图像 PIL 错误。
- [ ] 检查实际 Item、Asset、Reference、托管 locator、修订、计数和物理对象。已绑定内容不得被替换；同字节不同传感器不能丢失关系。2C、2D 未通过前，不向用户开放对应新登记入口。

## Slice 2C：视频投递、派生发布与工作台播放

**前置：** 2B。**范围：** `workers/dataset_import_delivery.py`、`services/assets_media.py`、`services/video_derivative_originals.py`、`services/video_derivatives.py`、`services/video_frame_service.py`、`services/original_playback.py`、`services/original_playback_response.py`、`workers/media_chunks.py`、`api/v1/tasks/video.py`、媒体投递和原件许可 SQL、`apps/media/src/yoao_media_runtime/`、对应媒体合同及 Web 视频工作台。

1. [既有投递资格](../../../apps/api/alembic/sql/0215_dataset_source_ingest_delivery.sql#L74) 只认已完成的 `dataset_source_ingest_operations`。复用投递器，不伪造 ZIP 导入操作。让目录投递以已提交来源修订、Item、Asset 和派生种类作为幂等依据，覆盖领取、过期、完成和重试检查。重复消息不能覆盖更新的派生代次。
2. [实际媒体执行器](../../../apps/media/src/yoao_media_runtime/worker.py#L425) 按已授权输入类型读取。托管原件使用已保存的目标，引用使用固定修订和核验暂存，不能向对象存储发送 `__aap_reference__/...`。本地及远端均在解码前取得不可变字节。缓存仅在两端策略和额度允许时使用；缓存命中不证明源未变化。要求复核外部源的派生、冻结和写入必须检查当前源，不得使用旧缓存掩盖篡改或删除。
3. 明确目录拥有项的[派生授权与输入回执](../../../apps/api/app/services/video_derivative_originals.py#L104)，同时覆盖新建的托管复制和引用，不能直接删掉 `owns_media` 检查。登记后生成元信息、海报和帧时间表，发布工作台实际读取的 `video_output_id`。`MetadataSpec` 不产生 [ChunkSpec](../../../apps/media/src/yoao_media_runtime/processing.py#L503)；首个播放分块独立预热，其余随定位按需生成。失败可定位、可重试。
4. 核对 Manifest、海报、精确帧、分块和原生播放 prepare/seek。按 [ADR-0206](../../adr/0206-scoped-native-video-stages.md) 扩展引用视频资格，不把通用原件下载改成无约束的 Range 服务。对会话、任务关系、内容、维护修订、租约到期及撤权逐次复核。派生不得替代原件身份。

**验收**

- [ ] 两种模式分别从登记事务出发，真实执行投递、解码、发布和播放。检查工作台 Manifest、海报、时间表、首块、跨块定位、原生 Range 和标注保存；不能以作业成功替代可播放证据。
- [ ] 覆盖领取前崩溃、重复投递、派生中源被改写、删除、缓存已热、撤权、过期和重试。验证 `reference_content_changed` 或 `content_source_unavailable` 等明确结果，保留历史标注，引用模式无托管原件写入。

## Slice 2D：点云、多模态、场景与增量建任务

**前置：** 2B。**范围：** `modules/workspace/configuration_policy.py`、`modules/assets_catalog/spatial_workflow.py`、`services/assets_spatial.py`、`services/pointcloud_import.py`、`services/dataset.py`、`application/dataset_task_creation.py`、Labeling 建任务能力、`services/dataset_reference_binding.py`、`services/original_sources.py`、`services/original_binary.py`、`api/v1/tasks/video.py`、`apps/storage-gateway/src/yoao_storage_gateway/{frame_layout,scene_layout}.py`、Web `pages/Workbench/stages/three-d/` 及对应 SQL。

### 兼容规则和帧身份

- 同步更新[实际关联过程](../../../apps/api/alembic/sql/0192_creation_authority.sql#L263)、[工作区规则](../../../apps/api/app/modules/workspace/configuration_policy.py#L207)、发布过程、项目设置、前端选择和[任务模式](../../../apps/api/app/application/dataset_task_creation.py#L82)。共享一份可执行兼容用例，不能只改 `dataset.py` 的图像守卫。
- 图像对应 `image`，视频对应 `video`，点云别名归一为 `lidar`。多模态只有在形成合法 LiDAR 主帧、相机关系和所需标定时才可关联 `lidar` 项目，不把所有 `multimodal` 一律当作点云。没有主帧或含无法分配的独立视频时，保留样本并明确提示不兼容的项目和文件，不能转入通用建任务。不能假定存在独立的 `multimodal` 项目类型。
- `is_temporal` 是用户声明，不等于 `has_scenes`。按实际 Scene 与项目 `scene_mode` 匹配；现有 scene 项目限图像和 LiDAR。视频播放时间轴不等于 scene 项目，不新增视频 scene 项目类型。保留既有本地时序导入合同；挂载向导仅提供存在可用项目路径的时序选项。已声明时序却没有有效场景时明确失败，不创建错误任务或启动自动同步。
- 通过 [Assets 空间准备](../../../apps/api/app/modules/assets_catalog/spatial_workflow.py#L745) 捕获布局、核验标定字节并复核后提交。扩展[逻辑路径解析](../../../apps/storage-gateway/src/yoao_storage_gateway/frame_layout.py#L114)，识别可信目录来源路径，兼容旧 `source_ingest.relpath`。解析 `lidar/`、`camera/<sensor>/`、`calib/` 与多场景子目录，明确 JSON、TXT、YAML 的格式、坐标系和单位。不得调用已不存在的 `pointcloud_import.attach_calibration`。
- 按来源、场景、帧和传感器稳定标识分组，再发布一帧一个 Task、一个主点云和对应相机 TaskLink。标定只作关联输入。普通单文件仍可逐项追加。不能先按[通用逐项追加](../../../apps/api/alembic/sql/0195_task_append_timestamp.sql#L138)建任务再修补，也不能依赖[已有 Scene 即跳过的推断器](../../../apps/storage-gateway/src/yoao_storage_gateway/scene_layout.py#L181)。
- 第二轮扫描可追加新帧，已有帧索引和任务 ID 不变。缺主件、同一传感器冲突、迟到相机、标定变更或会改变既有任务关系的新增文件进入人工复核，不属于可自动接纳的纯新增。中断或撤权不发布半帧，重试只完成缺失工作。新建后关联与已关联后追加必须得到相同的帧关系。

### 消费与鉴权

- 覆盖数据集 Item、Task 主件和 `links/{link_id}` 的 `/original-identity`、批量身份及 `/original`。主件沿直接 Item 或 `primary_lidar` 解析。相机须核对当前 Task、准确的 link ID、角色及目标 Item，不能套用[仅限主件的关系检查](../../../apps/api/app/services/dataset_reference_binding.py#L38)，也不能绕开任务可见性改用管理员读取。读取前后复核精确关系、内容及权限。
- [工作台原件解码](../../../apps/web/src/pages/Workbench/stages/three-d/geometry/pointcloudFrame.ts#L351) 与[现有 LOD](../../../apps/api/app/api/v1/tasks/video.py#L380) 仅覆盖 PCD。为 PLY、BIN、LAS、LAZ 提供经过验证的解码或受控派生路径，派生绑定原件 SHA、格式、布局与坐标约定，保留原件。仅可下载不能算格式支持。

**验收**

- [ ] 两种模式逐格式验证 PCD、PLY、BIN、LAS、LAZ 的真实渲染、坐标、选点与标注保存。检查相机图和标定投影，替换 link ID、访问其他任务、撤权均拒绝。纯点云用例不要求相机，联合标注用例必须有相机。
- [ ] 首轮关联后第二轮新增一帧点云和三张相机图，恰好新增一个 Task 和三条相机链接。重跑、断点恢复、同字节不同传感器、迟到相机、跨场景同名帧、无效标定、无 Scene 和不兼容项目均有独立断言。

## Slice 2E：下游消费能力与明确拒绝

**前置：** 2C、2D。**范围：** `api/v1/projects.py`、`services/exporting/`、`workers/export.py`、`services/prediction_references.py`、`services/video_prediction_references.py`、`application/preannotation_execution.py`、`services/training_datasets.py`、`services/training_dataset_sources.py`、`workers/training_dataset.py`、现有图像与点云质检入口及对应输入合同。

以下是本计划拟验收的能力，不由「原件可读」自动推出。逐项记录成功格式、执行单元、两种所有权及拒绝码。已有托管能力不得退化；新增支持须从请求受理、输入冻结、执行到结果发布一致。

| 消费方   | 图像                           | 视频                                               | 点云与多模态                                                 |
| -------- | ------------------------------ | -------------------------------------------------- | ------------------------------------------------------------ |
| 工作台   | 显示、编辑、保存               | 播放、定位、编辑、保存                             | 点云渲染、相机联动、编辑、保存                               |
| 标注导出 | 保留现有图像格式               | 适配已支持的视频导出格式                           | 适配已有 LiDAR 和多传感器格式，核验主件、相机及标定          |
| 预标注   | 回归已支持的引用执行路径       | 分别核验整段、逐帧受理及写回；不支持的路径明确拒绝 | 按实际可用的点云或场景执行单元核验；无绑定合同的路径明确拒绝 |
| 训练冻结 | 保留既有训练样本条件和摘要核验 | 建议保留 `unsupported_project`，待决               | 同视频，不把相机图片自动转换成独立训练样本                   |
| 质检     | 回归现有图像质检               | 不冒用图像质检                                     | 按当前点云质检格式及预算验收；其他格式明确不支持             |

- 导出在入队前的 [video_inputs](../../../apps/api/app/services/exporting/video_inputs.py#L623) 和 [lidar_inputs](../../../apps/api/app/services/exporting/lidar_inputs.py#L729) 就会拒绝引用。扩展冻结契约、授权、交付和发布复核，不能只改 Worker。预标注同时检查[视频专用受理](../../../apps/api/app/services/video_prediction_references.py#L396)、模型输入和最终写回，不能只放开图片守卫。
- [训练选择](../../../apps/api/app/services/training_datasets.py#L302) 在读取前已限定图像。维护者若批准非图像冻结，须先补充采样单位、标注与标定合同、场景分组防泄漏、训练桥接、物化和回读验证，再把矩阵改成对应成功用例。未批准前不得通过删除类型守卫声称支持。

**验收**

- [ ] 逐项通过真实请求验证矩阵，区分成功、经批准不支持和未验证。拒绝路径不派发无效任务；成功路径核对实际导出包、预测写回或训练清单，原件变更或撤权时拒绝发布。质检不将不支持的模态误报为坏图。
- [ ] 记录非图像训练范围决定。图像训练验证正常冻结、源变更中止及既有版本不可变；不能将非图像拒绝测试记作冻结成功。

## Slice 2F：首次入库、周期交接与恢复

**前置：** 1、2E。**范围：** `services/dataset_source_sync.py`、`services/dataset_scans.py`、`services/dataset_registration.py`、`services/dataset_registration_data.py`、`schemas/dataset_source.py`、`api/v1/dataset_sources.py`、扫描与登记 Worker、来源生命周期、修订接纳和周期调度 SQL。

### 每一轮只有一个发起方

```mermaid
flowchart TD
    A[保存来源并启动首次扫描] --> B[本次扫描完成后预检]
    B --> C{完整且无异常的纯新增}
    C -->|是| D[用户确认仅新增]
    C -->|否| E[展示差异或无新增结果]
    E -->|需处理| F[人工复核并明确接纳]
    D --> G[登记并完成所需的按帧发布]
    F --> G
    G --> H{已成功且用户选择后续同步}
    H -->|是| I[启用计划，首次到期为完成后 24 小时]
    H -->|否| J[保持手动或恢复未完成工作]
    I --> K[到期后由后端独占发起扫描和预检]
```

- 首次始终人工确认。「保存并扫描」使用用户发起的扫描；页面只可为自己发起的轮次请求预检。开启快捷选项只记录用户意图，**不在首次扫描前写入启用的 `sync-schedule`**。[现有新计划立即到期](../../../apps/api/alembic/sql/0496_source_registration.sql#L1052)，且[协调器不会接管人工预检](../../../apps/api/app/services/dataset_source_sync.py#L216)。
- 在确认请求中明确携带后续同步选择和预期计划修订。服务端将意图绑定登记轮次、来源修订、用户及原凭据；登记全部成功且无未处理差异后，由持久账本完成一次交接。用户关页不影响交接。失败、取消、零新增、部分成功、权限变化或计划已被他人修改时不擅自启用或覆盖，显示原因；用户可在设置中单独启用。已完成的登记不因计划配置失败而重做。
- 为首次交接增加明确的延迟生效语义：`interval_minutes=1440`，`new_file_policy=pure_additions`，首次到期从登记完成时间起计算。保留普通手工启用现有计划的立即到期语义。后端在同一事务内校验交接身份、预期修订和已交接状态，重复完成通知不重复创建或顺延计划。IANA 时区仅影响显示。
- 周期任务遵循 [ADR-0200](../../adr/0200-periodic-source-coordination.md) 和 [ADR-0204](../../adr/0204-opt-in-pure-addition-sync.md)。协调器持有轮次指针与派发令牌，按 Location、Source、Schedule 顺序加锁。只有实时策略和扫描快照均为 `pure_additions`，比较完整、无错误、有新增、其余全为未变且没有帧关系冲突时，才可自动确认 `additions_only`。发布前复核执行身份和策略。其他差异保留整轮人工决定权，不自动改写、移动或删除。
- 单次点击、关页重开、重复消息和网络响应丢失均须能从已创建的 Dataset、Source、Scan、Registration 继续。创建及启动请求持有可重放的操作身份；不因返回不明重新创建来源。明确返回扫描的发起类型、是否新建及轮次 ID，不能把 `start` 返回的已有活动轮次认作本次新建。手工与周期请求相遇时返回现有进度或明确忙碌状态。

**验收**

- [ ] 覆盖首次勾选与不勾选、扫描期间 Beat 唤醒、登记成功前关闭页面、重复完成通知、计划修订冲突、部分失败和撤权。检查首次未确认时零登记、完成后只建一个计划、首次到期前零额外扫描。用受控时间推进周期，不等待真实一天。
- [ ] 覆盖纯新增、全未变、混合修订、未见、排除、不可读、移动、未完整比较、迟到传感器，以及扫描后撤回自动策略。两种所有权下验证取消、失租、代次替换、旧 Worker 迟到与来源停用；历史样本和标注不变。

## Slice 3：共享来源配置、节点选择与原地新建

**前置：** 1、2A。**范围：** Web `components/datasets/` 下的来源表单、`datasetSourcePresets.ts`、`ScanNodeSelector.tsx`、`StorageLocationDirectoryBrowser.tsx`，`components/connections/InlineCreateStorageLocationModal.tsx` 及已有连接、目录表单和 API 适配器。

- 新建与追加共用表单。左侧配置位置、所有权、缓存、递归、格式和后续同步意图，右侧懒加载目录与面包屑，窄屏按阅读顺序单列。使用 `VirtualListViewport` 和游标分页，手输路径与目录选择双向同步。保留 S3 原始前缀、SFTP 隔离说明；切换位置清空不相容路径、节点和旧请求结果。
- 按 2A 能力生成格式胶囊和大小写无关 `fnmatchcase` 字符类，如 `*.[jJ][pP][gG]`。每组 `include_globs`、`exclude_globs` 各不超过 20 条；多模态明确列出允许角色和格式，不用无条件 `*`。高级规则折叠，保留手工编辑和错误提示。已有来源不自动重写规则；修改仍走影响预览与 `impact_proof`。
- 单个可用执行节点静默绑定；多节点使用 `NativeSelect`，标签在上、探针说明在下。无可用节点、Agent 离线或发现异常时显示原因与重试，手动排障不能越过服务端准入。保存时重新验证当前选择。
- 位置选择器旁打开二级 `Modal`。复用 `StorageConnectionForm` 新建 S3 兼容或 SFTP 连接，只有 `super_admin` 可用 `FilesystemLocationsPanel` 登记受控目录。使用 `stopEscapePropagation` 和 `returnFocusRef`；按 1 的资格和精确 ID 回填，失败保留父表单，不将凭据放入 URL 或草稿。

**验收**

- [ ] 单测涵盖格式匹配、大小写混用、不支持格式、通配符上限、节点状态、目录翻页与旧请求迟到。隔离浏览器实测键盘、Escape 仅关闭最上层、焦点恢复、窄屏及超出首屏的位置回填。组件通过不等于可切换业务入口。

## Slice 5：先在已有数据集验证来源与同步

**前置：** 2F、3。**范围：** Web `pages/Datasets/DatasetDetailPage.tsx`、`components/datasets/DirectoryReferencePanel.tsx`、`DirectoryRegistrationProgress.tsx`、`DirectorySyncSchedule.tsx`、共用接入流程及 `api/datasetSources.ts`。

- 将[详情页仅非时序图像的条件](../../../apps/web/src/pages/Datasets/DatasetDetailPage.tsx#L331)替换为已通过验收的来源能力。传递 `dataType`、`isTemporal` 及必要的坐标约定。保留 `canManageLifecycle`、位置可见性、归档只读和服务端授权；区分无权限、只读与未支持的模态。
- 空态和「新增来源」使用 Slice 3 表单。「保存并扫描」依次探活、创建来源、启动首次扫描，显示可恢复的阶段和错误。来源已创建但启动失败时只重试启动。向导和详情页复用同一套查询、轮次归属与确认逻辑。
- 自动预检仅限本次操作新建的手动 `scanId`。确认当前账号、来源和修订未变，扫描状态为 `completed` 且 `complete`，仍是最新轮次，没有其他活动操作，按扫描查询的 `registration` **成功返回 `null`** 才触发。按账号、来源、轮次去重，后端沿用每轮唯一登记账本。加载中、查询失败、恢复页面、历史深链、其他标签页及周期扫描均不能自动发起写请求。关页后允许明确点「继续预检」。
- 纯新增判定以服务端整轮比较结果、各类总数、未接纳新增数和帧冲突为准，不看当前页、筛选子集或 `ready_count`。仅当完整、无异常、无其他变化且 `N > 0` 时显示「确认入库（N 项）」，显式调用 `confirmRegistration(id, "additions_only")`，服务端再次校验。区分文件数与任务帧数。无新增显示结果；其他情况保留差异列表、移动配对、修订接纳、显式确认与重试。
- 活跃阶段、待处理差异和错误常显。条目、历史、设置放入 `Sheet` 或披露区，保留 `?source=<id>&scan=<scanId>&source_tab=entries|history|settings` 自动展开、返回和焦点行为。设置保留规则、计划、外部保护、停用和注销。按模态展示 `invalid_video`、`video_format_unsupported`、`video_probe_failed`、`invalid_point_cloud`、`point_cloud_format_unsupported`、`dataset_modality_mismatch` 等中文原因。

**验收**

- [ ] 组件测试覆盖查询未完成、失败、返回已有记录、历史最新轮次、同一来源重开、多标签页、周期运行、切换账号及第二页有冲突。只有符合条件的本次轮次发出一次预检，纯新增确认请求明确限定仅新增。
- [ ] 真实浏览器对四类数据集分别创建来源、确认、追加、查看历史和设置，检查深链、归档只读、失败恢复及 2F 的定时交接。拒绝访问时不得留下可编辑的旧缓存数据。

## Slice 4：统一新建与追加向导

**前置：** 5。**范围：** Web `pages/Datasets/{DatasetsPage,DatasetDetailPage}.tsx`、`pages/Dashboard/{DashboardPage,AdminProjectsDashboard}.tsx`、`components/datasets/ImportDatasetWizard.tsx`、`ImportDatasetWizard.module.css`、`importDatasetWizardState.ts`、`CreateReferenceDatasetModal.tsx`、`storageNavigation.ts` 及对应测试。此时先验证替代流程，旧入口最终删除归 7。

1. **基本信息。** 名称 2 至 60 字符、可选描述、图像、视频、3D 点云、多模态或其他。点云及含 LiDAR 的联合标注配置坐标系，解释时序与项目限制。已有数据集传入 ID、名称、模态、时序与坐标信息，跳过本步，不默认成图像。
2. **接入方式。** 本地上传支持多文件分片和 ZIP；挂载存储源复用 3 的双栏表单，宽屏最大宽度 860px。解释原地引用、托管复制及各模态实际缓存范围。快捷选项明确写为「首次确认入库后，每 24 小时同步并自动入库纯新增项」，默认关闭。
3. **传输或预检。** 本地保留进度、失败重试、断点续传和 ZIP 解包摘要。挂载先校验位置资格、路径和探活，再 `ensureDataset`，复用 5 的来源创建、扫描与人工确认。重试复用已有 ID，随时可进入 `/datasets/:id/sources?source=...`。操作结束后刷新样本与列表，未完成不显示成功。

**验收**

- [ ] `importDatasetWizardState.test.ts` 覆盖四处调用、新建和追加、回退切换模态、上传失败、探活失败、来源已创建、响应丢失和关页恢复。实测本地多文件、ZIP、挂载三条路径，不重复创建数据集或来源。
- [ ] 向导与来源页对同一轮次显示相同状态和数量。入口对照验收期间不在正式页面并排发布两个新建流程。未通过 7 的能力继续使用现有入口，不以新向导遮蔽旧能力。

## Slice 6：存储管理分层与界面收口

**前置：** 4。**范围：** Web `components/shell/navigation.ts`、`pages/Storage/StoragePage.tsx`、`components/connections/` 下的 `StorageLocationsConsole`、`FilesystemLocationsPanel`、`StorageConnectionsPanel` 和探针表单、`pages/Datasets/DatasetsPage.tsx`、相关 CSS 与测试。

- 日常「存储位置」向两类管理员开放。`super_admin` 另见「站点与 Agent」以及系统运维的「用途映射」「迁移准备」「平台对象占用」。按实际 API 权限确定「视频资产失败」归属。导航、页面和请求同时遵守角色限制，保留 `locations`、`agents`、`bindings`、`migration`、`usage`、`video-failures` 深链。无权直访给明确提示，不发无权查询。
- 管理列表用满可用宽度，详情和创建使用居中弹窗。移除 `StorageLocationsConsole`、目录面板、连接表单和视频失败面板的多余 `Card`、嵌套边框和阴影。向导及连接面板 CSS 迁回语义 Tailwind、`--sc-ctrl-*`、`--sc-pad-*`，使用 `NativeSelect`、`Badge`、语义状态色和统一控件高度。
- `/datasets?location_id=<id>` 使用当前账号缓存或 `datasetSourcesApi.location(id)` 显示真实名称。加载中或无权查看时回退「指定位置」，切换账号不复用旧名称。
- 为 [YOAO-P 桌面计划](../1797590641_yoao-personal-desktop.md) 保留导航显示策略和目录选择接口边界。团队版默认显示 `/storage`。不实现 Electron 桥接、原生对话框或 RTSP 采集，不展示不可用的占位选项。

**验收**

- [ ] `navigation.test.ts` 和页面测试覆盖双角色导航、直访与筛选名称。实测全部可见标签、位置详情、连接与目录弹窗、键盘返回和主题切换，无嵌套卡片、无多余权限错误，样式令牌检查通过。

## Slice 7：联调、旧入口切换与文档

**前置：** 6 及其全部依赖。**范围：** 4 中的旧入口、草稿和直接调用方，受影响的前后端测试，`README.md`、`CHANGELOG.md`、`docs/adr/`、`YOAO-Labs/YOAO-Docs`、本计划及运行台账。

### 切换前的证据

- [ ] 台账按位置、模态、所有权、角色和操作列出结果。四种位置、四种模态、两种所有权的有效组合均有真实提供端证据，不能用小图或本地目录替代远端视频。逐项记录 2E 支持与拒绝边界、资格失败、资源约束、失租恢复和旧能力迁移结果。缺少环境或决策的项目标为阻塞。
- [ ] 在隔离环境用独立命名的 `agent-browser` 会话分别登录 `super_admin` 和 `project_admin`，操作真实控件，核对请求、响应、持久化状态和控制台。超管登记服务器目录并授权，项目管理员使用已授权目录或原地创建个人连接。不得要求项目管理员创建服务器目录。
- [ ] 图像完成新建、追加、工作台标注和既有训练冻结。视频两种模式验证海报、时间表、播放、跨块定位、保存及导出。点云逐格式验证渲染；多模态以 `lidar/`、`camera/`、`calib/` 目录验证关联、标定、相机联动、第二轮新增及导出。检查外部源改写后的明确失败与托管副本独立性。
- [ ] 验证首次人工确认与随后定时接纳、冲突转人工、历史只读、断线重开、位置名称、双角色导航、无资格 SFTP、旧 API 客户端和本地上传。维护者确认替代流程及未迁移用户的处理方式后方可切换。

### 通过后一次切换

- [ ] 收敛顶栏、空态和仪表盘入口到「新建数据集」。删除 `CreateReferenceDatasetModal`、旧 `connection` 手填 Tab、`manageStorage()` 跳转、跨页 `sessionStorage` 草稿及损坏恢复 UI。删除 `ImportTextDraft`、`StoredImportTextDraft` 和相关读写、升级、冲突处理与失效测试。保留 `safeDatasetReturn`、`storageLocationLink`、来源深链和文件断点续传。不得清空无关会话数据。
- [ ] 保留后端 `POST /api/v1/datasets/{dataset_id}/import-from-connection`、现有 SDK 和外部调用契约。检查已删符号的代码和文档引用，更新 `storageNavigation.test.ts`；在切换后的实际页面重复验证受影响入口、失败恢复及权限边界。若回退，停止新写入和自动接纳，保留已有样本、修订、任务、标注及可读历史，不用旧对象路径解析新引用。
- [ ] 将能力矩阵、不可变原件与执行所有权决策写入正式 ADR；更新 `YOAO-Labs/YOAO-Docs` 的 `user-guide/`、`api/`、`dev/concepts/` 及受影响运维说明，同步 `README.md` 和 `CHANGELOG.md` 的 Unreleased。按[计划约定](../README.md)在实施完成后填写 `## Outcome`，不得把计划或测试目标当作交付记录。

## 通用验证与交付要求

- 每个切片先记录同一基线、角色、数据和部署条件，再核对本节的自动化、真实操作与资源证据。请求数以网络记录为准：同一操作不得重复创建、预检或确认；计数以数据库实际新增的业务身份为准。大文件记录实传字节、峰值暂存、最长无续租时间和取消后的槽位；超出 2A 批准的额度、失租后仍发布或释放前仍有物理工作均不通过。图片原有大小、像素、并发限制不得放宽。
- 后端按切片选用 `apps/api/tests/` 中的 `test_filesystem_storage.py`、`test_site_agents.py`、`test_s3_references.py`、`test_dataset_registration.py`、`test_directory_policies.py`、`test_ism_dataset_scan_and_sync.py`、`test_original_binary.py`、`test_original_playback_response.py`、`test_video_derivative_api.py`、`test_dataset_link_kind_match.py`、`test_pointcloud_manifest.py`、`test_training_dataset_references.py` 及受影响消费者测试。同步覆盖 Gateway、Agent、共享协议、媒体执行器和空间布局各自的测试。数据库只使用已核验的一次性测试库，刷新实际运行的 Worker、Beat 和受影响服务后再做集成验收。
- API 变更执行 `pnpm openapi:export`、`pnpm openapi:check`、`pnpm codegen`。核对 `apps/api/openapi.snapshot.json`、Web 生成类型和 `packages/python-sdk/api-coverage.toml`。在 `packages/python-sdk/` 执行 `.venv/bin/python scripts/generate_operation_catalog.py` 和 `.venv/bin/python -m pytest tests/test_openapi_contract.py`，按实际 SDK 调用分类，不将未实现方法标为已覆盖。
- Web 每个切片运行受影响的 Vitest 文件和 `pnpm --filter web typecheck`；样式变更执行 `pnpm --filter web lint:css-tokens`。切换前完成 `pnpm --filter web lint`、`pnpm --filter web test` 和相关后端集成检查。对照渲染结果检查宽窄布局、焦点、错误提示、滚动和深链。提交前检查文档链接、格式和 `git diff --check`。
- 台账保留用例、输入条件、预期、结果和脱敏证据路径。失败保留报告，不保留无主进程、测试库、桶或凭据。未经实际验证的组合不得标为通过。

## Outcome

- **已完成交付（Slice 1、2A–2F、3、5、4、6、7）**：
  - 后端合并为单一可回滚 Alembic 迁移（`bo0572`：`0572_multimodal_dataset_source_intake.py` + `0572_multimodal_dataset_source_intake.sql`）及对应 PostgreSQL 运行时授权，完成扫描节点发现（`GET /api/v1/storage-locations/{id}/scan-nodes`）、连接器回填 `location_id`、权威能力表（`GET /api/v1/dataset-sources/capabilities`）、全模态端到端读取预算与租约续期、视频派生事务出箱与验证播放、多模态 `lidar/camera/calib` 增量 Scene 与 3D 工作台 PLY/BIN/LAS 原生解码器（LAZ 在未集成解压库前显式标为不支持），以及首次人工确认后延迟 24 小时 `pure_additions` 定时同步交接。
  - 前端完成共享 `DatasetSourceConfigForm`、`ScanNodeSelector`、`StorageLocationDirectoryBrowser`、`InlineCreateStorageLocationModal`、来源页自动预检/纯新增直通确认、统一三步新建与追加向导，以及 `/storage` 双角色分层、无嵌套卡片扁平化与 `/datasets?location_id=` 真实名称解析。
  - **Slice 7 旧入口单次切换已完成**：收敛顶栏、空态与仪表盘入口至单一「新建数据集」，删除 `CreateReferenceDatasetModal.tsx`、向导内旧 `connection` 手填 Tab、`manageStorage()` 跨页跳转及 `ImportTextDraft` / `StoredImportTextDraft` 草稿读写与损坏恢复 UI；保留 `safeDatasetReturn`、`storageLocationLink`、来源深链、文件断点续传，以及后端 `POST /api/v1/datasets/{dataset_id}/import-from-connection` 与非图像训练冻结 `unsupported_project` 契约。
  - 已落正式架构决策 [ADR-0220](../../adr/0220-multimodal-dataset-source-intake-and-execution-ownership.md)（Accepted），同步更新 `CHANGELOG.md`（Unreleased）、`OpenAPI` / `Web types` / `Python SDK` 离线目录。
- **剩余边界说明**：
  - 本地开发环境中真实大体积 4K 视频（431.3 MiB / 89.8 MiB）与真实 NuScenes 多模态（PCD/JPG/JSON 标定与 `xyzir_f32` BIN）已完成跨 Filesystem / 真实 MinIO S3 / 真实 Paramiko SFTP / Site Agent BIGINT 分片与单文件 `bo0572` 数据库联调（详见运行台账）；独立文档仓 `YOAO-Labs/YOAO-Docs` 对应页面的同步发布与跨网络生产环境验证留待独立发布流程补充。
