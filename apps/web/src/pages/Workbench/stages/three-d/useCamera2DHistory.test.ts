import { act, renderHook } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { AnnotationPayload } from "@/api/tasks";
import type { AnnotationResponse } from "@/types";
import { useAuthStore } from "@/stores/authStore";
import { useThreeDHistory } from "./useThreeDHistory";
import {
  buildCamera2DRestorePayload,
  useCamera2DHistory,
  type Camera2DHistoryMutations,
} from "./useCamera2DHistory";

function makeCameraAnnotation(overrides: Partial<AnnotationResponse> = {}): AnnotationResponse {
  return {
    id: "cam-ann-1",
    task_id: "task-1",
    project_id: "proj-1",
    user_id: "user-1",
    parent_prediction_id: null,
    parent_annotation_id: null,
    annotation_type: "bbox",
    tool_unit_id: "bbox",
    class_name: "car",
    track_id: null,
    scene_track_id: null,
    sensor_role: "camera_front",
    sensor_visibility: "visible",
    calibration_stale: false,
    geometry: { type: "bbox", x: 0.1, y: 0.2, w: 0.3, h: 0.4 },
    attributes: { color: "red" },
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

function makeMutations() {
  const createMutate = vi.fn<Camera2DHistoryMutations["createAnnotation"]["mutateAsync"]>();
  const updateMutate = vi.fn<Camera2DHistoryMutations["updateAnnotation"]["mutateAsync"]>();
  const deleteMutate = vi.fn<Camera2DHistoryMutations["deleteAnnotation"]["mutateAsync"]>();
  const linkMutate = vi.fn<Camera2DHistoryMutations["linkAnnotationTrack"]["mutateAsync"]>();
  return {
    createMutate,
    updateMutate,
    deleteMutate,
    linkMutate,
    mutations: {
      createAnnotation: { mutateAsync: createMutate },
      updateAnnotation: { mutateAsync: updateMutate },
      deleteAnnotation: { mutateAsync: deleteMutate },
      linkAnnotationTrack: { mutateAsync: linkMutate },
    } satisfies Camera2DHistoryMutations,
  };
}

describe("buildCamera2DRestorePayload", () => {
  it("builds 3D-linked, standalone-track, and standalone-frame restore payloads cleanly", () => {
    const linked = makeCameraAnnotation({
      scene_track_id: "st-3d-1",
      track_id: "trk-3d-1",
      tool_unit_id: "lidar_box_3d",
    });
    const linkedPayload = buildCamera2DRestorePayload(linked, "linked-3d", "req-1");
    expect(linkedPayload.tool_unit_id).toBe("lidar_box_3d");
    expect(linkedPayload.scene_track_id).toBe("st-3d-1");
    expect(linkedPayload.track_id).toBe("trk-3d-1");
    expect(linkedPayload.temporal_scope).toBeUndefined();

    const standaloneTrack = makeCameraAnnotation({
      scene_track_id: "st-cam-1",
      track_id: "trk-cam-1",
      tool_unit_id: "bbox",
    });
    const trackPayload = buildCamera2DRestorePayload(standaloneTrack, "standalone-track", "req-2");
    expect(trackPayload.tool_unit_id).toBe("bbox");
    expect(trackPayload.temporal_scope).toBe("track");
    expect(trackPayload.track_id).toBe("trk-cam-1");
    expect(trackPayload.scene_track_id).toBeUndefined();

    const standaloneFrame = makeCameraAnnotation({
      scene_track_id: null,
      track_id: null,
      tool_unit_id: "region",
      annotation_type: "polygon",
      geometry: {
        type: "polygon",
        points: [
          [0.1, 0.1],
          [0.3, 0.1],
          [0.2, 0.3],
        ],
      },
    });
    const framePayload = buildCamera2DRestorePayload(standaloneFrame, "standalone-frame", "req-3");
    expect(framePayload.tool_unit_id).toBe("region");
    expect(framePayload.temporal_scope).toBe("frame");
    expect(framePayload.scene_track_id).toBeUndefined();
    expect(framePayload.track_id).toBeUndefined();
  });
});

describe("useCamera2DHistory", () => {
  beforeEach(() => {
    useAuthStore.getState().setAuth("test-token", {
      id: "user-1",
      username: "tester",
      role: "annotator",
    } as never);
  });

  it("handles create undo/redo with ID remapping propagated to chained update commands", async () => {
    const { mutations, createMutate, updateMutate, deleteMutate } = makeMutations();
    const onRemap = vi.fn();
    deleteMutate.mockResolvedValue(undefined);
    createMutate.mockResolvedValue(makeCameraAnnotation({ id: "cam-ann-recreated", version: 1 }));
    updateMutate.mockResolvedValue(makeCameraAnnotation({ id: "cam-ann-recreated", version: 2 }));

    const { result } = renderHook(() =>
      useCamera2DHistory("task-1", mutations, { onAnnotationIdRemapped: onRemap }),
    );

    const createPayload: AnnotationPayload = {
      annotation_type: "bbox",
      tool_unit_id: "bbox",
      class_name: "car",
      geometry: { type: "bbox", x: 0.1, y: 0.1, w: 0.2, h: 0.2 },
      sensor_role: "camera_front",
      sensor_visibility: "visible",
      temporal_scope: "frame",
    };

    act(() => {
      result.current.push({ kind: "create", annotationId: "cam-ann-1", payload: createPayload });
      result.current.push({
        kind: "update",
        annotationId: "cam-ann-1",
        before: { sensor_visibility: "visible" },
        after: { sensor_visibility: "occluded" },
      });
    });

    await act(async () => {
      await result.current.undo();
    });
    expect(updateMutate).toHaveBeenCalledWith({
      annotationId: "cam-ann-1",
      payload: { sensor_visibility: "visible" },
    });

    await act(async () => {
      await result.current.undo();
    });
    expect(deleteMutate).toHaveBeenCalledWith("cam-ann-1");
    expect(result.current.canUndo).toBe(false);
    expect(result.current.canRedo).toBe(true);

    await act(async () => {
      await result.current.redo();
    });
    expect(createMutate).toHaveBeenCalledTimes(1);
    expect(onRemap).toHaveBeenCalledWith("cam-ann-1", "cam-ann-recreated");

    await act(async () => {
      await result.current.redo();
    });
    expect(updateMutate).toHaveBeenLastCalledWith({
      annotationId: "cam-ann-recreated",
      payload: { sensor_visibility: "occluded" },
    });
  });

  it("recreates deleted 3D-linked member on undo and deletes remapped ID on redo", async () => {
    const { mutations, createMutate, deleteMutate } = makeMutations();
    const deletedAnn = makeCameraAnnotation({
      id: "cam-linked-1",
      scene_track_id: "st-3d-9",
      track_id: "trk-3d-9",
      tool_unit_id: "lidar_box_3d",
    });
    createMutate.mockResolvedValue(makeCameraAnnotation({ ...deletedAnn, id: "cam-linked-2" }));
    deleteMutate.mockResolvedValue(undefined);

    const { result } = renderHook(() => useCamera2DHistory("task-1", mutations));
    act(() => {
      result.current.push({
        kind: "delete",
        annotation: deletedAnn,
        ownership: "linked-3d",
      });
    });

    await act(async () => {
      await result.current.undo();
    });
    expect(createMutate).toHaveBeenCalledWith(
      expect.objectContaining({
        tool_unit_id: "lidar_box_3d",
        scene_track_id: "st-3d-9",
        track_id: "trk-3d-9",
        sensor_role: "camera_front",
      }),
    );

    await act(async () => {
      await result.current.redo();
    });
    expect(deleteMutate).toHaveBeenCalledWith("cam-linked-2");
  });

  it("undoes and redoes link-track commands while tracking versions and restoring class name", async () => {
    const { mutations, linkMutate, updateMutate } = makeMutations();
    let latestVersion = 4;
    linkMutate
      .mockResolvedValueOnce(
        makeCameraAnnotation({
          id: "cam-1",
          scene_track_id: null,
          class_name: "car",
          version: 5,
        }),
      )
      .mockResolvedValueOnce(
        makeCameraAnnotation({
          id: "cam-1",
          scene_track_id: "st-3d-1",
          class_name: "car",
          version: 7,
        }),
      );
    updateMutate.mockResolvedValueOnce(
      makeCameraAnnotation({ id: "cam-1", class_name: "sign", version: 6 }),
    );

    const { result } = renderHook(() =>
      useCamera2DHistory("task-1", mutations, {
        getLatestAnnotation: () => makeCameraAnnotation({ id: "cam-1", version: latestVersion }),
      }),
    );

    act(() => {
      result.current.push({
        kind: "link-track",
        annotationId: "cam-1",
        beforeSceneTrackId: null,
        afterSceneTrackId: "st-3d-1",
        beforeClassName: "sign",
        afterClassName: "car",
        currentVersion: 4,
      });
    });

    await act(async () => {
      await result.current.undo();
    });
    expect(linkMutate).toHaveBeenCalledWith({
      annotationId: "cam-1",
      payload: { target_scene_track_id: null, expected_version: 4 },
    });
    expect(updateMutate).toHaveBeenCalledWith({
      annotationId: "cam-1",
      payload: { class_name: "sign" },
    });

    latestVersion = 6;
    await act(async () => {
      await result.current.redo();
    });
    expect(linkMutate).toHaveBeenLastCalledWith({
      annotationId: "cam-1",
      payload: { target_scene_track_id: "st-3d-1", expected_version: 6 },
    });
  });

  it("stays strictly isolated from useThreeDHistory and resets on task switch", async () => {
    const camMuts = makeMutations();
    const threeDMuts = makeMutations();
    camMuts.updateMutate.mockResolvedValue(makeCameraAnnotation({ version: 2 }));
    threeDMuts.updateMutate.mockResolvedValue(makeCameraAnnotation({ version: 2 }));

    const { result, rerender } = renderHook(
      ({ taskId }) => ({
        cam: useCamera2DHistory(taskId, camMuts.mutations),
        threeD: useThreeDHistory(taskId, {
          createAnnotation: threeDMuts.mutations.createAnnotation,
          deleteAnnotation: threeDMuts.mutations.deleteAnnotation,
          updateAnnotation: threeDMuts.mutations.updateAnnotation,
        }),
      }),
      { initialProps: { taskId: "task-1" as string | null } },
    );

    act(() => {
      result.current.threeD.push({
        kind: "update",
        annotationId: "box-3d-1",
        before: { class_name: "car" },
        after: { class_name: "truck" },
      });
      result.current.cam.push({
        kind: "update",
        annotationId: "cam-ann-1",
        before: { sensor_visibility: "visible" },
        after: { sensor_visibility: "truncated" },
      });
    });

    expect(result.current.cam.canUndo).toBe(true);
    expect(result.current.threeD.canUndo).toBe(true);

    await act(async () => {
      await result.current.cam.undo();
    });
    expect(camMuts.updateMutate).toHaveBeenCalledTimes(1);
    expect(threeDMuts.updateMutate).not.toHaveBeenCalled();
    expect(result.current.cam.canUndo).toBe(false);
    expect(result.current.cam.canRedo).toBe(true);
    expect(result.current.threeD.canUndo).toBe(true);

    rerender({ taskId: "task-2" });
    expect(result.current.cam.canUndo).toBe(false);
    expect(result.current.cam.canRedo).toBe(false);
  });
});
