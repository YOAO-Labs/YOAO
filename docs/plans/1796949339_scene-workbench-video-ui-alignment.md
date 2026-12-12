# Scene-Mode Workbenches (3D & Image) Alignment with Video Workbench UI Language

> Status: awaiting approval
> Release milestone: Not yet determined

## Goal

Unify the temporal annotation UI language across **Video**, **3D Scene**, and **Image Scene** workbenches so annotators learn **one** coherent mental model for timeline navigation, track context, right-sidebar track management, top-bar chrome, and temporal shortcuts — instead of three divergent interfaces — **without erasing the real data-model boundaries** between Video (1 Task = N compact frames) and Scene modes (N Tasks = N materialized frames with independent status/locks).

Crucially, the repository already shares `WorkbenchDockWorkspace` (`dockview-react`), `ViewportDisplayHeader`, `PlaybackDock`, and `PlaybackTimeline`. Rather than rewriting stages, this plan closes the exact structural seams, missing wirings, and shortcut conflicts audited between `Video`, `3D Scene`, and `Image Scene`.

## Scope

In scope:

- **Shared `TrackContextBar` strip**: Extract a reusable single-row temporal track/frame context bar (`h-(--sc-ctrl-h-sm)`) beneath `ViewportDisplayHeader` and mount it across Video, 3D Scene, and Image Scene with modality-faithful adapters.
- **`PlaybackDock` & `PlaybackTimeline` parity**: Wire `commands.selectObject`, `commands.setLoop`, `class` breakdown lanes, real `trackId` in `ImagePlaybackDock`, and local-preview-then-commit playback (`onDisplayPlaybackFrame`) in Image Scene so all three docks behave identically.
- **Right & left sidebar unification (`Inspector`, `TaskQueue`, `ClassPalette`)**:
  - Stop dropping `track_id`, `scene_track_id`, and `temporal_role` in `annotationToBox`.
  - Render `#N` track badges, `temporal_role` chips, a collapsible **`轨迹` (`SceneTracksSection`)**, and **`全部 / 当前帧`** filtering in `AIInspectorPanel` for 3D Scene and Image Scene — matching Video's `AI 待审 / 人工 / 轨迹` three-section hierarchy.
  - Add scene grouping / `F{n}` frame badges in `TaskQueuePanel` for scene projects and fix the Video `ClassPalette` tool-header bug (`buildWorkbenchLayoutProps.tsx:465-480`).
- **Top chrome cleanup (`Topbar`, `ViewportDisplayHeader`, `StatusBar`)**:
  - Move `ThreeDViewportStatus` telemetry out of `ViewportDisplayHeader.trailingSlot` (where it starves pinned 3D display controls) into `StatusBar` so `trailingSlot` holds strictly viewport navigation controls across all three modes.
  - Surface `scene_name` + `F{frame}/{total}` context consistently in `Topbar`; wire real 2D neighbor ghost boxes for Image Scene (`neighborOverlay`) and hide it on non-scene images; fix `gridOverlay` / dead placeholder specs in `viewportDisplayRegistry.ts`.
- **Temporal shortcut unification & conflict fixes**:
  - Fix `Space` tap-to-play / hold-to-pan in Image Scene, fix stale `[data-scene-timeline]` DOM guards, resolve `[` / `]` and `Shift+←/→` vs. `Alt+←/→` inversions, unify `Home`/`End` fallback in Video, and add `Tab` / `` ` `` object cycling in 3D Scene.

Out of scope:

- Replacing `WorkbenchDockWorkspace` (`dockview-react`) or the 3D shared single-canvas scissor architecture (ADR-0070/0072).
- Converting 3D Scene or Image Scene backend storage into single-task compact video tracks (N Tasks = N frames with per-task locks, review states, and batch visibility remains authoritative).
- Backend `SceneTrack` ledger (`split`/`merge`/`mark_absent`/`revert`) or async cross-frame jobs for 2D Image Scenes (optional future backend follow-up; tracked cleanly as an explicit non-goal in Phases 0–4 and separated into an optional Phase 5 note).
- Backend `conflict_policy: "overwrite"` for 3D cross-frame jobs (owned by [1796949338_cross-frame-overwrite-policy.md](archive/1796949338_cross-frame-overwrite-policy.md)).

## Hard architectural guardrails (boundaries that MUST NOT be blurred)

UI alignment unifies **layout, naming, visual grammar, and interaction rhythm**, while keeping genuine semantic differences explicit and honest:

1. **Task & lock ownership**: Video edits one `Task` (or video segment lease) across all frames; 3D/Image Scene edits one `Task` per frame. Scene timelines MUST keep the task-status lane (`unavailable` / `missing` / `completed` / `review`) and read-only playback (`sceneWriteBlocked` until pause + lock commit) visible rather than hiding frame lock boundaries.
2. **Track materialization**: Video interpolates intermediate frames client-side from compact `keyframes[]` + `outside[]`; 3D Scene materializes per-frame `box_3d` rows linked to `SceneTrack` (`temporal_role: keyframe | derived | sample`, `SceneTrackInterval`, reversible `SceneTrackOperation`); Image Scene currently links per-frame 2D annotations by `track_id` (`temporal_role: sample`, no `SceneTrack` table). Each `TrackContextBar` adapter exposes only the actions actually backed by its data model — no disabled fake buttons.

## Baseline gap audit

Audited from `apps/web/src/pages/Workbench/` on 2026-12-11.

| Surface                                             | Video (reference language)                                                                                                                                                                           | 3D Scene (current divergence)                                                                                                                                                                                                                                        | Image Scene (current divergence)                                                                                                                                                                                                                                                                 |
| --------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| **Bottom `PlaybackDock` & `PlaybackTimeline`**      | `PlaybackDock` + `useVideoPlaybackDockModel` (`VideoKonvaStage.tsx:3424`): `selectObject`, `setLoop` (`LoopControls`), `class` + `object` + `density` + `range` + `markers` lanes, empty `trailing`. | Uses shared `PlaybackDock` + `useScenePlaybackDockModel`, but omits `selectObject` & `setLoop` (`useScenePlaybackDockModel.ts:853-886`), emits no `class` lanes (`"暂无类别"`), bolts `播目标`/`质检`/`跨帧任务` onto `trailing` (`ThreeDPlaybackDock.tsx:178-259`). | Uses `ImagePlaybackDock.tsx:35-104`, but **hardcodes `trackId: null` (`:68`)**, omits `selectObject`/`setLoop`/`class` lanes, and omits `onDisplayPlaybackFrame` (`:66-79`) so every playback tick runs full `selectTask` (mutating URL & clearing selection).                                   |
| **Track / Frame Context Strip**                     | Single-row `VideoTrackContextBar` (`VideoKonvaStage.tsx:3391`) with `源帧 F{n}`, `#N` + class + `shortId`, state pill, prev/next keyframe jumps, inline actions.                                     | **None.** Track info split across 3D canvas `#N` label, hover-only `ThreeDViewportStatus` tooltip, `ThreeDPsrEditPanel` (no track ID/`#N`/`temporal_role`), right-click menu, and `TrackOperationsPanel` modal.                                                      | **None.** Zero `track_id` visibility in `ImageSelectionCardContent.tsx`, `imageStageContextMenu.ts`, or `BoxListItem.tsx`; propagation hidden behind hotkey only.                                                                                                                                |
| **Right Sidebar (`Inspector`)**                     | 3 sticky sections (`AI 待审` / `人工` / `轨迹`) + `全部 / 当前帧` scope + `#N` badge + color dot + keyframe source strip + batch dock.                                                               | 2 flat sections (`AI 待审` / `人工`, current frame only); `annotationToBox` (`state/transforms.ts:206-228`) **drops `track_id`, `scene_track_id`, `temporal_role`**; no `#N` badge or scene-wide track section; 3D-only `视野内` filter.                             | Same as 3D: 2 flat sections, dropped `track_id`, no `#N` badge, no scene-wide track section.                                                                                                                                                                                                     |
| **Left Sidebar (`TaskQueue` / `ClassPalette`)**     | Flat queue; **bug**: `buildWorkbenchLayoutProps.tsx:465-480` reads `s.tool` instead of `s.videoTool` for palette header icon/label.                                                                  | Flat queue with no scene grouping or `F{n}` badge; `ClassPalette` directly clickable.                                                                                                                                                                                | Flat queue with no scene grouping or `F{n}` badge; `ClassPalette` read-only outside continuous creation.                                                                                                                                                                                         |
| **Top Chrome (`Topbar` / `ViewportDisplayHeader`)** | `trailingSlot` = `ViewportZoomControl` only; `gridOverlay` listed in registry (`viewportDisplayRegistry.ts:157`) but unhandled in `VideoKonvaStage.tsx:2622`.                                        | `trailingSlot` packs `ThreeDViewportStatus` telemetry + `ThreeDViewTrailingControls` (`ThreeDWorkbench.tsx:3059-3085`), starving pinned display controls into overflow; Undo/Redo patched via sideband bridge (`WorkbenchLayout.tsx:152`).                           | `Topbar` shows `"单图"` instead of `"单帧"` in scene mode; **`neighborOverlay` (`ImageWorkbench.tsx:386-393`) is a dead control** (never read by `ImageStage`); `Topbar` shows queue index instead of `scene_name · F{n}/{total}`.                                                               |
| **Temporal Shortcuts**                              | `Space` tap=play / hold=pan; `J/K/L`; `←/→`; `Shift+←/→`; `,/.`; `Home/End` (no fallback when unselected, contradicting cheat sheet); `O` outside.                                                   | `Space` play; `←/→` step; `Shift+←/→` propagate; `Alt+←/→` 3D nudge; `,/.` keyframe; `[/]` track bounds; `Home/End` track or scene; no `Tab`/`` ` `` object cycling.                                                                                                 | **Broken**: `Space` & `[/]` swallowed by `useWorkbenchHotkeys` before `usePlaybackShortcuts`; `Alt+←/→` propagate vs `Shift+←/→` 10px nudge (**inverted vs 3D**); `←/→` blocked when selected; `,/.` dead (`trackId: null`); stale `[data-scene-timeline]` guard (`useWorkbenchHotkeys.ts:154`). |

## Target design

### 1. Shared `TrackContextBar` (`shell/TrackContextBar.tsx`)

Generalize `VideoTrackContextBar`'s proven compact strip (`h-(--sc-ctrl-h-sm)`, flat divider, zero nested cards) into a shared presentation component driven by a typed `TrackContextBarModel`:

- **Left cluster**: Frame pill (`源帧 F{n}` for Video; `场景帧 F{n}/{total}` + optional read-only/review status pill for Scene), selected track chip (color dot, `#N`, class name, `shortId`), temporal state chip (`关键帧` / `插值帧` / `保持帧` / `目标消失` for Video; `关键帧` / `派生` / `样本` for 3D Scene; `跨帧轨迹` / `单帧` for Image Scene), and modifiers (`遮挡` / `已锁定` / `已隐藏`).
- **Middle cluster**: Prev/next jump buttons showing concrete frame targets (`< F{prev}`, `F{next} >`, matching `,` / `.` and `[` / `]`), disabled cleanly at boundaries.
- **Right cluster**: Modality-scoped inline actions:
  - **Video**: `补关键帧`, `标记消失 / 恢复显示 (O)`, `延展轨迹` (plus existing secondary review/sticky rows).
  - **3D Scene**: `延续到下帧`, `插值填充…`, `轨迹操作…` (opens `TrackOperationsPanel` directly on the selected track), and `翻转 180°` when unlocked.
  - **Image Scene**: `延续到上帧`, `延续到下帧` (and also expose both in `imageStageContextMenu.ts` right-click menu).
- **Empty/unselected state**: Collapses cleanly to the same single compact `28–30px` row showing frame badge + scene/track summary (or hides gracefully on non-scene single images).

### 2. `PlaybackDock` & `PlaybackTimeline` unification

1. **Wire `selectObject` & `setLoop` into `useScenePlaybackDockModel.ts`**:
   - Clicking an object lane or row label in `PlaybackTimeline` selects that track on the current frame (or jumps to the track's nearest frame and selects it, matching Video).
   - Enable shared `LoopControls` (`设为起点 / 设为终点 / 清除循环`) in `PlaybackTimeline` for both 3D Scene and Image Scene.
   - Express 3D's `播目标` through the same loop-range primitive (setting loop `[trackFirstFrame, trackLastFrame]` + activating object follow) so Video, 3D Scene, and Image Scene share ONE loop visual band on the Scrubber instead of ad-hoc toggles.
2. **Populate `class` breakdown lanes for Scene modes**:
   - Extend `GET /{task_id}/scene-timeline` (or aggregate per-frame class counts already available in the scene timeline window payload) to populate `kind: "class"` lanes so the `标注` tab works identically across Video, 3D Scene, and Image Scene.
3. **Fix `ImagePlaybackDock.tsx` track wiring & local-preview playback**:
   - Pass real `trackId` + `selectedTrackLabel` from the currently selected 2D annotation into `useScenePlaybackDockModel`, enabling selected track highlight, Scrubber frame markers, and `,`/`.`/`[`/`]` track jumps.
   - Adopt 3D's `onDisplayPlaybackFrame` + `committingTarget` pattern in `ImageWorkbench`: during playback, render prefetched `ImageBitmap`/cached frames from `useImageSceneMediaAdapter` locally without calling `selectTask` per tick; commit `selectTask` + reacquire `TaskLock` once on pause (`phase: "committing"`).
4. **Normalize `trailing` slot**:
   - Move 3D's `质检` and `跨帧任务` triggers to a clean, uniform right-aligned tool group (or Dockview/topbar entry), keeping transport + frame field + scrubber + rate + loop visually identical across all three modes.

### 3. Unified Right & Left Sidebars (`AIInspectorPanel`, `TaskQueuePanel`, `ClassPalette`)

1. **Preserve track identity in `Annotation` view model (`state/transforms.ts`)**:
   - Map `track_id`, `scene_track_id`, and `temporal_role` onto `Annotation` in `annotationToBox` and derive stable per-scene `#N` numbers using the shared `sceneTrackNumbers` helper for both 3D Scene and Image Scene.
2. **Unified 3-Section `AIInspectorPanel` (`AI 待审` / `人工` / `轨迹`)**:
   - In 3D Scene and Image Scene, render `#N` badge + compact `temporal_role` chip (`关键帧`/`派生`) on tracked items in `BoxListItem`.
   - Mount a shared collapsible **`轨迹` (`SceneTracksSection`)** backed by `scene-timeline`'s `data.tracks` alongside the **`全部 / 当前帧`** scope segmented control (reusing Video's `FrameFilterTabs` header!). Clicking a scene track selects it if present on the current frame or jumps to its nearest frame; 3D rows expose quick actions for `轨迹操作` (`split`/`merge`/`absent`/`terminate`) and `播目标`.
   - Keep `AI 待审` and untracked/single-frame `人工` items cleanly separated, matching Video's exact reading order.
3. **Left sidebar consistency**:
   - In `TaskQueuePanel`, when tasks belong to scenes, display a compact `F{frame_index}` frame badge and lightweight scene separator/tag (preserving virtualized single-row height and rejected-first pinning).
   - Fix `buildWorkbenchLayoutProps.tsx:465-480` so Video `ClassPalette` displays the active `s.videoTool` icon/label instead of `s.tool`.

### 4. Top Chrome & Display Header Consistency

1. **De-crowd 3D `ViewportDisplayHeader.trailingSlot`**:
   - Move `ThreeDViewportStatus` (renderer backend chip `WebGPU`/`Legacy WebGL2`, rendered point count, box/mask/neighbor counters) out of `ViewportDisplayHeader.trailingSlot` into `StatusBar` (aligned with Image/Video resolution & decode status telemetry in `StatusBar`).
   - Keep `ViewportDisplayHeader.trailingSlot` strictly for viewport navigation (`ViewportZoomControl` in Image/Video, `ThreeDViewTrailingControls` in 3D), giving 3D display controls full horizontal headroom before overflowing.
2. **Scene identity in `Topbar`**:
   - For 3D Scene and Image Scene tasks, show `scene_name` + `F{frame_index} / {sceneFrameCount}` alongside task navigation (replacing raw queue index alone), and use `"单帧 AI"` instead of `"单图"` when in Image Scene mode.
3. **Resolve dead / inconsistent `ViewportDisplayHeader` controls**:
   - **Image Scene `neighborOverlay`**: Wire `useNeighborAnnotations` ghost overlays onto `ImageStage` when `isScene && crossFrameOverlayEnabled`, and hide `neighborOverlay` (`return null`) on non-scene single images so users never see a dead control.
   - **Video `gridOverlay`**: Either implement lightweight grid overlay on `VideoKonvaStage` or remove `"video"` from `gridOverlay.surfaces` in `viewportDisplayRegistry.ts`.
   - Remove unrendered placeholder entries (`zoomFit`, `threeDView`) from the pin-config popover (or mark them non-pinnable trailing controls) and align default pins (`objectColorMode` pinned across all 3 modes).
   - Unify 3D Undo/Redo into the standard `Topbar` history hook contract instead of the sideband `threeDHistoryBridge` override in `WorkbenchLayout.tsx`.

### 5. Unified Temporal Shortcut Matrix

Fix all active keybinding conflicts and align muscle memory across Video, 3D Scene, and Image Scene:

| Key                 | Unified behavior across Video / 3D Scene / Image Scene                                                                                                                                           |
| ------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| **`Space`**         | Short tap toggles play/pause whenever a timeline dock is active (Video, 3D Scene, Image Scene); hold + drag pans 2D canvas (reuse Video's `videoSpaceDown` + `markSpacePanDrag` in Image Scene). |
| **`← / →`**         | Step previous / next frame (or sampling grid in Video; camera cycle when 3D enlarged camera modal is open). _(See Open Decision #2 for Image Scene when an annotation is selected.)_             |
| **`, / .`**         | Jump to previous / next track keyframe (Video & 3D Scene) or previous / next frame containing the selected track (Image Scene).                                                                  |
| **`Home / End`**    | Jump to first / last frame of selected track when a track is selected; otherwise jump to first / last frame of the video or scene (fixing Video's current unselected no-op).                     |
| **`[ / ]`**         | Jump to selected track segment start / end boundaries across Video, 3D Scene, and Image Scene (moving 2D z-order bump to `Alt+[/]` or scoping bare `[/]` cleanly when in a scene).               |
| **`Alt + ← / →`**   | Canonical cross-frame propagate (previous / next scene frame) in **both** Image Scene and 3D Scene (resolving the current `Shift` vs `Alt` inversion; see Open Decision #1).                     |
| **`Tab` / `` ` ``** | Cycle annotations within section / across sections (`AI 待审 → 人工 → 轨迹`) across **all three** stages (adding 3D Scene support).                                                              |
| **`O`**             | Toggle outside / absent on selected track (Video toggles `outside`; 3D Scene opens `TrackOperationsPanel` pre-targeted to `mark_absent` / `resume` when a `SceneTrack` is selected).             |
| **DOM guards**      | Replace stale `[data-scene-timeline]` selectors in `useWorkbenchHotkeys.ts:154` and `hotkeys.ts:54` with `[data-playback-dock]`.                                                                 |

## Staged execution plan

| Phase                          | Slice                                                                                                   | Primary files                                                                                                                                                                                                                                                                                                                                        | Acceptance criteria                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                 |
| ------------------------------ | ------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **Phase 0**                    | Hotkey conflict fixes, DOM guard cleanup & top-chrome hygiene                                           | `state/useWorkbenchHotkeys.ts`, `state/hotkeys.ts`, `state/hotkeyBindings.ts`, `stage/VideoKonvaStage.tsx`, `shell/ViewportDisplayHeader.tsx`, `shell/viewportDisplayRegistry.ts`, `shell/StatusBar.tsx`, `shell/Topbar.tsx`, `stages/three-d/ThreeDWorkbench.tsx`, `stages/three-d/ThreeDViewportStatus.tsx`, `shell/buildWorkbenchLayoutProps.tsx` | (1) `Space` tap=play / hold=pan works in Image Scene; stale `[data-scene-timeline]` replaced by `[data-playback-dock]`; Video `Home`/`End` falls back to frame `0`/`maxFrame`; Video `ClassPalette` header reads `s.videoTool`. (2) `ThreeDViewportStatus` moves to `StatusBar`, restoring full `ViewportDisplayHeader` pin headroom; `Topbar` displays scene name + frame position in Scene modes. (3) Dead `gridOverlay`/`zoomFit`/`threeDView` registry inconsistencies cleaned up.                              |
| **Phase 1**                    | `PlaybackDock` & `PlaybackTimeline` parity (Image Scene + 3D Scene)                                     | `playback/useScenePlaybackDockModel.ts`, `playback/PlaybackTimeline.tsx`, `stages/image/ImagePlaybackDock.tsx`, `stages/image/ImageWorkbench.tsx`, `stages/three-d/ThreeDPlaybackDock.tsx`, `apps/api/app/api/v1/tasks/scene_timeline.py` (for class lane counts)                                                                                    | (1) `ImagePlaybackDock` passes real `trackId` + `selectedTrackLabel` and adopts local-preview-then-commit playback (`onDisplayPlaybackFrame`), eliminating per-tick URL/selection churn. (2) Both 3D Scene and Image Scene wire `commands.selectObject`, `commands.setLoop` (`LoopControls`), and `class` breakdown lanes. (3) Clicking a track lane selects the track; setting A/B loop or track loop renders identically across Video, 3D Scene, and Image Scene.                                                 |
| **Phase 2**                    | Shared `TrackContextBar` across Video, 3D Scene & Image Scene                                           | New `shell/TrackContextBar.tsx`, `stage/VideoTrackContextBar.tsx`, `stages/three-d/ThreeDWorkbench.tsx`, `stages/image/ImageWorkbench.tsx`, `stages/image/imageStageContextMenu.ts`                                                                                                                                                                  | (1) Single-row `TrackContextBar` mounts beneath `ViewportDisplayHeader` across Video, 3D Scene, and Image Scene using shared layout, tokens, `#N` badge, frame state pill, prev/next frame jumps, and inline actions. (2) Image Scene right-click menu adds cross-frame propagate actions. (3) Design gate verified live on all three surfaces (no nested cards, single-row idle height).                                                                                                                           |
| **Phase 3**                    | Unified `Inspector` (`AI 待审 / 人工 / 轨迹`), `#N` badges, 2D neighbor ghosts & `TaskQueue` scene cues | `state/transforms.ts`, `shell/BoxListItem.tsx`, `shell/AIInspectorPanel.tsx`, new `shell/SceneTracksSection.tsx`, `shell/TaskQueuePanel.tsx`, `stages/image/ImageWorkbench.tsx`, `stage/ImageStage.tsx`, `stages/three-d/ThreeDWorkbench.tsx`                                                                                                        | (1) `annotationToBox` preserves `track_id`, `scene_track_id`, `temporal_role`. (2) 3D Scene and Image Scene Inspectors display `#N` + `temporal_role` chips, `全部 / 当前帧` filter, and collapsible `轨迹` section with jump/select/lifecycle entry. (3) Image Scene `neighborOverlay` renders real ghost boxes from neighbor frames (and hides cleanly on non-scene images). (4) `TaskQueuePanel` displays scene/frame indicators without breaking virtualized row height; 3D gains `Tab`/`` ` `` object cycling. |
| **Phase 4 (Optional backend)** | First-class 2D Image Scene `SceneTrack` & batch propagate/interpolate                                   | `apps/api/app/services/labeling_cross_frame_writes.py`, `apps/api/app/api/v1/tasks/track_operations.py`, OpenAPI + SDK                                                                                                                                                                                                                               | Extends `SceneTrack` creation (`temporal_role: keyframe/derived`), batch propagate, and track lifecycle operations (`split`/`merge`/`mark_absent`/`terminate`) to 2D Image Scene geometries. Kept strictly optional and decoupled from Phases 0–3.                                                                                                                                                                                                                                                                  |

## Open decisions (confirm before implementation)

1. **`Alt + ←/→` vs. `Shift + ←/→` between 3D Scene and Image Scene**:
   - Currently Image Scene uses `Alt+←/→` to propagate and `Shift+←/→` for 10px nudge, while 3D Scene uses `Shift+←/→` to propagate and `Alt+←/→` for 3D box nudge.
   - **Recommendation**: Standardize **`Alt+←/→`** as cross-frame propagate in both Image Scene and 3D Scene (matching the user guide), move 3D box fine nudge to `Shift+Arrow` (or keep `Alt+Arrow` for 3D nudge when `Shift` is not held and use `Shift+←/→` for propagate in BOTH Image Scene and 3D Scene while moving 2D 10px nudge to `Alt+Arrow`!). Which pair do you want as the canonical cross-modal rule?
2. **Bare `← / →` in Image Scene when an annotation is selected**:
   - In Video and 3D Scene, `← / →` always steps frames even when an object is selected. In Image Scene today, `← / →` nudges the selected 2D box by `1px`, forcing users to press `Esc` before stepping frames.
   - **Recommendation**: Make bare `← / →` step frames in Image Scene (matching Video & 3D Scene), and keep box nudging on modifier + arrows (`Shift` / `Alt` per Decision #1), while preserving bare `← / →` 1px nudge on non-scene single images. Confirm?
3. **`ThreeDViewportStatus` placement**:
   - Moving renderer backend (`WebGPU` / `Legacy WebGL2`) and point/box counts from `ViewportDisplayHeader.trailingSlot` into `StatusBar` frees `ViewportDisplayHeader` for display controls and matches Video/Image telemetry layout. Confirm this move (it touches the uncommitted `ThreeDViewportStatus.tsx` currently in your working tree)?
4. **Phase 4 (Backend `SceneTrack` for Image Scene)**:
   - Should we keep this initiative focused on **Phases 0–3** (pure frontend + lightweight `scene-timeline` class counts) first, and treat backend 2D `SceneTrack` lifecycle operations as a separate follow-up?

## Verification & documentation checklist

- **Automated checks**: `pnpm --filter web typecheck`, `pnpm --filter web lint:css-tokens`, targeted Vitest suites (`playback/`, `shell/TrackContextBar`, `shell/ViewportDisplayHeader`, `shell/AIInspectorPanel`, `state/useWorkbenchHotkeys`, `stages/image/`, `stages/three-d/`), plus backend `pytest` for any `scene-timeline` class-count extension.
- **Live browser verification (`agent-browser`)**: Side-by-side visual & interactive verification across **Video**, **3D Scene (`nuScenes mini`)**, and **Image Scene** projects covering `PlaybackDock` (loop, track lane select, local-preview playback), `TrackContextBar`, `Inspector` (`AI 待审 / 人工 / 轨迹`), `ViewportDisplayHeader`, and unified hotkeys — plus the `AGENTS.md` Design Gate (zero nested cards, single-row idle bars).
- **Documentation**: Update `CHANGELOG.md`, `YOAO-Labs/YOAO-Docs` (`user-guide/workbench/index.md`, `3d-box.md`, `pointcloud-view.md`, `pointcloud-crossframe.md`, `video-track.md`, `dev/concepts/workbench-shell.md`, and `pnpm gen` for `hotkeys.generated.md`).
