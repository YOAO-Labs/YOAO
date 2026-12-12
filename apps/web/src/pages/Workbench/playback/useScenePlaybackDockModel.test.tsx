import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { renderHook } from "@testing-library/react";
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

describe("useScenePlaybackDockModel track lane labels", () => {
  it("formats object lanes with stable #N numbers ordered by first frame", () => {
    useSceneTimelineMock.mockReturnValue({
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
    });

    const { result } = renderHook(
      () =>
        useScenePlaybackDockModel({
          taskId: "task-0",
          trackId: "trk_early_car",
          selectedTrackLabel: "car",
          onNavigateFrame: async () => true,
          mediaAdapter: {
            prefetchFrame: async () => {},
            syncWindow: () => {},
            isBuffered: () => false,
            subscribeBufferUpdates: () => () => {},
            clearWindow: () => {},
          },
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
  });
});
