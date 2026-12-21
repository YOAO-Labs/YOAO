import { describe, expect, it, vi } from "vitest";
import type { AnnotationResponse } from "@/types";
import { buildSelectionCard, type BuildSelectionCardParams } from "./buildSelectionCard";

const RASTER_MASK_ANNOTATION: AnnotationResponse = {
  id: "ann-mask-1",
  task_id: "task-1",
  project_id: "proj-1",
  user_id: "user-1",
  annotation_type: "raster_mask",
  tool_unit_id: "region",
  class_name: "car",
  geometry: {
    type: "raster_mask",
    mask: {
      encoding: "coco_rle_ref",
      size: [48, 64],
      object_key: "masks/ann-mask-1.rle",
      sha256: "abc123",
      runs: 10,
      bytes: 64,
    },
  },
  attributes: {},
  confidence: null,
  parent_prediction_id: null,
  parent_annotation_id: null,
  lead_time: null,
  source: "manual",
  is_active: true,
  ground_truth: false,
  is_locked: false,
  is_hidden: false,
  z_order: 0,
  version: 1,
  created_at: "2026-01-01T00:00:00Z",
  updated_at: "2026-01-01T00:00:00Z",
};

function makeParams(overrides: Partial<BuildSelectionCardParams> = {}): BuildSelectionCardParams {
  return {
    selectionCardEligible: true,
    selectionCount: 1,
    selectedAiBox: null,
    selectedAnnotationForPanel: RASTER_MASK_ANNOTATION,
    stageKind: "image",
    isLocked: false,
    selectedIds: [RASTER_MASK_ANNOTATION.id],
    imageWidth: 64,
    imageHeight: 48,
    videoFps: null,
    videoFrameIndex: 0,
    setVideoFrameIndex: vi.fn(),
    attributeSchema: undefined,
    imageMaskPersistenceMode: "native",
    userBoxes: [],
    visibleAnnotations: [RASTER_MASK_ANNOTATION],
    videoBatchTracks: [],
    annotationsSnapshotRef: { current: [RASTER_MASK_ANNOTATION] },
    classes: ["car"],
    hiddenVideoTrackIds: new Set(),
    lockedVideoTrackIds: new Set(),
    rasterMaskStatusById: new Map(),
    rasterMaskRetry: vi.fn(),
    videoMaskKeyframeActions: undefined,
    renderTrackCard: null,
    setSelectedId: vi.fn(),
    handleSelectBox: vi.fn(),
    requestVideoTool: vi.fn(),
    onStartBatchChangeClass: vi.fn(),
    onJoinSelectedPolygons: vi.fn(),
    onBatchPatchFlag: vi.fn(),
    onBatchDelete: vi.fn(),
    onVideoBatchDelete: vi.fn(),
    onComposeTracks: vi.fn(),
    onVideoBatchRename: vi.fn(),
    onStartChangeClass: vi.fn(),
    onDeleteBox: vi.fn(),
    onUpdateAttributes: vi.fn(),
    onPatchShapeFlag: vi.fn(),
    acceptPrediction: vi.fn(),
    rejectPrediction: vi.fn(),
    refinePrediction: vi.fn(),
    openAnnotationConversion: vi.fn(),
    enterImageRasterMaskEdit: vi.fn(),
    toggleHiddenVideoTrack: vi.fn(),
    toggleLockedVideoTrack: vi.fn(),
    openPropagateDialog: vi.fn(),
    floatingSelectionPosition: { x: 672, y: 88, w: 340, h: 440 },
    onSelectionPositionChange: vi.fn(),
    floatingSelectionCollapsed: false,
    trackerDialogOpen: false,
    videoTrackerContentVisible: false,
    tool: "select",
    collapseSelectionCard: vi.fn(),
    expandSelectionCard: vi.fn(),
    secondaryBarHidden: true,
    canUseSecondaryInference: false,
    setSecondaryBarHidden: vi.fn(),
    ...overrides,
  };
}

describe("buildSelectionCard", () => {
  it("hides the floating selection card while editing an image Mask so the canvas stays unobstructed", () => {
    const whileEditing = buildSelectionCard(makeParams({ stageKind: "image", tool: "mask" }));
    expect(whileEditing).toBeNull();
  });

  it("restores the floating selection card with the user's collapse preference after leaving image Mask editing", () => {
    const expanded = buildSelectionCard(
      makeParams({ stageKind: "image", tool: "select", floatingSelectionCollapsed: false }),
    );
    expect(expanded).not.toBeNull();
    expect(expanded?.title).toBe("car");
    expect(expanded?.collapsed).toBe(false);

    const collapsed = buildSelectionCard(
      makeParams({ stageKind: "image", tool: "select", floatingSelectionCollapsed: true }),
    );
    expect(collapsed).not.toBeNull();
    expect(collapsed?.collapsed).toBe(true);
  });

  it("keeps the selection card available in video stages regardless of image tool state", () => {
    const videoCard = buildSelectionCard(makeParams({ stageKind: "video", tool: "mask" }));
    expect(videoCard).not.toBeNull();
  });
});
