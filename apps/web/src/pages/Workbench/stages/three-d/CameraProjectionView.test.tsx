import { act, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const { acquireBitmapMock, getBitmapSyncMock } = vi.hoisted(() => ({
  acquireBitmapMock: vi.fn(),
  getBitmapSyncMock: vi.fn(),
}));

vi.mock("./pointCloudAssetCache", () => ({
  CAMERA_PREVIEW_MAX_WIDTH: 640,
  acquireCameraDisplayBitmap: (...args: unknown[]) => acquireBitmapMock(...args),
  getCameraDisplayBitmapSync: (...args: unknown[]) => getBitmapSyncMock(...args),
  acquireReadyCameraImageAddress: vi.fn(),
  getReadyCameraImageAddressSync: vi.fn(() => null),
}));

vi.mock("./useOriginalAssetOwner", () => ({
  useOriginalAssetOwner: () => '["user-1","session-1"]',
}));

vi.mock("@/api/originals", () => ({
  originalOwnerKey: () => '["user-1","session-1"]',
}));

vi.mock("@/pages/Workbench/engine-gpu/unifiedGpuExperiment", () => ({
  useUnifiedWebGpuExperiment: () => true,
}));

import { CameraDockPanel } from "./CameraDockPanel";
import { CameraProjectionView } from "./CameraProjectionView";

function fakeBitmap(width: number, height: number): ImageBitmap {
  return { width, height, close: vi.fn() } as unknown as ImageBitmap;
}

describe("CameraProjectionView zero-flicker retention", () => {
  const originalCreateImageBitmap = globalThis.createImageBitmap;
  const originalGetContext = HTMLCanvasElement.prototype.getContext;
  let drawImageSpy: ReturnType<typeof vi.fn>;

  beforeEach(() => {
    vi.clearAllMocks();
    drawImageSpy = vi.fn();
    globalThis.createImageBitmap = vi.fn() as unknown as typeof createImageBitmap;
    HTMLCanvasElement.prototype.getContext = vi.fn(
      () =>
        ({
          drawImage: drawImageSpy,
          setTransform: vi.fn(),
          clearRect: vi.fn(),
          beginPath: vi.fn(),
          moveTo: vi.fn(),
          lineTo: vi.fn(),
          stroke: vi.fn(),
          fillRect: vi.fn(),
          save: vi.fn(),
          restore: vi.fn(),
        }) as unknown as CanvasRenderingContext2D,
    ) as unknown as typeof HTMLCanvasElement.prototype.getContext;
  });

  afterEach(() => {
    globalThis.createImageBitmap = originalCreateImageBitmap;
    HTMLCanvasElement.prototype.getContext = originalGetContext;
  });

  it("retains previous frame pixels and overlay without blinking across forward steps and loop wrap", async () => {
    const bmp0 = fakeBitmap(640, 360);
    const bmp1 = fakeBitmap(640, 360);
    const release0 = vi.fn();
    const release1 = vi.fn();
    let resolveFrame1!: (value: unknown) => void;
    let resolveWrap0!: (value: unknown) => void;

    getBitmapSyncMock.mockImplementation((url: string) =>
      url === "/cam/frame-0.jpg" ? { bitmap: bmp0, naturalWidth: 1600, naturalHeight: 900 } : null,
    );
    acquireBitmapMock.mockImplementation((url: string) => {
      if (url === "/cam/frame-0.jpg" && !resolveWrap0) {
        return Promise.resolve({
          bitmap: bmp0,
          naturalWidth: 1600,
          naturalHeight: 900,
          cacheReady: true,
          release: release0,
        });
      }
      if (url === "/cam/frame-1.jpg") {
        return new Promise((resolve) => {
          resolveFrame1 = resolve;
        });
      }
      return new Promise((resolve) => {
        resolveWrap0 = resolve;
      });
    });

    const { rerender, container } = render(
      <CameraProjectionView
        role="camera_CAM_FRONT"
        name="CAM_FRONT"
        imageUrl="/cam/frame-0.jpg"
        imageWidth={1600}
        imageHeight={900}
        imageContentId="cid-0"
        imageFrameIndex={10}
        playbackActive
        boxes={[]}
        highlightedIds={new Set()}
        onSelectBox={vi.fn()}
      />,
    );

    const figure = container.querySelector("figure")!;
    const photoCanvas = container.querySelector("[data-camera-photo-canvas]") as HTMLCanvasElement;
    const overlayCanvas = container.querySelectorAll("canvas")[1] as HTMLCanvasElement;

    expect(figure.dataset.cameraReady).toBe("true");
    expect(figure.dataset.cameraFrameIndex).toBe("10");
    expect(photoCanvas.className).not.toContain("opacity-0");
    expect(drawImageSpy).toHaveBeenCalledWith(bmp0, 0, 0, 640, 360);

    rerender(
      <CameraProjectionView
        role="camera_CAM_FRONT"
        name="CAM_FRONT"
        imageUrl="/cam/frame-1.jpg"
        imageWidth={1600}
        imageHeight={900}
        imageContentId="cid-1"
        imageFrameIndex={11}
        playbackActive
        boxes={[]}
        highlightedIds={new Set()}
        onSelectBox={vi.fn()}
      />,
    );

    expect(figure.dataset.cameraReady).toBe("true");
    expect(figure.dataset.cameraFrameIndex).toBe("10");
    expect(figure.dataset.cameraLagging).toBe("true");
    expect(photoCanvas.className).not.toContain("opacity-0");
    expect(overlayCanvas.className).not.toContain("opacity-0");
    expect(release0).not.toHaveBeenCalled();

    await act(async () => {
      resolveFrame1({
        bitmap: bmp1,
        naturalWidth: 1600,
        naturalHeight: 900,
        cacheReady: false,
        release: release1,
      });
    });

    expect(figure.dataset.cameraReady).toBe("true");
    expect(figure.dataset.cameraFrameIndex).toBe("11");
    expect(figure.dataset.cameraLagging).toBe("false");
    expect(drawImageSpy).toHaveBeenLastCalledWith(bmp1, 0, 0, 640, 360);
    expect(release0).toHaveBeenCalledTimes(1);

    getBitmapSyncMock.mockReturnValue(null);
    rerender(
      <CameraProjectionView
        role="camera_CAM_FRONT"
        name="CAM_FRONT"
        imageUrl="/cam/frame-0-wrap.jpg"
        imageWidth={1600}
        imageHeight={900}
        imageContentId="cid-0"
        imageFrameIndex={0}
        playbackActive
        boxes={[]}
        highlightedIds={new Set()}
        onSelectBox={vi.fn()}
      />,
    );

    expect(figure.dataset.cameraReady).toBe("true");
    expect(figure.dataset.cameraFrameIndex).toBe("11");
    expect(photoCanvas.className).not.toContain("opacity-0");
    expect(overlayCanvas.className).not.toContain("opacity-0");
  });

  it("keeps CameraDockPanel mounted when loading flips true during frame transition", () => {
    const bmp = fakeBitmap(640, 360);
    getBitmapSyncMock.mockReturnValue({ bitmap: bmp, naturalWidth: 1600, naturalHeight: 900 });
    acquireBitmapMock.mockResolvedValue({
      bitmap: bmp,
      naturalWidth: 1600,
      naturalHeight: 900,
      cacheReady: true,
      release: vi.fn(),
    });

    const cameras = [
      {
        role: "camera_CAM_FRONT",
        name: "CAM_FRONT",
        image_url: "/cam/0.jpg",
        width: 1600,
        height: 900,
      },
    ];
    const { rerender } = render(
      <CameraDockPanel
        cameras={cameras}
        boxes={[]}
        highlightedIds={new Set()}
        onSelectBox={vi.fn()}
        loading={false}
      />,
    );
    expect(screen.queryByRole("status")).toBeNull();
    expect(document.querySelectorAll("[data-camera-panel-role]")).toHaveLength(1);

    rerender(
      <CameraDockPanel
        cameras={cameras}
        boxes={[]}
        highlightedIds={new Set()}
        onSelectBox={vi.fn()}
        loading={true}
      />,
    );
    expect(screen.queryByText("加载当前帧相机…")).toBeNull();
    expect(document.querySelectorAll("[data-camera-panel-role]")).toHaveLength(1);
  });
});
