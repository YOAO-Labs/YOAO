---
name: yoao-renderer-validation
description: Measure or verify YOAO unified WebGPU, point-cloud LOD and scene playback, raster-mask acceleration or precise-video rendering. Distinguish benchmark results from real workbench and hardware evidence.
---

# Renderer qualification

Use the existing harness for the requested subsystem. Record actual hardware, browser, graphics backend, viewport/DPR, fixture, and source revision. Host hardware hints are a starting point; verify the browser's real adapter and fallback status.

## Unified WebGPU

Check `apps/web/src/pages/Workbench/engine-gpu/unifiedGpuExperiment.ts`. The `unifiedGpu` query overrides browser storage, then `workbenchLocalDefaults.ts` supplies the default. Record the requested mode and the observed backend separately.

- `pnpm --dir apps/web gpu:unified-bench` measures synthetic components. `--smoke` and `--smoke --build-only` leave `passed` null. See the [unified engine report](../../../docs/research/53-unified-webgpu-engine-qualification.md) for prior measurements.
- Run `pnpm --dir apps/web gpu:unified-bench --workbench` separately with an authorized isolated `UNIFIED_GPU_WORKBENCH_URL` containing `/annotate` and `UNIFIED_GPU_WORKBENCH_KIND=image|video|pointcloud`. Keep optional `UNIFIED_GPU_WORKBENCH_STORAGE_STATE` private. Verify the diagnostic elements are present in the target build. `measurementValid` checks for errors and a stable backend. Inspect `hardwareWebGpuObserved`, fallback and any dense-image `denseGate` independently.

## Point clouds

For strict functional qualification, run the `workbench-pointcloud-edit.spec.ts` and `workbench-pointcloud-playback.spec.ts` tests in [Web E2E](../../../apps/web/e2e/README.md) with `PLAYWRIGHT_POINTCLOUD_WEBGPU=1` and `--project=pointcloud` through the isolated E2E mode. Check `actualBackend` in `stages/three-d/rendering/pointCloudRenderer.ts`. Both WebGPU and WebGL fallback use the same renderer class.

Set `POINTCLOUD_BENCH_BASE_URL`, `POINTCLOUD_BENCH_PROJECT_ID` and `POINTCLOUD_BENCH_TASK_ID` for an authorized disposable scene with camera RGB. Check the frame range and camera profiles first.

- Run `pnpm --dir apps/web pointcloud:renderer-bench` to compare renderer modes. The harness temporarily enables camera colorization and can create a box. Set `POINTCLOUD_BENCH_COLD_FRAMES` to available absolute scene indices. Start on a different frame and avoid consecutive seeks to the same task. The harness uses the scene timeline API to resolve each task and its immediate available neighbor, then enters the zero-based offset in the playback dock and presses Enter.
- For continuous playback, replay and jumps use `pnpm --dir apps/web pointcloud:renderer-bench --scenario scene-playback`. The default rate is 6 fps. Select a supported dock option with `POINTCLOUD_BENCH_PLAYBACK_RATE`. Use `POINTCLOUD_BENCH_CAMERA_PROFILES=collapsed` for fixtures without six visible cameras. Check matched versus expected transitions separately from successful completion.

Use the gates in `apps/web/scripts/benchmark-pointcloud-renderer.mjs`. Renderer timing begins at the target task's history update. The existing `clickToHistoryUpdateMs` field measures Enter to navigation, including intentional settling. Require matching displayed task, frame and RGB resource before accepting a sample.

Separate cold, adjacent, and fully warm samples. A warm label alone is insufficient: all relevant cache stages must report hits. Report sample counts, absolute latency and qualified relative gains. Compare tri-view first-open and reopen as separate cases.

For chunked LOD, inspect `pointCloudAssetCache.ts` and `PointCloudScene.ts` under `apps/web/src/pages/Workbench/stages/three-d/`. Keep chunk reads bound to the authenticated task, source content ID and SHA. Measure the first usable root separately from view-dependent refinement. Exercise cancellation or a superseded scene before accepting a late geometry update.

For pipeline preparation, inspect `PointCloudTriViewPass.ts`, `PointCloudScene.ts`, and `usePointCloudScene.ts`. Compilation must use real geometry and the six-plane clipping topology, deduplicate per generation, suppress pending tri-view draws, and invalidate after completion. Preserve the single renderer owner.

The historical [macOS report](../../../docs/research/25-macos-webgpu-performance.md) contains prior evidence, not current certification. In particular, short Safari success did not establish long-sequence reliability. For hangs, trace fetch, decode Worker, abort and geometry submission before attributing a renderer failure.

Probe `navigator.gpu` from the same secure application origin and launch configuration as the qualification run; `about:blank` is not valid adapter evidence. Record the browser-reported vendor/architecture and `isFallbackAdapter` when exposed. A missing/null fallback field or a capable feature set does not prove hardware rendering by itself.

Keep rendered inputs and evaluation ground truth distinct. XYZ-only display PCD is not automatically raw LiDAR model input; preserve the real feature layout, coordinate/calibration, pose and sweep provenance when that path is in scope. Interpolated display frames do not create new RGB ground truth or temporal samples, and multiple camera views are not independent time observations. Async geometry and displayed metrics must belong to the same scene/generation.

## Raster masks and precise video

Read [mask and video checks](references/mask-video.md) only for those subsystems.

## Reporting

Report measured results and unresolved boundaries separately. Scope any device-loss test to a dedicated test browser; do not kill the user's browser or exhaust physical memory. Verify fallback restores data and releases the old renderer/resources.

Keep the maintained report under `docs/research/` when requested, with its index entry. Keep raw JSON, traces, recordings and temporary harnesses outside tracked output. Preserve requested reports and failure evidence, then remove this run's temporary artifacts.
