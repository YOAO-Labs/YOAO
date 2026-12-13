import { fireEvent, render, screen } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import type { AnnotationResponse } from "@/types";
import {
  ThreeDSelectionCardContent,
  type ThreeDSelectionCardModel,
} from "./ThreeDSelectionCardContent";

function makeBoxAnnotation(overrides: Partial<AnnotationResponse> = {}): AnnotationResponse {
  return {
    id: "ann-3d-1",
    task_id: "task-1",
    project_id: "proj-1",
    user_id: "user-1",
    parent_prediction_id: null,
    parent_annotation_id: null,
    annotation_type: "box_3d",
    class_name: "car",
    track_id: "trk-1",
    temporal_role: "keyframe",
    geometry: {
      type: "box_3d",
      center: [1.2, -2.5, 0.8],
      size: [4.2, 1.9, 1.6],
      rotation: [0, 0, 0.5],
    },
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

describe("ThreeDSelectionCardContent", () => {
  it("renders unified 3D box card with track number, quick fit, PSR inputs, track workbench CTA, and action bar", () => {
    const onStartChangeClass = vi.fn();
    const onToggleLock = vi.fn();
    const onToggleHidden = vi.fn();
    const onDeleteSelected = vi.fn();
    const onFitDefault = vi.fn();
    const onFlipHeading = vi.fn();
    const onFieldChange = vi.fn();
    const onOpenTrackWorkbench = vi.fn();

    const model: ThreeDSelectionCardModel = {
      kind: "box_3d",
      readOnly: false,
      box: {
        id: "ann-3d-1",
        center: [1.2, -2.5, 0.8],
        size: [4.2, 1.9, 1.6],
        rotation: [0, 0, 0.5],
        color: "#00ff00",
        selected: true,
      },
      annotation: makeBoxAnnotation(),
      form: {
        cx: "1.2",
        cy: "-2.5",
        cz: "0.8",
        l: "4.2",
        w: "1.9",
        h: "1.6",
        yaw: "28.6",
        pitch: "0",
        roll: "0",
      },
      selectedEditable: true,
      selectedPsrEditable: true,
      selectedLocked: false,
      selectedHidden: false,
      onToggleLock,
      onToggleHidden,
      onDeleteSelected,
      onFitDefault,
      onFitSize: vi.fn(),
      onFitBottom: vi.fn(),
      onFitYaw: vi.fn(),
      onFlipHeading,
      onResetRotation: vi.fn(),
      onFieldChange,
      onFieldBlur: vi.fn(),
      onChangeAttributes: vi.fn(),
    };

    render(
      <ThreeDSelectionCardContent
        model={model}
        trackNumber={3}
        onStartChangeClass={onStartChangeClass}
        onStartBatchChangeClass={vi.fn()}
        onBatchPatchFlag={vi.fn()}
        onClearSelection={vi.fn()}
        onOpenTrackWorkbench={onOpenTrackWorkbench}
      />,
    );

    expect(screen.getByText("#3")).toBeInTheDocument();
    expect(screen.getByText("关键帧")).toBeInTheDocument();
    expect(screen.getByText("4.20×1.90×1.60 m")).toBeInTheDocument();

    fireEvent.click(screen.getByRole("button", { name: "贴合" }));
    expect(onFitDefault).toHaveBeenCalledTimes(1);

    fireEvent.click(screen.getByRole("button", { name: "翻转 180°" }));
    expect(onFlipHeading).toHaveBeenCalledTimes(1);

    fireEvent.change(screen.getByLabelText("中心 X"), { target: { value: "3.5" } });
    expect(onFieldChange).toHaveBeenCalledWith("cx", "3.5");

    fireEvent.click(screen.getByRole("button", { name: "轨迹操作…" }));
    expect(onOpenTrackWorkbench).toHaveBeenCalledWith("trk-1");

    fireEvent.click(screen.getByRole("button", { name: "修改类别" }));
    expect(onStartChangeClass).toHaveBeenCalledWith("ann-3d-1");

    fireEvent.click(screen.getByRole("button", { name: "隐藏" }));
    expect(onToggleHidden).toHaveBeenCalledTimes(1);

    fireEvent.click(screen.getByRole("button", { name: "锁定" }));
    expect(onToggleLock).toHaveBeenCalledTimes(1);

    fireEvent.click(screen.getByRole("button", { name: "删除标注" }));
    expect(onDeleteSelected).toHaveBeenCalledTimes(1);
  });

  it("renders multi-box batch actions matching ImageBatchCardContent grammar", () => {
    const onStartBatchChangeClass = vi.fn();
    const onBatchPatchFlag = vi.fn();
    const onDeleteSelected = vi.fn();
    const onClearSelection = vi.fn();

    render(
      <ThreeDSelectionCardContent
        model={{
          kind: "multi-box",
          readOnly: false,
          selectedBoxIds: ["a", "b"],
          allLocked: false,
          allHidden: false,
          onDeleteSelected,
        }}
        onStartChangeClass={vi.fn()}
        onStartBatchChangeClass={onStartBatchChangeClass}
        onBatchPatchFlag={onBatchPatchFlag}
        onClearSelection={onClearSelection}
      />,
    );

    expect(screen.getByText("操作将应用到全部选中")).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "批量改类别" }));
    expect(onStartBatchChangeClass).toHaveBeenCalledTimes(1);
    fireEvent.click(screen.getByRole("button", { name: "批量隐藏" }));
    expect(onBatchPatchFlag).toHaveBeenCalledWith("is_hidden");
    fireEvent.click(screen.getByRole("button", { name: "批量锁定" }));
    expect(onBatchPatchFlag).toHaveBeenCalledWith("is_locked");
    fireEvent.click(screen.getByRole("button", { name: "批量删除" }));
    expect(onDeleteSelected).toHaveBeenCalledTimes(1);
    fireEvent.click(screen.getByRole("button", { name: "取消选中" }));
    expect(onClearSelection).toHaveBeenCalledTimes(1);
  });

  it("renders point_mask_3d selection card cleanly", () => {
    const onDeletePointMask = vi.fn();
    const ann = makeBoxAnnotation({
      id: "mask-1",
      annotation_type: "point_mask_3d",
      track_id: null,
      temporal_role: undefined,
      geometry: { type: "point_mask_3d", point_indices: [1, 2, 3, 4] },
    });

    render(
      <ThreeDSelectionCardContent
        model={{
          kind: "point_mask_3d",
          readOnly: false,
          pointMask: { type: "point_mask_3d", point_indices: [1, 2, 3, 4] },
          annotation: ann,
          selectedEditable: true,
          selectedLocked: false,
          selectedHidden: false,
          onToggleLock: vi.fn(),
          onToggleHidden: vi.fn(),
          onDeletePointMask,
        }}
        onStartChangeClass={vi.fn()}
        onStartBatchChangeClass={vi.fn()}
        onBatchPatchFlag={vi.fn()}
        onClearSelection={vi.fn()}
      />,
    );

    expect(screen.getByText("点云分割")).toBeInTheDocument();
    expect(screen.getByText("4")).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "删除分割" }));
    expect(onDeletePointMask).toHaveBeenCalledWith(ann);
  });
});
