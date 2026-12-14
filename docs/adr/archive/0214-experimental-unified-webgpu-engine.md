# 0214 — 跨模态统一 WebGPU 媒体计算与稳健双层渲染引擎

- **Status:** Accepted
- **Date:** 2026-12-11
- **Deciders:** core team
- **Supersedes:** —

## Context

随着工作台覆盖 200MP+ 金字塔超大图、16-bit 医学/遥感科学栅格、4K WebCodecs 精准帧视频、万级多边形/实例掩码密集场景以及千万点级激光雷达点云，原有按模态割裂的渲染与图像增强路径暴露出四类结构性瓶颈：

1. **主线程像素回读阻塞**：图片、视频与 3D 相机投影面板的局部对比度增强（CLAHE）依赖 Canvas2D `ctx.getImageData` / `putImageData` 逐像素循环，4K 单帧耗时约 `538 ms`，导致平移缩放与精准步进掉帧。
2. **视频帧多次拷贝**：Worker WebCodecs 解码输出 `ImageBitmap` 后仍需经 Canvas2D 上传并叠加主线程增强，无法直接消费零拷贝 `VideoFrame` 硬件纹理句柄。
3. **2D 密集对象遍历退化**：当单图或单帧已提交多边形与掩码超过 `10,000` 个（`25,000` 对象约 `125,000` 个 Konva 节点）时，Canvas2D 场景树重绘单帧超过 `4.4 s`，交互拾取与悬停高亮退化为线性扫描。
4. **3D 双渲染分支与 CPU 几何扫描**：3D 工作台同时维护旧版 `THREE.WebGLRenderer`（`PointsMaterial`）与 `three/webgpu`（TSL `PointsNodeMaterial`）两套材质和裁剪实现；同时 500 万点级 3D 框自动贴合（`fitCuboidLimits`）在主线程顺序扫描耗时约 `39 ms`，且缺少消费 `ADR-0213`（`aap-pointcloud-lod/v1`）量化八叉树分块的 GPU 计算解包通路。

| 选项                                                                             | 主要卖点                                                                                                                   | 主要劣势                                                                                     |
| -------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------- |
| **方案 A：TypeScript + `TypeGPU` + 原生 WebGPU + 稳健双层交互架构 + 叶级编解码** | 零拷贝直连 `GPUExternalTexture`、单一 TS 类型源、保留 `react-konva` 与 `three/webgpu` 成熟交互手感、异步分包零首屏体积膨胀 | 需自行维护 WGSL 计算/实例化管线及无 WebGPU 环境的 WebGL2 / Konva 回退路径                    |
| 方案 B：单体 Rust + `wgpu`（`wasm32-unknown-unknown`）统一渲染引擎               | Rust 生态底层图形抽象统一                                                                                                  | 浏览器内仍降级到 WebGPU，`naga` 带来 `1.5+ MB` WASM 膨胀，跨 WASM 线性内存拷贝且割裂现有生态 |
| 方案 C：自研零依赖底层 2D/3D 引擎并一次性移除 `konva` 与 `three`                 | 理论上最少第三方运行时依赖                                                                                                 | 重写 3D `OrbitControls`/`TransformControls` 与 2D 顶点吸附/切割手柄风险极高且手感易退化      |
| 方案 D：维持 Canvas2D + Konva + 双轨 `WebGLRenderer` / `three/webgpu` 现状       | 无新增管线开发成本                                                                                                         | 无法消除 4K CLAHE 百毫秒级主线程阻塞与万级对象平移卡顿，3D 双分支长期翻倍维护成本            |

## Decision

采用 **方案 A（稳健双层路线）**：在 `apps/web/src/pages/Workbench/engine-gpu/` 建立基于 TypeScript + `TypeGPU` + 原生 WebGPU 的跨模态统一媒体计算与渲染运行时（`WorkbenchGpuRuntime`），同时保留顶层薄 `react-konva` 活动交互层与单一 `three/webgpu` 3D 场景管线，并以轻量按需叶级编解码器补齐科学 TIFF 与压缩 PCD 解码缺口。

### 1. 统一运行时、类型化 WGSL 与显存预算协同

- **单一数据结构真值（`schemas.ts`）**：使用 `typegpu`（`typegpu/data`）统一定义 CPU 写入与 WGSL 着色器共用的 uniform / storage struct 布局，杜绝手写字节偏移错位。
- **懒加载与资源协调（`runtime.ts`）**：`engine-gpu` 全部通过异步分包按需加载，管理端与登录首屏零字节增量。`WorkbenchGpuRuntime` 向 `getWorkbenchMediaBudget()` 精确登记 `gpu-buffer` 与 `background-detail` 显存占用，并在监听到 `device.lost` 时触发 30 秒冷却熔断、立即释放旧缓冲并无感切换至回退后端。

### 2. 跨模态隔离式媒体计算与零拷贝视频底图

- **WebGPU 计算 CLAHE 与科学栅格（`clahePipeline.ts`、` tileAtlas.ts`）**：通过 `2048×2048` 纹理阵列图集组合金字塔切片，由 WGSL 计算着色器执行工作组共享内存原子直方图统计、并行前缀和 CDF 构建与双线性插值色调映射，并在 GPU 原生归一化 `scalar16`（16-bit 窗宽窗位）与 `multiband`（三波段浮点拉伸）。画面增强严格限制在底层媒体画布，顶层矢量框、掩码、手柄与 UI 控件保持精确语义色。
- **零拷贝 WebCodecs `GPUExternalTexture`（`videoExternalPipeline.ts`、`VideoGpuUnderlay.tsx`）**：当 WebGPU 激活时，`videoDecode.worker.ts` 直接零拷贝传输 `VideoFrame` 至主线程，在同一命令编码提交微任务内调用 `device.importExternalTexture({ source: videoFrame | htmlVideoElement })` 直连 CLAHE 管线，并在 `device.queue.submit()` 后通过 `finally` 块确定性调用 `videoFrame.close()`，实现零句柄泄漏。
- **WebGL2 媒体回退（`webgl2ClaheFallback.ts`）**：在无 WebGPU 环境（如旧浏览器、SwiftShader CPU CI 或 `device.lost` 熔断期）自动退回轻量 WebGL2 片元着色器执行色调与局部对比度增强，从而彻底淘汰主线程 `ctx.getImageData` 像素循环。

### 3. 稳健双层 2D 矢量/掩码管线与硬件 `r32uint` 拾取

- **底层 GPU 实例化已提交图层（`vectorPacker.ts`、`maskBitTileShader.ts`、`VectorMaskGpuPass.ts`）**：WebGPU 激活时，所有未处于当前选中或拖拽态的已提交标注（`bbox`、`rotated_bbox`、带孔偶奇填充 `polygon`、`polyline`、`keypoints`）增量打包进 GPU 存储缓冲实例化绘制；`SparseMaskTileStore` 与实例分割掩码以 32-bit 位打包字直传 GPU，在片元阶段按位解包绘制填充、屏幕空间等宽 SDF 描边与对比条纹。
- **离屏 `r32uint` 硬件拾取（`gpuPicker.ts`）**：使用 `r32uint` 颜色附件配合 `depth24plus` `z_order` 深度缓冲渲染视口拾取表（单视口上限 `2048×2048`）及 `1×1` 精确回读，以亚毫秒延迟完成带孔多边形穿透与重叠高层优先命中判定。
- **顶层薄 `react-konva` 活动编辑层**：点击选中任意对象或进入绘制/切割态时，仅将该活动对象提升至顶层 `react-konva` 图层渲染手柄、顶点吸附与多边形切割辅助线，使 Konva 舞台节点数从十万级收敛至个位数，同时 100% 保留原有交互手感；无 WebGPU 时自动全量回退至 `react-konva`。

### 4. 统一 `three/webgpu` 3D 管线、八叉树流式解包与几何计算核

- **单一 `three/webgpu` 渲染器所有权**：3D 主视口、正交三视图（`PointCloudTriViewPass`）、`OrbitControls` 与 `TransformControls` 统一收敛至 `three/webgpu`（`WebGPURenderer` + TSL `PointsNodeMaterial`，在无 WebGPU 主机上由同一渲染器自动落入 `webgl2-fallback` 后端），不再维护重复的 `THREE.WebGLRenderer` + `PointsMaterial` 旧分支。
- **量化八叉树 GPU 计算剔除与解包（`octreeCullCompute.ts`）**：实现 `ADR-0213` `aap-pointcloud-lod/v1` 客户端流式消费（HTTP `206 Range` + OPFS `pcd-decoded-v1` 分区缓存），在 WGSL 计算着色器内按视锥、屏幕空间投影间距（SSE）与三视图选中框优先级，将 `aap-pcnode-packed-v1` `uint16[3]` 量化坐标直接解包进 `AutoPointBudgetController` 控制的绘制缓冲。
- **百万点级并行归约计算（`cuboidFitCompute.ts`）**：使用每块 `2,048` 点 AABB 粗剔除加单次提交四阶段原子归约（IEEE-754 有符号浮点可排序 `u32` 双射），在 GPU 上完成旋转包围盒内点紧致贴合（`fitCuboidLimits`）与深度门控 3D 屏幕圆盘笔刷选点。

### 5. 按需加载叶级二进制编解码器

- **科学 TIFF 叶编解码（`tiffLeafCodecs.ts`、`clientTileFallback.worker.ts`）**：在客户端 HTTP Range TIFF 回退 Worker 中按需动态加载零外部重依赖的 RFC 8878 Zstandard（压缩码 `50000` / `34926`）、TIFF 6.0 LZW（压缩码 `5`）以及水平差分 Predictor `2`（8/16-bit）与浮点字节重排 Predictor `3` 解码器。
- **压缩点云叶编解码（`pcdParser.ts`）**：原生支持 PCL `DATA binary_compressed` LZF 解压与列主序 SOA 坐标快速解交织。

## Consequences

正向：

- **消除主线程像素回读阻塞**：4K 24 切片 `8×8` CLAHE 主线程提交耗时降至 `< 1 ms`、GPU 完整帧耗时约 `4.3 ms`（相较主线程 `getImageData` 提升逾 `120×`，像素 `MAE < 0.001 / 255`）；4K WebCodecs `VideoFrame` 零拷贝 CLAHE 帧步进 p95 约 `13.7 ms`，且 `VideoFrame` 句柄零泄漏。
- **万级 2D 对象保持满帧交互且手感零退化**：`25,000` 个矢量加 `10` 幅位打包掩码在 4K CLAHE 开启下的连续平移缩放 p95 降至约 `11.6 ms`（相较纯 Konva 提升逾 `390×`），舞台常驻 Konva 节点从 `125,056` 降至 `6–12` 个。
- **3D 计算与流式扩展**：500 万点 `fitCuboidLimits` GPU 核耗时约 `0.06 ms`（含跨进程 `mapAsync` 总墙钟 p95 `2.8 ms`，与 CPU 参考实现最大误差 `2e-7 m`）；2,000 万点 `aap-pointcloud-lod/v1` 根节点数据就绪约 `115 ms`，不含渲染提交。
- **代码收敛与零工具链分裂**：全栈保持纯 TypeScript 单一工具链（零 Rust/`wasm-bindgen` 构建耦合、零 `naga` 包体积膨胀），并已在默认启用（`experiment.unifiedWebGpuEngine = true`，收拢原 `experiment.pointCloudWebGpuRenderer`）同波次删除 `THREE.WebGLRenderer` 旧点云分支与 `enhanceCanvas2dInPlace` / `attachIsolatedKonvaLayerEnhancer` 主线程像素回读代码。

负向：

- `engine-gpu` 维护了面向 2D 矢量/掩码与 CLAHE 的自定义 WGSL 着色器及 `webgl2ClaheFallback` 回退层，修改渲染语义（如虚线、偶奇孔洞、对比条纹）时需由 `pnpm --dir apps/web gpu:unified-bench` 与 `unifiedGpuEngine.test.ts` 同步校验双路径一致性。
- Safari WebKit Metal 在极长序列视频快速寻帧与画布高频缩放下的 `importExternalTexture` 表现仍受浏览器实现演进影响，异常时依赖 `WorkbenchGpuRuntime` 熔断器退回 WebGL2 媒体路径。

## Alternatives Considered

**方案 B（单体 Rust + `wgpu` WASM 渲染引擎）**：在浏览器沙箱中，Rust `wgpu` 并不能绕过浏览器直达 Vulkan/Metal 驱动，而是必须经 `naga` 编译并再次调用浏览器 `navigator.gpu` WebGPU JS API。这不仅引入 `1.2–2.5 MB` 的运行时 WASM 体积膨胀与双工具链编译复杂度，还会导致 WebCodecs `VideoFrame` 无法零拷贝绑定为 `GPUExternalTexture`、标注几何需在 JS 堆与 WASM 线性内存间重复序列化拷贝，并迫使团队放弃或桥接 `three/webgpu` 与 `react-konva` 的成熟控制器。将二进制计算收敛于 `< 50 KB` 的叶级编解码模块，而将 GPU 管线留在 TypeScript + `TypeGPU`，在性能、包体积与自治迭代效率上均严格占优。

**方案 C（一次性移除 `konva` 与 `three`）**：`three/webgpu` 已原生提供 TSL 着色器节点与 WebGPU/WebGL2 自动后端切换；`react-konva` 在单活动草稿对象（`< 20` 个节点）下的开销可忽略不计，却承载了复杂的多边形顶点吸附、旋转手柄与双步切割交互。保留二者作为薄交互层（待后续独立实验评估 `<svg> + rbush` 手感）显著降低了交付风险。

## Notes

- 核心实现：`apps/web/src/pages/Workbench/engine-gpu/`（`runtime.ts`、`schemas.ts`、`clahePipeline.ts`、`webgl2ClaheFallback.ts`、`videoExternalPipeline.ts`、`vectorPacker.ts`、`maskBitTileShader.ts`、`VectorMaskGpuPass.ts`、`gpuPicker.ts`、`octreeCullCompute.ts`、`cuboidFitCompute.ts`）
- 叶级编解码器：`apps/web/src/pages/Workbench/stage/tiffLeafCodecs.ts`、`apps/web/src/pages/Workbench/stage/clientTileFallback.worker.ts`、`apps/web/src/pages/Workbench/stages/three-d/geometry/pcdParser.ts`
- 可重跑跨模态资格基准：`apps/web/scripts/benchmark-unified-webgpu.mjs`（`pnpm --dir apps/web gpu:unified-bench`）
- 关联文档：[ADR-0213](../0213-point-cloud-chunked-lod-manifest.md)、[docs/research/53-unified-webgpu-engine-qualification.md](../../research/53-unified-webgpu-engine-qualification.md)
