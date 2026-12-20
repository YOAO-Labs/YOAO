import { renderHook } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import type { AnnotationResponse, PointCloudCameraOut } from "@/types";
import { HOTKEYS, dispatchKey, type DispatchCtx } from "./hotkeys";
import {
  getMultimodalActiveSurface,
  getMultimodalCameraRole,
  type MultimodalCanvasView,
} from "./useWorkbenchState";
import {
  cycleCameraRole,
  orderCamerasByOrientation,
  partitionMultimodalAnnotations,
} from "../stages/three-d/multimodalAnnotations";
import { useThreeDNavigation } from "../stages/three-d/useThreeDNavigation";
import type { PointCloudScene } from "../stages/three-d/PointCloudScene";

function dispatch(init: KeyboardEventInit, ctx: Partial<DispatchCtx>) {
  return dispatchKey(new KeyboardEvent("keydown", init), {
    isInputFocused: false,
    hasSelection: false,
    pendingActive: false,
    stage: "threed",
    ...ctx,
  });
}

describe("multimodal activeSurface hotkey isolation", () => {
  it("routes 2D vector tool keys on camera-2d surface while omitting mask and AI shortcuts", () => {
    const camCtx: Partial<DispatchCtx> = { stage: "threed", multimodalSurface: "camera-2d" };
    expect(dispatch({ key: "v" }, camCtx)).toEqual({ type: "setTool", tool: "select" });
    expect(dispatch({ key: "b" }, camCtx)).toEqual({ type: "setTool", tool: "box" });
    expect(dispatch({ key: "w" }, camCtx)).toEqual({ type: "setTool", tool: "rotated-box" });
    expect(dispatch({ key: "p" }, camCtx)).toEqual({ type: "setTool", tool: "polygon" });
    expect(dispatch({ key: "l" }, camCtx)).toEqual({ type: "setTool", tool: "polyline" });
    expect(dispatch({ key: "f" }, camCtx)).toEqual({ type: "setTool", tool: "keypoint" });
    expect(dispatch({ key: " " }, camCtx)).toEqual({ type: "spacePanOn" });
    expect(dispatch({ key: "0", ctrlKey: true }, camCtx)).toEqual({ type: "fitReset" });

    expect(dispatch({ key: "m" }, camCtx)).toBeNull();
    expect(dispatch({ key: "s" }, camCtx)).toBeNull();
    expect(dispatch({ key: "g" }, camCtx)).toBeNull();
    expect(dispatch({ key: "l" }, { ...camCtx, hasSelection: true })).toBeNull();
  });

  it("keeps 2D tool keys isolated from the 3d surface", () => {
    const threeDCtx: Partial<DispatchCtx> = { stage: "threed", multimodalSurface: "3d" };
    expect(dispatch({ key: "b" }, threeDCtx)).toBeNull();
    expect(dispatch({ key: "p" }, threeDCtx)).toBeNull();
    expect(dispatch({ key: "w" }, threeDCtx)).toBeNull();
    expect(dispatch({ key: "l" }, threeDCtx)).toBeNull();
    expect(dispatch({ key: "f" }, threeDCtx)).toBeNull();
    expect(dispatch({ key: " " }, threeDCtx)).toBeNull();
    expect(dispatch({ key: "Delete" }, threeDCtx)).toBeNull();
  });

  it("dispatches Alt+0, Alt+[, Alt+] on both surfaces without hijacking [ / ] or Alt+T", () => {
    for (const surface of ["3d", "camera-2d"] as const) {
      const ctx: Partial<DispatchCtx> = {
        stage: "threed",
        multimodalSurface: surface,
        hasSelection: true,
      };
      expect(dispatch({ key: "0", altKey: true }, ctx)).toEqual({ type: "multimodalView3D" });
      expect(dispatch({ key: "[", altKey: true }, ctx)).toEqual({
        type: "multimodalCycleCamera",
        dir: -1,
      });
      expect(dispatch({ key: "]", altKey: true }, ctx)).toEqual({
        type: "multimodalCycleCamera",
        dir: 1,
      });
      expect(dispatch({ key: "[" }, ctx)).toBeNull();
      expect(dispatch({ key: "]" }, ctx)).toBeNull();
      expect(dispatch({ key: "t", altKey: true }, ctx)).toBeNull();
    }
  });

  it("dispatches Alt+S and Alt+Backquote on both surfaces without regressing plain Tab or Backquote", () => {
    for (const surface of ["3d", "camera-2d"] as const) {
      const ctx: Partial<DispatchCtx> = {
        stage: "threed",
        multimodalSurface: surface,
        hasSelection: true,
      };
      expect(dispatch({ code: "KeyS", key: "s", altKey: true }, ctx)).toEqual({
        type: "multimodalToggleSplit",
      });
      expect(dispatch({ code: "KeyS", key: "ß", altKey: true }, ctx)).toEqual({
        type: "multimodalToggleSplit",
      });
      expect(dispatch({ code: "Backquote", key: "`", altKey: true }, ctx)).toEqual({
        type: "multimodalSwitchSplitSurface",
      });
      expect(dispatch({ code: "Backquote", key: "Dead", altKey: true }, ctx)).toEqual({
        type: "multimodalSwitchSplitSurface",
      });
      expect(dispatch({ key: "Tab" }, ctx)).toEqual({
        type: "imageCycleInCategory",
        dir: 1,
      });
      expect(dispatch({ key: "Tab", shiftKey: true }, ctx)).toEqual({
        type: "imageCycleInCategory",
        dir: -1,
      });
      expect(dispatch({ code: "Backquote", key: "`" }, ctx)).toEqual({
        type: "imageStepCategory",
        dir: 1,
      });
      expect(dispatch({ code: "Backquote", key: "~", shiftKey: true }, ctx)).toEqual({
        type: "imageStepCategory",
        dir: -1,
      });
    }

    const byId = new Map(HOTKEYS.map((item) => [item.id, item.keys]));
    expect(byId.get("threed.canvas.toggleSplit")).toEqual(["Alt", "S"]);
    expect(byId.get("threed.canvas.switchSplitSurface")).toEqual(["Alt", "`"]);
  });

  function renderNavigation(keyboardEnabled: boolean, selected: boolean) {
    const flyStep = vi.fn();
    const fitBox = { size: vi.fn(), bottom: vi.fn(), size_and_bottom: vi.fn() };
    const setStandardView = vi.fn();
    const setAoiBox = vi.fn();
    const setAllowPitchRollGizmo = vi.fn();
    const setLockedOrbitTarget = vi.fn();
    const onToggleTriView = vi.fn();
    const setDraftPsr = vi.fn();
    const setForm = vi.fn();
    const updateAnnotationWithHistory = vi.fn();

    const sceneRef = {
      current: {
        flyStep,
        setStandardView,
        setAoiBox,
        setAllowPitchRollGizmo,
        setLockedOrbitTarget,
        getViewState: () => ({
          position: [0, 0, 10],
          target: [0, 0, 0],
          up: [0, 0, 1],
          mode: "orbit" as const,
        }),
      } as unknown as PointCloudScene,
    };

    const selectedBox = {
      id: "box-1",
      center: [1, 2, 0] as [number, number, number],
      size: [4, 2, 1.5] as [number, number, number],
      rotation: [0, 0, 0] as [number, number, number],
      color: "#38bdf8",
      selected: true,
      label: "Car",
    };

    const { rerender } = renderHook(
      ({ keyboardEnabled, selected, editable }) =>
        useThreeDNavigation({
          sceneRef,
          rendererStatus: null,
          stats: null,
          taskId: "t1",
          effectiveTaskId: "t1",
          axisConvention: "iso_8855",
          annotations: [],
          boxes: [selectedBox],
          selectedId: selected ? selectedBox.id : null,
          selectedBox: selected ? selectedBox : null,
          selectedAnn: null,
          selectedPsrEditable: editable,
          fitBox,
          selectedTrackId: null,
          playbackTrackId: null,
          setDraftPsr,
          setForm,
          updateAnnotationWithHistory,
          onToggleTriView,
          keyboardEnabled,
        }),
      { initialProps: { keyboardEnabled, selected, editable: true } },
    );
    return { rerender, flyStep, fitBox, onToggleTriView, setDraftPsr, setStandardView };
  }

  it("gates useThreeDNavigation global keydown handlers when keyboardEnabled is false", () => {
    const { rerender, onToggleTriView, setDraftPsr, setStandardView, fitBox } = renderNavigation(
      false,
      true,
    );
    window.dispatchEvent(new KeyboardEvent("keydown", { key: "z" }));
    expect(fitBox.size_and_bottom).not.toHaveBeenCalled();

    window.dispatchEvent(new KeyboardEvent("keydown", { key: "v", altKey: true }));
    window.dispatchEvent(new KeyboardEvent("keydown", { key: "a", altKey: true }));
    window.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowRight", altKey: true }));
    window.dispatchEvent(new KeyboardEvent("keydown", { key: "w" }));
    window.dispatchEvent(new KeyboardEvent("keydown", { code: "Numpad7", key: "7" }));

    expect(onToggleTriView).not.toHaveBeenCalled();
    expect(setDraftPsr).not.toHaveBeenCalled();
    expect(setStandardView).not.toHaveBeenCalled();

    rerender({ keyboardEnabled: true, selected: true, editable: true });

    window.dispatchEvent(new KeyboardEvent("keydown", { key: "v", altKey: true }));
    window.dispatchEvent(new KeyboardEvent("keydown", { code: "Numpad7", key: "7" }));
    expect(onToggleTriView).toHaveBeenCalledTimes(1);
    expect(setStandardView).toHaveBeenCalledTimes(1);
  });

  it("stops flight on pagehide and requires a fresh keydown", () => {
    vi.useFakeTimers();
    try {
      const { flyStep } = renderNavigation(true, false);
      window.dispatchEvent(new KeyboardEvent("keydown", { key: "w" }));
      vi.advanceTimersByTime(20);
      expect(flyStep).toHaveBeenCalled();
      flyStep.mockClear();
      window.dispatchEvent(new Event("pagehide"));
      window.dispatchEvent(new KeyboardEvent("keydown", { key: "w", repeat: true }));
      vi.advanceTimersByTime(40);
      expect(flyStep).not.toHaveBeenCalled();
      window.dispatchEvent(new KeyboardEvent("keydown", { key: "w" }));
      vi.advanceTimersByTime(20);
      expect(flyStep).toHaveBeenCalled();
      window.dispatchEvent(new KeyboardEvent("keyup", { key: "w" }));
    } finally {
      vi.useRealTimers();
    }
  });

  it.each([
    ["w", "forward"],
    ["a", "left"],
    ["s", "backward"],
    ["d", "right"],
    ["q", "down"],
    ["e", "up"],
  ])("%s always flies %s regardless of box selection", (key, direction) => {
    vi.useFakeTimers();
    try {
      const { rerender, flyStep, fitBox } = renderNavigation(true, false);
      for (const selected of [false, true]) {
        rerender({ keyboardEnabled: true, selected, editable: true });
        for (const shiftKey of [false, true]) {
          window.dispatchEvent(new KeyboardEvent("keydown", { key, shiftKey }));
          vi.advanceTimersByTime(20);
          expect(flyStep).toHaveBeenCalledWith(
            expect.objectContaining({ [direction]: true, boost: shiftKey }),
            expect.any(Number),
          );
          window.dispatchEvent(new KeyboardEvent("keyup", { key }));
          flyStep.mockClear();
          vi.advanceTimersByTime(20);
          expect(flyStep).not.toHaveBeenCalled();
        }
      }
      expect(fitBox.size_and_bottom).not.toHaveBeenCalled();
      expect(fitBox.size).not.toHaveBeenCalled();
      expect(fitBox.bottom).not.toHaveBeenCalled();
    } finally {
      vi.useRealTimers();
    }
  });

  it("fits only an editable selection with Z and leaves undo and redo alone", () => {
    vi.useFakeTimers();
    try {
      const { rerender, flyStep, fitBox } = renderNavigation(true, false);
      const press = (options: KeyboardEventInit = {}) =>
        window.dispatchEvent(new KeyboardEvent("keydown", { key: "z", ...options }));
      press();
      rerender({ keyboardEnabled: true, selected: true, editable: false });
      press();
      rerender({ keyboardEnabled: true, selected: true, editable: true });
      press({ ctrlKey: true });
      press({ metaKey: true, shiftKey: true });
      press({ key: "q", altKey: true });
      expect(fitBox.size_and_bottom).not.toHaveBeenCalled();
      expect(fitBox.size).not.toHaveBeenCalled();
      expect(fitBox.bottom).not.toHaveBeenCalled();
      press();
      press({ repeat: true });
      press({ key: "Z", shiftKey: true });
      press({ altKey: true });
      vi.advanceTimersByTime(20);
      expect(flyStep).not.toHaveBeenCalled();
      expect(fitBox.size_and_bottom).toHaveBeenCalledTimes(1);
      expect(fitBox.size).toHaveBeenCalledTimes(1);
      expect(fitBox.bottom).toHaveBeenCalledTimes(1);
    } finally {
      vi.useRealTimers();
    }
  });
});

describe("multimodal view state & annotation partitioning", () => {
  it("derives activeSurface and camera role purely from canvasView", () => {
    const view3d: MultimodalCanvasView = { mode: "3d" };
    const viewCam: MultimodalCanvasView = { mode: "camera-2d", role: "camera_front" };
    const viewSplit: MultimodalCanvasView = {
      mode: "split",
      role: "camera_front",
      activeSurface: "3d",
      splitRatio: 0.5,
    };
    expect(getMultimodalActiveSurface(view3d)).toBe("3d");
    expect(getMultimodalCameraRole(view3d)).toBeNull();
    expect(getMultimodalActiveSurface(viewCam)).toBe("camera-2d");
    expect(getMultimodalCameraRole(viewCam)).toBe("camera_front");
    expect(getMultimodalActiveSurface(viewSplit)).toBe("3d");
    expect(getMultimodalCameraRole(viewSplit)).toBe("camera_front");
  });

  it("partitions primary 3D annotations from camera 2D annotations without leakage", () => {
    const rows = [
      { id: "a3d-1", sensor_role: null, geometry: { type: "box_3d" } },
      { id: "a3d-2", sensor_role: undefined, geometry: { type: "point_mask_3d" } },
      { id: "cam-front-1", sensor_role: "camera_front", geometry: { type: "bbox" } },
      { id: "cam-back-1", sensor_role: "camera_back", geometry: { type: "polygon" } },
    ] as unknown as AnnotationResponse[];

    const result = partitionMultimodalAnnotations(rows);
    expect(result.primaryAnnotations.map((a) => a.id)).toEqual(["a3d-1", "a3d-2"]);
    expect(result.cameraAnnotations.map((a) => a.id)).toEqual(["cam-front-1", "cam-back-1"]);
    expect(result.cameraAnnotationsByRole.camera_front?.map((a) => a.id)).toEqual(["cam-front-1"]);
    expect(result.cameraAnnotationsByRole.camera_back?.map((a) => a.id)).toEqual(["cam-back-1"]);
  });

  it("orders cameras by orientation and cycles forward/backward cleanly", () => {
    const cams: PointCloudCameraOut[] = [
      { dataset_item_id: "1", role: "camera_back", name: "后" },
      { dataset_item_id: "2", role: "camera_front_left", name: "前左" },
      { dataset_item_id: "3", role: "camera_front", name: "前" },
    ];
    const ordered = orderCamerasByOrientation(cams);
    expect(ordered.map((c) => c.role)).toEqual([
      "camera_front",
      "camera_front_left",
      "camera_back",
    ]);
    expect(cycleCameraRole(ordered, null, 1)).toBe("camera_front");
    expect(cycleCameraRole(ordered, null, -1)).toBe("camera_back");
    expect(cycleCameraRole(ordered, "camera_front", 1)).toBe("camera_front_left");
    expect(cycleCameraRole(ordered, "camera_front", -1)).toBe("camera_back");
  });
});
