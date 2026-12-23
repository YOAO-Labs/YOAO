# 格式适配器统一注册表：COCO / YOLO 等内置格式插件化

- **状态：** 全部切片 0–6 已完成并验收通过；决策 A/B/C 已落地并沉淀至 [ADR-0218](../../adr/0218-format-adapter-unified-registry-and-v2-protocol.md)
- **范围：** 标注导入、预测导入、项目 / 批次 / 数据管理器导出的格式选择与执行路径；不含训练数据集冻结的格式协商
- **依据：** [ADR-0188](../../adr/archive/0188-format-adapter-extension-point.md)、外部仓库 `YOAO-Plugins/plugins/format-adapter/labelme-json`、`Plugin-SDK/packages/python/src/yoao_plugin_sdk/format_adapter`

## 1. 目标

COCO、YOLO 与第三方格式走同一条路径：同一份描述符、同一个注册表、同一个执行接口、同一套前端 UI。新增一个格式时，不改平台前端，也不改导出打包代码。

## 2. 现状（已核对代码）

格式目前分散在四套并行实现中，每套各有一份格式清单：

| 路径                                                                                                                           | 格式来源                                                                                                                                                    | 插件格式是否可用                                                   |
| ------------------------------------------------------------------------------------------------------------------------------ | ----------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------ |
| 标注导入向导 [MaskFormatImportWizard.tsx](../../../apps/web/src/components/mask-formats/MaskFormatImportWizard.tsx)               | 动态，`GET /projects/{id}/mask-formats`，合并内置与活跃插件（[dynamic_registry.py](../../../apps/api/app/services/mask_formats/dynamic_registry.py#L85-L104)） | 能出现在列表中并完成导入；`option_schema` 不渲染，插件选项无法填写 |
| 项目导出 [ExportModal.tsx](../../../apps/web/src/pages/Dashboard/ExportModal.tsx#L44-L158)                                        | 前端硬编码 `IMAGE/VIDEO/LIDAR_OPTIONS`，`ExportTarget` 为封闭联合类型（[projects.ts](../../../apps/web/src/api/projects.ts#L108-L129)）                        | 不可用                                                             |
| 数据管理器导出 [DataManagerTaskActions.tsx](../../../apps/web/src/pages/Projects/data-manager/DataManagerTaskActions.tsx#L32-L60) | 另一份硬编码子集                                                                                                                                            | 不可用                                                             |
| 预测导入 [PredictionImportWizard.tsx](../../../apps/web/src/components/predictions/PredictionImportWizard.tsx#L280-L341)          | 硬编码 native_json / coco / yolo，后端独立解析器 [predictions_import.py](../../../apps/api/app/services/predictions_import.py#L726-L1111)                      | 不可用                                                             |

后端导出同样是硬编码分支：[packaging.py](../../../apps/api/app/services/exporting/packaging.py#L160-L208) 的 `IMAGE_EXPORT_TARGETS` 等集合，以及 `if target == "coco"` / `"yolo-seg"` 分支。

### 2.1 已确认的缺陷

1. **插件导出未接通。** `FormatAdapterHttpClient.render_export`（[format_adapter_security.py](../../../apps/api/app/modules/labeling/format_adapter_security.py#L516)）没有任何调用方。`RemoteFormatAdapter.preflight_export` 委托给 `LegacyPackagingAdapter`（[remote_adapter.py](../../../apps/api/app/services/mask_formats/remote_adapter.py#L319-L332)），而 `clean_export_targets` 拒绝插件 `format_id`。labelme-json 声明了 `export` 能力，实际无法导出。
2. **治理弹窗文案不实。** [PluginGovernanceDetailModal.tsx](../../../apps/web/src/pages/PluginMarket/PluginGovernanceDetailModal.tsx#L826-L828) 写明“启用后自动注入项目导入向导与导出弹窗”，导出一半不成立。
3. **`option_schema` 有两种形状。** 内置描述符用扁平字典（`{"overlap_policy": {...}}`，[catalog.py](../../../apps/api/app/services/mask_formats/catalog.py#L59-L96)），插件用 `{"type": "object", "properties": ...}`（[format_adapter_contract.py](../../../apps/api/app/modules/labeling/format_adapter_contract.py#L250-L261)）。前端无法用一个渲染器同时处理两者。
4. **COCO / YOLO 解析各实现两次。** `image_adapters._parse_coco` / `_parse_yolo` 与 `predictions_import.import_coco` / `import_yolo` 互不复用。

### 2.2 前端插件能力边界

现有插件不注入任何前端代码。仓库中没有远程 JS、iframe、模块联邦或动态 `import()`。`ui_theme` 与 `workbench_preset` 只下发声明式数据（CSS token、快捷键映射）。格式插件只能通过描述符中的 `display_name`、`media_types`、`capabilities`、`option_schema` 影响 UI。

## 3. 目标架构

### 3.1 一个描述符（数据形状）

```python
class FormatDescriptor:                 # 取代 MaskFormatDescriptor
    format_id: FormatId                 # ^[a-z][a-z0-9_-]{1,63}$
    label: str
    description: str | None
    group: str | None                   # "yolo" → 前端把 yolo-det / obb / seg 收成一组
    group_label: str | None
    group_description: str | None
    source_tier: Literal["builtin", "official", "third_party"]
    runtime: Literal["in_process", "remote"]
    media_types: frozenset[MediaType]
    import_capability: FormatImportCapability | None   # None = 不支持，取代三布尔；避免 import 关键字冲突
    export_capability: FormatExportCapability | None
    required_by: frozenset[str]         # 例如 "training:ultralytics-yolo"；非空则不可停用
    # 内部支持 media_overrides，按项目模态在 to_out(media_type=...) 时解析，线协议保持扁平

class FormatImportCapability:
    targets: list[Literal["annotations", "predictions"]]
    accept: list[str]                   # [".json"] / [".zip"]，前端直接作为 <input accept>
    options: JsonSchemaObject           # 统一由 validate_option_schema 校验（禁用保留字 overwrite）
    host_panels: list[str]              # 宿主面板，例如 "prediction_default_image_size"

class FormatExportCapability:
    options: JsonSchemaObject           # 统一由 validate_option_schema 校验
    includes_media: bool                # 是否需要宿主把原图写进包
    delivery: Literal["async_zip", "sync_download"]
    host_panels: list[str]              # 宿主自带面板，例如 "video_frame_mode" / "lidar_camera_role" / "lidar_preflight"
    supports_task_selection: bool       # 供数据管理器选任务导出校验与筛选
    ui_visible: bool                    # False 隐藏兼容别名 yolo 与同步独享 voc
```

导入与导出各带一份 `options`，因为同一格式两个方向的参数不同（例如 youtube-vos 只有导入需要 `sparse_gap_policy`）。

### 3.2 一个执行接口

```python
class FormatAdapter(Protocol):
    descriptor: FormatDescriptor
    async def parse_import(self, host, *, project, staged, options, target) -> ParsedBatch
    async def render_export(self, host, *, project, scope, options) -> AsyncIterator[ExportEntry]

ExportEntry = ExportFile(path, bytes) | MediaRef(path, task_id)   # MediaRef 由宿主复制原图
```

预检、收据、原子提交、恢复、取消继续由宿主持有（ADR-0188 已保证），适配器只做“字节 ↔ 规范标注”的纯转换。`packaging.py` 中的格式分支迁入各内置适配器的 `render_export`，打包代码只剩一个循环：解析描述符，调用适配器，写条目。

### 3.3 前端：一次改造，之后不再按格式改

- 四处格式选择全部读 `GET /projects/{id}/formats?direction=import|export&target=...`，删除前端硬编码清单与 `ExportTarget` 联合类型（改为 `FormatId` 字符串）。
- 选项统一用现有 [SchemaForm](../../../apps/web/src/pages/Workbench/components/SchemaForm/index.tsx) 渲染 `options`，删除 `formatId === "indexed-png"` 一类分支。
- 宿主面板（激光雷达相机角色、激光雷达预检）按 `host_panels` 声明挂载，不按 `format_id` 判断。
- 按 `group` 分组展示，`description` 作为选项下方提示，`accept` 驱动文件选择框。

## 4. 待维护者确认的决策

### 决策 A：COCO / YOLO 以哪种形态成为插件

| 方案                    | 做法                                                                                                | 代价                                                                                                                                                        |
| ----------------------- | --------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **A1 内置插件（推荐）** | 与第三方插件共用描述符、注册表、接口与 UI；在 API 进程内运行；插件市场按 `source_tier=builtin` 展示 | 不能独立于平台发版                                                                                                                                          |
| A2 外置容器             | 迁到 YOAO-Plugins，经 HTTP 协议调用                                                                 | 受 16 MiB 请求上限约束（ADR-0188），GB 级 COCO 数据集需要先做流式暂存协议；训练依赖 YOLO 导出，插件停用或宕机会使在线学习不可用；每次导入多一次 base64 往返 |
| A3 两者兼得             | 转换逻辑抽成纯函数库，平台进程内调用，同一份代码也可打包成容器                                      | 多一个需要发版的库                                                                                                                                          |

**已定：A1。** 维护者选择内置插件。若之后需要独立发版，可在 A1 完成后升级到 A3，不必返工。

### 决策 B：插件是否可以注入前端代码

**已定：格式插件不允许注入前端代码。** 插件 JS 与平台同源运行，可读取 `localStorage` 中的用户令牌（[useVerifiedImage.ts](../../../apps/web/src/hooks/useVerifiedImage.ts#L219)），且需要放宽 `script-src`（[nginx.conf](../../../infra/docker/nginx.conf#L33)）；ADR-0188 明确插件不得获得用户凭据。第 3.1 节的声明式字段（`group`、`description`、`accept`、`options`、`host_panels`）足以覆盖现有全部格式的 UI。

前端代码扩展留给将来单独的扩展点，不经过格式适配器。按对前端的需求，插件分三档：

| 档位             | 例子                                                                                                                                                | 前端机制                                                                                           |
| ---------------- | --------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------- |
| 只需配置表单     | 格式、推理、训练器、通知、存储连接器、Webhook、服务端质检                                                                                           | 平台按 JSON Schema 渲染表单（现有能力）                                                            |
| 声明式工作台扩展 | 工具栏按钮调用 HTTP（[取经文档 §3.4](../../../ROADMAP/2026-05-18-cvat-labelstudio-inspiration.md#L145-L160) 的“智能贴边”）、平台固定组件展示服务端结果 | 平台渲染，插件不运行代码                                                                           |
| 必须运行插件代码 | 新几何类型（[长期战略 L6.3](../../../ROADMAP/2026-05-12-long-term-strategy.md#L140)）、DICOM / 音频 / 时序 / 文本查看器、浏览器端实时交互工具          | 查看器与面板用独立源沙箱 iframe；纯计算用 Worker 内 WASM；画布工具需同源 JS 模块，仅限官方签名插件 |

第三档的触发条件沿用长期战略 L6：第三个外部客户或第一个集成商。届时以新的 `extension_point`（例如 `workbench_tool`、`media_viewer`）单独设计信任模型，本计划不预留框架。

### 决策 C：插件协议版本

**已定：推迟到切片 6。** 内置格式在进程内声明描述符，不经过 HTTP 协议，切片 0–5 不需要升级协议。v1 插件按以下规则映射到新描述符：`option_schema` 同时用于导入和导出，`description` 取自注册记录，`accept` 为空表示不限制文件类型，`group` 为空。

只有当第三方插件需要与内置格式同等的 UI（分方向选项、文件类型、分组），或导出包需要包含原图时，才发布 `yoao-format-adapter/v2`。新字段必须换版本号，原因是 v1 的全部协议模型都是 `extra="forbid"`（[format_adapter_contract.py](../../../apps/api/app/modules/labeling/format_adapter_contract.py#L437-L440)）：新插件把新字段发给旧平台会注册失败，且错误信息不指向版本不匹配。平台在 v2 发布后继续接受 v1。

## 5. 切片

每个切片单独可验证、可合并。

### 切片 0：接通插件导出，修正文案

- `clean_export_targets` 改为查动态注册表；导出 worker 对 `runtime="remote"` 的格式调用 `render_export` 并校验返回路径与字节预算。
- `ExportModal` 追加读取动态清单中的插件格式（此时内置格式仍用硬编码，切片 2 再统一）。
- **验收：** 本地部署 labelme-json，在浏览器导出弹窗中选择它，下载的 zip 内容可被 LabelMe 打开；停用插件后导出弹窗不再列出它。

### 切片 1：统一描述符与 `options` 形状

- 引入 `FormatDescriptor`，内置扁平 `option_schema` 迁移为 JSON Schema 对象，拆分导入 / 导出两份选项。
- `GET /projects/{id}/formats` 返回新描述符；旧 `mask-formats` 端点由前端迁移后在同一切片删除。重新生成 OpenAPI 快照与 SDK 分类。
- **验收：** API 测试断言每个内置格式都有合法描述符；`option_schema` 校验器同时作用于内置与插件。

### 切片 2：前端改为描述符驱动

- `ExportModal`、`DataManagerTaskActions`、`MaskFormatImportWizard`、`PredictionImportWizard` 读同一端点，选项用 SchemaForm 渲染，宿主面板按 `host_panels` 挂载。
- 删除前端硬编码格式清单与按格式分支。
- **验收：** 浏览器中逐一导出全部内置格式，选项与现状一致；接入 labelme-json 后，导入与导出均能填写其 `ignore_unsupported_shapes` 选项。

### 切片 3：导出打包迁入适配器

- `packaging.py` 中 COCO、YOLO、VOC、PNG 掩码等分支迁入对应适配器的 `render_export`；打包代码只保留统一循环。
- **验收：** 以迁移前的导出包作为基线，逐格式比对迁移后的 zip（文件清单与标注内容一致）；训练数据集冻结仍能产出 `ultralytics-yolo` 包。

### 切片 4：预测导入并入注册表

- COCO / YOLO 预测导入改用适配器的 `parse_import(target="predictions")`，删除 `predictions_import.py` 中的重复解析器。
- **验收：** 现有预测导入测试全部通过；同一份 COCO 文件分别作为标注与预测导入，几何一致。

### 切片 5：插件市场展示内置格式

- 插件市场列出内置格式（`source_tier=builtin`），可停用；`required_by` 非空的格式（YOLO 检测 / 分割）显示为不可停用并说明原因。
- **验收：** 停用 VOC 后，导入、导出列表均不再出现；YOLO 的停用按钮不可点击。

### 切片 6（按需）：插件协议 v2

- `/setup` 新增 `description`、`group`、`import.accept`、`import.options`、`export.options`；`/export/render` 响应新增 `media_layout`，由宿主按声明把原图写入导出包。平台同时接受 v1 与 v2。
- Plugin-SDK 增加 v2 模型；labelme-json 升级到 v2。
- **触发条件：** 出现需要上述字段的第三方格式插件。
- **验收：** labelme-json v2 在导入、导出弹窗中分别只显示各自方向的选项；v1 版本的 labelme-json 仍可注册并使用。

## 6. 不做

- 不把 COCO / YOLO 迁出平台进程。
- 不做插件前端代码注入。
- 不改训练数据集冻结的格式协商（`training_runs.py` 的 `ultralytics-yolo` 契约），只保证它依赖的格式不可停用。

## 7. 文档

- ADR：新增一份，记录决策 A/B/C，补充 ADR-0188 的导出线协议；切片 6 落地时补充 v2 字段。
- `YOAO-Labs/YOAO-Docs`：`user-guide/` 的导入导出页面、`dev/` 的格式插件开发指南；`api/` 同步新端点。
- `CHANGELOG.md`：切片 0 记为 Fixed（插件导出不可用），切片 2、5 记为 Changed。
- 外部仓库：切片 0 在 Plugin-SDK 增加 `render_export` 响应模型；切片 6 增加 v2 描述符模型并升级 labelme-json。

## 当前状态

- **切片 0（已完成）：** 已接通图像项目的格式插件导出（后端动态目标校验、冻结版本绑定与校验、`/export/render` 调用、延迟媒体与大小写折叠冲突防护、栅格 Mask 预检告警、Compose 导出与导入 Worker 透传 `FORMAT_ADAPTER_*` 环境变量、前端 `ExportModal` 动态追加插件选项与治理弹窗文案修正），并同步更新 `CHANGELOG.md`、`YOAO-Docs` 与 `Plugin-SDK` Python 导出模型。
- **切片 1（已完成）：** 引入统一 `FormatDescriptor`（`FormatImportCapability` / `FormatExportCapability`，共用 `validate_option_schema` 校验，内置 22 种格式完成分方向 JSON Schema `options`、`accept`、`group`、`host_panels`、`supports_task_selection`、`ui_visible`、`required_by` 与模态覆写迁移；非图片项目隐藏远程插件导出能力并在导出预检拒绝），以 `GET /projects/{id}/formats?direction=&target=` 取代旧 `GET /projects/{id}/mask-formats`，同步更新 OpenAPI 快照、Python SDK 与前端调用方。
- **切片 2（已完成）：** 后端为项目/批次/Data Manager 导出与导出预检补齐按格式 `format_options` 校验透传（`validate_option_values`、`resolve_export_format_options`），禁止插件 `option_schema` 声明保留字段 `overwrite`，`coco` 导入能力新增 `host_panels: ["prediction_default_image_size"]`；前端 `SchemaForm` 支持整数枚举与无默认值控件同步，`ExportModal`、`DataManagerTaskActions`、`MaskFormatImportWizard`、`PredictionImportWizard` 全部移除硬编码格式清单与按格式分支，统一由 `/formats` 描述符驱动。
- **切片 3（已完成）：** 在 `mask_formats/contracts.py` 引入纯导出契约（`ExportAnnotationRecord`、`ExportImageTask`、`ExportFileEntry`、`ExportRenderContext`、`ExportArchiveSink`、`FormatExportHost` 与 `MaskFormatAdapter.render_export`），将全部图像导出格式（`coco`、`yolo`/`yolo-det`/`yolo-obb`/`yolo-seg`、`voc`、`native_json`、`label-studio-brush`、`binary-png`、`indexed-png`）迁入纯模块 `mask_formats/image_export.py`，并使 `RemoteFormatAdapter.render_export` 实现同一接口；抽取纯模块 `utils/raster_mask_rle.py` 与 `modules/labeling/video_export_scope.py`，通过 AST 边界守卫（`test_mask_format_boundary.py`）锁定全部 11 个纯 `mask_formats` 模块零 ORM/存储/exporting 依赖；新增 `services/exporting/export_host.py`（`SqlAlchemyExportHost`、`ZipExportSink`、`resolve_image_export_adapters`、`run_export_adapter`），`packaging.py` 图像导出收口为统一单循环并删除 `plugin_export.py`，`ExportService.export_voc` 委托给 `voc` 适配器。
- **切片 4（已完成）：** 在 `mask_formats/contracts.py` 与 `runtime.py` 引入纯解析契约（`ParsedImportBatch` / `ParsedImportRecord` / `ParsedImportShape` / `ParsedImportError`、`FormatHostPort.resolve_task_by_stem` / `resolve_video_frame_count` 及 `MaskFormatAdapter.parse_import`）；新建纯模块 `mask_formats/image_parsers.py` 统一 COCO 与 YOLO 解析（含 `normalize_file_stem_path`、`parse_coco_import`、`parse_yolo_import`、混合 OBB 按几何分组与 `__MACOSX` 过滤），`image_adapters._parse_coco` / `_parse_yolo` 改调同一底层解析器并移除对 `predictions_import` 的反向依赖，`NativeJsonAdapter.parse_import` 实现原生 JSON 预测解析并按记录切片 `mask_objects`；`predictions_import.py` 收口为统一宿主入口 `import_predictions(...)` 并删除重复的 `import_native_json` / `import_coco` / `import_yolo` 及私有解析器，`api/v1/predictions.py` 改走动态注册表校验（远程插件先验目标再解凭据、按 `host_panels` 门控默认尺寸）并迁移 `scripts/seed_coco8.py`，同步 OpenAPI 快照与 SDK 目录，AST 守卫纳入 `image_parsers.py` 并封禁 `predictions_import` / `annotations_import`。
- **切片 5（已完成）：** 新增前向 Alembic 迁移 `bo0559`（`yoao_labeling_v1.builtin_format_states` 与 3 个 `SECURITY DEFINER` 能力函数，同步接入 `infra/docker/m2b-runtime-grants.sql`、`ordinary-runtime-verify.sql` 与 `assembly/modules/labeling.py`），并在 `dynamic_registry.py`、`mask_formats.py`、`service.py`、`mask_format_import.py`、`annotations.py`、`predictions.py`、`export_host.py` 与 `packaging.py` 全面封堵已停用内置格式；`/admin/format-adapters`、`/plugins/catalog-status` 与 `/plugins/instances` 动态输出全部 22 种 `source_tier=builtin` 内置格式及 `required_by` / `can_disable` / `disable_blocker_reason`（停用 `yolo-det` / `yolo-seg` 返回 409 `builtin_format_required`，退役/探活返回 409，项目管理员可通过 `/start` 重新启用已停用内置格式）；前端插件市场新增动态「内置格式」分区与「平台内置 / 进程内内置」筛选器，零硬编码格式清单，对训练必需格式禁用开关并展示原因，停用/启用后联动刷新项目 `/formats` 缓存。
- **切片 6（已完成）：** 新增前向 Alembic 迁移 `bo0560`（为 `yoao_labeling_v1.format_adapter_plugins` 扩展 `format_group` / `group_label` / `group_description` / `import_spec` / `export_spec` 列，保留内置分组 `yolo`，原地更新 4 个既有 `SECURITY DEFINER` 函数保持最小权限）；平台在 `format_adapter_contract.py`、`format_adapter_security.py`、`format_adapter_plugins.py`、`plugin_url_inspector.py`、`dynamic_registry.py` 与 `remote_adapter.py` 同时支持 `yoao-format-adapter/v1` 与 `yoao-format-adapter/v2`（`/setup` 支持 `description`、`group`/`group_label`/`group_description`、`import.accept`/`import.options`、`export.options`/`export.includes_media`，校验 v2 清单与 `/setup` 双向规格一致并按方向隔离与补全默认值）；`/export/render` v2 支持 `media_layout: [{task_id, path}]`，在 `image_delivery.py` 与 `export_host.py` 新增宿主 `read_media` / `copy_task_media` 与落盘前预算及路径碰撞校验，由宿主安全流式嵌入原图至导出 ZIP；前端 `PluginGovernanceDetailModal` 补齐 v2 分组、`accept` 与分方向选项徽章展示并更新官方目录 `labelme-json` 条目；配套仓库 `Plugin-SDK`（Python/JS v2 模型与清单校验）与 `YOAO-Plugins`（`labelme-json` 升级至 `2.0.0` / `yoao-format-adapter/v2`，支持 `include_images` 触发 `media_layout`）及 `ADR-0218` / `YOAO-Docs` 同步完成。
- **验证：**
  - 主仓后端 9 组测试 **194/194 通过**（含 `test_format_adapter_v2.py` 15 项覆盖 v1/v2 契约、双向选项隔离、清单一致性、`media_layout` 托管与引用原图嵌入、预算前置拦截与碰撞拒绝、`test_builtin_format_governance.py` 与 `test_mask_format_boundary.py` AST 守卫），`scripts/tests/test_grant_sql.py` **30/30 通过**，`scripts/alembic_migration_policy.py`（`bo0560`）、`pnpm openapi:check`、`ruff`、`pnpm lint:comments` 全部通过；
  - Python SDK 3 组测试 **24/24 通过**；外部 `Plugin-SDK` Python **60/60 通过**、JS **5/5 通过** + `tsc --strict` 通过；外部 `YOAO-Plugins` `labelme-json` **3/3 通过**并完成跨 Python/JS SDK 契约互检；
  - 主仓前端全量 Vitest **426/426 文件（3,229/3,229 用例）通过**，`typecheck`、`lint:css-tokens` 零错误；
  - 实库完成 `bo0558 -> bo0559 -> bo0560` 迁移（含 `downgrade -> upgrade` 往返与受限角色 `yoao_dev_app` 权限验证）并重启 Celery Workers；实机注册 `labelme-json` v2 与 v1 兼容服务，经真实 Celery Worker 验证 v2 `include_images=true` 导出包内嵌全部 8 张 COCO8 原图及匹配 `imagePath`、v1 导出兼容正常，浏览器实测导入向导仅展示 `ignore_unsupported_shapes` 且限制 `.json`、导出弹窗按 `LabelMe` 分组仅展示 `include_images`、插件治理详情页展示分组与分方向徽章、无嵌套卡片且控制台零报错。
- **下一步：** 全部 7 个切片（0–6）均已闭环验收。

## Outcome

- Landed scope: 切片 0–6 全部落地，完成图像格式插件导出、统一 `FormatDescriptor` 与 `GET /projects/{id}/formats`、纯导出/纯解析模块隔离与 AST 守卫、内置格式治理状态（`bo0559`）以及 `yoao-format-adapter/v2` 与宿主流式媒体嵌入（`bo0560`）。
- Release milestone: Not yet determined
- User & Developer documentation: `YOAO-Labs/YOAO-Docs`（导入导出与格式插件文档）、`Plugin-SDK`（v2 契约与清单校验）、`YOAO-Plugins`（`labelme-json` 2.0.0）
- ADR: [docs/adr/0218-format-adapter-unified-registry-and-v2-protocol.md](../../adr/0218-format-adapter-unified-registry-and-v2-protocol.md)
- CHANGELOG: Unreleased entries added
- Remaining work: 无阻塞项；后续内置格式家族归并由 `1797828693_builtin-format-families.md` 承接。
