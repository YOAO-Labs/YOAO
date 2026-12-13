import { render, screen } from "@testing-library/react";
import * as THREE from "three";
import { describe, expect, it, vi } from "vitest";

import { PointCloudTriViewPass } from "./PointCloudTriViewPass";
import { TriViewPanel } from "./TriViewPanel";
import type { PointCloudScene } from "./PointCloudScene";
import type { PointCloudRenderer } from "./rendering/pointCloudRenderer";

describe("TriViewPanel layer coverage", () => {
  it("三行连续填满面板，不给共享主画布留下透明 padding 或 gap", () => {
    render(
      <TriViewPanel
        scene={null}
        selected={null}
        editable={false}
        layoutKey="test"
        zoomByView={{ top: 1, side: 1, front: 1 }}
        onZoomChange={vi.fn()}
        onEditPsr={vi.fn()}
      />,
    );

    const panel = screen.getByTestId("tri-view-renderer-panel");
    expect(panel.className).toContain("gap-0");
    expect(panel.className).toContain("p-0");
    expect(panel.className).not.toContain("gap-1.5");
    expect(panel.className).not.toContain("p-1.5");
  });

  it("未选中 3D 框但已有点云概览范围时，不遮罩三视图并同步概览框给渲染器", () => {
    const overviewBox = {
      center: [0, 0, 1] as const,
      size: [30, 24, 5] as const,
      rotation: [0, 0, 0] as const,
    };
    const mockScene = {
      setTriViewLayout: vi.fn(),
      setTriViewActive: vi.fn(),
      setTriViewZoomByView: vi.fn(),
      setTriViewVicinityMargin: vi.fn(),
      setTriViewOverviewBox: vi.fn(),
      getTriViewOverviewBox: vi.fn(() => overviewBox),
      setTriViewBox: vi.fn(),
      setTriViewCameraRef: vi.fn(),
    } as unknown as PointCloudScene;

    render(
      <TriViewPanel
        scene={mockScene}
        selected={null}
        overviewBox={overviewBox}
        editable={false}
        layoutKey="overview"
        zoomByView={{ top: 1, side: 1, front: 1 }}
        onZoomChange={vi.fn()}
        onEditPsr={vi.fn()}
      />,
    );

    expect(screen.queryByText(/等待点云加载/)).toBeNull();
    expect(screen.getByText(/俯视 Top · 概览 · 100%/)).toBeTruthy();
    expect(screen.getByLabelText(/俯视概览视图/)).toHaveAttribute("tabindex", "0");
    expect(mockScene.setTriViewOverviewBox).toHaveBeenCalledWith(overviewBox);
    expect(mockScene.setTriViewBox).toHaveBeenCalledWith(null);
  });

  it("PointCloudTriViewPass 在无选中框但有概览范围时渲染三视图且不启用框体裁剪面", () => {
    const setClippingPlanes = vi.fn();
    const setPointSize = vi.fn();
    const createLayer = vi.fn(() => ({
      object: new THREE.Object3D(),
      setClippingPlanes,
      setPointSize,
      setPointCount: vi.fn(),
      setCameraColorization: vi.fn(),
      setColorAdjust: vi.fn(),
      dispose: vi.fn(),
    }));
    const pass = new PointCloudTriViewPass(
      "webgl2-fallback",
      2,
      createLayer as unknown as ConstructorParameters<typeof PointCloudTriViewPass>[2],
    );
    const geometry = new THREE.BufferGeometry().setAttribute(
      "position",
      new THREE.BufferAttribute(new Float32Array([0, 0, 0, 5, 5, 1]), 3),
    );
    pass.setGeometry(geometry);
    pass.setActive(true);
    pass.setLayout({
      panel: { left: 0, top: 0, width: 300, height: 600 },
      views: [
        { view: "top", left: 0, top: 0, width: 300, height: 200 },
        { view: "side", left: 0, top: 200, width: 300, height: 200 },
        { view: "front", left: 0, top: 400, width: 300, height: 200 },
      ],
    });
    const renderer = {
      setScissorTest: vi.fn(),
      setScissor: vi.fn(),
      clear: vi.fn(),
      setViewport: vi.fn(),
      render: vi.fn(),
    } as unknown as PointCloudRenderer;
    const canvasRect = { left: 0, top: 0, width: 1200, height: 800 };

    expect(pass.render(renderer, canvasRect, true)).toBe(0);

    pass.setOverviewBox({ center: [0, 0, 0], size: [40, 40, 6], rotation: [0, 0, 0] });
    expect(pass.render(renderer, canvasRect, true)).toBe(3);
    expect(setClippingPlanes).toHaveBeenLastCalledWith([]);
    expect(setPointSize).toHaveBeenCalledWith(expect.any(Number));
    expect(setPointSize.mock.calls[0][0]).toBeGreaterThanOrEqual(1.25);

    pass.setBox({ center: [1, 2, 0], size: [4, 2, 1.5], rotation: [0, 0, 0] });
    const lastClipCall = setClippingPlanes.mock.calls[setClippingPlanes.mock.calls.length - 1];
    expect(lastClipCall?.[0]).toHaveLength(6);
    expect(pass.render(renderer, canvasRect, true)).toBe(3);

    pass.dispose();
    geometry.dispose();
  });
});
