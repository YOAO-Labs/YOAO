import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, renderHook } from "@testing-library/react";
import type { ReactNode } from "react";
import { describe, expect, it, vi } from "vitest";

import type { TimelineLane } from "./playbackDockModel";

const useSceneTimelineMock = vi.fn();

vi.mock("@/hooks/useSceneTimeline", () => ({
  SCENE_TIMELINE_QUERY_KEY: "scene-timeline",
  useSceneTimeline: (...args: unknown[]) => useSceneTimelineMock(...args),
}));

vi.mock("../state/workbenchReadySignal", () => ({
  useWorkbenchPrimaryReady: () => true,
}));

import { useScenePlaybackDockModel } from "./useScenePlaybackDockModel";

function createWrapper() {
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });
  return ({ children }: { children: ReactNode }) => (
    <QueryClientProvider client={client}>{children}</QueryClientProvider>
  );
}

describe("useScenePlaybackDockModel", () => {
  const mediaAdapter = {
    prefetchFrame: async () => {},
    syncWindow: () => {},
    isBuffered: () => false,
    subscribeBufferUpdates: () => () => {},
    clearWindow: () => {},
  };

  function timeline() {
    return {
      isError: false,
      isFetching: false,
      isPlaceholderData: false,
      data: {
        scene_id: "scene-1",
        scene_name: "scene-0061",
        current_frame_index: 0,
        scene_start_frame: 0,
        scene_end_frame: 2,
        frames: [
          {
            frame_index: 0,
            state: "available",
            task_id: "task-0",
            task_status: "in_progress",
            annotation_count: 1,
            class_counts: { car: 1 },
          },
          {
            frame_index: 1,
            state: "available",
            task_id: "task-1",
            task_status: "pending",
            annotation_count: 2,
            class_counts: { car: 1, pedestrian: 1 },
          },
          {
            frame_index: 2,
            state: "available",
            task_id: "task-2",
            task_status: "pending",
            annotation_count: 1,
            class_counts: { pedestrian: 1 },
          },
        ],
        tracks: [
          {
            track_id: "trk_late_ped",
            class_name: "pedestrian",
            spans: [{ start_frame: 1, end_frame: 2 }],
            keyframes: [1],
          },
          {
            track_id: "trk_early_car",
            class_name: "car",
            spans: [{ start_frame: 0, end_frame: 1 }],
            keyframes: [0],
          },
        ],
      },
    };
  }

  it("formats object lanes with stable #N numbers ordered by first frame", () => {
    useSceneTimelineMock.mockReturnValue(timeline());
    const { result } = renderHook(
      () =>
        useScenePlaybackDockModel({
          taskId: "task-0",
          trackId: "trk_early_car",
          selectedTrackLabel: "car",
          onNavigateFrame: async () => true,
          mediaAdapter,
        }),
      { wrapper: createWrapper() },
    );

    expect(result.current.source?.kind).toBe("ready");
    if (result.current.source?.kind !== "ready") return;
    const objectLanes = result.current.source.model.lanes.filter(
      (lane): lane is Extract<TimelineLane, { kind: "object" }> => lane.kind === "object",
    );
    expect(objectLanes.map((lane) => ({ id: lane.trackId, label: lane.label }))).toEqual([
      { id: "trk_early_car", label: "#1 car" },
      { id: "trk_late_ped", label: "#2 pedestrian" },
    ]);
    expect(result.current.source.model.rates.map((r) => r.value)).toEqual([3, 6, 12, 24, 48]);
    expect(result.current.source.model.rate).toBe(6);
  });

  it("waits for a loop started outside the dock and wraps at the track end", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
    const clock = vi.spyOn(performance, "now").mockImplementation(() => Date.now());
    try {
      const loaded = timeline();
      const display = vi.fn(async () => true);
      const changeActive = vi.fn();
      useSceneTimelineMock.mockReturnValue(loaded);
      const { result, rerender } = renderHook(
        (active: boolean) =>
          useScenePlaybackDockModel({
            taskId: "task-1",
            frameState: { taskId: "task-1", status: "ready" },
            trackId: active ? "trk_early_car" : null,
            playbackActive: active,
            playObjectLoop: active,
            onPlaybackActiveChange: changeActive,
            onDisplayPlaybackFrame: display,
            onNavigateFrame: async () => true,
            mediaAdapter,
          }),
        { initialProps: false, wrapper: createWrapper() },
      );

      useSceneTimelineMock.mockReturnValue({
        ...loaded,
        isPlaceholderData: true,
        data: { ...loaded.data, frames: [] },
      });
      rerender(true);
      await act(() => vi.advanceTimersByTimeAsync(1000));
      expect(result.current.currentFrame).toBe(1);
      expect(changeActive).not.toHaveBeenCalledWith(false);
      expect(display).not.toHaveBeenCalled();

      useSceneTimelineMock.mockReturnValue(loaded);
      rerender(true);
      expect(result.current.source).toMatchObject({
        kind: "ready",
        model: { phase: { kind: "playing" }, loop: { from: 0, to: 1 } },
      });
      await act(() => vi.advanceTimersByTimeAsync(1000));
      expect(display).toHaveBeenCalledWith({ taskId: "task-0", frameIndex: 0, annotationId: null });
    } finally {
      clock.mockRestore();
      vi.useRealTimers();
    }
  });

  it("populates secondary per-frame 2D camera density counts when an active camera role is provided", () => {
    const base = timeline();
    useSceneTimelineMock.mockReturnValue({
      ...base,
      data: {
        ...base.data,
        frames: [
          {
            ...base.data.frames[0],
            annotation_count: 2,
            camera_annotation_counts: { camera_front: 1, camera_rear: 3 },
          },
          {
            ...base.data.frames[1],
            annotation_count: 0,
            camera_annotation_counts: { camera_front: 4 },
          },
          {
            ...base.data.frames[2],
            annotation_count: 1,
            camera_annotation_counts: { camera_rear: 2 },
          },
        ],
      },
    });

    const { result, rerender } = renderHook(
      ({ role, name }: { role: string | null; name: string | null }) =>
        useScenePlaybackDockModel({
          taskId: "task-0",
          trackId: null,
          activeCameraRole: role,
          activeCameraName: name,
          onNavigateFrame: async () => true,
          mediaAdapter,
        }),
      {
        initialProps: { role: "camera_front" as string | null, name: "前视" as string | null },
        wrapper: createWrapper(),
      },
    );

    expect(result.current.source?.kind).toBe("ready");
    if (result.current.source?.kind !== "ready") return;
    const densityLane = result.current.source.model.lanes.find(
      (lane): lane is Extract<TimelineLane, { kind: "density" }> => lane.kind === "density",
    );
    expect(densityLane).toBeDefined();
    expect(densityLane?.secondaryLabel).toBe("前视");
    expect(densityLane?.bins).toEqual([
      { range: { from: 0, to: 0 }, count: 2, secondaryCount: 1 },
      { range: { from: 1, to: 1 }, count: 0, secondaryCount: 4 },
      { range: { from: 2, to: 2 }, count: 1, secondaryCount: 0 },
    ]);

    rerender({ role: null, name: null });
    if (result.current.source?.kind !== "ready") return;
    const densityNoCamera = result.current.source.model.lanes.find(
      (lane): lane is Extract<TimelineLane, { kind: "density" }> => lane.kind === "density",
    );
    expect(densityNoCamera?.secondaryLabel).toBeUndefined();
    expect(densityNoCamera?.bins).toEqual([
      { range: { from: 0, to: 0 }, count: 2 },
      { range: { from: 1, to: 1 }, count: 0 },
      { range: { from: 2, to: 2 }, count: 1 },
    ]);
  });
});
