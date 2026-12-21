import { act, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { AnnotationResponse, SensorCalibration } from "@/types";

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
          closePath: vi.fn(),
          moveTo: vi.fn(),
          lineTo: vi.fn(),
          arc: vi.fn(),
          stroke: vi.fn(),
          strokeRect: vi.fn(),
          fill: vi.fn(),
          fillRect: vi.fn(),
          setLineDash: vi.fn(),
          translate: vi.fn(),
          rotate: vi.fn(),
          save: vi.fn(),
          restore: vi.fn(),
          measureText: vi.fn(() => ({ width: 20 })),
          fillText: vi.fn(),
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

function makeCamAnnotation(
  id: string,
  annotationType: AnnotationResponse["annotation_type"],
  geometry: AnnotationResponse["geometry"],
  overrides: Partial<AnnotationResponse> = {},
): AnnotationResponse {
  return {
    id,
    task_id: "task-1",
    project_id: "proj-1",
    user_id: "user-1",
    parent_prediction_id: null,
    parent_annotation_id: null,
    annotation_type: annotationType,
    class_name: "car",
    track_id: null,
    scene_track_id: null,
    sensor_role: "camera_CAM_FRONT",
    sensor_visibility: "visible",
    calibration_stale: false,
    geometry,
    attributes: {},
    confidence: null,
    source: "manual",
    is_hidden: false,
    is_locked: false,
    is_active: true,
    lead_time: null,
    ground_truth: false,
    z_order: 0,
    version: 1,
    created_at: "2026-01-01T00:00:00Z",
    updated_at: "2026-01-01T00:00:00Z",
    ...overrides,
  };
}

const TEST_CALIB: SensorCalibration = {
  extrinsic: [
    0, -1, 0, 0, 0, 0, -1, 0, 1, 0, 0, 0, 0, 0, 0, 1,
  ] as unknown as SensorCalibration["extrinsic"],
  intrinsic: [800, 0, 640, 0, 800, 360, 0, 0, 1] as unknown as SensorCalibration["intrinsic"],
};

describe("CameraProjectionView 2D overlay rendering and click routing", () => {
  const originalCreateImageBitmap = globalThis.createImageBitmap;
  const originalGetContext = HTMLCanvasElement.prototype.getContext;
  const originalClientWidth = Object.getOwnPropertyDescriptor(HTMLElement.prototype, "clientWidth");
  const originalClientHeight = Object.getOwnPropertyDescriptor(
    HTMLElement.prototype,
    "clientHeight",
  );
  const originalGetBoundingClientRect = HTMLElement.prototype.getBoundingClientRect;

  let setLineDashSpy: ReturnType<typeof vi.fn>;
  let strokeRectSpy: ReturnType<typeof vi.fn>;
  let strokeSpy: ReturnType<typeof vi.fn>;
  let closePathSpy: ReturnType<typeof vi.fn>;
  let arcSpy: ReturnType<typeof vi.fn>;

  beforeEach(() => {
    vi.clearAllMocks();
    setLineDashSpy = vi.fn();
    strokeRectSpy = vi.fn();
    strokeSpy = vi.fn();
    closePathSpy = vi.fn();
    arcSpy = vi.fn();

    Object.defineProperty(HTMLElement.prototype, "clientWidth", {
      configurable: true,
      get: () => 640,
    });
    Object.defineProperty(HTMLElement.prototype, "clientHeight", {
      configurable: true,
      get: () => 360,
    });
    HTMLElement.prototype.getBoundingClientRect = vi.fn(
      () =>
        ({
          width: 640,
          height: 360,
          top: 0,
          left: 0,
          right: 640,
          bottom: 360,
          x: 0,
          y: 0,
          toJSON: () => ({}),
        }) as DOMRect,
    );

    const bmp = fakeBitmap(640, 360);
    getBitmapSyncMock.mockReturnValue({ bitmap: bmp, naturalWidth: 1280, naturalHeight: 720 });
    acquireBitmapMock.mockResolvedValue({
      bitmap: bmp,
      naturalWidth: 1280,
      naturalHeight: 720,
      cacheReady: true,
      release: vi.fn(),
    });

    globalThis.createImageBitmap = vi.fn() as unknown as typeof createImageBitmap;
    HTMLCanvasElement.prototype.getContext = vi.fn(
      () =>
        ({
          drawImage: vi.fn(),
          setTransform: vi.fn(),
          clearRect: vi.fn(),
          beginPath: vi.fn(),
          closePath: closePathSpy,
          moveTo: vi.fn(),
          lineTo: vi.fn(),
          arc: arcSpy,
          stroke: strokeSpy,
          strokeRect: strokeRectSpy,
          fill: vi.fn(),
          fillRect: vi.fn(),
          setLineDash: setLineDashSpy,
          translate: vi.fn(),
          rotate: vi.fn(),
          save: vi.fn(),
          restore: vi.fn(),
          measureText: vi.fn(() => ({ width: 20 })),
          fillText: vi.fn(),
        }) as unknown as CanvasRenderingContext2D,
    ) as unknown as typeof HTMLCanvasElement.prototype.getContext;
  });

  afterEach(() => {
    globalThis.createImageBitmap = originalCreateImageBitmap;
    HTMLCanvasElement.prototype.getContext = originalGetContext;
    if (originalClientWidth) {
      Object.defineProperty(HTMLElement.prototype, "clientWidth", originalClientWidth);
    }
    if (originalClientHeight) {
      Object.defineProperty(HTMLElement.prototype, "clientHeight", originalClientHeight);
    }
    HTMLElement.prototype.getBoundingClientRect = originalGetBoundingClientRect;
  });

  it("draws dashed 3D projections and solid 2D strokes for all 6 geometries and jumps on 2D hit", () => {
    const onSelectBox = vi.fn();
    const onOpenCamera2D = vi.fn();
    const cameraAnnotations: AnnotationResponse[] = [
      makeCamAnnotation("cam-bbox", "bbox", { type: "bbox", x: 0.05, y: 0.05, w: 0.2, h: 0.2 }),
      makeCamAnnotation("cam-rot", "rotated_bbox", {
        type: "rotated_bbox",
        cx: 0.35,
        cy: 0.2,
        w: 0.1,
        h: 0.08,
        angle: 30,
      }),
      makeCamAnnotation("cam-poly", "polygon", {
        type: "polygon",
        points: [
          [0.5, 0.1],
          [0.6, 0.1],
          [0.55, 0.25],
        ],
      }),
      makeCamAnnotation("cam-mpoly", "multi_polygon", {
        type: "multi_polygon",
        polygons: [
          {
            type: "polygon",
            points: [
              [0.7, 0.1],
              [0.8, 0.1],
              [0.75, 0.2],
            ],
          },
        ],
      }),
      makeCamAnnotation("cam-line", "polyline", {
        type: "polyline",
        points: [
          [0.1, 0.8],
          [0.3, 0.85],
        ],
      }),
      makeCamAnnotation("cam-kp", "keypoint", {
        type: "keypoint",
        points: [
          { x: 0.85, y: 0.75, v: 2 },
          { x: 0.9, y: 0.8, v: 2 },
        ],
      }),
      makeCamAnnotation(
        "cam-hidden",
        "bbox",
        { type: "bbox", x: 0.01, y: 0.01, w: 0.05, h: 0.05 },
        { is_hidden: true },
      ),
    ];

    const { container } = render(
      <CameraProjectionView
        role="camera_CAM_FRONT"
        name="CAM_FRONT"
        imageUrl="/cam/0.jpg"
        imageWidth={1280}
        imageHeight={720}
        calibration={TEST_CALIB}
        boxes={[
          {
            id: "box-3d-1",
            center: [10, 0, 0],
            size: [4, 2, 2],
            rotation: [0, 0, 0],
            color: "#00ff00",
            selected: false,
          },
        ]}
        highlightedIds={new Set()}
        onSelectBox={onSelectBox}
        cameraAnnotations={cameraAnnotations}
        selectedCameraAnnotationId="cam-bbox"
        onOpenCamera2D={onOpenCamera2D}
      />,
    );

    const dashCalls = setLineDashSpy.mock.calls.map((args) => args[0]);
    expect(dashCalls).toContainEqual([4, 3]);
    expect(dashCalls).toContainEqual([]);
    expect(strokeRectSpy.mock.calls.length).toBeGreaterThanOrEqual(1);
    expect(closePathSpy.mock.calls.length).toBeGreaterThanOrEqual(3);
    expect(arcSpy.mock.calls.length).toBeGreaterThanOrEqual(2);
    expect(strokeSpy.mock.calls.length).toBeGreaterThanOrEqual(5);

    const overlayCanvas = container.querySelectorAll("canvas")[1] as HTMLCanvasElement;
    fireEvent.click(overlayCanvas, { clientX: 96, clientY: 54 });
    expect(onOpenCamera2D).toHaveBeenCalledWith("camera_CAM_FRONT", "cam-bbox");
    expect(onSelectBox).not.toHaveBeenCalled();

    fireEvent.click(overlayCanvas, { clientX: 224, clientY: 72 });
    expect(onOpenCamera2D).toHaveBeenLastCalledWith("camera_CAM_FRONT", "cam-rot");

    fireEvent.click(overlayCanvas, { clientX: 320, clientY: 180 });
    expect(onSelectBox).toHaveBeenCalledWith("box-3d-1", { shift: false });
  });

  it("still renders solid 2D overlays on uncalibrated cameras without 3D projections", () => {
    const onOpenCamera2D = vi.fn();
    const { container } = render(
      <CameraProjectionView
        role="camera_CAM_UNCALIB"
        name="CAM_UNCALIB"
        imageUrl="/cam/uncalib.jpg"
        imageWidth={1280}
        imageHeight={720}
        calibration={null}
        boxes={[
          {
            id: "box-3d-1",
            center: [10, 0, 0],
            size: [4, 2, 2],
            rotation: [0, 0, 0],
            color: "#00ff00",
            selected: false,
          },
        ]}
        highlightedIds={new Set()}
        onSelectBox={vi.fn()}
        cameraAnnotations={[
          makeCamAnnotation(
            "cam-uncalib-bbox",
            "bbox",
            { type: "bbox", x: 0.2, y: 0.2, w: 0.3, h: 0.3 },
            { sensor_role: "camera_CAM_UNCALIB" },
          ),
        ]}
        onOpenCamera2D={onOpenCamera2D}
      />,
    );

    const dashCalls = setLineDashSpy.mock.calls.map((args) => args[0]);
    expect(dashCalls).not.toContainEqual([4, 3]);
    expect(dashCalls).toContainEqual([]);
    expect(strokeRectSpy).toHaveBeenCalled();

    const overlayCanvas = container.querySelectorAll("canvas")[1] as HTMLCanvasElement;
    fireEvent.click(overlayCanvas, { clientX: 200, clientY: 120 });
    expect(onOpenCamera2D).toHaveBeenCalledWith("camera_CAM_UNCALIB", "cam-uncalib-bbox");
  });

  it("routes 6 surround thumbnails through ONE shared GPU offscreen target without calling CPU getPointPositions", async () => {
    const projectorMod =
      await import("@/pages/Workbench/engine-gpu/sharedCameraThumbnailProjector");
    const { CameraProjectionGpuProvider } = await import("./CameraProjectionView");
    const { createLiveDraftPsrStore } = await import("./liveDraftPsrStore");

    const projector = projectorMod.getSharedCameraThumbnailProjector();
    const enqueueSpy = vi.spyOn(projector, "enqueue").mockImplementation((_id, req) => {
      const ctx = req.targetCanvas.getContext("2d");
      if (ctx) req.onAfterBlit?.(ctx, req.cssWidth, req.cssHeight);
    });
    const ensureSpy = vi.spyOn(projector, "ensureReady").mockResolvedValue(true);
    const isReadySpy = vi.spyOn(projector, "isReady").mockReturnValue(true);

    const getPointPositions = vi.fn(() => new Float32Array([0, 0, 10]));
    const liveDraftPsrStore = createLiveDraftPsrStore();
    const sharedPointSnapshot = {
      resourceId: Symbol("shared-thumb-points"),
      sessionGeneration: 1,
      generation: 1,
      sceneGeneration: 1,
      pointVersion: 1,
      sourceKind: "octree" as const,
      sourceKey: "octree:1",
      sourceIdentity: "fp",
      activeNodeIds: ["r"],
      pointIndexStride: 1,
      buffer: {} as GPUBuffer,
      colorBuffer: null,
      hasDirectColors: false,
      device: {} as GPUDevice,
      pointCount: 300_000,
      capacityPoints: 300_000,
      byteLength: 300_000 * 16,
      colorByteLength: 0,
      uploadCount: 1,
      gpuDirectWriteCount: 1,
    };

    const calibration: SensorCalibration = {
      extrinsic: [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1],
      intrinsic: [640, 0, 640, 0, 640, 360, 0, 0, 1],
    };
    const cameras = Array.from({ length: 6 }, (_, idx) => ({
      role: `camera_${idx}`,
      name: `CAM_${idx}`,
      image_url: `/cam/surround-${idx}.jpg`,
      width: 1280,
      height: 720,
      calibration,
    }));

    const bmp = fakeBitmap(640, 360);
    getBitmapSyncMock.mockReturnValue({ bitmap: bmp, naturalWidth: 1280, naturalHeight: 720 });
    acquireBitmapMock.mockResolvedValue({
      bitmap: bmp,
      naturalWidth: 1280,
      naturalHeight: 720,
      cacheReady: true,
      release: vi.fn(),
    });

    const onSelectBox = vi.fn();
    const { container, unmount } = render(
      <CameraProjectionGpuProvider value={{ sharedPointSnapshot, liveDraftPsrStore }}>
        <CameraDockPanel
          cameras={cameras}
          boxes={[
            {
              id: "box-3d-shared",
              center: [0, 0, 10],
              size: [2, 2, 2],
              rotation: [0, 0, 0],
              color: "#38bdf8",
              selected: true,
            },
          ]}
          highlightedIds={new Set(["box-3d-shared"])}
          onSelectBox={onSelectBox}
          getPointPositions={getPointPositions}
          pointDensity={100}
        />
      </CameraProjectionGpuProvider>,
    );

    const figures = container.querySelectorAll("figure");
    expect(figures).toHaveLength(6);
    for (const fig of figures) {
      expect(fig.getAttribute("data-gpu-thumbnail-projection")).toBe("webgpu");
    }
    expect(container.querySelectorAll("[data-testid='workbench-media-gpu-underlay']")).toHaveLength(
      0,
    );
    expect(new Set(enqueueSpy.mock.calls.map(([id]) => id)).size).toBe(6);
    expect(getPointPositions).not.toHaveBeenCalled();

    enqueueSpy.mockClear();
    act(() => {
      liveDraftPsrStore.set({
        id: "box-3d-shared",
        psr: { center: [1, 0, 10], size: [2, 2, 2], rotation: [0, 0, 0] },
      });
    });
    expect(enqueueSpy).toHaveBeenCalledTimes(6);
    expect(new Set(enqueueSpy.mock.calls.map(([id]) => id)).size).toBe(6);
    expect(getPointPositions).not.toHaveBeenCalled();

    unmount();
    ensureSpy.mockRestore();
    isReadySpy.mockRestore();
    enqueueSpy.mockRestore();
    projectorMod.resetSharedCameraThumbnailProjectorForTest();
  });

  it("hits projected 3D boxes and 2D camera annotations on pointerdown -> pointerup -> click under deferred WebGPU rAF blits", async () => {
    const projectorMod =
      await import("@/pages/Workbench/engine-gpu/sharedCameraThumbnailProjector");
    const { CameraProjectionGpuProvider } = await import("./CameraProjectionView");
    const { createLiveDraftPsrStore } = await import("./liveDraftPsrStore");

    const projector = projectorMod.getSharedCameraThumbnailProjector();
    const deferredBlits: Array<() => void> = [];
    const enqueueSpy = vi.spyOn(projector, "enqueue").mockImplementation((_id, req) => {
      deferredBlits.push(() => {
        const ctx = req.targetCanvas.getContext("2d");
        if (ctx) req.onAfterBlit?.(ctx, req.cssWidth, req.cssHeight);
      });
    });
    const ensureSpy = vi.spyOn(projector, "ensureReady").mockResolvedValue(true);
    const isReadySpy = vi.spyOn(projector, "isReady").mockReturnValue(true);

    const liveDraftPsrStore = createLiveDraftPsrStore();
    const onSelectBox = vi.fn();
    const onOpenCamera2D = vi.fn();
    const cameraAnnotations: AnnotationResponse[] = [
      makeCamAnnotation("cam-2d-gpu-hit", "bbox", {
        type: "bbox",
        x: 0.05,
        y: 0.05,
        w: 0.2,
        h: 0.2,
      }),
    ];

    const { container, unmount } = render(
      <CameraProjectionGpuProvider value={{ sharedPointSnapshot: null, liveDraftPsrStore }}>
        <CameraProjectionView
          role="camera_CAM_FRONT"
          name="CAM_FRONT"
          imageUrl="/cam/0.jpg"
          imageWidth={1280}
          imageHeight={720}
          calibration={TEST_CALIB}
          boxes={[
            {
              id: "box-3d-gpu-hit",
              center: [10, 0, 0],
              size: [4, 2, 2],
              rotation: [0, 0, 0],
              color: "#00ff00",
              selected: false,
            },
          ]}
          highlightedIds={new Set()}
          onSelectBox={onSelectBox}
          cameraAnnotations={cameraAnnotations}
          onOpenCamera2D={onOpenCamera2D}
        />
      </CameraProjectionGpuProvider>,
    );

    const figure = container.querySelector("figure")!;
    expect(figure.getAttribute("data-gpu-thumbnail-projection")).toBe("webgpu");
    const overlayCanvas = container.querySelectorAll("canvas")[1] as HTMLCanvasElement;
    expect(deferredBlits.length).toBeGreaterThanOrEqual(1);

    fireEvent.pointerDown(overlayCanvas, { button: 0, pointerId: 1, clientX: 320, clientY: 180 });
    fireEvent.pointerUp(overlayCanvas, { button: 0, pointerId: 1, clientX: 320, clientY: 180 });
    fireEvent.click(overlayCanvas, { clientX: 320, clientY: 180 });
    expect(onSelectBox).toHaveBeenCalledWith("box-3d-gpu-hit", { shift: false });

    while (deferredBlits.length > 0) {
      deferredBlits.shift()?.();
    }
    const enqueuesBeforeClick = enqueueSpy.mock.calls.length;

    onSelectBox.mockClear();
    fireEvent.pointerDown(overlayCanvas, { button: 0, pointerId: 2, clientX: 320, clientY: 180 });
    fireEvent.pointerUp(overlayCanvas, { button: 0, pointerId: 2, clientX: 320, clientY: 180 });
    fireEvent.click(overlayCanvas, { clientX: 320, clientY: 180 });
    expect(enqueueSpy.mock.calls.length).toBe(enqueuesBeforeClick);
    expect(onSelectBox).toHaveBeenCalledWith("box-3d-gpu-hit", { shift: false });

    fireEvent.pointerDown(overlayCanvas, { button: 0, pointerId: 3, clientX: 96, clientY: 54 });
    fireEvent.pointerUp(overlayCanvas, { button: 0, pointerId: 3, clientX: 96, clientY: 54 });
    fireEvent.click(overlayCanvas, { clientX: 96, clientY: 54 });
    expect(enqueueSpy.mock.calls.length).toBe(enqueuesBeforeClick);
    expect(onOpenCamera2D).toHaveBeenCalledWith("camera_CAM_FRONT", "cam-2d-gpu-hit");

    unmount();
    ensureSpy.mockRestore();
    isReadySpy.mockRestore();
    enqueueSpy.mockRestore();
    projectorMod.resetSharedCameraThumbnailProjectorForTest();
  });
});
