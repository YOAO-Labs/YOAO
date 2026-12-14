# 多模态工作台 2D 相机标注实施计划

> Status: archived. PR-1 through PR-7 landed on `dev`. Documentation is in YOAO-Docs. [Outcome](#outcome) records the later layout change and limits of UI acceptance.
> Release milestone: Not yet determined
> Scope note: 本计划跨数据库迁移、后端领域服务、导出、SDK 与前端工作台，涉及超过 8 个文件与 3 个以上子系统，按 7 个可独立验收的 PR 分阶段落地。

## 目标与变更总览

将现有 `data_type = "lidar"` 多模态工作台（点云加多相机）的 2D 相机能力，从“仅限选中 3D 框、已标定相机、放大弹窗内画单个 2D 矩形框”升级为完整的 2D 相机矢量标注体验。

本次规划确认了四项核心产品与架构边界。

1. **传感器覆盖范围** 限定在现有 `lidar` 项目（点云加 `task_dataset_item_links` 关联的 `camera_*` 图像），同时兼容**已标定相机**与**未标定相机**，不新增无点云项目类型。
2. **对象归属与轨迹模型** 同时支持 **3D `SceneTrack` 关联 2D 成员**与**独立 2D 相机对象**（含单帧 `temporal_scope = "frame"` 与相机内跨帧轨迹 `temporal_scope = "track"`），并支持独立 2D 与 3D 轨迹的显式关联及解除关联。
3. **首期几何与工具范围** 覆盖 2D 矢量全集（`bbox`、`rotated_bbox`、`polygon`、`multi_polygon`、`polyline`、`keypoint`），并保留已标定相机上的 2D 视锥种 3D 框（`seed3d`）。相机 `raster_mask` 与相机交互式 SAM / AI 明确拆为后续独立计划，本计划仅预留不破坏兼容的数据与接口边界。
4. **工作台交互形态（画布内标签页加可选分屏）** 在锁定的中央 Dockview `canvas` 面板顶部增加画布内标签页栏（`3D 点云` 固定首位，其余为当前帧关联相机标签页，超宽自动折叠进溢出下拉菜单），同时在标签页栏右侧提供可选的 **3D | 2D 并排分屏** 切换开关。退役阻塞全屏的 `camera-modal` 浮层，切到任一相机标签页或开启分屏时直接在 `canvas` 主区域复用单一 Konva `ImageStage` 与 3D 投影叠加层，`ToolDock`、`ClassPalette` 与快捷键跟随当前激活视口自动切换，切帧保持当前相机或分屏组合。

本计划替代 [2026-08-24-persistent-multimodal-object-draft.md](../backlog/2026-08-24-persistent-multimodal-object-draft.md) 中关于多相机 2D 矢量标注与工作台交互的部分；该草案仅保留相机 `raster_mask` 作为未排期研究边界。

## 核心架构设计与数据流

### 数据模型与所有权决策（对比两种形态后定型）

对比“为独立 2D 相机新建并行 API 与存储路径”和“统一收敛到 `annotations` 加薄关联契约”两种形态，选择后者，确保同一标注实体只有一个写所有者和一条状态演化链。

- **`public.annotations` 传感器上下文约束升级（Alembic `bo0550`）**
  - `ck_annotations_sensor_context_complete` 调整为允许未标定相机保存 2D 标注，要求 `sensor_role`、`sensor_dataset_item_id`、`sensor_visibility` 同空或同非空，且 `(calibration_revision, calibration_digest)` 成对同空或成对合法。
  - `ck_annotations_camera_member_shape` 扩展为允许 6 种 2D 矢量几何（`bbox`、`rotated_bbox`、`polygon`、`multi_polygon`、`polyline`、`keypoint`），不再强制 `scene_track_id IS NOT NULL`。
  - 部分唯一索引 `uq_annotations_camera_member_active` 改为 `(task_id, scene_track_id, sensor_role, annotation_type)`。同一 `(task, scene_track, camera_role)` 仍至多保留 1 个活跃 `bbox` 成员，完整兼容投影残差质检与 KITTI 导出，同时允许同一对象在该相机附加 `polygon` 或 `keypoint`。
- **`public.scene_tracks` 增加 `owner_sensor_role`**
  - 新增可空列 `owner_sensor_role VARCHAR(50) NULL`（`CHECK (owner_sensor_role IS NULL OR owner_sensor_role LIKE 'camera_%')`）。
  - `owner_sensor_role IS NULL` 表示主传感器轨迹（3D `box_3d` 或图像场景主图，存量数据零回填）；`owner_sensor_role = 'camera_*'` 表示归属单一相机的独立 2D 轨迹。
  - `SceneTrackCommand`（`split`、`merge`、`mark_absent`、`resume`、`terminate`、`revert`）、诊断与跨帧任务由此明确区分“3D 主成员与附属相机成员”和“相机独立 2D 轨迹主成员”，防止 3D 与 2D 轨迹误合并或孤立成员误判。
- **前端画布内标签页与可选分屏状态模型**
  - 在 `useWorkbenchState` 增加单一判别联合状态 `canvasView: MultimodalCanvasView`，定义为 `{ mode: "3d" } | { mode: "camera-2d"; role: string } | { mode: "split"; role: string; activeSurface: "3d" | "camera-2d"; splitRatio: number }`。当前激活表面 `activeSurface` 直接由 `canvasView` 派生（`"3d"` 模式恒为 `"3d"`，`"camera-2d"` 模式恒为 `"camera-2d"`，`"split"` 模式读其 `activeSurface`），从类型层杜绝无相机进入分屏或焦点状态漂移。
  - 不新增 Dockview `PanelId`，布局 `schemaVersion` 保持 8，不改动后端 `workbench_workspace.py` 布局校验文法。
  - 切换到单标签相机模式时，`PointCloudScene` 保持挂载但暂停渲染循环，切回 `3D 点云` 或切入 `split` 无需重建 WebGL 上下文。分屏模式下 `PointCloudScene` 与单一 `Camera2DStage` 并列渲染，全工作台同一时刻至多挂载 1 个 Konva `ImageStage`；视口宽度低于 1280px 时分屏自动温和回落至单标签模式。

### 系统数据流

```text
Project Settings (tool_bindings on lidar: lidar_box_3d, point_mask_3d + optional 2D vector units)
                                           |
                                           v
  +-----------------------------------------------------------------------------------+
  | Workbench central locked Dockview "canvas"                                        |
  |  [MultimodalCanvasTabBar: 3D 点云 | 前视 (3) | 左前 (1) | 右前 ... | 3D|2D 分屏]   |
  |                                                                                   |
  |  mode = "3d"                mode = "camera-2d"              mode = "split"        |
  |   -> PointCloudScene         -> PointCloudScene (paused)     -> 3D | 2D 并排拖拽  |
  |   -> ToolDock: 3D            -> ToolDock: 2D vector          -> 实时 3D->2D 投影  |
  |   -> Floating / Docked       -> Single Konva ImageStage      -> 点击或 Alt+` 切   |
  |      Camera Thumbnails          + Camera3DProjectionLayer       焦点同步 ToolDock |
  +----------------------------------------+------------------------------------------+
                                           |
        GET /annotations?include_camera_members=true
        POST / PATCH / DELETE /annotations (sensor_role, sensor_visibility, scene_track_id)
        POST /annotations/{id}/link-track  |  GET /point-cloud/camera-members (residuals)
                                           |
                                           v
  +-----------------------------------------------------------------------------------+
  | FastAPI Labeling Services + PostgreSQL (bo0550) + Celery Cross-Frame Worker       |
  |  - annotations (sensor_role NULL | camera_*, paired-optional calibration_*)       |
  |  - scene_tracks (owner_sensor_role NULL | camera_*)                               |
  |  - point_cloud_quality (strict bbox + calibrated + linked filter)                 |
  |  - exports: native_json (all 6 2D + uncalibrated), coco-multicamera v2, kitti     |
  +-----------------------------------------------------------------------------------+
```

### 实施基线

主干 `dev` 基线为 `21f024b75`（Alembic 头部 `bo0549`）。每个 PR 按工作树隔离实施并在集成后验证，所有迁移与数据库测试通过 `pnpm dev:worktree -- exec --mode test` 在一次性隔离测试库执行。

## PR 顺序与依赖图

落地顺序依次为 `PR-1`、`PR-2`、`PR-3`（可与 `PR-4`、`PR-5`、`PR-6` 并行）、`PR-4`、`PR-5`、`PR-6`、`PR-7`。其中 `PR-4`、`PR-5`、`PR-6`、`PR-7` 变更用户界面交互，合并前需操作者人工审查。

```text
PR-1 (trunk)
  |
  v
PR-2 (depends on PR-1)
  |
  +----------------------------+
  v                            v
PR-3 (depends on PR-2)       PR-4 (depends on PR-2)  [Review-Gated]
                               |
                               v
                             PR-5 (depends on PR-4)  [Review-Gated]
                               |
                               v
                             PR-6 (depends on PR-5)  [Review-Gated · 可选分屏]
                               |
  +----------------------------+
  v
PR-7 (depends on PR-3, PR-6)                         [Review-Gated]
```

| PR ID    | 依赖             | 可并行分支       | 人工审查门 | 主要触达文件范围                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                           |
| -------- | ---------------- | ---------------- | ---------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **PR-1** | 无（从主干切出） | 否               | 否         | `docs/adr/archive/0215-multimodal-2d-camera-annotation-model.md`, `apps/api/alembic/versions/0550_*.py`, `apps/api/alembic/sql/0550_*.sql`, `apps/api/app/db/models/annotation.py`, `apps/api/app/db/models/scene_track.py`, `apps/api/app/services/point_cloud_quality/execution.py`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                              |
| **PR-2** | PR-1             | 否               | 否         | `apps/api/app/modules/workspace/configuration_policy.py`, `apps/api/app/schemas/annotation.py`, `apps/api/app/api/v1/tasks/annotations.py`, `apps/api/app/api/v1/tasks/scene_timeline.py`, `apps/api/app/services/annotation.py`, `apps/api/app/services/scene_track_domain.py`, `apps/api/app/services/scene_track_command.py`, `apps/api/app/services/multicamera_annotation.py`, `apps/api/openapi.snapshot.json`, `apps/web/src/api/generated/*`, `apps/web/src/api/tasks.ts`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                          |
| **PR-3** | PR-2             | 与 PR-4/5/6 并行 | 否         | `apps/api/app/modules/labeling/cross_frame_write_policy.py`, `apps/api/app/services/labeling_cross_frame_writes.py`, `apps/api/app/services/cross_frame_job.py`, `apps/api/app/api/v1/tasks/cross_frame_jobs.py`, `apps/api/app/workers/cross_frame_job.py`, `apps/api/app/schemas/native_json.py`, `apps/api/app/services/annotations_import.py`, `apps/api/app/services/exporting/lidar.py`, `apps/api/app/services/exporting/lidar_preflight.py`, `apps/api/app/services/exporting/packaging.py`, `apps/api/openapi.snapshot.json`, `apps/web/src/api/generated/*`, `packages/python-sdk/*`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                             |
| **PR-4** | PR-2             | 与 PR-3 并行     | **是**     | `apps/web/src/constants/toolUnits.ts`, `apps/web/src/components/projects/steps/Step1DataTypeAndTools.tsx`, `apps/web/src/components/projects/steps/UnitTabs.tsx`, `apps/web/src/pages/Projects/sections/useProjectToolBindings.ts`, `apps/web/src/pages/Projects/sections/ToolUnitTabs.tsx`, `apps/web/src/pages/Workbench/state/useWorkbenchState.ts`, `apps/web/src/pages/Workbench/state/useWorkbenchShellModel.tsx`, `apps/web/src/pages/Workbench/state/hotkeys.ts`, `apps/web/src/pages/Workbench/state/useWorkbenchHotkeys.ts`, `apps/web/src/pages/Workbench/shell/ToolDock.tsx`, `apps/web/src/pages/Workbench/shell/WorkbenchStageHost.tsx`, `apps/web/src/pages/Workbench/stages/three-d/MultimodalCanvasTabBar.tsx`, `apps/web/src/pages/Workbench/stages/three-d/Camera2DStage.tsx`, `apps/web/src/pages/Workbench/stages/three-d/Camera3DProjectionKonvaLayer.tsx`, `apps/web/src/pages/Workbench/stages/three-d/ThreeDWorkbench.tsx`, `apps/web/src/pages/Workbench/stages/three-d/ThreeDCameraOverlayLayer.tsx`, `apps/web/src/pages/Workbench/stages/three-d/usePointCloudScene.ts`, `apps/web/src/pages/Workbench/stages/three-d/useThreeDNavigation.ts` |
| **PR-5** | PR-4             | 与 PR-3 并行     | **是**     | `apps/web/src/pages/Workbench/shell/AIInspectorPanel.tsx`, `apps/web/src/pages/Workbench/shell/SelectedAnnotationCard.tsx`, `apps/web/src/pages/Workbench/shell/SelectionCardContent.tsx`, `apps/web/src/pages/Workbench/shell/selectionCard/ThreeDSelectionCardContent.tsx`, `apps/web/src/pages/Workbench/shell/selectionCard/Camera2DSelectionCardContent.tsx`, `apps/web/src/pages/Workbench/state/shell/buildSelectionCard.tsx`, `apps/web/src/pages/Workbench/state/shell/buildWorkbenchLayoutProps.tsx`, `apps/web/src/pages/Workbench/stages/three-d/CameraProjectionView.tsx`, `apps/web/src/pages/Workbench/stages/three-d/CameraDockPanel.tsx`, `apps/web/src/pages/Workbench/stages/three-d/FloatingCameraPanel.tsx`, `apps/web/src/pages/Workbench/stages/three-d/useCamera2DHistory.ts`                                                                                                                                                                                                                                                                                                                                                                      |
| **PR-6** | PR-5             | 与 PR-3 并行     | **是**     | `apps/web/src/pages/Workbench/stages/three-d/MultimodalCanvasSplitContainer.tsx`, `apps/web/src/pages/Workbench/stages/three-d/MultimodalCanvasTabBar.tsx`, `apps/web/src/pages/Workbench/stages/three-d/ThreeDWorkbench.tsx`, `apps/web/src/pages/Workbench/stages/three-d/Camera2DStage.tsx`, `apps/web/src/pages/Workbench/stages/three-d/Camera3DProjectionKonvaLayer.tsx`, `apps/web/src/pages/Workbench/stages/three-d/CameraDockPanel.tsx`, `apps/web/src/pages/Workbench/stages/three-d/FloatingCameraPanel.tsx`, `apps/web/src/pages/Workbench/state/useWorkbenchState.ts`, `apps/web/src/pages/Workbench/state/hotkeys.ts`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                       |
| **PR-7** | PR-3, PR-6       | 否               | **是**     | `apps/web/src/pages/Workbench/stages/three-d/ThreeDPlaybackDock.tsx`, `apps/web/src/pages/Workbench/shell/TrackContextBar.tsx`, `apps/web/src/pages/Workbench/shell/TrackWorkbenchPanel.tsx`, `apps/web/src/pages/Workbench/shell/SceneTracksSection.tsx`, `apps/web/e2e/tests/workbench-multimodal-camera-2d.spec.ts`, `CHANGELOG.md`, `YOAO-Labs/YOAO-Docs` 相关用户与开发文档                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                           |

---

## PR-1. 数据真值 ADR、数据库约束迁移与质检安全隔离（已完成 `43c944779`）

- [x] **Depends on** 无，直接从最新主干切出（Alembic 依赖 `bo0549`）。
- [x] **Files**
  - `docs/adr/archive/0215-multimodal-2d-camera-annotation-model.md`（新建）
  - `apps/api/alembic/versions/0550_multimodal_camera_2d_annotations.py`（新建，revision `bo0550`，down_revision `bo0549`）
  - `apps/api/alembic/sql/0550_multimodal_camera_2d_annotations.sql` 与 `.previous.sql`（新建）
  - `apps/api/app/db/models/annotation.py`
  - `apps/api/app/db/models/scene_track.py`
  - `apps/api/app/modules/labeling/core_read_contract.py`
  - `apps/api/app/modules/labeling/scene_track_domain_contract.py`
  - `apps/api/app/services/point_cloud_quality/execution.py`
  - `apps/api/tests/test_multimodal_camera_schema_migration.py`（新建）
- [x] **Change**
  - 编写 ADR-0215，明确统一 `annotations` 传感器上下文、`scene_tracks.owner_sensor_role` 与 2D/3D 真值所有权，补充并延续 ADR-0071。
  - 在 `bo0550` 中修改 `annotations` 约束。将 `ck_annotations_sensor_context_complete` 改为标定字段成对可空（显式 `IS NOT NULL` 规避三值逻辑），将 `ck_annotations_camera_member_shape` 放宽至 6 种 2D 矢量几何且不强制 `scene_track_id`，将唯一索引 `uq_annotations_camera_member_active` 改为 `(task_id, scene_track_id, sensor_role, annotation_type)`。
  - 在 `scene_tracks` 新增可空列 `owner_sensor_role VARCHAR(50) NULL` 与检查约束 `ck_scene_tracks_owner_sensor_role` 及索引，并同步 `yoao_labeling_v1.scene_track_rows`、`lock_scene_track_rows_for_core_read` 与 `SceneTrackRecord`。
  - 更新 SQL 例程 `yoao_labeling_v1.annotation_statistics_command`（纳入独立 2D 相机标注，不重复计数 3D 关联成员）以及 `spatial_quality_command`（`projection_residual` 仅筛选已标定关联 `bbox`，且 3D 轨迹/区间排除 `owner_sensor_role IS NOT NULL`）。
  - 在 `point_cloud_quality/execution.py` 增加防呆保护，跳过非 `bbox`、未标定或独立 2D 相机行，消除 `geometry["x"]` 键错误风险。
- [x] **Result**
  - 数据库可无损接受任意 6 种 2D 矢量几何、独立 2D 相机标注、未标定相机标注及相机独立 2D `SceneTrack`，且存量 3D 质检和历史多相机成员零退化。
- [x] **Verification (Unit / Integration)**
  - 在可丢弃测试库 `annotation_test` 运行 `alembic upgrade head`、`alembic downgrade bo0549` 再 `alembic upgrade head` 往返通过，且 `scripts/test_alembic_migration_policy.py` 通过（31/31）。
  - DB 集成回归 87/87 全部通过（`test_multimodal_camera_schema_migration.py`、`test_point_cloud_quality_api.py`、`test_scene_track_commands.py`、`test_scene_track_2d_integration.py`、`test_scene_track_domain.py`、`test_track_operations.py`、`test_cross_frame_jobs.py`、`test_sdk_task_contracts.py`），`pnpm lint:python` 与 `pnpm lint:comments` 通过。
- [x] **Verification (Live)**
  - 在隔离测试库上实际运行 `execute_point_cloud_quality` 扫描含“3D 框 + 已标定关联 2D bbox + 关联 2D polygon + 独立未标定 2D bbox + 相机独立 2D SceneTrack”的真实任务，确认质检成功完成且仅对已标定关联 2D `bbox` 输出 `projection_residual` 报告。
- [x] **Verification (Perf)**
  - 50 帧×90 标注（4,500 行）实测对比：主干 `bo0549` `annotation_statistics_command` P50 0.40ms / P95 0.51ms，`spatial_quality_command` P50 93.56ms / P95 100.53ms；迁移 `bo0550` `annotation_statistics_command` P50 0.41ms / P95 0.68ms（Bitmap Heap Scan，零全表扫描），`spatial_quality_command` P50 97.31ms / P95 99.68ms（优于主干基线）。
- [x] **Rollback**
  - 在无新增独立 2D / 非 `bbox` 相机数据前可直接 `alembic downgrade bo0549`；已有新数据时只回滚应用层写入开关，保留只读展示与原生导出，绝不删除人工 2D 真值。

---

## PR-2. 统一 2D 相机标注 CRUD、2D↔3D 关联与项目 2D 工具绑定（已完成 `94338a565`）

- [x] **Depends on** PR-1。
- [x] **Files**
  - `apps/api/alembic/versions/0551_multimodal_camera_2d_crud_and_tracks.py`（新建，revision `bo0551`，down_revision `bo0550`）
  - `apps/api/alembic/sql/0551_multimodal_camera_2d_crud_and_tracks.sql` 与 `.previous.sql`（新建）
  - `apps/api/app/modules/labeling/{annotation_write,scene_track_domain,scene_read,scene_track_command}_contract.py`、`cross_frame_write_policy.py`
  - `apps/api/app/schemas/{annotation,scene,scene_track}.py`
  - `apps/api/app/api/v1/tasks/{annotations,scene_timeline,track_operations}.py`
  - `apps/api/app/application/{annotation_create,annotation_mutation}.py`
  - `apps/api/app/services/{annotation,labeling_scene,scene_track_domain,scene_track_command,multicamera_annotation}.py`
  - `apps/api/openapi.snapshot.json`
  - `apps/web/src/api/tasks.ts`、`apps/web/src/types/index.ts`（并执行 `pnpm codegen` 刷新 gitignored `apps/web/src/api/generated/*`）
  - `apps/api/tests/test_multimodal_camera_2d_api.py`（新建）与 `apps/api/tests/test_scene_timeline_endpoint.py`
- [x] **Change**
  - 在 `bo0551` 升级 `annotation_write_command`、`scene_track_domain_command`、`scene_read_query` 与 `scene_track_command`，打通 `sensor_role` / `sensor_visibility` / 成对可空标定 / 原子 `link_scene_track` 与按 `owner_sensor_role` 隔离的轨迹生命周期操作。
  - 扩展 `GET /api/v1/tasks/{task_id}/annotations`（及 `/page`）支持 `sensor_role` 与 `include_camera_members: bool = False`，在 `AnnotationOut` 批量计算并暴露 `calibration_stale`。
  - 扩展 `POST / PATCH / DELETE /api/v1/tasks/{task_id}/annotations` 支持 6 种 2D 矢量相机标注（含已标定/未标定、3D 关联成员、单帧独立 2D、相机独立 2D 轨迹）与 `confirm_calibration`，并禁止直接改 3D 关联成员 `class_name`（409）。保留 `/point-cloud/camera-members` 向后兼容（仅筛选 3D 轨迹已标定 `bbox`）。
  - 新增 `POST /api/v1/tasks/{task_id}/annotations/{annotation_id}/link-track` 实现 2D↔3D 关联与解绑（CAS 版本与轨迹 revision 校验）。
  - 更新 `GET /api/v1/tasks/{task_id}/scene-timeline` 返回分离的 `annotation_count`、`camera_annotation_counts` 以及带 `owner_sensor_role` 的 `tracks`。
  - 同步刷新 `apps/api/openapi.snapshot.json`、`apps/web/src/api/generated/`、`apps/web/src/api/tasks.ts` 与 `apps/web/src/types/index.ts`。
- [x] **Result**
  - API 端到端具备 6 种 2D 矢量相机标注的增删改查、标定过期重确认、2D↔3D 关联解绑、相机独立 2D 轨迹操作以及准确的多模态时间轴统计。
- [x] **Verification (Unit / Integration)**
  - 在一次性测试库 `annotation_test` 通过 Alembic `bo0550 -> bo0551 -> bo0550 -> bo0551` 往返迁移。
  - DB 集成与回归套件 102/102 全通过（`test_multimodal_camera_2d_api.py` 7/7、`test_multimodal_camera_schema_migration.py` 5/5、`test_alembic_migration_policy.py` + `test_scene_timeline_endpoint.py` + `test_scene_track_commands.py` + `test_scene_track_2d_integration.py` + `test_scene_track_domain.py` + `test_track_operations.py` + `test_cross_frame_jobs.py` + `test_point_cloud_quality_api.py` + `test_sdk_task_contracts.py` 共 90/90）。
  - `pnpm codegen`、`pnpm openapi:check`、`pnpm --filter web typecheck`、`pnpm lint:python` 与 `pnpm lint:comments`（0 新增注释）全通过。
- [x] **Verification (Live)**
  - 在隔离 uvicorn 实例（连向 `annotation_test`）通过真实 TCP HTTP 请求完成完整闭环：项目开启 `bbox`/`region` 绑定 -> 建 3D 轨迹 -> 建已标定 `polygon`、相机独立 2D `bbox` 轨迹与未标定相机 `bbox` -> `link-track` 挂接 3D 轨迹 -> 修改标定触发 `calibration_stale = true` -> `PATCH confirm_calibration` 恢复 `false` -> `scene-timeline` 验证 `annotation_count = 1` 与 `camera_annotation_counts = {"camera_front": 2, "camera_rear": 1}` 及双轨 `owner_sensor_role` 正确分离。
- [x] **Verification (Perf)**
  - 50 次预热 + 100 次采样（单帧 30 个 3D + 70 个跨 6 相机 2D = 100 行）：主干 `bo0550` 默认 `GET /annotations` P50 5.44ms / P95 6.42ms，`scene-timeline` P50 10.29ms / P95 12.87ms；`bo0551` 默认 `GET /annotations` P50 5.85ms / P95 6.91ms，`GET /annotations?include_camera_members=true`（100 行含批量 `calibration_stale`）P50 8.49ms / P95 10.33ms（+3.91ms，远低于 120ms / +40ms 阈值），`scene-timeline` P50 9.72ms / P95 12.64ms（优于主干基线）。
- [x] **Rollback**
  - 回退 `PR-2` 提交并 `alembic downgrade bo0550`，现有 `/point-cloud/camera-members` 路径不受影响。

---

## PR-3. 2D 相机跨帧传播插值、多模态导出升级与 Python SDK

> **Completed on `dev` (`ad5d0ff39`, Alembic `bo0552`)**

- [x] **Depends on** PR-2（可与 PR-4 并行开发）。
- [x] **Files**
  - `apps/api/alembic/versions/0552_multimodal_camera_cross_frame_and_transfer.py` 与 `apps/api/alembic/sql/0552_multimodal_camera_cross_frame_and_transfer*.sql`
  - `apps/api/app/modules/labeling/cross_frame_write_policy.py`
  - `apps/api/app/services/labeling_cross_frame_writes.py`
  - `apps/api/app/services/cross_frame_job.py`
  - `apps/api/app/api/v1/tasks/cross_frame_jobs.py`
  - `apps/api/app/workers/cross_frame_job.py`
  - `apps/api/app/schemas/native_json.py`
  - `apps/api/app/services/annotations_import.py`
  - `apps/api/app/services/exporting/lidar.py`
  - `apps/api/app/services/exporting/lidar_preflight.py`
  - `apps/api/app/services/exporting/packaging.py`
  - `apps/api/openapi.snapshot.json`
  - `apps/web/src/api/generated/*`
  - `packages/python-sdk/src/yoao/*`、`packages/python-sdk/api-coverage.toml` 与 `packages/python-sdk/tests/*`
  - `apps/api/tests/test_multimodal_camera_cross_frame_and_export.py`（新建）
- [x] **Change**
  - 在 `propagate`、`propagate-batch`、`interpolate-range` 与异步跨帧任务（`point_cloud_cross_frame`）增加显式 `sensor_scope: Literal["primary", "camera", "all"] = "primary"` 与可选 `sensor_role: str | None = None`。`sensor_scope = "camera"` 复用现有 2D 线性插值内核（`bbox`、`rotated_bbox` 最短弧角、`keypoint` 共见槽位；`polygon`/`multi_polygon` 插值返回明确 422）和全部三种 `conflict_policy` 模式，绝不隐式篡改另一模态人工真值。
  - 更新 `schemas/native_json.py` 与 `services/annotations_import.py`，支持 6 种 2D 矢量几何、独立 2D 标注（`track_id` 可空）与未标定相机（`calibration_revision`/`digest` 成对可空）的无损导出与回导。
  - 升级 `coco-multicamera` 导出与预检。解除“必须存在 3D 父框且必须已标定”的硬阻断，同时导出 3D 关联与独立 2D 人工标注。`bbox` 写 `bbox`，`polygon` 和 `multi_polygon` 写标准 COCO `segmentation` 及外接 `bbox`，`keypoint` 写 COCO `keypoints`，`rotated_bbox` 和 `polyline` 写入扩展字段并在 `export_report.json` 记录分几何统计。保持 `derived_projection_fallback = False`（不把 3D 投影伪装成人工 COCO）。KITTI 继续优先消费 3D 关联人工 `bbox`，干净忽略独立 2D 与非 `bbox`。
  - 同步刷新 OpenAPI 快照、Web 生成类型与 Python SDK（`Annotations` 新增 `sensor_role` / `sensor_visibility` / `link_track`，`cross_frame_jobs` 透传 `sensor_scope`）。
- [x] **Result**
  - 2D 相机标注具备完整跨帧批量传播与关键帧插值能力，原生 JSON 支持全量往返，`coco-multicamera` 可导出包含独立 2D 与多边形/关键点的多相机可信训练集，Python SDK 覆盖新契约。
- [x] **Verification (Unit / Integration)**
  - 在一次性测试库 `annotation_test` 通过 Alembic `bo0551 -> bo0552 -> bo0551 -> bo0552` 往返迁移。
  - 新增 `test_multimodal_camera_cross_frame_and_export.py` 5/5 通过（含 `pycocotools.COCO.createIndex()` 校验）；现有回归套件 90/90 通过（`test_alembic_migration_policy.py`、`test_multimodal_camera_2d_api.py`、`test_cross_frame_jobs.py`、`test_annotations_import.py`、`test_export_aap_json.py`、`test_scene_track_2d_integration.py`）。
  - Python SDK 套件 46/46 通过（`test_openapi_contract.py`、`test_cross_frame_jobs.py`、`test_discovery.py`、`test_list_filters.py`）；`pnpm codegen`、`pnpm openapi:check`、`pnpm --filter web typecheck`、`pnpm lint:python` 与 `pnpm lint:comments`（0 新增注释）全通过。
- [x] **Verification (Live)**
  - 重启并核验容器 `ai-annotation-platform-celery-worker-1` 与 `celery-worker-export-1` 已加载 `sensor_scope` 与 `multicamera-coco-v2` 新代码；在 `annotation_test` + 真实 MinIO 存储执行真实 `POST /tasks/{id}/cross-frame-jobs`（202，`sensor_scope="camera"`, `sensor_role="camera_front"`）-> `execute_cross_frame_job` 完成（4 条跨已标定与未标定相机 DB 标注）-> `preflight_lidar_export` 与 `build_export_zip(["coco-multicamera"])` 产出 ZIP（7,133 bytes），校验 `annotations.json`（`multicamera-coco-v2`, `derived_projection_fallback=false`）与 `export_report.json`（`bbox: 3, polygon: 1`）与数据库计数一致并通过 `pycocotools.COCO.createIndex()`。
- [x] **Verification (Perf)**
  - 500 张相机图 `coco-multicamera` v2（2,500 条混合 6 种矢量标注，2.18 MB JSON）：`p50 = 30.58ms / max = 31.0ms`（主干 `94338a565` 基线 `p50 = 23.91ms / max = 80.19ms`，失败阈值 `> 5000ms`）。
  - 50 帧多相机场景 2D 相机 `propagate-batch`（20 条 2D 轨迹 × 49 目标帧 = 980 条创建）：`4975.07ms`（主干 3D 基线 `4330.38ms`，比值 `1.15×`，低于 `1.5× = 6495ms` 阈值）。
- [x] **Rollback**
  - 回退 `PR-3` 提交、`alembic downgrade bo0551` 并重启 Celery worker；`sensor_scope` 默认 `"primary"`，未调用新参数的客户端无感知。

---

## PR-4. 画布内标签页栏、`Camera2DStage` 复用、工具/类别切换与快捷键隔离

> **Operator review gate**: 本 PR 变更工作台核心主画布交互与快捷键路由，合并前必须经操作者实机审查。
> **Completed on `dev` (`e5d004ace`) — awaiting operator visual review**

- [x] **Depends on** PR-2（可与 PR-3 并行开发）。
- [x] **Files**
  - `apps/web/src/constants/toolUnits.ts`
  - `apps/web/src/components/projects/steps/Step1DataTypeAndTools.tsx`
  - `apps/web/src/components/projects/steps/UnitTabs.tsx`
  - `apps/web/src/pages/Projects/sections/useProjectToolBindings.ts`
  - `apps/web/src/pages/Projects/sections/ToolUnitTabs.tsx`
  - `apps/web/src/pages/Workbench/state/useWorkbenchState.ts`
  - `apps/web/src/pages/Workbench/state/useWorkbenchShellModel.tsx`
  - `apps/web/src/pages/Workbench/state/hotkeys.ts`
  - `apps/web/src/pages/Workbench/state/useWorkbenchHotkeys.ts`
  - `apps/web/src/pages/Workbench/shell/ToolDock.tsx`
  - `apps/web/src/pages/Workbench/shell/WorkbenchStageHost.tsx`
  - `apps/web/src/pages/Workbench/stages/three-d/MultimodalCanvasTabBar.tsx`（新建）
  - `apps/web/src/pages/Workbench/stages/three-d/Camera2DStage.tsx`（新建）
  - `apps/web/src/pages/Workbench/stages/three-d/Camera3DProjectionKonvaLayer.tsx`（新建）
  - `apps/web/src/pages/Workbench/stages/three-d/ThreeDWorkbench.tsx`
  - `apps/web/src/pages/Workbench/stages/three-d/ThreeDCameraOverlayLayer.tsx`
  - `apps/web/src/pages/Workbench/stages/three-d/usePointCloudScene.ts`
  - `apps/web/src/pages/Workbench/stages/three-d/useThreeDNavigation.ts`
- [x] **Change**
  - **项目配置开启 2D 矢量单元** 更新 `TOOL_UNIT_GROUPS` 使 `bbox`、`rotated_bbox`、`region`、`polyline`、`keypoint` 的 `dataTypes` 包含 `"lidar"`，新建/编辑 `lidar` 项目时可按需勾选 2D 相机工具单元与类别（新建项目默认仍仅勾 `lidar_box_3d` 与 `point_mask_3d`）。
  - **画布内标签页状态与切换栏** 在 `useWorkbenchState` 引入 `canvasView: MultimodalCanvasView` 判别联合（本 PR 启用 `"3d"` 与 `"camera-2d"` 两种模式，预留 `"split"` 分支供 `PR-6` 增量接入）及独立 `camera2DTemporalScope`（默认 `"frame"`）。新增 `MultimodalCanvasTabBar` 置于 `canvas` 顶部，仅在 `cameras.length > 0` 时渲染。固定首位 `3D 点云`，其后按朝向顺序排布相机标签页（含每路 2D 标注数量与未标定标识），超宽时自动收纳至 `+N 相机` 下拉菜单，无相机纯点云任务不增加任何元素。
  - **复用 Konva `ImageStage` 的 `Camera2DStage`** 切换到相机标签页时，暂停 `PointCloudScene` 渲染循环（不卸载 WebGL 上下文，同时保持停靠 `TriViewPanel` 正常显示），以单实例常驻温缓存方式挂载单一 `Camera2DStage`。内部复用 `useCameraOriginalImage`、`createImageViewportStore` 与 `stage/ImageStage.tsx` 获得完整缩放平移、6 种矢量工具绘制编辑（顶点编辑、吸附、旋转框、折线、关键点）和 `ManualCreationPopover`。新增非交互 Konva 图层 `Camera3DProjectionKonvaLayer` 直接在自然像素坐标系绘制 3D 框虚线投影与投影点云（自动随缩放平移），并在顶栏提供 `3D 投影开关`、`点云密度`、`对比度增强`、`对齐 3D 视角`、`标定 · Rn`（打开 `SensorCalibrationSheet`）及已标定相机的 `3D 种框 (S)`。未标定相机自动禁用 3D 投影与种框，保持 2D 矢量工具全可用。
  - **退役阻塞弹窗** 删除 `ThreeDCameraOverlayLayer.tsx` 中的 `createPortal` `camera-modal` 浮层；浮窗和停靠相机点击放大/标注直接切到对应画布标签页；处于相机标签页时自动隐藏浮窗相机面板以免遮挡 2D 画布。
  - **`ToolDock`、`ClassPalette` 与快捷键隔离** 根据 `activeSurface` 自动切换 `ToolDock`（3D 工具集 <-> 2D 矢量工具集加 `单帧/轨迹`）、`ClassPalette` 与底栏 `StatusBar` 提示。将 `ThreeDWorkbench`、`usePointCloudScene`、`useThreeDNavigation` 中全部 3D 全局键盘监听以 `activeSurface === "3d"` 门控，2D 监听以 `activeSurface === "camera-2d"` 门控；注册画布标签页快捷键 `Alt+0`（回 3D 点云）与 `Alt+[` / `Alt+]`（切换相邻相机标签页）。
- [x] **Result**
  - 用户可在多模态工作台中央 `canvas` 顶部通过标签页在 `3D 点云` 与任意已标定/未标定 2D 相机之间瞬时切换，在全幅可缩放 2D 画布上用全部 6 种矢量工具标注并持久保存，同时保持右侧 `Inspector` 等面板完全可见无弹窗遮挡。
- [x] **Verification (Unit / Integration)**
  - 新增/更新 7 个 Vitest 套件（40/40 专项断言 + 256/256 相关断言全通过），覆盖 `MultimodalCanvasTabBar`、`Camera3DProjectionKonvaLayer`、`multimodalAnnotations`、`activeSurface` 快捷键隔离与 `TOOL_UNIT_GROUPS`。
  - `pnpm --filter web typecheck`、`pnpm --filter web build`、`pnpm --filter web lint`（含 `lint:css-tokens` 与全部自定义规则，0 error）与 `pnpm lint:comments`（0 新增注释）全通过。
- [x] **Verification (Live)**
  - 在隔离环境（`uvicorn` `127.0.0.1:18055` -> `annotation_test` + Vite `127.0.0.1:15173`）通过独立 `agent-browser` 会话实测真实 PCD + 2 路已标定相机 + 1 路未标定相机 + 纯点云无相机任务：验证项目设置开启 2D 单元、实鼠绘制并刷新持久化 `bbox` (`sign`) / `polygon` (`lane`) / 未标定 `polyline` (`curb`)、未标定相机正确禁用 3D 投影与种框、`WASD`/`Alt+0` 快捷键零泄漏、纯点云任务隐藏标签栏、明暗双主题与 1280px 窄屏截图及 Design Gate（无嵌套卡片、无弹窗遮挡、`TriViewPanel` 清晰、零控制台报错）。
- [x] **Verification (Perf)**
  - 生产构建（`vite preview`）实测：主干旧 `camera-modal` 打开（10 次）`P50 = 69.8ms / P95 = 119.3ms`；`PR-4` `3D -> camera_front` `P50 = 32.1ms / P95 = 37.3ms`，`camera_front -> 3D` `P50 = 36.1ms / P95 = 41.5ms`（均远低于 `80ms` 阈值），`webglNew = 0`（零 WebGL 重初始化）；50 个 2D 矢量标注加 20 个 3D 投影线框下连续滚轮缩放事件处理 `P50 = 0.2ms / P95 = 0.4ms / max = 0.5ms`，rAF 周期 `P50 = 33.3ms / P95 = 33.4ms`（headless 30Hz 零掉帧）。
- [x] **Rollback**
  - 回退 `PR-4` 提交，恢复旧 `camera-modal` 入口；后端数据保持兼容不受影响。

---

## PR-5. Inspector 多模态视图、SelectionCard、相机缩略图 2D 叠加与分面撤销

> **Operator review gate**: 本 PR 变更 `Inspector`、`SelectedAnnotationCard` 与多相机缩略图视觉呈现，合并前必须经操作者实机审查。
> **Completed on `dev` (`e5d1eb76e`) — awaiting operator visual review**

- [x] **Depends on** PR-4。
- [x] **Files**
  - `apps/web/src/pages/Workbench/shell/AIInspectorPanel.tsx`
  - `apps/web/src/pages/Workbench/shell/Box3DMultiCameraMatrix.tsx`（新建）
  - `apps/web/src/pages/Workbench/shell/SelectedAnnotationCard.tsx`
  - `apps/web/src/pages/Workbench/shell/SelectionCardContent.tsx`
  - `apps/web/src/pages/Workbench/shell/selectionCard/ThreeDSelectionCardContent.tsx`
  - `apps/web/src/pages/Workbench/shell/selectionCard/Camera2DSelectionCardContent.tsx`（新建）
  - `apps/web/src/pages/Workbench/state/shell/buildSelectionCard.tsx`
  - `apps/web/src/pages/Workbench/state/shell/buildWorkbenchLayoutProps.tsx`
  - `apps/web/src/pages/Workbench/stages/three-d/CameraProjectionView.tsx`
  - `apps/web/src/pages/Workbench/stages/three-d/CameraDockPanel.tsx`
  - `apps/web/src/pages/Workbench/stages/three-d/FloatingCameraPanel.tsx`
  - `apps/web/src/pages/Workbench/stages/three-d/useCamera2DHistory.ts`（新建）
- [x] **Change**
  - **Inspector 多模态筛选与成员矩阵** 在 `AIInspectorPanel` 顶部增加模态筛选器（`全部 | 3D | 当前相机 | 全部 2D`）。点击任意 2D 相机标注行即选中并自动激活该相机画布标签页。选中 3D 框时，在详情区展示「多相机 2D 成员」区块，列出每个可见相机的固化状态、投影残差（`IoU` 与最大边差像素）、`stale` 标定过期标记，并提供 `采用当前投影`、`在画布精修`（直跳该相机标签页）、`重新确认标定` 与可见性切换（对齐后端枚举 `visible | occluded | truncated | unknown`）。
  - **2D 相机 `SelectedAnnotationCard`** 新增 `Camera2DSelectionCardContent`，展示所属相机、几何类型、归属状态（`3D 联动 #N` / `独立 2D 轨迹 #N` / `独立 2D 单帧`）、可见性下拉、属性编辑、`stale` 重新确认按钮以及 `关联到 3D 轨迹` / `解除 3D 关联` 操作。
  - **多相机缩略图实时叠加全部 2D 标注** 扩展 `CameraProjectionView`（供 `CameraDockPanel` 与 `FloatingCameraPanel` 共用）以实线绘制该相机全部活跃 2D 标注（区分于虚线 3D 投影，兼容未标定相机），点击缩略图标注或工具按钮直接切入对应相机标签页。
  - **独立 2D 相机 Undo / Redo 栈** 新增 `useCamera2DHistory`，通过 `activeSurface` 自动对接顶部工具栏 `撤销 / 重做` 与 `Ctrl+Z / Ctrl+Y`，覆盖 2D 几何编辑、新建、删除恢复与关联解绑（带跨命令 ID 重映射），与 3D 历史栈严格隔离。
- [x] **Result**
  - 3D 与多相机 2D 标注在 `Inspector`、悬浮选框卡、侧栏/浮窗缩略图与撤销重做之间形成完整闭环，人工 2D 与派生 3D 投影在每个视图下都视觉分明。
- [x] **Verification (Unit / Integration)**
  - 新增/扩展 Vitest 套件（12 文件 171/171 断言通过）覆盖 `Camera2DSelectionCardContent`、`AIInspectorPanel` 模态筛选与成员矩阵、`CameraProjectionView` 6 种 2D 叠加绘制与 `useCamera2DHistory` 分面撤销隔离。
  - `pnpm --filter web build`、`pnpm --filter web typecheck`、`pnpm --filter web lint`（含 `lint:css-tokens`）与 `pnpm lint:comments`（0 新增注释）全通过。
- [x] **Verification (Live)**
  - 在隔离环境（`uvicorn` `127.0.0.1:18056` -> `annotation_test` + `vite preview` `127.0.0.1:15175`）用独立 `agent-browser` 会话驱动 6 路相机 + 20 个 3D 框 + 90 个 2D 标注真实闭环：在 3D 模式通过 Inspector `多相机 2D 成员` 点击「采用当前投影」固化 `camera_front` 2D 框（`IoU 1.00 · 最大边差 0px`）并在停靠 `camera-view` 缩略图实时呈现；点击「在画布精修」直跳 `camera_front` 并展示 `3D 联动 #19` 选框卡；选中独立 2D `sign` 改可见性为 `occluded` -> 关联到 3D 轨迹 -> `Ctrl+Z` 撤销回 `独立 2D 单帧` 且全部 20 个 3D 框零受影响；真实 `PATCH .../calibration`（200）触发 `标定已变更` 横幅 -> 点击「重新确认标定」清除过期状态且 2D 坐标字节一致；完成明暗双主题截图 Design Gate 审查（零嵌套卡片、零控制台报错）。
- [x] **Verification (Perf)**
  - 生产构建（`vite preview`）停靠 `camera-view` 同时展示 6 路相机缩略图连续拖动 3D 框 120 步实测：主干基线（`ad5d0ff39`，仅 3D 投影，`53,739` 次描边）`cpuP50 = 3.9ms / cpuP95 = 13.5ms`（`74.1fps`）；`PR-5`（`e5d1eb76e`，叠加每路 15 个共 90 个 2D 标注，`87,009` 次描边 = `60,099` 虚线 + `26,910` 实线）`cpuP50 = 9.1ms / cpuP95 = 14.2ms`（`+0.7ms` vs 基线，`70.4fps`，远优于 `≤ +5ms` 且 `≥ 45fps` 阈值）。
- [x] **Rollback**
  - 回退 `PR-5` 提交；`PR-4` 的画布内标签页基础绘制与保存仍完整可用。

---

## PR-6. 画布内可选 3D | 2D 并排分屏与实时投影联动

> **Operator review gate**: 本 PR 新增画布内双视口分屏、拖拽分隔条与焦点切换交互，合并前必须经操作者实机审查。
> **Completed on `dev` (`7de1b68d4`) — awaiting operator visual review**

- [x] **Depends on** PR-5（可与 PR-3 并行开发）。
- [x] **Files**
  - `apps/web/src/pages/Workbench/state/multimodalCanvasView.ts`（新建）
  - `apps/web/src/pages/Workbench/stages/three-d/MultimodalCanvasSplitContainer.tsx`（新建）
  - `apps/web/src/pages/Workbench/stages/three-d/liveDraftPsrStore.ts`（新建）
  - `apps/web/src/pages/Workbench/stages/three-d/MultimodalCanvasTabBar.tsx`
  - `apps/web/src/pages/Workbench/stages/three-d/ThreeDWorkbench.tsx`
  - `apps/web/src/pages/Workbench/stages/three-d/Camera2DStage.tsx`
  - `apps/web/src/pages/Workbench/stages/three-d/Camera3DProjectionKonvaLayer.tsx`
  - `apps/web/src/pages/Workbench/stages/three-d/CameraDockPanel.tsx`
  - `apps/web/src/pages/Workbench/stages/three-d/FloatingCameraPanel.tsx`
  - `apps/web/src/pages/Workbench/stages/three-d/ThreeDCameraOverlayLayer.tsx`
  - `apps/web/src/pages/Workbench/shell/Box3DMultiCameraMatrix.tsx`
  - `apps/web/src/pages/Workbench/state/useWorkbenchState.ts`
  - `apps/web/src/pages/Workbench/state/hotkeys.ts`
- [x] **Change**
  - **激活 `MultimodalCanvasView` 的 `"split"` 分支** 在 `MultimodalCanvasTabBar` 右侧新增可选「3D | 2D 并排」切换按钮（快捷键 `Alt+S`），同时在 `CameraDockPanel` 与 `FloatingCameraPanel` 卡片头新增 `并排` 快捷按钮（进入分屏后自动隐藏当前分屏相机对应的浮窗卡片，避免重复显示）。
  - **可调比例分屏容器与窄屏回落** 新增 `MultimodalCanvasSplitContainer`，在 `canvas` 内部左右并列渲染同一 `PointCloudScene` 与单一 `Camera2DStage`，中间提供可拖拽且支持键盘微调的分隔条（比例夹逼在 `0.28` 至 `0.72`，默认 `0.48`，双击归位，会话内记忆）。当视口宽度低于 `1280px`（或画布宽度低于 `520px`）时自动回落为单标签模式并禁用分屏按钮。
  - **双视口焦点路由与视觉指示** 分屏模式下，当前激活面（`"3d"` 或 `"camera-2d"`）以顶边主色焦点条与标签栏激活圆点区分。点击任一视口或按 `Alt+\``（保留原有 `Tab` 与 `` ` ``轮换行为）切换`activeSurface`，即时同步 `ToolDock`、`ClassPalette`、`Camera2DStage`键盘门控与分面`Undo / Redo`。
  - **3D 拖拽到 2D 投影的实时联动** 新增 `liveDraftPsrStore` 外部订阅流直连 `Camera3DProjectionKonvaLayer`（`batchDraw()` 逐帧重绘单层，不触发 `Camera2DStage` / `ImageStage` React 重渲染）与 `Box3DMultiCameraMatrix` 窄订阅，拖动或旋转 3D 框时右侧 2D 虚线投影与残差同步更新，且绝不改动人工 2D 框坐标；分屏模式下点击标签栏其他相机原地替换右侧 2D 相机。
- [x] **Result**
  - 用户默认享受清爽的单标签全幅体验，需要对照 3D 与 2D 或精修投影残差时可一键展开画布内 `3D | 2D` 并排分屏，实现实时双向选择、3D 拖动实时投影联动与零冲突的焦点工具切换。
- [x] **Verification (Unit / Integration)**
  - 新增/扩展 11 个 Vitest 套件（256/256 断言全通过）覆盖 `multimodalCanvasView` 状态转换与夹逼、`MultimodalCanvasSplitContainer` 拖拽/键盘/双击重置、`MultimodalCanvasTabBar` 分屏按钮与溢出预算、`Alt+S` / `Alt+\`` 快捷键与 `Tab`/`` ` `` 无回归、`Camera3DProjectionKonvaLayer`实时`batchDraw`。
  - `pnpm --filter web build`、`pnpm --filter web typecheck`、`pnpm --filter web lint`（含 `lint:css-tokens`，0 errors / 0 warnings on touched files）与 `pnpm lint:comments`（0 新增注释）全通过。
- [x] **Verification (Live)**
  - 在隔离环境（`uvicorn` `127.0.0.1:18056` -> `annotation_test` + `vite preview` `127.0.0.1:15175`）用 `agent-browser`（1440×900 与 1200×900）驱动真实分屏闭环：验证「3D | 2D 并排」按钮与 `Alt+S` 进入分屏、左侧 3D 拖动时右侧 2D 虚线投影实时重绘（2,232 次 Konva 描边）且人工 2D 框坐标完全不变、点击右侧 2D 视口与 `Alt+\`` 正确切换焦点及 `ToolDock`/`ClassPalette`/`P`2D 工具且`Tab`/`` ` ``在 3D 焦点下照常轮换、拖拽分隔条比例从`48 -> 65`并双击重置回`48`、点击 `front_left`原地切换右侧相机并保持分屏、缩窄至`1200×900` 自动回落单标签并禁用分屏按钮；完成明暗双主题截图 Design Gate 审查（零嵌套卡片、无顶栏裁切、零控制台报错）。
- [x] **Verification (Perf)**
  - 生产构建（`vite preview`）连续拖动 3D 框 120 步实测（20 个 3D 框 + 90 个 2D 矢量标注）：`PR-5` 单标签 3D 拖动基线 `cpuP50 = 9.6ms / cpuP95 = 14.3ms`（拖动中 `0` 次 PATCH，松手 `1` 次）；`PR-6` 分屏实时联动拖动 `cpuP50 = 10.1ms / cpuP95 = 12.6ms / max = 32.9ms`（远低于 `33ms` 阈值，拖动中 `0` 次 PATCH，松手 `1` 次 PATCH，Konva 投影层实时重绘 `2,232` 次描边）。
- [x] **Rollback**
  - 回退 `PR-6` 提交即可关闭分屏入口，`PR-4` 与 `PR-5` 的画布内单标签 2D 相机标注体验保持完整可用。

---

## PR-7. 时间轴保视角、多模态轨迹工作台、端到端测试与正式文档

> **Operator review gate**: 本 PR 变更场景播放切帧行为与 `TrackWorkbenchPanel` 跨帧交互，合并前必须经操作者实机审查。
> **Completed on `dev` (`174fab193`) — awaiting operator visual review**

- [x] **Depends on** PR-3 和 PR-6。
- [x] **Files**
  - `apps/web/src/pages/Workbench/stages/three-d/ThreeDPlaybackDock.tsx`
  - `apps/web/src/pages/Workbench/playback/PlaybackDock.tsx`、`PlaybackTimeline.tsx`、`playbackDockModel.ts`、`useScenePlaybackDockModel.ts`
  - `apps/web/src/pages/Workbench/shell/TrackContextBar.tsx`
  - `apps/web/src/pages/Workbench/shell/TrackWorkbenchPanel.tsx`
  - `apps/web/src/pages/Workbench/stages/three-d/CrossFrameJobCenter.tsx`
  - `apps/web/src/pages/Workbench/shell/SceneTracksSection.tsx`
  - `apps/web/src/pages/Workbench/stages/three-d/useCameraOriginalImage.ts`
  - `apps/web/src/api/asyncJobs.ts`、`apps/web/src/api/tasks.ts`
  - `apps/web/e2e/tests/workbench-pointcloud-edit.spec.ts`
  - `apps/web/e2e/tests/workbench-multimodal-camera-2d.spec.ts`（新建）
  - `CHANGELOG.md`
  - `YOAO-Labs/YOAO-Docs`（相机操作与导出格式见 [Outcome](#outcome)）
- [x] **Change**
  - **`ThreeDPlaybackDock` 切帧保持当前视角（单标签相机或分屏组合）** 在 `ThreeDPlaybackDock` 与折叠进度条上同时展示 3D 与当前相机 2D 标注密度指示（`playback-dock-camera-density` / `playback-scrubber-camera-density`）；切帧与播放时维持同场景 `canvasView`（含单标签相机与 `split` 分屏组合，目标帧缺失该相机时温和回落到 `3D 点云` 并给出提示 `当前帧缺少「<role>」相机，已切回 3D 点云视角`）；`useCameraOriginalImage` 支持 `retainPrevious` 防连续播放闪烁。
  - **独立 2D 相机粘轨迹与 `TrackContextBar`** 扩展 `StickySceneTrack` 记录 `ownerSensorRole` 与 `sceneTrackId`，在相机标签页或分屏 2D 焦点下开启 `轨迹` 作用域切到空帧时自动续接同相机 2D 轨迹（携带 `track_id`、`class_name`、`sensor_role`、`temporal_scope: "track"`）并在 `camera-2d-track-context-bar` 展示 `粘轨迹 #N` 与 `Esc` 脱离。
  - **`TrackWorkbenchPanel` 与 `SceneTracksSection` 多模态轨迹支持** 在 `SceneTracksSection` 区分 `3D 轨迹` 与 `<相机> 2D 轨迹` 标签并支持点击直跳对应相机；在 `TrackWorkbenchPanel` / `CrossFrameJobCenter` 跨帧传播与插值表单新增 `传感器作用域`（`仅 3D` / `仅当前相机 2D` / `3D + 已固化相机 2D`）与目标相机选择，自动随当前焦点推断默认作用域并透传 `sensor_scope` / `sensor_role`。
  - 迁移 `workbench-pointcloud-edit.spec.ts` 中失效的 `camera-modal-body` 用例，并新增 `workbench-multimodal-camera-2d.spec.ts` 覆盖画布标签页、可选 `3D | 2D` 分屏联动、2D 矢量标注、2D↔3D 关联、切帧保视角、粘轨迹、跨帧 2D 传播与导出。
  - 更新 `CHANGELOG.md` `Unreleased` 条目并在本计划末尾补齐 `## Outcome`。
- [x] **Result**
  - 多模态工作台完整打通跨帧 2D 相机轨迹连续标注、播放保视角（含分屏）、显式多模态传播插值与变更日志交付。
- [x] **Verification (Unit / Integration)**
  - 全栈多模态 Vitest 套件 21 文件 100/100 断言全通过，后端 DB 集成套件 17/17 通过，`pnpm --filter web build`、`pnpm --filter web typecheck`、`workbench-multimodal-camera-2d.spec.ts` 严格 TS 校验、`pnpm --filter web lint`（含 `lint:css-tokens`）、`pnpm openapi:check`、`pnpm lint:python`、`pnpm lint:comments`（0 新增注释）、`node scripts/check-doc-version-prefix.mjs` 与 `git diff --check` 全通过。
  - 局限说明：本地受限沙箱进程无法通过 `dev:worktree --mode e2e` 进程身份校验（`[dev:worktree] 无法核对运行进程身份；拒绝启动`），直接拉起 Playwright 亦被 `global-setup.ts` 夹具通道拦截；`workbench-multimodal-camera-2d.spec.ts` 已通过严格类型校验，待宿主工作树环境或远程 CI 执行。
- [x] **Verification (Live)**
  - 在隔离环境（`uvicorn` `127.0.0.1:18056` -> `annotation_test` + `vite preview` `127.0.0.1:15175`）用 `agent-browser` 驱动 20 帧真实多模态场景（第 19 帧刻意缺失 `camera_front`）：验证时间轴 5 个 `camera_front` 2D 密度点亮起 -> F0 创建独立 2D 轨迹 `#2` -> 进入 `split(camera_front)` 切到 F1 验证保持分屏且顶栏呈现 `粘轨迹 #2` -> 在 F1 续画自动继承同一 `track_id` 与 `scene_track_id` -> 打开非阻塞 `轨迹操作` 验证默认选中 `仅当前相机 2D` + `camera_front` -> 调用 `sensor_scope="camera"` 传播到 F2..F4（201）验证 F2 既生成派生 `#2` 框又保留原有手工 `sign` 框 -> 跳转 F19 验证自动回落 `3D 点云` 并弹出 `当前帧缺少「camera_front」相机，已切回 3D 点云视角` 提示；完成明暗双主题 Design Gate 截图审查。
- [x] **Verification (Perf)**
  - 生产构建（`vite preview`）20 帧连续切帧实测（F0–F18）：主干 3D 基线（`7de1b68d4`）全导航步进 `P50 = 182.1ms / P95 = 187.2ms`、`heapDelta = +1.53 MB`（连续播放 `+5.17 MB`）；`PR-7` 单标签 `camera-2d(camera_front)` 客户端渲染延迟 `P50 = 14.8ms / P95 = 19.0ms / max = 22.9ms`（远低于 `120ms` 阈值），冷缓存首轮 `heapDelta = +20.70 MB`（低于 `30 MB` 阈值）；`split(camera_front)` 客户端渲染延迟 `P50 = 16.7ms / P95 = 25.3ms / max = 35.8ms`（远低于 `160ms` 阈值），`heapDelta = +1.17 MB`（零 Konva 节点或图像缓存泄漏）。
- [x] **Rollback**
  - 回退 `PR-7` 提交即可回退前端播放保视角与跨帧表单入口，不影响已入库 2D 相机标注与 `PR-1` 到 `PR-6` 的核心标注与分屏能力。

---

## Outcome

七个切片均已提交至 `dev`，覆盖多模态工作台 2D 相机矢量标注、画布分屏、跨帧传播与导出。下表记录各切片当时的验证结果，不代表后续布局已经通过全部验收。

| PR   | Commit (`dev`) | 交付范围                                                                                                                                        | 核心验证证据                                                                                                                                                           |
| ---- | -------------- | ----------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| PR-1 | `43c944779`    | ADR-0215、Alembic `bo0550`、4 列唯一索引、`owner_sensor_role`、质检与 SQL 读契约                                                                | `bo0549 <-> bo0550` 往返迁移、87/87 pytest、`spatial_quality_command` P95 `99.68ms`（基线 `100.53ms`）                                                                 |
| PR-2 | `94338a565`    | Alembic `bo0551`、6 类 2D CRUD、`confirm_calibration`、`link-track`、分离 `scene-timeline` 与 OpenAPI/Web 类型                                  | `bo0550 <-> bo0551` 往返迁移、102/102 pytest、`GET /annotations?include_camera_members=true` P95 `10.33ms`（`+3.91ms`）                                                |
| PR-3 | `ad5d0ff39`    | Alembic `bo0552`、`sensor_scope` 跨帧传播/插值、`native_json` 无损往返、`coco-multicamera` v2 与 Python SDK                                     | `bo0551 <-> bo0552` 往返迁移、95/95 后端 + 46/46 SDK pytest、Celery 容器重载核验、真实 ZIP + `pycocotools` 校验、500 图 COCO `30.58ms` / 50 帧传播 `4975ms`（`1.15×`） |
| PR-4 | `e5d004ace`    | 项目 2D 单元配置、`MultimodalCanvasTabBar`、单一温常驻 `Camera2DStage`、`Camera3DProjectionKonvaLayer`、退役 `camera-modal`、快捷键隔离         | 256/256 Vitest、实机绘制 6 类矢量与刷新持久化、标签切换 P95 `37.3ms / 41.5ms`（`webglNew = 0`）                                                                        |
| PR-5 | `e5d1eb76e`    | Inspector 4 模态筛选与 3D「多相机 2D 成员」矩阵、`Camera2DSelectionCardContent`、缩略图 6 类 2D 实线叠加、独立 `useCamera2DHistory`             | 171/171 Vitest、实机闭环含 `标定已变更 -> 重新确认标定`、6 路停靠相机拖动 `cpuP95 = 14.2ms`（`+0.7ms`, `70.4fps`）                                                     |
| PR-6 | `7de1b68d4`    | `MultimodalCanvasSplitContainer`、`Alt+S` / `Alt+\``、`<1280px` 自动回落、`liveDraftPsrStore` 零全树重渲染投影与残差同步                        | 256/256 Vitest、1440/1200px 实机与明暗 Design Gate、分屏 3D 拖动 120 步 `cpuP95 = 12.6ms`（拖动中 `0` / 松手 `1` PATCH）                                               |
| PR-7 | `174fab193`    | 时间轴 2D 密度与切帧保视角（含缺失相机温和回落）、独立 2D 粘轨迹、`TrackWorkbenchPanel` 多模态 `sensor_scope`、Playwright E2E 与 `CHANGELOG.md` | 100/100 集成 Vitest + 17/17 后端 pytest、20 帧实机与明暗 Design Gate、单标签渲染 P95 `19.0ms` / 分屏 `25.3ms` / 分屏 `heapDelta = +1.17 MB`                            |

### 后续变更与验收边界

- `d492ea85d`、`53f7648e0` 和 `539cd6a3b` 将固定双窗格改为画布内的嵌套 Dockview。默认只打开 3D，可按需添加相机页签、拆分多个窗格或合并。PR-4 至 PR-7 的原始截图和性能记录不等于操作者已确认当前布局。
- 文档仓库 `d784c71` 已同步[相机标注](https://yoao-labs.github.io/YOAO-Docs/user-guide/workbench/pointcloud-projection)、[跨帧操作](https://yoao-labs.github.io/YOAO-Docs/user-guide/workbench/pointcloud-crossframe)、[用户导出指南](https://yoao-labs.github.io/YOAO-Docs/user-guide/reference/export-formats)和 [COCO 多相机 v2 契约](https://yoao-labs.github.io/YOAO-Docs/dev/reference/lidar-export-formats)。数据模型见 [ADR-0215](../../adr/archive/0215-multimodal-2d-camera-annotation-model.md)，交付记录见 [CHANGELOG](../../../CHANGELOG.md)。
- [相机端到端用例](../../../apps/web/e2e/tests/workbench-multimodal-camera-2d.spec.ts)已覆盖新布局，但原运行被环境身份检查拦截，未找到通过回执。[点云编辑用例](../../../apps/web/e2e/tests/workbench-pointcloud-edit.spec.ts)中的种框场景仍依赖旧弹窗控件。两者均不记作验收通过。

---

## 延后切片与当前未验证项

以下内容明确不在本计划 7 个 PR 范围内，待后续独立评审立项。

- **相机 `raster_mask` 笔刷与原子掩码编辑** 需扩展 `MaskSessionKey` 增加 `cameraRole`、`validate_task_mask_dimensions` 读相机尺寸，以及多掩码工作流适配，待矢量闭环稳定后单独拆计划。
- **相机交互式 SAM / AI 预标与二次推理** 需扩展 `mlBackendsApi.interactiveAnnotate` 请求体与 `Prediction` 表支持 `sensor_role` / `sensor_dataset_item_id`，避免在首期引入大范围推理管道改造。
- **纯多相机无 LiDAR 场景** 当前 `prepare_pointcloud_frames` 与 `point-cloud/manifest` 依赖 `primary_lidar`，本次不扩展无点云项目类型。
- **已实测基线** 全部 7 个 PR 的主干性能基线与变更后实测值均已在隔离环境采样并记录于对应 PR 的 `Verification (Perf)` 条目与上方 `Outcome` 总表。
