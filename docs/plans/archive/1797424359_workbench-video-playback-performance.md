# 工作台视频、图片和点云性能优化计划

> 三类媒体均已实现优化。已在开发机（RTX 3090）与客户端 `172.26.1.17`（RTX 4060 Laptop + Intel 核显、60 Hz 外屏与 165 Hz 内屏、独立 Chrome 159）完成复测，未复现整窗卡死，10 项正确性门禁全过。在 RTX 4060 + 165 Hz 下，4K 图片增强（0.1 / 4.5 ms）、3D 点云（八叉树 166.8 ms、框拟合 2.7 ms）与 2.5 万密集标注平移（rAF 6.1 / 6.1 ms 满帧 165 Hz、围栏 3.8 / 5.3 ms）均通过基准门禁；冷/热拾取中位数已降至 0.2 ms，但 p95 仍为 2.3 ms（RTX 3090 P8 下为 3.0–3.1 ms，P2 下为 0.4–0.5 ms）；1080p 与 4K 增强视频已直连外部纹理（RTX 4060 4K p50 12.4 ms，165 Hz 实机播放 0 丢帧、显存 4.04 MiB），受 Linux 未启用硬件视频解码（CPU I420 上传）与显卡动态降频限制，p95 尚未进入 8 / 16 ms 门槛。后续高收益优化补齐了 WebGL2 回退直连源纹理（零 Y 轴翻转、不可变图仅上传一次、`<video>` 走 `texImage2D` 零预乘快路径）、`VideoGpuUnderlay` 暂停恢复零闪烁与持久化 rAF 合并、`MediaGpuUnderlay` 浅相等防 2.5 万标注误重打包与零 React 往返补画，以及视频 30 Hz 帧视图/掩码/分类索引缓存。硬件与现场验收边界见[验证记录](../evidence/1797424359_workbench-video-playback-performance/playback-run-ledger.md)。

## 当前判断

用户先前在转发的 3000 端口上点击播放，曾遇到整个浏览器失去响应。关闭统一渲染后有所缓解。用户后来再次通过转发访问，**似乎已不再卡死**，并回忆此前直接访问局域网的 3000 端口时**似乎一直流畅**。两次体验缺少同条件采样，问题按间歇性故障跟踪，暂不判定为已修复或转发带宽不足。

[现场记录与证据边界](../evidence/1797424359_workbench-video-playback-performance/playback-run-ledger.md)区分了三种现象。日常浏览器卡顿时，Chrome 的 GPU 进程大量占用 CPU。独立会话中，带轨迹的工作台主线程持续繁忙。后来强制使用独显启动时出现的 X11 初始化失败是单独的环境问题。三者分别验证。

**目标**是让普通播放保持流畅、可随时暂停，浏览器缺少合适的图形加速时仍能查看和编辑视频。保留精确帧、轨迹与掩码的正确性。沿用 [ADR-0214](../../adr/archive/0214-experimental-unified-webgpu-engine.md) 的分层渲染与资源管理。范围限定到 Web 工作台和现有测试工具，不改系统显卡、浏览器启动参数、端口转发、存储服务或用户偏好。

## 首先验证访问方式的影响

转发后的 `http://localhost:3000`、`http://127.0.0.1:3000` 与 `http://<局域网地址>:3000` 是不同来源。回环地址和普通局域网 HTTP 地址的[安全上下文](https://developer.mozilla.org/en-US/docs/Web/Security/Defenses/Secure_Contexts)可能不同，影响 [WebGPU](https://developer.mozilla.org/en-US/docs/Web/API/Navigator/gpu) 和 [WebCodecs](https://developer.mozilla.org/en-US/docs/Web/API/VideoDecoder) 的可用性。统一渲染和画面增强还可能在各来源保存了不同的值。以页面实测为准。

| 对照         | 做法                                                                                                                                         | 判断依据                                                                                                                |
| ------------ | -------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------- |
| 转发与直连   | 在同一隔离浏览器、同一屏幕、同一构建和同一任务上交替访问两条路径。先记录各来源的有效设置，再用相同的 `unifiedGpu=0`、`unifiedGpu=1` 分别配对 | 记录 `isSecureContext`、`navigator.gpu`、`VideoDecoder`、实际适配器、解码器及可见底图。仅在后端和设置一致时比较传输差异 |
| 冷启动与重开 | 每条路径分别测首次打开、重开和重复播放。记录首帧时间、媒体请求状态、Range 响应、缓存命中、剩余缓冲、`waiting` 和 `stalled`                   | 仅在同后端的转发链路反复出现缓冲耗尽、请求延迟或失败时，另开传输调查。重开顺畅本身不能证明缓存是原因                    |
| 标注量与码率 | 以同一 4K 30 fps 视频的隔离副本对照 0 和 40 条轨迹，保持画面和编码不变。另以相同轨迹量对照 25 和 120 Mbps                                    | 分开报告视频丢帧、主线程长任务、输入响应和底图提交次数。现有两条素材同时改变了码率和轨迹量，不能单独定位原因            |

先固定 60 Hz、相同视口和设备像素比，再抽测 165 Hz。开发构建和生产构建分别记录。每组先短时试播，出现无响应就停止该组，保留最后可用采样。后续验证使用隔离会话和可丢弃的数据副本，无需用户在办公浏览器里反复复现。

**优先核实的假设**是重开后或局域网直连时，工作台可能跳过了高开销的统一渲染路径。若同一来源切换后端即可稳定改变表现，优先调查渲染。若两条路径均未复现，保留未复现结论，仅推进有独立对照支持的优化，不以一次流畅播放关闭问题。

## 分阶段实施

以下短路径相对 `apps/web/src/pages/Workbench/`。先完成第 1 项，随后可独立验证第 2 和第 4 项。第 3 项在明确底图选择后实施。

### 1. P0　记录实际播放路径

- 复用 [运行时](../../../apps/web/src/pages/Workbench/engine-gpu/runtime.ts) 的会话、适配器信息和已有诊断属性。记录请求的模式、实际可见底图、矢量与掩码路径、回退原因和设备丢失。硬件渲染、硬件解码与浏览器开关单独报告。缺少证据时标为未知。
- 扩展[工作台基准](../../../apps/web/scripts/benchmark-unified-webgpu-workbench.mjs)的视频部分，保留已有寻帧测试，增加真实点击播放、暂停、继续和重开。读取应用当前适配器信息，避免用额外请求的适配器代替正在工作的设备。原生视频没有 GPU 画布时也要能够测量。
- 只在诊断或测试期间汇总采样，不逐帧写 React 状态。结果不含登录凭据、媒体签名地址或标注内容。
- **验收**　可从一份记录还原访问方式、开关、实际后端、播放区间和异常时间。中断、页面隐藏或后端切换分段标记，不将缺失数据计为零或硬件通过。

### 2. P0　避免软件渲染拖住普通播放

- 在 [VideoKonvaStage](../../../apps/web/src/pages/Workbench/stage/VideoKonvaStage.tsx) 与 [VideoGpuUnderlay](../../../apps/web/src/pages/Workbench/engine-gpu/VideoGpuUnderlay.tsx) 选择视频播放路径，保留现有设备丢失、冷却与释放机制。共享运行时只提供能力信息，不全局禁用图片或点云的 WebGPU。
- 普通播放复用原生 `<video>` 和 CSS 滤镜。硬件 WebGPU 只在透明画布上绘制轨迹和掩码。诊断中分别记录原生底图和 WebGPU 叠加层。将实际会话的 `isFallbackAdapter` 与已知软件渲染器标识（如 SwiftShader）纳入选择。确认是软件适配器、设备不可用或提交失败时，由 Konva 接管标注。仅凭厂商名、URL 或适配器信息缺失不能判定软件渲染。
- 依据 [needsPixelEnhancementPass](../../../apps/web/src/pages/Workbench/stage/shared/mediaImageEnhancer.ts) 单独处理 CLAHE 与非默认 Gamma。先验证可用的增强后端，增强不可用时明确提示并保留原设置。仅关闭统一渲染仍可能使用 WebGL2。禁止悄悄丢失滤镜、掩码或矢量标注。
- **验收**　覆盖硬件 WebGPU、已知软件适配器、适配器未知、仅 WebGL2、无可用 GPU、播放中设备丢失。验证底图只有一层可见，无黑屏或重复提交失败，暂停后仍能精确寻帧和选中标注。

### 3. P1　按需绘制和上传视频帧

- 复用 [useFrameClock](../../../apps/web/src/pages/Workbench/stage/useFrameClock.ts) 的视频帧回调和媒体身份。替换播放期间每次屏幕刷新都更换帧标识的做法，避免 [WebGL2 回退](../../../apps/web/src/pages/Workbench/engine-gpu/webgl2ClaheFallback.ts) 对同一画面重复 `drawImage` 和 `texImage2D`。无视频帧回调的浏览器保留兼容路径。
- 区分新视频帧与缩放、平移、尺寸、滤镜、叠加层变化。合并同次更新，保留必要重绘。暂停、寻帧、换任务、卸载和设备恢复时取消旧回调，释放已退役的帧，拒绝旧任务迟到的结果。
- 视频帧与输出物理像素一一对应、无平移且没有瓦片时，[增强渲染器](../../../apps/web/src/pages/Workbench/engine-gpu/clahePipeline.ts)在非保留路径下直接以 `texture_external` 执行 32×32 分组 CLAHE 直方图、CDF 与输出呈现，零额外底图或视口显存分配；播放态缩放/平移视口时直接合成到视口纹理，暂停帧仍保留底图纹理并继续校验媒体身份、帧标识和尺寸。
- **验收**　固定视口与增强参数时，同一呈现帧至多一次底图上传，原生直出为零次应用层底图上传。高刷屏上次数不跟随刷新率翻倍。暂停缩放、拖动时间轴、逐帧和任务切换后，实际像素、帧号与标注几何一致。

### 4. P1　降低轨迹列表和工作台重绘开销

- 从 [VideoTrackPanel](../../../apps/web/src/pages/Workbench/stage/VideoTrackPanel.tsx)、`stage/VideoTrackSidebar.tsx` 和 `state/shell/buildWorkbenchLayoutProps.tsx` 追踪订阅。按实际面板可见性处理收起、后台标签及浮动窗口，保留选中、筛选、滚动和编辑状态。
- 不可见列表停止逐帧计算。可见列表复用轨迹编号、关键帧索引和静态行内容，仅刷新有变化的动态信息。通过 React 性能分析确认重绘范围，再决定是否需要虚拟列表。画布和编辑命令继续读取准确的当前帧。
- **验收**　隐藏列表的逐帧行计算为零，重新展开立即显示当前帧。核对当前帧筛选、轨迹内插、显隐、锁定、撤销和切题。以同素材同轨迹的前后对照验证主线程开销下降。

### 5. 图片底图复用与设备恢复

- [图片底图](../../../apps/web/src/pages/Workbench/engine-gpu/MediaGpuUnderlay.tsx)遇到已知软件 WebGPU 适配器时，使用 WebGL2 和 Konva。把标注更新与底图更新分开，保留缩放、平移、瓦片到达和增强参数变化触发的绘制。设备丢失后拒绝旧会话迟到的结果，在共享运行时重新发布可用设备后恢复。
- [叠加绘制](../../../apps/web/src/pages/Workbench/engine-gpu/VectorMaskGpuPass.ts)按原有图层顺序合并交替出现的填充、描边、框和关键点，并与 CLAHE 呈现合并到同一次 swapchain render pass 中执行；同时预分配统一块缓冲、缓存绑定组并在瓦片与图集代次未变化时跳过重复 quad 上传。未提前准备整图时，[拾取器](../../../apps/web/src/pages/Workbench/engine-gpu/gpuPicker.ts)按场景修订在 GPU 构建 64×64 空间网格并用单工作组计算着色器回读 4 字节拾取 ID；已准备视口仍直接读取映射后的整图拾取数据，失效时解除映射。
- [悬停拾取](../../../apps/web/src/pages/Workbench/stage/image/useImageGpuHover.ts)在选择工具可用且视口稳定 100 ms 后尝试提前准备拾取图。页面隐藏或正在拖动时跳过，底图还在绘制时等待本帧完成。鼠标提前到达时复用进行中的读回，点击仍可同步查找几何。切图、移动视口或移出画布时丢弃过期悬停结果。分别记录准备耗时、准备后的首次查询与强制失效后的冷查询。
- [瓦片缓存](../../../apps/web/src/pages/Workbench/engine-gpu/tileAtlas.ts)按可见瓦片数量扩展，保留设备层数限制和每个纹理阵列 192 MiB 上限。超过容量时继续分批绘制。每个图片底图同时只等待一次 GPU 提交完成，期间发生多次平移时只补画最新位置。换图不等待旧图。
- **验收**　在同一视口只改变标注 40 次，WebGL2 底图含首次显示只画一次。随后分别平移、更新瓦片，各补画一次。验证设备丢失与恢复、增强失败提示和实际工作台操作。使用密集标注、掩码和带孔多边形验证拾取，密集平移后检查最终画面边界。

### 6. 点云读取、解码与计算

- [点云缓存](../../../apps/web/src/pages/Workbench/stages/three-d/pointCloudAssetCache.ts)按选中顺序返回分块。每批最多 6 个并发读取，取消或失败后停止派发。GPU 解包与框拟合跳过已知软件适配器，三维显示继续由场景渲染器选择后端。
- [计算会话](../../../apps/web/src/pages/Workbench/stages/three-d/geometry/pointCloudComputeSession.ts)按当前帧、预取、通用计算和上色复用 Worker。深度计算复用同优先级的解码线程，邻帧处理复用通用线程。仅当取消的是最后一项请求且调用方要求中断时终止线程。
- **验收**　覆盖乱序返回、取消、同线程新旧请求、真实点云连续浏览、暂停恢复、三视图切换和 GPU 设备丢失。以 2,000 万点八叉树、30 万点单文件和 500 万点框拟合验证不同负载。

## 合并前验证与回退

1. 每个改动与优化前相同构建方式的基线比较。建议每个关键组合完成 3 轮 30 秒播放，分别报告起播和稳态表现。浏览器应始终能响应操作，画面无持续黑屏。建议在缓冲充足、1 倍速的 30 fps 样本中，将丢帧率控制在 1% 以内。另做至少 20 次独立暂停，点击至画面稳定的耗时 p95 目标为 200 ms 以内，同时报告最差值。这些是待评审目标，先记录基线，样本不足时不宣称达标。
2. 运行 `pnpm --filter web test VideoGpuUnderlay.test.tsx unifiedGpuEngine.test.ts useFrameClock.test.ts`，补充实际修改处的列表可见性和回调竞态用例。按[隔离浏览器测试说明](../../../apps/web/e2e/README.md)运行 `video-original-playback`、`video-timeline-seek` 与 `video-webcodecs-precise-frame`。支持 WebCodecs 的环境另设 `PLAYWRIGHT_REQUIRE_WEBCODECS=1`，实际硬件解码另取证。
3. 在隔离环境用 `UNIFIED_GPU_WORKBENCH_KIND=video` 与授权的 `UNIFIED_GPU_WORKBENCH_URL` 运行 `pnpm --dir apps/web gpu:unified-bench --workbench --playback`。需要已登录会话时通过 `UNIFIED_GPU_WORKBENCH_STORAGE_STATE` 指定隔离会话文件。保留省略 `--playback` 的精确寻帧基准。分别检查测量有效性、硬件证据和降级正确性。若修改共享运行时，追加图片与大点云打开、交互和回退冒烟，点云性能另行采样。
4. 各阶段独立提交并可单独回退。发现错帧、遮挡、标注错位或输入失效，先回退对应改动并保存失败证据。实施后按影响更新用户指南、开发排障文档及 `CHANGELOG.md`。

## 进度

- [x] 汇总现场现象、既有测试和实现入口，区分访问路径、图形初始化与播放开销。
- [x] 为播放基准增加播放、暂停、继续、重开及分段统计。记录实际视频底图、标注层、运行时适配器与媒体播放质量。
- [x] 普通播放走原生视频。已知软件 WebGPU 适配器跳过视频合成。Gamma 和 CLAHE 仍按需请求增强。
- [x] 复用工作台帧时钟，合并更新，并在暂停、切换源或卸载时取消未执行的绘制。
- [x] 后台面板跳过框和掩码列表逐帧解析。复用关键帧索引，参考框只查询所选轨迹。
- [x] 用相同 4K 样本配对直连和转发，记录首次打开、重开、解码路径、丢帧及暂停响应。隔离组件结果与用户现场结果分开报告。
- [x] 图片回退时复用底图，增强不可用时给出明确提示。点云限制并发读取并复用计算线程，验证三视图的实际后端和设备丢失后的回退。
- [x] 增强视频非保留路径直连 `GPUExternalTexture` 执行 32×32 分组 CLAHE 与视口直出；未提前准备的冷拾取改走 GPU 64×64 空间网格单工作组回读；密集标注平移合并 CLAHE 与矢量/掩码到单次 render pass 并缓存视图、绑定组与瓦片 quad 上传。
- [x] 完成第二批高收益优化：WebGL2 回退直连单源纹理（跳过全分辨率 2D 中间画布与 Y 轴翻转、不可变图零重传与 CDF 缓存、动态 `<video>` 锁定 `texImage2D` 零预乘快路径）、`VideoGpuUnderlay` 消除暂停到恢复的 1 帧未增强闪烁并复用在途播放 rAF、`MediaGpuUnderlay` 增加输入浅相等守卫与围栏后直画消除 React 往返，以及 `videoFrameViews` / `VideoKonvaStage` 消除 30 Hz 播放期 O(N²) 查找与重复轨迹编号计算。

## 现场复核范围

日常浏览器曾出现整窗失去响应。当前不在其上自动回放或更改浏览器设置。已在 `172.26.1.17` 独立临时配置下分别验证 60 Hz 外屏、165 Hz 内屏、Intel 默认 Chrome（WebGL2 回退）与 RTX 4060（Vulkan WebGPU）的 4K 播放、Gamma+CLAHE 增强画面与 40 框叠加对齐；后续仍需以原业务项目在日常浏览器中确认真实任务数据与长时播放表现。

## Outcome

- Landed commits: `512e084f3` (PR #254)
- Release milestone: Not yet determined
- ADR: `docs/adr/archive/0214-experimental-unified-webgpu-engine.md`（沿用）；后续双域拓扑与零回读演进见 `docs/adr/0219-dual-domain-webgpu-topology-and-zero-readback-3d.md`
- CHANGELOG: Unreleased entry added (landed in `512e084f3`)
- Official documentation: `YOAO-Labs/YOAO-Docs`（Linux 浏览器 WebGPU / 硬件视频解码限制及回退排障结论待随渲染文档一并同步核对）
- Remaining work:
  - 后续双域 WebGPU 渲染、Worker 呈现与硬件解码前置工作由 [WebGPU 统一渲染深化与 YOAO-P 桌面前置优化计划](../1797818587_webgpu-unified-rendering-and-desktop-readiness.md) 承接；Linux 硬件视频解码限制（`hardwareVideoDecodeAdvertised: false`）与显卡降频边界见 [验证记录](../evidence/1797424359_workbench-video-playback-performance/playback-run-ledger.md)。
  - 在日常 Chrome 配置下以原业务项目确认真实任务数据与长时播放表现。
