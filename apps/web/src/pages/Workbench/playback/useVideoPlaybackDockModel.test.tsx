import { renderHook } from "@testing-library/react";
import { describe, expect, it } from "vitest";

import type { AnnotationResponse } from "@/types";
import type { TimelineLane } from "./playbackDockModel";
import { useVideoPlaybackDockModel } from "./useVideoPlaybackDockModel";

describe("useVideoPlaybackDockModel track lane labels", () => {
  it("formats video object lanes with stable #N numbers ordered by first keyframe", () => {
    const annotations = [
      {
        id: "ann-late",
        class_name: "person",
        geometry: {
          type: "video_track_bbox",
          track_id: "trk_late_person",
          keyframes: [{ frame_index: 12, x: 0.1, y: 0.1, w: 0.2, h: 0.2 }],
        },
      },
      {
        id: "ann-early",
        class_name: "car",
        geometry: {
          type: "video_track_bbox",
          track_id: "trk_early_car",
          keyframes: [{ frame_index: 2, x: 0.2, y: 0.2, w: 0.3, h: 0.3 }],
        },
      },
    ] as unknown as AnnotationResponse[];

    const { result } = renderHook(() =>
      useVideoPlaybackDockModel({
        frameIndex: 0,
        maxFrame: 20,
        largeFrameStep: 5,
        isPlaying: false,
        jogPlayback: { direction: 0, rate: 1 },
        rate: 1,
        annotations,
        playbackError: null,
        onRateChange: () => {},
        onRetryPlayback: () => {},
        onSeek: () => {},
        onSeekByFrames: () => {},
        onSeekKeyframe: () => {},
        onTogglePlay: () => {},
      }),
    );

    expect(result.current.kind).toBe("ready");
    if (result.current.kind !== "ready") return;
    const objectLanes = result.current.model.lanes.filter(
      (lane): lane is Extract<TimelineLane, { kind: "object" }> => lane.kind === "object",
    );
    expect(objectLanes.map((lane) => ({ id: lane.trackId, label: lane.label }))).toEqual([
      { id: "trk_early_car", label: "#1 car" },
      { id: "trk_late_person", label: "#2 person" },
    ]);
  });

  it("includes propagation range lane only while propagateRange is active", () => {
    const { result, rerender } = renderHook(
      ({ propagateRange }: { propagateRange: { startFrame: number; endFrame: number } | null }) =>
        useVideoPlaybackDockModel({
          frameIndex: 4,
          maxFrame: 20,
          largeFrameStep: 5,
          isPlaying: false,
          jogPlayback: { direction: 0, rate: 1 },
          rate: 1,
          annotations: [],
          propagateRange,
          playbackError: null,
          onRateChange: () => {},
          onRetryPlayback: () => {},
          onSeek: () => {},
          onSeekByFrames: () => {},
          onSeekKeyframe: () => {},
          onTogglePlay: () => {},
        }),
      {
        initialProps: {
          propagateRange: { startFrame: 4, endFrame: 16 } as {
            startFrame: number;
            endFrame: number;
          } | null,
        },
      },
    );

    expect(result.current.kind).toBe("ready");
    if (result.current.kind !== "ready") return;
    expect(
      result.current.model.lanes.find(
        (lane) => lane.kind === "range" && lane.purpose === "propagation",
      ),
    ).toEqual({
      kind: "range",
      purpose: "propagation",
      ranges: [
        expect.objectContaining({
          label: "传播范围",
          range: { from: 4, to: 16 },
        }),
      ],
    });

    rerender({ propagateRange: null });
    expect(result.current.kind).toBe("ready");
    if (result.current.kind !== "ready") return;
    expect(
      result.current.model.lanes.find(
        (lane) => lane.kind === "range" && lane.purpose === "propagation",
      ),
    ).toBeUndefined();
  });
});
