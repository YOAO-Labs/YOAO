# Cross-Modal Client Media Decoding, Caching, and GPU Display Engine Plan

> Status: completed (Phase 0–3 complete; ADR-0208 proposed for optional future backend chunked 3D LOD)
> Release milestone: Not yet determined

## Goal

Upgrade our client-side media decoding, local binary caching, memory-budget coordination, and GPU visual-enhancement pipelines across **ultra-large images**, **videos**, and **3D point clouds** inside our existing TypeScript + Web Worker + WebCodecs + WebGPU + Konva/Three.js stack — capturing the highest-leverage performance and UX advantages of Supervisely's cross-modal engine without incurring the cost and ecosystem disruption of a full Rust/WASM renderer rewrite.

Specifically:

1. **Unified cross-modal memory budget & OPFS worker cache**: Generalize `RasterResourceCoordinator` across image tiles, raster masks, video VRAM/chunk caches, and 3D point-cloud GPU/neighbor buffers, and back large binary assets with an OPFS (`createSyncAccessHandle`) worker cache with seamless IndexedDB fallback.
2. **Off-main-thread Video WebCodecs & fast scrub preview**: Move `VideoGopDecoderSession` and chunk verification/slicing into a dedicated Web Worker transferring `ImageBitmap` frames, add adaptive byte-range prefetch and optional client-side hover preview decoding.
3. **Isolated GPU image/video visual enhancement**: Replace the broken `.root` CSS filter (`ImageStage.module.css:11`, which tints vector annotations and UI overlays) with an image-only canvas/GPU enhancement pass supporting Brightness/Contrast/Gamma, CLAHE local contrast, Invert, and extensible 16-bit/multi-band (`scalars`/`bands`) channel rendering.
4. **Progressive client-side large-image fallback & adaptive 3D point budget**: Add worker-side HTTP Range BigTIFF/COG tile decoding (cached in OPFS) when server pyramids are pending or unavailable, and upgrade 3D point clouds with FPS-adaptive `Auto Point Budget` and optional chunked streaming for ultra-dense clouds (>5M points).

## Architectural decision: Borrow patterns, do not rewrite Konva/Three.js in Rust

Reverse engineering of Supervisely's shipped runtime confirmed a single monolithic Rust+WebGPU engine (`viewer-webgpu.*.wasm`, 14.3 MB) paired with `image-tiles-rs.*.wasm` (2.2 MB) and `7449.*.wasm` (531 KB) driving all six modalities via a unified `wants → deliver` pump.

Why we **do not** adopt a monolithic Rust/WASM renderer rewrite:

- Our repository already ships mature, tested, capability-gated acceleration where it matters most: server-built WebP image pyramids + Konva viewport LOD tile scheduler (ADR-0062/0063), task-scoped `RasterResourceCoordinator` (ADR-0064), default-on WebGPU compute for 8K raster masks (ADR-0057/0060/0065), server-demuxed WebCodecs GOP decoding (ADR-0060), and experimental `three/webgpu` 4-view point-cloud rendering (ADR-0068/0070).
- Rewriting Konva vector editing, SAM/mask overlays, and Three.js 3D gizmos into custom Rust/wgpu would forfeit rapid React/TS iteration and require maintaining two graphics stacks during a multi-quarter migration.
- Nearly all observable UX advantages in Supervisely's engine come from **four portable architectural patterns** that fit directly into our existing TS/Worker/WebGPU/WebCodecs stack (with optional narrow, leaf-level WASM codecs only where JS decoding is provably bottlenecked, e.g., BigTIFF/ZSTD or LZF/PCAP).

## Scope

In scope:

- Cross-modal resource coordination extending `apps/web/src/pages/Workbench/stage/shared/rasterResourceCoordinator.ts` into a shared workbench media budget coordinator covering image, video, and 3D owners.
- Dedicated OPFS binary cache worker (`createSyncAccessHandle` with quota management, LRU eviction, integrity keying by content digest/etag, and automatic fallback to `verifiedAssetCache` / IndexedDB when OPFS is unavailable).
- Video WebCodecs worker offload (`VideoGopDecoderSession`, chunk SHA-256 verification, `EncodedVideoChunk` slicing, and byte-budgeted prefetch) + optional low-priority hover-preview decoder.
- Image/Video isolated visual enhancement layer (Brightness, Contrast, Gamma, Invert, CLAHE local contrast with tile-grid and clip-limit controls, and a clean `bands`/`scalars` render input interface) decoupled from vector/DOM overlays.
- Progressive client-side HTTP Range BigTIFF/COG tile fallback in worker + OPFS when server `aap-image-pyramid/v1` is `pyramid-pending` or absent.
- 3D point-cloud FPS-feedback `Auto Point Budget`, HTTP Range prefetch/streaming readiness, and optional chunked/octree manifest contract for scans exceeding static decimation thresholds.

Out of scope:

- Replacing Konva (`react-konva`) or Three.js (`three` / `three/webgpu`) with a custom Rust/wgpu scene engine.
- DICOM 3D volumetric brick rendering, audio spectrogram rendering, or 3D mesh vertex-painting engines (may plug into the unified budget coordinator and OPFS cache later).
- Server-side transcoding/pyramid pipeline rewrites (our existing independent image/video media owners in ADR-0105 and ADR-0106 remain authoritative).
- Topbar / viewport display UI chrome (owned by [1796915658_unified-viewport-display-header.md](1796915658_unified-viewport-display-header.md)).

## Reference evidence

Collected on 2026-12-10 from Supervisely's shipped bundles via REA (`structure-only` JavaScript analysis) and read-only local binary inspection (WABT absent on host, labeled separately from REA Evidence):

- **REA JavaScript Evidence**:
  - `ev_315779a8f07ceda90e8425eacd61952b1d6bd8d57a8c2f23777b5a145c6f3765` (64 multi-modal chunks including `9024`, `8275`, `8472`, `6682`, `9381`, `app.c51cd14dc8db5cd0.js`, 0 parse failures).
  - `ev_efc62c7fe6068fc5b44eaf1f6cae95fcdf160db4a3a7d18b30ea1bf3e0217f6f` (30 point-cloud chunks including `9167`, `4653`, `7269`).
  - `ev_713b40412ba3e10aa03dd7e5a3d194b88ca4e22bf3019e0c97930be1e60281f4` (`viewer-webgpu` digest `0303b4844fe9c92d...`).
- **Observed engine mechanisms**:
  - **Unified `wants → deliver` pump (`9024`)**: Dispatches typed asset pulls (`node`, `layerBlocks`, `image`, `scalars`, `bands`, `frame`, `mesh`) with abortable priorities and worker pools.
  - **Video engine (`8275`, `8472`, `9381`)**: Combines a container demuxer (`VideoSource.readPolicy()` returning `[minBlock, maxBlock, slack]`) with hardware WebCodecs decoding, explicit VRAM (`videoVramBudgetMb: 512`) and byte-cache (`videoBytesCacheMb: 4096`) budgets, explicit frame retention (`holdFrame`/`releaseFrame`), and a dedicated hover-preview decoder (`videoPreviewOpen/Hover/Poll`).
  - **Ultra-large / scientific image worker (`6682` + local binary inspection of `image-tiles-rs.2777b7e728e4a932.wasm`, SHA-256 `7622e4912b44d476...`)**: Uses OPFS (`createSyncAccessHandle`) under `image-tiles-1` / `image-thumbnails-1` to cache locally decoded/re-encoded WebP tiles, parses BigTIFF/GeoTIFF (`TileOffsets`, `TileByteCounts`, `SubIfd`, ZSTD/Deflate/LZW/PackBits), NRRD, and multiband/scalar formats (`uint16`, `float32`), and delivers `bitmap`/`bands`/`scalars`/`rows` to GPU.
  - **Point-cloud streaming (`9167`, `7449.*.wasm`, observed HTTP 206 requests)**: Off-thread PCD + PCAP decoding, HTTP 206 byte-range frame prefetching, custom packed octree (`pcpack`), and GPU-timed Auto Point Budget (with manual override).

## Baseline

Audited from repository source on 2026-12-10. Paths are relative to `apps/web/src/pages/Workbench/` unless prefixed with `apps/`.

| Subsystem                           | Current repository implementation                                                                                                                                                               | Bottlenecks / gaps                                                                                                                                                                                                                                                                                          |
| ----------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Resource budgeting                  | `stage/shared/rasterResourceCoordinator.ts:3-63` (`low 144/192`, `standard 288/384`, `high 576/768 MiB`)                                                                                        | Coordinates image tiles, masks, and mask GPU/worker buffers only; video chunk/bitmap LRUs (`performanceTier.ts:18-52`) and 3D `pointCloudAssetCache.ts` (991 LOC) operate with isolated ad-hoc budgets and no shared memory-pressure signaling.                                                             |
| Persistent local binary cache       | `verifiedAssetCache` (IndexedDB) + in-memory `ByteLru`                                                                                                                                          | IndexedDB structured-clone serialization adds main-thread/IPC overhead for large chunks/tiles; decoded image pyramid tiles live in memory only and re-fetch across reloads/revisits.                                                                                                                        |
| Image & ultra-large image rendering | `stage/imageTileScheduler.ts:204-816`, `stage/KonvaImageTileLayer.tsx:15-73`, `stage/ImageStage.module.css:11`                                                                                  | Depends completely on backend `aap-image-pyramid/v1` (`pyramid-pending` blocks full-res work); `image.cssImageFilter` applies CSS `filter` to `.root` (`ImageStage.module.css:11`), visually corrupting vector shapes, handles, and overlays; no CLAHE, no 16-bit windowing, no multi-band channel mapping. |
| Video WebCodecs decoding            | `stage/useVideoPreciseFrame.ts:434-514`, `stage/videoChunkDemux.ts:174-278`, `stage/videoGopDecoderSession.ts:96-624`, `stage/useVideoChunkDecoder.ts:149-729`, `stage/useVideoFramePreview.ts` | `VideoGopDecoderSession`, SHA-256 verification, and `EncodedVideoChunk` slicing run on the main thread (causing frame-step/scrub jitter under heavy overlays); hover preview relies strictly on server-extracted 320px WebP thumbnails; reverse `J` jog runs a main-thread RAF `seekFrameAsync` loop.       |
| 3D point-cloud decoding & budget    | `stages/three-d/geometry/pcdParser.ts`, `pointcloud.worker.ts`, `PointCloudScene.ts:46-47,691-702`, `state/performanceTier.ts:22-51`                                                            | Static per-tier decimation (`500k / 1.5M / 5M`) with a hardcoded 400k WebGL2 orbit LOD drop; no frame-time feedback loop (`Auto Point Budget`); single-file full-download only (no HTTP Range prefetch or chunked LOD for >10M point scans).                                                                |

## Target design

### 1. Cross-Modal Media Budget Coordinator & OPFS Binary Cache (Phase 0)

- **Unified budget coordinator (`stage/shared/workbenchMediaBudget.ts`, evolving `rasterResourceCoordinator.ts`)**:
  - Extend `RasterResourceCategory` to include `"video-chunk-bytes"`, `"video-decoded-bitmap"`, `"pointcloud-geometry"`, `"pointcloud-neighbor-geometry"`, and `"pointcloud-camera-texture"`.
  - Track separate **RAM/heap budget** and **VRAM/GPU-texture budget** (`deviceTier` scaled, aligned with Supervisely's split between byte cache and VRAM budget).
  - Emit structured pressure eviction callbacks (`soft-budget`, `hard-budget`, `hidden`, `foreground-operation`) to `imageTileScheduler`, `videoChunkDecoder`, and `pointCloudAssetCache` so switching tasks or tabs releases GPU/bitmap memory deterministically.
- **OPFS Worker Cache (`utils/opfsBinaryCache.ts` + `utils/opfsCache.worker.ts`)**:
  - Namespace partitions: `image-tiles-v1`, `video-chunks-v1`, `pcd-decoded-v1`.
  - Key entries by immutable content digest / generation key (zero stale-data ambiguity).
  - Use `FileSystemFileHandle.createSyncAccessHandle()` inside the worker for zero-serialization random/sequential binary I/O, enforcing a bounded storage quota (e.g., `min(2 GiB, 20% of navigator.storage.estimate().quota)`) with LRU index pruning.
  - Transparently degrade to existing IndexedDB (`verifiedAssetCache`) or memory-only `ByteLru` in private browsing / unsupported browsers.

### 2. Off-Main-Thread Video WebCodecs Worker & Fast Preview (Phase 1)

- **Dedicated Video Decode Worker (`stage/videoDecode.worker.ts`)**:
  - Relocate chunk fetch (or transferred chunk buffer), SHA-256 verification, `buildGopPlan` slicing, `VideoGopDecoderSession` (`VideoDecoder`), and `VideoFrame → ImageBitmap` conversion into a dedicated Web Worker.
  - Transfer decoded `ImageBitmap`s back to the main thread via `[bitmap]` transferables (zero copy) and enforce explicit `bitmap.close()` ownership upon eviction from the main-thread `ByteLru`.
  - Maintain our authoritative server `pts_ms` timetable (`frameTimebase.ts`) and Manifest V2 sample tables; preserve `<video>` hardware plane playback fast path (`VideoKonvaStage.tsx`) and automatic fallback when WebCodecs is unavailable or device-lost.
- **Adaptive Byte-Range Prefetch & Reverse/Scrub Acceleration**:
  - Add a lookahead/lookbehind chunk prefetch window driven by play direction (forward vs. reverse `J` jog) and playback speed, storing verified chunks in OPFS so repeated scrubbing over a segment hits local disk at sub-millisecond latency without re-downloading.
  - Add an optional **low-priority keyframe hover-preview decoder** in the worker for videos lacking pre-extracted server thumbnails (decoding only enclosing sync/IDR samples via `VideoDecoder` when hovering the timeline, gated by cancellation on pointer move).

### 3. Isolated Image/Video Visual Enhancement Pass (Phase 2)

- **Fix `.root` CSS filter bleed (`ImageStage.module.css:11`)**:
  - Remove `filter: var(--image-stage-filter, none)` from `.root` so vector annotations, masks, selection handles, and HUD pills always keep exact semantic colors.
- **Dedicated Media Enhancement Pipeline (`stage/shared/mediaImageEnhancer.ts`)**:
  - Provide structured, typed parameters (`brightness`, `contrast`, `gamma`, `invert`, `clahe: { enabled, clipLimit, tilesX, tilesY }`, `pixelSampling: "linear" | "nearest"`) replacing raw free-text `image.cssImageFilter`.
  - **Tier A (fast path, always available)**: Apply Brightness/Contrast/Gamma/Invert strictly to the base media canvas/layer (`KonvaImageTileLayer` / `bg` `<Layer>` / `VideoKonvaMediaLayer` / `CameraProjectionView` image canvas) without touching annotation layers.
  - **Tier B (WebGL2/WebGPU shader pass for CLAHE & scientific imagery)**: Render the viewport-sized base image (or composed visible tiles / paused video `ImageBitmap` / 3D photo context) through an offscreen WebGPU/WebGL2 fragment pass supporting real-time **CLAHE** (local histogram equalization computed on a downsampled tile grid in Worker/GPU and bilinearly interpolated in the fragment shader) and **windowing/LUT** (`windowWidth`, `windowCenter`, `bitDepth: 16`, multi-band RGB channel mapping) — keeping Konva strictly for crisp interactive vector/mask annotation layers on top.
  - Keep a clean `MediaRasterFrame` union (`bitmap` | `scalar16` | `multiband`) so future 16-bit medical or multispectral remote-sensing images plug directly into Tier B without changing Konva or annotation code.

### 4. Client-Side Progressive Large-Image Fallback & Adaptive 3D Point Budget (Phase 3)

- **Progressive BigTIFF / COG HTTP Range Fallback (`stage/clientTileFallback.worker.ts`)**:
  - When a large image is in `pyramid-pending` or `pyramid-failed` state (and the original asset supports HTTP `Range` requests and is a tiled TIFF/COG/GeoTIFF), allow the worker to parse the TIFF IFD/SubIFD `TileOffsets`/`TileByteCounts` via small range requests, decode only visible viewport tiles (using a small scoped WASM or pure-TS TIFF/Deflate/ZSTD decoder), convert to `ImageBitmap`, and persist tiles into OPFS (`image-tiles-v1`).
  - As soon as the server `aap-image-pyramid/v1` becomes ready, switch smoothly back to the canonical server pyramid without disturbing annotations.
- **3D Point Cloud Adaptive Point Budget & Streaming Readiness**:
  - Replace the static WebGL2 400k orbit-drop heuristic (`PointCloudScene.ts:46-47,691-702`) with a **GPU/frame-time feedback `Auto Point Budget`** (measuring rolling frame duration over 10 frames and smoothly adjusting rendered point stride / draw count to hold target interactive FPS, plus a `Manual` budget override slider in `ViewportDisplayHeader`).
  - Support HTTP `Range` header/body prefetch in `pointCloudAssetCache.ts` for episode lookahead frames and define a versioned chunked/octree point-cloud manifest contract (`aap-pointcloud-lod/v1` — design ADR first, separate backend implementation) for scans exceeding single-file memory limits (>10M points).

## Staged execution plan

| Phase              | Slice                                               | Primary files                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                            | Acceptance criteria                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                    |
| ------------------ | --------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| **Phase 0 (Done)** | Cross-modal budget coordinator & OPFS worker cache  | `stage/shared/rasterResourceCoordinator.ts`, `stage/shared/workbenchMediaBudget.ts`, `utils/opfsCacheEngine.ts`, `utils/opfsCache.worker.ts`, `utils/opfsBinaryCache.ts`, `utils/verifiedAssetCache.ts`, `stage/imageTileScheduler.ts`, `stage/videoByteLru.ts`, `stage/useVideoChunkDecoder.ts`, `stages/three-d/pointCloudAssetCache.ts`                                                                                                                                                                                                                               | (1) `RasterResourceCoordinator` tracks cross-modal categories (`video-chunk-bytes`, `video-decoded-bitmap`, `pointcloud-geometry`, `pointcloud-neighbor-geometry`, `pointcloud-camera-texture`) with split RAM/VRAM accounting; `workbenchMediaBudget.ts` registers external evictors for 3D point-cloud and video bitmap caches. (2) OPFS worker cache (`createSyncAccessHandle` + LRU quota pruning + memory fallback) caches verified pyramid tiles under `image-tiles-v1` and clears on auth user change. (3) Unit tests verify RAM/VRAM split, pressure eviction, quota LRU, namespace isolation, and fallback.                                                                                                                                                                                   |
| **Phase 1 (Done)** | Off-main-thread Video WebCodecs worker & fast scrub | `stage/videoDecode.worker.ts`, `stage/videoDecodeWorkerClient.ts`, `stage/videoDecodeWorkerClient.test.ts`, `stage/useVideoChunkDecoder.ts`, `stage/useVideoPreciseFrame.ts`, `stage/useVideoFramePreview.ts`, `stage/useVideoPlaybackController.ts`                                                                                                                                                                                                                                                                                                                     | (1) `videoDecode.worker.ts` runs chunk caching, optional SHA-256 verification, `buildGopPlan` slicing, `VideoGopDecoderSession`, and `VideoFrame → ImageBitmap` conversion off the main thread, transferring `ImageBitmap` zero-copy with automatic disposal on abort/stale arrival and seamless main-thread fallback. (2) Verified video chunks persist in OPFS (`video-chunks-v1`) and register RAM chunk bytes with `workbenchMediaBudget`. (3) Low-priority IDR keyframe hover-preview decoder provides local timeline thumbnails when server thumbnails return 400/404.                                                                                                                                                                                                                           |
| **Phase 2 (Done)** | Isolated media visual enhancement & CLAHE pass      | `stage/ImageStage.module.css`, `stage/ImageStage.tsx`, `stage/KonvaImageTileLayer.tsx`, `stage/VideoKonvaMediaLayer.tsx`, `stage/VideoKonvaStage.tsx`, `stages/three-d/CameraProjectionView.tsx`, `stage/shared/mediaImageEnhancer.ts`, `shell/workbenchDisplayControls.tsx`                                                                                                                                                                                                                                                                                             | (1) `.root` CSS filter removed; Brightness/Contrast/Gamma/Invert/CLAHE apply strictly to base media layers (`bg`, `image-tiles`, `media-bg`, `<video>`, and 3D camera CLAHE canvas) while vector annotations, masks, handles, and UI chrome remain untouched (verified live with Invert & CLAHE screenshots). (2) Real-time viewport-scoped bilinear tile-grid CLAHE (`4×4 / 8×8 / 12×12`, clip limit `1.0–6.0`) and Gamma (`0.4–2.5`) run cleanly with CORS fallback. (3) `MediaRasterFrame` union (`bitmap` / `scalar16` / `multiband`) and windowing/stretch renderer unit-tested.                                                                                                                                                                                                                  |
| **Phase 3 (Done)** | Client BigTIFF/COG fallback & 3D Auto Point Budget  | `stage/clientTiffRangeParser.ts`, `stage/clientTiffRangeParser.test.ts`, `stage/clientTileFallback.worker.ts`, `stage/clientTileFallback.ts`, `stage/imagePyramid.ts`, `stage/useWorkbenchImageSource.ts`, `stage/useImageTileScheduler.ts`, `stages/three-d/rendering/autoPointBudget.ts`, `stages/three-d/rendering/autoPointBudget.test.ts`, `stages/three-d/PointCloudScene.ts`, `shell/ViewportDisplayHeader.tsx`, `shell/workbenchDisplayControls.tsx`, `stages/three-d/useThreeDDisplayControls.tsx`, [ADR-0208](../../adr/0208-point-cloud-chunked-lod-manifest.md) | (1) Zero-dependency Classic TIFF & BigTIFF HTTP 206 Range IFD/SubIFD parser and tile worker decode visible uncompressed/Deflate/JPEG/WebP tiles (cached in OPFS `image-tiles-v1`) when server `aap-image-pyramid/v1` is `pyramid-pending` or `pyramid-failed`, switching seamlessly back once server pyramid becomes ready. (2) 3D `AutoPointBudgetController` measures 10-frame rolling frame duration with `[14ms, 26ms]` hysteresis to dynamically adapt strided point budget across both WebGL2 and WebGPU paths, paired with `自动自适应 / 手动上限` (`25万 / 50万 / 100万 / 300万`) controls in the `点云点大小` popover. (3) Chunked 3D octree manifest contract (`aap-pointcloud-lod/v1`) documented in [ADR-0208](../../adr/0208-point-cloud-chunked-lod-manifest.md) prior to any backend work. |

## Open items

1. **OPFS quota policy on shared/managed annotation workstations**: Confirm default cap (`min(2 GiB, 20% quota)` vs. lower cap on low-disk machines) and whether to expose a manual "清理本地媒体缓存" button in Workbench Settings.
2. **Client-side BigTIFF/ZSTD codec dependency**: Confirm whether Phase 3 should use a minimal audited JS/WASM TIFF/ZSTD package (e.g., `geotiff` + optional zstd WASM) or gate client-side fallback strictly to uncompressed/Deflate/JPEG/WebP-in-TIFF first to minimize bundle weight.
3. **3D octree/chunked backend priority**: Confirm expected max single-frame point count in target datasets (if <5M points per frame, Phase 3 `Auto Point Budget` + HTTP Range prefetch suffices and server-side octree tiling can stay deferred).
4. **ADR authorship**: Phase 0 (unified cross-modal media budget + OPFS cache) and Phase 2 (isolated GPU media enhancement layer) warrant short ADRs in `docs/adr/` once implementation begins.

## Verification

At each phase boundary:

- Unit & contract suites: `pnpm --filter web test` covering OPFS cache quota/fallback, worker message cancellation/generation guards, `ImageBitmap`/`VideoFrame` disposal, and isolated enhancement parameter validation.
- Real-browser qualification & performance verification: follow `.agents/skills/yoao-renderer-validation/SKILL.md` on a real browser and device, measuring main-thread frame time, decode latency, memory footprint (`performance.memory` / coordinator telemetry), and device-loss/fallback paths before declaring any speedup.
- Visual check: `agent-browser` inspection verifying that brightness/contrast/CLAHE adjustments never tint annotations or UI chrome.
- Final hygiene: `git diff --check`, ADRs in `docs/adr/`, developer/user documentation in `YOAO-Labs/YOAO-Docs`, and `CHANGELOG.md` entries upon completion.

## Outcome

- Landed commits: `ff40837a5` (Phase 0), `19084e2f5` (Phase 1), `63b16a6db` (Phase 2), `8734d6411` (Phase 3) on `dev`
- Release milestone: Not yet determined
- User documentation: `YOAO-Labs/YOAO-Docs@eb74956` (`user-guide/workbench/index.md`, `pointcloud-view.md`, `pointcloud-projection.md`, `video-playback.md`, `settings.md`, `user-guide/reference/settings.md`)
- Developer documentation: `YOAO-Labs/YOAO-Docs@eb74956` (`dev/concepts/raster-resource-coordination.md`, `image-pyramid-assets.md`, `video-annotation-workbench.md`, `dev/reference/video-frame-service.md`, `point-cloud-data-model.md`)
- ADR: `docs/adr/0208-point-cloud-chunked-lod-manifest.md`
- CHANGELOG: Unreleased `Added` and `Changed` entries added
- Remaining work: Server-side `aap-pointcloud-lod/v1` chunked octree builder per ADR-0208 deferred until datasets exceed single-file memory thresholds (>10M points/frame).
