# 多模态工作台可视化传感器标定工具实施计划

> Status: awaiting approval
> Release milestone: Not yet determined
> Scope note: 本计划跨空间资产契约、数据库迁移、标定板视觉求解服务、SDK、WebGPU 与 Konva 投影几何核以及多模态工作台交互界面，按 6 个可独立验收的 PR 分阶段落地。

## 目标与变更总览

将多模态工作台（`data_type = "lidar"`，点云加多路相机）现有的离线纯 JSON 标定抽屉（`SensorCalibrationSheet.tsx`）升级为画布内嵌的可视化传感器标定工作套件，消除盲改原始矩阵、未标定相机无法初始化、缺乏镜头畸变表达以及单帧修改无法跨帧同步四项核心短板。

本次规划确认了四项产品与架构边界。

1. **全套标定求解与调参能力** 覆盖 6-DoF 外参与内参畸变可视化微调、3D 相机视锥 `TransformControls` Gizmo 拖拽、2D 与 3D 对应特征点拾取求解（EPnP 初值加 Levenberg-Marquardt 非线性精化，支持无初值相机从零标定），以及棋盘格、AprilTag 与 ChArUco 标定板图像自动提角点求解内参与畸变。
2. **镜头畸变数据契约扩展** 在 `SensorCalibration` 中向后兼容地扩展可选的相机畸变模型（`pinhole` 理想针孔、`radtan` 径向切向五参数 `[k1, k2, p1, p2, k3]`、`fisheye` 等距鱼眼四参数 `[k1, k2, k3, k4]`）。存量无畸变数据的规范化 JSON 与 SHA-256 `calibration_digest` 保持逐字节兼容，零误伤既有标注的 `calibration_stale` 状态。
3. **未标定相机初始化与三级传播作用域** 打通未标定相机首次创建 `revision = 1` 的完整链路，并支持将标定保存至**当前帧**（单 `DatasetItem`）、**当前 Scene 同名相机全部帧**或**整个 Dataset 同名相机全部帧**，内置多帧抽样交叉验证预览、异构基线冲突预检与跨项目共享数据集的超级管理员保护。
4. **画布内嵌双屏联动标定工作模式** 复用中央 `MultimodalCanvasDockview` 自动展开 `3D 点云 | 目标相机 2D` 并排分屏，左屏实时驱动 3D 相机视锥与 WebGPU 或 Worker 点云 RGB 着色，右屏实时渲染视锥裁剪后的高密度点云投影（深度、反射率、Z 高度、深度不连续边缘四档模式）与图像边缘辅助层。搭配扁平分区的紧凑标定工作面板，退役遮挡画布的 `SensorCalibrationSheet` 抽屉，同时保留高级矩阵 JSON 导入导出、按住对比基线与追加式 Revision 历史回溯。

## 当前状态与待决项

- **当前状态** 计划草案已就绪，等待维护者确认后按依赖顺序启动实施。执行证据将记录在 `docs/plans/evidence/1797223730_visual-sensor-calibration-workbench/calibration-run-ledger.md`。
- **已完成切片** 无。
- **待验证工程边界**
  - `apps/api` 容器镜像引入 `opencv-python-headless` 后的非可编辑锁文件构建体积与冷启动耗时需在 `PR-2` 实测锁定。
  - WebGPU 点云着色节点 `cameraTextureColorNode.ts` 在开启 `fisheye` 与 `radtan` 畸变分支后的寄存器压力与 100 万点帧率需在 `PR-3` 通过基准脚本实测核验。
  - 标定与畸变模型暂用 `0216`。提交决策前按 [ADR 编号规则](../adr/README.md#命名)核对主目录与归档目录的最新编号。

## 核心架构设计与形态对比

在编码前对四个跨模块边界分别对比两种候选形态，统一选取单一状态所有者、非法状态不可表示且调用方心智负担最小的方案。

### 1. 标定与畸变真值模型（对比两种形态后定型）

- **候选形态 A（放弃）** 维持 `SensorCalibration` 仅存 `intrinsic`、`extrinsic`、`rect`，将畸变系数与欧拉角分解另存到旁路表或 `DatasetItem.metadata` 其他松散键。该形态会把单一几何投影真值拆给两个写所有者，导致 `calibration_digest` 无法感知畸变变更，畸变修改后关联 2D 标注不会进入 `calibration_stale` 待复核状态。
- **选定形态 B** 升级权威值对象 `SensorCalibration`，并以规范化序列化维持存量哈希不变。
  - 字段定义为 `extrinsic: float[16]`（行优先 `4x4`，数据集 `axis_convention` 系到相机光学系）、`intrinsic: float[9]`（行优先 `3x3`）、`rect: float[16] | None`、`camera_model: Literal["pinhole", "radtan", "fisheye"] = "pinhole"`、`distortion: list[float] | None = None`。
  - 类型层不变量约束：`camera_model == "pinhole"` 时 `distortion` 必须为 `None`（全零数组在边界解析时自动归一为 `pinhole` 加 `None`）；`camera_model == "radtan"` 时 `distortion` 固定 5 个有限浮点数 `[k1, k2, p1, p2, k3]`；`camera_model == "fisheye"` 时固定 4 个有限浮点数 `[k1, k2, k3, k4]`。
  - 规范化哈希契约：当 `camera_model == "pinhole"` 且 `distortion is None` 时，规范化 JSON 文档仅输出 `extrinsic`、`intrinsic`、`rect` 三个原有键，确保全部存量数据集的 SHA-256 `calibration_digest` 零变化；仅当启用非针孔畸变模型时才将 `camera_model` 与 `distortion` 纳入规范化 JSON 与哈希计算。
  - 6-DoF 平移与欧拉角 `(tx, ty, tz, roll, pitch, yaw)` 及内参 `(fx, fy, cx, cy, skew, fov)` 全部作为前端工作会话的纯函数派生视图，在编辑时通过极分解或 SVD 正交化合成严格满足 `det(R) = +1` 的 `SO(3)` 旋转矩阵，并在持久化边界通过 `unapplyConventionToExtrinsic` 从工作台 `ISO-8855` 系精确转回数据集 `axis_convention` 系，绝不双写冗余角度字段。

### 2. 未标定初始化与三级批量传播（对比两种形态后定型）

- **候选形态 A（放弃）** 前端查询 Scene 或 Dataset 下的所有任务并循环调用单帧 `PATCH /calibration`。200 帧序列会产生 200 次串行或并发事务，中途失败会留下半标定场景，且仍被单帧 SQL 的 `camera_calibration_missing` 拦截。
- **选定形态 B** 后端提供原子预检与单事务批量应用服务（遵循 ADR-0211 单体服务层演进原则，复用 `sensor_calibration_revisions` 与 `dataset_items.metadata` 同一权威存储）。
  - **未标定相机零基线契约**：`GET /api/v1/tasks/{task_id}/point-cloud/cameras/{camera_role}/calibration` 对无标定相机返回 `current_revision = 0`、`current_digest = null`、`items = []`（不再抛 404）。写入端当数据库无现存标定时接受 `expected_revision = 0` 且 `expected_digest = null`，原子写入首个 `revision = 1` 并同步 `dataset_items.metadata.calibration`。同时在 `AnnotationService` 中补齐判定：若相机此前无标定而存在已关联 `scene_track_id` 且 `calibration_digest IS NULL` 的 2D 标注，相机完成首次标定后该标注自动标记 `calibration_stale = true`，引导人工确认或采用新投影。
  - **三级作用域预检与批量提交**：新增 `POST .../calibration/preflight` 与 `POST .../calibration/apply`，支持 `scope: "frame" | "scene" | "dataset"`。
    - `preflight` 在只读快照下汇总目标 `camera_role` 匹配到的 `target_item_count`、`uncalibrated_count`、`distinct_digest_count`（现有不同标定哈希数）、`affected_task_count`、`affected_linked_annotation_count`、`shared_across_projects` 以及绑定全体目标项 `(dataset_item_id, revision, digest)` 的 `scope_token`。
    - `apply` 校验 `Idempotency-Key`、`scope_token` 与权限（单项目独占数据集允许项目所有者或超级管理员；`shared_across_projects = true` 时仅允许超级管理员）。若目标范围内原本存在多份不同标定（`distinct_digest_count > 1`，例如逐帧动态补偿外参），必须显式携带 `allow_heterogeneous_override = true` 方可执行，防止误抹除逐帧差异化外参。单事务内按 `dataset_item_id` 排序加 `FOR UPDATE NOWAIT` 锁，逐项追加新 `revision`（已同哈希的帧幂等跳过不造空版本），并记录批量审计事件。

### 3. 前后端双引擎求解器职责切分（对比两种形态后定型）

- **候选形态 A（放弃）** 将 6-DoF 微调、PnP 和棋盘格角点检测全部塞进前端，引入数十 MB 的 OpenCV.js WASM 包；或将每次滑杆微调与选点 PnP 全部发往后端 HTTP 计算。前者拖慢工作台包体积与首屏编译，后者在交互微调时引入网络往返延迟。
- **选定形态 B** 按“高频交互零延迟归前端纯 TS，重图像亚像素检测与多视图光束法平差归后端 Python”切分。
  - **前端纯函数几何与实时求解层**（零新增第三方重依赖）：
    - `calibrationTransform.ts` 负责坐标系双向互转（`ISO-8855` 车体系、相机光学系、数据集源坐标约定系）、`SO(3)` 极分解正交化及内参视场角换算。
    - `pnpSolver.ts` 用双精度 `Float64Array` 实现去畸变归一化、**EPnP** 闭式初值求解（兼容任意非共面与共面 3D 点集，`N >= 4` 无需初值）以及带 Huber 鲁棒核的 **Levenberg-Marquardt** 重投影误差最小化（支持固定内参仅求 6-DoF 外参，或在 `N >= 6` 时联合精化等效焦距 `f`）。耗时低于 2ms，点击即出结果。
  - **后端标定板视觉求解服务**（`apps/api` 引入无 GUI 依赖的 `opencv-python-headless`）：
    - `camera_target_calibration.py` 封装棋盘格（`findChessboardCornersSB` 扇区亚像素检测）、AprilTag（`DICT_APRILTAG_36h11`、`25h9`、`16h5`）与 ChArUco 板角点检测，以及张正友多视图针孔径向切向标定（`cv2.calibrateCamera`）与 Kannala-Brandt 鱼眼标定（`cv2.fisheye.calibrate`）。
    - 支持两种输入源：直接引用当前 Scene 或 Dataset 内已入库的相机帧 `dataset_item_id`，或由用户在标定面板内临时上传本地标定板照片（严格限制单请求图片数、字节上限与像素尺寸，在内存解码提取角点坐标后立即丢弃原始字节，绝不写入正式数据集对象存储）。同时支持单帧“标定板 2D 角点加 3D 点云标定板平面拟合”联合外参初值求解。

### 4. 画布内嵌标定工作模式与状态隔离（对比两种形态后定型）

- **候选形态 A（放弃）** 在编辑滑杆时直接改写 TanStack Query 的 `pointCloudManifest` 缓存，或新开独立全屏 Modal 挂载第二套 Three.js WebGL/WebGPU 渲染器与第二套 Konva Stage。前者在取消编辑或切帧时会污染全局标注状态，后者会造成双倍显存占用与上下文丢失风险。
- **选定形态 B** 在现有 `ThreeDWorkbench` 与 `MultimodalCanvasDockview` 上叠加单一 `CalibrationWorkspaceStore` 草稿覆盖层。
  - 会话状态采用判别联合：`{ status: "inactive" } | { status: "active"; cameraRole: string; taskId: string; baseline: CalibrationBaselineSnapshot; draft: SensorCalibration; activeTab: "tune" | "pnp" | "board" | "matrix"; referenceFrame: "camera" | "vehicle_iso"; comparingBaseline: boolean; sandboxReadOnly: boolean; correspondences: readonly CorrespondencePair[]; overlay: CalibrationOverlayConfig; history: CalibrationDraftHistory }`，杜绝散落的布尔开关状态不同步。
  - 标定模式激活时，仅向目标 `cameraRole` 的 `Camera2DStage`、`PointCloudScene` 视锥 Gizmo 与点云着色管线注入 `liveCalibrationOverride = comparingBaseline ? baseline.calibration : draft`。松开滑杆前 WebGPU 点云着色仅更新 GPU Uniform 矩阵与畸变向量（0 纹理重传，60fps 实时着色），滑杆停止 120ms 后异步刷新遮挡深度栅格；按住反斜杠 `\` 键或面板“按住对比基线”按钮即可在 1 帧内切换原标定与草稿重投影效果。

### 系统数据流

```text
+---------------------------------------------------------------------------------------+
| MultimodalCanvasDockview (标定模式自动展开 3D 点云 | 目标相机 2D 并排分屏)              |
|                                                                                       |
|  [左窗格: PointCloudScene]                    [右窗格: Camera2DStage + Konva Layers]  |
|   - 实时 WebGPU/Worker 点云 RGB 重着色          - 视锥优先采样最高 50k 点云重投影叠加   |
|   - 3D 相机视锥体线框 + TransformControls       - 深度 / 反射率 / 高度 / 深度边缘着色   |
|   - PnP 模式: 3D 特征点拾取与邻域吸附           - 图像 Sobel 边缘增强叠加               |
|   - 标定板模式: 3D 标定板平面框选 RANSAC        - PnP 4x 放大镜选点 + 残差矢量箭头      |
+-------------------------------------------+-------------------------------------------+
                                            |
                                            v
+---------------------------------------------------------------------------------------+
| CalibrationWorkbenchPanel (扁平分区检视器，无嵌套卡片)                                  |
|  [6-DoF 与内参微调]  [2D<->3D 选点 PnP]  [标定板自动内参]  [矩阵 JSON 与 Revision 历史] |
|  [多帧抽样交叉验证条: 首帧 | 中间帧 | 末帧 | 高标注帧]   [按住对比基线] [本地撤销/重做]  |
|  [保存作用域: 仅当前帧 | 当前 Scene 同名相机 | 整个 Dataset 同名相机] -> Preflight/Apply |
+---------------------+-------------------------------------------+---------------------+
                      |                                           |
     前端纯 TS 实时计算 (< 2ms)                          后端 FastAPI + SQLAlchemy + OpenCV
  - calibrationTransform (SO(3) + 坐标约定互转)         - POST .../calibration/preflight
  - pnpSolver (去畸变 + EPnP + Huber LM)               - POST .../calibration/apply (bo0553)
  - WebGPU TSL 畸变着色 Uniform                        - POST /point-cloud/calibration/detect-target
                                                       - POST /point-cloud/calibration/solve-intrinsics
```

### 实施基线

主干 `dev` 基线为 `539cd6a3b`（Alembic 头部 `bo0552`）。每个 PR 在独立隔离工作树中实施并在一次性隔离测试数据库（`pnpm dev:worktree -- exec --mode test`）及真实 Chromium 会话（`agent-browser` 与 Playwright）中完成单元、实时交互与性能三重门禁验证后再推进下一阶段。

## PR 顺序与依赖图

落地顺序为 `PR-1`，随后 `PR-2` 与前端主链 `PR-3 -> PR-4 -> PR-5` 并行推进，最终在 `PR-6` 汇合闭环。其中 `PR-4`、`PR-5`、`PR-6` 变更工作台用户界面与交互体验，合并前必须经过操作者人工视觉与交互审查。

```text
PR-1 (trunk: ADR-0216 + 畸变契约 + 未标定初始化 + 三级批量 Preflight/Apply + SDK)
  |
  +--------------------------------------+
  |                                      |
  v                                      v
PR-2 (depends on PR-1:                 PR-3 (depends on PR-1:
      棋盘格/AprilTag/ChArUco                前端畸变投影核 + WebGPU 畸变 Uniform +
      角点检测与内参求解 API/SDK)             6-DoF 变换与 EPnP+LM 纯函数求解器)
  |                                      |
  |                                      v
  |                                    PR-4 (depends on PR-3)                  [Review-Gated]
  |                                          画布内嵌分屏标定模式 + 视觉对齐层 +
  |                                          6-DoF/内参面板 + 3D 视锥 Gizmo
  |                                      |
  |                                      v
  |                                    PR-5 (depends on PR-4)                  [Review-Gated]
  |                                          2D<->3D 放大镜选点联动 +
  |                                          零初值 PnP 可视化求解闭环
  |                                      |
  +--------------------------------------+
  |
  v
PR-6 (depends on PR-2, PR-5)                                                   [Review-Gated]
      标定板内参向导 UI + 多帧抽样交叉验证 +
      三级作用域批量保存闭环 + 全链路 E2E 与文档
```

| PR ID    | 依赖             | 可并行分支               | 人工审查门 | 主要触达文件范围                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                            |
| -------- | ---------------- | ------------------------ | ---------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **PR-1** | 无（从主干切出） | 否                       | 否         | `docs/adr/0216-visual-sensor-calibration-and-distortion-model.md`, `apps/api/alembic/versions/0553_*.py`, `apps/api/alembic/sql/0553_*.sql`, `apps/api/app/modules/assets_catalog/{spatial_values,spatial_contract,spatial_workflow,axis_sniff}.py`, `apps/api/app/services/{assets_spatial,pointcloud_projection,sensor_calibration_batch,annotation}.py`, `apps/api/app/schemas/multicamera_annotation.py`, `apps/api/app/api/v1/tasks/multicamera_annotations.py`, `apps/api/openapi.snapshot.json`, `packages/python-sdk/*`, `apps/web/src/types/index.ts`, `apps/web/src/api/tasks.ts` |
| **PR-2** | PR-1             | 与 PR-3、PR-4、PR-5 并行 | 否         | `apps/api/pyproject.toml`, `apps/api/uv.lock`, `apps/api/app/schemas/point_cloud_calibration.py`, `apps/api/app/services/camera_target_calibration.py`, `apps/api/app/api/v1/point_cloud_calibration.py`, `apps/api/app/api/v1/router.py`, `apps/api/openapi.snapshot.json`, `packages/python-sdk/*`, `apps/web/src/api/pointCloudCalibration.ts`                                                                                                                                                                                                                                           |
| **PR-3** | PR-1             | 与 PR-2 并行             | 否         | `apps/web/src/pages/Workbench/stages/three-d/geometry/{projection,depthmap,colorize,frustum,calibrationTransform,pnpSolver}.ts` 及对应 `.test.ts`, `apps/web/src/pages/Workbench/stages/three-d/rendering/{cameraTextureColorNode,cameraTextureResources}.ts`, `apps/web/src/pages/Workbench/stages/three-d/Camera3DProjectionKonvaLayer.tsx`                                                                                                                                                                                                                                               |
| **PR-4** | PR-3             | 与 PR-2 并行             | **是**     | `apps/web/src/hooks/useSensorCalibration.ts`, `apps/web/src/pages/Workbench/stages/three-d/{calibrationWorkspaceStore,CalibrationWorkbenchPanel,CalibrationMatrixHistoryTab,calibrationDraft}.ts(x)`, `apps/web/src/pages/Workbench/stages/three-d/{PointCloudScene,usePointCloudScene,Camera2DStage,Camera3DProjectionKonvaLayer,MultimodalCanvasDockview,ThreeDWorkbench}.ts(x)`, `apps/web/src/pages/Workbench/state/hotkeys.ts`, 退役 `SensorCalibrationSheet.tsx`                                                                                                                      |
| **PR-5** | PR-4             | 与 PR-2 并行             | **是**     | `apps/web/src/pages/Workbench/stages/three-d/{CalibrationCorrespondenceKonvaLayer,CalibrationPnpTab,CalibrationLoupeOverlay}.tsx`, `apps/web/src/pages/Workbench/stages/three-d/{PointCloudScene,Camera2DStage,CalibrationWorkbenchPanel,ThreeDWorkbench,calibrationWorkspaceStore}.ts(x)`                                                                                                                                                                                                                                                                                                  |
| **PR-6** | PR-2, PR-5       | 否                       | **是**     | `apps/web/src/pages/Workbench/stages/three-d/{CalibrationTargetBoardTab,CalibrationTargetKonvaLayer,CalibrationBatchSaveBar,CalibrationMultiFrameStrip}.tsx`, `apps/web/src/pages/Workbench/stages/three-d/{CalibrationWorkbenchPanel,ThreeDWorkbench,calibrationWorkspaceStore}.ts(x)`, `apps/web/e2e/tests/workbench-visual-calibration.spec.ts`, `CHANGELOG.md`, `YOAO-Labs/YOAO-Docs` 相关页面                                                                                                                                                                                          |

---

## PR-1. 标定与畸变数据契约 ADR、未标定初始化与三级批量应用后端能力

- [ ] **Depends on** 无，直接从主干 `dev` 切出（Alembic 依赖 `bo0552`）。
- [ ] **Files**
  - `docs/adr/0216-visual-sensor-calibration-and-distortion-model.md`（新建）
  - `apps/api/alembic/versions/0553_visual_calibration_distortion_and_init.py`（新建，revision `bo0553`，down_revision `bo0552`）
  - `apps/api/alembic/sql/0553_visual_calibration_distortion_and_init.sql` 与 `.previous.sql`（新建）
  - `apps/api/app/modules/assets_catalog/spatial_values.py`
  - `apps/api/app/modules/assets_catalog/spatial_contract.py`
  - `apps/api/app/modules/assets_catalog/spatial_workflow.py`
  - `apps/api/app/modules/assets_catalog/axis_sniff.py`
  - `apps/api/app/services/assets_spatial.py`
  - `apps/api/app/services/sensor_calibration_batch.py`（新建）
  - `apps/api/app/services/pointcloud_projection.py`
  - `apps/api/app/services/annotation.py`
  - `apps/api/app/schemas/multicamera_annotation.py`
  - `apps/api/app/api/v1/tasks/multicamera_annotations.py`
  - `apps/api/openapi.snapshot.json`
  - `packages/python-sdk/api-coverage.toml`
  - `packages/python-sdk/src/yoao/point_cloud_models.py`
  - `packages/python-sdk/src/yoao/point_cloud.py`
  - `packages/python-sdk/src/yoao/client.py`
  - `packages/python-sdk/tests/test_point_cloud_calibration.py`（新建）
  - `apps/api/tests/test_sensor_calibration_distortion_and_batch.py`（新建）
  - `apps/web/src/types/index.ts`、`apps/web/src/api/tasks.ts`（并运行 `pnpm codegen`）
- [ ] **Change**
  - 编写 ADR-0216，锁定 `SensorCalibration` 畸变模型（`pinhole`、`radtan`、`fisheye`）、存量无畸变 SHA-256 哈希零变更规范化规则、未标定零基线初始化契约以及 `frame / scene / dataset` 三级批量传播事务边界。
  - 在 `spatial_values.py` 与 `multicamera_annotation.py` 扩展 `SensorCalibration`，校验 `radtan` 5 参数与 `fisheye` 4 参数有限数值约束，并在 `canonical_calibration_document` 与 `calibration_digest` 中保证默认 `pinhole` 输出与旧版逐字节一致。
  - 在 `bo0553` 升级 `_spatial_calibration_valid`、`_spatial_normalize_calibration`、`lock_spatial_calibration_facts` 与 `update_spatial_calibration`，支持畸变字段校验，并允许未标定相机在 `expected_revision = 0` 且 `expected_digest IS NULL` 时写入首个 `revision = 1` 并更新 `dataset_items.metadata.calibration`。
  - 修改 `GET /{task_id}/point-cloud/cameras/{camera_role}/calibration`，对未标定相机返回 `current_revision = 0`、`current_digest = null`、`items = []`。
  - 在 `sensor_calibration_batch.py` 与 `multicamera_annotations.py` 实现 `POST .../calibration/preflight` 与 `POST .../calibration/apply`（支持 `scope = "frame" | "scene" | "dataset"`、`scope_token` 乐观并发校验、`allow_heterogeneous_override` 异构外参保护、跨项目共享相机仅限超级管理员修改、`Idempotency-Key` 幂等重放与批量审计记录）。
  - 升级 `pointcloud_projection.py` 与 `axis_sniff.py`，支持 `radtan` 与 `fisheye` 正向畸变投影，并在非针孔畸变下对 3D 框可见裁剪棱边执行 8 段细分采样以保证投影包络框与 `projection_residual` 质检精度。
  - 修复 `apps/api/app/services/annotation.py` 中 `calibration_stale` 计算，使原本未标定相机上已关联 `scene_track_id` 的 2D 标注在相机首次完成标定后正确暴露 `calibration_stale = true`。
  - 同步导出 `openapi.snapshot.json`、前端类型生成与 Python SDK 方法及 `api-coverage.toml` 登记。
- [ ] **Result**
  - 后端与 Python SDK 完整支持未标定相机创建首个标定、针孔及广角鱼眼畸变存储与投影质检，以及单帧、Scene 级、Dataset 级安全原子传播，且所有存量点云任务的标定哈希与质检结果 100% 保持不变。
- [ ] **Verification (Unit / Integration)**
  - 在隔离测试库执行 `alembic upgrade head`、`alembic downgrade bo0552` 与再升级往返测试，运行 `scripts/test_alembic_migration_policy.py`。
  - 运行 `test_sensor_calibration_distortion_and_batch.py` 覆盖：存量 `pinhole` 哈希一致性、`radtan` / `fisheye` 参数长度与非有限值拒绝、未标定相机 `revision 0 -> 1` 初始化、并发 409 冲突、`scene` 与 `dataset` 批量应用、异构外参未授权拦截、跨项目共享数据集 403 拦截、首次标定后关联 2D 标注转为 `calibration_stale`，以及 SDK `test_openapi_contract.py` 与 `test_point_cloud_calibration.py`。
- [ ] **Verification (Live)**
  - 在独立工作树测试栈启动 FastAPI，构造一个 10 帧未标定多相机 Scene（含第 0 帧关联 2D 标注），通过真实 HTTP 依次调用 `GET /calibration`（断言返回 `current_revision = 0`）、`POST /calibration/preflight`（`scope = "scene"`，断言 `target_item_count = 10`、`uncalibrated_count = 10`）、`POST /calibration/apply` 提交一组 `radtan` 标定；随后随机抽查第 0 帧与第 9 帧 `GET /point-cloud/manifest` 及 `GET /annotations?include_camera_members=true`，断言 10 帧全部升至 `revision = 1` 且第 0 帧关联 2D 标注返回 `calibration_stale = true`。
- [ ] **Verification (Perf)**
  - 指标与探针：单 Scene 200 帧同名相机批量 `POST /calibration/apply` 端到端事务耗时（PostgreSQL 隔离测试库实测）。
  - 基线与失败阈值：先测量主干单帧 `PATCH /calibration` P95 耗时作为参考基线；200 帧批量 `apply` P95 超过 `400ms` 或发生逐帧 N+1 往返锁等待即判定失败（目标通过批量集合锁与集合写入控制在 `150ms` 内）。
- [ ] **Rollback**
  - 若尚未写入含 `camera_model != "pinhole"` 的新版本行，可直接 `alembic downgrade bo0552`；若已有新版本行，保留只读兼容并关闭 `/preflight` 与 `/apply` 路由入口，不删除已落盘审计与 `sensor_calibration_revisions` 历史。

---

## PR-2. 标定板（棋盘格 / AprilTag / ChArUco）自动角点检测与内参畸变求解服务

- [ ] **Depends on** PR-1（可与 PR-3、PR-4、PR-5 并行开发）。
- [ ] **Files**
  - `apps/api/pyproject.toml`、`apps/api/uv.lock`
  - `apps/api/app/schemas/point_cloud_calibration.py`（新建）
  - `apps/api/app/services/camera_target_calibration.py`（新建）
  - `apps/api/app/api/v1/point_cloud_calibration.py`（新建）
  - `apps/api/app/api/v1/router.py`
  - `apps/api/openapi.snapshot.json`
  - `packages/python-sdk/api-coverage.toml`
  - `packages/python-sdk/src/yoao/point_cloud_models.py`
  - `packages/python-sdk/src/yoao/point_cloud.py`
  - `apps/api/tests/test_camera_target_calibration.py`（新建）
  - `apps/web/src/api/pointCloudCalibration.ts`（新建，并运行 `pnpm codegen`）
- [ ] **Change**
  - 在 `apps/api` 引入 `opencv-python-headless` 并锁定 `uv.lock`。
  - 实现纯领域计算服务 `camera_target_calibration.py`（在线程池 `asyncio.to_thread` 中运行计算密集型 OpenCV 例程，避免阻塞事件循环）：
    - 支持三类标定板规格：`chessboard`（内角点行列数 `rows × cols`、方格边长 `square_size_m`）、`apriltag_grid`（家族 `tag36h11` / `tag25h9` / `tag16h5`、行列数、单码边长 `tag_size_m`、间距 `tag_spacing_m`）、`charuco`（行列数、方格边长、ArUco 边长与字典）。
    - 角点检测能力 `detect_calibration_target`：支持读取授权项目内已有相机 `dataset_item_id` 原图，或接受临时上传图像（单张上限 `15MB`、分辨率上限 `8192×8192`，内存解码提取角点后立即释放字节，零对象存储写入）；输出亚像素 2D 角点列表、对应标定板局部 3D 坐标、画面覆盖率评分与模糊或倾角不足告警。
    - 多视图内参求解能力 `solve_camera_intrinsics`：输入 `3..40` 组已检测角点观测与目标模型（`pinhole`、`radtan`、`fisheye`），执行多视图单应初始化与光束法平差，输出 `(intrinsic, camera_model, distortion)`、全局重投影 `rms_px`、逐图重投影误差与内参条件数诊断。
    - 单帧标定板外参对齐能力 `solve_board_lidar_extrinsic`：当提供单帧已检测标定板 2D 角点（加已知内参）以及用户在 3D 点云框选出的标定板点集（后端执行 RANSAC 平面拟合与矩形边界角点配准，或直接接收 3D 板角点），输出 `lidar -> camera` 的 4x4 `extrinsic` 初值及平面法向与角点残差。
  - 在 `point_cloud_calibration.py` 暴露 `/api/v1/point-cloud/calibration/detect-target`、`/solve-intrinsics` 与 `/solve-board-extrinsic`，校验当前用户的项目可见性与速率/字节预算，更新 OpenAPI 快照、前端 API 客户端与 Python SDK。
- [ ] **Result**
  - 平台具备无状态的工业级棋盘格、AprilTag 与 ChArUco 亚像素角点提取、针孔/广角/鱼眼内参自动标定与单帧标定板激光雷达联合外参初值求解能力，临时标定板照片不污染业务数据集。
- [ ] **Verification (Unit / Integration)**
  - 用合成精确几何投影生成已知真值（`fx = 1150, fy = 1148, cx = 962, cy = 538`、`radtan` 畸变 `k1 = -0.28, k2 = 0.09, p1 = 0.001, p2 = -0.001` 及 `fisheye` 畸变 `k1 = -0.05, k2 = 0.01`）的 12 张不同姿态棋盘格与 AprilTag 测试图像，在 `test_camera_target_calibration.py` 断言：角点检出率 100%、求解出的 `fx/fy/cx/cy` 相对真值误差 `< 0.5%`、重投影 `rms_px < 0.35px`、超限大图/损坏字节/点数不足均返回结构化 422 诊断而非 500。
  - 验证非可编辑安装与 `packages/python-sdk` OpenAPI 覆盖检查全部通过。
- [ ] **Verification (Live)**
  - 在独立工作树启动真实 API 服务，通过 HTTP `multipart/form-data` 上传 8 张合成畸变棋盘格图片至 `/detect-target` 再调用 `/solve-intrinsics`，接着将该内参与一组合成点云标定板平面点提交至 `/solve-board-extrinsic`，断言最终产出的 `SensorCalibration` 可直接通过 PR-1 的 `/calibration/apply` 落库并成功通过重投影核验。
- [ ] **Verification (Perf)**
  - 指标与探针：`1920×1080` 图像单张 `detect-target` 耗时与 15 张视图 `solve-intrinsics` 耗时，以及并发请求下的事件循环延迟探针。
  - 基线与失败阈值：单张 `1920×1080` 角点检测 P95 超过 `250ms`、15 视图内参求解 P95 超过 `600ms`，或计算期间阻塞 FastAPI `/health` 响应超过 `30ms` 即判定失败。
- [ ] **Rollback**
  - 从 `router.py` 卸载 `point_cloud_calibration` 路由并回退 `opencv-python-headless` 依赖即可，不涉及任何数据库表结构回滚。

---

## PR-3. 前端畸变几何核、WebGPU 实时着色 Uniform 与 6-DoF / PnP 纯函数求解器

- [ ] **Depends on** PR-1（可与 PR-2 并行开发）。
- [ ] **Files**
  - `apps/web/src/pages/Workbench/stages/three-d/geometry/projection.ts` 与 `projection.test.ts`
  - `apps/web/src/pages/Workbench/stages/three-d/geometry/depthmap.ts` 与 `depthmap.test.ts`
  - `apps/web/src/pages/Workbench/stages/three-d/geometry/colorize.ts` 与 `colorize.test.ts`
  - `apps/web/src/pages/Workbench/stages/three-d/geometry/frustum.ts` 与 `frustum.test.ts`
  - `apps/web/src/pages/Workbench/stages/three-d/geometry/calibrationTransform.ts` 与 `calibrationTransform.test.ts`（新建）
  - `apps/web/src/pages/Workbench/stages/three-d/geometry/pnpSolver.ts` 与 `pnpSolver.test.ts`（新建）
  - `apps/web/src/pages/Workbench/stages/three-d/rendering/cameraTextureColorNode.ts` 与 `cameraTextureColorNode.test.ts`（新建或扩展）
  - `apps/web/src/pages/Workbench/stages/three-d/rendering/cameraTextureResources.ts`
  - `apps/web/src/pages/Workbench/stages/three-d/Camera3DProjectionKonvaLayer.tsx`
- [ ] **Change**
  - 统一升级前端正向投影与反向射线解算支持 `pinhole`、`radtan` 与 `fisheye`：
    - 在 `projection.ts`、`depthmap.ts`、`colorize.ts` 中接入畸变正向映射；对 `projectSingleBoxToCameraPixels` 与 `projectBoxToNormalizedBbox` 在非针孔畸变开启时对可见 3D 框棱边进行分段投影，使 2D 画面上的 3D 线框真实贴合广角/鱼眼弯曲边缘，并与后端 Python `pointcloud_projection.py` 数值对齐。
    - 在 `projection.ts`（`unprojectPixelAtDepth`）与 `frustum.ts`（`centralRay`、`fitCameraSeedBox`）实现 Newton-Raphson 迭代去畸变反解，保证畸变相机上的 `seed3d` 2D 拉框种 3D 框依然几何精确。
  - 升级 `Camera3DProjectionKonvaLayer.tsx` 的 `projectPointCloudToCameraPixels`：
    - 改为“先按相机前方近平面与视锥包络过滤，再在视锥内均匀步进采样最高 `50,000` 点”，解决原固定全局步长把 80% 以上采样额度浪费在相机背后点云的问题。
    - 支持四档标定视觉对齐着色模式：`depth`（距离色带）、`intensity`（激光反射率色带，用于对齐车道线与交通牌高反特征）、`height`（Z 轴高度色带，用于对齐路沿与地面水平度）、`depth_edge`（邻域深度跳变点高亮，用于对齐电线杆与车身轮廓），并支持距离裁剪区间 `[minDepth, maxDepth]`、点半径与不透明度参数。
  - 升级 WebGPU 点云着色着色器 `cameraTextureColorNode.ts`：为每个相机槽位增加 `cameraModel`、`distortion0 (vec4)`、`distortionK3 (float)` Uniform，并暴露零纹理重分配的 `updateCalibrationUniforms(samples)` 快速通道，供滑杆与 Gizmo 拖拽时以 60fps 实时刷新 3D 点云上的相机 RGB 贴图投影。
  - 新建 `calibrationTransform.ts`：实现 `axisConvention` 与 `ISO-8855` 双向无损外参变换（`applyConventionToExtrinsic` 与逆函数 `unapplyConventionToExtrinsic`）、SVD/极分解 `SO(3)` 旋转正交化、车体系与相机光学系双参考系下的 6-DoF `(tx, ty, tz, roll, pitch, yaw)` 参数读写，以及内参 `(fx, fy, cx, cy, skew, hfovDeg, vfovDeg)` 双向派生。
  - 新建 `pnpSolver.ts`：使用纯 TypeScript `Float64Array` 实现去畸变后的 **EPnP** 闭式初值求解（支持一般非共面与近似共面场景，`N >= 4` 零初值直接求解）加 Huber 核 **Levenberg-Marquardt** 非线性精化（支持仅求 6-DoF 外参，以及 `N >= 6` 时可选联合优化等效焦距 `f`），输出旋转平移矩阵、逐点像素残差矢量 `(du, dv, errPx)`、总 `rmsePx` 与退化共线告警。
- [ ] **Result**
  - 前端获得与后端数学严格一致的针孔/广角/鱼眼双向几何核、高密度视锥内点云对齐渲染、60fps WebGPU 实时调参着色通道以及毫秒级零初值 EPnP+LM 求解器。
- [ ] **Verification (Unit / Integration)**
  - 在 `projection.test.ts` 增加跨语言黄金测试向量（与 PR-1 Python `pointcloud_projection.py` 同一组 `pinhole`、`radtan`、`fisheye` 输入），断言像素坐标差 `< 1e-4 px`，且 `project -> unprojectPixelAtDepth` 往返空间误差 `< 1e-6 m`。
  - 在 `calibrationTransform.test.ts` 遍历全部 8 种 `LidarAxisConvention` 验证 `apply -> decompose6DoF -> compose6DoF -> unapply` 往返矩阵误差 `< 1e-9` 且 `det(R) = +1`。
  - 在 `pnpSolver.test.ts` 覆盖：无初值随机姿态 4 点/6 点/12 点求解（含 1.5px 高斯噪声与 1 个 40px 离群点），断言收敛后 `rmsePx < 2.0px`、平移误差 `< 0.03m`、角度误差 `< 0.25°`，以及共线退化输入的安全错误返回。
- [ ] **Verification (Live)**
  - 运行真实浏览器 WebGPU 渲染基准套件（`pnpm --filter web gpu:unified-bench` 或 Vitest 浏览器/Headless Chromium WebGPU 探针），验证 `cameraTextureColorNode` 在 `pinhole`、`radtan`、`fisheye` 三种模式下编译无 WGSL 错误且连续调用 `updateCalibrationUniforms` 120 次无显存泄漏。
- [ ] **Verification (Perf)**
  - 指标与探针：(1) 120,000 点单帧点云执行视锥优先 `projectPointCloudToCameraPixels`（上限 30,000 视锥内点，含 `radtan` 畸变）单次 CPU 耗时；(2) 20 组对应点 `EPnP + LM` 完整求解耗时；(3) WebGPU 着色器开启畸变分支后的帧提交耗时（`pnpm --filter web pointcloud:renderer-bench`）。
  - 基线与失败阈值：先记录主干 `projectPointCloudToCameraPixels` 与 `pointcloud:renderer-bench` 基线；30,000 视锥内畸变点投影单次超过 `12ms`（低于 60fps 预算）、20 点 `EPnP + LM` 超过 `5ms`、或 WebGPU 点云渲染帧耗时相对主干退化超过 `10%` 即判定失败。
- [ ] **Rollback**
  - 纯前端几何与求解模块，回退该 PR 提交即可无副作用恢复主干线性针孔投影。

---

## PR-4. 画布内嵌标定工作模式、双屏实时重投影对齐层与 6-DoF / 3D 视锥 Gizmo 微调

- [ ] **Depends on** PR-3（可与 PR-2 并行开发；**涉及核心 UI 交互变更，合并前需操作者人工审查**）。
- [ ] **Files**
  - `apps/web/src/hooks/useSensorCalibration.ts`
  - `apps/web/src/pages/Workbench/stages/three-d/calibrationDraft.ts` 与 `calibrationDraft.test.ts`
  - `apps/web/src/pages/Workbench/stages/three-d/calibrationWorkspaceStore.ts` 与 `calibrationWorkspaceStore.test.ts`（新建）
  - `apps/web/src/pages/Workbench/stages/three-d/CalibrationWorkbenchPanel.tsx`（新建）
  - `apps/web/src/pages/Workbench/stages/three-d/CalibrationMatrixHistoryTab.tsx`（新建）
  - `apps/web/src/pages/Workbench/stages/three-d/CalibrationImageEdgeLayer.tsx`（新建）
  - `apps/web/src/pages/Workbench/stages/three-d/SensorCalibrationSheet.tsx`（退役删除）
  - `apps/web/src/pages/Workbench/stages/three-d/MultimodalCanvasDockview.tsx`
  - `apps/web/src/pages/Workbench/stages/three-d/Camera2DStage.tsx`
  - `apps/web/src/pages/Workbench/stages/three-d/Camera3DProjectionKonvaLayer.tsx`
  - `apps/web/src/pages/Workbench/stages/three-d/PointCloudScene.ts`
  - `apps/web/src/pages/Workbench/stages/three-d/usePointCloudScene.ts`
  - `apps/web/src/pages/Workbench/stages/three-d/ThreeDWorkbench.tsx`
  - `apps/web/src/pages/Workbench/state/hotkeys.ts`
- [ ] **Change**
  - 建立单一状态源 `calibrationWorkspaceStore.ts`：管理标定会话激活与退出、草稿 `SensorCalibration`（支持未标定相机按图像宽高生成合理默认针孔初值 `fx = fy = max(W, H), cx = W/2, cy = H/2` 与朝向车头/侧向默认外参）、本地 `Undo / Redo` 历史栈、`comparingBaseline` 按住对比状态、只读角色的“本地沙盒试调”隔离标记，以及未保存草稿在切题/关闭时的确认守卫。
  - 解锁全相机入口：
    - 移除 `Camera2DStage.tsx` 中 `calibrationRevision == null` 时隐藏标定按钮的限制；未标定相机显示警示态按钮 `标定 · 未标定`，已标定相机显示 `标定 · R{revision}`。
    - `MultimodalCanvasDockview.tsx` 标签页上的 `未标定` 徽标支持点击一键进入该相机的可视化标定模式。
  - 画布双屏联动与 3D 视锥 Gizmo：
    - 进入标定模式时，若视口宽度 `>= 1280px` 自动调用 `MultimodalCanvasDockview` 将 `3D 点云` 与目标相机并排分屏，暂停时序播放，并将 `liveCalibrationOverride` 同时注入 `Camera2DStage` 与 `PointCloudScene` 的实时 RGB 点云着色通道（拖拽时高频走 WebGPU Uniform / Worker 节流重算）。
    - 在 `PointCloudScene.ts` 新增相机视锥体三维金字塔线框与光轴辅助线渲染；标定模式下开启“3D 视锥 Gizmo”可将 Three.js `TransformControls`（平移/旋转）直接挂载到草稿相机位姿节点，拖拽 3D 视锥即时联动右屏 2D 点云投影位置。
    - 在 `Camera2DStage` 叠加可选的 `CalibrationImageEdgeLayer`（基于离屏 Canvas 计算轻量 Sobel 亮度梯度轮廓叠加层），配合 `Camera3DProjectionKonvaLayer` 的深度/反射率/高度/深度边缘点云叠加，让物体边缘错位一目了然。
  - 构建扁平分区的紧凑面板 `CalibrationWorkbenchPanel.tsx`（严格遵守工作台 `13px/18px` 字号层级、`--sc-ctrl-h-xs / sm` 控件高度、`font-sans tabular-nums` 统计数值与纯 ASCII `font-mono` 矩阵规范，零嵌套卡片边框）：
    - **微调标签页**：参考系切换（相机光学系 / 车体 `ISO-8855` 系）、步进倍率档位（粗调 / 标准 / 精调）、平移 `(tx, ty, tz)` 与旋转 `(Roll, Pitch, Yaw)` 滑杆加精确数值框与微调步进按钮、内参 `(fx, fy, FOV°, cx, cy, skew)` 与 `fx = fy` 锁定开关、畸变模型切换（`pinhole` / `radtan` / `fisheye`）与各阶畸变系数调节、一键重置回基线、按住 `\` 对比原标定。
    - **矩阵与历史标签页**（`CalibrationMatrixHistoryTab.tsx`）：支持 `3x3 / 4x4` 矩阵表格查看、复制与粘贴 JSON（兼容新增 `camera_model` 与 `distortion` 字段）、查看完整 Revision 历史并可将任意历史版本一键加载进当前可视化草稿预览对比后再决定是否提交。
    - 本阶段底部保存动作先接入单帧 `scope = "frame"` 提交（支持未标定相机首次保存 `revision = 1` 及已标定相机追加新 `revision`，保留 409 冲突草稿保护），退役旧 `SensorCalibrationSheet.tsx`。
- [ ] **Result**
  - 用户可在 `3D 点云 | 2D 相机` 并排双屏中通过 6-DoF 滑杆、精确步进、快捷键或 3D 视锥 Gizmo 实时调参，直观对照点云反射率/深度边缘与图像轮廓，支持未标定相机直接初始化保存与历史版本可视化对比回溯。
- [ ] **Verification (Unit / Integration)**
  - 运行 `calibrationWorkspaceStore.test.ts` 与 `calibrationDraft.test.ts`，验证：未标定默认初值生成、6-DoF 编辑与本地 Undo/Redo、按住对比基线不污染草稿、只读角色沙盒模式禁止触发保存 Mutation、409 并发冲突保留草稿提示、切相机或切任务时的草稿保护提示。
  - 运行 `pnpm --filter web typecheck`、`pnpm --filter web lint`（含 `lint:css-tokens` 样式令牌与字体规则强校验）及 `pnpm --filter web test` 全量通过。
- [ ] **Verification (Live)**
  - 在独立工作树启动前后端栈，使用独立命名的 `agent-browser` 会话以项目 Owner 登录打开多模态点云任务：
    1. 点击一个**未标定相机**标签页的 `未标定` 徽标，确认画布自动切入 `3D | 2D` 并排分屏并展开标定面板，2D 画面实时出现默认初值下的点云投影点，3D 场景出现相机视锥体线框。
    2. 拖动 `Yaw` 与 `tx` 滑杆并切换点云着色为“反射率”与“深度边缘”，确认 2D 投影点与 3D 视锥位置同步平滑移动；按住对比基线按钮可瞬间回看初始位置；执行一次本地撤销与重做确认数值精确还原。
    3. 点击保存，确认网络发出 `/calibration/apply` 请求并返回 `revision = 1`，标签页上的 `未标定` 徽标消失并更新为 `标定 · R1`，刷新页面后新标定持久生效且页面无嵌套卡片边框（通过 Design Gate 实查）。
- [ ] **Verification (Perf)**
  - 指标与探针：在 Chromium Performance API 下连续高频拖动 `Yaw` 滑杆 60 步（开启 25,000 点 2D 投影叠加加 3D 视锥渲染），采集 `requestAnimationFrame` 帧间隔 P95。
  - 基线与失败阈值：先测量主干分屏模式下普通相机平移缩放的帧间隔基线；滑杆连续拖拽期间主线程帧间隔 P95 超过 `25ms`（即低于 40fps）或触发 React Query 全局重取请求即判定失败。
- [ ] **Rollback**
  - 恢复 `SensorCalibrationSheet.tsx` 引用并关闭标定工作模式状态入口，后端已保存的 `revision` 数据保持完全兼容。

---

## PR-5. 2D 与 3D 对应点拾取联动及零初值 PnP 可视化求解交互

- [ ] **Depends on** PR-4（可与 PR-2 并行开发；**涉及画布选点交互变更，合并前需操作者人工审查**）。
- [ ] **Files**
  - `apps/web/src/pages/Workbench/stages/three-d/CalibrationPnpTab.tsx`（新建）
  - `apps/web/src/pages/Workbench/stages/three-d/CalibrationCorrespondenceKonvaLayer.tsx`（新建）
  - `apps/web/src/pages/Workbench/stages/three-d/CalibrationLoupeOverlay.tsx`（新建）
  - `apps/web/src/pages/Workbench/stages/three-d/calibrationWorkspaceStore.ts`
  - `apps/web/src/pages/Workbench/stages/three-d/PointCloudScene.ts`
  - `apps/web/src/pages/Workbench/stages/three-d/Camera2DStage.tsx`
  - `apps/web/src/pages/Workbench/stages/three-d/CalibrationWorkbenchPanel.tsx`
  - `apps/web/src/pages/Workbench/stages/three-d/ThreeDWorkbench.tsx`
  - `apps/web/src/pages/Workbench/stages/three-d/CalibrationPnpTab.test.tsx`（新建）
- [ ] **Change**
  - 双画布对应特征点拾取闭环：
    - 切换到标定面板 **选点 `2D↔3D PnP`** 标签页时，左屏 `PointCloudScene` 进入 3D 点云精确拾取子模式（鼠标悬停高亮最近真实激光点及其局部坐标与反射率，点击即可锁定或微调第 `#k` 号 3D 点并在 3D 空间绘制带编号的醒目球体锚点）。
    - 右屏 `Camera2DStage` 挂载 `CalibrationCorrespondenceKonvaLayer` 与光标跟随的 `CalibrationLoupeOverlay`（`4x` 像素级十字准星放大镜），点击即可落定或拖拽微调第 `#k` 号 2D 像素点。
    - 当草稿已有标定时，在每个已配对的 2D 拾取点旁实时绘制重投影预测点与残差矢量箭头（绿色 `< 3px`、琥珀色 `3..8px`、红色 `> 8px`），直观暴露哪一个选点点歪了或哪一侧畸变偏大。
  - 可视化 PnP 求解与残差治理面板（`CalibrationPnpTab.tsx`）：
    - 展示配对列表（`#1..#N`、3D 坐标、2D 像素坐标、单点重投影误差 `px`、参与求解启用开关、定位高亮与删除按钮）及顶部总 `RMSE (px)` 指标徽标。
    - 提供两档求解动作：**从零求解外参初值（EPnP + LM）**（满 4 对启用点即可点亮，适用于完全未标定或外参差 90°/180° 的相机）与**基于当前姿态局部精化（Huber LM）**，以及 `N >= 6` 时的可选开关“同时联合精化等效焦距 `fx/fy`”。
    - 每次点击求解自动将新外参推入 `calibrationWorkspaceStore` 的本地 Undo 历史栈并立即刷新双屏重投影与残差列表；若存在大误差离群点，用户一键关闭该点开关重算即可对比收敛效果，随后可无缝切回 **微调** 标签页继续做 0.05° 级精修。
- [ ] **Result**
  - 面对完全无初值或初值严重错位的相机，用户只需在左右分屏各点选 4 至 8 组路牌角、车角或杆顶特征点，即可在毫秒内直接算出准确外参并可视化排查离群选点。
- [ ] **Verification (Unit / Integration)**
  - 在 `CalibrationPnpTab.test.tsx` 验证：3D 与 2D 交替选点配对状态流转、未满 4 对启用点时的按钮禁用与清晰提示、离群点剔除开关重算后 `RMSE` 下降、求解结果推入本地 Undo 栈后按 `Ctrl+Z` 完整退回求解前姿态。
  - `pnpm --filter web typecheck`、`pnpm --filter web lint`、`pnpm --filter web test` 全部通过。
- [ ] **Verification (Live)**
  - 在独立工作树通过 `agent-browser` 打开一个外参被故意旋转偏置 45°、平移偏置 2m 的测试相机任务：
    1. 打开标定模式切入 `2D↔3D PnP` 标签页，在 3D 点云与 2D 画面上依次点击 6 组已知立方体/标杆角点，确认 2D 放大镜浮层与 3D 锚点编号 `#1..#6` 准确渲染。
    2. 点击“从零求解外参初值”，确认总 `RMSE` 立即降至 `< 3px`，2D 画面上的点云投影与 3D 框投影瞬间贴合真实目标，且可切回 `6-DoF 微调` 标签页看到分解出的精确平移和欧拉角。
- [ ] **Verification (Perf)**
  - 指标与探针：2D 画布开启 `4x` 像素放大镜浮层并在 30,000 点投影叠加下移动光标的指针响应帧间隔 P95。
  - 基线与失败阈值：放大镜跟随移动时采用局部裁剪 `drawImage` 复用同一离屏小画布，指针移动帧间隔 P95 超过 `16.7ms`（60fps）即判定失败。
- [ ] **Rollback**
  - 隐藏 `CalibrationPnpTab` 标签页与对应拾取图层即可独立回退，不影响 PR-4 的 6-DoF 与 Gizmo 标定主流程。

---

## PR-6. 标定板内参自动标定交互、多帧交叉验证与三级批量应用闭环

- [ ] **Depends on** PR-2 与 PR-5（**涉及完整标定保存工作流与正式文档，合并前需操作者人工审查**）。
- [ ] **Files**
  - `apps/web/src/pages/Workbench/stages/three-d/CalibrationTargetBoardTab.tsx`（新建）
  - `apps/web/src/pages/Workbench/stages/three-d/CalibrationTargetKonvaLayer.tsx`（新建）
  - `apps/web/src/pages/Workbench/stages/three-d/CalibrationMultiFrameStrip.tsx`（新建）
  - `apps/web/src/pages/Workbench/stages/three-d/CalibrationBatchSaveBar.tsx`（新建）
  - `apps/web/src/pages/Workbench/stages/three-d/calibrationWorkspaceStore.ts`
  - `apps/web/src/pages/Workbench/stages/three-d/CalibrationWorkbenchPanel.tsx`
  - `apps/web/src/pages/Workbench/stages/three-d/Camera2DStage.tsx`
  - `apps/web/src/pages/Workbench/stages/three-d/PointCloudScene.ts`
  - `apps/web/src/pages/Workbench/stages/three-d/ThreeDWorkbench.tsx`
  - `apps/web/e2e/tests/workbench-visual-calibration.spec.ts`（新建）
  - `CHANGELOG.md`
  - `YOAO-Labs/YOAO-Docs`（`user-guide/workbench/pointcloud-projection.md`、`dev/reference/point-cloud-data-model.md`、`api/` 对应标定章节）
- [ ] **Change**
  - **标定板内参与联合外参标签页**（`CalibrationTargetBoardTab.tsx` + `CalibrationTargetKonvaLayer.tsx`）：
    - 选择标定板类型（棋盘格 `Chessboard`、AprilTag 阵列、ChArUco）、填写行列数与物理尺寸（毫米）、选择目标畸变模型（`pinhole`、`radtan`、`fisheye`）。
    - 支持两种采图方式：一键勾选当前 Scene / Dataset 内多帧相机图像，或拖入本地多张标定板采集照片（调用 PR-2 `/detect-target` 并发提取角点，列表显示每张图的检出状态与角点覆盖分布，点击任一图可在 2D 画布上通过 `CalibrationTargetKonvaLayer` 预览彩色亚像素角点连线）。
    - 点击“求解内参与畸变”调用 `/solve-intrinsics`，展示全局 `RMS (px)`、逐图重投影误差（支持剔除模糊高误差帧重算）及求得的 `fx, fy, cx, cy` 与畸变系数，点击“应用到当前标定草稿”即实时更新 2D/3D 畸变投影预览。
    - 当当前工作台帧本身包含标定板时，支持“单帧标定板激光联合对齐”：自动检测当前帧 2D 板角点，提示用户在左屏 3D 点云框选标定板所在点集，调用 `/solve-board-extrinsic` 一键将求解出的外参载入草稿。
  - **多帧抽样交叉验证条**（`CalibrationMultiFrameStrip.tsx`）：
    - 当任务属于多帧 `Scene` 时，在标定面板底部上方展示轻量抽样帧切换条（自动抽取首帧、1/3 帧、2/3 帧、末帧及当前帧，亦支持任意切帧同时锁定 `keepDraftAcrossSceneFrames`），用户点击任意抽样帧可在保持当前标定草稿不丢失的前提下，直接检视该标定在远近不同运动帧上的点云与 3D 框投影吻合度。
  - **三级作用域批量保存与冲突确认闭环**（`CalibrationBatchSaveBar.tsx`）：
    - 提供作用域选择（**仅当前帧**、**当前 Scene 同名相机**、**整个 Dataset 同名相机**）。
    - 选择 `Scene` 或 `Dataset` 作用域时自动调用 PR-1 `/calibration/preflight`，清晰展示将更新的帧数、其中未标定帧数、将转为 `calibration_stale` 待复核的关联 2D 标注数量；若检测到目标范围内原本存在多套不同外参（`distinct_digest_count > 1`）则弹出明确警示，需管理员勾选确认覆盖后才调用 `/calibration/apply` 原子提交，提交成功后刷新当前 manifest、标定历史、关联相机标注与点云质检缓存。
  - 编写完整 Playwright 端到端回归 `workbench-visual-calibration.spec.ts`，更新 `CHANGELOG.md` 的 `Unreleased` 章节及 `YOAO-Labs/YOAO-Docs` 用户指南、API 与数据模型参考文档。
- [ ] **Result**
  - 完成从“未标定相机标定板自动求内参畸变 -> 2D/3D 选点 PnP 求外参初值 -> 双屏 6-DoF 与 3D 视锥 Gizmo 精细对齐 -> 多帧抽样交叉验证 -> 单帧/Scene/Dataset 三级安全原子保存”的完整工业级可视化标定闭环。
- [ ] **Verification (Unit / Integration)**
  - 前端组件测试覆盖：标定板角点检测列表与高误差帧剔除重算、多帧抽样切换时草稿保持不丢失、Scene/Dataset 批量保存 preflight 异构外参二次确认门禁、只读用户权限边界。
  - 全仓静态与契约门禁通过：`pnpm openapi:export`、`pnpm --filter web codegen`、`pnpm --filter web typecheck`、`pnpm --filter web lint`（含 `lint:css-tokens`）、`pnpm --filter web test`、`pnpm lint:python`、`pnpm lint:comments`、`node scripts/check-plans-freshness.mjs`、`git diff --check`。
- [ ] **Verification (Live)**
  - 在隔离环境运行 Playwright `workbench-visual-calibration.spec.ts` 并配合 `agent-browser` 实机视觉复查，完整走通以下端到端验收剧本且零控制台错误：
    1. 打开含 5 帧未标定 `camera_front` 的多模态 Scene，点击 `未标定` 进入双屏标定模式。
    2. 在 `标定板` 页上传 6 张合成径向畸变棋盘格图像，自动检出角点并求得 `radtan` 内参与畸变后载入草稿。
    3. 切到 `2D↔3D PnP` 页拾取 5 对 3D/2D 特征点算出外参初值，再切到 `6-DoF 微调` 页微调 `Pitch` `0.1°`。
    4. 点击多帧抽样条切换到第 3 帧与第 5 帧核验点云投影对齐无漂移。
    5. 选择“当前 Scene 同名相机全部帧”查看 Preflight 汇总（5 帧将初始化为 `Revision 1`）并确认提交，随后切帧并整页刷新，断言全部 5 帧均持久化为 `标定 · R1` 且畸变投影准确渲染。
- [ ] **Verification (Perf)**
  - 指标与探针：(1) 标定模式下在同一 Scene 内点击多帧抽样条跨帧切换（保持草稿覆盖激活）的帧显示完成耗时（`pointcloud-frame-displayed` 埋点）；(2) 前端生产包构建体积检查（`pnpm --filter web size`）。
  - 基线与失败阈值：先测量主干普通跨帧切换耗时与 `pnpm --filter web size` 包体积基线；标定草稿模式跨帧切换 P95 相比主干增加超过 `40ms` 或主入口 chunk 突破 `check-bundle-size.mjs` 预算（标定面板与求解器必须按需懒加载拆分 chunk）即判定失败。
- [ ] **Rollback**
  - 前端标定面板按懒加载边界隔离，若需紧急回退跨帧批量或标定板入口，可在 `CalibrationBatchSaveBar` 与 `CalibrationTargetBoardTab` 降级为单帧保存而不影响已落盘的任何 Revision 数据。
