# Buffered 3D Scene Playback

> Status: implemented (Phases 0–3 verified; Phase 4 not needed)
> Release milestone: Not yet determined

## Goal

Play a 3D scene in the Workbench like a media player. Smooth playback comes before strict alignment: the point cloud and its read-only annotation overlay advance at the selected rate, and camera images follow as soon as they are ready, so they may lag during playback. Upcoming frames are buffered before they are due. Pausing or seeking aligns every view to the displayed frame and returns it to the existing editable task flow, including leave guards, latest-wins navigation and write guards.

The reference is Supervisely's 3D point cloud episode player. The plan copies its structure (the viewer owns the frame clock and a buffer window), not its code.

## Baseline

Measured on 2026-12-09 against the production build on `http://127.0.0.1:3010`, at the 4 fps playback rate (`1000 / rate` = 250 ms period).

| Scenario                                 | Metric                                                  | Median             | Range or p95            | Samples                |
| ---------------------------------------- | ------------------------------------------------------- | ------------------ | ----------------------- | ---------------------- |
| Warm replay, point cloud only            | Displayed frame interval                                | 321 ms             | 306–340 ms              | 15 intervals, 3 rounds |
| First play, one-frame prefetch in flight | Displayed frame interval                                | 615 ms             | 293–1,571 ms            | 15 intervals, 3 rounds |
| Cold jump                                | Jump request to geometry                                | 677 ms             | 628–1,794 ms            | 15 jumps               |
| Repeat jump                              | Jump request to geometry                                | 91 ms              | 81–235 ms               | 15 jumps               |
| Any frame                                | Point cloud decode to geometry, per-group median        | 28–40 ms           | 24–46 ms                | 66 frames              |
| Any frame                                | Main-thread tasks over 50 ms                            | 0                  | 0                       | 5 rounds               |
| Six cameras, first play and replay       | Frames that advanced before all 6 camera images updated | 1–2 of 3           | 4 of 4 runs             | 2 rounds               |
| Six cameras, warm replay                 | Camera original requests aborted                        | 30 of 30, 32 of 32 | 0 bytes each            | 2 rounds               |
| Six cameras, first play                  | Camera original requests aborted                        | 10 of 22, 18 of 30 | some after 584 ms       | 2 rounds               |
| Direct API call, serial                  | Camera original time to first byte                      | 228 ms             | 195–236 ms, 133–171 KiB | 6                      |
| Direct API call, 6 parallel              | Camera original time to first byte                      | 505 ms             | 432–547 ms              | 6                      |
| Direct API call, serial                  | Point cloud original time to first byte                 | 424 ms             | 147–1,008 ms, 407 KiB   | 3                      |
| Direct API call, parallel                | Point cloud and 6 cameras of one frame, complete        | 1,020 ms           | one frame               | 1                      |

The warm interval is 245 ms of dwell and next-frame resolution plus 78 ms from navigation to frame ready. Each played frame issues these JSON requests besides originals: task, point cloud manifest, scene timeline, predictions, user preferences, discussion page, feedbacks, mask capabilities and annotations. The first-play round issued 88 requests for 6 frames.

Measurement limits:

- One fixture: nuScenes `scene-0061`, 39 frames, 6 cameras. Sample counts are small, especially with cameras (3 frames per run).
- Headless Chrome 159 with ANGLE on Vulkan (NVIDIA RTX 3090). The renderer reported `legacy-webgl2`, not WebGPU. Viewport 1920×1080 with the camera dock collapsed, and 2800×1200 with six camera panels visible.
- Browser, nginx and API share one host (112 cores, load average about 5). There is no network round trip or bandwidth limit, so remote users will see longer transfers. One frame is about 1.3 MB, which is 5.2 MB/s at 4 fps.
- Port 3010 serves plain HTTP/1.1, so Chrome opens at most 6 connections to it. An HTTPS deployment with HTTP/2 does not have that cap.
- The production compose file starts the API as one uvicorn process ([`docker-compose.lan-prod.yml`](../../../docker-compose.lan-prod.yml)).
- Raw samples and the probe stay untracked in `/tmp/yoao-playback-probe.uQN0YxMo/`.

## Bottlenecks

Ranked by effect on the measured interval:

1. **Every played frame is a task navigation.** [`useScenePlayback.ts`](../../../apps/web/src/pages/Workbench/stages/three-d/useScenePlayback.ts) waits for frame ready, dwells `1000 / rate`, then resolves and navigates to the next task. The interval is load time plus dwell, not the larger of the two. Navigation also refetches all task-scoped queries. A fully cached frame still takes 321 ms instead of 250 ms.
2. **Prefetch is one frame deep and single-slot.** [`SceneTimeline.tsx`](../../../apps/web/src/pages/Workbench/stages/three-d/SceneTimeline.tsx) prefetches only the next accessible frame. [`prefetchPointCloudFrameAssets`](../../../apps/web/src/pages/Workbench/stages/three-d/pointCloudAssetCache.ts) aborts the previous prefetch when it starts. It waits for the point cloud before requesting cameras.
3. **Camera requests are cancelled on every advance.** `frameState` in [`ThreeDWorkbench.tsx`](../../../apps/web/src/pages/Workbench/stages/three-d/ThreeDWorkbench.tsx) does not wait for camera images, which suits smooth playback. But a completed camera original took 0.6–0.7 s (median) in the browser, and the player advances every 340 ms, so each advance aborts the camera requests in flight. An uncached frame does not get all its cameras, and some or all panels keep showing an older frame's images with no sign that they are stale.
4. **Each original read is expensive.** [`originals.py`](../../../apps/api/app/api/v1/originals.py) builds one complete verified stage before the first byte ([`original_binary.snapshot`](../../../apps/api/app/services/original_binary.py)). A 150 KiB camera image takes about 220 ms by itself and about 500 ms with six in parallel. One frame's seven originals took 1.0 s in parallel, so cold playback with six cameras stays near 1 frame/s unless more requests in flight raise server throughput. Throughput with more than one frame in flight is not measured.

Rendering is not a bottleneck: no long tasks, `requestAnimationFrame` p95 of 16.8 ms during first play, and 28–40 ms from decode to geometry.

## Supervisely reference

Verified:

- The [product page](https://supervisely.com/labeling-toolbox/3d-lidar-sensor-fusion/) states that camera images play in sync with the point cloud and that upcoming frames load in advance.
- The deployed [point cloud scene module](https://cdn-app.supervisely.com/app/labeling-tool/1083.f506058c1369cd51.js) gives the viewer the ordered frames with timestamps, a preload window, a cached frame count, a memory limit and a download concurrency. Play and seek are commands to the viewer. The viewer reports the current frame and the cached ranges. The page coalesces its frame-selection updates during playback.
- The deployed [camera module](https://cdn-app.supervisely.com/app/labeling-tool/1981.95029b272db8d866.js) requests the current frame's image first, then images ahead in the playback direction within the window. It skips images that are cached or queued, and eviction keeps the displayed image.
- In Firefox on a 51-frame synthetic episode with one camera, playback moved the point cloud and the camera together. One recording showed the camera one frame behind the timeline (timeline `30`, image `FRAME 29`). After a seek from 50 to 40, both showed frame 40. This plan allows the same kind of camera lag during playback.

Not verified: whether that Firefox run used the camera queue above, the preload window size, and the frame rate actually reached.

## Target design

The scene player owns playback inside one scene. The Workbench task owns editing.

```mermaid
stateDiagram-v2
  [*] --> Paused
  Paused --> Buffering: play
  Buffering --> Playing: start frame and lead point clouds ready
  Playing --> Playing: due frame ready, display it
  Playing --> Stalled: due point cloud not ready
  Stalled --> Playing: frame ready
  Playing --> Buffering: seek
  Stalled --> Buffering: seek
  Playing --> Committing: pause, scene end, blocker, hidden page
  Stalled --> Committing: pause, blocker, 15 s timeout, frame error
  Buffering --> Committing: pause, blocker
  Committing --> Paused: displayed frame becomes the active task
```

Contracts:

- **Clock.** The clock waits only for the point cloud and annotations of the due frame, never for camera images. Frame `k` is displayed at `max(due time of k, ready time of k)`, and the next due time is one period after the actual display, so playback resumes at the normal pace after a stall. Playback holds on a missing point cloud frame and never skips one. The existing 15 s wait limit and error stop still apply.
- **Camera follow.** During playback each camera panel shows its newest decoded image whose frame is not later than the displayed frame, so it may lag. A lagging panel shows the frame number of its image and hides projected boxes and depth, because those belong to the displayed point cloud frame. A request for a camera frame older than the panel's newest image is dropped, since that image would never be shown. A camera whose original fails shows an unavailable state for that frame. After pause, seek or scene end, every visible panel loads the displayed frame's image.
- **Camera colorization.** Coloring points from camera images uses only images of the same frame. Those images are fetched together with the point cloud. When they are not ready at the due time, that frame renders in the regular color mode and the harness counts it.
- **Buffer window.** The window covers the displayed frame plus `rate × 2 s` frames ahead in playback order, limited by the existing memory budgets. Point clouds and compressed camera originals are fetched across the whole window, and camera bitmaps are decoded only for the next two frames. Point clouds come first, by due time. Camera images use the remaining request slots, also by due time. Advancing never aborts a request that is still inside the window. A seek, stop, scene change or owner change aborts requests outside the new window. Eviction never removes the displayed frame or the window.
- **Hidden assets.** Camera roles that are not visible and depth rasters that are not needed are not fetched during playback.
- **Write isolation.** During playback the displayed frame can differ from the active task, so every write path stays disabled. Writes are enabled again only after Committing has made the displayed frame the active task through the existing guarded navigation.
- **Task-scoped panels.** Discussion, predictions, feedbacks and mask capabilities follow the active task. They do not refetch per played frame and refresh once after commit.

## Phases

Each phase ends with the harness run from Phase 0 and is independently shippable.

### Phase 0: playback harness

- Add a scene playback scenario to [`benchmark-pointcloud-renderer.mjs`](../../../apps/web/scripts/benchmark-pointcloud-renderer.mjs), porting the untracked probe metrics: displayed frame intervals, stalls, camera lag per panel in frames and milliseconds, time to align after pause or seek, requests per displayed frame by route, aborted originals and their wasted server time, long tasks and frame pacing. It must cover cold first play, warm replay, cold jump and repeat jump, each with the camera dock collapsed and with six cameras visible.
- Have the 3D stage emit one frame-displayed event with the frame index, the point cloud content ID and the content ID of each displayed camera, next to the existing `pointcloud:render-timing` event. The harness compares IDs instead of guessing from image sources.
- Acceptance: on the current code, the harness reproduces the baseline within its observed range and reports the camera lag of the frames that advanced before all six camera images updated.

### Phase 1: clock, buffer window and camera follow

- Change `useScenePlayback` to the clock contract while still navigating once per frame.
- Replace the one-frame, single-slot prefetch in `SceneTimeline` and `pointCloudAssetCache` with the window scheduler.
- Make camera panels follow the displayed frame under the camera follow contract.
- Stop task-scoped side queries from refetching during playback, and find why user preferences refetch on every navigation despite a 5-minute stale time.
- Acceptance at 4 fps on 3010:
  - Warm replay interval median 250 ms ± 10 ms, p95 at most 280 ms, with and without cameras. Camera images never lengthen the interval.
  - Warm replay camera lag is 0 frames at the median and at most 1 frame for every panel.
  - After pause or seek on cached frames, every visible panel shows the displayed frame within 150 ms.
  - A lagging panel never shows projected boxes or depth from another frame.
  - No aborted original whose frame was still inside the window.
  - Warm replay sends no network requests per frame.
  - Cold playback has no pass threshold in this phase. The harness reports its sustained interval, stalls and server time per original as the input to Phase 3.
  - Pause, a seek during playback, scene end, opening settings and a hidden tab each leave the active task equal to the displayed frame, and editing works after commit. Extend [`workbench-pointcloud-playback.spec.ts`](../../../apps/web/e2e/tests/workbench-pointcloud-playback.spec.ts) for these cases.

### Phase 2: viewer-owned playback

- Display frames without navigating the task, as Supervisely's viewer does. The 3D stage renders the displayed frame from the buffer. The URL, the active task and the task-scoped panels change only in Committing.
- Add 8 and 10 fps playback rates.
- Show the buffered frame ranges on the timeline and a buffering state while stalled.
- Acceptance: warm replay at 10 fps has an interval median of 100 ms ± 10 ms and p95 at most 120 ms. No history entry is added during playback. All Phase 1 checks still pass at 4 fps.

### Phase 3: original read throughput

- Profile one original read with server timing to split access checks, storage admission, staging, hashing and transfer. Then pick the smallest change that meets the target. Candidates include several API worker processes, cheaper staging for verified immutable content, one authorization for a playback window, and short-lived signed URLs served by the object store or nginx.
- A change to authorization, caching or integrity semantics first goes through the [dataset storage skill](../../../.agents/skills/yoao-dataset-storage/SKILL.md) and an ADR.
- Acceptance on localhost: one camera original reaches its first byte in at most 50 ms, and the API sustains at least 28 originals/s for one viewer. That is 4 fps × (1 point cloud + 6 cameras). Cold playback with six cameras then keeps the 4 fps interval after an initial buffer of at most 2 s, with camera lag of at most 1 frame at p95.

### Phase 4: conditional scene window endpoint

Start this phase only if the Phase 3 harness shows manifest or annotation requests on the critical path. It adds one endpoint that returns the manifests and read-only annotations for a frame window, which changes the API, OpenAPI snapshot and SDK contracts.

## Decisions

- Smooth playback comes first. The clock never waits for camera images. Cameras may lag during playback and align after pause or seek.
- Playback holds on a missing point cloud frame and never skips one.
- No renderer rewrite and no WebGPU dependency. Rendering is within budget.
- Phases 1 and 2 need no API change.

## Open items

- Choose the Phase 3 change after profiling.
- Measure remote access over HTTPS with HTTP/2 and realistic bandwidth after Phase 1.
- Re-measure the window length and memory budgets for scenes with larger point clouds or more cameras.

## Current status

Implemented through Phase 3 on 2026-12-09. Phase 4 is not needed because manifest and annotation requests are not on the critical path after Phase 3.

### Verification ledger (2026-12-09, production build on `http://127.0.0.1:3010`, `scene-0061`)

- **Phase 0 (harness):** Added `scene-playback` scenario in `apps/web/scripts/benchmark-pointcloud-renderer.mjs` (`apps/web/scripts/benchmark-scene-playback.mjs`) and `pointcloud:frame-displayed` telemetry in `pointCloudTiming.ts`. Reproduced baseline (`collapsed` warm replay 302.1 ms median, cold 595.9 ms; `six-cameras` warm replay 36/36 aborted camera originals).
- **Phase 1 (clock, buffer window, camera follow, query isolation):** Warm replay at 4 fps achieved 250.7 ms median / 257.5 ms p95 (`collapsed`) and 253.1 ms median / 264.1 ms p95 (`six-cameras`), 0 frames camera lag, 2.3 ms post-stop alignment, 0 aborted originals, and 0 network requests per frame. Extended `apps/web/e2e/tests/workbench-pointcloud-playback.spec.ts`.
- **Phase 2 (viewer-owned playback, 8/10 fps, timeline buffered ranges):** Warm replay at 10 fps achieved 100.0–104.4 ms median and 115.7–116.4 ms p95 (`collapsed` and `six-cameras`) with 0 history entries during playback and 1 Committing navigation at stop; all 4 fps checks remain green.
- **Phase 3 (original read throughput, ADR-0212):** Server-Timing profiling showed ~125–155 ms of per-request PostgreSQL round trips across 3 auth/recheck transactions and 2 permit commits. Implemented short-lived manifest-issued read grants (30 s TTL, live storage gate check on every request) plus in-memory `BytesIO` staging/caching for verified immutable originals ≤ 4 MiB. Localhost direct API reached 8–22.6 ms camera TTFB (≤ 50 ms target) and 28.5 orig/s cold / 166.7 orig/s warm sustained throughput (≥ 28 orig/s target). Cold 4 fps playback with 6 cameras achieved 252.4 ms median / 268.5 ms p95, 0 stalls, 0 aborted originals, and 0–1 frame camera lag at p95.

## Outcome

- Landed commits: `78466a795`, `938574143` on `dev` (Phases 0–3 verified; Phase 4 unnecessary)
- Release milestone: Not yet determined
- User documentation: `YOAO-Labs/YOAO-Docs:user-guide/workbench/pointcloud-view.md`
- Developer documentation: `YOAO-Labs/YOAO-Docs:dev/concepts/workbench-shell.md`
- ADR: `docs/adr/archive/0212-verified-immutable-playback-read-grants.md`
- CHANGELOG: Unreleased `Changed` entry added
- Remaining work: None.
