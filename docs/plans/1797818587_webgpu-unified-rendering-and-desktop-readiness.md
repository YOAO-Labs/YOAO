# WebGPU 统一渲染深化与 YOAO-P 桌面前置优化计划

> Status: 本轮 Web 交付（`U0`、`U1a`、`U1b-1..3`、`U2a`、`U2b`、`U3a`、`U3b`、`U4a`）及 10 项审查 P1 修复已完成，并经 RTX 3090 视觉 Oracle、合成基准、授权隔离环境全栈 Playwright E2E 与三模态 `--workbench` 实测验证（见 [验证台账](evidence/1797818587_webgpu-unified-rendering-and-desktop-readiness/unify-run-ledger.md) 与 [ADR-0219](../adr/0219-dual-domain-webgpu-topology-and-zero-readback-3d.md)）。基线为 `perf/webgpu-unify` 当前工作树源码。承接 [ADR-0214](../adr/archive/0214-experimental-unified-webgpu-engine.md) 与 [工作台播放优化计划](archive/1797424359_workbench-video-playback-performance.md)（见 [验证记录](evidence/1797424359_workbench-video-playback-performance/playback-run-ledger.md)），与 [YOAO-P 个人桌面版计划](1797590641_yoao-personal-desktop.md) 及 [插件修复与桌面交接计划](archive/1797655886_plugin-reliability-and-desktop-handoff.md) 共享接口约束，不预设发布版本。

本轮先建立可复现的视觉基线，再让点云渲染、计算和相机投影共用设备，并将独立图片与视频的渲染移入 Worker。任何阶段都不得以丢失标注、错帧编辑或无法恢复场景换取性能。

- **本轮交付**：U0、U1a、U1b 的三个阶段、U2a、U2b、U3a、U3b 和可独立合入的 U4a。优先启动 U0 和 U2a 的拾取行为测试，U2a 合入前须通过 U0。各阶段独立记录基线、验收与回退结果。
- **独立实验**：U2c 先验证收益和编辑手感，未通过则保留 ADR-0214 的薄 Konva 层。删除依赖不作为本轮完成条件。
- **外部交付**：U4b 随桌面 D4a 验收。U5 仅记录独立立项所需的接口、准入和退出条件，另案获批后才实施。不以桌面发包、端侧推理或训练交接完成与否阻塞本轮 Web 验收。

## 架构边界与双域线程拓扑

`GPUDevice`、`GPUBuffer` 与 `GPUTexture` 不能通过 `postMessage` 在主线程和 Worker 间传递。设备及其资源由创建它们的运行域管理。[WorkbenchStageHost](../../apps/web/src/pages/Workbench/shell/WorkbenchStageHost.tsx) 决定单标签页内模态并发关系如下：

- `ThreeDWorkbench`、`VideoWorkbench`、`ImageWorkbench` 三者**互斥挂载**，视频与 3D 永不同屏。
- `ThreeDWorkbench` 内部通过 `MultimodalCanvasDockview`、`FloatingCameraPanel` 与 `CameraDockPanel` 将 `PointCloudScene` 与多路 2D 相机视图（`Camera2DStage`、`CameraProjectionView`）**同屏共存**。

如果把全部画布无差别迁入单一 Worker，3D 交互控制器（`OrbitControls`、`TransformControls`、三视图 DOM 裁剪区）将付出极高跨线程改造成本；如果让 2D 相机与 3D 点云分处两个线程，则会破坏 6 路相机直接复用点云 `GPUBuffer` 的零拷贝闭环。因此本计划采用明确的**双域设备拓扑**：

| 运行域              | 覆盖模态与入口                                                                                               | 线程归属                                                          | `GPUDevice` 拓扑                                                      | 核心目标                                                                   |
| ------------------- | ------------------------------------------------------------------------------------------------------------ | ----------------------------------------------------------------- | --------------------------------------------------------------------- | -------------------------------------------------------------------------- |
| **3D 多传感器域**   | `PointCloudScene`、`PointCloudTriViewPass`、`octreeCullCompute`、`cuboidFitCompute`、`Camera2DStage` 3D 投影 | 主线程                                                            | **单一共享 `GPUDevice`**（`WorkbenchGpuRuntime` 注入 `three/webgpu`） | 点云解包、框拟合与 6 路环视相机投影共用显存，消除 `GPU -> CPU -> GPU` 往返 |
| **2D 图片与视频域** | `ImageStage`、`VideoKonvaStage`、`MediaGpuUnderlay`、`VideoGpuUnderlay`                                      | 独立 `OffscreenCanvas` 渲染 Worker（`workbenchRender.worker.ts`） | Worker 独占设备，切域前释放                                           | 隔离命令编码，让已就绪的帧在主线程繁忙时仍可呈现                           |

其余全局边界如下：

- **单工作台会话至多一个活跃 WebGPU 设备。** 组件互斥不保证设备互斥。主线程协调交接，不假设其他标签页或整个 Chromium 进程共享这一上限。U3b 之前，独立图片和视频也由主线程持有设备。
- **保留现有回退语义。** 遇到软件适配器、无 WebGPU 或设备丢失后的 30 秒冷却期，媒体走 `webgl2-media-fallback`，3D 走 `three/webgpu` 的 `webgl2-fallback`，标注保持可见。恢复期间明确显示就绪状态，不允许按旧画面写入新帧。
- **不把 `apps/desktop` 阻塞前置到本分支。** `apps/desktop` 仍受 [1797655886](archive/1797655886_plugin-reliability-and-desktop-handoff.md) 的 P0/D0 与 [1797590641](1797590641_yoao-personal-desktop.md) 的 D1a–D3b 门控。本计划将 `U4` 拆为本分支可提前交付的 `apps/web` 传输抽象层（`U4a`），以及随 D4a 落地的 Electron 主进程特权层（`U4b`）。
- **保持纯 TypeScript 与按需分包。** `apps/web/vite.config.ts` 的 `typegpu({ include: [/src\/pages\/Workbench\/engine-gpu\//] })` 继续收口所有 WGSL/TypeGPU 模块；新增的视觉回归夹具、Worker 入口与端侧 SAM 解码器必须按需异步加载，非工作台页面首屏保持零字节增量。

## 执行依赖图

```mermaid
flowchart TD
    U0["U0 离屏黄金帧视觉 Oracle"] --> U1a["U1a 注入 shared GPUDevice"]
    U0 --> U2a["U2a 视频 GpuR32UintPicker"]
    U0 --> U3a["U3a 渲染核去 DOM 化"]
    U1a --> U1b1["U1b-1 共享点位缓冲"]
    U1b1 --> U1b2["U1b-2 索引与 CPU 恢复"]
    U1b2 --> U1b3["U1b-3 细化零回读"]
    U1b3 --> U2b["U2b 多相机投影"]
    U3a --> U3b["U3b Worker 渲染与帧确认"]
    U1a --> U3b
    U2a --> U3b
    U2b --> U2c["U2c 独立编辑层实验"]
    U3b --> U2c
    U4a["U4a 资产传输与隔离探测"] --> U4b["U4b 桌面协议与硬解"]
    D4a["桌面 D4a 集成环境"] --> U4b
    U5a["U5a 独立提案：导出与接收"] --> U5b["U5b 独立提案：本地解码"]
    D1c["桌面 D1c 设备准入契约"] --> U5b
    U3b --> U5b
```

箭头表示下游合入或集成前须满足的条件，不代表授权实施外部计划。U3b 默认使用合并消息，不等待 U4a。U4a 的隔离探测只影响可选的共享内存路径。

## 验收与取证约定

沿用 [yoao-renderer-validation](../../.agents/skills/yoao-renderer-validation/SKILL.md) 与 [1797424359 台账](evidence/1797424359_workbench-video-playback-performance/playback-run-ledger.md) 的证据标准：

- 首次实施时建立 `docs/plans/evidence/1797818587_webgpu-unified-rendering-and-desktop-readiness/unify-run-ledger.md` 并在本计划状态段链接。每次实机采样记录提交哈希、硬件与驱动、浏览器版本与启动参数、`actualBackend`、`isFallbackAdapter`、视口与 DPR、冷热缓存状态及显存归零结果。
- 区分合成基准（`gpu:unified-bench`、`gpu:visual-oracle`）与真实 `/annotate` 工作台实机取证，不用单元测试或开发模拟设备代替硬件实测。
- 既有无头 Linux Vulkan 采样出现过 `page.screenshot()` 空白。离屏回读验证像素，带窗口实机验证底图、标注、活动编辑层合成及输入响应，两类证据不可互替。
- **已有门禁保持原值。** 新增的延迟、帧率和显存数字是优化目标。先在同机同素材、相同可见工作量与缓存状态下记录基线、样本数、分位数、轮间波动及起止事件，再经评审确定门槛。未校准时只报告差距，不宣称达标。缺失设备证据、实际未绘制或后端中途变化的样本不能用于性能结论。
- **分开记录资源账本和物理占用。** `0 B` 指已退役会话持有的应用资源，覆盖主线程、Worker、Three.js 和在途分配。按资源身份去重，共享缓冲只记一次。销毁前后核对持有者和释放记录，不以清空计数器证明释放。驱动驻留量另记基线、峰值和稳定值，不要求进程显存归零。

---

## U0 离屏黄金帧确定性视觉 Oracle（原方向 6，优先落地）

先建立跨后端像素级回归标尺，再推进 U1–U5 的着色器与管线重构，使多 Agent 修改 WGSL 时可在数秒内自动拦截视觉退化。

### 现状与实机缺口

- [WebGpuClaheSurfaceRenderer](../../apps/web/src/pages/Workbench/engine-gpu/clahePipeline.ts) 已实现离屏 straight RGBA 回读方法 `renderAndReadbackRgba(request)`，支持单 pass `vectorMaskOverlay` 与 `overlayOnly`。
- [benchmark-unified-webgpu.mjs](../../apps/web/scripts/benchmark-unified-webgpu.mjs) 目前仅对 4K CLAHE 计算了 RGB MAE；2.5 万矢量/掩码场景中的 Konva 路径仅用于 rAF 计时，颜色与样式未与 `VectorMaskGpuPass` 对齐且无像素比对；场景夹具全部内联在 `BENCH_ENTRY` 模板字符串中，无法被测试与独立回归命令复用。
- [WebGl2ClaheFallbackRenderer](../../apps/web/src/pages/Workbench/engine-gpu/webgl2ClaheFallback.ts) 已开启 `preserveDrawingBuffer: true`，但尚无 `renderAndReadbackRgba()`（需补 Y 轴翻转与反预乘转换，且其 CLAHE 使用 `PROXY_DIM = 256` 代理直方图，与 WebGPU 全分辨率核存在已知微小数值差异）。`PointCloudScene` 与 `PointCloudTriViewPass` 亦缺少离屏 RGBA 回读入口。

### 实施切片

- [ ] **拆出可复用确定性视觉夹具模块。** 在 `apps/web/src/pages/Workbench/engine-gpu/__fixtures__/visualOracleFixtures.ts` 定义固定视口、固定虚拟时钟与确定性随机种子的 6 组极端场景：带孔偶奇多边形与自交折线、极窄 1px 虚线与旋转框、重叠半透明 32-bit 位打包掩码与对比条纹、4K CLAHE 混合矢量叠加、3D 多相机投影框与深度着色点云、3D 主视口与正交三视图切面。
- [ ] **补齐三后端离屏回读接口。** 为 `WebGl2ClaheFallbackRenderer` 新增 `renderAndReadbackRgba()`（经 `gl.readPixels` 输出 Y 正向 straight RGBA）；为 Konva 对照场景提供 `stage.toCanvas()` 同样式对齐回读；为 `PointCloudScene` / `PointCloudTriViewPass` 增加仅测试与基准调用的离屏帧回读辅助方法，确保不引入生产渲染开销。
- [ ] **实现确定性指标与差分产物。** 新增 `apps/web/scripts/visual-oracle-unified-webgpu.mjs` 与 `apps/web/package.json` 脚本 `gpu:visual-oracle`。输出每场景的 SSIM、RGB/Alpha MAE、最大单通道偏差与非零像素差异占比；失败时在本地未跟踪目录写出实际帧、参照帧与热力图差异 PNG（支持 `--write-golden` 显式更新基准，默认不写入仓库跟踪目录）。
- [ ] **分路径校准门槛并接通双对照。** 固定三类对照矩阵：WebGPU vs CPU 数学参照（CLAHE `MAE <= 1.0/255`，位打包掩码与偶奇填充精确对齐）、WebGPU 矢量/掩码 vs Konva 2D 参照（按抗锯齿与描边差异校准 SSIM 与边界 MAE 阈值）、WebGPU 媒体增强 vs WebGL2 `PROXY_DIM=256` 回退（独立校准 SSIM/MAE，防止虚假告警）。
- [ ] **独立校验 3D。** 用固定点位、相机矩阵和裁剪面，在 CPU 上计算投影坐标、近面交点、可见点及三视图切面范围。用审阅过的当前主视口、三视图和相机输出作图像参照。U2b 落地前用现有 CPU 投影生成对照，不依赖待测 GPU Pass。分别比对几何位置、遮挡与边界像素，不能让同一着色器同时生成期望和实测结果。
- [ ] **管理黄金帧。** 固定夹具版本、随机种子、DPR、色彩空间、参照实现版本、容差和帧摘要。将基线清单及可按摘要取得的只读图像纳入版本管理。缺失或摘要不符时失败。`--write-golden` 只生成候选，逐场景审阅前后图与差异原因后才更新基线。常规运行不得覆盖参照。
- [ ] **验收。** 分别注入孔洞填充错误、虚线相位偏移、位打包错位和 3D 裁剪错误，逐项确认 `pnpm --dir apps/web gpu:visual-oracle` 拒绝错误帧并输出差异 PNG。恢复后 6 组场景全过，`pnpm --dir apps/web gpu:unified-bench` 的 10 项正确性门禁不受影响。分报冷启动、着色器编译与热态执行耗时，热态回归目标为 15 秒内。

---

## U1 收敛多 `GPUDevice` 与 3D 显存共享（原方向 1）

消除主线程内 `WorkbenchGpuRuntime` 与 `three/webgpu` 的双设备隔离，并理顺 `rasterMaskWebGpu` 的线程归属与缓冲复用边界。

### 现状与实机约束

检索 `requestDevice(` 确认当前源码存在 **3 处生产设备创建点**（另加 1 处仅单测使用的 `rasterMaskWebGpuSeparableQualification.ts`）：

1. [runtime.ts](../../apps/web/src/pages/Workbench/engine-gpu/runtime.ts)：主线程 `WorkbenchGpuRuntime.initDevice()`，当前仅请求 `["timestamp-query"]`，未请求 `'core-features-and-limits'` 及其他适配器特性。
2. [pointCloudRenderer.ts](../../apps/web/src/pages/Workbench/stages/three-d/rendering/pointCloudRenderer.ts)：`new THREE_GPU.WebGPURenderer(...)` 未传 `device` 参数，导致 Three.js 内部独立调用 `requestAdapter()` 与 `requestDevice()`。核查已安装的 `three`（`node_modules/three/build/three.webgpu.js`）确认：`WebGPUBackend` **原生支持 `parameters.device` 注入**，且 `WebGPUBackend.dispose()` 仅在 `parameters.device === undefined` 时销毁设备，不会误毁共享设备；但存在两处关键陷阱：
   - 若注入设备未开启 `'core-features-and-limits'`，`WebGPUBackend.init()` 会强制进入 `compatibilityMode` 并将 `renderer._samples` 清零，静默关闭 MSAA。
   - `WebGPUBackend.init()` 会覆写 `device.onuncapturederror = ...`（IDL 单回调属性），而 `runtime.ts` 使用 `addEventListener("uncapturederror")`，两者共用设备后需统一熔断与软件适配器策略。
3. [rasterMaskWebGpu.ts](../../apps/web/src/pages/Workbench/stage/shared/rasterMaskWebGpu.ts)：**仅在专用 Worker [rasterMask.worker.ts](../../apps/web/src/pages/Workbench/stage/shared/rasterMask.worker.ts) 中实例化**，运行 4M+ 像素的方形 `dilate` XOR 计算。由于 `GPUDevice` 不可跨线程，不能把主线程 `session.device` 传进该 Worker；且其输出为**行对齐 32-bit ROI XOR 差值**（[SparseMaskTileStore](../../apps/web/src/pages/Workbench/stage/shared/sparseMaskTileStore.ts) 同步依赖 CPU `xorBits` 校验边界、生成撤销历史 `MaskHistoryCommand` 并更新 `tile.alpha`），与 [maskBitTileShader.ts](../../apps/web/src/pages/Workbench/engine-gpu/maskBitTileShader.ts) 的**跨行紧致位打包单缓冲**布局不同。
4. 3D 零回读的实机障碍：[octreeCullCompute.ts](../../apps/web/src/pages/Workbench/engine-gpu/octreeCullCompute.ts) 当前每批 `unpackBatchSerial()` 均 `mapAsync` 回读至 CPU `Float32Array`，再经 `PointCloudScene` 拷入 `BufferGeometry` 并由 `webgpuPointCloudLayer.ts` 经 `spreadPointBudget` 重排后上传；[cuboidFitCompute.ts](../../apps/web/src/pages/Workbench/engine-gpu/cuboidFitCompute.ts) 则把 CPU `positions` 再次上传第三份缓冲。同时 `three/webgpu` 的 `WebGPUAttributeUtils` 对 `itemSize === 3` 的 `StorageBufferAttribute` 强制补齐为 16 字节 `vec4`，与当前 12 字节紧致 `array<f32>` 步长不同；且 `PointCloudScene` 仍有 `SpatialPointGrid`（三视图局部提取）、`pickPoint`、`collectProjectedPoints` 与 `regionGrowPointMaskAt` 等 CPU 消费者。

### 实施切片

#### U1a 主线程单一 `GPUDevice` 注入与 `rasterMaskWebGpu` 收敛

- [ ] **升级 `WorkbenchGpuRuntime` 特性协商与错误协调。** 在 `runtime.ts` 的 `initDevice()` 中探测并请求适配器支持的 Three.js 核心特性集合（含 `'core-features-and-limits'`、`'float32-filterable'`、`'depth32float-stencil8'`、`'depth-clip-control'` 及 `'timestamp-query'`），同时按适配器上限协商必需 `requiredLimits`（如大点云 `maxStorageBufferBindingSize`）。将 `WorkbenchGpuRuntime` 的软件适配器判定（`isSoftwareAdapter`）与 `usePointCloudScene.ts` 的 `rendererCircuitReason` 统一到同一会话状态源，避免 3D 走 WebGPU 而计算核退回 CPU 或反过来的分裂状态。
- [ ] **将 `session.device` 注入 `THREE.WebGPURenderer`。** 修改 `pointCloudRenderer.ts` 的 `createPointCloudRenderer()`，当 `WorkbenchGpuRuntime` 返回硬件就绪会话时传入 `device: session.device`；确认 `renderer._samples` 在开启 `antialias: true` 时保持非零、`WebGPURenderer.dispose()` 不销毁共享设备，并避免 `WebGPUBackend.init()` 覆写其他渲染实例的 `onuncapturederror` 处理链。
- [ ] **收敛光栅掩码 WebGPU 设备边界。** 针对 `rasterMaskWebGpu.ts` 与 `rasterMask.worker.ts` 采用清晰分工：Worker 继续负责 RLE 解码、ROI 位平面组装与 `MaskHistoryPatch` 构建；实际 WebGPU 形态学计算核改为通过统一计算调度接口提交到当前域的共享 `GPUDevice`（2D 模式下归入 `U3` 的渲染 Worker `GPUDevice`，此前归入主线程 `session.device`），删除 `rasterMaskWebGpu.ts` 独立调用 `requestAdapter()` / `requestDevice()` 的代码路径。清理或标记隔离仅单测使用的 `rasterMaskWebGpuSeparableQualification.ts`。
- [ ] **主线程协调设备交接。** 将 [runtime.ts](../../apps/web/src/pages/Workbench/engine-gpu/runtime.ts) 的共享会话绑定到工作台、运行域与单调递增的代次。切域时先停止接单、作废旧代次、取消初始化与在途任务，再释放渲染器、缓冲和设备。旧域确认退役后才允许新域申请设备。连续切换只启动最后请求的域。迟到的设备立即销毁，旧代次的提交、错误和确认不能改变新会话。
- [ ] **处理异常退出。** 设备丢失后立即使驻留资源失效，不等待已丢失设备完成读回。冷却期由主线程跨域维护。未确认旧域释放时只提供非 WebGPU 回退，不并行创建第二个设备。U3b 接入 Worker 退役确认和异常退出清理，不能把 React 卸载或发出 `terminate()` 当成释放证明。
- [ ] **验收。** 核对每代设备的申请、就绪、销毁及在途任务记录，活跃设备峰值不超过 1。覆盖图片、视频、3D 连续切换，初始化中反向切换，设备丢失、冷却和恢复。U3b 后复跑并增加 Worker 异常退出。运行 `PLAYWRIGHT_POINTCLOUD_WEBGPU=1` 的点云编辑与播放 E2E，核对 MSAA、形态学撤销/重做、保存重载和旧域账本归零。

#### U1b 3D 显存共享与八叉树零回读演进

每阶段独立验收。任一阶段未通过，保留上一阶段的数据路径，不提前删除 CPU 数据。

- [ ] **U1b-1：共享点位缓冲，保留 CPU 数组。** `octreeCullCompute.ts`、`cuboidFitCompute.ts` 与 `webGpuPointLayer` 使用一致的 `vec4<f32>` 存储布局。明确唯一缓冲持有者，渲染和框拟合引用同一代点位，移除 `syncPointPositions()` 的重复 CPU 上传。若 Three.js 只能通过 `copyBufferToBuffer` 对接，单列副本成本，不算共享成功。用 PCD 和八叉树分别验证缓冲身份、上传次数、有效点数、颜色、选中高亮和拟合结果。
- [ ] **U1b-2：保证点位身份与 CPU 恢复。** 按源内容、场景代次、活动节点集合和点位版本关联点位、颜色、抽样步长及 `spreadPointBudget` 绘制槽映射。PCD 保留原始索引语义，八叉树节点内索引不得冒充原文件点号，不扩大现有 PCD 专属点掩码能力。异步细化、拟合和选点仅可提交到发起时的版本。
- [ ] **建立不依赖旧设备的恢复路径。** 保留可验证的 PCD 来源或八叉树清单与压缩节点，缺块时按原授权和内容身份重新获取。正常交互可局部重建 CPU 数据。设备丢失时由 CPU 解码恢复当前场景、视角、选中对象和未提交编辑，不从失效缓冲回读。覆盖射线拾取、三视图概览与局部网格、相机深度栅格、CPU 框拟合及适用的区域生长。恢复前禁用依赖点位的写入，来源不可用时明确提示，不显示旧任务数据。
- [ ] **U1b-2 验收。** 在根节点就绪、细化中和工具计算中分别注入丢失或切任务。核对迟到结果被丢弃、同一点在重排前后仍被正确选中、回退后框拟合和三视图可编辑。覆盖缓存未命中和原件撤权。
- [ ] **U1b-3：消除常规细化回读。** 前两阶段通过后，WGSL 将 `uint16[3]` 直接解包到渲染缓冲，按索引映射绘制。平移、旋转和视口细化不再强制 `mapAsync`。工具显式读回、诊断回读和故障恢复分别计数，不混入常规路径。复跑 U1b-2 的恢复矩阵。
- [ ] **光栅掩码显存直绘评估与约束落地。** 在不破坏 `SparseMaskTileStore` 同步撤销不变式的前提下，记录掩码形态学后 `MaskHistoryPatch` 回写与 `IncrementalBitMaskPacker` 增量脏区上传的真实耗时；仅当实测 4K+ 连续形态学上传超过 2 ms 时，再统一 `rasterMaskWebGpu` 与 `maskBitTileShader.ts` 的跨行紧致位布局，实施显存原地 XOR 合成加异步撤销镜像。
- [ ] **综合验收。** 对比 2,000 万点八叉树与 500 万点单文件两组基线，固定可见点数、缓冲容量、抽样、颜色和选中状态。分别报告 CPU 镜像、GPU 缓冲峰值及驱动占用，应用 GPU 缓冲峰值较双设备基线下降 30% 为优化目标。记录 `octreeRootDataReadyMs`、`octreeRootFirstRenderSubmitMs`、细化耗时和 `fitCuboidLimits` 端到端 p95。要求常规细化强制回读为 0，3D 视觉对照通过，旧代资源全部释放。

---

## U2 跨模态死角闭环：视频拾取、多相机 GPU 投影与 Konva 分期退役（原方向 2）

本轮补齐视频硬件拾取和多相机 GPU 投影。活动编辑层继续使用 Konva，U2c 独立验证替代方案。

### 现状与实机缺口

- **视频拾取（[VideoGpuUnderlay.tsx](../../apps/web/src/pages/Workbench/engine-gpu/VideoGpuUnderlay.tsx) 与 [vectorPacker.ts](../../apps/web/src/pages/Workbench/engine-gpu/vectorPacker.ts)）**：
  - `VideoGpuUnderlay` 已挂 `VectorMaskGpuPass`，但缺少 `GpuR32UintPicker`、`onPickControllerChange` 与 `inFlight` 提交围栏。
  - **实机缺陷**：`VideoVectorScenePackInput` 未接受 `startingPickId`，`packVideoScene()` 硬编码 `startingPickId = 1`，与 `IncrementalBitMaskPacker` 分配的掩码 `pickId`（`1..M`）冲突；`ghost` 与 `carryOverGhosts` 未分配 `pickId`；`frameAiBoxes`、`tracker` 掩码与 `samMaskRecords` 未进入 GPU 缓冲；且 `VideoKonvaTracksLayer` 设置了 `listening={false}`，已被 `videoGpuExcludedIds` 排除的当前选中对象无法被 GPU 拾取命中。
- **3D 多相机投影（[Camera3DProjectionKonvaLayer.tsx](../../apps/web/src/pages/Workbench/stages/three-d/Camera3DProjectionKonvaLayer.tsx) 与 [CameraProjectionView.tsx](../../apps/web/src/pages/Workbench/stages/three-d/CameraProjectionView.tsx)）**：
  - `Camera2DStage` 已嵌入 `ImageStage` 与 `LazyMediaGpuUnderlay`，但 3D 框线框、`liveDraftPsrStore` 拖动预览和 LiDAR 点云投影（当前 CPU 硬上限 `maxPoints = 10_000`，逐点调用 Canvas2D `fillStyle = hsl(...)` + `fillRect`）仍在 Konva `sceneFunc` 执行。
  - `CameraProjectionView`（浮动/停靠缩略图）使用原生 2D `<canvas>`，仅在 `enhanceContrast=true` 时才挂载 `LazyMediaGpuUnderlay`。6–12 路缩略图同时各建 WebGPU Swapchain 会带来额外显存与上下文切换开销，需合理区分主编辑画布与缩略图策略。
  - 标定模型 `SensorCalibration`（[types.gen.ts](../../apps/web/src/api/generated/types.gen.ts)）目前仅包含 `extrinsic (4×4)`、`intrinsic (3×3)` 与可选 `rect (4×4)`，**暂无镜头畸变参数**；且现有 `projectPoints()` 未做 `z <= 0` 近平面线段裁剪。
- **Konva 真实依赖面**：工作台内共 24 个非测试文件导入 `konva` / `react-konva`，外加数据管理页 [DataManagerAnnotationPreview.tsx](../../apps/web/src/pages/Projects/data-manager/DataManagerAnnotationPreview.tsx)。`rbush` 已在 `apps/web/package.json` 安装并用于 [iou-index.ts](../../apps/web/src/pages/Workbench/stage/iou-index.ts)。需要注意的是：`WebGl2ClaheFallbackRenderer` 目前只绘制媒体与 CLAHE，不绘制矢量与掩码，无 WebGPU 时仍由 Konva 承接全量标注回退；同时 `MaskOverlayLayer`（活笔刷 `MaskBuffer`）与批量文字标签属于光栅操作而非 SVG 优势区。

### 实施切片

#### U2a 视频工作台接入 `GpuR32UintPicker`

- [ ] **修复 `startingPickId` 冲突与对象覆盖范围。** 为 `VideoVectorScenePackInput` 与 `VideoGpuVectorOverlayInput` 新增 `startingPickId?: number`，由 `VideoGpuUnderlay` 传入 `packedMasks.nextPickId` 并纳入缓存失效判定。为可拾取的 `ghost`、`carryOverGhosts` 分配确定 `pickId`；按视觉图层顺序统一掩码与矢量的拾取优先级（或在兼容模式下保留明确文档化的优先级规则）。
- [ ] **在 `VideoGpuUnderlay` 与 `LazyVideoGpuUnderlay` 接入 `GpuR32UintPicker`。** 补齐 `inFlight` GPU 围栏、`onPickControllerChange` 发布/卸载清理、跨三条绘制入口（WebCodecs Sink、播放 rAF、暂停态 Effect）的视口/帧号缓存失效。**播放态禁止执行整图 `prepareHover` 读回**，仅在暂停态视口稳定 100 ms 后按 `useImageGpuHover` 同款策略预热悬停拾取图；播放中点击走 `pickImmediateAtClient` 同步几何快路径。
- [ ] **补齐排除对象与未打包图层命中。** 对 `videoGpuExcludedIds`（已选中对象）、`frameAiBoxes` 与活动 AI 候选在 `videoKonvaInteraction.ts` 保持精确优先命中，确保已选对象拖动、右键菜单与带孔多边形穿透拾取全覆盖（取代原 `pickTopVideoEntryAt` 仅测多边形 AABB 的粗命中）。
- [ ] **验收。** 新增 `VideoGpuUnderlay` 拾取与 `startingPickId` 冲突回归单测；实机验证 40 条复杂轨迹（含带孔多边形与位打包掩码）暂停态悬停/点击精确命中、拖拽移动不失效，且播放态 0 次全图 `prepareHover` 读回。

#### U2b 3D 多相机投影迁入 `TypeGPU` 管线

- [ ] **实现 `Camera3DProjectionGpuPass`（`engine-gpu/`）。** 基于 `TypeGPU` 编写点云投影与 3D 框线框着色器 Pass：直接绑定 `U1b` 的 3D 共享 `positions` `GPUBuffer`，在顶点着色器内执行 `K · R_rect · E · [x,y,z,1]` 线性针孔投影、`NEAR_PLANE_Z = 0.1` 近平面裁剪、图像边界剔除与深度 HSL 着色，解除 CPU `10_000` 点上限；在 Uniform 结构中预留可选畸变系数（`k1..k6`, `p1, p2` / fisheye 模型标志位）零开销分支槽位，暂不改后端 OpenAPI。
- [ ] **接入 `Camera2DStage` 并保持 60 fps 拖拽联动。** 将 `Camera3DProjectionGpuPass` 合入 `Camera2DStage` 已有 `MediaGpuUnderlay` 的单次呈现 Render Pass；`liveDraftPsrStore` 变更时直接更新 3D 框 Uniform 缓冲并触发无 React 重渲染的重绘。3D 框点击拾取与文字标签通过极薄叠层或 `GpuR32UintPicker` 统一处理，移除 `Camera2DStage` 对 `Camera3DProjectionKonvaLayer` 的运行时依赖。
- [ ] **审慎处理 `CameraProjectionView` 多缩略图。** 对 6 路环视停靠/浮动缩略图，采用单一共享离屏渲染目标分批投影或复用 `MediaGpuUnderlay` 预算限流，避免 6–12 个独立 Swapchain 撑爆低显存集成显卡；保留无 WebGPU 时的轻量 2D `<canvas>` 回退。
- [ ] **验收。** 1 路 LiDAR（30 万和 72 万可见点分别采样）与 6 路 4K 环视相机同时投影并拖动框。记录适配器、实际绘制分辨率、DPR、各路更新次数和 6 路总 CPU 耗时。使用 GPU 时间戳测投影 Pass，单路 p95 目标 `< 0.5 ms`，无时间戳时另报提交到围栏耗时。确认没有逐点 CPU 投影，按 U0 校验近面裁剪和坐标误差 `<= 0.5 px`。无 WebGPU 时主编辑画布和缩略图均保留投影、标签与拾取。

#### U2c 独立实验：薄 `<svg>` + `rbush` 活动编辑层

U2b、U3b 稳定后，先对照 ADR-0214 的薄 Konva 层记录工作台加载量、编辑延迟、内存和手感。没有可重复的收益，或编辑行为退化时，停止实验并保留 Konva。

- [ ] **第一期：硬件路径不加载 Konva。** 在 `stage/svg-active/` 用 SVG、Pointer Events 与 `rbush` 承接活动对象、旋转手柄、顶点吸附、带孔编辑、双步切割、边界追踪、审阅钉和评论涂鸦。批量文字与活笔刷保留原生 Canvas2D。同期迁移 `VideoKonvaAiLayer`、`frameAiBoxes`、跟踪掩码与 `samMaskRecords` 的绘制、选中态和命中，不能只替换普通轨迹。非硬件路径按需加载原有 Konva 回退。
- [ ] **第一期验收。** 在干净会话中实际打开图片、视频、相机视图和 AI 候选，执行拖动、切割、旋转、撤销/重做、候选采纳与审阅定位。核对 `vendor-konva` 请求为 0、无内联 Konva 代码，记录与现有实现的对照结果。手感与功能通过且收益经评审确认后，才决定是否启动第二期。
- [ ] **第二期：先迁移对照和回退，再删除依赖。** 将 U0 的 Konva 图像参照冻结为已审阅黄金帧。将 [统一基准](../../apps/web/scripts/benchmark-unified-webgpu.mjs) 中的 Konva 动态计时对照移入独立基准环境，不再由默认入口导入。保留原有正确性和性能门禁。补齐 Canvas2D/WebGL2 标注、瓦片和暂停视频回退，同步迁移 [DataManagerAnnotationPreview](../../apps/web/src/pages/Projects/data-manager/DataManagerAnnotationPreview.tsx) 及行为测试。最后移除 `apps/web` 的 `konva`、`react-konva` 与分包规则。
- [ ] **第二期验收。** 在没有 Konva 的 Web 安装环境中运行 `gpu:visual-oracle`、`gpu:unified-bench` 和生产构建，验证产物不含 Konva。分别在软件适配器、禁用 WebGPU 和运行中丢失设备时完成编辑、保存重载与数据管理预览。

---

## U3 2D 图片与视频 `OffscreenCanvas` 独立渲染线程（原方向 3）

在严格遵守“双域设备拓扑”（3D 域留主线程共享 `GPUDevice`，纯 2D/视频域迁入专用渲染 Worker）的前提下，将 `MediaGpuUnderlay` 与 `VideoGpuUnderlay` 的 WebGPU 命令编码与重绘循环移出 React 主线程。

### 现状与实机耦合清单

核查源码确认，当前 `engine-gpu/` 中 `VectorMaskGpuPass.ts` 几乎零 DOM 耦合，但以下 5 处主线程强耦合必须在迁入 Worker 前解耦：

1. [clahePipeline.ts](../../apps/web/src/pages/Workbench/engine-gpu/clahePipeline.ts) 与 [tileAtlas.ts](../../apps/web/src/pages/Workbench/engine-gpu/tileAtlas.ts)：构造参数与类型判断假设 `HTMLCanvasElement`、`HTMLImageElement`、`HTMLVideoElement` 及 `canvas.__readbackUnderlayPixels` 挂钩。
2. [ImageStage.tsx](../../apps/web/src/pages/Workbench/stage/ImageStage.tsx) 与 [imageTileScheduler.ts](../../apps/web/src/pages/Workbench/stage/imageTileScheduler.ts)：底图与部分瓦片回退仍传递不可跨线程传输的 `HTMLImageElement`。
3. [VideoGpuUnderlay.tsx](../../apps/web/src/pages/Workbench/engine-gpu/VideoGpuUnderlay.tsx) 与 [useFrameClock.ts](../../apps/web/src/pages/Workbench/stage/useFrameClock.ts)：**普通播放路径直接向 `importExternalTexture` 传入 `HTMLVideoElement`，而 `HTMLVideoElement` 无法在 Worker 中使用**；仅 WebCodecs 精准帧路径在 [videoDecode.worker.ts](../../apps/web/src/pages/Workbench/stage/videoDecode.worker.ts) 产出可传输的 `VideoFrame`，目前仍需经主线程中转给 `videoFrameSinkRegistry`。
4. [MediaGpuUnderlay.tsx](../../apps/web/src/pages/Workbench/engine-gpu/MediaGpuUnderlay.tsx)：`GpuStagePickController.pickImmediateAtClient` 为同步调用，鼠标按下立即读取主线程 `vectorPacker` / `maskPacker` 或映射表。
5. [runtime.ts](../../apps/web/src/pages/Workbench/engine-gpu/runtime.ts)：直接绑定 `getWorkbenchMediaBudget()`（内部监听 `document.visibilitychange` / `window.pagehide`）、`window.__workbenchGpuDiagnostics` 与 `localStorage`。同时全仓当前**零 `COOP/COEP` 响应头、零 `SharedArrayBuffer`、零 `transferControlToOffscreen()`**。

### 实施切片

#### U3a 渲染核去 DOM 化与可传输输入契约

- [ ] **解耦 `clahePipeline.ts`、`tileAtlas.ts` 与运行时适配器。** 将画布目标拓宽为 `HTMLCanvasElement | OffscreenCanvas`，底图与瓦片输入收敛为 `ImageBitmap | OffscreenCanvas | VideoFrame`（将 `ImageStage` / `ImageTileScheduler` 在 Worker 模式下的底图解码统一转为 `ImageBitmap`）。把 `WorkbenchGpuRuntime` 拆出不依赖 `window`/`document` 的 `GpuDeviceSessionCore`（可在主线程与 Worker 共同复用），由主线程代理桥接 `workbenchMediaBudget` 显存上报、`__workbenchGpuDiagnostics` 与设备丢失熔断事件。
- [ ] **先定义帧呈现协议。** 主线程持有目标帧和已确认可编辑帧。目标包含 `sourceIdentity`、`generation`、`frameIndex`、`overlayRevision`、`viewportRevision`。换源、寻帧、播放/暂停切换、切域及设备重建使旧请求代次失效，即使帧号相同也不复用旧确认。解码帧携带来源、代次和帧号，标注与视口分别携带对应版本。
- [ ] **按版本合成和确认。** 渲染端只合成当前目标的底图、标注和视口。提交前再次检查，成功后回传完整版本及驻留令牌。主线程只接受仍匹配目标的确认，沿用 `onPreciseFramePainted`、`onFramePresented` 和驻留失效语义。确认提交不等同于屏幕已经显示，另用像素与实际呈现证据验收。等待、请求失败或驻留失效时不得在旧底图上编辑新帧。
- [ ] **保留同步点击。** 主线程按已确认版本保存只读命中摘要，`pickImmediateAtClient` 目标 `< 1 ms`。点击、拖动首帧、悬停读回和拾取缓存不得跨版本复用。暂停时改变视口或标注，可复用同源同代同帧的驻留底图重绘；驻留失效则重新请求。
- [ ] **协议验收。** 分别覆盖快速寻帧 A→B→A、切任务后同帧号、解码与标注乱序、暂停后缩放、旧确认迟到和提交中丢失设备。核对目标帧像素、标注及点击对象一致，过期结果不得开启编辑或覆盖新画面。
- [ ] **明确 `transferControlToOffscreen()` 回退切换机制。** 同一 `<canvas>` 一旦调用 `transferControlToOffscreen()` 不可再在主线程获取 WebGL2 上下文；`MediaGpuUnderlay` / `VideoGpuUnderlay` 在 Worker 设备丢失熔断或回退 `webgl2-media-fallback` 时，通过递增 `canvasKey` 确定性重建干净的 `<canvas>` 元素并释放旧 Worker 上下文。

#### U3b `workbenchRender.worker.ts` 与直连 `MessageChannel` 管线

- [ ] **建立 `engine-gpu/workbenchRender.worker.ts`。** 仅独立图片、视频启用，3D 的 `Camera2DStage` 留在主线程。Worker 驱动 `self.requestAnimationFrame`、`WebGpuClaheSurfaceRenderer`、`VectorMaskGpuPass` 与 `GpuR32UintPicker`。解码 Worker 通过 `MessagePort` 直接转移 `VideoFrame`，主线程只协调版本、取消和确认。接入 U1a 的设备交接与冷却。
- [ ] **有界背压和所有权。** 每个呈现目标至多保留一个提交中的帧和一个最新待提交帧。没有空位时暂停发帧，合并被取代的请求，不能静默丢弃仍有效的精确寻帧。转移成功前由发送方负责关闭，成功后由接收方负责。提交并建立重绘所需的驻留副本后关闭原帧；过期、取消、发送失败、渲染异常、端口关闭和卸载分别验证释放。退役前停止生产、清空队列、失效驻留令牌并确认释放。
- [ ] **理清视频播放两条路径。**
  - 无增强普通播放：保留原生 `<video>` 底图，只将透明叠加层交给 Worker（`overlayOnly: true`）。按实际媒体帧时钟更新标注，记录底图与叠加层偏差，暂停后必须重新确认可编辑帧。
  - 精准寻帧经直连通道合成。现有按目标帧解码的 Worker 不等于连续播放解码器。增强播放在连续解码、时钟同步及背压通过验证前保留主线程 `HTMLVideoElement` 路径，切换遵守 U1a。不得增加逐帧 `createImageBitmap` 拷贝，回退样本不计作 Worker 播放成功。
- [ ] **视口传输。** 默认每帧合并为最新 `[panX, panY, scale, width, height, dpr, revision]`。U4a 探测到跨源隔离且实测消息传输构成瓶颈时，才启用 `SharedArrayBuffer` 与 `Atomics` 一致快照。两条路径遵守相同版本协议。共享内存不能代替主线程处理输入。
- [ ] **交互验收。** 在 165 Hz 实机上对照主线程和 Worker，使用 2.5 万标注平移、4K 寻帧与 100 ms 主线程长任务。区分阻塞前已就绪的帧和阻塞期间的新输入。分报 Worker `rAF` 间隔、实际呈现的新内容帧数、输入到画面 p95、恢复到最新目标耗时、底图与标注帧偏差。重复绘制旧内容不计有效帧，不以满帧回调证明输入响应。
- [ ] **正确性验收。** 复跑 U3a 乱序矩阵和 U1a 切域矩阵。按固定种子执行 200 次随机寻帧，核对实际像素、标注和确认版本，静止后无未释放帧。验证 Worker 退出、设备丢失、重建画布与 WebGL2 回退，旧域账本归零，`gpu:visual-oracle` 通过。

---

## U4 Electron `YOAO-P` 桌面宿主图形与特权流式通道（原方向 4）

为 `YOAO-P` 桌面版解锁公网浏览器缺失的硬件视频解码、独显固定与本地零中转流式直读能力，同时严格守住 D1d 目录授权与 D2a 本地会话安全边界。

### 现状与实机约束

- [1797424359 台账](evidence/1797424359_workbench-video-playback-performance/playback-run-ledger.md) 实测证明：Linux 默认 Chrome 未开 WebGPU，Vulkan 参数可唤醒 RTX 3090 / RTX 4060 WebGPU，但 `hardwareVideoDecodeAdvertised` 仍为 `false`；4K 增强视频 85%–90% 耗时（22.5–29.9 ms）消耗在 Chromium 上传 CPU I420 帧与 GPU P8 降频，而 CLAHE 着色器本身仅占 `0.244–1.03 ms`。此外 X11 强制选卡曾触发 `Invalid visual ID requested` 导致图形加速失效。
- 前端媒体读取存在三处硬假设：
  1. [pointCloudAssetCache.ts](../../apps/web/src/pages/Workbench/stages/three-d/pointCloudAssetCache.ts) 强制拒绝非 `http:`/`https:` 协议（`yoao-asset://` 会抛 `point_cloud_asset_uncontrolled_path`），且 `createTaskPointCloudLodFetcher()` 强制 `manifest.origin === location.origin`。
  2. [originals.ts](../../apps/web/src/api/originals.ts) 强校验 `/api/v1/...` 路径、`?content_id=&sha256=` 查询串及 `X-Original-*` 响应头；[original_playback.py](../../apps/api/app/api/v1/original_playback.py) 使用 `SameSite=Strict` Cookie 租约。
  3. 生产 CSP（[security_headers.py](../../apps/api/app/middleware/security_headers.py)、[nginx.conf](../../infra/docker/nginx.conf)）未放行 `yoao-asset:`，全仓未设置 `COOP/COEP`，且 `COEP: require-corp` 会阻断团队版 Web 登录页的 Cloudflare Turnstile 与无 `CORP` 头的跨域预签名 S3/MinIO URL。
- `apps/desktop` 尚未创建。U4b 不提前创建桌面壳，遵守 [桌面计划](1797590641_yoao-personal-desktop.md) 和插件交接计划的前置条件。D4a 集成依赖 D3b、D1d、D2b、D2c，保留 D2a 会话边界。

### 实施切片

#### U4a `apps/web` 可插拔资产直读传输层与隔离能力探测（本分支可先行落地）

- [ ] **按读取类型定义 `apps/web/src/api/assetTransport.ts`。** `originals.ts`、`imageTileScheduler.ts`、`clientTileFallback.worker.ts`、`useVideoPreciseFrame.ts` 与 `pointCloudAssetCache.ts` 共享传输选择，不合并不同的资源授权规则。默认沿用同源 API、已批准的签名 URL 和播放租约。只有经来源校验的桌面能力声明可启用 `yoao-asset:`，不向自定义协议转发 Web 会话凭据。

| 读取类型     | 成功条件与完整性依据                                                                                                                                   |
| ------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------ |
| 完整原图     | `200`，核对原件归属、`content_id`、SHA-256、长度和已验证内容身份。保留现有体积限制。                                                                   |
| 条件读取     | `304` 仅可复用当前授权下身份、摘要和大小均匹配的已验证缓存。返回 `200` 则重新验证正文。                                                                |
| LOD Manifest | `200` JSON，验证清单格式、任务、`source_content_id`、`source_sha256` 和受控分块地址。                                                                  |
| 指定字节区间 | `206`，核对 `Content-Range` 起止、总长和实际字节数。使用可信分块摘要，或由持有者保证区间来自已验证且未变化的不可变版本。不得用局部字节验证整文件摘要。 |

- [ ] **撤权覆盖缓存与在途请求。** 读取前和结果交付前核对会话、资源授权及根句柄修订。内存、OPFS、已解码帧和驻留纹理均受同一授权约束。撤权、换账号或重授权时立即作废旧代次，取消在途读取，拒绝迟到写回并清理对应缓存。即使磁盘清理尚未完成也不得复用旧授权命中。相同内容摘要不代表共享权限。
- [ ] **新增 `crossOriginIsolated` 能力探测模块。** 供 `U3b`（`SharedArrayBuffer` 视口矩阵）与点云/TIFF 解码 Worker 按能力选择零拷贝共享缓冲或 `Transferable` 回退，保证团队 Web 版（无 COOP/COEP）零回归。
- [ ] **验收。** 覆盖表中四种读取、无可用缓存的 `304`、区间错位、内容身份不符、未声明桌面能力、越根和重定向。分别在内存命中、OPFS 命中、读取中和重启后验证撤权，旧代次不得返回字节。运行 `originals.ts`、点云资产缓存、切片和视频读取相关测试，确认团队 Web 无回归。

#### U4b `apps/desktop` 硬件管线固化与 `yoao-asset://` 特权流协议（挂接 [1797590641](1797590641_yoao-personal-desktop.md) D4a）

- [ ] **按平台固化硬解与 Dawn 零拷贝启动参数并加崩溃熔断阀。** 在 `apps/desktop` 主进程启动阶段按平台写入已验证参数：
  - Linux：优先启用 `VaapiVideoDecoder` / `AcceleratedVideoDecodeLinuxGL`、Vulkan / ANGLE 独显选择与 Dawn 零拷贝，避开已知 X11 `Invalid visual ID` 组合，记录适配器与 `hardwareVideoDecodeAdvertised` 到脱敏诊断。
  - Windows：D3D12 独显优先与 MediaFoundation 硬件解码。
  - macOS：Metal 与 VideoToolbox 硬件解码。
  - **强制安全阀**：监听 GPU 进程连续崩溃（如 60 秒内超过 2 次），自动持久化降级标记并回退至保守参数重启，禁止陷入黑屏死循环。
- [ ] **注册 `yoao-asset://` 并绑定 D1d 授权。** 主进程以短期资源令牌、当前会话和受限目录句柄修订核验读取，复用 Linux `openat2`、macOS 受限句柄及 Windows 卷与重解析点检查。禁止页面传入磁盘路径。按 U4a 分别处理整件、条件、清单与区间读取，撤权后新请求返回 `403`，已发头的流中止并通知页面失效。验证跨协议请求的来源白名单、CORS 可读响应头及媒体嵌入策略，不假设窗口与自定义协议同源。
- [ ] **桌面窗口按需开启 `Cross-Origin-Isolated`。** 仅在 `YOAO-P` 桌面壳加载本地前端时注入 `Cross-Origin-Opener-Policy: same-origin` 与 `Cross-Origin-Embedder-Policy: require-corp`（或 `credentialless`），同时确保桌面主窗口 CSP 白名单仅对受控 `yoao-asset:` 放行、团队版 Web 与 Turnstile 保持原响应头不受影响。
- [ ] **硬解验收（随 D4a 三端实机）。** 在 Linux NVIDIA、Windows x64 和 macOS Apple Silicon 上分别播放 1080p、4K 的 H.264 与 HEVC 样本，记录编码配置、实际分辨率、播放路径和驱动。`hardwareVideoDecodeAdvertised` 仅表示浏览器公布能力。逐段采集与当前媒体对应的解码器名称、平台硬件解码证据、掉帧率与呈现延迟。探针断开或证据不足标为未验证，软件解码和不支持的组合单列，不计硬解通过。
- [ ] **合成与宿主验收。** 分报增强渲染调用至 GPU 围栏 p95（目标 1080p `<= 8 ms`、4K `<= 16 ms`）及实际播放结果。`gpu:unified-bench` 的 VP8 合成用例不能替代桌面 H.264/HEVC 实测。2,000 万点八叉树分块与 200MP 切片直读时 Python API 媒体转发流量为 0 B。核验 `window.crossOriginIsolated`、撤权与缓存失效、未授权拒绝和连续 GPU 崩溃后的安全回退。

---

## U5 独立立项边界：端侧 SAM 解码与 OPFS 缓存

以下为独立计划的输入，不授权本轮新增 API、引入推理运行时或改动训练调度。目标是在合法授权和设备准入均有效时降低预览延迟。缓存命中不授予推理权限，也不代表可以保存。

### 现状与实机契约缺口

核查 `apps/web`、`apps/api`、`apps/inference` 与 `packages/python-sdk` 发现 4 个必须显式闭合的缺口：

1. **无 Image Embedding 导出契约**：当前后端仅有 `interactive-annotating`（返回 COCO RLE / 多边形与 256×256 `mask_input_next` logits Fernet 会话令牌），`yoao_inference_contract` 与 `apps/inference` 均未提供 `/encode-image` 或返回图像 Embedding 张量的接口。
2. **OPFS 底座已就绪，缺独立命名空间**：[opfsCacheEngine.ts](../../apps/web/src/utils/opfsCacheEngine.ts) 与 [opfsBinaryCache.ts](../../apps/web/src/utils/opfsBinaryCache.ts) 已支持专用 Worker + LRU 配额 + 会话切换自动清理，当前命名空间为 `"image-tiles-v1" | "video-chunks-v1" | "pcd-decoded-v1"`，内存回退上限 `64 MiB`，新增 `"sam-embeddings-v1"` 改动极小。
3. **接收回执契约耦合**：[ai_masks.py](../../apps/api/app/api/v1/tasks/ai_masks.py) 的 `POST /tasks/{task_id}/ai-mask-candidates/accept` 强制校验由服务端 `interactive-annotating` 签发的 `receipt`。前端本地解码产出的掩码**不得伪造服务端推理回执**，必须走合规落库路径。
4. **前端尚未引入推理算子运行时**：`apps/web/package.json` 仅有 `typegpu`，无 `onnxruntime-web` 与 SAM Decoder 权重加载器；需原型评估“纯 `TypeGPU` 手写轻量 SAM Mask Decoder（零大外部依赖、直接复用 `session.device` 在显存内输出位打包掩码）”与“懒加载 `onnxruntime-web/webgpu`（兼容更多 SAM/SAM2/MobileSAM 变体）”的体积、延迟与设备共享能力。

### 实施切片

#### U5a 后端 Embedding 导出与端侧解码接收契约

- [ ] **受控导出。** 仅向声明 `client_mask_decoder` 的插件开放 `POST /api/v1/projects/{project_id}/ml-backends/{backend_id}/image-embedding`。由 `yoao_inference_contract`、推理插件和 [ml_backends.py](../../apps/api/app/api/v1/ml_backends.py) 共同定义张量格式、形状、大小上限、原图变换、编码器与解码器摘要。按当前用户、项目、任务和已验证原件授权，返回数据及单独签发的短期 `embedding_receipt`。
- [ ] **分开管理数据与授权。** 张量缓存按所有者、内容摘要、编码模型摘要、预处理版本、张量格式和解码器摘要隔离。回执另绑定用户、项目、任务、内容身份、后端、模型与解码器摘要、有效期。相同图片跨任务复用数据前须重新授权，不能复用回执。由 API 依据有效导出记录重新核验并续签，不依赖推理插件在线，不重新执行编码。权限、内容或模型变更及无法核实时拒绝续签。
- [ ] **唯一保存路径。** 在 `ai-mask-candidates/accept` 增加显式 `client_decoded` 模式。校验回执、原件证据、当前写权限、任务锁、版本、幂等键、COCO RLE 尺寸和边界。记录 `client_webgpu_decoder` 来源，回执仅证明导出授权，不证明客户端像素由服务端推理产生。过期先续签，续签失败保留可恢复草稿并提示，不转为手动保存绕过校验。现有服务端候选继续走原回执校验。
- [ ] **验收。** 覆盖同图跨任务、跨用户与跨项目拒绝、篡改和过期、插件离线时续签、撤权、内容替换、并发版本冲突与幂等重放。验证不支持该能力的插件仍走原交互路径，并同步 OpenAPI、前端类型和 Python SDK。

#### U5b OPFS 缓存、设备准入与本地预览

依赖 U5a、U3b 与 [桌面 D1c](1797590641_yoao-personal-desktop.md) 的设备准入契约。插件退出不代表浏览器已让出 GPU。桌面端在启动本地解码前及训练交接时核对准入，不用厂商名或性能偏好推断物理设备身份。

| 运行条件                           | 允许的行为                                                                                                                                     |
| ---------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------- |
| 普通 Web 或桌面无训练冲突          | 在授权和设备可用时复用当前域设备。缺少本地能力时沿用获准的服务端交互路径。                                                                     |
| 单卡训练申请中或独占中             | 阻止同卡新解码，排空在途推理，释放模型与张量 GPU 资源，向 D1c 确认后才能启动独占训练。可编辑已生成的草稿；新推理等待训练完成，不唤醒休眠插件。 |
| 双卡且可证明解码使用另一张获准设备 | 仅在不违反 U1a 设备所有权的前提下允许异卡解码。无法证明隔离时按单卡处理。                                                                      |

- [ ] **缓存与预提。** 在 `opfsCacheEngine.ts` 增加 `"sam-embeddings-v1"`，只缓存 U5a 定义的数据。进入工具时按需预提，遵守 OPFS 配额、内存上限、撤权、登出及切账号清理规则。训练结束、取消或异常恢复后等待 D1c 重新准入，不因本地计时器到期自动恢复。
- [ ] **对比解码实现。** 针对固定 SAM Mask Decoder（输入 `[1,256,64,64]` Embedding + 点/框提示），在同一张 GPU 上对比两条实现：
  - **方案 1（优先验证）：纯 `TypeGPU` WGSL 算子实现标准 SAM Two-Way Transformer + Upscale Mask Decoder**，直接复用当前域 `GPUDevice` 显存，输出 `256×256` logits 后由 WGSL 阈值为位打包掩码直喂 `VectorMaskGpuPass`，零 RLE 往返、零 `onnxruntime-web` WASM 体积；
  - **方案 2（通用兜底）：按需动态加载 `onnxruntime-web/webgpu`**（独立异步分包 + 校验其是否支持注入外部 `GPUDevice` 避免新增设备裂变），支持多变体 ONNX Decoder。
    记录两者的冷加载体积、单次悬停延迟 p95、IoU 与后端 PyTorch 参考掩码偏差（门禁 `IoU >= 0.99`），选定唯一主路线后落地实现。
- [ ] **预览与保存。** [useInteractiveAI.ts](../../apps/web/src/pages/Workbench/state/useInteractiveAI.ts) 按帧合并悬停提示。预览不写撤销栈，过期结果不覆盖新提示。点击后迭代正负提示点，确认时编码 COCO RLE，按 U5a 保存。禁止在训练独占期间自动回退到同卡服务端推理。
- [ ] **验收与退出条件。** 分报 OPFS 读取、上传、解码、合成及输入到实际呈现 p95。授权有效且张量驻留时，预览目标 `< 10 ms`、逐次悬停零 HTTP 请求；冷加载与续签另计。与同模型 PyTorch 参照 `IoU >= 0.99`。验证训练与解码并发申请、排空失败、身份不明、异卡隔离、插件停服后已有草稿续签保存和恢复。出现同卡推理重叠、越权保存、设备裂变或无可重复收益时不启用本地路径。切任务释放张量，非工作台首屏增量为 `0 B`。

---

## 整体验收与文档同步边界

1. **本轮 Web 验收。** 在至少一台 Linux NVIDIA 主机分别留存合成、真实工作台与回退证据。U2c、U4b、U5 不参与本轮通过判定。
   - `pnpm --dir apps/web gpu:visual-oracle` 全场景通过，保留故障注入证据。
   - `pnpm --dir apps/web gpu:unified-bench` 完整运行，分别列出 10 项正确性与现有性能门禁结果。不得用 smoke、桌面实测或新目标替代已有门禁。未通过的预算如实记录，不宣称完整资格通过。
   - 在授权隔离环境运行 `gpu:unified-bench --workbench` 的图片、视频与点云场景，核对实际后端、绘制内容和有效样本。`PLAYWRIGHT_POINTCLOUD_WEBGPU=1` 下运行 `workbench-pointcloud-edit.spec.ts`、`workbench-pointcloud-playback.spec.ts`；`PLAYWRIGHT_REQUIRE_WEBCODECS=1` 下运行 `video-webcodecs-precise-frame.spec.ts` 及相关播放 E2E。精确帧路径通过不等于硬解通过。
   - 验证切域交接、软件回退、设备丢失恢复、过期帧拒绝、掩码撤销与保存重载、撤权后缓存失效，以及旧域应用资源账本归零。各阶段未通过则保留上一条已验证路径。
2. **文档与变更同步。** 每条主线合入时同步更新对应持久文档，不把架构知识仅留在计划文件中：
   - 架构决策：主线程/Worker 双域设备拓扑与 3D 零回读定型后补充新 ADR（或更新 [ADR-0214](../adr/archive/0214-experimental-unified-webgpu-engine.md) 后续决议）；
   - 本轮同步实际落地的工作台行为、`YOAO-Labs/YOAO-Docs` 渲染架构与排障说明，以及 `CHANGELOG.md` 的 `Unreleased` 节；
   - U2c、桌面 D4a 与 U5 各自在实施时同步对应决策和用户文档。U5a 另行更新 `apps/api/openapi.snapshot.json`、前端类型、Python SDK 与 API 文档，不提前公布未交付能力；
   - 完成后按 [计划归档约定](README.md) 在本文件末尾追加 `## Outcome` 节；发布版本与里程碑由维护者另行确定。

## 进度

### 本轮 Web 交付

- [x] U0：建立视觉基线、3D 独立参照和黄金帧更新流程（`5ae34c8d3`）。
- [x] U2a：修复视频拾取 ID 冲突，验证实际编辑命中（`50a330e8d`）。
- [x] U1a：统一设备、会话交接、熔断与形态学调度（`2cf8c3df2`）。
- [x] U1b-1：共享点位缓冲，保留 CPU 数组（`5993f9afd`）。
- [x] U1b-2：验证索引、版本与无旧设备恢复（`9528c6660`）。
- [x] U1b-3：消除常规细化强制回读，复测恢复矩阵（`4a0f9183c`）。
- [x] U2b：接入多相机投影并验证主画布与缩略图回退（`71fae94aa`）。
- [x] U3a：定义可传输输入、呈现确认与同步拾取契约（`19a139cf0`）。
- [x] U3b：接入渲染 Worker，验证乱序、背压、切域与真实响应（`114eda17e`）。
- [x] U4a：按读取类型验证传输、缓存撤权与隔离能力（`590d1b1b7`、`320d40b3d`）。

### 独立决策与外部依赖

- U2c：等待 U2b、U3b，先验证编辑层替代收益，再决定是否移除生产依赖。
- U4b：由桌面 D4a 集成，依赖 U4a 和桌面前置条件。
- U5a、U5b：独立立项，保留 U3b 呈现契约及 D1c 准入约束。

## Outcome

- Landed commits: `13889a8a3`、`590d1b1b7`、`5ae34c8d3`、`50a330e8d`、`2cf8c3df2`、`19a139cf0`、`5993f9afd`、`320d40b3d`、`114eda17e`、`9528c6660`、`4a0f9183c`、`71fae94aa`、`2bb2fdbc7`、`2ac2014ef`、`84d78647d`、`0463cfb9e` 及本轮全栈验证台账提交（均合入 `perf/webgpu-unify`）
- Release milestone: Not yet determined
- User documentation: 已更新 `CHANGELOG.md` `Unreleased` 节，并在 `YOAO-Labs/YOAO-Docs` 本地分支 `docs/webgpu-unified-rendering`（`a4bd82f`）补齐统一渲染架构、排障与用户指南（通过 `check:all` 与 `vitepress build`，待随主干合入同步推送）
- Developer documentation: [验证台账](evidence/1797818587_webgpu-unified-rendering-and-desktop-readiness/unify-run-ledger.md)
- ADR: [docs/adr/0219-dual-domain-webgpu-topology-and-zero-readback-3d.md](../adr/0219-dual-domain-webgpu-topology-and-zero-readback-3d.md)
- CHANGELOG: Unreleased entry added
- Remaining work: 独立评估 `U2c` 活动编辑层实验；随桌面 D4a 推进 `U4b`；另案评审立项 `U5`；合入主干时同步推送 `YOAO-Labs/YOAO-Docs` 文档分支。
