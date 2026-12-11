# Experimental unified WebGPU engine run ledger

- **Plan**: [1796958412_experimental-unified-webgpu-engine.md](../../1796958412_experimental-unified-webgpu-engine.md)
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
