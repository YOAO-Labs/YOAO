import { useEffect } from "react";
import { fireEvent, render, screen } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import {
  SPLIT_RATIO_DEFAULT,
  SPLIT_RATIO_MAX,
  SPLIT_RATIO_MIN,
  type MultimodalCanvasView,
} from "../../state/useWorkbenchState";
import { MultimodalCanvasSplitContainer } from "./MultimodalCanvasSplitContainer";

describe("MultimodalCanvasSplitContainer", () => {
  it("drags divider within [0.28, 0.72], supports keyboard resizing, and resets on double click", () => {
    const onSplitRatioChange = vi.fn();
    const onFocusSurface = vi.fn();

    render(
      <MultimodalCanvasSplitContainer
        canvasView={{
          mode: "split",
          role: "camera_front",
          activeSurface: "3d",
          splitRatio: 0.48,
        }}
        onSplitRatioChange={onSplitRatioChange}
        onFocusSurface={onFocusSurface}
        threeDPane={<div data-testid="pane-3d-inner">3D</div>}
        camera2DPane={<div data-testid="pane-2d-inner">2D</div>}
      />,
    );

    const container = screen.getByTestId("multimodal-canvas-split-container");
    vi.spyOn(container, "getBoundingClientRect").mockReturnValue({
      left: 100,
      top: 0,
      right: 1100,
      bottom: 600,
      width: 1000,
      height: 600,
      x: 100,
      y: 0,
      toJSON: () => ({}),
    });

    const divider = screen.getByTestId("multimodal-split-divider");
    expect(divider).toHaveAttribute("role", "separator");
    expect(divider).toHaveAttribute("aria-orientation", "vertical");
    expect(divider).toHaveAttribute("aria-valuenow", "48");

    fireEvent(
      divider,
      new MouseEvent("pointerdown", { bubbles: true, cancelable: true, button: 0, clientX: 580 }),
    );
    fireEvent(
      window,
      new MouseEvent("pointermove", { bubbles: true, cancelable: true, clientX: 700 }),
    );
    expect(onSplitRatioChange).toHaveBeenLastCalledWith(0.6);

    fireEvent(
      window,
      new MouseEvent("pointermove", { bubbles: true, cancelable: true, clientX: 120 }),
    );
    expect(onSplitRatioChange).toHaveBeenLastCalledWith(SPLIT_RATIO_MIN);

    fireEvent(
      window,
      new MouseEvent("pointermove", { bubbles: true, cancelable: true, clientX: 1050 }),
    );
    expect(onSplitRatioChange).toHaveBeenLastCalledWith(SPLIT_RATIO_MAX);
    fireEvent(
      window,
      new MouseEvent("pointerup", { bubbles: true, cancelable: true, clientX: 1050 }),
    );

    fireEvent.keyDown(divider, { key: "ArrowRight" });
    expect(onSplitRatioChange).toHaveBeenLastCalledWith(0.52);

    fireEvent.keyDown(divider, { key: "ArrowLeft" });
    expect(onSplitRatioChange).toHaveBeenLastCalledWith(0.44);

    fireEvent.keyDown(divider, { key: "Home" });
    expect(onSplitRatioChange).toHaveBeenLastCalledWith(SPLIT_RATIO_MIN);

    fireEvent.keyDown(divider, { key: "End" });
    expect(onSplitRatioChange).toHaveBeenLastCalledWith(SPLIT_RATIO_MAX);

    fireEvent.doubleClick(divider);
    expect(onSplitRatioChange).toHaveBeenLastCalledWith(SPLIT_RATIO_DEFAULT);
  });

  it("routes activeSurface focus when clicking left 3D or right 2D pane", () => {
    const onFocusSurface = vi.fn();
    const { rerender } = render(
      <MultimodalCanvasSplitContainer
        canvasView={{
          mode: "split",
          role: "camera_front",
          activeSurface: "3d",
          splitRatio: 0.48,
        }}
        onSplitRatioChange={vi.fn()}
        onFocusSurface={onFocusSurface}
        threeDPane={<div data-testid="pane-3d-inner">3D</div>}
        camera2DPane={<div data-testid="pane-2d-inner">2D</div>}
      />,
    );

    expect(screen.getByTestId("multimodal-split-pane-3d")).toHaveAttribute(
      "data-surface-active",
      "true",
    );
    expect(screen.getByTestId("multimodal-split-pane-2d")).toHaveAttribute(
      "data-surface-active",
      "false",
    );

    fireEvent.pointerDown(screen.getByTestId("pane-2d-inner"));
    expect(onFocusSurface).toHaveBeenCalledWith("camera-2d");

    rerender(
      <MultimodalCanvasSplitContainer
        canvasView={{
          mode: "split",
          role: "camera_front",
          activeSurface: "camera-2d",
          splitRatio: 0.48,
        }}
        onSplitRatioChange={vi.fn()}
        onFocusSurface={onFocusSurface}
        threeDPane={<div data-testid="pane-3d-inner">3D</div>}
        camera2DPane={<div data-testid="pane-2d-inner">2D</div>}
      />,
    );

    expect(screen.getByTestId("multimodal-split-pane-3d")).toHaveAttribute(
      "data-surface-active",
      "false",
    );
    expect(screen.getByTestId("multimodal-split-pane-2d")).toHaveAttribute(
      "data-surface-active",
      "true",
    );

    fireEvent.pointerDown(screen.getByTestId("pane-3d-inner"));
    expect(onFocusSurface).toHaveBeenCalledWith("3d");
  });

  it("keeps 3D and 2D panes mounted without remounting across 3d, split, and camera-2d transitions", () => {
    const onMount3D = vi.fn();
    const onUnmount3D = vi.fn();
    const onMount2D = vi.fn();
    const onUnmount2D = vi.fn();

    function Tracked3D() {
      useEffect(() => {
        onMount3D();
        return onUnmount3D;
      }, []);
      return <div>3D</div>;
    }

    function Tracked2D() {
      useEffect(() => {
        onMount2D();
        return onUnmount2D;
      }, []);
      return <div>2D</div>;
    }

    const views: MultimodalCanvasView[] = [
      { mode: "3d" },
      { mode: "split", role: "camera_front", activeSurface: "3d", splitRatio: 0.48 },
      { mode: "camera-2d", role: "camera_front" },
      { mode: "split", role: "camera_front", activeSurface: "camera-2d", splitRatio: 0.6 },
      { mode: "3d" },
    ];

    const { rerender } = render(
      <MultimodalCanvasSplitContainer
        canvasView={views[0]}
        onSplitRatioChange={vi.fn()}
        onFocusSurface={vi.fn()}
        threeDPane={<Tracked3D />}
        camera2DPane={<Tracked2D />}
      />,
    );

    for (const nextView of views.slice(1)) {
      rerender(
        <MultimodalCanvasSplitContainer
          canvasView={nextView}
          onSplitRatioChange={vi.fn()}
          onFocusSurface={vi.fn()}
          threeDPane={<Tracked3D />}
          camera2DPane={<Tracked2D />}
        />,
      );
    }

    expect(onMount3D).toHaveBeenCalledTimes(1);
    expect(onUnmount3D).not.toHaveBeenCalled();
    expect(onMount2D).toHaveBeenCalledTimes(1);
    expect(onUnmount2D).not.toHaveBeenCalled();
  });
});
