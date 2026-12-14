import { act, fireEvent, render, screen, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { AnnotationResponse, Box3DGeometry, SensorCalibration } from "@/types";
import { createLiveDraftPsrStore } from "../stages/three-d/liveDraftPsrStore";
import { annotationToBox } from "../state/transforms";
import { AIInspectorPanel, type MultimodalInspectorConfig } from "./AIInspectorPanel";
import { SceneTracksSection } from "./SceneTracksSection";

const FRONT_CALIB: SensorCalibration = {
  extrinsic: [
    0, -1, 0, 0, 0, 0, -1, 0, 1, 0, 0, 0, 0, 0, 0, 1,
  ] as unknown as SensorCalibration["extrinsic"],
  intrinsic: [800, 0, 640, 0, 800, 360, 0, 0, 1] as unknown as SensorCalibration["intrinsic"],
};

const REAR_CALIB: SensorCalibration = {
  extrinsic: [
    0, 1, 0, 0, 0, 0, -1, 0, -1, 0, 0, 0, 0, 0, 0, 1,
  ] as unknown as SensorCalibration["extrinsic"],
  intrinsic: [800, 0, 640, 0, 800, 360, 0, 0, 1] as unknown as SensorCalibration["intrinsic"],
};

function makeAnnotation(overrides: Partial<AnnotationResponse> = {}): AnnotationResponse {
  return {
    id: "ann-1",
    task_id: "task-1",
    project_id: "proj-1",
    user_id: "user-1",
    parent_prediction_id: null,
    parent_annotation_id: null,
    annotation_type: "bbox",
    class_name: "car",
    track_id: null,
    scene_track_id: null,
    sensor_role: null,
    sensor_visibility: null,
    calibration_stale: false,
    geometry: { type: "bbox", x: 0.1, y: 0.1, w: 0.2, h: 0.2 },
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

describe("AIInspectorPanel multimodal filter and 3D multi-camera matrix", () => {
  const originalOffsetHeight = Object.getOwnPropertyDescriptor(
    HTMLElement.prototype,
    "offsetHeight",
  );
  const originalClientHeight = Object.getOwnPropertyDescriptor(
    HTMLElement.prototype,
    "clientHeight",
  );
  const originalGetBoundingClientRect = HTMLElement.prototype.getBoundingClientRect;
  const originalResizeObserver = globalThis.ResizeObserver;

  beforeEach(() => {
    Object.defineProperty(HTMLElement.prototype, "offsetHeight", {
      configurable: true,
      get: () => 600,
    });
    Object.defineProperty(HTMLElement.prototype, "clientHeight", {
      configurable: true,
      get: () => 600,
    });
    HTMLElement.prototype.getBoundingClientRect = vi.fn(
      () =>
        ({
          width: 320,
          height: 600,
          top: 0,
          left: 0,
          right: 320,
          bottom: 600,
          x: 0,
          y: 0,
          toJSON: () => ({}),
        }) as DOMRect,
    );
    globalThis.ResizeObserver = class MockResizeObserver {
      private readonly cb: ResizeObserverCallback;
      constructor(cb: ResizeObserverCallback) {
        this.cb = cb;
      }
      observe(target: Element) {
        this.cb(
          [
            {
              target,
              contentRect: {
                width: 320,
                height: 600,
                top: 0,
                left: 0,
                right: 320,
                bottom: 600,
                x: 0,
                y: 0,
                toJSON: () => ({}),
              },
              borderBoxSize: [{ inlineSize: 320, blockSize: 600 }],
              contentBoxSize: [{ inlineSize: 320, blockSize: 600 }],
              devicePixelContentBoxSize: [{ inlineSize: 320, blockSize: 600 }],
            } as ResizeObserverEntry,
          ],
          this as unknown as ResizeObserver,
        );
      }
      unobserve() {}
      disconnect() {}
    };
  });

  afterEach(() => {
    if (originalOffsetHeight) {
      Object.defineProperty(HTMLElement.prototype, "offsetHeight", originalOffsetHeight);
    }
    if (originalClientHeight) {
      Object.defineProperty(HTMLElement.prototype, "clientHeight", originalClientHeight);
    }
    HTMLElement.prototype.getBoundingClientRect = originalGetBoundingClientRect;
    globalThis.ResizeObserver = originalResizeObserver;
  });

  function buildScenario() {
    const box3dGeom: Box3DGeometry = {
      type: "box_3d",
      center: [10, 0, 0],
      size: [4, 2, 2],
      rotation: [0, 0, 0],
    };
    const ann3D = makeAnnotation({
      id: "ann-3d-1",
      annotation_type: "box_3d",
      tool_unit_id: "lidar_box_3d",
      class_name: "car",
      scene_track_id: "st-3d-1",
      track_id: "trk-3d-1",
      geometry: box3dGeom,
    });
    const camFrontMember = makeAnnotation({
      id: "ann-cam-front",
      annotation_type: "bbox",
      tool_unit_id: "lidar_box_3d",
      class_name: "car",
      scene_track_id: "st-3d-1",
      track_id: "trk-3d-1",
      sensor_role: "camera_front",
      sensor_visibility: "visible",
      calibration_stale: true,
      geometry: {
        type: "bbox",
        x: 540 / 1280,
        y: 260 / 720,
        w: 220 / 1280,
        h: 200 / 720,
      },
    });
    const camSideStandalone = makeAnnotation({
      id: "ann-cam-side",
      annotation_type: "polygon",
      tool_unit_id: "region",
      class_name: "sign",
      scene_track_id: null,
      track_id: null,
      sensor_role: "camera_side",
      sensor_visibility: "visible",
      geometry: {
        type: "polygon",
        points: [
          [0.1, 0.1],
          [0.3, 0.1],
          [0.2, 0.3],
        ],
      },
    });
    const camUncalibMember = makeAnnotation({
      id: "ann-cam-uncalib",
      annotation_type: "bbox",
      tool_unit_id: "lidar_box_3d",
      class_name: "car",
      scene_track_id: "st-3d-1",
      track_id: "trk-3d-1",
      sensor_role: "camera_uncalib",
      sensor_visibility: "occluded",
      geometry: { type: "bbox", x: 0.2, y: 0.2, w: 0.2, h: 0.2 },
    });

    const allAnnotations = [ann3D, camFrontMember, camSideStandalone, camUncalibMember];
    const userBoxes = allAnnotations.map((a) => annotationToBox(a));

    const multimodal: MultimodalInspectorConfig = {
      cameras: [
        {
          role: "camera_front",
          name: "前视",
          width: 1280,
          height: 720,
          calibration: FRONT_CALIB,
        },
        {
          role: "camera_front_wide",
          name: "前广角",
          width: 1280,
          height: 720,
          calibration: FRONT_CALIB,
        },
        {
          role: "camera_rear",
          name: "后视",
          width: 1280,
          height: 720,
          calibration: REAR_CALIB,
        },
        {
          role: "camera_side",
          name: "侧视",
          width: 1280,
          height: 720,
          calibration: null,
        },
        {
          role: "camera_uncalib",
          name: "未标定相机",
          width: 1280,
          height: 720,
          calibration: null,
        },
      ],
      activeCameraRole: "camera_front",
      allAnnotations,
      primarySceneTrackIds: new Set(["st-3d-1"]),
      primaryTrackIds: new Set(["trk-3d-1"]),
      ownerSensorRoleByTrackId: new Map([["trk-3d-1", null]]),
      onOpenCamera2D: vi.fn(),
      onAdoptProjection: vi.fn(),
      onConfirmCalibration: vi.fn(),
      onUpdateVisibility: vi.fn(),
    };

    return { ann3D, camFrontMember, camSideStandalone, camUncalibMember, userBoxes, multimodal };
  }

  it("3D 框只在轨迹中出现，人工列表可打开已固化的相机成员并保留单帧框", () => {
    const { ann3D, camFrontMember, camSideStandalone, userBoxes, multimodal } = buildScenario();
    const single = makeAnnotation({ ...ann3D, id: "single", track_id: null, scene_track_id: null });
    const cameraTrack = makeAnnotation({
      id: "camera-track",
      sensor_role: "camera_front",
      track_id: "front-track",
      scene_track_id: "st-front",
    });
    render(
      <AIInspectorPanel
        open
        isSceneTask
        width={320}
        onResize={vi.fn()}
        aiBoxes={[]}
        userBoxes={[...userBoxes, annotationToBox(single), annotationToBox(cameraTrack)]}
        selectedId={ann3D.id}
        selectedAnnotation={ann3D}
        imageWidth={1280}
        imageHeight={720}
        onSelect={vi.fn()}
        onAcceptPrediction={vi.fn()}
        onClearSelection={vi.fn()}
        onDeleteUserBox={vi.fn()}
        multimodal={multimodal}
        videoTrackPanel={
          <SceneTracksSection
            snapshot={{
              sceneId: "scene",
              sceneName: "scene",
              currentFrame: 0,
              sceneStart: 0,
              sceneEnd: 1,
              frameCount: 2,
              frames: [],
              tracks: [
                {
                  track_id: "trk-3d-1",
                  class_name: "car",
                  spans: [{ start_frame: 0, end_frame: 1 }],
                  keyframes: [0],
                },
              ],
              seekToFrame: vi.fn(),
              selectTrack: vi.fn(),
            }}
            trackNumbers={new Map([["trk-3d-1", 1]])}
            selectedTrackId={ann3D.track_id ?? null}
            currentFrameAnnotations={multimodal.allAnnotations}
            frameFilter="current"
            modality="3d"
          />
        }
      />,
    );

    expect(screen.getByTestId("scene-track-row")).toHaveTextContent("car");
    expect(screen.getByTestId("multicamera-matrix-row-camera_front")).toHaveTextContent("已固化");
    expect(screen.getAllByTestId(`box-list-item-${ann3D.id}`)).toHaveLength(1);
    expect(screen.getByTestId("box-list-item-ann-cam-uncalib")).toHaveTextContent("3D 联动");
    expect(screen.getByTestId(`box-list-item-${camSideStandalone.id}`)).toBeInTheDocument();
    const filters = within(screen.getByTestId("inspector-modality-filter"));
    fireEvent.click(filters.getByText("当前相机"));
    expect(screen.queryByTestId("box-list-item-camera-track")).toBeNull();
    const member = screen.getByTestId(`box-list-item-${camFrontMember.id}`);
    expect(member).toHaveTextContent("3D 联动");
    fireEvent.click(member);
    expect(multimodal.onOpenCamera2D).toHaveBeenCalledWith("camera_front", camFrontMember.id);
    fireEvent.click(filters.getByText("3D"));
    expect(screen.queryByTestId(`box-list-item-${camFrontMember.id}`)).toBeNull();
    expect(screen.getByTestId("box-list-item-single")).toBeInTheDocument();
    expect(screen.getAllByTestId(`box-list-item-${ann3D.id}`)).toHaveLength(1);
    expect(screen.queryByTestId(`box-list-item-${camSideStandalone.id}`)).toBeNull();
  });

  it("filters manual list across 全部 / 3D / 当前相机 / 全部 2D and opens camera tab on 2D row click", () => {
    const { userBoxes, multimodal } = buildScenario();
    const onSelect = vi.fn();

    const { rerender } = render(
      <AIInspectorPanel
        open
        width={320}
        onResize={vi.fn()}
        aiBoxes={[]}
        userBoxes={userBoxes}
        selectedId={null}
        imageWidth={1280}
        imageHeight={720}
        onSelect={onSelect}
        onAcceptPrediction={vi.fn()}
        onClearSelection={vi.fn()}
        onDeleteUserBox={vi.fn()}
        multimodal={multimodal}
      />,
    );

    const filterGroup = screen.getByTestId("inspector-modality-filter");
    expect(within(filterGroup).getByText("全部")).toBeInTheDocument();
    expect(within(filterGroup).getByText("3D")).toBeInTheDocument();
    expect(within(filterGroup).getByText("当前相机")).toBeInTheDocument();
    expect(within(filterGroup).getByText("全部 2D")).toBeInTheDocument();

    expect(screen.getAllByTestId(/^box-list-item-/)).toHaveLength(4);

    fireEvent.click(within(filterGroup).getByText("3D"));
    const threeDItems = screen.getAllByTestId(/^box-list-item-/);
    expect(threeDItems).toHaveLength(1);
    expect(threeDItems[0]).toHaveAttribute("data-testid", "box-list-item-ann-3d-1");
    fireEvent.click(threeDItems[0]);
    expect(onSelect).toHaveBeenCalledWith("ann-3d-1", { shift: false });
    expect(multimodal.onOpenCamera2D).not.toHaveBeenCalled();

    fireEvent.click(within(filterGroup).getByText("当前相机"));
    const currentCamItems = screen.getAllByTestId(/^box-list-item-/);
    expect(currentCamItems).toHaveLength(1);
    expect(within(currentCamItems[0]).getByTestId("box-list-camera-badge")).toHaveTextContent(
      "前视",
    );
    expect(within(currentCamItems[0]).getByTestId("box-list-ownership-badge")).toHaveTextContent(
      "3D 联动",
    );
    expect(within(currentCamItems[0]).getByTestId("box-list-stale-badge")).toHaveTextContent(
      "标定已变更",
    );

    fireEvent.click(currentCamItems[0]);
    expect(multimodal.onOpenCamera2D).toHaveBeenCalledWith("camera_front", "ann-cam-front");

    fireEvent.click(within(filterGroup).getByText("全部 2D"));
    expect(screen.getAllByTestId(/^box-list-item-/)).toHaveLength(3);

    rerender(
      <AIInspectorPanel
        open
        width={320}
        onResize={vi.fn()}
        aiBoxes={[]}
        userBoxes={userBoxes}
        selectedId={null}
        imageWidth={1280}
        imageHeight={720}
        onSelect={onSelect}
        onAcceptPrediction={vi.fn()}
        onClearSelection={vi.fn()}
        onDeleteUserBox={vi.fn()}
        multimodal={{ ...multimodal, activeCameraRole: null }}
      />,
    );
    fireEvent.click(within(filterGroup).getByText("当前相机"));
    expect(screen.getByTestId("inspector-modality-empty")).toHaveTextContent(
      "当前处于 3D 视图，切换至相机标签页后显示当前相机标注",
    );
  });

  it("未启用 2D 矩形框时仍可查看投影和已有成员，但无法固化", () => {
    const { ann3D, userBoxes, multimodal } = buildScenario();
    render(
      <AIInspectorPanel
        open
        width={320}
        onResize={vi.fn()}
        aiBoxes={[]}
        userBoxes={userBoxes}
        selectedId={ann3D.id}
        selectedAnnotation={ann3D}
        imageWidth={1280}
        imageHeight={720}
        onSelect={vi.fn()}
        onAcceptPrediction={vi.fn()}
        onClearSelection={vi.fn()}
        onDeleteUserBox={vi.fn()}
        multimodal={{ ...multimodal, onAdoptProjection: undefined }}
      />,
    );
    const row = within(screen.getByTestId("multicamera-matrix-row-camera_front_wide"));
    expect(row.getByText("仅投影")).toBeInTheDocument();
    expect(row.getByRole("button", { name: "采用当前投影" })).toBeDisabled();
    expect(screen.getByTestId("multicamera-matrix-row-camera_front")).toHaveTextContent("已固化");
  });

  it("renders the 3D box multi-camera 2D member matrix with residuals, stale badge, and actions", () => {
    const { ann3D, camFrontMember, userBoxes, multimodal } = buildScenario();

    render(
      <AIInspectorPanel
        open
        width={320}
        onResize={vi.fn()}
        aiBoxes={[]}
        userBoxes={userBoxes}
        selectedId={ann3D.id}
        selectedIds={[ann3D.id]}
        selectedAnnotation={ann3D}
        imageWidth={1280}
        imageHeight={720}
        onSelect={vi.fn()}
        onAcceptPrediction={vi.fn()}
        onClearSelection={vi.fn()}
        onDeleteUserBox={vi.fn()}
        multimodal={multimodal}
      />,
    );

    const matrix = screen.getByTestId("multicamera-2d-member-matrix");
    expect(matrix).toBeInTheDocument();
    expect(within(matrix).getByText("多相机 2D 成员")).toBeInTheDocument();

    const frontRow = screen.getByTestId("multicamera-matrix-row-camera_front");
    expect(frontRow).toHaveTextContent("前视");
    expect(frontRow).toHaveTextContent("已固化");
    expect(frontRow).toHaveTextContent("标定已变更");
    expect(within(frontRow).getByTestId("multicamera-residual-camera_front")).toHaveTextContent(
      /IoU 0\.91.*最大边差 20px/,
    );

    fireEvent.click(within(frontRow).getByRole("button", { name: "重新确认标定" }));
    expect(multimodal.onConfirmCalibration).toHaveBeenCalledWith(camFrontMember);

    fireEvent.click(within(frontRow).getByRole("button", { name: "采用当前投影" }));
    expect(multimodal.onAdoptProjection).toHaveBeenCalledWith(
      ann3D,
      "camera_front",
      expect.objectContaining({ x: expect.any(Number), w: expect.any(Number) }),
      camFrontMember,
    );

    fireEvent.click(within(frontRow).getByRole("button", { name: "在画布精修" }));
    expect(multimodal.onOpenCamera2D).toHaveBeenCalledWith("camera_front", "ann-cam-front");

    fireEvent.change(within(frontRow).getByLabelText("前视 可见性"), {
      target: { value: "truncated" },
    });
    expect(multimodal.onUpdateVisibility).toHaveBeenCalledWith(camFrontMember, "truncated");

    const wideRow = screen.getByTestId("multicamera-matrix-row-camera_front_wide");
    expect(wideRow).toHaveTextContent("仅投影");
    fireEvent.click(within(wideRow).getByRole("button", { name: "采用当前投影" }));
    expect(multimodal.onAdoptProjection).toHaveBeenLastCalledWith(
      ann3D,
      "camera_front_wide",
      expect.any(Object),
      null,
    );
    fireEvent.click(within(wideRow).getByRole("button", { name: "在画布精修" }));
    expect(multimodal.onOpenCamera2D).toHaveBeenLastCalledWith("camera_front_wide", null);

    const uncalibRow = screen.getByTestId("multicamera-matrix-row-camera_uncalib");
    expect(uncalibRow).toHaveTextContent("未标定");
    expect(uncalibRow).toHaveTextContent("已固化");
    expect(within(uncalibRow).queryByRole("button", { name: "采用当前投影" })).toBeNull();

    expect(screen.queryByTestId("multicamera-matrix-row-camera_rear")).toBeNull();
    expect(screen.queryByTestId("multicamera-matrix-row-camera_side")).toBeNull();
  });

  it("updates Box3DMultiCameraMatrix residual live during 3D drag via liveDraftPsrStore", () => {
    const { ann3D, userBoxes, multimodal } = buildScenario();
    const liveDraftPsrStore = createLiveDraftPsrStore();

    render(
      <AIInspectorPanel
        open
        width={320}
        onResize={vi.fn()}
        aiBoxes={[]}
        userBoxes={userBoxes}
        selectedId={ann3D.id}
        selectedIds={[ann3D.id]}
        selectedAnnotation={ann3D}
        imageWidth={1280}
        imageHeight={720}
        onSelect={vi.fn()}
        onAcceptPrediction={vi.fn()}
        onRejectPrediction={vi.fn()}
        onClearSelection={vi.fn()}
        onDeleteUserBox={vi.fn()}
        multimodal={{ ...multimodal, liveDraftPsrStore }}
      />,
    );

    const residualEl = screen.getByTestId("multicamera-residual-camera_front");
    const committedText = residualEl.textContent ?? "";
    expect(committedText).toMatch(/IoU 0\.91.*最大边差 20px/);

    act(() => {
      liveDraftPsrStore.set({
        id: "other-box",
        psr: { center: [10, 5, 0], size: [4, 2, 2], rotation: [0, 0, 0] },
      });
    });
    expect(screen.getByTestId("multicamera-residual-camera_front").textContent).toBe(committedText);

    act(() => {
      liveDraftPsrStore.set({
        id: ann3D.id,
        psr: { center: [10, 1.5, 0], size: [4, 2, 2], rotation: [0, 0, 0] },
      });
    });
    expect(screen.getByTestId("multicamera-residual-camera_front").textContent).not.toBe(
      committedText,
    );

    act(() => {
      liveDraftPsrStore.set(null);
    });
    expect(screen.getByTestId("multicamera-residual-camera_front").textContent).toBe(committedText);
  });
});
