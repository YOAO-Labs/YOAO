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
