# 跨模态统一 WebGPU 媒体计算与渲染引擎资格实测（`ADR-0214`）

> 完成日期：2026-12-11 · 隶属计划：[1796958412_experimental-unified-webgpu-engine.md](../plans/archive/1796958412_experimental-unified-webgpu-engine.md) · 架构决策：[ADR-0214](../adr/archive/0214-experimental-unified-webgpu-engine.md)
> 分支：`render-typygpu`（基线 `dev` `6e1ce043d`）
> 可重跑资格入口：`pnpm --dir apps/web gpu:unified-bench`（`apps/web/scripts/benchmark-unified-webgpu.mjs`）
>
> 基准的本地监听端口只提供编译后的测试页面和合成素材，不运行应用开发服务器。对比耗时时请使用相同版本的基准脚本。

## 1. 测试环境与真实浏览器适配器取证

所有渲染与计算实测均在与应用相同的本地安全源（`http://127.0.0.1:<port>`，`window.isSecureContext === true`）下通过真实浏览器 `navigator.gpu.requestAdapter({ powerPreference: "high-performance" })` 取证，不使用 `about:blank` 或主机硬件臆断：

| 项                | 实测值                                                                                                                                                    |
| ----------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 主机硬件          | Linux x86_64，112 逻辑核，2 × NVIDIA GeForce RTX 3090（24,576 MiB VRAM，驱动 `595.99.02`，`Persistence-M: Off`）                                          |
| 浏览器与启动参数  | 仓库绑定 Chromium `147.0.7727.15`（`--enable-unsafe-webgpu --enable-features=Vulkan --use-angle=vulkan --disable-vulkan-surface --ignore-gpu-blocklist`） |
| 浏览器自报适配器  | `vendor = "nvidia"`，`architecture = "ampere"`，`timestamp-query = true`                                                                                  |
| 3D 渲染器自报后端 | `PointCloudScene.getRendererStatus().actualBackend === "webgpu"`                                                                                          |
| 运行期异常统计    | `consoleErrors = 0`，`pageErrors = 0`，WebGPU `uncapturederror = 0`                                                                                       |

## 2. 跨模态交错基准与像素/数值等价实测

基准脚本对每项负载采用 5 轮以上 A/B 交错交替采样（偶数轮先旧基线后 WebGPU，奇数轮先 WebGPU 后旧基线），并在共享 Vulkan 队列切换前等待 `device.queue.onSubmittedWorkDone()` 排空前序 Skia/Dawn 命令，以消除跨管线队列串扰与 NVIDIA `P8`（`405 MHz` 显存空闲态）至 `P2`（`9,501 MHz` 工作态）的动态调频伪影。

### 2.1 4K 24 切片金字塔 + `8×8` 计算着色器 CLAHE 与科学栅格

- **负载**：`3840×2160`（24 张 `640×540` 金字塔切片，`GpuTileAtlas` `2048×2048` 纹理阵列），开启 `8×8` CLAHE（`clipLimit = 2.5`）、`gamma = 1.32`、`contrast = 1.14`、`brightness = 1.06`。
- **延迟对比（5 轮交错中位数）**：
  - Canvas2D `ctx.getImageData` / `putImageData` 基线：p50 `538.6 ms`（全栈联合复跑 `634.7 ms`，受限于单核 CPU 829 万像素直方图双线性插值与跨进程像素回读）。
  - `WebGpuClaheSurfaceRenderer`：主线程提交 p50 `0.50–0.59 ms`（门禁 `≤ 2.0 ms`），GPU 队列完成围栏 p50 `4.27–5.50 ms`（门禁 `≤ 10.0 ms`，端到端提速 `115×–126×`）。主导限制器为 4K `rgba8unorm` 视口纹理读写带宽与合成呈现。
- **像素精度等价**：相对 CPU `applyToneAndClaheToRgba` 逐像素参考真值，4K 全图 8,294,400 像素 `MAE = 0.000112–0.000138 / 255`（门禁 `≤ 1.0 / 255`）；16-bit 窗宽窗位 `scalar16` `MAE = 0.00499 / 255`；三波段遥感浮点 `multiband` `MAE = 0.060059 / 255`。

### 2.2 零拷贝 WebCodecs `VideoFrame` `GPUExternalTexture` 视频底图

- **负载**：真实 WebCodecs `VideoEncoder` / `VideoDecoder` VP8 GOP 精确帧解码输出原生 YUV `VideoFrame`，在同一命令提交微任务内经 `device.importExternalTexture` 直连 `8×8` 计算 CLAHE 管线，并在 `queue.submit()` 后确定性调用 `videoFrame.close()`。
- **延迟对比（5 轮交错）**：
  - 1080p（`1920×1080`）：Canvas2D CLAHE p95 `153.7 ms`；WebGPU 主线程提交 p95 `1.6 ms`，GPU 围栏完成 p95 `7.14 ms`（门禁 `≤ 8.0 ms`，提速 `21.5×`）。
  - 4K（`3840×2160`）：Canvas2D CLAHE p95 `558.8–565.3 ms`；WebGPU GPU 围栏完成中位 p95 `13.71–15.45 ms`（门禁 `≤ 16.0 ms`，提速 `36.6×–40.8×`）。限制器为 4K YUV 外部纹理平面采样与 CLAHE 计算核访存带宽（独立软件 VP8 解码耗时另计为 1080p p95 `6.37 ms`、4K p95 `19.18 ms`）。
- **句柄安全与像素对齐**：相对 CPU 参考真值 `MAE = 0.000074 / 255`；连续 200 次高频随机寻帧后未关闭 `VideoFrame` 句柄数为 `0`（累计摄取与关闭 `721 / 721`）。

### 2.3 万级 2D 矢量、32-bit 位打包掩码与 `r32uint` 硬件拾取

- **负载**：4K 底图开启 `8×8` CLAHE，叠加 `25,000` 个已提交矢量与 `10` 幅位打包稀疏掩码块（含带孔偶奇多边形与旋转框）。
- **延迟与舞台节点对比（5 轮交错 × 20 步连续平移缩放）**：
  - 纯 Konva 场景：带孔多边形与掩码全量场景下 Konva 节点数达 `125,056`，p50 `4,466.2 ms` / p95 `4,634.3 ms`；简化四顶点多边形微基准下 p95 `495.2 ms`（受限于每帧十万级 Canvas2D 路径状态构建与遍历）。
  - 稳健双层 WebGPU 引擎：未选中态 Konva 节点数收敛至 `6` 个（点击选中带孔多边形提升至活动编辑层后为 `12` 个，门禁 `≤ 200`）；全量复杂场景 GPU 围栏完成中位 p50 `10.3 ms` / p95 `11.6 ms`（提速 `399.5×`），联合基准 25k 场景中位 p95 `7.4 ms`（门禁 `≤ 16.7 ms`）。单多边形顶点编辑增量重打包仅重编 `1` 个槽位（复用 `24,999` 个），纯平移缩放零重打包。
- **`r32uint` + `depth24plus` 硬件拾取**：视口拾取表首帧构建 `101.5 ms`，随后 100 次悬停/点击查询 `100 / 100` 精确命中，p95 `0.000–0.100 ms`（门禁 `≤ 2.0 ms`）；点击顶层带孔多边形外环命中 `"hero-holed"`，点击孔洞内部准确穿透至下层对象（`holeInteriorSkipped === true`）。

### 2.4 3D 量化八叉树流式计算解包与 500 万点 `cuboidFitCompute`

- **500 万点 3D 框紧致贴合（`fitSizeAndBottom`）**：
  - CPU `fitSizeAndBottom` 顺序扫描：中位 p95 `39.5–52.9 ms`（受限于单线程 500 万点旋转矩阵内积与分支遍历）。
  - `GpuCuboidFitCompute`（每块 `2,048` 点 AABB 粗剔除 + 单次提交四阶段原子归约）：GPU 硬件 `timestamp-query` 核耗时中位 p95 `0.059–0.060 ms`（纯计算提速 `664×–896×`）；主线程提交 p50 `0.10 ms`；含 Chromium Dawn Mojo `GPUBuffer.mapAsync(READ)` 跨进程 IPC 往返的总墙钟中位 p95 `2.8–2.9 ms`（门禁 `≤ 3.0 ms`，端到端提速 `14.1×–18.2×`）。主导限制器为 Chromium 渲染进程与 GPU 进程间的 `mapAsync` Mojo IPC 唤醒延迟（约 `2.7 ms`），且在 GPU 处于 `P8` `405 MHz` 空闲态首次唤醒时核耗时约为 `0.6–1.3 ms`。
  - 数值等价：与 CPU 参考实现最大绝对偏差 `2e-7 m`（远小于 `1e-4 m` 门禁）。
- **2,000 万点 `aap-pointcloud-lod/v1`（`ADR-0213`）流式八叉树**：
  - 本地 HTTP `206 Range` 拉取并解包 `120,000` 个根预览点耗时 `110.4–114.6 ms`。基准以 `octree20mRootDataReadyMs` 报告这段耗时，门禁仍为 `≤ 500 ms`。
  - `octree20mFirstRenderSubmitMs` 从开始加载清单计到主视口首次提交含点云的渲染。它独立报告，不计 GPU 完成或屏幕呈现时间，也不影响数据就绪门禁。历史结果未记录这项指标。
  - 视锥 + SSE + 三视图选中框叶节点精化后渲染 `620,000–680,000` 点（严格受控于 `720,000` 点预算上限，`unpackBackend === "webgpu"`，视锥外节点剔除跳过），OPFS `pcd-decoded-v1` 热重载新增网络 Range 请求数为 `0`。
- **单文件二进制 PCD 快路径（`300,000` 点 × 4 帧）**：`three/webgpu` 冷加载 p50 `50.2–74.1 ms`、热切帧 p50 `16.4–16.6 ms`（相较旧 `THREE.WebGLRenderer` 热切帧 `48.6 ms` 提速 `2.96×`）。

### 2.5 按需叶级二进制编解码器与设备丢失熔断恢复

- **叶级编解码器**：
  - `pcdParser.ts` LZF `DATA binary_compressed`：2,000,000 点压缩点云完整解压与坐标解析 p50 `60.2 ms`，与未压缩二进制 PCD 逐点精确一致。
  - `tiffLeafCodecs.ts`（懒加载独立分包）：RFC 8878 Zstandard（压缩码 `50000` / `34926`）与 `/usr/bin/zstd`（`-1` 至 `-19` 及 `--no-check`）100% 逐字节一致，64×64 RGB 瓦片解码 p50 `0.3–0.4 ms`；TIFF 6.0 LZW（压缩码 `5`）与 `libtiff` 100% 逐字节一致，完整支持水平差分 Predictor `2`（8/16-bit）与浮点 Predictor `3`。
- **设备丢失故障注入与显存归零**：在挂载 `<MediaGpuUnderlay>` 时触发 `simulateDeviceLossForTesting()`，1 帧内自动熔断降级至 `"webgl2-media-fallback"`，`allocatedVramBytes` 与 `pointCloudVramBytes` 在熔断及卸载后均确定性归零（`0 B`）。

## 3. 隔离工作树全栈 E2E 资格与已知边界

修复 `apps/api/app/config.py` 对工作树 `.env.local` 迁移凭据覆盖的加载（`cf9386d1a`）后，通过自有 `e2e` 隔离环境（`pnpm dev:worktree -- init/exec --mode e2e`，独立一次性库与独占端口）运行全栈 Playwright 点云 WebGPU 套件：

- `PLAYWRIGHT_POINTCLOUD_WEBGPU=1` 下，`workbench-pointcloud-edit.spec.ts` 严格门控验证通过生产 `data-backend="webgpu"`、`instanced === true`、有界 Worker、`0` 次 `Canvas2D.getImageData` 回读、相机 RGB 投影上色及设备丢失回退恢复；`workbench-pointcloud-playback.spec.ts` 验证容器缩放与时间轴展开不重建 WebGPU 点云画布、错误暂停及播放中暂停/跳转/切后台对齐编辑全部通过。
- `PR-6` 默认升级与历史双轨退役验证：将 `experiment.unifiedWebGpuEngine` 默认值翻转为 `true`、收拢移除独立 `experiment.pointCloudWebGpuRenderer`，并删除 3D 旧 `THREE.WebGLRenderer` / `PointsMaterial`（`legacy-webgl2`）分支以及 2D/3D 相机投影中的 `enhanceCanvas2dInPlace` / `attachIsolatedKonvaLayerEnhancer` 同步全画布 `ctx.getImageData` 回读。全新空 `localStorage` 配置下，`pnpm --dir apps/web gpu:unified-bench --expect-default-enabled` `9 / 9` 门禁全通（`defaultFlagOnFreshProfile === true`）；在禁用 `navigator.gpu` 的 SwiftShader CPU 浏览器环境下，图片/视频底图自动运行于 `webgl2-media-fallback`、已提交矢量回退至 `react-konva`、3D 点云运行于同一套 `three/webgpu` 实例化节点管线的 `webgl2-fallback` 后端，全图层 `ctx.getImageData` 调用次数为 `0`。
- **已知边界**：
  1. 本次硬件实测基于 Linux Chromium `147.0.7727.15` + NVIDIA Ampere Vulkan；macOS Apple Metal 与 Safari WebKit 长序列 `importExternalTexture` 稳定性仍按浏览器能力自适应，若触发异常由 `WorkbenchGpuRuntime` 30 秒冷却熔断器无损退回 `webgl2-media-fallback` 与 `three/webgpu` `webgl2-fallback`。
  2. 客户端 `ADR-0213` 流式八叉树消费与 GPU 计算解包已就绪；`apps/media` 服务端异步八叉树打包器仍按 `ADR-0213` 独立排期，未生成清单的任务继续走零预处理单文件 PCD 快路径。
  3. 活动单对象的手柄、顶点吸附与多边形切割继续由顶层薄 `react-konva` 图层承载；是否以 `<svg> + rbush` 完全替代 `konva` 留待后续独立手感 A/B 实验评估。
