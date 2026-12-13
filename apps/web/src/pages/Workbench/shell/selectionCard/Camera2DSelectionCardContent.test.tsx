import { fireEvent, render, screen } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import type { AnnotationResponse } from "@/types";
import {
  Camera2DSelectionCardContent,
  type Camera2DSelectionCardModel,
} from "./Camera2DSelectionCardContent";
import { ThreeDSelectionCardContent } from "./ThreeDSelectionCardContent";

function makeCameraAnnotation(overrides: Partial<AnnotationResponse> = {}): AnnotationResponse {
  return {
    id: "cam-ann-1",
    task_id: "task-1",
    project_id: "proj-1",
    user_id: "user-1",
    parent_prediction_id: null,
    parent_annotation_id: null,
    annotation_type: "bbox",
    tool_unit_id: "lidar_box_3d",
    class_name: "car",
    track_id: "trk-3d-1",
    scene_track_id: "st-3d-1",
    sensor_role: "camera_front",
    sensor_visibility: "visible",
    calibration_stale: false,
    geometry: { type: "bbox", x: 0.2, y: 0.2, w: 0.3, h: 0.3 },
    attributes: {},
    confidence: null,
    source: "manual",
    is_hidden: false,
    is_locked: false,
    is_active: true,
    lead_time: null,
    ground_truth: false,
    z_order: 0,
    version: 3,
    created_at: "2026-01-01T00:00:00Z",
    updated_at: "2026-01-01T00:00:00Z",
    ...overrides,
  };
}

function makeModel(
  overrides: Partial<Camera2DSelectionCardModel> = {},
): Camera2DSelectionCardModel {
  return {
    kind: "camera_2d",
    readOnly: false,
    annotation: makeCameraAnnotation(),
    cameraRole: "camera_front",
    cameraName: "前视",
    ownership: { kind: "linked-3d", trackNumber: 4, trackId: "trk-3d-1" },
    selectedEditable: true,
    selectedLocked: false,
    selectedHidden: false,
    available3DTracks: [
      {
        sceneTrackId: "st-3d-1",
        trackId: "trk-3d-1",
        trackNumber: 1,
        className: "car",
        annotationId: "ann-3d-1",
      },
      {
        sceneTrackId: "st-3d-2",
        trackId: "trk-3d-2",
        trackNumber: 2,
        className: "pedestrian",
        annotationId: "ann-3d-2",
      },
    ],
    onUpdateVisibility: vi.fn(),
    onConfirmCalibration: vi.fn(),
    onLinkTrack: vi.fn(),
    onChangeAttributes: vi.fn(),
    onStartChangeClass: vi.fn(),
    onToggleLock: vi.fn(),
    onToggleHidden: vi.fn(),
    onDelete: vi.fn(),
    ...overrides,
  };
}

describe("Camera2DSelectionCardContent", () => {
  it("renders 3D-linked ownership, disables class edit, and handles unlink/visibility/stale confirmation", () => {
    const model = makeModel({
      annotation: makeCameraAnnotation({ calibration_stale: true, sensor_visibility: "visible" }),
    });

    render(<Camera2DSelectionCardContent model={model} />);

    expect(screen.getByText("矩形框")).toBeInTheDocument();
    expect(screen.getByTestId("camera-2d-card-camera")).toHaveTextContent("前视");
    expect(screen.getByTestId("camera-2d-card-ownership")).toHaveTextContent("3D 联动 #4");
    expect(screen.getByTestId("camera-2d-stale-banner")).toBeInTheDocument();

    fireEvent.click(screen.getByRole("button", { name: "重新确认标定" }));
    expect(model.onConfirmCalibration).toHaveBeenCalledTimes(1);

    fireEvent.change(screen.getByLabelText("可见性"), { target: { value: "occluded" } });
    expect(model.onUpdateVisibility).toHaveBeenCalledWith("occluded");

    fireEvent.click(screen.getByRole("button", { name: "解除 3D 关联" }));
    expect(model.onLinkTrack).toHaveBeenCalledWith(null);

    const changeClassBtn = screen.getByRole("button", { name: "修改类别" });
    expect(changeClassBtn).toBeDisabled();
    expect(changeClassBtn).toHaveAttribute("title", "已关联 3D 轨迹，请在 3D 框上修改类别");

    fireEvent.click(screen.getByRole("button", { name: "隐藏" }));
    expect(model.onToggleHidden).toHaveBeenCalledTimes(1);
    fireEvent.click(screen.getByRole("button", { name: "锁定" }));
    expect(model.onToggleLock).toHaveBeenCalledTimes(1);
    fireEvent.click(screen.getByRole("button", { name: "删除标注" }));
    expect(model.onDelete).toHaveBeenCalledTimes(1);
  });

  it("renders standalone 2D track ownership, enables class edit, and links to a selected 3D track", () => {
    const model = makeModel({
      annotation: makeCameraAnnotation({
        annotation_type: "polygon",
        tool_unit_id: "region",
        geometry: {
          type: "polygon",
          points: [
            [0.1, 0.1],
            [0.2, 0.1],
            [0.15, 0.25],
          ],
        },
        scene_track_id: "st-cam-7",
        track_id: "trk-cam-7",
      }),
      ownership: { kind: "standalone-track", trackNumber: 7, trackId: "trk-cam-7" },
    });

    render(<Camera2DSelectionCardContent model={model} />);

    expect(screen.getByText("多边形")).toBeInTheDocument();
    expect(screen.getByTestId("camera-2d-card-ownership")).toHaveTextContent("独立 2D 轨迹 #7");
    expect(screen.queryByTestId("camera-2d-stale-banner")).toBeNull();

    fireEvent.change(screen.getByLabelText("关联 3D 轨迹"), { target: { value: "st-3d-2" } });
    fireEvent.click(screen.getByRole("button", { name: "关联到 3D 轨迹" }));
    expect(model.onLinkTrack).toHaveBeenCalledWith("st-3d-2");

    const changeClassBtn = screen.getByRole("button", { name: "修改类别" });
    expect(changeClassBtn).toBeEnabled();
    fireEvent.click(changeClassBtn);
    expect(model.onStartChangeClass).toHaveBeenCalledTimes(1);
  });

  it("renders standalone frame ownership with attributes and dispatches via ThreeDSelectionCardContent", () => {
    const model = makeModel({
      annotation: makeCameraAnnotation({
        annotation_type: "polyline",
        tool_unit_id: "polyline",
        geometry: {
          type: "polyline",
          points: [
            [0.1, 0.2],
            [0.4, 0.6],
          ],
        },
        scene_track_id: null,
        track_id: null,
        attributes: { lane_type: "solid" },
      }),
      ownership: { kind: "standalone-frame" },
      available3DTracks: [],
      attributeSchema: {
        fields: [
          {
            key: "lane_type",
            label: "车道线类型",
            type: "select",
            options: [
              { value: "solid", label: "实线" },
              { value: "dashed", label: "虚线" },
            ],
          },
        ],
      },
    });

    render(
      <ThreeDSelectionCardContent
        model={model}
        onStartChangeClass={vi.fn()}
        onStartBatchChangeClass={vi.fn()}
        onBatchPatchFlag={vi.fn()}
        onClearSelection={vi.fn()}
      />,
    );

    expect(screen.getByTestId("camera-2d-selection-card")).toBeInTheDocument();
    expect(screen.getByText("折线")).toBeInTheDocument();
    expect(screen.getByTestId("camera-2d-card-ownership")).toHaveTextContent("独立 2D 单帧");
    expect(screen.getByText("当前帧暂无可关联的 3D 轨迹")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "关联到 3D 轨迹" })).toBeDisabled();
    expect(screen.getByText("车道线类型")).toBeInTheDocument();
  });
});
