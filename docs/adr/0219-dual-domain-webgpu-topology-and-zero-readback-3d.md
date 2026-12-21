# 0219 — 工作台双域 WebGPU 设备拓扑与 3D 零回读共享显存管线

- **Status:** Accepted
- **Date:** 2026-12-21
- **Deciders:** core team
- **Supersedes:** —（承接并深化 ADR-0214）

## Context

[ADR-0214](archive/0214-experimental-unified-webgpu-engine.md) 引入了统一 WebGPU 渲染核，但在多模态并发与复杂点云/视频场景下仍存在四个结构性问题：

1. **多 `GPUDevice` 裂变**：主线程 `WorkbenchGpuRuntime`、`three/webgpu` 的 `WebGPURenderer` 与光栅掩码 Worker 各自调用 `requestDevice()`，3D 点云解包、框拟合与环视 2D 相机投影各自持有独立缓冲并在 GPU 与 CPU 间重复往返。
2. **主线程呈现抖动**：独立 2D 图片与视频的 WebGPU 命令编码与 React 主线程耦合，缺少版本化呈现确认协议与 `OffscreenCanvas` 离屏回退重建机制。
3. **跨模态死角**：视频工作台缺少 `GpuR32UintPicker` 且存在 `startingPickId` 冲突；3D 多相机投影仍在 Konva 2D 上逐点 CPU 投影且受限于 10,000 点上限。
4. **桌面前置与安全边界**：前端资产读取强绑定 `http:`/`https:` 与同源 API，缺少按读取类型校验的可插拔传输层与跨缓存/在途撤权代次。

由于 WebGPU 规范禁止通过 `postMessage` 跨线程传递 `GPUDevice`、`GPUBuffer` 与 `GPUTexture`，必须在主线程多传感器显存共享与 2D/视频渲染隔离之间划定清晰边界：

| 方案                         | 主要卖点                                               | 主要劣势                                                              |
| ---------------------------- | ------------------------------------------------------ | --------------------------------------------------------------------- |
| **双域设备拓扑（选定）**     | 3D 与 6 路相机同域零拷贝共享点位显存；2D/视频入 Worker | 切域时需主线程串行协调退役与单设备交接                                |
| 全部画布迁入单一 Worker      | 单一渲染线程                                           | `OrbitControls` / `TransformControls` / 三视图 DOM 裁剪跨线程成本极高 |
| 3D 主线程 + 2D 相机入 Worker | 相机视图与主线程隔离                                   | 破坏 6 路相机直接复用点云 `GPUBuffer` 的零拷贝闭环                    |

## Decision

1. **双域单活跃设备拓扑**：单工作台会话至多持有 1 个活跃 WebGPU 设备，全仓生产代码仅保留 `apps/web/src/pages/Workbench/engine-gpu/gpuDeviceSessionCore.ts:372` 一处 `requestDevice()` 调用，由主线程 `runtime.ts` 统筹域交接并统一协商 Three.js 核心特性（含 `core-features-and-limits` 保留 MSAA）与适配器上限、统一软件适配器拒绝与 30 秒跨域熔断冷却：
   - **`3d-multimodal` 域（主线程）**：`PointCloudScene`（`THREE.WebGPURenderer` 注入共享 `session.device`）、`GpuOctreeCullUnpackPipeline`、`GpuCuboidFitCompute`、`Camera2DStage` 与 `SharedCameraThumbnailProjector` 共享同一 `GPUDevice`。
   - **`2d-media` 域（独立渲染 Worker）**：独立图片与无增强/精准寻帧视频经 `workbenchRender.worker.ts` 持有独占设备并通过主线程外部域租约协调退役；`videoDecode.worker.ts` 通过 `MessagePort` 直传 `VideoFrame` 并执行有界背压（每目标至多 1 个在途 + 1 个待提交帧）。增强连续播放保留主线程 `HTMLVideoElement` 路径，不引入逐帧 `createImageBitmap` 拷贝。
   - **切域交接与异常恢复**：切域时先失效旧代次、取消在途任务并等待旧域显式确认退役（资源账本归零）后才允许新域申请设备；`MediaGpuUnderlay` 与 `VideoGpuUnderlay` 在离屏画布丢失或回退 `webgl2-media-fallback` 时递增 `canvasKey` 确定性重建干净 `<canvas>`。
2. **3D 显存共享、身份恢复与零回读细化**：
   - `SharedPointPositionBuffer`（`apps/web/src/pages/Workbench/engine-gpu/sharedPointPositionBuffer.ts`）以 16 字节对齐 `vec4<f32>` 作为唯一点位与颜色显存持有者，经 `three/webgpu` `StorageBufferAttribute` 与 `backend.get(attr).buffer` 直接零拷贝绑定至渲染层、`GpuCuboidFitCompute` 与 `Camera3DProjectionGpuPass`，VRAM 按资源身份去重计账。
   - 八叉树常规加载与视口细化由 WGSL（`csUnpackOctreeNodeDirect`）直接写入渲染共享 `GPUBuffer`，常规细化强制 `mapAsync` 回读次数为 `0`；CPU 消费者按当前 `(sceneGeneration, pointVersion)` 从保留的压缩节点缓存按需惰性解码。
   - 保留可验证的 `PointCloudRecoveryDescriptor`（PCD 原件或八叉树清单与压缩节点），设备丢失后不向失效缓冲回读，直接在 CPU 侧重建场景并保留视角、选中态与未提交编辑；PCD 原始点索引与八叉树节点内索引严格分离。
3. **跨模态硬件闭环与确定性视觉基线**：
   - `Camera3DProjectionGpuPass` 直接绑定共享点位 `GPUBuffer` 在着色器内完成 `K · R_rect · E` 针孔投影、`NEAR_PLANE_Z = 0.1` 近平面裁剪、深度着色与畸变槽位预留，并订阅 `liveDraftPsrStore` 实现零 React 重渲染拖拽联动；多路缩略图复用单离屏目标 `SharedCameraThumbnailProjector`，不创建多套 Swapchain。
   - 视频工作台补齐 `startingPickId` 偏移、`ghost`/`carryOverGhosts` 确定性 `pickId`、`GpuR32UintPicker` 与播放态零 `prepareHover` 读回。
   - `apps/web/scripts/visual-oracle-unified-webgpu.mjs`（`gpu:visual-oracle`）固定 6 组极端场景的跨后端比对、3D 独立 CPU 几何参照与黄金帧 SHA-256 清单。
4. **可插拔资产直读传输层与隔离探测**：
   - `apps/web/src/api/assetTransport.ts` 按 4 类读取契约（`full-original`、`conditional-read`、`lod-manifest`、`byte-range`）独立校验完整性，未声明且未校验来源的桌面能力默认拒绝 `yoao-asset:` 且禁止向自定义协议转发 Web 凭据；撤权或切账号时通过单调代次同步作废内存、OPFS 与在途读取。
   - `apps/web/src/api/crossOriginIsolation.ts` 探测 `crossOriginIsolated` / `SharedArrayBuffer` / `Atomics`，供渲染 Worker 在默认合并消息与可选无锁快照间安全切换。

## Consequences

正向：

- 生产代码仅保留 `gpuDeviceSessionCore.ts:372` 一处 `requestDevice()`，3D 点云渲染、八叉树解包、框拟合与 6 路 4K 相机投影共用同一份 `vec4<f32>` 显存，消除双份上传与常规细化强制回读。
- 实机 RTX 3090 验证下，6 路 4K 环视相机同时投影 72 万点并拖拽 3D 框的单路 GPU 投影 p95 降至 `0.1104 ms`（6 路总 CPU `0.1–0.2 ms`），4K CLAHE 合成帧完成中位数降至 `4.4 ms`，2.5 万标注平移 GPU 围栏 p95 降至 `6.1 ms`，冷/热 GPU 拾取 p95 降至 `1.7 / 0.4 ms`。
- 6 组视觉 Oracle 黄金帧热态回归耗时约 `7.4 s` 且可自动拦截孔洞填充、虚线相位、位打包与 3D 裁剪回归。

负向：

- 切域交接与外部 Worker 租约增加了状态机复杂度，新增 GPU 消费者必须显式声明归属域（`3d-multimodal` 或 `2d-media`）并注册退役回调。
- 增强连续视频播放在 Linux Chrome 无硬件视频解码（`hardwareVideoDecodeAdvertised: false`）下仍受限于 CPU I420 帧上传带宽，需在桌面端 `U4b` 落地硬解后补齐。
- 活动编辑层仍保留 ADR-0214 的薄 Konva 层，待后续独立实验 `U2c` 评估收益后再决定是否替换。

## Notes

- 实现代码位置：
  - `apps/web/src/pages/Workbench/engine-gpu/runtime.ts`
  - `apps/web/src/pages/Workbench/engine-gpu/gpuDeviceSessionCore.ts`
  - `apps/web/src/pages/Workbench/engine-gpu/framePresentationProtocol.ts`
  - `apps/web/src/pages/Workbench/engine-gpu/workbenchRender.worker.ts`
  - `apps/web/src/pages/Workbench/engine-gpu/sharedPointPositionBuffer.ts`
  - `apps/web/src/pages/Workbench/engine-gpu/Camera3DProjectionGpuPass.ts`
  - `apps/web/src/pages/Workbench/engine-gpu/sharedCameraThumbnailProjector.ts`
  - `apps/web/src/pages/Workbench/stages/three-d/pointCloudIdentity.ts`
  - `apps/web/src/api/assetTransport.ts`
  - `apps/web/src/api/crossOriginIsolation.ts`
  - `apps/web/scripts/visual-oracle-unified-webgpu.mjs`
- 实测台账与执行计划：
  - [1797818587_webgpu-unified-rendering-and-desktop-readiness.md](../plans/1797818587_webgpu-unified-rendering-and-desktop-readiness.md)
  - [unify-run-ledger.md](../plans/evidence/1797818587_webgpu-unified-rendering-and-desktop-readiness/unify-run-ledger.md)
