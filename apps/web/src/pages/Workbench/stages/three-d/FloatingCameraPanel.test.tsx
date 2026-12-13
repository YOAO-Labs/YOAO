import { fireEvent, render, screen } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";

import { FloatingCameraPanel } from "./FloatingCameraPanel";
import {
  ThreeDCameraOverlayLayer,
  computeFloatingCameraPanelWidth,
} from "./ThreeDCameraOverlayLayer";

describe("FloatingCameraPanel", () => {
  it("does not render a broken layout menu button in expanded or collapsed state", () => {
    const { rerender } = render(
      <FloatingCameraPanel
        role="cam_front"
        name="CAM_FRONT"
        imageUrl={null}
        boxes={[]}
        highlightedIds={new Set()}
        onSelectBox={vi.fn()}
        onPositionChange={vi.fn()}
        onCollapsedChange={vi.fn()}
      />,
    );

    expect(screen.queryByRole("button", { name: /布局菜单$/ })).toBeNull();
    expect(document.querySelector('[data-floating-camera-panel="cam_front"]')).not.toBeNull();

    rerender(
      <FloatingCameraPanel
        role="cam_front"
        name="CAM_FRONT"
        imageUrl={null}
        boxes={[]}
        highlightedIds={new Set()}
        collapsed
        onSelectBox={vi.fn()}
        onPositionChange={vi.fn()}
        onCollapsedChange={vi.fn()}
      />,
    );

    expect(screen.queryByRole("button", { name: /布局菜单$/ })).toBeNull();
    expect(document.querySelector('[data-floating-camera-panel="cam_front"]')).not.toBeNull();
  });

  it("clamps dragged camera position inside shrinking viewport bounds when playback dock expands", () => {
    const { rerender } = render(
      <FloatingCameraPanel
        role="cam_front"
        name="CAM_FRONT"
        imageUrl={null}
        boxes={[]}
        highlightedIds={new Set()}
        onSelectBox={vi.fn()}
        position={{ x: 400, y: 620 }}
        dragBounds={{ left: 0, top: 0, right: 1200, bottom: 800, margin: 12 }}
        onPositionChange={vi.fn()}
        onCollapsedChange={vi.fn()}
      />,
    );

    const panel = document.querySelector('[data-floating-camera-panel="cam_front"]') as HTMLElement;
    expect(panel.style.getPropertyValue("--cam-panel-y")).toBe("620px");

    rerender(
      <FloatingCameraPanel
        role="cam_front"
        name="CAM_FRONT"
        imageUrl={null}
        boxes={[]}
        highlightedIds={new Set()}
        onSelectBox={vi.fn()}
        position={{ x: 400, y: 620 }}
        dragBounds={{ left: 0, top: 0, right: 1200, bottom: 380, margin: 12 }}
        onPositionChange={vi.fn()}
        onCollapsedChange={vi.fn()}
      />,
    );

    const clampedY = Number.parseFloat(panel.style.getPropertyValue("--cam-panel-y"));
    expect(clampedY).toBeLessThanOrEqual(380 - 12 - 168);
  });

  it("scales floating camera panel width smoothly when viewport height shrinks", () => {
    expect(computeFloatingCameraPanelWidth(null)).toBe(210);
    expect(computeFloatingCameraPanelWidth(640)).toBe(210);
    expect(computeFloatingCameraPanelWidth(380)).toBeLessThan(210);
    expect(computeFloatingCameraPanelWidth(380)).toBeGreaterThan(128);
    expect(computeFloatingCameraPanelWidth(200)).toBe(128);
  });

  it("renders quick split button on FloatingCameraPanel and hides only excludedRole in ThreeDCameraOverlayLayer", () => {
    const onSplitCamera = vi.fn();
    render(
      <ThreeDCameraOverlayLayer
        showFloatingPanels
        excludedRole="cam_front"
        cameraGroups={[
          [
            "top",
            [
              { role: "cam_front", name: "CAM_FRONT", image_url: null },
              { role: "cam_left", name: "CAM_LEFT", image_url: null },
            ],
          ],
        ]}
        boxes={[]}
        highlightedIds={new Set()}
        onSelectBox={vi.fn()}
        bestCameraRole={null}
        depthOn={false}
        autoCollapseCameras={false}
        qualitySafeFloatBounds={{ left: 0, top: 0, right: 1200, bottom: 800, margin: 12 }}
        cameraPanels={{}}
        onCameraPanelPosition={vi.fn()}
        onCameraPanelCollapsed={vi.fn()}
        onOpenCamera2D={vi.fn()}
        onSplitCamera={onSplitCamera}
        canSplit
      />,
    );

    expect(document.querySelector('[data-floating-camera-panel="cam_front"]')).toBeNull();
    expect(document.querySelector('[data-floating-camera-panel="cam_left"]')).not.toBeNull();

    const splitBtn = screen.getByTestId("camera-split-btn-cam_left");
    expect(splitBtn).toBeEnabled();
    fireEvent.click(splitBtn);
    expect(onSplitCamera).toHaveBeenCalledWith("cam_left");
  });

  it("hides all cameras present in excludedRoles set", () => {
    render(
      <ThreeDCameraOverlayLayer
        showFloatingPanels
        excludedRoles={new Set(["cam_front", "cam_left"])}
        cameraGroups={[
          [
            "top",
            [
              { role: "cam_front", name: "CAM_FRONT", image_url: null },
              { role: "cam_left", name: "CAM_LEFT", image_url: null },
              { role: "cam_back", name: "CAM_BACK", image_url: null },
            ],
          ],
        ]}
        boxes={[]}
        highlightedIds={new Set()}
        onSelectBox={vi.fn()}
        bestCameraRole={null}
        depthOn={false}
        autoCollapseCameras={false}
        qualitySafeFloatBounds={{ left: 0, top: 0, right: 1200, bottom: 800, margin: 12 }}
        cameraPanels={{}}
        onCameraPanelPosition={vi.fn()}
        onCameraPanelCollapsed={vi.fn()}
        onOpenCamera2D={vi.fn()}
      />,
    );

    expect(document.querySelector('[data-floating-camera-panel="cam_front"]')).toBeNull();
    expect(document.querySelector('[data-floating-camera-panel="cam_left"]')).toBeNull();
    expect(document.querySelector('[data-floating-camera-panel="cam_back"]')).not.toBeNull();
  });
});
