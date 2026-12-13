import { afterEach, describe, expect, it } from "vitest";
import {
  SPLIT_MIN_CANVAS_WIDTH_PX,
  SPLIT_MIN_VIEWPORT_WIDTH_PX,
  SPLIT_RATIO_DEFAULT,
  SPLIT_RATIO_MAX,
  SPLIT_RATIO_MIN,
  canEnableSplitView,
  clampSplitRatio,
  collapseSplitViewToSingleTab,
  enterSplitView,
  getSplitDisabledReason,
  readSessionSplitRatio,
  resolveCanvasViewForLoadedFrame,
  selectCameraTabInView,
  switchSplitActiveSurface,
  toggleSplitView,
  updateSplitRatio,
  writeSessionSplitRatio,
  type MultimodalCanvasView,
} from "./multimodalCanvasView";

afterEach(() => {
  window.sessionStorage.clear();
});

describe("multimodalCanvasView split state transitions", () => {
  it("clamps split ratio to [0.28, 0.72] and falls back to 0.48 on non-finite values", () => {
    expect(clampSplitRatio(0.1)).toBe(SPLIT_RATIO_MIN);
    expect(clampSplitRatio(0.95)).toBe(SPLIT_RATIO_MAX);
    expect(clampSplitRatio(0.55)).toBe(0.55);
    expect(clampSplitRatio(Number.NaN)).toBe(SPLIT_RATIO_DEFAULT);
    expect(clampSplitRatio(Number.POSITIVE_INFINITY)).toBe(SPLIT_RATIO_DEFAULT);
  });

  it("enforces viewport >= 1280px and canvas >= 520px safety floor for split mode", () => {
    expect(canEnableSplitView(1440, 820)).toBe(true);
    expect(getSplitDisabledReason(1440, 820)).toBeNull();
    expect(canEnableSplitView(1440, 0)).toBe(true);
    expect(canEnableSplitView(1440, null)).toBe(true);

    expect(canEnableSplitView(1200, 800)).toBe(false);
    expect(getSplitDisabledReason(1200, 800)).toContain(String(SPLIT_MIN_VIEWPORT_WIDTH_PX));

    expect(canEnableSplitView(1440, SPLIT_MIN_CANVAS_WIDTH_PX - 1)).toBe(false);
    expect(getSplitDisabledReason(1440, SPLIT_MIN_CANVAS_WIDTH_PX - 1)).toContain("画布过窄");
  });

  it("toggles split view on and off while preserving active surface on collapse", () => {
    const from3d = toggleSplitView({ mode: "3d" }, "camera_front", 0.6, true);
    expect(from3d).toEqual({
      mode: "split",
      role: "camera_front",
      activeSurface: "3d",
      splitRatio: 0.6,
    });

    const backTo3d = toggleSplitView(from3d, "camera_front", 0.6, true);
    expect(backTo3d).toEqual({ mode: "3d" });

    const fromCam = toggleSplitView(
      { mode: "camera-2d", role: "camera_left" },
      "camera_front",
      0.35,
      true,
    );
    expect(fromCam).toEqual({
      mode: "split",
      role: "camera_left",
      activeSurface: "camera-2d",
      splitRatio: 0.35,
    });

    const backToCam = toggleSplitView(fromCam, "camera_front", 0.35, true);
    expect(backToCam).toEqual({ mode: "camera-2d", role: "camera_left" });
  });

  it("refuses to enter split when viewport is narrow or no camera exists, but still collapses active split", () => {
    const view3d: MultimodalCanvasView = { mode: "3d" };
    expect(toggleSplitView(view3d, "camera_front", 0.48, false)).toBe(view3d);
    expect(toggleSplitView(view3d, null, 0.48, true)).toBe(view3d);

    const activeSplit: MultimodalCanvasView = {
      mode: "split",
      role: "camera_front",
      activeSurface: "camera-2d",
      splitRatio: 0.5,
    };
    expect(collapseSplitViewToSingleTab(activeSplit)).toEqual({
      mode: "camera-2d",
      role: "camera_front",
    });
    expect(collapseSplitViewToSingleTab({ ...activeSplit, activeSurface: "3d" })).toEqual({
      mode: "3d",
    });
    expect(toggleSplitView(activeSplit, "camera_front", 0.5, false)).toEqual({
      mode: "camera-2d",
      role: "camera_front",
    });
  });

  it("enters split from a camera card and swaps camera in-place when clicking tabs in split mode", () => {
    const entered = enterSplitView({ mode: "3d" }, "camera_back", 0.52, true);
    expect(entered).toEqual({
      mode: "split",
      role: "camera_back",
      activeSurface: "camera-2d",
      splitRatio: 0.52,
    });

    const swapped = selectCameraTabInView(entered, "camera_front");
    expect(swapped).toEqual({
      mode: "split",
      role: "camera_front",
      activeSurface: "camera-2d",
      splitRatio: 0.52,
    });

    const fromSingle = selectCameraTabInView({ mode: "3d" }, "camera_front");
    expect(fromSingle).toEqual({ mode: "camera-2d", role: "camera_front" });

    expect(enterSplitView({ mode: "3d" }, "camera_back", 0.52, false)).toEqual({ mode: "3d" });
  });

  it("switches active surface and updates clamped ratio only in split mode", () => {
    const split: MultimodalCanvasView = {
      mode: "split",
      role: "camera_front",
      activeSurface: "3d",
      splitRatio: 0.48,
    };
    const to2d = switchSplitActiveSurface(split);
    expect(to2d).toEqual({ ...split, activeSurface: "camera-2d" });
    expect(switchSplitActiveSurface(to2d)).toEqual(split);
    expect(switchSplitActiveSurface(split, "3d")).toBe(split);
    expect(switchSplitActiveSurface({ mode: "3d" })).toEqual({ mode: "3d" });

    const resized = updateSplitRatio(split, 0.9);
    expect(resized).toEqual({ ...split, splitRatio: SPLIT_RATIO_MAX });
    expect(updateSplitRatio({ mode: "3d" }, 0.6)).toEqual({ mode: "3d" });
  });

  it("persists and clamps split ratio in sessionStorage", () => {
    expect(readSessionSplitRatio()).toBe(SPLIT_RATIO_DEFAULT);
    writeSessionSplitRatio(0.61);
    expect(readSessionSplitRatio()).toBe(0.61);
    writeSessionSplitRatio(0.05);
    expect(readSessionSplitRatio()).toBe(SPLIT_RATIO_MIN);
  });
});

describe("resolveCanvasViewForLoadedFrame", () => {
  it("preserves camera-2d and split views across same-scene frame switches when the camera exists", () => {
    const camView: MultimodalCanvasView = { mode: "camera-2d", role: "camera_front" };
    const nextCam = resolveCanvasViewForLoadedFrame({
      canvasView: camView,
      previousContext: { sceneId: "scene-1", taskId: "task-1" },
      currentTaskId: "task-2",
      currentSceneId: "scene-1",
      availableCameraRoles: ["camera_front", "camera_rear"],
    });
    expect(nextCam).toEqual({ kind: "keep" });

    const splitView: MultimodalCanvasView = {
      mode: "split",
      role: "camera_front",
      activeSurface: "camera-2d",
      splitRatio: 0.55,
    };
    const nextSplit = resolveCanvasViewForLoadedFrame({
      canvasView: splitView,
      previousContext: { sceneId: "scene-1", taskId: "task-2" },
      currentTaskId: "task-3",
      currentSceneId: "scene-1",
      availableCameraRoles: ["camera_front"],
    });
    expect(nextSplit).toEqual({ kind: "keep" });
  });

  it("silently resets to 3d when switching to a different scene or non-scene task", () => {
    const camView: MultimodalCanvasView = { mode: "camera-2d", role: "camera_front" };
    expect(
      resolveCanvasViewForLoadedFrame({
        canvasView: camView,
        previousContext: { sceneId: "scene-1", taskId: "task-1" },
        currentTaskId: "task-9",
        currentSceneId: "scene-2",
        availableCameraRoles: ["camera_front"],
      }),
    ).toEqual({
      kind: "reset-context",
      nextView: { mode: "3d" },
    });

    expect(
      resolveCanvasViewForLoadedFrame({
        canvasView: { mode: "split", role: "camera_front", activeSurface: "3d", splitRatio: 0.48 },
        previousContext: { sceneId: "scene-1", taskId: "task-1" },
        currentTaskId: "task-standalone",
        currentSceneId: null,
        availableCameraRoles: ["camera_front"],
      }),
    ).toEqual({
      kind: "reset-context",
      nextView: { mode: "3d" },
    });
  });

  it("falls back to 3d with a missing-camera toast notice when the loaded frame lacks the active role", () => {
    const camView: MultimodalCanvasView = { mode: "camera-2d", role: "camera_rear" };
    expect(
      resolveCanvasViewForLoadedFrame({
        canvasView: camView,
        previousContext: { sceneId: "scene-1", taskId: "task-1" },
        currentTaskId: "task-2",
        currentSceneId: "scene-1",
        availableCameraRoles: ["camera_front"],
      }),
    ).toEqual({
      kind: "fallback-missing-camera",
      nextView: { mode: "3d" },
      missingRole: "camera_rear",
      message: "当前帧缺少「camera_rear」相机，已切回 3D 点云视角",
    });

    expect(
      resolveCanvasViewForLoadedFrame({
        canvasView: {
          mode: "split",
          role: "camera_rear",
          activeSurface: "camera-2d",
          splitRatio: 0.48,
        },
        previousContext: { sceneId: "scene-1", taskId: "task-1" },
        currentTaskId: "task-2",
        currentSceneId: "scene-1",
        availableCameraRoles: ["camera_front"],
      }),
    ).toEqual({
      kind: "fallback-missing-camera",
      nextView: { mode: "3d" },
      missingRole: "camera_rear",
      message: "当前帧缺少「camera_rear」相机，已切回 3D 点云视角",
    });

    expect(
      resolveCanvasViewForLoadedFrame({
        canvasView: { mode: "3d" },
        previousContext: { sceneId: "scene-1", taskId: "task-1" },
        currentTaskId: "task-2",
        currentSceneId: "scene-1",
        availableCameraRoles: [],
      }),
    ).toEqual({ kind: "keep" });
  });
});
