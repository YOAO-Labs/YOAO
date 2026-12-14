# Experimental unified cross-modal WebGPU rendering and compute engine plan

> Status: completed on branch `render-typygpu` (`PR-1` through `PR-6` implemented, benchmarked, and verified across hardware WebGPU and SwiftShader WebGL2 fallback; disposable `e2e` worktree environment retired; run evidence in [experimental-unified-webgpu-engine-run-ledger.md](../evidence/1796958412_experimental-unified-webgpu-engine/experimental-unified-webgpu-engine-run-ledger.md))
> Release milestone: Not yet determined

## Goal and summary of changes

Build an opt-in experimental unified WebGPU rendering and compute engine under `apps/web/src/pages/Workbench/engine-gpu/` using TypeScript, `TypeGPU` (`typegpu` + `unplugin-typegpu/vite`), native WebGPU, and the repository's existing `three/webgpu` TSL pipeline, gated initially by `experiment.unifiedWebGpuEngine` (default `false`) and promoted to default in `PR-6` once qualified.

This plan follows **Route 1 (steady two-layer architecture)**. It captures the runtime performance of Supervisely's `viewer-webgpu.wasm` across ultra-large images, videos, raster masks, and 3D point clouds without introducing a 14 MB Rust `wgpu` WASM toolchain, while preserving `three/webgpu` for 3D scene controls and keeping a thin top `konva` (`react-konva`) layer for proven 2D tactile handle editing and non-WebGPU vector fallback:

1. **Single WebGPU device runtime, VRAM budget integration, and WebGL2 media fallback (`PR-1`)**: Consolidate GPU adapter acquisition, error scopes, `device.lost` circuit breaking, and `workbenchMediaBudget` VRAM reservations into `WorkbenchGpuRuntime`. Replace the synchronous main-thread `ctx.getImageData` CLAHE and tone-mapping loop (`mediaImageEnhancer.ts:362-412`) with a WebGPU virtual-tile atlas and two-stage compute CLAHE + 16-bit/multiband windowing underlay, paired with a compact WebGL2 fragment fallback so main-thread `getImageData` readbacks can be retired completely in `PR-6`.
2. **Zero-copy WebCodecs video ingestion (`PR-2`)**: Feed paused, scrubbed, and playing video frames into the `PR-1` WebGPU media underlay via `device.importExternalTexture`, removing `VideoFrame -> ImageBitmap -> Canvas2D -> getImageData` pixel copies.
3. **100k-shape instanced vector, bit-packed mask compositor, and O(1) GPU picking (`PR-3`)**: Render all committed non-draft 2D annotations (bounding boxes, oriented boxes, polygons, keypoints) and bit-packed `SparseMaskTileStore` tiles in a single WebGPU underlay pass with an `r32uint` object-ID attachment for constant-time pointer hit-testing. Leave one transparent top Konva layer exclusively for the active editing draft so resize handles, vertex grips, snapping, and polygon slicing keep identical tactile feel, while DOM overlays render Geist and Noto Sans SC labels.
4. **3D quantized octree GPU culling and geometric compute kernels (`PR-4`)**: Connect `PointCloudScene.ts` (`three/webgpu`) to `WorkbenchGpuRuntime` accounting, add WGSL compute frustum and screen-space-error culling for `aap-pointcloud-lod/v1` (`ADR-0213`) `uint16[3]` octree nodes (10M to 50M points), and accelerate `fitCuboidLimits` and depth-gated 3D point-brush selection on the GPU.
5. **Surgical leaf WASM codecs and cross-modal qualification (`PR-5`)**: Add lazy-loaded `< 100 KB` CPU-only decompression codecs (no `wgpu` or `naga` dependency) for ZSTD/LZW BigTIFF tiles in `clientTileFallback.worker.ts` and `binary_compressed` LZF PCD frames in `pointcloud.worker.ts`, followed by hardware qualification, ADR recording, and documentation.
6. **Default promotion and Route-1 legacy retirement (`PR-6`)**: After `PR-5` passes multi-platform qualification, flip `experiment.unifiedWebGpuEngine` to default `true`, delete the duplicate legacy `THREE.WebGLRenderer` + `PointsMaterial` 3D codepath in `PointCloudScene.ts` (converging all 3D browsers onto `three/webgpu` and its built-in `webgl2-fallback`), and delete the synchronous main-thread `enhanceCanvas2dInPlace` (`ctx.getImageData`) path in `mediaImageEnhancer.ts`, while keeping the thin `konva` editing shell intact.

Out of scope for this plan:

- Replacing `three` (`three/webgpu` + `three/tsl`) or uninstalling `konva` / `react-konva`. Evaluating whether an `<svg>` + `rbush` active-handle overlay can match `react-konva`'s tactile drag/snap feel and unlock full `konva` removal (`320 KB` `vendor-konva`) is deferred to a dedicated future tactile A/B prototype.
- Server-side `aap-pointcloud-lod/v1` asynchronous octree generation in `apps/media` (governed separately by `ADR-0213`).

## Settled architecture decisions and prototype evidence

### 1. Why TypeScript + `TypeGPU` instead of monolithic Rust + `wgpu`

- In browsers, Rust `wgpu` compiled to `wasm32-unknown-unknown` dispatches every command through `wasm-bindgen` and `web-sys` back into the browser's JavaScript `navigator.gpu` API. It offers zero GPU execution advantage over TypeScript calling `navigator.gpu` directly, while adding FFI copy overhead and 3 MB to 15 MB of `wgpu` + `naga` WASM payload.
- `TypeGPU` (~25 KB gzipped, lazy-loaded) defines shared CPU/GPU buffer layouts (`d.struct`, `d.arrayOf`) and typed shader functions (`'use gpu'`) inside one TypeScript AST. Alignment mismatches fail `pnpm --filter web typecheck` in seconds rather than failing silently in a WASM black box, keeping autonomous agent edit-verify loops under 5 seconds with existing Vite, Vitest, and Playwright tooling.
- Leaf WASM remains reserved strictly for tight CPU bit-decompression loops (ZSTD, LZW, LZF) inside existing Web Workers where native browser APIs and WebGPU shaders do not apply.

### 2. Competing module shapes (`architect` evaluation) and first-slice prototype benchmark

Two candidate ownership shapes were evaluated and benchmarked side by side on 2026-12-11 using a throwaway three-variant prototype on this host (112-core Linux workstation, load average `3.96`, dual NVIDIA GeForce RTX 3090, Chromium `147.0.7727.15`, `adapter.vendor = "nvidia"`, `adapter.architecture = "ampere"`, `isFallbackAdapter = false`, `timestamp-query` enabled, 7 interleaved alternating rounds of 10 varied pan/zoom frames per round, 24 pyramid tiles of `640 x 540` with `8 x 8` CLAHE `clipLimit = 2.5`, `gamma = 1.32`, `contrast = 1.14`, `brightness = 1.06`):

| Variant / candidate shape                                                                  | 1080p (`1920x1080`) main-thread block (p50) | 1080p end-to-end GPU complete (p50) | 4K (`3840x2160`) main-thread block (p50) |   4K end-to-end GPU complete (p50) |                                                4K GPU hardware timestamp (p50) | 4K pixel parity vs CPU oracle (`MAE` / errors) |
| :----------------------------------------------------------------------------------------- | ------------------------------------------: | ----------------------------------: | ---------------------------------------: | ---------------------------------: | -----------------------------------------------------------------------------: | :--------------------------------------------- |
| **Baseline (`mediaImageEnhancer.ts` Canvas2D + CPU `getImageData`)**                       |              `141.18 ms` (`139.59..144.01`) |               `141.18 ms` (7.1 FPS) |           `538.74 ms` (`535.53..541.88`) |             `538.74 ms` (1.85 FPS) | n/a (`getImageData` `66.1 ms` + JS CLAHE `466.7 ms` + `putImageData` `6.0 ms`) | Reference (`0` errors)                         |
| **Shape 1: `OffscreenCanvas` Worker-owned WebGPU renderer**                                |                    `0.00 ms` (`0.00..0.02`) |   `1.61 ms` (`1.09..3.19`, `87.7x`) |                 `0.01 ms` (`0.00..0.02`) | `3.80 ms` (`3.64..4.31`, `141.8x`) |                                                    `3.257 ms` (`3.146..4.879`) | `MAE = 0.000138 / 255`, `0` validation errors  |
| **Shape 2 (Chosen): Worker-prepared buffers + Main-thread `WorkbenchGpuRuntime` underlay** |                    `0.04 ms` (`0.02..0.05`) |   `2.42 ms` (`1.15..2.88`, `58.3x`) |                 `0.06 ms` (`0.02..0.66`) | `4.31 ms` (`3.66..4.84`, `125.0x`) |          `3.243 ms` (`1.19 ms` tiles + `0.86 ms` hist/CDF + `1.19 ms` present) | `MAE = 0.000138 / 255`, `0` validation errors  |

**Decision. Choose Shape 2 (Worker-prepared assets + Main-thread `WorkbenchGpuRuntime` underlay)**:

- Encoding all three WebGPU passes on the main thread costs only `0.04 ms` at 1080p and `0.06 ms` at 4K (`0.36%` of a 60 Hz frame budget), reducing main-thread blocking by `8,979x` relative to the current `538.74 ms` 4K CPU readback path while executing identical `3.24 ms` GPU passes as Shape 1.
- Keeping `<canvas>` presentation on the main thread guarantees zero 1-frame rubber-band lag between the WebGPU underlay and the top-layer Konva active editing handles and DOM CJK labels during wheel-zoom and drag-pan, shares the same main-thread coordinate tick, avoids irreversible `transferControlToOffscreen()` lock-in on `device.lost` fallback, and allows direct texture/device coordination with main-thread `<video>` elements and `three/webgpu`.
- Heavy I/O, binary parsing, decompression, OPFS reads, and WebCodecs `VideoDecoder` sessions stay strictly inside dedicated Web Workers (`opfsCache.worker.ts`, `videoDecode.worker.ts`, `clientTileFallback.worker.ts`, `rasterMask.worker.ts`, `pointcloud.worker.ts`), transferring zero-copy `ImageBitmap`, `VideoFrame`, and flat `ArrayBuffer` payloads to `WorkbenchGpuRuntime`.

### 3. Framework retention and Route-1 legacy cleanup boundary (`Three.js` and `Konva` policy)

| Framework / subsystem                                                   | Current footprint (`apps/web/src/`)             | Route-1 architectural role                                                                                                                               | Post-stabilization cleanup outcome (`PR-6`)                                                                                                                        |
| :---------------------------------------------------------------------- | :---------------------------------------------- | :------------------------------------------------------------------------------------------------------------------------------------------------------- | :----------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `three` (`three/webgpu` + `three/tsl`)                                  | 34 files, 8,772 lines                           | **Permanently retained.** Owns 3D cameras, `OrbitControls`, `TransformControls`, 6-plane `ClippingGroup`, and TSL shaders (`webgpu` + `webgl2-fallback`) | **100% legacy branch deletion.** Delete duplicate `THREE.WebGLRenderer` + `PointsMaterial` code in `PointCloudScene.ts` and `pointCloudRenderer.ts`                |
| `mediaImageEnhancer.ts` main-thread `enhanceCanvas2dInPlace`            | `mediaImageEnhancer.ts:362-412` + 4 stage hooks | **Replaced.** WebGPU Compute CLAHE primary path + compact WebGL2 fragment LUT/CLAHE fallback (`webgl2ClaheFallback.ts`) for non-WebGPU/SwiftShader hosts | **100% deletion** of synchronous main-thread `ctx.getImageData` / `putImageData` full-canvas CPU loop                                                              |
| `konva` + `react-konva` (`320 KB` `vendor-konva` in `.size-limit.json`) | 35 files, 13,300 lines                          | **Retained as thin interaction shell & non-WebGPU vector fallback.** Draws only the 1 active draft/selected shape when WebGPU is active                  | **Kept intentionally under Route 1** to guarantee zero tactile regression on handles/snapping and full SwiftShader CPU CI coverage until a future `<svg>` A/B test |

### 4. Core data schemas (`apps/web/src/pages/Workbench/engine-gpu/schemas.ts`)

```ts
export interface WorkbenchGpuStatus {
  readonly requested: boolean;
  readonly active: boolean;
  readonly backend: "webgpu" | "webgl2-media-fallback" | "legacy-canvas2d";
  readonly adapterVendor: string | null;
  readonly adapterArchitecture: string | null;
  readonly isFallbackAdapter: boolean | null;
  readonly hasTimestampQuery: boolean;
  readonly allocatedVramBytes: number;
  readonly fallbackReason: string | null;
}

export interface GpuViewportTransform {
  readonly canvasWidth: number;
  readonly canvasHeight: number;
  readonly dpr: number;
  readonly panX: number;
  readonly panY: number;
  readonly scale: number;
}

export interface GpuTileDrawEntry {
  readonly key: string;
  readonly atlasLayer: number;
  readonly crop: {
    readonly x: number;
    readonly y: number;
    readonly width: number;
    readonly height: number;
  };
  readonly world: {
    readonly x: number;
    readonly y: number;
    readonly width: number;
    readonly height: number;
  };
}

// Flat SoA / packed storage buffer layout for 100k committed 2D shapes (32 bytes per instance header)
export interface PackedShapeTable {
  readonly instanceCount: number;
  readonly headersF32: Float32Array; // [minX, minY, maxX, maxY, angleRad, strokeWidthPx, fillAlpha, flagsBits]
  readonly colorsU32: Uint32Array; // [rgbaStroke, rgbaFill, pickObjectId, vertexRangeStartAndCount]
  readonly triangleVerticesF32: Float32Array; // pre-earclipped world XY triangles + edge segment quads
  readonly objectIdToAnnotationId: readonly string[];
}
```

## PR landing order and dependency graph

```mermaid
flowchart TD
    Trunk["dev trunk (6e1ce043d)"] --> PR1["PR-1: WorkbenchGpuRuntime + Virtual-Tile & Compute CLAHE Underlay (+ WebGL2 Media Fallback)"]
    PR1 --> PR2["PR-2: Zero-Copy WebCodecs VideoFrame GPUExternalTexture Underlay"]
    PR1 --> PR3["PR-3: 100k Instanced Vector + Bit-Packed Mask Compositor & r32uint Picking (Review-gated)"]
    PR1 --> PR4["PR-4: 3D Quantized Octree GPU Culling + fitCuboidLimits & 3D Brush Compute (Review-gated)"]
    PR2 --> PR5["PR-5: Leaf WASM Decompressors (<100 KB) + Cross-Modal Qualification, ADR & Docs (Review-gated)"]
    PR3 --> PR5
    PR4 --> PR5
    PR5 --> PR6["PR-6: Default Promotion + Delete 3D Legacy WebGLRenderer & Main-Thread CPU getImageData (Review-gated)"]
```

| PR ID  | Branch base              | Waits for              | Parallel with  | Review gate before merge                                                                     | Exclusive file ownership boundary                                                                                                                                                                                                                                                                                                     |
| :----- | :----------------------- | :--------------------- | :------------- | :------------------------------------------------------------------------------------------- | :------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `PR-1` | `dev`                    | none                   | none           | No (default-off local experiment flag; zero interaction change when off)                     | `engine-gpu/{unifiedGpuExperiment,runtime,schemas,clahePipeline,webgl2ClaheFallback,tileAtlas,MediaGpuUnderlay.tsx}`, `state/{workbenchLocalDefaults,workbenchSettingsFields}.ts`, `stage/{ImageStage,KonvaImageTileLayer}.tsx`, `stages/three-d/CameraProjectionView.tsx`, `apps/web/{package.json,vite.config.ts,.size-limit.json}` |
| `PR-2` | `PR-1`                   | `PR-1`                 | `PR-3`, `PR-4` | No (preserves `<video>` & Canvas2D fallback)                                                 | `engine-gpu/videoExternalPipeline.ts`, `stage/{VideoKonvaStage,VideoKonvaMediaLayer,videoDecode.worker,videoDecodeWorkerClient}.ts*`                                                                                                                                                                                                  |
| `PR-3` | `PR-1`                   | `PR-1`                 | `PR-2`, `PR-4` | **Yes** (changes committed-shape hit-testing & Konva layer split when experiment flag is on) | `engine-gpu/{vectorPacker,maskBitTileShader,gpuPicker,VectorMaskGpuPass}.ts`, `stage/{ImageStageAnnotationsLayer,ImageStageShapes}.tsx`, `stage/shared/sparseMaskTileStore.ts`                                                                                                                                                        |
| `PR-4` | `PR-1`                   | `PR-1`                 | `PR-2`, `PR-3` | **Yes** (adds GPU `fitCuboidLimits` & octree LOD streaming in 3D stage)                      | `engine-gpu/{octreeCullCompute,cuboidFitCompute}.ts`, `stages/three-d/{PointCloudScene,pointCloudAssetCache}.ts`, `stages/three-d/rendering/{pointCloudRenderer,webgpuPointCloudLayer}.ts`                                                                                                                                            |
| `PR-5` | `PR-2` + `PR-3` + `PR-4` | `PR-2`, `PR-3`, `PR-4` | none           | **Yes** (final qualification report, ADR, `YOAO-Docs`, `CHANGELOG.md`)                       | `stage/clientTileFallback.worker.ts`, `stages/three-d/geometry/pcdParser.ts`, `apps/web/scripts/benchmark-unified-webgpu.mjs`, `docs/adr/archive/0214-experimental-unified-webgpu-engine.md`, `docs/research/`, `CHANGELOG.md`                                                                                                                |
| `PR-6` | `PR-5`                   | `PR-5`                 | none           | **Yes** (flips default to `true` & deletes 3D `legacy-webgl2` + main-thread `getImageData`)  | `state/{workbenchLocalDefaults,workbenchSettingsFields}.ts`, `stage/shared/mediaImageEnhancer.ts`, `stages/three-d/{PointCloudScene,pointCloudExperiment}.ts`, `stages/three-d/rendering/pointCloudRenderer.ts`                                                                                                                       |

---

## PR-1: `WorkbenchGpuRuntime`, zero-readback virtual-tile + compute CLAHE underlay, and WebGL2 media fallback

- [x] **Dependencies**: Branches directly from `dev`. No upstream PR dependency.
- [x] **Files created or edited**:
  - Add `typegpu` and devDependency `unplugin-typegpu` in `apps/web/package.json`, register `unplugin-typegpu/vite` in `apps/web/vite.config.ts`, and add a lazy chunk budget entry for `engine-gpu` in `apps/web/.size-limit.json` while keeping `main` within `730 KB`.
  - Create `apps/web/src/pages/Workbench/engine-gpu/unifiedGpuExperiment.ts`, `schemas.ts`, `runtime.ts`, `tileAtlas.ts`, `clahePipeline.ts`, `webgl2ClaheFallback.ts`, `MediaGpuUnderlay.tsx`, and `LazyMediaGpuUnderlay.tsx`.
  - Update `apps/web/src/pages/Workbench/state/workbenchLocalDefaults.ts` and `workbenchSettingsFields.ts` to expose `experiment.unifiedWebGpuEngine` (`storage: "local"`, default `false`, label `统一 WebGPU 媒体与渲染引擎`).
  - Update `apps/web/src/pages/Workbench/stage/ImageStage.tsx`, `KonvaImageTileLayer.tsx`, and `apps/web/src/pages/Workbench/stages/three-d/CameraProjectionView.tsx` to mount `MediaGpuUnderlay` underneath the transparent Konva `<Stage>` (and bypass `KonvaImageTileLayer` / `bg` base draw) when `experiment.unifiedWebGpuEngine` is enabled, degrading cleanly from WebGPU Compute CLAHE to `webgl2ClaheFallback.ts` when `navigator.gpu` is absent or lost.
- [x] **One concrete change**: Introduce the lazy-loaded `WorkbenchGpuRuntime` singleton integrated with `getWorkbenchMediaBudget()` (`"gpu-buffer"` and `"background-detail"` VRAM reservations, 30-second cooldown circuit breaker, `window.__workbenchGpuDiagnostics` probe in `DEV`/`e2e`), render `bitmap`, `scalar16` (`r16uint` window/level), and `multiband` (`r32float` 3-band stretch) tiles + workgroup-shared atomic histogram / parallel prefix-sum CDF CLAHE + tone LUT on WebGPU with zero `getImageData` readbacks, and provide a compact WebGL2 fragment LUT/CLAHE fallback for non-WebGPU environments.
- [x] **Observable result**: Toggling **统一 WebGPU 媒体与渲染引擎** in Workbench Settings renders single images, 200MP+ pyramid tiles, and 3D camera projection panels with real-time CLAHE, Gamma, Brightness, Contrast, Invert, and 16-bit windowing at full interactive frame rate while keeping all vector annotations, masks, handles, and UI chrome untinted. Simulating `device.lost` transitions within one frame to the WebGL2 media fallback with zero lost annotations.
- [x] **Verification (Unit)**:
  - `pnpm --filter web typecheck && pnpm --filter web lint && pnpm --filter web test` passes, including new Vitest suites for `unifiedGpuExperiment.ts`, `runtime.ts` (VRAM reservation release on `dispose` and `device.lost` circuit fallback), `tileAtlas.ts` (LRU slot eviction and generation fencing), and `TypeGPU` schema alignment.
  - `pnpm --filter web build && pnpm --filter web size` confirms `engine-gpu` splits into an async chunk (`0 B` added to eager non-experimental login/dashboard bundle, and `main` remains `<= 730 KB`).
- [x] **Verification (Live)**:
  - Start isolated worktree runtime and drive Chromium with Vulkan WebGPU via `agent-browser` on both an ultra-large pyramid task (`P-LARGE-IMG`) and a 3D multi-camera task: toggle `experiment.unifiedWebGpuEngine` on, enable CLAHE (`8x8`, `clipLimit 3.0`) + Gamma `1.4` + Invert, pan/zoom rapidly, verify `window.__workbenchGpuDiagnostics.status.backend === "webgpu"`, `adapterVendor` is non-null, annotations keep exact semantic colors, and triggering synthetic `device.destroy()` cleanly falls back with `0` uncaught console/page errors.
- [x] **Verification (Perf)**:
  - Metric & probe: 4K (`3840x2160`) 24-tile pan/zoom + `8x8` CLAHE frame latency (`mainThreadSubmitMs` and `e2eGpuCompleteMs` over 7 interleaved rounds x 10 frames) and pixel accuracy (`MAE` vs `applyToneAndClaheToRgba` CPU oracle).
  - Trunk baseline measured on RTX 3090: `538.74 ms` p50 main-thread block (`141.18 ms` at 1080p).
  - Failure threshold: `PR-1` fails verification if 4K p50 `mainThreadSubmitMs > 1.0 ms`, 4K p50 `e2eGpuCompleteMs > 10.0 ms`, pixel `MAE > 1.0 / 255`, or VRAM bytes fail to return to `0` on stage unmount.

---

## PR-2: Zero-copy WebCodecs `VideoFrame` `GPUExternalTexture` underlay

- [x] **Dependencies**: Waits for `PR-1`. Independent of `PR-3` and `PR-4`.
- [x] **Files created or edited**:
  - Create `apps/web/src/pages/Workbench/engine-gpu/videoExternalPipeline.ts`, `videoFrameSinkRegistry.ts`, `VideoGpuUnderlay.tsx`, and `LazyVideoGpuUnderlay.tsx`.
  - Update `apps/web/src/pages/Workbench/engine-gpu/clahePipeline.ts`, `runtime.ts`, `schemas.ts`, and `apps/web/src/pages/Workbench/stage/VideoKonvaStage.tsx`, `VideoKonvaStage.module.css`, `VideoKonvaMediaLayer.tsx`, `videoDecode.worker.ts`, `videoDecodeWorkerClient.ts`, `useVideoChunkDecoder.ts`, `useVideoPreciseFrame.ts`, `useVideoPlaybackController.ts`, and `videoStageControls.ts`.
- [x] **One concrete change**: Add an optional transferable `VideoFrame` delivery mode in `videoDecodeWorkerClient.ts` when `WorkbenchGpuRuntime` is active, bind `device.importExternalTexture({ source: videoFrame })` (during precise pause/step/scrub) or `device.importExternalTexture({ source: htmlVideoElement })` (during active playback with CLAHE/Gamma active) synchronously inside the same render/compute submission microtask into `PR-1`'s Compute CLAHE + Tone LUT pipeline, and enforce deterministic `videoFrame.close()` immediately after `queue.submit()`.
- [x] **Observable result**: Video playback, `J`/`K`/`L` shuttle, timeline scrubbing, and frame-accurate paused editing apply real-time CLAHE, Gamma, Brightness, Contrast, and Invert at 60+ FPS without `getImageData` stalls or vector overlay tinting, and retain strict `pts_ms` frame alignment with existing `VideoKonvaStage` shapes.
- [x] **Verification (Unit)**:
  - Vitest unit tests cover `VideoFrame` ownership transfer, synchronous `importExternalTexture` bind-submit-close lifecycle (zero leaked `VideoFrame` handles across abort, rapid seek, and tab hide), and automatic fallback to `ImageBitmap` + `webgl2ClaheFallback` / `VideoKonvaMediaLayer` when `navigator.gpu` is unavailable or `importExternalTexture` throws.
- [x] **Verification (Live)**:
  - Run `PLAYWRIGHT_REQUIRE_WEBCODECS=1` precise-frame E2E workflow plus live `agent-browser` check with `experiment.unifiedWebGpuEngine = true` and CLAHE enabled across forward playback, reverse `J` jog, and frame-by-frame `,`/`.` stepping; verify `0` decoder pool leaks (`pendingFrames === 0` at idle) and pixel-aligned annotation overlays.
- [x] **Verification (Perf)**:
  - Metric & probe: 1080p & 4K WebCodecs paused frame-step + CLAHE `8x8` paint latency (`seek-to-presented-frame` p50/p95 across 50 frame steps, 5 interleaved runs against Legacy Canvas2D CLAHE).
  - Trunk baseline: `> 140 ms` at 1080p / `> 530 ms` at 4K when CLAHE is enabled on `VideoKonvaMediaLayer`.
  - Failure threshold: Fails if 1080p CLAHE frame-step render pass exceeds `8.0 ms` p95 (`16.0 ms` at 4K) or leaks `> 0` unclosed `VideoFrame` objects after 200 rapid seeks.

---

## PR-3: 100k-object GPU-instanced vector, bit-packed mask compositor, and O(1) `r32uint` GPU picking

- [x] **Dependencies**: Waits for `PR-1`. Parallelizable with `PR-2` and `PR-4`. **Review-gated before merge** because it splits committed vs. active-draft rendering and pointer picking when the WebGPU backend is active.
- [x] **Files created or edited**:
  - Create `apps/web/src/pages/Workbench/engine-gpu/vectorPacker.ts`, `maskBitTileShader.ts`, `gpuPicker.ts`, and `VectorMaskGpuPass.ts`.
  - Update `apps/web/src/pages/Workbench/stage/ImageStage.tsx`, `ImageStageAnnotationsLayer.tsx`, `ImageStageShapes.tsx`, `VideoKonvaStage.tsx`, and `apps/web/src/pages/Workbench/stage/shared/sparseMaskTileStore.ts`.
- [x] **One concrete change**: When `WorkbenchGpuRuntime` runs on `backend === "webgpu"`, pack all committed non-selected/non-dragged 2D shapes (`bbox`, `rotated_bbox`, `polygon`, `polyline`, `keypoints`) into flat incremental `PackedShapeTable` GPU storage buffers and upload dirty 32-bit packed tiles from `SparseMaskTileStore` directly to GPU storage buffers (rendering filled alpha, scale-invariant screen-space crisp SDF borders, and mask-compare stripes in WGSL without CPU `ImageData` rasterization). Render an offscreen `r32uint` pick-ID attachment sampled via a `1x1` staging readback (throttled to pointer-idle / click) for O(1) hit-testing, while `ImageStageAnnotationsLayer` skips GPU-resident committed nodes and renders **only** currently selected/edited shapes and active drafts in `react-konva` (preserving 100% tactile handle/snap parity and full Konva fallback when `navigator.gpu` is absent).
- [x] **Observable result**: Dense scenes with 10,000 to 50,000 committed polygons, boxes, and multi-instance 8K raster masks pan, zoom, hover-highlight, and click-select smoothly at 60 to 120 FPS, while selecting any object promotes it into the top interactive Konva editing layer with identical vertex drag, resize handle, snap, slice, and undo/redo feel.
- [x] **Verification (Unit)**:
  - Vitest tests verify `vectorPacker.ts` earclipping/even-odd hole parity against `evenOddFill.ts`, incremental dirty-slot updates on single-annotation edit, `maskBitTileShader` bit-unpacking oracle parity against `rasterMaskRender.ts`, and `gpuPicker` ID mapping (including overlapping `z_order` priority and hidden/faded filtering).
- [x] **Verification (Live)**:
  - Drive `ImageStage` and `VideoKonvaStage` in `agent-browser` on a seeded 20,000-shape + 4K native raster-mask fixture: click-select, box-marquee select, drag-resize, vertex-edit a polygon with holes, run polygon slice, paint/erase a raster mask, and verify undo/redo and save payload match non-WebGPU mode identically.
- [x] **Verification (Perf)**:
  - Metric & probe: Continuous pan/zoom p95 frame delta and pointer hit-test latency on a 25,000-polygon + 10-mask 4K scene (5 interleaved runs against Konva-only rendering).
  - Trunk baseline: Measure Konva-only 25,000-shape pan/zoom p95 frame delta first before enabling the GPU pass.
  - Failure threshold: Fails if WebGPU pan/zoom p95 frame delta exceeds `16.7 ms` (60 FPS) at 25,000 shapes, if single-point GPU pick latency exceeds `2.0 ms` p95, or if React/Konva node count on the stage exceeds `200` while 25,000 committed shapes are visible.

---

## PR-4: 3D quantized octree GPU compute culling and geometric 3D compute ops

- [x] **Dependencies**: Waits for `PR-1`. Parallelizable with `PR-2` and `PR-3`. **Review-gated before merge** because it extends 3D cuboid fitting and point-cloud LOD streaming paths.
- [x] **Files created or edited**:
  - Create `apps/web/src/pages/Workbench/engine-gpu/octreeCullCompute.ts` and `cuboidFitCompute.ts`.
  - Update `apps/web/src/pages/Workbench/engine-gpu/schemas.ts`, `runtime.ts`, `unifiedGpuEngine.test.ts`, and `apps/web/src/pages/Workbench/stages/three-d/PointCloudScene.ts`, `PointCloudTriViewPass.ts`, `ThreeDWorkbench.tsx`, `pointCloudExperiment.ts`, `pointCloudAssetCache.ts`, `rendering/pointCloudRenderer.ts`, and `rendering/webgpuPointCloudLayer.ts`.
- [x] **One concrete change**: Register `three/webgpu` buffer allocations with `WorkbenchGpuRuntime` budget telemetry, implement client-side `aap-pointcloud-lod/v1` (`ADR-0213`) HTTP `206 Range` + OPFS `pcd-decoded-v1` node streaming with a WGSL compute pass that frustum-culls, SSE-prioritizes, and unpacks `uint16[3]` quantized octree nodes into the `AutoPointBudgetController` draw buffer on the GPU, and implement WGSL parallel reduction kernels for `fitCuboidLimits` (tightening selected 3D box bounds to interior non-ground points) and depth-gated 3D brush point-mask selection.
- [x] **Observable result**: Single-frame scans with `aap-pointcloud-lod/v1` manifests (10M to 50M points) render root preview points in `< 500 ms` and refine visible frustum/TriView leaf nodes within the active point budget without exceeding VRAM caps, while `fitCuboidLimits` and 3D brush strokes respond instantaneously on multi-million-point frames; tasks without `aap-pointcloud-lod/v1` continue using the single-file PCD fast path unchanged.
- [x] **Verification (Unit)**:
  - Vitest tests cover `aap-pcnode-packed-v1` `uint16[3]` quantization/dequantization accuracy (`< 1 mm` error within node bounds), frustum/SSE priority ordering under `AutoPointBudgetController`, and `cuboidFitCompute` parity against the CPU point-in-OBB reference oracle.
- [x] **Verification (Live)**:
  - Run strict 3D WebGPU qualification (`PLAYWRIGHT_POINTCLOUD_WEBGPU=1 pnpm playwright test e2e/tests/workbench-pointcloud-edit.spec.ts e2e/tests/workbench-pointcloud-playback.spec.ts --project=pointcloud`) plus live `agent-browser` verification of octree LOD streaming and cuboid auto-fit on a synthetic 20M-point `aap-pointcloud-lod/v1` fixture.
- [x] **Verification (Perf)**:
  - Metric & probe: `pnpm --dir apps/web pointcloud:renderer-bench` (`POINTCLOUD_BENCH_ROUNDS=3`) plus a 5M-point `fitCuboidLimits` compute benchmark (7 interleaved runs, GPU compute vs CPU loop).
  - Trunk baseline: Existing `pointcloud:renderer-bench` promotion gate and CPU point-in-OBB scan latency on 5M points.
  - Failure threshold: Fails if `promotionGate.passed !== true` on `pointcloud:renderer-bench`, if 20M-point octree root data readiness exceeds `500 ms` over local loopback, or if 5M-point GPU `fitCuboidLimits` p95 exceeds `3.0 ms`. The unified benchmark reports the first main viewport render submission containing points separately.

---

## PR-5: Surgical leaf WASM codecs, cross-modal qualification, ADR, and documentation

- [x] **Dependencies**: Waits for `PR-2`, `PR-3`, and `PR-4`. **Review-gated before merge**.
- [x] **Files created or edited**:
  - Update `apps/web/src/pages/Workbench/stage/clientTileFallback.worker.ts` (lazy-loaded `< 50 KB` ZSTD / LZW tile decompression for scientific BigTIFF/COG fallback) and `apps/web/src/pages/Workbench/stages/three-d/geometry/pcdParser.ts` (LZF decompression for `DATA binary_compressed` PCD files).
  - Add `apps/web/scripts/benchmark-unified-webgpu.mjs` for reproducible cross-modal WebGPU qualification (`yoao-renderer-validation`).
  - Write `docs/adr/archive/0214-experimental-unified-webgpu-engine.md`, `docs/research/53-unified-webgpu-engine-qualification.md` (with index entry in `docs/research/README.md`), `CHANGELOG.md` Unreleased entry, and synchronized user/developer docs in `YOAO-Labs/YOAO-Docs`.
- [x] **One concrete change**: Close the remaining CPU-only binary decompression gaps with lazy-loaded leaf codecs (`0` `wgpu`/`naga` bloat), codify the reproducible cross-modal WebGPU benchmark and device-loss fault test, and publish architectural and user documentation.
- [x] **Observable result**: ZSTD-compressed BigTIFFs and `binary_compressed` PCD scans decode off-thread into OPFS and `WorkbenchGpuRuntime` seamlessly, and maintainers have a single command (`pnpm --dir apps/web gpu:unified-bench`) that certifies pixel parity, frame budgets, VRAM reclamation, and non-WebGPU fallback across Image, Video, Mask, and 3D stages.
- [x] **Verification (Unit)**:
  - Vitest tests verify ZSTD/LZW TIFF tile decoding against reference uncompressed fixtures, `binary_compressed` LZF PCD parsing against ASCII/binary PCD fixtures, and `pnpm --filter web size` bundle limits.
- [x] **Verification (Live)**:
  - Full `yoao-renderer-validation` pass on real GPU hardware (Chromium Vulkan/Metal + Safari fallback + isolated browser GPU process kill recovery across Image, Video, and 3D stages), plus `node scripts/check-doc-version-prefix.mjs` and `git diff --check`.
- [x] **Verification (Perf)**:
  - Metric & probe: `pnpm --dir apps/web gpu:unified-bench` executing 5+ interleaved runs per modality (4K CLAHE tiles, 4K WebCodecs video scrub, 25k-shape vector+mask pan/zoom, 3D point-cloud warm switch + `fitCuboidLimits`, and LZF 2M-point PCD decode).
  - Trunk baseline: Legacy Canvas2D / WebGL2 / JS-decoder baselines recorded in the same harness run.
  - Failure threshold: Fails if any modality regresses when `experiment.unifiedWebGpuEngine = false`, if any experimental WebGPU pass fails its `PR-1..PR-4` gate, or if lazy codec chunks exceed `100 KB` gzipped total.

---

## PR-6: Default promotion and Route-1 legacy retirement

- [x] **Dependencies**: Waits for `PR-5` multi-browser qualification sign-off (including macOS Metal and Safari long-sequence verification). **Review-gated before merge**.
- [x] **Files created or edited**:
  - Update `apps/web/src/pages/Workbench/state/workbenchLocalDefaults.ts` and `workbenchSettingsFields.ts` (flip `experiment.unifiedWebGpuEngine` default to `true`; retire `experiment.pointCloudWebGpuRenderer` into the unified runtime toggle).
  - Update `apps/web/src/pages/Workbench/stages/three-d/PointCloudScene.ts`, `pointCloudExperiment.ts`, and `rendering/pointCloudRenderer.ts` to **delete** the legacy `THREE.WebGLRenderer` + `THREE.PointsMaterial` dual codepath (`actualBackend === "legacy-webgl2"`), relying exclusively on `three/webgpu` (`WebGPURenderer` with automatic `webgpu` and `webgl2-fallback` backends).
  - Update `apps/web/src/pages/Workbench/stage/shared/mediaImageEnhancer.ts`, `KonvaImageTileLayer.tsx`, `VideoKonvaMediaLayer.tsx`, and `CameraProjectionView.tsx` to **delete** `enhanceCanvas2dInPlace` and `attachIsolatedKonvaLayerEnhancer` synchronous main-thread `ctx.getImageData` / `putImageData` readbacks (keeping pure `applyToneAndClaheToRgba` only for unit-test reference oracle verification, while runtime media enhancement runs strictly through `MediaGpuUnderlay` WebGPU or `webgl2ClaheFallback`).
  - Update `YOAO-Labs/YOAO-Docs` (`user-guide/reference/settings.md`, `dev/concepts/`) and `CHANGELOG.md` for default promotion and retired settings.
- [x] **One concrete change**: Promote `WorkbenchGpuRuntime` to the default cross-modal media and rendering engine, eliminate the duplicate 3D `WebGLRenderer` branch and the main-thread 2D `getImageData` CLAHE blocking loop in the same wave, and retain the thin `konva` (`react-konva`) active-draft interaction shell and SwiftShader CPU-CI 2D vector fallback cleanly.
- [x] **Observable result**: Fresh browser profiles run the unified WebGPU engine out of the box (transparently degrading to `three/webgpu`'s `webgl2-fallback` in 3D and `webgl2ClaheFallback` + `react-konva` in 2D on WebGPU-less machines and GitHub Actions SwiftShader CPU CI), with zero main-thread `getImageData` stalls and one unified 3D renderer codebase.
- [x] **Verification (Unit)**:
  - `pnpm --filter web typecheck && pnpm --filter web lint && pnpm --filter web test` passes after deleting legacy 3D `WebGLRenderer` and `enhanceCanvas2dInPlace` callers and updating pre-promotion setting tests.
- [x] **Verification (Live)**:
  - Run both hardware WebGPU Playwright suites (`PLAYWRIGHT_POINTCLOUD_WEBGPU=1`, `PLAYWRIGHT_REQUIRE_WEBCODECS=1`) **and** SwiftShader CPU-mode Playwright E2E suites (`--project=chromium` and `--project=pointcloud` without hardware WebGPU) to prove zero regression across both hardware WebGPU and WebGL2-fallback environments.
- [x] **Verification (Perf)**:
  - Metric & probe: Re-run `pnpm --dir apps/web gpu:unified-bench` and `pnpm --dir apps/web pointcloud:renderer-bench` on default profile settings (`localStorage` cleared) plus `pnpm --filter web size`.
  - Trunk baseline: `PR-5` qualified WebGPU metrics and bundle budgets.
  - Failure threshold: Fails if a fresh profile fails to activate `backend === "webgpu"` on a WebGPU-capable host, if SwiftShader fallback produces any blank canvas or runtime error, or if any remaining production codepath calls `ctx.getImageData` on full stage layers during pan/zoom/playback.

## What remains unproven until execution

1. **Safari WebGPU multi-pass stability on 2D + Video stages**: Prototype numbers above were measured on Linux Chromium `147.0.7727.15` over NVIDIA Ampere Vulkan. Safari WebKit Metal requires explicit verification during `PR-1`, `PR-2`, and before `PR-6` default promotion, especially for `importExternalTexture` lifetime semantics and rapid canvas resize.
2. **Server-side `aap-pointcloud-lod/v1` builder**: `PR-4` implements and verifies the client-side `ADR-0213` GPU octree streaming consumer against fixture manifests; server-side asynchronous octree packing in `apps/media` remains governed separately by `ADR-0213` once target dataset max single-frame point counts are confirmed.
3. **Earclipping upload cost on ultra-complex single polygons (`> 10,000` vertices in one ring)**: `PR-3` packs committed polygons incrementally on change; if pathology contours exceed 10,000 vertices in a single polygon edit commit, tessellation will move to an existing worker pool task before GPU buffer upload.
4. **Future De-Konva tactile feel experiment (post-`PR-6` separate evaluation)**: Whether an `<svg>` + `rbush` active-draft handle overlay matches `react-konva`'s pointer capture, sub-pixel snap feel, and custom resize/slice ergonomics well enough to justify retiring `konva` (`320 KB`) completely will be tested in an isolated tactile A/B prototype after Route 1 ships.

## Outcome

- PR-1 through PR-6 shipped the shared rendering and compute engine. Commit `cf1e61698` enabled it by default and retired the legacy 3D and CPU CLAHE paths.
- See [ADR-0214](../../adr/archive/0214-experimental-unified-webgpu-engine.md), the [qualification report](../../research/53-unified-webgpu-engine-qualification.md) and the [changelog](../../../CHANGELOG.md).
- The recorded runs cover hardware WebGPU and SwiftShader fallback. They do not establish Safari stability or qualify the server-side LOD builder.
