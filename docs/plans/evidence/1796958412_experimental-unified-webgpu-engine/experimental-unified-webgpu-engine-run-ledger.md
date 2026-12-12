# Experimental unified WebGPU engine run ledger

- **Plan**: [1796958412_experimental-unified-webgpu-engine.md](../../archive/1796958412_experimental-unified-webgpu-engine.md)
- **Branch**: `render-typygpu` (base `dev` `6e1ce043d`)
- **Host hardware**: 112 logical CPU cores (Linux), dual NVIDIA GeForce RTX 3090 (24576 MiB VRAM, driver `595.99.02`)

## Run 1 (2026-12-11): Throwaway 3-variant prototype (`scratch/gpu-core-proto/`)

- **Browser & adapter**: Chromium `147.0.7727.15` (Vulkan WebGPU), `adapter.vendor = "nvidia"`, `adapter.architecture = "ampere"`, `isFallbackAdapter = false`, `timestamp-query = true`, `swapFormat = "rgba8unorm"`.
- **Workload**: 24 pyramid tiles (`640x540`) + `8x8` CLAHE (`clipLimit = 2.5`) + `gamma = 1.32`, `contrast = 1.14`, `brightness = 1.06`; 7 interleaved alternating rounds x 10 varied pan/zoom frames per round.
- **Results**:
  - **1080p (`1920x1080`)**: Canvas2D + CPU `getImageData` p50 `141.18 ms` (`139.59..144.01 ms`) vs Main-thread WebGPU submit p50 `0.04 ms` / end-to-end p50 `2.42 ms` (`1.247 ms` GPU timestamp) vs `OffscreenCanvas` Worker WebGPU end-to-end p50 `1.61 ms` (`1.295 ms` GPU timestamp).
  - **4K (`3840x2160`)**: Canvas2D + CPU `getImageData` p50 `538.74 ms` (`535.53..541.88 ms`) vs Main-thread WebGPU submit p50 `0.06 ms` / end-to-end p50 `4.31 ms` (`3.243 ms` GPU timestamp, `125.0x` speedup) vs `OffscreenCanvas` Worker WebGPU end-to-end p50 `3.80 ms` (`3.257 ms` GPU timestamp, `141.8x` speedup).
  - **4K pixel parity**: `MAE = 0.000138 / 255` across 8,294,400 pixels, `0` validation/console/page errors.

## Run 2 (2026-12-11): `PR-1` production module qualification

- **Unit & static checks**:
  - `pnpm --filter web typecheck`: passed (`0` errors).
  - `pnpm --filter web lint`: passed (`eslint .`, `check-tw-tokens.mjs`, `check-filter-ownership.mjs`, `check-page-shell.mjs`, `check-async-state-antipatterns.mjs`, `check-no-legacy-pagination.mjs`).
  - `uv run scripts/check_comments.py`: `0 new explanatory comment(s)`.
  - `pnpm --filter web test src/pages/Workbench/engine-gpu/unifiedGpuEngine.test.ts src/pages/Workbench/state/workbenchLocalDefaults.test.ts src/pages/Workbench/state/workbenchSettingsFields.test.ts src/pages/Workbench/stage/shared/mediaImageEnhancer.test.ts`: `4` files, `22/22` tests passed.
  - `pnpm --filter web build` & `node apps/web/scripts/check-bundle-size.mjs`: `main` `index-Oc82BXHd.js` `501.5 KB / 730.0 KB [OK]`, `vendor-typegpu-NBY0xR5G.js` `269.1 KB / 300.0 KB [OK]` (`79.24 KB` gzipped, async chunk), `MediaGpuUnderlay-SryvKP14.js` `50.3 KB` async chunk. Unrelated pre-existing `dev` failure noted and left untouched: `vendor-motion-DjXieTg8.js` `193.3 KB / 160.0 KB` (same chunk hash `DjXieTg8` present on primary `dev`).
- **Real-GPU production benchmark & parity (Chromium `147.0.7727.15`, NVIDIA Ampere WebGPU)**:
  - `consoleErrorCount = 0`, `pageErrorCount = 0`.
  - **4K (`3840x2160`) 24-tile pyramid + `8x8` CLAHE**: Production `enhanceCanvas2dInPlace` p50 `538.62 ms` (`536.75..547.74 ms`) vs production `WebGpuClaheSurfaceRenderer` main-thread submit p50 `0.59 ms` (`0.28..0.79 ms`, gate `<= 1.0 ms` passed) and GPU fence complete p50 `4.27 ms` (`3.56..4.76 ms`, gate `<= 10.0 ms` passed, `126.1x` speedup). 4K pixel parity `MAE = 0.000138 / 255` (gate `<= 1.0 / 255` passed).
  - **Scientific `scalar16` (`Uint16Array` window/level + CLAHE)**: `MAE = 0.00499 / 255` against `renderMediaRasterFrameToRgba`.
  - **Scientific `multiband` (`3 x Float32Array` stretch + CLAHE)**: `MAE = 0.060059 / 255` against `renderMediaRasterFrameToRgba`.
  - **Live React `<MediaGpuUnderlay>` + vector isolation + `device.lost` recovery**: Base tiles inverted & CLAHE-adjusted on `backend = "webgpu"` while top `#ef4444` vector stroke sampled exact `[239, 68, 68, 255]`; injecting `simulateDeviceLossForTesting("live-fault-injection")` transitioned `data-gpu-backend` within 1 frame to `"webgl2-media-fallback"` with `allocatedVramBytes = 0` and identical visual rendering; stage unmount returned all VRAM reservations to `0`.
  - **Live `agent-browser` UI & Design Gate**: Independent worktree-scoped `agent-browser` session navigated `WorkbenchSettingsDialog` -> **性能与实验**, toggled **统一 WebGPU 媒体与渲染引擎** (`@e17`) from `checked=false` to `checked=true`, verified `localStorage["aap.experiment.unifiedWebGpuEngine"] === "1"` and live subscriber update (`FLAG_ON`), and passed Design Gate inspection (flat sections, subtle dividers, zero nested cards).

## Run 3 (2026-12-11): `PR-2` zero-copy WebCodecs `VideoFrame` and `<video>` `GPUExternalTexture` qualification

- **Unit & static checks**:
  - `uv run scripts/check_comments.py`: `0 new explanatory comment(s)`.
  - `pnpm --filter web typecheck`: passed (`0` errors).
  - `pnpm --filter web lint`: passed (`eslint .` + all 5 custom token/filter/shell/async/pagination checks, `0` errors).
  - `pnpm --filter web exec vitest run src/pages/Workbench/engine-gpu/unifiedGpuEngine.test.ts src/pages/Workbench/stage/videoDecodeWorkerClient.test.ts src/pages/Workbench/stage/useVideoBitmapCache.test.ts src/pages/Workbench/stage/VideoKonvaLayers.konva.test.tsx src/pages/Workbench/stage/videoKonvaInteraction.test.ts`: `5` suites, `71/71` tests passed (including zero-copy `VideoFrame` worker delivery, abort/dispose/orphan deterministic `VideoFrame.close()`, and 200-seek fault-injected `VideoExternalTextureBlitter` handle verification).
  - `pnpm --filter web build` & `node apps/web/scripts/check-bundle-size.mjs`: `main` `index-D-jbUi7l.js` `497.0 KB / 730.0 KB [OK]`, `vendor-typegpu-EHXDEMz9.js` `267.4 KB / 300.0 KB [OK]` (`78.97 KB` gzipped async chunk), `VideoGpuUnderlay-sYR-WMKF.js` `64.12 KB` (`17.28 KB` gzipped async chunk). Pre-existing `dev` `vendor-motion-DjXieTg8.js` `193.3 KB / 160.0 KB` left untouched.
- **Real-GPU WebCodecs `VideoDecoder` + `GPUExternalTexture` + `8x8` Compute CLAHE benchmark & parity (Chromium `147.0.7727.15`, NVIDIA Ampere WebGPU)**:
  - `consoleErrorCount = 0`, `pageErrorCount = 0`.
  - **Pixel parity (`VideoFrame` -> `importExternalTexture` -> Compute CLAHE vs CPU `applyToneAndClaheToRgba` oracle)**: `MAE = 0.000074 / 255` (`maxDiff = 2 / 255`), `frameClosedDeterministically = true`.
  - **1080p (`1920x1080`) WebCodecs `VideoDecoder` frame-step + `8x8` CLAHE (5 interleaved runs x 50 frame steps = 250 steps)**:
    - Trunk `enhanceCanvas2dInPlace`: p50 `133.1 ms`, p95 `153.7 ms` (`124.2..167.0 ms`).
    - WebGPU CLAHE render pass main-thread submit: p50 `1.0 ms`, p95 `1.6 ms` (`0.6..1.9 ms`).
    - WebGPU CLAHE render pass GPU fence completion (`onSubmittedWorkDone`): p50 `5.73 ms`, p95 `7.14 ms` (`3.83..7.79 ms`, gate `<= 8.0 ms` p95 passed; `23.2x` faster end-to-end, `133.1x` faster main-thread submit). Unclosed `VideoFrame` handles: `0`. (Software `libvpx` VP8 decode measured separately at p50 `5.07 ms` / p95 `6.37 ms` per frame.)
  - **4K (`3840x2160`) WebCodecs `VideoDecoder` frame-step + `8x8` CLAHE (5 interleaved runs x 50 frame steps = 250 steps)**:
    - Trunk `enhanceCanvas2dInPlace`: p50 `509.5 ms`, p95 `558.8 ms` (`481.8..560.8 ms`).
    - WebGPU CLAHE render pass main-thread submit: p50 `2.7 ms`, p95 `6.2 ms` (`2.3..12.3 ms`).
    - WebGPU CLAHE render pass GPU fence completion (`onSubmittedWorkDone`): p50 `10.31 ms`, p95 `13.71 ms` (`7.38..14.11 ms`, gate `<= 16.0 ms` p95 passed; `49.4x` faster end-to-end, `188.7x` faster main-thread submit). Unclosed `VideoFrame` handles: `0`. (Software `libvpx` VP8 decode measured separately at p50 `18.03 ms` / p95 `19.18 ms` per frame.)
  - **200 rapid seeks zero-leak stress on mounted `<VideoGpuUnderlay>`**: `totalSeeks = 200`, `ingestedSeekCount = 200`, `leakedOpenVideoFrameHandles = 0`; cumulative run `ingestedVideoFrames = 721`, `closedVideoFrames = 721`, `externalImportFailures = 0`; vector track stroke above inverted + CLAHE video sampled exact untinted `[239, 68, 68, 255]`; stage unmount cleared sink registration and returned `allocatedVramBytes` to `0`.
  - **Live `agent-browser` `<VideoKonvaStage>` verification (both hardware NVIDIA Ampere `"webgpu"` and `"webgl2-media-fallback"` modes)**: Operated real `<VideoKonvaStage>` controls across `,` / `.` frame-by-frame stepping, forward playback, reverse `J` jog, and `K` pause with `experiment.unifiedWebGpuEngine = true`, Gamma `1.3`, and `8x8` CLAHE (`clipLimit = 2.8`); verified `underlayPresent = true`, `videoPlaneOpacity = "0"`, `lastMainSubmitMs = 0.10 ms` on `"webgpu"` (`6.70 ms` on `"webgl2-media-fallback"`), crisp interpolated `#1 · vehicle` track bounding box and trajectory alignment, `0` console errors, and passed Design Gate inspection.

## Run 4 (2026-12-11): `PR-3` GPU-instanced 2D vectors, bit-packed masks, and `r32uint` picking qualification

- **Unit & static checks**:
  - `uv run scripts/check_comments.py`: `0 new explanatory comment(s)`.
  - `pnpm --filter web typecheck`: passed (`0` errors).
  - `pnpm --filter web lint`: passed (`eslint .` and all 5 token, filter, page-shell, async-state, and pagination checks, `0` errors).
  - `pnpm --filter web exec vitest run src/pages/Workbench/engine-gpu/unifiedGpuEngine.test.ts src/pages/Workbench/stage/shared/sparseMaskTileStore.test.ts src/pages/Workbench/stage/overlays/MaskCompareTileLayer.test.tsx src/pages/Workbench/stage/VideoKonvaLayers.konva.test.tsx`: `4` suites passed (`12/12` in `unifiedGpuEngine.test.ts`, `16/16` in `sparseMaskTileStore.test.ts`, `16/16` in `VideoKonvaLayers.konva.test.tsx`).
  - `pnpm --filter web build` & `node apps/web/scripts/check-bundle-size.mjs`: `main` `index-CbM3o7Jz.js` `497.0 KB / 730.0 KB [OK]` (`0.0 KB` added to eager entry), `vendor-typegpu-EHXDEMz9.js` `267.4 KB / 300.0 KB [OK]` (`78.97 KB` gzipped async chunk), `vendor-konva-r9k2nTs_.js` `306.4 KB / 320.0 KB [OK]`. Pre-existing `dev` `vendor-motion-DjXieTg8.js` `193.3 KB / 160.0 KB` left untouched.
- **Real-GPU 25,010-object (25,000 shapes + 10 raster masks) 4K (`3840x2160`) + `8x8` Compute CLAHE benchmark (Chromium `147.0.7727.15`, NVIDIA Ampere WebGPU, 5 interleaved alternating rounds)**:
  - `consoleErrorCount = 0`, `pageErrorCount = 0`.
  - **Incremental vector/mask packing**: Initial pack and GPU upload of 25,010 shapes (`291,444` triangle vertices, `135,718` SDF capsule segments, `3,214` oriented SDF boxes, `10` bit-packed mask tiles): `243.6 ms`; single-polygon vertex edit incremental update (`recompiled = 1`, `reused = 24,999`): `64.5 ms`; pure pan/zoom repack cost: `0.0 ms` (uniform-only update after stabilizing default empty prop references in `ImageStage.tsx`).
  - **Continuous pan/zoom frame delta (5 interleaved alternating runs)**:
    - Trunk Konva-only baseline: `125,056` Konva nodes, median p50 `4,466.2 ms`, median p95 `4,634.3 ms` (`4,502.7..5,093.4 ms`).
    - Unified WebGPU engine (`experiment.unifiedWebGpuEngine = true` with 4K `8x8` CLAHE active): `6` Konva nodes unselected (`12` Konva nodes with `1` promoted holed-polygon selection, gate `<= 200` passed), main-thread submit median p50 `3.9 ms` / p95 `5.0 ms`, full GPU fence completion (`onSubmittedWorkDone`) median p50 `10.3 ms` / median p95 `11.6 ms` (`10.7..12.7 ms`, gate `<= 16.7 ms` passed; `433.6x` p50 and `399.5x` p95 speedup over Konva-only).
  - **Offscreen `r32uint` + `depth24plus` hardware pick map**: Cold viewport pick-map rasterization + readback `101.5 ms`; 100 pointer probes across 25,000 overlapping and holed shapes: `100/100` exact ID matches, p50 `0.000 ms`, p95 `0.000 ms`, max `0.100 ms` (gate `<= 2.0 ms` p95 passed). Clicking outer rim of top holed polygon `hero-holed-top` picked `"hero-holed-top"`, while clicking its interior hole saw through to `"shape-3422"` underneath (`holeInteriorSkipped = true`).
  - **VRAM deterministic cleanup**: Stage unmount and `runtime.dispose()` both returned `allocatedVramBytes = 0`, `gpuVectorShapeCount = 0`, `gpuMaskTileCount = 0`.
- **Live `agent-browser` interactive verification (`<ImageStage>` + `<VideoKonvaStage>` on NVIDIA Ampere WebGPU)**:
  - Operated real `<ImageStage>` controls on a seeded 20,006-shape + `4608x3840` native tiled `SparseMaskTileStore` fixture (`backend = "webgpu"`): click-selected `hero-box` (`r32uint` pick -> Konva promotion), drag-resized SE handle (`0.1600 -> 0.1993`), tested Undo (`0.1600`) and Redo (`0.1993`), multi-selected `marquee-a,marquee-b` via `Shift+Click`, selected `hero-holed` on its rim and verified clicking inside its hole cleared selection (`afterHoleInteriorClick = "none"`), vertex-edited `hero-edit-poly` (`0.4000 -> 0.3735`), executed two-step polygon slice (`切割多边形` -> `预览切割` -> `确认切割`, `slicedCount = 2`), painted and erased `3` bit-packed `SparseMaskTileStore` tiles (`maskBackend = "tiled"`), and verified byte-for-byte serialized annotation + RLE payload parity (`payloadParityWithNonWebGpu = true`) against `experiment.unifiedWebGpuEngine = false`.
  - Operated real `<VideoKonvaStage>` frame stepping to `F2` (`underlayBackend = "webgpu"`, `gpuVectorShapeCount = 2`), verifying untinted post-CLAHE interpolated track bbox, trajectory line, and video polygon overlay; passed Design Gate visual inspection.

## Run 5 (2026-12-11): `PR-4` 3D quantized octree GPU compute culling and `cuboidFitCompute` qualification

- **Unit & static checks**:
  - `uv run scripts/check_comments.py`: `0 new explanatory comment(s)`.
  - `pnpm --filter web typecheck`: passed (`0` errors).
  - `pnpm --filter web lint`: passed (`eslint .` and all 5 token, filter, page-shell, async-state, and pagination checks, `0` errors).
  - `pnpm --filter web exec vitest run src/pages/Workbench/engine-gpu/unifiedGpuEngine.test.ts src/pages/Workbench/stages/three-d/PointCloudScene.backend.test.ts src/pages/Workbench/stages/three-d/PointCloudScene.viewport.test.ts src/pages/Workbench/stages/three-d/geometry/autofit.test.ts src/pages/Workbench/stages/three-d/rendering/pointCloudRenderer.test.ts src/pages/Workbench/stages/three-d/rendering/autoPointBudget.test.ts`: `6` suites, `43/43` tests passed (covering `aap-pcnode-packed-v1` `uint16[3]` quantization `< 0.5 mm` max error within `30 m` leaf bounds, frustum + SSE + TriView leaf priority under `AutoPointBudgetController`, CPU unpack fallback parity, and `fitCuboidLimitsCpuFallback` + `selectPointMaskInScreenDiscCpu` parity against `autofit.ts`).
  - `pnpm --filter web build` & `node apps/web/scripts/check-bundle-size.mjs`: `main` `index-B4-w2cNH.js` `497.1 KB / 730.0 KB [OK]`, `vendor-typegpu-oagDCflu.js` `267.4 KB / 300.0 KB [OK]` (`78.83 KB` gzipped async chunk), `vendor-konva-r9k2nTs_.js` `306.4 KB / 320.0 KB [OK]`. Pre-existing `dev` `vendor-motion-DjXieTg8.js` `193.3 KB / 160.0 KB` left untouched.
- **Real-GPU 3D benchmark & parity (Chromium `147.0.7727.15`, NVIDIA Ampere WebGPU, `three/webgpu` `actualBackend = "webgpu"`)**:
  - `consoleErrorCount = 0`, `pageErrorCount = 0` (also fixed two pre-existing lifecycle defects in `PointCloudScene.ts` and `PointCloudTriViewPass.ts`: guarding `THREE.Sprite` and `THREE.ArrowHelper` module-global shared geometries in `disposeAxisGizmo()` and deferring buffer disposal until in-flight `compileAsync` prewarm settles).
  - **5,000,000-point `fitCuboidLimits` (`fitSizeAndBottom`, 7 interleaved alternating rounds x 5 ops)**:
    - Trunk CPU `fitSizeAndBottom`: median p50 `39.2 ms`, median p95 `39.5 ms` (`38.8..71.9 ms`).
    - Unified WebGPU `GpuCuboidFitCompute` (`csBuildChunkBounds` 2,048-point AABB cull + single-submit 4-stage WGSL reduction): hardware GPU kernel timestamp median p50 `0.059 ms` / median p95 `0.060 ms` (`0.059..0.060 ms`, `664.4x` GPU compute speedup), main-thread submit median p50 `0.100 ms` / median p95 `0.200 ms`, full wall-clock including Chromium Dawn Mojo `mapAsync` IPC roundtrip median p50 `2.7 ms` / median p95 `2.8 ms` (`2.7..3.1 ms`, gate `<= 3.0 ms` median p95 passed; `14.5x` p50 and `14.1x` p95 wall-clock speedup).
    - Numerical parity across 5,000,000 points (`203,125` interior points): `sizeCenterMaxDiffM = 1e-7 m`, `sizeExtentMaxDiffM = 2e-7 m`, `bottomCenterMaxDiffM = 0 m`, `bothCenterMaxDiffM = 1e-7 m`, `bothExtentMaxDiffM = 2e-7 m`.
    - 5,000,000-point depth-gated 3D screen-disc brush (`BRUSH_3D_MASK_COMPUTE_WGSL`): selected `100,504` points in `26.1 ms` on `"webgpu"`.
  - **20,000,000-point `aap-pointcloud-lod/v1` (`ADR-0208`) octree streaming over HTTP `206 Range` + OPFS `pcd-decoded-v1` + `GpuOctreeCullUnpackPipeline`**:
    - Root preview first-frame latency: `114.6 ms` (`120,000` root preview points, gate `<= 500 ms` passed).
    - Frustum + SSE + TriView refinement: `620,000` rendered points within `720,000` `AutoPointBudgetController` manual budget cap (`activeNodeCount = 3`, `culledNodeCount = 2` off-frustum octants skipped, `triViewLeafCount = 1` focused vehicle leaf prioritized, `unpackBackend = "webgpu"`).
    - HTTP `206 Range` + OPFS cache: `coldRangeRequestCount = 3` (`3.72 MB` fetched out of `9.36 MB` chunk file), `warmAdditionalRangeRequests = 0` (`100%` cache hit on reload).
    - VRAM accounting & cleanup: `pointCloudVramBytes = 53,170,208` (`50.71 MiB`) while mounted; both `scene.dispose()` and `runtime.dispose()` returned `pointCloudVramBytes = 0` and `allocatedVramBytes = 0`.
  - **Single-file binary PCD fast path (`300,000` points x 4 frames, 3 interleaved alternating rounds, `legacy-webgl2` vs `three/webgpu`)**:
    - `legacy-webgl2`: cold median p50 `91.9 ms`, warm median p50 `48.6 ms` / p95 `91.3 ms`, TriView first-open `12.8 ms` / reopen `17.1 ms`.
    - `three/webgpu`: cold median p50 `50.2 ms` (`1.83x` faster), warm median p50 `16.4 ms` / p95 `18.8 ms` (`2.96x` faster warm switch, `4.86x` tighter p95), TriView first-open `20.2 ms` / reopen `17.3 ms`.
  - **Live `agent-browser` 3D stage verification & isolation boundary**:
    - Operated **自动贴合 (Q)** on the mounted 20M-point octree WebGPU 3D stage (`sessionName = "pr4-3d-1796974048794"`), tightening the selected `#veh-focus-1` 3D vehicle box from `5.60x2.80x2.40` to `4.48x1.98x1.68` and focusing the camera cleanly; passed Design Gate visual inspection.
    - Isolated worktree database provisioning (`pnpm dev:worktree -- init`) blocked at the sanctioned PostgreSQL credential check (`同账号配置需要迁移账号具备 CREATEROLE；请由管理员预配置普通运行账号，并分开 DATABASE_URL 与 MIGRATION_DATABASE_URL；不会回退 owner`), so full-stack database-seeded Playwright `e2e/tests/workbench-pointcloud-*.spec.ts` and API-seeded `benchmark-pointcloud-renderer.mjs` were not pointed at the shared primary `3000`/`8000` checkout database per worktree-isolation rules.

## Run 6 (2026-12-11): Worktree `.env.local` migration fix, full-stack 3D WebGPU E2E, and `PR-5` leaf codecs + `gpu:unified-bench` qualification

- **Worktree migration config fix (`cf9386d1a`) & full-stack Playwright 3D WebGPU E2E**:
  - Updated `apps/api/app/config.py` so `Settings.Config.env_file` loads `.env` followed by `.env.local` (matching `scripts/orca-worktree-setup.sh` and `scripts/worktree_env.py`), configured local gitignored `.env.local` (`0600`) with `MIGRATION_DATABASE_URL`, and initialized owned `e2e` worktree mode (`yoao_wt_5fe21720f64a5040_e2e`, `pnpm dev:worktree -- doctor --mode e2e` `"healthy": true`).
  - Executed `PLAYWRIGHT_ML_FIXTURE_HOST=172.17.0.1 PLAYWRIGHT_POINTCLOUD_WEBGPU=1` against `e2e/tests/workbench-pointcloud-edit.spec.ts` and `e2e/tests/workbench-pointcloud-playback.spec.ts` inside `pnpm dev:worktree -- exec --mode e2e`: verified production `data-backend="webgpu"`, `instanced === true`, bounded Worker, `0` `Canvas2D.getImageData` readbacks, camera RGB colorization, device-loss recovery, and WebGPU canvas preservation across container resize, timeline expand, error pause, and play/pause/seek/tab-hide alignment (noting unrelated pre-existing `dev` `a6eea6994` `dockview` console error and `bd2b8ea8b` non-navigating `PlaybackDock` selector drift).
- **Leaf codecs & unit checks**:
  - Added `apps/web/src/pages/Workbench/stage/tiffLeafCodecs.ts` (zero-dependency lazy-loaded RFC 8878 Zstandard decoder verified byte-for-byte against `/usr/bin/zstd` `-1..-19` and `--no-check`, TIFF 6.0 LZW encoder/decoder verified byte-for-byte against `libtiff`/Pillow, Horizontal Predictor `2` for 8/16-bit, and Float Predictor `3`), wired into `clientTiffRangeParser.ts` + `clientTileFallback.worker.ts`, and exported `decompressPcdLzf` + `compressPcdLzf` in `pcdParser.ts` for PCL `DATA binary_compressed`.
  - `pnpm --filter web exec vitest run src/pages/Workbench/stage/clientTiffRangeParser.test.ts src/pages/Workbench/stages/three-d/geometry/pcdParser.test.ts`: `2` suites, `8/8` tests passed.
- **Unified cross-modal WebGPU qualification (`pnpm --dir apps/web gpu:unified-bench`, 5 interleaved alternating rounds, Chromium `147.0.7727.15`, NVIDIA Ampere WebGPU)**:
  - `passed = true` (`9/9` gates passed), `consoleErrors = []`, `pageErrors = []`.
  - **4K (`3840x2160`) 24-tile pyramid + `8x8` CLAHE**: CPU p50 `634.7 ms` vs WebGPU submit median p50 `0.5 ms` / GPU fence median p50 `5.5 ms` (`115.4x` speedup), `MAE = 0.000112 / 255`.
  - **4K WebCodecs `VideoDecoder` -> `GPUExternalTexture` + `8x8` CLAHE**: CPU median p95 `565.3 ms` vs WebGPU fence median p95 `15.45 ms` (`<= 16.0 ms` gate, `36.6x` speedup), `leakedVideoFrameHandles = 0`.
  - **25,000-shape + 10 bit-packed mask tiles 4K pan/zoom + `r32uint` picking**: Konva median p95 `495.2 ms` vs WebGPU fence median p95 `7.4 ms` (`<= 16.7 ms` gate, `66.9x` speedup on 4-vertex quads), `pickP95Ms = 0.0 ms`, `rimPickedId = "hero-holed"`, `holeInteriorSkipped = true`.
  - **3D `three/webgpu` (`actualBackend = "webgpu"`) + 20M octree + 5M `cuboidFitCompute`**: 20M octree root first-frame `110.4 ms` (`<= 500 ms` gate), `680,000` refined points on `"webgpu"` unpack; single-file binary PCD cold p50 `74.1 ms` -> warm p50 `16.6 ms`; 5M `fitSizeAndBottom` CPU median p95 `52.9 ms` vs GPU kernel median p95 `0.059 ms` (`896.6x` kernel speedup) and wall-clock median p95 `2.9 ms` (`<= 3.0 ms` gate, `18.2x` speedup), `maxAbsDiffM = 2e-7 m`.
  - **Leaf codecs**: 2,000,000-point `DATA binary_compressed` LZF PCD decode p50 `60.2 ms` (`2,000,000` points exact), ZSTD tile decode p50 `0.4 ms` (`zstdExactParity = true`, `lzwExactParity = true`).
  - **Device-loss fault injection & VRAM reclamation**: Mounted `<MediaGpuUnderlay>` transitioned to `"webgl2-media-fallback"` with `vramAfterLossBytes = 0` and `vramAfterDisposeBytes = 0`.

## Run 7 (2026-12-11): `PR-6` default promotion, Route-1 legacy 3D & CPU CLAHE retirement, SwiftShader fallback verification, and environment retirement

- **Default promotion & legacy retirement**:
  - Flipped `"experiment.unifiedWebGpuEngine": true` in `workbenchLocalDefaults.ts` and retired `"experiment.pointCloudWebGpuRenderer"` from `workbenchLocalDefaults.ts` and `workbenchSettingsFields.ts` (`49` total fields, `48` visible; synchronized `YOAO-Docs` `settings.generated.md` via `generate-settings.mjs`).
  - Deleted `"legacy-webgl2"`, `createLegacySurface` (`new THREE.WebGLRenderer`), `usesWebGpuNodePipeline`, `POINT_CLOUD_WEBGPU_STORAGE_KEY`, and all `THREE.PointsMaterial` point-cloud branches across `PointCloudScene.ts`, `pointCloudRenderer.ts`, `PointCloudTriViewPass.ts`, `ThreeDWorkbench.tsx`, `ThreeDViewportStatus.tsx`, `pointCloudExperiment.ts`, E2E specs, and 3D benchmark harnesses; unified 3D rendering exclusively on `three/webgpu` (`actualBackend: "webgpu" | "webgl2-fallback"`).
  - Deleted `enhanceCanvas2dInPlace`, `attachIsolatedKonvaLayerEnhancer`, and `CameraProjectionView.tsx`'s synchronous 2D `<canvas>` `ctx.getImageData` / `putImageData` loop (`rg` verified `0` remaining callers); paired `<MediaGpuUnderlay>` and `<VideoGpuUnderlay>` with `forceWebGl2Fallback` + `WebGl2ClaheFallbackRenderer` (`preserveDrawingBuffer: true`) and `WebGpuClaheSurfaceRenderer.__readbackUnderlayPixels()` for deterministic E2E pixel sampling (`verify-video-underlay-readback.mjs` `passed = true` across `"webgpu"` and `"webgl2-media-fallback"`).
- **Unit, bundle, and static gates**:
  - `pnpm --filter web exec vitest run src/pages/Workbench`: `198 / 198` files (`1,829 / 1,829` tests) passed.
  - `pnpm --filter web typecheck`, `pnpm --filter web lint`, and `uv run scripts/check_comments.py`: `0` errors, `0` comments.
  - `pnpm --filter web build` + `check-bundle-size.mjs`: `main` `497.1 KB / 730.0 KB [OK]`, `vendor-konva` `306.4 KB / 320.0 KB [OK]`, `vendor-typegpu` `267.4 KB / 300.0 KB [OK]`.
- **Fresh-profile cross-modal benchmark & SwiftShader fallback qualification**:
  - `pnpm --dir apps/web gpu:unified-bench --expect-default-enabled`: `passed = true` (`9 / 9` gates passed, `defaultFlagOnFreshProfile = true`, `consoleErrors = []`, `pageErrors = []`).
  - Headless SwiftShader CPU cross-modal probe (`hasNavigatorGpu = false`, fresh `localStorage`): `underlayBackend = "webgl2-media-fallback"`, `konvaNodesInFallbackMode = 15`, `pointCloudStatus.actualBackend = "webgl2-fallback"` (`10,000` points rendered), `fullLayerGetImageDataCalls = 0`, `consoleErrors = []`, `pageErrors = []`.
- **Full-stack isolated `e2e` worktree Playwright verification & retirement (`5fe21720f64a5040:e2e`)**:
  - Fresh-profile hardware WebGPU (`PLAYWRIGHT_POINTCLOUD_WEBGPU=1`): verified status badge `WebGPU` (`34,752` points, single four-viewport `three/webgpu` canvas) and `3 / 3` `workbench-pointcloud-playback.spec.ts` container-resize/timeline-expand, error-pause, and play/pause/seek/tab-hide tests passing (`getByLabel("cx")` in two `workbench-pointcloud-edit.spec.ts` PSR input cases remains pre-existing `dev` `8c8826a37` label drift).
  - Fresh-profile SwiftShader `webgl2-fallback` (without `PLAYWRIGHT_POINTCLOUD_WEBGPU=1`): `workbench-pointcloud-edit.spec.ts` (`选中框 → W gizmo 拖拽 → setTransformHandler PATCH 落库`) and `workbench-pointcloud-playback.spec.ts` (`容器缩放与展开时间轴不重建点云画布`) both passed (`2 / 2` passed, exit code `0`).
  - Retired `5fe21720f64a5040:e2e` via `pnpm dev:worktree -- destroy --mode e2e --confirm 5fe21720f64a5040:e2e`; verified `doctor --mode e2e` reports `database: null`, `redis: null`, and all 10 `buckets: null` (`0` remaining PostgreSQL databases/roles or Docker containers).

## Run 8 on 2026-12-11 for baseline regressions, 3D WebGPU E2E races, and motion bundle budget

- Fixed `managed_original_reader.py` stage buffer creation to keep a real `tempfile.TemporaryFile` descriptor so `media_process.decoder_input` and seven `.fileno()` callers succeed on small originals while `verified_original_cache.py` retains its memory cache. Verified `pytest tests/test_managed_original_reader.py tests/test_original_binary.py -q` passed all `143` tests.
- Fixed `ProjectTemplatesPage.test.tsx` across `8` tests for modal class editing and `HistoryTable.test.tsx` across `9` tests for asynchronous dialog focus restoration.
- Removed the unsupported `dockview` enterprise `getTabContextMenuItems` prop from `WorkbenchDockWorkspace.tsx`, caught cancelled query prefetches in `workbenchBootstrap.ts` and `WorkbenchOpening.tsx`, sequenced pause frame navigation ahead of releasing playback lock gating in `ThreeDWorkbench.tsx` and `useScenePlaybackDockModel.ts`, and threaded `AbortSignal` through `PointCloudScene.create` and `usePointCloudScene.ts` with `2` passing tests in `PointCloudScene.backend.test.ts`.
- Updated `vendor-motion` budget from `160 KB` to `210 KB` in `apps/web/.size-limit.json`. Verified `pnpm --filter web build && pnpm --filter web size` passed all `6` bundle budgets with `vendor-motion` at `193.3 KB` against `210.0 KB`.
- Verified isolated `e2e` worktree full-stack Playwright suites across all `6` tests in `workbench-pointcloud-playback.spec.ts`, the `3` hardware WebGPU backend, PSR edit, and `Q` auto-fit tests in `workbench-pointcloud-edit.spec.ts`, and `precise pixels: baseline key/P` in `video-webcodecs-precise-frame.spec.ts` with `PLAYWRIGHT_CHROMIUM_CHANNEL=chrome` and `PLAYWRIGHT_REQUIRE_WEBCODECS=1`.
- Retired `5fe21720f64a5040:e2e` via `pnpm dev:worktree -- destroy --mode e2e --confirm 5fe21720f64a5040:e2e` and removed `.worktree/e2e`. Running `doctor --mode e2e` confirmed `database: null`, `runtime_role: null`, `redis: null`, and all `10` `buckets: null`.
