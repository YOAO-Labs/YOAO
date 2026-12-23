# 0218 — 格式适配器统一注册表、内置格式治理与 v2 线协议

- **Status:** Accepted
- **Date:** 2026-12-16
- **Deciders:** 项目维护者确认决策 A/B/C 并批复切片 0–6 落地
- **Supersedes:** —（补充并扩展 [ADR-0188](archive/0188-format-adapter-extension-point.md) 的导出线协议、内置格式统一模型与 `yoao-format-adapter/v2`）

## Context

[ADR-0188](archive/0188-format-adapter-extension-point.md) 建立了外部格式适配器扩展点（`yoao-format-adapter/v1`）与纯值对象导入边界，但平台内格式能力仍分散在四套并行实现中：标注导入向导、项目导出弹窗、数据管理器选任务导出与预测导入各自维护独立的格式清单与解析/打包分支，外部格式插件声明的 `export` 能力未接通、扁平与 JSON Schema 两种 `option_schema` 并存、COCO/YOLO 在标注导入与预测导入中各实现一份解析器。

落地统一架构前需明确三项基础决策：

| 决策项                            | 选定方案                                                                                                                                       | 放弃方案与主要代价                                                                                                                |
| --------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------- |
| **A. COCO / YOLO 等内置格式形态** | **A1 进程内内置插件**（`source_tier=builtin`, `runtime=in_process`），与外部插件共用描述符、注册表、执行契约、前端 UI 与插件市场治理           | A2 外置容器受 16 MiB 单次请求上限、base64 往返与在线学习 `ultralytics-yolo` 可用性风险制约；A3 独立发版库可在后续需要时无返工演进 |
| **B. 格式插件前端扩展能力**       | **禁止格式插件注入前端代码**，全部 UI 通过声明式描述符字段（`group`、`description`、`accept`、`options` JSON Schema、`host_panels`）驱动       | 允许同源插件 JS 会暴露用户令牌并放宽 CSP `script-src`，违反 ADR-0188 凭据隔离边界；高交互工作台扩展留待后续独立扩展点             |
| **C. 外部格式插件协议升级**       | **双版本兼容**：保留 `yoao-format-adapter/v1` 完整兼容，新增 `yoao-format-adapter/v2` 承载分方向选项、文件类型、分组与 `media_layout` 原图嵌入 | v1 全部模型均为 `extra="forbid"`，直接加字段会破坏既有插件与平台互通                                                              |

## Decision

### 1. 统一描述符与描述符驱动 UI

- 所有 22 种进程内内置格式与活跃外部格式插件共享 `FormatDescriptor`（`apps/api/app/services/mask_formats/contracts.py`），以 `GET /api/v1/projects/{project_id}/formats?direction=import|export&target=annotations|predictions` 取代旧 `mask-formats` 列表端点。
- `import_capability`（`targets`、`accept`、`options`、`host_panels`）与 `export_capability`（`options`、`includes_media`、`delivery`、`host_panels`、`supports_task_selection`、`ui_visible`）统一使用抗 ReDoS 封闭 JSON Schema 子集 `validate_option_schema`（禁止声明保留字段 `overwrite`）。
- 前端项目导出弹窗、数据管理器选任务导出、标注导入向导与预测导入向导由描述符生成格式清单，预测向导在新变体可用时隐藏旧 YOLO 别名，统一通过 `SchemaForm` 渲染选项并按 `host_panels` 挂载宿主专用面板；导出请求与预检支持按目标透传 `format_options`。

### 2. 统一纯导出与预测导入执行边界

- 全部图像内置导出格式迁入纯模块 `apps/api/app/services/mask_formats/image_export.py`，COCO / YOLO 标注与预测解析统一收口至纯模块 `apps/api/app/services/mask_formats/image_parsers.py` 与 `NativeJsonAdapter.parse_import`，`apps/api/app/services/exporting/packaging.py` 图像导出收口为单循环，经 `SqlAlchemyExportHost`、`ZipExportSink` 与 `RemoteFormatAdapter.render_export` 统一执行。
- `apps/api/tests/test_mask_format_boundary.py` 以 AST 守卫锁定全部纯 `mask_formats` 模块零导入 `sqlalchemy`、`app.db.models`、`exporting`、`predictions_import` 与 `annotations_import`。

### 3. 插件市场内置格式治理（迁移 `bo0559`）

- 在 `yoao_labeling_v1` schema 下新增 `builtin_format_states` 表与 3 个 `SECURITY DEFINER` 函数（`list_builtin_format_states`、`get_builtin_format_state`、`transition_builtin_format_state`），无记录默认 `active / revision=1`。
- `/api/v1/admin/format-adapters`、`/api/v1/plugins/catalog-status` 与 `/api/v1/plugins/instances` 按 `group` 或单独的 `format_id` 输出 11 个内置家族；停用后立即从 `/formats` 隐藏并在导入、预测导入、同步/异步导出与 Worker 执行期全路径阻断，历史标注保持可读。
- `required_by` 非空的格式（当前为在线学习 `training:ultralytics-yolo` 依赖的 `yolo-det` 与 `yolo-seg`）停用时返回 `409 builtin_format_required`，内置格式退役与探活返回 `409`。
- 家族以已有目标作为管理 ID。YOLO、COCO、MOTChallenge 分别使用 `yolo`、`coco`、`mot`，PNG Mask 和 YOAO 原生 JSON 使用 `indexed-png`、`native_json`。目录和管理记录的 `variants` 列出子目标、模态和能力。兼容别名 `yolo` 不作为变体，`voc` 仅保留旧接口。项目按模态、方向和导入类型过滤具体目标，保留每个目标的独立选项、预检、回执与打包逻辑。
- 任一成员受训练保护时，整个家族始终启用，包括历史上停用过的 YOLO 别名。其他家族任一成员停用即整组停用，避免升级时恢复已禁用的能力。混合状态使用停用成员中的最高修订号，否则取全组最高修订号。旧子目标入口应用同一规则。切换时按稳定顺序逐项校验修订号，所有写入和审计同事务提交。
- 注册新外部插件时应用层保留 `yolo`、`coco`、`mot`、`native-json`、`png-mask`。若旧插件分组重名，项目仍可单独选择该插件。

### 4. 外部格式插件导出与 `yoao-format-adapter/v2` 线协议（迁移 `bo0560`）

- 迁移 `bo0560` 为 `yoao_labeling_v1.format_adapter_plugins` 补充 `format_group`（保留内置分组 `yolo` 不可占用）、`group_label`、`group_description`、`import_spec` 与 `export_spec` 列，并原地更新 4 个既有 `SECURITY DEFINER` 函数（保持函数签名与最小运行权限不变）。
- 平台在清单校验（`FormatAdapterManifestV1`、`plugin_url_inspector`）、注册与探活（`GET /setup`）及运行期（`POST /import/parse`、`POST /export/render`）同时接受 `yoao-format-adapter/v1` 与 `yoao-format-adapter/v2`，并严格校验请求与响应的 `protocol_version` 一致、v1/v2 专属字段不串用，以及 v2 清单与 `/setup` 声明的 `group`、`import`、`export` 规格一致：
  - **`GET /setup`（v2）**：支持 `description`、`group`、`group_label`、`group_description`、`import: {accept, options}` 与 `export: {options, includes_media}`；v1 仍将 `option_schema` 同时映射至导入与导出。
  - **`POST /export/render`（v2）**：平台在每个任务项中附加 `task_id`；插件响应除 `files` 外可返回 `media_layout: [{task_id, path}]`。
  - **宿主 `media_layout` 安全边界**：平台强制 `task_id` 必须属于本次导出任务集且去重（防止跨项目读取与重复复制放大攻击），要求 `files` 与 `media_layout` 全部路径安全且大小写不敏感无冲突（含目录前缀、平台保留文件与延迟媒体路径），在写入归档或读取存储前先核验总文件数、单文件字节与临时磁盘配额，再由宿主通过既有 `ReferenceExportMedia.snapshot` 或 `image_delivery.Delivery.read_media`（`export_media_transfer.read_copy`）核验 SHA-256 并流式写入 ZIP。

## Consequences

正向：

- 新增内置或第三方格式只需提供描述符与纯转换实现，不再改动前端四处选择器或导出打包控制流。
- 第三方格式插件在保持离线无凭据沙箱的同时，获得与内置格式一致的分方向选项、文件类型过滤、UI 分组与宿主托管原图打包能力，且既有 v1 插件零破坏继续运行。
- 运维可在插件市场统一治理 11 个内置格式家族与外部插件，核心训练依赖受后端硬约束保护。

负向：

- 外部格式插件仍通过 JSON HTTP 传递标注载荷，单次请求与响应继续受 16 MiB / 32 MiB 预算约束；超大视频或 GB 级数据集仍适用进程内内置适配器。
- 插件启停与版本变更会使进行中或重试的冻结导出作业按预期快速失败，需重新发起导出以绑定新快照。

## Notes

- 实现代码：`apps/api/app/modules/labeling/format_adapter_contract.py`、`format_adapter_security.py`、`apps/api/app/services/mask_formats/`、`apps/api/app/services/exporting/export_host.py`、`image_delivery.py`、`apps/api/app/api/v1/format_adapter_plugins.py`、`apps/web/src/pages/PluginMarket/`、`apps/web/src/pages/Dashboard/ExportModal.tsx`、`apps/web/src/components/mask-formats/MaskFormatImportWizard.tsx`
- 数据库迁移：`0559_builtin_format_states.py`（`bo0559`）、`0560_format_adapter_v2_descriptor.py`（`bo0560`）
- 配套仓库：`Plugin-SDK`（Python/JS `yoao-format-adapter/v2` 模型与清单校验）、`YOAO-Plugins`（`plugins/format-adapter/labelme-json` 升级至 `2.0.0` / `yoao-format-adapter/v2`）、`YOAO-Docs`
- 计划文档：[1797343660_format-adapter-unified-registry.md](../plans/archive/1797343660_format-adapter-unified-registry.md)
