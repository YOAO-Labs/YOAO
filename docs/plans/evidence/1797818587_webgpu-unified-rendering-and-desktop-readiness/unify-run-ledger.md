# WebGPU 统一渲染深化与桌面前置优化验证台账

[返回优化计划](../../1797818587_webgpu-unified-rendering-and-desktop-readiness.md)

本台账记录 `perf/webgpu-unify` 分支本轮 10 个 Web 交付切片（`U0`、`U2a`、`U4a`、`U1a`、`U3a`、`U1b-1`、`U1b-2`、`U3b`、`U1b-3`、`U2b`）及审查 P1 阻塞项修复的单元验收、合成硬件基准、真实 `/annotate` 隔离工作台 E2E / `--workbench` 实测、故障注入与回退证据。严格区分合成基准与真实工作台取证；未通过的既有性能预算如实记录，不宣称完整资格通过。

## 环境基线

- 主机 GPU：2 × NVIDIA GeForce RTX 3090（24,576 MiB），驱动 `595.99.02`（Vulkan `1.4.329`，ANGLE driver `595.99.2.0`）
- 浏览器：Google Chrome `159.0.8154.58`（`PLAYWRIGHT_CHROMIUM_CHANNEL=chrome`，Linux Vulkan WebGPU）
- 适配器实测：`vendor: "nvidia"`、`architecture: "ampere"`、`isFallbackAdapter: false`、`hardwareWebGpu: true`、`hasTimestampQuery: true`、`hardwareVideoDecodeAdvertised: false`
- 基线分支：`perf/webgpu-unify`（基于 `b700b1786`）

## 分切片验收记录

| 切片  | 提交哈希    | 核心验收项                                                                                 | 结果摘要                                                                                                                                                     |
| ----- | ----------- | ------------------------------------------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| U4a   | `590d1b1b7` | 4 类读取契约、`yoao-asset:` 来源校验与零凭据转发、跨缓存/在途撤权、`COOP/COEP` 探测        | 13 个测试文件 149/149 通过（含跨账号同摘要隔离、撤权后 OPFS 未清完不命中、`304` 无缓存拒绝、`206` 区间校验）；后续 `320d40b3d` 补齐同源无查询串 Web LOD 兼容 |
| U0    | `5ae34c8d3` | 6 组视觉夹具、WebGL2/3D 离屏回读、`gpu:visual-oracle` 黄金帧清单与 4 项故障注入            | 6/6 场景与黄金帧 SHA-256 逐位一致（`ssim: 1`、`rgbMae255: 0`）；`hole` / `dash` / `mask-bit` / `clip-3d` 4 项故障注入均退出码 1 并生成差异热力图 PNG         |
| U2a   | `50a330e8d` | 视频 `startingPickId` 冲突修复、`ghost` 拾取、`GpuR32UintPicker` 与播放态零读回            | 9 个测试文件 124/124 通过（含播放态 `0` 次 `prepareHover` 读回、暂停 100 ms 稳定后预热、已选对象带孔穿透拾取）；合入后实机 `gpu:visual-oracle` 6/6 全过      |
| U1a   | `2cf8c3df2` | 特性/上限协商、双域代次交接、Three.js 注入共享设备、光栅掩码收敛至共享设备                 | `rg "requestDevice\(" apps/web/src/` 生产代码仅存 `runtime.ts` 一处；12 个测试文件 116/116 通过（`peakActiveDevices <= 1`、MSAA `_samples > 0`、旧域 `0 B`） |
| U3a   | `19a139cf0` | 无 DOM `GpuDeviceSessionCore`、`clahePipeline`/`tileAtlas` 去 DOM、帧呈现协议、`canvasKey` | 7 个测试文件 79/79 通过（覆盖纯 Worker 全局态、A→B→A 寻帧、换任务同帧号、解码与标注乱序、迟到确认丢弃、设备丢失递增 `canvasKey` 重建画布）                   |
| U1b-1 | `5993f9afd` | `vec4<f32>` 共享点位 `GPUBuffer`（渲染与框拟合 `===` 零拷贝，保留 CPU 数组）               | 9 个测试文件 33/33 通过（证明 `WebGPUAttributeUtils` 直接复用 `backend.get(attr).buffer`，`uploadCount === 1`，`computeCpuUploadCount === 0`，退役 `0 B`）   |
| U1b-2 | `9528c6660` | 点位身份与版本门控、PCD/八叉树索引隔离、不依赖旧设备的 CPU 恢复矩阵                        | 14 个测试文件 82/82 通过（覆盖根就绪/细化中/工具计算中注入丢失与切任务、`spreadPointBudget` 重排选点一致、缓存未命中重取与撤权 `source-unavailable`）        |
| U3b   | `114eda17e` | `workbenchRender.worker.ts`、解码直连 `MessageChannel`、有界背压、可选 SAB 视口快照        | 9 个测试文件 89/89 通过（含固定种子 200 步随机寻帧 `0` 泄露帧、Worker 崩溃回退 `canvasKey` + WebGL2、3D 相机留主线程、增强播放保留 `<video>` 无逐帧拷贝）    |
| U1b-3 | `4a0f9183c` | 八叉树 WGSL 直写渲染缓冲、常规细化零回读、四类计数分离、4K+ 光栅掩码上传实测               | 59 个测试文件 396/396 通过；`normalRefinementReadbackCount === 0`、`octreeDirectGpuUnpackCount === 3`；4K/4K+ 光栅掩码上传实测低于 2 ms 门槛（见下节）       |
| U2b   | `71fae94aa` | `Camera3DProjectionGpuPass`、`Camera2DStage` 60 fps 联动、`SharedCameraThumbnailProjector` | 8 个测试文件 34/34 通过；6×4K 30 万/72 万点实机投影单路 GPU p95 `0.0512 / 0.1104 ms`（目标 `< 0.5 ms`），误差 `0.000217 px`（见下节）                        |

## U1b-3 4K+ 光栅掩码连续形态学上传实测（门槛评估）

硬件环境：RTX 3090（驱动 `595.99.2.0`）、Chrome `159.0.8154.58` Vulkan WebGPU，主机 load avg `8.53 / 112 cores`，每组 5 次预热 + 30 次计时，`undoInvariantVerified: true`，0 错误：

| 场景                                     | 脏瓦片数 |  上传字节数 | `gpuUploadSubmitMs` (p50 / p95 / max) | `gpuUploadFenceMs` (p50 / p95 / max) | `incrementalPackMs` (p50 / p95) | `patchWritebackMs` (p50 / p95) |
| ---------------------------------------- | -------: | ----------: | ------------------------------------: | -----------------------------------: | ------------------------------: | -----------------------------: |
| 4K `3840×2160`（视口局部形态学）         |       12 |    11,776 B |                    0.0 / 0.1 / 0.1 ms |                   0.6 / 0.7 / 0.7 ms |                    1.6 / 1.7 ms |                   1.3 / 1.4 ms |
| 4K+ `4096×4096`（视口局部形态学）        |       16 |    16,384 B |                    0.0 / 0.1 / 0.1 ms |                   0.6 / 0.7 / 0.7 ms |                    2.6 / 3.1 ms |                   2.1 / 2.2 ms |
| 最坏全画布 `4096×4096`（全 64 瓦片全脏） |       64 | 2,097,152 B |                    1.2 / 1.4 / 1.5 ms |                 2.3 / 11.8 / 11.9 ms |                    2.8 / 4.7 ms |                   8.2 / 8.6 ms |

结论：常规 4K/4K+ 连续形态学脏区 GPU 上传（`0.0–0.1 ms` 提交、`0.6–0.7 ms` 至围栏）显著低于计划设定的 `2 ms` 门槛，且最坏 2 MiB 全图提交 p95 亦为 `1.4 ms`。按计划约束不改动 `rasterMaskWebGpu.ts` 与 `maskBitTileShader.ts` 的位布局，保留现有同步撤销不变式。

## U2b 多相机 6 × 4K GPU 投影实机采样

硬件环境：RTX 3090（驱动 `595.99.2.0`）、Chrome `159.0.8154.58` Vulkan WebGPU，绘制分辨率 `3840×2160`、DPR `1`，`hasTimestampQuery: true`，5 轮 × 20 帧 3D 框拖拽（每组 600 路相机样本），6 路相机全部绑定同一共享 `SharedPointPositionBuffer`（`===`），零逐点 CPU 投影，0 控制台/页面错误：

| 可见点云规模 | 共享缓冲体积 | 单路 GPU 时间戳 (p50 / p95) | 5 轮中位数波动范围 | 6 路提交至围栏 (p50 / p95) | 6 路总 CPU (p50 / p95) | 对 U0 CPU 参照最大误差 | 释放后应用显存 |
| ------------ | -----------: | --------------------------: | -----------------: | -------------------------: | ---------------------: | ---------------------: | -------------: |
| 300,000 点   |  4,849,664 B |          0.0487 / 0.0512 ms |   0.0486–0.0488 ms |               3.0 / 3.2 ms |           0.1 / 0.3 ms |          `0.000217 px` |          `0 B` |
| 720,000 点   | 11,534,336 B |          0.1070 / 0.1104 ms |   0.1069–0.1074 ms |               3.0 / 3.2 ms |           0.1 / 0.2 ms |          `0.000217 px` |          `0 B` |

补充：`SharedCameraThumbnailProjector` 在 6 路 `480×270` 缩略图下仅维护 `sharedSurfaceCount = 1` 单离屏目标（0 额外 Swapchain），全部刷新后释放归零（`sharedSurfaceCount = 0`、`ownedVramBytes = 0 B`）。将点绘制由实例化 `draw(3, N)` 改为单次非实例化 `draw(N * 3)` 后，72 万点单路 GPU 时间戳 p95 从 `0.6097 ms` 降至 `0.1104 ms`（规避约 1 instance/clock 的输入装配器瓶颈）。

## 最终集成全量验收（提交 `71fae94aa`）

### 1. 静态检查、构建与前端全量单元测试

- `pnpm --dir apps/web typecheck`（`tsc --noEmit`）：通过（0 错误）
- `pnpm --dir apps/web lint`（`eslint .` + `check-tw-tokens` + `check-filter-ownership` + `check-page-shell` + `check-async-state-antipatterns` + `check-no-legacy-pagination`）：通过（0 错误，本分支新增/修改文件 0 警告）
- `rg -n "requestDevice\(" apps/web/src/`：生产代码仅存 `gpuDeviceSessionCore.ts:372` 一处（另 `rasterMaskWebGpuSeparableQualification.ts:299` 已标记仅单测）
- `pnpm --dir apps/web build`（`tsc -b && vite build`）：通过（`40.31 s`），`workbenchRender.worker` 与 `vendor-typegpu` / `vendor-three-webgpu` 独立异步分包
- `pnpm --dir apps/web test`：全仓 484 个测试文件中 483/484 首次并发通过（3,602/3,603），唯一并发超时项 `src/pages/ProjectTemplates/ProjectTemplatesPage.test.tsx` 单独复跑 8/8 通过（与本分支无关）

### 2. RTX 3090 `gpu:visual-oracle`（提交 `71fae94aa`）

- 视口与参数：Chrome `159.0.8154.58`、RTX 3090（driver `595.99.2.0`）、DPR `1`、`srgb`、`hardwareWebGpu: true`、`isFallbackAdapter: false`、`threeActualBackend: "webgpu"`
- 耗时：`coldStartMs: 8229.5 ms`、`shaderCompileMs: 349.9 ms`、`warmRunMs: 7380.1 ms`（`< 15 s` 目标）
- 结果：`passed: true`，6/6 场景黄金帧 SHA-256 逐位匹配（`ssim: 1`、`rgbMae255: 0`、`maxChannelDelta: 0`），其中 `3d-multicam-projection` 直接运行 `Camera3DProjectionGpuPass`（`boundSharedBuffer: true`、`nearClipMatch: true`、`maxCoordErrorPx: 0.000217 px`、`vsCpuCanvas2d ssim: 0.99911`），0 控制台/页面错误。

### 3. RTX 3090 完整 5 轮 `gpu:unified-bench`（提交 `71fae94aa`）

条件：5 轮完整夹具（4K `3840×2160`、25,000 矢量图形、10 掩码瓦片、30 万点单文件 PCD、500 万点框拟合、2,000 万点 73 节点八叉树）、视口 `1280×800` DPR `1`、主机 load avg `14.98 / 112 cores`、`hardwareVideoDecodeAdvertised: false`：

- **10 项正确性门禁（10/10 全部通过）**：`webGpuActive`、`defaultFlagMatchesExpectation`、`claheExactEnough`（MAE `0.000112`）、`videoExternalTexture`（255/255 帧完整关闭）、`octreeRangeAndGpuUnpack`（`normalRefinementReadbackCount: 0`、`octreeDirectGpuUnpackCount: 3`）、`pcdColdWarmHttp`、`cuboidFitExactEnough`（最大误差 `2e-7 m`）、`leafCodecs`、`deviceLossAndVramCleanup`（丢失前 `webgpu`、丢失后 `webgl2-media-fallback`、`vramAfterLossBytes: 0`、`vramAfterDisposeBytes: 0`）、`zeroRuntimeErrors` 全部为 `true`。
- **既有性能预算门禁结果（如实记录，整体 `passed: false`）**：

| 指标                                                  |               本轮实测 |       既有上限 | 状态   | 说明                                                                                  |
| ----------------------------------------------------- | ---------------------: | -------------: | ------ | ------------------------------------------------------------------------------------- |
| 4K 图片 CLAHE 提交 / GPU 围栏中位数                   |           0.3 / 4.4 ms |      1 / 10 ms | 通过   | 较优化前基线 `6.5 / 73.6 ms` 大幅下降                                                 |
| 2.5 万图形平移 GPU 围栏 p95 / rAF 间隔 p95            |          6.1 / 16.8 ms | 16.7 / 16.7 ms | 未通过 | GPU 围栏 `6.1 ms` 远低于上限（基线 `123.3 ms`），rAF 60 Hz 量化抖动超出 `0.1 ms`      |
| 冷 / 热 GPU 拾取 p95                                  |           1.7 / 0.4 ms |       2 / 2 ms | 通过   | 较优化前基线 `6.5 / 0 ms` 达标                                                        |
| 2,000 万点八叉树根数据就绪 / 首次提交 / 首次完成      | 74.0 / 97.0 / 198.9 ms |    `<= 500 ms` | 通过   | 较优化前基线 `129.7 / 162.1 / 183.3 ms` 根就绪缩短 43%，常规细化强制回读 `0`          |
| 30 万点单文件 PCD 冷 / 热加载 p50                     |          50.9 / 5.5 ms |        热 < 冷 | 通过   | 缓存命中有效                                                                          |
| 500 万点框拟合 GPU 核 / GPU 端到端 p95（CPU 47.4 ms） |         1.635 / 4.0 ms |    `<= 3.0 ms` | 未通过 | GPU 核本身 `1.635 ms`（较 CPU 加速 29x），高负载（load 14.98）下墙钟读回围栏 `4.0 ms` |
| 1080p 增强 VP8 视频 GPU 围栏 p95                      |                14.1 ms |    `<= 8.0 ms` | 未通过 | Linux Chrome `hardwareVideoDecodeAdvertised: false`，CPU I420 上传主导                |
| 4K 增强 VP8 视频 GPU 围栏 p95                         |                25.3 ms |   `<= 16.0 ms` | 未通过 | 同上，需桌面端 `U4b` 硬件视频解码补齐                                                 |

### 4. 审查阻塞项修复（`P1-01` 至 `P1-10`）与回归复核

针对首轮代码审查提出的 10 项 P1 阻塞问题完成修复并合入 `perf/webgpu-unify`：

| 提交哈希    | 覆盖项            | 核心修复与回归覆盖                                                                                                                                           |
| ----------- | ----------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `2ac2014ef` | `P1-04`           | 为非安全上下文局域网 HTTP 补齐纯 TypeScript FIPS 180-4 SHA-256 回退，避免 `crypto.subtle` 缺失导致原件图片加载失败                                           |
| `84d78647d` | `P1-02`/`03`/`05` | 绑定设备丢失恢复源与点云提交修订，防止切帧恢复混用旧帧点云及回退画布投影旧数组；保留 `CameraProjectionView` 在 `pointerup -> click` 命中表                   |
| `0463cfb9e` | `P1-01`/`06`–`10` | 纹理上传校验 `baseTexSourceRef` + `baseImageKey`；修复直连解码 A→B→A 驻留失效、Mask QC 当前帧确认、金字塔瓦片重绘保留、Worker 启动失败回退与同域租约排他退休 |

修复后复测：24 个受影响单测套件 255/255 通过、`typecheck` / `lint` / `build` 通过、RTX 3090 `gpu:visual-oracle` 6/6 与黄金帧逐位一致、`gpu:unified-bench --smoke` 10/10 正确性门禁全过。

### 5. 授权隔离环境全栈验证（真实 `/annotate` 工作台）

在 worktree 独立 `e2e` 隔离实例（`552bc3120d91bc3e:e2e`，一次性 PostgreSQL `55432` + 专属 Redis + 10 个独立 MinIO 桶 + 预构建 `pnpm --filter web build --mode e2e` 静态预览）上执行全栈验收：

#### 全栈 Playwright E2E

- **点云 WebGPU E2E**（`PLAYWRIGHT_POINTCLOUD_WEBGPU=1`、`PLAYWRIGHT_CHROMIUM_CHANNEL=chrome`、`CI=1 PLAYWRIGHT_WEB_PREVIEW=1`）：
  - `e2e/tests/workbench-pointcloud-edit.spec.ts`（15/15 通过，含 WebGPU 实验后端校验、`Browser.crashGpuProcess` 设备丢失降级 WebGL2 恢复，及同步更新测试夹具 `original_identity` 以满足 U4a 完整原件摘要/大小校验）
  - `e2e/tests/workbench-pointcloud-playback.spec.ts`（6/6 通过）
  - 合计：**21/21 通过**
- **视频 WebCodecs 精准帧与原件播放 E2E**（`PLAYWRIGHT_REQUIRE_WEBCODECS=1`、`PLAYWRIGHT_CHROMIUM_CHANNEL=chrome`、`CI=1 PLAYWRIGHT_WEB_PREVIEW=1`）：
  - `e2e/tests/video-original-playback.spec.ts`（6/6 通过，验证普通播放保持原生 `<video>` 平面 + Konva 叠加层、Cookie 租约与失效恢复）
  - `e2e/tests/video-webcodecs-precise-frame.spec.ts`（9/9 通过，验证 baseline key/P、main B-frame 重排、GOP 边界、VFR 时间戳、pending chunk 自动恢复及异常配置降级）
  - 合计：**15/15 通过**（精准帧路径通过不代表 Linux Chrome 硬件视频解码通过；主机 `hardwareVideoDecodeAdvertised` 仍为 `false`）

#### `gpu:unified-bench --workbench` 真实工作台观测

环境：Chrome `159.0.8154.58`、NVIDIA GeForce RTX 3090（Vulkan `1.4.329`，driver `595.99.2.0`）、视口 `1280×800` DPR `1`：

| 模态 / 模式                   | 测试输入与轮次                      | 实测后端（前→后）  | 硬件 WebGPU   | `measurementValid` | 关键观测指标                                                                                                  |
| ----------------------------- | ----------------------------------- | ------------------ | ------------- | ------------------ | ------------------------------------------------------------------------------------------------------------- |
| `image`（`--workbench`）      | 5K `5120×2880`，3 轮 × 24 次滚轮    | `webgpu -> webgpu` | `true`        | `true`（0 错误）   | `vectorBackend: "active"`、`konvaNodes: 4`；3 轮 rAF `p50=16.70 ms`、`p95=16.70–16.80 ms`、`max=16.80 ms`     |
| `video`（`--workbench`）      | 180 帧 H.264 WebCodecs，3 轮×6 跳   | `webgpu -> webgpu` | `true`        | `true`（0 错误）   | `videoFramesOpen: 0`；首轮冷解码含 `761.8 ms`，热态第 2/3 轮输入至绘出 `p50=45.2–45.6 ms`、`p95=48.9–60.1 ms` |
| `pointcloud`（`--workbench`） | nuScenes-mini 34,752 点，3 轮×24 轮 | `webgpu -> webgpu` | `true`        | `true`（0 错误）   | `mainPassCount: 5 -> 77`；3 轮 rAF `p50=16.70 ms`、`p95=16.70–16.80 ms`、`max=16.80 ms`                       |
| `video`（`--playback`）       | 浏览器默认参数，2 轮播放+恢复       | `native` + `konva` | `false`（注） | `true`（0 错误）   | 0 掉帧、0 等待/卡顿、0 长任务；`pauseReady p50=133.9 ms / p95=175.6 ms`；rAF `p50=16.6 ms / p95=17.1–17.4 ms` |

注：`--playback` 模式按脚本约定以 `browserDefaults: true` 启动，Linux Chrome 默认未启用硬件 Vulkan WebGPU（`webGpuStatus: "unavailable_software"`），且无增强普通播放按设计保持在原生 `<video>` 平面。

#### 隔离环境回收回执

- 已按环境保留规范核对标签并彻底回收全部一次性隔离资源：停止并移除容器 `yoao-wt-552bc3120d91bc3e-e2e-redis`、`yoao-wt-c4c7fb8d11eaf9a3-e2e-pg`、`aap-e07-673e4541b1923788eea6a45f65a34730-3` 及网络 `aap-e07-673e4541b1923788eea6a45f65a34730-2`，校验标签后删除全部 10 个 `yoao-wt-552bc3120d91bc3e-e2e-*` MinIO 桶，并清理 `.worktree/e2e`、`apps/web/test-results/`、`apps/web/playwright-report/`、`apps/web/e2e-results.json` 与临时鉴权文件；回收后复查进程、容器与网络均为 0 残留。

### 6. 剩余范围与外部边界

- 外部文档仓库 `YOAO-Labs/YOAO-Docs` 已在本地分支 `docs/webgpu-unified-rendering` 完成更新并提交（`a4bd82f`），新增概念与排障专题并同步更新 14 处现有指南/导航，通过 `pnpm --ignore-workspace check:all`（11/11）、7/7 单测与 `vitepress build` 零死链检查，待随主干合入同步推送。
- `U2c`（活动编辑层替代实验）、`U4b`（Electron 桌面壳与 `yoao-asset://` 主进程协议）与 `U5`（端侧 SAM 独立立项）按计划边界暂未实施。
