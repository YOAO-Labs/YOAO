import type { ReactNode } from "react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { PointCloudCameraOut, SensorCalibration } from "@/types";
import type { SharedPointPositionSnapshot } from "../../engine-gpu/sharedPointPositionBuffer";
import { createLiveDraftPsrStore } from "./liveDraftPsrStore";
import type { SceneBox } from "./PointCloudScene";

const konvaLayerMountSpy = vi.fn();
const konvaLayerUnmountSpy = vi.fn();
let lastKonvaPointPositions: Float32Array | null | undefined = undefined;
let lastKonvaShowBoxes: boolean | undefined = undefined;
let mockBackendTrigger: ((status: "initializing" | "active" | "fallback") => void) | null = null;
let mockOnSelectUnderlay: ((x: number, y: number) => boolean) | null = null;
let mockCamera3dInput: unknown = null;

vi.mock("@/hooks/useTasks", () => ({
  useCreateAnnotation: () => ({ mutateAsync: vi.fn() }),
  useUpdateAnnotation: () => ({ mutate: vi.fn() }),
  useDeleteAnnotation: () => ({ mutate: vi.fn() }),
}));

vi.mock("./pointCloudAssetCache", () => ({
  getReadyCameraImageAddressSync: (source: string) =>
    source === "/next.jpg" ? null : { url: `blob:${source}`, width: 1280, height: 720 },
  acquireReadyCameraImageAddress: (source: string) =>
    Promise.resolve({ url: `blob:${source}`, width: 1280, height: 720, release: vi.fn() }),
}));

vi.mock("react-konva", () => ({
  Layer: ({ children }: { children?: React.ReactNode }) => <div>{children}</div>,
  Rect: () => null,
}));

vi.mock("./Camera3DProjectionKonvaLayer", async () => {
  const React = await import("react");
  return {
    Camera3DProjectionKonvaLayer: function MockKonvaProjectionLayer({
      pickRef,
      pointPositions,
      showBoxes,
    }: {
      pickRef?: React.Ref<(x: number, y: number) => string | null>;
      pointPositions?: Float32Array | null;
      showBoxes?: boolean;
    }) {
      lastKonvaPointPositions = pointPositions;
      lastKonvaShowBoxes = showBoxes;
      React.useEffect(() => {
        konvaLayerMountSpy();
        return () => konvaLayerUnmountSpy();
      }, []);
      React.useImperativeHandle(pickRef, () => () => "konva-fallback-box", []);
      return <div data-testid="konva-3d-projection-layer" />;
    },
  };
});

vi.mock("../../stage/ImageStage", async () => {
  const React = await import("react");
  return {
    ImageStage: ({
      fileUrl,
      mediaKey = fileUrl,
      onImageLoadedIdentityChange,
      underlayLayers,
      onSelectUnderlay,
      camera3dProjectionInput,
      onCamera3DProjectionBackendChange,
      onStageGeometry,
    }: {
      fileUrl: string | null;
      mediaKey?: string | null;
      onImageLoadedIdentityChange?: (identity: string | null) => void;
      underlayLayers?: ReactNode;
      onSelectUnderlay?: (x: number, y: number) => boolean;
      camera3dProjectionInput?: unknown;
      onCamera3DProjectionBackendChange?: (status: "initializing" | "active" | "fallback") => void;
      onStageGeometry?: (g: {
        imgW: number;
        imgH: number;
        vpSize: { w: number; h: number };
      }) => void;
    }) => {
      mockBackendTrigger = onCamera3DProjectionBackendChange ?? null;
      mockOnSelectUnderlay = onSelectUnderlay ?? null;
      mockCamera3dInput = camera3dProjectionInput ?? null;
      React.useEffect(() => {
        onStageGeometry?.({ imgW: 1280, imgH: 720, vpSize: { w: 1280, h: 720 } });
      }, [onStageGeometry]);
      React.useEffect(() => {
        onImageLoadedIdentityChange?.(fileUrl ? mediaKey : null);
      }, [fileUrl, mediaKey, onImageLoadedIdentityChange]);
      return (
        <div data-testid="mock-image-stage" data-media-key={mediaKey} data-url={fileUrl}>
          {underlayLayers}
        </div>
      );
    },
  };
});

import { Camera2DStage } from "./Camera2DStage";

const PINHOLE_CALIBRATION: SensorCalibration = {
  extrinsic: [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1],
  intrinsic: [1000, 0, 640, 0, 1000, 360, 0, 0, 1],
};

const CALIBRATED_CAMERA: PointCloudCameraOut = {
  dataset_item_id: "item-cam-front",
  role: "camera_front",
  name: "前视",
  image_url: "/api/v1/originals/camera-front.jpg",
  width: 1280,
  height: 720,
  calibration: PINHOLE_CALIBRATION,
};

const SCENE_BOX: SceneBox = {
  id: "box-3d-car",
  label: "Car",
  color: "#38bdf8",
  selected: true,
  center: [0, 0, 10],
  size: [2, 2, 2],
  rotation: [0, 0, 0],
};

describe("Camera2DStage WebGPU projection detachment and fallback", () => {
  const originalGetContext = HTMLCanvasElement.prototype.getContext;

  beforeEach(() => {
    konvaLayerMountSpy.mockClear();
    konvaLayerUnmountSpy.mockClear();
    lastKonvaPointPositions = undefined;
    mockBackendTrigger = null;
    mockOnSelectUnderlay = null;
    mockCamera3dInput = null;
    HTMLCanvasElement.prototype.getContext = vi.fn(
      () =>
        ({
          setTransform: vi.fn(),
          clearRect: vi.fn(),
          fillRect: vi.fn(),
          fillText: vi.fn(),
          measureText: vi.fn(() => ({ width: 24 })),
          fillStyle: "",
          font: "",
          globalAlpha: 1,
        }) as unknown as CanvasRenderingContext2D,
    ) as unknown as typeof HTMLCanvasElement.prototype.getContext;
  });

  afterEach(() => {
    HTMLCanvasElement.prototype.getContext = originalGetContext;
  });

  it("detaches Camera3DProjectionKonvaLayer on active WebGPU without CPU point materialization and restores fallback on loss", async () => {
    const getPointPositions = vi.fn(() => new Float32Array([0, 0, 10]));
    const onSelect3DBox = vi.fn();
    const liveDraftPsrStore = createLiveDraftPsrStore();
    const sharedPointSnapshot = {
      resourceId: Symbol("shared"),
      sessionGeneration: 1,
      generation: 1,
      sceneGeneration: 1,
      pointVersion: 1,
      sourceKind: "octree",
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
    } satisfies SharedPointPositionSnapshot;

    const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    render(
      <QueryClientProvider client={queryClient}>
        <Camera2DStage
          active
          keyboardEnabled
          taskId="task-1"
          projectId="proj-1"
          camera={CALIBRATED_CAMERA}
          tool="select"
          activeClass="car"
          onSetActiveClass={vi.fn()}
          cameraAnnotations={[]}
          sceneBoxes={[SCENE_BOX]}
          liveDraftPsrStore={liveDraftPsrStore}
          highlighted3DBoxIds={new Set([SCENE_BOX.id])}
          getPointPositions={getPointPositions}
          sharedPointSnapshot={sharedPointSnapshot}
          camera2DTemporalScope="frame"
          inScene={false}
          readOnly={false}
          spacePan={false}
          fitTick={0}
          recentClasses={[]}
          onRecordRecentClass={vi.fn()}
          selected2DIds={[]}
          onSelect2DIds={vi.fn()}
          onSelect3DBox={onSelect3DBox}
        />
      </QueryClientProvider>,
    );

    expect(screen.getByTestId("konva-3d-projection-layer")).toBeInTheDocument();
    await act(async () => {});
    expect(mockCamera3dInput).toMatchObject({
      calibration: PINHOLE_CALIBRATION,
      sharedPointSnapshot,
      liveDraftPsrStore,
    });

    act(() => {
      mockBackendTrigger?.("active");
    });

    expect(screen.queryByTestId("konva-3d-projection-layer")).toBeNull();
    expect(konvaLayerUnmountSpy).toHaveBeenCalledTimes(1);
    expect(screen.getByTestId("camera-2d-3d-labels-overlay")).toBeInTheDocument();

    fireEvent.click(screen.getByTestId("camera-2d-cycle-point-density"));
    expect(getPointPositions).not.toHaveBeenCalled();

    expect(mockOnSelectUnderlay?.(640, 360)).toBe(true);
    expect(onSelect3DBox).toHaveBeenLastCalledWith("box-3d-car");

    liveDraftPsrStore.set({
      id: "box-3d-car",
      psr: { center: [2, 0, 10], size: [2, 2, 2], rotation: [0, 0, 0] },
    });
    expect(mockOnSelectUnderlay?.(640, 360)).toBe(false);
    expect(mockOnSelectUnderlay?.(840, 360)).toBe(true);
    expect(onSelect3DBox).toHaveBeenLastCalledWith("box-3d-car");

    act(() => {
      mockBackendTrigger?.("fallback");
    });

    expect(screen.getByTestId("konva-3d-projection-layer")).toBeInTheDocument();
    expect(screen.queryByTestId("camera-2d-3d-labels-overlay")).toBeNull();
    expect(getPointPositions).toHaveBeenCalledTimes(1);
    expect(mockOnSelectUnderlay?.(640, 360)).toBe(true);
    expect(onSelect3DBox).toHaveBeenLastCalledWith("konva-fallback-box");
  });

  it("keeps the retained RGB identity and shows points only after both frame sources match", async () => {
    const frameAPositions = new Float32Array([0, 0, 10, 1, 0, 10, -1, 0, 10]);
    const frameBPositions = new Float32Array([
      2, 0, 12, 3, 0, 12, 4, 0, 12, 5, 0, 12, 6, 0, 12, 7, 0, 12,
    ]);
    let currentPositions = frameAPositions;
    const getPointPositions = vi.fn(() => currentPositions);
    const onSetActiveClass = vi.fn();
    const onRecordRecentClass = vi.fn();
    const onSelect2DIds = vi.fn();
    const onSelect3DBox = vi.fn();
    const cameraAnnotations: never[] = [];
    const sceneBoxes = [SCENE_BOX];
    const highlighted3DBoxIds = new Set([SCENE_BOX.id]);
    const recentClasses: string[] = [];
    const selected2DIds: string[] = [];
    const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });

    const renderStage = (revision: number, camera = CALIBRATED_CAMERA) => (
      <QueryClientProvider client={queryClient}>
        <Camera2DStage
          active
          keyboardEnabled
          taskId={camera.dataset_item_id}
          projectId="proj-1"
          playbackActive
          camera={camera}
          tool="select"
          activeClass="car"
          onSetActiveClass={onSetActiveClass}
          cameraAnnotations={cameraAnnotations}
          sceneBoxes={sceneBoxes}
          highlighted3DBoxIds={highlighted3DBoxIds}
          getPointPositions={getPointPositions}
          pointCloudRevision={revision}
          camera2DTemporalScope="frame"
          inScene={false}
          readOnly={false}
          spacePan={false}
          fitTick={0}
          recentClasses={recentClasses}
          onRecordRecentClass={onRecordRecentClass}
          selected2DIds={selected2DIds}
          onSelect2DIds={onSelect2DIds}
          onSelect3DBox={onSelect3DBox}
        />
      </QueryClientProvider>
    );

    const { rerender } = render(renderStage(1));

    await act(async () => {
      mockBackendTrigger?.("fallback");
    });

    fireEvent.click(screen.getByTestId("camera-2d-cycle-point-density"));

    expect(screen.getByTestId("konva-3d-projection-layer")).toBeInTheDocument();
    expect(lastKonvaPointPositions).toBe(frameAPositions);
    expect(lastKonvaPointPositions?.length).toBe(9);

    const stage = screen.getByTestId("mock-image-stage");
    const firstKey = stage.dataset.mediaKey;
    const cameraB = { ...CALIBRATED_CAMERA, dataset_item_id: "next", image_url: "/next.jpg" };
    currentPositions = frameBPositions;
    rerender(renderStage(2, cameraB));
    expect(stage.dataset.mediaKey).toBe(firstKey);
    expect(stage.dataset.url).toBe(`blob:${CALIBRATED_CAMERA.image_url}`);
    expect(mockCamera3dInput).toBeNull();
    expect(screen.queryByTestId("konva-3d-projection-layer")).toBeNull();

    await act(async () => {});
    expect(stage.dataset.mediaKey).not.toBe(firstKey);
    expect(stage.dataset.url).toBe("blob:/next.jpg");
    expect(lastKonvaPointPositions).toBe(frameBPositions);

    rerender(renderStage(-1, cameraB));
    expect(lastKonvaPointPositions).toBeNull();
    expect(mockCamera3dInput).toMatchObject({ pointDensity: 0 });
    rerender(renderStage(3, cameraB));

    expect(lastKonvaPointPositions).toBe(frameBPositions);
    expect(lastKonvaPointPositions?.length).toBe(18);
    expect(Array.from(lastKonvaPointPositions ?? [])).toEqual(Array.from(frameBPositions));

    currentPositions = new Float32Array([3, 0, 12]);
    rerender(renderStage(4, cameraB));
    expect(lastKonvaPointPositions).toBe(currentPositions);
  });

  it("keeps CPU point projection when camera GPU backend is active without a shared GPU point snapshot", async () => {
    const cpuPositions = new Float32Array([0, 0, 10, 1, 0, 10, -1, 0, 10]);
    const getPointPositions = vi.fn(() => cpuPositions);
    const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });

    render(
      <QueryClientProvider client={queryClient}>
        <Camera2DStage
          active
          keyboardEnabled
          taskId={CALIBRATED_CAMERA.dataset_item_id}
          projectId="proj-1"
          playbackActive={false}
          camera={CALIBRATED_CAMERA}
          tool="select"
          activeClass="car"
          onSetActiveClass={vi.fn()}
          cameraAnnotations={[]}
          sceneBoxes={[SCENE_BOX]}
          highlighted3DBoxIds={new Set([SCENE_BOX.id])}
          getPointPositions={getPointPositions}
          sharedPointSnapshot={null}
          pointCloudRevision={1}
          camera2DTemporalScope="frame"
          inScene={false}
          readOnly={false}
          spacePan={false}
          fitTick={0}
          recentClasses={[]}
          onRecordRecentClass={vi.fn()}
          selected2DIds={[]}
          onSelect2DIds={vi.fn()}
          onSelect3DBox={vi.fn()}
        />
      </QueryClientProvider>,
    );

    await act(async () => {
      mockBackendTrigger?.("active");
    });

    expect(screen.queryByTestId("konva-3d-projection-layer")).toBeNull();

    fireEvent.click(screen.getByTestId("camera-2d-cycle-point-density"));

    expect(screen.getByTestId("konva-3d-projection-layer")).toBeInTheDocument();
    expect(lastKonvaShowBoxes).toBe(false);
    expect(lastKonvaPointPositions).toBe(cpuPositions);
  });
});
