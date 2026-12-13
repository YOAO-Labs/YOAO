import { createRef } from "react";
import { act, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { PointCloudCameraOut } from "@/types";
import { orderCamerasByOrientation } from "./multimodalAnnotations";
import {
  MultimodalCanvasDockview,
  type MultimodalCanvasDockHandle,
} from "./MultimodalCanvasDockview";
import {
  CANVAS_DOCK_STORAGE_KEY,
  type MultimodalCanvasDockState,
} from "./multimodalCanvasDockLayout";

const CAMERAS: PointCloudCameraOut[] = [
  {
    dataset_item_id: "c-back",
    role: "camera_back",
    name: "后视",
    calibration: null,
  },
  {
    dataset_item_id: "c-front",
    role: "camera_front",
    name: "前视",
    calibration: {
      intrinsic: [1000, 0, 960, 0, 1000, 540, 0, 0, 1],
      extrinsic: [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1],
    },
  },
  {
    dataset_item_id: "c-side",
    role: "camera_side",
    name: "侧视",
    calibration: {
      intrinsic: [1000, 0, 960, 0, 1000, 540, 0, 0, 1],
      extrinsic: [0, 1, 0, 0, -1, 0, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1],
    },
  },
];

function latestDockState(spy: {
  mock: { calls: Array<[MultimodalCanvasDockState]> };
}): MultimodalCanvasDockState | undefined {
  return spy.mock.calls[spy.mock.calls.length - 1]?.[0];
}

describe("MultimodalCanvasDockview", () => {
  beforeEach(() => {
    window.sessionStorage.clear();
  });

  it("renders Chrome-style tabs with counts and uncalibrated badges, switches views, and tracks gpu group dataset", () => {
    const onDockStateChange = vi.fn<(state: MultimodalCanvasDockState) => void>();
    const onThreeDViewportResize = vi.fn();
    render(
      <MultimodalCanvasDockview
        cameras={CAMERAS}
        countsByRole={{ camera_front: 4, camera_side: 0, camera_back: 1 }}
        canSplit
        contextKey="scene:s1"
        taskId="t1"
        sceneId="s1"
        onDockStateChange={onDockStateChange}
        onThreeDViewportResize={onThreeDViewportResize}
        renderThreeDPanel={({ visible, focused }) => (
          <div
            data-testid="three-d-body"
            data-visible={String(visible)}
            data-focused={String(focused)}
          >
            3D
          </div>
        )}
        renderCameraPanel={({ camera, visible, focused }) => (
          <div
            data-testid={`camera-body-${camera.role}`}
            data-visible={String(visible)}
            data-focused={String(focused)}
          >
            {camera.name}
          </div>
        )}
      />,
    );

    expect(screen.getByTestId("multimodal-canvas-tab-bar")).toBeInTheDocument();
    expect(screen.getByTestId("multimodal-tab-3d")).toBeInTheDocument();
    expect(screen.queryByTestId("multimodal-tab-close-3d")).toBeNull();
    expect(screen.getByTestId("multimodal-tab-count-camera_front")).toHaveTextContent("4");
    expect(screen.getByTestId("multimodal-tab-count-camera_side")).toHaveTextContent("0");
    expect(screen.getByTestId("multimodal-tab-count-camera_back")).toHaveTextContent("1");
    expect(screen.getByTestId("multimodal-tab-uncalibrated-camera_back")).toHaveTextContent(
      "未标定",
    );
    expect(screen.queryByTestId("multimodal-tab-uncalibrated-camera_front")).toBeNull();

    const dockHost = screen.getByTestId("multimodal-canvas-split-container");
    expect(dockHost).toHaveAttribute("data-canvas-mode", "3d");
    const groupEl = document.querySelector<HTMLElement>("[data-workbench-gpu-group]");
    expect(groupEl?.dataset.workbenchGpuGroup).toBe("true");

    fireEvent.click(screen.getByTestId("multimodal-tab-camera_front"));
    expect(dockHost).toHaveAttribute("data-canvas-mode", "camera-2d");
    expect(screen.getByTestId("camera-body-camera_front")).toHaveAttribute("data-focused", "true");
    expect(groupEl?.dataset.workbenchGpuGroup).toBe("false");

    const latestCameraState = latestDockState(onDockStateChange);
    expect(latestCameraState?.isThreeDVisible).toBe(false);
    expect(latestCameraState?.activeSurface).toBe("camera-2d");
    expect(latestCameraState?.activeCameraRole).toBe("camera_front");

    fireEvent.click(screen.getByTestId("multimodal-tab-3d"));
    expect(dockHost).toHaveAttribute("data-canvas-mode", "3d");
    expect(groupEl?.dataset.workbenchGpuGroup).toBe("true");
    expect(onThreeDViewportResize).toHaveBeenCalled();
  });

  it("toggles 3D | 2D split, focuses panes on pointerdown, cycles groups, and collapses back cleanly", () => {
    const dockRef = createRef<MultimodalCanvasDockHandle>();
    const onDockStateChange = vi.fn<(state: MultimodalCanvasDockState) => void>();

    render(
      <MultimodalCanvasDockview
        dockRef={dockRef}
        cameras={CAMERAS}
        countsByRole={{}}
        canSplit
        contextKey="scene:s1"
        taskId="t1"
        sceneId="s1"
        onDockStateChange={onDockStateChange}
        renderThreeDPanel={({ visible, focused }) => (
          <div
            data-testid="three-d-body"
            data-visible={String(visible)}
            data-focused={String(focused)}
          >
            3D
          </div>
        )}
        renderCameraPanel={({ camera, visible, focused }) => (
          <div
            data-testid={`camera-body-${camera.role}`}
            data-visible={String(visible)}
            data-focused={String(focused)}
          >
            {camera.name}
          </div>
        )}
      />,
    );

    const container = screen.getByTestId("multimodal-canvas-split-container");
    fireEvent.click(screen.getByTestId("multimodal-split-toggle"));
    expect(container).toHaveAttribute("data-canvas-mode", "split");
    expect(screen.getByTestId("multimodal-split-pane-3d")).toHaveAttribute(
      "data-surface-active",
      "true",
    );
    expect(screen.getByTestId("multimodal-split-pane-2d")).toHaveAttribute(
      "data-surface-active",
      "false",
    );
    expect(screen.getByTestId("multimodal-tab-focus-dot-3d")).toBeInTheDocument();

    const groups = [...document.querySelectorAll<HTMLElement>("[data-workbench-gpu-group]")];
    expect(groups).toHaveLength(2);
    expect(groups.filter((el) => el.dataset.workbenchGpuGroup === "true")).toHaveLength(1);
    expect(groups.filter((el) => el.dataset.workbenchGpuGroup === "false")).toHaveLength(1);

    fireEvent.pointerDown(screen.getByTestId("camera-body-camera_front"));
    expect(screen.getByTestId("multimodal-split-pane-2d")).toHaveAttribute(
      "data-surface-active",
      "true",
    );
    expect(screen.getByTestId("multimodal-split-pane-3d")).toHaveAttribute(
      "data-surface-active",
      "false",
    );

    act(() => dockRef.current?.cycleActiveGroup());
    expect(screen.getByTestId("multimodal-split-pane-3d")).toHaveAttribute(
      "data-surface-active",
      "true",
    );

    fireEvent.click(screen.getByTestId("multimodal-split-toggle"));
    expect(container).toHaveAttribute("data-canvas-mode", "3d");
    expect(document.querySelectorAll("[data-workbench-gpu-group]")).toHaveLength(1);
  });

  it("supports group menu split right/below, multi-camera simultaneous rendering with single keyboardEnabled focus, close, + reopen, and reset", async () => {
    const dockRef = createRef<MultimodalCanvasDockHandle>();
    const onDockStateChange = vi.fn<(state: MultimodalCanvasDockState) => void>();

    render(
      <MultimodalCanvasDockview
        dockRef={dockRef}
        cameras={CAMERAS}
        countsByRole={{ camera_front: 2 }}
        canSplit
        contextKey="scene:s1"
        taskId="t1"
        sceneId="s1"
        onDockStateChange={onDockStateChange}
        renderThreeDPanel={() => <div data-testid="three-d-body">3D</div>}
        renderCameraPanel={({ camera, visible, focused }) => (
          <div
            data-testid={`camera-body-${camera.role}`}
            data-visible={String(visible)}
            data-keyboard={String(focused)}
          >
            {camera.name}
          </div>
        )}
      />,
    );

    fireEvent.click(screen.getByTestId("multimodal-tab-camera_front"));
    fireEvent.click(screen.getByTestId("multimodal-group-menu-trigger"));
    fireEvent.click(await screen.findByRole("menuitem", { name: "向右拆分" }));

    expect(screen.getByTestId("multimodal-canvas-split-container")).toHaveAttribute(
      "data-canvas-mode",
      "split",
    );

    fireEvent.click(screen.getByTestId("multimodal-tab-camera_side"));
    fireEvent.click(screen.getByTestId("multimodal-group-menu-trigger"));
    fireEvent.click(await screen.findByRole("menuitem", { name: "向下拆分" }));

    const frontBody = screen.getByTestId("camera-body-camera_front");
    const sideBody = screen.getByTestId("camera-body-camera_side");
    expect(frontBody).toHaveAttribute("data-visible", "true");
    expect(sideBody).toHaveAttribute("data-visible", "true");
    expect(sideBody).toHaveAttribute("data-keyboard", "true");
    expect(frontBody).toHaveAttribute("data-keyboard", "false");

    const allCamMultiState = latestDockState(onDockStateChange);
    expect(allCamMultiState?.groupCount).toBe(3);
    expect(allCamMultiState?.isThreeDVisible).toBe(false);
    expect([...(allCamMultiState?.visibleCameraRoles ?? [])].sort()).toEqual([
      "camera_back",
      "camera_front",
      "camera_side",
    ]);

    fireEvent.click(screen.getByTestId("multimodal-tab-3d"));
    const threeDMultiState = latestDockState(onDockStateChange);
    expect(threeDMultiState?.isThreeDVisible).toBe(true);
    expect([...(threeDMultiState?.visibleCameraRoles ?? [])].sort()).toEqual([
      "camera_front",
      "camera_side",
    ]);
    expect(screen.getByTestId("multimodal-split-pane-3d")).toHaveAttribute(
      "data-surface-active",
      "true",
    );

    const visitedPanes: string[] = [];
    for (let i = 0; i < 3; i += 1) {
      act(() => dockRef.current?.cycleActiveGroup());
      const state = latestDockState(onDockStateChange);
      visitedPanes.push(
        state?.activeSurface === "3d" ? "3d" : `cam:${state?.activeCameraRole ?? ""}`,
      );
    }
    expect(new Set(visitedPanes)).toEqual(new Set(["3d", "cam:camera_front", "cam:camera_side"]));

    fireEvent.click(screen.getByTestId("multimodal-group-menu-trigger"));
    fireEvent.click(await screen.findByRole("menuitem", { name: "最大化当前窗格" }));
    expect(latestDockState(onDockStateChange)?.canvasView.mode).not.toBe("split");
    fireEvent.click(screen.getByTestId("multimodal-group-menu-trigger"));
    fireEvent.click(await screen.findByRole("menuitem", { name: "还原窗格" }));
    expect(latestDockState(onDockStateChange)?.canvasView.mode).toBe("split");

    fireEvent.click(screen.getByTestId("multimodal-tab-close-camera_side"));
    expect(screen.queryByTestId("multimodal-tab-camera_side")).toBeNull();

    fireEvent.click(screen.getByTestId("multimodal-add-camera-trigger"));
    fireEvent.click(await screen.findByTestId("multimodal-add-camera-split-camera_side"));
    expect(screen.getByTestId("multimodal-tab-camera_side")).toBeInTheDocument();
    expect(screen.getByTestId("multimodal-canvas-split-container")).toHaveAttribute(
      "data-canvas-mode",
      "split",
    );

    fireEvent.click(screen.getByTestId("multimodal-group-menu-trigger"));
    fireEvent.click(await screen.findByRole("menuitem", { name: "重置画布布局" }));
    expect(screen.getByTestId("multimodal-canvas-split-container")).toHaveAttribute(
      "data-canvas-mode",
      "3d",
    );
    expect(document.querySelectorAll("[data-workbench-gpu-group]")).toHaveLength(1);
    expect(screen.getByTestId("multimodal-tab-camera_front")).toBeInTheDocument();
    expect(screen.getByTestId("multimodal-tab-camera_side")).toBeInTheDocument();
    expect(screen.getByTestId("multimodal-tab-camera_back")).toBeInTheDocument();
  });

  it("keeps the 3D slot mounted across tab switches and splits and supports imperative camera cycling", () => {
    const dockRef = createRef<MultimodalCanvasDockHandle>();
    const mountedSlots: Array<HTMLDivElement | null> = [];
    const onDockStateChange = vi.fn<(state: MultimodalCanvasDockState) => void>();

    render(
      <MultimodalCanvasDockview
        dockRef={dockRef}
        cameras={CAMERAS}
        countsByRole={{}}
        canSplit
        contextKey="scene:s1"
        taskId="t1"
        sceneId="s1"
        onDockStateChange={onDockStateChange}
        onThreeDSlotMount={(slot) => mountedSlots.push(slot)}
        renderCameraPanel={({ camera }) => (
          <div data-testid={`camera-body-${camera.role}`}>{camera.name}</div>
        )}
      />,
    );

    const initialSlot = mountedSlots.find((slot) => slot !== null);
    expect(initialSlot).toBeInstanceOf(HTMLDivElement);

    const orderedRoles = orderCamerasByOrientation(CAMERAS).map((cam) => cam.role);
    const frontIdx = orderedRoles.indexOf("camera_front");
    const nextExpectedRole = orderedRoles[(frontIdx + 1) % orderedRoles.length];

    act(() => dockRef.current?.openCamera("camera_front", { split: "right" }));
    expect(screen.getByTestId("multimodal-canvas-split-container")).toHaveAttribute(
      "data-canvas-mode",
      "split",
    );
    expect(latestDockState(onDockStateChange)?.activeCameraRole).toBe("camera_front");

    act(() => dockRef.current?.cycleCamera(1));
    expect(latestDockState(onDockStateChange)?.activeCameraRole).toBe(nextExpectedRole);

    act(() => dockRef.current?.cycleCamera(-1));
    expect(latestDockState(onDockStateChange)?.activeCameraRole).toBe("camera_front");

    act(() => dockRef.current?.activateThreeD());
    expect(latestDockState(onDockStateChange)?.activeSurface).toBe("3d");

    act(() => dockRef.current?.resetLayout());
    expect(screen.getByTestId("multimodal-canvas-split-container")).toHaveAttribute(
      "data-canvas-mode",
      "3d",
    );

    expect(mountedSlots.filter((slot) => slot !== null)).toEqual([initialSlot]);
    expect(mountedSlots.filter((slot) => slot === null)).toHaveLength(0);
  });

  it("disables split toggle and auto-collapses when canSplit becomes false", () => {
    const onDockStateChange = vi.fn<(state: MultimodalCanvasDockState) => void>();
    const { rerender } = render(
      <MultimodalCanvasDockview
        cameras={CAMERAS}
        countsByRole={{}}
        canSplit
        contextKey="scene:s1"
        taskId="t1"
        sceneId="s1"
        onDockStateChange={onDockStateChange}
        renderThreeDPanel={() => <div>3D</div>}
        renderCameraPanel={({ camera }) => <div>{camera.name}</div>}
      />,
    );

    fireEvent.click(screen.getByTestId("multimodal-tab-camera_front"));
    fireEvent.click(screen.getByTestId("multimodal-split-toggle"));
    expect(screen.getByTestId("multimodal-canvas-split-container")).toHaveAttribute(
      "data-canvas-mode",
      "split",
    );

    rerender(
      <MultimodalCanvasDockview
        cameras={CAMERAS}
        countsByRole={{}}
        canSplit={false}
        splitDisabledReason="需要视口宽度 ≥ 1280px"
        contextKey="scene:s1"
        taskId="t1"
        sceneId="s1"
        onDockStateChange={onDockStateChange}
        renderThreeDPanel={() => <div>3D</div>}
        renderCameraPanel={({ camera }) => <div>{camera.name}</div>}
      />,
    );

    expect(screen.getByTestId("multimodal-canvas-split-container")).toHaveAttribute(
      "data-canvas-mode",
      "camera-2d",
    );
    expect(screen.getByTestId("multimodal-split-toggle")).toBeDisabled();
    expect(document.querySelectorAll("[data-workbench-gpu-group]")).toHaveLength(1);
  });

  it("reconciles cameras across same-scene frame switches and resets on cross-scene switches", async () => {
    const onDockStateChange = vi.fn<(state: MultimodalCanvasDockState) => void>();
    const onMissingCameraFallback = vi.fn();

    const { rerender } = render(
      <MultimodalCanvasDockview
        cameras={CAMERAS}
        countsByRole={{}}
        canSplit
        contextKey="scene:s1"
        taskId="t1"
        sceneId="s1"
        isFrameLoaded
        onDockStateChange={onDockStateChange}
        onMissingCameraFallback={onMissingCameraFallback}
        renderThreeDPanel={() => <div>3D</div>}
        renderCameraPanel={({ camera }) => <div>{camera.name}</div>}
      />,
    );

    fireEvent.click(screen.getByTestId("multimodal-tab-camera_side"));
    fireEvent.click(screen.getByTestId("multimodal-split-toggle"));
    expect(screen.getByTestId("multimodal-canvas-split-container")).toHaveAttribute(
      "data-canvas-mode",
      "split",
    );

    rerender(
      <MultimodalCanvasDockview
        cameras={[CAMERAS[1]]}
        countsByRole={{}}
        canSplit
        contextKey="scene:s1"
        taskId="t2"
        sceneId="s1"
        isFrameLoaded
        onDockStateChange={onDockStateChange}
        onMissingCameraFallback={onMissingCameraFallback}
        renderThreeDPanel={() => <div>3D</div>}
        renderCameraPanel={({ camera }) => <div>{camera.name}</div>}
      />,
    );

    expect(onMissingCameraFallback).toHaveBeenCalledWith(
      "camera_side",
      "当前帧缺少「camera_side」相机，已切回 3D 点云视角",
    );
    expect(screen.queryByTestId("multimodal-tab-camera_side")).toBeNull();
    expect(screen.getByTestId("multimodal-split-pane-3d")).toHaveAttribute(
      "data-surface-active",
      "true",
    );

    rerender(
      <MultimodalCanvasDockview
        cameras={CAMERAS}
        countsByRole={{}}
        canSplit
        contextKey="scene:s2"
        taskId="t3"
        sceneId="s2"
        isFrameLoaded
        onDockStateChange={onDockStateChange}
        onMissingCameraFallback={onMissingCameraFallback}
        renderThreeDPanel={() => <div>3D</div>}
        renderCameraPanel={({ camera }) => <div>{camera.name}</div>}
      />,
    );

    await waitFor(() => {
      expect(screen.getByTestId("multimodal-canvas-split-container")).toHaveAttribute(
        "data-canvas-mode",
        "3d",
      );
    });
    expect(document.querySelectorAll("[data-workbench-gpu-group]")).toHaveLength(1);
    expect(window.sessionStorage.getItem(CANVAS_DOCK_STORAGE_KEY)).toBeNull();
  });
});
