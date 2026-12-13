# 0210 多模态工作台 2D 相机标注数据模型与边界

- **Status:** Accepted
- **Date:** 2026-12-13
- **Deciders:** core team
- **Supersedes:** None (extends ADR-0071)

## Context

`ADR-0071` 将 2D 相机人工标注引入 `public.annotations`，但把能力收敛在 3D `SceneTrack` 附属的已标定 `bbox` 成员上。现有约束要求相机标注必须绑定非空 `scene_track_id`、非空 `track_id`、非空标定字段且仅允许 `bbox`，同一 `(task_id, scene_track_id, sensor_role)` 仅允许一条活跃记录。

多模态 LiDAR 项目（点云加多相机）在实际标注中需要覆盖四类新场景，而旧约束无法表达：

1. 未标定相机的 2D 人工标注无法入库，因为旧检查约束要求 `calibration_revision` 与 `calibration_digest` 恒非空。
2. 独立于 3D 框的 2D 相机对象（例如纯图像目标、未在点云中出现的远距目标或单相机跨帧 2D 轨迹）无法无损落表，也无法与 3D `SceneTrack` 清晰区隔。
3. 除 `bbox` 外的 2D 矢量几何（`rotated_bbox`、`polygon`、`multi_polygon`、`polyline`、`keypoint`）被 `ck_annotations_camera_member_shape` 拒绝，同一 3D 对象在单相机下也不能同时持有 `bbox` 与 `polygon` 或 `keypoint`。
4. 工作台旧交互依赖阻塞全屏的 `camera-modal` 浮层，割裂了右侧检视器与 3D 点云视口。

| 选项                                                                          | 主要卖点                                                                     | 主要劣势                                                                        |
| ----------------------------------------------------------------------------- | ---------------------------------------------------------------------------- | ------------------------------------------------------------------------------- |
| **方案 A：扩展统一 `public.annotations` 与 `scene_tracks.owner_sensor_role`** | 单一标注写模型与版本链，复用权限、审计与软删除，独立 2D 与 3D 关联可显式互转 | SQL 例程、统计与 3D 质检必须显式区分主传感器、3D 关联相机成员与相机独立 2D 轨迹 |
| 方案 B：为独立 2D 相机标注新建并行真值表与 API                                | 物理隔离 3D 链路，早期无需修改 `annotations` 约束                            | 复制版本、软删除、审核与导出路径，独立 2D 与 3D 轨迹关联需跨表搬迁数据          |

## Decision

采用 **方案 A**，在 `ADR-0071` 确立的统一 `public.annotations` 写模型上放宽相机 2D 约束，并显式划定轨迹归属、统计、3D 质检与工作台交互边界。

### 1. 统一 `public.annotations` 传感器上下文

Alembic 迁移 `bo0550`（`apps/api/alembic/versions/0550_multimodal_camera_2d_annotations.py`）与 ORM 模型（`apps/api/app/db/models/annotation.py`）定义如下约束：

- **六种 2D 矢量几何**：`ck_annotations_camera_member_shape` 允许 `sensor_role IS NOT NULL` 的行保存 `bbox`、`rotated_bbox`、`polygon`、`multi_polygon`、`polyline`、`keypoint` 六种几何，并校验 `geometry->>'type' IS NOT NULL AND geometry->>'type' = annotation_type`，不再强制 `scene_track_id` 与 `track_id` 非空。相机 `raster_mask` 留待后续独立演进。
- **未标定相机成对可空标定**：`ck_annotations_sensor_context_complete` 要求 `sensor_role`、`sensor_dataset_item_id`、`sensor_visibility` 同空或同非空；在相机行上，`(calibration_revision, calibration_digest)` 必须成对同空（未标定相机），或成对非空且满足 `calibration_revision >= 1 AND char_length(calibration_digest) = 64`（已标定相机）。
- **四列部分唯一索引**：`uq_annotations_camera_member_active` 改为 `(task_id, scene_track_id, sensor_role, annotation_type)`（过滤条件保持 `is_active = true AND was_cancelled = false AND scene_track_id IS NOT NULL AND sensor_role IS NOT NULL`）。同一 3D 对象在单相机下仍最多保留 1 个活跃 `bbox` 成员，同时允许附加不同几何类型（如 `polygon` 或 `keypoint`）。

### 2. `public.scene_tracks.owner_sensor_role` 轨迹所有权

`public.scene_tracks`（`apps/api/app/db/models/scene_track.py`）新增可空列 `owner_sensor_role VARCHAR(50)`、检查约束 `ck_scene_tracks_owner_sensor_role`（`owner_sensor_role IS NULL OR owner_sensor_role LIKE 'camera_%'`）与复合索引 `ix_scene_tracks_scene_owner_role`（`(scene_id, owner_sensor_role)`），并同步扩展核心只读视图 `yoao_labeling_v1.scene_track_rows`、锁函数 `yoao_labeling_v1.lock_scene_track_rows_for_core_read` 与契约清单 `apps/api/app/modules/labeling/core_read_contract.py`：

- `owner_sensor_role IS NULL` 表示主传感器轨迹（3D `box_3d` 或图像场景主图轨迹），存量数据无需回填。
- `owner_sensor_role = 'camera_*'` 表示归属单一相机的独立 2D 轨迹。
- 轨迹命令（`split`、`merge`、`mark_absent`、`resume`、`terminate`、`revert`）、任务统计与 3D 质检均以 `owner_sensor_role` 区分主轨迹与相机独立 2D 轨迹，避免 3D 与 2D 轨迹误合并或孤立成员误判。

### 3. 任务统计与 3D 质检隔离边界

数据库例程（`apps/api/alembic/sql/0550_multimodal_camera_2d_annotations.sql`）与质检执行层（`apps/api/app/services/point_cloud_quality/execution.py`）保持既有 JSONB 契约字段不变，并实施显式数据隔离：

- **任务标注统计**：`yoao_labeling_v1.annotation_statistics_command` 计数活跃且未取消的行时，纳入主传感器行（`sensor_role IS NULL`）、单帧独立 2D 相机行（`scene_track_id IS NULL`）以及归属相机独立 2D 轨迹的行（关联 `scene_tracks.owner_sensor_role = annotation.sensor_role`）。仅含独立 2D 相机标注的任务可正确置 `is_labeled = true` 并推进状态；3D 轨迹的附属相机成员（关联 `scene_tracks.owner_sensor_role IS NULL`）不重复计入 `tasks.total_annotations`。
- **3D 点云质检**：`yoao_labeling_v1.spatial_quality_command` 的 `read_point_details` 仅向 3D 投影残差规则返回 `annotation_type = 'bbox'`、`scene_track_id IS NOT NULL`、`calibration_digest IS NOT NULL` 且所属轨迹满足 `owner_sensor_role IS NULL` 的相机行，同时在 `read_point_source`、`tracks` 与 `intervals` 中过滤 `owner_sensor_role IS NULL`。`point_cloud_quality/execution.py` 在执行扫描时同步跳过非 `bbox`、缺标定或相机归属轨迹记录并记入 `skip_counts`，杜绝历史快照触发 `KeyError` 或 `ValidationError`。

### 4. 工作台画布内标签页与可选分屏边界

多模态工作台在锁定的中央 Dockview `canvas` 面板顶部提供画布内标签页栏（`3D 点云` 与当前帧关联相机）及可选的 `3D | 2D` 并排分屏切换，退役阻塞全屏的 `camera-modal` 浮层：

- 视口切换由单一判别联合状态 `MultimodalCanvasView` 驱动，派生 `activeSurface` 隔离 `ToolDock`、`ClassPalette`、键盘监听与撤销栈，全工作台同一时刻最多挂载 1 个 Konva `ImageStage`。
- 不新增 Dockview `PanelId`，工作台布局 `schemaVersion` 保持 `8`，既有用户布局持久化与后端布局校验文法零变更。

## Consequences

正向：

- 3D 框、3D 关联相机成员与独立 2D 相机对象共享同一写模型与版本乐观锁，独立 2D 与 3D 轨迹可原地关联与解绑，无跨表复制。
- 数据库检查约束以严格非空子句规避 PostgreSQL 三值逻辑漏洞，半空标定、缺失 `geometry.type` 与非法 `owner_sensor_role` 均在存储边界被拒绝。
- 存量 3D 轨迹与 `point_cloud_quality` 规则零回填、零契约破坏，独立 2D 与非 `bbox` 相机标注不会误触发 3D 投影残差或轨迹断帧告警。
- Dockview 布局 `schemaVersion` 维持 `8`，现有工作台预设与用户持久化布局无需迁移。

负向：

- 任何直接查询 `public.annotations` 或 `public.scene_tracks` 的后端服务与 SQL 例程必须明确过滤 `sensor_role` 与 `owner_sensor_role`，不能再假设每条 `SceneTrack` 都是主传感器轨迹。
- 四列唯一索引允许同一 3D 对象在单相机下并存多种几何类型，下游单框消费者（如 `point_cloud_quality` 与 KITTI 导出）必须显式筛选 `annotation_type = 'bbox'`。

## Alternatives Considered

**方案 B（新建独立 2D 相机标注表）**：独立建表会复制 `annotations` 的版本控制、软删除、锁定、权限、审核与评论挂载逻辑。更重要的是，操作员在多模态工作台中需要将独立 2D 标注直接关联到已有 3D `SceneTrack`，或把 3D 关联成员解绑为独立 2D；双表模型会把这一常见动作变成跨表迁移并破坏 `annotation_id` 稳定引用。

## Notes

- Alembic 迁移：`apps/api/alembic/versions/0550_multimodal_camera_2d_annotations.py`
- SQL 例程：`apps/api/alembic/sql/0550_multimodal_camera_2d_annotations.sql`、`apps/api/alembic/sql/0550_multimodal_camera_2d_annotations.previous.sql`
- ORM 模型与核心只读契约：`apps/api/app/db/models/annotation.py`、`apps/api/app/db/models/scene_track.py`、`apps/api/app/modules/labeling/core_read_contract.py`
- 质检防呆：`apps/api/app/services/point_cloud_quality/execution.py`
- 验证测试：`apps/api/tests/test_multimodal_camera_schema_migration.py`
- 关联文档：[ADR-0071](archive/0071-persistent-multicamera-annotation-members.md)
