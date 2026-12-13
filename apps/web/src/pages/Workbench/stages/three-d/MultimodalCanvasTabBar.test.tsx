import { act, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { PointCloudCameraOut, SensorCalibration } from "@/types";
import { MultimodalCanvasTabBar, computeVisibleCameraTabs } from "./MultimodalCanvasTabBar";

const SAMPLE_CALIBRATION: SensorCalibration = {
  extrinsic: [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1],
  intrinsic: [800, 0, 640, 0, 800, 360, 0, 0, 1],
};

function makeCamera(role: string, name: string, calibrated = true): PointCloudCameraOut {
  return {
    dataset_item_id: `item-${role}`,
    role,
    name,
    image_url: `/api/originals/${role}.jpg`,
    width: 1280,
    height: 720,
    calibration: calibrated ? SAMPLE_CALIBRATION : null,
  };
}

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("MultimodalCanvasTabBar", () => {
  it("renders nothing when task has zero cameras", () => {
    const { container } = render(
      <MultimodalCanvasTabBar
        cameras={[]}
        canvasView={{ mode: "3d" }}
        countsByRole={{}}
        onSelectView={vi.fn()}
      />,
    );
    expect(container.firstChild).toBeNull();
  });

  it("renders pinned 3D tab first, orientation-ordered cameras, counts, and uncalibrated badges", () => {
    const onSelectView = vi.fn();
    const cameras = [
      makeCamera("camera_back", "后视", false),
      makeCamera("camera_front_right", "前右", true),
      makeCamera("camera_front", "前视", true),
      makeCamera("camera_front_left", "前左", true),
    ];

    render(
      <MultimodalCanvasTabBar
        cameras={cameras}
        canvasView={{ mode: "3d" }}
        countsByRole={{ camera_front: 4, camera_back: 1 }}
        onSelectView={onSelectView}
      />,
    );

    const tabs = screen.getAllByRole("tab");
    expect(tabs[0]).toHaveTextContent("3D 点云");
    expect(tabs[0]).toHaveAttribute("aria-selected", "true");
    expect(tabs[1]).toHaveTextContent("前视");
    expect(tabs[2]).toHaveTextContent("前左");
    expect(tabs[3]).toHaveTextContent("前右");
    expect(tabs[4]).toHaveTextContent("后视");

    expect(screen.getByTestId("multimodal-tab-count-camera_front")).toHaveTextContent("4");
    expect(screen.getByTestId("multimodal-tab-count-camera_back")).toHaveTextContent("1");
    expect(screen.getByTestId("multimodal-tab-count-camera_front_left")).toHaveTextContent("0");
    expect(screen.getByTestId("multimodal-tab-uncalibrated-camera_back")).toHaveTextContent(
      "未标定",
    );
    expect(screen.queryByTestId("multimodal-tab-uncalibrated-camera_front")).toBeNull();

    fireEvent.click(screen.getByTestId("multimodal-tab-camera_front"));
    expect(onSelectView).toHaveBeenCalledWith({ mode: "camera-2d", role: "camera_front" });

    fireEvent.click(screen.getByTestId("multimodal-tab-3d"));
    expect(onSelectView).toHaveBeenCalledWith({ mode: "3d" });
  });

  it("collapses overflow cameras into +N 相机 menu and closes on Escape or selection", () => {
    let resizeCallback: ResizeObserverCallback | null = null;
    class MockResizeObserver {
      constructor(cb: ResizeObserverCallback) {
        resizeCallback = cb;
      }
      observe() {}
      disconnect() {}
      unobserve() {}
    }
    vi.stubGlobal("ResizeObserver", MockResizeObserver);

    const onSelectView = vi.fn();
    const cameras = [
      makeCamera("camera_front", "前视相机"),
      makeCamera("camera_front_left", "前左相机"),
      makeCamera("camera_front_right", "前右相机"),
      makeCamera("camera_left", "左侧相机"),
      makeCamera("camera_right", "右侧相机"),
      makeCamera("camera_back", "后视相机", false),
    ];

    render(
      <MultimodalCanvasTabBar
        cameras={cameras}
        canvasView={{ mode: "3d" }}
        countsByRole={{ camera_back: 2 }}
        onSelectView={onSelectView}
      />,
    );

    const bar = screen.getByTestId("multimodal-canvas-tab-bar");
    expect(resizeCallback).not.toBeNull();
    act(() => {
      resizeCallback!(
        [
          {
            target: bar,
            contentRect: { width: 380 } as DOMRectReadOnly,
          } as unknown as ResizeObserverEntry,
        ],
        {} as ResizeObserver,
      );
    });

    const trigger = screen.getByTestId("multimodal-tab-overflow-trigger");
    expect(trigger).toHaveTextContent(/\+\d+ 相机/);

    fireEvent.click(trigger);
    expect(screen.getByTestId("multimodal-tab-overflow-menu")).toBeInTheDocument();

    fireEvent.keyDown(window, { key: "Escape" });
    expect(screen.queryByTestId("multimodal-tab-overflow-menu")).toBeNull();

    fireEvent.click(trigger);
    fireEvent.click(screen.getByTestId("multimodal-overflow-item-camera_back"));
    expect(onSelectView).toHaveBeenCalledWith({ mode: "camera-2d", role: "camera_back" });
    expect(screen.queryByTestId("multimodal-tab-overflow-menu")).toBeNull();
  });

  it("keeps the active camera visible when it would otherwise overflow", () => {
    const cameras = [
      makeCamera("camera_front", "前视"),
      makeCamera("camera_front_left", "前左"),
      makeCamera("camera_front_right", "前右"),
      makeCamera("camera_back", "后视"),
    ];
    const widths = new Map(cameras.map((cam) => [cam.role, 120]));
    const { visible, overflow } = computeVisibleCameraTabs(
      cameras,
      "camera_back",
      420,
      100,
      widths,
      {},
    );
    expect(visible.some((cam) => cam.role === "camera_back")).toBe(true);
    expect(overflow.some((cam) => cam.role === "camera_back")).toBe(false);
    expect(overflow.length).toBeGreaterThan(0);
  });

  it("renders split toggle button, disables when narrow, and swaps cameras in-place during split mode", () => {
    const onSelectView = vi.fn();
    const onToggleSplit = vi.fn();
    const cameras = [
      makeCamera("camera_front", "前视"),
      makeCamera("camera_left", "左视"),
      makeCamera("camera_back", "后视"),
    ];

    const { rerender } = render(
      <MultimodalCanvasTabBar
        cameras={cameras}
        canvasView={{ mode: "3d" }}
        countsByRole={{}}
        onSelectView={onSelectView}
        canSplit={false}
        splitDisabledReason="需要视口宽度 ≥ 1280px 以启用并排分屏"
        onToggleSplit={onToggleSplit}
      />,
    );

    const toggle = screen.getByTestId("multimodal-split-toggle");
    expect(toggle).toBeDisabled();
    expect(toggle).toHaveAttribute("aria-pressed", "false");
    expect(toggle).toHaveAttribute("title", "需要视口宽度 ≥ 1280px 以启用并排分屏");

    rerender(
      <MultimodalCanvasTabBar
        cameras={cameras}
        canvasView={{
          mode: "split",
          role: "camera_front",
          activeSurface: "3d",
          splitRatio: 0.55,
        }}
        countsByRole={{}}
        onSelectView={onSelectView}
        canSplit
        onToggleSplit={onToggleSplit}
      />,
    );

    expect(toggle).toBeEnabled();
    expect(toggle).toHaveAttribute("aria-pressed", "true");
    expect(screen.getByTestId("multimodal-tab-focus-dot-3d")).toBeInTheDocument();
    expect(screen.queryByTestId("multimodal-tab-focus-dot-camera_front")).toBeNull();

    fireEvent.click(screen.getByTestId("multimodal-tab-camera_left"));
    expect(onSelectView).toHaveBeenCalledWith({
      mode: "split",
      role: "camera_left",
      activeSurface: "camera-2d",
      splitRatio: 0.55,
    });

    fireEvent.click(toggle);
    expect(onToggleSplit).toHaveBeenCalledTimes(1);
  });

  it("subtracts trailing split toggle width from visible camera tab budget", () => {
    const cameras = [
      makeCamera("camera_front", "前视"),
      makeCamera("camera_left", "左视"),
      makeCamera("camera_right", "右视"),
    ];
    const widths = new Map(cameras.map((cam) => [cam.role, 120]));
    const withoutTrailing = computeVisibleCameraTabs(cameras, null, 500, 100, widths, {}, 0);
    const withTrailing = computeVisibleCameraTabs(cameras, null, 500, 100, widths, {}, 120);
    expect(withoutTrailing.overflow.length).toBe(0);
    expect(withTrailing.overflow.length).toBeGreaterThan(0);
  });
});
