# Unified Viewport Display Header and Two-Tier Workbench Topbar

> Status: completed (Phase 0–4 complete across image, video, and 3d stages)
> Release milestone: Not yet determined

## Goal

Eliminate the fragmentation of visual display and viewport controls across six competing surfaces in the Workbench (`Topbar`, `ContextToolbar`, `FloatingDock`, `StatusBar`, `WorkbenchSettingsDialog`, and stage-specific floating pills) by establishing a consistent **two-tier top chrome** across `image`, `video`, and `3d` workbenches:

1. **Tier 1 — Global Workspace Topbar (`Topbar.tsx`)**: Strictly task, entity navigation, workflow decision, layout, and one modality-owned primary action slot.
2. **Tier 2 — Shared Per-Viewport Display Header (`ViewportDisplayHeader.tsx`)**: A flat, `30px` (`--sc-ctrl-h-sm`) in-flow header strip mounted above each primary stage viewport (and in a compact sub-viewport variant above auxiliary panes such as 3D camera panels or future multi-view panes), combining universal annotation/attribute/zoom display controls with modality-declared extension slots and a persisted per-user Pin manager.

The structural reference is Supervisely's multi-modal labeling shell (`app.js` modality registry + `BaseViewHeader`/`ViewHeader` with `topToolbarDisplay` pins and `quickSettingsOptions` slots). This plan adopts the architecture and interaction ergonomics, not its code.

## Scope

In scope:

- Define the shared `ViewportDisplayHeader` primitive (`apps/web/src/pages/Workbench/shell/ViewportDisplayHeader.tsx`), its declarative control registry, and its persisted `topToolbarDisplay` pin/migration contract in workbench preferences.
- Establish clean responsibility boundaries between `Topbar.tsx` (Tier 1), `ViewportDisplayHeader.tsx` (Tier 2), `ContextToolbar` (active-tool parameters only), `StatusBar.tsx` (passive telemetry), and `WorkbenchSettingsDialog.tsx` (deep/infrequent preferences; single source of truth shared with Tier 2 controls).
- Roll out `ViewportDisplayHeader` across all three existing `StageKind`s (`image`, `video`, `3d`) plus compact sub-viewport headers for 3D camera panels (`FloatingCameraPanel`, `CameraDockPanel`, `ThreeDCameraOverlayLayer`), retiring duplicated or ad-hoc viewport capsules (`ThreeDWorkbench`'s top-right `CONTROL_BAR`, redundant `FloatingDock` controls where superseded, and Settings-only dead ends for high-frequency visual toggles).
- Unify cross-stage visual display interactions: drag-scrubbing opacity/border/point controls (plus `Shift+Wheel` opacity), `Class Color` vs. `Random Per-Object Color`, `Always / On Hover / When Selected` attribute visibility mode, `Do Nothing / Zoom / Center` on-select camera behavior, and unified zoom selector (`Fit`, `100%`, `%`).
- Align `VideoTrackContextBar.tsx` and review `diffMode` placement cleanly within the two-tier model so `video` does not stack two thick headers above the canvas.

Out of scope:

- Adding new modalities (`audio`, `dicom`, `meshes`, multi-view video) — the slot/registry contract is designed to accommodate them cleanly without implementing them here.
- Implementing the underlying GPU image-enhancement shader (CLAHE / 16-bit windowing / isolated brightness-contrast) or PCD multi-channel parsing — those engine capabilities live in [1796915659_cross-modal-media-engine-upgrade.md](1796915659_cross-modal-media-engine-upgrade.md) and [1796914552_point-cloud-workbench-optimization.md](1796914552_point-cloud-workbench-optimization.md); this plan wires the UI controls and binds existing preferences first, then enables new slots as their engine capabilities land.
- Replacing the bottom `PlaybackDock` — playback remains owned by [1796821449_unified-playback-dock.md](../1796821449_unified-playback-dock.md).

## Reference evidence

Collected on 2026-12-10 from Supervisely's official documentation (`Images`, `Videos 3.0`, `3D Point Cloud and Episodes`, `DICOM`, `Audio`, `Meshes`), read-only live inspection of `point-clouds-tracking`, and REA static analysis of Supervisely's unified labeling-tool bundles:

- **REA Evidence**:
  - `ev_315779a8f07ceda90e8425eacd61952b1d6bd8d57a8c2f23777b5a145c6f3765` (64 multi-modal JS chunks including `app.c51cd14dc8db5cd0.js`, `9955`, `8030`, `8032`, `9441`, `9381`, 0 parse failures, `structure-only`).
  - `ev_efc62c7fe6068fc5b44eaf1f6cae95fcdf160db4a3a7d18b30ea1bf3e0217f6f` (30 point-cloud chunks including `6115`, `7269`, `1538`).
- **Observed two-tier pattern across all 6 modalities**:
  - **Global bar (`1538`)**: Project/dataset breadcrumb, entity `Prev/Next`, one modality primary action (`AI Track` in video/point-cloud, `Interpolate` in DICOM), `Undo/Redo`, `Theme`, `Hotkeys`, and `More` (`Fullscreen`, `Screenshot`, `Restore Mode`, `Restore Default Layout`, `Compatibility Mode`).
  - **Viewport `ViewHeader` (`BaseViewHeader` in `9441`, Image `9955`, Video `8030`, Point Cloud `6115`, Mesh `8032`)**: `30px–36px` bar mounted inside each pane header, driven by:
    - `topToolbarDisplay` (persisted per-control pin flags) + `topToolbarDisplayVersion` + `topToolbarDisplayMigrations` (e.g., `PIN_OBJECT_COLOR` auto-pinned on rollout without wiping user preferences).
    - `quickSettingsOptions` (`showAutoSelectFigureOnHover`, `showGridSettings`, `showClassColorSettings`, `showSceneLabelsSection`, `showSceneSettings`, `showAnnotationObjectIdSwitch`, `showNavigationGizmo`, etc.).
    - Universal controls: Pin manager (`Pin All Controls`), `Opacity` (drag-scrub + `Shift+Wheel`), `Border`, `Point radius`, `Class vs. Random Color` (click again to re-shuffle), attribute overlays (`ID`, `Tags`, `Classes`, `Author` + `Always / Hover / Selected` mode), select camera behavior (`Do nothing / Zoom / Center`), and `ViewZoomSelector` (`Fit`, `Original`, `%`).
    - Modality slots: Image/Video (`Brightness/Contrast`, `CLAHE`, `Pixel Sampling Nearest/Linear`, `Grid`, `Auto-select on hover`, Video `Trajectory`), 3D (`Point size` Perspective/Ortho, `Point colors`, `Navigation Gizmo`, `AOI chip`, `Cameras` popover, `Follow object`, `Top/Side/Front` toggle), Camera sub-viewports (`Points %`, `CLAHE`, `Move to camera position`).
- **Limitations**: REA analyzed static chunks in `structure-only` mode without runtime execution; live interactive verification covered `point-clouds-tracking`, while Image/Video/DICOM/Audio/Mesh UI details were corroborated from official markdown docs and static chunk inspection.

## Baseline

Audited from repository source on 2026-12-10. Paths are relative to `apps/web/src/pages/Workbench/` unless prefixed with `apps/`.

| Surface                       | Current implementation                                                                                                                                          | Fragmentation / UX defects                                                                                                                                                                                                                                                                                                                                                                                                 |
| ----------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Global `Topbar`               | `shell/Topbar.tsx:89-647`                                                                                                                                       | Mixes global workflow controls with video-only `videoSegmentSelect` (`Topbar.tsx:195-228`); lacks consistent modality primary-action slot and workspace utilities (`Screenshot`, `Fullscreen`, `Restore Default Layout` are split across layout popover or absent).                                                                                                                                                        |
| Stage inline headers          | `image`: none; `video`: `stage/VideoTrackContextBar.tsx:67-260` (`min-h-16` tall bar); `3d`: floating top-right `CONTROL_BAR` (`ThreeDWorkbench.tsx:2734-2759`) | Three completely different vertical rhythms and visual chrome patterns across the three stages; `VideoTrackContextBar` consumes `>=64px` vertically on top of `Topbar`.                                                                                                                                                                                                                                                    |
| Zoom, fit & history           | `shell/FloatingDock.tsx:15-54` (`image`: with undo/redo; `video`: `showHistory={false}`); `3d`: `CONTROL_BAR` (`俯视` + `重置视角`)                             | Floating bottom-right pill overlaps canvas content, duplicates undo/redo inconsistently between `image` and `video`, and exposes no `100%` (Original) preset or consistent fit control in `3d`.                                                                                                                                                                                                                            |
| Visual display settings       | `state/workbenchSettingsFields.ts:216-660`, rendered inside modal `shell/WorkbenchSettingsDialog.tsx`                                                           | High-frequency controls (`strokeWidth`, `fillOpacity`, `labelVisibility`, `labelContent`, `image.cssImageFilter`, `image.smoothImage`, `pointcloud.pointSize`, `colorizeWithCamera`, `showGrid`, `showDepthHint`, `neighborPointOverlay`) are buried in a modal; `image.cssImageFilter` requires typing raw CSS filter strings (`workbenchSettingsFields.ts:379-386`) and applies on `.root` (`ImageStage.module.css:11`). |
| Review & telemetry controls   | `shell/StatusBar.tsx:266-287` (`diffMode`: `final/raw/diff`)                                                                                                    | Active review comparison switcher is hidden in the bottom telemetry strip instead of the top workflow/display chrome.                                                                                                                                                                                                                                                                                                      |
| Active tool vs. view settings | `shell/ContextToolbar.tsx`, `GeometryToolBar.tsx`, `MaskToolbar.tsx`, `ThreeDToolBar.tsx`                                                                       | `ContextToolbar` mixes tool parameters with view preferences (`focusSelectionEnabled`, `pointMaskSelectMode`) that are duplicated in `WorkbenchSettingsDialog`.                                                                                                                                                                                                                                                            |

## Target design

### 1. Clear two-tier chrome contract (UI & Layout Gate compliant)

To comply with `AGENTS.md` UI Layout & Surface Rules (flat sections, whitespace, dividers, no stacked borders/shadows/nested cards, two-layer spacing scale with `--sc-ctrl-h-sm: 30px` and `14px` icons):

- **Tier 1 — `Topbar.tsx` (Workspace & Task Header, unchanged single row)**:
  - Left: Back, left-dock toggle, project/task identifier, entity `Prev / Next` navigation, participant presence.
  - Center: **Modality Primary Action Slot** (clean prop/slot owned by the active stage: Image → AI Preannotation trigger; Video → Tracker / Segment selector; 3D → Cross-frame Propagate & Quality Scan; Review mode → Approve/Reject while Review `diffMode` lives in Tier 2 `ViewportDisplayHeader` `leadingSlot` so Review Topbar stays single-row with zero overlap at 1440px and 1024px).
  - Right: `Undo / Redo` (unified across all 3 stages in annotate mode, hidden in read-only review mode), Hotkeys `?`, Theme, `Fullscreen`, Layout Presets, Settings modal trigger, right-dock toggle.
- **Tier 2 — `ViewportDisplayHeader.tsx` (Per-Viewport Flat Strip, `h-[var(--sc-ctrl-h-sm)]` + `border-b border-border bg-background`)**:
  - Sits in-flow directly at the top of the stage viewport container (never floats over canvas content, zero drop-shadow, zero nested rounded card borders).
  - Left anchor: **`Display Settings / Pin` popover trigger** (`SlidersHorizontal` `14px` icon) listing all controls available for the current `StageKind`, grouped into `Annotation Display`, `Object Overlays`, `Scene / Media`, and `View & Navigation`, with per-control pin toggles + `Pin All` / `Reset Pins`.
  - Main flow: Renders pinned controls in deterministic group order separated by subtle vertical hairlines (`h-3.5 w-px bg-border`). Unpinned controls remain directly operable inside the popover without entering the Settings modal.
  - Responsive overflow: When viewport container width shrinks (`@container` / `ResizeObserver`), lower-priority pinned controls gracefully collapse into the overflow/popover rather than wrapping to a second row or clipping.
  - **Single source of truth**: Every control in `ViewportDisplayHeader` reads and writes the existing workbench preference store (`useWorkbenchSettings` / `workbenchSettingsFields.ts`) — zero duplicate state.

### 2. Universal controls & modality capability registry

Define a typed registry `apps/web/src/pages/Workbench/shell/viewportDisplayRegistry.ts`:

```ts
export type ViewportDisplayGroup = "annotation" | "overlay" | "media" | "navigation";

export interface ViewportDisplayControlSpec {
  id: string;
  group: ViewportDisplayGroup;
  stages: ReadonlyArray<StageKind | "camera-subview">;
  defaultPinned: Partial<Record<StageKind | "camera-subview", boolean>>;
  priority: number; // Higher stays visible longer on narrow viewports
}
```

#### Shared controls across `image`, `video`, and `3d`

1. **Annotation Style**:
   - `fillOpacity` (inline compact scrub-pill: drag horizontally or click for popover slider; global `Shift+Wheel` shortcut outside 3D orbit zoom).
   - `strokeWidth` (2D vector border thickness; 3D wireframe thickness where supported).
   - `objectColorMode` (`Class Color` vs. `Random Per-Object Color`; clicking active Random button re-seeds palette for dense same-class separation).
2. **Object Overlay Labels**:
   - Quick toggles for `ID`, `Class`, `Attributes/Tags`, `Author` (mapped to `common.labelContent`) + compact visibility-mode dropdown (`Always` / `On Hover` / `When Selected`, mapped to `common.labelVisibility`).
3. **Selection Camera Behavior**:
   - 3-way selector replacing boolean `focusSelectionEnabled`: `Do Nothing` / `Zoom to Object` / `Center Object` when selecting from the sidebar.
4. **Viewport Framing & Zoom**:
   - `image` / `video`: `ViewZoomSelector` (`-`, `100%` editable/preset dropdown with `Fit` / `100%` / `200%`, `+`) + `Fit` button + `Minimap` toggle.
   - `3d`: `Fit / Reset View` + `BEV (Ortho)` toggle + `TriView Drawer` toggle.

#### Modality-specific extension slots

- **`image`**:
  - `mediaEnhance`: Brightness / Contrast / Gamma sliders + **CLAHE Local Contrast** toggle/preset (replaces raw CSS string input; rendered via isolated image-only filter/GPU pass per [1796915659_cross-modal-media-engine-upgrade.md](1796915659_cross-modal-media-engine-upgrade.md)).
  - `pixelSampling`: `Linear` (smooth) vs. `Nearest` (crisp pixel grid for mask boundary work; maps directly to `image.smoothImage`).
  - `gridOverlay`: Toggle + cell spacing for ultra-high-resolution scanning.
  - `autoSelectOnHover`: Optional hover-selection toggle.
- **`video`**:
  - Compact inline **Track Context Pill** (folding essential current-track identity/state/keyframe-jump actions from the 64px `VideoTrackContextBar.tsx` cleanly into the header or keeping `VideoTrackContextBar` strictly conditional when a track is actively selected, preventing double-header vertical bloat).
  - `trajectoryOverlay`: Toggle + backward/forward frame window + line width to visualize 2D track paths and spot ID switches immediately.
  - `mediaEnhance`: Brightness / Contrast quick popover + `pixelSampling` (un-hardcoding `smoothing = true` in `VideoKonvaMediaLayer.tsx:46`) + `gridOverlay`.
- **`3d`** (coordinated directly with Phase 2 of [1796914552_point-cloud-workbench-optimization.md](1796914552_point-cloud-workbench-optimization.md)):
  - `pointSize`: Popover with independent Perspective & TriView sliders.
  - `pointColorMode`: `Height (P2–P98)` / `Intensity` / `Distance` / `Native RGB` / `Camera RGB` + colormap presets.
  - `zSliceGround`: Quick `Hide Ground` toggle + Z-slice thickness popover.
  - `neighborOverlay`: Quick toggle & `±K` / `keep|cull|align` selector for neighbor boxes & point clouds.
  - `cuboidHelpers`: Toggles for `Edge Dimensions`, `Heading Indicator`, `Cuboid Vicinity`, and `Area of Interest` status chip.
  - `camerasPopover`: Self-vehicle top-down camera layout switcher (`Off / Floating / Docked`, per-camera toggle, layout preset).
  - `followObject`: Keep selected/playing track centered across frames.
- **`camera-subview` (compact variant for 3D 2D camera panels)**:
  - Projected LiDAR point density `%` (`0–100%`), `Depth Hint` toggle, `Local Contrast (CLAHE)` toggle, `Move 3D Camera to Photo Pose` button, camera switcher, and `Enlarge`.

### 3. Pin persistence and schema migration

- Persist `viewportDisplayPins: Record<StageKind, Record<string, boolean>>` and `viewportDisplayPinVersion: number` in user workbench preferences (`localStorage` + user preferences store).
- Follow an explicit additive migration table (`viewportDisplayPinMigrations`) so adding a new default-pinned control (e.g., `pointColorMode` or `objectColorMode`) automatically pins it once for existing users without overwriting controls they explicitly unpinned.

### 4. Retiring fragmented duplicates

- Once `Topbar` hosts unified `Undo/Redo` and `ViewportDisplayHeader` hosts `ViewZoomSelector` + `Fit`, evaluate retiring `FloatingDock.tsx` (or reducing it to an optional canvas-corner compact zoom indicator disabled by default) so the bottom-right canvas corner is completely unobstructed above `PlaybackDock` and `Minimap`.
- Remove `ThreeDWorkbench.tsx`'s floating top-right `CONTROL_BAR` (`2734-2759`) once `BEV` and `Reset View` move into `ViewportDisplayHeader`.
- Remove `diffMode` from `StatusBar.tsx:266-287` once moved to the `Topbar` Review slot, leaving `StatusBar` strictly read-only telemetry.
- Keep `ContextToolbar` strictly scoped to **active-tool parameters** (brush size, SAM polarity, polygon auto-close, box creation mode, point-mask lasso/polygon/brush) and remove duplicated viewport-level preferences from `GeometryToolBar` / `ThreeDToolBar`.

## Staged execution plan

| Phase              | Slice                                                                             | Primary files                                                                                                                                                                                                      | Acceptance criteria                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                            |
| ------------------ | --------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **Phase 0 (Done)** | Contract, Pin persistence & `ViewportDisplayHeader` shell                         | `shell/viewportDisplayRegistry.ts`, `shell/ViewportDisplayHeader.tsx`, `shell/workbenchDisplayControls.tsx`, `shell/workbenchDisplayControls.helpers.ts`                                                           | (1) Declarative registry defines groups, stage eligibility, default pins, and versioned additive pin migrations. (2) `ViewportDisplayHeader` renders a single flat `28px`/`30px` (`--sc-ctrl-h-sm`) row with `Pin` popover, responsive priority overflow, keyboard accessibility, and zero nested card chrome (`lint:css-tokens` clean). (3) Unit tests cover pin persistence, migration idempotency, overflow priority ordering, and preference-bound controls.                                                                                                                                               |
| **Phase 1 (Done)** | Tier 1 `Topbar` cleanup & Review/Undo unification                                 | `shell/Topbar.tsx`, `shell/StatusBar.tsx`, `shell/WorkbenchLayout.tsx`, `shell/WorkbenchStageHost.tsx`, `state/shell/buildWorkbenchLayoutProps.tsx`                                                                | (1) `Topbar` exposes `primaryStageSlot`, unified `Undo/Redo` (including 3D `ThreeDHistoryBridge`) in annotate mode, and `Fullscreen`; `diffMode` removed from `StatusBar` and mounted in Tier 2 `ViewportDisplayHeader` `leadingSlot` for review mode (verified 6/6 in Playwright layout specs at 1440px and 1024px).                                                                                                                                                                                                                                                                                          |
| **Phase 2 (Done)** | `image` & `video` adoption of `ViewportDisplayHeader` & `FloatingDock` retirement | `stages/image/ImageWorkbench.tsx`, `stages/video/VideoWorkbench.tsx`, `stage/VideoKonvaStage.tsx`, `stage/VideoKonvaMediaLayer.tsx`, `stage/VideoTrackContextBar.tsx`, deleted `shell/FloatingDock.tsx`            | (1) Both `image` and `video` mount `ViewportDisplayHeader` in-flow with preference-bound controls (`Opacity` scrub + `Shift+Wheel`, `Border` scrub, `Object Color` Class vs. Random, `Label Overlay`, `Video Trajectory & Reference Predict`, `Media Enhance`, `Pixel Sampling` un-hardcoded in `VideoKonvaMediaLayer`, `Snap Grid`, 3-way `Focus Selection`, `Minimap`, `Neighbor Overlay`) and right-aligned `ViewportZoomControl` (`- / % preset / + / 适应`). (2) `FloatingDock.tsx` deleted and `VideoTrackContextBar` compacted to a single 28px flat strip when idle.                                   |
| **Phase 3 (Done)** | `3d` adoption, camera sub-viewport controls & floating `CONTROL_BAR` retirement   | `stages/three-d/ThreeDWorkbench.tsx`, `stages/three-d/useThreeDDisplayControls.tsx`, `stages/three-d/FloatingCameraPanel.tsx`, `stages/three-d/CameraDockPanel.tsx`, `stages/three-d/ThreeDCameraOverlayLayer.tsx` | (1) `3d` mounts `ViewportDisplayHeader` in-flow above the transparent shared-canvas viewport (`pointSize`, `pointColor`, `zSliceGround`, `aoiBox`, `objectColorMode`, `labelOverlay`, `cuboidHelpers`, `neighborOverlay`, `threeDGridAxis`, `followObject`, `cameraPanels`, right-aligned `俯视` + `重置视角`) and removes the floating top-right `CONTROL_BAR` while preserving Dockview and single-canvas scissor rendering. (2) Floating, docked, and enlarged camera panels adopt the single-row borderless icon bar with projected point density `%`, contrast boost, and `Move 3D camera to photo pose`. |
| **Phase 4 (Done)** | Cross-stage polish, display shortcuts & object color / focus modes                | `state/objectColorModeStore.ts`, `shell/viewportDisplayRegistry.ts`, `shell/ViewportDisplayHeader.tsx`, `shell/workbenchDisplayControls.tsx`, `state/hotkeyBindings.ts`, `state/hotkeys.ts`                        | (1) `Class Color` vs. `Random Per-Object Color` (deterministic per `trackId/id` + re-shufflable seed) wired across `image`, `video`, and `3d` via `ViewportDisplayHeader` and `Shift+H` (`v6` additive pin migration). (2) `Shift+Wheel` fill-opacity adjustment wired in `image` and `video`; 3-way `不跟随 / 居中定位 / 缩放聚焦` selection camera behavior replaces boolean-only toggle; `Alt+V` toggles 3D TriView Dockview panel; all new display shortcuts registered in `hotkeyBindings.ts` / `hotkeys.ts`.                                                                                             |

## Architectural invariants

- Preserve `WorkbenchDockWorkspace` (`dockview-react`, ADR-0072), its `renderTopbar` and `slots.canvas` boundaries, and the 3D shared single-canvas `data-workbench-render-surface` scissor architecture (ADR-0070). `ViewportDisplayHeader` mounts strictly inside `slots.canvas` above `WorkbenchStageHost` (in-flow `30px` opaque strip), keeping all Dockview panel docking/floating/resizing and 3D viewport rect measurement intact.

## Open items

1. **Retirement of `FloatingDock.tsx` (Decided)**: Delete `FloatingDock.tsx` once `Topbar` (`Undo/Redo`) and `ViewportDisplayHeader` (`ViewZoomSelector` + `Fit`) cover 100% of its functions in Phase 2, keeping the bottom-right canvas corner unobstructed above `PlaybackDock` and `Minimap`.
2. **`VideoTrackContextBar` compaction**: Confirm whether `VideoTrackContextBar` should become conditional (only visible while a track is actively selected, compacted to `32px`) or merge its keyframe/track actions directly into the right side of the video `ViewportDisplayHeader`.
3. **Random per-object color seed scope**: Confirm whether randomized per-object colors are deterministic per `(taskId/trackId, seed)` so the same tracked object keeps a consistent color across frames until the user clicks re-randomize.

## Verification

At each phase boundary:

- Automated checks: `pnpm --filter web lint:css-tokens`, `pnpm --filter web typecheck`, and `pnpm --filter web test` (pin migration tests, `ViewportDisplayHeader` responsive/keyboard tests, `Topbar` slot tests, and stage integration tests).
- Live browser verification & Design Gate: fresh `agent-browser` session inspecting `image`, `video`, and `3d` stages at both wide (`1440×900`) and constrained (`1024×768`) widths in light and dark themes (`data-theme`), confirming zero nested card styling, `--sc-ctrl-h-sm` alignment across sibling controls, zero horizontal clipping, and bi-directional sync with Settings.
- Final hygiene: `git diff --check`, plus `YOAO-Labs/YOAO-Docs` user-guide updates and `CHANGELOG.md` entry upon completion.

## Outcome

- Landed commits: `776dd57b1`, `a297557f8` (Phases 0–4 complete across `image`, `video`, and `3d` on `dev`)
- Release milestone: Not yet determined
- User documentation: `YOAO-Labs/YOAO-Docs@eb74956` (`user-guide/workbench/index.md`, `video-track.md`, `settings.md`, `hotkeys.generated.md`)
- Developer documentation: `YOAO-Labs/YOAO-Docs@eb74956` (`dev/concepts/workbench-shell.md`)
- ADR: None
- CHANGELOG: Unreleased `Added` and `Changed` entries added
- Remaining work: Further Scene-mode UI convergence with Video workbench tracked in [1796949339_scene-workbench-video-ui-alignment.md](../1796949339_scene-workbench-video-ui-alignment.md).
