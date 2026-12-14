# Unified Playback Dock for Scene and Video Workbenches

> Status: archived. Phases 0–3 shipped with the changes and verification limits in [Outcome](#outcome).
> Release milestone: Not yet determined

## Goal

Image scenes, point-cloud scenes and videos share one playback control docked below the stage. A transport bar stays visible under the stage, and a timeline expands beneath it. Each medium keeps its own clock and data source. Transport, scrubbing, zoom, lanes, keyboard bindings, persistence and visual language come from one component and one contract.

The reference is the Supervisely video toolbox: playback controls sit under the player, and an Objects & Tags timeline gives each object and each frame-range tag its own row. The plan copies that structure, not its code.

## Scope

In scope:

- One shared dock for the video workbench, the point-cloud workbench in scene mode and the image workbench in scene mode.
- Playback for image scenes, which have no timeline or playback today.
- One keyboard contract registered in the shortcut registry.
- Per-object rows in the expanded timeline (Phase 3).

Out of scope:

- Audio, multi-camera video sync, the trajectories view.
- Frame-range tags for scenes. Scenes have no tag-range domain model; adding one is a separate plan.
- Making the dock a Dockview panel (see Decisions).
- Reverse playback for scenes.

## Supervisely reference

Verified on 2026-12-09 from the [Videos 3.0 guide](https://docs.supervisely.com/labeling/labeling-toolbox/videos-3.0) and the [video toolbox page](https://supervisely.com/labeling-toolbox/videos/):

- Playback controls: play/pause, play backwards, previous/next frame, previous/next 10 frames, a frame counter with time, and a track-length slider that marks annotated segments.
- Playback settings: speed, skip-frame step, fast decoding and a navigation-bar mode (frames with objects, frames with tags, or automatic).
- Objects & Tags timeline: one color-coded row per object (with its ID) and per tag, click to select, drag tag edges, a Visible/All filter and a row menu. A smaller zoomed timeline remains for precise adjustment.

Not verified: Supervisely's hotkeys beyond those the guide names, and its behavior at narrow widths.

## Baseline

Read from source on 2026-12-09. No rendered inspection (see Open items).

| Capability                | Video                                                                                                                                                               | Point-cloud scene                                                                        | Image scene                                                                                                                    |
| ------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------ |
| Placement                 | Floating overlay over the canvas, hidden 2 s after the pointer leaves (`stage/VideoPlaybackOverlay.module.css:1-25`, `stage/useVideoPlaybackController.ts:817-825`) | In-flow section below the viewport (`stages/three-d/SceneTimeline.tsx:1171-1180`)        | None. Frames change only through queue prev/next, which follows `sequence_order` (`apps/api/app/api/v1/tasks/list.py:164-176`) |
| Play/pause                | Yes                                                                                                                                                                 | Yes, with blocked reasons                                                                | No                                                                                                                             |
| Rate                      | J/L jog only; label falls back to `1x` (`VideoPlaybackOverlay.tsx:705`)                                                                                             | Select, 1–10 fps (`SceneTimeline.tsx:1373-1386`)                                         | No                                                                                                                             |
| First/last, step          | Buttons (`VideoPlaybackOverlay.tsx:783-840`)                                                                                                                        | Step buttons; Home/End only while the timeline has focus (`SceneTimeline.tsx:1090-1113`) | No                                                                                                                             |
| Frame input               | No                                                                                                                                                                  | Yes (`SceneTimeline.tsx:1342-1370`)                                                      | No                                                                                                                             |
| Keyframe jump             | `,` `.`, Home/End with a selected track                                                                                                                             | No                                                                                       | No                                                                                                                             |
| Loop                      | Shift+drag range, Alt+L clears                                                                                                                                      | No; stops at scene end                                                                   | No                                                                                                                             |
| Zoom and pan              | Continuous window, overview navigator (`timelineCoords.ts`)                                                                                                         | Four cell widths plus scroll (`sceneTimelineVirtualization.ts:2`)                        | No                                                                                                                             |
| Lanes                     | Selected track, density, predictions, chapters, segments, loop, propagation, review, bookmarks, issues                                                              | Task status, density, selected track, quality                                            | No                                                                                                                             |
| Buffered ranges           | Minimap only (`VideoKonvaStage.tsx:3112`)                                                                                                                           | Yes (`SceneTimeline.tsx:303-337`)                                                        | No                                                                                                                             |
| Saved UI state            | Expanded state and window not saved (`VideoPlaybackOverlay.tsx:278`)                                                                                                | Expanded, zoom and rate not saved (`SceneTimeline.tsx:366-375`)                          | —                                                                                                                              |
| Writes during playback    | Blocked (`VideoKonvaStage.tsx:2074-2082`)                                                                                                                           | Blocked (`ThreeDWorkbench.tsx:282`, `state/useWorkbenchShellModel.tsx:1091-1092`)        | —                                                                                                                              |
| Shortcuts in the registry | Yes (`state/hotkeys.ts:919-1110`)                                                                                                                                   | No, focus-scoped handler only                                                            | Queue prev/next only                                                                                                           |

Paths are relative to `apps/web/src/pages/Workbench/` unless they start with `apps/`.

Medium facts the contract must hold:

- Video time is continuous and frames map to time through PTS. One task holds the whole video.
- A scene frame is a task. Frames can be `missing` or `unavailable`, and moving between frames is an asynchronous, guarded task navigation.
- The scene timeline API is medium-agnostic in its window logic (`apps/api/app/services/labeling_scene.py:190-252`), but its annotation summaries count only `box_3d` and `point_mask_3d` (`apps/api/alembic/sql/0349_labeling_scene_read.sql:512,525`). Image scenes would show zero annotations.
- `SceneTimeline` is coupled to 3D through `pointCloudAssetCache` prefetch, depth and camera options, the quality lane and the embedded `CrossFrameJobCenter`.

## Interface defects the dock must close

Each item is an acceptance check for the phase that replaces the code.

1. The video scrub surface is a focusable `div` with no role or name. The named range input has `tabIndex={-1}` and a 0–10000 window fraction without `aria-valuetext` (`VideoPlaybackOverlay.tsx:1053-1086`, `:1539-1568`).
2. The hidden video overlay only sets `opacity: 0; pointer-events: none`. Its buttons stay in the Tab order while invisible (`VideoPlaybackOverlay.module.css:17-18`, `VideoPlaybackOverlay.tsx:1000,1499`).
3. Loop ranges can only be drawn with Shift+drag; the only keyboard command clears them (`state/hotkeys.ts:1087-1092`). The overview navigator has pointer handlers only (`VideoPlaybackOverlay.tsx:940-984`).
4. The disabled scene play button sits inside a tooltip trigger `span`, so its blocking reason is unreachable by keyboard (`SceneTimeline.tsx:1308-1327`).
5. Status and severity rely on color alone: scene task status bars (`SceneTimeline.tsx:221-235`), quality severity (`:285-295`) and per-track density tints in video (`VideoPlaybackOverlay.tsx:156-175`).
6. Errors without a recovery path: the video playback error banner shows a raw message with no retry and no alert role (`VideoKonvaStage.tsx:3023-3028`). Scene notices such as "帧 N 的摘要不可用，请重试" render no retry button because the button only checks query, playback and frame errors (`SceneTimeline.tsx:788`, `:1203`).
7. The video rate label shows `1x` unless jogging, even when `video.defaultPlaybackRate` differs (`VideoPlaybackOverlay.tsx:705`, `VideoKonvaStage.tsx:3040-3042`).
8. The video frame counter and timecode use a `mono` class that no stylesheet defines, so digits shift during playback (`VideoPlaybackOverlay.tsx:906,1517`).
9. The expanded video overlay nests bordered, rounded surfaces inside a bordered, shadowed, blurred panel (`VideoPlaybackOverlay.module.css:724-741,1093-1105,1121-1128`). It has no `max-height` and grows past hard-coded clearances (`VideoKonvaStage.tsx:3113` Minimap `bottom={64}`, `VideoKonvaStage.module.css:86-90`).
10. Three default palettes color chapters that have no color of their own (`VideoPlaybackOverlay.tsx:50-54,1648`, `stage/VideoChapterSidebar.tsx:17-23`). Scene status uses `chart-*` utilities instead of `status-*` (`SceneTimeline.tsx:224-234`).
11. English and raw enum values in Chinese UI: "Loading F", "Preview unavailable" and the raw preview status (`VideoPlaybackOverlay.tsx:1112-1121`); the spoken track role `keyframe 成员已物化` (`SceneTimeline.tsx:162`).
12. Scene keys work only while the timeline has focus, and every rendered frame cell is a tab stop (`SceneTimeline.tsx:186-199`). Space, ←/→ and Home/End mean different things per medium.
13. The video play button is always named "播放 / 暂停", so its state is not exposed (`VideoPlaybackOverlay.tsx:806-808,1504-1506`).

## Target design

### Placement and states

The dock is an in-flow `section` at the bottom of each stage root. The stage area is `flex-1 min-h-0` and the dock is `shrink-0`, so the dock never covers the image, point cloud or video. Every stage mounts the same `PlaybackDock`.

```text
┌──────────────────────────────── stage (flex-1) ────────────────────────────────┐
│                         image · point cloud · video                             │
├──────────────────────────── resize handle (expanded only) ──────────────────────┤
│ ⏮ ◀ ▶ ▶| ⏭  [帧 123] / 456  00:04.100 ━━━━━━━●━━━━━━━━━━━━  2 帧/秒 ▾  状态  ⌃ │  transport row
├──────────────────────────────────────────────────────────────────────────────────┤
│ [总览] [标注 ×] [轨迹 ×] · 缩放 − + 适应               循环起点 终点 · 筛选 │  expanded header
│ 标尺       |0        |50        |100       |150        ▏playhead                 │
│ 任务状态   ✓✓✓◐◐▸···                                                            │  scene only
│ 标注密度 › ▁▃▅▇▅▃▁                                                              │  opens 标注
│ 轨迹密度 › ▁▂▃▃▂▁                                                               │  opens 轨迹
│ 章节/片段  [=====]   [========]                                                  │  video only
│ 标记       ⚑ ⚠ ⚠                                                                │
└──────────────────────────────────────────────────────────────────────────────────┘
```

### Timeline tabs

The expanded timeline has one fixed tab and two closable detail tabs. The host owns the open tabs and the active tab next to the dock layout.

| Tab  | Opens from                    | Rows                                                                        |
| ---- | ----------------------------- | --------------------------------------------------------------------------- |
| 总览 | Always open; cannot be closed | Task status, 标注密度 (single-frame annotations), 轨迹密度, ranges, markers |
| 标注 | The 标注密度 row label        | All-class density, then one row per class on a shared scale with its total  |
| 轨迹 | The 轨迹密度 row label        | Track density, then one row per object with the All/Visible filter          |

Track density counts the tracks active in each bin and is derived from the object lanes. Closing the active tab activates its left neighbor. Delete on a focused detail tab closes it and moves focus to the newly active tab. Zoom, the loop and the playhead are shared across tabs.

Dock states:

| State       | When                                                                                              | Shows                                                                                                |
| ----------- | ------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------- |
| Absent      | No axis: a non-scene image task, or a scene with at most one frame                                | Nothing                                                                                              |
| Loading     | Axis expected, data not ready                                                                     | Transport disabled with its reason in the status text; lanes as placeholders                         |
| Collapsed   | Default, or chosen by the user                                                                    | Transport row with the mini scrubber                                                                 |
| Expanded    | Chosen by the user                                                                                | Transport row, header and lanes at the saved height                                                  |
| Constrained | Stage height would fall below the canvas minimum (`layout/workbenchPanelRegistry.tsx:43`, 320 px) | Collapsed. The toggle stays focusable with `aria-disabled` and shows the reason as visible hint text |
| Error       | Axis or playback failed                                                                           | Inline message that names the cause and offers Retry                                                 |

The dock never auto-hides. Expand, collapse and resize take effect instantly.

### Playback contract

One display contract, fed by one adapter per medium. The adapters wrap the existing owners; they do not replace them.

```ts
type FrameIndex = number & { readonly __brand: "FrameIndex" };
interface FrameRange {
  from: FrameIndex;
  to: FrameIndex;
}

interface PlaybackAxis {
  start: FrameIndex;
  end: FrameIndex;
  /** Video only: maps frames to time through PTS. */
  timebase?: FrameTimebase;
}

type PlaybackPhase =
  | { kind: "paused" }
  | { kind: "seeking"; target: FrameIndex }
  | { kind: "buffering" }
  | { kind: "playing"; rate: number }
  | { kind: "stalled"; since: number }
  | { kind: "jogging"; direction: 1 | -1; rate: number } // video
  | { kind: "committing"; target: FrameIndex }; // scenes

interface PlaybackDockModel {
  axis: PlaybackAxis;
  frame: FrameIndex;
  phase: PlaybackPhase;
  playBlockedReason: string | null;
  error: { message: string; retry: () => void } | null;
  rates: readonly { value: number; label: string }[]; // video "1×", scene "4 帧/秒"
  rate: number;
  bufferedRanges: readonly FrameRange[];
  loop: FrameRange | null; // null when the medium has no loop
  lanes: readonly TimelineLane[];
  commands: {
    play(): void;
    pause(): void;
    seek(frame: FrameIndex): void;
    step(delta: number): void;
    seekKeyframe(direction: 1 | -1): void;
    setRate(rate: number): void;
    setLoop?(range: FrameRange | null): void;
  };
}

type TimelineLane =
  | { kind: "status"; frames: ReadonlyMap<FrameIndex, SceneFrameStatus> }
  | { kind: "density"; bins: readonly DensityBin[] }
  | { kind: "class"; classId: string; label: string; color: string; bins: readonly DensityBin[] }
  | {
      kind: "object";
      trackId: string;
      label: string;
      color: string;
      segments: readonly TrackSegment[];
      keyframes: readonly TrackKeyframe[];
    }
  | {
      kind: "range";
      purpose: "chapter" | "segment" | "loop" | "propagation" | "review";
      ranges: readonly LabeledRange[];
    }
  | {
      kind: "markers";
      purpose: "bookmark" | "issue" | "quality";
      markers: readonly TimelineMarker[];
    };
```

`PlaybackPhase` is a display projection. The video `PlaybackMode` union (`useVideoPlaybackController.ts:83-96`) and the scene clock phases with `committingTarget` (`ThreeDWorkbench.tsx:281`) map onto it. `playBlockedReason` is separate from the phase because a paused player can be blocked.

### Ownership

| Concern                                                          | Owner                                                                                                                                                   |
| ---------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Dock UI: transport, scrubber, lanes, zoom window, resize, states | New `pages/Workbench/playback/PlaybackDock.tsx` and siblings                                                                                            |
| Video clock, frames, loop, bookmarks                             | `useVideoPlaybackController` (unchanged), projected by `useVideoPlaybackDockModel`                                                                      |
| Scene clock                                                      | `useScenePlayback` (already medium-agnostic), projected by `useScenePlaybackDockModel`                                                                  |
| Scene frame buffering                                            | A `SceneMediaAdapter` `{ syncWindow, isBuffered, clearWindow }`. 3D implements it with `pointCloudAssetCache`; image implements it with image originals |
| Frame coordinates                                                | `timelineCoords.ts` for both media; scene summaries are fetched per visible window                                                                      |
| Lane data                                                        | Video: `videoTrackTimeline.ts`. Scenes: `useSceneTimeline`                                                                                              |
| Medium extras                                                    | A `trailing` slot: 3D quality summary and job center trigger; video tracker review summary                                                              |

`SceneTimeline.tsx` and `VideoPlaybackOverlay.tsx` are deleted once their medium uses the dock. Their pure helpers stay.

### Target capabilities

| Capability                                         | Video                                                   | Point-cloud scene         | Image scene    | Phase |
| -------------------------------------------------- | ------------------------------------------------------- | ------------------------- | -------------- | ----- |
| Transport: first, previous, play/pause, next, last | ✓                                                       | ✓                         | ✓              | 0–2   |
| Frame input                                        | New                                                     | ✓                         | ✓              | 0–2   |
| Rate select                                        | New, ×0.25–×4, default from `video.defaultPlaybackRate` | ✓ 1–10 fps                | 1–10 fps       | 0–2   |
| Keyframe jump for the selected object              | ✓                                                       | New, from `temporal_role` | New            | 0–2   |
| Loop                                               | ✓, plus keyboard in/out                                 | —                         | —              | 1     |
| Continuous zoom and overview navigator             | ✓                                                       | New                       | New            | 0     |
| Buffered ranges on the scrubber                    | New                                                     | ✓                         | New            | 0–2   |
| Task status lane                                   | —                                                       | ✓                         | ✓              | 0, 2  |
| One row per object, Visible/All filter             | New                                                     | New, needs API            | New, needs API | 3     |

### Keyboard

Bindings move into the shortcut registry as a `playback` domain that is active whenever the dock has an axis. The focus-scoped handler in `SceneTimeline.tsx:1090-1113` goes away.

| Keys                                      | Action                                                                          | Change                                                                                                            |
| ----------------------------------------- | ------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------- |
| Space (tap)                               | Play/pause; hold and drag still pans                                            | Extends the video rule to image and 3D                                                                            |
| ← / →                                     | Step one frame; video steps the sampling grid when sampling is on               | Image: only with no selection, so the 1 px nudge on a selection stays. 3D: not while a camera overlay is enlarged |
| Home / End                                | First/last keyframe of the selected object; first/last frame with none selected | Video behavior with a track selected is unchanged                                                                 |
| `,` / `.`                                 | Previous/next keyframe of the selected object                                   | Extends to scenes                                                                                                 |
| PageUp / PageDown on the focused scrubber | ±`largeFrameStep`                                                               | Replaces the focus-only Shift+←/→ in video                                                                        |
| J / K / L, Alt+L, Ctrl+[ / ], Ctrl+M      | Unchanged, video only                                                           | —                                                                                                                 |

Shift+←/→ and Alt+←/→ keep their per-medium meanings (nudge, propagate, micro step). The existing binding conflict checks must pass for every domain.

### Accessibility

- The scrubber is a native `<input type="range">` in the Tab order: `min` and `max` from the axis, `step` from sampling, and `aria-valuetext` such as "第 123 帧，共 456 帧，00:04.100". A pointer layer above it handles drag and hover preview. For scenes, keyboard changes settle through the existing latest-wins navigation.
- Transport buttons are native buttons. The play button's name switches between "播放" and "暂停". A blocked button uses `aria-disabled` plus `aria-describedby` that points at the visible status text.
- Lanes are pointer shortcuts for actions that keyboard users reach through the scrubber, the keyframe keys, issue navigation, the chapter sidebar and the loop in/out buttons. Frame cells are not tab stops. Object rows in Phase 3 form one list with a roving tab stop.
- The resize handle follows the APG window splitter pattern: `role="separator"`, `aria-orientation="horizontal"`, `aria-valuenow`, ↑/↓ to resize, Enter to collapse or restore.
- One empty `role="status"` region is rendered first and carries buffering, blocked and committed text. Only a stopped playback error uses `role="alert"`.
- Status and severity get a glyph as well as a color, with a visible legend in the lane label column.

### Visual

- A flat in-flow section: `border-t border-border bg-card`, no radius, shadow, blur or nested bordered boxes. It follows the app theme.
- Status colors use `status-*` utilities. Data colors (track, class, chapter) come from one palette module, so an uncolored chapter has one color everywhere.
- Controls use `--sc-ctrl-h-sm` and 14 px Lucide icons. First/last use skip icons that differ in shape from step icons.
- Workbench text sizes. Frame numbers, counters and timecodes use `font-sans tabular-nums`.
- Container queries: below 720 px the scrubber moves to its own row; below 480 px secondary labels hide and the controls remain.
- No animation for expand, collapse, resize or the playhead follow.

### Persistence

`preferences.workbench.layout.playbackDock` holds `{ expanded: boolean; height: number }` per stage kind (`image`, `video`, `3d`). It is validated in `apps/api/app/modules/identity/preference_models.py` (`WorkbenchLayoutPreferences`) and typed in `apps/web/src/api/auth.ts`, and it saves with the same debounce as the other layout preferences. It stays out of the Dockview snapshot, so the workspace schema keeps version 7. Zoom window and rate stay session state; the video default rate remains a setting.

### Image scene playback

- The shell enables scene playback for image stages: `sceneWriteBlocked`, the forced stop for non-3D stages and the blocked reasons in `useWorkbenchShellModel.tsx:1086-1095` cover `stageKind === "image"` in scene mode.
- During playback the image stage renders a display task, as `ThreeDWorkbench` does with `effectiveTaskId` (`ThreeDWorkbench.tsx:281`). Media and annotation queries follow the display task; the shell task, URL and side panels change only in Committing.
- The image `SceneMediaAdapter` prefetches the display-level image of each frame in the buffer window and never aborts a request that is still inside it, mirroring the buffer window contract in [Buffered 3D Scene Playback](1796800264_scene-buffered-playback.md).
- A new migration redefines `timeline_annotation_summaries` to count the annotation types of the task's medium. The cell label "个 3D 标注" becomes "个标注".

## Phases

Each phase ships on its own and ends with its checks green.

### Phase 0: shared dock, ported to the point-cloud scene

- Build `PlaybackDock`, the contract, the scene adapter with the 3D media adapter, the `playback` shortcut domain and dock persistence (API model, TS type, OpenAPI snapshot).
- Replace `SceneTimeline` in `ThreeDWorkbench`. Move the quality summary and job center into the trailing slot.
- Acceptance:
  - `workbench-pointcloud-playback.spec.ts`, `workbench-pointcloud-edit.spec.ts` and `workbench-pointcloud-quality.spec.ts` pass.
  - The scene playback harness (`apps/web/scripts/benchmark-scene-playback.mjs`) keeps the Phase 2 numbers of the buffered playback plan at 4 and 10 fps.
  - Defects 4, 5 (scene), 6 (scene), 10 (scene), 11 (scene) and 12 are closed and checked in a browser: keyboard walk, accessibility tree, 480 px and 720 px container widths, both themes.
  - Dock state survives reload and frame navigation.

### Phase 1: video moves into the dock

- Mount `PlaybackDock` below the video canvas through `useVideoPlaybackDockModel`. Delete `VideoPlaybackOverlay`, its auto-hide timer and the hard-coded clearances.
- Add the rate select, the frame input, keyboard loop in/out and the accessible scrubber.
- Acceptance:
  - `video-timeline-seek.spec.ts`, `video-original-playback.spec.ts`, `video-webcodecs-precise-frame.spec.ts`, `video-tracker-local-review.spec.ts` and `video-issue-frame.spec.ts` pass. `e2e/layout/video-playback-overlay.spec.ts` is rewritten for the dock.
  - `pnpm --filter web video:bench` shows no regression in frame presentation.
  - Defects 1, 2, 3, 5 (video), 6 (video), 7, 8, 9, 10 (video), 11 (video) and 13 are closed and checked in a browser.

### Phase 2: image scene playback

- The shell gating, display task, image media adapter and the summary migration described above.
- Acceptance:
  - A new e2e spec plays an image scene, pauses, seeks during playback and reaches the scene end. Each case leaves the active task equal to the displayed frame, and editing works after commit.
  - Writes stay blocked during playback.
  - The playback harness gains an image scenario: warm replay at 4 fps has an interval median of 250 ms ± 10 ms.
  - Scene summaries count 2D annotations for image scenes, covered by an API test.

### Phase 3: object rows

- Video: one row per visible track from annotations already on the client, with a Visible/All filter and vertical virtualization.
- Scenes: a new endpoint returns track intervals and keyframes for a frame window. This changes the API, the OpenAPI snapshot and SDK contracts and goes through the [SDK contracts skill](../../../.agents/skills/yoao-sdk-contracts/SKILL.md).
- Acceptance: selecting a row selects the object on the stage, keyboard users reach every row, and playing a 200-track video produces no main-thread task over 50 ms, the same bar the buffered playback baseline uses.

## Decisions

- **In-flow, not Dockview.** The dock is part of each stage, as the archived scene timeline plan decided (`docs/plans/archive/2026-09-05-scene-timeline-playback.md`). A Dockview panel would need workspace schema 8 in the frontend and the API, and it would have to lift the video controller out of `VideoKonvaStage`. The requested form, docked below and expandable, does not need either.
- **One component, per-medium adapters.** The clocks stay where they are. Only the projection and the UI are shared.
- **No auto-hide.** A docked bar does not cover content, so hiding it only costs discoverability and keyboard focus.
- **Instant expand and resize.** These are frequent actions; the current View Transition is removed.
- **ADR.** Phase 1 changes the video playback ownership recorded in `docs/adr/archive/0181-workbench-interaction-and-rendering-contracts.md`, so Phase 1 adds an ADR for the dock contract.

## Outcome

- `bd2b8ea8b` introduced the in-flow `PlaybackDock` for video, image scenes and point-cloud scenes. The media adapters keep their clocks. The dock shares transport, seeking, resizing and virtualized object rows. Scene tracks extend `scene-timeline?include_tracks=true` rather than a separate endpoint. The filter uses all tracks or the current window.
- Scene speed stays local to the session. Image prefetch uses the media adapter’s TIFF, pyramid overview or original path. Scene summaries stay windowed. No coarse whole-scene endpoint or separate dock ADR was delivered.
- The [workbench alignment record](1796949339_scene-workbench-video-ui-alignment.md#outcome) and [track workbench](1797097174_unified-scene-track-and-workbench.md#outcome) document later rendered checks and development migrations beyond `bo0543` and `bo0544`. Those records do not establish migration status on other deployments.
- The original full browser matrix, image-scene replay timing, video performance comparison, keyboard access across virtualized rows and 200-track long-task budget lack complete acceptance evidence. The [buffered playback baseline](1796800264_scene-buffered-playback.md) predates this dock.
- Current guides: [playback and frame navigation](https://yoao-labs.github.io/YOAO-Docs/user-guide/workbench/video-playback), [scene tracks](https://yoao-labs.github.io/YOAO-Docs/user-guide/workbench/pointcloud-crossframe), [workbench architecture](https://yoao-labs.github.io/YOAO-Docs/dev/concepts/workbench-shell) and [CHANGELOG](../../../CHANGELOG.md).
