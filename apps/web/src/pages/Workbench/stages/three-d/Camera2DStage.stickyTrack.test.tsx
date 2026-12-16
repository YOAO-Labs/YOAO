import type { ReactNode } from "react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { ToolBindings } from "@/api/projects";
import type { AnnotationPayload } from "@/api/tasks";
import type { AnnotationResponse, PointCloudCameraOut } from "@/types";
import type { StickySceneTrack } from "../../state/useWorkbenchState";

const mutateAsyncMock = vi.fn();
const updateMutateMock = vi.fn();
const deleteMutateMock = vi.fn();

vi.mock("@/hooks/useTasks", () => ({
  useCreateAnnotation: () => ({ mutateAsync: mutateAsyncMock }),
  useUpdateAnnotation: () => ({ mutate: updateMutateMock }),
  useDeleteAnnotation: () => ({ mutate: deleteMutateMock }),
}));

vi.mock("./useCameraOriginalImage", () => ({
  useCameraOriginalImage: () => ({
    key: "test-camera-image",
    url: "blob:test-camera-image",
    width: 1280,
    height: 720,
    preDecoded: true,
  }),
}));

vi.mock("./Camera3DProjectionKonvaLayer", () => ({
  Camera3DProjectionKonvaLayer: () => null,
}));

vi.mock("react-konva", () => ({
  Layer: ({ children }: { children?: React.ReactNode }) => <div>{children}</div>,
  Rect: () => null,
}));

vi.mock("../../stage/ImageStage", () => ({
  ImageStage: ({
    onCommitDrawing,
  }: {
    onCommitDrawing: (geom: { x: number; y: number; w: number; h: number }) => void;
  }) => (
    <button
      type="button"
      data-testid="mock-camera2d-finish-draw"
      onClick={() => onCommitDrawing({ x: 0.15, y: 0.2, w: 0.25, h: 0.2 })}
    >
      finish-draw
    </button>
  ),
}));

import { Camera2DStage } from "./Camera2DStage";

const CAMERA: PointCloudCameraOut = {
  dataset_item_id: "item-cam-front",
  role: "camera_front",
  name: "前视",
  image_url: "/api/v1/originals/camera-front.jpg",
  width: 1280,
  height: 720,
  calibration: null,
};

const TOOL_BINDINGS: ToolBindings = {
  bbox: {
    enabled: true,
    classes: [{ name: "car" }, { name: "pedestrian" }],
    attribute_schema: { fields: [] },
  },
};

function renderStage(overrides: Partial<React.ComponentProps<typeof Camera2DStage>> = {}) {
  const onSelect2DIds = vi.fn();
  const onDetachStickyTrack = vi.fn();
  const onRecordHistory = vi.fn();
  const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const wrapper = ({ children }: { children: ReactNode }) => (
    <QueryClientProvider client={queryClient}>{children}</QueryClientProvider>
  );
  const utils = render(
    <Camera2DStage
      active
      keyboardEnabled
      taskId="task-frame-2"
      projectId="proj-1"
      camera={CAMERA}
      tool="box"
      activeClass="car"
      onSetActiveClass={vi.fn()}
      toolBindings={TOOL_BINDINGS}
      cameraAnnotations={[]}
      sceneBoxes={[]}
      highlighted3DBoxIds={new Set()}
      pointPositions={null}
      camera2DTemporalScope="track"
      inScene
      readOnly={false}
      spacePan={false}
      fitTick={0}
      recentClasses={[]}
      onRecordRecentClass={vi.fn()}
      selected2DIds={[]}
      onSelect2DIds={onSelect2DIds}
      onDetachStickyTrack={onDetachStickyTrack}
      onRecordHistory={onRecordHistory}
      {...overrides}
    />,
    { wrapper },
  );
  return { ...utils, onSelect2DIds, onDetachStickyTrack, onRecordHistory };
}

describe("Camera2DStage sticky 2D camera track", () => {
  beforeEach(() => {
    mutateAsyncMock.mockReset();
    updateMutateMock.mockReset();
    deleteMutateMock.mockReset();
    mutateAsyncMock.mockImplementation(
      async (payload: AnnotationPayload) =>
        ({
          id: "ann-created-2d",
          task_id: "task-frame-2",
          project_id: "proj-1",
          user_id: "user-1",
          parent_prediction_id: null,
          parent_annotation_id: null,
          annotation_type: "bbox",
          class_name: payload.class_name,
          track_id: payload.track_id ?? "trk_new",
          sensor_role: payload.sensor_role ?? "camera_front",
          geometry: payload.geometry,
          attributes: payload.attributes ?? {},
          confidence: null,
          source: "manual",
          is_hidden: false,
          is_locked: false,
          is_active: true,
          lead_time: null,
          ground_truth: false,
          z_order: 0,
          version: 1,
          created_at: "2026-12-12T00:00:00Z",
          updated_at: "2026-12-12T00:00:00Z",
        }) satisfies AnnotationResponse,
    );
  });

  it.each([
    { inScene: false, box: false, track: true },
    { inScene: true, box: true, track: false },
  ])("keeps a frame drawing off the previous track: %o", async ({ inScene, box, track }) => {
    renderStage({
      inScene,
      toolBindings: { bbox: { ...TOOL_BINDINGS.bbox, video_modes: { box, track } } },
      activeStickyTrack: {
        sceneId: "scene-1",
        trackId: "trk_cam_front_7",
        className: "pedestrian",
        ownerSensorRole: "camera_front",
      },
    });
    fireEvent.click(screen.getByTestId("mock-camera2d-finish-draw"));
    await waitFor(() => expect(mutateAsyncMock).toHaveBeenCalledTimes(1));
    const submitted = mutateAsyncMock.mock.calls[0][0] as AnnotationPayload;
    expect(submitted.temporal_scope).toBe("frame");
    expect(submitted.track_id).toBeUndefined();
    expect(submitted.class_name).toBe("car");
  });

  it("continues a matching camera-owned sticky 2D track without sending scene_track_id", async () => {
    const sticky: StickySceneTrack = {
      sceneId: "scene-1",
      trackId: "trk_cam_front_7",
      sceneTrackId: "st-cam-7",
      className: "pedestrian",
      trackNumber: 7,
      ownerSensorRole: "camera_front",
    };

    renderStage({ activeStickyTrack: sticky });
    fireEvent.click(screen.getByTestId("mock-camera2d-finish-draw"));

    await waitFor(() => expect(mutateAsyncMock).toHaveBeenCalledTimes(1));
    const submitted = mutateAsyncMock.mock.calls[0]?.[0] as AnnotationPayload;
    expect(submitted.class_name).toBe("pedestrian");
    expect(submitted.track_id).toBe("trk_cam_front_7");
    expect(submitted.sensor_role).toBe("camera_front");
    expect(submitted.temporal_scope).toBe("track");
    expect(submitted.scene_track_id).toBeUndefined();
  });

  it("ignores sticky tracks owned by 3D or another camera when drawing on camera_front", async () => {
    const otherCameraSticky: StickySceneTrack = {
      sceneId: "scene-1",
      trackId: "trk_cam_rear_3",
      sceneTrackId: "st-cam-3",
      className: "pedestrian",
      trackNumber: 3,
      ownerSensorRole: "camera_rear",
    };

    renderStage({ activeStickyTrack: otherCameraSticky });
    fireEvent.click(screen.getByTestId("mock-camera2d-finish-draw"));

    await waitFor(() => expect(mutateAsyncMock).toHaveBeenCalledTimes(1));
    const submitted = mutateAsyncMock.mock.calls[0]?.[0] as AnnotationPayload;
    expect(submitted.class_name).toBe("car");
    expect(submitted.track_id).toBeUndefined();
    expect(submitted.sensor_role).toBe("camera_front");
    expect(submitted.temporal_scope).toBe("track");
  });

  it("detaches matching sticky 2D track on Escape only after selection is empty", () => {
    const sticky: StickySceneTrack = {
      sceneId: "scene-1",
      trackId: "trk_cam_front_7",
      sceneTrackId: "st-cam-7",
      className: "pedestrian",
      trackNumber: 7,
      ownerSensorRole: "camera_front",
    };

    const { rerender, onSelect2DIds, onDetachStickyTrack } = renderStage({
      activeStickyTrack: sticky,
      selected2DIds: ["ann-existing"],
    });

    fireEvent.keyDown(window, { key: "Escape" });
    expect(onSelect2DIds).toHaveBeenCalledWith([]);
    expect(onDetachStickyTrack).not.toHaveBeenCalled();

    rerender(
      <Camera2DStage
        active
        keyboardEnabled
        taskId="task-frame-2"
        projectId="proj-1"
        camera={CAMERA}
        tool="box"
        activeClass="car"
        onSetActiveClass={vi.fn()}
        toolBindings={TOOL_BINDINGS}
        cameraAnnotations={[]}
        sceneBoxes={[]}
        highlighted3DBoxIds={new Set()}
        pointPositions={null}
        camera2DTemporalScope="track"
        inScene
        readOnly={false}
        spacePan={false}
        fitTick={0}
        recentClasses={[]}
        onRecordRecentClass={vi.fn()}
        selected2DIds={[]}
        onSelect2DIds={onSelect2DIds}
        activeStickyTrack={sticky}
        onDetachStickyTrack={onDetachStickyTrack}
      />,
    );

    fireEvent.keyDown(window, { key: "Escape" });
    expect(onDetachStickyTrack).toHaveBeenCalledTimes(1);
  });

  it("renders unified camera-2d display header with 3D-camera controls, image controls, zoom, and inline track context", () => {
    window.localStorage.clear();
    renderStage({
      trackContextSlot: <span data-testid="camera-2d-inline-context">场景帧 F0/1</span>,
    });

    const header = screen.getByTestId("viewport-display-header-camera-2d");
    expect(header).toContainElement(screen.getByTestId("camera-2d-inline-context"));
    expect(header).toContainElement(screen.getByTestId("camera-2d-toggle-3d-projection"));
    expect(header).toContainElement(screen.getByTestId("camera-2d-cycle-point-density"));
    expect(header).toContainElement(screen.getByTestId("camera-2d-toggle-seed3d"));
    expect(header).toContainElement(screen.getByTestId("viewport-display-pin-trigger"));
    expect(screen.getByRole("button", { name: "适应视口" })).toBeInTheDocument();
  });

  it("keeps 3D seed mode continuous across drags, blocks duplicate drags while saving, and exits on V", () => {
    const onSeedBox = vi.fn();
    const calibratedCamera: PointCloudCameraOut = {
      ...CAMERA,
      calibration: {
        intrinsic: [500, 0, 640, 0, 500, 360, 0, 0, 1],
        extrinsic: [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1],
      },
    };
    const { rerender } = renderStage({
      camera: calibratedCamera,
      boxPlaceClass: "car",
      onSeedBox,
      seedBoxSaving: false,
    });

    const toggle = screen.getByTestId("camera-2d-toggle-seed3d");
    fireEvent.click(toggle);
    const overlay = screen.getByTestId("camera-2d-seed3d-overlay");
    overlay.setPointerCapture = vi.fn();
    vi.spyOn(overlay.parentElement!, "getBoundingClientRect").mockReturnValue({
      left: 0,
      top: 0,
      width: 1280,
      height: 720,
      right: 1280,
      bottom: 720,
      x: 0,
      y: 0,
      toJSON() {},
    });

    const dispatchPointer = (
      target: Element,
      type: "pointerdown" | "pointermove" | "pointerup",
      coords: { clientX: number; clientY: number },
    ) => {
      const event = new MouseEvent(type, {
        bubbles: true,
        cancelable: true,
        button: 0,
        clientX: coords.clientX,
        clientY: coords.clientY,
      });
      Object.defineProperty(event, "pointerId", { value: 1 });
      fireEvent(target, event);
    };

    dispatchPointer(overlay, "pointerdown", { clientX: 100, clientY: 100 });
    dispatchPointer(overlay, "pointermove", { clientX: 200, clientY: 180 });
    dispatchPointer(overlay, "pointerup", { clientX: 200, clientY: 180 });
    expect(onSeedBox).toHaveBeenCalledTimes(1);
    expect(screen.getByTestId("camera-2d-seed3d-overlay")).toBeInTheDocument();

    rerender(
      <Camera2DStage
        active
        keyboardEnabled
        taskId="task-frame-2"
        projectId="proj-1"
        camera={calibratedCamera}
        tool="box"
        activeClass="car"
        onSetActiveClass={vi.fn()}
        toolBindings={TOOL_BINDINGS}
        cameraAnnotations={[]}
        sceneBoxes={[]}
        highlighted3DBoxIds={new Set()}
        pointPositions={null}
        camera2DTemporalScope="track"
        inScene
        readOnly={false}
        spacePan={false}
        fitTick={0}
        recentClasses={[]}
        onRecordRecentClass={vi.fn()}
        boxPlaceClass="car"
        onSeedBox={onSeedBox}
        seedBoxSaving
        selected2DIds={[]}
        onSelect2DIds={vi.fn()}
      />,
    );

    const savingOverlay = screen.getByTestId("camera-2d-seed3d-overlay");
    expect(savingOverlay).toHaveAttribute("aria-disabled", "true");
    dispatchPointer(savingOverlay, "pointerdown", { clientX: 120, clientY: 120 });
    dispatchPointer(savingOverlay, "pointermove", { clientX: 220, clientY: 200 });
    dispatchPointer(savingOverlay, "pointerup", { clientX: 220, clientY: 200 });
    expect(onSeedBox).toHaveBeenCalledTimes(1);

    fireEvent.keyDown(window, { key: "v" });
    expect(screen.queryByTestId("camera-2d-seed3d-overlay")).toBeNull();
  });
});
